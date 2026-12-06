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
export function extractHighlights(text = '') {
  const lines = text.split('\n');
  const findings = lines.filter(l => /\bP[01]\b/.test(l));
  const screenshotPaths = Array.from(text.matchAll(/(?:`([^`\n]+?\.(?:png|jpe?g|webp))`|\]\(([^)\n]+?\.(?:png|jpe?g|webp))\)|([^\s`"'()<>]+\.(?:png|jpe?g|webp))\b)/gi), m => m[1] || m[2] || m[3]);
  return { verdict:lines.find(l => /^\s*(?:\*\*)?Verdict:/i.test(l))?.trim() || '', findings, findingCount:findings.length, screenshotPaths:[...new Set(screenshotPaths)] };
}
function formatDiagnostics(run) {
  const isStalled = run.health === 'stalled';
  const isFailed = run.status === 'failed';
  if (!isStalled && !isFailed) return [];
  const diag = [];
  if (isStalled && run.lastActivityAt) {
    const idleSec = Math.max(0, Math.round((Date.now() - run.lastActivityAt) / 1000));
    diag.push(`Idle: ${idleSec}s since last event (process kept alive; cancel via pi_cancel or keep waiting)`);
  }
  if (run.processTree) {
    const pt = run.processTree;
    const kids = (pt.activeChildren || []).slice(0, 4).map(c => `${c.command}(${c.cpu}%)`).join(', ');
    const daemons = (pt.externalBuildDaemons || []).slice(0, 3).map(d => `${d.command}(${d.cpu}%)`).join(', ');
    diag.push(`ProcessTree: alive=${pt.alive}, totalCpu=${Number(pt.totalCpu || 0).toFixed(1)}%, children=${pt.childCount || 0}${kids ? ` [${kids}]` : ''}${daemons ? `, daemons=[${daemons}]` : ''}`);
  }
  const recent = (run.timeline || []).slice(-3).map(ev => {
    const name = ev.toolName || ev.label || ev.type;
    const dur = ev.durationMs != null ? ` (${ev.durationMs}ms)` : '';
    const err = ev.isError ? ' [error]' : '';
    return `${name}${dur}${err}`;
  });
  if (recent.length) diag.push(`Recent tools: ${recent.join(' -> ')}`);
  if (isFailed && run.stderrTail) {
    const tail = run.stderrTail.trim();
    if (tail && (!run.error || !run.error.includes(tail.slice(-80)))) {
      diag.push(`Stderr tail: ${truncateText(tail.slice(-300), 300)}`);
    }
  }
  return diag;
}
export function formatRunSummaryText(run, { maxChars = 6000, waitCmd } = {}) {
  const body = run.excerpt || run.partialText;
  const showVerdict = run.verdict && !(body && body.trimStart().startsWith(run.verdict));
  const diag = formatDiagnostics(run);
  const lines = [
    `${run.runId} | ${run.role} | ${run.model || 'Pi default'} | ${run.status}/${run.health}`,
    `${((run.durationMs ?? (Date.now()-run.startedAt))/1000).toFixed(1)}s, ${run.turnCount || 0} turns, ${run.toolCount || 0} tools${run.sessionId ? `, session=${run.sessionId}` : ''}`,
    `Result: ${run.resultPath}`,
    `Events: ${run.eventsPath}`,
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
