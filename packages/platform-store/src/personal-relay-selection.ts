import { randomUUID } from "node:crypto";
import {
	type ExternalRelayAuthorizationsV2,
	PersonalRelayAuthorizationSelection,
} from "@agent-infra/contracts/pilot";
import type { TransactionSql } from "postgres";

import type { ExternalServiceStore } from "./external-services.js";
import type { RelayKeyPurposeV1 } from "./relay-key-versions.js";

export type RelayDirectoryReader = Pick<
	ExternalServiceStore,
	"relayAuthorizations" | "agentRelayAuthorizations"
>;
type Directory = Pick<
	ReturnType<typeof ExternalRelayAuthorizationsV2.parse>,
	"items"
>;
type Preference = {
	revision: number;
	service_revision: number;
	override_ref: string | null;
	manual: boolean;
};

export function selectedPersonalRelay(
	directory: Directory,
	revision: number,
	saved: Preference | undefined,
	manualActive: boolean,
) {
	const override = saved?.override_ref ?? null;
	const effective = manualActive
		? undefined
		: override === null
			? directory.items[0]
			: saved?.service_revision === revision
				? directory.items.find((item) => item.ref === override)
				: undefined;
	return {
		effective,
		view: PersonalRelayAuthorizationSelection.parse({
			revision: saved?.revision ?? 0,
			items: directory.items.map(({ ref, displayName }) => ({
				ref,
				displayName,
			})),
			overrideRef: override,
			selection: manualActive
				? "manual"
				: effective
					? override === null
						? "auto"
						: "override"
					: "unavailable",
			effectiveRef: effective?.ref ?? null,
		}),
	};
}

// Serialize preference changes with a manual replacement, including the first write on a new endpoint.
export async function lockPersonalRelayChoices(
	tx: TransactionSql,
	subjectId: string,
) {
	await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["personal-relay-selection", subjectId])},0))`;
}

export async function readAgentRelayPreference(
	tx: TransactionSql,
	agentId: string,
	serviceId: string,
) {
	const [saved] = await tx<
		Preference[]
	>`select revision,service_revision,override_ref,manual from platform.agent_relay_selections where agent_id=${agentId} and service_id=${serviceId}`;
	return saved;
}

export async function lockPersonalRelayPreference(
	tx: TransactionSql,
	subjectId: string,
	serviceId: string,
) {
	// Serialize the initially absent row with both the first save and a concurrent admission.
	await lockPersonalRelayChoices(tx, subjectId);
	const [saved] = await tx<
		Preference[]
	>`select revision,service_revision,override_ref,manual from platform.personal_relay_selections where subject_id=${subjectId} and service_id=${serviceId}`;
	return saved;
}

async function freezeRelayReference(
	tx: TransactionSql,
	subjectId: string,
	serviceId: string,
	revision: number,
	item: { ref: string; version: string },
	purpose: RelayKeyPurposeV1,
) {
	await tx`insert into platform.relay_key_subjects(purpose,subject_id) values (${purpose},${subjectId}) on conflict do nothing`;
	const [subject] = await tx<
		{ last_version: string }[]
	>`select last_version from platform.relay_key_subjects where purpose=${purpose} and subject_id=${subjectId} for update`;
	if (!subject) throw new Error("Relay subject unavailable");
	const [old] = await tx<
		{ key_id: string; key_version: string }[]
	>`select key_id,key_version from platform.relay_key_versions where purpose=${purpose} and subject_id=${subjectId} and service_id=${serviceId} and service_revision=${revision} and authorization_ref=${item.ref} and authorization_version=${item.version}`;
	if (old)
		return {
			purpose,
			subjectId,
			keyVersion: Number(old.key_version),
			keyId: old.key_id,
		};
	const keyVersion = Number(subject.last_version) + 1;
	const keyId = randomUUID();
	await tx`insert into platform.relay_key_versions (purpose,subject_id,key_id,key_version,service_id,service_revision,authorization_ref,authorization_version) values(${purpose},${subjectId},${keyId},${keyVersion},${serviceId},${revision},${item.ref},${item.version})`;
	await tx`update platform.relay_key_subjects set last_version=${keyVersion} where purpose=${purpose} and subject_id=${subjectId}`;
	return { purpose, subjectId, keyVersion, keyId };
}

async function isManualRelayKey(
	tx: TransactionSql,
	binding: import("./relay-key-versions.js").RelayKeyVersionBindingV1,
) {
	const [row] = await tx<{ service_id: string | null }[]>`
		select service_id from platform.relay_key_versions
		where purpose=${binding.purpose} and subject_id=${binding.subjectId}
			and key_id=${binding.keyId} and key_version=${binding.keyVersion}
	`;
	return row?.service_id === null;
}

export async function relayForAdmission(
	tx: TransactionSql,
	purpose: RelayKeyPurposeV1,
	subjectId: string,
	endpointId: string,
	directoryReader: RelayDirectoryReader | undefined,
	manual: () => Promise<
		import("./relay-key-versions.js").RelayKeyVersionBindingV1 | null
	>,
) {
	const [service] = await tx<
		{
			id: string;
			active: number | null;
			enabled_once: boolean;
			relay_authorization: boolean | null;
		}[]
	>`select s.id,s.active,s.enabled_once,v.relay_authorization from platform.external_services s left join platform.external_service_versions v on(v.id,v.revision)=(s.id,s.active) where s.model_endpoint_id=${endpointId} for share of s`;
	if (service?.enabled_once && service.active === null) return null;
	if (!service?.active || !service.relay_authorization) return manual();
	// Agent manual-key changes and admission already serialize on the Agent row.
	// Employee preferences are separate, even when both subject IDs are identical.
	const saved =
		purpose === "personal"
			? await lockPersonalRelayPreference(tx, subjectId, service.id)
			: await readAgentRelayPreference(tx, subjectId, service.id);
	const manualKey = !saved || saved.manual ? await manual() : null;
	const manualOverride = manualKey
		? saved?.manual ||
			(purpose === "personal" && (await isManualRelayKey(tx, manualKey)))
		: false;
	if (manualKey && (!manualOverride || purpose !== "personal"))
		return manualKey;
	if (!directoryReader)
		throw new Error("Relay authorization directory unavailable");
	const signal = AbortSignal.timeout(6000);
	const receipt =
		purpose === "personal"
			? await directoryReader.relayAuthorizations(
					service.id,
					service.active,
					{ actorId: subjectId, traceId: "relay-admission" },
					signal,
				)
			: await directoryReader.agentRelayAuthorizations(
					service.id,
					service.active,
					subjectId,
					signal,
				);
	if (
		receipt.revision !== service.active ||
		receipt.directory.instanceId !== service.id ||
		receipt.directory.subjectId !== subjectId ||
		(purpose === "agent-default" &&
			(receipt.directory.schemaVersion !== 3 ||
				receipt.directory.purpose !== purpose))
	)
		throw new Error("Invalid relay authorization scope");
	if (manualOverride && purpose === "personal")
		return receipt.directory.items.length ? manualKey : null;
	const { effective } = selectedPersonalRelay(
		receipt.directory,
		service.active,
		saved,
		false,
	);
	return effective
		? freezeRelayReference(
				tx,
				subjectId,
				service.id,
				service.active,
				effective,
				purpose,
			)
		: null;
}
