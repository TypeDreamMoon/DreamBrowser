import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import { parseSite, startPanel, type PanelApi } from '../extension/panel.js'
import type { Grant, State } from '../shared/types.js'

const html = readFileSync(new URL('../extension/panel.html', import.meta.url), 'utf8')
const page: Grant = {
  id: 'grant-id', mode: 'read', tabId: 7, windowId: 1, documentId: 'doc', owned: false,
  origin: 'https://example.test', url: 'https://example.test/article',
  title: '<img src=x onerror=alert(1)>安全阅读',
}

async function mount(t: TestContext, initial: Partial<State> = {}) {
  const dom = new JSDOM(html, { pretendToBeVisual: true })
  const doc = dom.window.document
  const state: State = {
    connected: true, profileId: 'profile-id', label: '研究', paused: false, strict: false,
    allowExport: false, allowAllSites: true, showPointer:true, allowScreenshots:true, screenshotSessions:0,
    allowedOrigins: [], grants: [], tasks: [], recent: [], ...initial,
  }
  const active = { id: page.tabId, url: page.url + '?private=test', title: page.title, status: 'complete' as const, incognito: false }
  const messages: Parameters<PanelApi['send']>[0][] = []
  const patterns: string[] = []
  const api: PanelApi = {
    async active() { return { ...active } },
    async request(pattern) { patterns.push(pattern); return true },
    async choose(action){return {pickCache:'D:\\工作资料\\缓存',pickModel:'E:\\Models',pickExport:'D:\\导出',pickInbox:'E:\\素材'}[action]},
    async send(message) {
      const { type, action, ...args } = message
      assert.equal(type, 'ui')
      if (action !== 'state') messages.push(message)
      switch (action) {
        case 'state': break
        case 'settings': Object.assign(state, args); break
        case 'locations':
          if(state.locations?.exportDir!==args.exportDir)state.allowExport=false
          state.locations={exportDir:String(args.exportDir),inboxDir:String(args.inboxDir)}
          break
        case 'mediaInspect': break
        case 'mediaSave':
          if(args.cacheDir==='bad')return {ok:false,error:{code:'BAD',message:'请选择本地磁盘。'}}
          Object.assign(state.media!,args)
          break
        case 'mediaInstall': Object.assign(state.media!,{phase:'downloading',bytes:450,total:900});break
        case 'mediaCancel': Object.assign(state.media!,{phase:'missing'});break
        case 'mediaToggle': Object.assign(state.media!,{enabled:args.enabled});break
        case 'grant': state.grants = [{ ...page, tabId: Number(args.tabId), mode: args.mode as Grant['mode'] }]; break
        case 'revoke': state.grants = []; break
        case 'allowOrigin': state.allowedOrigins.push(String(args.origin)); break
        case 'removeOrigin': state.allowedOrigins = []; break
        case 'cancel': state.tasks = []; break
        case 'reconnect': state.connected = true; break
        default: throw new Error('unexpected message')
      }
      return { ok: true, result: structuredClone(state) }
    },
  }
  const panel = startPanel(doc, api)
  t.after(() => { panel.stop(); dom.window.close() })
  await panel.ready
  const get = (id: string) => doc.getElementById(id) as HTMLInputElement
  const fill = (id: string, value: string) => {
    get(id).value = value
    get(id).dispatchEvent(new dom.window.Event('input'))
  }
  const click = async (id: string) => { get(id).click(); await settle() }
  return { api, active, panel, state, get, click, fill, messages, patterns, doc }
}

test('only accepts individual HTTP(S) origins, preserving explicit ports for worker checks', () => {
  assert.deepEqual(parseSite(' HTTPS://Example.Test:8443/ '),
    { origin: 'https://example.test:8443', pattern: 'https://example.test/*' })
  assert.deepEqual(parseSite('http://127.0.0.1:3000'),
    { origin: 'http://127.0.0.1:3000', pattern: 'http://127.0.0.1/*' })
  for (const input of ['<all_urls>', 'https://*', 'https://*.example.test', 'https://%2a',
    'http://name:pass@site.test', 'chrome://settings', 'file:///test', 'https://a.test/page',
    'https://a.test#part', 'https://a.test?q=test', 'http://a.test\\path', 'https://', 'data:,']) {
    assert.equal(parseSite(input), undefined, input)
  }
})

test('defaults are explicit and read access requests no host permission or private URL', async t => {
  const { get, click, messages, patterns, doc } = await mount(t)
  assert.equal(get('strict').checked, false)
  assert.equal(get('allowExport').checked, false)
  assert.match(get('exportInfo').textContent!, /浏览器重启后需重新授权/)
  assert.match(get('siteForm').textContent!, /浏览器重启后需重新授权/)
  assert.equal(get('control').disabled, false)
  assert.equal(messages.length, 0)
  await click('read')
  assert.deepEqual(messages, [{ type: 'ui', action: 'grant', tabId: 7, mode: 'read' }])
  assert.deepEqual(patterns, [])
  assert.equal(doc.querySelector('img'), null)
  assert.ok(get('grants').textContent?.includes(page.title))
  assert.ok(!doc.body.textContent?.includes('private=test'))
  get('grants').querySelector('button')!.click()
  await settle()
  assert.deepEqual(messages.at(-1), { type: 'ui', action: 'revoke', id: page.id })
  assert.equal(get('noGrants').hidden, false)
})

test('all websites defaults on, can be narrowed and leaves export untouched', async t => {
  const {get, click, messages, patterns} = await mount(t)
  await click('sites')
  assert.equal(get('allowAllSites').checked, true)
  assert.equal(get('limitedSites').hidden, true)
  await click('allowAllSites')
  assert.equal(get('limitedSites').hidden, false)
  assert.deepEqual(messages.at(-1), {type:'ui', action:'settings', allowAllSites:false})
  await click('allowAllSites')
  assert.equal(get('limitedSites').hidden, true)
  assert.equal(get('allowExport').checked, false)
  assert.deepEqual(patterns, [])
})

test('control confirmation is tied to the same active tab and location', async t => {
  const { click, messages, get, active, panel } = await mount(t)
  await click('control')
  assert.equal(messages.length, 0)
  active.url = page.url + '/changed'
  await click('accept')
  assert.equal(messages.length, 0)
  assert.match(get('message').textContent!, /页面已改变/)
  await click('control')
  active.id++
  await panel.refresh()
  assert.equal(get('confirm').hidden, true)
  await click('control')
  await click('accept')
  assert.deepEqual(messages, [{ type: 'ui', action: 'grant', tabId: 8, mode: 'control' }])
  assert.match(get('hint').textContent!, /留在此页观看/)
  await click('read')
  assert.equal(messages.at(-1)?.mode, 'read')
})

test('unavailable and internal pages fail closed, including while paused', async t => {
  const { active, panel, get, click, messages } = await mount(t)
  for (const url of ['', 'chrome://settings/', 'file:///local', 'https://user@a.test']) {
    active.url = url
    await panel.refresh()
    assert.equal(get('read').disabled, true)
    assert.equal(get('control').disabled, true)
    assert.equal(get('fill').hidden, true)
  }
  active.url = page.url
  await click('pause')
  await panel.refresh()
  assert.equal(get('read').disabled, true)
  await click('pause')
  assert.deepEqual(messages.map(m => m.paused), [true, false])
  assert.equal(get('read').disabled, false)
})

test('AI pointer is on by default and can be disabled independently of access', async t => {
  const {get, click, messages, state, panel} = await mount(t)
  await click('settings')
  assert.equal(get('showPointer').checked, true)
  assert.match(get('pointerInfo').textContent!, /截图时自动隐藏/)
  await click('showPointer')
  await panel.refresh()
  assert.deepEqual(messages, [{type:'ui', action:'settings', showPointer:false}])
  assert.equal(get('showPointer').checked, false)
  assert.ok(!state.strict && state.allowAllSites && !state.allowExport)
})

test('panel can opt out of debugging without disabling ordinary actions', async t => {
  const {get, click, messages, state} = await mount(t,{screenshotSessions:2})
  await click('settings')
  assert.match(get('captureStatus').textContent!,/2 个标签/)
  await click('allowScreenshots')
  assert.deepEqual(messages,[{type:'ui',action:'settings',allowScreenshots:false}])
  assert.match(get('captureStatus').textContent!,/已关闭/)
  assert.ok(!state.strict && state.showPointer)
})

test('settings follow worker state while polling preserves a dirty profile name', async t => {
  const { click, fill, get, messages, state, panel } = await mount(t)
  await click('settings')
  await click('strict')
  assert.equal(get('control').disabled, true)
  await click('allowExport')
  fill('label', '  论文调研  ')
  state.label = '其他窗口'
  await panel.refresh()
  assert.equal(get('label').value, '  论文调研  ')
  await click('save')
  assert.equal(get('profile').textContent, '论文调研')
  assert.deepEqual(messages, [
    { type: 'ui', action: 'settings', strict: true },
    { type: 'ui', action: 'settings', allowExport: true },
    { type: 'ui', action: 'settings', label: '论文调研' },
  ])
})

test('site permissions checked in limited mode, denied requests never reach the worker', async t => {
  const { api, click, fill, get, patterns, messages } = await mount(t,{allowAllSites:false})
  await click('sites')
  await click('fill')
  assert.equal(get('site').value, page.origin)
  const request = api.request
  api.request = async () => false
  await click('allow')
  assert.equal(messages.length, 0)
  assert.match(get('message').textContent!, /未获得/)
  api.request = request
  fill('site', 'http://localhost:8123')
  assert.match(get('scope').textContent!, /所有端口/)
  get('allow').click()
  assert.deepEqual(patterns, ['http://localhost/*'])
  await settle()
  assert.deepEqual(messages, [{ type: 'ui', action: 'allowOrigin', origin: 'http://localhost:8123' }])
  get('origins').querySelector('button')!.click()
  await settle()
  assert.deepEqual(messages.at(-1), { type: 'ui', action: 'removeOrigin', origin: 'http://localhost:8123' })
})

test('general settings have no machine paths, only persist chosen locations and clear without deleting files',async t=>{
  const {click,get,panel,state,messages,doc}=await mount(t,{locations:{exportDir:'',inboxDir:''}})
  await click('settings')
  assert.doesNotMatch(doc.body.textContent!,/\b[A-Z]:[\\/]/)
  assert.equal(get('exportDir').value,'')
  assert.equal(get('inboxDir').value,'')
  assert.equal(get('saveLocations').disabled,true)
  await click('chooseExport')
  await click('chooseInbox')
  await panel.refresh()
  assert.equal(get('exportDir').value,'D:\\导出')
  assert.equal(get('inboxDir').value,'E:\\素材')
  assert.equal(get('allowExport').disabled,true)
  await click('saveLocations')
  assert.deepEqual(messages.at(-1),{type:'ui',action:'locations',exportDir:'D:\\导出',inboxDir:'E:\\素材'})
  assert.equal(get('allowExport').checked,false)
  await click('allowExport')
  assert.equal(get('allowExport').checked,true)
  await click('clearLocations')
  assert.equal(state.locations?.exportDir,'D:\\导出')
  await click('saveLocations')
  assert.equal(get('allowExport').checked,false)
  assert.deepEqual(state.locations,{exportDir:'',inboxDir:''})
})

test('media fields survive polling, selection, validation failure and explicit reset',async t=>{
  const {get,click,state,fill,messages,panel}=await mount(t,{media:{cacheDir:'',modelDir:'',phase:'missing',enabled:false}})
  await click('settings')
  assert.equal(get('mediaView').hidden,true)
  await click('mediaSettings')
  assert.equal(get('mediaView').hidden,false)
  assert.deepEqual(messages.map(m=>m.action),['mediaInspect'])
  assert.equal(get('enableSpeech').disabled,true)
  await click('chooseCache')
  await click('chooseModel')
  await panel.refresh()
  assert.equal(get('cacheDir').value,'D:\\工作资料\\缓存')
  assert.equal(get('modelDir').value,'E:\\Models')
  assert.equal(get('installSpeech').disabled,true)
  await click('saveMedia')
  assert.deepEqual(messages.at(-1),{type:'ui',action:'mediaSave',cacheDir:'D:\\工作资料\\缓存',modelDir:'E:\\Models'})
  fill('cacheDir','bad')
  await click('saveMedia')
  assert.equal(get('pathStatus').textContent,'请选择本地磁盘。')
  assert.equal(get('cacheDir').value,'bad')
  assert.equal(state.media?.cacheDir,'D:\\工作资料\\缓存')
  await click('resetMedia')
  assert.equal(get('modelDir').value,'')
  await click('saveMedia')
  assert.equal(state.media?.cacheDir,'')
  assert.equal(state.media?.modelDir,'')
  assert.equal(get('saveMedia').disabled,true)
})

test('speech download, progress, cancellation and activation use distinct panel controls',async t=>{
  const {get,click,messages,state,panel}=await mount(t,{media:{cacheDir:'',modelDir:'',phase:'missing',enabled:false}})
  await click('settings')
  await click('mediaSettings')
  assert.equal(get('installSpeech').textContent,'一键下载')
  await click('installSpeech')
  assert.equal(get('cancelSpeech').hidden,false)
  assert.match(get('downloadSize').textContent!,/50%/)
  assert.equal(get('cacheDir').disabled,true)
  await click('cancelSpeech')
  assert.equal(get('installSpeech').hidden,false)
  await click('installSpeech')
  state.media!.phase='installed'
  await panel.refresh()
  assert.equal(get('speechStatus').textContent,'已下载')
  assert.equal(get('enableSpeech').textContent,'启用转录')
  assert.equal(state.media?.enabled,false)
  await click('enableSpeech')
  assert.equal(get('speechStatus').textContent,'已启用')
  assert.equal(get('enableSpeech').textContent,'停用转录')
  await click('enableSpeech')
  assert.equal(state.media?.enabled,false)
  assert.deepEqual(messages.map(m=>m.action),['mediaInspect','mediaInstall','mediaCancel','mediaInstall','mediaToggle','mediaToggle'])
})

test('video progress is visible and can be cancelled without knowing the source URL', async t=>{
  const {get,click,messages}=await mount(t,{
    tasks:[{tool:'browser_video_analyze',taskId:'video-task',progress:'提取画面 · 4 / 12',startedAt:Date.now()}]
  })
  await click('tasks')
  assert.match(get('running').textContent!,/分析视频.*提取画面 · 4 \/ 12/)
  get('running').querySelector('button')!.click()
  await settle()
  assert.deepEqual(messages,[{type:'ui',action:'cancel',taskId:'video-task'}])
})

test('tasks can be cancelled by opaque id and reconnection is explicit', async t => {
  const { click, get, messages, panel } = await mount(t, {
    connected: false, grants: [page],
    tasks: [{ taskId: 'task-id', tool: 'browser_read', tab: page.id, startedAt: Date.now() }],
    recent: [
      { tool: 'browser_click', at: Date.now(), ok: false, code: 'TAB_ACTIVE' },
      { tool: 'browser_view_image', at: Date.now(), ok: false, code: 'USER_ACTION_REQUIRED' },
    ],
  })
  assert.equal(get('issue').hidden, false)
  await click('reconnect')
  assert.equal(get('issue').hidden, true)
  await click('tasks')
  assert.match(get('running').textContent!, /读取正文/)
  assert.match(get('recent').textContent!, /已保留正在查看的标签 · TAB_ACTIVE/)
  assert.match(get('recent').textContent!, /查看配图.*需要你接手 · USER_ACTION_REQUIRED/)
  const cancel = get('running').querySelector('button')!
  await panel.refresh()
  assert.equal(get('running').querySelector('button'), cancel)
  cancel.click()
  await settle()
  assert.deepEqual(messages, [{ type: 'ui', action: 'reconnect' }, { type: 'ui', action: 'cancel', taskId: 'task-id' }])
  assert.equal(get('idle').hidden, false)
})

test('stale polling cannot overwrite a newer setting or expose raw transport errors', async t => {
  const { api, panel, state, click, get } = await mount(t)
  const send = api.send
  type Reply = Awaited<ReturnType<PanelApi['send']>>
  let release!: (reply: Reply) => void
  const pending = new Promise<Reply>(resolve => { release = resolve })
  const stale = structuredClone(state)
  api.send = () => pending
  const delayed = panel.refresh()
  api.send = send
  await click('pause')
  release({ ok: true, result: stale })
  await delayed
  assert.equal(get('connection').textContent, '已暂停')
  api.send = async () => { throw new Error('private transport detail') }
  await panel.refresh()
  assert.equal(get('read').disabled, true)
  assert.equal(get('pause').disabled, true)
  assert.doesNotMatch(get('reason').textContent!, /private transport detail/)
})
