/** @quark/manager — local Wine lifecycle and the optional diagnostic proxy. */
import { ProcessManager } from "./process.ts";

export const processManager = new ProcessManager();
export { ProcessManager, isQuarkOrWineProcess } from "./process.ts";
export { evictFilePageCache, reclaimAfterQuarkStop, trimAllocatorMemory } from "./memory-reclaim.ts";
export { startCdpProxy } from "./cdp-proxy.ts";
export { streamManagerEvents } from "./events.ts";
