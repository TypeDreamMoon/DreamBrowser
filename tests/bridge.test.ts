import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { startNative } from '../extension/bridge.js'
import { bootstrap } from '../extension/bootstrap.js'
import { Session } from '../extension/session.js'
import type { Args } from '../shared/types.js'

function event<T>() {
  const callbacks: Array<(v:T) => void> = []
  return {addListener: (callback:(v:T)=>void) => callbacks.push(callback), fire: (v:T)=>callbacks.forEach(f => f(v))}
}
function storage() {
  const data: Args = {}
  return {
    setAccessLevel: async () => {},
    get: async (key:string) => ({[key]: structuredClone(data[key])}),
    set: async (value:Args) => {Object.assign(data,structuredClone(value))},
    clear: () => { for (const key of Object.keys(data)) delete data[key] }
  }
}
function port() {
  const sent:Args[] = []
  return {sent,onMessage:event<Args>(),onDisconnect:event<void>(),postMessage:(m:Args)=>sent.push(m),disconnect:()=>{}}
}

test('media options are local, download and activation are separate, and status does not disclose paths',async t=>{
  const original=globalThis.chrome
  t.after(()=>{Object.assign(globalThis,{chrome:original})})
  const local=storage(),ports:Array<ReturnType<typeof port>>=[]
  let installed=false
  const runtime={
    connectNative:()=>{const channel=port();ports.push(channel);return channel},
    sendNativeMessage:async (_:string,m:Args)=>m.cacheDir==='bad' ?
      {ok:false,code:'INVALID_MEDIA_DIRECTORY',message:'invalid'}:
      {ok:true,cacheDir:m.cacheDir,modelDir:m.modelDir,target:'D:\\private',installed},
  }
  Object.assign(globalThis,{chrome:{storage:{local,session:storage()},runtime}})
  const session=new Session()
  const ui=async (action:string,args:Args={})=>(await session.ui({type:'ui',action,...args})).media!
  const status=async (args:Args={})=>session.dispatch('browser_status',args,new AbortController().signal)
  assert.equal((await ui('state')).enabled,false)
  assert.equal((await ui('mediaInspect')).phase,'missing')
  const dirs={cacheDir:'D:\\private\\Cache',modelDir:'E:\\private\\Models'}
  await ui('mediaSave',dirs)
  await assert.rejects(ui('mediaSave',{...dirs,cacheDir:'bad'}),{code:'INVALID_MEDIA_DIRECTORY'})
  await assert.rejects(ui('mediaToggle',{enabled:true}),{code:'WHISPER_MISSING'})
  assert.equal(ports.length,0)
  assert.equal((await ui('mediaInstall')).phase,'downloading')
  await assert.rejects(ui('mediaInstall'),{code:'SPEECH_BUSY'})
  assert.deepEqual(ports[0].sent,[{kind:'media',version:1,action:'install',...dirs}])
  ports[0].onMessage.fire({kind:'progress',bytes:1000,total:2048})
  assert.equal((await ui('state')).bytes,1000)
  assert.equal((await ui('mediaCancel')).phase,'cancelling')
  ports[0].onMessage.fire({ok:false,code:'SPEECH_CANCELLED'})
  assert.equal((await ui('state')).phase,'missing')
  await ui('mediaInstall')
  ports[0].onDisconnect.fire()
  assert.equal((await ui('state')).phase,'downloading')
  installed=true
  ports[1].onMessage.fire({ok:true,target:'D:\\private',installed:true})
  assert.equal((await ui('state')).phase,'installed')
  assert.equal((await ui('state')).enabled,false)
  assert.equal((await ui('mediaToggle',{enabled:true})).enabled,true)
  assert.equal((await status()).speechEnabled,true)
  assert.doesNotMatch(JSON.stringify(await status()),/private|modelDir|cacheDir/)
  const restored=new Session()
  assert.deepEqual((await restored.dispatch('browser_status',{mediaConfig:true},new AbortController().signal)).mediaConfig,
    {...dirs,enabled:true,exportDir:'',inboxDir:''})
  assert.equal((await ui('mediaSave',{...dirs,cacheDir:''})).enabled,true)
  assert.equal((await ui('mediaSave',{modelDir:'',cacheDir:''})).enabled,false)
  assert.equal(ports.length,2)
})

test('video task status reports bounded progress, allows panel cancellation and clears completed work',async t=>{
  const original=globalThis.chrome
  t.after(()=>{Object.assign(globalThis,{chrome:original})})
  Object.assign(globalThis,{chrome:{storage:{local:storage(),session:storage()}}})
  const session=new Session()
  const taskId=randomUUID()
  const poll=(stage:string,done=0)=>session.dispatch('browser_status',{videoTask:{taskId,stage,bytes:1048576,done,total:8}},new AbortController().signal)
  assert.equal((await poll('downloading')).tasks[0].progress,'读取中 · 1.0 MiB')
  const large=await session.dispatch('browser_status',{videoTask:{taskId,stage:'downloading',bytes:5*1024**3,done:0,total:12}},new AbortController().signal)
  assert.equal(large.tasks[0].progress,'读取中 · 5120.0 MiB')
  assert.equal((await poll('sampling',3)).tasks[0].progress,'提取画面 · 3 / 8')
  assert.equal((await poll('audio',1)).tasks[0].progress,'分析音量 · 1 / 8')
  const long=await session.dispatch('browser_status',{videoTask:{taskId,stage:'transcribing',bytes:5*1024**3,done:60,total:120}},new AbortController().signal)
  assert.equal(long.videoProtocol,2)
  assert.equal(long.tasks[0].progress,'本机语音转录 · 60 / 120')
  await assert.rejects(poll('sampling',9),{code:'INVALID_ARGUMENT'})
  await session.ui({type:'ui',action:'cancel',taskId})
  assert.equal((await poll('sampling',4)).videoCancelled,true)
  const end=await poll('failed',4)
  assert.equal(end.tasks.length,0)
  assert.equal(end.recent[0].code,'CANCELLED')
})

test('only a current authorized tab exposes its canonical video source to the local downloader',async t=>{
  const original=globalThis.chrome
  t.after(()=>{Object.assign(globalThis,{chrome:original})})
  const sessionStore=storage()
  const url='https://www.youtube.com/watch?v=Abc_de-1234&si=discarded'
  const grant={tabId:3,id:'test',documentId:'doc',windowId:12,url,origin:'https://www.youtube.com',mode:'read',title:'Video',owned:false}
  await sessionStore.set({session:{grants:[grant],allowedOrigins:[],allowExport:false}})
  const tab={id:3,windowId:12,url,status:'complete'}
  Object.assign(globalThis,{chrome:{
    storage:{local:storage(),session:sessionStore},tabs:{get:async()=>tab},
    scripting:{executeScript:async()=>[{frameId:0,documentId:'doc',result:{url,title:'Video'}}]}
  }})
  const session=new Session()
  const lookup=(args:Args)=>session.dispatch('browser_tabs',args,new AbortController().signal)
  assert.equal((await lookup({})).tabs[0].url,'https://www.youtube.com/watch')
  assert.deepEqual(await lookup({videoTab:'test'}),{source:'https://www.youtube.com/watch?v=Abc_de-1234'})
  await assert.rejects(lookup({videoTab:'unknown'}),{code:'TAB_DENIED'})
  tab.url='https://www.youtube.com/watch?v=Abc_de-1235'
  await assert.rejects(lookup({videoTab:'test'}),{code:'TAB_CHANGED'})
})

test('Chrome Cancel opts out of future captures, closing a target leaves the preference alone', async t => {
  const original = globalThis.chrome
  t.after(() => { Object.assign(globalThis, {chrome:original}) })
  let notify!: (target:{tabId:number}, reason:string) => void
  const local=storage()
  const store=storage()
  Object.assign(globalThis, {chrome:{
    storage:{local,session:store},
    debugger:{onDetach:{addListener:(listener:typeof notify)=>{notify=listener}}},
    tabs:{onRemoved:event<number>(),onReplaced:event<number>(),onUpdated:event<number>()},
    sidePanel:{setPanelBehavior:async()=>{}},permissions:{onRemoved:event<void>()},runtime:{onMessage:event<void>()}
  }})
  const session=bootstrap()
  await session.ready
  notify({tabId:7},'target_closed')
  assert.equal((await session.ui({type:'ui',action:'state'})).allowScreenshots,true)
  notify({tabId:7},'canceled_by_user')
  assert.equal((await session.ui({type:'ui',action:'state'})).allowScreenshots,false)
  const restarted = new Session()
  assert.equal((await restarted.ui({type:'ui',action:'state'})).allowScreenshots,false)
  await assert.rejects(restarted.dispatch('browser_screenshot',{tab:'unused'},new AbortController().signal),
    {code:'SCREENSHOTS_DISABLED'})
  assert.equal((await restarted.ui({type:'ui',action:'settings',allowScreenshots:true})).allowScreenshots,true)
})

test('native handshake, stale messages, backoff and session/local lifetimes', async t => {
  const ports: Array<ReturnType<typeof port>> = []
  const retries: number[] = []
  const original = globalThis.chrome
  t.after(() => { Object.assign(globalThis, {chrome:original}) })
  const onAlarm = event<{name:string}>()
  const onStartup = event<void>()
  const sessionStore = storage()
  const api = {
    storage:{local:storage(),session:sessionStore},
    permissions:{contains:async()=>true},
    runtime:{
      onStartup,
      connectNative(name:string) {
        assert.equal(name,'com.dreambrowser.host')
        const p = port()
        ports.push(p)
        return p
      }
    },
    alarms:{onAlarm,create:async (_:string, options:Args)=>retries.push(options.delayInMinutes),clear:async()=>{}}
  }
  Object.assign(globalThis,{chrome:api})
  const session = new Session()
  startNative(session)
  await session.ready
  await setImmediate()
  const hello = ports[0].sent[0]
  assert.equal(hello.kind,'hello')
  assert.equal(hello.version,1)
  assert.ok(hello.profileId)
  onStartup.fire()
  await setImmediate()
  assert.equal(ports.length,1)
  const request = {kind:'request',tool:'browser_status',args:{},id:randomUUID()}
  ports[0].onMessage.fire(request)
  await setImmediate()
  assert.equal(ports[0].sent.length,1)
  ports[0].onDisconnect.fire()
  assert.deepEqual(retries,[0.5])
  onAlarm.fire({name:'dreambrowser-reconnect'})
  await setImmediate()
  ports[1].onDisconnect.fire()
  assert.deepEqual(retries,[0.5,1])
  await session.ui({type:'ui',action:'reconnect'})
  await setImmediate()
  assert.deepEqual(ports[2].sent,[hello])
  const ready = {kind:'ready',version:1}
  ports[1].onMessage.fire(ready)
  assert.equal(session.connected,false)
  ports[2].onMessage.fire(ready)
  ports[2].onMessage.fire(request)
  await setImmediate()
  assert.equal(session.connected,true)
  assert.equal(ports[2].sent[1].result.strict,false)
  assert.equal(ports[2].sent[1].result.allowAllSites,true)
  assert.equal(ports[2].sent[1].result.showPointer,true)
  assert.equal(ports[2].sent[1].result.allowScreenshots,true)
  await session.disableScreenshots()
  await assert.rejects(session.dispatch('browser_screenshot',{tab:'any'},new AbortController().signal),{code:'SCREENSHOTS_DISABLED'})
  assert.equal(ports[2].sent[1].result.allowExport,false)
  assert.equal(ports[2].sent[1].result.paused,false)
  await session.ui({type:'ui',action:'allowOrigin',origin:'https://example.test'})
  await session.ui({type:'ui',action:'settings',strict:true,showPointer:false,allowExport:true,allowAllSites:false,paused:true,label:'工作'})
  await setImmediate()
  assert.equal(ports[3].sent[0].label,'工作')
  assert.equal(ports[3].sent[0].profileId,hello.profileId)
  ports[3].onMessage.fire(ready)
  ports[2].onDisconnect.fire()
  assert.equal(session.connected,true)
  assert.equal(ports[3].sent.length,1,'reconnection must never replay previous actions')
  ports[3].onDisconnect.fire()
  assert.deepEqual(retries,[0.5,1,0.5])
  const inspect = () => new Session().ui({type:'ui',action:'state'})
  const resumed = await inspect()
  assert.equal(resumed.allowExport,true)
  assert.deepEqual(resumed.allowedOrigins,['https://example.test'])
  sessionStore.clear()
  const restarted = await inspect()
  assert.equal(restarted.profileId,hello.profileId)
  assert.equal(restarted.label,'工作')
  assert.equal(restarted.paused,true)
  assert.equal(restarted.strict,true)
  assert.equal(restarted.allowAllSites,false)
  assert.equal(restarted.showPointer,false)
  assert.equal(restarted.allowScreenshots,false)
  assert.equal(restarted.allowExport,false)
  assert.deepEqual(restarted.allowedOrigins,[])
  assert.deepEqual(restarted.tasks,[])
})
