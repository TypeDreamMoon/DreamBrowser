// Both fresh Chrome for Testing profiles load the unmodified production extension.
// Site-policy switches are exercised through the actual extension panel.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { launchExtension } from './fixtures/driver.js'
import type { Args } from '../shared/types.js'

const root = resolve(process.argv[2] || 'dist')
const scratch = resolve('.tmp/registered')
await mkdir(scratch,{recursive:true})
const run = await mkdtemp(join(scratch,'real-'))
const env = { DREAMBROWSER_RUN_DIR:join(run,'discovery'), DREAMBROWSER_RESEARCH_DIR:join(run,'exports') }
process.env.DREAMBROWSER_RUN_DIR = env.DREAMBROWSER_RUN_DIR
const client = new Client({name:'dreambrowser-real-host',version:'1'})
const transport = new StdioClientTransport({command:process.execPath,args:[join(root,'server.mjs')],env})
async function call(name:string, args:Args = {}, error?:string):Promise<Args> {
  const result = CallToolResultSchema.parse(await client.callTool({name,arguments:args}))
  if (error) {
    assert.equal((result.structuredContent?.error as Args)?.code,error)
    assert.ok(result.isError)
  } else assert.ok(!result.isError,name + ' ' + JSON.stringify(result.structuredContent?.error))
  return result.structuredContent ?? result.content[0]
}

async function count(n:number) {
  for(let attempt=0;attempt<80;attempt++){
    const {profiles} = await call('browser_profiles')
    if(profiles.length===n) return profiles as Args[]
    await delay(100)
  }
  throw Error('Expected ' + n + ' isolated Chrome connection(s). Check current-user Native Messaging registration.')
}
const article = await readFile('tests/fixtures/article.html')
const work = await readFile('tests/fixtures/work.html')
const pic = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBgH8WPNkAAAAASUVORK5CYII=','base64')
const server = createServer((req,res)=>{
  if(req.url?.endsWith('.png')) res.writeHead(200,{'Content-Type':'image/png'}).end(pic)
  else res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(req.url==='/work'?work:article)
})
type Browser = Awaited<ReturnType<typeof launchExtension>>
let first:Browser|undefined
let second:Browser|undefined
try {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const origin = 'http://127.0.0.1:'+addr.port
  const url = origin+'/article'
  const production = join(root,'extension')
  const path = join(production,'manifest.json')
  const mv3 = JSON.parse(await readFile(path,'utf8'))
  assert.deepEqual(mv3.host_permissions,['https://*/*','http://*/*'])
  assert.ok(mv3.permissions.includes('nativeMessaging'))
  await client.connect(transport)
  await count(0)
  first = await launchExtension(production,run,undefined,origin+'/work')
  const [profile] = await count(1)
  const {worker,pages} = first
  assert.equal(worker.url,'chrome-extension://emdbboikiimgggfpbbcmdmboaedoamgb/worker.js')
  assert.equal(await worker.evaluate(()=> 'dreamTest' in globalThis),false)
  const panel = await first.openPanel()
  const ui = async (action:string, args:Args={}) => {
    const reply = await panel.evaluate(message=>chrome.runtime.sendMessage(message),{type:'ui',action,...args})
    assert.ok(reply.ok,action + ': ' + reply.error?.code)
    return reply.result
  }
  const state = await ui('state')
  assert.equal(state.profileId,profile.profileId)
  assert.deepEqual(state.locations,{exportDir:'',inboxDir:''})
  const paths={exportDir:join(run,'已选导出位置'),inboxDir:join(run,'测试收件箱')}
  await mkdir(paths.inboxDir)
  await ui('settings',{allowExport:true})
  const updated=await ui('locations',paths)
  assert.deepEqual(updated.locations,paths)
  assert.equal(updated.allowExport,false)
  assert.ok(state.connected)
  assert.equal(state.allowAllSites,true)
  assert.equal(state.allowedOrigins.length,0)
  assert.equal(state.media.enabled,false)
  const folders={cacheDir:join(run,'缓存'),modelDir:join(run,'模型')}
  const selected=await ui('mediaSave',folders)
  assert.equal(selected.media.phase,'missing')
  assert.equal(selected.media.cacheDir,folders.cacheDir)
  assert.equal(selected.media.modelDir,folders.modelDir)
  assert.equal(selected.media.enabled,false)
  const publicState=await call('browser_status')
  assert.equal(publicState.speechEnabled,false)
  assert.ok(!('mediaConfig' in publicState) && !('locations' in publicState))
  assert.doesNotMatch(JSON.stringify(publicState),/缓存|已选导出位置|测试收件箱/)
  const automatic = await call('browser_open',{url})
  assert.match((await call('browser_read',{tab:automatic.tab})).markdown,/MARKER_START/)
  await ui('settings',{allowAllSites:false})
  await call('browser_read',{tab:automatic.tab},'TAB_DENIED')
  await call('browser_open',{url},'ORIGIN_DENIED')
  console.log('PASS all websites default, automatic grant revoked when narrowing the scope')
  await ui('allowOrigin',{origin})
  await ui('settings',{allowExport:true})
  await ui('reconnect')
  for (let i=0;i<60 && !(await ui('state')).connected;i++) await delay(100)
  assert.equal((await ui('state')).connected,true)
  assert.equal((await count(1))[0].profileId,profile.profileId)
  console.log('PASS Chrome started the registered Windows host and reconnected the same profile')
  const secondRun=join(run,'second')
  await mkdir(secondRun)
  second = await launchExtension(production,secondRun)
  const other = (await count(2)).find(p=>p.profileId!==profile.profileId)!
  assert.ok(other)
  const otherPanel=await second.openPanel()
  const own=await otherPanel.evaluate(async()=>(
    await chrome.runtime.sendMessage({type:'ui',action:'state'})).result.media)
  assert.equal(own.cacheDir,'')
  assert.equal(own.modelDir,'')
  assert.equal(own.enabled,false)
  assert.deepEqual(await otherPanel.evaluate(async()=>(
    await chrome.runtime.sendMessage({type:'ui',action:'state'})).result.locations),{exportDir:'',inboxDir:''})
  await call('browser_tabs',{},'PROFILE_REQUIRED')
  const A = {profileId:profile.profileId}
  const B = {profileId:other.profileId}
  assert.equal((await call('browser_status',B)).allowExport,false)
  assert.equal((await call('browser_status',A)).allowAllSites,false)
  assert.equal((await call('browser_status',B)).allowAllSites,true)
  const allowed = await call('browser_open',{...B,url})
  await call('browser_close',{...B,tab:allowed.tab})
  console.log('PASS two real profiles, ambiguous route denied, permissions kept separate')
  const workId = await worker.evaluate(async url=>{
    const [draft] = await chrome.tabs.query({url:url+'/work'})
    await chrome.tabs.update(draft.id!,{active:true})
    return draft.id!
  },origin)
  await delay(350)
  const draft = (await pages()).find(p=>p.url===origin+'/work')!
  assert.ok(await draft.evaluate(()=>document.hasFocus()))
  await worker.evaluate(()=>{
    const scope = globalThis as any
    scope.focusEvents=[]
    chrome.tabs.onActivated.addListener(()=>scope.focusEvents.push('tab'))
    chrome.windows.onFocusChanged.addListener(()=>scope.focusEvents.push('window'))
  })
  const opened=await call('browser_open',{...A,url})
  const tab=opened.tab
  const input={...A,tab}
  await call('browser_read',{...B,tab},'TAB_DENIED')
  assert.equal((await call('browser_tabs',B)).tabs.length,0)
  assert.match((await call('browser_read',input)).markdown,/MARKER_START/)
  const elements=(await call('browser_snapshot',input)).elements
  const getRef=(name:string)=>elements.find((item:Args)=>item.name===name).ref
  await call('browser_type',{...input,ref:getRef('色调'),text:'暖色'})
  await call('browser_select',{...input,ref:getRef('画质'),value:'high'})
  await call('browser_click',{...input,ref:getRef('预览效果')})
  await call('browser_wait',{...input,text:'预览 暖色 high'})
  assert.equal((await call('browser_status',A)).screenshotSessions,0)
  const screenshot=await call('browser_screenshot',input)
  assert.equal(screenshot.mimeType,'image/png')
  assert.ok(screenshot.data.startsWith('iVBOR'))
  for(let i=0;i<3;i++){
    assert.equal((await call('browser_status',A)).screenshotSessions,1)
    await call('browser_scroll',{...input,deltaY:64})
    assert.equal((await call('browser_screenshot',input)).mimeType,'image/png')
  }
  assert.equal((await call('browser_status',A)).screenshotSessions,1)
  assert.equal((await call('browser_status',B)).screenshotSessions,0)
  console.log('PASS no debugger during input, one retained connection across four captures, other profile unaffected')
  const archive=await call('browser_save_article',{...input,folder:'测试'})
  assert.ok(archive.articlePath.startsWith(paths.exportDir))
  assert.match(await readFile(archive.articlePath,'utf8'),/MARKER_START[\s\S]*MARKER_END/)
  assert.equal(archive.imageCount,2)
  assert.equal(archive.codeCount,1)
  await call('browser_close',input)
  assert.equal((await call('browser_status',A)).screenshotSessions,0)
  assert.ok(await draft.evaluate(()=>document.hasFocus() && document.activeElement?.id==='draft'
    && document.querySelector<HTMLInputElement>('#draft')?.value==='正在输入的草稿'))
  assert.deepEqual(await worker.evaluate(async()=>({
    active:(await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0].id,
    events:(globalThis as any).focusEvents
  })),{active:workId,events:[]})
  console.log('PASS registered path: read, type, select, click, wait, screenshot, export, close. No work tab switch.')
  // Simulate the viewer choosing a page in this disposable Chrome profile.
  // Exercise the actual shipping worker through MCP with no test hooks.
  const watchUrl = url + '?view=foreground'
  const watched = await call('browser_open',{...A,url:watchUrl})
  const watchId = (await ui('state')).grants.find((g:Args)=>g.id===watched.tab).tabId
  const watch = {...A,tab:watched.tab}
  const visibleElements = (await call('browser_snapshot',watch)).elements
  const watchedRef = (name:string)=>visibleElements.find((item:Args)=>item.name===name).ref
  await worker.evaluate(async id=>{await chrome.tabs.update(id,{active:true})},watchId)
  const page = (await pages()).find(p=>p.url===watchUrl)!
  for(let i=0;i<60 && !await page.evaluate(()=>document.hasFocus() && !document.hidden);i++)await delay(50)
  assert.ok(await page.evaluate(()=>document.hasFocus() && !document.hidden))
  await call('browser_type',{...watch,ref:watchedRef('色调'),text:'前台观看'})
  await call('browser_select',{...watch,ref:watchedRef('画质'),value:'high'})
  await call('browser_click',{...watch,ref:watchedRef('预览效果')})
  await call('browser_wait',{...watch,text:'预览 前台观看 high'})
  assert.equal((await call('browser_screenshot',watch)).mimeType,'image/png')
  assert.ok((await call('browser_scroll',{...watch,deltaY:220})).moved>0)
  await call('browser_close',watch,'TAB_ACTIVE')
  assert.ok(await page.evaluate(()=>document.hasFocus() && !document.hidden))
  assert.deepEqual(await worker.evaluate(()=>(globalThis as any).focusEvents),['tab'])
  await worker.evaluate(async id=>{await chrome.tabs.update(id,{active:true})},workId)
  await call('browser_close',watch)
  console.log('PASS registered path: foreground controls while watching, no automatic switch, active close refused')
  await second.close()
  second=undefined
  await count(1)
  await call('browser_status',B,'PROFILE_NOT_FOUND')
  // Reopen the same temporary browser profile with a descriptor left behind
  // as it can be after the operating system shuts down before the native host.
  const descriptorPath = join(env.DREAMBROWSER_RUN_DIR, profile.profileId + '.json')
  const stale = await readFile(descriptorPath)
  await first.close()
  await count(0)
  await writeFile(descriptorPath,stale,{flag:'wx'})
  await count(0)
  first = await first.restart()
  assert.deepEqual(await count(1),[profile])
  const restored = await call('browser_status',A)
  assert.equal(restored.connected,true)
  assert.equal(restored.tabCount,0)
  assert.equal(restored.allowExport,false)
  assert.equal(restored.allowAllSites,false)
  const afterRestart=await (await first.openPanel()).evaluate(async()=>(
    await chrome.runtime.sendMessage({type:'ui',action:'state'})).result)
  assert.deepEqual(afterRestart.locations,paths)
  const settings=afterRestart.media
  assert.equal(settings.cacheDir,folders.cacheDir)
  assert.equal(settings.modelDir,folders.modelDir)
  assert.equal(settings.enabled,false)
  console.log('PASS independent media directories, restart and default-off transcription without download')
  console.log('PASS restarted Chrome recovered its own stale record and answered browser_status')
  await first.close()
  first=undefined
  await count(0)
  console.log('PASS closing both isolated browsers also closed their native hosts')
} finally {
  await second?.close()
  await first?.close()
  await client.close()
  server.closeAllConnections()
  server.close()
  if (dirname(run)===scratch) await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
