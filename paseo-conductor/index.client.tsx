import type {PluginClientContext} from '@getpaseo/plugin/client';
import {Panel} from './client/panel';

export default function contribute(client:PluginClientContext) {
  const panel=client.addWorkspacePanel({id:'conductor',title:'Conductor',icon:'Workflow',Component:Panel});
  const command=client.addCommandCenterItem({id:'open-conductor',title:'Conductor · 运行看板',icon:'Workflow',context:'workspace',
    onSelect({workspaceLayout}){workspaceLayout.open({panelId:'conductor'});}});
  return ()=>{command();panel();};
}
