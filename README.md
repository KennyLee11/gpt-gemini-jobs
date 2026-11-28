# GPT / Gemini 任务

作者：肯尼知识（全平台同名）

这是一个 VS Code 侧边栏扩展。用脚本把任务单交给 Gemini 或 Codex 后，可以在同一个面板里查看状态、日志、任务单勾选进度和预计剩余时间。每个任务由一位像素 AI 娘“代班”：她在读材料、改文件、跑命令、卡住还是交活，一眼就能看出来。面板显示最近 36 小时内有记录更新的任务。

![面板演示：AI 娘代班、工作态、各种面板模式、结尾合影](media/demo.gif)

▶ [看完整宣传片（59 秒，带 BGM 和 AI 娘配音）](https://github.com/KennyLee11/gpt-gemini-jobs/releases/download/v0.2.2/gpt-gemini-jobs-promo.mp4)

| 浅色主题 | 深色主题 | 第一次打开 |
| --- | --- | --- |
| ![浅色主题](media/screenshots/panel-light.png) | ![深色主题](media/screenshots/panel-dark.png) | ![第一次打开](media/screenshots/first-run.png) |

## 三步上手

1. 安装扩展（见下文「安装」），点活动栏上的「GPT / Gemini 任务」。
2. 面板会显示一张引导卡：点「打开设置」填好任务目录，再复制卡上的命令到终端派第一单。
3. 回到面板看进度，每 5 秒自动刷新。

## AI 娘是谁

| 角色 | 什么时候出现 |
| --- | --- |
| 哈基米 | Gemini 单派 / Boost |
| 哈基米蜂后（戴王冠） | 蜂群协调者 |
| 元素小猫（氩、碳、氢、氖、氪、氧，哈基米换发色） | 蜂群工人、监工、验收 |
| 白龙娘 | GPT / Codex，含生图 |
| 橙发娘 | Claude |

- **工作状态**：排队、读材料、思考、改文件、跑命令、发帖、验收、写记录、已交、卡住、出错、被停，以及返工（任务单进入第 2 轮后开工的 90 秒内）、庆祝（交活后 30 秒内）、等你拍板（任务单在开工后被加了“待用户拍板 / 待确认”标题）、空闲（没有任务时的引导卡）。
- **任务种类**：生图、渲染、审查、写作、调研、音频、数据、动作、界面、剪辑、交付、测试、打包发布、翻译等，改文件和跑命令时会换成对应的小动作。
- **思考强度相框**：相框用这位 AI 娘自己的代表色，强度只体现在边框上：低 = 淡虚线，中 = 淡实线，高 = 1 像素实色框，超高 = 2 像素实色框，最大 = 2 像素框加一道内亮线。框的大小不变、不发光不动画；卡住、出错、等你拍板时，框改用提示色。强度从模型名里认（如 `gpt-6.2-sol · medium`、`gemini-4-neon-xhigh`、`claude-opus-5-5-high`），没写强度就用普通相框；任务卡头像悬停时，提示里有模型全名和强度。

  ![思考强度相框对照：每位 AI 娘 × 普通 / 低 / 中 / 高 / 超高 / 最大](media/screenshots/effort-frames.png)

## 依赖

- VS Code 1.80 或更新版本。
- Windows PowerShell 5.1 或 Windows 上的 PowerShell 7，用于派发 Gemini 任务。
- Python 3.9 或更新版本，用于派发 GPT 任务。
- Antigravity CLI（命令为 `agy`）和 OpenAI Codex CLI（命令为 `codex`）。按需安装对应 CLI，加入 `PATH`，并在同一个终端验证 CLI 能登录和访问所选模型。

## 安装

1. 保留一份仓库副本，后面的派活命令在此目录执行。
2. 到仓库的 [Releases 页](https://github.com/KennyLee11/gpt-gemini-jobs/releases) 下载最新的 `.vsix` 安装包。想自己打包时，安装 Node.js LTS，在仓库根目录运行 `npx --yes @vscode/vsce package`。若 Windows PowerShell 的执行策略拦截 `npx.ps1`，用 `npx.cmd` 运行同一条命令。
3. 在 VS Code 按 `Ctrl+Shift+X` 打开扩展视图，点右上角的「…」菜单，选「从 VSIX 安装」（英文界面是 `Install from VSIX...`），选中下载的文件。也可以在终端运行，例如 `code --install-extension .\gpt-gemini-jobs-0.2.1.vsix`。
4. 点击活动栏上的「GPT / Gemini 任务」，再按下一节设置任务目录。

## 让面板和脚本使用同一个任务目录

在安装好的 VS Code 里打开**用户设置**，搜索 `geminiJobs.jobsDir`，填入某个任务记录目录的**绝对路径**，例如仓库副本内的 `jobs` 目录。新开的 VS Code 集成终端会把这个设置传给脚本。修改设置后请重开已有终端。

在外部终端运行时，可以把同一路径设为 `TASK_PANEL_JOBS_DIR`。也可以给 Gemini 脚本传 `-JobsDir`，或给 Codex 脚本传 `--jobs-dir`，优先级高于环境变量。

面板依次查找用户设置、环境变量、扩展目录下的 `jobs`。脚本依次查找命令行参数、环境变量、脚本目录下的 `jobs`。各自的相对路径以扩展目录或脚本目录为基准。VSIX 安装目录与仓库副本通常分开，建议明确配置同一个绝对路径。

## 预计剩余时间会自己越来越准

面板按同类任务的历史用时估算剩余时间。估算参数会定期用你自己的已交任务做回测，自动调整：

- 每 7 天，或者攒够 50 个新的已交任务，后台低优先级跑一次（不卡界面，用 VS Code 自带的运行时，不需要另装 Node.js）。
- 把历史任务按完成时间分成前 80% 和后 20%：前面的拿来试参数，后面的只用来检验。新参数在检验集上**严格更好**才换上，否则保留原参数。
- 调好的参数、调参日志和阶段统计都存在任务目录的 `.panel/` 里，扩展更新或重装都不会丢；每次换参数前会留一份备份。

如果你的项目有自己的渲染或自检脚本，可以在设置 `geminiJobs.extraCommands` 里补上名字（正则片段），让进度阶段和预计时间更准。内置已经认得任何 `xxx_frames` 脚本、`stills.py`、`remotion` 渲染，以及 `tsc`、`node --test`、`pytest`。

```json
"geminiJobs.extraCommands": {
  "render": "bake_scene|my_render",
  "check": "lint_all"
}
```

## 派一个任务

在仓库副本里创建 `task.md`，写明目标、允许修改的文件和验收方式。可以加入 `## 进度` 小节及 `- [ ]` 清单，方便查看进度。两个示例使用不同的任务名，建议分别执行。

一个最小的 `task.md`：

```markdown
# 任务：给 README 补一段安装说明
- 只许改：README.md
- 验收：README 里有「安装」小节，步骤可照做

## 进度
- [ ] 读现有 README
- [ ] 写安装小节
- [ ] 写完成记录
```

下面的命令都要**先 `cd` 到仓库副本目录**再运行。派活命令会在前台一直跑到任务结束（几分钟到一小时都正常），终端没有新输出不代表卡住，进度看面板即可；不要关掉这个终端。

**Gemini**。先把 `agy_settings.example.json` 复制为同目录的 `agy_settings.json`，在 `allow` 里写上这次任务需要的读写权限，例如（Windows 路径里的反斜杠要写两个）：

```json
{
  "permissions": {
    "allow": [
      "read_file(D:\\work\\my-repo)",
      "write_file(D:\\work\\my-repo\\README.md)",
      "write_file(D:\\work\\my-repo\\task.md)"
    ]
  }
}
```

`read_file(目录)` 允许读整个目录；`write_file(文件)` 只允许写这一个文件。任务单本身也要给写权限，CLI 才能勾进度、写完成记录。然后运行（Windows 默认的执行策略会拦截本地脚本，所以加 `-ExecutionPolicy Bypass`；用 PowerShell 7 时把 `powershell` 换成 `pwsh`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\run_job.ps1 -Name gemini-demo -Task .\task.md
```

**GPT / Codex**。任务默认在脚本目录内运行。可用 `--cwd` 指定项目目录。Gemini 对应参数为 `-Cwd`。

```powershell
python -B .\run_codex_job.py --name codex-demo --task .\task.md
```

## 面板状态

| 状态 | 含义 |
| --- | --- |
| 运行中 | 任务已启动。展开可以看当前阶段、近期活动和日志。 |
| 已交 | CLI 已报告完成。 |
| 已交（收尾报错） | 活干完了，但收尾阶段（写记录、清理）报了错，展开看提醒。 |
| 失败 | CLI 报错、任务被中断或进程退出。展开看原因和日志。 |
| 失败 · 已续做 | 这一轮失败后，同一任务单已经启动了后续任务（列表里简写为「已续做」）。 |
| 可能卡住 | 任务仍显示运行中，但一段时间内没有新活动。 |
| 不明 | 日志或元数据还没写完整，暂时判断不了状态。 |

## 常见问题

- **面板空白**。确认面板与脚本使用同一个任务目录，目录可读，并且有最近的任务记录。点击面板右上角刷新。
- **找不到 CLI 或模型**。在同一个终端里检查 `agy` 或 `codex` 可用。若默认模型不可用，用 `-Model` 或 `--model` 选择 CLI 支持的模型。
- **Gemini 权限不足**。核对 `agy_settings.json`，或用 `-Settings` 指定权限文件。
- **活名已存在**。换一个新任务名。续做 Gemini 时使用 `-Conversation` 和上一轮的 `conversation`，续做 Codex 时使用 `--resume` 和上一轮的 `thread_id`。
- **头像只有字母**。说明 `avatars/` 里的头像图或 `avatars_index.json` 没装上，重新安装扩展即可。仓库的 `avatars/` 另附提示词生成和切图脚本，想自己画新角色可以参考；需要自行准备参考图，切图依赖 Pillow、NumPy 和 SciPy。
- **能否分享日志**。任务记录可能含任务路径、命令、模型输出和对话标识。默认 `jobs/` 已在 Git 忽略列表里。请将其他自定义任务目录放在仓库之外。

## 已知限制

- Windows 是当前验证平台。面板和 Python 派活使用本地文件系统及进程接口，macOS、Linux 和远程 VS Code 环境尚未实测。面板在 Windows 通过系统事件和 CIM 查询开机时间，在其他系统使用 Node.js 的 `os.uptime()`。Gemini 的 PowerShell 派活脚本和 PowerShell 进度脚本目前按 Windows 环境支持。Windows 下找不到 `codex` 命令时，Python 脚本会尝试使用 VS Code 扩展附带的 Windows 版 CLI。
- Windows 路径过长时，系统设置、PowerShell、Python 和 CLI 都会影响可用长度。若脚本报目录不存在或无法创建，先改用较短的工作目录和任务记录目录。计算路径长度时需包含中文任务名、扩展名和 `.progress` 下的文件名。
- 面板扫描近 36 小时的记录，最多展示 40 张任务卡。任务 JSON 推荐用 UTF-8，面板也可读取 UTF-8 BOM 和 GBK 的 JSON。未写完整的记录会显示为「不明」，可在写入完成后刷新。

## 署名与许可

- 作者：**肯尼知识**（全平台同名）。
- 代码采用 MIT 许可证。
- AI 娘形象参考原作者 zipzippipe 的二创设定。本项目非商用，仅供学习交流；头像图不随 MIT 许可授予商用权利。
