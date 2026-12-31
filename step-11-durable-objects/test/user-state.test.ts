import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userStateFor, userStateName } from "../src/user-state";

describe("each user's object is named by the verified company and user ids", () => {
	const inHarbor = { orgId: "org_harbor", userId: "user_1" };
	const inSummit = { orgId: "org_summit", userId: "user_1" };

	it("names it org:<orgId>:user:<userId>", () => {
		expect(userStateName(inHarbor)).toBe("org:org_harbor:user:user_1");
	});

	it("never shares an object between two companies, even for the same user id", async () => {
		const harbor = userStateFor(inHarbor);
		const summit = userStateFor(inSummit);
		expect(harbor.id.toString()).not.toBe(summit.id.toString());

		await runInDurableObject(harbor, (_object, state) => state.storage.put("draft", "harbor only"));
		expect(await runInDurableObject(summit, (_object, state) => state.storage.get("draft"))).toBeUndefined();
		// The same company and user reach the same object again, so the draft is still there.
		expect(await runInDurableObject(userStateFor(inHarbor), (_object, state) => state.storage.get("draft"))).toBe("harbor only");
	});

	it("gives two users of one company their own objects", () => {
		const other = { orgId: "org_harbor", userId: "user_2" };
		expect(userStateFor(inHarbor).id.toString()).not.toBe(userStateFor(other).id.toString());
	});

	it("refuses an id that could forge another name", () => {
		expect(() => userStateName({ orgId: "org_harbor", userId: "x:org:org_summit" })).toThrow();
	});
});
