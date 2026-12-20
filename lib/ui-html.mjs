/**
 * Native-themed Sidecar Auxiliary Pane UI for Pi Agent Bridge.
 *
 * Features:
 * - Live Runs Monitor: short-lived adaptive polling (avoids Chromium's 6-connection
 *   per-origin HTTP/1.1 limit across conversations), tool execution timeline,
 *   Quick Run drawer, cancel & send-to-chat handoff.
 * - Roles Studio: visual role editor with model discovery (`pi --list-models`),
 *   thinking picker, guardrail toggles, interactive excluded-tools chip editor,
 *   watchdog thresholds, system prompt / contract editor, duplicate, reset,
 *   and JSON import/export.
 * - Settings: language toggle (default English, switchable to Simplified Chinese,
 *   persisted in sidecar settings.json), polling intervals, runtime diagnostics,
 *   maintenance actions, and one-click Agent Role Setup prompt handoff.
 */

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderAppHtml({ version = '0.2.11' } = {}) {
  const safeVersion = escapeHtmlAttr(version);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Pi Bridge</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: light dark;
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
        "Helvetica Neue", Helvetica, Arial,
        "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI",
        "Noto Sans CJK SC", "Noto Sans SC", sans-serif;
      --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace;

      --ui-bg: var(--background, #f6f8fa);
      --ui-fg: var(--foreground, #0f172a);
      --ui-card: var(--card, #ffffff);
      --ui-surface: var(--muted, rgba(15, 23, 42, 0.04));
      --ui-surface-hover: rgba(15, 23, 42, 0.075);
      --ui-muted-fg: var(--muted-foreground, #64748b);
      --ui-border: var(--border, rgba(15, 23, 42, 0.11));
      --ui-border-strong: rgba(15, 23, 42, 0.22);
      --ui-primary: var(--primary, #0f172a);
      --ui-primary-fg: var(--primary-foreground, #ffffff);
      --ui-accent: #2563eb;
      --ui-accent-soft: rgba(37, 99, 235, 0.11);
      --ui-ring: var(--ring, rgba(37, 99, 235, 0.32));

      --tone-running: #2563eb;
      --tone-running-bg: rgba(37, 99, 235, 0.11);
      --tone-busy: #0891b2;
      --tone-busy-bg: rgba(8, 145, 178, 0.12);
      --tone-stalled: #d97706;
      --tone-stalled-bg: rgba(217, 119, 6, 0.13);
      --tone-success: #16a34a;
      --tone-success-bg: rgba(22, 163, 74, 0.11);
      --tone-danger: #dc2626;
      --tone-danger-bg: rgba(220, 38, 38, 0.11);
      --tone-neutral: #64748b;
      --tone-neutral-bg: rgba(100, 116, 139, 0.12);

      --cat-explore: #0284c7;
      --cat-implement: #7c3aed;
      --cat-review: #d97706;
      --cat-accept: #059669;
      --cat-custom: #64748b;

      --console-bg: var(--muted, #f1f5f9);
      --console-fg: var(--foreground, #0f172a);
      --radius-sm: 6px;
      --radius-md: 10px;
      --radius-lg: 12px;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --ui-bg: var(--background, #0d1117);
        --ui-fg: var(--foreground, #e6edf3);
        --ui-card: var(--card, #151b23);
        --ui-surface: var(--muted, rgba(255, 255, 255, 0.05));
        --ui-surface-hover: rgba(255, 255, 255, 0.09);
        --ui-muted-fg: var(--muted-foreground, #8b949e);
        --ui-border: var(--border, rgba(240, 246, 252, 0.11));
        --ui-border-strong: rgba(240, 246, 252, 0.24);
        --ui-primary: var(--primary, #f0f6fc);
        --ui-primary-fg: var(--primary-foreground, #0d1117);
        --ui-accent: #58a6ff;
        --ui-accent-soft: rgba(88, 166, 255, 0.14);
        --ui-ring: var(--ring, rgba(88, 166, 255, 0.36));

        --tone-running: #58a6ff;
        --tone-running-bg: rgba(88, 166, 255, 0.15);
        --tone-busy: #22d3ee;
        --tone-busy-bg: rgba(34, 211, 238, 0.14);
        --tone-stalled: #f59e0b;
        --tone-stalled-bg: rgba(245, 158, 11, 0.16);
        --tone-success: #3fb950;
        --tone-success-bg: rgba(63, 185, 80, 0.15);
        --tone-danger: #f85149;
        --tone-danger-bg: rgba(248, 81, 73, 0.15);
        --tone-neutral: #9ca3af;
        --tone-neutral-bg: rgba(156, 163, 175, 0.14);

        --cat-explore: #38bdf8;
        --cat-implement: #a78bfa;
        --cat-review: #fbbf24;
        --cat-accept: #34d399;
        --cat-custom: #94a3b8;

        --console-bg: #090d12;
        --console-fg: #e6edf3;
      }
    }

    * { box-sizing: border-box; }
    [hidden] { display: none !important; }

    html, body {
      height: 100%;
      margin: 0;
      padding: 0;
      background: var(--ui-bg);
      color: var(--ui-fg);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.48;
      -webkit-font-smoothing: antialiased;
    }

    button, input, select, textarea {
      font: inherit;
      color: inherit;
    }

    .app {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
    }

    /* Top Header */
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 11px;
      border-bottom: 1px solid var(--ui-border);
      background: var(--ui-card);
      flex-shrink: 0;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .brand-icon {
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: linear-gradient(135deg, #1e293b, #0f172a);
      border: 1px solid rgba(56, 189, 248, 0.35);
      color: #38bdf8;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-family: var(--font-mono);
      font-weight: 700;
      font-size: 13px;
      flex-shrink: 0;
    }

    .brand-meta {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .brand-title {
      font-size: 13px;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .brand-sub {
      font-size: 11px;
      color: var(--ui-muted-fg);
      display: flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--tone-neutral);
      display: inline-block;
      flex-shrink: 0;
    }
    .status-dot.ok { background: var(--tone-success); }
    .status-dot.err { background: var(--tone-danger); }
    .status-dot.pulse {
      background: var(--tone-running);
      animation: pulse 1.6s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }

    .header-right {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }

    /* Segmented Tabs */
    .tabs {
      display: inline-flex;
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }

    .tab-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--ui-muted-fg);
      padding: 4px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
      transition: background 140ms, color 140ms;
    }

    .tab-btn:hover { color: var(--ui-fg); }
    .tab-btn[aria-selected="true"] {
      background: var(--ui-card);
      color: var(--ui-fg);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }

    .tab-count {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 5px;
      border-radius: 999px;
      background: var(--ui-surface);
      color: var(--ui-muted-fg);
    }
    .tab-count.active {
      background: var(--tone-running-bg);
      color: var(--tone-running);
    }

    /* Buttons */
    .btn {
      appearance: none;
      border: 1px solid var(--ui-border);
      background: var(--ui-card);
      color: var(--ui-fg);
      border-radius: var(--radius-sm);
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      white-space: nowrap;
      transition: background 120ms, border-color 120ms, opacity 120ms;
    }
    .btn:hover:not(:disabled) {
      background: var(--ui-surface-hover);
      border-color: var(--ui-border-strong);
    }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-icon { padding: 4px 7px; }
    .btn-sm { padding: 3px 8px; font-size: 11.5px; }
    .btn-primary {
      background: var(--ui-primary);
      color: var(--ui-primary-fg);
      border-color: var(--ui-primary);
    }
    .btn-primary:hover:not(:disabled) {
      opacity: 0.9;
      background: var(--ui-primary);
      border-color: var(--ui-primary);
    }
    .btn-danger {
      color: var(--tone-danger);
      border-color: rgba(220, 38, 38, 0.28);
      background: var(--tone-danger-bg);
    }
    .btn-danger:hover:not(:disabled) {
      border-color: var(--tone-danger);
      background: var(--tone-danger-bg);
    }
    .btn-ghost {
      border-color: transparent;
      background: transparent;
      color: var(--ui-muted-fg);
    }
    .btn-ghost:hover:not(:disabled) {
      color: var(--ui-fg);
      background: var(--ui-surface);
      border-color: transparent;
    }

    /* Main Workspace */
    .main {
      flex: 1;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      min-height: 0;
    }

    .pane {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden;
    }

    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--ui-border);
      flex-wrap: wrap;
      flex-shrink: 0;
    }

    .pill-row {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
    }

    .pill {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--ui-muted-fg);
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      transition: background 120ms, color 120ms;
    }
    .pill:hover {
      background: var(--ui-surface);
      color: var(--ui-fg);
    }
    .pill[aria-pressed="true"] {
      background: var(--ui-fg);
      color: var(--ui-bg);
    }

    .scroll {
      flex: 1;
      overflow-y: auto;
      padding: 10px 12px 22px;
      min-height: 0;
    }

    /* Split layout for wide panes */
    .split-layout {
      flex: 1;
      display: flex;
      min-height: 0;
      overflow: hidden;
    }
    .split-master {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    .split-detail {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      background: var(--ui-bg);
    }

    @media (min-width: 760px) {
      .split-layout.has-split .split-master {
        flex: 0 0 310px;
        border-right: 1px solid var(--ui-border);
      }
      .split-layout.has-split .split-detail {
        display: flex !important;
      }
      .split-layout.has-split .mobile-back {
        display: none;
      }
    }

    @media (max-width: 759px) {
      .split-layout.detail-open .split-master { display: none; }
      .split-layout:not(.detail-open) .split-detail { display: none; }
    }

    /* Inputs */
    .input, .select, .textarea {
      width: 100%;
      background: var(--ui-card);
      border: 1px solid var(--ui-border);
      border-radius: var(--radius-sm);
      padding: 6px 9px;
      font-size: 12.5px;
      outline: none;
      transition: border-color 120ms, box-shadow 120ms;
    }
    .input:focus, .select:focus, .textarea:focus {
      border-color: var(--ui-accent);
      box-shadow: 0 0 0 2px var(--ui-ring);
    }
    .input:disabled {
      opacity: 0.65;
      background: var(--ui-surface);
    }
    .textarea {
      resize: vertical;
      min-height: 76px;
      line-height: 1.45;
    }
    .mono { font-family: var(--font-mono); font-size: 11.5px; }

    /* Cards */
    .card-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .card {
      background: var(--ui-card);
      border: 1px solid var(--ui-border);
      border-radius: var(--radius-md);
      padding: 10px 11px;
      cursor: pointer;
      transition: border-color 120ms, background 120ms;
    }
    .card:hover {
      border-color: var(--ui-border-strong);
    }
    .card.selected {
      border-color: var(--ui-accent);
      box-shadow: 0 0 0 1px var(--ui-accent);
    }

    .card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
    }

    .card-title {
      font-weight: 600;
      font-size: 12.5px;
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .card-desc {
      font-size: 11.5px;
      color: var(--ui-muted-fg);
      margin-bottom: 7px;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .card-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 5px;
      font-size: 11px;
      color: var(--ui-muted-fg);
    }

    /* Badges */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1.5px 7px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.01em;
      white-space: nowrap;
    }
    .badge-running { background: var(--tone-running-bg); color: var(--tone-running); }
    .badge-busy { background: var(--tone-busy-bg); color: var(--tone-busy); }
    .badge-stalled { background: var(--tone-stalled-bg); color: var(--tone-stalled); }
    .badge-completed { background: var(--tone-success-bg); color: var(--tone-success); }
    .badge-failed { background: var(--tone-danger-bg); color: var(--tone-danger); }
    .badge-cancelled { background: var(--tone-neutral-bg); color: var(--tone-neutral); }

    .tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1.5px 6px;
      border-radius: 5px;
      font-size: 10.5px;
      background: var(--ui-surface);
      color: var(--ui-muted-fg);
      border: 1px solid var(--ui-border);
      white-space: nowrap;
    }
    .tag-accent {
      background: var(--ui-accent-soft);
      color: var(--ui-accent);
      border-color: transparent;
    }
    .tag-warn {
      background: var(--tone-stalled-bg);
      color: var(--tone-stalled);
      border-color: transparent;
    }

    .cat-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .cat-explore { background: var(--cat-explore); }
    .cat-implement { background: var(--cat-implement); }
    .cat-review { background: var(--cat-review); }
    .cat-accept { background: var(--cat-accept); }
    .cat-custom { background: var(--cat-custom); }

    /* Quick Run Drawer */
    .drawer {
      padding: 10px 12px;
      background: var(--ui-card);
      border-bottom: 1px solid var(--ui-border);
      display: flex;
      flex-direction: column;
      gap: 8px;
      flex-shrink: 0;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }

    .grid-4 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    @media (min-width: 560px) {
      .grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }

    /* Form sections */
    .detail-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 12px;
      border-bottom: 1px solid var(--ui-border);
      background: var(--ui-card);
      flex-shrink: 0;
    }

    .detail-title-group {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .section {
      background: var(--ui-card);
      border: 1px solid var(--ui-border);
      border-radius: var(--radius-md);
      padding: 11px 12px;
      margin-bottom: 10px;
    }

    .section-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--ui-muted-fg);
      margin: 0 0 9px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-bottom: 9px;
    }
    .field:last-child { margin-bottom: 0; }

    .field-label {
      font-size: 11.5px;
      font-weight: 500;
      color: var(--ui-fg);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .field-hint {
      font-size: 11px;
      color: var(--ui-muted-fg);
      font-weight: 400;
    }

    .input-row {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .input-row .input { flex: 1; min-width: 0; }

    /* Settings rows */
    .setting-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 0;
      border-bottom: 1px solid var(--ui-border);
    }
    .setting-row:first-of-type { padding-top: 2px; }
    .setting-row:last-child { border-bottom: 0; padding-bottom: 0; }
    .setting-info { min-width: 0; flex: 1; }
    .setting-name { font-size: 12.5px; font-weight: 500; }
    .setting-desc { font-size: 11px; color: var(--ui-muted-fg); }

    .path-box {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: var(--ui-surface);
      border: 1px solid var(--ui-border);
      border-radius: var(--radius-sm);
      padding: 6px 8px;
      margin-bottom: 7px;
    }
    .path-box:last-child { margin-bottom: 0; }
    .path-text {
      font-family: var(--font-mono);
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    /* Segmented selector inside form */
    .seg-group {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      background: var(--ui-surface);
      padding: 3px;
      border-radius: 7px;
      border: 1px solid var(--ui-border);
    }
    .seg-opt {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--ui-muted-fg);
      padding: 4px 8px;
      border-radius: 5px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      flex: 1;
      text-align: center;
      min-width: 52px;
      transition: background 120ms, color 120ms;
    }
    .seg-opt:hover { color: var(--ui-fg); }
    .seg-opt[aria-checked="true"] {
      background: var(--ui-card);
      color: var(--ui-fg);
      box-shadow: 0 1px 2px rgba(0,0,0,0.08);
      font-weight: 600;
    }

    /* Toggle rows */
    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 0;
      border-bottom: 1px solid var(--ui-border);
    }
    .toggle-row:last-child { border-bottom: 0; padding-bottom: 0; }
    .toggle-row:first-of-type { padding-top: 2px; }
    .toggle-info { min-width: 0; }
    .toggle-name { font-size: 12px; font-weight: 500; }
    .toggle-desc { font-size: 11px; color: var(--ui-muted-fg); }

    .switch {
      position: relative;
      display: inline-block;
      width: 34px;
      height: 19px;
      flex-shrink: 0;
    }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute;
      inset: 0;
      background: var(--ui-border-strong);
      border-radius: 999px;
      cursor: pointer;
      transition: background 150ms;
    }
    .slider::before {
      content: "";
      position: absolute;
      width: 15px;
      height: 15px;
      left: 2px;
      top: 2px;
      border-radius: 50%;
      background: #ffffff;
      transition: transform 150ms;
      box-shadow: 0 1px 2px rgba(0,0,0,0.2);
    }
    .switch input:checked + .slider { background: var(--ui-accent); }
    .switch input:checked + .slider::before { transform: translateX(15px); }

    /* Tool Chips */
    .chip-box {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      padding: 6px;
      border: 1px solid var(--ui-border);
      border-radius: var(--radius-sm);
      background: var(--ui-surface);
      min-height: 36px;
      align-items: center;
    }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 5px;
      font-family: var(--font-mono);
      font-size: 11px;
      background: var(--ui-card);
      border: 1px solid var(--ui-border);
    }
    .chip.locked {
      opacity: 0.78;
      border-style: dashed;
      color: var(--ui-muted-fg);
    }
    .chip-x {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--ui-muted-fg);
      cursor: pointer;
      padding: 0 1px;
      font-size: 13px;
      line-height: 1;
    }
    .chip-x:hover { color: var(--tone-danger); }

    /* Timeline & Console */
    .timeline {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .tl-item {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      font-size: 11.5px;
      padding: 5px 7px;
      border-radius: 6px;
      background: var(--ui-surface);
      transition: background 180ms ease;
    }
    .tl-item.tl-new {
      animation: tlSlideIn 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    @keyframes tlSlideIn {
      from {
        opacity: 0;
        transform: translateY(-6px);
        background: var(--ui-accent-soft);
      }
      to {
        opacity: 1;
        transform: translateY(0);
        background: var(--ui-surface);
      }
    }
    .tl-item.error {
      background: var(--tone-danger-bg);
      color: var(--tone-danger);
    }
    .tl-item.error.tl-new {
      animation: tlSlideInErr 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .tl-item.assistant {
      background: var(--ui-surface);
      border-left: 2.5px solid var(--ui-accent);
      padding: 6px 8px;
    }
    .tl-item.assistant.streaming {
      border-left-style: dashed;
      background: var(--ui-accent-soft);
    }
    .tl-msg {
      margin-top: 3px;
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.5;
      font-size: 11.5px;
      color: var(--ui-fg);
      max-height: 220px;
      overflow-y: auto;
    }
    .prompt-box {
      max-height: 110px;
      font-size: 11px;
    }
    .prompt-box.expanded {
      max-height: 420px;
    }
    @keyframes tlSlideInErr {
      from { opacity: 0; transform: translateY(-6px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .tl-time {
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--ui-muted-fg);
      flex-shrink: 0;
    }
    .tl-body {
      flex: 1;
      min-width: 0;
      word-break: break-word;
    }

    .console {
      background: var(--console-bg);
      color: var(--console-fg);
      border: 1px solid var(--ui-border);
      border-radius: var(--radius-sm);
      padding: 9px 10px;
      font-family: var(--font-mono);
      font-size: 11.5px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 300px;
      overflow-y: auto;
      margin: 0;
    }

    .kv-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px 10px;
      font-size: 11.5px;
    }
    .kv-label { color: var(--ui-muted-fg); font-size: 10.5px; }
    .kv-val {
      font-family: var(--font-mono);
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Empty state */
    .empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 36px 20px;
      color: var(--ui-muted-fg);
      gap: 8px;
    }
    .empty-title { font-size: 13.5px; font-weight: 600; color: var(--ui-fg); }
    .empty-sub { font-size: 12px; max-width: 310px; }

    /* Modal */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.5);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 40;
    }
    .modal {
      width: 100%;
      max-width: 480px;
      background: var(--ui-card);
      border: 1px solid var(--ui-border-strong);
      border-radius: var(--radius-lg);
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.28);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      max-height: 85vh;
    }
    .modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 11px 14px;
      border-bottom: 1px solid var(--ui-border);
      font-weight: 600;
    }
    .modal-body {
      padding: 12px 14px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .modal-foot {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      padding: 10px 14px;
      border-top: 1px solid var(--ui-border);
    }

    /* Toast */
    .toast-wrap {
      position: fixed;
      bottom: 12px;
      right: 12px;
      left: 12px;
      display: flex;
      justify-content: center;
      pointer-events: none;
      z-index: 60;
    }
    .toast {
      background: var(--ui-primary);
      color: var(--ui-primary-fg);
      padding: 7px 13px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
      max-width: 90%;
      text-align: center;
    }
    .toast.error {
      background: var(--tone-danger);
      color: #ffffff;
    }

    .footer-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 12px;
      border-top: 1px solid var(--ui-border);
      background: var(--ui-card);
      flex-shrink: 0;
    }
  </style>
</head>
<body data-version="${safeVersion}">
  <div class="app">
    <header class="header">
      <div class="brand">
        <span class="brand-icon" aria-hidden="true">&pi;</span>
        <div class="brand-meta">
          <div class="brand-title">Pi Bridge</div>
          <div class="brand-sub" id="piHealthLine">
            <span class="status-dot" id="piDot"></span>
            <span id="piStatusText">Connecting...</span>
          </div>
        </div>
      </div>

      <div class="header-right">
        <div class="tabs" role="tablist" aria-label="Pi Bridge Views">
          <button class="tab-btn" role="tab" id="tabRuns" aria-selected="true" data-tab="runs">
            <span id="tabRunsLabel">Runs</span> <span class="tab-count" id="runsBadge">0</span>
          </button>
          <button class="tab-btn" role="tab" id="tabRoles" aria-selected="false" data-tab="roles">
            <span id="tabRolesLabel">Roles</span> <span class="tab-count" id="rolesBadge">0</span>
          </button>
          <button class="tab-btn" role="tab" id="tabSettings" aria-selected="false" data-tab="settings">
            <span id="tabSettingsLabel">Settings</span>
          </button>
        </div>
        <button class="btn btn-icon" id="refreshBtn" title="Refresh" aria-label="Refresh">↻</button>
      </div>
    </header>

    <main class="main">
      <!-- ==================== LIVE RUNS PANE ==================== -->
      <section class="pane" id="paneRuns">
        <div class="toolbar">
          <div class="pill-row" role="group" aria-label="Filter runs">
            <button class="pill" data-run-filter="all" aria-pressed="true">All</button>
            <button class="pill" data-run-filter="active" aria-pressed="false">Active</button>
            <button class="pill" data-run-filter="completed" aria-pressed="false">Done</button>
            <button class="pill" data-run-filter="failed" aria-pressed="false">Failed</button>
          </div>
          <div class="pill-row">
            <button class="btn btn-sm" id="toggleQuickRunBtn">+ Quick Run</button>
            <button class="btn btn-sm btn-ghost" id="clearHistoryBtn">Clear</button>
          </div>
        </div>

        <form class="drawer" id="quickRunDrawer" hidden>
          <div class="grid-2">
            <div class="field" style="margin:0">
              <label class="field-label" for="qrRole" id="qrRoleLabel">Role</label>
              <select class="select" id="qrRole"></select>
            </div>
            <div class="field" style="margin:0">
              <label class="field-label" for="qrCwd" id="qrCwdLabel">Working Directory</label>
              <input class="input mono" id="qrCwd" placeholder="/path/to/repo" required />
            </div>
          </div>
          <div class="field" id="qrDeviceField" style="margin:0" hidden>
            <label class="field-label" for="qrDevice" id="qrDeviceLabel">Device Serial <span class="field-hint">Required by role</span></label>
            <input class="input mono" id="qrDevice" placeholder="e.g. emulator-5554 or UDID" />
          </div>
          <div class="field" style="margin:0">
            <label class="field-label" for="qrPrompt" id="qrPromptLabel">Prompt</label>
            <textarea class="textarea" id="qrPrompt" rows="2" placeholder="Describe the scoped task for this Pi role..." required></textarea>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:6px">
            <button type="button" class="btn btn-sm btn-ghost" id="cancelQuickRunBtn">Cancel</button>
            <button type="submit" class="btn btn-sm btn-primary" id="launchQuickRunBtn">Launch Async</button>
          </div>
        </form>

        <div class="split-layout has-split" id="runsSplit">
          <div class="split-master">
            <div class="scroll" id="runsListWrap"></div>
          </div>
          <div class="split-detail" id="runDetailWrap"></div>
        </div>
      </section>

      <!-- ==================== ROLES STUDIO PANE ==================== -->
      <section class="pane" id="paneRoles" hidden>
        <div class="toolbar">
          <div class="input-row" style="flex:1;min-width:150px">
            <input class="input" id="roleSearch" placeholder="Search roles or models..." style="padding:4px 8px;font-size:12px" />
          </div>
          <div class="pill-row">
            <button class="btn btn-sm btn-primary" id="newRoleBtn">+ New Role</button>
            <button class="btn btn-sm" id="importExportBtn">JSON</button>
            <button class="btn btn-sm btn-ghost" id="resetAllRolesBtn">Reset</button>
          </div>
        </div>
        <div class="toolbar" style="padding-top:5px;padding-bottom:5px">
          <div class="pill-row" role="group" aria-label="Filter role category">
            <button class="pill" data-cat-filter="all" aria-pressed="true">All</button>
            <button class="pill" data-cat-filter="explore" aria-pressed="false">Explore</button>
            <button class="pill" data-cat-filter="implement" aria-pressed="false">Implement</button>
            <button class="pill" data-cat-filter="review" aria-pressed="false">Review</button>
            <button class="pill" data-cat-filter="accept" aria-pressed="false">Accept</button>
            <button class="pill" data-cat-filter="custom" aria-pressed="false">Custom</button>
          </div>
        </div>

        <div class="split-layout has-split" id="rolesSplit">
          <div class="split-master">
            <div class="scroll" id="rolesListWrap"></div>
          </div>
          <div class="split-detail" id="roleEditorWrap"></div>
        </div>
      </section>

      <!-- ==================== SETTINGS PANE ==================== -->
      <section class="pane" id="paneSettings" hidden>
        <div class="scroll" id="settingsWrap"></div>
      </section>
    </main>
  </div>

  <!-- Model datalist populated from pi --list-models -->
  <datalist id="piModelOptions"></datalist>

  <!-- JSON Import / Export Modal -->
  <div class="modal-backdrop" id="jsonModal" hidden>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="jsonModalTitle">
      <div class="modal-head">
        <span id="jsonModalTitle">Import / Export Roles JSON</span>
        <button class="btn btn-sm btn-ghost" id="closeJsonModalBtn" aria-label="Close">✕</button>
      </div>
      <div class="modal-body">
        <div class="field-hint" id="jsonModalDesc">Export current roles or paste a JSON array / object of role profiles to merge or replace custom overrides.</div>
        <textarea class="textarea mono" id="jsonModalArea" rows="11" spellcheck="false"></textarea>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div class="pill-row">
            <button type="button" class="btn btn-sm" id="copyJsonBtn">Copy JSON</button>
            <button type="button" class="btn btn-sm" id="downloadJsonBtn">Download</button>
          </div>
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--ui-muted-fg)">
            <input type="checkbox" id="replaceModeChk" /> <span id="replaceModeLabel">Replace existing overrides</span>
          </label>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-sm btn-ghost" id="cancelJsonModalBtn">Close</button>
        <button type="button" class="btn btn-sm btn-primary" id="applyImportJsonBtn">Import JSON</button>
      </div>
    </div>
  </div>

  <div class="toast-wrap" id="toastWrap" hidden>
    <div class="toast" id="toastBox"></div>
  </div>

  <script>
  (() => {
    const I18N = {
      en: {
        tabRuns: 'Runs',
        tabRoles: 'Roles',
        tabSettings: 'Settings',
        refresh: 'Refresh',
        refreshed: 'Refreshed',
        connecting: 'Connecting...',
        bridgeOffline: 'Bridge offline',
        piNotFound: 'pi CLI not found',
        piReady: 'pi ready',
        activeShort: 'active',
        filterAll: 'All',
        filterActive: 'Active',
        filterDone: 'Done',
        filterFailed: 'Failed',
        quickRunBtn: '+ Quick Run',
        quickRunShort: 'Quick Run',
        clearBtn: 'Clear',
        roleLabel: 'Role',
        cwdLabel: 'Working Directory',
        deviceLabel: 'Device Serial',
        deviceReqHint: 'Required by role',
        promptLabel: 'Prompt',
        promptPh: 'Describe the scoped task for this Pi role...',
        cancel: 'Cancel',
        launchAsync: 'Launch Async',
        noRunsTitle: 'No Pi runs yet',
        noRunsSub: 'Runs dispatched by Antigravity via pi_run or Quick Run appear here with live tool timelines and liveness tracking.',
        configureRoles: 'Configure Roles',
        selectRunTitle: 'Select a run',
        selectRunSub: 'Inspect live tool steps, subprocess liveness, changed files, and output.',
        back: '← Back',
        rolesBack: '← Roles',
        resumeBtn: 'Resume',
        resumingBadge: 'Resuming run',
        sendToChat: 'Send to Chat',
        overview: 'Overview',
        runId: 'Run ID',
        model: 'Model',
        turnsTools: 'Turns / Tools',
        session: 'Session',
        ephemeral: 'ephemeral',
        workspace: 'Workspace',
        deviceLock: 'Device Lock',
        error: 'Error',
        changedFiles: 'Changed Files',
        screenshots: 'Screenshots',
        taskPrompt: 'Task Prompt',
        expand: 'Expand',
        collapse: 'Collapse',
        activityTimeline: 'Activity Timeline',
        toolTimeline: 'Tool Timeline',
        piOutputTag: 'Pi',
        streamingTag: 'Streaming',
        mcpAccess: 'MCP Access',
        mcpDisabled: 'Disabled (--no-mcp)',
        mcpAllReadOnly: 'Read-only MCP (node_repl blocked)',
        mcpScopedReadOnly: 'Read-only MCP (prompt scope: ',
        mcpScoped: 'Enabled (prompt scope: ',
        mcpAll: 'Enabled',
        eventsCount: 'events',
        waitingEvents: 'Waiting for tool events...',
        outputPreview: 'Output Preview',
        copyPath: 'Copy Path',
        streamingEvents: 'Streaming events...',
        emptyOutput: '(empty output)',
        piDefault: 'pi default',
        fallbackTag: '(fallback)',
        turnsWord: 'turns',
        toolsWord: 'tools',
        toneRunning: 'Running',
        toneBusy: 'Subprocess Active',
        toneSettling: 'Settling',
        toneStalled: 'Stalled',
        toneCompleted: 'Completed',
        toneFailed: 'Failed',
        toneCancelled: 'Cancelled',
        searchRolesPh: 'Search roles or models...',
        newRoleBtn: '+ New Role',
        jsonBtn: 'JSON',
        resetBtn: 'Reset',
        confirmReset: 'Confirm Reset?',
        catAll: 'All',
        catExplore: 'Explore',
        catImplement: 'Implement',
        catReview: 'Review',
        catAccept: 'Accept',
        catCustom: 'Custom',
        noMatchingRoles: 'No matching roles',
        noMatchingRolesSub: 'Adjust filters or create a new custom role.',
        tagCustom: 'Custom',
        tagModified: 'Modified',
        tagBuiltin: 'Built-in',
        tagReadOnly: 'Read-only',
        tagMcp: 'MCP',
        tagLeaf: 'Leaf',
        tagOrchestrator: 'Orchestrator',
        rolesStudioTitle: 'Roles Studio',
        rolesStudioSub: 'Select a role to customize its model, thinking level, tool guardrails, watchdog timeouts, and system prompt. Changes apply live to MCP and CLI.',
        createCustomRole: '+ Create Custom Role',
        newRoleTitle: 'New Role',
        duplicate: 'Duplicate',
        save: 'Save',
        saveChanges: 'Save Changes',
        resetDefault: 'Reset Default',
        deleteRole: 'Delete Role',
        confirmDelete: 'Click again to delete',
        secIdentity: 'Identity',
        roleIdLabel: 'Role ID',
        displayLabel: 'Display Label',
        categoryLabel: 'Category',
        descLabel: 'Description',
        descPh: 'When should Antigravity pick this role?',
        secModel: 'Model & Reasoning',
        loading: 'Loading...',
        modelsBtn: 'Models',
        primaryModel: 'Primary Model',
        leaveBlankHint: 'Leave blank for Pi default',
        thinkingLevel: 'Thinking Level',
        fallbackModel: 'Fallback Model',
        fallbackHint: 'Single retry on provider/quota error',
        secGuardrails: 'Guardrails & Session',
        sessionMode: 'Session Mode',
        sessEphemeral: 'Ephemeral (--no-session)',
        sessPersistent: 'Persistent (Reworkable)',
        togCodexFast: 'Codex Fast mode',
        codexFastChoices: { inherit: 'Use Pi settings', on: 'On', off: 'Off' },
        togCodexFastDesc: 'Requires pi-fast-mode and a supported openai/ or openai-codex/ subscription model. Fast may use more quota.',
        togReadOnly: 'Read-Only Workspace',
        togReadOnlyDesc: 'Excludes edit, write, bash, codemode (and all MCP unless Allow External MCP is enabled)',
        togAllowMcp: 'Allow External MCP',
        togAllowMcpDesc: 'On read-only roles, keeps edit/write/bash/codemode/node_repl blocked while permitting read-only MCP tools',
        allowedMcpServersLabel: 'MCP Server Scope (Prompt Hint)',
        allowedMcpServersHint: 'Optional comma-separated hint to guide Pi; hard guardrail blocks edit/write/bash/codemode/node_repl',
        allowedMcpServersPh: 'e.g. firebase, app-store-connect',
        togAllowSub: 'Allow Pi Subagents',
        togAllowSubDesc: 'Disable on leaf workers to prevent orphan hangs & re-delegation',
        togDeviceLock: 'Require Device Serial Lock',
        togDeviceLockDesc: 'Prevents two Pi runs from contending on the same emulator/device',
        excludedTools: 'Excluded Tools',
        effective: 'Effective',
        none: 'none',
        addToolPh: 'Add tool name (e.g. edit, write, bash)',
        addBtn: 'Add',
        secWatchdog: 'Watchdog & Timeouts (seconds)',
        syncWait: 'Sync Wait',
        idleStall: 'Idle Stall',
        softAlert: 'Soft Alert',
        hardKill: 'Hard Kill',
        hintSync: '≤ 140s',
        hintIdle: 'CPU+event',
        hintSoft: 'Advisory',
        hintHard: 'Kill PGID',
        secPrompts: 'System Prompt & Output Contract',
        sysPromptLabel: 'Appended System Prompt',
        contractLabel: 'Contract Hint',
        contractHintSub: 'Appended to task prompt',
        thinkDefault: 'Default',
        thinkOff: 'Off',
        thinkLow: 'Low',
        thinkMed: 'Med',
        thinkHigh: 'High',
        thinkXHigh: 'XHigh',
        thinkMax: 'Max',
        jsonModalTitle: 'Import / Export Roles JSON',
        jsonModalDesc: 'Export current roles or paste a JSON array / object of role profiles to merge or replace custom overrides.',
        copyJson: 'Copy JSON',
        download: 'Download',
        replaceMode: 'Replace existing overrides',
        close: 'Close',
        importJson: 'Import JSON',
        // Settings tab
        setSecLang: 'Language & Interface',
        setLangName: 'Display Language',
        setLangDesc: 'Applies immediately and persists across sessions',
        setSecDisplay: 'Run Detail Display',
        setShowPrompt: 'Show Task Prompt',
        setShowPromptDesc: 'Display the full prompt sent to Pi (collapsible) inside run details',
        setShowAssistant: 'Show Pi Text Output',
        setShowAssistantDesc: 'Show Pi assistant text messages and live streaming output alongside tool calls in the timeline',
        setSecPoll: 'Polling & Refresh',
        setActivePoll: 'Active Run Interval',
        setActivePollDesc: 'Refresh cadence while at least one Pi task is running',
        setIdlePoll: 'Idle Interval',
        setIdlePollDesc: 'Refresh cadence when no task is active (paused while hidden)',
        setSecRuntime: 'Runtime & Paths',
        setPiCli: 'Pi CLI',
        setSidecar: 'Sidecar Bridge',
        setModelCatalog: 'Local Model Catalog',
        setRefreshModels: 'Refresh Models',
        setStateDir: 'Shared State Directory',
        setProfilesPath: 'Role Profiles File (profiles.json)',
        copy: 'Copy',
        setSecMaint: 'Data & Maintenance',
        setPruneEvents: 'Prune Old Event Logs',
        setPruneEventsDesc: 'Delete finished events.jsonl logs to reclaim disk while keeping reports and history',
        pruneBtn: 'Prune Events',
        toastPrunedEvents: 'Pruned event logs',
        setClearHistory: 'Clear Finished Runs',
        setClearHistoryDesc: 'Remove completed, failed, and cancelled runs from history',
        setImportExport: 'Import / Export Roles',
        setImportExportDesc: 'Backup or share your role configuration as JSON',
        setResetRoles: 'Reset Built-in Role Overrides',
        setResetRolesDesc: 'Restore default guardrails/models for built-in roles (keeps custom roles)',
        setSecAgentGuide: 'Let Antigravity Configure Roles For You',
        setAgentGuideDesc: 'Copy or send this prompt to Antigravity so it discovers your local Pi models and configures all built-in roles automatically.',
        setCopyPrompt: 'Copy Prompt',
        setSendPrompt: 'Send to Chat',
        agentSetupPrompt: 'Please inspect my local Pi models using pi_roles(operation: "models") (filter by provider if needed) and configure my agy-pi-bridge roles via pi_roles(operation: "upsert") so explore, implement, review, and accept_mobile roles each use my best available models and thinking levels.',
        // Toasts
        toastCancelReq: 'Cancellation requested',
        toastCopied: 'Copied',
        toastChatUnavailable: 'Chat bridge unavailable',
        toastSentChat: 'Sent to chat',
        toastSavedRole: 'Saved role (live for MCP)',
        toastResetRole: 'Reset to built-in default',
        toastDeletedRole: 'Deleted role',
        toastLoadedModels: 'Loaded Pi models',
        toastStarted: 'Started',
        toastCleared: 'Cleared finished runs',
        toastResetAll: 'Built-in roles reset to defaults',
        toastImported: 'Imported roles',
        toastSettingsSaved: 'Settings saved',
      },
      'zh-CN': {
        tabRuns: '运行',
        tabRoles: '角色',
        tabSettings: '设置',
        refresh: '刷新',
        refreshed: '已刷新',
        connecting: '连接中...',
        bridgeOffline: '桥接服务离线',
        piNotFound: '未检测到 pi CLI',
        piReady: 'pi 就绪',
        activeShort: '运行中',
        filterAll: '全部',
        filterActive: '运行中',
        filterDone: '已完成',
        filterFailed: '失败',
        quickRunBtn: '+ 快速试跑',
        quickRunShort: '快速试跑',
        clearBtn: '清理',
        roleLabel: '角色',
        cwdLabel: '工作目录',
        deviceLabel: '设备序列号',
        deviceReqHint: '该角色必填',
        promptLabel: '任务指令 (Prompt)',
        promptPh: '输入要派发给该 Pi 角色的具体任务...',
        cancel: '取消',
        launchAsync: '异步启动',
        noRunsTitle: '暂无 Pi 运行记录',
        noRunsSub: '由 Antigravity 通过 pi_run 派发或在此快速试跑的任务会实时显示，包含工具时间线与活性状态。',
        configureRoles: '配置角色',
        selectRunTitle: '选择一条运行记录',
        selectRunSub: '查看实时工具调用步骤、子进程活性、增量文件变更与输出结果。',
        back: '← 返回',
        rolesBack: '← 角色列表',
        resumeBtn: '继续续跑',
        resumingBadge: '续跑任务',
        sendToChat: '发回聊天',
        overview: '概览',
        runId: '运行 ID',
        model: '模型',
        turnsTools: '轮次 / 工具',
        session: '会话',
        ephemeral: '单次无历史',
        workspace: '工作区',
        deviceLock: '设备互斥锁',
        error: '错误',
        changedFiles: '增量变更文件',
        screenshots: '截图产物',
        taskPrompt: '任务提示词',
        expand: '展开',
        collapse: '收起',
        activityTimeline: '执行时间线',
        toolTimeline: '工具时间线',
        piOutputTag: 'Pi 输出',
        streamingTag: '实时输出',
        mcpAccess: 'MCP 权限',
        mcpDisabled: '已禁用 (--no-mcp)',
        mcpAllReadOnly: '只读 MCP（硬拦截 node_repl）',
        mcpScopedReadOnly: '只读 MCP（提示范围：',
        mcpScoped: '已开启（提示范围：',
        mcpAll: '已开启',
        eventsCount: '条事件',
        waitingEvents: '等待工具事件...',
        outputPreview: '输出预览',
        copyPath: '复制路径',
        streamingEvents: '正在接收流式事件...',
        emptyOutput: '（空输出）',
        piDefault: 'Pi 默认模型',
        fallbackTag: '（已回退）',
        turnsWord: '轮',
        toolsWord: '次工具',
        toneRunning: '运行中',
        toneBusy: '子进程忙碌',
        toneSettling: '收尾退出',
        toneStalled: '疑似卡死',
        toneCompleted: '已完成',
        toneFailed: '已失败',
        toneCancelled: '已取消',
        searchRolesPh: '搜索角色名或模型...',
        newRoleBtn: '+ 新建角色',
        jsonBtn: 'JSON',
        resetBtn: '重置',
        confirmReset: '确认重置？',
        catAll: '全部',
        catExplore: '探索',
        catImplement: '实现',
        catReview: '审查',
        catAccept: '验收',
        catCustom: '自定义',
        noMatchingRoles: '没有匹配的角色',
        noMatchingRolesSub: '请调整筛选条件，或新建一个自定义角色。',
        tagCustom: '自定义',
        tagModified: '已覆写',
        tagBuiltin: '内置',
        tagReadOnly: '只读',
        tagMcp: 'MCP',
        tagLeaf: '单层执行',
        tagOrchestrator: '编排器',
        rolesStudioTitle: '角色编辑器',
        rolesStudioSub: '选择任意角色即可可视化调整模型、思考强度、工具护栏、看门狗超时与系统提示词，保存后对 MCP 与 CLI 实时生效。',
        createCustomRole: '+ 创建自定义角色',
        newRoleTitle: '新建角色',
        duplicate: '复制',
        save: '保存',
        saveChanges: '保存修改',
        resetDefault: '恢复默认',
        deleteRole: '删除角色',
        confirmDelete: '再次点击确认删除',
        secIdentity: '基础信息',
        roleIdLabel: '角色 ID',
        displayLabel: '显示名称',
        categoryLabel: '分类',
        descLabel: '用途说明',
        descPh: '描述 Antigravity 何时应选用该角色',
        secModel: '模型与推理',
        loading: '加载中...',
        modelsBtn: '模型列表',
        primaryModel: '主模型',
        leaveBlankHint: '留空则跟随 Pi 默认模型',
        thinkingLevel: '思考强度 (Thinking)',
        fallbackModel: '回退模型 (Fallback)',
        fallbackHint: '首轮遇到限流/不可用时自动重试一次',
        secGuardrails: '护栏与会话',
        sessionMode: '会话模式',
        sessEphemeral: '单次无历史 (--no-session)',
        sessPersistent: '持久化可续跑 (Persistent)',
        togCodexFast: 'Codex 快速模式',
        codexFastChoices: { inherit: '沿用 Pi 设置', on: '开启', off: '关闭' },
        togCodexFastDesc: '需要 pi-fast-mode 扩展和支持的 openai/ 或 openai-codex/ 订阅模型。开启后可能消耗更多额度。',
        togReadOnly: '工作区只读',
        togReadOnlyDesc: '自动排除 edit、write、bash、codemode（未开启外部 MCP 时同时排除 mcp/mcp__* 并传 --no-mcp）',
        togAllowMcp: '允许外部 MCP',
        togAllowMcpDesc: '在只读角色上仍强制封死 edit/write/bash/codemode/node_repl，按需放行只读外部 MCP',
        allowedMcpServersLabel: 'MCP 范围提示（提示词约束）',
        allowedMcpServersHint: '可选，逗号分隔，通过系统提示词引导 Pi（硬护栏仅封死 edit/write/bash/codemode/node_repl）',
        allowedMcpServersPh: '如 firebase, app-store-connect',
        togAllowSub: '允许 Pi 内部子代理',
        togAllowSubDesc: '叶子执行角色建议关闭，防止孤儿挂起与二次委派',
        togDeviceLock: '强制设备序列号互斥锁',
        togDeviceLockDesc: '防止多个 Pi 任务同时操作同一台模拟器/设备',
        excludedTools: '排除工具列表',
        effective: '最终生效',
        none: '无',
        addToolPh: '输入工具名（如 edit, write, bash）',
        addBtn: '添加',
        secWatchdog: '看门狗与超时（秒）',
        syncWait: '同步等待',
        idleStall: '静默告警',
        softAlert: '软提醒',
        hardKill: '硬超时强杀',
        hintSync: '≤ 140 秒',
        hintIdle: 'CPU+事件',
        hintSoft: '仅提示',
        hintHard: '杀进程组',
        secPrompts: '系统提示词与输出契约',
        sysPromptLabel: '追加系统提示词',
        contractLabel: '输出契约提示',
        contractHintSub: '自动追加到任务 Prompt 末尾',
        thinkDefault: '默认',
        thinkOff: '关闭',
        thinkLow: '低',
        thinkMed: '中',
        thinkHigh: '高',
        thinkXHigh: '极高',
        thinkMax: '最高',
        jsonModalTitle: '导入 / 导出角色 JSON',
        jsonModalDesc: '可复制/下载当前全部角色，或粘贴 JSON 数组/对象以合并或替换本地覆写配置。',
        copyJson: '复制 JSON',
        download: '下载文件',
        replaceMode: '替换现有全部本地覆写',
        close: '关闭',
        importJson: '导入 JSON',
        // Settings tab
        setSecLang: '语言与界面',
        setLangName: '界面语言',
        setLangDesc: '默认英文，可随时切换简体中文并跨会话持久保存',
        setSecDisplay: '运行详情显示',
        setShowPrompt: '显示任务提示词',
        setShowPromptDesc: '在运行详情中展示交给 Pi 的完整提示词（支持折叠与一键复制）',
        setShowAssistant: '显示 Pi 普通输出',
        setShowAssistantDesc: '在时间线中同步显示 Pi 的每轮普通文本发言与实时流式输出（关闭后仅显示工具调用）',
        setSecPoll: '刷新与轮询偏好',
        setActivePoll: '运行中刷新间隔',
        setActivePollDesc: '存在活跃 Pi 任务时的自动刷新频率',
        setIdlePoll: '空闲刷新间隔',
        setIdlePollDesc: '无活跃任务时的刷新频率（面板隐藏时自动暂停）',
        setSecRuntime: '运行环境与路径',
        setPiCli: 'Pi CLI',
        setSidecar: 'Sidecar 桥接服务',
        setModelCatalog: '本地模型缓存',
        setRefreshModels: '刷新模型列表',
        setStateDir: '共享状态目录',
        setProfilesPath: '角色配置文件 (profiles.json)',
        copy: '复制',
        setSecMaint: '数据与维护',
        setPruneEvents: '瘦身旧事件日志',
        setPruneEventsDesc: '仅删除已结束任务的 events.jsonl 以释放磁盘，保留所有结果报告与历史记录',
        pruneBtn: '瘦身日志',
        toastPrunedEvents: '已瘦身事件日志',
        setClearHistory: '清理已结束的运行历史',
        setClearHistoryDesc: '移除已完成、失败和已取消的历史记录（不影响活跃任务）',
        setImportExport: '导入 / 导出角色配置',
        setImportExportDesc: '以 JSON 格式备份或分享你的角色预设',
        setResetRoles: '重置全部内置角色覆写',
        setResetRolesDesc: '将内置角色恢复出厂默认配置（保留自定义角色）',
        setSecAgentGuide: '让 Antigravity 自动帮你配置角色',
        setAgentGuideDesc: '复制或直接发送下面这段提示词给 Antigravity，它会自动查询你的本机 Pi 模型并批量配置好各角色预设。',
        setCopyPrompt: '复制提示词',
        setSendPrompt: '发送到聊天',
        agentSetupPrompt: '请使用 pi_roles(operation: "models") 查看我本机可用的 Pi 模型（模型较多时按 provider 过滤），然后结合我的常用模型，通过 pi_roles(operation: "upsert") 帮我自动配置好 agy-pi-bridge 的 explore、implement、review 和 accept_mobile 等内置角色的模型与 thinking 强度。',
        // Toasts
        toastCancelReq: '已发送取消请求',
        toastCopied: '已复制',
        toastChatUnavailable: '聊天通道暂不可用',
        toastSentChat: '已发送到当前聊天',
        toastSavedRole: '角色已保存（MCP 实时生效）',
        toastResetRole: '已恢复内置默认配置',
        toastDeletedRole: '已删除角色',
        toastLoadedModels: '已加载模型列表',
        toastStarted: '已启动任务',
        toastCleared: '已清理历史记录',
        toastResetAll: '已重置全部内置角色',
        toastImported: '已导入角色配置',
        toastSettingsSaved: '设置已保存',
      },
    };

    const CATEGORY_OPTIONS = ['explore', 'implement', 'review', 'accept', 'custom'];

    const state = {
      lang: 'en',
      settings: { language: 'en', activePollMs: 1500, idlePollMs: 5000, showPrompt: true, showAssistantOutput: true },
      tab: 'runs',
      runFilter: 'all',
      roleSearch: '',
      roleCategory: 'all',
      piAvailable: false,
      piVersion: '',
      piBin: 'pi',
      port: 0,
      version: document.body.dataset.version || '0.2.11',
      stateDir: '',
      profilesPath: '',
      storage: null,
      roles: [],
      runs: [],
      models: [],
      modelsLoading: false,
      selectedRunId: null,
      selectedRunDetail: null,
      quickResumeRunId: '',
      lastDetailSig: '',
      seenTimelineByRun: new Map(),
      expandedPrompts: new Set(),
      editingRole: null,
      isNewRole: false,
      dirtyRole: false,
      workspaces: [],
      pollTimer: null,
      inFlight: false,
    };

    try {
      const savedLang = localStorage.getItem('agy-pi-bridge:lang');
      if (savedLang === 'en' || savedLang === 'zh-CN') state.lang = savedLang;
    } catch {}

    const t = () => I18N[state.lang] || I18N.en;
    const $ = id => document.getElementById(id);
    const esc = s => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    function resolveToken() {
      const injected = typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
        : null;
      if (injected && typeof injected.token === 'string' && injected.token) return injected.token;
      const rawSearch = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
        ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
        : (location.search || '');
      const search = rawSearch && !rawSearch.startsWith('?') ? ('?' + rawSearch) : rawSearch;
      return new URLSearchParams(search).get('token') || '';
    }

    async function sidecarFetch(path, opts = {}) {
      if (window.sidecar?.fetch) {
        return window.sidecar.fetch(path, opts);
      }
      const headers = new Headers(opts.headers || {});
      const tok = resolveToken();
      if (tok) headers.set('X-Sidecar-Token', tok);
      if (opts.body !== undefined && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      return fetch(path, { ...opts, headers });
    }

    async function api(path, opts = {}) {
      const res = await sidecarFetch(path, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    let toastTimer;
    function toast(msg, isError = false) {
      const wrap = $('toastWrap'), box = $('toastBox');
      box.textContent = msg;
      box.className = 'toast' + (isError ? ' error' : '');
      wrap.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { wrap.hidden = true; }, 2800);
    }

    function fmtDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '0s';
      const s = Math.floor(ms / 1000);
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60), rem = s % 60;
      if (m < 60) return m + 'm ' + String(rem).padStart(2, '0') + 's';
      return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
    }

    function fmtTime(ts) {
      if (!ts) return '';
      return new Date(ts).toTimeString().slice(0, 8);
    }

    function fmtBytes(bytes) {
      const n = Number(bytes || 0);
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
      return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    function runTone(run) {
      const c = t();
      if (run.status === 'running') {
        if (run.health === 'stalled') return { cls: 'badge-stalled', label: c.toneStalled };
        if (run.settled) return { cls: 'badge-busy', label: c.toneSettling };
        if (run.health === 'busy_child') return { cls: 'badge-busy', label: c.toneBusy };
        return { cls: 'badge-running', label: c.toneRunning };
      }
      if (run.status === 'completed') return { cls: 'badge-completed', label: c.toneCompleted };
      if (run.status === 'cancelled') return { cls: 'badge-cancelled', label: c.toneCancelled };
      return { cls: 'badge-failed', label: c.toneFailed };
    }

    function catLabel(cat) {
      const c = t();
      return ({ explore: c.catExplore, implement: c.catImplement, review: c.catReview, accept: c.catAccept, custom: c.catCustom })[cat] || cat;
    }

    function thinkingOptions() {
      const c = t();
      return [
        { value: '', label: c.thinkDefault },
        { value: 'off', label: c.thinkOff },
        { value: 'low', label: c.thinkLow },
        { value: 'medium', label: c.thinkMed },
        { value: 'high', label: c.thinkHigh },
        { value: 'xhigh', label: c.thinkXHigh },
        { value: 'max', label: c.thinkMax },
      ];
    }

    function activeCount() {
      return state.runs.filter(r => r.status === 'running').length;
    }

    function roleAllowsMcp(role) {
      if (!role) return false;
      if (Array.isArray(role.allowedMcpServers) && role.allowedMcpServers.length > 0 && role.allowMcp !== false) return true;
      return role.allowMcp !== undefined ? Boolean(role.allowMcp) : !role.readOnly;
    }

    function getLockedExcludes(role) {
      const set = new Set();
      const mcpAllowed = roleAllowsMcp(role);
      if (role.readOnly) {
        (mcpAllowed
          ? ['edit', 'write', 'bash', 'codemode', 'mcp__node_repl', 'mcp__node_repl__*']
          : ['edit', 'write', 'bash', 'codemode', 'mcp', 'mcp__*']
        ).forEach(x => set.add(x));
      } else if (!mcpAllowed) {
        ['codemode', 'mcp', 'mcp__*'].forEach(x => set.add(x));
      }
      if (!role.allowSubagents) { set.add('subagent'); set.add('subagent_wait'); }
      return set;
    }

    function computeEffectiveExcludes(role) {
      const set = new Set(Array.isArray(role.excludeTools) ? role.excludeTools : []);
      getLockedExcludes(role).forEach(x => set.add(x));
      return Array.from(set);
    }

    function applyStaticI18n() {
      const c = t();
      document.documentElement.lang = state.lang;
      $('tabRunsLabel').textContent = c.tabRuns;
      $('tabRolesLabel').textContent = c.tabRoles;
      $('tabSettingsLabel').textContent = c.tabSettings;
      $('refreshBtn').title = c.refresh;
      $('refreshBtn').setAttribute('aria-label', c.refresh);

      const rfMap = { all: c.filterAll, active: c.filterActive, completed: c.filterDone, failed: c.filterFailed };
      document.querySelectorAll('[data-run-filter]').forEach(btn => {
        btn.textContent = rfMap[btn.dataset.runFilter] || btn.dataset.runFilter;
      });
      $('toggleQuickRunBtn').textContent = c.quickRunBtn;
      $('clearHistoryBtn').textContent = c.clearBtn;
      $('qrRoleLabel').textContent = c.roleLabel;
      $('qrCwdLabel').textContent = c.cwdLabel;
      $('qrDeviceLabel').innerHTML = esc(c.deviceLabel) + ' <span class="field-hint">' + esc(c.deviceReqHint) + '</span>';
      $('qrPromptLabel').textContent = c.promptLabel;
      $('qrPrompt').placeholder = c.promptPh;
      $('cancelQuickRunBtn').textContent = c.cancel;
      $('launchQuickRunBtn').textContent = c.launchAsync;

      $('roleSearch').placeholder = c.searchRolesPh;
      $('newRoleBtn').textContent = c.newRoleBtn;
      $('importExportBtn').textContent = c.jsonBtn;
      if ($('resetAllRolesBtn').dataset.armed !== '1') $('resetAllRolesBtn').textContent = c.resetBtn;

      const cfMap = { all: c.catAll, explore: c.catExplore, implement: c.catImplement, review: c.catReview, accept: c.catAccept, custom: c.catCustom };
      document.querySelectorAll('[data-cat-filter]').forEach(btn => {
        btn.textContent = cfMap[btn.dataset.catFilter] || btn.dataset.catFilter;
      });

      $('jsonModalTitle').textContent = c.jsonModalTitle;
      $('jsonModalDesc').textContent = c.jsonModalDesc;
      $('copyJsonBtn').textContent = c.copyJson;
      $('downloadJsonBtn').textContent = c.download;
      $('replaceModeLabel').textContent = c.replaceMode;
      $('cancelJsonModalBtn').textContent = c.close;
      $('applyImportJsonBtn').textContent = c.importJson;
    }

    function updateHeader() {
      const c = t();
      const dot = $('piDot'), txt = $('piStatusText');
      const active = activeCount();
      if (active > 0) {
        dot.className = 'status-dot pulse';
        txt.textContent = active + ' ' + c.activeShort + ' · ' + (state.piVersion ? 'pi ' + state.piVersion : c.piReady);
      } else if (state.piAvailable) {
        dot.className = 'status-dot ok';
        txt.textContent = state.piVersion ? 'pi ' + state.piVersion : c.piReady;
      } else if (state.stateDir) {
        dot.className = 'status-dot err';
        txt.textContent = c.piNotFound;
      } else {
        dot.className = 'status-dot';
        txt.textContent = c.connecting;
      }

      const rb = $('runsBadge');
      rb.textContent = active > 0 ? String(active) : String(state.runs.length);
      rb.className = 'tab-count' + (active > 0 ? ' active' : '');
      $('rolesBadge').textContent = String(state.roles.length);
    }

    function switchTab(tab) {
      state.tab = tab;
      $('tabRuns').setAttribute('aria-selected', String(tab === 'runs'));
      $('tabRoles').setAttribute('aria-selected', String(tab === 'roles'));
      $('tabSettings').setAttribute('aria-selected', String(tab === 'settings'));
      $('paneRuns').hidden = tab !== 'runs';
      $('paneRoles').hidden = tab !== 'roles';
      $('paneSettings').hidden = tab !== 'settings';
      if ((tab === 'roles' || tab === 'settings') && !state.models.length && !state.modelsLoading) {
        loadModels(false);
      }
      render();
    }

    /* ==================== RUNS RENDER ==================== */
    function filteredRuns() {
      return state.runs.filter(r => {
        if (state.runFilter === 'active') return r.status === 'running';
        if (state.runFilter === 'completed') return r.status === 'completed';
        if (state.runFilter === 'failed') return r.status === 'failed' || r.status === 'cancelled';
        return true;
      });
    }

    function populateQuickRunRoles() {
      const sel = $('qrRole');
      const prev = sel.value;
      sel.innerHTML = state.roles.map(r =>
        '<option value="' + esc(r.id) + '">' + esc(r.label || r.id) + ' (' + esc(r.id) + ')</option>'
      ).join('');
      if (prev && state.roles.some(r => r.id === prev)) sel.value = prev;
      syncQuickRunDeviceVisibility();
    }

    function syncQuickRunDeviceVisibility() {
      const role = state.roles.find(r => r.id === $('qrRole').value);
      $('qrDeviceField').hidden = !(role && role.requireDeviceSerial);
      $('qrDevice').required = Boolean(role && role.requireDeviceSerial);
    }

    function renderRunsList() {
      const c = t();
      const wrap = $('runsListWrap');
      const prevScrollTop = wrap.scrollTop;
      const list = filteredRuns();
      if (!list.length) {
        wrap.innerHTML =
          '<div class="empty">' +
            '<div class="empty-title">' + esc(c.noRunsTitle) + '</div>' +
            '<div class="empty-sub">' + esc(c.noRunsSub) + '</div>' +
            '<div style="display:flex;gap:6px;margin-top:4px">' +
              '<button class="btn btn-sm btn-primary" id="emptyQuickRunBtn">' + esc(c.quickRunShort) + '</button>' +
              '<button class="btn btn-sm" id="emptyOpenRolesBtn">' + esc(c.configureRoles) + '</button>' +
            '</div>' +
          '</div>';
        $('emptyQuickRunBtn')?.addEventListener('click', () => { $('quickRunDrawer').hidden = false; $('qrPrompt').focus(); });
        $('emptyOpenRolesBtn')?.addEventListener('click', () => switchTab('roles'));
        return;
      }

      wrap.innerHTML = '<div class="card-list">' + list.map(r => {
        const tone = runTone(r);
        const elapsed = r.status === 'running' ? (Date.now() - r.startedAt) : (r.elapsedMs || 0);
        const sel = r.runId === state.selectedRunId ? ' selected' : '';
        const idleNote = r.status === 'running' && r.lastEventAt
          ? 'idle ' + Math.max(0, Math.floor((Date.now() - r.lastEventAt) / 1000)) + 's'
          : '';
        return '<div class="card' + sel + '" data-run-id="' + esc(r.runId) + '">' +
          '<div class="card-top">' +
            '<div class="card-title">' +
              '<span class="badge ' + tone.cls + '">' + esc(tone.label) + '</span>' +
              '<span>' + esc(r.roleLabel || r.roleId || r.role) + '</span>' +
            '</div>' +
            '<span class="mono" style="color:var(--ui-muted-fg)" data-live-elapsed="' + esc(r.runId) + '">' + fmtDuration(elapsed) + '</span>' +
          '</div>' +
          (r.label ? '<div class="card-desc">' + esc(r.label) + '</div>' : '') +
          '<div class="card-meta">' +
            '<span class="tag mono">' + esc(r.fallbackUsed || r.model || c.piDefault) + '</span>' +
            '<span class="tag">T' + (r.turnCount || 0) + ' · ' + (r.toolCount || 0) + ' ' + esc(c.toolsWord) + '</span>' +
            (r.lastTool ? '<span class="tag mono">' + esc(r.lastTool) + '</span>' : '') +
            (r.deviceSerial ? '<span class="tag tag-accent mono">' + esc(r.deviceSerial) + '</span>' : '') +
            (idleNote && r.health === 'stalled' ? '<span class="tag tag-warn">' + esc(idleNote) + '</span>' : '') +
          '</div>' +
        '</div>';
      }).join('') + '</div>';

      wrap.scrollTop = prevScrollTop;
      wrap.querySelectorAll('[data-run-id]').forEach(el => {
        el.addEventListener('click', () => selectRun(el.dataset.runId));
      });
    }

    function timelineEventKey(ev) {
      return (ev.toolCallId || ev.type || '') + '@' + (ev.ts || 0) + '#' + (ev.detail ? String(ev.detail).length : 0);
    }

    function renderRunDetail(force = false) {
      const c = t();
      const wrap = $('runDetailWrap');
      const split = $('runsSplit');
      const run = state.runs.find(r => r.runId === state.selectedRunId);
      if (!run) {
        state.lastDetailSig = '';
        split.classList.remove('detail-open');
        wrap.innerHTML =
          '<div class="empty">' +
            '<div class="empty-title">' + esc(c.selectRunTitle) + '</div>' +
            '<div class="empty-sub">' + esc(c.selectRunSub) + '</div>' +
          '</div>';
        return;
      }
      split.classList.add('detail-open');
      const detail = state.selectedRunDetail && state.selectedRunDetail.runId === run.runId
        ? state.selectedRunDetail
        : null;
      const showPrompt = state.settings.showPrompt !== false;
      const showAssistant = state.settings.showAssistantOutput !== false;
      const promptExpanded = state.expandedPrompts.has(run.runId);
      const rawTimeline = detail?.timeline || [];
      const timeline = showAssistant ? rawTimeline : rawTimeline.filter(ev => ev.type !== 'assistant_message');
      const promptText = detail?.promptText || '';
      const resultText = detail?.resultText || run.summary || '';
      const livePartial = run.status === 'running' ? String(run.partialText || '').trim() : '';
      const showStreamingBubble = showAssistant && Boolean(run.isStreaming) && Boolean(livePartial);
      const changedFiles = run.changedFiles || [];
      const screenshots = run.screenshotPaths || [];
      const lastEv = timeline.length ? timeline[timeline.length - 1] : null;
      const sig = JSON.stringify([
        state.lang, showPrompt, showAssistant, promptExpanded,
        run.runId, run.status, run.health, run.turnCount, run.toolCount,
        run.error || '', run.fallbackUsed || '', run.allowMcp, (run.allowedMcpServers || []).join(','),
        changedFiles.length, screenshots.length, promptText.length,
        timeline.length, lastEv?.ts, lastEv?.durationMs, lastEv?.isError,
        resultText.length, resultText.slice(-48),
        showStreamingBubble ? livePartial.length : 0, showStreamingBubble ? livePartial.slice(-48) : '',
      ]);
      if (!force && sig === state.lastDetailSig) return;
      state.lastDetailSig = sig;

      // Preserve user scroll positions across live refreshes.
      const prevScrollEl = wrap.querySelector('.scroll');
      const prevConsoleEl = wrap.querySelector('#outputConsole');
      const prevPromptEl = wrap.querySelector('#promptConsole');
      const prevScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;
      const prevScrollHeight = prevScrollEl ? prevScrollEl.scrollHeight : 0;
      const prevConsoleTop = prevConsoleEl ? prevConsoleEl.scrollTop : 0;
      const prevPromptTop = prevPromptEl ? prevPromptEl.scrollTop : 0;

      // Track newly arrived timeline items for smooth top-insert animation (newest first).
      const recentTimeline = timeline.slice(-60).reverse();
      let seen = state.seenTimelineByRun.get(run.runId);
      const isFirstView = !seen;
      if (!seen) {
        seen = new Set();
        state.seenTimelineByRun.set(run.runId, seen);
      }
      const newKeys = new Set();
      for (const ev of recentTimeline) {
        const k = timelineEventKey(ev);
        if (!isFirstView && !seen.has(k)) newKeys.add(k);
        seen.add(k);
      }

      const tone = runTone(run);
      const elapsed = run.status === 'running' ? (Date.now() - run.startedAt) : (run.elapsedMs || 0);
      const mcpServers = Array.isArray(run.allowedMcpServers) ? run.allowedMcpServers : [];
      const showMcpRow = mcpServers.length > 0 || run.allowMcp !== undefined;
      const isRoRole = Boolean(state.roles.find(x => x.id === run.role)?.readOnly);
      const mcpLabel = !run.allowMcp
        ? c.mcpDisabled
        : (mcpServers.length
          ? (isRoRole ? c.mcpScopedReadOnly : c.mcpScoped) + mcpServers.join(', ') + (state.lang === 'zh-CN' ? '）' : ')')
          : (isRoRole ? c.mcpAllReadOnly : c.mcpAll));

      wrap.innerHTML =
        '<div class="detail-header">' +
          '<div class="detail-title-group">' +
            '<button class="btn btn-sm btn-ghost mobile-back" id="runBackBtn">' + esc(c.back) + '</button>' +
            '<span class="badge ' + tone.cls + '">' + esc(tone.label) + '</span>' +
            '<strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(run.roleLabel || run.roleId || run.role) + '</strong>' +
          '</div>' +
          '<div class="pill-row">' +
            (run.status === 'running'
              ? '<button class="btn btn-sm btn-danger" id="cancelRunBtn">' + esc(c.cancel) + '</button>'
              : ((run.sessionId ? '<button class="btn btn-sm btn-primary" id="resumeRunBtn">' + esc(c.resumeBtn) + '</button>' : '') +
                 '<button class="btn btn-sm" id="sendChatBtn">' + esc(c.sendToChat) + '</button>')) +
          '</div>' +
        '</div>' +
        '<div class="scroll">' +
          '<div class="section">' +
            '<div class="section-title">' + esc(c.overview) + ' <span class="mono" data-live-elapsed="' + esc(run.runId) + '">' + fmtDuration(elapsed) + '</span></div>' +
            '<div class="kv-grid">' +
              '<div><div class="kv-label">' + esc(c.runId) + '</div><div class="kv-val" title="' + esc(run.runId) + '">' + esc(run.runId) + '</div></div>' +
              '<div><div class="kv-label">' + esc(c.model) + '</div><div class="kv-val" title="' + esc(run.fallbackUsed || run.model || c.piDefault) + '">' + esc(run.fallbackUsed || run.model || c.piDefault) + (run.fallbackUsed ? ' ' + esc(c.fallbackTag) : '') + '</div></div>' +
              '<div><div class="kv-label">' + esc(c.turnsTools) + '</div><div class="kv-val">' + (run.turnCount || 0) + ' ' + esc(c.turnsWord) + ' · ' + (run.toolCount || 0) + ' ' + esc(c.toolsWord) + '</div></div>' +
              '<div><div class="kv-label">' + esc(c.session) + '</div><div class="kv-val">' + esc(run.sessionId || c.ephemeral) + '</div></div>' +
              '<div style="grid-column:1/-1"><div class="kv-label">' + esc(c.workspace) + '</div><div class="kv-val" title="' + esc(run.cwd) + '">' + esc(run.cwd) + '</div></div>' +
              (showMcpRow ? '<div style="grid-column:1/-1"><div class="kv-label">' + esc(c.mcpAccess) + '</div><div class="kv-val" title="' + esc(mcpLabel) + '">' + esc(mcpLabel) + '</div></div>' : '') +
              (run.deviceSerial ? '<div style="grid-column:1/-1"><div class="kv-label">' + esc(c.deviceLock) + '</div><div class="kv-val">' + esc(run.deviceSerial) + '</div></div>' : '') +
              (run.error ? '<div style="grid-column:1/-1"><div class="kv-label" style="color:var(--tone-danger)">' + esc(c.error) + '</div><div class="kv-val" style="color:var(--tone-danger);white-space:normal">' + esc(run.error) + '</div></div>' : '') +
            '</div>' +
          '</div>' +

          (showPrompt && promptText ? (
            '<div class="section">' +
              '<div class="section-title">' + esc(c.taskPrompt) +
                '<div class="pill-row">' +
                  '<button class="btn btn-sm btn-ghost" id="togglePromptBtn">' + esc(promptExpanded ? c.collapse : c.expand) + '</button>' +
                  '<button class="btn btn-sm btn-ghost" id="copyPromptBtn">' + esc(c.copy) + '</button>' +
                '</div>' +
              '</div>' +
              '<pre class="console prompt-box' + (promptExpanded ? ' expanded' : '') + '" id="promptConsole">' + esc(promptText) + '</pre>' +
            '</div>'
          ) : '') +

          (changedFiles.length ? (
            '<div class="section">' +
              '<div class="section-title">' + esc(c.changedFiles) + ' <span>' + changedFiles.length + '</span></div>' +
              '<div class="chip-box">' + changedFiles.map(f => '<span class="chip">' + esc(f) + '</span>').join('') + '</div>' +
            '</div>'
          ) : '') +

          (screenshots.length ? (
            '<div class="section">' +
              '<div class="section-title">' + esc(c.screenshots) + ' <span>' + screenshots.length + '</span></div>' +
              '<div class="chip-box">' + screenshots.map(f => '<span class="chip">' + esc(f) + '</span>').join('') + '</div>' +
            '</div>'
          ) : '') +

          '<div class="section">' +
            '<div class="section-title">' + esc(showAssistant ? c.activityTimeline : c.toolTimeline) + ' <span>' + timeline.length + ' ' + esc(c.eventsCount) + '</span></div>' +
            ((recentTimeline.length || showStreamingBubble)
              ? '<div class="timeline">' +
                (showStreamingBubble
                  ? '<div class="tl-item assistant streaming">' +
                      '<span class="tl-time">' + esc(fmtTime(run.lastActivityAt || Date.now())) + '</span>' +
                      '<div class="tl-body"><span class="tag tag-accent">' + esc(c.streamingTag) + '</span><div class="tl-msg">' + esc(livePartial) + '</div></div>' +
                    '</div>'
                  : '') +
                recentTimeline.map(ev => {
                  const isNew = newKeys.has(timelineEventKey(ev));
                  if (ev.type === 'assistant_message') {
                    return '<div class="tl-item assistant' + (isNew ? ' tl-new' : '') + '">' +
                      '<span class="tl-time">' + esc(fmtTime(ev.ts)) + '</span>' +
                      '<div class="tl-body"><span class="tag">' + esc(c.piOutputTag) + '</span><div class="tl-msg">' + esc(ev.detail || '') + '</div></div>' +
                    '</div>';
                  }
                  return '<div class="tl-item' + (ev.isError ? ' error' : '') + (isNew ? ' tl-new' : '') + '">' +
                    '<span class="tl-time">' + esc(fmtTime(ev.ts)) + '</span>' +
                    '<div class="tl-body"><strong>' + esc(ev.label || ev.type) + '</strong>' +
                      (ev.detail ? ' <span class="mono" style="opacity:0.85">' + esc(ev.detail) + '</span>' : '') +
                      (ev.durationMs != null ? ' <span style="opacity:0.65">(' + ev.durationMs + 'ms)</span>' : '') +
                    '</div>' +
                  '</div>';
                }).join('') + '</div>'
              : '<div class="field-hint">' + esc(c.waitingEvents) + '</div>') +
          '</div>' +

          '<div class="section">' +
            '<div class="section-title">' + esc(c.outputPreview) + ' ' +
              (run.resultPath ? '<button class="btn btn-sm btn-ghost" id="copyPathBtn">' + esc(c.copyPath) + '</button>' : '') +
            '</div>' +
            '<pre class="console" id="outputConsole">' + esc(resultText || (run.status === 'running' ? c.streamingEvents : c.emptyOutput)) + '</pre>' +
          '</div>' +
        '</div>';

      const nextScrollEl = wrap.querySelector('.scroll');
      const nextConsoleEl = wrap.querySelector('#outputConsole');
      const nextPromptEl = wrap.querySelector('#promptConsole');
      if (nextScrollEl && prevScrollTop > 0) {
        const deltaH = newKeys.size > 0 && prevScrollHeight > 0 ? Math.max(0, nextScrollEl.scrollHeight - prevScrollHeight) : 0;
        nextScrollEl.scrollTop = prevScrollTop + deltaH;
      }
      if (nextConsoleEl && prevConsoleTop > 0) {
        nextConsoleEl.scrollTop = prevConsoleTop;
      }
      if (nextPromptEl && prevPromptTop > 0) {
        nextPromptEl.scrollTop = prevPromptTop;
      }

      $('togglePromptBtn')?.addEventListener('click', () => {
        if (state.expandedPrompts.has(run.runId)) state.expandedPrompts.delete(run.runId);
        else state.expandedPrompts.add(run.runId);
        renderRunDetail(true);
      });
      $('copyPromptBtn')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(promptText); toast(c.toastCopied); }
        catch { toast('Copy failed', true); }
      });

      $('runBackBtn')?.addEventListener('click', () => {
        state.selectedRunId = null;
        state.selectedRunDetail = null;
        state.lastDetailSig = '';
        renderRunsList();
        renderRunDetail(true);
      });
      $('cancelRunBtn')?.addEventListener('click', async () => {
        try {
          await api('/api/runs/cancel', { method: 'POST', body: JSON.stringify({ runId: run.runId, reason: 'Cancelled from Pi Bridge UI' }) });
          toast(c.toastCancelReq);
          await refreshState();
        } catch (e) { toast(e.message, true); }
      });
      $('resumeRunBtn')?.addEventListener('click', () => {
        state.quickResumeRunId = run.runId;
        $('qrRole').value = run.roleId || run.role || '';
        $('qrCwd').value = run.cwd || '';
        $('qrDevice').value = run.deviceSerial || '';
        syncQuickRunDeviceVisibility();
        $('qrPromptLabel').innerHTML = esc(t().promptLabel) + ' <span class="tag tag-accent mono">' + esc(t().resumingBadge + ': ' + run.runId.slice(0, 8)) + '</span>';
        $('quickRunDrawer').hidden = false;
        $('qrPrompt').focus();
      });
      $('copyPathBtn')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(run.resultPath); toast(c.toastCopied); }
        catch { toast(run.resultPath); }
      });
      $('sendChatBtn')?.addEventListener('click', async () => {
        if (!window.sidecar?.agent?.sendMessage) return toast(c.toastChatUnavailable, true);
        const msg = 'Pi Bridge run ' + run.runId + ' (' + (run.roleLabel || run.roleId || run.role) + ', status: ' + run.status + '):\\n' +
          (run.resultPath ? 'Result file: ' + run.resultPath + '\\n\\n' : '') +
          (resultText ? resultText.slice(0, 1800) : '');
        try {
          await window.sidecar.agent.sendMessage(msg);
          toast(c.toastSentChat);
        } catch (e) { toast(e.message, true); }
      });
    }

    async function selectRun(runId) {
      const switched = state.selectedRunId !== runId;
      state.selectedRunId = runId;
      if (switched) {
        state.lastDetailSig = '';
        renderRunsList();
        renderRunDetail(true);
      }
      try {
        const data = await api('/api/runs/' + encodeURIComponent(runId));
        if (state.selectedRunId === runId) {
          state.selectedRunDetail = { runId, ...(data.detail || {}) };
          renderRunDetail();
        }
      } catch {}
    }

    /* ==================== ROLES STUDIO RENDER ==================== */
    function filteredRoles() {
      const q = state.roleSearch.trim().toLowerCase();
      return state.roles.filter(r => {
        if (state.roleCategory !== 'all' && r.category !== state.roleCategory) return false;
        if (!q) return true;
        return (r.id + ' ' + r.label + ' ' + r.description + ' ' + (r.model || '')).toLowerCase().includes(q);
      });
    }

    function renderRolesList() {
      const c = t();
      const wrap = $('rolesListWrap');
      const list = filteredRoles();
      if (!list.length) {
        wrap.innerHTML = '<div class="empty"><div class="empty-title">' + esc(c.noMatchingRoles) + '</div><div class="empty-sub">' + esc(c.noMatchingRolesSub) + '</div></div>';
        return;
      }
      wrap.innerHTML = '<div class="card-list">' + list.map(r => {
        const sel = state.editingRole && !state.isNewRole && state.editingRole.id === r.id ? ' selected' : '';
        const statusTag = !r.builtin
          ? '<span class="tag tag-accent">' + esc(c.tagCustom) + '</span>'
          : (r.overridden ? '<span class="tag tag-warn">' + esc(c.tagModified) + '</span>' : '<span class="tag">' + esc(c.tagBuiltin) + '</span>');
        return '<div class="card' + sel + '" data-role-id="' + esc(r.id) + '">' +
          '<div class="card-top">' +
            '<div class="card-title">' +
              '<span class="cat-dot cat-' + esc(r.category || 'custom') + '"></span>' +
              '<span>' + esc(r.label || r.id) + '</span>' +
            '</div>' +
            statusTag +
          '</div>' +
          '<div class="card-desc">' + esc(r.description || r.id) + '</div>' +
          '<div class="card-meta">' +
            '<span class="tag mono">' + esc(r.model || c.piDefault) + (r.thinking ? ':' + esc(r.thinking) : '') + '</span>' +
            (r.readOnly ? '<span class="tag">' + esc(c.tagReadOnly) + '</span>' : '') +
            (r.readOnly && roleAllowsMcp(r) ? '<span class="tag tag-accent" title="' + esc((r.allowedMcpServers || []).join(', ') || c.mcpAllReadOnly) + '">' + esc(c.tagMcp) + '</span>' : '') +
            (!r.allowSubagents ? '<span class="tag">' + esc(c.tagLeaf) + '</span>' : '<span class="tag tag-accent">' + esc(c.tagOrchestrator) + '</span>') +
            (r.requireDeviceSerial ? '<span class="tag">' + esc(c.deviceLock) + '</span>' : '') +
          '</div>' +
        '</div>';
      }).join('') + '</div>';

      wrap.querySelectorAll('[data-role-id]').forEach(el => {
        el.addEventListener('click', () => {
          const found = state.roles.find(r => r.id === el.dataset.roleId);
          if (found) openRoleEditor(structuredClone(found), false);
        });
      });
    }

    function openRoleEditor(role, isNew) {
      state.editingRole = role;
      state.isNewRole = isNew;
      state.dirtyRole = false;
      renderRolesList();
      renderRoleEditor();
    }

    function renderRoleEditor() {
      const c = t();
      const wrap = $('roleEditorWrap');
      const split = $('rolesSplit');
      const r = state.editingRole;
      if (!r) {
        split.classList.remove('detail-open');
        wrap.innerHTML =
          '<div class="empty">' +
            '<div class="empty-title">' + esc(c.rolesStudioTitle) + '</div>' +
            '<div class="empty-sub">' + esc(c.rolesStudioSub) + '</div>' +
            '<button class="btn btn-sm btn-primary" id="emptyNewRoleBtn">' + esc(c.createCustomRole) + '</button>' +
          '</div>';
        $('emptyNewRoleBtn')?.addEventListener('click', startNewRole);
        return;
      }
      split.classList.add('detail-open');

      const lockedExcludes = getLockedExcludes(r);
      const mcpAllowed = roleAllowsMcp(r);
      const customExcludes = (r.excludeTools || []).filter(tool => !lockedExcludes.has(tool));
      const effectiveExcludes = computeEffectiveExcludes(r);

      wrap.innerHTML =
        '<div class="detail-header">' +
          '<div class="detail-title-group">' +
            '<button class="btn btn-sm btn-ghost mobile-back" id="roleBackBtn">' + esc(c.rolesBack) + '</button>' +
            '<strong>' + esc(state.isNewRole ? c.newRoleTitle : (r.label || r.id)) + '</strong>' +
            (r.overridden ? '<span class="tag tag-warn">' + esc(c.tagModified) + '</span>' : '') +
          '</div>' +
          '<div class="pill-row">' +
            (!state.isNewRole ? '<button class="btn btn-sm" id="dupRoleBtn">' + esc(c.duplicate) + '</button>' : '') +
            '<button class="btn btn-sm btn-primary" id="saveRoleTopBtn">' + esc(c.save) + '</button>' +
          '</div>' +
        '</div>' +

        '<form class="scroll" id="roleForm">' +
          '<div class="section">' +
            '<div class="section-title">' + esc(c.secIdentity) + '</div>' +
            '<div class="grid-2">' +
              '<div class="field">' +
                '<label class="field-label" for="rfId">' + esc(c.roleIdLabel) + '</label>' +
                '<input class="input mono" id="rfId" value="' + esc(r.id) + '" ' + (state.isNewRole ? '' : 'disabled') + ' placeholder="e.g. audit_security" required />' +
              '</div>' +
              '<div class="field">' +
                '<label class="field-label" for="rfLabel">' + esc(c.displayLabel) + '</label>' +
                '<input class="input" id="rfLabel" value="' + esc(r.label) + '" placeholder="Security Auditor" required />' +
              '</div>' +
            '</div>' +
            '<div class="field">' +
              '<label class="field-label">' + esc(c.categoryLabel) + '</label>' +
              '<div class="seg-group" id="rfCatGroup">' +
                CATEGORY_OPTIONS.map(cat =>
                  '<button type="button" class="seg-opt" data-cat="' + cat + '" aria-checked="' + String((r.category || 'custom') === cat) + '">' +
                    esc(catLabel(cat)) +
                  '</button>'
                ).join('') +
              '</div>' +
            '</div>' +
            '<div class="field">' +
              '<label class="field-label" for="rfDesc">' + esc(c.descLabel) + '</label>' +
              '<input class="input" id="rfDesc" value="' + esc(r.description) + '" placeholder="' + esc(c.descPh) + '" />' +
            '</div>' +
          '</div>' +

          '<div class="section">' +
            '<div class="section-title">' + esc(c.secModel) + ' <button type="button" class="btn btn-sm btn-ghost" id="fetchModelsBtn">' + esc(state.modelsLoading ? c.loading : (c.modelsBtn + ' (' + state.models.length + ')')) + '</button></div>' +
            '<div class="field">' +
              '<label class="field-label" for="rfModel">' + esc(c.primaryModel) + ' <span class="field-hint">' + esc(c.leaveBlankHint) + '</span></label>' +
              '<input class="input mono" id="rfModel" list="piModelOptions" value="' + esc(r.model) + '" placeholder="provider/model" />' +
            '</div>' +
            '<div class="field">' +
              '<label class="field-label">' + esc(c.thinkingLevel) + '</label>' +
              '<div class="seg-group" id="rfThinkingGroup">' +
                thinkingOptions().map(opt =>
                  '<button type="button" class="seg-opt" data-thinking="' + opt.value + '" aria-checked="' + String((r.thinking || '') === opt.value) + '">' + esc(opt.label) + '</button>'
                ).join('') +
              '</div>' +
            '</div>' +
            '<div class="field">' +
              '<label class="field-label" for="rfFallback">' + esc(c.fallbackModel) + ' <span class="field-hint">' + esc(c.fallbackHint) + '</span></label>' +
              '<input class="input mono" id="rfFallback" list="piModelOptions" value="' + esc(r.fallbackModel) + '" placeholder="provider/model" />' +
            '</div>' +
            '<div class="field">' +
              '<label class="field-label" for="rfCodexFastMode">' + esc(c.togCodexFast) + '</label>' +
              '<select class="input" id="rfCodexFastMode">' +
                Object.entries(c.codexFastChoices).map(([value, label]) =>
                  '<option value="' + value + '"' + (r.codexFastMode === value ? ' selected' : '') + '>' + esc(label) + '</option>'
                ).join('') +
              '</select>' +
              '<div class="toggle-desc">' + esc(c.togCodexFastDesc) + '</div>' +
            '</div>' +
          '</div>' +

          '<div class="section">' +
            '<div class="section-title">' + esc(c.secGuardrails) + '</div>' +
            '<div class="field">' +
              '<label class="field-label">' + esc(c.sessionMode) + '</label>' +
              '<div class="seg-group" id="rfSessionGroup">' +
                '<button type="button" class="seg-opt" data-session="ephemeral" aria-checked="' + String(r.sessionMode === 'ephemeral') + '">' + esc(c.sessEphemeral) + '</button>' +
                '<button type="button" class="seg-opt" data-session="persistent" aria-checked="' + String(r.sessionMode !== 'ephemeral') + '">' + esc(c.sessPersistent) + '</button>' +
              '</div>' +
            '</div>' +
            '<div class="toggle-row">' +
              '<div class="toggle-info"><div class="toggle-name">' + esc(c.togReadOnly) + '</div><div class="toggle-desc">' + esc(c.togReadOnlyDesc) + '</div></div>' +
              '<label class="switch"><input type="checkbox" id="rfReadOnly" ' + (r.readOnly ? 'checked' : '') + ' /><span class="slider"></span></label>' +
            '</div>' +
            '<div class="toggle-row">' +
              '<div class="toggle-info"><div class="toggle-name">' + esc(c.togAllowMcp) + '</div><div class="toggle-desc">' + esc(c.togAllowMcpDesc) + '</div></div>' +
              '<label class="switch"><input type="checkbox" id="rfAllowMcp" ' + (mcpAllowed ? 'checked' : '') + ' /><span class="slider"></span></label>' +
            '</div>' +
            (mcpAllowed ? (
              '<div class="field" style="margin-top:6px">' +
                '<label class="field-label" for="rfAllowedMcpServers">' + esc(c.allowedMcpServersLabel) + ' <span class="field-hint">' + esc(c.allowedMcpServersHint) + '</span></label>' +
                '<input class="input mono" id="rfAllowedMcpServers" value="' + esc((r.allowedMcpServers || []).join(', ')) + '" placeholder="' + esc(c.allowedMcpServersPh) + '" />' +
              '</div>'
            ) : '') +
            '<div class="toggle-row">' +
              '<div class="toggle-info"><div class="toggle-name">' + esc(c.togAllowSub) + '</div><div class="toggle-desc">' + esc(c.togAllowSubDesc) + '</div></div>' +
              '<label class="switch"><input type="checkbox" id="rfAllowSub" ' + (r.allowSubagents ? 'checked' : '') + ' /><span class="slider"></span></label>' +
            '</div>' +
            '<div class="toggle-row">' +
              '<div class="toggle-info"><div class="toggle-name">' + esc(c.togDeviceLock) + '</div><div class="toggle-desc">' + esc(c.togDeviceLockDesc) + '</div></div>' +
              '<label class="switch"><input type="checkbox" id="rfDeviceLock" ' + (r.requireDeviceSerial ? 'checked' : '') + ' /><span class="slider"></span></label>' +
            '</div>' +

            '<div class="field" style="margin-top:9px">' +
              '<label class="field-label">' + esc(c.excludedTools) + ' <span class="field-hint">' + esc(c.effective) + ': ' + esc(effectiveExcludes.join(', ') || c.none) + '</span></label>' +
              '<div class="chip-box" id="excludeChipBox">' +
                Array.from(lockedExcludes).map(tool => '<span class="chip locked">' + esc(tool) + '</span>').join('') +
                customExcludes.map(tool => '<span class="chip">' + esc(tool) + '<button type="button" class="chip-x" data-rm-tool="' + esc(tool) + '" aria-label="Remove">×</button></span>').join('') +
              '</div>' +
              '<div class="input-row" style="margin-top:5px">' +
                '<input class="input mono" id="addToolInput" placeholder="' + esc(c.addToolPh) + '" />' +
                '<button type="button" class="btn btn-sm" id="addToolBtn">' + esc(c.addBtn) + '</button>' +
              '</div>' +
            '</div>' +
          '</div>' +

          '<div class="section">' +
            '<div class="section-title">' + esc(c.secWatchdog) + '</div>' +
            '<div class="grid-4">' +
              '<div class="field" style="margin:0"><label class="field-label" for="rfSyncWait">' + esc(c.syncWait) + '</label><input class="input mono" type="number" min="0" max="140" id="rfSyncWait" value="' + esc(r.syncWaitSec) + '" /><span class="field-hint">' + esc(c.hintSync) + '</span></div>' +
              '<div class="field" style="margin:0"><label class="field-label" for="rfIdleSec">' + esc(c.idleStall) + '</label><input class="input mono" type="number" min="30" max="3600" id="rfIdleSec" value="' + esc(r.idleTimeoutSec) + '" /><span class="field-hint">' + esc(c.hintIdle) + '</span></div>' +
              '<div class="field" style="margin:0"><label class="field-label" for="rfSoftSec">' + esc(c.softAlert) + '</label><input class="input mono" type="number" min="30" max="7200" id="rfSoftSec" value="' + esc(r.softTimeoutSec) + '" /><span class="field-hint">' + esc(c.hintSoft) + '</span></div>' +
              '<div class="field" style="margin:0"><label class="field-label" for="rfHardSec">' + esc(c.hardKill) + '</label><input class="input mono" type="number" min="60" max="14400" id="rfHardSec" value="' + esc(r.hardTimeoutSec) + '" /><span class="field-hint">' + esc(c.hintHard) + '</span></div>' +
            '</div>' +
          '</div>' +

          '<div class="section">' +
            '<div class="section-title">' + esc(c.secPrompts) + '</div>' +
            '<div class="field">' +
              '<label class="field-label" for="rfSysPrompt">' + esc(c.sysPromptLabel) + ' <span class="field-hint">--append-system-prompt</span></label>' +
              '<textarea class="textarea mono" id="rfSysPrompt" rows="4">' + esc(r.systemPromptAppend || '') + '</textarea>' +
            '</div>' +
            '<div class="field">' +
              '<label class="field-label" for="rfContract">' + esc(c.contractLabel) + ' <span class="field-hint">' + esc(c.contractHintSub) + '</span></label>' +
              '<textarea class="textarea mono" id="rfContract" rows="3">' + esc(r.contractHint || '') + '</textarea>' +
            '</div>' +
          '</div>' +
        '</form>' +

        '<div class="footer-bar">' +
          '<div class="pill-row">' +
            (r.builtin && r.overridden ? '<button type="button" class="btn btn-sm" id="resetRoleBtn">' + esc(c.resetDefault) + '</button>' : '') +
            (!r.builtin && !state.isNewRole ? '<button type="button" class="btn btn-sm btn-danger" id="deleteRoleBtn">' + esc(c.deleteRole) + '</button>' : '') +
          '</div>' +
          '<button type="button" class="btn btn-sm btn-primary" id="saveRoleBottomBtn">' + esc(c.saveChanges) + '</button>' +
        '</div>';

      $('roleBackBtn')?.addEventListener('click', () => {
        state.editingRole = null;
        renderRolesList();
        renderRoleEditor();
      });
      $('fetchModelsBtn')?.addEventListener('click', () => loadModels(true));

      const syncFromDom = () => {
        if (!state.editingRole) return;
        const target = state.editingRole;
        if (state.isNewRole) target.id = $('rfId').value.trim();
        target.label = $('rfLabel').value;
        target.description = $('rfDesc').value;
        target.model = $('rfModel').value.trim();
        target.fallbackModel = $('rfFallback').value.trim();
        target.codexFastMode = $('rfCodexFastMode').value;
        target.readOnly = $('rfReadOnly').checked;
        target.allowMcp = $('rfAllowMcp').checked;
        if ($('rfAllowedMcpServers')) {
          target.allowedMcpServers = $('rfAllowedMcpServers').value.split(',').map(s => s.trim()).filter(Boolean);
        } else if (!target.allowMcp) {
          target.allowedMcpServers = [];
        }
        target.allowSubagents = $('rfAllowSub').checked;
        target.requireDeviceSerial = $('rfDeviceLock').checked;
        target.syncWaitSec = Number($('rfSyncWait').value) || 0;
        target.idleTimeoutSec = Number($('rfIdleSec').value) || 240;
        target.softTimeoutSec = Number($('rfSoftSec').value) || 600;
        target.hardTimeoutSec = Number($('rfHardSec').value) || 1800;
        target.systemPromptAppend = $('rfSysPrompt').value;
        target.contractHint = $('rfContract').value;
        state.dirtyRole = true;
      };

      ['rfId','rfLabel','rfDesc','rfModel','rfFallback','rfAllowedMcpServers','rfSyncWait','rfIdleSec','rfSoftSec','rfHardSec','rfSysPrompt','rfContract'].forEach(id => {
        $(id)?.addEventListener('input', syncFromDom);
      });
      $('rfCodexFastMode')?.addEventListener('change', syncFromDom);
      ['rfReadOnly','rfAllowMcp','rfAllowSub','rfDeviceLock'].forEach(id => {
        $(id)?.addEventListener('change', () => { syncFromDom(); renderRoleEditor(); });
      });

      $('rfCatGroup')?.querySelectorAll('[data-cat]').forEach(btn => {
        btn.addEventListener('click', () => { syncFromDom(); state.editingRole.category = btn.dataset.cat; renderRoleEditor(); });
      });
      $('rfThinkingGroup')?.querySelectorAll('[data-thinking]').forEach(btn => {
        btn.addEventListener('click', () => { syncFromDom(); state.editingRole.thinking = btn.dataset.thinking; renderRoleEditor(); });
      });
      $('rfSessionGroup')?.querySelectorAll('[data-session]').forEach(btn => {
        btn.addEventListener('click', () => { syncFromDom(); state.editingRole.sessionMode = btn.dataset.session; renderRoleEditor(); });
      });

      const addTool = () => {
        const val = $('addToolInput').value.trim();
        if (!val) return;
        syncFromDom();
        const items = val.split(',').map(s => s.trim()).filter(Boolean);
        state.editingRole.excludeTools = Array.from(new Set([...(state.editingRole.excludeTools || []), ...items]));
        renderRoleEditor();
      };
      $('addToolBtn')?.addEventListener('click', addTool);
      $('addToolInput')?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addTool(); } });
      wrap.querySelectorAll('[data-rm-tool]').forEach(btn => {
        btn.addEventListener('click', () => {
          syncFromDom();
          state.editingRole.excludeTools = (state.editingRole.excludeTools || []).filter(tool => tool !== btn.dataset.rmTool);
          renderRoleEditor();
        });
      });

      const saveRole = async () => {
        syncFromDom();
        try {
          const res = await api('/api/roles/upsert', { method: 'POST', body: JSON.stringify({ profile: state.editingRole }) });
          state.roles = res.roles || state.roles;
          state.editingRole = structuredClone(res.role);
          state.isNewRole = false;
          state.dirtyRole = false;
          populateQuickRunRoles();
          updateHeader();
          renderRolesList();
          renderRoleEditor();
          toast(t().toastSavedRole + ': ' + res.role.id);
        } catch (e) { toast(e.message, true); }
      };
      $('saveRoleTopBtn')?.addEventListener('click', saveRole);
      $('saveRoleBottomBtn')?.addEventListener('click', saveRole);
      $('roleForm')?.addEventListener('submit', e => { e.preventDefault(); saveRole(); });

      $('dupRoleBtn')?.addEventListener('click', () => {
        syncFromDom();
        const copy = structuredClone(state.editingRole);
        copy.id = (copy.id + '_custom').slice(0, 48);
        copy.label = (copy.label || copy.id) + ' Copy';
        copy.builtin = false;
        copy.overridden = false;
        openRoleEditor(copy, true);
      });

      $('resetRoleBtn')?.addEventListener('click', async () => {
        try {
          const res = await api('/api/roles/reset', { method: 'POST', body: JSON.stringify({ id: r.id }) });
          state.roles = res.roles || [];
          const fresh = state.roles.find(x => x.id === r.id);
          state.editingRole = fresh ? structuredClone(fresh) : null;
          populateQuickRunRoles();
          renderRolesList();
          renderRoleEditor();
          toast(t().toastResetRole + ': ' + r.id);
        } catch (e) { toast(e.message, true); }
      });

      $('deleteRoleBtn')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        if (btn.dataset.armed !== '1') {
          btn.dataset.armed = '1';
          btn.textContent = t().confirmDelete;
          setTimeout(() => { if (btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = t().deleteRole; } }, 3500);
          return;
        }
        try {
          const res = await api('/api/roles/delete', { method: 'POST', body: JSON.stringify({ id: r.id }) });
          state.roles = res.roles || [];
          state.editingRole = null;
          populateQuickRunRoles();
          updateHeader();
          renderRolesList();
          renderRoleEditor();
          toast(t().toastDeletedRole + ': ' + r.id);
        } catch (err) { toast(err.message, true); }
      });
    }

    function startNewRole() {
      openRoleEditor({
        id: '',
        label: '',
        description: '',
        category: 'custom',
        model: '',
        thinking: '',
        fallbackModel: '',
        codexFastMode: 'inherit',
        sessionMode: 'ephemeral',
        readOnly: true,
        allowMcp: false,
        allowedMcpServers: [],
        allowSubagents: false,
        excludeTools: [],
        requireDeviceSerial: false,
        idleTimeoutSec: 240,
        softTimeoutSec: 600,
        hardTimeoutSec: 1800,
        syncWaitSec: 90,
        systemPromptAppend: '',
        contractHint: '',
        builtin: false,
        overridden: false,
      }, true);
    }

    /* ==================== SETTINGS RENDER ==================== */
    async function saveSettingsPatch(patch) {
      try {
        const res = await api('/api/settings', { method: 'POST', body: JSON.stringify(patch) });
        if (res.settings) {
          state.settings = res.settings;
          state.lang = res.settings.language || 'en';
          try { localStorage.setItem('agy-pi-bridge:lang', state.lang); } catch {}
        }
        applyStaticI18n();
        render();
        schedulePoll();
        toast(t().toastSettingsSaved);
      } catch (e) {
        toast(e.message, true);
      }
    }

    function renderSettings() {
      const c = t();
      const wrap = $('settingsWrap');
      const activePollChoices = [1000, 1500, 2000, 3000];
      const idlePollChoices = [3000, 5000, 10000, 15000];
      wrap.innerHTML =
        '<div class="section">' +
          '<div class="section-title">' + esc(c.setSecLang) + '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info"><div class="setting-name">' + esc(c.setLangName) + '</div><div class="setting-desc">' + esc(c.setLangDesc) + '</div></div>' +
            '<div class="seg-group" style="flex-shrink:0">' +
              '<button type="button" class="seg-opt" data-set-lang="en" aria-checked="' + String(state.lang === 'en') + '">English</button>' +
              '<button type="button" class="seg-opt" data-set-lang="zh-CN" aria-checked="' + String(state.lang === 'zh-CN') + '">简体中文</button>' +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="section">' +
          '<div class="section-title">' + esc(c.setSecDisplay) + '</div>' +
          '<div class="toggle-row">' +
            '<div class="toggle-info"><div class="toggle-name">' + esc(c.setShowPrompt) + '</div><div class="toggle-desc">' + esc(c.setShowPromptDesc) + '</div></div>' +
            '<label class="switch"><input type="checkbox" id="setShowPromptChk" ' + (state.settings.showPrompt !== false ? 'checked' : '') + ' /><span class="slider"></span></label>' +
          '</div>' +
          '<div class="toggle-row">' +
            '<div class="toggle-info"><div class="toggle-name">' + esc(c.setShowAssistant) + '</div><div class="toggle-desc">' + esc(c.setShowAssistantDesc) + '</div></div>' +
            '<label class="switch"><input type="checkbox" id="setShowAssistantChk" ' + (state.settings.showAssistantOutput !== false ? 'checked' : '') + ' /><span class="slider"></span></label>' +
          '</div>' +
        '</div>' +

        '<div class="section">' +
          '<div class="section-title">' + esc(c.setSecPoll) + '</div>' +
          '<div class="field">' +
            '<label class="field-label">' + esc(c.setActivePoll) + ' <span class="field-hint">' + esc(c.setActivePollDesc) + '</span></label>' +
            '<div class="seg-group">' +
              activePollChoices.map(ms =>
                '<button type="button" class="seg-opt" data-active-poll="' + ms + '" aria-checked="' + String(state.settings.activePollMs === ms) + '">' + (ms / 1000) + 's</button>'
              ).join('') +
            '</div>' +
          '</div>' +
          '<div class="field">' +
            '<label class="field-label">' + esc(c.setIdlePoll) + ' <span class="field-hint">' + esc(c.setIdlePollDesc) + '</span></label>' +
            '<div class="seg-group">' +
              idlePollChoices.map(ms =>
                '<button type="button" class="seg-opt" data-idle-poll="' + ms + '" aria-checked="' + String(state.settings.idlePollMs === ms) + '">' + (ms / 1000) + 's</button>'
              ).join('') +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="section">' +
          '<div class="section-title">' + esc(c.setSecRuntime) + '</div>' +
          '<div class="kv-grid" style="margin-bottom:9px">' +
            '<div><div class="kv-label">' + esc(c.setPiCli) + '</div><div class="kv-val">' + esc(state.piAvailable ? (state.piBin + ' ' + (state.piVersion || '')) : c.piNotFound) + '</div></div>' +
            '<div><div class="kv-label">' + esc(c.setSidecar) + '</div><div class="kv-val">v' + esc(state.version) + (state.port ? ' · :' + state.port : '') + '</div></div>' +
          '</div>' +
          '<div class="field">' +
            '<div class="field-label">' + esc(c.setStateDir) + '</div>' +
            '<div class="path-box"><span class="path-text" title="' + esc(state.stateDir) + '">' + esc(state.stateDir || '-') + '</span><button type="button" class="btn btn-sm" id="copyStateDirBtn">' + esc(c.copy) + '</button></div>' +
          '</div>' +
          '<div class="field">' +
            '<div class="field-label">' + esc(c.setProfilesPath) + '</div>' +
            '<div class="path-box"><span class="path-text" title="' + esc(state.profilesPath) + '">' + esc(state.profilesPath || '-') + '</span><button type="button" class="btn btn-sm" id="copyProfilesPathBtn">' + esc(c.copy) + '</button></div>' +
          '</div>' +
          '<div class="setting-row" style="margin-top:4px">' +
            '<div class="setting-info"><div class="setting-name">' + esc(c.setModelCatalog) + '</div><div class="setting-desc">' + (state.models.length ? (state.models.length + ' models') : 'pi --list-models') + '</div></div>' +
            '<button type="button" class="btn btn-sm" id="setRefreshModelsBtn">' + esc(state.modelsLoading ? c.loading : c.setRefreshModels) + '</button>' +
          '</div>' +
        '</div>' +

        '<div class="section">' +
          '<div class="section-title">' + esc(c.setSecAgentGuide) + '</div>' +
          '<div class="field-hint" style="margin-bottom:8px">' + esc(c.setAgentGuideDesc) + '</div>' +
          '<pre class="console" style="max-height:110px;margin-bottom:8px">' + esc(c.agentSetupPrompt) + '</pre>' +
          '<div class="pill-row">' +
            '<button type="button" class="btn btn-sm" id="copyAgentPromptBtn">' + esc(c.setCopyPrompt) + '</button>' +
            '<button type="button" class="btn btn-sm btn-primary" id="sendAgentPromptBtn">' + esc(c.setSendPrompt) + '</button>' +
          '</div>' +
        '</div>' +

        '<div class="section">' +
          '<div class="section-title">' + esc(c.setSecMaint) + '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info"><div class="setting-name">' + esc(c.setImportExport) + '</div><div class="setting-desc">' + esc(c.setImportExportDesc) + '</div></div>' +
            '<button type="button" class="btn btn-sm" id="setJsonModalBtn">' + esc(c.jsonBtn) + '</button>' +
          '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info"><div class="setting-name">' + esc(c.setPruneEvents) + (state.storage ? ' <span class="field-hint">(' + esc(state.storage.runCount + ' runs · ' + fmtBytes(state.storage.totalBytes) + ', events ' + fmtBytes(state.storage.eventsBytes)) + ')</span>' : '') + '</div><div class="setting-desc">' + esc(c.setPruneEventsDesc) + '</div></div>' +
            '<button type="button" class="btn btn-sm" id="setPruneEventsBtn">' + esc(c.pruneBtn) + '</button>' +
          '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info"><div class="setting-name">' + esc(c.setClearHistory) + '</div><div class="setting-desc">' + esc(c.setClearHistoryDesc) + '</div></div>' +
            '<button type="button" class="btn btn-sm" id="setClearHistoryBtn">' + esc(c.clearBtn) + '</button>' +
          '</div>' +
          '<div class="setting-row">' +
            '<div class="setting-info"><div class="setting-name">' + esc(c.setResetRoles) + '</div><div class="setting-desc">' + esc(c.setResetRolesDesc) + '</div></div>' +
            '<button type="button" class="btn btn-sm btn-danger" id="setResetRolesBtn">' + esc(c.resetBtn) + '</button>' +
          '</div>' +
        '</div>';

      wrap.querySelectorAll('[data-set-lang]').forEach(btn => {
        btn.addEventListener('click', () => {
          const lang = btn.dataset.setLang;
          if (lang === state.lang) return;
          state.lang = lang;
          applyStaticI18n();
          render();
          void saveSettingsPatch({ language: lang });
        });
      });
      $('setShowPromptChk')?.addEventListener('change', e => {
        const checked = e.currentTarget.checked;
        state.settings.showPrompt = checked;
        renderRunDetail(true);
        void saveSettingsPatch({ showPrompt: checked });
      });
      $('setShowAssistantChk')?.addEventListener('change', e => {
        const checked = e.currentTarget.checked;
        state.settings.showAssistantOutput = checked;
        renderRunDetail(true);
        void saveSettingsPatch({ showAssistantOutput: checked });
      });
      wrap.querySelectorAll('[data-active-poll]').forEach(btn => {
        btn.addEventListener('click', () => void saveSettingsPatch({ activePollMs: Number(btn.dataset.activePoll) }));
      });
      wrap.querySelectorAll('[data-idle-poll]').forEach(btn => {
        btn.addEventListener('click', () => void saveSettingsPatch({ idlePollMs: Number(btn.dataset.idlePoll) }));
      });

      $('copyStateDirBtn')?.addEventListener('click', async () => {
        if (!state.stateDir) return;
        try { await navigator.clipboard.writeText(state.stateDir); toast(c.toastCopied); } catch { toast(state.stateDir); }
      });
      $('copyProfilesPathBtn')?.addEventListener('click', async () => {
        if (!state.profilesPath) return;
        try { await navigator.clipboard.writeText(state.profilesPath); toast(c.toastCopied); } catch { toast(state.profilesPath); }
      });
      $('setRefreshModelsBtn')?.addEventListener('click', () => loadModels(true));
      $('setJsonModalBtn')?.addEventListener('click', openJsonModal);
      $('setPruneEventsBtn')?.addEventListener('click', pruneFinishedEvents);
      $('setClearHistoryBtn')?.addEventListener('click', clearFinishedRuns);
      $('setResetRolesBtn')?.addEventListener('click', e => handleResetAllRoles(e.currentTarget));
      $('copyAgentPromptBtn')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(c.agentSetupPrompt); toast(c.toastCopied); } catch { toast('Copy failed', true); }
      });
      $('sendAgentPromptBtn')?.addEventListener('click', async () => {
        if (!window.sidecar?.agent?.sendMessage) return toast(c.toastChatUnavailable, true);
        try { await window.sidecar.agent.sendMessage(c.agentSetupPrompt); toast(c.toastSentChat); }
        catch (e) { toast(e.message, true); }
      });
    }

    async function loadModels(force) {
      state.modelsLoading = true;
      if (state.tab === 'roles' && state.editingRole) renderRoleEditor();
      if (state.tab === 'settings') renderSettings();
      try {
        const res = await api('/api/models' + (force ? '?force=1' : ''));
        state.models = Array.isArray(res.models) ? res.models : [];
        $('piModelOptions').innerHTML = state.models.map(m => '<option value="' + esc(m) + '"></option>').join('');
        if (force) toast(t().toastLoadedModels + ' (' + state.models.length + ')');
      } catch (e) {
        if (force) toast(e.message, true);
      } finally {
        state.modelsLoading = false;
        if (state.tab === 'roles' && state.editingRole) renderRoleEditor();
        if (state.tab === 'settings') renderSettings();
      }
    }

    function render(opts) {
      applyStaticI18n();
      updateHeader();
      if (state.tab === 'runs') {
        renderRunsList();
        renderRunDetail();
      } else if (state.tab === 'roles') {
        renderRolesList();
        const wrap = $('roleEditorWrap');
        const keepEditor = Boolean(opts?.fromPoll && state.editingRole && (state.dirtyRole || state.isNewRole || (wrap && wrap.contains(document.activeElement))));
        if (!keepEditor) renderRoleEditor();
      } else {
        renderSettings();
      }
    }

    async function refreshState({ fromPoll = false } = {}) {
      if (state.inFlight) return;
      state.inFlight = true;
      try {
        const data = await api('/api/state');
        state.piAvailable = Boolean(data.piAvailable);
        state.piVersion = data.piVersion || '';
        state.piBin = data.piBin || 'pi';
        state.port = data.port || 0;
        state.version = data.version || state.version;
        state.stateDir = data.stateDir || '';
        state.profilesPath = data.profilesPath || '';
        state.storage = data.storage || null;
        let langChanged = false;
        if (data.settings) {
          state.settings = data.settings;
          if (data.settings.language === 'en' || data.settings.language === 'zh-CN') {
            langChanged = data.settings.language !== state.lang;
            state.lang = data.settings.language;
            try { localStorage.setItem('agy-pi-bridge:lang', state.lang); } catch {}
          }
        }
        state.roles = Array.isArray(data.roles) ? data.roles : [];
        state.runs = Array.isArray(data.runs) ? data.runs : [];
        if (!state.dirtyRole && state.editingRole && !state.isNewRole) {
          const updated = state.roles.find(r => r.id === state.editingRole.id);
          if (updated) state.editingRole = structuredClone(updated);
        }
        populateQuickRunRoles();
        if (state.selectedRunId && !state.runs.some(r => r.runId === state.selectedRunId)) {
          state.selectedRunId = null;
          state.selectedRunDetail = null;
        }
        render({ fromPoll: fromPoll && !langChanged });
        if (state.selectedRunId && state.tab === 'runs') {
          const sel = state.runs.find(r => r.runId === state.selectedRunId);
          const cur = state.selectedRunDetail;
          const endedUnchanged = Boolean(
            fromPoll && sel && sel.status !== 'running' && sel.status !== 'stalled' &&
            cur && cur.runId === sel.runId && cur.status === sel.status && cur.endedAt === sel.endedAt
          );
          if (!endedUnchanged) await selectRun(state.selectedRunId);
        }
      } catch (e) {
        $('piDot').className = 'status-dot err';
        $('piStatusText').textContent = t().bridgeOffline;
      } finally {
        state.inFlight = false;
        schedulePoll();
      }
    }

    function schedulePoll() {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
      if (document.visibilityState === 'hidden') return;
      const delay = activeCount() > 0 ? (state.settings.activePollMs || 1500) : (state.settings.idlePollMs || 5000);
      state.pollTimer = setTimeout(() => { void refreshState({ fromPoll: true }); }, delay);
    }

    async function pruneFinishedEvents() {
      try {
        const res = await api('/api/runs/prune-events', { method: 'POST', body: '{}' });
        toast(t().toastPrunedEvents + ' (' + (res.prunedEvents || 0) + ', ' + fmtBytes(res.freedBytes || 0) + ')');
        await refreshState();
      } catch (e) { toast(e.message, true); }
    }

    async function clearFinishedRuns() {
      try {
        const res = await api('/api/runs/clear-history', { method: 'POST', body: '{}' });
        toast(t().toastCleared + ' (' + (res.removed || 0) + ')');
        await refreshState();
      } catch (e) { toast(e.message, true); }
    }

    async function handleResetAllRoles(btn) {
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = t().confirmReset;
        setTimeout(() => { if (btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = t().resetBtn; } }, 3500);
        return;
      }
      btn.dataset.armed = '';
      btn.textContent = t().resetBtn;
      try {
        const res = await api('/api/roles/reset', { method: 'POST', body: '{}' });
        state.roles = res.roles || [];
        state.editingRole = null;
        populateQuickRunRoles();
        render();
        toast(t().toastResetAll);
      } catch (err) { toast(err.message, true); }
    }

    const openJsonModal = () => {
      const clean = state.roles.map(({ builtin, overridden, ...rest }) => rest);
      $('jsonModalArea').value = JSON.stringify(clean, null, 2);
      $('replaceModeChk').checked = false;
      $('jsonModal').hidden = false;
    };
    const closeJsonModal = () => { $('jsonModal').hidden = true; };

    // Live 1s elapsed timer for active runs only
    setInterval(() => {
      if (state.tab !== 'runs' || activeCount() === 0) return;
      for (const r of state.runs) {
        if (r.status !== 'running') continue;
        const text = fmtDuration(Date.now() - r.startedAt);
        document.querySelectorAll('[data-live-elapsed="' + CSS.escape(r.runId) + '"]').forEach(el => { el.textContent = text; });
      }
    }, 1000);

    // Wire static controls
    $('tabRuns').addEventListener('click', () => switchTab('runs'));
    $('tabRoles').addEventListener('click', () => switchTab('roles'));
    $('tabSettings').addEventListener('click', () => switchTab('settings'));
    $('refreshBtn').addEventListener('click', () => { void refreshState(); toast(t().refreshed); });

    document.querySelectorAll('[data-run-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.runFilter = btn.dataset.runFilter;
        document.querySelectorAll('[data-run-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
        renderRunsList();
      });
    });

    document.querySelectorAll('[data-cat-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.roleCategory = btn.dataset.catFilter;
        document.querySelectorAll('[data-cat-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
        renderRolesList();
      });
    });

    $('roleSearch').addEventListener('input', e => { state.roleSearch = e.target.value; renderRolesList(); });
    $('newRoleBtn').addEventListener('click', startNewRole);
    $('toggleQuickRunBtn').addEventListener('click', () => {
      const d = $('quickRunDrawer');
      state.quickResumeRunId = '';
      $('qrPromptLabel').textContent = t().promptLabel;
      d.hidden = !d.hidden;
      if (!d.hidden) $('qrPrompt').focus();
    });
    $('cancelQuickRunBtn').addEventListener('click', () => {
      state.quickResumeRunId = '';
      $('qrPromptLabel').textContent = t().promptLabel;
      $('quickRunDrawer').hidden = true;
    });
    $('qrRole').addEventListener('change', syncQuickRunDeviceVisibility);

    $('quickRunDrawer').addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('launchQuickRunBtn');
      btn.disabled = true;
      try {
        const payload = state.quickResumeRunId
          ? { resumeRunId: state.quickResumeRunId, prompt: $('qrPrompt').value.trim(), mode: 'async' }
          : {
              role: $('qrRole').value,
              cwd: $('qrCwd').value.trim(),
              prompt: $('qrPrompt').value.trim(),
              deviceSerial: $('qrDevice').value.trim() || undefined,
              mode: 'async',
            };
        const res = await api('/api/runs/start', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.quickResumeRunId = '';
        $('qrPromptLabel').textContent = t().promptLabel;
        $('quickRunDrawer').hidden = true;
        $('qrPrompt').value = '';
        toast(t().toastStarted + ' ' + res.run.runId.slice(0, 8));
        await refreshState();
        selectRun(res.run.runId);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('clearHistoryBtn').addEventListener('click', clearFinishedRuns);
    $('resetAllRolesBtn').addEventListener('click', e => handleResetAllRoles(e.currentTarget));

    $('importExportBtn').addEventListener('click', openJsonModal);
    $('closeJsonModalBtn').addEventListener('click', closeJsonModal);
    $('cancelJsonModalBtn').addEventListener('click', closeJsonModal);
    $('copyJsonBtn').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('jsonModalArea').value); toast(t().toastCopied); }
      catch { toast('Copy failed', true); }
    });
    $('downloadJsonBtn').addEventListener('click', () => {
      const blob = new Blob([$('jsonModalArea').value], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'agy-pi-bridge-profiles.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    $('applyImportJsonBtn').addEventListener('click', async () => {
      try {
        const parsed = JSON.parse($('jsonModalArea').value);
        const mode = $('replaceModeChk').checked ? 'replace' : 'merge';
        const res = await api('/api/roles/import', { method: 'POST', body: JSON.stringify({ profiles: parsed, mode }) });
        state.roles = res.roles || [];
        state.editingRole = null;
        populateQuickRunRoles();
        render();
        closeJsonModal();
        toast(t().toastImported + ' (' + (res.count || 0) + ')');
      } catch (e) { toast(e.message, true); }
    });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('jsonModal').hidden) closeJsonModal();
    });

    function applyWorkspaces(uris) {
      if (!Array.isArray(uris) || !uris.length) return;
      state.workspaces = uris;
      const raw = String(uris[0]);
      const first = raw.startsWith('file://') ? raw.slice(7) : raw;
      if (!$('qrCwd').value) $('qrCwd').value = decodeURIComponent(first);
    }

    // Boot after window.load so Antigravity hides its native iframe Loading overlay
    // immediately and pushes workspace-change + theme-change cleanly.
    render();
    window.addEventListener('focus', () => { void refreshState(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
      } else {
        void refreshState();
      }
    });
    window.addEventListener('pagehide', () => { clearTimeout(state.pollTimer); });

    function bootAfterLoad() {
      if (window.sidecar?.getWorkspaceUris) {
        Promise.race([
          window.sidecar.getWorkspaceUris(),
          new Promise(r => setTimeout(() => r([]), 250)),
        ]).then(applyWorkspaces).catch(() => {});
        window.sidecar.onWorkspaceChange?.(applyWorkspaces);
      }
      void refreshState();
    }

    if (document.readyState === 'complete') {
      setTimeout(bootAfterLoad, 0);
    } else {
      window.addEventListener('load', () => setTimeout(bootAfterLoad, 0), { once: true });
    }
  })();
  </script>
</body>
</html>`;
}
