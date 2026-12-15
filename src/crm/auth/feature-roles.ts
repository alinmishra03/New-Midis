/**
 * Role-gated features. These are deliberately tied to the system role keys
 * rather than to an editable permission, so they cannot be granted to another
 * role from Settings → Roles (the same approach as Email management and
 * Integrations, which are Super Admin only).
 *
 * Plain data with no server imports: the sidebar (crm/nav.ts) and the data
 * layer share it. The sidebar only hides links; every page, Server Action and
 * service function re-checks with these helpers on the server.
 */
import type { RoleKey } from "./permissions";

/** Break Timings: view and edit employees' planned break periods. */
export const BREAK_MANAGER_ROLES: readonly RoleKey[] = ["super_admin"];
/** Birthdays: view every employee's birthday and add or correct it. */
export const BIRTHDAY_MANAGER_ROLES: readonly RoleKey[] = ["super_admin", "hr"];

const has = (roles: readonly string[], roleKey: string | null | undefined) => !!roleKey && roles.includes(roleKey);

export const canManageBreaks = (viewer: { role: { key: string } }) => has(BREAK_MANAGER_ROLES, viewer.role.key);
export const canManageBirthdays = (viewer: { role: { key: string } }) => has(BIRTHDAY_MANAGER_ROLES, viewer.role.key);
export const roleAllows = has;
