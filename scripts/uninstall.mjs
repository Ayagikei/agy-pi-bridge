import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSharedStateDir } from '../lib/bridge.mjs';

export const plugin='agy-pi-bridge';
export const source=fileURLToPath(new URL('../',import.meta.url)).replace(/[\\/]$/,'');
export function options(flag) {
  const args=process.argv.slice(2); let target=join(homedir(),'.gemini','config','plugins',plugin), enabled=false;
  while(args.length) {
    const arg=args.shift();
    if(arg===flag) enabled=true;
    else if(arg==='--target' && args[0] && !args[0].startsWith('--')) target=resolve(args.shift());
    else throw new Error(`Invalid option: ${arg}`);
  }
  return {target,enabled};
}
export function checkTarget(target,{allowEmpty=false}={}) {
  // Resolve existing ancestors, but never follow the final symlink (dev install).
  function physical(p) {return existsSync(p)?realpathSync(p):join(physical(dirname(p)),basename(p));}
  const dest=join(physical(dirname(target)),basename(target));
  if(dest===source || source.startsWith(dest+sep) || dest.startsWith(source+sep) || dirname(dest)===dest) throw new Error(`Refusing source or overlapping target: ${target}`);
  const stat=lstatSync(target,{throwIfNoEntry:false});
  if(!stat) return;
  let marker=false;
  try {marker=JSON.parse(readFileSync(join(target,'plugin.json'),'utf8')).name===plugin;} catch {}
  if(!marker && basename(target)!==plugin && !(allowEmpty && stat.isDirectory() && !readdirSync(target).length)) throw new Error(`Not an installed ${plugin} directory: ${target}`);
}
if(process.argv[1] && import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href) {
  const {target,enabled}=options('--purge-state'); checkTarget(target);
  rmSync(target,{recursive:true,force:true});
  if(enabled) {
    const dir=getSharedStateDir();
    // A custom state directory may be shared: delete only plugin-owned entries there.
    if(basename(dir)===plugin && basename(dirname(dir))==='plugin_state') rmSync(dir,{recursive:true,force:true});
    else if(existsSync(dir)) for(const name of readdirSync(dir)) {
      if(['bridge.json','profiles.json','runs'].includes(name) || /^device-[a-f0-9]{64}$/.test(name)) rmSync(join(dir,name),{force:true,recursive:true});
    }
  }
  console.log(`Removed ${plugin} from ${target}`);
}