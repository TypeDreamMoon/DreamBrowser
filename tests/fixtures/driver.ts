// Test-only Chromium transport. Playwright emulates focus in every attached page,
// including inactive tabs. This private pipe leaves visibility and focus untouched.
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

type Target = { targetId: string, type: string, url: string }
type Reply = Record<string, any>
type Command = (method: string, params?: Reply, sessionId?: string) => Promise<Reply>

export class Scope {
  readonly id: string
  readonly url: string
  private session?: Promise<string>

  constructor(target: Target, private command: Command) {
    this.id = target.targetId
    this.url = target.url
  }

  async evaluate<T, A = void>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T> {
    this.session ??= this.command('Target.attachToTarget', { targetId: this.id, flatten: true })
      .then(async result => {
        await this.command('Runtime.runIfWaitingForDebugger', {}, result.sessionId)
        return result.sessionId
      })
    const expression = '(' + fn.toString() + ')(' + (arg === undefined ? '' : JSON.stringify(arg)) + ')'
    const { result, exceptionDetails } = await this.command('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, await this.session)
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
}

async function testBrowser(){
  if(process.env.DREAMBROWSER_CHROMIUM)return process.env.DREAMBROWSER_CHROMIUM
  const root=process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'ms-playwright'))
  if(root && isAbsolute(root)){
    const builds=(await readdir(root,{withFileTypes:true}).catch(()=>[]))
      .filter(d=>d.isDirectory() && /^chromium-\d+$/.test(d.name))
      .sort((a,b)=>Number(b.name.slice(9))-Number(a.name.slice(9)))
    for(const {name} of builds){
      for(const binary of ['chrome-win64','chrome-win']){
        const file=join(root,name,binary,'chrome.exe')
        if(await stat(file).then(s=>s.isFile(),()=>false))return file
      }
    }
  }
  throw Error('Set DREAMBROWSER_CHROMIUM to an isolated Chrome for Testing executable.')
}

export async function launchExtension(extensionPath: string, run: string, executablePath?:string, initialPage = 'about:blank') {
  if (initialPage !== 'about:blank' && !/^http:\/\/127\.0\.0\.1:\d+\/work$/.test(initialPage)) {
    throw new Error('Only a loopback work fixture is allowed')
  }
  const extension = resolve(extensionPath)
  const profile = resolve(run, 'profile')
  await mkdir(profile) // refuse a reused or existing browser profile
  return launchIsolated(extension, run, executablePath || await testBrowser(), initialPage, profile)
}

// Run only in CI's disposable virtual X server. Never touch a user's desktop
// or pass --load-extension when verifying installation from the Chrome ZIP.
export async function installChromeZip(zip: string, run: string) {
  if (process.platform !== 'linux' || process.env.GITHUB_ACTIONS !== 'true' ||
      !process.env.XAUTHORITY?.includes('xvfb-run.') || !/^:\d+$/.test(process.env.DISPLAY || '')) {
    throw Error('Requires a fresh CI display created by xvfb-run')
  }
  const profile = resolve(run,'profile')
  await mkdir(profile)
  return launchIsolated('',run,'google-chrome','about:blank',profile,resolve(zip))
}

interface IsolatedBrowser {
  worker: Scope
  pages(): Promise<Scope[]>
  close(): Promise<void>
  openPanel(): Promise<Scope>
  restart(): Promise<IsolatedBrowser>
}

async function launchIsolated(extension:string, run:string, executablePath:string,
                              initialPage:string, profile:string, zip?:string): Promise<IsolatedBrowser> {
  const child = spawn(executablePath, [
    '--remote-debugging-pipe', '--user-data-dir=' + profile,
    ...(zip ? ['--ozone-platform=x11','--window-position=0,0','--window-size=1000,820','--password-store=basic'] :
      ['--headless','--disable-extensions-except=' + extension, '--load-extension=' + extension]),
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-default-apps', initialPage,
  ], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    env: { ...process.env, TEMP: run, TMP: run, TMPDIR: run },
  })

  const output = child.stdio[4] as Readable
  const input = child.stdio[3] as Writable
  let serial = 0
  const calls = new Map<number, { resolve: (response: Reply) => void, reject: (error: Error) => void }>()
  let failure: Error | undefined
  const fail = (error: Error) => {
    failure ??= error
    for (const pending of calls.values()) pending.reject(failure)
    calls.clear()
  }
  child.on('error', fail)
  input.on('error', fail)
  output.on('error', fail)
  const closed = new Promise<void>(done => child.once('close', () => {
    fail(new Error('Isolated Chromium closed'))
    done()
  }))
  let buffer = ''
  output.setEncoding('utf8')
  output.on('data', (part: string) => {
    buffer += part
    let index
    while ((index = buffer.indexOf('\0')) >= 0) {
      const reply = JSON.parse(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      const pending = calls.get(reply.id)
      if (!pending) continue
      if (process.env.DREAMBROWSER_TEST_TRACE) console.log('reply', reply.id)
      calls.delete(reply.id)
      if (reply.error) pending.reject(new Error(reply.error.message))
      else pending.resolve(reply.result)
    }
  })
  const command: Command = async (method, params = {}, sessionId) => {
    if (failure) throw failure
    const id = ++serial
    if (process.env.DREAMBROWSER_TEST_TRACE) console.log('request', id, method)
    const request = new Promise<Reply>((resolve, reject) => {
      calls.set(id, { resolve, reject })
      input.write(JSON.stringify({ method, params, id, sessionId }) + '\0')
    })
    const timer = setTimeout(() => calls.get(id)?.reject(new Error('Timed out: ' + method)), 45_000)
    try { return await request } finally { clearTimeout(timer); calls.delete(id) }
  }
  const close = async () => {
    const timer = setTimeout(() => child.kill(), 5000)
    try {
      await command('Browser.close').catch(() => {})
      await closed
    } finally { clearTimeout(timer) }
  }
  const targets = async (): Promise<Target[]> => (await command('Target.getTargets')).targetInfos
  const pages = async () => (await targets()).filter(t => t.type === 'page').map(t => new Scope(t, command))
  try {
    await delay(900)
    if (zip) {
      console.log('Testing direct ZIP drop in', (await command('Browser.getVersion')).product)
      const {targetId} = await command('Target.createTarget',{url:'chrome://extensions/'})
      let manager: Scope | undefined
      for (let n=0;n<160;n++) {
        manager = (await pages()).find(p => p.id===targetId && p.url==='chrome://extensions/')
        if (manager && await manager.evaluate(()=>!!document.querySelector('extensions-manager')
          ?.shadowRoot?.querySelector('extensions-toolbar')?.shadowRoot?.querySelector('#devMode'))) break
        await delay(100)
      }
      if (!manager) throw Error('Extensions manager unavailable')
      await manager.evaluate(()=>{
        const toggle=document.querySelector('extensions-manager')!.shadowRoot!
          .querySelector('extensions-toolbar')!.shadowRoot!.querySelector<HTMLInputElement>('#devMode')!
        if (!toggle.checked) toggle.click()
      })
      await delay(900)
      if (!await manager.evaluate(()=>document.querySelector('extensions-manager')!.shadowRoot!
        .querySelector('extensions-toolbar')!.shadowRoot!.querySelector<HTMLInputElement>('#devMode')!.checked)) {
        throw Error('Developer mode unavailable in test profile')
      }
      await manager.evaluate(()=>{
        const trace:string[]=[]
        Object.assign(globalThis,{dragTrace:trace})
        for (const name of ['dragenter','dragover','dragleave','drop','extension-drag-started','drag-and-drop-load-error'])
          document.addEventListener(name,e=>{
            const state = name + ':' + e.defaultPrevented
            if (trace.at(-1) !== state) trace.push(state)
          })
      })
      const drag=await promisify(execFile)('/usr/bin/python3',['tests/fixtures/drop_zip.py',zip],{timeout:20_000})
      console.log(drag.stdout,drag.stderr)
      const details = await manager.evaluate(()=>({
        events:(globalThis as any).dragTrace,
        ids:Array.from(document.querySelector('extensions-manager')?.shadowRoot
          ?.querySelector('extensions-item-list')?.shadowRoot?.querySelectorAll('extensions-item')??[],el=>el.id)
      }))
      console.log('Extensions manager',details)
      if (details.ids.includes('emdbboikiimgggfpbbcmdmboaedoamgb')) {
        // A lazy worker may not run until the first panel message.
        await command('Target.createTarget',{url:'chrome-extension://emdbboikiimgggfpbbcmdmboaedoamgb/panel.html'})
      }
    }
    for (let i = 0; i < 150; i++) {
      const target = (await targets()).find(t => t.type === 'service_worker' &&
        /^chrome-extension:\/\/[a-p]{32}\/worker\.js$/.test(t.url))
      if (target && (await pages()).length) {
        if (process.env.DREAMBROWSER_MEASURE === '1') console.log('ISOLATED_BROWSER_PID=' + child.pid)
        const worker = new Scope(target, command)
        const openPanel = async () => {
          const url = new URL('panel.html',target.url).href
          const { targetId } = await command('Target.createTarget',{url})
          for(let n=0;n<200;n++) {
            const panel = (await pages()).find(p=>p.id===targetId && p.url===url)
            if (panel && await panel.evaluate(()=>document.readyState==='complete')) return panel
            await delay(75)
          }
          throw new Error('Production panel did not finish loading')
        }
        let restarted = false
        const restart = async () => {
          // Only reopen this driver's own disposable profile after a clean exit.
          if (restarted || child.exitCode !== 0) throw Error('Close this test browser before restarting it')
          restarted = true
          return launchIsolated(extension, run, executablePath, initialPage, profile, zip)
        }
        return { worker, pages, close, openPanel, restart }
      }
      await delay(100)
    }
    throw new Error('DreamBrowser test extension did not start')
  } catch (error) {
    await close()
    throw error
  }
}
