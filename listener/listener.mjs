import {request} from './service.mjs'
import {setTimeout as wait} from 'node:timers/promises'
import {answer} from './side_chat.mjs'

const once=process.argv.includes('--once')
let interval=3000
do {
  try {
    const {job}=await request({action:'claim'})
    interval=3000
    if(job) {
      try {
        const id=await answer(job)
        if(once) console.log('Verified side chat:',id)
      } catch(e) {
        const error=/^(Codex |原|评审|侧聊|此来源|没有取得|未能|未收到|需要交互)/.test(e.message)
          ? e.message : '无法创建或使用原生侧聊，请检查本机 Codex。'
        await request({action:'error',project:job.project,thread:job.thread,message:job.message,error,code:e.code==='BUSY'?'busy':undefined})
        if(once){console.error(error, e.name);process.exitCode=1}
      }
    } else if(once) console.log('Connected, queue empty')
  } catch(e) {
    interval=Math.min(60000, interval*2)
    if(once){console.error(e.cause?.code || e.message.slice(0,60));process.exitCode=1}
  }
  if(!once) await wait(interval)
} while(!once)
