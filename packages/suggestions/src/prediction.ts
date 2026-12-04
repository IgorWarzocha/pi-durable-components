import { randomUUID } from "node:crypto";
import {
	type Api,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	type Message,
	type Model,
	type Models,
} from "@earendil-works/pi-ai";
import { reportModelUsage } from "../../../internal/model-usage.ts";
import type {
	SuggestionEditor,
	SuggestionModel,
	SuggestionSettings,
} from "./contract.ts";
import { type Snapshot, samePrefix, update } from "./snapshot.ts";

const instruction =
	"Return only one concise draft of the user's next request to the assistant.";
export const defaultInstructions = `Advance the user's goal with a productive next step.
Do not echo the conversation or repeat requests, suggestions or completed work.
Avoid routine requests for commit hashes, summaries or more verification unless they unblock progress.
Use placeholders for missing details.`;

interface Lane {
	readonly id: string;
	readonly model: SuggestionModel;
	readonly window: string;
	readonly seen: readonly string[];
	readonly messages: readonly Message[];
}

class RequestFailed extends Error {
	constructor() {
		super("The suggestion model request failed.");
	}
}

export class Predictions {
	private lane: Lane | undefined;
	private readonly models: Models;
	private readonly editor: SuggestionEditor;

	constructor(models: Models, editor: SuggestionEditor) {
		this.models = models;
		this.editor = editor;
	}

	reset(): void {
		const lane = this.lane;
		this.lane = undefined;
		if (lane) cleanupSessionResources(lane.id);
	}

	async predict(
		settings: Extract<SuggestionSettings, { enabled: true }>,
		view: Snapshot,
		signal: AbortSignal,
		chatModel: () => Promise<{ provider: string; id: string } | undefined>,
		present: (text: string) => Promise<boolean>,
	): Promise<boolean> {
		if (
			this.lane &&
			(this.lane.window !== view.window || !samePrefix(this.lane.seen, view))
		)
			this.reset();
		const selected = settings.model;
		const available = async (ref: { provider: string; id: string }) =>
			(await this.models.getAvailable(ref.provider, { signal })).find(
				(model) => model.id === ref.id,
			);
		const instructions = [
			instruction,
			settings.instructions ?? defaultInstructions,
		]
			.filter(Boolean)
			.join("\n\n");
		const primary = await available(selected);
		if (primary) {
			if (!getSupportedThinkingLevels(primary).includes(selected.reasoning))
				throw new Error(
					"The selected suggestion reasoning level is unavailable.",
				);
			try {
				return await this.request(
					primary,
					selected,
					view,
					instructions,
					signal,
					present,
				);
			} catch (error) {
				if (
					!(error instanceof RequestFailed) ||
					!settings.useChatModelAsFallback ||
					signal.aborted
				)
					throw error;
			}
		} else if (!settings.useChatModelAsFallback) {
			throw new Error("The selected suggestion model is unavailable.");
		}
		signal.throwIfAborted();
		const chat = await chatModel();
		if (
			!chat ||
			(chat.provider === selected.provider && chat.id === selected.id)
		)
			throw new Error(
				"No different chat model is selected for suggestion fallback.",
			);
		const fallback = await available(chat);
		if (!fallback)
			throw new Error(
				"The current chat model is unavailable for suggestion fallback.",
			);
		const levels = getSupportedThinkingLevels(fallback);
		const reasoning = levels.includes(selected.reasoning)
			? selected.reasoning
			: levels[0];
		if (!reasoning)
			throw new Error("The fallback model has no supported reasoning level.");
		signal.throwIfAborted();
		const ref = { ...chat, reasoning };
		this.editor.fallback?.(ref);
		return this.request(fallback, ref, view, instructions, signal, present);
	}

	private async request(
		model: Model<Api>,
		selection: SuggestionModel,
		view: Snapshot,
		instructions: string,
		signal: AbortSignal,
		present: (text: string) => Promise<boolean>,
	): Promise<boolean> {
		signal.throwIfAborted();
		const previous = this.lane;
		const current =
			previous?.model.provider === selection.provider &&
			previous.model.id === selection.id &&
			previous.model.reasoning === selection.reasoning
				? previous
				: {
						id: randomUUID(),
						model: selection,
						window: view.window,
						seen: [],
						messages: [],
					};
		if (current.seen.length === view.turns.length) return false;
		const prompt: Message = {
			role: "user",
			content: update(view, current.seen.length),
			timestamp: Date.now(),
		};
		let adopted = false;
		try {
			const reply = await this.stream(
				model,
				current,
				prompt,
				instructions,
				signal,
			);
			reportModelUsage(reply, {}, (event) => this.editor.usage?.(event));
			signal.throwIfAborted();
			if (reply.stopReason === "error") throw new RequestFailed();
			if (reply.stopReason === "aborted")
				throw new Error("The suggestion request did not complete.");
			if (
				reply.stopReason !== "stop" ||
				reply.content.some((part) => part.type === "toolCall")
			)
				return false;
			const part = reply.content.findLast(
				(part) => part.type === "text" && part.text.trim(),
			);
			const text =
				part?.type === "text" ? part.text.trim().replace(/\s+/gu, " ") : "";
			if (!text || /\p{Cc}/u.test(text) || !(await present(text))) return false;
			if (!signal.aborted && this.lane === previous) {
				if (previous && current !== previous)
					cleanupSessionResources(previous.id);
				this.lane = {
					...current,
					messages: [...current.messages, prompt, reply],
					seen: view.turns.map(({ key }) => key),
				};
				adopted = true;
			}
			return true;
		} finally {
			if (!adopted) {
				cleanupSessionResources(current.id);
				// An unshown response may have changed the provider-side session.
				if (current === previous && this.lane === previous)
					this.lane = { ...current, id: randomUUID() };
			}
		}
	}

	private async stream(
		model: Model<Api>,
		lane: Lane,
		prompt: Message,
		systemPrompt: string,
		signal: AbortSignal,
	) {
		try {
			return await this.models
				.streamSimple(
					model,
					{
						systemPrompt,
						messages: [...lane.messages, prompt],
					},
					{
						signal,
						maxTokens: Math.min(1024, model.maxTokens || 1024),
						cacheRetention: "short",
						sessionId: lane.id,
						...(lane.model.reasoning === "off"
							? {}
							: { reasoning: lane.model.reasoning }),
					},
				)
				.result();
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof Error && error.name === "AbortError") throw error;
			throw new RequestFailed();
		}
	}
}
