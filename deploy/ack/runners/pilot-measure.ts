import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotWindow, currentPilotEvidence } from "../pilot-current.ts";
import { checkPilotBinding, pilotDigest, pilotMaxBytes, pilotRepositorySha256 } from "../pilot-version.ts";
import { controlClient, controlRoot, journalName, uuid } from "./pilot-control.ts";
import { checkedHistory } from "./pilot-custody.ts";
import { installationRepository } from "./installation-repository.ts";
import { createOnce } from "./pilot-registration.ts";
import { measurePilotInput } from "./pilot-version-source.ts";
import type { PilotPlan } from "./pilot-version-check.ts";

// No application, final plan digest, expected package or write capability is
// required to calculate. The reservation binds the inventory before reading Git.
export function measure(operation:string) {
	assert(uuid.test(operation));
	const io = controlClient();
	const {role,config} = io;
	assert(role === "writer" || role === "custodian");
	io.isolation();
	const input = () => readPilotAuthority(operation+".inventory.json",controlRoot);
	const original = input();
	const {root,directory} = original;
	const plan: Omit<PilotPlan,"sha256"|"scopeSha256"> = original.plan;
	const {installer,helmMain,capacityBytes,files,aliasTargets,references,namespaceUid,notBefore,expires} = plan;
	const binding = checkPilotBinding(plan.binding);
	const {version,installationId:installation} = binding;
	const fixed = {binding,installer,operation,helmMain,capacityBytes,files,aliasTargets,references,namespaceUid,notBefore,expires};
	assert(isDeepStrictEqual(plan,fixed) && installer === config.subjects.writer && installation === config.installation &&
		binding.clusterUid === config.clusterUid && namespaceUid === config.namespaceUid && namespaceUid !== binding.namespaceUid &&
		Number.isSafeInteger(capacityBytes) && capacityBytes > 0 && capacityBytes <= pilotMaxBytes);
	const dir = lstatSync(directory);
	assert(dir.isDirectory() && realpathSync(directory) === directory && dir.uid === process.getuid?.() &&
		(dir.mode & 0o7777) === 0o700 && directory !== dirname(root) && !directory.startsWith(dirname(root)+"/") &&
		!directory.startsWith(realpathSync(process.cwd())+"/") && directory !== realpathSync(process.cwd()));
	const inventory = pilotDigest(JSON.stringify(fixed));
	const witness = checkedHistory(io.read(journalName)).location.tip;
	const current = () => {
		assert(isDeepStrictEqual(original,input()));
		currentPilotEvidence("calculate",operation,version,witness,{inventory});
		checkPilotWindow(notBefore,expires);
	};
	current();
	const repository = installationRepository(root);
	assert(pilotRepositorySha256(repository.repository) === binding.repositorySha256);
	const result = measurePilotInput(root,binding,helmMain,files,aliasTargets,references,capacityBytes);
	const {sha256,scopeSha256} = result;
	const planSha256 = pilotDigest(JSON.stringify({...fixed,sha256,scopeSha256}));
	repository.requireUnchanged();
	current();
	createOnce(join(directory,operation+"."+role+".measured.json"), JSON.stringify({
		operation,version,installation,subject:config.subjects[role],witness,inventory,...result,planSha256,
	}));
}

if (import.meta.main) {
	try {
		assert(process.argv.length === 3 && !process.execArgv.length);
		measure(process.argv[2]!);
		console.info("PILOT_MEASURED_NO_AUTHORIZATION");
	} catch { console.error("PILOT_MEASUREMENT_UNCONFIRMED"); process.exitCode=1; }
}
