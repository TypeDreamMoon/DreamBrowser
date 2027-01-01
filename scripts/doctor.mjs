import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { mediaBinaries } from '../server/video-process.js'
import { speechTools } from '../server/video-audio.js'

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
  env: process.env.DREAMBROWSER_RUN_DIR ? {DREAMBROWSER_RUN_DIR:process.env.DREAMBROWSER_RUN_DIR} : {}
})
const client = new Client({ name:'dreambrowser-doctor', version:'1.0.0' })
try {
  await client.connect(transport)
  const tools = await client.listTools()
  const {structuredContent: result, isError} = await client.callTool({name:'browser_profiles',arguments:{}})
  if (isError || !Array.isArray(result?.profiles)) throw Error('profile discovery failed')
  console.log('MCP stdio 正常，已发现 ' + tools.tools.length + ' 个工具。')
  try {
    await mediaBinaries()
    console.log('已发现可选视频工具 yt-dlp、FFmpeg 和 ffprobe。')
  } catch {
    try {
      await mediaBinaries(true)
      console.log('本地视频工具已就绪。网络视频还需设置 yt-dlp。')
    } catch { console.log('未找到 FFmpeg 或 ffprobe，视频分析不可用。网页功能不受影响。') }
  }
  try {
    await speechTools()
    console.log('已发现本地 whisper-cli 和语音模型。')
  } catch { console.log('可选的语音转录未配置。需要转录时可执行 DreamBrowser.ps1 -Action InstallSpeech。') }
  const profiles = result.profiles
  if (!profiles.length) {
    console.log('Chrome 尚未连接。请核对扩展 ID、宿主注册和侧边栏的连接状态，点击「重新连接」。')
    process.exitCode = 2
  } else {
    console.log('已连接个人资料数：' + profiles.length)
    for (const {profileId} of profiles) {
      const reply = await client.callTool({name:'browser_status',arguments:{profileId}})
      if (reply.isError || !reply.structuredContent?.connected) throw Error('status failed')
      const status = reply.structuredContent
      console.log('  ' + profileId.slice(0,8) + ' · ' + (status.paused?'已暂停':'运行中') +
        ' · 已授权 ' + status.tabCount + ' 个网页 · 严格模式' + (status.strict?'开':'关') +
        ' · 站点范围 ' + (status.allowAllSites ? '所有网站' : '仅指定站点') +
        ' · AI 指针' + (status.showPointer === undefined ? '待重载' : status.showPointer ? '开' : '关') +
        ' · 截图调试' + (status.allowScreenshots === undefined ? '待重载' : status.allowScreenshots ? '连接数 ' + status.screenshotSessions : '关') +
        ' · 视频分析' + (status.videoProtocol >= 2 ? '已就绪' : status.videoIntegration ? '待重载长视频版' : '待更新扩展'))
    }
  }
} catch {
  console.error('无法完成 MCP 握手或连接检查。请确认安装包完整，且本地宿主正在运行。')
  process.exitCode = 1
} finally { await client.close() }
