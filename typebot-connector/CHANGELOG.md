# Changelog

All notable changes to the Typebot Connector plugin are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.23] - 2026-12-28

### Fixed

- Send a part of a turn later when OpenWA is converting too many pictures at once or the session was stopped at that moment. It was left out.
- Ignore the bytes of a picture that whatsapp-web.js up to OpenWA `0.42.0` can deliver as the text of a message without a file. They were recorded as the contact's answer.

### Changed

- Verify compatibility with OpenWA `0.42.1` and bump `testedOpenWAVersion`.

## [0.3.22] - 2026-12-25

### Changed

- Verify compatibility with OpenWA `0.42.0` and bump `testedOpenWAVersion`.

## [0.3.21] - 2026-12-24

### Fixed

- Send later what OpenWA does not send now, for example during quiet hours, beyond a send limit, while the session is stopped or because the plugin restarts. The question was lost, and the contact's next message was recorded as its answer. The connector tries again for up to a day.
- Ignore a line that came before the bot's next question was out, for example the second of two lines typed in a row. It was recorded as the answer to that question, or started the flow again when the flow had just ended.
- Go on after a Wait block that pauses the flow, and after a Set variable or HTTP request block that is set to run in the browser. The flow never got past such a block: every message started it again.
- Wait at every Wait block, for 10 seconds at most. One that does not pause the flow, which is the default, was passed over.
- Ask the contact to send an answer again when Typebot cannot be reached. The answer was lost without a word, and only a file was asked for again.
- Keep the contact's place in the flow when a proxy in front of Typebot answers `404` while Typebot restarts. The flow started again from the first question.
- Take the text of an option at a several-choice step as that option, also when it begins with a number: "3 Jan" picked the third option of the list.
- Accept an option's number as the list shows it ("2." or "2. Support"), its text in upper or lower case, and numbers in Arabic, Persian or Hindi digits, also at rating, number, date, time and phone number steps.
- Treat a document sent without a caption on the whatsapp-web.js engine as a file only. Its file name was recorded as the typed answer.
- Recognise the skip word of an optional file step with a Turkish dotted or dotless i in upper and lower case.
- Take an album as one answer. Its second photo answered the next step, and each further one drew a prompt. A step that takes several files, and a text step that takes attachments, now get all of them at once.
- Handle a message that arrives twice only once, also when it ended the flow or was answered with a prompt.
- Count a message that was answered with a prompt as activity. The contact's next answer started the flow again once the idle time had passed since the question.
- Send a reply in a group without the quote when the contact has deleted the message it would quote. The whole answer was lost.
- Answer everybody when more than 32 people write at the same moment. Some got no answer, or lost a question and had their next message recorded as its answer.
- Give Typebot 30 seconds for a turn instead of 15. After that the contact is told that it took too long, and the next message starts the flow again. Before, it was recorded as the answer to a question nobody had seen.
- Keep the flow when Typebot does not accept the kind or the size of a file, and tell the contact so. The flow started again from the first question.
- Upload files to Typebot 2.27 to 3.1, which has the upload route under another address. Every file restarted the flow there.
- Take photos, voice notes and documents with a space in their name at a file step of Typebot 3.2 to 3.16, and keep two files of the same name apart.
- Take a reply written during an outage as the answer to its step, also when somebody else's live message is handled first after the reconnect.
- Go on with the flow when WhatsApp names a contact by the phone number in one message and by a privacy id (`@lid`) in the next. It started again from the first question.
- Keep a conversation for as long as `sessionTimeoutMinutes` says when that is more than seven days. It was removed after seven.
- Send the pictures of a picture choice, each with its number, and list the descriptions of the options. An option without a title was an empty line in the list, and no answer could pick it.
- Ask for the numbers a rating step takes, 0 to 10 unless the step says otherwise, and name the labels of both ends. The scale was said to begin at 1, or was not named.
- Send the link of a redirect where the flow has it, and every redirect of a turn. Only the first was sent, after the next question.
- Show the links, lists and variable values in the bubbles of a Typebot older than 2.26. They were left out.
- Leave stars and underscores that are no formatting as they are, for example in a sum, in a dial code like `*123#` or in the address of a link, which then opened nothing. Drop underline tags, and write an address that links to itself once.
- Send a line that begins with `+` or a single `#` as its author typed it. `+ shipping 5` arrived as `- shipping 5`, which WhatsApp shows as a bullet, and `# of guests` as `of guests`.
- Send a bold or italic word without its formatting where a star or underscore before it on the line would take its mark. `Dial *123# for` with a bold `help` arrived as `Dial 123# for *help`.
- Format a bold text that holds a star, for example `5 * 3 = 15`. The contact read the stars around it.
- Keep the stars of a masked number or address in a bold text, for example `0812****5678`, and send the text without its bold: WhatsApp cannot show both. The contact read `08125678`.
- Keep the text between two footnote stars, two masked numbers or two blanks to fill in, as in `Save 50%*, free delivery*` or `Name: ____, city: ____`, from arriving bold or italic. It is sent with a few stars or underscores more or fewer there.
- Read a formatted text with variables as one text. Typebot up to 3.11 marks each part of it by itself, and a bold `{{first}} {{last}}` arrived as `Ann* Lee*`.
- Write a link whose title has brackets, for example `Menu [PDF]`, as the title and the address like any other link. The contact read its Markdown.
- Show a character next to bold or italic text as itself. Typebot writes it as a code in some places, so that "価格：100円" with a bold label arrived as "価格：&#x31;00円".
- Format a text that is bold and italic at once and begins or ends in a space. The contact read its underscores.
- Leave text in backticks as it is, which WhatsApp shows as code. The backticks were dropped.
- Put the marks of bold, italic and struck-out text on each of its lines. WhatsApp reads them within one line only, and the contact saw the stars of a bold text of two lines.
- Start no flow in the chat with WhatsApp's own assistant, which answers whatever it gets.
- Ignore a message of an unknown kind with nothing in it. Up to OpenWA 0.41.2 a changed setting or a group call arrives as one, and it started the flow.
- Keep running when a flow repeats a very long text of opening brackets that a contact has sent. It could keep the plugin busy for so long that OpenWA stopped it, for every chat, until it was enabled again.
- Keep running when several large files arrive together. They could fill the plugin's memory, which stopped the bot for every chat until the plugin was enabled again. A file that finds no room is asked for again.

### Changed

- Use the `engine:read` permission to look up the phone number behind a privacy id. The record of a conversation is stored under that number.
- Wait at a step for several files until none has followed for 3 seconds.
- Remove an abandoned conversation seven days after its last turn, or after the idle time if that is longer, instead of soon after the idle time.
- Cut the phone number in a logged error to its last four digits.
- Correct three settings: the API token does not open a bot that is not published, media replies in groups are not quoted, and the media/upload host is also needed for a Typebot with several domains when the host URL is not the first of them.
- Verify compatibility with OpenWA `0.41.5` and bump `testedOpenWAVersion`.

## [0.3.20] - 2026-12-21

### Fixed

- Cap outbound Typebot fetches at 8 concurrent requests across chats.
- Restart expired Typebot sessions (HTTP 400 or 404) encountered during file or audio uploads.

### Changed

- Verify compatibility with OpenWA `0.41.2` and bump `testedOpenWAVersion`.

## [0.3.19] - 2026-12-17

### Changed

- Verify compatibility with OpenWA `0.40.0` and bump `testedOpenWAVersion`.

## [0.3.18] - 2026-12-16

### Changed

- Verify compatibility with OpenWA `0.39.2` and bump `testedOpenWAVersion`.

## [0.3.17] - 2026-12-14

### Changed

- Verify compatibility with OpenWA `0.38.0`, bump `testedOpenWAVersion`, and document Baileys outbound SVG and >50M-pixel image bubble refusal (`400`).

## [0.3.16] - 2026-12-08

### Changed

- Verify compatibility with OpenWA `0.36.0` and bump `testedOpenWAVersion`.

## [0.3.15] - 2026-12-03

### Changed

- Verify compatibility with OpenWA `0.35.0` and bump `testedOpenWAVersion`.
- Document that a media bubble whose URL redirects is sent from OpenWA `0.34.1`; earlier hosts skip that part of the turn.
- Translate config field descriptions in all 14 dashboard locales.
- Document in the README what the plugin stores and for how long.

### Fixed

- Remove flow rows abandoned for more than 7 days when the plugin is enabled and hourly after that, not only when a message arrives.

## [0.3.14] - 2026-12-01

### Fixed

- Skip Baileys HD dual-upload copies (`hdCopyOf`) so one HD photo or video upload never drives two Typebot turns.

### Changed

- Verify compatibility with OpenWA `0.34.0` and bump `testedOpenWAVersion`.

## [0.3.13] - 2026-11-29

### Changed

- Verify compatibility with OpenWA `0.33.0` and bump `testedOpenWAVersion`.

## [0.3.12] - 2026-11-24

### Changed

- Extract shared `storage-key.ts` helper and verify compatibility with OpenWA `0.32.1`.

### Fixed

- Synchronize idle and orphan session pruning with per-conversation turn locks.
- Deduplicate non-empty message IDs within active Typebot sessions and guard empty `replyTo` on group sends.
- Omit whitespace-only text bubbles, preserve fenced code blocks in Markdown formatting, and sanitize multipart field names.

## [0.3.11] - 2026-11-21

### Changed

- Align plugin metadata with OpenWA v0.31.0.
- Correct the README on link previews: an unset flag follows the session default.

## [0.3.10] - 2026-11-12

### Fixed

- Throttle unscoped orphan session sweeps once per interval across the plugin instead of repeating full scans per active WhatsApp session.
- Clear stored session state when a flow reaches an unsupported input block, and reset stale sessions when `publicId` or `apiHost` changes.

## [0.3.9] - 2026-11-10

### Changed

- Align plugin metadata with OpenWA v0.30.0.
- Validate `mediaHost` and reject query strings or fragments in `apiHost` in `readConfig`, add `onConfigChange` and `healthCheck()`, and guard per-session config resolution on inbound events.

### Fixed

- Reject shared locations and empty-body messages at `choice` and `rating` steps instead of submitting empty answers, and skip `call` and `masked` message placeholders.

## [0.3.8] - 2026-11-08

### Changed

- Align plugin metadata with OpenWA v0.29.1.

## [0.3.7] - 2026-11-06

### Changed

- Align plugin metadata with OpenWA v0.29.0.

### Fixed

- Bound per-session storage keys to 184 UTF-8 bytes for 128-character session IDs in group chats.

## [0.3.6] - 2026-10-31

### Fixed

- Reject shared cards and empty answers at text inputs without advancing the flow.
- Preserve attachment captions and send enabled audio clips using the Typebot audio message format.

## [0.3.5] - 2026-10-31

### Changed

- Align plugin metadata with OpenWA v0.27.0.

## [0.3.4] - 2026-10-28

### Changed

- Align plugin metadata with OpenWA v0.26.0.
- Document that a per-session override that points `apiHost` or `mediaHost` at another origin must also set `apiToken`, which OpenWA 0.26.0 no longer inherits.

### Fixed

- Skip a message the host delivers already deleted instead of starting or advancing a flow with an empty answer.

## [0.3.3] - 2026-10-15

### Changed

- Align plugin metadata with OpenWA v0.25.0 and complete dashboard translations for all supported locales.

## [0.3.2] - 2026-09-24

### Fixed

- A bullet list written with `*` or `+` reaches WhatsApp as a list; it was read as italic and could
  run across lines.

## [0.3.1] - 2026-09-24

### Added

- Hindi (`hi`) dashboard text: the plugin name, description and config field titles.

## [0.3.0] - 2026-09-24

### Added

- An optional file-upload step can be skipped from WhatsApp by replying with its Skip label.
- A file-upload step sends its placeholder as the prompt when it is plain text, as a text step already
  does.

### Fixed

- Messages WhatsApp delivers late after a reconnect no longer answer a step the contact had not seen yet.
- A reply written during a disconnect to a step shown before it still answers it: the idle reset counts
  from when it was written.
- An attachment that did not come through at a file-upload step no longer invites a typed answer.

## [0.2.10] - 2026-09-24

### Fixed

- A file-upload step no longer invites a typed answer: Typebot accepts only the file there, so the
  prompt promised a reply the connector then refused.

## [0.2.9] - 2026-09-23

### Fixed

- A catalog order or product card now asks the contact to type instead of answering the current step,
  since from OpenWA 0.23.5 its note or title fills the body on Baileys and could pick a numbered choice.

### Changed

- **Verified against OpenWA v0.23.6** (testedOpenWAVersion 0.23.4 -> 0.23.6).

## [0.2.8] - 2026-09-05

### Fixed

- **An attachment that could not be read is no longer reported to the contact as too large.** The
  omitted marker carries no reason and size is one of five causes; OpenWA 0.23.4 adds a failed
  download on both engines, which is the retryable one, so most contacts were told to do the one
  thing that cannot help. The prompt now invites a retry without naming a cause.
- **A WhatsApp Channel or broadcast-list post no longer starts a flow.** A `@newsletter` post arrives
  flagged as a non-group chat, so a followed channel called the operator's Typebot on every post and
  took a durable session row per channel, for a chat the account can never answer in.
- The README no longer says a plugin cannot ask for a Baileys link preview; the send envelope has
  carried `linkPreview` since host 0.14.1. This connector still leaves it unset.

### Changed

- **Verified against OpenWA v0.23.4** (testedOpenWAVersion 0.23.3 -> 0.23.4).

## [0.2.7] - 2026-08-25

### Fixed

- A rejected session-state write no longer costs the contact the whole turn. The Typebot server has
  already advanced by that point, so the bubbles are the only thing left to deliver; the write failure
  is now logged and the turn is sent. Losing the row costs one restart on the next message, where
  throwing cost that restart and the turn.

- A shared contact card or a poll no longer answers the current step. OpenWA 0.23.2 fills the message
  body for both, so a vCard holding a bare in-range digit (a street number, an extension) could silently
  select a numbered choice. The contact is asked to type instead and the flow stays where it is; sharing
  a card at a file-upload step still gets that step's own wording.

### Changed

- **Verified against OpenWA v0.23.3** (testedOpenWAVersion 0.23.0 → 0.23.3).

## [0.2.6] - 2026-08-20

### Changed

- **Verified against OpenWA v0.23.0** (testedOpenWAVersion 0.22.0 → 0.23.0).

## [0.2.5] - 2026-08-19

### Changed

- **Verified against OpenWA v0.22.0** (testedOpenWAVersion 0.20.0 → 0.22.0).

## [0.2.4] - 2026-08-16

### Changed

- **Verified against OpenWA v0.20.0** (testedOpenWAVersion 0.19.0 → 0.20.0); the catalog download URL now pins #sha256= for production installs.

## [0.2.3] — 2026-08-15

### Fixed

- **The manifest's `sdkVersion` is a string again.** It had been changed to the number `1`, while the
  host types it as a string (`sdkVersion.split('.')` on hosts that read it). Harmless here only
  because this plugin declares no ingress route, so the host never reads the field today — but it was
  the same regression that broke loading for the ingress plugins, and a future host that reads
  `sdkVersion` unconditionally would fail this plugin at load too.
- **A malformed upstream response no longer throws out of the hook.** `messages` and `clientSideActions`
  were only checked for null, so a Typebot server returning either as an object or a string raised a
  TypeError inside the message handler. They are array-checked now and degrade to no bubbles.



### Changed

- **Compatibility re-verified against OpenWA v0.19.0** (testedOpenWAVersion 0.14.0 → 0.19.0). The
  manifest passes the v0.19.0 host's load-time validation (manifest, ingress and main-entry
  checks) and the built bundle loads under the loader contract. No capability surface this plugin
  uses changed between 0.14 and 0.19; the v0.19 breaking changes are host-side (API key length,
  removed REST endpoints, the plain-http install pin) and do not touch this plugin.

## [0.2.2] — 2026-08-12

### Changed

- **Declared the `storage:use` permission.** The plugin keeps one small record per conversation in
  plugin storage — the Typebot session id, what input the bot is waiting for, and when the chat was
  last active. Typebot owns the flow itself; this record is the only thing tying a WhatsApp chat to
  its running Typebot session. OpenWA is moving `ctx.storage` behind a permission the manifest has to
  declare, and without it that record cannot be read or written: every reply from a contact would be
  treated as a brand-new conversation and restart the flow from the top, forever. Declaring the
  permission changes nothing on the hosts you run today — an unrecognized permission is ignored — so
  0.2.2 behaves exactly like 0.2.1.

## [0.2.1] — 2026-07-31

### Fixed

- **Uploading a file at a Typebot file-upload step got stuck in a loop.** The photo or document reached
  storage every time, but the flow answered "Invalid message. Please, try again." and asked for the same
  file again, indefinitely. A file-upload step expects the uploaded file's URL as the answer itself, while
  a text step that merely allows an attachment expects the typed answer with the file attached alongside
  it — the plugin was sending the second shape for both, so a file-upload step never accepted what it was
  sent. Each is now answered the way it expects, and a file-upload step advances the flow like any other.

### Verified

- **Confirmed fixed against a live self-hosted Typebot install.** On 2026-07-31, a real WhatsApp photo was
  smoke-tested end-to-end through OpenWA 0.12.1 against a self-hosted Typebot v3.17.2 instance: the upload
  reached storage and the file-upload step advanced the flow to the next block.

## [0.2.0] — 2026-07-31

### Fixed

- **A chat in scope for this bot could also draw a reply from another auto-reply plugin.** This plugin
  returns before the flow turn finishes running, so it never claimed the message — meaning any
  co-installed bot behind it in the hook chain would also answer. It now claims a chat as soon as it
  determines the chat is in scope (the same check `handleTurn` re-applies before acting), so an outage on
  the Typebot side produces silence for that message rather than a different plugin answering on this
  bot's behalf.
- **This plugin now registers at an explicit responder priority**, after a command prefix and any
  keyword-based bot, since it auto-starts a flow for every in-scope chat and should not pre-empt a more
  specific trigger.

## [0.1.1] — 2026-07-30

First release verified against a live server: a self-hosted Typebot v3.17.2 driven over real WhatsApp
through OpenWA 0.12.1, rather than against unit tests alone. That run is what found the first item.

### Fixed

- **`{{waNumber}}` reached every flow empty.** It read `msg.senderPhone`, which the host assigns *after*
  the `message:received` chain has run, and then only for `@lid` senders — so a hook handler never
  observes it set. Measured on the live server: the same published flow rendered `num=[628999000]` when
  its Chat API was called directly, and `num=[]` on the identical message routed through this plugin. Any
  flow branching on the contact's number therefore took the empty branch for every contact, silently. The
  value now falls back to the digits of the sender JID — the participant's JID in a group, where
  `from`/`chatId` is the group rather than a person. A `@lid` sender still yields an empty string on
  purpose: a privacy id's numeric part is not a phone number, and feeding it to a CRM lookup as one would
  be worse than feeding it nothing.
- **Only a real user JID becomes a phone number.** The JID→digits helper first shipped in this
  release denylisted `@lid`, which is not enough: a group, channel or broadcast JID has a numeric
  local part too, so those were emitted as if they were phone numbers — worse than the empty value
  they replaced. It now allowlists `@c.us` / `@s.whatsapp.net` and strips the `:device` suffix
  Baileys can append. Caught in self-review before release.
- **One failed part silenced the rest of the turn.** The send loop had no per-part isolation, so a single
  failure — an unreachable `mediaHost`, a host media path that refuses the envelope — aborted every part
  after it. Because state is persisted *before* sending (deliberately: the Typebot server has already
  advanced), the contact was left with a half-delivered turn while the plugin believed the prompt was
  out, and their next message was matched against an input they never saw. Each part is now isolated and
  a failure is logged.
- **Rows from sessions that stop sending entirely are reclaimed too.** The abandoned-session sweep is
  scoped to the session whose message triggered it, because its threshold comes from that session's
  config — but that leaves a disabled or deleted tenant's rows with nothing to list them, and every
  stored key is stat-ed on every write, so they tax every other session's turns forever. A second,
  unscoped pass removes rows idle past a week, a threshold no per-session timeout plausibly exceeds.
- **A group message with no author is skipped instead of merged.** Group flows are keyed per sender, and
  an authorless message fell back to a shared `unknown` key — so every such participant drove the SAME
  Typebot session and one contact's answer advanced another contact's flow. There is no safe way to
  attribute it, so the turn is skipped.
- **The abandoned-session sweep is scoped to one WhatsApp session.** Its threshold comes from the
  config resolved for the session whose message triggered it, and `sessionTimeoutMinutes` is
  overridable per session — so an unscoped sweep applied one session's (possibly 5-minute) timeout
  to every other session's rows and deleted flows still live under their own, longer, timeout: a
  contact halfway through a long form would have silently restarted at question one. The sweep and
  its throttle are now both per session. Caught in self-review before release.
- **Sessions abandoned mid-flow were never cleaned up.** A completed flow clears its own row, but a
  contact who simply stops replying leaves one behind forever. Beyond disk, that has a running cost:
  OpenWA re-measures a plugin's storage quota on every write by stat-ing every key it owns, so abandoned
  rows make each later turn slower, permanently. Rows idle past `sessionTimeoutMinutes` are now swept at
  most hourly, driven by traffic rather than a timer so a disabled plugin leaves nothing running.

### Documentation

- A text input's **placeholder is sent to the contact as the prompt** — WhatsApp has no input field to
  show it in. This is intended, but it means a placeholder written for a web form ("Type here…") reads as
  a nonsense chat message. Write placeholders as prompts.
- `apiHost` **must be https**, which the plugin already enforces at enable. A self-hosted Typebot reached
  over plain http cannot be used: the host admits an operator-configured host only when it is https, and
  the token this plugin sends would otherwise travel in clear text. Front a self-hosted instance with TLS.

## [0.1.0] — 2026-07-03

Initial release — a WhatsApp ↔ Typebot bridge that runs a Typebot flow as the WhatsApp bot.

- **Auto-start:** every in-scope chat (1:1 and, by default, groups) starts a Typebot session on the first
  message and advances it on each reply, via Typebot's live Chat API (`startChat` / `continueChat`).
- **Rendering:** text bubbles (Markdown → WhatsApp formatting), image/video/audio bubbles (sent as native
  media), and `choice` / `picture choice` inputs rendered as a numbered list. A numeric reply is mapped back
  to the chosen option.
- **Inputs:** typed inputs (email/number/url/date/time/phone/rating) are passed through and validated by
  Typebot; `file input` accepts a WhatsApp media reply, uploads it to Typebot, and submits the file URL.
- **Lifecycle:** the session resets when the flow ends (no further input) or after an idle timeout;
  an expired server session restarts cleanly.
- **Runtime:** runs sandboxed in the plugin worker; the Typebot call is off-dispatch (never blocks the WA
  pipeline) and serialized per chat. No public URL or webhook required.

Requires OpenWA **≥ 0.8.2** with Integration SDK v1 (`net:fetch` + `conversation:send`) — media bubbles use
the media-send support added to `conversation.send` in 0.8.2.
