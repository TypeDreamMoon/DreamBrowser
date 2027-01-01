import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { archive, isValidFolder } from '../server/archive.js'
import { BrowserError, type Dispatch, type Result } from '../shared/types.js'

const sandbox = join(import.meta.dirname, '..', '.tmp', 'archive')
const originalDir = process.env.DREAMBROWSER_RESEARCH_DIR
const tab = 'opaque-tab'
const png = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV+wAAAAASUVORK5CYII=' }
let root: string

beforeEach(async () => {
  await mkdir(sandbox, { recursive: true })
  assert.equal(await realpath(sandbox), sandbox)
  root = await mkdtemp(join(sandbox, 'run-'))
  process.env.DREAMBROWSER_RESEARCH_DIR = root
})
afterEach(async () => {
  if (originalDir === undefined) delete process.env.DREAMBROWSER_RESEARCH_DIR
  else process.env.DREAMBROWSER_RESEARCH_DIR = originalDir
  assert.equal(dirname(root), sandbox)
  assert.equal(await realpath(root), root)
  await rm(root, { recursive: true })
})

function article(markdown: string, nextCursor: string | null = null) {
  return { markdown, title: '../文章', url: 'https://example.test/read?private=omitted#omitted', nextCursor }
}

function saveArticle(dispatch: Dispatch, options = {}, signal = new AbortController().signal) {
  return archive('browser_save_article', { tab, ...options }, dispatch, signal)
}

function saveImage(data: Result, options = {}) {
  return archive('browser_save_image', { tab, ref: 'test_image', ...options },
    async (tool, args) => {
      if (tool === 'browser_export_check') return { allowed: true }
      assert.equal(tool, 'browser_image')
      assert.deepEqual(args, { tab, ref: 'test_image' })
      return data
    }, new AbortController().signal)
}

test('long article preserves source, formulas, inline examples and nested fences, fetching each referenced image once', async () => {
  const image = '![图 (dream-image:i_1)](dream-image:i_1)'
  const preface = '多段😀'.repeat(9950) + '\n\n$$\n\\frac{a}{b} = x^2\n$$\n\n\x60' + image + '\x60\n\n'
  const snippet = '    中文\n' + image + '\n\x60\x60\x60'
  const fence = '\x60'.repeat(4)
  const before = preface + fence + 'c++\n' + snippet + '\n' + fence + '\n\n'
  const markdown = before + image + '\n第 2 次 ' + image + '\n尾'
  const split = before.length + 10
  let fetched = 0
  const result = await saveArticle(async (tool, args) => {
    assert.equal(args.tab, tab)
    switch (tool) {
      case 'browser_export_check': return { allowed: true }
      case 'browser_read':
        assert.equal(args.limit, 40000)
        if (!args.cursor) return article(markdown.slice(0, split), 'continued')
        assert.equal(args.cursor, 'continued')
        return { ...article(markdown.slice(split)), warnings: ['部分资源尚未加载'] }
      case 'browser_images': return { images: [{ ref: 'i_1', alt: '图' }, { ref: 'unrelated' }] }
      case 'browser_image':
        fetched++
        assert.deepEqual(args, { tab, ref: 'i_1' })
        return png
      default: throw Error(tool)
    }
  }, { folder: '渲染研究' })
  assert.equal(dirname(result.directory), join(root, '渲染研究'))
  assert.equal(fetched, 1)
  assert.equal(result.codeCount, 1)
  assert.equal(result.imageCount, 1)
  assert.equal(result.missingImages, 0)
  assert.deepEqual(result.warnings, ['部分资源尚未加载'])
  const local = '![图 (dream-image:i_1)](assets/0001.png)'
  const expected = before + local + '\n第 2 次 ' + local + '\n尾'
  assert.equal(await readFile(result.articlePath, 'utf8'), expected)
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'))
  assert.equal(manifest.article.url, 'https://example.test/read')
  assert.equal(manifest.article.sha256, createHash('sha256').update(expected).digest('hex'))
  assert.equal(manifest.code[0].language, 'c++')
  assert.equal(await readFile(join(result.directory, manifest.code[0].path), 'utf8'), snippet)
  assert.equal((await readFile(join(result.directory, manifest.images[0].path))).toString('base64'), png.data)
})

test('distinguishes inaccessible, stale and intentionally omitted images without requesting unrelated refs', async () => {
  const dispatch: Dispatch = async (name, args) => {
    if (name === 'browser_export_check') return { allowed: true }
    if (name === 'browser_read') return article('![alt](dream-image:blocked) ![](dream-image:stale)')
    if (name === 'browser_images') return { images: [{ ref: 'blocked' }] }
    assert.equal(name, 'browser_image')
    assert.equal(args.ref, 'blocked')
    throw new BrowserError('IMAGE_UNAVAILABLE', '不可用')
  }
  const result = await saveArticle(dispatch)
  assert.equal(result.missingImages, 2)
  assert.match(result.warnings[0], /2/)
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'))
  assert.deepEqual(manifest.images.map((i: Result) => i.reason), ['IMAGE_UNAVAILABLE', 'STALE_IMAGE'])
  assert.match(await readFile(result.articlePath, 'utf8'), /配图未保存 alt/)
  const noImages = await saveArticle(async (name, args, signal) => {
    assert.ok(name === 'browser_export_check' || name === 'browser_read')
    return dispatch(name, args, signal)
  }, { includeImages: false })
  assert.equal(noImages.imageCount, 0)
  assert.equal(noImages.missingImages, 0)
  assert.notEqual(noImages.directory, result.directory)
})

test('single image paths are unique, reject invalid bytes, URLs, MIME confusion and excessive payloads', async () => {
  for (const invalid of [
    { ...png, data: png.data + '!!' }, { ...png, mimeType: 'image/svg+xml' }, { ...png, mimeType: 'image/jpeg' },
    { ...png, data: Buffer.from('<html>untrusted</html>').toString('base64') },
    { ...png, data: 'A'.repeat(8 * 1024 * 1024 + 4) },
  ]) await assert.rejects(saveImage(invalid), { code: 'IMAGE_INVALID' })
  await assert.rejects(saveImage(png, { ref: 'https://example.test/private' }), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(await readdir(root), [])
  const [first, second] = await Promise.all([saveImage(png), saveImage(png)])
  assert.notEqual(first.imagePath, second.imagePath)
  for (const result of [first, second]) {
    assert.equal((await readFile(result.imagePath)).toString('base64'), png.data)
    assert.equal(JSON.parse(await readFile(result.manifestPath, 'utf8')).images[0].mimeType, 'image/png')
  }
})

test('preserves original JPEG, GIF and WebP bytes using the matching filename extension', async () => {
  const fixtures = [
    ['jpg', 'image/jpeg', '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjI2LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAgACAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z'],
    ['gif', 'image/gif', 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='],
    ['webp', 'image/webp', 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoIAAgAAgA0JaQAA3AA/vv9UAA='],
  ]
  for (const [ext, mimeType, data] of fixtures) {
    const result = await saveImage({ mimeType, data })
    assert.ok(result.imagePath.endsWith('.' + ext))
    assert.equal((await readFile(result.imagePath)).toString('base64'), data)
  }
})

test('rejects invalid Windows names, traversal, alternate streams and directory junctions', async () => {
  for (const folder of ['', '.', '..', 'a/b', 'a\\b', 'NUL.txt', 'CON .txt', 'com²', 'LPT9', 'nul ', 'name.',
    'D:\\path', 'file:stream', 'a\nb', 'a'.repeat(65)]) {
    assert.equal(isValidFolder(folder), false, folder)
    await assert.rejects(saveImage(png, { folder }), { code: 'UNSAFE_PATH' })
  }
  const target = join(root, 'target'), link = join(root, 'link')
  await mkdir(target)
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    await assert.rejects(saveImage(png, { folder: 'link' }), { code: 'UNSAFE_PATH' })
    process.env.DREAMBROWSER_RESEARCH_DIR = join(link, 'nested')
    await assert.rejects(saveImage(png), { code: 'UNSAFE_PATH' })
    assert.deepEqual(await readdir(target), [])
  } finally {
    await unlink(link)
  }
})

test('no implicit export location, explicit profile selection and destination changes fail closed',async()=>{
  delete process.env.DREAMBROWSER_RESEARCH_DIR
  const calls:string[]=[]
  await assert.rejects(saveArticle(async name=>{calls.push(name);return {allowed:true}}),
    {code:'EXPORT_DIRECTORY_REQUIRED'})
  assert.deepEqual(calls,['browser_export_check'])
  await assert.rejects(saveImage(png),{code:'EXPORT_DIRECTORY_REQUIRED'})
  assert.deepEqual(await readdir(root),[])
  const exportDir=join(root,'本资料导出')
  const saved=await saveArticle(async name=>name==='browser_export_check'?{allowed:true,exportDir}:article('selected'))
  assert.equal(dirname(saved.directory),exportDir)
  let checks=0
  await assert.rejects(saveArticle(async name=>name==='browser_export_check'?
    {allowed:true,exportDir:++checks===3?join(root,'new'):exportDir}:article('changing')),{code:'EXPORT_CHANGED'})
  assert.equal((await readdir(exportDir)).length,1)
  assert.deepEqual(await readdir(root),['本资料导出'])
})

test('permission preflight, revocation and cancellation prevent partial archives', async () => {
  await assert.rejects(saveArticle(async () => ({})), { code: 'EXPORT_DENIED' })
  await assert.rejects(saveArticle(async name => {
    assert.equal(name, 'browser_export_check')
    throw new BrowserError('EXPORT_DENIED', '禁止')
  }), { code: 'EXPORT_DENIED' })
  for (const cancel of [false, true]) {
    const controller = new AbortController()
    let checks = 0
    await assert.rejects(saveArticle(async name => {
      if (name === 'browser_read') return article('~~~txt\ncode\n~~~')
      assert.equal(name, 'browser_export_check')
      if (++checks === 3) {
        assert.equal((await readdir(root)).length, 1)
        if (cancel) controller.abort()
        else throw new BrowserError('EXPORT_DENIED', '权限已撤销')
      }
      return { allowed: true }
    }, {}, controller.signal), cancel ? { name: 'AbortError' } : { code: 'EXPORT_DENIED' })
    assert.deepEqual(await readdir(root), [])
  }
})

test('rejects repeated cursors, document changes and a lost browser connection', async () => {
  await assert.rejects(saveArticle(async name => name === 'browser_read' ? article('data', 'loop') : { allowed: true }),
    { code: 'INVALID_CURSOR' })
  await assert.rejects(saveArticle(async (name, args) => name !== 'browser_read' ? { allowed: true } :
    args.cursor ? { ...article('next'), url: 'https://example.test/other' } : article('data', 'next')),
    { code: 'ARTICLE_CHANGED' })
  await assert.rejects(saveArticle(async name => {
    if (name === 'browser_export_check') return { allowed: true }
    if (name === 'browser_read') return article('![](dream-image:ref)')
    if (name === 'browser_images') return { images: [{ ref: 'ref' }] }
    throw new BrowserError('DISCONNECTED', '连接已断开')
  }), { code: 'DISCONNECTED' })
  assert.deepEqual(await readdir(root), [])
})
