#!/usr/bin/env bash
# tools/secret-gone.sh의 시험. ci(단계 secret gone)가 부른다. 클러스터·네트워크 없이 돈다.
#   PATH 앞의 가짜 kubectl이 문맥을 답하고, proxy로 불리면 받은 유닉스 소켓에서 가짜 API(python3)가 된다. curl과 jq는 진짜다.
#   가짜 API는 받은 --accept-paths를 진짜처럼 적용하고, 요청 경로와 Accept를 적는다. 기본 응답은 노드 하나와, Secret마다 API 서버가 내는 꼴의 404다.
#   가짜 sleep은 부른 횟수를 적는다. "늦게 끝나는 프록시"는 시간이 아니라 그 횟수로 늦춘다.
# SECRET_GONE_SH로 시험할 스크립트를 바꿀 수 있다(규칙을 고장 낸 사본에서 실패하는지 볼 때).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC=${SECRET_GONE_SH:-$HERE/secret-gone.sh}
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }
die() { printf '시험 준비 실패: %s\n' "$*" >&2; exit 1; }

W=$(mktemp -d)
trap 'rm -rf -- "$W"' EXIT
mkdir -p "$W/shim" "$W/tmp" "$W/home" "$W/repo/tools" "$W/repo/host/clusters"
SUT=$W/repo/tools/secret-gone.sh
cp -- "$SRC" "$SUT"
printf '%s\n' '# 시험용' 'NODE_NAME="demo-node"' 'KUBE_CONTEXT="demo-ctx"' >"$W/repo/host/clusters/demo.env"
# shellcheck disable=SC2016  # 치환되지 않은 글자 그대로가 시험 입력이다
printf '%s\n' 'NODE_NAME="$(id)"' 'KUBE_CONTEXT="demo-ctx"' >"$W/repo/host/clusters/broken.env"
# 가짜 셸 안에서는 HOME이 바뀌어 도구 관리자 shim이 다른 판을 고를 수 있다. 진짜 경로를 먼저 푼다.
PY=$(python3 -I -c 'import sys; print(sys.executable)') || die "python3 없음"
MARK=SECRETGONE-TEST-MARKER

cat >"$W/shim/kubectl" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FK/kc.log"
if [[ $* == "config current-context" ]]; then
  printf '%s\n' "$(<"$FK/ctx")"
  exit "$(<"$FK/ctx.rc")"
fi
if [[ $1 == --context && $2 == "$(<"$FK/ctx")" && $3 == proxy ]]; then
  printf '%s\n' "$$" >"$FK/pid"
  exec "$FK_PY" -I "$FK_SERVER" "${@:4}"
fi
printf '가짜 kubectl: 모르는 호출: %s\n' "$*" >&2
exit 97
SH
cat >"$W/shim/sleep" <<'SH'
#!/usr/bin/env bash
echo x >>"$FK/sleeps"
if [[ -e $FK/ready ]]; then exec /usr/bin/env -i /bin/sleep 0.01; fi
exec /usr/bin/env -i /bin/sleep 0.5
SH
cat >"$W/server.py" <<'PY'
import http.server, json, os, re, signal, socketserver, sys, time
FK = os.environ["FK"]
opts = dict(a.lstrip("-").split("=", 1) for a in sys.argv[1:])
accept = [re.compile(p) for p in opts["accept-paths"].split(",")]
ok = lambda path: any(p.search(path) for p in accept)
def text(name):
    try:
        with open(FK + "/" + name) as f: return f.read()
    except FileNotFoundError: return None
def log(name, line):
    with open(FK + "/" + name, "a") as f: f.write(line + "\n")
mode = (text("term") or "").strip()
def on_term(*_):
    if mode == "ignore": return
    # slow: 부른 쪽이 sleep을 세 번 더 부를 때까지(끝나기를 기다릴 때까지) 끝나지 않는다. 상한은 버려진 가짜가 남지 않게 한다.
    base, end = len(text("sleeps") or ""), time.time() + 60
    while mode == "slow" and len(text("sleeps") or "") < base + 6 and time.time() < end: time.sleep(0.01)
    os._exit(0)
signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGALRM, lambda *_: os._exit(1)); signal.alarm(120)
class H(http.server.BaseHTTPRequestHandler):
    def address_string(self): return "unix"
    def log_message(self, *a): pass
    def do_GET(self):
        log("http.log", self.path + " " + self.headers.get("Accept", ""))
        parts = self.path.strip("/").split("/")
        canned = text("r." + ("nodes" if parts[-1] == "nodes" else parts[3] + "." + parts[5]))
        if not ok(self.path): code, body = "403", "Forbidden"
        elif canned is not None: code, body = canned.split("\n", 1)
        elif parts[-1] == "nodes": code, body = "200", json.dumps({"kind": "PartialObjectMetadataList", "apiVersion": "meta.k8s.io/v1", "metadata": {"resourceVersion": "1"}, "items": [{"metadata": {"name": "demo-node"}}]})
        else: code, body = "404", json.dumps({"kind": "Status", "apiVersion": "v1", "metadata": {}, "status": "Failure", "message": 'secrets "%s" not found' % parts[5], "reason": "NotFound", "details": {"name": parts[5], "kind": "secrets"}, "code": 404})
        if code == "hang":
            log("hanging", "x")
            while text("release") is None: time.sleep(0.01)
            code = "404"
        data = body.rstrip("\n").encode()
        extra = 50 if code == "cut" else 0
        self.send_response(200 if code == "cut" else int(code))
        self.send_header("Content-Length", str(len(data) + extra)); self.end_headers()
        self.wfile.write(data); self.close_connection = True
class S(socketserver.UnixStreamServer): pass
log("accepts", " ".join(p for p in ("/api/v1/secrets", "/api/v1/namespaces/a/secrets", "/api/v1/namespaces/a/secrets/b", "/api/v1/namespaces/a/secrets/b/c") if ok(p)))
s = S(opts["unix-socket"], H)
log("ready", "x")
print("Starting to serve on " + opts["unix-socket"], flush=True)
s.serve_forever()
PY
chmod +x "$W/shim/kubectl" "$W/shim/sleep"
export FK_PY=$PY FK_SERVER=$W/server.py

# 가짜가 정말 앞에 있는지 먼저 본다. 실행 권한이 없으면 셸은 뒤의 진짜 kubectl을 부른다.
[[ $(PATH=$W/shim:$PATH && type -P kubectl) == "$W/shim/kubectl" ]] || die "가짜 kubectl이 PATH 앞에서 불리지 않는다"

# new <이름>: 정상 응답의 사례 폴더.
new() {
  FK=$W/case-$1
  mkdir "$FK"
  echo demo-ctx >"$FK/ctx"
  echo 0 >"$FK/ctx.rc"
  : >"$FK/http.log"
}
# resp <파일 이름> <상태> <본문>
resp() { printf '%s\n%s\n' "$2" "$3" >"$FK/r.$1"; }
# status_404 <jq 식>: API 서버의 404 본문(a/one)을 고친 것.
status_404() { jq -nc '{kind: "Status", apiVersion: "v1", metadata: {}, status: "Failure", message: "secrets \"one\" not found", reason: "NotFound", details: {name: "one", kind: "secrets"}, code: 404} | '"$1"; }
start() { PATH=$W/shim:$PATH HOME=$W/home KUBECONFIG=$W/nonexistent TMPDIR=$W/tmp FK=$FK exec bash "$SUT" "$@"; }
# check <이름> <기대 코드> <기대 문구> <설명> <실제 코드>: 문구와 함께, 프록시·임시 폴더가 남지 않았고 가짜 표식이 나오지 않았는지 본다.
check() {
  local name=$1 want=$2 msg=$3 what=$4 rc=$5 bad='' pid
  [[ $rc == "$want" ]] || bad+=" 종료 $rc(기대 $want);"
  grep -qF -- "$msg" "$FK/out" || bad+=" 문구 없음 '$msg';"
  if [[ $want != 0 ]] && grep -qF '결과: 모두 없음' "$FK/out"; then bad+=" 실패인데 결과 줄이 있음;"; fi
  if grep -qF "$MARK" "$FK/out"; then bad+=" 응답 본문이 출력에 나옴;"; fi
  if [[ -e $FK/pid ]] && pid=$(<"$FK/pid") && kill -0 "$pid" 2>/dev/null; then
    bad+=" 프록시 $pid가 남음;"
    kill -KILL "$pid" 2>/dev/null || true
  fi
  if [[ -n $(ls -A "$W/tmp") ]]; then
    bad+=" 임시 폴더가 남음;"
    find "$W/tmp" -mindepth 1 -delete
  fi
  if [[ -z $bad ]]; then pass "$name: $what"; else
    fail "$name: $what:$bad"
    tail -n 3 "$FK/out" | sed 's/^/     | /' >&2
  fi
}
run() {
  local name=$1 want=$2 msg=$3 what=$4 rc=0
  shift 4
  (start "$@") >"$FK/out" 2>&1 </dev/null || rc=$?
  check "$name" "$want" "$msg" "$what" "$rc"
}
# requests <이름> <기대 요청 줄...>: 방금 사례의 HTTP 요청 전부.
requests() {
  local name=$1
  shift
  if [[ $(<"$FK/http.log") == "$(printf '%s\n' "$@")" ]]; then pass "$name: 요청이 정확히 $#건"; else
    fail "$name: 요청이 기대와 다름"
    sed 's/^/     | /' "$FK/http.log" >&2
  fi
}
NODES='/api/v1/nodes application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1'
sec() { printf '/api/v1/namespaces/%s/secrets/%s application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1' "$1" "$2"; }
D=(--cluster demo)

# ---------------------------------------------------------------------- 정상과 "아직 있다"
new ok
run OK 0 "결과: 모두 없음" "둘 다 NotFound" "${D[@]}" a/one b-2/two.x
requests OKr "$NODES" "$(sec a one)" "$(sec b-2 two.x)"
if grep -qxF '대상: 클러스터 demo, 문맥 demo-ctx, 노드 demo-node' "$FK/out" && grep -qxF 'b-2/two.x: 없음' "$FK/out"; then pass "OKt: 어느 클러스터를 봤는지와 이름마다 결과를 낸다"; else fail "OKt: 대상 줄이나 이름 줄이 없다"; fi
if [[ $(<"$FK/accepts") == /api/v1/namespaces/a/secrets/b ]]; then pass "OKp: 프록시가 Secret 목록 경로를 받지 않는다"; else fail "OKp: 프록시가 받는 경로: $(<"$FK/accepts")"; fi
new found
resp a.one 200 "$(jq -nc --arg m "$MARK" '{kind: "PartialObjectMetadata", metadata: {name: "one", namespace: "a", annotations: {last: $m}}}')"
run FOUND 3 "a/one: 아직 있다" "하나가 남아 있음(주석의 값은 내지 않음)" "${D[@]}" a/one a/two
requests FOUNDr "$NODES" "$(sec a one)" "$(sec a two)"

# ---------------------------------------------------------------------- 없음이 아닌 404
new plain
resp a.one 404 "404 page not found $MARK"
run N1 11 "a/one: 읽지 못했다(HTTP 404" "경로를 모르는 404(일반 글자)" "${D[@]}" a/one a/two
requests N1r "$NODES" "$(sec a one)"
new cutjson
resp a.one 404 "$(status_404 . | head -c 120)"
run N2 11 "a/one: 읽지 못했다(HTTP 404" "잘린 JSON 404" "${D[@]}" a/one
i=0
for e in '.details.name = "other"' '.details.kind = "namespaces"' '.reason = "Expired"' '.code = 403' '.kind = "Other"' \
  '.details.group = "example.invalid"' '.status = "Success"' '.apiVersion = "example.invalid/v1"'; do
  i=$((i + 1))
  new "s$i"
  resp a.one 404 "$(status_404 "$e")"
  run "N3-$i" 11 "a/one: 읽지 못했다(HTTP 404" "404 본문이 요청과 다름: $e" "${D[@]}" a/one
done
new emptygroup
resp a.one 404 "$(status_404 '.details.group = ""')"
run N3c 0 "결과: 모두 없음" "대조군: details.group이 빈 문자열인 NotFound" "${D[@]}" a/one
new body200
resp a.one 200 "$(status_404 .)"
run N4 11 "a/one: 읽지 못했다(HTTP 200" "NotFound 본문이지만 HTTP 200" "${D[@]}" a/one

# ---------------------------------------------------------------------- 읽기 실패
for c in 403 500; do
  new "h$c"
  resp a.one "$c" "$(jq -nc --arg m "$MARK" '{kind: "Status", message: $m}')"
  run "H$c" 11 "a/one: 읽지 못했다(HTTP $c" "HTTP $c" "${D[@]}" a/one
done
new cut
resp a.one cut "$(jq -nc '{kind: "PartialObjectMetadata", metadata: {name: "one", namespace: "a"}}')"
run HC 11 "a/one: 읽지 못했다. 없음으로" "응답 도중 연결이 끊김" "${D[@]}" a/one
new full
resp a.one 200 "$(jq -nc --arg m "$MARK" '{kind: "Secret", metadata: {name: "one", namespace: "a"}, data: {k: $m}}')"
run HF 11 "a/one: 읽지 못했다(HTTP 200" "메타데이터 전용이 아닌 응답" "${D[@]}" a/one
for w in 'one b' 'other a'; do
  new "wrong-${w% *}"
  resp a.one 200 "$(jq -nc --arg n "${w% *}" --arg ns "${w#* }" '{kind: "PartialObjectMetadata", metadata: {name: $n, namespace: $ns}}')"
  run "HW-${w% *}" 11 "a/one: 읽지 못했다(HTTP 200" "다른 Secret의 메타데이터(${w#* }/${w% *})" "${D[@]}" a/one
done

# ---------------------------------------------------------------------- 대상
new ctx
echo other-ctx >"$FK/ctx"
run C1 10 "문맥이 demo(demo-ctx)가 아니다" "다른 문맥" "${D[@]}" a/one
requests C1r
new ctxrc
echo 1 >"$FK/ctx.rc"
run C2 11 "문맥을 읽지 못함" "문맥을 낸 뒤 1로 끝난 kubectl" "${D[@]}" a/one
requests C2r
new node
resp nodes 200 '{"kind": "PartialObjectMetadataList", "items": [{"metadata": {"name": "demo-node"}}, {"metadata": {"name": "node-b"}}]}'
run C3 10 "노드가 demo-node 하나가 아니다" "문맥 이름은 맞고 노드가 다름" "${D[@]}" a/one
requests C3r "$NODES"
# node_list <jq 식>: 노드 하나를 담은 목록 응답을 고친 것.
node_list() { jq -nc '{kind: "PartialObjectMetadataList", apiVersion: "meta.k8s.io/v1", metadata: {resourceVersion: "1"}, items: [{metadata: {name: "demo-node"}}]} | '"$1"; }
i=0
for e in '.kind = "Status"' '.items = {a: .items[0]}' '.metadata.continue = "next"'; do
  i=$((i + 1))
  new "list$i"
  resp nodes 200 "$(node_list "$e")"
  run "C5-$i" 11 "노드를 읽지 못함(HTTP 200, 끝까지 받은 노드 목록이 아니다)" "불완전한 노드 응답: $e" "${D[@]}" a/one
  requests "C5-${i}r" "$NODES"
done
new listend
resp nodes 200 "$(node_list '.metadata.continue = ""')"
run C6 0 "결과: 모두 없음" "대조군: continue가 빈 문자열인 목록" "${D[@]}" a/one
new node403
resp nodes 403 '{"kind": "Status"}'
run C4 11 "노드를 읽지 못함(HTTP 403)" "노드 읽기 거절" "${D[@]}" a/one
requests C4r "$NODES"

# ---------------------------------------------------------------------- 인자(kubectl을 부르기 전에 거절)
i=0
bad_arg() {
  local msg=$1 what=$2
  shift 2
  i=$((i + 1))
  new "arg$i"
  run "A$i" 2 "$msg" "$what" "$@"
  if [[ -e $FK/kc.log ]]; then fail "A${i}k: kubectl을 불렀다"; fi
}
bad_arg "사용법" "인자 없음"
bad_arg "사용법" "--cluster 없이 이름만" a/one
bad_arg "하나 이상" "볼 Secret 없음" "${D[@]}"
bad_arg "모르는 클러스터: nope" "없는 클러스터" --cluster nope a/one
bad_arg "값 모양이 아니다" "클러스터 이름에 경로" --cluster ../demo a/one
for t in noslash /one a/ a/b/c a/.. A/one a/One 'a/one?x' 'a b/one' '' a/b..c a/b.-c a/b-.c a.b/one; do
  bad_arg "꼴이 아니다: '$t'" "이름 꼴 '$t'(앞의 맞는 이름도 묻지 않음)" "${D[@]}" a/one "$t"
done
new env
run E1 20 "broken.env의 NODE_NAME 줄이" "클러스터 설정의 치환식" --cluster broken a/one

# ---------------------------------------------------------------------- 프록시가 끝난 뒤에 돌아간다
new slow
echo slow >"$FK/term"
run P1 0 "결과: 모두 없음" "TERM 뒤 늦게 끝나는 프록시" "${D[@]}" a/one
new ignore
echo ignore >"$FK/term"
run P2 0 "결과: 모두 없음" "TERM을 무시하는 프록시(KILL로 끝냄)" "${D[@]}" a/one
new slowfail
echo slow >"$FK/term"
resp a.one 403 '{}'
run P3 11 "a/one: 읽지 못했다(HTTP 403" "실패 길에서도 늦게 끝나는 프록시를 기다리고 원래 코드를 지킴" "${D[@]}" a/one
# 신호: 응답을 기다리는 중 TERM. 준비는 가짜 API가 요청을 받았다는 표시로 본다.
new sig
resp a.one hang ''
(start "${D[@]}" a/one) >"$FK/out" 2>&1 </dev/null &
spid=$!
for _ in $(seq 600); do
  [[ ! -e $FK/hanging ]] || break
  /bin/sleep 0.1
done
[[ -e $FK/hanging ]] || fail "P4: 요청이 가짜 API에 닿지 않음"
kill -TERM "$spid"
# bash는 앞에서 도는 명령(curl)이 끝난 뒤 신호를 처리한다. 응답을 놓아 curl을 돌려보낸다.
: >"$FK/release"
rc=0
wait "$spid" || rc=$?
check P4 143 "대상: 클러스터 demo" "응답을 기다리는 중 TERM(프록시와 임시 폴더를 치움)" "$rc"

printf '%s개 중 실패 %s개\n' "$CASES" "$FAILS"
((FAILS == 0))
