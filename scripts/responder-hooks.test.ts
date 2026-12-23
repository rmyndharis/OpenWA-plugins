import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import AfterHours from '../after-hours/index.ts';
import FaqBot from '../faq-bot/index.ts';
import ChatFlow from '../chat-flow/index.ts';
import type { HookHandler, IPlugin, PluginContext } from '../types/openwa';

const cases: Array<[string, new () => IPlugin, Record<string, unknown>]> = [
  ['after-hours', AfterHours, { schedule: '{"thu":"09:00-17:00"}', timezone: 'UTC', awayMessage: 'Closed' }],
  ['faq-bot', FaqBot, { rules: '[{"mode":"contains","pattern":"hello","reply":"Hello"}]' }],
  ['chat-flow', ChatFlow, { greeting: 'Choose', trigger: 'hello', options: [{ key: '1', text: 'Done' }] }],
];

function memoryStorage() {
  const rows = new Map<string, unknown>();
  return {
    get: async (key: string) => rows.get(key) ?? null,
    set: async (key: string, value: unknown) => void rows.set(key, structuredClone(value)),
    delete: async (key: string) => void rows.delete(key),
    list: async () => [...rows.keys()],
  };
}

for (const [name, Plugin, config] of cases) {
  test(`${name} claims a message before a pending reply completes`, async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    let release!: () => void;
    let fail!: (error: Error) => void;
    const sending = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    const sent: string[] = [];
    const errors: unknown[] = [];
    let handler!: HookHandler;
    const ctx = {
      config,
      logger: { log() {}, debug() {}, warn() {}, error: (_message: string, error: unknown) => errors.push(error) },
      registerHook: (_event: string, h: HookHandler) => { handler = h; },
      storage: memoryStorage(),
      messages: { reply: async (_s: string, _c: string, id: string) => {
        sent.push(id);
        if (id === 'm1') await sending;
        return { messageId: 'sent', timestamp: 0 };
      } },
    } as unknown as PluginContext;
    const plugin = new Plugin();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await plugin.onEnable!(ctx);
      const fire = (id: string, body: string) => handler({
        event: 'message:received', source: 'Engine', sessionId: name, timestamp: new Date(),
        data: { id, body, chatId: '123@c.us', type: 'text', fromMe: false, isGroup: false },
      });
      const result = await Promise.race([
        fire('m1', 'hello'),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('hook waited for the send')), 100);
        }),
      ]);
      assert.equal(result.continue, false);
      assert.deepEqual(sent, ['m1']);
      if (name === 'chat-flow') {
        assert.equal((await fire('m2', '1')).continue, false);
        assert.deepEqual(sent, ['m1'], 'the second send waits for the greeting');
      }
      fail(new Error('send failed after the hook returned'));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(errors, ['send failed after the hook returned']);
      if (name === 'chat-flow') assert.deepEqual(sent, ['m1', 'm2']);
    } finally {
      clearTimeout(deadline);
      release();
      await plugin.onDisable?.(ctx);
      await plugin.onUnload?.(ctx);
      mock.timers.reset();
    }
  });
}

// A reconnect hands over the backlog of every chat at once, and the gateway refuses the 33rd open call of a plugin.
for (const [name, Plugin, config] of cases) {
  test(`${name} answers every chat of a backlog that exceeds the gateway's call limit`, async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const answered = new Set<string>();
    const errors: unknown[] = [];
    let open = 0;
    let most = 0;
    let handler!: HookHandler;
    const plugin = new Plugin();
    const ctx = {
      config,
      logger: { log() {}, debug() {}, warn() {}, error: (_message: string, error: unknown) => errors.push(error) },
      registerHook: (_event: string, h: HookHandler) => { handler = h; },
      storage: memoryStorage(),
      messages: { reply: async (_s: string, chatId: string) => {
        if (open >= 32) throw new Error('capability call rejected: too many concurrent capability calls (limit 32)');
        most = Math.max(most, ++open);
        await new Promise<void>(resolve => setImmediate(resolve));
        open--;
        answered.add(chatId);
        return { messageId: 'sent', timestamp: 0 };
      } },
    } as unknown as PluginContext;
    try {
      await plugin.onEnable!(ctx);
      const results = await Promise.all(Array.from({ length: 60 }, (_, i) => handler({
        event: 'message:received', source: 'Engine', sessionId: `${name}-backlog`, timestamp: new Date(),
        data: { id: `m${i}`, body: 'hello', chatId: `6289900000${10 + i}@c.us`, type: 'text', fromMe: false, isGroup: false },
      })));
      assert.ok(results.every(result => !result.continue), 'every message is claimed, so every one needs its reply');
      for (let turn = 0; turn < 20 && answered.size < 60; turn++) await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(errors, []);
      assert.equal(answered.size, 60);
      assert.ok(most <= 16, `half of the limit stays free for other calls, ${most} sends were open`);
    } finally {
      await plugin.onDisable?.(ctx);
      mock.timers.reset();
    }
  });
}

const completions: Array<{
  name: string; Plugin: new () => IPlugin; config: Record<string, unknown>;
  delay: number; firstFails: boolean; secondFails: boolean; expectedSends: number;
}> = [
  { name: 'FAQ matched cooldown', Plugin: FaqBot, config: cases[1][2], delay: 11_000, firstFails: true, secondFails: false, expectedSends: 2 },
  { name: 'FAQ fallback cooldown', Plugin: FaqBot, config: { rules: '[{"mode":"exact","pattern":"other","reply":"Other"}]', fallbackReply: 'Fallback', fallbackCooldownSec: 1 }, delay: 2_000, firstFails: true, secondFails: false, expectedSends: 2 },
  { name: 'away failure backoff', Plugin: AfterHours, config: { ...cases[0][2], cooldownSec: 1 }, delay: 2_000, firstFails: false, secondFails: true, expectedSends: 2 },
  { name: 'away zero-cooldown backoff', Plugin: AfterHours, config: { ...cases[0][2], cooldownSec: 0 }, delay: 0, firstFails: false, secondFails: true, expectedSends: 2 },
  { name: 'away successful retry', Plugin: AfterHours, config: { ...cases[0][2], cooldownSec: 1 }, delay: 2_000, firstFails: true, secondFails: false, expectedSends: 3 },
];

for (const scenario of completions) {
  test(`${scenario.name} survives an older send completing later`, async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    let release!: () => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    const sent: string[] = [];
    let handler!: HookHandler;
    const ctx = {
      config: scenario.config,
      registerHook: (_event: string, h: HookHandler) => { handler = h; },
      logger: { log() {}, debug() {}, warn() {}, error() {} },
      messages: { reply: async (_s: string, _c: string, id: string) => {
        sent.push(id);
        if (id === 'first') await pending;
        if (id === 'second' && scenario.secondFails) throw new Error('new send failed');
        return { messageId: 'sent', timestamp: 0 };
      } },
    } as unknown as PluginContext;
    try {
      const plugin = new scenario.Plugin();
      await plugin.onEnable!(ctx);
      const fire = (id: string) => handler({
        event: 'message:received', source: 'Engine', sessionId: 's1', timestamp: new Date(),
        data: { id, body: 'hello', chatId: '123@c.us', type: 'text', fromMe: false, isGroup: false },
      });
      await fire('first');
      mock.timers.tick(scenario.delay);
      await fire('second');
      if (scenario.firstFails) fail(new Error('old send failed'));
      else release();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (scenario.expectedSends === 3) mock.timers.tick(2_000);
      await fire('third');
      assert.equal(sent.length, scenario.expectedSends, 'old completion must not change the latest cooldown or backoff');
    } finally {
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      mock.timers.reset();
    }
  });
}
