{{/*
Expand the name of the chart.
*/}}
{{- define "site-manager.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "site-manager.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "site-manager.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "site-manager.groupName" -}}
{{- $name := .Release.Name -}}
{{- if and .Release.Namespace (ne .Release.Namespace "default") -}}
{{- $name = printf "%s.%s" .Release.Namespace $name -}}
{{- end -}}
{{- if gt (len $name) 63 -}}{{ fail "AppGroup name exceeds the 63 character label limit" }}{{- end -}}
{{- $name -}}
{{- end }}

{{- define "site-manager.labels" -}}
w7panel.com/group-name: {{ include "site-manager.groupName" . | quote }}
helm.sh/chart: {{ include "site-manager.chart" . }}
{{ include "site-manager.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "site-manager.selectorLabels" -}}
app.kubernetes.io/name: {{ include "site-manager.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "site-manager.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "site-manager.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}
