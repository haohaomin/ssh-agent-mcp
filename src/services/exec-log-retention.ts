import fs from 'node:fs';
import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {stateDirectory} from './durable-sessions.js';

// A concurrent single-command cleanup must also leave unfinished batches intact.
const batchLogs = new AsyncLocalStorage<{files:Set<string>; closed:boolean}>();
const inFlight = new Set<string>();

function prune(protectPath?: string) {
  // Local retention errors must never make a remote command look replayable.
  try { cleanupExecLogs({dryRun:false,protectPath}); } catch { /* manual cleanup reports errors */ }
}

export function execLogWritten(file: string) {
  const batch = batchLogs.getStore();
  if (!batch || batch.closed) return prune(file);
  batch.files.add(file);
  inFlight.add(file);
}

/** Defer the directory walk until all command results are available. */
export async function withExecLogBatch<T>(work: () => Promise<T>): Promise<T> {
  const batch = {files:new Set<string>(), closed:false};
  try {
    return await batchLogs.run(batch, work);
  } finally {
    batch.closed = true;
    if (batch.files.size) prune();
    for (const file of batch.files) inFlight.delete(file);
    batch.files.clear();
  }
}

/** Only our UUID-named regular logs are eligible. Never follow directory/file symlinks. */
export function cleanupExecLogs(options:{maxAgeDays?:number;maxTotalBytes?:number;dryRun?:boolean;protectPath?:string}={}) {
  const directory=path.join(stateDirectory(),'exec-output'),dryRun=options.dryRun??true;
  const maxAgeDays=options.maxAgeDays??7,maxTotalBytes=options.maxTotalBytes??512*1024*1024;
  if(!Number.isFinite(maxAgeDays)||maxAgeDays<0||!Number.isSafeInteger(maxTotalBytes)||maxTotalBytes<0)throw new Error('Invalid log retention limits');
  const result={dryRun,candidates:[] as string[],deleted:[] as string[],errors:[] as string[],retainedBytes:0,reclaimableBytes:0,freedBytes:0};
  if(!fs.existsSync(directory))return result;
  if(!fs.lstatSync(directory).isDirectory())throw new Error('exec-output must be a real directory');
  const files=fs.readdirSync(directory).filter(n=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.log$/.test(n)).flatMap(name=>{
    const file=path.join(directory,name);try{const st=fs.lstatSync(file);return st.isFile()?[{file,st}]:[];}catch{return [];}
  }).sort((a,b)=>b.st.mtimeMs-a.st.mtimeMs);
  const protectedFile = (file:string) => file===options.protectPath || inFlight.has(file);
  let bytes=files.reduce((n,{file,st}) => n + (protectedFile(file) ? st.size : 0), 0);
  for(const {file,st} of files){
    if(protectedFile(file))continue;
    if(maxAgeDays>0 && Date.now()-st.mtimeMs<=maxAgeDays*86400000 && bytes+st.size<=maxTotalBytes){bytes+=st.size;continue;}
    result.candidates.push(file);
    result.reclaimableBytes+=st.size;
    if(!dryRun)try{const current=fs.lstatSync(file);if(current.isFile()&&current.dev===st.dev&&current.ino===st.ino&&current.mtimeMs===st.mtimeMs&&current.size===st.size){fs.unlinkSync(file);result.deleted.push(file);result.freedBytes+=st.size;}else{result.errors.push(file);bytes+=current.size;}}catch{result.errors.push(file);bytes+=st.size;}
  }
  result.retainedBytes=bytes;return result;
}
