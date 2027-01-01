import { BrowserError } from './types.js'

export type VideoSource = { site: 'youtube' | 'bilibili'; id: string; url: string; part?: number }

function unsupported(): never {
  throw new BrowserError('UNSUPPORTED_VIDEO_URL',
    '请提供 YouTube 单条视频、Shorts 或 B 站 BV/av 视频的 HTTPS 正式链接。短链请先展开。')
}

// Construct a new public URL from the video ID. Never pass page-controlled
// query strings, tracking parameters, cookies or signed media URLs to the CLI.
export function videoSource(raw: string): VideoSource {
  if (typeof raw !== 'string' || raw.length > 8192 || !/^https:\/\/[^/?#@\\\s]+(?:[/?#]|$)/i.test(raw)
    || /[\x00-\x20\x7f\\]/.test(raw)) unsupported()
  let u: URL
  try { u = new URL(raw) } catch { return unsupported() }
  if (u.port || u.username || u.password || u.protocol !== 'https:') unsupported()
  const host = u.hostname
  if (['www.bilibili.com','bilibili.com','m.bilibili.com'].includes(host)) {
    const id = /^\/video\/(BV[0-9a-zA-Z]{10}|av[1-9]\d{0,17})\/?$/.exec(u.pathname)?.[1]
    const parts = u.searchParams.getAll('p')
    if (!id || parts.length > 1 || (parts.length && !/^[1-9]\d{0,3}$/.test(parts[0]))) unsupported()
    const part = Number(parts[0] || '1')
    return { site:'bilibili', id, part, url:'https://www.bilibili.com/video/'+id+'/?p='+part }
  }
  let id: string | undefined
  if (host === 'youtu.be') id = /^\/([\w-]{11})\/?$/.exec(u.pathname)?.[1]
  if (['www.youtube.com','m.youtube.com','youtube.com'].includes(host)) {
    const v = u.searchParams.getAll('v')
    if (u.pathname === '/watch' && v.length === 1) id = v[0]
    else id = /^\/(?:shorts|embed)\/([\w-]{11})\/?$/.exec(u.pathname)?.[1]
  }
  if (!id || !/^[\w-]{11}$/.test(id)) unsupported()
  return { site:'youtube', id, url:'https://www.youtube.com/watch?v='+id }
}
