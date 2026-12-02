import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const packageDir = join(fileURLToPath(new URL('.', import.meta.url)), 'dist/package');
const config = JSON.parse(await readFile(join(packageDir, 'mcp.json'), 'utf8'));
const plugin = JSON.parse(await readFile(join(packageDir, 'plugin.json'), 'utf8'));
const packageInfo = JSON.parse(await readFile(join(packageDir, 'PACKAGE-INFO.json'), 'utf8'));
assert.equal(plugin.version, '0.2.1');
assert.equal(packageInfo.version, plugin.version);
assert.match(packageInfo.serverSha256, /^[a-f0-9]{64}$/);
assert.match(packageInfo.editorSha256, /^[a-f0-9]{64}$/);
assert.equal(packageInfo.credentialsBundled, false);
for (const [path, expected] of [
  ['server/services/api/dist/main.mjs', packageInfo.serverSha256],
  ['server/apps/editor-web/dist/index.html', packageInfo.editorSha256],
]) {
  const actual = createHash('sha256').update(await readFile(join(packageDir, path))).digest('hex');
  assert.equal(actual, expected, `Empreinte incohérente : ${path}`);
}
const server = config.mcpServers['manifest-local'];
const args = server.args.map((arg) => arg.replaceAll('${PLUGIN_ROOT}', packageDir));
const cwd = server.cwd.replaceAll('${PLUGIN_ROOT}', packageDir);
const transport = new StdioClientTransport({
  command: server.command,
  args,
  cwd,
});
const client = new Client({ name: 'manifest-desktop-package-smoke', version: '0.1.0' });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert(tools.some((tool) => tool.name === 'open_designer'));
  assert(tools.some((tool) => tool.name === 'start_chatgpt_sign_in'));
  assert(tools.some((tool) => tool.name === 'get_chatgpt_auth_status'));
  assert(tools.some((tool) => tool.name === 'cancel_chatgpt_sign_in'));
  assert(tools.some((tool) => tool.name === 'disconnect_chatgpt'));
  const opened = await client.callTool({ name: 'open_designer', arguments: {} });
  assert.equal(opened.isError, undefined);
  assert.equal(opened.structuredContent?.storage, 'memory-m0');
  const seeded = await client.callTool({ name: 'open_designer', arguments: { userRequest: 'Affiche un fond noir.', backgroundColor: '#000000' } });
  assert.equal(seeded.isError, undefined);
  assert.equal(seeded._meta?.launchContext?.userRequest, 'Affiche un fond noir.');
  assert.equal(seeded._meta?.launchContext?.backgroundColor, '#000000');
  assert.equal(seeded._meta?.project?.contentHash, opened._meta?.project?.contentHash);
  const resource = await client.readResource({ uri: 'ui://design/editor.html' });
  assert.equal(resource.contents[0]?.mimeType, 'text/html;profile=mcp-app');
  assert(resource.contents[0]?.text?.includes('Manifest'));
  console.log(JSON.stringify({
    command: server.command,
    pluginVersion: plugin.version,
    packageInfo,
    tools: tools.map((tool) => tool.name),
    opened: opened.structuredContent,
    resourceMimeType: resource.contents[0].mimeType,
    htmlBytes: Buffer.byteLength(resource.contents[0].text ?? '', 'utf8'),
  }, null, 2));
} finally {
  await client.close();
}
