import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {makeTempDir} from './helpers/fakes.ts';
import {configVersion,configDiff,explainConfig,listNamedPools,loadConfig,prepareProfileSwitch,prepareProfileRollback} from '../src/config.ts';

test('versions, redacted paths, provenance and one-step binding rollback',t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const opts={agentDir:tmp.dir,cwd:tmp.dir};
  mkdirSync(path.join(tmp.dir,'pi-conductor.d'));
  const save=(file:string,v:unknown)=>writeFileSync(path.join(tmp.dir,file+'.json'),JSON.stringify(v));
  save('pi-conductor.pools',{dev:['private-provider/*']});
  save('pi-conductor.d/dev',{routing:{pool:'dev',modelThinking:{'private-provider/model':'medium'}},budgets:{maxWaves:29}});
  const original=loadConfig(opts),change=prepareProfileSwitch(opts,'dev');
  assert.deepEqual(listNamedPools(tmp.dir),['dev']);
  const applied=change.commit();
  assert.equal(configVersion(applied),configVersion(loadConfig(opts)));
  assert.notEqual(configVersion(original),configVersion(applied));
  const diff=configDiff(original,applied);
  assert.ok(diff.includes('config.budgets.maxWaves'));
  assert.doesNotMatch(JSON.stringify(diff),/private-provider|medium/);
  assert.equal(explainConfig(applied,'budgets.maxWaves').sources[0].layer,'profile');
  const token=change.getRollbackToken();
  assert.equal(configVersion(prepareProfileRollback(opts,token).commit()),configVersion(original));
  assert.throws(()=>prepareProfileRollback(opts,token),/changed/);
});
