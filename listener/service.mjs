import {execFileSync} from 'node:child_process'

const secret=execFileSync('/usr/bin/security', ['find-generic-password','-a','review-desk','-s','local.reviewable-sites.listener','-w'])
const {token,key}=JSON.parse(Buffer.from(secret.toString().trim(),'base64').toString())

export async function request(data) {
  const res=await fetch('https://review-desk.example.invalid/listener',{
    method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json','OAI-Sites-Authorization':'Bearer '+token,'X-Listener-Key':key},
    body:JSON.stringify(data)
  })
  if(!res.ok) throw Error('HTTP '+res.status)
  return res.json()
}
