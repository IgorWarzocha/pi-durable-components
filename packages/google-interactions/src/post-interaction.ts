import type {
	FetchFunction,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { classifyGoogleInteractionsError } from "@earendil-works/pi-ai/api/google-interactions-errors";
import { headersToRecord } from "@earendil-works/pi-ai/utils/headers";
import { retryProviderRequest } from "@earendil-works/pi-ai/utils/provider-retry";
import { redactInputImages } from "./media.ts";
import { googleBaseUrl, ultraProviderId } from "./model.ts";
import {
	adviceFromBody,
	adviceFromHeaders,
	nonUltraSkipsRetryWait,
	type RetryDecision,
	resolveRetryable429,
	waitForRetryAdvice,
} from "./retry-after.ts";

export function postInteraction(
	model: Model<"google-interactions">,
	body: Record<string, unknown>,
	headers: Headers,
	options: StreamOptions,
	send: FetchFunction,
	signal: AbortSignal,
	blockImages: () => boolean,
) {
	const ultra = model.provider === ultraProviderId;
	const url =
		googleBaseUrl +
		(ultra ? "/interactions:createPerUserQuota" : "/interactions");
	let serialized: { blocked: boolean; body: string } | undefined;

	return retryProviderRequest(
		async () => {
			let spentMs = 0;
			let adviceAttempts = 0;
			for (;;) {
				signal.throwIfAborted();
				const blocked = blockImages();
				if (serialized?.blocked !== blocked)
					serialized = {
						blocked,
						body: JSON.stringify(blocked ? redactInputImages(body) : body),
					};
				const result = await attempt(serialized.body);
				if (result.ok) return result;
				const failure = await readAttemptFailure(result, {
					ultra,
					modelId: model.id,
					maxRetryDelayMs: options.maxRetryDelayMs,
					spentMs,
					adviceAttempts,
				});
				if (failure.action === "throw" && failure.withStatus)
					throw Object.assign(new Error(failure.message), {
						status: result.status,
						headers: result.headers,
					});
				await options.onResponse?.(
					{ status: result.status, headers: headersToRecord(result.headers) },
					model,
				);
				if (failure.action === "throw") throw new Error(failure.message);
				await waitForRetryAdvice(failure.advice.deadlineMs, signal);
				spentMs += failure.advice.delayMs;
				adviceAttempts += 1;
			}
		},
		{
			...(options.maxRetries === undefined
				? {}
				: { maxRetries: options.maxRetries }),
			...(options.maxRetryDelayMs === undefined
				? {}
				: { maxRetryDelayMs: options.maxRetryDelayMs }),
			signal,
			onErrorResponse: (response) => options.onResponse?.(response, model),
		},
	);

	async function attempt(requestBody: string) {
		// Header timeout only. A slow stream still follows the conversation lifetime.
		const timeout = new AbortController();
		const timer =
			options.timeoutMs === undefined
				? undefined
				: setTimeout(() => timeout.abort(), options.timeoutMs);
		try {
			return await send(url, {
				method: "POST",
				headers,
				body: requestBody,
				signal: AbortSignal.any([signal, timeout.signal]),
				redirect: "error",
			});
		} catch (error) {
			if (timeout.signal.aborted && !signal.aborted)
				throw new Error("Gemini Interactions request timed out");
			throw error;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}
}

async function readAttemptFailure(
	response: Response,
	input: {
		ultra: boolean;
		modelId: string;
		maxRetryDelayMs: number | undefined;
		spentMs: number;
		adviceAttempts: number;
	},
): Promise<RetryDecision> {
	const headerAdvice =
		response.status === 429 ? adviceFromHeaders(response.headers) : undefined;
	const rawBody = await readErrorBody(response);
	const classified = input.ultra
		? classifyGoogleInteractionsError({
				status: response.status,
				headers: response.headers,
				body: rawBody,
				modelId: input.modelId,
			})
		: undefined;
	const message = classified?.message ?? httpMessage(response.status, rawBody);
	if (response.status !== 429 || classified?.final)
		return { action: "throw", message, withStatus: !classified?.final };
	return resolveRetryable429({
		advice: headerAdvice ?? adviceFromBody(rawBody),
		maxRetryDelayMs: input.maxRetryDelayMs,
		spentMs: input.spentMs,
		adviceAttempts: input.adviceAttempts,
		providerMessage: message,
		skipWait: !input.ultra && nonUltraSkipsRetryWait(rawBody),
	});
}

function httpMessage(status: number, rawBody: string) {
	return rawBody
		? `Gemini Interactions HTTP ${status}: ${rawBody}`
		: `Gemini Interactions HTTP ${status}`;
}

async function readErrorBody(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (text.length < 4000) {
			const part = await reader.read();
			if (part.done) break;
			text += decoder.decode(part.value, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return (text + decoder.decode()).slice(0, 4000);
}
