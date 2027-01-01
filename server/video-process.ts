import { spawn } from 'node:child_process'
import { access, stat, statfs } from 'node:fs/promises'
import { constants, createWriteStream } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { BrowserError } from '../shared/types.js'

export type MediaBinary = 'yt-dlp' | 'ffmpeg' | 'ffprobe'
export type Binaries = Record<MediaBinary,string>
const win = process.platform === 'win32'
const names: Record<MediaBinary,string> = {
  'yt-dlp':'DREAMBROWSER_YTDLP', ffmpeg:'DREAMBROWSER_FFMPEG', ffprobe:'DREAMBROWSER_FFPROBE',
}

async function locate(binary: MediaBinary) {
  const file = binary + (win ? '.exe' : '')
  const explicit = process.env[names[binary]]
  const portable = join(dirname(fileURLToPath(import.meta.url)),'tools')
  const dirs = [portable,...(process.env.PATH || '').split(delimiter).filter(isAbsolute)]
  for (const path of explicit ? [explicit] : dirs.map(d=>join(d,file))) {
    if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || (win && !/^[a-z]:[\\/].+\.exe$/i.test(path))) continue
    try {
      if (!(await stat(path)).isFile()) continue
      await access(path,constants.X_OK)
      return path
    } catch { /* keep searching absolute PATH entries */ }
  }
}

export async function mediaBinaries(local=false):Promise<Binaries> {
  const pairs = await Promise.all((Object.keys(names) as MediaBinary[]).map(async name=>[name,await locate(name)] as const))
  const missing = pairs.filter(([name,path])=>!path && !(local && name==='yt-dlp')).map(([name])=>name)
  if (missing.length) throw new BrowserError('VIDEO_TOOLS_MISSING','缺少可执行文件 ' + missing.join('、') + '，请检查本机视频工具路径。')
  return Object.fromEntries(pairs.map(([name,path])=>[name,path||''])) as Binaries
}

export function downloadError(diagnostics: string) {
  // Never return stderr, extractor metadata or signed media URLs to a client.
  if (/private video|sign in|login|log in|captcha|verify|cookie|会员|登录|付费|premium|subscriber|age.restrict|authentication/i.test(diagnostics))
    return new BrowserError('USER_ACTION_REQUIRED','来源要求登录、验证或额外权限，已停止。不会读取浏览器凭据。')
  if (/drm|encrypted/i.test(diagnostics))
    return new BrowserError('VIDEO_PROTECTED','该视频受保护，无法下载分析。')
  if (/larger than|bigger than|file is too large|does not pass filter|doesn.t pass filter|live stream/i.test(diagnostics))
    return new BrowserError('VIDEO_LIMIT','不支持直播或来源不符合下载条件。')
  if (/requested format|formats? available|no video formats/i.test(diagnostics))
    return new BrowserError('VIDEO_FORMAT_UNAVAILABLE','来源没有符合条件的媒体流。可尝试自动清晰度或导入授权的本地视频。')
  if (/no such option|unrecognized argument/i.test(diagnostics))
    return new BrowserError('VIDEO_TOOLS_OUTDATED','本机 yt-dlp 版本不支持所需选项。')
  return new BrowserError('VIDEO_DOWNLOAD_FAILED','视频下载失败，请检查视频是否公开、网络和 yt-dlp 版本。')
}

export type RunOptions = {
  cwd: string; signal: AbortSignal; timeoutMs: number; limit: number
  output?:string; input?:Buffer; onBytes?:(count:number)=>void; allowEmpty?:boolean
  progressOnly?:boolean
  onFrameTime?:(seconds:number)=>void
}

// Keep enough room for the OS. Recheck during streaming so parallel jobs
// cannot individually budget the same free space for the entire download.
export async function checkSpace(directory:string, incoming=0) {
  const volume = await statfs(directory,{bigint:true})
  const setting = process.env.DREAMBROWSER_VIDEO_RESERVE_MIB
  const reserve = setting && /^\d{1,8}$/.test(setting) ? BigInt(setting) : 1024n
  if (volume.bavail*volume.bsize < reserve*1048576n + BigInt(incoming))
    throw new BrowserError('VIDEO_DISK_SPACE','本地可用空间不足，已停止写入。请腾出空间或指定其他临时磁盘。')
}

// Windows standalone yt-dlp can be a launcher with a Python child. Stop only
// this live child tree, never kill every process matching a name.
function terminate(child: ReturnType<typeof spawn>) {
  if (!child.pid || child.exitCode!==null || child.signalCode!==null) return
  if (!win) {
    try { process.kill(-child.pid,'SIGKILL') } catch { child.kill('SIGKILL') }
    return
  }
  const system=windowsSystem()
  if(!system){child.kill();return}
  const killer = spawn(join(system,'taskkill.exe'),
    ['/PID',String(child.pid),'/T','/F'],{windowsHide:true,shell:false,stdio:'ignore'})
  killer.on('error',()=>child.kill())
  killer.once('close',()=>{if(child.exitCode===null)child.kill()})
}

function windowsSystem(){
  const root=process.env.SystemRoot || process.env.WINDIR
  return win && root && /^[a-z]:[\\/]/i.test(root) ? join(root,'System32') : undefined
}

export async function mediaRun(exe:string, args:string[], options:RunOptions):Promise<Buffer> {
  const {signal, cwd, limit, output, timeoutMs, onBytes, input}=options
  if(output)await checkSpace(cwd)
  signal.throwIfAborted()
  const failure = () => new BrowserError('VIDEO_PROCESS_FAILED','视频工具执行失败。请检查文件格式与依赖版本。')
  const system=windowsSystem()
  if(win && !system)throw new BrowserError('VIDEO_SYSTEM_PATH','找不到 Windows 系统目录，请检查 MCP 启动环境。')
  const env:NodeJS.ProcessEnv = {
    TEMP:cwd, TMP:cwd, TMPDIR:cwd, HOME:cwd, USERPROFILE:cwd, XDG_CACHE_HOME:cwd,
    LANG:'C.UTF-8', PYTHONUTF8:'1', NO_COLOR:'1',
    PATH:[dirname(exe),dirname(process.execPath),...(system?[system]:[])].join(delimiter)
  }
  for(const key of ['SystemRoot','WINDIR','SystemDrive','PATHEXT','COMSPEC']) if(process.env[key])env[key]=process.env[key]
  const child=spawn(exe,args,{cwd,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true,detached:!win})
  let reason:unknown
  const stop=(error:unknown)=>{
    if(reason)return
    reason=error
    if (output) terminate(child)
    else child.kill('SIGKILL')
  }
  const abort=()=>stop(signal.reason)
  signal.addEventListener('abort',abort,{once:true})
  const deadline=setTimeout(()=>stop(new BrowserError('VIDEO_TIMEOUT','视频任务超时，已停止相关进程。')),timeoutMs)
  const chunks:Buffer[]=[]
  let size=0
  let diagnostics=''
  let measured=false
  child.stderr.on('data',(data:Buffer)=>{
    diagnostics=(diagnostics+data.toString('utf8')).slice(-8192)
    if(options.onFrameTime && !measured){
      const first=/Parsed_showinfo_[^\r\n]+?\bn:\s*0\s+pts:\s*-?\d+\s+pts_time:([\d.e+-]+)\s/.exec(diagnostics)
      if(first && Number.isFinite(Number(first[1]))){
        measured=true
        options.onFrameTime(Number(first[1]))
      }
    }
  })
  const closed = new Promise<number|null>(resolve=>{
    child.once('error',()=>{reason??=failure()})
    child.once('close',resolve)
  })
  child.stdin.on('error',()=>{ /* process exit determines the result */ })
  child.stdin.end(input)
  const receive = async function* (stream:AsyncIterable<Buffer>) {
    let checkAt=0
    for await (const chunk of stream) {
      // A remux can take longer than the stall timer on a slow volume.
      // FFmpeg sends machine-readable progress on stdout, never media bytes.
      if(options.progressOnly){
        deadline.refresh()
        await checkSpace(cwd).catch(error=>{stop(error);throw error})
        continue
      }
      size+=chunk.length
      if(output){
        deadline.refresh()
        if(size>=checkAt){
          try { await checkSpace(cwd,chunk.length) }
          catch(error){stop(error);throw error}
          checkAt=size+8*1024*1024
        }
      }
      if(size>limit){
        const err=new BrowserError('VIDEO_TOO_LARGE','视频或帧数据超过限制。请降低清晰度或减少取帧数量。')
        stop(err)
        throw err
      }
      onBytes?.(size)
      yield chunk
    }
  }
  try {
    const stream=receive(child.stdout)
    const collect = async () => { for await (const chunk of stream) chunks.push(chunk) }
    const io=output ? pipeline(stream,createWriteStream(output,{flags:'wx',mode:0o600})) : collect()
    const [code]=await Promise.all([closed,io.catch(()=>stop(failure()))])
    signal.throwIfAborted()
    if(reason)throw reason
    if(!size && options.allowEmpty && options.onFrameTime && /Could not open encoder before EOF|received no packets/i.test(diagnostics))
      return Buffer.alloc(0)
    if(code!==0 || (!size && !options.allowEmpty))throw output ? downloadError(diagnostics) : failure()
    return Buffer.concat(chunks)
  } finally {
    clearTimeout(deadline)
    signal.removeEventListener('abort',abort)
  }
}
