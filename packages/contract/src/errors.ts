/**
 * Errors shared by the REST (Elysia) and MCP adapters.
 */
export const sharedErrorMap = {
  BAD_REQUEST: {
    status: 400,
    message: "Invalid request",
  },
  INTERNAL_SERVER_ERROR: {
    status: 500,
    message: "Internal Server Error",
  },
  UNAUTHORIZED: {
    status: 401,
    message: "Quark sign-in required",
  },
  BAD_GATEWAY: {
    status: 502,
    message: "Quark API request failed",
  },
  NOT_FOUND: {
    status: 404,
    message: "Not Found",
  },
  FORBIDDEN: {
    status: 403,
    message: "Operation blocked by guard",
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    message: "Service is not ready",
  },
} as const;

export type AppErrorCode = keyof typeof sharedErrorMap;

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly status: number;

  constructor(code: AppErrorCode, options?: { message?: string; cause?: unknown }) {
    const spec = sharedErrorMap[code];
    super(options?.message ?? spec.message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.status = spec.status;
  }
}
