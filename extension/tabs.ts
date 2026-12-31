import { BrowserError, type Grant, type SiteScope } from '../shared/types.js';

const LOAD_TIMEOUT = 25_000;
const HISTORY_LIMIT = 20;
const GROUP_TITLE = 'DreamBrowser';
const groups = new Map<number, number>();
let groupQueue = Promise.resolve();

// Keep exact addresses inside the worker. Only the worker's public projection may
// cross the UI/native boundary. Chrome's host patterns cannot express port scope.
export function parsePageURL(raw: string): URL {
  const invalid = () => new BrowserError('INVALID_URL', '仅支持不含身份信息的完整 HTTP 或 HTTPS 网页地址。');
  if (typeof raw !== 'string' || raw.length > 8192 || !/^https?:\/\/[^/?#]/i.test(raw) ||
      /^https?:\/\/[^/?#]*@/i.test(raw) || /[\\\x00-\x1f\x7f]/.test(raw) || raw !== raw.trim()) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.username || url.password || url.href.length > 8192) throw invalid();
  return url;
}

async function chromeCall<T>(call: () => Promise<T>, code: string, message: string): Promise<T> {
  // Chrome errors may quote private URLs, including redirects and query strings.
  try { return await call(); } catch { throw new BrowserError(code, message); }
}

async function destination(raw: string, allowedOrigins: SiteScope): Promise<URL> {
  const url = parsePageURL(raw);
  if (allowedOrigins !== 'all' && (!Array.isArray(allowedOrigins) || !allowedOrigins.includes(url.origin))) throw denied();
  const granted = await chromeCall(() => chrome.permissions.contains({
    origins: [`${url.protocol}//${url.hostname}/*`],
  }), 'PERMISSION_DENIED', '无法确认网站访问权限。');
  if (!granted) throw new BrowserError('PERMISSION_DENIED', '请在扩展中授予目标网站的访问权限。');
  return url;
}

function denied() {
  return new BrowserError('ORIGIN_DENIED', '目标或跳转后的网站未获本次授权。');
}

function changed() {
  return new BrowserError('TAB_CHANGED', '标签、分组或页面已改变，请重新授权。');
}

function requireOwned(grant: Grant) {
  if (!grant.owned) throw new BrowserError('NOT_OWNED', '仅能导航或关闭由 DreamBrowser 新建的标签。');
  if (grant.mode !== 'control') throw new BrowserError('CONTROL_REQUIRED', '此操作需要控制权限。');
}

// Closing the tab being watched would switch Chrome to a different page.
// Keep this guard only for removal, including failed-open cleanup.
function requireSafeToClose(tab: chrome.tabs.Tab) {
  if (tab.active !== false || tab.highlighted || tab.pinned || (tab.splitViewId ?? -1) >= 0) {
    throw new BrowserError('TAB_ACTIVE', '已保留正在查看、选中、并排显示或固定的标签。');
  }
}

type Target = Pick<Grant, 'tabId' | 'windowId' | 'groupId' | 'owned'>;

async function getTab(tabId: number, expected?: Target): Promise<chrome.tabs.Tab> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) throw new BrowserError('INVALID_ARGUMENT', '标签编号无效。');
  const tab = await chromeCall(() => chrome.tabs.get(tabId), 'TAB_UNAVAILABLE', '无法访问该标签，可能已关闭。');
  if (tab.id !== tabId || tab.incognito || tab.discarded || tab.frozen) {
    throw new BrowserError('TAB_UNAVAILABLE', '标签不可用，可能处于无痕、冻结或已释放状态。');
  }
  if (expected && (tab.windowId !== expected.windowId ||
      (expected.owned && tab.groupId !== expected.groupId))) throw changed();
  return tab;
}

function readyURL(tab: chrome.tabs.Tab): URL {
  if (tab.status !== 'complete' || tab.pendingUrl) throw new BrowserError('TAB_BUSY', '网页还在加载，请稍后重试。');
  if (!tab.url) throw new BrowserError('PERMISSION_DENIED', '未获得该标签的网页访问权限。');
  return parsePageURL(tab.url);
}

async function inspect(tab: chrome.tabs.Tab, target: Target, pinned?: Grant) {
  const url = readyURL(tab);
  if (pinned && (pinned.url !== url.href || pinned.origin !== url.origin)) throw changed();
  const [frame] = await chromeCall(() => chrome.scripting.executeScript({
    target: pinned ? { tabId: target.tabId, documentIds: [pinned.documentId] }
      : { tabId: target.tabId, frameIds: [0] },
    injectImmediately: true,
    func: (expected: string) => location.href === expected
      ? { url: location.href, title: document.title.slice(0, 256) } : null,
    args: [url.href],
  }), pinned ? 'TAB_CHANGED' : 'PERMISSION_DENIED', '无法确认页面身份，请检查权限并重新授权。');
  if (!frame?.documentId || frame.frameId !== 0 || frame.result?.url !== url.href ||
      (pinned && pinned.documentId !== frame.documentId)) throw changed();
  const current = await getTab(target.tabId, target);
  if (readyURL(current).href !== url.href) throw changed();
  return {
    current,
    page: { documentId: frame.documentId, origin: url.origin, url: url.href,
      title: frame.result.title.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 256) },
  };
}

export async function grantTab(tabId: number, mode: Grant['mode'], owned = false): Promise<Grant> {
  if (mode !== 'read' && mode !== 'control') throw new BrowserError('INVALID_ARGUMENT', '授权方式无效。');
  const tab = await getTab(tabId);
  const target: Target = { tabId, windowId: tab.windowId, owned };
  if (tab.groupId >= 0) target.groupId = tab.groupId;
  const { page } = await inspect(tab, target);
  return { ...target, ...page, mode, id: crypto.randomUUID() };
}

export async function verifyTab(grant: Grant): Promise<Grant> {
  const { page } = await inspect(await getTab(grant.tabId, grant), grant, grant);
  return { ...grant, ...page };
}

async function verifyOwnedTab(grant: Grant, intent: 'navigate' | 'close') {
  requireOwned(grant);
  if (grant.groupId !== undefined && grant.groupId >= 0) {
    const group = await chromeCall(() => chrome.tabGroups.get(grant.groupId!),
      'TAB_CHANGED', '标签组已不可用，请重新授权。');
    if (group.windowId !== grant.windowId || group.shared) throw changed();
  }
  const tab = await getTab(grant.tabId, grant);
  if (intent === 'close') requireSafeToClose(tab);
  const { current } = await inspect(tab, grant, grant);
  if (intent === 'close') requireSafeToClose(current);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Never inject into an intermediate page or a cross-origin redirect. During
// tabs.update Chrome may briefly still report the previous completed document.
async function waitForPage(target: Target, origin: string, signal?: AbortSignal, previous?: Grant) {
  const until = Date.now() + LOAD_TIMEOUT;
  let loading = false;
  while (Date.now() < until) {
    signal?.throwIfAborted();
    const tab = await getTab(target.tabId, target);
    if (tab.pendingUrl || tab.status !== 'complete') {
      loading = true;
    } else if (!previous || loading || tab.url !== previous.url) {
      if (readyURL(tab).origin !== origin) throw denied();
      const { page } = await inspect(tab, target);
      if (previous && page.url === previous.url && page.documentId === previous.documentId) throw changed();
      signal?.throwIfAborted();
      return page;
    }
    await delay(100, signal);
  }
  throw new BrowserError('LOAD_TIMEOUT', '网页加载超时，未切换到前台。请检查网页并重新授权。');
}

// Reuse only a group created by this worker in the same window. A user group
// with a matching display name is never sufficient to establish ownership.
async function groupTab(tabId: number, windowId: number) {
  const groupId = groups.get(windowId);
  if (groupId !== undefined) {
    const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
    if (group?.windowId === windowId && group.title === GROUP_TITLE && !group.shared) {
      return { id: await chrome.tabs.group({ tabIds: [tabId], groupId }), created: false };
    }
  }
  return { id: await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } }), created: true };
}

export async function openTab(raw: string, allowedOrigins: SiteScope, signal?: AbortSignal): Promise<Grant> {
  signal?.throwIfAborted();
  const url = await destination(raw, allowedOrigins);
  const window = await chromeCall(() => chrome.windows.getLastFocused({ windowTypes: ['normal'], populate: false }),
    'TAB_UNAVAILABLE', '找不到普通 Chrome 窗口。');
  const windowId = window.id;
  if (window.type !== 'normal' || windowId === undefined || windowId < 0 || window.incognito) {
    throw new BrowserError('TAB_UNAVAILABLE', '请先打开普通 Chrome 窗口。');
  }
  signal?.throwIfAborted();
  const created = await chromeCall(() => chrome.tabs.create({ active: false, windowId, url: url.href }),
    'TAB_UNAVAILABLE', '无法新建后台标签。');
  const tabId = created.id;
  if (tabId === undefined || created.windowId !== windowId || created.incognito) throw changed();
  let groupId = created.groupId;
  try {
    signal?.throwIfAborted();
    // Concurrent opens load in parallel. Serialize only the group lookup and
    // update so two first tabs cannot create duplicate groups in one window.
    const grouped = groupQueue.then(async () => {
      signal?.throwIfAborted();
      const pending = await getTab(tabId);
      if (pending.windowId !== windowId || pending.groupId !== groupId) throw changed();
      // The user can start watching before grouping finishes. Do not move a
      // selected page into a collapsed group or alter a pinned/split layout.
      if (pending.active || pending.highlighted || pending.pinned || (pending.splitViewId ?? -1) >= 0) return;
      const group = await chromeCall(() => groupTab(tabId, windowId), 'TAB_UNAVAILABLE', '无法建立后台标签组。');
      groupId = group.id;
      if (group.created) {
        await chromeCall(() => chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'blue' }),
          'TAB_UNAVAILABLE', '无法命名后台标签组。');
        groups.set(windowId, groupId);
      }
    });
    groupQueue = grouped.catch(() => {});
    await grouped;
    const target = { tabId, windowId, groupId, owned: true };
    const page = await waitForPage(target, url.origin, signal);
    return { ...target, ...page, mode: 'control', id: crypto.randomUUID() };
  } catch (error) {
    // A failed open may be cleaned up only while the tab is still ours and
    // untouched. Never close a redirect, an active tab or a tab moved by hand.
    try {
      const tab = await getTab(tabId, { tabId, windowId, groupId, owned: true });
      requireSafeToClose(tab);
      if ((tab.pendingUrl || tab.url) === url.href && tab.lastAccessed === created.lastAccessed) {
        await chrome.tabs.remove(tabId);
      }
    } catch { /* Preserve the original error if the tab is no longer available. */ }
    throw error;
  }
}

function historyAfter(grant: Grant, url: string) {
  const history = grant.history ?? [];
  return url === grant.url ? history : [...history, grant.url].slice(-HISTORY_LIMIT);
}

async function navigate(grant: Grant, raw: string, allowedOrigins: SiteScope, back: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  requireOwned(grant);
  const url = await destination(raw, allowedOrigins);
  await verifyOwnedTab(grant, 'navigate');
  signal?.throwIfAborted();
  if (url.href === grant.url) return grant;
  await chromeCall(() => chrome.tabs.update(grant.tabId, { url: url.href }),
    'TAB_UNAVAILABLE', '无法导航该标签。');
  const page = await waitForPage(grant, url.origin, signal, grant);
  const history = back ? grant.history!.slice(0, -1) : historyAfter(grant, page.url);
  return { ...grant, ...page, history };
}

export async function navigateTab(grant: Grant, url: string, allowedOrigins: SiteScope, signal?: AbortSignal): Promise<Grant> {
  return navigate(grant, url, allowedOrigins, false, signal);
}

export async function backTab(grant: Grant, allowedOrigins: SiteScope, signal?: AbortSignal): Promise<Grant> {
  signal?.throwIfAborted();
  requireOwned(grant);
  // tabs.goBack cannot preflight the destination and can re-submit forms.
  const previous = grant.history?.at(-1);
  if (!previous) throw new BrowserError('NO_HISTORY', '此授权没有可返回的地址。');
  return navigate(grant, previous, allowedOrigins, true, signal);
}

export async function refreshOwned(grant: Grant, signal?: AbortSignal): Promise<Grant> {
  requireOwned(grant);
  await delay(150, signal);
  const page = await waitForPage(grant, grant.origin, signal);
  return { ...grant, ...page, history: historyAfter(grant, page.url) };
}

export async function closeTab(grant: Grant, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await verifyOwnedTab(grant, 'close');
  signal?.throwIfAborted();
  await chromeCall(() => chrome.tabs.remove(grant.tabId), 'TAB_UNAVAILABLE', '无法关闭该后台标签。');
}
