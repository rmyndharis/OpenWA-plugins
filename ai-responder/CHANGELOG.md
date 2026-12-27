# Changelog

All notable changes to the **AI Responder** plugin are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
The version here always matches `manifest.json`'s `version`.

## [Unreleased]

## [0.1.19] - 2026-12-28

### Fixed

- Ignore the bytes of a picture that whatsapp-web.js up to OpenWA `0.42.0` can deliver as the text of a message without a file. They were sent to the provider.

### Changed

- Verify compatibility with OpenWA `0.42.1` and bump `testedOpenWAVersion`.

## [0.1.18] - 2026-12-25

### Changed

- Verify compatibility with OpenWA `0.42.0` and bump `testedOpenWAVersion`.

## [0.1.17] - 2026-12-24

### Fixed

- While the gateway refuses every send of a session (quiet hours, a spent daily allowance), not every message goes to the provider any more: after a refused answer the plugin leaves that session's messages alone for 60 seconds.
- An answer is no longer lost when other plugins hold all of the gateway's `net.fetch` slots for a moment; the call waits for one.
- Links, sums, dial codes (`*123#`) and code in an answer arrive as the model wrote them; the Markdown conversion used to change characters inside them.
- Inline code in an answer is shown as code; its backticks were dropped. A code block no longer begins with the name of its language.
- Bold, italic and struck text that runs over several lines is formatted on each of them. WhatsApp showed the marks instead.
- A bold text that holds a star or an italic word at its edge, like `**5 * 3 = 15**` or `**Note: *important***`, is formatted. WhatsApp showed its stars.
- A star or underscore of the text no longer takes the mark of a bold or italic word after it on the line: `Dial *123# for **help**` was shown as `Dial 123# for *help`. Such a word arrives without its formatting.
- The stars of a masked number or address, like `0812****5678` or `j***@shop.example`, stay in a bold text, which arrives without its bold: WhatsApp cannot show both. The number was shown as `08125678`.
- The text between two footnote stars, two masked numbers or two blanks to fill in, as in `Save 50%*, free delivery*` or `Name: ____, city: ____`, no longer arrives bold or italic. The answer has a few stars or underscores more or fewer there.
- A star or underscore the model escaped (`\*`, `my\_file`) arrives without its backslash.
- The file name of a document sent without a caption (whatsapp-web.js) is no longer sent to the provider and answered.
- WhatsApp's own assistant is no longer answered.

### Changed

- Phone numbers in a logged send error are cut to their last four digits.
- The warning at eight open provider calls says what it counts: eight answers still in progress, sending included.
- The README says that `chat-flow` with an empty `trigger` leaves this plugin almost nothing, that gateway automation rules answer as well, and that an answer in progress still goes out after a person takes the chat over.
- Verify compatibility with OpenWA `0.41.5` and bump `testedOpenWAVersion`.

## [0.1.16] - 2026-12-21

### Changed

- Verify compatibility with OpenWA `0.41.2` and bump `testedOpenWAVersion`.

## [0.1.15] - 2026-12-17

### Changed

- Verify compatibility with OpenWA `0.40.0` and bump `testedOpenWAVersion`.

## [0.1.14] - 2026-12-16

### Changed

- Verify compatibility with OpenWA `0.39.2`, bump `testedOpenWAVersion`, and note the host per-plugin 8-slot `net.fetch` concurrency cap alongside `MAX_IN_FLIGHT = 8`.

## [0.1.13] - 2026-12-14

### Changed

- Verify compatibility with OpenWA `0.38.0` and bump `testedOpenWAVersion`.

## [0.1.12] - 2026-12-08

### Changed

- Verify compatibility with OpenWA `0.36.0` and bump `testedOpenWAVersion`.

## [0.1.11] - 2026-12-03

### Changed

- Verify compatibility with OpenWA `0.35.0` and bump `testedOpenWAVersion`.
- Translate config field descriptions in all 14 dashboard locales.

### Fixed

- Keep chat ids and message ids out of log lines.

## [0.1.10] - 2026-12-01

### Fixed

- Skip Baileys HD dual-upload copies (`hdCopyOf`) so a captioned HD photo or video does not trigger a duplicate model call.

### Changed

- Verify compatibility with OpenWA `0.34.0` and bump `testedOpenWAVersion`.

## [0.1.9] - 2026-11-29

### Changed

- Verify compatibility with OpenWA `0.33.0` and bump `testedOpenWAVersion`.

## [0.1.8] - 2026-11-24

### Changed

- Remove redundant `en` block from `manifest.json` and align metadata with OpenWA `0.32.1`.

### Fixed

- Preserve fenced triple-backtick code blocks while stripping single-backtick inline markers in WhatsApp formatting.

## [0.1.7] - 2026-11-21

### Changed

- Align plugin metadata with OpenWA v0.31.0.
- Document that forwarded messages and shared locations are not answered.

## [0.1.6] - 2026-11-10

### Fixed

- Skip forwarded messages (`isForwarded`), reject query strings and fragments in `apiBaseUrl`, strip multiple trailing slashes when building the `/chat/completions` URL, and guard against replies that become empty after Markdown conversion.

### Changed

- Align plugin metadata with OpenWA v0.30.0.

## [0.1.5] - 2026-11-08

### Changed

- Align plugin metadata with OpenWA v0.29.1.

## [0.1.4] - 2026-11-06

### Changed

- Align plugin metadata with OpenWA v0.29.0.

## [0.1.3] - 2026-10-31

### Changed

- Align plugin metadata with OpenWA v0.27.0.

## [0.1.2] - 2026-10-28

### Changed

- Align plugin metadata with OpenWA v0.26.0.
- Document that a per-session override that points `apiBaseUrl` at another origin must also set `apiKey`, which OpenWA 0.26.0 no longer inherits.

## [0.1.1] - 2026-10-15

### Changed

- Align plugin metadata with OpenWA v0.25.0 and complete dashboard translations for all supported locales.

## [0.1.0] - 2026-09-24

### Added

- Answers inbound WhatsApp messages with a reply from any OpenAI-compatible Chat Completions API
  (`apiBaseUrl`, `apiKey`, `model`, optional `systemPrompt`), sent as a quoted reply.
- Single-turn: each message is sent on its own, with no conversation history.
- Replies converted from Markdown to WhatsApp formatting.
- Runs at hook priority 97, after every other responder, and claims each message it answers.
- The provider call runs off the hook, so a slow provider never delays message delivery.
- Hourly limits per chat (`maxRepliesPerChatPerHour`) and per session (`maxRepliesPerSessionPerHour`),
  kept in memory, and at most eight provider calls open at once.
- Bounded cost per message: input cut to `maxInputChars`, output capped by `maxOutputTokens`, request
  timeout `timeoutMs`.
- Skips its own messages, contact cards, polls, orders, product cards, locations, channels, broadcasts,
  messages delivered more than five minutes late, and redeliveries; groups only with `respondInGroups`.
- `apiBaseUrl` must be https; http only for a loopback host.
