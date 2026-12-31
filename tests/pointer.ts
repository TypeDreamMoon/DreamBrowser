import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {dirname, join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {launchExtension} from './fixtures/driver.js'
import type {Args, State} from '../shared/types.js'

declare const dreamTest: {
  ui(message: Args): Promise<State>
  dispatch(tool:string, args:Args): Promise<Args>
}

const fixture = await readFile('tests/fixtures/pointer.html')
const scratch = resolve('.tmp/pointer')
await mkdir(scratch,{recursive:true})
const run = await mkdtemp(join(scratch,'case-'))
const web = createServer((_,res) => res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(fixture))
try {
  web.listen(0,'127.0.0.1')
  await once(web,'listening')
  const address = web.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const url = origin+'/pointer'
  const browser = await launchExtension('dist/test-extension',run,undefined,origin+'/work')
  const {worker,pages} = browser
  try {
    for(let i=0;i<100 && !(await worker.evaluate(()=>typeof dreamTest!=='undefined'));i++) await delay(50)
    const ui = (action:string,options:Args={})=>worker.evaluate(
      message=>dreamTest.ui(message), {type:'ui',action,...options})
    const call = (tool:string,args:Args)=>worker.evaluate(
      q=>dreamTest.dispatch(q.tool,q.args),{tool:'browser_'+tool,args})
    assert.equal((await ui('state')).showPointer,true)
    const {tab} = await call('open',{url})
    const grant = (await ui('state')).grants.find(g=>g.id===tab)!
    const target = (await pages()).find(p=>p.url===url)!
    const work = (await pages()).find(p=>p.url===origin+'/work')!
    const marker = () => target.evaluate(()=>{
      const node = document.querySelector<HTMLElement>('[data-dreambrowser-pointer]')
      if (!node) return null
      return [node.inert, getComputedStyle(node).pointerEvents, getComputedStyle(node).display,
        node.getAttribute('aria-hidden'),node.shadowRoot===null]
    })
    const shown = [true,'none','block','true',true]
    assert.deepEqual(await marker(),shown)
    assert.equal(await work.evaluate(()=>document.querySelector('[data-dreambrowser-pointer]')===null),true)
    const {elements} = await call('snapshot',{tab})
    const textbox = elements.find((e:Args)=>e.role==='textbox')
    const button = elements.find((e:Args)=>e.role==='button')
    assert.equal(elements.length,2)
    await call('type',{tab,ref:textbox.ref,text:'DreamBrowser'})
    const reply = await call('click',{tab,ref:button.ref})
    assert.deepEqual(reply,{clicked:true})
    await delay(850)
    const center = await target.evaluate(()=>{
      const el = document.querySelector('button')!
      const r = el.getBoundingClientRect()
      const x = r.left + r.width/2, y = r.top + r.height/2
      return {x,y,hit:document.elementFromPoint(x,y)===el,hidden:document.hidden}
    })
    assert.ok(center.hit && center.hidden)
    const source = await call('read',{tab})
    assert.equal((await ui('state')).screenshotSessions,0)
    assert.match(source.markdown,/后台交互测试/)
    assert.doesNotMatch(source.markdown,/\bAI\b/)
    // A reference rendered by the test harness directly. This path is not
    // bundled in the extension and never targets a real user's page.
    const clip = await target.evaluate(()=>({width:innerWidth,height:innerHeight,x:0,y:0,scale:1}))
    const raw = (attached=false) => worker.evaluate(async ({tabId,clip,attached})=>{
      const target={tabId}
      if(!attached)await chrome.debugger.attach(target,'1.3')
      try {
        await chrome.debugger.sendCommand(target,'Page.startScreencast',
          {format:'png',maxWidth:1,maxHeight:1,everyNthFrame:1000})
        const result=await chrome.debugger.sendCommand(target,'Page.captureScreenshot',
          {format:'png',fromSurface:true,captureBeyondViewport:true,clip})
        return result!.data as string
      } finally {
        await chrome.debugger.sendCommand(target,'Page.stopScreencast')
        if(!attached)await chrome.debugger.detach(target)
      }
    },{tabId:grant.tabId,clip,attached})
    const before = await raw()
    const clean = (await call('screenshot',{tab})).data
    assert.equal((await ui('state')).screenshotSessions,1)
    assert.deepEqual(await marker(),shown)
    const after = await raw(true)
    const again = (await call('screenshot',{tab})).data
    await ui('settings',{showPointer:false})
    assert.equal(await marker(),null)
    const without = (await call('screenshot',{tab})).data
    assert.equal((await ui('state')).screenshotSessions,1)
    assert.equal(await marker(),null)
    // Compare every decoded pixel, independent of PNG metadata or compression.
    const diff = (a:string,b:string)=>worker.evaluate(async ({a,b})=>{
      const bitmaps = []
      for (const data of [a,b]) {
        const bytes=Uint8Array.from(atob(data),ch=>ch.charCodeAt(0))
        const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}))
        const canvas=new OffscreenCanvas(bitmap.width,bitmap.height)
        const ctx=canvas.getContext('2d')!
        ctx.drawImage(bitmap,0,0)
        bitmaps.push(ctx.getImageData(0,0,bitmap.width,bitmap.height))
        bitmap.close()
      }
      const [l,r]=bitmaps
      if(l.width!==r.width||l.height!==r.height)throw Error('Dimensions changed')
      let count=0,left=l.width,top=l.height,right=-1,bottom=-1
      for(let k=0;k<l.data.length;k+=4){
        if(l.data[k]===r.data[k]&&l.data[k+1]===r.data[k+1]&&l.data[k+2]===r.data[k+2]&&l.data[k+3]===r.data[k+3])continue
        count++
        const x=(k/4)%l.width,y=Math.floor(k/4/l.width)
        left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x);bottom=Math.max(bottom,y)
      }
      return {count,left,top,right,bottom,pixels:l.width*l.height}
    },{a,b})
    if(process.env.DREAMBROWSER_PREVIEW==='1') {
      await writeFile(join(scratch,'visible.png'),Buffer.from(before,'base64'))
      await writeFile(join(scratch,'screenshot.png'),Buffer.from(clean,'base64'))
    }
    const marked=await diff(before,without)
    const restored=await diff(after,without)
    const captured=await diff(clean,without)
    const repeat=await diff(again,without)
    console.log(JSON.stringify({center,marked,restored,captured,repeat}))
    for(const region of [marked,restored]){
      assert.ok(region.count>250,'reference must actually show the pointer')
      assert.ok(Math.abs(region.left-center.x)<12 && Math.abs(region.top-center.y)<12,'align to clicked button')
      assert.ok(region.right-region.left<85 && region.bottom-region.top<70,'no layout shift')
    }
    assert.equal(captured.count,0,'the AI pointer leaked into the screenshot')
    assert.equal(repeat.count,0)
    // The viewer brings the authorized page to the foreground. Capture the
    // same pixels there with and without the pointer, reusing the session.
    await worker.evaluate(async id=>{await chrome.tabs.update(id,{active:true})},grant.tabId)
    await delay(350)
    assert.ok(await target.evaluate(()=>document.hasFocus() && !document.hidden))
    const watchedBase = (await call('screenshot',{tab})).data
    await ui('settings',{showPointer:true})
    await call('click',{tab,ref:button.ref})
    await delay(750)
    assert.deepEqual(await marker(),shown)
    const watchedRaw = await raw(true)
    const watched = (await call('screenshot',{tab})).data
    assert.deepEqual(await marker(),shown)
    assert.ok((await diff(watchedRaw,watchedBase)).count>250)
    const delta = await diff(watched,watchedBase)
    assert.equal(delta.count,0)
    assert.equal((await ui('state')).screenshotSessions,1)
    console.log('PASS visible page: marker restored, changed screenshot pixels',delta.count,'of',delta.pixels)
    await ui('settings',{allowScreenshots:false})
    assert.equal((await ui('state')).screenshotSessions,0)
    await assert.rejects(call('screenshot',{tab}),/截图已关闭/)
    await call('type',{tab,ref:textbox.ref,text:'No debugger'})
    await call('click',{tab,ref:button.ref})
    await call('wait',{tab,text:'No debugger'})
    assert.equal((await ui('state')).screenshotSessions,0)
    await ui('settings',{allowScreenshots:true})
    await call('screenshot',{tab})
    assert.equal((await ui('state')).screenshotSessions,1)
    await ui('settings',{strict:true})
    assert.equal((await ui('state')).screenshotSessions,0)
    await ui('settings',{strict:false})
    console.log('PASS no debugger on DOM actions, screenshot opt-out and strict mode release')
    await ui('settings',{showPointer:true})
    await call('read',{tab})
    assert.deepEqual(await marker(),shown)
    // An embedded frame forces a real capture refusal. The cursor must recover.
    await target.evaluate(()=>document.body.prepend(document.createElement('iframe')))
    await assert.rejects(call('screenshot',{tab}),/嵌入/)
    assert.deepEqual(await marker(),shown)
    await ui('settings',{paused:true})
    assert.equal(await marker(),null)
    await ui('settings',{paused:false})
    await call('read',{tab})
    assert.deepEqual(await marker(),shown)
    await ui('revoke',{id:tab})
    await delay(150)
    assert.equal(await marker(),null)
    console.log('PASS pointer, hit testing, clean repeated screenshots, restoration, pause and revoke')
  } finally { await browser.close() }
} finally {
  web.closeAllConnections()
  web.close()
  if(dirname(run)===scratch)await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
