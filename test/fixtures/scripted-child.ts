/**
 * Loaded into test subagents: a scripted "faux" model instead of a real one, plus an
 * extension that sends a notice and asks a question, like real extensions in a child do.
 * The behaviour comes from SCRIPT (see the cases below).
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const lastUserText = (messages: { role: string; content: unknown }[]) => {
	const user = [...messages].reverse().find((m) => m.role === "user");
	const content = user?.content;
	return typeof content === "string" ? content : Array.isArray(content) ? content.map((c: { text?: string }) => c.text ?? "").join("") : "";
};

export default function (pi: ExtensionAPI) {
	const script = process.env.SCRIPT ?? "echo";
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", reasoning: true }], tokensPerSecond: script === "slow" || script === "mixed" ? 40 : undefined });
	const reply = (context: { messages: { role: string; content: unknown }[] }) => {
		const text = lastUserText(context.messages);
		if (script === "fail") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "You've hit your usage limit." });
		if (script === "progress" && !context.messages.some((m) => m.role === "toolResult")) {
			return fauxAssistantMessage(fauxToolCall("report_progress", { status: "Reading   the auth module" }));
		}
		if (script === "tool" && !context.messages.some((m) => m.role === "toolResult")) {
			return fauxAssistantMessage(fauxToolCall("ls", { path: "." }));
		}
		if ((script === "slow" || script === "spawn-sleep") && !/steer/i.test(text)) return fauxAssistantMessage("word ".repeat(100));
		// Long tasks take a minute; anything else (a resume, a follow-up) is answered at once.
		if (script === "mixed" && /long/i.test(text) && !/restarted/i.test(text)) return fauxAssistantMessage("word ".repeat(2_000));
		// Runs a command through Pi's bash tool (its own process group) that writes its pid, then sleeps.
		if (script === "bash-sleep" && !context.messages.some((m) => m.role === "toolResult")) {
			return fauxAssistantMessage(fauxToolCall("bash", { command: `echo $$ > ${process.env.SLEEP_PID_FILE}; exec sleep 300` }));
		}
		if (script === "context") {
			// What the agent was started with (not counting Pi's system notes): every user message, oldest first.
			const users = context.messages.filter((m) => m.role === "user").map((m) => lastUserText([m]).split("\n")[0]);
			const seen = context.messages.filter((m) => m.role !== "system").length;
			return fauxAssistantMessage(`Saw ${seen} messages: ${users.join(" | ")}`);
		}
		return fauxAssistantMessage(`Done: ${text}`);
	};
	faux.setResponses(Array.from({ length: 20 }, () => reply));
	pi.registerProvider(faux.provider);

	pi.on("before_agent_start", async (event, ctx) => {
		// A process the agent's own Pi starts (so in its process group), like a test runner's worker.
		if (script === "spawn-sleep") {
			const sleeper = spawn("sleep", ["300"], { stdio: "ignore" });
			writeFileSync(process.env.SLEEP_PID_FILE!, String(sleeper.pid));
		}
		if (script === "notify") ctx.ui.notify("Anthropic account 1 hit its usage limit. Continuing on account 2.", "warning");
		if (script === "ask") {
			const ok = await ctx.ui.confirm("Allow?", `Run: ${event.prompt}`);
			return { message: { customType: "answer", content: `user said ${ok ? "yes" : "no"}`, display: true } };
		}
	});
}
