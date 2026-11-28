'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT, JOBS, DEFAULT_FORECAST, forecastReader, replay: c } = require('../core');
const MIN = 60_000, DAY = 1440 * MIN, STEP = 2 * MIN;
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const events = (p) => [...c.jsonLines(read(p).split(/\r?\n/))].filter(Boolean);
const jobs = () => fs.readdirSync(JOBS).filter((f) => f.endsWith('.json')).map((f) => {
  const name = f.slice(0, -5), j = c.readJson(path.join(JOBS, f));
  if (!j || !j.end || !j.start || !c.trainingKind(j) || j.status !== 'done') return null;
  const startMs = Date.parse(j.start), endMs = Date.parse(j.end);
  if (!(endMs > startMs)) return null;
  return { name, startMs, endMs, kind: c.trainingKind(j), model: j.model, queen: j.queen, queenFallback: j.queenFallback, task: j.task,
    taskPath: j.task && (path.isAbsolute(j.task) ? j.task : path.join(ROOT, j.task)), conversation: j.conversation };
}).filter(Boolean).sort((a, b) => a.endMs - b.endMs);

function clockFromLog(start) {
  const local = new Date(start + 8 * 3600_000);
  const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 8 * 3600_000;
  let last = start - MIN;
  return (h, m, s) => {
    let t = day + (+h * 3600 + +m * 60 + +s) * 1000;
    while (t < last - 12 * 3600_000) t += DAY;
    last = t;
    return t;
  };
}

function logEvidence(log, r) {
  const clock = clockFromLog(r.startMs);
  const counts = [];
  let calls = 0, turns = 0;
  for (const line of log.split(/\r?\n/)) {
    const m = /^[IWEF]\d{4} (\d\d):(\d\d):(\d\d)(?:\.(\d+))?\s+(.*)$/.exec(line);
    if (!m) continue;
    const t = clock(...m.slice(1, 4)) + Number((m[4] || '').padEnd(3, '0').slice(0, 3));
    if (t < r.startMs - 5000 || t > r.endMs) continue;
    const c1 = /agy_tool_safety FINISHED/.test(m[5]), c2 = /streamGenerateContent/.test(m[5]);
    if (c1 || c2) counts.push({ t, calls: calls += +c1, turns: turns += +c2 });
  }
  return counts;
}

// The runner's .events.jsonl has no timestamps. Join recognized commands and
// patch items to the matching timestamped human log, and leave unmatched items out.
function codexEvidence(r, log) {
  const found = c.codexLogEvidence(log, r, r.endMs);
  const edits = found.filter((a) => a.k === 'e');
  let cursor = 0;
  for (const e of events(path.join(JOBS, r.name + '.events.jsonl'))) {
    if (e.type !== 'item.completed' || e.item?.type !== 'file_change' || e.item.status !== 'completed') continue;
    for (const change of e.item.changes || []) {
      const idx = edits.findIndex((a, i) => i >= cursor && a.p === change.path);
      if (idx < 0) continue;
      cursor = idx + 1;
      Object.assign(edits[idx], c.editDetails(change.diff || change.patch || ''));
    }
  }
  return found;
}

const blankDecl = { reads: [], targets: [], newFiles: [], mentioned: [] };
const estimateSize = (snap) => snap ? 1 + 0.25 * snap.decl.reads.length + snap.decl.targets.length + 0.15 * snap.decl.kb : 0;
const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), k = (s.length - 1) * q, lo = Math.floor(k);
  return s[lo] + (s[Math.ceil(k)] - s[lo]) * (k - lo);
};
const legacyMedian = (xs) => xs.length >= 3 ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : undefined;
const isWork = (a, isTask, targets = []) => a.render || (c.isEdit(a) || a.shellEdit) &&
  !a.taskEdit && !isTask(a.p || a.shellEdit) &&
  (/\.(?:tsx?|[cm]?js|py|ps1|css|json|svg|md|lua|rs|go|html|sql)$/i.test(a.p || a.shellEdit) ||
    targets.includes(path.win32.basename(a.p || a.shellEdit).toLowerCase()));

function taskEvolution(acts, now, isTask, codex) {
  let snap, last, recordChars = 0, recordTime, editTime;
  const checklist = new Map();
  for (const a of acts) {
    const t = a.resultAt || a.t;
    if (t > now || a.failed) continue;
    if (isTask(a.p) && a.snapshot) {
      snap = a.snapshot;
      if (!checklist.size) for (const [key, done] of snap.checks) checklist.set(key, done);
      if (recordTime && snap.recordChars) recordChars = snap.recordChars;
    }
    if (!(c.isEdit(a) && isTask(a.p) || a.taskEdit || isTask(a.shellEdit))) continue;
    editTime = t;
    for (const [key, done] of a.checks || []) {
      if (done && !checklist.get(key)) last = key;
      checklist.set(key, done);
    }
    if (a.recordChars) { recordChars = a.recordChars; recordTime = t; }
  }
  const done = [...checklist.values()].filter(Boolean).length;
  const total = checklist.size;
  const recordFresh = recordChars >= 40;
  return { snap, prog: total ? { done, total, last } : undefined, taskMtime: editTime,
    recordChars, recordFresh, recordThisRun: recordFresh && (!codex || done * 2 >= total),
    hasRecord: recordFresh && done * 2 >= total };
}

function loadJob(meta, senders) {
  const r = { ...meta, mode: meta.kind, codexText: meta.kind === 'codex', status: 'running', endMs: undefined };
  const logPath = path.join(JOBS, r.name + '.log'), log = read(logPath);
  const counts = r.codexText ? [] : logEvidence(log, meta);
  const codexActs = r.codexText ? codexEvidence(meta, log) : [];
  const ls = r.codexText ? undefined : c.logStats(logPath);
  const id = r.codexText ? undefined : r.mode === 'boost' ? c.boostConvOf(r, ls)
    : r.mode === 'swarm' ? c.swarmOf(r.name, ls, r.conversation)
      : c.convOf(r.name, ls, r.task, r.conversation);
  const roster = id && r.mode === 'swarm' && c.readJson(path.join(c.SWARM_DIR(id), 'members.json'));
  const posts = roster ? events(path.join(c.SWARM_DIR(id), 'board.jsonl')) : [];
  const streams = new Map();
  const readTx = (id, round, now) => {
    if (!streams.has(id)) streams.set(id, events(c.txPath(id)).filter((e) => {
      const t = Date.parse(e.created_at);
      return t >= meta.startMs - 5000 && t <= meta.endMs;
    }));
    if (!streams.get(id).length) return undefined;
    return c.txSignals(streams.get(id), round, now);
  };
  const isTask = c.taskMatch(r.taskPath);
  const at = (now) => {
    const lines = [];
    const state = { ...r };
    const readNow = (id, round) => readTx(id, round, now);
    let tx, work, verifyMs;
    if (id && r.mode === 'boost') {
      const boost = c.boostStats(id, r, senders, now, readNow);
      ({ tx, workActs: work, verifyMs } = boost);
      lines.push(...boost.lines);
    } else if (id && r.mode === 'swarm') {
      state.hive = roster ? c.swarmSignals(id, r, now, roster, {}, c.boardSignals(posts, now), readNow, true, lines)
        : { N: 0, pending: 0, members: [], nWorking: 0, nDone: 0, nPosts: 0, firstAdd: r.startMs };
    } else if (id) {
      tx = readNow(id);
      if (tx) lines.push({ id, tx });
    }
    if (r.mode === 'swarm' && !state.hive) state.hive = {
      N: 0, pending: 0, members: [], nWorking: 0, nDone: 0, nPosts: 0, firstAdd: r.startMs,
    };
    const mine = tx?.acts || [];
    let acts = state.hive ? lines.flatMap((l) => l.tx?.acts || []).sort((a, b) => a.t - b.t) : mine;
    if (r.codexText) {
      acts = codexActs.filter((a) => a.t <= now);
      state.activityStats = { commands: acts.filter((a) => a.k === 'x').length,
        filesChangedCount: new Set(acts.filter(c.isEdit).map((a) => a.p.toLowerCase())).size };
      lines.push({ id: 'codex', tx: { acts } });
    }
    Object.assign(state, taskEvolution(acts, now, isTask, r.codexText));
    const decl = state.snap?.decl || blankDecl;
    const edits = (work || mine).filter((a) => ['e', 'w'].includes(a.k) && !isTask(a.p) && (r.mode !== 'boost' || a.p));
    const targets = new Set([...decl.targets, ...decl.newFiles]);
    if (tx?.lastMs) {
      state.sig = c.workSignals(mine, work || mine, edits, tx, isTask, now, r.startMs, targets, [], verifyMs);
      // The old estimator also treats any edit to the task sheet as record writing.
      state.tx = { firstEditMs: state.sig.firstEditMs, nEditOps: edits.length };
    }
    const seen = (aa) => new Set(aa.map((a) => path.win32.basename(a.p).toLowerCase()));
    const reads = seen(mine.filter((a) => a.k === 'r' && a.p)), changed = seen(edits.filter((a) => a.p));
    state.readCov = decl.reads.length ? decl.reads.filter((f) => reads.has(f)).length / decl.reads.length : undefined;
    state.editCov = targets.size ? [...targets].filter((f) => changed.has(f)).length / targets.size : undefined;
    state.editMs = acts.filter((a) => isWork(a, isTask)).at(-1)?.t;
    state.calls = counts.findLast((a) => a.t <= now)?.calls;
    state.nDeclReads = decl.reads.length;
    state.size = estimateSize(state.snap);
    state.goalMet = tx?.goalMet;
    state.goalPings = tx?.goalPings || 0;
    return { state, acts, lines, targets: [...targets], board: c.boardSignals(posts, now) };
  };
  return { at, isTask, hasSource: !!(id || codexActs.length) };
}

function legacy(state, now, profile, training) {
  const known = training.filter((j) => j.endMs <= now);
  const sameTask = known.filter((j) => j.task && j.task === state.task).sort((a, b) => b.startMs - a.startMs)[0];
  const sameConv = !sameTask && state.conversation && known.filter((j) => j.conversation === state.conversation)
    .sort((a, b) => b.startMs - a.startMs)[0];
  if (sameTask) state.refMs = sameTask.duration;
  if (sameConv) state.fallbackMs = sameConv.duration;
  else state.fallbackMs = legacyMedian(known.filter((j) => j.endMs > now - 2 * DAY && j.duration > 3 * MIN).map((j) => j.duration));
  const src = known.filter((j) => j.size && j.duration > 3 * MIN && j.duration < 240 * MIN);
  const rate = (xs) => legacyMedian(xs.map((j) => j.duration / j.size));
  const ref = state.size && (rate(src.filter((j) => j.model === state.model)) ||
    rate(src.filter((j) => c.fam(j.model) === c.fam(state.model))) || rate(src));
  if (ref) state.learnMs = ref * state.size;
  if (state.refMs && state.learnMs) state.refMs = (2 * state.refMs + state.learnMs) / 3;
  if (state.codexText) return c.segOfCodex(state, now);
  if (state.hive) return c.swarmSeg(state, now);
  return state.sig || state.mode === 'boost' ? c.segOf5(state, now, profile) : c.segOf(state, now);
}

const round = (n) => n == null ? null : Math.round(n * 100) / 100;
function summarize(results) {
  return Object.fromEntries([...new Set(results.map((r) => r.kind))].sort().map((kind) => {
    const js = results.filter((r) => r.kind === kind);
    const errors = js.flatMap((r) => r.errors), pair = (xs) => [round(quantile(xs, .5)), round(quantile(xs, .75))];
    return [kind, { jobs: js.length, samples: js.reduce((s, r) => s + r.samples, 0), etaSamples: errors.length,
      sourceJobs: js.filter((r) => r.source).length, etaError: pair(errors), tail: pair(js.map((r) => r.tail)),
      worst: [...js].sort((a, b) => b.tail - a.tail || a.name.localeCompare(b.name)).slice(0, 5)
        .map(({ name, tail }) => [name, round(tail)]),
      falseFinish: pair(js.map((r) => r.falseFinish)), falseFinishTotal: round(js.reduce((s, r) => s + r.falseFinish, 0)),
      regressions: js.reduce((s, r) => s + r.regressions, 0) }];
  }));
}
const labelOf = (seg) => seg.rework ? '返修第 ' + seg.rework + ' 轮' : (seg.NM || ['读材料', '改文件', '写记录', '收尾'])[seg.stage];
const finish = (seg) => /写记录|收尾|验收汇总/.test(labelOf(seg));
const CASE = 'neon_boost_血字写法照ED';
const CASE_TIMES = ['19:29', '19:50', '20:20'].map((hm) => Date.parse('2026-11-27T' + hm + ':00+08:00'));

// Extract the historical events once. Each candidate then runs against the same cutoffs.
function prepareReplay({ until = Date.now(), days = 7, only, casePoints = true } = {}) {
  process.env.TZ = 'Asia/Taipei';
  const all = jobs().filter((j) => j.endMs <= until);
  const cohort = all.filter((j) => j.endMs > until - days * DAY);
  const tests = cohort.filter((j) => !only || j.name === only);
  if (!tests.length) return { jobs: [], training: [] };
  const senders = c.boostSenders(Math.min(...cohort.map((j) => j.startMs - 5000)), []);
  const profile = c.profLoad(), training = [], prepared = [];
  const included = new Set(tests), eligible = new Set(cohort);
  for (const j of all) {
    const duration = j.endMs - j.startMs;
    if (!included.has(j)) {
      // Within the window, --job suppresses report rows without changing training.
      const size = eligible.has(j) ? loadJob(j, senders).at(j.endMs).state.size : 0;
      training.push({ ...j, duration, size, family: c.modelFamily(j.model) });
      continue;
    }
    const pipe = loadJob(j, senders);
    const final = pipe.at(j.endMs);
    const lastWork = final.acts.findLast((a) => isWork(a, pipe.isTask, final.targets) && !a.failed)?.t || 0;
    const firstWrite = final.acts.find((a) => !a.failed && a.recordChars >= 40 &&
      (a.taskEdit || pipe.isTask(a.p || a.shellEdit)));
    const firstRecord = firstWrite?.resultAt || firstWrite?.t;
    const points = [];
    const grid = [];
    for (let t = j.startMs + STEP; t < j.endMs; t += STEP) grid.push(t);
    const extras = casePoints && j.name === CASE ? CASE_TIMES.filter((t) => t >= j.startMs && t < j.endMs) : [];
    for (const t of [...new Set([...grid, ...extras])].sort((a, b) => a - b)) {
      const input = pipe.at(t), { state } = input;
      const oldProfile = Object.fromEntries(training.filter((j) => j.endMs <= t && profile[j.name])
        .map((j) => [j.name, profile[j.name]]));
      const old = legacy(state, t, oldProfile, training);
      const signal = c.progressSignals(state, t, input.lines, input.board);
      // Avoid retaining the role/board streams in memory for every tuning candidate.
      const { name, startMs, kind, mode, model, queen, size, codexText, refMs, learnMs, fallbackMs, hive, sig } = state;
      points.push({ t, old, signal, grid: grid.includes(t), extra: extras.includes(t),
        state: { name, startMs, kind, mode, model, queen, size, codexText, refMs, learnMs, fallbackMs,
          hive: hive && { nDone: hive.nDone }, sig: sig && { firstEditMs: sig.firstEditMs } } });
    }
    prepared.push({ ...j, points, lastWork, source: pipe.hasSource,
      firstRecordAt: firstRecord ? new Date(firstRecord).toISOString() : null,
      lastWorkAt: lastWork ? new Date(lastWork).toISOString() : null,
      afterRecord: firstRecord ? round((j.endMs - firstRecord) / MIN) : null,
      afterRecordPct: firstRecord ? 100 * (j.endMs - firstRecord) / duration : null,
      afterLastWork: lastWork ? round((j.endMs - lastWork) / MIN) : null });
    training.push({ ...j, duration, size: final.state.size, family: c.modelFamily(j.model) });
  }
  return { jobs: prepared, training };
}

function replayPeerCache() {
  const sources = new Map(), forecasts = new Map();
  return (params) => {
    const key = c.peerParamsKey(params);
    const byState = forecasts.get(key) || new WeakMap();
    forecasts.delete(key);
    forecasts.set(key, byState);
    if (forecasts.size > 16) forecasts.delete(forecasts.keys().next().value);
    const min = params.minPeerMinutes;
    if (!sources.has(min)) sources.set(min, new WeakMap());
    const pool = sources.get(min);
    return (r, now, training, p) => {
      if (!byState.has(r)) {
        if (!pool.has(r)) pool.set(r, c.peerSources(r, now, training, p));
        byState.set(r, c.peerEta(r, now, training, p, pool.get(r)));
      }
      return byState.get(r);
    };
  };
}

function evaluateReplay(jobs, training, params = DEFAULT_FORECAST, { version = 3, after = -Infinity, point, estimatePeer } = {}) {
  const results = [], checkpoints = [];
  for (const j of jobs) {
    const { name, kind, source, firstRecordAt, lastWorkAt, afterRecord, afterRecordPct, afterLastWork } = j;
    const stats = { name, kind, source, firstRecordAt, lastWorkAt, afterRecord, afterRecordPct, afterLastWork,
      samples: 0, tail: 0, falseFinish: 0, regressions: 0, errors: [] };
    const progress = new Map();
    let prev = 0;
    for (const { t, old, state, signal, grid, extra } of j.points) {
      const seg = version ? c.forecastPrediction(state, t, old, signal, training, version, params, progress, estimatePeer) : old;
      const eta = seg.eta > 0 ? seg.eta : null;
      if (t <= after) { prev = seg.pct; continue; }
      const actualMs = j.endMs - t;
      if (extra || point && grid) {
        const row = { name, kind, at: new Date(t).toISOString(), stage: labelOf(seg), pct: seg.pct,
          etaMs: eta, rangeMs: seg.etaRange, over: seg.overPeer, actualMs };
        if (extra) checkpoints.push(row);
        if (point && grid) point(row);
      }
      if (!grid) continue;
      stats.samples++;
      if (eta) stats.errors.push(Math.abs(eta - actualMs) / MIN);
      if (seg.pct >= .95 || (eta && eta <= STEP)) stats.tail += Math.max(0, Math.min(STEP, actualMs - 10 * MIN)) / MIN;
      if (finish(seg)) stats.falseFinish += Math.max(0, Math.min(STEP, j.lastWork - t)) / MIN;
      if (seg.pct < prev - 1e-9) stats.regressions++;
      prev = seg.pct;
    }
    results.push(stats);
  }
  return { results, checkpoints };
}

function main() {
  const argv = process.argv.slice(2);
  const readArg = (name) => argv[argv.indexOf(name) + 1];
  const until = argv.includes('--until') ? Date.parse(readArg('--until')) : Date.now();
  const version = argv.includes('--version') ? Number(readArg('--version')) : 0;
  const days = argv.includes('--days') ? Number(readArg('--days')) : 7;
  const only = argv.includes('--job') ? readArg('--job') : undefined;
  const samplesPath = argv.includes('--samples') ? readArg('--samples') : undefined;
  if (!Number.isFinite(until) || ![0, 1, 2, 3].includes(version) || !Number.isInteger(days) || days < 1) throw Error('参数无效');
  const { jobs, training } = prepareReplay({ until, days, only });
  if (!jobs.length) throw Error('这段时间内没有匹配的已交任务');
  const fd = samplesPath ? fs.openSync(samplesPath, 'w') : undefined;
  const params = argv.includes('--params') ? forecastReader(readArg('--params'))().params : DEFAULT_FORECAST;
  let results, checkpoints;
  try {
    ({ results, checkpoints } = evaluateReplay(jobs, training, params, {
      version, point: fd === undefined ? undefined : (row) => fs.writeSync(fd, JSON.stringify(row) + '\n'),
    }));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  console.log(JSON.stringify({ until: new Date(until).toISOString(), version, groups: summarize(results), checkpoints,
    caseEvidence: results.filter((r) => r.name === CASE).map(({ firstRecordAt, lastWorkAt, afterRecord, afterLastWork }) => ({ firstRecordAt, lastWorkAt, afterRecord, afterLastWork })),
    observation: Object.fromEntries(['single', 'boost', 'swarm', 'goal', 'codex'].map((kind) => {
      const set = results.filter((r) => r.kind === kind && r.afterRecord != null);
      return [kind, { visibleRecords: set.length, afterFirstRecordMins: [round(quantile(set.map((r) => r.afterRecord), .5)),
        round(quantile(set.map((r) => r.afterRecord), .75))],
        afterFirstRecordPct: [.5, .75].map((q) => round(quantile(set.map((r) => r.afterRecordPct), q))) }];
    })) }, null, 2));
}
if (require.main === module) main();
module.exports = { taskEvolution, logEvidence, isWork, quantile, summarize, prepareReplay, evaluateReplay, replayPeerCache };

