/** Older runners choose their own random local port, so they must run serially. */
export function retainedConcurrency(requested: number | undefined, preflightLocalPort: unknown): number {
	return typeof preflightLocalPort === "function" ? requested ?? 2 : 1;
}

type Admission = { stopAdmission?: boolean };

/** Run retained measurements in input order with a bounded number of active workers.
 * A cleanup failure stops new work while already admitted tasks settle.
 * The results preserve input order, with empty slots for tasks never admitted.
 */
export async function runRetainedTasks<Item, Result>(
	items: readonly Item[],
	concurrency: number,
	task: (item: Item, index: number, workerIndex: number) => (Result & Admission) | Promise<Result & Admission>,
): Promise<{ results: (Result | undefined)[]; stopAdmission: boolean }> {
	const limit = Math.min(items.length, Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : 1);
	const results = new Array<Result | undefined>(items.length);
	let next = 0;
	let stopAdmission = false;
	let firstRejection: { error: unknown } | undefined;
	const worker = async (workerIndex: number) => {
		while (!stopAdmission && next < items.length) {
			const index = next++;
			try {
				const result = await task(items[index]!, index, workerIndex);
				results[index] = result;
				if (result.stopAdmission === true) stopAdmission = true;
			} catch (error) {
				firstRejection ??= { error };
				stopAdmission = true;
			}
		}
	};

	await Promise.all(Array.from({ length: limit }, (_, index) => worker(index)));
	if (firstRejection) throw firstRejection.error;
	return { results, stopAdmission };
}
