import { build } from 'esbuild'
import { mkdir, readFile, copyFile, writeFile, readdir } from 'node:fs/promises'
import { Resvg } from '@resvg/resvg-js'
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
const mark = (await readFile('extension/panel.html','utf8')).match(/<svg .*?<\/svg>/s)[0]
  .replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')
manifest.icons = {}
for (const size of [16,32,48,128]) {
  const path = 'icon-' + size + '.png'
  const svg = new Resvg(mark, {fitTo:{mode:'width',value:size}})
  await writeFile(join(outdir,path),svg.render().asPng())
  manifest.icons[size] = path
}
manifest.action.default_icon = manifest.icons
await writeFile(join(outdir,'manifest.json'), JSON.stringify(manifest,null,2))
if (!test && (await readFile(join(outdir,'worker.js'),'utf8')).includes('dreamTest')) throw Error('Unexpected test hooks')
if (!onlyExtension) {
  const bundles = await build({
    entryPoints:{server:'server/index.ts',doctor:'scripts/doctor.mjs'}, bundle:true, platform:'node', format:'esm', target:'node22',
    banner:{js:"import { createRequire as __dbRequire } from 'node:module';const require=__dbRequire(import.meta.url);"},
    outdir:'dist', outExtension:{'.js':'.mjs'}, legalComments:'inline', metafile:true
  })
  const packages = new Set()
  for (const entry of Object.values(bundles.metafile.outputs)) {
    for (const [path, info] of Object.entries(entry.inputs)) {
      const pkg = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)
      if (pkg && info.bytesInOutput) packages.add(pkg[1])
    }
  }
  const notices = []
  for (const dir of [...packages].sort()) {
    const pkg = JSON.parse(await readFile(join(dir,'package.json'),'utf8'))
    const file = (await readdir(dir)).find(f => /^licen[cs]e(?:\.(?:txt|md))?$/i.test(f))
    if (!file) throw Error('Missing LICENSE for ' + pkg.name)
    notices.push(pkg.name + ' ' + pkg.version + '\n\n' + await readFile(join(dir,file),'utf8'))
  }
  await writeFile('dist/THIRD-PARTY-NOTICES.txt',notices.join('\n\n---------------\n\n'))
  await copyFile('scripts/DreamBrowser.ps1','dist/DreamBrowser.ps1')
  const native = join(process.cwd(),'dist','native')
  execFileSync('dotnet',['publish','native/DreamBrowser.Host.csproj','-c','Release','--no-self-contained','-o',native,'--nologo','-p:DebugType=None'],
    {stdio:'inherit', windowsHide:true, env: { ...process.env, DOTNET_CLI_HOME:join(process.cwd(),'.tmp','dotnet'),
      DOTNET_GENERATE_ASPNET_CERTIFICATE:'false', DOTNET_ADD_GLOBAL_TOOLS_TO_PATH:'false',
      DOTNET_CLI_TELEMETRY_OPTOUT:'1', DOTNET_NOLOGO:'1', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true' }})
  await writeFile(join(native,'com.dreambrowser.host.json'), JSON.stringify({
    name:'com.dreambrowser.host', description:'DreamBrowser Chrome bridge', type:'stdio',
    path:'DreamBrowser.Host.exe', allowed_origins:['chrome-extension://'+id+'/']
  },null,2))
}
console.log('Built',outdir)
