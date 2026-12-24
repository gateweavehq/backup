import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const severityOrder = ["critical", "high", "moderate", "low", "info"];

function keyOf(id, module) {
	return `${id}:${module}`;
}

function sortedStrings(values, label) {
	if (
		!Array.isArray(values) ||
		values.length === 0 ||
		values.some((value) => typeof value !== "string" || value.length === 0)
	) {
		throw new Error(`${label} must be a non-empty string array`);
	}
	return [...new Set(values)].sort();
}

function normalizeFindings(findings, label) {
	if (!Array.isArray(findings) || findings.length === 0)
		throw new Error(`${label} must have findings`);
	return findings
		.map((finding, index) => {
			if (!finding || typeof finding !== "object")
				throw new Error(`${label} finding ${index + 1} must be an object`);
			if (typeof finding.version !== "string" || finding.version.length === 0)
				throw new Error(`${label} finding ${index + 1} needs a version`);
			if (typeof finding.dev !== "boolean")
				throw new Error(`${label} finding ${index + 1} needs a boolean dev flag`);
			return {
				version: finding.version,
				dev: finding.dev,
				paths: sortedStrings(finding.paths, `${label} finding ${index + 1} paths`),
			};
		})
		.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

export function validatePolicy(policy) {
	const errors = [];
	if (
		!policy ||
		typeof policy !== "object" ||
		policy.version !== 1 ||
		!Array.isArray(policy.acceptedHighAdvisories)
	) {
		return ["dependency audit policy must be version 1 with acceptedHighAdvisories"];
	}
	const seen = new Set();
	for (const [index, entry] of policy.acceptedHighAdvisories.entries()) {
		const label = `policy entry ${index + 1}`;
		if (!entry || typeof entry !== "object") {
			errors.push(`${label} must be an object`);
			continue;
		}
		if (
			!Number.isSafeInteger(entry.id) ||
			typeof entry.module !== "string" ||
			entry.module.length === 0
		) {
			errors.push(`${label} needs a numeric advisory id and module`);
			continue;
		}
		const key = keyOf(entry.id, entry.module);
		if (seen.has(key)) errors.push(`${label} duplicates accepted advisory ${key}`);
		seen.add(key);
		for (const field of ["reason", "revisitWhen"]) {
			if (typeof entry[field] !== "string" || entry[field].length === 0)
				errors.push(`${label} needs ${field}`);
		}
		try {
			normalizeFindings(entry.findings, label);
		} catch (error) {
			errors.push(error.message);
		}
	}
	return errors;
}

function advisoryLabel(advisory) {
	const ghsa =
		typeof advisory.url === "string" ? advisory.url.split("/").pop() : "unknown advisory";
	return `${ghsa} (${advisory.id}, ${advisory.module_name})`;
}

function shapeSummary(shape) {
	return shape
		.map(
			(finding) =>
				`${finding.version} ${finding.dev ? "dev" : "runtime"} [${finding.paths.join(", ")}]`,
		)
		.join("; ");
}

export function evaluateAudit(audit, policy) {
	const errors = validatePolicy(policy);
	if (!audit?.advisories || typeof audit.advisories !== "object" || Array.isArray(audit.advisories))
		errors.push("audit report must contain advisories");
	const advisories = [];
	for (const [key, advisory] of Object.entries(audit?.advisories ?? {})) {
		if (advisory && typeof advisory === "object" && !Array.isArray(advisory)) {
			advisories.push(advisory);
		} else {
			errors.push(`audit advisory ${key} is not an object`);
		}
	}
	const counts = Object.fromEntries(severityOrder.map((severity) => [severity, 0]));
	for (const advisory of advisories) {
		if (typeof advisory.severity === "string" && Object.hasOwn(counts, advisory.severity)) {
			counts[advisory.severity] += 1;
		} else {
			errors.push(`unknown advisory severity ${advisory.severity}: ${advisoryLabel(advisory)}`);
		}
	}

	const metadataCounts = audit?.metadata?.vulnerabilities;
	if (!metadataCounts || typeof metadataCounts !== "object" || Array.isArray(metadataCounts)) {
		errors.push("audit report must contain vulnerability metadata");
	} else {
		for (const severity of severityOrder) {
			if (metadataCounts[severity] !== counts[severity])
				errors.push(
					`audit metadata mismatch for ${severity}: metadata ${metadataCounts[severity]}, advisories ${counts[severity]}`,
				);
		}
	}

	for (const advisory of advisories.filter((item) => item.severity === "critical")) {
		errors.push(`critical advisory is never accepted: ${advisoryLabel(advisory)}`);
	}

	const accepted = new Map();
	if (Array.isArray(policy?.acceptedHighAdvisories)) {
		for (const entry of policy.acceptedHighAdvisories) {
			if (Number.isSafeInteger(entry?.id) && typeof entry?.module === "string")
				accepted.set(keyOf(entry.id, entry.module), entry);
		}
	}

	const consumed = new Set();
	const acceptedHigh = [];
	for (const advisory of advisories.filter((item) => item.severity === "high")) {
		const key = keyOf(advisory.id, advisory.module_name);
		const entry = accepted.get(key);
		if (!entry) {
			errors.push(`unaccepted high advisory: ${advisoryLabel(advisory)}`);
			continue;
		}
		consumed.add(key);
		let actualShape;
		let expectedShape;
		try {
			actualShape = normalizeFindings(advisory.findings, `audit advisory ${key}`);
			expectedShape = normalizeFindings(entry.findings, `policy entry ${key}`);
		} catch (error) {
			errors.push(error.message);
			continue;
		}
		if (JSON.stringify(actualShape) !== JSON.stringify(expectedShape)) {
			errors.push(
				`accepted high advisory changed dependency shape: ${advisoryLabel(advisory)}\n` +
					`  expected: ${shapeSummary(expectedShape)}\n` +
					`  actual:   ${shapeSummary(actualShape)}`,
			);
		} else {
			acceptedHigh.push(advisoryLabel(advisory));
		}
	}

	for (const key of accepted.keys()) {
		if (!consumed.has(key)) errors.push(`stale accepted high advisory in policy: ${key}`);
	}

	return { errors, counts, acceptedHighCount: acceptedHigh.length, acceptedHigh };
}

// Bun reports the registry's bulk response, keyed by package. It does not report
// dependency paths. Never infer them from the policy or accept a high by id alone.
export function fromBunAudit(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Expected a Bun audit response keyed by package");
	}
	const advisories = {};
	const counts = Object.fromEntries(severityOrder.map((severity) => [severity, 0]));
	for (const [name, entries] of Object.entries(raw)) {
		if (!name || !Array.isArray(entries) || !entries.length) {
			throw new Error("Invalid package in Bun audit response");
		}
		for (const entry of entries) {
			if (
				!Number.isSafeInteger(entry?.id) ||
				typeof entry.severity !== "string" ||
				!Object.hasOwn(counts, entry.severity) ||
				Object.hasOwn(advisories, entry.id)
			)
				throw new Error("Invalid or duplicate advisory in Bun audit response");
			counts[entry.severity] += 1;
			advisories[entry.id] = {
				id: entry.id,
				severity: entry.severity,
				module_name: name,
				url: entry.url,
			};
		}
	}
	return { advisories, metadata: { vulnerabilities: counts } };
}

export async function runBunAudit({ cwd = process.cwd(), exec = execFileAsync } = {}) {
	const options = { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
	let stdout;
	let nonzero = false;
	try {
		({ stdout } = await exec("bun", ["audit", "--json"], options));
	} catch (error) {
		// A failing audit can still carry findings. A tool failure cannot mean clean.
		if (error.code !== 1 || typeof error.stdout !== "string") throw error;
		nonzero = true;
		stdout = error.stdout;
	}
	const report = fromBunAudit(JSON.parse(stdout));
	if (nonzero && Object.keys(report.advisories).length === 0) {
		throw new Error("Bun audit failed without returning any findings");
	}
	return report;
}

export async function checkDependencyAudit({ cwd = process.cwd(), policyPath, exec } = {}) {
	const policyUrl = policyPath ?? new URL("./dependency-audit-policy.json", import.meta.url);
	const policy = JSON.parse(await readFile(policyUrl, "utf8"));
	const audit = await runBunAudit({ cwd, exec });
	return evaluateAudit(audit, policy);
}

async function main() {
	const result = await checkDependencyAudit();
	if (result.errors.length > 0) {
		for (const error of result.errors) console.error(`dependency audit error: ${error}`);
		process.exitCode = 1;
		return;
	}
	console.log(
		`Dependency audit passed: ${result.counts.critical} critical; ` +
			`${result.acceptedHighCount} high advisories match the exact accepted policy; ` +
			`${result.counts.moderate} moderate and ${result.counts.low} low advisories are reported but not gated.`,
	);
	for (const advisory of result.acceptedHigh) console.log(`accepted high: ${advisory}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
