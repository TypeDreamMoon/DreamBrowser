import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { VideoSource } from '../shared/video-source.js'
import { BrowserError } from '../shared/types.js'
import { mediaRun, type Binaries } from './video-process.js'

export const maxBytes=256*1024*1024
export const maxDuration=1800
export type Quality=360|480|720|1080
export type VideoMeta={
  title:string; duration:number; width:number; height:number; fps:number|null
  codec:string; extension:'webm'|'mp4'; bytes:number; audio:false
}

export function downloadArgs(source:VideoSource, height:Quality) {
  const stream='bv[protocol=https][acodec=none][height<='+height+'][filesize<=?'+maxBytes+']'
  return [
    '--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-remote-components',
    '--no-js-runtimes','--js-runtimes','node:'+process.execPath,
    '--no-cookies','--no-cookies-from-browser','--no-exec','--no-update',
    '--no-playlist','--playlist-items','1','--no-progress','--no-mtime','--no-continue',
    '--no-write-info-json','--no-write-thumbnail','--no-write-subs','--no-download-archive',
    '--downloader','native','--fixup','never','--socket-timeout','15','--retries','1','--extractor-retries','1',
    '--use-extractors',source.site==='youtube'?'youtube':'BiliBili',
    '--match-filters','!is_live & duration <=? '+maxDuration,'--max-filesize',String(maxBytes),
    '--format',stream+'[ext=mp4]/'+stream+'[ext=webm]',
    '--print-to-file','before_dl:%(title)j','title.json','--no-simulate','--output','-','--',source.url,
  ]
}

export const localInput=['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm']
export const movie='source.bin'
export async function downloadVideo(bins:Binaries, source:VideoSource, height:Quality, cwd:string,
                                    signal:AbortSignal, onBytes:(n:number)=>void) {
  await mediaRun(bins['yt-dlp'],downloadArgs(source,height),
    {cwd,signal,timeoutMs:240000,output:join(cwd,movie),limit:maxBytes,onBytes})
}

export async function inspectVideo(bins:Binaries,cwd:string,signal:AbortSignal):Promise<VideoMeta> {
  const file=await stat(join(cwd,movie))
  if(!file.isFile()||!file.size||file.size>maxBytes)throw new BrowserError('VIDEO_TOO_LARGE','视频大小无效或超出 256 MiB。')
  const output=await mediaRun(bins.ffprobe,[...localInput,'-show_entries',
    'format=duration,format_name:stream=codec_type,codec_name,width,height,avg_frame_rate:stream_side_data=rotation',
    '-of','json',movie],{cwd,signal,timeoutMs:15000,limit:64*1024})
  const info=JSON.parse(output.toString('utf8'))
  const [video]=info.streams??[]
  const duration=Number(info.format?.duration)
  const format=info.format?.format_name?.split(',')||[]
  if(info.streams?.length!==1 || video?.codec_type!=='video' ||
     !['h264','hevc','vp9','av1','vp8'].includes(video.codec_name) ||
     !(format.includes('mp4') || format.includes('webm')))
    throw new BrowserError('VIDEO_FORMAT_UNAVAILABLE','只分析单路无音轨 MP4 或 WebM 画面。')
  let {width,height}=video
  if(!Number.isInteger(width) || !Number.isInteger(height) || width<=0 || height<=0 ||
     width>4096 || height>4096 || width*height>8_847_360 || !Number.isFinite(duration) || duration<=0 || duration>maxDuration)
    throw new BrowserError('VIDEO_LIMIT','视频尺寸或时长超限，最长支持 30 分钟。')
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
  return {title,duration,width,height,fps:Number.isFinite(fps)&&fps>0?Math.round(fps*1000)/1000:null,
    codec:video.codec_name,extension:format.includes('mp4')?'mp4':'webm',bytes:file.size,audio:false}
}
