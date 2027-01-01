import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat, mkdtemp, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, isAbsolute, join, relative, resolve} from 'node:path'
import {BrowserError, type Result} from '../shared/types.js'
import {ensureDirectory,researchDirectory,writeArchive} from './archive.js'
import {mediaDirectory} from './media-path.js'
import {movie, type VideoMeta} from './video-download.js'
import {checkSpace} from './video-process.js'
import {srt,type AudioAnalysis} from './video-audio.js'
import type {Overview} from './video-frames.js'

export async function workspace(cacheDir='') {
  const location=cacheDir ? mediaDirectory(cacheDir) : process.env.DREAMBROWSER_VIDEO_TEMP || tmpdir()
  if(!isAbsolute(location) || /^[/\\]{2}/.test(location))
    throw new BrowserError('VIDEO_TEMP_FAILED','视频临时目录必须是本地绝对路径。')
  const root=resolve(location)
  let dir:string
  try{
    if(cacheDir)await ensureDirectory(root)
    dir=await mkdtemp(join(root,'DreamBrowser-video-'))
  }catch{throw new BrowserError('VIDEO_TEMP_FAILED','无法创建视频缓存，请检查所选目录、磁盘和写入权限。')}
  const identity=await lstat(dir,{bigint:true})
  async function verify() {
    const current=await lstat(dir,{bigint:true})
    if(dirname(dir)!==root || !current.isDirectory() || current.isSymbolicLink() ||
      (cacheDir && relative(dir,await realpath(dir))!=='') ||
      current.dev!==identity.dev || current.ino!==identity.ino)throw new BrowserError('VIDEO_TEMP_FAILED','临时目录已变化，停止处理。')
  }
  async function clean() {
    await verify()
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150})
  }
  return {dir,verify,clean}
}

export async function saveVideo(cwd:string,meta:VideoMeta,overview:Overview,source:string,
                                folder:string|undefined,signal:AbortSignal,check:()=>Promise<void>,audio?:AudioAnalysis,
                                exportDir?:string):Promise<Result> {
  await check()
  signal.throwIfAborted()
  const path=join(cwd,movie)
  const info=await lstat(path)
  if(!info.isFile() || info.isSymbolicLink() || info.size!==meta.bytes)
    throw new BrowserError('VIDEO_CHANGED','临时视频已变化，请重新分析。')
  const {jpeg,...timeline}=overview
  const name='video.'+meta.extension
  const hash=createHash('sha256')
  async function* chunks() {
    let size=0
    let checkAt=0
    for await (const data of createReadStream(path,{signal})){
      if(size>=checkAt){
        await checkSpace(destination,meta.bytes-size)
        checkAt=size+32*1024*1024
      }
      size+=data.length
      if(size>meta.bytes)throw new BrowserError('VIDEO_CHANGED','视频已变化，取消保存。')
      hash.update(data)
      yield data as Buffer
    }
    if(size!==meta.bytes)throw new BrowserError('VIDEO_CHANGED','视频不完整，取消保存。')
  }
  const transcript=audio?.segments.length?Buffer.from(srt(audio.segments),'utf8'):undefined
  async function* manifest() {
    yield Buffer.from(JSON.stringify({
      version:1,kind:'video',createdAt:new Date().toISOString(),source,video:{...meta,path:name,sha256:hash.digest('hex')},
      storyboard:{...timeline,path:'storyboard.jpg',sha256:createHash('sha256').update(jpeg).digest('hex')},
      audio,transcript:transcript?{path:'transcript.srt',sha256:createHash('sha256').update(transcript).digest('hex')}:undefined,
    },null,2)+'\n')
  }
  const files=new Map<string,Buffer|AsyncIterable<Buffer>>([
    [name,chunks()],['storyboard.jpg',jpeg]
  ])
  if(transcript)files.set('transcript.srt',transcript)
  files.set('manifest.json',manifest())
  const destination=researchDirectory(folder,exportDir)
  const directory=await writeArchive(folder,'video',files,signal,check,exportDir)
  return {directory,videoPath:join(directory,name),storyboardPath:join(directory,'storyboard.jpg'),
    manifestPath:join(directory,'manifest.json'),bytes:meta.bytes,audio:meta.audio,
    ...(transcript?{transcriptPath:join(directory,'transcript.srt')}:{})}
}
