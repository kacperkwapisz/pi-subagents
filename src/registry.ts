import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What survives a restart: one record per agent of a Pi session, in `agents.json` next to the
 * agents' own session files (`<agentDir>/subagents/<parent session id>/`). It is rewritten
 * whole (write, then rename) whenever an agent's state changes, so a crash leaves either the
 * old file or the new one, never half of one.
 */
export const REGISTRY_FILE = "agents.json";
export const REGISTRY_VERSION = 1;

/** running: it was working (resume it); idle: done, still open; finished: done and closed; failed: ended with an error. */
export type RecordState = "running" | "idle" | "finished" | "failed";

export interface AgentRecord {
	name: string;
	type: string;
	task: string;
	cwd: string;
	/** Its own Pi session, which `pi --session` continues. */
	sessionFile: string;
	/** Arguments after `--mode rpc` it was started with (session, model, thinking, tools, prompt file). */
	args: string[];
	model: string;
	thinking?: string;
	keepOpenMs: number;
	withConversation?: boolean;
	state: RecordState;
	/** It was in the middle of a run when this was written. */
	midRun: boolean;
	/** Its Pi process, which is also its process group, and when it started. */
	pid?: number;
	spawnedAt?: number;
	result?: string;
	error?: string;
	updatedAt: number;
}

export interface Registry {
	version: typeof REGISTRY_VERSION;
	/** The Pi session these agents belong to. */
	parentSessionId: string;
	/** The Pi process that wrote it last. */
	ownerPid: number;
	agents: AgentRecord[];
}

/** Results and errors are kept up to this length; the full text is in the agent's session file. */
export const RECORD_TEXT_LIMIT = 20_000;

export function registryPath(dir: string): string {
	return join(dir, REGISTRY_FILE);
}

const STATES: readonly RecordState[] = ["running", "idle", "finished", "failed"];

function isRecord(value: unknown): value is AgentRecord {
	const record = value as Partial<AgentRecord> | null;
	return (
		typeof record === "object" &&
		record !== null &&
		typeof record.name === "string" &&
		typeof record.type === "string" &&
		typeof record.task === "string" &&
		typeof record.cwd === "string" &&
		typeof record.sessionFile === "string" &&
		Array.isArray(record.args) &&
		record.args.every((arg) => typeof arg === "string") &&
		STATES.includes(record.state as RecordState)
	);
}

/** The registry in `dir`, or undefined when there is none or it can't be read. */
export function readRegistry(dir: string): Registry | undefined {
	const path = registryPath(dir);
	if (!existsSync(path)) return undefined;
	try {
		const data = JSON.parse(readFileSync(path, "utf8")) as Partial<Registry>;
		if (data.version !== REGISTRY_VERSION || typeof data.parentSessionId !== "string" || !Array.isArray(data.agents)) return undefined;
		return {
			version: REGISTRY_VERSION,
			parentSessionId: data.parentSessionId,
			ownerPid: typeof data.ownerPid === "number" ? data.ownerPid : 0,
			agents: data.agents.filter(isRecord),
		};
	} catch {
		return undefined;
	}
}

/** Writes the registry atomically: a temporary file in the same folder, then a rename over the old one. */
export function writeRegistry(dir: string, registry: Registry): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = registryPath(dir);
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(registry, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, path);
	} catch (cause) {
		rmSync(temporary, { force: true });
		throw cause;
	}
}
