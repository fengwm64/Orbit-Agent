export class DualQuotaScheduler {
  private active = 0;
  private waiting = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly maxActive: number, private readonly maxWaiting: number) {}

  tryActive() {
    if (this.active >= this.maxActive) return;
    this.active++;
    return () => {
      this.active--;
      for (const listener of this.listeners) listener();
    };
  }

  tryWaiting() {
    if (this.waiting >= this.maxWaiting) return;
    this.waiting++;
    return () => { this.waiting--; };
  }

  onActiveAvailable(listener: () => void) {
    this.listeners.add(listener);
  }
}
