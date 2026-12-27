import { PROGRESS_KEY } from "./progress.ts";
import type { RpcChild, RpcRecord, UiRequest } from "./rpc.ts";

export type AgentState = "starting" | "running" | "idle" | "failed" | "stopped";

/** One entry of a subagent's transcript, as the live view shows it. */
export type TranscriptItem =
	| { kind: "prompt"; text: string; via: "task" | "steer" | "follow-up" | "message" }
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; args: Record<string, unknown>; status: "running" | "done" | "error"; output: string; /** The output was longer than what is kept. */ cut?: boolean }
	| { kind: "notice"; text: string; level: "info" | "warning" | "error" }
	/** What the agent said it is working on (its report_progress calls). */
	| { kind: "status"; text: string };

export interface AgentUsage {
	/** Input tokens, including cache reads and writes. */
	input: number;
	output: number;
	cost: number;
}

export interface AgentInfo {
	name: string;
	type: string;
	task: string;
	/** `provider/model` the agent is on right now. */
	model: string;
	thinking?: string;
	sessionFile: string;
	/** It started with a copy of the main conversation instead of a fresh context. */
	withConversation?: boolean;
}

/** Called for questions from extensions inside the subagent; resolve with the user's answer. */
export type QuestionHandler = (agent: Subagent, request: UiRequest) => Promise<{ value?: string; confirmed?: boolean; cancelled?: boolean }>;

const TOOL_OUTPUT_LIMIT = 4_000;
/** A step stays on screen at least this long, so fast tool calls don't flicker. */
export const STEP_HOLD_MS = 1_200;

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text: string } => typeof part?.text === "string" && part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** Pi's usage record as tokens in (including cache reads and writes), tokens out and cost. */
function usageOf(value: unknown): AgentUsage {
	const usage = (value ?? {}) as Record<string, unknown>;
	const number = (field: unknown) => (typeof field === "number" && Number.isFinite(field) ? field : 0);
	return {
		input: number(usage.input) + number(usage.cacheRead) + number(usage.cacheWrite),
		output: number(usage.output),
		cost: number((usage.cost as Record<string, unknown> | undefined)?.total),
	};
}

function shortPath(value: unknown): string {
	return typeof value === "string" ? value.replace(/^.*\/(?=[^/]+\/[^/]+$)/, "") : "";
}

/** "$ npm test", "reading src/auth.ts", "editing src/a.ts": what a tool call is doing, in a few words. */
export function describeToolCall(name: string, args: Record<string, unknown>): string {
	switch (name) {
		case "bash":
			return `$ ${String(args.command ?? "").split("\n")[0]}`;
		case "read":
			return `reading ${shortPath(args.path)}`;
		case "edit":
			return `editing ${shortPath(args.path)}`;
		case "write":
			return `writing ${shortPath(args.path)}`;
		case "grep":
			return `searching for ${String(args.pattern ?? "")}`;
		case "find":
			return `finding ${String(args.pattern ?? "")}`;
		case "ls":
			return `listing ${shortPath(args.path) || "."}`;
		default:
			return name;
	}
}

/**
 * A subagent: one Pi process in RPC mode, plus everything the tools and the UI need to know
 * about it, kept up to date from its event stream.
 */
export class Subagent {
	readonly info: AgentInfo;
	readonly createdAt = Date.now();
	state: AgentState = "starting";
	/**
	 * What it is doing right now, e.g. "$ npm test" or "thinking" (only while the model streams
	 * its reasoning). Empty between steps, while the model works out what to do next. Changes
	 * fast; see `step`.
	 */
	activity = "starting";
	/** What the agent says it is working on, in its own words. */
	status?: string;
	/**
	 * Its process has ended (it finished and its keep-open time ran out, or it was stopped).
	 * The final state, answer and transcript stay readable; it takes no more work.
	 */
	closed = false;
	/** After a failure: the provider's status page, e.g. "status.claude.com: …"; "" when unknown. */
	providerStatus?: string;
	/** How long it stays open after finishing, for follow-ups. */
	readonly keepOpenMs: number;
	private closeTimer?: ReturnType<typeof setTimeout>;
	private shownStep = "starting";
	private shownStepAt = 0;
	/** Usage of finished replies; see `usage` for the live total. */
	private settledUsage: AgentUsage = { input: 0, output: 0, cost: 0 };
	/** Usage of the reply being streamed right now. */
	private streamingUsage: AgentUsage = { input: 0, output: 0, cost: 0 };
	readonly transcript: TranscriptItem[] = [];
	/** Its last answer, once it has finished a run. */
	result?: string;
	error?: string;
	/** Time spent running, excluding time idle. */
	private activeMs = 0;
	private runStartedAt?: number;
	private child?: RpcChild;
	private launch?: () => RpcChild;
	/** Messages sent to a restored agent while it waited to resume. */
	private readonly waitingMessages: string[] = [];
	private readonly askQuestion: QuestionHandler;
	private readonly listeners = new Set<() => void>();
	private readonly settleWaiters = new Set<() => void>();
	private readonly settleListeners = new Set<(detached: boolean, interrupted: boolean) => void>();
	private currentText?: Extract<TranscriptItem, { kind: "text" }>;
	private currentThinking?: Extract<TranscriptItem, { kind: "thinking" }>;
	private lastAssistant?: { stopReason?: string; errorMessage?: string; text: string };

	/**
	 * `child` is the running Pi process, or how to start one: an agent restored after a restart
	 * starts its process only when it gets work (see `resume` and `send`).
	 */
	constructor(info: AgentInfo, child: RpcChild | (() => RpcChild), askQuestion: QuestionHandler, keepOpenMs = 30_000) {
		this.info = info;
		this.keepOpenMs = keepOpenMs;
		this.askQuestion = askQuestion;
		if (typeof child === "function") this.launch = child;
		else this.attach(child);
	}

	private attach(child: RpcChild): void {
		this.child = child;
		child.onEvent((record) => this.handleEvent(record));
		child.onUiRequest((request) => this.handleUiRequest(request, this.askQuestion));
		void child.exited.then(() => {
			if (this.child !== child || this.suspended || this.state === "stopped" || this.closed) return;
			this.finishRun();
			this.state = "failed";
			this.error ??= child.errorOutput.split("\n").slice(-3).join("\n") || "The subagent's Pi process exited.";
			this.activity = "exited";
			const detached = !this.waitedOn;
			this.closed = true;
			this.changed();
			this.wakeWaiters();
			this.reportSettled(detached);
		});
	}

	/** Starts its Pi process when it has none yet (a restored agent). */
	private ensureChild(): RpcChild {
		if (this.child) return this.child;
		if (!this.launch) throw new Error(`${this.info.name} has no Pi process.`);
		const child = this.launch();
		this.attach(child);
		child.start();
		return child;
	}

	/** Its Pi process id (also its process group) and when that started, while it has one. */
	get process(): { pid: number; spawnedAt: number } | undefined {
		const pid = this.child?.pid;
		return pid !== undefined && this.child?.running ? { pid, spawnedAt: this.child.spawnedAt ?? Date.now() } : undefined;
	}

	/**
	 * Restores what a record says about an agent from before a restart, without a process:
	 * `running` ones wait to be resumed, idle ones stay open for more work for their keep-open
	 * time, finished and failed ones are closed.
	 */
	restore(state: "running" | "idle" | "finished" | "failed", saved: { result?: string; error?: string }): void {
		this.result = saved.result;
		this.error = saved.error;
		this.transcript.push({ kind: "notice", text: `Restored after Pi restarted. Earlier work is in ${this.info.sessionFile}`, level: "info" });
		if (state === "running") {
			this.state = "starting";
			this.activity = "";
			this.status = "Waiting to resume";
		} else if (state === "idle") {
			this.state = "idle";
			this.activity = "done";
			this.scheduleClose();
		} else {
			this.state = state === "failed" ? "failed" : "idle";
			this.activity = state === "failed" ? "failed" : "done";
			this.closed = true;
		}
		this.changed();
	}

	/** Starts a restored agent's Pi on its own session again and tells it to carry on. */
	async resume(message: string): Promise<void> {
		this.status = undefined;
		this.transcript.push({ kind: "prompt", text: message, via: "message" });
		const prompt = [message, ...this.waitingMessages.splice(0)].join("\n\n");
		this.beginRun();
		await this.ensureChild().send({ type: "prompt", message: prompt });
		void this.readState();
	}

	/** Tokens and cost so far, including the reply being written right now. */
	get usage(): AgentUsage {
		return {
			input: this.settledUsage.input + this.streamingUsage.input,
			output: this.settledUsage.output + this.streamingUsage.output,
			cost: this.settledUsage.cost + this.streamingUsage.cost,
		};
	}

	/** Time spent running so far. */
	get elapsedMs(): number {
		return this.activeMs + (this.runStartedAt ? Date.now() - this.runStartedAt : 0);
	}

	/**
	 * `activity` for display: a new step replaces the shown one only after that has been on
	 * screen for STEP_HOLD_MS, so a burst of quick tool calls reads as steps instead of flicker.
	 */
	step(now = Date.now()): string {
		if (this.activity !== this.shownStep && now - this.shownStepAt >= STEP_HOLD_MS) {
			this.shownStep = this.activity;
			this.shownStepAt = now;
		}
		return this.shownStep;
	}

	get busy(): boolean {
		return this.state === "starting" || this.state === "running";
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Starts the first task. */
	/** `prompt` is what the model gets when it differs from the task shown to the user. */
	async start(task: string, prompt = task): Promise<void> {
		this.transcript.push({ kind: "prompt", text: task, via: "task" });
		this.beginRun();
		await this.ensureChild().send({ type: "prompt", message: prompt });
		void this.readState(); // informational; starting doesn't wait for it
	}

	/** The model and thinking level Pi actually uses (it clamps the level to what the model supports). */
	private async readState(): Promise<void> {
		try {
			const state = (await this.child!.send({ type: "get_state" })) as { model?: { provider?: string; id?: string }; thinkingLevel?: string };
			if (state.model?.provider && state.model.id) this.info.model = `${state.model.provider}/${state.model.id}`;
			if (state.thinkingLevel) this.info.thinking = state.thinkingLevel;
			this.changed();
		} catch {
			// Only informational.
		}
	}

	/** Sends more input: steers a running agent, or starts a new run on an idle one. */
	async send(message: string, followUp = false): Promise<void> {
		if (this.closed) throw new Error(`${this.info.name} has finished and closed. Start a new agent for more work.`);
		if (this.state === "stopped" || (this.child && !this.child.running)) throw new Error(`${this.info.name} is no longer running.`);
		this.cancelClose();
		if (!this.child && this.busy) {
			// Restored and waiting for its turn to resume: the message goes with the resume.
			this.transcript.push({ kind: "prompt", text: message, via: "message" });
			this.waitingMessages.push(message);
			this.changed();
			return;
		}
		const child = this.ensureChild();
		const via = !this.busy ? "message" : followUp ? "follow-up" : "steer";
		this.transcript.push({ kind: "prompt", text: message, via });
		this.changed();
		if (this.busy) {
			await child.send({ type: followUp ? "follow_up" : "steer", message });
		} else {
			this.beginRun();
			await child.send({ type: "prompt", message });
		}
	}

	/** Stops the current run but keeps the agent, so it can be given more work. */
	async abort(): Promise<void> {
		if (this.busy && this.child?.running) await this.child.send({ type: "abort" });
	}

	/** Ends the agent and its process. */
	async stop(): Promise<void> {
		this.cancelClose();
		this.closed = true;
		this.finishRun();
		this.state = "stopped";
		this.activity = "stopped";
		this.changed();
		this.wakeWaiters();
		await this.child?.stop();
	}

	/**
	 * Ends its process because Pi itself is shutting down: unlike `stop`, the agent keeps its
	 * state (and nobody is told it finished), so the registry can resume it next time.
	 */
	async suspend(): Promise<void> {
		this.cancelClose();
		this.suspended = true;
		await this.child?.stop();
		// A wait in the session being closed ends; the agent itself resumes next time.
		this.wakeWaiters();
	}

	/** Pi is shutting down; its process is being (or has been) ended on purpose. */
	private suspended = false;

	/** Resolves when the current run has finished (or right away when it is not running). */
	whenSettled(signal?: AbortSignal): Promise<void> {
		if (!this.busy || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				this.settleWaiters.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			this.settleWaiters.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	/** Whether a tool is waiting for this agent right now (and will report its answer). */
	get waitedOn(): boolean {
		return this.settleWaiters.size > 0;
	}

	/** Called whenever a run ends; `detached` when nobody was waiting for it, `interrupted` when aborted. */
	onSettled(listener: (detached: boolean, interrupted: boolean) => void): () => void {
		this.settleListeners.add(listener);
		return () => this.settleListeners.delete(listener);
	}

	private reportSettled(detached: boolean, interrupted = false): void {
		for (const listener of this.settleListeners) listener(detached, interrupted);
	}

	private beginRun(): void {
		this.state = "running";
		this.activity = "starting";
		this.result = undefined;
		this.error = undefined;
		this.runStartedAt ??= Date.now();
		this.changed();
	}

	private finishRun(): void {
		if (this.runStartedAt) this.activeMs += Date.now() - this.runStartedAt;
		this.runStartedAt = undefined;
	}

	private wakeWaiters(): void {
		for (const wake of [...this.settleWaiters]) wake();
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}

	private handleEvent(record: RpcRecord): void {
		switch (record.type) {
			case "agent_start":
				if (this.state !== "stopped") this.state = "running";
				break;
			case "message_update":
				this.streamingUsage = usageOf(record.usage);
				this.handleStreamEvent(record.assistantMessageEvent as RpcRecord | undefined);
				break;
			case "message_end":
				this.handleMessageEnd(record.message as Record<string, unknown> | undefined);
				break;
			case "tool_execution_start": {
				const args = (record.args ?? {}) as Record<string, unknown>;
				const name = String(record.toolName ?? "tool");
				this.transcript.push({ kind: "tool", id: String(record.toolCallId ?? ""), name, args, status: "running", output: "" });
				this.activity = describeToolCall(name, args);
				break;
			}
			case "tool_execution_end": {
				const item = this.transcript.findLast(
					(entry): entry is Extract<TranscriptItem, { kind: "tool" }> => entry.kind === "tool" && entry.id === record.toolCallId,
				);
				if (item) {
					item.status = record.isError ? "error" : "done";
					const output = contentText((record.result as { content?: unknown } | undefined)?.content);
					item.output = output.slice(0, TOOL_OUTPUT_LIMIT);
					if (output.length > TOOL_OUTPUT_LIMIT) item.cut = true;
				}
				// No step until the model does something; the row shows the agent's status alone.
				this.activity = "";
				break;
			}
			case "auto_retry_start":
				this.activity = "retrying";
				break;
			case "compaction_start":
				this.activity = "compacting";
				break;
			case "thinking_level_changed":
				if (typeof record.level === "string") this.info.thinking = record.level;
				break;
			case "agent_settled":
				this.handleSettled(record.aborted === true);
				break;
			default:
				return;
		}
		this.changed();
	}

	private handleStreamEvent(event: RpcRecord | undefined): void {
		switch (event?.type) {
			case "text_start":
				this.currentText = { kind: "text", text: "" };
				this.transcript.push(this.currentText);
				this.activity = "writing";
				break;
			case "text_delta":
				if (this.currentText) this.currentText.text += String(event.delta ?? "");
				break;
			case "text_end":
				if (this.currentText && typeof event.content === "string") this.currentText.text = event.content;
				this.currentText = undefined;
				break;
			case "thinking_start":
				this.currentThinking = { kind: "thinking", text: "" };
				this.transcript.push(this.currentThinking);
				this.activity = "thinking";
				break;
			case "thinking_delta":
				if (this.currentThinking) this.currentThinking.text += String(event.delta ?? "");
				break;
			case "thinking_end":
				if (this.currentThinking && typeof event.content === "string") this.currentThinking.text = event.content;
				this.currentThinking = undefined;
				break;
		}
	}

	private handleMessageEnd(message: Record<string, unknown> | undefined): void {
		if (message?.role !== "assistant") return;
		const usage = usageOf(message.usage);
		this.settledUsage = {
			input: this.settledUsage.input + usage.input,
			output: this.settledUsage.output + usage.output,
			cost: this.settledUsage.cost + usage.cost,
		};
		this.streamingUsage = { input: 0, output: 0, cost: 0 };
		// The account can change mid-task (pi-multi-account switching), so follow every reply.
		if (typeof message.provider === "string" && typeof message.model === "string") {
			this.info.model = `${message.provider}/${message.model}`;
		}
		this.lastAssistant = {
			stopReason: typeof message.stopReason === "string" ? message.stopReason : undefined,
			errorMessage: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
			text: contentText(message.content),
		};
	}

	private handleSettled(aborted: boolean): void {
		if (this.state === "stopped") return;
		this.finishRun();
		const last = this.lastAssistant;
		if (aborted) {
			this.state = "idle";
			this.activity = "interrupted";
			this.result = last?.text || undefined;
		} else if (last?.stopReason === "error") {
			this.state = "failed";
			this.error = last.errorMessage ?? "The model returned an error.";
			this.activity = "failed";
		} else {
			this.state = "idle";
			this.activity = "done";
			this.result = last?.text ?? "";
		}
		const detached = !this.waitedOn;
		this.wakeWaiters();
		this.scheduleClose();
		this.reportSettled(detached, aborted);
	}

	/** One-off by default: a finished agent closes after its keep-open time unless given more work. */
	private scheduleClose(): void {
		this.cancelClose();
		if (this.keepOpenMs <= 0) {
			void this.close();
			return;
		}
		this.closeTimer = setTimeout(() => void this.close(), this.keepOpenMs);
		this.closeTimer.unref?.();
	}

	private cancelClose(): void {
		if (this.closeTimer) clearTimeout(this.closeTimer);
		this.closeTimer = undefined;
	}

	/** Ends the process but keeps the final state, answer and transcript. */
	private async close(): Promise<void> {
		if (this.closed || this.busy) return;
		this.cancelClose();
		this.closed = true;
		this.changed();
		await this.child?.stop();
	}

	private handleUiRequest(request: UiRequest, askQuestion: QuestionHandler): void {
		if (request.method === "setStatus" && request.statusKey === PROGRESS_KEY) {
			const status = typeof request.statusText === "string" ? request.statusText.trim() : "";
			this.status = status || undefined;
			if (status) this.transcript.push({ kind: "status", text: status });
			this.changed();
			return;
		}
		if (request.method === "notify") {
			const level = request.notifyType === "error" || request.notifyType === "warning" ? request.notifyType : "info";
			this.transcript.push({ kind: "notice", text: String(request.message ?? ""), level });
			this.changed();
			return;
		}
		if (!["select", "confirm", "input", "editor"].includes(request.method)) return; // status, widgets, titles: not shown
		void askQuestion(this, request)
			.catch(() => ({ cancelled: true }))
			.then((answer) => this.child?.respond(request.id, answer));
	}
}
