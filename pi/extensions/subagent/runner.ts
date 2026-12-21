// Adapted from @jerryan/pi-subagent-lite 0.2.0 (MIT). See LICENSE.
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { addUsage, emptyUsage } from "./usage.ts";

export type SubagentDetails = { turns: number; model?: string; usage?: Usage };
type SubagentResult = AgentToolResult<SubagentDetails>;

async function readModel(): Promise<string> {
	const config = JSON.parse(await fs.readFile(new URL("./config.json", import.meta.url), "utf8"));
	if (typeof config?.model !== "string" || !/^[^/\s]+\/\S+$/.test(config.model)) {
		throw new Error('Set "model" to "provider/model" in subagent/config.json.');
	}
	return config.model;
}

const SYSTEM_PROMPT = `You are a subagent in an isolated pi process with file and shell tools.
Complete only the assigned task. Follow all task restrictions.
Return a concise report with enough detail for the parent agent to act.
Do not start other subagents.`;

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	if (!/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) return { command: process.execPath, args };
	return { command: "pi", args };
}

export async function runSubagent(
	cwd: string,
	task: string,
	skills: string[],
	signal?: AbortSignal,
	onUpdate?: (result: SubagentResult) => void,
	spawnProcess: typeof spawn = spawn,
): Promise<SubagentResult> {
	const usage = emptyUsage();
	let hasUsage = false;
	let turns = 0;
	let model: string | undefined;
	let output = "";
	let assistantError = "";
	let tmpDir: string | undefined;
	const result = (text: string, isError = false): SubagentResult => ({
		content: [{ type: "text", text }],
		details: { turns, model, ...(hasUsage ? { usage: structuredClone(usage) } : {}) },
		...(hasUsage ? { usage: structuredClone(usage) } : {}),
		...(isError ? { isError: true } : {}),
	});
	try {
		if (signal?.aborted) return result("Subagent aborted", true);
		model = await readModel();
		onUpdate?.(result("Subagent running..."));
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
		const promptFile = path.join(tmpDir, "prompt.md");
		await fs.writeFile(promptFile, SYSTEM_PROMPT, { mode: 0o600 });
		const args = ["--mode", "json", "-p", "--no-session", "--model", model, "--append-system-prompt", promptFile];
		for (const skill of skills) args.push("--skill", skill);
		if (task.length > 4000) {
			const taskFile = path.join(tmpDir, "task.md");
			await fs.writeFile(taskFile, task, { mode: 0o600 });
			args.push(`Read ${taskFile}. Complete the task described in that file.`);
		} else {
			args.push(`Task: ${task}`);
		}
		const invocation = getPiInvocation(args);
		const proc = spawnProcess(invocation.command, invocation.args, {
			cwd, shell: false, stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PI_SUBAGENT_LITE_DISABLE: "true" },
		});
		let buffer = "";
		let stderr = "";
		const processLine = (line: string) => {
			let event: { type?: string; message?: Message & { usage?: Usage; errorMessage?: string } };
			try { event = JSON.parse(line); } catch { return; }
			if (event?.type !== "message_end" || !event.message) return;
			const msg = event.message;
			// Tool results can contain nested model usage. Count them once, as well.
			if (msg.role !== "assistant" && msg.role !== "toolResult") return;
			if (msg.usage) {
				hasUsage = true;
				addUsage(usage, msg.usage);
			}
			if (msg.role === "assistant") {
				turns++;
				if (msg.model) model = msg.provider ? `${msg.provider}/${msg.model}` : msg.model;
				const text = msg.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
				if (text) output = text;
				assistantError = msg.stopReason === "error" || msg.stopReason === "aborted"
					? msg.errorMessage || `Subagent response ${msg.stopReason}`
					: "";
				const tools = msg.content.filter((part) => part.type === "toolCall").map((part) => part.name);
				onUpdate?.(result(`Turn ${turns}: ${tools.length ? tools.join(", ") : "response received"}${text ? `\n${text.slice(0, 100)}` : ""}`));
			} else {
				onUpdate?.(result(`Turn ${turns}: tool completed`));
			}
		};
		proc.stdout!.setEncoding("utf8");
		proc.stdout!.on("data", (data: string) => {
			buffer += data;
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});
		proc.stderr!.setEncoding("utf8");
		proc.stderr!.on("data", (data: string) => { stderr = (stderr + data).slice(-50_000); });
		let spawnError = "";
		const exitCode = await new Promise<number>((resolve) => {
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				proc.kill("SIGTERM");
				killTimer = setTimeout(() => proc.kill("SIGKILL"), 5000);
				killTimer.unref();
			};
			const cleanup = () => {
				signal?.removeEventListener("abort", onAbort);
				if (killTimer) clearTimeout(killTimer);
			};
			proc.on("close", (code) => {
				cleanup();
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 1);
			});
			proc.on("error", (error) => {
				spawnError = error.message;
				cleanup();
				resolve(1);
			});
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
		if (signal?.aborted) return result("Subagent aborted", true);
		if (exitCode !== 0 || assistantError) {
			return result(spawnError || assistantError || stderr || `Subagent exited with code ${exitCode}`, true);
		}
		return result(output || "(no output)");
	} catch (error) {
		return result(error instanceof Error ? error.message : String(error), true);
	} finally {
		if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}
