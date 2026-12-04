import { timingSafeEqual } from "node:crypto";
import { digest, object, type PortalTransport, target } from "./portal.ts";

const materialKeys = [
	"accounts.json",
	"employee-grant.json",
	"worker-token",
] as const;
const secretName = "agents-anywhere-adapter-accounts";
const claimName = "agents-anywhere-adapter-operations";
const namespacePath = `/api/v1/namespaces/${target.namespace}`;
const storageUnits = ["", "Ki", "Mi", "Gi", "Ti", "Pi", "Ei"];

function storageBytes(value: unknown) {
	if (typeof value !== "string") return;
	const [, quantity, unit = ""] =
		/^([1-9]\d{0,18})([KMGTPE]i)?$/u.exec(value) ?? [];
	if (!quantity) return;
	return BigInt(quantity) << BigInt(10 * storageUnits.indexOf(unit));
}

export type MaterialData = Readonly<
	Record<(typeof materialKeys)[number], Uint8Array>
>;
export type MaterialSpec = Readonly<{
	namespaceUid: string;
	versionRef: string;
	storage: {
		storageClassName: string;
		size: string;
		accessMode: "ReadWriteOnce" | "ReadWriteMany";
		volumeMode: "Filesystem";
	};
}>;

export async function prepareMaterials(
	transport: PortalTransport,
	spec: MaterialSpec,
	files: MaterialData,
) {
	return materialReadback(transport, spec, files, true);
}

export async function verifyMaterials(
	transport: PortalTransport,
	spec: MaterialSpec,
	files: MaterialData,
) {
	return materialReadback(transport, spec, files, false);
}

// The caller supplies an approved, TLS-verified machine transport for this HCI cluster.
async function materialReadback(
	transport: PortalTransport,
	spec: MaterialSpec,
	files: MaterialData,
	create: boolean,
) {
	async function request(path: string, body?: object) {
		try {
			const response = await transport(path, {
				method: body ? "POST" : "GET",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: body ? JSON.stringify(body) : null,
				redirect: "error",
				cache: "no-store",
				signal: AbortSignal.timeout(15_000),
			});
			const value = object(await response.json());
			if (
				!response.redirected &&
				!body &&
				response.status === 404 &&
				value.kind === "Status" &&
				value.reason === "NotFound"
			)
				return null;
			if (!response.ok || response.redirected) throw new Error();
			return value;
		} catch {
			throw new Error("HCI_MATERIAL_REQUEST_FAILED");
		}
	}
	const storage = spec.storage;
	const approvedBytes = storageBytes(storage.size);
	if (
		!spec.namespaceUid ||
		!/^[0-9a-f]{64}$/u.test(spec.versionRef) ||
		!/^[a-z0-9](?:[-.a-z0-9]{0,251}[a-z0-9])?$/u.test(
			storage.storageClassName,
		) ||
		!/^[1-9]\d*(?:Mi|Gi|Ti)$/u.test(storage.size) ||
		approvedBytes === undefined ||
		approvedBytes > (1n << 63n) - 1n ||
		!["ReadWriteOnce", "ReadWriteMany"].includes(storage.accessMode) ||
		storage.volumeMode !== "Filesystem" ||
		digest(Object.keys(files).sort()) !== digest([...materialKeys].sort()) ||
		!materialKeys.every(
			(name) => files[name] instanceof Uint8Array && files[name].byteLength > 0,
		)
	) {
		throw new Error("HCI_MATERIAL_INPUT_INVALID");
	}
	const [version, namespace, storageClass] = await Promise.all([
		request("/version"),
		request(namespacePath),
		request(
			`/apis/storage.k8s.io/v1/storageclasses/${storage.storageClassName}`,
		),
	]);
	if (
		version?.gitVersion !== "v1.16.14" ||
		namespace?.kind !== "Namespace" ||
		object(namespace.metadata).uid !== spec.namespaceUid ||
		object(namespace.metadata).name !== target.namespace
	) {
		throw new Error("HCI_TARGET_MISMATCH");
	}
	if (
		!storageClass ||
		object(storageClass.metadata).name !== storage.storageClassName ||
		!["Immediate", "WaitForFirstConsumer"].includes(
			String(storageClass.volumeBindingMode),
		)
	) {
		throw new Error("HCI_STORAGE_CLASS_MISMATCH");
	}
	const secretData = Object.fromEntries(
		materialKeys.map((key) => [
			key,
			Buffer.from(files[key]).toString("base64"),
		]),
	);
	const claimSpec = {
		storageClassName: storage.storageClassName,
		accessModes: [storage.accessMode],
		volumeMode: storage.volumeMode,
		resources: { requests: { storage: storage.size } },
	};
	const secretPath = `${namespacePath}/secrets/${secretName}`;
	const claimPath = `${namespacePath}/persistentvolumeclaims/${claimName}`;
	let [secret, claim] = await Promise.all([
		request(secretPath),
		request(claimPath),
	]);
	function identity(
		value: Record<string, unknown>,
		name: string,
		kind: string,
	) {
		const {
			uid,
			resourceVersion,
			name: actualName,
			namespace,
			deletionTimestamp,
		} = object(value.metadata);
		if (
			value.apiVersion !== "v1" ||
			value.kind !== kind ||
			actualName !== name ||
			namespace !== target.namespace ||
			deletionTimestamp ||
			typeof uid !== "string" ||
			!uid ||
			typeof resourceVersion !== "string" ||
			!resourceVersion
		) {
			throw new Error("HCI_MATERIAL_IDENTITY_MISMATCH");
		}
		return { name, uid, resourceVersion };
	}

	function checkSecret(value: Record<string, unknown>) {
		identity(value, secretName, "Secret");
		const data = object(value.data);
		if (
			value.type !== "Opaque" ||
			Object.keys(data).length !== materialKeys.length ||
			!materialKeys.every((key) => {
				const stored =
					typeof data[key] === "string"
						? Buffer.from(data[key], "base64")
						: Buffer.alloc(0);
				const expected = files[key];
				return (
					stored.length === expected.length && timingSafeEqual(stored, expected)
				);
			})
		)
			throw new Error("MATERIAL_SECRET_MISMATCH");
	}
	function checkClaim(value: Record<string, unknown>) {
		identity(value, claimName, "PersistentVolumeClaim");
		const current = object(value.spec);
		const { storageClassName, accessModes, volumeMode } = current;
		const resources = object(current.resources);
		const requests = object(resources.requests);
		if (
			current.selector != null ||
			current.dataSource != null ||
			current.dataSourceRef != null ||
			storageBytes(requests.storage) !== approvedBytes ||
			digest({
				storageClassName,
				accessModes,
				volumeMode,
				resources: {
					...resources,
					requests: { ...requests, storage: storage.size },
				},
			}) !== digest(claimSpec)
		) {
			throw new Error("MATERIAL_PVC_MISMATCH");
		}
	}
	if (secret) checkSecret(secret);
	if (claim) checkClaim(claim);
	async function createAndRead(collection: string, path: string, body: object) {
		// On any uncertain response, read the same name. Never overwrite a concurrently created object.
		try {
			await request(collection, body);
		} catch {
			/* reconcile by name */
		}
		const current = await request(path);
		if (!current) throw new Error("HCI_MATERIAL_CREATE_UNCONFIRMED");
		return current;
	}
	if (create && !secret) {
		secret = await createAndRead(`${namespacePath}/secrets`, secretPath, {
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: { name: secretName, namespace: target.namespace },
			data: secretData,
		});
	}
	if (!secret) throw new Error("HCI_MATERIAL_MISSING");
	checkSecret(secret);
	if (create && !claim) {
		claim = await createAndRead(
			`${namespacePath}/persistentvolumeclaims`,
			claimPath,
			{
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: { name: claimName, namespace: target.namespace },
				spec: claimSpec,
			},
		);
	}
	if (!claim) throw new Error("HCI_MATERIAL_MISSING");
	checkClaim(claim);
	const phase = object(claim.status).phase;
	if (
		phase !== "Bound" &&
		!(
			phase === "Pending" &&
			(create || storageClass.volumeBindingMode === "WaitForFirstConsumer")
		)
	) {
		throw new Error("MATERIAL_PVC_NOT_READY");
	}

	return {
		versionRef: spec.versionRef,
		secret: identity(secret, secretName, "Secret"),
		pvc: {
			...identity(claim, claimName, "PersistentVolumeClaim"),
			phase,
			storage,
		},
	};
}
