# Shared execution

## PR #575 and Durable 1.5 alignment

Compared read-only Pi Stuff `e4aa5bb43c560b722829a5123b3f2e05d3d9a19d..1eb7fb0c9424246272dc4871426ce5f719f56ca3`. Code, Deno Notebook, TS Notebook, JS Notebook and Worker Code share one discovery instruction: obtain help while current arguments are unknown, then reuse known arguments. Tool schemas and callable selection remain unchanged.

Ordinary registrations now accept Durable 1.5 JSON Schema contracts without TypeBox-only markers. Shared argument admission, omitted-input checks and structured-output validation use published `pi-schema`. Component-owned TypeBox schemas remain supported. Tagged watch calls preserve progress ownership and propagate observation failures. No component-specific bridge or Pi extension adapter is introduced.

The existing real V8 workflow passed after validator migration. Disposable real SQLite/Harness probes invoked plain JSON Schema registrations through TS and JS, preserved structured results and coercion, isolated candidate mutations, and reopened committed state without replaying the nested effect. TS rejected an invalid whole cell before its effect and resolved a Node import. JS restored a closure over retained state. Nine retained Board, Code and shell workflows passed on 1.5. No permanent test was added.

## PR #561 alignment

The read-only comparison covers Pi Stuff `84bd5bce60a77c4298484d4b7c810d4fe5220a1b..e4aa5bb43c560b722829a5123b3f2e05d3d9a19d`, including PR #561. Nested function calls decode JSON object or array strings before registration preparation, validation and hooks. Help-backed `"help"` becomes `{}`. Schema-valid strings remain literal. Explicit native `prepareArguments` handlers retain their existing non-JSON string inputs rather than losing accepted functionality. Configured commands serialise object and array input to JSON, preserving literal strings and the existing native `{input:string}` envelope.

Every currently callable registration remains discoverable, including deferred tools. Selection is resolved afresh through `runtime.agent()` at cell admission, so there is no Pi execution-mode latch to clear after tree navigation. Pi branch restoration and mode selection belong to the host. No Pi loader-alias injection, tool bridge or alternate catalogue is introduced.

Disposable checks drove emitted Code, Deno Notebook, TS Notebook and JS Notebook through actual Durable Harness instances. All four accepted structured JSON strings, help, literal strings and command object, array and raw-string inputs. Invalid primitive input did not execute another effect. The existing V8 integration workflow passed. No permanent tests were added.

## PR #552 refresh

Merged-head `1338b66a..84bd5bce` adds existing-Deno isolated candidates. The internal coordinator now reserves one normal lane and four isolated lanes atomically for Notebook only, including pending startup and completion. Code and Worker Code retain single-cell admission. Interrupted tasks keep their existing uncertain-outcome and no-replay policy. Generic truncation notices across all three products now tell the caller to narrow reads, fetch missing help separately and never replay side effects for output. A disposable real Harness with Deno exercised concurrent public exec calls, admission limits, wait receipts and truncation guidance. [Notebook evidence](notebook.md#pr-552-refresh) records fork persistence and cleanup validation.

Traced read-only Pi Stuff `a06eae4d..1338b66a1067c254fec46746ef96b6bd9456148b` across `adapter/code-mode`, `code-mode.ts` and `tools/code-mode`, including public tools, host protocol, nested dispatch, shared runtime and protected delivery. Ordinary wrapped Durable registrations already own nested argument preparation, admission, hooks, output and termination propagation. These are native equivalents of the source's move to Pi-owned execution, without component-specific bridges. Omitted input remains schema-aware rather than gaining a separate Pi adapter flag.

Notes-specific write counters and completion fields were never part of these portable cell contracts, so their deletion needs no parallel cleanup here. Pi protected-delivery event moves and saved-session compatibility do not justify an event bus or session importer. Deno guidance and error changes are recorded in [Notebook parity](notebook.md), and the existing transport equivalents in [provider parity](openai-responses.md).

The new TypeScript execution engine and parallel TS admission remain explicitly excluded. The isolated pragma is accepted only by existing Deno Notebook. Code keeps its pinned fresh V8 isolate and Notebook its persistent Deno kernel. Worker Code's existing QuickJS runtime is unchanged, not a port of the excluded QuickJS Notebook work. No shell implementation delta appears in this source range. Existing cancellation, uncertain-outcome handling and process-local shell boundaries are preserved.

The shared implementation is internal to Code, Notebook and Worker Code. Ordinary Durable tool registrations are its dispatch boundary. No execution mode requires per-tool adapters or a Pi extension API shim. Worker Code imports only the runtime-neutral cell and nested-dispatch sources, not native shell modules.

## Sources

- Durable 1.0.2, source revision `f5d20047b3ad43d068a8eb61bd4e1f193bedbce6`, `packages/durable/src/harness/tool.ts`, `output.ts`, `agent.ts`, `generation.ts` and `usage.ts`.
- The output buffer was refreshed from the published Durable 1.0.4 source map. Nested invocation now supports its `outputWindow` and skipped-output contract, with progress intervals taken from the Harness settings.
- Code and Notebook source revision `b2006db9def12c373ae48e70044d30f7d6b7e34f`, `packages/pi-codex-conversion/src/tools/code-mode/exec-contract.ts`, `host-protocol.ts`, `public-tools.ts`, `tool-source.ts`, `custom-tools.ts` and `custom-tool-runner.ts`.
- `packages/execution/NOTICE` retains the MIT notices. The bounded output buffer and progress committer derive from Durable's implementation. The leading exec pragma parser and provider grammar derive from the pinned Code source.
- The 2026-10-19 alignment inspected Pi Stuff `7f3295e67a8e6146b2a6922b56a06fa4db5c3a32`, including local commits, for help-backed discovery, omitted nested input, resumed admission and shell output draining. Pi prompt-mode switching and global destructive Notebook retention remain host-policy exclusions.

## Dispatch

`createCellCoordinator` resolves the conversation's selected, filtered, wrapped registrations through the public `TaskRuntime.agent()` API. Dispatch uses Durable 1.2.0's `Agent.callable`, so tools-only registrations are available and model-only registrations are excluded. Tool names remain unchanged, including names requiring JavaScript bracket access. Drivers receive these registrations and callable functions automatically.

Every nested call creates an owned Durable task. Raw JSON values pass through the registration's `prepareArguments` before schema validation. The selected extensions' `ToolTask` hooks run in extension order. Before hooks can replace arguments or block a call. Replacement arguments are validated again before intent commits. The task commits the final arguments and replay policy before executing the registration.

The V8 host serialises omitted arguments as null. Preparation receives undefined only when null fails the actual registration schema and an empty object passes. Schema-valid nulls survive both native drivers. Undefined preparation results become an empty object only when that object is schema-valid. A disposable real Harness and V8 probe verified no-argument preparation without changing ordinary schema validation.

Tool execution and hooks receive the Harness's shared Models collection through Durable 1.1.0's public `models` field, preserving the host's catalog, credentials and request transforms.

Durable 1.2.0 tool results use `output`. Invocation and cell documents migrate version-one `content` snapshots, and readers normalise old terminal task receipts. Transcript messages still use `content`. The execution API also supplies `retainedOutput()` and `executeTool()`. Calls through the latter use the public native `ToolTask` and `NestedCallDoc`, owned by the invoking task, with keyed reattachment and cleanup. This does not replace the cell scheduler or its output observations and ordered controls.

Output, details and diagnostics commit while tools run. Final results preserve images, errors, usage and controls. The output retention limits, UTF-8 handling, sanitization and truncation diagnostics follow Durable. Usage updates the conversation's ordinary `UsageDoc` in the same transaction as the terminal result. Nested audit entries have no model contribution. No synthetic assistant calls or tool-result messages are appended.

Nested recovery reruns only when both the committed and current registration policies are `safe`. Unsafe or unavailable interrupted calls report uncertainty and retained output. Execution throws fail the task and cancel its owned work. A returned `isError` result completes normally, as Durable does. Before-hook failures block the call. After-hook failures are reported without discarding the preceding result.

`tools[name](value, signal)` supports per-call cancellation. Cancellation marks the nested task and awaits its settlement. Its owned tasks and conversations follow Durable's cancellation scope.

Mandatory child cancellation uses a cleanup context without the cancelled caller signal and is joined even when the observer wait rejects. An aborted nested task whose execution intent already committed reports that it may have partially run.

## Cells

A cell is a foreground, conversation-owned task, not a child of the outer `exec` or `wait` tool invocation. An outer observer can settle while its cell continues running. Ordinary idle waits and conversation aborts still include that cell and its descendants. Admission checks and task creation are atomic. Modes select either single-cell admission or a bounded normal queue with independent isolated capacity or a combined worker limit. The language engine owns serial execution of admitted normal cells.

`CellEngine.run` owns the driver's language runtime and globals. The shared task supplies tools, environment and lifecycle APIs. `publish` commits text, images and error snapshots. `checkpoint` commits driver-specific JSON. `requestYield` commits a yield counter and wakes observers without ending the engine invocation. Completed snapshots and checkpoints remain in `CellStateDoc` because Durable retires task-scoped documents at settlement.

The cell commits execution intent before running arbitrary source. Recovery after that intent reports an interrupted cell and never replays its source. Abort signals the engine and cancels owned work through Durable. Closing the coordinator signals active engines, joins their invocations and closes the engine once.

Nested controls combine in invocation order into the final cell result. Tool additions are unioned, termination is preserved and the first handoff wins. The final outer result lets Durable apply its ordinary post-tool-round policy. Yield snapshots do not terminate or hand off the conversation while a cell still runs.

## Provider surface

The `GenerationTask.beforeRequest` hook projects only request-local system `toolsAdded` and `toolsRemoved` deltas. The selected execution surface retains its exact tool schema and grammar. Stored entries, existing calls and results, and the actual agent tool selection remain unchanged. Tools removed by real agent filters are neither listed nor callable.

Code and Notebook can be installed together. Select exactly one with `conversation.configure({ extensions: [...] })`. Selecting both refuses cell startup with a configuration error. Each mode owns distinct cell and nested-task definition names.

Both drivers share the exec source parser and grammar. Empty source, malformed pragmas, unsupported budget fields, non-integer budgets and limits outside the accepted ranges fail before source execution.

Top-level waits share the source's adaptive budget policy. Incomplete observations double the wait window, starting at a five-second minimum and growing to thirty minutes. An explicitly requested longer wait remains the floor. Drivers reset the incomplete-observation count after completion, termination or an observation error.

The `84bd5bce` mistaken-shell-handle recovery is retained. A missing numeric cell handle can continue a shell session through the selected ordinary `write_stdin` registration and its normal nested hooks. Recovery uses the requested shell wait budget, not the adaptive cell budget. It reports recovery, output, running-session guidance and the exit code. Unknown process IDs preserve the unknown-cell failure. Termination never takes this route. Recovered polls are direct receipts, not cumulative cell snapshots, so Notebook's observation cursor does not discard later chunks. A disposable real Durable and shell probe exercised repeated polls, exit, unknown IDs and the termination boundary.

Ordinary registrations can carry optional `executionHints` with usage, output description, loading preference, direct-call yield budget and runtime input schema. `readToolContract` validates these fields and supplies defaults for registrations without hints. This metadata controls runtime help and observation, not the implementation schema, argument repair or selected tool set. The shared source scanner applies the largest configured yield budget among direct executable tool references. Comments, quoted strings, regular expressions and non-executable template text do not trigger an override. Names remain unchanged and bracket calls support names that are not JavaScript identifiers.

Explicit `executionHints.discovery: "help"` identifies tools whose no-argument calls return usage without performing an operation. Promoted entries show only their reference and description. Default runtime usage for these tools is a no-argument call. Tools own their empty-call implementation, and structured calls still pass `{}` through the ordinary registration. No optional-schema heuristic changes third-party tools.

`executionHints.nativeOnly` adds a generic execution boundary. Native-only tools remain on the provider surface and cannot run inside cells. Durable strips registration metadata from provider declarations, so the host binds Code or Notebook to the same Harness. Projection then resolves the selected wrapped registrations through the public conversation API. Discovery and dispatch enforce the same policy, including retained Notebook functions and nested recovery. Unbound components preserve their existing execution-only projection.

The TOML command factory and direct process backend are shared internal modules, exposed by both public products. Notebook does not depend on Code to load commands. Trusted roots and a namespace-bound backend are explicit host inputs. Loaded commands are ordinary unsafe-replay registrations with scalar argument repair and runtime hints. Live inventory changes publish through the ordinary registry. Invocation rereads the current definition, validates the conversation's environment namespace and executes directly without shell expansion.

The shared JavaScript projection honours declared `structuredOutputSchema` values, including a schema tool's own value on an error result. Without a schema it preserves the existing projection: meaningful details become structured fields with accompanying output, while empty details fall back to parsed JSON text or plain text. String details matching the complete text result remain strings, including JSON-looking command output. Images retain data URLs usable by the drivers' image helpers. Errors without a structured value expose diagnostics and retain the full result on `NestedToolError.result`.

## Evidence

Generic task-scoped origin metadata records the actual ordinary admission when a cell starts and propagates transactionally to child tasks. It is never taken from model arguments or reconstructed from the latest wrapper. Consumers still have to verify the live originating slot. The [Guardian checks](guardian.md) exercised nested admission while that slot was pending and rejection after a cell yielded past its completion.

A live wait renews the cell's origin only after validating its conversation and task kind. Each newly created child freezes the origin transactionally, so renewal cannot reattribute an already admitted invocation. Guardian's live pending-slot and captured parent-response checks remain unchanged. A disposable real Harness and V8 probe verified nested admission under the active wait rather than the retired exec, then confirmed that both retired admissions fail the live-slot predicate.

`packages/code/test/integration.test.ts` drives the actual V8 host through the real Durable Harness and faux provider. It checks that an ordinary side effect executes once across conversation-owned yielding and reaches the model through V8.

`packages/code/test/output.test.ts` checks fresh wait budgets and nonduplicated delivery through V8. `packages/notebook/test/runtime.test.ts` drives real Deno and the Harness. It checks persistence without source replay, cross-conversation checkpoint isolation, incremental observation and cancellation of unawaited nested calls.

`test/toolkit.test.ts` installs both modes with context management. It checks native-only projection, nested-call rejection and live state retention after rollover and mode switching. The earlier all-tool feature tour is not retained.

Worker Code's [real workerd workflow](worker-code.md) additionally exercises concurrent nested effects and incremental delivery through an impure guest handler, plus conversation abort and explicit cell termination. Application-level D1 process-loss checks belong to the consuming Site.

Run the actual shared routes with `node --test packages/code/test/integration.test.ts packages/code/test/output.test.ts packages/notebook/test/runtime.test.ts`.
