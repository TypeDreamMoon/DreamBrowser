import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer, type Backend } from '../server/tools.js';
import { BrowserError, type Args } from '../shared/types.js';

const first = { profileId: randomUUID(), label: '个人' };
const second = { profileId: randomUUID(), label: '工作' };
const tab = randomUUID();
const cursor = '31_' + 'a'.repeat(32);
const img = 'i_2_' + '3'.repeat(32);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBgH8WPNkAAAAASUVORK5CYII=';

async function connect(t: TestContext, overrides: Partial<Backend> = {}) {
  const calls: Array<{ profileId: string; name: string; args: Args }> = [];
  const server = createServer({
    profiles: async () => [first],
    call: async (profileId, name, args) => {
      calls.push({ profileId, name, args });
      return ['browser_screenshot', 'browser_view_image'].includes(name) ? { mimeType: 'image/png', data: png } : { ok: true };
    },
    archive: async () => { throw new Error('Unexpected archive'); },
    ...overrides,
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await server.connect(remote);
  await client.connect(local);
  const run = async (name: string, args: Args = {}, signal?: AbortSignal) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, { signal }));
  return { client, run, calls };
}

function expectError(response: CallToolResult, code: string) {
  assert.equal(response.isError, true);
  const error = response.structuredContent?.error as Args;
  assert.equal(error.code, code);
  assert.deepEqual(response.content, [{ type: 'text', text: JSON.stringify({ error }) }]);
}

test('stdio initializes without Chrome and reports no connected profiles', { timeout: 15000 }, async t => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'server/index.ts'],
    env: { DREAMBROWSER_RUN_DIR: resolve('.tmp/mcp', randomUUID()) },
  });
  const client = new Client({ name: 'stdio-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.name, 'dreambrowser');
  const list = await client.callTool({ name: 'browser_profiles' });
  assert.deepEqual(list.structuredContent, { profiles: [] });
  expectError(CallToolResultSchema.parse(await client.callTool({ name: 'browser_tabs' })), 'DISCONNECTED');
});

test('advertises the complete, closed tool surface and routes ordinary calls with profile removed', async t => {
  const { client, run, calls } = await connect(t);
  const url = 'https://example.org/示例';
  const ref = 'el_2';
  const examples: Record<string, Args> = {
    browser_status: {}, browser_tabs: {}, browser_open: { url }, browser_close: { tab },
    browser_back: { tab }, browser_navigate: { tab, url }, browser_snapshot: { tab },
    browser_click: { tab, ref }, browser_type: { tab, ref, text: '' }, browser_select: { tab, ref, value: '' },
    browser_scroll: { tab, deltaY: -5000 }, browser_screenshot: { tab },
    browser_wait: { tab, text: '完成', timeoutMs: 30000 }, browser_read: { tab, limit: 40000, cursor },
    browser_find: { tab, text: '例' }, browser_links: { tab }, browser_images: { tab },
    browser_cancel: { taskId: randomUUID() }, browser_view_image: { tab, ref: img },
  };
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    [...Object.keys(examples), 'browser_profiles', 'browser_save_article', 'browser_save_image',
     'browser_video_analyze','browser_video_result','browser_video_frames','browser_video_transcript','browser_save_video','browser_video_release'].sort());
  assert.ok(tools.every(tool => tool.inputSchema.additionalProperties === false));
  const read = tools.find(tool => tool.name === 'browser_read')!;
  assert.equal(read.annotations?.readOnlyHint, true);
  assert.deepEqual(read.inputSchema.required, ['tab']);
  assert.equal(tools.find(tool => tool.name === 'browser_click')?.annotations?.readOnlyHint, false);
  assert.equal(tools.find(tool => tool.name === 'browser_save_article')?.annotations?.readOnlyHint, false);
  for (const [name, args] of Object.entries(examples)) {
    const result = await run(name, { ...args, profileId: first.profileId });
    assert.deepEqual(calls.at(-1), { profileId: first.profileId, name, args });
    if (name === 'browser_screenshot' || name === 'browser_view_image') {
      assert.deepEqual(result.content, [{ type: 'image', mimeType: 'image/png', data: png }]);
      assert.equal(result.structuredContent, undefined);
    } else {
      assert.deepEqual(result.structuredContent, { ok: true });
      assert.deepEqual(result.content, [{ type: 'text', text: '{"ok":true}' }]);
    }
  }
});

test('rediscovers profiles on each call, never falls back from a stale or ambiguous profile', async t => {
  let connected = [{ ...first, extra: 'hidden' }, { ...second, extra: 'hidden' }];
  const { run, calls } = await connect(t, { profiles: async () => connected });
  assert.deepEqual((await run('browser_profiles')).structuredContent, { profiles: [first, second] });
  expectError(await run('browser_tabs'), 'PROFILE_REQUIRED');
  await run('browser_tabs', { profileId: second.profileId });
  connected = connected.slice(0, 1);
  expectError(await run('browser_tabs', { profileId: second.profileId }), 'PROFILE_NOT_FOUND');
  await run('browser_tabs');
  connected = [];
  expectError(await run('browser_tabs'), 'DISCONNECTED');
  assert.deepEqual(calls.map(call => call.profileId), [second.profileId, first.profileId]);
});

test('rejects malformed arguments and private operations before discovery or dispatch', async t => {
  let probes = 0;
  const { run, calls } = await connect(t, { profiles: async () => { probes++; return [first]; } });
  const invalid: Array<[string, Args]> = [
    ['browser_video_analyze',{}], ['browser_video_analyze',{tab,url:'https://youtu.be/abcd1234567'}],
    ['browser_video_analyze',{tab,extraArgs:'--exec'}], ['browser_video_analyze',{tab,cookies:'firefox'}],
    ['browser_video_analyze',{fileName:'../../secrets.mp4'}],['browser_video_analyze',{fileName:'x.mp4',tab}],
    ['browser_video_analyze',{tab,language:'en --flag'}],['browser_video_transcript',{videoId:tab,offset:-1}],
    ['browser_video_analyze',{tab,maxHeight:0}], ['browser_video_analyze',{tab,samples:99}],
    ['browser_video_result',{videoId:tab,waitMs:99999}], ['browser_video_frames',{videoId:tab,times:[]}],
    ['browser_video_frames',{videoId:tab,times:[-1]}],['browser_video_frames',{videoId:tab,times:[1,2,3,4,5,6,7]}],
    ['browser_video_release',{videoId:'../file'}],['browser_save_video',{videoId:tab,folder:'..'}],
    ['browser_status', { mediaConfig:true }], ['browser_status', { speechEnabled:true }],
    ['browser_save_article',{tab,exportDir:'external'}],['browser_save_video',{videoId:tab,exportDir:'external'}],
    ['browser_video_analyze',{fileName:'test.mp4',inboxDir:'external'}],
    ['browser_video_analyze',{fileName:'a.mp4',modelDir:'D:\\Speech'}],
    ['browser_video_analyze',{fileName:'a.mp4',cacheDir:'D:\\Cache'}],
    ['browser_status', { tab }], ['browser_profiles', { profileId: first.profileId }],
    ['browser_tabs', { profileId: '../bad' }], ['browser_close', { tab: 5 }],
    ['browser_read', { tab, cursor: 'not-a-cursor' }], ['browser_read', { tab, limit: 999 }],
    ['browser_read', { tab, limit: 40001 }], ['browser_read', { tab, limit: '2000' }],
    ['browser_wait', { tab, text: 'x', timeoutMs: 30001 }], ['browser_find', { tab, text: ' ' }],
    ['browser_click', { tab, ref: 'input[type=password]' }], ['browser_select', { tab, ref: 'x' }],
    ['browser_type', { tab, ref: 'x', text: 'a'.repeat(4097) }], ['browser_cancel', { taskId: '5' }],
    ['browser_save_image', { tab, ref: 'https://example.org/abc.png' }],
    ['browser_save_image', { tab, ref: img, url: 'https://example.org/abc.png' }],
    ['browser_save_article', { tab, folder: '../bad' }], ['browser_save_article', { tab, folder: 'NUL' }],
    ['browser_save_article', { tab, includeImages: 1 }],
  ];
  for (const deltaY of [0, 1.5, -5001, 5001]) invalid.push(['browser_scroll', { tab, deltaY }]);
  for (const url of ['file:///x', 'javascript:void(0)', 'https://u:p@example.org/', 'https://@example.org/',
    'https:///example.org', 'http://a\\b', 'https://a\nb']) invalid.push(['browser_open', { url }]);
  for (const [name, args] of invalid) expectError(await run(name, args), 'INVALID_ARGUMENT');
  for (const name of ['browser_image', 'browser_export_check', 'browser_eval', 'browser_cdp', 'constructor']) {
    expectError(await run(name, { tab }), 'UNKNOWN_TOOL');
  }
  assert.equal(probes, 0);
  assert.deepEqual(calls, []);
});

test('exports bind internal dispatch to the requested profile and grant', async t => {
  const { run, calls } = await connect(t, {
    profiles: async () => [first, second],
    archive: async (name, args, dispatch, signal) => {
      assert.equal(args.profileId, undefined);
      await dispatch('browser_export_check', { tab: args.tab }, signal);
      const isImage = name === 'browser_save_image';
      return dispatch(isImage ? 'browser_image' : 'browser_read', isImage ? { tab, ref: args.ref } : { tab }, signal);
    },
  });
  const args = { profileId: second.profileId, tab, folder: '渲染资料' };
  assert.deepEqual((await run('browser_save_article', { ...args, includeImages: false })).structuredContent, { ok: true });
  assert.deepEqual((await run('browser_save_image', { ...args, ref: img })).structuredContent, { ok: true });
  assert.deepEqual(calls.map(c => c.name), ['browser_export_check', 'browser_read', 'browser_export_check', 'browser_image']);
  assert.ok(calls.every(c => c.profileId === second.profileId && c.args.tab === tab));
  const denied = await connect(t, {
    archive: async (_name, _args, dispatch, signal) => dispatch('browser_read', { tab: randomUUID() }, signal),
  });
  expectError(await denied.run('browser_save_article', { tab }), 'EXPORT_SCOPE');
  assert.deepEqual(denied.calls, []);
});

test('returns public errors and filters unexpected exceptions and corrupt screenshots', async t => {
  const { run } = await connect(t, {
    call: async (_id, name) => {
      if (name === 'browser_screenshot') return { mimeType: 'text/html', data: 'private' };
      if (name === 'browser_tabs') throw new BrowserError('PAUSED', '已暂停。');
      throw new Error('private');
    },
  });
  expectError(await run('browser_tabs'), 'PAUSED');
  expectError(await run('browser_screenshot', { tab }), 'INVALID_SCREENSHOT');
  const failure = await run('browser_status');
  expectError(failure, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(failure), /private/);
});

for (const mode of ['cancel', 'disconnect'] as const) {
  test('MCP ' + mode + ' aborts in-flight native work', { timeout: 5000 }, async t => {
    let entered!: () => void;
    let stopped!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const aborted = new Promise<void>(resolve => { stopped = resolve; });
    const { client, run } = await connect(t, {
      call: async (_id, _name, _args, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { stopped(); reject(signal.reason); }, { once: true });
        entered();
      }),
    });
    const controller = new AbortController();
    const rejected = assert.rejects(run('browser_wait', { tab, text: 'x' }, controller.signal));
    await started;
    if (mode === 'cancel') controller.abort();
    else await client.close();
    await Promise.all([rejected, aborted]);
  });
}
