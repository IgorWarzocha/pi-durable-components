# VM Code Mode

Run JavaScript across successive `exec` cells in the same conversation. A function can close over a variable in one cell and use it after an awaited tool call in the next. Choose [Code Mode](../code) for a fresh V8 isolate per cell, or [TS Notebook](../ts-notebook) for Rust-backed TypeScript checking and saved profiles.

```js
let count = 0;
const next = () => ++count;
```

In the next cell, `text(next())` prints `1`. Use `ALL_TOOLS` to see the selected tools and `tools` to call them. Shell access goes through the conversation's shell tools. Guest code cannot import Node modules.

## Host setup

```sh
npm install @howaboua/pi-durable-vm-code@0.14.0
```

In a [component host](../../docs/marketplace.md), activate `@howaboua/pi-durable-vm-code` with the `durable.node-execution.v1` grant for the conversation's execution environment. Select it instead of another execution component. It provides `exec`, `wait`, `exec_command` and `write_stdin`. No state directory or separate V8 binary is required.

For a plain Durable host, register the extension before opening the Harness, then bind it:

```ts
import { createNodeShellBackend, createVmCode } from "@howaboua/pi-durable-vm-code";

const native = { environmentId: env.id };
const vm = createVmCode({
  native,
  shell: { backend: createNodeShellBackend(native) },
  cancelTask: (id, context) => harness.abortTask(id, context),
});
registry.install(vm.extension);
// After Harness.open(...):
vm.bind(harness);
```

Here `env` is the host's authorised local execution environment. Call `await vm.close()` before closing the Harness. For a host UI, the package's `/presentation` entry exports `vmCodeCapability`, `vmCodeSummary` and `vmCodeDetail`. Its `/history` entry reads retained forwarded tool calls.

If one Harness serves short-lived threads, call `vm.beginConversation(id)` before the thread's first run. After its last run settles, stop new submissions and call `await vm.releaseConversation(id)`. This discards the thread's bindings and store and waits for its cells and shell processes to stop. An observer disconnecting does not mean the run has settled. To reuse the ID, wait for release to finish and call `beginConversation(id)` again. Other conversations keep running and need no lifecycle calls. Reserve `vm.close()` for shutdown of the whole component.

The `maxHeapMiB` setting defaults to 256. On Node it limits the worker's V8 heap, not total process memory. ArrayBuffer backing stores, for example, can exceed that budget. Run untrusted code in a separate, resource-limited environment, not in this component.

On Linux, Bun requires `systemd-run` and a working systemd user manager to start the VM in a memory-limited scope. If the host cannot create that scope, use Node.js 22.19 or newer. Use Node for the bundled local PTY backend as well.

Use `wait` with the cell ID returned by `exec` to collect a pending tool call, or terminate the cell and discard its VM.

## Reset and recovery

Bindings belong to the live worker. A script error does not normally discard them. To clear them deliberately, send the following as the entire cell:

```js
// @exec: {"reset":true}
```

Use `store("name", value)` before a reset and `load("name")` afterwards for small JSON values. This store survives a manual reset or a preventive reset under memory pressure. It is not a disk checkpoint. Termination, a stall, a fatal worker failure or host shutdown drops both bindings and stored values. A tool called before the interruption may already have changed external state.
