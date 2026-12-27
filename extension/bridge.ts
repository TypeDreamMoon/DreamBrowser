import { type Args } from '../shared/types.js'
import { Session, safeError } from './session.js'
import { detachAll } from './actions.js'

type Send = (message: Args) => void

// Only the native port gets this protocol. The side panel uses a separate allowlist.
export function bridge(session: Session, send: Send) {
  let open = true
  function reply(msg: Args) {
    if (!open) return
    if (new TextEncoder().encode(JSON.stringify(msg)).length > 12 * 1024 * 1024) {
      send({kind:'response', id: msg.id, ok:false, error:{code:'RESPONSE_TOO_LARGE', message:'页面响应超过限制。'}})
    } else send(msg)
  }
  return {
    hello() { send({kind:'hello', version:1, ...session.profile}) },
    receive(msg: Args) {
      if (!open || !msg) return
      if (msg.kind === 'ready' && msg.version === 1) {
        session.connected = true
        session.lastError = undefined
        return
      }
      if (!session.connected || typeof msg.id !== 'string') return
      const id = msg.id
      if (msg.kind === 'cancel') { session.cancel(id); return }
      if (msg.kind !== 'request' || typeof msg.tool !== 'string' || !msg.args || Array.isArray(msg.args)) return
      void session.dispatch(msg.tool, msg.args, new AbortController().signal, id).then(
        result => reply({kind:'response', id, ok:true, result}),
        error => reply({kind:'response', id, ok:false, error:safeError(error)})
      )
    },
    disconnect() {
      open = false
      session.connected = false
      session.stopAll()
      void detachAll()
      void session.clearPointers()
    }
  }
}

const alarm = 'dreambrowser-reconnect'
export function startNative(session: Session) {
  let release: (() => void) | undefined
  let attempts = 0
  function retry() {
    attempts++
    session.lastError = '本地宿主未连接，请检查注册路径与扩展 ID。稍后会自动重连。'
    void chrome.alarms.create(alarm, {delayInMinutes: Math.min(5, 0.5 * 2 ** Math.min(4, attempts-1))})
  }
  async function connect() {
    await session.ready
    if (release) return
    try {
      const port = chrome.runtime.connectNative('com.dreambrowser.host')
      const timeout = setTimeout(() => { if (!session.connected) lost() }, 10_000)
      const transport = bridge(session, msg => {
        try { port.postMessage(msg) } catch { lost() }
      })
      function dispose() {
        clearTimeout(timeout)
        release = undefined
        transport.disconnect()
        port.disconnect()
      }
      function lost() {
        if (release !== dispose) return
        dispose()
        retry()
      }
      release = dispose
      port.onDisconnect.addListener(() => { void chrome.runtime.lastError; lost() })
      port.onMessage.addListener(msg => {
        if (release !== dispose) return
        transport.receive(msg)
        if (msg?.kind === 'ready' && session.connected) {
          clearTimeout(timeout)
          attempts = 0
          void chrome.alarms.clear(alarm)
        }
      })
      transport.hello()
    } catch { release?.(); retry() }
  }
  session.reconnect = () => { release?.(); void connect() }
  chrome.alarms.onAlarm.addListener(a => { if (a.name === alarm) void connect() })
  chrome.runtime.onStartup.addListener(() => { void connect() })
  void connect()
}
