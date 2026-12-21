import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFile, access } from "node:fs/promises";
import { test } from "node:test";
import { runSubagent } from "./runner.ts";
import { addUsage, emptyUsage, formatUsage } from "./usage.ts";

function usage(input = 100, output = 20, cacheRead = 50, cacheWrite = 10) {
	return { ...emptyUsage(), input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite };
}
function assistant(text: string, counts = usage()) {
	return { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: counts, stopReason: "stop" } };
}
function mockSpawn(run: (proc: any, args: string[], options: any) => void) {
	return ((_command: string, args: string[], options: any) => {
		const proc = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(), stderr: new PassThrough(),
			kill: (_signal: string) => { queueMicrotask(() => proc.emit("close", null)); return true; },
		});
		queueMicrotask(() => run(proc, args, options));
		return proc;
	}) as any;
}

test("usage includes cache tokens without double-counting reasoning", () => {
	const total = emptyUsage();
	addUsage(total, { ...usage(), reasoning: 12, cacheWrite1h: 5 });
	addUsage(total, usage());
	assert.equal(total.totalTokens, 360);
	assert.equal(total.output, 40);
	assert.equal(total.reasoning, 12);
	assert.equal(total.cacheWrite1h, 5);
	assert.equal(formatUsage(total), "Tokens: 360 total · 200 input · 40 output · 100 cache read · 20 cache write");
	assert.equal(formatUsage(), "Tokens: pending");
	assert.equal(formatUsage(usage(1200, 200, 0, 0)), "Tokens: 1,400 total · 1,200 input · 200 output");
});

test("counts completed messages once, handles chunk boundaries, and preserves snapshots", async () => {
	const updates: any[] = [];
	const result = await runSubagent("/tmp", "Find tests", ["/skills/review/SKILL.md"], undefined, (update) => updates.push(update), mockSpawn((proc, args, options) => {
		assert.equal(options.env.PI_SUBAGENT_LITE_DISABLE, "true");
		assert.ok(args.includes("/skills/review/SKILL.md"));
		assert.equal(args.at(-1), "Task: Find tests");
		const events = [
			{ type: "message_update", message: assistant("ignored").message },
			{ type: "message_end", message: { role: "user", content: "ignored", usage: usage() } },
			assistant("Checking tests 🧪"),
			{ type: "message_end", message: { role: "toolResult", content: [], usage: usage(10, 2, 0, 0) } },
			assistant("Tests found 🧪", usage(200, 30, 0, 0)),
		];
		const data = Buffer.from("not JSON\nnull\n" + events.map((event) => JSON.stringify(event)).join("\n"));
		for (let i = 0; i < data.length; i += 7) proc.stdout.write(data.subarray(i, i + 7));
		proc.emit("close", 0);
	}));
	assert.equal(result.content[0].text, "Tests found 🧪");
	assert.equal(result.usage?.totalTokens, 422);
	assert.equal((result.details as any).turns, 2);
	assert.equal(updates[0].usage, undefined);
	assert.equal(updates[1].usage.totalTokens, 180);
	assert.equal(updates[2].usage.totalTokens, 192);
	assert.equal(updates[3].usage.totalTokens, 422);
	assert.notEqual(result.usage, (result.details as any).usage);
});

test("shows the configured model at startup and the reported model after a response", async () => {
	const { model } = JSON.parse(await readFile(new URL("./config.json", import.meta.url), "utf8"));
	const models: (string | undefined)[] = [];
	const result = await runSubagent("/tmp", "test", [], undefined, (update) => models.push(update.details?.model), mockSpawn((proc, args) => {
		assert.ok(args.includes("--model"));
		assert.equal(args[args.indexOf("--model") + 1], model);
		const event = assistant("Done");
		Object.assign(event.message, { provider: "test", model: "resolved" });
		proc.stdout.write(JSON.stringify(event));
		proc.emit("close", 0);
	}));
	assert.deepEqual(models, [model, "test/resolved"]);
	assert.equal(result.details?.model, "test/resolved");
});

test("failure retains token usage and error status", async () => {
	const result = await runSubagent("/tmp", "test", [], undefined, undefined, mockSpawn((proc) => {
		proc.stdout.write(JSON.stringify(assistant("Partial result")));
		proc.stderr.write("Request failed");
		proc.emit("close", 1);
	}));
	assert.equal(result.isError, true);
	assert.equal(result.content[0].text, "Request failed");
	assert.equal(result.usage?.totalTokens, 180);
});

test("provider errors count as failures even when the process exits zero", async () => {
	const result = await runSubagent("/tmp", "test", [], undefined, undefined, mockSpawn((proc) => {
		const event = assistant("");
		Object.assign(event.message, { stopReason: "error", errorMessage: "Provider unavailable" });
		proc.stdout.write(JSON.stringify(event));
		proc.emit("close", 0);
	}));
	assert.equal(result.isError, true);
	assert.equal(result.content[0].text, "Provider unavailable");
	assert.equal(result.usage?.totalTokens, 180);
});

test("abort retains usage and terminates the child", async () => {
	const controller = new AbortController();
	let killed = false;
	const result = await runSubagent("/tmp", "test", [], controller.signal, undefined, mockSpawn((proc) => {
		proc.kill = (signal: string) => {
			assert.equal(signal, "SIGTERM");
			killed = true;
			queueMicrotask(() => proc.emit("close", null));
			return true;
		};
		proc.stdout.write(JSON.stringify(assistant("Partial result")) + "\n");
		controller.abort();
	}));
	assert.equal(killed, true);
	assert.equal(result.isError, true);
	assert.equal(result.content[0].text, "Subagent aborted");
	assert.equal(result.usage?.totalTokens, 180);
});

test("pre-aborted calls never spawn", async () => {
	const result = await runSubagent("/tmp", "test", [], AbortSignal.abort(), undefined, (() => { throw new Error("must not spawn"); }) as any);
	assert.equal(result.content[0].text, "Subagent aborted");
	assert.equal(result.isError, true);
});

test("spawn errors are reported without fabricated usage", async () => {
	const result = await runSubagent("/tmp", "test", [], undefined, undefined, mockSpawn((proc) => proc.emit("error", new Error("ENOENT"))));
	assert.equal(result.isError, true);
	assert.equal(result.content[0].text, "ENOENT");
	assert.equal(result.usage, undefined);
});

test("long tasks use temporary files and cleanup follows completion", async () => {
	const task = "x".repeat(4001);
	let promptFile = "";
	let taskFile = "";
	let readTask: Promise<string>;
	const result = await runSubagent("/tmp", task, [], undefined, undefined, mockSpawn((proc, args) => {
		promptFile = args[args.indexOf("--append-system-prompt") + 1];
		taskFile = promptFile.replace("prompt.md", "task.md");
		readTask = readFile(taskFile, "utf8");
		readTask.then(() => proc.emit("close", 0));
		assert.ok(args.at(-1)?.includes(taskFile));
		assert.ok(!args.includes(task));
	}));
	assert.equal(await readTask!, task);
	assert.equal(result.content[0].text, "(no output)");
	assert.equal(result.usage, undefined);
	await assert.rejects(access(promptFile));
	await assert.rejects(access(taskFile));
});
