import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createWorkspaceServer } from '../src/workspace/http-server.js';
import type { SessionRegistry, GlobalWorkspaceEvent } from '../src/workspace/session-registry.js';

test('大历史记录按背压发送，不因超过1MB断开，实时事件仍按顺序接在历史后', { timeout: 10000 }, async () => {
  const summary = { id: 'conversation', title: '测试', createdAt: 'now', updatedAt: 'now', model: 'test', status: 'running', busy: true };
  const entries: GlobalWorkspaceEvent[] = Array.from({ length: 200 }, (_, i) => ({ sequence: i + 1, cursor: i + 1,
    conversationId: 'conversation', summary, timestamp: 'now', event: 'assistant_message', text: '内容'.repeat(3000) }));
  const registry = {
    serverId: 'test-server',
    eventsAfter: () => [...entries], historyMissingAfter: () => false,
    subscribe: (listener: (event: GlobalWorkspaceEvent) => void) => {
      queueMicrotask(() => listener({ sequence: 201, cursor: 201, conversationId: 'conversation', summary, timestamp: 'now', event: 'live' }));
      return () => {};
    },
    close: async () => {},
  } as unknown as SessionRegistry;
  const config = JSON.parse(readFileSync(new URL('../ui.config.json', import.meta.url), 'utf8'));
  const app = createWorkspaceServer(registry, config);
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address(); assert(address && typeof address !== 'string');
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/events`, { signal: AbortSignal.timeout(5000) });
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let text = '';
    while (!text.includes('"event":"live"}\n\n')) {
      const { value, done } = await reader.read(); assert(!done); text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    const events = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).filter(event => event.cursor);
    assert.deepEqual(events.map(event => event.sequence), Array.from({ length: 201 }, (_, i) => i + 1));
  } finally { await app.close(); }
});
