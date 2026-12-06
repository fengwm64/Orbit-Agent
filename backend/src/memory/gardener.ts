import { checkHygiene, type HygieneOptions, type HygieneViolation } from './hygiene.js';
import { IndexLineLimitError, rebuildIndexesInTransaction } from './rebuild-index.js';
import type { MemoryStore } from './store.js';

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
  const { traces, secrets, dryRun, rollbackOnFailure = true } = options;
  const hygieneOptions = { traces, secrets };
  const initialCheck = () => checkHygiene(store, { ...hygieneOptions, skipIndexLineCheck: true });
  if (dryRun) return { ...await initialCheck(), committed: false, rolledBack: false };

  return store.transaction(async transaction => {
    const { git } = transaction;
    const headExists = () => git('rev-parse', '--verify', '--quiet', 'HEAD').then(() => true, error => {
      if (error.code !== 1) throw error;
      return false;
    });
    const paths = ['--', '.', ':(top,exclude).state'];
    let hasHead = await headExists();
    if (hasHead && (await git('ls-tree', 'HEAD', '--', '.state')).stdout) {
      throw new Error('记忆仓库的 HEAD 已跟踪 .state，无法安全执行回滚。');
    }
    const rollback = async () => {
      if (!rollbackOnFailure || !hasHead) return false;
      await git('reset', '--quiet', 'HEAD', '--', '.state');
      await git('reset', '--hard', 'HEAD');
      await git('clean', '-fd', '--exclude=.state');
      return true;
    };
    const failure = async (violations: HygieneViolation[]): Promise<GardenerResult> =>
      ({ ok: false, committed: false, rolledBack: await rollback(), violations });

    let violations: HygieneViolation[];
    try {
      const initial = await initialCheck();
      violations = initial.violations;
      if (initial.ok) {
        if (!hasHead) {
          await transaction.bootstrap();
          hasHead = true;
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
        await git('add', '-A', ...paths);
        await git('commit', '--quiet', '-m', options.commitMessage ?? 'Gardener: verify memory and rebuild indexes');
      }
    } catch (error) {
      try { await rollback(); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], '记忆园丁执行失败，且无法回滚。'); }
      throw error;
    }
    if (violations.length) return failure(violations);
    const { stdout } = await git('rev-parse', 'HEAD');
    return { ok: true, committed: true, commitHash: stdout.trim(), rolledBack: false, violations };
  }, { bootstrap: false });
}
