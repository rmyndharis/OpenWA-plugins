// Framework-agnostic contracts for the translation core. NO NestJS/TypeORM/engine imports.

export interface DetectResult {
  lang: string; // ISO 639-1, with a script or region where the backend lists one (zh-Hans, pt-BR)
  confidence?: number; // 0..100; 0 = no language recognised. Absent when the backend sends none.
}

export interface Translation {
  lang: string;
  text: string;
}

export interface ParticipantState {
  lang: string | null; // null = not learned yet
  source: 'learned' | 'pinned';
  enabled: boolean;
  samples: number;
  /** Candidate language awaiting a 2nd consecutive detection before a learned switch. */
  pendingLang?: string;
  updatedAt: string;
  /** When the member last wrote a message here or a command last changed this entry. A learned entry not
   * seen for 90 days is deleted (plugin-config.store.ts); absent on entries stored before it existed. */
  seenAt?: string;
  /** Last-seen WhatsApp pushName; a secondary identity anchor used to reconcile a misrouted
   * @lid author back to the real sender. */
  pushName?: string;
}

export type ParticipantMap = Record<string, ParticipantState>; // key = author WID

export interface GroupState {
  sessionId: string;
  chatId: string;
  active: boolean;
  participants: ParticipantMap;
  delegatedControllers: string[];
  announced: boolean;
}

export interface InboundMessage {
  id: string;
  chatId: string;
  body: string;
  author: string; // sender WID (group participant)
  isGroup: boolean;
  fromMe: boolean;
  /** True when the sender forwarded this message rather than writing it (OpenWA 0.29.1+). */
  isForwarded?: boolean;
  mentionedIds: string[];
  /** True when the message quotes another one. */
  quotes?: boolean;
  pushName?: string;
  /** Reached the plugin more than 5 minutes after it was sent; neither translated nor run. */
  late?: boolean;
}

export type CommandName =
  | 'help'
  | 'status'
  | 'on'
  | 'off'
  | 'setlang'
  | 'auto'
  | 'ignore'
  | 'unignore'
  | 'grant'
  | 'revoke';

export type CommandTarget = { kind: 'me' } | { kind: 'mention' } | { kind: 'number'; number: string };

export interface ParsedCommand {
  name: CommandName;
  lang?: string; // setlang only
  target?: CommandTarget; // setlang/auto/ignore/unignore/grant/revoke
}

export interface Translator {
  detect(text: string): Promise<DetectResult>;
  translate(text: string, source: string, target: string): Promise<string>;
  languages(): Promise<string[]>;
  /** Whether the backend answers a request made now. */
  isHealthy(): Promise<boolean>;
}

export interface ConfigStore {
  load(sessionId: string, chatId: string): Promise<GroupState>;
  save(state: GroupState): Promise<void>;
}

export interface ChatGateway {
  sendText(sessionId: string, chatId: string, text: string): Promise<void>;
  sendCombinedReply(sessionId: string, chatId: string, quotedMessageId: string, text: string): Promise<void>;
  getGroupAdmins(sessionId: string, chatId: string): Promise<string[]>;
  /** Ids of everyone in the group, or null when the host could not read it. */
  getGroupMembers(sessionId: string, chatId: string): Promise<string[] | null>;
  /**
   * The `<phone>@c.us` form of a wid the host delivered in another dialect — in practice a `@lid`
   * message author, which carries a different user number than the `@c.us` ids the group participant
   * list uses, so the two can never be compared directly. Resolves null when the host has no mapping
   * for it, and rejects when the host gave no answer.
   */
  resolveCanonicalWid(sessionId: string, wid: string): Promise<string | null>;
}

/**
 * Structured logging port for the translation core. Implemented at the plugin boundary over the
 * host's PluginLogger; declared here so `core/` stays framework-agnostic.
 */
export interface TranslationLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}
