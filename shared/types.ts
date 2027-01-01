export type Args = Record<string, any>
export type Result = Record<string, any>
export type SiteScope = 'all' | string[]
export type Dispatch = (tool: string, args: Args, signal: AbortSignal) => Promise<Result>

export interface Grant {
  id: string
  tabId: number
  windowId: number
  documentId: string
  origin: string
  url: string
  title: string
  mode: 'read' | 'control'
  owned: boolean
  groupId?: number
  history?: string[]
}

export type MediaOptions = {cacheDir:string; modelDir:string; enabled:boolean}
export type FileLocations = {exportDir:string; inboxDir:string}
export type MediaPanel = MediaOptions & {
  phase:'unknown'|'missing'|'installed'|'downloading'|'cancelling'|'blocked'|'error'
  target?:string
  bytes?:number
  total?:number
  message?:string
}

export interface State {
  connected: boolean
  profileId: string
  label: string
  strict: boolean
  allowAllSites: boolean
  showPointer: boolean
  allowScreenshots: boolean
  screenshotSessions: number
  allowExport: boolean
  paused: boolean
  allowedOrigins: string[]
  grants: Grant[]
  tasks: Array<{ taskId: string, tool: string, tab?: string, startedAt: number, progress?: string }>
  recent: Array<{ tool: string, ok: boolean, code?: string, at: number }>
  lastError?: string
  media?: MediaPanel
  locations?: FileLocations
}

export class BrowserError extends Error {
  constructor(public code: string, message: string) {
    super(message)
    this.name = 'BrowserError'
  }
}
