import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, existsSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beginIntermediates, trackIntermediate } from '../src/intermediates.ts';
import { makeTempDir } from './helpers/fakes.ts';

for (const collision of [false, true]) test(`compact only unchanged internal files, archive collision=${collision}`, () => {
  const temp = makeTempDir();
  const run = beginIntermediates(temp.dir);
  try {
    const folder = join(temp.dir,'tasks','T1');
    mkdirSync(folder,{recursive:true});
    const output = join(folder,'worker-attempt-1.json');
    const modified = join(folder,'review-1.json');
    const link = join(folder,'review-2.json');
    const user = join(folder,'notes.json');
    const archive = join(temp.dir,'intermediates.json.gz');
    const text = JSON.stringify({summary:'验收报告'}) + '\n';
    writeFileSync(output,text);
    writeFileSync(user,text);
    symlinkSync(user,link);
    for (const file of [output,modified,link]) trackIntermediate(temp.dir,file,text);
    writeFileSync(modified,'changed');
    if (collision) writeFileSync(archive,'existing');
    run.compact();
    if (collision) assert.equal(readFileSync(archive,'utf8'),'existing');
    else assert.deepEqual(JSON.parse(gunzipSync(readFileSync(archive)).toString()),{'tasks/T1/worker-attempt-1.json':text});
    assert.equal(existsSync(output),collision);
    assert.equal(readFileSync(modified,'utf8'),'changed');
    assert.equal(readFileSync(user,'utf8'),text);
    assert.equal(readFileSync(link,'utf8'),text);
  } finally {run.close();temp.cleanup();}
});
