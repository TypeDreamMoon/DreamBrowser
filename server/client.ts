import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { BrowserError, type Args, type Result } from '../shared/types.js'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const unavailable = () => new BrowserError('DISCONNECTED', '本地浏览器连接已断开。请检查扩展侧边栏，操作不会自动重试。')
const badReply = () => new BrowserError('INVALID_RESPONSE', '浏览器返回了无效消息。')

function pipePath(profileId: string) {
  if (!uuid.test(profileId)) throw new BrowserError('INVALID_PROFILE', '个人资料编号无效。')
  return '\\\\.\\pipe\\dreambrowser-v1-' + profileId
}

function isLive(profileId: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(pipePath(profileId))
    const finish = (alive: boolean) => { socket.destroy(); resolve(alive) }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(1250, () => finish(false))
  })
}

export async function profiles(): Promise<{profileId: string, label: string}[]> {
  const dir = process.env.DREAMBROWSER_RUN_DIR ||
    (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'DreamBrowser', 'run'))
  if (!dir || !isAbsolute(dir) || /^[/\\]{2}/.test(dir)) return []
  try {
    if (!(await lstat(dir)).isDirectory()) return []
    const files = (await readdir(dir, { withFileTypes: true })).filter(f =>
      f.isFile() && f.name.endsWith('.json') && uuid.test(f.name.slice(0, -5)))
    const found = await Promise.all(files.slice(0, 64).map(async f => {
      try {
        const file = join(dir, f.name)
        const info = await lstat(file)
        if (!info.isFile() || info.size > 4096) return
        const { version, profileId, label, pid } = JSON.parse(await readFile(file, 'utf8'))
        if (version !== 1 || profileId !== f.name.slice(0, -5) || !Number.isSafeInteger(pid) ||
            typeof label !== 'string' || label.length > 128 || /[\x00-\x1f]/.test(label)) return
        // Never trust a pipe name supplied by a file. Derive it from the validated ID.
        if (await isLive(profileId)) return { profileId: String(profileId), label }
      } catch { /* descriptor disappeared while enumerating */ }
    }))
    return found.filter(p => p !== undefined).sort((a, b) => a.profileId.localeCompare(b.profileId))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new BrowserError('DISCOVERY_FAILED', '无法读取当前用户的浏览器连接目录。')
  }
}

export async function call(profileId: string, tool: string, args: Args, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted()
  const id = randomUUID()
  const body = Buffer.from(JSON.stringify({ kind: 'request', id, tool, args }))
  if (body.length > 256 * 1024) throw new BrowserError('REQUEST_TOO_LARGE', '浏览器请求过大。')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length)
  const path = pipePath(profileId)
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    const timer = setTimeout(() => failure(new BrowserError('TIMEOUT', '浏览器任务超时，请检查页面状态。')), 120_000)
    let done = false
    function cleanup() {
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.destroy() // the broker translates a broken client pipe into a cancellation
    }
    function failure(error: unknown) {
      if (done) return
      cleanup()
      reject(error)
    }
    const abort = () => failure(signal.reason ?? new BrowserError('CANCELLED', '操作已取消。'))
    signal.addEventListener('abort', abort, { once: true })
    socket.once('error', () => failure(unavailable()))
    socket.once('close', () => failure(unavailable()))
    socket.once('connect', () => socket.write(Buffer.concat([header, body])))
    let frame = Buffer.alloc(4)
    let readingHeader = true
    let offset = 0
    socket.on('data', (chunk: Buffer) => {
      if (done) return
      try {
        for (let pos = 0; pos < chunk.length;) {
          const n = chunk.copy(frame, offset, pos, pos + Math.min(frame.length - offset, chunk.length - pos))
          offset += n
          pos += n
          if (offset !== frame.length) continue
          if (readingHeader) {
            const length = frame.readUInt32LE()
            if (!length || length > 16 * 1024 * 1024) return failure(badReply())
            frame = Buffer.alloc(length)
            offset = 0
            readingHeader = false
            continue
          }
          if (pos !== chunk.length) return failure(badReply())
          const msg = JSON.parse(new TextDecoder('utf8', {fatal: true}).decode(frame))
          if (msg.kind !== 'response' || msg.id !== id) return failure(badReply())
          if (msg.ok === false && typeof msg.error?.code === 'string' && /^[A-Z_0-9]{1,64}$/.test(msg.error.code)
              && typeof msg.error.message === 'string') {
            return failure(new BrowserError(msg.error.code, msg.error.message.slice(0, 512)))
          }
          if (msg.ok !== true || !msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
            return failure(badReply())
          }
          cleanup()
          resolve(msg.result)
        }
      } catch { failure(badReply()) }
    })
  })
}
