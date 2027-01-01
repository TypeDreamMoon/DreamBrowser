import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { after, before, describe, test, type TestContext } from 'node:test'
import { call, profiles } from '../server/client.js'

const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/'
const scratch = resolve('.tmp/native')
let dir: string
let exe: string

function frame(message: unknown) {
  const body = Buffer.from(JSON.stringify(message))
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length)
  return Buffer.concat([header, body])
}

// A stream read can contain a partial frame or several complete frames.
function reader(stream: Readable) {
  const chunks = stream[Symbol.asyncIterator]()
  let data: Buffer = Buffer.alloc(0)
  return async () => {
    while (data.length < 4 || data.length < data.readUInt32LE() + 4) {
      const chunk = await chunks.next()
      assert(!chunk.done, 'Host closed before sending a complete frame')
      data = Buffer.concat([data, chunk.value])
    }
    const size = data.readUInt32LE()
    const packet = JSON.parse(data.subarray(4, size + 4).toString('utf8'))
    data = data.subarray(size + 4)
    return packet
  }
}

function launch(t: TestContext, source = origin) {
  const child = spawn(exe, [source, '--parent-window=0'], {
    env: { ...process.env, DREAMBROWSER_RUN_DIR: dir }, windowsHide: true, timeout: 25_000
  })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  return { child, closed, read: reader(child.stdout) }
}

async function connect(t: TestContext, profileId: string) {
  const pipe = createConnection('\\\\.\\pipe\\dreambrowser-v1-' + profileId)
  t.after(() => { pipe.destroy() })
  await once(pipe, 'connect')
  return { pipe, read: reader(pipe) }
}

async function ready(t: TestContext) {
  const host = launch(t)
  const profileId = randomUUID()
  const label = '本地测试 🌙'
  const hello = frame({ kind: 'hello', version: 1, profileId, label })
  host.child.stdin.write(hello.subarray(0, 2))
  host.child.stdin.write(hello.subarray(2))
  assert.deepEqual(await host.read(), { kind: 'ready', version: 1 })
  const path = join(dir, profileId + '.json')
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, profileId, label, pid: host.child.pid })
  return { ...host, profileId, hello, path }
}

function request() {
  return { kind: 'request', id: randomUUID(), tool: 'browser_status', args: {} }
}

describe('Windows Native Messaging host', { skip: process.platform !== 'win32' }, () => {
  before(() => {
    mkdirSync(scratch, { recursive: true })
    dir = mkdtempSync(join(scratch, 'test-'))
    execFileSync('dotnet', ['build', 'native/DreamBrowser.Host.csproj', '-c', 'Release',
      '--artifacts-path', join(dir, 'build'), '-o', join(dir, 'app'),
      '-p:NuGetAudit=false', '-p:UseSharedCompilation=false'], {
      windowsHide: true, env: { ...process.env, DOTNET_CLI_HOME: join(dir, 'cli'),
        DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
        DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true' }
    })
    exe = join(dir, 'app', 'DreamBrowser.Host.exe')
    writeFileSync(join(dir, 'app', 'com.dreambrowser.host.json'), JSON.stringify({
      name: 'com.dreambrowser.host', type: 'stdio', path: exe, allowed_origins: [origin]
    }))
  })

  after(() => {
    if (dir?.startsWith(join(scratch, 'test-'))) rmSync(dir, { recursive: true, maxRetries: 3 })
  })

  test('rejects unlisted origins and invalid hello, and owns only its own descriptor', async t => {
    const denied = launch(t, 'chrome-extension://' + 'p'.repeat(32) + '/')
    assert.equal((await denied.closed)[0], 2)
    const invalid = launch(t)
    invalid.child.stdin.end(frame({ kind: 'hello', version: 1, profileId: '../invalid', label: '' }))
    assert.equal((await invalid.closed)[0], 1)
    const host = await ready(t)
    const duplicate = launch(t)
    duplicate.child.stdin.end(host.hello)
    assert.equal((await duplicate.closed)[0], 1)
    assert(existsSync(host.path))
    host.child.stdin.end()
    assert.equal((await host.closed)[0], 0)
    assert(!existsSync(host.path))
    const replacement = launch(t)
    replacement.child.stdin.write(host.hello)
    assert.equal((await replacement.read()).kind, 'ready')
    replacement.child.kill()
    await replacement.closed
    assert(!existsSync(host.path))
  })

  test('reclaims a matching stale descriptor after an unclean shutdown, even with a reused PID', async t => {
    const profileId = randomUUID()
    const path = join(dir, profileId + '.json')
    const label = 'Reconnected'
    // The OS can assign a previous host's PID to an unrelated process after boot.
    writeFileSync(path, JSON.stringify({ version: 1, profileId, label: 'Previous', pid: process.pid }))
    const host = launch(t)
    const hello = frame({ kind:'hello', version:1, profileId, label })
    host.child.stdin.write(hello)
    assert.deepEqual(await host.read(), {kind:'ready', version:1})
    const expected = {version:1, profileId, label, pid:host.child.pid}
    assert.deepEqual(JSON.parse(readFileSync(path,'utf8')), expected)
    const duplicate = launch(t)
    duplicate.child.stdin.end(hello)
    assert.equal((await duplicate.closed)[0],1)
    assert.deepEqual(JSON.parse(readFileSync(path,'utf8')), expected)
    const result = call(profileId, 'browser_status', {}, AbortSignal.timeout(5000))
    const status = await host.read()
    assert.equal(status.tool, 'browser_status')
    host.child.stdin.write(frame({kind:'response',id:status.id,ok:true,result:{connected:true}}))
    assert.deepEqual(await result,{connected:true})
    host.child.stdin.end()
    assert.equal((await host.closed)[0],0)
    assert(!existsSync(path))
  })

  test('preserves unrelated files, foreign descriptors and future formats', async t => {
    const profileId = randomUUID()
    const descriptor = {version:1, profileId, label:'Private', pid:100}
    const path = join(dir,profileId + '.json')
    for (const contents of ['unrelated text', JSON.stringify({...descriptor,profileId:randomUUID()}),
      JSON.stringify({...descriptor,version:2}),JSON.stringify({...descriptor,extra:42}),
      JSON.stringify({...descriptor,pid:0}), 'x'.repeat(5000)]) {
      writeFileSync(path,contents)
      const host=launch(t)
      host.child.stdin.end(frame({kind:'hello',version:1,profileId,label:'New'}))
      assert.equal((await host.closed)[0],1)
      assert.equal(readFileSync(path,'utf8'),contents)
    }
  })

  test('setup is a separate origin-checked port and does not publish a browser or install on inspection', async t=>{
    const cacheDir=join(dir,'缓存 A'), modelDir=join(dir,'模型 B')
    const setup=async(overrides:Record<string,unknown>={})=>{
      const host=launch(t)
      host.child.stdin.end(frame({kind:'media',version:1,action:'inspect',cacheDir,modelDir,...overrides}))
      const result=await host.read()
      assert.equal((await host.closed)[0],0)
      return result
    }
    const info=await setup()
    assert.equal(info.ok,true)
    assert.equal(info.target,join(modelDir,'DreamBrowser-Whisper'))
    assert.equal(info.installed,false)
    assert.equal(existsSync(cacheDir),false)
    assert.equal(existsSync(modelDir),false)
    const paths=launch(t)
    paths.child.stdin.end(frame({kind:'media',version:1,action:'locations',exportDir:cacheDir,inboxDir:dir}))
    assert.deepEqual(await paths.read(),{ok:true,exportDir:cacheDir,inboxDir:dir})
    assert.equal(existsSync(cacheDir),false)
    const missing=launch(t)
    missing.child.stdin.end(frame({kind:'media',version:1,action:'locations',exportDir:'',inboxDir:modelDir}))
    assert.equal((await missing.read()).code,'VIDEO_INBOX_MISSING')
    assert.equal((await setup({action:'install',url:'https://example.invalid/'})).ok,false)
    for(const path of ['..\\secret','C:\\foo\\..\\test','\\\\server\\x','C:\\test\\nul.txt',info.target])
      assert.equal((await setup({cacheDir:path})).ok,false)
    const link=join(dir,'not-a-folder')
    symlinkSync(dir,link,'junction')
    assert.equal((await setup({modelDir:join(link,'models')})).ok,false)
    mkdirSync(info.target,{recursive:true})
    writeFileSync(join(info.target,'notes'),'keep')
    assert.equal((await setup({action:'install'})).code,'SPEECH_DIRECTORY_OCCUPIED')
    assert.equal(readFileSync(join(info.target,'notes'),'utf8'),'keep')
    const host=await ready(t)
    const {pipe,read}=await connect(t,host.profileId)
    pipe.write(frame({...request(),tool:'mediaInstall'}))
    assert.equal((await read()).error.code,'INVALID_REQUEST')
  })

  test('untrusted offline speech archive fails before extraction and removes staging and lock',()=>{
    const source=join(dir,'offline'),dest=join(dir,'install')
    mkdirSync(source)
    writeFileSync(join(source,'whisper-bin-x64.zip'),'corrupted')
    const result=spawnSync(exe,['--install-speech',dest,source],{windowsHide:true,encoding:'utf8',timeout:10000})
    assert.equal(result.status,1)
    assert.match(result.stdout,/SPEECH_INTEGRITY 语音组件校验失败/)
    assert.deepEqual(readdirSync(dest),[])
  })

  test('handles probes, fragmented requests, concurrent clients, reversed replies and a >1 MiB result', async t => {
    const host = await ready(t)
    const open = () => connect(t, host.profileId)
    for (let i = 0; i < 64; i++) (await open()).pipe.destroy()
    const a = await open()
    const b = await open()
    const first = request()
    const second = request()
    const packet = frame(first)
    a.pipe.write(packet.subarray(0, 8))
    a.pipe.write(packet.subarray(8))
    assert.deepEqual(await host.read(), first)
    b.pipe.write(frame(second))
    assert.deepEqual(await host.read(), second)
    const success = { kind: 'response', id: first.id, ok: true, result: { markdown: '中文'.repeat(200_000) } }
    const failure = { kind: 'response', id: second.id, ok: false, error: { code: 'DENIED', message: '未授权' } }
    host.child.stdin.write(Buffer.concat([frame(failure), frame(success)]))
    assert.deepEqual(await b.read(), failure)
    assert.deepEqual(await a.read(), success)
  })

  test('cancels only the disconnected or cancelling client, rejects reused IDs and ignores late replies', async t => {
    const host = await ready(t)
    const open = () => connect(t, host.profileId)
    const first = request()
    const a = await open()
    a.pipe.write(frame(first))
    assert.deepEqual(await host.read(), first)
    const duplicate = await open()
    duplicate.pipe.write(frame(first))
    assert.equal((await duplicate.read()).error.code, 'DUPLICATE_ID')
    a.pipe.destroy()
    assert.deepEqual(await host.read(), { kind: 'cancel', id: first.id })
    const replay = await open()
    replay.pipe.write(frame(first))
    assert.equal((await replay.read()).error.code, 'DUPLICATE_ID')
    const b = await open()
    const second = request()
    b.pipe.write(frame(second))
    assert.deepEqual(await host.read(), second)
    host.child.stdin.write(frame({ kind: 'response', id: first.id, ok: true, result: {} }))
    const cancel = { kind: 'cancel', id: second.id }
    b.pipe.write(frame(cancel))
    assert.deepEqual(await host.read(), cancel)
    assert.equal((await b.read()).error.code, 'CANCELLED')
  })

  test('isolates bad pipe frames, rejects unsupported tools and malformed results, and caps Chrome frames', async t => {
    const host = await ready(t)
    const open = () => connect(t, host.profileId)
    const oversized = await open()
    const ended = once(oversized.pipe, 'close')
    oversized.pipe.write(Buffer.from([1, 0, 4, 0]))
    await ended
    for (const bad of [{ tool: 'browser_eval' }, { args: [] }, { extra: true }]) {
      const client = await open()
      client.pipe.write(frame({ ...request(), ...bad }))
      assert.equal((await client.read()).error.code, 'INVALID_REQUEST')
    }
    const good = await open()
    const msg = request()
    good.pipe.write(frame(msg))
    assert.deepEqual(await host.read(), msg)
    host.child.stdin.write(frame({ kind: 'response', id: msg.id, ok: true, result: [] }))
    assert.equal((await good.read()).error.code, 'INVALID_RESPONSE')
    host.child.stdin.write(Buffer.from([1, 0, 0, 1]))
    assert.equal((await host.closed)[0], 1)
    assert(!existsSync(host.path))
  })

  test('Node client discovers separate profiles, targets one, aborts and detects Chrome exit', async t => {
    const previous = process.env.DREAMBROWSER_RUN_DIR
    process.env.DREAMBROWSER_RUN_DIR = dir
    t.after(() => {
      if (previous === undefined) delete process.env.DREAMBROWSER_RUN_DIR
      else process.env.DREAMBROWSER_RUN_DIR = previous
    })
    const a = await ready(t)
    const b = await ready(t)
    assert.deepEqual((await profiles()).map(p => p.profileId).sort(), [a.profileId, b.profileId].sort())
    const controller = new AbortController()
    const status = call(b.profileId, 'browser_status', {}, controller.signal)
    const req = await b.read()
    assert.equal(req.tool, 'browser_status')
    b.child.stdin.write(frame({ kind: 'response', id: req.id, ok: true, result: { connected: true } }))
    assert.deepEqual(await status, { connected: true })
    const cancelled = assert.rejects(call(a.profileId, 'browser_wait', { tab: 'opaque', text: '目标' },
      controller.signal), { name: 'AbortError' })
    const wait = await a.read()
    controller.abort()
    await cancelled
    assert.deepEqual(await a.read(), { kind: 'cancel', id: wait.id })
    const lost = assert.rejects(call(a.profileId, 'browser_tabs', {}, new AbortController().signal),
      { code: 'DISCONNECTED' })
    assert.equal((await a.read()).tool, 'browser_tabs')
    a.child.stdin.end()
    await lost
    await a.closed
    assert.deepEqual(await profiles(), [{ profileId: b.profileId, label: '本地测试 🌙' }])
  })

  test('keeps pipe clients isolated during bursts of overlapping calls', async t => {
    const host = await ready(t)
    const signal = AbortSignal.timeout(10_000)
    for (let batch = 0; batch < 5; batch++) {
      const tabs = Array.from({ length: 12 }, (_, i) => 'tab-' + batch + '-' + i)
      const results = Promise.all(tabs.map(tab => call(host.profileId, 'browser_links', { tab }, signal)))
      const answer = async () => {
        const replies = []
        for (const _tab of tabs) {
          const { id, args } = await host.read()
          replies.unshift(frame({ kind: 'response', id, ok: true, result: { target: args.tab } }))
        }
        host.child.stdin.write(Buffer.concat(replies))
      }
      const [actual] = await Promise.all([results, answer()])
      assert.deepEqual(actual, tabs.map(target => ({ target })))
    }
  })
})
