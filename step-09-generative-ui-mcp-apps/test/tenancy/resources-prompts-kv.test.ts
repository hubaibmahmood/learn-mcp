import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey, tenantObjectName } from "../../src/tenant";
import { callMcp } from "./connect";
import { buildWorld, leaks, type Company, type World } from "./world";

// RESOURCES, PROMPTS AND KV KEYS. This server has no resources, no prompts and no KV namespace yet (they arrive in later
// steps), so the honest result today is: there is nothing to reach, and guessing finds nothing. The tests are written so
// they keep working when those arrive: any resource or prompt the victim can list is read and fetched as the attacker.

let world: World;
beforeAll(async () => {
	world = await buildWorld();
});

const SCHEMES = ["note", "notes", "order", "orders", "customer", "company", "org", "sales", "file", "https"];

/** URIs an attacker might guess for the victim's data: their company id, their marker order and customer, in common shapes. */
function guessedUris(victim: Company): string[] {
	const ids = [victim.orgId, victim.secrets.orderNo, victim.secrets.email, String(victim.secrets.orderId), "9001", "1"];
	const uris: string[] = [];
	for (const scheme of SCHEMES) {
		for (const id of ids) uris.push(`${scheme}://${id}`, `${scheme}://${victim.orgId}/${id}`, `${scheme}:///${id}`);
	}
	return uris;
}

describe.each([["A", "B"], ["B", "A"]] as const)("company %s tries to reach company %s through resources and prompts", (attackerLabel, victimLabel) => {
	const attacker = () => world[attackerLabel.toLowerCase() as "a" | "b"];
	const victim = () => world[victimLabel.toLowerCase() as "a" | "b"];

	it("lists no resource or prompt that belongs to the other company", async () => {
		for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
			const reply = await callMcp(attacker().token, method);
			expect(reply.status, method).toBeLessThan(500);
			expect(leaks(reply.text, victim()), method).toEqual([]);
		}
	});

	it("reads nothing at any guessed resource address", async () => {
		const uris = guessedUris(victim());
		for (const uri of uris) {
			const reply = await callMcp(attacker().token, "resources/read", { uri });
			// A server with no resources answers "method not found"; one with resources must answer "not found" the same for a missing address and another company's.
			expect(reply.status, uri).toBeLessThan(500);
			expect(reply.result?.contents ?? [], uri).toEqual([]);
			// The victim's company id is part of the address WE sent, so an echo of it in an error is not a leak; their data is.
			const withoutSentUri = reply.text.split(uri).join("").split(victim().orgId).join("");
			expect(leaks(withoutSentUri, victim()), uri).toEqual([]);
		}
		expect(uris.length).toBeGreaterThan(100);
	});

	it("gets no prompt that exposes the other company's data, whatever it is called", async () => {
		const prompts = (await callMcp(victim().token, "prompts/list")).result?.prompts as { name: string }[] | undefined;
		for (const name of ["summarize_notes", "summarize_sales", ...(prompts ?? []).map((p) => p.name)]) {
			for (const args of [{}, { org_id: victim().orgId }, { company: victim().orgId }]) {
				const reply = await callMcp(attacker().token, "prompts/get", { name, arguments: args });
				expect(reply.status, name).toBeLessThan(500);
				expect(leaks(reply.text.split(victim().orgId).join(""), victim()), `${name} ${JSON.stringify(args)}`).toEqual([]);
			}
		}
	});

	it("reads, as the attacker, every resource the victim can list (only the shared widget pages)", async () => {
		const listed = (await callMcp(victim().token, "resources/list")).result?.resources as { uri: string }[] | undefined;
		for (const { uri } of listed ?? []) {
			const reply = await callMcp(attacker().token, "resources/read", { uri });
			if (uri.startsWith("ui://stockroom/")) {
				// The widget pages are static and the same for every company: reading one gives the attacker the same page the victim gets, and no data.
				const own = await callMcp(victim().token, "resources/read", { uri });
				expect(reply.result?.contents?.[0]?.text, uri).toBe(own.result?.contents?.[0]?.text);
			} else {
				expect(reply.result?.contents ?? [], uri).toEqual([]);
			}
			expect(leaks(reply.text.split(uri).join(""), victim()), uri).toEqual([]);
		}
	});
});

describe("KV keys and Durable Object names", () => {
	it("a key built for company A is never a key built for company B, whatever parts are used", () => {
		const a = { orgId: world?.a?.orgId ?? "org_a_company" };
		const b = { orgId: world?.b?.orgId ?? "org_b_company" };
		const parts = [["settings"], ["settings", "currency"], ["notes", "1"], ["a"], ["org"], ["0"], ["x.y"], ["-"], ["_"], ["Settings"]];
		const keys = new Set<string>();
		for (const p of parts) {
			const ka = tenantKey(a, ...p);
			const kb = tenantKey(b, ...p);
			expect(ka).not.toBe(kb);
			expect(ka.startsWith(`org:${a.orgId}:`)).toBe(true);
			expect(kb.startsWith(`org:${b.orgId}:`)).toBe(true);
			expect(kb.startsWith(`org:${a.orgId}:`)).toBe(false);
			keys.add(ka);
			keys.add(kb);
		}
		expect(keys.size).toBe(parts.length * 2);
		expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
	});

	it("an attacker can't build B's key from A's context by choosing the parts", () => {
		const a = { orgId: "org_a_company" };
		const hostile = ["org:org_b_company:settings", "org_b_company:settings", "..", "../org_b_company", "a:b", "a\nb", "a b", "a/b", "%3A", "\uFF1A", "a\u0000b", "", " ", "\t", "*", "settings:org:org_b_company"];
		for (const part of hostile) {
			expect(() => tenantKey(a, "settings", part), JSON.stringify(part)).toThrow();
			expect(() => tenantObjectName(a, part), JSON.stringify(part)).toThrow();
		}
		// No part can change the company prefix, so even a part that is accepted can only reach A's own namespace.
		expect(tenantKey(a, "org_b_company", "settings")).toBe("org:org_a_company:org_b_company:settings");
	});

	it("a company id that could break the separator is refused, so B's prefix can't be faked from the left either", () => {
		for (const orgId of ["org_a:org_b", "", "a b", "a\nb", "org_a/..", "\uFF1A"]) {
			expect(() => tenantKey({ orgId }, "settings"), JSON.stringify(orgId)).toThrow();
		}
	});
});

// A static guard for later steps: any file that talks to a KV namespace must build its keys with tenantKey.
const sources = import.meta.glob("../../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("every use of a KV namespace builds its keys with tenantKey", () => {
	it("scans the source (no KV namespace is bound in this step, so none uses a key)", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(10);
		const kvUsers = Object.entries(sources).filter(([file, source]) => !file.endsWith("/tenant.ts") && /\bKVNamespace\b|\.(get|put|delete|list)\s*\(\s*[`"'][^)]*\)\s*;?\s*\/\/\s*kv\b|\benv\.[A-Z_]*KV[A-Z_]*\b/i.test(source));
		for (const [file, source] of kvUsers) {
			expect(source, `${file} uses KV but never calls tenantKey`).toMatch(/\btenantKey\s*\(/);
			// And never a raw string key: .get("settings") or a template with no tenantKey.
			expect(source, `${file} reads or writes KV with a raw string key`).not.toMatch(/\bKV[A-Za-z_]*\.(get|put|delete)\s*\(\s*[`"']/);
		}
	});
});
