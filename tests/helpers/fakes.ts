import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  ModelDescriptor,
  ModelRegistryLike,
  PiSdkLike,
  ResourceLoaderLike,
  WorkerSessionLike,
} from "../../src/types.ts";

export interface FakeModelOptions extends Partial<ModelDescriptor> {
  provider?: string;
  id?: string;
}

export function fakeModel(provider: string, id: string, overrides: FakeModelOptions = {}): ModelDescriptor {
  const { provider: _provider, id: _id, ...rest } = overrides;
  return {
    name: rest.name ?? `${provider}/${id}`,
    api: "openai-completions",
    reasoning: rest.reasoning ?? true,
    contextWindow: rest.contextWindow ?? 200000,
    maxTokens: rest.maxTokens ?? 16384,
    input: rest.input ?? ["text", "image"],
    thinkingLevelMap: rest.thinkingLevelMap ?? {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
    ...rest,
    provider,
    id,
  };
}

export class FakeRegistry implements ModelRegistryLike {
  models: ModelDescriptor[];
  availableRefs?: Set<string>;

  constructor(models: ModelDescriptor[], availableRefs?: Set<string>) {
    this.models = [...models];
    this.availableRefs = availableRefs;
  }

  setModels(models: ModelDescriptor[]): void {
    this.models = [...models];
  }

  removeRef(ref: string): void {
    this.models = this.models.filter((model) => `${model.provider}/${model.id}` !== ref);
  }

  async getAvailable(): Promise<ModelDescriptor[]> {
    if (!this.availableRefs) return [...this.models];
    return this.models.filter((model) => this.availableRefs!.has(`${model.provider}/${model.id}`));
  }

  async getAll(): Promise<ModelDescriptor[]> {
    return [...this.models];
  }

  find(provider: string, id: string): ModelDescriptor | undefined {
    const model = this.models.find((item) => item.provider === provider && item.id === id);
    if (!model) return undefined;
    if (this.availableRefs && !this.availableRefs.has(`${provider}/${id}`)) return undefined;
    return model;
  }

  getModel(provider: string, id: string): ModelDescriptor | undefined {
    return this.find(provider, id);
  }
}

export interface FakeSdkCalls {
  createAgentSession: Array<Record<string, unknown>>;
  modelRuntimeCreate: Array<Record<string, unknown>>;
  authStorageCreate: Array<string | undefined>;
  modelRegistryCreate: Array<{ authStorage: unknown; modelsPath?: string }>;
  sessionManagerInMemory: Array<{ kind: string; cwd?: string }>;
  sessionManagerCreate: Array<{ kind: string; cwd?: string; dir?: string }>;
  settingsManagerInMemory: Array<{ overrides?: Record<string, unknown>; options?: Record<string, unknown> }>;
  settingsManagerCreate: Array<{ cwd?: string; agentDir?: string; options?: Record<string, unknown> }>;
  resourceLoaders: Array<{ options: Record<string, unknown>; reloaded?: boolean }>;
  bindExtensions: Array<unknown>;
  mcpExtensionCalls: number;
}

export interface FakeSdkBundle {
  sdk: PiSdkLike;
  calls: FakeSdkCalls;
  sessions: Array<WorkerSessionLike & { disposed?: boolean; cwd?: string }>;
  agentDir: string;
}

export function createFakeSdk(options: { agentDir?: string; legacy?: boolean; noRuntimeCreate?: boolean } = {}): FakeSdkBundle {
  const agentDir = options.agentDir ?? "/tmp/fake-agent-dir";
  const calls: FakeSdkCalls = {
    createAgentSession: [],
    modelRuntimeCreate: [],
    authStorageCreate: [],
    modelRegistryCreate: [],
    sessionManagerInMemory: [],
    sessionManagerCreate: [],
    settingsManagerInMemory: [],
    settingsManagerCreate: [],
    resourceLoaders: [],
    bindExtensions: [],
    mcpExtensionCalls: 0,
  };
  const sessions: FakeSdkBundle["sessions"] = [];

  class FakeResourceLoader implements ResourceLoaderLike {
    options: Record<string, unknown>;
    reloaded = false;

    constructor(loaderOptions: Record<string, unknown>) {
      this.options = loaderOptions;
      calls.resourceLoaders.push(this);
    }

    async reload(): Promise<void> {
      this.reloaded = true;
    }

    getExtensions(): unknown {
      return { extensions: [], errors: [], runtime: { kind: "fake-ext-runtime" } };
    }

    getSkills(): unknown {
      return { skills: [], diagnostics: [] };
    }

    getPrompts(): unknown {
      return { prompts: [], diagnostics: [] };
    }

    getThemes(): unknown {
      return { themes: [], diagnostics: [] };
    }

    getAgentsFiles(): unknown {
      return { agentsFiles: [] };
    }

    getSystemPrompt(): unknown {
      return "default fake prompt";
    }

    getAppendSystemPrompt(): unknown {
      return [];
    }

    extendResources(): void {}

    getSystemPromptOverride(): string | undefined {
      const override = this.options.systemPromptOverride;
      return typeof override === "function" ? (override as () => string)() : undefined;
    }
  }

  const sdk: PiSdkLike = {
    getAgentDir: () => agentDir,
    createAgentSession: async (createOptions) => {
      calls.createAgentSession.push(createOptions);
      const session: WorkerSessionLike & { disposed?: boolean; cwd?: string } = {
        sessionId: `fake-session-${sessions.length + 1}`,
        sessionFile: undefined,
        cwd: createOptions.cwd as string,
        disposed: false,
        dispose: () => {
          session.disposed = true;
        },
        bindExtensions: async (bindOptions: unknown) => {
          calls.bindExtensions.push(bindOptions);
          return undefined;
        },
        getActiveToolNames: () => [...((createOptions.tools as string[] | undefined) ?? [])],
        setActiveTools: () => {},
      };
      sessions.push(session);
      return { session, modelFallbackMessage: undefined, extensionsResult: { errors: [] } };
    },
    SessionManager: {
      inMemory: (cwd?: string) => {
        const manager = { kind: "memory", cwd };
        calls.sessionManagerInMemory.push(manager);
        return manager;
      },
      create: (cwd: string, dir?: string) => {
        const manager = { kind: "persisted", cwd, dir };
        calls.sessionManagerCreate.push(manager);
        return manager;
      },
    },
    SettingsManager: {
      inMemory: (overrides?: Record<string, unknown>, options?: Record<string, unknown>) => {
        calls.settingsManagerInMemory.push({ overrides, options });
        return { kind: "memory-settings", overrides, options };
      },
      create: (cwd?: string, dir?: string, options?: Record<string, unknown>) => {
        calls.settingsManagerCreate.push({ cwd, agentDir: dir, options });
        return { kind: "file-settings", cwd, agentDir: dir, options };
      },
    },
    DefaultResourceLoader: FakeResourceLoader as unknown as new (options: Record<string, unknown>) => ResourceLoaderLike,
    createExtensionRuntime: () => ({ kind: "fake-extension-runtime" }),
    createMcpExtension: () => {
      calls.mcpExtensionCalls += 1;
      return { kind: "fake-mcp-extension" };
    },
  };

  if (!options.noRuntimeCreate && !options.legacy) {
    sdk.ModelRuntime = {
      create: async (runtimeOptions?: Record<string, unknown>) => {
        calls.modelRuntimeCreate.push(runtimeOptions ?? {});
        return { kind: "fallback-model-runtime", options: runtimeOptions };
      },
    };
  }
  if (options.legacy) {
    sdk.AuthStorage = {
      create: (authPath?: string) => {
        calls.authStorageCreate.push(authPath);
        return { kind: "legacy-auth-storage", authPath };
      },
    };
    sdk.ModelRegistry = {
      create: (authStorage: unknown, modelsPath?: string) => {
        calls.modelRegistryCreate.push({ authStorage, modelsPath });
        return { kind: "legacy-model-registry", authStorage, modelsPath };
      },
    };
  }
  return { sdk, calls, sessions, agentDir };
}

export function makeTempDir(prefix = "pi-conductor-test-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
