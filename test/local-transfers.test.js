import { test } from 'node:test';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { checkedTransfer } from '../build/services/local-transfer.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { localSshd } from './helpers/local-sshd.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';
import { importOpenSsh } from '../build/utils/openssh-import.js';
import { runLocalTransfer, listTransfers, cleanupTransfers, transferRoot } from '../build/services/transfer-store.js';
import { McpHttpServer } from '../build/core/http-server.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

function workspace(t) {
  const cwd = process.cwd(), previous = process.env.SSH_AGENT_STATE_DIR;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ssh-local-transfers-')));
  process.chdir(root);
  process.env.SSH_AGENT_STATE_DIR = path.join(root,'state');
  const manager = SSHConnectionManager.getInstance();
  manager.setConfig({test:{host:'offline.invalid',port:22,username:'test'}}, 'test');
  t.after(() => {
    manager.disconnect();
    process.chdir(cwd);
    if (previous === undefined) delete process.env.SSH_AGENT_STATE_DIR;
    else process.env.SSH_AGENT_STATE_DIR = previous;
    fs.rmSync(root, {recursive:true,force:true});
  });
  return manager;
}

test('transfer inventory and cleanup protect changed, manual, active, partial and linked files', async t => {
  const m = workspace(t);
  t.mock.method(m, 'download', async (remote, local, _n, _t, options) => {
    fs.writeFileSync(local, '12345');
    if (remote.startsWith('/old/')) fs.utimesSync(local, 1, 1);
    options.onFile(local, remote);
    assert.equal(listTransfers().files.find(e => e.localPath === local)?.status, 'active');
    return 'downloaded';
  });
  const download = remotePath => runLocalTransfer(m, 'download', {remotePath});
  const a = await download('/old/test.txt'), b = await download('/other/test.txt');
  assert.equal(a.localPath, path.join(transferRoot(),'test.txt'));
  assert.equal(b.localPath, path.join(transferRoot(),'test (1).txt'));
  assert.deepEqual(cleanupTransfers().candidates, [{name:'test.txt',bytes:5}]);
  assert.deepEqual(cleanupTransfers({maxTotalBytes:6}).candidates, [{name:'test.txt',bytes:5}]);
  assert.equal(listTransfers({fileLimit:1,historyLimit:1}).history.length, 1);
  const preview = cleanupTransfers({maxAgeDays:0});
  assert.equal(preview.candidates.length, 2);
  fs.writeFileSync(a.localPath, 'edited');
  const execute = {maxAgeDays:0, dryRun:false, expectedPreview:preview.previewId};
  assert.throws(() => cleanupTransfers(execute), /预览/);
  assert.throws(() => cleanupTransfers({dryRun:false}), /预览/);
  assert.equal(fs.readFileSync(b.localPath,'utf8'),'12345');
  fs.writeFileSync('transfers/manual','manual');
  fs.writeFileSync('transfers/.ssh-mcp-part-123','part');
  fs.symlinkSync(a.localPath, 'transfers/link');
  const linked = await download('/home/linked');
  fs.linkSync(linked.localPath, 'extra');
  const plan = cleanupTransfers({maxAgeDays:0});
  assert.equal(plan.protectedCount, 4);
  assert.equal(plan.candidates.length, 1);
  assert.equal(cleanupTransfers({...execute, expectedPreview:plan.previewId}).freedBytes, 5);
  assert.equal(listTransfers().totalFiles, 4);
  assert.equal(listTransfers().historyCount, 3);
  assert.equal(fs.readFileSync(a.localPath,'utf8'), 'edited');
  assert.equal(fs.readFileSync('transfers/manual','utf8'), 'manual');
  assert(fs.lstatSync('transfers/link').isSymbolicLink());
});

test('the automatic directory cannot be a symlink and an action-only connection cannot create it', async t => {
  const m = workspace(t);
  m.setConfig({test:{host:'offline.invalid',username:'fixture',executionPolicy:{mode:'actions-only',actions:{}}}});
  await assert.rejects(runLocalTransfer(m,'download',{remotePath:'/a'}), {code:'EXECUTION_POLICY_DENIED'});
  assert(!fs.existsSync('transfers'));
  fs.symlinkSync(process.cwd(),'transfers');
  assert.throws(() => listTransfers(), {code:'LOCAL_PATH_NOT_ALLOWED'});
  assert.throws(() => cleanupTransfers(), {code:'LOCAL_PATH_NOT_ALLOWED'});
});

test('workbench requires a matching preview and rejects stale results', async t => {
  const m = workspace(t);
  t.mock.method(m,'download', async (remote,local,_n,_t,options) => {
    fs.writeFileSync(local,'hello');
    options.onFile(local, remote);
    return 'downloaded';
  });
  const server = new McpHttpServer({host:'127.0.0.1',port:0,path:'/mcp'}, () => new McpServer({name:'test',version:'1'}), m,'/ui');
  const root = new URL('/ui/api/transfers',await server.listen());
  async function cleanup(data, status) {
    const response = await fetch(root.href + '/cleanup', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    assert.equal(response.status,status);
    return response.json();
  }
  try {
    await runLocalTransfer(m,'download',{remotePath:'/a'});
    const preview = await cleanup({maxAgeDays:0},200);
    assert.equal(preview.reclaimableBytes,5);
    await cleanup({maxAgeDays:0,dryRun:false},400);
    await runLocalTransfer(m,'download',{remotePath:'/b'});
    await cleanup({maxAgeDays:0,dryRun:false,expectedPreview:preview.previewId},400);
    const next = await cleanup({maxAgeDays:0},200);
    assert.equal((await cleanup({maxAgeDays:0,dryRun:false,expectedPreview:next.previewId},200)).freedBytes,10);
    const data = await (await fetch(root)).json();
    assert.equal(data.totalFiles,0);
    assert.equal(data.historyCount,2);
    assert.equal(m.getAllServerInfos()[0].connected,false);
  } finally { await server.close(); }
});

test('an interrupted download retains a prefix and resumes only at the original destination', async t => {
  const manager = workspace(t);
  const local = path.resolve('report.bin');
  const source = randomBytes(130000), chunk = source.subarray(0,65536);
  let interrupt = true;
  const starts = [];
  const sftp = {
    lstat(_file, done) { done(null, {isFile: () => true, size:source.length, mtime:100}); },
    createReadStream(_file, {start, end}) {
      starts.push(start);
      if (!interrupt) return Readable.from([source.subarray(start, end === undefined ? undefined : end+1)]);
      return Readable.from((async function* () {
        yield chunk;
        for (let n=0; n<100; n++) {
          const part = fs.readdirSync('.').find(name => name.startsWith('.ssh-mcp-part-'));
          if (part && fs.statSync(part).size === chunk.length) throw new Error('simulated disconnect');
          await delay(5);
        }
        throw new Error('partial file did not flush');
      })());
    },
  };
  const run = (target,opts) => checkedTransfer(manager,sftp,'download',target,'/fixture/report','test',opts,()=>3000);
  let failure;
  await assert.rejects(run(local,{resumable:true}), e => {failure=e;return e.message==='simulated disconnect';});
  assert.equal(failure.resumable,true);
  assert(!fs.existsSync(local));
  assert.deepEqual(fs.readFileSync(failure.temporaryPath),chunk);
  interrupt = false;
  const retry = {transferId:failure.transferId};
  await assert.rejects(run(local+'.other',retry),/ENOENT/);
  assert(!fs.existsSync(local+'.other'));
  const result = await run(local,retry);
  assert.deepEqual(starts,[0,0,chunk.length]);
  assert.equal(result.resumedBytes,chunk.length);
  assert.deepEqual(fs.readFileSync(local),source);
  assert(!fs.existsSync(failure.temporaryPath));
});

for (const backend of ['ssh2','openssh']) test(`checked upload/download resume over ${backend}`, {timeout:30000}, async t => {
  const clean = [];
  const f = await localSshd({after(cb){clean.push(cb);}});
  const m = SSHConnectionManager.getInstance();
  t.after(async () => {m.disconnect(); for (const fn of clean.reverse()) await fn();});
  const config = backend === 'ssh2' ? f.config : {...importOpenSsh(f.clientConfig).configs.fixture,
    allowedLocalPaths:[f.root],allowedRemotePaths:[f.root],pty:false};
  m.setConfig({fixture:config});
  m.scheduleStatusCollection = () => {};
  const data = randomBytes(310021);
  for (const direction of ['upload','download']) {
    const source = path.join(f.root,direction + '-source'), target = path.join(f.root,direction + '-target');
    fs.writeFileSync(source,data);
    fs.writeFileSync(target,'original');
    const run = options => m[direction](source,target,'fixture',undefined,options);
    let retry;
    await assert.rejects(run({resumable:true}), error => {retry=error; return true;});
    assert.equal(fs.readFileSync(target,'utf8'),'original');
    assert.equal(retry.resumable,true);
    const {temporaryPath,transferId} = retry;
    assert.deepEqual(fs.readFileSync(temporaryPath),data);
    fs.writeFileSync(temporaryPath,'bad');
    await assert.rejects(run({transferId,overwrite:true}),/differs from source/);
    assert.equal(fs.readFileSync(target,'utf8'),'original');
    assert.equal(fs.readFileSync(temporaryPath,'utf8'),'bad');
    fs.writeFileSync(temporaryPath,data.subarray(0,123457));
    let verified;
    m.disconnect();
    await run({transferId,overwrite:true,onFile:(_local,_remote,result)=>{verified=result;}});
    assert.equal(verified.resumedBytes,123457);
    assert.equal(verified.sha256,createHash('sha256').update(data).digest('hex'));
    assert.deepEqual(fs.readFileSync(target),data);
    assert(!fs.existsSync(temporaryPath));
  }
});

test('file search and sorting happen before pagination, receipts are read only for visible files', t => {
  workspace(t);
  fs.mkdirSync('transfers/reports',{recursive:true});
  const names = ['a.pdf','b.PDF','c.txt','d.pdf'];
  for (const [i,name] of names.entries()) {
    const file = 'transfers/reports/'+name;
    fs.writeFileSync(file,Buffer.alloc(4-i));
    fs.utimesSync(file,i+1,i+1);
  }
  let probes=0;
  const original=fs.lstatSync;
  t.mock.method(fs,'lstatSync',(file,opts) => {
    if (String(file).includes('/receipts/')) probes++;
    return original(file,opts);
  });
  const result=listTransfers({fileLimit:1,fileOffset:1,sortBy:'largest',fileQuery:'.pdf'});
  assert.equal(result.totalFiles,4);
  assert.equal(result.matchedFiles,3);
  assert.equal(result.files[0].name,'reports/b.PDF');
  assert.equal(probes,1);
  assert.equal(listTransfers({fileQuery:'REPORTS/',sortBy:'oldest'}).files[0].name,'reports/a.pdf');
  assert.equal(listTransfers().files[0].name,'reports/d.pdf');
  const read=fs.readdirSync;
  t.mock.method(fs,'readdirSync',(dir,...args) => {
    assert.notEqual(dir,transferRoot());
    return read(dir,...args);
  });
  assert.equal(listTransfers({fileLimit:0}).totalFiles,null);
});
