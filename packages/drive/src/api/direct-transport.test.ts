import { expect, test } from "bun:test";
import {
  createDirectQuarkTransport,
  flushDirectPuus,
} from "./direct-transport.ts";
import { cookieStore } from "../store/cookie-store.ts";

test("createDirectQuarkTransport sends Quark headers and merges Set-Cookie", async () => {
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=old");

  let capturedHeaders: Headers | undefined;
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify({ code: 0, data: {} }), {
      status: 200,
      headers: {
        "set-cookie": "__puus=rotated; Path=/; HttpOnly",
      },
    });
  }) as unknown as typeof fetch;

  const transport = createDirectQuarkTransport({ fetchImpl: mockFetch });
  const res = await transport({
    url: "https://drive-pc.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc",
  });

  expect(res.status).toBe(200);
  expect(capturedHeaders?.get("cookie")).toContain("__pus=abc");
  expect(capturedHeaders?.get("referer")).toBe("https://pan.quark.cn/");
  expect(capturedHeaders?.get("user-agent")).toContain("quark-cloud-drive/");
  expect(cookieStore.getCookies()["__puus"]).toBe("rotated");
  await cookieStore.clear();
});

test("flushDirectPuus rotates __puus via auth/pc/flush", async () => {
  await cookieStore.clear();
  await cookieStore.setFromHeader("__pus=abc; __puus=stale");

  const mockFetch = (async () =>
    new Response("{}", {
      status: 200,
      headers: { "set-cookie": "__puus=fresh; Path=/; HttpOnly" },
    })) as unknown as typeof fetch;

  const rotated = await flushDirectPuus({ fetchImpl: mockFetch });
  expect(rotated).toBe(true);
  expect(cookieStore.getCookies()["__puus"]).toBe("fresh");
  await cookieStore.clear();
});
