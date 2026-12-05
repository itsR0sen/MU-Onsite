import { validateContractSchema } from "../contracts/evaluationSchemas.js";

const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function validateParamId(paramName = "id") {
  return function checkParamId(req, res, next) {
    const raw = req.params?.[paramName];
    if (typeof raw !== "string" || !SAFE_ENTITY_ID_RE.test(raw)) {
      return res.status(422).json({
        error: "VALIDATION_ERROR",
        message: `Invalid path parameter "${paramName}".`,
        detail: "Identifier must be 1-128 characters matching [A-Za-z0-9._:-].",
      });
    }
    return next();
  };
}

export function validateRequestBody(schemaName) {
  return function checkBody(req, res, next) {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    if (!body) {
      return res.status(422).json({
        error: "VALIDATION_ERROR",
        message: "Request body must be a JSON object.",
        detail: `Schema: ${schemaName}`,
      });
    }
    const check = validateContractSchema(schemaName, body);
    if (!check.valid) {
      return res.status(422).json({
        error: "VALIDATION_ERROR",
        message: `Request validation failed for ${schemaName}.`,
        detail: check.errors.join("; "),
      });
    }
    return next();
  };
}

export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
