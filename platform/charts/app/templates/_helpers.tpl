{{/*
앱 이름은 릴리스 이름이다. ApplicationSet apps가 Application 이름을 apps/<앱> 디렉터리 이름으로 두고,
Argo CD는 releaseName이 없으면 Application 이름을 릴리스 이름으로 쓴다. ns는 app-<앱>이다.
이름 검사는 schema가 못 하는 것(릴리스 이름, ns, repository와의 대조)만 여기서 한다.
*/}}
{{- define "app.name" -}}
{{- $name := .Release.Name -}}
{{- /* 53자: Helm 릴리스 이름 상한이다(Argo CD도 helm template에 앱 이름을 릴리스로 넘긴다). 그 안에서
       ns app-<이름>, Job <이름>-migrate 같은 파생 이름도 63자를 넘지 않는다. */ -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,51}[a-z0-9])?$" $name) -}}
{{- fail (printf "앱 이름 %q는 DNS 라벨이고 53자 이하여야 한다(Helm 릴리스 이름 상한)" $name) -}}
{{- end -}}
{{- if ne .Release.Namespace (printf "app-%s" $name) -}}
{{- fail (printf "ns는 app-%s여야 한다: %s" $name .Release.Namespace) -}}
{{- end -}}
{{- /* 다른 앱의 이미지를 가리키지 못하게 한다. 자동 병합 조건 5의 source 라벨도 앱 이름 기준이다(설계 C.4.7). */ -}}
{{- if ne .Values.repository (printf "ghcr.io/ukyi-app/%s" $name) -}}
{{- fail (printf "repository는 ghcr.io/ukyi-app/%s여야 한다: %s" $name .Values.repository) -}}
{{- end -}}
{{- if .Values.cache.enabled -}}
{{- if not .Values.uses.valkey -}}
{{- fail "cache.enabled는 uses.valkey: true와 함께 쓴다(앱이 VALKEY_URL로 붙는다)" -}}
{{- end -}}
{{- /* 공식 valkey 차트는 릴리스 이름에 valkey가 들어 있으면 접미사 없이 릴리스 이름만 쓴다. 그러면 캐시 Service가
       앱 Service 이름과 겹치고 연결 주소 <앱>-valkey가 없다. */ -}}
{{- if contains "valkey" $name -}}
{{- fail (printf "캐시 Valkey를 쓰는 앱 이름에 valkey를 넣지 않는다: %s" $name) -}}
{{- end -}}
{{- /* 공식 차트의 init 컨테이너 이름이 <앱>-valkey-init이다. 컨테이너 이름은 DNS 라벨(63자)이라 앱 이름은 51자까지. */ -}}
{{- if gt (len $name) 51 -}}
{{- fail (printf "캐시 Valkey를 쓰는 앱 이름은 51자까지다(init 컨테이너 %s-valkey-init이 63자를 넘는다): %s" $name $name) -}}
{{- end -}}
{{- end -}}
{{- $name -}}
{{- end }}

{{/*
selector 라벨. 고정 라벨 하나만 쓴다. selector는 바꿀 수 없어 값이 바뀌면 sync가 영구 실패한다(설계 B.8 E2).
*/}}
{{- define "app.selector" -}}
homelab.ukyi.app/app: {{ include "app.name" . }}
{{- end }}

{{- define "app.labels" -}}
{{ include "app.selector" . }}
app.kubernetes.io/name: {{ include "app.name" . }}
app.kubernetes.io/managed-by: argocd
homelab.ukyi.app/chart: app-{{ .Chart.Version }}
{{- end }}

{{- define "app.image" -}}
{{ .Values.repository }}@{{ .Values.digest }}
{{- end }}

{{/*
파드 보안 기본값(설계 C.4.5 보안 행). 앱 ns는 PSA restricted다.
uid는 숫자로 준다. 이미지 USER가 이름(예: node)이면 runAsNonRoot가 "non-numeric user"로 파드를 거부한다.
템플릿 Dockerfile은 65532(distroless nonroot)로 짓는다.
*/}}
{{- define "app.podSecurity" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
{{- /* persistence·붙이기 PVC(attach.claims) 볼륨에는 fsGroup을 두지 않는다. 있으면 kubelet이 마운트 때 볼륨 전체를 g+rw, 디렉터리에 setgid로 바꿔
       (Kubernetes volume_linux.go changeFilePermission, local PV도 같다) 원장 계약 v1의 0600·0750이 0660·2770이 되고,
       0700을 요구하는 앱은 권한이 넓다며 시작을 거절한다. 그래서 차트는 볼륨 소유권을 고치지 않는다. PVC 폴더는 프로비저닝 쪽이
       UID/GID 65532에 쓰기·탐색 권한을 주어 준비해야 한다(root:root 0755면 RW로 붙어도 파일을 만들지 못한다). /tmp emptyDir은 0777이라 영향이 없다. */}}
{{- if not (or .Values.persistence (.Values.attach | default dict).claims) }}
fsGroup: 65532
{{- end }}
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{- define "app.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end }}

{{- define "app.resources" -}}
requests:
  cpu: {{ .Values.resources.cpu | quote }}
  memory: {{ .Values.resources.memory | quote }}
limits:
  memory: {{ .Values.resources.memory | quote }}
{{- end }}

{{/*
컨테이너 env. 시크릿은 키마다 secretKeyRef로 넣는다. optional이 없어(기본 false) Secret에 키가 없으면
새 파드가 CreateContainerConfigError로 시작하지 않는다. envFrom은 빠진 키를 알리지 않아 쓰지 않는다(설계 C.4.5).
*/}}
{{- define "app.env" -}}
{{- $name := include "app.name" . -}}
{{- /* env 이름이 겹치면 컨테이너가 어느 값을 쓸지 분명하지 않다(예: env.PORT가 서비스·probe 포트와 다름). 렌더를 막는다. */ -}}
{{- $seen := dict -}}
{{- $names := list -}}
{{- if eq .Values.kind "web" }}{{- $names = append $names "PORT" -}}{{- end -}}
{{- if .Values.uses.postgres }}{{- $names = append $names "DATABASE_URL" -}}{{- end -}}
{{- if .Values.uses.valkey }}{{- $names = append $names "VALKEY_URL" -}}{{- end -}}
{{- $names = concat $names (keys .Values.env) .Values.secrets -}}
{{- range $names -}}
{{- if hasKey $seen . -}}
{{- fail (printf "env 이름 %s가 두 번 나온다(PORT·DATABASE_URL·VALKEY_URL은 차트가 넣고, env와 secrets는 서로 겹치지 않는다)" .) -}}
{{- end -}}
{{- $_ := set $seen . true -}}
{{- end -}}
{{- if eq .Values.kind "web" }}
- name: PORT
  value: {{ .Values.port | quote }}
{{- end }}
{{- range $k := keys .Values.env | sortAlpha }}
- name: {{ $k }}
  value: {{ index $.Values.env $k | quote }}
{{- end }}
{{- range .Values.secrets }}
- name: {{ . }}
  valueFrom:
    secretKeyRef:
      name: {{ $name }}-app
      key: {{ . }}
{{- end }}
{{- if .Values.uses.postgres }}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ $name }}-db
      key: DATABASE_URL
{{- end }}
{{- if .Values.uses.valkey }}
- name: VALKEY_URL
  valueFrom:
    secretKeyRef:
      name: {{ $name }}-valkey-url
      key: VALKEY_URL
{{- end }}
{{- end }}

{{/*
붙이기(attach) 검사. 렌더 결과는 없다. 볼륨 이름과 경로가 겹치면 kubelet이 파드를 거부하거나 한 마운트가 다른 마운트를 가린다.
schema는 목록 안 값끼리의 대조와 앱 이름 대조를 못 해 여기서 본다. files 경로는 schema가 /run/ 아래로, claims 경로는 /var/lib/ 아래로 묶어
둘끼리와 /tmp는 겹치지 않는다. claims는 같은 /var/lib/ 아래인 persistence와 따로 대조한다.
*/}}
{{- define "app.attachCheck" -}}
{{- $files := (.Values.attach | default dict).files | default list -}}
{{- $names := dict -}}
{{- range $files -}}
{{- if hasKey $names .name -}}
{{- fail (printf "attach.files의 name %s가 두 번 나온다(볼륨 attach-%s)" .name .name) -}}
{{- end -}}
{{- $_ := set $names .name true -}}
{{- end -}}
{{- range $a := $files -}}
{{- range $b := $files -}}
{{- if and (ne $a.name $b.name) (or (eq $a.mountPath $b.mountPath) (hasPrefix (printf "%s/" $a.mountPath) $b.mountPath)) -}}
{{- fail (printf "attach.files의 mountPath가 겹친다: %s(%s), %s(%s)" $a.mountPath $a.name $b.mountPath $b.name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- /* 한 볼륨 안 items의 목적지가 같으면 kubelet이 마지막 키만 남기고, 한쪽이 다른 쪽 아래면 같은 자리가 파일이자 디렉터리여야 해 마운트가 실패한다. helm·kubeconform은 둘 다 통과시킨다. */ -}}
{{- range $f := $files -}}
{{- range $i, $a := $f.items | default list -}}
{{- range $j, $b := $f.items | default list -}}
{{- if and (ne $i $j) (or (eq $a.path $b.path) (hasPrefix (printf "%s/" $a.path) $b.path)) -}}
{{- fail (printf "attach.files %s의 items 목적지가 겹친다: %s(키 %s), %s(키 %s)" $f.name $a.path $a.key $b.path $b.key) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $claims := (.Values.attach | default dict).claims | default list -}}
{{- /* claims는 앱 폴더 /var/lib/<앱>/ 아래 하위 경로만 받는다. 이미지가 채운 /var/lib(예: Debian /var/lib/dpkg/status는 일반 파일)에
       디렉터리 PVC를 붙이면 마운트가 실패하거나 그 폴더의 이미지 파일을 가린다. 앱 폴더는 이미지가 비워 두는 자리다(persistence 원장도 그 아래). */ -}}
{{- $appDir := printf "/var/lib/%s/" (include "app.name" .) -}}
{{- range $claims -}}
{{- if not (hasPrefix $appDir .mountPath) -}}
{{- fail (printf "attach.claims %s의 mountPath %s는 앱 폴더 %s 아래 하위 경로여야 한다(이미지 파일을 가리지 않게)" .name .mountPath $appDir) -}}
{{- end -}}
{{- end -}}
{{- $cnames := dict -}}
{{- /* 같은 PVC를 두 볼륨으로 붙이면 한 프로세스가 두 경로로 같은 데이터를 쓴다. 사본이 다른 장치에 있다는 가정이 깨진다. */ -}}
{{- $used := dict -}}
{{- with .Values.persistence -}}
{{- $_ := set $used .existingClaim "persistence" -}}
{{- end -}}
{{- range $claims -}}
{{- if hasKey $cnames .name -}}
{{- fail (printf "attach.claims의 name %s가 두 번 나온다(볼륨 claim-%s)" .name .name) -}}
{{- end -}}
{{- $_ := set $cnames .name true -}}
{{- if hasKey $used .claimName -}}
{{- fail (printf "attach.claims %s의 claimName %s를 이미 %s가 붙였다" .name .claimName (get $used .claimName)) -}}
{{- end -}}
{{- $_ := set $used .claimName (printf "attach.claims %s" .name) -}}
{{- end -}}
{{- range $a := $claims -}}
{{- range $b := $claims -}}
{{- if and (ne $a.name $b.name) (or (eq $a.mountPath $b.mountPath) (hasPrefix (printf "%s/" $a.mountPath) $b.mountPath)) -}}
{{- fail (printf "attach.claims의 mountPath가 겹친다: %s(%s), %s(%s)" $a.mountPath $a.name $b.mountPath $b.name) -}}
{{- end -}}
{{- end -}}
{{- with $.Values.persistence -}}
{{- if or (eq $a.mountPath .mountPath) (hasPrefix (printf "%s/" $a.mountPath) .mountPath) (hasPrefix (printf "%s/" .mountPath) $a.mountPath) -}}
{{- fail (printf "attach.claims %s의 mountPath %s가 persistence 경로 %s와 겹친다" $a.name $a.mountPath .mountPath) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end }}

{{- define "app.probe" -}}
{{- $p := .probe -}}
{{- if $p.path }}
httpGet:
  path: {{ $p.path }}
  port: http
{{- else }}
exec:
  command: {{ toJson $p.command }}
{{- end }}
periodSeconds: {{ $p.periodSeconds | default 10 }}
failureThreshold: {{ $p.failureThreshold | default 3 }}
{{- end }}

{{/*
ExternalSecret 공통(플랫폼 구성 요소의 ExternalSecret과 같은 모양). template이 없으면 ExternalSecret의 라벨·주석(Argo CD tracking-id 포함)이
Secret에 복사돼 Argo CD가 그 Secret을 자기 리소스로 착각한다(설계 B.8 E3).
remoteRef.key는 store secretsPath(/apps)에 이어 붙는 상대 경로다. /로 시작하면 secretsPath를 무시한다(U06).
*/}}
{{- define "app.externalSecretSpec" -}}
refreshInterval: 1h
secretStoreRef:
  kind: ClusterSecretStore
  name: infisical-apps
{{- end }}
