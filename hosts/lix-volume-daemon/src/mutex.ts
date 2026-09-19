/** A minimal FIFO async mutex. No timers, no reentrancy. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private depth = 0;

  get busy(): boolean {
    return this.depth > 0;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.depth++;
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      this.depth--;
      release();
    }
  }
}
