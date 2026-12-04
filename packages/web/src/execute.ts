import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { CodexCookieStore } from "../../../internal/codex/cloudflare-cookies.ts";
import { resolveCodexToolModel } from "../../../internal/codex/config.ts";
import {
	callingModel,
	providerSessionId,
} from "../../../internal/codex/durable.ts";
import { codexToolProviderHeaders } from "../../../internal/codex/headers.ts";
import { fetchCodexTool } from "../../../internal/codex/http.ts";
import {
	resolveCodexToolProvider,
	supportsExecutableCodexTool,
} from "../../../internal/codex/resolve.ts";
import type {
	CodexRuntimeOptions,
	CodexToolProvider,
} from "../../../internal/codex/types.ts";
import {
	DEFAULT_WEB_SEARCH_MODEL,
	WEB_SEARCH_MAX_RESPONSE_BYTES,
	WEB_SEARCH_UNSUPPORTED_MESSAGE,
	type WebRunOutput,
} from "./contract.ts";
import { buildWebSearchRequest, normalizeSearchResponse } from "./request.ts";

export interface WebSearchToolOptions extends CodexRuntimeOptions {
	model?: string | (() => string | undefined);
	/** Native Worker fetch. Defaults to Node's proxy and permitted-cookie transport. */
	runtime?: "node" | "workerd";
	/** Host-owned, account-scoped cookie persistence. Only service response cookies are retained. */
	cookieStore?: (
		provider: CodexToolProvider,
		context: Context,
	) => CodexCookieStore | Promise<CodexCookieStore>;
	/** Explicit host egress, including Worker service bindings. Otherwise use the selected runtime. */
	fetch?: typeof globalThis.fetch;
}

export interface WebRunExecutionResult {
	text: string;
	details: WebRunOutput;
}

export async function executeCodexWebSearch(
	params: Record<string, unknown>,
	api: ToolExecutionApi,
	context: Context,
	options: WebSearchToolOptions,
): Promise<WebRunExecutionResult> {
	const current = await callingModel(api, options, context);
	if (!supportsExecutableCodexTool(current, options))
		throw new Error(WEB_SEARCH_UNSUPPORTED_MESSAGE);
	const provider = await resolveCodexToolProvider(current, options, context);
	const configured =
		(typeof options.model === "function" ? options.model() : options.model) ??
		(options.runtime === "workerd"
			? undefined
			: process.env["PI_CODEX_MODEL"]?.trim() || undefined);
	const body = buildWebSearchRequest(params, {
		id: await providerSessionId(api, context),
		model:
			provider.route === "configured-responses"
				? (provider.model ?? DEFAULT_WEB_SEARCH_MODEL)
				: resolveCodexToolModel(
						options.routes ?? { providers: {} },
						current,
						configured ?? DEFAULT_WEB_SEARCH_MODEL,
					),
	});
	let response;
	try {
		response = await fetchCodexTool(provider.searchUrl, {
			method: "POST",
			headers: codexToolProviderHeaders(provider, options.runtime),
			body: JSON.stringify(body),
			...(context.abortSignal ? { signal: context.abortSignal } : {}),
			maxResponseBytes: WEB_SEARCH_MAX_RESPONSE_BYTES,
			...(options.runtime ? { runtime: options.runtime } : {}),
			...(options.cookieStore
				? { cookieStore: await options.cookieStore(provider, context) }
				: {}),
			...(options.fetch ? { fetch: options.fetch } : {}),
		});
	} catch (error) {
		const limitMessage =
			"Codex tool response exceeded " +
			WEB_SEARCH_MAX_RESPONSE_BYTES +
			" bytes";
		if (error instanceof Error && error.message === limitMessage)
			throw new Error(limitMessage);
		throw new Error("web_run search request failed or was interrupted.");
	}
	// The backend body becomes Durable state and model-visible diagnostics.
	const redact = (text: string) =>
		response.redact(
			provider.token ? text.replaceAll(provider.token, "[redacted]") : text,
		);
	const responseText = response.text;
	const challenge =
		response.headers.get("cf-mitigated")?.toLowerCase() === "challenge" ||
		(response.headers.get("server")?.toLowerCase() === "cloudflare" &&
			responseText.trimStart().startsWith("<html"));
	if (response.status < 200 || response.status >= 300) {
		if (
			response.status === 403 &&
			(challenge || responseText.toLowerCase().includes("cloudflare"))
		)
			throw new Error(
				"web_run search failed: HTTP 403 Cloudflare challenge. Try again later.",
			);
		if (response.status === 404 && responseText.includes('"Not Found"'))
			throw new Error(
				"web_run search failed: HTTP 404 Not Found (Codex endpoint unavailable for this account/backend)",
			);
		if (
			response.status === 401 ||
			(response.status === 403 &&
				/auth|token|credential|access_enforcement|oauth/i.test(responseText))
		)
			throw new Error(
				"web_run search access was rejected: HTTP " +
					response.status +
					". Ask the user to check credentials and access for the configured provider.",
			);
		throw new Error("web_run search failed: HTTP " + response.status);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(responseText);
	} catch {
		throw new Error("Web search returned an unreadable response. Try again.");
	}
	const details = normalizeSearchResponse(redactStrings(parsed, redact));
	const text =
		typeof details.output_text === "string" && details.output_text.trim()
			? details.output_text
			: JSON.stringify(details, null, 2);
	return { text, details };
}

function redactStrings(
	value: unknown,
	redact: (text: string) => string,
): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value))
		return value.map((item) => redactStrings(item, redact));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				redact(key),
				redactStrings(item, redact),
			]),
		);
	return value;
}
