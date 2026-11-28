'use strict';
// Objective in minutes: 0.50 × ETA median + 0.50 × ETA P75
// + 1.00 × tail minutes/job + 0.50 × premature finish minutes/job
// + 2.00 × regressions/job. ETA observations are pooled across sampled ticks.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../core');
const { forecastReader, forecastParams } = core;
const { prepareReplay, evaluateReplay, replayPeerCache, quantile } = require('./replay');

// 日志、锁、调好的参数都在任务目录 .panel/（由 core 按 TASK_PANEL_JOBS_DIR / 设置解析）
const LOG = () => core.RETUNE_LOG;
const LOCK = () => core.RETUNE_LOCK;
const STALE_GRACE = 60_000;
const EPS = 1e-9;

function readLock(file) {
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < STALE_GRACE) return 'active';
    let pid = 0;
    try { pid = JSON.parse(fs.readFileSync(file, 'utf8')).pid; } catch { /* interrupted creation */ }
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return 'active'; }
      catch (error) { if (error.code !== 'ESRCH') return 'active'; }
    }
    return 'stale';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

function createLock(file) {
  let fd;
  try { fd = fs.openSync(file, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') return undefined;
    throw error;
  }
  try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n'); }
  catch (error) { fs.closeSync(fd); fs.unlinkSync(file); throw error; }
  fs.closeSync(fd);
  return () => fs.unlinkSync(file);
}

function acquireLock(file = LOCK()) {
  const release = createLock(file);
  if (release || readLock(file) === 'active') return release;
  // A second mutex serializes stale-owner removal across VS Code windows.
  const endReaping = createLock(file + '.reap');
  if (!endReaping) return undefined;
  try {
    if (readLock(file) === 'stale') fs.unlinkSync(file);
    return createLock(file);
  } finally { endReaping(); }
}

function score(results) {
  const items = results.filter((r) => r.samples > 0);
  const samples = items.reduce((n, r) => n + r.samples, 0);
  const errors = items.flatMap((r) => r.errors);
  const totals = (key) => items.reduce((n, r) => n + r[key], 0);
  const median = quantile(errors, .5), p75 = quantile(errors, .75);
  const tail = totals('tail'), premature = totals('falseFinish'), regressions = totals('regressions');
  const value = samples && errors.length === samples
    ? .5 * median + .5 * p75 + (tail + .5 * premature + 2 * regressions) / items.length
    : null;
  return { jobs: results.length, sampledJobs: items.length, samples, coverage: errors.length, median, p75, tail, premature,
    regressions, score: value };
}

function byKind(results) {
  const kinds = [...new Set(results.map((r) => r.kind))];
  return Object.fromEntries(kinds.map((k) => [k, score(results.filter((r) => r.kind === k))]));
}

function splitJobs(jobs) {
  const ordered = [...jobs].sort((a, b) => a.endMs - b.endMs || a.name.localeCompare(b.name));
  let n = Math.floor(ordered.length * .8);
  // Equal completion times stay together at the validation boundary.
  while (n > 0 && n < ordered.length && ordered[n - 1].endMs === ordered[n].endMs) n--;
  return { train: ordered.slice(0, n), holdout: ordered.slice(n), boundary: ordered[n - 1]?.endMs ?? -Infinity };
}

const choices = {
  halfLifeDays: [2, 4, 7, 14, null],
  medianMix: [[1, 0], [.8, .2], [.65, .35], [.4, .6]],
  speedMix: [[1, 0], [.8, .2], [.6, .4]],
  repairMix: [[.85, .15], [.6, .4], [.4, .6], [.2, .8]],
  repairInitial: [25, 38, 55],
  closeoutMix: [[.5, .5], [.25, .75], [.1, .9]],
  minGroup: [4, 6, 9],
  minFallbackGroup: [2, 3, 5],
  sizeMatch: [[.67, 1.5], [.5, 2], [.33, 3]],
  sizeExponent: [0, .2, .35, .6],
  tailFactors: [[.3, .6, 1.05, 1.5], [.4, .8, 1.4, 2], [.6, 1.2, 2.1, 3]],
  minSurvivors: [3, 4, 6],
  progressCeiling: [.90, .93],
};

const strictlyBetter = (baseline, candidate) => Number.isFinite(baseline) && Number.isFinite(candidate) &&
  candidate < baseline - EPS;
function tune(current, assessTrain) {
  const cached = new Map();
  const evaluate = (params) => {
    const key = JSON.stringify(params);
    if (!cached.has(key)) cached.set(key, assessTrain(params));
    return cached.get(key);
  };
  const baseline = evaluate(current);
  let best = current, bestScore = baseline;
  for (let pass = 0; pass < 2; pass++) {
    const before = best;
    for (const [key, values] of Object.entries(choices)) {
      const origin = best;
      for (const value of values) {
        const params = forecastParams({ ...origin, [key]: value });
        if (!params) continue;
        const valueScore = evaluate(params);
        if (strictlyBetter(bestScore, valueScore)) { best = params; bestScore = valueScore; }
      }
    }
    if (best === before) break;
  }
  return { best, baseline, bestScore, candidates: cached.size };
}

const changedParams = (before, after) => Object.fromEntries(Object.keys(before)
  .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
  .map((k) => [k, { from: before[k], to: after[k] }]));

const fileText = (file) => {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
};

function publishCandidate(file, current, candidate, oldScore, newScore, expected, at = new Date()) {
  if (!strictlyBetter(oldScore, newScore)) return { status: 'rejected' };
  if (fileText(file) !== expected) return { status: 'superseded' };
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  const backup = file.replace(/\.json$/i, '') + '.' + stamp + '.bak.json';
  fs.writeFileSync(backup, expected ?? JSON.stringify(current, null, 2) + '\n', { flag: 'wx' });
  const temp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: current.version + 1, params: candidate }, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { status: 'applied', backup: path.basename(backup) };
}

function run({ days, until }) {
  const FORECAST_FILE = core.FORECAST_FILE;
  fs.mkdirSync(path.dirname(FORECAST_FILE), { recursive: true });
  const release = acquireLock();
  if (!release) return { status: 'busy' };
  const base = { at: new Date().toISOString(), days, sampleThrough: new Date(until).toISOString() };
  let report;
  try {
    const original = fileText(FORECAST_FILE), current = forecastReader()();
    const { jobs, training } = prepareReplay({ days, until, casePoints: false });
    const { train, holdout, boundary } = splitJobs(jobs);
    const peers = replayPeerCache();
    const trainScore = (p) => score(evaluateReplay(train, training, p, { estimatePeer: peers(p) }).results).score;
    if (!Number.isFinite(trainScore(current.params)) || holdout.length < 2) {
      report = { ...base, status: 'insufficient', jobs: jobs.length, trainJobs: train.length, holdoutJobs: holdout.length };
    } else {
      const fit = tune(current.params, trainScore);
      const oldResults = evaluateReplay(holdout, training, current.params, { after: boundary }).results;
      const newResults = evaluateReplay(holdout, training, fit.best, { after: boundary }).results;
      const old = score(oldResults), next = score(newResults);
      const changes = changedParams(current.params, fit.best);
      const decision = publishCandidate(FORECAST_FILE, current, fit.best, old.score, next.score, original);
      report = { ...base, ...decision, jobs: jobs.length, trainJobs: train.length, holdoutJobs: holdout.length,
        boundary: new Date(boundary).toISOString(), candidates: fit.candidates,
        versionBefore: current.version, versionAfter: current.version + Number(decision.status === 'applied'),
        train: { old: fit.baseline, candidate: fit.bestScore },
        holdout: { old, candidate: next, byKind: { old: byKind(oldResults), candidate: byKind(newResults) } }, changes };
    }
  } catch (error) {
    report = { ...base, status: 'failed', error: String(error.stack || error).slice(0, 3000) };
  } finally {
    try {
      if (report) {
        report.at = new Date().toISOString();
        fs.appendFileSync(LOG(), JSON.stringify(report) + '\n');
      }
    } finally { release(); }
  }
  return report;
}

function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const days = Number(option('--days', 14));
  const until = Date.parse(option('--until', new Date().toISOString()));
  if (!Number.isInteger(days) || days < 1 || days > 90 || !Number.isFinite(until)) throw Error('无效的 --days 或 --until');
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* optional on some hosts */ }
  const report = run({ days, until });
  console.log(JSON.stringify(report, null, 2));
  if (report.status === 'failed') process.exitCode = 1;
}
if (require.main === module) main();
module.exports = { acquireLock, readLock, splitJobs, score, tune, publishCandidate };

