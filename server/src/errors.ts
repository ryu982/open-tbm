export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly headers?: Record<string, string>
  ) {
    super(message);
  }
}

export const unavailable = (missing: readonly string[]) =>
  new ApiError(503, "SERVICE_UNAVAILABLE", `Service configuration is incomplete: ${missing.join(", ")}`);

export const unauthorized = (message = "Authentication is required.") => new ApiError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "You are not allowed to perform this action.") => new ApiError(403, "FORBIDDEN", message);
export const notFound = () => new ApiError(404, "NOT_FOUND", "The requested resource was not found.");
export const conflict = (code: string, message: string) => new ApiError(409, code, message);

const TRANSIENT_DATABASE_CODES = new Set(["55P03", "57014", "57P01", "57P03", "53300", "40P01", "40001"]);

/** Lock/statement timeouts, deadlocks, failovers and pool exhaustion: safe to retry. */
export function isTransientDatabaseError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") return TRANSIENT_DATABASE_CODES.has(code) || code.startsWith("08");
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /timeout exceeded when trying to connect|Connection terminated|after calling end on the pool/.test(message);
}
