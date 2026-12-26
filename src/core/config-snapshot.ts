import { createHash } from "node:crypto";
import type { LoadedConfig } from "../types.ts";

/** A profile index refers to the base-first order in loaded.sources.inheritance. */
export interface ConfigOrigin {
  layer: "defaults" | "user" | "profile" | "project";
  profileIndex?: number;
  via?: "named-pool";
}

export interface ConfigProvenanceEntry {
  /** Segments relative to config; map keys can themselves contain dots. */
  path: string[];
  strategy: "replace" | "union" | "constrained";
  /** Low to high precedence, except that all listed constraints remain active. */
  sources: ConfigOrigin[];
}

export interface ConfigProvenance {
  entries: ConfigProvenanceEntry[];
}

/** loadConfig returns this extension of LoadedConfig; it also survives JSON cloning. */
export interface DiagnosedLoadedConfig extends LoadedConfig {
  provenance: ConfigProvenance;
}

/** @internal Input captured from the same reads used to construct the effective config. */
export interface ConfigLayer {
  value: unknown;
  source: ConfigOrigin;
  namedPool?: boolean;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const pathKey = (parts: readonly string[]): string => JSON.stringify(parts);

/** @internal Reproduce the loader's deep merge while tracking leaf origins. */
export function buildConfigProvenance(layers: readonly ConfigLayer[]): ConfigProvenance {
  const entries = new Map<string, ConfigProvenanceEntry>();
  const startsWith = (path: readonly string[], prefix: readonly string[]) =>
    prefix.every((part, index) => path[index] === part);
  const origin = (layer: ConfigLayer, parts: readonly string[]): ConfigOrigin => ({
    ...layer.source,
    ...(layer.namedPool && parts.length === 2 && parts[0] === "routing" && parts[1] === "pool"
      ? { via: "named-pool" as const } : {}),
  });
  function record(value: unknown, parts: string[], layer: ConfigLayer): void {
    const keys = object(value) ? Object.keys(value).filter(key => value[key] !== undefined) : [];
    if (object(value) && keys.length > 0) {
      for (const key of keys) record(value[key], [...parts, key], layer);
    } else {
      entries.set(pathKey(parts), { path: parts, strategy: "replace", sources: [origin(layer, parts)] });
    }
  }
  function merge(base: unknown, override: unknown, parts: string[], layer: ConfigLayer): unknown {
    if (override === undefined) return base;
    if (object(base) && object(override)) {
      const keys = Object.keys(override).filter(key => override[key] !== undefined);
      if (keys.length) entries.delete(pathKey(parts)); // An empty map became populated.
      const result = Object.assign(Object.create(null), base) as Record<string, unknown>;
      for (const key of keys) result[key] = merge(base[key], override[key], [...parts, key], layer);
      return result;
    }
    for (const [key, entry] of entries) if (startsWith(entry.path, parts)) entries.delete(key);
    record(override, parts, layer);
    return override;
  }
  let merged: unknown;
  for (const layer of layers) merged = merge(merged, layer.value, [], layer);

  // The loader unions denies from earlier user/profile layers, and treats every
  // previously specified pool as a constraint even when a later layer repeats it.
  for (const [field, strategy] of [["exclude", "union"], ["pool", "constrained"]] as const) {
    const parts = ["routing", field];
    const existing = entries.get(pathKey(parts));
    if (!existing) continue;
    const sources: ConfigOrigin[] = [];
    for (const layer of layers) {
      if (!object(layer.value) || !object(layer.value.routing) ||
          !Object.hasOwn(layer.value.routing, field)) continue;
      const value = layer.value.routing[field];
      if (!Array.isArray(value)) continue;
      const ref = origin(layer, parts);
      // An empty winning deny list still determines the initial list; empty
      // earlier lists do not contribute a deny rule.
      if (field === "pool" || value.length || canonical(ref) === canonical(existing.sources[0])) sources.push(ref);
    }
    entries.set(pathKey(parts), { path: parts, strategy, sources });
  }
  return { entries: [...entries.values()].sort((a, b) => compare(pathKey(a.path), pathKey(b.path))) };
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalValue(item));
  if (!object(value)) return value;
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort(compare)) {
    if (value[key] !== undefined) result[key] = canonicalValue(value[key]);
  }
  return result;
}
function canonical(value: unknown): string | undefined {
  return JSON.stringify(canonicalValue(value));
}
function provenanceOf(loaded: LoadedConfig): ConfigProvenance | undefined {
  return (loaded as Partial<DiagnosedLoadedConfig>).provenance;
}
function orderedProvenance(provenance: ConfigProvenance | undefined): ConfigProvenance | undefined {
  if (!provenance) return undefined;
  return { entries: [...provenance.entries].sort((a, b) => compare(pathKey(a.path), pathKey(b.path))) };
}

/**
 * Stable SHA-256 fingerprint of effective config, source metadata, config paths,
 * and available leaf provenance. No config contents are returned. Object key
 * order is ignored; array order is significant. Treat the result as a fingerprint.
 */
export function configVersion(loaded: LoadedConfig): string {
  const payload = {
    config: loaded.config,
    sources: loaded.sources,
    userConfigPath: loaded.userConfigPath,
    projectConfigPath: loaded.projectConfigPath,
    provenance: orderedProvenance(provenanceOf(loaded)),
  };
  return createHash("sha256").update(canonical(payload)!).digest("hex");
}

type Schema = { readonly [key: string]: Schema | null };
const role: Schema = { tier: null, thinking: null, tools: null, mcp: null, network: null, readOnly: null, extensions: null };
const tier: Schema = { thinking: null, prefer: null, priority: null, minContextWindow: null, requireReasoning: null, capabilities: null, exclude: null };
const rule: Schema = { rpm: null, adaptive: null, minRpm: null };
// '*' is a map key supplied by configuration. Such keys must never be printed.
const schema: Schema = {
  tiers: { fast: tier, standard: tier, strong: tier }, roles: { "*": role },
  budgets: { maxIterations: null, maxWaves: null, maxTurnsPerTask: null, maxAttemptsPerTask: null },
  review: { maxReworks: null, requireIndependentReview: null, sandboxChecks: null },
  team: { maxConcurrency: null, worktrees: null, worktreeRoot: null, mergeStrategy: null },
  routing: { stickyPerSession: null, escalateOnFailure: null, escalateOnReviewReject: null, maxEscalations: null,
    contextRotationThresholdPercent: null, recordDecisions: null, routingLogPath: null, priority: null, exclude: null,
    include: null, pool: null, modelThinking: { "*": null }, modelTiers: { "*": null },
    providerInclude: { "*": null }, modelCooldownMs: null },
  retry: { enabled: null, maxRetries: null, baseDelayMs: null, maxAgentDelayMs: null, providerMaxRetries: null,
    providerMaxRetryDelayMs: null, providerTimeoutMs: null, quotaCooldownMs: null },
  rateLimits: { default: rule, providers: { "*": rule }, models: { "*": rule }, maxConcurrentPerProvider: null,
    maxWorkers: null, maxReviewers: null, queueBudgetMs: null },
  artifacts: { root: null, persistSessions: null, cleanup: { enabled: null, maxBatch: null, minAgeMs: null },
    retention: { enabled: null, maxCompletedRuns: null, maxAgeMs: null } },
  orchestrator: { gates: { beforeExecution: null, beforeMerge: null, requiredKinds: null, autoApprove: null },
    roleOverrides: { "*": role }, modeOverrides: { "*": { "*": role } }, phaseOverrides: { "*": { "*": role } } },
};
function safeConfigPath(parts: readonly string[]): string {
  let node: Schema | null | undefined = schema;
  const safe: string[] = [];
  for (const part of parts) {
    if (node && Object.hasOwn(node, part) && part !== "*") {
      safe.push(part);
      node = node[part];
    } else {
      safe.push("*");
      node = node && Object.hasOwn(node, "*") ? node["*"] : undefined;
    }
  }
  return safe.join(".");
}

/**
 * Return sorted, deduplicated changed paths only. Arrays are atomic; dynamic
 * map keys are replaced by '*', so configuration values and names are not
 * exposed. Paths begin with config, sources, provenance, or a config path field.
 */
export function configDiff(before: LoadedConfig, after: LoadedConfig): string[] {
  const changed = new Set<string>();
  function visit(a: unknown, b: unknown, parts: string[], configRoot = false): void {
    if (canonical(a) === canonical(b)) return;
    if (object(a) && object(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(compare);
      for (const key of keys) visit(a[key], b[key], [...parts, key], configRoot);
      return;
    }
    changed.add(configRoot ? "config." + safeConfigPath(parts) : parts.join("."));
  }
  visit(before.config, after.config, [], true);
  // ConfigSources has a fixed public schema; don't emit arbitrary added keys.
  const sourceFields = ["defaults", "user", "project", "profile", "binding", "inheritance", "poolName"] as const;
  for (const field of sourceFields) visit(before.sources[field], after.sources[field], ["sources", field]);
  for (const field of ["userConfigPath", "projectConfigPath"] as const) visit(before[field], after[field], [field]);
  const oldProvenance = provenanceOf(before), newProvenance = provenanceOf(after);
  if (!oldProvenance || !newProvenance) {
    if (canonical(oldProvenance) !== canonical(newProvenance)) changed.add("provenance");
  } else {
    const oldEntries = new Map(oldProvenance.entries.map(entry => [pathKey(entry.path), entry]));
    const newEntries = new Map(newProvenance.entries.map(entry => [pathKey(entry.path), entry]));
    for (const key of new Set([...oldEntries.keys(), ...newEntries.keys()])) {
      const a = oldEntries.get(key), b = newEntries.get(key);
      if (canonical(a) !== canonical(b)) changed.add("provenance." + safeConfigPath((a ?? b)!.path));
    }
  }
  return [...changed].sort(compare);
}

export interface ConfigExplanation {
  status: "known" | "container" | "absent" | "unavailable";
  strategy?: ConfigProvenanceEntry["strategy"];
  sources: ConfigOrigin[];
}

/**
 * Explain a property relative to config, without returning its value or path.
 * Pass string segments for map keys containing dots. Containers aggregate
 * contributing layers. Plain LoadedConfig objects without provenance report
 * 'unavailable', never a guessed origin. No filesystem access is performed.
 */
export function explainConfig(loaded: LoadedConfig, property: string | readonly string[]): ConfigExplanation {
  const parts = typeof property === "string" ? property.split(".") : [...property];
  let value: unknown = loaded.config;
  for (const part of parts) {
    if (!part || !object(value) || !Object.hasOwn(value, part)) return { status: "absent", sources: [] };
    value = value[part];
  }
  const provenance = provenanceOf(loaded);
  if (!provenance) return { status: "unavailable", sources: [] };
  const same = provenance.entries.find(entry => pathKey(entry.path) === pathKey(parts));
  if (same) return { status: "known", strategy: same.strategy, sources: same.sources.map(source => ({ ...source })) };
  const descendants = provenance.entries.filter(entry => parts.every((part, index) => entry.path[index] === part));
  if (!descendants.length) return { status: "unavailable", sources: [] };
  const unique = new Map<string, ConfigOrigin>();
  for (const entry of descendants) for (const source of entry.sources) unique.set(canonical(source)!, { ...source });
  const order: Record<ConfigOrigin["layer"], number> = { defaults: 0, user: 1, profile: 2, project: 3 };
  const sources = [...unique.values()].sort((a, b) => order[a.layer] - order[b.layer] ||
    (a.profileIndex ?? -1) - (b.profileIndex ?? -1) || compare(a.via ?? "", b.via ?? ""));
  return { status: "container", sources };
}
