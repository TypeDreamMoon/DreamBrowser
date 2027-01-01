import {access,readFile,stat,unlink,writeFile} from 'node:fs/promises'
import {dirname,isAbsolute,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {BrowserError} from '../shared/types.js'
import {mediaRun} from './video-process.js'
import {localInput,movie} from './video-download.js'

const sampleRate=16000
const chunkSeconds=120
export type Segment={start:number;end:number;text:string}
export type AudioAnalysis={
  duration:number; peakDbFS:number|null; rmsDbFS:number|null; quietSeconds:number
  loudest:Array<{start:number;rmsDbFS:number}>; segments:Segment[]; languages:string[]
  transcribed:boolean
}

export async function speechTools() {
  const folder=join(dirname(fileURLToPath(import.meta.url)),'speech')
  const cli=process.env.DREAMBROWSER_WHISPER || join(folder,process.platform==='win32'?'whisper-cli.exe':'whisper-cli')
  const model=process.env.DREAMBROWSER_WHISPER_MODEL || join(folder,'ggml-small-q5_1.bin')
  try {
    if(process.platform==='win32' && !/\.exe$/i.test(cli))throw Error()
    for(const path of [cli,model]){
      if(!isAbsolute(path) || /^[/\\]{2}/.test(path) || !(await stat(path)).isFile())throw Error()
      await access(path)
    }
  } catch {throw new BrowserError('WHISPER_MISSING','本机未找到 whisper-cli 和模型，请先执行 DreamBrowser.ps1 -Action InstallSpeech 或配置本地路径。')}
  return {cli,model}
}

function wav(pcm:Buffer) {
  const header=Buffer.alloc(44)
  header.write('RIFF',0)
  header.writeUInt32LE(pcm.length+36,4)
  header.write('WAVEfmt ',8)
  header.writeUInt32LE(16,16)
  header.writeUInt16LE(1,20)
  header.writeUInt16LE(1,22)
  header.writeUInt32LE(sampleRate,24)
  header.writeUInt32LE(sampleRate*2,28)
  header.writeUInt16LE(2,32)
  header.writeUInt16LE(16,34)
  header.write('data',36)
  header.writeUInt32LE(pcm.length,40)
  return Buffer.concat([header,pcm])
}

async function recognize(tools:Awaited<ReturnType<typeof speechTools>>,cwd:string,signal:AbortSignal,
                         pcm:Buffer,language:string,offset:number,output:AudioAnalysis) {
  const input=join(cwd,'voice-segment.wav')
  const path=join(cwd,'speech-result.json')
  const duration=pcm.length/2/sampleRate
  try{
    await writeFile(input,wav(pcm),{flag:'wx',mode:0o600,signal})
    await mediaRun(tools.cli,['-m',tools.model,'-f','voice-segment.wav','-l',language,'-t','4',
      '-ng','-np','-oj','-of','speech-result'],{cwd,signal,timeoutMs:600000,limit:1048576,allowEmpty:true})
    if((await stat(path)).size>4194304)throw Error()
    const json=JSON.parse(await readFile(path,'utf8'))
    if(!Array.isArray(json.transcription))throw Error()
    if(typeof json.result?.language==='string' && /^[a-z]{2,3}$/.test(json.result.language) &&
        !output.languages.includes(json.result.language))output.languages.push(json.result.language)
    for(const seg of json.transcription) {
      const from=Math.max(0,Number(seg.offsets?.from)/1000)
      const to=Math.min(duration,Number(seg.offsets?.to)/1000)
      if(!(to>from) || typeof seg.text!=='string')continue
      const text=seg.text.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/-->/g,'→').trim().slice(0,4096)
      if(text)output.segments.push({start:offset+from,end:offset+to,text})
    }
  }catch{
    signal.throwIfAborted()
    throw new BrowserError('TRANSCRIPTION_FAILED','本地语音识别失败，请检查模型、语言和运行环境。')
  }finally{
    await Promise.all([input,path].map(p=>unlink(p).catch(()=>{})))
  }
}

function db(power:number) {
  return power>0?Math.round(100*Math.log10(power))/10:null
}

// Decode bounded PCM windows, never retain the entire soundtrack in memory.
export async function analyzeAudio(ffmpeg:string,cwd:string,duration:number,signal:AbortSignal,
                                   transcribe:boolean,language:string,onProgress:(done:number,total:number)=>void) {
  const tools=transcribe?await speechTools():undefined
  const out:AudioAnalysis={duration:0,peakDbFS:null,rmsDbFS:null,quietSeconds:0,loudest:[],segments:[],languages:[],transcribed:transcribe}
  const total=Math.ceil(duration/chunkSeconds)
  onProgress(0,total)
  let peak=0,power=0,count=0,quiet=0
  for(let chunk=0;chunk<total;chunk++){
    const start=chunk*chunkSeconds
    const pcm=await mediaRun(ffmpeg,['-nostdin','-hide_banner',...localInput,'-ss',String(start),'-i',movie,
      '-map','0:a:0','-vn','-sn','-dn','-ac','1','-ar',String(sampleRate),'-t',String(chunkSeconds),
      '-c:a','pcm_s16le','-f','s16le','pipe:1'],{cwd,signal,timeoutMs:60000,limit:(chunkSeconds+1)*sampleRate*2,allowEmpty:true})
    if(!pcm.length)break
    const frames=Math.floor(pcm.length/2)
    let audible=false
    for(let sec=0;sec<frames;sec+=sampleRate){
      let sum=0
      const end=Math.min(sec+sampleRate,frames)
      for(let frame=sec;frame<end;frame+=sampleRate/10){
        const stop=Math.min(end,frame+sampleRate/10)
        let energy=0
        for(let i=frame;i<stop;i++){
          const value=pcm.readInt16LE(i*2)/32768
          peak=Math.max(peak,Math.abs(value))
          energy+=value*value
        }
        if(energy/(stop-frame)<10**(-4.5))quiet+=stop-frame
        else audible=true
        sum+=energy
      }
      power+=sum
      const rmsDbFS=db(sum/(end-sec))
      if(rmsDbFS!==null)out.loudest.push({start:start+sec/sampleRate,rmsDbFS})
    }
    out.loudest.sort((a,b)=>b.rmsDbFS-a.rmsDbFS)
    out.loudest.length=Math.min(out.loudest.length,12)
    count+=frames
    if(tools && audible)await recognize(tools,cwd,signal,pcm,language,start,out)
    onProgress(chunk+1,total)
  }
  if(!count)throw new BrowserError('AUDIO_UNAVAILABLE','没有可解码的音轨。')
  out.duration=count/sampleRate
  out.peakDbFS=db(peak*peak)
  out.rmsDbFS=db(power/count)
  out.quietSeconds=Math.round(quiet*1000/sampleRate)/1000
  return out
}

function srtTime(seconds:number) {
  const ms=Math.round(seconds*1000)
  return [Math.floor(ms/3600000),Math.floor(ms/60000)%60,Math.floor(ms/1000)%60]
    .map(v=>String(v).padStart(2,'0')).join(':')+','+String(ms%1000).padStart(3,'0')
}
export function srt(segments:Segment[]) {
  return segments.map(({start,end,text},i)=>String(i+1)+'\n'+srtTime(start)+' --> '+srtTime(end)+'\n'+text.replace(/[<>]/g,v=>v==='<'?'＜':'＞')+'\n').join('\n')
}
