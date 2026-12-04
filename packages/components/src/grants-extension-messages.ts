import type { Context } from "@earendil-works/chord/context";
import type { WatchEnd } from "@earendil-works/chord/watch";
import type { ConversationId } from "@earendil-works/pi-durable";
import { defineCapability, isCapabilityObject } from "./capabilities.ts";

export type ExtensionMessage = {
	extension: string;
	id: string;
	message: string;
	blocking: boolean;
	reply?: string;
};

export type ExtensionMessageWatch = {
	readonly value: ExtensionMessage[];
	readonly closed: Promise<WatchEnd>;
	start(
		listener: (value: ExtensionMessage[], context: Context) => Promise<void>,
	): void;
	stop(): Promise<WatchEnd>;
};

/** An in-process exchange for host-authorized supervision, not a transcript or a peer identity service. */
export type ExtensionMessageExchange = {
	list(target: ConversationId, context: Context): Promise<ExtensionMessage[]>;
	watch(
		target: ConversationId,
		context: Context,
	): Promise<ExtensionMessageWatch>;
	/** Use one operation ID on retries; producers must not apply an accepted reply again. */
	reply(
		target: ConversationId,
		input: {
			extension: string;
			id: string;
			message: string;
			operationId: string;
		},
		context: Context,
	): Promise<string>;
};

export const extensionMessagesCapability =
	defineCapability<ExtensionMessageExchange>(
		"howaboua.extension-messages.v1",
		(value): value is ExtensionMessageExchange =>
			isCapabilityObject(value) &&
			typeof value["list"] === "function" &&
			typeof value["watch"] === "function" &&
			typeof value["reply"] === "function",
	);
