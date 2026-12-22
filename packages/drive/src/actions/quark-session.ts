import { IS_HEADLESS_MODE } from "@quark/config";
import type { CdpPage } from "../browser/cdp-client.ts";
import { getHomePage } from "../browser/page-utils.ts";
import { requestInRenderer } from "../browser/renderer-http.ts";
import type { QuarkTransport } from "../api/http.ts";
import { createDirectQuarkTransport } from "../api/direct-transport.ts";

/** Native downloads use the home renderer's store; no UI controls are involved. */
export async function getQuarkPage(): Promise<CdpPage> {
  const page = getHomePage();
  await page.waitForLoadState("domcontentloaded");
  return page;
}

export function getQuarkTransport(page?: CdpPage): QuarkTransport {
  if (IS_HEADLESS_MODE && !page) {
    return createDirectQuarkTransport();
  }
  const target = page ?? getHomePage();
  return (request) => requestInRenderer(target, request);
}
