/**
 * One error type for the whole service. The HTTP layer renders every failure
 * (thrown AppError, Fastify validation error, unexpected crash) through a
 * single serialiser so clients always get:
 *
 *   { "error": { "code", "message", "status", "details", "request_id" },
 *     "code": "...", "message": "..." }
 *
 * The duplicated top-level `code`/`message` keeps simple clients happy while
 * the nested object carries structured detail.
 */

export type ErrorDetails = Record<string, unknown>;

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: ErrorDetails;
  readonly expose: boolean;

  constructor(statusCode: number, code: string, message: string, details?: ErrorDetails) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.expose = statusCode < 500;
  }
}

export const badRequest = (message: string, details?: ErrorDetails) =>
  new AppError(400, 'BAD_REQUEST', message, details);

export const validationError = (message: string, details?: ErrorDetails) =>
  new AppError(400, 'VALIDATION_ERROR', message, details);

export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);

export const forbidden = (message = 'You are not allowed to do this', code = 'FORBIDDEN') =>
  new AppError(403, code, message);

export const notFound = (message = 'Resource not found', code = 'NOT_FOUND') =>
  new AppError(404, code, message);

export const conflict = (code: string, message: string, details?: ErrorDetails) =>
  new AppError(409, code, message, details);

export const unprocessable = (code: string, message: string, details?: ErrorDetails) =>
  new AppError(422, code, message, details);

export const paymentRequired = (code: string, message: string, details?: ErrorDetails) =>
  new AppError(402, code, message, details);

export const tooManyRequests = (message: string, details?: ErrorDetails) =>
  new AppError(429, 'RATE_LIMITED', message, details);

export const internal = (message = 'Internal server error', details?: ErrorDetails) =>
  new AppError(500, 'INTERNAL_ERROR', message, details);

/** Convenience guards used across services. */
export function assertFound<T>(value: T | null | undefined, code: string, message: string): T {
  if (value === null || value === undefined) throw notFound(message, code);
  return value;
}
