import { ChatGateway } from './core/ports';
import type { PluginMessagingCapability, PluginEngineReadCapability } from '../types/openwa';
import { limitHostCalls, sendWhenFree } from './host-calls.ts';

// The sends (16), the storage (4) and the backend (8) leave this many of the 32 calls the host lets a plugin have open.
const read = limitHostCalls((call: () => Promise<unknown>) => call(), 4);

interface GroupMemberLike {
  id?: string;
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
}
interface GroupInfoLike {
  participants?: GroupMemberLike[];
  owner?: string;
}

const memberIds = (members: GroupMemberLike[]): string[] =>
  members.map(p => p?.id).filter((id): id is string => typeof id === 'string' && id.length > 0);

/** An id both lookups may answer with; the `@lid` asked about, handed back, is no answer. */
const isPhoneId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && !id.endsWith('@lid');

/**
 * ChatGateway backed by the Tier-2 plugin capability surface: writes go through
 * `ctx.messages` (routed via MessageService, so persistence is preserved), and group-admin
 * reads through `ctx.engine`. It implements the same port the translation core already
 * depends on, so the coordinator/parser/formatter are reused unchanged.
 */
export class PluginChatGateway implements ChatGateway {
  constructor(
    private readonly messages: PluginMessagingCapability,
    private readonly engine: PluginEngineReadCapability,
  ) {}

  // Whatever the translation backend returned is forwarded straight through, and an empty result is a
  // real possibility (a backend that answers 200 with a blank translation). The host now rejects an
  // empty positional argument outright — "argument 2 must be a non-empty string" — so an empty
  // translation stopped being a blank WhatsApp bubble and became a thrown capability error, swallowed by
  // the coordinator's catch. Dropping it here keeps the failure quiet either way, but says why.
  async sendText(sessionId: string, chatId: string, text: string): Promise<void> {
    if (!text.trim()) return;
    await sendWhenFree(() => this.messages.sendText(sessionId, chatId, text));
  }

  async sendCombinedReply(sessionId: string, chatId: string, quotedMessageId: string, text: string): Promise<void> {
    if (!text.trim()) return;
    // A message whose id the engine could not read arrives with id '' and has nothing to quote; the host
    // rejects an empty quoted id, which dropped the translation and the state save behind it.
    await sendWhenFree(() =>
      quotedMessageId
        ? this.messages.reply(sessionId, chatId, quotedMessageId, text)
        : this.messages.sendText(sessionId, chatId, text),
    );
  }

  async getGroupAdmins(sessionId: string, chatId: string): Promise<string[]> {
    const info = await this.groupInfo(sessionId, chatId);
    if (!info) return [];
    const { participants, owner } = info;
    const admins = memberIds(participants.filter(p => p?.isAdmin || p?.isSuperAdmin));
    // Participant ids can be @c.us while authors arrive @lid, and the group `owner` is in the author's scheme. It
    // stands in for the creator's entry where the host cannot tell which one that is, and only while the list marks
    // a creator at all: `owner` goes on naming one who left and was added back as a plain member.
    if (
      typeof owner === 'string' &&
      owner &&
      !memberIds(participants).includes(owner) &&
      participants.some(p => p?.isSuperAdmin) &&
      (await this.resolveCanonicalWid(sessionId, owner).catch(() => null)) === null
    ) {
      admins.push(owner);
    }
    return admins;
  }

  async getGroupMembers(sessionId: string, chatId: string): Promise<string[] | null> {
    const info = await this.groupInfo(sessionId, chatId);
    return info && memberIds(info.participants);
  }

  private async groupInfo(sessionId: string, chatId: string) {
    const info = (await read(() => this.engine.getGroupInfo(sessionId, chatId))) as GroupInfoLike | null | undefined;
    return info && Array.isArray(info.participants) ? { ...info, participants: info.participants } : null;
  }

  /**
   * The bridge across the @lid/@c.us split, in two steps because no single call answers everywhere.
   * `canonicalChatId` (OpenWA 0.8.7+) reads the pairs the gateway has stored, those of the group's member list
   * among them. A whatsapp-web.js gateway stores few pairs, but there `getContactById` returns the contact under
   * its `<phone>@c.us` id; on Baileys it does so only for a saved contact, and from 0.26.0 it may hand the `@lid`
   * back. Both are read-only and covered by `engine:read`, which this plugin declares for the admin lookup above.
   *
   * An unknown contact resolves to null. A slow engine or a torn-down session rejects, so the caller
   * can deny this command without remembering the answer it never got.
   */
  async resolveCanonicalWid(sessionId: string, wid: string): Promise<string | null> {
    if (typeof this.engine.canonicalChatId === 'function') {
      const id = await read(() => this.engine.canonicalChatId!(sessionId, wid));
      if (isPhoneId(id)) return id;
    }
    const contact = (await read(() => this.engine.getContactById(sessionId, wid))) as { id?: unknown } | null | undefined;
    return isPhoneId(contact?.id) ? contact.id : null;
  }
}
