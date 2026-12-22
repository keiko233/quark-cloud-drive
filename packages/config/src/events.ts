/**
 * Lightweight, zero-dependency typed pub/sub bus replacing `@orpc/server`'s
 * `EventPublisher` in `@quark/drive`, `@quark/manager`, and `@quark/service`.
 */
export class EventPublisher<TEvents extends { [K in keyof TEvents]: unknown }> {
  private listeners = new Map<keyof TEvents, Set<(payload: unknown) => void>>();

  publish<K extends keyof TEvents>(event: K, payload: TEvents[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    // Snapshot so unsubscribing inside a listener never skips remaining handlers.
    for (const listener of [...set]) {
      listener(payload);
    }
  }

  subscribe<K extends keyof TEvents>(
    event: K,
    listener: (payload: TEvents[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const fn = listener as (payload: unknown) => void;
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this.listeners.delete(event);
      }
    };
  }
}
