export const API_BASE =
  (import.meta.env.VITE_API_BASE as string | undefined) ??
  (import.meta.env.DEV ? "/api" : "");

export type ProcessState = "stopped" | "starting" | "running";
export type LoginState = "logged_in" | "logged_out" | "unknown";
export type RuntimeHealth = "healthy" | "degraded" | "unhealthy";

export interface QuarkFileListItem {
  fid: string;
  name: string;
  dir: boolean;
  sizeBytes: number | null;
  size: string;
  type: string;
  fileType: number | null;
  formatType: string | null;
  updatedAt: string;
  updatedAtSeconds: number | null;
}

export interface QuarkFileList {
  fid: string;
  items: QuarkFileListItem[];
  total: number;
}

export interface QuarkFileInfo {
  fid: string;
  name: string;
  dir: boolean;
  dirFid: string;
  sizeBytes: number | null;
  fileType: number | null;
  formatType: string | null;
  updatedAtSeconds: number | null;
}

export interface QuarkRenameFileResult {
  fid: string;
  name: string;
}

export interface QuarkMoveFilesResult {
  taskId: string | null;
  fids: string[];
  toFid: string;
  finished: boolean;
}

export interface QuarkCreateFolderResult {
  fid: string;
  name: string;
  parentFid: string;
}

export interface QuarkDeleteFilesResult {
  taskId: string | null;
  fids: string[];
  finished: boolean;
}

export interface QuarkUserInfo {
  capacity: string;
  useCapacity: number | null;
  totalCapacity: number | null;
}

export interface QuarkLoginStatus {
  loggedIn: boolean;
}

export type QuarkDownloadStatus =
  | "error"
  | "new"
  | "init"
  | "ready"
  | "running"
  | "pause"
  | "cancel"
  | "finish"
  | "unknown";

export interface QuarkDownloadTask {
  taskId: string;
  name: string;
  status: QuarkDownloadStatus;
  statusCode: number;
  progressPercent: number;
  sizeBytes: number | null;
  transferredBytes: number | null;
  speedBytesPerSec: number;
  path: string | null;
  error: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  finishedAt: number | null;
}

export interface QuarkDownloadQueue {
  tasks: QuarkDownloadTask[];
  counts: {
    total: number;
    running: number;
    paused: number;
    finished: number;
    failed: number;
  };
}

export interface QuarkDownloadStartResult {
  fid: string;
  name: string;
  dir: boolean;
  sizeBytes: number | null;
  directory: string;
  taskId: string;
}

export interface QuarkDownloadLink {
  fid: string;
  name: string;
  sizeBytes: number | null;
  md5: string | null;
  formatType: string | null;
  path: string;
  url: string;
  expiresAt: number;
  disposition: "attachment" | "inline";
}

export type QuarkDownloadOperation = "pause" | "resume" | "cancel";

export type QuarkTaskStatus = "todo" | "running" | "finish" | "fail" | "pause";
export type QuarkTaskStatusFilter = "all" | QuarkTaskStatus;
export type QuarkTaskOperation = "resume" | "delete";

export interface QuarkTask {
  taskId: string;
  taskType: number;
  taskTypeName: string;
  status: QuarkTaskStatus;
  title: string;
  sizeBytes: number | null;
  transferredBytes: number | null;
  progressPercent: number;
  fileNum: number | null;
  completedNum: number | null;
  dirFid: string | null;
  downloadType: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface QuarkTaskCounts {
  todo: number;
  running: number;
  finish: number;
  fail: number;
  pause: number;
  total: number;
}

export interface QuarkTaskList {
  tasks: QuarkTask[];
  counts: QuarkTaskCounts;
  cursor: string | null;
}

export interface QuarkShareSubmission {
  taskId: string;
  toDirFid: string;
  status: "submitted";
}

export interface QuarkShareImport {
  taskId: string;
  status: "pending" | "completed" | "failed" | "paused";
  savedFids: string[];
  nextRetryIndex: number | null;
  error: string | null;
}

export interface ServerStatus {
  state: ProcessState;
  pid: number | null;
  alive: boolean;
  startedAt: number | null;
  cdpActivityAt: number | null;
  counts: {
    start: number;
    stop: number;
  };
}

export interface BrowserQueueStatus {
  running: boolean;
  current: string | null;
  queued: number;
  total: number;
}

export interface RuntimeConfig {
  enabled: boolean;
  checkIntervalMs: number;
  taskProbeIntervalMs: number;
  activityWindowMs: number;
  stopAfterMs: number;
  stopWhenLoggedOut: boolean;
  stopWhenUnhealthy: boolean;
}

export interface RuntimeStatus {
  generatedAt: number;
  process: ServerStatus;
  login: LoginState;
  tasks: {
    running: number | null;
    checkedAt: number | null;
  };
  queue: BrowserQueueStatus;
  health: RuntimeHealth;
  healthScore: number;
  idleForMs: number;
  monitor: {
    enabled: boolean;
    checkIntervalMs: number;
    lastCheckAt: number | null;
    nextCheckAt: number | null;
    lastDecision: string | null;
    lastReason: string | null;
  };
  guard: {
    blocked: boolean;
    reason: string | null;
  };
  lastError: string | null;
}

export type ClientEvent =
  | { type: "queue"; status: BrowserQueueStatus }
  | { type: "process"; state: ProcessState; source: "server" }
  | { type: "monitor"; decision: "stop"; reason: string }
  | { type: "operation"; key: string; phase: "started" | "done" | "error" }
  | { type: "status"; status: RuntimeStatus };

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${API_BASE}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let body: unknown = undefined;
    try {
      const text = await res.text();
      if (text) {
        try {
          body = JSON.parse(text);
          if (typeof body === "object" && body !== null) {
            const obj = body as Record<string, unknown>;
            if (typeof obj.message === "string") message = obj.message;
            else if (typeof obj.error === "string") message = obj.error;
          }
        } catch {
          body = text;
          message = text.slice(0, 200);
        }
      }
    } catch {
      // ignore read errors
    }
    throw new ApiError(res.status, message, body);
  }

  return (await res.json()) as T;
}

export const api = {
  healthz: () => request<{ ok: boolean }>("/healthz"),
  getStatus: () => request<RuntimeStatus>("/status"),
  getConfig: () => request<RuntimeConfig>("/config"),
  updateConfig: (patch: Partial<RuntimeConfig>) =>
    request<RuntimeConfig>("/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  getLoginStatus: () => request<QuarkLoginStatus>("/login/status"),
  getLoginQrCodeUrl: (bust: number) => `${API_BASE}/login/qrcode?t=${bust}`,
  getAccount: () => request<QuarkUserInfo>("/account"),
  listFiles: (fid = "0") =>
    request<QuarkFileList>(`/files?fid=${encodeURIComponent(fid)}`),
  getFile: (fid: string) =>
    request<QuarkFileInfo>(`/files/info?fid=${encodeURIComponent(fid)}`),
  renameFile: (fid: string, name: string) =>
    request<QuarkRenameFileResult>("/files/rename", {
      method: "POST",
      body: JSON.stringify({ fid, name: name.trim() }),
    }),
  moveFiles: (fids: string[], toFid: string) =>
    request<QuarkMoveFilesResult>("/files/move", {
      method: "POST",
      body: JSON.stringify({ fids, toFid }),
    }),
  createFolder: (name: string, parentFid = "0") =>
    request<QuarkCreateFolderResult>("/files/mkdir", {
      method: "POST",
      body: JSON.stringify({ parentFid, name: name.trim() }),
    }),
  deleteFiles: (fids: string[]) =>
    request<QuarkDeleteFilesResult>("/files/delete", {
      method: "POST",
      body: JSON.stringify({ fids }),
    }),
  startDownload: (input: { fid: string; targetDir?: string }) =>
    request<QuarkDownloadStartResult>("/downloads", {
      method: "POST",
      body: JSON.stringify({
        fid: input.fid,
        ...(input.targetDir?.trim() ? { targetDir: input.targetDir.trim() } : {}),
      }),
    }),
  createDownloadLink: (input: {
    fid: string;
    ttlSeconds?: number;
    inline?: boolean;
  }) =>
    request<QuarkDownloadLink>("/downloads/links", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listDownloads: (taskId?: string) =>
    request<QuarkDownloadQueue>(
      taskId ? `/downloads?taskId=${encodeURIComponent(taskId)}` : "/downloads",
    ),
  controlDownloads: (taskIds: string[], operation: QuarkDownloadOperation) =>
    request<{ success: boolean; taskIds: string[]; operation: QuarkDownloadOperation }>(
      "/downloads",
      {
        method: "PATCH",
        body: JSON.stringify({ taskIds, operation }),
      },
    ),
  listCloudTasks: (params?: {
    status?: QuarkTaskStatusFilter;
    size?: number;
    cursor?: string;
  }) => {
    const search = new URLSearchParams();
    if (params?.status && params.status !== "all") {
      search.set("status", params.status);
    }
    if (params?.size) search.set("size", String(params.size));
    if (params?.cursor) search.set("cursor", params.cursor);
    const qs = search.toString();
    return request<QuarkTaskList>(qs ? `/cloud-tasks?${qs}` : "/cloud-tasks");
  },
  controlCloudTasks: (taskIds: string[], operation: QuarkTaskOperation) =>
    request<{ success: boolean; taskIds: string[]; operation: QuarkTaskOperation }>(
      "/cloud-tasks",
      {
        method: "PATCH",
        body: JSON.stringify({ taskIds, operation }),
      },
    ),
  saveShare: (input: { url: string; passcode?: string; toFid?: string }) =>
    request<QuarkShareSubmission>("/share-imports", {
      method: "POST",
      body: JSON.stringify({
        url: input.url.trim(),
        ...(input.passcode?.trim() ? { passcode: input.passcode.trim() } : {}),
        ...(input.toFid?.trim() ? { toFid: input.toFid.trim() } : {}),
      }),
    }),
  getShareImport: (taskId: string, retryIndex?: number) => {
    const search = new URLSearchParams({ taskId });
    if (typeof retryIndex === "number") {
      search.set("retryIndex", String(retryIndex));
    }
    return request<QuarkShareImport>(`/share-imports?${search.toString()}`);
  },
  managerStart: () => request<ServerStatus>("/manager/start", { method: "POST" }),
  managerStop: () => request<ServerStatus>("/manager/stop", { method: "POST" }),
  managerRestart: () => request<ServerStatus>("/manager/restart", { method: "POST" }),
};
