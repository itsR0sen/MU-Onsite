import crypto from "node:crypto";

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function resolveTraceContext(incomingHeader) {
  if (typeof incomingHeader === "string") {
    const m = TRACEPARENT_RE.exec(incomingHeader.trim());
    if (m && !/^0+$/.test(m[1]) && !/^0+$/.test(m[2])) {
      const traceId = m[1].toLowerCase();
      const parentSpanId = m[2].toLowerCase();
      const spanId = crypto.randomBytes(8).toString("hex");
      const flags = m[3].toLowerCase();
      return {
        traceId,
        parentSpanId,
        spanId,
        traceparent: `00-${traceId}-${spanId}-${flags}`,
      };
    }
  }
  const traceId = crypto.randomBytes(16).toString("hex");
  const spanId = crypto.randomBytes(8).toString("hex");
  return {
    traceId,
    parentSpanId: null,
    spanId,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

/**
 * Create a structured JSON logger writing newline-delimited JSON to stdout
 * (or custom sink for unit/contract assertions). Silenced when level === "silent".
 */
export function createStructuredLogger({
  instanceId = "api-1",
  level = process.env.LOG_LEVEL || "info",
  sink = null,
} = {}) {
  function emit(recordLevel, event, fields = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      level: recordLevel,
      event,
      instanceId,
      ...fields,
    };
    if (typeof sink === "function") {
      sink(entry);
      return entry;
    }
    if (level !== "silent") {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    }
    return entry;
  }

  return {
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}

/**
 * Express middleware assigning/propagating `X-Request-Id` and logging every
 * completed HTTP request as structured JSON.
 */
export function createRequestLoggerMiddleware({ logger, instanceId = "api-1" } = {}) {
  const activeLogger = logger || createStructuredLogger({ instanceId });

  return function requestLoggerMiddleware(req, res, next) {
    const incoming = req.header("X-Request-Id");
    const requestId =
      typeof incoming === "string" && SAFE_REQUEST_ID_RE.test(incoming.trim())
        ? incoming.trim()
        : crypto.randomUUID();

    req.id = requestId;
    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    const traceCtx = resolveTraceContext(req.header("traceparent"));
    req.traceId = traceCtx.traceId;
    req.spanId = traceCtx.spanId;
    req.parentSpanId = traceCtx.parentSpanId;
    req.traceparent = traceCtx.traceparent;
    res.setHeader("traceparent", traceCtx.traceparent);

    const startedNs = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startedNs) / 1e6;
      activeLogger.info("http_request", {
        requestId,
        traceId: traceCtx.traceId,
        spanId: traceCtx.spanId,
        method: req.method,
        path: req.originalUrl || req.url,
        status: res.statusCode,
        durationMs: Math.round(durationMs * 100) / 100,
        actorRole: req.header("X-Actor-Role") || null,
      });
    });

    next();
  };
}
