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
export function formatRunSummaryText(run, { maxChars = 6000, waitCmd } = {}) {
  const body = run.excerpt || run.partialText;
  const showVerdict = run.verdict && !(body && body.trimStart().startsWith(run.verdict));
  const lines = [`${run.runId} | ${run.role} | ${run.model || 'Pi default'} | ${run.status}/${run.health}`, `${((run.durationMs ?? (Date.now()-run.startedAt))/1000).toFixed(1)}s, ${run.turnCount || 0} turns, ${run.toolCount || 0} tools`, `Result: ${run.resultPath}`, `Events: ${run.eventsPath}`, waitCmd, run.error, showVerdict ? run.verdict : '',
    run.changedFiles?.length && `Changed: ${run.changedFiles.join(', ')}`, run.screenshotPaths?.length && `Images: ${run.screenshotPaths.join(', ')}`, body && body !== run.error ? body : ''];
  return byteCap(truncateText(lines.filter(Boolean).join('\n'),maxChars),8000);
}
