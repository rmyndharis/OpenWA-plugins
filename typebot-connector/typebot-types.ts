// Pure shared types for typebot-connector. No runtime code — safe to import from any module.

export interface TypebotConfig {
  apiHost: string;            // normalized: https, no trailing slash
  publicId: string;
  apiToken?: string;          // only for a Typebot behind a proxy that asks for one
  respondInGroups: boolean;
  sessionTimeoutMinutes: number;
  passContactVariables: boolean;
}

// ── Normalized Typebot Chat API response ──────────────────────────────────────────────
export interface ChoiceItem {
  id: string;
  content: string;            // the label shown to the user AND the value sent back to continueChat
  description?: string;
  picture?: string;           // its address
}

export type Bubble =
  | { kind: 'text'; markdown: string }
  | { kind: 'image' | 'video' | 'audio'; url: string }
  | { kind: 'link'; url: string }           // embed/custom-embed/non-sendable video → sent as a URL
  | { kind: 'wait'; ms: number };           // a Wait block between two of them, sent as nothing

export type InputSpec =
  | { kind: 'choice'; blockId: string; items: ChoiceItem[]; multiple: boolean }
  | { kind: 'rating'; blockId: string; min: number; max: number; minLabel?: string; maxLabel?: string }
  // `placeholder` is the author's plain-text placeholder, never markup. `skipLabel` is set only for an
  // optional step; its absence, including on rows persisted by 0.2.10, means required (Typebot's default).
  | { kind: 'file'; blockId: string; placeholder?: string; skipLabel?: string; multiple?: true }
  // Optional for persisted rows written before audio and attachments were distinguished. `numeric` is a number, date,
  // time or phone number step.
  | { kind: 'text'; blockId: string; placeholder?: string; attachmentsEnabled: boolean; audioClipsEnabled?: boolean; numeric?: true }
  | { kind: 'unsupported'; blockId: string; typeLabel: string };

export interface NormalizedResponse {
  sessionId?: string;         // present only from startChat
  bubbles: Bubble[];
  input?: InputSpec;          // absent ⇒ flow ended
  goOnAfterMs?: number;       // Typebot pauses here and goes on without an answer
}

// ── Persisted per-key session state ───────────────────────────────────────────────────
export type Awaiting = InputSpec | { kind: 'pause'; blockId: '' }; // between two parts of one turn, see goOnAfterMs
export interface SessionState {
  sessionId: string;
  awaiting: Awaiting;
  lastActivity: number;       // epoch ms
  askedAt?: number;           // when the step went out, once a prompt has moved lastActivity
  keepMs?: number;            // how long after lastActivity the row is kept; absent on rows of 0.3.20 and older
  botKey?: string;
  seenIds?: string[];
  unsent?: Unsent;            // never empty; a flow that has ended keeps its row only for this
}

// The parts of the last turn WhatsApp has not taken yet, and where they go.
export interface Unsent {
  parts: OutgoingPart[];
  afterQuestion: number;      // how many of the last parts belong to the step's own prompt and follow the question
  sessionId: string;          // the WhatsApp session
  chatId: string;
  replyTo?: string;
  since: number;              // epoch ms
}

// ── render output (deliver.ts fills in sessionId/chatId/replyTo) ───────────────────────
export type OutgoingPart = { afterMs?: number } & ( // how long a Wait block holds it back
  | { type: 'text'; text: string }
  | { type: 'image' | 'video' | 'audio'; mediaUrl: string; text?: string } // text: the caption
);

// ── reply-map output ──────────────────────────────────────────────────────────────────
export type ReplyIntent =
  | { kind: 'text'; message: string }                                   // send as the continueChat message string
  | { kind: 'file' | 'audio'; mime: string; filename: string; data: string } // base64 data to upload, then continueChat
  | { kind: 'fallback'; text: string }                                  // send this text to WA and DO NOT advance
  | { kind: 'skip' };                                                   // continueChat with no message: skips an optional file step, ends a pause
