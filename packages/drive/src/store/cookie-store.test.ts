import { expect, test } from "bun:test";
import {
  cookieStore,
  parseCookieString,
  parseSetCookiePair,
} from "./cookie-store.ts";

test("parseCookieString handles Cookie prefix and semicolons", () => {
  expect(parseCookieString("Cookie: __pus=abc; __puus=xyz; foo=bar=1")).toEqual({
    __pus: "abc",
    __puus: "xyz",
    foo: "bar=1",
  });
});

test("parseSetCookiePair extracts value and detects deletion", () => {
  expect(parseSetCookiePair("__puus=newtoken; Path=/; HttpOnly")).toEqual({
    name: "__puus",
    value: "newtoken",
    delete: false,
  });
  expect(parseSetCookiePair("__puus=; Max-Age=0; Path=/")).toEqual({
    name: "__puus",
    value: "",
    delete: true,
  });
});

test("cookieStore merges Set-Cookie headers and syncs CDP cookies", async () => {
  await cookieStore.clear();
  expect(cookieStore.hasAuthCookies()).toBe(false);

  await cookieStore.setFromHeader("__pus=old; __puus=v1");
  expect(cookieStore.hasAuthCookies()).toBe(true);
  expect(cookieStore.getHeader()).toContain("__pus=old");
  expect(cookieStore.getHeader(new Set(["__puus"]))).toBe("__pus=old");

  await cookieStore.mergeSetCookieHeaders(["__puus=v2; Path=/; HttpOnly"]);
  expect(cookieStore.getCookies()["__puus"]).toBe("v2");

  await cookieStore.syncFromCdpCookies([
    { name: "__kp", value: "kp123", domain: ".quark.cn", path: "/", expires: -1, httpOnly: true, secure: true },
  ]);
  expect(cookieStore.getCookies()["__kp"]).toBe("kp123");
  await cookieStore.clear();
});
