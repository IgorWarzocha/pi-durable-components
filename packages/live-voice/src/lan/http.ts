import type { IncomingMessage, ServerResponse } from "node:http";

// Allow JSON framing and escaping overhead around a 64 KiB draft.
const MAX_BODY = 400 * 1024;

export function json(response: ServerResponse, status: number, value: unknown) {
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
	});
	response.end(JSON.stringify(value));
}

export async function body(
	request: IncomingMessage,
): Promise<Record<string, unknown>> {
	if (request.headers["content-type"] !== "application/json")
		throw new Error("Expected a JSON request");
	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		length += chunk.length;
		if (length > MAX_BODY) throw new Error("Request is too large");
		chunks.push(chunk);
	}
	const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (typeof data !== "object" || data === null || Array.isArray(data))
		throw new Error("Expected a JSON object");
	return data as Record<string, unknown>;
}
