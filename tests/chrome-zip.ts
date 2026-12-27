// Tests the release asset as downloaded, without extracting it ourselves.
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {join, resolve, dirname} from 'node:path'
import {createHash} from 'node:crypto'
import {installChromeZip} from './fixtures/driver.js'

const expected = JSON.parse(await readFile('extension/manifest.json','utf8'))
const name = 'DreamBrowser-' + expected.version + '-chrome.zip'
const path = resolve('assets', name)
const digest = createHash('sha256').update(await readFile(path)).digest('hex')
assert.equal((await readFile(path+'.sha256','utf8')).trim(),digest+'  '+name)
const root = resolve(process.env.RUNNER_TEMP || '.tmp')
const run = await mkdtemp(join(root,'zip-profile-'))
try {
  const browser = await installChromeZip(path,run)
  try {
    assert.equal(browser.worker.url,'chrome-extension://emdbboikiimgggfpbbcmdmboaedoamgb/worker.js')
    const installed = await browser.worker.evaluate(()=>chrome.runtime.getManifest())
    assert.equal(installed.version,expected.version)
    assert.equal(installed.name,expected.name)
    assert.equal(installed.key,expected.key)
    const panel = await browser.openPanel()
    assert.equal(await panel.evaluate(()=>document.title),'DreamBrowser')
    console.log('PASS Chrome installed', name, 'via developer mode ZIP drop. ID, version and panel verified.')
  } finally { await browser.close() }
} finally {
  if(dirname(run)===root)await rm(run,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
