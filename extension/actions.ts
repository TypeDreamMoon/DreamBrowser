import { BrowserError, type Args, type Grant, type Result } from '../shared/types.js'
import type { Point } from './pointer.js'

type Task =
  | { op: 'snapshot' | 'screenshot' }
  | { op: 'wait'; text: string; timeoutMs: number }
  | { op: 'click'; ref: string }
  | { op: 'type'; ref: string; text: string }
  | { op: 'select'; ref: string; value: string }
  | { op: 'scroll'; deltaY: number }

function validate(tool: string, grant: Grant, args: Args): Task {
  const invalid = () => new BrowserError('INVALID_ARGS', '请检查操作参数和页面引用。')
  if (!args || args.tab !== grant.id) throw invalid()
  const only = (...keys: string[]) => {
    if (Object.keys(args).some(k => k !== 'tab' && !keys.includes(k))) throw invalid()
  }
  const reference = () => {
    if (typeof args.ref !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(args.ref)) throw invalid()
    return args.ref
  }
  switch (tool) {
    case 'browser_snapshot':
      only()
      return { op: 'snapshot' }
    case 'browser_screenshot':
      only()
      return { op: 'screenshot' }
    case 'browser_click':
      only('ref')
      return { op: 'click', ref: reference() }
    case 'browser_type':
      only('ref', 'text')
      if (typeof args.text !== 'string' || args.text.length > 4096) throw invalid()
      return { op: 'type', ref: reference(), text: args.text }
    case 'browser_select':
      only('ref', 'value')
      if (typeof args.value !== 'string' || args.value.length > 1024) throw invalid()
      return { op: 'select', ref: reference(), value: args.value }
    case 'browser_scroll':
      only('deltaY')
      if (!Number.isInteger(args.deltaY) || !args.deltaY || Math.abs(args.deltaY) > 5000) throw invalid()
      return { op: 'scroll', deltaY: args.deltaY }
    case 'browser_wait': {
      only('text', 'timeoutMs')
      const timeoutMs = args.timeoutMs === undefined ? 5000 : args.timeoutMs
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 512 ||
          !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw invalid()
      return { op: 'wait', text: args.text, timeoutMs }
    }
    default:
      throw invalid()
  }
}

type Scope = Pick<Grant, 'id' | 'url' | 'origin' | 'owned'>

// Serialized into the top document's extension-isolated world. Do not close over worker state.
// All target validation and the DOM mutation run synchronously in one browser task.
function inDocument(scope: Scope, task: Task): Result {
  const failure = (code: string, message: string) => ({ code, message })
  if (location.href !== scope.url || location.origin !== scope.origin || window !== window.top) {
    return failure('STALE_DOCUMENT', '页面已变化，请重新授权。')
  }
  if (task.op !== 'snapshot' && task.op !== 'wait' && !document.hidden) {
    return failure('ACTIVE_TAB', '目标页面正在显示，已停止后台操作。')
  }

  // aria-hidden affects accessibility only. It cannot be trusted to mask a
  // password prompt or an embedded page in a pixel capture.
  const visible = (el: Element) => {
    if (!el.getClientRects().length) return false
    const style = getComputedStyle(el)
    return style.visibility === 'visible' && style.opacity !== '0'
  }
  const challenge = /(?:captcha|人机验证|安全验证|滑动验证|验证码|verify (?:that )?you are human|one.time.code|\botp\b|二次验证)/i
  const credentials = /(?:password|passcode|passwd|passkey|\bpwd\b|密码|口令|密钥|令牌|用户名|账号|账户|user.?name|credit.?card|card.?number|cvv|银行卡|身份证|token|api.?key|secret)/i
  const meta = (el: Element) => ['id', 'name', 'title', 'placeholder', 'aria-label', 'autocomplete']
    .map(key => el.getAttribute(key) || '').join(' ')
  const login = /(?:登录|登陆|log[ -]?in\b|sign[ -]?in\b)/i
  if (/\/(login|signin|sign-in|oauth2?|captcha|challenge|checkout)(?:[/.]|$)/i.test(location.pathname) ||
      challenge.test(document.title) || login.test(document.title) ||
      Array.from(document.querySelectorAll('dialog,[role="dialog"],form,h1')).some(el =>
        el instanceof HTMLElement && visible(el) && (challenge.test(el.innerText) || login.test(el.innerText))) ||
      Array.from(document.querySelectorAll('input,textarea,iframe,[id*="captcha" i],[class*="captcha" i]')).some(el =>
        visible(el) && (el.matches('input[type="password"],input[autocomplete^="cc-"]') ||
          challenge.test(meta(el) + ' ' + (el.getAttribute('class') || '') + ' ' + (el.getAttribute('src') || '')) ||
          credentials.test(meta(el))))) {
    return failure('USER_ACTION_REQUIRED', '检测到登录、验证或敏感表单，请由用户接手。')
  }

  if (task.op === 'wait') return { matched: document.body?.innerText.includes(task.text) ?? false }
  if (task.op === 'screenshot') {
    if (Array.from(document.querySelectorAll('iframe,object,embed')).some(el => {
      const r = el.getBoundingClientRect()
      return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && visible(el)
    })) return failure('EMBEDDED_CONTENT', '可见区域含无法核验的嵌入页面，已停止截图。')
    if (innerWidth * innerHeight * devicePixelRatio ** 2 > 20_000_000) {
      return failure('SCREENSHOT_TOO_LARGE', '页面尺寸超出截图限制。')
    }
    // Supply an explicit viewport clip. On inactive tabs Chromium may never
    // submit a compositor frame to an unconstrained surface capture.
    return { clip: { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight, scale: 1 } }
  }
  if (task.op === 'scroll') {
    const before = window.scrollY
    window.scrollBy({ top: task.deltaY, behavior: 'instant' })
    return { scrollY: window.scrollY, moved: window.scrollY - before,
      point: { x:innerWidth * .83, y:innerHeight * (task.deltaY > 0 ? .68 : .32) } }
  }

  type Entry = { node: WeakRef<HTMLElement>; signature: string }
  type Snapshot = { id: string; entries: Map<string, Entry> }
  const key = Symbol.for('dreambrowser.snapshot.v1')
  const isolated = globalThis as typeof globalThis & { [key]: Snapshot | undefined }
  const clean = (value?: string | null) => (value || '').replace(/\s+/g, ' ').trim().slice(0, 160)
  const risky = /(?:登录|登陆|注销|注册|退出|授权|支付|付款|订购|购买|结算|下单|删除|转账|发送|提交|发布|上传|下载|log\s*(in|out)|sign\s*(in|up|out)|authoriz|checkout|purchase|delete|download|upload|publish|submit|\b(pay|buy|send|post)\b)/i
  const unsafe = (s: string) => challenge.test(s) || credentials.test(s) || risky.test(s)
  const describe = (el: HTMLElement) => {
    if (!el.isConnected || el.ownerDocument !== document || !visible(el) ||
        el.closest(':disabled,[aria-disabled="true"],[contenteditable],[hidden],[inert],[aria-hidden="true"],[formaction]') ||
        el.closest('[onclick],[onchange],[oninput]') ||
        getComputedStyle(el).pointerEvents === 'none') return
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
    const labelledBy = el.getAttribute('aria-labelledby')?.split(/\s+/).slice(0, 5)
      .map(id => document.getElementById(id)?.innerText).join(' ')
    const name = clean(el.getAttribute('aria-label') || labelledBy || (field ?
      el.labels?.[0]?.innerText || el.getAttribute('placeholder') :
      el.innerText || el.querySelector('img')?.alt) || el.title || el.getAttribute('name'))
    if (unsafe(name) || unsafe(meta(el)) || /:\/\/|[?&][^\s&]*=/.test(name)) return
    const anchor = el.closest('a')
    let role = 'button'
    let op = 'click'
    let href = ''
    let options: { value: string; label: string }[] | undefined
    if (anchor) {
      if (anchor !== el || !(el instanceof HTMLAnchorElement) || !el.hasAttribute('href') ||
          el.hasAttribute('download') || el.hasAttribute('ping')) return
      const target = el.target || document.querySelector('base[target]')?.getAttribute('target')
      if (target && target.toLowerCase() !== '_self') return
      let url: URL
      try { url = new URL(el.href) } catch { return }
      if (!scope.owned || url.origin !== scope.origin || !/^https?:$/.test(url.protocol) ||
          url.username || url.password || unsafe(url.href) || /[?&](code|key|auth|session|sig|access_token)=/i.test(url.search)) return
      href = url.href
      role = 'link'
    } else if (el instanceof HTMLButtonElement) {
      if ((el.form && el.type !== 'button') || el.hasAttribute('commandfor')) return
    } else if (field) {
      if (el.getAttribute('aria-readonly') === 'true') return
      if (el instanceof HTMLSelectElement) {
        if (el.multiple || el.options.length > 100) return
        options = []
        for (const option of el.options) {
          if (option.disabled || option.closest('optgroup:disabled') || option.hidden) continue
          if (option.value.length > 1024 || unsafe(option.value) || unsafe(option.label) ||
              /:\/\/|[?&][^\s&]*=/.test(option.value + ' ' + option.label)) return
          options.push({ value: option.value, label: clean(option.label) })
        }
        role = 'combobox'
        op = 'select'
      } else if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)) {
        role = el.type
      } else {
        if (el.readOnly || (el instanceof HTMLInputElement && !['text', 'search'].includes(el.type)) ||
            !['', 'off', 'on'].includes(el.autocomplete)) return
        role = el.type === 'search' ? 'searchbox' : 'textbox'
        op = 'type'
      }
    } else if (!el.matches('summary')) {
      if (!el.matches('div,span,li') || el.closest('label,button,select,textarea')) return
      const declared = el.getAttribute('role')
      if (!declared || !['button', 'tab', 'menuitem'].includes(declared)) return
      role = declared
    }
    const signature = JSON.stringify([role, op, name, meta(el), el.getAttribute('type'), href, options,
      el.getAttribute('data-id'), el.getAttribute('data-action'), el.getAttribute('aria-controls')])
    return { signature, item: { role, name, actions: [op], ...(options && { options }) } }
  }

  if (task.op === 'snapshot') {
    const entries = new Map<string, Entry>()
    isolated[key] = { id: scope.id, entries }
    const elements = []
    const prefix = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('')
    let budget = 512_000
    let scanned = 0
    let truncated = false
    for (const el of document.querySelectorAll('a[href],button,input,textarea,select,summary,[role="button"],[role="tab"],[role="menuitem"]')) {
      if (++scanned > 4000 || entries.size >= 300) { truncated = true; break }
      if (!(el instanceof HTMLElement)) continue
      const info = describe(el)
      if (!info) continue
      budget -= info.signature.length
      if (budget < 0) { truncated = true; break }
      const ref = prefix + '_' + entries.size
      entries.set(ref, { node: new WeakRef(el), signature: info.signature })
      elements.push({ ref, ...info.item })
    }
    return { elements, truncated }
  }

  const snapshot = isolated[key]
  const entry = snapshot?.id === scope.id && 'ref' in task ? snapshot.entries.get(task.ref) : undefined
  const el = entry?.node.deref()
  const current = el && describe(el)
  if (!el || !current || current.signature !== entry?.signature) {
    return failure('STALE_REF', '元素引用已失效，请重新获取快照。')
  }
  if (!current.item.actions.includes(task.op)) return failure('INVALID_ACTION', '此元素不支持该操作。')
  // Measure before the page's handler can change layout or replace the element.
  const rect = el.getBoundingClientRect()
  const point = { x:rect.left + rect.width / 2, y:rect.top + rect.height / 2 }
  if (task.op === 'click') {
    el.click()
    return { clicked: true, point }
  }
  if (task.op === 'type' && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
    if ((el.maxLength >= 0 && task.text.length > el.maxLength) ||
        (el instanceof HTMLInputElement && /[\r\n]/.test(task.text))) {
      return failure('INVALID_ARGS', '文本超出输入框限制。')
    }
    el.value = task.text
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { typed: true, point }
  }
  if (task.op === 'select' && el instanceof HTMLSelectElement) {
    if (!current.item.options?.some(o => o.value === task.value) ||
        Array.from(el.options).filter(o => o.value === task.value).length !== 1) {
      return failure('INVALID_OPTION', '选项不可用或值不唯一。')
    }
    el.value = task.value
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { selected: true, point }
  }
  return failure('INVALID_ACTION', '此元素不支持该操作。')
}

type Session = {
  grantId: string
  connected: Promise<void>
  closed: boolean
  detached: boolean
  closing?: Promise<void>
  onDetach: (source: chrome.debugger.Debuggee) => void
}
const sessions = new Map<number, Session>()

// Revocation may arrive while attach() is still pending. Mark closed first, and
// detach only our own successful attachment. Never disconnect another debugger.
export async function detach(tabId: number): Promise<void> {
  const session = sessions.get(tabId)
  if (!session) return
  session.closed = true
  session.closing ??= session.connected
    .then(() => session.detached ? undefined : chrome.debugger.detach({ tabId }))
    .catch(() => { /* Attach failed or the target already disconnected. */ })
    .finally(() => {
      chrome.debugger.onDetach.removeListener(session.onDetach)
      if (sessions.get(tabId) === session) sessions.delete(tabId)
    })
  await session.closing
}

export async function detachAll() {
  await Promise.all([...sessions.keys()].map(detach))
}

export function screenshotSessions() {
  return [...sessions.values()].filter(session => !session.closed).length
}

function acquire(grant: Grant): Session {
  const { tabId } = grant
  const held = sessions.get(tabId)
  if (held) {
    if (held.closed || held.grantId !== grant.id) throw new BrowserError('TAB_BUSY','上一个截图连接尚未释放。')
    return held
  }
  if (!chrome.debugger?.attach) throw new BrowserError('DEBUGGER_UNAVAILABLE', '无法使用后台调试通道。')
  const session: Session = {
    grantId: grant.id,
    connected: chrome.debugger.attach({tabId}, '1.3'),
    closed:false,
    detached:false,
    onDetach: source => {
      if (source.tabId !== tabId) return
      session.detached = true
      session.closed = true
      chrome.debugger.onDetach.removeListener(session.onDetach)
      if (sessions.get(tabId) === session) sessions.delete(tabId)
    },
  }
  sessions.set(tabId,session)
  chrome.debugger.onDetach.addListener(session.onDetach)
  return session
}

function checkSession(signal: AbortSignal, session?: Session) {
  signal.throwIfAborted()
  if (session?.closed) throw new BrowserError('DEBUGGER_DETACHED', '后台连接已断开，请重新确认授权。')
}

async function background(grant: Grant) {
  const tab = await chrome.tabs.get(grant.tabId)
  if (tab.active !== false || tab.highlighted || tab.pinned || (tab.splitViewId ?? -1) >= 0) {
    throw new BrowserError('ACTIVE_TAB', '目标标签正在使用、选中、并排显示或固定，已停止操作。')
  }
  if (tab.id !== grant.tabId || tab.windowId !== grant.windowId || tab.incognito || tab.frozen ||
      tab.discarded || tab.url !== grant.url || tab.status !== 'complete' || tab.pendingUrl ||
      (grant.owned && tab.groupId !== grant.groupId)) {
    throw new BrowserError('TAB_CHANGED', '标签或文档已变化，请重新授权。')
  }
}

async function execute(grant: Grant, task: Task, signal: AbortSignal, session?: Session): Promise<Result> {
  if (session) await background(grant)
  checkSession(signal, session)
  const { tabId, documentId, id, url, origin, owned } = grant
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'ISOLATED',
    injectImmediately: true,
    func: inDocument,
    args: [{ id, url, origin, owned }, task],
  })
  checkSession(signal, session)
  if (!frame?.result || frame.documentId !== documentId || frame.frameId !== 0) {
    throw new BrowserError('TAB_CHANGED', '无法确认目标文档，请重新授权。')
  }
  if (frame.result.code) throw new BrowserError(frame.result.code, frame.result.message)
  return frame.result
}

// A frozen renderer may never reply. Race the whole wait, including in-flight
// read-only injections. Late results are ignored and never schedule another poll.
function waitForText(grant: Grant, task: Extract<Task, { op: 'wait' }>, signal: AbortSignal): Promise<Result> {
  return new Promise((resolve, reject) => {
    let poll: ReturnType<typeof setTimeout> | undefined
    let finished = false
    const finish = () => {
      finished = true
      clearTimeout(deadline)
      clearTimeout(poll)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => {
      finish()
      reject(signal.reason)
    }
    const deadline = setTimeout(() => {
      finish()
      reject(new BrowserError('WAIT_TIMEOUT', '等待超时，未找到指定文字。'))
    }, task.timeoutMs)
    const tick = async () => {
      try {
        const result = await execute(grant, task, signal)
        if (finished) return
        if (!result.matched) poll = setTimeout(tick, 250)
        else { finish(); resolve(result) }
      } catch (error) {
        finish()
        reject(error)
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    void tick()
  })
}

async function control(grant: Grant, task: Task, signal: AbortSignal): Promise<Result> {
  if (grant.mode !== 'control') throw new BrowserError('CONTROL_REQUIRED', '需要页面控制授权。')
  const { tabId } = grant
  await background(grant)
  signal.throwIfAborted()
  // DOM interaction needs only the already authorized isolated world. Check
  // screenshot eligibility before attaching so a refused request shows no banner.
  if (task.op !== 'screenshot') return execute(grant,task,signal)
  try { await execute(grant,task,signal) }
  catch (error) { await detach(tabId); throw error }
  signal.throwIfAborted()
  const session = acquire(grant)
  const abort = () => { if (sessions.get(tabId) === session) void detach(tabId) }
  signal.addEventListener('abort', abort, { once: true })
  let completed = false
  try {
    try { await session.connected } catch {
      throw new BrowserError('DEBUGGER_UNAVAILABLE', '无法连接后台调试通道，请检查权限或其他调试器占用情况。')
    }
    checkSession(signal, session)
    const result = await execute(grant, task, signal, session)

    // Page.captureScreenshot targets this tab. Never use captureVisibleTab, which
    // would read the user's current work. Discard bytes if the page changed.
    const capture = await captureViewport(tabId, result.clip, signal)
    checkSession(signal, session)
    await execute(grant, task, signal, session)
    const data = capture?.data
    if (typeof data !== 'string' || !data.startsWith('iVBORw0KGgo')) {
      throw new BrowserError('SCREENSHOT_FAILED', '后台未返回有效的 PNG 截图。')
    }
    if (data.length >= 9_000_000) throw new BrowserError('SCREENSHOT_TOO_LARGE', '截图超过传输上限。')
    completed = true
    return { mimeType: 'image/png', data }
  } finally {
    signal.removeEventListener('abort', abort)
    // Only keep an approved, successful capture connection. The screencast
    // itself stops after each request, no frames are read while idle.
    if (!completed && sessions.get(tabId) === session) await detach(tabId)
  }
}

async function captureViewport(tabId: number, clip: Args, signal: AbortSignal) {
  let timeout: ReturnType<typeof setTimeout> | undefined
  let abort: () => void
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    timeout = setTimeout(() => reject(new BrowserError('SCREENSHOT_TIMEOUT',
      '后台页面未渲染，截图已超时。未激活标签。')), 6000)
  })
  // Ask the target's compositor for frames without bringing it to the front.
  // No frame listener is installed. Only the bounded viewport PNG is consumed.
  let started = false
  try {
    await Promise.race([chrome.debugger.sendCommand({tabId}, 'Page.startScreencast', {
      format: 'png', maxWidth: 1, maxHeight: 1, everyNthFrame: 1000,
    }), deadline])
    started = true
    signal.throwIfAborted()
    return await Promise.race([chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: true, clip,
    }), deadline])
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort!)
    if (started && !signal.aborted) {
      // If stopping fails, release the debugger rather than leave capture running.
      await chrome.debugger.sendCommand({tabId}, 'Page.stopScreencast')
    }
  }
}

export async function action(tool: string, grant: Grant, args: Args, signal: AbortSignal,
                             onPoint?: (point: Point) => void): Promise<Result> {
  signal.throwIfAborted()
  const task = validate(tool, grant, args)
  try {
    if (task.op === 'wait') return await waitForText(grant, task, signal)
    if (task.op === 'snapshot') return await execute(grant, task, signal)
    const { point, ...result } = await control(grant, task, signal)
    if (point) onPoint?.(point)
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof BrowserError) throw error
    // Raw Chrome exceptions can include private URLs or echoed arguments.
    throw new BrowserError('BACKGROUND_UNAVAILABLE', '后台操作无法完成，请检查页面和权限，未使用桌面输入。')
  }
}
