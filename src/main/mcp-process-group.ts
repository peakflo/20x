import type { ChildProcess } from 'node:child_process'

/** Only for a child this host started with detached:true (a private POSIX group). */
export async function stopMcpProcessGroup(child: ChildProcess, graceMs = 500): Promise<void> {
  if (!child.pid || process.platform === 'win32') { child.kill('SIGTERM'); return }
  const pid = child.pid
  const alive = (): boolean => { try { process.kill(-pid, 0); return true } catch { return false } }
  try { process.kill(-pid, 'SIGTERM') } catch { return }
  const deadline = Date.now() + graceMs
  while (alive() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
  if (alive()) { try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } }
}
