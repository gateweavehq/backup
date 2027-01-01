/**
 * Runs `work` on each item, at most `limit` at a time, and hands the results on in the items'
 * order. After a failure nothing new starts; what is running is waited for and handed on, and then
 * the first failure in the items' order is thrown.
 */
export async function inOrder<I, T>(
	items: Iterable<I>,
	limit: number,
	work: (item: I) => Promise<T>,
	each: (value: T, item: I) => void,
): Promise<void> {
	const source = items[Symbol.iterator]();
	const running: { item: I; done: Promise<PromiseSettledResult<T>> }[] = [];
	let stopped = false;
	const fill = () => {
		while (!stopped && running.length < limit) {
			const next = source.next();
			if (next.done) return;
			const done = work(next.value).then(
				(value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
				(reason: unknown): PromiseSettledResult<T> => {
					stopped = true;
					return { status: "rejected", reason };
				},
			);
			running.push({ item: next.value, done });
		}
	};
	let failure: PromiseRejectedResult | undefined;
	fill();
	for (let head = running.shift(); head; head = running.shift()) {
		const result = await head.done;
		if (result.status === "fulfilled") each(result.value, head.item);
		else failure ??= result;
		fill();
	}
	if (failure) throw failure.reason;
}
