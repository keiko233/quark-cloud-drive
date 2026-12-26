import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebUiApp } from "./webui.ts";

describe("webui surface", () => {
  test("redirects /webui to /webui/", async () => {
    const app = createWebUiApp("/nonexistent");
    const res = await app.handle(new Request("http://localhost/webui"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/webui/");
  });

  test("serves index.html, hashed assets, SPA fallback, and rejects traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quark-webui-test-"));
    try {
      mkdirSync(join(dir, "assets"), { recursive: true });
      writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>OK</body></html>");
      writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log('hi');");

      const app = createWebUiApp(dir);

      const index = await app.handle(new Request("http://localhost/webui/"));
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toStartWith("text/html");
      expect(await index.text()).toContain("OK");

      const asset = await app.handle(
        new Request("http://localhost/webui/assets/app-abc123.js"),
      );
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toStartWith("application/javascript");
      expect(asset.headers.get("cache-control")).toContain("immutable");
      expect(await asset.text()).toContain("console.log");

      const spaRoute = await app.handle(
        new Request("http://localhost/webui/downloads"),
      );
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain("OK");

      const missingAsset = await app.handle(
        new Request("http://localhost/webui/assets/missing.js"),
      );
      expect(missingAsset.status).toBe(404);

      const traversal = await app.handle(
        new Request("http://localhost/webui/%2e%2e/package.json"),
      );
      expect(traversal.status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
