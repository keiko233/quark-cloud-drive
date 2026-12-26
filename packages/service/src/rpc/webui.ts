// Built WebUI static asset server mounted at `/webui`.
//
// Serves the Vite + TanStack Router SPA from WEBUI_STATIC_DIR,
// `/opt/quark-app/webui` (Docker production image), or `<cwd>/web/dist`
// (local repo checkout).

import { Elysia } from "elysia";
import { existsSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { log, WEBUI_STATIC_DIR } from "@quark/config";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function resolveWebUiRoot(): string | null {
  const candidates = WEBUI_STATIC_DIR
    ? [resolve(WEBUI_STATIC_DIR)]
    : [
        "/opt/quark-app/webui",
        resolve(process.cwd(), "web/dist"),
        resolve(import.meta.dir, "../../../../web/dist"),
      ];

  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

function assetPath(root: string, rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const filePath = resolve(root, decoded);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return filePath === root || filePath.startsWith(prefix) ? filePath : null;
}

function serveIndex(root: string): Response {
  const indexPath = resolve(root, "index.html");
  return new Response(Bun.file(indexPath), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

function looksLikeAssetRequest(normalized: string): boolean {
  if (normalized.startsWith("assets/")) return true;
  const name = basename(normalized);
  return name.includes(".") && !name.endsWith(".html");
}

export function createWebUiApp(overrideRoot?: string) {
  const getRoot = () => overrideRoot ?? resolveWebUiRoot();

  return new Elysia({ name: overrideRoot ? "webui-custom" : "webui" })
    .get(
      "/webui",
      ({ request, redirect }) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/webui") {
          return redirect("/webui/");
        }
        const root = getRoot();
        if (!root) {
          return new Response(
            "WebUI assets unavailable. Run `cd web && bun run build` or set WEBUI_STATIC_DIR.",
            {
              status: 503,
              headers: { "content-type": "text/plain; charset=utf-8" },
            },
          );
        }
        return serveIndex(root);
      },
      { detail: { hide: true } },
    )
    .get(
      "/webui/*",
      ({ params }) => {
        const root = getRoot();
        if (!root) {
          return new Response(
            "WebUI assets unavailable. Run `cd web && bun run build` or set WEBUI_STATIC_DIR.",
            {
              status: 503,
              headers: { "content-type": "text/plain; charset=utf-8" },
            },
          );
        }

        const rawPath = params["*"] ?? "";
        const normalized = rawPath.replace(/^\/+/, "");

        if (normalized === "" || normalized === "index.html") {
          return serveIndex(root);
        }

        const filePath = assetPath(root, normalized);
        if (!filePath) {
          return new Response("not found", { status: 404 });
        }

        // Guard against traversal attempts even before statSync.
        if (rawPath.includes("..") || filePath === root) {
          return new Response("not found", { status: 404 });
        }

        try {
          if (statSync(filePath).isFile()) {
            const extIdx = filePath.lastIndexOf(".");
            const ext = extIdx >= 0 ? filePath.slice(extIdx).toLowerCase() : "";
            const isHashedAsset = normalized.startsWith("assets/");
            return new Response(Bun.file(filePath), {
              status: 200,
              headers: {
                "content-type": MIME[ext] ?? "application/octet-stream",
                "cache-control": isHashedAsset
                  ? "public, max-age=31536000, immutable"
                  : "no-cache",
              },
            });
          }
        } catch {
          // Fall through to missing-asset check or SPA fallback.
        }

        if (looksLikeAssetRequest(normalized)) {
          return new Response("not found", { status: 404 });
        }

        return serveIndex(root);
      },
      { detail: { hide: true } },
    );
}

export const webuiApp = createWebUiApp();

log.debug(
  `WebUI page: /webui (assets: ${WEBUI_STATIC_DIR || "auto (/opt/quark-app/webui or web/dist)"})`,
);
