{{- define "ack.validatePreviewSkillHub" -}}
{{- $skill := .Values.skillHub -}}
{{- $material := $skill.previewMaterials -}}
{{- $p3 := eq .Release.Namespace "agent-infra-preview-p3" -}}
{{- if or $material (and $p3 $skill.enabled) -}}
{{- $storage := $skill.objectStorage -}}
{{- if not (and $material $p3 $skill.enabled $storage.enabled .Values.chartSecrets.enabled .Values.configuration.enabled .Values.agentVersion) -}}
{{- fail "p3 Skill Hub requires approved preview materials, configuration, fixed Agent Version and versioned storage" -}}
{{- end -}}
{{- if or $skill.scannerImage $storage.image (ne (dig "source" "previewSlot" "" (.Values.deploymentRelease | default dict)) "p3") (eq $material.name $storage.secretName) (eq $storage.accessKeyKey $storage.secretKeyKey) -}}
{{- fail "p3 Skill Hub requires its own source-bound scanner and separate storage and signer Secrets" -}}
{{- end -}}
{{- $policy := index .Values.configuration.worker "skill-admission-policy.json" -}}
{{- $public := index .Values.configuration.worker "skill-signer-public.pem" -}}
{{- if not (and $policy $public (eq $policy (index .Values.configuration.api "skill-admission-policy.json")) (eq $public (index .Values.configuration.api "skill-signer-public.pem"))) -}}
{{- fail "p3 Skill Hub requires the same scanner policy and signer public key for API and Worker" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "ack.previewSkillHubEnv" -}}
- {name: AGENT_INFRA_SKILL_OBJECT_STORAGE_ENDPOINT, value: "http://agent-infra-minio:9000"}
- {name: AGENT_INFRA_SKILL_OBJECT_STORAGE_BUCKET, value: {{ .Values.skillHub.objectStorage.bucket | quote }}}
{{- end -}}

{{- define "ack.previewSkillHubVolume" -}}
{{- $storage := .root.Values.skillHub.objectStorage -}}
- name: preview-skill-hub
  projected:
    defaultMode: 288
    sources:
      - secret:
          name: {{ $storage.secretName | quote }}
          items:
            - {key: {{ $storage.accessKeyKey | quote }}, path: access-key-id}
            - {key: {{ $storage.secretKeyKey | quote }}, path: secret-access-key}
      {{- if .api }}
      - secret:
          name: {{ .root.Values.skillHub.previewMaterials.name | quote }}
          items:
            - {key: {{ .root.Values.skillHub.previewMaterials.key | quote }}, path: signer-private.pem}
      {{- end }}
{{- end -}}


{{- define "ack.validatePreviewSkillHubSandboxSecretRefs" -}}
{{- $skill := .Values.skillHub | default dict -}}
{{- if $skill.previewMaterials -}}
{{- $manual := .Values.connectionManualInstallation -}}
{{- $sandboxSecrets := list (dig "workerCaSecretRef" "name" "" $manual) (dig "hostTlsSecretRef" "name" "" $manual) (dig "connectionCallbackAuthSecretRef" "name" "" .Values.platformApi) -}}
{{- if or (has $skill.previewMaterials.name $sandboxSecrets) (has $skill.objectStorage.secretName $sandboxSecrets) -}}
{{- fail "p3 Skill Hub Secrets cannot be projected by Connection manual installation" -}}
{{- end -}}
{{- end -}}
{{- end -}}
