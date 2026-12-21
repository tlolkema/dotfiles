// Adapted from @jerryan/pi-subagent-lite 0.2.0 (MIT). See LICENSE.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runSubagent, type SubagentDetails } from "./runner.ts";
import { formatUsage } from "./usage.ts";

export default function (pi: ExtensionAPI) {
	if (process.env.PI_SUBAGENT_LITE_DISABLE === "true") return;
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Delegate a task to an isolated pi process. Use this tool only when the user explicitly requests a subagent or an applicable skill instructs you to use one. Otherwise, complete the task in the current process. Each call reports its model and token usage.",
		promptSnippet: "Delegate a task only when the user or an applicable skill requests a subagent",
		promptGuidelines: [
			"Start a subagent process only when the user explicitly requests one or an applicable skill instructs you to use one.",
			"Otherwise, complete the task in the current process.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "Task, role, and restrictions for the subagent" }),
			skills: Type.Optional(Type.Array(Type.String(), {
				description: "Absolute paths to startup SKILL.md files. Also include each path and instructions to read it in task.",
			})),
		}),
		execute: (_id, params, signal, onUpdate, ctx) => runSubagent(ctx.cwd, params.task, params.skills ?? [], signal, onUpdate),
		renderCall(args, theme) {
			const task = args.task ?? "";
			const preview = task.length > 60 ? `${task.slice(0, 60)}...` : task;
			const skills = args.skills?.length ? theme.fg("accent", ` +${args.skills.length} skills`) : "";
			return new Text(theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("dim", preview) + skills, 0, 0);
		},
		renderResult(result, options, theme, context) {
			const output = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
			const details = result.details as SubagentDetails | undefined;
			const model = details?.model ? `Model: ${details.model} · ` : "";
			const usage = result.usage ?? details?.usage;
			const tokens = !usage && !options.isPartial ? "Tokens: unavailable" : formatUsage(usage);
			const failed = context.isError || result.isError;
			const status = options.isPartial ? "" : theme.fg(failed ? "error" : "success", failed ? "✗ Failed\n" : "✓ Result\n");
			return new Text(`${status}${theme.fg("muted", model + tokens)}\n${output}`, 0, 0);
		},
	});
}
