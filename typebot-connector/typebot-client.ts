import { randomBytes } from 'node:crypto';
import type { PluginNetRequestInit, PluginNetResponse } from '../types/openwa';
import type { TypebotConfig, NormalizedResponse, Bubble, InputSpec, ChoiceItem } from './typebot-types.ts';
import { buildMultipartBody } from './multipart.ts';
import { errorText } from './send-outcome.ts';

export type ContinueMessage = string | { type: 'text'; text: string; attachedFileUrls?: string[] } | { type: 'audio'; url: string };
type FetchFn = (url: string, init?: PluginNetRequestInit) => Promise<PluginNetResponse>;

// The longest time OpenWA gives a request, instead of its default of 15 seconds: an AI or HTTP block runs while
// Typebot answers, and an upload may carry tens of megabytes.
const TIMEOUT_MS = 30_000;

// The file ending Typebot's own list has for a type. Up to 3.16 a step that allows certain types only compares the
// ending of the file's address with that list, so "photo.jpg" is refused and "photo.jpeg" is not.
const ENDINGS: Record<string, string> = {
  'image/jpeg': 'jpeg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tif',
  'image/svg+xml': 'svg', 'image/wmf': 'wmf',
  'video/mp4': 'mp4', 'video/mpeg': 'mpeg', 'video/ogg': 'ogv', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/aac': 'aac', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg',
  'audio/wav': 'wav', 'audio/wave': 'wav', 'audio/webm': 'weba',
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/json': 'json', 'application/rtf': 'rtf',
  'application/msword': 'doc', 'application/vnd.ms-excel': 'xls', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

// Up to 3.16 Typebot stores a file under the name it is given: a second file of that name replaces the first, and an
// address with a space in it is refused as an answer. Later versions make a name up themselves.
function uploadName(filename: string, type: string): string {
  const [, stem, own] = /^(.*?)(?:\.([a-z0-9]{1,10}))?$/is.exec(filename)!;
  const safe = [...stem.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_')].slice(0, 100).join('');
  const ending = ENDINGS[type] ?? own;
  return `${randomBytes(4).toString('hex')}-${safe}${ending ? `.${ending}` : ''}`;
}

export class TypebotHttpError extends Error {
  constructor(public readonly status: number, public readonly bodyText: string) {
    super(`Typebot HTTP ${status}`);
    this.name = 'TypebotHttpError';
  }
}

export class TypebotClient {
  constructor(private readonly fetchFn: FetchFn, private readonly cfg: TypebotConfig) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiToken) h['Authorization'] = `Bearer ${this.cfg.apiToken}`;
    return h;
  }

  private async postJson(url: string, payload: unknown): Promise<NormalizedResponse> {
    const res = await this.fetchFn(url, { method: 'POST', headers: this.headers(), body: JSON.stringify(payload), timeoutMs: TIMEOUT_MS });
    if (!res.ok) throw new TypebotHttpError(res.status, res.body);
    return normalize(JSON.parse(res.body));
  }

  startChat(opts: { prefilledVariables?: Record<string, string> }): Promise<NormalizedResponse> {
    const url = `${this.cfg.apiHost}/api/v1/typebots/${encodeURIComponent(this.cfg.publicId)}/startChat`;
    return this.postJson(url, { isStreamEnabled: false, textBubbleContentFormat: 'markdown', prefilledVariables: opts.prefilledVariables });
  }

  // An absent message is Typebot's skip of an optional file step. JSON.stringify omits the key, which is
  // what Typebot's web client sends; never null, because Typebot up to at least v3.0 declares it optional
  // but not nullable and answers null with a 400, which turn.ts reads as an expired session.
  continueChat(sessionId: string, message?: ContinueMessage): Promise<NormalizedResponse> {
    const url = `${this.cfg.apiHost}/api/v1/sessions/${encodeURIComponent(sessionId)}/continueChat`;
    return this.postJson(url, { message, textBubbleContentFormat: 'markdown' });
  }

  // Answer a file-input block: get an upload URL, PUT/POST the bytes, return the final fileUrl.
  async uploadFile(sessionId: string, blockId: string, file: { mime: string; filename: string; data: string }): Promise<string> {
    const bytes = Buffer.from(file.data, 'base64');
    // A voice note is "audio/ogg; codecs=opus", and Typebot up to 3.16 compares the type as it is given.
    const fileType = file.mime.split(';')[0].trim().toLowerCase();
    const fileName = uploadName(file.filename, fileType);
    const urlFor = (version: string) =>
      this.fetchFn(`${this.cfg.apiHost}/api/${version}/generate-upload-url`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ sessionId, blockId, fileName, fileType, fileSize: bytes.length }),
        timeoutMs: TIMEOUT_MS,
      });
    let gu = await urlFor('v3');
    if (gu.status === 404) gu = await urlFor('v2'); // Typebot before 3.2.0
    if (!gu.ok) throw new TypebotHttpError(gu.status, gu.body);
    const { presignedUrl, formData, fileUrl } = JSON.parse(gu.body) as { presignedUrl: string; formData?: Record<string, string>; fileUrl: string };

    // The address holds a token, and OpenWA names an address it refuses in the error, which goes into the log.
    const upload: FetchFn = (url, init) =>
      this.fetchFn(url, init).catch(e => {
        throw new Error(errorText(e).replaceAll(url, new URL(url).origin));
      });

    const entries = Object.entries(formData ?? {});
    if (entries.length === 0) {
      // Typebot `main` proxy mode: same-origin signed PUT of the raw bytes.
      const put = await upload(presignedUrl, {
        method: 'PUT',
        headers: { 'Content-Type': fileType, 'Cache-Control': 'public, max-age=86400' },
        body: bytes,
        timeoutMs: TIMEOUT_MS,
      });
      if (!put.ok) throw new TypebotHttpError(put.status, put.body);
    } else {
      // Older S3 presigned-POST: multipart form with the policy fields, then `file` LAST.
      const boundary = `----typebot${randomBytes(16).toString('hex')}`;
      const body = buildMultipartBody(
        boundary,
        entries.map(([name, value]) => ({ name, value })),
        [{ name: 'file', filename: fileName, contentType: fileType, data: bytes }],
      );
      const post = await upload(presignedUrl, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
        timeoutMs: TIMEOUT_MS,
      });
      if (!post.ok) throw new TypebotHttpError(post.status, post.body);
    }
    return fileUrl;
  }
}

// ── normalization ─────────────────────────────────────────────────────────────────────
// A Wait block that pauses the flow, and a Set variable or HTTP request block that is to run in the visitor's browser:
// Typebot stops there until the next call, which its own WhatsApp integration makes without a message and after 10
// seconds at most. The other actions either need no reply or one that this plugin cannot give.
const PAUSES = ['wait', 'setVariable', 'httpRequestToExecute', 'webhookToExecute'];
const MAX_WAIT_SECONDS = 10;
const waitMs = (action: any) => Math.min(Math.max(Number(action.wait?.secondsToWaitFor) || 0, 0), MAX_WAIT_SECONDS) * 1000;

function pauseOf(actions: any[]): number | undefined {
  const pause = actions.find(a => a?.expectsDedicatedReply && PAUSES.some(kind => a[kind]));
  return pause && waitMs(pause);
}

function normalize(raw: any): NormalizedResponse {
  // Array-check, not just nullish: the upstream is a third-party server and `messages` arriving as an
  // object or a string would otherwise throw TypeError out of a hook rather than degrade to no bubbles.
  const messages: any[] = Array.isArray(raw?.messages) ? raw.messages : [];
  const actions: any[] = Array.isArray(raw?.clientSideActions) ? raw.clientSideActions : [];
  // An action names the bubble it follows in the flow, and none when it comes before the first.
  const placeOf = (a: any) => (a?.lastBubbleBlockId ? messages.findIndex(m => m?.id === a.lastBubbleBlockId) : -1);
  const actionsAfter = (i: number) => actions.filter(a => placeOf(a) === i).flatMap(a => bubbleOf(a) ?? []);
  const bubbles = [...actionsAfter(-1), ...messages.flatMap((m, i) => [normalizeBubble(m) ?? [], actionsAfter(i)].flat())];
  const input = raw?.input ? normalizeInput(raw.input) : undefined;
  const pause = input ? undefined : pauseOf(actions);
  // Plain waits after the last bubble hold back what the next call brings.
  const held = bubbles.reduce((ms, b) => (b.kind === 'wait' ? ms + b.ms : 0), 0);
  return { sessionId: raw?.sessionId, bubbles, input, goOnAfterMs: pause === undefined ? undefined : pause + held };
}

function bubbleOf(action: any): Bubble | null {
  if (action?.redirect?.url) return { kind: 'link', url: action.redirect.url };
  return action?.wait && !action.expectsDedicatedReply ? { kind: 'wait', ms: waitMs(action) } : null;
}

function normalizeBubble(m: any): Bubble | null {
  switch (m?.type) {
    case 'text':
      return { kind: 'text', markdown: typeof m.content?.markdown === 'string' ? m.content.markdown : richToText(m.content?.richText) };
    case 'image':
      return m.content?.url ? { kind: 'image', url: m.content.url } : null;
    case 'audio':
      return m.content?.url ? { kind: 'audio', url: m.content.url } : null;
    case 'video':
      if (!m.content?.url) return null;
      return !m.content.type || m.content.type === 'url' ? { kind: 'video', url: m.content.url } : { kind: 'link', url: m.content.url };
    case 'embed':
    case 'custom-embed':
      return m.content?.url ? { kind: 'link', url: m.content.url } : null;
    default:
      return null;
  }
}

// Typebot before 2.26 knows no Markdown and answers with the nodes of its editor.
function richToText(nodes: any, ordered = false): string {
  if (!Array.isArray(nodes)) return '';
  const inline = nodes.some(n => typeof n?.text === 'string' || n?.type === 'a' || n?.type === 'inline-variable');
  return nodes
    .map((n, i) => {
      const text: string = n?.text ?? richToText(n?.children, n?.type === 'ol');
      if (n?.type === 'a' && n.url && n.url !== text) return `${text} (${n.url})`;
      return n?.type === 'li' ? `${ordered ? `${i + 1}.` : '-'} ${text}` : text;
    })
    .join(inline ? '' : '\n');
}

// A file step's placeholder is the web upload box's HTML caption, and Typebot's own default is markup with
// web-only wording ("Click to upload or drag and drop"). Only plain text is fit to send; markup is dropped,
// not stripped, since stripping would still leave that web-only wording.
function plainText(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : '';
  return s && !/<\/?[a-z][^<>]*>|&#?\w+;/i.test(s) ? s : undefined;
}

function normalizeInput(inp: any): InputSpec {
  const blockId = String(inp?.id ?? '');
  switch (inp?.type) {
    case 'choice input':
    case 'picture choice input': {
      const items: ChoiceItem[] = (inp.items ?? []).map((it: any) => ({
        id: String(it?.id ?? ''),
        // Typebot takes each of these as the option. The title of a picture may be empty.
        content: String(it?.content || it?.title || it?.value || it?.pictureSrc || it?.id || ''),
        description: it?.description || undefined,
        picture: it?.pictureSrc || undefined,
      }));
      return { kind: 'choice', blockId, items, multiple: !!inp.options?.isMultipleChoice };
    }
    case 'rating input':
      // Without settings of its own a step shows the numbers 0 to 10. Icons count from 1.
      return {
        kind: 'rating',
        blockId,
        min: inp.options?.buttonType === 'Icons' ? 1 : Number(inp.options?.startsAt) || 0,
        max: Number(inp.options?.length) || 10,
        minLabel: inp.options?.labels?.left || undefined,
        maxLabel: inp.options?.labels?.right || undefined,
      };
    case 'file input':
      return {
        kind: 'file',
        blockId,
        placeholder: plainText(inp.options?.labels?.placeholder),
        // Typebot treats an absent isRequired as required, and names the skip button 'Skip' by default.
        skipLabel: inp.options?.isRequired === false ? String(inp.options?.labels?.skip ?? '').trim() || 'Skip' : undefined,
        multiple: inp.options?.isMultipleAllowed ? true : undefined,
      };
    case 'text input':
      return {
        kind: 'text',
        blockId,
        placeholder: inp.options?.labels?.placeholder,
        attachmentsEnabled: !!inp.options?.attachments?.isEnabled,
        audioClipsEnabled: !!inp.options?.audioClip?.isEnabled,
      };
    case 'email input':
    case 'url input':
      return { kind: 'text', blockId, placeholder: inp.options?.labels?.placeholder, attachmentsEnabled: false };
    case 'number input':
    case 'date input':
    case 'time input':
    case 'phone number input':
      return { kind: 'text', blockId, placeholder: inp.options?.labels?.placeholder, attachmentsEnabled: false, numeric: true };
    default:
      return { kind: 'unsupported', blockId, typeLabel: String(inp?.type ?? 'unknown') };
  }
}
