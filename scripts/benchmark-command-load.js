// Run against one temporary loopback server and its private state directory.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {localSshd} from '../test/helpers/local-sshd.js';
import {SSHConnectionManager} from '../build/services/ssh-connection-manager.js';
import {ActivityMonitor} from '../build/services/activity-monitor.js';
import {registerAllTools} from '../build/tools/index.js';
import {shellQuote} from '../build/utils/shell.js';

const manager = SSHConnectionManager.getInstance();
const cleanup = [], samples = {};
let monitor;
const originalReaddir = fs.readdirSync;
async function measure(key, run) {
  const start = performance.now();
  const result = await run();
  (samples[key] ??= []).push(Number((performance.now() - start).toFixed(2)));
  return result;
}
try {
  const {root,config} = await localSshd({after: fn => cleanup.push(fn)});
  process.env.SSH_AGENT_STATE_DIR = path.join(root,'state');
  config.commandTemplate = 'export HOME=' + shellQuote(root) + '; <command>';
  manager.scheduleStatusCollection = () => {};
  manager.setConfig({fixture:config}, 'fixture');
  manager.activity = monitor = new ActivityMonitor(manager);
  // Drive the same poll loop manually for reproducible request counts.
  clearInterval(monitor.timer);
  const tools = new Map();
  registerAllTools({registerTool(name,meta,run) {
    const schema = z.object(meta.inputSchema || {});
    tools.set(name, args => run(schema.parse(args)));
  }});
  const batch = tools.get('ssh_exec_batch');
  await manager.connect('fixture');
  const dir = path.join(process.env.SSH_AGENT_STATE_DIR,'exec-output');
  fs.mkdirSync(dir,{recursive:true});
  for (let i=0; i<1000; i++) fs.writeFileSync(path.join(dir, randomUUID()+'.log'),'history');
  let scans=0, requests=0;
  fs.readdirSync = (file,...args) => { if (file===dir) scans++; return originalReaddir(file,...args); };
  const run = manager.runJobScript.bind(manager);
  manager.runJobScript = (...args) => { requests++; return run(...args); };
  const commands = Array.from({length:8}, (_,i) => ({command:`printf 'item-${i}-%04096d' 0`,maxBytes:64}));
  for(let round=0;round<6;round++) {
    scans=0;
    const result = await measure('shortBatchMs', () => batch({commands,concurrency:4}));
    assert.equal(result.structuredContent.succeeded,8);
    (samples.retentionScans ??= []).push(scans);
    for(const [i,item] of result.structuredContent.results.entries()) {
      assert.equal(fs.readFileSync(item.fullOutputPath,'utf8'),'item-'+i+'-'+'0'.repeat(4096));
      fs.unlinkSync(item.fullOutputPath);
    }
    if (result.structuredContent.results[0].outputSuppressed !== undefined) {
      scans=0;
      const quiet = await measure('onErrorMs', () => batch({commands,concurrency:4,outputMode:'onError'}));
      assert.equal(quiet.structuredContent.succeeded,8);
      assert.ok(quiet.structuredContent.results.every(r=>r.outputSuppressed && !r.fullOutputPath));
      assert.equal(scans,0);
    }
  }
  const jobs = [];
  try {
    for (let i=0; i<8; i++) {
      const start = await tools.get('ssh_job_start')({command:`printf ready-${i}; n=0; while [ ! -f "$HOME/done" ] && [ "$n" -lt 150 ]; do sleep 0.2; n=$((n+1)); done; printf finished${i}`});
      assert.ok(start.structuredContent.jobId);
      jobs.push(start.structuredContent.jobId);
    }
    await monitor.poll();
    await monitor.poll();
    for(let round=0;round<6;round++) {
      requests=0;
      await measure('idlePollMs', () => monitor.poll());
      (samples.jobQueries ??= []).push(requests);
      const records = monitor.log.list().filter(r=>jobs.includes(r.jobId));
      assert.equal(records.length,8);
      records.forEach((r,i)=>{assert.equal(r.status,'running'); assert.ok(r.output.endsWith('ready-'+i));});
    }
  } finally {
    fs.writeFileSync(path.join(root,'done'),'');
    for (const id of jobs) {
      const result=await manager.jobStatusDetailed(id,{waitMs:3000},'fixture');
      if(result.state==='running') await manager.jobKill(id,'fixture');
    }
  }
  await monitor.poll();
  const finished = monitor.log.list().filter(r=>jobs.includes(r.jobId));
  assert.equal(finished.length,8);
  finished.forEach((r,i)=>{assert.equal(r.status,'succeeded');assert.ok(r.output.endsWith('finished'+i));});
  const median = Object.fromEntries(Object.entries(samples).map(([key,values])=>[key,values.slice(1).sort((a,b)=>a-b)[2]]));
  console.log(JSON.stringify({backend:'ssh2',commands:8,existingLogs:1000,idleJobs:8,median,samples}));
} finally {
  fs.readdirSync = originalReaddir;
  monitor?.close(); manager.activity = undefined;
  manager.disconnect();
  for(const fn of cleanup.reverse())await fn();
}
