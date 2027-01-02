{{/*
이 차트가 만드는 실행 대상(targets.yaml에서 declaredBy가 platform/olive인 줄). 결과는 {"items": [...]} YAML이고 부르는 쪽이
fromYaml로 받는다. 모양이 틀리면 여기서 렌더를 멈춘다. CLI·CI가 같은 파일을 읽으므로 차트만 몰래 다른 모양을 받지 않게 한다.
클러스터 값으로 끈 줄(세션은 session.enabled, 작업자 실행기는 workerExecutors.enabled)은 모양만 보고 결과에서 뺀다. 작업자 실행기 줄을
고르는 템플릿은 모두 이 결과를 써서 그 끄는 규칙은 여기 한 곳이다. workerExecutors.enabled가 목록이면 그 id의 줄만 남기고, 이 차트의 실행기 줄이
아닌 id가 있으면 멈춘다(무시하면 오타가 "꺼짐"으로 조용히 넘어간다). 역할 code_author의 실행기는 workerExecutors가 아니라 author.enabled로만 켠다:
모두 켬(true)인 클러스터에서 따라 켜지지 않게 한다. 역할 pr_review의 실행기도 같은 까닭으로 reviewer.enabled로만 켠다. 두 줄은 targets.yaml에 없으면
author-target.yaml, reviewer-target.yaml에서 읽는다. 세션 프록시용 olive.sessionTarget은 세션 줄을 표에서 직접 읽는다.
*/}}
{{- define "olive.targets" -}}
{{- $doc := .Files.Get "targets.yaml" | fromYaml -}}
{{- if or (not $doc) (hasKey $doc "Error") -}}
{{- fail "platform/olive/targets.yaml is missing or not valid YAML" -}}
{{- end -}}
{{- $items := list -}}
{{- $namespaces := dict -}}
{{- $supervisors := 0 -}}
{{- $executors := list -}}
{{- $workersOn := $.Values.workerExecutors.enabled -}}
{{- $rows := $doc.targets -}}
{{- $switched := dict "code_author" $.Values.author.enabled "pr_review" $.Values.reviewer.enabled -}}
{{- range $s := list (dict "role" "code_author" "row" "olive.authorTarget") (dict "role" "pr_review" "row" "olive.reviewerTarget") -}}
{{- if get $switched $s.role -}}
{{- $row := include $s.row $ | fromYaml -}}
{{- $listed := false -}}
{{- range $doc.targets }}{{ if eq (toString .id) (toString $row.id) }}{{ $listed = true }}{{ end }}{{ end -}}
{{- if not $listed }}{{ $rows = append $rows $row }}{{ end -}}
{{- end -}}
{{- end -}}
{{- range $t := $rows -}}
{{- range $k := list "id" "kind" "namespace" "deployment" -}}
{{- if not (get $t $k) -}}{{- fail (printf "targets.yaml: every target needs %s" $k) -}}{{- end -}}
{{- end -}}
{{- if or (not (hasKey $t "stop")) (not (hasKey $t "start")) (not (kindIs "bool" $t.stop)) (not (kindIs "bool" $t.start)) -}}
{{- fail (printf "targets.yaml: target %s needs bool stop and start" $t.id) -}}
{{- end -}}
{{- if and $t.start (not $t.stop) -}}
{{- fail (printf "targets.yaml: target %s is startable but not a stop target" $t.id) -}}
{{- end -}}
{{- if eq (toString $t.declaredBy) "platform/olive" -}}
{{- if hasKey $namespaces $t.namespace -}}
{{- fail (printf "targets.yaml: namespace %s appears twice in platform/olive targets" $t.namespace) -}}
{{- end -}}
{{- $_ := set $namespaces $t.namespace true -}}
{{- if eq $t.kind "supervisor" -}}
{{- $supervisors = add1 $supervisors -}}
{{- if or (hasKey $t "roles") (hasKey $t "role") -}}
{{- fail (printf "targets.yaml: only executor targets take roles and role, not %s" $t.id) -}}
{{- end -}}
{{- else if eq $t.kind "executor" -}}
{{- if not (hasKey $.Values.executors $t.id) -}}
{{- fail (printf "values.yaml executors.%s is missing for targets.yaml executor %s" $t.id $t.id) -}}
{{- end -}}
{{- /*
roles는 대상이 맡을 수 있는 역할 목록(D-64 등록표)이라 길이를 막지 않는다. role은 이 실행기(와 그 서명 키)에 배정한 역할 하나로
env OLIVE_ROLE과 역할 이미지가 이 값을 쓴다. 실행기는 대상 id를 역할로 옮기지 않는다. v1 역할 이름인지는 CI(olive-targets)가 본다.
*/ -}}
{{- if not (and (kindIs "slice" $t.roles) $t.roles) -}}
{{- fail (printf "targets.yaml: executor %s needs roles (the v1 role names this target may take, D-64)" $t.id) -}}
{{- end -}}
{{- if not (and (kindIs "string" $t.role) $t.role (has $t.role $t.roles)) -}}
{{- fail (printf "targets.yaml: executor %s needs role, one v1 role name from its roles (the role assigned to this executor, D-64)" $t.id) -}}
{{- end -}}
{{- $on := $workersOn -}}
{{- if hasKey $switched $t.role -}}
{{- $on = get $switched $t.role -}}
{{- else -}}
{{- $executors = append $executors $t.id -}}
{{- if kindIs "slice" $workersOn -}}{{- $on = has $t.id $workersOn -}}{{- end -}}
{{- end -}}
{{- if $on -}}
{{- $items = append $items $t -}}
{{- end -}}
{{- else if eq $t.kind "session" -}}
{{- /*
세션 줄은 session.enabled일 때만 낸다. 꺼져 있으면 이 줄을 받는 템플릿(ns·SA·인증서·한도·PVC·ExternalSecret·Deployment·NetworkPolicy)이
아무것도 내지 않는다. 켜져 있을 때의 전제는 olive.session.validate가 본다.
*/ -}}
{{- if or (hasKey $t "roles") (hasKey $t "role") -}}
{{- fail (printf "targets.yaml: only executor targets take roles and role, not %s" $t.id) -}}
{{- end -}}
{{- if $.Values.session.enabled -}}
{{- include "olive.session.validate" $ -}}
{{- $items = append $items $t -}}
{{- end -}}
{{- else -}}
{{- fail (printf "targets.yaml: platform/olive declares only supervisor, executor and session, not %s (%s)" $t.kind $t.id) -}}
{{- end -}}
{{- if eq $t.kind "supervisor" -}}
{{- $items = append $items $t -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if kindIs "slice" $workersOn -}}
{{- range $id := $workersOn -}}
{{- if not (has $id $executors) -}}
{{- fail (printf "workerExecutors.enabled: %s is not the id of an executor target of platform/olive in targets.yaml (executors: %s)" $id (join ", " $executors)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if ne $supervisors 1 -}}
{{- fail "targets.yaml: platform/olive needs exactly one supervisor target" -}}
{{- end -}}
{{- toYaml (dict "items" $items) -}}
{{- end }}

{{/*
감독 env OLIVE_TARGETS(등록표·배정의 대상 표). 받는 값: root. olive.targets에 남은 kind executor 줄마다 {target, namespace, roles}이고,
session.supervisorTarget이 true일 때만 세션 줄 {target, namespace, roles: [session]}을 targets.yaml 차례대로 더한다. 감독은 세션 자리가 이 표에
들어오는 순간 세션 박자를 돌리므로 그 문은 따로 연다(값 차례는 olive.session.switches, CI olive-session-pod).
target은 대상 id다(인스턴스 이름과 같은 값, olive.instance). 같은 파일에서 만들어 실행기 Deployment와 따로 적은 목록이 없다.
toJson은 키를 정렬한다(namespace, roles, target). CI가 같은 차례의 문자열과 그대로 견준다.
*/}}
{{- define "olive.supervisorTargetsJson" -}}
{{- include "olive.session.switches" . -}}
{{- $rows := list -}}
{{- range (include "olive.targets" . | fromYaml).items -}}
{{- if eq .kind "executor" -}}
{{- $rows = append $rows (dict "target" .id "namespace" .namespace "roles" .roles) -}}
{{- else if and (eq .kind "session") $.Values.session.supervisorTarget -}}
{{- $rows = append $rows (dict "target" .id "namespace" .namespace "roles" (list "session")) -}}
{{- end -}}
{{- end -}}
{{- toJson $rows -}}
{{- end }}

{{/*
세션 스위치의 차례(values.yaml session.bodyPort·supervisorTarget). 받는 값: root. 맞지 않으면 렌더를 멈추고 아무것도 내지 않는다.
  - bodyPort "on": 세션 파드(session.enabled)의 제어 컨테이너 값이라 세션 파드가 없으면 받을 곳이 없다.
  - supervisorTarget: 세션 파드와 출구 프록시가 있고 본체 포트가 "on"일 때만. 감독은 이 줄이 들어오면 세션 실행기에 session_start를 보내는데,
    본체 포트가 꺼진 실행기는 그 시작을 기록만 하고 자격 값을 버린다.
같은 차례를 root(platform/root/templates/cluster-check.yaml)가 클러스터 값에서 먼저 본다.
*/}}
{{- define "olive.session.switches" -}}
{{- $s := .Values.session -}}
{{- if and (eq (toString $s.bodyPort) "on") (not $s.enabled) -}}
{{- fail "session.bodyPort \"on\" needs session.enabled (the body port is a setting of the session pod's control container)" -}}
{{- end -}}
{{- if and $s.supervisorTarget (not (and $s.enabled .Values.sessionEgress.enabled (eq (toString $s.bodyPort) "on"))) -}}
{{- fail "session.supervisorTarget needs session.enabled, sessionEgress.enabled and session.bodyPort \"on\" (the supervisor starts sessions as soon as the session row is in OLIVE_TARGETS)" -}}
{{- end -}}
{{- end }}

{{/* 감독 대상 한 줄. */}}
{{- define "olive.supervisorTarget" -}}
{{- range (include "olive.targets" . | fromYaml).items -}}
{{- if eq .kind "supervisor" }}{{ toYaml . }}{{ end -}}
{{- end -}}
{{- end }}

{{/* 대상의 resources(감독은 supervisor, 세션은 session의 제어 몫, 실행기는 executors.<id>). 받는 값: root, target. 파드와 ResourceQuota가 같은 값을 쓴다. */}}
{{- define "olive.resources" -}}
{{- if eq .target.kind "supervisor" -}}
{{ toYaml .root.Values.supervisor.resources }}
{{- else if eq .target.kind "session" -}}
{{ toYaml .root.Values.session.resources }}
{{- else -}}
{{ toYaml (index .root.Values.executors .target.id).resources }}
{{- end -}}
{{- end }}

{{/*
이미지 참조. digest가 비면 렌더를 멈춘다. root에서 켠 채 digest 없이 병합되면 파드가 태그 없는 이름을 당기거나
ImagePullBackOff로 Degraded가 되므로 렌더에서 막는다(모양은 values.schema.json이 본다).
*/}}
{{- define "olive.image" -}}
{{- $digest := required "image.digest is required (sha256:<64 hex> from the ukyi-app/olive main build; keep cluster.olive.enabled off for that cluster until then)" .Values.image.digest -}}
{{ .Values.image.repository }}@{{ $digest }}
{{- end }}

{{/*
작업자 실행기 역할 컨테이너의 이미지(D-103 역할별 이미지). 받는 값: root, role(v1 역할 이름). olive.image와 같은 이유로 비면 렌더를 멈춘다.
진단 역할은 diagnosis.enabled일 때 diagnosis.image를, 읽기 역할은 reader.enabled일 때 reader.image를, 작성 역할은 author.image를, 리뷰 역할은 reviewer.image를 쓴다. 고를 때의 조건은 values.yaml roleImages 주석에 있다.
*/}}
{{- define "olive.roleImage" -}}
{{- $diagnosis := "" -}}
{{- if eq .role "diagnosis" }}{{ $diagnosis = include "olive.diagnosis.enabled" .root }}{{ end -}}
{{- $img := index .root.Values.roleImages .role | default dict -}}
{{- if $diagnosis -}}
{{- $img = .root.Values.diagnosis.image -}}
{{- $_ := required "diagnosis.image.digest is required when diagnosis.enabled is true (sha256:<64 hex> of the ukyi-app/olive diagnosis image; keep cluster.olive.diagnosis off until it is published)" $img.digest -}}
{{- else if and (eq .role "isolated_reader") (include "olive.reader.enabled" .root) -}}
{{- $img = .root.Values.reader.image -}}
{{- $_ := required "reader.image.digest is required when reader.enabled is true (sha256:<64 hex> of the ukyi-app/olive reader image; keep cluster.olive.reader off until it is published)" $img.digest -}}
{{- else if eq .role "code_author" -}}
{{- $img = .root.Values.author.image -}}
{{- $_ := required "author.image.digest is required when author.enabled is true (sha256:<64 hex> of the ukyi-app/olive author image; keep cluster.olive.author off until it is published)" $img.digest -}}
{{- else if eq .role "pr_review" -}}
{{- $img = .root.Values.reviewer.image -}}
{{- $_ := required "reviewer.image.digest is required when reviewer.enabled is true (sha256:<64 hex> of the ukyi-app/olive reviewer image; keep cluster.olive.reviewer off until it is published)" $img.digest -}}
{{- end -}}
{{- $repo := required (printf "roleImages.%s.repository is required (role image for role %s; keep cluster.olive.enabled off for that cluster until then)" .role .role) $img.repository -}}
{{- $digest := required (printf "roleImages.%s.digest is required (sha256:<64 hex> of the role image for role %s; keep cluster.olive.enabled off for that cluster until then)" .role .role) $img.digest -}}
{{ $repo }}@{{ $digest }}
{{- end }}

{{/*
작업자 실행기의 역할 프로필 JSON(ukyi-app/olive src/executor/runtime.ts parseProfile). 받는 값: root, role(v1 역할 이름).
칸은 일곱(argv·credentialEnv·cwd·env·program·revision·role)에 진단과 읽기는 stdin이, 작성은 stdin과 artifact가, 리뷰는 stdin과 inputFile이 더 있다. role은 키에서 채운다. 실행기는 칸이 빠지거나 모르는 칸이
있으면 82로 끝난다. 진단 역할은 diagnosis.enabled일 때 roleProfiles 대신 olive.diagnosis.profile을, 읽기 역할은 reader.enabled일 때 olive.reader.profile을, 작성·리뷰 역할은 늘 olive.author.profile·olive.reviewer.profile을 쓴다. 비어서는 안 되는 칸이 비면 렌더를 멈춘다. toJson은 키를 정렬한다. ConfigMap 내용과 파드의 지문이 이 결과 하나에서 나온다.
*/}}
{{- define "olive.roleProfile" -}}
{{- $p := index .root.Values.roleProfiles .role | default dict -}}
{{- if eq .role "diagnosis" }}{{ if include "olive.diagnosis.enabled" .root }}{{ $p = include "olive.diagnosis.profile" .root | fromYaml }}{{ end }}{{ end -}}
{{- if eq .role "isolated_reader" }}{{ if include "olive.reader.enabled" .root }}{{ $p = include "olive.reader.profile" .root | fromYaml }}{{ end }}{{ end -}}
{{- if eq .role "code_author" }}{{ $p = include "olive.author.profile" .root | fromYaml }}{{ end -}}
{{- if eq .role "pr_review" }}{{ $p = include "olive.reviewer.profile" .root | fromYaml }}{{ end -}}
{{- $out := dict "role" .role "argv" ($p.argv | default list) "env" ($p.env | default dict) -}}
{{- with $p.stdin }}{{ $_ := set $out "stdin" . }}{{ end -}}
{{- with $p.artifact }}{{ $_ := set $out "artifact" . }}{{ end -}}
{{- with $p.inputFile }}{{ $_ := set $out "inputFile" . }}{{ end -}}
{{- range $k := list "revision" "program" "cwd" "credentialEnv" -}}
{{- $_ := set $out $k (required (printf "roleProfiles.%s.%s is required (role profile for role %s; keep cluster.olive.enabled off for that cluster until then)" $.role $k $.role) (get $p $k)) -}}
{{- end -}}
{{- toJson $out -}}
{{- end }}

{{/*
감독 env OLIVE_PROFILE_REVISIONS(역할 → 기대 프로필 revision의 JSON 객체). 받는 값: root. 실행기 대상의 role마다 칸 하나이고 값은 그 실행기가
받는 프로필(olive.roleProfile)의 revision이다. 같은 helper에서 읽어 두 쪽이 따로 정해지지 않는다. 같은 역할의 실행기가 둘이면 칸은 하나다.
*/}}
{{- define "olive.profileRevisionsJson" -}}
{{- $out := dict -}}
{{- range (include "olive.targets" . | fromYaml).items -}}
{{- if eq .kind "executor" -}}
{{- $p := include "olive.roleProfile" (dict "root" $ "role" .role) | fromJson -}}
{{- $_ := set $out .role $p.revision -}}
{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end }}

{{/*
고정 계정 말고 감독에 더 붙이는 계정(values.yaml supervisor.extraAccounts·accountOrders). 받는 값: root. 결과는 JSON 객체이고 더한 계정이 없으면 빈 객체다.
  names: 더한 별칭. 계정마다 ExternalSecret·볼륨·마운트 하나씩이 여기서 나온다.
  revisions: 감독 env OLIVE_ACCOUNT_REVISIONS의 글. 고정 계정의 판은 OLIVE_ACCOUNT_REVISION이라 싣지 않는다.
  registry: 등록 설정 파일의 글. 꼴은 ukyi-app/olive src/supervisor/accounts/registry.ts가 정하고, 어긋나면 감독이 91로 끝난다.
고정 계정은 늘 켜진 채 등록의 첫 줄이다. 값으로 빼거나 끌 자리가 없고, 끈 줄을 더하려 하면 거듭된 별칭으로 멈춘다.
accountSwitching의 짝도 여기서 본다. 감독 템플릿이 늘 부르므로 더한 계정이 없어도 걸린다. 막는 것은 감독이 91로 끝나거나(ukyi-app/olive
src/main/supervisor.ts, src/supervisor/accounts/select.ts switchRefusal) 뜨고도 뜻과 다르게 도는 조합이다.
*/}}
{{- define "olive.extraAccounts" -}}
{{- $s := .Values.supervisor -}}
{{- if $s.accountSwitching -}}
{{- if not $s.accountRecord -}}
{{- fail "supervisor.accountSwitching needs supervisor.accountRecord: without recorded failures a blocked account stays the pick (the supervisor exits 91 on OLIVE_ACCOUNT_SWITCHING)" -}}
{{- end -}}
{{- if not $s.extraAccounts -}}
{{- fail "supervisor.accountSwitching needs supervisor.extraAccounts: with the fixed account alone there is no account to switch to" -}}
{{- end -}}
{{- end -}}
{{- $out := dict -}}
{{- $orders := $s.accountOrders -}}
{{- if $s.extraAccounts -}}
{{- $names := list -}}
{{- $revisions := dict -}}
{{- $rows := list (dict "name" $s.account.name "enabled" true "methods" (list "subscription")) -}}
{{- $diagnosable := has $s.account.name $orders.diagnosis -}}
{{- $readable := has $s.account.name $orders.isolated_reader -}}
{{- range $s.extraAccounts -}}
{{- if or (eq .name $s.account.name) (has .name $names) -}}
{{- fail (printf "supervisor.extraAccounts lists %s twice or repeats supervisor.account.name (the fixed account is always registered and on; list only the others, once each)" .name) -}}
{{- end -}}
{{- $names = append $names .name -}}
{{- $_ := set $revisions .name .revision -}}
{{- $enabled := ne (toJson .enabled) "false" -}}
{{- $rows = append $rows (dict "name" .name "enabled" $enabled "methods" (list "subscription")) -}}
{{- if and $enabled (has .name $orders.diagnosis) -}}
{{- $diagnosable = true -}}
{{- end -}}
{{- if and $enabled (has .name $orders.isolated_reader) -}}
{{- $readable = true -}}
{{- end -}}
{{- end -}}
{{- range $seat, $order := $orders -}}
{{- range $order -}}
{{- if not (has . (prepend $names $s.account.name)) -}}
{{- fail (printf "supervisor.accountOrders.%s names %s, which is neither supervisor.account.name nor in supervisor.extraAccounts (the supervisor exits 91)" $seat .) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if not (has $s.account.name $orders.orchestrator) -}}
{{- fail (printf "supervisor.accountOrders.orchestrator must include supervisor.account.name (%s): the main session runs on it, and an order without it would show another account as the one in use" $s.account.name) -}}
{{- end -}}
{{- if not $orders.diagnosis -}}
{{- fail "supervisor.accountOrders.diagnosis is required when supervisor.extraAccounts is not empty (without it the account list shows no candidate for the diagnosis worker that is running)" -}}
{{- end -}}
{{- if $s.accountSwitching -}}
{{- /* 장부에 막힌 기록이 없으면 본체는 차례의 맨 앞 계정으로 연다. 고정 계정이 뒤에 있으면 켜자마자 대화가 다른 구독으로 옮겨 간다. */ -}}
{{- if ne (first $orders.orchestrator) $s.account.name -}}
{{- fail (printf "supervisor.accountSwitching needs supervisor.account.name (%s) first in supervisor.accountOrders.orchestrator (now %s): the main session opens on the first account that is not blocked, so it would leave the fixed account as soon as switching is on" $s.account.name (toJson $orders.orchestrator)) -}}
{{- end -}}
{{- /* 감독은 진단을 껐어도 진단의 차례를 보고, 읽기의 차례는 읽기를 배정할 때만 본다(ukyi-app/olive src/supervisor/runtime/boot.ts). */ -}}
{{- if not $diagnosable -}}
{{- fail (printf "supervisor.accountSwitching needs an enabled account in supervisor.accountOrders.diagnosis (now %s, all enabled: false): the supervisor exits 91 with accountSwitching:diagnosis:no_candidate" (toJson $orders.diagnosis)) -}}
{{- end -}}
{{- if and (include "olive.reader.assign" .) (not $readable) -}}
{{- fail (printf "supervisor.accountSwitching needs an enabled account in supervisor.accountOrders.isolated_reader while reader.assign (cluster.olive.readerAssign) is on (now %s, empty or all enabled: false): the supervisor exits 91 with accountSwitching:isolated_reader:no_candidate" (toJson $orders.isolated_reader)) -}}
{{- end -}}
{{- end -}}
{{- $registryOrders := dict "orchestrator" (dict "subscriptions" $orders.orchestrator) "diagnosis" (dict "credits" list "subscriptions" $orders.diagnosis) -}}
{{- if $orders.isolated_reader -}}
{{- if or (not .Values.reader.enabled) (ne (toJson $orders.isolated_reader) (toJson (list .Values.reader.relay.account))) -}}
{{- fail (printf "supervisor.accountOrders.isolated_reader is %s but the model relay of the reader holds reader.relay.account %s (reader.enabled %v): list exactly that account, or the run records an account it did not use" (toJson $orders.isolated_reader) (toJson .Values.reader.relay.account) .Values.reader.enabled) -}}
{{- end -}}
{{- $_ := set $registryOrders "isolated_reader" (dict "subscriptions" $orders.isolated_reader) -}}
{{- end -}}
{{- $registry := dict "schema" "olive-account-registry/v1" "creditsEnabled" false "accounts" $rows "orders" $registryOrders -}}
{{- $out = dict "names" $names "revisions" (toJson $revisions) "registry" (toJson $registry) -}}
{{- else -}}
{{- range $seat, $order := $orders -}}
{{- if $order -}}
{{- fail (printf "supervisor.accountOrders.%s is set but supervisor.extraAccounts is empty: with the fixed account alone the supervisor gets no registry file and the order would be ignored" $seat) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end }}
{{- define "olive.accountRegistry.name" -}}olive-account-registry{{- end }}
{{- define "olive.accountRegistry.dir" -}}/run/olive/account-registry{{- end }}
{{- define "olive.accountRegistry.file" -}}accounts.json{{- end }}

{{/*
수량을 더하려고 같은 단위로 바꾼다. 받는 값: 수량 문자열. CPU는 밀리코어, 메모리는 MiB 정수.
values.schema.json이 실행기 limits를 이 꼴(CPU 정수 또는 m, 메모리 Mi·Gi)로만 받는다. 다른 꼴은 sprig int가 0으로 바꿔 합이 조용히 틀린다.
*/}}
{{- define "olive.cpuMilli" -}}
{{- if hasSuffix "m" . -}}{{ trimSuffix "m" . | int }}{{- else -}}{{ mul (. | int) 1000 }}{{- end -}}
{{- end }}
{{- define "olive.memMebi" -}}
{{- if hasSuffix "Gi" . -}}{{ mul (trimSuffix "Gi" . | int) 1024 }}{{- else -}}{{ trimSuffix "Mi" . | int }}{{- end -}}
{{- end }}

{{/*
정책 판 번호(D-72·D-108). 감독과 모든 작업자 실행기가 이 값 하나를 env OLIVE_POLICY_REVISION으로 받는다. 세 곳(감독·실행기·현관)은
값의 뜻을 보지 않고 글자 그대로 같은지만 보며, 어긋나면 새 일과 풀기가 막힌다(닫히는 쪽). 비면 렌더를 멈춘다(꼴은 values.schema.json).
*/}}
{{- define "olive.policyRevision" -}}
{{- required "policy.revision is required (the policy revision every olive process compares, D-108; keep cluster.olive.enabled off for that cluster until then)" .Values.policy.revision -}}
{{- end }}

{{/*
실행기 이름(executor/<역할>/<인스턴스>/<저장소 ID>)의 인스턴스 칸. 받는 값: 대상 한 줄. 대상 id를 그대로 쓴다.
대상 id 꼴(DNS label)은 계약의 인스턴스 칸 꼴([a-z0-9][a-z0-9-]{0,62})에 들고, 감독 등록표는 활성 인스턴스 이름이 표 전체에서
하나여야 하는데 targets.yaml의 id는 서로 다르다.
함정: 대상 하나에 실행기가 하나일 때만 맞다. 같은 대상에 실행기를 더하는 PR은 그 실행기에만 다른 이름을 준다. 같은 이름이면
등록표 전체가 거절된다. 이름을 바꾸면 등록표 행을 새로 적기 전까지 그 실행기의 배정이 0이다.
*/}}
{{- define "olive.instance" -}}
{{ .id }}
{{- end }}

{{/*
작업자 실행기의 효과 서명 개인 키(D-73·D-100). Infisical 폴더 /olive/executors/<인스턴스>의 키 하나를 실행기 ns마다 전용 store로 옮긴다.
키 이름 = Secret 키 = 마운트한 파일 이름이라 OLIVE_SIGNING_KEY_FILE은 <dir>/<key>다. 받는 값: 대상 한 줄(store·path만).
*/}}
{{- define "olive.effectKey.key" -}}EFFECT_SIGNING_KEY{{- end }}
{{- define "olive.effectKey.secretName" -}}olive-effect-signing-key{{- end }}
{{- define "olive.effectKey.dir" -}}/run/olive/effect-signing{{- end }}
{{- define "olive.effectKey.store" -}}infisical-olive-executor-{{ include "olive.instance" . }}{{- end }}
{{- define "olive.effectKey.path" -}}/olive/executors/{{ include "olive.instance" . }}{{- end }}

{{/*
ClusterSecretStore의 provider 블록. 받는 값: projectSlug, environmentSlug, path(secretsPath). 감독 store와 실행기 store가 함께 쓴다.
platform/sandbox/templates/_helpers.tpl sandbox.storeProvider와 같은 모양이다(차트가 달라 helper를 함께 쓰지 못한다).
그쪽(hostAPI, 부트스트랩 Secret, expandSecretReferences)을 바꾸면 여기도 바꾼다.
*/}}
{{- define "olive.storeProvider" -}}
infisical:
  hostAPI: https://app.infisical.com
  auth:
    universalAuthCredentials:
      clientId:
        name: infisical-universal-auth
        namespace: external-secrets
        key: clientId
      clientSecret:
        name: infisical-universal-auth
        namespace: external-secrets
        key: clientSecret
  secretsScope:
    projectSlug: {{ .projectSlug | quote }}
    environmentSlug: {{ .environmentSlug | quote }}
    secretsPath: {{ .path }}
    expandSecretReferences: false
{{- end }}

{{/* 선택자 라벨. 대상마다 네임스페이스가 따로라 kind로 충분하다. */}}
{{- define "olive.selectorLabels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: {{ .kind }}
{{- end }}

{{- define "olive.labels" -}}
{{ include "olive.selectorLabels" . }}
app.kubernetes.io/part-of: olive
homelab.ukyi.app/olive-target: {{ .id }}
{{- end }}

{{/*
감독·실행기 파드 공통의 보안 문맥(D-54 이미지 계약, PSA restricted). 받는 값: target(대상 한 줄).
SA 토큰을 붙이지 않고, 이 차트는 어떤 Role·RoleBinding도 만들지 않는다(D-37: 감독에게 Kubernetes 쓰기 권한이 없다).
hc 소켓·호스트 경로를 붙이지 않는다(작업자 파드에 hc가 없다, D-37).
*/}}
{{- define "olive.podSecurity" -}}
serviceAccountName: {{ .kind }}
# 파드와 SA 양쪽에 값이 있으면 파드 값이 우선한다. 파드에서 명시해 끄고, 이 줄이 빠진 파드도 안전하도록 SA 기본값도 끈다(templates/serviceaccounts.yaml).
automountServiceAccountToken: false
# 같은 ns Service의 env를 넣지 않는다. 실행기가 붙을 주소는 아래 env로만 준다.
enableServiceLinks: false
securityContext:
  runAsNonRoot: true
  runAsUser: 65532
  runAsGroup: 65532
  {{- if eq .kind "supervisor" }}
  # Secret 볼륨(0440)을 그룹으로 읽게 한다. local-path PVC에는 적용되지 않는다(뿌리가 root 0777로 만들어진다). 그래서 결과 폴더의
  # 소유·모드는 감독 파드의 init(result-dir)이 감독 uid로 맞춘다(templates/supervisor-deployment.yaml).
  # 감독 파드에만 둔다. fsGroup은 파드의 모든 컨테이너에 보조 그룹으로 붙어, 실행기 파드에 두면 역할 컨테이너(uid·gid 10002)도
  # 제어(65532)의 그룹이 된다(D-103). 실행기 파드는 대신 Secret을 0444로 붙인다(templates/executor-deployments.yaml).
  fsGroup: 65532
  {{- end }}
  seccompProfile:
    type: RuntimeDefault
{{- end }}

{{- define "olive.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: ["ALL"]
{{- end }}

{{/*
파드에 붙일 인증서 Secret 이름. 받는 값: root, tls(supervisor.tls 또는 executors.<id>.tls). 빈 결과면 볼륨을 붙이지 않는다.
함정: pki.enabled면 이 이름은 cert-manager가 쓰는 출력이다. 값으로 열면 감독의 서명 키·계정 Secret을 덮어쓸 수 있어 이름을 고정한다.
*/}}
{{- define "olive.tlsSecretName" -}}
{{- if .root.Values.pki.enabled -}}
olive-tls
{{- else -}}
{{ .tls.secretName }}
{{- end -}}
{{- end }}

{{/*
실행기 TLS 마운트 경로 확인. 받는 값: id, path(executors.<id>.tls.mountPath), store(executors.<id>.store.mountPath),
trust(olive.trustEnabled 결과).
pki를 끄고 Secret을 직접 줄 때 스키마는 /run/ 아래 아무 경로나 받는다. 제어 컨테이너의 다른 마운트(/tmp, 소켓 폴더, 신뢰 묶음,
저장소, 효과 서명 키, 역할 프로필)나 대리 폴더와 같으면 PodTemplate이 유효하지 않고, 한쪽이 다른 쪽 안이면 한쪽 파일이 가려지거나 읽기 전용 볼륨 안에
마운트 지점을 만들지 못해 컨테이너가 뜨지 않는다.
*/}}
{{- define "olive.executorTlsPath" -}}
{{- $p := clean .path -}}
{{- $mounts := list "/tmp" (include "olive.agentLinkDir" .) "/opt/olive-agent" "/run/olive/profile" (clean .store) (include "olive.effectKey.dir" .) -}}
{{- /* 신뢰 묶음 마운트는 trust가 켜졌을 때만 생긴다. 없는 마운트와 견주면 겹치지 않는 기존 값까지 막는다. */ -}}
{{- if .trust -}}
{{- $mounts = append $mounts "/run/olive/trust" -}}
{{- end -}}
{{- range $r := $mounts -}}
{{- if or (eq $p $r) (hasPrefix (printf "%s/" $r) $p) (hasPrefix (printf "%s/" (trimSuffix "/" $p)) $r) -}}
{{- fail (printf "executors.%s.tls.mountPath %s overlaps the executor pod mount %s (pick a separate path under /run/)" $.id $p $r) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/* 묶음이 비면 신뢰 경로를 아예 주지 않는다. 파드가 시스템 CA로 대신 검증하지 않고 기동을 거부하게 하는 자리다. */}}
{{- define "olive.trustEnabled" -}}
{{- if and .Values.pki.enabled .Values.pki.trustBundlePem -}}true{{- end -}}
{{- end }}

{{/*
인증서가 증명하는 신원(URI SAN 하나). 받는 값: 대상 한 줄(현관은 olive.frontDoor.target, 사본 작업은 olive.ledgerCopy.target). 네임스페이스와 대상 id까지만 담는다.
현관 URI의 꼴은 봇(현관)과 감독이 함께 대조하는 계약이다(ns가 다르면 양쪽이 연결을 거절한다).
인스턴스·저장소 ID는 파드보다 오래 사는 인증서에 넣을 수 없어 서명 봉투가 증명한다.
*/}}
{{- define "olive.pki.uri" -}}
{{- if eq .kind "supervisor" -}}
spiffe://olive.internal/ns/{{ .namespace }}/supervisor
{{- else if eq .kind "front-door" -}}
spiffe://olive.internal/ns/{{ .namespace }}/front-door
{{- else if eq .kind "ledger-copy" -}}
spiffe://olive.internal/ns/{{ .namespace }}/ledger-copy
{{- else -}}
spiffe://olive.internal/ns/{{ .namespace }}/executor/{{ .id }}
{{- end -}}
{{- end }}

{{/*
실제 현관(frontDoor.live, O08 F4, D-202). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 현관 문서와 감독의 현관 env·볼륨을 내는 템플릿이
모두 이 결과 하나로 가른다. 켬인데 아래가 맞지 않으면 렌더를 멈춘다(파드가 뜬 뒤 91·기동 거절로 알게 되는 것보다 앞에서 막는다).
  - pki.enabled와 신뢰 묶음: 현관 leaf·승인 규칙은 올리브 발급 기관에서 나오고, 봇은 Git의 신뢰 묶음으로만 감독을 확인한다.
  - 시험 현관 대역(supervisor.test.frontDoor)과 함께 켜지 않는다: 감독은 둘 다 on이면 91로 끝난다(현관은 하나다).
  - namespace는 올리브 대상 ns가 아니다: 같으면 현관 규칙과 대상 규칙이 같은 ns를 함께 골라 승인이 갈린다.
  - 공개 키 둘과 v2 키 이름: 감독 v2 키는 지시 서명 키와 다른 새 키다(감독은 같은지 보지 않는다). 봇은 감독 키 자리에 자기 공개 키가
    오면 기동을 거절하므로 현관 키와 감독 v2 키가 같아도 멈춘다.
봇 스위치(history·historyReplies·alertThreads·inputVersion·forget·reread·baseLookup·publication·approval·pullLookup·review·knowledgeLookup·remember·learn·learnPull·closePull·feedback·eraseAsk)는 현관이 켬일 때만 켠다: 끈 렌더에는 스위치를 실을 ConfigMap이 없어 값만 켬으로 남는다.
historyReplies는 history와 함께만 켠다: 봇은 답 스위치만 켜면 아무것도 붙이지 않는다.
reread는 history·forget과 함께만 켠다: 봇은 둘 가운데 하나라도 꺼진 채 켜면 기동을 거절한다.
approval은 publication 없이도 받는다: 봇은 그 조합으로 뜨고, 게시만 끌 때 남은 카드를 닫는 모양이다.
knowledgeLookup은 knowledgeRepositoryId와 함께만 켠다: 봇은 번호 없이 켜면 기동을 거절한다. 번호만 적은 것은 받는다: 조회를 끄는 되돌림이 번호까지 지우지 않아도 된다.
learn은 감독의 배우기(learn.keep)와 knowledgeLookup이, learnPull은 learn이, closePull은 publication이 켜져 있을 때만 켠다: 봇은 앞의 봇 스위치가 꺼진 채 켜면 기동을 거절하고, learn.keep이 꺼진 감독은 배운
문장을 주지 않는다.
eraseAsk는 forget이 켜져 있을 때만 켠다: 봇의 지우기는 forget이 켜져야 돌아, 봇은 꺼진 채 켜면 기동을 거절한다. feedback은 다른 봇 스위치에 기대지 않는다.
publication, review, knowledgeLookup, remember, learnPull이 기대는 봇 앱의 env는 이 차트에 없어 CI(tools/ci/olive.ts FRONT_SWITCH_APP_ENV)가 본다.
*/}}
{{- define "olive.frontDoor.enabled" -}}
{{- $fd := .Values.frontDoor -}}
{{- if and (not $fd.live) (or $fd.history $fd.historyReplies $fd.forget $fd.reread $fd.baseLookup $fd.publication $fd.approval $fd.pullLookup $fd.review $fd.knowledgeLookup $fd.remember $fd.learn $fd.learnPull $fd.closePull $fd.feedback $fd.eraseAsk (ne $fd.alertThreads "off") (ne (int $fd.inputVersion) 1)) -}}
{{- fail "frontDoor.history, historyReplies, alertThreads, forget, reread, baseLookup, publication, approval, pullLookup, review, knowledgeLookup, remember, learn, learnPull, closePull, feedback, eraseAsk and inputVersion 2 need frontDoor.live (the bot reads them from the olive-link-env ConfigMap)" -}}
{{- end -}}
{{- if and $fd.historyReplies (not $fd.history) -}}
{{- fail "frontDoor.historyReplies needs frontDoor.history (the bot attaches nothing when only the replies switch is on)" -}}
{{- end -}}
{{- if and $fd.reread (not (and $fd.history $fd.forget)) -}}
{{- fail "frontDoor.reread needs frontDoor.history and frontDoor.forget (the bot refuses to start when either is off)" -}}
{{- end -}}
{{- if and $fd.knowledgeLookup (not $fd.knowledgeRepositoryId) -}}
{{- fail "frontDoor.knowledgeLookup needs frontDoor.knowledgeRepositoryId (the bot refuses to start without it). To clear the number, turn frontDoor.knowledgeLookup off with it" -}}
{{- end -}}
{{- if and $fd.remember (not .Values.knowledge.search) -}}
{{- fail "frontDoor.remember needs knowledge.search (the bot says merged sentences will be known, but olive never reads them without it). To turn knowledge.search off, turn frontDoor.remember, knowledge.bodyTools and remember.bodyTools off with it" -}}
{{- end -}}
{{- if and $fd.learn (not (and .Values.learn.keep $fd.knowledgeLookup)) -}}
{{- fail (printf "frontDoor.learn needs learn.keep and frontDoor.knowledgeLookup (got %v, %v): the supervisor has no learned sentences to give without the first, and the bot refuses to start without the second. Turn frontDoor.learn and frontDoor.learnPull off together with either one" .Values.learn.keep $fd.knowledgeLookup) -}}
{{- end -}}
{{- if and $fd.learnPull (not $fd.learn) -}}
{{- fail "frontDoor.learnPull needs frontDoor.learn (the bot refuses to start without it). To turn frontDoor.learn off, turn frontDoor.learnPull off with it" -}}
{{- end -}}
{{- if and $fd.closePull (not $fd.publication) -}}
{{- fail "frontDoor.closePull needs frontDoor.publication (the bot refuses to start without it). To turn frontDoor.publication off, turn frontDoor.closePull off with it" -}}
{{- end -}}
{{- if and $fd.eraseAsk (not $fd.forget) -}}
{{- fail "frontDoor.eraseAsk needs frontDoor.forget (the bot refuses to start without it: nothing erases the messages the button confirms). To turn frontDoor.forget off, turn frontDoor.eraseAsk off with it" -}}
{{- end -}}
{{- if $fd.live -}}
{{- if not .Values.pki.enabled -}}
{{- fail "frontDoor.live needs pki.enabled (the front-door leaf and its approval rule come from the olive CA)" -}}
{{- end -}}
{{- if .Values.supervisor.test.frontDoor -}}
{{- fail "frontDoor.live cannot be combined with supervisor.test.frontDoor: the supervisor exits 91 when the live front door and the test double are both on" -}}
{{- end -}}
{{- $ns := required "frontDoor.namespace is required when frontDoor.live is true (namespace of the front door)" $fd.namespace -}}
{{- range (include "olive.targets" . | fromYaml).items -}}
{{- if eq .namespace $ns -}}
{{- fail (printf "frontDoor.namespace %s is the namespace of olive target %s; the front door needs its own namespace" $ns .id) -}}
{{- end -}}
{{- end -}}
{{- $_ := required "pki.trustBundlePem is required when frontDoor.live is true (the front door checks the supervisor only against this bundle)" .Values.pki.trustBundlePem -}}
{{- $fdKey := required "frontDoor.signingPublicKeyPem is required when frontDoor.live is true (public key of the front-door v2 signing key)" $fd.signingPublicKeyPem -}}
{{- $v2 := .Values.supervisor.v2SigningKey -}}
{{- $v2Key := required "supervisor.v2SigningKey.publicKeyPem is required when frontDoor.live is true (public key of the supervisor v2 signing key)" $v2.publicKeyPem -}}
{{- if eq $v2.key .Values.supervisor.signingKey.key -}}
{{- fail "supervisor.v2SigningKey.key must differ from supervisor.signingKey.key (the v2 key is a new key, D-200)" -}}
{{- end -}}
{{- if eq (trim $v2Key) (trim .Values.supervisor.signingKey.publicKeyPem) -}}
{{- fail "supervisor.v2SigningKey.publicKeyPem must differ from supervisor.signingKey.publicKeyPem (the v2 key is a new key, D-200)" -}}
{{- end -}}
{{- if eq (trim $fdKey) (trim $v2Key) -}}
{{- fail "frontDoor.signingPublicKeyPem must differ from supervisor.v2SigningKey.publicKeyPem (the front door refuses to start when the supervisor key is its own key)" -}}
{{- end -}}
{{- if eq (trim $fdKey) (trim .Values.supervisor.signingKey.publicKeyPem) -}}
{{- fail "frontDoor.signingPublicKeyPem must differ from supervisor.signingKey.publicKeyPem (the three signing keys are separate keys, D-225/D-227)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
현관을 PKI helper(olive.pki.leaf·olive.pki.policyName)에 넘길 때의 가짜 대상 한 줄. 받는 값: root. 실행 대상이 아니라 targets.yaml에 없다
(비상 정지가 내리는 파드가 아니다). id front-door라 승인 규칙 이름은 olive-tls-front-door다.
*/}}
{{- define "olive.frontDoor.target" -}}
{{- toYaml (dict "kind" "front-door" "id" "front-door" "namespace" .Values.frontDoor.namespace) -}}
{{- end }}

{{- define "olive.frontDoor.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: front-door
app.kubernetes.io/part-of: olive
{{- end }}

{{/*
현관 재료의 이름과 봇 안의 파일 경로. 봇(현관)이 읽는 env 이름은 봇 저장소 src/olive-link-config.ts가 정하고, 파일 경로는 봇 Deployment에
붙이는 쪽(이 차트 밖)이 같은 자리에 마운트해야 한다. 그래서 경로는 값이 아니라 여기 하나에 고정하고 ConfigMap olive-link-env가 그대로 싣는다.
  - tls: Secret olive-front-door-tls(cert-manager 출력)의 tls.crt·tls.key만. ca.crt는 쓰지 않는다(신뢰 기준은 Git 값).
  - trust: ConfigMap olive-link-files의 ca-bundle.pem(pki.trustBundlePem)과 supervisor-v2.pub(감독 v2 공개 키).
  - signing: Secret olive-front-door-signing-key의 EFFECT_SIGNING_KEY(키 이름 = Secret 키 = 파일 이름, 실행기와 같은 꼴).
함정: 봇 파드에는 fsGroup이 없어(공유 앱 차트가 persistence를 쓰면 뺀다) Secret 파일을 0440으로 붙이면 uid 65532가 읽지 못한다. 0444로 붙인다.
*/}}
{{- define "olive.frontDoor.certName" -}}olive-front-door{{- end }}
{{- define "olive.frontDoor.tlsSecret" -}}olive-front-door-tls{{- end }}
{{- define "olive.frontDoor.envConfigMap" -}}olive-link-env{{- end }}
{{- define "olive.frontDoor.filesConfigMap" -}}olive-link-files{{- end }}
{{- define "olive.frontDoor.keySecret" -}}olive-front-door-signing-key{{- end }}
{{- define "olive.frontDoor.store" -}}infisical-olive-front-door{{- end }}
{{- define "olive.frontDoor.path" -}}/olive/front-door{{- end }}
{{- define "olive.frontDoor.tlsDir" -}}/run/olive-link/tls{{- end }}
{{- define "olive.frontDoor.trustDir" -}}/run/olive-link/trust{{- end }}
{{- define "olive.frontDoor.signingDir" -}}/run/olive-link/signing{{- end }}

{{/*
감독 쪽 현관 재료. 현관 공개 키는 감독 ns의 olive-trust ConfigMap에 키 하나로 더하고(templates/pki-trust.yaml), 감독 v2 개인 키는
감독 store(/olive/supervisor)의 supervisor.v2SigningKey.key를 Secret olive-v2-signing-key로 옮겨 이 폴더에 붙인다.
*/}}
{{- define "olive.frontDoor.supervisorKeyFile" -}}front-door-signing.pub{{- end }}
{{- define "olive.v2Key.secretName" -}}olive-v2-signing-key{{- end }}
{{- define "olive.v2Key.dir" -}}/run/olive/v2-signing{{- end }}
{{- define "olive.v2Key.file" -}}supervisor-v2.key{{- end }}

{{/*
장부 R2 사본 정기 작업(ledgerCopy, D-266). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 사본 ns의 문서, 그 leaf·승인 규칙·store,
감독 ingress의 사본 ns가 모두 이 결과 하나로 가른다. 켬인데 아래가 맞지 않으면 렌더를 멈춘다.
  - pki.enabled와 신뢰 묶음: 작업은 올리브 발급 기관의 leaf로 감독에 붙고, Git의 신뢰 묶음으로만 감독을 확인한다.
  - bucket: 사본 전용 버킷(D-267). 비면 작업이 갈 곳이 없다.
*/}}
{{- define "olive.ledgerCopy.enabled" -}}
{{- if .Values.ledgerCopy.enabled -}}
{{- if not .Values.pki.enabled -}}
{{- fail "ledgerCopy.enabled needs pki.enabled (the ledger-copy leaf and its approval rule come from the olive CA)" -}}
{{- end -}}
{{- $_ := required "pki.trustBundlePem is required when ledgerCopy.enabled is true (the copy job checks the supervisor only against this bundle)" .Values.pki.trustBundlePem -}}
{{- $_ := required "ledgerCopy.bucket is required when ledgerCopy.enabled is true (root passes cluster.olive.ledgerCopyBucket, D-267)" .Values.ledgerCopy.bucket -}}
true
{{- end -}}
{{- end }}

{{/*
사본 작업을 PKI helper(olive.pki.leaf·olive.pki.policyName)에 넘길 때의 가짜 대상 한 줄. 실행 대상이 아니라 targets.yaml에 없다(비상 정지가 내리는
파드가 아니다, D-266). id ledger-copy라 승인 규칙 이름은 olive-tls-ledger-copy, 인증서 URI는 spiffe://olive.internal/ns/olive-ledger-copy/ledger-copy다.
*/}}
{{- define "olive.ledgerCopy.target" -}}
{{- toYaml (dict "kind" "ledger-copy" "id" "ledger-copy" "namespace" (include "olive.ledgerCopy.namespace" .)) -}}
{{- end }}

{{- define "olive.ledgerCopy.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: ledger-copy
app.kubernetes.io/part-of: olive
{{- end }}

{{/*
사본 작업 재료의 이름과 컨테이너 안 경로. 경로는 작업 진입점이 env로 받는다(templates/ledger-copy.yaml).
  - tls: Secret olive-ledger-copy-tls(cert-manager 출력)의 tls.crt·tls.key. ca.crt는 쓰지 않는다(신뢰 기준은 Git 값, templates/pki-trust.yaml과 같은 이유).
  - trust: ConfigMap olive-ledger-copy-trust의 ca-bundle.pem(pki.trustBundlePem).
  - r2: Secret olive-ledger-copy-r2의 R2_ACCESS_KEY_ID·R2_SECRET_ACCESS_KEY·R2_ENDPOINT(키 이름 = Infisical 키 이름 = 파일 이름).
*/}}
{{- define "olive.ledgerCopy.namespace" -}}olive-ledger-copy{{- end }}
{{- define "olive.ledgerCopy.name" -}}ledger-copy{{- end }}
{{- define "olive.ledgerCopy.certName" -}}olive-ledger-copy{{- end }}
{{- define "olive.ledgerCopy.tlsSecret" -}}olive-ledger-copy-tls{{- end }}
{{- define "olive.ledgerCopy.trustConfigMap" -}}olive-ledger-copy-trust{{- end }}
{{- define "olive.ledgerCopy.r2Secret" -}}olive-ledger-copy-r2{{- end }}
{{- define "olive.ledgerCopy.store" -}}infisical-olive-ledger-copy{{- end }}
{{- define "olive.ledgerCopy.path" -}}/olive/ledger-copy{{- end }}
{{- define "olive.ledgerCopy.tlsDir" -}}/run/olive/tls{{- end }}
{{- define "olive.ledgerCopy.trustDir" -}}/run/olive/trust{{- end }}
{{- define "olive.ledgerCopy.r2Dir" -}}/run/olive/r2{{- end }}

{{/*
관측 중계(values.yaml observationRelay, templates/observation-relay.yaml). ns·이름은 값이 아니다(CI olive-observation-relay·readonly-rbac이 같은 이름을 본다).
라벨의 component는 targets.yaml kind와 겹치지 않는 값이라 실행 대상 라벨(olive.selectorLabels)로 고르는 정책에 섞이지 않는다.
apiDir에는 projected 토큰과 API 서버 CA가 붙는다.
*/}}
{{- define "olive.observationRelay.namespace" -}}olive-observation{{- end }}
{{- define "olive.observationRelay.name" -}}observation-relay{{- end }}
{{- define "olive.observationRelay.clusterRole" -}}olive-observation-relay{{- end }}
{{- define "olive.observationRelay.vmauthName" -}}olive-observation-vmauth{{- end }}
{{- define "olive.observationRelay.apiDir" -}}/run/olive/kubernetes-api{{- end }}
{{- /* 중계가 받는 Host 머리이자 부르는 쪽(olive.diagnosis.profile)의 주소. 글자 하나라도 다르면 모든 조회가 403이라 한 곳에서 만든다. */}}
{{- define "olive.observationRelay.authority" -}}
{{- printf "%s:%d" .Values.observationRelay.clusterIP (int .Values.observationRelay.port) -}}
{{- end }}
{{- define "olive.observationRelay.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: observation-relay
app.kubernetes.io/part-of: olive
{{- end }}

{{/*
진단 역할을 맡은 실행기 한 줄(targets.yaml role diagnosis). workerExecutors로 껐는지와 상관없이 표에서 읽는다. 관측 중계와 진단 출구 프록시의
ingress가 이 줄의 ns와 olive.selectorLabels만 받는다. 하나가 아니면 렌더를 멈춘다.
*/}}
{{- define "olive.diagnosisTarget" -}}
{{- $doc := .Files.Get "targets.yaml" | fromYaml -}}
{{- $rows := list -}}
{{- range $doc.targets }}{{ if and (eq (toString .kind) "executor") (eq (toString .role) "diagnosis") }}{{ $rows = append $rows . }}{{ end }}{{ end -}}
{{- if ne (len $rows) 1 -}}
{{- fail (printf "targets.yaml: observationRelay and diagnosis need exactly one executor target with role diagnosis, got %d" (len $rows)) -}}
{{- end -}}
{{- toYaml (first $rows) -}}
{{- end }}

{{/* 감독 인증서의 DNS SAN. 받는 값: 대상 한 줄. */}}
{{- define "olive.pki.dnsName" -}}
supervisor.{{ .namespace }}.svc
{{- end }}

{{/* 대상의 확장 키 용도. 받는 값: 대상 한 줄. 실행기·현관 인증서로 감독 행세를 하지 못하게 서버 용도는 감독에게만 준다. */}}
{{- define "olive.pki.usage" -}}
{{- if eq .kind "supervisor" -}}server auth{{- else -}}client auth{{- end -}}
{{- end }}

{{/*
대상 leaf 인증서의 내용(수명, 키, 용도, URI·DNS SAN, 발급 기관). 받는 값: root, target(대상 한 줄). 결과는 YAML이고 부르는 쪽이 fromYaml로 받는다.
leaf Certificate(templates/pki-leaf.yaml)와 그 대상의 승인 규칙(templates/pki-policy.yaml)이 이 결과 하나에서 값을 받는다. 따로 적으면
leaf만 바뀌어 규칙에 맞지 않는 요청이 서명되지 않거나, 규칙만 넓어져도 렌더에 드러나지 않는다. 둘이 같은지는 CI(tools/ci/olive.ts
olive-pki-policy)가 렌더에서 다시 본다.
dnsNames는 감독에만 있다. 키가 없으면 규칙도 DNS SAN을 허용하지 않는다.
issuerRef는 지금 서명하는 세대(activeGeneration)의 ClusterIssuer 하나다. 세대를 옮기면 leaf와 규칙이 함께 새 세대로 옮겨 간다.
*/}}
{{- define "olive.pki.leaf" -}}
{{- $leaf := .root.Values.pki.leaf -}}
duration: {{ printf "%dh" (int $leaf.durationHours) }}
privateKey:
  algorithm: ECDSA
  size: 256
usages:
  - digital signature
  - {{ include "olive.pki.usage" .target }}
uris:
  - {{ include "olive.pki.uri" .target }}
{{- if eq .target.kind "supervisor" }}
dnsNames:
  - {{ include "olive.pki.dnsName" .target }}
{{- end }}
issuerRef:
  group: cert-manager.io
  kind: ClusterIssuer
  name: {{ include "olive.pki.issuerName" .root.Values.pki.ca.activeGeneration }}
{{- end }}

{{/* 대상의 승인 규칙(CertificateRequestPolicy) 이름. 받는 값: 대상 한 줄. 규칙 사용 권한(use)의 resourceNames도 이 이름이다. */}}
{{- define "olive.pki.policyName" -}}
olive-tls-{{ .id }}
{{- end }}

{{/* 세대의 ClusterIssuer 이름. 받는 값: 세대 번호. */}}
{{- define "olive.pki.issuerName" -}}
olive-internal-g{{ int . }}
{{- end }}

{{- define "olive.pki.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: pki
app.kubernetes.io/part-of: olive
{{- end }}

{{/*
수명·이름 규칙. 어기면 렌더를 멈춘다.
leaf 수명 < ca.renewBeforeHours: 발급 기관 인증서가 제때 갱신되는 동안, 갱신 직전에 나간 leaf도 옛 발급 기관 인증서보다 먼저 끝나게 하는 여유다.
함정: 선언값만 본다. 갱신이 오래 실패해 실제 발급 기관의 남은 기간이 leaf 수명보다 짧아져도 렌더는 통과하고, cert-manager도 그런 leaf를 막지 않는다.
실제 남은 기간을 볼 때의 조건은 docs/runbooks-public/rotate.md 3i에 있다.
tls.mountPath는 /run/olive/tls만 받는다. 서명 키·계정·신뢰 볼륨의 경로와 같으면 PodTemplate이 유효하지 않고, 포개면 한쪽 파일이 가려진다.
*/}}
{{- define "olive.pki.validate" -}}
{{- $ca := .Values.pki.ca -}}
{{- $leaf := .Values.pki.leaf -}}
{{- if .Values.supervisor.tls.secretName -}}
{{- fail "supervisor.tls.secretName must be empty when pki.enabled is true (cert-manager writes the fixed Secret olive-tls)" -}}
{{- end -}}
{{- range $id, $executor := .Values.executors -}}
{{- if $executor.tls.secretName -}}
{{- fail (printf "executors.%s.tls.secretName must be empty when pki.enabled is true (cert-manager writes the fixed Secret olive-tls)" $id) -}}
{{- end -}}
{{- end -}}
{{- if ge (int $ca.renewBeforeHours) (int $ca.durationHours) -}}
{{- fail "pki.ca.renewBeforeHours must be shorter than pki.ca.durationHours" -}}
{{- end -}}
{{- if ge (int $leaf.renewBeforeHours) (int $leaf.durationHours) -}}
{{- fail "pki.leaf.renewBeforeHours must be shorter than pki.leaf.durationHours" -}}
{{- end -}}
{{- if ge (int $leaf.durationHours) (int $ca.renewBeforeHours) -}}
{{- fail "pki.leaf.durationHours must be shorter than pki.ca.renewBeforeHours (keeps a margin before the signing CA certificate expires while CA renewal works)" -}}
{{- end -}}
{{- $tlsPaths := list .Values.supervisor.tls.mountPath -}}
{{- range .Values.executors -}}
{{- $tlsPaths = append $tlsPaths .tls.mountPath -}}
{{- end -}}
{{- range $path := $tlsPaths -}}
{{- if ne $path "/run/olive/tls" -}}
{{- fail (printf "tls.mountPath must be /run/olive/tls when pki.enabled is true, got %s" $path) -}}
{{- end -}}
{{- end -}}
{{- $active := false -}}
{{- range $ca.generations -}}
{{- if eq (int .) (int $ca.activeGeneration) -}}{{- $active = true -}}{{- end -}}
{{- end -}}
{{- if not $active -}}
{{- fail "pki.ca.activeGeneration must be listed in pki.ca.generations" -}}
{{- end -}}
{{- end }}

{{/*
세션 출구 프록시(values.yaml sessionEgress, templates/session-egress.yaml). ns·이름·라벨은 값이 아니다. 프록시 쪽 리소스와 세션 ns의
egress 줄(olive.sessionEgress.egressRule)이 이 helper 하나를 쓴다. 라벨의 component는 targets.yaml kind와 겹치지 않는 값이라
실행 대상 라벨(olive.selectorLabels)로 고르는 정책에 섞이지 않는다.
*/}}
{{- define "olive.sessionEgress.namespace" -}}olive-egress{{- end }}
{{- define "olive.sessionEgress.name" -}}egress-proxy{{- end }}
{{- define "olive.sessionEgress.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: egress-proxy
{{- end }}

{{/*
세션 대상 한 줄(targets.yaml kind session, declaredBy와 상관없이). 프록시 ingress가 이 줄의 ns와 olive.selectorLabels만 받는다.
세션 파드 차트가 같은 helper로 파드 라벨을 달면 두 쪽이 따로 정해지지 않는다. 세션 줄이 하나가 아니면 렌더를 멈춘다.
*/}}
{{- define "olive.sessionTarget" -}}
{{- $doc := .Files.Get "targets.yaml" | fromYaml -}}
{{- $rows := list -}}
{{- range $doc.targets }}{{ if eq (toString .kind) "session" }}{{ $rows = append $rows . }}{{ end }}{{ end -}}
{{- if ne (len $rows) 1 -}}
{{- fail (printf "targets.yaml: session egress needs exactly one target of kind session, got %d" (len $rows)) -}}
{{- end -}}
{{- toYaml (first $rows) -}}
{{- end }}

{{/*
세션 ns NetworkPolicy의 egress 항목 하나(프록시 파드의 포트). 세션 파드 차트가 egress 목록에 넣는다. 목적지는 DNAT 뒤 주소(프록시 파드)라
Service 주소가 아니라 ns·파드 라벨로 고른다. 프록시가 꺼져 있으면(sessionEgress.enabled false) 가리킬 파드가 없으므로 렌더를 멈춘다.
*/}}
{{- define "olive.sessionEgress.egressRule" -}}
{{- if not .Values.sessionEgress.enabled -}}
{{- fail "olive.sessionEgress.egressRule needs sessionEgress.enabled (the session egress proxy is not rendered)" -}}
{{- end -}}
- to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: {{ include "olive.sessionEgress.namespace" . }}
      podSelector:
        matchLabels:
          {{- include "olive.sessionEgress.labels" . | nindent 10 }}
  ports:
    - protocol: TCP
      port: {{ .Values.sessionEgress.port }}
{{- end }}

{{/* 세션 파드의 HTTPS_PROXY 값. 세션 파드는 DNS가 없어 Service 고정 주소로 찾는다. egressRule과 같은 이유로 꺼져 있으면 렌더를 멈춘다. */}}
{{- define "olive.sessionEgress.proxyURL" -}}
{{- if not .Values.sessionEgress.enabled -}}
{{- fail "olive.sessionEgress.proxyURL needs sessionEgress.enabled (the session egress proxy is not rendered)" -}}
{{- end -}}
http://{{ .Values.sessionEgress.clusterIP }}:{{ .Values.sessionEgress.port }}
{{- end }}

{{/*
세션 파드를 켤 때의 전제(values.yaml session). 받는 값: root. 하나라도 빠지면 렌더를 멈춘다. 파드가 뜬 뒤 81·ImagePullBackOff로 알게 되는 것보다 앞에서 막는다.
  - pki.enabled와 신뢰 묶음: 세션 실행기는 OLIVE_TLS_DIR·OLIVE_TRUST_DIR가 없으면 81로 끝난다(작업자 실행기와 달리 둘 다 필수).
  - sessionEgress.enabled: 세션 ns의 바깥 길은 그 프록시 하나다(olive.sessionEgress.egressRule도 꺼져 있으면 멈춘다).
  - profileRevision, 본체 이미지 repository·digest, 본체 init 경로: 비우면 멈춘다.
  - fetch의 두 url 호스트가 sessionEgress.allowedDomains 안: fetch init은 그 프록시로만 받으므로 목록 밖이면 파드가 init에서 멈춘다.
    호스트 자체는 스키마가 공식 배포처 둘로 묶는다. 여기는 두 값이 함께 움직이는지만 본다.
*/}}
{{- define "olive.session.validate" -}}
{{- if not (and .Values.pki.enabled .Values.pki.trustBundlePem) -}}
{{- fail "session.enabled needs pki.enabled and pki.trustBundlePem (the session executor exits 81 without OLIVE_TLS_DIR and OLIVE_TRUST_DIR)" -}}
{{- end -}}
{{- if not .Values.sessionEgress.enabled -}}
{{- fail "session.enabled needs sessionEgress.enabled (the egress proxy is the only way out of the session namespace)" -}}
{{- end -}}
{{- $_ := required "session.profileRevision is required when session.enabled is true (hello profile_revision of the session executor)" .Values.session.profileRevision -}}
{{- $_ = include "olive.session.bodyImage" . -}}
{{- $_ = required "session.body.initPath is required when session.enabled is true (absolute path of the body init in the body image)" .Values.session.body.initPath -}}
{{- range $name := list "claude" "hc" -}}
{{- $host := (urlParse (index $.Values.session.fetch $name).url).host -}}
{{- if not (has $host $.Values.sessionEgress.allowedDomains) -}}
{{- fail (printf "session.fetch.%s.url host %s is not in sessionEgress.allowedDomains (the fetch init downloads only through the session egress proxy)" $name $host) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
세션 파드 fetch init의 이미지. platform/olive-o10m의 o10m.image와 같은 netshoot(Alpine, curl·sha256sum·tar·stat이 있다)이고 O10 측정에서 같은 받기를 돌렸다.
fetch 스크립트(templates/session-deployment.yaml)가 이 도구들의 옵션(curl --max-filesize·--retry-all-errors, stat -c)에 기댄다. 바꾸면 그 옵션이 되는지 본다.
*/}}
{{- define "olive.session.fetchImage" -}}
docker.io/nicolaka/netshoot:v0.17@sha256:7c6d613e96cbd29bc74f2d1d35035eeb2ec5e7b1cfbbc3277bd697bc3db7b40a
{{- end }}

{{/* 본체 이미지 참조(D-256). olive.image와 같은 이유로 비면 렌더를 멈춘다. */}}
{{- define "olive.session.bodyImage" -}}
{{- $img := .Values.session.body.image -}}
{{- $repo := required "session.body.image.repository is required when session.enabled is true (body image built from ukyi-app/olive images/body/Containerfile)" $img.repository -}}
{{- $digest := required "session.body.image.digest is required when session.enabled is true (sha256:<64 hex> of the body image; keep cluster.olive.session off until it is published)" $img.digest -}}
{{ $repo }}@{{ $digest }}
{{- end }}

{{/*
세션 출구 프록시의 Envoy 설정 전체(templates/session-egress.yaml의 ConfigMap과 파드 지문이 이 결과 하나를 쓴다).
허용 이름·포트(sessionEgress)를 뺀 나머지는 platform/sandbox/templates/proxy-configmap.yaml과 같아야 한다(CI olive-session-egress).
*/}}
{{- define "olive.sessionEgress.envoy" -}}
{{- include "olive.egress.envoy" (dict "client" "세션" "port" .Values.sessionEgress.port "names" .Values.sessionEgress.allowedDomains) -}}
{{- end }}

{{/*
이 차트의 두 출구 프록시(세션·진단)가 함께 쓰는 Envoy 설정. 받는 값: client(주석에 쓸 파드 이름), port, names(허용 이름),
release(진단만: port·host·path). 터널 쪽 흐름과 각 줄의 이유는 platform/sandbox/templates/proxy-configmap.yaml 머리 주석이다.
허용 이름이 두 번 적히면 Envoy가 중복 domains로 설정을 거부해 uniq로 줄인다.
*/}}
{{- define "olive.egress.envoy" -}}
{{- $names := .names | uniq }}
{{- $authorities := list }}
{{- range $names }}{{ $authorities = append $authorities (printf "%s:443" .) }}{{ end -}}
bootstrap_extensions:
  - name: envoy.bootstrap.internal_listener
    typed_config:
      "@type": type.googleapis.com/envoy.extensions.bootstrap.internal_listener.v3.InternalListener
# 연결 수 상한이 없으면 Envoy가 시작 때 경고하고, {{ .client }} 파드 하나가 파일 기술자를 다 쓸 수 있다.
overload_manager:
  resource_monitors:
    - name: envoy.resource_monitors.global_downstream_max_connections
      typed_config:
        "@type": type.googleapis.com/envoy.extensions.resource_monitors.downstream_connections.v3.DownstreamConnectionsConfig
        max_active_downstream_connections: 1000
static_resources:
  listeners:
    - name: connect
      address:
        socket_address: {address: 0.0.0.0, port_value: {{ .port }}}
      filter_chains:
        - filters:
            - name: envoy.filters.network.http_connection_manager
              typed_config:
                "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
                stat_prefix: connect
                # 표준 출력(VictoriaLogs가 모은다). CONNECT 줄에는 host:port만 남고 터널 안 경로·헤더는 없다.
                access_log:
                  - name: envoy.access_loggers.stdout
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.access_loggers.stream.v3.StdoutAccessLog
                upgrade_configs:
                  - upgrade_type: CONNECT
                http_filters:
                  - name: envoy.filters.http.router
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router
                route_config:
                  virtual_hosts:
                    # domains는 포트까지 맞춘다. 443 밖(예: :22)과 IP 문자열은 아래 deny로 간다.
                    - name: allowed
                      domains: {{ toJson $authorities }}
                      routes:
                        - match: {connect_matcher: {}}
                          route:
                            cluster: sni_gate
                            # 기본 route timeout 15s가 터널 전체에 걸리면 긴 내려받기·스트리밍 응답이 끊긴다.
                            # 끊김은 HCM stream_idle_timeout(기본 5분)이 맡는다.
                            timeout: 0s
                            upgrade_configs:
                              - upgrade_type: CONNECT
                                connect_config: {}
                        # 평문 HTTP는 허용 이름이어도 거부한다. {{ .client }} 파드에는 HTTPS_PROXY만 있다.
                        - match: {prefix: "/"}
                          direct_response: {status: 403}
                    - name: deny
                      domains: ["*"]
                      routes:
                        - match: {connect_matcher: {}}
                          direct_response: {status: 403}
                        - match: {prefix: "/"}
                          direct_response: {status: 403}
    - name: sni_gate
      internal_listener: {}
      listener_filters:
        - name: envoy.filters.listener.tls_inspector
          typed_config:
            "@type": type.googleapis.com/envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector
      # 기본 체인을 두지 않는다. 두면 SNI 없음·목록 밖 SNI가 그리로 빠진다.
      filter_chains:
        - filter_chain_match:
            server_names: {{ toJson $names }}
          filters:
            - name: envoy.filters.network.sni_dynamic_forward_proxy
              typed_config:
                "@type": type.googleapis.com/envoy.extensions.filters.network.sni_dynamic_forward_proxy.v3.FilterConfig
                port_value: 443
                # 아래 upstream 클러스터와 같은 이름·설정이어야 같은 DNS 캐시를 쓴다.
                dns_cache_config:
                  name: egress
                  # 클러스터가 IPv4 단일 스택이다. IPv6 허용 줄은 NetworkPolicy에도 없다.
                  dns_lookup_family: V4_ONLY
            - name: envoy.filters.network.tcp_proxy
              typed_config:
                "@type": type.googleapis.com/envoy.extensions.filters.network.tcp_proxy.v3.TcpProxy
                stat_prefix: tls
                cluster: upstream
                access_log:
                  - name: envoy.access_loggers.stdout
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.access_loggers.stream.v3.StdoutAccessLog
                      log_format:
                        text_format_source:
                          inline_string: "tls sni=%REQUESTED_SERVER_NAME% upstream=%UPSTREAM_HOST% flags=%RESPONSE_FLAGS% sent=%BYTES_SENT% received=%BYTES_RECEIVED%\n"
    {{- with .release }}
    # 배포본 문. 이 이름으로 가는 터널은 열지 않고, 파일 하나를 Envoy가 스스로 TLS로 받아 평문으로 내준다. 프록시는 같은 파드의 컨테이너를
    # 가리지 못하므로, 역할 컨테이너가 이 문을 불러도 얻는 것은 이 파일뿐이게 한다. 받는 쪽은 크기와 sha256을 다시 대조한다.
    - name: release
      address:
        socket_address: {address: 0.0.0.0, port_value: {{ .port }}}
      filter_chains:
        - filters:
            - name: envoy.filters.network.http_connection_manager
              typed_config:
                "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
                stat_prefix: release
                access_log:
                  - name: envoy.access_loggers.stdout
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.access_loggers.stream.v3.StdoutAccessLog
                http_filters:
                  - name: envoy.filters.http.router
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router
                route_config:
                  virtual_hosts:
                    - name: release
                      domains: ["*"]
                      routes:
                        # match.path는 질의 문자열을 보지 않는다. :path 헤더까지 맞춰야 주소에 다른 글을 실어 보내지 못한다.
                        - match:
                            path: {{ .path | quote }}
                            headers:
                              - {name: ":method", string_match: {exact: GET}}
                              - {name: ":path", string_match: {exact: {{ .path | quote }}}}
                          route:
                            cluster: release
                            host_rewrite_literal: {{ .host }}
                            # 기본 route timeout 15s면 큰 파일 받기가 끊긴다.
                            timeout: 0s
                        - match: {prefix: "/"}
                          direct_response: {status: 403}
    {{- end }}
  clusters:
    - name: sni_gate
      load_assignment:
        cluster_name: sni_gate
        endpoints:
          - lb_endpoints:
              - endpoint:
                  address:
                    envoy_internal_address: {server_listener_name: sni_gate}
    - name: upstream
      lb_policy: CLUSTER_PROVIDED
      cluster_type:
        name: envoy.clusters.dynamic_forward_proxy
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.clusters.dynamic_forward_proxy.v3.ClusterConfig
          dns_cache_config:
            name: egress
            dns_lookup_family: V4_ONLY
    {{- with .release }}
    - name: release
      type: LOGICAL_DNS
      dns_lookup_family: V4_ONLY
      load_assignment:
        cluster_name: release
        endpoints:
          - lb_endpoints:
              - endpoint:
                  address:
                    socket_address: {address: {{ .host }}, port_value: 443}
      transport_socket:
        name: envoy.transport_sockets.tls
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext
          sni: {{ .host }}
          common_tls_context:
            # 이 둘이 없으면 Envoy는 상대 인증서를 확인하지 않는다. 묶음은 Envoy 이미지 안의 것이다.
            validation_context:
              trusted_ca: {filename: /etc/ssl/certs/ca-certificates.crt}
              match_typed_subject_alt_names:
                - {san_type: DNS, matcher: {exact: {{ .host }}}}
    {{- end }}
{{- end }}

{{/*
고정 파일을 받아 크기·sha256을 대조하는 셸 함수 get(세션과 진단의 fetch init이 함께 쓴다). 받는 값: tls(curl의 프로토콜 옵션).
init의 이미지는 olive.session.fetchImage다. 이 함수가 그 이미지의 curl·stat 옵션에 기댄다.
*/}}
{{- define "olive.fetch.get" -}}
# get <경로> <url> <크기> <sha256> <받기 상한 초> <모드>. <경로>에는 크기·sha256이 맞은 파일만 남는다. 받는 중은 <경로>.part다.
get() {
  if [ -f "$1" ] && [ "$(stat -c %s "$1")" = "$3" ] && echo "$4  $1" | sha256sum -c - >/dev/null 2>&1; then
    echo "$1: reuse verified file"
    return 0
  fi
  rm -f "$1" "$1.part"
  curl -fsS {{ .tls }} --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 15 --max-time "$5" --max-filesize "$3" -o "$1.part" "$2"
  if [ "$(stat -c %s "$1.part")" != "$3" ]; then
    echo "$1: size mismatch" >&2
    rm -f "$1.part"
    exit 1
  fi
  if ! echo "$4  $1.part" | sha256sum -c - >/dev/null; then
    echo "$1: sha256 mismatch" >&2
    rm -f "$1.part"
    exit 1
  fi
  chmod "$6" "$1.part"
  mv "$1.part" "$1"
  echo "$1: fetched"
}
{{- end }}

{{/*
진단 역할의 실제 모양(values.yaml diagnosis). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 출구 프록시, 진단 ns의 egress, fetch init, 역할
이미지·프로필·자원이 모두 이 결과 하나로 갈린다. 끄면 그 자리는 roleImages·roleProfiles·executors의 값으로 돌아간다. 켬인데 아래가 맞지 않으면
렌더를 멈춘다.
  - 진단 실행기가 workerExecutors로 켜져 있음: 꺼져 있으면 쓸 파드 없이 출구 프록시만 뜬다.
  - observationRelay.enabled: 프로필의 OLIVE_OBSERVATION_URL이 가리킬 중계가 없으면 역할 프로그램이 아무것도 보지 못한다.
  - 두 문의 포트가 다름: 같으면 Envoy가 뜨지 못한다.
*/}}
{{- define "olive.diagnosis.enabled" -}}
{{- $d := .Values.diagnosis -}}
{{- if $d.enabled -}}
{{- $id := (include "olive.diagnosisTarget" . | fromYaml).id -}}
{{- $on := false -}}
{{- range (include "olive.targets" . | fromYaml).items }}{{ if eq .id $id }}{{ $on = true }}{{ end }}{{ end -}}
{{- if not $on -}}
{{- fail (printf "diagnosis.enabled needs the executor %s in workerExecutors.enabled (without it only the egress proxy would run)" $id) -}}
{{- end -}}
{{- if not .Values.observationRelay.enabled -}}
{{- fail "diagnosis.enabled needs observationRelay.enabled (the diagnosis role reads the cluster only through the observation relay)" -}}
{{- end -}}
{{- if eq (int $d.egress.port) (int $d.egress.releasePort) -}}
{{- fail "diagnosis.egress.port and diagnosis.egress.releasePort must differ (two listeners of one Envoy)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
진단 역할의 프로필 원본(roleProfiles.<역할>과 같은 꼴에 stdin). 받는 값: root. program·argv·cwd는 진단 이미지와 아래 마운트의 약속이라 값이 아니다
(ukyi-app/olive images/diagnosis/Containerfile, src/main/diagnosis.ts).
  - argv: 붙인 Claude Code와 이미지 안의 조회 도구 연결기.
  - env의 두 주소는 중계와 출구 프록시의 값에서 만든다. 역할 프로그램은 중계 주소를 http://<IP>:<포트> 꼴로만 받는다(이름·경로·끝의 /는 거절).
  - stdin: 그 실행의 질문을 표준 입력으로 넣는다.
*/}}
{{- define "olive.diagnosis.profile" -}}
{{- $e := .Values.diagnosis.egress -}}
{{- $env := dict "OLIVE_OBSERVATION_URL" (printf "http://%s" (include "olive.observationRelay.authority" .)) "HTTPS_PROXY" (printf "http://%s:%d" $e.clusterIP (int $e.port)) -}}
{{- $argv := list (printf "%s/claude" (include "olive.diagnosis.claudeDir" .)) "/opt/olive/olive-diagnosis-mcp" -}}
{{- toYaml (dict "revision" .Values.diagnosis.profileRevision "program" "/opt/olive/olive-diagnosis" "argv" $argv "cwd" "/tmp/work" "env" $env "credentialEnv" "CLAUDE_CODE_OAUTH_TOKEN" "stdin" "brief") -}}
{{- end }}
{{- define "olive.diagnosis.claudeDir" -}}/opt/claude{{- end }}

{{/*
감독의 진단 env 일곱(values.yaml diagnosis.limits와 profileRevision). 받는 값: root. 끔이면 빈 결과다. 감독은 일부만 있거나 아래가 어긋나면 91로
끝난다(ukyi-app/olive src/supervisor/runtime/diagnosis-assign.ts, src/main/supervisor.ts). 그때 대화까지 멈추므로 렌더에서 먼저 멈춘다.
  - 시험 작업(supervisor.test.jobs): 시험 배정 값과 진단 배정 값이 같은 칸을 채워 감독이 함께 받지 않는다.
  - 대상: 감독은 대상 표에서 id diagnosis를 글자로 찾는다. 그 줄의 roles에 진단이 있는지는 olive.targets가 role로 본다.
  - 기한: 프로그램 상한에 닿아 낸 메모가 버려지지 않게 60000ms를 남긴다.
  - 기대 프로필: OLIVE_PROFILE_REVISIONS의 모든 칸이 진단 프로필의 revision이어야 한다. 함께 켠 다른 실행기의 revision도 같아야 한다.
함정: 숫자는 int64로 바꿔 %d로 적는다. Helm이 값을 float64로 읽으면 quote만으로는 1e+06 같은 꼴이 나와 감독이 거절한다.
*/}}
{{- define "olive.diagnosis.supervisorEnv" -}}
{{- if include "olive.diagnosis.enabled" . -}}
{{- $l := .Values.diagnosis.limits -}}
{{- $profile := .Values.diagnosis.profileRevision -}}
{{- $t := include "olive.diagnosisTarget" . | fromYaml -}}
{{- if .Values.supervisor.test.jobs -}}
{{- fail "diagnosis.enabled cannot be combined with supervisor.test.jobs (the supervisor exits 91)" -}}
{{- end -}}
{{- if ne $t.id "diagnosis" -}}
{{- fail (printf "diagnosis.enabled needs the target id diagnosis in targets.yaml, got %s (the supervisor exits 91)" $t.id) -}}
{{- end -}}
{{- if lt (int64 $l.assignDeadlineMs) (add (int64 $l.programMs) 60000) -}}
{{- fail "diagnosis.limits.assignDeadlineMs must be at least diagnosis.limits.programMs + 60000 (the supervisor exits 91)" -}}
{{- end -}}
{{- if gt (int64 $l.outputTokens) (int64 $l.runTokens) -}}
{{- fail "diagnosis.limits.outputTokens must not exceed diagnosis.limits.runTokens (the supervisor exits 91)" -}}
{{- end -}}
{{- if lt (int64 $l.requestTokens) (int64 $l.runTokens) -}}
{{- fail "diagnosis.limits.requestTokens must not be below diagnosis.limits.runTokens (the supervisor exits 91)" -}}
{{- end -}}
{{- range $role, $revision := include "olive.profileRevisionsJson" . | fromJson -}}
{{- if ne $revision $profile -}}
{{- fail (printf "roleProfiles.%s.revision is %s but diagnosis.profileRevision is %s; every rendered executor needs the same revision (the supervisor exits 91)" $role $revision $profile) -}}
{{- end -}}
{{- end -}}
- name: OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS
  value: {{ printf "%d" (int64 $l.programMs) | quote }}
- name: OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS
  value: {{ printf "%d" (int64 $l.assignDeadlineMs) | quote }}
- name: OLIVE_DIAGNOSIS_RUN_TOKENS
  value: {{ printf "%d" (int64 $l.runTokens) | quote }}
- name: OLIVE_DIAGNOSIS_OUTPUT_TOKENS
  value: {{ printf "%d" (int64 $l.outputTokens) | quote }}
- name: OLIVE_DIAGNOSIS_QUERY_LIMIT
  value: {{ printf "%d" (int64 $l.queries) | quote }}
- name: OLIVE_DIAGNOSIS_REQUEST_TOKENS
  value: {{ printf "%d" (int64 $l.requestTokens) | quote }}
- name: OLIVE_DIAGNOSIS_BRIEF_PROFILE
  value: {{ $profile | quote }}
{{- end -}}
{{- end }}

{{/*
대리 소켓이 놓이는 폴더. 제어와 역할의 agent-link 마운트, env OLIVE_AGENT_SOCKET, 작성 프로필의 argv 셋째 값이 이 결과 하나에서 나온다.
작성 역할의 실행기는 argv의 폴더가 소켓의 폴더와 글자까지 같지 않으면(끝의 /도) 82로 끝난다(ukyi-app/olive src/executor/runtime.ts).
*/}}
{{- define "olive.agentLinkDir" -}}/run/olive/agent{{- end }}

{{/*
코드 작성 실행기(values.yaml author). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 실행기 줄은 olive.targets가 같은 값으로 켜고 끈다.
켬인데 아래가 맞지 않으면 렌더를 멈춘다. 나머지 빈 값은 그 값을 쓰는 자리의 required가 멈춘다.
  - diagnosis.enabled: 감독은 진단이 이은 작업자 도구 위에만 작성을 더하고, 진단 없이 작성의 env를 받으면 91로 끝난다.
  - 두 문의 포트가 다름: 같으면 Envoy가 뜨지 못한다.
*/}}
{{- define "olive.author.enabled" -}}
{{- $a := .Values.author -}}
{{- if $a.enabled -}}
{{- if not .Values.diagnosis.enabled -}}
{{- fail "author.enabled needs diagnosis.enabled (the supervisor adds code changes only on top of the diagnosis tools and exits 91 without them)" -}}
{{- end -}}
{{- if eq (int $a.egress.port) (int $a.egress.releasePort) -}}
{{- fail "author.egress.port and author.egress.releasePort must differ (two listeners of one Envoy)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 작성 env 둘(values.yaml author.limits). 받는 값: root. 끔이면 빈 결과다. 감독은 하나만 있거나 아래가 어긋나면 91로 끝난다
(ukyi-app/olive src/supervisor/runtime/author-assign.ts, src/main/supervisor.ts). 그때 대화까지 멈추므로 렌더에서 먼저 멈춘다.
  - 대상: 감독은 대상 표에서 id author를 글자로 찾는다. 그 줄의 roles에 작성이 있는지는 olive.targets가 role로 본다.
  - 기한: 작성 프로그램의 단계 상한을 더한 40분보다 길어야 한다. 꼴(1~9자리 양의 정수)은 values.schema.json이 본다.
  - 진단이 켜져 있음은 olive.author.enabled가, 작성의 기대 프로필이 진단과 같음은 olive.diagnosis.supervisorEnv가 본다.
  - 멈추는 값(limits.stopTokens)은 감독의 env가 아니지만 여기서 예산과 견준다. 예산보다 크면 장부에 적은 것보다 더 쓰는 실행이 생겨 예산의 합이 틀린다.
함정: 숫자는 olive.diagnosis.supervisorEnv와 같은 이유로 int64와 %d로 적는다.
*/}}
{{- define "olive.author.supervisorEnv" -}}
{{- if include "olive.author.enabled" . -}}
{{- $l := .Values.author.limits -}}
{{- $t := include "olive.authorTarget" . | fromYaml -}}
{{- if ne (toString $t.id) "author" -}}
{{- fail (printf "author.enabled needs the target id author, got %s (the supervisor exits 91)" (toString $t.id)) -}}
{{- end -}}
{{- $deadline := required "author.limits.assignDeadlineMs is required when author.enabled is true (milliseconds from assignment to the run deadline)" $l.assignDeadlineMs -}}
{{- $tokens := required "author.limits.runTokens is required when author.enabled is true (token budget of one author run; an administrator decides it)" $l.runTokens -}}
{{- if le (int64 $deadline) 2400000 -}}
{{- fail "author.limits.assignDeadlineMs must be greater than 2400000 (the step limits of the author program; the supervisor exits 91)" -}}
{{- end -}}
{{- if and $l.stopTokens (gt (int64 $l.stopTokens) (int64 $tokens)) -}}
{{- fail (printf "author.limits.stopTokens (%d) must not exceed author.limits.runTokens (%d): a run could spend more than the ledger reserves for it. Lower cluster.olive.authorStopTokens, or raise author.limits.runTokens in the same change" (int64 $l.stopTokens) (int64 $tokens)) -}}
{{- end -}}
- name: OLIVE_AUTHOR_ASSIGN_DEADLINE_MS
  value: {{ printf "%d" (int64 $deadline) | quote }}
- name: OLIVE_AUTHOR_RUN_TOKENS
  value: {{ printf "%d" (int64 $tokens) | quote }}
{{- end -}}
{{- end }}

{{/*
본체 init의 다섯째 인자(values.yaml author.bodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독이 작성을 받지 않는데 본체만 켜면
변경을 맡길 수 있다고 말하고 늘 거절당하므로 멈춘다. 세션 파드가 없으면 이 값을 받을 곳이 없다. 감독 템플릿도 이 검사를 부른다: 세션을 끈
렌더에는 세션 템플릿의 본문이 돌지 않는다.
*/}}
{{- define "olive.author.bodyTools" -}}
{{- if .Values.author.bodyTools -}}
{{- if not .Values.author.enabled -}}
{{- fail "author.bodyTools needs author.enabled (a body that offers code changes is always refused by a supervisor without them)" -}}
{{- end -}}
{{- if not .Values.session.enabled -}}
{{- fail "author.bodyTools needs session.enabled (it is an argument of the body init in the session pod)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 확인 카드 env(values.yaml author.cardPaths). 받는 값: root. 끔이면 빈 결과다. 보호 파일을 고친 변경은 자체 리뷰를 지나고 봇의 확인 카드를 받아야 PR이 된다. 둘 가운데
하나라도 꺼져 있으면 감독은 그 변경을 맡아 작업자 자리와 토큰을 쓰고, PR은 언제나 나가지 않는다. 작성이 켜져 있음은 리뷰의 배정이, 실제 현관은 olive.frontDoor.enabled가 본다.
봇의 게시(frontDoor.publication)는 보지 않는다. 꺼지면 보호 파일과 상관없이 모든 변경이 나가지 않고, 여기서 묶으면 봇만 다시 띄워 게시를 급히 끄는 길에 감독의 재시작이 따라온다.
*/}}
{{- define "olive.author.cardPathsEnv" -}}
{{- if .Values.author.cardPaths -}}
{{- $assign := eq (include "olive.reviewer.assign" .) "true" -}}
{{- if not (and $assign .Values.frontDoor.approval) -}}
{{- fail (printf "author.cardPaths needs reviewer.assign and frontDoor.approval (got %v, %v): a change to a protected file opens a pull request only after the self review and the approval card. Turn author.cardPaths off together with either one" $assign .Values.frontDoor.approval) -}}
{{- end -}}
- name: OLIVE_CARD_PATHS
  value: "on"
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 change-notes(values.yaml author.changeNotesBody). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다.
본체는 author나 publish 없이 받으면 81로 끝난다. publish는 author.bodyTools 위에만 켜지므로(olive.reviewer.bodyTools) 그 값 하나만 본다. 감독의 값(author.changeNotes)이 꺼진
것은 멈추지 않는다. 켤 때는 본체가 먼저, 끌 때는 감독이 먼저라 가운데 단계가 그 모양이다.
*/}}
{{- define "olive.author.changeNotesBody" -}}
{{- if .Values.author.changeNotesBody -}}
{{- if not .Values.author.bodyTools -}}
{{- fail "author.changeNotesBody needs author.bodyTools (the body init exits 81 on change-notes without author or publish). Turn author.changeNotesBody off together with it, author.changeNotes can stay on" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 고친 내용 env(values.yaml author.changeNotes). 받는 값: root. 끔이면 빈 결과다. 본체가 이 칸을 모르면 설명을 받고도 받지 못했다고 답하므로, 변경을 맡기는 본체(author.bodyTools)에
changeNotesBody가 없으면 멈춘다. 새 변경을 맡기지 못하는 본체에는 멈추지 않는다: 여기서 묶으면 bodyTools를 급히 끄는 PR이 감독까지 다시 띄워 도는 작업이 끊긴다. 함정: 끄기 전에 맡긴 변경의
답에는 설명이 그대로 실린다.
*/}}
{{- define "olive.author.changeNotesEnv" -}}
{{- if .Values.author.changeNotes -}}
{{- if and .Values.author.bodyTools (not .Values.author.changeNotesBody) -}}
{{- fail "author.changeNotes with author.bodyTools needs author.changeNotesBody (a body without it says that it did not get the notes it was given). Turn author.changeNotes off, or author.changeNotesBody on" -}}
{{- end -}}
- name: OLIVE_CHANGE_NOTES
  value: "on"
{{- end -}}
{{- end }}

{{/*
스위치 하나로 켜는 실행기 한 줄. 받는 값: root, id(values의 칸 이름), role. targets.yaml에 있으면 그 줄, 없으면 <id>-target.yaml의 줄이다. 하나가 아니면 렌더를 멈춘다.
*/}}
{{- define "olive.switchedTarget" -}}
{{- $role := .role -}}
{{- $file := printf "%s-target.yaml" .id -}}
{{- $rows := list -}}
{{- range (.root.Files.Get "targets.yaml" | fromYaml).targets }}{{ if and (eq (toString .kind) "executor") (eq (toString .role) $role) }}{{ $rows = append $rows . }}{{ end }}{{ end -}}
{{- if not $rows -}}
{{- with (.root.Files.Get $file | fromYaml).target }}{{ $rows = append $rows . }}{{ end -}}
{{- end -}}
{{- if ne (len $rows) 1 -}}
{{- fail (printf "%s.enabled needs exactly one executor target with role %s in targets.yaml or %s, got %d" .id $role $file (len $rows)) -}}
{{- end -}}
{{- if ne (toString (first $rows).role) $role -}}
{{- fail (printf "%s: role must be %s" $file $role) -}}
{{- end -}}
{{- toYaml (first $rows) -}}
{{- end }}
{{- define "olive.authorTarget" -}}{{ include "olive.switchedTarget" (dict "root" . "id" "author" "role" "code_author") }}{{- end }}
{{- define "olive.reviewerTarget" -}}{{ include "olive.switchedTarget" (dict "root" . "id" "reviewer" "role" "pr_review") }}{{- end }}

{{/*
리뷰 실행기(values.yaml reviewer). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 작성이 꺼져 있으면 렌더를 멈춘다: 자체 리뷰가 볼 변경 묶음은 작성만 내고,
원본과 Claude Code를 받는 길도 작성의 출구 프록시다. 공개 PR 리뷰(reviewer.pulls)는 작성의 묶음이 없어도 되지만 그 프록시가 없으면 원본을 받지 못해 같은 조건을 쓴다.
작성과 같은 모델이어도 멈춘다: 만든 모델이 제 변경을 보면 같은 실수를 놓치기 쉽다. 역할 프로그램도 같은 검사를 하지만(ukyi-app/olive src/reviewer/model.ts isSameModel)
제 이미지에 적힌 두 이름만 견줘, 작성 이미지의 판이 다른 것은 여기서만 보인다. 날짜가 붙은 이름(claude-x-20260101)도 같은 모델이다.
*/}}
{{- define "olive.reviewer.enabled" -}}
{{- if .Values.reviewer.enabled -}}
{{- if not .Values.author.enabled -}}
{{- fail "reviewer.enabled needs author.enabled (it reviews only the change bundles of the author executor and leaves through its egress proxy)" -}}
{{- end -}}
{{- $dated := "-[0-9]{8}$" -}}
{{- if eq (regexReplaceAll $dated .Values.reviewer.relay.model "") (regexReplaceAll $dated .Values.author.relay.model "") -}}
{{- fail (printf "reviewer.relay.model (%s) must be a different model from author.relay.model (%s): a model must not review its own change" .Values.reviewer.relay.model .Values.author.relay.model) -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
리뷰 역할의 프로필 원본. 받는 값: root. 경로와 인자는 리뷰 이미지와의 약속이라 값이 아니다(ukyi-app/olive src/reviewer/role.md).
  - argv: 붙인 Claude Code와 작업 폴더. 작업 폴더는 메모리 볼륨인 /tmp 아래여야 한다. 아니면 역할 프로그램이 시작하지 않는다.
  - env: NO_PROXY는 두지 않는다. 있으면 역할 프로그램이 시작하지 않는다.
  - revision: 작성(olive.author.profile)과 같은 이유로 비면 진단의 판이다.
  - credentialEnv: 중계는 그 값을 버리고 자기 자격을 넣는다. 감독은 이 역할에 가짜를 보내야 한다. 함정: 역할을 가르지 않는 감독은 Claude 구독의 진짜
    토큰을 이 이름으로 보낸다. 매니페스트에는 보이지 않아 CI가 잡지 못한다.
  - inputFile: 볼 변경 묶음을 역할의 /tmp에 파일로 놓는다. reviewer.pulls.enabled면 묶음 없는 공개 PR 리뷰도 띄우는 값이다(ukyi-app/olive src/executor/bundle-inbox.md).
    함정: 이 칸이나 값을 모르는 앞 판 실행기는 82로 끝난다. 켜는 PR의 image.digest가 읽는 판이어야 한다.
*/}}
{{- define "olive.reviewer.profile" -}}
{{- $r := .Values.reviewer -}}
{{- $e := .Values.author.egress -}}
{{- $env := dict "OLIVE_REVIEWER_AUTH" "subscription" "OLIVE_MODEL_RELAY_URL" (printf "http://%s:%d" $r.relay.clusterIP (int $r.relay.port)) "HTTPS_PROXY" (printf "http://%s:%d" $e.clusterIP (int $e.port)) -}}
{{- toYaml (dict "revision" ($r.profileRevision | default .Values.diagnosis.profileRevision) "program" "/opt/olive/olive-reviewer" "argv" (list (printf "%s/claude" (include "olive.author.claudeDir" .)) "/tmp/review") "cwd" "/tmp" "env" $env "credentialEnv" "OLIVE_REVIEWER_TOKEN" "stdin" "brief" "inputFile" (ternary "bundle_or_pull_request" "bundle" (eq (include "olive.reviewer.pulls" .) "true"))) -}}
{{- end }}

{{/*
리뷰의 스위치 셋. 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿이 배정 둘을 늘 부르므로 맞지 않는 조합은 여기서 멈춘다.
  - olive.reviewer.assign(reviewer.assign): 감독이 자체 리뷰를 배정한다.
  - olive.reviewer.pulls(reviewer.pulls.enabled): 실행기가 공개 PR 리뷰의 시작을 받는다(프로필의 inputFile).
  - olive.reviewer.pullsAssign(reviewer.pulls.assign): 감독이 공개 PR 리뷰를 배정한다. 받지 않는 실행기에 맡기면 부탁마다 리뷰 없이 닫힌다.
*/}}
{{- define "olive.reviewer.assign" -}}
{{- if .Values.reviewer.assign -}}
{{- if not (include "olive.reviewer.enabled" .) -}}
{{- fail "reviewer.assign needs reviewer.enabled (the supervisor exits 91 without the reviewer target)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}
{{- define "olive.reviewer.pulls" -}}
{{- if .Values.reviewer.pulls.enabled -}}
{{- if not (include "olive.reviewer.enabled" .) -}}
{{- fail "reviewer.pulls.enabled needs reviewer.enabled (it is a field of the reviewer executor profile)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}
{{- define "olive.reviewer.pullsAssign" -}}
{{- $pulls := include "olive.reviewer.pulls" . -}}
{{- if .Values.reviewer.pulls.assign -}}
{{- if not $pulls -}}
{{- fail "reviewer.pulls.assign needs reviewer.pulls.enabled (the executor would close every pull request review without running it)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 리뷰 env(values.yaml reviewer.limits, reviewer.pulls.limits). 받는 값: root. 배정마다 둘이고, 끈 배정의 이름은 싣지 않는다. 감독은 하나만 있거나 아래가 어긋나면
91로 끝난다(ukyi-app/olive src/supervisor/runtime/review-assign.ts, pull-assign.ts). 그때 대화까지 멈추므로 렌더에서 먼저 멈춘다.
  - 대상: 감독은 대상 표에서 id reviewer를 글자로 찾는다.
  - 기한은 1200000보다 길고 예산은 100000 이상이다. 꼴(1~9자리 양의 정수)은 values.schema.json이 본다.
  - 작성과 진단이 켜져 있음은 olive.reviewer.enabled와 olive.author.enabled가, 리뷰의 기대 프로필이 진단과 같음은 olive.diagnosis.supervisorEnv가 본다.
함정: 숫자는 olive.diagnosis.supervisorEnv와 같은 이유로 int64와 %d로 적는다.
*/}}
{{- define "olive.reviewer.supervisorEnv" -}}
{{- $on := list -}}
{{- if include "olive.reviewer.assign" . -}}
{{- $on = append $on (dict "env" "OLIVE_REVIEW" "at" "reviewer" "cluster" "reviewerRunTokens" "limits" .Values.reviewer.limits) -}}
{{- end -}}
{{- if include "olive.reviewer.pullsAssign" . -}}
{{- $on = append $on (dict "env" "OLIVE_PULL_REVIEW" "at" "reviewer.pulls" "cluster" "pullReviewRunTokens" "limits" .Values.reviewer.pulls.limits) -}}
{{- end -}}
{{- if $on -}}
{{- $t := include "olive.reviewerTarget" . | fromYaml -}}
{{- if ne (toString $t.id) "reviewer" -}}
{{- fail (printf "reviewer.assign and reviewer.pulls.assign need the target id reviewer, got %s (the supervisor exits 91)" (toString $t.id)) -}}
{{- end -}}
{{- end -}}
{{- $lines := list -}}
{{- range $on -}}
{{- $deadline := required (printf "%s.limits.assignDeadlineMs is required when %s.assign is true (milliseconds from assignment to the run deadline)" .at .at) .limits.assignDeadlineMs -}}
{{- $tokens := required (printf "%s.limits.runTokens is required when %s.assign is true (token budget of one review; an administrator decides it in cluster.olive.%s)" .at .at .cluster) .limits.runTokens -}}
{{- if le (int64 $deadline) 1200000 -}}
{{- fail (printf "%s.limits.assignDeadlineMs must be greater than 1200000 (the step limits of the reviewer program; the supervisor exits 91)" .at) -}}
{{- end -}}
{{- if lt (int64 $tokens) 100000 -}}
{{- fail (printf "%s.limits.runTokens must be at least 100000 (the supervisor exits 91)" .at) -}}
{{- end -}}
{{- $lines = concat $lines (list (dict "name" (printf "%s_ASSIGN_DEADLINE_MS" .env) "value" (printf "%d" (int64 $deadline))) (dict "name" (printf "%s_RUN_TOKENS" .env) "value" (printf "%d" (int64 $tokens)))) -}}
{{- end -}}
{{- with $lines }}{{ toYaml . }}{{ end -}}
{{- end }}

{{/*
본체에게 리뷰의 도구를 주는 인자 둘(본체 init). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 멈추는 까닭과 감독 템플릿도 부르는 까닭은
olive.author.bodyTools와 같다. 초안 PR과 PR의 두 커밋은 실제 현관에만 부탁할 수 있어 frontDoor.live도 본다.
  - olive.reviewer.bodyTools(reviewer.bodyTools): 다섯째 인자를 author 대신 publish로 준다. publish는 author의 일을 포함하므로 author.bodyTools 위에만 켠다.
  - olive.reviewer.pullsBodyTools(reviewer.pulls.bodyTools): 인자 pull-review.
*/}}
{{- define "olive.reviewer.bodyTools" -}}
{{- if .Values.reviewer.bodyTools -}}
{{- if not .Values.reviewer.assign -}}
{{- fail "reviewer.bodyTools needs reviewer.assign (a body that offers reviews and draft pull requests is always refused by a supervisor without it)" -}}
{{- end -}}
{{- if not (include "olive.author.bodyTools" .) -}}
{{- fail "reviewer.bodyTools needs author.bodyTools (publish replaces the author argument of the body init)" -}}
{{- end -}}
{{- if not .Values.frontDoor.live -}}
{{- fail "reviewer.bodyTools needs frontDoor.live (only the live front door opens draft pull requests)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}
{{- define "olive.reviewer.pullsBodyTools" -}}
{{- if .Values.reviewer.pulls.bodyTools -}}
{{- if not .Values.reviewer.pulls.assign -}}
{{- fail "reviewer.pulls.bodyTools needs reviewer.pulls.assign (a body that offers pull request reviews is always refused by a supervisor without it)" -}}
{{- end -}}
{{- if not .Values.session.enabled -}}
{{- fail "reviewer.pulls.bodyTools needs session.enabled (it is an argument of the body init in the session pod)" -}}
{{- end -}}
{{- if not .Values.frontDoor.live -}}
{{- fail "reviewer.pulls.bodyTools needs frontDoor.live (only the live front door reads the commits of a pull request and posts the review)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
작성 역할의 프로필 원본(roleProfiles.<역할>과 같은 꼴에 stdin·artifact). 받는 값: root. 경로와 인자는 작성 이미지와 아래 마운트의 약속이라
값이 아니다(ukyi-app/olive src/author/author.md).
  - argv: 붙인 Claude Code, 작업 볼륨, 대리의 링크 폴더.
  - env: 주소 둘은 중계와 출구 프록시의 값에서 만든다. NO_PROXY는 두지 않는다: 중계 하나만 직접 부르고 나머지는 모두 프록시를 지난다.
    OLIVE_AUTHOR_STOP_TOKENS(limits.stopTokens)와 OLIVE_AUTHOR_GIT_NOTES(gitNotes)는 기본값이면 두지 않는다. 두면 뜻이 같아도 프로필의 글이 달라져 실행기가 다시 뜬다.
    숫자를 int64와 %d로 적는 이유는 olive.diagnosis.supervisorEnv와 같다. 작성 프로그램은 십진 정수가 아닌 글을 설정 오류로 거절해 모든 부탁이 실패한다.
  - revision: 비면 진단의 판이다. 감독은 기대 판을 하나만 쓰고, 시험 클러스터는 진단의 판을 따로 덮는다.
  - credentialEnv: 감독이 실행마다 주는 값의 이름이다. 중계는 그 값을 버리고 자기 자격을 넣으므로 감독은 이 역할에 가짜 값을 보내야 한다.
    함정: 역할을 가르지 않는 감독은 진단과 같은 진짜 구독 토큰을 보내, 도구가 도는 컨테이너의 환경에 남긴다. 매니페스트에는 보이지 않아 CI가 잡지
    못한다. 켜는 PR의 image.digest는 이 역할에 가짜 값을 보내는 판이어야 한다(ukyi-app/olive src/supervisor/dispatch/credential-send.ts).
  - artifact: 변경 묶음을 감독으로 나른다. 함정: 이 칸을 모르는 앞 판 실행기는 82로 끝난다. 켜는 PR의 image.digest가 이 칸을 읽는 판이어야 한다.
*/}}
{{- define "olive.author.profile" -}}
{{- $a := .Values.author -}}
{{- $revision := $a.profileRevision | default .Values.diagnosis.profileRevision -}}
{{- $env := dict "OLIVE_AUTHOR_AUTH" "subscription" "OLIVE_MODEL_RELAY_URL" (printf "http://%s:%d" $a.relay.clusterIP (int $a.relay.port)) "HTTPS_PROXY" (printf "http://%s:%d" $a.egress.clusterIP (int $a.egress.port)) -}}
{{- with $a.limits.stopTokens }}{{ $_ := set $env "OLIVE_AUTHOR_STOP_TOKENS" (printf "%d" (int64 .)) }}{{ end -}}
{{- if not $a.gitNotes }}{{ $_ := set $env "OLIVE_AUTHOR_GIT_NOTES" "off" }}{{ end -}}
{{- $argv := list (printf "%s/claude" (include "olive.author.claudeDir" .)) (include "olive.author.workDir" .) (include "olive.agentLinkDir" .) -}}
{{- toYaml (dict "revision" $revision "program" "/opt/olive/olive-author" "argv" $argv "cwd" "/tmp" "env" $env "credentialEnv" "CLAUDE_CODE_OAUTH_TOKEN" "stdin" "brief" "artifact" "bytes") -}}
{{- end }}
{{- define "olive.author.claudeDir" -}}/opt/claude{{- end }}
{{- define "olive.author.workDir" -}}/work{{- end }}

{{/*
작성 실행기의 출구 프록시(templates/author-egress.yaml)의 이름·라벨과, 작성·리뷰·읽기 역할의 모델 중계(templates/model-relays.yaml)의 이름·라벨. 이름은 값이 아니다.
olive.modelRelay.*가 받는 값은 실행기 id다. path만 id와 relay(값의 relay 칸)를 받고, 결과는 계정 하나의 폴더다.
*/}}
{{- define "olive.authorEgress.namespace" -}}olive-author-egress{{- end }}
{{- define "olive.authorEgress.name" -}}author-egress{{- end }}
{{- define "olive.authorEgress.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: author-egress
{{- end }}
{{- define "olive.authorEgress.releasePath" -}}/claude-code-releases/{{ .Values.author.fetch.claude.version }}/linux-x64/claude{{- end }}
{{- define "olive.authorEgress.releaseURL" -}}
{{- $e := .Values.author.egress -}}
http://{{ $e.clusterIP }}:{{ $e.releasePort }}{{ include "olive.authorEgress.releasePath" . }}
{{- end }}
{{- define "olive.authorEgress.envoy" -}}
{{- $e := .Values.author.egress -}}
{{- $release := dict "port" $e.releasePort "host" "downloads.claude.ai" "path" (include "olive.authorEgress.releasePath" .) -}}
{{- include "olive.egress.envoy" (dict "client" "작성" "port" $e.port "names" $e.allowedDomains "release" $release) -}}
{{- end }}
{{- define "olive.modelRelay.namespace" -}}olive-{{ . }}-relay{{- end }}
{{- define "olive.modelRelay.name" -}}{{ . }}-relay{{- end }}
{{- define "olive.modelRelay.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: {{ . }}-relay
{{- end }}
{{- define "olive.modelRelay.secret" -}}{{ . }}-relay-credential{{- end }}
{{- define "olive.modelRelay.store" -}}infisical-olive-{{ . }}-relay{{- end }}
{{- define "olive.modelRelay.path" -}}
/bot-accounts/{{ required (printf "%s.relay.account is required when %s.enabled is true (account alias under Infisical /bot-accounts/<name> whose subscription token the relay holds)" .id .id) .relay.account }}
{{- end }}

{{/*
작성 실행기 파드의 출력 차단 init. 받는 값: root. platform/sandbox/templates/_helpers.tpl sandbox.egressFirewall과 같은 규칙이고 여는 주소만 다르다
(차트가 달라 helper를 함께 쓰지 못한다. CI olive-author가 규칙 글을 표와 견준다). NetworkPolicy만으로 모자란 이유는
templates/networkpolicy-executors.yaml의 함정이다: 노드 로컬 경로를 막지 못하고 새 파드 규칙이 수 초 늦다.
맨 앞 init이어야 한다. 규칙을 못 걸면 여기서 실패해 파드가 뜨지 않는다. 파드 전체 재시작(94)에 다시 돌아도 정책 DROP을 먼저 걸고 비우므로 열리는 틈이 없다.
목적지는 DNAT 전 주소(ClusterIP)다. 컨테이너 둘이 네트워크를 함께 써서 어느 컨테이너의 연결인지는 가르지 못한다.
*/}}
{{- define "olive.author.firewall" -}}
{{- $v := .Values -}}
- name: egress-firewall
  image: {{ include "olive.session.fetchImage" . }}
  command: ["/bin/sh", "-euc"]
  args:
    - |
      for t in iptables ip6tables; do
        "$t" -P OUTPUT DROP
        "$t" -F OUTPUT
        "$t" -A OUTPUT -o lo -j ACCEPT
        "$t" -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
      done
      for a in $ALLOW; do
        iptables -A OUTPUT -d "${a%:*}/32" -p tcp --dport "${a#*:}" -m conntrack --ctstate NEW -j ACCEPT
      done
      # REJECT: DNS·직접 연결 시도가 시간 초과까지 매달리지 않고 바로 실패한다. 정책 DROP은 그 뒤의 그물이다.
      iptables -A OUTPUT -j REJECT
      ip6tables -A OUTPUT -j REJECT
      iptables -S OUTPUT
      ip6tables -S OUTPUT
  env:
    # 차례로 감독, 출구 프록시의 터널 문과 배포본 문, 모델 중계.
    - name: ALLOW
      value: {{ printf "%s:%d %s:%d %s:%d %s:%d" $v.supervisor.clusterIP (int $v.supervisor.port) $v.author.egress.clusterIP (int $v.author.egress.port) $v.author.egress.clusterIP (int $v.author.egress.releasePort) $v.author.relay.clusterIP (int $v.author.relay.port) | quote }}
  securityContext:
    # netfilter 규칙은 root와 NET_ADMIN이 필요하다. hostUsers: false라 노드의 root가 아니고, 이 권한은 이 컨테이너에만 있다.
    runAsUser: 0
    runAsGroup: 0
    runAsNonRoot: false
    allowPrivilegeEscalation: false
    readOnlyRootFilesystem: true
    capabilities:
      drop: ["ALL"]
      add: ["NET_ADMIN"]
  # olive-limits가 limits.cpu를 세므로 cpu 상한이 없으면 파드가 거부된다.
  resources:
    requests:
      cpu: 5m
      memory: 16Mi
    limits:
      cpu: 100m
      memory: 64Mi
  volumeMounts:
    # iptables의 잠금 파일(/run/xtables.lock) 자리.
    - name: firewall-run
      mountPath: /run
    - name: role-shm
      mountPath: /dev/shm
      readOnly: true
    - name: role-mqueue
      mountPath: /dev/mqueue
      readOnly: true
{{- end }}

{{/*
격리 읽기 역할의 실제 모양(values.yaml reader). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 출구 프록시, 모델 중계, 읽기 ns의 egress, fetch init,
역할 이미지와 프로필이 모두 이 결과 하나로 갈린다. 감독의 읽기 env만 olive.reader.assign이 따로 가른다. 켬인데 아래가 맞지 않으면 렌더를 멈춘다. 나머지 빈 값은 그 값을 쓰는 자리의 required가 멈춘다.
  - diagnosis.enabled: 감독은 진단이 이은 작업자 도구 위에만 읽기를 더하고, 진단 없이 읽기의 env를 받으면 91로 끝난다.
  - 읽기 실행기가 workerExecutors로 켜져 있음: 꺼져 있으면 쓸 파드 없이 프록시와 중계만 뜬다.
  - 두 문의 포트가 다름: 같으면 Envoy가 뜨지 못한다.
*/}}
{{- define "olive.reader.enabled" -}}
{{- $r := .Values.reader -}}
{{- if $r.enabled -}}
{{- if not .Values.diagnosis.enabled -}}
{{- fail "reader.enabled needs diagnosis.enabled (the supervisor adds isolated reading only on top of the diagnosis tools and exits 91 without them)" -}}
{{- end -}}
{{- $on := false -}}
{{- range (include "olive.targets" . | fromYaml).items }}{{ if eq (toString .role) "isolated_reader" }}{{ $on = true }}{{ end }}{{ end -}}
{{- if not $on -}}
{{- fail "reader.enabled needs the executor reader in workerExecutors.enabled (without it only the egress proxy and the model relay would run)" -}}
{{- end -}}
{{- if eq (int $r.egress.port) (int $r.egress.releasePort) -}}
{{- fail "reader.egress.port and reader.egress.releasePort must differ (two listeners of one Envoy)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/* 읽기 역할을 맡은 실행기 한 줄. 받는 값: root. 감독은 대상 표에서 id reader를 글자로 찾는다. 프록시와 중계의 ingress가 이 줄의 파드만 받는다. */}}
{{- define "olive.readerTarget" -}}
{{- $rows := list -}}
{{- range (include "olive.targets" . | fromYaml).items }}{{ if eq (toString .role) "isolated_reader" }}{{ $rows = append $rows . }}{{ end }}{{ end -}}
{{- if or (ne (len $rows) 1) (ne (toString (first $rows).id) "reader") -}}
{{- fail (printf "targets.yaml: reader.enabled needs exactly one executor target with role isolated_reader and id reader, got %s (the supervisor exits 91)" (toJson $rows)) -}}
{{- end -}}
{{- toYaml (first $rows) -}}
{{- end }}

{{/*
감독이 읽기를 배정하는지(values.yaml reader.assign). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿이 늘 부르므로 맞지 않는 조합은 여기서 멈춘다.
*/}}
{{- define "olive.reader.assign" -}}
{{- if .Values.reader.assign -}}
{{- if not (include "olive.reader.enabled" .) -}}
{{- fail "reader.assign needs reader.enabled (the supervisor would accept isolated reads that no executor can run)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 읽기 env 둘(values.yaml reader.limits). 받는 값: root. 배정(reader.assign)이 끔이면 빈 결과다. 감독은 하나만 있거나 기한이 7분보다 짧으면 91로 끝난다
(ukyi-app/olive src/supervisor/runtime/reader-assign.ts). 그때 대화까지 멈추므로 렌더에서 먼저 멈춘다. 읽기의 기대 프로필이 진단과 같음은
olive.diagnosis.supervisorEnv가 본다. 함정: 숫자는 그 helper와 같은 이유로 int64와 %d로 적는다.
*/}}
{{- define "olive.reader.supervisorEnv" -}}
{{- if include "olive.reader.assign" . -}}
{{- $l := .Values.reader.limits -}}
{{- $_ := include "olive.readerTarget" . -}}
{{- $deadline := required "reader.limits.assignDeadlineMs is required when reader.assign is true (milliseconds from assignment to the run deadline)" $l.assignDeadlineMs -}}
{{- $tokens := required "reader.limits.runTokens is required when reader.assign is true (token budget of one isolated read; an administrator decides it in cluster.olive.readerRunTokens)" $l.runTokens -}}
{{- if lt (int64 $deadline) 420000 -}}
{{- fail "reader.limits.assignDeadlineMs must be at least 420000 (the supervisor exits 91)" -}}
{{- end -}}
{{- if lt (int64 $tokens) 200000 -}}
{{- fail "reader.limits.runTokens must be at least 200000 (the fixed cap of the reader program; the supervisor exits 91)" -}}
{{- end -}}
- name: OLIVE_READER_ASSIGN_DEADLINE_MS
  value: {{ printf "%d" (int64 $deadline) | quote }}
- name: OLIVE_READER_RUN_TOKENS
  value: {{ printf "%d" (int64 $tokens) | quote }}
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 reading(values.yaml reader.bodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 멈추는 까닭과 감독 템플릿도 부르는
까닭은 olive.author.bodyTools와 같다.
*/}}
{{- define "olive.reader.bodyTools" -}}
{{- if .Values.reader.bodyTools -}}
{{- if not .Values.reader.assign -}}
{{- fail "reader.bodyTools needs reader.assign (a body that offers isolated reading is always refused by a supervisor without it)" -}}
{{- end -}}
{{- if not .Values.session.enabled -}}
{{- fail "reader.bodyTools needs session.enabled (it is an argument of the body init in the session pod)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 진단 메모와 지난 일 찾기 env(values.yaml memo.keep·search). 받는 값: root. 둘 다 끔이면 빈 결과다. 진단이나 세션 대상 없이 보관만 켜면 새로 담을 것이 없으므로 멈춘다
(진단은 본체의 세션만 맡긴다). 남은 메모를 지우는 purge는 진단이 꺼져 있어도 낸다. 담기와 지우기는 감독이 복원을 마친 뒤에만 돌고 복원의 첫 단계가 현관의 답을
기다리므로, 실제 현관과 시험 현관 대역이 모두 없으면 멈춘다(감독은 오류 없이 뜬 채 둘 다 하지 않는다). 찾기는 감독이 세션 대상과 실제 현관이 모두 있을 때만 이어 주므로(없으면 오류 없이 지나친다) 둘 다 본다.
*/}}
{{- define "olive.memo.supervisorEnv" -}}
{{- $m := .Values.memo -}}
{{- if and (eq $m.keep "on") (not .Values.diagnosis.enabled) -}}
{{- fail "memo.keep on needs diagnosis.enabled (only finished diagnoses leave memos; use purge to delete the remaining ones)" -}}
{{- end -}}
{{- if and (eq $m.keep "on") (not .Values.session.supervisorTarget) -}}
{{- fail "memo.keep on needs session.supervisorTarget (only the main session asks for diagnoses, so nothing new would be kept)" -}}
{{- end -}}
{{- if and (ne $m.keep "off") (not (or .Values.frontDoor.live .Values.supervisor.test.frontDoor)) -}}
{{- fail (printf "memo.keep %s needs frontDoor.live or supervisor.test.frontDoor (without a front door the supervisor never finishes its restore, so it neither keeps nor deletes memos)" $m.keep) -}}
{{- end -}}
{{- if and $m.search (not (and .Values.session.supervisorTarget .Values.frontDoor.live)) -}}
{{- fail "memo.search needs session.supervisorTarget and frontDoor.live (without either one the supervisor starts but never links the tool)" -}}
{{- end -}}
{{- $lines := list -}}
{{- if ne $m.keep "off" }}{{ $lines = append $lines (dict "name" "OLIVE_MEMO_KEEP" "value" $m.keep) }}{{ end -}}
{{- if $m.search }}{{ $lines = append $lines (dict "name" "OLIVE_SEARCH_MEMORY" "value" "on") }}{{ end -}}
{{- with $lines }}{{ toYaml . }}{{ end -}}
{{- end }}

{{/*
감독의 지식 글 찾기 env(values.yaml knowledge.search). 받는 값: root. 끔이면 빈 결과다. 감독은 지난 일 찾기 없이 켜면 91로 끝나고, 봇의 조회가 꺼져 있으면 오류 없이 뜬 채 물을 때마다
읽지 못했다고 답한다. 현관은 둘이 저마다 기대므로 여기서 보지 않는다.
*/}}
{{- define "olive.knowledge.supervisorEnv" -}}
{{- if .Values.knowledge.search -}}
{{- if not (and .Values.memo.search .Values.frontDoor.knowledgeLookup) -}}
{{- fail (printf "knowledge.search needs memo.search and frontDoor.knowledgeLookup (got %v, %v): the supervisor exits 91 without the first, and every knowledge search fails without the second. Turn knowledge.search off together with either one" .Values.memo.search .Values.frontDoor.knowledgeLookup) -}}
{{- end -}}
- name: OLIVE_KNOWLEDGE
  value: "on"
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 search-memory(values.yaml memo.bodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 멈추는 까닭과 감독 템플릿도 부르는
까닭은 olive.author.bodyTools와 같다.
*/}}
{{- define "olive.memo.bodyTools" -}}
{{- if .Values.memo.bodyTools -}}
{{- if not .Values.memo.search -}}
{{- fail "memo.bodyTools needs memo.search (a body that offers past diagnoses is always refused by a supervisor without it)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 memos(values.yaml memo.recallBodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다.
본체는 지난 일 찾기의 인자 없이 받으면 81로 끝난다. 감독이 메모를 보관하지 않으면(keep이 "off"나 "purge") 본체가 메모를 찾을 때마다 거절당한다. 보관만 켠 것은 멈추지 않는다. 켜는
차례의 가운데 단계가 그 모양이다.
*/}}
{{- define "olive.memo.recallBodyTools" -}}
{{- if .Values.memo.recallBodyTools -}}
{{- if not (and .Values.memo.bodyTools (eq .Values.memo.keep "on")) -}}
{{- fail (printf "memo.recallBodyTools needs memo.bodyTools and memo.keep on (got %v, %s): the body init exits 81 without the first, and every memo search is refused without the second. Turn memo.recallBodyTools off together with either one" .Values.memo.bodyTools .Values.memo.keep) -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 knowledge(values.yaml knowledge.bodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다.
본체는 지난 일 찾기의 인자 없이 받으면 81로 끝난다. 감독의 지식 글 찾기가 꺼져 있으면 본체가 찾을 때마다 거절당한다. 감독만 켠 것(knowledge.search)은 멈추지 않는다. 켜는 차례의 가운데
단계가 그 모양이다.
*/}}
{{- define "olive.knowledge.bodyTools" -}}
{{- if .Values.knowledge.bodyTools -}}
{{- if not (and .Values.memo.bodyTools .Values.knowledge.search) -}}
{{- fail (printf "knowledge.bodyTools needs memo.bodyTools and knowledge.search (got %v, %v): the body init exits 81 without the first, and every knowledge search is refused without the second. Turn knowledge.bodyTools, remember.bodyTools and learn.bodyTools off together with either one" .Values.memo.bodyTools .Values.knowledge.search) -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 remember(values.yaml remember.bodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다.
본체는 지식 글 찾기의 인자(knowledge) 없이 받으면 81로 끝난다. 그 인자의 전제는 olive.knowledge.bodyTools가 본다. 봇의 스위치(frontDoor.remember)가 꺼진 것은 멈추지
않는다. 봇만 급히 끄는 단계가 그 모양이다.
*/}}
{{- define "olive.remember.bodyTools" -}}
{{- if .Values.remember.bodyTools -}}
{{- if not .Values.knowledge.bodyTools -}}
{{- fail "remember.bodyTools needs knowledge.bodyTools (the body init exits 81 without it). Turn remember.bodyTools off together with it" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
감독의 배우기 env(values.yaml learn.keep). 받는 값: root. 끔이면 빈 결과다. 감독은 지식 글 찾기 없이 켜면 91로 끝난다.
*/}}
{{- define "olive.learn.supervisorEnv" -}}
{{- if .Values.learn.keep -}}
{{- if not .Values.knowledge.search -}}
{{- fail "learn.keep needs knowledge.search (the supervisor exits 91 without it). To turn knowledge.search off, turn learn.keep, learn.bodyTools, frontDoor.learn and frontDoor.learnPull off with it" -}}
{{- end -}}
- name: OLIVE_LEARN
  value: "on"
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 learn(values.yaml learn.bodyTools). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다.
본체는 지식 글 찾기의 인자(knowledge) 없이 받으면 81로 끝난다. 감독의 배우기가 꺼져 있으면 본체가 저장하지 못할 것을 저장한다고 답한다. 감독만 켠 것(learn.keep)은 멈추지 않는다. 켜는
차례의 가운데 단계가 그 모양이다. 봇의 스위치(frontDoor.learn)가 꺼진 것도 멈추지 않는다.
*/}}
{{- define "olive.learn.bodyTools" -}}
{{- if .Values.learn.bodyTools -}}
{{- if not (and .Values.learn.keep .Values.knowledge.bodyTools) -}}
{{- fail (printf "learn.bodyTools needs learn.keep and knowledge.bodyTools (got %v, %v): the body promises to save what the supervisor never saves without the first, and the body init exits 81 without the second. Turn learn.bodyTools off together with either one" .Values.learn.keep .Values.knowledge.bodyTools) -}}
{{- end -}}
{{- if .Values.remember.bodyTools -}}
{{- fail "learn.bodyTools cannot be combined with remember.bodyTools: one tells the body that it saves what it hears, the other that it does not. Turn remember.bodyTools off" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
지워 달라는 말에 하는 답을 정하는 본체 init의 인자(values.yaml forget.bodyTools·ask). 받는 값: root. bodyTools만 켜면 "forget", ask까지 켜면 "ask-forget", 끔이면 빈 결과다.
본체는 둘 가운데 하나만 받고 함께 받으면 81로 끝난다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다. 본체는 다른 인자 없이도 이 인자를 받는다.
봇의 스위치(frontDoor.forget·eraseAsk)가 꺼진 것은 멈추지 않는다. 봇만 급히 끄는 단계가 그 모양이다.
*/}}
{{- define "olive.forget.bodyTools" -}}
{{- if and .Values.forget.ask (not .Values.forget.bodyTools) -}}
{{- fail "forget.ask needs forget.bodyTools (it turns the body init argument forget into ask-forget, and without forget.bodyTools there is no argument to turn). To turn forget.bodyTools off, turn forget.ask off with it" -}}
{{- end -}}
{{- if .Values.forget.bodyTools -}}
{{- if not .Values.session.enabled -}}
{{- fail "forget.bodyTools needs session.enabled (it is an argument of the body init in the session pod)" -}}
{{- end -}}
{{- ternary "ask-forget" "forget" .Values.forget.ask -}}
{{- end -}}
{{- end }}

{{/*
감독의 시작 알림 env(values.yaml replyStart.send). 받는 값: root. 끔이면 빈 결과다. 감독은 세션 대상과 실제 현관이 모두 있을 때만 답 도구를 잇고, 없어도 켰다고
기록하므로 둘 다 본다.
*/}}
{{- define "olive.replyStart.supervisorEnv" -}}
{{- if .Values.replyStart.send -}}
{{- if not (and .Values.session.supervisorTarget .Values.frontDoor.live) -}}
{{- fail "replyStart.send needs session.supervisorTarget and frontDoor.live (without either one the supervisor logs mode=on but never links the reply tool)" -}}
{{- end -}}
- name: OLIVE_REPLY_START
  value: "on"
{{- end -}}
{{- end }}

{{/*
본체 init의 인자 reply-start(values.yaml replyStart.body). 받는 값: root. 켬이면 "true", 끔이면 빈 결과다. 감독 템플릿도 부르는 까닭은 olive.author.bodyTools와 같다.
replyStart.send가 꺼져 있어도 멈추지 않는다. 그 감독은 본체가 적은 목적을 보지 않고 answer로 내므로 거절이 없고, 끌 때 감독만 먼저 끄는 단계가 이 조합이다.
*/}}
{{- define "olive.replyStart.body" -}}
{{- if .Values.replyStart.body -}}
{{- if not .Values.session.enabled -}}
{{- fail "replyStart.body needs session.enabled (it is an argument of the body init in the session pod)" -}}
{{- end -}}
true
{{- end -}}
{{- end }}

{{/*
읽기 역할의 프로필 원본(roleProfiles.<역할>과 같은 꼴에 stdin). 받는 값: root. 경로와 인자는 읽기 이미지와 fetch 마운트의 약속이라 값이 아니다
(ukyi-app/olive src/reader/role.md).
  - argv: 붙인 Claude Code와 작업 폴더. 작업 폴더는 역할 프로그램이 새로 만든다. 미리 만들어 두면 거절한다.
  - env: 주소 둘은 중계와 출구 프록시의 값에서 만든다. 함정: NO_PROXY는 빈 값으로도 두지 않는다. 있으면 역할 프로그램이 130으로 끝난다.
  - revision: 비면 진단의 판이다. 까닭은 olive.author.profile과 같다.
  - credentialEnv: 감독이 실행마다 주는 값의 이름이다. 이 역할에는 가짜 값이 오고, 중계가 그 값을 버리고 자기 자격을 넣는다. 함정: 감독이 가짜 값을
    보내는지는 매니페스트에 보이지 않는다. 켜는 PR의 image.digest는 읽기를 배정하는 판이어야 한다(ukyi-app/olive src/supervisor/roles/policy.ts).
*/}}
{{- define "olive.reader.profile" -}}
{{- $r := .Values.reader -}}
{{- $env := dict "OLIVE_READER_AUTH" "subscription" "OLIVE_MODEL_RELAY_URL" (printf "http://%s:%d" $r.relay.clusterIP (int $r.relay.port)) "HTTPS_PROXY" (printf "http://%s:%d" $r.egress.clusterIP (int $r.egress.port)) -}}
{{- toYaml (dict "revision" ($r.profileRevision | default .Values.diagnosis.profileRevision) "program" "/opt/olive/olive-reader" "argv" (list "/opt/claude/claude" "/tmp/reader") "cwd" "/tmp" "env" $env "credentialEnv" "CLAUDE_CODE_OAUTH_TOKEN" "stdin" "brief") -}}
{{- end }}

{{/* 읽기 전용 출구 프록시(values.yaml reader.egress, templates/reader-egress.yaml)의 이름·라벨과 배포본 문. 이름은 값이 아니다. */}}
{{- define "olive.readerEgress.namespace" -}}olive-reader-egress{{- end }}
{{- define "olive.readerEgress.name" -}}reader-egress{{- end }}
{{- define "olive.readerEgress.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: reader-egress
{{- end }}
{{- define "olive.readerEgress.releasePath" -}}/claude-code-releases/{{ .Values.reader.fetch.claude.version }}/linux-x64/claude{{- end }}
{{- define "olive.readerEgress.releaseURL" -}}
{{- $e := .Values.reader.egress -}}
http://{{ $e.clusterIP }}:{{ $e.releasePort }}{{ include "olive.readerEgress.releasePath" . }}
{{- end }}
{{- define "olive.readerEgress.envoy" -}}
{{- $e := .Values.reader.egress -}}
{{- $release := dict "port" $e.releasePort "host" "downloads.claude.ai" "path" (include "olive.readerEgress.releasePath" .) -}}
{{- include "olive.egress.envoy" (dict "client" "읽기" "port" $e.port "names" $e.allowedDomains "release" $release) -}}
{{- end }}

{{/* 역할 컨테이너의 resources. 받는 값: root, target(실행기 한 줄). 파드와 ResourceQuota가 같은 값을 쓴다. */}}
{{- define "olive.executorRoleResources" -}}
{{- if and (eq .target.role "diagnosis") (include "olive.diagnosis.enabled" .root) -}}
{{ toYaml .root.Values.diagnosis.resources }}
{{- else -}}
{{ toYaml (index .root.Values.executors .target.id).role.resources }}
{{- end -}}
{{- end }}

{{/*
진단 전용 출구 프록시(values.yaml diagnosis.egress, templates/diagnosis-egress.yaml)의 이름·라벨과 배포본 문. 이름은 값이 아니다. component는
targets.yaml kind와도 세션 프록시와도 겹치지 않는다. 배포본의 경로는 판 하나에서 만들어 다른 꼴(musl, latest)을 적을 자리가 없다.
*/}}
{{- define "olive.diagnosisEgress.namespace" -}}olive-diagnosis-egress{{- end }}
{{- define "olive.diagnosisEgress.name" -}}diagnosis-egress{{- end }}
{{- define "olive.diagnosisEgress.labels" -}}
app.kubernetes.io/name: olive
app.kubernetes.io/component: diagnosis-egress
{{- end }}
{{- define "olive.diagnosisEgress.releasePath" -}}/claude-code-releases/{{ .Values.diagnosis.fetch.claude.version }}/linux-x64/claude{{- end }}
{{- define "olive.diagnosisEgress.releaseURL" -}}
{{- $e := .Values.diagnosis.egress -}}
http://{{ $e.clusterIP }}:{{ $e.releasePort }}{{ include "olive.diagnosisEgress.releasePath" . }}
{{- end }}
{{- define "olive.diagnosisEgress.envoy" -}}
{{- $e := .Values.diagnosis.egress -}}
{{- $release := dict "port" $e.releasePort "host" "downloads.claude.ai" "path" (include "olive.diagnosisEgress.releasePath" .) -}}
{{- include "olive.egress.envoy" (dict "client" "진단" "port" $e.port "names" $e.allowedDomains "release" $release) -}}
{{- end }}
