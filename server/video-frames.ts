import {BrowserError} from '../shared/types.js'
import {localInput, movie, type VideoMeta} from './video-download.js'
import {mediaRun} from './video-process.js'

type FrameContext={ffmpeg:string; cwd:string; signal:AbortSignal; meta:VideoMeta}
export type Overview={
  timestamps:number[]; columns:number; rows:number; cuts:number[]; warnings:string[]; jpeg:Buffer
}
const sizeLimit=5*1024*1024
const failed=()=>new BrowserError('VIDEO_FRAME_FAILED','无法解码目标画面，请检查视频或换一个时间点。')

function videoInput(seconds:number, measure=false) {
  return ['-nostdin','-hide_banner',...localInput,...(measure?['-v','info','-copyts','-start_at_zero']:[]),
    '-threads','2','-ss',seconds.toFixed(6),'-i',movie,
    '-map','0:v:0','-an','-sn','-dn','-filter_threads','2']
}
function jpegArgs() {
  return ['-frames:v','1','-c:v','mjpeg','-q:v','3','-threads','1','-f','image2pipe','pipe:1']
}
function checkedJpeg(frame:Buffer) {
  if(frame.length<8 || frame.readUInt16BE(0)!==0xffd8 || frame.readUInt16BE(frame.length-2)!==0xffd9) throw failed()
  return frame
}

function guardTime(seconds:number,meta:VideoMeta) {
  if(!Number.isFinite(seconds) || seconds<0 || seconds>=meta.duration)
    throw new BrowserError('VIDEO_TIME_RANGE','取帧时间必须在视频时长内，单位为秒。')
}

// Inputs are restricted to validated local MP4/WebM files. Use accurate input
// seeking and never embed a site title, subtitle, or URL in an FFmpeg filter.
async function seek(ctx:FrameContext,seconds:number,filter:string[],limit:number) {
  guardTime(seconds,ctx.meta)
  const {ffmpeg,cwd,signal,meta}=ctx
  // Accurate seeks between the last frame PTS and the end of the stream
  // may return no bytes. Retry just behind that point and report the real PTS.
  const step=1/(meta.fps||24)
  const positions=[seconds]
  if(meta.duration-seconds<=Math.max(.5,step*2)){
    positions.push(Math.max(0,seconds-step),Math.max(0,seconds-Math.max(.5,step*2)))
  }
  for(const position of new Set(positions)){
    let actual:number|undefined
    const bytes=await mediaRun(ffmpeg,[...videoInput(position,true),...filter],
      {cwd,signal,timeoutMs:12000,limit,allowEmpty:true,onFrameTime:t=>{actual=t}})
    if(bytes.length)return {bytes,requested:seconds,seconds:actual??position,measured:actual!==undefined}
  }
  throw failed()
}

export async function detailFrame(ctx:FrameContext,seconds:number) {
  // Only constrain the JPEG returned over MCP, never the downloaded stream.
  for(const side of [0,2560,1600]){
    const resize=side?"scale='min("+side+",iw)':'min("+side+",ih)':force_original_aspect_ratio=decrease:flags=lanczos,":''
    try {
      const {bytes,...time}=await seek(ctx,seconds,['-vf',resize+'setsar=1,showinfo','-fps_mode','passthrough',...jpegArgs()],sizeLimit)
      return {jpeg:checkedJpeg(bytes),...time,previewMaxSide:side||null}
    } catch(e) {
      if(!(e instanceof BrowserError) || e.code!=='VIDEO_TOO_LARGE' || side===1600)throw e
    }
  }
  throw failed()
}

async function detectCuts({ffmpeg,cwd,signal}:FrameContext) {
  const output=await mediaRun(ffmpeg,[...videoInput(0),'-vf',
    "fps=4,scale=160:90:flags=fast_bilinear,format=rgb24,select='gt(scene,0.22)',metadata=mode=print:key=lavfi.scene_score:file=-",
    '-f','null','-'],{cwd,signal,limit:1024*1024,timeoutMs:45000,allowEmpty:true})
  const candidates=[...output.toString('utf8').matchAll(/pts_time:([\d.]+)\s+lavfi\.scene_score=([\d.]+)/g)]
    .map(match=>({seconds:Number(match[1]),score:Number(match[2])}))
    .filter(item=>item.seconds>0 && Number.isFinite(item.score))
  return candidates.sort((a,b)=>b.score-a.score).slice(0,120)
}

// Keep the beginning and end, reserve about half the sample budget for cuts,
// then fill uncovered intervals by their duration.
export function timeline(meta:VideoMeta, samples:number, cuts:number[]):number[] {
  const last=Math.max(0,meta.duration-1/(meta.fps || 12))
  const count=Math.max(1,Math.min(samples,Math.round(meta.duration*(meta.fps || samples))))
  if(count===1 || last<.001)return [0]
  const times=[0,last]
  const gap=last/(count-1)
  for(const sec of cuts){
    if(times.length>=Math.min(count,2+Math.floor(count/2)))break
    if(sec>0 && sec<last && times.every(value=>Math.abs(sec-value)>gap*.4))times.push(sec)
  }
  if(times.length===2){
    for(let i=1;i<count-1;i++)times.push(last*i/(count-1))
  }else while(times.length<count){
    times.sort((a,b)=>a-b)
    let index=1
    for(let i=2;i<times.length;i++){
      if(times[i]-times[i-1]>times[index]-times[index-1])index=i
    }
    times.push((times[index]+times[index-1])/2)
  }
  return [...new Set(times.map(n=>Math.floor(n*1000)/1000))].sort((a,b)=>a-b)
}

// Pixel timecodes keep previews reproducible without depending on installed
// fonts or enabling the filter expression language for user text.
const glyphs: Record<string,number[]> = {
  '0':[14,17,19,21,25,17,14], '1':[4,12,4,4,4,4,14], '2':[14,17,1,2,4,8,31],
  '3':[30,1,1,14,1,1,30], '4':[2,6,10,18,31,2,2], '5':[31,16,16,30,1,1,30],
  '6':[14,16,16,30,17,17,14], '7':[31,1,2,4,8,8,8], '8':[14,17,17,14,17,17,14],
  '9':[14,17,17,15,1,1,14], ':':[0,4,4,0,4,4,0], '.':[0,0,0,0,0,4,4],
}
export function timeLabel(seconds:number) {
  const ms=Math.round(seconds*1000)
  const hours=Math.floor(ms/3600000)
  return (hours?String(hours).padStart(2,'0')+':':'')+
    String(Math.floor(ms/60000)%60).padStart(2,'0')+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
    +'.'+String(ms%1000).padStart(3,'0')
}

function stamp(raw:Buffer, width:number,x:number,y:number,label:string,color:number) {
  for (const symbol of label){
    const glyph=glyphs[symbol]
    for(let row=0;row<7;row++)for(let col=0;col<5;col++){
      if(!(glyph[row] & (16>>col)))continue
      for(let dy=0;dy<2;dy++)for(let dx=0;dx<2;dx++){
        const index=((y+row*2+dy)*width+x+col*2+dx)*3
        raw.writeUIntBE(color,index,3)
      }
    }
    x+=14
  }
}

export async function storyboard(ctx:FrameContext,samples:number,onFrame:(count:number,total:number)=>void):Promise<Overview> {
  const {meta,ffmpeg,cwd,signal}=ctx
  const warnings:string[]=[]
  let candidates:Awaited<ReturnType<typeof detectCuts>>=[]
  if(meta.duration<=600){
    try { candidates=await detectCuts(ctx) }
    catch { signal.throwIfAborted(); warnings.push('本次未取得切镜数据，已改用均匀采样。') }
  } else warnings.push('超过 10 分钟的长视频按时间均匀采样，未全片检测切镜。')
  const prioritized=candidates.map(c=>c.seconds).filter(t=>t<meta.duration)
  const timestamps=timeline(meta,samples,prioritized)
  const landscape=meta.width>=meta.height
  const columns=Math.min(timestamps.length,landscape?(samples<=6?2:samples<=12?3:4):4)
  const rows=Math.ceil(timestamps.length/columns)
  const w=landscape?416:256,h=landscape?234:396, margin=8, caption=32
  const width=columns*(w+margin)+margin
  const height=rows*(h+caption+margin)+margin
  const raw=Buffer.alloc(width*height*3,Buffer.from([16,26,31]))
  onFrame(0,timestamps.length)
  for(let i=0;i<timestamps.length;i++){
    signal.throwIfAborted()
    const seconds=timestamps[i]
    const filter='scale='+w+':'+h+':force_original_aspect_ratio=decrease:flags=bicubic,pad='+w+':'+h+':(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
    const {bytes:frame,measured,seconds:actual}=await seek(ctx,seconds,['-vf',filter+',showinfo','-frames:v','1',
      '-fps_mode','passthrough','-pix_fmt','rgb24','-c:v','rawvideo','-threads','1','-f','rawvideo','pipe:1'],
      w*h*3)
    timestamps[i]=actual
    if(!measured && !warnings.includes('部分时间码为请求时间。'))warnings.push('部分时间码为请求时间。')
    if(frame.length!==w*h*3)throw failed()
    const x=margin+(i%columns)*(w+margin), y=margin+Math.floor(i/columns)*(h+caption+margin)
    for(let row=0;row<h;row++)frame.copy(raw,((y+row)*width+x)*3,row*w*3,(row+1)*w*3)
    stamp(raw,width,x+8,y+h+9,String(i+1).padStart(2,'0'),0x62e4bb)
    const label=timeLabel(timestamps[i])
    stamp(raw,width,x+w-6-label.length*14,y+h+9,label,0xeaf3fa)
    onFrame(i+1,timestamps.length)
  }
  const jpeg=checkedJpeg(await mediaRun(ffmpeg,['-nostdin','-v','error','-f','rawvideo','-pix_fmt','rgb24',
    '-s',width+'x'+height,'-i','pipe:0',...jpegArgs()],{cwd,signal,input:raw,timeoutMs:12000,limit:sizeLimit}))
  return {timestamps,columns,rows,cuts:prioritized.sort((a,b)=>a-b),warnings,jpeg}
}
