import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

export function acquireWorkspaceLock(dataDirectory: string): () => void {
  mkdirSync(dataDirectory, { recursive: true });
  const fd = openSync(join(dataDirectory, '.orbit-workspace.lock'), 'a', 0o600);
  try {
    // flock follows the open file description inherited as stdin. The parent
    // keeps it open so the kernel releases the lock even on SIGKILL.
    const lock = spawnSync('perl', ['-MFcntl=:flock', '-MErrno=EWOULDBLOCK', '-e',
      'exit 0 if flock(STDIN, LOCK_EX | LOCK_NB); exit 73 if $! == EWOULDBLOCK; die "flock: $!"'],
    { stdio: [fd, 'ignore', 'pipe'], encoding: 'utf8' });
    if (lock.status === 73) throw new Error('该数据目录已有 Orbit 工作台实例运行。');
    if (lock.status !== 0) throw new Error('无法获取 Orbit 工作台实例锁。', {
      cause: lock.error ?? (lock.stderr || lock.signal),
    });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return () => closeSync(fd);
}
