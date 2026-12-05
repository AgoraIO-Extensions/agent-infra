import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [file, tool, ...args] = process.argv.slice(2);
const f = JSON.parse(readFileSync(file, "utf8"));
const cmd = args.join(" ");
const send = (value) => process.stdout.write(JSON.stringify(value));
const drift = process.env.RECOVERY_DRIFT;
switch (tool) {
	case "git":
		if (args[0] === "hash-object") console.log(f.plannerSha);
		else if (args[0] === "-C" && args[2] === "ls-tree")
			console.log("fixture original protected deploy.sh");
		else process.exitCode = 88;
		break;
	case "gh": {
		const url = args.at(-1);
		if (url.endsWith("/actions/workflows/deploy-production.yml"))
			send(f.workflow);
		else if (url.endsWith("/actions/runs/7001/attempts/2")) send(f.nativeRun);
		else if (url.endsWith("/actions/runs/7001/attempts/2/jobs?per_page=100"))
			send({ jobs: f.jobs, total_count: f.jobs.length });
		else if (url.endsWith("/actions/jobs/503/logs"))
			console.log(
				"2026-01-01T00:00:00Z   PLANNED_DEPLOY_IDENTITY: direct-oidc",
			);
		else if (
			url.includes("contents/deploy/ack/template-publication-deploy.ts?ref=")
		)
			send({ type: "file", sha: f.plannerSha });
		else if (url.includes("/actions/runs/7001/artifacts?")) {
			const query = new URLSearchParams(url.split("?")[1]);
			const artifacts = [f.artifacts[query.get("name")]];
			assert.ok(artifacts[0]);
			send({ artifacts, total_count: 1 });
		} else if (/\/actions\/artifacts\/(80|81|82)\/zip$/u.test(url)) {
			process.stdout.write(
				readFileSync(join(f.root, url.split("/").at(-2) + ".zip")),
			);
		} else process.exitCode = 88;
		break;
	}
	case "helm":
		if (args.includes("history")) {
			const revisions = [
				{ revision: 111, status: "superseded" },
				{ revision: 112, status: "deployed" },
			];
			send(args.includes("1") ? revisions.slice(-1) : revisions);
		} else if (args.includes("status") && args.includes("agent-infra"))
			send(args.includes("111") ? f.before : f.deployed);
		else if (cmd.includes("get manifest")) console.log(f.deployed.manifest);
		else if (cmd.includes("get values"))
			process.stdout.write(readFileSync(join(f.root, "initial-values.json")));
		else process.exitCode = 88;
		break;
	case "kubectl": {
		if (cmd.includes("auth can-i create pods --subresource=exec")) {
			console.log(drift === "permission" ? "no" : "yes");
			if (drift === "permission") process.exitCode = 1;
		} else if (cmd.includes("auth can-i create pods")) console.log("yes");
		else if (cmd.includes("get secret deploy-log-7001-2-apply")) send(f.log);
		else if (
			cmd.includes("get pods -l app.kubernetes.io/component=platform-api")
		)
			send({ items: f.pods });
		else if (cmd.includes("exec -i agent-infra-api-fixture-")) {
			const script = args.at(-1);
			assert.match(script, /isolation level repeatable read read only/u);
			assert.match(script, /p\.id = \$\{pin\.publicationId\}/u);
			const pins = JSON.parse(readFileSync(0, "utf8"));
			assert.deepEqual(
				pins.map((pin) => pin.publicationId),
				f.records.map((row) => row.binding.publicationId),
			);
			const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
			send(
				f.records.map(({ binding }, i) => ({
					publicationId: binding.publicationId,
					validationRef:
						drift === "validation" && i === 3
							? `template-${"f".repeat(64)}`
							: binding.validationRef,
					catalogId:
						drift === "catalog" && i === 3
							? "wrong-predecessor"
							: state[binding.publicationId] === "prepared"
								? binding.expectedPreviousPublicationId
								: binding.publicationId,
				})),
			);
		} else if (cmd.includes("get ConfigMap fixture-ca"))
			send({ data: { "ca.crt": "-----BEGIN CERTIFICATE-----" } });
		else if (cmd.includes("get Secret fixture-authority"))
			send({
				data: {
					"publications.json": Buffer.from(
						JSON.stringify({ schemaVersion: 1, publications: f.records }),
					).toString("base64"),
				},
			});
		else {
			const resource = f.resources.find((row) =>
				cmd.includes(`get ${row.kind} ${row.metadata.name} `),
			);
			if (resource?.kind === "Deployment") {
				const replicas = resource.spec.replicas;
				resource.metadata.generation = 7;
				resource.status = {
					observedGeneration: 7,
					replicas,
					readyReplicas: replicas,
					updatedReplicas: replicas,
				};
				resource.spec.template.spec.restartPolicy = "Always";
				resource.spec.template.spec.dnsPolicy = "ClusterFirst";
				if (
					drift === "pod-template" &&
					resource.metadata.name === "agent-infra-worker"
				)
					resource.spec.template.spec.runtimeClassName = "drift";
			}
			if (resource) send(resource);
			else process.exitCode = 88;
		}
		break;
	}
	default:
		process.exitCode = 88;
}
