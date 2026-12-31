import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {ActivityLog} from '../build/services/activity-log.js';
import {SSHConnectionManager} from '../build/services/ssh-connection-manager.js';
import {registerAllTools} from '../build/tools/index.js';
import {newExecutionResult} from '../build/utils/execution-result.js';
import {installRedactionValues} from '../build/utils/output-redaction.js';

const config = {host:'127.0.0.1', port:1, username:'fixture'};
function fixture(t, configs = {dev:config}) {
  const manager = SSHConnectionManager.getInstance();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'commands-test-'));
  const previous = process.env.SSH_AGENT_STATE_DIR;
  process.env.SSH_AGENT_STATE_DIR = dir;
  manager.setConfig(configs);
  const log = new ActivityLog(path.join(dir,'activity.json'));
  manager.activity = {log, observe() {}};
  t.after(() => {
    log.close();
    manager.activity = undefined;
    manager.disconnect();
    manager.setConfig({});
    if (previous === undefined) delete process.env.SSH_AGENT_STATE_DIR;
    else process.env.SSH_AGENT_STATE_DIR = previous;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const tools = new Map();
  registerAllTools({registerTool(name, meta, run) {
    tools.set(name, args => run(z.object(meta.inputSchema || {}).parse(args)));
  }});
  return {manager,log,batch:tools.get('ssh_exec_batch'),many:tools.get('ssh_exec_many'),exec:tools.get('ssh_exec'),status:tools.get('ssh_job_status')};
}

test('batch limits concurrency and total bytes, preserves order and records each outcome once', async t => {
  const {manager, log, batch} = fixture(t,{dev:{...config,maxConcurrentChannels:2}});
  const calls = [];
  let active = 0, peak = 0;
  t.mock.method(manager, 'executeCommandDetailed', async (command, cwd, name, opts) => {
    calls.push([command, name, opts.timeout, opts.maxBytes]);
    peak = Math.max(peak, ++active);
    await delay(command === 'first' ? 30 : 5);
    active--;
    return {...newExecutionResult(),connectionName:name,started:true,completed:true,exitCode:0,output:command};
  });
  const result = await batch({concurrency:8,maxTotalBytes:40,commands:[
    {command:'first',timeoutMs:1100},{command:'second',maxBytes:4},{command:'third',timeoutMs:700},{command:'wrong',script:'wrong'},
  ]});
  assert.equal(peak,2);
  assert.deepEqual(calls,[['first','dev',1100,10],['second','dev',undefined,4],['third','dev',700,10]]);
  const {succeeded,failed,results,elapsedMs} = result.structuredContent;
  assert.equal(succeeded,3); assert.equal(failed,1); assert.ok(result.isError);
  assert.deepEqual(results.slice(0,3).map(item=>item.output),['first','second','third']);
  assert.equal(results[3].error.code,'COMMAND_VALIDATION_FAILED'); assert.equal(results[3].started,false);
  assert.ok(elapsedMs > 0);
  const records = log.list();
  assert.equal(records.length,5);
  assert.equal(records[0].status,'failed');
  assert.deepEqual(records.slice(1).map(r=>r.status),['succeeded','succeeded','succeeded','failed']);
});

test('batch rejects ambiguous connections, shared shells, disallowed commands and invalid input', async t => {
  const {manager,batch,status} = fixture(t, {
    shared:{...config,transportMode:'shell'},
    restricted:{...config,executionPolicy:{mode:'actions-only',actions:{}}},
    filtered:{...config,commandWhitelist:['^allowed$']},
  });
  const connect = t.mock.method(manager, 'ensureConnected', async () => { throw new Error('unexpected connection'); });
  const commands = [{command:'test'}];
  for (const args of [{commands:[]},{commands:Array(17).fill(commands[0])},{commands,concurrency:9},
    {commands:[{command:'test',connectionName:'another'}]},{commands:[{command:'test',outputMode:'invalid'}]}]) {
    assert.throws(()=>batch(args));
  }
  for (const waitMs of [-1, 30001, 0.5]) assert.throws(()=>status({jobId:'job-abcdefgh-0000',waitMs}));
  const missing = await batch({commands});
  assert.ok(missing.isError); assert.equal(missing.structuredContent.error.code,'CONNECTION_REQUIRED');
  for (const [connectionName,code] of [['shared','UNSUPPORTED_IN_SHELL_MODE'],['restricted','EXECUTION_POLICY_DENIED'],['filtered','COMMAND_VALIDATION_FAILED']]) {
    const result = await batch({commands,connectionName});
    assert.equal(result.structuredContent.results[0].error.code,code);
    assert.equal(result.structuredContent.results[0].started,false);
  }
  assert.equal(connect.mock.callCount(),0);
});

test('many honors timeoutMs unless perTargetTimeoutMs is explicit, retaining 10 s default', async t => {
  const {manager,many} = fixture(t);
  const timeouts = [];
  t.mock.method(manager, 'executeCommandDetailed', async (_cmd,_dir,name,opts) => {
    timeouts.push([opts.timeout,opts.connectionTimeoutMs]);
    return {...newExecutionResult(),connectionName:name,completed:true,exitCode:0};
  });
  for (const args of [{},{timeoutMs:1234},{perTargetTimeoutMs:2345,timeoutMs:1234}]) {
    await many({targets:['dev'],command:'test',...args});
  }
  assert.deepEqual(timeouts,[[10000,10000],[1234,1234],[2345,2345]]);
});

test('activity evaluates the last snapshot per refresh and flushes completion with redaction', async t => {
  const {log} = fixture(t);
  installRedactionValues(['synthetic-secret']);
  let reads = 0;
  const events = [];
  log.subscribe(event=>events.push(event.record));
  await log.run('ssh_exec','mcp',{},'dev',async()=>{
    const report = log.outputReporter();
    for (let i=0;i<2000;i++) report(()=>{reads++;return 'frame '+i+' synthetic-se';});
    log.flush();
    assert.equal(reads,1);
    assert.equal(events.at(-1).output,'frame 1999 [REDACTED]');
    report(()=>{reads++;return 'complete synthetic-secret';});
    return 'done';
  });
  assert.equal(reads,2);
  assert.equal(events.at(-1).output,'complete [REDACTED]');
  log.flush();
  assert.ok(!fs.readFileSync(log.file,'utf8').includes('synthetic-se'));
});

test('head, tail and default output keep Unicode boundaries, status and full redacted logs', async t => {
  const {manager,exec} = fixture(t);
  installRedactionValues(['synthetic-secret']);
  t.mock.method(manager,'runCommandInternal',async()=>'始🙂synthetic-secret🙂终');
  for (const [mode, first, last] of [['head','始',''],['tail','','终'],['headTail','始','终']]) {
    const result = (await exec({command:'test',outputMode:mode,maxBytes:6})).structuredContent;
    const full = '始🙂[REDACTED]🙂终';
    assert.equal(result.outputBytes,Buffer.byteLength(full));
    assert.equal(fs.readFileSync(result.fullOutputPath,'utf8'),full);
    assert.ok(result.truncated); assert.ok(!result.output.includes('�'));
    assert.equal(result.output.startsWith('始'),Boolean(first));
    assert.equal(result.output.endsWith('终'),Boolean(last));
  }
});

test('batch shorthand inherits output and timeout defaults, with object overrides', async t => {
  const {manager, batch, log} = fixture(t);
  const calls = [];
  t.mock.method(manager,'runCommandInternal',async (command,_dir,_name,opts) => {
    calls.push([command,opts.timeout,opts.outputMode]);
    return 'result-'+command;
  });
  const response = await batch({commands:['simple',{command:'verbose',timeoutMs:2500,outputMode:'head'}], timeoutMs:1000,outputMode:'onError'});
  assert.deepEqual(calls,[['simple',1000,'onError'],['verbose',2500,'head']]);
  const [quiet,verbose] = response.structuredContent.results;
  assert.equal(quiet.output,'');assert.equal(quiet.outputSuppressed,true);
  assert.equal(quiet.outputBytes,Buffer.byteLength('result-simple'));
  assert.equal(quiet.fullOutputPath,null);assert.equal(quiet.truncated,false);
  assert.equal(verbose.output,'result-verbose');assert.equal(verbose.outputSuppressed,false);
  assert.ok(!JSON.stringify(log.list()).includes('result-simple'));
  assert.ok(!JSON.stringify(response).includes('result-simple'));
  assert.throws(()=>batch({commands:['']}));
  assert.throws(()=>batch({commands:['pwd'],timeoutMs:0}));
});

test('onError skips success logs and previews while retaining bounded failure details', async t => {
  const {manager,exec,log} = fixture(t);
  const {ToolError} = await import('../build/utils/tool-error.js');
  t.mock.method(manager,'runCommandInternal',async command => {
    if (command==='pass') return 'verbose-success';
    const suffix=command==='timeout'?'[timeout] 100ms':'[exit code] 6';
    throw new ToolError(command==='timeout'?'COMMAND_TIMEOUT':'COMMAND_EXECUTION_ERROR',
      'ABCDEFGHIJKL\n'+suffix,false,command!=='timeout',suffix);
  });
  const args={outputMode:'onError',maxBytes:4};
  const success=await exec({...args,command:'pass'});
  assert.equal(success.content[0].text,'[exit code] 0');
  assert.equal(success.structuredContent.fullOutputPath,null);
  assert.ok(!fs.existsSync(path.join(process.env.SSH_AGENT_STATE_DIR,'exec-output')));
  assert.ok(!JSON.stringify(log.list()).includes('verbose-success'));
  for(const command of ['fail','timeout']){
    const result=(await exec({...args,command})).structuredContent;
    assert.equal(result.outputSuppressed,false);assert.ok(result.truncated);
    assert.equal(result.timedOut,command==='timeout');
    assert.match(result.output,/^AB\n.*\nKL\n\[(exit code|timeout)\]/);
    assert.ok(fs.readFileSync(result.fullOutputPath,'utf8').startsWith('ABCDEFGHIJKL'));
  }
});

test('each batch scans existing logs once and keeps every returned path readable',async t=>{
  const {manager,batch,many}=fixture(t,{a:config,b:config});
  const dir=path.join(process.env.SSH_AGENT_STATE_DIR,'exec-output');
  fs.mkdirSync(dir);
  const expired=path.join(dir,'abcdabcd-abcd-abcd-abcd-abcdabcdabcd.log');
  fs.writeFileSync(expired,'old');fs.utimesSync(expired,0,0);
  const read=fs.readdirSync;
  let scans=0;
  t.mock.method(fs,'readdirSync',(file,...args)=>{if(file===dir) scans++;return read(file,...args);});
  t.mock.method(manager,'runCommandInternal',async command=>'payload-'+command);
  const items=await batch({connectionName:'a',commands:['one','two','three','four'],maxTotalBytes:16});
  assert.equal(scans,1); assert.equal(fs.existsSync(expired),false);
  const hosts=await many({targets:['a','b'],command:'many',maxBytes:1});
  assert.equal(scans,2);
  for(const result of [...items.structuredContent.results,...hosts.structuredContent.results]){
    assert.match(fs.readFileSync(result.fullOutputPath,'utf8'),/^payload-/);
  }
  await batch({connectionName:'b',commands:['small','items']});
  assert.equal(scans,2);
});

test('a concurrent cleanup cannot delete the logs of an unfinished batch',async t=>{
  const {manager,batch}=fixture(t);
  const {cleanupExecLogs}=await import('../build/services/exec-log-retention.js');
  let resolve;
  const gate=new Promise(done=>{resolve=done;});
  const pending=Promise.withResolvers();
  t.mock.method(manager,'runCommandInternal',async command=>{
    if(command==='last'){pending.resolve();await gate;}
    return 'long-output-'+command;
  });
  const work=batch({connectionName:'dev',concurrency:1,commands:['first','last'],maxTotalBytes:16});
  await pending.promise;
  const during=cleanupExecLogs({dryRun:false,maxTotalBytes:0,maxAgeDays:0});
  resolve();
  const result=await work;
  assert.equal(during.deleted.length,0);assert.ok(during.retainedBytes>0);
  assert.equal(result.structuredContent.results.length,2);
  assert.equal(cleanupExecLogs({maxAgeDays:0}).candidates.length,2);
});

test('incomplete idle probes and unsupported transports fall back to individual reads',async t=>{
  const {manager}=fixture(t,{a:config,b:{...config,transportMode:'shell'},c:{...config,maxOutputBytes:64}});
  const jobs=[{jobId:'job-abcdefgh-0000',totalBytes:1}];
  const run=t.mock.method(manager,'runJobScript',async script=>{
    const token=script.match(/([a-f0-9]{32}):done/)[1];
    return token+':0\n';
  });
  for (const name of ['a','b','c']) assert.equal((await manager.unchangedJobs(jobs,name)).size,0);
  await assert.rejects(manager.unchangedJobs([{jobId:'invalid',totalBytes:1}],'a'),/Invalid job id/);
  await assert.rejects(manager.unchangedJobs([{jobId:jobs[0].jobId,totalBytes:-1}],'a'),/Invalid job byte count/);
  await assert.rejects(manager.unchangedJobs(Array(17).fill(jobs[0]),'a'),/Invalid job probe/);
  assert.equal(run.mock.callCount(),1);
});
