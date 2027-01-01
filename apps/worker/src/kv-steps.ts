import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import {
	deriveKeys,
	fromBase64Url,
	fromUtf8,
	open,
	parseMasterKey,
	type RepositoryKeys,
	seal,
	toBase64Url,
	utf8,
} from "@gateweave/backup-core";

export function kvStepKeys(masterKey: string): Promise<RepositoryKeys> {
	return deriveKeys(parseMasterKey(masterKey), utf8("gateweave-backup kv workflow steps v1"));
}

const label = (run: string, step: string) => `kv-step:${run}:${step}`;

export async function sealKvStep(
	keys: RepositoryKeys,
	run: string,
	step: string,
	result: unknown,
): Promise<string> {
	return toBase64Url(await seal(keys, label(run, step), utf8(JSON.stringify(result))));
}

/** Workflows persists its step's result. Seal key names and metadata before returning them. */
export async function kvStep<T>(
	step: WorkflowStep,
	keys: RepositoryKeys,
	run: string,
	name: string,
	config: WorkflowStepConfig,
	work: () => Promise<T>,
): Promise<T> {
	const encoded: unknown = await step.do(name, config, async () =>
		sealKvStep(keys, run, name, await work()),
	);
	// A run under way during an update finishes: a result kept before this step was sealed is read as it
	// is. A sealed one is always a string, and no step's own answer is.
	if (typeof encoded !== "string") return encoded as T;
	const bytes = await open(keys, label(run, name), fromBase64Url(encoded));
	return JSON.parse(fromUtf8(bytes)) as T;
}
