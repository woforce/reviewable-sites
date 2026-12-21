import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {assertSide, openSide, progressFor, followDesktop} from './side_chat.mjs'

const job = {project:'demo', thread:randomUUID(), source:randomUUID()}
const parent = id => ({id, historyMode:'paginated', ephemeral:false})
const side = (source, id=randomUUID()) => ({
  id, attachedToThreadId:source, forkedFromId:source, ephemeral:false, threadSource:'tui_side_chat'
})
const busy = () => { throw Object.assign(Error('active writer'), {code:'BUSY'}) }

async function tempDir(t) {
  const path = await mkdtemp(join(tmpdir(),'review_side_'))
  t.after(() => rm(path,{recursive:true,force:true}))
  return path
}

test('only a persistent side chat attached to the expected source is valid', () => {
  const s = side(job.source)
  for (const threadSource of ['user','tui_side_chat'])
    assertSide({...s,threadSource},job.source,s.id)
  for (const patch of [
    {attachedToThreadId:null}, {attachedToThreadId:randomUUID()}, {forkedFromId:randomUUID()},
    {threadSource:'subagent'}, {ephemeral:true}, {id:randomUUID()}
  ]) assert.throws(()=>assertSide({...s,...patch},job.source,s.id))
  assert.throws(()=>assertSide(side(job.source,job.source),job.source,job.source))
})

test('reuse is scoped by project, discussion and source, including ordinary source forks', async t => {
  const dir = await tempDir(t)
  const sides = new Map()
  const call = async (method,p) => {
    if (method==='thread/read') return {thread:sides.get(p.threadId) ?? {...parent(p.threadId),forkedFromId:p.threadId===job.source ? null : job.source}}
    if (method==='thread/resume') return {thread:sides.get(p.threadId)}
    assert.equal(method,'thread/fork')
    assert.equal(p.attachToSource,true)
    assert.equal(p.threadSource,'tui_side_chat')
    assert.equal(p.ephemeral,false)
    const thread = side(p.threadId)
    sides.set(thread.id,thread)
    return {thread}
  }
  for (const input of [job,{...job,source:randomUUID()},{...job,project:'other'},{...job,thread:randomUUID()}]) {
    const first = await openSide(call,input,dir)
    assert.equal(sides.get(first.threadId).attachedToThreadId,input.source)
    assert.deepEqual(await openSide(call,input,dir),first)
  }
  assert.equal(sides.size,4)
})

test('a busy source cannot fall back, and a detached readback is never cached', async t => {
  const dir = await tempDir(t)
  const s = side(job.source)
  const calls = []
  const call = async (method,p) => {
    calls.push(method)
    if (method==='thread/read') return {thread:p.threadId===job.source ? parent(job.source) : {...s,attachedToThreadId:null}}
    if (calls.length===2) busy()
    return {thread:s}
  }
  await assert.rejects(openSide(call,job,dir),{code:'BUSY'})
  assert.deepEqual(calls,['thread/read','thread/fork'])
  await assert.rejects(openSide(call,job,dir),/归属/)
  await assert.rejects(openSide(call,job,dir),/归属/)
  assert.deepEqual(calls.slice(2),Array(2).fill(['thread/read','thread/fork','thread/read']).flat())
})

test('a busy bound side may only return its own verified queue destination', async t => {
  const dir = await tempDir(t)
  const s = {...side(job.source),threadSource:'user'}
  await writeFile(join(dir,job.project+'_desktop_'+job.source),s.id)
  const calls = []
  const call = async (method,p) => {
    calls.push([method,p.threadId])
    if (method==='thread/read') return {thread:p.threadId===job.source ? parent(job.source) : s}
    busy()
  }
  assert.deepEqual(await openSide(call,job,dir),{threadId:s.id,ownedByDesktop:true})
  assert.deepEqual(calls,[['thread/read',job.source],['thread/read',s.id],['thread/resume',s.id]])
  s.attachedToThreadId=randomUUID()
  await assert.rejects(openSide(call,job,dir),/归属/)
  assert.deepEqual(calls.slice(3),[['thread/read',job.source],['thread/read',s.id]])
})

test('reject malformed entry IDs and ineligible parents before any creation', async t => {
  const dir = await tempDir(t)
  let reads=0
  const call = async () => { reads++; return {thread:side(randomUUID(),job.source)} }
  for (const patch of [{source:'../other'},{thread:'invalid'},{project:'../other'}])
    await assert.rejects(openSide(call,{...job,...patch},dir))
  assert.equal(reads,0)
  await assert.rejects(openSide(call,job,dir))
  assert.equal(reads,1)
})

test('progress uses distinct successful audio parts for this message and no private content', async () => {
  const updates=[]
  const progress=progressFor({message:'m',totalParts:2},async item=>updates.push(item))
  const part=(n,status='completed',message='m')=>progress({type:'mcpToolCall', tool:'review_desk.listen_to_comment',
    arguments:{message,part:n},status,result:'not for the UI'})
  progress({type:'userMessage',text:'not for the UI'})
  part(1,'failed')
  part(1,'completed','other')
  part(1)
  part(1)
  part(2)
  progress({type:'agentMessage',phase:'commentary'})
  progress({type:'agentMessage',phase:'final_answer'})
  await new Promise(done=>setImmediate(done))
  assert.deepEqual(updates,[
    {stage:'listening',partsDone:0},{stage:'listening',partsDone:1},
    {stage:'thinking',partsDone:2},{stage:'writing',partsDone:2}
  ])
})

test('desktop monitoring waits for the matching turn and requires a confirmed end',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const item={type:'userMessage',clientId:'m'}
  const data=[{status:'completed',completedAt:12,items:[{...item,clientId:'other'}]},
    {status:'interrupted',completedAt:null,items:[item]}]
  const client={async call(method,{threadId,itemsView}) {
    assert.deepEqual([method,threadId,itemsView],['thread/turns/list','side','full'])
    return {data}
  }}
  const seen=[]
  const done=followDesktop(client,'side',{message:'m'},item=>seen.push(item),async()=>true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(seen,[item])
  data[1].completedAt=13
  t.mock.timers.tick(4000)
  await assert.rejects(done,/中断/)
  await followDesktop(client,'side',{message:'m'},()=>assert.fail('should not read closed job'),async()=>false)
})

test('a finished desktop turn is not a successful reply when the write failed',async()=>{
  const data=[{status:'completed',completedAt:123,items:[
    {type:'userMessage',clientId:'m'},
    {type:'mcpToolCall',tool:'review_desk.reply_to_comment',status:'failed'}
  ]}]
  const client={call:async()=>({data})}
  await assert.rejects(followDesktop(client,'side',{message:'m'},()=>{},async()=>true),/回帖失败/)
})
