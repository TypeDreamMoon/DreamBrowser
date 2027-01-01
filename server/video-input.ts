import {createWriteStream} from 'node:fs'
import {lstat,open,realpath} from 'node:fs/promises'
import {join,relative} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {BrowserError} from '../shared/types.js'
import {mediaDirectory} from './media-path.js'
import {movie} from './video-download.js'
import {checkSpace} from './video-process.js'

const invalid=()=>new BrowserError('VIDEO_INPUT_DENIED','只允许读取视频收件箱中指定的普通文件，不能传路径或文件链接。')
export function videoFileName(name:string) {
  return typeof name==='string' && name.trim()===name && name.length<=255 &&
    !/[\\/:?*"<>|\x00-\x1f\x7f\p{Cs}]/u.test(name) &&
    !/^(?:[.]|(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *[.])/i.test(name) &&
    /\.(?:mov|m4v|mp4|mkv|webm)$/i.test(name)
}

export function videoInbox(selected?:string){
  const raw=selected || process.env.DREAMBROWSER_VIDEO_INBOX
  if(!raw)throw new BrowserError('VIDEO_INBOX_REQUIRED','请在 DreamBrowser 的「设置 → 常规」中指定本地视频收件箱。')
  return mediaDirectory(raw)
}

export async function importVideo(name:string,cwd:string,signal:AbortSignal,onBytes:(n:number)=>void,selected?:string) {
  if(!videoFileName(name))throw invalid()
  const inbox=videoInbox(selected)
  const path=join(inbox,name)
  let source
  try{
    if(!(await lstat(inbox)).isDirectory() || relative(inbox,await realpath(inbox))!=='')throw invalid()
    const before=await lstat(path,{bigint:true})
    if(!before.isFile() || before.nlink!==1n || relative(path,await realpath(path))!=='')throw invalid()
    source=await open(path,'r')
    const file=await source.stat({bigint:true})
    if(!file.isFile() || file.nlink!==1n || file.dev!==before.dev || file.ino!==before.ino || file.size<=0n ||
       file.size>BigInt(Number.MAX_SAFE_INTEGER))throw invalid()
    await checkSpace(cwd,Number(file.size))
    let written=0
    await pipeline(source.createReadStream({autoClose:false}),async function* (chunks) {
      let next=0
      for await(const chunk of chunks){
        signal.throwIfAborted()
        if(written>=next){
          await checkSpace(cwd,Number(file.size)-written)
          next=written+32*1024*1024
        }
        written+=chunk.length
        if(written>Number(file.size))throw invalid()
        onBytes(written)
        yield chunk
      }
    },createWriteStream(join(cwd,movie),{flags:'wx',mode:0o600}),{signal})
    const after=await source.stat({bigint:true})
    if(written!==Number(file.size)||after.size!==file.size||after.mtimeNs!==file.mtimeNs)throw invalid()
  } catch(error) {
    signal.throwIfAborted()
    if(error instanceof BrowserError)throw error
    throw new BrowserError('VIDEO_INPUT_FAILED','无法读取视频，请检查收件箱位置、文件名和本地磁盘空间。')
  } finally { await source?.close() }
}
