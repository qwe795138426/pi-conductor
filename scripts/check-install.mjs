import { verifyRpc } from './check-rpc.mjs';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cwd = mkdtempSync(path.join(tmpdir(), 'pi-conductor-install-'));
try {
  execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd]);
  const archives = readdirSync(cwd).filter(file => file.endsWith('.tgz'));
  assert.equal(archives.length, 1);
  const pack = { name: JSON.parse(readFileSync('package.json','utf8')).name, filename: archives[0] };
  writeFileSync(path.join(cwd, 'package.json'), '{"private":true}');
  execFileSync('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', path.join(cwd,pack.filename)], {cwd,stdio:'inherit'});
  const models = execFileSync('pi', ['--offline', '--agent-dir', path.join(cwd, 'agent'), '--no-session', '-e', path.join(cwd,'node_modules',pack.name), '--list-models'], {cwd, encoding:'utf8', timeout:30000, stdio:['ignore','pipe','inherit']});
  const registered = [...models.matchAll(/^conductor\s+(\S+)/gm)].map(match => match[1]).sort();
  assert.deepEqual(registered, ['arbiter','auto','goal-reviewer','merger','planner','refactor','reviewer','worker']);
  console.log('Clean Pi install verified', pack.filename, registered.length, 'virtual models');
  await verifyRpc(cwd,path.join(cwd,'node_modules',pack.name));
  await verifyRpc(cwd,path.join(cwd,'node_modules',pack.name),true);
} finally {
  rmSync(cwd, {recursive:true,force:true});
}
