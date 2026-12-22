import { expect, test } from "bun:test";
import {
  buildDownloadCapabilityPath,
  buildRfc6266ContentDisposition,
  signDownloadToken,
  verifyDownloadToken,
} from "./download-token.ts";

const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("signDownloadToken and verifyDownloadToken round-trip and enforce expiry", () => {
  const token = signDownloadToken(
    { fid: "fid-99", exp: 2_000_000, disp: "inline" },
    SECRET,
  );
  const verified = verifyDownloadToken(token, SECRET, 1_999_000_000);
  expect(verified).toEqual({
    v: 1,
    fid: "fid-99",
    exp: 2_000_000,
    disp: "inline",
  });

  // Expired at exact boundary or after.
  expect(verifyDownloadToken(token, SECRET, 2_000_000_000)).toBeNull();
  // Wrong secret or tampered payload rejected.
  expect(verifyDownloadToken(token, "wrong-secret", 1_000_000_000)).toBeNull();
  expect(verifyDownloadToken(`${token}a`, SECRET, 1_000_000_000)).toBeNull();
  expect(verifyDownloadToken("malformed", SECRET, 1_000_000_000)).toBeNull();
});

test("buildDownloadCapabilityPath and buildRfc6266ContentDisposition handle CJK and quotes safely", () => {
  const path = buildDownloadCapabilityPath("tok.sig", "流浪地球2 (4K)/片段.mkv");
  expect(path).toBe(
    "/dl/tok.sig/%E6%B5%81%E6%B5%AA%E5%9C%B0%E7%90%832%20(4K)_%E7%89%87%E6%AE%B5.mkv",
  );

  const header = buildRfc6266ContentDisposition(
    "attachment",
    '测试 "电影" (2026)\'s.mp4',
  );
  expect(header).toBe(
    "attachment; filename=\"__ ____ (2026)'s.mp4\"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20%22%E7%94%B5%E5%BD%B1%22%20%282026%29%27s.mp4",
  );
});
