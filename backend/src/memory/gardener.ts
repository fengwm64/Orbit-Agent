import { checkHygiene, type HygieneOptions, type HygieneViolation } from './hygiene.js';
import { IndexLineLimitError, rebuildIndexesInTransaction } from './rebuild-index.js';
import type { MemoryStore, MemoryTransaction } from './store.js';

interface GardenerOptions extends Pick<HygieneOptions, 'traces' | 'secrets'> {
  commitMessage?: string;
  rollbackOnFailure?: boolean;
  dryRun?: boolean;
}

interface GardenerResult {
  ok: boolean;
  committed: boolean;
  commitHash?: string;
  rolledBack: boolean;
  violations: HygieneViolation[];
}

export async function runGardener(store: MemoryStore, options: GardenerOptions = {}): Promise<GardenerResult> {
  if (options.dryRun) {
    const { traces, secrets } = options;
    const check = await checkHygiene(store, { traces, secrets, skipIndexLineCheck: true });
    return { ...check, committed: false, rolledBack: false };
  }

  return store.transaction(transaction => runGardenerInTransaction(store, transaction, options), { bootstrap: false });
}

export async function resetMemoryTree({ git }: MemoryTransaction, head: string) {
  await git('reset', '--quiet', head, '--', '.state');
  await git('reset', '--hard', head);
  await git('clean', '-fd', '--exclude=.state');
}

export async function runGardenerInTransaction(store: MemoryStore, transaction: MemoryTransaction,
  { traces, secrets, rollbackOnFailure = true, commitMessage }: Omit<GardenerOptions, 'dryRun'>): Promise<GardenerResult> {
  const hygieneOptions = { traces, secrets };
  const { git } = transaction;
  const paths = ['--', '.', ':(top,exclude).state'];
  let head = await git('rev-parse', '--verify', '--quiet', 'HEAD').then(({ stdout }) => stdout.trim(), error => {
    if (error.code !== 1) throw error;
    return undefined;
  });
  if (head && (await git('ls-tree', 'HEAD', '--', '.state')).stdout) {
    throw new Error('记忆仓库的 HEAD 已跟踪 .state，无法安全执行回滚。');
  }
  const rollback = async () => {
    if (!rollbackOnFailure || !head) return false;
    await resetMemoryTree(transaction, head);
    return true;
  };
  const failure = async (violations: HygieneViolation[]): Promise<GardenerResult> =>
    ({ ok: false, committed: false, rolledBack: await rollback(), violations });

  let violations: HygieneViolation[];
  try {
    const initial = await checkHygiene(store, { ...hygieneOptions, skipIndexLineCheck: true });
    violations = initial.violations;
    if (initial.ok) {
      if (!head) {
        await transaction.bootstrap();
        head = (await git('rev-parse', 'HEAD')).stdout.trim();
      }
      try {
        await rebuildIndexesInTransaction(store, transaction);
        violations = (await checkHygiene(store, hygieneOptions)).violations;
      } catch (error) {
        if (!(error instanceof IndexLineLimitError)) throw error;
        violations = [{ code: 'line_limit', path: error.path, message: error.message }];
      }
    }
    if (!violations.length) {
      await git('reset', '--quiet', 'HEAD', '--', '.state');
      const { stdout } = await git('status', '--porcelain', '--untracked-files=all', ...paths);
      if (!stdout) return { ok: true, committed: false, rolledBack: false, violations };
      // Enumerate changed paths so ignored .state files never enter Git's object store.
      const changed = (await git('ls-files', '-z', '-m', '-o', '--exclude-standard', ...paths)).stdout.split('\0').filter(Boolean);
      if (changed.length) await git('--literal-pathspecs', 'add', '-A', '--', ...new Set(changed));
      await git('commit', '--quiet', '-m', commitMessage ?? 'Gardener: verify memory and rebuild indexes');
    }
  } catch (error) {
    try { await rollback(); }
    catch (rollbackError) { throw new AggregateError([error, rollbackError], '记忆园丁执行失败，且无法回滚。'); }
    throw error;
  }
  if (violations.length) return failure(violations);
  const { stdout } = await git('rev-parse', 'HEAD');
  return { ok: true, committed: true, commitHash: stdout.trim(), rolledBack: false, violations };
}
