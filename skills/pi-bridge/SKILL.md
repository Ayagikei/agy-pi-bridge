---
name: pi-bridge
description: Use for Pi delegation from Antigravity, including 持续模式 (Astra persistent thinking), background waitCommand check-ins, resume, cancellation, roles and the Pi Bridge sidecar.
---

# Pi Agent Bridge (`/pi-bridge`)

Use `agy-pi-bridge` to delegate read-only codebase exploration, bounded logic-layer implementation, independent diff review, and multimodal mobile acceptance to Pi CLI without hand-crafting shell pipelines or polling timers.

## Available MCP Tools (`ServerName: "agy-pi-bridge_bridge"`)

Call via `call_mcp_tool(ServerName: "agy-pi-bridge_bridge", ToolName: "<tool>", Arguments: {...})` directly (no need to read schema JSON files first; or invoke directly if exposed eagerly). Always pass an explicit absolute workspace path as `cwd`.

1. **`pi_run`** — Launch a role with built-in guardrails, streaming `--mode json` tracking, and automatic artifact archival:
   - `role`: Built-in or custom role ID (call `pi_roles(operation: "list")` to inspect).
   - `cwd`: Absolute path to the workspace or worktree.
   - `prompt`: Self-contained task prompt.
   - `mode`: `"auto"` (default; waits up to `syncWaitSec <= 140` and gracefully degrades to async `runId` + `waitCommand` without killing), `"sync"`, or `"async"` (returns immediately).
   - Optional overrides: `resumeRunId` (one-shot resume of a finished/cancelled persistent run — auto-inherits `role`, `cwd`, `sessionId`, `deviceSerial`, `model`, `thinking`, `allowMcp`, `allowedMcpServers`, so `role` and `cwd` can be omitted; concurrent resumes of the same active session are rejected with `409`), `allowMcp` (enable external MCP on `readOnly` roles while still hard-blocking `edit/write/bash/codemode/mcp__node_repl*`), `allowedMcpServers` (optional server-name prompt scope hint, e.g. `["firebase"]`; implies `allowMcp: true`), `sessionId` (explicit Pi session), `whitelist` (files allowed to edit), `deviceSerial` (required for `accept_mobile`; enforces device mutex), `model`, `thinking`, `label`, `idleTimeoutSec`, `hardTimeoutSec` (raise explicitly, e.g. `2400`, or split stages for full KMP + iOS `xcodebuild` runs), `extraSystemPrompt`.

2. **`pi_batch_run`** — Start multiple independent tasks concurrently in one call (rejects duplicate `deviceSerial` before spawning) and receive one aggregated `waitCommand` (`--mode all` waits for all runs to finish unless one stalls or `--fail-fast` is passed, prioritizing each run's status and preserving result paths within budget). For very large trees (100+ files), split reviews by module or raise `hardTimeoutSec` explicitly; finished persistent runs (`review_*`, `explore_deep`) with a retained session can be resumed via `resumeRunId`.

3. **`pi_status`** — Live health snapshot (`healthy` / `busy_child` / `stalled`), turn/tool counts, current tool, idle seconds, and subprocess CPU state.

4. **`pi_result`** — Retrieve bounded structured output (`section: "summary" | "full_excerpt" | "errors" | "timeline"`) plus `resultPath` and `eventsPath` for full `read_file` inspection.

5. **`pi_cancel`** — Terminate the entire Pi process group (`SIGTERM -> SIGKILL` on `-PGID`) and report changed files.

6. **`pi_roles`** — Inspect or modify role definitions (`operation: "list" | "get" | "upsert" | "delete" | "reset" | "models"`). Edits persist atomically to `profiles.json` and apply immediately.

## 持续模式 / Persistent thinking

“用持续模式让 Pi …” / “use persistent mode” means the **Astra effort for this dispatch**, not a stored session, `pi_roles` update, or a prompt loop. An ordinary long task does not imply opt-in. A request to check an existing task starts with `pi_status`, not `pi_run`.

For “用持续模式审查当前 diff，跟到结束”, call `pi_run` once with arguments like these (replace the path and scope):

```json
{"role":"review_deep","cwd":"/absolute/project","prompt":"Review the current diff read-only. Cite concrete regressions with file and line, or report none.","model":"openai/gpt-6.3-astra","thinking":"persistent","mode":"async"}
```

Choose a role matching the actual task, e.g. `implement_hard` for approved logic changes. Preserve permissions and explicit limits. Pi needs ChatGPT sign-in and an extension registering `--persistent`, **not** `--thinking persistent`. If the option is unknown or the bridge rejects the mode, report the missing extension or stale MCP/sidecar; do not retry as ordinary thinking without telling the user. Long requests can consume more quota. The bridge defaults to at least 600 s idle alert and 24 h hard timeout, unless explicitly overridden per run. Soft timeout is advisory. This is not a promised duration.

1. Keep `runId` and `waitCommand`. Start exactly one background `run_command` (`WaitMsBeforeAsync: 500`) with that command, including `--timeout 600` and any `--state-dir`. Do not block an MCP call for 10 minutes. For `pi_batch_run` opt in per task; use the combined waiter and inspect all IDs. Never duplicate waiters.
2. When it exits `124`, call `pi_status` with the same `runId` or `runIds`. A deadline ends only the waiter. Compare turn/tool counts, recent progress and child activity; check `pi_result(section: "timeline")` if unclear. If still `healthy` or `busy_child`, re-run that same background wait. Repeat until terminal, without prompting Pi or scheduling another worker. If status already changed to terminal, collect the result instead.
3. `stalled` is a liveness alert. Inspect recent tools, retries and processes. If legitimately quiet, append `--no-stall-exit` for one 600 s wait to avoid instant repeat wakeups. If blocked, surface evidence and ask for needed input; use `pi_cancel` only when authorized. A `fallbackUsed` model no longer has the requested Astra effort; disclose it.
4. On terminal status (`0` success, `1` error, `130` cancelled), read `pi_result` (use `section: "errors"` for failures), validate claimed outputs and report partial work or gaps. For a mixed batch, collect each terminal result and keep listening for active siblings. If a waiter fails or AGY reconnects, check `pi_status` before assuming the worker stopped. Recover a missing waiter with `node "<plugin-root>/bin/agy-pi.mjs" wait <runId> --timeout 600` using the original state directory. Wakeup requires a live listening host.
5. Only for a **new follow-up** on a terminal run with `sessionId`, use `resumeRunId` + a fresh prompt. Explicitly pass `thinking: "persistent"`, the Astra model and `mode: "async"` again if requested. A plain resume uses native thinking. Never resume an active run.

## Zero-Polling Long-Task Workflow

For tasks expected to run longer than ~2 minutes (implementation, deep review, mobile acceptance):

1. Call `pi_run(..., mode: "async")` (or let `mode: "auto"` degrade after `syncWaitSec`).
2. Start a single background `run_command` with the returned `waitCommand` (`WaitMsBeforeAsync: 500`):
   ```bash
   node "<plugin-root>/bin/agy-pi.mjs" wait <runId>
   ```
3. Continue parallel work (e.g., UI work in Antigravity) or stop calling tools to wait.
4. When the Pi run finishes—or triggers the idle/CPU stall detector—`agy-pi wait` exits immediately and prints a concise structured summary, waking Antigravity automatically with zero polling turns:
   - Exit `0`: completed cleanly.
   - Exit `1`: failed (inspect `error` / `resultPath`).
   - Exit `124`: bounded wait expired or `stalled` alert (worker stays alive). Inspect health before acting. For verified silent work use `--no-stall-exit`; retain `--timeout 600` for persistent thinking.
   - Exit `130`: cancelled.

## Sidecar UI Panel (Live Monitor & Roles Studio)

When the user wants to monitor running Pi agents visually or edit/add/reset roles (model, thinking, fallback, tool exclusions, timeouts, system prompt):

- Surface the sidecar pill: `[Pi Bridge](sidecar://agy-pi-bridge/bridge/)`
- If the plugin needs to be enabled or toggled: `[Pi Agent Bridge](customization://agy-pi-bridge)`
