import { Session, safeError } from './session.js'

export function bootstrap() {
  const session = new Session()
  chrome.debugger.onDetach.addListener((_target, reason) => {
    if (reason === 'canceled_by_user') void session.disableScreenshots()
  })
  chrome.runtime.onMessage.addListener((m, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('panel.html') || m?.type !== 'ui')
      return false
    void session.ui(m).then(result => respond({ok:true, result}), error => respond({ok:false,error:safeError(error)}))
    return true
  })
  chrome.tabs.onRemoved.addListener(tabId => { void session.invalidate(tabId, true) })
  chrome.tabs.onReplaced.addListener((_, removed) => { void session.invalidate(removed, true) })
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === 'loading' || change.url !== undefined || change.discarded)
      void session.invalidate(tabId)
  })
  chrome.permissions.onRemoved.addListener(() => { void session.permissionRemoved() })
  void chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true})
  return session
}
