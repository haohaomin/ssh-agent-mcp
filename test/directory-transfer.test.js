import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {directorySettings, transferDirectoryFiles} from '../build/services/directory-transfer.js';
import {ToolError} from '../build/utils/tool-error.js';

const pairs = Array.from({length:12}, (_,i) => ({local:'local-'+i,remote:'remote-'+i}));

test('directory transfers bound concurrent work and support strict serial order', async () => {
  assert.equal(directorySettings({}).concurrency,4);
  for (const n of [0,9,1.2]) assert.throws(()=>directorySettings({concurrency:n}),/concurrency/);
  for (const n of [1,4,8]) {
    let active=0, peak=0;
    const started=[];
    await transferDirectoryFiles(pairs,n,'download',async file => {
      started.push(file.local);
      peak=Math.max(peak,++active);
      await delay(2);
      active--;
    });
    assert.equal(peak,n);
    assert.equal(active,0);
    assert.deepEqual(started,pairs.map(f=>f.local));
  }
});

test('a failed batch drains already started files and leaves the rest untouched', async () => {
  const started=[],finished=[];
  await assert.rejects(transferDirectoryFiles(pairs,3,'upload',async file => {
    started.push(file.local);
    if(file.local==='local-1') throw new ToolError('LOCAL_FILE_READ_FAILED','fixture');
    await delay(10);
    finished.push(file.local);
  }), e=>e.code==='LOCAL_FILE_READ_FAILED' && /Uploaded 2 of 12.*local-1/.test(e.message));
  assert.equal(started.length,3);
  assert.deepEqual(finished.sort(),['local-0','local-2']);
});
