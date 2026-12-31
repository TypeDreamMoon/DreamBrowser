import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { runInContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { action, detach } from '../extension/actions.js'
import type { Args, Grant } from '../shared/types.js'

const grant: Grant = {
  id: 'grant1', tabId: 21, windowId: 5, documentId: 'doc1', origin: 'https://fixture.invalid',
  url: 'https://fixture.invalid/article', title: 'Article', mode: 'control', owned: true, groupId: 4,
}

function fixture(t: TestContext, html = '<button>Preview</button>') {
  const dom = new JSDOM(html, { url: grant.url, runScripts: 'outside-only' })
  const { window } = dom
  const { document } = window
  // jsdom has no layout. Exercise the real serialized injection in a distinct
  // global scope, including the isolated-world reference registry across calls.
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    get(this: HTMLElement) { return this.textContent },
  })
  Object.assign(window.Element.prototype, { getClientRects: () => [{ width: 30, height: 20 }] })
  Object.assign(window, {
    __name: (fn: unknown) => fn, // tsx's function-name helper
    scrollBy: ({ top }: { top: number }) => { Object.assign(window, { scrollY: window.scrollY + top }) },
  })

  const tab = { ...grant, id: grant.tabId, active: false, status: 'complete', highlighted: false }
  const calls: string[] = []
  const listeners = new Set<(target: { tabId: number }) => void>()
  const debuggerAPI = {
    onDetach: {
      addListener: (listener: (target: { tabId: number }) => void) => listeners.add(listener),
      removeListener: (listener: (target: { tabId: number }) => void) => listeners.delete(listener),
    },
    async attach(target: { tabId: number }) {
      assert.deepEqual(target, { tabId: grant.tabId })
      calls.push('attach')
    },
    async detach(target: { tabId: number }) {
      assert.deepEqual(target, { tabId: grant.tabId })
      calls.push('detach')
    },
    async sendCommand(target: { tabId: number }, method: string, params: Args) {
      assert.deepEqual(target, { tabId: grant.tabId })
      if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') {
        calls.push(method)
        return { data: '' }
      }
      assert.deepEqual(params, { format: 'png', fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: window.scrollY, width: 1024, height: 768, scale: 1 } })
      calls.push(method)
      return { data: 'iVBORw0KGgoAAA==' }
    },
  }
  const scripting = {
    async executeScript(request: Args) {
      assert.equal(request.world, 'ISOLATED')
      assert.deepEqual(request.target, { tabId: grant.tabId, documentIds: [grant.documentId] })
      calls.push(request.args[1].op)
      const func = runInContext('(' + request.func.toString() + ')', dom.getInternalVMContext())
      const result = structuredClone(func(...request.args))
      return [{ frameId: 0, documentId: grant.documentId, result }]
    },
  }
  const original = globalThis.chrome
  Object.assign(globalThis, { chrome: { tabs: { get: async () => tab }, debugger: debuggerAPI, scripting } })
  t.after(async () => {
    await detach(grant.tabId)
    Object.assign(globalThis, { chrome: original })
    window.close()
    assert.equal(listeners.size, 0)
  })
  const call = (name: string, args: Args = {}, target = grant, signal = new AbortController().signal) =>
    action('browser_' + name, target, { tab: target.id, ...args }, signal)
  return { call, calls, tab, document, debuggerAPI, scripting, listeners }
}

test('read-only snapshot and wait never attach, expose input contents, or offer unsafe targets', async t => {
  const { call, calls, tab } = fixture(t, `
    <input placeholder="Filter" value="private-text"><input type="file"><input type="hidden">
    <button disabled>Disabled</button><button hidden>Hidden</button><button>Delete</button>
    <a href="/other">Next</a><a href="https://foreign.invalid/">Foreign</a>
    <a href="/page" target="_blank">Popup</a><a href="/file" download>File</a>
    <form><button>Go</button></form><button>Preview</button>`)
  const read: Grant = { ...grant, mode: 'read', owned: false }
  tab.active = true
  const snapshot = await call('snapshot', {}, read)
  assert.deepEqual(snapshot.elements.map((e: Args) => e.name), ['Filter', 'Preview'])
  assert.ok(!JSON.stringify(snapshot).includes('private-text'))
  assert.deepEqual(await call('wait', { text: 'Preview' }, read), { matched: true })
  await assert.rejects(call('screenshot', {}, read), { code: 'CONTROL_REQUIRED' })
  await assert.rejects(call('click', { ref: snapshot.elements[1].ref }, read), { code: 'CONTROL_REQUIRED' })
  assert.deepEqual(calls, ['snapshot', 'wait'])
})

test('typing, selection and clicking use DOM events without focusing controls', async t => {
  const { call, document, calls } = fixture(t, `
    <input aria-label="Filter"><select aria-label="Level">
    <option value="">Default</option><option value="high">High</option><option disabled>Other</option>
    </select><button type="button">Preview</button>`)
  const [input, select, button] = (await call('snapshot')).elements
  assert.deepEqual(select.options, [{ value: '', label: 'Default' }, { value: 'high', label: 'High' }])
  const events: string[] = []
  for (const type of ['focusin', 'click', 'input', 'change']) document.addEventListener(type, () => events.push(type))
  await call('type', { ref: input.ref, text: '测试' })
  await call('select', { ref: select.ref, value: 'high' })
  await call('click', { ref: button.ref })
  assert.equal(document.querySelector('input')?.value, '测试')
  assert.equal(document.querySelector('select')?.value, 'high')
  assert.deepEqual(events, ['input', 'change', 'input', 'change', 'click'])
  await assert.rejects(call('select', { ref: select.ref, value: 'Other' }), { code: 'INVALID_OPTION' })
  await assert.rejects(call('click', { ref: input.ref }), { code: 'INVALID_ACTION' })
  await call('type', { ref: input.ref, text: '' })
  await call('select', { ref: select.ref, value: '' })
  assert.equal(document.querySelector('input')?.value, '')
  assert.equal(document.querySelector('select')?.value, '')
  assert.deepEqual(await call('scroll', { deltaY: 300 }), { moved: 300, scrollY: 300 })
  assert.ok(!calls.includes('attach') && !calls.includes('detach'))
})

test('references expire on re-snapshot, DOM replacement, changed destination or new grant', async t => {
  const { call, document } = fixture(t, '<button>Preview</button><a href="/next">More</a>')
  const old = (await call('snapshot')).elements[0]
  const [button, link] = (await call('snapshot')).elements
  const stale = (ref: string, target = grant) => assert.rejects(call('click', { ref }, target), { code: 'STALE_REF' })
  await stale(old.ref)
  await stale(button.ref, { ...grant, id: 'new' })
  document.querySelector('a')!.href = 'https://other.invalid/'
  await stale(link.ref)
  const original = document.querySelector('button')!
  original.replaceWith(original.cloneNode(true))
  await stale(button.ref)
})

test('native link targets, inherited handlers and URLs in labels cannot bypass filtering', async t => {
  const { call, document } = fixture(t, `
    <base target="_blank"><a href="/next">Popup</a>
    <a href="/same" target="_self">Same</a><a href="javascript:void(0)" target="_self">Script</a>
    <a href="/next?code=opaque" target="_self">Callback</a>
    <button role="https://fixture.invalid/?query=private">Safe</button>
    <label role="button">Upload file<input type="file"></label>
    <div onclick="window.open('/other')"><button>Switch</button></div>
    <button>https://fixture.invalid/?query=private</button>
    <select><option value="page">/article?access=private</option></select>`)
  const snapshot = await call('snapshot')
  assert.deepEqual(snapshot.elements.map((e: Args) => e.name), ['Same', 'Safe'])
  assert.ok(!JSON.stringify(snapshot).includes('private'))
  document.querySelector('button')!.setAttribute('data-action', 'other')
  await assert.rejects(call('click', { ref: snapshot.elements[1].ref }), { code: 'STALE_REF' })
})

test('login, verification and sensitive forms fail closed, including after a snapshot', async t => {
  const { call, document, calls } = fixture(t)
  const [button] = (await call('snapshot')).elements
  document.body.insertAdjacentHTML('beforeend', '<input type="password" value="private-text">')
  await assert.rejects(call('click', { ref: button.ref }), { code: 'USER_ACTION_REQUIRED' })
  await assert.rejects(call('screenshot'), { code: 'USER_ACTION_REQUIRED' })
  document.body.innerHTML = '<input autocomplete="one-time-code">'
  await assert.rejects(call('snapshot'), { code: 'USER_ACTION_REQUIRED' })
  document.body.innerHTML = '<iframe title="reCAPTCHA"></iframe>'
  await assert.rejects(call('wait', { text: 'Continue' }), { code: 'USER_ACTION_REQUIRED' })
  assert.ok(!calls.includes('Page.captureScreenshot'))
})

test('a viewer may watch an authorized target without interrupting controls or screenshots', async t => {
  const { call, calls, tab, document } = fixture(t, '<input aria-label="Search"><button>Preview</button>')
  Object.defineProperty(document, 'hidden', { value: false })
  Object.assign(tab, {active:true, highlighted:true, splitViewId:1, pinned:true})
  const [input, button] = (await call('snapshot')).elements
  await call('type', {ref:input.ref,text:'visible'})
  assert.equal(document.querySelector('input')?.value,'visible')
  assert.equal((await call('click',{ref:button.ref})).clicked,true)
  assert.equal((await call('scroll',{deltaY:40})).moved,40)
  assert.ok(!calls.includes('attach'))
  assert.equal((await call('screenshot')).mimeType,'image/png')
  assert.equal(calls.filter(c => c === 'attach').length,1)
  await assert.rejects(call('scroll',{deltaY:40},{...grant,mode:'read'}),{code:'CONTROL_REQUIRED'})
})

test('reject a changed tab before attach and recheck identity after attach', async t => {
  const { call, calls, tab, debuggerAPI } = fixture(t)
  tab.url += '#new'
  await assert.rejects(call('screenshot'), { code: 'TAB_CHANGED' })
  assert.equal(calls.length, 0)
  tab.url = grant.url
  const attach = debuggerAPI.attach
  debuggerAPI.attach = async target => { await attach(target); tab.windowId++ }
  await assert.rejects(call('screenshot'), { code: 'TAB_CHANGED' })
  assert.deepEqual(calls, ['screenshot','attach', 'detach'])
  assert.ok(!calls.includes('Page.captureScreenshot'))
})

test('screenshots are target-only and discarded if the tab changes during capture', async t => {
  const { call, calls, debuggerAPI, tab } = fixture(t)
  assert.deepEqual(await call('screenshot'), { mimeType: 'image/png', data: 'iVBORw0KGgoAAA==' })
  assert.deepEqual(calls, ['screenshot','attach', 'screenshot', 'Page.startScreencast', 'Page.captureScreenshot',
    'Page.stopScreencast', 'screenshot'])
  const capture = debuggerAPI.sendCommand
  debuggerAPI.sendCommand = async (...args) => { tab.active = true; return capture(...args) }
  assert.equal((await call('screenshot')).mimeType,'image/png')
  debuggerAPI.sendCommand = async (...args) => { tab.url += '#navigated'; return capture(...args) }
  await assert.rejects(call('screenshot'), { code: 'TAB_CHANGED' })
  assert.equal(calls.at(-1), 'detach')
})

test('repeated captures share one connection and leave no screencast running', async t => {
  const {call,calls}=fixture(t)
  for(let i=0;i<4;i++){
    await call('screenshot')
    await call('scroll',{deltaY:20})
    await call('snapshot')
  }
  assert.equal(calls.filter(c=>c==='attach').length,1)
  assert.equal(calls.filter(c=>c==='detach').length,0)
  assert.equal(calls.filter(c=>c==='Page.stopScreencast').length,4)
  await detach(grant.tabId)
  assert.equal(calls.filter(c=>c==='detach').length,1)
})

test('failed stream shutdown releases the capture connection', async t => {
  const {call,calls,debuggerAPI}=fixture(t)
  const command=debuggerAPI.sendCommand
  debuggerAPI.sendCommand=async (...args)=>{
    if(args[1]==='Page.stopScreencast')throw new Error('stream error')
    return command(...args)
  }
  await assert.rejects(call('screenshot'),{code:'BACKGROUND_UNAVAILABLE'})
  assert.equal(calls.at(-1),'detach')
})

test('aria-hidden does not conceal sensitive pixels or an embedded document from screenshot guards', async t => {
  const { call, calls, document } = fixture(t, '<input aria-hidden="true" type="password">')
  await assert.rejects(call('screenshot'), { code: 'USER_ACTION_REQUIRED' })
  document.body.innerHTML = '<iframe aria-hidden="true"></iframe>'
  Object.assign(document.querySelector('iframe')!, {
    getBoundingClientRect: () => ({ top: 1, bottom: 40, left: 5, right: 90 }),
  })
  await assert.rejects(call('screenshot'), { code: 'EMBEDDED_CONTENT' })
  assert.ok(!calls.includes('Page.captureScreenshot'))
})

test('detach while attaching never performs the requested action or detaches another debugger', async t => {
  const { call, calls, debuggerAPI } = fixture(t)
  const attach = debuggerAPI.attach
  debuggerAPI.attach = async target => { await attach(target); void detach(target.tabId) }
  await assert.rejects(call('screenshot'), { code: 'DEBUGGER_DETACHED' })
  assert.deepEqual(calls, ['screenshot','attach', 'detach'])
  debuggerAPI.attach = async () => { throw new Error('Private URL') }
  await assert.rejects(call('screenshot'), (e: any) => e.code === 'DEBUGGER_UNAVAILABLE' && !e.message.includes('Private'))
  assert.deepEqual(calls, ['screenshot','attach', 'detach','screenshot'])
})

test('wait cancels or times out even if an injection never returns', async t => {
  const { call, scripting } = fixture(t)
  scripting.executeScript = () => new Promise(() => {})
  const controller = new AbortController()
  const wait = call('wait', { text: 'Pending' }, grant, controller.signal)
  controller.abort()
  await assert.rejects(wait, { name: 'AbortError' })
  await assert.rejects(call('wait', { text: 'Pending', timeoutMs: 10 }), { code: 'WAIT_TIMEOUT' })
})

test('reject unsupported tools and malformed arguments before browser access', async t => {
  const { call, calls } = fixture(t)
  for (const [tool, args] of [
    ['eval', {}], ['screenshot', { tab: 'other' }], ['snapshot', { code: 'ignored' }],
    ['click', { ref: '#selector' }], ['type', { ref: 'id', text: 'x'.repeat(4097) }],
    ['select', { ref: 'id', value: false }], ['wait', { text: '   ' }],
    ['wait', { text: 'yes', timeoutMs: 30_001 }], ['scroll', { deltaY: 0 }],
    ['scroll', { deltaY: -5001 }], ['scroll', { deltaY: 0.1 }],
  ] as const) await assert.rejects(call(tool, args), { code: 'INVALID_ARGS' })
  assert.deepEqual(calls, [])
})
