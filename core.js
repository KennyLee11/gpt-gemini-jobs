// 扫描派活脚本生成的元数据、日志和任务单，并渲染侧边栏。
//   1. 判死：json 说 running，但开工早于本次开机（蓝屏 / 重启），或记下的 pid 已不在 → 归“失败”，写明原因，并写回 json（其他工具读到也一致）
//   2. 续做识别：同一张任务单、后来又开工的活 → 旧的失败算“已重派”（原来只认名字前缀，“续2 → 续3”认不出来）
//   3. 卡住提醒：运行中但日志 20 分钟没动 → 标“可能卡住”
//   4. 进度：读任务单里的“- [x] / - [ ]”勾选项，显示 完成数/总数 和最后完成的一项
//   5. 状态别名：failed / stopped / killed / crashed 都算失败；加“已交”分页
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TextDecoder } = require('util');
const { randomUUID } = require('crypto');

const resolveJobsDir = (configured) => path.resolve(
  __dirname, configured?.trim() || process.env.TASK_PANEL_JOBS_DIR?.trim() || 'jobs');
let JOBS = resolveJobsDir();
let ROOT = path.dirname(JOBS);
const configureJobsDir = (configured) => {
  const next = resolveJobsDir(configured);
  if (next !== JOBS) PROF = null;   /* 换了任务目录：阶段档案重新从新目录的 .panel 读 */
  JOBS = next;
  ROOT = path.dirname(JOBS);
};
const AVATAR_DIR = path.join(__dirname, 'avatars');
const KEEP_MS = 36 * 3600 * 1000;
const MAX_ROWS = 40;
const STUCK_MS = 20 * 60 * 1000;
const CLAUDE_TIMEOUT_MS = 2 * 3600 * 1000;

// 刷新只复用有限数量的文件摘要。新键超限就淘汰最早写入的一项。
const remember = (cache, key, value, limit = 256) => {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
};

const tail = (file, bytes = 4096) => {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const n = Math.min(bytes, st.size);
      const buf = Buffer.alloc(n);
      const read = fs.readSync(fd, buf, 0, n, st.size - n);
      return buf.toString('utf8', 0, read);
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
};
const lastLine = (text) => {
  const ls = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (ls[ls.length - 1] || '').replace(/^[IWEF]\d{4} [\d:.]+\s+\d+ [\w./-]+:\d+\]\s*/, '');
};
// 细分进度用的日志统计——工具调用次数（agy_tool_safety FINISHED）、模型轮次（streamGenerateContent）、
// 本活允许写的文件（日志开头权限行里的 write_file(...)）。已结束的活按 大小+修改时间 缓存，不重复读。
const LOGC = new Map();
const logStats = (file) => {
  let st; try { st = fs.statSync(file); } catch { return undefined; }
  const key = st.size + ':' + st.mtimeMs, c = LOGC.get(file);
  if (c && c.key === key) return c.v;
  let t = ''; try { t = fs.readFileSync(file, 'utf8'); } catch { return undefined; }
  const calls = (t.match(/agy_tool_safety FINISHED/g) || []).length;
  const turns = (t.match(/streamGenerateContent/g) || []).length;
  const allow = (t.match(/Allow:\[([^\]]*)\]/) || [])[1] || '';
  const writes = [...allow.matchAll(/write_file\(([^)]+)\)/g)].map((m) => m[1]);
  const uuids = [...new Set(t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) || [])];
  const v = { calls, turns, writes, uuids };
  remember(LOGC, file, { key, v });
  return v;
};

// 逐步活动——agy 把每个会话的逐步记录写在 ~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript.jsonl
// （PLANNER_RESPONSE 里有 tool_calls：工具名 + 参数（文件、行号、写入内容）、thinking、token 数）。日志里出现的 UUID 里，
// 哪个会话的第一步提到了本活的任务单，就是它。读出来给面板画：活动时间轴、最近动作、目标文件、当前思路、token。
const BRAIN = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
const CONV = new Map();
const head = (file, bytes = 6000) => {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, bytes, 0));
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
};
const txPath = (id) => path.join(BRAIN, id, '.system_generated', 'logs', 'transcript.jsonl');
const convOf = (name, ls, task, known) => {
  if (known) { remember(CONV, name, known); return known; }     // 元数据里记了对话 id（续做的活）就直接用
  if (CONV.has(name)) return CONV.get(name);
  if (!ls || !task) return undefined;
  const key = path.basename(task).toLowerCase();
  for (const id of ls.uuids || []) {
    const p = txPath(id);
    if (!fs.existsSync(p)) continue;
    if (head(p).replace(/\\\\/g, '\\').toLowerCase().includes(key)) { remember(CONV, name, id); return id; }
  }
  /* 续做的对话开头是上一张任务单 → 再到对话结尾 300KB 里找这张任务单的名字 */
  for (const id of ls.uuids || []) {
    const p = txPath(id);
    if (!fs.existsSync(p)) continue;
    if (tail(p, 300000).replace(/\\\\/g, '\\').toLowerCase().includes(key)) { remember(CONV, name, id); return id; }
  }
  return undefined;
};
const unq = (s) => { s = s == null ? '' : String(s); if (/^".*"$/s.test(s)) { try { s = JSON.parse(s); } catch { /* 原样 */ } } return s; };
const kindOf = (n) => /run|command|shell|terminal|exec/i.test(n) ? 'x' : /write|create|save/i.test(n) ? 'w' : /replace|edit|patch|insert|modify/i.test(n) ? 'e' : /read|view|open|cat/i.test(n) ? 'r' : /list|find|grep|search|glob|dir/i.test(n) ? 's' : 'o';
const isEdit = (a) => a.p && (a.k === 'e' || a.k === 'w');
const recordHeading = /^#{2,3}[ \t]*[^\r\n#]*?(?:完成|修改)记录(?!要写)[^\r\n]*\r?\n/im;
/* 费时命令识别：内置通用规则（任何 xxx_frames 脚本、stills.py、remotion 渲染；tsc / node --test / pytest 自检），
   另可在设置 geminiJobs.extraCommands 里补自己项目的脚本名（正则片段，按命令里的独立词匹配）；
   回测子进程从环境变量 TASK_PANEL_RENDER_EXTRA / TASK_PANEL_CHECK_EXTRA 读同一份 */
const RENDER_BASE = /(?:^|[\s"'\\/])(?:[\w-]*_frames|stills\.py)(?=[\s."'\\/]|$)|\bremotion\s+(?:still|render)\b/i;
const CHECK_BASE = /\b(?:tsc|node\s+--test|pytest)\b/i;
const withExtra = (base, extra) => {
  const s = String(extra || '').trim();
  if (!s) return base;
  try {
    const e = new RegExp('(?:^|[\\s"\'\\\\/])(?:' + s + ')(?=[\\s."\'\\\\/]|$)', 'i');
    return { test: (x) => base.test(x) || e.test(x), extra: s };
  } catch { return base; }
};
let renderCommand = withExtra(RENDER_BASE, process.env.TASK_PANEL_RENDER_EXTRA);
let checkCommand = withExtra(CHECK_BASE, process.env.TASK_PANEL_CHECK_EXTRA);
const configureCommands = (extra) => {
  renderCommand = withExtra(RENDER_BASE, extra?.render);
  checkCommand = withExtra(CHECK_BASE, extra?.check);
};
const checkChanges = (body) => [...body.matchAll(/^\s*\+?\s*-\s*\[([ xX])\]\s*(\S[^\r\n]*)/gm)]
  .map((m) => [m[2].trim(), m[1] !== ' ']);
const editDetails = (body) => {
  const heading = recordHeading.exec(body);
  const recordChars = heading ? body.slice(heading.index + heading[0].length)
    .split(/^#{1,2}[ \t]/m, 1)[0].replace(/<!--[\s\S]*?-->|\s/g, '').length : 0;
  return { recordChars, checks: checkChanges(body) };
};
const taskMatch = (task) => {
  const normalize = (p) => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p);
  const normalized = normalize(task || '');
  const name = path.basename(normalized);
  return (p) => {
    if (!name || !p) return false;
    const other = normalize(p);
    return path.isAbsolute(normalized) && path.isAbsolute(other)
      ? other === normalized : path.basename(other) === name;
  };
};
// 检查费时的渲染和无显式文件改动事件的常见脚本写入。
const commandEvidence = (command, task) => {
  const evidence = { render: renderCommand.test(command), check: checkCommand.test(command) };
  const writer = /\b(?:Add-Content|Set-Content|Out-File|WriteAllText|AppendAllText|write_text|writeFile(?:Sync)?)\b/i.test(command);
  if (!writer) return evidence;
  const name = path.basename(task || '');
  const taskMention = name && command.toLowerCase().includes(name.toLowerCase());
  if (taskMention || !task && /(?:完成|修改)记录|\[[xX]\]/.test(command)) Object.assign(evidence, editDetails(command.replace(/\\r\\n|\\n/g, '\n')), { taskEdit: !!taskMention });
  evidence.shellEdit = /(?:Add-Content|Set-Content|Out-File|WriteAllText|AppendAllText|writeFile(?:Sync)?)[\s\S]{0,150}?['"]([^'"\r\n]+\.(?:tsx?|[cm]?js|py|ps1|css|json|md))['"]/i.exec(command)?.[1];
  return evidence;
};
const editBody = (raw) => {
  const body = unq(raw);
  if (!body.startsWith('"')) return body;
  // Antigravity can truncate a JSON-encoded tool argument mid-string.
  return body.slice(1, body.endsWith('"') ? -1 : undefined)
    .replace(/\\[nrt"\\]/g, (c) => ({ '\\n': '\n', '\\r': '\r', '\\t': '\t', '\\"': '"', '\\\\': '\\' })[c]);
};
const TXC = new Map();
const ARCHIVE_QUEUE = new Map();
const queueArchive = (key, read) => {
  const empty = !ARCHIVE_QUEUE.size;
  ARCHIVE_QUEUE.set(key, read);
  if (!empty) return;
  const pump = () => {
    const deadline = performance.now() + 14;
    do {
      const [key, read] = ARCHIVE_QUEUE.entries().next().value;
      ARCHIVE_QUEUE.delete(key);
      read();
    } while (ARCHIVE_QUEUE.size && performance.now() < deadline);
    if (ARCHIVE_QUEUE.size) setImmediate(pump);
  };
  setImmediate(pump);
};
const TX_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const boostRoutine = (text) => {
  const matches = [...text.replace(/\*/g, '').matchAll(/\b(Solo|Delegation)\s*(?:routine\b|[（(][^）)\n]+[）)]\s*(?:流程|routine\b))/gi)];
  const routines = new Set(matches.map((m) => m[1].toLowerCase()));
  return routines.size === 1 ? routines.values().next().value : undefined;
};
const jsonLines = function* (lines) {
  for (const l of lines) {
    if (!l.trim()) continue;
    try { yield JSON.parse(l); } catch { yield null; }
  }
};
const txStats = (id, round, archive = false, defer = false) => {
  const p = txPath(id);
  let st; try { st = fs.statSync(p); } catch { return undefined; }
  const cacheKey = (round ? p + ':' + round.from + ':' + round.to : p) + (archive ? ':closed' : '');
  const key = st.size + ':' + st.mtimeMs, c = TXC.get(cacheKey);
  if (c && c.key === key) return c.v;
  if (defer) {
    queueArchive(cacheKey, () => txStats(id, round, archive));
    return undefined;
  }
  let lines = []; try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/); } catch { return undefined; }
  const v = txSignals(archive ? archivedEvents(lines, !!round) : jsonLines(lines), round, Infinity, archive);
  remember(TXC, cacheKey, { key, v }, 768);
  return v;
};
// Completed cards need edit counts and timing. Large tool output and thinking
// are omitted when they cannot affect the summary or a subagent link.
const archivedEvents = function* (lines, readInvokes) {
  for (const line of lines) {
    if (!line.trim()) continue;
    const meta = /^\s*\{\s*"step_index"\s*:\s*\d+,\s*"source"\s*:\s*"[^"]*",\s*"type"\s*:\s*"GENERIC",\s*"status"\s*:\s*"([^"]*)",\s*"created_at"\s*:\s*"([^"]*)"/.exec(line);
    if (meta && !(readInvokes && line.includes('Created the following subagent'))) {
      yield { type: 'GENERIC', status: meta[1], created_at: meta[2] };
      continue;
    }
    try { yield JSON.parse(line); } catch { yield null; }
  }
};
const observedModel = (value) => typeof value === 'string' &&
  /^[a-z][a-z0-9.]*[-/][a-z0-9._/-]+$/i.test(value.trim()) ? value.trim() : undefined;
const txSignals = (events, round, now = Infinity, archive = false) => {
  const acts = [], intents = [], tok = [];   // tok：[时刻, 累计输出 token]——长考时没有工具调用，但输出 token 在涨，是“还在推进”的信号
  let out = 0, ctx = 0, steps = 0, lastMs = 0, lastType = '', lastTools = [];
  // 与 swarm_board 相同，GENERIC 结果按调用下标对应；等待命令必须自己成功且整批结果已到。
  let idle, waitIndex = -1, resultCount = 0, waitDone = false, swarmActivity = '';
  let model, modelAt = 0;
  const boost = round ? { invokes: new Map(), stepTimes: new Map() } : undefined;
  let firstMs = 0, finalText = '', invokeArgs = [], finalAt = 0;
  let goalOn = false, goalPings = 0, goalMet = false;
  for (const r of events) {
    if (!r || typeof r !== 'object') { idle = false; waitIndex = -1; continue; }
    const t = Date.parse(r.created_at) || 0;
    if (!t || t > now || round && (t < round.from || t > round.to)) continue;
    if (!firstMs) firstMs = t;
    lastMs = Math.max(lastMs, t); lastType = r.type;
    if (r.type === 'GENERIC') {
      const result = lastTools[resultCount];
      if (result) {
        result.resultAt = t;
        result.failed = !!r.status && r.status !== 'DONE';
        if (!archive && result.k === 'r' && /\.md$/i.test(result.p) && !result.failed) {
          const body = String(r.content || '').split(/\r?\n/)
            .filter((line) => /^\d+: /.test(line)).map((line) => line.replace(/^\d+: /, '')).join('\n');
          if (body) result.snapshot = { ...editDetails(body), decl: declareTask(body) };
        }
      }
      if (boost && invokeArgs[resultCount] && r.status === 'DONE') {
        const id = /Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([^"]+)"/i.exec(r.content || '')?.[1];
        if (id && TX_ID.test(id)) boost.invokes.set(id, invokeArgs[resultCount]);
      }
      if (resultCount === waitIndex) waitDone = r.status === 'DONE';
      resultCount++;
      idle = waitIndex >= 0 && waitDone && resultCount >= lastTools.length;
      continue;
    }
    waitIndex = -1;
    idle = false;
    if (r.type === 'USER_INPUT') swarmActivity = '';
    /* /goal 活——第一条输入以 /goal 开头；之后系统 / 用户插进来的“继续朝目标推进”消息算一轮自检；模型回复里出现 GOAL_COMPLETE 标记 = 目标达成 */
    if (r.type === 'USER_INPUT' && !goalOn && /^\s*(?:<USER_REQUEST>\s*)?\/goal\b/.test(String(r.content || ''))) goalOn = true;
    else if (goalOn && (r.type === 'SYSTEM_MESSAGE' || r.type === 'USER_INPUT') && /\bgoal\b|目标/i.test(String(r.content || ''))) goalPings++;
    if (r.type === 'PLANNER_RESPONSE' && !r.tool_calls?.length && /(?:^|\n)\s*[*\`]*GOAL_COMPLETE\b/m.test(String(r.content || r.response || ''))) goalMet = true;
    if (r.type !== 'PLANNER_RESPONSE') continue;
    const usedModel = observedModel(r.model);
    if (usedModel && t >= modelAt) { model = usedModel; modelAt = t; }
    steps++;
    const text = String(r.content || r.response || '');
    finalAt = (!r.status || r.status === 'DONE') && !r.tool_calls?.length && text.trim() ? t : 0;
    if (boost) {
      const text = String(r.content || r.response || '');
      if (!boost.routine && (!r.source || r.source === 'MODEL')) boost.routine = boostRoutine(text);
      finalText = !r.status || r.status === 'DONE' ? text.trim() : '';
      boost.stepTimes.set(r.step_index, t);
      invokeArgs = (r.tool_calls || []).map((tc) => tc.name === 'invoke_subagent'
        ? { type: unq(tc.args?.TypeName), role: unq(tc.args?.Role), ms: t } : undefined);
    }
    out += r.output_tokens || 0;
    if (!archive) tok.push([t, out]);
    ctx = (r.input_tokens || 0) + (r.cache_read_tokens || 0);
    const th = !archive && String(r.thinking || '').split(/\n/).map((x) => x.trim()).find((x) => x.length > 12 && !/^I'm thinking through/i.test(x));
    if (th) intents.push({ t, s: th.replace(/\*\*/g, '') });
    lastTools = [];
    for (const tc of r.tool_calls || []) {
      const a = tc.args || {};
      const f = unq(a.Path || a.AbsolutePath || a.TargetFile || a.FilePath || a.File || a.DirectoryPath || a.SearchPath || '');
      const body = unq(a.Content || a.CodeContent || a.ReplacementContent || a.CodeEdit || '');
      const k = kindOf(tc.name || '');
      const act = { t, k, tool: tc.name, p: f, f: f ? path.basename(f) : '', n: body ? body.length : 0 };
      if (a.StartLine || a.EndLine) act.rg = unq(a.StartLine) + '–' + unq(a.EndLine);
      if (!archive && isEdit(act) && /\.md$/i.test(f)) {
        const detail = editBody(a.Content || a.Replacement || a.ReplacementContent || a.CodeEdit || a.ReplacementChunks || '');
        Object.assign(act, editDetails(detail));
        if (!act.recordChars && unq(a.Append) === 'true' && /完成记录|修改记录/.test(detail) &&
          detail.trim().length >= 160) act.recordChars = detail.trim().length;
      }
      if (tc.name === 'invoke_subagent' || /^swarm_(?:add|spawn|wake)/.test(tc.name)) act.dispatch = true;
      if (tc.name === 'swarm') {
        const action = unq(a.action || a.Action).toLowerCase();
        if (/^(?:add|wake|resume|restart)$/.test(action)) act.dispatch = true;
        if (action === 'wait') act.swarmWait = true;
      }
      if (k === 'x') {
        const command = unq(a.CommandLine || a.Command || a.command || '');
        act.cmd = command.slice(0, 120);
        if (!archive) Object.assign(act, commandEvidence(command, round?.task));
        act.f = act.f || act.cmd.split(/\s+/).slice(0, 3).join(' ');
      }
      /* 联网搜索（search_web 的参数是 query）、读网页（Url）没有文件路径，原来只显示“–”；改为显示搜索词 / 网址 */
      const q = unq(a.query || a.Query || a.SearchQuery || '');
      const u = unq(a.Url || a.URL || a.url || '');
      if (!act.f && q) { act.f = '搜：' + q.slice(0, 80); act.p = q; }
      else if (!act.f && u) { act.f = u.replace(/^https?:\/\//, '').slice(0, 80); act.p = u; }
      acts.push(act); lastTools.push(act);
    }
    resultCount = 0; waitDone = false;
    waitIndex = lastTools.findIndex((a) => a.tool === 'swarm_wait' || a.swarmWait ||
      (boost && /^(?:wait_for_(?:message|subagent)|subagent_wait)$/.test(a.tool)));
    idle = !lastTools.length;
    const last = lastTools.at(-1);
    if (waitIndex >= 0) swarmActivity = '';
    else if (last) {
      const args = r.tool_calls.at(-1).args || {};
      swarmActivity = (unq(args.toolSummary || args.toolAction) ||
        ({ r: '读 ', w: '写 ', e: '改 ', s: '查 ', x: '跑 ' }[last.k] || '') + (last.f || last.tool)).slice(0, 120);
    } else if (!archive) {
      const headings = String(r.thinking || '').matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g);
      for (const match of headings) swarmActivity = match[1];
    }
  }
  /* 最后一行是带工具调用的模型回合 → 工具正在执行；最后一行是工具结果 → 模型在想下一步 */
  const phase = lastType === 'PLANNER_RESPONSE' && lastTools.length ? 'tool' : 'think';
  const v = { acts, intents, out, ctx, steps, lastMs, phase, lastTools, tok, lastType, idle, swarmActivity, goalOn, goalPings, goalMet, firstMs, finalAt, model, modelAt };
  if (boost) {
    const waiting = /\b(?:waiting|awaiting|will wait)\b|等待|待.{0,20}(?:回报|汇报|完成后)/i.test(finalText);
    boost.state = lastType === 'PLANNER_RESPONSE' && !lastTools.length && finalText
      ? (waiting ? 'waiting' : 'done')
      : idle && waitIndex >= 0 ? 'waiting' : 'working';
    Object.assign(v, { boost, firstMs });
  }
  return v;
};

// ———— 蜂群（agy 自带 /swarm：协调者 + 若干工人，各自一个对话，靠共享留言板协作）————
// 数据（只读）：<brain>/<协调者对话>/.system_generated/swarm/ 下 members.json（名册：模型、是否撤掉）、plan.json（每个工人的任务）、
// board.jsonl（留言板，一行一帖 {seq, agent, text, time}）；每个成员自己的 transcript 给出步数、当前动作、最后活动时间。
// 成员状态照 swarm_board 侧栏的判法：撤掉 = killed；最后一步是不带工具的回复、或最后一批工具里有 swarm_wait（挂起等留言）= waiting；其余 = working。
const SWARM_DIR = (id) => path.join(BRAIN, id, '.system_generated', 'swarm');
const SWC = new Map();
const swarmOf = (name, ls, known) => {
  // 不缓存未命中。重用活名时优先检查当前元数据，旧名册消失也会重新查找。
  const ids = new Set(ls?.uuids || []);
  const cached = SWC.get(name);
  for (const id of new Set([known, ids.has(cached) && cached, ...ids])) {
    if (id && fs.existsSync(path.join(SWARM_DIR(id), 'members.json'))) { remember(SWC, name, id); return id; }
  }
  return undefined;
};
const utf8Json = new TextDecoder('utf-8', { fatal: true });
const decodeJson = (buffer) => {
  let text;
  try { text = utf8Json.decode(buffer); }
  catch { text = new TextDecoder('gbk', { fatal: true }).decode(buffer); }
  return JSON.parse(text);
};
const readJson = (p) => { try { return decodeJson(fs.readFileSync(p)); } catch { return undefined; } };
// /boost 子代理的首条业务消息指向直接上级。部分代理先写一条 SDK 引导。
const BOOST_INTRO = new Map();
const BOOST_DESC = new Map();
const boostIntro = (id) => {
  if (BOOST_INTRO.has(id)) return BOOST_INTRO.get(id);
  const lines = head(txPath(id), 8192).trimStart().split(/\r?\n/);
  let firstMs = 0;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { /* 长首行仍可读到消息头 */ }
    const type = event?.type || /"type"\s*:\s*"([^"]+)"/.exec(line)?.[1];
    const t = Date.parse(event?.created_at || /"created_at"\s*:\s*"([^"]+)"/.exec(line)?.[1]) || 0;
    firstMs ||= t;
    const content = event?.content || line;
    const sender = /\[Message\][ \t]+(?:timestamp=\S+[ \t]+)?sender\s*=\s*([0-9a-f-]+)\b/i.exec(content)?.[1];
    const origin = event?.source || /"source"\s*:\s*"([^"]+)"/.exec(line)?.[1];
    const system = type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT' && origin !== 'USER_EXPLICIT' && /<SYSTEM_MESSAGE>/.test(content);
    if (system && sender && TX_ID.test(sender)) {
      const v = { parent: sender, ms: t || firstMs };
      remember(BOOST_INTRO, id, v, 1024);
      return v;
    }
    // 未写完的引导或消息应在下次扫描再读。
    if (!event && (!type || system)) return undefined;
    if (!system) {
      const v = { ms: firstMs, root: i === 0 && type === 'USER_INPUT' && /(?:^|<USER_REQUEST>(?:\s|\\[nr])*)\/boost\b/i.test(content) };
      remember(BOOST_INTRO, id, v, 1024);
      return v;
    }
  }
  return undefined;
};

let boostDirs = { ids: new Map() };
const boostSenders = (from, logIds) => {
  let st;
  try { st = fs.statSync(BRAIN); } catch { /* 刚安装时可能还没有会话 */ }
  if (st && st.mtimeMs !== boostDirs.ms) {
    try {
      const ids = new Map();
      for (const d of fs.readdirSync(BRAIN, { withFileTypes: true })) {
        if (!d.isDirectory() || !TX_ID.test(d.name)) continue;
        let ms = boostDirs.ids.get(d.name);
        if (ms == null) {
          const dir = fs.statSync(path.join(BRAIN, d.name), { throwIfNoEntry: false });
          if (!dir) continue;
          ms = Math.max(dir.birthtimeMs, dir.mtimeMs);
        }
        ids.set(d.name, ms);
      }
      boostDirs = { ms: st.mtimeMs, ids };
    } catch { /* 下次扫描重试 */ }
  }
  const byParent = new Map();
  const candidates = new Set(logIds);
  for (const [id, ms] of boostDirs.ids) if (ms >= from) candidates.add(id);
  for (const id of candidates) {
    const intro = boostIntro(id);
    if (!intro?.parent || intro.ms < from) continue;
    if (!byParent.has(intro.parent)) byParent.set(intro.parent, []);
    byParent.get(intro.parent).push(id);
  }
  return byParent;
};

const boostDescriptors = (parent) => {
  const dir = path.join(BRAIN, parent, '.system_generated', 'subagents');
  let files;
  try { files = fs.readdirSync(dir); } catch { return []; }
  const found = [];
  for (const f of files) {
    if (!f.endsWith('.json') || !TX_ID.test(f.slice(0, -5))) continue;
    const p = path.join(dir, f);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    const c = BOOST_DESC.get(p);
    let v = c?.v;
    if (!c || c.ms !== st.mtimeMs || c.size !== st.size) {
      const d = readJson(p);
      if (!d) continue;
      v = { conv: f.slice(0, -5), step: d.spawnStepIndex, type: d.subagentDescriptor?.typeName, role: d.subagentDescriptor?.role };
      remember(BOOST_DESC, p, { ms: st.mtimeMs, size: st.size, v }, 128);
    }
    found.push(v);
  }
  return found;
};

const boostConvOf = (r, ls) => {
  let id = r.conversation || convOf(r.name, ls, r.task, undefined) ||
    ls?.uuids.find((id) => boostIntro(id)?.root);
  if (!id || !TX_ID.test(id)) return undefined;
  // 日志较早出现的也可能是子代理。若由日志发现，沿消息头回到协调者。
  if (!r.conversation) {
    const seen = new Set();
    let parent;
    while (!seen.has(id) && (parent = boostIntro(id)?.parent)) {
      seen.add(id);
      id = parent;
    }
  }
  return id;
};

const boostStats = (id, r, byParent, now = Infinity, readTx = txStats) => {
  const round = { from: r.startMs - 5000, to: Math.min(now, r.endMs ? r.endMs + 5000 : Infinity), task: r.taskPath || r.task };
  const root = readTx(id, round);
  const routine = root?.boost.routine || 'deciding';
  const subs = [], subTx = [];
  const seen = new Set([id]), queue = [{ id, tx: root }];
  for (const node of queue) {
    const children = new Map(node.tx?.boost.invokes);
    for (const d of boostDescriptors(node.id)) {
      const known = children.get(d.conv);
      if (!known) children.set(d.conv, d);
      else children.set(d.conv, { ...known, type: d.type || known.type, role: d.role || known.role });
    }
    for (const id of byParent.get(node.id) || []) if (!children.has(id)) children.set(id, {});
    const rows = [];
    for (const [conv, d] of children) {
      if (seen.has(conv)) continue;
      const intro = boostIntro(conv);
      if (intro?.parent && intro.parent !== node.id) continue;
      const spawnedMs = intro?.ms || d.ms || node.tx?.boost.stepTimes.get(d.step) || 0;
      if (spawnedMs && spawnedMs > round.to) continue;
      // 续做（-Conversation）时协调者会复用上一轮的子代理、再由它派新孙代理。上一轮出生的子代理
      // 只要本轮窗口内有活动就纳入，否则整棵树丢失，面板只看到在等的根对话 → 误报“可能卡住 · 静 4x 分”。
      if (spawnedMs && spawnedMs < round.from && !readTx(conv, round)?.lastMs) continue;
      // 续做时父描述目录还会保留旧子代理，缺少本轮出生证据的条目不纳入。
      if (!spawnedMs && d.step != null) continue;
      const tx = readTx(conv, round);
      if (!tx?.lastMs && !spawnedMs && !d.type) continue;
      const type = d.type || '未知';
      const role = /improv|review|verif|\bqa\b|验证|验收|审查|复核/i.test(type + ' ' + (d.role || ''))
        ? '验证' : '干活';
      const files = new Map();
      for (const a of tx?.acts || []) {
        if (a.p && (a.k === 'w' || a.k === 'e')) files.set(a.p.toLowerCase(), a.f);
      }
      seen.add(conv);
      rows.push({ id: conv, parent: node.id, tx, sub: {
        conv, type, role, spawnedMs, state: tx?.boost.state || 'waiting', steps: tx?.steps || 0,
        lastMs: tx?.lastMs || 0, doing: '', nEdit: files.size, edits: [...files.values()],
      } });
    }
    rows.sort((a, b) => (a.tx?.firstMs || 0) - (b.tx?.firstMs || 0) || a.id.localeCompare(b.id));
    queue.push(...rows);
    for (const row of rows) {
      subs.push(row.sub);
      if (row.tx) subTx.push(row.tx);
    }
  }
  const waitingOnChild = new Set();
  for (let i = queue.length - 1; i > 0; i--) {
    const { id, parent, tx, sub } = queue[i];
    if (sub.state === 'done' && waitingOnChild.has(id)) sub.state = 'waiting';
    if (sub.state !== 'done') waitingOnChild.add(parent);
    if (sub.state === 'working') sub.doing = tx.swarmActivity;
  }
  const all = root ? [root, ...subTx] : subTx;
  const latest = all.reduce((a, b) => !a || b.lastMs > a.lastMs ? b : a, undefined);
  let tx = latest;
  if (latest && subTx.length) {
    // 保留现有 r.tx 入口，供旧前端显示整棵树的时间轴、最新步骤及动作。
    const byTime = (a, b) => a.t - b.t;
    let out = 0;
    const tok = all.flatMap((x) => x.tok.map(([t, n], i) => [t, n - (x.tok[i - 1]?.[1] || 0)]))
      .sort((a, b) => a[0] - b[0]).map(([t, n]) => [t, out += n]);
    tx = {
      ...latest, acts: all.flatMap((x) => x.acts).sort(byTime),
      intents: all.flatMap((x) => x.intents).sort(byTime),
      out, tok, steps: all.reduce((n, x) => n + x.steps, 0),
    };
  }
  const lastMs = latest?.lastMs || 0;
  const workActs = routine === 'delegation' || (routine !== 'solo' && subTx.length)
    ? subTx.flatMap((x) => x.acts).sort((a, b) => a.t - b.t) : undefined;
  const verifier = queue.slice(1).find((n) => n.sub.role === '验证' && n.sub.steps > 0);
  const allDone = subs.length && subs.every((s) => s.state === 'done');
  return {
    tx, workActs, lines: queue.map((node) => ({ id: node.id, tx: node.tx, ...node.sub })), data: { routine, subs, lastMs },
    verifyMs: verifier?.tx.firstMs || (allDone ? Math.max(...subs.map((s) => s.lastMs)) : 0),
  };
};

const isMonitor = (n) => /^(?:stall[-_])?monitor(?:[-_]\d+)?$/i.test(n);
const isAux = (n) => isMonitor(n) || /^narrator(?:[-_]\d+)?$/i.test(n);
const mentionsOf = (t) => [...String(t).matchAll(/(?:^|[^\w@])@([A-Za-z0-9][\w-]*)/g)].map((m) => m[1].toLowerCase());
const isDonePost = (t) => /^\s*(?:@[\w-]+\s+)*\[done\]/i.test(String(t));
const boardMs = (s) => Date.parse(String(s || '').replace(' ', 'T')) || 0;   // 留言板时间是本地 “YYYY-MM-DD HH:MM:SS”
// 按出现顺序返回完整正文的数字帖号，支持紧贴中文的“见#12”，不从英文单词或路径中截取。
const refsOf = (text) => [...new Set(Array.from(String(text).matchAll(/(?<![\w&#/-])#([1-9]\d*)(?![\w-])/g),
  (match) => Number(match[1])).filter(Number.isSafeInteger))];
// agy 将未挂起且超过十分钟没有动作的成员标为停滞。新帖子也算活动；群内只要有人动就重计。
const SWARM_STALE_MS = 10 * 60 * 1000;
const BOARDC = new Map();
const boardStats = (file) => {
  // 一轮只扫一次留言板，缓存每人计数、交付标记和最近八帖，不留整份正文。
  const summary = { authors: new Map(), posts: [], nPosts: 0, firstMs: 0, lastPostMs: 0, lastActivityMs: 0 };
  let st, text;
  try {
    st = fs.statSync(file);
    const cached = BOARDC.get(file);
    if (cached && cached.size === st.size && cached.ms === st.mtimeMs) return cached.summary;
    text = fs.readFileSync(file, 'utf8');
  } catch { return summary; }   // 组建中还没有第一帖
  boardSignals(jsonLines(text.split(/\r?\n/)), Infinity, summary);
  remember(BOARDC, file, { size: st.size, ms: st.mtimeMs, summary }, 128);
  return summary;
};
const boardSignals = (posts, now, summary = { authors: new Map(), posts: [], nPosts: 0, firstMs: 0, lastPostMs: 0, lastActivityMs: 0 }) => {
  const recent = [], gates = [];
  for (const p of posts) {
    if (!p || !Number.isSafeInteger(p.seq) || typeof p.agent !== 'string') continue;
    const at = boardMs(p.time);
    if (!at || at > now) continue;
    if (isDonePost(p.text)) gates.push({ t: at, kind: 'delivery', agent: p.agent });
    if (/\[rework\]|(?:验收|复审).{0,12}(?:退回|打回|不通过|不合格)|请.{0,8}返修/i.test(p.text)) gates.push({ t: at, kind: 'rejected' });
    const author = summary.authors.get(p.agent) || { count: 0, done: false, doneAt: 0, lastPostMs: 0 };
    author.count++;
    // Only attribute a model to the post's own author, never to recipients of a brief.
    const declaredModel = observedModel(p.applied_model || p.model) || (p.kind !== 'brief' && observedModel(
      /(?:我的模型(?:是|为|[：:])|\bmy model (?:is|:)\s*)\s*[`"'“]?([a-z][a-z0-9.]*-[a-z0-9._/-]+)/i.exec(p.text || '')?.[1]));
    if (declaredModel && at >= (author.modelAt || 0)) { author.model = declaredModel; author.modelAt = at; }
    if (isDonePost(p.text)) { author.done = true; author.doneAt = at; }
    author.lastPostMs = Math.max(author.lastPostMs, at);
    summary.authors.set(p.agent, author);
    if (!summary.nPosts) summary.firstMs = at;
    summary.lastPostMs = at;
    summary.lastActivityMs = Math.max(summary.lastActivityMs, at);
    summary.nPosts++;
    recent.push({ ...p, at });
    if (recent.length > 8) recent.shift();
  }
  summary.gates = gates;
  summary.posts = recent.reverse().map((p) => ({
    seq: p.seq, from: p.agent, agent: p.agent, to: mentionsOf(p.text).slice(0, 3), ms: p.at, at: p.at,
    done: isDonePost(p.text), refs: refsOf(p.text),
    text: String(p.text).replace(/^\s*(?:@[\w-]+\s+)*(\[done\]\s*)?/i, '').replace(/\s+/g, ' ').slice(0, 220),
  }));
  return summary;
};
const swarmStats = (id, r, now, lines, archiveTx) => {
  const dir = SWARM_DIR(id);
  const mem = readJson(path.join(dir, 'members.json'));
  if (!mem) return undefined;
  const plan = readJson(path.join(dir, 'plan.json')) || {};
  const board = boardStats(path.join(dir, 'board.jsonl'));
  const readTx = r.status === 'running' ? txStats : archiveTx;
  return swarmSignals(id, r, now, mem, plan, board, readTx, false, lines);
};
const swarmSignals = (id, r, now, mem, plan, board, readTx, replay = false, lines) => {
  const members = [];
  const tasks = plan.tasks || {};
  let lastGroupActivity = Math.max(r.startMs, board.lastActivityMs);
  for (const [nm, m] of Object.entries(mem.members || {})) {
    const supervisor = isMonitor(nm) || isMonitor(m.role);
    const role = m.role === 'coordinator' || nm === 'coordinator' ? 'queen'
      : supervisor || isAux(nm) || (m.role && m.role !== 'worker') ? 'aux' : 'worker';
    const tx = m.conversation_id ? readTx(m.conversation_id) : undefined;
    if (replay && !tx?.lastMs && !board.authors.has(nm)) continue;
    const author = board.authors.get(nm);
    const handoff = r.queenFallbackAt || Date.parse(r.queenFallback);
    const model = role === 'queen' && handoff <= now
      ? (tx?.model && tx.model !== r.queen ? tx.model : r.model || tx?.model || m.applied_model || m.model || '')
      : (tx?.model || author?.model || (replay && role === 'queen' && r.queen) ||
        m.applied_model || (role === 'queen' && r.queen) || m.model || m.desired_model || '');
    const done = role === 'worker' && !!author?.done;
    const parked = tx?.idle ?? (m.wake_mode === 'mentions' || m.wake_mode === 'anything');
    const state = !replay && m.killed ? 'killed' : parked ? 'waiting' : 'working';
    if (lines) lines.push({ id: m.conversation_id || nm, name: nm, tx, role, state, done, doneAt: author?.doneAt });
    const edits = tx ? tx.acts.filter((a) => a.k === 'w' || a.k === 'e') : [];
    const steps = tx ? tx.steps : 0;
    /* 撤掉未交仍占一个任务，没有可验收的交付，显示空格和撤销标记。 */
    let p = 0;
    if (role === 'worker') {
      if (done) p = 1;
      else if (!m.killed) {
        p = 0.9 * (1 - Math.exp(-steps / 16));
        if (edits.length) p = Math.max(p, 0.35 + 0.5 * (1 - Math.exp(-edits.length / 4)));
        p = Math.min(0.9, p);
      }
    }
    const doing = state === 'working' ? tx?.swarmActivity || '' : '';
    const lastActMs = tx?.lastMs || 0;
    const lastActivity = Math.max(r.startMs, lastActMs, author?.lastPostMs || 0);
    lastGroupActivity = Math.max(lastGroupActivity, lastActMs);
    const stale = r.status === 'running' && state === 'working' && !done && now - lastActivity > SWARM_STALE_MS;
    members.push({
      nm, role, supervisor, model, state, done, cut: !!m.killed && !done, p,
      steps, out: tx ? tx.out : 0, lastMs: lastActMs, lastActMs, stale, doing,
      nEdit: new Set(edits.map((a) => a.p.toLowerCase())).size, nPost: author?.count || 0,
      task: tasks[nm] || '', ws: m.workspace_mode || 'inherit',
    });
  }
  const order = { queen: 0, worker: 1, aux: 2 };
  members.sort((a, b) => (order[a.role] - order[b.role]) || a.nm.localeCompare(b.nm));
  const workers = members.filter((m) => m.role === 'worker');
  /* 分母：已加进来的工人 ∪ plan 里列了任务、还没加进来的 */
  const pending = replay ? 0 : Object.keys(tasks).filter((k) => k !== 'coordinator' && !isAux(k) && !Object.hasOwn(mem.members || {}, k)).length;
  const N = workers.length + pending;
  const nDone = workers.filter((w) => w.done).length;
  const killed = members.filter((m) => m.state === 'killed');
  const nWorking = workers.filter((w) => w.state === 'working' && !w.done).length;
  const workPct = N ? workers.reduce((a, w) => a + w.p, 0) / N : 0;
  const firstAdd = board.firstMs || r.startMs;
  return {
    conv: id, title: mem.title || (plan.goal && plan.goal.title) || '', goal: plan.goal && plan.goal.line || '',
    members, N, nDone, pending, workPct, firstAdd,
    nWorking, nKilled: killed.length, nKilledDone: killed.filter((m) => m.done).length,
    stale: r.status === 'running' && nWorking > 0 && now - lastGroupActivity > SWARM_STALE_MS,
    nWaiting: workers.filter((w) => w.state === 'waiting' && !w.done).length,
    nPosts: board.nPosts, gates: board.gates, posts: board.posts, lastPostMs: board.lastPostMs,
  };
};
/* 蜂群三段：派工（还没加工人）/ 并行干活（有工人没交）/ 验收汇总（工人都交了，协调者在核验、写记录） */
const swarmSeg = (r, now) => {
  const H = r.hive;
  const W = [6, 80, 14], NM = ['派工', '并行干活', '验收汇总'];
  const el = now - r.startMs;
  let stage, inSeg;
  if (!H.N || H.pending === H.N) { stage = 0; inSeg = Math.min(0.9, el / 180000); }
  else if (H.nDone < H.N) { stage = 1; inSeg = H.workPct; }
  else { stage = 2; const since = now - Math.max(...H.members.filter((m) => m.role === 'worker').map((m) => m.lastMs || 0), r.startMs); inSeg = Math.min(0.9, since / 240000); }
  const pct = Math.min(0.99, (W.slice(0, stage).reduce((a, b) => a + b, 0) + W[stage] * inSeg) / 100);
  /* 剩余：并行段按“开工到现在 ÷ 干活进度”外推，再加验收段（约为干活段的 15%）；进度太低不估 */
  let eta;
  if (stage === 1 && H.workPct >= 0.12) { const w = now - H.firstAdd; eta = Math.round(w / H.workPct * (1 - H.workPct) + w / H.workPct * 0.15); }
  else if (stage === 2) eta = Math.round(Math.max(30000, 240000 * (1 - inSeg)));
  const bits = [H.nWorking + ' 工在干', H.nDone + ' 已交'];
  const cut = H.members.filter((m) => m.role === 'worker' && m.cut).length;
  if (cut) bits.push(cut + ' 已撤未交');
  if (H.nWaiting) bits.push(H.nWaiting + ' 待命');
  if (H.pending) bits.push(H.pending + ' 待派');
  bits.push('留言 ' + H.nPosts + ' 条');
  return { stage, pct, inSeg, W, NM, EI: 1, eta, why: bits.join(' · ') };
};
// ———— v3 进度模型————
// 五段：读材料 / 构思 / 改文件 / 自检 / 写记录。比旧四段多了两个“看不见的阶段”：
//   构思 = 材料读完、还没动手改：Neon xhigh 在这里长考几分钟到十几分钟，没有工具调用，但输出 token 在涨；
//   自检 = 改完后回读自己改过的文件 / 跑 tsc / 查找核对。
// 段内多信号取大、渐近逼近段尾；参照用时按“同模型 + 任务规模”从历史活学（learnRef）；显示进度只进不退；剩余时间用最近 8 分钟推进速度外推。
const SEG5 = { W: [0.18, 0.14, 0.46, 0.13, 0.09], NM: ['读材料', '构思', '改文件', '自检', '写记录'] };
const LASTP = new Map();      // name → {pct, stage, hist:[[ms,pct]...]}
const CODEX_SEG = { W: [10, 75, 12, 3], NM: ['读材料', '干活', '写记录', '收尾'], EI: 1 };

const segOfCodex = (r, now) => {
  const { done = 0, total = 0 } = r.prog || {};
  const [read, work, record] = CODEX_SEG.W.map((w) => w / 100);
  const last = LASTP.get(r.name);
  const p = last?.start === r.startMs
    ? last : { start: r.startMs, pct: 0, done: 0, checkedAt: r.startMs, durations: [] };
  // 两次轮询间勾了多项时，把这段时间均摊给新增项。
  if (done > p.done && r.taskMtime > p.checkedAt) {
    const added = done - p.done, itemMs = (r.taskMtime - p.checkedAt) / added;
    for (let i = 0; i < added; i++) p.durations.push(itemMs);
    p.checkedAt = r.taskMtime;
  }
  p.done = Math.max(p.done, done);
  const times = [...p.durations].sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
  const commands = r.activityStats?.commands || 0;
  const edited = r.activityStats?.filesChangedCount || 0;
  const stage = r.exited ? 3 : r.recordFresh ? 2 : (done || edited) ? 1 : 0;
  const current = median && done < total ? Math.min(0.9, Math.max(0, now - p.checkedAt) / median) : 0;
  let pct = done ? read + work * (done + current) / total
    : (CODEX_SEG.W[0] * Math.min(0.9, commands * 0.08 + edited * 0.15)) / 100;
  // 任务单没有勾选框（total=0）但已进“干活”时，原来进度卡死在读材料段末尾 9%，文字写“干活”、条停在前一段。
  // 改成干活段按命令数 + 改文件数 + 已跑分钟渐近增长（不到头，留给写记录段）；6 分钟 / 20 条命令 / 9 个文件约 40%，30 分钟 / 80 条约 65%。
  if (!done && stage === 1) {
    const mins = Math.max(0, now - r.startMs) / 60000;
    const x = commands * 0.5 + edited * 2 + mins;
    pct = Math.max(pct, read + work * 0.92 * (1 - Math.exp(-x / 60)));
  }
  if (r.hasRecord) {
    pct = read + work + record * Math.min(0.95, r.recordChars / (r.recordChars + 40));
    if (r.exited && (r.status === 'done' || r.status === 'warn')) pct = 1;
  }
  // 即使后来重新打开某个勾选框，也保留同一次派活已经达到的进度。
  p.pct = Math.max(p.pct, pct);
  LASTP.set(r.name, p);
  const base = CODEX_SEG.W.slice(0, stage).reduce((a, b) => a + b, 0);
  return {
    ...CODEX_SEG, stage, pct: p.pct,
    inSeg: Math.max(0, Math.min(1, (100 * p.pct - base) / CODEX_SEG.W[stage])),
    eta: !r.exited && done >= 2 && median ? (total - done) * median : undefined,
  };
};

const CODEX_PROGRESS = new Map();
const codexLogEvidence = (log, r, now) => {
  const local = new Date(r.startMs);
  local.setHours(0, 0, 0, 0);
  let day = +local, last = r.startMs - 60000, item;
  const acts = [];
  const commit = () => {
    if (!item || item.t < r.startMs - 5000 || item.t > now) return;
    if (item.k === 'x') Object.assign(item, commandEvidence(item.command, r.taskPath || r.task));
    delete item.command;
    acts.push(item);
  };
  for (const line of log.split(/\r?\n/)) {
    const m = /^(\d\d):(\d\d):(\d\d) (.*)$/.exec(line);
    if (!m) continue;
    let t = day + (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000 + 999;
    if (t < last - 12 * 3600_000) { day += 86400000; t += 86400000; }
    last = t;
    if (t > now) continue;
    const body = m[4];
    const file = /^文件改动（[^）]*）：(.+)$/.exec(body);
    if (body.startsWith('命令：') || body === 'exec') {
      commit();
      item = { k: 'x', t, command: body === 'exec' ? '' : body.slice(3) };
    } else if (file) {
      commit();
      item = { k: 'e', t, p: file[1] };
    } else if (/^命令退出码|^ exited |^(?:codex|file update|apply_patch)$/.test(body)) {
      commit();
      item = undefined;
    } else if (item?.k === 'x' && t === item.t) item.command += '\n' + body;
    else { commit(); item = undefined; }
  }
  commit();
  return acts;
};
const codexProgress = (file, st, r) => {
  if (!st) return [];
  const cached = CODEX_PROGRESS.get(file);
  if (cached?.size === st.size && cached.ms === st.mtimeMs && cached.start === r.startMs) return cached.acts;
  try {
    const acts = codexLogEvidence(fs.readFileSync(file, 'utf8'), r, Infinity);
    remember(CODEX_PROGRESS, file, { size: st.size, ms: st.mtimeMs, start: r.startMs, acts }, 64);
    return acts;
  } catch { return []; }
};


const CODEX_LOG = new Map();
const shortCommand = (text) => text.replace(/^.*?\b(?:powershell|pwsh)\.exe["']?\s+-Command\s+["']?/i, '').slice(0, 80);
const legacyCodexStats = (file, st) => {
  const cached = CODEX_LOG.get(file);
  if (cached?.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.stats;
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  } catch (error) {
    console.warn('读 Codex 旧格式日志失败：' + file, error);
    return undefined;
  }
  let commands = 0, commandsFailed = 0, filesChangedCount = 0;
  const activity = [];
  const add = (at, kind, text) => {
    activity.push({ at, kind, text });
    if (activity.length > 5) activity.shift();
  };
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\d{2}:\d{2}:\d{2}) (.*)$/.exec(lines[i]);
    if (!match) continue;
    const [, at, text] = match;
    const next = lines[i + 1]?.slice(9);
    if (text === 'exec' && next && / in .+/.test(next)) {
      commands++;
      add(at, 'command', shortCommand(next));
    } else if (/^ exited -?[1-9]\d* in /.test(text)) {
      commandsFailed++;
    } else if (/^(file update|apply_patch)(?:\s+succeeded)?\s*$/.test(text)) {
      filesChangedCount++;
      const fileLine = /^(?:[AMDR] |\*\*\* (?:Update|Add|Delete) File: )(.+)$/.exec(next || '');
      if (fileLine) add(at, 'file', fileLine[1]);
    } else if (text === 'codex' && next) {
      add(at, 'message', next.slice(0, 80));
    }
  }
  const stats = { commands: commands || undefined, commandsFailed, filesChangedCount: filesChangedCount || undefined, activity };
  remember(CODEX_LOG, file, { size: st.size, mtimeMs: st.mtimeMs, stats });
  return stats;
};
/* 阶段时长档案。每个已交的活记一条：动手前（读 + 构思）/ 改文件 / 改完后（自检 + 写记录）各占总用时多少。
   存在任务目录的 .panel/stage_profile.json，跨 36 小时窗口越攒越多；按模型（不够 3 条退到同族）取中位，算出五段比例 */
const profilePath = () => path.join(JOBS, '.panel', 'stage_profile.json');
let PROF = null;
const profLoad = () => { if (PROF) return PROF; try { PROF = JSON.parse(fs.readFileSync(profilePath(), 'utf8')); } catch { PROF = {}; } return PROF; };
const profAdd = (r) => {
  const P = profLoad();
  if (P[r.name]) return;
  const t = r.tx, tot = r.endMs - r.startMs;
  if (!t || !t.firstEditMs || !t.lastEditMs || !(tot > 5 * 60000)) return;
  const c = (x) => Math.max(0, Math.min(1, x / tot));
  P[r.name] = { m: r.model || '', pre: c(t.firstEditMs - r.startMs), ed: c(t.lastEditMs - t.firstEditMs), post: c(r.endMs - t.lastEditMs), tot };
  try {
    const file = profilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(P));
  } catch { /* 目录不可写时仍可显示进度 */ }
};
const fam = (m) => (m || '').split('-').slice(0, 3).join('-');
const profW = (model, profile = profLoad()) => {
  const all = Object.values(profile);
  let a = all.filter((x) => x.m === model);
  if (a.length < 3) a = all.filter((x) => fam(x.m) === fam(model));
  if (a.length < 3) return null;
  const med = (k) => { const v = a.map((x) => x[k]).sort((p, q) => p - q); return v[Math.floor(v.length / 2)]; };
  let pre = med('pre'), ed = med('ed'), post = med('post');
  const sum = pre + ed + post || 1; pre /= sum; ed /= sum; post /= sum;
  const w = [pre * 0.56, pre * 0.44, ed, post * 0.6, post * 0.4].map((x) => Math.max(0.04, x));
  const s2 = w.reduce((p, q) => p + q, 0);
  return { W: w.map((x) => x / s2), n: a.length };
};
const segOf5 = (r, now, profile) => {
  const PW = profW(r.model, profile);
  const W = PW ? PW.W : SEG5.W, base = (i) => W.slice(0, i).reduce((a, b) => a + b, 0);
  const asym = (x) => 1 - Math.exp(-Math.max(0, x));
  const el = now - r.startMs;
  const s = r.sig || {};
  /* 动手以后按“实际干活速度”估剩余（比历史参照准）：
     改文件段 = 已改时长 ÷ 已完成目标单位 × 剩余单位；改完后的自检 + 写记录按档案比例（改后段 ÷ 改文件段）跟着改文件总长走 */
  const Wed = W[2], Wpost = W[3] + W[4];
  let rem, remWhy;
  if (s.firstEditMs && !(r.recordThisRun || s.recEditing) && (s.targetN || 0) >= 2 && !(s.selfCheck && (s.tscRuns || (s.targetScore || 0) >= 0.8))) {
    const nE = s.targetNEff || s.targetN, units = (s.targetScore || 0) * nE, edEl = now - s.firstEditMs;
    if (units >= 1 && edEl > 3 * 60000) {
      const per = edEl / units, remEd = Math.max(0, nE - units) * per;
      rem = remEd + (edEl + remEd) * (Wpost / Wed);
      remWhy = '按实际速度：每个文件约 ' + (Math.round(per / 6000) / 10) + ' 分';
    }
  } else if (s.firstEditMs && s.lastEditMs) {
    const postTot = Math.max(3 * 60000, (s.lastEditMs - s.firstEditMs) * (Wpost / Wed));
    rem = (r.recordThisRun || s.recEditing)
      ? Math.max(60000, postTot * (W[4] / Wpost) - (now - (s.recStartMs || now)))
      : Math.max(90000, postTot - (now - s.lastEditMs));
    remWhy = '改后段按档案约 ' + Math.round(postTot / 60000) + ' 分';
  }
  const ref0 = r.refMs || r.learnMs || r.fallbackMs || 30 * 60000;
  const ref = rem != null ? el + rem : ref0;
  // —— 判段（只看这一轮的真实动作）——
  let stage;
  if (r.recordThisRun || s.recEditing) stage = 4;
  /* 改动间隙回读文件不算自检——目标文件 ≥3 个时，要改完八成或跑过 tsc 才进自检（否则只改了一半就会被误判进入自检） */
  else if (s.boostVerify) stage = 3;
  else if (s.firstEditMs) stage = s.selfCheck && (s.tscRuns || (s.targetN || 0) < 3 || (s.targetScore || 0) >= 0.8) ? 3 : 2;
  else stage = s.lastReadMs && now - s.lastReadMs > 75000 && (s.outSinceRead > 1500 || now - s.lastReadMs > 150000) ? 1 : 0;
  // —— 段内 ——
  let inS = 0;
  const why = [];
  if (stage === 0) {
    const a = r.readCov || 0, b = asym((s.nReads || 0) / Math.max(6, (r.nDeclReads || 0) * 1.2)), c = asym(el / (ref * W[0]));
    inS = Math.max(0.92 * a, 0.85 * b, 0.8 * c);
    why.push(a ? '材料 ' + Math.round(a * 100) + '%' : '读了 ' + (s.nReads || 0) + ' 份');
  } else if (stage === 1) {
    const sinceRead = now - (s.lastReadMs || now);
    const a = asym((s.outSinceRead || 0) / 9000), b = asym(sinceRead / (ref * W[1]));
    inS = Math.max(0.85 * a, 0.8 * b);
    why.push('长考 ' + Math.round(sinceRead / 60000) + ' 分 · 新写思路 ' + kTok(s.outSinceRead || 0));
  } else if (stage === 2) {
    const cov = s.targetScore != null ? s.targetScore : (r.editCov || 0);
    const a = asym((s.nEditOps || 0) / 22), b = asym((now - s.firstEditMs) / (ref * W[2]));
    const c = r.prog && r.prog.total ? r.prog.done / r.prog.total : 0;
    /* 真实信号（目标文件覆盖、勾选项、改动次数）和时间分开算。目标文件 ≥3 个时，改动次数只是辅证（一个文件可改几十处），
       时间项最多领先真实信号 0.2（否则目标只改了少数时会被时间项顶到段尾） */
    const real = Math.max(0.95 * cov, c, (s.targetN || 0) >= 3 ? 0.5 * a : 0.8 * a);
    inS = Math.max(real, Math.min(0.8 * b, real + 0.2));
    why.push(s.targetN ? '目标文件 ' + s.targetDone + ' 改完 / ' + s.targetTouched + ' 在改 / 共 ' + (s.targetN - (s.targetSoft || 0)) + (s.targetSoft ? '（另 ' + s.targetSoft + ' 个只是提到）' : '') : '改了 ' + (s.nEditOps || 0) + ' 处');
  } else if (stage === 3) {
    const a = asym((s.selfActs || 0) / 6), b = asym((now - (s.selfStartMs || now)) / (ref * W[3]));
    inS = Math.max(0.85 * a, 0.8 * b);
    why.push('自检 ' + (s.selfActs || 0) + ' 步' + (s.tscRuns ? ' · 跑过 tsc ' + s.tscRuns + ' 次' : ''));
  } else {
    const a = asym((s.recChars || 0) / 2500), b = asym((now - (s.recStartMs || r.taskMtime || now)) / 120000);
    inS = Math.max(0.9 * a, 0.8 * b);
    why.push('完成记录 ' + (s.recChars ? Math.round(s.recChars / 100) / 10 + 'k 字' : '在写'));
  }
  let pct = base(stage) + W[stage] * Math.min(0.97, inS);
  /* 有参照时，用“用时 ÷ 参照”兜底往前推（只推不拉；推不出本段） */
  const hi = base(stage + 1) - 0.005;
  /* 有按实际速度估的剩余时 → 进度和“已用 ÷ (已用 + 剩余)”对半折中，限在本段内（百分比和预计时间说的是同一件事） */
  if (rem != null) { pct = Math.min(hi, Math.max(base(stage), 0.5 * pct + 0.5 * (el / (el + rem)))); why.push(remWhy); }
  if (PW) why.push('阶段比例按 ' + PW.n + ' 个已交活学');
  /* 时间兜底只在“还没超过参照用时 90%”时用；超时的活参照已不可信，只靠真实信号推进（否则超时的活会被时间一路顶到段尾） */
  /* 时间兜底最多领先真实进度 10 个点（参照用时偏短时，三路曾同时被顶到 78%） */
  const pctReal = pct;
  if (el / ref < 0.9) pct = Math.min(hi, pctReal + 0.1, Math.max(pct, (el / ref) * 0.95 * (stage <= 1 ? 0.9 : 1)));
  else pct = Math.min(hi, pct);
  /* 只进不退：同一个活、同一轮里显示进度不往回掉（判段从 2 退回 1 也不让条倒退） */
  const L = LASTP.get(r.name) || { pct: 0, hist: [] };
  if (L.start !== r.startMs) { L.pct = 0; L.hist = []; L.start = r.startMs; }
  pct = Math.max(pct, L.pct);
  L.pct = pct;
  L.hist.push([now, pct]); while (L.hist.length && now - L.hist[0][0] > 8 * 60000) L.hist.shift();
  LASTP.set(r.name, L);
  /* 剩余时间：① 最近 8 分钟推进速度外推 ② 已用 ÷ 进度 ③ 参照用时 − 已用；有几个用几个，取中位 */
  const cand = [];
  if (L.hist.length >= 3 && now - L.hist[0][0] > 3 * 60000) {
    const v = (pct - L.hist[0][1]) / (now - L.hist[0][0]);
    if (v > 0) cand.push((1 - pct) / v);
  }
  if (pct >= 0.08) cand.push(el / pct - el);
  if (rem != null) cand.push(rem, rem);   // 按实际速度估的剩余算两票
  else if (ref - el > 0) cand.push(ref - el);
  cand.sort((a, b) => a - b);
  const eta = cand.length ? Math.max(60000, cand[Math.floor(cand.length / 2)]) : undefined;
  const inSeg = (pct - base(stage)) / W[stage];
  return { stage, pct, inSeg: Math.max(0, Math.min(1, inSeg)), eta, workEta: remWhy?.startsWith('按实际速度') ? rem : undefined, W: W.map((x) => Math.round(x * 100)), NM: SEG5.NM, why: why.join(' · ') };
};
const kTok = (n) => n >= 1000 ? (n / 1000).toFixed(1) + 'k tok' : n + ' tok';

/** 从全部历史活（不只 36 小时内）学“每单位任务规模要多久”，按模型分开。规模 = 1 + 0.25·材料数 + 1·目标文件数 + 0.15·任务单 KB */
let HIST = { at: 0, v: [], peers: [], sizeQueue: [] };
const learnSizes = (budget) => {
  while (budget-- > 0 && HIST.sizeQueue.length) {
    const { sample, task } = HIST.sizeQueue.pop();
    if (!taskDecl(task)?.kb) continue;
    sample.size = taskSize(task).c;
    if (sample.duration > 3 * 60000 && sample.duration < 4 * 3600000) {
      HIST.v.push({ model: sample.model || '', rate: sample.duration / sample.size });
    }
  }
};
const taskSize = (p) => {
  const d = taskDecl(p);
  const kb = d?.kb || 0;
  return { c: 1 + 0.25 * (d ? d.reads.length : 0) + 1 * (d ? d.targets.length : 0) + 0.15 * kb, nReads: d ? d.reads.length : 0, nTargets: d ? d.targets.length : 0 };
};
const history = (files) => {
  const now = Date.now();
  if (now - HIST.at < 120000) {
    learnSizes(24);
    return HIST.v;
  }
  const peers = [], sizeQueue = [], v = [];
  const previous = new Map(HIST.peers.map((sample) => [sample.name, sample]));
  for (const [name, filesForJob] of files) {
    if (!filesForJob.json) continue;
    const j = jobJson(path.join(JOBS, name + '.json'), filesForJob.json);
    if (!j || j.status !== 'done') continue;
    const endMs = Date.parse(j.end), duration = endMs - Date.parse(j.start);
    if (!(duration > 2 * 60000 && endMs <= now)) continue;
    const tp = j.task && (path.isAbsolute(j.task) ? j.task : path.join(ROOT, j.task));
    const kind = trainingKind(j);
    if (!kind) continue;
    const sample = { name, model: j.model, queen: observedModel(j.queen), kind, size: 0, duration, endMs };
    peers.push(sample);
    const old = previous.get(name);
    if (old?.size && old.endMs === endMs && old.duration === duration) {
      sample.size = old.size;
      if (duration > 3 * 60000 && duration < 4 * 3600000) v.push({ model: j.model || '', rate: duration / sample.size });
    } else if (endMs >= now - 30 * 86400000 && tp) sizeQueue.push({ sample, task: tp });
  }
  sizeQueue.sort((a, b) => a.sample.endMs - b.sample.endMs);
  HIST = { at: now, v, peers, sizeQueue };
  learnSizes(24);
  return HIST.v;
};
const learnRef = (model, taskPath, h) => {
  const pick = (arr) => { const s = arr.map((x) => x.rate).sort((a, b) => a - b); return s.length >= 3 ? s[Math.floor(s.length / 2)] : undefined; };
  const rate = pick(h.filter((x) => x.model === model)) || pick(h.filter((x) => (x.model || '').split('-').slice(0, 3).join('-') === (model || '').split('-').slice(0, 3).join('-'))) || pick(h);
  if (!rate) return undefined;
  const sz = taskSize(taskPath);
  return { ms: rate * sz.c, size: sz };
};

// 旧四段（保留：结束的活和没有逐步记录的活用）
const SEGW = [0.25, 0.60, 0.12, 0.03];
const segOf = (r, now) => {
  const est = [];
  if (r.refMs) est.push((now - r.startMs) / r.refMs);
  if (r.refCalls && r.calls != null) est.push(r.calls / r.refCalls);
  const e = est.length ? est.reduce((a, b) => a + b) / est.length : undefined;
  const base = (i) => SEGW.slice(0, i).reduce((a, b) => a + b, 0);
  let stage, lo, hi;
  if (r.hasRecord) { stage = 2; lo = base(2) + 0.02; hi = base(3) - 0.005; }
  else if (r.editMs) {
    stage = 1; lo = base(1) + 0.02; hi = base(2) - 0.01;
    if (r.prog && r.prog.total) lo = Math.max(lo, base(1) + SEGW[1] * r.prog.done / r.prog.total);
  } else { stage = 0; lo = 0.01; hi = base(1) - 0.01; }
  /* 原来读材料段 = 调用数 ×1% 硬封顶 24%，
     改文件段的目标文件取自权限目录（是目录，被跳过，覆盖率恒 0）。改为段内多信号取大、渐近逼近段尾（只慢不停）：
       读材料段：任务单里声明的材料读了几份（readCov）、调用数渐近（40 次约 63%）、用时渐近（参照用时的 25% 约 63%）
       改文件段：任务单里声明的目标文件改了几个（editCov）、改动次数渐近、进入改文件后的用时渐近、勾选进度 */
  const el = now - r.startMs;
  const ref = r.refMs || r.fallbackMs || 30 * 60000;
  const asym = (x) => 1 - Math.exp(-Math.max(0, x));
  let inS;
  if (stage === 0) {
    inS = Math.max(0.9 * (r.readCov || 0), 0.85 * asym((r.calls || 0) / 40), 0.85 * asym(el / (ref * SEGW[0])));
  } else if (stage === 1) {
    const since = r.tx && r.tx.firstEditMs ? now - r.tx.firstEditMs : 0;
    const ops = r.tx ? r.tx.nEditOps || 0 : 0;
    const cov = r.editCov != null ? r.editCov : (r.nTargets ? r.nEdited / r.nTargets : 0);
    inS = Math.max(0.92 * cov, 0.85 * asym(ops / 25), 0.85 * asym(since / (ref * SEGW[1])), r.prog && r.prog.total ? r.prog.done / r.prog.total : 0);
  } else {
    inS = asym(r.taskMtime && r.taskMtime > r.startMs ? (now - r.taskMtime) / 120000 : 0.5);
  }
  let pct = base(stage) + SEGW[stage] * Math.min(0.97, inS);
  if (e != null) pct = Math.max(pct, Math.min(hi, e * 0.97));   // 有上一轮参照时，参照估计只许往前推，不许把真实信号拉回去
  pct = Math.min(hi, Math.max(lo, pct));
  const inSeg = (pct - base(stage)) / SEGW[stage];
  /* 剩余时间：进度 ≥10% 时按“已用 ÷ 进度”外推，并和参照用时（同任务上一轮 / 同对话上一轮 / 近期中位）取折中 */
  const byPct = pct >= 0.1 ? el / pct - el : undefined;
  const byRef = ref - el;
  const eta = byPct != null ? Math.max(60000, byRef > 0 ? (byPct + byRef) / 2 : byPct) : (byRef > 0 ? Math.max(60000, byRef) : undefined);
  return { stage, pct, inSeg: Math.max(0, Math.min(1, inSeg)), eta };
};

const parseOut = (text) => {
  const js = text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop();
  if (js) {
    try {
      const r = JSON.parse(js);
      const bad = r.status === 'ERROR' || r.finished_reason === 'error';
      return { status: bad ? 'error' : 'done', error: bad ? String(r.error || 'error') : undefined, tokens: r.usage && r.usage.total_tokens };
    } catch { /* 不完整 */ }
  }
  return text.includes('AGY_ERROR') ? { status: 'error', error: 'AGY_ERROR' } : { status: 'done' };
};
/** pid 还在不在（EPERM = 在，只是没权限） */
const alive = (pid) => {
  if (!pid) return null;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const bootCacheKey = Symbol.for('task-panel.gpt-gemini-jobs.bootTime');
// 保留原判死的权威查询及失败时的 uptime 退路，供启动源不一致、临界任务时使用。
const legacyBootTime = () => {
  try {
    const query = "(Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime -ErrorAction Stop).LastBootUpTime.ToString('o')";
    const out = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query],
      { timeout: 8000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const ms = Date.parse(out);
    if (ms > 0) return ms;
  } catch { /* 退回 os.uptime */ }
  return Date.now() - os.uptime() * 1000;
};
const bootTime = (rows) => {
  const now = Date.now(), tolerance = 60000;
  if (process.platform !== 'win32') return now - os.uptime() * 1000;
  let cached = globalThis[bootCacheKey];
  if (!cached || now - cached.at >= 600000) {
    // 内核事件 12 的 StartTime 是启动时刻。校验 uptime，避免采到上一次会话或快速启动的旧记录。
    const uptimeBoot = now - os.uptime() * 1000;
    let eventMs;
    try {
      const query = "/q:*[System[Provider[@Name='Microsoft-Windows-Kernel-General'] and (EventID=12)]]";
      const xml = require('child_process').execFileSync('wevtutil.exe', ['qe', 'System', query, '/c:1', '/rd:true', '/f:xml', '/uni:false'],
        { timeout: 1200, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const stamp = xml.match(/<Data\s+Name=['"]StartTime['"]>([^<]+)<\/Data>/);
      if (stamp) eventMs = Date.parse(stamp[1]);
    } catch { /* 日志没有权限或查询超时，继续走原开机查询 */ }
    const fromEvent = Math.abs(eventMs - uptimeBoot) <= tolerance;
    cached = { ms: fromEvent ? eventMs : legacyBootTime(), at: now, fromEvent };
    globalThis[bootCacheKey] = cached;
  }
  // 同一批任务共用一个开机时刻；距原有“开机减一分钟”界线不足一分钟时先核实，再判死或写回。
  if (cached.fromEvent && rows.some((r) => r.status === 'running' && Math.abs(r.startMs - (cached.ms - 60000)) <= tolerance)) {
    cached.ms = legacyBootTime();
    cached.fromEvent = false;
  }
  return cached.ms;
};
const STATUS = { running: 'running', done: 'done', error: 'error', failed: 'error', stopped: 'error', killed: 'error', crashed: 'error' };
const fmt = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 任务单：标题、有没有完成记录、勾选进度 */
const TASKC = new Map();
const readTask = (task, scoped, codex) => {
  const p = path.isAbsolute(task) ? task : path.join(ROOT, task);
  try {
    // 同一文件在续做、返工和 Codex 下的勾选口径可能不同，分别缓存。
    const st = fs.statSync(p), key = p + ':' + !!scoped + ':' + !!codex;
    const cached = TASKC.get(key);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.value;
    const full = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
    const h = full.match(/^#\s+(.+)$/m);
    // 返工轮（同一张任务单接着做）只看最新一轮。上一轮写过完成 / 修改记录后，又出现
    // “## 验收意见 / 返工 / 修改意见 / 复审意见 / 第 N 轮”标题，就从那里起算进度和记录；
    // 否则上一轮的 8/8 和“已写完成记录”会冒充这一轮。
    const REC = /^##[ \t]*(第[ \t]*\d+[ \t]*轮)?[ \t]*(完成|修改)记录[^\r\n]*/gm;
    const recs = [...full.matchAll(REC)];
    let t = full, round = 1;
    // 也认“## 第二期 / 第 2 期”（中文数字、“期”）；原来只认阿拉伯数字 + “轮”，否则新一轮可能沿用上一轮的进度。
    // 再放宽：关键词可以在标题中间（“## 主会话验收（…）→ 返修第 1 轮”），也认“返修”；带“记录”的标题（完成记录）不算。
    const rework = [...full.matchAll(/^##(?!#)(?![^\r\n]*记录)[^\r\n]*?(验收意见|返工|返修|修改意见|复审意见|第[ \t]*[\d一二三四五六七八九十]+[ \t]*[轮期])[^\r\n]*/gm)];
    const prior = scoped && rework.length && recs.findLast((r) => r.index < rework[rework.length - 1].index);
    // GPT 续做的任务单一轮接一轮往下写（“### 第 N 轮完成记录”是三级标题，不进 recs），从“第一份 ## 记录之后的第一个返修标题”
    // 数会把好几轮的勾都算进来→ GPT 活一律从最后一个返修 / 新一轮标题起算。
    const active = codex && scoped && rework.length ? rework[rework.length - 1] : prior && rework.find((m) => m.index > prior.index);
    if (active && codex) {
      t = full.slice(active.index);
      round = rework.length + 1;
    } else if (scoped && recs.length) {
      const reTail = rework.find((m) => m.index > recs[recs.length - 1].index);
      if (reTail) { t = full.slice(reTail.index); round = recs.length + 1; }
    }
    let checklist = t;
    if (codex) {
      const sections = [];
      let end = 0;
      // 返工轮里的小节标题可带前缀（“### 第 5 轮进度”“### 第二期进度”），原来只认“进度”“R2 进度”。
      for (const m of t.matchAll(/^(##|###)[ \t]+([^\r\n#]*?进度)[ \t]*\r?$/gmi)) {
        const topLevel = m[1] === '##' && m[2] === '进度';
        const reworkSubsection = m[1] === '###' && rework.some((r) => r.index < full.length - t.length + m.index);
        if (m.index < end || !(topLevel || reworkSubsection)) continue;
        const start = m.index + m[0].length;
        const text = t.slice(start).split(topLevel ? /^#{1,2}[ \t]/m : /^#{1,3}[ \t]/m, 1)[0];
        sections.push(text);
        end = start + text.length;
      }
      checklist = sections.join('\n');
    }
    const done = [...checklist.matchAll(/^\s*-\s*\[[xX]\]\s*(.+)$/gm)].map((m) => m[1].trim());
    const todo = (checklist.match(/^\s*-\s*\[\s\]\s*/gm) || []).length;
    const recordText = active ? full.slice(active.index) : t;
    // 本轮记录也认三级标题（“### 第 5 轮完成记录”），但排除任务说明里的“完成记录要写”。
    const record = [...recordText.matchAll(/^#{2,3}[ \t]*[^\r\n]*?(完成|修改)记录(?!要写)[^\r\n]*/gm)].pop();
    const body = record ? recordText.slice(record.index + record[0].length).split(/^#{1,2}[ \t]/m, 1)[0] : '';
    const recordChars = [...body.replace(/<!--[\s\S]*?-->|^#{1,6}[ \t]+[^\r\n]*|\s/gm, '')].length;
    const value = {
      path: p, mtimeMs: st.mtimeMs, title: h ? h[1].replace(/（只改.*?）/, '').trim() : undefined, round,
      recordChars,
      /* “等你拍板”只认当前这一轮里的二、三级标题，不认正文（任务单常写“写进待用户拍板”这类话） */
      awaitHead: /^#{2,3}[ \t]*[^\r\n]*?(待用户拍板|等你拍板|待确认|等待确认|等用户确认)[^\r\n]*$/m.test(t),
      prog: done.length + todo ? { done: done.length, total: done.length + todo, last: done[done.length - 1] } : undefined,
    };
    remember(TASKC, key, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('读任务单失败：' + p, error);
    return { path: p };
  }
};

/** 从任务单里解析声明过的文件（反引号里带扩展名的名字）。
 *  targets = 出现在“范围 / 要写的文件 / 要改 / 新建 / 只改这些”段落里的代码文件；reads = 其余声明文件（材料）。按 mtime 缓存。 */
const DECL = new Map();
const taskDecl = (p) => {
  if (!p) return undefined;
  let st; try { st = fs.statSync(p); } catch { return undefined; }
  const c = DECL.get(p);
  if (c && c.m === st.mtimeMs) return c.v;
  let t = ''; try { t = fs.readFileSync(p, 'utf8'); } catch { return undefined; }
  const v = declareTask(t);
  remember(DECL, p, { m: st.mtimeMs, v }, 1024);
  return v;
};
const declareTask = (t) => {
  const recAt = t.search(/^##\s*(第\s*\d+\s*轮)?\s*(完成|修改)记录/m);
  if (recAt > 0) t = t.slice(0, recAt);                     // 完成记录里提到的文件不算声明
  const names = (s) => [...s.matchAll(/`([^`\s]+?\.(?:ts|tsx|js|mjs|py|ps1|json|md|txt|wav|png))`/gi)]
    .map((m) => path.basename(m[1].replace(/\\/g, '/')).toLowerCase());
  const targets = new Set(), all = new Set(names(t));
  for (const sec of t.split(/^#{2,3}\s+/m)) {
    const hd = sec.split(/\r?\n/)[0] || '';
    if (/范围|要写的文件|要改|新建|只改|文件清单/.test(hd)) for (const f of names(sec)) if (/\.(ts|tsx|js|mjs|py|ps1)$/.test(f)) targets.add(f);
  }
  const reads = [...all].filter((f) => !targets.has(f) && !/^task_/.test(f));
  /* 正文里点名的全部代码文件 + 写明“新建”的文件——供运行时按“可写目录里真有这个文件”补进目标（任务单常把要改的文件写在正文、范围里只写目录） */
  const mentioned = [...all].filter((f) => /\.(ts|tsx|js|mjs|py|ps1)$/.test(f));
  const newFiles = new Set();
  for (const ln of t.split(/\r?\n/)) if (/新建|新增/.test(ln)) for (const f of names(ln)) if (/\.(ts|tsx|js|mjs|py|ps1)$/.test(f)) newFiles.add(f);
  return { reads, targets: [...targets], mentioned, newFiles: [...newFiles], kb: Buffer.byteLength(t) / 1024 };
};

/** 把判死的结论写回元数据（只改 status / end / error，其余原样） */
const writeBack = (name, patch) => {
  const p = path.join(JOBS, name + '.json');
  let temp;
  try {
    const raw = fs.readFileSync(p);
    const bom = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    const j = decodeJson(raw);
    if (j.status !== 'running') return;
    Object.assign(j, patch);
    temp = p + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(temp, (bom ? '\uFEFF' : '') + JSON.stringify(j, null, 4), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temp, p);
  } catch { /* 写不了就只在面板上显示 */ }
  finally { if (temp) { try { fs.unlinkSync(temp); } catch { /* 已移走或不可写 */ } } }
};

const TAILC = new Map();
// 以派活来源识别厂商，旧 agy 记录由 Gemini 展示。
const JOB_JSON = new Map();
const jobJson = (file, st) => {
  const cached = JOB_JSON.get(file);
  if (cached?.ms === st.mtimeMs && cached.size === st.size) return cached.value;
  const value = readJson(file);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  remember(JOB_JSON, file, { ms: st.mtimeMs, size: st.size, value }, 1500);
  return value;
};
const vendorOf = (j) => {
  if (j.kind === 'codex') return 'gpt';
  if (j.kind === 'claude' || j.vendor === 'claude') return 'claude';
  return 'gemini';
};

// Claude 钩子直接提供近期活动，并映射成侧栏现有的时间轴和工具摘要。
const CLAUDE_ACTIONS = {
  read: ['r', '读'], search: ['s', '查'], file: ['e', '改'], command: ['x', '跑'],
  post: ['o', '发帖'], think: ['o', '思考'], other: ['o', '工具'],
};
/* Claude 分身的实时进度：钩子只在派发 / 开始 / 结束时写记录，分身自己的每一步工具调用不经过钩子。
   Claude Code 会把每个分身的完整对话实时追加到 <配置目录>/projects/<项目>/<会话>/subagents/agent-<分身ID>.jsonl，
   这里增量读取（只解析新增字节，带图的记录动辄几十 MB 也不重读），还原出最近动作、步数、改过的文件、当前是否在跑工具；
   模型取自同目录的 .meta.json，思考强度取自 Claude Code 设置里的 modelSettings.<模型>.effortLevel。 */
const CLAUDE_TOOL_KIND = {
  Read: 'read', Glob: 'search', Grep: 'search', WebFetch: 'read', WebSearch: 'read',
  Edit: 'file', Write: 'file', NotebookEdit: 'file', Bash: 'command', PowerShell: 'command',
  SendMessage: 'post', EnterPlanMode: 'think', ExitPlanMode: 'think',
};
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(require('os').homedir(), '.claude');
const claudeTx = new Map(); // agentId → 增量解析状态
let claudeEffortCache = { at: 0, map: {} };
const claudeEffort = (model) => {
  const now = Date.now();
  if (now - claudeEffortCache.at > 60000) {
    let map = {};
    try { map = readJson(path.join(claudeHome(), 'settings.json'))?.modelSettings || {}; } catch { /* 没有设置文件 */ }
    claudeEffortCache = { at: now, map };
  }
  const hit = Object.entries(claudeEffortCache.map).find(([k]) => model && model.startsWith(k));
  return hit && typeof hit[1]?.effortLevel === 'string' ? hit[1].effortLevel : '';
};
const claudeTranscript = (j) => {
  const id = String(j.agentId || ''), conv = String(j.sessionId || '');
  if (!/^[\w-]+$/.test(id) || !/^[\w-]+$/.test(conv)) return null;
  let st = claudeTx.get(id);
  if (!st) {
    const root = path.join(claudeHome(), 'projects');
    let file = '';
    try {
      for (const proj of fs.readdirSync(root)) {
        const f = path.join(root, proj, conv, 'subagents', `agent-${id}.jsonl`);
        if (fs.existsSync(f)) { file = f; break; }
      }
    } catch { /* 没有 projects 目录 */ }
    if (!file) return null;
    let meta = {};
    try { meta = readJson(file.replace(/\.jsonl$/, '.meta.json')) || {}; } catch { /* 无 meta */ }
    st = { file, offset: 0, rest: '', acts: [], ax: [], steps: 0, pending: new Map(), files: new Set(), reads: new Set(), edits: 0, cmds: 0, out: 0, ctx: 0, msgs: new Set(), lastMs: 0, meta };
    claudeTx.set(id, st);
  }
  let size = 0;
  try { size = fs.statSync(st.file).size; } catch { return null; }
  if (size < st.offset) { claudeTx.delete(id); return claudeTranscript(j); }
  if (size > st.offset) {
    const fd = fs.openSync(st.file, 'r');
    try {
      // 每次最多读 16MB，下一轮接着读，避免一次卡住扩展宿主
      const n = Math.min(size - st.offset, 16 * 1024 * 1024);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, st.offset);
      st.offset += n;
      const lines = (st.rest + buf.toString('utf8')).split('\n');
      st.rest = lines.pop();
      for (const line of lines) {
        if (!line.includes('"tool_use') && !line.includes('"usage"') && !line.includes('"timestamp"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const t = Date.parse(o.timestamp);
        if (Number.isFinite(t)) st.lastMs = Math.max(st.lastMs, t);
        // 用量：同一条回复会按内容块拆成多行、每行都带同一份 usage → 按消息 id 只算一次
        const u = o.type === 'assistant' ? o.message?.usage : null;
        if (u && o.message.id && !st.msgs.has(o.message.id)) {
          st.msgs.add(o.message.id);
          st.out += u.output_tokens || 0;
          st.ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        }
        const items = Array.isArray(o.message?.content) ? o.message.content : [];
        for (const it of items) {
          if (it?.type === 'tool_use') {
            const inp = it.input && typeof it.input === 'object' ? it.input : {};
            const detail = ['description', 'command', 'file_path', 'notebook_path', 'pattern', 'query', 'url']
              .map((k) => (typeof inp[k] === 'string' ? inp[k].replace(/\s+/g, ' ').slice(0, 160) : '')).find(Boolean) || '';
            const kind = CLAUDE_TOOL_KIND[it.name] || 'other';
            st.acts.push({ at: new Date(Number.isFinite(t) ? t : st.lastMs || Date.now()).toISOString(), kind, text: detail ? `${it.name} · ${detail}` : String(it.name || '工具') });
            if (st.acts.length > 40) st.acts.splice(0, st.acts.length - 40);
            st.steps++;
            if (it.id) st.pending.set(it.id, detail ? `${it.name} · ${detail}` : String(it.name));
            if (kind === 'file') { st.edits++; if (typeof inp.file_path === 'string') st.files.add(inp.file_path); }
            if (kind === 'read' && typeof inp.file_path === 'string') st.reads.add(inp.file_path.toLowerCase());
            if (kind === 'command') st.cmds++;
            st.ax.push([Number.isFinite(t) ? t : st.lastMs, kind]);
            if (st.ax.length > 3000) st.ax.splice(0, st.ax.length - 3000);
          } else if (it?.type === 'tool_result' && it.tool_use_id) {
            st.pending.delete(it.tool_use_id);
          }
        }
      }
    } finally { fs.closeSync(fd); }
  }
  const model = st.meta.model || st.meta.pickedEffortModel || '';
  const effort = model ? claudeEffort(model) : '';
  return {
    activity: st.acts.slice(-20), steps: st.steps, files: [...st.files], ax: st.ax,
    nRead: st.reads.size, nEditOps: st.edits, nCmd: st.cmds, out: st.out, ctx: st.ctx,
    active: Object.fromEntries(st.pending), lastMs: st.lastMs,
    model: model ? model + (effort ? ' · ' + effort : '') : '', agentType: st.meta.agentType || '',
  };
};

const attachClaude = (r, j) => {
  const live = j.agentId && j.sessionId ? claudeTranscript(j) : null;
  if (live) {
    j = {
      ...j,
      activity: live.activity.length ? live.activity : j.activity,
      activeTools: live.active,
      stats: { ...(j.stats || {}), phase: Object.keys(live.active).length ? 'tool' : 'think',
        lastEventAt: new Date(Math.max(live.lastMs, Date.parse(j.stats?.lastEventAt) || 0) || Date.now()).toISOString() },
    };
    if (live.model) r.model = live.model;
  }
  r.mode = 'single';
  r.title = j.title;
  r.taskText = r.task;
  delete r.task;
  // 旧侧栏从模型名识别 Claude，保留分身类型或模型别名，同时让旧版能显示 Claude 标记。
  if (!/claude/i.test(r.model || '')) r.model = r.model ? 'Claude ' + r.model : 'Claude';
  r.activity = Array.isArray(j.activity) ? j.activity.slice(-20) : [];
  r.activityStats = j.stats || {};
  r.lastEventMs = Date.parse(r.activityStats.lastEventAt) || r.startMs;
  const actions = r.activity.filter((a) => a && typeof a.text === 'string' && Number.isFinite(Date.parse(a.at)));
  const feed = actions.map((a) => {
    const [k, label] = Object.hasOwn(CLAUDE_ACTIONS, a.kind) ? CLAUDE_ACTIONS[a.kind] : CLAUDE_ACTIONS.other;
    return { t: Date.parse(a.at), k, f: ['post', 'think'].includes(a.kind) ? label + ' · ' + a.text : a.text, p: '' };
  });
  const reads = feed.filter((a) => a.k === 'r');
  const edits = feed.filter((a) => a.k === 'e');
  const phase = r.activityStats.phase === 'tool' ? 'tool' : 'think';
  const stage = j.agentId || actions.length ? 1 : 0;
  r.tx = {
    conv: j.sessionId || '', lastMs: r.lastEventMs, phase, steps: live ? live.steps : 0,
    nRead: live ? live.nRead : new Set(reads.map((a) => a.f)).size, nEditFiles: live ? live.files.length : new Set(edits.map((a) => a.f)).size,
    nEditOps: live ? live.nEditOps : edits.length, nCmd: live ? live.nCmd : undefined, out: live ? live.out : 0, ctx: live ? live.ctx : 0,
    firstEditMs: edits[0]?.t, lastEditMs: edits.at(-1)?.t,
    ax: live ? live.ax.map(([t, kind]) => [Math.round((t - r.startMs) / 1000), (Object.hasOwn(CLAUDE_ACTIONS, kind) ? CLAUDE_ACTIONS[kind] : CLAUDE_ACTIONS.other)[0]])
      : feed.map((a) => [Math.round((a.t - r.startMs) / 1000), a.k]),
    feed: feed.slice(-8).reverse(),
    now: phase === 'tool' ? Object.values(j.activeTools || {}).slice(-4) : [],
  };
  if (r.status === 'running') {
    // 有实时记录时按步数给一个渐近进度（不知道总步数，只保证越走越多、不会到顶），并标出“调研 / 动手”
    const steps = live ? live.steps : 0;
    const pct = !stage ? 0 : live ? Math.min(0.9, 0.1 + 0.8 * (1 - Math.exp(-steps / 40))) : 0.1;
    const acting = live && live.files.length > 0;
    r.seg = { W: [10, 90], NM: ['派发', acting ? '动手' : steps ? '调研' : '执行'], EI: 1, stage, pct, inSeg: stage ? Math.max(0, Math.min(1, (pct - 0.1) / 0.9)) : 0 };
    if (live) r.claudeFiles = live.files.slice(-6);
  }
};

// 本地预览读取实时数据时只计算判定。VS Code 的无参调用继续照常写回。
// 共用五段观测，调用方传入本轮已知的事件和目标。
const workSignals = (mine, work, edits, tx, isTask, now, startMs, targets, softTargets, verifyMs) => {
  const tgSet = new Set(targets), soft = new Set(softTargets);
  const S = {};
  const rd = mine.filter((a) => a.k === 'r');
  S.nReads = new Set(rd.map((a) => a.p.toLowerCase())).size;
  S.lastReadMs = rd.length ? rd[rd.length - 1].t : undefined;
  const tokAt = (ms) => { let v = 0; for (const [t, o] of tx.tok) { if (t <= ms) v = o; else break; } return v; };
  S.outThis = tx.out - tokAt(startMs - 5000);
  S.outSinceRead = S.lastReadMs ? tx.out - tokAt(S.lastReadMs) : 0;
  S.nEditOps = edits.length;
  S.firstEditMs = edits.length ? edits[0].t : undefined;
  const lastEdit = edits.length ? edits[edits.length - 1].t : undefined;
  S.lastEditMs = lastEdit;
  // 目标文件：碰过算 0.5，“改完”（之后改了别的目标文件，或已 4 分钟没再改）再加 0.5
  for (const a of edits) { const b = path.basename(a.p).toLowerCase(); if (/\.(ts|tsx|js|mjs|py|ps1)$/.test(b)) { tgSet.add(b); soft.delete(b); } }   // 实际改到的代码文件都算硬目标
  const tg = [...tgSet];
  if (tg.length) {
    const lastBy = new Map();
    for (const a of edits) lastBy.set(path.basename(a.p).toLowerCase(), a.t);
    let touched = 0, done = 0, units = 0, nEff = 0;
    for (const f of tg) {
      const wt = soft.has(f) ? 0.3 : 1;
      nEff += wt;
      const t = lastBy.get(f);
      if (t == null) continue;
      touched++;
      const movedOn = edits.some((a) => a.t > t && path.basename(a.p).toLowerCase() !== f && tg.includes(path.basename(a.p).toLowerCase()));
      const dn = movedOn || now - t > 4 * 60000;
      if (dn) done++;
      units += wt * (dn ? 1 : 0.5);
    }
    Object.assign(S, { targetN: tg.length, targetSoft: soft.size, targetNEff: nEff, targetTouched: touched, targetDone: done, targetScore: units / nEff });
  }
  // 自检：最后一次改动之后的读 / 查 / 跑命令（回读自己改过的文件、跑 tsc）
  if (lastEdit) {
    const after = work.filter((a) => a.t > lastEdit && (a.k === 'r' || a.k === 's' || a.k === 'x') && !isTask(a.p));
    S.selfActs = after.length;
    S.selfStartMs = after.length ? after[0].t : undefined;
    S.tscRuns = work.filter((a) => a.k === 'x' && /tsc|remotion still/i.test(a.cmd || '')).length;
    S.selfCheck = after.length >= 2 && now - lastEdit > 45000 && (S.targetScore == null || S.targetScore >= 0.6);
  }
  if (verifyMs) {
    S.boostVerify = S.selfCheck = true;
    S.selfStartMs ||= verifyMs;
  }
  // 写完成记录：这一轮对任务单本身的写入
  const recA = mine.filter((a) => (a.k === 'w' || a.k === 'e') && isTask(a.p));
  if (recA.length) { S.recEditing = true; S.recStartMs = recA[0].t; S.recChars = recA.reduce((n, a) => n + (a.n || 0), 0); }
  return S;
};

const MINUTE = 60000;
const DAY = 1440 * MINUTE;
/* 预计时间参数：回测自动调好的版本存在任务目录 .panel/（扩展更新、重装都不会冲掉）；
   还没调过时退回扩展自带的默认参数 */
const BUNDLED_FORECAST = path.join(__dirname, 'forecast_params.json');
const forecastFile = () => path.join(JOBS, '.panel', 'forecast_params.json');
const halfLifeDays = (n) => n === null || Number.isFinite(n) && n >= 1 && n <= 365;
const fraction = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
const mix = (a) => Array.isArray(a) && a.length === 2 && a.every(fraction) && Math.abs(a[0] + a[1] - 1) < 1e-9;
const count = (n) => Number.isInteger(n) && n >= 1 && n <= 1000;
const positive = (n) => Number.isFinite(n) && n > 0 && n <= 1440;
const span = (a) => Array.isArray(a) && a.length === 2 && a.every(positive) && a[0] <= 1 && a[1] >= 1;
const FORECAST_SPEC = {
  halfLifeDays: [null, halfLifeDays],
  minGroup: [6, count], minFallbackGroup: [3, count], minPeerMinutes: [2, positive],
  sizeMatch: [[.5, 2], span], sizeScale: [[.65, 1.55], span], sizeExponent: [.35, fraction],
  overQuantile: [.9, fraction], tailFromQuantile: [.65, fraction], minSurvivors: [4, count],
  tailSpreadMin: [3, positive],
  tailFactors: [[.4, .8, 1.4, 2], (a) => Array.isArray(a) && a.length === 4 && a.every(positive)],
  peerMeanMin: [1.5, positive], rangeLowMin: [1, positive], rangeHighMin: [1.5, positive],
  speedMix: [[.8, .2], mix], medianMix: [[.65, .35], mix], repairMix: [[.6, .4], mix],
  closeoutMix: [[.25, .75], mix], progressMix: [[.8, .2], mix],
  activeMin: [5, positive], activeMax: [35, positive], activeElapsedFactor: [.30, fraction],
  fallbackCodex: [18, positive], fallbackSwarm: [55, positive], fallbackSingle: [30, positive],
  fallbackDivisor: [3, positive],
  repairMin: [10, positive], repairInitial: [38, positive], repairDecay: [.65, fraction],
  closeoutMin: [3, positive], closeoutParallel: [12, positive], closeoutSingle: [5, positive],
  closeoutDivisor: [2, positive], goalEtaMax: [3, positive], etaFloor: [2.5, positive],
  progressCeiling: [.93, fraction], repairSmoothStart: [.80, fraction],
};
const DEFAULT_FORECAST = Object.freeze(Object.fromEntries(Object.entries(FORECAST_SPEC)
  .map(([k, [value]]) => [k, Array.isArray(value) ? Object.freeze(value) : value])));
const FALLBACK_FORECAST = Object.freeze({ version: 1, params: DEFAULT_FORECAST });

const forecastParams = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const p = { ...DEFAULT_FORECAST };
  for (const [key, setting] of Object.entries(value)) {
    if (!Object.hasOwn(FORECAST_SPEC, key) || !FORECAST_SPEC[key][1](setting)) return undefined;
    p[key] = Array.isArray(setting) ? Object.freeze([...setting]) : setting;
  }
  if (p.minFallbackGroup > p.minGroup || p.tailFromQuantile > p.overQuantile ||
      p.activeMin > p.activeMax || p.repairMin > p.repairInitial ||
      p.rangeLowMin > p.rangeHighMin || p.repairSmoothStart >= p.progressCeiling) return undefined;
  return Object.freeze(p);
};

const forecastReader = (file) => {
  let key, cached = FALLBACK_FORECAST;
  return () => {
    let st, f;
    for (const cand of file ? [file] : [forecastFile(), BUNDLED_FORECAST]) {
      try { st = fs.statSync(cand); f = cand; break; } catch { /* 试下一个 */ }
    }
    if (!st) { key = undefined; return cached = FALLBACK_FORECAST; }
    const nextKey = f + ':' + st.mtimeMs + ':' + st.size + ':' + st.ino;
    if (nextKey === key) return cached;
    key = nextKey;
    const value = readJson(f);
    const params = forecastParams(value?.params);
    cached = params && Number.isSafeInteger(value.version) && value.version >= 1
      ? { version: value.version, params } : FALLBACK_FORECAST;
    return cached;
  };
};
const readForecast = forecastReader();
readForecast();

const RETUNE_SCRIPT = path.join(__dirname, 'backtest', 'retune.js');
/* 调参日志和锁也放任务目录 .panel/：扩展目录可能只读，更新时也会被整体替换 */
const retuneLog = () => path.join(JOBS, '.panel', 'retune_log.jsonl');
const retuneLock = () => path.join(JOBS, '.panel', 'retune.lock');
const retuneDue = (now, last, newJobs) => {
  const at = Date.parse(last?.at);
  return !Number.isFinite(at) || now - at >= 7 * DAY || newJobs >= 50;
};
let retuneCache;
const latestRetune = () => {
  try {
    const log = retuneLog();
    const st = fs.statSync(log);
    const key = log + ':' + st.mtimeMs + ':' + st.size;
    if (retuneCache?.key === key) return retuneCache.value;
    const value = [...jsonLines(tail(log, 24576).split(/\r?\n/))]
      .findLast((x) => Number.isFinite(Date.parse(x?.at)));
    retuneCache = { key, value };
    return value;
  } catch { retuneCache = undefined; }
};

// Persist the pending child across core.js hot reloads in one extension host.
const retuneHostsKey = Symbol.for('task-panel.gpt-gemini-jobs.retune');
const retuneHosts = globalThis[retuneHostsKey] ||= new Map();
const maybeRetune = (now, files) => {
  const hostKey = RETUNE_SCRIPT + '|' + JOBS;
  let pending = retuneHosts.get(hostKey);
  if (!pending) { pending = { checkedAt: 0, busy: false }; retuneHosts.set(hostKey, pending); }
  if (pending.busy || now - pending.checkedAt < 30_000) return;
  pending.checkedAt = now;
  const jobsDir = JOBS;
  setImmediate(() => {
    const recordFailure = (error) => {
      const line = { at: new Date().toISOString(), sampleThrough: new Date(now).toISOString(), status: 'failed', error: String(error) };
      try {
        fs.mkdirSync(path.join(jobsDir, '.panel'), { recursive: true });
        fs.appendFileSync(path.join(jobsDir, '.panel', 'retune_log.jsonl'), JSON.stringify(line) + '\n');
      } catch { /* 任务目录不可写 */ }
    };
    if (!fs.existsSync(RETUNE_SCRIPT)) return;
    try {
      const last = latestRetune();
      if (!retuneDue(now, last, 0)) {
        const since = Date.parse(last.sampleThrough || last.at);
        let newJobs = 0;
        for (const [name, entries] of files) {
          if (!entries.json || entries.json.mtimeMs < since) continue;
          const j = jobJson(path.join(JOBS, name + '.json'), entries.json);
          const end = Date.parse(j?.end);
          if (j?.status === 'done' && end > since && end <= now && end > Date.parse(j.start) && trainingKind(j)) newJobs++;
          if (retuneDue(now, last, newJobs)) break;
        }
        if (!retuneDue(now, last, newJobs)) return;
      }
      if (require(RETUNE_SCRIPT).readLock(retuneLock()) === 'active') return;
      fs.mkdirSync(path.join(jobsDir, '.panel'), { recursive: true });
      /* 子进程用 VS Code 自带的运行时（ELECTRON_RUN_AS_NODE），没装 Node.js 的电脑也能跑；
         任务目录经环境变量传过去，子进程里的 core 就读同一个目录 */
      const child = require('node:child_process').spawn(process.execPath, [RETUNE_SCRIPT], {
        detached: true, windowsHide: true, stdio: 'ignore', cwd: __dirname,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TASK_PANEL_JOBS_DIR: jobsDir,
          TASK_PANEL_RENDER_EXTRA: renderCommand.extra || '', TASK_PANEL_CHECK_EXTRA: checkCommand.extra || '' },
      });
      pending.busy = true;
      child.once('error', (error) => { pending.busy = false; recordFailure(error); });
      child.once('exit', (code, signal) => {
        pending.busy = false;
        if (code !== 0 && !(Date.parse(latestRetune()?.at) >= now)) recordFailure(signal || '重调子进程退出码 ' + code);
      });
      child.unref();
    } catch (error) { recordFailure(error); }
  });
};

const PROGRESS = new Map();
const isTargetWork = (a, isTask) => {
  const p = a.p || a.shellEdit;
  return !a.failed && (a.render || (isEdit(a) || a.shellEdit) && !a.taskEdit &&
    !isTask(p) && /\.(?:tsx?|[cm]?js|py|ps1|css|json|svg|md|lua|rs|go|html|sql)$/i.test(p));
};

// Before estimating time, track handoffs and the least advanced active participant.
const progressSignals = (r, now, lines, board) => {
  const isTask = taskMatch(r.taskPath || r.task);
  const events = [], states = [];
  let latestWork = 0, latestRecord = 0, firstWork = 0;
  const distinct = new Set();
  for (const line of lines) {
    let stage = 'read', workAt = 0, recordAt = 0, checkAt = 0;
    for (const a of line.tx?.acts || []) {
      if (a.t < r.startMs - 5000 || a.t > now) continue;
      const failed = a.failed && a.resultAt <= now;
      if (isTargetWork(failed === !!a.failed ? a : { ...a, failed }, isTask)) {
        workAt = Math.max(workAt, a.t);
        latestWork = Math.max(latestWork, a.t);
        firstWork = firstWork ? Math.min(firstWork, a.t) : a.t;
        if (!a.render) distinct.add((a.p || a.shellEdit).toLowerCase());
        events.push([a.t, 'work', line.name]);
      }
      if ((a.t <= now && (!a.resultAt || a.resultAt <= now)) && !a.failed && a.recordChars >= 40 &&
          (a.taskEdit || isTask(a.p || a.shellEdit))) {
        recordAt = Math.max(recordAt, a.resultAt || a.t);
        latestRecord = Math.max(latestRecord, recordAt);
        events.push([recordAt, 'record']);
      }
      if (a.check && !failed) checkAt = Math.max(checkAt, a.t);
      if (a.dispatch && !failed) events.push([a.t, 'dispatch']);
    }
    const verify = line.role === '验证';
    const finalAt = line.tx?.finalAt;
    if (verify && line.state === 'done' && finalAt >= r.startMs && finalAt <= now) events.push([finalAt, 'review']);
    if (recordAt && recordAt >= workAt) stage = 'record';
    else if (verify || checkAt > workAt) stage = 'review';
    else if (workAt) stage = 'work';
    const returned = line.doneAt && workAt > line.doneAt && now - workAt <= 5 * MINUTE;
    const active = line.state !== 'done' && line.state !== 'killed' && (!line.done || returned) && line.role !== 'aux';
    if (active) states.push({ stage, role: line.role, state: line.state, id: line.id });
  }
  for (const g of board?.gates || []) {
    if (g.t >= r.startMs && g.t <= now) events.push([g.t, g.kind, g.agent]);
  }
  if (!latestRecord && r.recordFresh && r.taskMtime > r.startMs && r.taskMtime <= now) {
    latestRecord = r.taskMtime;
    events.push([latestRecord, 'record']);
  }
  events.sort((a, b) => a[0] - b[0]);
  let gate = 0, gateKind, rework = 0, since = 0, lastReworkWork = 0, workSeen = false;
  const deliveries = new Map();
  for (const [t, kind, agent] of events) {
    if (kind === 'delivery') { deliveries.set(agent, t); continue; }
    if (kind === 'work') workSeen = true;
    if (kind === 'work' || kind === 'dispatch') {
      const delivered = deliveries.get(agent);
      if (delivered && t > delivered && delivered > gate) { gate = delivered; gateKind = 'delivery'; }
      if (delivered && t > delivered) deliveries.delete(agent);
      if (gate && t > gate) {
        if (!since || gateKind === 'record' || gateKind === 'rejected' || t - lastReworkWork >= 4 * MINUTE) {
          rework++;
          since = t;
        }
        gate = 0;
      }
      if (since) lastReworkWork = t;
    } else if (workSeen || kind === 'rejected') {
      gate = t;
      gateKind = kind;
    }
  }
  const workers = states.filter((s) => s.role === 'worker' || s.role === '干活');
  const outstandingWork = workers.some((s) => s.stage === 'read' || s.stage === 'work');
  const outstandingReview = states.some((s) => s.role === '验证');
  const freshWork = latestWork && now - latestWork < 5 * MINUTE;
  const inRework = !!since && (lastReworkWork > latestRecord ||
    outstandingWork || outstandingReview || now - lastReworkWork < 4 * MINUTE);
  return { rework: inRework ? rework : 0, since, latestWork, firstWork, latestRecord, freshWork, outstandingWork, outstandingReview,
    changed: distinct.size, goalMet: !!r.goalMet, goalPings: r.goalPings || 0 };
};

const progressStage = (r, old, s) => {
  const names = old.NM || ['读材料', '改文件', '写记录', '收尾'];
  const work = old.EI ?? (names.length === 5 ? 2 : 1);
  const finish = names.findIndex((name) => /写记录|收尾|验收汇总/.test(name));
  if (s.rework || s.outstandingWork || (r.codexText && s.latestWork && old.stage < work)) return work;
  if (s.outstandingReview) return names.length === 5 ? 3 : work;
  if (old.stage === finish && (s.freshWork && s.latestWork > s.latestRecord || !s.latestRecord && !r.hive)) {
    return s.latestWork || r.sig?.firstEditMs ? work : Math.min(old.stage, work - 1);
  }
  if (r.mode === 'goal' && !s.goalMet && old.stage === finish) return names.length === 5 ? 3 : work;
  return old.stage;
};

const modelFamily = (s = '') => fam(s.split(' · ')[0]);
const progressKind = (r) => r.kind || (r.codexText ? 'codex' : r.mode || 'single');
const trainingKind = (j) => {
  if (vendorOf(j) === 'claude' || Array.isArray(j.items) || j.workflow) return '';
  if (j.kind === 'codex') return 'codex';
  return j.swarm || /\/swarm\b/.test(j.command || '') ? 'swarm' : j.goal ? 'goal' : j.boost ? 'boost' : 'single';
};
// The runtime writes queenFallback after the resumed run returns. The retry
// entry records when the handoff was actually started, including mid-run.
const queenRetryAt = (text, startMs, now) => {
  const line = String(text).split(/\r?\n/).findLast((s) =>
    /^\uFEFF?(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\s+蜂后\s+\S+\s+额度用光/.test(s));
  if (!line) return undefined;
  const [hh, mm, ss] = line.replace(/^\uFEFF/, '').slice(0, 8).split(':').map(Number);
  const at = new Date(startMs);
  at.setHours(hh, mm, ss, 0);
  if (+at < startMs - 999) at.setDate(at.getDate() + 1);
  return +at <= now ? +at : undefined;
};

const AGY_USAGE_INTERVAL = 10 * MINUTE;
const AGY_USAGE_TTL = 2 * AGY_USAGE_INTERVAL;
const AGY_CLAUDE_MIN = { week: 25, fiveHours: 30 }; // Default -QueenWeekMin / -QueenFiveMin in run_job.ps1.
const AGY_DEFAULT = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
const AGY_EXE = fs.existsSync(AGY_DEFAULT) ? AGY_DEFAULT : 'agy';
const agyUsageKey = Symbol.for('task-panel.gpt-gemini-jobs.agyUsage');
const agyUsageState = globalThis[agyUsageKey] ||= {};

const parseAgyUsage = (output, at) => {
  const clean = require('node:util').stripVTControlCharacters(String(output || ''));
  const groups = { gemini: {}, claudeGpt: {} };
  let group;
  for (const match of clean.matchAll(/(Claude\s*(?:and|\+)\s*GPT\s+models|Gemini\s+models)|\b(Weekly|Five[ -]+Hour|5[ -]+Hour)\s+Limit\s+Remaining[^\d%\r\n]{0,100}(\d{1,3})\s*%/gi)) {
    if (match[1]) group = /^claude/i.test(match[1]) ? groups.claudeGpt : groups.gemini;
    else if (group && +match[3] <= 100) group[/^weekly$/i.test(match[2]) ? 'week' : 'fiveHours'] = +match[3];
  }
  const read = (group) => Number.isInteger(group.week) && Number.isInteger(group.fiveHours) ? group : undefined;
  const gemini = read(groups.gemini), claudeGpt = read(groups.claudeGpt);
  if (!gemini && !claudeGpt) return undefined;
  return { at, gemini, claudeGpt, claudeLow: !!claudeGpt &&
    (claudeGpt.week < AGY_CLAUDE_MIN.week || claudeGpt.fiveHours < AGY_CLAUDE_MIN.fiveHours) };
};
const cachedAgyUsage = (now, state = agyUsageState) =>
  state.value && now - state.value.at >= 0 && now - state.value.at < AGY_USAGE_TTL ? state.value : undefined;
const refreshAgyUsage = (now, state = agyUsageState, execFile = require('node:child_process').execFile) => {
  if (state.pending || (state.attemptAt != null && now - state.attemptAt < AGY_USAGE_INTERVAL)) return false;
  state.pending = true;
  state.attemptAt = now;
  setImmediate(() => {
    const done = (error, stdout) => {
      state.pending = false;
      state.value = error ? undefined : parseAgyUsage(stdout, Date.now());
    };
    try {
      execFile(AGY_EXE, ['-p', '/usage'], { cwd: path.dirname(JOBS), windowsHide: true,
        timeout: 30_000, maxBuffer: 64 * 1024, encoding: 'utf8' }, done);
    } catch (error) { done(error); }
  });
  return true;
};
const startAgyUsage = () => {
  // Keep one timer per extension host, even while the panel is hidden.
  agyUsageState.refresh = refreshAgyUsage;
  if (agyUsageState.timer) return;
  const tick = () => {
    const now = Date.now();
    agyUsageState.refresh(now);
    const wait = Math.max(1, Math.min(AGY_USAGE_INTERVAL, AGY_USAGE_INTERVAL - (now - agyUsageState.attemptAt)));
    agyUsageState.timer = setTimeout(tick, wait);
    agyUsageState.timer.unref();
  };
  tick();
};
const stopAgyUsage = () => {
  clearTimeout(agyUsageState.timer);
  delete agyUsageState.timer;
  delete agyUsageState.refresh;
};
const percentile = (sorted, p) => {
  const i = (sorted.length - 1) * p, lo = Math.floor(i);
  return sorted[lo] + (sorted[Math.ceil(i)] - sorted[lo]) * (i - lo);
};

// Interpolate between the centres of the weights. Equal weights use the
// original percentile exactly, including its floating-point rounding.
const weightedQuantile = (sorted, quantile) => {
  if (!sorted.length) return undefined;
  if (sorted.every((s) => s.weight === sorted[0].weight)) return percentile(sorted.map((s) => s.value), quantile);
  const total = sorted.reduce((sum, s) => sum + s.weight, 0);
  const target = (sorted[0].weight / 2) + quantile * (total - (sorted[0].weight + sorted.at(-1).weight) / 2);
  let cumulative = 0, lastAt = 0, last = sorted[0].value;
  for (const { value, weight } of sorted) {
    const at = cumulative + weight / 2;
    if (at >= target) return at === lastAt ? value : last + (value - last) * (target - lastAt) / (at - lastAt);
    cumulative += weight;
    lastAt = at;
    last = value;
  }
  return last;
};

const peerSources = (r, now, training, p) => {
  const kind = progressKind(r), family = modelFamily(r.model);
  const known = training.filter((x) => x.endMs <= now && x.duration > p.minPeerMinutes * MINUTE && x.name !== r.name);
  const byKind = known.filter((x) => x.kind === kind);
  const byFamily = known.filter((x) => (x.family ?? modelFamily(x.model)) === family);
  return { byKind, byFamily, byModel: byFamily.filter((x) => x.kind === kind) };
};
const PEER_KEYS = ['halfLifeDays', 'minGroup', 'minFallbackGroup', 'minPeerMinutes', 'sizeMatch', 'sizeScale', 'sizeExponent',
  'overQuantile', 'tailFromQuantile', 'minSurvivors', 'tailSpreadMin', 'tailFactors', 'peerMeanMin', 'rangeLowMin', 'rangeHighMin'];
const peerParamsKey = (p) => JSON.stringify(PEER_KEYS.map((key) => p[key]));
const peerEta = (r, now, training, p = DEFAULT_FORECAST, source) => {
  const elapsed = now - r.startMs;
  const { byKind, byFamily, byModel } = source || peerSources(r, now, training, p);
  const bySize = byModel.filter((x) => r.size && x.size && x.size / r.size >= p.sizeMatch[0] && x.size / r.size <= p.sizeMatch[1]);
  const workers = [bySize, byModel, byKind].find((xs) => xs.length >= p.minGroup) ||
    (byKind.length >= p.minFallbackGroup ? byKind : byFamily);
  // Queen is only a refinement of an established worker-model cohort.
  const queenPeers = r.queen && progressKind(r) === 'swarm' && (workers === bySize || workers === byModel)
    ? workers.filter((x) => x.queen === r.queen) : [];
  const peers = queenPeers.length >= p.minGroup ? queenPeers : workers;
  if (peers.length < p.minFallbackGroup) return undefined;
  const duration = (x) => x.duration * (r.size && x.size
    ? Math.max(p.sizeScale[0], Math.min(p.sizeScale[1], (r.size / x.size) ** p.sizeExponent)) : 1);
  const latest = p.halfLifeDays ? Math.max(...peers.map((x) => x.endMs)) : 0;
  const durations = peers.map((x) => ({ value: duration(x), weight: p.halfLifeDays
    ? Math.max(Number.MIN_VALUE, 2 ** ((x.endMs - latest) / (p.halfLifeDays * DAY))) : 1 }))
    .sort((a, b) => a.value - b.value);
  const overAt = weightedQuantile(durations, p.overQuantile);
  const remaining = durations.filter((x) => x.value > elapsed).map((x) => ({ value: x.value - elapsed, weight: x.weight }));
  const over = workers === bySize || workers === byModel || workers === byKind ? elapsed >= overAt : false;
  // When observations run out, use the empirical tail spread as a residual prior.
  if (remaining.length < p.minSurvivors) {
    const spread = Math.max(p.tailSpreadMin * MINUTE, overAt - weightedQuantile(durations, p.tailFromQuantile));
    const weight = durations.reduce((sum, s) => sum + s.weight, 0) / durations.length;
    remaining.push(...p.tailFactors.map((factor) => ({ value: spread * factor, weight })));
    remaining.sort((a, b) => a.value - b.value);
  }
  const mass = remaining.reduce((sum, s) => sum + s.weight, 0);
  const mean = remaining.reduce((sum, s) => sum + s.value * (s.weight / (p.halfLifeDays ? mass : 1)), 0);
  return { median: weightedQuantile(remaining, .5), mean: Math.max(p.peerMeanMin * MINUTE, p.halfLifeDays ? mean : mean / remaining.length),
    low: Math.max(p.rangeLowMin * MINUTE, weightedQuantile(remaining, .25)),
    high: Math.max(p.rangeHighMin * MINUTE, weightedQuantile(remaining, .75)),
    over, count: durations.length };
};


const predict = (r, now, old, lines = [], board, training = [], version = 3, params = DEFAULT_FORECAST, progress = PROGRESS) =>
  forecastPrediction(r, now, old, progressSignals(r, now, lines, board), training, version, params, progress);
const blend = (weights, a, b) => weights[0] * a + weights[1] * b;
const forecastPrediction = (r, now, old, s, training, version, p, progress, estimatePeer = peerEta) => {
  const stage = progressStage(r, old, s);
  const elapsed = Math.max(0, now - r.startMs);
  let eta = old.eta;
  if (s.rework || s.outstandingWork || s.outstandingReview) {
    const protection = Math.min(p.activeMax * MINUTE, Math.max(p.activeMin * MINUTE, elapsed * p.activeElapsedFactor));
    eta = Math.max(eta || 0, protection);
  }
  const peer = version >= 2 ? estimatePeer(r, now, training, p) : undefined;
  if (peer) {
    eta = peer.mean;
    const speed = old.workEta || (r.hive && stage === 1 && r.hive.nDone ? old.eta : undefined);
    if (speed > 0 && !s.rework && !s.outstandingReview) {
      eta = blend(p.speedMix, eta, Math.max(peer.low, Math.min(peer.high, speed)));
    }
  }
  if (version >= 3) {
    const fallback = r.refMs || r.learnMs || r.fallbackMs || (r.codexText ? p.fallbackCodex : r.hive ? p.fallbackSwarm : p.fallbackSingle) * MINUTE;
    eta ||= Math.max(fallback / p.fallbackDivisor, fallback - elapsed);
    if (peer && progressKind(r) !== 'boost') eta = blend(p.medianMix, eta, peer.median);
    if (r.mode === 'boost' && s.rework && s.since) {
      const since = Math.max(0, now - s.since);
      const revisit = Math.max(p.repairMin * MINUTE, p.repairInitial * MINUTE - since * p.repairDecay);
      eta = blend(p.repairMix, eta, revisit);
    } else if (s.latestRecord > s.latestWork && !s.outstandingWork && !s.outstandingReview && !s.rework &&
        (r.mode !== 'goal' || s.goalMet)) {
      const since = now - s.latestRecord;
      const closeout = Math.max(p.closeoutMin * MINUTE, (r.mode === 'boost' || r.hive ? p.closeoutParallel : p.closeoutSingle) * MINUTE - since / p.closeoutDivisor);
      eta = blend(p.closeoutMix, eta, closeout);
    }
    if (s.goalMet) eta = Math.min(eta, p.goalEtaMax * MINUTE);
    else eta = Math.max(p.etaFloor * MINUTE, eta);
  }
  const weights = old.W || [25, 60, 12, 3];
  const total = weights.reduce((a, b) => a + b, 0);
  const base = weights.slice(0, stage).reduce((a, b) => a + b, 0);
  const key = r.name;
  const prior = progress.get(key);
  const floor = prior?.start === r.startMs ? prior.pct : 0;
  const ratio = eta ? elapsed / (elapsed + eta) : old.pct;
  const raw = blend(p.progressMix, ratio, old.pct);
  // Round the distance to keep the original 0.13 exactly with default inputs.
  const width = Number((p.progressCeiling - p.repairSmoothStart).toPrecision(12));
  const smooth = version >= 3 && s.rework && raw > p.repairSmoothStart
    ? p.repairSmoothStart + width * (1 - Math.exp(-(raw - p.repairSmoothStart) / width)) : raw;
  const pct = Math.max(floor, Math.min(p.progressCeiling, smooth));
  progress.set(key, { start: r.startMs, pct });
  return { ...old, stage, pct, eta, estimated: true, etaRange: peer && [peer.low, peer.high], peerMean: peer?.mean, overPeer: peer?.over, peerCount: peer?.count, rework: s.rework, goalPings: s.goalPings,
    inSeg: Math.max(0, Math.min(1, (pct * total - base) / weights[stage])) };
};


const scan = ({ readOnly = false } = {}) => {
  const now = Date.now();
  if (!readOnly) startAgyUsage();
  const usage = cachedAgyUsage(now);
  const currentForecast = readForecast();
  const forecast = { version: currentForecast.version, last: latestRetune() };
  const archiveDeadline = performance.now() + 127;
  const archiveTx = (id, round) => txStats(id, round, true, performance.now() >= archiveDeadline);
  const by = new Map(), progressLines = new Map();
  let names = [];
  try { names = fs.readdirSync(JOBS); }
  catch (error) {
    const reason = error.code === 'ENOENT' ? 'jobs 目录尚未创建' : '读不了 jobs 目录';
    return { rows: [], note: reason + '：' + JOBS, now, forecast, usage };
  }
  for (const f of names) {
    const m = f.match(/^(.+?)\.(json|log|out\.txt)$/);
    if (!m) continue;
    let st;
    try { st = fs.statSync(path.join(JOBS, f)); } catch { continue; }
    const o = by.get(m[1]) || {};
    o[m[2]] = { size: st.size, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs };
    by.set(m[1], o);
  }
  if (!readOnly) maybeRetune(now, by);
  const rows = [];
  for (const [name, files] of by) {
    const newest = Math.max(...Object.values(files).map((x) => x.mtimeMs));
    if (now - newest > KEEP_MS) continue;
    const r = { name, vendor: 'gemini', status: 'unknown', hasRecord: false, startMs: (files.log && files.log.birthMs) || newest };
    let unreadable = false;
    if (files.json) {
      try {
        const j = jobJson(path.join(JOBS, name + '.json'), files.json);
        if (!j) throw Error('元数据正在写');
        r.vendor = vendorOf(j);
        if (j.boost === true && j.kind !== 'codex') r.mode = 'boost';
        /* run_job.ps1 -Goal / -Workflow（agy 的 /goal 做到验收过为止、/run-workflow 脚本编排子代理） */
        if (j.goal === true) r.mode = 'goal';
        if (j.workflow === true) r.mode = 'workflow';
        if (r.mode === 'goal' && j.status && j.status !== 'running') {
          try { r.goalMet = /GOAL_COMPLETE/.test(fs.readFileSync(path.join(JOBS, name + '.out.txt'), 'utf8')); } catch { r.goalMet = false; }
        }
        if (r.mode === 'workflow' && j.status && j.status !== 'running') {
          try { r.wfDenied = /"display_name":"RunWorkflow"/.test(fs.readFileSync(path.join(JOBS, name + '.out.txt'), 'utf8')); } catch { /* 没有结果文件 */ }
        }
        Object.assign(r, { task: typeof j.task === 'string' ? j.task : undefined, command: j.command, model: j.model, queen: observedModel(j.queen),
          queenWhy: j.queenWhy, queenFallback: j.queenFallback, tokens: j.tokens, error: j.error,
          pid: j.pid, conversation: j.conversation, swarmFlag: !!j.swarm });
        /* Codex 任务沿用同一份元数据格式，kind = 'codex'；生图带 items 逐张状态 */
        if (j.kind === 'codex') {
          r.codex = j;
          r.codexText = !Array.isArray(j.items);
          if (j.title) r.title = j.title;
        }
        r.status = Object.hasOwn(STATUS, j.status) ? STATUS[j.status] : 'unknown';
        r.startMs = Date.parse(j.start) || r.startMs;
        if (j.end) r.endMs = Date.parse(j.end) || undefined;
        if (r.vendor === 'claude') attachClaude(r, j);
      } catch { unreadable = true; }
    }
    if (!r.codex?.stats && files['out.txt'] && (r.status === 'running' || r.status === 'unknown') && files['out.txt'].mtimeMs >= r.startMs - 1000) {
      const o = parseOut(tail(path.join(JOBS, name + '.out.txt'), 20000));
      r.status = o.status;
      r.error = r.error || o.error;
      r.tokens = r.tokens || o.tokens;
      r.endMs = r.endMs || files['out.txt'].mtimeMs;
    }
    if (unreadable && r.status === 'unknown') r.error = '任务 JSON 暂时读不到，可能正在写入或格式有误。稍后刷新。';
    if (!unreadable && r.status === 'unknown' && files.log && !files['out.txt']) r.status = now - files.log.mtimeMs < 3 * 3600 * 1000 ? 'running' : 'unknown';
    const logFile = path.join(JOBS, name + '.log');
    if (files.log) r.logMs = files.log.mtimeMs;
    if (r.codexText) {
      const stats = r.codex.stats;
      r.legacyLog = !stats;
      r.activityStats = stats ? { ...stats, filesChangedCount: stats.filesChangedCount ?? stats.filesChanged?.length ?? 0 }
        : (files.log ? legacyCodexStats(logFile, files.log) : undefined);
      r.activity = stats ? r.codex.activity : r.activityStats?.activity;
      r.lastEventMs = stats ? Date.parse(stats.lastEventAt) || undefined : r.logMs;
    }
    r.hasLog = !!(files.log || files['out.txt']);
    rows.push(r);
  }
  const bootMs = bootTime(rows);
  const boosted = new Map();
  const roots = [];
  for (const r of rows) {
    if (r.vendor !== 'claude' && !r.codexText && (r.swarmFlag || /\/swarm\b/.test(r.command || ''))) r.mode = 'swarm';
    r.mode ||= 'single';
    if (r.mode !== 'boost') continue;
    r.boost = { routine: 'deciding', subs: [], lastMs: 0 };
    if (r.status !== 'running') continue;
    const ls = logStats(path.join(JOBS, r.name + '.log'));
    const id = boostConvOf(r, ls);
    if (id) roots.push({ id, r, logIds: ls?.uuids || [] });
  }
  if (roots.length) {
    const byParent = boostSenders(Math.min(...roots.map(({ r }) => r.startMs - 5000)), roots.flatMap((x) => x.logIds));
    for (const { id, r } of roots) {
      const b = boostStats(id, r, byParent);
      boosted.set(r, { ...b, id });
      r.boost = b.data;
    }
  }
  for (const r of rows) {
    // ———— 判死 ————
    if (r.vendor === 'claude') {
      // 超时只改变扫描结果，让后续钩子可以继续更新同一份记录。
      if (r.status === 'running') {
        const quiet = now - r.lastEventMs;
        r.stuck = quiet >= STUCK_MS;
        if (quiet >= CLAUDE_TIMEOUT_MS) {
          r.status = 'error';
          r.died = true;
          r.error = 'Claude 分身已连续 2 小时没有钩子事件，面板判定超时';
          r.endMs = r.lastEventMs;
          delete r.seg;
        }
      }
      continue;
    }
    if (r.status === 'running') {
      const lastSign = (r.boost?.lastMs || (r.codexText ? r.lastEventMs : r.logMs)) || r.startMs;
      let why;
      if (r.startMs < bootMs - 60000) why = `电脑在 ${fmt(bootMs)} 重启过（蓝屏 / 关机），这个活在那之前开工，已中断`;
      else if (alive(r.pid) === false) why = `派活的进程（pid ${r.pid}）已经不在了：被关掉或崩溃`;
      if (why) {
        r.status = 'error'; r.died = true; r.error = why + (r.error ? '；' + r.error : '');
        r.endMs = Math.min(now, Math.max(lastSign, r.startMs));
        if (!readOnly) writeBack(r.name, { status: 'error', end: new Date(r.endMs).toISOString(), error: why });
      } else if (r.boost) {
        const limit = /xhigh/i.test(r.model || '') ? 30 * 60000 : STUCK_MS;
        r.stuck = now - lastSign > limit;
        // 旧前端取 max(logMs, tx.lastMs)。有逐步记录时，用整棵树的活动时间，日志心跳不会刷新它。
        if (r.logMs && r.boost.lastMs) r.logMs = Math.min(r.logMs, r.boost.lastMs);
      } else if (r.codexText ? now - lastSign >= STUCK_MS : r.logMs && now - r.logMs > STUCK_MS) r.stuck = true;
    }
  }
  // 只有该任务单最新开工的活按最新一轮读取；更早的活保留全文勾选。
  const hydrateTask = (r) => {
    r.exited = !!r.endMs || r.status === 'done' || r.status === 'warn' || r.status === 'error';
    if (!r.task) return;
    const scoped = !rows.some((x) => x.task === r.task && x.startMs > r.startMs);
    const t = readTask(r.task, scoped, r.codexText);
    r.taskPath = t.path; r.prog = t.prog; r.taskMtime = t.mtimeMs; r.round = t.round || 1;
    if (t.title) r.title = t.title;
    r.recordChars = t.recordChars;
    r.awaitHead = !!t.awaitHead && t.mtimeMs > r.startMs + 60000;   // 开工后才被写进去的标题才算
    r.recordFresh = t.recordChars >= 40 && t.mtimeMs > r.startMs;
    r.hasRecord = r.recordFresh && (r.exited || !!(r.prog && r.prog.done * 2 >= r.prog.total));
    // 正文和任务单写入时刻都合格时，保留已交但收尾报错的状态。
    if (r.status === 'error' && r.hasRecord && !r.died && !/中断|蓝屏|重启|已经不在/.test(r.error || '')) r.status = 'warn';
  };
  for (const r of rows) {
    if (r.status === 'running' || r.status === 'error') hydrateTask(r);
  }
  // Codex 生图——按张算进度：已出张数 + 在出的按“每张中位用时”折算；剩余 = 在出的还差多少 + 排队的按并发路数分批
  for (const r of rows) {
    const j = r.codex;
    if (!j || !Array.isArray(j.items) || !j.items.length) continue;
    const it = j.items, N = it.length;
    const fin = it.filter((x) => x.status === 'ok' || x.status === 'fail' || x.status === 'skip');
    const okD = it.filter((x) => x.status === 'ok' && x.endMs && x.startMs).map((x) => x.endMs - x.startMs).sort((a, b) => a - b);
    const avg = okD.length ? okD[Math.floor(okD.length / 2)] : (j.estItemMs || 100000);
    const runIt = it.filter((x) => x.status === 'running' && x.startMs);
    const part = runIt.reduce((a, x) => a + Math.min(0.95, (now - x.startMs) / avg), 0);
    const bad = it.filter((x) => x.status === 'fail');
    const lastFin = fin.filter((x) => x.endMs).sort((a, b) => b.endMs - a.endMs)[0];
    r.prog = { done: fin.length, total: N, last: lastFin ? lastFin.key + (lastFin.status === 'fail' ? '（失败）' : '') : undefined };
    r.targets = it.map((x) => ({ p: x.out || '', f: x.key + (x.status === 'fail' ? ' ✗' : x.status === 'running' ? ' …' : ''), ed: x.status === 'ok' || x.status === 'skip', ms: x.endMs, kb: 0, ops: 0 }));
    r.nTargets = N; r.nEdited = fin.length - bad.length;
    if (bad.length && r.status !== 'running') { r.error = (r.error ? r.error + '；' : '') + '没出图：' + bad.map((x) => x.key).join('、'); if (r.status === 'done') r.status = 'warn'; }
    if (r.status === 'running') {
      const par = Math.max(1, j.par || 1);
      const queued = N - fin.length - runIt.length;
      const curLeft = runIt.length ? Math.max(...runIt.map((x) => Math.max(avg * 0.05, avg - (now - x.startMs)))) : 0;
      const eta = Math.round(curLeft + Math.ceil(Math.max(0, queued) / par) * avg);
      const pct = Math.min(0.99, (fin.length + part) / N);
      r.seg = { stage: 1, pct, inSeg: pct, eta, W: [2, 96, 2], NM: ['准备', '出图', '入库'], EI: 1,
        why: fin.length + '/' + N + ' 张 · ' + runIt.length + ' 张在出 · 每张' + (okD.length ? '中位 ' : '约 ') + Math.round(avg / 1000) + ' 秒 · ' + par + ' 路并行' + (bad.length ? ' · 失败 ' + bad.length : '') };
    }
  }
  // 失败后重派 / 续做过的：同一张任务单（或名字前缀相同）、后来又开工的 → “已续做”，灰掉排到最后
  for (const r of rows) {
    if (r.vendor === 'claude' || (r.status !== 'error' && r.status !== 'warn')) continue;
    const again = rows
      .filter((x) => x.name !== r.name && x.startMs > r.startMs && ((r.task && x.task === r.task) || x.name.startsWith(r.name)))
      .sort((a, b) => b.startMs - a.startMs)[0];
    if (again) { r.status = 'retried'; r.retriedBy = again.name; }
  }
  const rank = { running: 0, error: 1, warn: 2, done: 3, unknown: 4, retried: 5 };
  const ordered = [...rows].sort((a, b) => (rank[a.status] - rank[b.status]) || (b.startMs - a.startMs));
  const visible = ordered.slice(0, MAX_ROWS);
  const detail = new Set([...visible, ...rows.filter((r) => r.status === 'running')]);
  for (const r of detail) {
    if (r.exited === undefined) hydrateTask(r);
    const files = by.get(r.name);
    const logFile = path.join(JOBS, r.name + '.log');
    if (files.log) {
      const cached = TAILC.get(logFile);
      if (cached && cached.ms === r.logMs && cached.size === files.log.size) r.lastLog = cached.line;
      else {
        r.lastLog = lastLine(tail(logFile));
        if (r.lastLog) remember(TAILC, logFile, { ms: r.logMs, size: files.log.size, line: r.lastLog });
      }
    }
  }
  // 结束任务只补齐可见卡的会话细节，保留所有记录用于判死、续做和历史分布。
  const archiveRoots = [];
  for (const r of visible) {
    if (r.mode !== 'boost' || boosted.has(r)) continue;
    const ls = r.conversation ? undefined : logStats(path.join(JOBS, r.name + '.log'));
    const id = boostConvOf(r, ls);
    if (id) archiveRoots.push({ id, r, logIds: ls?.uuids || [] });
  }
  if (archiveRoots.length) {
    const senders = boostSenders(Math.min(...archiveRoots.map(({ r }) => r.startMs - 5000)), archiveRoots.flatMap((x) => x.logIds));
    for (const { id, r } of archiveRoots) {
      const b = boostStats(id, r, senders, Infinity, archiveTx);
      boosted.set(r, { ...b, id });
      r.boost = b.data;
    }
  }
  const training = rows.some((r) => r.status === 'running' && r.vendor !== 'claude' && !Array.isArray(r.codex?.items))
    ? history(by) : HIST.v;
  const upgrade = (r, old) => {
    if (r.mode === 'workflow') return old;
    if (r.taskPath && taskDecl(r.taskPath)?.kb) r.size = taskSize(r.taskPath).c;
    return predict(r, now, old, progressLines.get(r), r.hive, HIST.peers, 3, currentForecast.params);
  };
  // 蜂群活（run_job.ps1 -Swarm，或命令里带 /swarm）——找协调者对话，挂上蜂巢数据；不走单 agent 的五段模型
  for (const r of rows) {
    if (r.mode !== 'swarm' || !detail.has(r)) continue;
    if (r.queen) r.queenFallbackAt = queenRetryAt(tail(path.join(JOBS, r.name + '.retry.txt')), r.startMs, now);
    const lines = r.status === 'running' ? [] : undefined;
    const id = swarmOf(r.name, undefined, r.conversation) ||
      swarmOf(r.name, logStats(path.join(JOBS, r.name + '.log')), r.conversation);
    r.hive = (id && swarmStats(id, r, now, lines, archiveTx)) || { forming: true, members: [], N: 0, nDone: 0, pending: 0, workPct: 0,
      nWorking: 0, nWaiting: 0, nKilled: 0, nKilledDone: 0, nPosts: 0, posts: [], lastPostMs: 0, stale: false, firstAdd: r.startMs };
    if (lines) progressLines.set(r, lines);
  }
  // 每个活挂上逐步活动（transcript）。运行中的给全量（时间轴、最近动作、思路），结束的只给汇总
  for (const r of rows) {
    if (!detail.has(r) || (!r.task && !r.boost) || r.codexText || r.hive) continue;
    const ls = r.status === 'running' || !r.conversation ? logStats(path.join(JOBS, r.name + '.log')) : undefined;
    const b = boosted.get(r);
    const id = r.boost ? b?.id : convOf(r.name, ls, r.taskPath || r.task, r.conversation);
    const tx = r.boost ? b?.tx : id && (r.status === 'running' ? txStats(id) : archiveTx(id));
    if (!tx) continue;
    if (r.mode === 'goal') { r.goalMet = !!(r.goalMet || tx.goalMet); r.goalPings = tx.goalPings; }
    if (r.status === 'running') progressLines.set(r, b?.lines || [{ id, tx }]);
    const taskP = r.taskPath ? path.resolve(r.taskPath).toLowerCase() : '';
    const isTask = (p) => p && path.resolve(p).toLowerCase() === taskP;
    /* 续做的会话里有上一轮的步骤，只算这一轮；也截掉结束之后的（同一对话被下一单接着用时，避免把下一单的改动算进来） */
    const mine = tx.acts.filter((a) => a.t >= r.startMs - 5000 && (!r.endMs || a.t <= r.endMs + 5000));
    const reads = new Set(mine.filter((a) => a.k === 'r').map((a) => a.p.toLowerCase()));
    const work = b?.workActs || mine;
    const edits = work.filter((a) => (a.k === 'w' || a.k === 'e') && !isTask(a.p) && (!b || a.p));
    const it = tx.intents.filter((x) => x.t >= r.startMs - 5000);
    r._readBase = new Set([...reads].map((p) => path.basename(p)));
    r._editBase = new Set(edits.map((a) => path.basename(a.p).toLowerCase()));
    r.tx = {
      conv: id, nAct: mine.length, nRead: reads.size, nEditOps: edits.length,
      nEditFiles: new Set(edits.map((a) => a.p.toLowerCase())).size,
      out: tx.out, ctx: tx.ctx, steps: tx.steps, goalPings: tx.goalPings, goalMet: tx.goalMet,
      firstEditMs: edits.length ? edits[0].t : undefined, lastEditMs: edits.length ? edits[edits.length - 1].t : undefined,
      recMs: (mine.filter((a) => (a.k === 'w' || a.k === 'e') && isTask(a.p)).pop() || {}).t,
    };
    if (b) r.tx.lastMs = r.boost.lastMs;
    if (!readOnly && r.status === 'done' && r.endMs) profAdd(r);   // 已交的活记进阶段时长档案（学五段比例）
    if (r.status === 'running') {
      /* 五段模型的细信号 */
      const dcl0 = taskDecl(r.taskPath);
      const tgSet = new Set(dcl0 ? dcl0.targets : []);
      /* 校准：正文里“提到”的文件只是软目标（权重 0.3）——实测正文点名的文件往往只改其中六七成，
         多出来的是可写目录里被提到的共享库，拿来参考不改，把剩余时间撑大了 2～4 倍 */
      const soft = new Set();
      if (dcl0 && ls) {
        const wDirs = [], wFiles = new Set();
        for (const w of ls.writes || []) { try { if (fs.statSync(w).isDirectory()) wDirs.push(w); else wFiles.add(path.basename(w).toLowerCase()); } catch { wFiles.add(path.basename(w).toLowerCase()); } }
        for (const f of dcl0.mentioned) {
          if (dcl0.newFiles.includes(f)) tgSet.add(f);
          else if (wFiles.has(f) || wDirs.some((d) => fs.existsSync(path.join(d, f)) || fs.readdirSync(d).some((x) => x.toLowerCase() === f))) { tgSet.add(f); soft.add(f); }
        }
      }
      r.sig = workSignals(mine, work, edits, tx, isTask, now, r.startMs, tgSet, soft, b?.verifyMs);
      // 日志安静但逐步记录还在动（长考 / 大文件写入）→ 不算卡住；两边都安静超过阈值才算（xhigh 长考可达十几分钟，阈值放宽到 30 分）
      if (!r.boost) {
        if (r.stuck && tx.lastMs && now - tx.lastMs < STUCK_MS) r.stuck = false;
        if (!r.stuck && tx.lastMs && now - Math.max(tx.lastMs, r.logMs || 0) > (/xhigh/.test(r.model || '') ? 30 * 60000 : STUCK_MS)) r.stuck = true;
      }
      Object.assign(r.tx, {
        /* 时间轴：[距开工秒, 类型]；最近动作 8 条；思路取最新一句 */
        ax: mine.map((a) => [Math.round((a.t - r.startMs) / 1000), isTask(a.p) ? 'k' : a.k]),
        feed: mine.slice(-8).reverse().map((a) => ({ t: a.t, k: isTask(a.p) ? 'k' : a.k, f: a.f, p: a.p, rg: a.rg, n: a.n })),
        intent: it.length ? it[it.length - 1].s.slice(0, 240) : undefined, intentMs: it.length ? it[it.length - 1].t : undefined,
        phase: tx.phase, lastMs: tx.lastMs,
        now: tx.lastTools.map((a) => (a.k === 'r' ? '读 ' : a.k === 'w' ? '写 ' : a.k === 'e' ? '改 ' : a.k === 's' ? '查 ' : '') + (a.f || a.tool)).slice(0, 4),
        perFile: Object.fromEntries([...edits.reduce((m, a) => m.set(a.p.toLowerCase(), { n: (m.get(a.p.toLowerCase()) || { n: 0 }).n + 1, t: a.t, b: a.n }), new Map())]),
      });
    }
  }
  // 运行中的活细分进度（读材料 / 改文件 / 写记录 / 收尾）
  for (const r of rows) {
    if (r.vendor === 'claude') continue;
    if (!detail.has(r)) continue;
    if (r.codexText) {
      const old = segOfCodex(r, now);
      if (r.status === 'running') {
        const file = path.join(JOBS, r.name + '.log');
        const acts = codexProgress(file, by.get(r.name)?.log, r);
        progressLines.set(r, [{ id: r.name, tx: { acts } }]);
        r.seg = upgrade(r, old);
      } else r.seg = old;
      continue;
    }
    if (r.hive) { if (r.status === 'running') r.seg = upgrade(r, swarmSeg(r, now)); continue; }
    if (r.status !== 'running') continue;
    if (r.codex && Array.isArray(r.codex.items)) continue;   /* Codex 生图上面已按张算好 */
    const ls = logStats(path.join(JOBS, r.name + '.log'));
    if (!ls && !r.boost && !r.tx && !r.task) continue;
    if (ls) { r.calls = ls.calls; r.turns = ls.turns; }
    const taskP = r.taskPath ? path.resolve(r.taskPath).toLowerCase() : '';
    let editMs = 0, nEdited = 0, nTargets = 0;
    r.targets = [];
    for (const w of ls?.writes || []) {
      if (path.resolve(w).toLowerCase() === taskP) continue;
      let ws; try { ws = fs.statSync(w); } catch { continue; }
      if (ws.isDirectory()) continue;
      nTargets++;
      const ed = ws.mtimeMs > r.startMs;
      if (ed) { nEdited++; editMs = Math.max(editMs, ws.mtimeMs); }
      const pf = r.tx && r.tx.perFile && r.tx.perFile[path.resolve(w).toLowerCase()];
      r.targets.push({ p: w, f: path.basename(w), ed, ms: ed ? ws.mtimeMs : undefined, kb: Math.round(ws.size / 102.4) / 10, ops: pf ? pf.n : 0 });
    }
    /* transcript 里的真实写入比文件修改时间更早、更准（写到一半的大文件 mtime 会滞后） */
    if (r.tx && r.tx.lastEditMs) editMs = Math.max(editMs, r.tx.lastEditMs);
    r.editMs = editMs || undefined; r.nEdited = nEdited; r.nTargets = nTargets;
    const prev = rows.filter((x) => x !== r && x.task && x.task === r.task && x.startMs < r.startMs && x.endMs && x.status !== 'error')
      .sort((a, b) => b.startMs - a.startMs)[0];
    if (prev) {
      r.refMs = prev.endMs - prev.startMs; r.refName = prev.name;
      const ps = logStats(path.join(JOBS, prev.name + '.log'));
      if (ps && ps.calls) r.refCalls = ps.calls;
    }
    /* 没有同任务单的上一轮 → 先找同一对话（续做）的上一轮，再退到近两天已交活的用时中位数 */
    if (!r.refMs) {
      const conv = r.tx?.conv || r.conversation;
      const sameConv = conv && rows.filter((x) => x !== r && (x.tx?.conv || x.conversation || CONV.get(x.name)) === conv && x.endMs && x.startMs < r.startMs && x.status !== 'error')
        .sort((a, b) => b.startMs - a.startMs)[0];
      if (sameConv) { r.fallbackMs = sameConv.endMs - sameConv.startMs; r.refName = sameConv.name + '（同对话上一轮）'; }
      else {
        const ds = rows.filter((x) => x.endMs && (x.status === 'done' || x.status === 'warn') && now - x.endMs < 2 * 86400000)
          .map((x) => x.endMs - x.startMs).filter((d) => d > 3 * 60000).sort((a, b) => a - b);
        if (ds.length >= 3) r.fallbackMs = ds[Math.floor(ds.length / 2)];
      }
    }
    /* 任务单里声明的文件 → 读材料覆盖率 / 目标文件覆盖率 */
    const dcl = taskDecl(r.taskPath);
    if (dcl) {
      if (dcl.reads.length && r._readBase) r.readCov = dcl.reads.filter((f) => r._readBase.has(f)).length / dcl.reads.length;
      if (dcl.targets.length && r._editBase) { r.editCov = dcl.targets.filter((f) => r._editBase.has(f)).length / dcl.targets.length; r.nTargets = dcl.targets.length; }
    }
    /* 按“同模型 + 任务规模”学出来的参照用时（没有同任务单上一轮时用；有也拿来和上一轮折中） */
    const lr = r.taskPath ? learnRef(r.model, r.taskPath, training) : undefined;
    if (lr) { r.learnMs = lr.ms; r.nDeclReads = lr.size.nReads; }
    if (r.refMs && r.learnMs) r.refMs = Math.round((r.refMs * 2 + r.learnMs) / 3);
    r.recordThisRun = r.hasRecord && r.taskMtime > r.startMs;
    r.seg = upgrade(r, r.sig || r.boost ? segOf5(r, now) : segOf(r, now));
  }
  // 只要活还在 36 小时窗口就保留进度历史；离开窗口才释放。
  const retained = new Set(rows.map((r) => r.name));
  for (const name of LASTP.keys()) if (!retained.has(name)) LASTP.delete(name);
  for (const name of PROGRESS.keys()) if (!retained.has(name)) PROGRESS.delete(name);
  return { rows: visible, now, bootMs, forecast, usage };
};

const html = (webview, toAvatarUri) => {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const kindStates = ['read', 'think', 'edit', 'run', 'verify', 'done'];
  const readAvatars = (file, index) => {
    const avPath = path.join(AVATAR_DIR, file);
    try {
      const ast = fs.statSync(avPath);
      if (html._av?.file === file && html._av.ms === ast.mtimeMs && html._av.sz === ast.size) return html._av.json;
      const raw = JSON.parse(fs.readFileSync(avPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const isPngPath = (value) => /^\.\/[a-z0-9_-]+\/(?:kinds\/)?[a-z0-9_-]+\.png$/i.test(value);
      const numKeys = (o) => {
        const r = {};
        for (const [k, v] of Object.entries(o || {})) {
          if (/^\d+$/.test(k) && typeof v === 'string' && (!index || isPngPath(v))) r[k] = v;
        }
        return r;
      };
      const slimState = (sizes) => {
        const s = numKeys(sizes);
        for (const f of ['f2', 'f3', 'f4']) if (sizes && sizes[f] && typeof sizes[f] === 'object') s[f] = numKeys(sizes[f]);
        return s;
      };
      const slim = {};
      for (const [cid, states] of Object.entries(raw || {})) {
        slim[cid] = {};
        for (const [sid, sizes] of Object.entries(states || {})) {
          if (sid !== 'kinds') {
            slim[cid][sid] = slimState(sizes);
            continue;
          }
          // 旧入口（没重载窗口、不传 toAvatarUri）会退回读 avatars.json 整包内嵌进网页；种类图加了 4 帧后整包 135 MB，
          // 兜底路径只带种类静帧、不带 f2～f4，免得把旧面板撑死（按文件加载的新路径照旧带全部帧）。
          slim[cid].kinds = Object.fromEntries(Object.entries(sizes || {}).map(([kind, actions]) =>
            [kind, Object.fromEntries(kindStates.filter((key) => actions?.[key]).map((key) =>
              [key, index ? slimState(actions[key]) : numKeys(actions[key])]))]));
        }
      }
      const json = JSON.stringify(slim).replace(/</g, '\\u003c');
      html._av = { file, ms: ast.mtimeMs, sz: ast.size, json };
      return json;
    } catch { /* 兼容清单尚未生成或头像数据暂不可读的情况 */ }
  };
  const avIndex = toAvatarUri && readAvatars('avatars_index.json', true);
  const avRoot = avIndex ? String(toAvatarUri(AVATAR_DIR)).replace(/\/?$/, '/') : '';
  const avJson = avIndex || readAvatars('avatars.json', false) || '{}';
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
/* 纸本（Editorial Ledger）+ 像素 AI 娘相框审美打磨 */
:root{
  --sans: var(--vscode-font-family, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', sans-serif);
  --mono: var(--vscode-editor-font-family, 'Cascadia Mono', 'JetBrains Mono', Consolas, monospace);
  --bg: var(--vscode-sideBar-background, #F1E8D5);
  --fg: var(--vscode-foreground, #3B3A36);
  --ink-2: color-mix(in srgb, var(--fg) 84%, var(--bg));
  --ink-3: color-mix(in srgb, var(--fg) 76%, var(--bg));
  --surf: color-mix(in srgb, var(--fg) 4%, transparent);
  --surf-sub: color-mix(in srgb, var(--fg) 2.5%, transparent);
  --rule: color-mix(in srgb, var(--fg) 14%, transparent);
  --rule-faint: color-mix(in srgb, var(--fg) 8%, transparent);
  --rule-strong: color-mix(in srgb, var(--fg) 28%, transparent);
  --dot-sep: color-mix(in srgb, var(--fg) 46%, var(--bg));
  /* 头像相框透明度（浅色基准） */
  --av-bg-a: 12%;
  --av-bg-done-a: 8.5%;
  --av-bd-a: 28%;
  --av-bd-done-a: 20%;
  --av-run-a: 60%;
  --av-st-a: 14%;
  /* 厂商代表色（浅色基准：图形混黑 8%，正文数字混黑加强以确保 >= 4.5:1 对比度） */
  --gem: color-mix(in srgb, #7B6FD6 92%, #000);
  --gem-ink: color-mix(in srgb, #7B6FD6 82%, #000);
  --gem-rail: linear-gradient(90deg, color-mix(in srgb, #4796E3 92%, #000), color-mix(in srgb, #7B6FD6 92%, #000));
  --gem-mark: linear-gradient(135deg, #3D88D6, #8369BC 55%, #BC5A68);
  --gpt: color-mix(in srgb, #10A37F 92%, #000);
  --gpt-ink: color-mix(in srgb, #10A37F 70%, #000);
  --claude: color-mix(in srgb, #D97757 92%, #000);
  --claude-ink: color-mix(in srgb, #D97757 72%, #000);
  /* AI 娘代表色（从头像发色 / 瞳色取样；浅色主题：主色用于条和点，ink 压深保证米黄底上可读，fill = 头发渐变） */
  --ch-hachimi: #8B78EE; --ch-hachimi-ink: #5A46C2; --ch-hachimi-fill: linear-gradient(90deg, #8B78EE, #C27BE8);
  --ch-queen: #957BEA; --ch-queen-ink: #5F45BC; --ch-queen-fill: linear-gradient(90deg, #957BEA, #C8A03E);
  --ch-gpt: #5DBB8C; --ch-gpt-ink: #2E8659; --ch-gpt-fill: linear-gradient(90deg, #5DBB8C, #9BD9B0);
  --ch-claude: #E8761A; --ch-claude-ink: #A9520B; --ch-claude-fill: linear-gradient(90deg, #E8761A, #EFA421);
  /* 状态辅色（已交不用绿，靠弱墨 ✓ 表达） */
  --bad: color-mix(in srgb, #C4573F 92%, #000);
  --warn: color-mix(in srgb, #C9892B 90%, #000);
  --honey: color-mix(in srgb, #D99A2B 92%, #000);
  /* 蜂群内部 agy 原色 */
  --sw-live: #4E7F3E;
  --sw-stale: #9E821E;
  --sw-pill: color-mix(in srgb, var(--fg) 7%, transparent);
  --v: var(--ch-hachimi);
  --v-ink: var(--ch-hachimi-ink);
  --v-rail: var(--gem-rail);
}
body.vscode-dark, body.vscode-high-contrast{
  --bg: var(--vscode-sideBar-background, #1E1E1E);
  --fg: var(--vscode-foreground, #CCCCCC);
  --ink-2: color-mix(in srgb, var(--fg) 80%, var(--bg));
  --ink-3: color-mix(in srgb, var(--fg) 65%, var(--bg));
  --surf: color-mix(in srgb, var(--fg) 5%, transparent);
  --surf-sub: color-mix(in srgb, var(--fg) 2.5%, transparent);
  --rule: color-mix(in srgb, var(--fg) 14%, transparent);
  --rule-faint: color-mix(in srgb, var(--fg) 8%, transparent);
  --rule-strong: color-mix(in srgb, var(--fg) 26%, transparent);
  --dot-sep: color-mix(in srgb, var(--fg) 42%, var(--bg));
  --av-bg-a: 18%;
  --av-bg-done-a: 12.5%;
  --av-bd-a: 28%;
  --av-bd-done-a: 20%;
  --av-run-a: 60%;
  --av-st-a: 18%;
  /* 深色：各厂商色往白混 12% 提亮不发灰 */
  --gem: color-mix(in srgb, #7B6FD6 88%, #FFF);
  --gem-ink: color-mix(in srgb, #7B6FD6 82%, #FFF);
  --gem-rail: linear-gradient(90deg, color-mix(in srgb, #4796E3 88%, #FFF), color-mix(in srgb, #7B6FD6 88%, #FFF));
  --gem-mark: linear-gradient(135deg, #5FA4E7, #9F89CF 55%, #D17A85);
  --gpt: color-mix(in srgb, #10A37F 88%, #FFF);
  --gpt-ink: color-mix(in srgb, #10A37F 84%, #FFF);
  --claude: color-mix(in srgb, #D97757 88%, #FFF);
  --claude-ink: color-mix(in srgb, #D97757 84%, #FFF);
  /* 深色主题：整体提亮，ink 再亮一档保证深底上可读 */
  --ch-hachimi: #A597FF; --ch-hachimi-ink: #BCB0FF; --ch-hachimi-fill: linear-gradient(90deg, #A597FF, #D69CF5);
  --ch-queen: #AC97F7; --ch-queen-ink: #C2B2FF; --ch-queen-fill: linear-gradient(90deg, #AC97F7, #E3C063);
  --ch-gpt: #86D9AE; --ch-gpt-ink: #A6E6C4; --ch-gpt-fill: linear-gradient(90deg, #86D9AE, #BDEFCF);
  --ch-claude: #F59B4C; --ch-claude-ink: #F8B070; --ch-claude-fill: linear-gradient(90deg, #F59B4C, #F7C04A);
  --bad: color-mix(in srgb, #C4573F 88%, #FFF);
  --warn: color-mix(in srgb, #C9892B 88%, #FFF);
  --honey: color-mix(in srgb, #D99A2B 88%, #FFF);
  --sw-live: #7AAE66;
  --sw-stale: #CAB43E;
  --sw-pill: color-mix(in srgb, var(--fg) 9%, transparent);
}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;padding:8px 8px 16px;font-family:var(--sans);font-size:11.5px;font-weight:400;line-height:1.45;color:var(--fg);background:var(--bg);font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
b,strong{font-weight:600}
.num{font-family:var(--mono);font-variant-numeric:tabular-nums}
.nw{white-space:nowrap}
/* 顶栏账册表头 + 开机说明 + 页签 */
.top{display:flex;align-items:center;padding-bottom:6px;border-bottom:1px solid var(--rule);font-size:11.5px;white-space:nowrap}
.stat-item{display:inline-flex;align-items:center;gap:5px;padding-right:9px;margin-right:9px;border-right:1px solid var(--rule);color:var(--ink-2);line-height:15px}
.stat-item:last-of-type{border-right:none;margin-right:0;padding-right:0}
.stat-item b{font-family:var(--mono);font-size:12.5px;font-weight:600;color:var(--fg)}
.stat-chk{color:var(--ink-3);font-weight:600;font-size:11.5px;line-height:1}
.upd{margin-left:auto;color:var(--ink-3);font-family:var(--sans);font-size:11px;display:inline-flex;align-items:center;gap:3px}
.icon-btn{background:none;border:none;color:var(--ink-2);cursor:pointer;padding:0 2px;font-size:11.5px;line-height:1;display:inline-flex;align-items:center}
.icon-btn:hover{color:var(--fg)}
.boot{margin:4px 0 5px;font-size:11px;color:var(--ink-3);line-height:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tabs{display:flex;gap:14px;border-bottom:1px solid var(--rule);margin-bottom:6px}
.tab{position:relative;padding:2px 0 5px;font:inherit;font-size:11.5px;font-weight:400;color:var(--ink-2);cursor:pointer;background:none;border:none;display:inline-flex;align-items:baseline;gap:3px}
.tab .cnt{font-family:var(--mono);font-size:11px;color:var(--ink-3)}
.tab:hover{color:var(--fg)}
.tab.on{font-weight:600;color:var(--fg)}
.tab.on .cnt{color:var(--ink-2)}
.tab.on::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:1.5px;background:var(--fg)}
/* 状态点与形状记号（仅运行中状态点呼吸） */
.dot{width:6px;height:6px;border-radius:50%;flex:none;display:inline-block;background:var(--ink-3)}
.dot.run{background:var(--v);animation:dotPulse 2s ease-in-out infinite}
.dot.run-ink{background:var(--fg);animation:dotPulse 2s ease-in-out infinite}
.dot.bad{background:var(--bad)}
.dot.warn{background:transparent;border:1.5px solid var(--warn)}
.dot.retried{background:transparent;border:1.2px solid var(--ink-3)}
@keyframes dotPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.42;transform:scale(.84)}}
/* 厂商小记号：保留旧样式类，正文标签收敛为中性墨色 */
.vm{display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:1}
.vm-gem{font-size:11.5px;background:var(--ch-hachimi-fill);-webkit-background-clip:text;background-clip:text;color:transparent}
.vm-gpt{width:7px;height:7px;border-radius:2px;background:var(--ch-gpt)}
.vm-claude{font-size:11.5px;color:var(--ch-claude)}
.v-lbl{display:inline-flex;align-items:center;gap:3px;flex:none;font-size:11px;font-weight:600;color:var(--ink-2)}
.v-gem{--v:var(--gem);--v-ink:var(--gem-ink);--v-rail:var(--gem-rail)}
.v-gpt{--v:var(--gpt);--v-ink:var(--gpt-ink);--v-rail:var(--gpt)}
.v-claude{--v:var(--claude);--v-ink:var(--claude-ink);--v-rail:var(--claude)}
/* 卡片强调色改跟 AI 娘本人走（覆盖上面的厂商色）：左边条 / 百分比 / 进度条都用她的代表色，进度填充用她的头发渐变 */
.ch-hachimi{--v:var(--ch-hachimi);--v-ink:var(--ch-hachimi-ink);--v-fill:var(--ch-hachimi-fill)}
.ch-queen{--v:var(--ch-queen);--v-ink:var(--ch-queen-ink);--v-fill:var(--ch-queen-fill)}
.ch-gpt{--v:var(--ch-gpt);--v-ink:var(--ch-gpt-ink);--v-fill:var(--ch-gpt-fill)}
.ch-claude{--v:var(--ch-claude);--v-ink:var(--ch-claude-ink);--v-fill:var(--ch-claude-fill)}
/* 并行批次 */
.grp{background:var(--surf-sub);border:1px solid var(--rule);border-radius:4px;padding:6px 7px 7px;margin:3px 0}
.grp.all-in[data-folded="1"]{padding:5px 8px}
.grp-fold{display:none;align-items:center;flex-wrap:wrap;gap:3px 6px;min-height:44px;line-height:18px;font-size:11.5px;white-space:nowrap;cursor:pointer}
.grp.all-in[data-folded="1"] .grp-fold{display:flex}
.grp.all-in[data-folded="1"] .grp-open{display:none}
.grp-fold .gf-chk{color:var(--ink-3);font-weight:600;flex:none}
.grp-fold .gf-t{font-weight:600;color:var(--fg)}
.grp-fold .gf-bad{color:var(--bad);font-size:11px;font-weight:600}
.grp-fold .gf-dur{font-family:var(--sans);font-size:11px;color:var(--ink-2)}
.grp-fold .gf-r{margin-left:auto;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;font-size:11px;color:var(--ink-3)}
.grp-fold .gf-r > span:last-child{flex:none}
.grp-fold .gf-k{font-family:var(--sans);min-width:0;overflow:hidden;text-overflow:ellipsis}
.gh{display:flex;align-items:center;gap:6px;font-size:11px;line-height:16px;white-space:nowrap;min-width:0}
.gh.tog{cursor:pointer}
.gh b{font-size:11.5px;font-weight:600;color:var(--fg)}
.grp:not(.all-in) .gh > b{display:inline-flex;align-items:center;gap:6px}
.grp:not(.all-in) .gh > b::before{content:"";width:6px;height:6px;flex:none;background:var(--ch-hachimi);display:inline-block}
.gh .gk{font-family:var(--sans);font-size:11px;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;min-width:0}
.gh .gc{font-family:var(--sans);color:var(--ink-2);flex:none}
.gh .r{margin-left:auto;font-family:var(--sans);color:var(--ink-2);flex:none}
.gh .r b{font-family:var(--mono);font-size:11px;font-weight:600;color:var(--fg)}
.gh .bad,.gr .bad{color:var(--bad);font-weight:600}
.gt{display:flex;gap:2px;height:2px;margin:5px 0 4px}
.gt .gs{flex:1;background:var(--rule);overflow:hidden}
.gt .gs .fill{display:block;height:100%;background:var(--ink-3);transition:width .9s cubic-bezier(.2,.7,.2,1)}
.gt .gs.run .fill{background:var(--v-fill, var(--v))}
.gt .gs.queued .fill{background:var(--ink-3);opacity:.65}
.gt .gs.ok .fill{background:var(--ink-3);opacity:.65}
.gt .gs.bad .fill{background:var(--bad)}
.gm{border-top:1px solid var(--rule-faint);padding-top:2px;display:flex;flex-direction:column}
.gr{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,.72fr) 44px 86px;gap:6px;align-items:center;height:17px;line-height:17px;font-size:11px}
.gr.is-all{grid-template-columns:minmax(0,1.55fr) 68px 36px 52px}
.gr .nm{display:flex;align-items:center;gap:5px;min-width:0;font-family:var(--mono);font-size:11px;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.gr .nm:hover{text-decoration:underline}
.gr.ok .nm{color:var(--ink-2)}
.gr.lag .nm{color:var(--warn)}
.gr .nm em{font-style:normal;font-family:var(--sans);font-size:11px;color:var(--ink-3)}
.gr .sg{color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gr.ok .sg{font-family:var(--mono);color:var(--ink-3)}
.gr .mt{height:2px;background:var(--rule);overflow:hidden}
.gr .mt .fill{display:block;height:100%;background:var(--v-fill, var(--v));transition:width .9s cubic-bezier(.2,.7,.2,1)}
.gr.ok .mt .fill{background:var(--ink-3);opacity:.65}
.gr.bad .mt .fill{background:var(--bad)}
.gr .pc{font-family:var(--mono);text-align:right;color:var(--ink-2);white-space:nowrap}
.gr .pc b{font-weight:600;color:var(--fg)}
.gr .pc .ok-t{color:var(--ink-3)}
/* 纸本任务卡框架（统一纸色底、去掉渐变与模型光；厂商色只留 3px 左边条和百分比） */
.card{position:relative;margin:0;background:transparent;border-bottom:1px solid var(--rule);overflow:hidden}
.card:not(.brief){padding:6px 8px 8px;margin:2px 0;background:transparent;border-top:1px solid var(--rule-strong);border-bottom:1px solid var(--rule-strong)}
.card.s-running:not(.is-hive){border-left:3px solid var(--v)}
.card.s-running.brief:not(.is-hive){padding:5px 8px 7px 9px}
.card.s-running:not(.brief):not(.is-hive){padding:6px 8px 8px 9px}
/* 单派 = 3px 实线左缘；蜂群 = 3px 厂商色分段左缘（4 实 2 空，像蜂房分格） */
.card.s-running.is-hive::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:repeating-linear-gradient(180deg,var(--v) 0 4px,transparent 4px 6px)}
.card.s-running.is-hive:not(.brief){padding:6px 8px 8px 9px}
.card.s-running.is-hive.brief{padding:5px 8px 6px 9px}
.card.s-running.is-hive.brief .bc-r1{height:16px;line-height:16px}
.card.s-running.is-hive.brief .hive-cells{padding-bottom:0}
.card.is-one.brief{padding:3px 8px}
.card.s-running.is-stuck{border:1px solid color-mix(in srgb, var(--bad) 58%, transparent)}
body.vscode-dark .card.s-running.is-stuck{border-color:color-mix(in srgb, var(--bad) 50%, transparent)}
.card.s-running.is-stuck:not(.is-hive){border-left:3px solid var(--bad)}
.card.s-retried.brief{opacity:.72}
.card.brief .exp-only{display:none}
.card:not(.brief) .brief-only{display:none}
/* 已结束单行卡 */
.one-row{display:flex;align-items:center;gap:6px;height:44px;line-height:44px;font-size:11.5px;white-space:nowrap;cursor:pointer}
.st-sym{width:11px;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:11.5px;font-weight:600;color:var(--ink-3)}
.card:not(.brief) .bc-r1 .st-sym{width:6px}
.vm-slot{width:42px;height:42px;flex:none;display:inline-flex;align-items:center;justify-content:center}
.mini-hex{width:12px;height:13px;display:block;flex:none}
.lc-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--fg);font-weight:400}
.s-retried .lc-title{text-decoration:line-through;text-decoration-color:var(--ink-3);color:var(--ink-2)}
.lc-sub{font-family:var(--sans);font-size:11px;color:var(--ink-2);flex:none}
.lc-warn{font-size:11px;color:var(--warn);flex:none}
.lc-ret{font-size:11px;color:var(--ink-3);flex:none}
.lc-err{max-width:96px;overflow:hidden;text-overflow:ellipsis;font-size:11px;color:var(--bad);padding-left:5px;border-left:1px solid var(--rule);flex:none}
/* 审美复审：历史单行卡一行里红点 + 红相框 + 红竖线 + 红字四处红，失败多了满屏粉；单行卡相框回中性，只留红点和红字 */
.one-row .av-plate.st-error{background:color-mix(in srgb, var(--fg) 6%, var(--bg));border-color:var(--rule)}
.lc-num{display:inline-flex;align-items:center;gap:4px;font-family:var(--mono);font-size:11px;color:var(--ink-3);flex:none}
.lc-dur{min-width:52px;text-align:right;color:var(--ink-3)}
.lc-sep{color:var(--dot-sep)}
.lc-at{min-width:38px;text-align:right;color:var(--ink-2)}
/* boost（agy /boost 编排器）：1px 实线直角像素感小标签 + 展开态子代理小表 */
.bst{flex:none;display:inline-block;font-size:11px;font-weight:600;letter-spacing:.03em;line-height:14px;padding:0 4px;border:1px solid var(--rule-strong);border-radius:0;color:var(--ink-2)}
.one-row .bst{margin-left:2px}
.bst.md-goal{border-color:color-mix(in srgb, var(--ok, #3f8f5a) 70%, transparent);color:var(--ok, #3f8f5a)}
.bst.md-wf{border-color:color-mix(in srgb, var(--warn) 70%, transparent);color:var(--warn)}
.lc-sub.md-st{margin-left:4px}.lc-sub.md-st.ok{color:var(--ok, #3f8f5a)}.lc-sub.md-st.warn{color:var(--warn)}
.bst-list{margin:6px 0 2px;padding-top:4px;border-top:1px solid var(--rule-faint)}
.bst-hd{display:flex;align-items:center;gap:6px;min-height:44px;font-size:11px;color:var(--ink-3);margin-bottom:4px}
.bst-row{display:flex;align-items:center;gap:8px;min-height:44px;padding:2px 0;font-size:11px;white-space:nowrap}
.bst-row .bdot{width:6px;height:6px;border-radius:50%;flex:none;border:1px solid var(--ink-3);box-sizing:border-box}
.bst-row .bdot.working{background:var(--fg);border-color:var(--fg)}
.bst-row .bdot.done{background:var(--ink-3)}
.bst-row .bn{font-family:var(--mono);color:var(--fg);flex:none}
.bst-row .br,.bst-row .bs{color:var(--ink-3);flex:none}
.bst-row .bs{font-family:var(--sans)}
.bst-row .bd{color:var(--ink-2);overflow:hidden;text-overflow:ellipsis;min-width:0}
/* 运行中简要卡两行与共用标题行 */
.bc-r1{display:flex;align-items:center;gap:6px;height:16px;line-height:16px;cursor:pointer}
.bc-title{flex:1;min-width:0;font-size:12.5px;font-weight:600;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bc-pct{flex:none;font-family:var(--mono);font-size:15px;font-weight:600;line-height:1;min-width:38px;text-align:right;color:var(--v-ink)}
.is-stuck .bc-pct{color:var(--bad)}
.is-hive .bc-pct{color:var(--v-ink)}
.bc-pct small{font-size:11px;font-weight:400;color:var(--ink-3);margin-left:1px}
.bc-r2{display:flex;align-items:center;gap:3px;height:16px;line-height:16px;margin-top:4px;padding-left:12px;font-size:11px;color:var(--ink-3);white-space:nowrap;overflow:hidden}
.bc-r2 .sep,.exp-meta .sep,.exp-stat .sep{color:var(--dot-sep);flex:none}
.bc-r2 .m2{color:var(--ink-2);overflow:hidden;text-overflow:ellipsis;min-width:0}
.bc-r2 .tm{font-family:var(--sans);color:var(--ink-2);flex:none}
.spd-tag{font-family:var(--sans);font-size:11px;font-weight:600;color:var(--warn);flex:none}
.spd-tag.standard{font-weight:400;color:var(--ink-3)}
.bc-r2 .act-right{margin-left:auto;padding-left:4px;font-family:var(--sans);flex:none;color:var(--ink-3)}
.bc-r2 .act-right.think{color:var(--fg);font-weight:600}
.bc-r2 .act-right.bad{color:var(--bad);font-weight:600}
/* 贴底 2px 分段进度轨（在跑段用厂商色，已完成/排队用 --ink-3 灰） */
.p-edge{position:absolute;left:0;right:0;bottom:0;height:2px;display:flex;gap:2px;background:transparent}
.p-edge .ps{height:100%;background:var(--rule-faint);overflow:hidden}
.p-edge .ps .fill{display:block;height:100%;background:var(--v-fill, var(--v));transition:width .9s cubic-bezier(.2,.7,.2,1)}
.p-edge .ps.past .fill{background:var(--v);opacity:.38}   /* 复审：走完的段用厂商色淡一档，和展开态 .seg-bar 一致 */
.is-queued .p-edge .ps .fill{background:var(--ink-3);opacity:.65}
.is-stuck .p-edge .ps .fill{background:var(--bad);opacity:.85}
/* 展开态：元信息、摘要行、阶段进度、思考中、思路、时间轴、动作表、目标文件、命令、按钮 */
.exp-st{flex:none;font-size:11px;font-weight:600;color:var(--ink-2)}
.s-error .exp-st{color:var(--bad)}.s-warn .exp-st{color:var(--warn)}
.exp-meta{display:flex;align-items:center;flex-wrap:wrap;gap:2px 4px;margin:3px 0 0 12px;font-size:11px;line-height:16px;color:var(--ink-2)}
.is-hive .exp-meta,.is-hive .exp-submeta{margin-left:0}
.exp-meta .sep{color:var(--rule-strong)}
.exp-submeta{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:2px 0 0 12px;font-size:11px;line-height:15px;color:var(--ink-3)}
.exp-submeta .job-id{font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.exp-submeta .job-id.is-text{font-family:var(--sans)}
.exp-submeta .fold-btn{flex:none;cursor:pointer;color:var(--ink-3)}
.exp-submeta .fold-btn:hover{color:var(--fg)}
.exp-stat{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;margin:5px 0 0;padding:3px 0;border-top:1px solid var(--rule-faint);border-bottom:1px solid var(--rule-faint);font-size:11px;color:var(--ink-2)}
.exp-stat .st-live{color:var(--fg);font-weight:600}
.exp-stat .st-bad{color:var(--bad);font-weight:600}
.exp-stat .st-warn{color:var(--warn);font-weight:600}
.exp-stat .st-dim{color:var(--ink-3)}
.exp-segs{margin:6px 0 0}
.seg-bar{display:flex;gap:2px;height:3px}
.seg-bar .sg{background:var(--rule);overflow:hidden}
.seg-bar .sg .fill{display:block;height:100%;background:var(--ink-3);opacity:.6;transition:width .9s cubic-bezier(.2,.7,.2,1)}
.card.s-running .seg-bar .sg.cur .fill{background:var(--v-fill, var(--v));opacity:1}
/* 审美复审：在跑卡已走完的段用厂商色淡一档（原来灰色贴在灰轨上几乎看不见，彩色段像从中间凭空开始） */
.card.s-running:not(.is-queued):not(.is-stuck) .seg-bar .sg:not(.cur) .fill{background:var(--v);opacity:.38}
.card.s-running.is-queued .seg-bar .sg.cur .fill{background:var(--ink-3);opacity:.7}
.card.s-running.is-stuck .seg-bar .sg.cur .fill{background:var(--bad);opacity:1}
.seg-labs{display:flex;align-items:center;flex-wrap:wrap;gap:3px;margin-top:3px;font-size:11px;color:var(--ink-3)}
.seg-labs .past{color:var(--ink-2)}
.seg-labs .cur{color:var(--fg);font-weight:600}
.is-stuck .seg-labs .cur{color:var(--bad)}
.seg-labs .arr{color:var(--dot-sep)}
.seg-why{margin-top:2px;font-size:11px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.forecast-meta{margin:3px 0 5px;padding:0 9px;white-space:normal}

.old-prog{margin:6px 0 0}
.old-prog .track{height:2px;background:var(--rule);overflow:hidden}
.old-prog .fill{height:100%;background:var(--ink-3);opacity:.65;transition:width .9s cubic-bezier(.2,.7,.2,1)}
.card.s-running .old-prog .fill{background:var(--v-fill, var(--v));opacity:1}
.card.s-running.is-queued .old-prog .fill{background:var(--ink-3);opacity:.65}
.card.s-running.is-stuck .old-prog .fill{background:var(--bad);opacity:1}
.nowline{margin:6px 0 0;font-size:11px;display:flex;gap:6px;align-items:center;min-width:0;color:var(--ink-2)}
.nowline .lbl{flex:none;font-size:11px;font-weight:600;padding:0 5px;line-height:16px;border:1px solid var(--rule-strong);border-radius:0;color:var(--fg)}
.nowline .tx{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.intent{margin:6px 0 0;padding:2px 0 2px 8px;border-left:2px solid var(--rule-strong);font-size:11px;color:var(--ink-2);line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.intent b{font-weight:600;color:var(--fg);margin-right:4px}
.sub-hd{display:flex;align-items:center;gap:6px;margin:8px 0 3px;font-size:11px;color:var(--ink-3)}
.sub-hd b{font-family:var(--mono);font-weight:600;color:var(--ink-2)}
.sub-hd::after{content:"";flex:1;height:1px;background:var(--rule)}
.k-r{--k:var(--ink-3)}.k-e{--k:var(--fg)}.k-w{--k:var(--fg)}.k-s{--k:var(--ink-2)}.k-k{--k:var(--fg)}.k-o{--k:var(--ink-3)}.k-x{--k:var(--warn)}
.tl{margin:7px 0 0;padding-top:4px;border-top:1px solid var(--rule-faint)}
.tl svg{display:block;width:100%;height:30px;overflow:visible}
.tl .ax{display:flex;justify-content:space-between;font-family:var(--sans);font-size:11px;color:var(--ink-3);margin-top:2px}
.tl .ax .ed-mk{color:var(--fg);font-weight:600}
.tl .lg{display:flex;gap:10px;font-size:11px;color:var(--ink-3);margin-top:2px;flex-wrap:wrap}
.tl .lg i{display:inline-block;width:6px;height:6px;background:var(--k);margin-right:3px;vertical-align:0}
.feed{margin:4px 0 0;border-top:1px solid var(--rule-faint)}
.feed-row{display:grid;grid-template-columns:54px 16px minmax(0,1fr) auto;gap:6px;align-items:center;height:18px;line-height:18px;border-bottom:1px solid var(--rule-faint);font-size:11px}
.feed-row.old{opacity:.72}
.feed-row .t{font-family:var(--mono);color:var(--ink-3)}
.feed-row .b{width:16px;height:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;border:1px solid var(--rule);color:var(--ink-2)}
.feed-row .b.k-e,.feed-row .b.k-w{border-color:var(--rule-strong);color:var(--fg)}
.feed-row .b.k-x{border-color:color-mix(in srgb, var(--warn) 65%, transparent);background:color-mix(in srgb, var(--warn) 12%, transparent);color:var(--warn)}
.feed-row .f{font-family:var(--mono);color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.feed-row .f:hover{text-decoration:underline}
.feed-row .n{font-family:var(--mono);color:var(--ink-3);white-space:nowrap;text-align:right}
.files{margin:4px 0 0;display:flex;flex-wrap:wrap;gap:4px 6px}
.fchip{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border:1px dashed var(--rule-strong);font-family:var(--mono);font-size:11px;line-height:16px;color:var(--ink-3);cursor:pointer;max-width:100%}
.fchip.ed{border-style:solid;border-color:var(--rule-strong);color:var(--fg)}
.fchip .ck{font-family:var(--sans);font-weight:600;color:var(--fg)}
.fchip .x{color:var(--ink-3);font-family:var(--mono)}
.fchip.hot{border-color:var(--fg)}
.err{margin:6px 0 0;padding:5px 8px;border-left:2px solid var(--bad);background:color-mix(in srgb, var(--bad) 7%, transparent);font-size:11px;line-height:1.45;color:var(--fg);word-break:break-word}
.s-warn .err{border-left-color:var(--warn);background:color-mix(in srgb, var(--warn) 7%, transparent)}
.s-retried .err{border-left-color:var(--rule-strong);background:var(--surf-sub);color:var(--ink-3)}
.log{margin:6px 0 0;font-family:var(--mono);font-size:11px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.log span{color:var(--ink-2);margin-right:6px}
details.cmd-fold{margin:6px 0 0;font-size:11px;color:var(--ink-3)}
.is-hive details.cmd-fold,.is-hive .actions{margin-left:0}
details.cmd-fold summary{cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:4px;user-select:none}
details.cmd-fold summary::-webkit-details-marker{display:none}
details.cmd-fold summary::before{content:"▸";font-size:11px;transition:transform .15s}
details.cmd-fold[open] summary::before{transform:rotate(90deg)}
details.cmd-fold pre{margin:4px 0 0;padding:5px 7px;border:1px solid var(--rule);background:var(--surf-sub);font-family:var(--mono);font-size:11px;white-space:pre-wrap;word-break:break-all;line-height:1.4;color:var(--ink-2)}
.actions{display:flex;gap:6px;margin:7px 0 0;flex-wrap:wrap}
.btn{font:inherit;font-size:11.5px;font-weight:400;padding:2px 9px;line-height:18px;border-radius:2px;cursor:pointer;border:1px solid var(--rule-strong);background:transparent;color:var(--ink-2)}
.btn:hover{color:var(--fg);background:var(--surf)}
.btn.primary{font-weight:600;color:var(--fg);border-color:color-mix(in srgb, var(--fg) 56%, transparent);background:color-mix(in srgb, var(--fg) 5.5%, transparent)}
.btn.primary:hover{background:color-mix(in srgb, var(--fg) 10%, transparent)}
.card.flash{animation:flash 1.2s ease-out}
@keyframes flash{from{outline:1.5px solid var(--fg);outline-offset:-1px}to{outline:1.5px solid transparent;outline-offset:-1px}}
.empty{color:var(--ink-3);text-align:center;padding:24px 6px;line-height:1.7;font-size:11.5px}
/* 空状态引导卡 */
.onb{margin:10px 2px;padding:12px 12px 10px;border:1px solid var(--rule);border-radius:4px;background:color-mix(in srgb, var(--fg) 3%, var(--bg))}
.onb-hd{display:flex;align-items:center;gap:12px;margin-bottom:10px}
.onb-ttl{display:flex;flex-direction:column;gap:2px;min-width:0}
.onb-ttl b{font-size:13px;font-weight:600;color:var(--fg)}
.onb-ttl span{font-size:11px;color:var(--ink-2)}
.onb-steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.onb-steps li{display:flex;gap:9px;align-items:flex-start}
.onb-steps li > div{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.onb-steps b{font-size:11.5px;font-weight:600;color:var(--fg)}
.onb-n{flex:none;width:18px;height:18px;border-radius:2px;display:inline-flex;align-items:center;justify-content:center;font-family:var(--mono);font-size:11px;font-weight:600;color:var(--bg);background:#7A6CF0}
.onb-sub{font-size:11px;color:var(--ink-2);line-height:1.5}
.onb-sub code,.onb-cmd code{font-family:var(--mono);font-size:10.5px;background:var(--vscode-textCodeBlock-background, color-mix(in srgb, var(--fg) 7%, var(--bg)));padding:1px 4px;border-radius:2px;word-break:break-all}
.onb-cmd{display:flex;align-items:center;gap:6px;min-width:0}
.onb-cmd code{flex:1;min-width:0;padding:3px 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.onb-who{flex:none;width:62px;font-size:10.5px;color:var(--ink-3)}
.onb-btn,.onb-copy{flex:none;align-self:flex-start;font:inherit;font-size:11px;padding:2px 9px;border-radius:2px;cursor:pointer;color:var(--vscode-button-foreground, #fff);background:var(--vscode-button-background, #706449);border:0}
.onb-copy{align-self:center;padding:2px 7px;color:var(--fg);background:transparent;border:1px solid var(--rule)}
.onb-btn:hover{background:var(--vscode-button-hoverBackground, #5F553F)}
.onb-copy:hover{background:color-mix(in srgb, var(--fg) 8%, var(--bg))}
.onb-ft{margin-top:10px;padding-top:8px;border-top:1px dashed var(--rule);font-size:10.5px;color:var(--ink-3)}
.boot{text-align:right}
.boot-t{cursor:help}
.note{color:var(--warn);font-size:11.5px;margin-bottom:6px}
/* 蜂群卡 */
.sw-tag{display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;color:var(--ink-2);flex:none}
.sw-tag svg{width:10px;height:11px;flex:none;display:block;color:var(--ink-2)}
.live-dot{position:relative;display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--sw-live);flex:none}
.live-dot::after{content:"";position:absolute;inset:0;border-radius:50%;background:var(--sw-live);opacity:.5;animation:swPing 2.4s cubic-bezier(.22,1,.36,1) infinite}
@keyframes swPing{0%{transform:scale(1);opacity:.5}70%,100%{transform:scale(2.6);opacity:0}}
.live-dot.stale{background:var(--sw-stale)}.live-dot.stale::after{animation:none}
.sw-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:transparent;box-shadow:inset 0 0 0 1.4px var(--ink-3)}
.sw-dot.working{background:var(--sw-live);box-shadow:none}
.sw-dot.done{background:var(--sw-live);box-shadow:none;opacity:.75}
.sw-dot.queen{background:transparent;box-shadow:inset 0 0 0 1.4px var(--honey)}
.sw-dot.killed{background:var(--ink-3);box-shadow:none;opacity:.65}
.sw-live-bar{display:flex;align-items:center;gap:6px;margin:5px 0 0;padding-bottom:4px;border-bottom:1px solid var(--rule-faint);font-size:11px;line-height:16px;color:var(--ink-2);white-space:nowrap}
.sw-live-bar .live-lbl{display:inline-flex;align-items:center;padding:0 5px;line-height:15px;font-size:11px;font-weight:600;letter-spacing:.03em;border:1px solid color-mix(in srgb, var(--sw-live) 65%, transparent);border-radius:0;color:var(--sw-live)}
.sw-live-bar.stale .live-lbl{border-color:color-mix(in srgb, var(--sw-stale) 65%, transparent);color:var(--sw-stale)}
.sw-live-bar b{font-weight:600;color:var(--fg)}
.sw-live-bar .sw-last{margin-left:auto;font-family:var(--sans);color:var(--ink-3)}
.sw-live-bar .fold-btn{cursor:pointer;color:var(--ink-3)}.sw-live-bar .fold-btn:hover{color:var(--fg)}
.hive{margin-top:2px}
.card:not(.brief) .hive{margin-top:5px}
.hive-strip{display:flex;align-items:center;flex-wrap:wrap;gap:3px 6px;min-height:44px}
.hive-cells{display:inline-flex;align-items:center;padding-bottom:0;flex:none}
.sw-queen-meta{display:flex;flex-wrap:wrap;align-items:center;gap:3px 8px;margin:2px 0 4px;font-size:11px}
.sw-queen-label{display:inline-flex;align-items:center;gap:3px;color:var(--ink-2)}
.sw-queen-label.is-claude{color:var(--ch-claude-ink)}
.sw-queen-handoff{color:var(--warn)}
.agy-usage:empty{display:none}
.agy-usage{display:grid;gap:2px;margin:3px 0 7px;font-size:11px;color:var(--ink-2)}
.agy-usage-row{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px}
.agy-usage-row.is-low{color:var(--warn)}
.agy-quota-value{white-space:nowrap}
.agy-quota-track{display:inline-block;width:19px;height:3px;margin-left:3px;background:var(--rule-strong);vertical-align:middle}
.agy-quota-track>i{display:block;height:100%;background:currentColor}
.agy-usage-row time{color:var(--ink-3);white-space:nowrap}
.hx{width:14px;height:15px;flex:none;margin-right:-1px;overflow:visible}
.hive-cells .hx:nth-child(even){transform:translateY(2.5px)}
.hx.r-queen{width:15px;height:16px;margin-right:2px}
.hx.r-aux{width:11px;height:12px;margin-left:3px;margin-right:0;transform:translateY(2px)}
.hive-cells .hx.r-aux:nth-child(even){transform:translateY(4px)}
.hx .hb{fill:transparent}
.hx .hf{transition:y .9s cubic-bezier(.2,.7,.2,1),height .9s cubic-bezier(.2,.7,.2,1)}
.hx .ho{fill:none;stroke:color-mix(in srgb, var(--fg) 34%, transparent);stroke-width:1.4;stroke-linejoin:round}
.hx .crown{fill:var(--honey);display:none}
.hx .ck{fill:none;stroke:var(--bg);stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;display:none}
.hx .cut{fill:none;stroke:var(--ink-2);stroke-width:1.8;stroke-linecap:round;display:none}
.hx.st-working .hb{fill:color-mix(in srgb, var(--sw-live) 10%, transparent)}
.hx.st-working .hf{fill:var(--sw-live);opacity:.86}
.hx.st-working .ho{stroke:var(--sw-live);stroke-width:1.7;animation:hxpulse 2s ease-in-out infinite}
@keyframes hxpulse{0%,100%{stroke-opacity:1}50%{stroke-opacity:.42}}
.hx.st-waiting .hb,.hx.st-waiting .hf{fill:transparent}
.hx.st-waiting .ho{stroke:color-mix(in srgb, var(--fg) 36%, transparent);stroke-width:1.4}
.hx.st-done .hf{fill:var(--sw-live);opacity:.92}
.hx.st-done .ho{stroke:var(--sw-live);stroke-width:1.5}
.hx.st-done .ck{display:block}
.hx.st-killed .hb{fill:color-mix(in srgb, var(--fg) 8%, transparent)}
.hx.st-killed .hf{fill:var(--ink-3);opacity:.22}
.hx.st-killed .ho{stroke:var(--ink-3);stroke-width:1.3}
.hx.st-killed .cut{display:block}
.hx.r-queen .hb{fill:color-mix(in srgb, var(--honey) 12%, transparent)}
.hx.r-queen .ho{stroke:color-mix(in srgb, var(--honey) 78%, var(--fg));stroke-width:1.6;animation:none}
.hx.r-queen .crown{display:block}
.hx.r-aux .hb{fill:color-mix(in srgb, var(--fg) 7%, transparent)}
.hx.r-aux .hf{fill:transparent}
.hx.r-aux .ho{stroke:var(--ink-3);stroke-width:1.3}
.hv-sum{margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-family:var(--sans);font-size:11px;line-height:15px;color:var(--ink-2);white-space:nowrap}
.hv-sum b{font-weight:600;color:var(--fg)}
.hv-forming{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--ink-2);min-width:0;overflow:hidden}
.hv-forming span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hv-goal{margin:4px 0 0;font-size:11px;line-height:1.45;color:var(--ink-2)}
.sw-sec-bar{display:flex;align-items:center;gap:6px;margin:7px 0 3px;padding-bottom:3px;border-bottom:1px solid var(--rule);font-size:11px;color:var(--ink-3)}
.sw-sec-bar b{font-family:var(--mono);font-weight:600;color:var(--ink-2)}
.sw-switch{margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--ink-3);cursor:pointer;user-select:none;background:none;border:none;padding:0;font-family:inherit}
.sw-switch:hover{color:var(--ink-2)}
.sw-track{position:relative;width:22px;height:12px;border-radius:999px;background:color-mix(in srgb, var(--fg) 16%, transparent);transition:background-color .15s ease;flex:none}
.sw-track::after{content:"";position:absolute;left:2px;top:2px;width:8px;height:8px;border-radius:50%;background:var(--bg);transition:transform .15s ease}
.sw-switch.on .sw-track{background:var(--ink-2)}
.sw-switch.on .sw-track::after{transform:translateX(10px)}
.sw-members{display:flex;flex-direction:column}
.sw-m{padding:5px 0;border-bottom:1px solid var(--rule-faint)}
.sw-m:last-child{border-bottom:none}
.sw-m.is-killed{opacity:.82}
.sw-m.is-hidden{display:none}
.sw-m-r1{display:flex;align-items:center;gap:6px;line-height:16px}
.sw-m-nm{font-family:var(--mono);font-size:11.5px;font-weight:600;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sw-m.is-killed .sw-m-nm{font-weight:400;color:var(--ink-3);text-decoration:line-through;text-decoration-color:var(--ink-3)}
.sw-m-role{font-size:11px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.sw-m-pct{margin-left:auto;font-family:var(--mono);font-size:11px;color:var(--ink-2);flex:none}
.sw-m-r2{margin:2px 0 0;font-family:var(--sans);font-size:11px;line-height:15px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sw-m-r3{margin:2px 0 0;font-size:11px;line-height:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@keyframes shimmer-text{0%{-webkit-mask-position:100% 50%;mask-position:100% 50%}68%,100%{-webkit-mask-position:0% 50%;mask-position:0% 50%}}
.shimmer-text{display:inline-block;max-width:100%;color:var(--fg);font-family:var(--sans);-webkit-mask-image:linear-gradient(90deg,rgb(0 0 0/.56) 0%,rgb(0 0 0/.56) 35%,rgb(0 0 0/.86) 43%,rgb(0 0 0/1) 50%,rgb(0 0 0/.86) 57%,rgb(0 0 0/.56) 65%,rgb(0 0 0/.56) 100%);mask-image:linear-gradient(90deg,rgb(0 0 0/.56) 0%,rgb(0 0 0/.56) 35%,rgb(0 0 0/.86) 43%,rgb(0 0 0/1) 50%,rgb(0 0 0/.86) 57%,rgb(0 0 0/.56) 65%,rgb(0 0 0/.56) 100%);-webkit-mask-size:300% 100%;mask-size:300% 100%;-webkit-mask-position:50% 50%;mask-position:50% 50%;animation:shimmer-text 1900ms linear infinite}
@media (prefers-reduced-motion: reduce){.shimmer-text{animation:none;-webkit-mask-image:none;mask-image:none}}
.sw-earlier{display:block;width:100%;text-align:center;padding:3px 6px;margin-bottom:2px;border:none;border-bottom:1px dashed var(--rule);background:transparent;color:var(--ink-3);font:inherit;font-size:11px;cursor:pointer}
.sw-earlier:hover{color:var(--fg);background:var(--surf-sub)}
.sw-earlier b{font-family:var(--mono);font-weight:600;color:var(--ink-2)}
.sw-board{display:flex;flex-direction:column}
.sw-msg{padding:5px 2px 5px 6px;border-left:2px solid transparent;border-bottom:1px solid var(--rule-faint);font-size:11.5px;line-height:1.45}
.sw-msg:last-child{border-bottom:none}
.sw-msg.is-done{border-left-color:var(--sw-live);background:color-mix(in srgb, var(--sw-live) 4.5%, transparent)}
.sw-msg.is-grouped{padding-top:2px}
.sw-msg.hi{background:color-mix(in srgb, var(--fg) 8%, transparent)}
.sw-msg-hd{display:flex;align-items:center;gap:5px;line-height:16px}
.sw-msg-author{font-size:11.5px;font-weight:600;color:var(--fg);white-space:nowrap}
.sw-msg-to{display:inline-flex;align-items:center;gap:3px;font-size:11px;color:var(--ink-3);min-width:0;overflow:hidden}
.sw-msg-right{margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-family:var(--mono);font-size:11px;color:var(--ink-3);flex:none}
.sw-done-mk{font-family:var(--sans);font-size:11px;font-weight:600;color:var(--sw-live)}
.sw-msg-bd{margin-top:2px;font-size:11px;line-height:1.5;color:var(--ink-2);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.mention,.seq-ref{display:inline-block;padding:0 4px;border-radius:4px;background:var(--sw-pill);color:var(--fg);font-size:11px;line-height:16px;white-space:nowrap}
.seq-ref{font-family:var(--mono);color:var(--ink-2);cursor:pointer}
.seq-ref:hover{color:var(--fg)}
.hex-legend{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:center;gap:5px 8px;margin-top:7px;padding-top:5px;border-top:1px dashed var(--rule);font-size:11px;color:var(--ink-3)}
.hex-legend .lg-item{display:inline-flex;align-items:center;gap:4px}
.hex-legend .hx{width:13px;height:14px;margin:0;transform:none}
.hex-legend .hx.r-aux{width:11px;height:12px;margin:0;transform:none}
.card.brief .hive-more{display:none}
/* 3.6 像素 AI 娘 PNG 头像与像素相框（>=32 进 .av-plate，半身像底边贴框底） */
.av{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:0;vertical-align:middle}
.av-img{display:block;image-rendering:pixelated;image-rendering:crisp-edges;user-select:none;pointer-events:none}
.av-placeholder{display:grid;place-items:center;width:100%;height:100%;border-radius:50%;background:var(--vscode-badge-background,#385675);color:var(--vscode-badge-foreground,#fff);font-family:system-ui;font-weight:bold;line-height:1}
.av.is-anim:not(.has-f2) .av-img{animation:avBob 900ms steps(2,end) infinite}
@keyframes avBob{0%{transform:translateY(0)}100%{transform:translateY(-2px)}}
.av-img.av-f2{position:absolute;left:0;top:0;opacity:0}
.av.is-anim.has-f2 .av-f2{animation-timing-function:steps(1,end);animation-iteration-count:infinite}
@keyframes avN2{0%{opacity:1}50%{opacity:0}100%{opacity:0}}
@keyframes avN3{0%{opacity:1}33.333%{opacity:0}100%{opacity:0}}
@keyframes avN4{0%{opacity:1}25%{opacity:0}100%{opacity:0}}
.av.is-dim{opacity:.55}
.av.is-killed{opacity:.58}
@media (prefers-reduced-motion: reduce){.av.is-anim .av-img{animation:none!important;transform:none!important}.av .av-f2{display:none}}
/* 像素相框 .av-plate：方形、圆角 4px（<=38 用 3px），尺寸 = 头像 + 4px，不加发光/阴影/渐变动画 */
.av-plate{--av-c:var(--ink-3);position:relative;display:inline-flex;align-items:flex-end;justify-content:center;flex:none;overflow:hidden;box-sizing:border-box;border-radius:4px;vertical-align:middle;background:color-mix(in srgb, var(--av-c) var(--av-bg-a), var(--bg));border:1px solid color-mix(in srgb, var(--av-c) var(--av-bd-a), var(--bg))}
.av-plate.is-sm{border-radius:3px}
.av-plate > .av{align-self:flex-end}
.av-plate:not(.is-sm) > .av{margin-bottom:-2px}
/* 角色主色表：哈基米/蜂后紫、白龙娘（GPT）浅绿、Claude 橙、元素小猫各自发色 */
.avc-hachimi{--av-c:var(--ch-hachimi)}
.avc-queen{--av-c:var(--ch-queen)}
.avc-gpt{--av-c:var(--ch-gpt)}
.avc-claude{--av-c:var(--ch-claude)}
.avc-ar{--av-c:#B4A3D3}
.avc-c{--av-c:#4A5260}
body.vscode-dark .avc-c,body.vscode-high-contrast .avc-c{--av-c:#7A8599}
.avc-h{--av-c:#7FB8E6}
.avc-ne{--av-c:#E8259A}
.avc-kr{--av-c:#7FB89C}
.avc-o{--av-c:#EE8FB6}
/* 相框五态：在跑底边 2px 亮一档 / 卡住 --warn / 出错 --bad / 已交 .7 / 被停灰 */
.av-plate.st-run{border-bottom:2px solid color-mix(in srgb, var(--av-c) var(--av-run-a), var(--bg))}
.av-plate.st-stale{--av-c:var(--warn);background:color-mix(in srgb, var(--warn) var(--av-st-a), var(--bg));border-color:color-mix(in srgb, var(--warn) 34%, var(--bg))}
.av-plate.st-error{--av-c:var(--bad);background:color-mix(in srgb, var(--bad) var(--av-st-a), var(--bg));border-color:color-mix(in srgb, var(--bad) 34%, var(--bg))}
.av-plate.st-done{opacity:.7}
.av-plate.st-killed{--av-c:var(--ink-3);opacity:.72}
.av-plate.is-dim{opacity:.58}
/* 新状态：等你拍板 = 强调色描边提示；庆祝 = 不压暗（区别于已交的 .7） */
.av-plate.st-await{border-color:color-mix(in srgb, var(--warn) 55%, var(--bg))}
.av-plate.st-celebrate{opacity:1}
/* 思考强度相框（克制版）：大多数人常开 high 以上，所以高 = “正常好看”的基准，只在边框上分档；
   颜色永远是这位 AI 娘的代表色（--av-c）；相框尺寸不变、不加外圈、不发光、不动画。
   低 = 淡虚线；中 = 淡实线；高 = 1px 实色；超高 = 2px 实色；最大 = 2px 实色 + 1px 内亮线。
   卡住 / 出错 / 等你拍板的提示色优先于强度色 */
.av-plate.eff-1:not(.st-stale):not(.st-error):not(.st-await){border-style:dashed;border-color:color-mix(in srgb, var(--av-c) 45%, var(--bg))}
.av-plate.eff-2:not(.st-stale):not(.st-error):not(.st-await){border-color:color-mix(in srgb, var(--av-c) 50%, var(--bg))}
.av-plate.eff-3:not(.st-stale):not(.st-error):not(.st-await){border-color:var(--av-c)}
.av-plate.eff-4,.av-plate.eff-5{border-width:2px}
.av-plate.eff-4:not(.st-stale):not(.st-error):not(.st-await),.av-plate.eff-5:not(.st-stale):not(.st-error):not(.st-await){border-color:var(--av-c)}
.av-plate.eff-5{box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--av-c) 45%, #fff)}
body.vscode-dark .av-plate.eff-5,body.vscode-high-contrast .av-plate.eff-5{box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--av-c) 55%, #fff)}
/* 叠排头像（批次折叠 & 蜂群简要）：-6px 叠排 + 1px 纸色描边分隔 + 最多 5 个配 +N */
.gf-stack{display:inline-flex;align-items:center;flex:none;padding:1px 0 1px 1px}
.gf-stack .av-plate,.card.s-running.is-hive.brief .hive-cells .av-plate{position:relative;box-shadow:0 0 0 1px var(--bg)}
.gf-stack .av-plate + .av-plate,.card.s-running.is-hive.brief .hive-cells .av-plate + .av-plate{margin-left:-6px}
.gf-stack .av-plate.st-done,.card.s-running.is-hive.brief .hive-cells .av-plate.st-done{opacity:1;background:color-mix(in srgb, var(--av-c) var(--av-bg-done-a), var(--bg));border-color:color-mix(in srgb, var(--av-c) var(--av-bd-done-a), var(--bg))}
.gf-stack .av-plate.st-done > .av,.card.s-running.is-hive.brief .hive-cells .av-plate.st-done > .av{opacity:.7}
.gf-stack .av-plate.st-killed,.card.s-running.is-hive.brief .hive-cells .av-plate.st-killed{opacity:1;background:color-mix(in srgb, var(--ink-3) var(--av-bg-done-a), var(--bg));border-color:color-mix(in srgb, var(--ink-3) var(--av-bd-done-a), var(--bg))}
.gf-stack .av-plate.st-killed > .av,.card.s-running.is-hive.brief .hive-cells .av-plate.st-killed > .av{opacity:.68}
.gf-stack .av-plate.is-dim,.card.s-running.is-hive.brief .hive-cells .av-plate.is-dim{opacity:1;background:color-mix(in srgb, var(--av-c) var(--av-bg-done-a), var(--bg));border-color:color-mix(in srgb, var(--av-c) var(--av-bd-done-a), var(--bg))}
.gf-stack .av-plate.is-dim > .av,.card.s-running.is-hive.brief .hive-cells .av-plate.is-dim > .av{opacity:.58}
.av-more{display:inline-flex;align-items:center;justify-content:center;flex:none;height:22px;min-width:24px;padding:0 5px;margin-left:5px;border-radius:3px;border:1px solid var(--rule-strong);background:var(--surf);font-family:var(--mono);font-size:11px;font-weight:600;line-height:1;color:var(--ink-2)}
/* 卡头与各行尺寸（适配 72px / 66px / 42px 相框，对应 68 / 62 / 38 头像） */
.card.s-running.is-hive.brief .hive-strip{height:auto;min-height:44px;gap:3px 6px;margin-top:3px}
.card.s-running.is-hive.brief .hive-cells{padding:1px 0 1px 1px;gap:0;align-items:center;overflow:visible}
.card:not(.brief) .hive-cells{flex:1 1 auto;min-width:0;padding:1px 0;gap:3px;align-items:center;flex-wrap:wrap}
.bc-head{display:flex;align-items:center;gap:8px}
.card:not(.brief) .bc-head{align-items:flex-start}
.bc-head-av{flex:none;cursor:pointer;align-self:center}
.card:not(.brief) .bc-head-av{align-self:flex-start}
.bc-head-body{flex:1;min-width:0}
.bc-head .bc-r2,.bc-head .exp-meta,.bc-head .exp-submeta{padding-left:0;margin-left:0}
.gr{height:46px;line-height:46px}
.gr .nm{gap:6px}
/* 并行批次小卡：头像列固定 66px（62 + 相框 4），文字列左留 8px，进度条只在文字列下方 */
.gm.gc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(186px,1fr));gap:5px;border-top:none;padding-top:4px}
.gc-chip{display:grid;grid-template-columns:66px minmax(0,1fr);column-gap:8px;align-items:center;min-width:0;min-height:76px;padding:4px 8px 4px 4px;border-radius:4px;background:var(--bg);border:1px solid var(--rule);cursor:pointer;overflow:hidden}
.gc-chip:hover{border-color:var(--rule-strong)}
.gc-chip.ok .gc-nm{color:var(--ink-2)}
.gc-chip.ok .gc-st,.gc-chip.ok .gc-pc{color:var(--ink-3)}
.gc-chip .av-plate{flex:none}
.gc-b{min-width:0;display:flex;flex-direction:column;gap:2px;line-height:15px}
.gc-nm{font-family:var(--sans);font-size:11.5px;font-weight:600;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gc-nm em{font-style:normal;font-weight:400;font-family:var(--mono);font-size:11px;color:var(--ink-3);margin-left:3px}
.gc-chip.lag .gc-nm{color:var(--warn)}
.gc-st{font-size:11px;color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gc-pc{font-family:var(--sans);font-size:11px;color:var(--ink-3);white-space:nowrap}
.gc-pc b{font-family:var(--mono);color:var(--v-ink);font-weight:600}
.gc-chip.ok .gc-pc b{color:var(--ink-2)}
.gc-chip.is-stuck .gc-pc b{color:var(--bad)}
.gc-chip.bad .gc-pc{color:var(--bad);font-weight:600}
.gc-bar{display:block;width:100%;height:2px;margin-top:3px;background:var(--rule);overflow:hidden}
.gc-bar .fill{display:block;height:100%;background:var(--ink-3);transition:width .9s cubic-bezier(.2,.7,.2,1)}
.gc-chip.run .gc-bar .fill{background:var(--v-fill, var(--v))}
.gc-chip.is-queued .gc-bar .fill{background:var(--ink-3);opacity:.65}
.gc-chip.is-stuck .gc-bar .fill{background:var(--bad)}
.sw-m-wrap{display:flex;align-items:flex-start;gap:8px}
.sw-m-body{flex:1;min-width:0}
.sw-msg-wrap{display:flex;align-items:flex-start;gap:8px}
.sw-msg-body{flex:1;min-width:0}
.sw-msg.is-grouped{padding-left:56px}
/* 图鉴预览页（统一相框、字号 >=11px、对比度） */
body.is-atlas{padding:14px 16px 24px}
body.is-atlas .top,body.is-atlas .boot,body.is-atlas .tabs{display:none}
.atlas-hd{display:flex;align-items:baseline;justify-content:space-between;padding-bottom:8px;margin-bottom:10px;border-bottom:1px solid var(--rule)}
.atlas-hd h1{margin:0;font-size:15px;font-weight:600;color:var(--fg)}
.atlas-hd span{font-family:var(--mono);font-size:11px;color:var(--ink-3)}
.atlas-tbl{width:100%;border-collapse:collapse;table-layout:fixed}
.atlas-tbl th{font-size:11px;font-weight:600;color:var(--ink-2);padding:5px 2px 7px;border-bottom:1px solid var(--rule-strong);text-align:center;vertical-align:bottom}
.atlas-tbl th small{display:block;font-family:var(--mono);font-size:11px;font-weight:400;color:var(--ink-3);margin-top:1px}
.atlas-tbl td{padding:6px 2px;border-bottom:1px solid var(--rule-faint);text-align:center;vertical-align:middle}
.atlas-tbl .at-ch{text-align:left;padding-right:8px;width:136px}
.atlas-tbl .at-ch b{display:block;font-size:12px;color:var(--fg)}
.atlas-tbl .at-ch small{display:block;font-family:var(--sans);font-size:11px;color:var(--ink-3)}
.atlas-kind-table .at-ch small{font-family:var(--mono)}
.at-box{display:inline-flex;align-items:center;justify-content:center}
.atlas-sizes{margin-top:14px;padding-top:10px;border-top:1px solid var(--rule);display:flex;flex-direction:column;gap:10px;font-size:11.5px;color:var(--ink-2)}
.atlas-sz-grp{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.atlas-sz-grp b{font-family:var(--mono);font-size:11px;color:var(--ink-3);min-width:44px}
.atlas-kinds{margin-top:20px}
.atlas-kinds h2{margin:0;font-size:14px;font-weight:600;color:var(--fg);display:inline-flex;align-items:center;gap:7px}
.atlas-kinds h2::before{content:"";width:6px;height:6px;flex:none;background:var(--ch-hachimi);display:inline-block}
.atlas-kind-card{padding:8px 0;border-bottom:1px solid var(--rule)}
.atlas-kind-summary{cursor:pointer;font-size:12.5px;font-weight:600;color:var(--fg);line-height:20px}
.atlas-kind-card[open] .atlas-kind-summary{padding-bottom:4px}
.atlas-kind-summary .at-missing{margin-left:8px}
.atlas-kind-grid{overflow-x:auto;margin-top:6px}
.atlas-kind-table{min-width:360px}
.atlas-kind-table .at-ch{width:84px;vertical-align:middle;font-size:11.5px;font-weight:600;color:var(--fg)}
.atlas-kind-table td{padding:5px 4px}
.atlas-kinds .at-missing{color:var(--ink-3);font-size:11px;font-weight:400}
</style></head><body>
<div class="top" id="top"></div>
<div class="boot" id="boot"></div>
<div class="agy-usage" id="agy-usage"></div>
<div class="tabs" id="tabs"></div>
<div id="list"></div>
<div class="boot" id="forecast"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const st = vscode.getState() || {filter:'all', open:{}};
let data = {rows:[], now: Date.now()}, recvAt = Date.now();
const LABEL = {running:'运行中', done:'已交', error:'失败', warn:'已交（收尾报错）', unknown:'不明', retried:'失败 · 已续做'};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const cleanTitle = (s) => String(s || '').replace(/^任务单\\s*[:：]?\\s*/, '').replace(/\\x60/g, '').trim();
const vendOf = (r) => (r.vendor === 'gpt' || r.codex) ? 'gpt' : (r.vendor === 'claude' || /claude/i.test(r.model || '')) ? 'claude' : 'gem';
const vMark = (v) => v === 'gpt' ? '<span class="vm vm-gpt"></span>' : v === 'claude' ? '<span class="vm vm-claude">✳</span>' : '<span class="vm vm-gem">✦</span>';
const vName = (v) => v === 'gpt' ? 'GPT' : v === 'claude' ? 'Claude' : 'Gemini';
/* ==================== PNG 头像库（读取 avatars.json，整数倍 pixelated） ==================== */
const AVATARS = ${avJson};
const AV_ROOT = ${JSON.stringify(avRoot).replace(/</g, '\u003c')};
const AV_SZ = {head: 68, batch: 62, small: 38};
const AV_ORDER = ['hachimi','queen','ar','c','h','ne','kr','o','gpt','claude'];
const AV_STATES = [
  ['queue','排队'],['read','读材料'],['think','思考'],['edit','改文件'],
  ['run','跑命令'],['post','发帖'],['verify','验收'],['record','写记录'],
  ['done','已交'],['stale','卡住'],['error','出错'],['killed','被停'],
  ['rework','返工'],['celebrate','庆祝'],['await','等你拍板'],['idle','空闲'],
];
const AV_KIND_STATES = ${JSON.stringify(kindStates)};
/* 分类优先级和图鉴种类顺序照 CELLS 的 k1、k2。格序由切图读取，面板按种类和状态键取图。 */
const AV_KIND_RULES = [
  ['test', '测试', /测试|单测|回归测试|冒烟|\\b(?:tests?|pytest|tsc|jest|vitest|unittest)\\b/i],
  ['package', '打包发布', /打包|发布|安装包|发版|\\b(?:vsix|release|package|publish|build)\\b/i],
  ['translate', '翻译', /翻译|本地化|译文|中译英|英译中|\\b(?:translate|translation|i18n|l10n)\\b/i],
  ['image', '生图', /生图|出图|插图|封面|头像|表情包|立绘|\\bimage\\b/i],
  ['render', '渲染', /渲染|成片|出帧|样片|帧|合成|\\b(?:stills?|render)\\b/i],
  ['review', '审查', /审查|审校|验收|复核|核对|回归|\\b(?:review|verify|qa)\\b/i],
  ['write', '写作', /文案|剧本|字幕|简介|标题|口播|手册|任务单|记录|(?<!样)稿|\\b(?:writing|copywriting)\\b/i],
  ['research', '调研', /查资料|联网|搜索|案件|热榜|调研|\\b(?:search|research)\\b/i],
  ['audio', '音频', /配音|配乐|音效|混音|听歌|音频|音轨|\\b(?:tts|bgm|audio)\\b/i],
  ['data', '数据', /数据|抓取|指标|[kK]\\s*线|统计|分析|表格|\\bdata\\b/i],
  ['motion', '动作', /动作|姿势|人物库|像素小人|动画|镜头|运镜|骨架|\\b(?:motion|animation)\\b/i],
  ['ui', '界面', /面板|界面|网页|前端|样稿|版式|\\b(?:ui|frontend)\\b/i],
  ['law', '专业', /法条|判决|量刑|罪名|法院|律师|合同|条款|\\b(?:law|legal)\\b/i],
  ['cut', '剪辑', /剪辑|剪片|交片|时间轴|粗剪|精剪|转场|拼接|\\bcut\\b/i],
  ['ship', '交付', /提交|上传|备份|交付|\\b(?:git|ship)\\b/i],
];
/* stateOfTask 等返回 queued/reading/coding… 而头像库键是 queue/read/edit… → 统一换算，否则在跑的活全退成“改文件”那张 */
const AV_KEY = {queued:'queue', reading:'read', thinking:'think', coding:'edit', running:'run', posting:'post', verifying:'verify', writing:'record'};
const avKey = (s) => AV_KEY[s] || s;
/* 有第 2 帧就两帧来回切（排队眨眼、读书翻页、敲键盘换手、齿轮转、z 上飘、烟上飘……）；已交 / 被停不动 */
const AV_ANIM = {queue:1, read:1, think:1, edit:1, run:1, post:1, verify:1, record:1, stale:1, error:1, rework:1, celebrate:1, await:1, idle:1};
const AV_CHARS = {
  hachimi: {name:'哈基米', role:'Gemini'},
  queen:   {name:'哈基米蜂后', role:'蜂群协调者'},
  ar:      {name:'氩 Ar', role:'监工 · 犯困'},
  c:       {name:'碳 C', role:'DeepCoder · 工人'},
  h:       {name:'氢 H', role:'工人'},
  ne:      {name:'氖 Ne', role:'工人'},
  kr:      {name:'氪 Kr', role:'验收 · DeepInvestigator'},
  o:       {name:'氧 O', role:'工人'},
  gpt:     {name:'GPT 白龙娘', role:'Codex · 生图'},
  claude:  {name:'Claude 橙发娘', role:'Claude 分身'},
};
/* 精细版头像按屏幕缩放挑图——目标 = 显示尺寸 × devicePixelRatio，取不小于目标的最小一张（没有就取最大），
   2 倍屏上 44px 显示用 88 格的图，一个画像素正好一个屏幕像素；旧版 48/32/24 的库也照样能挑 */
const AV_DPR = Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
function avPickKey(obj, size){
  const keys = Object.keys(obj).filter((k) => /^\\d+$/.test(k)).map(Number).sort((a, b) => a - b);
  if (!keys.length) return '';
  const want = size * AV_DPR;
  const k = keys.find((n) => n >= want - 0.5) || keys[keys.length - 1];
  return String(k);
}
function avStateObj(id, state){
  const ch = AVATARS[id] || AVATARS.hachimi || {};
  return ch[avKey(state)] || ch.edit || ch.done || {};
}
function avKindObj(id, key, kind, size){
  if (!AV_KIND_STATES.includes(key) || !kind || kind === 'code') return;
  const action = AVATARS[id]?.kinds?.[kind]?.[key];
  if (action && action[avPickKey(action, size)]) return action;
}
/* 思考强度 → 相框档（1～5）。从模型串里认强度词：gpt-6.2-sol · medium、gemini-4-neon-xhigh、claude-opus-5-5-high；
   认不出（没写强度）就用普通相框。相框颜色跟 AI 娘代表色走，强度只决定框有多重 */
const EFF_LEVEL = {minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 5};
const EFF_LABEL = ['', '低', '中', '高', '超高', '最大'];
function effortOf(model){
  const m = String(model || '').toLowerCase().match(/(?:^|[^a-z0-9])(minimal|low|medium|xhigh|high|max)(?=$|[^a-z0-9])/);
  return m ? EFF_LEVEL[m[1]] : 0;
}
function avHtml(id, state, size, opts){
  opts = opts || {};
  const key = avKey(state);
  const o = avKindObj(id, key, opts.kind, size) || avStateObj(id, state);
  const src = o[avPickKey(o, size)] || '';
  /* 多帧动画——f2/f3/f4 有几张用几张，原图垫底，
     叠在上面的第 k 帧只在一圈的第 k 段显示：动画名 avN<帧数>，延迟 = -(n-k)/n × 一圈时长（每帧 260ms） */
  const extra = opts.anim && AV_ANIM[key] ? ['f2', 'f3', 'f4'].map((f) => o[f] ? o[f][avPickKey(o[f], size)] || '' : '').filter(Boolean) : [];
  const nF = extra.length + 1, cycle = nF * 260;
  const cid = esc(id);
  const cls = ['av', 'av-' + cid];
  if (opts.anim && AV_ANIM[key]) cls.push('is-anim');
  if (extra.length) cls.push('has-f2');
  if (size < 32 && opts.dim) cls.push('is-dim');
  if (size < 32 && key === 'killed') cls.push('is-killed');
  if (size < 32 && opts.cls) cls.push(opts.cls);
  const tip = opts.title ? ' title="' + esc(opts.title) + '"' : '';
  const data = opts.data || '';
  const alt = AV_CHARS[id] ? AV_CHARS[id].name : id;
  const img = (s, c, st) => '<img class="av-img' + c + '" src="' + esc(s.startsWith('./') ? AV_ROOT + s.slice(2) : s) +
    '" width="' + size + '" height="' + size + '" alt="' + esc(alt) + '" draggable="false"' + (st ? ' style="' + st + '"' : '') + '>';
  const frames = extra.map((s, i) => img(s, ' av-f2', 'animation-name:avN' + nF + ';animation-duration:' + cycle + 'ms;animation-delay:-' + Math.round((nF - (i + 1)) / nF * cycle) + 'ms')).join('');
  const inner = '<span class="' + cls.join(' ') + '" style="width:' + size + 'px;height:' + size + 'px"' + (size < 32 ? tip + data : '') + '>' +
    (src ? img(src, '') + frames : '<span class="av-placeholder" role="img" aria-label="' +
      esc(alt) + '" style="font-size:' + Math.round(size * 0.48) + 'px">' + esc(id[0].toUpperCase()) + '</span>') + '</span>';
  if (size < 32) return inner;
  const pCls = ['av-plate', 'avc-' + cid];
  if (size <= AV_SZ.small) pCls.push('is-sm');
  if (key === 'stale') pCls.push('st-stale');
  else if (key === 'error') pCls.push('st-error');
  else if (key === 'done') pCls.push('st-done');
  else if (key === 'killed') pCls.push('st-killed');
  else if (key === 'await') pCls.push('st-await');
  else if (key === 'celebrate') pCls.push('st-celebrate');
  else if (opts.anim && key !== 'queue') pCls.push('st-run');
  const eff = effortOf(opts.model);
  if (eff) pCls.push('eff-' + eff);
  if (opts.dim) pCls.push('is-dim');
  if (opts.cls) pCls.push(opts.cls);
  const ps = size + 4;
  const tipT = eff && !opts.title ? ' title="' + esc(String(opts.model) + ' · 思考强度' + EFF_LABEL[eff]) + '"' : tip;
  return '<span class="' + pCls.join(' ') + '" style="width:' + ps + 'px;height:' + ps + 'px"' + tipT + data + '>' + inner + '</span>';
}
const WORKER_CYCLE = ['ne','c','h','o'];
const queenAvatar = (model) => /claude-/i.test(model || '') ? 'claude' : 'queen';
const queenAt = (r) => r.queenFallbackAt || Date.parse(r.queenFallback) || 0;
function queenModelOf(r){
  const actual = r.hive?.members?.find((m) => m.role === 'queen')?.model;
  if (queenAt(r) && (!actual || actual === r.queen)) return r.model || actual || r.queen;
  return actual || r.queen;
}
function queenModelLabel(model){
  if (/^claude-opus-5-5-high$/i.test(model || '')) return 'Opus 5.5 High';
  if (/^gemini-4-neon-xhigh$/i.test(model || '')) return 'Neon XHigh';
  return String(model || '').replace(/^gemini-/i, '');
}
function queenMeta(r, extra){
  const handoff = queenAt(r);
  if (!r.queen && !handoff) return '';
  const model = queenModelOf(r);
  const claude = queenAvatar(model) === 'claude';
  const label = queenModelLabel(model);
  const successor = /neon/i.test(model || '') ? 'Neon' : label || '工人模型';
  return '<div class="sw-queen-meta' + (extra ? ' ' + extra : '') + '">' +
    '<span class="sw-queen-label' + (claude ? ' is-claude' : '') + '" title="' + esc(r.queenWhy || model) + '">' +
    (claude ? vMark('claude') : '') + '蜂后' + (label ? ' · ' + esc(label) : '') + '</span>' +
    (handoff ? '<span class="sw-queen-handoff">蜂后额度用光，' + esc(successor) + ' 接任 <span class="num">' + clock(handoff) + '</span></span>' : '') +
    '</div>';
}
function charOfTask(r){
  if (r.hive) return queenAvatar(queenModelOf(r));
  const v = vendOf(r);
  return v === 'gpt' ? 'gpt' : v === 'claude' ? 'claude' : 'hachimi';
}
function kindOfTask(r){
  if (Array.isArray(r.codex?.items)) return 'image';
  const taskFile = String(r.task || r.taskPath || '').split(/[\\\\/]/).pop().replace(/^(?:任务单|task)[ _-]+/i, '');
  const hive = r.hive;
  const coordinator = hive?.members?.find((m) => m.role === 'queen' || /^coordinator$/i.test(m.nm));
  const current = hive
    ? coordinator?.doing
    : (r.tx?.now || []).join(' ') || r.activity?.at(-1)?.text || r.tx?.feed?.[0]?.f;
  const fields = [r.name, hive?.title, r.title, taskFile, hive?.goal, current, r.seg?.NM?.[r.seg.stage]];
  for (const field of fields) {
    if (!field) continue;
    const words = String(field).replace(/_/g, ' ');
    const rule = AV_KIND_RULES.find(([, , pattern]) => pattern.test(words));
    if (rule) return rule[0];
  }
  return 'code';
}
function swarmRoles(members){
  const map = {};
  let wi = 0;
  for (const m of members || []) {
    const nm = String(m.nm || ''), rl = String(m.role || '');
    if (rl === 'queen' || /^coordinator$/i.test(nm)) map[nm] = queenAvatar(m.model);
    else if (rl === 'aux' || /monitor|narrator|监工|旁观/i.test(nm + ' ' + rl)) map[nm] = 'ar';
    else if (/verif|review|验收|审查|复核/i.test(nm + ' ' + rl)) map[nm] = 'kr';
    else { map[nm] = WORKER_CYCLE[wi % WORKER_CYCLE.length]; wi++; }
  }
  return map;
}
function swarmCharOf(nm, map){
  if (map && map[nm]) return map[nm];
  if (/^coordinator$/i.test(nm || '')) return 'queen';
  if (/monitor|narrator|监工/i.test(nm || '')) return 'ar';
  if (/verif|review|验收|复核/i.test(nm || '')) return 'kr';
  let h = 0; for (let i = 0; i < String(nm || '').length; i++) h = (h * 31 + String(nm).charCodeAt(i)) | 0;
  return WORKER_CYCLE[Math.abs(h) % WORKER_CYCLE.length];
}
function boostSubChar(s, idx){
  const txt = String(s.type || '') + ' ' + String(s.role || '');
  if (/investigat|verif|review|improv|\\bqa\\b|验证|验收|审查/i.test(txt)) return 'kr';
  if (/coder|code/i.test(txt)) return 'c';
  return WORKER_CYCLE[idx % WORKER_CYCLE.length];
}
function stateOfDoing(doing, hint){
  const d = String(doing || ''), h = String(hint || '');
  if (/verif|review|验收|复核|审查/i.test(h) && /读|查|帧|frame|check|read|view/i.test(d)) return 'verifying';
  if (/^(?:读|Read|View|Open)\\b|读\\s/i.test(d)) return 'reading';
  if (/^(?:改|写|Edit|Write|Patch)\\b|[改写]\\s/i.test(d)) return 'coding';
  if (/^(?:跑|Run|Exec)\\b|跑\\s|render|tsc|node|python|渲/i.test(d)) return 'running';
  if (/发帖|post|board|留言/i.test(d)) return 'posting';
  if (/记录|收尾|总结|归档|record/i.test(d)) return 'writing';
  if (/^(?:查|搜|Search|Grep|Find)\\b|查\\s|验收|复核|核对/i.test(d)) return 'verifying';
  if (/verif|review|验收|复核/i.test(h)) return 'verifying';
  return d ? 'coding' : 'thinking';
}
function stateOfTask(r){
  if (r.status === 'retried') return 'killed';
  if (r.status === 'error' || r.status === 'warn') return 'error';
  /* 交活后 30 秒内举手庆祝，之后回到“已交” */
  if (r.status === 'done') return r.endMs && now() - r.endMs < 30000 ? 'celebrate' : 'done';
  if (r.status !== 'running') return 'queued';
  if (r.stuck) return 'stale';
  if (r.awaitHead) return 'await';
  /* 返工轮（任务单第 2 轮起）开工后 90 秒内捧着打叉的纸，之后照常显示读 / 改 / 跑 */
  if (r.round > 1 && r.startMs && now() - r.startMs < 90000) return 'rework';
  if (r.hive) {
    if (r.hive.forming) return 'reading';
    if (r.hive.stale) return 'stale';
    if (r.hive.nWorking > 0) return r.seg && r.seg.stage === 2 ? 'verifying' : 'posting';
    return r.hive.nDone >= r.hive.N && r.hive.N > 0 ? 'verifying' : 'queued';
  }
  if (r.codex && Array.isArray(r.codex.items)) {
    const it = r.codex.items;
    if (it.some((x) => x.status === 'running')) return 'running';
    if (it.every((x) => x.status === 'queued')) return 'queued';
    return 'writing';
  }
  const lastAct = r.codexText ? (r.lastEventMs || 0) : Math.max(r.logMs || 0, (r.tx && r.tx.lastMs) || 0);
  const quiet = lastAct ? now() - lastAct : 0;
  if (r.tx && r.tx.phase === 'think' && quiet >= 45000) return 'thinking';
  if (r.codexText && r.activity && r.activity.length) {
    const ak = r.activity[r.activity.length - 1].kind;
    if (ak === 'command') return 'running';
    if (ak === 'file') return 'coding';
    if (ak === 'message') return 'thinking';
  }
  if (r.tx && r.tx.feed && r.tx.feed.length) {
    const fk = r.tx.feed[0].k;
    if (fk === 'k') return 'writing';
    if (fk === 'x') return 'running';
    if (fk === 'e' || fk === 'w') return 'coding';
    if (fk === 'r') return 'reading';
    if (fk === 's') return 'verifying';
  }
  if (r.seg) {
    const NM = r.seg.NM || ['读材料','改文件','写记录','收尾'];
    const sn = NM[r.seg.stage] || '';
    if (/构思|思考|判断/.test(sn)) return 'thinking';
    if (/读|派工|准备|派发/.test(sn)) return 'reading';
    if (/自检|验收|复核|核对/.test(sn)) return 'verifying';
    if (/写记录|收尾|入库/.test(sn)) return 'writing';
    if (/出图|渲|命令/.test(sn)) return 'running';
  }
  return 'coding';
}
function stateOfMember(m){
  if (m.state === 'killed') return m.done ? 'done' : 'killed';
  if (m.done) return 'done';
  if (m.stale) return 'stale';
  if (m.state === 'waiting') return 'queued';
  if (m.role === 'queen') return m.doing ? stateOfDoing(m.doing, m.nm) : 'posting';
  return stateOfDoing(m.doing, m.nm + ' ' + (m.task || ''));
}
function stateOfSub(s){
  if (s.state === 'done') return 'done';
  if (s.state === 'waiting') return 'queued';
  if (s.role === '验证') return 'verifying';
  return stateOfDoing(s.doing, s.type + ' ' + (s.role || ''));
}
function renderAvatarKindGrid(cid){
  const labels = Object.fromEntries(AV_STATES);
  const heads = '<th scope="col" class="at-ch">种类</th>' +
    AV_KIND_STATES.map((state) => '<th scope="col">' + labels[state] + '</th>').join('');
  const rows = AV_KIND_RULES.map(([kind, label]) => {
    const cells = AV_KIND_STATES.map((state) => {
      const hasArt = avKindObj(cid, state, kind, AV_SZ.small);
      const title = AV_CHARS[cid].name + ' · ' + label + ' · ' + labels[state] + (hasArt ? '' : '（未出）');
      return '<td>' + avHtml(cid, state, AV_SZ.small, {anim: true, kind, title}) + '</td>';
    }).join('');
    return '<tr><th scope="row" class="at-ch">' + label + '<small>' + kind + '</small></th>' + cells + '</tr>';
  }).join('');
  return '<table class="atlas-tbl atlas-kind-table" aria-label="' + esc(AV_CHARS[cid].name) + '的种类动作">' +
    '<thead><tr>' + heads + '</tr></thead><tbody>' + rows + '</tbody></table>';
}
function renderAvatars(opts){
  opts = opts || {};
  document.body.classList.add('is-atlas');
  if (opts.frame === 1) document.documentElement.classList.add('preview-frame1');
  const ths = '<th class="at-ch">角色</th>' + AV_STATES.map(([id, lb]) => '<th>' + esc(lb) + '<small>' + esc(id) + '</small></th>').join('');
  const trs = AV_ORDER.map((cid) => {
    const ch = AV_CHARS[cid];
    const tds = AV_STATES.map(([sid, slb]) => '<td><div class="at-box" title="' + esc(ch.name + ' · ' + slb) + '">' +
      avHtml(cid, sid, 64, {anim: true}) + '</div></td>').join('');
    return '<tr><td class="at-ch"><b>' + esc(ch.name) + '</b><small><span class="num">' + esc(cid) + '</span> · ' + esc(ch.role) + '</small></td>' + tds + '</tr>';
  }).join('');
  const szRow = [AV_SZ.head, AV_SZ.batch, AV_SZ.small].map((sz) => '<span class="atlas-sz-grp"><b>' + sz + 'px</b>' +
    AV_ORDER.map((cid) => avHtml(cid, cid === 'gpt' ? 'running' : cid === 'queen' ? 'posting' : cid === 'kr' ? 'verifying' : cid === 'ar' ? 'reading' : 'coding', sz, {title: AV_CHARS[cid].name})).join('') +
    '</span>').join('');
  const kindCards = AV_ORDER.map((cid) => {
    let count = 0;
    for (const [kind] of AV_KIND_RULES) {
      for (const state of AV_KIND_STATES) if (avKindObj(cid, state, kind, AV_SZ.small)) count++;
    }
    const availability = count === 0 ? '未出' : count < AV_KIND_RULES.length * AV_KIND_STATES.length ? '部分未出' : '';
    const open = cid === 'hachimi';
    return '<details class="atlas-kind-card" data-avatar="' + cid + '"' + (open ? ' open' : '') + '>' +
      '<summary class="atlas-kind-summary">' + esc(AV_CHARS[cid].name) +
      (availability ? '<small class="at-missing">' + availability + '</small>' : '') + '</summary>' +
      '<div class="atlas-kind-grid">' + (open ? renderAvatarKindGrid(cid) : '') + '</div></details>';
  }).join('');
  document.getElementById('list').innerHTML =
    '<div class="atlas-hd"><h1>像素 AI 娘图鉴（' + AV_ORDER.length + ' 角色 × ' + AV_STATES.length + ' 工作态 · 原生 64px' + (opts.frame === 1 ? ' · 动画第 2 帧' : ' · 动画第 1 帧') + '）</h1><span>48 色 · 整数倍像素</span></div>' +
    '<table class="atlas-tbl"><thead><tr>' + ths + '</tr></thead><tbody>' + trs + '</tbody></table>' +
    '<div class="atlas-sizes"><span>实寸检视：</span>' + szRow + '</div>' +
    '<section class="atlas-kinds" aria-labelledby="atlas-kind-title"><div class="atlas-hd"><h2 id="atlas-kind-title">种类动作</h2></div>' +
    kindCards + '</section>';
  for (const card of document.querySelectorAll('.atlas-kind-card:not([open])')) {
    card.addEventListener('toggle', () => {
      const grid = card.querySelector('.atlas-kind-grid');
      if (card.open && !grid.firstElementChild) grid.innerHTML = renderAvatarKindGrid(card.dataset.avatar);
    });
  }
}
const now = () => data.now + (Date.now() - recvAt);
const dur = (ms) => { const s = Math.max(0, Math.round(ms/1000)); return s >= 3600 ? Math.floor(s/3600)+'时'+String(Math.floor(s%3600/60)).padStart(2,'0')+'分' : Math.floor(s/60)+'分'+String(s%60).padStart(2,'0')+'秒'; };
const durShort = (ms) => { const s = Math.max(0, Math.round(ms/1000)); if (s >= 3600) return Math.floor(s/3600)+'时'+String(Math.floor(s%3600/60)).padStart(2,'0')+'分'; if (s >= 60) return Math.floor(s/60)+'分'+(s < 600 && s % 60 ? String(s%60).padStart(2,'0') : ''); return s+'秒'; };
const stageLabel = (S, NM) => S.rework ? '返修第 ' + S.rework + ' 轮' : (NM[S.stage] || '');
const etaRange = (S) => S.etaRange ? S.etaRange.map(durShort).join('～') : '';
const forecastMeta = (S, expandedRepair = false) => S && S.estimated && (S.etaRange || S.overPeer || S.rework)
  ? '<div class="seg-why forecast-meta">' + [
      S.rework ? (expandedRepair ? '<span class="exp-only">' + esc(stageLabel(S, S.NM || [])) + ' </span>' : esc(stageLabel(S, S.NM || []))) : '',
      S.overPeer ? '<span class="st-warn">超出同类常见用时</span>' : '',
      S.etaRange ? '<span title="同类未完成任务的条件剩余时间 P25 至 P75">剩余区间 <span class="num">' + esc(etaRange(S)) + '</span></span>' : ''
    ].filter(Boolean).join(' · ') + '</div>' : '';

const ago = (ms) => { const s = Math.max(0, Math.round(ms/1000)); return s < 60 ? s+'秒前' : s < 3600 ? Math.floor(s/60)+'分钟前' : Math.floor(s/3600)+'小时前'; };
const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
const day = (ms) => { const d = new Date(ms), t = new Date(now()); return d.toDateString() === t.toDateString() ? '' : (d.getMonth()+1)+'/'+d.getDate()+' '; };
const FILTER = {all: () => true, running: (r) => r.status === 'running', done: (r) => r.status === 'done' || r.status === 'warn', error: (r) => r.status === 'error' || r.status === 'retried'};
const oldProg = (r) => r.prog ? '<div class="old-prog"><div class="track"><div class="fill" data-k="p:'+esc(r.name)+'" data-w="'+(100*r.prog.done/r.prog.total).toFixed(1)+'"></div></div><div class="seg-why" title="'+esc(r.prog.last||'')+'">进度 '+r.prog.done+'/'+r.prog.total+(r.prog.last ? ' · 最近完成：'+esc(r.prog.last) : '')+'</div></div>' : '';
/* 保留命令类 x = “跑”（橙） */
const KN = {r:'读', e:'改', w:'写', s:'查', k:'记', x:'跑', o:'·'};
const KL = {r:'读文件', e:'改文件', w:'写文件', s:'查找', k:'任务单', x:'跑命令'};
const kfmt = (n) => n >= 1000 ? Math.round(n/1000)+'k' : String(n||0);
const codexTok = (n) => n == null ? '—' : n >= 1e8 ? +(n/1e8).toFixed(1)+'亿' : n >= 1e4 ? +(n/1e4).toFixed(1)+'万' : String(n);
const chars = (n) => !n ? '' : n >= 1000 ? (n/1000).toFixed(1)+'k 字' : n+' 字';
const clockS = (ms) => new Date(ms).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});
const PREV = {};
function timeline(r){
  const t = r.tx, ax = (t && t.ax) || [];
  if (!ax.length) return '';
  const el = Math.max(30, (now() - r.startMs) / 1000), Y0 = 26;
  const X = (s) => Math.max(2, Math.min(996, s / el * 1000));
  const H = {r:10, s:8, e:19, w:19, k:13, x:15, o:6};
  let g = '';
  const step = el > 3600 ? 600 : el > 1500 ? 300 : el > 300 ? 60 : 30;
  for (let s = step; s < el; s += step) g += '<line x1="'+X(s).toFixed(1)+'" x2="'+X(s).toFixed(1)+'" y1="3" y2="'+Y0+'" stroke="var(--rule)" stroke-width="1" vector-effect="non-scaling-stroke"/>';
  if (t.firstEditMs) {
    const a = X((t.firstEditMs - r.startMs) / 1000).toFixed(1);
    g += '<rect x="'+a+'" y="2" width="'+(1000 - Number(a)).toFixed(1)+'" height="'+(Y0 - 2)+'" fill="var(--fg)" fill-opacity=".05"/>';
    g += '<line x1="'+a+'" x2="'+a+'" y1="2" y2="'+Y0+'" stroke="var(--ink-2)" stroke-opacity=".62" stroke-dasharray="3 2" vector-effect="non-scaling-stroke"/>';
  }
  g += '<line x1="0" x2="1000" y1="'+Y0+'" y2="'+Y0+'" stroke="var(--rule-strong)" vector-effect="non-scaling-stroke"/>';
  const cnt = {};
  for (const [s, k] of ax) { cnt[k] = (cnt[k]||0) + 1; const h = H[k] || 6; g += '<rect class="k-'+k+'" x="'+(X(s) - 2).toFixed(1)+'" y="'+(Y0 - h)+'" width="4.5" height="'+h+'" style="fill:var(--k)"><title>'+(KL[k]||k)+' · 开工后 '+dur(s*1000)+'</title></rect>'; }
  g += '<line x1="998" x2="998" y1="1" y2="'+(Y0 + 3)+'" stroke="var(--fg)" stroke-width="1.5" vector-effect="non-scaling-stroke"/>';
  const lg = ['r','e','w','s','x','k'].filter((k) => cnt[k]).map((k) => '<span class="k-'+k+'"><i></i>'+KL[k]+' <span class="num">'+cnt[k]+'</span></span>').join('');
  return '<div class="tl"><svg viewBox="0 0 1000 30" preserveAspectRatio="none">'+g+'</svg>'+
    '<div class="ax"><span><span class="num">'+clock(r.startMs)+'</span> 开工'+(t.firstEditMs ? ' → <span class="ed-mk"><span class="num">'+clock(t.firstEditMs)+'</span> 动手改（读 <span class="num">'+dur(t.firstEditMs - r.startMs)+'</span>）</span>' : ' · 还在读材料')+'</span><span>现在 <span class="num">'+clock(now())+'</span></span></div>'+
    '<div class="lg">'+lg+'</div></div>';
}
function nowline(r){
  const t = r.tx; if (!t || !t.lastMs) return '';
  if (t.phase === 'tool' && t.now && t.now.length) return '<div class="nowline"><span class="lbl">执行中</span><span class="tx" title="'+esc(t.now.join(' · '))+'">'+esc(t.now.join(' · '))+'</span></div>';
  return '<div class="nowline"><span class="lbl">思考中</span><span class="tx">上一步 '+ago(now() - t.lastMs)+' · 已 '+t.steps+' 轮</span></div>';
}
function intent(r){
  const t = r.tx; if (!t || !t.intent) return '';
  return '<div class="intent" title="'+esc(t.intent)+'"><b>思路'+(t.intentMs ? ' · '+ago(now() - t.intentMs) : '')+'</b>'+esc(t.intent)+'</div>';
}
function feed(r){
  if (r.codexText) {
    const events = r.activity || [];
    const labels = {command:'跑', file:'改', message:'说'};
    const kinds = {command:'x', file:'e', message:'o'};
    if (!events.length) return '';
    return '<div class="sub-hd">最近动作</div><div class="feed">'+events.slice(-5).reverse().map((a, i) => {
      const o = i ? ' old' : '';
      const ms = Date.parse(a.at);
      return '<div class="feed-row'+o+'"><span class="t">'+esc(Number.isNaN(ms) ? a.at : clockS(ms))+'</span>'+
        '<span class="b k-'+kinds[a.kind]+'">'+labels[a.kind]+'</span>'+
        '<span class="f" title="'+esc(a.text)+'">'+esc(a.text)+'</span><span class="n"></span></div>';
    }).join('')+'</div>';
  }
  const F = (r.tx && r.tx.feed) || []; if (!F.length) return '';
  return '<div class="sub-hd">最近动作</div><div class="feed">'+F.slice(0, 5).map((a, i) => {
    const o = i ? ' old' : '';
    return '<div class="feed-row'+o+'"><span class="t">'+clockS(a.t)+'</span><span class="b k-'+a.k+'">'+(KN[a.k]||'·')+'</span>'+
      '<span class="f" data-act="openTask" data-task="'+esc(a.p)+'" title="'+esc(a.p)+'">'+esc(a.f || '—')+'</span>'+
      '<span class="n">'+(a.rg ? 'L'+esc(a.rg) : chars(a.n))+'</span></div>';
  }).join('')+'</div>';
}
function files(r){
  const T = r.targets || []; if (!T.length) return '';
  const hot = ((r.tx && r.tx.feed && r.tx.feed[0] && (r.tx.feed[0].k === 'e' || r.tx.feed[0].k === 'w') && r.tx.feed[0].p) || '').toLowerCase().replace(/\\//g, '\\\\');
  const nEd = T.filter((x) => x.ed).length;
  return '<div class="sub-hd">目标文件 <b>'+nEd+'/'+T.length+'</b></div><div class="files">'+T.map((x) => '<span class="fchip'+(x.ed ? ' ed' : '')+(hot && x.p.toLowerCase().replace(/\\//g, '\\\\') === hot ? ' hot' : '')+'" data-act="openTask" data-task="'+esc(x.p)+'" title="'+esc(x.p)+(x.ms ? ' · 最后改 '+clockS(x.ms)+' · '+x.kb+' KB' : ' · 还没动')+'">'+(x.ed ? '<span class="ck">✓</span>' : '')+esc(x.f)+(x.ops || x.kb ? '<span class="x">'+(x.ops ? '×'+x.ops : '')+(x.ops && x.kb ? ' · ' : '')+(x.kb ? x.kb+' KB' : '')+'</span>' : '')+'</span>').join('')+'</div>';
}
function groups(rows){
  const P = (r) => r.status === 'running' ? (r.seg ? r.seg.pct : 0) : 1;
  const pre = (n) => n.replace(/[_\\-][^_\\-]*$/, '');
  const L = rows.filter((r) => r.status !== 'retried' && r.status !== 'unknown' && r.startMs).sort((a, b) => a.startMs - b.startMs);
  const B = [];
  for (const r of L) {
    const g = B.find((g) => { const d = r.startMs - g[0].startMs; return d < 2 * 60000 || (d < 15 * 60000 && g.some((x) => pre(x.name) === pre(r.name))); });
    g ? g.push(r) : B.push([r]);
  }
  const T = now();
  let h = '';
  for (const g0 of B) {
    if (g0.length < 2) continue;
    const run = g0.filter((r) => r.status === 'running');
    const lastEnd = Math.max(...g0.map((r) => r.endMs || r.startMs));
    if (!run.length && T - lastEnd > 10 * 60000) continue;
    const g = g0.slice().sort((a, b) => a.name < b.name ? -1 : 1);
    const bare = (n) => n.replace(/^(gpt|gem|gemini|codex)[_\\-]/i, '');
    let cp = bare(g[0].name); for (const r of g) while (!bare(r.name).startsWith(cp)) cp = cp.slice(0, -1);
    cp = cp.replace(/[^_\\-]*$/, '').replace(/[_\\-]+$/, '');
    const t0 = Math.min(...g.map((r) => r.startMs));
    const title = cp.length >= 2 ? cp : clock(t0) + ' 批';
    const gKey = g.map((r) => r.name).join('|');
    const short = (r) => (cp.length >= 2 ? bare(r.name).slice(cp.length).replace(/^[_\\-]+/, '') : bare(r.name)) || r.name;
    /* 批次小卡右上角：只放模型短名（强度看相框），速度档不是标准才补一个 ⚡ */
    const tier = (r) => { const q = mparts(r.model); return q ? shortModel(q.base) + (q.sp && q.sp !== 'standard' ? ' ⚡' + SPD[q.sp][1] : '') : ''; };
    const tiers = new Set(g.map(tier).filter(Boolean));
    const commonTier = tiers.size === 1 ? [...tiers][0] : '';
    const avg = g.reduce((a, r) => a + P(r), 0) / g.length;
    const etas = run.map((r) => r.seg && r.seg.eta).filter((x) => x != null && x > 0);
    const nDone = g.filter((r) => r.status === 'done' || r.status === 'warn').length, nBad = g.filter((r) => r.status === 'error').length;
    const allIn = !run.length;
    const folded = allIn && !(st.grpOpen && st.grpOpen[gKey]);
    const right = allIn
      ? (nBad ? '<span class="bad">交齐 · 失败 <span class="num">'+nBad+'</span></span> · ' : '')+'用时 <b>'+dur(lastEnd - t0)+'</b> · 收起 ▾'
      : etas.length ? '约 <b>'+clock(T + Math.max(...etas))+'</b> 齐' : '估算中';
    const segs = g.map((r) => {
      const v = vendOf(r), run1 = r.status === 'running', rst = stateOfTask(r);
      const st1 = r.status === 'error' || (run1 && r.stuck) ? 'bad' : run1 ? (rst === 'queued' ? 'queued' : 'run') : 'ok';
      return '<span class="gs v-'+v+' ch-'+charOfTask(r)+' '+st1+'" title="'+esc(short(r))+' '+Math.round(P(r)*100)+'%"><span class="fill" data-k="g:'+esc(r.name)+'" data-w="'+(P(r)*100).toFixed(1)+'"></span></span>';
    }).join('');
    const rowsH = g.map((r) => {
      const v = vendOf(r), run1 = r.status === 'running', bad = r.status === 'error', rst = stateOfTask(r);
      const lag = run1 && run.length > 1 && P(r) < avg - 0.15;
      let stage = '';
      if (run1 && r.seg) { const NM = r.seg.NM || ['读材料', '改文件', '写记录', '收尾']; stage = stageLabel(r.seg, NM) + (r.prog && r.prog.total ? ' <span class="num">'+r.prog.done+'/'+r.prog.total+'</span>' : ''); }
      else if (!run1) stage = '<span class="num">'+dur((r.endMs || r.startMs) - r.startMs)+'</span>';
      if (run1 && r.stuck) stage = '<span class="bad">可能卡住</span>';
      const pc = run1 ? '<b>'+Math.round(P(r)*100)+'%</b>'+(r.seg && r.seg.eta > 0 ? ' · 剩<span class="num">'+durShort(r.seg.eta)+'</span>' : '')
        : bad ? '<span class="bad">失败</span>' : '✓ <span class="num">'+clock(r.endMs || T)+'</span>';
      const tr = tier(r);
      /* 批次小卡：头像列固定 66px（62 + 相框 4），文字列左留 8px，进度条只在文字列下方 */
      return '<div class="gc-chip v-'+v+' ch-'+charOfTask(r)+(lag ? ' lag' : '')+(run1 ? ' run' : bad ? ' bad' : ' ok')+(run1 && rst === 'queued' ? ' is-queued' : '')+(run1 && r.stuck ? ' is-stuck' : '')+'" data-jump="'+esc(r.name)+'" title="'+esc(cleanTitle(r.title) || r.name)+'（点击跳到这张卡）">'+
        avHtml(charOfTask(r), rst, AV_SZ.batch, {anim: run1, kind: kindOfTask(r), model: r.hive ? queenModelOf(r) : r.model})+
        '<div class="gc-b"><div class="gc-nm">'+esc(short(r))+(tr && tr !== commonTier ? ' <em>'+esc(tr)+'</em>' : '')+'</div>'+
        '<div class="gc-st">'+(stage || '&nbsp;')+'</div><div class="gc-pc">'+pc+'</div>'+
        (run1 ? '<span class="gc-bar"><span class="fill" data-k="m:'+esc(r.name)+'" data-w="'+(P(r)*100).toFixed(1)+'"></span></span>' : '')+'</div></div>';
    }).join('');
    const maxStack = 5;
    const stackMore = g.length - maxStack;
    const stack = g.slice(0, maxStack).map((r) => avHtml(charOfTask(r), stateOfTask(r), AV_SZ.small, {kind: kindOfTask(r), model: r.hive ? queenModelOf(r) : r.model})).join('') +
      (stackMore > 0 ? '<span class="av-more" title="其余 '+stackMore+' 路">+'+stackMore+'</span>' : '');
    const foldRow = allIn ? '<div class="grp-fold" data-grp-toggle="'+esc(gKey)+'"><span class="gf-stack">'+stack+'</span><span class="gf-chk">✓</span><span class="gf-t"><span class="num">'+g.length+'</span> 路全部交齐</span>'+(nBad ? '<span class="gf-bad">· 失败 <span class="num">'+nBad+'</span></span>' : '')+'<span class="gf-dur">· 用时 <span class="num">'+dur(lastEnd - t0)+'</span></span><span class="gf-r"><span class="gf-k">'+esc(title)+'</span><span>展开 ▸</span></span></div>' : '';
    const headHtml = allIn
      ? '<div class="gh tog" data-grp-toggle="'+esc(gKey)+'"><span class="stat-chk">✓</span><b><span class="num">'+g.length+'</span> 路全部交齐</b><span class="gk">'+esc(title)+(commonTier ? ' · <span class="num">'+esc(commonTier)+'</span>' : '')+'</span><span class="r">'+right+'</span></div>'
      : '<div class="gh"><b>并行批次</b><span class="gk">'+esc(title)+'</span><span class="gc">· <span class="num">'+g.length+'</span> 路'+(nDone ? ' · ✓<span class="num">'+nDone+'</span>' : '')+(run.length ? ' · ⟳<span class="num">'+run.length+'</span>' : '')+(nBad ? ' · <span class="bad">✗<span class="num">'+nBad+'</span></span>' : '')+'</span><span class="r"><b>'+Math.round(avg*100)+'%</b> · '+right+'</span></div>';
    h += '<div class="grp'+(allIn ? ' all-in' : '')+'"'+(allIn ? ' data-folded="'+(folded ? '1' : '0')+'"' : '')+'>'+foldRow+'<div class="grp-open">'+headHtml+(allIn ? '' : '<div class="gt">'+segs+'</div>')+'<div class="gm gc-grid">'+rowsH+'</div></div></div>';
  }
  return h;
}
/* 模型档位与速度档 */
const SPD = { standard: ['标准速', '1×'], fast: ['1.5× 快速', '1.5×快'], ultrafast: ['极速', '极速'] };
function mparts(m){
  const p = String(m || '').split('·').map((s) => s.trim()).filter(Boolean);
  if (!p.length) return null;
  const sp = SPD[p[p.length - 1]] ? p.pop() : '';
  if (p.length > 1 && /^codex$/i.test(p[0])) p.shift();
  p[0] = p[0].replace(/^gpt-[0-9.]+-/i, '').replace(/^gemini-?/i, '');
  return { base: p.join('·'), sp };
}
function animateFills(){
  const els = document.querySelectorAll('.fill[data-w]');
  els.forEach((el) => { const k = el.dataset.k; el.style.width = (k && PREV[k] != null ? PREV[k] : (k ? 0 : el.dataset.w)) + '%'; });
  void document.body.offsetWidth;
  requestAnimationFrame(() => els.forEach((el) => { el.style.width = el.dataset.w + '%'; if (el.dataset.k) PREV[el.dataset.k] = el.dataset.w; }));
}
/* 蜂群：尖顶六边形 + agy 成员块 + 时间正序聊天留言板 + 底部图例 */
const HEX = 'M12 1.2 L22.4 7.1 L22.4 18.9 L12 24.8 L1.6 18.9 L1.6 7.1 Z';
const SW_ICO = '<svg viewBox="0 0 24 26"><path d="' + HEX + '" fill="none" stroke="currentColor" stroke-width="2.2"/></svg>';
const MINI_HEX_DONE = '<svg class="mini-hex" viewBox="0 0 24 26"><path d="' + HEX + '" fill="var(--sw-live)" fill-opacity=".9" stroke="var(--sw-live)" stroke-width="1.6"/><path d="M7.5 13.5 L10.6 16.6 L16.8 9.6" fill="none" stroke="var(--bg)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
let HXN = 0;
const SWST = {working:'在干', waiting:'待命', done:'已交', killed:'已撤'};
function hexCell(m, extra){
  const id = 'hxc' + (HXN++);
  const st1 = m.role === 'worker' ? (m.done ? 'done' : m.state) : (m.role === 'aux' ? 'aux' : 'queen');
  const p = (m.role === 'queen' || st1 === 'waiting' || m.role === 'aux') ? 0 : Math.max(0, Math.min(1, m.p || 0));
  const h = (26 * p).toFixed(1), y = (26 - 26 * p).toFixed(1);
  const tip = m.nm + ' · ' + (m.role === 'queen' ? '蜂后（协调者）' : m.supervisor ? '监督' : m.role === 'aux' ? '监工' : SWST[st1] || st1) + (m.model ? ' · ' + m.model.replace(/^gemini-/, '') : '') + (m.task ? '\\n' + m.task : '');
  return '<svg class="hx st-' + st1 + ' r-' + m.role + (extra || '') + '" viewBox="0 0 24 26"><title>' + esc(tip) + '</title>' +
    '<defs><clipPath id="' + id + '"><path d="' + HEX + '"/></clipPath></defs>' +
    '<path class="hb" d="' + HEX + '"/>' +
    '<rect class="hf" clip-path="url(#' + id + ')" x="0" width="24" y="' + y + '" height="' + h + '"/>' +
    '<path class="ho" d="' + HEX + '"/>' +
    '<path class="crown" d="M6.8 16.8 H17.2 L18.2 9.8 L14.7 12.6 L12 8.2 L9.3 12.6 L5.8 9.8 Z"/>' +
    '<path class="ck" d="M7.5 13.5 L10.6 16.6 L16.8 9.6"/>' +
    '<path class="cut" d="M5.5 19.5 L18.5 6.5"/>' +
  '</svg>';
}
function fmtSwarmBody(txt){
  return esc(txt)
    .replace(/(#\\d+)/g, '<span class="seq-ref" data-seq-jump="$1">$1</span>')
    .replace(/(@[A-Za-z0-9][\\w-]*)/g, '<span class="mention">$1</span>');
}
/* boost：标签、简要态一句话、展开态子代理表 */
const bstTag = (r) => r.boost ? '<span class="bst" title="agy /boost 编排器">Boost</span>' : '';
const bstType = (s) => String(s.type || '未知').split('Worker')[0];
/* /goal、/run-workflow 活的标签和一句话状态（run_job.ps1 -Goal / -Workflow；记录里 goal / workflow = true） */
const modeTag = (r) => r.mode === 'goal' ? '<span class="bst md-goal" title="agy /goal：持续迭代、自检，直到任务单验收标准全部满足才停">Goal</span>'
  : r.mode === 'workflow' ? '<span class="bst md-wf" title="agy /run-workflow：写 Python 脚本编排子代理（parallel / pipeline），子代理按 schema 交结果">Workflow</span>' : '';
function modeShort(r){
  if (r.mode === 'goal') {
    const met = r.goalMet || (r.tx && r.tx.goalMet);
    if (r.status === 'running') return met ? '已判达成，收尾中' : (r.tx && r.tx.goalPings ? '自检第 ' + (r.tx.goalPings + 1) + ' 轮' : '朝目标推进');
    return met ? '目标达成' : '未确认达成';
  }
  if (r.mode === 'workflow') {
    if (r.status === 'running') return '编排子代理';
    return r.wfDenied ? '工作流被拦（无人值守不能确认）' : '';
  }
  return '';
}
function bstShort(r){
  const B = r.boost; if (!B) return '';
  if (B.routine === 'solo') return '自做';
  if (B.routine === 'deciding') return '判断中';
  const subs = B.subs || [];
  const w = subs.filter((s) => s.state === 'working');
  const s = w[w.length - 1] || subs[subs.length - 1];
  return s ? (s.role === '验证' ? '验证 ' : '委派 ') + bstType(s) : '委派';
}
function bstBlock(r){
  const B = r.boost; if (!B) return '';
  const subs = B.subs || [];
  const RT = {solo: '自己做（Solo）', delegation: '委派子代理', deciding: '判断中'};
  const ST = {working: '在干', waiting: '待命', done: '已交'};
  const kind = kindOfTask(r);
  const mainAv = avHtml('hachimi', stateOfTask(r), AV_SZ.small, {anim: r.status === 'running', title: '主代理 · 哈基米', kind});
  return '<div class="bst-list"><div class="bst-hd">' + mainAv + bstTag(r) + '<span>' + (RT[B.routine] || B.routine) + (subs.length ? ' · <span class="num">' + subs.length + '</span> 个子代理' : '') + '</span></div>' +
    subs.map((s, idx) => {
      const cid = boostSubChar(s, idx), sst = stateOfSub(s);
      const av = avHtml(cid, sst, AV_SZ.small, {anim: r.status === 'running' && s.state === 'working', dim: s.state === 'waiting', title: (AV_CHARS[cid] ? AV_CHARS[cid].name : cid) + ' · ' + (ST[s.state] || s.state), kind});
      return '<div class="bst-row" title="' + esc(s.conv || '') + '">' + av + '<span class="bn">' + esc(bstType(s)) + '</span><span class="br">' + esc(s.role || '') + ' · ' + (ST[s.state] || s.state) + '</span><span class="bs"><span class="num">' + (s.steps || 0) + '</span> 步</span><span class="bd">' +
        esc(s.doing || ((s.edits || []).length ? '改 ' + s.edits.slice(0, 3).join('、') + (s.edits.length > 3 ? ' 等' : '') : '')) + '</span></div>';
    }).join('') + '</div>';
}
function hexLegend(){
  const items = [
    ['蜂后', 'queen', 'posting', {}],
    ['在干', 'ne', 'coding', {}],
    ['待命', 'o', 'queued', {dim: true}],
    ['已交', 'c', 'done', {}],
    ['撤掉', 'h', 'killed', {}],
    ['监工', 'ar', 'reading', {}],
  ];
  return '<div class="hex-legend">' + items.map(([lb, cid, sid, opt]) => '<span class="lg-item">' + avHtml(cid, sid, AV_SZ.small, opt) + '<span>' + lb + '</span></span>').join('') + '</div>';
}
function hiveBlock(r, running, el, head){
  const H = r.hive; if (!H) return '';
  const kind = kindOfTask(r);
  const queen = queenMeta(r);
  if (H.forming) {
    const strip = '<div class="hive-strip"><div class="hv-forming">' +
      (head ? '' : avHtml(queenAvatar(queenModelOf(r)), 'reading', AV_SZ.small, {anim: running, title: '蜂后（协调者）· 读任务单', kind})) +
      '<span>蜂群组建中：协调者在读任务单、拆分工</span></div>' +
      '<span class="hv-sum brief-only">' + (running ? '已跑 ' : '用时 ') + '<span class="num" data-el="' + r.startMs + '" data-run="' + (running ? 1 : 0) + '" data-short="1" data-nopfx="1">' + durShort(el) + '</span></span></div>';
    if (head) return '<div class="hive"><div class="bc-head">' + head.av + '<div class="bc-head-body">' + head.r1 + strip + '</div></div>' + queen + head.sub + '</div>';
    return '<div class="hive">' + strip + queen + '</div>';
  }
  const rmap = swarmRoles(H.members);
  const memberAv = (m, size, extraCls) => {
    const cid = swarmCharOf(m.nm, rmap);
    const stM = stateOfMember(m);
    const stLbl = m.role === 'queen' ? '蜂后（协调者）' : m.supervisor ? '监督' : m.role === 'aux' ? '监工' : (m.done ? '已交' : (SWST[m.state] || m.state));
    const model = m.role === 'queen' ? queenModelLabel(m.model) : (m.model || '').replace(/^gemini-/, '');
    const tip = m.nm + '（' + (AV_CHARS[cid] ? AV_CHARS[cid].name : cid) + '）· ' + stLbl + (model ? ' · ' + model : '') +
      (m.role === 'queen' && r.queenWhy ? '\\n' + r.queenWhy : '') + (m.doing ? '\\n' + m.doing : m.task ? '\\n' + m.task : '');
    const isAct = running && ((m.state === 'working' && !m.done) || m.stale);
    const isDim = m.state === 'waiting' && !m.done && m.role !== 'queen';
    return avHtml(cid, stM, size, {anim: isAct, dim: isDim, cls: extraCls || '', title: tip, kind, model: m.model});
  };
  const maxStack = 5;
  const cells = H.members.map((m, i) => memberAv(m, AV_SZ.small, i >= maxStack ? 'exp-only' : '')).join('') +
    (H.members.length > maxStack ? '<span class="av-more brief-only" title="还有 ' + (H.members.length - maxStack) + ' 位成员">+' + (H.members.length - maxStack) + '</span>' : '');
  const lastPostMs = H.posts.length ? Math.max(...H.posts.map((p) => p.ms || 0)) : 0;
  const stale = running && !H.nWorking && lastPostMs && (now() - lastPostMs > 15 * 60000);
  const briefSum = '<span class="hv-sum brief-only">' +
    (running ? '<span class="live-dot' + (stale ? ' stale' : '') + '"></span><b><span class="num">' + H.nWorking + '</span> 在干</b> · ' : '') +
    '<span class="num">' + H.nDone + '/' + H.N + '</span> 交' + (lastPostMs ? ' · <span class="num">' + clock(lastPostMs) + '</span>' : '') + '</span>';
  const openSum = '<span class="hv-sum exp-only"><span class="num"><b>' + H.nDone + '</b>/' + H.N + '</span> 交 · 留言 <span class="num">' + H.nPosts + '</span></span>';
  let more = '';
  if (H.title || H.goal) more += '<div class="hv-goal">' + esc(H.title) + (H.goal ? ' — ' + esc(H.goal) : '') + '</div>';
  const qm = (H.members.find((m) => m.role === 'queen') || {}).model;
  const rankM = (m) => m.role === 'queen' ? 0 : m.state === 'killed' ? 4 : (m.state === 'working' && !m.done) ? 1 : m.done ? 2 : m.role === 'aux' ? 3.5 : 3;
  const sorted = H.members.slice().sort((a, b) => (rankM(a) - rankM(b)) || a.nm.localeCompare(b.nm));
  const nKilled = sorted.filter((m) => m.state === 'killed').length;
  const showKilled = (st.swKilled && Object.prototype.hasOwnProperty.call(st.swKilled, r.name)) ? !!st.swKilled[r.name] : !running;
  more += '<div class="sw-sec-bar"><span>成员 <b>' + H.members.length + '</b>' + (qm && !r.queen ? ' · <span class="num">' + esc(qm.replace(/^gemini-/, '')) + '</span>' : '') + '</span>' +
    '<button class="sw-switch' + (showKilled ? ' on' : '') + '" data-sw-killed="' + esc(r.name) + '"><span class="sw-track"></span><span>显示已撤 (<span class="num">' + nKilled + '</span>)</span></button></div>' +
    '<div class="sw-members">' + sorted.map((m) => {
      const killed = m.state === 'killed';
      const roleBits = [m.role === 'queen' ? '蜂后' : m.supervisor ? '监督' : m.role === 'aux' ? '监工' : killed ? (m.done ? '已交 · 已撤' : '已撤') : m.done ? '已交' : (m.state === 'working' ? '工人' : '工人 · 待命')];
      if (m.model && (r.queen || m.model !== qm)) roleBits.push(m.role === 'queen' ? queenModelLabel(m.model) : m.model.replace(/^gemini-/, ''));
      if (m.task && m.state === 'working' && !m.done) roleBits.push(m.task);
      const statsPlain = [m.steps ? m.steps + ' 步' : '', m.nPost ? '发帖 ' + m.nPost : '', m.nEdit ? '改 ' + m.nEdit + ' 个文件' : '', (!m.doing && m.task) ? m.task : ''].filter(Boolean).join(' · ');
      const statsHtml = [m.steps ? '<span class="num">' + m.steps + '</span> 步' : '', m.nPost ? '发帖 <span class="num">' + m.nPost + '</span>' : '', m.nEdit ? '改 <span class="num">' + m.nEdit + '</span> 个文件' : '', (!m.doing && m.task) ? esc(m.task) : ''].filter(Boolean).join(' · ');
      return '<div class="sw-m' + (killed ? ' is-killed' + (showKilled ? '' : ' is-hidden') : '') + '">' +
        '<div class="sw-m-wrap">' + memberAv(m, AV_SZ.small) + '<div class="sw-m-body">' +
        '<div class="sw-m-r1"><span class="sw-m-nm">' + esc(m.nm) + '</span>' +
        '<span class="sw-m-role' + (m.role === 'queen' && queenAvatar(m.model) === 'claude' ? ' sw-queen-label is-claude' : '') +
        '" title="' + esc(roleBits.join(' · ') + (m.role === 'queen' && r.queenWhy ? '\\n' + r.queenWhy : '')) + '">' + esc(roleBits.join(' · ')) + '</span>' +
        (m.role === 'worker' ? '<span class="sw-m-pct">' + Math.round((m.p || 0) * 100) + '%</span>' : '') + '</div>' +
        (statsHtml ? '<div class="sw-m-r2" title="' + esc(statsPlain) + '">' + statsHtml + '</div>' : '') +
        (m.doing && !killed ? '<div class="sw-m-r3"><span class="shimmer-text" title="' + esc(m.doing) + '">' + esc(m.doing) + '</span></div>' : '') +
        '</div></div></div>';
    }).join('') + '</div>';
  if (H.posts.length) {
    /* 留言板按时间正序（最新在最下），默认显示最近 4 条，超过 4 条可展开至全部缓存帖 */
    const asc = H.posts.slice().reverse();
    const showAllP = !!(st.swPosts && st.swPosts[r.name]);
    const shown = (!showAllP && asc.length > 4) ? asc.slice(-4) : asc;
    const moreBtn = asc.length > 4
      ? '<button class="sw-earlier" data-sw-posts="' + esc(r.name) + '">' + (showAllP ? '收起至最近 4 条 ▴' : '↑ 查看更早 ' + (asc.length - 4) + ' 条（最近 <b>' + asc.length + '</b> / 共 ' + H.nPosts + '）') + '</button>'
      : '';
    more += '<div class="sw-sec-bar"><span>留言板 · 最近 <b>' + shown.length + '</b> / 共 <span class="num">' + H.nPosts + '</span></span></div>' + moreBtn +
      '<div class="sw-board">' + shown.map((p, idx) => {
        const prev = idx > 0 ? shown[idx - 1] : null;
        const grouped = prev && prev.from === p.from && Math.abs((p.ms || 0) - (prev.ms || 0)) < 600000;
        const toHtml = p.to && p.to.length ? '<span class="sw-msg-to">→ ' + p.to.map((x) => '<span class="mention">@' + esc(x) + '</span>').join(' ') + '</span>' : '';
        const pCid = swarmCharOf(p.from, rmap);
        const pAv = avHtml(pCid, p.done ? 'done' : 'posting', AV_SZ.small, {cls: 'sw-msg-av', title: p.from + '（' + (AV_CHARS[pCid] ? AV_CHARS[pCid].name : pCid) + '）', kind});
        const body = '<div class="sw-msg-bd" title="' + esc(p.text) + '">' + fmtSwarmBody(p.text) + '</div>';
        return '<div class="sw-msg' + (p.done ? ' is-done' : '') + (grouped ? ' is-grouped' : '') + '" data-seq="#' + p.seq + '">' +
          (grouped ? body : '<div class="sw-msg-wrap">' + pAv + '<div class="sw-msg-body"><div class="sw-msg-hd"><span class="sw-msg-author">' + esc(p.from) + '</span>' + toHtml +
            '<span class="sw-msg-right">' + (p.done ? '<span class="sw-done-mk">DONE</span>' : '') + '<span>#' + p.seq + '</span><span>' + (p.ms ? clockS(p.ms) : '') + '</span></span></div>' + body + '</div></div>') +
          '</div>';
      }).join('') + '</div>';
  }
  const strip = '<div class="hive-strip"><div class="hive-cells">' + cells + '</div>' + briefSum + openSum + '</div>';
  if (head) return '<div class="hive"><div class="bc-head">' + head.av + '<div class="bc-head-body">' + head.r1 + strip + '</div></div>' + queen + head.live + head.sub + '<div class="hive-more">' + more + '</div></div>';
  return '<div class="hive">' + strip + queen + '<div class="hive-more">' + more + '</div></div>';
}
function agyUsageHtml(usage){
  if (!usage) return '';
  const val = (label, percent) => '<span class="agy-quota-value">' + label + ' <b class="num">' + percent +
    '%</b><span class="agy-quota-track" aria-hidden="true"><i style="width:' + percent + '%"></i></span></span>';
  const row = (label, limits, low) => limits ? '<div class="agy-usage-row' + (low ? ' is-low' : '') + '">' +
    '<b>' + label + '</b>' + val('周剩余', limits.week) + val('5 小时剩余', limits.fiveHours) +
    '<time datetime="' + new Date(usage.at).toISOString() + '">刷新 ' + day(usage.at) + clock(usage.at) + '</time>' +
    (low ? '<span>下个蜂群蜂后会用 Neon</span>' : '') + '</div>' : '';
  return row('Gemini', usage.gemini, false) + row('Claude+GPT', usage.claudeGpt, usage.claudeLow);
}
/* 模型短名：卡片说明行只放一个词，全名进悬停提示。claude-opus-5-5-high → Opus，gpt-6.2-sol → Sol，4-neon-xhigh → Neon */
function shortModel(base){
  const full = String(base || '');
  const toks = full.toLowerCase().replace(/^(?:gemini|gpt|claude|openai|anthropic|google)[-/]/, '').split(/[-_/\\s·]+/)
    .filter((t) => t && !/^v?\\d+(?:\\.\\d+)*$/.test(t) && !/^(?:x?high|medium|low|minimal|max|standard|fast|preview|latest)$/.test(t));
  const w = toks[0] || full;
  return w ? w[0].toUpperCase() + w.slice(1) : '';
}
/* 空状态引导卡：一个任务都没有时（新装、或 36 小时内没派活），哈基米“空闲”打盹 + 三步上手 */
function onboardHtml(){
  const dir = data.jobsDirSetting;
  const cmds = [
    ['Gemini', 'powershell -NoProfile -File .\\\\run_job.ps1 -Name demo -Task .\\\\task.md'],
    ['GPT / Codex', 'python run_codex_job.py --name demo --task task.md'],
  ];
  const cmdRow = ([who, cmd]) => '<div class="onb-cmd"><span class="onb-who">' + esc(who) + '</span><code>' + esc(cmd) + '</code>' +
    '<button class="onb-copy" data-act="copy" data-text="' + esc(cmd) + '" title="复制命令">复制</button></div>';
  return '<div class="onb">' +
    '<div class="onb-hd">' + avHtml('hachimi', 'idle', AV_SZ.head, {anim: true, title: '哈基米在等第一单'}) +
      '<div class="onb-ttl"><b>还没有任务</b><span>派出第一单后，进度会显示在这里</span></div></div>' +
    '<ol class="onb-steps">' +
      '<li><span class="onb-n">1</span><div><b>设置任务目录</b><span class="onb-sub">' +
        (dir ? '当前：<code>' + esc(dir) + '</code>' : '未设置，暂用扩展目录下的 jobs') + '</span>' +
        '<button class="onb-btn" data-act="openSettings">打开设置</button></div></li>' +
      '<li><span class="onb-n">2</span><div><b>在仓库目录派第一单</b><span class="onb-sub">先写一份 task.md，再复制下面任意一行到终端</span>' +
        cmds.map(cmdRow).join('') + '</div></li>' +
      '<li><span class="onb-n">3</span><div><b>回来看面板</b><span class="onb-sub">每 5 秒自动刷新，不用手动点</span></div></li>' +
    '</ol>' +
    '<div class="onb-ft">详细说明见仓库里的 README</div>' +
  '</div>';
}
function render(){
  HXN = 0;
  const rows = data.rows;
  const c = (k) => rows.filter(FILTER[k]).length;
  const runRows = rows.filter(FILTER.running);
  const runV = new Set(runRows.map(vendOf));
  const topDot = !runRows.length ? 'dot' : 'dot run-ink';
  const failNow = rows.filter((r) => r.status === 'error').length;
  document.getElementById('top').innerHTML =
    '<span class="stat-item"><span class="' + topDot + '"></span>运行中 <b>' + runRows.length + '</b></span>' +
    '<span class="stat-item"><span class="stat-chk">✓</span>已交 <b>' + c('done') + '</b></span>' +
    '<span class="stat-item"><span class="dot' + (failNow ? ' bad' : '') + '"></span>失败 <b>' + failNow + '</b></span>' +
    '<span class="upd"><span class="num">' + clock(data.now) + '</span> 更新<button class="icon-btn" title="刷新" data-act="refresh">⟳</button></span>';
  /* 开机时刻只留一行小字，解释放到悬停提示里（别人第一眼看不懂“判中断”） */
  document.getElementById('boot').innerHTML = data.bootMs ? '<span class="boot-t" title="开机前开工、仍标着“运行中”的任务，会被判为中断（电脑重启后那些进程已经不在了）">开机 <span class="num">' + day(data.bootMs) + clock(data.bootMs) + '</span></span>' : '';
  document.getElementById('agy-usage').innerHTML = agyUsageHtml(data.usage);
  const forecast = data.forecast, footer = document.getElementById('forecast');
  const tuned = forecast && forecast.last;
  const when = tuned ? new Date(tuned.at) : null;
  const md = when ? String(when.getMonth() + 1).padStart(2, '0') + '-' + String(when.getDate()).padStart(2, '0') : '';
  const errors = tuned && tuned.holdout;
  const fmtError = (x) => Number.isFinite(x) ? x.toFixed(2) : '—';
  footer.title = tuned ? JSON.stringify(tuned, null, 2) : '';
  footer.textContent = forecast ? '推测参数：第 ' + forecast.version + ' 版' + (when ? ' · 上次重调 ' + md + ' ' + clock(+when) : ' · 尚未重调') +
    (errors ? ' · 留出集误差 ' + fmtError(errors.old?.score) + ' → ' + fmtError(errors.candidate?.score) + ' 分' : '') +
    (tuned?.status === 'rejected' ? ' · 保留现参数' : tuned?.status === 'failed' ? ' · 重调失败' : '') : '';
  const tabs = [['all','全部'],['running','运行中'],['done','已交'],['error','失败']];
  document.getElementById('tabs').innerHTML = tabs.map(([k, l]) => { const n = c(k); return '<button class="tab' + (st.filter === k ? ' on' : '') + '" data-filter="' + k + '">' + l + (n ? '<span class="cnt">' + n + '</span>' : '') + '</button>'; }).join('');
  const list = rows.filter(FILTER[st.filter] || FILTER.all);
  let h = data.note ? '<div class="note">' + esc(data.note) + '</div>' : '';
  if (st.filter === 'all' || st.filter === 'running') h += groups(rows);
  if (!list.length) h += rows.length ? '<div class="empty">这一栏没有任务</div>' : onboardHtml();
  for (const r of list) {
    const running = r.status === 'running';
    const vend = vendOf(r);
    const brief = !(st.exp && st.exp[r.name]);
    const el = running ? now() - r.startMs : (r.endMs || r.startMs) - r.startMs;
    const lastAct = r.codexText ? r.lastEventMs || (r.stuck ? r.startMs : 0) : Math.max(r.logMs || 0, (r.tx && r.tx.lastMs) || 0);
    const quiet = running && lastAct ? now() - lastAct : 0;
    const isThink = running && r.tx && r.tx.phase === 'think' && quiet >= 60000 && !r.stuck;
    const title = cleanTitle(r.title) || r.name;
    const mp = mparts(r.model);
    const showSeg = r.seg && (running || r.codexText);
    const S = showSeg ? r.seg : null;
    const W = S ? (S.W || [25, 60, 12, 3]) : null;
    const NM = S ? (S.NM || ['读材料', '改文件', '写记录', '收尾']) : null;
    const EI = S ? (S.EI != null ? S.EI : S.NM ? 2 : 1) : 1;
    const weightTotal = W ? W.reduce((a, b) => a + b, 0) : 0;
    const segFill = (i) => r.codexText || S.estimated ? Math.max(0, Math.min(1, (S.pct * weightTotal - W.slice(0, i).reduce((a, b) => a + b, 0)) / wAt(W, i))) : S.stage > i ? 1 : S.stage < i ? 0 : S.inSeg;
    const wAt = (arr, i) => arr[i] || 1;
    const statsParts = [];
    if (isThink) statsParts.push('<span class="st-live">长考中 · <span class="num">' + dur(quiet) + '</span>' + (r.sig && r.sig.outSinceRead ? ' · <span class="num">+' + kfmt(r.sig.outSinceRead) + '</span> tok' : '') + '</span>');
    else if (running && lastAct) statsParts.push(quiet < 90000 ? '<span class="st-live">活跃 <span class="num">' + ago(quiet) + '</span></span>' : r.stuck ? '<span class="st-bad">可能卡住 · 静 <span class="num">' + durShort(quiet) + '</span></span>' : '<span class="st-warn">安静 <span class="num">' + durShort(quiet) + '</span></span>');
    if (r.round > 1) statsParts.push('<span>返工第 <span class="num">' + r.round + '</span> 轮</span>');
    if (r.died) statsParts.push('<span class="st-bad">已中断</span>');
    if (r.tx) statsParts.push('<span title="会话 ' + esc(r.tx.conv) + '">' + (running ? '上下文 <span class="num">' + kfmt(r.tx.ctx) + '</span> · 输出 <span class="num">' + kfmt(r.tx.out) + '</span>' : '读 <span class="num">' + r.tx.nRead + '</span> · 改 <span class="num">' + r.tx.nEditFiles + '</span> 文件（<span class="num">' + r.tx.nEditOps + '</span> 次）· 输出 <span class="num">' + kfmt(r.tx.out) + '</span>') + '</span>');
    if (r.tokens) statsParts.push('<span class="num">' + Math.round(r.tokens / 1000) + 'k tok</span>');
    if (r.hasRecord) statsParts.push('<span>✓ 已写' + (r.round > 1 ? '本轮' : '') + '完成记录</span>');
    else if (r.task) statsParts.push('<span class="st-dim">尚无完成记录</span>');
    let expProg = !r.hive ? oldProg(r) : '';
    if (showSeg && !r.hive) {
      const segs = W.map((w, i) => '<div class="sg' + (S.stage === i ? ' cur' : '') + '" style="flex:' + w + '"><span class="fill" data-k="s:' + esc(r.name) + i + '" data-w="' + (segFill(i) * 100).toFixed(1) + '"></span></div>').join('');
      const labs = NM.map((n, i) => '<span class="' + (i === S.stage ? 'cur' : i < S.stage ? 'past' : '') + '">' + (i < S.stage ? '✓ ' : '') + n + (i === EI ? (r.sig && r.sig.targetN ? ' ' + r.sig.targetDone + '/' + (r.sig.targetN - (r.sig.targetSoft || 0)) : r.nTargets ? ' ' + r.nEdited + '/' + r.nTargets : r.prog ? ' ' + r.prog.done + '/' + r.prog.total : '') : '') + '</span>').join('<span class="arr">›</span>');
      const bits = [];
      if (r.calls != null) bits.push('调用 ' + r.calls + ' 次' + (r.tx ? '' : ' · ' + r.turns + ' 轮'));
      if (r.editMs) bits.push('已改 ' + r.nEdited + ' 文件（' + clock(r.editMs) + '）'); else if (r.nTargets && !r.nEdited) bits.push('还没动文件');
      if (S.why) bits.push(S.why);
      if (r.refMs) bits.push('上轮 ' + dur(r.refMs)); else if (r.learnMs) bits.push('历史估 ' + dur(r.learnMs)); else if (r.fallbackMs) bits.push((r.refName ? '参照 ' + r.refName + ' ' : '近期中位 ') + dur(r.fallbackMs));
      if (r.codexText) {
        const a = r.activityStats || {};
        if (r.legacyLog) bits.push('旧格式日志');
        if (a.commands != null) bits.push('命令 ' + a.commands + ' 次（失败 ' + a.commandsFailed + '）');
        if (a.turns != null) bits.push('回合 ' + a.turns);
        if (a.filesChangedCount != null) bits.push('改文件 ' + a.filesChangedCount);
        if (!r.legacyLog) bits.push('输入/缓存/输出/推理 ' + [a.tokensIn, a.tokensCached, a.tokensOut, a.tokensReasoning].map(codexTok).join('/') + ' tok');
      }
      expProg = '<div class="exp-segs"><div class="seg-bar">' + segs + '</div><div class="seg-labs">' + labs + '</div>' +
        (bits.length ? '<div class="seg-why" title="' + esc(bits.join(' · ')) + '">' + esc(bits.join(' · ')) + '</div>' : '') +
        (r.prog && r.prog.last ? '<div class="seg-why">最近完成：' + esc(r.prog.last) + '</div>' : '') + '</div>' +
        nowline(r) + intent(r) + timeline(r) + feed(r) + files(r);
    }
    const commonTail = (r.error ? '<div class="err">' + esc(r.error) + '</div>' : '') +
      (r.lastLog && !(running && r.tx) ? '<div class="log" title="' + esc(r.lastLog) + '"><span>' + (r.logMs ? clock(r.logMs) : '') + '</span>' + esc(r.lastLog) + '</div>' : '') +
      (r.command ? '<details class="cmd-fold"' + (st.open && st.open[r.name] ? ' open' : '') + ' data-name="' + esc(r.name) + '"><summary>命令</summary><pre>' + esc(r.command) + '</pre></details>' : '') +
      '<div class="actions">' +
        (r.task ? '<button class="btn primary" data-act="openTask" data-task="' + esc(r.taskPath || r.task) + '">打开任务单</button>' : '') +
        (r.hasLog ? '<button class="btn" data-act="openLog" data-name="' + esc(r.name) + '">日志</button>' : '') +
        (r.command ? '<button class="btn" data-act="copy" data-text="' + esc(r.command) + '">复制命令</button>' : '') +
      '</div>';
    if (!running) {
      /* 已交 / 收尾报错 / 失败 / 已续做 / 已交蜂群 */
      const stSym = r.status === 'done' ? '✓' : r.status === 'warn' ? '<span class="dot warn"></span>' : r.status === 'error' ? '<span class="dot bad"></span>' : r.status === 'retried' ? '<span class="dot retried"></span>' : '<span class="dot"></span>';
      const cid = charOfTask(r), cst = stateOfTask(r);
      const avModel = r.hive ? queenModelOf(r) : r.model;
      const av14 = avHtml(cid, cst, AV_SZ.small, {title: AV_CHARS[cid] ? AV_CHARS[cid].name : cid, kind: kindOfTask(r), model: avModel});
      const avExp = avHtml(cid, cst, AV_SZ.small, {cls: 'bc-head-av', data: ' data-toggle="' + esc(r.name) + '"', title: (AV_CHARS[cid] ? AV_CHARS[cid].name : cid) + ' · 点击收起', kind: kindOfTask(r), model: avModel});
      const endT = r.endMs || r.startMs;
      const midTag = r.hive && !r.hive.forming ? '<span class="lc-sub"><span class="num">' + r.hive.nDone + '/' + r.hive.N + '</span> 交</span>'
        : r.status === 'warn' ? '<span class="lc-warn">收尾报错</span>'
        : r.status === 'retried' ? '<span class="lc-ret">已续做</span>'
        : (r.status === 'error' || r.status === 'unknown') && r.error ? '<span class="lc-err" title="' + esc(r.error) + '">' + esc(r.error) + '</span>' : '';
      const oneRow = '<div class="one-row brief-only" data-toggle="' + esc(r.name) + '" title="' + esc(title) + '（点击展开）">' +
        '<span class="st-sym">' + stSym + '</span>' +
        '<span class="vm-slot">' + av14 + '</span>' +
        '<span class="lc-title">' + esc(title) + '</span>' + bstTag(r) + modeTag(r) + (modeShort(r) ? '<span class="lc-sub md-st' + (r.mode === 'goal' && r.goalMet ? ' ok' : ' warn') + '">' + esc(modeShort(r)) + '</span>' : '') + midTag +
        '<span class="lc-num"><span class="lc-dur">' + dur(el) + '</span><span class="lc-sep">·</span><span class="lc-at">' + day(endT) + clock(endT) + '</span></span></div>';
      const expHd = '<div class="bc-head exp-only">' + avExp + '<div class="bc-head-body">' +
        '<div class="bc-r1" data-toggle="' + esc(r.name) + '" title="点击收起">' +
        (r.hive ? '<span class="sw-tag">' + SW_ICO + '蜂群' + (r.hive.N ? ' · <span class="num">' + r.hive.N + '</span> 工' : '') + '</span>' : '') +
        '<span class="bc-title">' + esc(title) + '</span><span class="exp-st">' + esc(LABEL[r.status] || r.status) + (r.retriedBy ? ' → <span class="num">' + esc(r.retriedBy) + '</span>' : '') + '</span></div>' +
        '<div class="exp-meta">' + (r.hive ? '' : '<span class="v-lbl">' + vName(vend) + '</span><span class="sep">·</span>') +
        (mp ? '<span class="num">' + esc(mp.base) + '</span>' + (mp.sp ? '<span class="sep">·</span><span class="spd-tag ' + mp.sp + '">' + (mp.sp === 'standard' ? '' : '⚡') + SPD[mp.sp][0] + '</span>' : '') + '<span class="sep">·</span>' : '') +
        '<span class="nw"><span class="num">' + day(r.startMs) + clock(r.startMs) + '</span> 开工</span><span class="sep">·</span><span class="nw">用时 <span class="num">' + dur(el) + '</span></span></div>' +
        '<div class="exp-submeta"><span class="job-id">' + esc(r.name) + '</span><span class="fold-btn" data-toggle="' + esc(r.name) + '">收起 ▴</span></div>' +
        '</div></div>';
      h += '<div class="card s-' + r.status + ' v-' + vend + ' ch-' + charOfTask(r) + (r.hive ? ' is-hive' : '') + ' is-one' + (brief ? ' brief' : '') + '" id="c-' + esc(r.name) + '">' +
        oneRow + (r.hive ? queenMeta(r, 'brief-only') : '') + expHd + '<div class="exp-only">' +
        (statsParts.length && !r.hive ? '<div class="exp-stat">' + statsParts.join('<span class="sep">·</span>') + '</div>' : '') +
        (r.hive ? hiveBlock(r, false, el) : bstBlock(r) + expProg) + commonTail + (r.hive && !r.hive.forming ? hexLegend() : '') + '</div></div>';
      continue;
    }
    if (r.hive) {
      /* 运行中蜂群卡（简要 + 展开：Live 1px 实线直角标签 + 38px 成员块 + 时间正序留言板 + 底部图例） */
      const H = r.hive;
      const lastP = H.posts.length ? Math.max(...H.posts.map((p) => p.ms || 0)) : 0;
      const stale = !H.forming && !H.nWorking && lastP && (now() - lastP > 15 * 60000);
      const nKilled = H.members.filter((m) => m.state === 'killed').length;
      const nDoneActive = H.members.filter((m) => m.role === 'worker' && m.done && m.state !== 'killed').length;
      const liveBits = ['<b><span class="num">' + H.nWorking + '</span> 在干</b>'];
      if (H.nWaiting) liveBits.push('<span class="num">' + H.nWaiting + '</span> 待命');
      if (nDoneActive) liveBits.push('<span class="num">' + nDoneActive + '</span> 已交');
      if (nKilled) liveBits.push('<span class="num">' + nKilled + '</span> 已撤');
      const liveBar = !H.forming
        ? '<div class="sw-live-bar exp-only' + (stale ? ' stale' : '') + '"><span class="live-lbl">Live</span><span>' + liveBits.join(' · ') + '</span><span class="sw-last">' + (lastP ? '最后发帖 <span class="num">' + clock(lastP) + '</span> · ' : '') + '<span class="fold-btn" data-toggle="' + esc(r.name) + '">收起 ▴</span></span></div>'
        : '';
      const subMeta = '<div class="exp-submeta exp-only"><span class="job-id is-text"><span class="num">' + esc(r.name) + '</span> · <span class="num">' + clock(r.startMs) + '</span> 开工 · 已跑 <span class="num" data-el="' + r.startMs + '" data-run="1" data-nopfx="1">' + dur(el) + '</span>' + (S && S.eta > 0 ? ' / 还要 <span class="num">' + durShort(S.eta) + '</span>' : '') + '</span>' + (H.forming ? '<span class="fold-btn" data-toggle="' + esc(r.name) + '">收起 ▴</span>' : '') + '</div>';
      const qAv20 = avHtml(queenAvatar(queenModelOf(r)), stateOfTask(r), AV_SZ.head, {anim: true, cls: 'bc-head-av',
        data: ' data-toggle="' + esc(r.name) + '"', title: '蜂后' + (r.queenWhy ? ' · ' + r.queenWhy : '') + ' · 点击展开/收起', kind: kindOfTask(r), model: queenModelOf(r)});
      const r1Sw = '<div class="bc-r1" data-toggle="' + esc(r.name) + '" title="' + (brief ? '点击展开细节' : '点击收起') + '"><span class="sw-tag">' + SW_ICO + '<span class="exp-only">蜂群' + (H.N ? ' · <span class="num">' + H.N + '</span> 工' : '') + '</span></span><span class="bc-title">' + esc(title) + '</span>' + (S ? '<span class="bc-pct">' + Math.round(S.pct * 100) + '<small>%</small></span>' : '') + '</div>';
      h += '<div class="card s-running v-' + vend + ' ch-' + charOfTask(r) + ' is-hive' + (r.stuck ? ' is-stuck' : '') + (brief ? ' brief' : '') + '" id="c-' + esc(r.name) + '">' +
        hiveBlock(r, true, el, {av: qAv20, r1: r1Sw, live: liveBar, sub: subMeta}) + forecastMeta(S) +
        '<div class="exp-only">' + commonTail + (!H.forming ? hexLegend() : '') + '</div></div>';
      continue;
    }
    /* 普通运行中卡：68px 卡头头像进相框、删标题前圆点、贴底 2px 分段轨 */
    const cidRun = charOfTask(r), cstRun = stateOfTask(r);
    const av20 = avHtml(cidRun, cstRun, AV_SZ.head, {anim: true, cls: 'bc-head-av', data: ' data-toggle="' + esc(r.name) + '"', title: (AV_CHARS[cidRun] ? AV_CHARS[cidRun].name : cidRun) + ' · 点击展开/收起', kind: kindOfTask(r), model: r.model});
    const stgTxt = S ? stageLabel(S, NM) + (r.codex && Array.isArray(r.codex.items) && r.prog ? ' ' + r.prog.done + '/' + r.prog.total + ' 张' : r.prog && r.prog.total ? ' ' + r.prog.done + '/' + r.prog.total : '') : '';
    const actRight = r.stuck ? '<span class="act-right bad">可能卡住 · 静<span class="num">' + durShort(quiet) + '</span></span>'
      : isThink ? '<span class="act-right think">长考中 <span class="num">' + durShort(quiet) + '</span></span>'
      : lastAct ? '<span class="act-right">' + (quiet < 90000 ? '活跃 <span class="num">' + ago(quiet) + '</span>' : '安静 <span class="num">' + durShort(quiet) + '</span>') + '</span>' : '';
    const pEdge = S ? '<div class="p-edge brief-only">' + W.map((w, i) => '<span class="ps' + (i < S.stage ? ' past' : '') + '" style="flex:' + w + '"><span class="fill" data-k="b:' + esc(r.name) + i + '" data-w="' + (segFill(i) * 100).toFixed(1) + '"></span></span>').join('') + '</div>' : '';
    const hasEta = !!(S && S.eta > 0);
    const r2Brief = '<div class="bc-r2 brief-only"><span class="v-lbl">' + vName(vend) + '</span>' +
      /* boost 卡简要态省掉模型名（展开可见），把宽度让给“委派 DeepCoder” */
      (mp && !r.boost ? '<span class="sep">·</span><span class="m2 m-short" title="' + esc(mp.base) + '">' + esc(shortModel(mp.base)) + '</span>' + (mp.sp && mp.sp !== 'standard' ? '<span class="sep">·</span><span class="spd-tag ' + mp.sp + '">⚡' + SPD[mp.sp][1] + '</span>' : '') : '') +
      (r.boost ? '<span class="sep">·</span>' + bstTag(r) + '<span class="m2">' + esc(bstShort(r)) + '</span>' : '') +
      (modeTag(r) ? '<span class="sep">·</span>' + modeTag(r) + '<span class="m2">' + esc(modeShort(r)) + '</span>' : '') +
      (stgTxt ? '<span class="sep">·</span><span class="m2">' + esc(stgTxt) + '</span>' : '') +
      '<span class="sep">·</span><span class="tm">' + (hasEta ? '' : '已跑 ') + '<span class="num" data-el="' + r.startMs + '" data-run="1" data-short="1" data-nopfx="1">' + durShort(el) + '</span>' + (hasEta ? '/剩<span class="num">' + durShort(S.eta) + '</span>' : '') + '</span>' +
      actRight + '</div>';
    const expHead = '<div class="exp-meta exp-only"><span class="v-lbl">' + vName(vend) + '</span>' +
      (mp ? '<span class="sep">·</span><span class="num">' + esc(mp.base) + '</span>' + (mp.sp ? '<span class="sep">·</span><span class="spd-tag ' + mp.sp + '">' + (mp.sp === 'standard' ? '' : '⚡') + SPD[mp.sp][0] + '</span>' : '') : '') +
      '<span class="sep">·</span><span class="nw"><span class="num">' + day(r.startMs) + clock(r.startMs) + '</span> 开工</span>' +
      '<span class="sep">·</span><span class="nw">' + (hasEta ? '' : '已跑 ') + '<span class="num" data-el="' + r.startMs + '" data-run="1" data-nopfx="1">' + dur(el) + '</span>' + (hasEta ? '/剩<span class="num">' + durShort(S.eta) + '</span>' : '') + '</span></div>' +
      '<div class="exp-submeta exp-only"><span class="job-id">' + esc(r.name) + '</span><span class="fold-btn" data-toggle="' + esc(r.name) + '">收起 ▴</span></div>';
    h += '<div class="card s-running v-' + vend + ' ch-' + charOfTask(r) + (r.stuck ? ' is-stuck' : '') + (isThink ? ' is-think' : '') + (cstRun === 'queued' ? ' is-queued' : '') + (brief ? ' brief' : '') + '" id="c-' + esc(r.name) + '">' +
      '<div class="bc-head">' + av20 + '<div class="bc-head-body">' +
      '<div class="bc-r1" data-toggle="' + esc(r.name) + '" title="' + (brief ? '点击展开细节' : '点击收起') + '"><span class="bc-title">' + esc(title) + '</span>' + (S ? '<span class="bc-pct">' + Math.round(S.pct * 100) + '<small>%</small></span>' : '') + '</div>' +
      r2Brief + expHead + '</div></div>' + forecastMeta(S, true) + pEdge +
      '<div class="exp-only">' + (statsParts.length ? '<div class="exp-stat">' + statsParts.join('<span class="sep">·</span>') + '</div>' : '') + bstBlock(r) + expProg + commonTail + '</div></div>';
  }
  document.getElementById('list').innerHTML = h;
  animateFills();
}
document.addEventListener('click', (e) => {
  const tg = e.target.closest('[data-toggle]');
  if (tg) { st.exp = st.exp || {}; st.exp[tg.dataset.toggle] = !st.exp[tg.dataset.toggle]; vscode.setState(st); render(); return; }
  const gt = e.target.closest('[data-grp-toggle]');
  if (gt) { st.grpOpen = st.grpOpen || {}; st.grpOpen[gt.dataset.grpToggle] = !st.grpOpen[gt.dataset.grpToggle]; vscode.setState(st); render(); return; }
  const sk = e.target.closest('[data-sw-killed]');
  if (sk) { st.swKilled = st.swKilled || {}; const nm = sk.dataset.swKilled; const cur = sk.classList.contains('on'); st.swKilled[nm] = !cur; vscode.setState(st); render(); return; }
  const sp = e.target.closest('[data-sw-posts]');
  if (sp) { st.swPosts = st.swPosts || {}; st.swPosts[sp.dataset.swPosts] = !st.swPosts[sp.dataset.swPosts]; vscode.setState(st); render(); return; }
  const sq = e.target.closest('[data-seq-jump]');
  if (sq) { const bd = sq.closest('.sw-board'); const m = bd && bd.querySelector('.sw-msg[data-seq="' + sq.dataset.seqJump + '"]'); if (m) { m.scrollIntoView({behavior:'smooth', block:'nearest'}); m.classList.add('hi'); setTimeout(() => m.classList.remove('hi'), 1100); } return; }
  const j = e.target.closest('[data-jump]');
  if (j) { const c = document.getElementById('c-' + j.dataset.jump); if (c) { c.scrollIntoView({behavior:'smooth', block:'start'}); c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash'); } return; }
  const b = e.target.closest('[data-act],[data-filter]');
  if (!b) return;
  if (b.dataset.filter) { st.filter = b.dataset.filter; vscode.setState(st); render(); return; }
  vscode.postMessage({type: b.dataset.act, task: b.dataset.task, name: b.dataset.name, text: b.dataset.text});
});
document.addEventListener('toggle', (e) => {
  const d = e.target; if (d.tagName !== 'DETAILS' || !d.dataset.name) return;
  st.open = st.open || {}; st.open[d.dataset.name] = d.open; vscode.setState(st);
}, true);
window.addEventListener('message', (e) => { if (e.data.type === 'data') { data = e.data.data; recvAt = Date.now(); render(); } else if (e.data.type === 'avatars') { renderAvatars(e.data.opts); } });
setInterval(() => {
  document.querySelectorAll('[data-run="1"]').forEach((s) => { const d = now() - Number(s.dataset.el); s.textContent = (s.dataset.nopfx ? '' : '已跑 ') + (s.dataset.short ? durShort(d) : dur(d)); });
}, 1000);
vscode.postMessage({type:'refresh'});
</script></body></html>`;
};

/* 面板点击消息在这里处理（extension.js 转发过来，本文件热加载，改了不用重载窗口）。返回 false = 交回 extension.js 内置处理。
   图片 / 音视频 / PDF 走 vscode.open 预览；文本走 showTextDocument；找不到 / 打不开弹提示。 */
const OPEN_BIN = /\.(png|jpe?g|gif|webp|bmp|ico|svg|mp4|webm|mov|wav|mp3|flac|ogg|pdf)$/i;
async function onMsg(m, env) {
  const {vscode} = env;
  const openFile = async (file) => {
    if (!fs.existsSync(file)) { vscode.window.showWarningMessage('找不到文件：' + file); return; }
    const uri = vscode.Uri.file(file);
    try {
      if (OPEN_BIN.test(file)) await vscode.commands.executeCommand('vscode.open', uri, {preview: true});
      else await vscode.window.showTextDocument(uri, {preview: true});
    } catch (e) {
      try { await vscode.commands.executeCommand('vscode.open', uri, {preview: true}); }
      catch (e2) { vscode.window.showWarningMessage('打不开：' + file + '（' + ((e2 && e2.message) || e2) + '）'); }
    }
  };
  if (m.type === 'openTask' && m.task) { await openFile(path.isAbsolute(m.task) ? m.task : path.join(ROOT, m.task)); return true; }
  if (m.type === 'openLog' && m.name) {
    const out = path.join(JOBS, m.name + '.out.txt');
    await openFile(fs.existsSync(out) ? out : path.join(JOBS, m.name + '.log'));
    return true;
  }
  return false;
}
module.exports = { scan, html, onMsg, configureJobsDir, configureCommands, get ROOT() { return ROOT; }, get JOBS() { return JOBS; }, AVATAR_DIR, DEFAULT_FORECAST, BUNDLED_FORECAST,
  get FORECAST_FILE() { return forecastFile(); }, get RETUNE_LOG() { return retuneLog(); }, get RETUNE_LOCK() { return retuneLock(); }, forecastParams, forecastReader, retuneDue,
  parseAgyUsage, cachedAgyUsage, refreshAgyUsage, stopAgyUsage,
  replay: { jsonLines, readJson, readTask, taskDecl, logStats, txPath, txSignals, boardSignals, SWARM_DIR, declareTask,
    isEdit, editDetails, taskMatch, commandEvidence, boostSenders, boostConvOf, convOf, swarmOf, boostStats, swarmSignals, workSignals, segOf, segOf5,
    segOfCodex, swarmSeg, profLoad, fam, vendorOf, predict, codexLogEvidence, progressSignals, forecastPrediction,
    peerEta, peerSources, peerParamsKey, modelFamily, trainingKind, weightedQuantile, queenRetryAt },
};
