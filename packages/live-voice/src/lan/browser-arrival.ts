import { randomBytes, timingSafeEqual } from "node:crypto";
import type { WebSocket } from "ws";

const secret = () => randomBytes(32).toString("hex");
function equal(value: unknown, expected: string) {
	return (
		typeof value === "string" &&
		/^[0-9a-f]{64}$/.test(value) &&
		timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(expected, "hex"))
	);
}

/** A listener reservation owns exactly one departure credential and one media admission.
 * Neither is a pairing token. Leaving the pending state requires a successful provider resume. */
export function browserArrival(path: string, signal: AbortSignal) {
	let state:
		| {
				phase: "offered" | "claimed";
				key: string;
				arrival: object;
				until: number;
		  }
		| { phase: "starting" | "failed" }
		| undefined;
	let issued = false;
	function offer(arrival: object) {
		signal.throwIfAborted();
		if (issued) throw new Error("Browser arrival was already offered");
		issued = true;
		const key = secret();
		state = { phase: "offered", key, arrival, until: Date.now() + 60_000 };
		return { path, claim: key };
	}
	function claim(value: unknown) {
		if (
			signal.aborted ||
			state?.phase !== "offered" ||
			Date.now() >= state.until ||
			!equal(value, state.key)
		)
			return;
		const ticket = secret();
		state = { ...state, phase: "claimed", key: ticket };
		return ticket;
	}
	function admit(
		peer: WebSocket,
		resume: (arrival: object) => Promise<void>,
		report: (error: unknown) => void,
	) {
		const timeout = setTimeout(() => peer.terminate(), 5000);
		peer.once("close", () => clearTimeout(timeout));
		peer.once("message", (data, binary) => {
			clearTimeout(timeout);
			if (
				binary ||
				signal.aborted ||
				state?.phase !== "claimed" ||
				Date.now() >= state.until ||
				!equal(data.toString(), state.key)
			) {
				peer.close(1008, "Invalid arrival ticket");
				return;
			}
			const { arrival } = state;
			state = { phase: "starting" };
			void resume(arrival).then(
				() => {
					state = undefined;
				},
				(error) => {
					state = { phase: "failed" };
					peer.close(1011, "Voice arrival failed");
					report(error);
				},
			);
		});
	}
	return { offer, claim, admit, pending: () => state !== undefined };
}
