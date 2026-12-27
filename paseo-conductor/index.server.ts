import type {PluginServerContext} from '@getpaseo/plugin/server';
import {homedir} from 'node:os';
import path from 'node:path';
import {live,control,history} from './shared/contract';
import {observeBoards,controlBoard,readHistory} from './server/core/live';

export default function contribute(server:PluginServerContext) {
  const root=process.env.PI_CODING_AGENT_DIR || path.join(homedir(),'.pi','agent');
  server.handle(live,async({workspaceId},{paseo,push})=>{
    const workspace=await paseo.workspaces.ref(workspaceId).refresh();
    if(workspace?.id!==workspaceId || !workspace.workspaceDirectory) throw new Error('Workspace unavailable');
    return observeBoards(root,workspace.workspaceDirectory,async boards=>{await push({boards});});
  });
  server.handle(history,async({workspaceId},{paseo})=>{
    const workspace=await paseo.workspaces.ref(workspaceId).refresh();
    if(workspace?.id!==workspaceId || !workspace.workspaceDirectory) throw new Error('Workspace unavailable');
    try {return readHistory(root,workspace.workspaceDirectory);}
    catch {throw new Error('Run history unavailable');}
  });
  server.handle(control,async({workspaceId,instance,command},{paseo})=>{
    const workspace=await paseo.workspaces.ref(workspaceId).refresh();
    if(workspace?.id!==workspaceId || !workspace.workspaceDirectory) throw new Error('Workspace unavailable');
    try {
      const {paused,cancelled}=await controlBoard(root,workspace.workspaceDirectory,instance,command);
      return {paused,cancelled};
    } catch {throw new Error('Live control not confirmed. Check current state before retrying.');}
  });
  return ()=>{}; // Paseo owns handlers; each subscription returns its watcher cleanup.
}
