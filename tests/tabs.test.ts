import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { BrowserError } from '../shared/types.js';
import {
  backTab, closeTab, grantTab, navigateTab, openTab, parsePageURL, refreshOwned, verifyTab,
} from '../extension/tabs.js';

const origin = 'https://site.example:8443';
const start = origin + '/article';
const next = origin + '/next';
let windowId = 0;

// Only the APIs needed for a single target exist. Calling any activation,
// history lookup or unrelated-tab API is a test failure.
function browser(t: TestContext) {
  const tab = {
    id: 4, windowId: ++windowId, groupId: -1, url: start, status: 'complete', pendingUrl: '',
    active: false, highlighted: false, pinned: false, incognito: false, discarded: false,
    frozen: false, lastAccessed: 123, splitViewId: -1,
  };
  const state = {
    tab, documentId: 'doc-a', title: '测试页面', permission: true, windowType: 'normal', shared: false,
    afterProbe: () => {}, onUpdate: () => {}, afterGroup: () => {}, failGet: false,
    creations: [] as unknown[], updates: [] as unknown[], removals: [] as number[],
    groupNames: [] as string[], origins: [] as string[], injections: [] as chrome.scripting.InjectionTarget[],
  };
  const chromeMock = {
    windows: {
      getLastFocused: async (options: unknown) => {
        assert.deepEqual(options, { windowTypes: ['normal'], populate: false });
        return { id: tab.windowId, type: state.windowType, incognito: tab.incognito };
      },
    },
    permissions: {
      contains: async ({ origins }: { origins: string[] }) => {
        state.origins.push(...origins);
        return state.permission;
      },
    },
    tabs: {
      get: async (id: number) => {
        assert.equal(id, tab.id);
        if (state.failGet) throw new Error('not found ' + start + '?private=1');
        return { ...tab };
      },
      create: async (args: { url: string }) => {
        state.creations.push(args);
        tab.url = args.url;
        return { ...tab };
      },
      group: async ({ tabIds }: { tabIds: number[] }) => {
        assert.deepEqual(tabIds, [tab.id]);
        return tab.groupId = 9;
      },
      update: async (id: number, args: { url: string }) => {
        assert.equal(id, tab.id);
        state.updates.push(args);
        tab.url = args.url;
        state.documentId += 'x';
        state.onUpdate();
        return { ...tab };
      },
      remove: async (id: number) => { state.removals.push(id); },
    },
    tabGroups: {
      get: async (id: number) => ({ id, windowId: tab.windowId, shared: state.shared, title: 'DreamBrowser' }),
      update: async (id: number, { title }: { title: string }) => {
        assert.equal(id, tab.groupId);
        state.groupNames.push(title);
        state.afterGroup();
      },
    },
    scripting: {
      executeScript: async ({ target, args }: { target: chrome.scripting.InjectionTarget, args: string[] }) => {
        state.injections.push(target);
        assert.equal(target.tabId, tab.id);
        const result = args[0] === tab.url ? { url: tab.url, title: state.title } : null;
        const frame = { documentId: state.documentId, frameId: 0, result };
        state.afterProbe();
        return [frame];
      },
    },
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: chromeMock });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'chrome', old);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  return state;
}

function code(expected: string) {
  return (error: unknown) => error instanceof BrowserError && error.code === expected;
}

test('rejects non-web URLs, malformed input and user information before invoking Chrome', () => {
  for (const url of [
    'javascript:alert(1)', 'file:///tmp/a', 'chrome://settings', 'data:text/html,x', 'https:foo',
    'https://@example.com', 'https://a:b@example.com', 'https://example.com\\x', start + '\nfoo',
    'https:///example.com', 'https://', ' ' + start, start + 'x'.repeat(8192),
  ]) assert.throws(() => parsePageURL(url), code('INVALID_URL'));
  assert.equal(parsePageURL(start + '?a=@b').origin, origin);
});

test('active user tab can be read, never navigated, closed or adopted for back', async t => {
  const state = browser(t);
  state.tab.active = true;
  const grant = await grantTab(4, 'control');
  assert.equal(grant.owned, false);
  assert.deepEqual(await verifyTab(grant), grant);
  assert.deepEqual(state.injections, [{ tabId: 4, frameIds: [0] }, { tabId: 4, documentIds: ['doc-a'] }]);
  await assert.rejects(navigateTab(grant, next, [origin]), code('NOT_OWNED'));
  await assert.rejects(closeTab(grant), code('NOT_OWNED'));
  await assert.rejects(backTab(grant, [origin]), code('NOT_OWNED'));
  await assert.rejects(refreshOwned(grant), code('NOT_OWNED'));
  assert.deepEqual(state.updates, []);
  assert.deepEqual(state.removals, []);
});

test('pins the exact URL and top document, checks again after the probe', async t => {
  const state = browser(t);
  const grant = await grantTab(4, 'read');
  state.documentId = 'same-url-new-document';
  await assert.rejects(verifyTab(grant), code('TAB_CHANGED'));
  state.documentId = grant.documentId;
  state.tab.url += '#changed';
  await assert.rejects(verifyTab(grant), code('TAB_CHANGED'));
  state.tab.url = start;
  state.afterProbe = () => { state.tab.url = next; };
  await assert.rejects(verifyTab(grant), code('TAB_CHANGED'));
});

test('does not inject into unavailable tabs and sanitizes native errors', async t => {
  const state = browser(t);
  for (const key of ['frozen', 'incognito', 'discarded'] as const) {
    state.tab[key] = true;
    await assert.rejects(grantTab(4, 'read'), code('TAB_UNAVAILABLE'));
    state.tab[key] = false;
  }
  state.tab.pendingUrl = next;
  await assert.rejects(grantTab(4, 'read'), code('TAB_BUSY'));
  state.tab.pendingUrl = '';
  state.tab.url = '';
  await assert.rejects(grantTab(4, 'read'), code('PERMISSION_DENIED'));
  state.failGet = true;
  await assert.rejects(grantTab(4, 'read'), (e: unknown) =>
    code('TAB_UNAVAILABLE')(e) && !String(e).includes('private'));
  assert.deepEqual(state.injections, []);
});

test('open requires exact origin, Chrome host permission, normal window and no activation', async t => {
  const state = browser(t);
  await assert.rejects(openTab(start, ['https://site.example']), code('ORIGIN_DENIED'));
  await assert.rejects(openTab(start, ['*']), code('ORIGIN_DENIED'));
  state.permission = false;
  await assert.rejects(openTab(start, [origin]), code('PERMISSION_DENIED'));
  assert.deepEqual(state.origins, ['https://site.example/*']);
  state.permission = true;
  state.windowType = 'popup';
  await assert.rejects(openTab(start, [origin]), code('TAB_UNAVAILABLE'));
  assert.deepEqual(state.creations, []);
  state.windowType = 'normal';
  const grant = await openTab(start, [origin]);
  assert.deepEqual(state.creations, [{ windowId: state.tab.windowId, active: false, url: start }]);
  assert.deepEqual(state.groupNames, ['DreamBrowser']);
  assert.equal(grant.groupId, 9);
  assert.equal(grant.mode, 'control');
  assert.equal(grant.owned, true);
});

test('navigation and back preserve the handle, recheck permissions and never activate', async t => {
  const state = browser(t);
  const grant = await openTab(start, [origin]);
  await assert.rejects(backTab(grant, [origin]), code('NO_HISTORY'));
  const moved = await navigateTab(grant, next, [origin]);
  assert.equal(moved.id, grant.id);
  assert.notEqual(moved.documentId, grant.documentId);
  await assert.rejects(backTab(moved, []), code('ORIGIN_DENIED'));
  state.permission = false;
  await assert.rejects(backTab(moved, [origin]), code('PERMISSION_DENIED'));
  state.permission = true;
  const back = await backTab(moved, [origin]);
  assert.equal(back.url, start);
  assert.equal(back.id, grant.id);
  assert.deepEqual(back.history, []);
  assert.deepEqual(state.updates, [{ url: next }, { url: start }]);
  await closeTab(back);
  assert.deepEqual(state.removals, [4]);
});

test('watching an owned tab during load, click, navigation or back does not interrupt it', async t => {
  const state = browser(t);
  state.afterGroup = () => { state.tab.active = state.tab.highlighted = true; };
  const grant = await openTab(start,[origin]);
  const refreshed = await refreshOwned(grant);
  const moved = await navigateTab(refreshed,next,[origin]);
  const back = await backTab(moved,[origin]);
  assert.equal(back.id,grant.id);
  assert.deepEqual(state.updates,[{ url: next }, { url: start }]);
  assert.equal(state.tab.active,true);
  await assert.rejects(closeTab(back),code('TAB_ACTIVE'));
  assert.deepEqual(state.removals,[]);
});

test('early viewing keeps the newly opened page in place with a valid grant', async t => {
  const state = browser(t);
  state.tab.active = state.tab.highlighted = true;
  const grant = await openTab(start,[origin]);
  assert.equal(grant.groupId,-1);
  assert.deepEqual(state.groupNames,[]);
  assert.equal((await navigateTab(grant,next,[origin])).url,next);
  assert.deepEqual(state.removals,[]);
});

test('rejects read-only or moved targets and does not close watched or protected tabs', async t => {
  const state = browser(t);
  const grant = await openTab(start, [origin]);
  await assert.rejects(closeTab({ ...grant, mode: 'read' }), code('CONTROL_REQUIRED'));
  for (const key of ['active', 'highlighted', 'pinned'] as const) {
    state.tab[key] = true;
    await assert.rejects(closeTab(grant), code('TAB_ACTIVE'));
    state.tab[key] = false;
  }
  state.tab.splitViewId = 0;
  await assert.rejects(closeTab(grant), code('TAB_ACTIVE'));
  state.tab.splitViewId = -1;
  state.shared = true;
  await assert.rejects(navigateTab(grant, next, [origin]), code('TAB_CHANGED'));
  state.shared = false;
  state.tab.groupId++;
  await assert.rejects(closeTab(grant), code('TAB_CHANGED'));
  state.tab.groupId--;
  state.tab.windowId++;
  await assert.rejects(navigateTab(grant, next, [origin]), code('TAB_CHANGED'));
  state.tab.windowId--;
  state.afterProbe = () => { state.tab.active = true; };
  await assert.rejects(closeTab(grant), code('TAB_ACTIVE'));
  assert.deepEqual(state.removals, []);
  assert.deepEqual(state.updates, []);
});

test('redirects cannot acquire a grant or receive an injection', async t => {
  const state = browser(t);
  state.afterGroup = () => { state.tab.url = 'https://other.example/'; };
  await assert.rejects(openTab(start, [origin, 'https://other.example']), code('ORIGIN_DENIED'));
  assert.deepEqual(state.injections, []);
  assert.deepEqual(state.removals, []);
});

test('navigation waits for the committed document and rejects redirects before probing', async t => {
  const state = browser(t);
  const grant = await openTab(start, [origin]);
  state.onUpdate = () => {
    state.tab.url = start;
    state.tab.pendingUrl = next;
    setTimeout(() => {
      state.tab.url = 'https://other.example/';
      state.tab.pendingUrl = '';
    }, 5);
  };
  await assert.rejects(navigateTab(grant, next, [origin]), code('ORIGIN_DENIED'));
  assert.deepEqual(state.injections, [{ tabId: 4, frameIds: [0] }, { tabId: 4, documentIds: ['doc-a'] }]);
});

test('failed group naming cleans up only the untouched background tab', async t => {
  const state = browser(t);
  state.afterGroup = () => { throw new Error('tabGroups.update failed'); };
  await assert.rejects(openTab(start, [origin]), code('TAB_UNAVAILABLE'));
  assert.deepEqual(state.removals, [4]);
});

test('a same-origin click can refresh owned identity, a cross-origin one cannot', async t => {
  const state = browser(t);
  const grant = await openTab(start, [origin]);
  state.tab.url = next;
  state.documentId = 'doc-b';
  const refreshed = await refreshOwned(grant);
  assert.equal(refreshed.id, grant.id);
  assert.equal(refreshed.documentId, 'doc-b');
  assert.deepEqual(refreshed.history, [start]);
  state.tab.url = 'https://other.example/';
  await assert.rejects(refreshOwned(refreshed), code('ORIGIN_DENIED'));
  assert.equal(state.injections.length, 2);
});

test('cancels before opening and while waiting, without closing a user-activated page', async t => {
  const state = browser(t);
  const controller = new AbortController();
  const aborted = { name: 'AbortError' };
  await assert.rejects(openTab(start, [origin], AbortSignal.abort()), aborted);
  assert.deepEqual(state.creations, []);
  state.afterGroup = () => {
    state.tab.status = 'loading';
    setTimeout(() => { state.tab.active = true; controller.abort(); }, 5);
  };
  await assert.rejects(openTab(start, [origin], controller.signal), aborted);
  assert.deepEqual(state.injections, []);
  assert.deepEqual(state.removals, []);
});
