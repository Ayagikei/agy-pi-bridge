import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { options, checkTarget, source, plugin } from './uninstall.mjs';

const {target,enabled:link}=options('--link');
checkTarget(target,{allowEmpty:true});
mkdirSync(dirname(target),{recursive:true});
const stage=mkdtempSync(join(dirname(target),'.agy-install-'));
const next=join(stage,'next'), previous=join(stage,'previous');
try {
  if(link) {
    if(process.platform==='win32') throw new Error('On Windows, install without --link (e.g. .\\install.ps1) so mcp_config.json can use the native Node.js executable instead of /bin/sh.');
    symlinkSync(source,next,'dir');
  } else {
    mkdirSync(next);
    for(const file of ['plugin.json','mcp_config.json','LICENSE','assets','bin','lib','rules','sidecars','skills','README.md','README.zh-CN.md']) {
      if(file.startsWith('README') && !existsSync(join(source,file))) continue;
      cpSync(join(source,file),join(next,file),{recursive:true,filter:p=>!p.endsWith('AGENTS.local.md')});
    }
    if(process.platform==='win32') {
      writeFileSync(join(next,'mcp_config.json'),JSON.stringify({mcpServers:{bridge:{command:process.execPath,args:['${PLUGIN_ROOT}/bin/mcp-server.mjs']}}},null,2)+'\n');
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