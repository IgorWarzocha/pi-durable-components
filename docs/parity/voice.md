# Voice integration evidence

Two independent packages carry the provider-specific voice products. Grok starts from `packages/pi-grok-realtime` at `c988e233932ee8604dff64f59b15618f32b81323`. GipPity starts from `packages/pi-gippity-control` at `69f50cf70e8a7b05c2349be6227f521b6504f80e`. The adopted transfer and alternating-voice delta is pinned at `c7ba4f1398c66d3c10c88c9326c7bddecf0202e1`, PR #490. Grok's documentation framing follows PR #489 at `3f4bd68b9b0f1fe18738252d18eee1a553eb2e86`. Source checkouts remain read-only.

## Native integration boundary

Durable conversations remain the working agents. Provider voice sessions do not replace their selected chat models. Explicit delegation uses ordinary conversation admission. Actual Grok function calls use the generic internal dispatcher for selected ordinary tool registrations. There is no Code or Notebook bridge and no fabricated assistant entry.

Each provider owns its transport, dictation protocol, native helper and LAN controls. The host supplies authorized execution capabilities, credentials through Models, settings, presentation, TLS and network permissions. Context export requires explicit permission. Pi event discovery, terminal rendering, shortcuts and Herdr pane routing are not emulated.

Both packages receive the same application-owned exclusive microphone lease. Voice and dictation reserve ownership before asynchronous startup and release it only after confirmed teardown. Interrupted service tasks report uncertainty rather than reopening microphones or replaying provider calls after restart.

GipPity retains the pinned source's bounded 32-entry context-summary cache. Keys
include the native conversation, effective history, context boundary, selected
model and reasoning. Only successful, still-current summaries are cached. Rebinding
or closing the component clears the cache. Native Durable compaction summaries
are user-message contributions and therefore remain included in both voice
products' existing context builders. Pi-only summary roles are not required to
retain that history.

Transfers require an authenticated, ordered host channel authorized for the target conversation and compatible media transport. Grok uses PCM24 and GipPity uses WebRTC. The source retains its physical audio ownership while forwarding media. The destination receives channel permission, not implied native hardware access. Alternating voice selection survives reconnect and context refresh. Cross-provider media conversion is not supplied.

## Buffered server dictation

The 2026-10-19 Howcode integration adds public `transcribeGippityDictation` and `transcribeGrokDictation` APIs for caller-supplied PCM16 mono audio, plus credential-only readiness checks. These reuse the existing Codex transcriber, Grok STT controller and Models credential resolvers. The accepted input is 100 milliseconds to 600 seconds at 16 or 24 kHz. Only the explicit transcription call opens a provider connection. The wrappers have a 60-second request deadline, do not retry, and require no native capture, context export, voice call, LAN listener or Durable conversation.

Codex adds 16-to-24-kHz interpolation and optional language selection. Grok accepts 16 kHz directly while retaining its native 24-to-16-kHz converter. Early provider failures remain errors when finalisation is requested. The Codex connector owns its upgraded socket through Undici's public dispatcher boundary, joins teardown and forces closure after a two-second grace. Grok retains native WebSocket termination and bounds provider events and transcript text. Readiness may refresh Models credentials but does not establish entitlement or network reachability.

Scoped delivery accepts exact package names after the build command or pack destination, for example `node scripts/workspaces.mjs build @howaboua/pi-durable-gippity-voice @howaboua/pi-durable-grok-voice`. The unfiltered gate is unchanged. No tests or live-service calls were requested for this addition. Validation is limited to static checks, emitted public entries, asset checks and packaging. Howcode owns integration review and authorised running-app acceptance.

Howcode's live Grok acceptance subsequently reported duplicated phrases. Inspection found that the carried partial handler appended both chunk finals and their stitched utterance final. The [xAI STT protocol](https://docs.x.ai/developers/model-capabilities/audio/speech-to-text) distinguishes `is_final` from `speech_final`: an utterance final replaces the pending chunk finals for that utterance. The handler now keeps those separately. It does not deduplicate text or remove genuinely repeated speech. A nonempty `transcript.done.text` remains authoritative and unmodified. This corrects preview assembly and the existing empty-final fallback. Live revalidation belongs to the consuming Howcode app.

## Artifact evidence

All six Grok binaries and their six dependency notices match the carried SHA256 manifest. Every manifest value matches the immutable source pin, with local formatting applied. GipPity's original helpers matched the extraction pin. The native migration below supersedes those six assets. Native Rust source, lockfiles, build scripts and relevant notices remain available for deliberate rebuilding.

Grok's historical native-input fingerprint was independently reconstructed from immutable source objects and matched `1198e206a19b0bb08ba3ce961b333f68926a1ff760a3aefd07cfd0b8b56d0751`. Adapted package-local build and verification scripts retain that upstream stamp as provenance. They do not claim that a local rebuild reproduced the shipped binaries.

The shared package gate copies native assets into emitted package locations and rejects missing targets, missing notices, changed bytes and duplicate source binary distribution. It does not execute foreign binaries or open audio devices.

Grok's disposable checks used a real SQLite Harness and loopback provider fixture. They exercised ordinary nested registrations with the conversation environment, acknowledged delegation only after Durable admission, consumed a dictation draft once and stopped owned work. Two stable component instances transferred authenticated PCM across conversations, selected the alternate `ara` voice and sent typed work only to the destination. Capture was reused while the physical lease remained held. Teardown released the channel grant once. Harness shutdown followed by a fresh component and reopened storage did not replay provider or audio startup.

GipPity's disposable lifecycle checks used a real Durable Harness, reopened SQLite storage and real Node helper processes without audio devices or provider traffic. They verified helper closure before lease release after startup failure, channel-grant cleanup after failed arrival, incompatible-media rejection, Harness shutdown during partial startup and no spawn replay after reopening an interrupted service.

Successful GipPity sessions also ran through actual undici V3 requests using an explicit loopback TLS proxy and real helper processes. Duplicate delegation admitted one ordinary Durable input while conversational speech admitted none. Two chained authenticated WebRTC handoffs selected `cove`, then `ember`, then `cove`, and routed typed input to the final conversation. One physical lease survived both transfers and was released after audio closure. All four channel grants were released, with no credentials passed to helpers or channels. These checks used no external provider traffic.

The GipPity loopback LAN check exercised real HTTPS, WebSockets and SSE. Host and Origin checks rejected unauthorized requests. Authorized static-app reads rejected symlink escape and preserved literal percent characters. Browser PCM reached the helper. Takeover reused the backend and lease, disconnect left the call running, and stopping LAN joined the helper before releasing ownership. Initial events exposed neither credentials nor old conversation history.

Independent review found that arrival failure before channel-link construction left the source waiting for its preparation timeout. The corrected failure path closes the incoming channel immediately and guarantees local cleanup. A disposable real Harness check verified credential-preparation failure and a throwing channel close, with channel grants released in both cases and no hardware acquired.

Live xAI and Codex entitlement, microphone permissions, acoustic behavior, device compatibility, LAN access and non-Linux execution remain unverified. Artifact integrity and offline lifecycle checks do not establish those external boundaries. Final package integration validation is recorded in the root parity report.

Both emitted voice archives passed an isolated npm consumer's strict TypeScript check without `skipLibCheck`, including a single lease typed for both products, and imported without starting audio or network activity. That consumer pinned AWS and Smithy transitive versions to the repository's existing lock. Unconstrained npm resolution was blocked by an upstream dependency requesting the unpublished `@aws-sdk/credential-provider-http@^3.972.75`. No repository override or upstream patch was introduced to mask that registry failure.

## Native WebRTC migration at merged PR #552

The entire GipPity Rust tree, lockfile and dependency notices now match read-only Pi Stuff `84bd5bce60a77c4298484d4b7c810d4fe5220a1b`, inspected with `git show`. This carries WebRTC `0.17.2` to `0.21.1`, its `rtc` core, Opus `0.4.0` with statically built libopus `1.6.1`, Rubato `5.0.1` and the pinned dependency resolution. Existing OpenAI Codex Apache notices and the source revision in `VENDORED.md` remain intact. The added codec and WebRTC notices ship alongside them.

The integration uses explicit peer-event handlers and polled data-channel events. Remote playout and data reception belong to a session-owned worker set. Offer failure closes the partially constructed peer before application workers start. Teardown marks the session closing, cancels and joins encoding and event workers, then closes the peer. Data-channel closure disables input. Remote-track callbacks schedule owned work without blocking the peer driver. RTP output reads the negotiated Opus payload type from sender parameters rather than assuming the offer's payload number. Capture and playback retain their existing processing and speaker-epoch boundaries in separate modules. The JSONL protocol remains version 6 and host-native execution remains an explicit capability.

Linux x64 was rebuilt with the supported `node scripts/build-voice-helper.mjs` path, which runs `cargo build --release --locked`. Independent review found that this machine's glibc 2.44 produced an executable requiring glibc 2.43, above the previous 2.34 baseline. The shipped Linux x64 asset was therefore replaced by the matching immutable `84bd5bce` binary, which requires at most glibc 2.34. All six shipped target binaries come from that source revision. Foreign targets were not locally rebuilt.

The shipped Linux x64 binary was then exercised through real bridge start, offer, stop and shutdown. Its source hash is `a73d795f8c1bc14384537766fd1ba197f7adb2d45c44fb943fc1b84c502ed9d9`.

A disposable check ran the locally rebuilt Linux helper through four bridge offer cycles, input muting, speaker suppression transitions, PCM submission, malformed-answer failure and joined stop. Each stop returned the process to six open descriptors. Closing stdin during an active bridge also exited successfully. These checks opened local WebRTC sockets, but no audio device or external provider. Negotiated media exchange, acoustic behaviour, provider entitlement, device compatibility and execution on the other five targets remain unverified by this migration check. No permanent tests were added.

## PR #552 refresh

Traced read-only Pi Stuff `a06eae4d..1338b66a1067c254fec46746ef96b6bd9456148b`. GipPity call setup now requests `gpt-live-1.1-codex`. The source's summary projection moves from Conversion-owned tree projection to the Notes public projection. Native summaries already consume `conversation.context()`, including native replacement summaries, and key their bounded cache by effective text, head, model and reasoning. They re-read that projection before caching and reject changed history rather than caching stale output.

`GippityVoiceControls.refreshContext(signal?)` is the explicit host boundary for refreshing an active call before retiring its outgoing context window. It serialises with voice controls, follows the active `refreshRealtimeAfterCompaction` setting, forces a fresh summary and honours cancellation. The host must await it before cutting the head. Existing native `compaction_end` handling still waits for the completed compaction submission before refreshing. Summary failure retains the established call and reports the error. Replacement failure stops the owned session rather than silently falling back. Context owns rollover admission and saved-note projection, not a voice-specific bridge. This does not claim parity with Pi's in-flight speech drain or held-delegation refresh machinery.

Grok now carries the source `stay_quiet` function, reserved-name rejection and quiet-turn timer. A quiet receipt does not demand speech. A configured silence interval can reconsider it, while muting, agent work, new context, speech and teardown cancel stale timers. Landed-update receipts no longer include a redundant timestamp. The session retains its existing actual-socket teardown and native task ownership. Dictation has no behavioural delta in this source range. GipPity's prompt changes are whitespace only, so no user or bundled voice prompt was rewritten.

A disposable probe exercised the production Grok session against an actual loopback WebSocket server. It verified quiet-tool advertisement and receipt, no immediate continuation, delayed reconsideration, mute cancellation, timestamp-free landed context and joined teardown. It also checked the actual GipPity call-request builder selects live 1.1. Focused Biome and diff-whitespace checks passed. No permanent tests, provider calls or audio devices were added. Active GipPity rollover replacement remains source-reviewed rather than newly runtime-validated. The root coordinator owns Context composition and the final repository gate.

Both voice options accept `projectContext({ conversationId, view }, context): Promise<ContextView>`. This explicit, host-owned projection can restore authorised retained checkpoint messages or add saved notes before summarisation. It runs only with context export enabled and a context model selected. GipPity repeats the projection before caching, so a changed saved note invalidates the in-flight summary. Callback failure remains visible and never falls back to incomplete native history. Neither voice package imports Context or reads a private checkpoint store.

For a host composing Context notes, the callback can use its authorised storage view:

```ts
async projectContext({ conversationId, view }, context) {
  const notes = await readSavedNotes(storage, conversationId, context);
  if (!notes.length) return view;
  return {
    ...view,
    messages: [{
      role: "user",
      content: `Saved continuity notes, background history only:\n${notes
        .map(note => `${note.path}\n${note.text}`).join("\n\n")}`,
      timestamp: 0,
    }, ...view.messages],
  };
}
```

The host imports `readSavedNotes` from Context, selects the authorised conversation and enforces its own export size policy. This notes composition is not a reconstruction of the source's archived tree ancestry. Hosts that retain checkpoint messages can provide those through the same projection instead. Focused strict TypeScript passed for both voice public entries and Board. This does not add live-provider or active-call acceptance.

## Alignment through PRs #558 and #561

Compared read-only Pi Stuff `84bd5bce60a77c4298484d4b7c810d4fe5220a1b` with `e4aa5bb43c560b722829a5123b3f2e05d3d9a19d`. The existing GipPity package carries applicable changes from both `pi-gippity-control` and Conversion's voice subtree. Grok follows `pi-grok-realtime`. No new product or Durable upgrade is involved. The separate Dictation package remains at its documented Howcode extraction pin. Neither its source nor the provider dictation protocols has an applicable delta here. Bundled and user-owned voice prompts were not rewritten.

### Providers, tools and request preparation

GipPity retains Codex Live and adds `realtime-2.1` and `realtime-2.1-mini`, their ten public Realtime voices, alternate voice, exact API-provider selection and optional web search. Public calls use the source multipart `/realtime/calls` request and public item/function protocol. Codex retains its separate JSON, alpha header and delegation protocol. Models supplies credentials for the selected provider only. Public API access rejects OAuth, invalid endpoints and conflicting authorization headers without switching accounts. Dictation still uses canonical Codex OAuth regardless of the selected voice model.

Public tools are snapshots of selected ordinary Durable registrations, dispatched through the existing internal nested task path. Argument preparation, hooks, the conversation environment, cancellation and replay policy remain intact. The source `web_search` function invokes selected `web_run` and retains its JSON-measured 24 KiB result bound. There is no voice-specific Code or Notebook bridge. GipPity declares the already-pinned TypeBox `1.3.27` required by this internal dispatcher. No dependency version was upgraded.

Codex request preparation retains the source's configurable Models sidecar, default model and reasoning, four-attempt policy, interval-preserving transcripts and `end_call` task result. An overfull interval is not clipped or retried unchanged. Prepared requests become ordinary user inputs without provenance wrappers. Call-local IDs prevent duplicate delivery without conflating IDs reused by a replacement call. Native user-entry consumption, rather than submission, arms answer-before-end. Successful final output is required. Failed or superseded work leaves the call open. Graceful audio closure drains accepted preparation. Explicit Stop reports each held or preparing request that was not sent and never replays it.

### Refresh and transferred ownership

The earlier refresh limitation above is superseded. Refresh holds new delegation admission, finishes accepted speech and its delegation decision, carries final voice history after the summary, and replaces the peer serially. Held work is then admitted against the current conversation. Work from the retired call returns through replacement-session context, not stale delegation IDs. A failed summary preserves the established call. A changed agent-history boundary rejects the refresh. Once the old peer closes, only voice-owned cancellation can interrupt replacement. Existing work can supply progress even when it predates voice startup. Completed reasoning summaries remain separate from visible text. Optional presentation events carry source call/item/turn identities, timing, acceptance and text hashes, not transcript plaintext.

Both voice packages retain selected-session Stop/Start over source-hosted authenticated handoffs. Stop cancels pending restart before joining its operation queue. Start reads current destination settings and context without acquiring a second physical microphone lease. Return arrival can reuse the original audio owner. A disconnected selected binding cannot silently start work on its old source conversation. Full component closure joins the resource chain. GipPity tracks channel grants separately from physical audio and joins each release exactly once.

GipPity also retains source same-address LAN takeover: matching certificate fingerprints, destination loopback verification of the exact source listener, browser acknowledgement before source shutdown, and a one-use, expiring reconnect token. Both hosts need explicit compatible LAN grants for the source port. The source listener closes before destination bind. The destination's fresh call then owns its own lifetime independently of the deliberately closed handoff channel. Unavailable takeover reports the reason and retains source hosting. Browser PCM is discarded before an offer and during peer closure. The native browser SDK retains `durable:<event>` subscriptions.

`lanStatus` and `connectLan` expose native listener state and acknowledged browser startup. Browser automation is an explicit host callback compatible with Browser's public `startBrowserVoice`, not a private import or dependency. Callers choose an advertised URL and an authorised browser route. Pi slash commands, terminal-pane discovery, global receipt files and Conversion's private diagnostic cards remain host surfaces, not emulated extension APIs.

### Disposable validation and assets

Focused package TypeScript, Biome, scoped Knip, emitted builds and public-entry imports passed. Disposable Node probes exercised real SQLite and memory Harnesses, Models, ordinary nested tool tasks, Undici HTTP requests, helper subprocesses, HTTPS, SSE and WebSockets. They verified:

- Public multipart setup, prepared ordinary-tool execution in the conversation environment, one admission for a duplicate call ID, graceful end and reopening SQLite without session replay.
- Codex interval preservation, hash-only event metadata, answer-before-end, accepted preparation surviving graceful audio closure and explicit cancellation reporting an unsent request.
- Held admission during a live refresh, speech drain before replacement, carried voice history, distinct call-local IDs, failed-summary retention and cancellation without admitting held work.
- GipPity same-address takeover and alternate `cedar` reconnect, with three physical acquisitions/releases and two channel-grant releases.
- Source-hosted Stop/Start, restart cancellation and return arrival in both products. Each chain retained one physical acquisition. GipPity released four channel grants, Grok two. Grok also rejected startup through a disconnected selection. Closing a source-hosted GipPity chain produced visible channel-close notifications, not a hidden rollback.
- Exact-provider selection, OAuth rejection, endpoint/header validation, strict preferences, tool-snapshot enforcement and the search result bound without external requests.

The HTTP and WebSocket fixtures validate owned protocol handling and lifecycle, not provider compatibility. No live provider, microphone or speaker was used. Browser audio was represented by native loopback clients, not a browser microphone acceptance session. Acoustic behaviour, entitlement, remote routing and execution on foreign platforms remain unverified.

All 36 tracked GipPity Rust, lockfile and notice files match the immutable target byte-for-byte. All six shipped helpers match that target's SHA256 values. Linux x64 is `8a8489a54ddd74accaec76a4fa281ea32713879bf0543d5b9904cded44b9cf11` and still requires at most glibc `2.34`. The carried executable itself passed a real credential-free WebRTC bridge offer, input mute, stop and shutdown without opening audio devices. No helper was rebuilt on this server. The native delta reports oversized data-channel events as errors instead of silently dropping the request. No permanent tests, framework edits, public release or install-link changes were added by this alignment.

## PR #575 and Durable 1.5

Compared immutable Pi Stuff `e4aa5bb43c560b722829a5123b3f2e05d3d9a19d` with `1eb7fb0c9424246272dc4871426ce5f719f56ca3`. The source checkout and its dirty Linux helpers were not modified or copied. Host settings persistence and Herdr pane shutdown remain host responsibilities. Neither package emulates Pi extensions or writes Pi diagnostic entries. Bundled and user-owned realtime system prompts are unchanged.

### Admission and Stop

Public GipPity opens one task-admission interval on new user speech. Delegation consumes that interval. An ordinary conversational response closes an unused interval. Fresh function-call IDs from work updates or late transcription cannot reopen it. Rejected progress-triggered delegation does not demand another response. Displayed transcription remains the provider's actual transcript, not the model's rewritten task.

Codex additionally deduplicates identical delegation input within its provider user-turn ID, even after the first task settles. A later user turn can intentionally repeat the request. Captured speech remains in the preparation interval when a delegation contains only a suffix. The task-preparation prompt preserves tone, register and emphasis, and recognises natural call wrap-ups without treating thanks alone or task completion as end intent.

LAN WebSocket release and HTTP Stop share the actual stop promise. HTTP success waits for completion, and teardown failures remain failures. Stop cancels a pending conversation startup before joining its operation queue. Browser-session closure also cancels startup before waiting. These operations do not reopen audio or replay work.

### Native audio and diagnostics

GipPity carries the target's Rust playout, packet diagnostics and Opus recovery. Short or resumed packet tails flush after a bounded buffering wait. A missed frame rebases the playout clock rather than emitting a catch-up burst. A missing slot can use a compatible successor packet's in-band FEC without consuming that successor's own slot. Incompatible or unavailable redundancy uses Opus packet-loss concealment. The JSONL contract is version 8 throughout native and LAN peers, including authenticated handoff validation.

Content-free native counters and LAN playback backlog reports are explicit `GippityPresentation` events: `audio-diagnostics` and `lan-playback-diagnostics`. The host chooses whether to retain them. Transcript plaintext is not included. Diagnostics do not append model input or use Pi's `appendEntry`. Grok carries the source's 60 ms playback startup and depletion buffer, bounded tail wait, immediate drain handling and opt-in native playback counters.

### Native Durable observation

Both packages use public `Conversation.watch()` handles and tagged watch calls instead of the removed experimental `watchEvents`. They project the public built-in live documents and read missed committed entries through the conversation's native paginated history. A folded watch revision can omit arbitrarily many entries from its bounded window, so the window alone is not delivery evidence. Existing history is skipped at attachment, and stop joins the owned in-flight observer callback.

Final assistant entries are forwarded before run-end settlement, preserving answer-before-end when both arrive together. A committed `CompactionEntry` triggers context refresh even if the entire compaction occurred between watch revisions. Failed watches remain visible rather than silently dropping observation. Grok's transfer readiness reads native live work and inbox state together in a host transaction. Tool schemas follow the public arbitrary-object tool contract, not a TypeBox-only assumption.

### Validation and artifact provenance

Disposable Node probes exercised real SQLite and memory Harnesses, native service tasks, loopback WebSockets and the shipped Linux helper. They verified a 261-entry folded-window gap without loss or duplicate delivery, final-entry ordering, committed compaction refresh and joined observer shutdown. Public task admission reached ordinary Durable submissions while progress-triggered calls were rejected. Late transcription stayed verbatim. Real LAN sockets verified cancellation during startup and duplicate Stop sharing the same completion. Grok's real service invocation delivered the final result across a trimmed window, refreshed compaction context and joined provider, audio and observer teardown.

The Linux protocol-8 helper completed three credential-free WebRTC bridge offers, PCM submission, input muting, speaker epochs, stop and shutdown. A disposable Rust executable exercised the production tail timeout, clock rebase and Grok buffering modules. The existing five playout checks also passed through that temporary crate. No permanent tests, provider traffic, microphones or speakers were added. These checks do not establish acoustic quality, provider entitlement or foreign-platform execution.

Grok's six helpers and six notices were downloaded from successful official workflow [41856088842](https://github.com/IgorWarzocha/howaboua-pi-stuff/actions/runs/41856088842), whose source is `2b902097ae11608b18e61384c8f115841a5638d9`. Every byte matches the committed `1eb7fb0c` manifest. All ten Rust, manifest, lockfile and build-resource files match that immutable target, including its pinned `serde_json` `1.0.154`. Its upstream input fingerprint is `4fef632645a9c44034395852a6f41193e81b1e608b22a59908feeabea5ae1ea0`. Linux x64 passed the helper's device-free `--check` and requires at most glibc `2.34`.

The original GipPity FEC workflow had a cancelled Darwin ARM64 job. Supported recovery workflow [41928487606](https://github.com/IgorWarzocha/howaboua-pi-stuff/actions/runs/41928487606) successfully rebuilt the exact `1eb7fb0c` source on all six official targets and committed the assets as `aef34e51f9871b3d3e41441aa3b64166a88b2704`. All six shipped helpers were downloaded from that run and match the committed Git blobs, not rebuilt on this server. Linux x64 is `4aee86377d48d47b5382efd4d52c45660e33ce88f13ee31de5dee6ec74902abf`, reports protocol 8 and requires at most glibc `2.34`. The 36 GipPity Rust, lockfile and notice files match the immutable target byte-for-byte.

Focused strict TypeScript reports no voice-package diagnostics. The final workspace gate passes with the approved dependency declaration exception recorded in the main parity ledger. This does not establish strict validity of Chord 1.5's published declarations.
