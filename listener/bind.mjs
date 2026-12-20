import {bindDesktop} from './side_chat.mjs'

const [project,side]=process.argv.slice(2)
const id=await bindDesktop(project,process.env.CODEX_THREAD_ID,side)
console.log(id || 'NOT_BOUND')
