import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type QuestionHandler, Subagent } from "./agent.ts";
import type { AgentType } from "./agent-types.ts";
import { type conversationSnapshot, FROM_CONVERSATION, writeConversation } from "./context.ts";
import { PROGRESS_TOOL } from "./progress.ts";
import { leftoverTargets, listProcesses, processExists, terminate } from "./processes.ts";
import { type AgentRecord, RECORD_TEXT_LIMIT, type RecordState, type Registry, REGISTRY_VERSION, readRegistry, writeRegistry } from "./registry.ts";
import { type PiCommand, RpcChild, STOP_GRACE_MS } from "./rpc.ts";

/** Set in every subagent's environment; pi-subagents stays passive there (no nested agents yet). */
export const CHILD_ENV = "PI_SUBAGENTS_CHILD";

/** At most this many agents are open at once; a closed agent frees its place. */
export const MAX_AGENTS = 8;
/** A finished agent stays open this long for follow-ups unless asked otherwise. */
export const DEFAULT_KEEP_OPEN_MS = 30_000;
export const MAX_KEEP_OPEN_MS = 600_000;
/** A closed agent can still be looked at in /agents for this long, then it is forgotten. */
export const FORGET_CLOSED_MS = 5 * 60_000;
/** After a restart, at most this many agents are resumed at once; the rest wait their turn. */
export const MAX_RESUMING = 3;
/** What a resumed agent is told. */
export const RESUME_MESSAGE =
	"Pi restarted while you were working, so your run was cut off. Continue your task from where you stopped. Re-check anything that was running (commands, tests, servers): those processes were stopped and their results may be missing.";

export interface StartRequest {
	task: string;
	/** Agent type name; "worker" when absent. */
	type?: string;
	/** Short name shown in the UI; derived from the type when absent. */
	name?: string;
	/** `provider/model`; the agent type's or the parent's when absent. */
	model?: string;
	/** How much the agent thinks; the agent type's or the parent's when absent. */
	thinking?: string;
	/** How long it stays open after finishing; DEFAULT_KEEP_OPEN_MS when absent, 0 closes at once. */
	keepOpenMs?: number;
	/** "conversation" starts it with a copy of the main conversation; "fresh" (default) with only the task. */
	context?: "fresh" | "conversation";
}

/** Pi's thinking levels; Pi lowers one a model can't do to the nearest it supports. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface StartContext {
	cwd: string;
	/** The parent's `provider/model` and thinking level, inherited by default. */
	model?: string;
	thinking?: string;
	types: AgentType[];
	/** The main conversation, for agents that start from it. */
	conversation?: () => ReturnType<typeof conversationSnapshot>;
}

export interface ManagerOptions {
	/** Where this session's subagent sessions are kept. */
	sessionDir: () => string;
	askQuestion: QuestionHandler;
	/** Tests: which Pi to run and extra arguments/environment for it. */
	pi?: PiCommand;
	extraArgs?: string[];
	env?: Record<string, string>;
	/** Tests: how long a closed agent is kept (FORGET_CLOSED_MS). */
	forgetClosedAfterMs?: number;
	/** The Pi session the agents belong to; the session folder's name when absent. */
	sessionId?: () => string;
	/** How many agents resume at once after a restart (MAX_RESUMING). */
	maxResuming?: number;
}

/** What `restore` found and did. */
export interface RestoreSummary {
	/** Resumed now, and waiting to resume (over the limit). */
	resumed: string[];
	queued: string[];
	/** Brought back without being prompted (idle, finished or failed). */
	restored: string[];
	/** Processes left over from before the restart that were ended. */
	killed: number;
	/** Another running Pi has this session open and owns its agents: nothing was touched. */
	ownedBy?: number;
}

/** How an agent's Pi is started, so it can be started again on its session after a restart. */
interface Launch {
	cwd: string;
	/** Arguments after `--mode rpc`, without the test-only extras. */
	args: string[];
	keepOpenMs: number;
}

function clip(text: string | undefined): string | undefined {
	return text && text.length > RECORD_TEXT_LIMIT ? text.slice(0, RECORD_TEXT_LIMIT) : text;
}

function recordState(agent: Subagent): RecordState | undefined {
	if (agent.busy) return "running";
	if (agent.state === "failed") return "failed";
	if (agent.state === "idle") return agent.closed ? "finished" : "idle";
	return undefined; // stopped: not kept
}

/** A process command line that is Pi (for telling whether a recorded owner still runs). */
const PI_COMMAND = /(^|[\s/])pi(\s|$)|pi-coding-agent/;

function slug(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "agent";
}

export interface FinishEvent {
	/** Nobody was waiting for it, so nobody has seen the result yet. */
	detached: boolean;
	/** The user stopped it (in the agents view) before it finished. */
	stoppedByUser: boolean;
	/** Its run was interrupted (Ctrl+C in the agents view). */
	interrupted?: boolean;
}

/** All subagents of one Pi session. */
export class AgentManager {
	private readonly options: ManagerOptions;
	private readonly agents = new Map<string, Subagent>();
	private readonly listeners = new Set<() => void>();
	private readonly finishListeners = new Set<(agent: Subagent, event: FinishEvent) => void>();

	constructor(options: ManagerOptions) {
		this.options = options;
	}

	list(): Subagent[] {
		return [...this.agents.values()];
	}

	get(name: string): Subagent | undefined {
		return this.agents.get(name);
	}

	/** A run ended, or the user stopped a running agent. */
	onFinish(listener: (agent: Subagent, event: FinishEvent) => void): () => void {
		this.finishListeners.add(listener);
		return () => this.finishListeners.delete(listener);
	}

	private finished(agent: Subagent, event: FinishEvent): void {
		for (const listener of this.finishListeners) listener(agent, event);
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Starts a subagent on its task. */
	async start(request: StartRequest, context: StartContext): Promise<Subagent> {
		const open = this.list().filter((agent) => !agent.closed);
		if (open.length >= MAX_AGENTS) {
			throw new Error(`There are already ${MAX_AGENTS} open agents. Stop ones you no longer need with agent_stop first.`);
		}
		const typeName = request.type ?? "worker";
		const type = context.types.find((candidate) => candidate.name === typeName);
		if (!type) {
			const known = context.types.map((candidate) => candidate.name).join(", ");
			throw new Error(`Unknown agent type "${typeName}". Available: ${known}.`);
		}

		const name = this.uniqueName(slug(request.name ?? type.name));
		const dir = this.options.sessionDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const sessionFile = join(dir, `${name}.jsonl`);
		writeFileSync(sessionFile, "", { mode: 0o600 });
		const withConversation = request.context === "conversation" && !!context.conversation;
		if (withConversation) writeConversation(sessionFile, context.cwd, context.conversation!());

		const model = request.model ?? type.model ?? context.model;
		if (request.thinking && !(THINKING_LEVELS as readonly string[]).includes(request.thinking)) {
			throw new Error(`Unknown thinking level "${request.thinking}". Use one of: ${THINKING_LEVELS.join(", ")}.`);
		}
		const thinking = request.thinking ?? type.thinking ?? context.thinking;
		const args = ["--session", sessionFile];
		if (model) args.push("--model", model);
		if (thinking) args.push("--thinking", thinking);
		// Agent types that limit tools still get the one for reporting progress.
		if (type.tools) args.push("--tools", [...type.tools, PROGRESS_TOOL].join(","));
		if (type.systemPrompt.trim()) {
			const promptFile = join(dir, `${name}.prompt.md`);
			writeFileSync(promptFile, type.systemPrompt, { mode: 0o600 });
			args.push("--append-system-prompt", promptFile);
		}
		const keepOpenMs = Math.min(MAX_KEEP_OPEN_MS, Math.max(0, request.keepOpenMs ?? DEFAULT_KEEP_OPEN_MS));
		const launch: Launch = { cwd: context.cwd, args, keepOpenMs };
		const child = this.launcher(launch)();
		const agent = new Subagent(
			{ name, type: type.name, task: request.task, model: model ?? "", thinking, sessionFile, withConversation },
			child,
			this.options.askQuestion,
			keepOpenMs,
		);
		this.add(agent, launch);
		child.start();
		this.changed();
		try {
			await agent.start(request.task, withConversation ? FROM_CONVERSATION + request.task : request.task);
		} catch (error) {
			await agent.stop();
			throw error;
		}
		return agent;
	}

	private launcher(launch: Launch): () => RpcChild {
		return () =>
			new RpcChild({
				cwd: launch.cwd,
				args: [...launch.args, ...(this.options.extraArgs ?? [])],
				env: { ...this.options.env, [CHILD_ENV]: "1" },
				pi: this.options.pi,
			});
	}

	private add(agent: Subagent, launch: Launch): void {
		const name = agent.info.name;
		this.launches.set(agent, launch);
		agent.onChange(() => {
			if (agent.closed) this.forgetLater(name, agent);
			this.changed();
		});
		agent.onSettled((detached, interrupted) => {
			if (this.resuming.delete(agent)) this.resumeNext();
			this.finished(agent, { detached, stoppedByUser: false, interrupted });
		});
		this.agents.set(name, agent);
	}

	private readonly launches = new WeakMap<Subagent, Launch>();
	/** Restored agents waiting for their turn to resume, and those resuming now. */
	private readonly resumeQueue: Subagent[] = [];
	private readonly resuming = new Set<Subagent>();
	/** Pi is shutting down: the registry keeps what it had, so agents can resume next time. */
	private suspended = false;
	private lastWritten?: string;

	private sessionId(): string {
		return this.options.sessionId?.() ?? basename(this.options.sessionDir());
	}

	/** This session's agents as the registry stores them. */
	records(): AgentRecord[] {
		const records: AgentRecord[] = [];
		for (const agent of this.agents.values()) {
			const state = recordState(agent);
			const launch = this.launches.get(agent);
			if (!state || !launch) continue;
			const proc = agent.process;
			records.push({
				name: agent.info.name,
				type: agent.info.type,
				task: agent.info.task,
				cwd: launch.cwd,
				sessionFile: agent.info.sessionFile,
				args: launch.args,
				model: agent.info.model,
				thinking: agent.info.thinking,
				keepOpenMs: launch.keepOpenMs,
				withConversation: agent.info.withConversation,
				state,
				midRun: state === "running",
				pid: proc?.pid,
				spawnedAt: proc?.spawnedAt,
				result: clip(agent.result),
				error: clip(agent.error),
				updatedAt: 0,
			});
		}
		return records;
	}

	/** Writes the registry when something it keeps has changed. */
	private persist(): void {
		if (this.suspended) return;
		const agents = this.records();
		// This runs on every streamed token, so compare without the (long) answers: they only
		// change when a run ends, which changes the state too.
		const key = JSON.stringify(agents.map((record) => ({ ...record, result: record.result?.length, error: record.error })));
		if (key === this.lastWritten) return;
		// No registry for sessions that never had agents.
		if (this.lastWritten === undefined && agents.length === 0) return;
		this.lastWritten = key;
		const now = Date.now();
		const registry: Registry = {
			version: REGISTRY_VERSION,
			parentSessionId: this.sessionId(),
			ownerPid: process.pid,
			agents: agents.map((record) => ({ ...record, updatedAt: now })),
		};
		try {
			writeRegistry(this.options.sessionDir(), registry);
		} catch {
			// The agents work without it; they just won't resume after a restart.
			this.lastWritten = undefined;
		}
	}

	/**
	 * Brings back this session's agents from before Pi restarted (see the registry). Leftover
	 * processes of theirs are ended first. Agents that were working start again on their own
	 * session and are told to carry on, at most `maxResuming` at once; the others come back as
	 * they were, without being prompted.
	 */
	async restore(): Promise<RestoreSummary> {
		const summary: RestoreSummary = { resumed: [], queued: [], restored: [], killed: 0 };
		const registry = readRegistry(this.options.sessionDir());
		if (!registry || registry.parentSessionId !== this.sessionId() || registry.agents.length === 0) return summary;
		if (registry.ownerPid !== process.pid && processExists(registry.ownerPid)) {
			const owner = listProcesses().find((proc) => proc.pid === registry.ownerPid);
			if (owner && PI_COMMAND.test(owner.command)) return { ...summary, ownedBy: registry.ownerPid };
		}

		const table = listProcesses();
		const leftovers = registry.agents
			.filter((record) => record.pid !== undefined)
			.map((record) =>
				leftoverTargets(record.pid!, record.spawnedAt ?? 0, (command) => command.includes("--mode rpc") && command.includes(record.sessionFile), table),
			);
		summary.killed = leftovers.reduce((sum, leftover) => sum + leftover.count, 0);
		await Promise.all(leftovers.map((leftover) => terminate(leftover.targets, STOP_GRACE_MS)));

		const toResume: Subagent[] = [];
		for (const record of registry.agents) {
			if (this.agents.has(record.name) || !existsSync(record.sessionFile)) continue;
			// The system prompt file goes with the agent; without it the agent still runs.
			const args = [...record.args];
			const prompt = args.indexOf("--append-system-prompt");
			if (prompt !== -1 && !existsSync(args[prompt + 1] ?? "")) args.splice(prompt, 2);
			const launch: Launch = { cwd: record.cwd, args, keepOpenMs: record.keepOpenMs };
			const agent = new Subagent(
				{
					name: record.name,
					type: record.type,
					task: record.task,
					model: record.model,
					thinking: record.thinking,
					sessionFile: record.sessionFile,
					withConversation: record.withConversation,
				},
				this.launcher(launch),
				this.options.askQuestion,
				record.keepOpenMs,
			);
			this.add(agent, launch);
			const state = record.midRun ? "running" : record.state === "running" ? "idle" : record.state;
			agent.restore(state, record);
			if (state === "running") toResume.push(agent);
			else summary.restored.push(record.name);
		}
		const limit = Math.max(1, this.options.maxResuming ?? MAX_RESUMING);
		toResume.forEach((agent, index) => (index < limit ? summary.resumed : summary.queued).push(agent.info.name));
		this.resumeQueue.push(...toResume);
		this.resumeNext();
		this.changed();
		return summary;
	}

	/** Resumes waiting agents while fewer than the limit are resuming. */
	private resumeNext(): void {
		const limit = Math.max(1, this.options.maxResuming ?? MAX_RESUMING);
		while (this.resuming.size < limit && this.resumeQueue.length > 0) {
			const agent = this.resumeQueue.shift()!;
			if (agent.closed || this.agents.get(agent.info.name) !== agent) continue;
			this.resuming.add(agent);
			agent.resume(RESUME_MESSAGE).catch(() => {
				// Its process failed to start or exited: it is marked failed and settles on its own.
			});
		}
	}

	/** Ends an agent and forgets it. `byUser`: the user stopped it, not the model. */
	async stop(name: string, options: { byUser?: boolean } = {}): Promise<void> {
		const agent = this.agents.get(name);
		if (!agent) return;
		// A user stopping a background agent mid-run is news for the model; a stop it asked for isn't.
		if (options.byUser && agent.busy && !agent.waitedOn) this.finished(agent, { detached: true, stoppedByUser: true });
		this.forget(name);
		this.dequeue(agent);
		await agent.stop();
		this.changed();
	}

	private dequeue(agent: Subagent): void {
		const queued = this.resumeQueue.indexOf(agent);
		if (queued !== -1) this.resumeQueue.splice(queued, 1);
		if (this.resuming.delete(agent)) this.resumeNext();
	}

	private readonly forgetTimers = new Map<Subagent, ReturnType<typeof setTimeout>>();

	/** Closed agents don't pile up during a long run: each is forgotten a while after closing. */
	private forgetLater(name: string, agent: Subagent): void {
		if (this.forgetTimers.has(agent)) return;
		const timer = setTimeout(() => {
			this.forgetTimers.delete(agent);
			if (this.agents.get(name) !== agent) return;
			this.forget(name);
			this.changed();
		}, this.options.forgetClosedAfterMs ?? FORGET_CLOSED_MS);
		timer.unref?.();
		this.forgetTimers.set(agent, timer);
	}

	private forget(name: string): void {
		const agent = this.agents.get(name);
		if (!agent) return;
		const timer = this.forgetTimers.get(agent);
		if (timer) clearTimeout(timer);
		this.forgetTimers.delete(agent);
		this.agents.delete(name);
		rmSync(join(this.options.sessionDir(), `${name}.prompt.md`), { force: true });
	}

	/** Drops closed agents entirely, freeing their transcripts. Called when the user sends a new message. */
	forgetClosed(): void {
		const closed = [...this.agents].filter(([, agent]) => agent.closed).map(([name]) => name);
		for (const name of closed) this.forget(name);
		if (closed.length > 0) this.changed();
	}

	async stopAll(): Promise<void> {
		await Promise.all(this.list().map((agent) => this.stop(agent.info.name)));
	}

	/**
	 * Pi is shutting down (quit, reload, or switching session): ends every agent's processes but
	 * keeps the registry as it was, so the agents that were working resume next time.
	 */
	async shutdown(): Promise<void> {
		this.persist();
		this.suspended = true;
		this.resumeQueue.length = 0;
		this.resuming.clear();
		for (const timer of this.forgetTimers.values()) clearTimeout(timer);
		this.forgetTimers.clear();
		const agents = this.list();
		this.agents.clear();
		await Promise.all(agents.map((agent) => agent.suspend()));
		this.changed();
	}

	/** A name not used by an agent of this session, now or earlier (its transcript is kept). */
	private uniqueName(base: string): string {
		const taken = (name: string) => this.agents.has(name) || existsSync(join(this.options.sessionDir(), `${name}.jsonl`));
		if (!taken(base)) return base;
		let n = 2;
		while (taken(`${base}-${n}`)) n++;
		return `${base}-${n}`;
	}

	private changed(): void {
		this.persist();
		for (const listener of this.listeners) listener();
	}
}
