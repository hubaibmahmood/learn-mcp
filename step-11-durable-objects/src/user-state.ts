import { DurableObject, exports } from "cloudflare:workers";
import { tenantObjectName, type Tenant } from "./tenant";

// One object per signed-in user in one company. It holds that user's draft order and the times of their recent writes.
// Its storage is private: no other object can read it.
//
// Every method below reads, decides and writes with no `await` in between (only the alarm is set afterwards, and a
// storage call lets no other request in), so the runtime cannot run another call for this user in the middle. That is what stops two calls from overwriting each other's lines.

export type DraftLine = { product: string; quantity: number };
export type Draft = {
	customer: string | null;
	items: DraftLine[];
	// Set while submit_draft is saving the order. "unknown" means the save may or may not have happened.
	submission?: { id: string; startedAt: number; unknown: boolean };
	// When the draft last changed. The alarm clears a draft that stays unchanged for DRAFT_TTL_MS after this.
	touchedAt?: number;
};
export type DraftView = { customer: string | null; items: DraftLine[]; status: "open" | "submitting" | "unknown" };
export type DraftResult<T> = { ok: true; value: T } | { ok: false; message: string };

// A save that has not reported back after this long is treated as "unknown": the request that started it is gone.
export const SUBMIT_TIMEOUT_MS = 2 * 60 * 1000;

// A draft that nobody changes for this long is cleared by the object's alarm.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// The write limit, over a sliding window: any 60 seconds hold at most this many write calls.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60 * 1000;

export type WriteSlot = { ok: true } | { ok: false; limit: number; retryAfterSeconds: number };

const BUSY = "This draft is being submitted right now. Wait a moment, then call view_draft.";
const UNKNOWN =
	"An earlier submit of this draft did not confirm, so the order may already exist. Check list_orders first. " +
	"Then call clear_draft, and add the lines again only if the order is not there.";

export class UserState extends DurableObject<Env> {
	/** Counts one write call, or refuses it. A refused call is not counted, so retrying doesn't push the wait back. */
	takeWriteSlot(): WriteSlot {
		const now = Date.now();
		const recent = (this.ctx.storage.kv.get<number[]>("writes") ?? []).filter((at) => now - at < WRITE_WINDOW_MS);
		if (recent.length >= WRITE_LIMIT) {
			return { ok: false, limit: WRITE_LIMIT, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + WRITE_WINDOW_MS - now) / 1000)) };
		}
		this.ctx.storage.kv.put("writes", [...recent, now]);
		return { ok: true };
	}

	viewDraft(): DraftView {
		const draft = this.read();
		return { customer: draft.customer, items: draft.items, status: statusOf(draft) };
	}

	/** Adds lines to the draft. The same product (whatever the capitals) adds to its line. All or nothing. */
	async addToDraft(customer: string | undefined, items: DraftLine[], limits: { maxItems: number; maxQuantity: number }): Promise<DraftResult<{ draft: DraftView; changes: string[] }>> {
		const draft = this.read();
		const blocked = blockedBy(draft);
		if (blocked) return { ok: false, message: blocked };
		if (customer && draft.customer && customer.toLowerCase() !== draft.customer.toLowerCase()) {
			return { ok: false, message: `The draft is for "${draft.customer}". Submit it or call clear_draft before starting one for "${customer}".` };
		}
		const lines = draft.items.map((line) => ({ ...line }));
		const changes: string[] = [];
		for (const { product, quantity } of items) {
			const line = lines.find((l) => l.product.toLowerCase() === product.toLowerCase());
			const before = line?.quantity ?? 0;
			const after = before + quantity;
			if (after > limits.maxQuantity) return { ok: false, message: `${product} would be ${after}, and a line holds at most ${limits.maxQuantity}. Nothing was changed.` };
			if (line) line.quantity = after;
			else lines.push({ product, quantity });
			changes.push(before ? `${line!.product}: now ${after} (was ${before}, added ${quantity})` : `${product}: ${quantity}`);
		}
		if (lines.length > limits.maxItems) return { ok: false, message: `A draft holds at most ${limits.maxItems} products. Nothing was changed.` };
		const next: Draft = { customer: draft.customer ?? customer ?? null, items: lines };
		await this.save(next);
		return { ok: true, value: { draft: { customer: next.customer, items: next.items, status: "open" }, changes } };
	}

	/** Throws the draft away. Refused only while it is being saved. */
	async clearDraft(): Promise<DraftResult<{ hadLines: number }>> {
		const draft = this.read();
		if (statusOf(draft) === "submitting") return { ok: false, message: BUSY };
		await this.remove();
		return { ok: true, value: { hadLines: draft.items.length } };
	}

	/** Checks the draft is complete and marks it as being saved, in one step, so a second submit is refused. */
	async beginSubmit(): Promise<DraftResult<{ id: string; customer: string; items: DraftLine[] }>> {
		const draft = this.read();
		const blocked = blockedBy(draft);
		if (blocked) return { ok: false, message: blocked };
		if (draft.items.length === 0) return { ok: false, message: "The draft has no products. Add some with add_to_draft first." };
		if (!draft.customer) return { ok: false, message: "The draft has no customer. Set one with add_to_draft (customer), then submit again." };
		const id = crypto.randomUUID();
		await this.save({ ...draft, submission: { id, startedAt: Date.now(), unknown: false } });
		return { ok: true, value: { id, customer: draft.customer, items: draft.items } };
	}

	/** How the save ended. "saved" clears the draft, "not_saved" reopens it, "unknown" keeps it locked. */
	async finishSubmit(id: string, outcome: "saved" | "not_saved" | "unknown"): Promise<void> {
		const draft = this.read();
		if (draft.submission?.id !== id) return;
		if (outcome === "saved") await this.remove();
		else if (outcome === "not_saved") await this.save({ customer: draft.customer, items: draft.items });
		else await this.save({ ...draft, submission: { ...draft.submission, unknown: true } });
	}

	/**
	 * Clears a draft left unchanged for DRAFT_TTL_MS. It may run more than once, or early, so it checks the draft's own
	 * time and does nothing (but set the alarm again) when the draft is newer than that.
	 */
	async alarm(): Promise<void> {
		const draft = this.ctx.storage.kv.get<Draft>("draft");
		if (!draft) return;
		const expiresAt = (draft.touchedAt ?? 0) + DRAFT_TTL_MS;
		if (Date.now() >= expiresAt) this.ctx.storage.kv.delete("draft");
		else await this.ctx.storage.setAlarm(expiresAt);
	}

	// Every change to the draft goes through these two, so the alarm always matches the draft.
	private async save(draft: Draft): Promise<void> {
		const touchedAt = Date.now();
		this.ctx.storage.kv.put("draft", { ...draft, touchedAt } satisfies Draft);
		await this.ctx.storage.setAlarm(touchedAt + DRAFT_TTL_MS);
	}

	private async remove(): Promise<void> {
		this.ctx.storage.kv.delete("draft");
		await this.ctx.storage.deleteAlarm();
	}

	private read(): Draft {
		return this.ctx.storage.kv.get<Draft>("draft") ?? { customer: null, items: [] };
	}
}

function statusOf(draft: Draft): DraftView["status"] {
	if (!draft.submission) return "open";
	return draft.submission.unknown || Date.now() - draft.submission.startedAt > SUBMIT_TIMEOUT_MS ? "unknown" : "submitting";
}

function blockedBy(draft: Draft): string | null {
	const status = statusOf(draft);
	return status === "open" ? null : status === "submitting" ? BUSY : UNKNOWN;
}

/** The object's name, `org:<orgId>:user:<userId>`. */
export function userStateName(ctx: Pick<Tenant, "orgId" | "userId">): string {
	return tenantObjectName(ctx, "user", ctx.userId);
}

/**
 * The signed-in user's own object. Pass only the tenant that resolveTenant built from the verified token:
 * never an id that came from a tool argument, or a caller could name someone else and reach their draft.
 */
export function userStateFor(ctx: Pick<Tenant, "orgId" | "userId">) {
	// `exports` holds this Worker's own classes. It is not typed by class here, so name the class.
	const namespace = (exports as unknown as { UserState: DurableObjectNamespace<UserState> }).UserState;
	return namespace.getByName(userStateName(ctx));
}
