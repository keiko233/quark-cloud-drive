import assert, { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "bun:test";
import { connectOverCdp } from "./cdp-client.ts";

interface MockCdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function startMockCdpServer() {
  const methodsSeen: string[] = [];
  const closedTargets: string[] = [];
  let lastCookieUrls: unknown = null;
  const targets = [
    {
      targetId: "t-home",
      type: "page",
      title: "夸克网盘",
      url: "uccd://quark/renderer/index.html#/list/all",
    },
    {
      targetId: "t-share",
      type: "page",
      title: "Share",
      url: "uccd://quark/renderer/share-link-window.html",
    },
    {
      targetId: "t-worker",
      type: "worker",
      title: "urlDetect",
      url: "uccd://quark/workers/urlDetect.js",
    },
  ];

  let activeSocket: Bun.ServerWebSocket<unknown> | null = null;

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/json/version") {
        // Deliberately return a different port in webSocketDebuggerUrl to
        // verify connectOverCdp rewrites the endpoint to the requested host.
        return Response.json({
          Browser: "Chrome/100.0.4896.143",
          webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/mock-1",
        });
      }
      if (url.pathname.startsWith("/devtools/browser/")) {
        if (srv.upgrade(req)) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        activeSocket = ws;
      },
      message(ws, raw) {
        const cmd = JSON.parse(String(raw)) as MockCdpCommand;
        methodsSeen.push(cmd.method);

        switch (cmd.method) {
          case "Target.setDiscoverTargets":
            ws.send(JSON.stringify({ id: cmd.id, result: {} }));
            return;
          case "Target.getTargets":
            ws.send(JSON.stringify({ id: cmd.id, result: { targetInfos: targets } }));
            return;
          case "Target.attachToTarget":
            ws.send(JSON.stringify({
              id: cmd.id,
              result: { sessionId: `sess-${cmd.params?.targetId}` },
            }));
            return;
          case "Target.closeTarget": {
            const targetId = String(cmd.params?.targetId ?? "");
            closedTargets.push(targetId);
            ws.send(JSON.stringify({ id: cmd.id, result: { success: true } }));
            ws.send(JSON.stringify({
              method: "Target.targetDestroyed",
              params: { targetId },
            }));
            return;
          }
          case "Network.getCookies":
            lastCookieUrls = cmd.params?.urls ?? null;
            ws.send(JSON.stringify({
              id: cmd.id,
              result: {
                cookies: [
                  {
                    name: "__puus",
                    value: "puus-secret",
                    domain: ".quark.cn",
                    path: "/",
                    expires: 1_900_000_000,
                    httpOnly: true,
                    secure: true,
                  },
                ],
              },
            }));
            return;
          case "Page.bringToFront":
          case "Input.dispatchMouseEvent":
            ws.send(JSON.stringify({ id: cmd.id, result: {} }));
            return;
          case "Runtime.evaluate": {
            const expr = String(cmd.params?.expression ?? "");
            if (expr.includes("document.readyState")) {
              ws.send(JSON.stringify({
                id: cmd.id,
                result: { result: { type: "string", value: "complete" } },
              }));
              return;
            }
            if (expr.includes("THROW_REMOTE")) {
              ws.send(JSON.stringify({
                id: cmd.id,
                result: {
                  exceptionDetails: {
                    text: "Uncaught",
                    exception: { description: "Error: remote boom" },
                  },
                },
              }));
              return;
            }
            const fn = new Function(`return (${expr});`);
            Promise.resolve(fn()).then((value) => {
              ws.send(JSON.stringify({
                id: cmd.id,
                result: { result: { type: typeof value, value } },
              }));
            });
            return;
          }
          default:
            ws.send(JSON.stringify({
              id: cmd.id,
              error: { code: -32601, message: `Unsupported ${cmd.method}` },
            }));
        }
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    methodsSeen,
    closedTargets,
    getLastCookieUrls: () => lastCookieUrls,
    emitEvent(method: string, params: Record<string, unknown>, sessionId?: string) {
      activeSocket?.send(JSON.stringify(
        sessionId ? { method, params, sessionId } : { method, params },
      ));
    },
    stop() {
      server.stop(true);
    },
  };
}

test("connectOverCdp discovers page targets lazily without enabling heavy domains", async () => {
  const mock = startMockCdpServer();
  try {
    const browser = await connectOverCdp(mock.url, { timeoutMs: 2_000 });
    assertEquals(browser.isConnected(), true);

    const context = browser.contexts()[0]!;
    assertEquals(
      context.pages().map((p) => p.url()),
      [
        "uccd://quark/renderer/index.html#/list/all",
        "uccd://quark/renderer/share-link-window.html",
      ],
    );
    // Neither Network.enable nor Runtime.enable nor Target.attachToTarget ran yet.
    assertEquals(mock.methodsSeen.includes("Network.enable"), false);
    assertEquals(mock.methodsSeen.includes("Runtime.enable"), false);
    assertEquals(mock.methodsSeen.includes("Target.attachToTarget"), false);

    const home = context.pages()[0]!;
    await home.waitForLoadState("domcontentloaded");
    const sum = await home.evaluate(
      async (input: { a: number; b: number }) => input.a + input.b,
      { a: 19, b: 23 },
    );
    assertEquals(sum, 42);

    const cookies = await home.getCookies!(["https://pan.quark.cn/"]);
    assertEquals(cookies.length, 1);
    assertEquals(cookies[0]?.name, "__puus");
    assertEquals(cookies[0]?.httpOnly, true);
    assertEquals(mock.getLastCookieUrls(), ["https://pan.quark.cn/"]);
    assertEquals(mock.methodsSeen.includes("Network.enable"), false);

    await assert.rejects(
      home.evaluate(() => {
        throw new Error("THROW_REMOTE");
      }),
      /remote boom/,
    );

    // Extra background windows can be pruned cleanly while preserving index.html.
    const pruned = await browser.closeExtraPages!(["renderer/index.html"]);
    assertEquals(pruned, 1);
    assertEquals(mock.closedTargets, ["t-share"]);
    assertEquals(context.pages().length, 1);

    // New login popup target emission + mouse click + crash notification.
    const nextPagePromise = context.waitForEvent("page", { timeout: 2_000 });
    mock.emitEvent("Target.targetCreated", {
      targetInfo: {
        targetId: "t-login",
        type: "page",
        url: "uccd://quark/renderer/login-window.html",
      },
    });
    const loginPage = await nextPagePromise;
    assertEquals(loginPage.url(), "uccd://quark/renderer/login-window.html");
    await loginPage.bringToFront();
    await loginPage.mouse.click(120, 45);

    let crashed = false;
    home.on("crash", () => {
      crashed = true;
    });
    mock.emitEvent("Inspector.targetCrashed", {}, "sess-t-home");
    await Bun.sleep(10);
    assertEquals(crashed, true);

    let disconnected = false;
    browser.once("disconnected", () => {
      disconnected = true;
    });
    await browser.close();
    assertEquals(browser.isConnected(), false);
    assertEquals(disconnected, true);
  } finally {
    mock.stop();
  }
});
