import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AppError } from "@quark/contract";
import { clientContract, type RouteContractSpec } from "@quark/contract/client";
import { z } from "zod";
import { resolveRequestBaseOrigin } from "./context.ts";
import { driveProcedures, type ProcedureCallOptions } from "./router.ts";

const instructions = [
  "Use list_files to find a Quark fid (root: 0). Use login_qr_code if sign-in is required.",
  "For external HTTP/browser/player downloads without writing to server disk, call create_download_link to mint a signed Range-capable URL (`/dl/<token>/<filename>`).",
  "For local server downloads, call start_download (optionally passing an allowlisted targetDir) once, then list_downloads with the returned taskId. " +
    "Only finish means the file is available in the server's download directory.",
  "For saving shares to the cloud drive, call save_share once, then get_share_import with the returned taskId. " +
    "If pending, wait briefly and pass nextRetryIndex as retryIndex. Only completed means the save finished.",
].join("\n");

function snake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** MCP flattens a procedure's query/body schema and omits REST's `raw` option. */
function buildToolInputSchema(spec: RouteContractSpec): z.ZodObject<z.ZodRawShape> {
  const source = spec.body ?? spec.query;
  if (!source) return z.strictObject({});
  if (!(source instanceof z.ZodObject)) {
    throw new Error(`Expected ZodObject input schema for ${spec.path}`);
  }
  const { raw: _raw, ...shape } = source.shape;
  return z.strictObject(shape);
}

type DriveProcedureKey = keyof typeof driveProcedures;

interface CachedMcpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly annotations: { readonly readOnlyHint: boolean };
  readonly invoke: (
    args: Record<string, unknown>,
    opts: ProcedureCallOptions,
  ) => Promise<unknown>;
}

const MCP_TOOL_DESCRIPTORS: readonly CachedMcpToolDescriptor[] = (() => {
  const descriptors: CachedMcpToolDescriptor[] = [];
  for (const key of Object.keys(driveProcedures) as DriveProcedureKey[]) {
    const spec = clientContract[key] as RouteContractSpec;
    if (!spec.mcp?.tool) continue;

    const inputSchema = buildToolInputSchema(spec);
    const handler = driveProcedures[key] as (
      input: unknown,
      opts?: ProcedureCallOptions,
    ) => Promise<unknown>;

    descriptors.push({
      name: snake(key),
      description: spec.description,
      inputSchema,
      annotations: {
        readOnlyHint: spec.mcp.readOnlyHint ?? (spec.method === "GET"),
      },
      invoke: (args, opts) =>
        spec.body || spec.query
          ? handler(args, opts)
          : (handler as (opts: ProcedureCallOptions) => Promise<unknown>)(opts),
    });
  }
  return descriptors;
})();

const requestOriginStorage = new AsyncLocalStorage<string>();
const MAX_POOLED_MCP_SERVERS = 4;
const mcpServerPool: McpServer[] = [];

function createMcpServer(): McpServer {
  const mcp = new McpServer(
    { name: "quark-cloud-drive", version: "2.0.0" },
    { instructions },
  );

  for (const descriptor of MCP_TOOL_DESCRIPTORS) {
    mcp.registerTool(
      descriptor.name,
      {
        description: descriptor.description,
        inputSchema: descriptor.inputSchema,
        annotations: descriptor.annotations,
      },
      async (
        args: Record<string, unknown>,
        { signal }: { signal: AbortSignal },
      ): Promise<CallToolResult> => {
        try {
          const baseOrigin =
            requestOriginStorage.getStore() ?? resolveRequestBaseOrigin();
          const result: unknown = await descriptor.invoke(args, {
            context: { baseOrigin },
            signal,
          });
          if (result instanceof File) {
            return {
              content: [{
                type: "image",
                data: Buffer.from(await result.arrayBuffer()).toString("base64"),
                mimeType: result.type || "image/png",
              }],
            };
          }
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result as Record<string, unknown>,
          };
        } catch (error) {
          const code = error instanceof AppError
            ? error.code
            : "INTERNAL_SERVER_ERROR";
          const message = error instanceof Error ? error.message : String(error);
          return {
            isError: true,
            content: [{ type: "text", text: `${code}: ${message}` }],
            structuredContent: { code, message },
          };
        }
      },
    );
  }
  return mcp;
}

/**
 * Stateless Streamable HTTP: Quark login belongs to the drive, not MCP.
 * Reuses a bounded pool of pre-registered McpServer instances so every tool
 * call avoids re-registering all 13 Zod schemas from scratch.
 */
export async function handleMcpRequest(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const baseOrigin = resolveRequestBaseOrigin(request);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  const server = mcpServerPool.pop() ?? createMcpServer();
  let reusable = false;
  try {
    await server.connect(transport);
    const response = await requestOriginStorage.run(baseOrigin, () =>
      transport.handleRequest(request)
    );
    reusable = true;
    return response;
  } finally {
    await server.close().catch(() => {
      reusable = false;
    });
    if (reusable && mcpServerPool.length < MAX_POOLED_MCP_SERVERS) {
      mcpServerPool.push(server);
    }
  }
}
