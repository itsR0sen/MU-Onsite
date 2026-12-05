/**
 * Central structured error handler returning `{ error, message, detail }`
 * without leaking stack traces or internal implementation details.
 */
export function createErrorHandler({ logger } = {}) {
  return function errorHandler(err, req, res, next) {
    if (res.headersSent) {
      return next(err);
    }

    if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
      return res.status(400).json({
        error: "INVALID_JSON",
        message: "Malformed JSON request payload.",
        detail: err.message || "",
      });
    }

    if (err?.type === "entity.too.large") {
      return res.status(413).json({
        error: "PAYLOAD_TOO_LARGE",
        message: "Request payload exceeds maximum allowed size.",
        detail: err.message || "",
      });
    }

    const status = Number(err?.status) || 500;
    if (status >= 500 && logger) {
      logger.error("unhandled_api_error", {
        requestId: req?.id || null,
        method: req?.method,
        path: req?.originalUrl || req?.url,
        status,
        code: err?.code || "INTERNAL_ERROR",
        error: err?.message || String(err),
      });
    }

    const payload =
      err?.payload && typeof err.payload === "object"
        ? {
            error: String(err.payload.error || err.code || `HTTP_${status}`),
            message: String(err.payload.message || err.message || "Request failed"),
            detail: String(err.payload.detail ?? err.detail ?? ""),
          }
        : {
            error: String(err?.code || `HTTP_${status}`),
            message: String(status >= 500 && !err?.expose ? (err?.message || "Internal server error") : (err?.message || "Request failed")),
            detail: String(err?.detail || ""),
          };

    return res.status(status).json(payload);
  };
}

export function createApiError(status, code, message, detail = "") {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.detail = detail;
  err.expose = true;
  err.payload = { error: code, message, detail };
  return err;
}
