import type { ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";

export interface SuggestionModel {
	readonly provider: string;
	readonly id: string;
	readonly reasoning: ModelThinkingLevel;
}

export type SuggestionSettings =
	| { readonly enabled: false }
	| {
			readonly enabled: true;
			readonly model: SuggestionModel;
			readonly useChatModelAsFallback?: boolean;
			readonly instructions?: string;
	  };

/** A mount belongs to one interactive editor and one Durable conversation. */
export interface SuggestionEditor {
	/** Opaque revision, valid only while focused, empty, idle and outside a dialog. */
	eligibleRevision(): string | undefined;
	/** Compare and display synchronously. Accepting the preview must only edit the draft. */
	show(revision: string, text: string): boolean;
	/** Removes a preview, never edits text already accepted or typed by the user. */
	clear(): void;
	usage?(event: { provider: string; model: string; usage: Usage }): void;
	fallback?(model: SuggestionModel): void;
}
