// noVNC as a first-class page on the client.
//
// The server exposes only the raw VNC port (x11vnc :5900). This module serves
// the noVNC UI at /vnc/* and proxies the browser's WebSocket back to the VNC
// server with an in-process WebSocket→TCP bridge, so no separate
// websockify/socat sidecar (or distro package) is needed: the client ships as
// the `@novnc/novnc` dependency and is resolved from node_modules.
//
// Page entry: /vnc/vnc_lite.html?path=vnc/ws  (same origin as the WS proxy).

import { Elysia } from "elysia";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { log, NOVNC_STATIC_DIR, VNC_URL } from "@quark/config";
import { vncWsHandlers } from "./ws.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Minimal noVNC client shell. The npm package ships `core/` and `vendor/` but
 * no HTML entry point (upstream only keeps that page in its source tree), so
 * this is the equivalent of upstream's `vnc_lite.html`: a full-window screen
 * container wired to `<same origin>/<path>`. RFB appends its own canvas into
 * this container, so the container itself must not be a canvas element.
 */
const LITE_PAGE = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Quark VNC</title>
<style>
  html, body { margin: 0; height: 100%; background: #111; overflow: hidden; }
  #screen { display: block; width: 100vw; height: 100vh; }
  #status { position: fixed; top: 8px; left: 8px; padding: 4px 8px;
            font: 12px/1.5 monospace; color: #ddd; background: rgba(0,0,0,.6);
            border-radius: 4px; }
  #reconnect { display: none; position: fixed; top: 8px; right: 8px;
               font: 12px monospace; padding: 6px 10px; cursor: pointer; }
</style>
<div id="screen"></div>
<div id="status">connecting…</div>
<button id="reconnect">reconnect</button>
<script type="module">
  const status = document.getElementById("status");
  const button = document.getElementById("reconnect");
  const params = new URLSearchParams(location.search);
  const path = (params.get("path") || "vnc/ws").replace(/^\\/+/, "");
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const url = scheme + "://" + location.host + "/" + path;

  let rfb = null;

  async function connect() {
    button.style.display = "none";
    status.textContent = "connecting…";
    try {
      const { default: RFB } = await import("./core/rfb.js");
      rfb = new RFB(document.getElementById("screen"), url, { shared: true });
      rfb.scaleViewport = true;
      // x11vnc cannot resize the fixed Xvfb/Xorg desktop. Scale locally only.
      rfb.resizeSession = false;
      rfb.addEventListener("connect", () => { status.textContent = "connected"; });
      rfb.addEventListener("disconnect", (event) => {
        rfb = null;
        status.textContent = "disconnected" +
          (event.detail && event.detail.clean === false ? " (error)" : "");
        button.style.display = "block";
      });
    } catch (error) {
      rfb = null;
      status.textContent = "connection failed: " + error;
      button.style.display = "block";
    }
  }

  button.addEventListener("click", connect);
  // Ctrl/Cmd+V pastes the local clipboard into the remote session.
  window.addEventListener("paste", (event) => {
    const text = event.clipboardData && event.clipboardData.getData("text");
    if (text && rfb) rfb.clipboardPasteFrom(text);
  });

  connect();
</script>
</html>
`;

type NoVncRoot = { dir: string; bundled: boolean };

let assetRoot: NoVncRoot | null | undefined;

/**
 * Where noVNC's JS lives. The npm package resolves to its `core/rfb.js` entry,
 * so its root is two levels up. `NOVNC_STATIC_DIR` stays as an escape hatch
 * (a distro package or a custom build) and wins when it exists.
 */
function noVncRoot(): NoVncRoot | null {
  if (assetRoot !== undefined) return assetRoot;
  if (NOVNC_STATIC_DIR) {
    if (existsSync(NOVNC_STATIC_DIR)) {
      assetRoot = { dir: resolve(NOVNC_STATIC_DIR), bundled: false };
      return assetRoot;
    }
    log.warn(
      `NOVNC_STATIC_DIR "${NOVNC_STATIC_DIR}" does not exist — using the bundled noVNC package`,
    );
  }
  const bundledFallbacks = [
    resolve(import.meta.dir, "../novnc"),
    "/opt/quark-app/novnc",
  ];
  for (const dir of bundledFallbacks) {
    if (existsSync(resolve(dir, "core/rfb.js"))) {
      assetRoot = { dir, bundled: true };
      return assetRoot;
    }
  }
  try {
    const entry = Bun.resolveSync("@novnc/novnc", import.meta.dir);
    assetRoot = { dir: dirname(dirname(entry)), bundled: true };
  } catch (error) {
    log.error(`cannot resolve the bundled noVNC package: ${error}`);
    assetRoot = null;
  }
  return assetRoot;
}

/** Resolve a request path inside the asset root, rejecting traversal. */
function assetPath(root: string, rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  const filePath = resolve(root, decoded);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return filePath.startsWith(prefix) ? filePath : null;
}

export const vncApp = new Elysia({ name: "vnc" })
  // Entry page redirect: /vnc -> the lite client wired to our WS proxy.
  .get(
    "/vnc",
    ({ redirect }) => redirect("/vnc/vnc_lite.html?path=vnc/ws"),
    { detail: { hide: true } },
  )
  // Native Bun WebSocket -> VNC TCP bridge.
  .ws("/vnc/ws", {
    parse: () => undefined,
    open(ws) {
      vncWsHandlers.open(ws);
    },
    message(ws, message) {
      vncWsHandlers.message(ws, message);
    },
    close(ws) {
      vncWsHandlers.close(ws);
    },
  })
  // Static noVNC assets: the bundled package, or NOVNC_STATIC_DIR when set.
  .get(
    "/vnc/*",
    async ({ params }) => {
      const normalized = (params["*"] ?? "").replace(/^\/+/, "");
      const root = noVncRoot();
      if (!root) {
        return new Response("noVNC assets unavailable", { status: 503 });
      }
      if (
        root.bundled &&
        (normalized === "" ||
          normalized === "index.html" ||
          normalized === "vnc_lite.html")
      ) {
        return new Response(LITE_PAGE, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      const filePath = assetPath(root.dir, normalized);
      if (!filePath) return new Response("not found", { status: 404 });
      try {
        if (!statSync(filePath).isFile()) {
          return new Response("not found", { status: 404 });
        }
        const file = Bun.file(filePath);
        const ext = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
        return new Response(file, {
          status: 200,
          headers: {
            "content-type": MIME[ext] ?? "application/octet-stream",
            "cache-control": "public, max-age=3600",
          },
        });
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
    { detail: { hide: true } },
  );

log.debug(
  `noVNC page: /vnc (VNC → ${VNC_URL}, assets: ${
    NOVNC_STATIC_DIR || "bundled @novnc/novnc"
  })`,
);
