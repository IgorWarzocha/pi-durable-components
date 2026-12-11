import { createHash } from "node:crypto";
import { JS_BINDINGS_SOURCE } from "./managed-bindings.ts";
import { JS_PRELUDE } from "./prelude.ts";
import type { JsSnapshot } from "./protocol.ts";
import { JS_SUPPORT_SOURCE } from "./support.ts";

// 3.6.3 changed host promise cleanup only. Its WASM is byte-identical to 3.6.2.
// These are exact boot images for that engine and js-notebook.bridge, not a
// general exemption for other builds. Support and binding code must match too.
const current = createHash("sha256")
	.update("js-notebook-v1/quickjs-wasi@3.6.2\0")
	.update(JS_PRELUDE)
	.digest();

function fingerprints(boot: Buffer) {
	const support = createHash("sha256")
		.update(boot)
		.update("js-notebook-support-v1\0")
		.update(JS_SUPPORT_SOURCE)
		.digest();
	const bindings = createHash("sha256")
		.update(support)
		.update(JS_BINDINGS_SOURCE)
		.digest();
	return {
		JSN1: boot,
		JSN2: boot,
		JSN3: support,
		JSN4: support,
		JSN5: bindings,
	};
}

const runtimes = {
	current: fingerprints(current),
	// 0.13.0: text and image globals only.
	basic: fingerprints(
		Buffer.from(
			"cd12b84404d8f622d192589e31cf0a21e2ef329bc271e14102885934b645b88f",
			"hex",
		),
	),
	// The following source build added an immutable text/image content helper.
	content: fingerprints(
		Buffer.from(
			"bcf201e6aefa6648fc6d933a90c6dd8423608fe14cc4377aef76db4121ea92d1",
			"hex",
		),
	),
} as const;

export function checkpointRuntime(bytes: Buffer) {
	const version = bytes.toString("latin1", 0, 4);
	if (
		bytes.length >= 40 &&
		(version === "JSN1" ||
			version === "JSN2" ||
			version === "JSN3" ||
			version === "JSN4" ||
			version === "JSN5")
	) {
		const fingerprint = bytes.subarray(4, 36);
		for (const key of ["current", "basic", "content"] as const) {
			if (fingerprint.equals(runtimes[key][version]))
				return key === "current"
					? { version }
					: { version, legacyPrelude: key };
		}
	}
	throw new Error(
		"This JS Notebook checkpoint uses a different runtime version; use the matching package version to recover it, or explicitly reset this project notebook",
	);
}

// A profile copy or project move does not boot the VM. Only a worker snapshot
// taken after installing the new helpers can use the current fingerprint.
export function writeCheckpointRuntime(header: Buffer, snapshot: JsSnapshot) {
	const version = snapshot.bindings === undefined ? "JSN4" : "JSN5";
	header.write(version);
	runtimes[snapshot.legacyPrelude ?? "current"][version].copy(header, 4);
}
