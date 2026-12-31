// The parent pipe is a test barrier only. Both directions of mail use real
// Orchestrator links and the normal local control transport.
import { once } from "node:events";
import path from "node:path";
import { defaultConfig } from "../../src/config.ts";
import { getMessageBus, messageFilePath, type AgentMessage } from "../../src/messaging.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";

const root=process.argv[2];
const cwd=path.join(root,"peer"), agentDir=path.join(root,"agent"), artifactRoot=path.join(root,"runs");
const owner=new Orchestrator({cwd,agentDir,artifactRoot,config:defaultConfig()});
const bus=getMessageBus(messageFilePath(path.join(artifactRoot,"peer")));
const received:AgentMessage[]=[];
const result=await owner.runGoal({cwd,runId:"peer",goal:"offline peer",taskTimeoutMs:12000,runners:{
  planner:async()=>({tasks:[{id:"P",title:"inspect",scope:"inspect",dependencies:[],checks:[],blastRadius:"small",readOnly:true,
    acceptanceCriteria:["checked"],risk:"low",suggestedTier:"fast",predictedFiles:[]}]}),
  worker:async()=>{
    owner.controlRun("peer",{action:"link",peer:"reader",peerCwd:path.join(root,"work")});
    const off=bus.subscribe("worker:P",message=>{received.push(message);});
    try {
      const barrier=once(process,"message");
      process.send!("ready");
      await barrier;
      const request=received[0];
      const respond=(kind:"memo"|"response",from="worker:P")=>bus.sendPeer({from,to:request.from,kind,
        threadId:request.threadId,body:"GAP_REPLY"}).then(()=>true,()=>false);
      const accepted=[await respond("memo"),await respond("response","worker:wrong"),await respond("response"),await respond("response")];
      const finish=once(process,"message");
      process.send!({accepted,thread:request.threadId});
      await finish;
    } finally {off();}
    return {status:"done",summary:"peer"};
  },
  reviewer:async()=>({decision:"pass",summary:"checked",criteria:[{criterion:"checked",passed:true,evidence:"fixture"}],requiredChanges:[]}),
  goalReviewer:async()=>({decision:"complete",summary:"done",remainingWork:[]}),
}});
process.send!({requests:received.length,status:result.state.status});
process.disconnect();
