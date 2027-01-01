import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative } from 'node:path'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { BrowserError, type Args, type Dispatch, type Result } from '../shared/types.js'

const maxImage = 6 * 1024 * 1024
const maxAssets = 128 * 1024 * 1024
const refPattern = /^[a-zA-Z0-9_-]{1,128}$/
const unsafePath = () => new BrowserError('UNSAFE_PATH', '请检查研究目录，禁止路径穿越、设备名和目录链接。')

export function isValidFolder(name: string): boolean {
  return typeof name === 'string' && name.length > 0 && name.length <= 64 &&
    name.trim() === name && !name.endsWith('.') &&
    !/[<>:"/\\|?*\x00-\x1f\x7f\p{Cs}]/u.test(name) &&
    !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)
}

export function researchDirectory(folder?: string, selected?: string): string {
  const root = selected || process.env.DREAMBROWSER_RESEARCH_DIR
  if (!root) throw new BrowserError('EXPORT_DIRECTORY_REQUIRED', '尚未选择导出目录。请在 DreamBrowser 的「设置 → 常规」中保存目录，再开启导出。')
  if (!isAbsolute(root) || root.startsWith('//') || root.startsWith('\\\\') ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(root)) ||
      root.slice(parse(root).root.length).split(/[\\/]/).some(part =>
        part && (part === '.' || part.endsWith('.') || part.endsWith(' ') || /[:\x00-\x1f]/.test(part))) ||
      (folder !== undefined && !isValidFolder(folder))) throw unsafePath()
  return folder ? join(root, folder) : join(root)
}

async function verifyDirectory(path: string) {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path, await realpath(path)) !== '') {
    throw unsafePath()
  }
  return stat
}

// Check every existing ancestor before creating a child, including the configured root.
export async function ensureDirectory(path: string) {
  const base = parse(path).root
  let current = base
  await verifyDirectory(base)
  for (const part of path.slice(base.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part)
    try {
      await mkdir(current, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    await verifyDirectory(current)
  }
}

type Payload = Map<string, Buffer>
type ArchiveFiles = ReadonlyMap<string, Buffer | AsyncIterable<Buffer>>
type ReadTool = (tool: string, args?: Args) => Promise<Result>

// Names in the payload are generated locally. Open exclusively and publish the
// manifest last. Rollback only touches entries we created in the same directory.
export async function writeArchive(folder: string | undefined, kind: 'article'|'image'|'video', files: ArchiveFiles,
                                   signal: AbortSignal, check: () => Promise<void>, selected?: string) {
  const parent = researchDirectory(folder,selected)
  const directory = join(parent, new Date().toISOString().slice(0, 10) + '-' + kind + '-' + randomUUID())
  const written: string[] = []
  const dirs = new Map<string, { ino: bigint, dev: bigint }>()
  async function assertOwned(path: string) {
    const expected = dirs.get(path)
    const current = await verifyDirectory(path)
    if (!expected || expected.ino !== current.ino || expected.dev !== current.dev) throw unsafePath()
  }
  async function create(path: string) {
    await mkdir(path, { mode: 0o700 })
    dirs.set(path, await verifyDirectory(path))
  }
  try {
    await ensureDirectory(parent)
    signal.throwIfAborted()
    await create(directory)
    for (const [name, bytes] of files) {
      signal.throwIfAborted()
      if (!/^(?:(?:code|assets)\/)?[a-z0-9_-]+\.[a-z0-9]+$/.test(name)) throw unsafePath()
      if (name === 'manifest.json') await check()
      const path = join(directory, name)
      const dir = dirname(path)
      if (!dirs.has(dir)) {
        await assertOwned(directory)
        await create(dir)
      }
      await assertOwned(dir)
      const file = await open(path, 'wx', 0o600)
      written.push(path)
      try {
        await file.writeFile(bytes, { signal })
      } finally {
        await file.close()
      }
    }
    signal.throwIfAborted()
    return directory
  } catch (error) {
    try {
      for (const path of written.reverse()) {
        await assertOwned(dirname(path))
        await unlink(path)
      }
      for (const dir of [...dirs.keys()].reverse()) {
        await assertOwned(dir)
        await rmdir(dir)
      }
    } catch {
      throw new BrowserError('ARCHIVE_CLEANUP_FAILED', '导出中断，未能清理全部临时内容。请检查研究目录。')
    }
    signal.throwIfAborted()
    if (error instanceof BrowserError) throw error
    throw new BrowserError('ARCHIVE_WRITE_FAILED', '无法写入研究目录，请检查磁盘空间和权限。')
  }
}

export function decodeImage({ data, mimeType }: Result) {
  const invalid = () => new BrowserError('IMAGE_INVALID', '图片数据无效或格式不受支持。')
  if (typeof data !== 'string' || data.length > Math.ceil(maxImage / 3) * 4) throw invalid()
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length < 12 || bytes.toString('base64') !== data) throw invalid()
  const starts = (value: string, offset = 0) => bytes.subarray(offset, offset + value.length).toString('latin1') === value
  let ext: string
  if (mimeType === 'image/png' && starts('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') &&
      starts('\x00\x00\x00\x00IEND\xaeB\x60\x82', bytes.length - 12)) ext = 'png'
  else if (mimeType === 'image/jpeg' && starts('\xff\xd8\xff') && starts('\xff\xd9', bytes.length - 2)) ext = 'jpg'
  else if (mimeType === 'image/gif' && (starts('GIF87a') || starts('GIF89a')) && bytes.at(-1) === 0x3b) ext = 'gif'
  else if (mimeType === 'image/webp' && starts('RIFF') && bytes.readUInt32LE(4) === bytes.length - 8 &&
           starts('WEBP', 8) && ['VP8 ', 'VP8L', 'VP8X'].some(marker => starts(marker, 12))) ext = 'webp'
  else throw invalid()
  return { bytes, mimeType: mimeType as string, ext }
}

function sourceURL(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new BrowserError('INVALID_ARTICLE', '正文来源地址无效。') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new BrowserError('INVALID_ARTICLE', '正文来源地址无效。')
  return url.origin + url.pathname
}

function appendWarnings(set: Set<string>, result: Result) {
  if (Array.isArray(result.warnings)) {
    for (const warning of result.warnings) {
      if (typeof warning === 'string' && set.size < 100) set.add(warning.slice(0, 500))
    }
  }
}

async function readArticle(read: ReadTool, warnings: Set<string>) {
  const cursors = new Set<string>()
  const chunks: string[] = []
  let title = '', url = '', length = 0, cursor: string | null = null
  do {
    const part = await read('browser_read', { limit: 40000, ...(cursor ? { cursor } : {}) })
    if (typeof part.markdown !== 'string' || typeof part.title !== 'string' || typeof part.url !== 'string' ||
        part.title.length > 16384 || part.url.length > 65536) {
      throw new BrowserError('INVALID_ARTICLE', '正文分段数据无效。')
    }
    if (chunks.length && (title !== part.title || url !== part.url)) {
      throw new BrowserError('ARTICLE_CHANGED', '读取期间来源发生变化，请重新读取。')
    }
    title = part.title
    url = part.url
    length += part.markdown.length
    if (length > 6_000_000 || chunks.length >= 256) throw new BrowserError('ARTICLE_TOO_LARGE', '正文超过归档上限。')
    chunks.push(part.markdown)
    appendWarnings(warnings, part)
    cursor = part.nextCursor
    if (cursor !== null) {
      if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || cursors.has(cursor)) {
        throw new BrowserError('INVALID_CURSOR', '正文分段游标无效或重复。')
      }
      cursors.add(cursor)
    }
  } while (cursor !== null)
  return { title, url: sourceURL(url), markdown: chunks.join('') }
}

function add(files: Payload, path: string, bytes: Buffer) {
  files.set(path, bytes)
  return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

type Picture = { ref: string, start: number, end: number, alt: string }
const indexName = (index: number) => String(index).padStart(4, '0')

// Use source offsets instead of reserializing the AST. This preserves TeX,
// whitespace, code examples and literal image syntax in inline code.
function scan(markdown: string, files: Payload) {
  const code: Array<{ language: string, line?: number } & ReturnType<typeof add>> = []
  const pictures: Picture[] = []
  let root
  try { root = fromMarkdown(markdown) } catch { throw new BrowserError('INVALID_ARTICLE', '无法解析正文。') }
  const stack: import('mdast').RootContent[] = [...root.children].reverse()
  while (stack.length) {
    const node = stack.pop()!
    if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; --i) stack.push(node.children[i])
    } else if (node.type === 'code') {
      if (code.length >= 1000) throw new BrowserError('TOO_MANY_BLOCKS', '代码块数量超过归档上限。')
      // Always use an inert text extension, even for executable snippets.
      const path = 'code/' + indexName(code.length + 1) + '.txt'
      code.push({ language: node.lang?.slice(0, 40) ?? '', line: node.position?.start.line,
        ...add(files, path, Buffer.from(node.value)) })
    } else if (node.type === 'image' && node.url.startsWith('dream-image:')) {
      const ref = node.url.slice('dream-image:'.length)
      const start = node.position?.start.offset, end = node.position?.end.offset
      if (start === undefined || end === undefined || !refPattern.test(ref) || pictures.length >= 1000) {
        throw new BrowserError('INVALID_ARTICLE', '正文配图引用无效或过多。')
      }
      pictures.push({ ref, start, end, alt: node.alt ?? '' })
    }
  }
  return { code, pictures }
}

type ImageRecord = { ref: string, reason?: string, path?: string, bytes?: number, sha256?: string, mimeType?: string }
const recoverable = new Set(['IMAGE_UNAVAILABLE', 'IMAGE_TOO_LARGE', 'IMAGE_INVALID', 'STALE_IMAGE'])

export async function archive(tool: string, args: Args, dispatch: Dispatch, signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted()
  const single = tool === 'browser_save_image'
  if ((!single && tool !== 'browser_save_article') || typeof args.tab !== 'string' || !args.tab ||
      (single && (typeof args.ref !== 'string' || !refPattern.test(args.ref))) ||
      (args.includeImages !== undefined && typeof args.includeImages !== 'boolean')) {
    throw new BrowserError('INVALID_ARGUMENT', '归档参数无效。')
  }
  if(args.folder!==undefined && !isValidFolder(args.folder))throw unsafePath()
  const read: ReadTool = async (name, params) => {
    signal.throwIfAborted()
    const result = await dispatch(name, { tab: args.tab, ...params }, signal)
    signal.throwIfAborted()
    return result
  }
  let root:string|undefined
  const check = async () => {
    const result = await read('browser_export_check')
    if (result?.allowed !== true) throw new BrowserError('EXPORT_DENIED', '请先在扩展中允许导出。')
    const current=researchDirectory(undefined,result.exportDir)
    if(root!==undefined && current!==root)throw new BrowserError('EXPORT_CHANGED','导出目录已经更改，已停止保存。')
    root=current
  }
  await check()
  const files: Payload = new Map()
  const warnings = new Set<string>()
  const images = new Map<string, ImageRecord>()
  const kind = single ? 'image' : 'article'
  const article = single ? undefined : await readArticle(read, warnings)
  const { code, pictures } = article ? scan(article.markdown, files) : { code: [], pictures: [] }
  const refs = single ? [args.ref as string] : [...new Set(pictures.map(p => p.ref))]
  const include = single || (args.includeImages ?? true)
  const available = new Set<string>()
  if (!single && include && refs.length) {
    const list = await read('browser_images')
    if (!Array.isArray(list.images) || list.images.length > 1000) throw new BrowserError('INVALID_IMAGES', '配图清单无效。')
    for (const entry of list.images) if (typeof entry?.ref === 'string') available.add(entry.ref)
    appendWarnings(warnings, list)
  }
  let size = 0, imageCount = 0, missingImages = 0
  for (const ref of refs) {
    if (!include) {
      images.set(ref, { ref, reason: 'EXCLUDED' })
      continue
    }
    try {
      if (!single && !available.has(ref)) throw new BrowserError('STALE_IMAGE', '图片引用已失效。')
      if (size >= maxAssets) throw new BrowserError('IMAGE_TOO_LARGE', '配图总大小超过归档上限。')
      const { bytes, mimeType, ext } = decodeImage(await read('browser_image', { ref }))
      size += bytes.length
      if (size > maxAssets) throw new BrowserError('IMAGE_TOO_LARGE', '配图总大小超过归档上限。')
      const path = (single ? 'image' : 'assets/' + indexName(images.size + 1)) + '.' + ext
      images.set(ref, { ref, mimeType, ...add(files, path, bytes) })
      imageCount++
    } catch (error) {
      signal.throwIfAborted()
      if (single || !(error instanceof BrowserError) || !recoverable.has(error.code)) throw error
      images.set(ref, { ref, reason: error.code })
      missingImages++
    }
  }
  if (missingImages) warnings.add('有 ' + missingImages + ' 张配图未能保存，原因见 manifest.json。')
  let document
  if (article) {
    const fragments: string[] = []
    let offset = 0
    for (const { start, end, ref, alt } of pictures) {
      const { path } = images.get(ref)!
      fragments.push(article.markdown.slice(offset, start))
      if (path) {
        fragments.push(article.markdown.slice(start, end).replace(/\(dream-image:[a-zA-Z0-9_-]+\)$/, '(' + path + ')'))
      } else {
        fragments.push('［配图未保存' + (alt ? ' ' + alt.replace(/[\\[\]<>*_!]/g, '\\$&') : '') + '］')
      }
      offset = end
    }
    fragments.push(article.markdown.slice(offset))
    document = { title: article.title, url: article.url, ...add(files, 'article.md', Buffer.from(fragments.join(''))) }
  }
  const manifest = { version: 1, kind, createdAt: new Date().toISOString(), article: document,
    images: [...images.values()], code, warnings: [...warnings] }
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))
  await check()
  const directory = await writeArchive(args.folder, kind, files, signal, check, root)
  return { directory, manifestPath: join(directory, 'manifest.json'), imageCount, missingImages,
    codeCount: code.length, warnings: manifest.warnings,
    ...(single ? { imagePath: join(directory, images.get(args.ref)!.path!) } : { articlePath: join(directory, 'article.md') }) }
}
