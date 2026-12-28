---
name: pi-bridge
description: Orchestrate Pi CLI agents from Antigravity with configurable roles, sync/async dispatch, zero-polling event wait, streaming JSONL liveness monitoring, and the Pi Bridge Roles Studio sidecar panel. Activate when dispatching, monitoring, cancelling, or configuring Pi agent roles.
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
   - Exit `124`: `stalled` alert (no JSONL events for `idleTimeoutSec` and no active child CPU; process is still alive and stdout includes idle seconds, process-tree CPU summary, and the last 3 tools within the output budget so you can decide immediately without extra `pi_status` calls). For legitimately long remote (`ssh`) or silent commands, re-attach with `--no-stall-exit` to wait until completion or `hardTimeoutSec`.
   - Exit `130`: cancelled.

## Sidecar UI Panel (Live Monitor & Roles Studio)

When the user wants to monitor running Pi agents visually or edit/add/reset roles (model, thinking, fallback, tool exclusions, timeouts, system prompt):

- Surface the sidecar pill: `[Pi Bridge](sidecar://agy-pi-bridge/bridge/)`
- If the plugin needs to be enabled or toggled: `[Pi Agent Bridge](customization://agy-pi-bridge)`
