// Lightweight zero-dependency CDP client over Bun's native WebSocket.
//
// Replaces the full `playwright` + `playwright-core` runtime stack (~71 MB RSS
// in Bun plus multi-domain DevTools retention buffers inside Chromium). Only
// attaches lazily to targets that are evaluated or interacted with, and never
// enables Network/DOM/Page/Log/Runtime event domains.

export interface CdpValueHandle<T> {
  jsonValue(): Promise<T>;
  dispose(): Promise<void>;
}

export interface CdpMouse {
  click(x: number, y: number): Promise<void>;
}

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface CdpPage {
  url(): string;
  evaluate<R>(pageFunction: (() => R | Promise<R>) | string): Promise<Awaited<R>>;
  evaluate<R, Arg>(
    pageFunction: (arg: Arg) => R | Promise<R>,
    arg: Arg,
  ): Promise<Awaited<R>>;
  getCookies?(urls?: readonly string[]): Promise<CdpCookie[]>;
  waitForLoadState(
    state?: "domcontentloaded" | "load",
    options?: { timeout?: number },
  ): Promise<void>;
  bringToFront(): Promise<void>;
  waitForFunction<R>(
    pageFunction: () => R | Promise<R>,
    arg?: undefined,
    options?: { timeout?: number; polling?: number },
  ): Promise<CdpValueHandle<Exclude<Awaited<R>, false | null | undefined | 0 | "">>>;
  readonly mouse: CdpMouse;
  on(event: "crash", listener: () => void): void;
}

export interface CdpBrowserContext {
  pages(): CdpPage[];
  on(event: "page", listener: (page: CdpPage) => void): void;
  waitForEvent(
    event: "page",
    options?: { timeout?: number },
  ): Promise<CdpPage>;
}

export interface CdpBrowser {
  isConnected(): boolean;
  contexts(): CdpBrowserContext[];
  once(event: "disconnected", listener: () => void): void;
  close(): Promise<void>;
  /** Close page/webview targets whose URL does not match any kept substring. */
  closeExtraPages?(keepUrlSubstrings: readonly string[]): Promise<number>;
}

interface CdpTargetInfo {
  targetId: string;
  type: string;
  title?: string;
  url: string;
}

interface CdpExceptionDetails {
  text?: string;
  exception?: {
    description?: string;
    value?: unknown;
  };
}

interface CdpEvaluateResult {
  result?: {
    type?: string;
    value?: unknown;
    description?: string;
  };
  exceptionDetails?: CdpExceptionDetails;
}

interface PendingCall {
  sessionId?: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

function isPageLikeTarget(type: string): boolean {
  return type === "page" || type === "webview";
}

function rewriteWsEndpoint(httpBaseUrl: string, wsDebuggerUrl: string): string {
  const base = new URL(httpBaseUrl);
  const ws = new URL(wsDebuggerUrl);
  ws.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  ws.host = base.host;
  return ws.toString();
}

function formatEvaluationError(details: CdpExceptionDetails): string {
  if (details.exception?.description) return details.exception.description;
  if (details.exception && "value" in details.exception) {
    return String(details.exception.value);
  }
  return details.text ?? "CDP Runtime.evaluate failed";
}

class LiveCdpPage implements CdpPage {
  private currentUrl: string;
  private sessionPromise: Promise<string> | null = null;
  private sessionId: string | null = null;
  private readonly crashListeners = new Set<() => void>();

  readonly mouse: CdpMouse = {
    click: async (x: number, y: number): Promise<void> => {
      const sid = await this.ensureSession();
      await this.client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
      }, sid);
      await this.client.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        clickCount: 1,
      }, sid);
      await this.client.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        clickCount: 1,
      }, sid);
    },
  };

  constructor(
    readonly targetId: string,
    initialUrl: string,
    private readonly client: LiveCdpConnection,
  ) {
    this.currentUrl = initialUrl;
  }

  url(): string {
    return this.currentUrl;
  }

  updateUrl(nextUrl: string): void {
    this.currentUrl = nextUrl;
  }

  matchesSession(sid: string): boolean {
    return this.sessionId === sid;
  }

  clearSession(): void {
    this.sessionId = null;
    this.sessionPromise = null;
  }

  notifyCrash(): void {
    for (const listener of this.crashListeners) {
      try {
        listener();
      } catch {
        // listener errors must not disrupt protocol handling
      }
    }
  }

  on(event: "crash", listener: () => void): void {
    if (event === "crash") this.crashListeners.add(listener);
  }

  private ensureSession(): Promise<string> {
    if (this.sessionId) return Promise.resolve(this.sessionId);
    if (this.sessionPromise) return this.sessionPromise;
    const attaching = this.client
      .send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: this.targetId,
        flatten: true,
      })
      .then((res) => {
        if (!res?.sessionId) {
          throw new Error(`Failed to attach to target ${this.targetId}`);
        }
        this.sessionId = res.sessionId;
        return res.sessionId;
      })
      .finally(() => {
        this.sessionPromise = null;
      });
    this.sessionPromise = attaching;
    return attaching;
  }

  async evaluate<R>(pageFunction: (() => R | Promise<R>) | string): Promise<Awaited<R>>;
  async evaluate<R, Arg>(
    pageFunction: (arg: Arg) => R | Promise<R>,
    arg: Arg,
  ): Promise<Awaited<R>>;
  async evaluate(
    pageFunction: ((...args: never[]) => unknown) | string,
    ...rest: unknown[]
  ): Promise<unknown> {
    const sid = await this.ensureSession();
    let expression: string;
    if (typeof pageFunction === "string") {
      expression = pageFunction;
    } else if (rest.length > 0) {
      const arg = rest[0];
      const serialized = arg === undefined ? "undefined" : JSON.stringify(arg);
      expression = `(${pageFunction.toString()})(${serialized})`;
    } else {
      expression = `(${pageFunction.toString()})()`;
    }

    const response = await this.client.send<CdpEvaluateResult>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      sid,
    );

    if (response.exceptionDetails) {
      throw new Error(formatEvaluationError(response.exceptionDetails));
    }
    return response.result?.value;
  }

  async getCookies(urls?: readonly string[]): Promise<CdpCookie[]> {
    const sid = await this.ensureSession();
    const response = await this.client.send<{ cookies?: CdpCookie[] }>(
      "Network.getCookies",
      urls && urls.length > 0 ? { urls } : {},
      sid,
    );
    return Array.isArray(response.cookies) ? response.cookies : [];
  }

  async waitForLoadState(
    state: "domcontentloaded" | "load" = "domcontentloaded",
    options: { timeout?: number } = {},
  ): Promise<void> {
    const timeoutMs = options.timeout ?? 15_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const readyState = await this.evaluate(() => document.readyState);
      if (state === "domcontentloaded") {
        if (readyState === "interactive" || readyState === "complete") return;
      } else if (readyState === "complete") {
        return;
      }
      await Bun.sleep(Math.min(50, Math.max(1, deadline - Date.now())));
    }
    throw new Error(`Timed out waiting for load state "${state}"`);
  }

  async bringToFront(): Promise<void> {
    const sid = await this.ensureSession();
    await this.client.send("Page.bringToFront", {}, sid);
  }

  async waitForFunction<R>(
    pageFunction: () => R | Promise<R>,
    _arg?: undefined,
    options: { timeout?: number; polling?: number } = {},
  ): Promise<CdpValueHandle<Exclude<Awaited<R>, false | null | undefined | 0 | "">>> {
    const timeoutMs = options.timeout ?? 10_000;
    const pollingMs = options.polling ?? 200;
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;

    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(pageFunction);
        if (value) {
          const truthy = value as Exclude<
            Awaited<R>,
            false | null | undefined | 0 | ""
          >;
          return {
            jsonValue: () => Promise.resolve(truthy),
            dispose: () => Promise.resolve(),
          };
        }
      } catch (error) {
        lastError = error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await Bun.sleep(Math.min(pollingMs, remaining));
    }

    throw new Error(
      `waitForFunction timed out after ${timeoutMs}ms${
        lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : ""
      }`,
    );
  }
}

class LiveCdpContext implements CdpBrowserContext {
  private readonly pageListeners = new Set<(page: CdpPage) => void>();

  constructor(private readonly client: LiveCdpConnection) {}

  pages(): CdpPage[] {
    return this.client.listPages();
  }

  emitPage(page: CdpPage): void {
    for (const listener of [...this.pageListeners]) {
      try {
        listener(page);
      } catch {
        // ignore listener failure
      }
    }
  }

  on(event: "page", listener: (page: CdpPage) => void): void {
    if (event === "page") this.pageListeners.add(listener);
  }

  waitForEvent(
    event: "page",
    options: { timeout?: number } = {},
  ): Promise<CdpPage> {
    if (event !== "page") {
      return Promise.reject(new Error(`Unsupported event: ${event}`));
    }
    const timeoutMs = options.timeout ?? 10_000;
    return new Promise<CdpPage>((resolve, reject) => {
      const onPage = (page: CdpPage) => {
        clearTimeout(timer);
        this.pageListeners.delete(onPage);
        resolve(page);
      };
      const timer = setTimeout(() => {
        this.pageListeners.delete(onPage);
        reject(new Error(`waitForEvent("page") timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pageListeners.add(onPage);
    });
  }
}

class LiveCdpConnection implements CdpBrowser {
  private nextId = 1;
  private connected = true;
  private readonly pending = new Map<number, PendingCall>();
  private readonly pagesById = new Map<string, LiveCdpPage>();
  private readonly disconnectedListeners = new Set<() => void>();
  private readonly context: LiveCdpContext;

  constructor(private readonly ws: WebSocket) {
    this.context = new LiveCdpContext(this);
    this.ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string"
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer);
      this.handleMessage(text);
    });
    this.ws.addEventListener("close", () => this.handleDisconnect("CDP socket closed"));
    this.ws.addEventListener("error", () => this.handleDisconnect("CDP socket error"));
  }

  async initialize(): Promise<void> {
    await this.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await this.send<{ targetInfos?: CdpTargetInfo[] }>(
      "Target.getTargets",
      {},
    );
    for (const info of targetInfos ?? []) {
      this.upsertTarget(info, false);
    }
  }

  isConnected(): boolean {
    return this.connected && this.ws.readyState === WebSocket.OPEN;
  }

  contexts(): CdpBrowserContext[] {
    return [this.context];
  }

  listPages(): CdpPage[] {
    return [...this.pagesById.values()];
  }

  once(event: "disconnected", listener: () => void): void {
    if (event !== "disconnected") return;
    if (!this.connected) {
      queueMicrotask(listener);
      return;
    }
    this.disconnectedListeners.add(listener);
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    try {
      this.ws.close();
    } catch {
      // already closing
    }
    this.handleDisconnect("CDP client closed");
  }

  async closeExtraPages(keepUrlSubstrings: readonly string[]): Promise<number> {
    let closed = 0;
    for (const [targetId, page] of [...this.pagesById.entries()]) {
      const url = page.url();
      if (!url || url === "about:blank") continue;
      if (keepUrlSubstrings.some((pattern) => url.includes(pattern))) continue;
      try {
        const res = await this.send<{ success?: boolean }>("Target.closeTarget", { targetId });
        if (res?.success !== false) {
          page.clearSession();
          this.pagesById.delete(targetId);
          closed++;
        }
      } catch {
        // target may have closed concurrently
      }
    }
    return closed;
  }

  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (!this.isConnected()) {
      return Promise.reject(new Error("CDP connection is closed"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify(
      sessionId ? { id, method, params, sessionId } : { id, method, params },
    );
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        sessionId,
        resolve: resolve as (result: unknown) => void,
        reject,
      });
      try {
        this.ws.send(payload);
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private upsertTarget(info: CdpTargetInfo, notifyNew: boolean): void {
    if (!isPageLikeTarget(info.type)) return;
    const existing = this.pagesById.get(info.targetId);
    if (existing) {
      existing.updateUrl(info.url);
      return;
    }
    const page = new LiveCdpPage(info.targetId, info.url, this);
    this.pagesById.set(info.targetId, page);
    if (notifyNew) this.context.emitPage(page);
  }

  private rejectSessionCalls(sessionId: string, reason: string): void {
    for (const [id, call] of this.pending.entries()) {
      if (call.sessionId === sessionId) {
        this.pending.delete(id);
        call.reject(new Error(reason));
      }
    }
  }

  private handleMessage(raw: string): void {
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
      result?: unknown;
      error?: { code?: number; message?: string; data?: string };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const detail = msg.error.data
          ? `${msg.error.message ?? "CDP error"} (${msg.error.data})`
          : (msg.error.message ?? "CDP error");
        pending.reject(new Error(detail));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    switch (msg.method) {
      case "Target.targetCreated": {
        const info = msg.params?.targetInfo as CdpTargetInfo | undefined;
        if (info) this.upsertTarget(info, true);
        break;
      }
      case "Target.targetInfoChanged": {
        const info = msg.params?.targetInfo as CdpTargetInfo | undefined;
        if (info) this.upsertTarget(info, false);
        break;
      }
      case "Target.targetDestroyed": {
        const targetId = msg.params?.targetId as string | undefined;
        if (targetId) {
          const page = this.pagesById.get(targetId);
          page?.clearSession();
          this.pagesById.delete(targetId);
        }
        break;
      }
      case "Target.detachedFromTarget": {
        const sid = (msg.params?.sessionId as string | undefined) ?? msg.sessionId;
        if (sid) {
          for (const page of this.pagesById.values()) {
            if (page.matchesSession(sid)) page.clearSession();
          }
          this.rejectSessionCalls(sid, "CDP target session detached");
        }
        break;
      }
      case "Inspector.targetCrashed": {
        const sid = msg.sessionId;
        if (sid) {
          for (const page of this.pagesById.values()) {
            if (page.matchesSession(sid)) page.notifyCrash();
          }
          this.rejectSessionCalls(sid, "Quark renderer target crashed");
        }
        break;
      }
    }
  }

  private handleDisconnect(reason: string): void {
    if (!this.connected) return;
    this.connected = false;
    for (const page of this.pagesById.values()) page.clearSession();
    for (const [id, call] of this.pending.entries()) {
      this.pending.delete(id);
      call.reject(new Error(reason));
    }
    const listeners = [...this.disconnectedListeners];
    this.disconnectedListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // ignore listener failure
      }
    }
  }
}

export async function connectOverCdp(
  cdpUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<CdpBrowser> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  const versionUrl = `${cdpUrl.replace(/\/$/, "")}/json/version`;

  const resp = await fetch(versionUrl, {
    signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
  });
  if (!resp.ok) {
    throw new Error(`CDP /json/version responded with HTTP ${resp.status}`);
  }
  const version = (await resp.json()) as { webSocketDebuggerUrl?: string };
  if (!version.webSocketDebuggerUrl) {
    throw new Error("CDP /json/version omitted webSocketDebuggerUrl");
  }

  const wsUrl = rewriteWsEndpoint(cdpUrl, version.webSocketDebuggerUrl);
  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const remaining = Math.max(1, deadline - Date.now());
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`));
    }, remaining);

    const onOpen = () => {
      clearTimeout(timer);
      cleanup();
      resolve(socket);
    };
    const onError = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error(`Failed to open CDP WebSocket at ${wsUrl}`));
    };
    const cleanup = () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
  });

  const connection = new LiveCdpConnection(ws);
  try {
    let initTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connection.initialize(),
        new Promise<never>((_, reject) => {
          initTimer = setTimeout(
            () => reject(new Error(`CDP initialization timed out after ${timeoutMs}ms`)),
            Math.max(1, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(initTimer);
    }
    return connection;
  } catch (error) {
    await connection.close();
    throw error;
  }
}
