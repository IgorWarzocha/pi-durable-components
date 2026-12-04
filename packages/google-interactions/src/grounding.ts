// Adapted from Agent Stuff's Gemini Interactions Google Search collector. See NOTICE.
import { object } from "./media.ts";

type Link = { url: string; label: string };

export type GroundingLinks = {
	readonly sources: readonly Link[];
	readonly suggestions: readonly Link[];
	readonly moreSources: boolean;
};

const sourceLimit = 9;
const suggestionLimit = 5;

export function collectGroundingLinks() {
	const sources: Link[] = [];
	const suggestions: Link[] = [];
	return {
		result(): GroundingLinks {
			return {
				sources: sources.slice(0, sourceLimit),
				suggestions,
				moreSources: sources.length > sourceLimit,
			};
		},
		addCitations(value: unknown) {
			if (!Array.isArray(value)) return;
			for (const annotation of value) {
				if (sources.length > sourceLimit) return;
				const fields = object(annotation);
				if (fields?.["type"] !== "url_citation") continue;
				const url = webUrl(fields["url"]);
				if (!url) continue;
				const label = cleanLabel(fields["title"]) || url.hostname;
				appendLink(sources, { url: url.href, label }, sourceLimit + 1);
			}
		},
		addSuggestions(value: unknown) {
			if (!Array.isArray(value)) return;
			for (const result of value) {
				if (suggestions.length >= suggestionLimit) return;
				const html = object(result)?.["search_suggestions"];
				if (typeof html !== "string" || html.length > 128 * 1024) continue;
				// Google's suggestion carousel emits linked chips. Only render their text and
				// direct Google Search destinations; never inject the returned HTML.
				for (const anchor of html.split(/<a\s/i).slice(1)) {
					if (suggestions.length >= suggestionLimit) return;
					const chip = /^([^>]*?)>(.*?)<\/a>/is.exec(anchor);
					if (!chip) continue;
					const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(
						chip[1] ?? "",
					);
					if (!href) continue;
					const url = webUrl(decodeEntities(href[1] ?? href[2] ?? ""));
					if (
						url?.origin !== "https://www.google.com" ||
						url.pathname !== "/search"
					)
						continue;
					const label = cleanLabel(
						decodeEntities((chip[2] ?? "").replace(/<[^>]*>/g, "")),
					);
					if (label)
						appendLink(suggestions, { url: url.href, label }, suggestionLimit);
				}
			}
		},
	};
}

function appendLink(links: Link[], link: Link, limit: number) {
	if (links.length < limit && !links.some(({ url }) => url === link.url))
		links.push(link);
}

function webUrl(value: unknown) {
	if (
		typeof value !== "string" ||
		value.length > 4096 ||
		/[\p{Cc}\p{Cf}]/u.test(value)
	)
		return;
	const url = URL.parse(value);
	if (
		url &&
		(url.protocol === "https:" || url.protocol === "http:") &&
		!url.username &&
		!url.password
	)
		return url;
}

function cleanLabel(value: unknown) {
	return typeof value === "string"
		? value
				.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 120)
		: "";
}

function decodeEntities(text: string) {
	return text.replace(/&(?:amp|quot|apos|lt|gt|#39);/g, (entity) => {
		switch (entity) {
			case "&amp;":
				return "&";
			case "&quot;":
				return '"';
			case "&apos;":
			case "&#39;":
				return "'";
			case "&lt;":
				return "<";
			case "&gt;":
				return ">";
			default:
				return entity;
		}
	});
}
