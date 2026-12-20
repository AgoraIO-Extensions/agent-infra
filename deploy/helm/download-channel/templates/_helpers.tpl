{{- define "channel.service" -}}
http://{{ .Release.Name }}.{{ .Release.Namespace }}.svc.{{ .Values.client.clusterDomain }}:{{ .Values.servicePort }}
{{- end -}}

{{- define "channel.locked" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: {drop: ["ALL"]}
{{- end -}}
