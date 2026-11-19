{{- define "agents-jukebox.fullname" -}}
{{- printf "%s" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agents-jukebox.labels" -}}
app.kubernetes.io/name: agents-jukebox
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "agents-jukebox.selectorLabels" -}}
app.kubernetes.io/name: agents-jukebox
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: {{ .Component }}
{{- end -}}
