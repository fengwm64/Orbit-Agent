import { SessionManager } from '@earendil-works/pi-coding-agent';
import { dirname, join } from 'node:path';
import { backendDirectory, type AppConfig } from '../app/config.js';
import { prepareWorkspaceAgent } from '../workspace/prepare-agent.js';
import { runTask } from '../tasks/run-task.js';
import type { TaskRun } from './ledger.js';

export function createSubagentExecutor(config: AppConfig, options: Parameters<typeof prepareWorkspaceAgent>[1],
  sqlitePath: string, phone?: {
    run<T>(id: string, operation: () => Promise<T>): Promise<T>;
    release(id: string): void;
  }) {
  const sessions = join(dirname(sqlitePath), 'sessions');
  return async (run: TaskRun, signal: AbortSignal, progress: (text: string) => void, onDispose: (dispose: () => Promise<void>) => void) => {
    const manager = SessionManager.open(join(sessions, `${run.taskId}.jsonl`), sessions, backendDirectory);
    const agent = await prepareWorkspaceAgent({ ...config, modelId: run.model ?? config.modelId }, {
      ...options, sessionId: run.taskId, subagent: { capabilities: run.capabilities },
      runPhone: phone ? operation => phone.run(run.taskId, operation) : undefined,
    }, signal, undefined, manager);
    onDispose(async () => {
      try { await agent.dispose(); } finally { phone?.release(run.taskId); }
    });
    agent.beginTask();
    const result = await runTask(agent.session, run.instruction, signal, (event, fields) => {
      if (event === 'tool_execution_start') progress(`正在执行 ${String(fields?.tool)}`);
      else if (event === 'turn_start') progress('正在处理任务');
    });
    return result.finalText;
  };
}
