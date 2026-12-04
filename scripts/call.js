// Call one tool of this server over MCP stdio, the way a client would.
//   node scripts/call.js flow_status
//   node scripts/call.js flow_generate '{"prompt":"a red kite","mode":"image","dry_run":true}'
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [name, json = '{}'] = process.argv.slice(2);
if (!name) {
  console.error('usage: node scripts/call.js <tool> [json-arguments]');
  process.exit(1);
}
const client = new Client({ name: 'flow-mcp-call', version: '1.0.0' });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../bin/flow-mcp.js', import.meta.url))] }),
);
const res = await client.callTool({ name, arguments: JSON.parse(json) }, undefined, { timeout: 960_000 });
for (const c of res.content) console.log(c.type === 'text' ? c.text : `[${c.type} ${c.mimeType || ''}]`);
await client.close();
process.exit(res.isError ? 1 : 0);
