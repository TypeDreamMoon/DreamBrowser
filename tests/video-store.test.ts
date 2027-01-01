import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir} from 'node:fs/promises'
import {join,dirname,resolve} from 'node:path'
import {workspace,saveVideo} from '../server/video-store.js'
import {movie,type VideoMeta} from '../server/video-download.js'
import {BrowserError} from '../shared/types.js'

test('streamed video export checks consent again before manifest and rolls back on revoke',async t=>{
  const scratch=resolve('.tmp/video-store')
  await mkdir(scratch,{recursive:true})
  const root=await mkdtemp(join(scratch,'save-'))
  const oldRoot=process.env.DREAMBROWSER_RESEARCH_DIR,oldTemp=process.env.DREAMBROWSER_VIDEO_TEMP
  process.env.DREAMBROWSER_RESEARCH_DIR=join(root,'research')
  process.env.DREAMBROWSER_VIDEO_TEMP=root
  t.after(async()=>{
    if(oldRoot===undefined)delete process.env.DREAMBROWSER_RESEARCH_DIR
    else process.env.DREAMBROWSER_RESEARCH_DIR=oldRoot
    if(oldTemp===undefined)delete process.env.DREAMBROWSER_VIDEO_TEMP
    else process.env.DREAMBROWSER_VIDEO_TEMP=oldTemp
    if(dirname(root)===scratch)await rm(root,{recursive:true,force:true,maxRetries:5})
  })
  const ws=await workspace()
  const bytes=Buffer.alloc(520000,17)
  await writeFile(join(ws.dir,movie),bytes)
  const meta:VideoMeta={title:'../test',duration:5,width:640,height:360,fps:30,codec:'h264',extension:'mp4',bytes:bytes.length,audio:false}
  const overview={jpeg:Buffer.of(1,2,3),columns:1,rows:1,cuts:[2],warnings:[],timestamps:[1]}
  const save=(folder:string,check:()=>Promise<void>)=>saveVideo(ws.dir,meta,overview,'https://example.invalid',folder,new AbortController().signal,check)
  let n=0
  await assert.rejects(save('study',async()=>{if(++n===2) throw new BrowserError('EXPORT_DENIED','revoked')}),{code:'EXPORT_DENIED'})
  assert.deepEqual(await readdir(join(root,'research','study')),[])
  await assert.rejects(save('../bad',async()=>{}),{code:'UNSAFE_PATH'})
  const result=await save('study',async()=>{})
  const manifest=JSON.parse(await readFile(result.manifestPath,'utf8'))
  assert.equal(manifest.video.sha256,createHash('sha256').update(bytes).digest('hex'))
  assert.equal(manifest.video.audio,false)
  assert.deepEqual(await readFile(result.storyboardPath),overview.jpeg)
  await ws.clean()
  assert.deepEqual(await readFile(result.videoPath),bytes)
  assert.deepEqual(await readdir(root),['research'])
})
