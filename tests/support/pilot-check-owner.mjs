import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reply, selectCustodian } from "./pilot-custodian.mjs";

selectCustodian((request) => {
	const owner = JSON.parse(
		readFileSync(join(process.env.HOME, "outside"), "utf8"),
	);
	if (
		owner.operation !== request.operation ||
		!["verify", "status"].includes(request.action)
	)
		return [];
	return [
		reply(
			request,
			owner.version,
			owner.witness,
			request.action === "verify" ? owner.records : {},
			{ decision: owner.decision },
		),
	];
});
