import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAsyncFunction } from "node:util/types";
import { p3Application, p3Deadline, p3Declaration, p3SequenceRequest } from "./preview-p3-sequence.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const api = `https://api.github.com/repos/${repository}`;
const path = ".github/p3-remaining-6045.json";
export const interruptedPath = ".github/p3-measurement-6045.json";
export const measurementPath = ".github/p3-next-measurement-6045.json";
export const firstSubmitPath = ".github/p3-first-submit-6045.json";
// Historical #6181. A hosted checkout has its squash in the main chain;
// it need not have the (different) original PR commit. This tree, PR and
// Gate identify the sealed measurement, never a new dispatch.
const measured = Object.freeze({
	pr: 6181, base: "d9398cdebe9604dd261b4523387702c3802538e9",
	reviewedHead: "f1fcbb61aae8f1501b0be1d455b3d65b2935df82",
	merge: "0a905be3136871a78e735b236cd98471e159cca1",
	tree: "2f9126a31da9f0e6c9416b6d3e33a98b91091d52",
	gateId: 162067441387, completedAt: Date.parse("2026-12-28T22:00:31Z"), mergedAt: Date.parse("2026-12-28T22:06:41Z"),
});
const reservation = Object.freeze({ purpose: "6045-p3-first-submit", measurement: measured.merge,
	reservedAt: 1798500626183, evidence: 8167967873 });
const authorization = Buffer.from(JSON.stringify(reservation, null, 2) + "\n");
const prepareMinutes = 120;
const prepareTailMinutes = 10;
const candidateMinutes = 30;
const publishLead = 255;
const originalPrepareMinutes = 360;
const minute = 60_000;
// B anchors the original history. C is the protected #6188 squash and
// the only validator of the first submission's Daily.
// Pin B only after independent verification of the ordinary #6184 merge,
// its entire change and effective required checks (including rerun history).
const transition = Object.freeze({ reviewed: "73b2979c8056d6a5e5cefa82d70e5e45a5125c77", tree: "a734eda16d9489914a57a94720492e44ecd5c607" });
const previousHead = Object.freeze({ sha: "f8faba8817b8a786b042ef6d239ffa88b93bcdc2", tree: "08fc1b4175ca441d8c33912c9e91cfe250381f8c" });
// R is immutable. Q only corrects provenance and bounds admission of
// this installation. R's combined merge diff cannot prove either side.
const preserved = Object.freeze({ sha: "22cd3f0bf459be14906a99c3fe905e7e7ecf7230", tree: "fb4cb374d0216820ce3fe9ac6abbbd04ce58b0be" });
const corrected = Object.freeze({ sha: "0d0a56449c1b44bf30a19496ffb491967d5be817", tree: "7fa064ed5985401b10ae7ac59f3746c1e98a6545" });
const integrated = Object.freeze({ sha: "6f8b387ee50e9e6285e11b9f125b92211a70d82a", tree: "4edd76af09ce9ba0c6a9c731b8f99de9948c70d3" });
const upstreamHead = Object.freeze({
	sha: "b212f7727e380cb641adfc0837f54c4ff7bd6fd3", tree: "a746d590c972865d8f23341b1f55ef3c5cfe7539",
	reviewed: "c4db242e98722af9aa67c11566ff2cbfab2bab31",
});
const revised = Object.freeze({ sha: "5684bf42e407122b2b62d1a4ef88b5b0a065fd88", tree: "308be17b21a69557fc6d84e5cc1286ce2c16375d" });
const custodyHead = Object.freeze({
	sha: "254bb2fea553107d965170c8e6b52dd1b5fd5d62", tree: "baed5dca573ef3c5ae4d321882a5e9269e96a9af",
	reviewed: "b9f3f2c88bd84885fe922e85420e0df9cc58acd1",
});
const custodyFiles = ["deploy/ack/runners/PILOT-CUSTODY.md", "tests/ack-pilot-initial.test.mjs"];
const upstreamFiles = new Map([
	["deploy/ack/runners/PILOT-INPUT.md", "M"],
	["deploy/ack/runners/pilot-main-history.ts", "A"],
	["deploy/ack/runners/pilot-sync.ts", "A"],
	["deploy/ack/runners/pilot-version-source.ts", "M"],
	["tests/ack-pilot-sync.test.mjs", "A"],
	["tests/support/pilot-sync-fixture.mjs", "A"],
]);
const retiredAuthority = Object.freeze({ base: "aac49d20ff401fd992bb14bc7be84daacd5d1e82", spki: "MCowBQYDK2VwAyEAwwLDvY0zQ4avJq5oXEmjWO4sr3w3Vicz56BEjCYUo1g=", body: '{"purpose":"6045-p3-first-submit-remaining-v1","repository":"AgoraIO-Extensions/agent-infra","pr":6185,"measurement":"0a905be3136871a78e735b236cd98471e159cca1","reservedAt":1798500626183,"evidence":8167967873,"application":"510c6e9f731700ef4689ea7ead376f42ce6974b6","prepared":{"run":51381248649,"attempt":1},"deliveryStep":28,"originalIssuedAt":1798492033124,"sameUnusedAllocation":true,"templates":[{"templateId":"codex","count":1},{"templateId":"claude","count":1},{"templateId":"opencode","count":1},{"templateId":"pi","count":1}],"issuedAt":1798527400532,"validFrom":1798527400532,"expiresAt":1798603380000,"stopNewAt":1798592580000,"closeoutMs":3600000}', signature: "aXXrdM4qX6gwIBjGQ4/X6jbppNOIAaxKTSw01VLov/DWQr0uS51HAbn4zrzkCHPrF5d+AVnoTAnpFgVY+fZjAw==", releaseSpki: "MCowBQYDK2VwAyEA5dfpRL7D9nC2jIpLxy3vvxZU1YQjCu/b9wgvpBXvBP0=", networkSpki: "MCowBQYDK2VwAyEA6YnANg4JggBBFivXKoC3t79FOi4JAP+tnyKhafbtWL0=" });
// E is the only addition and remains the revocation anchor. F also stopped
// before submission. Neither historical program can start this deployment.
const permitOrigin = Object.freeze({ sha: "4bcb1a3f3dcb6e793c1b39158361a1f2e68d8702", tree: "a129425210eeb5a651463b00a703f0144d4aca29", reviewed: "f4e8a959a4eae6c08367334baacd6ab4a708590d", mergedAt: Date.parse("2026-12-29T16:07:07Z") });
const previousAuthority = Object.freeze({ base: permitOrigin.sha, spki: "MCowBQYDK2VwAyEADD705eQGwLBY4sqQXUZ9bBZsG+7Euw+bTzRpOXLRbBM=", networkSpki: "MCowBQYDK2VwAyEAwnRZ4fTILr9JJLpfnte7+LygHwuKOTvbUWHc+imde3E=", releaseSpki: "MCowBQYDK2VwAyEARvYAtrfChBqtNhlOeo/b0CwrEG66+W/pxD1lzu99gVc=", body: '{"purpose":"6045-p3-first-submit-remaining-v2","repository":"AgoraIO-Extensions/agent-infra","issue":6192,"predecessorSha":"4bcb1a3f3dcb6e793c1b39158361a1f2e68d8702","measurement":"0a905be3136871a78e735b236cd98471e159cca1","reservedAt":1798500626183,"evidence":8167967873,"application":"510c6e9f731700ef4689ea7ead376f42ce6974b6","prepared":{"run":51381248649,"attempt":1},"deliveryStep":28,"originalIssuedAt":1798492033124,"sameUnusedAllocation":true,"templates":[{"templateId":"codex","count":1},{"templateId":"claude","count":1},{"templateId":"opencode","count":1},{"templateId":"pi","count":1}],"issuedAt":1798562427208,"validFrom":1798562427208,"expiresAt":1798631100000,"stopNewAt":1798620300000,"closeoutMs":3600000}', signature: "0glGM2z56Nrw1nc0UvC5coX541vz7mJg0pZ3WMsobe4SRhMar6lqgm8NDAGVDbZAVagWxNwuF+PAqayJLqZACQ==" });
const previousFiles = new Map([
	["deploy/ack/preview-configuration-package.ts", "3e4b89265da8dfb631dc4be5ef4db7fd0e678676"],
	["deploy/ack/preview-initial-network.ts", "f5292c016da1ddebfb315ea147e18363e5ab27c5"],
	["deploy/ack/preview-p3-post-install.ts", "5a73add3bab2404daaf45f61083e5be41b68b757"],
	["deploy/ack/preview-p3-scope.ts", "eb264dbe6b629f9506967c5abddf551d55652e96"],
	["tests/dev-agents-p3-release.test.mjs", "90855efa5febab1656028978a203ad469525a4b6"],
	["tests/preview-p3-scope.test.mjs", "1fea7abe12e0db514c959f6727351dd6e29266d7"],
	["tests/support/p3-executor-history.mjs", "444358c1739bc184fc0f9ac4de4261fdc2907463"],
	["tests/support/p3-reviewed-scope.mjs", "5e00958e2350f702964b08463a47d2a8f8cab350"],
]);
const previousExecution = Object.freeze({
	sha: "b443aae5267eb7d0574c0eb1c2359f514ce06314", tree: "26bbc1b54bf388f6dd83ceefc8feb89a1469b110",
	reviewed: "15d91f38c7668f93775185e5fcb2a46f40f6b5ed", mergedAt: Date.parse("2026-12-29T18:27:36Z"),
});
const stoppedAuthority = Object.freeze({ base: previousExecution.sha, spki: "MCowBQYDK2VwAyEAVI7+YWuZZdIjdywxjYhekD/S9ryk/utx22JQiHUAg48=", networkSpki: "MCowBQYDK2VwAyEA88gBneEubX82nyovJMro1xILOlrOmYU9nYYS7epNfKo=", releaseSpki: "MCowBQYDK2VwAyEAS0/ZPJtRrryG0IO5rCCT9VGXn6l5TEaoHh/p+fz38EQ=", body: '{"purpose":"6045-p3-first-submit-remaining-v3","repository":"AgoraIO-Extensions/agent-infra","issue":6195,"predecessorSha":"b443aae5267eb7d0574c0eb1c2359f514ce06314","measurement":"0a905be3136871a78e735b236cd98471e159cca1","reservedAt":1798500626183,"evidence":8167967873,"application":"510c6e9f731700ef4689ea7ead376f42ce6974b6","prepared":{"run":51381248649,"attempt":1},"deliveryStep":28,"originalIssuedAt":1798492033124,"sameUnusedAllocation":true,"templates":[{"templateId":"codex","count":1},{"templateId":"claude","count":1},{"templateId":"opencode","count":1},{"templateId":"pi","count":1}],"issuedAt":1798589580773,"validFrom":1798589580773,"expiresAt":1798648200000,"stopNewAt":1798637400000,"closeoutMs":3600000}', signature: "ogr01c59FvzeuT5i34MsJxYUikodU+FQeu4nKH+7kh4lKUrT1IUvjCaEaB0V+sUOFizz3Ki1RqbdJlkg4O6nAw==" });
const stoppedFiles = new Map([
	["deploy/ack/preview-configuration-package.ts", "d169cdc2b9d4a072bd14ca79aeab0e709f11239d"],
	["deploy/ack/preview-initial-network.ts", "706319965d2058065a4f7ab273c59897f35aeb5a"],
	["deploy/ack/preview-p3-post-install.ts", "e5b9e8a06bfeb5fbf5232152d9b136d6fb2f0587"],
	["deploy/ack/preview-p3-scope.ts", "3c96c0fcae7666a4b1c27978285fb171d14917a0"],
	["tests/dev-agents-p3-release.test.mjs", "f84389bcffaa4d13801feef7dbd9d0f09631b99b"],
	["tests/preview-p3-scope.test.mjs", "6d3ebe009e98a61191f777d8fc39e3956bd7c90e"],
	["tests/support/p3-executor-history.mjs", "371df4514b8fdf07f228d5bb7f6d48c23544e151"],
	["tests/support/p3-reviewed-scope.mjs", "8693a408d9ff1deef14754c1613479dd2bfe9b3b"],
]);
const stoppedExecution = Object.freeze({
	sha: "78cdf4ccf8cfc2df1cfe86b7c6245c617af23706", tree: "1c6cadbc1806f3225d26723d2ab53bb124927e6f",
	reviewed: "10f20c32b357034064366d28a70f51b625b1ef96", mergedAt: Date.parse("2026-12-30T01:30:28Z"),
});
const pilotInstall = Object.freeze({
	sha: "6acee08211dd2dc4af01d903a4d56f1f2b4e855a", tree: "ed86ed7b41484f0814e4c18f5079a633a36da4aa",
	mergedAt: Date.parse("2026-12-30T02:07:30Z"),
});
const lastExecution = Object.freeze({
	sha: "9832b063917b3580d53fce986fddbd17e02dd683", tree: "c972666ac2a8fcd0cc40470f639c8d7a4e894328",
	reviewed: "ea1a6eadd8ef000cfefc31a911f046f9135ce3d1", mergedAt: Date.parse("2026-12-30T04:49:11Z"),
});
export const firstSubmitParent = lastExecution.sha;
export const submissionAncestors = Object.freeze([permitOrigin.sha, previousExecution.sha, stoppedExecution.sha, pilotInstall.sha, firstSubmitParent]);
const lastAuthority = Object.freeze({ base: pilotInstall.sha, spki: "MCowBQYDK2VwAyEAuVdQUguJlF1yNpJstHjtoKOiZK+86W4rysAW4AV3fcc=", networkSpki: "MCowBQYDK2VwAyEAi/aDvAag96WDOUpJ+c3nm1UQAMfrwlV7SVfGT/Z5wsA=", releaseSpki: "MCowBQYDK2VwAyEAHoI28BGQbSXMBkGnNVFfVMg+FL5sqtTr23N4eEU2Fp8=", body: '{"purpose":"6045-p3-first-submit-remaining-v4","repository":"AgoraIO-Extensions/agent-infra","issue":6197,"predecessorSha":"6acee08211dd2dc4af01d903a4d56f1f2b4e855a","measurement":"0a905be3136871a78e735b236cd98471e159cca1","reservedAt":1798500626183,"evidence":8167967873,"application":"510c6e9f731700ef4689ea7ead376f42ce6974b6","prepared":{"run":51381248649,"attempt":1},"deliveryStep":28,"originalIssuedAt":1798492033124,"sameUnusedAllocation":true,"templates":[{"templateId":"codex","count":1},{"templateId":"claude","count":1},{"templateId":"opencode","count":1},{"templateId":"pi","count":1}],"issuedAt":1798601420721,"validFrom":1798601420721,"expiresAt":1798658100000,"stopNewAt":1798647300000,"closeoutMs":3600000}', signature: "StUU5SE6L6ubVqBi5ScFPnkLDMuAwR6zx05pY8rtFDSR3W93HLGXmPLcvp6H+XDWRfZCbM1Pt4MWydXQSw90CQ==" });
const ratified = Object.freeze({ base: firstSubmitParent, spki: "MCowBQYDK2VwAyEAR3uPxIs4ASfeS3w55Ms6TPM0xtlBbbCuveZyMJXTuB0=", networkSpki: "MCowBQYDK2VwAyEAuHDMu0D2Sjj6uKOqdX4zUjIlly2UbwiuD9GnahT3YuQ=", releaseSpki: "MCowBQYDK2VwAyEA2yAs+E2MRwgmd+DNDBmKo+xODJtdQLN8hxxUhNemHaw=", body: '{"purpose":"6045-p3-first-submit-remaining-v5","repository":"AgoraIO-Extensions/agent-infra","issue":6199,"predecessorSha":"9832b063917b3580d53fce986fddbd17e02dd683","measurement":"0a905be3136871a78e735b236cd98471e159cca1","reservedAt":1798500626183,"evidence":8167967873,"application":"510c6e9f731700ef4689ea7ead376f42ce6974b6","prepared":{"run":51381248649,"attempt":1},"deliveryStep":28,"originalIssuedAt":1798492033124,"sameUnusedAllocation":true,"templates":[{"templateId":"codex","count":1},{"templateId":"claude","count":1},{"templateId":"opencode","count":1},{"templateId":"pi","count":1}],"issuedAt":1798616986286,"validFrom":1798616986286,"expiresAt":1798690500000,"stopNewAt":1798679700000,"closeoutMs":3600000}', signature: "1BxILe+uBTHEMwun2i8nNKcmbteYg0D+vXiDqpAq/A3I5j14P0ifJAEe9oEuMUQy5tD3RnZupDsA/3BWO8VrAg==" });
const lastFiles = new Map([
	["deploy/ack/preview-p3-post-install.ts", "00743c0bdf3522d1765bfbf03bada8ec93279e17"],
	["deploy/ack/preview-p3-scope.ts", "365a4e5905088b74e8ba32f8649d690730062add"],
	["tests/dev-agents-p3-release.test.mjs", "537f4943ed85a5e0f452c0ad8a7c74e785c55623"],
	["tests/preview-p3-scope.test.mjs", "02b0e76930240262f1eee7d31f47a6bbd4a9a8ea"],
	["tests/support/p3-executor-history.mjs", "0ab8fe9374aa95edb3bd618aa9a463c35913300d"],
	["tests/support/p3-reviewed-scope.mjs", "061f5e6a94e827d08eb4303c31b3a2385c599fe5"],
]);
const successorFiles = new Map([...lastFiles].filter(([name]) => name !== "deploy/ack/preview-p3-post-install.ts"));
const conditionalFiles = new Map([
	["deploy/ack/preview-p3-post-install.ts", "d92d354943ea26fda7cc70bb648709dbd9a71584"],
	["deploy/ack/preview-p3-scope.ts", "aae1e91c3e5f195e95a8ebdd237ee1d9aa680c51"],
	["tests/dev-agents-p3-release.test.mjs", "3af4847c84fcfa5d832bc5359c4279c51e9a6aa5"],
	["tests/preview-p3-scope.test.mjs", "9f7bbe5e5ad46e1241c4a69c8a0effacfe42e13c"],
	["tests/support/p3-executor-history.mjs", "83fcd8a177118ca9a921dea51ffff1fe393ea8f8"],
	["tests/support/p3-reviewed-scope.mjs", "acb25b65feb85bf6ce3c76e585d11a4a8c59c67c"],
]);
const pilotInstallDiff = new Map([
	["deploy/ack/runners/PILOT-CUSTODY.md", ":100644 100644 6fde0d9b8bf50c86d3c41d69f38333a763ddae1b f175b63d09a204b4ebda396ddeec59ea9b6c59fa M"],
	["deploy/ack/runners/PILOT-EXECUTOR.md", ":100644 100644 8a26f29c5dc63e26cabc65d4c6a2d66b0c7451f2 dc6a9d4e119d39f3c89e02e3cc2e75575916b781 M"],
	["deploy/ack/runners/pilot-initial-install.ts", ":100644 100644 002bd2eb9f9761bfac9ccac5508ffa6b4222a3ff d4443a1bc9c44d15d58c69736161b4806f1fc58c M"],
	["deploy/ack/runners/pilot-initial-manager.ts", ":000000 100644 0000000000000000000000000000000000000000 6da5cbeb1a50aec55ea54a92096cfd630a142407 A"],
	["deploy/ack/runners/pilot-initial-policy.ts", ":100644 100644 8d35284c78764e5b13eba53426820b28477f3e79 51ff89ada5a091ed57e76c320eb0f7eb437c9c7e M"],
	["deploy/ack/runners/pilot-initial-records.ts", ":100644 100644 4f48082796ad0dfef0eeff15c3b156d61e88432c c5f8f27c001ebd5bd159f72801dd80607326529c M"],
	["deploy/ack/runners/pilot-initial.ts", ":100644 100644 4be3bff06374ff770489a432661e140a7948e700 8122d07a2777663d957bf465a5ebf00411ff3bdc M"],
	["tests/ack-pilot-initial.test.mjs", ":100644 100644 5d4f32e37927b1c6f922644c1b6d3d9f60faa83c 1a7489597928fce870c7c7d47e774c0d26bfb20d M"],
	["tests/ack-review-runners/local-api.mjs", ":100644 100644 0f66a6ab8042ea522d04a7fe10a6f562cadbc170 a9b6cadfb452a2a908c94ec3fbef4cf1beda0097 M"],
	["tests/support/pilot-control-boundary.mjs", ":100644 100644 561bbbdf0328e86b1224ee3bc78d3379e5974a31 311eff8664eb0acc842364d4652d050395dafe84 M"],
	["tests/support/pilot-cutover-fixture.mjs", ":100644 100644 8f31fc719c41041a3b9bbc4c4177d809f61b2787 caa27f09dcde87f984aba482643311d1d903d7a8 M"],
	["tests/support/pilot-initial-admission.mjs", ":000000 100644 0000000000000000000000000000000000000000 c49ccac56bcc7fb8d3060347da86f26462b8bdc5 A"],
	["tests/support/pilot-initial-cli.mjs", ":000000 100644 0000000000000000000000000000000000000000 bda8639dfb3fa4948e86a096ec8a73daafd70898 A"],
	["tests/support/pilot-initial-race.mjs", ":000000 100644 0000000000000000000000000000000000000000 d0086fabf69cddd9201d79d809ce75ad634f4587 A"],
]);
const originalFiles = [firstSubmitPath,
	".github/scripts/verify-workflow-policy.mjs",
	".github/workflows/deploy-preview.yml",
	".github/workflows/release-admission.yml",
	"deploy/ack/networkpolicy-probe.mjs",
	"deploy/ack/preview-configuration-package.ts",
	"deploy/ack/preview-deploy-materials.ts",
	"deploy/ack/preview-deploy.ts",
	"deploy/ack/preview-deployment-inputs.ts",
	"deploy/ack/preview-initial-evidence.ts",
	"deploy/ack/preview-initial-measurement.ts",
	"deploy/ack/preview-initial-network.ts",
	"deploy/ack/preview-p3-history.ts",
	"deploy/ack/preview-p3-post-install.ts",
	"deploy/ack/preview-p3-scope.ts",
	"deploy/ack/preview-release.ts",
	"deploy/release/release-candidate.mjs",
	"scripts/dev-agents/p3-caller.mjs",
	"scripts/dev-agents/p3-release.mjs",
	"tests/dev-agents-p3-release.test.mjs",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-consumer.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];
const retiredHeads = [measured.merge, measured.reviewedHead, previousHead.sha, transition.reviewed,
	preserved.sha, corrected.sha, integrated.sha, revised.sha, retiredAuthority.base, upstreamHead.sha, upstreamHead.reviewed,
	custodyHead.sha, custodyHead.reviewed, permitOrigin.sha, permitOrigin.reviewed, previousExecution.sha, previousExecution.reviewed,
	stoppedExecution.sha, stoppedExecution.reviewed, pilotInstall.sha, lastExecution.reviewed, firstSubmitParent];
function submissionBase(base: unknown) {
	return base === firstSubmitParent && ratified.base === firstSubmitParent;
}

// Immutable public history. No stopped executor can authorize a step;
// only the first one is the origin of the registered acquisition.
const creation = Object.freeze({
	pr: 6167, base: "595b341e1ad18e21d1752b3e4149845ef08d5f4e",
	reviewedHead: "50aa71a306f70f43982cc0074c6065dd91a4a470",
	merge: "ab3a15ee036bf95ee82814da3afae2d7a6ff5776",
	gateId: 161706946087, completedAt: Date.parse("2026-12-28T11:50:08Z"), mergedAt: Date.parse("2026-12-28T11:51:35Z"),
});
const interruption = Object.freeze({
	pr: 6176, base: "c5df01699ba08283a139e134269d6018ad788b14",
	reviewedHead: "a119c4b9703a28d59868dc74d56c93c9c0d768cd",
	merge: "19d91011833e2f08cbbae62ce8d0c294b554a84e",
	gateId: 161956338268, completedAt: Date.parse("2026-12-28T18:50:35Z"), mergedAt: Date.parse("2026-12-28T18:55:17Z"),
});
const postInstallPath = ".github/p3-post-install-6045-ordinary.json";
const pairPaths = {
	codex: ".github/p3-post-install-6045-pair-codex.json",
	claude: ".github/p3-post-install-6045-pair-claude.json",
	pi: ".github/p3-post-install-6045-pair-pi.json",
	opencode: ".github/p3-post-install-6045-pair-opencode.json",
} as const;
type PairProvider = keyof typeof pairPaths;
type PostInstallPath = typeof postInstallPath | (typeof pairPaths)[PairProvider];
const originalPath = ".github/p3-release-6045.json";
const originalMerge = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
export const p3ScopeError = "PREVIEW_P3_SCOPE_UNVERIFIED";
const invalid = p3ScopeError;
const actions = [
	"acquire", "probe", "retire-deny", "retire-recovery", "seal", "configuration", "materials",
	"reserve", "deploy", "precheck", "prepare", "publish", "apply", "pending", "model", "final",
] as const;
export type P3Action = typeof actions[number];
type Get = (path: string) => any;
type Addition = { blob: string; bytes: Buffer; previous?: Buffer; interrupted?: Buffer; firstSubmit?: string };
type VerifyLocal = (base: unknown, head: string, pr: number, mergedAt: number) => Addition;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const commit = (value: unknown) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const uuid = (value: unknown) => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const digest = (tuple: string[]) => createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
const gitBlob = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export function p3NamespaceUidSha256(uid: string) {
	assert(uuid(uid), invalid);
	return digest(["p3", "namespace", uid]);
}

function timestamp(text: string) {
	const at = Date.parse(text);
	assert(positive(at) && new Date(at).toISOString().replace(".000Z", "Z") === text);
	return at;
}

function only(rows: any) {
	assert(Array.isArray(rows) && rows.length === 1);
	return rows[0];
}

// The chart and the probe's scope must use the same local object store.
// In particular, a promisor remote must never turn a read into a fetch.
export const probeGitEnvironment = Object.freeze({
	PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null",
	GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
});

function localRoot(executorSha: string, end: number, executor: boolean) {
	const root = join(import.meta.dirname, "../..");
	const git = (...args: string[]) => {
		const timeout = Math.floor(end - performance.now());
		assert(timeout > 0);
		return execFileSync("git", ["--no-replace-objects", "-C", root, "-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", ...args], {
			env: probeGitEnvironment, timeout, killSignal: "SIGKILL", maxBuffer: 512 * 1024, stdio: ["ignore", "pipe", "ignore"],
		});
	};
	const text = (...args: string[]) => git(...args).toString();
	const checkHead = () => assert(commit(executorSha) && text("rev-parse", "--show-toplevel", "--is-shallow-repository", "HEAD") ===
		`${root}\nfalse\n${executorSha}\n`);
	checkHead();
	const common = text("rev-parse", "--path-format=absolute", "--git-common-dir").trimEnd();
	assert(isAbsolute(common));
	// The hydrated executor must own its objects even after the supplier exits.
	if (executor) assert(!lstatSync(join(common, "objects/info/alternates"), { throwIfNoEntry: false }));
	assert(!lstatSync(join(common, "info/grafts"), { throwIfNoEntry: false }) &&
		!text("for-each-ref", "--count=1", "refs/replace/") && !text("status", "--porcelain", "--untracked-files=all"));
	// Two hits disprove uniqueness. With one hit, traverse to the roots,
	// including merged side histories, on both sides of the squash.
	const history = (head: string, file: string) => {
		const changes = text("rev-list", "--full-history", "--max-count=2", head, "--", file);
		assert(/^[a-f0-9]{40}\n$/u.test(changes));
		return changes.slice(0, -1);
	};
	return { git, text, history, checkHead };
}

// The protected mainline includes E through K. Retired PR refs are not required.
// Walk both roots independently. A later restoration of identical bytes
// is not an uninterrupted history of the one reservation.
function verifySubmissionHistory(text: ReturnType<typeof localRoot>["text"], base: string, merge: string, head: string) {
	const parentsAndTree = (sha: string) => text("rev-parse", sha + "^@", sha + "^{tree}");
	const validator = retiredAuthority.base;
	const custody = custodyHead.sha;
	const tree = text("rev-parse", merge + "^{tree}").trimEnd();
	assert(submissionBase(base) && commit(tree) && tree !== lastExecution.tree && tree !== pilotInstall.tree && tree !== stoppedExecution.tree && tree !== previousExecution.tree && tree !== permitOrigin.tree &&
		parentsAndTree(merge) === base + "\n" + tree + "\n" && parentsAndTree(head) === base + "\n" + tree + "\n" &&
		parentsAndTree(base) === pilotInstall.sha + "\n" + lastExecution.tree + "\n" &&
		parentsAndTree(pilotInstall.sha) === stoppedExecution.sha + "\n" + pilotInstall.tree + "\n" &&
		parentsAndTree(stoppedExecution.sha) === previousExecution.sha + "\n" + stoppedExecution.tree + "\n" &&
		parentsAndTree(previousExecution.sha) === permitOrigin.sha + "\n" + previousExecution.tree + "\n" &&
		parentsAndTree(permitOrigin.sha) === custody + "\n" + permitOrigin.tree + "\n" &&
		parentsAndTree(custody) === upstreamHead.sha + "\n" + custodyHead.tree + "\n" &&
		parentsAndTree(upstreamHead.sha) === validator + "\n" + upstreamHead.tree + "\n" &&
		parentsAndTree(validator) === measured.merge + "\n" + transition.tree + "\n");
	for (const ref of [...submissionAncestors, merge, head]) {
		assert(text("rev-list", "--full-history", "--max-count=2", ref, "--", firstSubmitPath) === permitOrigin.sha + "\n" &&
			text("rev-list", "--max-count=2", ref, "--", firstSubmitPath) === permitOrigin.sha + "\n" &&
			text("ls-tree", "-z", ref, "--", firstSubmitPath) === "100644 blob " + gitBlob(authorization) + "\t" + firstSubmitPath + "\0");
	}
	for (const ref of [validator, upstreamHead.sha, custody])
		assert(!text("rev-list", "--full-history", "--max-count=2", ref, "--", firstSubmitPath));
	const diff = (from: string, to: string) => {
		const parts = text("diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv",
			"--ignore-submodules=none", "--raw", "--no-abbrev", "-z", from, to, "--").split("\0");
		assert(parts.pop() === "" && parts.length % 2 === 0);
		const entries = new Map<string, string>();
		for (let i = 0; i < parts.length; i += 2) {
			const name = parts[i + 1]!;
			assert(name && !entries.has(name));
			entries.set(name, parts[i]!);
		}
		return entries;
	};
	const original = diff(custody, permitOrigin.sha);
	const prior = diff(permitOrigin.sha, previousExecution.sha);
	const stopped = diff(previousExecution.sha, stoppedExecution.sha);
	const install = diff(stoppedExecution.sha, pilotInstall.sha);
	const last = diff(pilotInstall.sha, base);
	const net = diff(base, merge);
	assert(isDeepStrictEqual([...original.keys()], originalFiles) &&
		original.get(firstSubmitPath) === ":000000 100644 " + "0".repeat(40) + " " + gitBlob(authorization) + " A" &&
		isDeepStrictEqual(prior, new Map([...stoppedFiles].map(([name, after]) =>
			[name, ":100644 100644 " + previousFiles.get(name) + " " + after + " M"]))) &&
		isDeepStrictEqual(stopped, new Map([...conditionalFiles].map(([name, after]) =>
			[name, ":100644 100644 " + stoppedFiles.get(name) + " " + after + " M"]))) &&
		isDeepStrictEqual(install, pilotInstallDiff) &&
		isDeepStrictEqual(last, new Map([...lastFiles].map(([name, after]) =>
			[name, ":100644 100644 " + conditionalFiles.get(name) + " " + after + " M"]))) &&
		isDeepStrictEqual([...net.keys()], [...successorFiles.keys()]) && isDeepStrictEqual(diff(base, head), net));
	const initial = diff(measured.merge, validator);
	const pilot = diff(validator, upstreamHead.sha);
	const changes = diff(upstreamHead.sha, custody);
	assert(initial.size === 25 && isDeepStrictEqual([...pilot.keys()], [...upstreamFiles.keys()]) &&
		isDeepStrictEqual([...changes.keys()], custodyFiles));
	for (const [name, row] of [...pilot, ...changes]) {
		assert(!initial.has(name) && !original.has(name) && (upstreamFiles.get(name) === "A"
			? /^:000000 100644 0{40} [a-f0-9]{40} A$/u.test(row)
			: /^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/u.test(row)));
	}
	assert(![...initial.keys()].some(name => original.has(name)));
	// Fold the exact edges backwards. Both custody paths recur in J. A
	// later edit must consume its predecessor and never restore an old blob.
	const combined = new Map<string, string>();
	const seen = new Map<string, Set<string>>();
	for (const [from, edge] of [
		[base, net], [pilotInstall.sha, last], [stoppedExecution.sha, install], [previousExecution.sha, stopped],
		[permitOrigin.sha, prior], [custody, original], [upstreamHead.sha, changes],
		[validator, pilot], [measured.merge, initial],
	] as const) {
		for (const [name, row] of edge) {
			const later = combined.get(name);
			if (edge === initial || edge === pilot || name === firstSubmitPath || (edge === install && row.endsWith(" A"))) {
				assert(!later);
				combined.set(name, row);
				continue;
			}
			const [, before, after] = /^:100644 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) M$/u.exec(row) ?? [];
			assert(before && after && !/^0{40}$/u.test(before) && !/^0{40}$/u.test(after));
			const objects = seen.get(name) ?? new Set([after]);
			assert(!objects.has(before));
			objects.add(before);
			seen.set(name, objects);
			if (later) assert(later.startsWith(":100644 100644 " + after + " "));
			combined.set(name, ":100644 100644 " + before + " " + (later?.split(" ")[3] ?? after) + " M");
		}
		if (from !== base) for (const ref of [head, merge])
			assert(isDeepStrictEqual(diff(from, ref), combined));
	}
}

function localAddition({ git, text, history }: ReturnType<typeof localRoot>, merge: string, bytes: Buffer,
	file: typeof path | typeof measurementPath | PostInstallPath = path) {
	const parent = text("rev-parse", merge + "^@").trim();
	assert(commit(parent) && text("cat-file", "-t", parent) === "commit\n");
	const original = text("ls-tree", "-z", originalMerge, "--", originalPath);
	assert(original.startsWith("100644 blob ") && original === text("ls-tree", "-z", parent, "--", originalPath) &&
		text("cat-file", "-t", originalMerge + ":" + originalPath) === "blob\n");
	const blob = gitBlob(bytes);
	const prior = file === measurementPath ? historicalFiles() : undefined;
	const first = prior && submissionBase(parent);
	if (prior) {
		for (const [origin, name, contents] of [
			[creation, path, prior.previous], [interruption, interruptedPath, prior.interrupted],
		] as const) {
			assert(text("rev-parse", origin.merge + "^@") === origin.base + "\n" &&
				text("ls-tree", "-z", origin.merge, "--", name) === `100644 blob ${gitBlob(contents)}\t${name}\0` &&
				git("cat-file", "blob", origin.merge + ":" + name).equals(contents));
		}
	}
	if (first) {
		assert(text("rev-parse", measured.merge + "^@", measured.merge + "^{tree}") === measured.base + "\n" + measured.tree + "\n" &&
			git("cat-file", "blob", measured.merge + ":" + measurementPath).equals(bytes) &&
			git("cat-file", "blob", merge + ":" + firstSubmitPath).equals(authorization));
	}
	const singleAddition = (head: string) => {
		assert(text("cat-file", "-t", head) === "commit\n");
		assert(history(head, file) === (first ? measured.merge : head) && history(head, originalPath) === originalMerge);
		if (prior) assert(history(head, path) === creation.merge && history(head, interruptedPath) === interruption.merge &&
			(first || text("rev-parse", head + "^@") === parent + "\n") && text("ls-tree", "-z", head, "--", path, interruptedPath) ===
			text("ls-tree", "-z", interruption.merge, "--", path, interruptedPath));
		if (first) return;
		assert(text("diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv",
			"--ignore-submodules=none", "--raw", "--no-abbrev", "-z", parent, head, "--") ===
			`:000000 100644 ${"0".repeat(40)} ${blob} A\0${file}\0`);
	};
	singleAddition(merge);
	assert(git("cat-file", "blob", blob).equals(bytes));
	// The live PR supplies both anchors. A squash checkout need not contain
	// the reviewed head. Its absence must stop this command, never fetch it.
	return (comparison: unknown, head: string) => {
		assert(comparison === parent);
		singleAddition(head);
		if (first) verifySubmissionHistory(text, parent, merge, head);
		assert(text("merge-base", "--all", head, merge) === parent + "\n");
		return { blob, bytes, ...prior, ...(first && { firstSubmit: gitBlob(authorization) }) };
	};
}

const localFile = (file: string) => new URL("../../" + file, import.meta.url);
const present = (file: string) => !!lstatSync(localFile(file), { throwIfNoEntry: false });

function historicalFiles() {
	return { previous: readFileSync(localFile(path)), interrupted: readFileSync(localFile(interruptedPath)) };
}

// A retired or unreadable measurement must not reselect the creation path.
// Keep checking the original intake protocol on trees predating both files.
function checkoutAddition() {
	if (!present(measurementPath)) {
		assert(!present(interruptedPath));
		return { file: path, bytes: readFileSync(localFile(path)) } as const;
	}
	assert(present(interruptedPath));
	return { file: measurementPath, bytes: readFileSync(localFile(measurementPath)), ...historicalFiles() } as const;
}

export function hasReviewedMeasurement() {
	return present(interruptedPath) || present(measurementPath);
}

export function localMeasurementScope(action: "configuration" | "materials") {
	const head = execFileSync("git", ["--no-replace-objects", "-C", join(import.meta.dirname, "../.."), "rev-parse", "--verify", "HEAD"], {
		env: probeGitEnvironment, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
	}).trimEnd();
	const scope = currentP3Scope(head, action);
	assert(scope.creation && scope.interruption, invalid);
	return scope;
}

function publicContent(get: Get, file: string, ref: string, blob?: string) {
	const content = get(`contents/${file}?ref=${ref}`);
	assert(content.type === "file" && content.path === file && content.encoding === "base64" &&
		(blob === undefined || content.sha === blob));
	const encoded = content.content.replaceAll("\n", "");
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.toString("base64") === encoded && gitBlob(bytes) === content.sha);
	return bytes;
}

function publicFiles(get: Get, number: number, reviewedHead: string, executorSha: string) {
	const added = only(get(`pulls/${number}/files?per_page=2`));
	const blob: string = added.sha;
	assert(added.filename === path && added.status === "added" && commit(blob));
	const bytes = publicContent(get, path, reviewedHead, blob);
	assert(bytes.equals(publicContent(get, path, executorSha, blob)));
	return { blob, bytes };
}

function publicMeasurement(get: Get, merge: string, base: string, head: string): Addition {
	const stopped = only(get(`commits?sha=${merge}&path=${interruptedPath}&per_page=2`));
	assert(stopped.sha === interruption.merge && only(stopped.parents).sha === interruption.base);
	const addition = only(get(`commits?sha=${merge}&path=${measurementPath}&per_page=2`));
	const reviewed = get(`commits/${head}`);
	const file = only(reviewed.files);
	assert(commit(base) && base !== head && head !== merge && base !== merge &&
		addition.sha === merge && only(addition.parents).sha === base &&
		reviewed.sha === head && only(reviewed.parents).sha === base &&
		commit(reviewed.commit.tree.sha) && addition.commit.tree.sha === reviewed.commit.tree.sha &&
		file.filename === measurementPath && file.status === "added" && commit(file.sha));
	return { bytes: publicContent(get, measurementPath, head, file.sha), blob: file.sha,
		previous: publicContent(get, path, creation.merge), interrupted: publicContent(get, interruptedPath, interruption.merge) };
}

// The first path history supplies E. Check the two existing commit
// responses independently, without fetching an old PR or its merge diff.
function publicSubmission(get: Get, merge: string, head: string): Addition {
	const history = (file: string) => only(get(`commits?sha=${merge}&path=${file}&per_page=2`));
	const stopped = history(interruptedPath);
	const original = history(measurementPath);
	assert(stopped.sha === interruption.merge && only(stopped.parents).sha === interruption.base &&
		original.sha === measured.merge && only(original.parents).sha === measured.base && original.commit.tree.sha === measured.tree);
	const addition = history(firstSubmitPath);
	const reviewed = get(`commits/${head}`);
	const executed = get("commits/" + merge);
	assert(addition.sha === permitOrigin.sha && only(addition.parents).sha === custodyHead.sha &&
		addition.commit.tree.sha === permitOrigin.tree && reviewed.sha === head && executed.sha === merge && merge !== head &&
		only(reviewed.parents).sha === firstSubmitParent && only(executed.parents).sha === firstSubmitParent &&
		commit(reviewed.commit.tree.sha) && executed.commit.tree.sha === reviewed.commit.tree.sha &&
		![lastExecution.tree, pilotInstall.tree, stoppedExecution.tree, previousExecution.tree, permitOrigin.tree, custodyHead.tree, upstreamHead.tree, transition.tree, revised.tree, integrated.tree,
			corrected.tree, preserved.tree, previousHead.tree, measured.tree].includes(reviewed.commit.tree.sha));
	const files = (row: any) => {
		assert(Array.isArray(row.files) && row.files.length === successorFiles.size);
		return [...successorFiles].map(([name, before]) => {
			const file = only(row.files.filter((entry: any) => entry.filename === name));
			assert(file.status === "modified" && !Object.hasOwn(file, "previous_filename") &&
				commit(file.sha) && file.sha !== before && file.sha !== conditionalFiles.get(name) && file.sha !== stoppedFiles.get(name) && file.sha !== previousFiles.get(name) && !/^0{40}$/u.test(file.sha));
			return file.sha;
		});
	};
	assert(isDeepStrictEqual(files(reviewed), files(executed)));
	assert(publicContent(get, firstSubmitPath, head, gitBlob(authorization)).equals(authorization));
	const bytes = publicContent(get, measurementPath, measured.merge);
	return { bytes, blob: gitBlob(bytes), firstSubmit: gitBlob(authorization),
		previous: publicContent(get, path, creation.merge), interrupted: publicContent(get, interruptedPath, interruption.merge) };
}

function checkGateLink(pr: any, links: unknown, first: boolean) {
	const link = only(links);
	assert(link.number === pr.number && link.url === `${api}/pulls/${pr.number}` && link.head.sha === pr.head.sha &&
		link.base.ref === "main" && link.base.sha === pr.base.sha);
	if (first) assert(link.head.repo.url === api && link.base.repo.url === api);
}

// The native association is the sole source of the future PR number.
// Require a unique primary issue and the exact visible close line.
function successorAssociation(pr: any) {
	assert(positive(pr.number) && pr.number > 6199 && pr.url === api + "/pulls/" + pr.number &&
		pr.html_url === "https://github.com/" + repository + "/pull/" + pr.number &&
		pr.head.ref === "LichKing-2234/dev-6199" && typeof pr.body === "string");
	const body = pr.body.replace(/\r\n/g, "\n");
	const primary = /^\s*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs)\s+#\d+\b/gimu;
	const visible = body.replace(/<!--[\s\S]*?-->/gu, "\n").replace(/\x60{3}[\s\S]*?\x60{3}|~~~[\s\S]*?~~~/gu, "\n");
	assert(!/<!--|\x60{3}|~~~/u.test(visible) && body.match(primary)?.length === 1 &&
		visible.match(primary)?.length === 1 && /^Closes #6199$/mu.test(visible) && /^Closes #6199$/mu.test(body));
}

function checkedReview(get: Get, merge: string, verifyLocal?: VerifyLocal) {
	const pr = only(get(`commits/${merge}/pulls?per_page=2`));
	const reviewedHead: string = pr.head.sha;
	assert(positive(pr.number) && pr.state === "closed" && pr.merge_commit_sha === merge &&
		pr.base.ref === "main" && pr.base.repo.full_name === repository &&
		pr.head.repo.full_name === repository && commit(reviewedHead));
	assert(pr.number !== 6185 && pr.number !== 6194 && pr.number !== 6196 && merge !== permitOrigin.sha && reviewedHead !== permitOrigin.reviewed &&
		merge !== firstSubmitParent && reviewedHead !== previousExecution.reviewed);
	const first = submissionBase(pr.base.sha);
	if (first) {
		successorAssociation(pr);
		assert(reviewedHead !== merge && !retiredHeads.includes(merge) && !retiredHeads.includes(reviewedHead));
	}
	const mergedAt = timestamp(pr.merged_at);
	const local = verifyLocal?.(pr.base.sha, reviewedHead, pr.number, mergedAt);
	if (verifyLocal) assert(local);
	// A later rerun must not hide a different check for this head.
	const checks = get(`commits/${reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`);
	const gate = only(checks.check_runs);
	const completedAt = timestamp(gate.completed_at);
	assert(checks.total_count === 1 && positive(gate.id) && gate.head_sha === reviewedHead && gate.name === "PR Gate" &&
		gate.app.id === 15368 && gate.status === "completed" && gate.conclusion === "success" &&
		completedAt <= mergedAt);
	// Check the native comparison again on every precheck/Prepare reread.
	// An empty association can occur after merge. A partial reply cannot
	// stand in for an empty list, or override the PR's own comparison.
	if (first) {
		assert(completedAt > lastExecution.mergedAt && Array.isArray(gate.pull_requests));
		if (gate.pull_requests.length) checkGateLink(pr, gate.pull_requests, true);
	}
	return { pr, reviewedHead, mergedAt, local, gate, completedAt, first };
}

// Bind the PR's own comparison even when the Gate no longer lists any
// PRs. Historical measurements retain their nine-field identifier.
function reviewIdentity(review: ReturnType<typeof checkedReview>, file: string, merge: string, blob: string) {
	const { pr, reviewedHead, gate, completedAt, mergedAt, first } = review;
	const fields = [repository, file, String(pr.number), reviewedHead, String(gate.id), String(completedAt),
		merge, String(mergedAt), blob];
	if (first) fields.push(pr.base.sha);
	return digest(fields);
}

// On the successor, merge identifies the original file addition for
// revocation. All review and execution facts use the actual squash.
function reviewedAddition(get: Get, executorSha: string, action: P3Action, verifyLocal?: VerifyLocal) {
	assert(commit(executorSha) && executorSha !== creation.merge && executorSha !== interruption.merge);
	const merge = executorSha;
	// Intake retains the original public histories and file reads even
	// when the publisher also has the full local object store.
	const publicProof = !verifyLocal || action === "acquire";
	let isMeasurement = false;
	if (publicProof) {
		const history = (file: string) => only(get(`commits?sha=${executorSha}&path=${file}&per_page=2`)).sha;
		const prior = history(path);
		isMeasurement = prior !== merge;
		assert((!isMeasurement || (prior === creation.merge && action !== "acquire")) && history(originalPath) === originalMerge);
	}
	const review = checkedReview(get, merge, verifyLocal);
	const { pr, reviewedHead, mergedAt, local, gate, completedAt, first } = review;
	const addition: Addition = !publicProof ? local! : first
		? publicSubmission(get, merge, reviewedHead) : isMeasurement
			? publicMeasurement(get, merge, pr.base.sha, reviewedHead) : publicFiles(get, pr.number, reviewedHead, executorSha);
	const { blob, bytes, previous, interrupted, firstSubmit } = addition;
	assert(!!firstSubmit === first);
	if (first) assert((!publicProof || isMeasurement) && previous && interrupted && actions.indexOf(action) >= actions.indexOf("deploy") &&
		mergedAt >= reservation.reservedAt && completedAt >= reservation.reservedAt &&
		gate.id !== measured.gateId);
	if (local && publicProof) assert(local.blob === blob && local.bytes.equals(bytes));
	if (previous) {
		assert(interrupted && pr.number !== 6175 && completedAt >= interruption.mergedAt);
		for (const retired of [creation, interruption]) assert(pr.number !== retired.pr &&
			![merge, reviewedHead].some(sha => sha === retired.reviewedHead || sha === retired.merge) && gate.id !== retired.gateId);
		if (!first && gate.pull_requests?.length) checkGateLink(pr, gate.pull_requests, false);
	}
	// Public provenance only. Each executor instance must verify its own
	// original before comparing this identifier across the existing handoff.
	const reviewId = reviewIdentity(review, firstSubmit ? firstSubmitPath : previous ? measurementPath : path,
		merge, firstSubmit ?? blob);
	return { merge: first ? permitOrigin.sha : merge, blob, reviewedHead, mergedAt, reviewId, bytes, previous, interrupted, firstSubmit, prNumber: pr.number as number };
}

// The local submitter supplies its original synchronous repository GET and
// compares the native dispatch and prepared UID privately. A historical read
// uses the original intent's time and head, never authority for a new write.
export function readReviewedP3Scope(get: Get, executorSha: string, action: P3Action, now: number) {
	return readScope(get, executorSha, action, now).scope;
}

// Distinguish finishing within the permit from starting the last send before
// Apply's fixed upper bound. The latter covers work up to (not including)
// final. It never adds a second closeout or moves the bound sent to Helm.
function checkSchedule(scope: { start: number; deadline: number; applyDeadline: number }, beforeFinal: number,
	now: number, until = scope.applyDeadline) {
	assert(positive(until) && now >= scope.start && now < scope.deadline &&
		now < Math.min(scope.applyDeadline, until) - beforeFinal, invalid);
}

function remaining(bytes: Buffer) {
	const record = JSON.parse(bytes.toString("utf8"));
	const { bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
		start: requestedStart, expiresAt, closeoutMs } = record;
	assert([bindingSha256, namespaceUidSha256, installationSha256].every(value =>
		typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)) &&
		uuid(configurationVersion) && uuid(materialVersion) && positive(requestedStart) && requestedStart >= p3Deadline &&
		positive(expiresAt) && positive(closeoutMs));
	const workMs = Object.fromEntries(actions.map(name => [name, record.workMs[name]]));
	const expected = {
		purpose: "6045-p3-remaining-install", repository, workflow: ".github/workflows/deploy-preview.yml",
		ref: "refs/heads/main", slot: "p3", namespace: "agent-infra-preview-p3", compute: { agent: "eci", session: "eci" },
		originalMerge, prepared: { run: 51381248649, attempt: 1 }, sourceSha: p3Application, browserDeclarationSha256: p3Declaration,
		bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
		start: requestedStart, expiresAt, closeoutMs, workMs,
	};
	assert(bytes.equals(Buffer.from(JSON.stringify(expected, null, 2) + "\n")));
	return expected;
}

function retiredReview(anchor: typeof creation | typeof interruption | typeof measured, file: string, contents: Buffer) {
	const blob = gitBlob(contents);
	const reviewId = digest([repository, file, String(anchor.pr), anchor.reviewedHead, String(anchor.gateId),
		String(anchor.completedAt), anchor.merge, String(anchor.mergedAt), blob]);
	return Object.freeze({ executorSha: anchor.merge, reviewId, blob });
}

function scopeTerms(bytes: Buffer, first: number, mergedAt: number, previous?: Buffer, interrupted?: Buffer) {
	const record = remaining(previous ?? bytes);
	const { bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
		workMs, closeoutMs } = record;
	let { start: requestedStart, expiresAt } = record;
	type History = ReturnType<typeof retiredReview> & { start: number; expiresAt: number };
	let historical: History | undefined;
	let stopped: History | undefined;
	if (previous) {
		assert(interrupted);
		const { start, expiresAt: end } = JSON.parse(bytes.toString("utf8"));
		// The acquisition was consumed. Only the remaining fifteen allocations
		// are reviewed, without a new binding, clock credit or sub-allocation.
		const { acquire: _used, ...steps } = workMs;
		const past = JSON.parse(interrupted.toString("utf8"));
		const prior = { purpose: "6045-p3-initial-measurement", creation, prepared: record.prepared,
			start: past.start, expiresAt: past.expiresAt, closeoutMs, workMs: steps };
		assert(positive(past.start) && positive(past.expiresAt) && Math.max(interruption.mergedAt, past.start) < past.expiresAt &&
			past.expiresAt - past.start <= 86_400_000 && interrupted.equals(Buffer.from(JSON.stringify(prior, null, 2) + "\n")));
		stopped = Object.freeze({ ...retiredReview(interruption, interruptedPath, interrupted),
			start: Math.max(interruption.mergedAt, past.start), expiresAt: past.expiresAt });
		const next = { purpose: "6045-p3-next-measurement", creation, interruption, prepared: record.prepared,
			start, expiresAt: end, closeoutMs, workMs: steps };
		// The old calendar is historical, not an authority or a waiting period.
		// Only the new merge can run. Before render the original holders must
		// independently establish retirement and the exclusive group fence.
		assert(first > 0 && positive(start) && positive(end) && end > start &&
			end - start <= 86_400_000 && bytes.equals(Buffer.from(JSON.stringify(next, null, 2) + "\n")));
		historical = Object.freeze({ ...retiredReview(creation, path, previous), start: Math.max(creation.mergedAt, requestedStart), expiresAt });
		assert(historical.start < expiresAt && historical.start <= interruption.mergedAt &&
			(!mergedAt || mergedAt > interruption.mergedAt));
		requestedStart = start;
		expiresAt = end;
	}
	// Each value covers the entire reviewed step (including all nodes).
	// Reserve the current step, its successors and exactly one closeout.
	const start = Math.max(mergedAt, requestedStart);
	const lead = (index: number) => actions.slice(index, -1).reduce((ms, name) => ms + workMs[name], 0);
	const finalStart = expiresAt - closeoutMs - workMs.final;
	const applyDeadline = finalStart - lead(actions.indexOf("apply"));
	assert(Object.values(workMs).every(positive) && start < applyDeadline - lead(previous ? 1 : 0));
	// Both policy changes run inside the per-node probe loop. Neither
	// command proves that the other nodes are finished. At admission the
	// publisher cannot authenticate a completed all-node set, and no
	// reviewed fraction exists for a single node or a single sample.
	const interleaved = actions[first] === "retire-deny" || actions[first] === "retire-recovery";
	const beforeFinal = lead(interleaved ? actions.indexOf("probe") : first);
	const deadline = finalStart - beforeFinal;
	return { beforeFinal, terms: { bindingSha256, namespaceUidSha256, installationSha256, configurationVersion, materialVersion,
		start, expiresAt, closeoutMs, deadline, applyDeadline, ...(historical && { creation: historical, interruption: stopped, requestedStart }) } };
}

function canonicalBytes(encoded: string, size: number) {
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.length === size && encoded === bytes.toString("base64"));
	return bytes;
}

function statementKey(pin: string) {
	const spki = canonicalBytes(pin, 44);
	const key = createPublicKey({ key: spki, format: "der", type: "spki" });
	assert(key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type: "spki" }).equals(spki));
	return key;
}
function verifyStatement(pin: string, body: string, signature: string) {
	assert(verify(null, Buffer.from(body, "utf8"), statementKey(pin), canonicalBytes(signature, 64)));
}

// Each statement authenticates its own place in the same reservation.
// The old measurement stop applies to the first two statements only.
// No prior key or unused calendar time can authorize a new operation.
function remainingAuthority(mergedAt: number, previousStop: number, closeout: number, tail: number) {
	const pins = [retiredAuthority, previousAuthority, stoppedAuthority, lastAuthority, ratified].flatMap(value => [value.spki, value.releaseSpki, value.networkSpki]);
	assert(new Set(pins).size === 15 && lastAuthority.base === pilotInstall.sha && stoppedAuthority.base === previousExecution.sha && closeout === 3_600_000 && previousAuthority.base === permitOrigin.sha &&
		ratified.base === firstSubmitParent);
	for (const key of pins) statementKey(key);
	const read = (value: typeof retiredAuthority | typeof previousAuthority | typeof stoppedAuthority | typeof lastAuthority | typeof ratified,
		identity: { purpose: string; repository: string; pr: number } |
			{ purpose: string; repository: string; issue: number; predecessorSha: string }) => {
		verifyStatement(value.spki, value.body, value.signature);
		const { originalIssuedAt, issuedAt, validFrom, expiresAt, stopNewAt } = JSON.parse(value.body);
		const expected = {
			...identity, measurement: measured.merge, reservedAt: reservation.reservedAt, evidence: reservation.evidence,
			application: p3Application, prepared: { run: 51381248649, attempt: 1 }, deliveryStep: 28,
			originalIssuedAt, sameUnusedAllocation: true, templates: templates.map(templateId => ({ templateId, count: 1 })),
			issuedAt, validFrom, expiresAt, stopNewAt, closeoutMs: closeout,
		};
		assert(value.body === JSON.stringify(expected) && [originalIssuedAt, issuedAt, validFrom, expiresAt, stopNewAt].every(millis) &&
			originalIssuedAt <= reservation.reservedAt && reservation.reservedAt < issuedAt &&
			issuedAt <= validFrom && validFrom < stopNewAt && stopNewAt < expiresAt &&
			expiresAt - validFrom <= 86_400_000);
		return { originalIssuedAt, issuedAt, validFrom, expiresAt, stopNewAt };
	};
	const first = read(retiredAuthority, { purpose: "6045-p3-first-submit-remaining-v1", repository, pr: 6185 });
	const prior = read(previousAuthority, {
		purpose: "6045-p3-first-submit-remaining-v2", repository, issue: 6192, predecessorSha: permitOrigin.sha,
	});
	assert(first.validFrom <= previousStop && first.validFrom <= permitOrigin.mergedAt && permitOrigin.mergedAt < first.stopNewAt &&
		first.originalIssuedAt === prior.originalIssuedAt && permitOrigin.mergedAt < prior.issuedAt &&
		prior.validFrom < previousStop && prior.validFrom <= first.stopNewAt && prior.validFrom <= previousExecution.mergedAt);
	const priorStop = Math.min(prior.stopNewAt, prior.expiresAt - tail);
	const stopped = read(stoppedAuthority, {
		purpose: "6045-p3-first-submit-remaining-v3", repository, issue: 6195, predecessorSha: previousExecution.sha,
	});
	assert(prior.originalIssuedAt === stopped.originalIssuedAt && previousExecution.mergedAt < stopped.issuedAt &&
		stopped.issuedAt <= stoppedExecution.mergedAt && stopped.validFrom < priorStop);
	const last = read(lastAuthority, {
		purpose: "6045-p3-first-submit-remaining-v4", repository, issue: 6197, predecessorSha: pilotInstall.sha,
	});
	assert(stopped.originalIssuedAt === last.originalIssuedAt && pilotInstall.mergedAt < last.issuedAt &&
		last.issuedAt <= lastExecution.mergedAt && last.validFrom < Math.min(stopped.stopNewAt, stopped.expiresAt - tail,
			Date.parse("2026-12-30T06:30:00Z")) && last.stopNewAt <= Date.parse("2026-12-30T16:15:00Z") &&
		last.expiresAt <= Date.parse("2026-12-30T19:15:00Z"));
	const next = read(ratified, {
		purpose: "6045-p3-first-submit-remaining-v5", repository, issue: 6199, predecessorSha: firstSubmitParent,
	});
	assert(last.originalIssuedAt === next.originalIssuedAt && lastExecution.mergedAt < next.issuedAt &&
		next.issuedAt <= mergedAt && next.validFrom < Math.min(last.stopNewAt, last.expiresAt - tail,
			Date.parse("2026-12-30T09:15:00Z")) && next.stopNewAt <= Date.parse("2026-12-31T01:15:00Z") &&
		next.expiresAt <= Date.parse("2026-12-31T04:15:00Z"));
	return next;
}

function executionTerms(bytes: Buffer, first: number, mergedAt: number, previous: Buffer | undefined,
	interrupted: Buffer | undefined, submission: boolean) {
	const original = scopeTerms(bytes, first, submission ? measured.mergedAt : mergedAt, previous, interrupted);
	if (!submission) return { ...original, measurement: undefined };
	const { terms, beforeFinal } = original;
	assert(first >= actions.indexOf("deploy") && terms.interruption && terms.requestedStart && previous && interrupted);
	const initial = scopeTerms(bytes, actions.indexOf("reserve"), measured.mergedAt, previous, interrupted);
	checkSchedule(initial.terms, initial.beforeFinal, reservation.reservedAt);
	const { originalIssuedAt, validFrom, expiresAt, stopNewAt } = remainingAuthority(mergedAt, terms.applyDeadline,
		terms.closeoutMs, terms.expiresAt - terms.applyDeadline);
	const measurement = Object.freeze({ ...retiredReview(measured, measurementPath, bytes),
		reservedAt: reservation.reservedAt, start: terms.start, requestedStart: terms.requestedStart,
		previousStop: terms.applyDeadline, originalIssuedAt, mergedAt });
	// Never change the reservation or take this credit again after Prepare.
	assert(JSON.parse(bytes.toString()).workMs.prepare === 600 * minute);
	const saved = first <= actions.indexOf("prepare") ? (600 - prepareMinutes - candidateMinutes) * minute : 0;
	const start = Math.max(mergedAt, validFrom);
	const deadline = expiresAt - (terms.expiresAt - terms.deadline) + saved;
	const applyDeadline = Math.min(stopNewAt, expiresAt - (terms.expiresAt - terms.applyDeadline));
	assert(start < applyDeadline);
	return { beforeFinal: beforeFinal - saved, measurement, terms: { ...terms, start, deadline, applyDeadline, expiresAt } };
}

// A native association is verified by this invocation, never supplied
// by a caller. The original publisher's subprocess is a separate reader.
const submissions = new WeakSet<object>();
export function isFirstSuccessor(scope: P3Scope) {
	return submissions.has(scope) && scope.merge === permitOrigin.sha && !retiredHeads.includes(scope.executorSha) &&
		scope.blob === gitBlob(authorization) && scope.measurement?.executorSha === measured.merge;
}

const submissionLead = new WeakMap<object, number>();
// A later stage uses the same authenticated object and the same absolute
// suffix as the admission check. Only the two protected continuations
// below can defer that check until they have verified their originals.
function readScope(get: Get, executorSha: string, action: P3Action, now: number, verifyLocal?: VerifyLocal,
	continuation?: "prepare" | "model") {
	try {
		const first = actions.indexOf(action);
		assert(first >= 0 && positive(now));
		const { merge, blob, reviewedHead, mergedAt, reviewId, bytes, previous, interrupted, firstSubmit, prNumber } =
			reviewedAddition(get, executorSha, action, verifyLocal);
		const { terms, beforeFinal, measurement } = executionTerms(bytes, first, mergedAt, previous, interrupted, !!firstSubmit);
		const scope = Object.freeze({ action, merge, blob: firstSubmit ?? blob, reviewedHead, reviewId, executorSha,
			sourceSha: p3Application, ...terms, start: Math.max(terms.start, mergedAt),
			...(measurement && { measurement, submissionPr: prNumber }) });
		if (measurement) submissions.add(scope);
		if (action === "deploy" && measurement) submissionLead.set(scope,beforeFinal);
		if (continuation) assert(action === continuation);
		else checkSchedule(scope, beforeFinal, now);
		return { scope, beforeFinal, bytes };
	} catch { throw new Error(invalid); }
}

// Bind even shallow hosted checkouts to the exact old blob authenticated
// at the fixed creation merge, in addition to the current reviewed file.
function verifyCheckout(addition: ReturnType<typeof checkoutAddition>, scope: P3Scope) {
	if (scope.measurement) assert(readFileSync(localFile(firstSubmitPath)).equals(authorization) &&
		gitBlob(authorization) === scope.blob);
	assert(gitBlob(addition.bytes) === (scope.measurement?.blob ?? scope.blob) &&
		(addition.previous ? gitBlob(addition.previous) === scope.creation?.blob &&
				gitBlob(addition.interrupted) === scope.interruption?.blob : !scope.creation && !scope.interruption));
}

// This receipt belongs to the one POST made by the original publisher.
// The signing key never enters a hosted job. The recorder may only copy
// the three lines. Neither its identity nor the text can select a key.
const workflow = ".github/workflows/deploy-preview.yml";
const ref = "refs/heads/main";
const networkTitle = "P3-First-Submit-Network-v2";
const renewalTitle = "P3-First-Submit-Receipt-v2";
const millis = (v: number) => positive(v) && String(v).length === 13;
export type FirstNetworkRecord = { networkEvidenceId: number; networkEvidence: string };

// Only the installation holder is competent to attest the measurements.
// The signer's canonical text predates creation of the record, so the
// native ID is bound outside the text by the holder and publisher.
const firstNetworkLifetime = 21 * 60 * minute;
export function verifyFirstNetwork(scope: P3Scope, raw: string, now: number) {
	assert(scope.measurement && isFirstSuccessor(scope) &&
		typeof raw === "string" && Buffer.byteLength(raw) < 2048);
	const [title, body, signature, ...extra] = raw.split("\n");
	assert(title === networkTitle && body && signature && !extra.length);
	verifyStatement(ratified.networkSpki, body, signature);
	const { p, observedAt, expiresAt, checkedAt, until, versionSignature } = JSON.parse(body);
	// p is the pre-merge permission comment, not the later network record.
	// Both the canonical source-version record and its envelope cover it.
	assert(positive(p));
	const expected = {
		purpose: "6045-p3-first-submit-network-v2", repository, pr: scope.submissionPr,
		measurement: measured.merge, reservedAt: reservation.reservedAt, evidence: reservation.evidence,
		executor: scope.executorSha, reviewedHead: scope.reviewedHead, reviewId: scope.reviewId, p,
		application: p3Application, prepared: { run: 51381248649, attempt: 1 }, round: 1,
		observedAt, expiresAt, checkedAt, until, sameInstallation: true, sameVersions: true,
		originalDataRetained: true, configurationRvAdvanced: true, materialSourceUnchanged: true,
		samePackage: true, sameInputs: true, sameOriginalEvidence: true, nodes: 4, fullCoverage: true,
		recovered: true, retired: true, sameEvidence: true, versionSignature,
	};
	assert(typeof versionSignature === "string" && canonicalBytes(versionSignature,64) && versionSignature !== signature &&
		body === JSON.stringify(expected) && [observedAt, expiresAt, checkedAt, until, now].every(millis) &&
		scope.start <= observedAt && observedAt <= checkedAt && checkedAt <= now && now < until &&
		until <= Math.min(expiresAt, scope.applyDeadline) && expiresAt - observedAt <= firstNetworkLifetime);
	return expected;
}


// This is the only copy of the installation holder's evidence available
// to the writer. Never use the public statement as a replacement for it.
// Literal bytes: uint32be(header length), compact UTF-8 header, V1, sig64.
// The header describes the sealed package and the source BEFORE its CAS.
export type FirstNetworkInput = {
	encoded: string;
	source: { uid: string; resourceVersion: string };
	configuration: { installationId: string; namespaceUid?: string; version: string; packageSha256: string };
};

function openFirstSeal(scope: P3Scope, input: FirstNetworkInput) {
	const { encoded, source, configuration } = input;
	assert(scope.measurement && isFirstSuccessor(scope) &&
		typeof encoded === "string" && encoded.length <= 1398104);
	const bytes = Buffer.from(encoded,"base64");
	assert(bytes.length <= 1024 * 1024 && bytes.length > 68 && bytes.toString("base64") === encoded);
	const end = 4 + bytes.readUInt32BE(0);
	assert(end > 4 && end <= 2052 && end < bytes.length - 64);
	const signed = bytes.subarray(0,-64);
	assert(verify(null,signed,statementKey(ratified.networkSpki),bytes.subarray(-64)));
	const header = signed.subarray(4,end);
	const { resourceVersion, nonce } = JSON.parse(header.toString("utf8"));
	const { installationId,namespaceUid,version,packageSha256 } = configuration;
	assert(typeof nonce === "string" && canonicalBytes(nonce,32) && uuid(source.uid) &&
		typeof resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(resourceVersion) &&
		version === scope.configurationVersion && namespaceUid && installationId &&
		typeof packageSha256 === "string" && /^[a-f0-9]{64}$/u.test(packageSha256));
	const expected = {
		purpose: "6045-p3-first-submit-seal-v1", measurement: measured.merge, reservedAt: reservation.reservedAt,
		executor: scope.executorSha, installationId, namespaceUid, configurationVersion: version,
		materialVersion: scope.materialVersion, packageSha256, uid: source.uid, resourceVersion, nonce,
	};
	assert(Buffer.from(JSON.stringify(expected)).equals(header));
	const evidence = signed.subarray(end);
	const value = JSON.parse(evidence.toString("utf8"));
	const observedAt = Date.parse(value.observedAt);
	const expiresAt = Date.parse(value.expiresAt);
	assert(scope.start <= observedAt && observedAt < expiresAt && expiresAt - observedAt <= firstNetworkLifetime);
	return { original:{uid:source.uid,resourceVersion}, nonce, bytes:evidence, observedAt, expiresAt };
}

// Only the installing domain ever observes RV0 as the current version.
// In the other domains a fresh response must carry RV1, never RV0.
export function firstNetworkBeforeUpdate(scope: P3Scope, input: FirstNetworkInput) {
	try {
		const sealed = openFirstSeal(scope,input);
		assert(isDeepStrictEqual(sealed.original,input.source));
		return sealed.bytes;
	} catch { throw new Error(invalid); }
}

// A complete source can be checked before the signed first POST exists.
// This is not approval to publish: the authenticated RV1 still has to match.
export function inspectFirstNetwork(scope: P3Scope, input: FirstNetworkInput) {
	try {
		const sealed = openFirstSeal(scope,input);
		assert(typeof input.source.resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(input.source.resourceVersion) &&
			sealed.original.resourceVersion !== input.source.resourceVersion);
		return { bytes:sealed.bytes,original:sealed.original };
	} catch { throw new Error(invalid); }
}

export function firstNetworkAfterUpdate(scope: P3Scope, input: FirstNetworkInput, raw: string, now: number) {
	try {
		const { versionSignature, ...record } = verifyFirstNetwork(scope,raw,now);
		const { original, nonce, bytes, observedAt, expiresAt } = openFirstSeal(scope,input);
		assert(record.observedAt === observedAt && record.expiresAt === expiresAt);
		const {uid,resourceVersion} = input.source;
		assert(typeof resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(resourceVersion) &&
			original.resourceVersion !== resourceVersion && isDeepStrictEqual(input.source,{uid,resourceVersion}));
		verifyStatement(ratified.networkSpki, JSON.stringify({
			purpose:"6045-p3-first-submit-source-version-v1",record,uid,resourceVersion,nonce,
		}),versionSignature);
		return { original, bytes, record };
	} catch { throw new Error(invalid); }
}

function checkRecord(row: any, checkedAt: number, until: number, now: number) {
	const created = timestamp(row.created_at);
	assert(row.updated_at === row.created_at && created % 1000 === 0 &&
		created >= (Math.floor(checkedAt / 1000) + 1) * 1000 && created <= now && created < until);
	return created;
}

// Always walk to a short answer, including when the known ID was first.
function reviewedRecords(scope: P3Scope, get: Get, now: () => number) {
	assert(scope.measurement);
	const since = scope.measurement.mergedAt - 1000;
	const route = "issues/6045/comments?since=" + encodeURIComponent(new Date(since).toISOString()) + "&per_page=20&page=";
	let last = 0;
	let network, receipt;
	for (let page = 1; page <= 5; page++) {
		const rows = get(route + page);
		assert(Array.isArray(rows) && rows.length <= 20);
		for (const row of rows) {
			assert(positive(row.id) && row.id > last && row.issue_url === api + "/issues/6045" &&
				row.url === api + "/issues/comments/" + row.id && typeof row.body === "string");
			last = row.id;
			const updated = timestamp(row.updated_at);
			assert(updated > since && updated >= timestamp(row.created_at) && updated <= now());
			if (row.body.includes("P3-First-Submit-Network")) {
				assert(!network && !receipt);
				network = row;
			}
			if (row.body.includes("P3-First-Submit-Receipt")) {
				assert(!receipt);
				receipt = row;
			}
		}
		if (rows.length < 20) return { network, receipt };
	}
	throw new Error(invalid);
}

export function checkFirstNetworkRecord(scope: P3Scope, locked: FirstNetworkRecord, get: Get, now: () => number) {
	const { networkEvidenceId: id, networkEvidence: raw } = locked;
	assert(positive(id));
	const { network, receipt } = reviewedRecords(scope, get, now);
	assert(!receipt && network?.id === id && network.body === raw);
	const original = get("issues/comments/" + id);
	assert(original.id === id && original.issue_url === network.issue_url && original.body === raw &&
		original.url === network.url && original.created_at === network.created_at && original.updated_at === network.updated_at);
	const signed = verifyFirstNetwork(scope, raw, now());
	const created = checkRecord(original, signed.checkedAt, signed.until, now());
	const check = () => {
		const time = now();
		assert(time >= created && time < signed.until);
		if (scope.action === "deploy") {
			const lead = submissionLead.get(scope);
			assert(lead !== undefined);
			checkSchedule(scope,lead,time,signed.until);
		}
	};
	const branch = get("branches/main");
	assert(branch.name === "main" && branch.protected === true && branch.commit.sha === scope.executorSha);
	check();
	return { checkedAt: signed.checkedAt, observedAt: signed.observedAt, expiresAt: signed.expiresAt, created, until:signed.until,check };
}

function releaseRecord(scope: P3Scope, actorId: number, run: number, raw: string, now: number, network: FirstNetworkRecord) {
	assert(scope.measurement && isFirstSuccessor(scope) &&
		ratified.releaseSpki !== ratified.spki && typeof raw === "string" && Buffer.byteLength(raw) < 4096);
	const [title, body, signature, ...extra] = raw.split("\n");
	assert(title === renewalTitle && body && signature && !extra.length && positive(network.networkEvidenceId));
	verifyStatement(ratified.releaseSpki, body, signature);
	const { checkedAt, until } = JSON.parse(body);
	const expected = {
		purpose: "6045-p3-first-submit-receipt-v2", repository, workflow, ref, pr: scope.submissionPr,
		measurement: measured.merge, reservedAt: reservation.reservedAt, evidence: reservation.evidence,
		application: p3Application, reviewedHead: scope.reviewedHead, executor: scope.executorSha,
		reviewId: scope.reviewId, slot: "p3", command: "deploy", branch: "main", browserDeclarationSha256: p3Declaration,
		actorId, run, attempt: 1, checkedAt, until,
		networkEvidenceId: network.networkEvidenceId,
	};
	const signed = verifyFirstNetwork(scope, network.networkEvidence, now);
	assert(signed.checkedAt < checkedAt && until <= signed.until);
	assert(body === JSON.stringify(expected) && positive(actorId) && positive(run) && run > 51381248649);
	assert([checkedAt,until].every(millis) && scope.start <= checkedAt && checkedAt <= now &&
		now < until && until <= scope.applyDeadline);
	return expected;
}

function verifyReceipt(scope: P3Scope, env: NodeJS.ProcessEnv, raw: string, network: FirstNetworkRecord) {
	const actorId = Number(env.GITHUB_ACTOR_ID);
	const run = Number(env.GITHUB_RUN_ID);
	assert(env.GITHUB_ACTOR_ID === String(actorId) && env.GITHUB_RUN_ID === String(run) && env.GITHUB_RUN_ATTEMPT === "1" &&
		env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_REF === ref && env.GITHUB_REF_PROTECTED === "true" && env.GITHUB_SHA === scope.executorSha &&
		env.GITHUB_WORKFLOW_REF === repository + "/" + workflow + "@" + ref &&
		p3SequenceRequest(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs, env.GITHUB_RUN_ATTEMPT));
	return releaseRecord(scope,actorId,run,raw,Date.now(),network);
}

// A historical inspection has no current window. It may match the prior
// registration only, and never authorizes another publication or patch.
export function previousNetworkSource(scope: P3Scope, actorId: number, run: number, completedAt: number,
	raw: string, network: FirstNetworkRecord, input: FirstNetworkInput) {
	try {
		const at = JSON.parse(raw.split("\n")[1]!).checkedAt;
		assert(millis(at) && at < completedAt && completedAt <= Date.now());
		releaseRecord(scope,actorId,run,raw,at,network);
		return firstNetworkAfterUpdate(scope,input,network.networkEvidence,at).original;
	} catch { throw new Error(invalid); }
}

// Apply reads the target itself. Each protected child subsequently opens
// the same original and checks it against its own native event and scope.
export function bindFirstReceipt(scope: P3Scope, env: NodeJS.ProcessEnv, original: () => string, evidence: () => FirstNetworkRecord) {
	try {
		const budget = current.get(scope);
		assert(budget && scope.measurement);
		const raw = original();
		const locked = evidence();
		const { until } = verifyReceipt(scope, env, raw, locked);
		const prior = budget.receipt;
		prior?.check();
		assert(!prior || (prior.until === until && prior.original === raw && isDeepStrictEqual(prior.network, locked)));
		budget.receipt = { until, original: raw, network: locked, check() {
			try {
				assert(original() === raw && isDeepStrictEqual(evidence(),locked));
				verifyReceipt(scope, env, raw, locked);
			} catch { throw new Error(invalid); }
		} };
		return raw;
	} catch { throw new Error(invalid); }
}

// Search only the original issue, from one second before the authenticated
// merge. GitHub filters by update time but orders by ID. A full page is
// never proof of absence, even when a candidate has already been seen.
function receiptPageScan(scope: P3Scope, env: NodeJS.ProcessEnv, end: number,
	observed: ((record: FirstNetworkRecord) => void) | undefined, quota: PublicQuota, following: () => number) {
	const { get } = publicReader(end, quota.receiptPages ?? 1, { quota, following, paged: true });
	const { network, receipt } = reviewedRecords(scope, get, () => Date.now());
	// The network record predates dispatch and cannot appear during the
	// wait. Only precheck can wait for the first publisher receipt.
	assert(network);
	const attested = verifyFirstNetwork(scope, network.body, Date.now());
	const certified = checkRecord(network, attested.checkedAt, attested.until, Date.now());
	const evidence: FirstNetworkRecord = { networkEvidenceId: network.id, networkEvidence: network.body };
	observed?.(evidence);
	if (!receipt) {
		assert(observed);
		return;
	}
	const { checkedAt, until, run, actorId } = verifyReceipt(scope, env, receipt.body, evidence);
	const recordedAt = checkRecord(receipt, checkedAt, until, Date.now());
	assert(certified <= checkedAt);
	return { id: receipt.id as number, raw: receipt.body as string, checkedAt, recordedAt, until, run, actorId, evidence };
}

function recheckSubmission(scope: P3Scope, end: number, quota: PublicQuota, following?: () => number) {
	const { get, checkMain } = publicReader(Math.min(end, performance.now() + 20_000), 3, { quota, following });
	const review = checkedReview(get, scope.executorSha);
	assert(isFirstSuccessor(scope) && review.first && review.pr.number === scope.submissionPr && review.reviewedHead === scope.reviewedHead && review.mergedAt === scope.measurement?.mergedAt &&
		scope.reviewId === reviewIdentity(review, firstSubmitPath, scope.executorSha, scope.blob));
	checkMain(scope.executorSha);
	assert(performance.now() < end);
}

// The ten minute job limit also covers checkout and setup. Never renew it
// on a scan, a missing receipt, or re-reading the held sources. A single
// complete scan is bounded separately from the three executor reads.
export function firstSubmissionReceipt(scope: P3Scope, env: NodeJS.ProcessEnv, until: number, recheckSource?: () => void,
	input?: FirstNetworkInput & { observedAt: number }) {
	try {
		assert(scope.measurement && current.has(scope) && input &&
			(scope.action === "precheck" ? !!recheckSource : scope.action === "publish" && !recheckSource));
		const budget = current.get(scope)!;
		const { quota } = budget;
		assert(quota);
		const limit = Math.min(scope.deadline, Math.min(scope.applyDeadline, until) - budget.beforeFinal);
		const end = performance.now() + Math.min(limit - Date.now(), 600_000 - process.uptime() * 1000);
		const left = () => Math.min(end - performance.now(), limit - Date.now());
		let fixed: FirstNetworkRecord | undefined;
		const compare = (record: FirstNetworkRecord) => {
			assert(!fixed || isDeepStrictEqual(record,fixed));
			const {record:signed} = firstNetworkAfterUpdate(scope,input,record.networkEvidence,Date.now());
			assert(signed.observedAt === input.observedAt && signed.expiresAt === until);
			reviewedP3Window(scope,signed.until);
			fixed = record;
		};
		const scan = (reserve: number) => {
			reviewedP3Window(scope, until);
			const time = Math.min(25_000, left() - reserve);
			assert(time > 0);
			return receiptPageScan(scope, env, performance.now() + time, compare, quota,
				() => 3 + (reserve === 65_000 ? quota.receiptPages ?? 1 : 0));
		};
		// A missing marker in a complete answer is the ONLY wait case.
		// Allow time for readbacks, a second scan, PR/Gate/main and output.
		let receipt = scan(recheckSource ? 65_000 : 0);
		while (!receipt && recheckSource) {
			// Another wait now implies another complete scan before the final one.
			requirePublicReads(quota, 2 * (quota.receiptPages ?? 1) + 3);
			assert(left() > 95_000);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
			receipt = scan(65_000);
		}
		assert(receipt && isDeepStrictEqual(fixed,receipt.evidence));
		if (recheckSource) {
			requirePublicReads(quota, (quota.receiptPages ?? 1) + 3);
			recheckSource();
			assert(isDeepStrictEqual(scan(21_000), receipt));
			recheckSubmission(scope, end - 1000, quota);
		} else {
			// The existing final window.check() runs after the full source
			// reread and immediately before the sole conditional PATCH. Never
			// pass a token, accept a caller's flag, or read the ZIP here.
			const original = receipt;
			const publishBy = Math.min(limit, receipt.until - budget.beforeFinal);
			assert(!budget.candidate && budget.beforeFinal === 255 * 60_000);
			budget.candidate = () => {
				const stop = Math.min(end, performance.now() + Math.min(20_000,publishBy - Date.now()));
				assert(performance.now() < stop);
				const { get } = publicReader(stop, 3, { quota, single: true });
				const time = candidateTimeline(get, scope.executorSha, original.run, publishBy, true);
				assert(original.recordedAt <= time.preparation.precheckEnd);
				assert(performance.now() < stop && left() > 0 && Date.now() < publishBy);
			};
		}
		assert(left() > (recheckSource ? 1000 : 0));
		return bindFirstReceipt(scope, env, () => receipt.raw, () => receipt.evidence);
	} catch { throw new Error(invalid); }
}

export function currentNetworkRecord(scope: P3Scope) {
	const held = current.get(scope)?.receipt;
	assert(held,invalid);
	held.check();
	return held.network;
}

// Include every status. With a total of one, exactly one complete page and the named
// original must agree; an additional page or attempt is already a conflict.
function verifyParentRun(scope: P3Scope, env: NodeJS.ProcessEnv, get: Get, remaining: () => number, limit: number,
	quota: PublicQuota, following: () => number) {
	const left = () => Math.min(limit - Date.now(), remaining());
	assert(left() > 0);
	const receipt = receiptPageScan(scope, env, performance.now() + Math.min(25_000, left()), undefined, quota,
		() => 3 + following());
	assert(receipt && left() > 0);
	const runPath = "actions/runs/" + receipt.run;
	const original = get(runPath);
	const check = (run: any) => {
		assert(run.id === receipt.run && run.run_attempt === 1 && run.actor.id === receipt.actorId &&
			run.triggering_actor.id === receipt.actorId && run.event === "workflow_dispatch" &&
			run.repository.full_name === repository && run.head_repository.full_name === repository &&
			run.head_sha === scope.executorSha && run.head_branch === "main" && run.path === workflow &&
			run.status === "in_progress" && run.conclusion === null && positive(run.workflow_id) &&
			run.workflow_id === original.workflow_id && run.url === api + "/" + runPath &&
			scope.measurement && timestamp(run.created_at) >= scope.measurement.mergedAt &&
			timestamp(run.created_at) <= receipt.checkedAt);
	};
	check(original);
	assert(left() > 0);
	const route = "actions/workflows/deploy-preview.yml/runs?head_sha=" + scope.executorSha + "&per_page=100&page=1";
	const list = get(route);
	assert(list.total_count === 1);
	check(only(list.workflow_runs));
	assert(original.created_at === list.workflow_runs[0].created_at && left() > 0);
	recheckSubmission(scope, performance.now() + left(), quota, following);
	assert(left() > 0);
	const repeated = get(route);
	assert(repeated.total_count === 1 && repeated.workflow_runs[0]?.created_at === original.created_at);
	check(only(repeated.workflow_runs));
	assert(left() > 0 && Date.now() < receipt.until);
	return receipt;
}

// These three identifiers are independent of the run making the deployment.
// The ZIP and daily.json are read only by Candidate. No token, ZIP or private
// input passes to the publishing job.
const dailyRun = 52524255925;
const dailyName = "daily-gate-" + p3Application + "-1";
const confirmation = "Confirm first p3 Daily ";
function firstDaily(get: Get) {
	const path = "actions/runs/" + dailyRun;
	const run = get(path);
	assert(run.id === dailyRun && run.run_attempt === 1 && run.head_sha === upstreamHead.sha &&
		run.head_branch === "main" && run.event === "workflow_dispatch" &&
		run.path === ".github/workflows/daily-gate.yml" && run.display_title === "main | daily-gate | " + p3Application &&
		run.repository.full_name === repository && run.head_repository.full_name === repository &&
		run.status === "completed" && run.conclusion === "success" && positive(run.workflow_id));
	const finished = timestamp(run.updated_at);
	const listed = get(path + "/artifacts?name=" + dailyName + "&per_page=2");
	const item = only(listed.artifacts);
	assert(listed.total_count === 1 && positive(item.id) && item.name === dailyName && item.expired === false &&
		positive(item.size_in_bytes) && item.size_in_bytes <= 64 * 1024 && item.workflow_run.id === dailyRun &&
		item.workflow_run.head_sha === upstreamHead.sha && item.workflow_run.head_branch === "main" &&
		typeof item.digest === "string" && /^sha256:[a-f0-9]{64}$/u.test(item.digest) &&
		timestamp(item.created_at) <= finished && finished <= Date.now() && Date.now() < timestamp(item.expires_at));
	return { finished, daily: {
		run: dailyRun, attempt: 1, validatorSha: upstreamHead.sha, artifact: item.id as number, digest: item.digest as string,
	} };
}

// Read all current comments, including later pages containing a second
// approval. A previous head's approval cannot select this head's artifact.
function firstPermit(scope: P3Scope, proof: ReturnType<typeof firstDaily>, end: number, quota: PublicQuota,
	following: () => number) {
	assert(scope.measurement);
	const { get } = publicReader(Math.min(end, performance.now() + 20_000), quota.permitPages ?? 1, { quota, following, paged: true });
	const line = "P3-First-Submit: PASS " + scope.reviewedHead;
	const expected = "Daily-Artifact: " + dailyRun + "/1 " + proof.daily.artifact + " " + proof.daily.digest;
	let last = 0;
	let permit: number | undefined;
	for (let page = 1; ; page++) {
		const rows = get("issues/" + scope.submissionPr + "/comments?per_page=100&page=" + page);
		for (const row of rows) {
			assert(positive(row.id) && row.id > last && row.issue_url === api + "/issues/" + scope.submissionPr &&
				row.url === api + "/issues/comments/" + row.id && typeof row.body === "string");
			last = row.id;
			const lines = row.body.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") as string[];
			if (!lines.includes(line)) continue;
			const created = timestamp(row.created_at);
			assert(permit === undefined && row.user.id === 9312526 && row.user.login === "LichKing-2234" &&
				row.user.type === "User" && row.created_at === row.updated_at &&
				row.html_url === "https://github.com/" + repository + "/pull/" + scope.submissionPr + "#issuecomment-" + row.id &&
				created > proof.finished && created > reservation.reservedAt && created < scope.measurement.mergedAt &&
				lines.at(-1) === line && lines.at(-2) === expected &&
				lines.filter(s => /^P3-(Software|First-Submit):/u.test(s)).length === 1 &&
				lines.filter(s => /^Daily-Artifact:/u.test(s)).length === 1);
			permit = row.id;
		}
		if (rows.length < 100) break;
	}
	assert(permit && performance.now() < end);
	return permit;
}

type FirstAnswer = ReturnType<typeof verifyParentRun>;
function admission(scope: P3Scope, receipt: FirstAnswer, get: Get, remaining: () => number, quota: PublicQuota,
	following: () => number, preparation: Preparation) {
	assert(scope.measurement);
	requirePublicReads(quota, (quota.permitPages ?? 1) + following());
	const evidence = verifyFirstNetwork(scope, receipt.evidence.networkEvidence, Date.now());
	const proof = firstDaily(get);
	const permitCommentId = firstPermit(scope, proof, performance.now() + remaining(), quota, following);
	assert(permitCommentId === evidence.p && remaining() > 0 && Date.now() < receipt.until);
	return {
		measurement: measured.merge, reservedAt: reservation.reservedAt, executor: scope.executorSha,
		reviewId: scope.reviewId, permitCommentId, networkEvidenceId: receipt.evidence.networkEvidenceId, receiptId: receipt.id,
		until: Math.min(receipt.until, evidence.until, evidence.expiresAt, scope.applyDeadline), daily: proof.daily, preparation,
	};
}

// A workflow_dispatch of this exact executor has a bounded, fixed job graph.
// Never page around an ambiguity or replace a lost response with a retry.
function attemptJobs(get: Get, executor: string, run: number) {
	const route = "actions/runs/" + run + "/attempts/1/jobs?per_page=100";
	const page = get(route);
	assert(positive(page.total_count) && Array.isArray(page.jobs) && page.jobs.length === Math.min(page.total_count,100));
	const jobs = [...page.jobs];
	for (let index = 2; jobs.length < page.total_count; index++) {
		const next = get(route + "&page=" + index);
		assert(next.total_count === page.total_count && Array.isArray(next.jobs) &&
			next.jobs.length === Math.min(page.total_count - jobs.length,100));
		jobs.push(...next.jobs);
	}
	assert(page.total_count === jobs.length &&
		new Set(jobs.map(job => job.id)).size === jobs.length &&
		jobs.every(job => positive(job.id) && job.run_id === run && job.run_attempt === 1 && job.head_sha === executor));
	return jobs;
}

function succeeded(row: any) {
	assert(row.status === "completed" && row.conclusion === "success");
	const start = timestamp(row.started_at);
	const finish = timestamp(row.completed_at);
	assert(start <= finish && finish <= Date.now());
	return { start, finish };
}

function successfulSteps(job: any, names: string[]) {
	const { start, finish } = succeeded(job);
	assert(Array.isArray(job.steps));
	let previous = start;
	let number = 0;
	for (const name of names) {
		const step = only(job.steps.filter((entry: any) => entry.name === name));
		const time = succeeded(step);
		assert(positive(step.number) && step.number > number && previous <= time.start && time.finish <= finish);
		previous = time.finish;
		number = step.number;
	}
	return { start, finish };
}

// Freeze, checkpoint recovery and Resolve independently obtain the same
// two jobs. Only their native identities and original times cross processes.
function prepareStart(jobs: any[], active: boolean) {
	const precheck = only(jobs.filter(job => job.name === "precheck_browser_site"));
	const prepare = only(jobs.filter(job => job.name === "prepare"));
	const precheckEnd = successfulSteps(precheck, ["Check the selected browser site before preparing images"]).finish;
	const start = timestamp(prepare.started_at);
	assert(precheckEnd <= start && start <= Date.now());
	if (active) assert(prepare.status === "in_progress" && prepare.conclusion === null && prepare.completed_at === null);
	return { precheckJob: precheck.id as number, prepareJob: prepare.id as number, precheckEnd, prepareStart: start };
}

type Preparation = ReturnType<typeof prepareStart>;

// Success and failure are exclusive. A failed Prepare can only reconcile
// its original child until u + 360, never from the dispatch or failure time.
function prepareDeadline({ precheckEnd: s, prepareStart: u }: Preparation, publishBy: number) {
	const lead = prepareMinutes + candidateMinutes;
	const reconciliation = lead + publishLead;
	assert(s < publishBy - lead * minute && u >= s && u - s < (reconciliation - originalPrepareMinutes) * minute &&
		u + originalPrepareMinutes * minute < Math.min(s + reconciliation * minute, publishBy + publishLead * minute));
	return Math.min(s + prepareMinutes * minute, publishBy - candidateMinutes * minute);
}

function candidateTimeline(get: Get, executor: string, run: number, publishBy: number, complete: boolean) {
	const jobs = attemptJobs(get, executor, run);
	const preparation = prepareStart(jobs, false);
	const prepare = only(jobs.filter(job => job.id === preparation.prepareJob));
	const candidate = only(jobs.filter(job => job.name === "candidate / candidate"));
	const prepared = successfulSteps(prepare, ["Freeze parent source", "Upload parent source receipt",
		"Resolve preview images", "Upload resolved preview release"]);
	const deadline = Math.min(publishBy, prepared.finish + candidateMinutes * minute);
	assert(prepared.finish < prepareDeadline(preparation, publishBy) && prepared.finish <= timestamp(candidate.started_at) &&
		timestamp(candidate.started_at) <= Date.now() && timestamp(candidate.started_at) < deadline);
	if (!complete) {
		assert(candidate.status === "in_progress" && candidate.conclusion === null && candidate.completed_at === null &&
			Date.now() < deadline);
	} else {
		const { daily } = firstDaily(get);
		const label = confirmation + daily.artifact + " " + daily.digest;
		assert(only(candidate.steps.filter((row: any) => row.name.startsWith(confirmation))).name === label);
		const checked = successfulSteps(candidate, ["Admit release from its verified manifests",
			"Check first p3 upload window", "Upload Release Candidate", label]);
		assert(checked.finish < deadline && Date.now() < publishBy);
	}
	return { preparation, prepareEnd: prepared.finish, deadline };
}

// The protected caller's projection can only narrow admission. Rebuild its
// full public binding from F, the original two attestations and native run.
export function firstCandidateWindow(env: NodeJS.ProcessEnv, get: Get, remaining: () => number, limit: (end: number) => void) {
	const executor = env.GITHUB_SHA!;
	const run = Number(env.GITHUB_RUN_ID);
	assert(positive(run) && String(run) === env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT === "1" && commit(executor));
	const timeline = candidateTimeline(get, executor, run, Infinity, false);
	limit(timeline.deadline);
	const { scope, beforeFinal } = readScope(get, executor, "publish", Date.now());
	assert(scope.measurement && beforeFinal === 255 * 60_000);
	limit(Math.min(scope.deadline, scope.applyDeadline - beforeFinal));
	const quota: PublicQuota = {};
	const receipt = verifyParentRun(scope, env, get, remaining, scope.deadline, quota, () => 1);
	const publishBy = Math.min(scope.deadline, receipt.until - beforeFinal);
	const deadline = Math.min(timeline.deadline, publishBy);
	limit(deadline);
	assert(receipt.recordedAt <= timeline.preparation.precheckEnd &&
		timeline.prepareEnd < prepareDeadline(timeline.preparation, publishBy) && Date.now() < deadline);
	const expected = admission(scope, receipt, get, remaining, quota, () => 0, timeline.preparation);
	assert(remaining() > 0 && Date.now() < deadline);
	return { deadline, expected };
}

// Only Prepare owns contents:read here. The grant is never used for a PR,
// check, branch, issue, redirect, caller-selected path or alternate host.
// These are the original eleven reads, in order, with no fallback or cache.
function prepareContents(executor: string, env: NodeJS.ProcessEnv, end: number, quota: PublicQuota, following: () => number) {
	assert(commit(executor) && env.GITHUB_SHA === executor && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_RUN_ATTEMPT === "1" && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === ref && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === repository + "/" + workflow + "@" + ref);
	const token = env.GH_TOKEN;
	assert(token && /^[!-~]+$/u.test(token));
	const anonymous = publicReader(end, 3, { quota, following });
	const history = (name: string) => "commits?sha=" + executor + "&path=" + name + "&per_page=2";
	const paths = [history(path), history(originalPath)];
	let head: string | undefined;
	let left: number | undefined;
	let capacity: number | undefined;
	let count = 0;
	const get: Get = route => {
		if (route === "commits/" + executor + "/pulls?per_page=2") {
			assert(!head && count === 2);
			const rows = anonymous.get(route);
			const pr = only(rows);
			assert(submissionBase(pr.base.sha) && commit(pr.head.sha));
			successorAssociation(pr);
			head = pr.head.sha;
			paths.push(history(interruptedPath), history(measurementPath), history(firstSubmitPath),
				"commits/" + head, "commits/" + executor, "contents/" + firstSubmitPath + "?ref=" + head,
				"contents/" + measurementPath + "?ref=" + measured.merge, "contents/" + path + "?ref=" + creation.merge,
				"contents/" + interruptedPath + "?ref=" + interruption.merge);
			return rows;
		}
		if (head && route === "commits/" + head + "/check-runs?check_name=PR%20Gate&filter=all&per_page=2")
			return anonymous.get(route);
		const timeout = Math.min(5000, Math.floor(end - performance.now()));
		assert(timeout > 0 && route === paths[count]);
		const output = execFileSync("/usr/bin/curl", ["-q", "--fail", "--silent", "--proto", "=https", "--tlsv1.2",
			"--header", "@-", "--write-out",
			"\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}|%header{link}",
			api + "/" + route], {
			input: "Authorization: Bearer " + token + "\n", env: {}, encoding: "utf8", timeout,
			killSignal: "SIGKILL", maxBuffer: 512 * 1024, stdio: ["pipe", "pipe", "ignore"],
		});
		const at = output.lastIndexOf("\n");
		const status = /^200 core ([1-9]\d*) (0|[1-9]\d*)\|$/u.exec(output.slice(at + 1));
		assert(at > 0 && status && performance.now() < end);
		capacity ??= Number(status[1]);
		const available = Number(status[2]);
		assert(positive(capacity) && capacity > 60 && Number(status[1]) === capacity &&
			Number.isSafeInteger(available) && available < capacity);
		left = left === undefined ? available : Math.min(left - 1, available);
		count++;
		assert(left >= 11 - count);
		return JSON.parse(output.slice(0, at));
	};
	return { get, checkMain(sha: string) {
		assert(sha === executor && count === 11 && performance.now() < end);
		return anonymous.checkMain(sha);
	} };
}

// Freeze and Resolve run separately. The parent verifies each source,
// dispatch and uploaded receipt before it can advance to the next check.
// A different reviewed allocation has no proven subdivisions.
export function reviewedPrepareClock(executorSha: string, version: string, review: string, until: number, env: NodeJS.ProcessEnv,
	phase: "freeze" | "restore" | "resolve" = "freeze") {
	try {
		const start = Date.now();
		const end = performance.now() + 20_000;
		const quota: PublicQuota = {};
		const firstDelivery = present(firstSubmitPath);
		// Each process accounts for its own remaining calls. A restored
		// checkpoint has no selection to dispatch. Resolve always checks
		// the parent and the permit again before emitting the release.
		let parents = phase === "restore" ? 1 : 2;
		let permits = phase === "resolve" ? 2 : 1;
		const pending = (runs = parents, grants = permits) =>
			runs * (3 + (quota.receiptPages ?? 1)) + grants * (quota.permitPages ?? 1);
		const { get, checkMain } = firstDelivery ? prepareContents(executorSha, env, end, quota, pending) : publicReader(end);
		const { scope, beforeFinal, bytes } = readScope(get, executorSha, "prepare", start, undefined, "prepare");
		assert(!!scope.measurement === firstDelivery);
		const addition = checkoutAddition();
		verifyCheckout(addition, scope);
		assert(addition.bytes.equals(bytes) &&
			scope.configurationVersion === version && scope.reviewId === review);
		checkMain(executorSha);
		const allocated = JSON.parse(bytes.toString()).workMs.prepare === 600 * 60_000;
		let first: FirstAnswer | undefined;
		let preparation: Preparation | undefined;
		let workEnd = Infinity;
		let monotonicEnd = Infinity;
		const left = () => Math.min(workEnd - Date.now(), monotonicEnd - performance.now());
		const publishBy = (receipt: FirstAnswer) => Math.min(scope.deadline + (prepareMinutes + candidateMinutes) * minute,
			Math.min(until, receipt.until, scope.applyDeadline) - publishLead * minute);
		const parent = (env: NodeJS.ProcessEnv, read: Get, remaining: () => number, atOutput = false) => {
			if (!scope.measurement) return;
			try {
				// An intermediate check cannot spend Resolve's final round.
				const later = phase === "resolve" && !atOutput ? 1 : Math.max(0, parents - 1);
				const verified = verifyParentRun(scope, env, read, remaining, Math.min(scope.applyDeadline, until), quota,
					() => pending(later));
				assert(verifyFirstNetwork(scope,verified.evidence.networkEvidence,Date.now()).expiresAt === until);
				assert(!first || isDeepStrictEqual(first, verified));
				const jobs = attemptJobs(read, executorSha, verified.run);
				const frame = prepareStart(jobs, true);
				assert(verified.recordedAt <= frame.precheckEnd && frame.prepareStart <= start &&
					(!preparation || isDeepStrictEqual(preparation, frame)));
				// The last ten minutes cover upload and the native terminal answer.
				// Re-reading jobs or beginning a new substep cannot extend W.
				workEnd = Math.min(workEnd, prepareDeadline(frame, publishBy(verified)) - prepareTailMinutes * minute);
				monotonicEnd = Math.min(monotonicEnd, performance.now() + workEnd - Date.now());
				assert(remaining() > 0 && left() > 0);
				preparation = frame;
				first = verified;
				parents = later;
			} catch { throw new Error(invalid); }
		};
		const check = (minutes: number, time: number) => {
			if (scope.measurement) requirePublicReads(quota, pending());
			if (first) assert(Date.now() < first.until && left() > 0, invalid);
			const done = allocated ? minutes * 60_000 : 0;
			checkSchedule({ ...scope, deadline: scope.deadline + done }, beforeFinal - done, time,
				Math.min(until,first?.until ?? until));
		};
		const entry = (minutes: number) => {
			check(minutes, start);
			check(minutes, Date.now());
		};
		return Object.freeze({
			firstDelivery,
			parent,
			left,
			candidate: (get: Get, remaining: () => number) => {
				if (!scope.measurement) return;
				assert(first && preparation && left() > 0, invalid);
				const later = Math.max(0, permits - 1);
				const result = admission(scope, first, get, remaining, quota, () => pending(parents, later), preparation);
				assert(left() > 0, invalid);
				permits = later;
				return result;
			},
			freeze: () => entry(0),
			dispatch: () => {
				check(10, Date.now());
				if (!scope.measurement) return;
				assert(first && preparation && phase === "freeze", invalid);
				const now = Date.now();
				const stop = preparation.prepareStart + originalPrepareMinutes * minute;
				assert(now >= preparation.prepareStart && now < stop && stop < Math.min(first.until, until,
					scope.applyDeadline, publishBy(first) + publishLead * minute) &&
					now < prepareDeadline(preparation, publishBy(first)), invalid);
			},
			freezeOutput: () => check(39, Date.now()),
			resolve: () => entry(45),
			resolveOutput: () => check(firstDelivery ? prepareMinutes - prepareTailMinutes : 350, Date.now()),
		});
	} catch { throw new Error(invalid); }
}

// Each archive job starts with a verified index but no reviewed head. Use
// only that job's PR response, time budget and independently supplied pack.
function archiveAddition(executorSha: string, action: "precheck" | "publish" | "apply",
	addition: ReturnType<typeof checkoutAddition>, start: number, end: number): VerifyLocal {
	const { file, bytes, previous, interrupted } = addition;
	return (comparison, head, pr, mergedAt) => {
		assert(commit(comparison) && comparison !== head && comparison !== executorSha && head !== executorSha);
		const first = submissionBase(comparison);
		const { terms, beforeFinal } = executionTerms(bytes, actions.indexOf(action), mergedAt, previous, interrupted, first);
		assert(start >= mergedAt);
		checkSchedule(terms, beforeFinal, start);
		checkSchedule(terms, beforeFinal, Date.now());
		assert(performance.now() < end);
		const { supplyApplyHistory } = createRequire(import.meta.url)("./preview-p3-history.ts");
		assert(typeof supplyApplyHistory === "function" && !isAsyncFunction(supplyApplyHistory) && performance.now() < end);
		checkSchedule(terms, beforeFinal, Date.now());
		assert(supplyApplyHistory(executorSha, head, pr, end, first) === undefined && performance.now() < end);
		checkSchedule(terms, beforeFinal, Date.now());
		return localAddition(localRoot(executorSha, end, true), executorSha, bytes, file)(comparison, head);
	};
}

const probeReservations = new WeakMap<object, string>();
export function firstProbeReservation(scope: P3Scope) {
	const value = probeReservations.get(scope);
	assert(value && scope.measurement, invalid);
	return value;
}
const current = new WeakMap<object, { remaining: number; beforeFinal: number; quota?: PublicQuota; checkCaller?: () => void; taskDeadline?: number; candidate?: () => void; receipt?: { until: number; original: string; network: FirstNetworkRecord; check: () => void } }>();
const liveReads = 3; // Associated PR, all matching gates, protected main.
const probeReads = liveReads + 1; // The original publisher's own identity.
const publisherActions = ["acquire", "probe", "retire-deny", "retire-recovery", "seal"];

export function checkPublisherRoot(executorSha: string, end: number) {
	localRoot(executorSha, end, false);
}

type PublisherBalance = { limit: number; left: number };
type PublisherReads = {
	identity: () => PublisherBalance;
	get: (route: string) => PublisherBalance & { value: unknown };
};

// The new execution starts at the unused deploy suffix. Measurement adds
// only the three interleaved allocations. No later stage, old acquisition,
// seal, supply or elapsed sample can be used as credit for a live probe.
function independentTerms(bytes: Buffer, action: P3Action, mergedAt: number, previous?: Buffer, interrupted?: Buffer) {
	assert(previous && interrupted && ["probe", "retire-deny", "retire-recovery", "seal"].includes(action));
	const { terms, measurement, beforeFinal } = executionTerms(bytes, actions.indexOf("deploy"), mergedAt, previous, interrupted, true);
	const { workMs } = remaining(previous);
	assert(workMs.probe === 3_600_000 && workMs["retire-deny"] === 600_000 && workMs["retire-recovery"] === 600_000);
	const lead = action === "seal" ? 0 : workMs.probe + workMs["retire-deny"] + workMs["retire-recovery"];
	return { terms: { ...terms, deadline: terms.deadline - lead, measurement }, beforeFinal: beforeFinal + lead };
}

// Called inside the publisher process. Like readReviewedP3Scope, a read
// through this function never opens a window in the calling process.
export function readPublisherP3Scope(reader: PublisherReads, executorSha: string, action: P3Action,
	caller: { bindingSha256: string; start: number; expiresAt: number | null }, end: number) {
	assert(publisherActions.includes(action));
	const start = Date.now();
	const root = localRoot(executorSha, end, false);
	const addition = checkoutAddition();
	const { bytes, previous, interrupted, file } = addition;
	const independent = file === measurementPath && submissionBase(root.text("rev-parse", executorSha + "^@").trim());
	const old = scopeTerms(bytes, actions.indexOf(independent ? "deploy" : action), 0, previous, interrupted);
	assert(old.terms.bindingSha256 === caller.bindingSha256);
	// Before native PR provenance is known, check the independent upper
	// bounds only. Neither the local time nor the reservation is a merge.
	if (independent) assert(action !== "acquire" && start >= caller.start &&
		(caller.expiresAt === null || start < caller.expiresAt));
	let schedule: typeof old | undefined = independent ? undefined : old;
	const deadline = (terms: typeof old.terms) =>
		Math.min(terms.expiresAt, caller.expiresAt ?? terms.expiresAt) - (terms.expiresAt - terms.deadline);
	const check = () => {
		const now = Date.now();
		assert(performance.now() < end && (caller.expiresAt === null || now < caller.expiresAt));
		if (schedule) {
			checkSchedule(schedule.terms, schedule.beforeFinal, now);
			assert(now < deadline(schedule.terms));
		}
	};
	check();
	const local = localAddition(root, executorSha, bytes, file);
	const acquire = action === "acquire";
	const reads = acquire ? 1 + 8 : probeReads;
	// Before placement only one node is certain. Even that requires render,
	// four probes, two retirements, assembly and sealing. Zero is invalid.
	const following = acquire ? (3 + 6) * probeReads : 0;
	let count = 0;
	let cap = 0;
	let remaining = -1;
	const charge = ({ limit, left }: PublisherBalance) => {
		if (!count) cap = limit;
		assert(positive(limit) && limit === cap && Number.isSafeInteger(left) && left >= 0 && left < cap);
		// Only actual response headers can lower the allowance. Never take
		// credit for a reset or count this GET twice.
		remaining = count === 0 ? left : Math.min(remaining - 1, left);
		count++;
		assert(remaining >= reads - count + following);
	};
	check();
	charge(reader.identity());
	const read: Get = (route) => {
		check();
		const response = reader.get(route);
		charge(response);
		return response.value;
	};
	const { scope: reviewed } = readScope(read, executorSha, independent ? "deploy" : action, start, local);
	assert(!!reviewed.measurement === independent && reviewed.start >= caller.start);
	let scope = reviewed;
	if (reviewed.measurement) {
		const projected = independentTerms(bytes, action, reviewed.measurement.mergedAt, previous, interrupted);
		assert(isFirstSuccessor(reviewed) && isDeepStrictEqual(reviewed.measurement, projected.terms.measurement));
		schedule = projected;
		scope = Object.freeze({ ...reviewed, action, deadline: projected.terms.deadline });
		submissions.add(scope);
		verifyCheckout(addition, scope);
		checkSchedule(scope, projected.beforeFinal, start);
	} else assert(scope.blob === gitBlob(bytes));
	assert(schedule && start < deadline(schedule.terms));
	const taskDeadline = deadline(schedule.terms);
	const branch = read("branches/main");
	assert(count === reads && branch.name === "main" && branch.protected === true && branch.commit.sha === executorSha);
	root.checkHead();
	check();
	return { scope, taskDeadline, remaining };
}

// Keep the account, native assignment, historical intents, response bodies
// and all GitHub access inside the original local release program. No command
// includes a route, credential, caller-selected root or alternative identity.
function publisherScope(executorSha: string, action: P3Action, end: number) {
	const root = join(import.meta.dirname, "../..");
	const script = join(root, "scripts/dev-agents/p3-release.mjs");
	const run = (mode: "probe-review" | "probe-current", stop: number) => {
		const timeout = Math.floor(stop - performance.now());
		assert(commit(executorSha) && timeout > 0 && process.cwd() === root &&
			!process.env.GITHUB_ACTIONS && !process.env.GITHUB_WORKFLOW_REF && !process.env.KUBERNETES_SERVICE_HOST);
		const { HOME, CODEX_THREAD_ID, ORCA_AGENT_SESSION_ID, ORCA_TERMINAL_HANDLE, ORCA_STRUCTURED_SESSION } = process.env;
		return execFileSync(process.execPath, [script, mode, action, executorSha], {
			cwd: root, env: { HOME, CODEX_THREAD_ID, ORCA_AGENT_SESSION_ID, ORCA_TERMINAL_HANDLE, ORCA_STRUCTURED_SESSION },
			timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4096,
		});
	};
	const result = JSON.parse(run("probe-review", end));
	const scope: ReturnType<typeof readReviewedP3Scope> = Object.freeze(result.scope);
	const { remaining, stamp, taskDeadline } = result;
	assert(scope.executorSha === executorSha && scope.action === action && positive(taskDeadline) &&
		taskDeadline <= scope.deadline && /^[a-f0-9]{64}$/u.test(stamp) &&
		Number.isSafeInteger(remaining) && remaining >= 0 && performance.now() < end);
	const addition = checkoutAddition();
	const { bytes, previous, interrupted } = addition;
	const { beforeFinal, terms } = scope.measurement
		? independentTerms(bytes, action, scope.measurement.mergedAt, previous, interrupted)
		: scopeTerms(bytes, actions.indexOf(action), scope.start, previous, interrupted);
	if (previous || scope.creation) assert(isDeepStrictEqual(terms.creation, scope.creation) &&
		Object.entries(terms).every(([key, value]) => isDeepStrictEqual(Reflect.get(scope, key), value)));
	if (scope.measurement) {
		assert(scope.merge === permitOrigin.sha && !retiredHeads.includes(executorSha) && scope.measurement.executorSha === measured.merge &&
			scope.submissionPr && positive(scope.submissionPr) && scope.submissionPr > 6199 &&
			typeof result.reservation === "string" && /^[a-f0-9]{64}$/u.test(result.reservation));
		submissions.add(scope);
		probeReservations.set(scope,result.reservation);
	}
	verifyCheckout(addition,scope);
	assert(Date.now() < taskDeadline && performance.now() < end);
	checkSchedule(scope, beforeFinal, Date.now());
	const checkCaller = () => {
		const stop = performance.now() + 20_000;
		try { assert(JSON.parse(run("probe-current", stop)) === stamp && performance.now() < stop); }
		catch { throw new Error(invalid); }
	};
	current.set(scope, { remaining: action === "acquire" ? -1 : remaining, beforeFinal, checkCaller, taskDeadline });
	return scope;
}

// Position determines the read quota only. A child must separately
// reconstruct the completed prefix before it can deduct any work.
export type P3ApplyProgress =
	| { point: "writer"; completed: readonly string[]; templateId: string }
	| { point: "outer" | "runner"; templateId: string }
	| { point: "pending" | "batch" | "final" };

// A stop on any template ends the job. Before starting it we must still be
// able to finish the successful path, including the post-archive render.
const templates = ["codex", "claude", "opencode", "pi"];
type ApplyCheck = [P3Action, P3ApplyProgress?];
const applyChecks: ApplyCheck[] = [
	["apply"], ["pending", { point: "pending" }], ["model", { point: "batch" }],
	...templates.flatMap((templateId, index): ApplyCheck[] => [
		["model", { point: "writer", templateId, completed: templates.slice(0, index) }],
		["model", { point: "outer", templateId }],
		["model", { point: "runner", templateId }],
	]),
	["final", { point: "final" }],
];

function requiredReads(action: P3Action, progress?: P3ApplyProgress) {
	if (!applyChecks.some(([name]) => name === action)) {
		assert(progress === undefined);
		return liveReads;
	}
	const at = applyChecks.findIndex(([name, position]) => name === action && isDeepStrictEqual(progress, position));
	assert(at >= 0);
	return (applyChecks.length - at) * liveReads;
}

type PublicQuota = { left?: number; receiptPages?: number; permitPages?: number };
function requirePublicReads(quota: PublicQuota, count: number) {
	assert(quota.left !== undefined && quota.left >= count, invalid);
}
function publicReader(end: number, required?: number, options: {
	quota?: PublicQuota; following?: () => number; firstFollowing?: number; paged?: boolean; single?: boolean;
} = {}) {
	const footer = required !== undefined
		? "\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}"
		: "\n%{http_code}";
	const quota = options.quota ?? {};
	let following = options.following ?? (() => 0);
	let reads = 0;
	const get: Get = route => {
		const timeout = Math.min(5000, Math.floor(end - performance.now()));
		assert(timeout > 0);
		const links = options.paged || options.single;
		if (quota.left !== undefined) requirePublicReads(quota, Math.max(1, (required ?? 1) - reads) + following());
		const output = execFileSync("/usr/bin/curl", ["-q", "--fail", "--silent", "--proto", "=https", "--tlsv1.2",
			"--write-out", links ? footer + "|%header{link}" : footer, `${api}/${route}`], {
			env: {}, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 512 * 1024,
		});
		const at = output.lastIndexOf("\n");
		assert(at > 0 && performance.now() < end);
		const response = output.slice(at + 1);
		const value = JSON.parse(output.slice(0, at));
		const split = links ? response.indexOf("|") : response.length;
		assert(split > 0);
		const status = response.slice(0, split);
		const jobs = options.single && route.includes("/attempts/1/jobs?");
		if (options.single && !jobs) assert(split === response.length - 1);
		if (options.paged || jobs) {
			const pageSize = route.startsWith("issues/6045/comments?") ? 20 : 100;
			const link = response.slice(split + 1);
			const relations = link ? link.split(",").map(field => {
				const part = /^\s*<[^<>]+>;\s*rel="(first|prev|next|last)"\s*$/u.exec(field);
				assert(part);
				return part[1];
			}) : [];
			assert(new Set(relations).size === relations.length);
			if (jobs) {
				const page = Number(new URLSearchParams(route.split("?")[1]).get("page") ?? 1);
				const more = value.total_count > page * pageSize;
				assert(positive(page) && positive(value.total_count) && relations.includes("next") === more);
				required = Math.ceil(value.total_count / pageSize) + 2; // Daily and its artifact
			} else {
				assert(Array.isArray(value) && value.length <= pageSize && (!relations.includes("next") || value.length === pageSize));
				// A full page requires another read, even without a Link.
				// Charge that page to this scan and every remaining scan
				// of the same issue, without caching a single response.
				const key = pageSize === 20 ? "receiptPages" : "permitPages";
				const pages = reads + 1 + Number(value.length === pageSize);
				quota[key] = Math.max(quota[key] ?? 1, pages);
				required = value.length === pageSize ? quota[key] : pages;
			}
		}
		if (required !== undefined) {
			// Only the current response can lower the remaining allowance.
			// No quota request, 304 credit, reset wait or cross-command cache.
			const budget = /^200 core 60 (0|[1-9]\d?)$/u.exec(status);
			assert(budget && Number(budget[1]) < 60);
			const available = Number(budget[1]);
			quota.left = quota.left === undefined ? available : Math.min(quota.left - 1, available);
			if (reads === 0 && options.firstFollowing && submissionBase(value?.[0]?.base?.sha))
				following = () => options.firstFollowing!;
			reads++;
			// The response already accounts for this GET. Include the rest
			// of this round and every mandatory round still in this job.
			requirePublicReads(quota, Math.max(0, required - reads) + following());
		} else assert(status === "200");
		assert(performance.now() < end);
		return value;
	};
	function checkMain(executorSha: string) {
		const branch = get("branches/main");
		assert(branch.name === "main" && branch.protected === true && branch.commit.sha === executorSha);
		assert(required === undefined || (reads === liveReads && performance.now() < end));
		return quota.left ?? -1;
	}
	return { get, checkMain };
}

// Require a full installer checkout. Never use a downloaded file or the
// install archive's history supplier as a fallback.
function postInstallAddition(executorSha: string, end: number, provider?: PairProvider) {
	const file = provider === undefined ? postInstallPath : pairPaths[provider];
	const root = localRoot(executorSha, end, true);
	const { git, text, history } = root;
	assert(text("cat-file", "-t", executorSha) === "commit\n");
	const merge = history(executorSha, file);
	const install = history(executorSha, path);
	assert(history(executorSha, originalPath) === originalMerge && history(install, originalPath) === originalMerge &&
		history(merge, path) === install);
	const installed = text("ls-tree", "-z", install, "--", path);
	// Only the new measurement can lead to an installed Apply. A removal
	// must not turn a stopped or partial chain into an older installation.
	const entries = text("ls-tree", "-z", executorSha, "--", interruptedPath, measurementPath, path);
	assert(installed.startsWith("100644 blob ") && text("cat-file", "-t", install + ":" + path) === "blob\n" &&
		entries.endsWith(installed));
	const measurement = install === creation.merge ? history(executorSha, measurementPath) : undefined;
	if (measurement) {
		const prior = text("ls-tree", "-z", interruption.merge, "--", interruptedPath);
		const current = text("ls-tree", "-z", measurement, "--", measurementPath);
		assert(prior.startsWith("100644 blob ") && current.startsWith("100644 blob ") && entries === prior + current + installed &&
			history(executorSha, interruptedPath) === interruption.merge && history(merge, measurementPath) === measurement &&
			history(measurement, interruptedPath) === interruption.merge && history(measurement, path) === creation.merge);
	} else assert(entries === installed);
	const bytes = git("cat-file", "blob", executorSha + ":" + file);
	const record = JSON.parse(bytes.toString("utf8"));
	if (provider === undefined) assert(record.purpose === "6045-p3-post-install-ordinary");
	else assert(record.purpose === "6045-p3-post-install-pair" && record.provider === provider);
	assert(bytes.equals(Buffer.from(JSON.stringify(record, null, 2) + "\n")));
	const verify = localAddition(root, merge, bytes, file);
	const verifyLocal = (base: unknown, head: string) => {
		const addition = verify(base, head);
		if (measurement) assert(history(head, measurementPath) === measurement && history(head, interruptedPath) === interruption.merge);
		assert(history(head, path) === install &&
			text("ls-tree", "-z", executorSha, "--", file) ===
			`100644 blob ${addition.blob}\t${file}\0`);
		return addition;
	};
	return { file, merge, verifyLocal, checkHead: root.checkHead };
}

// Provenance only. A later protected main can carry the same reviewed record,
// but cannot restart it. No entry in the install window's authority map.
function readPostInstallOrigin(executorSha: string, provider?: PairProvider) {
	try {
		const end = performance.now() + 20_000;
		const { file, merge, verifyLocal, checkHead } = postInstallAddition(executorSha, end, provider);
		const { get, checkMain } = publicReader(end, liveReads);
		const { pr, reviewedHead, mergedAt, local, gate, completedAt } = checkedReview(get, merge, verifyLocal);
		const base: string = pr.base.sha;
		const number: number = pr.number;
		const gateId: number = gate.id;
		// The squash identifies the merged PR and its reviewed head. A Gate
		// can list no PRs after merge. Any listed link must agree with both.
		const links = gate.pull_requests;
		assert(local && mergedAt <= Date.now() && Array.isArray(links));
		if (links.length) {
			const link = only(links);
			assert(link.number === number && link.url === `${api}/pulls/${number}` &&
				link.head.sha === reviewedHead && link.base.ref === "main" && link.base.sha === base);
		}
		const { blob, bytes } = local;
		const reviewId = digest([repository, file, String(number), base, reviewedHead,
			String(gateId), String(completedAt), merge, String(mergedAt), blob]);
		checkHead();
		checkMain(executorSha);
		return Object.freeze({ executorSha, base, reviewedHead, merge, pr: number, mergedAt, gateId, completedAt,
			blob, get bytes() { return Buffer.from(bytes); }, reviewId });
	} catch { throw new Error(invalid); }
}

export function readP3PostInstallOrigin(executorSha: string) {
	return readPostInstallOrigin(executorSha);
}

// Both adoption and withdrawal refer to the same addition. The caller must
// select the provider from the verified predecessor, never from the record.
export function readP3PairOrigin(executorSha: string, provider: PairProvider) {
	if (typeof provider !== "string" || !Object.hasOwn(pairPaths, provider)) throw new Error(invalid);
	return readPostInstallOrigin(executorSha, provider);
}

// Only a verified batch with a reviewed per-template allocation sends a
// prefix to its children. The quota position alone cannot opt a job in.
const apportioned = new WeakSet<object>();
export function hasModelShares(batch: P3Scope) {
	return apportioned.has(batch);
}

// Protected jobs have the verified executor tree but not necessarily Git
// history. No caller-selected origin, credential, redirect or retry.
export function currentP3Scope(executorSha: string, action: P3Action, progress?: P3ApplyProgress, proof?: import("./preview-p3-model-prefix.ts").ModelProof) {
	try {
		const end = performance.now() + 20_000;
		const start = Date.now();
		const required = requiredReads(action, progress);
		if (publisherActions.includes(action)) return publisherScope(executorSha, action, end);
		const addition = checkoutAddition();
		const tree = addition.bytes;
		// Both renders and every model process verify the second checkout.
		const executor = action === "pending" || action === "model" || action === "final" ||
			(addition.previous && (action === "configuration" || action === "materials"));
		const verifyLocal = action === "apply" || action === "precheck" || action === "publish"
			? archiveAddition(executorSha, action, addition, start, end) :
			executor ? localAddition(localRoot(executorSha, end, true), executorSha, tree, addition.file) : undefined;
		const quota: PublicQuota = {};
		const { get, checkMain } = publicReader(end, verifyLocal ? required : undefined, {
			quota, firstFollowing: action === "precheck" ? 5 : action === "publish" ? 4 : 0,
		});
		if (proof) {
			assert(action === "model" && progress && "templateId" in progress && verifyLocal);
			const { scope, beforeFinal, bytes } = readScope(get, executorSha, action, start, verifyLocal, "model");
			verifyCheckout(addition, scope);
			assert(tree.equals(bytes) && proof.approval.executorSha === executorSha && proof.approval.attempt === "1" &&
				proof.approval.reviewId === scope.reviewId && positive(proof.approval.deadline) &&
				scope.start <= start && start < Math.min(scope.applyDeadline, proof.approval.deadline));
			assert(JSON.parse(bytes.toString()).workMs.model === 80 * 60_000);
			checkMain(executorSha);
			// Read only the existing local originals, after independent
			// verification of the reviewed head, quota and protected main.
			const { checkedModelPrefix }: typeof import("./preview-p3-model-prefix.ts") =
				createRequire(import.meta.url)("./preview-p3-model-prefix.ts");
			const count = checkedModelPrefix(proof, scope.reviewId, scope.start, progress.templateId);
			const done = count * 20 * 60_000;
			const adjusted = Object.freeze({ ...scope, deadline: scope.deadline + done });
			checkSchedule(adjusted, beforeFinal - done, start, proof.approval.deadline);
			checkSchedule(adjusted, beforeFinal - done, Date.now(), proof.approval.deadline);
			assert(performance.now() < end);
			if (isFirstSuccessor(scope)) submissions.add(adjusted);
			current.set(adjusted, { remaining: -1, beforeFinal: beforeFinal - done });
			return adjusted;
		}
		const { scope, beforeFinal } = readScope(get, executorSha, action, start, verifyLocal);
		if (action === "model" && progress?.point === "batch" && JSON.parse(tree.toString()).workMs.model === 80 * 60_000)
			apportioned.add(scope);
		verifyCheckout(addition, scope);
		checkMain(executorSha);
		checkSchedule(scope, beforeFinal, Date.now());
		assert(!verifyLocal || performance.now() < end);
		current.set(scope, { remaining: -1, beforeFinal, quota });
		return scope;
	} catch { throw new Error(invalid); }
}

export type P3Scope = ReturnType<typeof currentP3Scope>;

export function checkProbeBudget(scope: P3Scope, subsequentCommands: number) {
	assert(Number.isSafeInteger(subsequentCommands) && subsequentCommands >= 0 &&
		(current.get(scope)?.remaining ?? -1) >= probeReads * subsequentCommands, invalid);
}

// Only the fixed production transport can open a window. A comparison with a
// historical intent, a copied object or an earlier upper bound cannot do so.
export function reviewedP3Window(scope: P3Scope, until = scope.applyDeadline) {
	// Neither the pending nor the final render can renew Apply's original cap.
	const budget = current.get(scope);
	assert(budget, invalid);
	// The installer waiting for a first handoff must enforce the same absolute
	// suffix bound even after the child has exited. No new clock is opened.
	const deadline = Math.min(scope.deadline, scope.applyDeadline, until, budget.taskDeadline ?? scope.deadline,
		budget.receipt?.until ?? scope.applyDeadline,
		probeReservations.has(scope) ? Math.min(until,scope.applyDeadline) - budget.beforeFinal : Infinity);
	const check = () => {
		budget.receipt?.check();
		checkSchedule(scope, budget.beforeFinal, Date.now(), Math.min(until,budget.receipt?.until ?? scope.applyDeadline));
		if (budget.candidate) {
			try {
				budget.candidate();
				checkSchedule(scope, budget.beforeFinal, Date.now(), Math.min(until,budget.receipt!.until));
			} catch { throw new Error(invalid); }
		}
		if (budget.checkCaller) {
			assert(Date.now() < deadline, invalid);
			budget.checkCaller();
			checkSchedule(scope, budget.beforeFinal, Date.now(), Math.min(until,budget.receipt?.until ?? scope.applyDeadline));
			assert(Date.now() < deadline, invalid);
		}
	};
	check();
	return Object.freeze({ deadline, check, reviewId: scope.reviewId });
}

// A matching old projection is history only. The current authority comes
// from this process's authenticated executing tree, never a supplied flag.
export function trialUseUntil(scope: P3Scope | undefined, issued: {
	configurationVersion: string; materialVersion: string; clusterUid: string; namespaceUid: string; installationId: string;
	templateId: string; validFrom: number; expiresAt: number;
}) {
	const { validFrom, expiresAt } = issued;
	const now = Date.now();
	assert(positive(validFrom) && positive(expiresAt) && validFrom < expiresAt, invalid);
	const origin = scope?.measurement;
	if (!scope || !origin) {
		assert(validFrom <= now && now < expiresAt, invalid);
		return expiresAt;
	}
	assert(current.has(scope) && (scope.action === "apply" || scope.action === "model") &&
		issued.configurationVersion === scope.configurationVersion && issued.materialVersion === scope.materialVersion &&
		templates.includes(issued.templateId) && origin.originalIssuedAt <= validFrom && origin.requestedStart <= validFrom &&
		validFrom <= origin.reservedAt && origin.reservedAt < expiresAt && expiresAt <= origin.previousStop &&
		scope.start <= now && now < scope.applyDeadline, invalid);
	checkP3Installation(scope, issued.clusterUid, issued.namespaceUid, issued.installationId);
	return scope.applyDeadline;
}

export function checkP3Installation(scope: P3Scope, clusterUid: string, namespaceUid: string, installationId: string) {
	assert(uuid(clusterUid) && uuid(installationId) && p3NamespaceUidSha256(namespaceUid) === scope.namespaceUidSha256 &&
		digest(["p3", clusterUid, namespaceUid, installationId]) === scope.installationSha256, invalid);
}
