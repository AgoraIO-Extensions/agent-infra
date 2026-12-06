{{- define "ack.labels" -}}
app.kubernetes.io/name: agent-infra
app.kubernetes.io/managed-by: Helm
{{- end }}
{{- define "ack.pullSecrets" -}}
{{- with .Values.images.pullSecrets }}
imagePullSecrets:
{{- range . }}
  - name: {{ . }}
{{- end }}
{{- end }}
{{- end }}
{{- define "ack.securityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile:
  type: RuntimeDefault
{{- end }}
{{- define "ack.scheduling" -}}
{{- with . }}
{{- with .nodeSelector }}
nodeSelector:
{{ toYaml . | nindent 2 }}
{{- end }}
{{- with .nodeName }}
nodeName: {{ . }}
{{- end }}
{{- with .tolerations }}
tolerations:
{{ toYaml . | nindent 2 }}
{{- end }}
{{- end }}
{{- end }}

{{- define "agentInfra.maintenanceConsumerImages" -}}
{{- $images := concat (list .consumerImage) (.consumerImages | default (list)) | compact | uniq -}}
{{- required "maintenanceTerminal requires at least one consumer image" (join "," $images) -}}
{{- end -}}

{{/* Workload references follow the business namespace. Helm ownership follows .Release.Namespace. */}}
{{- define "ack.workloadNamespace" -}}
{{- default .Release.Namespace .Values.workloadNamespace -}}
{{- end -}}

{{/* Preserve the default manifest bytes, relying on Helm's release namespace unless overridden. */}}
{{- define "ack.workloadNamespaceField" -}}
{{- with .Values.workloadNamespace -}}
{{- printf "\n  namespace: %s" (. | quote) -}}
{{- end -}}
{{- end -}}

{{- define "ack.agentWorkloadPlacementEnv" -}}
{{- if .Values.agentWorkloadScheduling.enabled -}}
{{- $placement := dict "architecture" .Values.agentWorkloadScheduling.architecture "legacyUnplaced" .Values.agentWorkloadScheduling.legacyUnplaced -}}
{{- if eq .Values.agentWorkloadScheduling.compute "acs" -}}
{{- $_ := set $placement "compute" "acs" -}}
{{- end -}}
- name: AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT
  value: {{ $placement | toJson | quote }}
{{- end -}}
{{- end -}}
