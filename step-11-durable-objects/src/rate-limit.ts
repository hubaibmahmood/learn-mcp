import type { McpServer } from "@modelcontextprotocol/server";
import { getTenant, type ToolContext } from "./tenant";
import { userStateFor } from "./user-state";

// The write limit: at most WRITE_LIMIT calls to write tools per user per minute, counted in the user's own Durable Object
// (src/user-state.ts). The limit is applied where tools are registered, so a write tool added later is limited too.

/** The refusal for this call, or null when it may go ahead (and has been counted). */
async function refuseOverLimit(ctx: ToolContext) {
	let slot;
	try {
		slot = await userStateFor(getTenant(ctx)).takeWriteSlot();
	} catch (error) {
		// Fail closed: a write we can't count is a write we don't make.
		console.error("write limit check failed:", error instanceof Error ? error.name : "unknown error");
		return { isError: true as const, content: [{ type: "text" as const, text: "The server could not check your rate limit, so nothing was done. Try again in a moment." }] };
	}
	if (slot.ok) return null;
	return {
		isError: true as const,
		content: [{ type: "text" as const, text: `Rate limit: at most ${slot.limit} changes a minute. Nothing was done. Try again in ${slot.retryAfterSeconds} seconds. Reading tools still work.` }],
	};
}

type Register = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: (...args: unknown[]) => unknown) => unknown;

/** Call before any tool is registered. Every tool not marked readOnlyHint: true checks the limit before it runs. */
export function limitWriteTools(server: McpServer): void {
	const register = (server.registerTool as unknown as Register).bind(server);
	const limited: Register = (name, config, handler) => {
		if (config.annotations?.readOnlyHint === true) return register(name, config, handler);
		// The tool context is always the handler's last argument.
		return register(name, config, async (...args) => (await refuseOverLimit(args.at(-1) as ToolContext)) ?? handler(...args));
	};
	server.registerTool = limited as unknown as McpServer["registerTool"];
}
