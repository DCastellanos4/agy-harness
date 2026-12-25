/**
 * Ensures work for the same channel thread executes sequentially, while allowing
 * independent threads and channels to run concurrently.
 */
export class ThreadQueue {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue<T>(threadKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(threadKey) ?? Promise.resolve();
    const run = previous.then(task, task);

    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(threadKey, settled);

    void settled.finally(() => {
      if (this.tails.get(threadKey) === settled) {
        this.tails.delete(threadKey);
      }
    });

    return run;
  }
}
