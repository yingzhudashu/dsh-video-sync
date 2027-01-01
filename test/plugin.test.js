import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, name, inject, VERSION } from '../index.js';

function makeCtx(services = {}) {
  const commands = new Map();
  const disposers = [];
  return {
    commands,
    disposers,
    ctx: {
      get(key) { return services[key]; },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      },
      commands: {
        register(definition) {
          commands.set(definition.name, definition);
          return () => commands.delete(definition.name);
        },
      },
    },
  };
}

test('plugin manifest version matches the runtime version', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, VERSION);
  assert.equal(name, 'video-generator-sync');
  assert.deepEqual(inject, ['commands']);
});

test('local mode registers the slash command and validates usage', async () => {
  const { ctx, commands, disposers } = makeCtx({ agents: { get: () => undefined } });
  try {
    apply(ctx, { mode: 'local' });
    const command = commands.get('video-sync');
    assert.ok(command);
    const result = await command.handler({ rawInput: 'bogus', agent: {}, attachments: [] });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /Usage: \/video-sync/);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
  }
});

test('server mode registers the command and attaches a delivered session in-process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-server-'));
  const sessionId = 'session-test';
  const projectDir = '--project--';
  const sessionDir = path.join(root, 'sessions', projectDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'x');
  const workspace = {
    title: 'demo',
    sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
  };
  const registry = { get: (id) => (id === 'workspace-test' ? workspace : undefined) };
  const { ctx, commands, disposers } = makeCtx({ workspaceRegistry: registry });
  try {
    apply(ctx, {
      mode: 'server',
      serverRoot: root,
      serverSessionRoot: path.join(root, 'sessions'),
      serverSessionProjectDir: projectDir,
      serverWorkspaceId: 'workspace-test',
      sessionId,
      pollMs: 100000,
    });
    const command = commands.get('video-sync');
    assert.ok(command);
    const refreshed = await command.handler({ rawInput: 'refresh', agent: {}, attachments: [] });
    assert.equal(refreshed.kind, 'success');
    assert.deepEqual(workspace.sessionIds, [sessionId]);
    const status = await command.handler({ rawInput: 'status', agent: {}, attachments: [] });
    assert.match(status.text, /attached: yes/);
    assert.match(status.text, /plugin: @local\/video-generator-sync 1\.1\.0/);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
