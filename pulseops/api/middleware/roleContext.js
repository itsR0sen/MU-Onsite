import { ALLOWED_ROLES } from "../contracts/evaluationSchemas.js";

/**
 * Extract operator role from `X-Actor-Role` header.
 * Defaults to "SRE" for read-only/unauthenticated requests when omitted, while
 * recording whether the header was explicitly supplied and valid so mutating
 * evaluation endpoints can reject invalid or unauthorized roles server-side.
 */
export function roleContextMiddleware(req, res, next) {
  const rawHeader = req.header("X-Actor-Role");
  if (rawHeader === undefined || rawHeader === null || rawHeader.trim() === "") {
    req.actorRole = "SRE";
    req.actorRoleExplicit = false;
    req.actorRoleValid = true;
    return next();
  }

  const trimmed = rawHeader.trim();
  const isValid = ALLOWED_ROLES.includes(trimmed);
  req.actorRole = trimmed;
  req.actorRoleExplicit = true;
  req.actorRoleValid = isValid;
  return next();
}

/**
 * Enforce that `X-Actor-Role` is a recognized role and (optionally) within an
 * allowed subset for sensitive operations (e.g. approval, execution, closure).
 */
export function requireActorRole(allowedSubset = ALLOWED_ROLES, { requireHeader = false } = {}) {
  return function enforceRole(req, res, next) {
    if (requireHeader && !req.actorRoleExplicit) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: "Missing required X-Actor-Role header for privileged operation.",
        detail: `Allowed roles: ${allowedSubset.join(", ")}`,
      });
    }
    if (!req.actorRoleValid) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Unrecognized operator role "${req.actorRole}".`,
        detail: `Allowed roles: ${ALLOWED_ROLES.join(", ")}`,
      });
    }
    // Prevent body role spoofing when both header and body role are supplied
    const bodyRole = req.body && typeof req.body.role === "string" ? req.body.role.trim() : null;
    if (req.actorRoleExplicit && bodyRole && bodyRole !== req.actorRole) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Role mismatch between X-Actor-Role header ("${req.actorRole}") and payload ("${bodyRole}").`,
        detail: "The X-Actor-Role header is authoritative and cannot be overridden in the request body.",
      });
    }
    const effectiveRole = req.actorRoleExplicit ? req.actorRole : (bodyRole || req.actorRole);
    if (!allowedSubset.includes(effectiveRole)) {
      return res.status(403).json({
        error: "FORBIDDEN_ROLE",
        message: `Role "${effectiveRole}" is not authorized for this operation.`,
        detail: `Permitted roles: ${allowedSubset.join(", ")}`,
      });
    }
    req.actorRole = effectiveRole;
    return next();
  };
}
