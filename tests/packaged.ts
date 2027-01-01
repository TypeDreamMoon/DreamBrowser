// Smoke-check an unpacked production bundle in Chrome for Testing. Only the
// extension's own UI is opened, always in a new headless profile.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launchExtension } from './fixtures/driver.js'

const root = resolve(process.argv[2] || 'dist')
const extension = join(root,'extension')
const manifest = JSON.parse(await readFile(join(extension,'manifest.json'),'utf8'))
const host = JSON.parse(await readFile(join(root,'native/com.dreambrowser.host.json'),'utf8'))
assert.deepEqual(manifest.host_permissions,['https://*/*','http://*/*'])
assert.ok(manifest.permissions.includes('nativeMessaging'))
assert.ok(!manifest.permissions.includes('cookies'))
assert.ok(!manifest.permissions.includes('tabs'))
assert.ok(!manifest.permissions.includes('history'))
assert.equal(host.name,'com.dreambrowser.host')
assert.equal(host.path,'DreamBrowser.Host.exe')
assert.equal(host.allowed_origins.length,1)
assert.doesNotMatch(await readFile(join(extension,'worker.js'),'utf8'), /dreamTest|captureVisibleTab|bringToFront|activateTarget/)
const scratch = resolve('.tmp/production')
await mkdir(scratch,{recursive:true})
const run = await mkdtemp(join(scratch,'unpacked-'))
try {
  const chromeSession = await launchExtension(extension,run)
  try {
    const {worker,openPanel} = chromeSession
    assert.equal(worker.url,host.allowed_origins[0]+'worker.js')
    const panel = await openPanel()
    assert.equal(await worker.evaluate(()=> 'dreamTest' in globalThis),false)
    const inspect = () => panel.evaluate(async () => {
      const reply = await chrome.runtime.sendMessage({type:'ui',action:'state'})
      if (!reply.ok) throw Error('Panel state unavailable')
      const {grants,allowedOrigins,strict,allowExport,connected,lastError} = reply.result
      return {title:document.title,grants,allowedOrigins,strict,allowExport,allowAllSites:reply.result.allowAllSites,
        showPointer:reply.result.showPointer,videoIntegration:reply.result.videoIntegration,
        videoProtocol:reply.result.videoProtocol,media:reply.result.media,locations:reply.result.locations,
        connected,notified:!!lastError}
    })
    let current = await inspect()
    for(let i=0;i<60 && !current.connected && !current.notified;i++){
      await delay(100)
      current = await inspect()
    }
    assert.equal(current.title,'DreamBrowser')
    assert.equal(current.strict,false)
    assert.equal(current.allowAllSites,true)
    assert.equal(current.showPointer,true)
    assert.equal(current.videoIntegration,true)
    assert.equal(current.videoProtocol,2)
    assert.deepEqual(current.media,{cacheDir:'',modelDir:'',enabled:false,phase:'unknown'})
    assert.deepEqual(current.locations,{exportDir:'',inboxDir:''})
    assert.equal(current.allowExport,false)
    assert.deepEqual(current.allowedOrigins,[])
    assert.deepEqual(current.grants,[])
    assert.ok(current.connected || current.notified)
    const toggle = await panel.evaluate(async () => {
      const paused = await chrome.runtime.sendMessage({type:'ui',action:'settings',paused:true})
      const resumed = await chrome.runtime.sendMessage({type:'ui',action:'settings',paused:false})
      return [paused.result.paused,resumed.result.paused]
    })
    assert.deepEqual(toggle,[true,false])
    console.log('PASS production ID, worker, panel messaging, empty permissions and pause/resume',
      current.connected ? 'host connected' : 'missing host reported')
  } finally { await chromeSession.close() }
} finally {
  if (dirname(run)===scratch) await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
