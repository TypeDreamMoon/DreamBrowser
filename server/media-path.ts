import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat,readdir,realpath,stat} from 'node:fs/promises'
import {dirname,isAbsolute,join,parse,relative,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {BrowserError} from '../shared/types.js'
import bundle from '../shared/speech-package.json' with {type:'json'}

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
      return override
    }
    // The entire managed directory is pinned, including DLLs loaded by the CLI.
    await verify(folder,signal)
    return {cli,model}
  }catch{
    signal?.throwIfAborted()
    throw new BrowserError('WHISPER_MISSING','未找到已校验的语音组件。请在 DreamBrowser 的「设置 → 视频与语音」中检查模型位置或一键下载。')
  }
}
