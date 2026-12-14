import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { RpcWorker, type Row } from '../pi-extension/subagents/rpc.ts';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const row: Row = { id: 'launch', name: 'worker', state: 'starting', task: 'test', startedAt: 0 };
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  let rpc: RpcWorker;
  try {
    rpc = new RpcWorker(row, [], '.', {}, { change() {}, ask() {} });
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
  const event = (data: object) => child.stdout.write(JSON.stringify(data) + '\n');
  const dialog = (id: string, timeout?: number) => event({ type: 'extension_ui_request', method: 'confirm', title: 'Approve?', id, timeout });
  return { rpc, row, child, event, dialog };
}

it('prompt preflight waits for all user dialogs, then restores the RPC deadline', async t => {
  const { rpc, row, dialog, child } = fixture(t);
  const pending = rpc.send('approval');
  const rejection = assert.rejects(pending, /timed out: prompt/);
  dialog('first');
  dialog('second', 120000);
  t.mock.timers.tick(95000);
  assert.equal(row.question?.id, 'first');
  await rpc.respond('first', false);
  assert.equal(row.question?.id, 'second');
  t.mock.timers.tick(25000);
  assert.equal(row.state, 'running');
  await assert.rejects(rpc.respond('second', true), /Expired/);
  t.mock.timers.tick(90000);
  await rejection;
  child.emit('close', 1);
  assert.match((await rpc.completion).error!, /timed out: prompt/);
});

it('worker exit starts bounded cleanup even when inherited pipes stay open', async t => {
  const { rpc, row, child, dialog } = fixture(t);
  dialog('approval');
  child.emit('exit', 17, null);
  assert.equal(row.state, 'finishing');
  assert.equal(row.question, undefined);
  t.mock.timers.tick(5000);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
  child.emit('close', 17, null);
  assert.match((await rpc.completion).error!, /17/);
});
