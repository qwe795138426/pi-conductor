import { atomicWrite } from "../core/artifact-write.ts";
import { assertCheckpointPath } from "../checkout-lock.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { HandoffArtifact } from "./types.ts";

export interface HandoffInput {
  fromRole: string;
  toRole: string;
  runId?: string;
  taskId?: string;
  phase?: string;
  summary: string;
  artifacts?: string[];
  decisions?: string[];
  notes?: string[];
  data?: unknown;
  createdAt?: string;
}

function safePart(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "") || "item";
}

export class HandoffStore {
  readonly runDir: string;
  readonly handoffsDir: string;
  readonly indexPath: string;
  private readonly now: () => Date;

  constructor(runDir: string, options: { now?: () => Date } = {}) {
    this.runDir = path.resolve(runDir);
    this.handoffsDir = path.join(this.runDir, "handoffs");
    this.indexPath = path.join(this.handoffsDir, "index.json");
    this.now = options.now ?? (() => new Date());
    assertCheckpointPath(this.runDir,this.indexPath);
    mkdirSync(this.handoffsDir, { recursive: true });
  }

  private nextSeq(): number {
    assertCheckpointPath(this.runDir,this.indexPath);
    if (existsSync(this.indexPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.indexPath, "utf8")) as unknown;
        if (Array.isArray(parsed) && parsed.length > 0) {
          const maxSeq = Math.max(...parsed.map((item) => (item && typeof item === "object" ? Number((item as { seq?: unknown }).seq) || 0 : 0)));
          if (maxSeq > 0) return maxSeq + 1;
        }
      } catch {
        // fall through to directory scan
      }
    }
    try {
      const files = readdirSync(this.handoffsDir).filter((file) => file.endsWith(".json") && file !== "index.json");
      return files.length + 1;
    } catch {
      return 1;
    }
  }

  write(input: HandoffInput): HandoffArtifact {
    const seq = this.nextSeq();
    const id = `handoff-${seq}-${safePart(input.fromRole)}-to-${safePart(input.toRole)}`;
    const fileName = `${id}.json`;
    const target = path.join(this.handoffsDir, fileName);
    const artifact: HandoffArtifact = {
      id,
      seq,
      fromRole: input.fromRole,
      toRole: input.toRole,
      runId: input.runId,
      taskId: input.taskId,
      phase: input.phase,
      summary: input.summary,
      artifacts: [...(input.artifacts ?? [])],
      decisions: [...(input.decisions ?? [])],
      notes: input.notes ? [...input.notes] : undefined,
      data: input.data,
      createdAt: input.createdAt ?? this.now().toISOString(),
      path: target,
    };
    atomicWrite(target, `${JSON.stringify(artifact, null, 2)}\n`);
    const index = this.list();
    atomicWrite(this.indexPath, `${JSON.stringify(index, null, 2)}\n`);
    return artifact;
  }

  list(): HandoffArtifact[] {
    if (!existsSync(this.handoffsDir)) return [];
    const files = readdirSync(this.handoffsDir)
      .filter((file) => file.endsWith(".json") && file !== "index.json")
      .sort();
    const artifacts: HandoffArtifact[] = [];
    for (const file of files) {
      try {
        assertCheckpointPath(this.runDir,path.join(this.handoffsDir,file));
        const parsed = JSON.parse(readFileSync(path.join(this.handoffsDir, file), "utf8")) as HandoffArtifact;
        if (parsed && typeof parsed === "object") artifacts.push(parsed);
      } catch {
        // ignore malformed handoff artifact
      }
    }
    return artifacts.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }
}

export function writeHandoff(runDir: string, input: HandoffInput, options: { now?: () => Date } = {}): HandoffArtifact {
  return new HandoffStore(runDir, options).write(input);
}
