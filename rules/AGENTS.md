# agy-pi-bridge Tool Routing Rules

When `agy-pi-bridge` is enabled, prefer its MCP tools (`agy-pi-bridge_bridge`) over hand-crafting raw `pi -p` shell pipelines.

## 持续模式 / Astra persistent thinking

When the user asks to **use** “持续模式”, “持续推理” or “persistent mode” for a Pi task, call `pi_run` once with the appropriate role, absolute `cwd`, task + completion criteria in `prompt`, `model: "openai/gpt-6.3-astra"`, `thinking: "persistent"`, `mode: "async"`. Never enable by default, change a role, or confuse it with session retention. Monitoring an existing run is NOT a new dispatch.

- Save `runId` and run the returned `waitCommand` unchanged in **one** background `run_command` (`WaitMsBeforeAsync: 500`). It includes `--timeout 600`. Stop issuing polls; a terminal event or stall can wake you earlier.
- Exit `124` is a checkpoint, **not cancellation**. Inspect `pi_status` for that ID, compare progress/tools/health, report material changes. While running, reattach the same wait command after each check. For a verified silent operation still marked `stalled`, append `--no-stall-exit` for the next bounded wait. Never send “continue”, resume, or start a duplicate worker just to monitor it.
- At terminal status inspect `pi_result` and verify outputs. Report fallback (no longer persistent), failure or cancellation honestly. After a disconnect, look up the original ID first. See `skills/pi-bridge/SKILL.md` for recovery and batches.

## Calling Convention & Quick Schemas (`ServerName: "agy-pi-bridge_bridge"`)

Tools ship in lazy mode so they are never dropped by Antigravity's eager-tool budget. Call them directly via `call_mcp_tool(ServerName: "agy-pi-bridge_bridge", ToolName: "<tool>", Arguments: {...})` **without reading `mcp/agy-pi-bridge_bridge/*.json` first** (or invoke `mcp_agy-pi-bridge_bridge_<tool>` directly if exposed eagerly):

- `pi_run`: `{ prompt, role?, cwd?, resumeRunId?, mode?: "auto"|"sync"|"async", syncWaitSec?: <=140, sessionId?, model?, thinking?, allowMcp?: boolean, allowedMcpServers?: string[], deviceSerial?, whitelist?: string[], label?, extraSystemPrompt?, idleTimeoutSec?, softTimeoutSec?, hardTimeoutSec? }`
  - To continue a terminal run with a retained session, pass `resumeRunId` + the follow-up `prompt`. Inherits `role`, `cwd`, `sessionId`, `deviceSerial`, `model`, native `thinking`, and `allowMcp`/`allowedMcpServers`. Persistent **effort** must be requested again.
  - Short exploration or routine reviews (<2 min): use `mode: "auto"` (returns the structured result in 1 turn if finished within `syncWaitSec`, or degrades gracefully to `status: "running"` with `runId` and `waitCommand`).
  - Long implementation, deep review, or device acceptance (>2 min): use `mode: "async"` and attach the returned `waitCommand` via a background `run_command` (`WaitMsBeforeAsync: 500`) for zero-polling Reactive Wakeup instead of manual `schedule` polling or `ps`/`tail` checks.
- `pi_batch_run`: `{ tasks: [{ prompt, role?, cwd?, resumeRunId?, deviceSerial?, model?, thinking?, allowMcp?: boolean, allowedMcpServers?: string[], sessionId?, whitelist?: string[], label?, extraSystemPrompt?, idleTimeoutSec?, softTimeoutSec?, hardTimeoutSec? }], cwd? }` — launch multiple independent roles in parallel (enforces `deviceSerial` exclusivity) and wait via one combined `waitCommand`. Under lazy `call_mcp_tool`, pass `tasks` as a JSON string (`JSON.stringify([...])`) or use parallel `pi_run` calls to avoid host nested-array corruption.
- `pi_status`: `{ runId?, runIds?: string[] }` — check live health (`healthy`, `busy_child`, `stalled`), turn/tool counts, elapsed time, and active subprocesses (omit IDs to list active and recent runs).
- `pi_result`: `{ runId, section?: "summary"|"full_excerpt"|"errors"|"timeline", maxChars?: <=7500 }` — retrieve bounded structured summary, excerpts, errors, or tool timeline plus `resultPath` for full `read_file` inspection.
- `pi_cancel`: `{ runId, reason? }` — cleanly terminate a run's entire process group (`-PGID`) and return incremental changed files.
- `pi_roles`: `{ operation?: "list"|"get"|"upsert"|"delete"|"reset"|"models", id?, roleId?, profile?, provider?, query?, force?, includeCustom? }` — list, inspect, upsert, delete, reset roles, or query `pi --list-models`.

## Built-in Role Lanes

| Role | Purpose |
| :--- | :--- |
| `explore_fast` / `explore_broad` / `explore_deep` | Read-only codebase lookup, call-chain tracing, and deep root-cause analysis |
| `implement_logic` / `implement_complex` / `implement_hard` | Scoped backend/shared/domain logic implementation and tests (never UI) |
| `review_routine` / `review_deep` | Independent read-only diff review and incremental re-review |
| `accept_mobile` / `accept_orchestrator` | Read-only-repo multimodal simulator/device acceptance (`deviceSerial` lock enforced) |

## Guardrails

- Keep UI/visual/creative implementation in Antigravity rather than Pi logic workers.
- Read-only roles (`explore_*`, `review_*`) default to `allowMcp: false` (`--no-mcp` + excludes `edit,write,bash,codemode,mcp,mcp__*`). For deterministic large-scale mechanical scans/inventories (e.g. 50–150+ call sites), prefer a local script or `batch_search` rather than turn-by-turn `explore_broad`. For read-only inspection that needs external MCP (e.g. Firebase Crashlytics / ASC), pass `allowMcp: true` or `allowedMcpServers: ["firebase"]` (hard guardrails still block `edit,write,bash,codemode,mcp__node_repl,mcp__node_repl__*`; `allowedMcpServers` acts as a prompt scope hint). When requesting a diff review, pass changed file paths or an exported diff file path in `prompt`; for very large trees (100+ files), split by module or raise `hardTimeoutSec` explicitly (finished persistent runs like `review_*` / `explore_deep` with a retained session can be resumed via `resumeRunId`).
- `agy-pi wait` exit codes: `0` = completed, `1` = failed, `124` = `stalled` liveness alert or wait timeout (process kept alive; single-run output and multi-run output within budget include recent tools and process-tree diagnostics for immediate decision; pass `--no-stall-exit` to keep waiting through long remote/silent commands), `130` = cancelled. With multiple runs, `--mode all` waits for every run to reach a terminal state unless a run stalls or `--fail-fast` is passed.
- For heavy multi-platform builds (e.g., full KMP + iOS `xcodebuild`), split build/verification stages or raise `hardTimeoutSec` explicitly (e.g., `2400`), and prefer foreground build commands with log redirection over `nohup ... &` so timeout/cancel cleanup is immediate. Do not resume the same `sessionId` / `resumeRunId` concurrently.
- Surface `[Pi Bridge](sidecar://agy-pi-bridge/bridge/)` when the user wants to monitor live runs or visually edit roles in Roles Studio.
