/** Quark drive capabilities: JSON API operations and native local transfers. */
export {
  captureQuarkDownloadAuth,
  clearDownloadTargetCache,
  createFolder,
  deleteCachedDownloadTarget,
  deleteFiles,
  getCachedDownloadTarget,
  listDownloads,
  hasActiveDownloads,
  getFile,
  fetchQuarkTaskCounts,
  moveFiles,
  prepareDownloadLink,
  renameFile,
  resolveStreamDownloadTarget,
  saveShare,
  setCachedDownloadTarget,
  getShareImport,
  listFiles,
  loginStatus,
  readLoginStateRaw,
  startDownload,
  listCloudTasks,
  controlDownloads,
  controlCloudTasks,
  getAccount,
} from "./actions/index.ts";
export type {
  CachedDownloadTarget,
  CreateDownloadLinkInput,
  CreateFolderInput,
  DeleteFilesInput,
  MoveFilesInput,
  PreparedDownloadLink,
  RenameFileInput,
  ResolveStreamTargetOptions,
} from "./actions/index.ts";
export {
  buildDownloadCapabilityPath,
  buildRfc6266ContentDisposition,
  getDownloadLinkSecret,
  sanitizeDownloadPathName,
  signDownloadToken,
  verifyDownloadToken,
} from "./stream/download-token.ts";
export type {
  DownloadLinkDisposition,
  DownloadTokenClaims,
} from "./stream/download-token.ts";
export {
  isQuarkInputError,
  QuarkInputError,
  resolveDownloadTargetDir,
} from "./download-targets.ts";
export type {
  ResolvedDownloadTarget,
  ResolveDownloadTargetOptions,
} from "./download-targets.ts";
export { getQuarkTransport } from "./actions/quark-session.ts";
export { connectOverCdp } from "./browser/cdp-client.ts";
export type {
  CdpBrowser,
  CdpBrowserContext,
  CdpCookie,
  CdpMouse,
  CdpPage,
  CdpValueHandle,
} from "./browser/cdp-client.ts";
export {
  clearBrowser,
  getBrowser,
  getOperationQueue,
  setBrowser,
} from "./browser/context.ts";
export {
  getBrowserContext,
  getHomePage,
} from "./browser/page-utils.ts";
export { kvStore } from "./store/kv.ts";
export { cookieStore } from "./store/cookie-store.ts";
export { createDirectQuarkTransport, flushDirectPuus } from "./api/direct-transport.ts";
export { probeQuarkLogin } from "./api/user-info-api.ts";
export { nativeDownloader, NativeHeadlessDownloader } from "./stream/native-downloader.ts";
export { loginStatusCache } from "./cache/caches.ts";
export type { TaskRecord } from "./store/kv.ts";
export { attachStoreHooks } from "./store/hooks.ts";
export { getRuntimeConfig, updateRuntimeConfig } from "./store/config.ts";
export { Channel, OperationQueue } from "./queue/operation-queue.ts";
export { findPageByUrl } from "./utils.ts";
export {
  QUARK_HOME_PAGE_URL,
  QUARK_LOGIN_PAGE_URL,
  QUARK_MEMBER_PAGE_URL,
} from "./consts.ts";

export { QuarkApiError, isQuarkLoginError } from "./api/http.ts";
