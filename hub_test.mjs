import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './hub/worker/index.js';

const projects = {
  alpha: { title: '甲', url: 'https://alpha.example.org', key: 'a-test-key' },
  beta: { title: '乙', url: 'https://beta.example.org', key: 'b-test-key' },
};
const anchor = { block: 'sec_1', title: '验收条件', version: 'v1', quote: '指标', prefix: '新', suffix: '的定义', start: 1, end: 3 };
const authorization = '请关闭这条已修复的评论';
const reason = '已核对修订稿';
const wav = Buffer.from('524946462c00000057415645666d74201000000001000100401f0000803e00000200100064617461080000000080ff7f01000000', 'hex');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const dir = new URL('./hub/drizzle/', import.meta.url);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first(column) {
          const row = stmt.get(...args);
          return (column ? row?.[column] : row) ?? null;
        },
        async all() { return { success: true, results: stmt.all(...args) }; },
        async run() { return { success: true, results: [], meta: stmt.run(...args) }; },
      };
    },
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of stmts) results.push(await stmt.run());
        db.exec('COMMIT');
        return results;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const files = new Map();
  const BUCKET = {
    async put(key, body, options) {
      const bytes = await new Response(body).arrayBuffer();
      files.set(key, { bytes, httpMetadata: options?.httpMetadata });
    },
    async get(key) {
      const file = files.get(key);
      if (!file) return null;
      return {
        size: file.bytes.byteLength, httpMetadata: file.httpMetadata,
        body: new Response(file.bytes).body, arrayBuffer: async () => file.bytes.slice(0),
      };
    },
    async delete(key) { files.delete(key); },
  };
  const env = { LISTENER_KEY: 'local-test', PROJECTS: JSON.stringify(projects), KEY_alpha: projects.alpha.key, KEY_beta: projects.beta.key, DB, BUCKET };
  const request = (path, init) => worker.fetch(new Request('https://hub.example.org' + path, init), env);
  function site(project, fields, { key = projects[project].key, audio } = {}) {
    const path = '/reviews/' + project + (audio ? '?audio=' + audio : '');
    const headers = key ? { 'X-Review-Key': key } : {};
    if (!fields) return request(path, { headers });
    const body = new FormData();
    for (const [field, value] of Object.entries(fields)) body.set(field, value);
    return request(path, { method: 'POST', headers, body });
  }
  async function post(fields, project = 'alpha') {
    const res = await site(project, fields);
    const body = await res.json();
    assert.equal(res.ok && body.ok, true, JSON.stringify(body));
  }
  async function threads(project = 'alpha') {
    const res = await site(project);
    assert.equal(res.status, 200);
    return (await res.json()).threads;
  }
  async function rpc(method, params = {}) {
    const res = await request('/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'oai-authenticated-user-id': 'test-user' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const reply = await res.json();
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  }
  async function tool(name, args, expectError = false) {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.equal(!!result.isError, expectError, name + ': ' + (result.content[0]?.text || ''));
    return result.content;
  }
  const listener = (input = {action:'claim'}, key = 'local-test') => request('/listener', {
    method:'POST', headers:{'X-Listener-Key':key}, body:JSON.stringify(input),
  });
  return { site, post, threads, tool, rpc, files, db, request, listener };
}

const comment = { action: 'new', anchor: JSON.stringify(anchor), text: '补充指标的定义' };
const cursor = thread => ({ thread: thread.id, last: thread.messages.at(-1).id });

test('MCP discovery and private project boundaries', async t => {
  const { rpc, site, post, threads, tool } = fixture(t);
  const names = (await rpc('tools/list')).tools.map(tool => tool.name);
  for (const name of ['close_thread', 'get_review_thread', 'list_open_reviews', 'list_projects',
    'listen_to_comment', 'reopen_thread', 'reply_to_comment']) {
    assert.ok(names.includes(name), name);
  }
  const list = JSON.stringify(await tool('list_projects', {}));
  assert.match(list, /alpha/);
  assert.match(list, /beta/);
  assert.doesNotMatch(list, /test-key/);
  for (const key of ['', projects.beta.key]) {
    assert.equal((await site('alpha', undefined, { key })).ok, false);
    assert.equal((await site('alpha', comment, { key })).ok, false);
  }
  await post(comment);
  await post({ ...comment, text: '站点乙专属评论' }, 'beta');
  const [thread] = await threads();
  assert.equal((await threads('beta')).length, 1);
  assert.equal(thread.status, 'open');
  assert.equal(thread.messages[0].role, 'user');
  assert.equal(thread.messages[0].text, comment.text);
  assert.deepEqual(thread.anchor, anchor);
  const open = JSON.stringify(await tool('list_open_reviews', { project: 'alpha' }));
  assert.ok(open.includes(thread.id));
  assert.ok(!open.includes('站点乙专属评论'));
  await tool('get_review_thread', { project: 'alpha', thread: thread.id });
  await tool('get_review_thread', { project: 'beta', thread: thread.id }, true);
  assert.equal((await site('beta', { action: 'close', ...cursor(thread) })).ok, false);
  assert.equal((await threads())[0].status, 'open');
});

test('voice bytes, cross-project denial and transcript requirement', async t => {
  const { site, post, threads, tool } = fixture(t);
  await post({ ...comment, text: '', audio: new File([wav], 'recording.wav', { type: 'audio/wav' }) });
  const [thread] = await threads();
  const msg = thread.messages[0];
  assert.equal(msg.hasAudio, true);
  const res = await site('alpha', undefined, { audio: msg.id });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), wav);
  assert.equal((await site('beta', undefined, { audio: msg.id })).ok, false);
  await tool('listen_to_comment', { project: 'beta', message: msg.id }, true);
  const audio = (await tool('listen_to_comment', { project: 'alpha', message: msg.id })).find(b => b.type === 'audio');
  assert.equal(audio.mimeType, 'audio/wav');
  assert.deepEqual(Buffer.from(audio.data, 'base64'), wav);
  const reply = { project: 'alpha', ...cursor(thread), text: '已在指标表中补充定义' };
  await tool('reply_to_comment', reply, true);
  const transcript = '指标是什么意思？';
  await tool('reply_to_comment', { ...reply, transcript });
  const last = (await threads())[0].messages.at(-1);
  assert.equal(last.role, 'codex');
  assert.equal(last.transcript, transcript);
  assert.equal(last.text, reply.text);
});

test('fresh follow-up protects against stale replies and closure, both sides can reopen', async t => {
  const { post, site, threads, tool } = fixture(t);
  await post(comment);
  const latest = async () => (await threads())[0];
  const target = async () => ({ project: 'alpha', ...cursor(await latest()) });
  const original = await target();
  await tool('close_thread', { ...original, authorization, reason }, true);
  await tool('reply_to_comment', { ...original, text: '已补充定义。' });
  assert.equal((await latest()).status, 'open');
  assert.ok(JSON.stringify(await tool('list_open_reviews', { project: 'alpha' })).includes(original.thread));
  const answered = await target();
  await tool('close_thread', { ...answered, reason }, true);
  await post({ action: 'reply', ...cursor(await latest()), text: '还有单位呢？' });
  assert.equal((await latest()).status, 'open');
  await tool('close_thread', { ...answered, authorization, reason }, true);
  await tool('reply_to_comment', { ...answered, text: '过期回复' }, true);
  assert.equal((await site('alpha', { action: 'close', thread: answered.thread, last: answered.last })).ok, false);
  assert.equal((await latest()).messages.length, 3);
  await tool('reply_to_comment', { ...await target(), text: '已加上单位。' });
  await tool('close_thread', { ...await target(), reason, authorization });
  assert.equal((await latest()).status, 'closed');
  assert.equal((await latest()).closedBy, 'codex');
  assert.deepEqual(JSON.parse((await tool('list_open_reviews', {project:'alpha'}))[0].text), []);
  await tool('reopen_thread', await target());
  assert.notEqual((await latest()).status, 'closed');
  await post({ action: 'close', ...cursor(await latest()) });
  assert.equal((await latest()).closedBy, 'user');
  await post({ action: 'reopen', ...cursor(await latest()) });
  assert.notEqual((await latest()).status, 'closed');
});

test('invalid messages leave no rows or audio behind', async t => {
  const { site, threads, files } = fixture(t);
  for (const fields of [
    { text: ' ' }, { text: '字'.repeat(5001) },
    { anchor: JSON.stringify({ ...anchor, quote: '字'.repeat(3001) }) },
    { audio: new File([wav], 'bad.txt', { type: 'text/plain' }) },
  ]) {
    assert.equal((await site('alpha', { ...comment, ...fields })).ok, false);
  }
  assert.equal(files.size, 0);
  assert.equal((await threads()).length, 0);
});

test('legacy open threads remain visible, including old replies, without rewriting closed discussions', async t => {
  const { db, threads, post, tool } = fixture(t);
  const oldMessage = { id: 'u01', role: 'user', text: '旧评论', created: '2026-12-20', hasAudio: true };
  const oldReply = { id: 'a01', role: 'codex', text: '上次的回答', transcript: '旧语音', created: '2026-12-20', hasAudio: false };
  for (const [id,status] of [['one','pending'],['two','answered'],['three','closed']]) {
    const messages = status==='pending' ? [oldMessage] : [oldMessage,oldReply];
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?)').run('alpha',id,'2026-12-20',1,JSON.stringify({id,status,anchor,messages}));
  }
  const open = JSON.parse((await tool('list_open_reviews', {project:'alpha'}))[0].text);
  assert.deepEqual(open.map(r=>r.thread).sort(), ['one','two']);
  assert.deepEqual(open.find(r=>r.thread==='two').audio, []);
  const get = async thread => JSON.parse((await tool('get_review_thread', {project:'alpha',thread}))[0].text);
  assert.equal((await get('three')).status,'closed');
  assert.equal((await get('two')).status,'open');
  assert.equal((await threads()).find(t=>t.id==='one').status,'open');
  await post({action:'reply',thread:'two',last:'a01',text:'旧评论仍能追问'});
  assert.deepEqual((await get('two')).messages.slice(0,2),[oldMessage,oldReply]);
  assert.equal(JSON.parse(db.prepare('SELECT document FROM threads WHERE id=?').get('two').document).status,'open');
});

test('one verified reply per review round, even with no new comment', async t => {
  const { post, threads, tool } = fixture(t);
  await post(comment);
  const latest = async () => (await threads())[0];
  const reply = { project:'alpha', ...cursor(await latest()), round:'r1', text:'第一轮已检查' };
  const send = async args => JSON.parse((await tool('reply_to_comment',args))[0].text);
  const first = await send(reply);
  assert.equal((await send(reply)).last,first.last);
  assert.equal((await send({...reply,last:first.last})).last,first.last);
  assert.equal((await latest()).messages.length,2);
  const second = await send({...reply,last:first.last,round:'r2',text:'第二轮重新核对，无新增改动。'});
  assert.notEqual(first.last,second.last);
  assert.equal((await latest()).messages.length,3);
  assert.equal((await latest()).status,'open');
});

const source = 'aaaaaaaa-1111-2222-3333-444444444444';
const fork = 'bbbbbbbb-1111-2222-3333-444444444444';
const urgent = { ...comment, source, instant:'1' };

test('only a claimed instant request can be answered, follow-up routes by opening session', async t => {
  const { listener, post, threads, tool } = fixture(t);
  const latest = async () => (await threads())[0];
  await post(urgent);
  const first = await latest();
  assert.equal(first.status,'open');
  assert.equal(first.messages[0].source,source);
  const msg = first.messages[0].id;
  assert.equal(first.instant.message,msg);
  assert.equal(first.instant.state,'queued');
  const args = { project:'alpha', ...cursor(first), instant:true, text:'即时解答' };
  await tool('reply_to_comment',args,true);
  assert.equal((await listener(undefined, 'wrong')).status,403);
  const {job} = await (await listener()).json();
  assert.deepEqual(job, {project:'alpha',thread:first.id,message:msg,source});
  assert.equal((await latest()).instant.state,'running');
  assert.deepEqual(await (await listener()).json(), {job:null});
  await tool('reply_to_comment',args);
  await tool('reply_to_comment',args);
  const answered = await latest();
  assert.equal(answered.messages.length,2);
  assert.equal(answered.messages.at(-1).instant,true);
  assert.equal(answered.status,'open');
  assert.equal(answered.instant,undefined);
  const formal = {project:'alpha',...cursor(answered),text:'正式回复',round:'first'};
  await tool('reply_to_comment',formal);
  await post({action:'reply',...cursor(await latest()),source:fork,instant:'1',text:'追问'});
  const next = (await (await listener()).json()).job;
  assert.equal(next.source,fork);
  assert.equal(next.thread,first.id);
  const error={action:'error',error:'未能验证侧边聊天归属'};
  assert.equal((await listener({...job,...error})).status,409);
  assert.equal((await listener({...next,...error})).status,200);
  assert.equal((await latest()).instant.error,error.error);
  await tool('reply_to_comment',{...args,last:next.message},true);
  await post({action:'reply',...cursor(await latest()),text:'普通留言'});
  assert.equal((await latest()).instant,undefined);
  assert.equal((await (await listener()).json()).job,null);
});

test('missing source, timeouts, cancelled requests and stale completions never dispatch elsewhere', async t => {
  const { post, threads, listener, tool, db } = fixture(t);
  const latest = async () => (await threads())[0];
  const expire = () => db.exec("UPDATE threads SET document=json_set(document,'$.instant.expires',0)");
  await post({...urgent,source:'untrusted'});
  assert.equal((await latest()).instant.state,'error');
  assert.equal((await latest()).messages[0].text,urgent.text);
  assert.equal((await (await listener()).json()).job,null);
  const resend = async () => post({action:'reply',...cursor(await latest()),instant:'1',source,text:'问题'});
  await resend();
  expire();
  assert.equal((await latest()).instant.state,'error');
  assert.equal((await (await listener()).json()).job,null);
  await resend();
  const {job}=await (await listener()).json();
  expire();
  const reply = {project:'alpha',...cursor(await latest()),instant:true,text:'迟到的回答'};
  await tool('reply_to_comment',reply,true);
  assert.equal((await listener({...job,action:'error',error:'迟到'})).status,409);
  await resend();
  assert.ok((await (await listener()).json()).job);
  const old=cursor(await latest());
  await post({action:'close',...old});
  assert.equal((await latest()).instant,undefined);
  await post({action:'reopen',...old});
  await tool('reply_to_comment',{...reply,...old},true);
  await resend();
  const last=cursor(await latest());
  await post({action:'reply',...last,text:'普通新追问'});
  await tool('reply_to_comment',{...reply,...last},true);
  assert.equal((await (await listener()).json()).job,null);
});

test('an instant answer never hides earlier untranscribed voice questions', async t => {
  const { post, threads, listener, tool } = fixture(t);
  const latest = async () => (await threads())[0];
  const voice = new File([wav], 'v.wav', {type:'audio/wav'});
  await post({...comment,audio:voice});
  await post({action:'reply',...cursor(await latest()),source,instant:'1',audio:voice});
  const {job}=await (await listener()).json();
  const instant={...cursor(await latest()),project:'alpha',text:'即时',instant:true};
  await tool('reply_to_comment',instant,true);
  await tool('reply_to_comment',{...instant,transcript:'第二条'});
  const [open]=JSON.parse((await tool('list_open_reviews',{project:'alpha'}))[0].text);
  assert.equal(open.thread,job.thread);
  assert.deepEqual(open.audio,[(await latest()).messages[0].id]);
  const formal={...cursor(await latest()),project:'alpha',text:'正式答复'};
  await tool('reply_to_comment',formal,true);
  await tool('reply_to_comment',{...formal,transcript:'第一条'});
  await tool('reply_to_comment',{...formal,...cursor(await latest()),text:'下一轮'});
});

test('desk links retain the opening session only', async t => {
  const {request,post}=fixture(t);
  await post({...comment,source});
  const dashboard = async query => (await request('/'+query,{headers:{'oai-authenticated-user-id':'owner'}})).text();
  const page=await dashboard('?codex_thread='+fork);
  assert.ok(page.includes('codex_thread='+fork+'&amp;review='));
  assert.ok(!page.includes(source));
  assert.ok(!(await dashboard('')).includes('codex_thread='));
});
