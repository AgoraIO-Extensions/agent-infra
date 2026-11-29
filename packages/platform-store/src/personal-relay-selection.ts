import { randomUUID } from "node:crypto";
import {
	type ExternalRelayAuthorizationsV2,
	PersonalRelayAuthorizationSelection,
} from "@agent-infra/contracts/pilot";
import type { TransactionSql } from "postgres";

import type { ExternalServiceStore } from "./external-services.js";

export type PersonalRelayDirectoryReader = Pick<
	ExternalServiceStore,
	"relayAuthorizations"
>;
type Directory = ReturnType<typeof ExternalRelayAuthorizationsV2.parse>;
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

export async function freezePersonalRelayReference(
	tx: TransactionSql,
	subjectId: string,
	serviceId: string,
	revision: number,
	item: Directory["items"][number],
) {
	await tx`insert into platform.relay_key_subjects(purpose,subject_id) values ('personal',${subjectId}) on conflict do nothing`;
	const [subject] = await tx<
		{ last_version: string }[]
	>`select last_version from platform.relay_key_subjects where purpose='personal' and subject_id=${subjectId} for update`;
	if (!subject) throw new Error("Relay subject unavailable");
	const [old] = await tx<
		{ key_id: string; key_version: string }[]
	>`select key_id,key_version from platform.relay_key_versions where purpose='personal' and subject_id=${subjectId} and service_id=${serviceId} and service_revision=${revision} and authorization_ref=${item.ref} and authorization_version=${item.version}`;
	if (old)
		return {
			purpose: "personal" as const,
			subjectId,
			keyVersion: Number(old.key_version),
			keyId: old.key_id,
		};
	const keyVersion = Number(subject.last_version) + 1;
	const keyId = randomUUID();
	await tx`insert into platform.relay_key_versions (purpose,subject_id,key_id,key_version,service_id,service_revision,authorization_ref,authorization_version) values('personal',${subjectId},${keyId},${keyVersion},${serviceId},${revision},${item.ref},${item.version})`;
	await tx`update platform.relay_key_subjects set last_version=${keyVersion} where purpose='personal' and subject_id=${subjectId}`;
	return { purpose: "personal" as const, subjectId, keyVersion, keyId };
}

export async function personalRelayForAdmission(
	tx: TransactionSql,
	subjectId: string,
	endpointId: string,
	directoryReader: PersonalRelayDirectoryReader | undefined,
	manual: () => Promise<
		import("./relay-key-versions.js").RelayKeyVersionBindingV1 | null
	>,
) {
	const [service] = await tx<
		{ id: string; active: number; relay_authorization: boolean }[]
	>`select s.id,s.active,v.relay_authorization from platform.external_services s join platform.external_service_versions v on(v.id,v.revision)=(s.id,s.active) where s.model_endpoint_id=${endpointId} for share of s`;
	if (!service?.relay_authorization) return manual();
	const saved = await lockPersonalRelayPreference(tx, subjectId, service.id);
	// Until the employee explicitly chooses supplier authorization, a saved manual key takes precedence.
	if (!saved || saved.manual) {
		const key = await manual();
		if (key) return key;
	}
	if (!directoryReader)
		throw new Error("Relay authorization directory unavailable");
	const { directory } = await directoryReader.relayAuthorizations(
		service.id,
		service.active,
		{ actorId: subjectId, traceId: "relay-admission" },
		AbortSignal.timeout(6000),
	);
	const { effective } = selectedPersonalRelay(
		directory,
		service.active,
		saved,
		false,
	);
	return effective
		? freezePersonalRelayReference(
				tx,
				subjectId,
				service.id,
				service.active,
				effective,
			)
		: null;
}
