import { BrowserError, type Args, type Grant, type Result, type SiteScope } from '../shared/types.js';

const maxBytes = 6 * 1024 * 1024;
const maxText = 6_000_000;
const cursorPattern = /^(0|[1-9]\d{0,6})_[a-f0-9]{32}$/;
const imagePattern = /^i_(0|[1-9]\d{0,3})_[a-f0-9]{32}$/;
const options = new Map([
  ['browser_read', ['cursor', 'limit']], ['browser_find', ['text']],
  ['browser_links', []], ['browser_images', []], ['browser_image', ['ref']],
]);

interface PageRequest {
  url: string;
  linksOnly: boolean;
  imagesOnly: boolean;
  imageIndex: number | null;
  maxText: number;
  maxBytes: number;
}
interface PageImage {
  alt: string;
  url?: string;
  // Private fields never cross the native messaging boundary.
  identity: string;
  resource?: string;
}
interface Page {
  title: string;
  url: string;
  markdown: string;
  images: PageImage[];
  links: {text: string; url: string}[];
  warnings: string[];
  truncated: boolean;
  pixels?: string;
  tooLarge?: boolean;
}

// Chrome serializes this function. Keep it self-contained and in the isolated world.
function readDocument(request: PageRequest): Page | {error: string} {
  if (location.href !== request.url || !/^https?:$/.test(location.protocol)) return {error: 'PAGE_CHANGED'};
  const warnings = new Set<string>();
  const links: Page['links'] = [];
  const images: PageImage[] = [];
  let truncated = false;
  let pixels: string | undefined;
  let tooLarge = false;

  function parse(raw: string): URL | undefined {
    if (!raw || raw.length > 4096) return;
    try {
      const u = new URL(raw, document.baseURI);
      if (/^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 4096) return u;
    } catch { /* Ignore invalid page markup. */ }
  }
  function publicUrl(u: URL | undefined): string {
    return u ? u.origin + u.pathname : '';
  }
  function clean(s: string): string {
    // NUL is reserved for internal image placeholders.
    return s.replace(/\0/g, '\ufffd').replace(/https?:\/\/[^\s<>"']+/gi,
      raw => /[?#@]/.test(raw) ? publicUrl(parse(raw)) || '[链接已隐藏]' : raw)
      .replace(/([?&](?:token|access_token|auth|key|api_key|signature|password|code|session(?:id)?)=)[^\s&#<>"']+/gi, '$1[已隐藏]');
  }
  function label(s: string, limit = 500): string {
    return clean(s).replace(/\s+/g, ' ').trim().slice(0, limit);
  }
  function hidden(el: Element): boolean {
    if (el.matches('[hidden], [inert], [aria-hidden="true"]')) return true;
    const style = getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden' || style.contentVisibility === 'hidden' ||
      (style.opacity === '0' && el.localName !== 'img');
  }
  function excluded(el: Element): boolean {
    return el.matches('[contenteditable]:not([contenteditable="false"]), [role="textbox"]') || hidden(el);
  }
  const challenge = /captcha|人机验证|安全验证|滑动验证|验证码|请完成验证|verify (?:that )?you are human|one.time.code|\botp\b/i;
  const challengeNodes = document.querySelectorAll(
    'input, iframe, #challenge-running, #challenge-form, form[action*="/captcha"], [id*="captcha" i], [class*="captcha" i]'
  );
  if (/\/(?:login|signin|sign-in|oauth2?|captcha|challenge)(?:[/.]|$)/i.test(location.pathname)
      || challenge.test(document.title) || /^(?:just a moment|security check|请登录|登录|sign in|log in)/i.test(document.title.trim())
      || Array.from(challengeNodes).some(el => {
        if (!el.matches('input[type="password" i], input[autocomplete="username"], input[autocomplete^="cc-"], #challenge-running, #challenge-form')
            && !['id', 'class', 'name', 'title', 'placeholder', 'aria-label', 'autocomplete', 'src', 'action']
              .some(attr => challenge.test(el.getAttribute(attr) || ''))) return false;
        for (let p: Element | null = el; p; p = p.parentElement) if (hidden(p)) return false;
        return true;
      })) return {error: 'USER_ACTION_REQUIRED'};

  const articles = document.querySelectorAll('article');
  const root = request.linksOnly ? document.body : (
    document.querySelector('[itemprop="articleBody"], .Post-RichText, .article-content, #article_content')
    ?? (articles.length === 1 ? articles[0] : null)
    ?? document.querySelector('main, [role="main"]') ?? document.body
  );
  if (!root) return {error: 'NO_CONTENT'};
  for (let parent = root.parentElement; parent; parent = parent.parentElement) {
    if (excluded(parent) || parent.localName === 'form') return {error: 'NO_CONTENT'};
  }

  // Prefer author-supplied TeX. Some MathJax renderers only retain assistive MathML.
  function mathML(el: Element, depth = 0): string {
    if (depth > 48) return '';
    const parts = Array.from(el.children, child => mathML(child, depth + 1));
    const [a = '', b = '', c = ''] = parts;
    switch (el.localName) {
      case 'semantics': return a;
      case 'mfrac': return '\\frac{' + a + '}{' + b + '}';
      case 'msqrt': return '\\sqrt{' + parts.join('') + '}';
      case 'mroot': return '\\sqrt[' + b + ']{' + a + '}';
      case 'msup': return '{' + a + '}^{' + b + '}';
      case 'msub': return '{' + a + '}_{' + b + '}';
      case 'msubsup': return '{' + a + '}_{' + b + '}^{' + c + '}';
      case 'mtext': return '\\text{' + el.textContent + '}';
      default: return parts.length ? parts.join('') : (el.textContent ?? '').trim();
    }
  }
  function formula(el: Element): string | undefined {
    const script = el.matches('script[type^="math/tex"]');
    if (!script && !el.matches('math, .katex, .katex-display, mjx-container, [data-tex], [data-latex], img.ztext-math, img.math')) return;
    const math = el.localName === 'math' ? el : el.querySelector('math');
    const tex = el.getAttribute('data-tex') || el.getAttribute('data-latex')
      || el.querySelector('annotation[encoding*="tex" i]')?.textContent
      || (script ? el.textContent : el.getAttribute('alt') || el.getAttribute('aria-label'))
      || (math && mathML(math));
    if (!tex?.trim()) {
      warnings.add('部分公式缺少可读的数学源码。');
      return;
    }
    const display = el.matches('.katex-display, [display="block"], [display="true"], [type*="mode=display"]');
    return display ? '\n\n$$\n' + clean(tex.trim()) + '\n$$\n\n' : '$' + clean(tex.trim()) + '$';
  }

  function image(el: HTMLImageElement | HTMLCanvasElement): string {
    if (images.length >= 1000) {
      warnings.add('已达到 1000 张配图上限，其余图片未提取。');
      return '';
    }
    const index = images.length;
    const img = el.localName === 'img' ? el as HTMLImageElement : undefined;
    const alt = label(img?.alt || el.getAttribute('aria-label') || el.title, 300)
      .replace(/[\[\]<>\x60\\]/g, s => String.fromCharCode(s.charCodeAt(0) + 0xfee0));
    const current = img?.currentSrc || img?.getAttribute('src') || '';
    const deferred = img && ['data-original', 'data-actualsrc', 'data-src', 'data-lazy-src']
      .map(key => parse(img.getAttribute(key) || '')).find(Boolean);
    const source = parse(current);
    const pending = img && (!img.complete || !img.naturalWidth
      || (deferred && (!source || img.naturalWidth <= 2)));
    const u = (pending && deferred) || source;
    if (pending) warnings.add('有配图尚未加载。未自动滚动页面，可在页面加载后重读。');
    if (u && u.origin !== location.origin) warnings.add('跨域配图可能需要额外的来源授权才能保存。');
    const identity = [el.localName, u?.href, current.length, current.slice(0, 2048), current.slice(-128),
      img ? '' : el.width + 'x' + el.height].join('\n');
    images.push({alt, url: publicUrl(u) || undefined, identity,
      resource: index === request.imageIndex && u && !/[?#]/.test(u.href) ? u.href : undefined});

    if (request.imageIndex === index && !pending) {
      const w = img ? img.naturalWidth : el.width;
      const h = img ? img.naturalHeight : el.height;
      if (w > 8192 || h > 8192 || w * h > 12_000_000) tooLarge = true;
      else if (w && h) {
        // Drawing onto a detached canvas never scrolls, focuses, or mutates the page.
        try {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(el, 0, 0);
            const png = canvas.toDataURL('image/png');
            if (png.length > 22 + request.maxBytes * 4 / 3) tooLarge = true;
            else if (png.startsWith('data:image/png;base64,')) pixels = png.slice(22);
          }
        } catch { /* A tainted canvas is unreadable. Check the authorized origin in the worker. */ }
      }
    }
    return '\0i' + index + '\0';
  }

  let budget = request.maxText;
  let nodes = 0;
  function visit(node: Node, depth: number, verbatim = false): string {
    if (++nodes > 150_000 || depth > 120 || budget < 0) throw new RangeError();
    if (node.nodeType === 3) {
      if (request.imagesOnly) return '';
      const value = node.nodeValue ?? '';
      budget -= value.length;
      if (budget < 0) throw new RangeError();
      const text = clean(value);
      return verbatim ? text : text.replace(/\s+/g, ' ').replace(/[\\\x60\[\]<>]/g, '\\$&');
    }
    if (node.nodeType !== 1) return '';
    const el = node as Element;
    const tag = el.localName;
    // Avoid reading the full text or checking computed styles on every paragraph
    // when an archive asks for individual illustrations.
    if (request.imagesOnly && tag !== 'img' && tag !== 'canvas' && !el.querySelector('img,canvas')) return '';
    if (tag === 'script') return !verbatim && el.matches('script[type^="math/tex"]') ? formula(el) || '' : '';
    if (/^(?:style|noscript|template|input|textarea|select|button|form|object|embed|audio|video)$/.test(tag)) return '';
    if (!request.linksOnly && /^(?:nav|footer|aside)$/.test(tag)) return '';
    if (el.matches('.MathJax_Preview, .MathJax, .MathJax_Display, .line-numbers-rows, .hljs-ln-numbers') || excluded(el)) return '';
    if (tag === 'iframe') {
      warnings.add('嵌入的子页面未读取。');
      return '';
    }
    if (tag === 'br') return '\n';
    if (!verbatim && !request.linksOnly) {
      const math = formula(el);
      if (math !== undefined) return math;
      if (tag === 'img' || tag === 'canvas') return image(el as HTMLImageElement | HTMLCanvasElement);
    }
    const code = tag === 'pre' || tag === 'code';
    const parts: string[] = [];
    for (const child of el.childNodes) {
      let part = visit(child, depth + 1, verbatim || code);
      if (!part) continue;
      if (!verbatim && !code && parts.at(-1)?.endsWith('\n\n')) {
        if (part === ' ') continue;
        if (part.startsWith('\n\n')) part = part.slice(2);
      }
      parts.push(part);
    }
    if (request.imagesOnly) return '';
    const body = parts.join('');
    if (verbatim) return body;
    const text = body.trim();
    if (tag === 'a') {
      const url = publicUrl(parse(el.getAttribute('href') || ''));
      if (!url) return body;
      if (request.linksOnly) {
        if (links.length < 1000) links.push({text: label(text || el.getAttribute('aria-label') || el.querySelector('img')?.alt || ''), url});
        else truncated = true;
      }
      return text ? '[' + text + '](' + url.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')' : '';
    }
    if (request.linksOnly) return body;
    if (code) {
      const longest = (body.match(/\x60+/g) || []).reduce((n, s) => Math.max(n, s.length), 0);
      const fence = '\x60'.repeat(Math.max(tag === 'pre' ? 3 : 1, longest + 1));
      if (tag === 'pre') {
        const classes = [el.className, el.querySelector('code')?.className].join(' ');
        const lang = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]{1,40})(?=\s|$)/.exec(classes)?.[1] || '';
        return '\n\n' + fence + lang + '\n' + body + (body.endsWith('\n') ? '' : '\n') + fence + '\n\n';
      }
      const pad = /^\x60|\x60$/.test(body) ? ' ' : '';
      return fence + pad + body + pad + fence;
    }
    if (!text) return body;
    if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text + '\n\n';
    if (tag === 'li') return '\n' + (el.parentElement?.localName === 'ol' ? '1. ' : '- ') + text;
    if (tag === 'blockquote') return '\n\n> ' + text.replace(/\n/g, '\n> ') + '\n\n';
    if (tag === 'strong' || tag === 'b') return '**' + text + '**';
    if (tag === 'em' || tag === 'i') return '*' + text + '*';
    if (tag === 'td' || tag === 'th') return text + '\t';
    if (tag === 'tr') return text + '\n';
    if (/^(?:p|section|article|figure|figcaption|div|table|ul|ol|main|details|summary|dl|dt|dd)$/.test(tag)) {
      return '\n\n' + text + '\n\n';
    }
    return body;
  }
  try {
    const markdown = visit(root, 0).trim();
    if (markdown.length > request.maxText) return {error: 'ARTICLE_TOO_LARGE'};
    if (root.querySelector('[aria-busy="true"], [data-virtualized], .virtual-list, .infinite-scroll, .RichContent.is-collapsed')) {
      warnings.add('页面可能还有未加载或折叠的正文。仅读取当前文档，未自动展开或滚动。');
    }
    return {markdown: request.linksOnly ? '' : markdown, title: label(document.title),
      url: publicUrl(parse(location.href)) || location.origin, images, links: request.linksOnly ? links : [],
      truncated, warnings: [...warnings], pixels, tooLarge};
  } catch (err) {
    return {error: err instanceof RangeError ? 'ARTICLE_TOO_LARGE' : 'READ_FAILED'};
  }
}

const unavailable = () => new BrowserError('IMAGE_UNAVAILABLE', '配图未加载、受跨域限制或缺少来源授权。');
const oversized = () => new BrowserError('IMAGE_TOO_LARGE', '配图尺寸过大或文件超过 6 MiB。');

function validSignature(bytes: Uint8Array, mime: string): boolean {
  const starts = (...values: number[]) => values.every((value, i) => value === bytes[i]);
  const tag = (i: number, n: number) => String.fromCharCode(...bytes.subarray(i, i + n));
  switch (mime) {
    case 'image/png': return starts(137, 80, 78, 71, 13, 10, 26, 10) && tag(12, 4) === 'IHDR';
    case 'image/jpeg': return starts(255, 216, 255);
    case 'image/gif': return /^GIF8[79]a$/.test(tag(0, 6));
    case 'image/webp': return tag(0, 4) === 'RIFF' && tag(8, 4) === 'WEBP';
    default: return false;
  }
}

// Only a DOM image with a verified reference can reach this fallback. Never use
// the broader host permission pattern in place of the user's exact origin list.
async function fetchImage(resource: string | undefined, origins: SiteScope, signal: AbortSignal): Promise<Result> {
  if (!resource) throw unavailable();
  const u = new URL(resource);
  if ((origins !== 'all' && !origins.includes(u.origin)) || !/^https?:$/.test(u.protocol) || u.username || u.password
      || /[?#]/.test(resource) || !/\.(?:png|jpe?g|gif|webp)$/i.test(u.pathname)) throw unavailable();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, {once: true});
  try {
    signal.throwIfAborted();
    const host = u.protocol + '//' + u.hostname + '/*';
    if (!await chrome.permissions.contains({origins: [host]})) throw unavailable();
    signal.throwIfAborted();
    const response = await fetch(resource, {
      method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      cache: 'no-store', signal: controller.signal,
      headers: {Accept: 'image/png,image/jpeg,image/gif,image/webp'},
    });
    const mimeType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || !response.body || response.redirected || response.url !== resource
        || !mimeType || !/^image\/(?:png|jpeg|gif|webp)$/.test(mimeType)) throw unavailable();
    if (Number(response.headers.get('content-length')) > maxBytes) throw oversized();
    const reader = response.body.getReader();
    const bytes = new Uint8Array(maxBytes);
    let size = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) throw oversized();
      bytes.set(value, size);
      size += value.length;
    }
    signal.throwIfAborted();
    if (!validSignature(bytes.subarray(0, size), mimeType)) throw unavailable();
    const chunks: string[] = [];
    for (let i = 0; i < size; i += 24_576) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, Math.min(i + 24_576, size)))));
    }
    return {mimeType, data: chunks.join('')};
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof BrowserError) throw err;
    throw unavailable();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

async function fingerprint(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes, 0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

function validate(tool: string, grant: Grant, args: Args): void {
  const keys = options.get(tool);
  const invalid = () => new BrowserError('INVALID_ARGUMENT', '读取参数不正确，请检查页面、游标或图片引用。');
  if (!keys || !args || args.tab !== grant.id ||
      Object.keys(args).some(k => k !== 'tab' && k !== 'profileId' && !keys.includes(k))
      || (args.profileId !== undefined && typeof args.profileId !== 'string')) throw invalid();
  if (tool === 'browser_read') {
    if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !cursorPattern.test(args.cursor))) throw invalid();
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1000 || args.limit > 40000)) throw invalid();
  }
  if (tool === 'browser_find' && (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 512)) throw invalid();
  if (tool === 'browser_image' && (typeof args.ref !== 'string' || !imagePattern.test(args.ref))) throw invalid();
}

async function inspect(grant: Grant, request: PageRequest, signal: AbortSignal): Promise<Page> {
  const errors: Record<string, string> = {
    PAGE_CHANGED: '页面已变更，请重新授权后读取。',
    USER_ACTION_REQUIRED: '检测到登录、验证或敏感表单，请由用户接手。',
    NO_CONTENT: '没有可读取的正文。',
    ARTICLE_TOO_LARGE: '文档过大或层级过深，未返回截断的正文。',
    READ_FAILED: '无法在后台读取已授权的文档。',
  };
  let stop: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, {once: true});
  });
  try {
    const [frame] = await Promise.race([chrome.scripting.executeScript({
      target: {tabId: grant.tabId, documentIds: [grant.documentId]},
      world: 'ISOLATED', func: readDocument, args: [request],
    }), cancelled]);
    if (frame?.documentId !== grant.documentId || frame.frameId !== 0 || !frame.result) {
      throw new BrowserError('PAGE_CHANGED', errors.PAGE_CHANGED);
    }
    if ('error' in frame.result) {
      const code = frame.result.error;
      throw new BrowserError(code, errors[code] ?? errors.READ_FAILED);
    }
    return frame.result;
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof BrowserError) throw err;
    throw new BrowserError('READ_FAILED', errors.READ_FAILED);
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}

export async function extract(tool: string, grant: Grant, args: Args, signal: AbortSignal,
                              allowedOrigins: SiteScope = []): Promise<Result> {
  signal.throwIfAborted();
  validate(tool, grant, args);
  const imageIndex = tool === 'browser_image' ? Number(args.ref.split('_')[1]) : null;
  const page = await inspect(grant, {
    url: grant.url, linksOnly: tool === 'browser_links', imagesOnly: tool === 'browser_images' || imageIndex !== null,
    imageIndex, maxText, maxBytes,
  }, signal);
  signal.throwIfAborted();
  const {title, url, warnings} = page;
  if (tool === 'browser_links') return {links: page.links, truncated: page.truncated, warnings};

  const reference = async (img: PageImage, i: number) => 'i_' + i + '_' +
    await fingerprint(JSON.stringify([grant.id, grant.documentId, i, img.alt, img.identity]));
  if (imageIndex !== null) {
    const selected = page.images[imageIndex];
    if (!selected || await reference(selected, imageIndex) !== args.ref) {
      throw new BrowserError('STALE_IMAGE', '配图已变化，请重新获取图片列表。');
    }
    signal.throwIfAborted();
    if (page.tooLarge) throw oversized();
    if (page.pixels) return {mimeType: 'image/png', data: page.pixels};
    return fetchImage(selected.resource, allowedOrigins, signal);
  }
  const images = await Promise.all(page.images.map(async (img, i) => ({
    ref: await reference(img, i), alt: img.alt, ...(img.url ? {url: img.url} : {}),
  })));
  signal.throwIfAborted();
  if (tool === 'browser_images') return {images, warnings};

  const markdown = page.markdown.replace(/\0i(\d+)\0/g, (_, index) => {
    const {alt, ref} = images[Number(index)];
    return '![' + alt + '](dream-image:' + ref + ')';
  });
  if (!markdown) throw new BrowserError('NO_CONTENT', '没有可读取的正文。');
  if (markdown.length > maxText) throw new BrowserError('ARTICLE_TOO_LARGE', '正文超过 600 万字符。');
  const version = await fingerprint(JSON.stringify([grant.id, grant.documentId, title, url, markdown]));
  signal.throwIfAborted();
  const cursor = (offset: number) => offset + '_' + version;
  const safeBreak = (offset: number) => /[\udc00-\udfff]/.test(markdown.charAt(offset)) ? offset - 1 : offset;
  if (tool === 'browser_find') {
    const pattern = new RegExp(args.text.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&'), 'giu');
    const matches = [];
    for (const match of markdown.matchAll(pattern)) {
      if (matches.length >= 100) return {matches, truncated: true, warnings};
      const offset = match.index;
      const start = safeBreak(Math.max(0, offset - 120));
      matches.push({offset, context: markdown.slice(start, safeBreak(offset + match[0].length + 120)), cursor: cursor(start)});
    }
    return {matches, truncated: false, warnings};
  }
  const start = args.cursor ? Number(args.cursor.split('_')[0]) : 0;
  if (args.cursor && (args.cursor !== cursor(start) || start >= markdown.length || start !== safeBreak(start))) {
    throw new BrowserError('PAGE_CHANGED', '正文或文档已变化，请从头读取。');
  }
  const end = safeBreak(Math.min(markdown.length, start + (args.limit ?? 20_000)));
  return {title, url, markdown: markdown.slice(start, end), nextCursor: end < markdown.length ? cursor(end) : null, warnings};
}
