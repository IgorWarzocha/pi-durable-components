import type { ConversationId } from "@earendil-works/pi-durable";
import {
	normalizePipeOutput,
	truncateOutput,
	truncateToTail,
} from "./output.ts";
import type { ProcessExecSession } from "./process-session.ts";
import {
	makeExecResult,
	makeSnapshotResult,
	snapshotSession,
} from "./results.ts";
export type UnifiedExecResult = {
	chunk_id: string;
	wall_time_seconds: number;
	output: string;
	exit_code?: number;
	session_id?: number;
	original_token_count?: number;
	truncated?: true;
};

export interface ExecSessionSnapshot {
	id: number;
	command: string;
	running: boolean;
	exitCode?: number | undefined;
	startedAt: number;
	updatedAt: number;
	outputTail: string;
	terminating: boolean;
}

type ExecSession = ProcessExecSession;
type CountListener = (
	conversationId: ConversationId,
	runningCount: number,
) => void;
const MAX_COMPLETED_SESSION_HISTORY = 32;
const MAX_COMPLETED_SESSION_OUTPUT_CHARS = 64 * 1024;
const MAX_COMPLETED_SESSION_OUTPUT_TOKENS =
	MAX_COMPLETED_SESSION_OUTPUT_CHARS / 4;
const DEFAULT_MAX_TTY_SESSION_BUFFER_CHARS = 1024 * 1024;
const DEFAULT_MAX_PIPE_SESSION_BUFFER_CHARS = 256 * 1024 * 1024;

/** Own live visibility, bounded output, termination visibility and process-local completed history. */
export class ExecSessionStore {
	private readonly sessions = new Map<number, ExecSession>();
	private readonly completedResults = new Map<
		number,
		{ owner: ConversationId | undefined; result: UnifiedExecResult }
	>();
	private readonly counts = new Map<ConversationId, number>();
	private listeners: Set<CountListener> | undefined = new Set();
	private readonly configuredMaxSessionBufferChars: number | undefined;

	constructor(configuredMaxSessionBufferChars?: number) {
		this.configuredMaxSessionBufferChars = configuredMaxSessionBufferChars;
	}

	/** Only exposed, still-running shell sessions count. Subscribe to changes, including zero on close. */
	readonly backgroundShells = Object.freeze({
		count: (id: ConversationId) => this.counts.get(id) ?? 0,
		subscribe: (listener: CountListener) => {
			this.listeners?.add(listener);
			return () => {
				this.listeners?.delete(listener);
			};
		},
	});

	private publishCount(owner: ConversationId, count: number): void {
		if (this.backgroundShells.count(owner) === count) return;
		if (count) this.counts.set(owner, count);
		else this.counts.delete(owner);
		for (const listener of [...(this.listeners ?? [])]) {
			try {
				listener(owner, count);
			} catch (error) {
				console.warn("Could not notify a background shell observer", error);
			}
		}
	}

	add(session: ExecSession): void {
		this.sessions.set(session.id, session);
	}
	get(id: number): ExecSession | undefined {
		return this.sessions.get(id);
	}
	remove(id: number): void {
		this.sessions.delete(id);
	}
	removeOwner(owner: ConversationId): void {
		for (const entries of [this.sessions, this.completedResults])
			for (const [id, entry] of entries)
				if (entry.owner === owner) entries.delete(id);
		this.publishCount(owner, 0);
	}
	clear(): void {
		this.sessions.clear();
		this.completedResults.clear();
		for (const owner of this.counts.keys()) this.publishCount(owner, 0);
		this.listeners = undefined;
	}
	hasCompleted(id: number, owner: ConversationId): boolean {
		return this.completedResults.get(id)?.owner === owner;
	}
	completedPoll(
		sessionId: number,
		chars: string,
		maxOutputTokens?: number,
		owner?: ConversationId,
	): UnifiedExecResult | undefined {
		const completed = this.completedResults.get(sessionId);
		if (!completed || completed.owner !== owner) return undefined;
		if (chars.length > 0)
			throw new Error(
				`Process id ${sessionId} already exited with code ${completed.result.exit_code}; cannot write stdin`,
			);
		return this.replayCompletedResult(completed.result, maxOutputTokens);
	}

	private rememberCompletedResult(
		session: ExecSession,
		result: UnifiedExecResult,
	): void {
		const bounded = truncateToTail(
			result.output,
			MAX_COMPLETED_SESSION_OUTPUT_CHARS,
		);
		this.completedResults.set(session.id, {
			owner: session.owner,
			result: {
				...result,
				output:
					bounded.removed > 0
						? `[Earlier completed output omitted]\n${bounded.output}`
						: bounded.output,
				...(bounded.removed > 0 ? { truncated: true } : {}),
			},
		});
		if (this.completedResults.size <= MAX_COMPLETED_SESSION_HISTORY) return;
		const oldest = this.completedResults.keys().next().value;
		if (oldest !== undefined) this.completedResults.delete(oldest);
	}

	private replayCompletedResult(
		result: UnifiedExecResult,
		maxOutputTokens?: number,
	): UnifiedExecResult {
		const originalCharCount =
			!result.truncated || result.original_token_count === undefined
				? result.output.length
				: result.original_token_count * 4;
		return {
			...result,
			...truncateOutput(result.output, maxOutputTokens, originalCharCount),
		};
	}

	finishResult(
		session: ExecSession,
		waitMs: number,
		maxOutputTokens?: number,
	): UnifiedExecResult {
		const completed =
			session.exitCode !== undefined && this.sessions.has(session.id);
		const replaySnapshot = completed
			? makeSnapshotResult(
					session,
					waitMs,
					MAX_COMPLETED_SESSION_OUTPUT_TOKENS,
					true,
				)
			: undefined;
		const result = makeExecResult(
			session,
			waitMs,
			maxOutputTokens,
			(session) => this.exposeSession(session),
			(sessionId) => this.sessions.delete(sessionId),
		);
		if (!replaySnapshot || this.sessions.has(session.id)) return result;
		this.rememberCompletedResult(session, {
			...replaySnapshot,
			chunk_id: result.chunk_id,
			wall_time_seconds: result.wall_time_seconds,
		});
		return result;
	}

	private notify(session: ExecSession): void {
		session.updatedAt = Date.now();
		for (const listener of session.listeners) {
			listener();
		}
	}

	finalizeSession(session: ExecSession): void {
		if (session.finalized) return;
		session.finalized = true;
		this.notify(session);
		if (!session.exposed || !this.sessions.has(session.id)) return;
		if (session.owner !== undefined) {
			this.publishCount(
				session.owner,
				this.backgroundShells.count(session.owner) - 1,
			);
		}
		// Keep recent unread exits at full resolution. Older tails share the bounded replay cache.
		let oldest: ExecSession | undefined;
		let retained = 0;
		for (const entry of this.sessions.values()) {
			if (!entry.exposed || !entry.finalized) continue;
			oldest ??= entry;
			if (++retained <= MAX_COMPLETED_SESSION_HISTORY) continue;
			this.sessions.delete(oldest.id);
			this.rememberCompletedResult(
				oldest,
				makeSnapshotResult(
					oldest,
					0,
					MAX_COMPLETED_SESSION_OUTPUT_TOKENS,
					true,
				),
			);
			break;
		}
	}

	private exposeSession(session: ExecSession): void {
		if (
			!this.sessions.has(session.id) ||
			session.exposed ||
			(session.exitCode !== undefined && session.exitCode !== null)
		)
			return;
		session.exposed = true;
		if (session.owner !== undefined)
			this.publishCount(
				session.owner,
				this.backgroundShells.count(session.owner) + 1,
			);
	}

	appendOutput(session: ExecSession, text: string): void {
		if (text.length === 0) return;
		const output = session.tty ? text : normalizePipeOutput(text);
		session.buffer += output;
		session.outputVersion += 1;
		const maxSessionBufferChars =
			this.configuredMaxSessionBufferChars ??
			(session.tty
				? DEFAULT_MAX_TTY_SESSION_BUFFER_CHARS
				: DEFAULT_MAX_PIPE_SESSION_BUFFER_CHARS);
		if (session.buffer.length > maxSessionBufferChars) {
			const bounded = truncateToTail(session.buffer, maxSessionBufferChars);
			session.buffer = bounded.output;
			session.bufferStartOffset += bounded.removed;
		}
		this.notify(session);
	}

	listSessions(maxOutputChars?: number): ExecSessionSnapshot[] {
		const snapshotsById = new Map<number, ExecSessionSnapshot>();
		for (const session of this.sessions.values()) {
			if (!session.exposed) continue;
			if (session.exitCode !== undefined && session.exitCode !== null) continue;
			snapshotsById.set(session.id, snapshotSession(session, maxOutputChars));
		}
		return Array.from(snapshotsById.values()).sort((a, b) => a.id - b.id);
	}
}
