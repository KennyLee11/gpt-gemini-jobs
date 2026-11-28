'use strict';
process.env.TZ = 'Asia/Taipei';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { html, replay: c } = require('../core');
const { taskEvolution, summarize } = require('./replay');
const MIN = 60000;
const startMs = Date.parse('2026-11-27T18:00:00+08:00');
const time = (m) => startMs + m * MIN;
const iso = (m) => new Date(time(m)).toISOString();
const sheet = 'C:\\jobs\\任务单.md';
const job = (extra) => ({ name: 'job', startMs, taskPath: sheet, model: 'gemini-4-neon-xhigh', ...extra });
const legacy = (extra) => ({ stage: 4, pct: .99, W: [18, 14, 46, 13, 9],
  NM: ['读材料', '构思', '改文件', '自检', '写记录'], eta: MIN, ...extra });
const planner = (m, tool_calls, extra) => ({ type: 'PLANNER_RESPONSE', created_at: iso(m), tool_calls, ...extra });

test('transcript cutoff retains call at cutoff and withholds later result and goal marker', () => {
  const content = '## 完成记录\n下面是经过验证后写入任务单的记录，'.repeat(5) + '附上修改细节和验证证据'.repeat(10);
  const a = [
    { type: 'USER_INPUT', created_at: iso(0), content: '/goal 检查目标' },
    planner(1, [{ name: 'edit_file', args: { Path: JSON.stringify(sheet), Replacement: JSON.stringify(content) } }]),
    { type: 'GENERIC', created_at: iso(2), status: 'ERROR' },
    { type: 'SYSTEM_MESSAGE', created_at: iso(3), content: '继续朝目标推进' },
    planner(4, [], { content: 'GOAL_COMPLETE' }),
  ];
  const before = c.txSignals(a, undefined, time(1));
  assert.equal(before.acts.length, 1);
  assert.equal(before.acts[0].resultAt, undefined);
  assert.equal(before.goalPings, 0);
  assert.equal(before.goalMet, false);
  assert.equal(c.txSignals(a, undefined, time(2)).acts[0].failed, true);
  const end = c.txSignals(a, undefined, time(4));
  assert.equal(end.goalPings, 1);
  assert.equal(end.goalMet, true);
});

test('task record and checklist change at the recorded write, with reopened items', () => {
  const isTask = c.taskMatch(sheet);
  const snap = c.editDetails('## 进度\n- [ ] 检查\n- [ ] 渲染');
  const acts = [
    { t: time(1), p: sheet, k: 'r', resultAt: time(2), snapshot: snap },
    { t: time(2), p: sheet, k: 'e', resultAt: time(3), checks: [['检查', true]] },
    { t: time(4), p: sheet, k: 'e', recordChars: 70, checks: [['检查', false], ['渲染', true]] },
  ];
  assert.equal(taskEvolution(acts, time(1), isTask, false).prog, undefined);
  assert.deepEqual(taskEvolution(acts, time(2), isTask, false).prog, { done: 0, total: 2, last: undefined });
  assert.equal(taskEvolution(acts, time(3), isTask, false).prog.done, 1);
  assert.equal(taskEvolution(acts, time(3), isTask, false).recordFresh, false);
  const after = taskEvolution(acts, time(4), isTask, false);
  assert.equal(after.recordFresh, true);
  assert.deepEqual(after.prog, { done: 1, total: 2, last: '渲染' });
});

test('Boost child work after record starts rework and the progress percent cannot regress', () => {
  const r = job({ name: 'boost-cycle', mode: 'boost' });
  const first = { t: time(10), k: 'e', p: 'D:\\repo\\target.ts' };
  const record = { t: time(13), k: 'w', p: sheet, recordChars: 150 };
  const child = { t: time(16), k: 'x', ...c.commandEvidence('pwsh -File \\video\\render_frames.ps1 demo') };
  const lines = [{ id: 'root', tx: { acts: [first, record] } },
    { id: 'worker', role: '干活', state: 'working', tx: { acts: [child] } }];
  const early = c.predict(r, time(14), legacy(), lines.slice(0, 1));
  const reopened = c.predict(r, time(16), legacy({ pct: .6 }), lines);
  assert.equal(early.rework, 0);
  assert.equal(reopened.rework, 1);
  assert.equal(reopened.stage, 2);
  assert.ok(reopened.eta > 2 * MIN);
  assert.ok(reopened.pct >= early.pct && reopened.pct < .95);
  assert.equal(c.progressSignals(r, time(15), lines).rework, 0);
});

test('swarm review rejection and subsequent work use cutoff board posts', () => {
  const posts = [
    { seq: 1, agent: 'coordinator', text: '验收打回，请返修', time: '2026-11-27 18:05:00' },
    { seq: 2, agent: 'worker-1', text: '[done] 完成', time: '2026-11-27 18:10:00' },
  ];
  const lines = [{ id: 'worker-1', role: 'worker', state: 'working',
    tx: { acts: [{ t: time(6), render: true }] } }];
  const r = job({ mode: 'swarm' });
  assert.equal(c.boardSignals(posts, time(6)).nPosts, 1);
  assert.equal(c.progressSignals(r, time(6), lines, c.boardSignals(posts, time(6))).rework, 1);
  assert.equal(c.progressSignals(r, time(4), lines, c.boardSignals(posts, time(4))).rework, 0);
});

test('peer durations use completed historical observations only and signal a long overrun', () => {
  const r = job({ name: 'peer', mode: 'boost', size: 5 });
  const training = [10, 12, 14, 20, 28, 40, 46, 49, 54, 58].map((d, i) =>
    ({ name: 'old-' + i, kind: 'boost', endMs: time(-1), model: r.model, size: 5, duration: d * MIN }));
  const future = { ...training[0], name: 'future', endMs: time(20), duration: 400 * MIN };
  assert.deepEqual(c.peerEta(r, time(17), training), c.peerEta(r, time(17), [...training, future]));
  const typical = c.peerEta(r, time(17), training);
  const late = c.peerEta(r, time(75), training);
  assert.ok(typical.low < typical.high);
  assert.ok(late.mean > 2 * MIN);
  assert.equal(late.over, true);
});

test('Codex multiline command evidence and midnight rollover', () => {
  const r = job({ startMs: Date.parse('2026-11-27T23:58:00+08:00') });
  const log = ['23:59:45 命令：@\'', '23:59:45 python video/stills.py', '23:59:45 \'@',
    '00:01:00 文件改动（update）：D:\\repo\\target.ts'].join('\n');
  assert.equal(c.codexLogEvidence(log, r, Date.parse('2026-11-28T00:00:00+08:00')).length, 1);
  const all = c.codexLogEvidence(log, r, Infinity);
  assert.equal(all[0].render, true);
  assert.equal(all[1].p, 'D:\\repo\\target.ts');
  assert.equal(new Date(all[1].t).toISOString().slice(0, 19), '2026-11-27T16:01:00');
});

test('webview compiles and renders progress on Codex, Boost and swarm cards', () => {
  const htmlText = html({ cspSource: 'test' }, () => 'https://example.invalid/avatars');
  const source = /<script[^>]*>([\s\S]*?)<\/script>/.exec(htmlText)[1];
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
  const seg = { ...legacy({ stage: 2, pct: .78, eta: 18 * MIN }), estimated: true, rework: 2,
    overPeer: true, etaRange: [10 * MIN, 22 * MIN] };
  const fixture = { startMs: Date.now() - MIN, status: 'running', seg };
  listeners.get('message')({ data: { type: 'data', data: { now: Date.now(), rows: [
    { ...fixture, name: 'text', vendor: 'gpt', codexText: true },
    { ...fixture, name: 'boost', vendor: 'gemini', boost: { routine: 'delegation', subs: [] } },
    { ...fixture, name: 'swarm', vendor: 'gemini', hive: { forming: true, N: 0, members: [], posts: [] } },
  ], forecast: { version: 2, last: { at: new Date().toISOString(),
    holdout: { old: { score: 10 }, candidate: { score: 9 } } } } } } });
  const output = panels.get('list').innerHTML;
  for (const title of ['text', 'boost', 'swarm']) assert.match(output, new RegExp('id="c-' + title + '"'));
  assert.equal((output.match(/class="seg-why forecast-meta"/g) || []).length, 3);
  assert.match(output, /返修第 2 轮.*超出同类常见用时.*剩余区间/s);
  assert.match(output, /10分～22分/);
  assert.match(panels.get('forecast').textContent, /推测参数：第 2 版.*10\.00 → 9\.00 分/);
  assert.match(panels.get('forecast').title, /"candidate"/);
});

test('report distinguishes missing ETA from zero error and totals positive tail', () => {
  const group = summarize([{ name: 'one', kind: 'goal', samples: 2, tail: 1, falseFinish: .5,
    regressions: 0, errors: [], source: true }]).goal;
  assert.deepEqual(group.etaError, [null, null]);
  assert.deepEqual(group.tail, [1, 1]);
  assert.equal(group.falseFinishTotal, .5);
});

