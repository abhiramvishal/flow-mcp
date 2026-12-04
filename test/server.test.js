// Runs without Chrome: checks the server starts and exposes the expected tools over MCP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  return client;
}

test('lists the tools with schemas and annotations', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).filter((n) => !/^flow_(film|shot|studio)_/.test(n)).sort(),
    ['flow_audio_map', 'flow_credits', 'flow_download', 'flow_generate', 'flow_job', 'flow_list_media', 'flow_list_models', 'flow_login', 'flow_music_download', 'flow_music_generate', 'flow_music_job', 'flow_music_list', 'flow_music_login', 'flow_music_models', 'flow_music_status', 'flow_open_project', 'flow_screenshot', 'flow_status', 'flow_trash', 'flow_upload'],
  );
  const song = tools.find((t) => t.name === 'flow_music_generate');
  assert.deepEqual(song.inputSchema.required, ['sound']);
  assert.equal(song.inputSchema.properties.length_seconds.minimum, 60);
  assert.equal(tools.find((t) => t.name === 'flow_music_status').annotations.readOnlyHint, true);
  const generate = tools.find((t) => t.name === 'flow_generate');
  assert.deepEqual(generate.inputSchema.required, ['prompt']);
  assert.ok(generate.inputSchema.properties.start_frame);
  assert.equal(tools.find((t) => t.name === 'flow_status').annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === 'flow_trash').annotations.destructiveHint, true);
  await client.close();
});

test('sends usage instructions and the shot prompt', async () => {
  const client = await connect();
  assert.match(client.getInstructions(), /job_id/);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), ['flow_film', 'flow_shot']);
  await client.close();
});

test('rejects bad input before touching the browser', async () => {
  const client = await connect();
  const r = await client.callTool({ name: 'flow_generate', arguments: { prompt: '' } });
  assert.equal(r.isError, true);
  await client.close();
});
