import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {assertCheckpointPath} from '../checkout-lock.ts';

/** Replace only the directory entry, never truncate a pre-existing target.
 * On Linux use the opened parent for both sides of the rename. */
export function atomicWrite(file:string,content:string) {
  const dir=path.dirname(file);
  assertCheckpointPath(dir,file);
  mkdirSync(dir,{recursive:true});
  const before=lstatSync(dir);
  if(!before.isDirectory()) throw Error('Invalid artifact directory');
  const fd=process.platform==='linux'?openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW):undefined;
  try {
    const base=fd===undefined?dir:'/proc/self/fd/'+fd;
    const target=path.join(base,path.basename(file));
    const tmp=`${target}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const check=()=>{
      assertCheckpointPath(dir,file);
      const location=lstatSync(dir);
      const pinned=fd===undefined?location:fstatSync(fd);
      if(location.dev!==before.dev || location.ino!==before.ino || pinned.dev!==before.dev || pinned.ino!==before.ino)
        throw Error('Artifact directory identity changed');
      const st=lstatSync(target,{throwIfNoEntry:false});
      if(st?.isDirectory()) throw Object.assign(Error('EISDIR: artifact target is a directory'),{code:'EISDIR'});
      if(st && (!st.isFile() || st.nlink!==1)) throw Error('Unsafe artifact target');
    };
    check();
    const out=openSync(tmp,'wx',0o600);
    try {
      try {writeFileSync(out,content,'utf8');} finally {closeSync(out);}
      check();
      renameSync(tmp,target);
    } catch(error) {
      try {unlinkSync(tmp);} catch { /* preserve original failure */ }
      throw error;
    }
  } finally {if(fd!==undefined) closeSync(fd);}
}
