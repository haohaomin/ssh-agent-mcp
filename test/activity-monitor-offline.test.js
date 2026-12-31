import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActivityMonitor} from '../build/services/activity-monitor.js';

test('restored job tracking waits for an explicit connection before polling remote status', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'activity-offline-'));
  const previous=process.env.SSH_AGENT_STATE_DIR; process.env.SSH_AGENT_STATE_DIR=root;
  let connected=false, polls=0;
  const manager={getAllServerInfos:()=>[{name:'fixture',host:'fixture',port:22,username:'test',connected}],getConfig:()=>({}),getDefaultConnectionName:()=> 'fixture',isManuallyDisconnected:()=>false,
    jobStatusDetailed:async()=>{polls++;return {state:'exited',exitCode:0,totalBytes:9,output:'completed'};}};
  let monitor=new ActivityMonitor(manager);
  try {
    const id=monitor.log.start('ssh_job_start','mcp',{},'fixture');
    monitor.log.update(id,{jobId:'job-offline',status:'running'});monitor.close();
    monitor=new ActivityMonitor(manager);
    await monitor.poll();assert.equal(polls,0);assert.equal(monitor.log.get(id).status,'running');
    connected=true;await monitor.poll();assert.equal(polls,1);assert.equal(monitor.log.get(id).status,'succeeded');
  } finally {monitor.close();if(previous===undefined)delete process.env.SSH_AGENT_STATE_DIR;else process.env.SSH_AGENT_STATE_DIR=previous;fs.rmSync(root,{recursive:true,force:true});}
});

test('same-name terminal replacement keeps new output out of the previous activity record', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'activity-replacement-'));
  const previous=process.env.SSH_AGENT_STATE_DIR; process.env.SSH_AGENT_STATE_DIR=root;
  const manager={getAllServerInfos:()=>[{name:'fixture',host:'fixture',port:22,username:'test'}],getConfig:()=>({})};
  const monitor=new ActivityMonitor(manager);
  let identity='instance-1', output='old output', reads=0, replaceDuringRead=false;
  monitor.sessions={
    instanceIdentity:()=>identity, connectionName:()=> 'fixture',
    read:async()=>{reads++;if(replaceDuringRead){identity='instance-3';output='third output';}return {closed:false};},
    transcript:()=>({totalBytes:output.length,output}),
  };
  try {
    monitor.observe('', 'ssh_session_start', {sessionName:'terminal'}, {});
    await monitor.poll();
    const first=monitor.log.list()[0];assert.equal(first.output,'old output');
    identity='instance-2';output='new output';
    monitor.observe('', 'ssh_session_start', {sessionName:'terminal'}, {});
    monitor.observe('', 'ssh_session_write', {sessionName:'terminal'}, {});
    assert.equal(monitor.log.list().length,2);
    await monitor.poll();
    assert.equal(monitor.log.get(first.id).status,'interrupted');
    assert.equal(monitor.log.get(first.id).output,'old output');
    const second=monitor.log.list()[1];assert.equal(second.output,'new output');
    replaceDuringRead=true;await monitor.poll();
    assert.equal(monitor.log.get(second.id).status,'interrupted');
    assert.equal(monitor.log.get(second.id).output,'new output');
    const legacy=monitor.log.start('session_output','monitor',{sessionName:'terminal'},'fixture');
    const before=reads;await monitor.poll();
    assert.equal(reads,before);assert.equal(monitor.log.get(legacy).status,'interrupted');
  } finally {monitor.close();if(previous===undefined)delete process.env.SSH_AGENT_STATE_DIR;else process.env.SSH_AGENT_STATE_DIR=previous;fs.rmSync(root,{recursive:true,force:true});}
});

test('idle job polls retain prior output, use structured states and stop on missing jobs', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'activity-idle-'));
  const previous=process.env.SSH_AGENT_STATE_DIR; process.env.SSH_AGENT_STATE_DIR=root;
  const known=[];
  const replies=[
    {state:'running',totalBytes:16,output:'[state] exited\n[exit code] 0'},
    {state:'running',totalBytes:16,output:''},
    {state:'not_found',totalBytes:null,output:'job not found'},
  ];
  const monitor=new ActivityMonitor({
    getAllServerInfos:()=>[{name:'fixture',host:'fixture',port:22,username:'test',connected:true}],
    getConfig:()=>({}),isManuallyDisconnected:()=>false,
    jobStatusDetailed:async(_jobId,opts)=>{known.push(opts.previousTotalBytes);return replies.shift();},
  });
  t.after(()=>{
    monitor.close();
    if(previous===undefined)delete process.env.SSH_AGENT_STATE_DIR;else process.env.SSH_AGENT_STATE_DIR=previous;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const id=monitor.log.start('ssh_job_start','mcp',{},'fixture');
  monitor.log.update(id,{jobId:'job-abcdefgh-0000',status:'running'});
  await monitor.poll(); assert.equal(monitor.log.get(id).status,'running');
  await monitor.poll(); assert.match(monitor.log.get(id).output,/exit code/);
  await monitor.poll(); assert.equal(monitor.log.get(id).status,'interrupted');
  await monitor.poll(); assert.deepEqual(known,[undefined,16,16]);
});

test('idle probes group by host, retain quiet output and fall back on failed probes', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'activity-probes-'));
  const previous=process.env.SSH_AGENT_STATE_DIR; process.env.SSH_AGENT_STATE_DIR=root;
  const probes=[], reads=[], disconnected=new Set();
  let end=false;
  const monitor=new ActivityMonitor({
    getAllServerInfos:()=>['a','b','c'].map(name=>({name,host:name,port:22,username:'test',connected:true})),
    getConfig:()=>({}),isManuallyDisconnected:key=>disconnected.has(key),
    unchangedJobs:async (items,name)=>{
      probes.push([name,items.length]);
      if(name==='b') throw new Error('status probe unavailable');
      return new Set(items.map((_,i)=>i).slice(1));
    },
    jobStatusDetailed:async(jobId,_options,name)=>{
      reads.push([name,jobId]);
      if(end&&name==='a')return {state:'exited',exitCode:8,totalBytes:5,output:'error'};
      return {state:'running',totalBytes:5,output:'ready'};
    },
  });
  clearInterval(monitor.timer);
  t.after(()=>{
    monitor.close();
    if(previous===undefined)delete process.env.SSH_AGENT_STATE_DIR;else process.env.SSH_AGENT_STATE_DIR=previous;
    fs.rmSync(root,{recursive:true,force:true});
  });
  for (const name of ['a','b','c']) {
    for(let i=0;i<(name==='a'?18:2);i++) {
      const id=monitor.log.start('ssh_job_start','mcp',{},name);
      monitor.log.update(id,{jobId:'job-abcdefgh-'+String(i).padStart(4,'0'),status:'running'});
    }
  }
  await monitor.poll();await monitor.poll();
  assert.equal(probes.length,0);
  reads.length=0;end=true;disconnected.add('c');
  await monitor.poll();
  assert.deepEqual(probes,[['a',16],['a',2],['b',2]]);
  assert.deepEqual(reads.filter(([name])=>name==='a').map(([,id])=>id),['job-abcdefgh-0000','job-abcdefgh-0016']);
  assert.equal(reads.filter(([name])=>name==='b').length,2);
  assert.equal(reads.filter(([name])=>name==='c').length,0);
  assert.equal(monitor.log.list().filter(r=>r.status==='failed').length,2);
  assert.ok(monitor.log.list().filter(r=>r.status==='running').every(r=>r.output==='ready'));
});
