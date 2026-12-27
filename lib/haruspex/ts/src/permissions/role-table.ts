// role hierarchy tables: a plain mapping from role name to a privilege
// level, lower number = higher privilege. every function in ./permissions
// takes one of these as an explicit argument rather than assuming any
// fixed set of role names, so an app with its own role vocabulary can use
// the same privilege-comparison logic haruspex ships by default.

/** a role hierarchy: role name -> privilege level (lower = more privileged). */
export type RoleHierarchy<TRole extends string> = Record<TRole, number>;

/**
 * the role names haruspex's own grant model uses (see the rust `Role` enum).
 * `blocked` is a stored direct row, never an effective role or a grant an
 * onboarding path may hand out.
 */
export type FreqholeRole = "root" | "admin" | "member" | "viewer" | "blocked";

/** the roles an invite, knock, registration or setting may grant. */
export type AssignableRole = Extract<FreqholeRole, "viewer" | "member" | "admin">;

export const FREQHOLE_ASSIGNABLE_ROLES: readonly AssignableRole[] = ["viewer", "member", "admin"];

export function isAssignableRole(value: unknown): value is AssignableRole {
  return (FREQHOLE_ASSIGNABLE_ROLES as readonly unknown[]).includes(value);
}

/**
 * the default freqhole role hierarchy - root above admin above member above
 * viewer above blocked, which holds no access. a caller with its own role
 * vocabulary supplies its own `RoleHierarchy` instead; nothing in this
 * subpath requires this one.
 */
export const FREQHOLE_ROLE_HIERARCHY: RoleHierarchy<FreqholeRole> = {
  root: 0,
  admin: 10,
  member: 20,
  viewer: 30,
  blocked: 40,
};
