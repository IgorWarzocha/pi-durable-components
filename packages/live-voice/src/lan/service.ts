import type { Context } from "@earendil-works/chord/context";
import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	withAbortSignal,
} from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineExtension,
	defineTask,
	type Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import { deferred } from "../../../../internal/voice/deferred.ts";
import type { VoiceHandoffChannel } from "../../../../internal/voice/handoff-contract.ts";
import { createCallSelection } from "./calls.ts";
import type {
	VoiceLanIdentity,
	VoiceLanOptions,
	VoiceLanProof,
} from "./contract.ts";
import { startVoiceLanServer } from "./server.ts";
import { providerSettings } from "./settings.ts";

type Server = Awaited<ReturnType<typeof startVoiceLanServer>>;
interface Listener {
	harness: Harness;
	key: string;
	id: ReturnType<typeof deferred<TaskId<null>>>;
	prepared: ReturnType<
		typeof deferred<{
			identity: VoiceLanIdentity;
			verify(
				proof: VoiceLanProof,
				signal: AbortSignal,
				browser: boolean,
			): Promise<void>;
			offer(arrival: object): { path: string; claim: string };
		}>
	>;
	activate: ReturnType<typeof deferred<void>>;
	ready: ReturnType<typeof deferred<Server>>;
	server?: Server;
	cleanupError?: unknown;
}

/** Hosts must register the returned extension with the approved provider extensions. */
export function createVoiceLan(options: VoiceLanOptions) {
	if (
		options.instanceName !== undefined &&
		!/^[a-zA-Z0-9._-]{1,64}$/.test(options.instanceName)
	)
		throw new Error("Invalid Live Voice LAN instance name");
	const name = `howaboua.live-voice.lan${options.instanceName ? "." + options.instanceName : ""}`;
	const providers = { ...options.providers };
	let current: Listener | undefined;
	let closed = false;
	const task = defineTask<
		{ key: string },
		{ phase: "listen" },
		null,
		Record<string, never>
	>({
		name: `${name}.listener`,
		version: 1,
		initial: () => ({ phase: "listen" }),
		phases: {
			async listen(snapshot, runtime, context) {
				const run = current;
				if (!run || run.key !== snapshot.input.key)
					throw new Error(
						"Interrupted Live Voice LAN listener was not reopened",
					);
				try {
					const environment = await runtime.env(context);
					if (!environment)
						throw new Error("Voice LAN requires an execution environment");
					const grant = await options.authorize(
						{
							conversationId: runtime.conversationId,
							environmentId: environment.id,
						},
						runtime.signal,
					);
					if (!grant || grant.environmentId !== environment.id)
						throw new Error(
							"LAN listener was not granted in this execution namespace",
						);
					const report = (error: unknown) => runtime.report(error);
					const conversation = await run.harness.conversation(
						runtime.conversationId,
						context,
					);
					if (!conversation)
						throw new Error("Voice conversation no longer exists");
					const calls = createCallSelection({
						harness: run.harness,
						conversationId: runtime.conversationId,
						environmentId: environment.id,
						context,
						signal: runtime.signal,
						providers,
						report,
						...(grant.handoff ? { handoff: grant.handoff.bind(grant) } : {}),
						...(options.defaultProvider
							? { defaultProvider: options.defaultProvider }
							: {}),
					});
					run.server = await startVoiceLanServer({
						grant,
						conversation,
						context,
						calls,
						beforeListen(identity, verify, offer) {
							run.prepared.resolve({ identity, verify, offer });
							return awaitWithContext(
								run.activate.promise,
								withAbortSignal(runtime.signal, context),
							);
						},
						settingsProviders: grant.allowProviderSettings
							? calls.state().choices.filter((id) => providers[id]?.settings)
							: [],
						...(grant.allowProviderSettings
							? {
									settings: providerSettings(providers, {
										models: runtime.models,
										environment,
										signal: runtime.signal,
									}),
								}
							: {}),
						signal: runtime.signal,
						report,
					});
					run.ready.resolve(run.server);
					const untilAbort = deferred<never>();
					await awaitWithContext(
						untilAbort.promise,
						withAbortSignal(runtime.signal, context),
					);
				} catch (error) {
					run.prepared.reject(error);
					run.ready.reject(error);
					throw error;
				} finally {
					try {
						await run.server?.close();
					} catch (error) {
						run.cleanupError = error;
						runtime.report(error);
					} finally {
						delete run.server;
					}
				}
			},
		},
		async abort(snapshot, runtime, context) {
			const failure =
				current?.key === snapshot.input.key ? current.cleanupError : undefined;
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: {
						status: "aborted",
						reason: failure ? String(failure) : "Voice LAN stopped",
					},
				}),
				context,
			);
		},
	});
	async function stop(run = current) {
		if (!run) return;
		const id = await run.id.promise;
		await run.harness.abortTask(id, BACKGROUND_CONTEXT);
		await run.harness.waitForTask(id, BACKGROUND_CONTEXT);
		if (current === run) current = undefined;
		if (run.cleanupError) throw run.cleanupError;
	}
	async function prepare(
		harness: Harness,
		conversationId: ConversationId,
		context: Context,
	) {
		if (closed || current)
			throw new Error("Voice LAN is closed or already running");
		const run: Listener = {
			harness,
			key: crypto.randomUUID(),
			id: deferred(),
			prepared: deferred(),
			activate: deferred(),
			ready: deferred(),
		};
		void run.id.promise.catch(() => {});
		void run.prepared.promise.catch(() => {});
		void run.ready.promise.catch(() => {});
		current = run;
		try {
			const id = await harness.commit(
				(tx) =>
					tx.createTask(
						task,
						{ key: run.key },
						{
							conversationId,
							ownership: { kind: "conversation" },
							background: true,
							abandonOnRestart: true,
						},
					),
				context,
			);
			run.id.resolve(id);
			harness.resume();
			void harness
				.waitForTask(id, BACKGROUND_CONTEXT)
				.then(({ state }) => {
					throw new Error(
						state.outcome.status === "failed"
							? state.outcome.error.message
							: "Voice LAN stopped",
					);
				})
				.catch((error) => {
					run.prepared.reject(error);
					run.ready.reject(error);
				})
				.finally(() => {
					if (current === run) current = undefined;
				});
			const { identity, verify, offer } = await awaitWithContext(
				run.prepared.promise,
				context,
			);
			let settled = false;
			async function verifySource(
				proof: VoiceLanProof,
				proofContext: Context,
				mode: "listener" | "browser" = "listener",
			) {
				if (settled || current !== run || closed)
					throw new Error("Voice LAN reservation is no longer available");
				await verify(
					proof,
					proofContext.abortSignal ?? AbortSignal.timeout(5000),
					mode === "browser",
				);
				if (settled || current !== run || closed)
					throw new Error("Voice LAN reservation changed during proof");
			}
			return {
				identity,
				ownsBrowserProvider(
					owner: Harness,
					id: ConversationId,
					adapter: NonNullable<VoiceLanOptions["providers"]["openai"]>,
				) {
					return (
						current === run &&
						!settled &&
						owner === harness &&
						id === conversationId &&
						providers.openai === adapter
					);
				},
				verifySource,
				/** Call only from the destination's authorized OpenAI handoff channel. */
				async offerBrowserArrival(
					proof: VoiceLanProof,
					prepared: object,
					proofContext: Context,
				) {
					await verifySource(proof, proofContext, "browser");
					if (settled || current !== run || closed)
						throw new Error("Voice LAN reservation changed during proof");
					return offer(prepared);
				},
				cancel: () => {
					settled = true;
					return stop(run);
				},
				async activate(activationContext: Context) {
					if (settled || current !== run || closed)
						throw new Error("Voice LAN reservation is no longer available");
					settled = true;
					try {
						activationContext.abortSignal?.throwIfAborted();
						run.activate.resolve();
						return [
							...(await awaitWithContext(run.ready.promise, activationContext))
								.pairingUrls,
						];
					} catch (error) {
						await stop(run);
						throw error;
					}
				},
			};
		} catch (error) {
			run.id.reject(error);
			try {
				await stop(run);
			} catch (failure) {
				if (failure !== error)
					throw new AggregateError(
						[error, failure],
						"Voice LAN startup and cleanup failed",
					);
			} finally {
				if (current === run) current = undefined;
			}
			throw error;
		}
	}
	return {
		extension: defineExtension({ name, tasks: [task] }),
		prepare,
		departOpenAI(channel: VoiceHandoffChannel, context: Context) {
			const run = current;
			if (!run?.server || closed) throw new Error("Voice LAN is not running");
			return run.server.departBrowser(channel, context, () => stop(run));
		},
		proveSource(
			verify: (proof: VoiceLanProof) => Promise<void>,
			context: Context,
			destination?: VoiceLanIdentity,
		) {
			const server = current?.server;
			if (!server || closed)
				throw new Error("Voice LAN listener is not running");
			return server.prove(
				(proof) =>
					awaitWithContext(
						verify(proof),
						withAbortSignal(AbortSignal.timeout(5000), context),
					),
				destination,
			);
		},
		async start(
			harness: Harness,
			conversationId: ConversationId,
			context: Context,
		) {
			return (await prepare(harness, conversationId, context)).activate(
				context,
			);
		},
		status() {
			const server = current?.server;
			return {
				running: Boolean(server),
				pairingUrls: [...(server?.pairingUrls ?? [])],
				browserAttached: server?.browserAttached() ?? false,
			};
		},
		stop: () => stop(),
		async close() {
			closed = true;
			await stop();
		},
	};
}
