import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Tool names, descriptions and schemas are prompts: the model reads them to decide
// which tool to call, so they say plainly what each tool does and when to use it.

const greetInput = z.object({
	name: z.string().min(1).max(100).describe("The name of the person to greet, for example 'Amina'."),
});

const getTimeInput = z.object({
	timezone: z
		.string()
		.max(64)
		.optional()
		.describe("An IANA time zone name such as 'Asia/Karachi' or 'America/New_York'. Defaults to UTC."),
});

const isValidTimeZone = (tz: string): boolean => {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
};

export function registerTools(server: McpServer): void {
	server.registerTool(
		"greet",
		{
			title: "Greet someone",
			description:
				"Return a friendly greeting for a person by name. Use this when the user asks to greet, welcome or say hello to someone.",
			inputSchema: greetInput,
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Welcome to Stockroom.`;
			return { content: [{ type: "text", text: greeting }], structuredContent: { greeting } };
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get the current time",
			description:
				"Return the current date and time in an IANA time zone (UTC if none is given). Use this when the user asks what time or date it is, for example 'what time is it in Lahore?' (use Asia/Karachi).",
			inputSchema: getTimeInput,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ timezone }) => {
			const tz = timezone ?? "UTC";
			if (!isValidTimeZone(tz)) {
				// A clear, recoverable error: the model can read it and retry with a valid zone.
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Unknown time zone '${tz}'. Use an IANA name such as 'Asia/Karachi' or 'Europe/London'.`,
						},
					],
				};
			}
			const now = new Date();
			const time = new Intl.DateTimeFormat("en-GB", {
				timeZone: tz,
				dateStyle: "full",
				timeStyle: "long",
			}).format(now);
			return {
				content: [{ type: "text", text: `It is ${time} in ${tz}.` }],
				structuredContent: { timezone: tz, time, iso: now.toISOString() },
			};
		},
	);
}
