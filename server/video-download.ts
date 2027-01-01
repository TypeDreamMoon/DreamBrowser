import { readFile, stat, rename, unlink, open } from 'node:fs/promises'
import { join } from 'node:path'
import { freemem } from 'node:os'
import { extractors, type VideoSource } from '../shared/video-source.js'
import { BrowserError } from '../shared/types.js'
import { checkSpace,mediaRun, type Binaries } from './video-process.js'

export type Quality=number|'best'
export type VideoMeta={
  title:string; duration:number; width:number; height:number; fps:number|null
  codec:string; extension:'webm'|'mp4'|'mkv'|'mov'; bytes:number; audio:boolean; audioCodec?:string
}

export function downloadArgs(source:VideoSource, height:Quality, mode:'visual'|'speech'|'voice-track'='visual') {
  const quality=height==='best'?'':'[height<='+height+']'
  const stream='bv[protocol=https][acodec=none]'+quality+"[ext~='^(mp4|webm)$']"
  const filter=mode==='voice-track'?"ba[protocol=https][ext~='^(m4a|webm|mp4)$']":mode==='speech'?
    stream+'/b[protocol=https]'+quality+"[ext~='^(mp4|webm)$']":stream
  return [
    '--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-remote-components',
    '--no-js-runtimes','--js-runtimes','node:'+process.execPath,
    '--no-cookies','--no-cookies-from-browser','--no-exec','--no-update',
    '--no-playlist','--playlist-items','1','--no-progress','--no-mtime','--no-continue',
    '--no-write-info-json','--no-write-thumbnail','--no-write-subs','--no-download-archive',
    '--downloader','native','--fixup','never','--socket-timeout','15','--retries','1','--extractor-retries','1',
    '--use-extractors',extractors[source.site],
    '--match-filters','!is_live','--format-sort','res,fps,codec','--format',filter,
    ...(mode==='voice-track'?[]:['--print-to-file','before_dl:%(title)j','title.json']),
    '--no-simulate','--output','-','--',source.url,
  ]
}

export const localInput=['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm']
export const movie='source.bin'
export async function downloadVideo(bins:Binaries, source:VideoSource, height:Quality, cwd:string,
                                    signal:AbortSignal, onBytes:(n:number)=>void, speechOnly=false) {
  await mediaRun(bins['yt-dlp'],downloadArgs(source,height,speechOnly?'speech':'visual'),
    {cwd,signal,timeoutMs:240000,output:join(cwd,movie),limit:Number.MAX_SAFE_INTEGER,onBytes})
  if (!speechOnly)return
  const visual=await inspectVideo(bins,cwd,signal,true)
  if(visual.audio)return
  // A declared speech-only recording may have separate picture and voice
  // streams. The audio selector is never used for ordinary public links.
  const audio='voice.bin'
  await mediaRun(bins['yt-dlp'],downloadArgs(source,height,'voice-track'),
    {cwd,signal,timeoutMs:240000,output:join(cwd,audio),limit:Number.MAX_SAFE_INTEGER,onBytes:n=>onBytes(visual.bytes+n)})
  await combineSpeech(bins,cwd,signal)
}

export async function combineSpeech(bins:Binaries,cwd:string,signal:AbortSignal) {
  const visual=join(cwd,movie), audio=join(cwd,'voice.bin'), result=join(cwd,'combined.mkv')
  await checkSpace(cwd,(await stat(visual)).size+(await stat(audio)).size)
  await mediaRun(bins.ffmpeg,['-nostdin','-n','-progress','pipe:1','-nostats',...localInput,'-i',movie,...localInput,'-i','voice.bin','-map','0:v:0',
    '-map','1:a:0','-map_metadata','-1','-map_chapters','-1','-c','copy','-f','matroska','combined.mkv'],
    {cwd,signal,timeoutMs:240000,limit:1024,allowEmpty:true,progressOnly:true})
  signal.throwIfAborted()
  await rename(result,visual)
  await unlink(audio)
}

export async function inspectVideo(bins:Binaries,cwd:string,signal:AbortSignal,allowAudio=false):Promise<VideoMeta> {
  const file=await stat(join(cwd,movie))
  if(!file.isFile()||!Number.isSafeInteger(file.size)||file.size<=0)throw new BrowserError('VIDEO_INVALID','视频大小无效。')
  const output=await mediaRun(bins.ffprobe,[...localInput,'-show_entries',
    'format=duration,format_name:format_tags=major_brand:stream=codec_type,codec_name,width,height,avg_frame_rate,duration:stream_side_data=rotation:stream_disposition=attached_pic',
    '-of','json',movie],{cwd,signal,timeoutMs:15000,limit:64*1024})
  const info=JSON.parse(output.toString('utf8'))
  const streams=info.streams??[]
  const videos=streams.filter((s:{codec_type:string;disposition?:{attached_pic?:number}})=>s.codec_type==='video' && !s.disposition?.attached_pic)
  const audio=streams.find((s:{codec_type:string})=>s.codec_type==='audio')
  const [video]=videos
  const duration=Number(video?.duration)>0?Number(video.duration):Number(info.format?.duration)
  const format=info.format?.format_name?.split(',')||[]
  if(videos.length!==1 || (!allowAudio && streams.length!==1) ||
     !['h264','hevc','vp9','av1','vp8','mpeg4','prores','mjpeg'].includes(video.codec_name) ||
     !(format.includes('mp4') || format.includes('webm')))
    throw new BrowserError('VIDEO_FORMAT_UNAVAILABLE','请提供含单路画面的 MP4、MOV、MKV 或 WebM。普通网络链接只选择独立画面流。')
  let {width,height}=video
  if(!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width<=0 || height<=0 ||
     !Number.isFinite(duration) || duration<=0 || !Number.isSafeInteger(Math.ceil(duration*1000)))
    throw new BrowserError('VIDEO_INVALID','视频尺寸或时长无效。')
  if(width*height*48>freemem())throw new BrowserError('VIDEO_MEMORY','当前内存不足以安全解码该视频，请降低清晰度。')
  if(video.side_data_list?.some((item:{rotation:number})=>Math.abs(item.rotation)%180===90))
    [width,height]=[height,width]
  const [a,b]=String(video.avg_frame_rate).split('/').map(Number)
  const fps=a/b
  let title=''
  try {
    const path=join(cwd,'title.json')
    if((await stat(path)).size<=16384){
      const value=JSON.parse(await readFile(path,'utf8'))
      if(typeof value==='string')title=value.replace(/https?:\/\/\S+/ig,'[链接]').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,200)
    }
  } catch { /* A missing title is not a reason to discard verified frames. */ }
  let extension:VideoMeta['extension']=String(info.format?.tags?.major_brand).trim()==='qt'?'mov':'mp4'
  if(format.includes('matroska')){
    const header=Buffer.alloc(4096)
    const stream=await open(join(cwd,movie),'r')
    try{await stream.read(header,0,header.length,0)}finally{await stream.close()}
    extension=header.includes('webm')?'webm':'mkv'
  }
  return {title,duration,width,height,fps:Number.isFinite(fps)&&fps>0?Math.round(fps*1000)/1000:null,
    codec:video.codec_name,extension,bytes:file.size,audio:!!audio,...(audio?{audioCodec:audio.codec_name}:{})}
}
