#!/usr/bin/env bash
# lib/chart-console-pvc-guard.test.sh — #256 assertions for the console's PVC
# WRITE boundary. The chart ships a cluster-scoped ValidatingAdmissionPolicy +
# ValidatingAdmissionPolicyBinding (unconditional, no value and no toggle) that
# constrains exactly this release's console ServiceAccount in the release
# namespace, and denies every CREATE/UPDATE/DELETE of a persistentvolumeclaim
# that is not an `agent-*` name carrying the agents-jukebox.io/agent label
# (failurePolicy Fail, action Deny; DELETE reads oldObject, create/update read
# object). Also pins that the rest of the render and the console Role's PVC
# verbs are unchanged, that both object names carry the release namespace, and
# that no values key can turn the guard off.
# Needs helm + yq (present on the CI runners and the dev-install operator
# image). Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/chart-console-pvc-guard.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

for tool in helm yq; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL: $tool not found on PATH" >&2
    exit 1
  }
done

# console.image.tag has no default and is `required`, so every render names
# one. The content legs render into aj-dev: the policy/binding name, the
# matchCondition username and the binding's namespace selector all embed the
# release namespace.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test -n aj-dev "$@" >"$file"
}

VAP='select(.kind == "ValidatingAdmissionPolicy")'
VAPB='select(.kind == "ValidatingAdmissionPolicyBinding")'
CANON='to_entries | sort_by(.key) | map(.key + "=" + .value) | join("|")'
POLICY='agents-jukebox-aj-dev-console-pvc-guard'
SA_USER="request.userInfo.username == 'system:serviceaccount:aj-dev:agents-jukebox-console'"
EXPR="request.operation == 'DELETE' ? (oldObject.metadata.name.startsWith('agent-') && has(oldObject.metadata.labels) && 'agents-jukebox.io/agent' in oldObject.metadata.labels) : (object.metadata.name.startsWith('agent-') && has(object.metadata.labels) && 'agents-jukebox.io/agent' in object.metadata.labels)"
MSG='the console may only create, update or delete persistentvolumeclaims named agent-<uuid> that carry the agents-jukebox.io/agent label'
DNS_SUBDOMAIN='^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$'

if ! render_to "$TMPD/aj-dev.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  exit 1
fi
R="$TMPD/aj-dev.yaml"

# 1. exactly one policy and one binding, both the v1 API, both named after the
#    release AND the release namespace (cluster-scoped: two releases in two
#    namespaces must not collide). Neither object carries a namespace — a
#    namespaced VAP would not install.
got=$(yq -N ea "$VAP | [.apiVersion, .metadata.name] | join(\"|\")" "$R")
if [ "$got" = "admissionregistration.k8s.io/v1|$POLICY" ] &&
  [ "$(yq -N ea "$VAP | .metadata.name" "$R" | grep -c .)" = "1" ]; then
  echo "ok: the default render has exactly one ValidatingAdmissionPolicy $POLICY"
else
  echo "FAIL: ValidatingAdmissionPolicy = '$got' (want admissionregistration.k8s.io/v1|$POLICY)" >&2
  fail=1
fi
got=$(yq -N ea "$VAPB | [.apiVersion, .metadata.name] | join(\"|\")" "$R")
if [ "$got" = "admissionregistration.k8s.io/v1|$POLICY-binding" ] &&
  [ "$(yq -N ea "$VAPB | .metadata.name" "$R" | grep -c .)" = "1" ]; then
  echo "ok: the default render has exactly one ValidatingAdmissionPolicyBinding $POLICY-binding"
else
  echo "FAIL: ValidatingAdmissionPolicyBinding = '$got' (want admissionregistration.k8s.io/v1|$POLICY-binding)" >&2
  fail=1
fi
got=$(yq -N ea "$VAP | .metadata | has(\"namespace\")" "$R")$(yq -N ea "$VAPB | .metadata | has(\"namespace\")" "$R")
if [ "$got" = "falsefalse" ]; then
  echo "ok: both objects are cluster-scoped (no metadata.namespace)"
else
  echo "FAIL: metadata.namespace presence = '$got' (want false,false)" >&2
  fail=1
fi

# 2. the policy fails closed and matches exactly the PVC write operations: one
#    resource rule, apiGroups "", v1, CREATE/UPDATE/DELETE, the PVC resource,
#    scope Namespaced, no resourceNames and no params.
got=$(yq -N ea "$VAP | [.spec.failurePolicy, (.spec | has(\"paramKind\")), (.spec.matchConstraints.resourceRules | length)] | join(\"|\")" "$R")
if [ "$got" = "Fail|false|1" ]; then
  echo "ok: failurePolicy=Fail, no paramKind, exactly one resourceRule"
else
  echo "FAIL: failurePolicy/paramKind/rules = '$got' (want Fail|false|1)" >&2
  fail=1
fi
got=$(yq -N ea "$VAP | .spec.matchConstraints.resourceRules[0] | [(.apiGroups | join(\",\")), (.apiVersions | join(\",\")), (.operations | join(\",\")), (.resources | join(\",\")), .scope] | join(\"|\")" "$R")
if [ "$got" = "|v1|CREATE,UPDATE,DELETE|persistentvolumeclaims|Namespaced" ]; then
  echo "ok: the rule is core/v1 persistentvolumeclaims CREATE,UPDATE,DELETE, scope Namespaced"
else
  echo "FAIL: resourceRule = '$got' (want |v1|CREATE,UPDATE,DELETE|persistentvolumeclaims|Namespaced)" >&2
  fail=1
fi
got=$(yq -N ea "$VAP | .spec.matchConstraints.resourceRules[0] | has(\"resourceNames\")" "$R")
if [ "$got" = "false" ]; then
  echo "ok: the rule is not resourceNames-scoped (agent names are dynamic)"
else
  echo "FAIL: the rule carries resourceNames (want absent)" >&2
  fail=1
fi

# 3. exactly one matchCondition, named, and it names exactly the console
#    ServiceAccount of this release (the render's own ServiceAccount name, so
#    a future rename cannot silently stop the policy from matching) — and the
#    console Deployment runs as that same ServiceAccount, so a move to
#    another account cannot leave the guard matching an orphaned username.
sa=$(yq -N ea 'select(.kind == "ServiceAccount") | .metadata.name' "$R")
dep_sa=$(yq -N ea 'select(.kind == "Deployment") | .spec.template.spec.serviceAccountName' "$R")
got=$(yq -N ea "$VAP | [.spec.matchConditions | length, .spec.matchConditions[0].name, .spec.matchConditions[0].expression] | join(\"|\")" "$R")
if [ "$got" = "1|console-service-account|$SA_USER" ] &&
  [ "$sa" = "agents-jukebox-console" ] && [ "$dep_sa" = "$sa" ]; then
  echo "ok: one matchCondition limits the policy to system:serviceaccount:aj-dev:agents-jukebox-console, the Deployment's ServiceAccount"
else
  echo "FAIL: matchCondition = '$got' (want 1|console-service-account|$SA_USER), ServiceAccount='$sa', Deployment serviceAccountName='$dep_sa'" >&2
  fail=1
fi

# 4. exactly one validation: the lazy ternary (DELETE reads oldObject, create
#    and update read object), the name prefix and the agent label, and a
#    message that says what the console may do. Both are single-line values.
got=$(yq -N ea "$VAP | .spec.validations | length" "$R")
if [ "$got" = "1" ]; then
  echo "ok: exactly one validation"
else
  echo "FAIL: validations count = '$got' (want 1)" >&2
  fail=1
fi
got=$(yq -N ea "$VAP | .spec.validations[0].expression" "$R")
if [ "$got" = "$EXPR" ]; then
  echo "ok: the expression is the DELETE/oldObject + object ternary with the agent- prefix and the agent label"
else
  echo "FAIL: expression = '$got'" >&2
  echo "  want '$EXPR'" >&2
  fail=1
fi
got=$(yq -N ea "$VAP | .spec.validations[0].message" "$R")
if [ "$got" = "$MSG" ]; then
  echo "ok: the message states the agent- prefix and the agents-jukebox.io/agent label"
else
  echo "FAIL: message = '$got'" >&2
  fail=1
fi

# 5. the binding binds that one policy with Deny only, and selects exactly the
#    release namespace by its kubernetes.io/metadata.name label. No paramRef.
got=$(yq -N ea "$VAPB | [.spec.policyName, (.spec.validationActions | length), (.spec.validationActions | join(\",\")), (.spec | has(\"paramRef\"))] | join(\"|\")" "$R")
if [ "$got" = "$POLICY|1|Deny|false" ]; then
  echo "ok: the binding names the policy and enforces exactly Deny, with no paramRef"
else
  echo "FAIL: binding = '$got' (want $POLICY|1|Deny|false)" >&2
  fail=1
fi
got=$(yq -N ea "$VAPB | .spec.matchResources | keys | join(\",\")" "$R")
if [ "$got" = "namespaceSelector" ]; then
  echo "ok: matchResources holds only the namespaceSelector"
else
  echo "FAIL: matchResources keys = '$got' (want namespaceSelector)" >&2
  fail=1
fi
got=$(yq -N ea "$VAPB | .spec.matchResources.namespaceSelector.matchLabels | $CANON" "$R")
if [ "$got" = "kubernetes.io/metadata.name=aj-dev" ]; then
  echo "ok: the binding selects exactly the release namespace (kubernetes.io/metadata.name=aj-dev)"
else
  echo "FAIL: namespaceSelector = '$got' (want kubernetes.io/metadata.name=aj-dev)" >&2
  fail=1
fi

# 6. nothing hardcodes this recipe's release name or namespace: a different
#    pair moves the names, the ServiceAccount username and the selector.
if ! helm template myrel "$CHART" --set console.image.tag=test -n other-ns >"$TMPD/other.yaml"; then
  echo "FAIL: helm template failed with release name myrel in other-ns" >&2
  fail=1
else
  O="$TMPD/other.yaml"
  got=$(yq -N ea "$VAP | .metadata.name" "$O")$(yq -N ea "$VAP | .spec.matchConditions[0].expression" "$O")$(yq -N ea "$VAPB | .spec.matchResources.namespaceSelector.matchLabels[\"kubernetes.io/metadata.name\"]" "$O")
  if [ "$got" = "myrel-other-ns-console-pvc-guardrequest.userInfo.username == 'system:serviceaccount:other-ns:myrel-console'other-ns" ]; then
    echo "ok: names, username and selector follow the release name and namespace"
  else
    echo "FAIL: release-name leg = '$got'" >&2
    fail=1
  fi
fi

# 7. long release AND namespace names: the composition stays under the DNS
#    subdomain limit (253) and is not silently truncated into a collision,
#    and the binding still names the policy it points at.
long_rel=$(printf 'a%.0s' $(seq 1 50))
long_ns=$(printf 'b%.0s' $(seq 1 50))
if ! helm template "$long_rel" "$CHART" --set console.image.tag=test -n "$long_ns" >"$TMPD/long.yaml"; then
  echo "FAIL: helm template failed with 50-character release and namespace names" >&2
  fail=1
else
  L="$TMPD/long.yaml"
  p=$(yq -N ea "$VAP | .metadata.name" "$L")
  b=$(yq -N ea "$VAPB | .metadata.name" "$L")
  want="${long_rel}-${long_ns}-console-pvc-guard"
  if [ "$p" = "$want" ] && [ "$b" = "$want-binding" ] &&
    [ "${#p}" -le 253 ] && [ "${#b}" -le 253 ] &&
    printf '%s' "$p" | grep -Eq "$DNS_SUBDOMAIN" &&
    printf '%s' "$b" | grep -Eq "$DNS_SUBDOMAIN" &&
    [ "$(yq -N ea "$VAPB | .spec.policyName" "$L")" = "$p" ]; then
    echo "ok: long release/namespace names keep both objects valid and distinct (${#p}/${#b} chars)"
  else
    echo "FAIL: long-name leg policy='$p' binding='$b' (want '$want' / '$want-binding')" >&2
    fail=1
  fi
fi

# 8. no toggle: the chart documents no key (helm show values has no
#    consolePvcGuard) and an unknown values key cannot switch the guard off —
#    the schema's top level is additionalProperties: true and the template is
#    unconditional.
got=$(helm show values "$CHART" | yq -N '.consolePvcGuard')
if [ "$got" = "null" ]; then
  echo "ok: the chart documents no consolePvcGuard values key"
else
  echo "FAIL: values.yaml carries consolePvcGuard = '$got' (want absent)" >&2
  fail=1
fi
if ! render_to "$TMPD/off.yaml" --set consolePvcGuard.enabled=false; then
  echo "FAIL: helm template failed with an unknown consolePvcGuard.enabled key" >&2
  fail=1
elif [ "$(yq -N ea "$VAP | .metadata.name" "$TMPD/off.yaml" | grep -c .)" = "1" ] &&
  [ "$(yq -N ea "$VAPB | .metadata.name" "$TMPD/off.yaml" | grep -c .)" = "1" ]; then
  echo "ok: consolePvcGuard.enabled=false renders both objects anyway (no toggle)"
else
  echo "FAIL: an unknown consolePvcGuard.enabled=false dropped the guard" >&2
  fail=1
fi

# 9. the rest of the render is the pre-#256 object set: one object each
#    (two Services) plus exactly the two admission objects, no ResourceQuota
#    by default.
got=''
for kind in Deployment StatefulSet Service Route ConfigMap ServiceAccount Role RoleBinding NetworkPolicy ResourceQuota; do
  got="$got$kind=$(yq -N ea "select(.kind == \"$kind\") | .metadata.name" "$R" | grep -c .) "
done
if [ "$got" = "Deployment=1 StatefulSet=1 Service=2 Route=1 ConfigMap=1 ServiceAccount=1 Role=1 RoleBinding=1 NetworkPolicy=1 ResourceQuota=0 " ]; then
  echo "ok: the default render is the existing object set plus the two admission objects"
else
  echo "FAIL: kind counts = '$got'" >&2
  fail=1
fi

# 10. the console Role is unchanged: the PVC verbs stay (admission is the
#     boundary, create cannot be name-scoped in RBAC) and the shared-env
#     ConfigMap rule stays resourceNames-scoped.
got=$(yq -N ea 'select(.kind == "Role") | .rules[] | select(.resources[0] == "persistentvolumeclaims") | [(.verbs | join(",")), (.apiGroups | join(",")), ((has("resourceNames")) | tostring)] | join("|")' "$R")
if [ "$got" = "get,create,delete,patch||false" ]; then
  echo "ok: the console Role still grants get/create/delete/patch on PVCs with no resourceNames"
else
  echo "FAIL: PVC role rule = '$got' (want get,create,delete,patch||false)" >&2
  fail=1
fi
got=$(yq -N ea 'select(.kind == "Role") | .rules[] | select(.resources[0] == "configmaps") | [(.verbs | join(",")), (.resourceNames | join(","))] | join("|")' "$R")
if [ "$got" = "get|agents-jukebox-shared-env" ]; then
  echo "ok: the shared-env ConfigMap rule is unchanged (get, resourceNames-scoped)"
else
  echo "FAIL: ConfigMap role rule = '$got' (want get|agents-jukebox-shared-env)" >&2
  fail=1
fi

exit "$fail"
