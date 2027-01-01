import {BrowserError, type Args, type MediaOptions, type MediaPanel} from '../shared/types.js'

const offline=()=>new BrowserError('MEDIA_HOST_MISSING','需要更新 Windows 完整包才能设置目录和下载模型。')
const invalid=()=>new BrowserError('INVALID_ARGUMENT','请填写有效的本地文件夹。')
const directory=(path:unknown):path is string=>typeof path==='string' && path.length<=1024 && !/[\x00-\x1f]/.test(path)

function failure(result:Args) {
  return typeof result.code==='string' && typeof result.message==='string' ?
    new BrowserError(result.code,result.message.slice(0,300)):offline()
}

// Only the trusted extension panel can reach these setup actions. Ordinary
// status queries, the profile broker and MCP tools cannot initiate downloads.
export class MediaSettings {
  private current:MediaPanel={cacheDir:'',modelDir:'',enabled:false,phase:'unknown'}
  private port?:chrome.runtime.Port
  get state(){return {...this.current}}
  get options():MediaOptions {
    const {cacheDir,modelDir,enabled}=this.current
    return {cacheDir,modelDir,enabled}
  }
  async restore() {
    const {media}=await chrome.storage.local.get('media')
    const settings=media as MediaOptions|undefined
    if(settings && directory(settings.cacheDir) && directory(settings.modelDir))
      this.current={cacheDir:settings.cacheDir,modelDir:settings.modelDir,enabled:settings.enabled===true,phase:'unknown'}
  }

  private async update(next:MediaPanel) {
    const {cacheDir,modelDir,enabled}=next
    if(cacheDir!==this.current.cacheDir || modelDir!==this.current.modelDir || enabled!==this.current.enabled)
      await chrome.storage.local.set({media:{cacheDir,modelDir,enabled}})
    this.current=next
  }

  private async inspect(cacheDir:string,modelDir:string) {
    let reply:Args
    try{
      reply=await chrome.runtime.sendNativeMessage('com.dreambrowser.host',{
        kind:'media',version:1,action:'inspect',cacheDir,modelDir
      })
    }catch{throw offline()}
    if(!reply?.ok)throw failure(reply||{})
    if(!directory(reply.cacheDir) || !directory(reply.modelDir) || typeof reply.target!=='string' ||
      typeof reply.installed!=='boolean')throw offline()
    const installed=reply.installed && !reply.problem
    const enabled=installed && this.current.enabled && reply.modelDir===this.current.modelDir
    const next:MediaPanel={cacheDir:reply.cacheDir,modelDir:reply.modelDir,enabled,target:reply.target,
      phase:installed?'installed':reply.problem?'blocked':'missing',message:reply.problem||undefined}
    return next
  }

  private install() {
    if(this.current.enabled || this.current.phase==='installed' || this.current.phase==='blocked')
      throw new BrowserError('SPEECH_UNAVAILABLE','请先检查模型安装位置。')
    const {cacheDir,modelDir}=this.current
    let port:chrome.runtime.Port
    try{port=chrome.runtime.connectNative('com.dreambrowser.host')}catch{throw offline()}
    this.port=port
    this.current={...this.current,phase:'downloading',message:undefined,bytes:0,total:0}
    const finish=(next:Partial<MediaPanel>)=>{
      if(this.port!==port)return
      this.port=undefined
      this.current={...this.options,target:this.current.target,phase:'error',...next}
      port.disconnect()
    }
    port.onMessage.addListener((reply:Args)=>{
      if(this.port!==port)return
      if(reply?.kind==='progress'){
        const {bytes,total}=reply
        if(Number.isSafeInteger(bytes) && Number.isSafeInteger(total) && bytes>=0 && bytes<=total)
          Object.assign(this.current,{bytes,total})
        return
      }
      if(reply?.ok && reply.installed===true && typeof reply.target==='string')
        finish({phase:'installed',target:reply.target,message:'下载和校验已完成。点击「启用转录」即可使用。'})
      else if(reply?.code==='SPEECH_CANCELLED' && this.current.phase==='cancelling')
        finish({phase:'missing',message:'已取消下载，临时文件已清理。'})
      else finish({message:failure(reply||{}).message})
    })
    port.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError
      finish({message:'下载连接中断，请检查 Windows 完整包并重试。'})
    })
    try{port.postMessage({kind:'media',version:1,action:'install',cacheDir,modelDir})}
    catch{finish({message:offline().message})}
  }

  async change(m:Args) {
    if(m.action==='mediaCancel'){
      if(this.port && this.current.phase==='downloading'){
        this.port.postMessage({kind:'cancel'})
        this.current.phase='cancelling'
      }
      return
    }
    if(this.port){
      if(m.action==='mediaInspect')return
      throw new BrowserError('SPEECH_BUSY','下载正在进行，请等待或取消后重试。')
    }
    const {cacheDir,modelDir}=this.current
    switch(m.action){
      case 'mediaInspect':
        try {await this.update(await this.inspect(cacheDir,modelDir))}
        catch(e) {this.current={...this.options,phase:'error',message:e instanceof BrowserError?e.message:offline().message}}
        return
      case 'mediaSave':
        if(!directory(m.cacheDir) || !directory(m.modelDir))throw invalid()
        return this.update(await this.inspect(m.cacheDir.trim(),m.modelDir.trim()))
      case 'mediaInstall':
        // Reuse a verified installation made by another profile, if present.
        await this.update(await this.inspect(cacheDir,modelDir))
        if(this.current.phase==='installed')return
        this.install()
        return
      case 'mediaToggle':
        if(typeof m.enabled!=='boolean')throw invalid()
        if(!m.enabled)return this.update({...this.current,enabled:false,message:undefined})
        const checked=await this.inspect(cacheDir,modelDir)
        if(checked.phase!=='installed'){
          await this.update(checked)
          throw new BrowserError('WHISPER_MISSING','请先下载并校验离线语音模型。')
        }
        return this.update({...checked,enabled:true})
      default: throw invalid()
    }
  }
}
