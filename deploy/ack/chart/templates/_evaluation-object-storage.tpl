{{- define "agentInfra.evaluationStorageLabel" -}}
{{- if (.Values.evaluationStorage | default dict).enabled -}}
agent-infra.agora.io/evaluation-storage-binding: {{ .Values.evaluationStorage.bindingId | quote }}
{{- end -}}
{{- end -}}

{{- define "agentInfra.evaluationStorageMount" -}}
{{- if (.Values.evaluationStorage | default dict).enabled -}}
- {name: evaluation-storage, mountPath: /var/run/agent-infra/evaluation-storage, readOnly: true}
{{- end -}}
{{- end -}}

{{- define "agentInfra.evaluationStorageVolume" -}}
{{- if (.Values.evaluationStorage | default dict).enabled -}}
- name: evaluation-storage
  projected:
    defaultMode: 0440
    sources:
      - secret:
          name: {{ .Values.evaluationStorage.runtimeSecretName | quote }}
          items: [{key: runtime.json, path: runtime.json}]
      - downwardAPI:
          items:
            - path: namespace
              fieldRef: {fieldPath: metadata.namespace}
            - path: binding-id
              fieldRef: {fieldPath: "metadata.labels['agent-infra.agora.io/evaluation-storage-binding']"}
{{- end -}}
{{- end -}}
