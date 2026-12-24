import { existsSync, readFileSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  ArbiterRequest,
  ArbiterResult,
  GeneratedFileRegenerator,
  HumanEscalationRequest,
  HumanEscalationResult,
  MergeOptions,
  MergeReport,
  MergeTaskInput,
  RegenerateResult,
  TaskMergeResult,
} from "./types.ts";
import { gitStdout, runGit } from "./worktree.ts";

export class MergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeError";
  }
}

export const DEFAULT_GENERATED_FILE_PATTERNS = [
  "**/*.generated.*",
  "**/*.generated",
  "**/*.g.dart",
  "**/dist/**",
  "**/build/**",
  "**/__generated__/**",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(glob: string): RegExp {
  let pattern = glob.replace(/\\/g, "/");
  let out = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 2;
        } else {
          out += ".*";
          index += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += escapeRegExp(char);
    }
  }
  out += "$";
  return new RegExp(out);
}

function matchesAny(file: string, patterns: readonly string[]): boolean {
  const normalized = file.replace(/\\/g, "/");
  return patterns.some((pattern) => {
    const trimmed = pattern.trim();
    if (!trimmed) return false;
    if (!/[*?]/.test(trimmed)) return normalized === trimmed || normalized.startsWith(`${trimmed.replace(/\/+$/, "")}/`);
    return globToRegExp(trimmed).test(normalized);
  });
}

export function isGeneratedFile(
  file: string,
  taskGeneratedFiles: readonly string[] | undefined,
  extraPatterns: readonly string[] | undefined,
): boolean {
  const patterns = [...(taskGeneratedFiles ?? []), ...(extraPatterns ?? []), ...DEFAULT_GENERATED_FILE_PATTERNS];
  return matchesAny(file, patterns);
}

function parseLines(output: string): string[] {
  return [...new Set(output.split("\0").filter(Boolean))];
}

function isSafeRepoRelativePath(file: string): boolean {
  if (!file || path.isAbsolute(file) || file.includes("\0")) return false;
  const parts = file.split(/[\\/]/);
  return !parts.some((part) => part === ".." || part === "." || part === "");
}

function validateBranchOrRef(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new MergeError(`${label} is required`);
  if (trimmed.startsWith("-")) throw new MergeError(`${label} cannot start with "-": ${JSON.stringify(value)}`);
  if (/[\s\u0000-\u001f\u007f~^:?*\[\\]/.test(trimmed) || trimmed.includes("..") || trimmed.includes("@{") || trimmed.endsWith(".lock")) {
    throw new MergeError(`${label} is not a safe git ref: ${JSON.stringify(value)}`);
  }
  return trimmed;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, label: string): Promise<T> {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface MergeContext {
  options: MergeOptions;
  repoRoot: string;
  baseRef: string;
  strategy: NonNullable<MergeOptions["strategy"]>;
  results: TaskMergeResult[];
  emit: NonNullable<MergeOptions["onEvent"]>;
  git(args: string[]): ReturnType<typeof runGit>;
}

function makeContext(options: MergeOptions): MergeContext {
  const repoRoot = path.resolve(options.repoRoot);
  const baseRef = validateBranchOrRef(options.baseRef, "baseRef");
  const strategy = options.strategy ?? "auto";
  const emit = options.onEvent ?? (() => {});
  return {
    options,
    repoRoot,
    baseRef,
    strategy,
    results: [],
    emit,
    git: (args: string[]) =>
      runGit(args, {
        cwd: repoRoot,
        allowFailure: true,
        timeoutMs: options.timeoutMs,
      }),
  };
}

function headCommit(ctx: MergeContext): string {
  return gitStdout(["rev-parse", "HEAD"], { cwd: ctx.repoRoot });
}

function hasMergeHead(ctx: MergeContext): boolean {
  return ctx.git(["rev-parse", "--verify", "-q", "MERGE_HEAD"]).status === 0;
}

function abortMerge(ctx: MergeContext): void {
  if (hasMergeHead(ctx)) {
    const aborted = ctx.git(["merge", "--abort"]);
    if (aborted.status !== 0 && hasMergeHead(ctx)) {
      ctx.git(["reset", "--merge"]);
    }
  }
}

function restoreTrackedClean(ctx: MergeContext): void {
  // Escalation handlers run on top of a clean HEAD; never leave their partial
  // edits/staged changes behind when escalation does not result in a merge.
  ctx.git(["reset", "--hard", "HEAD"]);
}

function unmergedFiles(ctx: MergeContext): string[] {
  return parseLines(ctx.git(["diff", "--name-only", "-z", "--diff-filter=U"]).stdout);
}

function hasConflictMarkers(repoRoot: string, files: readonly string[]): string[] {
  const unresolved: string[] = [];
  for (const file of files) {
    if (!isSafeRepoRelativePath(file)) continue;
    const target = path.join(repoRoot, file);
    if (!existsSync(target)) continue;
    try {
      const content = readFileSync(target, "utf8");
      if (/^(?:<{7,}|>{7,})(?:\s|$)/m.test(content) || /^={7,}\s*$/m.test(content)) {
        unresolved.push(file);
      }
    } catch {
      // ignore unreadable files; git unmerged checks still apply
    }
  }
  return unresolved;
}

function stageSafePaths(ctx: MergeContext, files: readonly string[]): void {
  const safe = [...new Set(files)].filter(isSafeRepoRelativePath);
  ctx.git(["add", "-u"]);
  if (safe.length > 0) {
    ctx.git(["add", "-A", "--", ...safe]);
  }
}

function commitPendingMerge(ctx: MergeContext, message: string, headBefore: string): { commit?: string; error?: string } {
  const currentHead = headCommit(ctx);
  if (currentHead !== headBefore && !hasMergeHead(ctx)) {
    return { commit: currentHead };
  }
  const mergeHead = hasMergeHead(ctx);
  const staged = ctx.git(["diff", "--cached", "--quiet"]).status === 1;
  if (!mergeHead && !staged) {
    return { commit: currentHead };
  }
  const commitArgs = ["commit", "-m", message];
  let commit = ctx.git(commitArgs);
  if (commit.status !== 0 && /identity|user\.email|user\.name/i.test(commit.stderr)) {
    commit = ctx.git(["-c", "user.name=pi-conductor", "-c", "user.email=pi-conductor@localhost", ...commitArgs]);
  }
  if (commit.status !== 0) {
    return { error: commit.stderr.trim() || commit.stdout.trim() || "git commit failed" };
  }
  return { commit: headCommit(ctx) };
}

function resetGeneratedToBase(ctx: MergeContext, baseRef: string, files: readonly string[]): void {
  for (const file of files) {
    if (!isSafeRepoRelativePath(file)) continue;
    const checkout = ctx.git(["checkout", baseRef, "--", file]);
    if (checkout.status !== 0) {
      ctx.git(["rm", "-f", "--ignore-unmatch", "--", file]);
    }
  }
}

async function escalateTask(
  ctx: MergeContext,
  task: MergeTaskInput,
  reason: string,
  details: {
    overlappingFiles: string[];
    conflicts: string[];
    unmerged: string[];
    method?: TaskMergeResult["method"];
  },
): Promise<TaskMergeResult> {
  abortMerge(ctx);
  const headBefore = headCommit(ctx);
  const request: HumanEscalationRequest = {
    repoRoot: ctx.repoRoot,
    baseRef: ctx.baseRef,
    taskId: task.taskId,
    branch: task.branch,
    reason,
    conflictingFiles: details.conflicts,
    overlappingFiles: details.overlappingFiles,
    unmergedFiles: details.unmerged,
    taskResults: [...ctx.results],
  };
  let escalation: HumanEscalationResult | void = undefined;
  let escalationError: string | undefined;
  if (ctx.options.escalate) {
    try {
      escalation = await withTimeout(
        Promise.resolve(ctx.options.escalate(request)),
        ctx.options.timeoutMs,
        "human escalation",
      );
    } catch (error) {
      escalationError = error instanceof Error ? error.message : String(error);
    }
  }
  ctx.options.signal?.throwIfAborted();
  const resolved = escalation?.resolved === true || escalation?.decision === "resolved";
  if (resolved) {
    const candidateFiles = [...new Set([...details.conflicts, ...details.overlappingFiles, ...unmergedFiles(ctx)])];
    const markerFiles = hasConflictMarkers(ctx.repoRoot, candidateFiles);
    const stillUnmerged = unmergedFiles(ctx);
    if (stillUnmerged.length > 0 || markerFiles.length > 0) {
      const unresolved = [...new Set([...stillUnmerged, ...markerFiles])];
      const unresolvedReason = `human escalation claimed resolved but left unresolved files: ${unresolved.join(", ")}`;
      restoreTrackedClean(ctx);
      ctx.emit({
        type: "merge_escalated",
        taskId: task.taskId,
        message: `merge for ${task.taskId} escalated: ${unresolvedReason}`,
        details: { reason: unresolvedReason, conflictingFiles: unresolved, overlappingFiles: details.overlappingFiles, escalation, escalationError },
      });
      return {
        taskId: task.taskId,
        status: "escalated",
        method: "escalated",
        branch: task.branch,
        files: [],
        overlappingFiles: details.overlappingFiles,
        conflicts: unresolved,
        reason: unresolvedReason,
        escalation,
      };
    }
    stageSafePaths(ctx, [...new Set([...details.conflicts, ...details.overlappingFiles, ...stillUnmerged])]);
    const committed = commitPendingMerge(ctx, `conductor: human-resolved merge for ${task.taskId}`, headBefore);
    if (committed.commit === headBefore) committed.error = "No resolution committed";
    if (committed.error) {
      const commitReason = `human-resolved merge commit failed: ${committed.error}`;
      restoreTrackedClean(ctx);
      ctx.emit({
        type: "merge_escalated",
        taskId: task.taskId,
        message: `merge for ${task.taskId} escalated: ${commitReason}`,
        details: { reason: commitReason, conflictingFiles: details.conflicts, overlappingFiles: details.overlappingFiles, escalation, escalationError },
      });
      return {
        taskId: task.taskId,
        status: "escalated",
        method: "escalated",
        branch: task.branch,
        files: [],
        overlappingFiles: details.overlappingFiles,
        conflicts: details.conflicts,
        reason: commitReason,
        escalation,
      };
    }
    const commit =
      escalation && "commit" in escalation && escalation.commit
        ? escalation.commit
        : committed.commit ?? headCommit(ctx);
    ctx.emit({
      type: "merge_escalation_resolved",
      taskId: task.taskId,
      message: `merge for ${task.taskId} resolved by human escalation`,
      details: { reason, conflictingFiles: details.conflicts, overlappingFiles: details.overlappingFiles, escalation, escalationError, commit },
    });
    return {
      taskId: task.taskId,
      status: "merged",
      method: "escalated",
      branch: task.branch,
      commit,
      files: [],
      overlappingFiles: details.overlappingFiles,
      conflicts: details.conflicts,
      reason,
      escalation,
    };
  }
  restoreTrackedClean(ctx);
  ctx.emit({
    type: "merge_escalated",
    taskId: task.taskId,
    message: `merge for ${task.taskId} escalated: ${reason}`,
    details: { reason, conflictingFiles: details.conflicts, overlappingFiles: details.overlappingFiles, escalation, escalationError },
  });
  return {
    taskId: task.taskId,
    status: "escalated",
    method: "escalated",
    branch: task.branch,
    files: [],
    overlappingFiles: details.overlappingFiles,
    conflicts: details.conflicts,
    reason: escalationError ?? escalation?.error ?? reason,
    escalation,
  };
}

async function resolveWithArbiter(
  ctx: MergeContext,
  task: MergeTaskInput,
  taskFiles: string[],
  overlappingFiles: string[],
  alreadyMergedTaskIds: string[],
  mergeStarted: boolean,
): Promise<TaskMergeResult> {
  if (!mergeStarted) {
    const merge = ctx.git(["merge", "--no-commit", "--no-ff", task.branch]);
    if (merge.status !== 0 && !hasMergeHead(ctx)) {
      const unmerged = unmergedFiles(ctx);
      if (unmerged.length === 0) {
        abortMerge(ctx);
        return escalateTask(ctx, task, `git merge failed before arbiter: ${merge.stderr.trim() || merge.stdout.trim() || "unknown error"}`, {
          overlappingFiles,
          conflicts: [],
          unmerged: [],
        });
      }
    }
  }
  const headBefore = headCommit(ctx);
  const unmerged = unmergedFiles(ctx);
  if (!ctx.options.arbiter) {
    return escalateTask(ctx, task, "overlapping edits require an arbiter runner, but none is configured", {
      overlappingFiles,
      conflicts: unmerged,
      unmerged,
    });
  }
  const prompt = [
    `Resolve the semantic merge conflict for task ${task.taskId} (branch ${task.branch}) in ${ctx.repoRoot}.`,
    `Base ref: ${ctx.baseRef}. Already merged tasks: ${alreadyMergedTaskIds.join(", ") || "none"}.`,
    overlappingFiles.length > 0 ? `Overlapping files: ${overlappingFiles.join(", ")}` : "No overlapping files detected.",
    unmerged.length > 0 ? `Unmerged files: ${unmerged.join(", ")}` : "No unmerged files; verify semantic correctness of overlapping edits.",
    "Inspect both sides, edit the files to a correct combined result, stage resolved files, and leave no unmerged paths.",
    "End with TASK_RESULT:\nstatus: done|blocked|failed\nsummary: <verification and changes>",
  ].join("\n");
  const request: ArbiterRequest = {
    repoRoot: ctx.repoRoot,
    baseRef: ctx.baseRef,
    taskId: task.taskId,
    branch: task.branch,
    alreadyMergedTaskIds: [...alreadyMergedTaskIds],
    overlappingFiles: [...overlappingFiles],
    conflictFiles: [...unmerged],
    unmergedFiles: [...unmerged],
    prompt,
    signal: ctx.options.signal,
    timeoutMs: ctx.options.timeoutMs,
  };
  ctx.emit({
    type: "merge_arbiter_started",
    taskId: task.taskId,
    message: `semantic merge arbiter started for ${task.taskId}`,
    details: { overlappingFiles, unmergedFiles: unmerged },
  });
  const cancel = new AbortController();
  request.signal = request.signal ? AbortSignal.any([request.signal,cancel.signal]) : cancel.signal;
  let arbiterResult: ArbiterResult | undefined;
  let arbiterError: string | undefined;
  try {
    arbiterResult = await withTimeout(
      Promise.resolve(ctx.options.arbiter(request)),
      ctx.options.timeoutMs,
      "merge arbiter",
    );
  } catch (error) {
    cancel.abort(error);
    arbiterError = error instanceof Error ? error.message : String(error);
  }
  ctx.options.signal?.throwIfAborted();
  if (!arbiterResult || arbiterError || arbiterResult.error || arbiterResult.resolved === false ||
      !(arbiterResult.status === "resolved" || arbiterResult.status === "done" || (arbiterResult.status === undefined && arbiterResult.resolved === true))) {
    const reason = arbiterError ?? arbiterResult?.error ?? "arbiter failed to resolve merge";
    const remaining = unmergedFiles(ctx);
    return escalateTask(ctx, task, reason, {
      overlappingFiles,
      conflicts: remaining,
      unmerged: remaining,
    });
  }
  stageSafePaths(ctx, [...unmerged, ...overlappingFiles]);
  const markerFiles = hasConflictMarkers(ctx.repoRoot, [...new Set([...unmerged, ...overlappingFiles])]);
  const stillUnmerged = unmergedFiles(ctx);
  if (stillUnmerged.length > 0 || markerFiles.length > 0) {
    const unresolved = [...new Set([...stillUnmerged, ...markerFiles])];
    return escalateTask(ctx, task, `arbiter left unresolved files: ${unresolved.join(", ")}`, {
      overlappingFiles,
      conflicts: unresolved,
      unmerged: unresolved,
    });
  }
  const committed = commitPendingMerge(ctx, `conductor: arbiter merge for ${task.taskId}`, headBefore);
  if (committed.error) {
    return escalateTask(ctx, task, `arbiter merge commit failed: ${committed.error}`, {
      overlappingFiles,
      conflicts: [],
      unmerged: [],
    });
  }
  ctx.emit({
    type: "merge_arbiter_resolved",
    taskId: task.taskId,
    message: `semantic merge arbiter resolved ${task.taskId}`,
    details: { commit: committed.commit, summary: arbiterResult.summary, model: arbiterResult.model },
  });
  return {
    taskId: task.taskId,
    status: "merged",
    method: "arbiter",
    branch: task.branch,
    commit: committed.commit,
    files: taskFiles,
    overlappingFiles,
    conflicts: unmerged,
    arbiter: {
      summary: arbiterResult.summary,
      model: arbiterResult.model,
      thinkingLevel: arbiterResult.thinkingLevel,
    },
  };
}

async function regenerateAndMerge(
  ctx: MergeContext,
  task: MergeTaskInput,
  taskFiles: string[],
  generatedFiles: string[],
  overlappingFiles: string[],
  alreadyMergedTaskIds: string[],
): Promise<TaskMergeResult> {
  const merge = ctx.git(["merge", "--no-commit", "--no-ff", task.branch]);
  if (merge.status !== 0 && !hasMergeHead(ctx)) {
    const unmerged = unmergedFiles(ctx);
    if (unmerged.length === 0) {
      abortMerge(ctx);
      return escalateTask(ctx, task, `git merge failed before regeneration: ${merge.stderr.trim() || merge.stdout.trim() || "unknown error"}`, {
        overlappingFiles,
        conflicts: [],
        unmerged: [],
      });
    }
  }
  const headBefore = headCommit(ctx);
  const allGenerated = [...new Set([...generatedFiles, ...unmergedFiles(ctx).filter((file) => isGeneratedFile(file, task.generatedFiles, ctx.options.generatedFilePatterns))])];
  resetGeneratedToBase(ctx, task.baseRef || ctx.baseRef, allGenerated);

  let regen: RegenerateResult | boolean | void = undefined;
  let regenError: string | undefined;
  const regenerator: GeneratedFileRegenerator | undefined = ctx.options.regenerate;
  if (!regenerator) {
    regenError = "overlapping generated files require a regeneration callback";
  } else {
    try {
      regen = await withTimeout(
        Promise.resolve(
          regenerator({
            repoRoot: ctx.repoRoot,
            baseRef: ctx.baseRef,
            files: allGenerated,
            tasks: [
              ...ctx.results.map((result) => ({ taskId: result.taskId, branch: result.branch ?? "" })),
              { taskId: task.taskId, branch: task.branch, generatedFiles: task.generatedFiles },
            ],
          }),
        ),
        ctx.options.timeoutMs,
        "generated file regeneration",
      );
    } catch (error) {
      regenError = error instanceof Error ? error.message : String(error);
    }
  }
  ctx.options.signal?.throwIfAborted();
  const regenOk =
    regenError === undefined &&
    (regen === true || regen === undefined || (typeof regen === "object" && regen !== null && regen.ok !== false));
  if (!regenOk) {
    const reason = regenError ?? (typeof regen === "object" && regen !== null ? regen.error : undefined) ?? "generated file regeneration failed";
    abortMerge(ctx);
    if (ctx.options.arbiter) {
      return resolveWithArbiter(ctx, task, taskFiles, overlappingFiles, alreadyMergedTaskIds, false);
    }
    return escalateTask(ctx, task, reason, {
      overlappingFiles,
      conflicts: allGenerated,
      unmerged: [],
    });
  }
  const regenFiles = typeof regen === "object" && regen !== null && Array.isArray(regen.files) ? regen.files : allGenerated;
  stageSafePaths(ctx, [...allGenerated, ...regenFiles]);
  const stillUnmerged = unmergedFiles(ctx).filter((file) => !allGenerated.includes(file));
  if (stillUnmerged.length > 0) {
    return resolveWithArbiter(ctx, task, taskFiles, overlappingFiles, alreadyMergedTaskIds, true);
  }
  const committed = commitPendingMerge(ctx, `conductor: regenerate generated files and merge ${task.taskId}`, headBefore);
  if (committed.error) {
    return escalateTask(ctx, task, `regenerated merge commit failed: ${committed.error}`, {
      overlappingFiles,
      conflicts: [],
      unmerged: [],
    });
  }
  ctx.emit({
    type: "merge_regenerated",
    taskId: task.taskId,
    message: `regenerated ${allGenerated.length} generated file(s) for ${task.taskId}`,
    details: { generatedFiles: allGenerated, commit: committed.commit },
  });
  return {
    taskId: task.taskId,
    status: "merged",
    method: "regenerated",
    branch: task.branch,
    commit: committed.commit,
    files: taskFiles,
    generatedFiles: allGenerated,
    overlappingFiles,
  };
}

async function mergeOne(ctx: MergeContext, task: MergeTaskInput, alreadyMergedTaskIds: string[]): Promise<TaskMergeResult> {
  const branch = validateBranchOrRef(task.branch, `branch for ${task.taskId}`);
  const taskBase = validateBranchOrRef(task.baseRef || ctx.baseRef, `baseRef for ${task.taskId}`);
  const verify = ctx.git(["rev-parse", "--verify", `${branch}^{commit}`]);
  if (verify.status !== 0) {
    return {
      taskId: task.taskId,
      status: "failed",
      method: "failed",
      branch,
      files: [],
      reason: `branch ${branch} does not exist`,
    };
  }
  const ahead = ctx.git(["rev-list", "--count", `${taskBase}..${branch}`]).stdout.trim();
  if (ahead === "0") {
    ctx.emit({
      type: "merge_skipped",
      taskId: task.taskId,
      message: `task ${task.taskId} has no commits to merge`,
      details: { branch, baseRef: taskBase },
    });
    return { taskId: task.taskId, status: "skipped", method: "skipped", branch, files: [], reason: "no commits ahead of wave base" };
  }
  const files = parseLines(ctx.git(["diff", "--name-only", "-z", taskBase, branch]).stdout);
  const generatedFiles = files.filter((file) => isGeneratedFile(file, task.generatedFiles, ctx.options.generatedFilePatterns));
  const nonGeneratedFiles = files.filter((file) => !generatedFiles.includes(file));
  const headBefore = headCommit(ctx);
  const isAncestor = ctx.git(["merge-base", "--is-ancestor", headBefore, branch]).status === 0;

  if (isAncestor && ctx.strategy !== "arbiter") {
    const ff = ctx.git(["merge", "--ff-only", branch]);
    if (ff.status === 0) {
      const commit = headCommit(ctx);
      ctx.emit({
        type: "merge_fast_forward",
        taskId: task.taskId,
        message: `fast-forward merged ${task.taskId}`,
        details: { branch, commit, files },
      });
      return { taskId: task.taskId, status: "merged", method: "fast-forward", branch, commit, files };
    }
    return escalateTask(ctx, task, `fast-forward merge failed: ${ff.stderr.trim() || ff.stdout.trim() || "unknown error"}`, {
      overlappingFiles: [],
      conflicts: unmergedFiles(ctx),
      unmerged: unmergedFiles(ctx),
    });
  }

  if (ctx.strategy === "ff") {
    return escalateTask(ctx, task, "fast-forward merge is not possible under mergeStrategy=ff", {
      overlappingFiles: [],
      conflicts: [],
      unmerged: [],
    });
  }

  const integrationFiles = parseLines(ctx.git(["diff", "--name-only", "-z", taskBase, "HEAD"]).stdout);
  const integrationSet = new Set(integrationFiles);
  const overlappingFiles = files.filter((file) => integrationSet.has(file));
  const overlappingNonGenerated = overlappingFiles.filter((file) => !generatedFiles.includes(file));
  const overlappingGenerated = overlappingFiles.filter((file) => generatedFiles.includes(file));

  if (overlappingGenerated.length > 0) {
    return regenerateAndMerge(ctx, task, files, generatedFiles, overlappingFiles, alreadyMergedTaskIds);
  }

  if (ctx.strategy === "arbiter" || (overlappingNonGenerated.length > 0 && ctx.strategy === "auto")) {
    return resolveWithArbiter(ctx, task, files, overlappingNonGenerated.length > 0 ? overlappingNonGenerated : overlappingFiles, alreadyMergedTaskIds, false);
  }

  const merge = ctx.git(["merge", "--no-edit", branch]);
  if (merge.status === 0) {
    const commit = headCommit(ctx);
    ctx.emit({
      type: "merge_disjoint",
      taskId: task.taskId,
      message: `merged disjoint changes for ${task.taskId}`,
      details: { branch, commit, files, overlappingFiles },
    });
    return {
      taskId: task.taskId,
      status: "merged",
      method: "disjoint",
      branch,
      commit,
      files,
      overlappingFiles: overlappingNonGenerated,
    };
  }
  const unmerged = unmergedFiles(ctx);
  if (unmerged.length > 0) {
    const generatedConflicts = unmerged.filter((file) => isGeneratedFile(file, task.generatedFiles, ctx.options.generatedFilePatterns));
    if (generatedConflicts.length > 0) {
      return regenerateAndMerge(ctx, task, files, generatedFiles, overlappingFiles, alreadyMergedTaskIds);
    }
    return resolveWithArbiter(ctx, task, files, overlappingNonGenerated.length > 0 ? overlappingNonGenerated : unmerged, alreadyMergedTaskIds, true);
  }
  abortMerge(ctx);
  return escalateTask(ctx, task, `git merge failed: ${merge.stderr.trim() || merge.stdout.trim() || "unknown error"}`, {
    overlappingFiles,
    conflicts: [],
    unmerged: [],
  });
}

/**
 * Merge completed task branches into the repository's current HEAD in wave
 * order. Handles fast-forward, disjoint merges, generated-file regeneration,
 * semantic arbitration for overlapping edits, and human escalation.
 */
export async function mergeTaskBranches(options: MergeOptions): Promise<MergeReport> {
  const main = {cwd:options.repoRoot};
  const head = gitStdout(["rev-parse", "HEAD"], main);
  const branch = gitStdout(["rev-parse", "--abbrev-ref", "HEAD"], main);
  const checkMain = () => {
    if (gitStdout(["rev-parse", "HEAD"], main) !== head || gitStdout(["rev-parse", "--abbrev-ref", "HEAD"], main) !== branch ||
        gitStdout(["status", "--porcelain", "--untracked-files=no"], main)) {
      throw new MergeError("Changed or dirty checkout, refusing to publish integration");
    }
  };
  checkMain();
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-integration-"));
  const integration = path.join(root,"work");
  let added = false;
  try {
    runGit(["worktree","add","--detach",integration,head], main);
    added = true;
    const report = await integrateBranches({...options,repoRoot:integration});
    if (report.finalRef && report.finalRef !== head) {
      options.signal?.throwIfAborted();
      checkMain();
      runGit(["merge", "--ff-only", "--no-overwrite-ignore", report.finalRef],main);
    }
    return report;
  } finally {
    if (added) runGit(["worktree","remove","--force",integration],main);
    rmdirSync(root);
  }
}

async function integrateBranches(options: MergeOptions): Promise<MergeReport> {
  const ctx = makeContext(options);
  if (options.tasks.length === 0) {
    return { status: "merged", results: [], baseRef: ctx.baseRef, finalRef: headCommit(ctx) };
  }
  const verified = ctx.git(["rev-parse", "--verify", `${ctx.baseRef}^{commit}`]);
  if (verified.status !== 0) {
    throw new MergeError(`baseRef ${JSON.stringify(ctx.baseRef)} is not a valid commit in ${ctx.repoRoot}`);
  }
  const dirty = ctx.git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.status !== 0 || dirty.stdout.trim().length > 0) {
    throw new MergeError(
      `mergeTaskBranches requires a clean tracked working tree in ${ctx.repoRoot}; refusing to merge into a dirty checkout`,
    );
  }
  let stop = false;
  let stopStatus: MergeReport["status"] | undefined;
  for (const task of options.tasks) {
    if (stop) {
      ctx.results.push({
        taskId: task.taskId,
        status: "skipped",
        method: "skipped",
        branch: task.branch,
        files: [],
        reason: "wave merge stopped after an earlier escalation or failure",
      });
      continue;
    }
    if (options.signal?.aborted) {
      ctx.results.push({
        taskId: task.taskId,
        status: "failed",
        method: "failed",
        branch: task.branch,
        files: [],
        reason: "merge cancelled",
      });
      stop = true;
      stopStatus = "failed";
      continue;
    }
    let result: TaskMergeResult;
    try {
      result = await mergeOne(ctx, task, [
        ...(options.alreadyMergedTaskIds ?? []),
        ...ctx.results.filter(item => item.status === "merged").map(item => item.taskId),
      ]);
    } catch (error) {
      abortMerge(ctx);
      result = {
        taskId: task.taskId,
        status: "failed",
        method: "failed",
        branch: task.branch,
        files: [],
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    ctx.results.push(result);
    if (result.status === "escalated") {
      stop = true;
      stopStatus = "escalated";
    } else if (result.status === "failed") {
      stop = true;
      stopStatus = "failed";
    }
  }
  const finalRef = headCommit(ctx);
  let status: MergeReport["status"] = "merged";
  if (stopStatus === "escalated") status = "escalated";
  else if (stopStatus === "failed" || ctx.results.some((result) => result.status === "failed")) status = "failed";
  else if (ctx.results.some((result) => result.status === "escalated")) status = "escalated";
  return { status, results: ctx.results, baseRef: ctx.baseRef, finalRef };
}
