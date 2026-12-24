import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	evaluateAudit,
	fromBunAudit,
	runBunAudit,
	validatePolicy,
} from "./check-dependency-audit.mjs";

function auditEntry({
	id = 1,
	module = "example",
	severity = "high",
	version = "1.0.0",
	dev = false,
	paths = ["app>example"],
} = {}) {
	return {
		id,
		module_name: module,
		severity,
		title: `${module} advisory`,
		url: `https://github.com/advisories/GHSA-test-${id}`,
		findings: [{ version, dev, paths }],
	};
}

function policyEntry(advisory, overrides = {}) {
	return {
		id: advisory.id,
		module: advisory.module_name,
		ghsa: advisory.url.split("/").pop(),
		findings: advisory.findings.map((finding) => ({ ...finding, paths: [...finding.paths] })),
		reason: "tested acceptance",
		revisitWhen: "tested upstream fix",
		...overrides,
	};
}

function auditOf(advisories) {
	const counts = Object.fromEntries(
		["critical", "high", "moderate", "low", "info"].map((severity) => [severity, 0]),
	);
	for (const advisory of advisories) {
		if (Object.hasOwn(counts, advisory.severity)) counts[advisory.severity] += 1;
	}
	return {
		advisories: Object.fromEntries(advisories.map((advisory) => [String(advisory.id), advisory])),
		metadata: { vulnerabilities: counts },
	};
}

test("accepts high advisories only when id, module, version, dev flag and paths match exactly", () => {
	const advisory = auditEntry();
	const result = evaluateAudit(auditOf([advisory]), {
		version: 1,
		acceptedHighAdvisories: [policyEntry(advisory)],
	});
	assert.deepEqual(result.errors, []);
	assert.equal(result.acceptedHighCount, 1);
	assert.deepEqual(result.acceptedHigh, ["GHSA-test-1 (1, example)"]);
	assert.equal(result.counts.high, 1);
});

test("path order does not affect the exact dependency shape", () => {
	const advisory = auditEntry({ paths: ["b>example", "a>example"] });
	const accepted = policyEntry(advisory);
	accepted.findings[0].paths.reverse();
	const result = evaluateAudit(auditOf([advisory]), {
		version: 1,
		acceptedHighAdvisories: [accepted],
	});
	assert.deepEqual(result.errors, []);
});

function multiFindingAdvisory() {
	const advisory = auditEntry();
	advisory.findings = [
		{ version: "2.0.0", dev: true, paths: ["tools>example", "dev>example"] },
		{ version: "1.0.0", dev: false, paths: ["shared>example", "app>example"] },
	];
	return advisory;
}

test("accepts multiple findings with mixed dev flags independent of finding and path order", () => {
	const advisory = multiFindingAdvisory();
	const accepted = policyEntry(advisory);
	accepted.findings.reverse();
	accepted.findings[0].paths.reverse();
	const result = evaluateAudit(auditOf([advisory]), {
		version: 1,
		acceptedHighAdvisories: [accepted],
	});
	assert.deepEqual(result.errors, []);
	assert.equal(result.acceptedHighCount, 1);
});

test("rejects a multi-finding advisory when one mixed dev flag changes", () => {
	const advisory = multiFindingAdvisory();
	const accepted = policyEntry(advisory);
	accepted.findings.find((finding) => finding.version === "2.0.0").dev = false;
	const result = evaluateAudit(auditOf([advisory]), {
		version: 1,
		acceptedHighAdvisories: [accepted],
	});
	assert.ok(result.errors.some((error) => error.includes("changed dependency shape")));
	assert.ok(result.errors.some((error) => error.includes("2.0.0 dev")));
});

test("rejects a critical advisory even when a high-acceptance entry exists for it", () => {
	const advisory = auditEntry({ severity: "critical" });
	const result = evaluateAudit(auditOf([advisory]), {
		version: 1,
		acceptedHighAdvisories: [policyEntry(advisory)],
	});
	assert.ok(result.errors.some((error) => error.includes("critical advisory is never accepted")));
});

test("rejects an unlisted high advisory", () => {
	const result = evaluateAudit(auditOf([auditEntry()]), { version: 1, acceptedHighAdvisories: [] });
	assert.deepEqual(result.errors, ["unaccepted high advisory: GHSA-test-1 (1, example)"]);
});

for (const [name, mutate] of Object.entries({
	"a new dependency path": (accepted) => {
		accepted.findings[0].paths.pop();
	},
	"a changed version": (accepted) => {
		accepted.findings[0].version = "1.0.1";
	},
	"a changed dev flag": (accepted) => {
		accepted.findings[0].dev = true;
	},
})) {
	test(`rejects an accepted advisory after ${name}`, () => {
		const advisory = auditEntry({ paths: ["a>example", "b>example"] });
		const accepted = policyEntry(advisory);
		mutate(accepted);
		const result = evaluateAudit(auditOf([advisory]), {
			version: 1,
			acceptedHighAdvisories: [accepted],
		});
		assert.ok(result.errors.some((error) => error.includes("changed dependency shape")));
	});
}

test("rejects audit JSON without an advisories object", () => {
	const result = evaluateAudit({}, { version: 1, acceptedHighAdvisories: [] });
	assert.ok(result.errors.some((error) => error.includes("must contain advisories")));
});

test("rejects a pnpm error response instead of reading it as zero findings", () => {
	const result = evaluateAudit(
		{ error: { code: "ERR_PNPM_AUDIT_BAD_RESPONSE", message: "registry unavailable" } },
		{ version: 1, acceptedHighAdvisories: [] },
	);
	assert.ok(result.errors.some((error) => error.includes("must contain advisories")));
});

test("rejects audit JSON without vulnerability metadata", () => {
	const audit = auditOf([]);
	delete audit.metadata;
	const result = evaluateAudit(audit, { version: 1, acceptedHighAdvisories: [] });
	assert.ok(result.errors.some((error) => error.includes("must contain vulnerability metadata")));
});

test("rejects a mismatch between advisory entries and vulnerability metadata", () => {
	const audit = auditOf([auditEntry({ severity: "moderate" })]);
	audit.metadata.vulnerabilities.moderate = 0;
	const result = evaluateAudit(audit, { version: 1, acceptedHighAdvisories: [] });
	assert.ok(
		result.errors.some((error) =>
			error.includes("audit metadata mismatch for moderate: metadata 0, advisories 1"),
		),
	);
});

test("rejects an advisory entry that is not an object", () => {
	const audit = auditOf([]);
	audit.advisories = { 1: null, 2: "high" };
	const result = evaluateAudit(audit, { version: 1, acceptedHighAdvisories: [] });
	assert.ok(result.errors.some((error) => error.includes("advisory 1 is not an object")));
	assert.ok(result.errors.some((error) => error.includes("advisory 2 is not an object")));
});

test("rejects a severity that is not a string", () => {
	const audit = auditOf([]);
	audit.advisories = { 1: auditEntry({ severity: ["critical"] }) };
	audit.metadata.vulnerabilities.critical = 1;
	const result = evaluateAudit(audit, { version: 1, acceptedHighAdvisories: [] });
	assert.ok(result.errors.some((error) => error.includes("unknown advisory severity critical")));
});

test("rejects an unknown advisory severity", () => {
	const result = evaluateAudit(auditOf([auditEntry({ severity: "unexpected" })]), {
		version: 1,
		acceptedHighAdvisories: [],
	});
	assert.ok(result.errors.some((error) => error.includes("unknown advisory severity unexpected")));
});

test("rejects a stale acceptance when the advisory disappears", () => {
	const advisory = auditEntry();
	const result = evaluateAudit(auditOf([]), {
		version: 1,
		acceptedHighAdvisories: [policyEntry(advisory)],
	});
	assert.deepEqual(result.errors, ["stale accepted high advisory in policy: 1:example"]);
});

test("does not gate moderate or low advisories", () => {
	const result = evaluateAudit(
		auditOf([auditEntry({ id: 2, severity: "moderate" }), auditEntry({ id: 3, severity: "low" })]),
		{ version: 1, acceptedHighAdvisories: [] },
	);
	assert.deepEqual(result.errors, []);
	assert.equal(result.counts.moderate, 1);
	assert.equal(result.counts.low, 1);
});

test("rejects duplicate accepted advisory keys", () => {
	const advisory = auditEntry();
	const entry = policyEntry(advisory);
	assert.ok(
		validatePolicy({ version: 1, acceptedHighAdvisories: [entry, entry] }).some((error) =>
			error.includes("duplicates"),
		),
	);
});

test("parses audit JSON when Bun exits nonzero for findings", async () => {
	const exec = async () => {
		throw Object.assign(new Error("exit code 1"), {
			code: 1,
			stdout: JSON.stringify({ example: [{ id: 1, severity: "moderate" }] }),
		});
	};
	const audit = await runBunAudit({ exec });
	assert.equal(audit.advisories[1].module_name, "example");
	assert.equal(audit.metadata.vulnerabilities.moderate, 1);
});

test("uses the running package manager without a shell for the audit subprocess", async () => {
	const exec = async (command, args, options) => {
		assert.equal(command, "bun");
		assert.deepEqual(args, ["audit", "--json"]);
		assert.equal(options.shell, undefined);
		return { stdout: "{}" };
	};
	assert.deepEqual(await runBunAudit({ exec }), auditOf([]));
});

test("fails closed on invalid or incomplete registry responses", async () => {
	const item = { id: 1, severity: "low" };
	for (const raw of [
		null,
		[],
		{ error: "offline" },
		{ a: [] },
		{ a: [null] },
		{ a: [{ id: 1, severity: "unknown" }] },
		{ a: [item, item] },
	]) {
		assert.throws(() => fromBunAudit(raw));
	}
	for (const [code, stdout] of [
		[1, "{}"],
		[1, "offline"],
		[2, JSON.stringify({ a: [item] })],
	]) {
		const exec = async () => {
			throw Object.assign(new Error("audit failed"), { code, stdout });
		};
		await assert.rejects(runBunAudit({ exec }));
	}
});

test("a registry id alone never authorizes a high or critical finding", () => {
	const high = auditEntry();
	const critical = auditEntry({ id: 2, severity: "critical" });
	const report = fromBunAudit({ example: [high, critical] });
	const result = evaluateAudit(report, { version: 1, acceptedHighAdvisories: [policyEntry(high)] });
	assert.equal(result.acceptedHighCount, 0);
	assert.ok(result.errors.some((error) => error.includes("must have findings")));
	assert.ok(result.errors.some((error) => error.includes("critical advisory")));
});

test("the checked-in policy is structurally valid and exact", () => {
	const policy = JSON.parse(
		readFileSync(new URL("./dependency-audit-policy.json", import.meta.url), "utf8"),
	);
	assert.deepEqual(validatePolicy(policy), []);
});
