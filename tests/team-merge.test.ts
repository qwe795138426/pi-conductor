import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { mergeTaskBranches } from "../src/team/merge.ts";
import type { ArbiterRequest, HumanEscalationRequest, RegenerateRequest } from "../src/team/types.ts";
import { WorktreeManager } from "../src/team/worktree.ts";
import { createTaskBranch, createTempGitRepo } from "./helpers/team-git.ts";

function managerFor(repo: ReturnType<typeof createTempGitRepo>, runId: string): WorktreeManager {
  return new WorktreeManager({ repoRoot: repo.repo, worktreeRoot: repo.worktreeRoot, runId });
}

test("integration refuses publication when the main checkout changes during merge", async () => {
  const repo = createTempGitRepo();
  try {
    const manager = managerFor(repo,"user-edit");
    const tracked = repo.git(["ls-files"]).stdout.trim().split("\n")[0];
    const task = createTaskBranch(repo, manager, {waveIndex:0,taskId:"T",files:{"new.txt":"work"}});
    await assert.rejects(mergeTaskBranches({repoRoot:repo.repo,baseRef:repo.baseRef,
      tasks:[{taskId:"T",branch:task.branch,baseRef:repo.baseRef}],
      onEvent:() => repo.write(tracked,"user changes")}), /dirty checkout/);
    assert.equal(repo.read(tracked),"user changes");
    assert.equal(repo.exists("new.txt"),false);
    assert.equal(repo.git(["show",task.branch+":new.txt"]).stdout,"work");
    assert.equal(repo.git(["diff","--cached","--name-only"]).stdout,"");
  } finally {repo.cleanup();}
});

test("mergeTaskBranches fast-forwards the first branch and merges disjoint changes", async () => {
  const repo = createTempGitRepo();
  try {
    const manager = managerFor(repo, "merge-ff-disjoint");
    const a = createTaskBranch(repo, manager, { waveIndex: 0, taskId: "T1", files: { "a.txt": "A\n" } });
    const b = createTaskBranch(repo, manager, { waveIndex: 0, taskId: "T2", files: { "b.txt": "B\n" } });
    const events: string[] = [];
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: repo.baseRef,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: repo.baseRef },
        { taskId: "T2", branch: b.branch, baseRef: repo.baseRef },
      ],
      onEvent: (event) => events.push(event.type),
    });
    assert.equal(report.status, "merged");
    assert.deepEqual(report.results.map((result) => result.status), ["merged", "merged"]);
    assert.deepEqual(report.results.map((result) => result.method), ["fast-forward", "disjoint"]);
    assert.ok(report.results[0].commit);
    assert.ok(report.results[1].commit);
    assert.notEqual(report.finalRef, repo.baseRef);
    assert.equal(repo.read("a.txt"), "A\n");
    assert.equal(repo.read("b.txt"), "B\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    assert.equal(repo.git(["rev-parse", "--verify", "-q", "MERGE_HEAD"], true).status, 1);
    assert.deepEqual(events, ["merge_fast_forward", "merge_disjoint"]);
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("overlapping edits are resolved by a semantic merge arbiter", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.txt", "base\n");
    const base = repo.commitAll("add shared file");
    const manager = managerFor(repo, "merge-arbiter");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "shared.txt": "A\n", "a.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "shared.txt": "B\n", "b.txt": "B\n" },
    });
    const arbiterCalls: ArbiterRequest[] = [];
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base },
        { taskId: "T2", branch: b.branch, baseRef: base },
      ],
      arbiter: async (request) => {
        arbiterCalls.push(request);
        writeFileSync(path.join(request.repoRoot, "shared.txt"), "A+B\n", "utf8");
        return { status: "resolved", resolved: true, summary: "combined both edits", model: "fake/arbiter", thinkingLevel: "medium" };
      },
    });
    assert.equal(report.status, "merged");
    assert.deepEqual(report.results.map((result) => result.method), ["fast-forward", "arbiter"]);
    assert.equal(report.results[1].status, "merged");
    assert.equal(report.results[1].arbiter?.summary, "combined both edits");
    assert.equal(report.results[1].arbiter?.model, "fake/arbiter");
    assert.equal(arbiterCalls.length, 1);
    assert.equal(arbiterCalls[0].taskId, "T2");
    assert.deepEqual(arbiterCalls[0].overlappingFiles, ["shared.txt"]);
    assert.ok(arbiterCalls[0].unmergedFiles.includes("shared.txt"));
    assert.match(arbiterCalls[0].prompt, /T2/);
    assert.equal(repo.read("shared.txt"), "A+B\n");
    assert.equal(repo.read("a.txt"), "A\n");
    assert.equal(repo.read("b.txt"), "B\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("overlapping generated files are regenerated instead of semantically merged", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("gen/out.txt", "base\n");
    const base = repo.commitAll("add generated file");
    const manager = managerFor(repo, "merge-generated");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "gen/out.txt": "from A\n", "a.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "gen/out.txt": "from B\n", "b.txt": "B\n" },
    });
    const regenerateCalls: RegenerateRequest[] = [];
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base, generatedFiles: ["gen/out.txt"] },
        { taskId: "T2", branch: b.branch, baseRef: base, generatedFiles: ["gen/out.txt"] },
      ],
      regenerate: async (request) => {
        regenerateCalls.push(request);
        writeFileSync(path.join(request.repoRoot, "gen/out.txt"), "regenerated A+B\n", "utf8");
        return { ok: true, files: ["gen/out.txt"] };
      },
    });
    assert.equal(report.status, "merged");
    assert.deepEqual(report.results.map((result) => result.method), ["fast-forward", "regenerated"]);
    assert.equal(regenerateCalls.length, 1);
    assert.deepEqual(regenerateCalls[0].files, ["gen/out.txt"]);
    assert.ok(regenerateCalls[0].tasks.some((task) => task.taskId === "T2" && task.branch === b.branch));
    assert.equal(repo.read("gen/out.txt"), "regenerated A+B\n");
    assert.equal(repo.read("a.txt"), "A\n");
    assert.equal(repo.read("b.txt"), "B\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("unresolved semantic merges escalate to a human and leave the repo clean", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.txt", "base\n");
    const base = repo.commitAll("add shared file");
    const manager = managerFor(repo, "merge-escalation");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "shared.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "shared.txt": "B\n" },
    });
    const escalations: HumanEscalationRequest[] = [];
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base },
        { taskId: "T2", branch: b.branch, baseRef: base },
      ],
      arbiter: async () => ({ status: "failed", resolved: false, error: "arbiter could not reconcile" }),
      escalate: async (request) => {
        escalations.push(request);
        return { decision: "abort", summary: "needs human" };
      },
    });
    assert.equal(report.status, "escalated");
    assert.deepEqual(report.results.map((result) => result.status), ["merged", "escalated"]);
    assert.equal(report.results[1].method, "escalated");
    assert.match(report.results[1].reason ?? "", /arbiter could not reconcile/);
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0].taskId, "T2");
    assert.ok(escalations[0].conflictingFiles.includes("shared.txt"));
    assert.equal(repo.read("shared.txt"), "A\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    assert.equal(repo.git(["rev-parse", "--verify", "-q", "MERGE_HEAD"], true).status, 1);
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("missing arbiter and mergeStrategy=ff escalate instead of corrupting the repo", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.txt", "base\n");
    const base = repo.commitAll("add shared file");
    const manager = managerFor(repo, "merge-no-arbiter");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "shared.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "shared.txt": "B\n" },
    });
    const escalations: HumanEscalationRequest[] = [];
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base },
        { taskId: "T2", branch: b.branch, baseRef: base },
      ],
      escalate: async (request) => {
        escalations.push(request);
        return { decision: "abort" };
      },
    });
    assert.equal(report.status, "escalated");
    assert.match(report.results[1].reason ?? "", /no arbiter|none is configured/i);
    assert.equal(escalations.length, 1);
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);

    const nextBase = repo.git(["rev-parse", "HEAD"]).stdout;
    const c = createTaskBranch(repo, manager, {
      waveIndex: 1,
      taskId: "T3",
      baseRef: nextBase,
      files: { "c.txt": "C\n" },
    });
    const d = createTaskBranch(repo, manager, {
      waveIndex: 1,
      taskId: "T4",
      baseRef: nextBase,
      files: { "d.txt": "D\n" },
    });
    const ffEscalations: HumanEscalationRequest[] = [];
    const ffReport = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: nextBase,
      strategy: "ff",
      tasks: [
        { taskId: "T3", branch: c.branch, baseRef: nextBase },
        { taskId: "T4", branch: d.branch, baseRef: nextBase },
      ],
      escalate: async (request) => {
        ffEscalations.push(request);
        return { decision: "abort" };
      },
    });
    assert.equal(ffReport.status, "escalated");
    assert.deepEqual(ffReport.results.map((result) => result.method), ["fast-forward", "escalated"]);
    assert.match(ffReport.results[1].reason ?? "", /fast-forward/);
    assert.equal(ffEscalations.length, 1);
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    manager.cleanupWorktree(c);
    manager.cleanupWorktree(d);
  } finally {
    repo.cleanup();
  }
});

test("human escalation that resolves overlapping edits commits the result and leaves the repo clean", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.txt", "base\n");
    const base = repo.commitAll("add shared file");
    const manager = managerFor(repo, "merge-human-resolved");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "shared.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "shared.txt": "B\n" },
    });
    const events: string[] = [];
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base },
        { taskId: "T2", branch: b.branch, baseRef: base },
      ],
      escalate: async (request) => {
        writeFileSync(path.join(request.repoRoot, "shared.txt"), "A+B resolved\n", "utf8");
        return { decision: "resolved", summary: "human combined edits" };
      },
      onEvent: (event) => events.push(event.type),
    });
    assert.equal(report.status, "merged");
    assert.equal(report.results[1].status, "merged");
    assert.equal(report.results[1].method, "escalated");
    assert.ok(report.results[1].commit);
    assert.equal(repo.read("shared.txt"), "A+B resolved\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    assert.equal(repo.git(["rev-parse", "--verify", "-q", "MERGE_HEAD"], true).status, 1);
    assert.notEqual(report.finalRef, base);
    assert.ok(events.includes("merge_escalation_resolved"));
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("human escalation leaving conflict markers is rejected and rolled back cleanly", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.txt", "base\n");
    const base = repo.commitAll("add shared file");
    const manager = managerFor(repo, "merge-human-markers");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "shared.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "shared.txt": "B\n" },
    });
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base },
        { taskId: "T2", branch: b.branch, baseRef: base },
      ],
      escalate: async (request) => {
        writeFileSync(
          path.join(request.repoRoot, "shared.txt"),
          "<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> task\n",
          "utf8",
        );
        return { decision: "resolved", summary: "claimed resolved with markers" };
      },
    });
    assert.equal(report.status, "escalated");
    assert.equal(report.results[1].status, "escalated");
    assert.match(report.results[1].reason ?? "", /unresolved files/);
    assert.equal(repo.read("shared.txt"), "A\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    assert.equal(repo.git(["rev-parse", "--verify", "-q", "MERGE_HEAD"], true).status, 1);
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("arbiter leaving conflict markers is treated as unresolved and escalated", async () => {
  const repo = createTempGitRepo();
  try {
    repo.write("shared.txt", "base\n");
    const base = repo.commitAll("add shared file");
    const manager = managerFor(repo, "merge-markers");
    const a = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T1",
      baseRef: base,
      files: { "shared.txt": "A\n" },
    });
    const b = createTaskBranch(repo, manager, {
      waveIndex: 0,
      taskId: "T2",
      baseRef: base,
      files: { "shared.txt": "B\n" },
    });
    let escalated = false;
    const report = await mergeTaskBranches({
      repoRoot: repo.repo,
      baseRef: base,
      tasks: [
        { taskId: "T1", branch: a.branch, baseRef: base },
        { taskId: "T2", branch: b.branch, baseRef: base },
      ],
      arbiter: async () => ({ status: "resolved", resolved: true, summary: "claimed resolved" }),
      escalate: async () => {
        escalated = true;
        return { decision: "abort" };
      },
    });
    assert.equal(report.status, "escalated");
    assert.equal(escalated, true);
    assert.match(report.results[1].reason ?? "", /unresolved files/);
    assert.equal(repo.read("shared.txt"), "A\n");
    assert.equal(repo.git(["status", "--porcelain"]).stdout, "");
    manager.cleanupWorktree(a);
    manager.cleanupWorktree(b);
  } finally {
    repo.cleanup();
  }
});

test("arbiter timeout aborts its hook, and conflicting success evidence cannot publish",async()=>{
  const repo=createTempGitRepo();
  try {
    repo.write("shared.txt","base");
    const base=repo.commitAll("base");
    const manager=managerFor(repo,"arbiter-deadline");
    const b=createTaskBranch(repo,manager,{waveIndex:0,taskId:"B",baseRef:base,files:{"shared.txt":"B"}});
    repo.write("shared.txt","main");
    const head=repo.commitAll("main");
    for (const mode of ["timeout","missing","contradiction"]) {
      let aborted=false;
      const report=await mergeTaskBranches({repoRoot:repo.repo,baseRef:base,timeoutMs:500,
        tasks:[{taskId:"B",branch:b.branch,baseRef:base}],
        arbiter:async req=>{
          writeFileSync(path.join(req.repoRoot,"shared.txt"),"candidate");
          if(mode==="timeout") await new Promise<void>(resolve=>req.signal!.addEventListener("abort",()=>{aborted=true;resolve();}));
          if(mode==="missing") return {resolved:true};
          return {status:"done",resolved:true,timedOut:mode==="contradiction"};
        },escalate:async()=>({decision:"abort",resolved:true})});
      assert.equal(aborted,mode==="timeout");
      assert.equal(report.status,"escalated");
      assert.equal(repo.git(["rev-parse","HEAD"]).stdout.trim(),head);
      assert.equal(repo.read("shared.txt"),"main");
    }
  } finally {repo.cleanup();}
});
