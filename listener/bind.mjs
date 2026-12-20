import {bindDesktop} from './side_chat.mjs'

const [project,side]=process.argv.slice(2)
const source=process.env.CODEX_THREAD_ID
const id=await bindDesktop(project,source,side)
if (id) {
  const {request}=await import('./service.mjs')
  const {requeued}=await request({action:'retryBound',project,source})
  if (requeued) console.error('已重试 '+requeued+' 条因会话占用而失败的即时请求。')
}
console.log(id || 'NOT_BOUND')
