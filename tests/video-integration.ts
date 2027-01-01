// Opt-in local integration. Requires a registered host and real media tools.
// Use a generated silent DASH fixture. No external video URL is contacted.
import {execFileSync} from 'node:child_process'
import {createReadStream} from 'node:fs'
import {createServer as http} from 'node:http'
import {once} from 'node:events'
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile,stat} from 'node:fs/promises'
import {resolve,join,dirname} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {CallToolResultSchema} from '@modelcontextprotocol/sdk/types.js'
import {createServer} from '../server/tools.js'
import {profiles,call} from '../server/client.js'
import {archive} from '../server/archive.js'
import {downloadArgs,inspectVideo,movie} from '../server/video-download.js'
import {mediaBinaries,mediaRun} from '../server/video-process.js'
import {detailFrame,storyboard} from '../server/video-frames.js'
import {launchExtension} from './fixtures/driver.js'
import type {Args} from '../shared/types.js'

const bins=await mediaBinaries()
const root=resolve('.tmp/video-integration')
await mkdir(root,{recursive:true})
const run=await mkdtemp(join(root,'probe-'))
const temp=join(run,'media')
const resultDir=join(run,'research')
process.env.DREAMBROWSER_RUN_DIR=join(run,'native')
process.env.DREAMBROWSER_RESEARCH_DIR=resultDir
process.env.DREAMBROWSER_VIDEO_TEMP=temp
const url='https://youtu.be/Abc_de-1234'
const client=new Client({name:'video-integration',version:'1'})
let chromeSession:Awaited<ReturnType<typeof launchExtension>>|undefined
let downloads=0,block=false,largeSize=0
const service=http()
try {
  await mkdir(temp)
  execFileSync(bins.ffmpeg,['-v','error','-nostdin','-f','lavfi','-i','testsrc2=s=640x360:r=24:d=6',
    '-vf',"negate=enable='between(t,2,3.99)'",'-an','-c:v','libx264','-g','24','-preset','ultrafast',
    '-movflags','+faststart','visual.mp4'],{cwd:run,windowsHide:true})
  const fixture=await readFile(join(run,'visual.mp4'))
  const mpd='<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6S" minBufferTime="PT1S">'+
    '<Period><AdaptationSet contentType="video"><Representation id="0" mimeType="video/mp4" codecs="avc1.42c01e" '+
    'width="640" height="360" frameRate="24/1" bandwidth="2000000"><BaseURL>visual.mp4</BaseURL>'+
    '</Representation></AdaptationSet></Period></MPD>'
  service.on('request',(req,res)=>{
    assert.equal(req.headers.cookie,undefined)
    assert.equal(req.headers.authorization,undefined)
    if(req.url==='/long.mpd' && largeSize){
      res.writeHead(200,{'Content-Type':'application/dash+xml'}).end(mpd.replace('PT6S','PT1920S')
        .replace('640','3840').replace('360','2160').replace('24/1','1/4').replace('visual.mp4','long.mp4'))
    }else if(req.url==='/long.mp4' && largeSize){
      res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':largeSize})
      createReadStream(join(run,'long.mp4')).pipe(res)
    }else if(req.url==='/sample.mpd'){
      if(!block)res.writeHead(200,{'Content-Type':'application/dash+xml'}).end(mpd)
    }else if(req.url==='/visual.mp4'){
      downloads++
      res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':fixture.length}).end(fixture)
    }else res.writeHead(404).end()
  })
  service.listen(0,'127.0.0.1')
  await once(service,'listening')
  const address=service.address()
  assert.ok(address && typeof address!=='string')
  const loopback='http://127.0.0.1:'+address.port+'/sample.mpd'
  chromeSession=await launchExtension(resolve(process.argv[2]||'dist/extension'),run)
  for(let i=0;i<60 && (await profiles()).length!==1;i++)await delay(100)
  assert.equal((await profiles()).length,1,'Register the Windows native host before this integration test')
  const panel=await chromeSession.openPanel()
  const ui=async(action:string,params:Args={})=>{
    const reply=await panel.evaluate(message=>chrome.runtime.sendMessage(message),{type:'ui',action,...params})
    assert.ok(reply.ok)
    return reply.result
  }
  const server=createServer({profiles,call,archive},{
    binaries:mediaBinaries,inspect:inspectVideo,preview:storyboard,frame:detailFrame,
    download:async (tools,source,quality,cwd,signal,onBytes)=>{
      assert.equal(source.id,'Abc_de-1234')
      const args=downloadArgs(source,quality)
      // Only this test substitutes a local DASH extractor and its known audio-free media.
      args[args.indexOf('--use-extractors')+1]='generic'
      args[args.indexOf('--format')+1]=args[args.indexOf('--format')+1].replaceAll('protocol=https','protocol=http')
      args[args.length-1]=largeSize ? loopback.replace('sample.mpd','long.mpd') : loopback
      await mediaRun(tools['yt-dlp'],args,{cwd,signal,timeoutMs:90000,limit:Number.MAX_SAFE_INTEGER,output:join(cwd,movie),onBytes})
    }
  })
  const [l,r]=InMemoryTransport.createLinkedPair()
  await server.connect(l)
  await client.connect(r)
  const execute=async(name:string,args:Args,expected?:string)=>{
    const response=CallToolResultSchema.parse(await client.callTool({name:'browser_'+name,arguments:args}))
    const data=response.structuredContent as Args
    if(expected)assert.equal(data.error?.code,expected)
    else assert.ok(!response.isError,name+' '+data.error?.code)
    return {data,images:response.content.filter(c=>c.type==='image')}
  }
  const start=await execute('video_analyze',{url,waitMs:0,samples:9})
  const {videoId}=start.data
  assert.equal(start.data.stage,'downloading')
  for(let n=0;n<60 && !(await ui('state')).tasks.length;n++)await delay(50)
  assert.ok((await ui('state')).tasks.some((job:Args)=>job.taskId===videoId && job.tool==='browser_video_analyze'))
  // waitMs bounds one MCP response. The Windows binary can still be exiting
  // and cleaning up after the last download byte. Require a successful exit.
  async function finish(id:string){
    for(let n=0;n<12;n++){
      const reply=await execute('video_result',{videoId:id,waitMs:10000})
      if(reply.data.stage==='ready')return reply
      assert.equal(reply.data.next,'browser_video_result')
      assert.equal(reply.data.videoId,id)
      console.log('Pending',reply.data.stage,reply.data.downloadedBytes,'bytes')
    }
    throw Error('Video job did not finish within the integration test deadline')
  }
  const result=await finish(videoId)
  assert.equal(result.images.length,1)
  assert.equal(result.images[0].mimeType,'image/jpeg')
  assert.equal(result.data.video.width,640)
  assert.equal(result.data.video.duration,6)
  assert.equal(result.data.video.audio,false)
  assert.equal(result.data.overview.timestamps.length,9)
  assert.ok(result.data.overview.cuts.includes(2)&&result.data.overview.cuts.includes(4))
  console.log('PASS real yt-dlp, ffprobe, FFmpeg, native profile, timecoded board',result.data.overview)
  const frames=await execute('video_frames',{videoId,times:[1,2.744,4.25]})
  assert.equal(frames.images.length,3)
  assert.deepEqual(frames.data.frames.map((f:Args)=>f.seconds),[1,2.75,4.25])
  await execute('save_video',{videoId},'EXPORT_DENIED')
  await ui('settings',{allowExport:true})
  const saved=await execute('save_video',{videoId,folder:'观看样片'})
  assert.ok(saved.data.directory.startsWith(resultDir))
  assert.deepEqual(await readFile(saved.data.videoPath),fixture)
  const overview=Buffer.from(result.images[0].data,'base64')
  assert.deepEqual(await readFile(saved.data.storyboardPath),overview)
  assert.equal(downloads,1)
  if(process.env.DREAMBROWSER_PREVIEW==='1')await writeFile(join(root,'storyboard.jpg'),overview)
  await execute('video_release',{videoId})
  assert.deepEqual(await readdir(temp),[])
  assert.deepEqual(await readFile(saved.data.videoPath),fixture)
  console.log('PASS three detail frames, single download, export gate and temporary cleanup')

  if(process.env.DREAMBROWSER_TEST_LONG_VIDEO==='1'){
    execFileSync(bins.ffmpeg,['-v','error','-nostdin','-f','lavfi','-i','testsrc2=s=3840x2160:r=1/4:d=1920',
      '-an','-threads','3','-g','5','-c:v','libx264','-crf','4','-preset','ultrafast','-movflags','+faststart','long.mp4'],
      {cwd:run,windowsHide:true})
    largeSize=(await stat(join(run,'long.mp4'))).size
    assert.ok(largeSize>256*1024*1024)
    const longId=(await execute('video_analyze',{url,samples:4,waitMs:0})).data.videoId
    const long=await finish(longId)
    assert.equal(long.data.video.height,2160)
    assert.equal(long.data.video.duration,1920)
    assert.equal(long.data.video.bytes,largeSize)
    const late=await execute('video_frames',{videoId:longId,times:[1860]})
    assert.equal(late.data.frames[0].seconds,1860)
    const size=await chromeSession.worker.evaluate(async data=>{
      const image=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:'image/jpeg'}))
      try{return [image.width,image.height]}finally{image.close()}
    },late.images[0].data)
    assert.deepEqual(size,[3840,2160])
    console.log('PASS large download and native-resolution frame at 31:00',largeSize,size)
    await execute('video_release',{videoId:longId})
    largeSize=0
    assert.deepEqual(await readdir(temp),[])
  }

  block=true
  const pending=await execute('video_analyze',{url,waitMs:0})
  const taskId=pending.data.taskId
  for(let n=0;n<60 && !(await ui('state')).tasks.length;n++)await delay(50)
  await ui('cancel',{taskId})
  await execute('video_result',{videoId:taskId,waitMs:20000},'CANCELLED')
  assert.deepEqual(await readdir(temp),[])
  assert.equal((await ui('state')).tasks.length,0)
  console.log('PASS cancelling the real yt-dlp subprocess from the Chrome panel')
}finally{
  service.closeAllConnections()
  service.close()
  await client.close()
  await chromeSession?.close()
  if(dirname(run)===root)await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
