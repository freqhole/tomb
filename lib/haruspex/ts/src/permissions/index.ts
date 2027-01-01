export type { AssignableRole, FreqholeRole, RoleHierarchy } from "./role-table.js";
export { FREQHOLE_ASSIGNABLE_ROLES, FREQHOLE_ROLE_HIERARCHY, isAssignableRole } from "./role-table.js";

export type { AccessContext, AccessRule, RoleChecks } from "./access.js";
export {
  bindRoleHierarchy,
  canAccess,
  canAccessOwnerOr,
  hasAtLeastRole,
  isOwner,
} from "./access.js";
