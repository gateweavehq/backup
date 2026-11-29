import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { testerFor } from "../src/restore-test";

it("rolls back restore rows written before and after an awaited R2 read", async () => {
	await env.VAULT.put("restore-transaction-probe", "second row");
	const stub = testerFor(env, "restore-transaction-probe");
	await runInDurableObject(stub, async (_, state) => {
		const sql = state.storage.sql;
		sql.exec("CREATE TABLE probe (value TEXT NOT NULL)");
		const stop = new Error("Roll back the test transaction.");
		await expect(
			state.storage.transaction(async () => {
				sql.exec("INSERT INTO probe (value) VALUES ('first row')");
				const object = await env.VAULT.get("restore-transaction-probe");
				if (!object) throw new Error("Test object missing.");
				sql.exec("INSERT INTO probe (value) VALUES (?)", await object.text());
				expect(sql.exec("SELECT value FROM probe ORDER BY rowid").toArray()).toEqual([
					{ value: "first row" },
					{ value: "second row" },
				]);
				throw stop;
			}),
		).rejects.toBe(stop);
		expect(sql.exec("SELECT value FROM probe").toArray()).toEqual([]);
	});
});
