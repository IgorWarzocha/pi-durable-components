import { audioOutputFactorySource } from "../../../execution/src/content-output.ts";
import { installToolNamespacesSource } from "../../../execution/src/tool-namespaces.ts";
import { commandOutputFormatterSource } from "../../../notebook/src/command-output.ts";
import { VM_STORE_TOTAL_MAX, VM_STORE_VALUE_MAX } from "./limits.ts";

// The host bridge stays in this closure.
// Later scripts see let, const, function and class because they run in this same context.
export const VM_PRELUDE = String.raw`(hostBridge => {
  const parse = JSON.parse, stringify = JSON.stringify;
  const GuestError = Error, define = Object.defineProperty;
  const bridge = (kind, payload) => {
    const error = hostBridge(kind, payload);
    if (error !== undefined) throw new GuestError(error);
  };
  // The binder and every published accessor must belong to this realm, not the worker.
  const identifier = /^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u;
  define(globalThis, Symbol.for('pi.vm-code/init'), {
    value: Object.freeze({
      bind(kind, name, read, write) {
        if (!['let','const','class','function','var'].includes(kind) ||
            typeof name !== 'string' || !identifier.test(name) ||
            typeof read !== 'function' || typeof write !== 'function')
          throw new GuestError('Invalid binding');
        define(globalThis, name, {
          configurable: kind === 'function' || kind === 'var', enumerable: false,
          get() { return read(); },
          set(value) { write(value); }
        });
        bridge('bind', stringify({ kind, name }));
      }
    }),
    writable: false, configurable: false, enumerable: false
  });
  const formatCommand = ${commandOutputFormatterSource};
  const VALUE_MAX = ${VM_STORE_VALUE_MAX}, TOTAL_MAX = ${VM_STORE_TOTAL_MAX};
  const pending = new Map(), stored = new Map(), outputs = new WeakMap();
  const unawaited = new Map(), tracked = new WeakMap();
  class ToolPromise extends Promise {
    static get [Symbol.species]() { return Promise; }
    then(onFulfilled, onRejected) {
      const id = tracked.get(this);
      if (id !== undefined) unawaited.delete(id);
      return super.then(onFulfilled, onRejected);
    }
  }
  const emptyTools = Object.freeze(Object.create(null)), emptyMetadata = Object.freeze([]);
  const namespaceState = { toolNamespaces: emptyTools };
  // The shared installer writes to a guest-private backing object; the
  // persistent actual global is a read-only view, not a retargetable alias.
  const install = (globalThis => (${installToolNamespacesSource}))(namespaceState);
  let next = 0, tools = emptyTools, metadata = emptyMetadata, retireNamespaces;
  const retire = () => {
    tools = emptyTools;
    metadata = emptyMetadata;
    const clear = retireNamespaces;
    retireNamespaces = undefined;
    clear?.();
  };
  const describe = e => { try { return e instanceof Error ? String(e.name) + ': ' + String(e.message) : String(e); } catch { return 'The script threw a value that cannot be described'; } };
  const format = value => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return describe(value);
    if (value instanceof Promise) return '[Promise — missing await]';
    try { return stringify(value, (_, v) => typeof v === 'bigint' ? String(v) + 'n' : v instanceof Error ? describe(v) : v instanceof Promise ? '[Promise — missing await]' : v) ?? String(value); }
    catch { return String(value); }
  };
  const text = value => bridge('text', outputs.has(value) && typeof value.output === 'string' ? formatCommand(value, outputs.get(value)) : format(value));
  const image = (value, detail) => {
    let url = typeof value === 'string' ? value : value?.image_url;
    if (!url && value?.type === 'image' && typeof value.data === 'string' && typeof value.mimeType === 'string')
      url = value.data.startsWith('data:') ? value.data : 'data:' + value.mimeType + ';base64,' + value.data;
    if (typeof url !== 'string' || !/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(url)) throw new TypeError('image expects base64 image data; remote image URLs are unavailable');
    detail ??= value?.detail ?? value?._meta?.['codex/imageDetail'] ?? 'high';
    if (!['auto','low','high','original'].includes(detail)) throw new TypeError('Invalid image detail');
    bridge('image', stringify({ type: 'input_image', image_url: url, detail }));
  };
  const makeAudio = ${audioOutputFactorySource};
  let emitAudio;
  const audio = value => emitAudio(value);
  const helpers = {
    text, image, audio,
    generatedImage: value => { image(value); if (value?.output_hint !== undefined) text(value.output_hint); },
    notify: value => bridge('notify', format(value)),
    exit: () => { const error = new Error('exit'); error.name = 'VmExit'; throw error; },
    store: (key, value) => {
      if (typeof key !== 'string') throw new TypeError('store key must be a string');
      const json = value === undefined ? undefined : stringify(value);
      if (value !== undefined && json === undefined) throw new TypeError('store expects JSON-compatible data');
      if (json !== undefined && json.length > VALUE_MAX) throw new Error('Stored value is too large; store less data');
      let size = json === undefined ? 0 : key.length + json.length;
      for (const [name, text] of stored) if (name !== key) size += name.length + text.length;
      if (size > TOTAL_MAX) throw new Error('Store is full; delete keys with store(key, undefined)');
      bridge('store', stringify({ key, json }));
      if (json === undefined) stored.delete(key); else stored.set(key, json);
    },
    load: key => { if (typeof key !== 'string') throw new TypeError('load key must be a string'); const json = stored.get(key); return json === undefined ? undefined : parse(json); },
    console: Object.freeze(Object.fromEntries(['log','info','warn','error','debug'].map(name => [name, (...args) => text(args.map(format).join(' '))])))
  };
  for (const [name, value] of Object.entries(helpers)) Object.defineProperty(globalThis, name, { value, configurable: false, writable: false });
  Object.defineProperty(globalThis, 'tools', { get: () => tools });
  Object.defineProperty(globalThis, 'ALL_TOOLS', { get: () => metadata });
  Object.defineProperty(globalThis, 'toolNamespaces', { get: () => namespaceState.toolNamespaces });
  return Object.freeze({
    configure(json, state) {
      emitAudio = makeAudio(url => bridge("audio", url), text);
      stored.clear();
      unawaited.clear();
      for (const [key, value] of Object.entries(parse(state))) stored.set(key, value);
      const definitions = parse(json), table = Object.create(null);
      for (const tool of definitions) table[tool.exposed] = (...args) => {
        const id = ++next;
        const promise = new ToolPromise((resolve, reject) => {
          if (tools !== table) throw new GuestError('Tool binding expired; resolve it from tools again in this cell');
          const value = args.length <= 1 ? args[0] : args;
          const json = value === undefined ? '' : stringify(value);
          pending.set(id, { resolve, reject, output: tool.output });
          try { bridge('call', stringify({ id, name: tool.name, json })); }
          catch (e) { pending.delete(id); reject(e); }
        });
        if (pending.has(id)) { tracked.set(promise, id); unawaited.set(id, 'tools.' + tool.exposed); }
        return promise;
      };
      tools = Object.freeze(table);
      retireNamespaces = install(table, definitions.flatMap(tool => tool.jsNamespace
        ? [{ tool: tool.exposed, name: tool.jsNamespace.name, methods: tool.jsNamespace.methods }]
        : []));
      metadata = Object.freeze(definitions.filter(t => t.description !== undefined).map(t => Object.freeze({ name: t.exposed, description: t.description })));
    },
    retire,
    settle(id, json, error) {
      const request = pending.get(id); if (!request) return;
      pending.delete(id);
      if (error !== undefined) request.reject(new Error(error));
      else {
        const value = json === '' ? undefined : parse(json);
        if (request.output && value !== null && typeof value === 'object') outputs.set(value, request.output === 'plain-command');
        request.resolve(value);
      }
    },
    pending() { return pending.size; },
    warnUnawaited() {
      if (!unawaited.size) return;
      const names = [...new Set(unawaited.values())].join(', ');
      unawaited.clear();
      text('[Warning: unawaited ' + names + ' call(s) — all tools.* are async; add await to read results]');
    },
    fail(message) { for (const request of pending.values()) request.reject(new Error(message)); pending.clear(); }
  });
})`;
