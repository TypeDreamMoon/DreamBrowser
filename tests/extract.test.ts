import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {extract} from '../extension/extract.js';
import {BrowserError, type Args, type Grant} from '../shared/types.js';

const grant: Grant = {
  id: 'test-tab', documentId: 'test-doc', tabId: 18, windowId: 4, mode: 'read',
  owned: false, title: 'test', origin: 'https://example.org', url: 'https://example.org/read?private=discard#skip',
};
const cdn = 'https://images.example.org';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const error = (code: string) => (e: unknown) => e instanceof BrowserError && e.code === code;

function fixture(t: TestContext, html: string, url = grant.url) {
  const dom = new JSDOM(html, {url});
  const {document, location} = dom.window;
  let frameDoc = grant.documentId;
  let calls = 0;
  const scripting = {
    async executeScript(injection: {func: Function; args: unknown[]; target: object; world: string}) {
      calls++;
      assert.deepEqual(injection.target, {tabId: grant.tabId, documentIds: [grant.documentId]});
      assert.equal(injection.world, 'ISOLATED');
      return [{documentId: frameDoc, frameId: 0, result: injection.func(...injection.args)}];
    },
  };
  // jsdom 26 has no style object on MathML elements.
  const getComputedStyle = (el: Element) => 'style' in el ? dom.window.getComputedStyle(el) : {};
  const permissions = {contains: async ({origins}: {origins: string[]}) => origins.length === 1 && origins[0] === cdn + '/*'};
  const globals = {chrome: {scripting, permissions}, document, location, getComputedStyle};
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {value, configurable: true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.after(() => dom.window.close());
  const controller = new AbortController();
  const call = (tool: string, args: Args = {}, origins: string[] = []) =>
    extract('browser_' + tool, {...grant, url}, {tab: grant.id, ...args}, controller.signal, origins);
  return {call, document, controller, scripting, permissions, calls: () => calls, changeFrame: () => { frameDoc = 'different' }};
}

test('article Markdown preserves highlighted code, nested fences, TeX, MathML and image order', async t => {
  const {call} = fixture(t, '<title>渲染笔记</title><nav>menu</nav><article><h1>光照</h1>' +
    '<p>漫反射 <code>dot(N,L)</code><br>计算</p>' +
    '<pre><code class="language-hlsl"><span>float</span> x = a &lt; b;\n  // \x60\x60\x60\n</code></pre>' +
    '<span class="katex"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math><span>DUPLICATE</span></span>' +
    '<script type="math/tex; mode=display">\\frac{1}{2}</script>' +
    '<math><msup><mi>y</mi><mn>2</mn></msup></math><img class="ztext-math" data-tex="L_o" alt="fallback">' +
    '<figure><img data-original="/albedo.png?private=discard" alt="材质 [A]"><figcaption>图例</figcaption></figure>' +
    '<canvas aria-label="深度"></canvas></article><footer>other</footer>');
  const {markdown, title, nextCursor, url, warnings} = await call('read');
  const {images} = await call('images');
  assert.equal(title, '渲染笔记');
  assert.equal(url, 'https://example.org/read');
  assert.equal(nextCursor, null);
  assert.match(markdown, /^# 光照/);
  assert.ok(markdown.includes('漫反射 \x60dot(N,L)\x60\n计算'));
  assert.ok(markdown.includes('\x60\x60\x60\x60hlsl\nfloat x = a < b;\n  // \x60\x60\x60\n\x60\x60\x60\x60'));
  assert.ok(markdown.includes('$x^2$'));
  assert.ok(markdown.includes('$$\n\\frac{1}{2}\n$$'));
  assert.ok(markdown.includes('$' + '{y}^{2}$'));
  assert.ok(markdown.includes('$L_o$'));
  assert.doesNotMatch(markdown, /DUPLICATE|menu|other|discard/);
  assert.equal(images.length, 2);
  assert.equal(images[0].url, 'https://example.org/albedo.png');
  assert.ok(markdown.includes('![材质 ［A］](dream-image:' + images[0].ref + ')'));
  assert.ok(markdown.indexOf(images[0].ref) < markdown.indexOf('图例'));
  assert.ok(markdown.indexOf('图例') < markdown.indexOf(images[1].ref));
  assert.match(warnings.join(' '), /未加载/);
});

test('cursor roundtrip keeps surrogate pairs and rejects changed DOM', async t => {
  const text = '文'.repeat(999) + '🌍' + '段落 '.repeat(1000) + 'end';
  const {call, document} = fixture(t, '<article><p>' + text + '</p></article>');
  const first = await call('read', {limit: 1000});
  assert.equal(first.markdown.length, 999);
  let joined = first.markdown;
  let cursor = first.nextCursor;
  while (cursor) {
    const page = await call('read', {cursor, limit: 1000});
    assert.ok(page.markdown.length <= 1000 && page.markdown.length > 0);
    joined += page.markdown;
    cursor = page.nextCursor;
  }
  assert.equal(joined, text);
  document.querySelector('p')!.append('改');
  await assert.rejects(call('read', {cursor: first.nextCursor}), error('PAGE_CHANGED'));
});

test('find is literal, bounded and returns readable contexts', async t => {
  const {call} = fixture(t, '<article>' + 'a'.repeat(1277) + 'f(x) + $.*^' + ' z '.repeat(150) + '</article>');
  const {matches} = await call('find', {text: 'F(x) + $.*^'});
  assert.equal(matches.length, 1);
  assert.equal(matches[0].offset, 1277);
  assert.ok((await call('read', {cursor: matches[0].cursor})).markdown.startsWith(matches[0].context));
  const many = await call('find', {text: 'z'});
  assert.equal(many.matches.length, 100);
  assert.equal(many.truncated, true);
});

test('skip private fields and strip credentials, query strings and fragments from links', async t => {
  const {call} = fixture(t, '<article><script>secret</script><input value="secret"><textarea>secret</textarea>' +
    '<div hidden>secret</div><div style="display:none">secret</div><div contenteditable>secret</div>' +
    '<a href="javascript:void(0)">bad</a><a href="https://private:secret@example.org/path">user</a>' +
    '<a href="/path?secret#account">https://example.org/path?secret</a><iframe src="/path"></iframe>' +
    '<p>/relative?token=secret</p><script data-tex="secret">ignored</script></article>');
  const read = await call('read');
  assert.doesNotMatch(JSON.stringify(read), /secret|javascript:|private|discard/);
  assert.match(read.warnings.join(' '), /子页面/);
  assert.deepEqual((await call('links')).links, [{text: 'https://example.org/path', url: 'https://example.org/path'}]);
});

test('canvas output stays local and requires no image source grants', async t => {
  const {call, document} = fixture(t, '<article><img src="/local.png"></article>');
  Object.defineProperties(document.images[0], {complete: {value: true}, naturalWidth: {value: 50}, naturalHeight: {value: 40}});
  const proto = document.defaultView!.HTMLCanvasElement.prototype;
  Object.defineProperty(proto, 'getContext', {value: () => ({drawImage() {}})});
  Object.defineProperty(proto, 'toDataURL', {value: () => 'data:image/png;base64,' + png});
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  const {ref} = (await call('images')).images[0];
  assert.deepEqual(await call('image', {ref}), {mimeType: 'image/png', data: png});
  assert.equal(mock.mock.callCount(), 0);
});

test('lazy images require exact origin and matching DOM reference, never fetch signed or non-raster URLs', async t => {
  const {call, document} = fixture(t, '<article><img loading="lazy" data-src="' + cdn + '/a.png">' +
    '<img src="' + cdn + '/a.png?signature=discard"><img src="' + cdn + '/b.svg"></article>');
  const mock = t.mock.method(globalThis, 'fetch', async (url: string) => {
    const response = new Response(Buffer.from(png, 'base64'), {headers: {'content-type': 'image/png'}});
    Object.defineProperty(response, 'url', {value: url});
    return response;
  });
  const {images} = await call('images');
  assert.doesNotMatch(JSON.stringify(images), /discard|resource|identity/);
  const {ref} = images[0];
  await assert.rejects(call('image', {ref}, [cdn + '.another']), error('IMAGE_UNAVAILABLE'));
  for (const image of images.slice(1)) await assert.rejects(call('image', {ref: image.ref}, [cdn]), error('IMAGE_UNAVAILABLE'));
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual(await call('image', {ref}, [cdn]), {mimeType: 'image/png', data: png});
  const [url, init] = mock.mock.calls[0].arguments;
  assert.equal(url, cdn + '/a.png');
  assert.equal(init?.credentials, 'omit');
  assert.equal(init?.referrerPolicy, 'no-referrer');
  assert.equal(init?.redirect, 'error');
  document.images[0].setAttribute('data-src', cdn + '/b.png');
  await assert.rejects(call('image', {ref}, [cdn]), error('STALE_IMAGE'));
  assert.equal(mock.mock.callCount(), 1);
});

test('reject non-images, redirects and oversized downloads', async t => {
  const {call} = fixture(t, '<article><img src="' + cdn + '/a.png"></article>');
  const {ref} = (await call('images')).images[0];
  let size = 30;
  let redirected = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const response = new Response('not PNG', {headers: {'content-type': 'image/png', 'content-length': String(size)}});
    Object.defineProperties(response, {url: {value: url}, redirected: {value: redirected}});
    return response;
  });
  await assert.rejects(call('image', {ref}, [cdn]), error('IMAGE_UNAVAILABLE'));
  size = 7 * 1024 * 1024;
  await assert.rejects(call('image', {ref}, [cdn]), error('IMAGE_TOO_LARGE'));
  redirected = true;
  await assert.rejects(call('image', {ref}, [cdn]), error('IMAGE_UNAVAILABLE'));
});

test('revoked browser permission blocks network even if the origin is still in the session', async t => {
  const {call, permissions} = fixture(t, '<article><img src="' + cdn + '/a.png"></article>');
  const {ref} = (await call('images')).images[0];
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  permissions.contains = async () => false;
  await assert.rejects(call('image', {ref}, [cdn]), error('IMAGE_UNAVAILABLE'));
  assert.equal(mock.mock.callCount(), 0);
});

test('cancel an authorized anonymous image fetch in progress', async t => {
  const {call, controller} = fixture(t, '<article><img src="' + cdn + '/a.png"></article>');
  const {ref} = (await call('images')).images[0];
  let aborted = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener('abort', () => { aborted = true; reject(init.signal!.reason); }, {once: true});
      controller.abort();
    });
  });
  await assert.rejects(call('image', {ref}, [cdn]), {name: 'AbortError'});
  assert.equal(aborted, true);
});

test('reject invalid parameters before script injection and fail closed on stale frames or challenge', async t => {
  const {call, calls, changeFrame} = fixture(t, '<form id="challenge-form">captcha</form>');
  for (const args of [{limit: 999}, {limit: 40001}, {cursor: 'abc'}, {tab: 'other'}, {url: cdn}]) {
    await assert.rejects(call('read', args), error('INVALID_ARGUMENT'));
  }
  await assert.rejects(call('image', {ref: cdn}), error('INVALID_ARGUMENT'));
  await assert.rejects(call('find', {text: ' '}), error('INVALID_ARGUMENT'));
  assert.equal(calls(), 0);
  await assert.rejects(call('read'), error('USER_ACTION_REQUIRED'));
  changeFrame();
  await assert.rejects(call('read'), error('PAGE_CHANGED'));
});

test('login paths, visible password fields and CAPTCHA prompts require user handoff for all readers', async t => {
  const {call, document} = fixture(t, '<article>Public</article><form hidden><input type="password"></form>');
  assert.equal((await call('read')).markdown, 'Public');
  document.forms[0].hidden = false;
  for (const tool of ['read', 'images', 'links', 'find']) {
    await assert.rejects(call(tool, tool === 'find' ? {text: 'Public'} : {}), error('USER_ACTION_REQUIRED'));
  }
  document.forms[0].innerHTML = '<input autocomplete="one-time-code">';
  await assert.rejects(call('read'), error('USER_ACTION_REQUIRED'));
  document.forms[0].innerHTML = '<iframe src="/recaptcha"></iframe>';
  await assert.rejects(call('read'), error('USER_ACTION_REQUIRED'));
});

test('login page without rendered form requires handoff', async t => {
  const {call} = fixture(t, '<article>Waiting</article>', grant.origin + '/login.html');
  await assert.rejects(call('read'), error('USER_ACTION_REQUIRED'));
});

test('cancelling pending document injection stops the request without further calls', async t => {
  const {call, controller, scripting} = fixture(t, '<article>test</article>');
  const mock = t.mock.method(scripting, 'executeScript', () => new Promise(() => {}));
  const read = call('read');
  controller.abort();
  await assert.rejects(read, {name: 'AbortError'});
  await assert.rejects(call('images'), {name: 'AbortError'});
  assert.equal(mock.mock.callCount(), 1);
});
