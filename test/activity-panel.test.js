import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActivityPanel, activityInfo } from '../src/web/activity.js';

test('command activity distinguishes independent items from multi-host execution', () => {
  const record = {operation:'ssh_exec_batch', connectionName:'dev', input:JSON.stringify({commands:[{command:'pwd'},{command:'date'}], concurrency:2})};
  const info = activityInfo(record);
  assert.equal(info.title, '单机批量执行');
  assert.equal(info.scope, 'dev');
  assert.equal(info.summary, '2 条命令 · 并发上限 2');
  assert.equal(activityInfo({operation:'ssh_exec_many', input:'{}'}).title, '多机聚合执行');
});

test('activity storage warning clears on recovery even while display is paused', t => {
  const notice = { hidden: true, textContent: '' };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: () => notice } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; });
  const panel = Object.create(ActivityPanel.prototype);
  panel.paused = true;
  panel.accept({ type: 'storage-error' });
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /写入失败/);
  panel.accept({ type: 'storage-recovered' });
  assert.equal(notice.hidden, true);
  assert.equal(notice.textContent, '');
});
