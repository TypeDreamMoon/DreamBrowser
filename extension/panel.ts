import type { Grant, State } from '../shared/types.js'
import { mediaPanel } from './panel-media.js'

type Tab = Pick<chrome.tabs.Tab, 'id' | 'url' | 'title' | 'status' | 'pendingUrl' | 'incognito'>
type Reply = { ok: true, result: State } | { ok: false, error: { code: string, message: string } }
export interface PanelApi {
  active(): Promise<Tab | undefined>
  request(pattern: string): Promise<boolean>
  choose?(action:'pickCache'|'pickModel'|'pickExport'|'pickInbox'): Promise<string|null>
  send(message: {type: 'ui', action: string, [key: string]: unknown}): Promise<Reply>
}

const names: Record<string, string> = {
  status: '检查连接', tabs: '查看授权页', open: '后台打开', close: '关闭网页', navigate: '前往网页',
  back: '返回上一页', snapshot: '读取页面结构', click: '点击', type: '输入文字', select: '选择选项',
  scroll: '滚动网页', screenshot: '网页截图', wait: '等待内容', read: '读取正文', find: '查找内容',
  links: '提取链接', images: '列出图片', image: '读取图片', export_check: '检查导出权限',
  save_article: '保存文章', save_image: '保存图片', view_image: '查看配图', cancel: '取消任务',
  video_analyze:'分析视频',
}
const failures: Record<string, string> = {
  TAB_ACTIVE: '已保留正在查看的标签', TAB_BUSY: '标签忙碌', TAB_CHANGED: '标签已更改',
  TAB_DENIED: '请重新授权', TAB_UNAVAILABLE: '标签不可用', TAB_LIMIT: '授权页已达上限', PAUSED: '已暂停',
  PERMISSION_DENIED: '缺少网站权限', ORIGIN_DENIED: '站点未授权', CONTROL_REQUIRED: '需要控制授权',
  STRICT_MODE: '严格模式已阻止', EXPORT_DENIED: '未允许导出', USER_ACTION_REQUIRED: '需要你接手',
  NOT_OWNED: '仅限 AI 打开的页面', CANCELLED: '已取消', WAIT_TIMEOUT: '等待超时', LOAD_TIMEOUT: '加载超时',
  DEBUGGER_UNAVAILABLE: '无法连接调试器', DEBUGGER_DETACHED: '调试器已断开', BACKGROUND_UNAVAILABLE: '后台操作不可用',
  STALE_DOCUMENT: '文档已更改', PAGE_CHANGED: '网页已更改', STALE_IMAGE: '配图已更改', STALE_REF: '元素已更改',
  IMAGE_UNAVAILABLE: '图片不可用', IMAGE_TOO_LARGE: '图片过大', ARTICLE_TOO_LARGE: '文章过长', NO_CONTENT: '没有正文',
  SCREENSHOT_FAILED: '截图失败', SCREENSHOT_TOO_LARGE: '截图过大', READ_FAILED: '读取失败', INVALID_URL: '地址无效',
}
function taskResult(item: State['recent'][number]) {
  if (item.ok) return '完成'
  if (!item.code) return '失败'
  return `${failures[item.code] ?? '失败'} · ${item.code}`
}
const toolName = (tool: string) => names[tool.replace(/^browser_/, '')] ?? tool
const time = (value: number) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
const clean = (title: string) => title.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 256)

// Chrome host permissions apply to all ports. Keep the exact origin for worker checks.
export function parseSite(value: string) {
  const raw = value.trim()
  if (!/^https?:\/\/[^\s@*%/?#\\]+\/?$/i.test(raw)) return
  try {
    const url = new URL(raw)
    if (!url.hostname || url.hostname.includes('*') || url.username || url.password) return
    return { origin: url.origin, pattern: `${url.protocol}//${url.hostname}/*` }
  } catch { return }
}

function activeOrigin(tab?: Tab) {
  if (!tab?.url || tab.id == null || tab.incognito || tab.pendingUrl || tab.status !== 'complete') return
  try {
    const url = new URL(tab.url)
    if (!url.username && !url.password && /^https?:$/.test(url.protocol)) return url.origin
  } catch { /* Chrome internal page or unavailable URL */ }
}

const sameTab = (a?: Tab, b?: Tab) => a?.id === b?.id && a?.url === b?.url && activeOrigin(a) === activeOrigin(b)
class PanelError extends Error {}

export function startPanel(doc: Document, api: PanelApi) {
  const el = (id: string) => doc.getElementById(id)!
  const button = (id: string) => el(id) as HTMLButtonElement
  const input = (id: string) => el(id) as HTMLInputElement
  const site = input('site')
  const label = input('label')
  let state: State | undefined
  let current: Tab | undefined
  let busy = false
  let polling = false
  let revision = 0
  let editing = false
  let view = 'pages'
  let previousView = view
  const media=mediaPanel(doc,(action,params,ok,fail)=>{
    void run(async()=>{
      const updated=await send(action,params)
      ok()
      return updated
    },'',fail)
  },api.choose)

  function show(next: string) {
    if (view !== 'settings') previousView = view
    view = next
    for (const key of ['pages', 'tasks', 'sites', 'settings']) {
      el(key + 'View').hidden = view !== key
      button(key).setAttribute('aria-pressed', String(view === key))
    }
    confirmControl(false)
    if (view === 'settings') media.refresh()
    if (view === 'pages' || view === 'sites') void refresh()
  }
  for (const key of ['pages', 'tasks', 'sites']) button(key).onclick = () => show(key)
  button('settings').onclick = () => show(view === 'settings' ? previousView : 'settings')

  function notify(message: string, error = false) {
    el('notice').hidden = !message
    el('message').textContent = message
    el('notice').classList.toggle('error', error)
  }
  button('dismiss').onclick = () => notify('')

  function confirmControl(open: boolean) {
    el('confirm').hidden = !open
    button('control').setAttribute('aria-expanded', String(open))
    if (open) button('decline').focus()
  }

  function sitePreview() {
    const parsed = parseSite(site.value)
    const exists = parsed && state?.allowedOrigins.includes(parsed.origin)
    el('scope').textContent = exists ? '此站点已获授权。'
      : parsed ? `允许 ${parsed.origin}。Chrome 的权限覆盖该主机同协议的所有端口，AI 仅能访问指定来源。`
      : '请填写 HTTP 或 HTTPS 地址，不含路径、账号或通配符。'
    button('allow').disabled = busy || !state || !parsed || !!exists
  }

  function labelPreview() {
    button('save').disabled = busy || !state || !label.value.trim() || label.value.trim() === state.label
  }

  function renderCurrent() {
    const origin = activeOrigin(current)
    const grant = state?.grants.find(item => item.tabId === current?.id)
    const blocked = busy || !state || !origin || state.paused
    const loading = current?.status === 'loading' || !!current?.pendingUrl
    el('currentMode').textContent = !grant ? '未授权' : grant.mode === 'read' || state?.strict ? '只读' : '可控制'
    el('title').textContent = origin ? clean(current?.title || '') || '未命名网页'
      : loading ? '正在加载网页…' : current?.url ? '此页不可授权' : '尚未获得当前页权限'
    el('origin').textContent = origin || ''
    button('fill').hidden = !origin
    button('read').textContent = grant?.mode === 'control' ? '改为只读' : grant ? '已授权只读' : '授权只读'
    button('read').disabled = blocked || grant?.mode === 'read'
    button('control').disabled = blocked || !!state?.strict || grant?.mode === 'control'
    button('accept').disabled = button('control').disabled
    if (button('control').disabled) confirmControl(false)
    el('hint').textContent = !state ? '等待扩展后台响应。'
      : state.paused ? '已暂停，恢复后可授权当前页。'
      : !origin ? '请在普通 HTTP 或 HTTPS 网页上点击工具栏的 DreamBrowser 图标。'
      : state.strict ? '严格模式下只可读取。'
      : grant?.mode === 'control' ? '你可以留在此页观看 AI 操作，也可以切到其他标签。需要接手时请点「暂停」。'
      : '授权仅适用于此页。刷新或跳转后可能需要重新授权。'
  }

  function row(title: string, subtitle: string, action?: [string, () => void], failed = false) {
    const li = doc.createElement('li')
    const detail = doc.createElement('div')
    detail.className = 'detail'
    const name = doc.createElement('div')
    name.className = 'truncate'
    name.dir = 'auto'
    name.textContent = name.title = title
    const meta = doc.createElement('div')
    meta.className = 'meta' + (failed ? ' failed' : '')
    meta.textContent = subtitle
    detail.append(name, meta)
    li.append(detail)
    if (action) {
      const control = doc.createElement('button')
      control.textContent = action[0]
      control.setAttribute('aria-label', action[0] + ' ' + title)
      control.onclick = action[1]
      li.append(control)
    }
    return li
  }

  // Do not replace focused controls every poll.
  const lists = new Map<string, string>()
  function list(id: string, empty: string, key: unknown, build: () => HTMLElement[]) {
    const signature = JSON.stringify(key)
    if (lists.get(id) === signature) return
    lists.set(id, signature)
    const items = build()
    el(id).replaceChildren(...items)
    el(empty).hidden = !!items.length
  }

  function renderLists(s: State) {
    list('grants', 'noGrants', [s.grants, s.strict], () => s.grants.map(g => {
      const mode = g.mode === 'read' ? '只读' : s.strict ? '控制已暂停' : '可控制'
      return row(clean(g.title) || g.origin, `${mode} · ${g.origin}`, ['撤销', () =>
        run(() => send('revoke', { id: g.id }), '已撤销网页授权。')])
    }))
    list('origins', 'noOrigins', s.allowedOrigins, () => s.allowedOrigins.map(origin =>
      row(origin, '允许后台访问', ['移除', () => run(() => send('removeOrigin', { origin }), '已移除站点。')])))
    list('running', 'idle', [s.tasks, s.grants], () => s.tasks.map(task => {
      const page = s.grants.find(g => g.id === task.tab)
      return row(toolName(task.tool), [time(task.startedAt), page?.origin, task.progress].filter(Boolean).join(' · '),
        ['取消', () => run(() => send('cancel', { taskId: task.taskId }), '已请求取消任务。')])
    }))
    list('recent', 'noRecent', s.recent, () => s.recent.map(item =>
      row(toolName(item.tool), `${time(item.at)} · ${taskResult(item)}`, undefined, !item.ok)))
    el('count').textContent = String(s.tasks.length)
    el('count').hidden = !s.tasks.length
  }

  function render() {
    const s = state
    const status = el('connection')
    status.dataset.status = s?.paused ? 'paused' : s?.connected ? 'online' : 'offline'
    status.textContent = !s ? '后台无响应' : s.paused ? '已暂停' : s.connected ? '本机已连接' : '本机未连接'
    el('profile').textContent = s?.label || ''
    el('strictBadge').hidden = !s?.strict
    el('issue').hidden = !!s?.connected && !s.paused
    el('reason').textContent = !s ? '无法连接扩展后台，请重试或重新打开侧边栏。'
      : s.paused ? '已暂停 AI 访问，进行中的任务已请求取消。'
      : !s.connected ? s.lastError || '无法连接本机宿主。请检查安装后重试，后台不可用时不会改用桌面操作。' : ''
    button('reconnect').hidden = !!s?.paused
    button('reconnect').disabled = busy
    const pause = button('pause')
    pause.textContent = s?.paused ? '恢复' : '暂停'
    pause.title = s?.paused ? '恢复 AI 访问' : '暂停 AI 访问并取消当前任务'
    pause.classList.toggle('resume', !!s?.paused)
    pause.disabled = busy || !s
    el('limitedSites').hidden = !s || s.allowAllSites
    el('sitePolicy').textContent = !s ? '' : s.allowAllSites
      ? '关闭会取消当前任务，收回不在允许列表内的工具页面授权，并保留标签。'
      : '仅允许下方列表中的站点。此开关按个人资料保存。'
    el('captureStatus').textContent = !s ? '' : !s.allowScreenshots ? '已关闭。需要截图时请手动开启。'
      : s.screenshotSessions ? '正在保持 ' + s.screenshotSessions + ' 个标签的截图连接。关闭此开关即可断开。'
      : s.paused || s.strict ? '当前已暂停后台截图。' : '当前没有调试连接。'
    for (const key of ['strict', 'allowExport', 'allowAllSites', 'showPointer', 'allowScreenshots'] as const) {
      input(key).checked = !!s?.[key]
      input(key).disabled = busy || !s
    }
    if (!editing) label.value = s?.label || ''
    el('profileId').textContent = s?.profileId || ''
    media.update(s?.media,s?.locations,busy)
    if (s) renderLists(s)
    for (const control of doc.querySelectorAll<HTMLButtonElement>('li button')) control.disabled = busy || !s
    renderCurrent()
    sitePreview()
    labelPreview()
  }

  async function send(action: string, params: Record<string, unknown> = {}) {
    const reply = await api.send({ type: 'ui', action, ...params })
    if (!reply.ok) throw new PanelError(reply.error.message || reply.error.code)
    return reply.result
  }

  async function refresh() {
    if (polling || busy || doc.hidden) return
    polling = true
    const ticket = revision
    try {
      const [next, tab] = await Promise.all([send('state'), relevantTab()])
      if (ticket !== revision) return
      if (!sameTab(current, tab)) confirmControl(false)
      state = next
      current = tab
    } catch {
      if (ticket === revision) state = undefined
    } finally {
      polling = false
      if (ticket === revision) render()
    }
  }

  async function run(action: () => Promise<State>, success = '', report?:(message:string)=>void) {
    if (busy) return
    ++revision
    busy = true
    notify('')
    render()
    try {
      state = await action()
      notify(success)
    } catch (error) {
      const message=error instanceof PanelError ? error.message : '操作未完成，请检查扩展连接和网站权限后重试。'
      if(report)report(message)
      else notify(message,true)
      await refreshAfterError()
    } finally {
      busy = false
      render()
    }
  }

  async function refreshAfterError() {
    try {
      state = await send('state')
      current = await relevantTab()
    } catch { state = undefined }
  }

  function relevantTab() {
    if (view === 'pages' || view === 'sites') return api.active().catch(() => undefined)
  }

  function grant(mode: Grant['mode']) {
    const target = current
    run(async () => {
      if (!activeOrigin(target) || !sameTab(target, await api.active())) {
        throw new PanelError('当前页面已改变，请重新确认授权。')
      }
      return send('grant', { tabId: target!.id, mode })
    }, mode === 'read' ? '此页已授权只读。' : '此页已授权控制。')
  }
  button('read').onclick = () => grant('read')
  button('control').onclick = () => confirmControl(el('confirm').hidden)
  button('decline').onclick = () => confirmControl(false)
  button('accept').onclick = () => grant('control')
  button('reconnect').onclick = () => run(() => send('reconnect'))
  button('pause').onclick = () => run(() => send('settings', { paused: !state?.paused }))
  for (const key of ['strict', 'allowExport', 'allowAllSites', 'showPointer', 'allowScreenshots']) {
    input(key).onchange = () => {
      const checked = input(key).checked
      run(() => send('settings', { [key]: checked }))
    }
  }
  label.oninput = () => { editing = true; labelPreview() }
  el('profileForm').onsubmit = event => {
    event.preventDefault()
    if (button('save').disabled) return
    const value = label.value
    run(async () => {
      const updated = await send('settings', { label: value.trim() })
      if (label.value === value) editing = false
      return updated
    }, '已保存个人资料名称。')
  }
  button('fill').onclick = () => { site.value = activeOrigin(current) || ''; sitePreview() }
  site.oninput = sitePreview
  el('siteForm').onsubmit = event => {
    event.preventDefault()
    const parsed = parseSite(site.value)
    if (!parsed || button('allow').disabled) return
    run(async () => {
      if (!await api.request(parsed.pattern)) throw new PanelError('未获得权限，请先在 Chrome 的扩展详情中允许访问此站点。')
      let updated: State
      try {
        updated = await send('allowOrigin', { origin: parsed.origin })
      } catch {
        throw new PanelError('无法确认站点授权。请检查下方列表及 Chrome 扩展的网站权限。')
      }
      if (parseSite(site.value)?.origin === parsed.origin) site.value = ''
      return updated
    }, `已允许 ${parsed.origin}。`)
  }

  sitePreview()
  doc.addEventListener('visibilitychange', refresh)
  const timer = setInterval(refresh, 1800)
  const ready = refresh()
  return { ready, refresh, stop() {
    ++revision
    clearInterval(timer)
    doc.removeEventListener('visibilitychange', refresh)
  } }
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime?.id) {
  startPanel(document, {
    active: async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0],
    request: pattern => chrome.permissions.contains({ origins: [pattern] }),
    choose: async action => {
      const response = await chrome.runtime.sendNativeMessage('com.dreambrowser.host',
        {kind:'media',version:1,action,cacheDir:'',modelDir:''})
      if(!response?.ok)throw new Error()
      return response.path
    },
    send: message => chrome.runtime.sendMessage(message),
  })
}
