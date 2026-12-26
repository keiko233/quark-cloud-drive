import { Elysia, sse } from "elysia";
import { AppError } from "@quark/contract";
import { clientContract } from "@quark/contract/client";
import type { ClientEvent } from "@quark/contract/schemas";
import {
  Channel,
  controlCloudTasks,
  clearDownloadTargetCache,
  controlDownloads,
  cookieStore,
  createDirectQuarkTransport,
  createFolder,
  deleteFiles,
  getAccount,
  getFile,
  getOperationQueue,
  getRuntimeConfig,
  getShareImport,
  isQuarkInputError,
  isQuarkLoginError,
  listCloudTasks,
  listDownloads,
  listFiles,
  loginStatus,
  loginStatusCache,
  moveFiles,
  prepareDownloadLink,
  probeQuarkLogin,
  QuarkApiError,
  readLoginStateRaw,
  renameFile,
  saveShare,
  startDownload,
  updateRuntimeConfig,
} from "@quark/drive";
import { processManager, streamManagerEvents } from "@quark/manager";
import { IS_HEADLESS_MODE, log } from "@quark/config";
import { loginQRCode } from "../session/login-qrcode.ts";
import { resolveRequestBaseOrigin, type RpcContext } from "./context.ts";
import { sleeper } from "./runtime.ts";
import { withDriveSession } from "../guard.ts";
import {
  clearLoggedOutStopMarker,
  clearManualStop,
  getSavedRuntimeStatus,
  makeRuntimeStatus,
  markManualStop,
} from "../monitor/status.ts";

export interface ProcedureCallOptions {
  context?: RpcContext;
  signal?: AbortSignal;
}

/** Normalize domain errors into structured AppErrors shared by REST & MCP. */
export function normalizeAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isQuarkInputError(error)) {
    return new AppError("BAD_REQUEST", { message: error.message, cause: error });
  }
  if (isQuarkLoginError(error)) {
    return new AppError("UNAUTHORIZED", {
      message: "Sign in to Quark with login_qr_code (GET /login/qrcode) and retry.",
      cause: error,
    });
  }
  if (error instanceof QuarkApiError) {
    return new AppError("BAD_GATEWAY", { message: error.message, cause: error });
  }
  return new AppError("INTERNAL_SERVER_ERROR", {
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  });
}

async function runProcedure<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const normalized = normalizeAppError(error);
    log.error(`API error [${normalized.code}]:`, normalized.message);
    throw normalized;
  }
}

/**
 * Shared business procedures invoked by both Elysia REST routes and MCP tools.
 */
export const driveProcedures = {
  loginQRCode: ({ signal }: ProcedureCallOptions) =>
    runProcedure(async () => {
      const bytes = await loginQRCode(signal);
      return new File([Uint8Array.from(bytes)], "login-qrcode.png", {
        type: "image/png",
      });
    }),

  setLoginCookie: (
    input: { cookie: string; userAgent?: string },
    _opts?: ProcedureCallOptions,
  ) =>
    runProcedure(async () => {
      const savedCookies = await cookieStore.setFromHeader(
        input.cookie,
        input.userAgent,
      );
      loginStatusCache.delete("s");
      clearDownloadTargetCache();
      // Probe the saved cookie directly so wine mode does not wake Wine or
      // check a stale renderer session.
      const status = await probeQuarkLogin(createDirectQuarkTransport())
        .catch(() => ({ loggedIn: false }));
      return { savedCookies, loggedIn: status.loggedIn };
    }),

  loginStatus: (
    query: Parameters<typeof loginStatus>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => loginStatus(query), { login: false })),

  getAccount: (
    query: Parameters<typeof getAccount>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => getAccount(query))),

  listFiles: (
    query: Parameters<typeof listFiles>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => listFiles(query))),

  getFile: (
    query: Parameters<typeof getFile>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => getFile(query))),

  renameFile: (
    body: Parameters<typeof renameFile>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "renameFile",
          { signal: opts?.signal },
          () => renameFile(body),
        )
      )
    ),

  moveFiles: (
    body: Parameters<typeof moveFiles>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "moveFiles",
          { signal: opts?.signal },
          () => moveFiles(body),
        )
      )
    ),

  createFolder: (
    body: Parameters<typeof createFolder>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "createFolder",
          { signal: opts?.signal },
          () => createFolder(body),
        )
      )
    ),

  deleteFiles: (
    body: Parameters<typeof deleteFiles>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "deleteFiles",
          { signal: opts?.signal },
          () => deleteFiles(body),
        )
      )
    ),

  startDownload: (
    body: Parameters<typeof startDownload>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "startDownload",
          { signal: opts?.signal },
          () => startDownload(body),
        )
      )
    ),

  createDownloadLink: (
    body: Parameters<typeof prepareDownloadLink>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(async () => {
      const prepared = await withDriveSession(() =>
        getOperationQueue().run(
          "createDownloadLink",
          { signal: opts?.signal },
          () => prepareDownloadLink(body),
        )
      );
      const origin = opts?.context?.baseOrigin || resolveRequestBaseOrigin();
      return {
        ...prepared,
        url: `${origin}${prepared.path}`,
      };
    }),

  listDownloads: (
    query: Parameters<typeof listDownloads>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => listDownloads(query))),

  controlDownloads: (
    body: Parameters<typeof controlDownloads>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "controlDownloads",
          { signal: opts?.signal },
          () => controlDownloads(body),
        )
      )
    ),

  listCloudTasks: (
    query: Parameters<typeof listCloudTasks>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => listCloudTasks(query))),

  controlCloudTasks: (
    body: Parameters<typeof controlCloudTasks>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "controlCloudTasks",
          { signal: opts?.signal },
          () => controlCloudTasks(body),
        )
      )
    ),

  saveShare: (
    body: Parameters<typeof saveShare>[0],
    opts?: ProcedureCallOptions,
  ) =>
    runProcedure(() =>
      withDriveSession(() =>
        getOperationQueue().run(
          "saveShare",
          { signal: opts?.signal },
          () => saveShare(body),
        )
      )
    ),

  getShareImport: (
    query: Parameters<typeof getShareImport>[0],
    _opts?: ProcedureCallOptions,
  ) => runProcedure(() => withDriveSession(() => getShareImport(query))),
} as const;

export const apiRoutes = new Elysia({ name: "quark-api" })
  .onError(({ code, error, set }) => {
    if (error instanceof AppError) {
      set.status = error.status;
      return { code: error.code, message: error.message };
    }
    if (code === "VALIDATION") {
      set.status = 400;
      return {
        code: "BAD_REQUEST",
        message: error instanceof Error ? error.message : "Validation failed",
      };
    }
    if (code === "NOT_FOUND") {
      set.status = 404;
      return { code: "NOT_FOUND", message: "Not Found" };
    }
    const normalized = normalizeAppError(error);
    set.status = normalized.status;
    return { code: normalized.code, message: normalized.message };
  })

  // ── Runtime config & status ────────────────────────────────────────────────

  .get(
    clientContract.config.path,
    () => runProcedure(() => getRuntimeConfig()),
    {
      response: clientContract.config.output,
      detail: {
        tags: ["Runtime"],
        description: clientContract.config.description,
      },
    },
  )

  .patch(
    clientContract.updateConfig.path,
    ({ body }) => runProcedure(() => updateRuntimeConfig(body)),
    {
      body: clientContract.updateConfig.body,
      response: clientContract.updateConfig.output,
      detail: {
        tags: ["Runtime"],
        description: clientContract.updateConfig.description,
      },
    },
  )

  .get(
    clientContract.status.path,
    () =>
      runProcedure(async () => {
        const process = await processManager.status();
        const status = (await sleeper.status()) ?? (await getSavedRuntimeStatus());
        const config = await getRuntimeConfig();
        if (status) {
          const login = IS_HEADLESS_MODE
            ? readLoginStateRaw()
            : process.state === "stopped" || process.state === "starting"
            ? "unknown"
            : readLoginStateRaw();
          return makeRuntimeStatus({
            process,
            login,
            runningTasks: status.tasks.running,
            tasksCheckedAt: status.tasks.checkedAt,
            queue: getOperationQueue().status(),
            idleForMs: status.idleForMs,
            config,
            lastCheckAt: status.monitor.lastCheckAt,
            nextCheckAt: status.monitor.nextCheckAt,
            lastDecision: status.monitor.lastDecision,
            lastReason: status.monitor.lastReason,
            lastError: status.lastError,
          });
        }
        return makeRuntimeStatus({
          process,
          login: readLoginStateRaw(),
          runningTasks: null,
          tasksCheckedAt: null,
          queue: getOperationQueue().status(),
          idleForMs: 0,
          config,
          lastCheckAt: null,
          nextCheckAt: null,
          lastDecision: null,
          lastReason: null,
          lastError: null,
        });
      }),
    {
      response: clientContract.status.output,
      detail: {
        tags: ["Runtime"],
        description: clientContract.status.description,
      },
    },
  )

  .get(
    clientContract.events.path,
    async function* ({ request }) {
      const signal = request.signal;
      const merged = new Channel<ClientEvent>();
      const unsubscribes = [
        getOperationQueue().events.subscribe(
          "change",
          (e) => merged.push({ type: "queue", status: e.status }),
        ),
        getOperationQueue().events.subscribe(
          "operation",
          (e) =>
            merged.push({ type: "operation", key: e.key ?? "", phase: e.phase }),
        ),
        sleeper.events.subscribe("decision", (e) => {
          if (e.action === "none") return;
          merged.push({
            type: "monitor",
            decision: e.action,
            reason: e.reason,
          });
        }),
        sleeper.events.subscribe(
          "status",
          (e) => merged.push({ type: "status", status: e.status }),
        ),
        processManager.events.subscribe("process", ({ state }) =>
          merged.push({ type: "process", state, source: "server" })
        ),
      ];

      const onAbort = () => merged.close();
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();

      try {
        while (true) {
          const event = await merged.recv();
          if (event === null) break;
          yield sse({ data: event });
        }
      } finally {
        merged.close();
        for (const unsub of unsubscribes) unsub();
        signal.removeEventListener("abort", onAbort);
      }
    },
    {
      detail: {
        tags: ["Runtime"],
        description: clientContract.events.description,
      },
    },
  )

  // ── Drive & Sign-in API ────────────────────────────────────────────────────

  .get(
    clientContract.loginQRCode.path,
    async ({ request }) => {
      const file = await driveProcedures.loginQRCode({ signal: request.signal });
      return new Response(file, {
        headers: {
          "content-type": "image/png",
          "content-disposition": 'inline; filename="login-qrcode.png"',
          "cache-control": "no-store",
        },
      });
    },
    {
      detail: {
        tags: ["Auth"],
        description: clientContract.loginQRCode.description,
      },
    },
  )

  .post(
    clientContract.setLoginCookie.path,
    ({ body }) => driveProcedures.setLoginCookie(body),
    {
      body: clientContract.setLoginCookie.body,
      response: clientContract.setLoginCookie.output,
      detail: {
        tags: ["Auth"],
        description: clientContract.setLoginCookie.description,
      },
    },
  )

  .get(
    clientContract.loginStatus.path,
    ({ query }) => driveProcedures.loginStatus(query),
    {
      query: clientContract.loginStatus.query,
      response: clientContract.loginStatus.output,
      detail: {
        tags: ["Auth"],
        description: clientContract.loginStatus.description,
      },
    },
  )

  .get(
    clientContract.getAccount.path,
    ({ query }) => driveProcedures.getAccount(query),
    {
      query: clientContract.getAccount.query,
      response: clientContract.getAccount.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.getAccount.description,
      },
    },
  )

  .get(
    clientContract.listFiles.path,
    ({ query }) => driveProcedures.listFiles(query),
    {
      query: clientContract.listFiles.query,
      response: clientContract.listFiles.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.listFiles.description,
      },
    },
  )

  .get(
    clientContract.getFile.path,
    ({ query }) => driveProcedures.getFile(query),
    {
      query: clientContract.getFile.query,
      response: clientContract.getFile.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.getFile.description,
      },
    },
  )

  .post(
    clientContract.renameFile.path,
    ({ body, request }) =>
      driveProcedures.renameFile(body, { signal: request.signal }),
    {
      body: clientContract.renameFile.body,
      response: clientContract.renameFile.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.renameFile.description,
      },
    },
  )

  .post(
    clientContract.moveFiles.path,
    ({ body, request }) =>
      driveProcedures.moveFiles(body, { signal: request.signal }),
    {
      body: clientContract.moveFiles.body,
      response: clientContract.moveFiles.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.moveFiles.description,
      },
    },
  )

  .post(
    clientContract.createFolder.path,
    ({ body, request }) =>
      driveProcedures.createFolder(body, { signal: request.signal }),
    {
      body: clientContract.createFolder.body,
      response: clientContract.createFolder.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.createFolder.description,
      },
    },
  )

  .post(
    clientContract.deleteFiles.path,
    ({ body, request }) =>
      driveProcedures.deleteFiles(body, { signal: request.signal }),
    {
      body: clientContract.deleteFiles.body,
      response: clientContract.deleteFiles.output,
      detail: {
        tags: ["Drive"],
        description: clientContract.deleteFiles.description,
      },
    },
  )

  .post(
    clientContract.startDownload.path,
    ({ body, request }) =>
      driveProcedures.startDownload(body, { signal: request.signal }),
    {
      body: clientContract.startDownload.body,
      response: clientContract.startDownload.output,
      detail: {
        tags: ["Downloads"],
        description: clientContract.startDownload.description,
      },
    },
  )

  .post(
    clientContract.createDownloadLink.path,
    ({ body, request }) =>
      driveProcedures.createDownloadLink(body, {
        context: { baseOrigin: resolveRequestBaseOrigin(request) },
        signal: request.signal,
      }),
    {
      body: clientContract.createDownloadLink.body,
      response: clientContract.createDownloadLink.output,
      detail: {
        tags: ["Downloads"],
        description: clientContract.createDownloadLink.description,
      },
    },
  )

  .get(
    clientContract.listDownloads.path,
    ({ query }) => driveProcedures.listDownloads(query),
    {
      query: clientContract.listDownloads.query,
      response: clientContract.listDownloads.output,
      detail: {
        tags: ["Downloads"],
        description: clientContract.listDownloads.description,
      },
    },
  )

  .patch(
    clientContract.controlDownloads.path,
    ({ body, request }) =>
      driveProcedures.controlDownloads(body, { signal: request.signal }),
    {
      body: clientContract.controlDownloads.body,
      response: clientContract.controlDownloads.output,
      detail: {
        tags: ["Downloads"],
        description: clientContract.controlDownloads.description,
      },
    },
  )

  .get(
    clientContract.listCloudTasks.path,
    ({ query }) => driveProcedures.listCloudTasks(query),
    {
      query: clientContract.listCloudTasks.query,
      response: clientContract.listCloudTasks.output,
      detail: {
        tags: ["Cloud Tasks"],
        description: clientContract.listCloudTasks.description,
      },
    },
  )

  .patch(
    clientContract.controlCloudTasks.path,
    ({ body, request }) =>
      driveProcedures.controlCloudTasks(body, { signal: request.signal }),
    {
      body: clientContract.controlCloudTasks.body,
      response: clientContract.controlCloudTasks.output,
      detail: {
        tags: ["Cloud Tasks"],
        description: clientContract.controlCloudTasks.description,
      },
    },
  )

  .post(
    clientContract.saveShare.path,
    ({ body, request }) =>
      driveProcedures.saveShare(body, { signal: request.signal }),
    {
      body: clientContract.saveShare.body,
      response: clientContract.saveShare.output,
      detail: {
        tags: ["Shares"],
        description: clientContract.saveShare.description,
      },
    },
  )

  .get(
    clientContract.getShareImport.path,
    ({ query }) => driveProcedures.getShareImport(query),
    {
      query: clientContract.getShareImport.query,
      response: clientContract.getShareImport.output,
      detail: {
        tags: ["Shares"],
        description: clientContract.getShareImport.description,
      },
    },
  )

  // ── Manager controls ───────────────────────────────────────────────────────

  .get(
    clientContract.manager.status.path,
    () => runProcedure(() => processManager.status()),
    {
      response: clientContract.manager.status.output,
      detail: {
        tags: ["Manager"],
        description: clientContract.manager.status.description,
      },
    },
  )

  .post(
    clientContract.manager.start.path,
    () =>
      runProcedure(async () => {
        if (IS_HEADLESS_MODE) {
          log.info("headless mode active: skipping Wine client start");
          return await processManager.status();
        }
        await clearManualStop();
        await clearLoggedOutStopMarker();
        sleeper.clearDecision();
        return await processManager.start();
      }),
    {
      response: clientContract.manager.start.output,
      detail: {
        tags: ["Manager"],
        description: clientContract.manager.start.description,
      },
    },
  )

  .post(
    clientContract.manager.stop.path,
    () =>
      runProcedure(async () => {
        if (IS_HEADLESS_MODE) {
          log.info("headless mode active: skipping Wine client stop");
          return await processManager.status();
        }
        // An explicit stop must stick: without this marker the reconnect loop
        // would wake Quark again within seconds.
        await markManualStop();
        return await processManager.stop();
      }),
    {
      response: clientContract.manager.stop.output,
      detail: {
        tags: ["Manager"],
        description: clientContract.manager.stop.description,
      },
    },
  )

  .post(
    clientContract.manager.restart.path,
    () =>
      runProcedure(async () => {
        if (IS_HEADLESS_MODE) {
          log.info("headless mode active: skipping Wine client restart");
          return await processManager.status();
        }
        await clearManualStop();
        await clearLoggedOutStopMarker();
        sleeper.clearDecision();
        return await processManager.restart();
      }),
    {
      response: clientContract.manager.restart.output,
      detail: {
        tags: ["Manager"],
        description: clientContract.manager.restart.description,
      },
    },
  )

  .get(
    clientContract.manager.events.path,
    async function* ({ request }) {
      for await (const event of streamManagerEvents(processManager, {
        signal: request.signal,
      })) {
        yield sse({ data: event });
      }
    },
    {
      detail: {
        tags: ["Manager"],
        description: clientContract.manager.events.description,
      },
    },
  );
