import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { useDeliveryOwner, witnessDelivery } from "./pilot-delivery-owner.mjs";

const dir = process.env.HOME;
const file = join(dir, "service.json");
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
useDeliveryOwner(read);
const open = fs.openSync;
fs.openSync = (path, ...args) => {
	if (path === "/synthetic-authority/witness.json") {
		const state = read();
		const tip = witnessDelivery(state, join(dir, "records"));
		fs.writeFileSync(
			join(dir, "independent", "witness.json"),
			JSON.stringify(tip),
		);
		fs.writeFileSync(file, JSON.stringify(state));
	}
	return open(path, ...args);
};
syncBuiltinESMExports();
