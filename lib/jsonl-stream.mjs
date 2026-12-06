import { StringDecoder } from 'node:string_decoder';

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
export function detectProviderModelError(value) {
  return /(?:model[^\n]*(?:not found|unavailable|does not exist|unknown)|(?:unknown|invalid|unsupported) model|\b(?:401|403|429|503|529)\b|rate.?limit|authentication|unauthorized|invalid api key|no api key|provider[^\n]*(?:unavailable|not found)|overloaded|connection error|econnreset|etimedout)/i.test(value?.message || value || '');
}
export class PiEventTracker {
  timeline = []; activeTools = new Map(); turnCount = 0; toolCount = 0; blocks = new Map(); finalText = ''; partialText = ''; settled = false; aborted = false;
  add(item) {
    this.timeline.push({ ts:item.startedAt ?? item.at ?? Date.now(), label:item.toolName || item.type, detail:item.argsSummary ?? item.reason, ...item });
    if (this.timeline.length > 80) this.timeline.shift();
  }
  consume(e) {
    const at = Date.now();
    switch (e.type) {
      case 'session': this.sessionId = e.id; this.cwd = e.cwd; break;
      case 'turn_start': this.turnCount++; break;
      case 'agent_start': this.settled = false; break;
      case 'tool_execution_start': {
        this.toolCount++; this.lastTool = e.toolName;
        const argsSummary = JSON.stringify(e.args ?? {}).slice(0,300);
        if (e.toolCallId) this.activeTools.set(e.toolCallId, { toolCallId:e.toolCallId, toolName:e.toolName, argsSummary, startedAt:at });
        this.add({ type:e.type, startedAt:at, toolCallId:e.toolCallId, toolName:e.toolName, argsSummary }); break;
      }
      case 'tool_execution_end': {
        if (e.toolCallId) this.activeTools.delete(e.toolCallId);
        const item = this.timeline.findLast(t => t.toolCallId === e.toolCallId);
        if (item) Object.assign(item, { durationMs:e.durationMs ?? at - item.startedAt, isError:!!e.isError, endedAt:at });
        else this.add({ type:e.type, toolName:e.toolName, toolCallId:e.toolCallId, durationMs:e.durationMs, isError:!!e.isError, endedAt:at });
        break;
      }
      case 'message_start': this.blocks.clear(); this.partialText = ''; break;
      case 'message_update': {
        const u = e.assistantMessageEvent;
        if (u && ['text_delta','text_end'].includes(u.type)) {
          const i = u.contentIndex ?? 0;
          this.blocks.set(i, (u.type === 'text_end' ? u.content : (this.blocks.get(i) || '') + u.delta).slice(-8192));
          while (this.blocks.size > 16) this.blocks.delete(this.blocks.keys().next().value);
          this.partialText = [...this.blocks].sort(([a],[b]) => a-b).map(([,v]) => v).join('\n').slice(-8192);
        }
        this.usage = e.usage ?? this.usage; break;
      }
      case 'message_end': if (e.message?.role === 'assistant') {
        this.finalText = extractAssistantText(e.message); this.stopReason = e.message.stopReason;
        this.errorMessage = e.message.errorMessage; this.usage = e.message.usage ?? this.usage;
      } break;
      case 'auto_retry_start': case 'auto_retry_end': case 'compaction_start': case 'compaction_end':
        if (e.type.startsWith('auto_retry')) this.retrying = e.type === 'auto_retry_start';
        this.add({ type:e.type, at, attempt:e.attempt, success:e.success, reason:(e.errorMessage || e.finalError || e.reason || '').slice(0,300) }); break;
      case 'agent_end': this.settled = !e.willRetry; break;
      case 'agent_settled': this.settled = true; this.aborted = !!e.aborted; break;
    }
  }
}
