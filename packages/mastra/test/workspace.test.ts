// A real Mastra Workspace + Agent over the provider, offline: the scripted model
// calls the workspace's own tools, which reach the in-memory API.
import { describe, expect, test } from 'bun:test';
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { PlatinumSandbox } from '../src/index.js';
import { FakePlatinumApi } from './fake-api.js';
import { scriptedModel } from './scripted-model.js';

describe('Mastra Workspace + Agent', () => {
  test('workspace init starts the sandbox; the agent tools run in it; destroy deletes it', async () => {
    const api = new FakePlatinumApi();
    const sandbox = new PlatinumSandbox({ client: api.client(), id: 'agent' });
    const workspace = new Workspace({ id: 'ws', name: 'offline', sandbox, filesystem: sandbox.filesystem });
    await workspace.init();
    expect(sandbox.status).toBe('running');
    expect(api.live().map((s) => s.name)).toEqual(['mastra-agent']);

    const seen = { prompts: [] as unknown[] };
    const agent = new Agent({
      id: 'offline-agent', name: 'offline-agent', instructions: 'Use the workspace tools.', workspace,
      model: scriptedModel([
        { tool: 'mastra_workspace_write_file', input: () => ({ path: 'notes/todo.txt', content: 'ship it\n' }) },
        { tool: 'mastra_workspace_execute_command', input: () => ({ command: 'echo from-the-sandbox' }) },
        { tool: 'mastra_workspace_execute_command', input: () => ({ command: 'serve', background: true }) },
        { tool: 'mastra_workspace_list_files', input: () => ({ path: 'notes' }) },
      ], seen),
    });
    const result = await agent.generate('Write a todo, run a command, start a server, list the notes.', { maxSteps: 8 });
    expect(result.text).toContain('mastra_workspace_write_file => Wrote');
    expect(result.text).toContain('mastra_workspace_execute_command => from-the-sandbox');
    expect(result.text).toMatch(/Started background process \(PID: p_[0-9a-f]+\)/);
    expect(result.text).toContain('todo.txt');
    // The sandbox's instructions reach the model's system prompt.
    expect(JSON.stringify(seen.prompts[0])).toContain('Platinum sandbox: an isolated microVM');
    expect(api.live()[0]!.files.get('/workspace/notes/todo.txt')!.toString()).toBe('ship it\n');

    await workspace.destroy();
    expect(sandbox.status).toBe('destroyed');
    expect(api.live()).toHaveLength(0);
  });
});
