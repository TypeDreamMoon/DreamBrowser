import { BrowserError } from './types.js'

// One public video per request. Extractors are fixed by the normalized link,
// never chosen by a tool parameter or by text found on a page.
export const extractors = {
  youtube:'youtube', bilibili:'BiliBili', vimeo:'vimeo', dailymotion:'dailymotion',
  twitter:'twitter', instagram:'Instagram', douyin:'Douyin', tiktok:'TikTok', twitch:'twitch:clips',
} as const
export type VideoSource = { site: keyof typeof extractors; id: string; url: string; part?: number }

function unsupported(): never {
  throw new BrowserError('UNSUPPORTED_VIDEO_URL',
    '请提供支持站点的单视频 HTTPS 正式链接。短链请先展开，其他来源可用本地视频收件箱。')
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
  const routes: [VideoSource['site'], string[], RegExp][] = [
    ['vimeo',['vimeo.com','www.vimeo.com','player.vimeo.com'],/^\/(?:video\/)?([1-9]\d{0,18})\/?$/],
    ['dailymotion',['www.dailymotion.com','dailymotion.com','dai.ly'],/^\/(?:video\/)?(x[\da-z]{4,24})\/?$/i],
    ['twitter',['x.com','www.x.com','twitter.com','www.twitter.com','mobile.twitter.com'],
      /^\/(?:[\w]{1,20}|i\/web)\/status\/(\d{5,25})(?:\/video\/\d+)?\/?$/],
    ['instagram',['www.instagram.com','instagram.com'],/^\/(?:p|reel|tv)\/([\w-]{5,40})\/?$/],
    ['douyin',['www.douyin.com','douyin.com'],/^\/video\/(\d{8,25})\/?$/],
    ['tiktok',['www.tiktok.com','tiktok.com'],/^\/@[\w.-]{1,48}\/video\/(\d{8,25})\/?$/],
    ['twitch',['clips.twitch.tv'],/^\/([\w-]{5,160})\/?$/],
    ['twitch',['twitch.tv','www.twitch.tv'],/^\/\w+\/clip\/([\w-]{5,160})\/?$/],
  ]
  for(const [site,hosts,pattern] of routes){
    if(!hosts.includes(host))continue
    const id=pattern.exec(u.pathname)?.[1]
    if(!id)unsupported()
    const url=site==='vimeo'?'https://vimeo.com/'+id:
      site==='dailymotion'?'https://www.dailymotion.com/video/'+id:
      site==='twitch'?'https://clips.twitch.tv/'+id:u.origin+u.pathname
    return {site,id,url}
  }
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
