// Browser handle singleton + the shared operation queue. All CDP actions run
// through the single-slot OperationQueue because they share the one Quark
// window.

import type { CdpBrowser } from "./cdp-client.ts";
import { loginStatusCache, userInfoCache } from "../cache/caches.ts";
import { OperationQueue } from "../queue/operation-queue.ts";

let _browser: CdpBrowser | null = null;

const operationQueue = new OperationQueue();

export function setBrowser(browser: CdpBrowser | null): void {
  _browser = browser;
  loginStatusCache.clear();
  userInfoCache.clear();
}

export function clearBrowser(browser: CdpBrowser): void {
  if (_browser === browser) setBrowser(null);
}

export function getBrowser(): CdpBrowser {
  if (!_browser) {
    throw new Error("Browser is not connected");
  }
  return _browser;
}

export function getOperationQueue(): OperationQueue {
  return operationQueue;
}
