import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export function createProtectedPreflightApp(directory, tool, contract) {
	const write = (file, code) => {
		const path = join(directory, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, code);
	};
	const toolModule = (file) =>
		JSON.stringify(pathToFileURL(join(tool, "deploy/ack", file)).href);
	write(
		"deploy/ack/template-model-preflight.mjs",
		`
		import { createHmac } from "node:crypto";
		import { renderTemplatePreflightPod as render } from ${toolModule("template-model-preflight.mjs")};
		export { validateTemplatePreflightJob, prepareDeployedTemplatePreflightJob } from ${toolModule("template-model-preflight.mjs")};
		export function renderTemplatePreflightPod(input) {
			const output = render(input);
			const { metadata, spec } = output.pod;
			const [runtime] = spec.containers;
			const env = (name) => runtime.env.find(entry => entry.name === "AGENT_INFRA_RUNTIME_" + name);
			const scope = env("CONTAINER_BOUNDARY_SCOPE");
			const sign = (value) => createHmac("sha256", input.serviceToken)
				.update("agent-infra-container-boundary-v1\\0" + value).digest("base64url");
			if (scope && ${contract === "legacy"}) {
				scope.value = metadata.name;
				output.attestation = sign(metadata.name);
			}
			switch (process.env.PROTECTED_PREFLIGHT_APP_DRIFT) {
				case "name": metadata.name = "foreign-pod"; break;
				case "agent": env("AGENT_ID").value = "foreign-agent"; break;
				case "owner": metadata.labels["agent-infra.validation-owner"] = "foreign-owner"; break;
				case "scope":
					scope.value = "foreign-agent:foreign-pod";
					output.attestation = sign(scope.value);
					break;
				case "other-contract":
					scope.value = ${contract === "legacy"} ? env("AGENT_ID").value + ":" + metadata.name : metadata.name;
					output.attestation = sign(scope.value);
					break;
				case "attestation": output.attestation = "synthetic-private-invalid-attestation"; break;
				case "key": env("GRANT_PUBLIC_KEY").value = "foreign-key"; break;
				case "source": metadata.labels["agent-infra.validation-source"] = "f".repeat(40); break;
				case "config": env("MODEL_CONFIG").value = "synthetic-private-model-config"; break;
				case "image": runtime.image = "registry.example.test/foreign"; break;
				case "resources": runtime.resources.limits.cpu = "27"; break;
			}
			return output;
		}
	`,
	);
	// #5506: an App source without the module, without a used export or whose module fails to import
	// is refused rather than replaced.
	if (contract === "missing-export")
		write(
			"deploy/ack/template-validation.mjs",
			"export const templatePreflightValidationReceipt = undefined;\n",
		);
	else if (contract === "import-failure")
		write(
			"deploy/ack/template-validation.mjs",
			'import "./absent-dependency.mjs";\nexport function templatePreflightValidationReceipt() {}\n',
		);
	else if (contract !== "missing-module")
		write(
			"deploy/ack/template-validation.mjs",
			`
		export { templatePreflightValidationReceipt } from ${toolModule("template-validation.mjs")};
	`,
		);
	const admissionSource =
		"packages/agent-runtime/src/codex-container-boundary.ts";
	if (contract !== "legacy") {
		write(
			admissionSource,
			contract === "unsupported"
				? "export const verifyCodexContainerBoundaryAdmissionV1 = false;"
				: "export { verifyCodexContainerBoundaryAdmissionV1 } from " +
						JSON.stringify(pathToFileURL(join(tool, admissionSource)).href),
		);
	}
	const git = (...args) =>
		execFileSync(
			"git",
			["-C", directory, "-c", "core.hooksPath=/dev/null", ...args],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			},
		).trim();
	git("init", "--quiet");
	git("add", ".");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.test",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"--quiet",
		"-m",
		"Selected App fixture",
	);
	if (contract === "legacy") {
		// Pretend a newer build was left in this checkout. It cannot select the App's contract.
		write(
			"packages/agent-runtime/dist/index.mjs",
			"export function verifyCodexContainerBoundaryAdmissionV1() {}",
		);
	}
	return git("rev-parse", "HEAD");
}
