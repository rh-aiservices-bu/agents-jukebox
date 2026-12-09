{{- define "agents-jukebox.fullname" -}}
{{- printf "%s" .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* #230 review E — the proxy's object name. `fullname` can already be 53
       characters (Helm's release-name limit), so the "-maas-proxy" suffix can
       push the DNS label past 63; every reference (the three metadata.name
       fields and the Route's spec.to.name) goes through this one definition
       so they can never diverge. The label selectors stay fullname-based and
       are unaffected. */}}
{{- define "agents-jukebox.maasProxy.fullname" -}}
{{- printf "%s-maas-proxy" (include "agents-jukebox.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* #389 — the token service's object name, same 53-char release-name
       overflow guard as the maas-proxy helper above. */}}
{{- define "agents-jukebox.tokenService.fullname" -}}
{{- printf "%s-token-service" (include "agents-jukebox.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* #390 — the bot's object name (the maasProxy truncation rule: a
       63-char release name + suffix must stay a DNS label). */}}
{{- define "agents-jukebox.telegramBot.fullname" -}}
{{- printf "%s-telegram-bot" (include "agents-jukebox.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* #509 — the pre-pull DaemonSet's name. `fullname` can already be 53
       characters (Helm's release-name limit); "-prepull" adds 8, still inside
       the 63-character DNS label, but the trunc keeps it inside by
       construction. */}}
{{- define "agents-jukebox.prepull.fullname" -}}
{{- printf "%s-prepull" (include "agents-jukebox.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* #522 — console-next object name (the maasProxy truncation rule). */}}
{{- define "agents-jukebox.consoleNext.fullname" -}}
{{- printf "%s-console-next" (include "agents-jukebox.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* #256 — the console PVC write boundary's object name. Both kinds are
       cluster-scoped, so the release namespace is part of the name: two
       releases in two namespaces must not collide. metadata.name is a DNS
       subdomain (253) for both kinds; release name (≤63 here) + namespace
       (≤63) + suffix (18) is 145, so the trunc is inert in practice but
       keeps the helper inside the API limit by construction. */}}
{{- define "agents-jukebox.consolePvcGuard.fullname" -}}
{{- printf "%s-%s-console-pvc-guard" (include "agents-jukebox.fullname" .) .Release.Namespace | trunc 253 | trimSuffix "-" -}}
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
