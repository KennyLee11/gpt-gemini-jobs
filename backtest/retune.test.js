'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_FORECAST, forecastReader, retuneDue, replay: c } = require('../core');
const { acquireLock, readLock, splitJobs, score, publishCandidate } = require('./retune');
const MIN = 60000, DAY = 1440 * MIN;

// Serialized predictions captured from the first-round release.
function signature(params) {
  const startMs = Date.parse('2026-11-27T10:00:00Z');
  const training = ['single', 'boost', 'swarm', 'codex'].flatMap((kind, k) =>
    Array.from({ length: 10 }, (_, i) => ({
      name: kind + i, kind, model: i % 2 ? 'gemini-4-neon-xhigh' : 'gemini-4-neon-low',
      duration: (5 + i * i * 1.7 + k * 4) * MIN, endMs: startMs - i * DAY, size: i + 2,
    })));
  const out = [];
  for (const mode of ['single', 'boost', 'swarm', 'codex', 'goal']) {
    for (const variant of ['working', 'rework', 'record']) {
      const r = { name: 'fixture-' + mode + '-' + variant, startMs, mode, size: 7.5, taskPath: 'C:\\job\\task.md',
        model: 'gemini-4-neon-xhigh', codexText: mode === 'codex', goalMet: mode === 'goal',
        hive: mode === 'swarm' ? { nDone: 3 } : undefined };
      const progress = new Map();
      for (let i = 1; i <= 10; i++) {
        const now = startMs + 11 * i * MIN;
        const acts = [{ k: 'e', t: startMs + 1000, p: 'C:\\job\\some.js' }];
        if (variant !== 'working') acts.push({ t: now - MIN * 3, k: 'w', p: r.taskPath, recordChars: 101 });
        if (variant === 'rework') acts.push({ t: now - MIN * 2, render: true });
        const old = { pct: i / 12, stage: variant === 'record' ? 4 : 2, inSeg: .1, why: 'fixed',
          eta: i % 2 ? 53 * MIN : undefined, workEta: i % 3 ? 9.5 * MIN : undefined,
          W: [18, 14, 46, 13, 9], NM: ['读材料', '构思', '改文件', '自检', '写记录'] };
        const samples = i % 3 ? training : training.slice(0, 2);
        out.push(c.predict(r, now, old, [{ tx: { acts } }], undefined, samples, 3, params, progress));
      }
    }
  }
  return createHash('sha256').update(JSON.stringify(out)).digest('hex');
}
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(__dirname, '.retune-test-'));
  t.after(() => {
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  return dir;
}

test('defaults preserve every serialized field of the first-round forecast', (t) => {
  const missing = path.join(scratch(t), 'forecast_params.json');
  const expected = 'd5c3a85b39b6f1885ef8f7999d001bf8932fbe67f7919079af3d3cb2db8ef2f6';
  assert.equal(signature(forecastReader(missing)().params), expected);
  fs.writeFileSync(missing, JSON.stringify({ version: 1, params: DEFAULT_FORECAST }));
  assert.equal(signature(forecastReader(missing)().params), expected);
});

test('forecast settings reload on mtime change and fall back on missing or damaged files', (t) => {
  const file = path.join(scratch(t), 'forecast_params.json'), read = forecastReader(file);
  assert.equal(read().params, DEFAULT_FORECAST);
  fs.writeFileSync(file, '{"version":2,"params":{"halfLifeDays":4}}');
  assert.equal(read().version, 2);
  assert.equal(read().params.halfLifeDays, 4);
  fs.writeFileSync(file, '{"version":3,"params":{"halfLifeDays":7}}');
  fs.utimesSync(file, new Date(), new Date(Date.now() - 3000));
  assert.equal(read().version, 3);
  assert.equal(read().params.halfLifeDays, 7);
  fs.writeFileSync(file, '{"version":4,"params":{"minGroup":-2}}');
  assert.equal(read().params, DEFAULT_FORECAST);
  fs.writeFileSync(file, '{"version":5');
  assert.equal(read().params, DEFAULT_FORECAST);
  fs.unlinkSync(file);
  assert.equal(read().params, DEFAULT_FORECAST);
});

test('recency changes the conditional mean and weighted quantiles', () => {
  const ordered = [10, 20, 30, 40].map((value) => ({ value, weight: 1 }));
  assert.equal(c.weightedQuantile(ordered, .25), 17.5);
  assert.equal(c.weightedQuantile(ordered, .75), 32.5);
  const weighted = [{ value: 10, weight: 10 }, ...ordered.slice(1)];
  assert.ok(c.weightedQuantile(weighted, .5) < 25);
  assert.equal(c.weightedQuantile(weighted, 0), 10);
  assert.equal(c.weightedQuantile(weighted, 1), 40);
  const now = Date.UTC(2026, 10, 27), r = { startMs: now - 3 * MIN, mode: 'single', name: 'current', size: 2, model: 'gemini-4-neon' };
  const training = Array.from({ length: 8 }, (_, i) => ({
    name: String(i), kind: 'single', model: r.model, size: 2,
    duration: (10 + 5 * i) * MIN, endMs: now - (i + 1) * DAY,
  }));
  const even = c.peerEta(r, now, training), recent = c.peerEta(r, now, training, { ...DEFAULT_FORECAST, halfLifeDays: 2 });
  assert.ok(recent.mean < even.mean);
  assert.ok(recent.high < even.high);
});

test('latest jobs form a time holdout with tied completion times kept together', () => {
  const jobs = [10, 9, 8, 8, 7, 6, 5, 4, 3, 2].map((endMs, i) => ({ endMs, name: String(i) }));
  const { train, holdout, boundary } = splitJobs(jobs);
  assert.deepEqual(train.map((r) => r.endMs), [2, 3, 4, 5, 6, 7, 8, 8]);
  assert.deepEqual(holdout.map((r) => r.endMs), [9, 10]);
  assert.equal(boundary, 8);
  const tied = splitJobs([...jobs.slice(1), { name: 'tie', endMs: 8 }]);
  assert.equal(tied.boundary, 7);
  assert.deepEqual(tied.holdout.map((r) => r.endMs), [8, 8, 8, 9]);
});

test('holdout deterioration or a tie preserves the file, and an improvement backs up the previous bytes', (t) => {
  const dir = scratch(t), file = path.join(dir, 'forecast_params.json');
  const original = '{"version":1,"params":{}}\n';
  const current = { version: 1, params: DEFAULT_FORECAST };
  const next = { ...DEFAULT_FORECAST, halfLifeDays: 7 };
  fs.writeFileSync(file, original);
  assert.equal(publishCandidate(file, current, next, 10, 11, original).status, 'rejected');
  assert.equal(publishCandidate(file, current, next, 10, 10, original).status, 'rejected');
  assert.equal(publishCandidate(file, current, next, 10, 9, original + '\n').status, 'superseded');
  assert.deepEqual(fs.readdirSync(dir), ['forecast_params.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const result = publishCandidate(file, current, next, 10, 9, original, new Date('2026-11-27T15:00:00Z'));
  assert.equal(result.status, 'applied');
  assert.equal(fs.readFileSync(path.join(dir, result.backup), 'utf8'), original);
  assert.equal(forecastReader(file)().version, 2);
  assert.equal(forecastReader(file)().params.halfLifeDays, 7);
});

test('the lock excludes overlapping runs and reclaims an abandoned lock', (t) => {
  const file = path.join(scratch(t), 'retune.lock');
  const unlock = acquireLock(file);
  assert.equal(typeof unlock, 'function');
  assert.equal(acquireLock(file), undefined);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(file, old, old);
  assert.equal(readLock(file), 'active');
  assert.equal(acquireLock(file), undefined);
  unlock();
  assert.equal(readLock(file), 'missing');
  fs.writeFileSync(file, '{');
  fs.utimesSync(file, old, old);
  assert.equal(readLock(file), 'stale');
  acquireLock(file)();
  assert.equal(readLock(file), 'missing');
});

test('retune starts on first use, at seven days or at 50 newly completed jobs', () => {
  const then = Date.UTC(2026, 10, 20);
  const last = { at: new Date(then).toISOString() };
  assert.equal(retuneDue(then, undefined, 0), true);
  assert.equal(retuneDue(then + 7 * DAY - 1, last, 49), false);
  assert.equal(retuneDue(then + 7 * DAY, last, 49), true);
  assert.equal(retuneDue(then + DAY, last, 50), true);
});

test('retune score penalizes error, tail, premature finish and regressions', () => {
  const sample = { samples: 2, errors: [2, 6], tail: 3, falseFinish: 4, regressions: 1 };
  assert.equal(score([sample]).score, 11.5);
  assert.equal(score([{ ...sample, errors: [1] }]).score, null);
});

