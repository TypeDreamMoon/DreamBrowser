// Opt-in integration with a caller-supplied spoken WAV (about 10 seconds).
// The real packaged server, ffmpeg, Whisper and an isolated Chrome profile
// are used. Only locally generated video and an offline speech track are read.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,readdir,rm} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {CallToolResultSchema} from '@modelcontextprotocol/sdk/types.js'
import {mediaBinaries} from '../server/video-process.js'
import {launchExtension} from './fixtures/driver.js'
import type {Args} from '../shared/types.js'

const wav=process.env.DREAMBROWSER_TEST_SPEECH_WAV
assert.ok(wav && /\.wav$/i.test(wav),'set DREAMBROWSER_TEST_SPEECH_WAV to a test recording')
const root=resolve(process.argv[2]||'dist')
const scratch=resolve('.tmp/video-speech')
const {ffmpeg,ffprobe}=await mediaBinaries(true)
await mkdir(scratch,{recursive:true})
const run=await mkdtemp(join(scratch,'case-'))
const inbox=join(run,'inbox'),temp=join(run,'temp'),exports=join(run,'research')
const fileName='语音测试.mp4'
const env:Record<string,string>={
  DREAMBROWSER_RUN_DIR:join(run,'native'),DREAMBROWSER_VIDEO_INBOX:inbox,
  DREAMBROWSER_VIDEO_TEMP:temp,DREAMBROWSER_RESEARCH_DIR:exports,
  DREAMBROWSER_FFMPEG:ffmpeg,DREAMBROWSER_FFPROBE:ffprobe,
  DREAMBROWSER_YTDLP:join(run,'no-downloader.exe'),
}
for(const key of ['DREAMBROWSER_WHISPER','DREAMBROWSER_WHISPER_MODEL'])
  if(process.env[key])env[key]=process.env[key]
process.env.DREAMBROWSER_RUN_DIR=env.DREAMBROWSER_RUN_DIR
const client=new Client({name:'speech-test',version:'1'})
const transport=new StdioClientTransport({command:process.execPath,args:[join(root,'server.mjs')],env})
let browser:Awaited<ReturnType<typeof launchExtension>>|undefined
async function runTool(tool:string,args:Args={},error?:string){
  const result=CallToolResultSchema.parse(await client.callTool({name:'browser_'+tool,arguments:args}))
  const data=result.structuredContent as Args
  if(error)assert.equal(data.error?.code,error)
  else assert.ok(!result.isError,tool+' '+JSON.stringify(data.error))
  return data
}
try{
  await mkdir(inbox)
  await mkdir(temp)
  // Put all speech AFTER the first window. Returned timestamps must not reset to zero.
  execFileSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=320x180:r=2:d=135',
    '-i',resolve(wav),'-af','adelay=120000:all=1','-t','135','-c:v','libx264','-g','4','-c:a','aac',
    '-movflags','+faststart',join(inbox,fileName)],{cwd:run,windowsHide:true})
  browser=await launchExtension(join(root,'extension'),run)
  await client.connect(transport)
  assert.equal((await client.listTools()).tools.length,28)
  for(let i=0;i<80 && !(await runTool('profiles')).profiles.length;i++)await delay(100)
  assert.equal((await runTool('profiles')).profiles.length,1)
  assert.equal((await runTool('status')).videoProtocol,2)
  const panel=await browser.openPanel()
  const params={fileName,transcribe:true,language:process.env.DREAMBROWSER_TEST_LANGUAGE||'auto',waitMs:0,samples:4}
  const {videoId}=await runTool('video_analyze',params)
  let result:Args={}
  for(let i=0;i<20 && result.stage!=='ready';i++)result=await runTool('video_result',{videoId,waitMs:10000})
  assert.equal(result.stage,'ready')
  assert.ok(result.video.audio && result.audio.transcribed && result.audio.segmentCount>0)
  assert.ok(result.audio.quietSeconds>=119 && result.audio.loudest[0].start>=120)
  let offset:number|null=0
  const segments:Args[]=[]
  while(offset!==null){
    const page=await runTool('video_transcript',{videoId,offset,limit:1})
    assert.equal(page.segments.length,1)
    segments.push(...page.segments)
    assert.ok(page.nextOffset===null || page.nextOffset===offset+1)
    offset=page.nextOffset
  }
  assert.equal(segments.length,result.audio.segmentCount)
  assert.ok(segments.every(s=>s.start>=120 && s.end>s.start && s.end<=135 && s.text.length))
  const expected=process.env.DREAMBROWSER_TEST_PHRASE
  if(expected){
    // Equivalent written forms can vary with the model and recording.
    const text=segments.map(s=>s.text).join('')
    assert.ok(expected.split('|').some(s=>s && text.includes(s)),'test phrase missing from transcript')
  }
  await runTool('save_video',{videoId},'EXPORT_DENIED')
  assert.ok(await panel.evaluate(async()=>(
    await chrome.runtime.sendMessage({type:'ui',action:'settings',allowExport:true})).ok))
  const saved=await runTool('save_video',{videoId})
  assert.ok(saved.directory.startsWith(exports))
  const transcript=await readFile(saved.transcriptPath,'utf8')
  const manifest=JSON.parse(await readFile(saved.manifestPath,'utf8'))
  assert.equal(manifest.transcript.sha256,createHash('sha256').update(transcript).digest('hex'))
  assert.deepEqual(manifest.audio.segments,segments)
  assert.match(transcript,/00:02:\d\d,\d{3} --> /)
  assert.deepEqual(await readFile(saved.videoPath),await readFile(join(inbox,fileName)))
  await runTool('video_release',{videoId})
  assert.deepEqual(await readdir(temp),[])
  assert.deepEqual(await readdir(inbox),[fileName])
  console.log('PASS packaged stdio, inbox without yt-dlp, offline speech after 02:00, transcript pages, SRT and cleanup',
    {segments:segments.length,languages:result.audio.languages,peak:result.audio.peakDbFS,rms:result.audio.rmsDbFS})
}finally{
  await client.close()
  await browser?.close()
  if(dirname(run)===scratch)await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
