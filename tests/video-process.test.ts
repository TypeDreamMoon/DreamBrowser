import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { dirname,join,resolve } from 'node:path'
import {videoSource} from '../shared/video-source.js'
import {downloadArgs} from '../server/video-download.js'
import {mediaRun,downloadError} from '../server/video-process.js'

async function scratch(t:TestContext) {
  const root=resolve('.tmp/video-process')
  await mkdir(root,{recursive:true})
  const cwd=await mkdtemp(join(root,'test-'))
  t.after(async()=>{if(dirname(cwd)===root)await rm(cwd,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
  return {cwd,limit:8192,timeoutMs:6000,signal:new AbortController().signal}
}

test('yt-dlp is fixed to an anonymous single video-only source, without extra arguments',()=>{
  const args=downloadArgs(videoSource('https://youtu.be/Abc_de-1234?list=secret'),720)
  assert.deepEqual(args.slice(-2),['--','https://www.youtube.com/watch?v=Abc_de-1234'])
  for(const option of ['--no-remote-components','--no-plugin-dirs','--ignore-config','--no-playlist',
    '--no-cookies','--no-exec','--no-cookies-from-browser','--no-cache-dir'])assert.ok(args.includes(option))
  assert.ok(!args.includes('--exec') && !args.some(a=>a.includes('secret')))
  for(const format of args[args.indexOf('--format')+1].split('/')) {
    assert.ok(format.startsWith('bv[protocol=https][acodec=none][height<=720]'))
  }
  const best=downloadArgs(videoSource('https://youtu.be/Abc_de-1234'),'best')
  assert.ok(!best.some(arg=>/height<=|max-filesize|filesize<=|duration\s*</.test(arg)))
  assert.ok(best.includes('!is_live'))
  const speech=downloadArgs(videoSource('https://youtu.be/Abc_de-1234'),'best','speech')
  assert.match(speech[speech.indexOf('--format')+1],/\/b\[protocol=https\]/)
  const audio=downloadArgs(videoSource('https://youtu.be/Abc_de-1234'),'best','voice-track')
  assert.match(audio[audio.indexOf('--format')+1],/^ba\[protocol=https\]/)
  assert.ok(!audio.includes('--print-to-file'))
})

test('media subprocess has a bounded output, no inherited credentials and no shell', async t=>{
  const options=await scratch(t)
  const previous=process.env.DREAMBROWSER_TEST_SENTINEL
  process.env.DREAMBROWSER_TEST_SENTINEL='private'
  t.after(()=>{if(previous===undefined)delete process.env.DREAMBROWSER_TEST_SENTINEL;else process.env.DREAMBROWSER_TEST_SENTINEL=previous})
  const value='literal& | ; %PATH% > output'
  const result=await mediaRun(process.execPath,['-e','process.stdout.write((process.env.DREAMBROWSER_TEST_SENTINEL || "")+process.argv[1])',value],options)
  assert.equal(result.toString(),value)
  const output=join(options.cwd,'out.bin')
  await assert.rejects(mediaRun(process.execPath,['-e','process.stdout.write(Buffer.alloc(100000))'],{...options,output}),{code:'VIDEO_TOO_LARGE'})
  assert.ok((await stat(output)).size<=options.limit)
  await assert.rejects(mediaRun(process.execPath,['-e','setInterval(()=>{},5000)'],{...options,timeoutMs:180}),{code:'VIDEO_TIMEOUT'})
})

test('cancel terminates a running child and diagnostics never echo signed URLs or paths',async t=>{
  const options=await scratch(t)
  const c=new AbortController()
  const pending=mediaRun(process.execPath,['-e','setInterval(()=>{},5000)'],{...options,signal:c.signal})
  setTimeout(()=>c.abort(),200)
  await assert.rejects(pending,{name:'AbortError'})
  for(const [text,code] of [['sign in','USER_ACTION_REQUIRED'],['DRM','VIDEO_PROTECTED'],['requested format','VIDEO_FORMAT_UNAVAILABLE'],['malformed','VIDEO_DOWNLOAD_FAILED']]){
    const error=downloadError(text+' https://invalid.test/?sig=never-echo')
    assert.equal(error.code,code)
    assert.doesNotMatch(error.message,/never-echo|invalid\.test/)
  }
})
