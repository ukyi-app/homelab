#!/usr/bin/env bash
# 적은 Secret이 클러스터에서 지워졌는지 본다. 읽기 전용이고 Secret 본문은 받지 않는다. 쓰는 자리는 docs/runbooks-public/olive-prod.md다.
#
# 부르는 법
#   secret-gone.sh --cluster <이름> <네임스페이스/이름>...
# 0으로 끝나고 마지막 줄이 "결과: 모두 없음"일 때만 모두 지워진 것이다.
#
# 대상 고정: --cluster의 host/clusters/<이름>.env에서 KUBE_CONTEXT와 NODE_NAME을 읽는다. 지금 kubectl 문맥이 KUBE_CONTEXT와 같아야 하고, 그
# 문맥으로 띄운 프록시 너머의 노드가 NODE_NAME 하나여야 Secret을 묻는다. 노드와 Secret을 같은 프록시로 물어 그 사이에 대상이 바뀌지 않는다.
# API 주소는 대조하지 않는다. 운영의 주소는 기기마다 다르고 저장소에 두지 않는다(D-23).
#
# 함정: kubectl get은 -o와 상관없이 Accept를 고를 수 없어 이름만 내도 Secret 본문을 받을 수 있다. 그래서 0700 임시 폴더의 유닉스 소켓에
# kubectl proxy를 띄우고 curl로 메타데이터 전용 Accept를 보낸다. 응답은 파이프로 판정하고, 메타데이터에도 값이 섞일 수 있어(주석) 내지 않는다.
#
# 종료 코드: 0 모두 없음   2 사용법   3 아직 있는 Secret이 있음   10 대상 클러스터가 아님(문맥·노드)   11 읽기 실패·판정하지 못함
#   20 host/clusters/<이름>.env의 값 모양이 틀림   128+n 신호
set -euo pipefail
shopt -s inherit_errexit
# 이름 검사의 [a-z]가 로캘에 따라 대문자를 받지 않게 한다.
export LC_ALL=C

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

die() {
  local code=$1
  shift
  printf '실패(%s): %s\n' "$code" "$*" >&2
  exit "$code"
}

# ---- 인자. 아무것도 하기 전에 거절한다.
[[ ${1:-} == --cluster ]] || die 2 "사용법: secret-gone.sh --cluster <이름> <네임스페이스/이름>..."
cluster=${2:-}
[[ $cluster =~ ^[a-z][a-z0-9-]*$ ]] || die 2 "--cluster 값 모양이 아니다: '$cluster'"
shift 2
(($# > 0)) || die 2 "볼 Secret(네임스페이스/이름)을 하나 이상 적는다"
label='[a-z0-9]([a-z0-9-]*[a-z0-9])?'
for t in "$@"; do
  # Kubernetes 이름 꼴만 받는다(Secret 이름은 점으로 나눈 부분마다). 요청 경로에 그대로 들어가고, 있을 수 없는 이름은 언제나 "없음"으로 보인다.
  [[ $t =~ ^$label/$label(\.$label)*$ ]] || die 2 "네임스페이스/이름 꼴이 아니다: '$t'"
done
env_file=$HERE/../host/clusters/$cluster.env
[[ -f $env_file ]] || die 2 "모르는 클러스터: $cluster (host/clusters/$cluster.env 없음)"

# env_val <키>: KEY="리터럴" 줄이 정확히 하나일 때만 값을 낸다. 셸로 source하지 않는다.
env_val() {
  local line re='^[A-Z_]+="([a-z0-9][a-z0-9.-]*)"$'
  line=$(grep "^$1=" "$env_file") || die 20 "$cluster.env에 $1 줄이 없다"
  [[ $line =~ $re ]] || die 20 "$cluster.env의 $1 줄이 KEY=\"이름\" 한 줄이 아니다"
  printf '%s\n' "${BASH_REMATCH[1]}"
}
want_ctx=$(env_val KUBE_CONTEXT)
want_node=$(env_val NODE_NAME)
for x in kubectl curl jq; do command -v "$x" >/dev/null || die 11 "도구 없음: $x"; done

# ---- 프록시
SCR=
proxy_pid=
# proxy_stop: 자기가 띄운 프록시에 TERM을 보내고 끝난 것을 본 뒤 돌아온다. 10초 안에 끝나지 않으면 KILL을 보낸다. 그래도 남으면 1이다.
# 프록시는 이 사용자 권한으로 클러스터에 닿는 통로라, 남긴 채 돌아가지 않는다.
proxy_stop() {
  local sig i
  [[ -n $proxy_pid ]] || return 0
  for sig in TERM KILL; do
    kill "-$sig" "$proxy_pid" 2>/dev/null || true
    for ((i = 0; i < 100; i++)); do
      if ! kill -0 "$proxy_pid" 2>/dev/null; then
        wait "$proxy_pid" 2>/dev/null || true
        proxy_pid=
        return 0
      fi
      sleep 0.1
    done
  done
  return 1
}
# shellcheck disable=SC2329  # 아래 trap이 부른다
cleanup() {
  local rc=$?
  # 정리하는 동안 신호를 받으면 아래 신호 trap이 다시 exit해 프록시를 남긴다.
  trap '' INT TERM HUP
  if ! proxy_stop; then
    printf '실패(11): kubectl proxy(pid %s)가 끝나지 않는다\n' "$proxy_pid" >&2
    ((rc != 0)) || rc=11
  fi
  if [[ -n $SCR && -d $SCR ]]; then { find "$SCR" -mindepth 1 -delete && rmdir -- "$SCR"; } || true; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# 종료 코드를 따로 받는다. 문맥을 낸 뒤 실패한 kubectl을 믿지 않는다.
ctx=$(kubectl config current-context </dev/null) || die 11 "kubectl 문맥을 읽지 못함"
[[ $ctx == "$want_ctx" ]] || die 10 "kubectl 문맥이 $cluster($want_ctx)가 아니다: '$ctx'"

SCR=$(mktemp -d) || die 11 "임시 폴더를 만들지 못함"
kubectl --context "$ctx" proxy --unix-socket="$SCR/s" --reject-methods='^(POST|PUT|PATCH|DELETE)$' \
  --accept-paths='^/api/v1/nodes$,^/api/v1/namespaces/[^/]+/secrets/[^/]+$' >"$SCR/proxy.out" 2>&1 </dev/null &
proxy_pid=$!
for ((i = 0; i < 100; i++)); do
  if grep -q '^Starting to serve on ' "$SCR/proxy.out"; then break; fi
  kill -0 "$proxy_pid" 2>/dev/null || die 11 "kubectl proxy가 뜨지 못함"
  sleep 0.1
done
((i < 100)) || die 11 "kubectl proxy가 제때 준비되지 않음"

# ask <경로> <as 종류> <jq 식> [jq 인자...]: 메타데이터 전용으로 묻고 jq 식의 한 낱말 판정을 낸다. 식은 $code(HTTP 상태)와 $b(JSON 본문, JSON이
# 아니면 null)를 본다. curl이 도중에 끊기거나 jq가 실패하면 0이 아닌 값이다. jq 오류에는 본문 조각이 실릴 수 있어 버린다.
ask() {
  local path=$1 as=$2 expr=$3
  shift 3
  curl -q -s --noproxy '*' --max-time 30 --unix-socket "$SCR/s" -H "Accept: application/json;as=$as;g=meta.k8s.io;v=v1" \
    -w '\n%{http_code}' "http://localhost$path" </dev/null 2>/dev/null |
    jq -Rrs "$@" 'split("\n") | .[-1] as $code | (.[:-1] | join("\n") | try fromjson catch null) as $b | '"$expr" 2>/dev/null
}

# shellcheck disable=SC2016  # $code·$b·$node·$name·$ns는 jq 변수다
NODE_JQ='if $code != "200" then "HTTP \($code)"
  elif $b.kind != "PartialObjectMetadataList" or ($b.items | type) != "array" or ($b.metadata.continue // "") != "" then "HTTP 200, 끝까지 받은 노드 목록이 아니다"
  elif [$b.items[].metadata.name] == [$node] then "same" else "other" end'
v=$(ask /api/v1/nodes PartialObjectMetadataList "$NODE_JQ" --arg node "$want_node") || die 11 "노드를 읽지 못함"
case $v in
  same) ;;
  other) die 10 "노드가 $want_node 하나가 아니다. Secret을 묻지 않았다" ;;
  *) die 11 "노드를 읽지 못함($v)" ;;
esac
printf '대상: 클러스터 %s, 문맥 %s, 노드 %s\n' "$cluster" "$ctx" "$want_node"

# 없음은 API 서버가 이 Secret을 두고 낸 NotFound일 때만이다. 경로를 모르는 404, 다른 객체·다른 API 그룹의 404, 잘린 404는 판정하지 못한 것이다.
# shellcheck disable=SC2016
SECRET_JQ='if $code == "404" and $b.kind == "Status" and $b.apiVersion == "v1" and $b.status == "Failure" and $b.reason == "NotFound"
    and $b.code == 404 and $b.details.kind == "secrets" and $b.details.name == $name and ($b.details.group | . == null or . == "") then "absent"
  elif $code == "200" and $b.kind == "PartialObjectMetadata" and $b.metadata.namespace == $ns and $b.metadata.name == $name then "found"
  else "HTTP \($code)" end'
found=0
for t in "$@"; do
  v=$(ask "/api/v1/namespaces/${t%%/*}/secrets/${t#*/}" PartialObjectMetadata "$SECRET_JQ" --arg ns "${t%%/*}" --arg name "${t#*/}") ||
    die 11 "$t: 읽지 못했다. 없음으로 보지 않는다"
  case $v in
    absent) printf '%s: 없음\n' "$t" ;;
    found)
      printf '%s: 아직 있다\n' "$t"
      found=1
      ;;
    *) die 11 "$t: 읽지 못했다($v, 본문은 내지 않는다). 없음으로 보지 않는다" ;;
  esac
done
proxy_stop || die 11 "Secret은 확인했지만 kubectl proxy를 끝내지 못했다"
((found == 0)) || die 3 "아직 있는 Secret이 있다. 다음 단계로 가지 않는다"
echo "결과: 모두 없음"
