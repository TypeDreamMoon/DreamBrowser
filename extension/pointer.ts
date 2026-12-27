import { BrowserError, type Grant } from '../shared/types.js'

export type Point = { x: number; y: number }
type Command = 'show' | 'hide' | 'restore' | 'remove'

// Chrome serializes this function. Store only visual state in the isolated world.
// No pointer events, keyboard events or APIs that move the system cursor.
function drawPointer(id: string, url: string, command: Command, point: Point | null) {
  type Marker = {
    id: string
    url: string
    host: HTMLDivElement
    move: (p: Point) => void
    destroy: () => void
    hidden: boolean
  }
  const key = Symbol.for('dreambrowser.pointer.v1')
  const world = globalThis as typeof globalThis & { [key]?: Marker }
  const existing = world[key]
  if (command === 'remove') {
    if (existing?.id === id) existing.destroy()
    return true
  }
  if (location.href !== url || window.top !== window) return false
  if (command === 'hide') {
    if (existing) {
      if (existing.id !== id) existing.destroy()
      else {
        existing.hidden = true
        existing.host.style.setProperty('display', 'none', 'important')
        // Force the style update now. requestAnimationFrame can stall in background tabs.
        if (existing.host.getClientRects().length !== 0) return false
      }
    }
    return true
  }
  if (command === 'restore') {
    if (existing?.id === id && existing.hidden) {
      existing.hidden = false
      existing.host.style.setProperty('display', 'block', 'important')
    }
    return true
  }
  if (existing?.id === id && existing.url === url && existing.host.isConnected) {
    if (point) existing.move(point)
    return true
  }
  existing?.destroy()
  if (!(document.documentElement instanceof HTMLElement)) return false

  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.setAttribute('data-dreambrowser-pointer', '')
  host.inert = true
  host.style.cssText = [
    'all:initial','position:fixed','display:block','top:0','left:0','width:0','height:0',
    'overflow:visible','pointer-events:none','user-select:none','z-index:2147483647',
    'visibility:visible','opacity:1','direction:ltr','isolation:isolate',
  ].map(rule => rule + ' !important').join(';')
  const root = host.attachShadow({ mode:'closed' })
  const wrap = document.createElement('div')
  wrap.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;filter:drop-shadow(0 2px 3px #102e2b42)'
  const ns = 'http://www.w3.org/2000/svg'
  const arrow = document.createElementNS(ns,'svg')
  arrow.setAttribute('viewBox','0 0 29 32')
  arrow.style.cssText = 'position:absolute;width:29px;height:32px;left:-3px;top:-3px;overflow:visible;pointer-events:none'
  const shape = document.createElementNS(ns,'path')
  shape.setAttribute('d','M3 3L25 16.5L15 18.5L10.5 28Z')
  shape.setAttribute('fill','#097862')
  shape.setAttribute('stroke','white')
  shape.setAttribute('stroke-width','2.4')
  shape.setAttribute('stroke-linejoin','round')
  arrow.append(shape)
  const label = document.createElement('span')
  label.textContent = 'AI'
  label.style.cssText = 'position:absolute;left:17px;top:20px;pointer-events:none;background:#096552;color:white;font:700 12px/18px system-ui,sans-serif;letter-spacing:.5px;padding:0 7px;border:1.5px solid white;border-radius:5px 12px 12px 12px'
  const pulse = document.createElement('div')
  pulse.style.cssText = 'position:absolute;left:-14px;top:-14px;width:24px;height:24px;border:2px solid #0bb897;border-radius:50%;pointer-events:none;opacity:0'
  wrap.append(pulse, arrow, label)
  root.append(wrap)
  document.documentElement.append(host)

  let last: Point | undefined
  function layout(p: Point, animate: boolean) {
    const x = Math.round(Math.max(3, Math.min(p.x, innerWidth - 4)))
    const y = Math.round(Math.max(3, Math.min(p.y, innerHeight - 4)))
    const flipX = x > innerWidth - 54
    const flipY = y > innerHeight - 47
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    arrow.style.transformOrigin = '3px 3px'
    arrow.style.transform = 'scale(' + (flipX ? -1 : 1) + ',' + (flipY ? -1 : 1) + ')'
    label.style.left = flipX ? '-49px' : '17px'
    label.style.top = flipY ? '-40px' : '20px'
    wrap.style.transition = animate && last && !reduced ? 'transform 175ms cubic-bezier(.2,.75,.25,1)' : 'none'
    wrap.style.transform = 'translate(' + x + 'px,' + y + 'px)'
    if (animate && !reduced) {
      pulse.getAnimations().forEach(a => a.cancel())
      pulse.animate([{opacity:0.9, transform:'scale(.35)'},{opacity:0,transform:'scale(1.55)'}],
        {duration:420, delay:last ? 140 : 0, easing:'ease-out'})
    }
    last = p
  }
  const resize = () => { if (last) layout(last, false) }
  function destroy() {
    clearInterval(health)
    window.removeEventListener('pagehide', destroy)
    window.removeEventListener('resize', resize)
    host.remove()
    if (world[key]?.host === host) delete world[key]
  }
  const health = setInterval(() => {
    try {
      if (!chrome.runtime?.id || !host.isConnected || location.href !== url) destroy()
    } catch { destroy() }
  }, 3000)
  window.addEventListener('pagehide',destroy,{once:true})
  window.addEventListener('resize',resize)
  world[key] = { id, url, host, hidden:false, move: p => layout(p,true), destroy }
  layout(point ?? { x:innerWidth-82, y:Math.min(96,innerHeight*.24) }, !!point)
  return true
}

async function command(g: Grant, op: Command, point?: Point) {
  const [frame] = await chrome.scripting.executeScript({
    target:{tabId:g.tabId,documentIds:[g.documentId]}, world:'ISOLATED', injectImmediately:true,
    func:drawPointer, args:[g.id,g.url,op,point ?? null]
  })
  return frame?.frameId === 0 && frame.documentId === g.documentId && frame.result === true
}

export async function showPointer(g: Grant, point?: Point) {
  // Overlay failures must never cause a completed click to be retried.
  await command(g,'show',point).catch(() => false)
}

export async function removePointer(g: Grant) {
  await command(g,'remove').catch(() => false)
}

export async function withoutPointer<T>(g: Grant, capture: () => Promise<T>, canRestore: () => boolean) {
  try {
    if (!await command(g,'hide').catch(() => false))
      throw new BrowserError('POINTER_HIDE_FAILED','无法确认 AI 指针已隐藏，已停止截图。')
    return await capture()
  } finally {
    if (canRestore()) await command(g,'restore').catch(() => false)
    else await removePointer(g)
  }
}
