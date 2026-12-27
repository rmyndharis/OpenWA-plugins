# Changelog

All notable changes to the **Rocket.Chat Adapter** plugin are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.13] - 2026-12-28

### Fixed

- Make an agent reply a dead letter, with the reason in the log, when another plugin made it unusable, and send it later when the session was stopped at that moment. Both counted as sent.

### Changed

- Verify compatibility with OpenWA `0.42.1` and bump `testedOpenWAVersion`.

## [0.1.12] - 2026-12-25

### Changed

- Verify compatibility with OpenWA `0.42.0` and bump `testedOpenWAVersion`.

### Fixed

- Give both people of a couple emoji the skin tone an agent names, for example `:couple_with_heart_woman_man_tone2:`, when OpenWA runs on Node.js 26.15.1. The second person was left without it there; Node.js 22 and 24 were not affected.

## [0.1.11] - 2026-12-24

### Fixed

- Relay a contact whose phone number Rocket.Chat already knows, for example after a department change or from the website widget: every message of such a contact failed and became a dead letter. Dead letters of this kind can be replayed.
- Keep a message queued while no agent is online, Rocket.Chat limits the calls or cannot be reached, instead of giving up after 100 seconds. It becomes a dead letter only after seven days.
- Relay a text with one call to Rocket.Chat instead of three, so its default rate limit of 5 to 10 calls a minute no longer turns ordinary traffic into dead letters.
- Keep a name an agent corrected, and do not rename a contact to "WhatsApp visitor" when a message carries no name.
- Keep an agent reply that OpenWA does not send at the moment, for example during quiet hours, beyond a send limit or while the session is stopped, and send it later. It was given up after five minutes, or after 80 seconds while the session was stopped, and nobody was told.
- Deliver several lines of an agent in the order they were written. The later ones came a minute or two late and out of order.
- Do not report a failure when the typing pause of a long reply takes more time than a webhook has, and do not send a reply twice when the settings are saved in the meantime.
- Deliver the greeting of a bot agent that answers before Rocket.Chat has told the plugin the new room.
- Relay texts above 4,096 characters. They disappeared in both directions, and nobody was told. A contact's long text now reaches the agent as several messages, an agent's reply goes out whole.
- Send the emoji an agent picks or names as emoji. The customer read their names, for example `:blush:`.
- Leave out the link Rocket.Chat puts in front of a reply that quotes a message, and send a link with a title as the title and the address.
- Ignore a bot's message that has buttons and no text. The customer read its JSON.
- Relay the messages of any number of sessions with settings of their own. From the 32nd on they were lost.
- Go on with the queue of a session with settings of its own once it is ready after a restart. It stood still until that session's next message.
- Keep a contact's message that comes in while the settings are saved. It was lost, and nothing was logged.
- Keep the chat mappings when OpenWA fails to read them for a moment. The next message replaced all of them.
- Log a warning, once per room, when Rocket.Chat sends an agent reply for a room this session does not know. Such replies vanished without a trace.

### Changed

- Say in the README and in the `sessionId` setting that a Rocket.Chat workspace serves one WhatsApp session only: it has a single webhook, so replies to the contacts of a second session cannot be delivered.
- Queue up to 500 inbound messages instead of 100.
- Store an agent reply, with its text, until it is sent, for a day at most. After that it is a dead letter, which health, `replay` and `clear` cover like those of inbound messages.
- Do not repeat a reply when OpenWA cannot say whether it went out. A warning in the log names the room.
- Accept agent replies while the WhatsApp session is stopped instead of answering 503.
- Name in the health message what queued messages wait for. Health is bad while Rocket.Chat cannot be reached and recovers by itself.
- Verify compatibility with OpenWA `0.41.5` and bump `testedOpenWAVersion`.

## [0.1.10] - 2026-12-21

### Fixed

- Share an 8-request outbound fetch concurrency cap across all Rocket.Chat bridges.
- Evict retired per-session bridges on destination change or host scope refusal.
- Stamp `failedAt` on legacy dead letters during retention sweeps so inactive namespaces expire them after 7 days.

### Changed

- Verify compatibility with OpenWA `0.41.2`, bump `testedOpenWAVersion`, and clarify inline 5-second timeout replay behavior in README.

## [0.1.9] - 2026-12-17

### Changed

- Verify compatibility with OpenWA `0.40.0` and bump `testedOpenWAVersion`.

## [0.1.8] - 2026-12-16

### Changed

- Verify compatibility with OpenWA `0.39.2` and bump `testedOpenWAVersion`.

## [0.1.7] - 2026-12-14

### Changed

- Verify compatibility with OpenWA `0.38.0` and bump `testedOpenWAVersion`.

## [0.1.6] - 2026-12-08

### Changed

- Verify compatibility with OpenWA `0.36.0` and bump `testedOpenWAVersion`.

## [0.1.5] - 2026-12-03

### Changed

- Verify compatibility with OpenWA `0.35.0` and bump `testedOpenWAVersion`.
- Translate config field descriptions in all 14 dashboard locales.
- Document in the README what the plugin stores and for how long.
- Correct the README: there is no dead-letter export, and the base configuration's queue drains again as soon as the plugin is enabled.

### Fixed

- Delete dead letters older than seven days hourly, not only at the next change to the stored state.
- Delete queued messages, dead letters and delivery history nothing has written for 30 days, including those of a configuration no longer in use, instead of keeping them until uninstall. Chat mappings stay, so an agent can still answer an old room.
- Say in every dashboard locale that the plugin is a development preview for direct text messages, as the English description does.

## [0.1.4] - 2026-12-01

### Changed

- Verify compatibility with OpenWA `0.34.0` and bump `testedOpenWAVersion`.

## [0.1.3] - 2026-11-29

### Changed

- Verify compatibility with OpenWA `0.33.0` and bump `testedOpenWAVersion`.

## [0.1.2] - 2026-11-24

### Changed

- Verify compatibility with OpenWA `0.32.1` and bump `testedOpenWAVersion`.

### Fixed

- Pass `sessionId` to `ctx.net.fetch` so background pump retries resolve `allowConfigHosts` against the configured session.
- Register the bridge on enable and config change even when `deadLetterAction` is `"none"`.
- Strip trailing lone UTF-16 high surrogates when truncating visitor display names.
- Ignore malformed omnichannel webhook payloads without triggering ingress retries or failure counts.

## [0.1.1] - 2026-11-21

### Changed

- Align plugin metadata with OpenWA v0.31.0.
- Document delivery after an ambiguous send, the inline webhook budget with the host queue off, and the 503 preflight.

### Fixed

- Relay a text message whose id the engine could not read, under a stable id derived from its chat, send time and text.

## [0.1.0] - 2026-11-12

### Added

- Development preview of a text-only, one-to-one WhatsApp and Rocket.Chat Omnichannel adapter (`baseUrl` HTTPS origin, `sessionId`, optional `department`).
- Session and destination scoped visitor credentials and room mappings with LRU eviction of inactive contacts (`MAX_CHATS = 500`).
- Visitor phone enrichment from telephone JIDs and best-effort `@lid` canonical/contact resolution (`engine:read`, OpenWA 0.30.0+).
- Bounded persistent inbound retry queue drained per chat with up to 4 concurrent workers, deterministic Rocket.Chat message IDs, ambiguous-send history reconciliation, and independent dead-letter retention (100 entries, 7 days) with idempotent `replay` and `clear` controls.
- Host-verified shared-secret webhook ingress (`omnichannel`) with outbound reply deduplication and filtering of unrelated rooms, visitor echoes, transcripts, attachments, edits, and internal notes.
- Dashboard translations across all 14 supported non-English locales.
