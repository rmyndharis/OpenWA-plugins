import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type {
  PluginContext,
  HookContext,
  HookHandler,
  HookResult,
  IncomingMessage,
  PluginNetResponse,
} from "../types/openwa";
import { VoiceTranscriptionPlugin } from "./index.ts";

function voiceMsg(): IncomingMessage {
  return {
    id: "m1",
    from: "x@s.whatsapp.net",
    to: "y@s.whatsapp.net",
    chatId: "c1@s.whatsapp.net",
    body: "",
    type: "voice",
    timestamp: 0,
    fromMe: false,
    isGroup: false,
    media: {
      mimetype: "audio/ogg; codecs=opus",
      data: Buffer.from("AUDIO").toString("base64"),
      sizeBytes: 5,
    },
  };
}

function makeStorage() {
  const m = new Map<string, unknown>();
  return {
    get: async (k: string) => (m.has(k) ? m.get(k) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => [...m.keys()],
  };
}

function fakeContext(opts: {
  net: { fetch: (...a: unknown[]) => Promise<PluginNetResponse> };
  config?: Record<string, unknown>;
}) {
  let hook:
    | ((ctx: HookContext<IncomingMessage>) => Promise<HookResult>)
    | undefined;
  let priority: number | undefined;
  const ctx = {
    pluginId: "voice-transcription",
    manifest: { id: "voice-transcription" },
    config: {
      sttBaseUrl: "http://stt",
      deliveryWebhookUrl: "http://hook.local/in",
      ...opts.config,
    },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    storage: makeStorage(),
    registerHook: (
      event: string,
      handler: (c: HookContext<IncomingMessage>) => Promise<HookResult>,
      p?: number,
    ) => {
      if (event === "message:received") {
        hook = handler;
        priority = p;
      }
    },
    messages: {},
    engine: {},
    net: opts.net,
    hookManager: {},
  } as unknown as PluginContext;
  return { ctx, getHook: () => hook, getPriority: () => priority };
}

const answer = (body: string) =>
  ({ ok: true, status: 200, statusText: "", headers: {}, body }) as PluginNetResponse;

/** A backend that gives no answer until the test lets it, so that no note keeps its place from the tests behind it. */
function silentNet() {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  return { net: { fetch: () => released.then(() => answer('{"text":"x"}')) }, release };
}

const engineCtx = (data: IncomingMessage): HookContext<IncomingMessage> => ({
  event: "message:received",
  source: "Engine",
  sessionId: "s1",
  timestamp: new Date(0),
  data,
});

test("the message:received hook returns {continue:true} without awaiting STT (non-blocking)", async () => {
  // ctx.net.fetch does not resolve. If the hook awaited the STT round-trip, the call below would hang.
  const { net, release } = silentNet();
  const { ctx, getHook } = fakeContext({ net });
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  const hook = getHook();
  assert.ok(hook, "plugin must register a message:received hook");

  const hookCall = hook(engineCtx(voiceMsg()));
  const winner = await Promise.race([
    hookCall.then((r) => ({ result: r })),
    new Promise<string>((res) => setTimeout(() => res("timeout"), 250)),
  ]);
  assert.notEqual(
    winner,
    "timeout",
    "hook blocked on STT instead of returning immediately",
  );
  assert.deepEqual((winner as { result: HookResult }).result, {
    continue: true,
  });
  release();
});

// Transformer band (PLUGIN-STANDARD.md "Co-installation"): runs after the observers, before any
// responder. Must never claim — this plugin delivers a transcript out-of-band, so the contact's
// original message still needs whatever bot would otherwise answer it.
test("registers in the transformer band and never claims", async () => {
  const { net, release } = silentNet();
  const { ctx, getHook, getPriority } = fakeContext({ net });
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  assert.equal(getPriority(), 40);
  const result = await getHook()!(engineCtx(voiceMsg()));
  assert.equal(
    result.continue,
    true,
    "a transcriber must never take the message from a responder",
  );
  release();
});

test("does not start transcription for non-Engine sources", async () => {
  let fetched = false;
  const net = {
    fetch: async () => {
      fetched = true;
      return {
        ok: true,
        status: 200,
        statusText: "",
        headers: {},
        body: '{"text":"x"}',
      } as PluginNetResponse;
    },
  };
  const { ctx, getHook } = fakeContext({ net });
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  const result = await getHook()!({
    ...engineCtx(voiceMsg()),
    source: "Dashboard",
  });
  assert.deepEqual(result, { continue: true });
  await new Promise((r) => setImmediate(r)); // let any floated work run a tick
  assert.equal(fetched, false);
});

// Regression: the message hook must rebuild the coordinator when a coordinator-affecting config field
// changes (per-session override), and must NOT rebuild it when the config is unchanged (preserving the
// STT provider's circuit-breaker state across messages for the same backend).
test("coordinator rebuilds when coordinator-affecting config changes, is reused when unchanged", async () => {
  // Hold config by reference (fakeContext spreads it into a new object, hiding mutations). A custom
  // context mirrors what the host does: ctx.config is a live view of the firing session's resolved slice.
  const config: Record<string, unknown> = {
    sttBaseUrl: "http://stt-a",
    deliveryWebhookUrl: "http://hook.local/in",
  };
  let hook:
    | ((ctx: HookContext<IncomingMessage>) => Promise<HookResult>)
    | undefined;
  const net = {
    fetch: async () =>
      ({
        ok: true,
        status: 200,
        statusText: "",
        headers: {},
        body: '{"text":"x"}',
      }) as PluginNetResponse,
  };
  const ctx = {
    pluginId: "voice-transcription",
    manifest: { id: "voice-transcription" },
    config, // held by reference — mutations are visible to configSignature on the next hook fire
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    storage: makeStorage(),
    registerHook: (
      _event: string,
      handler: (c: HookContext<IncomingMessage>) => Promise<HookResult>,
    ) => {
      hook = handler;
    },
    messages: {},
    engine: {},
    net,
    hookManager: {},
  } as unknown as PluginContext;
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  assert.ok(hook, "hook registered");
  const coordAfterEnable = (plugin as unknown as { coordinator: unknown })
    .coordinator;
  assert.ok(coordAfterEnable, "coordinator built at enable");

  // Fire a hook WITHOUT changing config → coordinator must be reused (circuit breaker preserved).
  hook!(engineCtx(voiceMsg()));
  const coordUnchanged = (plugin as unknown as { coordinator: unknown })
    .coordinator;
  assert.strictEqual(
    coordUnchanged,
    coordAfterEnable,
    "coordinator reused for unchanged config",
  );

  // Change a coordinator-affecting field (sttBaseUrl) → coordinator must rebuild on next hook fire.
  config.sttBaseUrl = "http://stt-b";
  hook!(engineCtx(voiceMsg()));
  const coordRebuilt = (plugin as unknown as { coordinator: unknown })
    .coordinator;
  assert.notStrictEqual(
    coordRebuilt,
    coordAfterEnable,
    "coordinator rebuilt for changed config",
  );
});

// The host reports a plugin that implements no health check as HEALTHY, so every fail-open condition
// this plugin has (an open circuit breaker, a backend URL the host will refuse, no delivery configured
// at all) showed a green tile while nothing was being transcribed.
function healthCtx(config: Record<string, unknown>): PluginContext {
  return {
    config,
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    registerHook() {},
    net: { fetch: async () => ({ ok: true, status: 200, headers: {}, body: "{}" }) },
    storage: { get: async () => null, set: async () => {}, delete: async () => {}, list: async () => [] },
    messages: { sendText: async () => ({ messageId: "x", timestamp: 0 }), reply: async () => ({ messageId: "x", timestamp: 0 }) },
    conversations: { send: async () => ({}) },
  } as unknown as PluginContext;
}

test("healthCheck reports the states that were previously fail-open warn lines", async () => {
  const fresh = new VoiceTranscriptionPlugin();
  assert.equal((await fresh.healthCheck()).healthy, false, "not enabled is not healthy");

  const ok = new VoiceTranscriptionPlugin();
  await ok.onEnable(healthCtx({ sttBaseUrl: "https://stt.example.com", deliveryWebhookUrl: "https://hook.example.com" }));
  assert.equal((await ok.healthCheck()).healthy, true);

  for (const [label, config] of [
    ["sttBaseUrl is not a URL", { sttBaseUrl: "stt.example.com", deliveryWebhookUrl: "https://h.example.com" }],
    ["sttBaseUrl carries credentials", { sttBaseUrl: "https://u:p@stt.example.com", deliveryWebhookUrl: "https://h.example.com" }],
    ["sttBaseUrl carries query string", { sttBaseUrl: "https://stt.example.com?x=1", deliveryWebhookUrl: "https://h.example.com" }],
    ["delivery webhook unusable", { sttBaseUrl: "https://stt.example.com", deliveryWebhookUrl: "ftp://h.example.com" }],
    ["no delivery configured", { sttBaseUrl: "https://stt.example.com" }],
  ] as [string, Record<string, unknown>][]) {
    const p = new VoiceTranscriptionPlugin();
    await p.onEnable(healthCtx(config));
    const h = await p.healthCheck();
    assert.equal(h.healthy, false, `${label}: must be reported unhealthy`);
    assert.ok(h.message, `${label}: must say why`);
    // A credential in the URL must never be echoed into the health message, which the dashboard renders.
    assert.ok(!/u:p@/.test(h.message ?? ""), `${label}: must not echo the URL`);
  }
});

test("deliveryTimeoutMs is clamped to the range the manifest advertises", async () => {
  // The host never validates configSchema bounds. Unclamped, the advertised maximum expired together
  // with the host's 30s capability budget so a slow receiver surfaced as a capability timeout, and 0 or
  // below made plugin-net abort every delivery after 1ms.
  const read = async (deliveryTimeoutMs: unknown) => {
    const p = new VoiceTranscriptionPlugin();
    const cfg: Record<string, unknown> = { sttBaseUrl: "https://stt.example.com", deliveryWebhookUrl: "https://h.example.com" };
    if (deliveryTimeoutMs !== undefined) cfg.deliveryTimeoutMs = deliveryTimeoutMs;
    await p.onEnable(healthCtx(cfg));
    return JSON.parse((p as unknown as { configSignature(c: Record<string, unknown>): string }).configSignature(cfg))[7] as number;
  };
  assert.equal(await read(undefined), 5000, "default");
  assert.equal(await read(0), 1000, "zero would abort every delivery after 1ms");
  assert.equal(await read(-1), 1000, "negative likewise");
  assert.equal(await read(30000), 25000, "the advertised maximum is clamped below the host budget");
  assert.equal(await read(5000), 5000, "a sane value is untouched");
});

test("alternating per-session configs keep separate cached coordinator slots and recover cleanly on override fix", async () => {
  let baseUrl = "https://stt-a.example.com";
  let hookCb: HookHandler | undefined;
  let failOverride = false;
  const ctx = {
    get config() {
      return { sttBaseUrl: baseUrl, chatDelivery: "reply", enabledMessageTypes: ["text", "voice"] };
    },
    logger: { log() {}, warn() {}, error() {}, debug() {} },
    storage: { get: async () => null, set: async () => {}, delete: async () => {}, list: async () => [] },
    net: {
      fetch: async (url: string) => {
        if (failOverride && url.startsWith("https://stt-bad.example.com")) {
          return { ok: false, status: 503, statusText: "Down", headers: {}, body: "err" };
        }
        return { ok: true, status: 200, statusText: "OK", headers: {}, body: JSON.stringify({ text: "ok" }) };
      },
    },
    messages: { sendText: async () => {}, reply: async () => {} },
    registerHook: (_e: string, cb: HookHandler) => {
      hookCb = cb;
    },
  } as unknown as PluginContext;
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);

  // s2 uses an override that trips its STT breaker.
  failOverride = true;
  baseUrl = "https://stt-bad.example.com";
  for (let i = 0; i < 5; i++) {
    await hookCb!({
      event: "message:received",
      source: "Engine",
      sessionId: "s2",
      timestamp: new Date(),
      data: {
        id: `m-${i}`,
        chatId: "c@c.us",
        fromMe: false,
        isGroup: false,
        type: "voice",
        body: "",
        media: { mimetype: "audio/ogg", data: "T2dnUw==" },
      } as never,
    });
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal((plugin as unknown as { sessionSlots: Map<string, unknown> }).sessionSlots.size, 1);
  baseUrl = "https://stt-a.example.com";
  const health = await plugin.healthCheck();
  assert.equal(health.healthy, false, "open per-session override breaker must surface in healthCheck");
  assert.match(health.message ?? "", /session s2\b/);

  // Fixing s2 (reverting to base config or updating override) clears/replaces the broken slot at once.
  await hookCb!({
    event: "message:received",
    source: "Engine",
    sessionId: "s2",
    timestamp: new Date(),
    data: { id: "m-fixed", chatId: "c@c.us", fromMe: false, isGroup: false, type: "text", body: "hi" } as never,
  });
  assert.equal((plugin as unknown as { sessionSlots: Map<string, unknown> }).sessionSlots.size, 0);
  assert.equal((await plugin.healthCheck()).healthy, true, "health recovers once session override reverts to base");
});

test("enabling forgets voice note ids past their window with no further note, and the hourly check stops on disable", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_758_000_000_000 });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const day = 24 * 60 * 60 * 1000;
  const { ctx } = fakeContext({ net: { fetch: () => new Promise<PluginNetResponse>(() => {}) } });
  await ctx.storage.set("seen:gone", [["m-old", Date.now() - 4 * day]]);
  await ctx.storage.set("seen:s1", [["m-new", Date.now() - 2 * day]]);
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  await settle();
  assert.equal(await ctx.storage.get("seen:gone"), null, "expired at enable");
  assert.ok(await ctx.storage.get("seen:s1"), "inside its window");
  t.mock.timers.tick(day + 60 * 60 * 1000);
  await settle();
  assert.equal(await ctx.storage.get("seen:s1"), null, "expired by the hourly check");
  await plugin.onDisable(ctx);
  await ctx.storage.set("seen:s2", [["m", Date.now() - 4 * day]]);
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  await settle();
  assert.ok(await ctx.storage.get("seen:s2"), "no check runs after disable");
});

// The host takes 8 requests and 32 calls of one plugin at a time, and refuses the others at once.
test("a burst of voice notes loses none to the host's limits on open calls", async () => {
  let calls = 0;
  let requests = 0;
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const capability = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (calls >= 32) throw new Error("capability call rejected: too many concurrent capability calls (limit 32)");
    calls++;
    try {
      await turn();
      return await run(...args);
    } finally {
      calls--;
    }
  };
  const events: Array<{ sessionId: string; status: string; reason?: string }> = [];
  const { ctx, getHook } = fakeContext({
    net: {
      fetch: capability(async (url: unknown, init: unknown) => {
        if (requests >= 8) {
          throw new Error("too many concurrent net.fetch calls for plugin voice-transcription (max 8); retry shortly");
        }
        requests++;
        for (let i = 0; i < 5; i++) await turn();
        requests--;
        if (String(url).includes("hook.local")) events.push(JSON.parse((init as { body: string }).body));
        return answer('{"text":"hola"}');
      }),
    },
  });
  const storage = makeStorage();
  Object.assign(ctx, {
    storage: {
      get: capability(storage.get),
      set: capability(storage.set),
      delete: capability(storage.delete),
      list: capability(storage.list),
    },
  });
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  const sessions = Array.from({ length: 40 }, (_, i) => `burst${i}`);
  for (const sessionId of sessions) void getHook()!({ ...engineCtx(voiceMsg()), sessionId });
  for (let i = 0; i < 2000 && events.length < sessions.length; i++) await turn();
  assert.deepEqual(events.map((e) => e.reason ?? e.status), sessions.map(() => "completed"));
  assert.deepEqual(events.map((e) => e.sessionId), sessions);
});

test("the health check is green again once the circuit breaker has closed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_758_000_000_000 });
  const { ctx, getHook } = fakeContext({
    net: { fetch: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8000"); } },
  });
  const plugin = new VoiceTranscriptionPlugin();
  await plugin.onEnable(ctx);
  for (let i = 0; i < 5; i++) {
    await getHook()!(engineCtx({ ...voiceMsg(), id: `down${i}` }));
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await plugin.healthCheck()).healthy, false);
  t.mock.timers.tick(30_000);
  assert.equal((await plugin.healthCheck()).healthy, true);
});

// OpenWA stores the defaults of the manifest at the first load, so an installed plugin has the model of its version.
test("a stored model is used as it is, and the manifest's default where none is stored", async () => {
  const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
  const byDefault = manifest.configSchema.properties.model.default;
  assert.equal(byDefault, "Systran/faster-whisper-small");
  for (const [config, model] of [[{ model: "small" }, "small"], [{}, byDefault]] as const) {
    const asked: string[] = [];
    const events: Array<{ transcription: { model: string } }> = [];
    const { ctx, getHook } = fakeContext({
      config,
      net: {
        fetch: async (url: unknown, init: unknown) => {
          const { body } = init as { body: string | Buffer };
          if (String(url).includes("hook.local")) events.push(JSON.parse(String(body)));
          else asked.push(String(body).match(/name="model"\r\n\r\n(.*)\r\n/)![1]);
          return answer('{"text":"hola"}');
        },
      },
    });
    const plugin = new VoiceTranscriptionPlugin();
    await plugin.onEnable(ctx);
    await getHook()!(engineCtx(voiceMsg()));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(asked, [model]);
    assert.deepEqual(events.map((e) => e.transcription.model), [model]);
  }
});
