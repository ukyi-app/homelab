{{/*
자식 Application 공통 규칙(설계 C.3.3 "root 아래 wave와 규칙").

자식 Application을 더하는 방법: templates/<이름>.yaml 하나에 Application 하나(또는 함께 움직이는 몇 개)를 둔다.
- metadata.namespace는 argocd, sync-wave는 설계 C.3.1 표의 "순서" 열.
- 자기 저장소 source는 repoURL에 homelab.repoURL을 쓰고 targetRevision은 main을 직접 적는다.
- 외부 Helm 차트는 chart와 고정 semver를 쓴다. chart를 쓰면 repoURL은 Helm 저장소, targetRevision은 semver다(설계 B.8 E2).
- retry는 homelab.retry를 쓴다. 봇 자리만 예외다(bot-slot.yaml).
- resources-finalizer는 기본으로 붙이지 않는다. 붙이면 Application 삭제가 그 리소스 삭제로 번진다.
- CreateNamespace를 쓰지 않는다. ns와 PSA 라벨은 namespaces(wave -9)가 만든다.
- Application spec에 zero-value(false, 0, 빈 문자열)를 적지 않는다. 컨트롤러 정규화가 지우고 selfHeal이 다시 넣어
  플립플롭한다(설계 B.8 E2). 끄고 싶은 불리언은 키를 빼서 끈다.
- root → 자식 Application → 리소스로 selfHeal이 사슬로 걸린다. 그래서 Application 하나를 잠시 끄는 것은 Git 변경
  밖에서는 안 되고, kubectl로 라이브를 바꾸는 장애 주입은 약 5초 만에 되돌려져 거짓 PASS를 낸다(설계 B.8 E2).
  장애 주입 시험은 Git PR로 하거나 Argo CD 밖 자원(외부 계정·네트워크)에서 한다.
- 클러스터 값(values-prod.yaml·values-vm.yaml)은 Helm 차트인 구성 요소에만 넘긴다(사용자 결정,
  설계 E8 VM 격리 1번 A안). 넘기는 길은 spec.source.helm.valuesObject 하나다. 클러스터 값이 필요한 평문
  매니페스트는 platform/<이름>/에 Chart.yaml을 둔 작은 로컬 차트로 감싼다. Kustomize·평문 디렉터리는 클러스터
  값을 받지 않는다. 그 차트 안 ExternalSecret target.template의 이중 중괄호는 Helm이 렌더하지 않게 이스케이프한다.
*/}}

{{/*
자기 저장소 주소. targetRevision은 값으로 열지 않고 템플릿마다 main을 직접 적는다.
값으로 열어 두면 values 파일 한 줄로 브랜치를 가리킬 수 있다(L31).
*/}}
{{- define "homelab.repoURL" -}}
https://github.com/ukyi-app/homelab
{{- end }}

{{/*
복구 스위치 cluster.restore.externalSecrets(설계 C.6.4 "클러스터 유실 + Infisical 장애"). false일 때만 "off"를 낸다.
없거나 true면 빈 문자열이라 템플릿이 아무것도 넘기지 않아, 운영 Application spec에 이 스위치가 나타나지 않는다.
끌 때 받는 쪽: 구성 요소 차트와 ApplicationSet 차트에 externalSecrets.enabled: false, Store Application은
렌더하지 않는다. ESO operator는 남긴다. 새 ExternalSecret을 더하면 이 값으로 함께 꺼지게 한다(ci 단계 external secrets switch).
bool이 아닌 값(문자열 "false" 등)은 여기서 켬으로 읽히므로 cluster-check.yaml이 렌더를 막는다.
*/}}
{{- define "homelab.externalSecretsOff" -}}
{{- $v := dig "restore" "externalSecrets" true (.Values.cluster | default dict) -}}
{{- if and (kindIs "bool" $v) (not $v) -}}off{{- end -}}
{{- end }}

{{/*
끌 때 구성 요소 차트의 valuesObject에 더하는 값. 켬이면 빈 문자열이라 호출 자리에 아무것도 남지 않는다.
쓰는 법: {{- with include "homelab.externalSecretsValues" . }}{{ . | nindent 8 }}{{- end }}
*/}}
{{- define "homelab.externalSecretsValues" -}}
{{- if include "homelab.externalSecretsOff" . -}}
externalSecrets:
  enabled: false
{{- end -}}
{{- end }}

{{/*
승인 규칙 플러그인(cert-manager-approver-policy)이 이 클러스터에 켜졌는지. 켜짐이면 "on", 아니면 빈 문자열.
공용 스위치 components.certManagerApproverPolicy.enabled와 클러스터 값 cluster.certManagerApproverPolicy.enabled가 모두 true일 때만 켬이다.
플러그인 Application(templates/cert-manager-approver-policy.yaml)과 cert-manager 기본 승인자의 범위(templates/cert-manager.yaml)가
이 값 하나를 함께 읽는다. 따로 읽으면 기본 승인자만 좁혀져 ClusterIssuer 요청을 아무도 승인하지 않거나, 플러그인만 켜져 기본 승인자와
같은 요청을 두고 경쟁해 규칙이 효과가 없다.
*/}}
{{- define "homelab.approverPolicyOn" -}}
{{- $cluster := .Values.cluster.certManagerApproverPolicy | default dict -}}
{{- if and .Values.components.certManagerApproverPolicy.enabled $cluster.enabled -}}on{{- end -}}
{{- end }}

{{/*
실제 현관(O08, D-227)이 이 클러스터에 켜졌는지. 켜짐이면 "on", 아니면 빈 문자열.
olive Application이 나오는 두 스위치(components.olive.enabled, cluster.olive.enabled)와 cluster.olive.frontDoor가 모두 true일 때만 켬이다.
세 템플릿이 이 값 하나를 함께 읽는다: olive.yaml(봇 ns의 현관 재료와 감독 현관 env), appset-apps.yaml(봇 앱에 붙이기 칸),
bot-slot.yaml(봇 → 감독 현관 포트 egress). 따로 읽으면 봇이 없는 ConfigMap을 envFrom으로 가리켜 컨테이너가 만들어지지 않거나,
재료와 길만 남는다. 켤 수 있는 클러스터와 값 모양은 cluster-check.yaml이 본다.
*/}}
{{- define "homelab.frontDoorOn" -}}
{{- $olive := .Values.cluster.olive | default dict -}}
{{- if and .Values.components.olive.enabled $olive.enabled $olive.frontDoor -}}on{{- end -}}
{{- end }}

{{/*
현관 봇 앱 이름(apps/<앱>). 네임스페이스는 ApplicationSet apps가 정하는 app-<앱>이고, 올리브 차트의 frontDoor.namespace로 넘어가
현관 인증서 URI와 감독 env OLIVE_FRONTDOOR_NAMESPACE가 된다. platform/bot-slot/values.yaml target과 같은 앱이다(CI가 렌더에서 대조).
*/}}
{{- define "homelab.frontDoorApp" -}}homelab-bot{{- end }}

{{/*
현관 원문 볼륨(D-201·D-234)을 봇에 붙일지. 켜짐이면 "on", 아니면 빈 문자열.
실제 현관(homelab.frontDoorOn)이 켬이고 cluster.frontRaw.nodeName이 있을 때만 켬이다. 봇은 olive 링크가 켜졌을 때만 원문 env를 읽으므로
링크 없이 붙이면 쓰지 않는 마운트가 봇 기동을 호스트 폴더에 묶는다. 그래서 PV·PVC·env(bot-slot, cluster.frontRaw만 보고 만든다)와 달리
붙이기는 현관과 함께 켠다. 현관만 켜고 frontRaw가 없으면 봇은 보관소 없이 입력 갈래만 닫는다(봇 src/front-raw-config.ts).
*/}}
{{- define "homelab.frontRawOn" -}}
{{- $raw := .Values.cluster.frontRaw | default dict -}}
{{- if and (include "homelab.frontDoorOn" .) $raw.nodeName -}}on{{- end -}}
{{- end }}

{{/*
현관 봇에 붙이는 칸(앱 차트 1.4.0 attach, claims는 1.5.0). 이름과 경로는 올리브 차트가 봇 ns에 내는 재료(platform/olive/templates/_helpers.tpl
olive.frontDoor.*)와 짝이다. 차트가 달라 참조하지 못해 여기 다시 적고, CI(tools/ci/olive.ts olive-front-door)가 켠 렌더에서
olive-link-env의 *_FILE 경로가 이 마운트의 항목으로 풀리는지, 원천이 그 재료인지 본다. 한쪽만 바꾸면 봇이 기동을 거절한다.
items로 쓸 키만 붙인다: cert-manager Secret의 ca.crt는 신뢰 기준이 아니다(신뢰 묶음은 olive-link-files의 Git 값).
subPath를 쓰지 않는다: kubelet은 subPath 마운트를 갱신하지 않아 봇이 갱신된 인증서를 다시 읽지 못한다(D-231).
원문 볼륨(homelab.frontRawOn)이면 bot-slot이 만든 env ConfigMap front-raw-env와 PVC 둘을 더 붙인다. 두 mountPath는 그 ConfigMap의
FRONT_RAW_DIR·FRONT_RAW_COPY_DIR 값과 같아야 하고(platform/bot-slot/templates/front-raw.yaml), CI(tools/ci/volume.ts)가 붙인 렌더에서 짝을 본다.
함정: 앱 차트는 claims가 있으면 strategy Recreate를 요구한다(봇 values에 있다). 봇 보관소도 한 프로세스만 연다는 전제다.
*/}}
{{- define "homelab.frontDoorAttach" -}}
envFromConfigMaps:
  - olive-link-env
{{- if include "homelab.frontRawOn" . }}
  - front-raw-env
{{- end }}
files:
  - name: olive-link-tls
    secret: olive-front-door-tls
    mountPath: /run/olive-link/tls
    items:
      - { key: tls.crt, path: tls.crt }
      - { key: tls.key, path: tls.key }
  - name: olive-link-trust
    configMap: olive-link-files
    mountPath: /run/olive-link/trust
    items:
      - { key: ca-bundle.pem, path: ca-bundle.pem }
      - { key: supervisor-v2.pub, path: supervisor-v2.pub }
  - name: olive-link-signing
    secret: olive-front-door-signing-key
    mountPath: /run/olive-link/signing
    items:
      - { key: EFFECT_SIGNING_KEY, path: EFFECT_SIGNING_KEY }
{{- if include "homelab.frontRawOn" . }}
claims:
  - name: front-raw
    claimName: front-raw
    mountPath: /var/lib/homelab-bot/front-raw
  - name: front-raw-copy
    claimName: front-raw-copy
    mountPath: /var/lib/homelab-bot/front-raw-copy
{{- end }}
{{- end }}

{{/*
모든 자식 Application의 retry: limit 10, backoff 30s에서 최대 5m(factor는 기본 2라 적지 않는다).
retry가 소진되면 Argo CD는 다시 시도하지 않는다. 그때는 명시 sync가 필요하다(설계 B.8 E2).
*/}}
{{- define "homelab.retry" -}}
limit: 10
backoff:
  duration: 30s
  maxDuration: 5m
{{- end }}
