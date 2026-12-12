import type { CdpBrowserContext, CdpPage } from "./browser/cdp-client.ts";

function normalizeUccdUrl(url: string): string {
  return url
    .replace(/^uccd:\/\/[^/]+\/?/, "")
    .replace(/^\.\.\//, "");
}

function matchPageUrl(pageUrl: string, targetUrl: string): boolean {
  const pagePath = normalizeUccdUrl(pageUrl);
  const targetPath = normalizeUccdUrl(targetUrl);

  return pageUrl.startsWith(targetUrl) ||
    pagePath.startsWith(targetPath) ||
    pagePath.endsWith(targetPath);
}

export function findPageByUrl(
  context: CdpBrowserContext,
  targetUrl: string | readonly string[],
): CdpPage | undefined {
  const targetUrls = Array.isArray(targetUrl) ? targetUrl : [targetUrl];
  return context.pages().find((page) =>
    targetUrls.some((targetUrl) => matchPageUrl(page.url(), targetUrl))
  );
}
