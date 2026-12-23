import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TranslationCoordinator, CoordinatorOptions, isUrlOrEmojiOnly } from './translation.coordinator';
import { formatCombinedReply } from './reply.formatter';
import {
  ChatGateway,
  ConfigStore,
  DetectResult,
  GroupState,
  InboundMessage,
  ParticipantState,
  Translator,
  TranslationLogger,
} from './ports';

// The shipped defaults, so every test below runs against what an operator actually gets.
const OPTS: CoordinatorOptions = {
  prefix: '/tr',
  minLength: 2,
  maxLength: 2000,
  denyReply: false,
  announceInGroups: false,
};

function freshState(over: Partial<GroupState> = {}): GroupState {
  return {
    sessionId: 's',
    chatId: 'g@g.us',
    active: false,
    participants: {},
    delegatedControllers: [],
    announced: false,
    ...over,
  };
}

function makeDeps(state: GroupState) {
  const saved: GroupState[] = [];

  // store spies
  const loadCalls: unknown[][] = [];
  const saveCalls: unknown[][] = [];
  const load = async (_sessionId: string, _chatId: string): Promise<GroupState> => {
    loadCalls.push([_sessionId, _chatId]);
    return state;
  };
  const save = async (s: GroupState): Promise<void> => {
    saveCalls.push([s]);
    saved.push(JSON.parse(JSON.stringify(s)) as GroupState);
  };

  // gateway spies
  const sendTextCalls: unknown[][] = [];
  const sendCombinedReplyCalls: unknown[][] = [];
  const getGroupAdminsCalls: unknown[][] = [];
  let getGroupAdminsImpl: () => Promise<string[]> = async () => [];
  const sendText = async (_sessionId: string, _chatId: string, _text: string): Promise<void> => {
    sendTextCalls.push([_sessionId, _chatId, _text]);
  };
  const sendCombinedReply = async (_sessionId: string, _chatId: string, _quotedId: string, _text: string): Promise<void> => {
    sendCombinedReplyCalls.push([_sessionId, _chatId, _quotedId, _text]);
  };
  const getGroupAdmins = async (_sessionId: string, _chatId: string): Promise<string[]> => {
    getGroupAdminsCalls.push([_sessionId, _chatId]);
    return getGroupAdminsImpl();
  };
  const resolveCanonicalWidCalls: unknown[][] = [];
  // Default: the host resolves nothing, which is the pre-existing behaviour every older test asserts.
  let resolveCanonicalWidImpl: (wid: string) => Promise<string | null> = async () => null;
  const resolveCanonicalWid = async (_sessionId: string, _wid: string): Promise<string | null> => {
    resolveCanonicalWidCalls.push([_sessionId, _wid]);
    return resolveCanonicalWidImpl(_wid);
  };
  let members: string[] | null = null; // the group cannot be read
  const getGroupMembers = async (): Promise<string[] | null> => members;

  // translator spies
  const detectCalls: unknown[][] = [];
  const translateCalls: unknown[][] = [];
  const languagesCalls: unknown[][] = [];
  const isHealthyCalls: unknown[][] = [];
  let detectImpl: (text: string) => Promise<DetectResult> = async () => ({ lang: 'en', confidence: 0.99 });
  let translateImpl: (text: string, source: string, target: string) => Promise<string> = async () => '';
  let languagesResult: string[] = ['en', 'es', 'fr'];
  let isHealthyResult = true;
  const detect = async (text: string) => {
    detectCalls.push([text]);
    return detectImpl(text);
  };
  const translate = async (text: string, source: string, target: string): Promise<string> => {
    translateCalls.push([text, source, target]);
    return translateImpl(text, source, target);
  };
  const languages = async (): Promise<string[]> => {
    languagesCalls.push([]);
    return languagesResult;
  };
  const isHealthy = async (): Promise<boolean> => {
    isHealthyCalls.push([]);
    return isHealthyResult;
  };

  // logger spies
  const debugCalls: unknown[][] = [];
  const infoCalls: unknown[][] = [];
  const warnCalls: unknown[][] = [];
  const debug = (message: string, meta?: Record<string, unknown>) => { debugCalls.push([message, meta]); };
  const info = (message: string, meta?: Record<string, unknown>) => { infoCalls.push([message, meta]); };
  const warn = (message: string, meta?: Record<string, unknown>) => { warnCalls.push([message, meta]); };

  const store: ConfigStore = { load, save };
  const gateway: ChatGateway = { sendText, sendCombinedReply, getGroupAdmins, getGroupMembers, resolveCanonicalWid };
  const translator: Translator = { detect, translate, languages, isHealthy };
  const logger: TranslationLogger = { debug, info, warn };

  const mocks = {
    load: { calls: loadCalls },
    save: { calls: saveCalls },
    sendText: { calls: sendTextCalls },
    sendCombinedReply: { calls: sendCombinedReplyCalls },
    getGroupAdmins: {
      calls: getGroupAdminsCalls,
      mockResolvedValue: (v: string[]) => { getGroupAdminsImpl = async () => v; },
      mockRejectedValue: (e: unknown) => { getGroupAdminsImpl = () => Promise.reject(e); },
    },
    resolveCanonicalWid: {
      calls: resolveCanonicalWidCalls,
      mockResolvedValue: (v: string | null) => { resolveCanonicalWidImpl = async () => v; },
      mockRejectedValue: (e: unknown) => { resolveCanonicalWidImpl = () => Promise.reject(e); },
      mockImplementation: (fn: (wid: string) => Promise<string | null>) => { resolveCanonicalWidImpl = fn; },
    },
    getGroupMembers: { mockResolvedValue: (v: string[] | null) => { members = v; } },
    detect: {
      calls: detectCalls,
      mockResolvedValue: (v: DetectResult) => { detectImpl = async () => v; },
      mockRejectedValue: (e: unknown) => { detectImpl = () => Promise.reject(e); },
    },
    translate: {
      calls: translateCalls,
      mockResolvedValue: (v: string) => { translateImpl = async () => v; },
      mockImplementation: (fn: (t: string, s: string, tgt: string) => Promise<string>) => { translateImpl = fn; },
    },
    languages: {
      calls: languagesCalls,
      mockResolvedValue: (v: string[]) => { languagesResult = v; },
    },
    isHealthy: {
      calls: isHealthyCalls,
      mockReturnValue: (v: boolean) => { isHealthyResult = v; },
    },
    debug: { calls: debugCalls },
    info: { calls: infoCalls },
    warn: { calls: warnCalls },
  };

  return {
    store,
    gateway,
    translator,
    logger,
    saved,
    mocks,
  };
}

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: 'M1',
    chatId: 'g@g.us',
    body: 'hello',
    author: '111@c.us',
    isGroup: true,
    fromMe: false,
    mentionedIds: [],
    ...over,
  };
}

describe('TranslationCoordinator', () => {
  test('ignores non-group and fromMe messages', async () => {
    const { store, gateway, translator, mocks } = makeDeps(freshState());
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    assert.deepEqual(await c.handleMessage('s', msg({ isGroup: false })), { swallow: false });
    assert.deepEqual(await c.handleMessage('s', msg({ fromMe: true })), { swallow: false });
    assert.equal(mocks.sendText.calls.length, 0);
  });

  // Regression: enabling this plugin used to post an unsolicited introduction into a group the first
  // time it saw any message there. Per group, so a single enable announced the bot into every group
  // the account belonged to — on a personal WhatsApp that is every group the person is in. The
  // introduction is now opt-in, and this asserts the DEFAULT, which is the value that shipped harm.
  test('says nothing in a group it has never seen before (announcement off by default)', async () => {
    const { store, gateway, translator, mocks } = makeDeps(freshState());
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg());
    assert.deepEqual(res, { swallow: false }, 'an ordinary group message is not claimed');
    assert.equal(mocks.sendText.calls.length, 0, 'the plugin must not speak until it is addressed');
  });

  test('announces once per group when the operator opts in', async () => {
    const state = freshState();
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, announceInGroups: true });
    await c.handleMessage('s', msg());
    assert.equal(mocks.sendText.calls.length, 1);
    assert.equal(saved.at(-1)?.announced, true, 'the group is marked so the intro is not repeated');
  });

  // The intro is still reachable on demand — which is why suppressing it costs nothing.
  test('replies with the help text when asked, whatever the announcement setting', async () => {
    const { store, gateway, translator, mocks } = makeDeps(freshState());
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg({ body: '/tr help' }));
    assert.deepEqual(res, { swallow: true });
    assert.equal(mocks.sendText.calls.length, 1);
    assert.match(String(mocks.sendText.calls[0][2]), /Translation bot/);
  });

  test('activates only for an admin', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['111@c.us']);
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg({ body: '/tr on' }));
    assert.deepEqual(res, { swallow: true });
    assert.equal(saved.at(-1)?.active, true);
  });

  test('recognizes a resolved-lid admin once group ids share the @c.us dialect', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['628111@c.us']);
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg({ author: '628111@c.us', body: '/tr on' }));
    assert.deepEqual(res, { swallow: true });
    assert.equal(saved.at(-1)?.active, true);
  });

  test('regression guard: a raw @lid admin list does NOT match a resolved @c.us author', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['111@lid']);
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg({ author: '628111@c.us', body: '/tr on' }));
    assert.deepEqual(res, { swallow: true });
    assert.equal(saved.at(-1)?.active ?? false, false);
  });

  // Regression, reproduced live on an OpenWA 0.12.1 host: WhatsApp delivered the author as
  // `148004841455867@lid` while getGroupInfo listed that same person as `6281770008896@c.us`. The two
  // user numbers are unrelated, so a promoted admin was refused `/tr on` and the group had no working
  // administrator at all — its owner was the bot's own number, whose messages never reach this code.
  test('activates for an admin whose author id arrives in the @lid dialect', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['6281770008896@c.us']); // participant list, @c.us
    mocks.resolveCanonicalWid.mockResolvedValue('6281770008896@c.us'); // what the host resolves it to
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    const res = await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));

    assert.deepEqual(res, { swallow: true });
    assert.equal(saved.at(-1)?.active, true, 'the admin must be recognized across the lid/phone split');
  });

  test('a delegated controller named by phone number is recognized behind a @lid author', async () => {
    const state = freshState({ announced: true, delegatedControllers: ['6281770008896@c.us'] });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['999@c.us']); // not an admin — delegation is the only route
    mocks.resolveCanonicalWid.mockResolvedValue('6281770008896@c.us');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));

    assert.equal(saved.at(-1)?.active, true, '/tr grant stores @c.us, so it needs the same bridge');
  });

  test('still refuses a genuine non-admin after resolving their canonical id', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['6289999999999@c.us']);
    mocks.resolveCanonicalWid.mockResolvedValue('6281770008896@c.us'); // resolvable, but not an admin
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));

    assert.equal(saved.at(-1)?.active ?? false, false, 'resolution must not become a bypass');
  });

  test('does not spend a resolution round-trip when the direct comparison already authorizes', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['111@c.us']); // matches the default author directly
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ body: '/tr on' }));

    assert.equal(mocks.resolveCanonicalWid.calls.length, 0, 'the extra engine call is for denials only');
  });

  test('memoizes the canonical id across commands from the same author', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['6281770008896@c.us']);
    mocks.resolveCanonicalWid.mockResolvedValue('6281770008896@c.us');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));
    await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr off' }));

    assert.equal(mocks.resolveCanonicalWid.calls.length, 1, 'a lid<->phone binding does not change');
  });

  test('falls back to the direct comparison when the host cannot resolve the author', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['6281770008896@c.us']);
    mocks.resolveCanonicalWid.mockResolvedValue(null); // the host has no mapping for this contact
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));

    assert.equal(saved.at(-1)?.active ?? false, false, 'unresolvable must deny, never fail open');
  });

  test('rejects activation from a non-admin silently by default (denyReply false)', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['999@c.us']);
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg({ body: '/tr on' }));
    assert.deepEqual(res, { swallow: true });
    assert.equal(saved.at(-1)?.active ?? false, false);
    assert.equal(mocks.sendText.calls.length, 0, 'denyReply defaults false: a denied command must not reply');
  });

  test('replies "admins only" on a denied command when denyReply is enabled', async () => {
    const state = freshState({ announced: true });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue(['999@c.us']);
    const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, denyReply: true });
    const res = await c.handleMessage('s', msg({ body: '/tr on' }));
    assert.deepEqual(res, { swallow: true });
    assert.equal(saved.at(-1)?.active ?? false, false);
    assert.equal(mocks.sendText.calls.length, 1);
    assert.match(String((mocks.sendText.calls[0] as unknown[])[2]), /admins/i);
  });

  test('translates an active-group message into other participants languages (skipping the source)', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
        '222@c.us': { lang: 'es', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
      },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
    mocks.translate.mockResolvedValue('Hola');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const res = await c.handleMessage('s', msg({ author: '111@c.us', body: 'Hello' }));
    assert.deepEqual(res, { swallow: false });
    assert.ok(mocks.translate.calls.some(call => JSON.stringify(call) === JSON.stringify(['Hello', 'en', 'es'])));
    assert.ok(mocks.sendCombinedReply.calls.length > 0);
    assert.ok((mocks.sendCombinedReply.calls.at(-1) as string[])[3].includes('Hola'));
  });

  test('falls back to the sender language and never translates into the source when detection misfires', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 3, updatedAt: 'x' },
        '222@c.us': { lang: 'es', source: 'pinned', enabled: true, samples: 3, updatedAt: 'x' },
      },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'gl', confidence: 0.5 });
    mocks.translate.mockResolvedValue('Let me know');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ author: '222@c.us', body: 'Haber dime que debo darte' }));
    assert.equal(mocks.translate.calls.length, 1);
    assert.deepEqual(mocks.translate.calls[0], ['Haber dime que debo darte', 'es', 'en']);
    assert.ok(!mocks.translate.calls.some(call => (call as string[])[2] === 'es'));
  });

  test('learns a sender language only after a 2-message debounce', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 5, updatedAt: 'x' },
        '222@c.us': { lang: 'es', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
      },
    });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'fr', confidence: 0.99 });
    mocks.translate.mockResolvedValue('x');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ author: '111@c.us', body: 'Bonjour' }));
    assert.equal(saved.at(-1)?.participants['111@c.us'].lang, 'en');
    await c.handleMessage('s', msg({ author: '111@c.us', body: 'Salut' }));
    assert.equal(saved.at(-1)?.participants['111@c.us'].lang, 'fr');
  });

  test('every message a member writes renews when they were last seen, a pinned member included', async () => {
    const long = '2020-01-01T00:00:00.000Z';
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 5, updatedAt: 'x', seenAt: long },
        '222@c.us': { lang: 'es', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x', seenAt: long },
      },
    });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.translate.mockResolvedValue('x');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const before = Date.now();
    await c.handleMessage('s', msg({ author: '111@c.us', body: 'Hello there' }));
    await c.handleMessage('s', msg({ author: '222@c.us', body: 'Hello again' }));
    for (const wid of ['111@c.us', '222@c.us']) {
      assert.ok(Date.parse(saved.at(-1)!.participants[wid].seenAt!) >= before, wid);
    }
  });

  test('skips trivial messages below minLength', async () => {
    const state = freshState({ announced: true, active: true });
    const { store, gateway, translator, mocks } = makeDeps(state);
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ body: '.' }));
    assert.equal(mocks.detect.calls.length, 0);
    assert.equal(mocks.sendCombinedReply.calls.length, 0);
  });

  test('records the sender pushName on a translated message', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x' },
        '222@c.us': { lang: 'es', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x' },
      },
    });
    const { store, gateway, translator, logger, saved, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
    mocks.translate.mockResolvedValue('Hola');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: '111@c.us', body: 'Hello', pushName: 'Doug' }));
    assert.equal(saved.at(-1)?.participants['111@c.us'].pushName, 'Doug');
  });

  test('reconciles a misrouted @lid author via a uniquely-matching pushName', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        'liz@lid': { lang: 'es', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'Lizeth' },
        'doug@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'Doug' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 0.99 });
    mocks.translate.mockResolvedValue('I feel sick');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: 'doug@lid', pushName: 'Lizeth', body: 'Me siento mal' }));
    assert.ok(mocks.translate.calls.some(call => JSON.stringify(call) === JSON.stringify(['Me siento mal', 'es', 'en'])));
    assert.ok(mocks.sendCombinedReply.calls.length > 0);
    assert.ok(
      mocks.info.calls.some(call => {
        const [message, meta] = call as [string, Record<string, unknown>];
        return message === 'sender reconciled by pushName' && !/@lid|Lizeth/.test(JSON.stringify(meta));
      }),
    );
  });

  test('does not reconcile when the author already owns the pushName', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        'a@lid': { lang: 'es', source: 'pinned', enabled: true, samples: 1, updatedAt: 'x', pushName: 'Sam' },
        'b@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 1, updatedAt: 'x', pushName: 'Sam' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 0.99 });
    mocks.translate.mockResolvedValue('hi');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: 'a@lid', pushName: 'Sam', body: 'Hola amigo' }));
    assert.ok(
      !mocks.info.calls.some(call => (call as [string, unknown])[0] === 'sender reconciled by pushName'),
    );
    assert.ok(mocks.translate.calls.some(call => JSON.stringify(call) === JSON.stringify(['Hola amigo', 'es', 'en'])));
  });

  test('does not reconcile when the pushName is ambiguous across participants', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        'x@lid': { lang: 'fr', source: 'pinned', enabled: true, samples: 1, updatedAt: 'x', pushName: 'Xavier' },
        'a@lid': { lang: 'es', source: 'pinned', enabled: true, samples: 1, updatedAt: 'x', pushName: 'Sam' },
        'b@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 1, updatedAt: 'x', pushName: 'Sam' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'fr', confidence: 0.99 });
    mocks.translate.mockResolvedValue('x');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: 'x@lid', pushName: 'Sam', body: 'Bonjour tout le monde' }));
    assert.ok(
      !mocks.info.calls.some(call => (call as [string, unknown])[0] === 'sender reconciled by pushName'),
    );
    assert.ok(
      mocks.debug.calls.some(call => {
        const [message, meta] = call as [string, Record<string, unknown>];
        return message === 'ambiguous pushName; not reconciling' && meta?.candidates === 2 && !/@lid|Sam/.test(JSON.stringify(meta));
      }),
    );
  });

  test('engages the backstop instead of dropping when source != senderLang', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        'liz@lid': { lang: 'es', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'Lizeth' },
        'doug@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'Doug' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 0.99 });
    mocks.translate.mockResolvedValue('I feel sick');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: 'doug@lid', pushName: 'Doug', body: 'Me siento mal' }));
    assert.ok(
      mocks.warn.calls.some(call => {
        const [message, meta] = call as [string, Record<string, unknown>];
        return message === 'target backstop engaged (possible misroute or cross-language write)' && meta?.source === 'es';
      }),
    );
    assert.ok(mocks.translate.calls.some(call => JSON.stringify(call) === JSON.stringify(['Me siento mal', 'es', 'en'])));
    assert.ok(mocks.sendCombinedReply.calls.length > 0);
  });

  test('does not warn or translate when the group speaks only the source language', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        'a@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'A' },
        'b@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'B' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: 'a@lid', pushName: 'A', body: 'Hello there' }));
    assert.equal(mocks.translate.calls.length, 0);
    assert.equal(mocks.warn.calls.length, 0);
    assert.equal(mocks.sendCombinedReply.calls.length, 0);
  });

  test('warns on a failed translate call and still delivers the successful targets', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        's1@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'S1' },
        's2@lid': { lang: 'es', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'S2' },
        's3@lid': { lang: 'fr', source: 'pinned', enabled: true, samples: 5, updatedAt: 'x', pushName: 'S3' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
    mocks.translate.mockImplementation((_t: string, _s: string, target: string) =>
      target === 'fr' ? Promise.reject(new Error('boom')) : Promise.resolve('Hola'),
    );
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: 's1@lid', pushName: 'S1', body: 'Hello everyone' }));
    assert.ok(
      mocks.warn.calls.some(call => {
        const [message, meta] = call as [string, Record<string, unknown>];
        return message === 'translate call failed' && meta?.target === 'fr';
      }),
    );
    assert.ok(mocks.sendCombinedReply.calls.length > 0);
    assert.ok((mocks.sendCombinedReply.calls.at(-1) as string[])[3].includes('Hola'));
  });

  test('emits a decision debug log for each translated message', async () => {
    const state = freshState({
      announced: true,
      active: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x', pushName: 'D' },
        '222@c.us': { lang: 'es', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x', pushName: 'L' },
      },
    });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
    mocks.translate.mockResolvedValue('Hola');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
    await c.handleMessage('s', msg({ author: '111@c.us', pushName: 'D', body: 'Hello' }));
    assert.ok(
      mocks.debug.calls.some(call => {
        const [message, meta] = call as [string, Record<string, unknown>];
        return message === 'translate decision' && meta?.detected === 'en' && meta?.source === 'en' && meta?.sent === 1;
      }),
    );
  });

  test('a sender wid of __proto__ does not pollute Object.prototype', async () => {
    const { store, gateway, translator } = makeDeps(freshState({ active: true, announced: true }));
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ author: '__proto__', pushName: 'EVIL', body: 'hola amigo mio' }));
    const leaked = (Object.prototype as Record<string, unknown>).pushName;
    delete (Object.prototype as Record<string, unknown>).pushName; // cleanup regardless of assertion outcome
    assert.equal(leaked, undefined, 'Object.prototype must not be polluted via a crafted participant wid');
  });

  // A backend that answers 200 with a blank translation is real. The formatter prefixes every entry with
  // a flag and language code, so a blank one still renders a non-empty "🇪🇸 ES:" bubble — the emptiness
  // guard has to live where the translation is COLLECTED, not at the send.
  test('a blank translation is dropped, not shipped as a flag-only bubble', async () => {
    const state = freshState({
      active: true,
      announced: true,
      participants: {
        '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
        '222@c.us': { lang: 'es', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
      },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
    mocks.translate.mockResolvedValue('   ');   // 200 OK, but blank
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ author: '111@c.us', body: 'Hello' }));
    assert.ok(mocks.translate.calls.length > 0, 'guard: the translate path really ran');
    assert.equal(mocks.sendCombinedReply.calls.length, 0, 'a blank translation must not be sent');
  });

  test('concurrent first messages for the same group announce only once', async () => {
    let current: GroupState = freshState({ active: false, announced: false });
    const sends: string[] = [];
    const store: ConfigStore = {
      load: async () => { await Promise.resolve(); return JSON.parse(JSON.stringify(current)) as GroupState; },
      save: async (s: GroupState) => { await Promise.resolve(); current = JSON.parse(JSON.stringify(s)) as GroupState; },
    };
    const gateway: ChatGateway = {
      sendText: async (_s: string, _c: string, text: string) => { await Promise.resolve(); sends.push(text); },
      sendCombinedReply: async () => {},
      getGroupAdmins: async () => [],
      getGroupMembers: async () => null,
      resolveCanonicalWid: async () => null,
    };
    const translator: Translator = {
      detect: async () => ({ lang: 'en', confidence: 1 }), translate: async () => '',
      languages: async () => ['en'], isHealthy: async () => true,
    };
    // Opted in deliberately: the announcement is this test's observable for the per-chat lock, and
    // it is the one send that a load/save race could duplicate.
    const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, announceInGroups: true });
    await Promise.all([
      c.handleMessage('s', msg({ id: 'm1', body: 'hello there' })),
      c.handleMessage('s', msg({ id: 'm2', body: 'hello again' })),
    ]);
    assert.equal(sends.length, 1, 'the help announcement must be sent once, not duplicated by a load/save race');
  });
});

test('the skip filter stays linear on adversarial input', () => {
  // The filter was /^(?:\s|\p{Emoji}|https?:\/\/\S+)+$/u. `\p{Emoji}` matches ASCII digits, `#` and `*`
  // — they are keycap-sequence components — so it overlapped `\S+` in the URL branch and every extra
  // token multiplied the backtracking space. Measured on the real pattern: nine tokens over 145
  // characters took 5.5 s, while the same payload with letters took 0.0 ms. maxLength defaults to 2000,
  // and any member of a group with /tr on could send it. JS regex execution cannot be interrupted, so
  // this held the worker's event loop outright.
  const payload = `${Array(9).fill('http://11111111').join(' ')} a`;
  const started = performance.now();
  const skip = isUrlOrEmojiOnly(payload);
  const elapsed = performance.now() - started;

  assert.equal(skip, false, 'the trailing word makes this translatable, not skippable');
  assert.ok(elapsed < 100, `filter took ${elapsed.toFixed(1)} ms on ${payload.length} characters`);
});

test('the skip filter still recognises what it is meant to skip', () => {
  const flagOfEngland = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
  for (const skippable of [
    'https://example.com', 'http://a.co https://b.co', '👍', '👍 🎉', '   ', 'https://a.co 👍',
    '🇮🇩', '🇮🇩🇲🇾 👍🏽', '1️⃣', '1️⃣2️⃣ #️⃣', flagOfEngland,
  ]) {
    assert.equal(isUrlOrEmojiOnly(skippable), true, `should skip: ${JSON.stringify(skippable)}`);
  }
  for (const translatable of ['hello', 'https://a.co and text', 'lihat https://a.co ya', '1', '2024 #1', 'halo 👍', 'halo 🇮🇩']) {
    assert.equal(isUrlOrEmojiOnly(translatable), false, `should translate: ${JSON.stringify(translatable)}`);
  }
});

test('/tr help answers once per group per window, so a stranger cannot make the bot repeat', async () => {
  // The only reply this plugin gives an unauthorized user, and therefore the only command a stranger
  // can repeat to make the bot post into the group on every attempt. That is the amplification the
  // denial reply is opt-in to withhold, so the open command must be bounded the same way.
  const { store, gateway, translator, mocks } = makeDeps(freshState({ announced: true }));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  await c.handleMessage('s', msg({ body: '/tr help', author: 'stranger@c.us' }));
  assert.equal(mocks.sendText.calls.length, 1, 'the first ask is answered: the command is discoverable');

  for (let i = 0; i < 5; i++) {
    await c.handleMessage('s', msg({ body: '/tr help', author: 'stranger@c.us' }));
  }
  assert.equal(mocks.sendText.calls.length, 1, 'repeats inside the window post nothing');

  // A different group is a different bucket: bounding one must not silence another.
  await c.handleMessage('s', msg({ body: '/tr help', chatId: 'other@g.us', author: 'stranger@c.us' }));
  assert.equal(mocks.sendText.calls.length, 2);
});

test('/tr status is admin-gated: it publishes the participant roster', async () => {
  // The participant table is this plugin's own access-control state: who is ignored, who holds
  // delegated control, and the language learned for each member. It was answered for any member on
  // every attempt, which both disclosed that roster and handed back the amplification above.
  const state = freshState({
    announced: true,
    active: true,
    participants: { '111@c.us': { lang: 'en', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x' } },
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  mocks.getGroupAdmins.mockResolvedValue([]); // the sender is not an admin
  await c.handleMessage('s', msg({ body: '/tr status', author: 'stranger@c.us' }));
  assert.equal(mocks.sendText.calls.length, 0, 'a non-admin gets no roster');

  mocks.getGroupAdmins.mockResolvedValue(['boss@c.us']);
  await c.handleMessage('s', msg({ body: '/tr status', author: 'boss@c.us' }));
  assert.equal(mocks.sendText.calls.length, 1, 'an admin still gets it');
});

test('setlang and auto are admin-gated, so a member cannot make the bot reply on every attempt', async () => {
  // These two skipped authorization entirely when they targeted the sender, and parseCommand defaults
  // an absent target to `me`, so the plain `/tr setlang es` form was open to anyone. The confirmation
  // is unconditional, so any member could draw a bot post into the group per attempt: the same
  // amplification `/tr help` is bounded against, but unbounded, and it also let a non-admin pin their
  // own language. All three shipped descriptions say every command but help is admin-only.
  const state = freshState({ announced: true, active: true });
  const { store, gateway, translator, mocks } = makeDeps(state);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  mocks.getGroupAdmins.mockResolvedValue(['boss@c.us']); // the sender is not an admin
  for (let i = 0; i < 5; i++) {
    await c.handleMessage('s', msg({ body: '/tr setlang es', author: 'stranger@c.us' }));
    await c.handleMessage('s', msg({ body: '/tr auto', author: 'stranger@c.us' }));
  }
  assert.equal(mocks.sendText.calls.length, 0, 'a non-admin draws no reply at all (denyReply defaults off)');
  assert.equal(state.participants['stranger@c.us'], undefined, 'and pins nothing');

  // Guard rail: an admin still gets both commands, so the gate is what is being proved.
  await c.handleMessage('s', msg({ body: '/tr setlang es', author: 'boss@c.us' }));
  assert.equal(mocks.sendText.calls.length, 1);
});

test('records why a message was left untranslated when detect fails', async () => {
  // A dead or unreachable backend used to be indistinguishable from a group with nothing to translate:
  // detect() threw, the catch returned, and nothing was written anywhere. The only symptom an operator
  // sees is that translation stopped, so the cause has to be recorded where it happens.
  const state = freshState({
    announced: true,
    active: true,
    participants: {
      '111@c.us': { lang: 'en', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x' },
      '222@c.us': { lang: 'es', source: 'pinned', enabled: true, samples: 2, updatedAt: 'x' },
    },
  });
  const { store, gateway, translator, logger, mocks } = makeDeps(state);
  mocks.detect.mockRejectedValue(new Error('fetch refused: host not on the allowlist'));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);

  await c.handleMessage('s', msg({ body: 'hola a todos', author: '222@c.us' }));

  assert.equal(mocks.translate.calls.length, 0, 'nothing is translated when detection failed');
  const warned = mocks.warn.calls.find(
    (c2) => (c2[1] as { action?: string } | undefined)?.action === 'translation_detect_failed',
  );
  assert.ok(warned, 'the failure must leave a trace naming why');
  assert.match(String((warned![1] as { error?: string }).error), /allowlist/);
});

// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what WhatsApp queued while it was
// disconnected. Every member already saw those messages live, and a replay is not dispatched in send
// order, so a late translation is a burst of stale quote-replies and a late command can land reversed.
test('a message delivered late is not translated and teaches nothing', async () => {
  const state = freshState({
    announced: true,
    active: true,
    participants: {
      '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
      '222@c.us': { lang: 'es', source: 'learned', enabled: true, samples: 2, updatedAt: 'x' },
    },
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.detect.mockResolvedValue({ lang: 'es', confidence: 0.99 });
  mocks.translate.mockResolvedValue('hello everyone');
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  const res = await c.handleMessage('s', msg({ body: 'hola a todos', author: '222@c.us', late: true }));

  assert.deepEqual(res, { swallow: false }, 'conversation is passed on, late or not');
  assert.equal(mocks.detect.calls.length, 0);
  assert.equal(mocks.sendCombinedReply.calls.length, 0);
  assert.equal(mocks.save.calls.length, 0);
});

test('a late /tr command is claimed but not run', async () => {
  const state = freshState({ announced: true });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue(['111@c.us']);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  const res = await c.handleMessage('s', msg({ body: '/tr on', late: true }));

  assert.deepEqual(res, { swallow: true }, 'no other bot answers a control message addressed to this plugin');
  assert.equal(state.active, false);
  assert.equal(mocks.sendText.calls.length, 0);
  assert.equal(mocks.getGroupAdmins.calls.length, 0);
});

test('a late message does not draw the group introduction', async () => {
  const { store, gateway, translator, mocks } = makeDeps(freshState());
  const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, announceInGroups: true });

  await c.handleMessage('s', msg({ late: true }));

  assert.equal(mocks.sendText.calls.length, 0);
  assert.equal(mocks.save.calls.length, 0);
});

// From OpenWA 0.23.6 a whatsapp-web.js group read that outruns the protocol timeout throws where it
// used to return null. Both mean the same thing here: the admin list is unknown, so nobody is an admin.
test('an admin lookup that throws reads as an empty admin list', async () => {
  for (const denyReply of [false, true]) {
    const state = freshState({ announced: true });
    const { store, gateway, translator, logger, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockRejectedValue(new Error('WhatsApp Web did not answer the read of group g@g.us in time'));
    const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, denyReply }, logger);

    const res = await c.handleMessage('s', msg({ body: '/tr on' }));

    assert.deepEqual(res, { swallow: true });
    assert.equal(state.active, false);
    assert.equal(mocks.sendText.calls.length, denyReply ? 1 : 0, 'denyReply alone decides whether the sender is told');
    assert.ok(
      mocks.warn.calls.some((w) => (w[1] as { action?: string } | undefined)?.action === 'translation_admin_lookup_failed'),
    );
  }

  // A delegated controller is authorized from the plugin's own state, whatever the admin list says.
  const state = freshState({ announced: true, delegatedControllers: ['111@c.us'] });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockRejectedValue(new Error('timed out'));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  await c.handleMessage('s', msg({ body: '/tr on' }));
  assert.equal(state.active, true);
});

test('a canonical lookup that threw is not remembered', async () => {
  const state = freshState({ announced: true });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue(['6281770008896@c.us']);
  mocks.resolveCanonicalWid.mockRejectedValue(new Error('timed out'));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));
  assert.equal(state.active, false, 'no answer denies, never fails open');

  mocks.resolveCanonicalWid.mockResolvedValue('6281770008896@c.us');
  await c.handleMessage('s', msg({ author: '148004841455867@lid', body: '/tr on' }));
  assert.equal(state.active, true, 'the admin is recognized once the engine answers');
});

// The hook claims on isCommand alone and runs the command after it returns, so isCommand must agree
// with what handleMessage claims for the same message, under the configured prefix, late or not.
test('isCommand is true exactly when handleMessage claims the message', async () => {
  for (const prefix of ['/tr', '!t']) {
    const { store, gateway, translator } = makeDeps(freshState({ announced: true }));
    const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, prefix });
    const cases: Array<[Partial<InboundMessage>, boolean]> = [
      [{ body: `${prefix} on` }, true],
      [{ body: `${prefix} on`, isForwarded: true }, false],
      [{ body: `${prefix} on`, isGroup: false }, false],
      [{ body: `${prefix} on`, fromMe: true }, false],
      [{ body: `${prefix} on`, author: '' }, false],
      [{ body: prefix === '/tr' ? '!t on' : '/tr on' }, false],
      [{ body: 'hello' }, false],
    ];
    for (const [over, expected] of cases) {
      for (const late of [false, true]) {
        const m = msg({ ...over, late });
        const label = `${JSON.stringify(over)}, prefix ${prefix}, late ${late}`;
        assert.equal(c.isCommand(m), expected, label);
        assert.deepEqual(await c.handleMessage('s', m), { swallow: expected }, label);
      }
    }
  }
});

test('a forwarded message is translated for the group without teaching the forwarder language or running as a command', async () => {
  const state = freshState({
    active: true,
    announced: true,
    participants: {
      '111@c.us': { lang: 'en', source: 'learned', enabled: true, samples: 5, updatedAt: '' },
      '222@c.us': { lang: 'es', source: 'learned', enabled: true, samples: 5, updatedAt: '' },
      '333@c.us': { lang: 'fr', source: 'learned', enabled: true, samples: 5, updatedAt: '' },
    },
  });
  const { store, gateway, translator, logger, mocks } = makeDeps(state);
  mocks.translate.mockImplementation(async (t, s, tgt) => `[${s}->${tgt}] ${t}`);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);

  // 1. A cold-start participant forwarding a message does not create or lock a learned language entry.
  mocks.detect.mockResolvedValue({ lang: 'es', confidence: 0.99 });
  await c.handleMessage('s', msg({ author: '444@c.us', body: 'Hola amigos', isForwarded: true }));
  assert.equal(state.participants['444@c.us'], undefined);
  assert.equal(mocks.save.calls.length, 0);
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /EN:/);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /FR:/);

  // 2. Two consecutive forwards in another language do not switch the forwarder's learned language,
  // and the forwarder's own language ('en') stays in the target set without triggering backstop.
  mocks.sendCombinedReply.calls.length = 0;
  mocks.warn.calls.length = 0;
  mocks.detect.mockResolvedValue({ lang: 'es', confidence: 0.99 });
  await c.handleMessage('s', msg({ author: '111@c.us', body: 'Buenos dias', isForwarded: true }));
  await c.handleMessage('s', msg({ author: '111@c.us', body: 'Buenas noches', isForwarded: true }));
  assert.equal(state.participants['111@c.us'].lang, 'en');
  assert.equal(state.participants['111@c.us'].pendingLang, undefined);
  assert.equal(state.participants['111@c.us'].samples, 5);
  assert.equal(mocks.sendCombinedReply.calls.length, 2);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /EN:.*\[es->en] Buenos dias/s);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /FR:.*\[es->fr] Buenos dias/s);
  assert.equal(
    mocks.warn.calls.some((w) => (w[1] as { action?: string } | undefined)?.action === 'translation_backstop'),
    false,
  );

  // 3. A forwarded message in a language nobody in the group speaks uses detected as source, not sender.lang.
  mocks.sendCombinedReply.calls.length = 0;
  mocks.detect.mockResolvedValue({ lang: 'de', confidence: 0.99 });
  await c.handleMessage('s', msg({ author: '111@c.us', body: 'Guten Morgen', isForwarded: true }));
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /\[de->en] Guten Morgen/);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /\[de->es] Guten Morgen/);
  assert.match(mocks.sendCombinedReply.calls[0][3] as string, /\[de->fr] Guten Morgen/);

  // 4. A forwarded message starting with the command prefix is translated as text, never run as a command.
  mocks.sendCombinedReply.calls.length = 0;
  mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
  const res = await c.handleMessage('s', msg({ author: '111@c.us', body: '/tr off', isForwarded: true }));
  assert.deepEqual(res, { swallow: false });
  assert.equal(state.active, true);
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
});

test('caps concurrent translate calls per message while preserving target order', async () => {
  const langs = ['es', 'fr', 'de', 'id', 'pt', 'it', 'tr', 'ko', 'hi'];
  const participants: GroupState['participants'] = {
    'sender@c.us': { lang: 'en', source: 'pinned', enabled: true, samples: 1, updatedAt: '' },
  };
  langs.forEach((lang, idx) => {
    participants[`p${idx}@c.us`] = { lang, source: 'pinned', enabled: true, samples: 1, updatedAt: '' };
  });
  const state = freshState({ active: true, announced: true, participants });
  const { store, gateway, translator, logger, mocks } = makeDeps(state);

  let inFlight = 0;
  let maxInFlight = 0;
  mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0.99 });
  mocks.translate.mockImplementation(async (t, _s, tgt) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 10));
    inFlight--;
    return `[${tgt}] ${t}`;
  });

  const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
  await c.handleMessage('s', msg({ author: 'sender@c.us', body: 'Hello everyone' }));
  assert.ok(maxInFlight <= 4, `expected at most 4 concurrent translate calls, saw ${maxInFlight}`);
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
  const reply = String(mocks.sendCombinedReply.calls[0][3]);
  for (const lang of langs) {
    assert.match(reply, new RegExp(`\\[${lang}] Hello everyone`));
  }
});

test('announceInGroups persists announced before sending, and posts again only what surely was not sent', async () => {
  let persisted = freshState();
  let failSave = true;
  let failSend: string | null = null;
  const sends: string[] = [];
  const store: ConfigStore = {
    load: async () => JSON.parse(JSON.stringify(persisted)) as GroupState,
    save: async (s) => {
      if (failSave) throw new Error('Plugin storage quota exceeded');
      persisted = JSON.parse(JSON.stringify(s)) as GroupState;
    },
  };
  const { gateway, translator } = makeDeps(persisted);
  gateway.sendText = async (_s, _c, text) => {
    if (failSend) throw new Error(failSend);
    sends.push(text);
  };

  const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, announceInGroups: true });
  await assert.rejects(() => c.handleMessage('s', msg()), /quota exceeded/);
  assert.equal(sends.length, 0, 'must not spam an unpersisted announcement when storage save fails');

  failSave = false;
  failSend = 'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)';
  await c.handleMessage('s', msg());
  assert.equal(persisted.announced, false, 'a refused introduction is still owed');

  failSend = null;
  await c.handleMessage('s', msg());
  assert.equal(sends.length, 1);
  assert.equal(persisted.announced, true);

  // The host cannot tell whether this one went out, so posting it again could repeat it.
  persisted = freshState();
  failSend = "capability 'messages.sendText' timed out after 30000ms";
  await c.handleMessage('s', msg());
  failSend = null;
  await c.handleMessage('s', msg());
  assert.equal(sends.length, 1);
  assert.equal(persisted.announced, true);
});

test('a refused introduction does not cost the group the command that drew it', async () => {
  const state = freshState();
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue(['111@c.us']);
  gateway.sendText = () => Promise.reject(new Error('Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)'));
  const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, announceInGroups: true });

  // The answer of the command is refused as well; what it changed is stored.
  await assert.rejects(c.handleMessage('s', msg({ body: '/tr on' })), /quiet hours/);
  assert.equal(state.active, true);
});

test('a /tr help that draws the introduction is answered by it', async () => {
  const { store, gateway, translator, mocks } = makeDeps(freshState());
  const c = new TranslationCoordinator(translator, store, gateway, { ...OPTS, announceInGroups: true });
  await c.handleMessage('s', msg({ body: '/tr help' }));
  assert.equal(mocks.sendText.calls.length, 1);
});

test('a /tr help whose answer was refused is answered when it is asked again', async () => {
  const { store, gateway, translator, mocks } = makeDeps(freshState({ announced: true }));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  const { sendText } = gateway;
  gateway.sendText = () => Promise.reject(new Error('Session is not connected.'));
  await assert.rejects(c.handleMessage('s', msg({ body: '/tr help' })));
  gateway.sendText = sendText;
  await c.handleMessage('s', msg({ body: '/tr help' }));
  assert.equal(mocks.sendText.calls.length, 1);
});

test('non-numeric target returns help error instead of addressing phantom @c.us jid', async () => {
  const sends: string[] = [];
  const gateway = {
    sendText: async (_s: string, _c: string, text: string) => void sends.push(text),
    getGroupAdmins: async () => ['admin@c.us'],
  };
  let state = { sessionId: 's', chatId: 'g@g.us', active: true, participants: {}, delegatedControllers: [], announced: true };
  const store = { load: async () => state, save: async (next: typeof state) => { state = next; } };
  const translator = { detect: async () => ({ lang: 'en', confidence: 1 }), translate: async (t: string) => t, languages: async () => ['en', 'id'], isHealthy: async () => true };
  const c = new TranslationCoordinator(translator, store as never, gateway as never, OPTS);
  await c.handleMessage('s', msg({ body: '/tr setlang en invalid', author: 'admin@c.us', isGroup: true }));
  assert.equal(sends.length, 1);
  assert.match(sends[0], /Usage: \/tr setlang/);
});

test('a delegated @lid controller promoted to admin (listed as @c.us) can run /tr grant and /tr revoke', async () => {
  const sends: string[] = [];
  const gateway = {
    sendText: async (_s: string, _c: string, text: string) => void sends.push(text),
    getGroupAdmins: async () => ['628111@c.us'],
    resolveCanonicalWid: async (_s: string, wid: string) => (wid === '999@lid' ? '628111@c.us' : wid === '888@lid' ? '628222@c.us' : null),
  };
  let state = {
    sessionId: 's',
    chatId: 'g@g.us',
    active: true,
    participants: {},
    delegatedControllers: ['999@lid'],
    announced: true,
  };
  const store = { load: async () => state, save: async (next: typeof state) => { state = next; } };
  const translator = { detect: async () => ({ lang: 'en', confidence: 1 }), translate: async (t: string) => t, languages: async () => ['en', 'id'], isHealthy: async () => true };
  const c = new TranslationCoordinator(translator, store as never, gateway as never, OPTS);

  await c.handleMessage('s', msg({ body: '/tr grant @user', author: '999@lid', mentionedIds: ['888@lid'], isGroup: true }));
  assert.ok(state.delegatedControllers.includes('888@lid'));

  // Revoking by phone number removes the @lid entry granted by mention.
  await c.handleMessage('s', msg({ body: '/tr revoke 628222', author: '999@lid', isGroup: true }));
  assert.equal(state.delegatedControllers.includes('888@lid'), false);
  assert.equal(sends.length, 2);
});

// The two forms of one member's id, as the host gives them: WhatsApp's `@lid` and the phone number behind it.
const BUDI_LID = '777000000000002@lid';
const BUDI = '62811000002@c.us';
const ADMIN = '111@c.us';
const pairs = (known: Record<string, string>) => async (wid: string) => known[wid] ?? null;
const member = (over: Partial<ParticipantState> = {}): ParticipantState => ({
  lang: 'es', source: 'learned', enabled: true, samples: 3, updatedAt: '2026-01-01T00:00:00.000Z',
  seenAt: '2026-01-01T00:00:00.000Z', ...over,
});
const lastText = (mocks: ReturnType<typeof makeDeps>['mocks']) => String(mocks.sendText.calls.at(-1)?.[2]);

test('two members with the same display name are two participants', async () => {
  for (const [spanish, indonesian] of [['111@c.us', '222@c.us'], ['111@lid', '222@lid']]) {
    const state = freshState({ active: true, announced: true, participants: { [spanish]: member({ pushName: 'Ana' }) } });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'id', confidence: 90 });
    mocks.translate.mockImplementation(async (t, s, tgt) => `[${s}->${tgt}] ${t}`);
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    for (const body of ['selamat pagi', 'terima kasih']) {
      await c.handleMessage('s', msg({ author: indonesian, pushName: 'Ana', body }));
    }

    assert.equal(state.participants[spanish].lang, 'es', 'her language is not relearned from the other Ana');
    assert.equal(state.participants[indonesian]?.lang, 'id');
    assert.match(String(mocks.sendCombinedReply.calls.at(-1)?.[3]), /\[id->es] terima kasih/);
  }
});

test('a member ignored by phone number is not translated when their messages carry the @lid, and the other way round', async () => {
  for (const [stored, author, body, mentionedIds] of [
    [BUDI_LID, BUDI_LID, '/tr ignore 62811000002', []],
    [BUDI_LID, BUDI, '/tr ignore @budi', [BUDI_LID]],
    [BUDI, BUDI_LID, '/tr ignore @budi', [BUDI_LID]],
  ] as Array<[string, string, string, string[]]>) {
    const state = freshState({
      active: true,
      announced: true,
      participants: { [ADMIN]: member({ lang: 'en' }), [stored]: member() },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
    mocks.getGroupMembers.mockResolvedValue([ADMIN, BUDI]);
    mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
    mocks.translate.mockResolvedValue('hello');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ author: ADMIN, body, mentionedIds }));
    await c.handleMessage('s', msg({ author, body: 'hola amigo' }));

    assert.equal(mocks.sendCombinedReply.calls.length, 0, `${body}, stored ${stored}, author ${author}`);
    assert.equal(Object.keys(state.participants).length, 2, 'one entry for one person');

    await c.handleMessage('s', msg({ author: ADMIN, body: body.replace('ignore', 'unignore'), mentionedIds }));
    await c.handleMessage('s', msg({ author, body: 'hola amigo' }));
    assert.equal(mocks.sendCombinedReply.calls.length, 1, 'and included again by the same command');
  }
});

test('a number nobody in the group has is refused instead of stored', async () => {
  const state = freshState({ announced: true });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  mocks.getGroupMembers.mockResolvedValue([ADMIN, BUDI_LID]);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  for (const command of ['setlang en', 'auto', 'ignore', 'unignore', 'grant']) {
    await c.handleMessage('s', msg({ author: ADMIN, body: `/tr ${command} 62811000002` }));
    assert.match(lastText(mocks), /can't find that number in this group/, command);
  }
  assert.deepEqual(state.participants, {});
  assert.deepEqual(state.delegatedControllers, []);

  // Once the host knows whose number it is, the same command reaches the member, under the id they write with.
  mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
  await c.handleMessage('s', msg({ author: ADMIN, body: '/tr setlang es 62811000002' }));
  assert.equal(state.participants[BUDI_LID]?.lang, 'es');
  await c.handleMessage('s', msg({ author: ADMIN, body: '/tr grant 62811000002' }));
  assert.deepEqual(state.delegatedControllers, [BUDI_LID]);

  // A group the host cannot read gives no reason to refuse.
  mocks.getGroupMembers.mockResolvedValue(null);
  await c.handleMessage('s', msg({ author: ADMIN, body: '/tr ignore 62811000003' }));
  assert.equal(state.participants['62811000003@c.us']?.enabled, false);
});

test('two stored entries of one person become one, and what an admin chose wins', async () => {
  // What `/tr setlang`, `/tr auto` and `/tr ignore` with a number left beside the entry the messages use.
  const cases: Array<[ParticipantState, ParticipantState, Partial<ParticipantState>]> = [
    [member({ source: 'pinned', lang: 'id' }), member({ pushName: 'Budi' }), { source: 'pinned', lang: 'id', enabled: true }],
    [member({ lang: null, samples: 0 }), member({ pushName: 'Budi' }), { source: 'learned', lang: 'es', enabled: true }],
    [member({ lang: null, samples: 0, enabled: false }), member({ pushName: 'Budi' }), { lang: 'es', enabled: false }],
  ];
  for (const [byNumber, byMessages, expected] of cases) {
    const state = freshState({
      active: true,
      announced: true,
      participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: byNumber, [BUDI_LID]: byMessages },
    });
    const { store, gateway, translator, saved, mocks } = makeDeps(state);
    mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
    mocks.translate.mockResolvedValue('hello');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    await c.handleMessage('s', msg({ author: BUDI_LID, pushName: 'Budi', body: 'hola amigo' }));

    const stored = saved.at(-1)!.participants;
    assert.deepEqual(Object.keys(stored), [ADMIN, BUDI_LID]);
    const { lang, source, enabled, pushName } = stored[BUDI_LID];
    assert.deepEqual({ lang, source, enabled, pushName }, { source: 'learned', ...expected, pushName: 'Budi' });
    assert.equal(mocks.sendCombinedReply.calls.length, expected.enabled ? 1 : 0);
  }
});

test('an ignored member whose id arrives in the other form is known by name while the host cannot relate the two', async () => {
  const run = async (stored: string, author: string) => {
    const state = freshState({
      active: true,
      announced: true,
      participants: { [ADMIN]: member({ lang: 'en' }), [stored]: member({ enabled: false, pushName: 'Budi' }) },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
    mocks.translate.mockResolvedValue('hello');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ author, pushName: 'Budi', body: 'hola amigo' }));
    return mocks.sendCombinedReply.calls.length;
  };
  assert.equal(await run(BUDI, BUDI_LID), 0);
  assert.equal(await run(BUDI_LID, BUDI), 0);
  assert.equal(await run('777000000000009@lid', BUDI_LID), 1, 'two ids of one kind are two people');
});

test('/tr revoke says so when the person holds no control, and removes them once the host can relate the ids', async () => {
  const state = freshState({ announced: true, delegatedControllers: [BUDI_LID] });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  await c.handleMessage('s', msg({ author: ADMIN, body: '/tr revoke 62811000002' }));
  assert.match(lastText(mocks), /holds no control here/);
  assert.deepEqual(state.delegatedControllers, [BUDI_LID]);

  mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
  await c.handleMessage('s', msg({ author: ADMIN, body: '/tr revoke 62811000002' }));
  assert.match(lastText(mocks), /Revoked control/, 'the earlier unanswered lookup is not held against it');
  assert.deepEqual(state.delegatedControllers, []);
});

test('an id the host could not relate is asked about again after a minute, and at once by a command', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const state = freshState({
    active: true,
    announced: true,
    participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member({ enabled: false }) },
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.detect.mockResolvedValue({ lang: 'en', confidence: 90 });
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  const asked = () => mocks.resolveCanonicalWid.calls.length;

  await c.handleMessage('s', msg({ author: '777000000000005@lid', body: 'hello there' }));
  await c.handleMessage('s', msg({ author: '777000000000005@lid', body: 'hello again' }));
  assert.equal(asked(), 1);

  t.mock.timers.tick(60_000);
  await c.handleMessage('s', msg({ author: '777000000000005@lid', body: 'hello once more' }));
  assert.equal(asked(), 2);

  mocks.getGroupAdmins.mockResolvedValue(['62811000005@c.us']);
  mocks.resolveCanonicalWid.mockImplementation(pairs({ '777000000000005@lid': '62811000005@c.us' }));
  await c.handleMessage('s', msg({ author: '777000000000005@lid', body: '/tr off' }));
  assert.equal(state.active, false);
});

test('nothing of an ignored member goes out while the host does not answer whose id it is', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (const budi of [undefined, member({ lang: 'es' })]) { // with an entry of the id they write under, or without
    const state = freshState({
      active: true,
      announced: true,
      participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member({ enabled: false }), ...(budi && { [BUDI_LID]: budi }) },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const write = () => c.handleMessage('s', msg({ author: BUDI_LID, body: 'buenos dias' }));

    mocks.resolveCanonicalWid.mockRejectedValue(new Error('WhatsApp Web did not answer the read of contact in time'));
    await write();
    await write();
    assert.equal(mocks.resolveCanonicalWid.calls.length, 1, 'asked once in five seconds, however many members there are');
    mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
    t.mock.timers.tick(5_000);
    await write();
    assert.equal(mocks.detect.calls.length, 0);
    assert.equal(state.participants[BUDI_LID].enabled, false, 'the two entries are one now');
  }
});

test('a lookup without an answer does not hold up a group where nobody is ignored', async () => {
  const state = freshState({
    active: true,
    announced: true,
    participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member({ lang: 'es' }) },
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
  mocks.translate.mockResolvedValue('good morning');
  mocks.resolveCanonicalWid.mockRejectedValue(new Error('timed out'));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  await c.handleMessage('s', msg({ author: BUDI_LID, body: 'buenos dias' }));
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
});

/** A store that keeps copies, as the host's storage does. */
function copyingStore(state: GroupState) {
  let stored = structuredClone(state);
  const store: ConfigStore = {
    load: async () => structuredClone(stored),
    save: async (next) => { stored = structuredClone(next); },
  };
  return { store, stored: () => stored };
}
const mixedGroup = () =>
  freshState({ active: true, announced: true, participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member() } });
/** Everything that does not wait for the backend is done after a turn of the loop. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('a reply the host refuses costs only the reply: what the message taught is kept', async () => {
  const { gateway, translator, mocks } = makeDeps(mixedGroup());
  const { store, stored } = copyingStore(mixedGroup());
  mocks.detect.mockResolvedValue({ lang: 'fr', confidence: 90 });
  mocks.translate.mockResolvedValue('hello');
  gateway.sendCombinedReply = () =>
    Promise.reject(new Error('Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)'));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  await assert.rejects(c.handleMessage('s', msg({ author: '333@c.us', body: 'bonjour' })), /quiet hours/);
  assert.equal(stored().participants['333@c.us']?.lang, 'fr');
});

test('a state that cannot be saved does not cost the group the translation', async () => {
  const { store, gateway, translator, logger, mocks } = makeDeps(mixedGroup());
  mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
  mocks.translate.mockResolvedValue('hello');
  store.save = () => Promise.reject(new Error('Plugin storage quota exceeded'));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
  await c.handleMessage('s', msg({ author: BUDI, body: 'hola amigo' }));
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
  assert.ok(mocks.warn.calls.some((w) => (w[1] as { action?: string }).action === 'translation_state_save_failed'));
});

test('/tr off is run at once while translations wait for a slow backend, and ends them', async () => {
  const { gateway, translator, mocks } = makeDeps(mixedGroup());
  const { store, stored } = copyingStore(mixedGroup());
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  mocks.translate.mockResolvedValue('hello');
  let answer!: (v: { lang: string; confidence: number }) => void;
  translator.detect = (text) => {
    mocks.detect.calls.push([text]);
    return new Promise((resolve) => { answer = resolve; });
  };
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  const waiting = ['uno dos', 'tres cuatro', 'cinco seis'].map((body) => c.handleMessage('s', msg({ author: BUDI, body })));
  await settle();
  void c.handleMessage('s', msg({ author: ADMIN, body: '/tr off' }));
  await settle();
  assert.equal(stored().active, false);
  assert.match(lastText(mocks), /deactivated/);

  answer({ lang: 'es', confidence: 90 });
  await Promise.all(waiting);
  assert.equal(mocks.detect.calls.length, 1, 'the waiting ones never reach the backend');
  assert.equal(mocks.sendCombinedReply.calls.length, 0);
});

test('a command that runs while a message is at the backend is not undone by that message', async () => {
  for (const step of ['detect', 'translate'] as const) {
    const { gateway, translator, mocks } = makeDeps(mixedGroup());
    const { store, stored } = copyingStore(mixedGroup());
    mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
    mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
    mocks.translate.mockResolvedValue('hello');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const call = translator[step] as (...args: string[]) => Promise<never>;
    (translator as unknown as Record<string, unknown>)[step] = async (...args: string[]) => {
      await held;
      return call(...args);
    };
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);

    const message = c.handleMessage('s', msg({ author: BUDI, body: 'hola amigo' }));
    await settle();
    const command = c.handleMessage('s', msg({ author: ADMIN, body: '/tr ignore @budi', mentionedIds: [BUDI] }));
    await settle();
    release();
    await Promise.all([message, command]);

    assert.equal(stored().participants[BUDI].enabled, false, step);
    assert.equal(mocks.sendCombinedReply.calls.length, 0, step);
  }
});

test('a translation that has waited more than a minute is dropped, with one warning for each burst', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { store, gateway, translator, logger, mocks } = makeDeps(mixedGroup());
  mocks.translate.mockImplementation(async (text) => text);
  translator.detect = async () => {
    t.mock.timers.tick(35_000); // a slow backend, inside its own timeout
    return { lang: 'es', confidence: 90 };
  };
  const c = new TranslationCoordinator(translator, store, gateway, OPTS, logger);
  const burst = (...bodies: string[]) => Promise.all(bodies.map((body) => c.handleMessage('s', msg({ author: BUDI, body }))));
  const posted = () => mocks.sendCombinedReply.calls.splice(0).map((call) => String(call[3]).replace(/^.*: /, ''));
  const warnings = () =>
    mocks.warn.calls.filter((w) => (w[1] as { action?: string }).action === 'translation_dropped_waiting').length;

  await burst('uno', 'dos', 'tres', 'cuatro', 'cinco');
  assert.deepEqual(posted(), ['uno', 'dos']);
  assert.equal(warnings(), 1);

  await burst('seis', 'siete', 'ocho');
  assert.deepEqual(posted(), ['seis', 'siete']);
  assert.equal(warnings(), 2);
});

test('a slow backend holds a few messages at a time, whichever group they come from', async () => {
  const { gateway, translator, mocks } = makeDeps(mixedGroup());
  const { store } = copyingStore(mixedGroup());
  const release: Array<() => void> = [];
  translator.detect = () => new Promise((resolve) => release.push(() => resolve({ lang: 'es', confidence: 90 })));
  mocks.translate.mockResolvedValue('hello');
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  const all = Array.from({ length: 9 }, (_, i) =>
    c.handleMessage('s', msg({ chatId: `g${i}@g.us`, author: BUDI, body: 'hola amigo' })),
  );
  await settle();
  assert.equal(release.length, 6);
  while (release.length > 0) {
    release.splice(0).forEach((go) => go());
    await settle();
  }
  await Promise.all(all);
  assert.equal(mocks.sendCombinedReply.calls.length, 9);
});

// LibreTranslate answers `en` with a confidence of 0 for a text it recognises no language in.
test('a message without a recognisable language is neither translated nor learned from', async () => {
  const state = mixedGroup();
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.translate.mockResolvedValue('hello');
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  mocks.detect.mockResolvedValue({ lang: 'en', confidence: 0 });
  for (const body of ['10:30', '???']) await c.handleMessage('s', msg({ author: BUDI, body }));
  assert.equal(mocks.sendCombinedReply.calls.length, 0);
  assert.equal(state.participants[BUDI].lang, 'es');

  // A compatible backend may send no confidence at all; that is not a 0.
  mocks.detect.mockResolvedValue({ lang: 'es' });
  await c.handleMessage('s', msg({ author: BUDI, body: 'hola amigo' }));
  assert.equal(mocks.sendCombinedReply.calls.length, 1);
});

test('/tr setlang takes a listed language in any case, or by the code LibreTranslate used before', async () => {
  const state = freshState({ announced: true });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  mocks.languages.mockResolvedValue(['en', 'pt', 'pt-BR', 'zh-Hans', 'zh-Hant']);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  for (const [typed, stored] of [
    ['zh-Hans', 'zh-Hans'], ['ZH-HANT', 'zh-Hant'], ['zh', 'zh-Hans'], ['zt', 'zh-Hant'],
    ['pt-br', 'pt-BR'], ['pb', 'pt-BR'], ['pt', 'pt'],
  ]) {
    await c.handleMessage('s', msg({ author: ADMIN, body: `/tr setlang ${typed}` }));
    assert.equal(state.participants[ADMIN].lang, stored, typed);
  }
  await c.handleMessage('s', msg({ author: ADMIN, body: '/tr setlang zh-xx' }));
  assert.match(lastText(mocks), /Unsupported language "zh-xx"/);
  assert.equal(state.participants[ADMIN].lang, 'pt');
});

test('two spellings of one language make one translation, and none for a member who speaks it', async () => {
  const participants = {
    [ADMIN]: member({ lang: 'en' }),
    '222@c.us': member({ lang: 'zh', source: 'pinned' }), // stored by a version that wrote the code as typed
    '333@c.us': member({ lang: 'zh-Hans' }),
  };
  const { store, gateway, translator, mocks } = makeDeps(freshState({ active: true, announced: true, participants }));
  mocks.translate.mockResolvedValue('translated');
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);

  mocks.detect.mockResolvedValue({ lang: 'en', confidence: 90 });
  await c.handleMessage('s', msg({ author: ADMIN, body: 'hello there' }));
  assert.equal(mocks.translate.calls.length, 1);

  mocks.translate.calls.length = 0;
  mocks.detect.mockResolvedValue({ lang: 'zh-Hans', confidence: 90 });
  await c.handleMessage('s', msg({ author: '222@c.us', body: '你好朋友' }));
  assert.deepEqual(mocks.translate.calls.map((call) => call[2]), ['en']);
});

test('a combined reply posted by this plugin on another number is not translated again', async () => {
  const languages = ['en', 'es', 'de', 'id', 'pt-BR', 'zh', 'zh-Hans', 'fil'];
  for (const lang of languages) {
    const state = freshState({
      active: true,
      announced: true,
      participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member({ lang }) },
    });
    const { store, gateway, translator, mocks } = makeDeps(state);
    mocks.detect.mockResolvedValue({ lang, confidence: 90 });
    mocks.translate.mockResolvedValue('translated');
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    const body = formatCombinedReply([{ lang, text: 'something said' }, { lang: 'fr', text: 'quelque chose' }]);
    await c.handleMessage('s', msg({ author: '999@c.us', body, quotes: true }));
    assert.equal(mocks.detect.calls.length, 0, body);
    assert.equal(state.participants['999@c.us'], undefined, body);
  }
});

test('a message that only looks like a combined reply is still translated', async () => {
  const state = freshState({
    active: true,
    announced: true,
    participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member({ lang: 'id' }) },
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.detect.mockResolvedValue({ lang: 'id', confidence: 90 });
  mocks.translate.mockResolvedValue('translated');
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  for (const over of [
    { body: 'ID: kartu saya hilang' }, // no quote
    { body: 'OK: besok jam tujuh', quotes: true }, // no language of the group
    { body: 'EN: kata gurunya', quotes: true }, // the plugin writes this one with its flag
  ]) {
    mocks.sendCombinedReply.calls.length = 0;
    await c.handleMessage('s', msg({ author: BUDI, ...over }));
    assert.equal(mocks.sendCombinedReply.calls.length, 1, over.body);
  }
});

test('an answer to a command, posted by this plugin on another number, is neither translated nor learned from', async () => {
  const { store, gateway, translator, mocks } = makeDeps(
    freshState({ announced: true, participants: { [ADMIN]: member({ lang: 'en' }), [BUDI]: member({ pushName: 'Budi' }) } }),
  );
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  mocks.getGroupMembers.mockResolvedValue([ADMIN, BUDI]);
  const asked = new TranslationCoordinator(translator, store, gateway, { ...OPTS, denyReply: true });
  const ask = (author: string, commands: string[], mentionedIds: string[] = []) =>
    commands.reduce(
      (before, body) => before.then(() => asked.handleMessage('s', msg({ author, body, mentionedIds })).then(() => {})),
      Promise.resolve(),
    );
  await ask(ADMIN, ['/tr help', '/tr status', '/tr on', '/tr off', '/tr setlang es', '/tr setlang xx', '/tr setlang es @x']);
  await ask(ADMIN, ['/tr auto', '/tr ignore 999', '/tr ignore @x', '/tr ignore me', '/tr unignore me']);
  await ask(ADMIN, ['/tr grant @budi', '/tr status', '/tr revoke @budi', '/tr revoke @budi'], [BUDI]);
  await ask('999@c.us', ['/tr on', '/tr grant me']);
  const answers = mocks.sendText.calls.map(call => String(call[2]));
  assert.equal(answers.length, 18);
  // As versions before 1.3.29 wrote them.
  answers.push('✅ Set 62811000002@c.us to es.', '✅ 777000000000002@lid set to auto-detect.', '✅ Ignoring 62811000002@c.us.');

  const state = freshState({ active: true, announced: true, participants: { [BUDI]: member({ lang: 'id' }) } });
  const other = makeDeps(state);
  other.mocks.translate.mockResolvedValue('translated');
  const c = new TranslationCoordinator(other.translator, other.store, other.gateway, OPTS);
  for (const body of answers) {
    await c.handleMessage('s', msg({ author: '999@c.us', body }));
    assert.equal(other.mocks.detect.calls.length, 0, body);
    assert.deepEqual(Object.keys(state.participants), [BUDI], body);
  }
  // What people write with the same beginning is translated.
  for (const body of [
    '✅ sudah selesai.',
    '✅ Set the table.',
    '✅ Including breakfast.',
    '⛔ Only group admins can post here.',
    "⚠️ I can't find that number, send it again",
    'Translation: see the next page',
    'Usage: one a day',
  ]) {
    other.mocks.sendCombinedReply.calls.length = 0;
    await c.handleMessage('s', msg({ author: '999@c.us', body }));
    assert.equal(other.mocks.sendCombinedReply.calls.length, 1, body);
  }
});

test('two numbers that cannot read what a message quotes stop after one round', async () => {
  const posts: string[] = [];
  const inbox: Array<{ to: number; author: string; body: string }> = [];
  const numbers = ['901@c.us', '902@c.us'];
  const bots = numbers.map((author, i) => {
    // No label in this group has a flag.
    const people = { [ADMIN]: member({ lang: 'id' }), [BUDI]: member({ lang: 'vi' }) };
    const { store, gateway, translator } = makeDeps(freshState({ active: true, announced: true, participants: people }));
    return new TranslationCoordinator(
      {
        ...translator,
        detect: async text => ({ lang: text.startsWith('VI') ? 'vi' : 'id', confidence: 90 }),
        translate: async text => text,
      },
      store,
      {
        ...gateway,
        sendCombinedReply: async (_s, _c, _quoted, body) => {
          posts.push(body);
          inbox.push({ to: 1 - i, author, body });
        },
      },
      OPTS,
    );
  });
  for (const to of [0, 1]) inbox.push({ to, author: ADMIN, body: 'selamat pagi' });
  while (inbox.length > 0 && posts.length < 40) {
    const { to, ...message } = inbox.shift()!;
    await bots[to].handleMessage('s', msg(message));
  }
  assert.deepEqual(posts, ['VI: selamat pagi', 'VI: selamat pagi', 'ID: VI: selamat pagi', 'ID: VI: selamat pagi']);
});

test('a mention is translated with the name of the member, and never as a number', async () => {
  const state = freshState({
    active: true,
    announced: true,
    participants: {
      [ADMIN]: member({ lang: 'en' }),
      [BUDI]: member({ pushName: 'Budi' }),
      '777000000000004@lid': member({ pushName: '+62 811-0000-004' }), // some have their number for a name
    },
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
  mocks.detect.mockResolvedValue({ lang: 'es', confidence: 90 });
  mocks.translate.mockImplementation(async (text) => text);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  const post = async (body: string, ...mentionedIds: string[]) => {
    mocks.sendCombinedReply.calls.length = 0;
    await c.handleMessage('s', msg({ author: BUDI, body, mentionedIds }));
    return mocks.sendCombinedReply.calls.map((call) => String(call[3]).replace(/^.*?: /, ''))[0];
  };

  assert.equal(await post('hola @62811000002 buenos dias', BUDI), 'hola @Budi buenos dias');
  assert.equal(await post('hola @777000000000002, ven', BUDI_LID), 'hola @Budi, ven');
  assert.equal(await post('hola @777000000000009 y @777000000000009', '777000000000009@lid'), 'hola @member y @member');
  assert.equal(await post('hola @777000000000004', '777000000000004@lid'), 'hola @…0004');
  assert.equal(await post('escribe a ana@123456789 hoy'), 'escribe a ana@123456789 hoy');
  assert.equal(await post('hola @777000000000002, ven', BUDI), 'hola @Budi, ven'); // named by the other id
  for (const body of ['camisetas @150000 cada una', 'pedidos a @081234567890']) {
    assert.equal(await post(body), body, 'a price or a phone number of a message that mentions nobody');
  }
  assert.equal(await post('hola @62811000002, son @150000', BUDI), 'hola @Budi, son @150000');
  assert.equal(await post('hola @777000000000002, son @150000', BUDI), 'hola @Budi, son @150000');
  for (const everybody of [[ADMIN, BUDI, '62811000003@c.us'], [BUDI_LID]]) {
    assert.equal(await post('oferta: camisetas @150000', ...everybody), 'oferta: camisetas @150000', 'mentioned without a word');
  }
  assert.ok(!mocks.detect.calls.some((call) => /@(62811|7770)/.test(String(call[0]))), 'no number at the backend');

  // Nothing but a mention is nothing to translate.
  mocks.detect.calls.length = 0;
  assert.equal(await post('@62811000002', BUDI), undefined);
  assert.equal(mocks.detect.calls.length, 0);
});

test('the status and every confirmation name a member by name and last four digits, never by number', async () => {
  const state = freshState({
    active: true,
    announced: true,
    participants: { [BUDI_LID]: member({ pushName: ' Budi\nSantoso ' }), '62811000003@c.us': member({ pushName: '62811000003' }) },
    delegatedControllers: [BUDI, '62811000004:7@c.us'],
  });
  const { store, gateway, translator, mocks } = makeDeps(state);
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  mocks.getGroupMembers.mockResolvedValue([ADMIN, BUDI]);
  mocks.resolveCanonicalWid.mockImplementation(pairs({ [BUDI_LID]: BUDI }));
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  const say = async (body: string) => {
    await c.handleMessage('s', msg({ author: ADMIN, body: `/tr ${body}`, mentionedIds: [BUDI_LID] }));
    const text = lastText(mocks);
    assert.doesNotMatch(text, /\d{5}/, body);
    return text;
  };

  const status = await say('status');
  assert.match(status, /• Budi Santoso \(…0002\): es \(learned\)/);
  assert.match(status, /• …0003: es/);
  assert.match(status, /Delegated controllers: Budi Santoso \(…0002\), …0004/);
  assert.equal(await say('setlang fr @budi'), '✅ Set Budi Santoso (…0002) to fr.');
  assert.equal(await say('auto 62811000002'), '✅ Budi Santoso (…0002) set to auto-detect.');
  assert.equal(await say('ignore @budi'), '✅ Ignoring Budi Santoso (…0002).');
  assert.equal(await say('unignore @budi'), '✅ Including Budi Santoso (…0002).');
  assert.equal(await say('revoke 62811000002'), '✅ Revoked control for Budi Santoso (…0002).');
  assert.match(await say('revoke 62811000002'), /^⚠️ Budi Santoso \(…0002\) holds no control here/);
  assert.equal(await say('grant 62811000002'), '✅ Granted control for Budi Santoso (…0002).');
});

test('/tr help says whether translation is on, and that the linked number is not read', async () => {
  for (const active of [true, false]) {
    const { store, gateway, translator, mocks } = makeDeps(freshState({ active, announced: true }));
    const c = new TranslationCoordinator(translator, store, gateway, OPTS);
    await c.handleMessage('s', msg({ body: '/tr help' }));
    assert.match(lastText(mocks), active ? /I am ON in this group/ : /I am OFF in this group/);
    assert.match(lastText(mocks), /from another number/);
  }
});

test('/tr status reports what the backend answers now', async () => {
  const { store, gateway, translator, mocks } = makeDeps(freshState({ announced: true }));
  mocks.getGroupAdmins.mockResolvedValue([ADMIN]);
  const c = new TranslationCoordinator(translator, store, gateway, OPTS);
  for (const healthy of [true, false]) {
    mocks.isHealthy.mockReturnValue(healthy);
    await c.handleMessage('s', msg({ author: ADMIN, body: '/tr status' }));
    assert.match(lastText(mocks), healthy ? /Translator: ok/ : /Translator: unreachable/);
  }
});
