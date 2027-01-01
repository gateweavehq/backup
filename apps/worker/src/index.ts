import { WorkerEntrypoint } from "cloudflare:workers";
import { checkBackups } from "./alerts";
import { jobsHealth } from "./health";

export { RestoreTest } from "./restore-test";
export { BackupWorkflow } from "./workflow";

/**
 * `GET /health/jobs` for a service binding in the same account (`"entrypoint": "JobHealth"`). It is
 * on no public address: a Worker bound to it decides who sees the answer.
 */
export class JobHealth extends WorkerEntrypoint<Env> {
	override async fetch(request: Request) {
		const { pathname } = new URL(request.url);
		const reads = request.method === "GET" || request.method === "HEAD";
		if (!reads || pathname !== "/health/jobs") return new Response("Not found", { status: 404 });
		return jobsHealth(this.env, Date.now());
	}
}

/**
 * Backups run on the Workflow's schedule, or by hand with `wrangler workflows trigger`. The Worker
 * has no public address and no page; `JobHealth` above is for a service binding. Its own cron is the
 * daily check that the backups happened, and that their alerts went out.
 */
export default {
	async fetch() {
		return new Response("Not found", { status: 404 });
	},
	async scheduled(controller, env) {
		await checkBackups(env, controller.scheduledTime);
	},
} satisfies ExportedHandler<Env>;
