/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrationStatements } from "./helpers";
import { signUp } from "./tenancy/connect";

const files = import.meta.glob("../migrations/0003_name_personal_companies.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const sql = Object.values(files)[0]!;

// An old company, as sign-in used to make it, is renamed after its admin; others are left alone; running it twice changes nothing.
describe("migration 0003: name the old personal companies", () => {
	it("renames only companies still called 'Personal company'", async () => {
		for (const statement of migrationStatements) await env.DB.prepare(statement).run();
		const ann = await signUp("ann.old@example.com");
		await env.DB.prepare('UPDATE "organization" SET "name" = ? WHERE "id" = ?').bind("Personal company", ann.personalOrgId).run();
		const bea = await signUp("bea.old@example.com");
		await env.DB.prepare('UPDATE "organization" SET "name" = ? WHERE "id" = ?').bind("Acme Ltd", bea.personalOrgId).run();
		const name = async (id: string) => (await env.DB.prepare('SELECT "name" FROM "organization" WHERE "id" = ?').bind(id).first<{ name: string }>())!.name;

		await env.DB.prepare(sql).run();
		expect(await name(ann.personalOrgId)).toBe("ann.old's company");
		expect(await name(bea.personalOrgId)).toBe("Acme Ltd");
		await env.DB.prepare(sql).run();
		expect(await name(ann.personalOrgId)).toBe("ann.old's company");
	});
});
