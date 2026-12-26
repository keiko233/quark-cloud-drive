// @quark/service — Elysia + OpenAPI surface (REST + SSE + MCP + stream proxy + noVNC + DevTools).

import { Elysia } from "elysia";
import { openapi } from "@elysiajs/openapi";
import { z } from "zod";
import { log, SERVER_PORT } from "@quark/config";
import { kvStore } from "@quark/drive";
import {
  type BunTimeoutCapableServer,
  createDownloadProxyApp,
} from "./download-proxy.ts";
import { apiRoutes } from "./router.ts";
import { handleMcpRequest } from "./mcp.ts";
import { vncApp } from "./vnc.ts";
import { devtoolsApp } from "./devtools.ts";
import { webuiApp } from "./webui.ts";

let activeServer: BunTimeoutCapableServer | null = null;

export const app = new Elysia({
  name: "quark-cloud-drive",
  serve: {
    idleTimeout: 120,
    maxRequestBodySize: 2 * 1024 * 1024,
    development: process.env.QUARK_DEV === "1",
  },
})
  .use(
    openapi({
      path: "/",
      specPath: "/spec.json",
      mapJsonSchema: {
        zod: (schema: z.ZodType) =>
          z.toJSONSchema(schema, { unrepresentable: "any", io: "input" }),
      },
      documentation: {
        info: {
          title: "Quark Cloud Drive API",
          version: "2.0.0",
          description:
            "Quark Drive JSON API, zero-disk HTTP Range streaming links, and native download engine. " +
            "Use /login/qrcode to sign in, and /mcp for drive tools.",
        },
      },
    }),
  )
  .get(
    "/healthz",
    () =>
      new Response('{"ok":true}', {
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    { detail: { hide: true } },
  )
  // Internal ops: recently recorded task history (read-only convenience for debugging/ops).
  .get(
    "/history",
    async () => {
      const tasks = await kvStore.listTasks(50);
      return { tasks };
    },
    { detail: { hide: true } },
  )
  // Zero-disk signed HTTP/Range streaming proxy (`/dl/:token/:filename`).
  .use(createDownloadProxyApp(() => activeServer))
  // MCP over Streamable HTTP (stateless WebStandard transport).
  .all("/mcp", ({ request }) => handleMcpRequest(request), {
    detail: { hide: true },
  })
  // noVNC page + native Bun WebSocket→VNC TCP bridge.
  .use(vncApp)
  // Chrome DevTools page + native Bun WebSocket→CDP proxy bridge.
  .use(devtoolsApp)
  // Built WebUI SPA (`/webui`).
  .use(webuiApp)
  // Contracted REST + SSE API surface.
  .use(apiRoutes);

export type App = typeof app;

export function startService(): void {
  app.listen(SERVER_PORT);
  activeServer = app.server;
  log.info(
    `API listening on http://localhost:${SERVER_PORT} (webui: /webui, manager: /manager)`,
  );
  log.debug(`API docs: http://localhost:${SERVER_PORT}/`);
  log.debug(`OpenAPI spec: http://localhost:${SERVER_PORT}/spec.json`);
}
