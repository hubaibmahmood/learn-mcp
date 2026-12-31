import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, userStateFor, type Draft } from "../src/user-state";

// The alarm that clears a draft nobody has changed for 24 hours.
let people = 0;
const state = () => userStateFor({ orgId: "org_alarm", userId: `user_alarm_${++people}` });
type State = ReturnType<typeof state>;
const limits = { maxItems: 20, maxQuantity: 10_000 };
const add = (object: State) => object.addToDraft("a@example.com", [{ product: "Mouse", quantity: 1 }], limits);
const alarmAt = (object: State) => runInDurableObject(object, (_o, s) => s.storage.getAlarm());
const lines = async (object: State) => (await object.viewDraft()).items.length;
// Pretends the draft was last changed `ms` earlier.
const age = (object: State, ms: number) =>
	runInDurableObject(object, (_o, s) => {
		const draft = s.storage.kv.get<Draft>("draft")!;
		s.storage.kv.put("draft", { ...draft, touchedAt: draft.touchedAt! - ms });
	});

describe("the draft's alarm", () => {
	it("is set 24 hours ahead, and moves on with each change", async () => {
		const object = state();
		const before = Date.now();
		await add(object);
		const first = (await alarmAt(object))!;
		expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
		await new Promise((done) => setTimeout(done, 20));
		await add(object);
		expect((await alarmAt(object))!).toBeGreaterThan(first);
	});

	it("clears a draft left untouched for 24 hours, and is harmless if it runs again", async () => {
		const object = state();
		await add(object);
		await age(object, DRAFT_TTL_MS + 1);
		expect(await runDurableObjectAlarm(object)).toBe(true);
		expect(await lines(object)).toBe(0);
		await runInDurableObject(object, (o) => o.alarm());
		expect(await lines(object)).toBe(0);
	});

	it("keeps a newer draft if it fires early, and sets itself again", async () => {
		const object = state();
		await add(object);
		await age(object, DRAFT_TTL_MS - 60_000);
		await runDurableObjectAlarm(object);
		expect(await lines(object)).toBe(1);
		expect((await alarmAt(object))!).toBeLessThanOrEqual(Date.now() + 60_000);
	});

	it("is removed when the draft is cleared or saved as an order", async () => {
		const cleared = state();
		await add(cleared);
		await cleared.clearDraft();
		expect(await alarmAt(cleared)).toBeNull();

		const submitted = state();
		await add(submitted);
		const begun = await submitted.beginSubmit();
		if (!begun.ok) throw new Error(begun.message);
		await submitted.finishSubmit(begun.value.id, "saved");
		expect(await alarmAt(submitted)).toBeNull();
	});
});
