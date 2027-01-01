import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,writeFile,readFile,rm,readdir,link} from 'node:fs/promises'
import {resolve,join,dirname} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {CallToolResultSchema} from '@modelcontextprotocol/sdk/types.js'
import {createServer} from '../server/tools.js'
import {BrowserError,type Args} from '../shared/types.js'
import {movie} from '../server/video-download.js'
import type {VideoEngine} from '../server/video-jobs.js'

const url='https://www.youtube.com/watch?v=Abc_de-1234'
const tab=randomUUID()
const profileId=randomUUID(), other=randomUUID()
const bytes=Buffer.alloc(75000,42)
const jpeg=Buffer.from('ffd8aabbccddeeffffd9','hex')

async function mount(t:TestContext,overrides:Partial<VideoEngine>={}){
  const base=resolve('.tmp/video-mcp')
  await mkdir(base,{recursive:true})
  const root=await mkdtemp(join(base,'test-'))
  const temp=join(root,'temp')
  await mkdir(temp)
  const prevTemp=process.env.DREAMBROWSER_VIDEO_TEMP
  const prevResearch=process.env.DREAMBROWSER_RESEARCH_DIR
  const prevInbox=process.env.DREAMBROWSER_VIDEO_INBOX
  const inbox=join(root,'inbox')
  process.env.DREAMBROWSER_VIDEO_INBOX=inbox
  process.env.DREAMBROWSER_VIDEO_TEMP=temp
  process.env.DREAMBROWSER_RESEARCH_DIR=join(root,'research')
  t.after(async()=>{
    if(prevTemp===undefined)delete process.env.DREAMBROWSER_VIDEO_TEMP
    else process.env.DREAMBROWSER_VIDEO_TEMP=prevTemp
    if(prevResearch===undefined)delete process.env.DREAMBROWSER_RESEARCH_DIR
    else process.env.DREAMBROWSER_RESEARCH_DIR=prevResearch
    if(prevInbox===undefined)delete process.env.DREAMBROWSER_VIDEO_INBOX
    else process.env.DREAMBROWSER_VIDEO_INBOX=prevInbox
    if(dirname(root)===base)await rm(root,{recursive:true,force:true,maxRetries:5})
  })
  const control={connected:true,paused:false,strict:false,allowAllSites:true,allowExport:false,speechEnabled:false,
    mediaConfig:{cacheDir:'',modelDir:'',enabled:false,exportDir:'',inboxDir:''}}
  const info={downloads:0,source:url,revoked:false}
  const server=createServer({
    profiles:async()=>[{profileId,label:'A'},{profileId:other,label:'B'}],
    call:async (_id,name,args)=>{
      if(name==='browser_status'){
        const {mediaConfig,...status}=control
        return args.mediaConfig?{...status,mediaConfig}:status
      }
      if(name==='browser_tabs' && args.videoTab===tab && !info.revoked)return {source:info.source}
      if(name==='browser_export_check'&&args.tab===tab)return {allowed:control.allowExport}
      throw new BrowserError('TAB_DENIED','revoked')
    },
    archive:async()=>{throw Error('unexpected article export')}
  },{
    binaries:async()=>({'yt-dlp':'test',ffprobe:'test',ffmpeg:'test'}),
    download:async(_bins,source,_height,cwd,_signal,onBytes)=>{
      info.downloads++
      assert.equal(source.url,url)
      await writeFile(join(cwd,movie),bytes)
      onBytes(bytes.length)
    },
    inspect:async()=>({title:'test',width:640,height:360,extension:'mp4',fps:30,duration:10,audio:false,bytes:bytes.length,codec:'h264'}),
    preview:async(_ctx,_samples,progress)=>{
      progress(4,4)
      return {timestamps:[0,2,4,7],columns:2,rows:2,cuts:[2,4],warnings:[],jpeg}
    },
    frame:async(_ctx,seconds)=>({jpeg,seconds,requested:seconds,measured:true,previewMaxSide:null}),
    ...overrides
  })
  const client=new Client({name:'test',version:'1'})
  const [left,right]=InMemoryTransport.createLinkedPair()
  await server.connect(left)
  await client.connect(right)
  t.after(()=>client.close())
  const run=async(tool:string,args:Args={},expected?:string)=>{
    const reply=CallToolResultSchema.parse(await client.callTool({name:'browser_'+tool,arguments:{profileId,...args}}))
    const data=reply.structuredContent as Args
    if(expected){assert.equal(reply.isError,true);assert.equal(data.error.code,expected)}
    else assert.ok(!reply.isError,JSON.stringify(data.error))
    return {data,images:reply.content.filter(c=>c.type==='image')}
  }
  return {run,info,control,client,temp,inbox}
}

test('inbox copies only the requested regular video and never contacts a site',async t=>{
  const {run,info,control,inbox,temp}=await mount(t)
  await mkdir(inbox)
  const fileName='中文 素材.mov'
  await writeFile(join(inbox,fileName),bytes)
  await run('video_analyze',{url,transcribe:true},'SPEECH_SOURCE_REQUIRED')
  control.allowAllSites=false
  for(const name of ['../x.mp4','x:y.mp4','LPT².webm','con .mp4','A.txt','C:\\foo\\file.mkv','//net/movie.mp4'])
    await run('video_analyze',{fileName:name},'INVALID_ARGUMENT')
  await writeFile(join(inbox,'secret'),bytes)
  await link(join(inbox,'secret'),join(inbox,'link.mp4'))
  await run('video_analyze',{fileName:'link.mp4'},'VIDEO_INPUT_DENIED')
  const {data}=await run('video_analyze',{fileName})
  assert.equal(data.video.title,fileName)
  assert.equal(data.downloadedBytes,bytes.length)
  assert.equal(data.source,'inbox:'+fileName)
  assert.equal(info.downloads,0)
  await run('video_transcript',{videoId:data.videoId},'NO_TRANSCRIPT')
  await run('video_release',{videoId:data.videoId})
  assert.deepEqual(await readdir(temp),[])
  assert.deepEqual(await readFile(join(inbox,fileName)),bytes)
})

test('video inbox and export root are independently chosen and never guessed',async t=>{
  const {run,control,inbox,temp}=await mount(t)
  delete process.env.DREAMBROWSER_VIDEO_INBOX
  delete process.env.DREAMBROWSER_RESEARCH_DIR
  const fileName='choose-me.mp4'
  await mkdir(inbox)
  await writeFile(join(inbox,fileName),bytes)
  control.mediaConfig.exportDir=dirname(inbox)
  await run('video_analyze',{fileName},'VIDEO_INBOX_REQUIRED')
  assert.deepEqual(await readdir(temp),[])
  control.mediaConfig.exportDir=''
  control.mediaConfig.inboxDir=inbox
  const {data:{videoId}}=await run('video_analyze',{fileName})
  control.allowExport=true
  await run('save_video',{videoId},'EXPORT_DIRECTORY_REQUIRED')
  control.mediaConfig.exportDir=join(dirname(inbox),'导出')
  const saved=await run('save_video',{videoId})
  assert.equal(dirname(saved.data.directory),control.mediaConfig.exportDir)
  control.mediaConfig.inboxDir=dirname(inbox)
  await run('video_frames',{videoId,times:[0]},'VIDEO_INPUT_DENIED')
  await run('video_release',{videoId})
  assert.deepEqual(await readFile(join(inbox,fileName)),bytes)
})

test('changing the video cache affects only new work and cleanup preserves unrelated files',async t=>{
  const {run,control,temp}=await mount(t)
  const dir=join(dirname(temp),'视频 缓存')
  control.mediaConfig.cacheDir=dir
  const {data:a}=await run('video_analyze',{url})
  assert.equal((await readdir(dir)).length,1)
  assert.deepEqual(await readdir(temp),[])
  await writeFile(join(dir,'untouched.txt'),'user content')
  control.mediaConfig.cacheDir=''
  const {data:b}=await run('video_analyze',{url})
  assert.equal((await readdir(temp)).length,1)
  await run('video_frames',{videoId:a.videoId,times:[1]})
  await run('video_release',{videoId:a.videoId})
  assert.deepEqual(await readdir(dir),['untouched.txt'])
  assert.equal((await readdir(temp)).length,1)
  await run('video_release',{videoId:b.videoId})
  assert.deepEqual(await readdir(temp),[])
  control.mediaConfig.cacheDir='../bad'
  await run('video_analyze',{url},'MEDIA_DIRECTORY_INVALID')
})

test('speech requires separate consent, and silent web video stays silent when enabled',async t=>{
  let getsVoice=false
  const {run,control}=await mount(t,{download:async(_bins,_src,_height,cwd,_signal,_progress,voice)=>{
    getsVoice=!!voice
    await writeFile(join(cwd,movie),bytes)
  }})
  await run('video_analyze',{url,speechOnly:true,transcribe:true},'TRANSCRIPTION_DISABLED')
  control.mediaConfig.enabled=control.speechEnabled=true
  const {data}=await run('video_analyze',{url})
  assert.equal(data.video.audio,false)
  assert.equal(getsVoice,false)
  assert.deepEqual(data.overview.warnings,[])
  await run('video_release',{videoId:data.videoId})
})

test('MCP returns image blocks and actual timecodes, reuses one download and only persists on export',async t=>{
  const {run,info,control,temp}=await mount(t)
  const {data,images}=await run('video_analyze',{url:url+'&si=ignored',samples:4})
  assert.equal(data.stage,'ready')
  assert.equal(images[0].mimeType,'image/jpeg')
  assert.deepEqual(data.overview.cuts,[2,4])
  const {videoId}=data
  assert.equal((await run('video_result',{videoId})).images.length,1)
  const details=await run('video_frames',{videoId,times:[2.25,3.5]})
  assert.equal(details.images.length,2)
  assert.deepEqual(details.data.frames.map((f:Args)=>f.seconds),[2.25,3.5])
  assert.equal(info.downloads,1)
  assert.equal((await run('status')).data.videoJobs.length,1)
  assert.equal((await run('status',{profileId:other})).data.videoJobs,undefined)
  await run('video_result',{profileId:other,videoId},'VIDEO_NOT_FOUND')
  await run('save_video',{videoId},'EXPORT_DENIED')
  control.allowExport=true
  const saved=await run('save_video',{videoId,folder:'Research'})
  assert.equal(saved.data.audio,false)
  assert.deepEqual(await readFile(saved.data.videoPath),bytes)
  await run('video_release',{videoId})
  assert.deepEqual(await readdir(temp),[])
  assert.deepEqual(await readFile(saved.data.videoPath),bytes)
  await run('video_result',{videoId},'VIDEO_NOT_FOUND')
})

test('limited mode requires a matching tab and rechecks permission on reads',async t=>{
  const {run,info,control}=await mount(t)
  await run('video_analyze',{url:'https://127.0.0.1/unsafe'},'UNSUPPORTED_VIDEO_URL')
  control.allowAllSites=false
  await run('video_analyze',{url},'VIDEO_SCOPE')
  control.paused=true
  await run('video_analyze',{tab},'PAUSED')
  control.paused=false
  control.strict=true
  await run('video_analyze',{tab},'STRICT_MODE')
  assert.equal(info.downloads,0)
  control.strict=false
  const {data:{videoId}}=await run('video_analyze',{tab})
  info.source='https://youtu.be/ABCD4567890'
  await run('video_frames',{videoId,times:[1]},'TAB_CHANGED')
  info.revoked=true
  await run('video_result',{videoId},'TAB_DENIED')
  await run('video_release',{videoId})
})

test('async download returns immediately, can be polled and cancelled before export',async t=>{
  let stopped=false
  const {run,temp}=await mount(t,{
    download:async(_bins,_source,_height,_cwd,signal)=>{try{await delay(30000,undefined,{signal})}finally{stopped=true}}
  })
  const {data:{videoId,stage}}=await run('video_analyze',{url,waitMs:0})
  assert.equal(stage,'downloading')
  assert.equal((await run('video_result',{videoId,waitMs:20})).data.next,'browser_video_result')
  await run('video_frames',{videoId,times:[0]},'VIDEO_BUSY')
  const stoppedJob=await run('cancel',{taskId:videoId})
  assert.equal(stoppedJob.data.cancelled,true)
  assert.ok(stopped)
  await run('video_result',{videoId},'VIDEO_NOT_FOUND')
  assert.deepEqual(await readdir(temp),[])
})

test('MCP connection close releases temporary media and cancels outstanding work',async t=>{
  const {run,temp,client}=await mount(t)
  await run('video_analyze',{url})
  assert.equal((await readdir(temp)).length,1)
  await client.close()
  for(let n=0;n<100 && (await readdir(temp)).length;n++)await delay(10)
  assert.deepEqual(await readdir(temp),[])
})

test('downloads stop after Chrome pauses and errors are sanitized',async t=>{
  const {run,control,temp}=await mount(t,{
    download:async(_bins,_source,_height,_cwd,signal)=>{await delay(30000,undefined,{signal})}
  })
  const {data:{videoId}}=await run('video_analyze',{url,waitMs:0})
  control.paused=true
  await delay(2100)
  await run('video_result',{videoId},'PAUSED')
  assert.deepEqual(await readdir(temp),[])
})
