# GPT / Gemini 任务

作者：肯尼知识（全平台同名）

这是一个 VS Code 侧边栏扩展。用脚本把任务单交给 Gemini 或 Codex 后，可以在同一个面板里查看状态、日志、任务单勾选进度和预计剩余时间。每个任务由一位像素 AI 娘“代班”：她在读材料、改文件、跑命令、卡住还是交活，一眼就能看出来。面板显示最近 36 小时内有记录更新的任务。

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
- **模型档位相框**：同一位 AI 娘的立绘不变，按模型档位套金 / 银 / 铜像素相框。默认规则见下文设置项 `geminiJobs.tierMap`，可以自己改。

## 依赖

- VS Code 1.80 或更新版本。
- Windows PowerShell 5.1 或 Windows 上的 PowerShell 7，用于派发 Gemini 任务。
- Python 3.9 或更新版本，用于派发 GPT 任务。
- Antigravity CLI（命令为 `agy`）和 OpenAI Codex CLI（命令为 `codex`）。按需安装对应 CLI，加入 `PATH`，并在同一个终端验证 CLI 能登录和访问所选模型。

## 安装

1. 保留一份仓库副本，后面的派活命令在此目录执行。
2. 如已有 `.vsix` 文件，可直接安装。需要自己打包时，安装 Node.js LTS，在仓库根目录运行 `npx --yes @vscode/vsce package`。若 Windows PowerShell 的执行策略拦截 `npx.ps1`，用 `npx.cmd` 运行同一条命令。
3. 打开 VS Code 的扩展视图，选择「从 VSIX 安装」，选中生成的文件。也可在终端运行 `code --install-extension <VSIX 路径>`。
4. 点击活动栏上的「GPT / Gemini 任务」，再按下一节设置任务目录。

## 让面板和脚本使用同一个任务目录

在安装好的 VS Code 里打开**用户设置**，搜索 `geminiJobs.jobsDir`，填入某个任务记录目录的**绝对路径**，例如仓库副本内的 `jobs` 目录。新开的 VS Code 集成终端会把这个设置传给脚本。修改设置后请重开已有终端。

在外部终端运行时，可以把同一路径设为 `TASK_PANEL_JOBS_DIR`。也可以给 Gemini 脚本传 `-JobsDir`，或给 Codex 脚本传 `--jobs-dir`，优先级高于环境变量。

### 模型档位相框 `geminiJobs.tierMap`

值是三个正则（不区分大小写），按金、银、铜的顺序取第一个匹配模型名的档位；都不匹配就用普通相框。默认：

```json
"geminiJobs.tierMap": {
  "gold": "opus|fable|astra|ultra",
  "silver": "sonnet|sol|neon|pro|argon",
  "bronze": "haiku|mini|flash|lite|carbon|nano"
}
```

面板依次查找用户设置、环境变量、扩展目录下的 `jobs`。脚本依次查找命令行参数、环境变量、脚本目录下的 `jobs`。各自的相对路径以扩展目录或脚本目录为基准。VSIX 安装目录与仓库副本通常分开，建议明确配置同一个绝对路径。

## 派一个任务

在仓库副本里创建 `task.md`，写明目标、允许修改的文件和验收方式。可以加入 `## 进度` 小节及 `- [ ]` 清单，方便查看进度。两个示例使用不同的任务名，建议分别执行。

**Gemini**。先把 `agy_settings.example.json` 复制为同目录的 `agy_settings.json`。示例的权限列表为空。在本地配置里用 CLI 支持的 `read_file(...)` 和 `write_file(...)` 规则授予读取任务单、读取必要材料及写入任务单和交付文件所需的权限。使用 PowerShell 7 时，将命令中的 `powershell` 换成 `pwsh`。

```powershell
powershell -NoProfile -File .\run_job.ps1 -Name gemini-demo -Task .\task.md
```

**GPT / Codex**。任务默认在脚本目录内运行。可用 `--cwd` 指定项目目录。Gemini 对应参数为 `-Cwd`。

```powershell
python -B .\run_codex_job.py --name codex-demo --task .\task.md
```

## 面板状态

| 状态 | 含义 |
| --- | --- |
| 运行中 | 任务已启动。展开可以看当前阶段、近期活动和日志。 |
| 已交 | CLI 已报告完成。带提醒的结果也在此页。 |
| 失败 | CLI 报错、任务被中断或进程退出。展开看原因和日志。 |
| 已重派 | 这一轮失败后，同一任务单启动了后续任务。 |
| 可能卡住 | 任务仍显示运行中，但一段时间内没有新活动。 |
| 未知 | 只有日志或元数据尚未完整写入。 |

## 常见问题

- **面板空白**。确认面板与脚本使用同一个任务目录，目录可读，并且有最近的任务记录。点击面板右上角刷新。
- **找不到 CLI 或模型**。在同一个终端里检查 `agy` 或 `codex` 可用。若默认模型不可用，用 `-Model` 或 `--model` 选择 CLI 支持的模型。
- **Gemini 权限不足**。核对 `agy_settings.json`，或用 `-Settings` 指定权限文件。
- **活名已存在**。换一个新任务名。续做 Gemini 时使用 `-Conversation` 和上一轮的 `conversation`，续做 Codex 时使用 `--resume` 和上一轮的 `thread_id`。
- **头像只有字母**。说明 `avatars/` 里的头像图或 `avatars_index.json` 没装上，重新安装扩展即可。仓库的 `avatars/` 另附提示词生成和切图脚本，想自己画新角色可以参考；需要自行准备参考图，切图依赖 Pillow 和 NumPy。
- **能否分享日志**。任务记录可能含任务路径、命令、模型输出和对话标识。默认 `jobs/` 已在 Git 忽略列表里。请将其他自定义任务目录放在仓库之外。

## 已知限制

- Windows 是当前验证平台。面板和 Python 派活使用本地文件系统及进程接口，macOS、Linux 和远程 VS Code 环境尚未实测。面板在 Windows 通过系统事件和 CIM 查询开机时间，在其他系统使用 Node.js 的 `os.uptime()`。Gemini 的 PowerShell 派活脚本和 PowerShell 进度脚本目前按 Windows 环境支持。Windows 下找不到 `codex` 命令时，Python 脚本会尝试使用 VS Code 扩展附带的 Windows 版 CLI。
- Windows 路径过长时，系统设置、PowerShell、Python 和 CLI 都会影响可用长度。若脚本报目录不存在或无法创建，先改用较短的工作目录和任务记录目录。计算路径长度时需包含中文任务名、扩展名和 `.progress` 下的文件名。
- 面板扫描近 36 小时的记录，最多展示 40 张任务卡。任务 JSON 推荐用 UTF-8，面板也可读取 UTF-8 BOM 和 GBK 的 JSON。未写完整的记录会显示为「未知」，可在写入完成后刷新。

## 署名与许可

- 作者：**肯尼知识**（全平台同名）。
- 代码采用 MIT 许可证。
- AI 娘形象参考原作者 zipzippipe 的二创设定。本项目非商用，仅供学习交流；头像图不随 MIT 许可授予商用权利。
