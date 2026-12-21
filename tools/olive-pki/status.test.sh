#!/usr/bin/env bash
# tools/olive-pki/status.sh의 시험. ci(단계 olive-pki status)가 부른다. 클러스터·네트워크 없이 돈다.
#   클러스터 응답은 PATH 앞의 가짜 kubectl이 준다. 응답 모양은 시험 클러스터에서 읽은 실제 응답(fixtures/, Certificate·ClusterIssuer·
#   신뢰 묶음 ConfigMap·CertificateRequest·CertificateRequestPolicy 목록, cert-manager v1.21.3·approver-policy v0.29.0)이고, 시험용
#   발급 기관·leaf 인증서를 넣었다. Secret 메타데이터 읽기의 kubectl proxy는 가짜 kubectl이 준비 줄만 내고 sleep으로 버티며,
#   그 요청은 PATH 앞의 가짜 curl이 URL 글자로 응답 파일(meta-*)을 찾아 답한다(Accept가 메타데이터 전용이 아니면 Secret 본문 모양을 낸다). 시험 키는 임시 폴더에서 만들고 인증서를 낸 뒤 바로 지운다.
#   가짜 kubectl은 config view만 로컬로 답하고, 그 밖의 호출은 앞 여섯 인자가 고정 꼴(--kubeconfig·--context·--server)인지 본 뒤
#   나머지 인자 글자 그대로를 키로 응답 파일을 찾는다. 응답 파일 이름은 아래 A_* 글자에서 나와, status.sh가 요청 인자를 바꾸면 시험이 실패한다.
#   기대 대상과 Git 묶음은 격리된 시험용 Git 저장소(TR)에서 온다: HEAD의 platform/root·platform/olive·host/clusters와 지금 작업 트리의
#   status.sh를 담고, ref real(그대로), test(values-vm.yaml 묶음을 시험 발급 기관으로), evil·n7(아래 사례용)을 둔다.
#   차트가 바뀌어 fixtures와 갈라지면 F0이 19로 실패한다.
# 기대 종료 코드는 status.sh 머리의 종료 코드 표에서 온다. 거절 사례는 코드와 함께 그 거절만 내는 문구를 단언한다.
# PKI_TEST_ST로 시험할 status.sh를 바꿀 수 있다(고치기 전 사본으로 새 시험이 실패하는지 볼 때).
# 가짜 jq·kubectl의 본문은 그 셸에서 펼쳐질 글자라 작은따옴표로 쓴다.
# shellcheck disable=SC2016
set -euo pipefail
shopt -s nullglob extglob

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
ST=${PKI_TEST_ST:-$HERE/status.sh}
REAL=$HERE/fixtures
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }
die() { printf '시험 준비 실패: %s\n' "$*" >&2; exit 1; }

W=$(mktemp -d)
trap 'rm -rf -- "$W"' EXIT

# 준비 단계의 openssl 실패는 원문을 붙여 멈춘다(러너의 OpenSSL과 옵션이 맞지 않을 때 원인이 보이게).
ossl() { openssl "$@" 2>"$W/ossl.err" >/dev/null || die "openssl $*: $(<"$W/ossl.err")"; }
# 시험 발급 기관 하나: <이름> <일수>. 키는 leaf 서명에 쓰고 아래에서 지운다.
mk_ca() {
  ossl ecparam -name prime256v1 -genkey -noout -out "$W/$1.key"
  ossl req -new -x509 -key "$W/$1.key" -subj "/CN=pkitest-$1" -days "$2" \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -out "$W/$1.pem"
}
# leaf 하나: <출력 이름> <서명 CA 이름> <URI>
mk_leaf() {
  ossl ecparam -name prime256v1 -genkey -noout -out "$W/$1.key"
  ossl req -new -key "$W/$1.key" -subj / -out "$W/$1.csr"
  printf 'subjectAltName=URI:%s\n' "$3" >"$W/$1.ext"
  ossl x509 -req -in "$W/$1.csr" -CA "$W/$2.pem" -CAkey "$W/$2.key" -CAcreateserial -days 30 -extfile "$W/$1.ext" -out "$W/$1.pem"
  rm -f -- "$W/$1.key" "$W/$1.csr" "$W/$1.ext"
}
# 지난 기간의 인증서 하나: <출력 이름>. openssl ca의 -startdate·-enddate는 OpenSSL 3.0에도 있다(req의 -not_before·-not_after는 3.4부터).
mk_expired() {
  local db=$W/ca-db
  mkdir -p "$db"
  : >"$db/index.txt"
  echo 01 >"$db/serial"
  printf '%s\n' '[ca]' 'default_ca = d' '[d]' "database = $db/index.txt" "new_certs_dir = $db" "certificate = $W/ca.pem" \
    "private_key = $W/ca.key" "serial = $db/serial" 'default_md = sha256' 'policy = p' 'unique_subject = no' '[p]' 'commonName = supplied' >"$db/ca.cnf"
  ossl ecparam -name prime256v1 -genkey -noout -out "$W/$1.key"
  ossl req -new -key "$W/$1.key" -subj "/CN=pkitest-$1" -out "$W/$1.csr"
  ossl ca -batch -config "$db/ca.cnf" -startdate 20200101000000Z -enddate 20200102000000Z -notext -in "$W/$1.csr" -out "$W/$1.pem"
  rm -f -- "$W/$1.key" "$W/$1.csr"
}
b64() { base64 -w0 <"$1"; }
fp() {
  local o
  o=$(openssl x509 -in "$1" -noout -fingerprint -sha256)
  printf '%s\n' "${o#*=}"
}
# 응답 파일 이름. 가짜 kubectl도 같은 함수를 쓴다(아래에서 declare -f로 싣는다).
key_of() {
  local s=$1
  printf '%s' "${s//[^A-Za-z0-9._=-]/_}"
}
# fk <응답 폴더> <인자 글자>: 응답 파일 경로(확장자 앞까지).
fk() { printf '%s/%s' "$1" "$(key_of "$2")"; }

# status.sh가 부를 kubectl 인자(고정 여섯 인자 뒤). 글자로 적는다.
A_NODES='get nodes -o jsonpath={.items[*].metadata.name}'
A_ISS='get clusterissuers.cert-manager.io -l app.kubernetes.io/part-of=olive,app.kubernetes.io/component=pki -o json'
A_CERTS='get certificates.cert-manager.io -A -o json'
A_TRUST='get configmaps -A -l app.kubernetes.io/part-of=olive -o json'
A_CANI='auth can-i get secret/olive-internal-ca-g1 -n cert-manager'
a_sec() { printf -- '-n %s get secret %s -o jsonpath={.data.tls\\.crt} --allow-missing-template-keys=true' "$1" "$2"; }
A_POL='get certificaterequestpolicies.policy.cert-manager.io -o json'
A_CR='get certificaterequests.cert-manager.io -A -o json'
A_CANI2='auth can-i get secret/olive-internal-ca-g2 -n cert-manager'
META_ACCEPT='application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1'
# a_meta <ns> <이름>: Secret 메타데이터 요청 URL(가짜 curl 응답 파일의 키).
a_meta() { printf 'http://localhost/api/v1/namespaces/%s/secrets/%s' "$1" "$2"; }
# meta_ok <응답 폴더> <ns> <이름> <UID> <생성 시각>: 200 PartialObjectMetadata 응답(API v1.36 모양).
meta_ok() {
  local k
  k=$(fk "$1" "meta-$(a_meta "$2" "$3")")
  jq -nc --arg ns "$2" --arg n "$3" --arg u "$4" --arg t "$5" '{kind: "PartialObjectMetadata", apiVersion: "meta.k8s.io/v1",
    metadata: {name: $n, namespace: $ns, uid: $u, resourceVersion: "4242", creationTimestamp: $t,
      labels: {"controller.cert-manager.io/fao": "true"},
      annotations: {"cert-manager.io/certificate-name": $n, "cert-manager.io/issuer-kind": "Issuer", "cert-manager.io/issuer-name": "olive-ca-bootstrap"},
      managedFields: [{manager: "cert-manager-certificates-issuing", operation: "Update", apiVersion: "v1", time: $t, fieldsType: "FieldsV1", fieldsV1: {}}]}}' >"$k.out"
  echo 200 >"$k.code"
}

mk_ca ca 3650
mk_ca other 3650
mk_ca ca2 3650
# 같은 키로 다시 낸 다른 세대 인증서(지문은 다르고 공개 키는 같다).
ossl req -new -x509 -key "$W/ca.key" -subj "/CN=pkitest-ca-samekey" -days 3650 \
  -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -out "$W/ca-samekey.pem"
CA_FP=$(fp "$W/ca.pem")
OTHER_FP=$(fp "$W/other.pem")

# 기본 가짜 응답(F0). 대상 leaf와 Secret 이름은 녹화한 Certificate 목록에서 읽는다.
base=$W/f0
mkdir -p "$base"
printf '%s' vm-node >"$(fk "$base" "$A_NODES").out"
cp "$REAL/clusterissuers.json" "$(fk "$base" "$A_ISS").out"
cp "$REAL/certificates.json" "$(fk "$base" "$A_CERTS").out"
cp "$REAL/certificaterequestpolicies.json" "$(fk "$base" "$A_POL").out"
cp "$REAL/certificaterequests.json" "$(fk "$base" "$A_CR").out"
meta_ok "$base" cert-manager olive-internal-ca-g1 0f6c2b1e-7d1a-4c55-9a43-5b8f0d2e9a11 2026-12-18T07:28:19Z
echo yes >"$(fk "$base" "$A_CANI").out"
b64 "$W/ca.pem" >"$(fk "$base" "$(a_sec cert-manager olive-internal-ca-g1)").out"
rows=$(jq -r '.items[] | select(.spec.issuerRef.kind == "ClusterIssuer") | [.metadata.namespace, .spec.secretName, .spec.uris[0]] | @tsv' "$REAL/certificates.json")
mapfile -t leaf_rows <<<"$rows"
[[ ${#leaf_rows[@]} == 5 ]] || die "녹화한 leaf 수가 5가 아니다: ${#leaf_rows[@]}"
i=0
for row in "${leaf_rows[@]}"; do
  IFS=$'\t' read -r ns sec uri <<<"$row"
  i=$((i + 1))
  mk_leaf "leaf$i" ca "$uri"
  b64 "$W/leaf$i.pem" >"$(fk "$base" "$(a_sec "$ns" "$sec")").out"
  printf '%s %s\n' "$ns" "$sec" >"$W/leaf$i.where"
done
mk_leaf leafother other spiffe://olive.internal/ns/olive-diagnosis/executor/diagnosis
mk_expired old
cp "$W/ca.pem" "$W/bundle.pem"
jq --rawfile b "$W/bundle.pem" -s '{apiVersion: "v1", kind: "List", metadata: {resourceVersion: ""}, items: ([.[].items[]] | map(.data["ca-bundle.pem"] = $b))}' \
  "$REAL/configmaps.json" "$REAL/linkfiles.json" >"$(fk "$base" "$A_TRUST").out"
rm -f -- "$W/ca.key" "$W/other.key" "$W/ca2.key" "$W"/*.srl
for k in "$W"/*.key "$W"/ca-db/*.key; do die "남은 시험 키: $k"; done

variant() {
  local d=$W/$1
  mkdir -p "$d"
  cp -- "$base"/* "$d/"
  printf '%s\n' "$d"
}

# ---------------------------------------------------------------------- 격리된 시험용 Git 저장소(TR)
TR=$W/repo
mkdir -p "$TR/tools/olive-pki"
git -C "$REPO" archive HEAD platform/root platform/olive host/clusters | tar -x -C "$TR"
cp -- "$ST" "$TR/tools/olive-pki/status.sh"
trg() { git -C "$TR" -c user.name=pkitest -c user.email=pkitest -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"; }
trg -c init.defaultBranch=pkitest init -q
trg add -A
trg commit -qm real
trg tag real
BUNDLE=$W/bundle.pem yq -i '.cluster.olive.trustBundlePem = load_str(strenv(BUNDLE))' "$TR/platform/root/values-vm.yaml"
trg commit -qam test
trg tag test
# evil: REF의 클러스터 설정에 명령 치환을 넣는다. 대상 신원은 작업 트리에서 읽으므로 이 줄은 실행되지도 쓰이지도 않아야 한다.
printf 'PKITEST_X="$(touch %s)"\n' "$W/pwned-ref" >>"$TR/host/clusters/vm.env"
trg commit -qam evil
trg tag evil
trg checkout -q test
# n7: 렌더에서 olive-tls leaf의 secretName을 승인 목록 밖 이름으로 바꾼다(아래 N7의 실제 응답도 같이 바꾼다).
leaf_tpl=$TR/platform/olive/templates/pki-leaf.yaml
grep -q '^  secretName: {{ include "olive.tlsSecretName"' "$leaf_tpl" || die "pki-leaf.yaml에 olive-tls secretName 줄이 없다"
sed -i 's/^  secretName: {{ include "olive.tlsSecretName".*$/  secretName: unapproved-demo/' "$leaf_tpl"
trg commit -qam n7
trg tag n7
trg checkout -q test
# gens: 세대 [1,2], 지금 세대 1(계획 교체 C1 모양). 묶음은 test 그대로다.
yq -i '.cluster.olive.pki.generations = [1, 2]' "$TR/platform/root/values-vm.yaml"
trg commit -qam gens
trg tag gens
trg checkout -q test
SUT=$TR/tools/olive-pki/status.sh
# gens 사례용 시험 대상: vm 승인 목록에 세대 2 발급 기관 Secret 한 줄만 더한 사본(C1 PR이 승인 목록에 더하는 줄).
SUT2=$TR/tools/olive-pki/status-g2.sh
sed 's#^        cert-manager/olive-internal-ca-g1 \\$#&\n        cert-manager/olive-internal-ca-g2 \\#' "$SUT" >"$SUT2"
[[ $(grep -c '^        cert-manager/olive-internal-ca-g2 \\$' "$SUT2") == 1 ]] || die "승인 목록에 세대 2를 더하지 못함"

# ---------------------------------------------------------------------- 가짜 kubectl
FAKE_HOME=$W/home
mkdir -p "$FAKE_HOME/.kube" "$W/kshim"
: >"$FAKE_HOME/.kube/homelab-vm.yaml"
export KC_LOG=$W/kc.log KC_LOCAL_LOG=$W/kc-local.log KC_SERVERS=$W/kc-servers CURL_LOG=$W/curl.log KC_PROXY_PIDS=$W/proxy.pids
export KC_WANT_CFG=$FAKE_HOME/.kube/homelab-vm.yaml KC_WANT_SRV=https://192.168.122.10:6443
vm_servers() { printf '%s %s\n' "$KC_WANT_CFG" "$KC_WANT_SRV" >"$KC_SERVERS"; }
vm_servers
{
  echo '#!/usr/bin/env bash'
  declare -f key_of
  printf '%s\n' \
    'if [[ $1 == config ]]; then' \
    '  printf "%s\n" "$*" >>"$KC_LOCAL_LOG"' \
    '  while (($#)); do if [[ $1 == --kubeconfig ]]; then awk -v k="$2" '"'"'$1 == k {print $2}'"'"' "$KC_SERVERS"; exit 0; fi; shift; done' \
    '  exit 1' \
    'fi' \
    'if ! [[ $1 == --kubeconfig && $2 == "$KC_WANT_CFG" && $3 == --context && $4 == homelab-vm && $5 == --server && $6 == "$KC_WANT_SRV" ]]; then' \
    '  printf "고정 위반: %s\n" "$*" >&2; printf "VIOLATION %s\n" "$*" >>"$KC_LOG"; exit 99' \
    'fi' \
    'shift 6' \
    'printf "%s\n" "$*" >>"$KC_LOG"' \
    'if [[ $1 == proxy ]]; then printf "%s\n" "$$" >>"$KC_PROXY_PIDS"; printf "Starting to serve on %s\n" "$3"; exec sleep 300; fi' \
    'k=$KC_FAKE/$(key_of "$*")' \
    '[[ ! -e $k.err ]] || cat -- "$k.err" >&2' \
    '[[ -e $k.out ]] || { printf "가짜 응답 없음: %s\n" "$*" >&2; exit 97; }' \
    'cat -- "$k.out"' \
    'rc=0; [[ ! -e $k.rc ]] || rc=$(<"$k.rc")' \
    'exit "$rc"'
} >"$W/kshim/kubectl"
chmod +x "$W/kshim/kubectl"
# 가짜 curl: status.sh의 메타데이터 요청 꼴만 받는다. 응답은 KC_FAKE의 meta-<URL 키>.out(본문)·.code(HTTP 상태)이고, 파일이 없으면
# 연결 실패(7)다. Accept가 메타데이터 전용이 아니면 Secret 본문 모양을 내 status.sh가 그것을 거르는지 보게 한다.
{
  echo '#!/usr/bin/env bash'
  declare -f key_of
  printf '%s\n' \
    'accept= url= w= sock=' \
    'while (($#)); do case $1 in -sS) shift ;; --max-time) shift 2 ;; --unix-socket) sock=$2; shift 2 ;; -H) accept=${2#Accept: }; shift 2 ;; -w) w=$2; shift 2 ;; http://*) url=$1; shift ;; *) printf "모르는 curl 인자: %s\n" "$1" >&2; exit 98 ;; esac; done' \
    'printf "%s %s %s\n" "$accept" "$url" "$w" >>"$CURL_LOG"' \
    '[[ -n $sock ]] || exit 98' \
    'k=$KC_FAKE/$(key_of "meta-$url")' \
    '[[ -e $k.out ]] || { echo "curl: (7) Failed to connect" >&2; exit 7; }' \
    'if [[ $accept != "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1" ]]; then printf "%s" "{\"kind\":\"Secret\",\"apiVersion\":\"v1\",\"data\":{\"tls.key\":\"PKITEST-WRONG-ACCEPT\"}}"; printf "\n200"; exit 0; fi' \
    'cat -- "$k.out"' \
    'printf "\n%s" "$(<"$k.code")"'
} >"$W/kshim/curl"
chmod +x "$W/kshim/curl"

# run <이름> <기대 코드(17|19처럼 여럿 가능)> <기대 문구(빈 값이면 보지 않음)> <설명> -- <status.sh 인자...>
# 시험 대상은 SUBJ(기본 TR의 status.sh), 가짜 응답 폴더는 FAKE, PATH 앞 jq shim 폴더는 JQSHIM으로 준다. 사례마다 호출 기록을 비운다.
OUT=
SUBJ=$SUT
run() {
  local name=$1 want=$2 msg=$3 what=$4 rc
  shift 5
  : >"$KC_LOG"
  : >"$KC_LOCAL_LOG"
  : >"$CURL_LOG"
  : >"$KC_PROXY_PIDS"
  OUT=$(PATH=${JQSHIM:+$JQSHIM:}$W/kshim:$PATH HOME=$FAKE_HOME KC_FAKE=${FAKE:-$W/nofake} \
    JQ_FAIL_ARGS=${JQ_FAIL_ARGS:-} JQ_AFTER_ARGS=${JQ_AFTER_ARGS:-} JQ_AFTER_NTH=${JQ_AFTER_NTH:-0} JQ_AFTER_COUNT=$W/jq-after.count \
    bash "$SUBJ" "$@" 2>&1) && rc=0 || rc=$?
  if [[ $rc != @($want) ]]; then
    fail "$name: $what (exit $rc, 기대 $want)"
    printf '%s\n' "$OUT" | tail -n 3 >&2
  elif [[ -n $msg && $OUT != *"$msg"* ]]; then
    fail "$name: $what (exit $rc는 맞지만 문구 '$msg' 없음)"
    printf '%s\n' "$OUT" | tail -n 3 >&2
  else
    pass "$name: $what"
  fi
  # 띄운 proxy(가짜는 sleep)가 남으면 실패로 보고, 이 사례가 띄운 pid만 끝낸다.
  local p
  while read -r p; do
    [[ -n $p && -e /proc/$p ]] || continue
    fail "$name: kubectl proxy(pid $p)가 끝나지 않고 남았다"
    kill "$p" 2>/dev/null || true
  done <"$KC_PROXY_PIDS"
}
# no_remote <이름>: 방금 사례가 원격 kubectl 호출을 하지 않았는지.
no_remote() { if [[ -s $KC_LOG ]]; then fail "$1: 원격 kubectl 호출이 있다: $(head -n 1 "$KC_LOG")"; else pass "$1: 원격 kubectl 호출 0건"; fi; }
C=(--cluster vm --git-ref test)

# ---------------------------------------------------------------------- 인자(아무것도 하기 전에 거절)
SUBJ=$ST
FAKE=
run R1 2 "모르는 인자: --kubeconfig" "임의 kubeconfig 인자는 받지 않음" -- check --cluster vm --kubeconfig /nonexistent/kubeconfig.yaml --expect-fp "$CA_FP"
run R2 2 "--expect-fp(관리자가" "--expect-fp 없이 check" -- check --cluster vm
run R3 2 "SHA256 지문" "지문 모양이 아닌 --expect-fp" -- check --cluster vm --expect-fp abc
run R4 2 "--cluster가 필요하다" "--cluster 없이 check-secrets" -- check-secrets --expect-fp "$CA_FP"
run R5 2 "모르는 클러스터: nope" "host/clusters에 없는 클러스터" -- check --cluster nope --git-ref HEAD --expect-fp "$CA_FP"
run R6 2 "사용법" "모르는 단계" -- status --cluster vm
run R7 2 "모르는 인자: --expect-fp" "targets는 --expect-fp를 받지 않음" -- targets --cluster vm --expect-fp "$CA_FP"
run R8 2 "모르는 인자: --cluster --git-ref" "옵션 두 개를 이은 인자(부분 문자열로 통과하지 않음)" -- targets --cluster vm --git-ref HEAD '--cluster --git-ref' ignored
run R9 2 "--git-ref 값이 비었거나 옵션 모양" "--git-ref 값 자리에 다음 옵션" -- check --cluster vm --git-ref --expect-fp "$CA_FP"
run R10 2 "--cluster 값이 비었거나 옵션 모양" "빈 --cluster" -- targets --cluster ''
run R11 2 "--cluster를 두 번 줬다" "같은 옵션 두 번" -- targets --cluster vm --cluster prod
run R13 2 "모르는 인자: --bundle-file" "check는 파일 묶음을 받지 않음(Git 묶음만)" -- check --cluster vm --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
run R14 2 "사용법" "시험용 단계(fake-key)는 없음" -- fake-key nodes
for v in PKI_STATUS_FAKE_DIR PKI_STATUS_FAKE_LOG; do
  : >"$KC_LOG"
  OUT=$(export "$v=$base" && PATH=$W/kshim:$PATH HOME=$FAKE_HOME KC_FAKE=$base bash "$ST" check-secrets "${C[@]}" --expect-fp "$CA_FP" 2>&1) && rc=0 || rc=$?
  if [[ $rc == 2 && $OUT == *"시험용 환경 변수가 있다($v)"* && ! -s $KC_LOG ]]; then pass "R12-$v: 시험용 변수가 있으면 실제 진입점이 거절(2), kubectl 0건"; else
    fail "R12-$v: exit $rc, kubectl $(wc -l <"$KC_LOG")건"
    printf '%s\n' "$OUT" | tail -n 3 >&2
  fi
done

# ---------------------------------------------------------------------- 승인 목록 = 렌더(클러스터 없이)
run T1 0 "결과: 같음" "vm 승인 목록이 HEAD 렌더의 읽을 Secret과 같음" -- targets --cluster vm --git-ref HEAD
run T2 0 "결과: 같음" "prod 승인 목록이 HEAD 렌더의 읽을 Secret과 같음(인증서가 꺼진 클러스터는 둘 다 빈 목록)" -- targets --cluster prod --git-ref HEAD

# ---------------------------------------------------------------------- 묶음만
run B0 0 "결과: 묶음 통과" "묶음 정상(시험 발급 기관 한 장)" -- bundle --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
: >"$W/empty.pem"
run B1 12 "빈 입력" "빈 묶음" -- bundle --bundle-file "$W/empty.pem" --expect-fp "$CA_FP"
awk 'NR==3{print substr($0,1,20) "@@@" substr($0,24); next} {print}' "$W/ca.pem" >"$W/broken.pem"
run B2 13 "PEM을 읽지 못함" "깨진 PEM(본문 글자 변조)" -- bundle --bundle-file "$W/broken.pem" --expect-fp "$CA_FP"
# 파일 읽기의 상한은 status.sh의 READ_MAX에서 읽는다. 상한 + 1바이트는 거절, 상한과 같은 크기는 통과해야 한다.
READ_MAX=$(sed -n 's/^READ_MAX=\([0-9][0-9]*\)$/\1/p' "$HERE/status.sh")
[[ -n $READ_MAX ]] || die "status.sh에서 READ_MAX를 찾지 못함"
# pad_to <크기> <출력> <파일...>: 빈 줄을 앞에 채워 출력 파일 크기를 정확히 <크기>바이트로 만든다.
pad_to() {
  local size=$1 out=$2 body
  shift 2
  body=$(cat -- "$@" | wc -c)
  { head -c "$((size - body))" /dev/zero | tr '\0' '\n'; cat -- "$@"; } >"$out"
}
run B9 11 "묶음 파일 $W/nonexistent.pem를 읽지 못함" "없는 묶음 파일(열기 실패)" -- bundle --bundle-file "$W/nonexistent.pem" --expect-fp "$CA_FP"
mkdir -p "$W/bundle-dir"
run B10 11 "묶음 파일 $W/bundle-dir를 읽지 못함" "묶음 경로가 폴더(읽기 실패)" -- bundle --bundle-file "$W/bundle-dir" --expect-fp "$CA_FP"
{ cat "$W/ca.pem"; printf '\0'; cat "$W/ca.pem"; } >"$W/nul.pem"
run B11 13 "NUL 바이트" "인증서 뒤 NUL(NUL 앞만 받으면 통과로 보임)" -- bundle --bundle-file "$W/nul.pem" --expect-fp "$CA_FP"
pad_to "$((READ_MAX + 1))" "$W/big.pem" "$W/ca.pem"
run B12 13 "크기 상한 ${READ_MAX}바이트를 넘는다" "상한 + 1바이트 묶음(빈 줄 뒤 정상 인증서)" -- bundle --bundle-file "$W/big.pem" --expect-fp "$CA_FP"
pad_to "$READ_MAX" "$W/max.pem" "$W/ca.pem"
run B12c 0 "결과: 묶음 통과" "상한과 같은 크기의 묶음(대조군)" -- bundle --bundle-file "$W/max.pem" --expect-fp "$CA_FP"
cat "$W/ca.pem" "$W/other.pem" >"$W/two.pem"
run B3 16 "--expect-fp 목록 밖" "인증서 두 장, 하나는 --expect-fp 밖" -- bundle --bundle-file "$W/two.pem" --expect-fp "$CA_FP"
run B3c 0 "결과: 묶음 통과" "인증서 두 장, 둘 다 --expect-fp 안(세대 전환 중 대조군)" -- bundle --bundle-file "$W/two.pem" --expect-fp "$CA_FP" --expect-fp "$OTHER_FP"
run B4 16 "--expect-fp 목록 밖" "다른 지문(다른 발급 기관 한 장)" -- bundle --bundle-file "$W/other.pem" --expect-fp "$CA_FP"
{
  cat "$W/ca.pem"
  openssl x509 -in "$W/ca.pem" -noout -pubkey
} >"$W/withpub.pem"
run B5 13 "인증서가 아닌 PEM 블록" "인증서가 아닌 PEM 블록(PUBLIC KEY) 섞임" -- bundle --bundle-file "$W/withpub.pem" --expect-fp "$CA_FP"
ossl ecparam -name prime256v1 -genkey -noout -out "$W/throwaway.key"
cat "$W/ca.pem" "$W/throwaway.key" >"$W/withkey.pem"
rm -f -- "$W/throwaway.key"
run B6 18 "개인 키 모양" "개인 키 블록 섞임(임시 파일에 쓰기 전에 멈춤)" -- bundle --bundle-file "$W/withkey.pem" --expect-fp "$CA_FP"
rm -f -- "$W/withkey.pem"
run B7 16 "만료됨" "만료된 인증서(openssl ca로 지난 기간 발급)" -- bundle --bundle-file "$W/old.pem" --expect-fp "$(fp "$W/old.pem")"
# B8: 묶음 파일을 한 번만 연다. 쓰는 쪽이 FIFO를 한 번만 열고 닫으면 둘째 열기는 영영 막히므로, 두 번 여는 구현은 제한 시간에 걸린다.
# 제한 시간은 막힘을 끊는 상한일 뿐이고 정상 실행은 그보다 훨씬 짧다.
mkfifo "$W/once.fifo"
timeout 60 cp -- "$W/ca.pem" "$W/once.fifo" &
wpid=$!
OUT=$(timeout 60 bash "$ST" bundle --bundle-file "$W/once.fifo" --expect-fp "$CA_FP" 2>&1) && rc=0 || rc=$?
wrc=0
wait "$wpid" || wrc=$?
if [[ $rc == 0 && $wrc == 0 && $OUT == *"결과: 묶음 통과"* ]]; then pass "B8: 묶음 FIFO를 한 번만 열어 검사한 바이트로 통과"; else
  fail "B8: exit $rc(124면 둘째 열기에서 막힘), 쓰는 쪽 exit $wrc"
  printf '%s\n' "$OUT" | tail -n 3 >&2
fi
rm -f -- "$W/once.fifo"

# ---------------------------------------------------------------------- 녹화 모양의 가짜 응답
SUBJ=$SUT
FAKE=$base
run F0 0 "읽은 Secret 6개" "check-secrets 정상(녹화 모양, leaf 5, 읽은 Secret 6개)" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
# 요청 범위: Secret은 승인 목록 여섯의 단건 GET만, Secret 목록 요청은 없다. 권한 확인(auth can-i)은 Secret을 받지 않는다.
got=$(grep -E '(^| )secrets?( |/|$)' "$KC_LOG" | grep -v '^auth can-i ' | sort || true)
want=$(for p in cert-manager/olive-internal-ca-g1 app-homelab-bot/olive-front-door-tls olive-control/olive-tls olive-diagnosis/olive-tls olive-reader/olive-tls olive-session/olive-tls; do
  a_sec "${p%/*}" "${p#*/}"
  echo
done | sort)
if [[ $got == "$want" ]]; then pass "F0r: Secret 요청은 승인한 여섯의 단건 GET뿐(누락 허용 명시)"; else
  fail "F0r: Secret 요청이 승인 목록과 다름"
  printf '%s\n' "$got" >&2
fi
# 메타데이터 요청: 발급 기관 Secret 하나에 Accept 메타데이터 전용, proxy는 그 경로만 받고 쓰기 메서드를 거절한다.
# -w의 \n은 curl이 줄바꿈으로 푸는 글자 그대로 넘어간다.
want="$META_ACCEPT $(a_meta cert-manager olive-internal-ca-g1) "'\n%{http_code}'
if [[ $(<"$CURL_LOG") == "$want" ]]; then pass "F0m: 메타데이터 요청은 발급 기관 Secret 단건 하나, Accept as=PartialObjectMetadata"; else
  fail "F0m: 메타데이터 요청이 기대와 다름"
  cat "$CURL_LOG" >&2
fi
got=$(grep '^proxy ' "$KC_LOG" | sed 's#--unix-socket [^ ]*#--unix-socket SOCK#' || true)
want="proxy --unix-socket SOCK --accept-paths ^(/api/v1/namespaces/cert-manager/secrets/olive-internal-ca-g1)$ --reject-methods ^(POST|PUT|PATCH|DELETE)$"
if [[ $got == "$want" ]]; then pass "F0p: proxy는 승인한 발급 기관 Secret 경로만 받고 쓰기 메서드를 거절"; else
  fail "F0p: proxy 인자가 기대와 다름"
  printf '%s\n' "$got" >&2
fi
if [[ $OUT == *"UID 0f6c2b1e-7d1a-4c55-9a43-5b8f0d2e9a11, 생성 2026-12-18T07:28:19Z"* ]]; then pass "F0u: 세대 Secret의 UID·생성 시각을 낸다"; else fail "F0u: UID·생성 시각 줄이 없다"; fi
FAKE=$(variant f0n)
rm -f -- "$FAKE"/*secret* "$(fk "$FAKE" "$A_CANI").out"
run F0n 0 "읽은 Secret 0개" "check는 Secret을 읽지 않음(can-i·Secret 가짜 응답을 지운 폴더)" -- check "${C[@]}" --expect-fp "$CA_FP"
want=$(printf '%s\n' "$A_NODES" "$A_ISS" "$A_CERTS" "$A_TRUST" "$A_POL" "$A_CR")
if [[ $(<"$KC_LOG") == "$want" && ! -s $CURL_LOG ]]; then pass "F0nr: check의 원격 호출은 nodes·issuers·certs·trust·승인 규칙·요청 여섯 건뿐, 메타데이터 요청 0건"; else
  fail "F0nr: check의 원격 호출이 기대와 다름"
  cat "$KC_LOG" >&2
fi
FAKE=$base
run F13 16 "묶음 인증서 지문이 --expect-fp 목록 밖" "Git 묶음(ref real의 values-vm.yaml)이 --expect-fp(시험 발급 기관) 밖" -- check --cluster vm --git-ref real --expect-fp "$CA_FP"
run F14 10 "기대 API 주소를 저장소 값으로 정할 수 없어" "운영은 기대 주소가 없어 렌더·kubectl 전에 거절" -- check-secrets --cluster prod --git-ref test --expect-fp "$CA_FP"
no_remote F14r
if [[ -s $KC_LOCAL_LOG ]]; then fail "F14l: kubeconfig를 읽었다"; else pass "F14l: kubeconfig도 읽지 않음"; fi
FAKE=$(variant f1)
cat "$W/ca.pem" "$W/other.pem" | base64 -w0 >"$(fk "$FAKE" "$(a_sec cert-manager olive-internal-ca-g1)").out"
run F1 13 "인증서 한 장이 아니다(2장)" "발급 기관 tls.crt가 두 장" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f2)
read -r ns sec <"$W/leaf2.where"
b64 "$W/leafother.pem" >"$(fk "$FAKE" "$(a_sec "$ns" "$sec")").out"
run F2 14 "한 장으로 검증되지 않는다" "leaf 하나가 다른 발급 기관 서명" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f3)
k=$(fk "$FAKE" "$A_CERTS").out
jq --arg t "$(date -u -d '+10 days' +%Y-%m-%dT%H:%M:%SZ)" '(.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .status.notAfter) = $t' "$(fk "$base" "$A_CERTS").out" >"$k"
run F3 15 "(Certificate status)" "발급 기관 남은 기간(10일) < leaf 수명(720h), Secret 없이 Certificate status로" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f4)
jq --rawfile o "$W/other.pem" '.items[1].data["ca-bundle.pem"] = $o' "$(fk "$base" "$A_TRUST").out" >"$(fk "$FAKE" "$A_TRUST").out"
run F4 17 "Git 묶음과 다르다" "ConfigMap 하나가 Git 묶음과 다름" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f5)
echo 'error: the server has asked for the client to provide credentials' >"$(fk "$FAKE" "$A_CERTS").out"
echo 1 >"$(fk "$FAKE" "$A_CERTS").rc"
run F5 11 "읽기 실패: kubectl get certificates" "일부 출력 뒤 Certificate 읽기 실패" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f6)
: >"$(fk "$FAKE" "$(a_sec cert-manager olive-internal-ca-g1)").out"
run F6 12 "tls.crt가 비었거나 없다" "발급 기관 tls.crt 빈 값(누락 허용으로 키 없음도 빈 출력)" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f7)
printf '%s' 'node-a node-b' >"$(fk "$FAKE" "$A_NODES").out"
run F7 10 "노드가 vm-node 하나가 아니다" "노드가 vm-node 하나가 아님" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f8)
jq '.items |= map(select(.metadata.namespace != "app-homelab-bot"))' "$(fk "$base" "$A_TRUST").out" >"$(fk "$FAKE" "$A_TRUST").out"
run F8 17 "빠짐: app-homelab-bot/olive-link-files" "봇 네임스페이스 신뢰 묶음 ConfigMap 빠짐" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f10)
echo no >"$(fk "$FAKE" "$A_CANI").out"
echo 1 >"$(fk "$FAKE" "$A_CANI").rc"
run F10 22 "get 권한이 없다" "발급 기관 Secret get 권한 없음" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f11)
rm -f -- "$(fk "$FAKE" "$A_TRUST").out"
run F11 11 "읽기 실패: kubectl get configmaps" "신뢰 묶음 ConfigMap 읽기 실패(가짜 응답 없음)" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant f12)
b64 "$W/other.pem" >"$(fk "$FAKE" "$(a_sec cert-manager olive-internal-ca-g1)").out"
run F12 16 "서명하는 발급 기관 지문이 --expect-fp 목록 밖" "발급 기관 Secret의 인증서가 --expect-fp 밖" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
run F12c 16 "Git 묶음에 서명하는 발급 기관" "발급 기관 Secret의 인증서가 --expect-fp 안이지만 Git 묶음에 없음" -- check-secrets "${C[@]}" --expect-fp "$CA_FP" --expect-fp "$OTHER_FP"
FAKE=$base
run F12b 16 "묶음 인증서 지문이 --expect-fp 목록 밖" "--expect-fp가 묶음과 다름" -- check-secrets "${C[@]}" --expect-fp "$OTHER_FP"
# F15: Secret 읽기가 실패하며 stderr에 표식을 낸다(kuberc로 누락 허용이 꺼졌을 때 kubectl이 객체를 진단에 싣는 모양). 표식이 바깥에 나오면 안 된다.
FAKE=$(variant f15)
k=$(fk "$FAKE" "$(a_sec cert-manager olive-internal-ca-g1)")
: >"$k.out"
echo 1 >"$k.rc"
printf 'error: template: output:1: map has no entry for key "tls.crt" in {"data":{"tls.key":"PKITEST-STDERR-MARKER"}}\n' >"$k.err"
run F15 11 "kubectl 오류 출력은 Secret 내용을 담을 수 있어 내지 않는다" "Secret 읽기 실패의 kubectl stderr" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
if [[ $OUT == *PKITEST-STDERR-MARKER* ]]; then fail "F15r: Secret 요청의 kubectl stderr가 밖으로 나왔다"; else pass "F15r: Secret 요청의 kubectl stderr를 내지 않음"; fi
# F16: 클러스터의 신뢰 묶음이 Git 묶음과 다르면(같은 인증서 두 번) 17. 파일 묶음으로 Git을 대신할 길은 R13이 막는다.
FAKE=$(variant f16)
cat "$W/ca.pem" "$W/ca.pem" >"$W/dup.pem"
jq --rawfile b "$W/dup.pem" '.items |= map(.data["ca-bundle.pem"] = $b)' "$(fk "$base" "$A_TRUST").out" >"$(fk "$FAKE" "$A_TRUST").out"
run F16 17 "Git 묶음과 다르다" "모든 ConfigMap이 Git과 다른 묶음(같은 인증서 두 장)" -- check "${C[@]}" --expect-fp "$CA_FP"

# ---------------------------------------------------------------------- 대상 누락·다른 CA·빈 필드
FAKE=$(variant n1)
jq '.items |= map(select((.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-tls") | not))' "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
run N1 19 "빠짐: olive-diagnosis/olive-tls" "진단 Certificate만 뺌" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
jq '.items |= map(select((.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-trust") | not))' "$(fk "$base" "$A_TRUST").out" >"$(fk "$FAKE" "$A_TRUST").out"
run N1b "17|19" "빠짐: olive-diagnosis/olive-" "진단 Certificate와 신뢰 ConfigMap을 함께 뺌(어느 대조가 먼저 잡아도 실패)" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant n2)
jq '(.items[] | select(.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-trust") | .metadata.name) = "olive-trust-x"' "$(fk "$base" "$A_TRUST").out" >"$(fk "$FAKE" "$A_TRUST").out"
run N2 17 "더함: olive-diagnosis/olive-trust-x" "진단 olive-trust 이름을 바꿈" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant n3)
jq '.items += [(.items[0] | .metadata.name = "olive-internal-g9" | .spec.ca.secretName = "olive-internal-ca-g9")]' "$(fk "$base" "$A_ISS").out" >"$(fk "$FAKE" "$A_ISS").out"
run N3 19 '더함: {"name":"olive-internal-g9"' "라벨 맞는 별도 ClusterIssuer를 더함" -- check-secrets "${C[@]}" --expect-fp "$CA_FP" --expect-fp "$OTHER_FP"
FAKE=$(variant n4)
echo yes >"$(fk "$FAKE" "$A_CANI").out"
echo 1 >"$(fk "$FAKE" "$A_CANI").rc"
run N4 11 "권한 확인 실패(rc 1)" "can-i가 yes를 출력하고 1로 끝남" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant n5)
jq '(.items[] | select(.metadata.namespace == "olive-reader" and .metadata.name == "olive-tls") | .spec.secretName) = ""' "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
run N5 12 "Certificate 필수 필드가 비었다(spec.secretName·spec.duration): olive-reader/olive-tls" "leaf spec.secretName 빈 칸" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant n6)
jq '(.items[] | select(.metadata.namespace == "olive-reader" and .metadata.name == "olive-tls") | .spec.secretName) = "unrelated-secret"' "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
run N6 19 "unrelated-secret" "leaf secretName이 Git 렌더와 다름(예상 밖 Secret을 읽기 전에 멈춤)" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
# N7: 렌더(ref n7)와 실제가 함께 olive-tls leaf의 secretName을 승인 목록 밖 이름으로 바꿈. 첫 Secret 요청 전에 23으로 멈춰야 한다.
FAKE=$(variant n7)
jq '(.items[] | select(.metadata.name == "olive-tls") | .spec.secretName) = "unapproved-demo"' "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
for p in olive-control olive-diagnosis olive-reader olive-session; do
  cp -- "$(fk "$base" "$(a_sec "$p" olive-tls)").out" "$(fk "$FAKE" "$(a_sec "$p" unapproved-demo)").out"
done
run N7 23 "Git 렌더의 읽을 대상이 승인 목록과 다르다" "렌더와 실제가 함께 olive-tls secretName을 unapproved-demo로 바꿈" -- check-secrets --cluster vm --git-ref n7 --expect-fp "$CA_FP"
if grep -q 'secret' "$KC_LOG" || [[ -s $CURL_LOG ]]; then fail "N7r: 멈추기 전에 Secret을 요청했다"; else pass "N7r: Secret 요청 0건(메타데이터 포함)"; fi
run N7t 23 "승인 목록과 다르다" "같은 렌더에서 targets도 다름을 낸다" -- targets --cluster vm --git-ref n7
FAKE=$(variant n8)
jq --arg t "$(date -u -d '+2 days' +%Y-%m-%dT%H:%M:%SZ)" '
  (.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1")) as $ca
  | (.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .spec.secretName) = "pkitest-other-ca"
  | .items += [($ca | .metadata.name = "pkitest-real-ca" | .status.notAfter = $t)]' "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
run N8 19 "정확히 한 건이 아니다" "같은 이름 CA Certificate가 다른 Secret을 씀, 실제 서명 Secret의 Certificate는 2일 뒤 만료" -- check "${C[@]}" --expect-fp "$CA_FP"


# ---------------------------------------------------------------------- 세대·남은 발급 기관·승인 규칙·승인 사유(쓰는 절차 조건 3·8·10·11)
# gens_fake <폴더 이름> <세대 2 인증서 이름>: ref gens(세대 [1,2])에 맞게 실제 응답에 세대 2의 ClusterIssuer·발급 기관 Certificate·
# Secret(tls.crt, 메타데이터)·권한을 더한다. 승인 목록에 세대 2를 더한 사본(SUT2)으로 돈다.
gens_fake() {
  local d
  d=$(variant "$1")
  jq '.items += [(.items[] | select(.metadata.name == "olive-internal-g1") | .metadata.name = "olive-internal-g2" | .metadata.uid = "5d0c7c43-1f0e-4f5e-9a2e-2c1e0b9f0a02" | .spec.ca.secretName = "olive-internal-ca-g2")]' \
    "$(fk "$base" "$A_ISS").out" >"$(fk "$d" "$A_ISS").out"
  jq '.items += [(.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .metadata.name = "olive-internal-ca-g2" | .metadata.uid = "8a3e6f10-6b2d-4f7c-b1d9-0c4e2a7b5d03" | .spec.secretName = "olive-internal-ca-g2")]' \
    "$(fk "$base" "$A_CERTS").out" >"$(fk "$d" "$A_CERTS").out"
  echo yes >"$(fk "$d" "$A_CANI2").out"
  b64 "$W/$2.pem" >"$(fk "$d" "$(a_sec cert-manager olive-internal-ca-g2)").out"
  meta_ok "$d" cert-manager olive-internal-ca-g2 3c9b8e2a-4d1f-4a6b-8e0c-7f2d1a5b9c04 2026-12-22T01:00:00Z
  printf '%s\n' "$d"
}
SUBJ=$SUT2
FAKE=$(gens_fake e0 ca2)
run E0 0 "읽은 Secret 7개" "세대 둘(지금 세대 1), 세대마다 다른 키: 두 세대 Secret을 모두 읽음" -- check-secrets --cluster vm --git-ref gens --expect-fp "$CA_FP"
if [[ $OUT == *"발급 기관 세대 2개의 공개 키가 서로 다르다"* && $OUT == *"세대 olive-internal-g2 (cert-manager/olive-internal-ca-g2): UID 3c9b8e2a-4d1f-4a6b-8e0c-7f2d1a5b9c04, 생성 2026-12-22T01:00:00Z, 지문 $(fp "$W/ca2.pem")"* ]]; then
  pass "E0o: 서명하지 않는 세대의 UID·생성 시각·지문을 내고 공개 키 비교를 통과"
else fail "E0o: 세대 2 줄이나 공개 키 비교 줄이 없다"; fi
FAKE=$(gens_fake e1 ca-samekey)
run E1 24 "같은 공개 키를 쓴다" "세대 둘이 같은 키(지문은 다름)" -- check-secrets --cluster vm --git-ref gens --expect-fp "$CA_FP"
SUBJ=$SUT
FAKE=$(gens_fake e1t ca2)
run E1t 23 "Git 렌더의 읽을 대상이 승인 목록과 다르다" "세대 둘인데 승인 목록에 세대 2가 없음(지금 승인 목록)" -- check-secrets --cluster vm --git-ref gens --expect-fp "$CA_FP"

FAKE=$(variant e2)
jq '.items += [(.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .metadata.name = "olive-internal-ca-g0" | .spec.secretName = "olive-internal-ca-g0")]' \
  "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
run E2 19 "더함: olive-internal-ca-g0/olive-internal-ca-g0" "값에서 뺀 옛 세대 발급 기관 Certificate가 남음" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant e2b)
jq '.items += [(.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .metadata.name = "leftover-ca" | .metadata.labels = {} | .spec.secretName = "olive-internal-ca-g0")]' \
  "$(fk "$base" "$A_CERTS").out" >"$(fk "$FAKE" "$A_CERTS").out"
run E2b 19 "더함: leftover-ca/olive-internal-ca-g0" "라벨 없이 이름도 다른 남은 발급 기관 Certificate(secretName·자체 서명 Issuer로 잡음)" -- check "${C[@]}" --expect-fp "$CA_FP"

# pol_fake <폴더 이름> <jq 식>: 승인 규칙 목록 응답만 바꾼다.
pol_fake() {
  local d
  d=$(variant "$1")
  jq "$2" "$(fk "$base" "$A_POL").out" >"$(fk "$d" "$A_POL").out"
  printf '%s\n' "$d"
}
FAKE=$(pol_fake e3 '(.items[] | select(.metadata.name == "olive-tls-reader") | .spec.selector.issuerRef.name) = "olive-internal-g2"')
run E3 26 "더함: olive-tls-reader/olive-internal-g2/ClusterIssuer/cert-manager.io" "규칙 하나의 issuerRef가 렌더와 다름" -- check "${C[@]}" --expect-fp "$CA_FP"
wild='{apiVersion: "policy.cert-manager.io/v1alpha1", kind: "CertificateRequestPolicy", metadata: {name: "pkitest-wild", uid: "b7e1c2d3-0000-4000-8000-00000000e3b0", creationTimestamp: "2026-12-21T00:00:00Z", generation: 1, resourceVersion: "9001"}, spec: {allowed: {isCA: false}, selector: {issuerRef: {name: "olive-*"}}}, status: {conditions: [{type: "Ready", status: "True", reason: "Ready", message: "CertificateRequestPolicy is ready for approval evaluation", lastTransitionTime: "2026-12-21T00:00:00Z", observedGeneration: 1}]}}'
FAKE=$(pol_fake e3b ".items += [$wild]")
run E3b 26 "더함: pkitest-wild/olive-*//" "라벨 없는 와일드카드 규칙이 올리브 발급 기관을 고름" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(pol_fake e3c ".items += [($wild | .metadata.name = \"pkitest-barman\" | .spec.selector.issuerRef = {name: \"cnpg-*\", kind: \"Issuer\"})]")
run E3c 0 "결과: 통과" "대조군: 올리브 밖 Issuer만 고르는 라벨 없는 규칙은 세지 않음" -- check "${C[@]}" --expect-fp "$CA_FP"

# cr_fake <폴더 이름> <jq 식>: CertificateRequest 목록 응답만 바꾼다. RD·SD는 녹화한 olive-reader·olive-session leaf의 요청이다.
cr_fake() {
  local d
  d=$(variant "$1")
  jq "$2" "$(fk "$base" "$A_CR").out" >"$(fk "$d" "$A_CR").out"
  printf '%s\n' "$d"
}
RD='.items[] | select(.metadata.namespace == "olive-reader" and .metadata.name == "olive-tls-1")'
SD='.items[] | select(.metadata.namespace == "olive-session" and .metadata.name == "olive-tls-1")'
DEFAULT_OK='.status.conditions[0] |= (.reason = "cert-manager.io" | .message = "Certificate request has been approved by cert-manager.io")'
DENIED='[{type: "Denied", status: "True", reason: "policy.cert-manager.io", message: "No policy approved this request: [olive-tls-reader: spec.allowed.uris.values: Invalid value]", lastTransitionTime: "2026-12-21T07:00:00Z"}, {type: "Ready", status: "False", reason: "Denied", message: "The CertificateRequest was denied by an approval controller", lastTransitionTime: "2026-12-21T07:00:00Z"}]'
FAKE=$(cr_fake e4 "($RD) |= ($DEFAULT_OK)")
run E4 27 "승인 사유 cert-manager.io" "leaf 요청을 기본 승인자가 승인" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e5 "($RD | .status) = {}")
run E5 29 "olive-tls-1(리비전 1, 발급 기관 olive-internal-g1)에 승인도 거절도 없다" "leaf 요청에 승인도 거절도 없음(고르는 규칙 없음)" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e5b "($RD | .status.conditions) = $DENIED")
run E5b 28 "거절됨" "leaf 요청이 거절됨" -- check "${C[@]}" --expect-fp "$CA_FP"
# 최신은 리비전으로 고른다: 리비전 2를 목록 앞에, 생성 시각을 리비전 1보다 이르게 둔다.
REV2='(.metadata.name = "olive-tls-2" | .metadata.uid = "c4d5e6f7-0000-4000-8000-0000000000e6" | .metadata.annotations["cert-manager.io/certificate-revision"] = "2" | .metadata.creationTimestamp = "2026-12-01T00:00:00Z")'
FAKE=$(cr_fake e6 ".items = [($RD | $REV2 | .status = {})] + .items")
run E6 29 "요청 olive-tls-2(리비전 2" "리비전 2가 미처리(리비전 1은 승인, 목록 순서·생성 시각은 리비전 1이 뒤)" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e6c ".items = [($RD | $REV2)] + .items | ($RD) |= ($DEFAULT_OK)")
run E6c 0 "결과: 통과" "대조군: 리비전 2가 승인 규칙 승인이면 옛 리비전 1의 기본 승인자 사유는 보지 않음" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e7 "($RD | .spec.issuerRef.name) = \"olive-internal-g0\"")
run E7 30 "지금 발급 기관 olive-internal-g1의 요청이 아니다" "최신 요청이 다른 세대의 발급 기관(새 세대 요청이 아직 없음)" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e7b ".items += [($RD | .metadata.name = \"olive-tls-1b\" | .metadata.uid = \"d5e6f7a8-0000-4000-8000-0000000000e7\")]")
run E7b 30 "리비전 1 요청이 2개" "같은 리비전 요청 둘(최신을 정할 수 없음)" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e7c ".items |= map(select((.metadata.namespace == \"olive-reader\") | not))")
run E7c 30 "CertificateRequest가 없다" "leaf 요청 없음" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e7d ".items += [($RD | .metadata.name = \"pkitest-direct\" | .metadata.uid = \"e6f7a8b9-0000-4000-8000-0000000000e8\" | .metadata.annotations[\"cert-manager.io/certificate-revision\"] = \"9\" | del(.metadata.ownerReferences))] | ($RD | .status) = {}")
run E7d 29 "olive-tls-1(리비전 1" "소유자 없는 직접 요청(리비전 9, 승인)은 leaf의 최신으로 치지 않음" -- check "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(cr_fake e8 "($RD | .status) = {} | ($SD) |= ($DEFAULT_OK)")
run E8 27 "leaf olive-reader/olive-tls: 요청 olive-tls-1(리비전 1, 발급 기관 olive-internal-g1)에 승인도 거절도 없다" "leaf 둘이 다른 이유로 실패하면 둘 다 내고 기본 승인자(27)로 끝남" -- check "${C[@]}" --expect-fp "$CA_FP"
if [[ $OUT == *"leaf olive-session/olive-tls: 요청 olive-tls-1(리비전 1, 발급 기관 olive-internal-g1) 승인 사유 cert-manager.io"* ]]; then pass "E8o: 둘째 leaf 줄도 냄"; else fail "E8o: 둘째 leaf 줄이 없다"; fi

# 메타데이터 GET: 없음(404)과 실패를 가르고, 메타데이터가 아닌 응답은 내용을 내지 않는다.
MK=$(key_of "meta-$(a_meta cert-manager olive-internal-ca-g1)")
FAKE=$(variant m1)
printf '%s' '{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"secrets \"olive-internal-ca-g1\" not found","reason":"NotFound","details":{"name":"olive-internal-ca-g1","kind":"secrets"},"code":404}' >"$FAKE/$MK.out"
echo 404 >"$FAKE/$MK.code"
run M1 25 "클러스터에 없다(메타데이터 GET 404)" "발급 기관 Secret 메타데이터 GET이 NotFound" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
if grep -q '^-n .* get secret ' "$KC_LOG"; then fail "M1r: 없음을 본 뒤에도 Secret 본문을 요청했다"; else pass "M1r: Secret 본문 요청 0건"; fi
FAKE=$(variant m2)
printf '%s' '{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"etcdserver: request timed out","reason":"InternalError","code":500}' >"$FAKE/$MK.out"
echo 500 >"$FAKE/$MK.code"
run M2 11 "메타데이터 요청 실패(HTTP 500)" "메타데이터 GET이 500(없음과 다른 코드)" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
FAKE=$(variant m3)
printf '%s' '{"kind":"Secret","apiVersion":"v1","metadata":{"name":"olive-internal-ca-g1","namespace":"cert-manager","uid":"x","creationTimestamp":"2026-12-18T07:28:19Z"},"data":{"tls.key":"PKITEST-META-MARKER"}}' >"$FAKE/$MK.out"
echo 200 >"$FAKE/$MK.code"
run M3 11 "메타데이터가 아닌 응답" "서버가 메타데이터 대신 본문을 보냄" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
if [[ $OUT == *PKITEST-META-MARKER* ]]; then fail "M3r: 본문 응답 내용이 밖으로 나왔다"; else pass "M3r: 본문 응답 내용을 내지 않음"; fi
FAKE=$(variant m4)
rm -f -- "$FAKE/$MK.out" "$FAKE/$MK.code"
run M4 11 "메타데이터 요청 실패: Secret cert-manager/olive-internal-ca-g1" "메타데이터 요청 연결 실패" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"

# ---------------------------------------------------------------------- 명령 치환 안 jq 실패
# PATH 앞에 둔 jq가 지정한 인자 조합에서만 5로 끝난다. JQ_FAIL_ARGS는 인자 글자와 같을 때, JQ_AFTER_ARGS는 글롭으로 맞는 호출 중
# N번째만 결과를 낸 뒤 5로 끝난다(임시 폴더 경로가 붙는 호출을 *로 맞춘다).
mkdir -p "$W/shim"
real_jq=$(command -v jq)
printf '%s\n' '#!/usr/bin/env bash' \
  '[[ "$*" == "${JQ_FAIL_ARGS:-}" ]] && exit 5' \
  'if [[ -n "${JQ_AFTER_ARGS:-}" && "$*" == $JQ_AFTER_ARGS ]]; then' \
  '  echo x >>"$JQ_AFTER_COUNT"' \
  "  if (( \$(wc -l <\"\$JQ_AFTER_COUNT\") == JQ_AFTER_NTH )); then '$real_jq' \"\$@\"; exit 5; fi" \
  'fi' \
  "exec '$real_jq' \"\$@\"" >"$W/shim/jq"
chmod +x "$W/shim/jq"
FAKE=$base JQSHIM=$W/shim
JQ_FAIL_ARGS='-r .[]'
run N9 11 "신뢰 묶음 목록 jq 실패" "신뢰 묶음 목록 열거 jq만 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
JQ_FAIL_ARGS='-r .[] | .[3]'
run N10 11 "jq 실패" "leaf 수명 목록 jq만 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
JQ_FAIL_ARGS='-r .[] | join("\u001f")'
run N11 11 "leaf 목록 jq 실패" "leaf 검증 목록 jq만 종료 5" -- check-secrets "${C[@]}" --expect-fp "$CA_FP"
JQ_FAIL_ARGS='-r map(.[4]) | unique | .[]'
run N12 11 "jq 실패" "서명 발급 기관 목록 jq만 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
JQ_FAIL_ARGS=
# 표준 입력으로 받는 jq length는 leaf 수 → 신뢰 묶음 수 순서로 불린다.
jq_after() {
  JQ_AFTER_ARGS=$1 JQ_AFTER_NTH=$2
  : >"$W/jq-after.count"
}
jq_after length 1
run N13 11 "leaf 수 확인 실패" "첫 jq length(leaf 수)가 수를 출력한 뒤 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
jq_after length 2
run N13b 11 "jq 실패" "둘째 jq length(신뢰 묶음 수)가 수를 출력한 뒤 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
jq_after '-c .issuers *' 1
run N14 11 "기대 발급 기관 jq 실패" "기대 발급 기관 목록 jq가 출력한 뒤 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
jq_after '-c .leaves *' 1
run N15 11 "기대 leaf jq 실패" "기대 leaf 목록 jq가 출력한 뒤 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
jq_after '-c .trust *' 1
run N16 11 "기대 신뢰 묶음 jq 실패" "기대 신뢰 묶음 목록 jq가 출력한 뒤 종료 5" -- check "${C[@]}" --expect-fp "$CA_FP"
jq_after '' 0
run N9c 0 "결과: 통과" "대조군: 같은 shim, 실패 지정 없음" -- check "${C[@]}" --expect-fp "$CA_FP"
JQSHIM=

# ---------------------------------------------------------------------- 대상 고정(기대 주소, 다른 클러스터 kubeconfig)
FAKE=$base
mv -- "$KC_WANT_CFG" "$W/kubeconfig.away"
run P1 10 "kubeconfig가 없다" "VM kubeconfig 없음: 네트워크 호출 전에 멈춤" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote P1r
mv -- "$W/kubeconfig.away" "$KC_WANT_CFG"
: >"$FAKE_HOME/.kube/homelab.yaml"
printf '%s %s\n' "$KC_WANT_CFG" "$KC_WANT_SRV" "$FAKE_HOME/.kube/homelab.yaml" "$KC_WANT_SRV" >"$KC_SERVERS"
run P2 10 "같은 API 주소" "운영 kubeconfig가 같은 API 주소: 네트워크 호출 전에 멈춤" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote P2r
rm -f -- "$FAKE_HOME/.kube/homelab.yaml"
# P3: kubeconfig가 vm.env NODE_IP로 만든 기대 주소가 아닌 곳(문서용 주소)을 가리킴. 그 주소로 첫 조회를 보내면 안 된다.
printf '%s %s\n' "$KC_WANT_CFG" https://192.0.2.10:6443 >"$KC_SERVERS"
run P3 10 "기대 주소(https://192.168.122.10:6443)와 다르다" "kubeconfig 주소가 기대 주소와 다름" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote P3r
vm_servers

# ---------------------------------------------------------------------- 클러스터 설정은 source하지 않는다
run G1 0 "결과: 통과" "REF(evil)의 클러스터 설정에 명령 치환이 있어도 렌더만 쓴다" -- check-secrets --cluster vm --git-ref evil --expect-fp "$CA_FP"
if [[ -e $W/pwned-ref ]]; then fail "G1r: REF의 클러스터 설정 안 명령이 실행됐다"; else pass "G1r: REF의 클러스터 설정 안 명령이 실행되지 않음"; fi
printf 'PKITEST_X="$(touch %s)"\n' "$W/pwned-wt" >>"$TR/host/clusters/vm.env"
run G2 20 "KEY=\"리터럴\" 꼴이 아니다" "작업 트리 클러스터 설정의 명령 치환은 거절" -- check "${C[@]}" --expect-fp "$CA_FP"
if [[ -e $W/pwned-wt ]]; then fail "G2r: 작업 트리 클러스터 설정 안 명령이 실행됐다"; else pass "G2r: 작업 트리 클러스터 설정 안 명령이 실행되지 않음"; fi
no_remote G2k
trg checkout -q -- host/clusters/vm.env
printf 'NODE_NAME="other-node"\n' >>"$TR/host/clusters/vm.env"
run G3 20 "NODE_NAME가 두 번 있다" "같은 키 두 번" -- check "${C[@]}" --expect-fp "$CA_FP"
trg checkout -q -- host/clusters/vm.env
printf 'KUBE_CONTEXT=homelab\n' >>"$TR/host/clusters/prod.env"
run G4 20 "prod.env" "다른 클러스터 설정의 따옴표 없는 줄도 거절(대상 고정 대조 중)" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote G4k
trg checkout -q -- host/clusters/prod.env
# NUL 뒤의 줄은 read가 버려, 줄 검사에 닿지 않은 채 앞부분만으로 대상 확인을 마칠 수 있다.
printf '\0NODE_NAME="another"\n' >>"$TR/host/clusters/vm.env"
run G5 20 "vm.env에 NUL 바이트가 있다" "작업 트리 클러스터 설정의 NUL 뒤 중복 키" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote G5k
trg checkout -q -- host/clusters/vm.env
mv -- "$TR/host/clusters/vm.env" "$W/vm.env.aside"
mkdir "$TR/host/clusters/vm.env"
run G6 11 "vm.env를 읽지 못함" "클러스터 설정 경로가 폴더(읽기 실패)" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote G6k
rmdir -- "$TR/host/clusters/vm.env"
mv -- "$W/vm.env.aside" "$TR/host/clusters/vm.env"
cp -- "$TR/host/clusters/vm.env" "$W/vm.env.orig"
pad_to "$((READ_MAX + 1))" "$TR/host/clusters/vm.env" "$W/vm.env.orig"
run G7 20 "vm.env가 크기 상한" "상한 + 1바이트 클러스터 설정(빈 줄 뒤 정상 줄)" -- check "${C[@]}" --expect-fp "$CA_FP"
no_remote G7k
trg checkout -q -- host/clusters/vm.env
run T3 0 "결과: 같음" "시험 저장소의 ref test도 승인 목록과 같음" -- targets --cluster vm --git-ref test
SUBJ=$ST

# ---------------------------------------------------------------------- 신호 중단
# 묶음 FIFO를 연 채 읽기에서 막힌 동안 신호를 보내고, 종료 코드와 남은 임시 항목을 본다. 쓰는 쪽은 일부만 쓰고 열어 둔다.
# 준비 확인은 자식의 fd 목록에 FIFO가 보일 때까지 횟수로 기다린다. 띄운 프로세스는 기록한 pid로만 끝내고 기다린다.
declare -A want_rc=([TERM]=143 [INT]=130 [HUP]=129)
for sig in TERM INT HUP; do
  mkdir -p "$W/tmpd-$sig"
  mkfifo "$W/fifo-$sig"
  # exec: 쓰는 쪽 셸 자체가 sleep이 되어, 기록한 wpid를 끝내면 FIFO를 연 프로세스가 남지 않는다.
  { printf -- '-----BEGIN CERTIFICATE-----\n' && exec sleep 60; } >"$W/fifo-$sig" &
  wpid=$!
  # 함정: 작업 제어 없는 셸의 & 자식은 SIGINT를 무시한 채 뜬다. set -m 아래서 띄워야 INT가 닿는다.
  set -m
  TMPDIR=$W/tmpd-$sig bash "$ST" bundle --bundle-file "$W/fifo-$sig" --expect-fp "$CA_FP" >/dev/null 2>&1 &
  spid=$!
  set +m
  ready=0
  # 쓰는 쪽도 다 써서 sleep에 들어갈 때까지 기다린다(자기가 sleep이 됐거나 자식을 띄움). 그래야 아래 자식 목록이 빠지지 않는다.
  for _ in $(seq 300); do
    wcomm=$(cat /proc/"$wpid"/comm 2>/dev/null || true)
    wkids=$(cat /proc/"$wpid"/task/"$wpid"/children 2>/dev/null || true)
    if [[ $(readlink /proc/"$spid"/fd/* 2>/dev/null || true) == *"$W/fifo-$sig"* && ($wcomm == sleep || -n $wkids) ]]; then
      ready=1
      break
    fi
    sleep 0.1
  done
  # 이 사례가 띄운 프로세스: 확인 대상, 쓰는 쪽, 쓰는 쪽의 자식. 끝난 뒤 모두 /proc에 없어야 한다.
  mine=("$spid" "$wpid")
  read -ra wk <<<"$(cat /proc/"$wpid"/task/"$wpid"/children 2>/dev/null || true)"
  mine+=("${wk[@]}")
  kill "-$sig" "$spid" 2>/dev/null || true
  rc=0
  wait "$spid" || rc=$?
  kill "$wpid" 2>/dev/null || true
  wait "$wpid" 2>/dev/null || true
  alive=()
  for p in "${mine[@]}"; do [[ ! -e /proc/$p ]] || alive+=("$p"); done
  left=("$W/tmpd-$sig"/* "$W/tmpd-$sig"/.[!.]*)
  if ((ready == 1 && rc == want_rc[$sig] && ${#left[@]} == 0 && ${#alive[@]} == 0)); then
    pass "S-$sig: 묶음을 읽는 중 $sig → exit $rc, 남은 임시 항목 0개, 띄운 프로세스 ${#mine[@]}개 모두 끝남"
  else
    fail "S-$sig: 준비 $ready, exit $rc(기대 ${want_rc[$sig]}), 남은 임시 항목 ${#left[@]}개, 남은 프로세스 ${alive[*]:-없음}"
    # 남은 것은 이 사례가 띄운 pid뿐이므로 그것만 끝낸다.
    for p in "${alive[@]}"; do kill "$p" 2>/dev/null || true; done
  fi
  rm -f -- "$W/fifo-$sig"
  rmdir -- "$W/tmpd-$sig"
done

printf '%s개 중 실패 %s개\n' "$CASES" "$FAILS"
((FAILS == 0))
