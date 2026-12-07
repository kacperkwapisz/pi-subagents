/**
 * Restarts: the registry, resuming agents after Pi restarts, the resume limit, fork and new
 * sessions, and that nothing an agent started outlives it. Real child Pi processes with the
 * scripted test extension; a "restart" is one manager shutting down and a new one restoring.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentType } from "../src/agent-types.ts";
import { createPiSubagents, RESTORED_MESSAGE } from "../src/index.ts";
import { AgentManager, type ManagerOptions, RESUME_MESSAGE } from "../src/manager.ts";
import { type AgentRecord, readRegistry, type Registry, writeRegistry } from "../src/registry.ts";
import { RpcChild } from "../src/rpc.ts";

const CLI = join(import.meta.dirname, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
const FIXTURE = join(import.meta.dirname, "fixtures", "scripted-child.ts");
const SUBAGENTS = join(import.meta.dirname, "..", "src", "index.ts");
const types: AgentType[] = [{ name: "worker", description: "does work", systemPrompt: "You are a worker.", source: "bundled" }];

function agentDir() {
	const dir = mkdtempSync(join(tmpdir(), "psa-restart-"));
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "x" } }));
	return dir;
}

/** One Pi "process lifetime" of a session's agents. Several share `dir`, like Pi before and after a restart. */
function managerFor(dir: string, script: string, extra: Partial<ManagerOptions> & { env?: Record<string, string> } = {}) {
	return new AgentManager({
		sessionDir: () => join(dir, "subagents", "parent-session"),
		askQuestion: async () => ({}),
		pi: { command: process.execPath, args: [CLI] },
		extraArgs: ["--no-extensions", "-e", FIXTURE, "-e", SUBAGENTS, "--no-skills", "--no-prompt-templates", "--no-context-files"],
		...extra,
		env: { PI_CODING_AGENT_DIR: dir, SCRIPT: script, ...extra.env },
	});
}

const context = (dir: string) => ({ cwd: dir, model: "faux/faux-1", types });

const until = async (check: () => boolean, ms = 20_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
};

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const readPid = (file: string) => Number(readFileSync(file, "utf8").trim());

/** The user messages in an agent's own session file, oldest first. */
function userMessages(sessionFile: string): string[] {
	return readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { type: string; message?: { role: string; content: unknown } })
		.filter((entry) => entry.type === "message" && entry.message?.role === "user")
		.map((entry) => {
			const content = entry.message!.content;
			return typeof content === "string" ? content : (content as { text?: string }[]).map((part) => part.text ?? "").join("");
		});
}

test("the registry round-trips through agents.json, written whole", () => {
	const dir = join(agentDir(), "subagents", "s1");
	const record: AgentRecord = {
		name: "auth-review",
		type: "reviewer",
		task: "Review auth",
		cwd: "/repo",
		sessionFile: "/repo/auth-review.jsonl",
		args: ["--session", "/repo/auth-review.jsonl", "--model", "faux/faux-1"],
		model: "faux/faux-1",
		thinking: "high",
		keepOpenMs: 30_000,
		state: "running",
		midRun: true,
		pid: 1234,
		spawnedAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_500,
	};
	const registry: Registry = { version: 1, parentSessionId: "s1", ownerPid: 42, agents: [record] };
	writeRegistry(dir, registry);
	assert.deepEqual(readRegistry(dir), registry);
	assert.equal(existsSync(join(dir, "agents.json.42.tmp")), false);
	writeFileSync(join(dir, "agents.json"), "{ not json");
	assert.equal(readRegistry(dir), undefined, "a damaged file is ignored, not fatal");
});

test("after a restart, working agents resume on their own session; idle ones come back without a prompt", { timeout: 120_000 }, async () => {
	const dir = agentDir();
	const before = managerFor(dir, "mixed");
	const working = await before.start({ task: "a long job", name: "working" }, context(dir));
	const idle = await before.start({ task: "a quick job", name: "idle-one", keepOpenMs: 60_000 }, context(dir));
	await idle.whenSettled();
	assert.equal(working.busy, true);
	const oldPid = working.process!.pid;

	const saved = readRegistry(join(dir, "subagents", "parent-session"))!;
	assert.deepEqual(
		saved.agents.map((record) => [record.name, record.state, record.midRun]),
		[
			["working", "running", true],
			["idle-one", "idle", false],
		],
	);
	assert.equal(saved.agents[0]!.pid, oldPid);

	await before.shutdown();
	assert.equal(alive(oldPid), false, "the old process ended with Pi");
	assert.deepEqual(
		readRegistry(join(dir, "subagents", "parent-session"))!.agents.map((record) => [record.name, record.state]),
		[
			["working", "running"],
			["idle-one", "idle"],
		],
		"shutting down keeps what was working",
	);

	const after = managerFor(dir, "mixed");
	try {
		const summary = await after.restore();
		assert.deepEqual(summary, { resumed: ["working"], queued: [], restored: ["idle-one"], killed: 0 });
		const resumed = after.get("working")!;
		await resumed.whenSettled();
		assert.equal(resumed.state, "idle");
		assert.equal(resumed.result, `Done: ${RESUME_MESSAGE}`);
		assert.deepEqual(userMessages(resumed.info.sessionFile), ["a long job", RESUME_MESSAGE], "it continued its own session");

		const restored = after.get("idle-one")!;
		assert.equal(restored.state, "idle");
		assert.equal(restored.result, "Done: a quick job", "its answer came back with it");
		assert.equal(restored.process, undefined, "not started until it gets work");
		assert.deepEqual(userMessages(restored.info.sessionFile), ["a quick job"], "not prompted");
		await restored.send("one more thing");
		await restored.whenSettled();
		assert.equal(restored.result, "Done: one more thing");
	} finally {
		await after.stopAll();
	}
});

test("at most 3 agents resume at once; the rest wait their turn", { timeout: 120_000 }, async () => {
	const dir = agentDir();
	const before = managerFor(dir, "mixed");
	await Promise.all(["a", "b", "c", "d"].map((name) => before.start({ task: "a long job", name }, context(dir))));
	await before.shutdown();

	const after = managerFor(dir, "mixed");
	let most = 0;
	// Resuming means working on a started process; a finished one stays open for follow-ups.
	after.onChange(() => (most = Math.max(most, after.list().filter((agent) => agent.process && agent.busy).length)));
	try {
		const summary = await after.restore();
		assert.deepEqual(summary.resumed, ["a", "b", "c"]);
		assert.deepEqual(summary.queued, ["d"]);
		const d = after.get("d")!;
		assert.equal(d.process, undefined, "d waits");
		assert.equal(d.busy, true, "agent_wait waits for it too");
		await until(() => after.list().filter((agent) => agent.process).length === 3);
		await d.whenSettled();
		assert.equal(d.result, `Done: ${RESUME_MESSAGE}`);
		for (const agent of after.list()) assert.equal(agent.state, "idle");
		assert.equal(most, 3, "never more than 3 working at once");
	} finally {
		await after.stopAll();
	}
});

/** A Pi session's extension, driven the way Pi drives it, for one session lifetime. */
function extensionFor(dir: string, session: { id: string }) {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const messages: { customType: string; content: string }[] = [];
	let manager: AgentManager | undefined;
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		events: { on: () => () => {}, emit: () => {} },
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: (message: { customType: string; content: string }) => messages.push(message),
	} as unknown as ExtensionAPI;
	createPiSubagents(
		{
			sessionDir: () => join(dir, "subagents", session.id),
			pi: { command: process.execPath, args: [CLI] },
			extraArgs: ["--no-extensions", "-e", FIXTURE, "--no-skills", "--no-prompt-templates", "--no-context-files"],
			env: { PI_CODING_AGENT_DIR: dir, SCRIPT: "mixed" },
		},
		(created) => (manager = created),
	)(pi);
	const ctx = { hasUI: false, mode: "print", sessionManager: { getSessionId: () => session.id } };
	const emit = async (event: string, data: object) => {
		for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...data }, ctx);
	};
	return { manager: manager!, messages, emit };
}

test("a fork or a new session starts without the parent's agents; resuming the session brings them back", { timeout: 120_000 }, async () => {
	const dir = agentDir();
	const session = { id: "session-a" };
	const first = extensionFor(dir, session);
	await first.emit("session_start", { reason: "startup" });
	await first.manager.start({ task: "a long job", name: "builder" }, context(dir));
	await first.emit("session_shutdown", { reason: "fork" });

	for (const reason of ["fork", "new"]) {
		// Even pointed at the parent's folder, a fork or new session doesn't take its agents.
		const other = extensionFor(dir, session);
		await other.emit("session_start", { reason });
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(other.manager.list(), [], reason);
		assert.deepEqual(other.messages, [], reason);
		await other.emit("session_shutdown", { reason: "quit" });
	}
	assert.equal(readRegistry(join(dir, "subagents", "session-a"))!.agents[0]!.state, "running", "still waiting to resume");

	const back = extensionFor(dir, session);
	try {
		await back.emit("session_start", { reason: "resume" });
		await until(() => back.messages.length > 0);
		assert.equal(back.messages[0]!.customType, RESTORED_MESSAGE);
		assert.match(back.messages[0]!.content, /told to continue their task: builder\./);
		const builder = back.manager.get("builder")!;
		await builder.whenSettled();
		assert.equal(builder.result, `Done: ${RESUME_MESSAGE}`);
	} finally {
		await back.manager.stopAll();
	}
});

test("stopping an agent ends what its Pi started, in its process group and in the bash tool's", { timeout: 60_000 }, async () => {
	const dir = agentDir();
	for (const script of ["spawn-sleep", "bash-sleep"]) {
		const pidFile = join(dir, `${script}.pid`);
		const manager = managerFor(dir, script, { env: { SLEEP_PID_FILE: pidFile } });
		const agent = await manager.start({ task: "start a long command", name: script }, context(dir));
		await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
		const sleeper = readPid(pidFile);
		assert.equal(alive(sleeper), true, `${script}: the command runs`);
		await manager.stop(agent.info.name);
		assert.equal(alive(sleeper), false, `${script}: the command ended with the agent`);
	}
});

test("when the parent Pi dies, what the agent's Pi started ends with it", { timeout: 60_000 }, async () => {
	const dir = agentDir();
	const pidFile = join(dir, "sleep.pid");
	// The agent's Pi only sees its input close, as when the Pi that started it is killed.
	const child = new RpcChild({
		cwd: dir,
		args: ["--no-session", "--model", "faux/faux-1", "--no-extensions", "-e", FIXTURE, "-e", SUBAGENTS, "--no-skills", "--no-prompt-templates", "--no-context-files"],
		// Pi itself ends a running bash command when its input closes, but not a process an extension started.
		env: { PI_CODING_AGENT_DIR: dir, SCRIPT: "spawn-sleep", SLEEP_PID_FILE: pidFile, PI_SUBAGENTS_CHILD: "1" },
		pi: { command: process.execPath, args: [CLI] },
	});
	child.start();
	await child.send({ type: "prompt", message: "start a long command" });
	await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
	const sleeper = readPid(pidFile);
	assert.equal(alive(sleeper), true);
	(child as unknown as { process: ChildProcess }).process.stdin!.end();
	await child.exited;
	await until(() => !alive(sleeper), 5_000);
});

test("on restart, a crashed agent's leftover processes are ended; a reused pid is left alone", { timeout: 60_000 }, async () => {
	const dir = agentDir();
	const sessionDir = join(dir, "subagents", "parent-session");
	const sessionFile = join(sessionDir, "crashed.jsonl");
	writeRegistry(sessionDir, { version: 1, parentSessionId: "parent-session", ownerPid: 0, agents: [] });
	writeFileSync(sessionFile, "");

	// The agent's Pi died; a worker it started lives on in its process group.
	const spawnedAt = Date.now() - 2_000;
	const group = spawn("sh", ["-c", "sleep 300 & echo $!; wait"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	const worker = await new Promise<number>((resolve) => group.stdout!.once("data", (data: Buffer) => resolve(Number(String(data).trim()))));
	group.kill("SIGKILL");
	await new Promise((resolve) => group.once("exit", resolve));
	assert.equal(alive(worker), true);

	// A process that now has a recorded pid but isn't an agent's Pi.
	const stranger = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });

	const record = (name: string, pid: number): AgentRecord => ({
		name,
		type: "worker",
		task: "t",
		cwd: dir,
		sessionFile,
		args: ["--session", sessionFile],
		model: "faux/faux-1",
		keepOpenMs: 30_000,
		state: "finished",
		midRun: false,
		pid,
		spawnedAt,
		updatedAt: Date.now(),
	});
	writeRegistry(sessionDir, {
		version: 1,
		parentSessionId: "parent-session",
		ownerPid: 0,
		agents: [record("crashed", group.pid!), { ...record("reused", stranger.pid!), sessionFile }],
	});
	const manager = managerFor(dir, "echo");
	try {
		const summary = await manager.restore();
		assert.equal(summary.killed, 1);
		await until(() => !alive(worker), 5_000);
		assert.equal(alive(stranger.pid!), true, "not an agent's Pi: untouched");
	} finally {
		stranger.kill("SIGKILL");
		await manager.stopAll();
	}
});
