// Native Elysia/Bun WebSocket bridges for noVNC (/vnc/ws) and DevTools
// (/devtools/ws/*). Per-connection state is keyed on the underlying
// `Bun.ServerWebSocket` via a WeakMap so connections are collected immediately
// once closed and frames bypass Elysia's JSON auto-serializer via `ws.raw.send`.
//
// The noVNC bridge uses Bun's native `Bun.connect` (uSockets) instead of
// `node:net` so RFB framebuffer chunks forward directly without compatibility
// stream wrapping or redundant Uint8Array copies.

import { CDP_PROXY_PORT, log, VNC_URL } from "@quark/config";
import { vncProcessManager } from "./vnc-process.ts";

interface VncTcpSocket {
  write(data: Uint8Array): number;
  end(): void;
}

interface VncState {
  hostname: string;
  port: number;
  tcp: VncTcpSocket | null;
  pending: Uint8Array[];
  releaseVnc: (() => void) | null;
  closed: boolean;
}

interface DevtoolsState {
  url: string;
  upstream: WebSocket | null;
  pending: Array<string | Uint8Array>;
  closed: boolean;
}

interface RawSocketLike {
  send(data: string | Uint8Array | ArrayBuffer): unknown;
  close(): void;
}

interface ElysiaWsLike {
  readonly raw: RawSocketLike;
  readonly data: {
    readonly params?: Record<string, string>;
  };
}

const vncStates = new WeakMap<object, VncState>();
const devtoolsStates = new WeakMap<object, DevtoolsState>();
const textEncoder = new TextEncoder();

function toUint8(message: unknown): Uint8Array {
  if (message instanceof Uint8Array) return message;
  if (message instanceof ArrayBuffer) return new Uint8Array(message);
  if (typeof message === "string") return textEncoder.encode(message);
  return textEncoder.encode(JSON.stringify(message));
}

function resolveVncTarget(): { hostname: string; port: number } {
  try {
    const url = new URL(VNC_URL);
    const port = url.port ? Number(url.port) : 5900;
    return { hostname: url.hostname, port };
  } catch {
    log.warn(`VNC_URL invalid (${VNC_URL}), falling back to server:5900`);
    return { hostname: "server", port: 5900 };
  }
}

function teardownVnc(state: VncState): void {
  if (state.closed) return;
  state.closed = true;
  state.pending.length = 0;
  try {
    state.tcp?.end();
  } catch {
    // already closed
  }
  state.tcp = null;
  const release = state.releaseVnc;
  state.releaseVnc = null;
  release?.();
}

function teardownDevtools(state: DevtoolsState): void {
  if (state.closed) return;
  state.closed = true;
  state.pending.length = 0;
  try {
    state.upstream?.close();
  } catch {
    // already closed
  }
}

export const vncWsHandlers = {
  open(ws: ElysiaWsLike): void {
    const { hostname, port } = resolveVncTarget();
    const state: VncState = {
      hostname,
      port,
      tcp: null,
      pending: [],
      releaseVnc: null,
      closed: false,
    };
    vncStates.set(ws.raw, state);

    const closeAll = () => {
      teardownVnc(state);
      try {
        ws.raw.close();
      } catch {
        // already closed
      }
    };

    void (async () => {
      try {
        const release = await vncProcessManager.acquire(hostname, port);
        if (state.closed) {
          release();
          return;
        }
        state.releaseVnc = release;
      } catch (error) {
        log.error(`on-demand x11vnc start failed: ${error}`);
        closeAll();
        return;
      }

      try {
        const socket = await Bun.connect({
          hostname,
          port,
          socket: {
            open(sock) {
              if (state.closed) {
                sock.end();
                return;
              }
              state.tcp = sock;
              for (const frame of state.pending) {
                sock.write(frame);
              }
              state.pending.length = 0;
            },
            data(_sock, chunk) {
              if (state.closed) return;
              try {
                ws.raw.send(chunk);
              } catch {
                closeAll();
              }
            },
            error(_sock, error) {
              log.error(`vnc proxy socket error: ${error}`);
              closeAll();
            },
            close() {
              closeAll();
            },
            end() {
              closeAll();
            },
            connectError(_sock, error) {
              log.error(`vnc proxy connect failed: ${error}`);
              closeAll();
            },
          },
        });
        if (state.closed) {
          socket.end();
        } else if (!state.tcp) {
          state.tcp = socket;
          for (const frame of state.pending) {
            socket.write(frame);
          }
          state.pending.length = 0;
        }
      } catch (error) {
        log.error(`vnc proxy connect failed: ${error}`);
        closeAll();
      }
    })();
  },

  message(ws: ElysiaWsLike, message: unknown): void {
    const state = vncStates.get(ws.raw);
    if (!state || state.closed) return;
    const payload = toUint8(message);
    if (!state.tcp) {
      state.pending.push(payload);
      return;
    }
    state.tcp.write(payload);
  },

  close(ws: ElysiaWsLike): void {
    const state = vncStates.get(ws.raw);
    if (state) teardownVnc(state);
  },
};

export const devtoolsWsHandlers = {
  open(ws: ElysiaWsLike): void {
    const wildcard = ws.data.params?.["*"] ?? "";
    const path = wildcard ? `/${wildcard.replace(/^\/+/, "")}` : "/";
    const state: DevtoolsState = {
      url: `ws://127.0.0.1:${CDP_PROXY_PORT}${path}`,
      upstream: null,
      pending: [],
      closed: false,
    };
    devtoolsStates.set(ws.raw, state);

    const closeAll = () => {
      teardownDevtools(state);
      try {
        ws.raw.close();
      } catch {
        // already closed
      }
    };

    let upstream: WebSocket;
    try {
      upstream = new WebSocket(state.url);
    } catch (error) {
      log.error(`devtools upstream ws connect failed: ${error}`);
      closeAll();
      return;
    }
    state.upstream = upstream;
    upstream.binaryType = "arraybuffer";
    upstream.onopen = () => {
      for (const frame of state.pending) {
        try {
          upstream.send(frame);
        } catch {
          // connection torn down while flushing
        }
      }
      state.pending.length = 0;
    };
    upstream.onmessage = (event) => {
      if (state.closed) return;
      try {
        ws.raw.send(event.data as string | ArrayBuffer);
      } catch {
        closeAll();
      }
    };
    upstream.onclose = closeAll;
    upstream.onerror = closeAll;
  },

  message(ws: ElysiaWsLike, message: unknown): void {
    const state = devtoolsStates.get(ws.raw);
    if (!state || state.closed) return;
    const frame =
      typeof message === "string"
        ? message
        : message instanceof Uint8Array || message instanceof ArrayBuffer
        ? toUint8(message)
        : JSON.stringify(message);
    const upstream = state.upstream;
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      try {
        upstream.send(frame);
      } catch {
        teardownDevtools(state);
        try {
          ws.raw.close();
        } catch {
          // already closed
        }
      }
    } else {
      state.pending.push(frame);
    }
  },

  close(ws: ElysiaWsLike): void {
    const state = devtoolsStates.get(ws.raw);
    if (state) teardownDevtools(state);
  },
};
