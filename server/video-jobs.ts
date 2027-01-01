import {randomUUID} from 'node:crypto'
import {BrowserError,type Args,type Result,type MediaOptions,type FileLocations} from '../shared/types.js'
import {videoSource,type VideoSource} from '../shared/video-source.js'
import {mediaBinaries,type Binaries} from './video-process.js'
import {downloadVideo,inspectVideo,type VideoMeta,type Quality} from './video-download.js'
import {detailFrame,storyboard,type Overview} from './video-frames.js'
import {workspace,saveVideo} from './video-store.js'
import {importVideo,videoInbox} from './video-input.js'
import {researchDirectory} from './archive.js'
import {analyzeAudio,type AudioAnalysis} from './video-audio.js'

export type VideoReply={data:Result; images?:Buffer[]}
type Call=(profileId:string,tool:string,args:Args,signal:AbortSignal)=>Promise<Result>
type Phase='downloading'|'probing'|'sampling'|'audio'|'transcribing'|'ready'|'failed'
type Input = VideoSource | {site:'local'; id:string; url:string}
type Job={
  id:string; profile:string; tab?:string; source:Input; bins:Binaries
  options:MediaOptions & Partial<FileLocations>
  audio?:AudioAnalysis; speechOnly:boolean; transcribe:boolean; language:string
  stage:Phase; started:number; bytes:number; completed:number; total:number
  controller:AbortController; work:Promise<void>; space?:Awaited<ReturnType<typeof workspace>>
  meta?:VideoMeta; overview?:Overview; error?:BrowserError; operation?:Promise<VideoReply>
  timer?:ReturnType<typeof setTimeout>; release?:Promise<void>
}

const tools={binaries:mediaBinaries,download:downloadVideo,inspect:inspectVideo,preview:storyboard,frame:detailFrame}
export type VideoEngine=typeof tools
const cancelled=()=>new BrowserError('CANCELLED','视频任务已取消。')
const missing=()=>new BrowserError('VIDEO_NOT_FOUND','此视频已过期、已释放或不属于当前个人资料和 MCP 连接。')
const busy=()=>new BrowserError('VIDEO_BUSY','当前视频任务繁忙，请稍后重试。')
const refused=()=>new BrowserError('VIDEO_SCOPE','当前资料只允许指定站点，请用已授权视频标签的 tab，或启用允许所有网站。')
const ttl=15*60*1000

function progress(job:Job) {
  return {videoTask:{taskId:job.id,stage:job.stage,bytes:job.bytes,done:job.completed,total:job.total}}
}

async function waitBriefly(promise:Promise<void>, ms:number, signal:AbortSignal) {
  signal.throwIfAborted()
  if(!ms)return
  await new Promise<void>((resolve,reject)=>{
    const timeout=setTimeout(done,ms)
    function clear(){clearTimeout(timeout);signal.removeEventListener('abort',abort)}
    function done(){clear();resolve()}
    function abort(){clear();reject(cancelled())}
    signal.addEventListener('abort',abort,{once:true})
    void promise.then(done,done)
  })
}

export class VideoJobs {
  private jobs=new Map<string,Job>()
  private closed=false
  constructor(private readonly call:Call, private readonly engine:VideoEngine=tools){}

  private async authorize(profile:string,tab:string|undefined,signal:AbortSignal,save=false,report:Args={},local=false) {
    signal.throwIfAborted()
    const check=AbortSignal.any([signal,AbortSignal.timeout(7000)])
    const status=await this.call(profile,'browser_status',save||local?{...report,mediaConfig:true}:report,check)
    if(status.connected!==true)throw new BrowserError('DISCONNECTED','Chrome 连接已断开。')
    if(status.paused!==false)throw new BrowserError('PAUSED','DreamBrowser 已暂停。')
    if(status.strict!==false)throw new BrowserError('STRICT_MODE','严格模式下不下载或处理视频。')
    if(status.videoCancelled)throw cancelled()
    if(save && status.allowExport!==true)throw new BrowserError('EXPORT_DENIED','请先在侧边栏允许导出到本机。')
    if(!tab){
      if(!local && status.allowAllSites!==true)throw refused()
      return {status}
    }
    const {source}=await this.call(profile,'browser_tabs',{videoTab:tab},check)
    if(typeof source!=='string')throw new BrowserError('VIDEO_EXTENSION_UPDATE','请重载新版扩展后再按标签分析，或使用允许的单视频链接。')
    if(save){
      const access=await this.call(profile,'browser_export_check',{tab},check)
      if(access.allowed!==true)throw new BrowserError('EXPORT_DENIED','此页未获导出授权。')
    }
    return {source:videoSource(source),status}
  }

  private async check(job:Job,signal:AbortSignal,save=false,announce=false) {
    const {source,status}=await this.authorize(job.profile,job.tab,signal,save,announce?progress(job):{},job.source.site==='local')
    if(job.transcribe && job.stage!=='ready' && status.speechEnabled!==true)
      throw new BrowserError('TRANSCRIPTION_DISABLED','本资料已停用语音转录，已停止该任务。')
    if(source && source.url!==job.source.url)
      throw new BrowserError('TAB_CHANGED','视频来源已经变化，请重新开始分析。')
    if(job.source.site==='local' && job.options.inboxDir!==videoInbox(status.mediaConfig?.inboxDir))
      throw new BrowserError('VIDEO_INPUT_DENIED','视频收件箱已经更改，请重新开始分析。')
    signal.throwIfAborted()
    return save?researchDirectory(undefined,status.mediaConfig?.exportDir):undefined
  }

  private async guarded<T>(job:Job,signal:AbortSignal,fn:()=>Promise<T>,save=false) {
    const controller=job.controller
    let checking=false
    const timer=setInterval(async()=>{
      if(checking || signal.aborted)return
      checking=true
      try {await this.check(job,signal,save,job.stage!=='ready')}
      catch(error){
        if(!signal.aborted)controller.abort(error)
      } finally {checking=false}
    },1500)
    try {
      const result=await fn()
      await this.check(job,signal,save,job.stage!=='ready')
      return result
    } finally {clearInterval(timer)}
  }

  private resetExpiry(job:Job){
    clearTimeout(job.timer)
    job.timer=setTimeout(()=>{void this.release(job).catch(()=>{})},job.stage==='failed'?60000:ttl)
    job.timer.unref()
  }

  private async clean(job:Job){
    if(!job.space)return
    await job.space.clean()
    job.space=undefined
  }

  private release(job:Job):Promise<void>{
    if(job.release)return job.release
    this.jobs.delete(job.id)
    clearTimeout(job.timer)
    job.controller.abort(cancelled())
    job.release=(async()=>{
      await Promise.allSettled([job.work,job.operation])
      clearTimeout(job.timer)
      await this.clean(job)
    })()
    return job.release
  }

  async shutdown(){
    this.closed=true
    await Promise.allSettled([...this.jobs.values()].map(j=>this.release(j)))
  }

  private async prepare(job:Job,height:Quality,samples:number) {
    const {signal}=job.controller
    try{
      job.space=await workspace(job.options.cacheDir)
      const cwd=job.space.dir
      await this.check(job,signal,false,true)
      await this.guarded(job,signal,async()=>{
        signal.throwIfAborted()
        if(job.source.site==='local')await importVideo(job.source.id,cwd,signal,n=>{job.bytes=n},job.options.inboxDir)
        else await this.engine.download(job.bins,job.source,height,cwd,signal,n=>{job.bytes=n},job.speechOnly)
        job.stage='probing'
        await this.check(job,signal,false,true)
        await job.space!.verify()
        job.meta=await this.engine.inspect(job.bins,cwd,signal,job.source.site==='local'||job.speechOnly)
        if(job.source.site==='local')job.meta.title=job.source.id
        job.stage='sampling'
        await this.check(job,signal,false,true)
        job.overview=await this.engine.preview({ffmpeg:job.bins.ffmpeg,cwd,signal,meta:job.meta},samples,(done,total)=>{
          job.completed=done
          job.total=total
        })
        if(job.meta.audio){
          job.stage=job.transcribe?'transcribing':'audio'
          job.completed=0
          job.total=Math.ceil(job.meta.duration/120)
          await this.check(job,signal,false,true)
          job.audio=await analyzeAudio(job.bins.ffmpeg,cwd,job.meta.duration,signal,job.transcribe,job.language,(done,total)=>{
            job.completed=done
            job.total=total
          },job.options.modelDir)
        } else if(job.transcribe || job.speechOnly)job.overview.warnings.push('视频没有音轨，仅返回画面。')
      })
      job.stage='ready'
    }catch(error){
      const reason=signal.aborted?signal.reason:error
      job.stage='failed'
      job.error=reason instanceof BrowserError?reason:new BrowserError('VIDEO_FAILED','视频分析失败，请检查视频和本地工具。')
      try {await this.clean(job)}catch{job.error=new BrowserError('VIDEO_CLEANUP_FAILED','无法清理视频临时目录，请检查本地临时文件。')}
    }finally{
      await this.call(job.profile,'browser_status',progress(job),AbortSignal.timeout(3000)).catch(()=>{})
      if(this.jobs.has(job.id))this.resetExpiry(job)
    }
  }

  private state(job:Job){
    return {videoId:job.id,taskId:job.id,stage:job.stage,startedAt:job.started,downloadedBytes:job.bytes,
      framesReady:job.overview?.timestamps.length??job.completed,framesTotal:job.overview?.timestamps.length??job.total,
      ...(job.stage==='audio'||job.stage==='transcribing'?{audioChunks:job.completed,totalChunks:job.total}:{}),
      working:!!job.operation}
  }

  list(profile:string) {
    return [...this.jobs.values()].filter(job=>job.profile===profile).map(job=>this.state(job))
  }

  async cancel(profile:string,id:string){
    const job=this.jobs.get(id)
    if(!job || job.profile!==profile)return false
    await this.release(job)
    return true
  }

  private async start(profile:string,args:Args,signal:AbortSignal) {
    const local=args.fileName!==undefined
    const supplied:Input|undefined=local?{site:'local',id:args.fileName,url:'inbox:'+args.fileName}:
      args.url!==undefined ? videoSource(args.url) : undefined
    const {source:fromTab,status}=await this.authorize(profile,args.tab,signal,false,{mediaConfig:true},local)
    const source=supplied??fromTab
    if(!source || (supplied && fromTab))throw new BrowserError('INVALID_ARGUMENT','请指定视频网址或授权标签其中之一。')
    if(args.transcribe && !local && !args.speechOnly)
      throw new BrowserError('SPEECH_SOURCE_REQUIRED','仅在用户确认是获准下载且不含音乐的语音视频时启用 speechOnly。已有带声视频请使用收件箱。')
    const options:MediaOptions & Partial<FileLocations>=status.mediaConfig??{cacheDir:'',modelDir:'',enabled:false}
    const enabled=options.enabled===true && status.speechEnabled===true
    if(args.transcribe && !enabled)
      throw new BrowserError('TRANSCRIPTION_DISABLED','请在 DreamBrowser 的「设置 → 视频与语音」下载模型并启用转录。')
    const transcribe=enabled && args.transcribe!==false && (local || args.speechOnly===true)
    const inboxDir=local?videoInbox(options.inboxDir):undefined
    const bins=await this.engine.binaries(local)
    signal.throwIfAborted()
    if(this.closed)throw cancelled()
    const running=[...this.jobs.values()].filter(job=>!['ready','failed'].includes(job.stage))
    if(running.length>=2)throw busy()
    if(this.jobs.size>=4)throw new BrowserError('VIDEO_CAPACITY','最多保留 4 个任务，请先释放不再使用的视频。')
    const job:Job={id:randomUUID(),profile,tab:args.tab,source,bins,started:Date.now(),stage:'downloading',
      options:{...options,inboxDir},speechOnly:args.speechOnly===true,transcribe,language:args.language??'auto',
      controller:new AbortController(),work:Promise.resolve(),bytes:0,completed:0,total:args.samples??12}
    this.jobs.set(job.id,job)
    job.work=this.prepare(job,args.maxHeight??'best',args.samples??12)
    return job
  }

  async execute(profile:string,tool:string,args:Args,signal:AbortSignal):Promise<VideoReply> {
    const fresh=tool==='browser_video_analyze'
    const job=fresh?await this.start(profile,args,signal):this.jobs.get(args.videoId)
    if(!job || job.profile!==profile)throw missing()
    if(tool==='browser_video_release'){
      await this.release(job)
      return {data:{released:true}}
    }
    if(fresh || tool==='browser_video_result') {
      const abort=()=>{if(fresh)void this.release(job).catch(()=>{})}
      signal.addEventListener('abort',abort,{once:true})
      try{
        if(job.stage!=='failed' && !fresh)await this.check(job,signal)
        await waitBriefly(job.work,args.waitMs??12000,signal)
        if(job.error){const error=job.error;await this.release(job);throw error}
        if(!this.jobs.has(job.id))throw cancelled()
        const state=this.state(job)
        if(job.stage!=='ready')return {data:{...state,next:'browser_video_result'}}
        this.resetExpiry(job)
        const {jpeg,...overview}=job.overview!
        const {segments=[],...audio}=job.audio??{}
        return {data:{...state,source:job.source.url,video:job.meta,overview,expiresAfterMinutes:15,
          ...(job.audio?{audio:{...audio,segmentCount:segments.length,preview:segments.slice(0,8)}}:{}),
          note:'按从左到右、从上到下的顺序查看。时间单位为秒。切镜点和语音时间均为估计值。'},images:[jpeg]}
      }finally{signal.removeEventListener('abort',abort)}
    }
    if(job.error)throw job.error
    if(job.stage!=='ready' || job.operation)throw busy()
    const active=AbortSignal.any([signal,job.controller.signal])
    clearTimeout(job.timer)
    job.operation=this.use(job,tool,args,active)
    try{return await job.operation}
    finally{
      job.operation=undefined
      if(this.jobs.has(job.id)){
        if(job.controller.signal.aborted)await this.release(job)
        else this.resetExpiry(job)
      }
    }
  }

  private async use(job:Job,tool:string,args:Args,signal:AbortSignal):Promise<VideoReply> {
    const save=tool==='browser_save_video'
    const exportDir=await this.check(job,signal,save)
    await job.space!.verify()
    const cwd=job.space!.dir
    if(save){
      const check=async()=>{
        if(await this.check(job,signal,true)!==exportDir)throw new BrowserError('EXPORT_CHANGED','导出目录已经更改，已停止保存。')
      }
      const data=await saveVideo(cwd,job.meta!,job.overview!,job.source.url,args.folder,signal,check,job.audio,exportDir)
      return {data}
    }
    if(tool==='browser_video_transcript'){
      if(!job.audio?.transcribed)throw new BrowserError('NO_TRANSCRIPT','此任务没有转录，请确认源视频有音轨并在分析时启用 transcribe。')
      const offset=args.offset??0
      const all=job.audio.segments
      const segments=all.slice(offset,offset+(args.limit??50))
      const next=offset+segments.length
      return {data:{videoId:job.id,languages:job.audio.languages,segments,total:all.length,nextOffset:next<all.length?next:null}}
    }
    if(tool!=='browser_video_frames')throw new BrowserError('UNKNOWN_TOOL','未知的视频操作。')
    return this.guarded(job,signal,async()=>{
      const images:Buffer[]=[]
      const frames=[]
      let size=0
      for(const seconds of args.times){
        const {jpeg,...time}=await this.engine.frame({cwd,ffmpeg:job.bins.ffmpeg,signal,meta:job.meta!},seconds)
        size+=jpeg.length
        if(size>6*1024*1024)throw new BrowserError('VIDEO_TOO_LARGE','帧图总大小过大，请减少取帧数量。')
        images.push(jpeg)
        frames.push(time)
      }
      return {data:{videoId:job.id,frames},images}
    })
  }
}
