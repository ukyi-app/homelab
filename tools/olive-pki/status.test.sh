#!/usr/bin/env bash
# tools/olive-pki/status.sh의 시험. ci(단계 olive-pki status)가 부른다. 클러스터·네트워크 없이 돈다.
#   클러스터 응답은 시험 클러스터에서 읽은 실제 응답(fixtures/, Certificate·ClusterIssuer·신뢰 묶음 ConfigMap 목록)의 모양에
#   시험용 발급 기관·leaf 인증서를 넣은 가짜 응답(PKI_STATUS_FAKE_DIR)으로 대신한다. 시험 키는 임시 폴더에서 만들고 인증서를 낸 뒤 바로 지운다.
#   기대 대상은 HEAD의 Git 렌더에서 온다(--git-ref HEAD). 차트가 바뀌어 fixtures와 갈라지면 F0이 19로 실패한다.
#   대상 고정(pin_target)은 PATH 앞의 가짜 kubectl로 본다. 가짜는 config view만 로컬로 답하고 그 밖의 호출은 --server 고정을 단언한다.
# 기대 종료 코드는 status.sh 머리의 종료 코드 표에서 온다. 거절 사례는 코드와 함께 그 거절만 내는 문구를 단언한다.
# 가짜 jq·kubectl의 본문은 그 셸에서 펼쳐질 글자라 작은따옴표로 쓴다.
# shellcheck disable=SC2016
set -euo pipefail
shopt -s nullglob

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ST=$HERE/status.sh
REAL=$HERE/fixtures
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }
die() { printf '시험 준비 실패: %s\n' "$*" >&2; exit 1; }

W=$(mktemp -d)
trap 'rm -rf -- "$W"' EXIT

# 시험 발급 기관 하나: <이름> <일수>. 키는 leaf 서명에 쓰고 아래에서 지운다.
mk_ca() {
  openssl ecparam -name prime256v1 -genkey -noout -out "$W/$1.key" 2>/dev/null || die "CA 키"
  openssl req -new -x509 -key "$W/$1.key" -subj "/CN=pkitest-$1" -days "$2" \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -out "$W/$1.pem" 2>/dev/null || die "CA 인증서"
}
# leaf 하나: <출력 이름> <서명 CA 이름> <URI>
mk_leaf() {
  openssl ecparam -name prime256v1 -genkey -noout -out "$W/$1.key" 2>/dev/null || die "leaf 키"
  openssl req -new -key "$W/$1.key" -subj / -out "$W/$1.csr" 2>/dev/null || die "leaf CSR"
  printf 'subjectAltName=URI:%s\n' "$3" >"$W/$1.ext"
  openssl x509 -req -in "$W/$1.csr" -CA "$W/$2.pem" -CAkey "$W/$2.key" -CAcreateserial -days 30 -extfile "$W/$1.ext" -out "$W/$1.pem" 2>/dev/null || die "leaf 서명"
  rm -f -- "$W/$1.key" "$W/$1.csr" "$W/$1.ext"
}
key_of() { bash "$ST" fake-key "$@"; }
b64() { base64 -w0 <"$1"; }
fp() {
  local o
  o=$(openssl x509 -in "$1" -noout -fingerprint -sha256)
  printf '%s\n' "${o#*=}"
}

mk_ca ca 3650
mk_ca other 3650
CA_FP=$(fp "$W/ca.pem")
OTHER_FP=$(fp "$W/other.pem")

# 기본 가짜 응답(F0). 대상 leaf와 Secret 이름은 녹화한 Certificate 목록에서 읽는다.
base=$W/f0
mkdir -p "$base"
printf '%s' vm-node >"$base/$(key_of nodes).out"
cp "$REAL/clusterissuers.json" "$base/$(key_of issuers).out"
cp "$REAL/certificates.json" "$base/$(key_of certs).out"
echo yes >"$base/$(key_of can-i olive-internal-ca-g1).out"
b64 "$W/ca.pem" >"$base/$(key_of tls-crt cert-manager olive-internal-ca-g1).out"
rows=$(jq -r '.items[] | select(.spec.issuerRef.kind == "ClusterIssuer") | [.metadata.namespace, .spec.secretName, .spec.uris[0]] | @tsv' "$REAL/certificates.json")
mapfile -t leaf_rows <<<"$rows"
[[ ${#leaf_rows[@]} == 5 ]] || die "녹화한 leaf 수가 5가 아니다: ${#leaf_rows[@]}"
i=0
for row in "${leaf_rows[@]}"; do
  IFS=$'\t' read -r ns sec uri <<<"$row"
  i=$((i + 1))
  mk_leaf "leaf$i" ca "$uri"
  b64 "$W/leaf$i.pem" >"$base/$(key_of tls-crt "$ns" "$sec").out"
  printf '%s %s\n' "$ns" "$sec" >"$W/leaf$i.where"
done
mk_leaf leafother other spiffe://olive.internal/ns/olive-diagnosis/executor/diagnosis
cp "$W/ca.pem" "$W/bundle.pem"
jq --rawfile b "$W/bundle.pem" -s '{apiVersion: "v1", kind: "List", metadata: {resourceVersion: ""}, items: ([.[].items[]] | map(.data["ca-bundle.pem"] = $b))}' \
  "$REAL/configmaps.json" "$REAL/linkfiles.json" >"$base/$(key_of trust).out"
rm -f -- "$W/ca.key" "$W/other.key" "$W"/*.srl
for k in "$W"/*.key; do die "남은 시험 키: $k"; done

variant() {
  local d=$W/$1
  mkdir -p "$d"
  cp -- "$base"/*.out "$d/"
  [[ ! -e $base/expect.json ]] || cp -- "$base/expect.json" "$d/"
  printf '%s\n' "$d"
}

# mk_expect <certs 응답> <출력>: 녹화 응답에서 렌더와 같은 꼴의 기대 대상을 만든다.
mk_expect() {
  jq -n --slurpfile i "$base/$(key_of issuers).out" --slurpfile c "$1" --slurpfile t "$base/$(key_of trust).out" '
    ([$i[0].items[] | {name: .metadata.name, secret: .spec.ca.secretName}] | sort) as $iss
    | {issuers: $iss,
       leaves: ([$c[0].items[] | select(.spec.issuerRef.kind == "ClusterIssuer") | [.metadata.namespace, .metadata.name, .spec.secretName, .spec.duration, .spec.issuerRef.name]] | sort),
       trust: ([$t[0].items[] | select(.data["ca-bundle.pem"] != null) | "\(.metadata.namespace)/\(.metadata.name)"] | sort),
       cacerts: [$c[0].items[] | select(.metadata.namespace == "cert-manager") | select(.spec.secretName as $s | $iss | any(.secret == $s)) | {name: .metadata.name, secret: .spec.secretName}]}' >"$2"
}

# run <이름> <기대 코드> <기대 문구(빈 값이면 보지 않음)> <설명> -- <status.sh 인자...>
# 가짜 폴더는 FAKE, 호출 기록은 FAKE_LOG, PATH 앞 shim 폴더는 SHIM 변수로 준다.
OUT=
run() {
  local name=$1 want=$2 msg=$3 what=$4 rc
  shift 5
  OUT=$(PATH=${SHIM:+$SHIM:}$PATH HOME=${FAKE_HOME:-$W/nohome} PKI_STATUS_FAKE_DIR=${FAKE:-} PKI_STATUS_FAKE_LOG=${FAKE_LOG:-} \
    JQ_FAIL_ARGS=${JQ_FAIL_ARGS:-} JQ_AFTER_ARGS=${JQ_AFTER_ARGS:-} JQ_AFTER_NTH=${JQ_AFTER_NTH:-0} JQ_AFTER_COUNT=$W/jq-after.count \
    bash "$ST" "$@" 2>&1) && rc=0 || rc=$?
  if [[ $rc != "$want" ]]; then
    fail "$name: $what (exit $rc, 기대 $want)"
    printf '%s\n' "$OUT" | tail -n 3 >&2
  elif [[ -n $msg && $OUT != *"$msg"* ]]; then
    fail "$name: $what (exit $rc는 맞지만 문구 '$msg' 없음)"
    printf '%s\n' "$OUT" | tail -n 3 >&2
  else
    pass "$name: $what"
  fi
}
C=(--cluster vm --git-ref HEAD)

# ---------------------------------------------------------------------- 인자(아무것도 하기 전에 거절)
FAKE=
run R1 2 "모르는 인자: --kubeconfig" "임의 kubeconfig 인자는 받지 않음" -- check "${C[@]}" --kubeconfig /nonexistent/kubeconfig.yaml --expect-fp "$CA_FP"
run R2 2 "--expect-fp(관리자가" "--expect-fp 없이 check" -- check "${C[@]}"
run R3 2 "SHA256 지문" "지문 모양이 아닌 --expect-fp" -- check "${C[@]}" --expect-fp abc
run R4 2 "--cluster가 필요하다" "--cluster 없이 check-secrets" -- check-secrets --expect-fp "$CA_FP"
run R5 2 "모르는 클러스터: nope" "host/clusters에 없는 클러스터" -- check --cluster nope --git-ref HEAD --expect-fp "$CA_FP"
run R6 2 "사용법" "모르는 단계" -- status --cluster vm
run R7 2 "모르는 인자: --expect-fp" "targets는 --expect-fp를 받지 않음" -- targets "${C[@]}" --expect-fp "$CA_FP"

# ---------------------------------------------------------------------- 승인 목록 = 렌더(클러스터 없이)
run T1 0 "결과: 같음" "vm 승인 목록이 HEAD 렌더의 읽을 Secret과 같음" -- targets "${C[@]}"
run T2 0 "결과: 같음" "prod 승인 목록이 HEAD 렌더의 읽을 Secret과 같음(인증서가 꺼진 클러스터는 둘 다 빈 목록)" -- targets --cluster prod --git-ref HEAD

# ---------------------------------------------------------------------- 묶음만
run B0 0 "결과: 묶음 통과" "묶음 정상(시험 발급 기관 한 장)" -- bundle --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
: >"$W/empty.pem"
run B1 12 "빈 입력" "빈 묶음" -- bundle --bundle-file "$W/empty.pem" --expect-fp "$CA_FP"
awk 'NR==3{print substr($0,1,20) "@@@" substr($0,24); next} {print}' "$W/ca.pem" >"$W/broken.pem"
run B2 13 "" "깨진 PEM(본문 글자 변조)" -- bundle --bundle-file "$W/broken.pem" --expect-fp "$CA_FP"
cat "$W/ca.pem" "$W/other.pem" >"$W/two.pem"
run B3 16 "--expect-fp 목록 밖" "인증서 두 장, 하나는 --expect-fp 밖" -- bundle --bundle-file "$W/two.pem" --expect-fp "$CA_FP"
run B3c 0 "결과: 묶음 통과" "인증서 두 장, 둘 다 --expect-fp 안(세대 전환 중 대조군)" -- bundle --bundle-file "$W/two.pem" --expect-fp "$CA_FP" --expect-fp "$OTHER_FP"
run B4 16 "--expect-fp 목록 밖" "다른 지문(다른 발급 기관 한 장)" -- bundle --bundle-file "$W/other.pem" --expect-fp "$CA_FP"
{
  cat "$W/ca.pem"
  openssl x509 -in "$W/ca.pem" -noout -pubkey
} >"$W/withpub.pem"
run B5 13 "인증서가 아닌 PEM 블록" "인증서가 아닌 PEM 블록(PUBLIC KEY) 섞임" -- bundle --bundle-file "$W/withpub.pem" --expect-fp "$CA_FP"
openssl ecparam -name prime256v1 -genkey -noout -out "$W/throwaway.key" 2>/dev/null
cat "$W/ca.pem" "$W/throwaway.key" >"$W/withkey.pem"
rm -f -- "$W/throwaway.key"
run B6 18 "개인 키 모양" "개인 키 블록 섞임(임시 파일에 쓰기 전에 멈춤)" -- bundle --bundle-file "$W/withkey.pem" --expect-fp "$CA_FP"
rm -f -- "$W/withkey.pem"
openssl ecparam -name prime256v1 -genkey -noout -out "$W/old.key" 2>/dev/null
openssl req -new -x509 -key "$W/old.key" -subj /CN=pkitest-old -not_before 20200101000000Z -not_after 20200102000000Z -out "$W/old.pem" 2>/dev/null
rm -f -- "$W/old.key"
run B7 16 "만료됨" "만료된 인증서" -- bundle --bundle-file "$W/old.pem" --expect-fp "$(fp "$W/old.pem")"

# ---------------------------------------------------------------------- 녹화 모양의 가짜 응답
FAKE=$base
FAKE_LOG=$W/calls-f0.log
: >"$FAKE_LOG"
run F0 0 "읽은 Secret 6개" "check-secrets 정상(녹화 모양, leaf 5, 읽은 Secret 6개)" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
# 요청 범위: Secret은 승인 목록 여섯의 단건 GET만, Secret 목록 요청은 없다. 권한 확인(auth can-i)은 Secret을 받지 않는다.
got=$(grep -E '(^| )secrets?( |/|$)' "$FAKE_LOG" | grep -v '^auth can-i ' | sort || true)
want=$(printf -- '-n %s get secret %s -o jsonpath={.data.tls\\.crt}\n' cert-manager olive-internal-ca-g1 app-homelab-bot olive-front-door-tls \
  olive-control olive-tls olive-diagnosis olive-tls olive-reader olive-tls olive-session olive-tls | sort)
if [[ $got == "$want" ]]; then pass "F0r: Secret 요청은 승인한 여섯의 단건 GET뿐"; else
  fail "F0r: Secret 요청이 승인 목록과 다름"
  printf '%s\n' "$got" >&2
fi
FAKE=$(variant f0n)
FAKE_LOG=$W/calls-f0n.log
: >"$FAKE_LOG"
run F0n 0 "읽은 Secret 0개" "check는 Secret을 읽지 않음(can-i·tls.crt 가짜 응답이 없어도 통과)" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
if grep -qiE 'secret' "$FAKE_LOG"; then fail "F0nr: check가 Secret을 요청했다"; else pass "F0nr: check의 요청에 Secret이 없다($(wc -l <"$FAKE_LOG")건)"; fi
FAKE_LOG=
FAKE=$base
run F13 16 "--expect-fp 목록 밖" "Git 묶음(HEAD values-vm.yaml)이 --expect-fp(가짜 발급 기관) 밖" -- check "${C[@]}" --expect-fp "$CA_FP"
run F14 19 "올리브 인증서가 꺼져 있다" "prod 렌더에 leaf가 없으면 클러스터 읽기 전에 멈춤" -- check-secrets --cluster prod --git-ref HEAD --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
# 아래 사례는 렌더 대신 fixtures에서 만든 기대 대상(expect.json)을 쓴다. 렌더 = fixtures는 F0·F0n이 실제 렌더로 보였고,
# helm 렌더를 사례마다 하면 시험이 몇 분 걸린다. 렌더를 지나는 사례(F13·F14·T·P)는 그대로 렌더한다.
mk_expect "$base/$(key_of certs).out" "$base/expect.json"
FAKE=$(variant f1)
cat "$W/ca.pem" "$W/other.pem" | base64 -w0 >"$FAKE/$(key_of tls-crt cert-manager olive-internal-ca-g1).out"
run F1 13 "인증서 한 장이 아니다(2장)" "발급 기관 tls.crt가 두 장" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f2)
read -r ns sec <"$W/leaf2.where"
b64 "$W/leafother.pem" >"$FAKE/$(key_of tls-crt "$ns" "$sec").out"
run F2 14 "한 장으로 검증되지 않는다" "leaf 하나가 다른 발급 기관 서명" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f3)
k=$(key_of certs)
jq --arg t "$(date -u -d '+10 days' +%Y-%m-%dT%H:%M:%SZ)" '(.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .status.notAfter) = $t' "$base/$k.out" >"$FAKE/$k.out"
run F3 15 "(Certificate status)" "발급 기관 남은 기간(10일) < leaf 수명(720h), Secret 없이 Certificate status로" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f4)
k=$(key_of trust)
jq --rawfile o "$W/other.pem" '.items[1].data["ca-bundle.pem"] = $o' "$base/$k.out" >"$FAKE/$k.out"
run F4 17 "Git 묶음과 다르다" "ConfigMap 하나가 Git 묶음과 다름" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f5)
k=$(key_of certs)
echo 'error: the server has asked for the client to provide credentials' >"$FAKE/$k.out"
echo 1 >"$FAKE/$k.rc"
run F5 11 "읽기 실패: kubectl get certificates" "일부 출력 뒤 Certificate 읽기 실패" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f6)
: >"$FAKE/$(key_of tls-crt cert-manager olive-internal-ca-g1).out"
run F6 12 "tls.crt가 비었거나 없다" "발급 기관 tls.crt 빈 값(jsonpath 키 없음)" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f7)
printf '%s' 'node-a node-b' >"$FAKE/$(key_of nodes).out"
run F7 10 "노드가 vm-node 하나가 아니다" "노드가 vm-node 하나가 아님" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f8)
k=$(key_of trust)
jq '.items |= map(select(.metadata.namespace != "app-homelab-bot"))' "$base/$k.out" >"$FAKE/$k.out"
run F8 17 "빠짐: app-homelab-bot/olive-link-files" "봇 네임스페이스 신뢰 묶음 ConfigMap 빠짐" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$base
run F9 16 "--expect-fp 목록 밖" "묶음이 다른 발급 기관(--expect-fp 밖)" -- check "${C[@]}" --bundle-file "$W/other.pem" --expect-fp "$CA_FP"
FAKE=$(variant f10)
k=$(key_of can-i olive-internal-ca-g1)
echo no >"$FAKE/$k.out"
echo 1 >"$FAKE/$k.rc"
run F10 22 "get 권한이 없다" "발급 기관 Secret get 권한 없음" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f11)
rm -f -- "$FAKE/$(key_of trust).out"
run F11 20 "가짜 응답 없음" "가짜 응답 빠짐" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant f12)
b64 "$W/other.pem" >"$FAKE/$(key_of tls-crt cert-manager olive-internal-ca-g1).out"
run F12 16 "서명하는 발급 기관 지문이 --expect-fp 목록 밖" "발급 기관 Secret의 인증서가 --expect-fp 밖" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
run F12c 16 "Git 묶음에 서명하는 발급 기관" "발급 기관 Secret의 인증서가 --expect-fp 안이지만 Git 묶음에 없음" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP" --expect-fp "$OTHER_FP"
FAKE=$base
run F12b 16 "묶음 인증서 지문이 --expect-fp 목록 밖" "--expect-fp가 묶음과 다름" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$OTHER_FP"

# ---------------------------------------------------------------------- 대상 누락·다른 CA·빈 필드
FAKE=$(variant n1)
k=$(key_of certs)
jq '.items |= map(select((.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-tls") | not))' "$base/$k.out" >"$FAKE/$k.out"
k=$(key_of trust)
jq '.items |= map(select((.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-trust") | not))' "$base/$k.out" >"$FAKE/$k.out"
run N1 19 "빠짐: olive-diagnosis/olive-tls" "진단 Certificate와 신뢰 ConfigMap을 함께 뺌" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant n2)
k=$(key_of trust)
jq '(.items[] | select(.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-trust") | .metadata.name) = "olive-trust-x"' "$base/$k.out" >"$FAKE/$k.out"
run N2 17 "더함: olive-diagnosis/olive-trust-x" "진단 olive-trust 이름을 바꿈" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant n3)
k=$(key_of issuers)
jq '.items += [(.items[0] | .metadata.name = "olive-internal-g9" | .spec.ca.secretName = "olive-internal-ca-g9")]' "$base/$k.out" >"$FAKE/$k.out"
k=$(key_of trust)
jq --rawfile b "$W/two.pem" '.items |= map(.data["ca-bundle.pem"] = $b)' "$base/$k.out" >"$FAKE/$k.out"
run N3 19 '더함: {"name":"olive-internal-g9"' "라벨 맞는 별도 CA를 ClusterIssuer·묶음·ConfigMap에 함께 넣음" -- check-secrets "${C[@]}" --bundle-file "$W/two.pem" --expect-fp "$CA_FP" --expect-fp "$OTHER_FP"
FAKE=$(variant n4)
k=$(key_of can-i olive-internal-ca-g1)
echo yes >"$FAKE/$k.out"
echo 1 >"$FAKE/$k.rc"
run N4 11 "권한 확인 실패(rc 1)" "can-i가 yes를 출력하고 1로 끝남" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant n5)
k=$(key_of certs)
jq '(.items[] | select(.metadata.namespace == "olive-reader" and .metadata.name == "olive-tls") | .spec.secretName) = ""' "$base/$k.out" >"$FAKE/$k.out"
run N5 12 "Certificate 필수 필드가 비었다" "leaf spec.secretName 빈 칸" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant n6)
k=$(key_of certs)
jq '(.items[] | select(.metadata.namespace == "olive-reader" and .metadata.name == "olive-tls") | .spec.secretName) = "unrelated-secret"' "$base/$k.out" >"$FAKE/$k.out"
run N6 19 "unrelated-secret" "leaf secretName이 Git 렌더와 다름(예상 밖 Secret을 읽기 전에 멈춤)" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
# 렌더(가짜 expect.json)와 실제가 함께 바뀌어 승인 목록 밖 이름을 가리킴. 첫 Secret 요청 전에 23으로 멈춰야 한다.
FAKE=$(variant n7ok)
mk_expect "$base/$(key_of certs).out" "$FAKE/expect.json"
run N7a 0 "읽은 Secret 6개" "대조군: 렌더(가짜 expect.json)·실제가 승인 목록과 같음" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
FAKE=$(variant n7)
FAKE_LOG=$W/calls-n7.log
: >"$FAKE_LOG"
k=$(key_of certs)
jq '(.items[] | select(.metadata.namespace == "olive-diagnosis" and .metadata.name == "olive-tls") | .spec.secretName) = "unapproved-demo"' "$base/$k.out" >"$FAKE/$k.out"
mk_expect "$FAKE/$k.out" "$FAKE/expect.json"
cp -- "$base/$(key_of tls-crt olive-diagnosis olive-tls).out" "$FAKE/$(key_of tls-crt olive-diagnosis unapproved-demo).out"
run N7 23 "Git 렌더의 읽을 대상이 승인 목록과 다르다" "렌더와 실제가 함께 진단 secretName을 unapproved-demo로 바꿈" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
if grep -q 'secret' "$FAKE_LOG"; then fail "N7r: 멈추기 전에 Secret을 요청했다"; else pass "N7r: Secret 요청 0건"; fi
run N7t 23 "승인 목록과 다르다" "같은 렌더에서 targets도 다름을 낸다" -- targets "${C[@]}"
FAKE_LOG=
FAKE=$(variant n8)
k=$(key_of certs)
jq --arg t "$(date -u -d '+2 days' +%Y-%m-%dT%H:%M:%SZ)" '
  (.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1")) as $ca
  | (.items[] | select(.metadata.namespace == "cert-manager" and .metadata.name == "olive-internal-ca-g1") | .spec.secretName) = "pkitest-other-ca"
  | .items += [($ca | .metadata.name = "pkitest-real-ca" | .status.notAfter = $t)]' "$base/$k.out" >"$FAKE/$k.out"
run N8 19 "정확히 한 건이 아니다" "같은 이름 CA Certificate가 다른 Secret을 씀, 실제 서명 Secret의 Certificate는 2일 뒤 만료" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"

# ---------------------------------------------------------------------- 명령 치환 안 jq 실패
# PATH 앞에 둔 jq가 지정한 인자 조합에서만 5로 끝난다. JQ_AFTER_*: 인자가 같은 호출 중 N번째만 결과를 낸 뒤 5로 끝난다.
mkdir -p "$W/shim"
real_jq=$(command -v jq)
printf '%s\n' '#!/usr/bin/env bash' \
  '[[ "$*" == "${JQ_FAIL_ARGS:-}" ]] && exit 5' \
  'if [[ -n "${JQ_AFTER_ARGS:-}" && "$*" == "$JQ_AFTER_ARGS" ]]; then' \
  '  echo x >>"$JQ_AFTER_COUNT"' \
  "  if (( \$(wc -l <\"\$JQ_AFTER_COUNT\") == JQ_AFTER_NTH )); then '$real_jq' \"\$@\"; exit 5; fi" \
  'fi' \
  "exec '$real_jq' \"\$@\"" >"$W/shim/jq"
chmod +x "$W/shim/jq"
FAKE=$base SHIM=$W/shim
JQ_FAIL_ARGS='-r .[]'
run N9 11 "신뢰 묶음 목록 jq 실패" "신뢰 묶음 목록 열거 jq만 종료 5" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
JQ_FAIL_ARGS='-r .[] | .[3]'
run N10 11 "jq 실패" "leaf 수명 목록 jq만 종료 5" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
JQ_FAIL_ARGS='-r .[] | join("\u001f")'
run N11 11 "leaf 목록 jq 실패" "leaf 검증 목록 jq만 종료 5" -- check-secrets "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
JQ_FAIL_ARGS='-r map(.[4]) | unique | .[]'
run N12 11 "jq 실패" "서명 발급 기관 목록 jq만 종료 5" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
JQ_FAIL_ARGS=
# 표준 입력으로 받는 jq length는 leaf 수 → 신뢰 묶음 수 순서로 불린다.
JQ_AFTER_ARGS=length
JQ_AFTER_NTH=1
: >"$W/jq-after.count"
run N13 11 "leaf 수 확인 실패" "첫 jq length(leaf 수)가 수를 출력한 뒤 종료 5" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
JQ_AFTER_NTH=2
: >"$W/jq-after.count"
run N13b 11 "jq 실패" "둘째 jq length(신뢰 묶음 수)가 수를 출력한 뒤 종료 5" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
JQ_AFTER_ARGS=
JQ_AFTER_NTH=0
run N9c 0 "결과: 통과" "대조군: 같은 shim, 실패 지정 없음" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
SHIM=
FAKE=

# ---------------------------------------------------------------------- 대상 고정(가짜 응답 없이, 가짜 kubectl)
# 가짜 kubectl: config view는 KC_SERVERS 파일(kubeconfig 경로 → 주소)로 답하고, 그 밖의 호출은 앞 여섯 인자가
# --kubeconfig <기대> --context <기대> --server <기대>인지 보고 가짜 응답 폴더에서 답한다. 모든 호출을 KC_LOG에 남긴다.
mkdir -p "$W/kshim"
printf '%s\n' '#!/usr/bin/env bash' \
  'printf "%s\n" "$*" >>"$KC_LOG"' \
  'if [[ $1 == config ]]; then' \
  '  while (($#)); do [[ $1 == --kubeconfig ]] && { awk -v k="$2" '"'"'$1 == k {print $2}'"'"' "$KC_SERVERS"; exit 0; }; shift; done; exit 1' \
  'fi' \
  '[[ $1 == --kubeconfig && $2 == "$KC_WANT_CFG" && $3 == --context && $4 == "$KC_WANT_CTX" && $5 == --server && $6 == "$KC_WANT_SRV" ]] || { echo "고정 위반: $*" >&2; exit 99; }' \
  'shift 6' \
  'exit 98' >"$W/kshim/kubectl"
chmod +x "$W/kshim/kubectl"
FAKE_HOME=$W/home
mkdir -p "$FAKE_HOME/.kube"
export KC_LOG=$W/kc.log KC_SERVERS=$W/kc-servers KC_WANT_CFG=$FAKE_HOME/.kube/homelab-vm.yaml KC_WANT_CTX=homelab-vm KC_WANT_SRV=https://192.0.2.10:6443
: >"$KC_LOG"
: >"$KC_SERVERS"
SHIM=$W/kshim
run P1 10 "kubeconfig가 없다" "VM kubeconfig 없음: 네트워크 호출 전에 멈춤" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
if [[ -s $KC_LOG ]]; then fail "P1r: kubectl을 불렀다: $(head -n 1 "$KC_LOG")"; else pass "P1r: kubectl 호출 0건"; fi
: >"$FAKE_HOME/.kube/homelab-vm.yaml"
: >"$FAKE_HOME/.kube/homelab.yaml"
printf '%s %s\n' "$FAKE_HOME/.kube/homelab-vm.yaml" https://192.0.2.10:6443 "$FAKE_HOME/.kube/homelab.yaml" https://192.0.2.10:6443 >"$KC_SERVERS"
: >"$KC_LOG"
run P2 10 "같은 API 주소" "운영 kubeconfig가 같은 API 주소: 네트워크 호출 전에 멈춤" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
if grep -qv '^config view ' "$KC_LOG"; then fail "P2r: config view 밖의 kubectl 호출이 있다"; else pass "P2r: config view(로컬)만 불렀다"; fi
printf '%s %s\n' "$FAKE_HOME/.kube/homelab-vm.yaml" https://192.0.2.10:6443 "$FAKE_HOME/.kube/homelab.yaml" https://127.0.0.1:6443 >"$KC_SERVERS"
: >"$KC_LOG"
run P3 11 "읽기 실패: kubectl get nodes" "주소가 다르면 고정한 주소로 첫 읽기(nodes)를 부른다(가짜는 98로 끝남)" -- check "${C[@]}" --bundle-file "$W/bundle.pem" --expect-fp "$CA_FP"
if grep -q "^--kubeconfig $KC_WANT_CFG --context homelab-vm --server https://192.0.2.10:6443 get nodes " "$KC_LOG"; then pass "P3r: 첫 원격 호출에 --server 고정"; else
  fail "P3r: 첫 원격 호출이 고정 꼴이 아니다"
  cat "$KC_LOG" >&2
fi
SHIM=
FAKE_HOME=

# ---------------------------------------------------------------------- 신호 중단
# 묶음 파일(FIFO)을 읽다 막힌 동안 신호를 보내고, 임시 폴더가 남지 않는지 본다. 띄운 프로세스는 기록한 pid로만 기다린다.
for sig in TERM INT HUP; do
  mkdir -p "$W/tmpd-$sig"
  mkfifo "$W/fifo-$sig"
  # 함정: 작업 제어 없는 셸의 & 자식은 SIGINT를 무시한 채 뜬다. set -m 아래서 띄워야 INT가 닿는다.
  set -m
  TMPDIR=$W/tmpd-$sig bash "$ST" bundle --bundle-file "$W/fifo-$sig" --expect-fp "$CA_FP" >/dev/null 2>&1 &
  spid=$!
  set +m
  sleep 1
  kill "-$sig" "$spid"
  sleep 0.3
  : >"$W/fifo-$sig"
  rc=0
  wait "$spid" || rc=$?
  left=("$W/tmpd-$sig"/* "$W/tmpd-$sig"/.[!.]*)
  if ((${#left[@]} == 0 && rc != 0)); then pass "S-$sig: 묶음을 읽는 중 $sig → exit $rc, 남은 임시 항목 0개"; else fail "S-$sig: exit $rc, 남은 임시 항목 ${#left[@]}개"; fi
  rm -f -- "$W/fifo-$sig"
  rmdir -- "$W/tmpd-$sig"
done

printf '%s개 중 실패 %s개\n' "$CASES" "$FAILS"
((FAILS == 0))
