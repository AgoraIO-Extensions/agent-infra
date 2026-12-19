import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	additionalHistoricalAcceptance as publishedAcceptance,
	originalHistory as publishedHistory,
	originalApplyScopes as publishedScopes,
} from "../../deploy/release/production-baseline-published-artifacts.ts";

export { originalListUpdatedAt } from "../../deploy/release/production-baseline-published-artifacts.ts";

const pins = JSON.parse(
	readFileSync(process.env.BASELINE_TEST_HISTORICAL_PINS, "utf8"),
);

function synthetic(value) {
	const replacement = pins[value];
	assert(typeof replacement === "string", "missing synthetic archive identity");
	return replacement;
}

export const originalHistory = publishedHistory.map((entry) => {
	const [run, command, conclusion, start, end, planJob, applyJob, plan, apply] =
		entry;
	return [
		run,
		command,
		conclusion,
		start,
		end,
		planJob,
		applyJob,
		[plan[0], synthetic(plan[1])],
		...(apply ? [[apply[0], synthetic(apply[1])]] : []),
	];
});

const acceptance = [...publishedAcceptance.attempt];
acceptance[7] = [acceptance[7][0], synthetic(acceptance[7][1])];
export const additionalHistoricalAcceptance = {
	...publishedAcceptance,
	attempt: acceptance,
};

export const originalApplyScopes = new Map(
	[...publishedScopes].map(([run, scopes]) => [
		run,
		scopes.map(([name, id, digest]) => [
			synthetic(name),
			id,
			synthetic(digest),
		]),
	]),
);
