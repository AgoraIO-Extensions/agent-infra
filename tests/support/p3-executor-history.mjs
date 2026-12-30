import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const exec = child.execFileSync;
const root = resolve(import.meta.dirname, "../..");
const repository = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const identity = { NAME: "Fixture", EMAIL: "p3@example.invalid" };
const env = {
	PATH: "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "",
	GIT_AUTHOR_NAME: identity.NAME,
	GIT_COMMITTER_NAME: identity.NAME,
	GIT_AUTHOR_EMAIL: identity.EMAIL,
	GIT_COMMITTER_EMAIL: identity.EMAIL,
};

export const git = (cwd, ...args) =>
	exec("git", args, { cwd, env, encoding: "utf8" }).trim();

// Public tree entries only. '-' denotes a missing name. Give each
// synthetic blob a stable alias, including the two unchanged moves.
// No historical program, deleted blob or old review ref is an input.
const entries = (text) => text.split("\n").map((line) => line.split(" "));
const initialRows =
	entries(`.agents/skills/deliver/ORCA.md 4c4b66b1b339f2fd5f3e1c69fae80889591f9534 55076fd836e0474c40d651d562aaaa0d85fce536
.agents/skills/deliver/SKILL.md 9c99cd36d347438741382cb34525547604f65d7a 9b67ed222f13ae08d3e5ce978308469f94ef216f
.codex/agents/implementer.toml 143d5b78498cfe99fae59e96f28306b957c6216e ecc47f55994a6986e6c30815dea464c1292d26c3
.codex/agents/reviewer.toml 63754f76dc58e8114df28711740ac1256c5eef5b -
.github/scripts/ci-exemption.test.mjs 73aa7a2903890f99f6aa3d065ca26d027d1e213e a3652e9fca446ca90dd2309efe3b1fd26eb071f9
.github/scripts/pr-gates.mjs 66fbcee931a481019868d05c910e4eb9d5fd9c54 547f742aa56f5dd522fa3a12a4d22acedbafc255
AGENTS.md 7c862e4107588fde008a6d1c2df61bd6fdde7eb3 78a594a2de4405873393ba2d8405c94f754e16a3
CODING_STANDARDS.md 434370c3cc58169c212a753771dabd84010d2a11 b77700e72c7022b0bbfee381611cc528732c2171
docs/agents/development-harness.md 204b19b9d6ede9195524ef77ee8b8b0ef1846c69 63fdce0ac9e3447e27e91143c7113394b2b0ceef
docs/architecture/SPEC-ai-native-development-workflow.md 2276a9f69171d5a9953b7240fde4c40ea95e6141 62e00742b64cdc0618bfd1950bb6b8b4b30745df
scripts/dev-agents/coordinate-check.mjs 21bff70380dd20544a68a85568f3cdb69502469c 463775f86f233cd5c667ca7e3bb718d8b8fd58da
scripts/dev-agents/deliver-orca.mjs e6263c0ae037f4ea2383512e7b36e050ed98a776 fb643466301a85deeb54d39d93e9a42a7d0474c0
scripts/dev-agents/guard.mjs 388fc1b60c6505c057c867597a4a6672dfa77662 7eedbfb2688ad946094c4e546a7be20cf90b66ad
scripts/dev-agents/patrol.mjs c76412ab07e24ae6a9e39658f9f5e3ab2fda8d5a 6e0952775254c862def1b155e4800075e5d752a3
scripts/dev-agents/pr-blockers.mjs 24b2e87930270ed41e79ab5767a6fc7dae4549c4 a5c7de764b86a7cd974de6092631ad6616e9a974
scripts/dev-agents/supervise.mjs c434df2b543baeda742ccd12c191200c84528492 1eb26d30b804545e4a0d77873d6b74f7b74907ea
scripts/validation-scope.mjs 9ee890cb1613d4e330e1541ab18b7702c5c08134 1a32fb3d1ca2064f396953479d7d9bca19febf3a
tests/dev-agents-coordinate-check.test.mjs 451588c7546ef3b66f1cffbbdd3ee48e272b78f9 59e25b0ed2f85b4d2877a5f9a0ef51becb00e42b
tests/dev-agents-deliver-orca.test.mjs 083f45dabbc716dfb0b7428d14f307c1678dacdf bf022c0aa986ca78c310e1cc00103ce64afc3cf5
tests/dev-agents-guard.test.mjs d05565407c450b1fbbfd05acbd202cadb668cf3d 23c64fc22c23a8f37e938dbe766a859a508ba81c
tests/dev-agents-patrol-run-pulls.test.mjs 41bf7f9f67f8ad8deb5af66c7723763be1649e14 2d15b519bcdc240f2b03b2d8a4beb4bdd391a214
tests/dev-agents-patrol.test.mjs a99db493530bded84fbb28ce16a479eeb09a8888 5e5769492413f23982312aa6920ecc4b32deffad
tests/dev-agents-pr-blockers.test.mjs b7d3b488ceda11595e90e7622df216b9f3b7184f dc7d7e59e3ae4b5f3201acabd252aba3b33977cf
tests/dev-agents-pr-results.test.mjs fe705094665f6e26c7276c236cfce4076fbfb178 862c56d011dadac7d5183dea49c65aec17d4afa4
tests/dev-agents-supervise.test.mjs 4497ba59e60a590cf7ca865eb09d26304e3fe092 23b903d2d3da679345922190fa5df26e431321d1`);
const pilotRows =
	entries(`deploy/ack/runners/PILOT-INPUT.md df24f4867a9348135995fa4898e3a6a33ebac5c8 4e9cea85355e8432ed32b57543b551533a14fc8b
deploy/ack/runners/pilot-main-history.ts - ce98acc11bd86c9d6a07a964875196c4636817ff
deploy/ack/runners/pilot-sync.ts - c5dc1e71a0fbe1d2e100a6f44707c3b6fd923b14
deploy/ack/runners/pilot-version-source.ts 3f5a73b413dafd46769b2ae83a1a83f33b70a3de dce23e0636fc84428b2d898841790b3cb6463c15
tests/ack-pilot-sync.test.mjs - 3b31a034f5fdbdc177185df7f783d8fea5a792b2
tests/support/pilot-sync-fixture.mjs - d6faab735fd52d8f80c7108e3f9556073ba7b2d6`);
const custodyRows =
	entries(`deploy/ack/runners/PILOT-CUSTODY.md a8885bcd2f2af0fd89734735d7373ed7da19bad5 6fde0d9b8bf50c86d3c41d69f38333a763ddae1b
tests/ack-pilot-initial.test.mjs dcb6020ee3aea0ae574760dd88ef4fd9803ddd07 5d4f32e37927b1c6f922644c1b6d3d9f60faa83c`);
const permitRows =
	entries(`.github/p3-first-submit-6045.json - 1c867f873971f8bbfac2bb83d39b26db23c8cb5f
.github/scripts/verify-workflow-policy.mjs bd5ed5d2196641b7194a6919f910437ca7792561 fc340d3169df5d4de432b758455057705f12493b
.github/workflows/deploy-preview.yml 2ea9358f6ddbc18392d9d9895ad3f42e6ea0144a d76e8f8a2dda47c3ada6e062d1859d302b4eaeeb
.github/workflows/release-admission.yml 7115367075c205a645c8c838110d955ea4819713 ac6b9077fc1eeb7b7983af01c1ff59c2f9adb409
deploy/ack/networkpolicy-probe.mjs eaa056bb5b0684a0692e8643d1e7b3843877138e 0b2b2262def236e3a8b2e1497042cc0928d6dae4
deploy/ack/preview-configuration-package.ts 21bcdf297f295d3ea3502e216f314692930d16dd 3e4b89265da8dfb631dc4be5ef4db7fd0e678676
deploy/ack/preview-deploy-materials.ts f0f2dd6f79e36d1b071140f6ca159a8fb8521d83 986baf184e1659a0464c165b1aa4636c9c44db7e
deploy/ack/preview-deploy.ts 13ecfb8ff61aed80a811b9a33a9d0f68884ca0c1 1c60b90a52e61027ea2bbaed288c7f6459fe827b
deploy/ack/preview-deployment-inputs.ts ebff4c1690d5f9f84028748fd6073bd456a54a40 f4b5431c9b6d3cf1e7e90b6beb9c1dea3fd6bf42
deploy/ack/preview-initial-evidence.ts 7afd0085e8806f9acc80b673099c03ce05bf5acd fb310fec9e50ea9fec90a9588dc9c5d3abd214f5
deploy/ack/preview-initial-measurement.ts a5df63778a709610c4181ae4197e00dfdc7de559 64793a629f7c0259c7a299a23cbd8cc954d6f9c0
deploy/ack/preview-initial-network.ts 82cb7c0fae682e56a158ffecff04bcb1de3e2080 f5292c016da1ddebfb315ea147e18363e5ab27c5
deploy/ack/preview-p3-history.ts e9c881e48f905280fd42bfe835081fec7ae225e2 86cf4f6a3d2cf758b430648489db4dd72f606a4a
deploy/ack/preview-p3-post-install.ts cebc78423a22a5d676c48e7fc6d1d8500be91b97 5a73add3bab2404daaf45f61083e5be41b68b757
deploy/ack/preview-p3-scope.ts 36b7774c288df5fbd4698f7c32f16aa713f29ca3 eb264dbe6b629f9506967c5abddf551d55652e96
deploy/ack/preview-release.ts 4970c5632aa338291e132ba453838ab4f118df83 b4f2092ce21b6c8f4a3e0ad81888380a870055a4
deploy/release/release-candidate.mjs 23059d5d5ade3802087ab5894cc27bcedeae3527 119398e487b7bb28b9f29a8d485bb005c9432b1b
scripts/dev-agents/p3-caller.mjs 14e20593a50aa379f1982ba866a45f3da2c89f27 ed984e1df2d15fe7e3f6f9cf163b9e576652f8e6
scripts/dev-agents/p3-release.mjs e2a41809b46369579d0c8df9e58bd191fd9e28e4 002c2b0857b20f0d469fdf74f3dd6b4af7cd9591
tests/dev-agents-p3-release.test.mjs a1e2c3af35eed1417c95b8e641ae7d66f019d221 90855efa5febab1656028978a203ad469525a4b6
tests/preview-p3-scope.test.mjs 6da2fb1eb8f696b9a211343659c7adf128320987 1fea7abe12e0db514c959f6727351dd6e29266d7
tests/support/p3-executor-history.mjs 12c007a4e602677afb46a1d99c60297b2894dec3 444358c1739bc184fc0f9ac4de4261fdc2907463
tests/support/p3-reviewed-consumer.mjs fe06f9333230cff090f1113b88d7d305dc551507 e1c57c4e2957a06a7622f93905ef58064e080f5a
tests/support/p3-reviewed-scope.mjs c255c60053d1f596a376c99a19538c2185ee9960 5e00958e2350f702964b08463a47d2a8f8cab350`);
const lastRows =
	entries(`deploy/ack/preview-p3-post-install.ts d92d354943ea26fda7cc70bb648709dbd9a71584 00743c0bdf3522d1765bfbf03bada8ec93279e17
deploy/ack/preview-p3-scope.ts aae1e91c3e5f195e95a8ebdd237ee1d9aa680c51 365a4e5905088b74e8ba32f8649d690730062add
tests/dev-agents-p3-release.test.mjs 3af4847c84fcfa5d832bc5359c4279c51e9a6aa5 537f4943ed85a5e0f452c0ad8a7c74e785c55623
tests/preview-p3-scope.test.mjs 9f7bbe5e5ad46e1241c4a69c8a0effacfe42e13c 02b0e76930240262f1eee7d31f47a6bbd4a9a8ea
tests/support/p3-executor-history.mjs 83fcd8a177118ca9a921dea51ffff1fe393ea8f8 0ab8fe9374aa95edb3bd618aa9a463c35913300d
tests/support/p3-reviewed-scope.mjs acb25b65feb85bf6ce3c76e585d11a4a8c59c67c 061f5e6a94e827d08eb4303c31b3a2385c599fe5`);
// Store historical filenames as a path stem and extension to distinguish
// tree data from script references in this checkout. The last two columns
// are the old and new blob IDs. A dash marks a missing extension or blob.
const migrationRows =
	entries(`.agents/skills/acceptance/SKILL .md a81f1fa2c1d758fa9d37d70655734b568788a407 ee96c1b6d11519ba6901d26e807e86aa39ec5225
.agents/skills/deliver/DAILY .md 68effb7fe46f5db0a9cbe6da91a111d7c2c3629d -
.agents/skills/deliver/HUMAN-ASKS .md ed6bd4e00f1622778d091ed22372af05083fe970 -
.agents/skills/deliver/ORCA .md 55076fd836e0474c40d651d562aaaa0d85fce536 -
.agents/skills/deliver/SETUP .md cd771e68ff5fb85affa219dc7f432992c187e296 -
.agents/skills/deliver/SKILL .md 9b67ed222f13ae08d3e5ce978308469f94ef216f -
.agents/skills/release/SKILL .md 9a5b764e11577e7853dfff3ed955b46fc60ad1f7 b34caa18e70df4bcde7c14a83561e05c34f8b462
.codex/agents/implementer .toml ecc47f55994a6986e6c30815dea464c1292d26c3 -
.codex/agents/releaser .toml 3346bb262963c003afd35bd4ecebd12261eb11e8 -
.codex/agents/verifier .toml 310afd93fcc3e63d157369275aa4bfae380f031c -
.github/ISSUE_TEMPLATE/implementation .md ab11eeef1cf52a840eaa3ffdb4ae86da1683f580 5b8234edc5ea31550bbac59c8c4a81357a330367
.github/PULL_REQUEST_TEMPLATE .md b50b5097291714523f1086b9d54241f55717fefe 9f5b1ca556098dc8a8b2474b33d5902bd4ee9a9e
.github/scripts/check-markdown-links.test .mjs 6ad4dd6936b8a9647eec9326d30cb0247889ed86 9df32b6e6f95d38bf85089ced281704f213a5156
.github/scripts/ci-exemption.test .mjs a3652e9fca446ca90dd2309efe3b1fd26eb071f9 f98e6a624aef56fa7381281a8a722b790ac8958f
AGENTS .md 78a594a2de4405873393ba2d8405c94f754e16a3 87605f3d545914d67f9bf642bc43797b9cb3030c
GLOSSARY .md 44ad62287bc3d02456e2a84ea4d47717965197f5 3b047ff7c2b8b62a263362259ae34bef051b2c73
README .md 968886e368d4008b76a43128eddf8d5e16123a9e ddb1bbbe722cc6e552e4b9596bf02d92fdbfb53b
deploy/ack/ACK-REDEPLOY-WORKFLOW .md 00bf69f507528bc84cf0ac701685948357d4027b 3b05c784bae9fdf35c78b87122669cdca570a489
deploy/ack/ISOLATED-DIRECTORY-TLS .md 88f26e5618d9197d5927b654803781a2971a8761 ebaca5624e1e5e0ea8ecc1ca961503610a8ce5f8
deploy/ack/ISOLATED-PUBLICATION-ASSEMBLY .md 8e6b34884bafbecafcbc8806e58d93d3957eaa09 56d4dd58743ad8798be14b53ac96bef44d113608
deploy/ack/PREVIEW-INPUT-INSTALLATION .md a0be014054a824d176ec19f3490fcf037ee4c8b3 44a8118d8971cd7a2ee65aab9208b401ab68e53d
deploy/ack/external-service-acceptance/README .md bf08b85fdcd1f6674f5edb4b10bcae1d5179c737 268f13e16114edf9644b26d7c57ef3dd4e9945ae
deploy/ack/p3-caller .mjs - 8f5724860f947bd66d0d30ba8e1867922a8102aa
deploy/ack/p3-cancel .mjs - aab9e6d31bfcc8d9a7c4e04c7bb89c3627cd87a9
deploy/ack/p3-release .mjs - bebce66b8baeb1d78a7183125ad260349a955148
deploy/ack/preview-p3-post-install .ts 00743c0bdf3522d1765bfbf03bada8ec93279e17 3df06597d53a3cc438e689065093cc5c8a4ecd9d
deploy/ack/preview-p3-scope .ts 365a4e5905088b74e8ba32f8649d690730062add 0aeadcf47a279f0b7551f29913a097b49588d5d1
deploy/ack/review-runners/README .md 9aef20ef149ddbb8d50cdb5c1f5f56a7127d713a c7960a4fb3da5c5ea996c52a1dec2ffffc3756e3
deploy/release/docs/image-mirror .md ce47a342a975530cd83b780777475bbc6c811c5d ead1b773686bec358ead4581b9f1ef8a502c3808
deploy/release/production-correction .ts - 9e9d7ec481bdbb97be63e54ab447099a6dc835c1
deploy/release/production-release .ts 82904be9d599ab13e4a965cc087d54d4ed760cc6 460605bf8a3037802ddfc26d388c058ac1ad0c29
deploy/release/queue-status .mjs 9363a97fe9955dc1a11a24da1487fef65164e0fd e100d42243f09e2110c88ebb0b010aa78e3103f4
docs/adr/0059-repository-codex-agents-guarded-by-hooks .md 11ca39fbb4b7bd42b8c4c91b342857c557b395b3 2f952dbb73bbae99685ffe46baab66881b09508e
docs/adr/0061-keep-deploy-logic-in-this-repository .md 36606e3252c28879bedcb54a6e1ab39100519fc1 84995ea6b961f3badf2faeec72161bc4f0f05306
docs/adr/0062-blockers-declare-a-wait-condition .md 5274ecd48ff0675d07d1b269ca6111d2fbe89f2e 2891a7edcb7433a401151b50869fa50af55f7632
docs/adr/0063-field-acceptance-does-not-block-closing .md 4a8d82fb8b923e3398728f2020738a4296a11ba2 95b480e6b423ba4976e329c9e5057c646addd2ca
docs/adr/0064-human-asks-are-written-for-the-user .md 9eda211a8b51ea502f482a7754f29a8f78f48b45 69a2602408f9b793b64d8240627c1d4da1c73e77
docs/agents/development-harness .md 63fdce0ac9e3447e27e91143c7113394b2b0ceef b459c50c66555b44c75b471f3a875920ba10f42c
docs/agents/issue-status-tracking .md b60ae18d45b253ddd71e1847e3b58e3551adc3d0 e5f7376f4dc168db9d944a641d55e4672a9d6f4f
docs/agents/issue-tracker .md de938ea631bce9c26aee0331099be4d4456ac68d d09a3958d8a09391dfb391c2dbd5585b277a0991
docs/agents/issue-work-guidance .md eccd871bb58d5e443fefcdd4c97c9b8af956dc7b 6ab47804d21c9cf3745173adfef7ae94f2d74454
docs/agents/triage-labels .md c4426d220b22f1ae26f72dcf80f24d1b1e347663 7c8f87cb36566f1a2fc7a771ef55f9991b529015
docs/architecture/PRODUCTION-BASELINE-CONFIRMATION-5758 .md c968bc8c7e4796fa70bd6817abef1feecaac3bc2 fd141219de929326a1865b1afcc8a2cfe270ec49
docs/architecture/SPEC-agent-infra-M1-engineering-architecture .md 501b6126fd88f4f7d4e51c2b641f44c20310a2f7 e8397d841afd5a3adc60a04cbe5a378af99a6391
docs/architecture/SPEC-ai-native-development-workflow .md 62e00742b64cdc0618bfd1950bb6b8b4b30745df 6036cee776361d506fe67b445c74a2c51b4239d4
scripts/checks/authority .mjs - 8251169d75be6faaa8392a52ab827acc0b6c97f9
scripts/checks/caller-diagnostic .mjs - fbf9cc4acd1160a4c1aee4c61cd1d59ff807fed3
scripts/checks/caller-observation .mjs - bca192582122e49e68416017c2747dccc3ba1977
scripts/checks/guard .mjs - 591c69d1943c89689ea2e820cd0a6eebf8f6db0c
scripts/checks/hook .mjs - 0f670f85de4da9645a8de486865062c857d2e4e0
scripts/checks/shell .mjs - 37573348267fa0c0c1d4ff8c77085a41036722c5
scripts/checks/worktrees .mjs - 43529fc0ec718c848d3b37b1d5180d56000defdb
scripts/dev-agents/caller-diagnostic .mjs b0e40b0fa5f61718777910c97cf56eefb17400c6 -
scripts/dev-agents/caller-observation .mjs bca192582122e49e68416017c2747dccc3ba1977 -
scripts/dev-agents/cleanup .mjs cc78019c51b8a1d8bf67d6b37347c0f9778f03ac -
scripts/dev-agents/coordinate-check .mjs 463775f86f233cd5c667ca7e3bb718d8b8fd58da -
scripts/dev-agents/daily-acceptance .mjs 505d44e442f4d9ff2212f76e1c05c7db5b9c8df0 -
scripts/dev-agents/deliver-orca .mjs fb643466301a85deeb54d39d93e9a42a7d0474c0 -
scripts/dev-agents/delivery-event .mjs bba67460b163a76cdaf12e488a4aba422eb8e4eb -
scripts/dev-agents/guard .mjs 7eedbfb2688ad946094c4e546a7be20cf90b66ad -
scripts/dev-agents/hook .mjs 470518827dbee57398db3b39861ab138268b3282 -
scripts/dev-agents/orca-notify - 3b18e5bba8c3ab8f941c3d8f7c80c30ac5ac3cdf -
scripts/dev-agents/orca-notify-actions .mjs a915e96b0181d1e36c7563ef38692f9e4658952b -
scripts/dev-agents/orca-notify-receiver .mjs 6ed73dc4e987d2353d3dd6265cbccc4fb49c1ed2 -
scripts/dev-agents/orca-notify .mjs 07467567d840d2ddefdd11b73bfeab05f4d899e6 -
scripts/dev-agents/orca-wake .mjs f9a9536f1675bb348426188d6c9c827e3f4d986c -
scripts/dev-agents/p3-caller .mjs ed984e1df2d15fe7e3f6f9cf163b9e576652f8e6 -
scripts/dev-agents/p3-cancel .mjs 2767ded71be83502739b56671345b80ee2ee9082 -
scripts/dev-agents/p3-release .mjs 002c2b0857b20f0d469fdf74f3dd6b4af7cd9591 -
scripts/dev-agents/patrol .mjs 6e0952775254c862def1b155e4800075e5d752a3 -
scripts/dev-agents/pr-blockers .mjs a5c7de764b86a7cd974de6092631ad6616e9a974 -
scripts/dev-agents/pr-wait .mjs 78fcfcdf8448647d4e53397ea0144fee40676624 -
scripts/dev-agents/shell .mjs 37573348267fa0c0c1d4ff8c77085a41036722c5 -
scripts/dev-agents/state .mjs eccc555c2daafb5f7bbce83998de576a48af51db -
scripts/dev-agents/supervise-ci .mjs 435186de8d0496efe6ab1a9e39430605b4657070 -
scripts/dev-agents/supervise-github .mjs 15a1a329eb1ec0db34c8a0da7fda5cdbf686e517 -
scripts/dev-agents/supervise-session .mjs 70623425bd90e66f9b7973c17d98d4dfe3d7d170 -
scripts/dev-agents/supervise .mjs 1eb26d30b804545e4a0d77873d6b74f7b74907ea -
scripts/validation-impact .mjs 6b4d1638f05a3aed09cf32ec3d059ba62c4a6f67 8719cb0480b59c67d67ad9261c9809ab8debe741
tests/ack-isolated-directory-tls-workflow.test .mjs 5831e9529fce3c695baeaa023e22165ecf71a2e8 36f88856d705b79e2def1a493cf20dcf12fc0537
tests/ack-template-readiness.test .mjs db9db95d054c8c8db5ae2d4c06712be56b2db238 b7961eec707f03a92b7c0060a390f1c0b8be6021
tests/authority.test .mjs - bfe4361410272e893a10c57f63c1fccf91ad4c6d
tests/caller-diagnostic.test .mjs - 55f00220ffdb3322ea4bba1e867deda3d9dd1440
tests/caller-observation.test .mjs - 21ae955b03f11ba1c859c81649bbba81134ff987
tests/daily-acceptance.test .mjs 869ca49e18bb2ed34389e4b30d135e26d89c82af -
tests/deploy-target-status.test .mjs 9e5e986a7cc4a2880c027fd9e5ce755cf3bd4bd8 5d59ac019fa3b5e8a69b44d485cedcc8ba418842
tests/dev-agents-blocker-args.test .mjs bda73cefcb6ef973f60a49fd0fb155669296577f -
tests/dev-agents-caller-diagnostic.test .mjs ec9e63955c961fce2fab0c27a308bf7bd2b191d6 -
tests/dev-agents-caller-observation.test .mjs 65f2e097fba3498a86cba4291845846fc8d0f17b -
tests/dev-agents-cleanup.test .mjs 3583ab8e92a8c3aecf5eff4d5604f0b2256f74c0 -
tests/dev-agents-coordinate-check.test .mjs 59e25b0ed2f85b4d2877a5f9a0ef51becb00e42b -
tests/dev-agents-deliver-orca.test .mjs bf022c0aa986ca78c310e1cc00103ce64afc3cf5 -
tests/dev-agents-delivery-event.test .mjs 170bea19d4e991147b0c667a220e72509e78131c -
tests/dev-agents-guard.test .mjs 23c64fc22c23a8f37e938dbe766a859a508ba81c -
tests/dev-agents-orca-notify-cli.test .mjs 3908c8d30c4a8def32303e3b3a0e1a0f7aaba5bb -
tests/dev-agents-orca-notify.test .mjs 3d375b817a1524e7575ef6a00d214affae029802 -
tests/dev-agents-p3-release.test .mjs 537f4943ed85a5e0f452c0ad8a7c74e785c55623 -
tests/dev-agents-patrol-event-receipts.test .mjs 3a25c63aecbbbda3d59120370ad193ed6e56afac -
tests/dev-agents-patrol-harness .mjs 5eadb7a28c0d81f56e3cad01116b32c1d3eab807 -
tests/dev-agents-patrol-run-asks.test .mjs f8a353120274ebcf7643205309ff4c4396c27928 -
tests/dev-agents-patrol-run-backlog.test .mjs 73597d8e2061ef881ea0b068b7834289897abf4f -
tests/dev-agents-patrol-run-deploy.test .mjs daf22b8d0ad6165b3253c265ff8f684231d93aa6 -
tests/dev-agents-patrol-run-disk.test .mjs ddefc404ed7c71d2213282645a9d38c4337edfd5 -
tests/dev-agents-patrol-run-failures.test .mjs 0f744c90436980ca809fc4a550273c39a1933422 -
tests/dev-agents-patrol-run-github.test .mjs f9a27405cea186444d3e713be27c4b31f39e2525 -
tests/dev-agents-patrol-run-notices.test .mjs 6a076ee919d3273ac874d9f7dcf3b26e750e2dd0 -
tests/dev-agents-patrol-run-owners.test .mjs 624425a1e44c2f8128343da7ef35d0a393e7c734 -
tests/dev-agents-patrol-run-pulls.test .mjs 2d15b519bcdc240f2b03b2d8a4beb4bdd391a214 -
tests/dev-agents-patrol-run-routing.test .mjs b78910c763e7eee438d021aa5d6b524c7e12a116 -
tests/dev-agents-patrol-run-takeover.test .mjs ec8e80dfef95e1cb9ed71e06a8bf6b3cbadb125b -
tests/dev-agents-patrol-run-waits.test .mjs ab5e60d4300f9c77dc7a2d43b6cc566b3c24a5cb -
tests/dev-agents-patrol.test .mjs 5e5769492413f23982312aa6920ecc4b32deffad -
tests/dev-agents-pr-blockers.test .mjs dc7d7e59e3ae4b5f3201acabd252aba3b33977cf -
tests/dev-agents-pr-results.test .mjs 862c56d011dadac7d5183dea49c65aec17d4afa4 -
tests/dev-agents-pr-wait-head-change.test .mjs 82787abae803e95ba037118d33e43b706d9dc354 -
tests/dev-agents-pr-wait.test .mjs aa6f7f5929b99591689ed7c86fc4bd7e4411347f -
tests/dev-agents-state.test .mjs 4f81633f16bf2dd3ec74bd54a3e63afbda8162b8 -
tests/dev-agents-stop-scan.test .mjs cfc5e166f51350625891dad6633136851b498100 -
tests/dev-agents-supervise.test .mjs 23b903d2d3da679345922190fa5df26e431321d1 -
tests/dev-agents-tool-inbox.test .mjs 4b1b829f55fb486fc6bb2e5a6d47d4131e7d9dbe -
tests/dev-preflight.test .mjs 3649072cfd6195a27d07dc6d7c2368bcb6e24483 cdb0bda464891fe4cedbaa390b451bac8ac1680a
tests/fixtures/dev-agents-interrupted-orca .mjs 1ac246b913a4a1d00ae7f67e0e88b72dbdb07de6 -
tests/fixtures/dev-preflight-script-tests .json 30ec669fea94e843e735590a031ddeea1d1bfea5 e570e334616c530685d82ae90b84520bc7b0b00d
tests/guard.test .mjs - f40d93fc18420b033eaa2fcae1c702c25a666be3
tests/hook.test .mjs - 18a2395e6b5722e3d36205b15e0de5eb9c6ea1e1
tests/p3-release.test .mjs - 750746b98bef3cc0f368253766bbf8388ddf32b2
tests/preview-p3-history.test .mjs 320b6273640cc874f8806db30b8cff83b48254fe ee4328790a09262bcc90f95e5aab7f1ccb8b599c
tests/preview-p3-scope.test .mjs 02b0e76930240262f1eee7d31f47a6bbd4a9a8ea c31e809a0c8086906151fb3983c129a9b2191e27
tests/preview-registry-bootstrap.test .mjs f703422c936f5ee0831d9541f38e3a351ed6fb44 3e4df91f9a4b7fd58a948d1135d19f1dce94a234
tests/production-correction.test .mjs - fb606c4d58972345d5f894414f77a5d1ec57881e
tests/production-release.test .mjs e33959c8e5662ecaa195a27b94d683ab2d66c566 70014773e10769e51579c91fe3fe75324b9a443f
tests/support/p3-executor-history .mjs 0ab8fe9374aa95edb3bd618aa9a463c35913300d 9561b8294eb633c80f7e9f4eb4d318704321d907
tests/support/p3-initial-delete .mjs ea2373bfb81e8a5edd2c86d28328db7f3aac4433 b5d99c005fc2c5755aa209f6e012c58dc6e4130a
tests/worktrees.test .mjs - 4a46f76115e82f4644d6d2d11d02b601cea2b985`).map(
		([stem, extension, before, after]) => [
			extension === "-" ? stem : stem + extension,
			before,
			after,
		],
	);

// Reconstruct the logical file versions from the fixture's own edges.
// The CLI test moved at the migration. The last fixture did not change.
export function historicalVersions(submission) {
	return new Map(
		submission.successorFiles.map((name) => {
			const prior =
				name === "tests/p3-release.test.mjs"
					? "tests/dev-agents-p3-release.test.mjs"
					: name;
			const [, original, first] = permitRows.find(([file]) => file === prior);
			const [, , last] = lastRows.find(([file]) => file === prior);
			const migrated =
				migrationRows.find(([file]) => file === name)?.[2] ?? last;
			const values = [
				original,
				first,
				submission.fBlobs.get(prior),
				submission.gBlobs.get(prior),
				last,
				migrated,
			];
			for (const value of values) assert.match(value, /^[a-f0-9]{40}$/u);
			return [name, [...new Set(values)]];
		}),
	);
}

// The bootstrap archive has an index only. Exercise the second archive
// either at the index boundary or from its actual source checkout.
function createHistory(dir, f, archive) {
	const source = join(dir, "origin");
	const bootstrap = join(dir, "bootstrap");
	const checkout = join(dir, "main");
	const init = (path) => {
		fs.mkdirSync(path, { mode: 0o700 });
		git(path, "init", "-q", "-b", "main", "--template=");
	};
	init(source);
	git(source, "config", "uploadpack.allowFilter", "true");
	const commit = (label) => {
		git(source, "add", "-A");
		git(source, "commit", "-qm", label);
		return git(source, "rev-parse", "HEAD");
	};
	fs.mkdirSync(join(source, "deploy/ack"), { recursive: true });
	fs.writeFileSync(join(source, "deploy/ack/app"), "app");
	if (f.withGate) {
		const gate = "deploy/ack/networkpolicy-enforcement.mjs";
		fs.copyFileSync(join(root, gate), join(source, gate));
	}
	const app = commit("app");
	let attrsOld;
	let attrsNew;
	const custody = [
		"deploy/ack/runners/PILOT-CUSTODY.md",
		"tests/ack-pilot-initial.test.mjs",
	];
	const writeCustody = (prefix) => {
		for (const file of custody)
			fs.writeFileSync(join(source, file), prefix + file);
	};
	const modifiedPilot = [
		"deploy/ack/runners/PILOT-INPUT.md",
		"deploy/ack/runners/pilot-version-source.ts",
	];
	const addedPilot = [
		"deploy/ack/runners/pilot-main-history.ts",
		"deploy/ack/runners/pilot-sync.ts",
		"tests/ack-pilot-sync.test.mjs",
		"tests/support/pilot-sync-fixture.mjs",
	];
	const writePilot = () => {
		for (const file of [...modifiedPilot, ...addedPilot])
			fs.writeFileSync(join(source, file), "pilot " + file);
	};
	const put = (file, bytes) => {
		fs.mkdirSync(dirname(join(source, file)), { recursive: true });
		fs.writeFileSync(join(source, file), bytes);
	};
	if (f.submission) {
		fs.mkdirSync(join(source, "deploy/ack/runners"), { recursive: true });
		for (const file of modifiedPilot)
			fs.writeFileSync(join(source, file), "previous " + file);
		const attrs = fs.readFileSync(join(root, ".gitattributes"));
		fs.writeFileSync(join(source, ".gitattributes"), attrs.subarray(0, 52));
		attrsOld = commit("old attributes");
		fs.writeFileSync(join(source, ".gitattributes"), attrs);
		attrsNew = commit("current attributes");
		for (const [file, before] of migrationRows) {
			if (before === "-") continue;
			put(file, "prior " + before);
			if (file === "scripts/dev-agents/orca-notify")
				fs.chmodSync(join(source, file), 0o755);
		}
		for (const [file] of initialRows) put(file, "original " + file);
	}
	fs.mkdirSync(join(source, ".github"), { recursive: true });
	fs.writeFileSync(join(source, ".github/p3-release-6045.json"), "original");
	const old = commit("old");
	let originalBase;
	let originalCreation;
	let interruptedBase;
	let interruptedMerge;
	if (f.previous) {
		fs.writeFileSync(join(source, "deploy/ack/app"), "first");
		originalBase = commit("first base");
		fs.writeFileSync(
			join(source, ".github/p3-remaining-6045.json"),
			f.previous.bytes,
		);
		originalCreation = commit("original node review");
		fs.writeFileSync(join(source, "deploy/ack/app"), "second");
		interruptedBase = commit("interrupted base");
		fs.writeFileSync(
			join(source, ".github/p3-measurement-6045.json"),
			f.interrupted.bytes,
		);
		interruptedMerge = commit("interrupted review");
	}
	fs.writeFileSync(join(source, "deploy/ack/app"), "executor");
	for (const file of f.submission?.changes ?? []) {
		fs.mkdirSync(dirname(join(source, file)), { recursive: true });
		fs.writeFileSync(join(source, file), "before " + file);
	}
	if (f.submission) {
		for (const [file, before] of f.submission.installRows) {
			if (/^0{40}$/u.test(before)) continue;
			fs.mkdirSync(dirname(join(source, file)), { recursive: true });
			fs.writeFileSync(join(source, file), "original " + file);
		}
		writeCustody("previous ");
	}
	const measuredBase = commit("base");
	fs.writeFileSync(
		join(
			source,
			f.previous
				? ".github/p3-next-measurement-6045.json"
				: ".github/p3-remaining-6045.json",
		),
		f.bytes,
	);
	let base = measuredBase;
	let measuredTree;
	let measured;
	let previousHead;
	let previousTree;
	let preserved;
	let preservedTree;
	let corrected;
	let correctedTree;
	let integrated;
	let integratedTree;
	let revised;
	let revisedTree;
	let pilot;
	let pilotTree;
	let validator;
	let validatorTree;
	let baseTree;
	let predecessor;
	let predecessorTree;
	let priorReview;
	let stoppedExecution;
	let stoppedReview;
	let stoppedTree;
	let install;
	let installTree;
	let lastExecution;
	let lastTree;
	let migration;
	let migrationTree;
	const objects = [];
	let previousExecution;
	let previousExecutionTree;
	let previousReview;
	if (f.submission) {
		measured = commit("measured");
		measuredTree = git(source, "rev-parse", "HEAD^{tree}");
		const permit = join(source, f.submission.file);
		const earlier = f.submission.changes.filter(
			(file) =>
				!f.submission.candidateOnly.includes(file) &&
				!file.endsWith("preview-deploy-materials.ts") &&
				!file.endsWith("networkpolicy-probe.mjs") &&
				!file.endsWith("preview-initial-network.ts") &&
				!file.endsWith("preview-initial-measurement.ts") &&
				!file.endsWith("preview-deploy.ts") &&
				!file.endsWith("preview-release.ts"),
		);
		for (const file of earlier)
			fs.writeFileSync(join(source, file), "old head" + file);
		fs.writeFileSync(permit, f.submission.bytes);
		git(source, "add", "-A");
		previousTree = git(source, "write-tree");
		previousHead = git(
			source,
			"commit-tree",
			previousTree,
			"-p",
			measured,
			"-m",
			"preserved",
		);
		for (const file of earlier)
			fs.writeFileSync(join(source, file), "before " + file);
		fs.unlinkSync(permit);
		for (const [file, , after] of initialRows) {
			if (after === "-") fs.unlinkSync(join(source, file));
			else put(file, "switched " + file);
		}
		validator = commit("isolated switch");
		validatorTree = git(source, "rev-parse", "HEAD^{tree}");
		writePilot();
		pilot = commit("protected pilot");
		pilotTree = git(source, "rev-parse", "HEAD^{tree}");
		writeCustody("custody ");
		base = commit("protected custody");
		baseTree = git(source, "rev-parse", "HEAD^{tree}");
		// Preserve the pre-pilot trees on the independent R and Q side.
		writeCustody("previous ");
		for (const file of modifiedPilot)
			fs.writeFileSync(join(source, file), "previous " + file);
		for (const file of addedPilot) fs.unlinkSync(join(source, file));
		for (const file of f.submission.changes.filter(
			(name) => !f.submission.candidateOnly.includes(name),
		))
			fs.writeFileSync(
				join(source, file),
				f.submission.oldFiles.has(file) ? "old head" + file : "after " + file,
			);
		fs.writeFileSync(permit, f.submission.bytes);
		git(source, "add", "-A");
		preservedTree = git(source, "write-tree");
		preserved = git(
			source,
			"commit-tree",
			preservedTree,
			"-p",
			validator,
			"-p",
			previousHead,
			"-m",
			"original two-parent submission",
		);
		for (const file of f.submission.corrections)
			fs.writeFileSync(join(source, file), "corrected " + file);
		git(source, "add", "-A");
		correctedTree = git(source, "write-tree");
		corrected = git(
			source,
			"commit-tree",
			correctedTree,
			"-p",
			preserved,
			"-m",
			"first correction",
		);
		writePilot();
		for (const file of f.submission.followup)
			fs.writeFileSync(join(source, file), "followup " + file);
		git(source, "add", "-A");
		integratedTree = git(source, "write-tree");
		integrated = git(
			source,
			"commit-tree",
			integratedTree,
			"-p",
			pilot,
			"-p",
			corrected,
			"-m",
			"protected pilot and original correction",
		);
		for (const file of f.submission.revisions)
			fs.writeFileSync(join(source, file), "revision " + file);
		git(source, "add", "-A");
		revisedTree = git(source, "write-tree");
		revised = git(
			source,
			"commit-tree",
			revisedTree,
			"-p",
			integrated,
			"-m",
			"single-parent revision",
		);
		writeCustody("custody ");
		for (const file of f.submission.currentFiles)
			fs.writeFileSync(join(source, file), "current " + file);
		predecessor = commit("original submission addition");
		predecessorTree = git(source, "rev-parse", "HEAD^{tree}");
		priorReview = git(
			source,
			"commit-tree",
			predecessorTree,
			"-p",
			base,
			"-p",
			revised,
			"-m",
			"retired review",
		);
		for (const file of f.submission.previousFiles)
			fs.writeFileSync(join(source, file), "stopped " + file);
		previousExecution = commit("stopped execution");
		previousExecutionTree = git(source, "rev-parse", "HEAD^{tree}");
		previousReview = git(
			source,
			"commit-tree",
			previousExecutionTree,
			"-p",
			predecessor,
			"-m",
			"stopped review",
		);
		for (const file of f.submission.historicalFiles)
			fs.writeFileSync(join(source, file), "conditional " + file);
		stoppedExecution = commit("conditional execution");
		stoppedTree = git(source, "rev-parse", "HEAD^{tree}");
		stoppedReview = git(
			source,
			"commit-tree",
			stoppedTree,
			"-p",
			previousExecution,
			"-m",
			"conditional review",
		);
		for (const [file] of f.submission.installRows) {
			fs.mkdirSync(dirname(join(source, file)), { recursive: true });
			fs.writeFileSync(join(source, file), "install " + file);
		}
		install = commit("pilot installation");
		installTree = git(source, "rev-parse", "HEAD^{tree}");
		for (const [file] of lastRows) put(file, "last " + file);
		lastExecution = commit("last execution");
		lastTree = git(source, "rev-parse", "HEAD^{tree}");
		for (const [file, , after] of migrationRows) {
			if (after === "-") fs.unlinkSync(join(source, file));
			else put(file, "prior " + after);
		}
		migration = commit("entry migration");
		migrationTree = git(source, "rev-parse", "HEAD^{tree}");
		for (const [before, after, expected] of [
			[measured, validator, initialRows],
			[validator, pilot, pilotRows],
			[pilot, base, custodyRows],
			[base, predecessor, permitRows],
			[install, lastExecution, lastRows],
			[lastExecution, migration, migrationRows],
			[
				predecessor,
				previousExecution,
				f.submission.previousFiles.map((file) => [
					file,
					f.submission.eBlobs.get(file),
					f.submission.fBlobs.get(file),
				]),
			],
			[
				previousExecution,
				stoppedExecution,
				f.submission.historicalFiles.map((file) => [
					file,
					f.submission.fBlobs.get(file),
					f.submission.gBlobs.get(file),
				]),
			],
			[stoppedExecution, install, f.submission.installRows],
		]) {
			const rows = git(
				source,
				"diff",
				"--raw",
				"--no-renames",
				"--no-abbrev",
				before,
				after,
			).split("\n");
			assert.equal(rows.length, expected.length);
			for (const [i, row] of rows.entries()) {
				const [metadata, name] = row.split("\t");
				const [, , from, to] = metadata.split(" ");
				const [file, original, changed] = expected[i];
				assert.equal(file, name);
				if (original !== "-" && !/^0{40}$/u.test(original))
					objects.push([original, from]);
				else assert.equal(from, "0".repeat(40));
				if (changed !== "-") objects.push([changed, to]);
				else assert.equal(to, "0".repeat(40));
			}
		}
		for (const file of f.submission.successorFiles)
			put(file, "successor " + file);
	}
	let merge = commit("merge");
	const tree = git(source, "rev-parse", "HEAD^{tree}");
	let verification = { verified: false };
	if (archive === "signed") {
		const payload = git(source, "cat-file", "commit", merge) + "\n";
		const signature = "fixture";
		const input = payload.replace("\n\n", "\ngpgsig fixture\n\n");
		merge = exec("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
			cwd: source,
			env,
			input,
			encoding: "utf8",
		}).trim();
		git(source, "update-ref", "HEAD", merge);
		verification = { verified: true, payload, signature };
	}
	const head = git(
		source,
		"commit-tree",
		tree,
		"-p",
		migration ?? base,
		"-m",
		"reviewed",
	);
	git(
		source,
		"update-ref",
		f.submission
			? "refs/pull/" + f.submission.number + "/head"
			: "refs/pull/88/head",
		head,
	);
	for (const path of archive ? [bootstrap] : [bootstrap, checkout]) {
		init(path);
		for (const folder of fs
			.readdirSync(source)
			.filter((name) => name !== ".git")) {
			fs.cpSync(join(source, folder), join(path, folder), { recursive: true });
		}
		git(path, "add", "--force", "--all");
		assert.equal(git(path, "write-tree"), tree);
	}
	if (!archive) {
		const input = exec("git", ["cat-file", "commit", merge], {
			cwd: source,
			env,
		});
		exec("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
			cwd: checkout,
			env,
			input,
		});
		git(checkout, "update-ref", "HEAD", merge);
	}
	const ids = {
		app,
		old,
		attrsOld,
		attrsNew,
		previousHead,
		previousTree,
		preserved,
		preservedTree,
		corrected,
		correctedTree,
		integrated,
		integratedTree,
		revised,
		revisedTree,
		pilot,
		pilotTree,
		validator,
		validatorTree,
		baseTree,
		base,
		predecessor,
		predecessorTree,
		priorReview,
		objects,
		install,
		installTree,
		lastExecution,
		lastTree,
		migration,
		migrationTree,
		stoppedExecution,
		stoppedTree,
		stoppedReview,
		previousExecution,
		previousExecutionTree,
		previousReview,
		measuredBase,
		measuredTree,
		measured,
		head,
		merge,
		tree,
		verification,
		originalBase,
		originalCreation,
		interruptedBase,
		interruptedMerge,
	};
	fs.writeFileSync(join(dir, "graph"), JSON.stringify(ids), {
		flag: "wx",
		mode: 0o600,
	});
	return ids;
}

// Capture only the untouched setup, before returning a root to a test.
// Retain bytes, never a path to a live repository or a Git command result.
function snapshot(root) {
	const entries = [];
	for (const name of fs.readdirSync(root)) {
		const file = join(root, name);
		const stat = fs.lstatSync(file);
		const mode = stat.mode & 0o777;
		assert(!["alternates", "http-alternates", "FETCH_HEAD"].includes(name));
		assert(!name.endsWith(".pack") && !name.endsWith(".promisor"));
		if (stat.isDirectory()) {
			entries.push([name, mode, snapshot(file)]);
		} else {
			assert(stat.isFile() && stat.nlink === 1);
			entries.push([name, mode, fs.readFileSync(file)]);
		}
	}
	return entries;
}

function restoreSnapshot(root, entries) {
	for (const [name, mode, value] of entries) {
		const file = join(root, name);
		if (Buffer.isBuffer(value)) {
			fs.writeFileSync(file, value, { mode, flag: "wx" });
		} else {
			fs.mkdirSync(file, { mode });
			restoreSnapshot(file, value);
		}
	}
}

// Opt in only inside the scope test process. A different initial tree,
// review, Gate, or setup mode gets its own real Git construction.
export function pristineHistories(after) {
	const originals = new Map();
	after(() => originals.clear());
	return (dir, f, profile, build) => {
		if (f.withGate) return build();
		const key = JSON.stringify(
			[
				profile,
				f.record,
				f.bytes,
				f.previous?.bytes,
				f.interrupted?.bytes,
				f.submission,
				f.submission && fs.readFileSync(join(root, ".gitattributes")),
				f.executorSha,
				f.reviewedHead,
				f.responses.get("commits/" + f.executorSha + "/pulls?per_page=2"),
				f.responses.get(
					"commits/" +
						f.reviewedHead +
						"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
				),
				f.responses.get("branches/main"),
			],
			(_, value) => (value instanceof Map ? [...value] : value),
		);
		assert.deepEqual(fs.readdirSync(dir), []);
		const original = originals.get(key);
		if (original) {
			restoreSnapshot(dir, original.files);
			return structuredClone(original.ids);
		}
		const ids = build();
		originals.set(key, { files: snapshot(dir), ids: structuredClone(ids) });
		return ids;
	};
}

// The Git upload-pack, filtering, indexing and local checks are real. The
// transport cannot reach a network, and no test writes to the source tree.
export function historyFixture(
	directory,
	f,
	{
		role = "writer",
		standalone = false,
		archive,
		native = false,
		prepare,
	} = {},
) {
	const dir = join(directory, "history");
	let ids;
	if (role === "writer") {
		fs.mkdirSync(dir, { mode: 0o700 });
		const build = () => createHistory(dir, f, archive);
		ids =
			prepare && archive === undefined && !native
				? prepare(dir, f, ["executor", standalone], build)
				: build();
	} else ids = JSON.parse(fs.readFileSync(join(dir, "graph")));
	const source = join(dir, "origin");
	const bootstrap = join(dir, "bootstrap");
	const checkout = join(dir, "main");
	const executorSha = native ? ids.merge : f.executorSha;
	const aliases = native
		? []
		: [
				[f.record.sourceSha, ids.app],
				[f.record.originalMerge, ids.old],
				[f.reviewedHead, ids.head],
				[f.executorSha, ids.merge],
				...(f.submission
					? [
							[f.submission.measuredBase, ids.measuredBase],
							[f.submission.validator, ids.validator],
							[f.submission.validatorTree, ids.validatorTree],
							[f.submission.base, ids.base],
							[f.submission.predecessor, ids.predecessor],
							[f.submission.predecessorTree, ids.predecessorTree],
							[f.submission.priorReview, ids.priorReview],
							...ids.objects,
							[f.submission.install, ids.install],
							[f.submission.installTree, ids.installTree],
							[f.submission.lastExecution, ids.lastExecution],
							[f.submission.lastTree, ids.lastTree],
							[f.submission.migration, ids.migration],
							[f.submission.migrationTree, ids.migrationTree],
							[f.submission.stoppedExecution, ids.stoppedExecution],
							[f.submission.stoppedTree, ids.stoppedTree],
							[f.submission.stoppedReview, ids.stoppedReview],
							[f.submission.previousExecution, ids.previousExecution],
							[f.submission.previousExecutionTree, ids.previousExecutionTree],
							[f.submission.previousReview, ids.previousReview],
							[f.submission.baseTree, ids.baseTree],
							[f.submission.previousHead, ids.previousHead],
							[f.submission.previousTree, ids.previousTree],
							[f.submission.preserved, ids.preserved],
							[f.submission.preservedTree, ids.preservedTree],
							[f.submission.corrected, ids.corrected],
							[f.submission.correctedTree, ids.correctedTree],
							[f.submission.integrated, ids.integrated],
							[f.submission.integratedTree, ids.integratedTree],
							[f.submission.revised, ids.revised],
							[f.submission.revisedTree, ids.revisedTree],
							[f.submission.pilot, ids.pilot],
							[f.submission.pilotTree, ids.pilotTree],
							["c4a3c33d63be897c7eb71693836d147836574cdd", ids.attrsOld],
							["35a9f2d5db8cf8af235d9ec8a16c77bf53e4210c", ids.attrsNew],
							[f.submission.measuredMerge, ids.measured],
							[f.submission.measuredTree, ids.measuredTree],
						]
					: []),
				...(f.previous
					? [
							[f.record.creation.base, ids.originalBase],
							[f.record.creation.merge, ids.originalCreation],
							[f.record.interruption.base, ids.interruptedBase],
							[f.record.interruption.merge, ids.interruptedMerge],
						]
					: []),
			];
	const intoGit = new Map(aliases);
	const fromGit = new Map(aliases.map(([pin, oid]) => [oid, pin]));
	for (const [pin, oid] of aliases) {
		assert.equal(intoGit.get(pin), oid);
		assert.equal(fromGit.get(oid), pin);
	}
	const translated = (str, inverse = false) =>
		str.replace(
			/[0-9a-f]{40}/gu,
			(sha) => (inverse ? fromGit : intoGit).get(sha) ?? sha,
		);
	if (!f.submission)
		f.responses.get(`commits/${f.executorSha}/pulls?per_page=2`)[0].base.sha =
			ids.base;
	// Replace exactly one current file with a real older fixture blob,
	// keeping distinct, single-parent review and execution commits. Read the
	// bytes from the isolated origin, never from a retired remote or branch.
	const previous = new Map();
	let selected;
	function replaceChildPair(path, file, version) {
		assert(
			(path === bootstrap || path === checkout) &&
				f.submission.successorFiles.includes(file),
		);
		selected = path;
		const last = previous.get(path);
		if (last && last !== file)
			fs.copyFileSync(join(source, last), join(path, last));
		previous.set(path, file);
		const oid = intoGit.get(version);
		assert(oid);
		const bytes = exec("git", ["cat-file", "blob", oid], { cwd: source, env });
		fs.writeFileSync(join(path, file), bytes);
		git(path, "add", "--", file, ...(last && last !== file ? [last] : []));
		assert.equal(
			git(path, "ls-files", "--stage", "--", file),
			"100644 " + oid + " 0\t" + file,
		);
		const tree = git(path, "write-tree");
		const pair = [f.executorSha, f.reviewedHead].map((alias) => {
			const id = git(
				path,
				"commit-tree",
				tree,
				"-p",
				ids.migration,
				"-m",
				"isolated " + alias,
			);
			intoGit.set(alias, id);
			fromGit.set(id, alias);
			return id;
		});
		assert.notEqual(pair[0], pair[1]);
		git(path, "update-ref", "HEAD", pair[0]);
		return { oid, tree, pair };
	}
	const location = () =>
		selected ??
		(standalone
			? source
			: role === "writer" && !f.reads.includes("branches/main")
				? bootstrap
				: checkout);
	let bare;
	const calls = [];
	const downloads = [];
	function restore(bin, args, opts) {
		assert.equal(opts.cwd, checkout);
		if (bin === "gh") {
			assert.deepEqual(args, [
				"api",
				`repos/AgoraIO-Extensions/agent-infra/git/commits/${executorSha}`,
			]);
			downloads.push("metadata");
			return JSON.stringify({
				sha: executorSha,
				tree: { sha: ids.tree },
				verification: ids.verification,
			});
		}
		if (bin === "curl") {
			assert.equal(
				args.at(-1),
				`https://codeload.github.com/AgoraIO-Extensions/agent-infra/tar.gz/${executorSha}`,
			);
			downloads.push("archive");
			return exec(
				"git",
				[
					"archive",
					"--format=tar.gz",
					"--prefix=archive/",
					"-o",
					args[args.indexOf("--output") + 1],
					ids.merge,
				],
				{ cwd: source, env },
			);
		}
		assert(bin === "git" || bin === "tar");
		assert(!args.includes("fetch"));
		const output = exec(
			bin,
			args.map((arg) => translated(arg)),
			{ ...opts, env },
		);
		return translated(output, true);
	}
	function run(args, opts) {
		assert.deepEqual(args.slice(0, 2), ["--no-replace-objects", "-C"]);
		assert.equal(opts.env.GIT_NO_LAZY_FETCH, "1");
		assert.equal(
			opts.env.GIT_ALLOW_PROTOCOL,
			args.includes("fetch") ? "https" : "",
		);
		assert(!opts.env.GH_TOKEN && !opts.env.GITHUB_TOKEN);
		assert(opts.timeout > 0 && opts.timeout <= 20_000);
		const supply = args.includes("core.hooksPath=/dev/null");
		const path = args[2] === root ? location() : args[2];
		if (supply && args.includes("init")) {
			assert.equal(role, "writer");
			assert.equal(bare, undefined);
			assert(path.startsWith(join(tmpdir(), "preview-history-")));
			assert.deepEqual(fs.readdirSync(path), []);
			bare = path;
		}
		assert(path === bare || path === location() || path === checkout);
		const parameters = args.map((arg) => translated(arg));
		parameters[2] = path;
		if (args.includes("remote")) {
			assert.equal(path, bare);
			assert.deepEqual(args.slice(-4), ["remote", "add", "origin", repository]);
			parameters[parameters.length - 1] = pathToFileURL(source).href;
		}
		if (args.includes("fetch")) {
			assert.equal(path, bare);
			assert(args.includes("origin"));
			assert(
				args.includes(f.submission ? "--filter=tree:4" : "--filter=tree:2") &&
					args.includes("--filter=blob:none"),
			);
			assert(
				args.includes("--no-recurse-submodules") && args.includes("--no-tags"),
			);
		}
		const call = { supply, path, args, timeout: opts.timeout };
		calls.push(call);
		const start = performance.now();
		const output = exec("git", parameters, {
			...opts,
			env: {
				...opts.env,
				GIT_ALLOW_PROTOCOL: args.includes("fetch") ? "file" : "",
			},
		});
		call.ms = performance.now() - start;
		if (
			args.includes("blob") ||
			args.includes("--git-common-dir") ||
			args.includes("--git-path")
		)
			return output;
		let text = translated(output.toString(), true);
		// Git reports the physical checkout when TMPDIR is a symlink.
		// Translate only this fixture's exact root, never an unrelated path.
		if (args.includes("--show-toplevel")) {
			const physical = fs.realpathSync(path);
			if (text.startsWith(physical + "\n"))
				text = root + text.slice(physical.length);
		}
		return Buffer.isBuffer(output) ? Buffer.from(text) : text;
	}
	return {
		source,
		bootstrap,
		checkout,
		ids,
		calls,
		run,
		location,
		replaceChildPair,
		restore,
		downloads,
	};
}
