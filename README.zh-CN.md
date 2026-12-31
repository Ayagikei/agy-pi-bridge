<div align="center">

<img src="assets/logo.svg" alt="agy-pi-bridge logo" width="76" />

# agy-pi-bridge

**面向 Google Antigravity 的结构化 Pi CLI 代理编排插件**

强类型 MCP 工具 · 零轮询事件等待器（`agy-pi wait`） · 流式 `--mode json` 智能活性看门狗 · 内置可视化 **Roles Studio** 与 **设置页（中/英切换）** Sidecar 面板

[English](README.md) · 简体中文

</div>

---

## 为什么做 `agy-pi-bridge`？

日常在 Antigravity 里直接通过 `run_command("pi -p ...")` 协作，高频使用后会遇到几个典型痛点：
- 每次派发都要重复拼写长串参数（`--model`、`--thinking`、`--exclude-tools`、`--append-system-prompt`、临时 Prompt 文件与输出重定向）。
- 文本模式 `pi -p` 会缓冲输出直到结束，运行期间输出文件一直是 0 字节，主代理不得不反复配 `schedule` + 手工跑 `ps` / `pgrep` / `tail` 查活性。
- Antigravity MCP 工具存在 180 秒单次调用上限，且没有后台长任务完成推送。

`agy-pi-bridge` 通过**混合双轨架构**彻底解决这些问题：

1. **强类型 MCP 管控层（`agy-pi-bridge_bridge`）**：提供 6 个 MCP 工具（`pi_run`、`pi_batch_run`、`pi_status`、`pi_result`、`pi_cancel`、`pi_roles`），默认采用 Lazy 模式并在 `rules/AGENTS.md` 内联参数签名（不抢占 Antigravity eager 工具预算、不被宿主裁剪、也无需额外读 schema 轮次）。短任务（`mode: "auto"`，`syncWaitSec <= 140`）**1 轮直出结构化结果**；超时不报错、不杀进程，自动平滑降级为异步并返回 `runId` 与 `waitCommand`。
2. **零轮询事件等待器（`agy-pi wait`）**：复用 Antigravity 原生 `run_command` 后台完成唤醒机制（Reactive Wakeup）。Pi 结束或触发卡死告警的瞬间立即退出并打印精简摘要与本次增量变更文件，零定时轮询。
3. **流式 `--mode json` + 三层智能看门狗**：严格按 LF 分帧解析 Pi JSONL 事件流，实时追踪轮次、当前工具、重试与子进程树 CPU（自动区分正在编译/跑测试的 `busy_child` 与真正卡死的 `stalled`）；取消或硬超时按进程组（`-PGID`）整树清理，不留孤儿僵尸进程。
4. **原生主题 Sidecar 侧边栏面板（`sidecar://agy-pi-bridge/bridge/`）**：
   - **运行监控（Runs）**：实时任务列表、执行时间线（工具调用 + 可选的 Pi 普通文本输出与实时流式发言）、可折叠任务提示词预览、本次增量变更文件、快速试跑（Quick Run）、一键续跑（Resume）、取消与结果发回聊天。
   - **角色编辑器（Roles Studio）**：可视化新增、编辑、复制、重置、JSON 导入导出角色预设，支持拉取本机 `pi --list-models` 自动补全与只读角色 `允许外部 MCP` 护栏配置，保存后写入 `profiles.json` 对 MCP 与 CLI 实时生效。
   - **设置页（Settings）**：默认英文，支持一键切换简体中文并跨会话持久保存；支持开关运行详情中的「显示任务提示词」与「显示 Pi 普通输出」、调整轮询间隔、查看运行环境与目录路径、清理历史，并内置一键发送给 Agent 的角色配置引导 Prompt。
5. **保持 1x 额度倍率**：插件不包含 Antigravity 自定义 `agents/*.md`，仅包含 MCP、CLI、Rules、Skill 与 Sidecar。

---

## 环境要求

- **Node.js >= 22**（零第三方运行依赖；`install.sh` / `install.ps1` 也会自动探测 Antigravity 内置的 `agy-node`）
- 已安装并完成认证的 **[Pi CLI](https://github.com/earendil-works/pi)**（可正常运行 `pi --list-models`）
- **Google Antigravity**（Desktop / IDE / CLI）

---

## 安装指南

### 方式一：克隆并运行安装脚本（推荐）

macOS / Linux：

```bash
git clone https://github.com/Ayagikei/agy-pi-bridge.git
cd agy-pi-bridge

# 拷贝安装到 ~/.gemini/config/plugins/agy-pi-bridge
./install.sh

# 或软链安装（本地开发实时生效）
./install.sh --link
```

Windows PowerShell：

```powershell
git clone https://github.com/Ayagikei/agy-pi-bridge.git
cd agy-pi-bridge
.\install.ps1
```

### 方式二：直接克隆到 Antigravity 插件目录（macOS / Linux 具备 `/bin/sh` 环境）

```bash
git clone https://github.com/Ayagikei/agy-pi-bridge.git ~/.gemini/config/plugins/agy-pi-bridge
```

### 方式三：直接让 Antigravity 帮你安装

把下面这段话直接发给 Antigravity：

```text
请帮我克隆 https://github.com/Ayagikei/agy-pi-bridge.git 并运行 install.sh（Windows 运行 install.ps1）完成安装，完成后给我插件管理页和 Pi Bridge 侧边栏面板的直达链接。
```

安装完成后：
1. 在 Antigravity **Customizations → Installed**（或 `customization://agy-pi-bridge`）中确认 **Pi Agent Bridge** 已启用。
2. 开启一个**新会话**，即可自动挂载 `agy-pi-bridge_bridge` MCP 工具与路由规则。
3. 打开侧边栏面板 `sidecar://agy-pi-bridge/bridge/`，可在 **Settings（设置）** 中一键切换为简体中文。

---

## 配置角色（安装后推荐第一步）

为了兼容不同开发者的模型订阅，**内置的 10 个默认角色都预配好了只读护栏、防二次委派、设备互斥锁与看门狗超时，但 `model` 默认留空**（自动沿用你的 Pi CLI 默认模型），避免硬编码特定账号才有的私有模型名。

你有 **3 种方式** 给各角色分配你本机最合适的模型：

### 方式一：让 Antigravity Agent 自动帮你配好所有角色（最省心）

在新会话中直接发送下面这段提示词（也可以在 **Pi Bridge → 设置** 页面一键点击「发送到聊天」）：

```text
请使用 pi_roles(operation: "models") 查看我本机可用的 Pi 模型（模型较多时按 provider 过滤），然后结合我的常用模型，通过 pi_roles(operation: "upsert") 帮我自动配置好 agy-pi-bridge 的 explore、implement、review 和 accept_mobile 等内置角色的模型与 thinking 强度。
```

如果你想自己指定分工策略，也可以直接告诉 Agent，例如：

```text
请先用 pi_roles(operation: "models", provider: "openai") 查一下我本机可用模型，然后用 pi_roles(operation: "upsert") 帮我配置 agy-pi-bridge 角色：
- explore_fast / explore_deep：分别配我常用的轻量探索模型和深度分析模型（保持只读）
- implement_logic / implement_complex：配我的主力编码模型（保持单层执行，不开启子代理）
- review_routine / review_deep：配我的独立代码审查模型
- accept_mobile：配支持图片的多模态验收模型（保留设备序列号互斥锁）
配置完成后给我一张角色映射表确认。
```

> **写给 Agent / 高级用户的提示**：本机模型数量较多时，直接调用 `pi_roles(operation: "models")` 会自动按 `provider` 分组汇总；如需查看某个厂商的完整清单，传入 `provider` 或 `query` 过滤（例如 `pi_roles(operation: "models", provider: "openai", query: "mini")`）。通过 `pi_roles(operation: "upsert")` 保存的修改会原子写入 `~/.gemini/antigravity/plugin_state/agy-pi-bridge/profiles.json`，对 MCP、CLI 与 Sidecar UI 立即热生效。

### 方式二：在 Sidecar 可视化面板（Roles Studio）中编辑

打开 **Pi Bridge**（`sidecar://agy-pi-bridge/bridge/`）→ **角色（Roles）**：
- 点击任意内置角色（或点 **+ 新建角色**）；
- 点击 **模型列表** 按钮一键拉取本机 `pi --list-models` 补全候选；
- 可视化调整主模型、Thinking 强度、Fallback 回退模型、会话模式、只读/子代理/设备锁开关、排除工具标签、三层超时和追加系统提示词；
- 点 **保存** 即时生效，无需重启；也可点 **JSON** 随时备份、导入或分享配置。

**Codex 快速模式**按角色设置，字段为 `codexFastMode`。默认值 `"inherit"` 沿用 Pi 设置。安装 [@nijaru/pi-fast-mode](https://www.npmjs.com/package/@nijaru/pi-fast-mode) 扩展后，`"on"` 请求 `--service-tier openai:priority` 或 `--service-tier openai-codex:priority`，`"off"` 传入 `--service-tier off`。每次启动（含回退）都按显式模型前缀判断（忽略大小写），其他提供商或未指定提供商时不传参数。会话内的设置优先。未安装该扩展时，传入 `--service-tier` 会被 Pi 拒绝并退出。支持快速模式的订阅模型开启后可能消耗更多额度。

### 方式三：直接编辑 `profiles.json`

本地覆写保存在 `~/.gemini/antigravity/plugin_state/agy-pi-bridge/profiles.json`（JSON 数组，只写需要覆盖的字段即可自动与内置默认合并）：

```json
[
  {
    "id": "explore_fast",
    "model": "你的provider/轻量模型",
    "thinking": "medium"
  },
  {
    "id": "implement_logic",
    "model": "你的provider/主力编码模型",
    "thinking": "low",
    "systemPromptAppend": "请亲自完成全部代码修改与验证，禁止再向子代理二次委派实现，不要执行 git commit 或 push。"
  },
  {
    "id": "review_deep",
    "model": "你的provider/深度审查模型",
    "thinking": "high"
  },
  {
    "id": "accept_mobile",
    "model": "你的provider/多模态验收模型",
    "thinking": "high"
  }
]
```

---

## 内置角色一览

| 角色 ID | 分类 | 默认安全护栏 | 会话模式 |
| :--- | :--- | :--- | :--- |
| `explore_fast` / `explore_broad` | 探索 | 只读（排除 `edit,write,bash`）、单层执行（禁用子代理） | Ephemeral |
| `explore_deep` | 探索 | 只读深度追踪（排除 `edit,write,bash`）、单层执行（禁用子代理） | Persistent |
| `implement_logic` / `implement_complex` / `implement_hard` | 实现 | 直接修改源码、单层执行（禁用子代理防孤儿挂起） | Persistent |
| `review_routine` / `review_deep` | 审查 | 只读、单层执行、结构化分级审查契约 | Persistent |
| `accept_mobile` | 验收 | 仓库源码只读（排除 `edit,write`，保留 `bash`）、强制 `deviceSerial` 设备互斥锁 | Persistent |
| `accept_orchestrator` | 验收 | 仓库源码只读（排除 `edit,write`）、允许调度只读验收子代理 | Persistent |

> **会话持久化与清理说明**：`explore_deep` 默认开启 `persistent` 以便长耗时深度调研超时后支持 `resumeRunId` 续跑；如不希望保留 Pi 原生会话，可在角色中覆写 `sessionMode: "ephemeral"`。Bridge 的「瘦身日志」「清理历史」及 `--purge-state` 仅清理 `~/.gemini/antigravity/plugin_state/agy-pi-bridge/` 下的文件，不会删除 Pi 自身保存的会话历史。Windows 用户请直接运行 `.\install.ps1`（不加 `--link`），安装脚本会自动将 `mcp_config.json` 改写为本机 Node.js 可执行文件而非 `/bin/sh`。

---

## Astra 持续模式

对 AGY 说「用持续模式让 Pi 审查当前改动，跟到结束」。这只开启本次任务的推理参数，不修改角色，也不等于保存会话。Pi 端需用 ChatGPT 登录并加载支持 `--persistent` 的扩展（如 `pi-astra-persistent`）；用 `pi --help` 核对。更新插件后重新加载 AGY 的 MCP 和 Sidecar，开新会话读取规则。

```json
{"role":"review_deep","cwd":"/absolute/project","prompt":"检查当前改动，列出可复现的问题和依据","model":"openai/gpt-6.3-astra","thinking":"persistent","mode":"async"}
```

将上述参数交给 `pi_run`。AGY 在后台执行返回的 `waitCommand`，任务结束或疑似停滞时提前唤醒，否则每 600 秒返回一次。退出码 `124` 不代表任务失败：看 `pi_status`，仍在运行就继续等待原 `runId`，不要再次派发。持续静默但正常的任务可在原等待命令后加 `--no-stall-exit`。完成后检查 `pi_result`。关闭 AGY 会话后不保证自动唤醒，重连时先按 ID 查状态。

默认空闲告警至少 600 秒，硬超时至少 24 小时，任务显式传入的超时优先；不保证运行时长。切换到备用模型会退出持续模式。恢复已结束且保存了会话的任务时，要继续使用此模式需再传 `thinking: "persistent"` 和 Astra 模型。详见[监听与异常处理](skills/pi-bridge/SKILL.md)。

## MCP 工具与 CLI 速查

### MCP 工具（`agy-pi-bridge_bridge`）

| 工具 | 作用 |
| :--- | :--- |
| `pi_run` | 派发指定角色，或传 `resumeRunId` 一键续跑已结束/已取消的持久化任务（自动继承原角色、工作区、会话与设备锁；支持 `mode: "auto" \| "sync" \| "async"`、`syncWaitSec <= 140`） |
| `pi_batch_run` | 并发启动多个独立任务（启动前预检同设备冲突，中途失败自动回滚已启动任务） |
| `pi_status` | 实时查看健康度（`healthy` / `busy_child` / `stalled`）、轮次、工具数、耗时与子进程状态 |
| `pi_result` | 按区块（`summary` / `full_excerpt` / `errors` / `timeline`）拉取 `<= 7.5 KB` 摘要及完整落盘路径 |
| `pi_cancel` | 按进程组（`-PGID`）彻底终止任务及全部子进程，并回报增量变更文件 |
| `pi_roles` | 列出、查看、新增/覆写、删除、重置角色，或按 `provider` / `query` 过滤查询本机 Pi 模型 |

### CLI 命令（`bin/agy-pi.mjs`）

```bash
# 零轮询等待任务完成（退出码：0=完成, 1=失败, 124=卡死告警, 130=已取消）
node bin/agy-pi.mjs wait <runId...> [--mode all|any] [--fail-fast] [--no-stall-exit]

# 终端直接派发、查看状态或取消
node bin/agy-pi.mjs run --role review_routine --cwd /path/to/repo --prompt "审查当前 git diff"
node bin/agy-pi.mjs run --resume-run <runId> --prompt "修复 P1-1 并复跑单测"
node bin/agy-pi.mjs status [runId]
node bin/agy-pi.mjs cancel <runId>

# 查看角色与过滤本机可用模型
node bin/agy-pi.mjs roles list
node bin/agy-pi.mjs roles models
node bin/agy-pi.mjs roles models --provider openai --query mini
```

---

## 卸载

```bash
./uninstall.sh
# 如需同时清除本地保存的 profiles.json、settings.json 与运行历史：
./uninstall.sh --purge-state
```

Windows PowerShell：

```powershell
.\uninstall.ps1
# 同时清理状态目录：
.\uninstall.ps1 --purge-state
```

---

## 本地测试

```bash
npm test
```

## 许可证

[MIT + NO CLAUDE（MITNC-1.0）](LICENSE) 是源码可见许可，不是标准 MIT。它排除 Anthropic 及第 2(a) 条定义的相关方。根据第 2(c) 条，独立用户为自身而非 Anthropic 的目的使用本项目时，可以自行选择工具。
