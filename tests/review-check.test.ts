import test from "node:test";
import assert from "node:assert/strict";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {createTempGitRepo,git} from "./helpers/team-git.ts";
import {hasReviewSandbox,runReviewCheck} from "../src/review-check.ts";

const options={skip:!hasReviewSandbox(),timeout:15000};

test("review sandbox checks a linked worktree and reads both conflict stages without refreshing the index",options,async()=>{
  const r=createTempGitRepo();
  try {
    const cwd=r.worktreeRoot;
    git(r.repo,["worktree","add","-b","other",cwd,"HEAD"]);
    for(const [dir,content] of [[cwd,"ours"],[r.repo,"theirs"]]) {
      writeFileSync(path.join(dir,"conflict.js"),`// ${content}\n`);
      git(dir,["add","conflict.js"]);
      git(dir,["commit","-qm",content]);
    }
    const head=git(cwd,["rev-parse","HEAD"]).stdout;
    const other=git(r.repo,["rev-parse","HEAD"]).stdout;
    assert.equal(git(cwd,["merge",other],true).status,1);
    const index=path.join(git(cwd,["rev-parse","--absolute-git-dir"]).stdout,"index");
    const before=readFileSync(index);
    assert.equal((await runReviewCheck(cwd,{operation:"revision"})).output.trim(),head);
    assert.equal((await runReviewCheck(cwd,{operation:"revision",refs:["MERGE_HEAD"]})).output.trim(),other);
    assert.match((await runReviewCheck(cwd,{operation:"unmerged"})).output,/conflict.js/);
    assert.match((await runReviewCheck(cwd,{operation:"status"})).output,/AA conflict.js/);
    for(const stage of [2,3]) {
      const result=await runReviewCheck(cwd,{operation:"show",paths:["conflict.js"],stage});
      assert.equal(result.exitCode,0,result.output);
      assert.equal(result.output.trim(),stage===2?"// ours":"// theirs");
    }
    assert.notEqual((await runReviewCheck(cwd,{operation:"diff-check"})).exitCode,0);
    assert.deepEqual(readFileSync(index),before);
  } finally {r.cleanup();}
});

test("review tests get temporary storage but not host secrets, network or checkout writes",options,async()=>{
  const r=createTempGitRepo();
  try {
    writeFileSync(path.join(r.repo,"check.test.cjs"),`
      const assert=require('node:assert/strict'),fs=require('node:fs');
      assert.equal(process.env.PI_SESSION_FILE,undefined);
      assert.equal(process.env.HOME,'/tmp');
      assert.equal(fs.existsSync('/home'),false);
      assert.throws(()=>fs.writeFileSync('must-not-exist','no'),{code:'EROFS'});
      fs.writeFileSync('/tmp/ok','yes');
      assert.deepEqual(Object.keys(require('node:os').networkInterfaces()).filter(n=>n!=='lo'),[]);
    `);
    const paths=["check.test.cjs"];
    for(const operation of ["syntax","node-test"] as const) {
      const result=await runReviewCheck(r.repo,{operation,paths});
      assert.equal(result.exitCode,0,result.output);
    }
    assert.ok(!existsSync(path.join(r.repo,"must-not-exist")));
    for (const arg of ["--help","../parent","/etc/passwd",".git/config"]) {
      await assert.rejects(runReviewCheck(r.repo,{operation:"syntax",paths:[arg]}),/relative/);
    }
    await assert.rejects(runReviewCheck(r.repo,{operation:"diff",refs:["--output=evil"]}),/commit IDs/);
    await assert.rejects(runReviewCheck(r.repo,{operation:"bash" as never}),/Unsupported/);
    await assert.rejects(runReviewCheck(r.repo,{operation:"status"},AbortSignal.abort()),/abort/i);
    writeFileSync(path.join(r.repo,"hang.cjs"),"setInterval(()=>{},1000)");
    await assert.rejects(runReviewCheck(r.repo,{operation:"node-test",paths:["hang.cjs"]},undefined,200),/timed out/);
  } finally {r.cleanup();}
});
