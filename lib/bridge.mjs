import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function getSharedStateDir(env = process.env, explicitDir = null) {
  return resolve(explicitDir || env.AGY_PI_BRIDGE_STATE_DIR || join(env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity'), 'plugin_state', 'agy-pi-bridge'));
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function writeBridgeInfo(info, env, explicitDir) {
  writeJson(join(getSharedStateDir(env, explicitDir), 'bridge.json'), { host: '127.0.0.1', pid: process.pid, ...info });
}
export function readBridgeInfo(env, explicitDir) {
  try { return JSON.parse(readFileSync(join(getSharedStateDir(env, explicitDir), 'bridge.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return null; throw e; }
}
export function removeBridgeInfo(expectedPid, env, expectedToken, explicitDir) {
  const info = readBridgeInfo(env, explicitDir);
  if (info && info.pid === expectedPid && info.token === expectedToken) rmSync(join(getSharedStateDir(env, explicitDir), 'bridge.json'), { force: true });
}
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export async function readLiveBridgeInfo(env, explicitDir) {
  const info = readBridgeInfo(env, explicitDir);
  if (info?.host !== '127.0.0.1' || !Number.isInteger(info.port) || !info.token || !pidAlive(info.pid)) return null;
  try {
    const health = await callSidecarBridge('/api/health', undefined, { info, timeoutMs: 500 });
    return health.ok && health.pid === info.pid ? info : null;
  } catch { return null; }
}
export async function callSidecarBridge(path, body, { method, env, info, timeoutMs = 150000 } = {}) {
  info ??= await readLiveBridgeInfo(env);
  if (!info) throw new Error('No live Pi bridge');
  const get = method === 'GET' || body === undefined;
  const response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
    method: get ? 'GET' : (method || 'POST'), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'X-Sidecar-Token': info.token, 'X-Bridge-Client': 'mcp', 'Content-Type': 'application/json' },
    body: get ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || response.statusText), { status: response.status });
  return data;
}
