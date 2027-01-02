import { StringDecoder } from 'node:string_decoder';
import { extractImageCandidates, truncateText } from './format.mjs';

const DIRECT_IMAGE_PATH_RE = /\.(?:png|jpe?g|webp)$/i;
const PATH_ARG_KEY_RE = /^(?:path|paths|file|files|filePath|output|outputPath|outPath|target|dest|destination|screenshot|screenshotPath|image|imagePath)$/i;
const SKIP_ARG_KEY_RE = /^(?:content|text|newText|oldText|replacement|code|patch|diff|body|data|base64|bytes)$/i;
function collectObservedImages(value, out, { key = '', depth = 0 } = {}) {
  if (depth > 4 || out.size >= 64 || value == null) return;
  if (typeof value === 'string') {
    if (SKIP_ARG_KEY_RE.test(key)) return;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 16384) return;
    if (PATH_ARG_KEY_RE.test(key) && DIRECT_IMAGE_PATH_RE.test(trimmed) && !/[\r\n;&|><]/.test(trimmed)) {
      for (const p of extractImageCandidates('`' + trimmed + '`')) {
        if (out.size < 64) out.add(p);
      }
      return;
    }
    for (const p of extractImageCandidates(value)) {
      if (out.size < 64) out.add(p);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectObservedImages(item, out, { key, depth: depth + 1 });
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectObservedImages(v, out, { key: k, depth: depth + 1 });
  }
}
function collectToolResultImages(result, out) {
  if (!result || out.size >= 64) return;
  if (typeof result === 'string') {
    if (result.length <= 8192) for (const p of extractImageCandidates(result)) if (out.size < 64) out.add(p);
    return;
  }
  if (typeof result !== 'object') return;
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.length <= 8192) {
        for (const p of extractImageCandidates(block.text)) if (out.size < 64) out.add(p);
      }
    }
  }
  for (const [k, v] of Object.entries(result)) {
    if (PATH_ARG_KEY_RE.test(k)) collectObservedImages(v, out, { key: k, depth: 1 });
  }
  if (result.details && typeof result.details === 'object' && !Array.isArray(result.details)) {
    for (const [k, v] of Object.entries(result.details)) {
      if (PATH_ARG_KEY_RE.test(k)) collectObservedImages(v, out, { key: k, depth: 1 });
    }
  }
}
function summarizeProgress(toolName, args) {
  if (!args || typeof args !== 'object') return '';
  if (toolName === 'desk_progress') {
    const pct = args.percent != null ? `${args.percent}%` : '';
    return [pct, args.title, args.note].filter(Boolean).join(' — ');
  }
  if (toolName === 'todo' && args.action !== 'list') {
    const text = args.description || args.subject || (Array.isArray(args.tasks) ? args.tasks.map(t => t?.subject).filter(Boolean).join('; ') : '');
    if (text) return [args.status, text].filter(Boolean).join(': ');
  }
  return '';
}

export class JsonlLineSplitter {
  decoder = new StringDecoder('utf8');
  pending = '';
  constructor(onLine) { this.onLine = onLine; }
  write(chunk) {
    const lines = this.decoder.write(chunk).split('\n');
    if (lines.length === 1) { this.pending += lines[0]; return; }
    lines[0] = this.pending + lines[0]; this.pending = lines.pop();
    for (const line of lines) this.onLine(line.replace(/\r$/, ''));
  }
  end() {
    this.pending += this.decoder.end();
    if (this.pending) this.onLine(this.pending.replace(/\r$/, ''));
    this.pending = '';
  }
}
export function extractAssistantText(message) {
  if (message?.role !== 'assistant') return '';
  return typeof message.content === 'string' ? message.content : (message.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
}
const LOCAL_TRANSPORT_ERROR_RE = /(?:connection error|connection timed out|client network socket disconnected|before secure tls connection|\beconnreset\b|\betimedout\b|\beconnrefused\b|\beai_again\b|\benetunreach\b|\behostunreach\b|\bund_err_connect_timeout\b|\bund_err_headers_timeout\b|\bund_err_body_timeout\b|\bund_err_socket\b|socket hang up|\bfetch failed\b|\bnetworkerror\b|network(?:\s+socket)?\s+(?:error|timeout|reset|disconnected))/i;
const UPSTREAM_TRANSIENT_ERROR_RE = /(?:(?<![:./-])\b(?:502|503|504)\b(?![:.]\d)|bad gateway|gateway timeout|service unavailable|\ban internal error occurred\b)/i;

export function detectTransientNetworkError(value) {
  const text = String(value?.message ?? value ?? '');
  return LOCAL_TRANSPORT_ERROR_RE.test(text) || UPSTREAM_TRANSIENT_ERROR_RE.test(text);
}
export function detectProviderModelError(value) {
  const text = String(value?.message ?? value ?? '');
  // Pure local network/transport failures (even when mentioning auth endpoints or stack line numbers)
  // must stay on the primary model rather than triggering cross-model downgrade.
  if (LOCAL_TRANSPORT_ERROR_RE.test(text) && !UPSTREAM_TRANSIENT_ERROR_RE.test(text)) return false;
  return /(?:model[^\n]{0,80}(?:not found|unavailable|no longer available|not available|does not exist|unknown|deprecated|retired|disabled)|(?:unknown|invalid|unsupported) model|(?<![:./-])\b(?:401|403|429|503|529)\b(?![:.]\d)|rate[\s_-]?limit|usage[\s_-]?limit|\binsufficient_quota\b|\b(?:api|account|plan|token|request|billing|usage|subscription|sharing|monthly|daily|weekly)\s+quota\s*(?:exceeded|reached|limit|exhausted|depleted)\b|reached[^\n]{0,60}\b(?:usage|rate|plan|subscription|sharing|billing|api|daily|weekly|monthly)\s+limit\b|credit balance|billing[^\n]{0,30}(?:limit|hard limit|required|inactive)|(?:authentication\s+(?:failed|error|required|invalid|expired)|failed to authenticate|invalid authentication)|unauthorized|invalid api key|no api key|provider[^\n]{0,60}(?:unavailable|not found)|overloaded|\ban internal error occurred\b|service unavailable)/i.test(text);
}
const MAX_FULL_STREAM_CHARS = 512 * 1024;
const MAX_FULL_STREAM_BLOCKS = 64;
export class PiEventTracker {
  timeline = []; activeTools = new Map(); observedImages = new Set(); turnCount = 0; toolCount = 0; blocks = new Map(); fullBlocks = new Map(); seenBlockLens = new Map(); fullStreamChars = 0; finalText = ''; partialText = ''; lastAssistantText = ''; lastProgress = ''; isStreaming = false; awaitingAssistant = false; hadForwardProgress = false; hasToolCallInTurn = false; lastTextDeltaAt = 0; finalMessageEndedAt = 0; settledAt = 0; settled = false; aborted = false; retrying = false; consecutiveRetries = 0; retryAttempt = 0; retryMaxAttempts = 0; retrySinceAt = 0; lastRetryError = '';
  get fullPartialText() {
    if (!this.fullBlocks.size) return '';
    return [...this.fullBlocks].sort(([a],[b]) => a-b).map(([,v]) => v).join('\n');
  }
  #clearRetry() {
    this.retrying = false;
    this.consecutiveRetries = 0;
    this.retryAttempt = 0;
    this.retryMaxAttempts = 0;
    this.retrySinceAt = 0;
    this.lastRetryError = '';
  }
  carryOverFrom(prev, { timelineOnly = false } = {}) {
    if (!prev) return;
    this.timeline = Array.isArray(prev.timeline) ? [...prev.timeline] : [];
    if (timelineOnly) return;
    this.turnCount = prev.turnCount || 0;
    this.toolCount = prev.toolCount || 0;
    this.lastTool = prev.lastTool || null;
    this.lastProgress = prev.lastProgress || '';
    this.lastAssistantText = prev.lastAssistantText || '';
    this.sessionId = prev.sessionId || null;
    this.cwd = prev.cwd || null;
    this.observedImages = new Set(prev.observedImages || []);
    this.usage = prev.usage ?? undefined;
  }
  add(item) {
    this.timeline.push({ ts:item.startedAt ?? item.at ?? Date.now(), label:item.toolName || item.type, detail:item.argsSummary ?? item.reason, ...item });
    if (this.timeline.length > 120) this.timeline.shift();
  }
  consume(e) {
    const at = Date.now();
    switch (e.type) {
      case 'session': this.sessionId = e.id; this.cwd = e.cwd; break;
      case 'turn_start':
        this.turnCount++;
        this.awaitingAssistant = true;
        this.hasToolCallInTurn = false;
        this.finalMessageEndedAt = 0;
        this.settled = false;
        this.settledAt = 0;
        break;
      case 'agent_start': this.settled = false; this.settledAt = 0; break;
      case 'tool_execution_start': {
        this.#clearRetry();
        this.awaitingAssistant = false;
        this.hadForwardProgress = true;
        this.toolCount++; this.lastTool = e.toolName;
        this.hasToolCallInTurn = true;
        this.lastTextDeltaAt = 0;
        this.finalMessageEndedAt = 0;
        const argsSummary = JSON.stringify(e.args ?? {}).slice(0,300);
        const command = typeof e.args?.command === 'string' ? e.args.command.slice(0, 2000) : '';
        collectObservedImages(e.args, this.observedImages);
        const prog = summarizeProgress(e.toolName, e.args);
        if (prog) this.lastProgress = prog.slice(0, 300);
        if (e.toolCallId) this.activeTools.set(e.toolCallId, { toolCallId:e.toolCallId, toolName:e.toolName, argsSummary, command, startedAt:at });
        this.add({ type:e.type, startedAt:at, toolCallId:e.toolCallId, toolName:e.toolName, argsSummary }); break;
      }
      case 'tool_execution_end': {
        this.#clearRetry();
        this.hadForwardProgress = true;
        if (e.toolCallId) this.activeTools.delete(e.toolCallId);
        if (!e.isError) collectToolResultImages(e.result, this.observedImages);
        const item = this.timeline.findLast(t => t.toolCallId === e.toolCallId);
        if (item) Object.assign(item, { durationMs:e.durationMs ?? at - item.startedAt, isError:!!e.isError, endedAt:at });
        else this.add({ type:e.type, toolName:e.toolName, toolCallId:e.toolCallId, durationMs:e.durationMs, isError:!!e.isError, endedAt:at });
        break;
      }
      case 'message_start':
        if (!e.message?.role || e.message.role === 'assistant') {
          this.blocks.clear(); this.fullBlocks.clear(); this.seenBlockLens.clear(); this.fullStreamChars = 0;
          this.partialText = '';
          this.isStreaming = true;
          this.awaitingAssistant = true;
          this.hasToolCallInTurn = false;
          this.lastTextDeltaAt = 0;
          this.finalMessageEndedAt = 0;
        }
        break;
      case 'message_update': {
        const u = e.assistantMessageEvent;
        if (u && ['thinking_delta','thinking_end'].includes(u.type)) {
          const hasThinking = (u.type === 'thinking_delta' && typeof u.delta === 'string' && u.delta.length > 0)
            || (u.type === 'thinking_end' && typeof u.content === 'string' && u.content.length > 0);
          if (hasThinking) { this.#clearRetry(); this.hadForwardProgress = true; }
        } else if (u && ['toolcall_start','toolcall_delta','toolcall_end'].includes(u.type)) {
          this.#clearRetry();
          this.hadForwardProgress = true;
          this.hasToolCallInTurn = true;
          this.lastTextDeltaAt = 0;
        } else if (u && ['text_delta','text_end'].includes(u.type)) {
          this.isStreaming = true;
          const i = u.contentIndex ?? 0;
          const prevFull = this.fullBlocks.get(i) || '';
          const prevSeen = this.seenBlockLens.get(i) || 0;
          if (u.type === 'text_delta') {
            const delta = typeof u.delta === 'string' ? u.delta : '';
            if (delta) {
              this.#clearRetry();
              this.hadForwardProgress = true;
              this.lastTextDeltaAt = at;
              this.seenBlockLens.set(i, prevSeen + delta.length);
              this.blocks.set(i, ((this.blocks.get(i) || '') + delta).slice(-8192));
              while (this.blocks.size > 16) this.blocks.delete(this.blocks.keys().next().value);
              this.partialText = [...this.blocks].sort(([a],[b]) => a-b).map(([,v]) => v).join('\n').slice(-8192);
              const remaining = MAX_FULL_STREAM_CHARS - this.fullStreamChars;
              if (remaining > 0 && (this.fullBlocks.has(i) || this.fullBlocks.size < MAX_FULL_STREAM_BLOCKS)) {
                const add = delta.slice(0, remaining);
                this.fullBlocks.set(i, prevFull + add);
                this.fullStreamChars += add.length;
              }
            }
          } else if (typeof u.content === 'string') {
            if (u.content.length > prevSeen) {
              this.#clearRetry();
              this.hadForwardProgress = true;
              this.lastTextDeltaAt = at;
              this.seenBlockLens.set(i, u.content.length);
            }
            this.blocks.set(i, u.content.slice(-8192));
            while (this.blocks.size > 16) this.blocks.delete(this.blocks.keys().next().value);
            this.partialText = [...this.blocks].sort(([a],[b]) => a-b).map(([,v]) => v).join('\n').slice(-8192);
            if (this.fullBlocks.has(i) || this.fullBlocks.size < MAX_FULL_STREAM_BLOCKS) {
              const budget = Math.max(0, MAX_FULL_STREAM_CHARS - (this.fullStreamChars - prevFull.length));
              const nextFull = u.content.slice(0, budget);
              this.fullBlocks.set(i, nextFull);
              this.fullStreamChars = this.fullStreamChars - prevFull.length + nextFull.length;
            }
          }
        }
        this.usage = e.usage ?? this.usage; break;
      }
      case 'message_end': if (e.message?.role === 'assistant') {
        this.isStreaming = false;
        this.awaitingAssistant = false;
        this.lastTextDeltaAt = 0;
        if (Array.isArray(e.message.content) && e.message.content.some(b => b?.type === 'toolCall')) {
          this.hasToolCallInTurn = true;
        }
        const text = extractAssistantText(e.message);
        this.finalText = text;
        this.blocks.clear(); this.fullBlocks.clear(); this.seenBlockLens.clear(); this.fullStreamChars = 0;
        this.partialText = '';
        if (text.trim()) {
          const trimmed = text.trim();
          this.lastAssistantText = text;
          this.add({ type: 'assistant_message', at, label: 'assistant', detail: truncateText(trimmed, 1200), truncated: trimmed.length > 1200 });
        }
        this.stopReason = e.message.stopReason;
        if (this.stopReason !== 'error' && this.stopReason !== 'aborted' && (text.trim() || this.hasToolCallInTurn)) {
          this.#clearRetry();
          this.hadForwardProgress = true;
        }
        if (this.stopReason === 'stop' && !this.hasToolCallInTurn) this.finalMessageEndedAt = at;
        this.errorMessage = e.message.errorMessage; this.usage = e.message.usage ?? this.usage;
      } break;
      case 'auto_retry_start': {
        this.retrying = true;
        this.consecutiveRetries++;
        this.retryAttempt = Number.isFinite(e.attempt) && e.attempt > 0 ? e.attempt : this.consecutiveRetries;
        if (Number.isFinite(e.maxAttempts) && e.maxAttempts > 0) this.retryMaxAttempts = e.maxAttempts;
        if (!this.retrySinceAt) this.retrySinceAt = at;
        this.lastRetryError = String(e.errorMessage || e.finalError || e.reason || '').slice(0, 300);
        this.add({ type: e.type, at, attempt: this.retryAttempt, maxAttempts: this.retryMaxAttempts || undefined, reason: this.lastRetryError });
        break;
      }
      case 'auto_retry_end': {
        this.retrying = false;
        const reason = String(e.errorMessage || e.finalError || e.reason || '').slice(0, 300);
        if (e.success) this.#clearRetry();
        else if (reason) this.lastRetryError = reason;
        this.add({ type: e.type, at, attempt: e.attempt, success: e.success, reason });
        break;
      }
      case 'compaction_start': case 'compaction_end':
        this.add({ type:e.type, at, reason:(e.reason || '').slice(0,300) }); break;
      case 'agent_end':
        this.isStreaming = false; this.awaitingAssistant = false; this.lastTextDeltaAt = 0;
        this.settled = !e.willRetry;
        break;
      case 'agent_settled':
        this.isStreaming = false; this.awaitingAssistant = false; this.lastTextDeltaAt = 0;
        this.settled = true;
        this.aborted = !!e.aborted;
        if (!this.aborted) this.settledAt = at;
        break;
    }
  }
}
