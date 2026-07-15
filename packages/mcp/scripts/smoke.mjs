import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const child = spawn(process.execPath, ['dist/index.js'], {
  env: { ...process.env, PT_TOKEN: 'pt_test_smoke', PT_API_URL: 'http://127.0.0.1:1' },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const requests = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'package-smoke', version: '1' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
];
for (const request of requests) child.stdin.write(JSON.stringify(request) + '\n');

const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
let failure = '';
child.stderr.on('data', (chunk) => { failure += chunk; });

for await (const line of createInterface({ input: child.stdout })) {
  const message = JSON.parse(line);
  if (message.id !== 2) continue;
  clearTimeout(timer);
  child.kill();
  const tools = message.result?.tools;
  if (!Array.isArray(tools) || tools.length !== 20) {
    throw new Error(`expected 20 MCP tools, got ${Array.isArray(tools) ? tools.length : 'invalid response'}`);
  }
  console.log(`MCP package smoke passed: ${tools.length} tools`);
  process.exit(0);
}

clearTimeout(timer);
throw new Error(`MCP server exited before tools/list: ${failure.trim()}`);
