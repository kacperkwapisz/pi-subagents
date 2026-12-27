import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { Subagent } from "./agent.ts";
import { AgentManager, CHILD_ENV, type ManagerOptions, type RestoreSummary } from "./manager.ts";
import type { UiRequest } from "./rpc.ts";
import { terminateDescendants } from "./processes.ts";
import { registerProgressTool } from "./progress.ts";
import { Questions } from "./questions.ts";
import { annotateFailures } from "./status.ts";
import { answerOf, registerTools } from "./tools.ts";
import { safely } from "./ui/safe.ts";
import { type AgentSnapshot, renderAgentsResult, snapshot } from "./ui/tool-render.ts";
import { AgentsBrowser } from "./ui/browser.ts";
import type { ViewLook } from "./ui/transcript.ts";
import { AgentsWidget } from "./ui/widget.ts";

/** Asks the user a question that an extension inside a subagent asked. */
async function askInParent(
	ctx: ExtensionContext | undefined,
	agent: Subagent,
	request: UiRequest,
): Promise<{ value?: string; confirmed?: boolean; cancelled?: boolean }> {
	if (!ctx?.hasUI) return { cancelled: true };
	const title = `${agent.info.name}: ${String(request.title ?? "")}`;
	switch (request.method) {
		case "select": {
			const value = await ctx.ui.select(title, (request.options as string[] | undefined) ?? []);
			return value === undefined ? { cancelled: true } : { value };
		}
		case "confirm":
			return { confirmed: await ctx.ui.confirm(title, String(request.message ?? "")) };
		case "input": {
			const value = await ctx.ui.input(title, request.placeholder as string | undefined);
			return value === undefined ? { cancelled: true } : { value };
		}
		case "editor": {
			const value = await ctx.ui.editor(title, request.prefill as string | undefined);
			return value === undefined ? { cancelled: true } : { value };
		}
		default:
			return { cancelled: true };
	}
}

/**
 * Builds the extension. Tests pass which Pi to run for subagents and where to keep them, and
 * receive the manager to stop agents when done.
 */
export function createPiSubagents(overrides: Partial<ManagerOptions> = {}, onManager?: (manager: AgentManager) => void) {
	return function piSubagents(pi: ExtensionAPI) {
		// Inside a subagent: only the tool for reporting progress (no nested agents yet).
		if (process.env[CHILD_ENV]) {
			registerProgressTool(pi);
			// Whatever this agent started ends with it, however it was stopped.
			pi.on("session_shutdown", () => terminateDescendants(1_000));
			return;
		}

		let current: ExtensionContext | undefined;
		const questions = new Questions((agent, request) => askInParent(current, agent, request));
		const manager = new AgentManager({
			sessionDir: () => join(getAgentDir(), "subagents", current?.sessionManager.getSessionId() ?? "session"),
			sessionId: () => current?.sessionManager.getSessionId() ?? "session",
			askQuestion: (agent, request) => questions.ask(agent, request),
			...overrides,
		});
		onManager?.(manager);
		const widget = new AgentsWidget(
			manager,
			() => current,
			(name) => {
				if (current) void openBrowser(current, name);
			},
		);

		pi.events.on(QUERY_EVENT, (data) => {
			const reply = (data as { reply?: unknown } | undefined)?.reply;
			if (typeof reply !== "function") return;
			const busy = manager.list().filter((agent) => agent.busy);
			reply(busy.map((agent) => agent.info.name), busy.map(snapshot));
		});

		// A background agent (started without waiting) finished: tell the user and the main agent,
		// which starts its next turn with the result. A wait in progress reports the result itself.
		manager.onFinish((agent, { detached, stoppedByUser, interrupted }) => {
			if (!detached) return;
			const name = agent.info.name;
			// The user interrupted it (or the wait for it): they are in control, so no new turn
			// and nothing in the chat; other extensions still hear that it stopped working.
			if (interrupted) {
				pi.events.emit(FINISHED_EVENT, { name, status: "interrupted", triggersTurn: false });
				return;
			}
			const ok = agent.state === "idle";
			if (current?.hasUI) {
				const what = stoppedByUser ? "stopped" : ok ? "done" : agent.state;
				current.ui.notify(`Agent ${name} ${what}`, ok || stoppedByUser ? "info" : "error");
			}
			pi.events.emit(FINISHED_EVENT, { name, status: agent.state, triggersTurn: !stoppedByUser });
			void report(agent, stoppedByUser);
		});
		const report = async (agent: Subagent, stoppedByUser: boolean) => {
			const name = agent.info.name;
			await annotateFailures(pi.events, [agent]);
			const content = stoppedByUser
				? `The user stopped agent ${name} before it finished.`
				: `Agent ${name} finished in the background.\n\n${answerOf(agent)}`;
			void pi.sendMessage(
				{ customType: RESULT_MESSAGE, content, display: true, details: snapshot(agent) },
				stoppedByUser ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "followUp" },
			);
		};

		pi.registerMessageRenderer<AgentSnapshot>(RESULT_MESSAGE, (message, { expanded }, theme) =>
			safely(() =>
				renderAgentsResult(
					message.details ? { agents: [message.details] } : undefined,
					typeof message.content === "string" ? message.content : "",
					{ expanded, isPartial: false },
					theme,
				),
			),
		);

		let browserOpen = false;
		const openBrowser = async (ctx: ExtensionContext, initial?: string) => {
			if (browserOpen || ctx.mode !== "tui") return;
			browserOpen = true;
			questions.setInline(true);
			let look: ViewLook | undefined;
			pi.events.emit(VIEW_EVENT, { use: (theirs: ViewLook) => void (look = theirs) });
			try {
				await ctx.ui.custom<void>(
					(tui, theme, keybindings, done) =>
						new AgentsBrowser({ manager, questions, theme, tui, keybindings, initial, look, close: () => done() }),
					// Full screen, so nothing from the chat shows through around it.
					{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center", margin: 0 } },
				);
			} finally {
				browserOpen = false;
				questions.setInline(false);
			}
		};

		pi.registerCommand("agents", {
			description: "Watch and steer your subagents",
			handler: async (args, ctx) => {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("/agents needs the interactive terminal.", "warning");
					return;
				}
				await openBrowser(ctx, args.trim() || undefined);
			},
		});

		let stopListening: (() => void) | undefined;
		pi.on("session_start", (event, ctx) => {
			current = ctx;
			widget.update();
			// The same session again (Pi restarted, /reload, /resume): its agents come back. A new
			// session or a fork starts without any.
			if (RESTORE_REASONS.has(event.reason)) void restore(ctx);
			if (ctx.mode !== "tui") return;
			// ← in an empty editor opens the browser while there are agents; otherwise ← is untouched.
			stopListening?.();
			stopListening = ctx.ui.onTerminalInput((data) => {
				if (!matchesKey(data, Key.left) || browserOpen || manager.list().length === 0) return undefined;
				if (ctx.ui.getEditorText() !== "") return undefined;
				void openBrowser(ctx);
				return { consume: true };
			});
		});
		// A new message from the user: finished agents leave the widget, and closed ones are
		// forgotten entirely so nothing builds up over a long session.
		pi.on("before_agent_start", () => {
			widget.hideSettled();
			manager.forgetClosed();
		});
		pi.on("session_shutdown", async () => {
			stopListening?.();
			stopListening = undefined;
			widget.dispose();
			// Ends the agents' processes but remembers them, so working ones resume next time.
			await manager.shutdown();
			current = undefined;
		});

		const restore = async (ctx: ExtensionContext) => {
			let summary: RestoreSummary;
			try {
				summary = await manager.restore();
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify(`Could not restore agents: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			const message = restoreMessage(summary);
			if (!message) return;
			if (ctx.hasUI) ctx.ui.notify(message.notice, summary.ownedBy ? "warning" : "info");
			pi.sendMessage({ customType: RESTORED_MESSAGE, content: message.content, display: true, details: summary }, { triggerTurn: false });
		};

		registerTools(pi, manager);
	};
}

const RESTORE_REASONS = new Set(["startup", "reload", "resume"]);

/** The one-line notice for the user and the message for the main agent after a restore; none when nothing came back. */
export function restoreMessage(summary: RestoreSummary): { notice: string; content: string } | undefined {
	if (summary.ownedBy) {
		const text = `This session's agents belong to another Pi that is still running (pid ${summary.ownedBy}), so they were left alone.`;
		return { notice: text, content: text };
	}
	const working = [...summary.resumed, ...summary.queued];
	if (working.length === 0 && summary.restored.length === 0) return undefined;
	const list = (names: string[]) => names.join(", ");
	const parts: string[] = [];
	if (summary.resumed.length > 0) parts.push(`resumed ${list(summary.resumed)}`);
	if (summary.queued.length > 0) parts.push(`${list(summary.queued)} will resume after them`);
	if (summary.restored.length > 0) parts.push(`restored ${list(summary.restored)}`);
	const killed = summary.killed > 0 ? ` Ended ${summary.killed} leftover process${summary.killed === 1 ? "" : "es"}.` : "";
	const notice = `Pi restarted: ${parts.join("; ")}.${killed}`;
	const lines = ["Pi restarted, and the subagents of this session came back."];
	if (working.length > 0) {
		lines.push(
			`These were working when Pi stopped and have been told to continue their task: ${list(working)}.` +
				(summary.queued.length > 0 ? ` ${list(summary.queued)} start as the first ones finish, so they don't all start at once.` : "") +
				" Their results come back on their own when they finish; use agent_wait if you were waiting for them.",
		);
	}
	if (summary.restored.length > 0) {
		lines.push(`These were not working and are listed again without being prompted: ${list(summary.restored)}. agent_list shows them.`);
	}
	if (summary.killed > 0) lines.push(`${summary.killed} process${summary.killed === 1 ? "" : "es"} they had left running ${summary.killed === 1 ? "was" : "were"} ended.`);
	return { notice, content: lines.join("\n") };
}

/** Chat messages that bring a background agent's result to the main agent. */
const RESULT_MESSAGE = "pi-subagents-result";
/** The chat message that says which agents came back after a restart. */
export const RESTORED_MESSAGE = "pi-subagents-restored";

/**
 * For other extensions (such as a goal loop's wait), over pi.events, in the same shape as
 * bg-jobs: emit `pi-subagents:query` with `{ reply(names, agents) }` to learn which agents are working,
 * and what each is doing;
 * listen to `pi-subagents:finished` for `{ name, status, triggersTurn }`.
 */
export const QUERY_EVENT = "pi-subagents:query";
export const FINISHED_EVENT = "pi-subagents:finished";
/** Emitted with `{ use(look) }` when the agents view opens, so an extension can draw parts of it (see ViewLook). */
export const VIEW_EVENT = "pi-subagents:view";

export default createPiSubagents();
