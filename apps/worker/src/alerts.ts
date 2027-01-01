import { toBase64Url } from "@gateweave/backup-core";
import { type AlertItem, type AlertMessage, renderHtml, renderText, when } from "./alert-message";
import {
	alertSent,
	claimAlert,
	markAlertFailed,
	markAlertSent,
	newestRun,
	noteAlertWent,
	recordAlert,
	releaseAlert,
	unsentAlerts,
} from "./catalog";
import { ConfigError, parseSources } from "./sources";
import { reportLate } from "./track";
import type { SourceResult } from "./workflow";

/**
 * An alert: docs/architecture.md, "Alerts". Each one is written to the catalog under its key
 * first, so it goes out once however often a step is tried, then sent by email and to a webhook,
 * whichever are set up. Its text names sources, snapshots and steps, never data, like the
 * catalog's errors.
 */
export interface Alert {
	/** What makes it once: `run:<instance>` or `late:<day>`. */
	key: string;
	subject: string;
	text: string;
	/** The same, for email. Alerts kept before it existed have none. */
	html?: string;
}

/** Where alerts go, from ALERT_FROM and ALERT_TO, and ALERT_WEBHOOK_URL with its secret. */
export interface Destinations {
	email?: { binding: SendEmail; from: string | EmailAddress; to: string[] };
	webhook?: { url: string; secret: Uint8Array<ArrayBuffer> };
}

/** The settings alerts read: all of them may be left out. */
export interface AlertSettings {
	ALERT_FROM?: string;
	ALERT_TO?: string;
	ALERT_WEBHOOK_URL?: string;
	ALERT_WEBHOOK_SECRET?: string;
	EMAIL?: SendEmail;
}

/** A mistake in the alert settings. Retrying doesn't fix it. */
export class AlertConfigError extends Error {
	override name = "AlertConfigError";
}

/** Another sender holds the alert's claim: it sends it, or a later try does once the claim ran out. */
export class AlertBusyError extends Error {
	override name = "AlertBusyError";
}

/** How long a sender keeps an alert to itself. */
const SEND_LEASE_MS = 60_000;
/** Well inside the claim, so a webhook that never answers doesn't outlive it. */
const SEND_TIMEOUT_MS = 10_000;

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** A sender written as `Name <address>` or as a bare address. */
function parseSender(value: string): string | EmailAddress {
	const named = /^(.*?)\s*<([^<>]+)>$/.exec(value);
	const email = (named?.[2] ?? value).trim();
	if (!ADDRESS.test(email)) throw new AlertConfigError("ALERT_FROM isn't an email address.");
	const name = named?.[1]?.trim().replace(/^"(.*)"$/, "$1");
	return name ? { name, email } : email;
}

/** Where alerts go. Nowhere is allowed; a setting that is there but wrong is refused. */
export function destinationsOf(env: AlertSettings): Destinations {
	const destinations: Destinations = {};
	const from = env.ALERT_FROM?.trim() ?? "";
	const to = (env.ALERT_TO ?? "")
		.split(",")
		.map((address) => address.trim())
		.filter((address) => address !== "");
	if (from !== "" || to.length > 0) {
		if (from === "" || to.length === 0) {
			throw new AlertConfigError("Email alerts need both ALERT_FROM and ALERT_TO.");
		}
		if (!to.every((address) => ADDRESS.test(address))) {
			throw new AlertConfigError("ALERT_TO must be email addresses, separated by commas.");
		}
		if (!env.EMAIL) throw new AlertConfigError("Email alerts need the EMAIL binding.");
		destinations.email = { binding: env.EMAIL, from: parseSender(from), to };
	}
	const url = env.ALERT_WEBHOOK_URL?.trim() ?? "";
	if (url !== "") {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new AlertConfigError("ALERT_WEBHOOK_URL isn't a URL.");
		}
		if (parsed.protocol !== "https:") {
			throw new AlertConfigError("ALERT_WEBHOOK_URL must be https.");
		}
		destinations.webhook = { url: parsed.href, secret: webhookSecret(env.ALERT_WEBHOOK_SECRET) };
	}
	return destinations;
}

/** What a run and the daily check say when alerts are set up to go nowhere. */
export const NO_DESTINATION =
	"No alert destination is set, so failed backups, failed restore tests and late backups are kept only in the catalog's alert table. Set ALERT_FROM and ALERT_TO, or ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET: docs/deploy.md, Alerts.";

/**
 * The warning for alerts that have nowhere to go, or undefined when they have somewhere. A setting
 * that is there but wrong is not this: sending refuses it, and the catalog keeps why.
 */
export function nowhereWarning(env: AlertSettings): string | undefined {
	let destinations: Destinations;
	try {
		destinations = destinationsOf(env);
	} catch {
		return undefined;
	}
	return destinations.email || destinations.webhook ? undefined : NO_DESTINATION;
}

/** The webhook's signing secret, as Standard Webhooks writes one: base64, `whsec_` or not. */
function webhookSecret(value: string | undefined): Uint8Array<ArrayBuffer> {
	const text = (value ?? "").trim().replace(/^whsec_/, "");
	let bytes = new Uint8Array(0);
	try {
		bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
	} catch {
		// Not base64: refused below with the rest.
	}
	if (bytes.length < 24) {
		throw new AlertConfigError(
			"ALERT_WEBHOOK_SECRET must be at least 24 random bytes in base64, with or without whsec_.",
		);
	}
	return bytes;
}

/**
 * Sends an alert everywhere it is set up to go that it hasn't reached yet (`before`), and says all
 * the places it has gone. `note` is told after each send. A destination that fails throws, naming it
 * and Email Service's error code or the webhook's status, never an address.
 */
export async function deliver(
	alert: Alert,
	destinations: Destinations,
	at: Date,
	send: typeof fetch = fetch,
	before: readonly string[] = [],
	note: (went: string[]) => Promise<void> = async () => {},
): Promise<string[]> {
	const went = [...before];
	if (destinations.email && !went.includes("email")) {
		const { binding, from, to } = destinations.email;
		try {
			const { subject, text, html } = alert;
			await binding.send({ from, to, subject, text, ...(html ? { html } : {}) });
		} catch (error) {
			throw new Error(`The alert email wasn't sent: ${codeOf(error)}.`);
		}
		went.push("email");
		await note([...went]);
	}
	if (destinations.webhook && !went.includes("webhook")) {
		const request = await signedRequest(alert, destinations.webhook, at);
		const response = await send(request, {
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		}).catch(() => undefined);
		if (!response?.ok) {
			throw new Error(`The alert webhook answered ${response ? response.status : "nothing"}.`);
		}
		went.push("webhook");
		await note([...went]);
	}
	return went;
}

/**
 * The webhook's request, signed as Standard Webhooks signs one (standardwebhooks.com): an
 * HMAC-SHA256 of `<id>.<timestamp>.<body>` under the secret, in `webhook-signature` as `v1,<base64>`.
 * The id is the same each time an alert is sent, so a receiver can drop a second copy.
 */
async function signedRequest(
	alert: Alert,
	webhook: { url: string; secret: Uint8Array<ArrayBuffer> },
	at: Date,
): Promise<Request> {
	const timestamp = Math.floor(at.getTime() / 1000);
	const body = JSON.stringify({
		type: "backup.alert",
		timestamp: at.toISOString(),
		data: { key: alert.key, subject: alert.subject, text: alert.text },
	});
	const id = `msg_${toBase64Url(new TextEncoder().encode(alert.key))}`;
	const key = await crypto.subtle.importKey(
		"raw",
		webhook.secret,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
	return new Request(webhook.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"webhook-id": id,
			"webhook-timestamp": String(timestamp),
			"webhook-signature": `v1,${btoa(String.fromCharCode(...mac))}`,
		},
		body,
	});
}

/** Email Service's code for what went wrong, such as `E_RECIPIENT_SUPPRESSED`, never its message. */
function codeOf(error: unknown): string {
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
	return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "no error code";
}

/**
 * Sends an alert the catalog holds, unless it went already, and notes where it went. It is claimed
 * first, so one sender at a time has it: AlertBusyError when another does. Safe to repeat: a
 * destination noted as reached is left out. Only one that got it just before the note was written
 * gets it twice.
 */
export async function sendAlert(
	env: Env,
	alert: Alert,
	now: () => number = Date.now,
	send: typeof fetch = fetch,
): Promise<string[]> {
	const at = now();
	const until = at + SEND_LEASE_MS;
	const claim = await claimAlert(env.CATALOG, alert.key, at, until);
	if (!claim) {
		if (await alertSent(env.CATALOG, alert.key)) return [];
		throw new AlertBusyError("The alert is being sent by another try.");
	}
	try {
		const went = await deliver(
			alert,
			destinationsOf(env),
			new Date(now()),
			send,
			claim.went,
			(soFar) => noteAlertWent(env.CATALOG, alert.key, soFar),
		);
		await markAlertSent(env.CATALOG, alert.key, went, now());
		return went;
	} catch (error) {
		await releaseAlert(env.CATALOG, alert.key, until);
		throw error;
	}
}

/** An alert as it is sent: its message as text and as HTML. */
function compose(key: string, message: AlertMessage, suffix = ""): Alert {
	const subject = `Gateweave Backup: ${message.heading.charAt(0).toLowerCase()}${message.heading.slice(1)}${suffix}`;
	return { key, subject, text: renderText(message), html: renderHtml(message, subject) };
}

/** The alert for a SOURCES setting neither the run nor the daily check can read. */
export function sourcesConfigAlert(key: string, error: string, meta: string): Alert {
	return compose(key, {
		tone: "bad",
		heading: "the backup settings can't be read",
		meta,
		items: [
			{
				source: "settings",
				label: "Bad setting",
				tone: "bad",
				detail: "No backup can start, and lateness can't be checked, until SOURCES is fixed.",
				error,
			},
		],
		more: {
			text: "Fix SOURCES in the Worker's variables, then deploy again. Earlier alerts are retried meanwhile.",
		},
	});
}

/** The alert for a run with a failure or warning, or that asked for one. */
export function runAlert(
	instance: string,
	results: SourceResult[],
	asked: boolean,
	at: Date,
): Alert {
	const failed = results.filter((r) => r.status === "failed").map((r) => r.source);
	const untested = results.filter((r) => r.test === "failed").map((r) => r.source);
	const uncopied = results.filter((r) => r.copy === "failed").map((r) => r.source);
	const problems = [
		...(failed.length > 0 ? [`the backup of ${list(failed)} failed`] : []),
		...(untested.length > 0 ? [`the restore test of ${list(untested)} failed`] : []),
		...(uncopied.length > 0 ? [`the copy of ${list(uncopied)} outside Cloudflare failed`] : []),
	];
	const items = results.map((r): AlertItem => {
		const { source, consistencyWarning } = r;
		const withWarning = (detail: string): string => {
			if (!consistencyWarning) return detail;
			const affected =
				consistencyWarning.kind === "d1"
					? "this database"
					: `${consistencyWarning.affectedObjects} Durable ${consistencyWarning.affectedObjects === 1 ? "Object" : "Objects"}`;
			return `${detail} Point-in-time consistency was not verified for ${affected}.`;
		};
		if (r.status === "failed") {
			const detail = withWarning("The backup failed. The snapshots made before it stay.");
			return { source, label: "Failed", tone: "bad", detail, ...(r.error && { error: r.error }) };
		}
		const snapshot = `Snapshot ${r.snapshot ?? ""}`;
		if (r.test === "failed") {
			const detail = withWarning(
				`${snapshot} was made, but restoring it failed. The snapshot stays.`,
			);
			return {
				source,
				label: "Test failed",
				tone: "bad",
				detail,
				...(r.testError && { error: r.testError }),
			};
		}
		const tested = r.test === "passed" ? ", restored and counted by a restore test" : "";
		if (r.copy === "failed") {
			const detail = withWarning(
				`${snapshot} was made${tested}, but copying it outside Cloudflare failed. It is in the vault.`,
			);
			return {
				source,
				label: "Copy failed",
				tone: "bad",
				detail,
				...(r.copyError && { error: r.copyError }),
			};
		}
		const copied = r.copy === "ok" ? `${tested ? "," : ""} and copied outside Cloudflare` : "";
		return {
			source,
			label: "Backed up",
			tone: "good",
			detail: withWarning(`${snapshot}${tested}${copied}.`),
		};
	});
	const warned = results.some((r) => r.consistencyWarning);
	const testAlert = asked && problems.length === 0 && !warned;
	const heading =
		problems.length > 0
			? problems.join(", and ")
			: warned
				? "point-in-time consistency was not verified"
				: "every backup was made";
	const message: AlertMessage = {
		tone: problems.length > 0 ? "bad" : warned ? "late" : "good",
		heading: `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`,
		meta: `${testAlert ? "Test alert" : "Backup run"} · ${when(at)}`,
		items,
		more: {
			text: `The catalog's ${results.some((r) => r.copy) ? "run, restore_test and copy" : "run and restore_test"} tables have the details, under this run's id:`,
			code: instance,
		},
	};
	return compose(`run:${instance}`, message, testAlert ? " (a test alert)" : "");
}

const HOUR_MS = 60 * 60 * 1000;

/** A nightly backup that hasn't started for this long didn't happen. */
const LATE_MS = 26 * HOUR_MS;

/**
 * A run still going after this long has stopped somewhere without saying so. Only a source's newest
 * run counts: an older one left "running" by a run that was cut off is past, once a newer one ran.
 */
const STUCK_MS = 5 * HOUR_MS;

interface SourceLateness {
	source: string;
	late: boolean;
	label: string;
	detail: string;
}

/** How each source stands for the daily check, with the words its alert and Track signal use. */
async function sourceLateness(env: Env, now: number): Promise<SourceLateness[]> {
	const states: SourceLateness[] = [];
	for (const { name: source } of parseSources(env.SOURCES)) {
		const run = await newestRun(env.CATALOG, source);
		if (!run) {
			states.push({
				source,
				late: true,
				label: "Never ran",
				detail: "No backup has started yet.",
			});
			continue;
		}
		const started = when(run.startedAt);
		if (run.status === "running" && run.startedAt < now - STUCK_MS) {
			states.push({
				source,
				late: true,
				label: "Stuck",
				detail: `The backup that started ${started} hasn't ended.`,
			});
		} else if (run.startedAt < now - LATE_MS) {
			states.push({
				source,
				late: true,
				label: "Late",
				detail: `No backup has started since ${started}.`,
			});
		} else {
			states.push({
				source,
				late: false,
				label: "On time",
				detail: `Last started ${started}.`,
			});
		}
	}
	return states;
}

/**
 * The alert for backups that didn't happen: a source whose newest run started over LATE_MS ago,
 * or that has none, or whose newest run has been going for over STUCK_MS. A run that fails sends
 * its own alert; this catches the runs that never got that far. It lists the sources on time too.
 * Undefined when every source is on time.
 */
export async function lateAlert(env: Env, now: number): Promise<Alert | undefined> {
	return alertForLateness(await sourceLateness(env, now), now);
}

function alertForLateness(states: SourceLateness[], now: number): Alert | undefined {
	const late = states.filter(({ late: isLate }) => isLate).map(({ source }) => source);
	if (late.length === 0) return undefined;
	const items = states.map(({ source, label, detail }) => ({
		source,
		label,
		tone: label === "On time" ? ("good" as const) : ("late" as const),
		detail,
	}));
	const day = new Date(now).toISOString().slice(0, 10);
	return compose(`late:${day}`, {
		tone: "late",
		heading:
			late.length === 1
				? `The backup of ${late[0]} is late`
				: `The backups of ${list(late)} are late`,
		meta: `Daily check · ${when(now)}`,
		items,
		more: {
			text: "The nightly run didn't start, or stopped part way. The Workflow's instances say which:",
			code: "npx wrangler workflows instances list gateweave-backup",
		},
	});
}

/** How long the daily check keeps trying an alert that didn't go. */
const RETRY_MS = 3 * 24 * HOUR_MS;

/**
 * The daily check, from the Worker's cron: alerts when backups are late, and sends again the
 * alerts of the last few days that didn't go, such as one a setting kept back that is now fixed.
 * Throws when one doesn't go, so the cron's run shows as failed.
 */
export async function checkBackups(env: Env, now: number, send: typeof fetch = fetch) {
	let states: SourceLateness[] = [];
	let late: Alert | undefined;
	let configError: ConfigError | undefined;
	try {
		states = await sourceLateness(env, now);
		late = alertForLateness(states, now);
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		configError = error;
		const day = new Date(now).toISOString().slice(0, 10);
		late = sourcesConfigAlert(
			`late:${day}`,
			`SOURCES can't be read: ${error.message}`,
			`Daily check · ${when(now)}`,
		);
	}
	if (late) await recordAlert(env.CATALOG, late, now);
	const due = await unsentAlerts(env.CATALOG, now - RETRY_MS);
	const errors: string[] = [];
	let busy = 0;
	for (const alert of due) {
		try {
			await sendAlert(env, alert, () => now, send);
		} catch (error) {
			// A run is sending it just now. If that fails, it is still unsent tomorrow.
			if (error instanceof AlertBusyError) {
				busy += 1;
				continue;
			}
			const message = error instanceof Error ? error.message : String(error);
			await markAlertFailed(env.CATALOG, alert.key, message);
			errors.push(`${alert.key}: ${message}`);
		}
	}
	try {
		await reportLate(env, states);
	} catch {
		// Reporting is beside the check. A row that was queued stays unsent for the next one.
	}
	if (errors.length > 0) throw new Error(`Alerts weren't sent. ${errors.join(" ")}`);
	if (configError) throw configError;
	const warning = nowhereWarning(env);
	if (warning) console.warn(warning);
	return { late: late !== undefined, sent: due.length - busy, ...(warning && { warning }) };
}

function list(names: string[]): string {
	if (names.length < 2) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
