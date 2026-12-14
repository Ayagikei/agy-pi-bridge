import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getSharedStateDir, writeJson } from './bridge.mjs';

const defaults = {
  label: '', description: '', category: 'custom', model: '', thinking: '', fallbackModel: '', sessionMode: 'ephemeral',
  codexFastMode: 'inherit', readOnly: true, allowMcp: false, allowedMcpServers: [], allowSubagents: false, excludeTools: [], requireDeviceSerial: false,
  syncWaitSec: 90, idleTimeoutSec: 240, softTimeoutSec: 480, hardTimeoutSec: 900, systemPromptAppend: '', contractHint: '',
};
const definitions = [
  ['explore_fast', 'Locate the relevant files and entry points.', 90,180,300,600],
  ['explore_broad', 'Map callers, dependencies, and tests across the workspace.', 110,240,420,900],
  ['explore_deep', 'Trace behavior and explain it with source evidence.', 120,240,480,1200],
  ['implement_logic', 'Implement a bounded logic change and verify observable behavior.', 90,240,600,1800],
  ['implement_complex', 'Integrate a change across modules and run affected tests.', 90,300,720,2400],
  ['implement_hard', 'Resolve a difficult implementation problem; verify risky boundaries.', 90,300,900,2700],
  ['review_routine', 'Review the diff for concrete regressions.', 120,240,480,900],
  ['review_deep', 'Trace high-impact failure paths and prioritize evidenced findings.', 120,300,600,1200],
  ['accept_mobile', 'Validate the requested flow on the assigned device.', 60,240,720,2400],
  ['accept_orchestrator', 'Coordinate acceptance checks with distinct device assignments.', 60,300,900,3000],
];
export const BUILTIN_ROLES = definitions.map(([id, description, syncWaitSec, idleTimeoutSec, softTimeoutSec, hardTimeoutSec]) => {
  const category = id.split('_')[0], readOnly = ['review','explore'].includes(category);
  return { ...defaults, id, label: id.replace('_', ' '), description, category, readOnly, allowMcp: !readOnly, allowedMcpServers: [], syncWaitSec, idleTimeoutSec, softTimeoutSec, hardTimeoutSec,
    allowSubagents: id === 'accept_orchestrator', requireDeviceSerial: id === 'accept_mobile',
    sessionMode: ['explore_fast','explore_broad'].includes(id) ? 'ephemeral' : 'persistent', excludeTools: category === 'accept' ? ['edit','write'] : [],
    systemPromptAppend: `${description} ${category === 'implement' ? 'Stay within the requested files; do not commit or push.' : 'Do not modify repository files, including via shell or delegated work.'}`,
    contractHint: category === 'accept' ? 'Report a verdict, device, and evidence paths.' : category === 'review' ? 'Report a verdict and prioritized findings with file references.' : 'Summarize findings or changes, evidence, and remaining uncertainty.',
  };
});
const builtins = new Map(BUILTIN_ROLES.map(r => [r.id, r]));
export const invalid = message => Object.assign(new Error(message), { status: 400 });
export function normalizeMcpServerList(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || !list.every(v => typeof v === 'string')) throw invalid('Invalid allowedMcpServers');
  return [...new Set(list.map(v => v.trim()).filter(Boolean))];
}
export function resolveMcpPolicy(role, override = {}) {
  const hasOverrideServers = override.allowedMcpServers !== undefined;
  const servers = hasOverrideServers
    ? normalizeMcpServerList(override.allowedMcpServers)
    : normalizeMcpServerList(role?.allowedMcpServers);
  let allowMcp;
  if (override.allowMcp !== undefined) {
    if (typeof override.allowMcp !== 'boolean') throw invalid('Invalid allowMcp');
    allowMcp = override.allowMcp;
  } else if (hasOverrideServers && servers.length > 0) {
    allowMcp = true;
  } else if (role?.allowMcp !== undefined) {
    allowMcp = Boolean(role.allowMcp);
  } else {
    allowMcp = !role?.readOnly || servers.length > 0;
  }
  return { allowMcp, allowedMcpServers: allowMcp ? servers : [] };
}
export function computeEffectiveExcludeTools(role, override = {}) {
  const { allowMcp } = resolveMcpPolicy(role, override);
  const readOnlyExcludes = role.readOnly
    ? (allowMcp ? ['edit','write','bash','codemode','mcp__node_repl','mcp__node_repl__*'] : ['edit','write','bash','codemode','mcp','mcp__*'])
    : (!allowMcp ? ['codemode','mcp','mcp__*'] : []);
  return [...new Set([...(role.excludeTools || []), ...readOnlyExcludes, ...(!role.allowSubagents ? ['subagent','subagent_wait'] : [])])];
}
export const thinkingLevels = ['', 'off','minimal','low','medium','high','xhigh','max'];
function validated(input) {
  if (!input || typeof input.id !== 'string' || !input.id.trim()) throw invalid('A role id is required');
  const profile = { id: input.id };
  for (const [key, sample] of Object.entries(defaults)) {
    if (!(key in input)) continue;
    let value = input[key];
    const valid = Array.isArray(sample) ? Array.isArray(value) && value.every(v => typeof v === 'string') : typeof value === typeof sample;
    if (!valid) throw invalid(`Invalid ${key}`);
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || (key !== 'syncWaitSec' && value < 0)) throw invalid(`Invalid ${key}`);
      if (key === 'syncWaitSec') value = Math.min(140, Math.max(0, value));
    }
    const choices = { thinking: thinkingLevels, codexFastMode: ['inherit','on','off'], category: ['explore','implement','review','accept','custom'], sessionMode: ['ephemeral','persistent'] }[key];
    if (choices && !choices.includes(value)) throw invalid(`Invalid ${key}`);
    if (key === 'allowedMcpServers') value = normalizeMcpServerList(value);
    profile[key] = value;
  }
  if (profile.allowMcp === false) profile.allowedMcpServers = [];
  else if (profile.allowedMcpServers?.length && profile.allowMcp === undefined) profile.allowMcp = true;
  return profile;
}
export class RoleRegistry {
  constructor(options = {}) { this.path = join(typeof options === 'string' ? options : options.stateDir || getSharedStateDir(), 'profiles.json'); }
  #rows() {
    const stat = statSync(this.path, { throwIfNoEntry: false, bigint: true });
    const stamp = stat && `${stat.ino}:${stat.mtimeNs}`;
    if (!this.rows || stamp !== this.stamp) {
      this.rows = new Map((stat ? JSON.parse(readFileSync(this.path, 'utf8')) : []).map(p => [p.id, validated(p)]));
      this.stamp = stamp;
    }
    return this.rows;
  }
  #save(rows) { writeJson(this.path, [...rows.values()]); this.rows = null; }
  list() {
    const rows = this.#rows();
    return [...builtins.keys(), ...[...rows.keys()].filter(id => !builtins.has(id)).sort()].map(id => this.get(id));
  }
  get(id) {
    const base = builtins.get(id), override = this.#rows().get(id);
    if (!base && !override) return null;
    const merged = { ...defaults, label: id, ...base, ...override, builtin: !!base, overridden: !!base && !!override };
    const hasExplicitMcp = Boolean(override && ('allowMcp' in override || override.allowedMcpServers?.length));
    if (!hasExplicitMcp && ((!base && override) || (override && 'readOnly' in override))) {
      merged.allowMcp = !merged.readOnly;
    }
    if (merged.allowMcp === false) merged.allowedMcpServers = [];
    return structuredClone(merged);
  }
  upsert(profile) { this.importProfiles([profile]); return this.get(profile.id); }
  delete(id) {
    if (builtins.has(id)) throw invalid('Use reset for a built-in role');
    const rows = new Map(this.#rows()); rows.delete(id); this.#save(rows);
  }
  reset(id, { includeCustom = false } = {}) {
    const rows = new Map(this.#rows());
    if (id != null && !builtins.has(id) && !includeCustom) throw invalid('Reset expects a built-in role id');
    for (const key of rows.keys()) if ((!id || key === id) && (includeCustom || builtins.has(key))) rows.delete(key);
    this.#save(rows); return this.list();
  }
  importProfiles(profiles, { mode = 'merge' } = {}) {
    if (!['merge','replace'].includes(mode) || !profiles || typeof profiles !== 'object') throw invalid('Expected profiles array or map and merge/replace mode');
    const rows = mode === 'replace' ? new Map() : new Map(this.#rows());
    for (const p of Array.isArray(profiles) ? profiles : Object.entries(profiles).map(([id,p]) => ({ ...p,id }))) {
      const patch = validated(p); rows.set(patch.id, { ...rows.get(patch.id), ...patch });
    }
    this.#save(rows); return this.list();
  }
}
const modelCache = new Map();
export async function listAvailableModels({ piBin = process.env.AGY_PI_BIN || 'pi', force = false, provider = '', query = '', timeoutMs = 20000 } = {}) {
  const previous = modelCache.get(piBin);
  let entry = previous;
  let error = null;
  if (force || !entry || Date.now() - entry.cachedAt >= 60000) {
    let models = [];
    try {
      const { stdout } = await promisify(execFile)(piBin, ['--offline', '--list-models'], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
      for (const line of stdout.replace(/\x1b\[[0-9;]*m/g,'').split('\n')) {
        const [prov, model] = line.trim().split(/\s+/);
        if (!prov || /^provider$/i.test(prov) || /^[-─]+$/.test(prov)) continue;
        if (prov.includes('/')) models.push(prov);
        else if (model && /^[\w.-]+$/.test(prov) && !line.includes(': ')) models.push(`${prov}/${model}`);
      }
      models = [...new Set(models)];
      entry = { models, cachedAt: Date.now(), error: null };
      modelCache.set(piBin, entry);
    } catch (e) {
      const stderr = String(e.stderr || '').trim().slice(-300);
      const reason = e.killed || e.signal === 'SIGTERM' ? `timed out after ${timeoutMs}ms` : (e.message || 'failed');
      error = stderr ? `pi --list-models ${reason}: ${stderr}` : `pi --list-models ${reason}`;
      // Do NOT poison the cache with transient errors; reuse prior successful list if available.
      if (!entry) entry = { models: [], cachedAt: 0, error };
    }
  }
  const provFilter = String(provider || '').trim().toLowerCase();
  const qFilter = String(query || '').trim().toLowerCase();
  const filtered = entry.models.filter(m => {
    const lower = m.toLowerCase();
    if (provFilter) {
      const p = lower.split('/')[0];
      if (p !== provFilter && !p.startsWith(provFilter)) return false;
    }
    if (qFilter && !lower.includes(qFilter)) return false;
    return true;
  });
  const providers = {};
  for (const m of entry.models) {
    const p = m.split('/')[0] || 'other';
    providers[p] = (providers[p] || 0) + 1;
  }
  return {
    models: filtered,
    totalCount: entry.models.length,
    filteredCount: filtered.length,
    providers,
    cachedAt: entry.cachedAt,
    error: entry.models.length ? null : (error || entry.error),
    warning: entry.models.length && error ? `Using cached models (${error})` : null,
  };
}
export function formatModelListText(data, { provider = '', query = '' } = {}) {
  if (data.error) return data.error;
  if (!data.models.length) {
    const provList = Object.entries(data.providers || {}).map(([k, v]) => `${k}(${v})`).join(', ');
    return `No models matched${provider ? ` provider="${provider}"` : ''}${query ? ` query="${query}"` : ''}. Available providers: ${provList || 'none'}`;
  }
  const hasFilter = Boolean(provider || query);
  const joined = data.models.join('\n');
  if (hasFilter || Buffer.byteLength(joined) <= 3200) return joined;
  // Group by provider so no single large provider crowds out others within MCP's 8KB cap.
  const grouped = new Map();
  for (const m of data.models) {
    const p = m.split('/')[0] || 'other';
    if (!grouped.has(p)) grouped.set(p, []);
    grouped.get(p).push(m);
  }
  const lines = [`Total: ${data.totalCount} models across ${grouped.size} providers (pass provider="..." or query="..." to see full filtered list):`];
  for (const [p, list] of grouped) {
    const sample = list.slice(0, 6).join(', ');
    lines.push(`- ${p} (${list.length}): ${sample}${list.length > 6 ? `, … (+${list.length - 6} more)` : ''}`);
  }
  return lines.join('\n');
}
