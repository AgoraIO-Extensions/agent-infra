import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	cliStagingFixture,
	pinStagingFixture,
} from "./production-baseline-staging-fixture.mjs";

export function readHistoricalOrdinaryReadbackRecords() {
	const path = process.env.BASELINE_TEST_REDEMPTION_RECORDS;
	const records = JSON.parse(readFileSync(path, "utf8"));
	const audit = JSON.parse(
		readFileSync(join(dirname(path), "cloud-audit.json"), "utf8"),
	);
	const staging = cliStagingFixture(audit.events);
	pinStagingFixture(staging.approval);
	return { ...records, staging: staging.records };
}
