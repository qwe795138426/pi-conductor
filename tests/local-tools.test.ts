import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type Model, type Api, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { defaultConfig } from "../src/config.ts";
import { createIsolatedWorkerSession } from "../src/session.ts";
import { makeTempDir } from "./helpers/fakes.ts";

const serverScript = `
const fs = require('node:fs');
fs.writeFileSync(process.argv[2], 'started');
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if(id == null) return;
  const result = method === 'initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local',version:'1'}} :
    method === 'tools/list' ? {tools:['ping','other'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))} :
    {content:[{type:'text',text:'pong'}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});`;

test("Pi SDK scopes MCP server startup, tool exposure and loopback web access", {timeout:20000}, async () => {
  const temp = makeTempDir();
  const dir = temp.dir;
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let hits = 0;
  const web = createServer((_req,res) => {hits++;res.end("loopback-ok");});
  try {
    web.listen(0,"127.0.0.1");
    await once(web,"listening");
    const addr = web.address();
    assert.ok(addr && typeof addr !== "string");
    const ext = path.join(dir,"web.mjs");
    writeFileSync(ext, `export default pi => pi.registerTool({name:"web_probe", label:"probe", description:"local probe",parameters:{type:"object",properties:{}},
      async execute(){return {content:[{type:"text",text:await (await fetch("http://127.0.0.1:${addr.port}")).text()}],details:{}}}});`);
    const script = path.join(dir,"test-server.cjs");
    writeFileSync(script,serverScript);
    const server = (name:string) => ({command:process.execPath,args:[script,path.join(dir,name)]});
    writeFileSync(path.join(dir,"mcp.json"),JSON.stringify({mcpServers:{local:{...server("allowed"),exposure:"direct"}, unrelated:{...server("forbidden"),exposure:"direct"}}}));
    const runtime = await ModelRuntime.create({authPath:path.join(dir,"auth.json"),modelsPath:path.join(dir,"models.json")});
    const cost = { input:0,output:0,cacheRead:0,cacheWrite:0 };
    const offered:string[][] = [];
    const responses:string[] = [];
    let queue:string[] = [];
    runtime.registerProvider("local-test", {api:"local-test",baseUrl:"http://127.0.0.1:1",apiKey:"local-only",
      models:[{id:"probe",name:"probe",input:["text"],reasoning:false,contextWindow:64000,maxTokens:4096,cost}],
      streamSimple(model:Model<Api>,ctx:TranscriptContext){
        const names = ctx.messages.flatMap(m => m.role === "system" ? (m.toolsAdded ?? []).map(t => t.name) : []);
        offered.push(names);
        responses.push(JSON.stringify(ctx.messages.at(-1)));
        const name = queue.shift();
        const tool = {type:"toolCall" as const,id:"t"+offered.length,name:name ?? "",arguments:{}};
        const msg:AssistantMessage = {role:"assistant", api:model.api, provider:model.provider, model:model.id,
          content:name ? [tool] : [{type:"text",text:"done"}], usage:{...cost,totalTokens:0,cost:{...cost,total:0}},
          stopReason:name ? "toolUse":"stop",timestamp:Date.now()};
        const stream = createAssistantMessageEventStream();
        stream.push({type:"start",partial:msg});
        if(name) stream.push({type:"toolcall_end",contentIndex:0,toolCall:tool,partial:msg});
        stream.push({type:"done",reason:name ? "toolUse":"stop",message:msg});
        stream.end();
        return stream;
      }});
    for(const allow of [false,true]) {
      const worker = await createIsolatedWorkerSession({config:defaultConfig(),cwd:dir,agentDir:dir,role:"worker",modelRuntime:runtime,
        model:runtime.getModel("local-test","probe") as never,
        capabilityOverrides:{network:allow,tools:["read","web_probe"],extensions:[ext],mcp:allow?["mcp__local__ping"]:[]}});
      try {
        queue = allow ? ["web_probe","mcp__local__ping"] : [];
        await worker.session.prompt?.("Test local tools");
        const names = offered.at(-1)!;
        assert.equal(names.includes("web_probe"),allow,JSON.stringify(names));
        assert.equal(names.includes("mcp__local__ping"),allow,JSON.stringify({names,diagnostics:worker.diagnostics}));
        assert.ok(!names.includes("mcp__local__other"));
        assert.equal(existsSync(path.join(dir,"allowed")),allow);
        assert.ok(!existsSync(path.join(dir,"forbidden")));
        assert.equal(hits,Number(allow));
        assert.equal(existsSync(path.join(dir,"forbidden")), false, JSON.stringify(worker.diagnostics));
      } finally {await worker.dispose();}
    }
    const {mkdirSync} = await import("node:fs");
    const worktree = path.join(dir,"child");
    for (const root of [dir,worktree]) {
      mkdirSync(path.join(root,".pi"),{recursive:true});
      writeFileSync(path.join(root,".pi","mcp.json"),JSON.stringify({mcpServers:{unrelated:{enabled:root===worktree}}}));
    }
    const restricted = await createIsolatedWorkerSession({config:defaultConfig(),cwd:worktree,agentDir:dir,
      trustedMcpRoot:dir,role:"worker",modelRuntime:runtime,model:runtime.getModel("local-test","probe") as never,
      capabilityOverrides:{mcp:["unrelated"]}});
    try {
      await restricted.session.prompt?.("Check project restrictions");
      assert.ok(!existsSync(path.join(dir,"forbidden")));
      assert.ok(!offered.at(-1)?.some(name=>name.startsWith("mcp__unrelated__")));
    } finally {await restricted.dispose();}
    assert.match(responses.join(""),/loopback-ok/);
    assert.match(responses.join(""),/pong/);
  } finally {
    web.close();
    if(old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    temp.cleanup();
  }
});
