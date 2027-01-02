import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const DELIMITED_IMAGE_RES = [/`([^`\r\n]{1,1024})`/g, /\]\(([^)\r\n]{1,1024})\)/g, /"([^"\r\n;&|><]{1,1024})"/g, /'([^'\r\n;&|><]{1,1024})'/g];
const TOKEN_SPLIT_RE = /[\s`"'()<>;&|，。；：！？（）【】「」『』、]+/;
const BENIGN_NEW_SESSION_RE = /^Warning:\s+No project session found with id\s+['"][^'"\n]+['"];\s*creating a new session with that id\.?\s*$/gim;

export function truncateText(text, maxChars) {
  text = String(text ?? ''); maxChars = Math.max(0, Math.floor(maxChars));
  return text.length <= maxChars ? text : maxChars ? text.slice(0,maxChars-1).replace(/[\uD800-\uDBFF]$/, '') + '…' : '';
}
export function byteCap(text, bytes) {
  const buf = Buffer.from(text);
  if (buf.length <= bytes) return text;
  if (bytes < 3) return '';
  let end = bytes - 3; while ((buf[end] & 0xc0) === 0x80) end--;
  return buf.toString('utf8',0,end) + '…';
}
export function stripBenignStderr(stderr = '', { isResumed = false } = {}) {
  const text = String(stderr ?? '');
  if (isResumed) return text.trim();
  return text.replace(BENIGN_NEW_SESSION_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}
function normalizeImageCandidate(raw) {
  if (typeof raw !== 'string') return '';
  let p = raw.trim().replace(/^[\s([<'"（【「『]+|[\s)\]>'",.;:!?，。；：！？）】」』、]+$/g, '');
  if (!p || p.length > 1024 || /^(?:https?|data):/i.test(p)) return '';
  if (p.startsWith('file://')) p = p.slice(7);
  if (!IMAGE_EXT_RE.test(p)) return '';
  const hasSep = /[/\\]/.test(p);
  if (!hasSep && p.startsWith('.')) return '';
  const base = p.split(/[/\\]/).pop() || '';
  if (!base || /^\.(?:png|jpe?g|webp)$/i.test(base)) return '';
  return p;
}
export function extractImageCandidates(text = '') {
  let remainder = String(text ?? '');
  const out = [];
  const seen = new Set();
  const push = raw => {
    const p = normalizeImageCandidate(raw);
    if (p && !seen.has(p)) { seen.add(p); out.push(p); }
  };
  for (const re of DELIMITED_IMAGE_RES) {
    re.lastIndex = 0;
    remainder = remainder.replace(re, (full, inner) => {
      if (IMAGE_EXT_RE.test(inner.trimEnd().replace(/[,.;:!?]+$/, ''))) {
        push(inner);
        return ' ';
      }
      return full;
    });
  }
  for (const token of remainder.split(TOKEN_SPLIT_RE)) {
    if (!token || token.length > 1024) continue;
    const cleaned = token.replace(/[)\]>'",.;:!?]+$/, '');
    if (IMAGE_EXT_RE.test(cleaned)) push(cleaned);
  }
  return out;
}
export function filterExistingImages(paths = [], { cwd, minMtimeMs = 0 } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of paths) {
    const p = normalizeImageCandidate(raw);
    if (!p) continue;
    const abs = isAbsolute(p) ? p : (cwd ? resolve(cwd, p) : null);
    if (!abs || seen.has(abs)) continue;
    const st = statSync(abs, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size <= 0) continue;
    if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}
export function extractHighlights(text = '', { cwd, verifyExists = false } = {}) {
  const lines = String(text ?? '').split('\n');
  const allFindings = lines.filter(l => /\bP[01]\b/.test(l));
  const findings = allFindings.slice(0, 50).map(l => truncateText(l.trim(), 300));
  const candidates = extractImageCandidates(text);
  const screenshotPaths = verifyExists ? filterExistingImages(candidates, { cwd }) : candidates;
  const PRIOR_VERDICT_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:(?:上一轮|上次|前次|此前|之前|历史|原有|旧)|(?:previous|prior|earlier|initial|old)\b)/i;
  const STRICT_VERDICT_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:(?:最终|本轮|审查|复审|增量复审|第[一二三四五六七八九十\d]+轮(?:增量)?复审)?结论|(?:final\s+)?verdict)\s*[:：]/i;
  const LOOSE_VERDICT_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:[^\n:：]{0,20}(?:Verdict|结论)|Verdict)\s*[:：]/i;
  const rawVerdict =
    lines.find(l => STRICT_VERDICT_RE.test(l) && !PRIOR_VERDICT_RE.test(l))?.trim()
    || lines.find(l => LOOSE_VERDICT_RE.test(l) && !PRIOR_VERDICT_RE.test(l))?.trim()
    || '';
  const verdict = truncateText(rawVerdict, 400);
  return { verdict, findings, findingCount:allFindings.length, screenshotPaths };
}
export function buildInterruptedResult({ run, reason, lastAssistantText = '', lastProgress = '', existingImages = [], changedFiles = [], timeline = [], stderrTail = '' } = {}) {
  const elapsed = ((run?.durationMs ?? (Date.now() - (run?.startedAt || Date.now()))) / 1000).toFixed(1);
  const lines = [
    `# Run interrupted (${run?.status || 'failed'}): ${reason || 'Stopped before final response'}`,
    '',
    `- Elapsed: ${elapsed}s | Turns: ${run?.turnCount || 0} | Tools: ${run?.toolCount || 0}`,
  ];
  if (run?.sessionId) {
    lines.push(`- Session preserved: \`${run.sessionId}\` — resume via \`pi_run(resumeRunId="${run.runId}", prompt="...")\` to summarize or continue without re-running completed steps.`);
  }
  if (lastProgress) lines.push(`- Last progress: ${truncateText(lastProgress, 300)}`);
  if (existingImages.length) {
    lines.push('', '## Artifacts Observed On Disk', ...existingImages.slice(0, 30).map(p => `- \`${p}\``));
  }
  if (changedFiles.length) {
    lines.push('', '## Changed Files', ...changedFiles.slice(0, 30).map(f => `- \`${f}\``));
  }
  if (lastAssistantText?.trim()) {
    lines.push('', '## Last Assistant Output', lastAssistantText.trim());
  }
  const recent = (timeline || []).filter(ev => ev.type !== 'assistant_message').slice(-12).map(ev => {
    const name = ev.toolName || ev.label || ev.type;
    const dur = ev.durationMs != null ? ` (${ev.durationMs}ms)` : '';
    const err = ev.isError ? ' [error]' : '';
    const detail = ev.detail ? ` — ${truncateText(String(ev.detail).replace(/\s+/g, ' '), 160)}` : '';
    return `- \`${name}\`${dur}${err}${detail}`;
  });
  if (recent.length) {
    lines.push('', '## Recent Tool Calls', ...recent);
  }
  const cleanStderr = stripBenignStderr(stderrTail, { isResumed: Boolean(run?.resumedFrom || run?.fallbackMidRun) });
  if (cleanStderr && (!reason || !reason.includes(cleanStderr.slice(-80)))) {
    lines.push('', '## Stderr', truncateText(cleanStderr.slice(-1000), 1000));
  }
  return lines.join('\n');
}
const WAITING_WRAPPER_RE = /^(?:(?:ba|z|da)?sh|sleep|\(sleep\)|caffeinate)$/i;
function formatWaitingChildren(childrenArgs) {
  if (!Array.isArray(childrenArgs) || !childrenArgs.length) return '';
  const all = [];
  const seen = new Set();
  for (const arg of childrenArgs) {
    const first = String(arg ?? '').trim().split(/\s+/)[0] || '';
    const cmd = first.split('/').pop();
    if (!cmd || seen.has(cmd)) continue;
    seen.add(cmd);
    all.push(cmd);
  }
  if (!all.length) return '';
  const primary = all.filter(c => !WAITING_WRAPPER_RE.test(c));
  return (primary.length ? primary : all).slice(0, 3).join(', ');
}
function formatDiagnostics(run) {
  const isActive = run.status === 'running' || run.status === 'queued';
  const isStalled = run.health === 'stalled';
  const isSettling = run.status === 'running' && Boolean(run.settled);
  const isRetryingActive = isActive && Boolean(run.retrying);
  const isFailed = run.status === 'failed';
  if (!isStalled && !isSettling && !isRetryingActive && !isFailed) return [];
  const diag = [];
  if (isSettling) {
    diag.push('Settling: run finished; waiting for Pi process cleanup');
  }
  const isDeadOwnerFail = isFailed && run.error === 'Previous bridge process exited';
  if ((isStalled || isRetryingActive || (isFailed && !isDeadOwnerFail)) && (run.retrying || (run.consecutiveRetries || 0) > 0)) {
    const attempt = run.retryAttempt || run.consecutiveRetries || 1;
    const label = run.retryMaxAttempts ? `${attempt}/${run.retryMaxAttempts}` : `${attempt}`;
    const sinceSec = run.retrySinceAt ? Math.max(0, Math.round((Date.now() - run.retrySinceAt) / 1000)) : 0;
    const reason = run.lastRetryError ? ` — ${truncateText(String(run.lastRetryError).replace(/\s+/g, ' '), 160)}` : '';
    const prefix = run.retrying && !isFailed ? 'Retrying' : 'Retries exhausted';
    diag.push(`${prefix}: attempt ${label}${sinceSec ? ` (${sinceSec}s)` : ''}${reason}`);
  }
  if (isStalled && run.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((Date.now() - run.lastActivityAt) / 1000));
    const sinceWhat = (run.retrying || (run.consecutiveRetries || 0) > 0) ? 'since last progress' : 'since last event';
    diag.push(`Idle: ${idleSec}s ${sinceWhat} (process kept alive; cancel via pi_cancel or keep waiting with --no-stall-exit)`);
  }
  if ((isStalled || isFailed) && run.processTree) {
    const pt = run.processTree;
    if (pt.sampleFailed) {
      diag.push(`ProcessTree: alive=${pt.alive}, process sampling unavailable`);
    } else {
      const kids = (pt.activeChildren || []).slice(0, 4).map(c => `${c.command}(${c.cpu}%)`).join(', ');
      const waiting = !kids && (pt.childCount || 0) > 0 ? formatWaitingChildren(pt.childrenArgs) : '';
      const daemons = (pt.externalBuildDaemons || []).slice(0, 3).map(d => `${d.command}(${d.cpu}%)`).join(', ');
      diag.push(`ProcessTree: alive=${pt.alive}, totalCpu=${Number(pt.totalCpu || 0).toFixed(1)}%, children=${pt.childCount || 0}${kids ? ` [${kids}]` : ''}${waiting ? `, waiting=[${waiting}]` : ''}${daemons ? `, daemons=[${daemons}]` : ''}`);
    }
  }
  const recent = (run.timeline || []).filter(ev => ev.type !== 'assistant_message').slice(-3).map(ev => {
    const name = ev.toolName || ev.label || ev.type;
    const dur = ev.durationMs != null ? ` (${ev.durationMs}ms)` : '';
    const err = ev.isError ? ' [error]' : '';
    return `${name}${dur}${err}`;
  });
  if ((isStalled || isFailed) && recent.length) diag.push(`Recent tools: ${recent.join(' -> ')}`);
  if (isFailed && run.stderrTail) {
    const tail = stripBenignStderr(run.stderrTail, { isResumed: Boolean(run.resumedFrom || run.fallbackMidRun) });
    if (tail && (!run.error || !run.error.includes(tail.slice(-80)))) {
      diag.push(`Stderr tail: ${truncateText(tail.slice(-300), 300)}`);
    }
  }
  return diag;
}
export function formatRunStatusLine(run) {
  const isActive = run.status === 'running' || run.status === 'queued';
  const elapsedMs = run.durationMs ?? (isActive && run.startedAt ? Math.max(0, Date.now() - run.startedAt) : (run.elapsedMs ?? 0));
  const parts = [
    `${run.runId} ${run.role} ${run.status}/${run.health}`,
    `${(elapsedMs / 1000).toFixed(1)}s, ${run.turnCount || 0}t/${run.toolCount || 0} tools`,
  ];
  if (run.thinking === 'persistent') parts.push('thinking=persistent');
  if (run.fallbackUsed) parts.push(`fallback=${run.fallbackUsed}`);
  if ((run.transientRetryCount || 0) > 0 && !(isActive && run.retrying)) parts.push(`retries=${run.transientRetryCount}`);
  if (run.lastTool) parts.push(`last=${run.lastTool}`);
  if (isActive && run.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((Date.now() - run.lastActivityAt) / 1000));
    if (idleSec >= 15) parts.push(`idle=${idleSec}s`);
  }
  if (run.softTimeoutExceeded && isActive) parts.push('soft-timeout');
  if (isActive && run.settled) parts.push('settling');
  if (isActive && (run.retrying || (run.consecutiveRetries || 0) > 0)) {
    const attempt = run.retryAttempt || run.consecutiveRetries || 1;
    const label = run.retryMaxAttempts ? `${attempt}/${run.retryMaxAttempts}` : `${attempt}`;
    const reason = run.lastRetryError ? `: ${truncateText(String(run.lastRetryError).replace(/\s+/g, ' '), 80)}` : '';
    parts.push(`${run.retrying ? 'retrying' : 'retries-exhausted'}=${label}${reason}`);
  }
  if (run.processTree && isActive && (run.processTree.childCount > 0 || run.health !== 'healthy')) {
    if (run.processTree.sampleFailed) {
      parts.push('process-sampling=unavailable');
    } else {
      const waiting = !(run.processTree.activeChildren?.length) && run.processTree.childCount > 0 ? formatWaitingChildren(run.processTree.childrenArgs) : '';
      parts.push(`children=${run.processTree.childCount || 0} cpu=${Number(run.processTree.totalCpu || 0).toFixed(1)}%${waiting ? ` [${waiting}]` : ''}`);
    }
  }
  if (run.label) parts.push(`label=${truncateText(String(run.label), 48)}`);
  if (run.lastProgress) parts.push(`progress=${truncateText(String(run.lastProgress).replace(/\s+/g, ' '), 120)}`);
  return parts.join(' | ');
}
function formatElapsedSec(run) {
  const ms = run.durationMs ?? (Number.isFinite(run.startedAt) ? Math.max(0, Date.now() - run.startedAt) : (run.elapsedMs ?? 0));
  return (Math.max(0, ms) / 1000).toFixed(1);
}
function formatBoundedList(label, items, maxItems = 6) {
  if (!Array.isArray(items) || !items.length) return '';
  if (items.length <= maxItems) return `${label}: ${items.join(', ')}`;
  return `${label}: ${items.slice(0, maxItems).join(', ')} (+${items.length - maxItems} more)`;
}
function stripLeadingVerdict(body, verdict) {
  const trimmed = String(body || '').trim();
  const target = String(verdict || '').trim();
  if (!trimmed || !target) return trimmed;
  const nl = trimmed.indexOf('\n');
  const firstLine = (nl < 0 ? trimmed : trimmed.slice(0, nl)).trim();
  if (firstLine !== target) return trimmed;
  return nl < 0 ? '' : trimmed.slice(nl + 1).replace(/^[\r\n]+/, '').trim();
}
export function formatRunSummaryText(run, { maxChars = 6000, waitCmd } = {}) {
  const body = run.excerpt || run.partialText || run.summary;
  const showVerdict = run.verdict && !(body && body.trimStart().startsWith(run.verdict));
  const diag = formatDiagnostics(run);
  const lines = [
    `${run.runId} | ${run.role} | ${run.model || 'Pi default'} | ${run.status}/${run.health}`,
    `${formatElapsedSec(run)}s, ${run.turnCount || 0} turns, ${run.toolCount || 0} tools${run.sessionId ? `, session=${run.sessionId}` : ''}`,
    run.thinking === 'persistent' ? 'Thinking: persistent' : '',
    run.fallbackUsed ? `Fallback: ${run.fallbackUsed} (${run.thinking || 'default'})` : '',
    (run.transientRetryCount || 0) > 0 ? `Retries: ${run.transientRetryCount} (same-model transient retry)` : '',
    run.resultPath ? `Result: ${run.resultPath}` : '',
    run.eventsPath ? `Events: ${run.eventsPath}` : '',
    waitCmd,
    run.error,
    ...diag,
    showVerdict ? run.verdict : '',
    run.changedFiles?.length && `Changed: ${run.changedFiles.join(', ')}`,
    run.screenshotPaths?.length && `Images: ${run.screenshotPaths.join(', ')}`,
    body && body !== run.error ? body : '',
  ];
  return byteCap(truncateText(lines.filter(Boolean).join('\n'),maxChars),8000);
}
export function formatMultiRunReport(runs, { maxBytes = 5999, waitCmd } = {}) {
  if (!Array.isArray(runs) || !runs.length) return '';
  if (runs.length === 1) return byteCap(formatRunSummaryText(runs[0], { waitCmd }), maxBytes);
  const footer = waitCmd ? `\n\n${waitCmd}` : '';
  const footerBytes = Buffer.byteLength(footer);
  const sepBytes = Buffer.byteLength('\n\n') * (runs.length - 1);

  const verdictMeta = runs.map(run => {
    const orig = String(run.verdict || '').trim();
    const capped = orig ? byteCap(orig, 240) : '';
    return { orig, capped, truncated: Boolean(orig && capped !== orig) };
  });
  const headers = runs.map((run, idx) => {
    const diag = formatDiagnostics(run).map(d => byteCap(d, 240));
    return [
      `${run.runId} | ${run.role} | ${run.model || 'Pi default'} | ${run.status}/${run.health}`,
      `${formatElapsedSec(run)}s, ${run.turnCount || 0} turns, ${run.toolCount || 0} tools${run.sessionId ? `, session=${run.sessionId}` : ''}`,
      run.resultPath ? `Result: ${run.resultPath}` : '',
      run.eventsPath ? `Events: ${run.eventsPath}` : '',
      run.error ? byteCap(String(run.error), 240) : '',
      ...diag,
      verdictMeta[idx].capped,
      formatBoundedList('Changed', run.changedFiles, 6),
      formatBoundedList('Images', run.screenshotPaths, 6),
    ].filter(Boolean).join('\n');
  });
  const headerSum = headers.reduce((sum, h) => sum + Buffer.byteLength(h), 0);

  if (headerSum + sepBytes + footerBytes <= maxBytes) {
    const remaining = maxBytes - headerSum - sepBytes - footerBytes;
    const rawBodies = runs.map((run, idx) => {
      const raw = run.excerpt || run.partialText || run.summary || '';
      if (!raw || raw === run.error) return '';
      return verdictMeta[idx].truncated ? String(raw).trim() : stripLeadingVerdict(raw, verdictMeta[idx].orig);
    });
    const bodyNeeds = rawBodies.map(b => b ? Buffer.byteLength('\n' + b) : 0);
    const alloc = new Array(runs.length).fill(0);
    let pool = remaining;
    let activeIdx = rawBodies.map((b, i) => (b ? i : -1)).filter(i => i >= 0);
    while (activeIdx.length > 0 && pool > 0) {
      const share = Math.floor(pool / activeIdx.length);
      if (share <= 0) break;
      const next = [];
      let spent = 0;
      for (const i of activeIdx) {
        const need = bodyNeeds[i] - alloc[i];
        if (need <= share) {
          alloc[i] += need;
          spent += need;
        } else {
          alloc[i] += share;
          spent += share;
          next.push(i);
        }
      }
      pool -= spent;
      if (spent === 0) break;
      activeIdx = next;
    }
    const blocks = runs.map((_, i) => {
      if (rawBodies[i] && (alloc[i] >= bodyNeeds[i] || alloc[i] >= 16)) {
        return `${headers[i]}\n${byteCap(rawBodies[i], alloc[i] - 1)}`;
      }
      return headers[i];
    });
    return byteCap(blocks.join('\n\n') + footer, maxBytes);
  }

  // Fallback tier 1: compact 2-line entry per run preserving status + Result path for every run.
  const compactBlocks = runs.map(run => {
    const note = run.verdict || run.error || run.lastProgress || '';
    const line1 = `${run.runId} | ${run.role} | ${run.status}/${run.health} | ${formatElapsedSec(run)}s (${run.turnCount || 0}t/${run.toolCount || 0} tools)${note ? ' | ' + byteCap(String(note).replace(/\s+/g, ' '), 100) : ''}`;
    return run.resultPath ? `${line1}\nResult: ${run.resultPath}` : line1;
  });
  const compactJoined = compactBlocks.join('\n\n') + footer;
  if (Buffer.byteLength(compactJoined) <= maxBytes) return compactJoined;

  // Fallback tier 2: minimal status lines (omit paths rather than emitting broken partial paths).
  const minLines = runs.map(run => `${run.runId} ${run.status}/${run.health}`);
  const minJoined = minLines.join('\n');
  if (Buffer.byteLength(minJoined) <= maxBytes) {
    if (footer && Buffer.byteLength(minJoined + footer) <= maxBytes) return minJoined + footer;
    return minJoined;
  }

  // Fallback tier 3: tight budget — prioritize by exit-code severity and keep intact status lines within maxBytes.
  if (maxBytes <= 0) return '';
  const prioritized = [...runs].sort((a, b) => runSeverityRank(a) - runSeverityRank(b));
  const picked = [];
  let used = 0;
  for (let i = 0; i < prioritized.length; i++) {
    const entry = `${prioritized[i].runId} ${prioritized[i].status}/${prioritized[i].health}`;
    const rest = prioritized.length - i - 1;
    const suffix = rest > 0 ? `\n... (+${rest} more)` : '';
    const candidate = (picked.length ? '\n' : '') + entry;
    if (used + Buffer.byteLength(candidate) + Buffer.byteLength(suffix) > maxBytes) {
      const omit = prioritized.length - picked.length;
      if (picked.length && omit > 0) picked.push(`... (+${omit} more)`);
      break;
    }
    picked.push(entry);
    used += Buffer.byteLength(candidate);
  }
  return byteCap(picked.length ? picked.join('\n') : `${prioritized[0].runId} ${prioritized[0].status}/${prioritized[0].health}`, maxBytes);
}
function runSeverityRank(run) {
  if (run.status === 'failed' || (run.status === 'completed' && run.exitCode != null && run.exitCode !== 0)) return 0;
  if (run.status === 'cancelled') return 1;
  if (run.health === 'stalled') return 2;
  if (run.status === 'running' || run.status === 'queued') return 3;
  return 4;
}
export function formatMultiRunJson(runs, { maxBytes = 5999, waitCmd } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  // Tier 1: full structured payload
  let out = JSON.stringify({
    runs: list.map(r => ({
      runId: r.runId, role: r.role, status: r.status, health: r.health,
      exitCode: r.exitCode, error: r.error, verdict: r.verdict,
      resultPath: r.resultPath, eventsPath: r.eventsPath,
    })),
    waitCommand: waitCmd,
  });
  if (Buffer.byteLength(out) <= maxBytes) return out;

  // Tier 2: compact structured payload (byte-capped error/verdict, omit eventsPath)
  out = JSON.stringify({
    runs: list.map(r => ({
      runId: r.runId, role: r.role, status: r.status, health: r.health,
      exitCode: r.exitCode,
      error: r.error ? byteCap(String(r.error), 120) : null,
      verdict: r.verdict ? byteCap(String(r.verdict), 120) : '',
      resultPath: r.resultPath,
    })),
    waitCommand: waitCmd,
  });
  if (Buffer.byteLength(out) <= maxBytes) return out;

  // Tier 3: essential structured payload keeping every run's status and resultPath
  out = JSON.stringify({
    runs: list.map(r => ({
      runId: r.runId, status: r.status, health: r.health, resultPath: r.resultPath,
    })),
  });
  if (Buffer.byteLength(out) <= maxBytes) return out;

  // Tier 4: status summary prioritizing by exit-code severity, packed strictly to maxBytes
  const prioritized = [...list].sort((a, b) => runSeverityRank(a) - runSeverityRank(b));
  const entries = prioritized.map(r => `${r.runId} ${r.status}/${r.health}`);
  const fullSummary = JSON.stringify({ count: list.length, truncated: false, omitted: 0, summary: entries.join('; ') });
  if (Buffer.byteLength(fullSummary) <= maxBytes) return fullSummary;

  const kept = [];
  for (let i = 0; i < entries.length; i++) {
    const next = [...kept, entries[i]];
    const omitted = entries.length - next.length;
    const cand = JSON.stringify({ count: list.length, truncated: omitted > 0, omitted, summary: next.join('; ') });
    if (Buffer.byteLength(cand) > maxBytes) break;
    kept.push(entries[i]);
  }
  const omitted = entries.length - kept.length;
  return JSON.stringify({ count: list.length, truncated: omitted > 0, omitted, summary: kept.join('; ') });
}
