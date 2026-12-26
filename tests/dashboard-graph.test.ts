import assert from 'node:assert/strict';
import {test} from 'node:test';
import {dashboardGraph} from '../src/core/dashboard-graph.ts';

test('dashboard only exposes graph topology and counts published tasks',()=>{
  const task=(id:string,...dependencies:string[])=>({id,dependencies,status:'completed',summary:'PRIVATE'});
  const g=dashboardGraph([task('end','first','second'),task('first'),{...task('second','first'),published:false},
    task('cycle','cycle'),{...task('missing','unknown'),status:'PRIVATE'}]);
  assert.equal(g.done,3);assert.deepEqual(g.rows.map(r=>r.depth),[2,0,1,-1,-1]);
  assert.equal(g.rows[2].status,'prepared');assert(!JSON.stringify(g).includes('PRIVATE'));
  const big=dashboardGraph(Array.from({length:300},(_,i)=>task(String(i),...Array.from({length:i},(_,j)=>String(j)))));
  assert(big.truncated);assert.equal(big.rows.length,256);assert.equal(big.rows[255].after.length,16);assert.equal(big.rows[255].depth,255);
});
