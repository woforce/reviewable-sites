// Browser logic only. The content site owns rendering, events and navigation.
const endpoint = '/api/reviews'

async function request(body) {
  const response = await fetch(endpoint, {
    method: body ? 'POST' : 'GET', body, cache: 'no-store', mode: 'same-origin', redirect: 'error'
  })
  const result = await response.json()
  if (!response.ok || result.error) {
    throw Object.assign(new Error(result.error || '评审请求失败'), {status: response.status})
  }
  return result
}

export async function listThreads() {
  return (await request()).threads
}

export function setReaction(threadId, messageId, reaction) {
  if (!['up','down',null].includes(reaction)) throw new Error('无效的回复评价')
  const body = new FormData()
  body.set('action', 'react')
  body.set('thread', threadId)
  body.set('message', messageId)
  body.set('reaction', reaction ?? '')
  return request(body)
}

export function instantLabel(thread) {
  const job = thread?.instant
  if (!job) return ''
  if (job.state === 'error') return job.error || '即时回复失败，原留言已保留。'
  let label = '正在等待即时回复'
  if (job.state === 'running') {
    label = '正在分析'
    if (job.stage === 'writing') label = '正在生成回复'
    else if (job.totalParts && (job.partsDone || 0) < job.totalParts)
      label = '正在听取录音 · ' + (job.partsDone || 0) + '/' + job.totalParts
    if (job.startedAt) {
      const seconds = Math.max(0, Math.floor((Date.now() - job.startedAt) / 1000))
      label += ' · 已运行 ' + Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
    }
  }
  if (job.waiting) label += ' · 另有 ' + job.waiting + ' 条追问等待中'
  return label
}

// A failed refresh says nothing about the state of a Codex turn.
export function watchInstant(threadId, onChange, onProgress) {
  let stopped = false
  async function check() {
    let threads
    try { threads = await listThreads() } catch { threads = null }
    if (stopped) return
    if (threads) {
      const job = threads.find(t => t.id === threadId)?.instant
      if (!job || job.state === 'error') return onChange(threads)
      onProgress?.(threads)
    }
    if (!stopped) timer = setTimeout(check, threads ? 3000 : 6000)
  }
  let timer = setTimeout(check, 1500)
  return () => { stopped = true; clearTimeout(timer) }
}

export function linkedThread(threads) {
  const id = new URL(location.href).searchParams.get('review')
  return threads.find(t => t.id === id) ?? null
}

export function audioUrl(message) {
  return message.hasAudio ? endpoint + '?audio=' + encodeURIComponent(message.id) : null
}

// Use the snapshot the reviewer actually saw. Never advance "last" on a conflict.
export async function submitReview(action, {anchor, thread, text = '', audio, instant = false}) {
  const body = new FormData()
  body.set('action', action)
  if (action === 'new') {
    if (!anchor) throw new Error('缺少评审位置')
    body.set('anchor', JSON.stringify(anchor))
  } else {
    body.set('thread', thread.id)
    body.set('last', thread.messages.at(-1).id)
  }
  if (action === 'new' || action === 'reply') {
    if (!text.trim() && !audio) throw new Error('需要文字或录音')
    if (text.trim().length > 5000) throw new Error('评论超过 5000 字')
    // Each browser tab has its own origin chat, even when two forks view the same site.
    const source = new URL(location.href).searchParams.get('codex_thread')
    if (source) body.set('source', source)
    if (instant) body.set('instant', '1')
    body.set('text', text.trim())
    if (audio) {
      body.set('pcm', await validateAudio(audio))
      body.set('audio', audio)
    }
  }
  return request(body)
}

// Pass the site's actual text container. No prescribed tags, classes or data attributes.
function indexText(root) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const parts = []
  let text = ''
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.length || n.parentElement.closest('button,script,style,[data-review-ignore]')) continue
    parts.push({n, start: text.length, end: text.length + n.length})
    text += n.data
  }
  return {text, parts}
}

export function createAnchor(root, {block, title = block, version}, range = null) {
  const anchor = {block, title, version: String(version), quote: '', prefix: '', suffix: '', start: 0, end: 0}
  if (!range) return anchor
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null
  const {text, parts} = indexText(root)
  const hits = parts.filter(p => range.intersectsNode(p.n))
  if (!hits.length) return null
  const first = hits[0], last = hits.at(-1)
  const left = first.start + (range.startContainer === first.n ? range.startOffset : 0)
  const right = range.endContainer === last.n ? last.start + range.endOffset : last.end
  const raw = text.slice(left, right)
  const quote = raw.trim()
  if (!quote) return null
  if (quote.length > 3000) throw new Error('选中文字超过 3000 字')
  const start = left + raw.length - raw.trimStart().length, end = start + quote.length
  return {...anchor, start, end, quote, prefix: text.slice(Math.max(0, start - 56), start), suffix: text.slice(end, end + 56)}
}

// When an edit makes a quote ambiguous, preserve the original instead of guessing.
export function locateAnchor(root, anchor, version) {
  const {quote, prefix, suffix, start, end} = anchor
  if (!root || !quote) return null
  const {text, parts} = indexText(root)
  let i = text.indexOf(quote)
  if (i < 0) return null
  if (text.indexOf(quote, i + 1) >= 0) {
    if (anchor.version === String(version) && text.slice(start, end) === quote &&
        text.slice(0, start).endsWith(prefix) && text.slice(end).startsWith(suffix)) {
      i = start
    } else {
      const context = prefix + quote + suffix, pos = text.indexOf(context)
      if (pos < 0 || text.indexOf(context, pos + 1) >= 0) return null
      i = pos + prefix.length
    }
  }
  const left = parts.find(p => p.end > i)
  const right = parts.find(p => p.end >= i + quote.length)
  const range = root.ownerDocument.createRange()
  range.setStart(left.n, i - left.start)
  range.setEnd(right.n, i + quote.length - right.start)
  return range
}

const maxSeconds = 600
const sampleRate = 12000
const formats = new Set(['audio/webm', 'audio/mp4', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/aac', 'audio/mpeg', 'audio/x-m4a'])
const previews = new WeakMap()

// Keep the source file untouched. Review Desk wraps these mono samples in timed WAV chunks.
export async function validateAudio(file) {
  if (previews.has(file)) return previews.get(file)
  if (!file?.size || file.size > 12 * 1024 * 1024) throw new Error('录音不能为空或超过 12 MiB')
  if (!formats.has(file.type.split(';')[0])) throw new Error('不支持此音频格式')
  let decoded
  try {
    const context = new OfflineAudioContext(1, 1, sampleRate)
    decoded = await context.decodeAudioData(await file.arrayBuffer())
  } catch {
    throw new Error('浏览器无法解码这段录音，请重新录制或上传可播放的 WAV 文件。')
  }
  if (!decoded.length || decoded.sampleRate !== sampleRate) throw new Error('无法读取录音采样，请更换音频文件。')
  if (decoded.length > maxSeconds * sampleRate) throw new Error('录音超过 10 分钟')
  const channels = Array.from({length: decoded.numberOfChannels}, (_, i) => decoded.getChannelData(i))
  const pcm = new DataView(new ArrayBuffer(decoded.length * 2))
  for (let i = 0; i < decoded.length; i++) {
    let sum = 0
    for (const channel of channels) sum += channel[i]
    const value = Math.round(sum * 32768 / channels.length)
    pcm.setInt16(i * 2, Math.max(-32768, Math.min(32767, value)), true)
  }
  const preview = new File([pcm], 'preview.pcm', {type:'application/octet-stream'})
  previews.set(file, preview)
  return preview
}

export async function startRecording() {
  if (!globalThis.MediaRecorder || !navigator.mediaDevices?.getUserMedia) throw new Error('当前浏览器无法录音')
  const stream = await navigator.mediaDevices.getUserMedia({audio:true})
  const release = () => stream.getTracks().forEach(track => track.stop())
  let media
  try {
    media = new MediaRecorder(stream, {audioBitsPerSecond:48000})
    media.start(1000)
  } catch (error) {
    release()
    throw error
  }
  const chunks = []
  const result = new Promise((resolve, reject) => {
    media.ondataavailable = e => { if (e.data.size) chunks.push(e.data) }
    media.onerror = e => reject(e.error)
    media.onstop = () => {
      const type = (chunks[0]?.type || media.mimeType).split(';')[0]
      const ext = type === 'audio/mp4' ? 'm4a' : type.split('/')[1]
      const file = new File(chunks, 'voice.' + ext, {type})
      if (!file.size) reject(new Error('未录到声音'))
      else resolve(file)
    }
  }).finally(() => {
    clearTimeout(timer)
    release()
  })
  function stop() {
    if (media.state !== 'inactive') media.stop()
    return result
  }
  // Leave a little room for browser scheduling and the final encoded frame.
  const timer = setTimeout(stop, maxSeconds * 1000 - 250)
  return {stop, result}
}
