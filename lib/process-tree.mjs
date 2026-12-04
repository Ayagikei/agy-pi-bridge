import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive } from './bridge.mjs';

async function processes(pid) {
  if (process.platform === 'win32') return [];
  const { stdout } = await promisify(execFile)('ps', ['-eo','pid=,ppid=,pcpu=,state=,comm='], { timeout:1000 });
  const children = new Map(); let root;
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m || m[4].startsWith('Z')) continue;
    const row = { pid:+m[1], cpu:+m[3], state:m[4], command:m[5] };
    if (row.pid === pid) root = row;
    if (!children.has(+m[2])) children.set(+m[2], []);
    children.get(+m[2]).push(row);
  }
  if (!root) return [];
  const tree = [root]; for (const row of tree) tree.push(...(children.get(row.pid) || []));
  return tree;
}
export async function inspectProcessTree(rootPid) {
  const [root, ...children] = await processes(rootPid).catch(() => []);
  const rootCpu = root?.cpu || 0, descendantCpu = children.reduce((sum,c) => sum+c.cpu,0);
  return { alive:!!root || pidAlive(rootPid), rootCpu, descendantCpu, totalCpu:rootCpu+descendantCpu, childCount:children.length, activeChildren:children.filter(c => c.cpu > 0) };
}
export async function killProcessTree(pid, pgid, { graceMs = 2000 } = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return;
  const targets = new Set((await processes(pid).catch(() => [])).map(c => c.pid));
  targets.add(pid);
  if (process.platform !== 'win32' && Number.isInteger(pgid) && pgid > 0) targets.add(-pgid);
  function signal(sig) {
    for (const id of targets) try { process.kill(id, sig); } catch (e) { if (e.code === 'ESRCH' || e.code === 'EPERM') targets.delete(id); else throw e; }
  }
  signal('SIGTERM'); const deadline = Date.now()+graceMs;
  while (targets.size && Date.now() < deadline) { await sleep(Math.min(50, deadline-Date.now())); signal(0); }
  signal('SIGKILL');
}
