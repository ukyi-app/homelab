{{/*
이 차트가 만드는 실행 대상(targets.yaml에서 declaredBy가 platform/olive인 줄). 결과는 {"items": [...]} YAML이고 부르는 쪽이
fromYaml로 받는다. 모양이 틀리면 여기서 렌더를 멈춘다. CLI·CI가 같은 파일을 읽으므로 차트만 몰래 다른 모양을 받지 않게 한다.
*/}}
{{- define "olive.targets" -}}
{{- $doc := .Files.Get "targets.yaml" | fromYaml -}}
{{- if or (not $doc) (hasKey $doc "Error") -}}
{{- fail "platform/olive/targets.yaml is missing or not valid YAML" -}}
{{- end -}}
{{- $items := list -}}
{{- $namespaces := dict -}}
{{- $supervisors := 0 -}}
{{- range $t := $doc.targets -}}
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
{{- else -}}
{{- fail (printf "targets.yaml: platform/olive declares only supervisor and executor, not %s (%s)" $t.kind $t.id) -}}
{{- end -}}
{{- $items = append $items $t -}}
{{- end -}}
{{- end -}}
{{- if ne $supervisors 1 -}}
{{- fail "targets.yaml: platform/olive needs exactly one supervisor target" -}}
{{- end -}}
{{- toYaml (dict "items" $items) -}}
{{- end }}

{{/*
감독 env OLIVE_TARGETS(등록표·배정의 대상 표). 받는 값: root. targets.yaml의 kind executor 줄마다 {target, namespace, roles}이고
target은 대상 id다(인스턴스 이름과 같은 값, olive.instance). 같은 파일에서 만들어 실행기 Deployment와 따로 적은 목록이 없다.
toJson은 키를 정렬한다(namespace, roles, target). CI가 같은 차례의 문자열과 그대로 견준다.
*/}}
{{- define "olive.supervisorTargetsJson" -}}
{{- $rows := list -}}
{{- range (include "olive.targets" . | fromYaml).items -}}
{{- if eq .kind "executor" -}}
{{- $rows = append $rows (dict "target" .id "namespace" .namespace "roles" .roles) -}}
{{- end -}}
{{- end -}}
{{- toJson $rows -}}
{{- end }}

{{/* 감독 대상 한 줄. */}}
{{- define "olive.supervisorTarget" -}}
{{- range (include "olive.targets" . | fromYaml).items -}}
{{- if eq .kind "supervisor" }}{{ toYaml . }}{{ end -}}
{{- end -}}
{{- end }}

{{/* 대상의 resources(감독은 supervisor, 실행기는 executors.<id>). 받는 값: root, target. 파드와 ResourceQuota가 같은 값을 쓴다. */}}
{{- define "olive.resources" -}}
{{- if eq .target.kind "supervisor" -}}
{{ toYaml .root.Values.supervisor.resources }}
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
출처(누가 빌드하고 어떻게 서명을 확인하는지)는 아직 정하지 않았다. 정할 때의 조건은 values.yaml roleImages 주석에 있다.
*/}}
{{- define "olive.roleImage" -}}
{{- $img := index .root.Values.roleImages .role | default dict -}}
{{- $repo := required (printf "roleImages.%s.repository is required (role image for role %s; keep cluster.olive.enabled off for that cluster until then)" .role .role) $img.repository -}}
{{- $digest := required (printf "roleImages.%s.digest is required (sha256:<64 hex> of the role image for role %s; keep cluster.olive.enabled off for that cluster until then)" .role .role) $img.digest -}}
{{ $repo }}@{{ $digest }}
{{- end }}

{{/*
작업자 실행기의 역할 프로필 JSON(ukyi-app/olive src/executor/runtime.ts parseProfile). 받는 값: root, role(v1 역할 이름).
칸은 정확히 일곱(argv·credentialEnv·cwd·env·program·revision·role)이고 role은 키에서 채운다. 실행기는 칸이 하나라도 빠지거나 더 있으면
82로 끝난다. 비어서는 안 되는 칸이 비면 렌더를 멈춘다. toJson은 키를 정렬한다. ConfigMap 내용과 파드의 지문이 이 결과 하나에서 나온다.
*/}}
{{- define "olive.roleProfile" -}}
{{- $p := index .root.Values.roleProfiles .role | default dict -}}
{{- $out := dict "role" .role "argv" ($p.argv | default list) "env" ($p.env | default dict) -}}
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
{{- $mounts := list "/tmp" "/run/olive/agent" "/opt/olive-agent" "/run/olive/profile" (clean .store) (include "olive.effectKey.dir" .) -}}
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
인증서가 증명하는 신원(URI SAN 하나). 받는 값: 대상 한 줄(현관은 olive.frontDoor.target). 네임스페이스와 대상 id까지만 담는다.
현관 URI의 꼴은 봇(현관)과 감독이 함께 대조하는 계약이다(ns가 다르면 양쪽이 연결을 거절한다).
인스턴스·저장소 ID는 파드보다 오래 사는 인증서에 넣을 수 없어 서명 봉투가 증명한다.
*/}}
{{- define "olive.pki.uri" -}}
{{- if eq .kind "supervisor" -}}
spiffe://olive.internal/ns/{{ .namespace }}/supervisor
{{- else if eq .kind "front-door" -}}
spiffe://olive.internal/ns/{{ .namespace }}/front-door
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
*/}}
{{- define "olive.frontDoor.enabled" -}}
{{- $fd := .Values.frontDoor -}}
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
