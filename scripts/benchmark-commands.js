// Use a disposable loopback sshd, never the user's configured servers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { localSshd } from '../test/helpers/local-sshd.js';
import { SSHConnectionManager } from '../build/services/ssh-connection-manager.js';
import { ActivityLog } from '../build/services/activity-log.js';
import { registerAllTools } from '../build/tools/index.js';

const manager = SSHConnectionManager.getInstance();
const cleanup = [], samples = {};
const median = values => values.slice(1).sort((a,b) => a-b)[2];
async function measure(name, work) {
  const start = performance.now();
  const result = await work();
  (samples[name] ??= []).push(Number((performance.now() - start).toFixed(2)));
  return result;
}

try {
  const {root,config} = await localSshd({after: fn => cleanup.push(fn)});
  process.env.SSH_AGENT_STATE_DIR = path.join(root, 'state');
  manager.scheduleStatusCollection = () => {};
  manager.setConfig({fixture:config}, 'fixture');
  const log = new ActivityLog(path.join(root,'history.json'));
  manager.activity = {log, observe() {}};
  const handlers = new Map();
  registerAllTools({registerTool(name, meta, run) {
    const schema = z.object(meta.inputSchema || {});
    handlers.set(name, args => run(schema.parse(args)));
  }});
  const exec = handlers.get('ssh_exec'), batch = handlers.get('ssh_exec_batch');
  let formats = 0;
  const format = manager.formatCommandSuccess.bind(manager);
  manager.formatCommandSuccess = (...args) => { formats++; return format(...args); };
  const commands = Array.from({length:8}, (_, i) => ({command:'sleep 0.1; printf item-' + i}));
  const expected = commands.map((_, i) => 'item-' + i);
  const bytes = 1024 * 1024;
  const large = {command:'head -c 1048576 /dev/zero | tr "\\000" x',maxBytes:1024};
  await exec({command:'true'});
  for (let i = 0; i < 6; i++) {
    formats = 0;
    const result = await measure('largeOutput', () => exec(large));
    assert.equal(result.structuredContent.exitCode, 0);
    assert.equal(fs.statSync(result.structuredContent.fullOutputPath).size, bytes);
    (samples.formats ??= []).push(formats);
    const serial = await measure('serial', async () => {
      const outputs = [];
      for (const item of commands) outputs.push((await exec(item)).structuredContent.output);
      return outputs;
    });
    assert.deepEqual(serial, expected);
    if (batch) {
      const parallel = await measure('batch', () => batch({commands,concurrency:4}));
      assert.deepEqual(parallel.structuredContent.results.map(r => r.output), expected);
    }
  }
  console.log(JSON.stringify({backend:'ssh2',bytes,commandCount:commands.length,medianMs:{
    largeOutput:median(samples.largeOutput),serial:median(samples.serial),batch:samples.batch && median(samples.batch)
  },medianFormats:median(samples.formats),samples}));
} finally {
  manager.activity?.log.close();
  manager.disconnect();
  for (const fn of cleanup.reverse()) await fn();
}
