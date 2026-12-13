import { it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import extension from '../pi-extension/subagents/index.ts';
import { registerName } from '../pi-extension/subagents/session.ts';

it('old, orphaned and completed workflow records cannot make a new workspace busy or writable', async t => {
  const dir = mkdtempSync(join(tmpdir(),'rpc-history-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const root = join(dir, 'artifacts','parent');
  const sessionFile = join(dir,'child.jsonl');
  writeFileSync(sessionFile, [
    {type:'session',id:'child'},
    {type:'message',message:{role:'assistant',content:[{type:'thinking',thinking:'private'},{type:'text',text:'visible'}]}},
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  for (const [id, fields] of Object.entries({
    legacy:{ finishedAt: 20 }, cli:{ backend:'codex', finishedAt:20 },
    orphan:{ rpc:true, state:'running' }, step:{ rpc:true, finishedAt:20, workflow:true },
  })) registerName(root,id,{sessionFile,sessionId:'child',execution:{id,backend:'pi',startedAt:1,...fields} as any});
  const cli = join(root,'cli-runs','cli');
  mkdirSync(cli, {recursive:true});
  writeFileSync(join(cli,'result.json'), JSON.stringify({summary:'saved'}));
  const events = new EventEmitter();
  let feed: any;
  events.on('workspace:ready', f => feed = f);
  const commands = new Map();
  extension({events:{ on(k,f) { events.on(k,f); return () => events.off(k,f); }, emit: events.emit.bind(events) },
    on:events.on.bind(events),registerTool(){}, registerCommand(k,v){commands.set(k,v);},
    registerShortcut(){}, registerMessageRenderer(){}, getThinkingLevel:()=>'off', sendMessage:()=>assert.fail('history must not trigger a turn'),
  } as any);
  const ctx = {cwd:dir,sessionManager:{getSessionId:()=>'parent',getSessionDir:()=>dir,getSessionFile:()=>join(dir,'parent.jsonl')}};
  events.emit('session_start',{},ctx);
  let opened = false;
  events.once('workspace:agents',()=> { opened = true; });
  await commands.get('subagent').handler('',ctx);
  assert.ok(opened);
  const { rows,pending } = feed.snapshot();
  assert.equal(pending,0);
  assert.deepEqual(rows.map(r=>r.state), ['done','done','failed','done']);
  for (const row of rows) {
    assert.equal(row.readOnly,true);
    await assert.rejects(feed.send(row.id,'resume',true), /read-only/);
    await assert.rejects(feed.interrupt(row.id));
    const lines = await feed.history(row.id);
    assert.deepEqual(lines[0],{kind:'assistant',text:row.id === 'cli'?'saved':'visible'});
    assert.doesNotMatch(JSON.stringify(lines), /private/);
    if (row.id === 'orphan') assert.equal(lines.at(-1).kind, 'error');
  }
  for (const f of events.listeners('session_shutdown')) await f({reason:'quit'},ctx);
  assert.equal(events.listenerCount('workspace:connect'),0);
});
