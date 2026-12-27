import { build } from 'esbuild'
import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const test = process.argv.includes('--test')
const onlyExtension = process.argv.includes('--extension-only')
const manifest = JSON.parse(await readFile('extension/manifest.json', 'utf8'))
const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
  .slice(0, 32).replace(/./g, x => 'abcdefghijklmnop'[parseInt(x, 16)])
const outdir = test ? 'dist/test-extension' : 'dist/extension'
if (test) {
  manifest.name += ' | Isolated Tests'
  manifest.host_permissions = ['http://127.0.0.1/*']
  manifest.permissions = manifest.permissions.filter(x => x !== 'nativeMessaging')
  delete manifest.key
}
await mkdir(outdir, {recursive:true})
await build({
  entryPoints:{ worker:test ? 'tests/test-worker.ts' : 'extension/worker.ts', panel:'extension/panel.ts' },
  bundle:true, format:'esm', target:'chrome132', outdir, legalComments:'none'
})
for (const file of ['panel.html','panel.css']) await copyFile(join('extension',file),join(outdir,file))
await writeFile(join(outdir,'manifest.json'), JSON.stringify(manifest,null,2))
if (!test && (await readFile(join(outdir,'worker.js'),'utf8')).includes('dreamTest')) throw Error('Unexpected test hooks')
if (!onlyExtension) {
  await build({
    entryPoints:['server/index.ts'], bundle:true, platform:'node', format:'esm', target:'node22',
    banner:{js:"import { createRequire as __dbRequire } from 'node:module';const require=__dbRequire(import.meta.url);"},
    outfile:'dist/server.mjs', legalComments:'external'
  })
  const native = join(process.cwd(),'dist','native')
  execFileSync('dotnet',['publish','native/DreamBrowser.Host.csproj','-c','Release','--no-self-contained','-o',native,'--nologo','-p:DebugType=None'],
    {stdio:'inherit', windowsHide:true})
  await writeFile(join(native,'com.dreambrowser.host.json'), JSON.stringify({
    name:'com.dreambrowser.host', description:'DreamBrowser Chrome bridge', type:'stdio',
    path:join(native,'DreamBrowser.Host.exe'), allowed_origins:['chrome-extension://'+id+'/']
  },null,2))
}
console.log('Built',outdir)
