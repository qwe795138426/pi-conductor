// Leaf module: configuration, SDK adapters and scheduling all consume this table.
export type ResourcePool = "worker" | "reviewer";
interface RolePolicy {
  phase: string;
  pool: ResourcePool;
  readOnly: boolean;
  replay: "safe" | "before-tools" | "never";
}

export const roles = {
  planner:         { phase: "plan",        pool: "worker",   readOnly: true,  replay: "safe" },
  worker:          { phase: "execute",     pool: "worker",   readOnly: false, replay: "before-tools" },
  reviewer:        { phase: "review",      pool: "reviewer", readOnly: true,  replay: "safe" },
  merger:          { phase: "merge",       pool: "worker",   readOnly: false, replay: "never" },
  "goal-reviewer": { phase: "goal-review", pool: "reviewer", readOnly: true,  replay: "safe" },
  refactor:        { phase: "refactor",    pool: "worker",   readOnly: false, replay: "before-tools" },
  arbiter:         { phase: "arbiter",     pool: "reviewer", readOnly: false, replay: "before-tools" },
} as const satisfies Record<string, RolePolicy>;

export type Role = keyof typeof roles;
export const roleNames: readonly Role[] = Object.freeze(Object.keys(roles) as Role[]);
export const readOnlyRoles = Object.freeze(roleNames.filter(role => roles[role].readOnly));
export function phaseFor(role: string): string {
  return Object.hasOwn(roles,role) ? roles[role as Role].phase : "handoff";
}
