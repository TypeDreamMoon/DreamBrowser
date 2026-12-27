import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { archive } from './archive.js';
import { call, profiles } from './client.js';
import { createServer } from './tools.js';

const server = createServer({ profiles, call, archive });

// Closing the SDK transport aborts each in-flight request and its native pipe.
function shutdown() {
  void server.close().catch(() => { process.exitCode = 1; });
}

process.stdin.once('end', shutdown);
process.stdin.once('error', shutdown);
process.stdout.once('error', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  await server.connect(new StdioServerTransport());
} catch {
  process.stderr.write('DreamBrowser 无法启动 MCP 标准输入输出服务。\n');
  process.exitCode = 1;
  shutdown();
}
