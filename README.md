# AgentMesh

AgentMesh 是一套多 Agent 协调工作台。你可以把同一局域网的电脑和 Windows 11 虚拟机连到同一个 Hub，让各节点使用自己的厂商账号执行任务，也可以让多个账号在同一个房间里轮流发言、点名讨论和交叉评审。一次性任务或需要反复追问的任务都可以派给独立 Worker，并和 Orca 的本地任务编排配合。支持的账号类型见下文。

## 桌面客户端（Windows）

Windows 用户可以直接从 [GitHub Releases](https://github.com/zeningcui54-ctrl/agent-mesh/releases) 下载单文件便携版双击运行，无需安装 Node.js：

- 绿色免安装版：`release\win-unpacked\AgentMesh.exe`
- 单文件便携版：`release\AgentMesh-0.1.0-Portable.exe`

核心亮点：
- **个人工厂（2D 像素工坊）**：默认首页将每个 Agent 账号自动排布为可视化工位，头顶气泡实时展示当前动作、工具调用与耗时；点击任意工位展开实时抽屉，查看思考流/工具日志、跟进追问、一键中止或直接派新任务。
- **自动检测更新与 SHA-256 校验**：应用启动后自动检测 GitHub Releases 新版本，支持一键下载并核对 `SHA256SUMS.txt`；所有本地数据存在用户应用目录，替换新版 `.exe` 不丢数据。
- **跨主机局域网协作**：支持自由编排（军师/力工/审核官）、多 Agent 讨论室、单点派单与 WSL2 虚拟主机隔离。

应用内置 Hub，默认监听 `3890`，数据保存在当前用户的应用数据目录。启动后可在系统托盘单击打开工作台、复制局域网 Hub 地址、用默认浏览器打开或退出 AgentMesh。需要重新打包时运行 `npm.cmd run package:win`，产物输出到 `release\`；开发预览可运行 `npm.cmd run dev:desktop`。

## 主控机快速上手

1. 在主控机安装 Node.js 24 或更新版本，项目根目录运行 `npm.cmd install`。
2. 双击 [scripts/start-hub.bat](scripts/start-hub.bat)。脚本会按需执行 `npm run build`，启动 Hub，约 2 秒后打开 `http://127.0.0.1:3890`。控制台显示局域网地址、Pair Token 和节点在线状态。保留窗口运行 Hub。
3. 也可以在项目根目录用 PowerShell 启动，再手动打开网页。

```powershell
npm.cmd run dev:hub
```

Hub 默认启动内置节点。在线节点会探测 CLI 的安装与登录态，并自动登记已有授权的 Codex、Google Antigravity、Gemini、OpenCode、CodeBuddy、Qwen、Kimi、Copilot 和 Cursor 默认账号。本机账号使用 `local-<provider>`，远程账号使用主机备注或名称加厂商名。Hub 记录自动登记历史，手动删除后仍会保留该记录。可从另一个终端检查服务并查看节点接入命令。

```powershell
npx.cmd amesh --json status
npx.cmd amesh pair info
```

## 接入其他电脑或 Windows 11 虚拟机

节点需安装 Node.js 24 或更新版本及 npm，并能访问主控机的局域网 IPv4。两台电脑接入同一个局域网。虚拟机要参加 UDP 广播发现，使用能加入同一网段的桥接网卡或外部虚拟交换机。只要 TCP 能直达主控机，也可手动配对。

主控机防火墙拦截时，在**主控机的管理员 PowerShell**里执行这一行，为专用网络放行默认端口。

```powershell
New-NetFirewallRule -DisplayName 'AgentMesh Hub TCP 3890' -Direction Inbound -Action Allow -Profile Private -Protocol TCP -LocalPort 3890 -RemoteAddress LocalSubnet | Out-Null; New-NetFirewallRule -DisplayName 'AgentMesh Discovery UDP 3891' -Direction Inbound -Action Allow -Profile Private -Protocol UDP -LocalPort 3891 -RemoteAddress LocalSubnet | Out-Null
```

### 方式一 · 从网页复制 PowerShell 接入命令

1. 在主控机打开 AgentMesh 网页，从接入区复制一行 PowerShell 命令。也可从主控机运行 `npx.cmd amesh pair info` 取得同一命令。
2. 核对命令里的 Hub 地址为节点可访问的主控机地址。在要接入的电脑或虚拟机上打开 PowerShell，粘贴并执行。Hub 会下发节点包，默认安装到 `%LOCALAPPDATA%\AgentMesh\node`，安装运行依赖后启动节点。
3. 节点终端出现 `connected` 后，在主控机查看节点列表。

```powershell
npx.cmd amesh --json host list
```

### 方式二 · 双击脚本自动发现

1. 把 [join-node.bat](scripts/join-node.bat) 与 [join-node.ps1](scripts/join-node.ps1) 放在目标电脑的同一个目录，双击 `join-node.bat`。
2. 脚本在 UDP `3891` 等待约 3 秒，列出响应的 Hub。对照主控机显示的局域网地址，选择对应序号，也可直接按 Enter 手输地址。未发现时，脚本会提示手动输入。
3. 脚本先提示 Ping 结果，再要求输入主控机显示的 Pair Token，随后下载接入包并启动。ICMP 被拦截时仍会尝试连接 Hub。节点名默认使用电脑名，保持节点窗口开启即可继续接收任务。

### 方式三 · 类 LocalSend 局域网雷达扫描 + 一键安装 AI CLI

1. 打开网页「**局域网主机**」页，开启「**实时自动检测**」或点击「**立即扫描**」，系统会同时通过 UDP 广播与局域网 ARP/Ping 探测发现同网段在线电脑与 Windows 11 虚拟机，实时显示每台主机是否安装了 `codex` / `agy`（Google Antigravity）/ `opencode` / `codebuddy` / `gemini` / `qwen` / `kimi` / `copilot` / `cursor` CLI 及其当前账号登录状态。
2. 全新 Windows 11 电脑/虚拟机若尚未安装 CLI，可双击 [scripts/install-cli.bat](scripts/install-cli.bat)（或在网页「局域网主机」页复制「一键安装 Codex CLI 命令」），自动检测 Node.js 24+ 并一键安装 Codex CLI（可选同时安装 OpenCode / CodeBuddy / Gemini / Qwen / Copilot / Kimi），装完支持直接触发设备码登录。
3. 已接入 Hub 的在线节点如果缺少某厂商 CLI，可直接在雷达列表或「账号与授权」页点击 **「一键安装」** 远程执行安装并实时查看日志，装完自动重检后点对应厂商的 **「登录」** 即可完成授权。

也可直接指定目标和节点名。以下两个命令分别示范下载接入与使用目标机已有的完整仓库。

```powershell
.\scripts\join-node.bat -HubUrl 'http://192.168.1.20:3890' -Name '评审虚拟机'
.\scripts\join-node.bat -LocalRepo -HubUrl '192.168.1.20' -Name '评审虚拟机'
```

- `-HubUrl` 可传 IP、主机名或 HTTP(S) 根地址。只填 IPv4 或主机名时自动补齐 `http://` 和 `3890`。省略时进行发现。
- `-PairToken` 可提前传入，省略时由脚本提示输入。`-DiscoveryPort` 的默认值是 `3891`，仅用于自动发现。改变它时须与 Hub 的发现端口一致。
- `-InstallDir` 可指定安装位置，节点身份保存在该目录的 `state` 子目录。`-LocalRepo` 直接启动本地已构建的 `packages\node-agent\dist\cli.js`，同样使用该身份目录。再次启动时使用同一个目录可保留节点身份。

如果节点未出现在主控机，用 `Test-NetConnection 192.168.1.20 -Port 3890` 检查节点到 Hub 的 TCP 连通性，再核对主控机 IP、Pair Token 和防火墙。按 `Ctrl+C` 可停止 Hub 或节点进程。

## 厂商账号登录与授权

先用 `npx.cmd amesh --json host list` 取得目标节点 ID。在运行账号的节点上安装所需 CLI，确保它在启动节点进程的 `PATH` 中。以下命令在主控机执行，`NODE_ID` 替换成实际节点 ID。登录凭据与隔离目录在目标节点上生效。账号名称跨节点重复时，用账号 ID 进行全局查询、登录或加入房间。

### Codex Plus

已经登录的默认账号可加 `--use-default` 复用。要在同一台节点机上使用多个已授权账号，为每个账号指定不同的 `--profile-dir`。节点运行 Codex 时把该目录设为 `CODEX_HOME`。使用不同配置目录时，分别完成登录。

```powershell
npx.cmd amesh --json account add codex --name codex-existing --host NODE_ID --use-default
npx.cmd amesh --json account add codex --name codex-review --host NODE_ID --profile-dir 'C:\AgentMesh\profiles\codex-review'
npx.cmd amesh --json account login codex-review
npx.cmd amesh --json account check codex-review
```

`account login` 会在节点上执行 `codex login --device-auth`。终端实时显示验证地址和设备码，用要授权的 Codex Plus 账号完成确认，再用 `account check` 检查结果。

在「账号与授权」中，Codex 可选设备码，或在 Hub 所在电脑打开主控浏览器授权。配对节点的 CLI 输出受支持的回环 OAuth 链接后，Hub 会临时监听对应的 `127.0.0.1` 端口。回调端口被占用时，Codex 可改用设备码。授权结束或节点断线后，中继自动关闭。

也可以选「对方电脑弹浏览器」。目标主机需在交互式桌面会话中运行新版 Node Agent。浏览器由该节点打开，回调也由该节点接收。弹窗显示授权链接时，可手动选择在哪台电脑打开。Gemini 和 Qwen 的交互式版本仍需在目标主机终端选择授权方式。

Codex、OpenCode、Copilot 和 Cursor 的 CLI 登录会话支持「注销退出」和「换号重登」。换号时在厂商页面选择新账号。共享同一 CLI 登录槽位的账号会同步更新。环境变量配置的密钥由目标主机管理。

### Gemini CLI、Google Antigravity、Qwen Code、OpenCode、CodeBuddy、Kimi、Copilot 与 Cursor

登记方式一致。下面以 Gemini 为例，其余厂商使用表中的 `provider` 值。

```powershell
npx.cmd amesh --json account add gemini --name gemini-review --host NODE_ID --profile-dir 'C:\AgentMesh\profiles\gemini-review'
npx.cmd amesh --json account login gemini-review
npx.cmd amesh --json account check gemini-review
```

| 账号类型 | 目标节点上的登录与隔离方式 |
| --- | --- |
| Google Antigravity（`antigravity`） | 在节点终端运行 `agy` 完成 Google 登录。节点执行 `agy models` 检测登录态与 Gemini 模型额度；已禁用厂商的模型不会出现在摘要中，也不会被派单。该厂商使用节点默认登录态，暂不支持隔离槽位。Windows 下优先从 `PATH` 查找 `agy`，找不到时回退 `%LOCALAPPDATA%\agy\bin\agy.exe`。 |
| Gemini CLI（`gemini`） | 运行 `gemini`，选择授权方式。隔离账号将 `GEMINI_CLI_HOME` 设为配置目录。工作目录的信任设置覆盖预期审批模式时，节点会中止该轮。 |
| Qwen Code（`qwen`） | 运行 `qwen` 后用 `/auth` 授权。隔离账号设置 `QWEN_HOME`。使用系统主目录查找配置的版本也将 `HOME` 和 `USERPROFILE` 指向同一目录。 |
| OpenCode（`opencode`） | `account login` 会尝试 `opencode auth login`。需要交互时，在节点运行同一命令。隔离账号用配置目录下的 `config`、`data`、`cache`、`state` 分别设置 `XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME`、`XDG_STATE_HOME`。Windows 下若 `PATH` 中没有 `opencode` / `opencode-cli`，会自动使用 `%APPDATA%\ai.opencode.desktop\cli` 最新子目录中的 `opencode-cli.exe`。 |
| WorkBuddy / CodeBuddy（`codebuddy`） | 在节点运行 `codebuddy` 完成登录，或在节点设置 `CODEBUDDY_API_KEY`（也识别 `CODEBUDDY_AUTH_TOKEN`）。已保存该密钥的账号会显示为「密钥已配置」。隔离账号将 `CODEBUDDY_CONFIG_DIR` 设为配置目录（同时兼容 `WORKBUDDY_CONFIG_DIR`）。未全局安装时可用 `CODEBUDDY_CLI_PATH` 指向 CLI 入口文件（`.mjs` 由真实 Node 运行时启动，打包桌面端不会以 GUI 模式重启自身）。 |
| Kimi CLI（`kimi`） | 运行 `kimi` 后用 `/login` 授权。隔离时将 `HOME`、`USERPROFILE`、`KIMI_SHARE_DIR` 和 `KIMI_CODE_HOME` 指向配置目录，并设 `PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring`。适配器使用支持 `--print` 和 `--agent-file` 的 Python 版 `kimi`。 |
| GitHub Copilot（`copilot`） | 运行 `copilot` 后用 `/login` 授权，或先在节点执行 `gh auth login --web`。也可在节点设置 `COPILOT_GITHUB_TOKEN`、`GH_TOKEN` 或 `GITHUB_TOKEN`。隔离账号将 `COPILOT_HOME`、`GH_CONFIG_DIR`、`XDG_CONFIG_HOME` 指向配置目录。 |
| Cursor CLI（`cursor`） | 运行 `cursor-agent login` 完成浏览器授权，或在节点设置 `CURSOR_API_KEY`。隔离账号将 `CURSOR_CONFIG_DIR` 设为配置目录。Cursor CLI 需按官网说明安装，不提供远程静默安装。 |

完成节点上的登录后，回主控机运行对应账号的 `account check`。`unknown` 表示适配器未能确认授权，可先看返回的 `detail`。登记账号后可通过只读 Worker 验证实际调用。

### OpenAI 兼容 API 直连

`openai-compat` 从账号所在节点调用支持流式 `/chat/completions` 的 HTTP 服务。`--api-base` 填基址，`--model` 填服务端识别的模型 ID，`--api-key-env` 填节点进程可读取的环境变量名。先在节点设置变量，再启动该节点。Ollama 在本机运行且未配置鉴权时可省略 `--api-key-env`。

| 服务 | 基址 | 密钥环境变量示例 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` |
| GLM | `https://open.bigmodel.cn/api/paas/v4` | `ZHIPUAI_API_KEY` |
| 豆包（火山方舟） | `https://ark.cn-beijing.volces.com/api/v3` | `ARK_API_KEY` |
| Ollama | `http://127.0.0.1:11434/v1` | 按部署情况 |

```powershell
npx.cmd amesh --json account add openai-compat --name deepseek-review --host NODE_ID --model MODEL_ID --api-base 'https://api.deepseek.com/v1' --api-key-env DEEPSEEK_API_KEY
npx.cmd amesh --json account add openai-compat --name ollama-review --host NODE_ID --model INSTALLED_MODEL --api-base 'http://127.0.0.1:11434/v1'
```

`MODEL_ID` 和 `INSTALLED_MODEL` 分别替换成服务端和 Ollama 已配置的模型名。Ollama 检查结果可能为 `unknown`，可派一个简短文本任务验证连接。

### 自定义 CLI

通过 `--custom-command` 指定节点上的已授权可执行文件，重复使用 `--custom-arg` 传入多个参数。适配器将提示送给进程的标准输入，读取标准输出为回复。以下示例假定节点已经有支持这个接口的封装程序。

```powershell
npx.cmd amesh --json account add custom-cli --name custom-review --host NODE_ID --custom-command 'C:\Tools\review-agent.exe'
```

命令和参数支持 `{{model}}`、`{{cwd}}`、`{{profileDir}}`、`{{sandboxMode}}`。节点还会传入 `AGENT_MESH_SANDBOX_MODE`，启用隔离目录时同时传入 `AGENT_MESH_PROFILE_DIR`。认证及权限约束由该可执行文件负责。

## 用 amesh 与 Orca 联合编排

在仓库根目录可通过 `npx.cmd amesh` 调用已构建的 CLI。进入 Orca 的协调者会话，要求它读取并遵循本仓库的 [skills/agent-mesh/SKILL.md](skills/agent-mesh/SKILL.md)。工作目录在别处时可提供该文件的绝对路径。也可在支持本地 Agent Skills 的客户端中加载 `skills/agent-mesh`，再调用 `$agent-mesh`。

让 Orca 负责本地工作树、任务依赖和最终验收，用 AgentMesh 调用已配对的机器及其账号。协调者记录 AgentMesh 返回的派单 ID 或房间 ID，用这些 ID 读取结果，再把证据归入 Orca 的主任务。指定 `--on` 时，所选节点必须是该账号登记的节点。以下例子假设 `codex-review` 已就绪，并且 `NODE_ID` 是该账号的节点 ID。

```powershell
npx.cmd amesh --json host list
npx.cmd amesh --json account list
$dispatch = npx.cmd amesh --json worker-start --account codex-review --on NODE_ID --sandbox read-only --spec '评审节点工作副本中的改动，返回风险、证据路径和复现条件。' | ConvertFrom-Json
npx.cmd amesh --json worker-read --dispatch $dispatch.id
```

上一轮结束后，可以在同一派单里追问。

```powershell
npx.cmd amesh --json send --to $dispatch.id --body '请补充最高风险项的验证结果。'
```

多账号交叉评审可使用房间。此处假定 `gemini-review` 也已就绪，房间模式为优先点名。

```powershell
$room = npx.cmd amesh --json room create --name '多机评审' --members 'codex-review,gemini-review' --mode mention_first --max-turns 6 | ConvertFrom-Json
npx.cmd amesh --json room start $room.id --topic '比较两种实现并给出可验证的结论。'
npx.cmd amesh --json room interject $room.id --body '@gemini-review 请补充回归风险。'
npx.cmd amesh --json room export $room.id
```

完整命令与房间操作见技能文档。新账号默认 `read-only`，派单沿用账号权限。需要改文件时应取得写入授权，并用 `--sandbox workspace-write --cwd <路径>` 显式指定目标节点上的工作目录。房间继承成员的有效权限。AgentMesh 调度任务，节点上的工作副本由使用者准备。

## 自由编排

在工作台打开「自由编排」，从在线且已授权的本机和局域网账号中选择军师、力工和审核官。力工列表按主力工、备胎的顺序排列。当前力工离线、超时或执行报错时，Hub 会记录原因并交给下一位力工。常用搭配可以保存为班底模板。

| 档位 | 流程 |
| --- | --- |
| 轻量 `light` | 军师出方案，力工执行并完成任务。 |
| 标准 `standard` | 方案、执行、审核、交付总结。审核以 `[PASS]` 或 `[REWORK]` 结束，默认最多自动返工两轮。 |
| 最高强度 `max` | 在执行前加入方案预审与军师定稿，执行后逐项验收，默认最多自动返工三轮。 |

可启用方案审批，附意见退回重写或批准执行。达到自动返工上限后，任务暂停，操作者可附意见继续返工或强制放行。时间线显示流式输出、审核结论和工具日志，支持添加批注、中止和导出 Markdown 报告。审核官可选。军师和审核官使用只读模式。力工默认只读，选择工作区可写时必须填写目标主机上的工作目录。跨机接力使用同一配置路径，各主机的工作副本由使用者准备。自定义 CLI 可在「账号与授权」确认已有授权和沙箱支持，然后检查授权。

```powershell
$run = npx.cmd amesh --json pipeline start --title '多机评审' --goal '检查工作副本并提交验收报告' --planner 'codex-review' --executors 'gemini-review,codex-review' --reviewer 'codex-review' --tier standard --approve-plan | ConvertFrom-Json
npx.cmd amesh pipeline list
npx.cmd amesh pipeline approve $run.id
# 如需取消，可在任务仍活动时执行
npx.cmd amesh pipeline abort $run.id
```

管理 API 提供 `/api/presets` 和 `/api/pipelines`。流水线详情、审批、插话、返工、放行、中止和报告导出位于 `/api/pipelines/:id` 下。

## Hub 配置与运行边界

| 设置 | 用途 |
| --- | --- |
| `HOST`、`PORT` | Hub 默认绑定 `0.0.0.0`，监听 TCP `3890`。启动脚本用回环地址打开网页，修改绑定地址时可在主控机终端手动启动与访问。 |
| `AGENT_MESH_DATA_DIR` | Hub 状态目录，默认是启动目录下的 `.agent-mesh`。保护其中的账号配置和配对信息。 |
| `DISABLE_DISCOVERY=1`、`DISABLE_LOCAL_NODE=1` | 分别停用 UDP 发现和内置节点。 |
| `AGENT_MESH_HUB`、`--hub` | 指定 `amesh` 使用的 Hub。默认 `http://127.0.0.1:3890`，显式 `--hub` 优先。 |
| `AGENT_MESH_ADMIN_TOKEN` | 远程管理时，在 Hub 和运行 `amesh` 的终端设置相同的管理令牌。管理 API 和 UI 事件流默认接受 Hub 的回环访问。 |

Pair Token 用于节点配对和下载接入包。默认 HTTP 和 WebSocket 适合受信任的局域网。配对前核对主控机地址，令牌只提供给获准加入或管理的操作者。

房间暂停时会中止当前回合，恢复后进入下一轮。`--max-turns` 统计已发起的回合。Hub 重启后，运行中的房间与流水线会恢复为暂停，进行中的派单回合标记为已中止。
