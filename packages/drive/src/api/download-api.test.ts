import { expect, test } from "bun:test";
import {
  buildQuarkAuthFlushUrl,
  buildQuarkFileDownloadUrl,
  fetchQuarkFileDownload,
  parseQuarkFileDownloadEntry,
} from "./download-api.ts";
import { QuarkApiError } from "./http.ts";

test("buildQuarkFileDownloadUrl and buildQuarkAuthFlushUrl include pr/fr base params", () => {
  const dl = new URL(buildQuarkFileDownloadUrl());
  expect(dl.origin).toBe("https://drive-pc.quark.cn");
  expect(dl.pathname).toBe("/1/clouddrive/file/download");
  expect(dl.searchParams.get("pr")).toBe("ucpro");
  expect(dl.searchParams.get("fr")).toBe("pc");

  const flush = new URL(buildQuarkAuthFlushUrl());
  expect(flush.pathname).toBe("/1/clouddrive/auth/pc/flush");
  expect(flush.searchParams.get("pr")).toBe("ucpro");
});

test("parseQuarkFileDownloadEntry normalizes fields and rejects missing download_url", () => {
  const parsed = parseQuarkFileDownloadEntry({
    fid: "f-1",
    file_name: "movie.mkv",
    size: 4_294_967_296,
    md5: "abc123",
    format_type: "video/x-matroska",
    download_url: "https://dl-pc-zb.drive.quark.cn/file/movie.mkv?auth_key=1",
  });
  expect(parsed.fid).toBe("f-1");
  expect(parsed.name).toBe("movie.mkv");
  expect(parsed.sizeBytes).toBe(4_294_967_296);
  expect(parsed.md5).toBe("abc123");
  expect(parsed.formatType).toBe("video/x-matroska");
  expect(parsed.downloadUrl).toContain("dl-pc-zb.drive.quark.cn");

  expect(() => parseQuarkFileDownloadEntry({ fid: "f-1" })).toThrow(
    QuarkApiError,
  );
});

test("fetchQuarkFileDownload posts fid batch and returns matched entry", async () => {
  const seen: Array<{ method?: string; url: string; body?: unknown }> = [];
  const entry = await fetchQuarkFileDownload(async (req) => {
    seen.push(req);
    return {
      status: 200,
      text: JSON.stringify({
        code: 0,
        message: "ok",
        data: [
          {
            fid: "fid-42",
            file_name: "demo.mp4",
            size: 1024,
            download_url: "https://dl-pc-zb.drive.quark.cn/demo.mp4",
          },
        ],
        metadata: {},
      }),
    };
  }, "fid-42");

  expect(seen.length).toBe(1);
  expect(seen[0]?.method).toBe("POST");
  expect(seen[0]?.body).toEqual({
    fids: ["fid-42"],
    support_error_code: ["41060"],
  });
  expect(entry.downloadUrl).toBe("https://dl-pc-zb.drive.quark.cn/demo.mp4");
});
