{{- define "agents-anywhere.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end }}

{{- define "agents-anywhere.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := include "agents-anywhere.name" . -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
The native labels match the installed 0.2.5 render. They are also part of the
ConfigMap and Secret bytes hashed into the API Pod template. Helm package and
Demeter release versions must not change those bytes.
*/}}
{{- define "agents-anywhere.labels" -}}
helm.sh/chart: agents-anywhere-0.2.5
app.kubernetes.io/name: {{ include "agents-anywhere.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: "2.2.0"
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "agents-anywhere.adapterLabels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "agents-anywhere.selectorLabels" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end }}

{{- define "agents-anywhere.componentName" -}}
{{- printf "%s-%s" (include "agents-anywhere.fullname" .root) .component | trunc 63 | trimSuffix "-" -}}
{{- end }}

{{- define "agents-anywhere.componentLabels" -}}
{{ include "agents-anywhere.labels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "agents-anywhere.hciAuthPluginName" -}}
{{- default (printf "%s-hci-auth" (include "agents-anywhere.fullname" .)) .Values.hciAuth.pluginName -}}
{{- end }}

{{- define "agents-anywhere.selectorLabels" -}}
app.kubernetes.io/name: {{ include "agents-anywhere.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "agents-anywhere.secretName" -}}
{{- printf "%s-env" (include "agents-anywhere.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end }}

{{- define "agents-anywhere.configName" -}}
{{- printf "%s-config" (include "agents-anywhere.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end }}

{{- define "agents-anywhere.dataPvcName" -}}
{{- printf "%s-data" (include "agents-anywhere.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end }}

{{- define "agents-anywhere.ingressHost" -}}
{{- default (printf "agents-anywhere.%s" .Values.global.domainSuffix) .Values.ingress.host -}}
{{- end }}

{{- define "agents-anywhere.tlsSecretName" -}}
{{- $host := include "agents-anywhere.ingressHost" . -}}
{{- default (printf "%s-tls" ($host | replace "." "-")) .Values.ingress.tlsSecretName -}}
{{- end }}

{{- define "agents-anywhere.publicUrl" -}}
{{- if .Values.server.publicOrigin -}}
{{- .Values.server.publicOrigin | trimSuffix "/" -}}
{{- else -}}
{{- printf "%s://%s" .Values.global.publicScheme (include "agents-anywhere.ingressHost" .) -}}
{{- end -}}
{{- end }}

{{- define "agents-anywhere.postgresHost" -}}
{{- include "agents-anywhere.componentName" (dict "root" . "component" "postgresql") -}}
{{- end }}

{{- define "agents-anywhere.redisHost" -}}
{{- include "agents-anywhere.componentName" (dict "root" . "component" "redis") -}}
{{- end }}

{{- define "agents-anywhere.databaseUrl" -}}
{{- $password := required "secrets.postgresPassword is required; provide it from a deploy-time values file" .Values.secrets.postgresPassword -}}
{{- printf "postgresql+asyncpg://%s:%s@%s:5432/%s" .Values.postgresql.username $password (include "agents-anywhere.postgresHost" .) .Values.postgresql.database -}}
{{- end }}

{{- define "agents-anywhere.redisUrl" -}}
{{- $password := required "secrets.redisPassword is required; provide it from a deploy-time values file" .Values.secrets.redisPassword -}}
{{- printf "redis://:%s@%s:6379/0" $password (include "agents-anywhere.redisHost" .) -}}
{{- end }}
