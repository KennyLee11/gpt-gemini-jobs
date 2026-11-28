// VS Code 侧边栏入口。刷新时检测核心模块的更新。
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const CORE = path.join(__dirname, 'core.js');
let core = null, coreMtime = 0, jobsSetting, extraSetting;
const getCore = () => {
  let m = 0;
  try { m = fs.statSync(CORE).mtimeMs; } catch { /* 没有就用旧的 */ }
  const cfg = vscode.workspace.getConfiguration('geminiJobs');
  const jobsDir = cfg.get('jobsDir');
  const extra = JSON.stringify(cfg.get('extraCommands') || {});
  if (!core || m !== coreMtime || jobsDir !== jobsSetting || extra !== extraSetting) {
    try {
      delete require.cache[require.resolve(CORE)];
      const next = require(CORE);
      next.configureJobsDir(jobsDir);
      if (next.configureCommands) next.configureCommands(JSON.parse(extra));
      core = next;
      coreMtime = m;
      jobsSetting = jobsDir;
      extraSetting = extra;
      return {core, fresh: true};
    } catch (e) {
      vscode.window.setStatusBarMessage('GPT/Gemini 任务：core.js 加载失败 ' + e.message, 8000);
    }
  }
  return {core, fresh: false};
};

class View {
  constructor(ctx) { this.ctx = ctx; this.view = undefined; this.timer = undefined; }
  resolveWebviewView(view) {
    this.view = view;
    this.renderHtml(getCore().core);
    view.webview.onDidReceiveMessage((m) => this.onMsg(m));
    view.onDidChangeVisibility(() => this.arm());
    view.onDidDispose(() => { clearInterval(this.timer); this.view = undefined; });
    this.arm();
  }
  renderHtml(c) {
    const webview = this.view.webview;
    const roots = c.AVATAR_DIR ? [vscode.Uri.file(c.AVATAR_DIR)] : [];
    webview.options = { enableScripts: true, localResourceRoots: roots };
    webview.html = c.html(webview, (file) => webview.asWebviewUri(vscode.Uri.file(file)).toString());
  }
  arm() {
    clearInterval(this.timer);
    if (this.view && this.view.visible) { this.push(); this.timer = setInterval(() => this.push(), 5000); }
  }
  push() {
    if (!this.view) return;
    const {core: c, fresh} = getCore();
    if (!c) return;
    if (fresh) { this.renderHtml(c); return; }   // 新网页加载完会自己发 refresh
    let data;
    try { data = c.scan(); } catch (e) { data = { rows: [], now: Date.now(), note: '扫描出错：' + e.message }; }
    const cfg = vscode.workspace.getConfiguration('geminiJobs');
    data.jobsDirSetting = (cfg.get('jobsDir') || '').trim();
    this.view.webview.postMessage({ type: 'data', data });
  }
  async onMsg(m) {
    const c = getCore().core;
    // 消息处理优先交给 core.js 的 onMsg（core.js 改了自动热加载，以后改点击行为不用重载窗口）；它返回 false 或出错才走下面的内置处理
    if (c && typeof c.onMsg === 'function' && m.type !== 'refresh') {
      try { if ((await c.onMsg(m, { vscode, fs, path })) !== false) return; }
      catch (e) { vscode.window.setStatusBarMessage('GPT/Gemini 任务：core.onMsg 出错 ' + e.message, 6000); }
    }
    // 面板“最近动作”里点读过的 png 没反应 → showTextDocument 打不开二进制文件且静默失败。
    // 图片 / 视频 / 音频 / PDF 等走 vscode.open（VS Code 自带预览），文本仍走 showTextDocument；文件不在或打不开都弹提示。
    const BIN = /\.(png|jpe?g|gif|webp|bmp|ico|svg|mp4|webm|mov|wav|mp3|flac|ogg|pdf)$/i;
    const open = async (file) => {
      if (!fs.existsSync(file)) { vscode.window.showWarningMessage('找不到文件：' + file); return; }
      const uri = vscode.Uri.file(file);
      try {
        if (BIN.test(file)) await vscode.commands.executeCommand('vscode.open', uri, { preview: true });
        else await vscode.window.showTextDocument(uri, { preview: true });
      } catch (e) {
        try { await vscode.commands.executeCommand('vscode.open', uri, { preview: true }); }
        catch (e2) { vscode.window.showWarningMessage('打不开：' + file + '（' + (e2 && e2.message || e2) + '）'); }
      }
    };
    if (m.type === 'refresh') this.push();
    else if (m.type === 'openTask' && m.task) open(path.isAbsolute(m.task) ? m.task : path.join(c.ROOT, m.task));
    else if (m.type === 'openLog' && m.name) {
      const out = path.join(c.JOBS, m.name + '.out.txt');
      open(fs.existsSync(out) ? out : path.join(c.JOBS, m.name + '.log'));
    } else if (m.type === 'openSettings') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'geminiJobs.jobsDir');
    } else if (m.type === 'copy' && m.text) {
      await vscode.env.clipboard.writeText(m.text);
      vscode.window.setStatusBarMessage('已复制命令', 2000);
    }
  }
}

function activate(ctx) {
  const v = new View(ctx);
  const terminalEnv = ctx.environmentVariableCollection;
  terminalEnv.persistent = false;
  const updateTerminalJobsDir = () => {
    const setting = vscode.workspace.getConfiguration('geminiJobs').get('jobsDir')?.trim();
    if (setting) terminalEnv.replace('TASK_PANEL_JOBS_DIR', path.resolve(__dirname, setting));
    else terminalEnv.delete('TASK_PANEL_JOBS_DIR');
  };
  updateTerminalJobsDir();
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider('geminiJobs', v, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('geminiJobs.refresh', () => v.push()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('geminiJobs.jobsDir')) {
        updateTerminalJobsDir();
        v.push();
      } else if (event.affectsConfiguration('geminiJobs.extraCommands')) v.push();
    }),
    { dispose: () => clearInterval(v.timer) },
  );
}
function deactivate() { core?.stopAgyUsage?.(); }
module.exports = { activate, deactivate };
