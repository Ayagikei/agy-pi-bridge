import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { options, checkTarget, source, plugin } from './uninstall.mjs';

const {target,enabled:link}=options('--link');
checkTarget(target,{allowEmpty:true});
mkdirSync(dirname(target),{recursive:true});
const stage=mkdtempSync(join(dirname(target),'.agy-install-'));
const next=join(stage,'next'), previous=join(stage,'previous');
try {
  if(link) symlinkSync(source,next,process.platform==='win32'?'junction':'dir');
  else {
    mkdirSync(next);
    for(const file of ['plugin.json','mcp_config.json','LICENSE','assets','bin','lib','rules','sidecars','skills','README.md','README.zh-CN.md']) {
      if(file.startsWith('README') && !existsSync(join(source,file))) continue;
      cpSync(join(source,file),join(next,file),{recursive:true,filter:p=>!p.endsWith('AGENTS.local.md')});
    }
  }
  if(lstatSync(target,{throwIfNoEntry:false})) renameSync(target,previous);
  try {renameSync(next,target);} catch(e) {if(lstatSync(previous,{throwIfNoEntry:false})) renameSync(previous,target); throw e;}
  rmSync(previous,{recursive:true,force:true});
} finally {
  // Leave the previous install recoverable if even rollback failed.
  if(!lstatSync(previous,{throwIfNoEntry:false})) rmSync(stage,{recursive:true,force:true});
}
console.log(`${link?'Linked':'Installed'} ${target}\n[${plugin}](customization://${plugin})`);