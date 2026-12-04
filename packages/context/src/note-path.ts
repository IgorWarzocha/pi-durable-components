// Adapted from Agent Stuff bb12abc6, Copyright (c) 2026 Igor Warzocha, MIT.
import { contextAgentName } from "./remote.ts";

export function noteAddress(path: string) {
	const marker = "/notes/";
	const index = path.startsWith("/") ? path.indexOf(marker) : -1;
	const agent = index > 0 ? contextAgentName(path.slice(0, index)) : undefined;
	const relative = index >= 0 ? path.slice(index + marker.length) : path;
	if (index < 0 && path.startsWith("/"))
		throw new Error("Absolute notes paths must use /<agent>/notes/<path>");
	const cleaned = relative.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	if (
		!cleaned ||
		Buffer.byteLength(cleaned) > 4096 ||
		/\p{Cc}/u.test(cleaned) ||
		cleaned
			.split("/")
			.some(
				(part) =>
					!part || part === "." || part === ".." || part.trim() !== part,
			)
	)
		throw new Error(`Invalid note path ${JSON.stringify(path)}`);
	return { agent, path: `/notes/${cleaned}` };
}
