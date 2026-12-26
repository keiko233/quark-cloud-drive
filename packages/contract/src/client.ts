import { z } from "zod";
import {
  ClientEventSchema,
  QuarkCreateFolderResultSchema,
  QuarkDeleteFilesResultSchema,
  QuarkDownloadControlResultSchema,
  QuarkDownloadLinkSchema,
  QuarkDownloadOperationSchema,
  QuarkDownloadQueueSchema,
  QuarkDownloadStartResultSchema,
  QuarkFileInfoSchema,
  QuarkFileListSchema,
  QuarkLoginStatusSchema,
  QuarkMoveFilesResultSchema,
  QuarkRenameFileResultSchema,
  SetLoginCookieInputSchema,
  SetLoginCookieResultSchema,
  QuarkShareImportSchema,
  QuarkShareSubmissionSchema,
  QuarkShareUrlSchema,
  QuarkTaskListSchema,
  QuarkTaskOperationSchema,
  QuarkTaskStatusFilterSchema,
  QuarkUpdateTaskResultSchema,
  QuarkUserInfoSchema,
  RawOptionSchema,
  RuntimeConfigPatchSchema,
  RuntimeConfigSchema,
  RuntimeStatusSchema,
  ServerEventSchema,
  ServerStatusSchema,
} from "./schemas.ts";

export interface RouteContractSpec<
  TQuery extends z.ZodType | undefined = z.ZodType | undefined,
  TBody extends z.ZodType | undefined = z.ZodType | undefined,
  TOutput extends z.ZodType | undefined = z.ZodType | undefined,
> {
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly description: string;
  readonly query?: TQuery;
  readonly body?: TBody;
  readonly output?: TOutput;
  readonly sse?: true;
  readonly binary?: true;
  readonly mcp?: {
    readonly tool: true;
    readonly readOnlyHint?: boolean;
  };
}

/**
 * Shared REST & MCP contract. Single source of truth for Elysia route schemas,
 * OpenAPI documentation metadata, and MCP tool definitions.
 */
export const clientContract = {
  config: {
    method: "GET",
    path: "/config",
    description: "Read the persisted idle monitor settings.",
    output: RuntimeConfigSchema,
  },

  updateConfig: {
    method: "PATCH",
    path: "/config",
    description: "Patch and persist idle monitor settings.",
    body: RuntimeConfigPatchSchema,
    output: RuntimeConfigSchema,
  },

  status: {
    method: "GET",
    path: "/status",
    description: [
      "Quantified runtime status: process, login renderer, cloud tasks,",
      "operation queue, health score, monitor decision, and guard state.",
    ].join("\n"),
    output: RuntimeStatusSchema,
  },

  events: {
    method: "GET",
    path: "/events",
    description: [
      "SSE event bus: queue status changes, mirrored server process",
      "transitions, monitor (idle/sleep) decisions, and operation",
      "lifecycle events.",
    ].join("\n"),
    sse: true,
    output: ClientEventSchema,
  },

  loginQRCode: {
    method: "GET",
    path: "/login/qrcode",
    description: [
      "Capture the Quark sign-in QR code as a PNG image. " +
      "Use when login_status reports the account is signed out.",
    ].join("\n"),
    binary: true,
    mcp: { tool: true, readOnlyHint: false },
  },

  setLoginCookie: {
    method: "POST",
    path: "/login/cookie",
    description: [
      "Persist a `.quark.cn` Cookie header into SQLite and immediately verify",
      "login status. Primary sign-in/refresh mechanism for experimental",
      "`QUARK_MODE=headless` (pure-Bun, zero-Wine) deployments.",
    ].join("\n"),
    body: SetLoginCookieInputSchema,
    output: SetLoginCookieResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  loginStatus: {
    method: "GET",
    path: "/login/status",
    description: [
      "Probe Quark's authenticated member API to report whether the session",
      "is logged in. `loggedIn` is false when Quark answers 401/`31001`.",
    ].join("\n"),
    query: z.object({ raw: RawOptionSchema }).strict(),
    output: QuarkLoginStatusSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  getAccount: {
    method: "GET",
    path: "/account",
    description: "Read the signed-in account's used and total capacity.",
    query: z.object({ raw: RawOptionSchema }).strict(),
    output: QuarkUserInfoSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  listFiles: {
    method: "GET",
    path: "/files",
    description: [
      "List a folder straight from Quark's JSON file API. `fid` is the only",
      "locator; it defaults to the drive root `0`, and every item carries its",
      "own `fid`.",
    ].join("\n"),
    query: z.object({
      fid: z.string().trim().min(1).optional(),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkFileListSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  getFile: {
    method: "GET",
    path: "/files/info",
    description: [
      "Resolve one file or folder by `fid` via Quark's file/info API: name,",
      "parent `dirFid`, size, type, and modification time.",
    ].join("\n"),
    query: z.object({
      fid: z.string().trim().min(1),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkFileInfoSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  renameFile: {
    method: "POST",
    path: "/files/rename",
    description: "Rename a file or folder by `fid` via Quark's file/rename API.",
    body: z.object({
      fid: z.string().trim().min(1),
      name: z.string().trim().min(1).describe(
        "New file or folder name (must not contain `/` or `\\`).",
      ),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkRenameFileResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  moveFiles: {
    method: "POST",
    path: "/files/move",
    description:
      "Move one or more files or folders (`fids`) into destination folder `toFid`.",
    body: z.object({
      fids: z.array(z.string().trim().min(1)).min(1),
      toFid: z.string().trim().min(1),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkMoveFilesResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  createFolder: {
    method: "POST",
    path: "/files/mkdir",
    description:
      "Create a new folder under `parentFid` (defaults to the drive root `0`).",
    body: z.object({
      parentFid: z.string().trim().min(1).optional(),
      name: z.string().trim().min(1).describe(
        "New folder name (must not contain `/` or `\\`).",
      ),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkCreateFolderResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  deleteFiles: {
    method: "POST",
    path: "/files/delete",
    description: "Delete one or more files or folders by `fids`.",
    body: z.object({
      fids: z.array(z.string().trim().min(1)).min(1),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkDeleteFilesResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  startDownload: {
    method: "POST",
    path: "/downloads",
    description:
      "Queue a file or an entire folder by fid in the local Downloads directory " +
      "(or an optional allowlisted targetDir subpath / mount alias). " +
      "This returns a task ID when queued; use list_downloads with that ID and " +
      "wait for status=finish before treating the file as available.",
    body: z.object({
      fid: z.string().trim().min(1),
      targetDir: z.string().trim().min(1).optional().describe(
        "Optional destination directory relative to Downloads or prefixed with an allowlisted mount alias from QUARK_DOWNLOAD_DIRS (e.g. `movies/2026` or `media/anime`).",
      ),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkDownloadStartResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  createDownloadLink: {
    method: "POST",
    path: "/downloads/links",
    description:
      "Mint a short-lived signed zero-disk streaming URL (`/dl/<token>/<filename>`) for a file fid. " +
      "External HTTP clients, browsers, media players, and aria2c can fetch or Range-seek (`206`) " +
      "the returned URL directly without Quark cookies or custom headers.",
    body: z.object({
      fid: z.string().trim().min(1),
      ttlSeconds: z.number().int().min(60).max(7 * 86_400).optional().describe(
        "Signed link lifetime in seconds (60 to 604800; defaults to QUARK_LINK_TTL_SECONDS, 3600).",
      ),
      inline: z.boolean().optional().describe(
        "When true, serve `Content-Disposition: inline` by default for media playback instead of `attachment`.",
      ),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkDownloadLinkSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  listDownloads: {
    method: "GET",
    path: "/downloads",
    description:
      "List local transfers and their progress, destination and errors. " +
      "Pass the taskId returned by start_download to track one transfer.",
    query: z.object({
      taskId: z.string().trim().min(1).optional(),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkDownloadQueueSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  controlDownloads: {
    method: "PATCH",
    path: "/downloads",
    description: [
      "Pause, resume or cancel local downloads by `taskIds`. `cancel` also",
      "removes the task from the app's list. Partial cleanup is best effort.",
    ].join("\n"),
    body: z.object({
      taskIds: z.array(z.string().trim().min(1)).min(1),
      operation: QuarkDownloadOperationSchema,
      raw: RawOptionSchema,
    }),
    output: QuarkDownloadControlResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  listCloudTasks: {
    method: "GET",
    path: "/cloud-tasks",
    description: [
      "Read Quark's cloud tasks (offline downloads, cloud saves, unzips,",
      "uploads) with per-status counts. Use list_downloads for local transfers.",
    ].join("\n"),
    query: z.object({
      status: QuarkTaskStatusFilterSchema.optional(),
      type: z.string().trim().min(1).optional(),
      size: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().trim().min(1).optional(),
      raw: RawOptionSchema,
    }).strict(),
    output: QuarkTaskListSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  controlCloudTasks: {
    method: "PATCH",
    path: "/cloud-tasks",
    description: [
      "`resume` (also retries) or `delete` one or more cloud tasks by",
      "`taskIds`. These are cloud tasks, separate from local downloads.",
    ].join("\n"),
    body: z.object({
      taskIds: z.array(z.string().trim().min(1)).min(1),
      operation: QuarkTaskOperationSchema,
      raw: RawOptionSchema,
    }),
    output: QuarkUpdateTaskResultSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  saveShare: {
    method: "POST",
    path: "/share-imports",
    description:
      "Submit a Quark share to be saved into your cloud drive. " +
      "Use a pan.quark.cn share URL or a share ID, with optional passcode " +
      "and destination folder fid (defaults to 来自：分享; use 0 for root). " +
      "The returned task is only submitted. Check get_share_import to confirm completion.",
    body: z.object({
      url: QuarkShareUrlSchema,
      passcode: z.string().trim().min(1).optional(),
      toFid: z.string().trim().min(1).optional(),
    }).strict(),
    output: QuarkShareSubmissionSchema,
    mcp: { tool: true, readOnlyHint: false },
  },

  getShareImport: {
    method: "GET",
    path: "/share-imports",
    description:
      "Check a share save using the task ID from save_share. " +
      "Only status=completed confirms the save. savedFids contains IDs reported by Quark.",
    query: z.object({
      taskId: z.string().trim().min(1),
      retryIndex: z.coerce.number().int().min(0).optional().describe(
        "Use nextRetryIndex from the previous poll; omit on the first poll.",
      ),
    }).strict(),
    output: QuarkShareImportSchema,
    mcp: { tool: true, readOnlyHint: true },
  },

  // HTTP-only operator controls.
  manager: {
    status: {
      method: "GET",
      path: "/manager/status",
      description: [
        "Snapshot of the Quark process state: state, tracked PID, CDP",
        "liveness, last CDP activity, and lifecycle counters.",
      ].join("\n"),
      output: ServerStatusSchema,
    },

    start: {
      method: "POST",
      path: "/manager/start",
      description: [
        "Start Quark. Idempotent — safe to",
        "call when already running. Returns the current launch state.",
      ].join("\n"),
      output: ServerStatusSchema,
    },

    stop: {
      method: "POST",
      path: "/manager/stop",
      description: "Stop Quark and free its process group. Idempotent.",
      output: ServerStatusSchema,
    },

    restart: {
      method: "POST",
      path: "/manager/restart",
      description: "Stop then start. Useful after settings changes.",
      output: ServerStatusSchema,
    },

    events: {
      method: "GET",
      path: "/manager/events",
      description: [
        "SSE stream of process transitions and CDP activity from the",
        "upstream manager. Consumers use this for live status without",
        "polling /manager/status.",
      ].join("\n"),
      sse: true,
      output: ServerEventSchema,
    },
  },
} as const satisfies Record<string, RouteContractSpec | Record<string, RouteContractSpec>>;
