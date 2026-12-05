---
name: agent-mesh
description: 用 AgentMesh 在局域网电脑和 Windows 11 虚拟机上调用已授权的 AI 账号、派单、发起多账号讨论或启动自由编排。适用于 Orca 协调者和其他需要跨节点执行任务的 Agent。
---

# AgentMesh

需要调用另一台局域网电脑或 Windows 11 虚拟机上的账号时，通过 AgentMesh 选定节点和账号。多个账号需要共享讨论记录并按轮次交叉评审时，创建讨论室。需要按方案、执行和验收交付时，使用自由编排。Hub 首次发现在线节点已安装并授权的受支持 CLI 时，会登记默认账号。本机使用 `local-<provider>`，远程节点使用主机备注或名称加厂商名。手动删除默认账号后，Hub 会记住删除结果。

在 Orca 中保留主任务、依赖关系、授权与最终验收。本地需要独立工作树或 Orca Worker 时，用现有 Orca 编排。跨局域网调用特定账号时，由协调者运行 `amesh`，把 AgentMesh 的派单 ID 或房间 ID 记到对应的 Orca 任务中。两边的 ID 各自由所属命令使用。

## 执行顺序

1. 从 Hub 所在机器执行 `amesh --json status`、`amesh --json host list` 和 `amesh --json account list`。确认节点在线、所需 CLI 在目标节点上可用、账号归属正确。账号或主机重名时使用 ID。Hub 和节点的接入流程见 [README](../../README.md)。
2. 用 `account check` 查看指定账号的授权状态。需要新的登录时，按用户授权运行 `account login`。Codex 设备码和验证地址从标准错误实时输出，由用户完成授权。其他交互式登录按返回提示在账号所在节点操作。
3. 单账号任务用 `worker-start`，在 `--spec` 写明目的、可访问的路径、权限、交付物和验收证据。`--on` 匹配账号已登记的主机。保存返回的 `id`，用 `worker-read` 查看 `status` 和 `turns`。上一轮结束后，可以用 `send` 在同一派单里追问。
4. 多账号需要共享上下文时，用 `room create` 和 `room start`。按需用 `room interject` 补充证据，使用 `room pause` 暂停。用 `room export` 取得记录，确认实际完成的回合和分歧，再将结论与证据交回 Orca。
5. 需要分岗位交付时，用 `pipeline start` 或工作台「自由编排」。按顺序填写主力工和备用力工。记录返回的流水线 ID。启用 `--approve-plan` 后，阅读方案并取得所需授权，再用 `pipeline approve` 放行。工作台支持班底模板、批注、打回、放行和导出报告。

## 命令速查

以下用法以 `amesh` 在 PATH 中为例。在 Windows 仓库根目录可用 `npx.cmd amesh` 替换。Hub 默认地址为 `http://127.0.0.1:3890`，可用 `--hub <url>` 或 `AGENT_MESH_HUB` 指定。`--json` 将结果写到标准输出，`room export` 的 JSON 结果包含 `markdown` 字段。

```text
amesh --json status
amesh --json host list
amesh --json host ping <ip>
amesh --json host scan
amesh --json host rescan <host>
amesh --json host install <host> <provider>
amesh --json pair info

amesh --json account list
amesh --json account add <provider> --name <name> [--host <host>] [--model <model>]
      [--use-default] [--profile-dir <dir>] [--cwd <dir>] [--sandbox <mode>]
      [--api-base <url>] [--api-key-env <name>] [--custom-command <cmd>] [--custom-arg <arg> ...]
amesh --json account login <id-or-name>
amesh --json account check <id-or-name>

amesh --json worker-start --account <id-or-name> --spec <text>
      [--on <host>] [--model <model>] [--cwd <dir>] [--sandbox <mode>]
amesh --json worker-list
amesh --json worker-read --dispatch <id>
amesh --json send --to <id> --body <text>
amesh --json worker-abort --dispatch <id>

amesh --json room list
amesh --json room create --name <name> --members <a,b,...>
      [--mode <mode>] [--moderator <account>] [--max-turns <n>]
amesh --json room start <id> --topic <text>
amesh --json room interject <id> --body <text> [--interrupt]
amesh --json room pause <id>
amesh --json room resume <id>
amesh --json room abort <id>
amesh --json room export <id>

amesh --json pipeline list
amesh --json pipeline start --title <title> --goal <goal> --planner <id-or-name> --executors <a,b>
      [--reviewer <id-or-name>] [--tier light|standard|max] [--approve-plan] [--cwd <dir>] [--sandbox <mode>]
amesh --json pipeline approve <id>
amesh --json pipeline abort <id>
```

- 支持的 `<provider>` 为 `codex`、`antigravity`、`gemini`、`opencode`、`codebuddy`、`qwen`、`kimi`、`copilot`、`cursor`、`openai-compat`、`custom-cli`。`--profile-dir` 用于隔离账号数据，其路径由节点解释。使用默认厂商配置时可指定 `--use-default`。`antigravity` 使用节点默认 `agy` 登录态，暂不支持隔离槽位。`host scan` 触发一次局域网扫描，`host rescan` 重新探测指定节点的 CLI 与登录态，`host install` 在节点上执行白名单内的官方安装（`codex`、`opencode`、`codebuddy`、`gemini`、`qwen`、`copilot`、`kimi`）。
- `round_robin` 为默认房间模式。`mention_first` 优先调度被 `@` 点名的成员。`moderator` 让主持账号与其他成员交替，`--moderator` 指定的账号必须在 `--members` 中。房间默认最多发起 12 个回合，可用 `--max-turns` 指定 1 至 1000。
- `room interject` 默认追加一条人类消息。`--interrupt` 中止正在生成的回合。`room pause` 也会中止当前回合，恢复后进入下一轮。房间导出会包含讨论内容，汇报时只引用任务需要的部分。
- 轻量档安排军师与力工。标准档加入独立验收和军师总结，默认最多自动返工两轮。最高强度档再加入方案预审与定稿，默认最多自动返工三轮。审核官可选。审核末行使用 `[PASS]` 或 `[REWORK]`。达到返工上限后，流水线暂停，待操作者决策。

## 默认权限

- 新账号默认为 `read-only`。派单沿用账号的权限与目录，可显式覆盖。只读评审可在 `worker-start` 中显式传 `--sandbox read-only`，以覆盖账号已有的写入配置。
- `workspace-write` 必须配置节点上的 `cwd`。只有得到用户写入授权时，才使用 `--sandbox workspace-write --cwd <节点上的绝对路径>`。核对路径存在并指向授权项目。房间沿用成员的有效配置，开会前核对每位成员的权限。Hub 端或 Orca 工作树路径由各自机器解释，跨机任务需要提供节点确实能读取的工作副本或材料。
- `custom-cli` 由配置的可执行文件执行权限约束，接收 `AGENT_MESH_SANDBOX_MODE`。仅使用可信且能落实对应模式的命令。`openai-compat` 通过配置的 HTTP 端点发送任务文本。
- 自由编排的军师和审核官强制使用 `read-only`。力工按任务设置运行，默认只读。开启 `workspace-write` 时必须填写工作目录。跨主机接力传递方案和执行记录，工作副本由操作者在各节点准备。自定义 CLI 完成外部授权后，可在「账号与授权」确认其授权与沙箱支持并检查状态。
- 管理 API 和 UI 事件流默认限制在 Hub 回环访问。跨机管理须在 Hub 与客户端设置相同的 `AGENT_MESH_ADMIN_TOKEN`。Pair Token 用于节点配对和下载接入包，`pair info` 会返回该令牌和接入命令。只把配对信息提供给获准加入节点的操作者，账号凭据保留在对应节点上。
