import type { IPlugin, PluginContext, HookContext, HookResult, IncomingMessage } from '../types/openwa';
import { FlowEngine, FlowNode, SessionFlow } from './flow-engine.ts';
import { isBroadcastJid } from './jid.ts';
import { errorText } from './send-outcome.ts';
import { typedText } from './typed-text.ts';

export interface MenuNode {
  key: string;
  text: string;
  options?: MenuNode[];
}

export interface ChatFlowConfig {
  flow: SessionFlow;
  respondInGroups: boolean;
}

/** Convert the config's array-of-nodes (editor-friendly) into the engine's keyed FlowNode map. */
export function toFlowNodes(nodes: unknown): Record<string, FlowNode> | undefined {
  if (!Array.isArray(nodes) || nodes.length === 0) return undefined;
  const out: Record<string, FlowNode> = {};
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') throw new Error('chat-flow: each option must be an object');
    const n = raw as Record<string, unknown>;
    const key = String(n.key ?? '').trim();
    const text = String(n.text ?? '');
    if (!key) throw new Error('chat-flow: each option needs a non-empty "key"');
    if (key === '__proto__') throw new Error('chat-flow: option key "__proto__" is not allowed');
    if (!text) throw new Error(`chat-flow: option "${key}" needs "text"`);
    // Object.hasOwn (not a bare `out[key]`): an operator may name a key "toString"/"constructor"/etc.,
    // which would hit the inherited Object.prototype member and throw a spurious "duplicate".
    if (Object.hasOwn(out, key)) throw new Error(`chat-flow: duplicate option key "${key}"`);
    out[key] = { text, options: toFlowNodes(n.options) };
  }
  return out;
}

export function parseConfig(raw: Record<string, unknown>): ChatFlowConfig {
  const greeting = String(raw.greeting ?? '');
  if (!greeting) throw new Error('chat-flow: greeting is required');
  const options = toFlowNodes(raw.options);
  if (!options) throw new Error('chat-flow: at least one menu option is required');
  const trigger = String(raw.trigger ?? '').trim();
  return { flow: { trigger, greeting, options }, respondInGroups: raw.respondInGroups === true };
}

/** How often to sweep abandoned flow states from storage (state TTL is 15 min). */
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;

// Responder band: an in-flow state machine is more specific than keyword rules but less specific than a
// command prefix. Already claims correctly via `continue: !handled`.
const HOOK_PRIORITY = 75;

export default class ChatFlow implements IPlugin {
  private ctx: PluginContext | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  async onEnable(ctx: PluginContext): Promise<void> {
    this.ctx = ctx;
    parseConfig(ctx.config); // fail-fast: surface invalid config at enable, not per-message
    ctx.registerHook(
      'message:received',
      hook => this.onMessage(ctx, hook as HookContext<IncomingMessage>),
      HOOK_PRIORITY,
    );
    // Reclaim states abandoned before this enable, then keep sweeping — lazy per-key expiry only fires
    // when a conversation messages again, so an abandoned flow would otherwise linger in storage forever.
    void FlowEngine.sweepExpired(ctx).catch(() => {});
    this.stopSweep(); // idempotent: clear any timer from a prior enable before starting a fresh one
    this.sweepTimer = setInterval(() => void FlowEngine.sweepExpired(ctx).catch(() => {}), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  // The platform passes the new config as the 2nd arg, but for a sessionScoped plugin ctx.config is already
  // the resolved per-session slice — read that (re-parsing _newConfig would lose the per-session merge).
  async onConfigChange(ctx: PluginContext, _newConfig: Record<string, unknown>): Promise<void> {
    parseConfig(ctx.config); // re-validate on change (fail-fast feedback in the dashboard)
  }

  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    if (!this.ctx) return { healthy: false, message: 'chat-flow: not enabled' };
    try {
      const cfg = parseConfig(this.ctx.config);
      return {
        healthy: true,
        message: `chat-flow: ${Object.keys(cfg.flow.options ?? {}).length} root option(s)`,
      };
    } catch (e) {
      return { healthy: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  async onDisable(): Promise<void> {
    this.stopSweep();
  }

  async onUnload(): Promise<void> {
    this.stopSweep();
  }

  private stopSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private async onMessage(ctx: PluginContext, hook: HookContext<IncomingMessage>): Promise<HookResult> {
    if (hook.source !== 'Engine' || !hook.sessionId) return { continue: true };
    const m = hook.data;
    const text = m ? typedText(m) : '';
    // Two guards, both load-bearing. `!text.trim()` drops what carries no text at all: a sticker, a
    // voice note, an image sent without a caption. (A captioned image carries its caption and still
    // reaches the menu, deliberately.) With the documented empty `trigger` an empty body STARTED the
    // flow; with a flow already open it answered "Invalid option" to a photo and claimed the event
    // from sibling auto-repliers.
    if (!m || m.fromMe || !text.trim() || !m.chatId || !m.id) return { continue: true };
    // The type denylist drops what DOES carry text but was never typed at this menu. Since host 0.23.2
    // a shared contact card arrives with its full vCard as the body and a poll with its question, and an
    // 'order' carries its order note and a 'product' card its product title (on Baileys from 0.23.5, on
    // whatsapp-web.js from 0.42.1), so body alone no longer means "a human typed this". A 'location' has its map
    // picture there on whatsapp-web.js. 'unknown' is deliberately admitted: before host
    // 0.23.7 a tapped button or list reply arrives that way, and it is exactly what this plugin wants.
    // A second copy of a photo or video repeats the caption and carries `hdCopyOf` (Baileys from host 0.34.0,
    // both engines from 0.41.3); it must not advance the menu twice.
    if (m.isForwarded || m.hdCopyOf) return { continue: true };
    if (
      m.type === 'contact' ||
      m.type === 'poll' ||
      m.type === 'order' ||
      m.type === 'product' ||
      m.type === 'location'
    ) {
      return { continue: true };
    }

    let liveCfg;
    try {
      liveCfg = parseConfig(ctx.config);
    } catch (e) {
      ctx.logger.warn(`chat-flow: skipping message, config invalid: ${e instanceof Error ? e.message : String(e)}`);
      return { continue: true };
    }

    if (m.isGroup && !liveCfg.respondInGroups) return { continue: true };
    if (m.isGroup && !m.author) return { continue: true };
    // `isGroup` is a boolean over a five-way discriminator, so it cannot see a WhatsApp Channel: a
    // `@newsletter` post arrives flagged as a non-group chat and reads exactly like a 1:1 message.
    // Nothing filters it upstream (the host diverts only status broadcasts), so a channel this account
    // merely FOLLOWS drew a reply into a chat it can never post to, burning the per-chat slot and
    // logging a send failure per post. Broadcast-list ids are the same shape. Matched on the JID rather
    // than `msg.kind`, which the host only stamps from 0.10.8, below every floor in this catalogue.
    if (isBroadcastJid(m.chatId)) return { continue: true };
    try {
      // In a group, scope flow state to the sender so members don't clobber each other's menu position.
      const actor = m.isGroup ? m.author : undefined;
      const handled = await FlowEngine.processMessage(ctx, liveCfg.flow, hook.sessionId, m.chatId, text, m.id, actor, m.timestamp);
      return { continue: !handled };
    } catch (err) {
      ctx.logger.error('chat-flow: flow processing failed', errorText(err));
      return { continue: true };
    }
  }
}
