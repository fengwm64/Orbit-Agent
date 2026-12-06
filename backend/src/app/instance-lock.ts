import { spawn, spawnSync } from 'node:child_process';
import { constants, closeSync, mkdirSync, openSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export async function acquireFileLock(path: string): Promise<() => Promise<void>> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    // The kernel retains the lock until the parent closes the inherited open file description.
    await new Promise<void>((resolve, reject) => {
      const child = spawn('perl', ['-MFcntl=:flock', '-e', 'flock(STDIN, LOCK_EX) or die "flock: $!"'],
        { stdio: [file.fd, 'ignore', 'inherit'] });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`无法锁定记忆仓库（${signal ?? code}）。`));
      });
    });
  } catch (error) {
    await file.close();
    throw error;
  }
  return () => file.close();
}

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
