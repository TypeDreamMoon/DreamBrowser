// Exercise the actual MCP SDK, packaged server, Win32 pipes, native framing,
// extension worker and isolated browser. Relay only replaces Chrome's registry
// lookup and port binding. It is absent from the shipping extension.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { launchExtension, type Scope } from './fixtures/driver.js'
import type { Args } from '../shared/types.js'

declare const dreamTest: {
  ui(m: Args): Promise<Args>
  hello(): Promise<void>
  drain(): Args[]
  receive(m: Args): void
  disconnect(): void
}
const scratch = resolve('.tmp/roundtrip')
const bundle = resolve(process.argv[2] || 'dist')
await mkdir(scratch, {recursive:true})
const run = await mkdtemp(join(scratch,'isolated-'))
const env = {DREAMBROWSER_RUN_DIR:join(run,'discovery'),DREAMBROWSER_RESEARCH_DIR:join(run,'research')}
const fixture = await readFile('tests/fixtures/article.html')
const draft = await readFile('tests/fixtures/work.html')
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBgH8WPNkAAAAASUVORK5CYII=', 'base64')
const web = createServer((req,res) => {
  if (req.url?.endsWith('.png')) res.writeHead(200, {'Content-Type':'image/png'}).end(image)
  else res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(req.url === '/work' ? draft : fixture)
})

async function relay(worker: Scope) {
  const manifest = JSON.parse(await readFile(join(bundle,'native/com.dreambrowser.host.json'),'utf8'))
  const host = spawn(join(bundle,'native',manifest.path), [manifest.allowed_origins[0], '--parent-window=0'],
    { windowsHide:true, timeout:100000, env:{...process.env,...env} })
  const closed = once(host,'close')
  let stopped = false
  let failure: unknown
  async function incoming() {
    let data = Buffer.alloc(0)
    for await (const chunk of host.stdout) {
      data = Buffer.concat([data,chunk])
      while (data.length >= 4) {
        const length = data.readUInt32LE()
        assert.ok(length > 0 && length <= 262144)
        if (data.length < length+4) break
        const packet = JSON.parse(data.subarray(4,4+length).toString())
        data = data.subarray(4+length)
        await worker.evaluate(message => dreamTest.receive(message), packet)
      }
    }
  }
  async function outgoing() {
    await worker.evaluate(() => dreamTest.hello())
    while (!stopped) {
      const messages = await worker.evaluate(() => dreamTest.drain())
      for (const message of messages) {
        const data = Buffer.from(JSON.stringify(message))
        const length = Buffer.alloc(4)
        length.writeUInt32LE(data.length)
        if (!host.stdin.write(Buffer.concat([length,data]))) await once(host.stdin,'drain')
      }
      await delay(12)
    }
  }
  const pumping = Promise.all([incoming(),outgoing()]).catch(e => {failure = e})
  return {
    async start() {
      for(let i=0;i<120;i++) {
        if(failure) throw failure
        if(host.exitCode !== null) throw Error('Native host terminated ' + host.exitCode)
        if(await worker.evaluate(async () => (await dreamTest.ui({type:'ui',action:'state'})).connected)) return
        await delay(50)
      }
      throw Error('Timed out while waiting for host handshake')
    },
    async stop() {
      stopped = true
      host.stdin.end()
      await closed
      await pumping
      await worker.evaluate(() => dreamTest.disconnect())
      if (failure) throw failure
    }
  }
}

async function verify() {
  web.listen(0,'127.0.0.1')
  await once(web,'listening')
  const address = web.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const browser = await launchExtension('dist/test-extension', run)
  const { worker } = browser
  const transport = new StdioClientTransport({command:process.execPath,args:[join(bundle,'server.mjs')],env})
  const client = new Client({name:'dreambrowser-integration',version:'1'})
  const inspect = async (name:string, args:Args = {}) =>
    CallToolResultSchema.parse(await client.callTool({name, arguments:args}, undefined, {timeout:45000}))
  const call = async (name:string,args:Args = {}):Promise<Args> => {
    const response = await inspect(name,args)
    assert.ok(!response.isError, name + ' ' + JSON.stringify(response.structuredContent?.error))
    return response.structuredContent || response.content[0]
  }
  let channel: Awaited<ReturnType<typeof relay>> | undefined
  try {
    await client.connect(transport)
    const catalog = await client.listTools()
    console.log('PASS SDK stdio handshake, tools:',catalog.tools.length)
    assert.deepEqual(await call('browser_profiles'),{profiles:[]})
    channel = await relay(worker)
    await channel.start()
    const diagnosis = await promisify(execFile)(process.execPath,[join(bundle,'doctor.mjs')],{
      env:{...process.env,...env}, windowsHide:true, timeout:10000
    })
    assert.match(diagnosis.stdout,/已连接个人资料数：1/)
    console.log('PASS packaged doctor recognizes a connected profile')
    const [{profileId}] = (await call('browser_profiles')).profiles
    assert.ok(profileId)
    const status = await call('browser_status',{profileId})
    assert.equal(status.connected,true)
    assert.equal(status.strict,false)
    assert.equal(status.allowAllSites,true)
    await worker.evaluate(() => dreamTest.ui({type:'ui',action:'settings',allowAllSites:false}))
    assert.equal(status.allowExport,false)
    assert.equal(status.tabCount,0)
    const target = {url:origin+'/article'}
    const denied = await inspect('browser_open',target)
    assert.equal((denied.structuredContent?.error as Args).code,'ORIGIN_DENIED')
    await worker.evaluate(async url => {
      await dreamTest.ui({type:'ui',action:'allowOrigin',origin:url})
      await chrome.tabs.update({url:url+'/work'})
    },origin)
    await delay(400)
    const {tab} = await call('browser_open',target)
    const tabs = await call('browser_tabs')
    assert.deepEqual(tabs.tabs.map((t:Args) => t.tab), [tab])
    assert.doesNotMatch(JSON.stringify(tabs), /草稿|\/work|documentId|tabId/)
    const {markdown,nextCursor} = await call('browser_read',{tab,limit:1500})
    assert.match(markdown,/MARKER_START/)
    assert.ok(nextCursor)
    assert.equal((await call('browser_find',{tab,text:'MARKER_END'})).matches.length,1)
    const {images} = await call('browser_images',{tab})
    assert.ok(images.length)
    const pic = await call('browser_view_image',{tab,ref:images[0].ref})
    assert.equal(pic.type,'image')
    assert.equal(pic.mimeType,'image/png')
    console.log('PASS granted tab only, long article and inline image')
    const notAllowed = await inspect('browser_save_article',{tab})
    assert.equal((notAllowed.structuredContent?.error as Args).code,'EXPORT_DENIED')
    await worker.evaluate(() => dreamTest.ui({type:'ui',action:'settings',allowExport:true}))
    const saved = await call('browser_save_article',{tab,folder:'渲染'})
    assert.ok(saved.articlePath.startsWith(env.DREAMBROWSER_RESEARCH_DIR))
    const article = await readFile(saved.articlePath,'utf8')
    assert.match(article,/MARKER_START[\s\S]*MARKER_END/)
    assert.match(article,/assets\/0001.png/)
    assert.equal(saved.codeCount,1)
    console.log('PASS export, article characters:',article.length,'images:',saved.imageCount,'reported missing:',saved.missingImages)
    const pending = inspect('browser_wait',{tab,text:'never appears',timeoutMs:12000})
    let task: Args | undefined
    for(let i=0;i<50 && !task;i++) {
      await delay(20)
      task = (await call('browser_status')).tasks.find((t: Args) => t.tool==='browser_wait')
    }
    assert.ok(task)
    assert.equal((await call('browser_cancel',{taskId:task.taskId})).cancelled,true)
    assert.equal(((await pending).structuredContent?.error as Args).code,'CANCELLED')
    const snapshot = await call('browser_snapshot',{tab})
    const ref = snapshot.elements.find((e:Args) => e.role==='textbox').ref
    await call('browser_type',{tab,ref,text:'后台输入'})
    const png = await call('browser_screenshot',{tab})
    assert.equal(png.type,'image')
    assert.equal(png.mimeType,'image/png')
    assert.ok(png.data.startsWith('iVBOR'))
    await call('browser_close',{tab})
    assert.deepEqual((await call('browser_tabs')).tabs,[])
    console.log('PASS cancellation, input, screenshot, close')
    await channel.stop()
    channel = undefined
    assert.deepEqual((await call('browser_profiles')).profiles,[])
    console.log('PASS disconnect and discovery cleanup')
  } finally {
    try { await client.close() } finally {
      try { if (channel) await channel.stop() } finally { await browser.close() }
    }
  }
}
try { await verify() } finally {
  web.closeAllConnections()
  web.close()
  if (dirname(run) === scratch) await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
