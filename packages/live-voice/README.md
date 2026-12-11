# Live Voice for Pi Durable

Gemini 4 Live calls and Gemini 3.5 Transcribe Live dictation for a Durable
conversation.
The component's host API starts and stops calls, mutes capture, sends typed
input, and finishes dictation. It can hand off a live call to another Gemini
or Grok session while keeping capture and playback on the original device.
The host owns the controls and editor.

The optional shared LAN listener lets a paired browser choose Gemini, Grok
or OpenAI for a call or dictation. Only providers supplied by the host
appear. Browsers use their own microphone and speaker. Dictation goes into
the browser's editable draft without submitting it.

```sh
npm install @howaboua/pi-durable-live-voice@0.14.0
```

Load `@howaboua/pi-durable-live-voice/component` with Models, PCM audio,
native network and state grants, and the application's shared audio lease.
Configure a Google AI Studio API key in Models. The audio and network grants
must match the conversation's execution namespace. A host composing
`createGeminiVoice` directly can receive live state and insert a finalized
dictation through the `present` and `draft` callbacks.

To customise Gemini's voice instructions, grant `geminiVoicePrompts` or
pass `prompts` to `createGeminiVoice`. Return Markdown as `global` and
optionally `project`. Only supply project text for trusted workspaces.
The component does not read Pi's prompt files automatically.

Voice can submit tasks to the bound conversation. The optional `tools`
configuration lists Durable registrations Gemini may invoke directly.
Context export is off unless the host sets `allowContext`. A dropped socket
can resume during a call, but media and sockets do not survive process
restart. An interrupted session must be started again explicitly.

For handoff, the host supplies an authenticated, ordered PCM24 channel,
selects the destination conversation and provides any permitted continuity
text. Grant `geminiVoiceHandoff` when loading the component, or pass
`authorizeHandoff` when composing it directly. The destination must be
authorised and prepared before the source releases the call. Neither the
channel nor the destination receives a local microphone grant.

## Pair a browser

Grant `liveVoiceLan` to the component to expose `api.lan`. Supply a
conversation-scoped HTTPS grant and, optionally, the `browserProvider` APIs
from registered Grok Voice and GipPity Voice instances. All providers must
share the host's audio lease. GipPity uses its configured Realtime backend.
Hosts composing extensions directly can register `createVoiceLan` alongside
their selected providers.

Start the listener with `lan.start(harness, conversationId, context)`. Open
one returned pairing link in a browser that trusts the host's certificate.
The link grants access to that conversation's voice and message controls
until the listener stops. Keep it private. Choose a provider and start the
microphone. Browser automation can use the Browser package's
`startBrowserVoice` with `provider: "live"`.

To prepare a destination while another conversation still owns the port,
call `lan.prepare(harness, conversationId, context)`. Its reservation
reports the approved origins, port and SHA-256 certificate fingerprint.
It does not bind the port, start media or issue a pairing link. Call
`reservation.activate(context)` once to listen, or `reservation.cancel()`
to release that reservation. Preparation alone does not move a call or
authenticate the existing listener.

A host can check the live source before releasing it:
`source.proveSource(proof => reservation.verifySource(proof, context), context)`.
The destination must reach the approved port over loopback with the same
TLS certificate. This proves listener identity, not browser ownership;
the destination still issues its own pairing links.

To check whether an existing browser page may cross conversations, both
listener grants must specify the same `browserTrustDomain` and exact set
of HTTPS origins. Set the domain only if both conversations trust all
scripts at those origins, including pages already open in other tabs.
Pass the destination identity to `source.proveSource` as its third
argument and use `reservation.verifySource(proof, context, "browser")`
in the callback. An ordinary listener proof cannot satisfy this check.
Neither check transfers pairing or starts audio.

For an OpenAI browser handoff, bind the destination GipPity controls to
the target conversation and register that instance's `browserProvider`
as the destination listener's `openai` provider. Pass the reservation
as the fifth argument to `controls.arrive(channel, continuity, context,
"webrtc", reservation)`. On the source, call
`lan.departOpenAI(channel, context)` with the other end of the
host-authenticated handoff channel. Both operations must run concurrently.
The destination activates its own listener and the browser reconnects
through the bundled page. Listener activation is not a receipt for a
successful media reconnect. Do not retry a failed transfer automatically.

The bundled page and SDK address the listener that served their scripts.
An old tab cannot flush its draft to a new conversation just because the
browser paired with another listener on the same port. Apps that call the
unscoped HTTP routes directly must handle listener changes themselves.

Set `allowProviderSettings` in the listener grant to let paired browsers
edit the selected provider's preferences. Changes apply on the next call.
Local audio devices and shortcuts are not browser settings.

Gemini supports Google preset voice IDs, language codes, thinking levels and
turn detection. Leave the voice blank to use Google's default. In manual
mode, unmute to speak and mute to submit your turn. Routine agent progress
stays in the background. Gemini can announce the latest result when the
current turn ends. Interrupting discards the queued announcement, not the
result itself.

Ask Gemini to end the call and it can say goodbye before hanging up.
Speak again during the farewell to stay on the call.

Closing the browser disconnects its microphone but leaves the call running.
Reconnect to the same listener to resume capture, or choose Stop to end the
call. If the host grants `VoiceLanGrant.handoff` and both providers support
PCM24 handoff, you can switch between Gemini and Grok without disconnecting
the browser microphone. The destination must also authorise its channel.
Otherwise stop the call before switching. Use `lan.stop()` to revoke
pairing and end the listener's active media. Neither the listener nor its
pairing survives a process restart.

### Custom browser apps

A listener grant can expose approved static apps through `remote.apps`.
They share the paired browser's access to the conversation. Serve only code
you trust. Choose `remote.mainApp` to use one as the default page. The bundled
page remains available at `/?bundled=1`.

From a paired browser, `/api/discovery` lists the app URLs and granted RPC
methods. Load `/_gippity/client.js` and call `GippityRemote.connect()` for
audio controls, activity, app events, RPC and the shared draft. Dictation
inserts into the draft without sending it. A stale edit reports a conflict
instead of overwriting a newer draft on another device.

Grant each callable method explicitly in `remote.rpc`. Arguments and results
are JSON. Handlers receive an abort signal for browser disconnect and listener
shutdown.
