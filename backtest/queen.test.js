'use strict';
process.env.TZ = 'Asia/Taipei';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { parseAgyUsage, cachedAgyUsage, refreshAgyUsage, html, replay: c } = require('../core');

const MIN = 60000;
const start = Date.parse('2026-11-27T23:26:00+08:00');
const neon = 'gemini-4-neon-xhigh', opus = 'claude-opus-5-5-high';
const job = { startMs: start, status: 'running', mode: 'swarm', model: neon };
const claudeJob = { ...job, queen: opus, queenWhy: 'Claude 周剩 85% · 5 小时剩 78%' };
const mem = { members: {
  coordinator: { role: 'coordinator', conversation_id: 'root', model: neon, applied_model: opus },
  w1: { role: 'worker', conversation_id: 'w1', model: 'gemini-4-carbon-high' },
  w2: { role: 'worker', conversation_id: 'w2', model: 'gemini-4-carbon-high' },
  monitor: { role: 'worker', conversation_id: 'monitor', applied_model: neon },
} };
const posts = [
  { seq: 1, time: '2026-11-27 23:26:05', agent: 'coordinator', kind: 'brief', text: '@w2 我的模型是 gemini-4-carbon-high' },
  { seq: 2, time: '2026-11-27 23:26:40', agent: 'w2', text: '@coordinator [done] 我的模型是 gemini-4-neon-xhigh' },
];
const summary = (r, now = start + MIN, replay = false) => c.swarmSignals(
  'root', r, now, mem, {}, c.boardSignals(posts, now), (id) => ({
    lastMs: start + 1000, steps: 2, acts: [], idle: id === 'monitor',
    model: id === 'root' ? opus : id === 'w1' ? neon : undefined,
  }), replay,
);

test('member models follow transcript, applied roster and authored board evidence', () => {
  const hive = summary(claudeJob);
  assert.deepEqual(hive.members.map(({ nm, model, role }) => [nm, model, role]), [
    ['coordinator', opus, 'queen'], ['w1', neon, 'worker'], ['w2', neon, 'worker'], ['monitor', neon, 'aux'],
  ]);
  assert.equal(hive.members.find((m) => m.nm === 'monitor').supervisor, true);
  assert.equal(hive.N, 2);
  assert.equal(hive.nDone, 1);
  const early = c.boardSignals(posts, start + 5000);
  assert.equal(early.authors.get('coordinator').model, undefined);
  assert.equal(early.authors.has('w2'), false);
});

test('handoff time changes the coordinator only at the observed time', () => {
  const handoff = start + 2 * MIN;
  const after = { ...claudeJob, queenFallback: new Date(handoff).toISOString() };
  assert.equal(summary(after, handoff - 1, true).members[0].model, opus);
  assert.equal(summary(after, handoff, true).members[0].model, neon);
  const retry = '\uFEFF00:06:13 蜂后 claude-opus-5-5-high 额度用光，换 gemini-4-neon-xhigh 接着做';
  assert.equal(c.queenRetryAt(retry, start, start + 60 * MIN), Date.parse('2026-11-28T00:06:13+08:00'));
  assert.equal(c.queenRetryAt(retry, start, start + 5 * MIN), undefined);
});

test('Claude agy planner model and swarm actions obey the replay cutoff', () => {
  const at = (s) => new Date(start + s * 1000).toISOString();
  const events = [
    { type: 'PLANNER_RESPONSE', created_at: at(10), model: opus, tool_calls: [
      { name: 'swarm', args: { action: '"add"', name: '"w1"', model: JSON.stringify(neon) } },
    ] },
    { type: 'GENERIC', created_at: at(11), status: 'DONE' },
    { type: 'PLANNER_RESPONSE', created_at: at(30), model: neon, tool_calls: [
      { name: 'swarm', args: { action: '"wait"' } },
    ] },
    { type: 'GENERIC', created_at: at(31), status: 'DONE' },
  ];
  const before = c.txSignals(events, undefined, start + 20000);
  assert.equal(before.model, opus);
  assert.equal(before.acts[0].dispatch, true);
  assert.equal(before.acts.length, 1);
  const resumed = c.txSignals(events, undefined, start + 31000);
  assert.equal(resumed.model, neon);
  assert.equal(resumed.idle, true);
});

test('queen refines a worker-model cohort only with sufficient matching samples', () => {
  const now = start + MIN * 3;
  const training = Array.from({ length: 8 }, (_, i) => ({
    name: 'swarm-' + i, kind: 'swarm', model: neon, duration: (60 + i) * MIN, endMs: start - MIN,
  }));
  const a = c.peerEta({ ...job, name: 'current' }, now, training);
  const b = c.peerEta({ ...claudeJob, name: 'current' }, now, training.map((sample, i) =>
    i === 0 ? { ...sample, queen: opus } : sample));
  assert.equal(a.count, 8);
  assert.ok(a.low > 0);
  assert.deepEqual(b, a);
  const enough = c.peerEta({ ...claudeJob, name: 'current' }, now, training.map((sample, i) =>
    i < 6 ? { ...sample, queen: opus } : sample));
  assert.equal(enough.count, 6);
  assert.ok(enough.high > 0);
});

const usageText = [
  'Gemini models    Weekly Limit Remaining 75%',
  'Gemini models    Five Hour Limit Remaining 100%',
  '\x1b[4mClaude and GPT models\x1b[0m    Weekly Limit Remaining 25%',
  'Claude and GPT models    Five Hour Limit Remaining 29%',
].join('\n');

test('usage parses both pools independently and follows weekly and five-hour thresholds', () => {
  const usage = parseAgyUsage(usageText, start);
  assert.deepEqual(usage, { at: start, gemini: { week: 75, fiveHours: 100 },
    claudeGpt: { week: 25, fiveHours: 29 }, claudeLow: true });
  assert.equal(parseAgyUsage(usageText.replace('29%', '30%'), start).claudeLow, false);
  assert.equal(parseAgyUsage(usageText.replace('29%', '30%').replace('25%', '24%'), start).claudeLow, true);
  assert.equal(parseAgyUsage(usageText.replace('29%', '0%'), start).claudeGpt.fiveHours, 0);
  assert.equal(parseAgyUsage('Claude and GPT models Weekly Limit Remaining 50%', start), undefined);
});

test('usage hides missing and expired readings, and schedules only one hidden child per ten minutes', async () => {
  const state = {}, untilImmediate = () => new Promise((ok) => setImmediate(ok));
  assert.equal(cachedAgyUsage(start, {}), undefined);
  state.value = parseAgyUsage(usageText, start);
  assert.equal(cachedAgyUsage(start + 20 * MIN - 1, state), state.value);
  assert.equal(cachedAgyUsage(start + 20 * MIN, state), undefined);
  let callback, runs = 0;
  const exec = (file, args, opts, done) => {
    assert.match(file, /agy\.exe$/i);
    assert.deepEqual(args, ['-p', '/usage']);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.timeout, 30000);
    runs++;
    callback = done;
  };
  assert.equal(refreshAgyUsage(start, state, exec), true);
  assert.equal(runs, 0);
  assert.equal(refreshAgyUsage(start + 1, state, exec), false);
  await untilImmediate();
  assert.equal(runs, 1);
  callback(null, usageText);
  assert.equal(cachedAgyUsage(Date.now(), state).claudeLow, true);
  assert.equal(refreshAgyUsage(start + 10 * MIN - 1, state, exec), false);
  assert.equal(refreshAgyUsage(start + 10 * MIN, state, exec), true);
  await untilImmediate();
  assert.equal(runs, 2);
  callback(new Error('unavailable'));
  assert.equal(cachedAgyUsage(Date.now(), state), undefined);
});

test('webview renders Claude queen, supervisor, Neon handoff and two quota rows', () => {
  const source = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html({ cspSource: 'test' }, () => 'https://example.invalid/avatars'))[1];
  new Function(source);
  const panels = new Map(), listeners = new Map();
  vm.runInNewContext(source, {
    document: { body: { offsetWidth: 0 }, addEventListener() {}, querySelectorAll: () => [], getElementById(id) {
      if (!panels.has(id)) panels.set(id, {});
      return panels.get(id);
    } },
    window: { addEventListener(name, fn) { listeners.set(name, fn); } },
    setInterval() {}, requestAnimationFrame(fn) { fn(); },
    acquireVsCodeApi: () => ({ getState: () => ({ filter: 'all', open: {} }), postMessage() {} }),
  });
  const render = (rows, usage) => listeners.get('message')({ data: { type: 'data', data: { now: start + MIN, rows, usage } } });
  render([{ ...job, name: 'old-swarm', hive: summary({ ...job }) }]);
  assert.doesNotMatch(panels.get('list').innerHTML, /sw-queen-meta|蜂后额度用光/);
  assert.equal(panels.get('agy-usage').innerHTML, '');
  const fallback = { ...claudeJob, status: 'done', name: 'handoff', endMs: start + 2 * MIN,
    queenFallback: new Date(start + MIN).toISOString() };
  render([
    { ...claudeJob, name: 'claude-swarm', hive: summary(claudeJob) },
    { ...fallback, hive: summary(fallback, start + 2 * MIN) },
  ], parseAgyUsage(usageText, start));
  const list = panels.get('list').innerHTML, usage = panels.get('agy-usage').innerHTML;
  assert.match(list, /sw-queen-label is-claude[^>]*title="Claude 周剩 85%[^>]*>.*蜂后 · Opus 5\.5 High/);
  assert.match(list, /av-claude/);
  assert.match(list, /监督 · 4-neon-xhigh/);
  assert.match(list, /蜂后额度用光，Neon 接任 <span class="num">23:27<\/span>/);
  assert.equal((usage.match(/agy-usage-row/g) || []).length, 2);
  assert.match(usage, /agy-usage-row is-low.*Claude\+GPT.*下个蜂群蜂后会用 Neon/);
});

