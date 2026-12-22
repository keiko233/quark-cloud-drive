// @quark/service — Hono + oRPC OpenAPI surface (REST + MCP + stream proxy + noVNC).

import { Hono } from "hono";
import { onError } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { OpenAPIReferencePlugin } from "@orpc/openapi/plugins";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { SERVER_PORT } from "@quark/config";
import { log } from "@quark/config";
import { resolveRequestBaseOrigin } from "./context.ts";
import {
  downloadProxyApp,
  type DownloadProxyBindings,
} from "./download-proxy.ts";
import { clientRouter } from "./router.ts";
import { handleMcpRequest } from "./mcp.ts";
import { vncApp } from "./vnc.ts";
import { devtoolsApp } from "./devtools.ts";
import { resolveUpgrade, websocket } from "./ws.ts";
import { kvStore } from "@quark/drive";

const handler = new OpenAPIHandler(clientRouter, {
  plugins: [
    new OpenAPIReferencePlugin({
      schemaConverters: [new ZodToJsonSchemaConverter()],
      specGenerateOptions: {
        info: {
          title: "Quark Cloud Drive API",
          version: "2.0.0",
          description:
            "Quark Drive JSON API, zero-disk HTTP Range streaming links, and native download engine. " +
            "Use /login/qrcode to sign in, and /mcp for drive tools.",
        },
      },
    }),
  ],
  interceptors: [
    onError((error) => {
      log.error("oRPC error:", error);
    }),
  ],
});

export const app = new Hono<{ Bindings: DownloadProxyBindings }>();

app.get("/healthz", (c) => c.json({ ok: true }));

// Internal ops: recently recorded task history (not part of the oRPC contract
// — read-only convenience for debugging/ops).
app.get("/history", async (c) => {
  const tasks = await kvStore.listTasks(50);
  return c.json({ tasks });
});

// Zero-disk signed HTTP/Range streaming proxy (`/dl/:token/:filename`).
app.route("/", downloadProxyApp);

// MCP over Streamable HTTP (stateless WebStandard transport).
app.all("/mcp", (c) => handleMcpRequest(c.req.raw));

// noVNC page + WebSocket→VNC proxy (server only exposes the raw VNC port).
app.route("/", vncApp);

// Chrome DevTools page + WebSocket bridge to the CDP proxy (server:9223).
app.route("/", devtoolsApp);

app.use("/*", async (c, next) => {
  const { matched, response } = await handler.handle(c.req.raw, {
    context: { baseOrigin: resolveRequestBaseOrigin(c.req.raw) },
  });
  if (matched) {
    // Every business procedure answers with plain JSON. The only streams left
    // are the `/events` and `/manager/events` SSE buses, which pass through.
    return c.newResponse(response.body, response);
  }
  await next();
});

export function startService(): void {
  Bun.serve({
    port: SERVER_PORT,
    idleTimeout: 120,
    // The two WebSocket bridges upgrade before Hono: Bun needs `undefined`
    // back from the fetch handler for a successful upgrade, which a Hono
    // handler cannot express.
    fetch(req, server) {
      const data = resolveUpgrade(req);
      if (data) {
        if (server.upgrade(req, { data })) return undefined;
        return new Response("websocket upgrade failed", { status: 400 });
      }
      return app.fetch(req, { server });
    },
    websocket,
  });
  log.info(
    `API listening on http://localhost:${SERVER_PORT} (manager: /manager)`,
  );
  log.debug(`API docs: http://localhost:${SERVER_PORT}/`);
  log.debug(`OpenAPI spec: http://localhost:${SERVER_PORT}/spec.json`);
}
