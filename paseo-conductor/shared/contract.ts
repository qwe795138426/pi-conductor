import {defineRpc,defineSubscription} from '@getpaseo/plugin';
import {z} from 'zod';

const id=z.string().max(128);
const count=z.number().nonnegative();
const target=z.object({workspaceId:z.string().min(1).max(256)}).strict();
const board=z.object({
  instance:z.string().uuid(),runId:z.string().max(256),mode:z.enum(['team','goal']),startedAt:id,
  updated:count,paused:z.boolean(),cancelled:z.boolean(),
  graph:z.object({total:count,done:count,truncated:z.boolean(),
    rows:z.array(z.object({id,status:id,depth:z.number().int(),after:z.array(id).max(16)})).max(256)}),
  lanes:z.array(z.object({id,stage:id,idleMs:count,stalled:z.boolean(),questions:z.array(id).max(8)})).max(64),
  capacity:z.array(z.object({name:id,active:count,queued:count,limit:count,until:count})).max(40),
  cooling:z.array(z.object({model:z.string().max(160),until:count})).max(32),
});
export type Board=z.infer<typeof board>;
export const live=defineSubscription({name:'conductor.live',input:target,event:z.object({boards:z.array(board).max(16)})});
const digest=z.object({runId:z.string().max(256),mode:z.enum(['team','goal']),status:id,ended:count,durationMs:count,
  done:count,total:count,turns:count,tokens:count}).strict();
export const history=defineRpc({name:'conductor.history',input:target,output:z.array(digest).max(24)});
const message=z.string().trim().min(1).max(2000);
const command=z.union([z.object({action:z.enum(['pause','resume','cancel'])}).strict(),
  z.object({action:z.literal('steer'),message}).strict(),
  z.object({action:z.literal('reply'),messageId:z.string().regex(/^msg-[a-f0-9-]{36}$/),message}).strict()]);
export const control=defineRpc({name:'conductor.control',input:target.extend({instance:z.string().uuid(),command}),
  output:z.object({paused:z.boolean(),cancelled:z.boolean()})});
