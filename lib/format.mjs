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
  const cleanStderr = stripBenignStderr(stderrTail, { isResumed: Boolean(run?.resumedFrom) });
  if (cleanStderr && (!reason || !reason.includes(cleanStderr.slice(-80)))) {
    lines.push('', '## Stderr', truncateText(cleanStderr.slice(-1000), 1000));
  }
  return lines.join('\n');
}
function formatDiagnostics(run) {
  const isStalled = run.health === 'stalled';
  const isSettling = run.status === 'running' && Boolean(run.settled);
  const isFailed = run.status === 'failed';
  if (!isStalled && !isSettling && !isFailed) return [];
  const diag = [];
  if (isSettling) {
    diag.push('Settling: run finished; waiting for Pi process cleanup');
  }
  if (isStalled && run.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((Date.now() - run.lastActivityAt) / 1000));
    diag.push(`Idle: ${idleSec}s since last event (process kept alive; cancel via pi_cancel or keep waiting)`);
  }
  if ((isStalled || isFailed) && run.processTree) {
    const pt = run.processTree;
    const kids = (pt.activeChildren || []).slice(0, 4).map(c => `${c.command}(${c.cpu}%)`).join(', ');
    const daemons = (pt.externalBuildDaemons || []).slice(0, 3).map(d => `${d.command}(${d.cpu}%)`).join(', ');
    diag.push(`ProcessTree: alive=${pt.alive}, totalCpu=${Number(pt.totalCpu || 0).toFixed(1)}%, children=${pt.childCount || 0}${kids ? ` [${kids}]` : ''}${daemons ? `, daemons=[${daemons}]` : ''}`);
  }
  const recent = (run.timeline || []).filter(ev => ev.type !== 'assistant_message').slice(-3).map(ev => {
    const name = ev.toolName || ev.label || ev.type;
    const dur = ev.durationMs != null ? ` (${ev.durationMs}ms)` : '';
    const err = ev.isError ? ' [error]' : '';
    return `${name}${dur}${err}`;
  });
  if ((isStalled || isFailed) && recent.length) diag.push(`Recent tools: ${recent.join(' -> ')}`);
  if (isFailed && run.stderrTail) {
    const tail = stripBenignStderr(run.stderrTail, { isResumed: Boolean(run.resumedFrom) });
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
  if (run.lastTool) parts.push(`last=${run.lastTool}`);
  if (isActive && run.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((Date.now() - run.lastActivityAt) / 1000));
    if (idleSec >= 15) parts.push(`idle=${idleSec}s`);
  }
  if (run.softTimeoutExceeded && isActive) parts.push('soft-timeout');
  if (isActive && run.settled) parts.push('settling');
  if (run.processTree && isActive && (run.processTree.childCount > 0 || run.health !== 'healthy')) {
    parts.push(`children=${run.processTree.childCount || 0} cpu=${Number(run.processTree.totalCpu || 0).toFixed(1)}%`);
  }
  if (run.label) parts.push(`label=${truncateText(String(run.label), 48)}`);
  if (run.lastProgress) parts.push(`progress=${truncateText(String(run.lastProgress).replace(/\s+/g, ' '), 120)}`);
  return parts.join(' | ');
}
export function formatRunSummaryText(run, { maxChars = 6000, waitCmd } = {}) {
  const body = run.excerpt || run.partialText || run.summary;
  const showVerdict = run.verdict && !(body && body.trimStart().startsWith(run.verdict));
  const diag = formatDiagnostics(run);
  const lines = [
    `${run.runId} | ${run.role} | ${run.model || 'Pi default'} | ${run.status}/${run.health}`,
    `${((run.durationMs ?? (Date.now()-run.startedAt))/1000).toFixed(1)}s, ${run.turnCount || 0} turns, ${run.toolCount || 0} tools${run.sessionId ? `, session=${run.sessionId}` : ''}`,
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
