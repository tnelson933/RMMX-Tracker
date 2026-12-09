import type express from "express";
import { logger } from "../lib/logger";
import { noteServerError } from "../lib/serverErrorAlerts";

// Last-resort error handler. Express 5 routes thrown errors (including async
// ones) here; without it, the default handler returns an HTML page with SQL and
// file paths. Bad input that reaches Postgres is the caller's mistake, not a 500.
const CLIENT_ERROR_PG_CODES = new Set([
  "22P02", // invalid text representation (e.g. "abc" as an id)
  "22007", // invalid datetime format
  "22008", // datetime out of range
  "22003", // numeric value out of range
  "23503", // foreign key violation (referenced record doesn't exist)
  "23502", // not-null violation
]);
export function errorHandler(err: any, req: express.Request, res: express.Response, next: express.NextFunction) {
  if (res.headersSent) return next(err);
  const pgCode = err?.code ?? err?.cause?.code;
  const clientError = typeof pgCode === "string" && CLIENT_ERROR_PG_CODES.has(pgCode);
  const status = clientError ? 400 : typeof err?.status === "number" && err.status < 500 ? err.status : 500;
  if (status >= 500) {
    (req as any).log?.error({ err }, "Unhandled API error");
    // Route pattern only (never the raw URL: reader tokens and ids live in paths), no bodies.
    const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : "unmatched";
    logger.error({ event: "server_error", route, method: req.method, status, requestId: (req as any).id }, "server_error");
    noteServerError(`${req.method} ${route}`);
  }
  res.status(status).json({
    error: status === 500
      ? "Something went wrong on our end. Please try again in a minute. If it keeps happening, ask the AI Assistant for help."
      : status === 413
        ? "That's too much to send at once. Use a smaller file or fewer items, then try again."
        // body-parser messages ("Unexpected token … in JSON") are technical, so they never pass through.
        : clientError || typeof err?.type === "string"
          ? "Some of the information sent wasn't valid. Check what you entered and try again."
          : err?.message ?? "That didn't work. Please try again.",
  });
}
