import test from 'node:test';
import assert from 'node:assert/strict';
import { instantLabel, linkedThread, setReaction, submitReview, validateAudio, watchInstant } from './skills/reviewable-sites/assets/review_core.js';

test('set, change or clear feedback on one reply without submitting a message', async t => {
  const sent = [];
  t.mock.method(globalThis,'fetch',async (url,{body})=>{
    assert.equal(url,'/api/reviews');
    sent.push(Object.fromEntries(body));
    return Response.json({ok:true,reaction:body.get('reaction')||null});
  });
  for (const reaction of ['up','down',null]) {
    assert.equal((await setReaction('t','m',reaction)).reaction,reaction);
  }
  assert.throws(()=>setReaction('t','m','other'));
  assert.deepEqual(sent,['up','down',''].map(reaction=>({action:'react',thread:'t',message:'m',reaction})));
});

test('voice retains original bytes and sends cached 12 kHz mono PCM16LE with comments and replies', async t => {
  const audio = new File([Uint8Array.of(1,2,3)], 'voice.webm', {type:'audio/webm;codecs=opus'});
  const channels = [Float32Array.of(1,-1,0.25,1), Float32Array.of(1,-1,0.75,-1)];
  let decodes = 0;
  globalThis.OfflineAudioContext = class {
    constructor(n, length, sampleRate) { this.sampleRate = sampleRate; }
    async decodeAudioData() {
      decodes++;
      return {sampleRate:this.sampleRate, length:4, numberOfChannels:2, getChannelData:i=>channels[i]};
    }
  };
  globalThis.location = {href:'https://guide.example.org/'};
  t.after(() => { delete globalThis.OfflineAudioContext; delete globalThis.location; });
  const send = t.mock.method(globalThis, 'fetch', async (url, {body}) => {
    const pcm = body.get('pcm');
    assert.equal(pcm.name,'preview.pcm');
    assert.equal(pcm.type,'application/octet-stream');
    assert.deepEqual([...await pcm.bytes()], [255,127,0,128,0,64,0,0]);
    assert.deepEqual(await body.get('audio').bytes(),await audio.bytes());
    assert.equal(body.get('audio').type,audio.type);
    return Response.json({ok:true});
  });
  await validateAudio(audio);
  await submitReview('new',{anchor:{block:'a'},audio});
  await submitReview('reply',{thread:{id:'a',messages:[{id:'m'}]},audio});
  assert.equal(decodes,1);
  assert.equal(send.mock.callCount(),2);
});

test('reject an undecodable or overlong recording before sending and preserve the draft', async t => {
  globalThis.location = {href:'https://guide.example.org/'};
  globalThis.OfflineAudioContext = class {
    async decodeAudioData(buffer) {
      if (buffer.byteLength === 1) throw Error('invalid audio');
      return {sampleRate:12000, length:7200001};
    }
  };
  t.after(() => { delete globalThis.OfflineAudioContext; delete globalThis.location; });
  t.mock.method(globalThis,'fetch',()=>assert.fail('bad audio sent'));
  for (const [data,error] of [['x',/无法解码/],['xx',/超过 10 分钟/]]) {
    const audio = new File([data],'voice.mp4',{type:'audio/mp4'});
    const draft = {anchor:{block:'a'},text:'保留文字',audio};
    await assert.rejects(submitReview('new',draft),error);
    assert.equal(draft.text,'保留文字');
    assert.equal(draft.audio,audio);
  }
});

test('each message uses its own tab URL and checkbox without changing the review link', async t => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  const base = 'https://guide.example.org/?review=r&mode=detail';
  const tabs = [a, b, a, null].map(id => base + (id ? '&codex_thread=' + id : '') + '#selection');
  const thread = { id: 'r', messages: [{ id: 'm', source: a }] };
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    assert.equal(url, '/api/reviews');
    assert.equal(method, 'POST');
    sent.push([body.get('source'), body.get('instant')]);
    return Response.json({ ok: true });
  });
  t.after(() => { delete globalThis.location; });
  for (const [i, href] of tabs.entries()) {
    globalThis.location = { href };
    assert.equal(linkedThread([thread]), thread);
    const draft = { thread, text: '请解释', anchor: { block: 'example' } };
    if (i !== 2) draft.instant = true;
    await submitReview(i === 0 ? 'new' : 'reply', draft);
    assert.equal(location.href, href);
  }
  assert.deepEqual(sent, [[a, '1'], [b, '1'], [a, null], [null, '1']]);
});

test('watch after reload returns fresh threads once and stops on completion or error', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout', () => 1);
  const updates = [];
  const done = [{ id: 'r', status: 'open', messages: [{ role: 'codex' }] }];
  const error = [{ id: 'r', instant: { state: 'error', error: '未能创建侧聊' } }];
  const responses = [[{ id: 'r', instant: { state: 'running' } }], done, error];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ threads: responses.shift() }));
  const tick = () => schedule.mock.calls.at(-1).arguments[0]();
  watchInstant('r', threads => updates.push(threads));
  await tick();
  assert.deepEqual(updates, []);
  await tick();
  assert.equal(schedule.mock.callCount(), 2);
  watchInstant('r', threads => updates.push(threads));
  await tick();
  assert.deepEqual(updates, [done, error]);
  assert.equal(schedule.mock.callCount(), 3);
});

test('stopping a watcher ignores an in-flight refresh and schedules no more work', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout', () => 1);
  t.mock.method(globalThis, 'clearTimeout', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({ threads: [] }));
  const stop = watchInstant('r', () => assert.fail('late callback'));
  const refresh = schedule.mock.calls[0].arguments[0]();
  stop();
  await refresh;
  assert.equal(clearTimeout.mock.callCount(), 1);
  assert.equal(schedule.mock.callCount(), 1);
});

test('the browser keeps watching long tasks through a failed refresh and a queued follow-up', async t=>{
  const clock=t.mock.method(Date,'now',()=>1000)
  const schedule=t.mock.method(globalThis,'setTimeout',()=>1)
  const first={id:'r',instant:{state:'running',startedAt:1000,totalParts:16,partsDone:14,waiting:1}}
  const next={id:'r',instant:{state:'running',stage:'writing',startedAt:550000}}
  const finished={id:'r',status:'open'}
  const results=[null,first,next,finished]
  t.mock.method(globalThis,'fetch',async()=>{
    const item=results.shift()
    if(!item)throw Error('offline')
    return Response.json({threads:[item]})
  })
  const updates=[]
  watchInstant('r',rows=>updates.push(rows[0]),rows=>updates.push(instantLabel(rows[0])))
  clock.mock.mockImplementation(()=>601000)
  for(let i=0;i<4;i++)await schedule.mock.calls.at(-1).arguments[0]()
  assert.match(updates[0],/14\/16.*10 分.*1 条追问/)
  assert.match(updates[1],/正在生成回复/)
  assert.deepEqual(updates[2],finished)
  assert.equal(schedule.mock.callCount(),4)
})
