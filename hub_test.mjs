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
    async head(key) {
      const f=files.get(key);
      return f ? {size:f.bytes.byteLength} : null;
    },
    async get(key,{range}={}) {
      const file = files.get(key);
      if (!file) return null;
      const bytes = range ? file.bytes.slice(range.offset,range.offset+range.length) : file.bytes;
      return {
        size: file.bytes.byteLength, httpMetadata: file.httpMetadata,
        body: new Response(bytes).body, arrayBuffer: async () => bytes.slice(0),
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
  return { site, post, threads, tool, rpc, files, db, request, listener, BUCKET };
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
  const [audio,metadata] = await tool('listen_to_comment', { project: 'alpha', message: msg.id });
  assert.equal(audio.mimeType, 'audio/wav');
  assert.deepEqual(Buffer.from(audio.data, 'base64'), wav);
  assert.deepEqual(JSON.parse(metadata.text),{part:1,totalParts:1,startSeconds:0,endSeconds:null,hasMore:false,hasCopy:false});
  await tool('listen_to_comment',{project:'alpha',message:msg.id,part:2},true);
  const reply = { project: 'alpha', ...cursor(thread), text: '已在指标表中补充定义' };
  await tool('reply_to_comment', reply, true);
  const transcript = '指标是什么意思？';
  await tool('reply_to_comment', { ...reply, transcript });
  const last = (await threads())[0].messages.at(-1);
  assert.equal(last.role, 'codex');
  assert.equal(last.transcript, transcript);
  assert.equal(last.text, reply.text);
});

test('MCP segments the playback copy without modifying original audio or crossing projects',async t=>{
  const {post,threads,site,tool,rpc}=fixture(t);
  const spec=(await rpc('tools/list')).tools.find(t=>t.name==='listen_to_comment').inputSchema;
  assert.equal(spec.properties.part.type,'integer');
  assert.ok(!spec.required.includes('part'));
  const raw=Buffer.alloc(51*24000);
  for(let i=0;i<raw.length;i++) raw[i]=i%251;
  const original=new File([wav],'recording.webm',{type:'audio/webm'});
  await post({...comment,audio:original,pcm:new File([raw],'recording.pcm')});
  const message=(await threads())[0].messages[0];
  assert.equal(message.audioParts,3);
  const response=await site('alpha',undefined,{audio:message.id});
  assert.equal(response.headers.get('content-type'),'audio/webm');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),wav);
  assert.equal((await site('alpha',undefined,{audio:message.id+'.pcm'})).ok,false);
  assert.equal((await site('beta',undefined,{audio:message.id})).ok,false);
  const args={project:'alpha',message:message.id};
  await tool('listen_to_comment',{...args,project:'beta'},true);
  for(const part of [0,-1,4,1.5,'1',null]) await tool('listen_to_comment',{...args,part},true);
  const chunks=[];
  for(let part=1;part<=3;part++) {
    const [audio,metadata]=await tool('listen_to_comment',part===1?args:{...args,part});
    const data=Buffer.from(audio.data,'base64');
    assert.equal(audio.mimeType,'audio/wav');
    assert.equal(data.toString('ascii',0,4),'RIFF');
    assert.equal(data.toString('ascii',8,16),'WAVEfmt ');
    assert.equal(data.toString('ascii',36,40),'data');
    assert.equal(data.readUInt32LE(4),data.length-8);
    assert.equal(data.readUInt32LE(40),data.length-44);
    assert.equal(data.readUInt16LE(20),1);
    assert.equal(data.readUInt16LE(22),1);
    assert.equal(data.readUInt32LE(24),12000);
    assert.equal(data.readUInt32LE(28),24000);
    assert.equal(data.readUInt16LE(34),16);
    assert.deepEqual(JSON.parse(metadata.text),{part,totalParts:3,startSeconds:(part-1)*25,endSeconds:Math.min(51,part*25),hasMore:part!==3,hasCopy:true});
    chunks.push(data.subarray(44));
  }
  assert.deepEqual(Buffer.concat(chunks),raw);
});

test('PCM validation and failures leave neither partial files nor uncommitted messages',async t=>{
  const {threads,files,site,BUCKET,db}=fixture(t);
  const audio=new File([wav],'test.wav',{type:'audio/wav'});
  const pcm=new File([wav],'test.pcm');
  const valid={...comment,audio,pcm};
  for (const bad of [{audio:undefined},{pcm:''},...([0,1,601*24000+2].map(n=>({pcm:new File([new Uint8Array(n)],'bad.pcm')})))]) {
    assert.equal((await site('alpha',{...valid,...bad})).status,400);
  }
  const write=BUCKET.put;
  BUCKET.put=async (...args)=>{if(args[0].endsWith('.pcm')) throw Error('copy failure');return write(...args)};
  assert.equal((await site('alpha',valid)).status,500);
  assert.equal(files.size,0);
  BUCKET.put=write;
  db.exec("CREATE TRIGGER stop BEFORE INSERT ON threads BEGIN SELECT RAISE(ABORT,'db failure'); END");
  assert.equal((await site('alpha',valid)).status,500);
  assert.equal(files.size,0);
  assert.deepEqual(await threads(),[]);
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

test('reactions target one Codex reply, including on closed threads, and never create activity',async t=>{
  const {post,site,threads,tool,db}=fixture(t);
  await post(comment);
  const [first]=await threads();
  const target={project:'alpha',thread:first.id};
  const reply=async (last,text)=>JSON.parse((await tool('reply_to_comment',{...target,last,text}))[0].text);
  const old=await reply(first.messages[0].id,'第一条');
  const next=await reply(old.last,'第二条');
  await post({action:'close',thread:first.id,last:next.last});
  const original=(await threads())[0];
  const row=()=>db.prepare('SELECT updated,revision FROM threads WHERE id=?').get(first.id);
  const before=row();
  const input={action:'react',thread:first.id,message:old.last,reaction:'up'};
  for (const patch of [{reaction:'like'},{reaction:undefined},{message:first.messages[0].id},{message:'absent'}]) {
    assert.equal((await site('alpha',{...input,...patch})).ok,false);
  }
  assert.equal((await site('beta',input)).ok,false);
  assert.equal((await site('alpha',input,{key:'b-test-key'})).status,403);
  assert.deepEqual(row(),before);
  for (const reaction of ['up','down','']) {
    const response=await site('alpha',{...input,reaction});
    assert.deepEqual(await response.json(),{ok:true,reaction:reaction||null});
    const expected=structuredClone(original);
    if (reaction) expected.messages[1].reaction=reaction;
    const actual=JSON.parse((await tool('get_review_thread',target))[0].text);
    assert.deepEqual(actual,expected);
    assert.equal(row().updated,before.updated);
  }
  assert.equal(row().revision,before.revision+3);
});

test('rating an earlier answer preserves a pending task, its retry and its eventual reply',async t=>{
  const {post,threads,tool,listener}=fixture(t);
  await post(comment);
  const latest=async ()=>(await threads())[0];
  await tool('reply_to_comment',{project:'alpha',...cursor(await latest()),text:'初次答复'});
  const first=await latest();
  const react={action:'react',thread:first.id,message:first.messages.at(-1).id,reaction:'down'};
  await post({...urgent,...cursor(first),action:'reply'});
  const queued=await latest();
  await post(react);
  assert.deepEqual((await latest()).instant,queued.instant);
  const {job}=await (await listener()).json();
  await listener({...job,action:'error',code:'busy'});
  await post({...react,reaction:'up'});
  assert.equal((await (await listener({...job,action:'retryBound'})).json()).requeued,1);
  const retried = (await (await listener()).json()).job;
  assert.ok(retried.startedAt >= job.startedAt);
  assert.deepEqual({...retried,startedAt:job.startedAt},job);
  await post({...react,reaction:'down'});
  await tool('reply_to_comment',{project:'alpha',...cursor(queued),text:'即时答复',instant:true});
  const result=await latest();
  assert.equal(result.status,'open');
  assert.equal(result.messages.length,4);
  assert.equal(result.messages[1].reaction,'down');
  assert.equal(result.messages[3].replyTo,job.message);
});

test('a verified binding retries only the exact busy message once and preserves its audio', async t => {
  const {post,threads,listener,tool,files}=fixture(t);
  await post({...urgent,audio:new File([wav],'v.wav',{type:'audio/wav'})});
  const {job}=await (await listener()).json();
  assert.ok((await listener({...job,action:'error',code:'busy'})).ok);
  const first=(await threads())[0];
  assert.equal(first.instant.error,'来源会话尚未绑定评审侧聊，绑定后会自动重试。');
  const retry={action:'retryBound',...job};
  assert.equal((await listener(retry,'wrong')).status,403);
  for (const bad of [{source:''},{thread:undefined},{message:null},{message:'invalid'}]) {
    assert.equal((await listener({...retry,...bad})).status,400);
  }
  for (const unrelated of [{project:'beta'},{source:fork},{message:fork},{thread:fork}]) {
    assert.deepEqual(await (await listener({...retry,...unrelated})).json(),{ok:true,requeued:0});
  }
  const attempts=await Promise.all([listener(retry),listener(retry)]);
  assert.deepEqual((await Promise.all(attempts.map(r=>r.json()))).map(r=>r.requeued).sort(),[0,1]);
  const queued=(await threads())[0];
  assert.equal(queued.instant.state,'queued');
  assert.deepEqual(queued.messages,first.messages);
  assert.equal(files.size,1);
  const retried = (await (await listener()).json()).job;
  assert.ok(retried.startedAt >= job.startedAt);
  assert.deepEqual({...retried,startedAt:job.startedAt},job);
  assert.equal((await (await listener(retry)).json()).requeued,0);
  await tool('reply_to_comment',{project:job.project,thread:job.thread,last:job.message,text:'已恢复',transcript:'录音',instant:true});
  assert.equal((await (await listener(retry)).json()).requeued,0);
  assert.equal((await threads())[0].messages.length,2);
});

test('bulk binding retry excludes superseded, closed, older and unrelated errors', async t => {
  const {post,listener,db}=fixture(t);
  const oldBusy='原会话正被占用。请在来源会话中准备专用侧聊后重试。';
  const failOne=async (error=oldBusy,from=source,project='alpha')=>{
    await post({...urgent,source:from},project);
    const {job}=await (await listener()).json();
    assert.ok((await listener({...job,action:'error',error})).ok);
    return job;
  };
  const legacy=await failOne();
  const fresh=await failOne();
  await failOne(oldBusy,source,'beta');
  await failOne(oldBusy,fork);
  await failOne(oldBusy+' 不匹配');
  const superseded=await failOne();
  await post({action:'reply',thread:superseded.thread,last:superseded.message,text:'后续问题'});
  for (const [path,value] of [['$.status','closed'],['$.messages[#-1].created',new Date(Date.now()-86401000).toISOString()],
    ['$.messages[#-1].role','codex'],['$.instant.message',fork]]) {
    const bad=await failOne();
    db.prepare('UPDATE threads SET document=json_set(document,?,?) WHERE id=?').run(path,value,bad.thread);
  }
  const retry={action:'retryBound',source,project:'alpha'};
  assert.deepEqual(await (await listener(retry)).json(),{ok:true,requeued:2});
  assert.deepEqual(await (await listener(retry)).json(),{ok:true,requeued:0});
  const claimed=[];
  for (let i=0;i<2;i++) claimed.push((await (await listener()).json()).job.message);
  assert.deepEqual(claimed.sort(),[legacy.message,fresh.message].sort());
  assert.deepEqual(await (await listener()).json(),{job:null});
});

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
  assert.deepEqual(job, {project:'alpha',thread:first.id,message:msg,source,totalParts:0,startedAt:(await latest()).instant.startedAt});
  assert.ok(Number.isSafeInteger(job.startedAt));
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

test('no source never dispatches, close cancels all work and reopen never revives it', async t => {
  const { post, threads, listener, tool } = fixture(t);
  const latest = async () => (await threads())[0];
  await post({...urgent,source:'untrusted'});
  assert.equal((await latest()).instant.state,'error');
  assert.equal((await latest()).messages[0].text,urgent.text);
  assert.equal((await (await listener()).json()).job,null);
  const resend = async () => post({action:'reply',...cursor(await latest()),instant:'1',source,text:'问题'});
  await resend();
  const {job}=await (await listener()).json();
  await resend();
  const old=cursor(await latest());
  await post({action:'close',...old});
  assert.equal((await latest()).instant,undefined);
  await post({action:'reopen',...old});
  assert.equal((await (await listener()).json()).job,null);
  assert.deepEqual(await (await listener({...job,action:'status'})).json(),{running:false});
  assert.equal((await listener({...job,action:'progress',stage:'thinking'})).status,409);
  assert.equal((await listener({...job,action:'error',error:'迟到'})).status,409);
  await tool('reply_to_comment',{project:'alpha',thread:job.thread,last:job.message,instant:true,text:'迟到'},true);
});

test('long voice jobs report progress without expiring or invalidating concurrent comments', async t=>{
  const {post,threads,listener,tool,db,BUCKET}=fixture(t);
  const voice=new File([wav],'a.wav',{type:'audio/wav'});
  const latest=async ()=>(await threads())[0];
  const now=t.mock.method(Date,'now',()=>1700000000000);
  await post({...urgent,audio:voice,pcm:new File([new Uint8Array(378*24000)],'copy.pcm')});
  db.exec("UPDATE threads SET document=json_set(document,'$.instant.expires',0)");
  now.mock.mockImplementation(()=>1700003600000);
  const {job}=await (await listener()).json();
  assert.equal(job.totalParts,16);
  assert.equal(job.startedAt,Date.now());
  const progress=partsDone=>listener({...job,action:'progress',stage:'listening',partsDone});
  for (const done of [-1,17,1.5]) assert.equal((await progress(done)).status,400);
  assert.equal((await listener({...job,action:'progress',stage:'arbitrary'})).status,400);
  assert.equal((await listener({...job,action:'progress',message:fork,stage:'thinking'})).status,409);
  assert.ok((await progress(14)).ok);
  now.mock.mockImplementation(()=>1700010800000);
  assert.ok((await progress(12)).ok);
  const original=(await latest()).instant;
  assert.equal(original.stage,'listening');
  assert.equal(original.partsDone,14);
  assert.equal(original.totalParts,16);
  assert.deepEqual(await (await listener({...job,action:'status'})).json(),{running:true});
  const put=BUCKET.put;
  BUCKET.put=async (...args)=>{assert.ok((await progress(15)).ok);return put(...args)};
  await post({action:'reply',...cursor(await latest()),text:'普通追问',audio:voice});
  assert.equal((await latest()).instant.partsDone,15);
  assert.ok((await progress(16)).ok);
  for(const stage of ['thinking','writing']) {
    assert.ok((await listener({...job,action:'progress',stage})).ok);
    assert.equal((await latest()).instant.stage,stage);
    assert.equal((await latest()).instant.partsDone,16);
  }
  const reply={project:'alpha',thread:job.thread,last:job.message,instant:true,text:'第一段回答'};
  await tool('reply_to_comment',reply,true);
  await tool('reply_to_comment',{...reply,transcript:'长录音的转写'});
  const after=await latest();
  assert.equal(after.messages.at(-1).replyTo,job.message);
  assert.equal(after.instant,undefined);
  assert.deepEqual(JSON.parse((await tool('list_open_reviews',{project:'alpha'}))[0].text)[0].audio,[after.messages[1].id]);
});

test('follow-ups queue before and during execution, each answer targets its own message exactly once',async t=>{
  const {post,threads,listener,tool}=fixture(t);
  const latest=async ()=>(await threads())[0];
  const send=async (text,src,voice=false)=>{
    const item={action:'reply',...cursor(await latest()),text,source:src,instant:'1'};
    if(voice)item.audio=new File([wav],'v.wav',{type:'audio/wav'});
    await post(item);
    return (await latest()).messages.at(-1).id;
  };
  await post(urgent);
  const original=cursor(await latest());
  const second=await send('第二条',fork,true);
  const claim=async ()=>(await (await listener()).json()).job;
  const first=await claim();
  assert.equal(first.message,original.last);
  const third=await send('第三条',source);
  assert.equal((await latest()).instant.waiting,2);
  assert.equal(await claim(),null);
  const a={project:'alpha',...original,text:'答复一'};
  await tool('reply_to_comment',a,true);
  const firstReply={...a,instant:true};
  const ack=JSON.parse((await tool('reply_to_comment',firstReply))[0].text);
  assert.equal((await latest()).instant.message,second);
  assert.equal((await latest()).instant.waiting,1);
  const next=await claim();
  assert.equal(next.message,second);
  assert.equal(next.source,fork);
  assert.equal(next.totalParts,1);
  await tool('reply_to_comment',{...firstReply,last:second,text:'答复二'},true);
  await tool('reply_to_comment',{...firstReply,last:second,text:'答复二',transcript:'语音二'});
  assert.equal((await claim()).message,third);
  assert.equal(JSON.parse((await tool('reply_to_comment',firstReply))[0].text).last,ack.last);
  await tool('reply_to_comment',{...firstReply,text:'重复提交不同内容'},true);
  await tool('reply_to_comment',{...firstReply,last:third,text:'答复三'});
  const after=await latest();
  assert.equal(after.instant,undefined);
  assert.equal(await claim(),null);
  assert.deepEqual(after.messages.filter(m=>m.instant).map(m=>m.replyTo),[original.last,second,third]);
});

test('claim skips occupied sources for this project, checking the queued message instead of the latest',async t=>{
  const {post,threads,listener}=fixture(t);
  const claim=async exclude=>(await (await listener({action:'claim',exclude})).json()).job;
  await post(urgent);
  const [original]=await threads();
  await post({action:'reply',...cursor(original),source:fork,instant:'1',text:'不同来源的最新追问'});
  await post(urgent,'beta');
  await post({...urgent,source:fork});
  const blocked=['alpha:'+source];
  const ready=[await claim(blocked),await claim(blocked)];
  assert.deepEqual(ready.map(j=>j.project+':'+j.source).sort(),['alpha:'+fork,'beta:'+source]);
  assert.equal(await claim(blocked),null);
  assert.equal((await claim()).message,original.messages[0].id);
  assert.equal((await listener({action:'claim',exclude:Array(4).fill('bad')})).status,400);
});

test('a failed job records its reason and does not block the next message',async t=>{
  const {post,threads,listener}=fixture(t);
  await post(urgent);
  const {job}=await (await listener()).json();
  await post({action:'reply',thread:job.thread,last:job.message,instant:'1',source:fork,text:'下一条'});
  const error='侧聊的本轮任务已中断。';
  assert.ok((await listener({...job,action:'error',error})).ok);
  const [thread]=await threads();
  assert.equal(thread.messages[0].instantError,error);
  assert.equal(thread.instant.state,'queued');
  const next=(await (await listener()).json()).job;
  assert.equal(next.message,thread.messages[1].id);
  assert.equal(next.source,fork);
  assert.equal((await listener({...job,action:'error',error})).status,409);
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

test('desk defaults to open threads, treats replies as messages and keeps closed history reachable', async t => {
  const {request,post,threads,tool}=fixture(t);
  const page=async()=> (await request('/',{headers:{'oai-authenticated-user-id':'owner'}})).text();
  await post(comment);
  const [one]=await threads();
  await tool('reply_to_comment',{project:'alpha',...cursor(one),text:'已回复，仍需用户确认'});
  await post({...comment,text:'另一条讨论'});
  const two=(await threads()).find(item=>item.id!==one.id);
  await post({action:'close',...cursor(two)});
  const first=await page();
  assert.match(first,/data-filter="open" aria-pressed="true">未关闭 <em>1<\/em>/);
  assert.match(first,/data-filter="all" aria-pressed="false">全部 <em hidden>2<\/em>/);
  assert.match(first,/data-filter="closed" aria-pressed="false">已关闭 <em hidden>1<\/em>/);
  assert.match(first,/data-state="closed" hidden href="[^"]*review=/);
  assert.match(first,/data-state="open" href="[^"]*review=/);
  const latest=(await threads()).find(item=>item.id===one.id);
  await post({action:'close',...cursor(latest)});
  assert.match(await page(),/data-filter="open" aria-pressed="true">未关闭 <em>0<\/em>/);
  await post({action:'reopen',...cursor(latest)});
  assert.match(await page(),/data-filter="open" aria-pressed="true">未关闭 <em>1<\/em>/);
});
