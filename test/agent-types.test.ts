import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { describeAgentTypes, loadAgentTypesFromDir } from "../src/agent-types.ts";

const bundled = loadAgentTypesFromDir(join(dirname(fileURLToPath(import.meta.url)), "..", "agents"), "bundled");

test("every included agent type can use the web", () => {
	assert.deepEqual(bundled.map((type) => type.name).sort(), ["planner", "reviewer", "scout", "worker"]);
	for (const type of bundled) {
		if (!type.tools) continue; // no limit
		assert.ok(type.tools.includes("web_search") && type.tools.includes("web_fetch"), type.name);
	}
});

test("included types with a tool limit reach MCP through codemode, and are told to only read there", () => {
	const limited = bundled.filter((type) => type.tools);
	assert.equal(limited.length, 3);
	for (const type of limited) {
		assert.ok(type.tools!.includes("codemode"), type.name);
		assert.match(type.systemPrompt, /MCP servers.*only tools that read, search or list/, type.name);
	}
});

test("the main model sees which tools each type has", () => {
	const list = describeAgentTypes(bundled);
	assert.match(list, /scout \([^)]*; tools: read, grep, find, ls, bash, web_search, web_fetch, codemode\)/);
	assert.match(list, /worker \([^)]*; tools: all\)/);
});
