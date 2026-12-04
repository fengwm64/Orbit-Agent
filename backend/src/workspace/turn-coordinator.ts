import { randomUUID } from 'node:crypto';
import type { Workspace } from './workspace.js';

/** 已受理的用户输入先排队，后台汇报只占用空闲的主会话。 */
export class TurnCoordinator {
  private readonly userTurns: { id: string; start(id: string): void }[] = [];
  private preparingInputs = 0;
  private closed = false;

  constructor(private readonly workspace: Workspace, private readonly onIdle: () => void) {}

  get busy() { return this.workspace.busy || this.userTurns.length > 0 || this.preparingInputs > 0; }

  reserveInput() {
    this.preparingInputs++;
    return () => {
      this.preparingInputs--;
      this.drain();
    };
  }

  submit(start: (id: string) => void) {
    const id = randomUUID();
    if (this.workspace.busy || this.userTurns.length) this.userTurns.push({ id, start });
    else start(id);
    return id;
  }

  drain() {
    if (this.closed || this.workspace.busy) return;
    while (this.userTurns.length) {
      const { id, start } = this.userTurns.shift()!;
      try {
        start(id);
        return;
      } catch (error) { this.workspace.rejectQueuedTurn(id, error); }
    }
    if (!this.preparingInputs) this.onIdle();
  }

  close() {
    this.closed = true;
    for (const { id } of this.userTurns.splice(0)) this.workspace.rejectQueuedTurn(id, new Error('工作台正在关闭。'));
  }
}
