import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {inspectVideo, movie, type VideoMeta} from '../server/video-download.js'
import {mediaBinaries} from '../server/video-process.js'
import {detailFrame,storyboard,timeline,timeLabel} from '../server/video-frames.js'

const meta:VideoMeta={duration:6,fps:24,codec:'h264',extension:'mp4',title:'',width:640,height:360,bytes:500,audio:false}
test('sampling spans beginning to end and preserves the strongest separated cuts',()=>{
  const times=timeline(meta,8,[2,2.05,4,3,100])
  assert.equal(times.length,8)
  assert.equal(times[0],0)
  assert.ok(times.includes(2) && times.includes(4) && !times.includes(2.05))
  assert.ok(times.every((v,i)=>v<6 && (!i || v>times[i-1])))
  assert.deepEqual(timeline({...meta,duration:0.02},12,[]),[0])
  assert.equal(timeLabel(1799.999),'29:59.999')
  assert.equal(timeLabel(7265.345),'02:01:05.345')
  assert.equal(timeLabel(.75),'00:00.750')
})

const tools=await mediaBinaries(true).catch(()=>undefined)
test('decode a synthetic silent clip, verify real cut times and seek to the next actual frame',
  {skip:!tools && 'optional media tools are not installed',timeout:40000},async t=>{
    const root=resolve('.tmp/video-frames')
    await mkdir(root,{recursive:true})
    const cwd=await mkdtemp(join(root,'fixture-'))
    t.after(async()=>{if(dirname(cwd)===root)await rm(cwd,{recursive:true,force:true,maxRetries:5})})
    const bins=tools!
    const signal=AbortSignal.timeout(30000)
    execFileSync(bins.ffmpeg,['-v','error','-nostdin',...['red','blue','green'].flatMap(c=>[
      '-f','lavfi','-i','color=c='+c+':s=640x360:r=24:d=2']),
      '-filter_complex','[0:v][1:v][2:v]concat=n=3:v=1:a=0[out]','-map','[out]',
      '-an','-c:v','libx264','-preset','ultrafast','-g','24','-f','mp4',movie],{cwd,windowsHide:true})
    const info=await inspectVideo(bins,cwd,signal)
    assert.deepEqual({...info,bytes:500},meta)
    const ctx={...bins,cwd,signal,meta:info}
    const board=await storyboard(ctx,8,()=>{})
    assert.equal(board.jpeg.readUInt16BE(0),0xffd8)
    assert.deepEqual(board.cuts,[2,4])
    assert.ok(board.timestamps.includes(2)&&board.timestamps.includes(4))
    assert.deepEqual(board.warnings,[])
    const frame=await detailFrame(ctx,2.744)
    assert.equal(frame.requested,2.744)
    assert.equal(frame.seconds,2.75)
    assert.equal(frame.measured,true)
    const pixel=execFileSync(bins.ffmpeg,['-v','error','-i','pipe:0','-vf','scale=1:1','-frames:v','1',
      '-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{input:frame.jpeg,windowsHide:true})
    assert.ok(pixel[2]>220 && pixel[0]<30 && pixel[1]<30)
    const last = await detailFrame(ctx,5.999)
    assert.ok(last.measured && Math.abs(last.seconds - 143/24)<.001)
    await assert.rejects(detailFrame(ctx,6),{code:'VIDEO_TIME_RANGE'})
    await assert.rejects(detailFrame(ctx,-1),{code:'VIDEO_TIME_RANGE'})
  })
