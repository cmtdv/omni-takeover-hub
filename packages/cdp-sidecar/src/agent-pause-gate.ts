/** The embedder must route its agent commands through this gate. */
export class AgentPauseGate {
  #paused = true;
  #running = 0;
  readonly #waiters = new Set<() => void>();

  get paused(): boolean {
    return this.#paused;
  }

  pause(): Promise<void> {
    this.#paused = true;
    if (this.#running === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => { this.#waiters.add(resolve); });
  }

  resume(): void {
    this.#paused = false;
  }

  async run<T>(command: () => Promise<T>): Promise<T> {
    if (this.#paused) {
      throw new Error('Browser agent is paused');
    }
    this.#running++;
    try {
      return await command();
    } finally {
      this.#running--;
      if (!this.#running) {
        for (const resolve of this.#waiters) {
          resolve();
        }
        this.#waiters.clear();
      }
    }
  }
}
