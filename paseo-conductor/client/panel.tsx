import {useRpc,useSubscription,type PluginWorkspacePanelProps} from '@getpaseo/plugin/client';
import {useMutation} from '@tanstack/react-query';
import {useEffect,useState} from 'react';
import {View,Text,ScrollView,TextInput,Pressable} from 'react-native';
import {control,live,history,type Board} from '../shared/contract';

type Props=PluginWorkspacePanelProps;
const labels:Record<string,string>={complete:'完成',timeout:'超时',budget_exhausted:'预算用尽',unmet:'未达标',escalated:'已升级',paused:'暂停',cancelled:'已取消',waiting_provider:'来源排队',waiting_model:'等待模型',waiting_input:'等待回复',waiting_resource:'资源排队',
  tool:'工具执行',running:'运行中',cooldown:'冷却中',reviewing:'评审中',publishing:'发布中',executing:'执行中',completed:'完成',pending:'待调度',
  rework:'返工',recovering:'恢复中',blocked:'阻塞',failed:'失败',prepared:'待发布',replanning:'重规划'};
const stage=(s:string)=>Object.hasOwn(labels,s)?labels[s]:s;
const seconds=(ms:number)=>Math.max(0,Math.floor(ms/1000))+'s';

function Run({board:b,theme,workspaceId,now}:{board:Board;theme:Props['theme'];workspaceId:string;now:number}) {
  const c=theme.colors;
  const text={color:c.foreground,fontSize:theme.fontSize?.base??14};
  const muted={color:c.foregroundMuted,fontSize:theme.fontSize?.sm??12};
  const [message,setMessage]=useState('');
  const [recipient,setRecipient]=useState('');
  const [confirm,setConfirm]=useState(false);
  const [all,setAll]=useState(false);
  const request=useRpc(control);
  const mutation=useMutation({mutationFn:request,retry:false,onSuccess:(_,input)=>{
    if('message' in input.command){setMessage('');setRecipient('');}setConfirm(false);
  }});
  const inactive=now-b.updated>60000 || b.cancelled || mutation.isPending;
  const questionGone=recipient && !b.lanes.some(l=>l.questions.includes(recipient));
  const send=(command:Parameters<typeof request>[0]['command'])=>mutation.mutate({workspaceId,instance:b.instance,command});
  const button=(title:string,press:()=>void,disabled=false)=><Pressable key={title} accessibilityRole="button" disabled={disabled}
    onPress={press} style={({pressed})=>({borderWidth:1,borderColor:c.foregroundMuted,paddingHorizontal:11,paddingVertical:7,borderRadius:7,opacity:disabled?0.4:pressed?0.65:1})}>
    <Text style={text}>{title}</Text></Pressable>;
  const {done,total,rows}=b.graph;
  const sorted=[...rows].sort((a,b)=>a.depth-b.depth);
  const shown=all?sorted:sorted.filter(r=>!['completed','pending'].includes(r.status)).slice(0,12);
  return <View style={{backgroundColor:c.surface1,padding:14,gap:10,borderRadius:12}}>
    <Text style={{...text,fontWeight:'700'}}>{b.mode.toUpperCase()} · {b.cancelled?'取消中':now-b.updated>60000?'连接过期':b.paused?'暂停中':'运行中'}  {done}/{total}  ·  {seconds(now-Date.parse(b.startedAt))}</Text>
    <Text selectable style={muted}>{b.runId}</Text>
    <View style={{height:5,backgroundColor:c.surface0,borderRadius:4}}><View style={{height:5,borderRadius:4,backgroundColor:c.foreground,width:`${total?100*done/total:0}%`}}/></View>
    {b.lanes.map((l,i)=><View key={i} style={{gap:5}}><Text style={text}>{l.stalled?'⚠ ':''}{l.id} · {stage(l.stage)} · 静默 {seconds(l.idleMs+now-b.updated)}</Text>
      {l.questions.map(id=>button('回复 '+id.slice(0,12),()=>setRecipient(id),inactive))}</View>)}
    <Text style={{...text,fontWeight:'600'}}>任务依赖</Text>
    {shown.map((r,i)=><Text key={i} selectable style={muted}>{r.depth<0?'?':'L'+r.depth}  {r.id} · {stage(r.status)}{r.after.length?'  ← '+r.after.join(' · '):''}</Text>)}
    {b.graph.truncated&&<Text style={muted}>已截断 · 最多 256 项，每项 16 条前置</Text>}
    {rows.length>0 && button(all?'仅看活动项':`展开任务图 (${rows.length})`,()=>setAll(!all))}
    <Text style={{...text,fontWeight:'600'}}>资源与来源 · 本进程</Text>
    {b.capacity.map((s,i)=><Text key={i} style={muted}>{s.name}  {s.active}/{s.limit} · 排队 {s.queued}{s.until>now?' · 退避 '+seconds(s.until-now):''}</Text>)}
    {b.cooling.filter(m=>m.until>now).map(m=><Text key={m.model} style={muted}>{m.model} · 冷却 {seconds(m.until-now)}</Text>)}
    <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
      {button(b.paused?'继续':'暂停',()=>send({action:b.paused?'resume':'pause'}),inactive)}
      {button(confirm?'确认取消此运行':'取消运行',()=>confirm?send({action:'cancel'}):setConfirm(true),inactive)}
      {confirm && button('返回',()=>setConfirm(false))}
    </View>
    {!!recipient&&button('退出回复 '+recipient.slice(0,12),()=>setRecipient(''))}
    <TextInput multiline editable={!inactive} maxLength={2000} placeholder={recipient?'回复求助（问题见原会话）':'追加需求，不会授予新权限'} placeholderTextColor={c.foregroundMuted}
      value={message} onChangeText={setMessage} style={{...text,minHeight:62,backgroundColor:c.surface0,borderRadius:7,padding:10}}/>
    {button(recipient?'发送回复':'发送引导',()=>send(recipient?{action:'reply',messageId:recipient,message}:{action:'steer',message}),inactive || !message.trim() || !!questionGone)}
    {mutation.isError && <Text style={text}>未确认送达。请先核对运行状态，不要重复发送。</Text>}
    {mutation.isSuccess && <Text style={muted}>宿主已接收上次操作</Text>}
  </View>;
}

function History({workspaceId,theme}:Pick<Props,'workspaceId'|'theme'>) {
  const request=useRpc(history);
  const query=useMutation({mutationFn:request,retry:false});
  const c=theme.colors;
  const muted={color:c.foregroundMuted,fontSize:theme.fontSize?.sm??12};
  return <View style={{gap:10}}>
    <Pressable accessibilityRole="button" disabled={query.isPending} onPress={()=>query.mutate({workspaceId})}
      style={{alignSelf:'flex-start',paddingHorizontal:12,paddingVertical:8,borderRadius:7,borderWidth:1,borderColor:c.foregroundMuted}}>
      <Text style={{color:c.foreground}}>{query.isPending?'读取中…':query.data?'刷新最近运行':'查看最近运行'}</Text>
    </Pressable>
    {query.isError&&<Text style={muted}>历史不可用，请检查工作区和插件版本。</Text>}
    {query.data&&<Text style={muted}>{query.data.length?'最近 '+query.data.length+' 次 · 时长及用量按本次执行统计，Token 仅含模型已上报部分。':'暂无历史摘要，旧运行不会自动导入。'}</Text>}
    {query.data?.map((r,i)=><View key={i} style={{backgroundColor:c.surface1,padding:12,borderRadius:9,gap:4}}>
      <Text selectable style={{color:c.foreground}}>{r.mode.toUpperCase()} · {stage(r.status)} · {r.done}/{r.total}　{r.runId}</Text>
      <Text style={muted}>{new Date(r.ended).toLocaleString()} · {seconds(r.durationMs)} · {r.turns} 回合 · {r.tokens?r.tokens.toLocaleString()+' Token':'未上报 Token'}</Text>
    </View>)}
  </View>;
}

function Workspace({workspaceId,theme,layout}:Props) {
  const [boards,setBoards]=useState<Board[]|null>(null);
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
  const subscription=useSubscription(live,{workspaceId},event=>{setBoards(event.boards);setNow(Date.now());});
  const c=theme.colors;
  return <ScrollView style={{flex:1,backgroundColor:c.surface0}} contentContainerStyle={{padding:layout.compact?12:24,gap:14}} keyboardShouldPersistTaps="handled">
    <Text style={{color:c.foreground,fontSize:theme.fontSize?.xl??20,fontWeight:'700'}}>Conductor · 运行看板</Text>
    {subscription.status==='error'?<Text style={{color:c.foreground}}>无法订阅，请检查工作区和 Pi 用户目录。</Text>:boards?.length?
      boards.map(board=><Run key={board.instance} board={board} workspaceId={workspaceId} theme={theme} now={now}/>):
      <Text style={{color:c.foregroundMuted}}>{boards?'此工作区暂无在线运行。请在相同目录使用 0.8.0 以上版本启动 Goal 或 Team。':'正在连接工作区…'}</Text>}
    <History workspaceId={workspaceId} theme={theme}/>
  </ScrollView>;
}
export function Panel(props:Props){return <Workspace key={props.workspaceId} {...props}/>;}
