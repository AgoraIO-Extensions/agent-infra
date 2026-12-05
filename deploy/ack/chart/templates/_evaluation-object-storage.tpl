{{- define "agentInfra.evaluationStorageMaterialDigest" -}}
{{- $eval := .Values.evaluationStorage -}}
{{- $skill := .Values.skillHub -}}
{{- if or .Values.bootstrap.databaseOnly (not $skill.enabled) (not $skill.objectStorage.enabled) -}}
{{- fail "evaluationStorage requires the existing Skill object storage in an application release" -}}
{{- end -}}
{{- if or (not .Values.configuration.enabled) (not .Values.operations.enabled) -}}
{{- fail "evaluationStorage requires chart configuration and the API workload namespace" -}}
{{- end -}}
{{- if eq $skill.objectStorage.bucket "agent-infra-eval" -}}
{{- fail "evaluationStorage requires a separate Eval bucket" -}}
{{- end -}}
{{- if or (not (regexMatch "^[^[:space:]@]+@sha256:[a-f0-9]{64}$" .Values.images.api)) (not (regexMatch "^[^[:space:]@]+@sha256:[a-f0-9]{64}$" ($skill.objectStorage.image | default .Values.images.api))) -}}
{{- fail "evaluationStorage requires digest-pinned API and MinIO images" -}}
{{- end -}}
{{- $staging := index .Values.chartSecrets.items $eval.runtimeSecretName | default dict -}}
{{- $data := $staging.data | default dict -}}
{{- $runtime := index $data "runtime.json" | default "" -}}
{{- if or (not .Values.chartSecrets.enabled) (eq $eval.runtimeSecretName $skill.objectStorage.secretName) (ne ($staging.type | default "Opaque") "Opaque") (eq (toString $staging.keep) "false") (ne (len $data) 1) (empty $runtime) -}}
{{- fail "evaluationStorage requires a dedicated retained Opaque Secret with only runtime.json" -}}
{{- end -}}
{{- range $configuration := list (.Values.configuration.api | default dict) (.Values.configuration.worker | default dict) -}}
{{- if ne (index $configuration "evaluation-storage-binding" | default "" | b64dec | trim) $eval.bindingId -}}
{{- fail "evaluationStorage requires the approved binding in both consumer configurations" -}}
{{- end -}}
{{- if ne (index $configuration "evaluation-storage-runtime.json" | default "") $runtime -}}
{{- fail "evaluationStorage requires identical staging and consumer runtime material" -}}
{{- end -}}
{{- end -}}
{{- $runtime | b64dec | sha256sum | trunc 48 -}}
{{- end -}}
