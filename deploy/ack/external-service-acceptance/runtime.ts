import { tmpdir } from "node:os";
import {
	assertSourceOnMain,
	planFromPublication,
	prefixPattern,
	receiverRuntimeImageName,
	validatePublicationRun,
	type MirrorReceipt,
} from "../../release/image-mirror.ts";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { repository, sha256 } from "./objects.ts";
import { ReceiptError } from "./restore.ts";

const manifestDigest = /^sha256:[a-f0-9]{64}$/u;
const sourceSha = /^[a-f0-9]{40}$/u;
const actionId = /^[1-9][0-9]{0,14}$/u;
const mirrorPath = ".github/workflows/mirror-images.yml";
const publishPath = ".github/workflows/publish-images.yml";
type ArtifactReader = Pick<ReturnType<typeof previewArtifactReader>, "json" | "read">;

type RuntimeStage = "binding" | "publication" | "mirror";
type PhaseResult = "passed" | "failed" | "pending";

export class RuntimeVerificationError extends ReceiptError {
	readonly phase: RuntimeStage;

	constructor(message: string, phase: RuntimeStage) {
		super(message);
		this.phase = phase;
	}

	get publication(): PhaseResult {
		return this.phase === "publication" ? "failed" : this.phase === "mirror" ? "passed" : "pending";
	}

	get mirror(): PhaseResult {
		return this.phase === "mirror" ? "failed" : "pending";
	}
}

function requireRuntime(value: unknown, code: string): asserts value {
	if (!value) throw new ReceiptError(code);
}

export function receiverRuntime(
	env: NodeJS.ProcessEnv,
	currentSha: string,
	reader: ArtifactReader = previewArtifactReader(env, env.GITHUB_TOKEN ?? env.GH_TOKEN, env.RUNNER_TEMP ?? tmpdir()),
) {
	let phase: RuntimeStage = "binding";
	try {
		const binding = JSON.parse(env.ACK_4438_RUNTIME ?? "");
		const prefix = env.ACK_4438_RUNTIME_PREFIX ?? "";
		requireRuntime(binding && sourceSha.test(binding.sourceSha) && sourceSha.test(currentSha) &&
			actionId.test(binding.publicationRun ?? "") && actionId.test(binding.publicationAttempt ?? "") &&
			actionId.test(binding.mirrorRun ?? "") && actionId.test(binding.mirrorAttempt ?? "") &&
			manifestDigest.test(binding.digest ?? "") && prefixPattern.test(prefix), "ACK_4438_RUNTIME_BINDING_INVALID");
		for (const key of ["sourceSha", "publicationRun", "publicationAttempt", "mirrorRun", "mirrorAttempt", "digest"]) {
			requireRuntime(typeof binding[key] === "string", "ACK_4438_RUNTIME_BINDING_INVALID");
		}
		requireRuntime(Object.keys(binding).length === 6, "ACK_4438_RUNTIME_BINDING_INVALID");

		phase = "publication";
		const publication = reader.json(`actions/runs/${binding.publicationRun}/attempts/${binding.publicationAttempt}`);
		const publicationWorkflow = reader.json("actions/workflows/publish-images.yml");
		requireRuntime(publicationWorkflow.path === publishPath && publicationWorkflow.id === publication.workflow_id &&
			validatePublicationRun(publication, binding.publicationRun, binding.publicationAttempt) === binding.sourceSha,
			"ACK_4438_RUNTIME_PUBLICATION_INVALID");
		assertSourceOnMain(reader.json(`compare/${binding.sourceSha}...${currentSha}?per_page=1`));
		const publicationText = reader.read(Number(binding.publicationRun),
			`published-indexes-${binding.sourceSha}-${binding.publicationAttempt}`, "published-indexes.jsonl");
		requireRuntime(publicationText, "ACK_4438_RUNTIME_PUBLICATION_MISSING");
		const plan = planFromPublication(publicationText, undefined, binding.sourceSha);
		requireRuntime(plan.status === "planned" && plan.images.some(({ name, digest }) =>
			name === receiverRuntimeImageName && digest === binding.digest), "ACK_4438_RUNTIME_MANIFEST_MISMATCH");

		phase = "mirror";
		const mirror = reader.json(`actions/runs/${binding.mirrorRun}/attempts/${binding.mirrorAttempt}`);
		const mirrorWorkflow = reader.json("actions/workflows/mirror-images.yml");
		const title = mirror.display_title?.split("|").map((part: string) => part.trim());
		const titleMatches = title?.[1] === "mirror-images" && title[2] === "main" &&
			title[3] === binding.publicationRun &&
			(mirror.event === "workflow_run" ? title.length === 4 : mirror.event === "workflow_dispatch" && title.length === 5 &&
				title[4] === binding.publicationAttempt);
		requireRuntime(String(mirror.id) === binding.mirrorRun && String(mirror.run_attempt) === binding.mirrorAttempt &&
			mirrorWorkflow.path === mirrorPath && mirrorWorkflow.id === mirror.workflow_id &&
			[mirrorPath, mirrorPath + "@main", mirrorPath + "@refs/heads/main"].includes(mirror.path) &&
			mirror.repository?.full_name === repository && mirror.head_repository?.full_name === repository &&
			mirror.head_branch === "main" && mirror.status === "completed" && mirror.conclusion === "success" &&
			title?.[0] === mirror.event && titleMatches, "ACK_4438_RUNTIME_MIRROR_INVALID");
		const mirrorText = reader.read(Number(binding.mirrorRun), `mirror-receipt-${binding.mirrorAttempt}`, "mirror-receipt.json");
		requireRuntime(mirrorText, "ACK_4438_RUNTIME_MIRROR_MISSING");
		const receipt: MirrorReceipt = JSON.parse(mirrorText);
		const proof = receipt.receiverRuntime;
		const images = receipt.images?.filter(({ name }) => name === receiverRuntimeImageName);
		requireRuntime(receipt.schemaVersion === 1 && receipt.status === "passed" &&
			receipt.sourceSha === binding.sourceSha && proof && proof.publication.run === binding.publicationRun &&
			proof?.publication.attempt === binding.publicationAttempt && proof.platform === "linux/amd64" &&
			proof.prefixSha256 === sha256(prefix) && images?.length === 1 && images[0].digest === binding.digest &&
			["copied", "present"].includes(images[0].status), "ACK_4438_RUNTIME_MIRROR_MISMATCH");
		return {
			image: `${prefix}/${receiverRuntimeImageName}@${binding.digest}`,
			publicImage: `ghcr.io/agoraio-extensions/agent-infra/${receiverRuntimeImageName}@${binding.digest}`,
			mirrorReceiptSha256: sha256(mirrorText),
		};
	} catch (error) {
		if (error instanceof ReceiptError) throw new RuntimeVerificationError(error.message, phase);
		const timedOut = error instanceof Error &&
			((error as NodeJS.ErrnoException).code === "ETIMEDOUT" || error.name === "TimeoutError");
		const reason = phase === "binding" ? "BINDING_INVALID"
			: `${phase.toUpperCase()}_${timedOut ? "TIMEOUT" : "RECEIPT_UNVERIFIED"}`;
		throw new RuntimeVerificationError(`ACK_4438_RUNTIME_${reason}`, phase);
	}
}
