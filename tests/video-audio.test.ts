import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {resolve,dirname,join} from 'node:path'
import {analyzeAudio,srt,speechTools} from '../server/video-audio.js'
import {mediaBinaries} from '../server/video-process.js'
import {withSpeechModel} from '../server/media-path.js'
import {combineSpeech,inspectVideo,movie} from '../server/video-download.js'

test('subtitles preserve long timestamps and escape markup',()=>{
  assert.equal(srt([{start:3630.01,end:3631.9996,text:'<tag>'}]),'1\n01:00:30,010 --> 01:00:32,000\n＜tag＞\n')
})

test('missing or non-local speech tools return an actionable error',async t=>{
  const key='DREAMBROWSER_WHISPER'
  const old=process.env[key]
  t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  process.env[key]='not/absolute/whisper-cli.exe'
  await assert.rejects(speechTools(),{code:'WHISPER_MISSING'})
})

test('Windows Unicode model paths use an ASCII argument and clean up on failure without touching the original',
  {skip:process.platform!=='win32'},async t=>{
    const root=resolve('.tmp/video-audio')
    await mkdir(root,{recursive:true})
    const dir=await mkdtemp(join(root,'unicode-'))
    const cache=join(dir,'缓存'),folder=join(dir,'模型 A')
    await mkdir(cache)
    await mkdir(folder)
    t.after(async()=>{if(dirname(dir)===root)await rm(dir,{recursive:true,force:true,maxRetries:5})})
    const model=join(folder,'ggml-small-q5_1.bin')
    await writeFile(model,'test model')
    for(const managed of [true,false]){
      await assert.rejects(withSpeechModel({cli:'unused',model,managed},cache,new AbortController().signal,async path=>{
        assert.match(path,/^[a-z0-9./_-]+$/i)
        assert.equal(await readFile(join(cache,path),'utf8'),'test model')
        throw Error('cancel recognition')
      }),/cancel recognition/)
      assert.deepEqual(await readdir(cache),[])
      assert.equal(await readFile(model,'utf8'),'test model')
    }
  })

const tools=await mediaBinaries(true).catch(()=>undefined)
test('remux, inspect and measure audio across a two-minute chunk boundary',
  {skip:!tools && 'optional ffmpeg tools are not installed',timeout:40000},async t=>{
    const bins=tools!
    const root=resolve('.tmp/video-audio')
    await mkdir(root,{recursive:true})
    const cwd=await mkdtemp(join(root,'recording-'))
    t.after(async()=>{if(dirname(cwd)===root)await rm(cwd,{recursive:true,force:true,maxRetries:5})})
    const signal=AbortSignal.timeout(30000)
    const ffmpeg=(...args:string[])=>execFileSync(bins.ffmpeg,['-v','error','-nostdin',...args],{cwd,windowsHide:true})
    ffmpeg('-f','lavfi','-i','color=s=320x180:r=1:d=122','-an','-c:v','libx264','-g','1','-f','mp4',movie)
    ffmpeg('-f','lavfi','-i','anoisesrc=d=2:r=16000:a=0.3','-af','adelay=120000:all=1','-c:a','aac','-f','mp4','voice.bin')
    await combineSpeech(bins,cwd,signal)
    await assert.rejects(inspectVideo(bins,cwd,signal),{code:'VIDEO_FORMAT_UNAVAILABLE'})
    const meta=await inspectVideo(bins,cwd,signal,true)
    assert.equal(meta.extension,'mkv')
    assert.equal(meta.audio,true)
    assert.equal(meta.audioCodec,'aac')
    const progress:number[]=[]
    const audio=await analyzeAudio(bins.ffmpeg,cwd,meta.duration,signal,false,'auto',done=>progress.push(done))
    assert.deepEqual(progress,[0,1,2])
    assert.ok(audio.duration>121 && audio.duration<123)
    assert.ok(audio.quietSeconds>=119 && audio.quietSeconds<121)
    assert.ok(audio.loudest[0].start>=120)
    assert.ok(audio.peakDbFS!==null && audio.rmsDbFS!==null && audio.peakDbFS>audio.rmsDbFS)
    assert.deepEqual(audio.segments,[])
    assert.deepEqual(await readdir(cwd),[movie])
  })
