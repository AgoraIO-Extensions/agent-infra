import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseAllDocuments } from "yaml";
import { validateHistoricalReceiptBundle } from "../../apps/platform-api/src/connection-historical-revocation-bundle.ts";
import {
	deploymentInputRequirements,
	verifyHistoricalReceiptConfigMap,
} from "./bootstrap-inputs.ts";
import { readProductionHistoricalReceiptInput } from "./production-historical-receipt-input.ts";

type Kubectl = (args: string[], input?: string, maxBuffer?: number) => string;
type HistoryDeployment = { binding: string; create?: () => void };
const inputKeyProjection =
	'{{printf "%s\\n%s\\n%s\\n" .kind .metadata.namespace .metadata.name}}{{range $key, $value := .data}}{{printf "%s\\n" $key}}{{end}}';

function checkOrdinaryInputs(
	rendered: string,
	namespace: string,
	dependencies: ReturnType<typeof deploymentInputRequirements>["dependencies"],
	historyName: string,
	kubectl: Kubectl,
) {
	const declared = new Map<string, Record<string, unknown>>();
	for (const doc of parseAllDocuments(rendered)) {
		assert(doc.errors.length === 0);
		const object = doc.toJSON();
		if (object?.kind !== "ConfigMap" && object?.kind !== "Secret") continue;
		const scope = object.metadata?.namespace || namespace;
		const name = object.metadata?.name;
		assert(typeof name === "string");
		assert(object.kind !== "ConfigMap" || scope !== namespace || name !== historyName);
		const key = `${scope}/${object.kind}/${name}`;
		assert(!declared.has(key));
		declared.set(key, {
			...object.data,
			...(object.kind === "Secret" && object.stringData),
		});
	}
	for (const { kind, name, namespace: target = namespace, keys } of dependencies) {
		const local = declared.get(`${target}/${kind}/${name}`);
		if (local) {
			assert([...keys].every(key => Object.hasOwn(local, key)));
			continue;
		}
		// For ordinary material, the executor needs presence and key names only.
		const [seenKind, seenNamespace, seenName, ...seenKeys] = kubectl([
			"-n", target, "get", kind, name, "-o", `go-template=${inputKeyProjection}`,
		]).split("\n");
		assert(seenKind === kind && seenNamespace === target && seenName === name);
		assert([...keys].every(key => seenKeys.includes(key)));
	}
}

export function prepareProductionHistoricalReceiptDeployment(
	rendered: string,
	namespace: string,
	planned: string | undefined,
	kubectl: Kubectl,
): HistoryDeployment | undefined {
	const { dependencies, history } = deploymentInputRequirements(rendered, namespace);
	if (!history) {
		assert(!planned);
		return undefined;
	}
	assert(history.namespace === namespace);
	const reference = { ...history, namespace };
	const namespaceUid = kubectl(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]).trim();
	assert(/^[0-9a-f-]{36}$/u.test(namespaceUid));
	const referenceDigest = createHash("sha256")
		.update(JSON.stringify([namespaceUid, namespace, history.name, history.digest]))
		.digest("hex");
	if (planned !== undefined)
		assert(new RegExp(`^${referenceDigest}:(?:[a-f0-9]{64}|reuse)$`, "u").test(planned));

	const exists = () => {
		const raw = kubectl([
			"-n", namespace, "get", "configmap", history.name, "--ignore-not-found", "-o", "json",
		], undefined, 2 * 1024 * 1024);
		if (!raw.trim()) return false;
		verifyHistoricalReceiptConfigMap(JSON.parse(raw), reference);
		return true;
	};
	checkOrdinaryInputs(rendered, namespace, dependencies, history.name, kubectl);
	if (exists()) return { binding: `${referenceDigest}:reuse` };

	assert(!planned?.endsWith(":reuse"));
	const { files, inputDigest } = readProductionHistoricalReceiptInput(
		(args, maxBuffer) => kubectl(args, undefined, maxBuffer),
	);
	assert(validateHistoricalReceiptBundle(Object.entries(files)).digest === history.digest);
	const binding = `${referenceDigest}:${inputDigest}`;
	assert(planned === undefined || planned === binding);
	assert(kubectl(["auth", "can-i", "create", "configmaps", "-n", namespace]).trim() === "yes");
	return {
		binding,
		create() {
			try {
				kubectl(["-n", namespace, "create", "-f", "-", "-o", "name"], JSON.stringify({
					apiVersion: "v1",
					kind: "ConfigMap",
					metadata: { name: history.name, namespace },
					immutable: true,
					data: files,
				}));
			} catch {
				// A concurrent create or lost response is resolved by exact readback below.
			}
			assert(exists());
		},
	};
}
