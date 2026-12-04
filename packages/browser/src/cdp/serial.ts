import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";

export function waitForTurn<T>(
	promise: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	return signal
		? awaitWithContext(promise, withAbortSignal(signal, BACKGROUND_CONTEXT))
		: promise;
}
