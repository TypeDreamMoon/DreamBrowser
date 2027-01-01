import { BrowserError, type Args, type FileLocations, type Grant, type Result, type State } from '../shared/types.js'
import { action, detach, detachAll, screenshotSessions } from './actions.js'
import { extract } from './extract.js'
import { videoSource } from '../shared/video-source.js'
import { MediaSettings } from './media.js'
import { removePointer, showPointer, withoutPointer, type Point } from './pointer.js'
import { backTab, closeTab, grantTab, navigateTab, openTab, parsePageURL, refreshOwned, verifyTab } from './tabs.js'

const read = new Set(['browser_snapshot', 'browser_wait', 'browser_read', 'browser_find',
  'browser_links', 'browser_images', 'browser_image', 'browser_view_image', 'browser_export_check'])
const control = new Set(['browser_open', 'browser_navigate', 'browser_close', 'browser_back',
  'browser_click', 'browser_select', 'browser_type', 'browser_scroll', 'browser_screenshot'])
const extraction = new Set(['browser_read', 'browser_find', 'browser_links', 'browser_images', 'browser_image'])
const denied = () => new BrowserError('TAB_DENIED', '未授权此页面，或页面授权已失效。')
const invalid = () => new BrowserError('INVALID_ARGUMENT', '参数无效。')
const cancelled = () => new BrowserError('CANCELLED', '任务已取消，已发生的页面操作不会撤销。')
export function safeError(error: unknown) {
  return error instanceof BrowserError ? {code: error.code, message: error.message} :
    { code: 'OPERATION_FAILED', message: '操作未完成，请检查页面和扩展权限。' }
}

function pattern(origin: string) {
  const url = parsePageURL(origin)
  if (url.origin !== origin || url.hostname.includes('*')) throw invalid()
  return url.protocol + '//' + url.hostname + '/*'
}
function visible(g: Grant) {
  const url = new URL(g.url)
  return { tab: g.id, title: g.title, url: url.origin + url.pathname, mode: g.mode, owned: g.owned }
}
function panelGrant(g: Grant): Grant {
  const {history: _private, ...copy} = g
  return { ...copy, url: visible(g).url }
}

type Running = State['tasks'][number] & { controller: AbortController }

export class Session {
  readonly ready: Promise<void>
  private identity = {profileId: '', label: '', strict: false, paused: false, allowAllSites: true, showPointer: true, allowScreenshots: true}
  private allowedOrigins: string[] = []
  private allowExport = false
  private grants = new Map<string, Grant>()
  private running = new Map<string, Running>()
  private videoTasks = new Map<string, {startedAt:number; updated:number; progress:string; stopped:boolean}>()
  private media = new MediaSettings()
  private locations:FileLocations = {exportDir:'',inboxDir:''}
  private recent: State['recent'] = []
  private writes: Promise<void> = Promise.resolve()
  private uiQueue: Promise<unknown> = Promise.resolve()
  connected = false
  lastError?: string
  reconnect = () => {}
  get profile() { return { profileId: this.identity.profileId, label: this.identity.label } }

  constructor() { this.ready = this.restore() }

  private async restore() {
    await chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})
    await this.media.restore()
    const saved=(await chrome.storage.local.get('locations')).locations as FileLocations|undefined
    if(saved && typeof saved.exportDir==='string' && typeof saved.inboxDir==='string')
      this.locations={exportDir:saved.exportDir,inboxDir:saved.inboxDir}
    const {identity} = await chrome.storage.local.get('identity')
    if (identity) {
      // Older installations have no site policy. Keep their ID and other settings.
      this.identity = { ...this.identity, ...identity as typeof this.identity }
    }
    else {
      this.identity.profileId = crypto.randomUUID()
      this.identity.label = 'Chrome · ' + this.identity.profileId.slice(0, 6)
      await chrome.storage.local.set({identity: this.identity})
    }
    // Session grants can survive worker suspension, never a browser restart.
    const {session} = await chrome.storage.session.get('session')
    if (session) {
      const data = session as Pick<State, 'grants' | 'allowedOrigins' | 'allowExport'>
      for (const grant of data.grants) this.grants.set(grant.id, grant)
      this.allowedOrigins = data.allowedOrigins
      this.allowExport = data.allowExport
    }
  }

  private save() {
    const write = this.writes.then(async () => {
      await chrome.storage.session.set({session: {
        grants: [...this.grants.values()], allowedOrigins: this.allowedOrigins, allowExport: this.allowExport
      }})
    })
    this.writes = write.catch(() => {})
    return write
  }

  private status() {
    const tasks:State['tasks']=[...this.running.values()].map(({controller,...info})=>info)
    for(const [taskId,entry] of this.videoTasks){
      if(Date.now()-entry.updated>15000){this.videoTasks.delete(taskId); continue}
      tasks.push({taskId,tool:'browser_video_analyze',startedAt:entry.startedAt,
        progress:entry.stopped?'正在取消':entry.progress})
    }
    return {
      connected: this.connected, ...this.identity, allowExport: this.allowExport, videoIntegration:true, videoProtocol:2,
      tasks, speechEnabled:this.media.options.enabled, mediaProtocol:1, locationProtocol:1,
      recent: this.recent.slice(), lastError: this.lastError,
      tabCount: this.grants.size, originCount: this.allowedOrigins.length, screenshotSessions:screenshotSessions()
    }
  }

  private scope() {
    return this.identity.allowAllSites ? 'all' as const : this.allowedOrigins.slice()
  }

  private state(): State {
    return { ...this.status(), media:this.media.state, locations:{...this.locations}, allowedOrigins: this.allowedOrigins.slice(),
      grants: [...this.grants.values()].map(panelGrant) }
  }

  cancel(id: string) {
    const video=this.videoTasks.get(id)
    if(video){video.stopped=true;return true}
    const task = this.running.get(id)
    task?.controller.abort(cancelled())
    return !!task
  }

  stopAll() {
    for(const job of this.videoTasks.values())job.stopped=true
    for (const task of this.running.values()) this.cancel(task.taskId)
  }

  // The downloader lives in the MCP process. Exchange only bounded numeric
  // progress over the existing status channel, never video URLs or file paths.
  private progress(report:Args) {
    const {taskId,stage,bytes,done,total}=report
    if(typeof taskId!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(taskId)
        || !['downloading','probing','sampling','audio','transcribing','ready','failed'].includes(stage)
        || ![bytes,done,total].every(n=>Number.isSafeInteger(n) && n>=0)
        || done>total)throw invalid()
    const prior=this.videoTasks.get(taskId)
    if(stage==='ready' || stage==='failed'){
      this.videoTasks.delete(taskId)
      if(prior){
        const ok=stage==='ready' && !prior.stopped
        this.recent.unshift({tool:'browser_video_analyze',ok,code:ok?undefined:prior.stopped?'CANCELLED':'VIDEO_FAILED',at:Date.now()})
        this.recent.length=Math.min(12,this.recent.length)
      }
      return !!prior?.stopped
    }
    if(!prior && this.videoTasks.size>=16)throw new BrowserError('VIDEO_BUSY','视频任务过多。')
    const progress=stage==='audio'||stage==='transcribing'?
      (stage==='audio'?'分析音量':'本机语音转录')+' · '+done+' / '+total:
      stage==='downloading'?'读取中 · '+(bytes/1048576).toFixed(1)+' MiB':
      stage==='probing'?'检查视频格式':done?'提取画面 · '+done+' / '+total:'检测镜头变化'
    const stopped=!!prior?.stopped || this.identity.paused || this.identity.strict
    this.videoTasks.set(taskId,{startedAt:prior?.startedAt??Date.now(),updated:Date.now(),progress,stopped})
    return stopped
  }

  async clearPointers() {
    await Promise.all([...this.grants.values()].map(g => removePointer(g)))
  }

  async disableScreenshots() {
    // Honor Chrome's Cancel immediately, including requests already in flight.
    this.identity.allowScreenshots = false
    for (const task of this.running.values()) {
      if (task.tool === 'browser_screenshot') this.cancel(task.taskId)
    }
    await this.ui({type:'ui',action:'settings',allowScreenshots:false})
  }

  private shouldDraw(g: Grant) {
    return this.identity.showPointer && !this.identity.paused && this.grants.get(g.id) === g
  }

  private async display(g: Grant, signal: AbortSignal, point?: Point) {
    if (!this.shouldDraw(g) || signal.aborted) return
    await showPointer(g, point)
    if (!this.shouldDraw(g) || signal.aborted) await removePointer(g)
  }

  private forget(id: string) {
    const grant = this.grants.get(id)
    if (!grant) return
    this.grants.delete(id)
    void removePointer(grant)
    for (const t of this.running.values()) {
      if (t.tab === id && t.tool !== 'browser_close') this.cancel(t.taskId)
    }
    void detach(grant.tabId).catch(() => {})
  }

  async invalidate(tabId: number, closed = false) {
    await this.ready
    for (const grant of this.grants.values()) {
      if (grant.tabId !== tabId) continue
      // Tool navigations replace a grant only after checking the new document.
      if (!closed && grant.owned && [...this.running.values()].some(t =>
        t.tab === grant.id && ['browser_click','browser_navigate','browser_back'].includes(t.tool))) continue
      this.forget(grant.id)
      await this.save()
    }
  }

  async permissionRemoved() {
    await this.ready
    for (const task of this.running.values()) {
      if (task.tool === 'browser_screenshot') this.cancel(task.taskId)
    }
    await detachAll()
    for (const origin of this.allowedOrigins.slice()) {
      if (!await chrome.permissions.contains({origins:[pattern(origin)]})) {
        await this.ui({ type: 'ui', action: 'removeOrigin', origin })
      }
    }
  }

  ui(message: Args): Promise<State> {
    const process = async () => {
      await this.ready
      await this.change(message)
      return this.state()
    }
    const next = this.uiQueue.then(process)
    this.uiQueue = next.catch(() => {})
    return next
  }

  private async change(m: Args) {
    if (m.type !== 'ui') throw invalid()
    switch (m.action) {
      case 'state': return
      case 'locations': {
        if(![m.exportDir,m.inboxDir].every(path=>typeof path==='string' && path.length<=1024))throw invalid()
        let reply:Args
        try{
          reply=await chrome.runtime.sendNativeMessage('com.dreambrowser.host',{
            kind:'media',version:1,action:'locations',exportDir:m.exportDir.trim(),inboxDir:m.inboxDir.trim()
          })
        }catch{throw new BrowserError('MEDIA_HOST_MISSING','请更新 Windows 完整包后再设置文件目录。')}
        if(!reply?.ok || typeof reply.exportDir!=='string' || typeof reply.inboxDir!=='string')
          throw new BrowserError('INVALID_FILE_LOCATION',reply?.message||'请选择有效的本地目录。')
        const locations={exportDir:reply.exportDir,inboxDir:reply.inboxDir}
        // Consent to write to the previous location never covers a new one.
        if(this.allowExport && this.locations.exportDir!==locations.exportDir){
          this.allowExport=false
          await this.save()
        }
        await chrome.storage.local.set({locations})
        this.locations=locations
        return
      }
      case 'mediaInspect': case 'mediaSave': case 'mediaInstall': case 'mediaCancel': case 'mediaToggle':
        return this.media.change(m)
      case 'grant': {
        if (m.mode !== 'read' && m.mode !== 'control') throw invalid()
        const g = await grantTab(m.tabId, m.mode)
        const [active] = await chrome.tabs.query({active: true, lastFocusedWindow: true})
        if (active?.id !== g.tabId || active.windowId !== g.windowId) throw denied()
        for (const old of this.grants.values()) {
          if (old.tabId === g.tabId) this.forget(old.id)
        }
        // Re-granting a tab manually transfers its ownership back to the user.
        await this.remember(g)
        return
      }
      case 'revoke':
        this.forget(m.id)
        return this.save()
      case 'allowOrigin': {
        const host = pattern(m.origin)
        if (!await chrome.permissions.contains({origins: [host]}))
          throw new BrowserError('PERMISSION_DENIED', '请先在 Chrome 中允许该站点。')
        if (!this.allowedOrigins.includes(m.origin)) this.allowedOrigins.push(m.origin)
        return this.save()
      }
      case 'removeOrigin': {
        pattern(m.origin)
        if (!this.allowedOrigins.includes(m.origin)) return
        this.stopAll()
        this.allowedOrigins = this.allowedOrigins.filter(o => o !== m.origin)
        for (const g of this.grants.values()) if (g.origin === m.origin) this.forget(g.id)
        await this.save()
        return
      }
      case 'settings': {
        for (const key of ['strict','allowExport','paused','allowAllSites','showPointer','allowScreenshots']) {
          if (key in m && typeof m[key] !== 'boolean') throw invalid()
        }
        if ('label' in m && (typeof m.label !== 'string' || !m.label.trim() || m.label.length > 40 ||
            /[\x00-\x1f\x7f-\x9f]/.test(m.label))) throw invalid()
        if (m.paused || m.strict || m.allowExport === false || m.allowAllSites === false) this.stopAll()
        if ('allowAllSites' in m) {
          this.identity.allowAllSites = m.allowAllSites
          if (!m.allowAllSites) {
            // Do not close or navigate open pages when the scope shrinks.
            for (const g of this.grants.values()) {
              if (g.owned && !this.allowedOrigins.includes(g.origin)) this.forget(g.id)
            }
          }
        }
        const changed = m.label !== undefined && m.label.trim() !== this.identity.label
        if (changed) this.identity.label = m.label.trim()
        if ('strict' in m) this.identity.strict = m.strict
        if ('paused' in m) this.identity.paused = m.paused
        if ('showPointer' in m) this.identity.showPointer = m.showPointer
        if ('allowScreenshots' in m) this.identity.allowScreenshots = m.allowScreenshots
        if (m.allowScreenshots === false || m.paused || m.strict) {
          for (const task of this.running.values()) {
            if (task.tool === 'browser_screenshot') this.cancel(task.taskId)
          }
          await detachAll()
        }
        if (m.showPointer === false || m.paused) await this.clearPointers()
        if ('allowExport' in m) this.allowExport = m.allowExport
        await chrome.storage.local.set({identity: this.identity})
        await this.save()
        if (changed) this.reconnect()
        return
      }
      case 'cancel': this.cancel(m.taskId); return
      case 'reconnect': this.reconnect(); return
      default: throw invalid()
    }
  }

  private async remember(g: Grant) {
    if (!this.grants.has(g.id) && this.grants.size >= 64)
      throw new BrowserError('TAB_LIMIT', '授权页面已达 64 个，请先撤销部分授权。')
    this.grants.set(g.id, g)
    try { await this.save() } catch (e) { this.forget(g.id); throw e }
    return visible(g)
  }

  private async current(g: Grant) {
    if (this.grants.get(g.id) !== g) throw denied()
    try {
      const checked = await verifyTab(g)
      if (this.grants.get(g.id) !== g) throw denied()
      return checked
    } catch (e) {
      if (e instanceof BrowserError && ['TAB_CHANGED', 'PERMISSION_DENIED'].includes(e.code)) {
        if (this.grants.get(g.id) === g) {
          this.grants.delete(g.id)
          void removePointer(g)
          void detach(g.tabId)
          await this.save()
        }
      }
      throw e
    }
  }

  async dispatch(tool: string, args: Args, signal: AbortSignal, id: string = crypto.randomUUID()): Promise<Result> {
    await this.ready
    if (signal.aborted) throw cancelled()
    if (tool === 'browser_status') {
      const report=args.videoTask?{videoCancelled:this.progress(args.videoTask)}:{}
      const config=args.mediaConfig===true?{mediaConfig:{...this.media.options,...this.locations}}:{}
      return {...this.status(),...report,...config}
    }
    if (tool === 'browser_cancel') return {cancelled: this.cancel(args.taskId)}
    if (this.identity.paused) throw new BrowserError('PAUSED', 'DreamBrowser 已在侧边栏暂停。')
    if (tool === 'browser_tabs') {
      // Internal lookup for the local video tools. Normal tab listings still
      // strip all queries, including video IDs and multipart selectors.
      if ('videoTab' in args) {
        const grant = this.grants.get(args.videoTab)
        if (!grant) throw denied()
        const page = await this.current(grant)
        return { source: videoSource(page.url).url }
      }
      return {tabs: [...this.grants.values()].map(visible)}
    }
    if (!read.has(tool) && !control.has(tool)) throw new BrowserError('UNKNOWN_TOOL','未知的浏览器操作。')
    if (control.has(tool) && this.identity.strict) throw new BrowserError('STRICT_MODE', '严格模式下仅允许读取。')
    if (tool === 'browser_screenshot' && !this.identity.allowScreenshots)
      throw new BrowserError('SCREENSHOTS_DISABLED', '后台截图已关闭。可在 DreamBrowser 设置中重新开启。')
    if (['browser_export_check','browser_image'].includes(tool) && !this.allowExport)
      throw new BrowserError('EXPORT_DENIED', '请在侧边栏开启本次会话的本地导出。')
    const tab = tool === 'browser_open' ? undefined : args.tab
    if (tool !== 'browser_open' && !this.grants.has(tab)) throw denied()
    if (this.running.has(id) || (tab && [...this.running.values()].some(t => t.tab === tab)))
      throw new BrowserError('TAB_BUSY', '该页面已有正在执行的任务，请稍后再试。')
    if (!tab && [...this.running.values()].filter(t => !t.tab).length >= 8)
      throw new BrowserError('TAB_BUSY', '同时打开的后台页面过多，请稍后再试。')
    const controller = new AbortController()
    const stop = () => controller.abort(cancelled())
    signal.addEventListener('abort', stop, {once:true})
    const deadline = setTimeout(stop, 90_000)
    this.running.set(id, { taskId: id, tool, tab, startedAt: Date.now(), controller })
    let code: string | undefined
    try {
      const result = await this.run(tool, args, controller.signal)
      controller.signal.throwIfAborted()
      return result
    } catch (error) {
      if (tab && ['browser_click','browser_navigate','browser_back'].includes(tool)) {
        const target = this.grants.get(tab)
        if (target && screenshotSessions()) await verifyTab(target).catch(() => detach(target.tabId))
      }
      const e = controller.signal.aborted ? cancelled() : error
      code = safeError(e).code
      throw e
    } finally {
      clearTimeout(deadline)
      signal.removeEventListener('abort', stop)
      this.running.delete(id)
      this.recent.unshift({tool, ok: !code, code, at: Date.now()})
      this.recent.length = Math.min(this.recent.length, 12)
    }
  }

  private async run(tool: string, args: Args, signal: AbortSignal): Promise<Result> {
    if (tool === 'browser_open') {
      if (this.grants.size + [...this.running.values()].filter(t => !t.tab).length > 64)
        throw new BrowserError('TAB_LIMIT', '请先撤销部分授权。')
      const opened = await openTab(args.url, this.scope(), signal)
      signal.throwIfAborted()
      const page = await this.remember(opened)
      await this.display(opened, signal)
      return page
    }
    const g = this.grants.get(args.tab)
    if (!g) throw denied()
    if (control.has(tool) && g.mode !== 'control') throw new BrowserError('CONTROL_REQUIRED', '此页面仅允许读取。')
    await this.current(g)
    signal.throwIfAborted()
    if (tool === 'browser_export_check') return { allowed: true, exportDir:this.locations.exportDir }
    if (tool === 'browser_screenshot') {
      const result = await withoutPointer(g, () => action(tool, g, args, signal),
        () => this.shouldDraw(g) && !signal.aborted)
      await this.current(g)
      return result
    }
    if (tool === 'browser_close') {
      await closeTab(g, signal)
      this.forget(g.id)
      await this.save()
      return { closed: true }
    }
    if (tool === 'browser_navigate' || tool === 'browser_back') {
      const next = tool === 'browser_back' ? await backTab(g, this.scope(), signal)
        : await navigateTab(g, args.url, this.scope(), signal)
      signal.throwIfAborted()
      if (this.grants.get(g.id) !== g) throw denied()
      const page = await this.remember(next)
      await this.display(next, signal)
      return page
    }
    const reader = tool === 'browser_view_image' ? 'browser_image' : tool
    let point: Point | undefined
    const result = extraction.has(reader) ? await extract(reader, g, args, signal, this.scope())
      : await action(tool, g, args, signal, p => { point = p })
    signal.throwIfAborted()
    if (tool === 'browser_click' && g.owned) {
      const next = await refreshOwned(g, signal)
      signal.throwIfAborted()
      if (this.grants.get(g.id) !== g) throw denied()
      await this.remember(next)
      await this.display(next, signal, next.documentId === g.documentId ? point : undefined)
    } else {
      await this.current(g)
      if (tool !== 'browser_image') await this.display(g, signal, point)
    }
    return result
  }
}
