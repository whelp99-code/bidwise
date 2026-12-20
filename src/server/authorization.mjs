import { StoreError } from "../store.mjs";

export const LOCAL_DEVELOPMENT = "LOCAL_DEVELOPMENT";
export const SYNTHETIC_ORGANIZATION = "synthetic-org";
export const ROLES = Object.freeze(["Admin", "Reviewer", "Analyst", "Viewer"]);

const permissions = Object.freeze({
  Admin: new Set(["read", "memo", "favorite", "review", "hold", "approve"]),
  Reviewer: new Set(["read", "memo", "favorite", "review", "hold", "approve"]),
  Analyst: new Set(["read", "memo", "favorite", "review", "hold"]),
  Viewer: new Set(["read"]),
});

export function localPrincipal(req, authMode = LOCAL_DEVELOPMENT) {
  if (authMode !== LOCAL_DEVELOPMENT) throw new StoreError("Authorization mode is not configured for this server.", 403);
  const role = req.headers["x-local-role"] ?? "Admin";
  const organization = req.headers["x-local-organization"] ?? SYNTHETIC_ORGANIZATION;
  if (!ROLES.includes(role) || typeof organization !== "string" || organization !== SYNTHETIC_ORGANIZATION) {
    throw new StoreError("Access denied.", 403);
  }
  return Object.freeze({ role, organization, authMode, localTrusted: true });
}

export function authorize(principal, action) {
  if (!permissions[principal.role]?.has(action)) throw new StoreError("Access denied.", 403);
}
