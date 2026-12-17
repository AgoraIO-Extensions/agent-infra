import { readFileSync } from "node:fs";

export function readHistoricalOrdinaryReadbackRecords() {
	return JSON.parse(
		readFileSync(process.env.BASELINE_TEST_REDEMPTION_RECORDS, "utf8"),
	);
}
