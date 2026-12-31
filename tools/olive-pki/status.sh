#!/usr/bin/env bash
# 올리브 내부 인증서 상태 확인. docs/runbooks-public/rotate.md 3i "상태 확인이 봐야 할 것" 조건 1~8과, 같은 절 "쓰는 절차가 지켜야 할 조건"
# 3·8·10·11의 확인(세대별 발급 기관 Secret의 UID·지문·공개 키, 남은 발급 기관 Certificate, 승인 규칙과 승인 사유)을 하는 읽기 전용 명령이다.
#
# 부르는 법
#   status.sh check         --cluster <이름> --expect-fp SHA256... [--git-ref REF]   Secret을 읽지 않는 검사
#   status.sh check-secrets --cluster <이름> --expect-fp SHA256... [--git-ref REF]   Secret 단건 읽기(관리자 승인 뒤)
#   status.sh ca-cert       --cluster <이름> [--git-ref REF] [--rebuilt]              지금 서명하는 발급 기관의 공개 인증서를 낸다(Secret 단건 읽기, 관리자 승인 뒤)
#   status.sh bundle        --bundle-file PATH --expect-fp SHA256...                 클러스터·Git 없이 파일 묶음만 본다
#   status.sh targets       --cluster <이름> [--git-ref REF]                          클러스터 없이 렌더의 읽을 Secret과 승인 목록을 대조한다
# --expect-fp는 openssl x509 -fingerprint -sha256 꼴의 SHA256 지문(콜론으로 나눈 32바이트)이다. 세대 전환 중처럼 여럿이면 옵션을 반복한다.
# REF 기본값은 origin/main(Argo CD가 적용하는 브랜치)이다. REF는 렌더할 차트·값만 정하고 대상 클러스터 신원은 정하지 않는다.
#
# 기대 대상은 클러스터가 아니라 Git 렌더에서 구한다: REF의 platform/root를 values-<이름>.yaml로 렌더해 olive Application의 값을 얻고,
# 그 값으로 platform/olive를 렌더한다. 거기서 나온 leaf Certificate·ClusterIssuer·신뢰 묶음 ConfigMap이 클러스터 실제 목록과 정확히
# 같아야 한다(빠짐·더함 모두 실패). --expect-fp는 클러스터와 독립된 승인 지문이고, Git 묶음의 모든 인증서와 발급 기관 인증서가 그 안에
# 있어야 한다. check의 묶음은 언제나 REF의 cluster.olive.trustBundlePem이다. 파일 묶음은 bundle 단계만 받는다. check가 파일을 받으면
# Git과 다른 묶음을 넣어도 클러스터가 그 파일과 같기만 하면 "Git 묶음과 같다"고 보고하게 된다.
#
# ca-cert는 신뢰 묶음(cluster.olive.trustBundlePem)에 넣을 인증서를 얻는 명령이다. 그래서 --expect-fp를 받지 않고 승인 지문과 대조하지 않는다.
# 지금 서명하는 발급 기관의 지문을 REF의 묶음과 견주고(묶음 읽기와 지문 계산은 check와 같은 함수), 결과 줄에 어느 쪽이었는지 밝힌다.
#   묶음이 비었거나(처음 발급) 그 지문이 묶음에 있음: PEM을 낸다.
#   묶음이 있는데 그 지문이 없음: PEM 없이 16이다. 클러스터를 다시 만들어 Git에 옛 묶음이 남았거나, 발급 기관 인증서가 같은 키로
#     갱신됐거나, 발급 기관이 뜻밖에 바뀐 것이다. 지문은 인증서마다 달라 같은 키로 갱신해도 16이다. 클러스터를 다시 만든 것이 맞을 때만
#     --rebuilt를 붙이면 PEM을 낸다. 같은 키 갱신에는 붙이지 않고 rotate.md 3i "쓰는 절차가 지켜야 할 조건" 7을 따른다.
#   묶음이 빈 채로 클러스터를 다시 만든 것은 처음 발급과 같아 --rebuilt 없이 부른다.
#   --rebuilt인데 묶음이 비었거나(클러스터에 닿기 전) 지문이 묶음에 있으면 전제가 틀린 것이라 19다.
# 낸 지문을 관리자가 승인한 뒤의 대조는 check·check-secrets가 한다. 읽는 Secret은 서명하는 발급 기관과 감독 leaf 둘뿐이다. PEM은 모든 확인이
# 끝난 뒤 맨 끝에 한 번 낸다.
# 함정: 견주는 대상은 Git 렌더의 묶음이고 클러스터의 ConfigMap이 아니다. --rebuilt는 클러스터를 정말 다시 만들었는지 확인하지 않으므로,
# 그렇게 낸 PEM은 관리자가 지문을 승인하기 전에는 묶음을 바꾸는 근거가 아니다.
#
# 읽은 인증서는 서명 검증과 함께 렌더의 Certificate 선언과 대조한다(check-secrets·ca-cert, 다르면 19). 서명만 보면 같은 발급 기관의 다른 leaf나
# 다른 세대의 CA가 그 자리에 있어도 통과한다. leaf는 subject, SAN 전부, keyUsage, extendedKeyUsage가 선언과 정확히 같아야 하고(더 있어도 다름),
# 발급 기관은 모든 세대가 CA 인증서이고 subject가 그 세대 선언의 commonName 하나여야 한다. 신뢰 묶음이나 승인 지문에 있는지는 여기서 보지
# 않는다(교체 중에는 다음 세대가 묶음에 들기 전에 읽는다). 용도는 openssl -purpose가 아니라 확장 칸으로 본다. -purpose는 EKU 없는 인증서를
# 모든 용도로 받고, 선언에 없는 용도가 더 있어도 가르지 못한다.
# Secret 읽기(check-secrets·ca-cert만): approved_secrets(관리자가 승인한 목록, 클러스터별)와 Git 렌더 대상·실제 대상이 셋 다 같을 때만 단건 GET을
# 한다. 대상은 렌더의 모든 세대 발급 기관 Secret(서명하지 않는 세대 포함)과 leaf Secret이다. 승인 목록을 렌더에서 바로 만들지 않는 까닭: --git-ref의 렌더와 클러스터가 함께 바뀌면 승인 밖 Secret까지 읽게 된다.
# 함정: kubectl의 -o jsonpath·-o custom-columns는 Secret 전체를 받은 뒤 칸을 고른다. tls.crt 한 칸만 내도 응답에는 tls.key가 실려
# kubectl 메모리까지 온다. 그래서 Secret은 승인 목록의 단건 GET으로만 읽고, Secret 목록은 어떤 꼴로도 요청하지 않는다.
# check는 Secret을 요청하지 않는다(발급 기관 만료는 CA Certificate의 status.notAfter로 본다).
#
# 대상 고정: 대상 신원(KUBE_CONTEXT·NODE_NAME·NODE_IP)은 REF가 아니라 이 스크립트가 든 작업 트리의 host/clusters/<이름>.env에서 읽는다.
# 스크립트 자신과 같은 출처라 그보다 덜 믿을 까닭이 없고, REF는 남이 만든 커밋일 수 있다. 그 파일은 셸로 source하지 않고 KEY="리터럴"
# 줄만 파서로 읽는다(치환식·중복·다른 꼴의 줄은 20). kubeconfig는 host/install.sh가 쓰는 ~/.kube/<KUBE_CONTEXT>.yaml 하나, context는
# KUBE_CONTEXT다. 첫 네트워크 호출 전에 그 kubeconfig의 API 주소가 저장소 값으로 만든 기대 주소(expected_server)와 같은지, 다른 클러스터
# kubeconfig의 주소와 다른지 보고, 모든 호출에 --server로 기대 주소를 넘긴다. 노드 목록이 NODE_NAME 하나가 아니면 멈춘다. 운영(prod)의
# 기대 주소는 127.0.0.1이라 check·check-secrets·ca-cert를 운영 호스트에서만 돌릴 수 있다. 기대 주소 규칙이 없는 클러스터는 이 셋을
# 거절한다. 임의 kubeconfig는 받지 않는다.
# 이 스크립트는 kubectl proxy 같은 오래 도는 프로세스를 띄우지 않는다. kubectl은 호출마다 끝난다.
#
# 시험(status.test.sh)은 PATH 앞의 가짜 kubectl로 응답을 준다. 이 스크립트에는 가짜 응답 분기가 없고, PKI_STATUS_로 시작하는 환경 변수가
# 있으면 아무것도 하기 전에 거절한다. 남은 시험용 변수로 실제 검사를 건너뛰고 0으로 끝나는 길을 두지 않기 위해서다.
#
# 종료 코드(원인별)
#   0 통과   2 사용법   10 대상 클러스터가 아님(주소·노드. 운영 호스트 밖에서 부른 prod 포함)·기대 API 주소 규칙이 없는 클러스터   11 읽기 실패(kubectl·git·helm·yq·jq·grep)
#   12 빈 입력·없는 값   13 PEM이 깨졌거나(NUL 포함) 인증서 한 장이 아니거나, 발급 기관이 CA 인증서가 아니거나 leaf가 CA 인증서임(묶음 파일의 크기 상한 초과 포함)   14 leaf가 발급 기관 한 장으로 검증되지 않음   15 발급 기관 남은 기간 부족
#   16 지문이 승인 목록 밖·만료·ca-cert의 발급 기관이 Git 묶음에 없음   17 실제 신뢰 묶음 ConfigMap 불일치·빠짐·더함   18 개인 키 모양의 입력
#   19 Git 렌더와 대상이 다름·읽은 인증서가 렌더의 선언과 다름(leaf의 subject·SAN·용도, 발급 기관의 CN)·
#      ca-cert --rebuilt의 전제가 틀림(묶음이 비었거나 서명하는 발급 기관이 묶음에 있음)
#   20 클러스터 설정 파일(host/clusters/<이름>.env)이 KEY="리터럴" 꼴이 아님(NUL·크기 상한 초과 포함)·필요한 키가 없거나 모양이 틀림
#   22 발급 기관 Secret 읽기 권한 없음
#   23 승인 목록과 렌더·실제 대상이 다름. 첫 Secret 요청 전 대조(승인 목록 = 렌더 = 실제)와 다 읽은 뒤 대조(읽은 목록 = 승인 목록) 둘 다 23이다.
#      앞의 것이면 Secret을 하나도 읽지 않았고, 뒤의 것이면 메시지의 "다 읽은 뒤"와 함께 읽은 목록을 낸다
#   24 발급 기관 세대 둘 이상이 같은 공개 키(SPKI)를 쓴다   25 렌더의 발급 기관 Secret이 클러스터에 없다(단건 GET이 NotFound)
#   26 승인 규칙(CertificateRequestPolicy) 목록이나 spec.selector.issuerRef가 렌더와 다름
#   27 leaf의 최신 CertificateRequest가 승인 규칙 플러그인 말고 다른 승인자에게 승인됨(Approved 사유가 policy.cert-manager.io가 아님)
#   28 leaf의 최신 CertificateRequest가 거절됨(Denied)
#   29 leaf의 최신 CertificateRequest에 Approved·Denied 조건이 없음(맞는 규칙이 없을 수도, 아직 처리 전이거나 플러그인이 멈췄을 수도 있다)
#   30 leaf의 최신 CertificateRequest를 정할 수 없음(요청 없음, 리비전 주석 없음, 최대 리비전의 요청이 여러 개) 또는 최신이 지금 세대
#      ClusterIssuer(이름·kind·그룹)의 요청이 아님, Certificate의 발급 리비전(status.revision)이 없거나 최신 요청보다 큼
#   27~30이 여러 leaf에서 함께 나면 leaf마다 줄을 내고 27 → 28 → 29 → 30 순서로 앞의 코드로 끝난다   128+n 신호
set -euo pipefail
shopt -s nullglob inherit_errexit

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# ClusterIssuer는 cluster resource namespace의 Secret만 읽는다. 이 저장소는 기본값 cert-manager를 쓴다(platform/olive/templates/pki-ca.yaml 머리).
CA_NS=cert-manager
OLIVE_SELECTOR=app.kubernetes.io/part-of=olive
# ca-cert가 검증에 쓰는 감독 leaf Certificate(ns/이름, platform/olive/templates/pki-leaf.yaml). 렌더에 없으면 19로 멈춘다.
SUPERVISOR_LEAF=olive-control/olive-tls
# 올리브 PKI 객체(ClusterIssuer, cert-manager 네임스페이스의 발급 기관 Certificate)를 고르는 규칙. 클러스터 목록과 렌더 대조가 모두 이 정의를 쓴다.
# 라벨이 지워진 채 남은 옛 세대도 잡도록 라벨 쌍, 이름 꼴, CA Secret 이름 중 하나만 맞아도 올리브 것으로 본다.
# 이름 꼴은 차트의 olive-internal-ca-g<세대>(pki-ca.yaml)와 olive-internal-g<세대>(_helpers.tpl)다. 렌더한 객체가 이 규칙에 맞지 않으면
# render_expect가 19로 멈춘다(차트 이름이 바뀌면 남은 객체를 놓치므로).
# cm_group: issuerRef.group이 없거나 빈 값이면 cert-manager.io다(cert-manager와 approver-policy가 같은 규칙으로 읽는다).
OLIVE_PKI_JQ='
def olive_pki_labels: (.metadata.labels // {}) | (.["app.kubernetes.io/part-of"] == "olive" and .["app.kubernetes.io/component"] == "pki");
def olive_ca_name: type == "string" and startswith("olive-internal-ca-");
def olive_issuer_name: type == "string" and startswith("olive-internal-g");
def olive_cluster_issuer: olive_pki_labels or (.metadata.name | olive_issuer_name) or (.spec.ca.secretName | olive_ca_name);
def olive_ca_certificate: olive_pki_labels or (.metadata.name | olive_ca_name) or (.spec.secretName | olive_ca_name)
  or (.spec.issuerRef.kind == "Issuer" and .spec.issuerRef.name == "olive-ca-bootstrap");
def cm_group: if (. // "") == "" then "cert-manager.io" else . end;
'
TRUST_KEY=ca-bundle.pem
POLICY_REASON=policy.cert-manager.io

# 관리자가 단건 GET을 승인한 Secret(ns/이름). check-secrets와 ca-cert는 Git 렌더와 실제 대상이 이 목록과 정확히 같을 때만 읽는다.
# 인자로 넓어지지 않게 코드에 둔다. 차트·클러스터 값이 바뀌어 렌더와 갈라지면 status.test.sh의 targets 시험이 실패한다.
# 그때 관리자 승인을 다시 받고 이 목록을 고친다. 목록이 없는 클러스터는 두 명령을 거절한다.
approved_secrets() {
  case $1 in
    vm)
      printf '%s\n' \
        cert-manager/olive-internal-ca-g3 \
        app-homelab-bot/olive-front-door-tls \
        olive-author/olive-tls \
        olive-control/olive-tls \
        olive-diagnosis/olive-tls \
        olive-reader/olive-tls \
        olive-reviewer/olive-tls \
        olive-session/olive-tls
      ;;
    prod)
      printf '%s\n' \
        cert-manager/olive-internal-ca-g1 \
        app-homelab-bot/olive-front-door-tls \
        olive-author/olive-tls \
        olive-control/olive-tls \
        olive-diagnosis/olive-tls \
        olive-ledger-copy/olive-ledger-copy-tls \
        olive-reviewer/olive-tls \
        olive-session/olive-tls
      ;;
  esac
}

die() {
  local code=$1
  shift
  printf '실패(%s): %s\n' "$code" "$*" >&2
  exit "$code"
}
say() { printf '%s\n' "$*"; }
usage() { die 2 "사용법: status.sh <check|check-secrets|ca-cert|bundle|targets> [옵션] (머리 주석 참고)"; }

leftover=$(compgen -v PKI_STATUS_ || true)
[[ -z $leftover ]] || die 2 "시험용 환경 변수가 있다(${leftover//$'\n'/ }). 이 진입점은 가짜 응답을 받지 않는다"

# in_list <값> <목록...>
in_list() {
  local x=$1 y
  shift
  for y in "$@"; do [[ $y == "$x" ]] && return 0; done
  return 1
}

# 읽기 이름 → kubectl 인자(전역 reply). 클러스터 읽기는 이 표에 있는 것만 한다(Secret은 tls-crt 하나, check-secrets·ca-cert에서만).
kc_args() {
  case $1 in
    nodes) reply=(get nodes -o 'jsonpath={.items[*].metadata.name}') ;;
    # ClusterIssuer는 라벨로 거르지 않고 클러스터 범위 목록 전체를 받는다(Secret이 아니다). 라벨이 빠진 채 남은 옛 세대를 서버 필터가
    # 빼 버리면 폐기 확인과 승인 규칙 대조가 그 발급 기관을 못 본다. 올리브 것은 OLIVE_PKI_JQ의 olive_cluster_issuer로 고른다.
    issuers) reply=(get clusterissuers.cert-manager.io -o json) ;;
    certs) reply=(get certificates.cert-manager.io -A -o json) ;;
    can-i) reply=(auth can-i get "secret/$2" -n "$CA_NS") ;;
    # 함정: jsonpath로 한 칸만 골라도 kubectl은 Secret 전체(tls.key 포함)를 받는다. 승인 목록 대조(tls_crt) 뒤에만 부른다.
    # 함정: kuberc가 get의 allow-missing-template-keys를 false로 두면 tls.crt가 없을 때 kubectl이 오류 진단에 객체 전체(tls.key 포함)를
    # stderr로 낸다. 누락 허용을 명시하고, tls_crt는 이 호출의 stderr를 버린다.
    # UID·생성 시각은 같은 응답의 metadata에서 고른다(같은 Secret을 두 번 받지 않는다). --ignore-not-found: NotFound면 빈 출력에 0으로
    # 끝나 "없음"을 stderr 없이 다른 실패와 가른다. 있는 Secret은 언제나 UID가 있어 구분자 '|' 둘이 찍힌다(base64·UID·시각에 없는 글자).
    tls-crt) reply=(-n "$2" get secret "$3" -o 'jsonpath={.metadata.uid}|{.metadata.creationTimestamp}|{.data.tls\.crt}' --allow-missing-template-keys=true --ignore-not-found) ;;
    trust) reply=(get configmaps -A -l "$OLIVE_SELECTOR" -o json) ;;
    # 승인 규칙은 라벨로 거르지 않는다. 라벨 없는 규칙도 올리브 발급 기관을 고를 수 있다(아래 조건 11 대조).
    policies) reply=(get certificaterequestpolicies.policy.cert-manager.io -o json) ;;
    requests) reply=(get certificaterequests.cert-manager.io -A -o json) ;;
    *) die 2 "알 수 없는 읽기 이름: $1" ;;
  esac
}

# kc_server: pin_target이 기대 주소와 대조한 뒤에만 채운다. 모든 kubectl 호출에 넘긴다.
kc_server=
want_server=
kc_cfg=
kc_ctx=
node_name=
node_ip=
kc() {
  [[ -n $kc_server ]] || die 10 "대상 주소를 고정하기 전에 kubectl을 부르려 했다"
  kubectl --kubeconfig "$kc_cfg" --context "$kc_ctx" --server "$kc_server" "$@"
}

# rd <출력 파일> <읽기 이름> [인자...]: 실패하면 확인 전체를 11로 끝낸다(조건 6). Secret에는 쓰지 않는다(tls_crt가 따로 읽는다).
rd() {
  local out=$1
  shift
  [[ $1 != tls-crt ]] || die 2 "Secret은 rd로 읽지 않는다"
  kc_args "$@"
  kc "${reply[@]}" >"$out" || die 11 "읽기 실패: kubectl ${reply[*]}"
}

# ---- 인자. 아무것도 하기 전에 허용 목록 밖을 거절한다.
mode=${1:-}
[[ $# -eq 0 ]] || shift
git_ref=origin/main
bundle_file=
cluster=
rebuilt=0
expect_fps=()
# parse_opts <허용 옵션...> -- <인자...>: 허용 목록과 글자가 같은 옵션만 받는다. --rebuilt 말고는 값이 하나 따른다. 값이 비었거나
# 옵션 모양(-로 시작)이면, 또 --expect-fp 말고 같은 옵션을 두 번 주면 거절한다(뒤 값이 앞 값을 조용히 덮지 않게).
parse_opts() {
  local -a allow=() seen=()
  while [[ $1 != -- ]]; do
    allow+=("$1")
    shift
  done
  shift
  while (($# > 0)); do
    in_list "$1" "${allow[@]}" || die 2 "모르는 인자: $1"
    if [[ $1 != --expect-fp ]]; then
      if in_list "$1" "${seen[@]}"; then die 2 "$1를 두 번 줬다"; fi
      seen+=("$1")
    fi
    if [[ $1 == --rebuilt ]]; then
      rebuilt=1
      shift
      continue
    fi
    (($# >= 2)) || die 2 "$1 값 없음"
    [[ -n $2 && $2 != -* ]] || die 2 "$1 값이 비었거나 옵션 모양이다: '$2'"
    case $1 in
      --git-ref) git_ref=$2 ;;
      --bundle-file) bundle_file=$2 ;;
      --expect-fp)
        [[ $2 =~ ^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$ ]] || die 2 "--expect-fp는 SHA256 지문(AA:BB:… 32바이트)이어야 한다: $2"
        expect_fps+=("${2^^}")
        ;;
      --cluster)
        [[ $2 =~ ^[a-z][a-z0-9-]*$ ]] || die 2 "--cluster 값 모양이 아니다: $2"
        cluster=$2
        ;;
      *) die 2 "모르는 인자: $1" ;;
    esac
    shift 2
  done
}
case $mode in
  check | check-secrets)
    parse_opts --cluster --expect-fp --git-ref -- "$@"
    [[ -n $cluster ]] || die 2 "--cluster가 필요하다"
    ((${#expect_fps[@]} > 0)) || die 2 "--expect-fp(관리자가 승인한 발급 기관 지문)가 하나 이상 필요하다"
    ;;
  bundle)
    parse_opts --bundle-file --expect-fp -- "$@"
    [[ -n $bundle_file ]] || die 2 "bundle에는 --bundle-file이 필요하다"
    ((${#expect_fps[@]} > 0)) || die 2 "bundle에는 --expect-fp가 하나 이상 필요하다"
    ;;
  targets)
    parse_opts --cluster --git-ref -- "$@"
    [[ -n $cluster ]] || die 2 "--cluster가 필요하다"
    ;;
  ca-cert)
    parse_opts --cluster --git-ref --rebuilt -- "$@"
    [[ -n $cluster ]] || die 2 "--cluster가 필요하다"
    ;;
  *) usage ;;
esac

# 함정: 트랩을 mktemp보다 먼저 건다. 폴더를 만든 뒤 트랩 전에 신호가 오면 폴더가 남는다.
SCR=
cleanup() { if [[ -n ${SCR:-} && -d $SCR ]]; then find "$SCR" -mindepth 1 -delete && rmdir -- "$SCR"; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
SCR=$(mktemp -d) || die 11 "임시 폴더를 만들지 못함"
chmod 700 "$SCR"

# jq_is <식> [파일]: jq -e의 참 0, 거짓·null 1을 돌려주고, jq 실패(2 이상)는 11로 멈춘다. 거짓과 읽기 실패를 가른다.
jq_is() {
  local rc=0
  jq -e "$@" >/dev/null || rc=$?
  ((rc <= 1)) || die 11 "jq 실패(종료 $rc): $1"
  return "$rc"
}

# reject_key <메시지> <파일...>: 개인 키 표식이 있으면 18로 멈춘다. grep은 1(없음)만 통과이고 그 밖의 실패는 11이다.
reject_key() {
  local msg=$1 rc=0
  shift
  grep -q 'PRIVATE KEY' "$@" || rc=$?
  ((rc != 0)) || die 18 "$msg"
  ((rc == 1)) || die 11 "개인 키 모양을 확인하지 못함(grep 종료 $rc)"
}

# pem_certs <파일>: 인증서 PEM만 들었는지 인증서로 읽어 판정하고 장 수를 낸다.
pem_certs() {
  local f=$1 begins certs st n=0 re='Total found: ([0-9]+)'
  reject_key "개인 키 모양의 블록이 있다: ${f##*/}" "$f"
  # grep -c는 일치가 없으면 0을 내고 1로 끝난다. 그 밖의 종료값은 수를 낸 뒤여도 읽기 실패다.
  begins=$(grep -c -- '-----BEGIN ' "$f") || (($? == 1)) || die 11 "PEM 블록을 세지 못함: ${f##*/}"
  certs=$(grep -c -- '-----BEGIN CERTIFICATE-----' "$f") || (($? == 1)) || die 11 "인증서 블록을 세지 못함: ${f##*/}"
  ((begins == certs)) || die 13 "인증서가 아닌 PEM 블록이 있다: ${f##*/} (블록 $begins, 인증서 $certs)"
  ((certs > 0)) || die 12 "빈 입력: ${f##*/}"
  st=$(openssl storeutl -noout -certs "$f" 2>&1) || die 13 "PEM을 읽지 못함: ${f##*/}"
  [[ $st =~ $re ]] && n=${BASH_REMATCH[1]}
  ((n == certs)) || die 13 "깨진 PEM: ${f##*/} (블록 $certs, 인증서로 읽힌 것 $n)"
  printf '%s\n' "$n"
}

split_certs() {
  local f=$1 prefix=$2 p
  awk -v pre="$SCR/$prefix" '/-----BEGIN CERTIFICATE-----/{n++; out=sprintf("%s-%03d.pem", pre, n)} out{print > out} /-----END CERTIFICATE-----/{close(out); out=""}' "$f" || die 13 "묶음을 나누지 못함"
  for p in "$SCR/$prefix"-*.pem; do
    openssl x509 -in "$p" -noout 2>/dev/null || die 13 "인증서로 읽히지 않음: ${p##*/}"
  done
}
fp_of() {
  local out
  out=$(openssl x509 -in "$1" -noout -fingerprint -sha256) || die 13 "지문을 읽지 못함: ${1##*/}"
  printf '%s\n' "${out#*=}"
}
# spki_of <PEM>: 공개 키(SubjectPublicKeyInfo DER)의 SHA-256을 지문과 같은 꼴(대문자, 콜론)로 낸다. 같은 키로 다시 낸 인증서는 지문이 달라도 이 값이 같다.
spki_of() {
  local out
  out=$(openssl x509 -in "$1" -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -c) || die 13 "공개 키를 읽지 못함: ${1##*/}"
  out=${out##*= }
  [[ $out =~ ^([0-9a-f]{2}:){31}[0-9a-f]{2}$ ]] || die 13 "공개 키 해시 모양을 모른다: ${1##*/}"
  printf '%s\n' "${out^^}"
}
enddate_of() {
  local out
  out=$(openssl x509 -in "$1" -noout -enddate) || die 13 "만료를 읽지 못함: ${1##*/}"
  printf '%s\n' "${out#notAfter=}"
}

# Go duration(720h, 720h0m0s)을 초로. cert-manager Certificate의 spec.duration 모양이다.
dur_s() {
  local s=$1 rest=$1 total=0 re='^([0-9]+)(h|m|s)(.*)$'
  [[ -n $s ]] || die 12 "leaf에 spec.duration이 없다"
  while [[ -n $rest ]]; do
    [[ $rest =~ $re ]] || die 19 "duration 모양을 모른다: $s"
    case ${BASH_REMATCH[2]} in
      h) total=$((total + 10#${BASH_REMATCH[1]} * 3600)) ;;
      m) total=$((total + 10#${BASH_REMATCH[1]} * 60)) ;;
      s) total=$((total + 10#${BASH_REMATCH[1]})) ;;
    esac
    rest=${BASH_REMATCH[3]}
  done
  printf '%s\n' "$total"
}

# tls_crt <ns> <secret> <출력 파일>: 승인 목록과 대조한 뒤에만 Secret 단건을 한 번 읽어 tls.crt 한 칸만 PEM으로 쓰고, 같은 응답의
# metadata.uid·creationTimestamp를 전역 sec_uid·sec_created에 둔다. 0 읽음, 3 없음(NotFound). 그 밖의 실패는 11로 멈춘다.
# 개인 키 모양인지는 디스크에 쓰기 전에 본다.
# 함정: 부르는 쪽이 "tls_crt ... || rc=$?"로 부르면 이 함수 안에서는 set -e가 꺼진다. 실패 길은 모두 die를 직접 부른다.
read_secrets=()
sec_uid=
sec_created=
tls_crt() {
  local ns=$1 sec=$2 out=$3 got b64 nul pem re='^([^|]*)\|([^|]*)\|([^|]*)$'
  in_list "$ns/$sec" "${approved[@]}" || die 23 "관리자가 승인한 목록 밖의 Secret: $ns/$sec"
  kc_args tls-crt "$ns" "$sec"
  # stderr는 버린다(kc_args tls-crt의 함정). 실패 원인은 원문 대신 이 메시지만 낸다.
  got=$(kc "${reply[@]}" 2>/dev/null) || die 11 "읽기 실패: Secret $ns/$sec (kubectl 오류 출력은 Secret 내용을 담을 수 있어 내지 않는다)"
  [[ -n $got ]] || return 3
  read_secrets+=("$ns/$sec")
  [[ $got =~ $re ]] || die 11 "Secret $ns/${sec}의 응답 모양이 다르다(내용은 내지 않는다)"
  sec_uid=${BASH_REMATCH[1]} sec_created=${BASH_REMATCH[2]} b64=${BASH_REMATCH[3]}
  [[ -n $sec_uid && -n $sec_created ]] || die 12 "Secret $ns/${sec}에 UID나 생성 시각이 없다"
  [[ -n $b64 ]] || die 12 "Secret $ns/${sec}에 tls.crt가 비었거나 없다"
  # 함정: $(...)는 NUL을 버려, 깨진 인증서가 NUL만 빠진 온전한 사본으로 검사를 통과한다. 셸 변수에 담기 전에 센다.
  nul=$(printf '%s' "$b64" | base64 -d 2>/dev/null | tr -dc '\000' | wc -c) || die 13 "Secret $ns/${sec}의 tls.crt가 base64가 아니다"
  [[ $nul == 0 ]] || die 13 "Secret $ns/${sec}의 tls.crt에 NUL 바이트가 있다"
  pem=$(printf '%s' "$b64" | base64 -d) || die 13 "Secret $ns/${sec}의 tls.crt를 디코딩하지 못함"
  [[ $pem != *'PRIVATE KEY'* ]] || die 18 "Secret $ns/${sec}의 tls.crt에 개인 키 모양의 블록이 있다"
  printf '%s\n' "$pem" >"$out" || die 11 "임시 파일을 쓰지 못함: ${out##*/}"
}

# git_sha: REF를 커밋으로 푼다. 이 스크립트가 든 저장소에서 읽는다.
repo=
sha=
git_sha() {
  repo=$(git -C "$HERE" rev-parse --show-toplevel) || die 11 "저장소를 찾지 못함"
  sha=$(git -C "$repo" rev-parse --verify --quiet "$git_ref^{commit}") || die 11 "git ref를 읽지 못함: $git_ref"
}

# READ_MAX: 파일 하나를 셸 변수로 받는 상한(바이트). 끝없는 FIFO나 큰 파일을 통째로 받다 메모리가 바닥나면 bash가 2로 죽어
# 사용법 오류처럼 보인다. 클러스터 설정과 신뢰 묶음은 이보다 한참 작다.
READ_MAX=65536
# read_once <파일> <이름> <형식 거절 코드>: 파일을 한 번만 열어 전역 read_data에 바이트 그대로 둔다.
# 열기·읽기 실패는 11, NUL이나 상한 초과는 <형식 거절 코드>로 멈춘다. 검사와 사용이 파일을 따로 열면 FIFO나 그새 바뀐 파일의
# 둘째 읽기가 검사 없이 쓰이므로, 호출자는 read_data만 쓴다.
# 함정: read -d ''는 NUL에서 멈추고 그 뒤를 버린다. 종료 0은 NUL에 닿았거나 상한+1바이트를 채운 것이라 거절하고, 종료 1(EOF)이어도
# 변수가 대입되지 않았으면 읽기 오류(폴더, 읽다 끊긴 터미널)다. 열기 실패도 그룹이 돌지 않아 변수가 비대입으로 남는다.
# 함정: read -n과 ${#}은 로캘의 글자 수를 센다. LC_ALL=C로 바이트를 세게 한다(local이라 함수가 끝나면 되돌아간다).
read_data=
read_once() {
  local f=$1 label=$2 bad=$3 data rc=0 LC_ALL=C
  { IFS= read -r -d '' -n $((READ_MAX + 1)) data || rc=$?; } 2>/dev/null <"$f" && [[ -v data ]] || die 11 "${label}를 읽지 못함"
  ((rc <= 1)) || die 11 "${label}를 읽다 멈춤(read 종료 $rc)"
  ((${#data} <= READ_MAX)) || die "$bad" "${label}가 크기 상한 ${READ_MAX}바이트를 넘는다"
  ((rc == 1)) || die "$bad" "${label}에 NUL 바이트가 있다"
  read_data=$data
}

# parse_env <파일>: KEY="리터럴" 줄만 읽어 전역 env_kv에 둔다. 셸로 source하지 않는다(파일에 든 명령이 이 사용자 권한으로 돌지 않게).
# 빈 줄과 #로 시작하는 줄 말고는 모두 이 꼴이어야 하고, 값에 $·`·\·"가 있거나 같은 키가 두 번이면 20으로 멈춘다. 파일이 없으면 3을 돌려준다.
declare -A env_kv=()
parse_env() {
  local f=$1 line n=0 re='^([A-Z_][A-Z0-9_]*)="([^"$`\\]*)"$'
  local -a lines=()
  env_kv=()
  [[ -e $f ]] || return 3
  read_once "$f" "${f##*/}" 20
  # 끝 개행이 있으면 here-string이 빈 줄 하나를 더하지만 빈 줄은 건너뛴다.
  mapfile -t lines <<<"$read_data" || die 11 "${f##*/}를 줄로 나누지 못함"
  for line in "${lines[@]}"; do
    n=$((n + 1))
    if [[ -z $line || $line == '#'* ]]; then continue; fi
    [[ $line =~ $re ]] || die 20 "${f##*/} ${n}행이 KEY=\"리터럴\" 꼴이 아니다(치환식·따옴표 없는 값은 받지 않는다)"
    [[ -z ${env_kv[${BASH_REMATCH[1]}]+x} ]] || die 20 "${f##*/}에 ${BASH_REMATCH[1]}가 두 번 있다"
    env_kv[${BASH_REMATCH[1]}]=${BASH_REMATCH[2]}
  done
}

# load_cluster_env: 작업 트리의 host/clusters/<이름>.env(머리 주석 "대상 고정")에서 KUBE_CONTEXT·NODE_NAME·NODE_IP를 읽고 기대 주소를 정한다.
load_cluster_env() {
  local rc=0
  parse_env "$repo/host/clusters/$cluster.env" || rc=$?
  ((rc != 3)) || die 2 "모르는 클러스터: $cluster (host/clusters/$cluster.env 없음)"
  kc_ctx=${env_kv[KUBE_CONTEXT]:-}
  node_name=${env_kv[NODE_NAME]:-}
  node_ip=${env_kv[NODE_IP]:-}
  # KUBE_CONTEXT는 kubeconfig 경로에 들어가므로 이름 모양만 받는다.
  [[ $kc_ctx =~ ^[a-z][a-z0-9-]*$ ]] || die 20 "host/clusters/$cluster.env의 KUBE_CONTEXT가 없거나 이름 모양이 아니다"
  [[ -n $node_name ]] || die 20 "host/clusters/$cluster.env에 NODE_NAME이 없다"
  kc_cfg=$HOME/.kube/$kc_ctx.yaml
  expected_server
}

# expected_server: 이 명령을 돌릴 자리의 kubeconfig server를 클러스터마다 정한다. 규칙이 없는 클러스터는 거절한다.
#   vm: docs/runbooks-public/vm.md 3절이 호스트 쪽 사본의 server를 https://<vm.env NODE_IP>:6443으로 바꾼다.
#   prod: host/install.sh(write_user_kubeconfig)가 운영 호스트의 kubeconfig server를 127.0.0.1로 둔다. 관리자 기기 사본의 server는
#     MagicDNS 이름이라 pin_target이 10으로 멈춘다. 그 이름은 저장소에 두지 않으므로(D-23) 관리자 기기용 규칙은 두지 않는다.
#     함정: 127.0.0.1은 어느 기기에서나 자기 자신이라 주소만으로는 운영인지 모른다. 다른 클러스터의 API가 같은 주소로 닿으면
#     load_live의 노드 이름 대조가 첫 조회에서 막는다(시험 Q2).
expected_server() {
  case $cluster in
    vm)
      [[ $node_ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die 20 "host/clusters/vm.env의 NODE_IP가 IPv4 모양이 아니다"
      want_server="https://$node_ip:6443"
      ;;
    prod) want_server="https://127.0.0.1:6443" ;;
    *) die 10 "클러스터 ${cluster}는 기대 API 주소 규칙이 없어 거절한다(expected_server)" ;;
  esac
}

# pin_target: 첫 네트워크 호출 전에 kubeconfig의 API 주소를 기대 주소와 대조하고, 다른 클러스터 kubeconfig와 주소가 겹치지 않는지 본다.
pin_target() {
  [[ -n $want_server ]] || die 10 "기대 주소를 정하기 전에 대상을 고정하려 했다"
  [[ -r $kc_cfg ]] || die 10 "kubeconfig가 없다: $kc_cfg"
  local srv other octx osrv
  srv=$(kubectl config view --kubeconfig "$kc_cfg" --context "$kc_ctx" --minify -o 'jsonpath={.clusters[0].cluster.server}') || die 11 "kubeconfig 읽기 실패: $kc_cfg"
  [[ $srv == "$want_server" ]] || die 10 "kubeconfig $kc_cfg의 API 주소(${srv:-없음})가 기대 주소($want_server)와 다르다. 첫 조회 전에 멈춘다"
  for other in "$repo"/host/clusters/*.env; do
    [[ ${other##*/} != "$cluster.env" ]] || continue
    parse_env "$other"
    octx=${env_kv[KUBE_CONTEXT]:-}
    [[ $octx =~ ^[a-z][a-z0-9-]*$ ]] || die 20 "${other##*/}의 KUBE_CONTEXT가 없거나 이름 모양이 아니다"
    [[ -e $HOME/.kube/$octx.yaml ]] || continue
    osrv=$(kubectl config view --kubeconfig "$HOME/.kube/$octx.yaml" --minify -o 'jsonpath={.clusters[0].cluster.server}') || die 11 "다른 클러스터 kubeconfig 읽기 실패: ${other##*/}"
    [[ $osrv != "$srv" ]] || die 10 "다른 클러스터(${other##*/})의 kubeconfig가 같은 API 주소 $srv를 쓴다"
  done
  kc_server=$want_server
}

# load_bundle_file: read_once로 한 번 읽은 바이트에서 개인 키 모양을 본 뒤, 검사한 그 바이트만 $SCR/bundle.pem에 쓴다.
# 함정: $(...)는 끝 개행을 버려 바이트가 달라진다.
load_bundle_file() {
  read_once "$bundle_file" "묶음 파일 $bundle_file" 13
  [[ $read_data != *'PRIVATE KEY'* ]] || die 18 "개인 키 모양의 블록이 있다: ${bundle_file##*/}"
  printf '%s' "$read_data" >"$SCR/bundle.pem"
  say "묶음 출처: 파일 $bundle_file"
}

# load_bundle_git: render_expect가 푼 REF의 values-<이름>.yaml에서 묶음을 $SCR/bundle.pem에 바이트 그대로 둔다. 개인 키 모양인지는 쓰기 전에 본다.
load_bundle_git() {
  local bjson
  bjson=$(yq -o=json '.cluster.olive.trustBundlePem' "$SCR/git/platform/root/values-$cluster.yaml") || die 11 "values-$cluster.yaml을 읽지 못함"
  jq_is 'type == "string"' <<<"$bjson" || die 12 "cluster.olive.trustBundlePem이 없다"
  jq_is 'contains("PRIVATE KEY") | not' <<<"$bjson" || die 18 "Git 묶음에 개인 키 모양의 블록이 있다"
  jq -j '.' <<<"$bjson" >"$SCR/bundle.pem" || die 11 "jq 실패"
  say "묶음 출처: $git_ref = $sha platform/root/values-$cluster.yaml cluster.olive.trustBundlePem"
}

# read_bundle_fps: $SCR/bundle.pem이 인증서 PEM만 든 것을 확인하고, 장마다 $SCR/bundle-NNN.pem으로 나눠 지문을 전역 bundle_fps에 같은 순서로 둔다.
# 만료와 승인 지문은 보지 않는다(check_bundle이 본다).
bundle_fps=()
read_bundle_fps() {
  local n p f
  n=$(pem_certs "$SCR/bundle.pem") || exit $?
  split_certs "$SCR/bundle.pem" bundle
  for p in "$SCR"/bundle-*.pem; do
    f=$(fp_of "$p") || exit $?
    bundle_fps+=("$f")
  done
  ((${#bundle_fps[@]} == n)) || die 13 "나눈 수(${#bundle_fps[@]})와 센 수($n)가 다르다"
}

# 조건 5: 묶음의 인증서 수, 각 만료, 각 지문이 --expect-fp(클러스터와 독립된 승인 목록) 안인지.
check_bundle() {
  local p f e i=0
  read_bundle_fps
  for p in "$SCR"/bundle-*.pem; do
    f=${bundle_fps[i]}
    i=$((i + 1))
    e=$(enddate_of "$p") || exit $?
    openssl x509 -in "$p" -noout -checkend 0 >/dev/null || die 16 "묶음 인증서가 만료됨: $f (만료 $e)"
    in_list "$f" "${expect_fps[@]}" || die 16 "묶음 인증서 지문이 --expect-fp 목록 밖이다: $f"
    p=${p##*/}
    say "  묶음 인증서 ${p%.pem}: 지문 $f, 만료 $e"
  done
  say "조건 5 통과: 묶음 인증서 ${#bundle_fps[@]}장, 모두 만료 전, 모두 --expect-fp 안"
}

# render_expect: REF의 차트를 렌더해 기대 대상을 $SCR/expect.json에 둔다. 그 클러스터에서 올리브가 꺼져 있으면 빈 목록이다.
render_expect() {
  mkdir -p "$SCR/git"
  git -C "$repo" archive "$sha" platform/root platform/olive | tar -x -C "$SCR/git" || die 11 "git archive 실패"
  [[ -r $SCR/git/platform/root/values-$cluster.yaml ]] || die 2 "모르는 클러스터: $cluster ($git_ref에 platform/root/values-$cluster.yaml 없음)"
  helm template root "$SCR/git/platform/root" -f "$SCR/git/platform/root/values-$cluster.yaml" >"$SCR/root.yaml" 2>"$SCR/helm.err" || die 11 "root 렌더 실패: $(<"$SCR/helm.err")"
  yq 'select(.kind == "Application" and .metadata.name == "olive") | .spec.source.helm.valuesObject' "$SCR/root.yaml" >"$SCR/olive-values.yaml" || die 11 "yq 실패"
  if [[ -s $SCR/olive-values.yaml && $(<"$SCR/olive-values.yaml") != null ]]; then
    helm template olive "$SCR/git/platform/olive" -f "$SCR/olive-values.yaml" >"$SCR/olive.yaml" 2>"$SCR/helm.err" || die 11 "olive 렌더 실패: $(<"$SCR/helm.err")"
  else
    : >"$SCR/olive.yaml"
  fi
  yq -o=json -I=0 'select(. != null)' "$SCR/olive.yaml" | jq -s --arg cans "$CA_NS" --arg k "$TRUST_KEY" "$OLIVE_PKI_JQ"'
    def need($v; $what): if ($v // "") == "" then error("렌더에 빈 필드: \($what)") else $v end;
    ([.[] | select(.kind == "ClusterIssuer" and ((olive_cluster_issuer and .spec.ca != null) | not)) | .metadata.name]) as $bad_iss
    | if ($bad_iss | length) > 0 then error("렌더의 ClusterIssuer가 올리브 고르기 규칙(OLIVE_PKI_JQ)에 맞지 않거나 spec.ca가 없다: \($bad_iss | join(","))") else . end
    | ([.[] | select(.kind == "Certificate" and .metadata.namespace == $cans and (olive_ca_certificate | not)) | .metadata.name]) as $bad_ca
    | if ($bad_ca | length) > 0 then error("렌더의 발급 기관 Certificate가 올리브 고르기 규칙(OLIVE_PKI_JQ)에 맞지 않는다: \($bad_ca | join(","))") else . end
    |
    ([.[] | select(.kind == "ClusterIssuer" and .spec.ca != null) | {name: .metadata.name, secret: need(.spec.ca.secretName; "ClusterIssuer \(.metadata.name) spec.ca.secretName")}] | sort) as $iss
    | {issuers: $iss,
       leaves: ([.[] | select(.kind == "Certificate" and .spec.issuerRef.kind == "ClusterIssuer")
                 | [need(.metadata.namespace; "namespace"), .metadata.name, need(.spec.secretName; "\(.metadata.name) secretName"), need(.spec.duration; "\(.metadata.name) duration"), .spec.issuerRef.name]] | sort),
       trust: ([.[] | select(.kind == "ConfigMap" and .data[$k] != null) | "\(.metadata.namespace)/\(.metadata.name)"] | sort),
       cacerts: [.[] | select(.kind == "Certificate" and .metadata.namespace == $cans) | select(.spec.secretName as $s | $iss | any(.secret == $s))
                 | {name: .metadata.name, secret: .spec.secretName, cn: need(.spec.commonName; "Certificate \(.metadata.name) spec.commonName")}],
       leafdecl: ([.[] | select(.kind == "Certificate" and .spec.issuerRef.kind == "ClusterIssuer")
                   | {key: "\(.metadata.namespace)/\(.metadata.name)",
                      value: {cn: (.spec.commonName // ""), dns: (.spec.dnsNames // []), uris: (.spec.uris // []), usages: (.spec.usages // [])}}] | from_entries),
       ca_all: ([.[] | select(.kind == "Certificate" and .metadata.namespace == $cans) | [.metadata.name, (.spec.secretName // "")]] | sort),
       policies: ([.[] | select(.kind == "CertificateRequestPolicy") | [.metadata.name, (.spec.selector.issuerRef.name // ""), (.spec.selector.issuerRef.kind // ""), (.spec.selector.issuerRef.group // "")]] | sort)}' >"$SCR/expect.json" || die 19 "렌더에서 기대 대상을 뽑지 못함"
  local nl ni nt
  nl=$(jq '.leaves | length' "$SCR/expect.json") || die 11 "jq 실패"
  ni=$(jq '.issuers | length' "$SCR/expect.json") || die 11 "jq 실패"
  nt=$(jq '.trust | length' "$SCR/expect.json") || die 11 "jq 실패"
  say "기대 대상: $git_ref = $sha 렌더(root values-$cluster.yaml → olive). leaf ${nl}개, 발급 기관 ${ni}개, 신뢰 묶음 ConfigMap ${nt}개"
}

# render_targets: 렌더에서 읽기를 승인받을 Secret(모든 세대의 발급 기관 + leaf)을 정렬한 JSON 배열로 낸다. leaf가 없으면 [].
# 서명하지 않는 세대도 넣는 까닭: 교체 중 새 세대의 공개 키를 옛 세대와 비교하고(조건 10) UID를 기록하려면(조건 3) 그 세대도 읽어야 한다.
render_targets() {
  jq -c --arg ns "$CA_NS" '
    (.leaves | map(.[4]) | unique) as $sig
    | if ($sig | length) == 0 then []
      elif ($sig | length) != 1 then error("렌더의 leaf가 발급 기관 하나를 가리키지 않는다: \($sig | join(","))")
      elif (.issuers | any(.name == $sig[0]) | not) then error("렌더의 leaf가 가리키는 발급 기관이 렌더에 없다: \($sig[0])")
      else [(.issuers[] | "\($ns)/\(.secret)"), (.leaves[] | "\(.[0])/\(.[2])")] | sort end' "$SCR/expect.json"
}
approved_json() { approved_secrets "$cluster" | jq -Rsc 'split("\n") | map(select(. != "")) | sort'; }

# same_set <이름> <코드> <기대 JSON 배열> <실제 JSON 배열>: 빠짐·더함을 출력하고 다르면 멈춘다.
same_set() {
  local what=$1 code=$2 diff
  diff=$(jq -nr --argjson e "$3" --argjson a "$4" '($e - $a) as $miss | ($a - $e) as $extra
    | if ($miss | length) == 0 and ($extra | length) == 0 then empty
      else "빠짐: \($miss | map(if type == "array" then join("/") else tostring end) | join(", ")); 더함: \($extra | map(if type == "array" then join("/") else tostring end) | join(", "))" end') || die 11 "jq 실패"
  [[ -z $diff ]] || die "$code" "${what}가 Git 렌더와 다르다. $diff"
}

cmd_bundle() {
  load_bundle_file
  check_bundle
  say "결과: 묶음 통과"
}

cmd_targets() {
  git_sha
  render_expect
  local rt fixed
  rt=$(render_targets) || die 19 "렌더에서 읽을 대상을 뽑지 못함"
  fixed=$(approved_json) || die 11 "jq 실패"
  say "렌더의 읽을 Secret: $rt"
  say "승인 목록: $fixed"
  [[ $rt == "$fixed" ]] || die 23 "클러스터 $cluster: 렌더의 읽을 Secret이 승인 목록과 다르다"
  say "결과: 같음"
}

# load_render: 도구와 클러스터 설정을 보고 REF를 렌더한다. 발급 기관이나 leaf가 없는 렌더는 19다.
load_render() {
  local x
  for x in openssl jq yq git helm kubectl; do command -v "$x" >/dev/null || die 11 "도구 없음: $x"; done
  git_sha
  load_cluster_env
  render_expect
  jq_is '(.issuers | length) > 0 and (.leaves | length) > 0' "$SCR/expect.json" || die 19 "렌더에 발급 기관·leaf가 없다(클러스터 $cluster에서 올리브 인증서가 꺼져 있다)"
}

# load_live: 대상을 고정하고, 실제 발급 기관·leaf가 렌더와 같은지 본 뒤 지금 서명하는 발급 기관을 정한다(조건 1·3). 아래 전역에 둔다.
act_iss=
act_leaves=
expected_leaf_count=
issuer=
ca_secret=
load_live() {
  # 대상: 주소 고정, 노드 이름 대조. 첫 네트워크 호출 전에 주소를 본다.
  pin_target
  rd "$SCR/nodes.txt" nodes
  [[ "$(<"$SCR/nodes.txt")" == "$node_name" ]] || die 10 "노드가 $node_name 하나가 아니다: $(<"$SCR/nodes.txt")"
  say "대상: 클러스터 $cluster, context $kc_ctx, API $kc_server, 노드 $node_name"

  # 조건 1·3: 실제 발급 기관·leaf가 렌더와 정확히 같다. 빈 필드는 셸로 넘기기 전에 jq에서 멈춘다.
  rd "$SCR/issuers.json" issuers
  rd "$SCR/certs.json" certs
  # 함정: 배열 대입·for 목록·산술 비교·함수 인자 안의 $(...) 실패는 버려진다. 먼저 변수로 받아 실패를 11로 낸다.
  local exp_iss exp_leaves empty_fields
  # 쓰는 절차 조건 8(폐기)도 여기서 본다: 라벨이 빠진 채 남은 옛 세대 ClusterIssuer도 고르므로 렌더에 없으면 더함으로 19다.
  act_iss=$(jq -c "$OLIVE_PKI_JQ"'[.items[] | select(olive_cluster_issuer) | {name: .metadata.name, secret: (.spec.ca.secretName // "")}] | sort' "$SCR/issuers.json") || die 11 "jq 실패"
  exp_iss=$(jq -c .issuers "$SCR/expect.json") || die 11 "기대 발급 기관 jq 실패"
  same_set "올리브 ClusterIssuer(이름·spec.ca.secretName)" 19 "$exp_iss" "$act_iss"
  # 빈 필드(12)와 jq 실패(11)를 가르려고 뽑기와 빈 칸 찾기를 나눈다.
  act_leaves=$(jq -c --argjson iss "$act_iss" "$OLIVE_PKI_JQ"'
      ($iss | map(.name)) as $olive
      | [.items[] | select(.spec.issuerRef.kind == "ClusterIssuer" and ((.spec.issuerRef.group | cm_group) == "cert-manager.io"))
         | select(.spec.issuerRef.name as $n | ($olive | index($n)) or ($n | startswith("olive-")))
         | [.metadata.namespace, .metadata.name, (.spec.secretName // ""), (.spec.duration // ""), .spec.issuerRef.name]] | sort' "$SCR/certs.json") || die 11 "Certificate 목록 jq 실패"
  empty_fields=$(jq -r '.[] | select(.[2] == "" or .[3] == "") | "\(.[0])/\(.[1])"' <<<"$act_leaves") || die 11 "빈 필드 jq 실패"
  [[ -z $empty_fields ]] || die 12 "Certificate 필수 필드가 비었다(spec.secretName·spec.duration): ${empty_fields//$'\n'/ }"
  exp_leaves=$(jq -c .leaves "$SCR/expect.json") || die 11 "기대 leaf jq 실패"
  same_set "올리브 ClusterIssuer를 가리키는 Certificate(ns/이름/secretName/duration/발급 기관)" 19 "$exp_leaves" "$act_leaves"
  local sig_txt
  sig_txt=$(jq -r 'map(.[4]) | unique | .[]' <<<"$act_leaves") || die 11 "jq 실패"
  local -a signing=()
  [[ -z $sig_txt ]] || mapfile -t signing <<<"$sig_txt"
  ((${#signing[@]} == 1)) || die 19 "leaf가 발급 기관 하나를 가리키지 않는다: ${signing[*]}"
  issuer=${signing[0]}
  ca_secret=$(jq -r --arg n "$issuer" '.[] | select(.name == $n) | .secret' <<<"$act_iss") || die 11 "jq 실패"
  expected_leaf_count=$(jq length <<<"$act_leaves") || die 11 "leaf 수 확인 실패"
  say "조건 1·3 통과: leaf ${expected_leaf_count}개(Git 렌더와 같음)가 ClusterIssuer ${issuer}를 가리키고, 그 spec.ca.secretName은 $CA_NS/$ca_secret"
}

# signing_ca_cert: 서명하는 발급 기관의 Certificate를 렌더에서 정하고, 실제 목록에 ns·이름·spec.secretName이 모두 맞는 것이 정확히 한 건인지 본다.
# 전역 ca_cert(이름)와 ca_after(그 status.notAfter, 없으면 빈 값)를 둔다. load_live 뒤에 부른다.
ca_cert=
ca_after=
signing_ca_cert() {
  ca_cert=$(jq -r --arg s "$ca_secret" '.cacerts[] | select(.secret == $s) | .name' "$SCR/expect.json") || die 11 "jq 실패"
  [[ -n $ca_cert ]] || die 19 "렌더에 $CA_NS/${ca_secret}을 내는 Certificate가 없다"
  # 실제 목록에서 ns·이름·spec.secretName이 모두 맞는 발급 기관 Certificate가 정확히 한 건일 때만 그 만료를 쓴다.
  ca_after=$(jq -r --arg ns "$CA_NS" --arg n "$ca_cert" --arg s "$ca_secret" '[.items[] | select(.metadata.namespace == $ns and .metadata.name == $n and .spec.secretName == $s)]
      | if length != 1 then "MISMATCH" else (.[0].status.notAfter // "") end' "$SCR/certs.json") || die 11 "jq 실패"
  [[ $ca_after != MISMATCH ]] || die 19 "실제 발급 기관 Certificate $CA_NS/${ca_cert}(spec.secretName ${ca_secret})가 정확히 한 건이 아니다"
}

# match_ca_list: load_live 뒤에 부른다.
# 쓰는 절차 조건 8: cert-manager 네임스페이스의 올리브 발급 기관 Certificate 목록이 렌더와 같다. 옛 세대를 값에서 뺀 뒤 지워지지 않고
# 남은 Certificate는 Secret에 새 키를 다시 낼 수 있다. 고르는 규칙은 ClusterIssuer와 같은 원천(OLIVE_PKI_JQ olive_ca_certificate)이다.
match_ca_list() {
  local act_ca exp_ca nca
  act_ca=$(jq -c --arg ns "$CA_NS" "$OLIVE_PKI_JQ"'[.items[] | select(.metadata.namespace == $ns) | select(olive_ca_certificate)
      | [.metadata.name, (.spec.secretName // "")]] | sort' "$SCR/certs.json") || die 11 "발급 기관 Certificate 목록 jq 실패"
  exp_ca=$(jq -c .ca_all "$SCR/expect.json") || die 11 "기대 발급 기관 Certificate jq 실패"
  same_set "$CA_NS 네임스페이스의 올리브 발급 기관 Certificate(이름/secretName)" 19 "$exp_ca" "$act_ca"
  nca=$(jq length <<<"$act_ca") || die 11 "발급 기관 Certificate 수 확인 실패"
  say "조건 8(폐기) 통과: $CA_NS 네임스페이스의 올리브 발급 기관 Certificate ${nca}개가 Git 렌더와 같다"
}

# match_approved: 첫 Secret 요청 전에 세 목록(승인 목록, Git 렌더, 실제의 발급 기관 + leaf)을 대조한다. 모두 같을 때만 전역 approved를 채워
# 두고 돌아온다(tls_crt는 approved에 있는 것만 읽는다). 정렬만 하고 중복은 지우지 않아 이름 교체·추가·누락·중복이 모두 다름으로 잡힌다.
approved=()
match_approved() {
  local fixed render_t actual_t approved_txt
  approved_txt=$(approved_secrets "$cluster")
  [[ -n $approved_txt ]] || die 23 "클러스터 ${cluster}에는 관리자가 승인한 Secret 목록이 없다(approved_secrets)"
  fixed=$(approved_json) || die 11 "jq 실패"
  render_t=$(render_targets) || die 19 "렌더에서 읽을 대상을 뽑지 못함"
  actual_t=$(jq -c --arg ns "$CA_NS" --argjson iss "$act_iss" '[($iss[] | "\($ns)/\(.secret)"), (.[] | "\(.[0])/\(.[2])")] | sort' <<<"$act_leaves") || die 11 "jq 실패"
  [[ $render_t == "$fixed" ]] || die 23 "Git 렌더의 읽을 대상이 승인 목록과 다르다. 렌더 $render_t, 승인 $fixed"
  [[ $actual_t == "$fixed" ]] || die 23 "실제로 읽을 대상이 승인 목록과 다르다. 실제 $actual_t, 승인 $fixed"
  mapfile -t approved <<<"$approved_txt"
}

# can_read_ca <secret>: 조건 7. 발급 기관 Secret get 권한. 종료 코드와 출력이 함께 맞아야 한다.
can_read_ca() {
  local ans rc
  kc_args can-i "$1"
  ans=$(kc "${reply[@]}" 2>&1) && rc=0 || rc=$?
  if [[ $rc == 0 && $ans == yes ]]; then
    :
  elif [[ $rc == 1 && $ans == no* ]]; then
    die 22 "이 주체에 $CA_NS/$1 get 권한이 없다"
  else
    die 11 "권한 확인 실패(rc $rc): $ans"
  fi
  say "조건 7 확인: 이 주체는 $CA_NS/$1 get 권한이 있다. 같은 권한으로 tls.key도 읽을 수 있는 주체다"
}

# subject_of <PEM>: openssl이 낸 "subject=..." 한 줄. 빈 subject는 "subject="이고, 값 안의 쉼표·제어 문자는 이스케이프돼 칸이 섞이지 않는다.
subject_of() { openssl x509 -in "$1" -noout -subject -nameopt RFC2253 || die 13 "subject를 읽지 못함: ${1##*/}"; }

# leaf_diff <PEM> <선언 JSON {cn, dns, uris, usages}>: 선언과 다른 칸 이름을 ", "로 이어 낸다. 같으면 빈 값이다.
# 함정: SAN은 openssl의 글 출력("DNS:a, URI:b")으로 가르지 않는다. 이름 하나에 ", URI:..."가 들어 있으면 두 이름과 글자가 같아진다.
# 그래서 SAN 확장의 DER을 asn1parse로 꺼내 (태그, 바이트) 단위로 견준다. 태그 0x82가 DNS, 0x86이 URI이고 그 밖의 태그는 모두 "더 있는 이름"이다.
# 용도 이름은 openssl이 정해진 글자로 내므로 글 출력을 ", "로 나눠 통째로 견준다. 선언의 용도 가운데 아래 표에 없는 것은 다름으로 낸다.
leaf_diff() {
  local f=$1 subj asn san ku eku
  subj=$(subject_of "$f") || exit $?
  asn=$(openssl x509 -in "$f" -outform DER | openssl asn1parse -inform DER) || die 13 "DER을 읽지 못함: ${f##*/}"
  # SAN 확장의 OBJECT 줄 다음에 오는 첫 OCTET STRING이 확장 값이다(사이에 critical 표시가 낄 수 있다). 확장이 둘이면 거절한다.
  san=$(awk '/prim: OBJECT +:X509v3 Subject Alternative Name$/ { n++; want = 1; next }
      want && /prim: OCTET STRING +\[HEX DUMP\]:/ { sub(/.*\[HEX DUMP\]:/, ""); print; want = 0 }
      END { if (n > 1) exit 3 }' <<<"$asn") || die 13 "subjectAltName 확장을 하나로 정하지 못함: ${f##*/}"
  ku=$(openssl x509 -in "$f" -noout -ext keyUsage 2>/dev/null) || die 13 "keyUsage를 읽지 못함: ${f##*/}"
  eku=$(openssl x509 -in "$f" -noout -ext extendedKeyUsage 2>/dev/null) || die 13 "extendedKeyUsage를 읽지 못함: ${f##*/}"
  jq -rn --argjson d "$2" --arg subj "$subj" --arg san "$san" --arg ku "$ku" --arg eku "$eku" '
    def hexbytes: explode | map(if . >= 97 then . - 87 elif . >= 65 then . - 55 else . - 48 end) | [range(0; length; 2) as $i | .[$i] * 16 + .[$i + 1]];
    def der_len($b; $p): if $b[$p] < 128 then [$b[$p], $p + 1]
      else ($b[$p] - 128) as $k | [(reduce $b[$p + 1:$p + 1 + $k][] as $x (0; . * 256 + $x)), $p + 1 + $k] end;
    def der_items($b; $p): if $p >= ($b | length) then []
      else der_len($b; $p + 1) as [$n, $q] | [[$b[$p], $b[$q:$q + $n]]] + der_items($b; $q + $n) end;
    # 첫 줄은 확장 이름이다. 확장이 없으면 값 줄이 없어 빈 목록이다.
    def ext_values: split("\n")[1:] | map(sub("^ +"; "") | sub(" +$"; "") | split(", ")) | add // [];
    {"digital signature": {ku: "Digital Signature"}, "server auth": {eku: "TLS Web Server Authentication"},
     "client auth": {eku: "TLS Web Client Authentication"}} as $map
    | ($san | hexbytes) as $b
    | (if ($b | length) == 0 then [] elif $b[0] != 48 then error("SAN이 SEQUENCE가 아니다")
       else der_len($b; 1) as [$n, $q] | if $q + $n != ($b | length) then error("SAN 길이가 맞지 않는다") else der_items($b; $q) end end) as $names
    | def of_tag($t): [$names[] | select(.[0] == $t) | .[1]] | sort;
      [ if $subj != (if $d.cn == "" then "subject=" else "subject=CN=\($d.cn)" end) then "subject" else empty end,
        if of_tag(130) != ([$d.dns[] | explode] | sort) then "DNS 이름" else empty end,
        if of_tag(134) != ([$d.uris[] | explode] | sort) then "URI" else empty end,
        if any($names[]; .[0] != 130 and .[0] != 134) then "그 밖의 SAN" else empty end,
        if any($d.usages[]; $map[.] == null) then "선언에 모르는 용도" else empty end,
        if ($ku | ext_values | sort) != ([$d.usages[] | $map[.].ku // empty] | sort) then "keyUsage" else empty end,
        if ($eku | ext_values | sort) != ([$d.usages[] | $map[.].eku // empty] | sort) then "extendedKeyUsage" else empty end
      ] | join(", ")' || die 13 "인증서의 이름·용도를 대조하지 못함: ${f##*/}"
}

# read_ca <secret>: 발급 기관 Secret의 인증서 한 장을 $SCR/ca-<secret>.pem에 둔다. 모든 세대에서 CA 인증서이고 subject가 렌더의 그 세대
# Certificate commonName인지 본다. UID·생성 시각은 tls_crt의 전역에 남는다.
read_ca() {
  local n rc=0 bc cn subj
  tls_crt "$CA_NS" "$1" "$SCR/ca-$1.pem" || rc=$?
  ((rc != 3)) || die 25 "렌더의 발급 기관 Secret $CA_NS/$1이 클러스터에 없다(단건 GET NotFound)"
  n=$(pem_certs "$SCR/ca-$1.pem") || exit $?
  [[ $n == 1 ]] || die 13 "발급 기관 $CA_NS/${1}의 tls.crt가 인증서 한 장이 아니다(${n}장)"
  bc=$(openssl x509 -in "$SCR/ca-$1.pem" -noout -ext basicConstraints 2>/dev/null) || die 13 "발급 기관 $CA_NS/${1}의 basicConstraints를 읽지 못함"
  [[ $bc == *CA:TRUE* ]] || die 13 "발급 기관 $CA_NS/${1}의 tls.crt가 CA 인증서가 아니다"
  cn=$(jq -r --arg s "$1" '[.cacerts[] | select(.secret == $s) | .cn] | if length == 1 then .[0] else "" end' "$SCR/expect.json") || die 11 "jq 실패"
  [[ -n $cn ]] || die 19 "렌더에 $CA_NS/${1}을 내는 Certificate가 정확히 하나가 아니다"
  subj=$(subject_of "$SCR/ca-$1.pem") || exit $?
  [[ $subj == "subject=CN=$cn" ]] || die 19 "발급 기관 $CA_NS/${1}의 인증서 CN이 렌더의 선언($cn)과 다르다: ${subj#subject=}"
}

# verify_leaf <발급 기관 PEM> <ns> <이름> <secret> <선언 수명>: 조건 2·3. leaf Secret은 렌더와 같은 spec.secretName에서 읽고, 서명하는 발급
# 기관 한 장만 믿고 검증한 뒤, 이름과 용도를 렌더의 그 leaf 선언과 대조한다(leaf_diff).
verify_leaf() {
  local ca_file=$1 ns=$2 name=$3 sec=$4 dur=$5 n bc v end decl diff rc=0
  tls_crt "$ns" "$sec" "$SCR/leaf.pem" || rc=$?
  ((rc != 3)) || die 11 "leaf Secret $ns/$sec이 클러스터에 없다(단건 GET NotFound)"
  n=$(pem_certs "$SCR/leaf.pem") || exit $?
  [[ $n == 1 ]] || die 13 "leaf $ns/${sec}의 tls.crt가 인증서 한 장이 아니다(${n}장)"
  # openssl verify는 믿는 인증서 자체도 통과시킨다. leaf 자리에 CA 인증서(발급 기관 자신 포함)가 있으면 leaf가 없는 것이다.
  bc=$(openssl x509 -in "$SCR/leaf.pem" -noout -ext basicConstraints 2>/dev/null) || die 13 "leaf $ns/${sec}의 basicConstraints를 읽지 못함"
  [[ $bc != *CA:TRUE* ]] || die 13 "leaf $ns/${sec}의 tls.crt가 CA 인증서다"
  v=$(openssl verify -no-CApath -no-CAstore -CAfile "$ca_file" "$SCR/leaf.pem" 2>&1) || die 14 "leaf $ns/${sec}이 발급 기관 $issuer 한 장으로 검증되지 않는다: $v"
  decl=$(jq -c --arg id "$ns/$name" '.leafdecl[$id] // empty' "$SCR/expect.json") || die 11 "jq 실패"
  [[ -n $decl ]] || die 19 "렌더에 leaf $ns/$name 선언이 없다"
  diff=$(leaf_diff "$SCR/leaf.pem" "$decl") || exit $?
  [[ -z $diff ]] || die 19 "leaf $ns/${sec}의 인증서가 렌더의 Certificate $ns/$name 선언과 다르다: $diff"
  end=$(enddate_of "$SCR/leaf.pem") || exit $?
  say "  leaf $ns/$name (Secret $sec): 검증 OK, 선언 수명 $dur, 만료 $end"
  rm -f -- "$SCR/leaf.pem"
}

# cmd_ca_cert: 머리 주석 "ca-cert".
cmd_ca_cert() {
  local ca_pem subject end fp pem leaf_row lns lname lsec ldur origin
  load_render
  # 묶음은 첫 네트워크 호출 전에 읽는다. 깨진 묶음과 빈 묶음의 --rebuilt는 Secret을 읽기 전에 멈춘다.
  load_bundle_git
  if [[ -s $SCR/bundle.pem ]]; then
    read_bundle_fps
  else
    ((!rebuilt)) || die 19 "--rebuilt를 줬지만 git ref $git_ref 렌더의 신뢰 묶음이 비었다. 처음 발급이면 --rebuilt 없이 부른다"
  fi
  load_live
  signing_ca_cert
  match_ca_list
  match_approved
  leaf_row=$(jq -r --arg id "$SUPERVISOR_LEAF" '.[] | select("\(.[0])/\(.[1])" == $id) | join("\u001f")' <<<"$act_leaves") || die 11 "감독 leaf jq 실패"
  [[ -n $leaf_row ]] || die 19 "렌더에 감독 leaf $SUPERVISOR_LEAF이 없다"
  IFS=$'\x1f' read -r lns lname lsec ldur _ <<<"$leaf_row"
  say "읽을 Secret(승인 목록 ${#approved[@]}개 = Git 렌더 = 실제, 그 가운데 둘): $CA_NS/$ca_secret $lns/$lsec"
  can_read_ca "$ca_secret"
  read_ca "$ca_secret"
  ca_pem=$SCR/ca-$ca_secret.pem
  verify_leaf "$ca_pem" "$lns" "$lname" "$lsec" "$ldur"
  subject=$(openssl x509 -in "$ca_pem" -noout -subject) || die 13 "subject를 읽지 못함"
  end=$(enddate_of "$ca_pem") || exit $?
  fp=$(fp_of "$ca_pem") || exit $?
  # 읽은 글자를 그대로 내지 않고 인증서로 읽어 다시 쓴다. tls.crt에 인증서 말고 다른 글자가 섞여 있어도 출력에는 인증서 한 장만 실린다.
  pem=$(openssl x509 -in "$ca_pem") || die 13 "발급 기관 인증서를 다시 쓰지 못함"
  say "읽은 Secret ${#read_secrets[@]}개: ${read_secrets[*]}"
  say "발급 기관: $issuer ($CA_NS/$ca_secret)"
  say "  $subject"
  say "  만료: $end"
  say "  SHA256 지문: $fp"
  if ((${#bundle_fps[@]} == 0)); then
    origin="Git 신뢰 묶음이 비어 있어 견주지 않았다"
  elif in_list "$fp" "${bundle_fps[@]}"; then
    ((!rebuilt)) || die 19 "--rebuilt를 줬지만 서명하는 발급 기관($fp)이 Git 신뢰 묶음에 있다. --rebuilt 없이 부른다"
    origin="Git 신뢰 묶음에 있는 발급 기관"
  else
    ((rebuilt)) || die 16 "서명하는 발급 기관의 지문이 $git_ref 렌더의 Git 신뢰 묶음에 없다: $fp. 클러스터를 다시 만들어 Git에 옛 묶음이 남았거나, 발급 기관 인증서가 같은 키로 갱신됐거나, 발급 기관이 뜻밖에 바뀌었다. 클러스터를 다시 만든 것이 맞을 때만 --rebuilt를 붙여 다시 부른다. 같은 키 갱신에는 붙이지 않고 docs/runbooks-public/rotate.md 3i '쓰는 절차가 지켜야 할 조건' 7을 따른다"
    origin="--rebuilt: Git 묶음에 없는 발급 기관"
  fi
  say "결과: 통과($origin). 아래는 이 발급 기관의 공개 인증서다"
  say "$pem"
}

cmd_check() {
  local with_secrets=$1
  load_render
  jq_is '(.trust | length) > 0' "$SCR/expect.json" || die 19 "렌더에 신뢰 묶음 ConfigMap이 없다(클러스터 $cluster의 cluster.olive.trustBundlePem이 비었다. 발급 기관 인증서는 ca-cert로 읽는다)"
  load_live
  rd "$SCR/trust.json" trust
  rd "$SCR/policies.json" policies
  rd "$SCR/requests.json" requests

  # 조건 4(Secret 없이): 발급 기관 Certificate의 status.notAfter와 leaf 선언 수명 최댓값.
  local max_s=0 s d ca_after_s now_s durs nd=0
  local -a dur_list=()
  durs=$(jq -r '.[] | .[3]' <<<"$act_leaves") || die 11 "jq 실패"
  [[ -z $durs ]] || mapfile -t dur_list <<<"$durs"
  for d in "${dur_list[@]}"; do
    s=$(dur_s "$d") || exit $?
    ((s <= max_s)) || max_s=$s
    nd=$((nd + 1))
  done
  ((nd == expected_leaf_count)) || die 11 "leaf 수명 ${nd}개만 읽었다"
  signing_ca_cert
  [[ -n $ca_after ]] || die 12 "발급 기관 Certificate $CA_NS/${ca_cert}에 status.notAfter가 없다"
  ca_after_s=$(date -u -d "$ca_after" +%s) || die 13 "만료 시각을 읽지 못함: $ca_after"
  now_s=$(date -u +%s)
  ((ca_after_s - now_s > max_s)) || die 15 "발급 기관 남은 기간 $(((ca_after_s - now_s) / 86400))일이 leaf 최대 수명 $((max_s / 3600))h보다 짧다(Certificate status)"
  say "조건 4 통과(Certificate status): 발급 기관 남은 기간 $(((ca_after_s - now_s) / 86400))일 > leaf 최대 수명 $((max_s / 3600))h"

  match_ca_list

  # 쓰는 절차 조건 11: 승인 규칙. 라벨 없는 규칙이나 와일드카드·빈 issuerRef 규칙도 올리브 ClusterIssuer를 고를 수 있어 함께 센다
  # (approver-policy는 selector.issuerRef의 칸에 *를 받고 빈 칸은 모두를 고른다).
  local act_pol exp_pol npol
  act_pol=$(jq -c --argjson iss "$act_iss" '
      def glob($p; $s): ($p // "*") as $q | $s | test("^" + ($q | gsub("(?<c>[.+?^$()|\\[\\]{}\\\\])"; "\\\(.c)") | gsub("\\*"; ".*")) + "$");
      ($iss | map(.name)) as $olive
      | [.items[] | (.spec.selector.issuerRef // null) as $r
         | select(.metadata.labels["app.kubernetes.io/part-of"] == "olive" or $r == null
             or (($olive | any(. as $n | glob($r.name; $n))) and glob($r.kind; "ClusterIssuer") and glob($r.group; "cert-manager.io")))
         | [.metadata.name, ($r.name // ""), ($r.kind // ""), ($r.group // "")]] | sort' "$SCR/policies.json") || die 11 "승인 규칙 목록 jq 실패"
  exp_pol=$(jq -c .policies "$SCR/expect.json") || die 11 "기대 승인 규칙 jq 실패"
  same_set "올리브 발급 기관을 고르는 승인 규칙(이름/issuerRef 이름/kind/group)" 26 "$exp_pol" "$act_pol"
  npol=$(jq length <<<"$act_pol") || die 11 "승인 규칙 수 확인 실패"
  say "조건 11 통과(승인 규칙): 올리브 발급 기관을 고르는 규칙 ${npol}개의 spec.selector.issuerRef가 Git 렌더와 같다"

  # 조건 11(승인 사유): leaf마다 최신 CertificateRequest. 요청은 그 Certificate UID를 controller 소유자로 가리키는 것만 본다(직접 낸 요청은
  # 소유자가 없어 섞이지 않는다). 최신은 cert-manager가 Certificate마다 1씩 올리는 주석 cert-manager.io/certificate-revision이 가장 큰
  # 것이다. 생성 시각은 초 단위라 같은 초의 요청을 가르지 못하고 목록 순서는 보장이 없다. 리비전이 숫자가 아니거나 최댓값이 둘이면 정하지
  # 않는다. 최신 요청의 issuerRef(이름·kind·그룹)가 leaf의 지금 발급 기관이 아니면 새 세대의 요청이 아직 없는 것이라 통과로 보지 않는다.
  # 최신 리비전이 Certificate의 status.revision(발급을 마친 리비전)보다 작으면 지금 발급분의 요청이 지워지고 옛 요청만 남은 것이라
  # 승인 근거로 쓰지 않는다. 재발급 중에는 다음 리비전 요청이 먼저 보이므로 크거나 같으면 그 요청을 본다(미승인이면 29).
  # 승인도 거절도 없는 요청은 관측한 사실만 낸다. 맞는 규칙이 없는 것(pki-policy.yaml 머리 "닫힌 실패")일 수도, 아직 처리 전이거나
  # 플러그인이 멈춘 것일 수도 있다.
  local verdicts vline vk vleaf vdetail fail_code=0 nok=0
  local -A vcode=([other]=27 [denied]=28 [unprocessed]=29 [none]=30 [badrev]=30 [dup]=30 [stale]=30 [norev]=30 [behind]=30)
  verdicts=$(jq -r --slurpfile certs "$SCR/certs.json" --argjson leaves "$act_leaves" --arg why "$POLICY_REASON" "$OLIVE_PKI_JQ"'
      . as $cr
      | $leaves[] as $l
      | ([$certs[0].items[] | select(.metadata.namespace == $l[0] and .metadata.name == $l[1]) | {uid: .metadata.uid, rev: .status.revision}]) as $u
      | "\($l[0])/\($l[1])" as $id
      | if ($u | length) != 1 then ["none", $id, "Certificate UID를 정하지 못함"]
        else ([$cr.items[] | select(.metadata.namespace == $l[0])
                | select(any(.metadata.ownerReferences[]?; .kind == "Certificate" and .controller == true and .uid == $u[0].uid))]) as $rs
        | if ($rs | length) == 0 then ["none", $id, "CertificateRequest가 없다"]
          elif any($rs[]; (.metadata.annotations["cert-manager.io/certificate-revision"] // "") | test("^[0-9]+$") | not) then ["badrev", $id, "리비전 주석이 숫자가 아닌 요청이 있다"]
          else ($rs | map(.metadata.annotations["cert-manager.io/certificate-revision"] | tonumber) | max) as $max
          | [$rs[] | select((.metadata.annotations["cert-manager.io/certificate-revision"] | tonumber) == $max)] as $top
          | if ($top | length) != 1 then ["dup", $id, "리비전 \($max) 요청이 \($top | length)개"]
            else $top[0] as $r
            | ($r.status.conditions // []) as $c
            | ([$c[] | select(.type == "Approved" and .status == "True")] | first // null) as $ap
            | "요청 \($r.metadata.name)(리비전 \($max), 발급 기관 \($r.spec.issuerRef.name // ""))" as $d
            | ($r.spec.issuerRef.group | cm_group) as $g
            | if ($u[0].rev | type) != "number" then ["norev", $id, "Certificate의 발급 리비전(status.revision)이 없다. \($d)"]
              elif $max < $u[0].rev then ["behind", $id, "\($d): 요청 리비전 \($max)이 Certificate의 발급 리비전 \($u[0].rev)보다 작다(지금 발급분의 요청이 없다)"]
              elif ($r.spec.issuerRef.kind != "ClusterIssuer" or $r.spec.issuerRef.name != $l[4]) then ["stale", $id, "\($d)이 지금 발급 기관 \($l[4])의 요청이 아니다"]
              elif $g != "cert-manager.io" then ["stale", $id, "\($d)의 issuerRef 그룹 \($g)이 cert-manager.io가 아니다(다른 발급 기관)"]
              elif any($c[]; .type == "Denied" and .status == "True") then ["denied", $id, "\($d) 거절됨"]
              elif $ap == null then ["unprocessed", $id, "\($d)에 승인·거절 조건이 없다(맞는 규칙이 없거나 아직 처리 전일 수 있다)"]
              elif $ap.reason != $why then ["other", $id, "\($d) 승인 사유 \($ap.reason // "")"]
              else ["ok", $id, "\($d) 승인 사유 \($ap.reason)"] end end end end
      | join("\u001f")' "$SCR/requests.json") || die 11 "CertificateRequest 판정 jq 실패"
  local -a vlist=()
  [[ -z $verdicts ]] || mapfile -t vlist <<<"$verdicts"
  for vline in "${vlist[@]}"; do
    IFS=$'\x1f' read -r vk vleaf vdetail <<<"$vline"
    if [[ $vk == ok ]]; then
      say "  leaf $vleaf: $vdetail"
      nok=$((nok + 1))
      continue
    fi
    [[ -n ${vcode[$vk]:-} ]] || die 11 "모르는 판정: $vk"
    printf '  leaf %s: %s\n' "$vleaf" "$vdetail" >&2
    if ((fail_code == 0 || vcode[$vk] < fail_code)); then fail_code=${vcode[$vk]}; fi
  done
  ((fail_code == 0)) || die "$fail_code" "leaf의 최신 CertificateRequest가 승인 규칙 플러그인($POLICY_REASON) 승인이 아니다(위 줄)"
  ((nok == expected_leaf_count)) || die 11 "승인 사유를 leaf ${nok}개만 봤다(대상 ${expected_leaf_count}개)"
  say "조건 11 통과(승인 사유): leaf ${nok}개의 최신 CertificateRequest가 모두 $POLICY_REASON 승인"

  # 조건 5: Git 묶음의 모든 지문이 --expect-fp 안.
  load_bundle_git
  check_bundle

  # 조건 8: 실제 신뢰 묶음 ConfigMap 목록이 렌더와 같고 모두 Git 묶음과 바이트가 같다.
  local act_trust exp_trust ns cm line trust_txt ncmp=0 ntrust
  local -a trust_list=()
  act_trust=$(jq -c --arg k "$TRUST_KEY" '[.items[] | select(.data[$k] != null) | "\(.metadata.namespace)/\(.metadata.name)"] | sort' "$SCR/trust.json") || die 11 "jq 실패"
  exp_trust=$(jq -c .trust "$SCR/expect.json") || die 11 "기대 신뢰 묶음 jq 실패"
  same_set "신뢰 묶음 ConfigMap" 17 "$exp_trust" "$act_trust"
  trust_txt=$(jq -r '.[]' <<<"$act_trust") || die 11 "신뢰 묶음 목록 jq 실패"
  ntrust=$(jq length <<<"$act_trust") || die 11 "신뢰 묶음 수 확인 실패"
  [[ -z $trust_txt ]] || mapfile -t trust_list <<<"$trust_txt"
  for line in "${trust_list[@]}"; do
    ns=${line%%/*} cm=${line#*/}
    jq -j --arg ns "$ns" --arg n "$cm" --arg k "$TRUST_KEY" '.items[] | select(.metadata.namespace == $ns and .metadata.name == $n) | .data[$k]' "$SCR/trust.json" >"$SCR/cm.pem" || die 11 "jq 실패"
    cmp -s "$SCR/cm.pem" "$SCR/bundle.pem" || die 17 "ConfigMap $ns/${cm}의 ${TRUST_KEY}가 Git 묶음과 다르다"
    say "  ConfigMap $ns/$cm: Git 묶음과 바이트 같음"
    ncmp=$((ncmp + 1))
  done
  ((ncmp == ntrust && ncmp > 0)) || die 11 "신뢰 묶음 비교를 ${ncmp}번만 했다(대상 ${ntrust}개)"
  say "조건 8 통과: 신뢰 묶음 ConfigMap ${ntrust}개(Git 렌더와 같음) 모두 Git 묶음과 같다"

  if [[ $with_secrets != secrets ]]; then
    say "결과: 통과(읽은 Secret 0개). 발급 기관 인증서 지문·leaf 검증(조건 2·7)은 check-secrets가 본다"
    return 0
  fi

  # ---- 여기부터 Secret 단건 읽기(관리자 승인 뒤) ----
  match_approved
  say "읽을 Secret(승인 목록 = Git 렌더 = 실제): ${#approved[@]}개: ${approved[*]}"
  # 조건 7: 발급 기관 Secret get 권한(모든 세대).
  local gsec gname gtxt
  local -a gens=()
  gtxt=$(jq -r '.[] | "\(.secret)\u001f\(.name)"' <<<"$act_iss") || die 11 "발급 기관 목록 jq 실패"
  [[ -z $gtxt ]] || mapfile -t gens <<<"$gtxt"
  for line in "${gens[@]}"; do
    can_read_ca "${line%%$'\x1f'*}"
  done

  # 쓰는 절차 조건 3·10: 세대마다 Secret의 UID·생성 시각, 인증서 지문, 공개 키(SPKI) SHA-256. 세대끼리 공개 키가 같으면
  # 새 세대가 옛 키로 만들어진 것이다(rotationPolicy Never는 같은 이름 Secret에 남은 키를 다시 쓴다). 키가 달라도 새로 만든 키라는 증거는
  # 아니다. 그 판단은 UID·생성 시각을 시작 기록과 대조하는 절차가 한다(rotate.md 3i 조건 10).
  local gfp gspki
  local -A spki_seen=()
  for line in "${gens[@]}"; do
    gsec=${line%%$'\x1f'*} gname=${line#*$'\x1f'}
    read_ca "$gsec"
    gfp=$(fp_of "$SCR/ca-$gsec.pem") || exit $?
    gspki=$(spki_of "$SCR/ca-$gsec.pem") || exit $?
    say "  세대 $gname ($CA_NS/$gsec): UID $sec_uid, 생성 $sec_created, 지문 $gfp, 공개 키 SHA-256 $gspki"
    [[ -z ${spki_seen[$gspki]:-} ]] || die 24 "발급 기관 $CA_NS/$gsec과 $CA_NS/${spki_seen[$gspki]}이 같은 공개 키를 쓴다($gspki)"
    spki_seen[$gspki]=$gsec
  done
  say "조건 10 통과: 발급 기관 세대 ${#gens[@]}개의 공개 키가 서로 다르다"

  # 조건 2: 서명하는 발급 기관은 인증서 정확히 한 장(위에서 봄), 지문은 --expect-fp 안, Git 묶음에 있음.
  local ca_pem=$SCR/ca-$ca_secret.pem signing_fp end
  [[ -s $ca_pem ]] || die 11 "서명하는 발급 기관 $CA_NS/${ca_secret}을 읽지 않았다"
  signing_fp=$(fp_of "$ca_pem") || exit $?
  in_list "$signing_fp" "${expect_fps[@]}" || die 16 "서명하는 발급 기관 지문이 --expect-fp 목록 밖이다: $signing_fp"
  in_list "$signing_fp" "${bundle_fps[@]}" || die 16 "Git 묶음에 서명하는 발급 기관($signing_fp)이 없다"
  end=$(enddate_of "$ca_pem") || exit $?
  say "  발급 기관 $issuer ($CA_NS/$ca_secret): 지문 $signing_fp, 만료 $end"
  openssl x509 -in "$ca_pem" -noout -checkend "$max_s" >/dev/null || die 15 "발급 기관 인증서 남은 기간이 leaf 최대 수명 $((max_s / 3600))h보다 짧다"

  # 조건 2·3: 모든 leaf를 검증한다.
  # 칸 구분은 US(0x1f)다. 함정: 탭 같은 공백 IFS로 read하면 빈 칸이 합쳐져 뒤 칸이 당겨진다.
  local leaf_txt nleaf=0 lns lname lsec ldur
  local -a leaf_list=()
  leaf_txt=$(jq -r '.[] | join("\u001f")' <<<"$act_leaves") || die 11 "leaf 목록 jq 실패"
  [[ -z $leaf_txt ]] || mapfile -t leaf_list <<<"$leaf_txt"
  for line in "${leaf_list[@]}"; do
    IFS=$'\x1f' read -r lns lname lsec ldur _ <<<"$line"
    verify_leaf "$ca_pem" "$lns" "$lname" "$lsec" "$ldur"
    nleaf=$((nleaf + 1))
  done
  ((nleaf == expected_leaf_count)) || die 11 "leaf 검증을 ${nleaf}번만 했다"
  # Git 렌더 사본(git/)은 템플릿 문자열이라 빼고, Secret·묶음에서 쓴 PEM만 본다.
  reject_key "임시 PEM에 개인 키 모양의 내용이 있다" "$SCR"/*.pem /dev/null
  # 실제로 읽은 목록이 승인 목록과 같아야 한다(빠짐·더함·중복 모두 다름).
  local got_sorted want_sorted
  got_sorted=$(printf '%s\n' "${read_secrets[@]}" | sort) || die 11 "읽은 목록 정렬 실패"
  want_sorted=$(printf '%s\n' "${approved[@]}" | sort) || die 11 "승인 목록 정렬 실패"
  [[ $got_sorted == "$want_sorted" ]] || die 23 "다 읽은 뒤 대조: 읽은 Secret이 승인 목록과 다르다: ${read_secrets[*]}"
  say "읽은 Secret ${#read_secrets[@]}개: ${read_secrets[*]}"
  say "결과: 통과 (leaf ${expected_leaf_count}개, 발급 기관 $issuer, 지문 $signing_fp)"
}

case $mode in
  check) cmd_check none ;;
  check-secrets) cmd_check secrets ;;
  ca-cert) cmd_ca_cert ;;
  bundle) cmd_bundle ;;
  targets) cmd_targets ;;
esac
