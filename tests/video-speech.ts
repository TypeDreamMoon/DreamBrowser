// Opt-in integration with a caller-supplied spoken WAV (about 10 seconds).
// The real packaged server, ffmpeg, Whisper and an isolated Chrome profile
// are used. Only locally generated video and an offline speech track are read.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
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
const cacheDir=join(run,'自定义视频缓存')
const download=process.env.DREAMBROWSER_TEST_DOWNLOAD_SPEECH==='1'
const modelDir=download?join(run,'模型 位置'):process.env.DREAMBROWSER_TEST_MODEL_DIR||''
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
  let panel=await browser.openPanel()
  await client.connect(transport)
  assert.equal((await client.listTools()).tools.length,28)
  for(let i=0;i<80 && !(await runTool('profiles')).profiles.length;i++)await delay(100)
  assert.equal((await runTool('profiles')).profiles.length,1,'waiting for the isolated registered host')
  assert.equal((await runTool('status')).videoProtocol,2)
  const state=()=>panel.evaluate(async()=>(
    await chrome.runtime.sendMessage({type:'ui',action:'state'})).result.media)
  const click=async(id:string)=>{
    const ok=await panel.evaluate(key=>{
      const button=document.getElementById(key) as HTMLButtonElement
      if(!button || button.hidden || button.disabled)return false
      button.click()
      return true
    },id)
    assert.ok(ok,id+' must be available')
  }
  async function waitFor(id:string,timeout=8000){
    const end=Date.now()+timeout
    do{
      if(await panel.evaluate(key=>{
        const button=document.getElementById(key) as HTMLButtonElement
        return !!button && !button.disabled && !button.hidden
      },id))return
      await delay(120)
    }while(Date.now()<end)
    throw Error('Timed out on '+id+': '+(await state()).message)
  }
  const params={fileName,language:process.env.DREAMBROWSER_TEST_LANGUAGE||'auto',waitMs:0,samples:4}
  await runTool('video_analyze',{...params,transcribe:true},'TRANSCRIPTION_DISABLED')
  assert.equal((await state()).enabled,false)
  await click('settings')
  await click('mediaSettings')
  await waitFor('chooseModel')
  await panel.evaluate(({cacheDir,modelDir})=>{
    for(const [id,value] of Object.entries({cacheDir,modelDir})){
      const field=document.getElementById(id) as HTMLInputElement
      field.value=value
      field.dispatchEvent(new Event('input',{bubbles:true}))
    }
  },{cacheDir,modelDir})
  await click('saveMedia')
  await waitFor('chooseModel')
  assert.equal((await state()).cacheDir,cacheDir)
  assert.equal((await state()).modelDir,modelDir)
  if(download){
    assert.equal((await state()).phase,'missing')
    await click('installSpeech')
    await waitFor('cancelSpeech')
    assert.equal((await state()).phase,'downloading')
    await click('cancelSpeech')
    await waitFor('installSpeech',15000)
    assert.equal((await state()).phase,'missing')
    await click('installSpeech')
    await waitFor('cancelSpeech')
    await click('generalSettings')
    let bytes=0
    const deadline=Date.now()+600000
    for(;;){
      const snapshot=await state()
      if(snapshot.phase==='installed')break
      assert.equal(snapshot.phase,'downloading',snapshot.message)
      assert.ok(Date.now()<deadline && snapshot.bytes>=bytes)
      bytes=snapshot.bytes
      await delay(100)
    }
    assert.ok(bytes>0)
    assert.deepEqual(await readdir(modelDir),['DreamBrowser-Whisper'])
    assert.equal((await readdir(join(modelDir,'DreamBrowser-Whisper'))).length,14)
    await click('mediaSettings')
    console.log('PASS real panel cancellation, download progress, SHA-256 and install in a custom directory')
  }
  await waitFor('enableSpeech')
  assert.equal((await state()).enabled,false)
  await click('enableSpeech')
  await waitFor('chooseModel')
  assert.equal((await runTool('status')).speechEnabled,true)
  await browser.close()
  browser=await browser.restart()
  panel=await browser.openPanel()
  for(let n=0;n<80 && !(await runTool('profiles')).profiles.length;n++)await delay(100)
  assert.equal((await state()).enabled,true)
  assert.equal((await state()).cacheDir,cacheDir)
  assert.equal((await state()).modelDir,modelDir)
  assert.ok(!JSON.stringify(await runTool('status')).includes('自定义视频缓存'))
  await mkdir(cacheDir)
  await writeFile(join(cacheDir,'keep.txt'),'preserve')
  const {videoId}=await runTool('video_analyze',params)
  let result:Args={}
  for(let i=0;i<20 && result.stage!=='ready';i++)result=await runTool('video_result',{videoId,waitMs:10000})
  assert.equal(result.stage,'ready')
  assert.equal((await readdir(cacheDir)).length,2)
  assert.deepEqual(await readdir(temp),[])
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
  assert.deepEqual(await readdir(cacheDir),['keep.txt'])
  assert.deepEqual(await readdir(inbox),[fileName])
  await click('settings')
  await click('mediaSettings')
  await waitFor('enableSpeech')
  await click('enableSpeech')
  await waitFor('chooseModel')
  assert.equal((await runTool('status')).speechEnabled,false)
  await runTool('video_analyze',{...params,transcribe:true},'TRANSCRIPTION_DISABLED')
  assert.equal((await state()).phase,'installed')
  await click('resetMedia')
  await click('saveMedia')
  await waitFor('chooseModel')
  assert.equal((await state()).cacheDir,'')
  assert.equal((await state()).modelDir,'')
  console.log('PASS explicit enable/disable, Chrome restart, isolated cache, cleanup and reset')
  console.log('PASS packaged stdio, inbox without yt-dlp, offline speech after 02:00, transcript pages, SRT and cleanup',
    {segments:segments.length,languages:result.audio.languages,peak:result.audio.peakDbFS,rms:result.audio.rmsDbFS})
}finally{
  await client.close()
  await browser?.close()
  if(dirname(run)===scratch)await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
