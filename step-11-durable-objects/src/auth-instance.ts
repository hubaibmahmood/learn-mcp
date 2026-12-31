import { env } from "cloudflare:workers";
import { type Auth, createAuth } from "./auth";

// Built once, the first time it is needed (env isn't read until then). It keeps no per-request data: users and
// sessions live in D1. index.ts uses it for sign-in, and the company tools use its database adapter.
let auth: Auth | undefined;
export const getAuth = (): Auth => (auth ??= createAuth(env));

// The few adapter calls the company tools need, typed by hand (the same trick as CompanyApi in auth.ts).
type Where = { field: string; value: string | number | boolean | null; operator?: "eq" | "ne" };
export type CompanyAdapter = {
	create(args: { model: string; data: Record<string, unknown> }): Promise<Record<string, any>>;
	findOne(args: { model: string; where: Where[] }): Promise<Record<string, any> | null>;
	findMany(args: { model: string; where?: Where[]; limit?: number }): Promise<Record<string, any>[]>;
	update(args: { model: string; where: Where[]; update: Record<string, unknown> }): Promise<unknown>;
	delete(args: { model: string; where: Where[] }): Promise<void>;
};
export const getAdapter = async (): Promise<CompanyAdapter> => (await getAuth().$context).adapter as unknown as CompanyAdapter;
