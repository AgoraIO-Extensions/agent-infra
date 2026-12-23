import { reply, selectCustodian } from "./pilot-custodian.mjs";

selectCustodian((request) => {
	if (request.action !== "reserved") return [];
	return [
		reply(request, `pv1-${"7".repeat(32)}`, {
			sequence: 0,
			sha256: "e".repeat(64),
		}),
	];
});
