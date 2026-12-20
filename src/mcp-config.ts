import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMcpServerOverride, mcpNamespace, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import type { RoleGrants } from "./types.ts";

type RecordLike = Record<string, unknown>;
function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
function readConfigFile(file: string, scope: "global" | "project", state: { servers: Map<string, any>; errors: string[]; autoEnableCodemode?: boolean }): void {
  if (!existsSync(file)) return;
  let parsed: unknown;
  try { parsed = JSON.parse(stripBom(readFileSync(file, "utf8"))); }
  catch (error) { state.errors.push(file + ": " + (error instanceof Error ? error.message : String(error))); return; }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    state.errors.push(file + ': expected an object with an "mcpServers" object');
    return;
  }
  if (typeof parsed.autoEnableCodemode === "boolean") state.autoEnableCodemode = parsed.autoEnableCodemode;
  else if (parsed.autoEnableCodemode !== undefined) state.errors.push(file + ": autoEnableCodemode must be a boolean");
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (scope === "project" && isRecord(value) && isMcpServerOverride(value)) {
      const base = state.servers.get(name);
      const extra = Object.keys(value).filter((key) => !["enabled", "exposure", "toolExposure"].includes(key));
      if (!base) { state.errors.push(file + ': server "' + name + '" needs "command" or "url", or a global server to override'); continue; }
      if (extra.length > 0) { state.errors.push(file + ': server "' + name + '": an override can only set enabled, exposure, toolExposure'); continue; }
      const merged = { ...base.config, ...value };
      const result = validateMcpServerConfig(name, merged);
      if (result.kind === "invalid") state.errors.push(file + ': server "' + name + '": ' + result.error);
      else state.servers.set(name, { ...base, config: result.config, override: file });
      continue;
    }
    const result = validateMcpServerConfig(name, value);
    if (result.kind === "invalid") { state.errors.push(file + ': server "' + name + '": ' + result.error); continue; }
    const clash = [...state.servers.keys()].find((other) => other !== name && mcpNamespace(other) === mcpNamespace(name));
    if (clash) { state.errors.push(file + ': server "' + name + '" conflicts with "' + clash + '"'); continue; }
    if (scope === "project" && "url" in result.config && (result.config as RecordLike).auth) {
      state.errors.push(file + ': server "' + name + '": auth is only allowed in the global mcp.json');
      continue;
    }
    state.servers.set(name, { name, config: result.config, source: file, scope });
  }
}

function patternAllows(pattern: string, serverName: string, namespace: string): boolean {
  if (pattern === "mcp__*") return true;
  if (pattern.startsWith("mcp__*__")) return true;
  return pattern.startsWith(namespace + "__") || pattern === namespace;
}

function serverAllowed(patterns: readonly string[], serverName: string): boolean {
  const namespace = mcpNamespace(serverName);
  return patterns.some((pattern) => patternAllows(pattern, serverName, namespace));
}

function applyGrantExposure(config: RecordLike, patterns: readonly string[], serverName: string): RecordLike {
  if (config.exposure === "hidden") return config;
  const namespace = mcpNamespace(serverName);
  const own = patterns.filter((pattern) => pattern.startsWith(namespace + "__"));
  if (own.length === 0) return config;
  const toolExposure: Record<string, string> = { ...(isRecord(config.toolExposure) ? config.toolExposure as Record<string, string> : {}) };
  const exactTools: string[] = [];
  let allTools = false;
  for (const pattern of own) {
    const suffix = pattern.slice((namespace + "__").length);
    if (suffix === "*") allTools = true;
    else if (suffix && !suffix.includes("*")) exactTools.push(suffix);
  }
  if (allTools) {
    // Respect an explicit hidden setting, otherwise make granted tools directly callable by workers.
    if (toolExposure["*"] !== "hidden") toolExposure["*"] = "direct";
  } else {
    for (const tool of exactTools) {
      const match = Object.keys(toolExposure).find(pattern => pattern.includes("*") &&
        new RegExp("^" + pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test(tool));
      const exposure = toolExposure[tool] ?? (match ? toolExposure[match] : undefined);
      toolExposure[tool] = exposure === "hidden" ? "hidden" : "direct";
    }
    for (const tool of Object.keys(toolExposure)) if (!exactTools.includes(tool)) toolExposure[tool] = "hidden";
    toolExposure["*"] = "hidden";
  }
  return { ...config, toolExposure };
}

export function loadFilteredMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean; grants: RoleGrants }) {
  const state: { servers: Map<string, any>; errors: string[]; autoEnableCodemode?: boolean } = { servers: new Map(), errors: [] };
  readConfigFile(path.join(options.agentDir, "mcp.json"), "global", state);
  const projectConfig = options.projectTrusted ? path.join(options.cwd, ".pi", "mcp.json") : undefined;
  if (projectConfig) readConfigFile(projectConfig, "project", state);
  if (projectConfig && state.errors.length) state.servers.clear();
  const servers: any[] = [];
  for (const entry of state.servers.values()) {
    if (entry.config.enabled === false || entry.config.exposure === "hidden") continue;
    if (!options.grants.network && "url" in entry.config) continue;
    if (!serverAllowed(options.grants.mcpToolPatterns, entry.name)) continue;
    servers.push({ ...entry, config: applyGrantExposure(entry.config, options.grants.mcpToolPatterns, entry.name) });
  }
  return {
    servers,
    ...(state.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: state.autoEnableCodemode }),
    errors: state.errors,
    ...(projectConfig ? { projectConfig } : {}),
  };
}
