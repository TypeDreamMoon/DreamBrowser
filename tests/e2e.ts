// Run against the test bundle only. No Chrome profiles, Native Messaging registration or desktop input.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { launchExtension, type Scope } from './fixtures/driver.js'
import { BrowserError, type Args, type Dispatch, type Result, type State } from '../shared/types.js'

type TestScope = typeof globalThis & {
  dreamTest: { dispatch: Dispatch, ui: (message: Args) => Promise<State> }
  focusLog: string[]
}

const extension = resolve('dist/test-extension')
const scratch = resolve('.tmp/e2e')

// A deterministic 192 x 96 RGB image, large enough to survive tracking pixel filters.
function png() {
  const number = (value: number) => {
    const data = Buffer.alloc(4)
    data.writeUInt32BE(value)
    return data
  }
  const chunk = (kind: string, data: Buffer) => {
    const payload = Buffer.concat([Buffer.from(kind), data])
    return Buffer.concat([number(data.length), payload, number(crc32(payload))])
  }
  const header = Buffer.concat([number(192), number(96), Buffer.from([8, 2, 0, 0, 0])])
  const row = Buffer.concat([Buffer.of(0), Buffer.alloc(192 * 3, Buffer.of(20, 115, 190))])
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(Array(96).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function serveFixtures() {
  const pages = new Map<string, Buffer>()
  for (const name of ['work', 'article', 'second', 'login']) {
    pages.set('/' + name, await readFile(new URL('./fixtures/' + name + '.html', import.meta.url)))
  }
  const figure = png()
  const server = createServer((request, response) => {
    const path = request.url?.split('?')[0] ?? ''
    const page = pages.get(path)
    if (page) response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page)
    else if (path === '/figure.png' || path === '/lazy.png') {
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(figure)
    } else response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { origin: 'http://127.0.0.1:' + port, server }
}

function connect(worker: Scope) {
  const ui = (action: string, args: Args = {}) => worker.evaluate(
    message => (globalThis as TestScope).dreamTest.ui(message),
    { type: 'ui', action, ...args },
  )
  // Keep the typed error code across the isolated Chromium evaluation boundary.
  const dispatch: Dispatch = async (tool, args, signal) => {
    signal.throwIfAborted()
    const reply = await worker.evaluate(async request => {
      try {
        const result = await (globalThis as TestScope).dreamTest.dispatch(
          request.tool, request.args, new AbortController().signal,
        )
        return { ok: true as const, result }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && typeof error.code === 'string')) throw error
        return { ok: false as const, code: error.code, message: error.message }
      }
    }, { tool, args })
    if (!reply.ok) throw new BrowserError(reply.code, tool + ' → ' + reply.message)
    signal.throwIfAborted()
    return reply.result
  }
  const call = (tool: string, args: Args = {}) => dispatch(tool, args, new AbortController().signal)
  return { ui, call, dispatch }
}

async function observeFocus(worker: Scope, work: Scope) {
  await eventually(async () => (await work.evaluate(() => document.activeElement?.id === 'draft' && document.hasFocus())) || undefined, 'draft focus')
  await work.evaluate(() => { (window as Window & { workEvents?: string[] }).workEvents!.length = 0 })
  const baseline = await worker.evaluate(async () => {
    const scope = globalThis as TestScope
    scope.focusLog = []
    chrome.tabs.onActivated.addListener(info => scope.focusLog.push('activated:' + info.tabId))
    chrome.windows.onFocusChanged.addListener(id => scope.focusLog.push('focused:' + id))
    const focused = await chrome.windows.getLastFocused()
    const [active] = await chrome.tabs.query({ active: true, windowId: focused.id })
    return { windowId: focused.id, tabId: active.id, focused: focused.focused }
  })
  assert.equal(baseline.focused, true)
  assert.ok(baseline.windowId && baseline.tabId)
  return async (phase: string) => {
    const after = await worker.evaluate(async () => {
      const focused = await chrome.windows.getLastFocused()
      const [active] = await chrome.tabs.query({ active: true, windowId: focused.id })
      return {
        current: { windowId: focused.id, tabId: active.id, focused: focused.focused },
        events: (globalThis as TestScope).focusLog,
      }
    })
    assert.deepEqual(after.current, baseline, phase)
    assert.deepEqual(after.events, [], phase)
    const draft = await work.evaluate(() => ({
      events: (window as Window & { workEvents?: string[] }).workEvents,
      focused: document.hasFocus(), visible: document.visibilityState, id: document.activeElement?.id,
      value: document.querySelector<HTMLInputElement>('#draft')?.value,
    }))
    assert.deepEqual(draft, {
      events: [], focused: true, visible: 'visible', id: 'draft', value: '正在输入的草稿',
    }, phase)
    console.log('PASS', phase, { ...after.current, switches: after.events.length, draftEvents: draft.events.length })
  }
}

async function eventually<T>(probe: () => Promise<T | undefined>, what: string): Promise<T> {
  const end = Date.now() + 8_000
  do {
    const value = await probe()
    if (value !== undefined) return value
    await delay(75)
  } while (Date.now() < end)
  throw new Error('Timed out: ' + what)
}

function expectPng(result: Result) {
  assert.equal(result.mimeType, 'image/png')
  const bytes = Buffer.from(result.data, 'base64')
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.ok(bytes.readUInt32BE(16) >= 192 && bytes.readUInt32BE(20) >= 96)
}

async function checkScreenshot(worker: Scope, target: Scope, image: Result) {
  expectPng(image)
  const point = await target.evaluate(() => {
    const rect = document.querySelector('img')!.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, scale: devicePixelRatio }
  })
  // Decode outside the tested page. A blank screenshot or the unrelated work
  // tab would be a valid PNG but would not contain the fixture's blue figure.
  const pixel = await worker.evaluate(async ({ data, x, y, scale }) => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    try {
      const sample = new OffscreenCanvas(1, 1).getContext('2d')!
      sample.drawImage(bitmap, Math.floor(x * scale), Math.floor(y * scale), 1, 1, 0, 0, 1, 1)
      return Array.from(sample.getImageData(0, 0, 1, 1).data)
    } finally { bitmap.close() }
  }, { data: image.data as string, ...point })
  assert.ok([20, 115, 190, 255].every((value, i) => Math.abs(value - pixel[i]) <= 3),
    'Unexpected screenshot pixel at article figure: ' + pixel.join(', '))
  console.log('PASS screenshot PNG contains article figure, RGBA', pixel)
}

async function exercise(context: Awaited<ReturnType<typeof launchExtension>>, origin: string, research: string) {
  const { worker, pages } = context
  // Wait until Chrome has initialized the isolated worker before using the
  // tabs/windows APIs. The DevTools target can appear before its module runs.
  await eventually(async () => await worker.evaluate(()=>!!(globalThis as TestScope).dreamTest) || undefined, 'test worker')
  const { call, dispatch, ui } = connect(worker)
  const work = await eventually(async () => (await pages()).find(page => page.url === origin + '/work'), 'work page')
  const checkFocus = await observeFocus(worker, work)
  const url = origin + '/article'
  const initial = await ui('state')
  assert.equal(initial.strict, false)
  assert.equal(initial.allowAllSites, true)
  await ui('settings', {allowAllSites:false})
  assert.equal(initial.allowExport, false)
  assert.equal(initial.paused, false)
  assert.deepEqual((await call('browser_tabs')).tabs, [])
  await assert.rejects(call('browser_open', { url }), { code: 'ORIGIN_DENIED' })
  assert.equal((await pages()).length, 1)
  await ui('allowOrigin', { origin })
  const opened = await call('browser_open', { url })
  const { tab } = opened
  assert.equal(opened.owned, true)
  assert.equal(opened.mode, 'control')
  assert.equal(opened.url, url)
  const target = await eventually(async () => (await pages()).find(page => page.url === url), 'article page')
  assert.deepEqual(await target.evaluate(() => [document.hidden, document.hasFocus()]), [true, false])
  const grant = (await ui('state')).grants.find(item => item.id === tab)
  assert.ok(grant)
  assert.equal(typeof grant.groupId, 'number')
  const group = await worker.evaluate(id => chrome.tabGroups.get(id), grant.groupId!)
  assert.match(group.title ?? '', /DreamBrowser/)
  const listed = (await call('browser_tabs')).tabs
  assert.deepEqual(listed.map((item: Result) => item.tab), [tab])
  assert.doesNotMatch(JSON.stringify(listed), /未授权的工作标签|\/work/)
  await checkFocus('inactive grouped tab and scoped discovery')

  let cursor: string | undefined
  let firstCursor: string | undefined
  let markdown = ''
  let chunks = 0
  do {
    const part = await call('browser_read', { tab, limit: 7000, ...(cursor ? { cursor } : {}) })
    assert.ok(part.markdown.length > 0 && part.markdown.length <= 7000)
    markdown += part.markdown
    cursor = part.nextCursor
    firstCursor ??= cursor
    assert.ok(++chunks < 30, 'cursor did not terminate')
  } while (cursor)
  assert.ok(firstCursor && chunks > 5)
  assert.match(markdown, /MARKER_START[\s\S]*MARKER_END/)
  assert.deepEqual(markdown.match(/paragraph-\d{4}/g),
    Array.from({ length: 520 }, (_, i) => 'paragraph-' + String(i).padStart(4, '0')))
  assert.match(markdown, /```hlsl[\s\S]*return c \* 0\.25;/)
  assert.match(markdown, /x\^2 \+ y\^2/)
  assert.doesNotMatch(markdown, /fixture-redaction-probe|HIDDEN_FIXTURE_TEXT/)
  const found = await call('browser_find', { tab, text: 'MARKER_END' })
  assert.equal(found.matches.length, 1)
  assert.match((await call('browser_read', { tab, cursor: found.matches[0].cursor })).markdown, /MARKER_END/)
  const links = await call('browser_links', { tab })
  assert.ok(links.links.some((link: Result) => link.url === origin + '/second'))
  assert.doesNotMatch(JSON.stringify(links), /fixture-redaction-probe/)
  const { images, warnings } = await call('browser_images', { tab })
  const image = images.find((img: Result) => img.alt === '色块图')
  assert.ok(image && markdown.includes('dream-image:' + image.ref))
  const lazy = images.find((img: Result) => img.alt === '延迟配图')
  assert.ok(lazy && markdown.includes('dream-image:' + lazy.ref))
  assert.match(warnings.join(' '), /尚未加载/)
  assert.equal(await target.evaluate(() => scrollY), 0)
  assert.equal(await target.evaluate(() => document.querySelector('#lazy')!.getAttribute('src')), null)
  await checkFocus('article, code, math, links, images, search and ' + chunks + ' chunks')

  const { archive } = await import('../server/archive.js')
  const save = () => archive('browser_save_article', { tab, includeImages: true }, dispatch, new AbortController().signal)
  await assert.rejects(save(), { code: 'EXPORT_DENIED' })
  assert.deepEqual(await readdir(research), [])
  await ui('settings', { allowExport: true })
  expectPng(await call('browser_image', { tab, ref: image.ref }))
  expectPng(await call('browser_image', { tab, ref: lazy.ref }))
  const saved = await save()
  assert.ok(resolve(saved.directory).startsWith(research + sep))
  assert.equal(saved.imageCount, 2)
  assert.equal(saved.codeCount, 1)
  const article = await readFile(saved.articlePath, 'utf8')
  assert.match(article, /MARKER_START[\s\S]*MARKER_END/)
  assert.doesNotMatch(article + await readFile(saved.manifestPath, 'utf8'), /fixture-redaction-probe/)
  const files = await readdir(saved.directory, { recursive: true })
  assert.equal(files.filter(file => file.endsWith('.png')).length, 2)
  const codePath = files.find(file => file.endsWith('.txt'))
  assert.ok(codePath)
  assert.match(await readFile(join(saved.directory, codePath), 'utf8'), /return c \* 0\.25;/)
  const single = await archive('browser_save_image', { tab, ref: image.ref }, dispatch, new AbortController().signal)
  assert.ok(resolve(single.imagePath).startsWith(research + sep))
  expectPng({ mimeType: 'image/png', data: await readFile(single.imagePath, 'base64') })
  await ui('settings', { allowExport: false })
  await target.evaluate(() => { document.querySelector('article')!.append('文档变化') })
  await assert.rejects(call('browser_read', { tab, cursor: firstCursor }), { code: 'PAGE_CHANGED' })
  await checkFocus('export consent, local archive, stale cursor')

  const snapshot = async () => {
    const { elements } = await call('browser_snapshot', { tab })
    assert.ok(!elements.some((el: Result) => el.name === '外部链接'))
    const ref = (name: string) => {
      const element = elements.find((entry: Result) => entry.name === name)
      assert.ok(element, 'missing element ' + name)
      return element.ref
    }
    return { input: ref('色调'), select: ref('画质'), button: ref('预览效果') }
  }
  const stale = await snapshot()
  const current = await snapshot()
  await assert.rejects(call('browser_click', { tab, ref: stale.button }), { code: 'STALE_REF' })
  await call('browser_type', { tab, ref: current.input, text: '冷色' })
  await call('browser_select', { tab, ref: current.select, value: 'high' })
  await call('browser_click', { tab, ref: current.button })
  await call('browser_wait', { tab, text: '预览 冷色 high' })
  assert.equal(await target.evaluate(() => document.querySelector('output')!.textContent), '预览 冷色 high')
  await checkFocus('snapshot, stale reference, typing, selection, click and wait')

  let screenshotFailure: Error | undefined
  try {
    await checkScreenshot(worker, target, await call('browser_screenshot', { tab }))
  } catch (error) {
    screenshotFailure = error instanceof Error ? error : new Error('Screenshot failed')
    console.error('FAIL screenshot', error instanceof BrowserError ? error.code : screenshotFailure.message)
  }
  await checkFocus('foreground state after screenshot request')

  const height = await target.evaluate(() => document.documentElement.scrollHeight)
  for (let offset = 0; offset < height; offset += 5000) {
    await call('browser_scroll', { tab, deltaY: 5000 })
  }
  assert.ok(await target.evaluate(() => scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 1))
  // Hidden Chromium pages may suppress IntersectionObserver even after explicit scrolling.
  // The deferred resource above was saved without requiring an observer callback.
  await checkFocus('explicit scrolling to bottom and authorized deferred image retrieval')

  const waiting = assert.rejects(
    call('browser_wait', { tab, text: 'ABSENT_MARKER', timeoutMs: 30_000 }), { code: 'CANCELLED' },
  )
  const pending = await eventually(async () => (await ui('state')).tasks.find(
    task => task.tool === 'browser_wait' && task.tab === tab,
  ), 'running wait task')
  await call('browser_cancel', { taskId: pending.taskId })
  await waiting
  assert.ok(!(await ui('state')).tasks.some(task => task.taskId === pending.taskId))
  await assert.rejects(call('browser_wait', { tab, text: 'ABSENT_MARKER', timeoutMs: 150 }), { code: 'WAIT_TIMEOUT' })
  await checkFocus('task cancellation and timeout')

  await assert.rejects(call('browser_navigate', { tab, url: 'http://127.0.0.1:1/second' }), { code: 'ORIGIN_DENIED' })
  assert.equal(await target.evaluate(() => location.href), url)
  const second = await call('browser_navigate', { tab, url: origin + '/second' })
  assert.equal(second.url, origin + '/second')
  assert.match((await call('browser_read', { tab: second.tab })).markdown, /第二页/)
  const back = await call('browser_back', { tab: second.tab })
  assert.equal(back.url, url)
  assert.equal(await target.evaluate(() => location.href), url)
  await call('browser_close', { tab: back.tab })
  await eventually(async () => !(await pages()).some(page => page.id === target.id) || undefined, 'owned tab closure')
  await assert.rejects(call('browser_read', { tab: back.tab }), { code: 'TAB_DENIED' })
  await checkFocus('origin restriction, navigation, back and close')

  // Only now grant the work fixture, while it remains the current active tab.
  const userTabId = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id!)
  const authorize = async (mode: 'read' | 'control') => {
    const state = await ui('grant', { tabId: userTabId, mode })
    const user = state.grants.find(g => g.tabId === userTabId)
    assert.ok(user && !user.owned && user.mode === mode)
    return user.id
  }
  const read = await authorize('read')
  assert.ok((await call('browser_snapshot', { tab: read })).elements.length)
  await assert.rejects(call('browser_screenshot', { tab: read }), { code: 'CONTROL_REQUIRED' })
  await ui('revoke', { id: read })
  await assert.rejects(call('browser_read', { tab: read }), { code: 'TAB_DENIED' })
  const control = await authorize('control')
  expectPng(await call('browser_screenshot', { tab: control }))
  await assert.rejects(call('browser_close', { tab: control }), { code: 'NOT_OWNED' })
  await assert.rejects(call('browser_navigate', { tab: control, url }), { code: 'NOT_OWNED' })
  assert.equal(await work.evaluate(() => location.href), origin + '/work')
  await ui('settings', { strict: true })
  assert.equal((await call('browser_status')).strict, true)
  await assert.rejects(call('browser_scroll', { tab: control, deltaY: 75 }), { code: 'STRICT_MODE' })
  await assert.rejects(call('browser_screenshot', { tab: control }), { code: 'STRICT_MODE' })
  await assert.rejects(call('browser_open', { url }), { code: 'STRICT_MODE' })
  await ui('settings', { strict: false, paused: true })
  await assert.rejects(call('browser_read', { tab: control }), { code: 'PAUSED' })
  await ui('settings', { paused: false })
  await ui('revoke', { id: control })
  await checkFocus('read-only, revocation, ownership, strict and pause protections')

  const login = await call('browser_open', { url: origin + '/login' })
  await assert.rejects(call('browser_snapshot', { tab: login.tab }), { code: 'USER_ACTION_REQUIRED' })
  await assert.rejects(call('browser_read', { tab: login.tab }), { code: 'USER_ACTION_REQUIRED' })
  await call('browser_close', { tab: login.tab })
  await checkFocus('login handoff for both actions and reading')

  const batch = await Promise.all([url, origin + '/second', url].map(url => call('browser_open', {url})))
  const grouped = (await ui('state')).grants.filter(g => batch.some(item => item.tab === g.id))
  assert.equal(grouped.length, 3)
  assert.equal(new Set(grouped.map(g => g.groupId)).size, 1)
  const pagesRead = await Promise.all(batch.map(({tab}) => call('browser_read', {tab, limit:1000})))
  assert.match(pagesRead[0].markdown, /MARKER_START/)
  assert.match(pagesRead[1].markdown, /第二页/)
  assert.match(pagesRead[2].markdown, /MARKER_START/)
  for (const { tab } of batch) await call('browser_close', {tab})
  await checkFocus('three concurrent opens and reads, one group')

  // Positive control for the activation recorder. The harness simulates exactly
  // one user tab switch (A → C) during a task on B. Never activate B.
  const b = await call('browser_open', { url })
  const bPage = await eventually(async () => (await pages()).find(page => page.url === url), 'second article')
  const cId = await worker.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id!, origin + '/second')
  const cPage = await eventually(async () => (await pages()).find(page => page.url === origin + '/second'), 'next work tab')
  const switchWorkTab = async () => {
    await eventually(async () => (await ui('state')).tasks.find(
      task => task.tool === 'browser_wait' && task.tab === b.tab,
    ), 'wait running before user switch')
    await checkFocus('background wait started while working in A')
    await worker.evaluate(async id => { await chrome.tabs.update(id, { active: true }) }, cId)
    await eventually(async () => (await cPage.evaluate(() => !document.hidden && document.hasFocus())) || undefined, 'user-selected C')
    await bPage.evaluate(() => { document.querySelector('article')!.append('USER_SWITCH_DONE') })
  }
  await Promise.all([
    call('browser_wait', { tab: b.tab, text: 'USER_SWITCH_DONE', timeoutMs: 15_000 }),
    switchWorkTab(),
  ])
  const afterSwitch = await call('browser_find', { tab: b.tab, text: 'USER_SWITCH_DONE' })
  assert.equal(afterSwitch.matches.length, 1)
  assert.ok(await bPage.evaluate(() => document.hidden && !document.hasFocus()))
  await call('browser_close', { tab: b.tab })
  const result = await worker.evaluate(async () => ({
    active: (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id,
    switches: (globalThis as TestScope).focusLog,
  }))
  assert.deepEqual(result, { active: cId, switches: ['activated:' + cId] })
  assert.ok(await cPage.evaluate(() => !document.hidden && document.hasFocus()))
  assert.ok(await work.evaluate(() => document.hidden && !document.hasFocus()))
  console.log('PASS user A → C while B worked, only the simulated user switch recorded', result)

  // Simulate the viewer switching to the target after the snapshot. The
  // original refs, document grant and pointer must still work in the foreground.
  const watched = await call('browser_open', { url })
  const watchedTab = watched.tab
  const watchId = (await ui('state')).grants.find(g => g.id === watchedTab)!.tabId
  const view = await eventually(async () => (await pages()).find(page => page.url === url), 'watched page')
  const elements = (await call('browser_snapshot', {tab:watchedTab})).elements
  const ref = (name:string) => elements.find((e:Result) => e.name === name).ref
  await worker.evaluate(async id => { await chrome.tabs.update(id, {active:true}) },watchId)
  await eventually(async () => (await view.evaluate(() => !document.hidden && document.hasFocus())) || undefined,'visible target')
  const onTarget = (name:string, args:Args={}) => call('browser_'+name,{tab:watchedTab,...args})
  await onTarget('type',{ref:ref('色调'),text:'可见操作'})
  await onTarget('select',{ref:ref('画质'),value:'high'})
  await onTarget('click',{ref:ref('预览效果')})
  await onTarget('wait',{text:'预览 可见操作 high'})
  assert.ok(await view.evaluate(() => !!document.querySelector('[data-dreambrowser-pointer]')))
  await checkScreenshot(worker,view,await onTarget('screenshot'))
  assert.ok((await onTarget('scroll',{deltaY:280})).moved>0)
  assert.equal((await onTarget('navigate',{url:origin+'/second'})).tab,watchedTab)
  assert.match((await onTarget('read')).markdown,/第二页/)
  assert.equal((await onTarget('back')).url,url)
  await assert.rejects(onTarget('close'),{code:'TAB_ACTIVE'})
  assert.ok(await view.evaluate(()=>!document.hidden && document.hasFocus()))
  const watchedSwitches = await worker.evaluate(()=>(globalThis as TestScope).focusLog)
  assert.deepEqual(watchedSwitches,['activated:'+cId,'activated:'+watchId])
  await worker.evaluate(async id=>{await chrome.tabs.update(id,{active:true})},cId)
  await assert.rejects(onTarget('click',{ref:ref('预览效果')}),{code:'STALE_REF'})
  assert.equal((await onTarget('close')).closed,true)
  console.log('PASS user watches typing, selection, click, screenshot, scroll, navigation and back without an unexpected switch')
  if (screenshotFailure) throw screenshotFailure
}

async function main() {
  const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*'])
  assert.match(manifest.name, /DreamBrowser/)
  await mkdir(scratch, { recursive: true })
  const run = await mkdtemp(join(scratch, 'run-'))
  const research = join(run, 'research')
  process.env.DREAMBROWSER_RESEARCH_DIR = research
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = run
  try {
    await mkdir(research)
    const { origin, server } = await serveFixtures()
    try {
      const context = await launchExtension(extension, run, undefined, origin + '/work')
      try {
        await exercise(context, origin, research)
      } finally {
        await context.close()
      }
    } finally {
      server.closeAllConnections()
      server.close()
    }
  } finally {
    // Only this invocation's mkdtemp directory is disposable.
    assert.ok(run.startsWith(scratch + sep + 'run-'))
    await rm(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}

await main()
