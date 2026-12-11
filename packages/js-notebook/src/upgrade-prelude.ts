import type { HostFunction, QuickJS } from "quickjs-wasi";
import {
	audioOutputFactorySource,
	contentOutputFactorySource,
} from "../../execution/src/content-output.ts";
import type { JsInventory, JsSnapshot } from "./protocol.ts";

// The original controller owns tool promises, exit identity, and store/load.
// Keep it and all captured user references alive. Add only the output helpers.
const upgrade = String.raw`(original, bridge, bindings, global, hasOldContent) => {
  const {text, image} = global;
  const makeAudio = ${audioOutputFactorySource};
  let emitAudio;
  const audio = value => emitAudio(value);
  const content = (${contentOutputFactorySource})(text, image, audio);
  // Use a pending reference when the old global is immutable or the global
  // object is sealed. A user's own binding always wins, including after restore.
  const fallback = (name, get) => {
    if (bindings.has(name) || bindings.masked(name)) return;
    const ref = bindings.ref(name);
    ref.kind = "const";
    ref.get = get;
    ref.set = undefined;
  };
  return {
    audio, content,
    observe: original.observe, settle: original.settle, status: original.status,
    configure(json) {
      original.configure(json);
      emitAudio = makeAudio(url => bridge("audio", url), text);
      if (hasOldContent || !("content" in global)) fallback("content", () => content);
      if (!("audio" in global)) fallback("audio", () => audio);
    }
  };
}`;

export function upgradePrelude(
	vm: QuickJS,
	snapshot: JsSnapshot,
	inventory: JsInventory,
	bindings: number,
	bridge: HostFunction,
): number {
	const control = vm.withScope((scope) => {
		const factory = vm.evalCode(upgrade, "js-notebook-media.js");
		const next = vm.callFunction(
			factory,
			vm.undefined,
			vm.importHandle(snapshot.controller),
			vm.newFunction("js-notebook.bridge", bridge),
			vm.importHandle(bindings),
			vm.global,
			snapshot.legacyPrelude === "content" ? vm.true : vm.false,
		);
		const names = new Set(vm.global.getOwnPropertyNames());
		for (const name of ["audio", "content"]) {
			if (
				names.has(name) ||
				inventory.declarations.some((entry) => entry.name === name)
			)
				continue;
			vm.global.defineProp(name, next.getProp(name), {
				writable: false,
				configurable: false,
				enumerable: false,
			});
			inventory.baseline.push(name);
		}
		return scope.escape(next);
	});
	return vm.exportHandle(control);
}
