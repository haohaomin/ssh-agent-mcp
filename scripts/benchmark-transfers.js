// Run after npm run build. Only talks to a disposable loopback sshd.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { localSshd } from '../test/helpers/local-sshd.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';
import { RemoteFiles } from '../build/services/remote-files.js';
import { listTransfers, runLocalTransfer } from '../build/services/transfer-store.js';

const cwd = process.cwd(), clean = [];
const manager = SSHConnectionManager.getInstance();
const counts = {lstat:0,readdir:0};
const times = {};
async function measure(name, work) {
  const start = performance.now();
  await work();
  (times[name] ??= []).push(performance.now() - start);
}
try {
  const {root,config} = await localSshd({after: cb => clean.push(cb)});
  process.chdir(root);
  process.env.SSH_AGENT_STATE_DIR = path.join(root,'state');
  manager.setConfig({fixture:config},'fixture');
  manager.scheduleStatusCollection = () => {};
  const files = new RemoteFiles(manager);
  const src = path.join(root,'source'), same = path.join(root,'same');
  fs.mkdirSync(src);
  for (let i=0;i<128;i++) fs.writeFileSync(path.join(src, `item-${i}.txt`),Buffer.alloc(1024, i));
  fs.cpSync(src,same,{recursive:true,preserveTimestamps:true});
  for (const file of fs.readdirSync(src)) {
    for (const dir of [src,same]) fs.utimesSync(path.join(dir,file),1700000000,1700000000);
  }
  const original = manager.withSftp.bind(manager);
  manager.withSftp = (name,run) => original(name, async sftp => {
    for (const key of Object.keys(counts)) {
      const fn = sftp[key].bind(sftp);
      sftp[key] = (...args) => { counts[key]++; return fn(...args); };
    }
    return run(sftp);
  });
  const requests = {};
  for (let i=0;i<6;i++) {
    for (const direction of ['upload','download']) {
      counts.lstat = counts.readdir = 0;
      await measure(direction+'Preview',async () => {
        const result = await files.sync(src,same,direction,true,'fixture',[],{engine:'sftp'});
        assert.deepEqual(result.actions,[]);
      });
      requests[direction] = {...counts};
    }
    const dest = path.join(root,'dest-'+i), back = path.join(root,'back-'+i);
    await measure('upload', () => manager.upload(src,dest,'fixture'));
    await measure('download', () => manager.download(dest,back,'fixture'));
    assert.deepEqual(fs.readdirSync(src),fs.readdirSync(back));
    for (const file of fs.readdirSync(src)) assert.deepEqual(fs.readFileSync(path.join(src,file)),fs.readFileSync(path.join(back,file)));
  }
  // Generate genuine receipt files without measuring network I/O during setup.
  const stub = {
    resolveConnectionName: () => 'fixture',getConfig: () => config,validateLocalPath: p => p,validateRemotePath: p => p,
    async download(remote,local,_n,_t,options) {
      fs.mkdirSync(local);
      for (let i=0;i<2000;i++) {
        const file = path.join(local,`${i}.txt`);
        fs.writeFileSync(file,'example');
        options.onFile(file, remote+'/'+i);
      }
      return 'fixture';
    }
  };
  await runLocalTransfer(stub,'download',{remotePath:'/batch'});
  for (let i=0;i<6;i++) await measure('list25',() => {
    const result = listTransfers({fileLimit:25,historyLimit:0});
    assert.equal(result.totalFiles,2000);
    assert.equal(result.files.length,25);
    assert(result.files.every(f=>f.status==='managed'));
  });
  const medianMs = Object.fromEntries(Object.entries(times).map(([key,samples]) =>
    [key,Number(samples.slice(1).sort((a,b)=>a-b)[2].toFixed(2))]));
  console.log(JSON.stringify({files:128,bytesPerFile:1024,medianMs,requests}));
} finally {
  manager.disconnect();
  process.chdir(cwd);
  for (const fn of clean.reverse()) await fn();
}
