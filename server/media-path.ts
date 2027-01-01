import {createHash} from 'node:crypto'
import {constants,createReadStream} from 'node:fs'
import {copyFile,lstat,readdir,realpath,stat,symlink,unlink} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join,parse,relative,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {BrowserError} from '../shared/types.js'
import bundle from '../shared/speech-package.json' with {type:'json'}
import {checkSpace} from './video-process.js'

// These values come from the selected profile, never from a tool argument.
// Validate again on this side of the native boundary, including after a restart.
export function mediaDirectory(raw:string){
  if(typeof raw!=='string' || !isAbsolute(raw) || /^[/\\]{2}/.test(raw) || raw.length>1024 ||
    (process.platform==='win32' && !/^[a-z]:[\\/]/i.test(raw)) ||
    raw.slice(parse(raw).root.length).split(/[/\\]/).some(part=>
      part.length>255 || /[. ]$|[<>:"|?*\x00-\x1f]/.test(part) ||
      /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)))
    throw new BrowserError('MEDIA_DIRECTORY_INVALID','请在「视频与语音」中选择本地磁盘上的有效目录。')
  return resolve(raw)
}

async function verify(folder:string,signal?:AbortSignal){
  if(relative(folder,await realpath(folder))!=='' || !(await lstat(folder)).isDirectory())throw Error()
  const files={...bundle.files,[bundle.model.name]:bundle.model.sha256}
  if((await readdir(folder)).length!==Object.keys(files).length)throw Error()
  for(const [name,expected] of Object.entries(files)){
    const path=join(folder,name)
    const info=await lstat(path)
    if(!info.isFile() || info.isSymbolicLink() || info.nlink!==1 ||
      (name===bundle.model.name?info.size!==bundle.model.length:info.size>16*1024*1024))throw Error()
    const digest=createHash('sha256')
    for await(const part of createReadStream(path,{signal,highWaterMark:1024*1024}))digest.update(part)
    if(digest.digest('hex')!==expected)throw Error()
  }
}

export async function speechTools(modelDir='',signal?:AbortSignal){
  const folder=modelDir?join(mediaDirectory(modelDir),bundle.directory):join(dirname(fileURLToPath(import.meta.url)),'speech')
  const cli=join(folder,'whisper-cli.exe')
  const model=join(folder,bundle.model.name)
  try{
    // Trusted process-level overrides apply only when no custom parent is selected.
    if(!modelDir && (process.env.DREAMBROWSER_WHISPER || process.env.DREAMBROWSER_WHISPER_MODEL)){
      const override={cli:process.env.DREAMBROWSER_WHISPER||cli,model:process.env.DREAMBROWSER_WHISPER_MODEL||model}
      if(process.platform==='win32' && !/\.exe$/i.test(override.cli))throw Error()
      for(const path of Object.values(override)){
        if(!isAbsolute(path) || /^[/\\]{2}/.test(path) || !(await stat(path)).isFile())throw Error()
      }
      return {...override,managed:false}
    }
    // The entire managed directory is pinned, including DLLs loaded by the CLI.
    await verify(folder,signal)
    return {cli,model,managed:true}
  }catch{
    signal?.throwIfAborted()
    throw new BrowserError('WHISPER_MISSING','未找到已校验的语音组件。请在 DreamBrowser 的「设置 → 视频与语音」中检查模型位置或一键下载。')
  }
}

// The Windows CLI accepts a Unicode working directory, but not a Unicode
// model argument. Expose only a verified bundle through a private junction
// for this job. Unlink the junction itself, never traverse it for cleanup.
export async function withSpeechModel<T>(tools:Awaited<ReturnType<typeof speechTools>>,cwd:string,
                                          signal:AbortSignal,run:(file:string)=>Promise<T>):Promise<T>{
  if(process.platform!=='win32' || /^[\x20-\x7e]+$/.test(tools.model))return run(tools.model)
  signal.throwIfAborted()
  if(tools.managed){
    const alias=join(cwd,'speech-model')
    let linked=false
    try {
      await symlink(dirname(tools.model),alias,'junction')
      linked=true
    }catch(e){
      if((e as NodeJS.ErrnoException).code==='EEXIST')throw new BrowserError('VIDEO_TEMP_FAILED','语音缓存已被占用。')
    }
    if(linked){
      try{
        if(!(await lstat(alias)).isSymbolicLink() || relative(dirname(tools.model),await realpath(alias))!=='')
          throw new BrowserError('VIDEO_TEMP_FAILED','无法确认语音模型目录。')
        return await run('speech-model/'+basename(tools.model))
      }finally{await unlink(alias)}
    }
  }
  // Removable volumes may not support junctions. Keep at most one temporary
  // copy across all chunks, and never link to an arbitrary external directory.
  const copy=join(cwd,'voice-model.bin')
  await checkSpace(cwd,(await stat(tools.model)).size)
  await copyFile(tools.model,copy,constants.COPYFILE_EXCL)
  try{signal.throwIfAborted();return await run('voice-model.bin')}
  finally{await unlink(copy)}
}
