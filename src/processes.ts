import { execFileSync } from "node:child_process";

/**
 * Process cleanup for subagents. Each agent's Pi runs in its own process group, but Pi's bash
 * tool starts every command in a process group of its own too, so killing the agent's group
 * alone would leave `bun test` and friends running. These helpers find every descendant of a
 * process (and its process group) and end them all.
 *
 * Everything here is POSIX only; on Windows the functions do nothing and callers fall back to
 * killing the one process.
 */

export interface ProcessInfo {
	pid: number;
	ppid: number;
	pgid: number;
	/** When it started, in ms since the epoch (to the second). */
	startedAt: number;
	command: string;
}

export const POSIX = process.platform !== "win32";

/** "[[dd-]hh:]mm:ss" from `ps -o etime` as seconds. */
export function parseElapsed(text: string): number {
	const [days, rest] = text.includes("-") ? text.split("-") : ["0", text];
	const parts = rest!.split(":").map(Number);
	while (parts.length < 3) parts.unshift(0);
	const [hours, minutes, seconds] = parts as [number, number, number];
	return Number(days) * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

/** Every process on the machine, from one `ps` call. Empty on Windows or when `ps` fails. */
export function listProcesses(): ProcessInfo[] {
	if (!POSIX) return [];
	let output: string;
	try {
		output = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="], {
			encoding: "utf8",
			timeout: 5_000,
			maxBuffer: 32 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return [];
	}
	const now = Date.now();
	const processes: ProcessInfo[] = [];
	for (const line of output.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/.exec(line);
		if (!match) continue;
		processes.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			pgid: Number(match[3]),
			startedAt: now - parseElapsed(match[4]!) * 1000,
			command: match[5] ?? "",
		});
	}
	return processes;
}

/** All descendants of `root` (children, their children, …), from a `listProcesses()` table. */
export function descendantsOf(root: number, table: ProcessInfo[]): ProcessInfo[] {
	const children = new Map<number, ProcessInfo[]>();
	for (const proc of table) {
		const list = children.get(proc.ppid) ?? [];
		list.push(proc);
		children.set(proc.ppid, list);
	}
	const found: ProcessInfo[] = [];
	const queue = [root];
	const seen = new Set(queue);
	while (queue.length > 0) {
		for (const child of children.get(queue.shift()!) ?? []) {
			if (seen.has(child.pid)) continue;
			seen.add(child.pid);
			found.push(child);
			queue.push(child.pid);
		}
	}
	return found;
}

/** What to signal to end a process tree: process groups, and single processes in groups we must not kill. */
export interface KillTargets {
	groups: number[];
	pids: number[];
}

/** Groups never signalled: init's, and the one this Pi runs in. */
function protectedGroups(table: ProcessInfo[]): Set<number> {
	const own = table.find((proc) => proc.pid === process.pid)?.pgid;
	return new Set([0, 1, ...(own === undefined ? [] : [own])]);
}

/** The process groups of `procs` (plus `extraGroup`), or single pids for those in a protected group. */
function targetsOf(procs: ProcessInfo[], table: ProcessInfo[], extraGroup?: number): KillTargets {
	const skip = protectedGroups(table);
	const groups = new Set<number>();
	const pids = new Set<number>();
	if (extraGroup !== undefined && !skip.has(extraGroup)) groups.add(extraGroup);
	for (const proc of procs) {
		if (skip.has(proc.pgid)) pids.add(proc.pid);
		else groups.add(proc.pgid);
	}
	return { groups: [...groups], pids: [...pids] };
}

/** `root`, all its descendants and all their process groups, except this Pi's own group. */
export function treeTargets(root: number, table = listProcesses()): KillTargets {
	const rootInfo = table.find((proc) => proc.pid === root);
	return targetsOf([...(rootInfo ? [rootInfo] : []), ...descendantsOf(root, table)], table, root);
}

function send(targets: KillTargets, signal: NodeJS.Signals): void {
	for (const group of targets.groups) {
		try {
			process.kill(-group, signal);
		} catch {
			// Already gone.
		}
	}
	for (const pid of targets.pids) {
		try {
			process.kill(pid, signal);
		} catch {
			// Already gone.
		}
	}
}

function exists(id: number): boolean {
	try {
		process.kill(id, 0);
		return true;
	} catch (cause) {
		// EPERM: it exists but belongs to someone else.
		return (cause as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function anyAlive(targets: KillTargets): boolean {
	return targets.groups.some((group) => exists(-group)) || targets.pids.some((pid) => exists(pid));
}

export function processExists(pid: number): boolean {
	return pid > 0 && exists(pid);
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/**
 * SIGTERM to every target, then SIGKILL to whatever is still alive after `graceMs`. Resolves
 * once everything is gone (or SIGKILL has been sent). `exited` resolves early when the main
 * process has exited, so a clean exit doesn't wait out the grace period.
 */
export async function terminate(targets: KillTargets, graceMs: number, exited?: Promise<void>): Promise<void> {
	if (targets.groups.length === 0 && targets.pids.length === 0) return;
	send(targets, "SIGTERM");
	const deadline = Date.now() + graceMs;
	if (exited) await Promise.race([exited, delay(graceMs)]);
	// Stragglers (a test runner finishing its cleanup) get the rest of the grace period.
	while (Date.now() < deadline && anyAlive(targets)) await delay(50);
	if (anyAlive(targets)) send(targets, "SIGKILL");
}

/** Ends `root` and everything it started, in all their process groups. */
export async function terminateTree(root: number, graceMs: number, exited?: Promise<void>): Promise<void> {
	if (!POSIX) {
		try {
			process.kill(root, "SIGTERM");
		} catch {
			// Already gone.
		}
		return;
	}
	await terminate(treeTargets(root), graceMs, exited);
}

/**
 * After a crash: what is left of an agent's old Pi process, started at `spawnedAt`. When that
 * pid still runs and is that agent's Pi (`isOurs` checks its command line), it and everything
 * it started. When it is gone, the processes still in its process group that started after it
 * did (a process group id can't be reused while the group has members). Never anything else.
 */
export function leftoverTargets(
	pid: number,
	spawnedAt: number,
	isOurs: (command: string) => boolean,
	table = listProcesses(),
): { targets: KillTargets; count: number } {
	const none = { targets: { groups: [], pids: [] }, count: 0 };
	if (!POSIX || pid <= 1 || pid === process.pid) return none;
	if (protectedGroups(table).has(pid)) return none;
	const leader = table.find((proc) => proc.pid === pid);
	if (leader) {
		// A different process reused the pid: leave it, and its group, alone.
		if (!isOurs(leader.command)) return none;
		const procs = [leader, ...descendantsOf(pid, table)];
		return { targets: targetsOf(procs, table, pid), count: procs.length };
	}
	// `ps` reports start times to the second.
	const members = table.filter((proc) => proc.pgid === pid && proc.startedAt >= spawnedAt - 1_000);
	if (members.length === 0) return none;
	const procs = new Map<number, ProcessInfo>();
	for (const member of members) {
		procs.set(member.pid, member);
		for (const child of descendantsOf(member.pid, table)) procs.set(child.pid, child);
	}
	return { targets: targetsOf([...procs.values()], table, pid), count: procs.size };
}

/**
 * Ends everything this process started (all descendants, in whatever process group), but not
 * this process. A subagent's Pi calls it when it shuts down, which covers the case where its
 * parent Pi died: the subagent then sees its input close and exits without ending its tools'
 * commands, which Pi only does on SIGTERM.
 */
export async function terminateDescendants(graceMs: number): Promise<void> {
	if (!POSIX) return;
	const table = listProcesses();
	await terminate(targetsOf(descendantsOf(process.pid, table), table), graceMs);
}
