import { READ_ONLY_ROLES, resolveRoleConfig, tierThinkingDefault } from "../config.ts";
import { clampThinkingLevel, getSupportedThinkingLevels } from "../model-router.ts";
import { resolveCapabilityGrants } from "../session.ts";
import type {
  ConductorConfig,
  RoleConfig,
  RoleGrants,
  RoleTier,
  ThinkingLevel,
} from "../types.ts";
import { ORCHESTRATOR_ROLES, type OrchestratorPolicyOverrides, type ResolvedRolePolicy, type RoleResolutionContext } from "./types.ts";

function mergeRoleConfig(
  base: RoleConfig,
  overrides: Array<{ source: string; value: Partial<RoleConfig> | undefined }>,
): { merged: RoleConfig; sources: string[] } {
  const merged: RoleConfig = { ...base };
  const sources: string[] = [];
  for (const { source, value } of overrides) {
    if (!value) continue;
    let applied = false;
    for (const [key, overrideValue] of Object.entries(value)) {
      if (overrideValue === undefined) continue;
      (merged as Record<string, unknown>)[key] = Array.isArray(overrideValue) ? [...overrideValue] : overrideValue;
      applied = true;
    }
    if (applied) sources.push(source);
  }
  return { merged, sources };
}

function isReadOnlyRole(role: string): boolean {
  return (READ_ONLY_ROLES as readonly string[]).includes(role) || /review/i.test(role);
}

/**
 * Resolve the effective role policy by layering:
 * role config -> orchestrator roleOverrides -> modeOverrides -> phaseOverrides
 * -> explicit runtime overrides (role -> mode -> phase).
 * Planner/reviewer/goal-reviewer are always forced read-only.
 */
export function resolveRolePolicy(
  config: ConductorConfig,
  role: string,
  context: RoleResolutionContext = {},
  overrides: OrchestratorPolicyOverrides = {},
): ResolvedRolePolicy {
  const base = resolveRoleConfig(config, role);
  const orchestrator = config.orchestrator;
  const mode = context.mode;
  const phase = context.phase;
  const chain: Array<{ source: string; value: Partial<RoleConfig> | undefined }> = [
    { source: "config.orchestrator.roleOverrides", value: orchestrator?.roleOverrides?.[role] },
    { source: `config.orchestrator.modeOverrides.${mode}`, value: mode ? orchestrator?.modeOverrides?.[mode]?.[role] : undefined },
    { source: `config.orchestrator.phaseOverrides.${phase}`, value: phase ? orchestrator?.phaseOverrides?.[phase]?.[role] : undefined },
    { source: "overrides.roleOverrides", value: overrides.roleOverrides?.[role] },
    { source: `overrides.modeOverrides.${mode}`, value: mode ? overrides.modeOverrides?.[mode]?.[role] : undefined },
    { source: `overrides.phaseOverrides.${phase}`, value: phase ? overrides.phaseOverrides?.[phase]?.[role] : undefined },
  ];
  const { merged, sources } = mergeRoleConfig(base, chain);
  const reasons: string[] = [];

  if (isReadOnlyRole(role)) {
    if (merged.readOnly !== true) {
      reasons.push(`enforced read-only policy for ${role}`);
    }
    merged.readOnly = true;
  }

  const grants: RoleGrants = resolveCapabilityGrants(config, role, { overrides: merged });
  const tier: RoleTier = merged.tier ?? "auto";
  const thinking: ThinkingLevel | "auto" = merged.thinking ?? "auto";

  const policy: ResolvedRolePolicy = {
    role,
    mode,
    phase,
    tier,
    thinking,
    tools: [...grants.directTools],
    mcp: [...grants.mcpToolPatterns],
    network: grants.network,
    readOnly: grants.readOnly,
    extensions: [...grants.extensions],
    grants,
    sources,
    reasons,
  };

  if (context.model) {
    const effectiveTier = context.tier ?? (tier === "auto" ? "standard" : tier);
    const desired: ThinkingLevel = thinking !== "auto" ? thinking : tierThinkingDefault(config, effectiveTier);
    const supported = getSupportedThinkingLevels(context.model);
    const effective = clampThinkingLevel(desired, supported);
    policy.model = {
      provider: context.model.provider,
      id: context.model.id,
      ref: `${context.model.provider}/${context.model.id}`,
    };
    policy.desiredThinkingLevel = desired;
    policy.thinkingLevel = effective;
    policy.thinkingClamped = effective !== desired;
    if (effective !== desired) reasons.push(`thinking clamped ${desired} -> ${effective}`);
  }

  return policy;
}

export function resolveAllRolePolicies(
  config: ConductorConfig,
  context: RoleResolutionContext = {},
  overrides: OrchestratorPolicyOverrides = {},
  roles: readonly string[] = ORCHESTRATOR_ROLES,
): Record<string, ResolvedRolePolicy> {
  const result: Record<string, ResolvedRolePolicy> = {};
  for (const role of roles) result[role] = resolveRolePolicy(config, role, context, overrides);
  return result;
}

/** Convert a resolved policy into capability overrides accepted by session factories. */
export function policyCapabilityOverrides(policy: ResolvedRolePolicy): Partial<RoleConfig> {
  return {
    tier: policy.tier,
    thinking: policy.thinking,
    tools: [...policy.grants.directTools],
    mcp: [...policy.grants.mcpToolPatterns],
    network: policy.network,
    readOnly: policy.readOnly,
    extensions: [...policy.extensions],
  };
}
