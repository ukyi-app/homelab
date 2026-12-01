#!/usr/bin/env bash
# 올리브 계획 O10 첫 단계 측정(로그인한 Claude Code)을 밖에서 돌리는 창구. 관리자의 kubeconfig로 돈다. 순서는 PR 본문의 절차를 따른다.
#
#   run.sh status                  읽기(kubectl get): 파드 UID, 조건, 컨테이너별(init 포함) ID·재시작 횟수·시작 시각·마지막 종료, 이벤트
#   run.sh logs                    읽기(kubectl logs): 컨테이너 로그 줄 수와 토큰 꼴(sk-ant-)·이메일 꼴 든 줄 수, fetch-hc 재사용 줄, 문지기 줄
#   run.sh cred-put                쓰기(kubectl exec -i -c control): 표준 입력의 자격을 실행기에 넘긴다(세대마다 한 번). 값은 찍지 않는다
#   run.sh screen                  쓰기(kubectl exec -c control): 지금 본체 화면을 가려서 이 단말에만 찍는다(기록 파일에 남기지 않는다)
#   run.sh body-exit               쓰기(kubectl exec): 본체만 재시작((마) ②). 장부 표시(step body-exit-mark) 뒤 본체 PID 1에 body-exit
#   run.sh scans                   읽기(kubectl logs -c body): 본체 PID 1이 스스로 낸 (가) 검사(자격 전, 프로그램 종료 뒤)를 모두 회수한다
#   run.sh step <단계> [기다릴 초]   쓰기(kubectl exec -c control): 실행기에 단계 이름 하나를 넘긴다(body-term은 전에 API 상태를 남긴다)
#   run.sh show <단계>              쓰기(kubectl exec -c control): 끝난 단계의 결과를 다시 본다
#   run.sh gate                    쓰기(kubectl exec -c control): 세대 기록과 장부 끝(제어 컨테이너가 떠 있을 때만. 멈춰 있으면 logs)
#   run.sh body <단계>              쓰기(kubectl exec -c body): status, hide, after-restart, after-body-term, shm,
#                                  env-read(exec 계통이 본체 환경을 열 수 있는가. 가짜 토큰 세대에서만)
#   run.sh submit <작업>            쓰기(kubectl exec): 검사 요청 하나를 낸다. cred(제어), body-cred·body-hide·body-procs(본체). 요청 ID를 찍는다
#                                  prog-term(claude 변형만): 본체 PID 1이 자기가 띄운 프로그램에 SIGTERM 하나(claude-exit-keys 뒤)
#   run.sh result <요청 ID> [초]    읽기(kubectl logs): 그 파드·컨테이너 로그에서 요청 결과 묶음을 회수한다(exec 없음)
#   run.sh show-req <요청 ID>       쓰기(kubectl exec -c control): 제어 쪽 요청의 근거 글 전체(검사가 끝난 뒤에만)
#   run.sh body-only-check         읽기(kubectl get): step body-term 전에 남긴 상태와 지금을 견줘 본체만 다시 떴는지 본다
#   run.sh claude-judge            쓰기(kubectl exec -c control ctl.sh show claude-*)+읽기(logs -c body): 첫 화면·(다) 끝내기 키·종료 요청 판정
#   run.sh audit-logs              로컬만: 표준 입력의 자격으로 기록 폴더(O10M_LOG_DIR) 전체를 훑어 건수만 찍는다(실행 뒤)
#   (step은 배포된 본체 변형을 먼저 읽는다. claude 변형에 셸 단계(relay·false-exit·plant·body-term)를, 셸 변형에 claude-* 단계를
#    넘기지 않는다)
#
# kubectl exec는 클러스터 쓰기다. 관리자 승인 범위 안에서만 돌린다. 한 번에 하나만 돌린다. 검사 요청을 낸 뒤 결과를 회수할 때까지
# 그 컨테이너에 다른 exec를 넣지 않는다(검사 순간 살아 있는 exec 프로세스는 읽지 못한 대상이 되어 판단 필요가 된다).
# 파드에 넘기는 것은 단계·작업 이름뿐이다. 명령이나 경로를 넘기지 않는다.
# 파드에서 온 출력은 sanitize.py(제어 문자 지우기, 토큰 꼴·이메일 꼴 가리기)를 지난 뒤에만 찍고, 같은 내용을 O10M_LOG_DIR에 남긴다.
# 본체 컨테이너의 출력은 특히 믿지 않는다. 화면(screen)만은 기록 파일에 남기지 않는다.
set -euo pipefail

NS=olive-o10m-test
LOG_DIR=${O10M_LOG_DIR:-$HOME/.local/state/olive-o10m/run}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

usage() {
  sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

# 이 함수를 거치지 않고 파드 출력을 찍지 않는다. -I: 현재 폴더와 환경의 파이썬 경로를 읽지 않는다.
strip_ctrl() { python3 -I "$HERE/sanitize.py"; }
keep() { # <이름>
  mkdir -p "$LOG_DIR"
  strip_ctrl | tee "$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$1.txt"
}

# pod_snap [파드 이름]: "이름 UID 컨테이너=ID:재시작 …" 한 줄. 이름이 없으면 세션 파드가 정확히 하나일 때만.
pod_snap() {
  local name=${1:-} n
  if [ -z "$name" ]; then
    n=$(kubectl -n "$NS" get pod -l app=o10m-session -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}')
    [ "$(printf '%s\n' "$n" | grep -c .)" = 1 ] || return 1
    name=$n
  fi
  kubectl -n "$NS" get pod "$name" -o jsonpath='{.metadata.name}{" "}{.metadata.uid}{range .status.initContainerStatuses[*]}{" init-"}{.name}{"="}{.containerID}{":"}{.restartCount}{end}{range .status.containerStatuses[*]}{" "}{.name}{"="}{.containerID}{":"}{.restartCount}{end}'
}
# body_variant: 배포된 Deployment의 제어 컨테이너 환경 O10M_BODY_VARIANT(shell|claude). 못 읽거나 모르는 값이면 실패한다.
body_variant() {
  local v
  v=$(kubectl -n "$NS" get deploy o10m-session -o jsonpath='{.spec.template.spec.containers[?(@.name=="control")].env[?(@.name=="O10M_BODY_VARIANT")].value}') || return 1
  case "$v" in shell | claude) printf '%s' "$v" ;; *) return 1 ;; esac
}
# body_env <이름>: 배포된 본체 컨테이너 환경값(핀 대조용).
body_env() {
  kubectl -n "$NS" get deploy o10m-session -o jsonpath="{.spec.template.spec.containers[?(@.name==\"body\")].env[?(@.name==\"$1\")].value}"
}
# snap_get <스냅샷 줄> <키>: "키=ID:횟수"의 값.
snap_get() { printf '%s\n' "$1" | tr ' ' '\n' | sed -n "s/^$2=//p" | head -n 1; }

cmd=${1:-}
case "$cmd" in
  status)
    {
      kubectl -n "$NS" get pods -o wide
      # 전체 재시작의 증거: 같은 파드 UID에서 init의 재시작 횟수가 오르고, control·body의 startedAt이 모두 바뀌며,
      # body의 lastState.finishedAt이 새 init의 시작보다 앞이어야 한다. 1차 실측의 조건 이름은 AllContainersRestarting이다.
      kubectl -n "$NS" get pod -l app=o10m-session -o jsonpath='{range .items[*]}{.metadata.name}{" uid="}{.metadata.uid}{" node="}{.spec.nodeName}{"\n"}{range .status.conditions[*]}{"  cond "}{.type}{"="}{.status}{" "}{.lastTransitionTime}{"\n"}{end}{range .status.initContainerStatuses[*]}{"  init "}{.name}{" restarts="}{.restartCount}{" exit="}{.state.terminated.exitCode}{" started="}{.state.terminated.startedAt}{" finished="}{.state.terminated.finishedAt}{" id="}{.containerID}{"\n"}{end}{range .status.containerStatuses[*]}{"  "}{.name}{" restarts="}{.restartCount}{" started="}{.state.running.startedAt}{" waiting="}{.state.waiting.reason}{" last.exit="}{.lastState.terminated.exitCode}{" last.reason="}{.lastState.terminated.reason}{" last.finished="}{.lastState.terminated.finishedAt}{" id="}{.containerID}{"\n"}{end}{end}'
      echo "== 파드 스펙에 실린 재시작 규칙(기능 게이트가 꺼지면 API 서버가 떨어뜨린다)"
      kubectl -n "$NS" get pod -l app=o10m-session -o jsonpath='{range .items[*].spec.containers[*]}{"  "}{.name}{" restartPolicy="}{.restartPolicy}{" rules="}{.restartPolicyRules}{"\n"}{end}'
      echo "== 이벤트(시각순 끝 30줄)"
      kubectl -n "$NS" get events --sort-by=.lastTimestamp | tail -n 30
    } 2>&1 | keep status
    ;;
  logs)
    {
      for c in fetch-hc gen control body; do
        echo "== $c: 줄 수와 토큰 꼴·이메일 꼴이 든 줄 수(둘 다 0이 예상이다)"
        # 로그를 읽지 못하면 실패로 적는다. 0은 로그를 실제로 읽었을 때만 증거다.
        if lines=$(kubectl -n "$NS" logs deploy/o10m-session -c "$c" --tail=-1 2>/dev/null); then
          printf '%s\n' "$lines" | awk 'NF { n++ } /sk-ant-/ { m++ } /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]/ { e++ } / reject code=/ { r++ } END { printf "줄 %d, 토큰 꼴 든 줄 %d, 이메일 꼴 든 줄 %d, 요청 거절 줄 %d\n", n, m, e, r }'
          if [ "$c" = fetch-hc ]; then
            # 전체 재시작 뒤에는 "reuse verified archive"(받아 둔 묶음을 다시 대조만 함)가 예상이다. 첫 기동은 내려받기 뒤 fetched 줄뿐이다.
            printf '%s\n' "$lines" | awk '/^reuse verified archive$/ { r++ } /^fetched: / { f++ } END { printf "검증한 파일 재사용 줄 %d, fetched 줄 %d\n", r, f }'
            # claude 변형: 같은 init의 Claude 줄. 실패 줄(크기·sha)이 1 이상이면 init이 멈춘 이유다.
            printf '%s\n' "$lines" | awk '/^claude: reuse verified file$/ { r++ } /^claude: fetched / { f++ } /^claude: size mismatch$|FAILED/ { b++ } END { printf "claude 재사용 줄 %d, claude fetched 줄 %d, 크기·sha 실패 줄 %d\n", r, f, b }'
          fi
          if [ "$c" = body ]; then
            # claude 변형: 본체 PID 1의 실행 증거 줄(o10mc). 판정은 run.sh claude-judge.
            printf '%s\n' "$lines" | awk '/^o10mc / { print "  " $4, $5 }' | strip_ctrl
          fi
        else
          echo "로그를 읽지 못했다(kubectl logs 실패). 표식이 없다는 증거가 아니다"
        fi
      done
      echo "== gen·control 로그 끝(세대와 문지기 줄)"
      kubectl -n "$NS" logs deploy/o10m-session -c gen --tail=5 2>&1
      kubectl -n "$NS" logs deploy/o10m-session -c control --tail=10 2>&1
      echo "== control 직전 실행(--previous. 전체 재시작 뒤에는 못 읽는 것이 1차 실측이다)"
      kubectl -n "$NS" logs deploy/o10m-session -c control --previous --tail=10 2>&1 || true
    } | keep logs
    ;;
  step)
    step=${2:-}
    limit=${3:-240}
    [[ $step =~ ^[a-z0-9-]+$ && $limit =~ ^[0-9]+$ ]] || usage
    # 실행기도 같은 거절을 하지만(files/lib.sh step_fn), 여기서 먼저 막아 exec 자체를 하지 않는다.
    v=$(body_variant) || {
      echo "배포된 본체 변형(O10M_BODY_VARIANT)을 읽지 못했다. 단계를 넘기지 않는다" >&2
      exit 5
    }
    case "$v $step" in
      "claude relay" | "claude false-exit" | "claude plant" | "claude body-term" | "shell claude-"* | "shell body-exit-mark")
        echo "거절: '$step'은 본체 변형 '$v'에서 돌리지 않는다(시험 절차서 Claude 변형 절)" >&2
        exit 5
        ;;
    esac
    if [ "$step" = body-term ]; then
      # body-only-check가 견줄 "전" 상태. 이것을 못 남기면 단계를 넘기지 않는다.
      mkdir -p "$LOG_DIR"
      pod_snap >"$LOG_DIR/snap-body-term.txt" || {
        echo "세션 파드 상태를 남기지 못했다(파드가 하나가 아님). body-term을 넘기지 않는다" >&2
        exit 3
      }
      echo "전 상태: $(strip_ctrl <"$LOG_DIR/snap-body-term.txt")"
    fi
    # restart·ctl-crash는 실행기가 끝나 exec가 끊긴다(0이 아닌 종료). 그 뒤 status와 after-restart로 본다.
    kubectl -n "$NS" exec deploy/o10m-session -c control -- bash /opt/o10m/ctl.sh "$step" "$limit" 2>&1 | keep "step-$step" || true
    ;;
  cred-put)
    # 값은 이 스크립트의 표준 입력으로만 받는다(인자·환경변수·파일로 받지 않는다). 단말에서 직접 치면 화면에 남을 수 있어 거절한다.
    # 예: infisical run … -- sh -c 'printf %s "$CLAUDE_CODE_OAUTH_TOKEN" | tools/olive-o10m/run.sh cred-put'
    # 이 셸과 kubectl의 환경에서 같은 이름의 변수를 지운다(kubectl은 환경을 파드로 보내지 않지만, 자식 프로세스 환경에 남기지 않게).
    unset CLAUDE_CODE_OAUTH_TOKEN
    if [ -t 0 ]; then
      echo "거절: 표준 입력이 단말이다. 값을 파이프로 넘긴다(위 예)" >&2
      exit 2
    fi
    snap=$(pod_snap) || {
      echo "세션 파드가 정확히 하나가 아니다" >&2
      exit 3
    }
    name=${snap%% *}
    kubectl -n "$NS" exec -i "$name" -c control -- bash /opt/o10m/ctl.sh cred-put 2>&1 | keep cred-put
    ;;
  screen)
    # 화면 원문이 될 수 있어 기록 파일(keep)에 남기지 않는다. 가린 것만 이 단말에 찍는다.
    kubectl -n "$NS" exec deploy/o10m-session -c control -- bash /opt/o10m/ctl.sh screen 2>&1 | strip_ctrl
    ;;
  body-exit)
    [ "$(body_variant || true)" = claude ] || {
      echo "거절: body-exit는 claude 변형에서 쓴다(셸 변형은 step body-term)" >&2
      exit 5
    }
    mkdir -p "$LOG_DIR"
    pod_snap >"$LOG_DIR/snap-body-term.txt" || {
      echo "세션 파드 상태를 남기지 못했다(파드가 하나가 아님). body-exit를 내지 않는다" >&2
      exit 3
    }
    echo "전 상태: $(strip_ctrl <"$LOG_DIR/snap-body-term.txt")"
    out=$(kubectl -n "$NS" exec deploy/o10m-session -c control -- bash /opt/o10m/ctl.sh body-exit-mark 60 2>&1 | keep step-body-exit-mark) || true
    printf '%s\n' "$out"
    if ! printf '%s\n' "$out" | grep -q 'body-term-request를 남겼다'; then
      echo "장부 표시가 없어 body-exit를 내지 않는다" >&2
      exit 4
    fi
    name=$(cut -d' ' -f1 "$LOG_DIR/snap-body-term.txt")
    kubectl -n "$NS" exec "$name" -c body -- python3 /opt/o10m/o10m.py submit body-exit 2>&1 | keep submit-body-exit || true
    ;;
  scans)
    snap=$(pod_snap) || {
      echo "세션 파드가 정확히 하나가 아니다" >&2
      exit 3
    }
    name=${snap%% *} uid=$(printf '%s' "$snap" | cut -d' ' -f2)
    logs=$(kubectl -n "$NS" logs "$name" -c body --tail=-1 2>/dev/null) || {
      echo "본체 로그를 읽지 못했다" >&2
      exit 4
    }
    # begin 줄에서 (세대, 요청 ID, 때)를 고른다. 같은 uid의 본체 프로그램도 줄을 흉내 낼 수 있어 회수기가 묶음 모양을 다시 본다.
    printf '%s\n' "$logs" | sed -n "s/^o10mr $uid \([0-9a-f]\{12\}\) \([0-9a-f]\{12\}\) begin job=body-scan run=[0-9]* phase=\([a-z-]*\)$/\1 \2 \3/p" |
      while read -r g r ph; do
        echo "== (가) 검사 세대 $g 때 $ph 요청 $r"
        printf '%s\n' "$logs" | python3 -I "$HERE/result.py" "$uid" "$g" "$r" body-scan || true
      done | keep scans
    ;;
  show)
    step=${2:-}
    [[ $step =~ ^[a-z0-9-]+$ ]] || usage
    kubectl -n "$NS" exec deploy/o10m-session -c control -- bash /opt/o10m/ctl.sh show "$step" 2>&1 | keep "show-$step"
    ;;
  show-req)
    req=${2:-}
    [[ $req =~ ^[0-9a-f]{12}$ ]] || usage
    kubectl -n "$NS" exec deploy/o10m-session -c control -- bash /opt/o10m/ctl.sh show-req "$req" 2>&1 | keep "show-req-$req"
    ;;
  gate)
    kubectl -n "$NS" exec deploy/o10m-session -c control -- bash /opt/o10m/ctl.sh gate 2>&1 | keep gate
    ;;
  body)
    step=${2:-}
    case "$step" in
      status | hide | after-restart | after-body-term | shm | env-read)
        kubectl -n "$NS" exec deploy/o10m-session -c body -- bash /opt/o10m/bctl.sh "$step" 2>&1 | keep "body-$step"
        ;;
      *) usage ;;
    esac
    ;;
  submit)
    job=${2:-}
    case "$job" in
      cred) c=control ;;
      body-cred | body-hide | body-procs) c=body ;;
      prog-term)
        c=body
        # 셸 변형의 본체 PID 1은 이 작업을 받지 않는다(bad-job). 여기서 먼저 막아 exec 자체를 하지 않는다.
        [ "$(body_variant || true)" = claude ] || {
          echo "거절: prog-term은 claude 변형에서만 낸다" >&2
          exit 5
        }
        ;;
      *) usage ;;
    esac
    # 파드 이름·UID·컨테이너 ID를 먼저 고정하고 그 파드에만 낸다. 회수도 같은 파드·컨테이너에서만 한다.
    snap=$(pod_snap) || {
      echo "세션 파드가 정확히 하나가 아니다" >&2
      exit 3
    }
    name=${snap%% *}
    out=$(kubectl -n "$NS" exec "$name" -c "$c" -- python3 /opt/o10m/o10m.py submit "$job" 2>&1 | keep "submit-$job") || true
    printf '%s\n' "$out"
    sub=$(printf '%s\n' "$out" | sed -n 's/^제출 req=\([0-9a-f]\{12\}\) gen=\([0-9a-f]\{12\}\) .*/\1 \2/p' | head -n 1)
    if [ -z "$sub" ]; then
      echo "제출 줄이 없다. 요청이 나가지 않았다" >&2
      exit 4
    fi
    req=${sub% *}
    printf 'name=%s\nuid=%s\ncontainer=%s\ncid=%s\ngen=%s\njob=%s\n' "$name" "$(printf '%s' "$snap" | cut -d' ' -f2)" "$c" \
      "$(snap_get "$snap" "$c")" "${sub#* }" "$job" >"$LOG_DIR/req-$req.env"
    if [ "$job" = prog-term ]; then
      echo "요청 $req 기록: $LOG_DIR/req-$req.env. 다음: run.sh step claude-term 뒤 run.sh claude-judge(run.sh result는 쓰지 않는다)"
    else
      echo "요청 $req 기록: $LOG_DIR/req-$req.env. 회수: run.sh result $req"
    fi
    ;;
  result)
    req=${2:-}
    limit=${3:-120}
    [[ $req =~ ^[0-9a-f]{12}$ && $limit =~ ^[0-9]+$ && -r "$LOG_DIR/req-$req.env" ]] || usage
    get() { sed -n "s/^$1=\([0-9a-zA-Z:/._-]*\)$/\1/p" "$LOG_DIR/req-$req.env" | head -n 1; }
    name=$(get name) uid=$(get uid) c=$(get container) cid=$(get cid) gen=$(get gen) job=$(get job)
    end=$((SECONDS + limit))
    while :; do
      why=""
      now=$(pod_snap "$name" 2>/dev/null) || why="pod-read-failed"
      if [ -z "$why" ] && { [ "$(printf '%s' "$now" | cut -d' ' -f2)" != "$uid" ] || [ "$(snap_get "$now" "$c")" != "$cid" ]; }; then
        # 파드가 바뀌었거나 그 컨테이너가 다시 떴다. 결과가 있었더라도 다른 실행의 로그이므로 미완료로 닫는다.
        why="container-changed"
      fi
      if [ -z "$why" ]; then
        if logs=$(kubectl -n "$NS" logs "$name" -c "$c" --tail=-1 2>/dev/null); then
          if res=$(printf '%s\n' "$logs" | python3 -I "$HERE/result.py" "$uid" "$gen" "$req" "$job"); then
            printf '%s\n' "$res" | keep "result-$req"
            exit 0
          fi
        else
          res=""
          why="logs-failed"
        fi
      fi
      if [ -n "$why" ] || [ "$SECONDS" -ge "$end" ]; then
        if [ -n "$why" ]; then
          python3 -I "$HERE/result.py" "$uid" "$gen" "$req" "$job" </dev/null | sed "s/이유=not-found/이유=$why/; s/회수 미완료(not-found)/회수 미완료($why)/" | keep "result-$req"
        else
          printf '%s\n' "$res" | keep "result-$req"
        fi
        exit 1
      fi
      sleep 3
    done
    ;;
  body-only-check)
    # 본체만 다시 떴는가: 같은 파드 UID, control·init의 ID와 재시작 횟수 그대로, body는 ID가 바뀌고 재시작 1회 늘어남.
    k=4.body-only.재시작-분리
    before=$(cat "$LOG_DIR/snap-body-term.txt" 2>/dev/null || true)
    now=$(pod_snap 2>/dev/null || true)
    {
      echo "전: $before"
      echo "지금: $now"
      # 네 컨테이너의 "ID:횟수"가 전후 모두 정확히 한 번, 비어 있지 않은 ID로 있어야 견준다. 재기동 중인 API는 ID를 비워 둘 수 있고,
      # 빈 값끼리는 같아 보인다.
      bad=""
      for snap in "$before" "$now"; do
        [[ $(printf '%s' "$snap" | cut -d' ' -f2) =~ ^[0-9a-f-]{36}$ ]] || bad="$bad pod-uid"
        for key in control body init-fetch-hc init-gen; do
          [ "$(printf '%s\n' "$snap" | tr ' ' '\n' | grep -c "^$key=")" = 1 ] &&
            [[ $(snap_get "$snap" "$key") =~ ^[a-z0-9]+://[0-9A-Za-z]{1,128}:[0-9]{1,6}$ ]] || bad="$bad $key"
        done
      done
      b0=$(snap_get "$before" body) b1=$(snap_get "$now" body)
      if [ -z "$before" ] || [ -z "$now" ]; then
        echo "결과 $k 판단 필요 — 전 상태나 지금 상태를 읽지 못했다"
      elif [ -n "$bad" ]; then
        echo "결과 $k 판단 필요 — 컨테이너 ID·재시작 횟수가 없거나 모양이 다르다:$bad"
      elif [ "${b0%:*}" = "${b1%:*}" ] && [ "$b0" != "$b1" ]; then
        echo "결과 $k 판단 필요 — 본체 재시작 횟수는 바뀌었는데 컨테이너 ID가 그대로다"
      elif [ "$(printf '%s' "$before" | cut -d' ' -f2)" != "$(printf '%s' "$now" | cut -d' ' -f2)" ]; then
        echo "결과 $k 안 됨 — 파드 UID가 바뀌었다(파드가 새로 떴다)"
      else
        changed=""
        for key in control init-fetch-hc init-gen; do
          [ "$(snap_get "$before" "$key")" = "$(snap_get "$now" "$key")" ] || changed="$changed $key"
        done
        if [ -n "$changed" ]; then
          echo "결과 $k 안 됨 — 본체 밖에서도 바뀐 컨테이너:$changed"
        elif [ "$b0" = "$b1" ]; then
          echo "결과 $k 판단 필요 — 본체 컨테이너가 아직 다시 뜨지 않았다(ID·재시작 횟수 그대로)"
        elif [ "${b1##*:}" = "$((${b0##*:} + 1))" ]; then
          echo "결과 $k 됨 — 본체만 ID가 바뀌고 재시작 ${b0##*:}→${b1##*:}회. control·init의 ID와 재시작 횟수, 파드 UID 그대로"
        else
          echo "결과 $k 판단 필요 — 본체 재시작 ${b0##*:}→${b1##*:}회(한 번이 아니다)"
        fi
      fi
    } 2>&1 | keep body-only-check
    ;;
  claude-judge)
    [ "$(body_variant || true)" = claude ] || {
      echo "claude 변형이 아니다(또는 변형을 읽지 못했다)" >&2
      exit 5
    }
    snap=$(pod_snap) || {
      echo "세션 파드가 정확히 하나가 아니다" >&2
      exit 3
    }
    name=${snap%% *} uid=$(printf '%s' "$snap" | cut -d' ' -f2)
    sha=$(body_env O10M_PROG_SHA256) ver=$(body_env O10M_PROG_VERSION)
    mkdir -p "$LOG_DIR"
    t=$(date -u +%Y%m%dT%H%M%SZ)
    : >"$LOG_DIR/$t-claude-ui.txt"
    # 종료 요청 뒤 제어 쪽 확인(claude-term)이 아직 돌지 않았으면 판정기가 종료-요청을 판단 필요로 닫는다.
    for s in claude-first claude-exit-keys claude-term; do
      kubectl -n "$NS" exec "$name" -c control -- bash /opt/o10m/ctl.sh show "$s" 2>&1 | strip_ctrl >"$LOG_DIR/$t-$s.txt" || true
      cat "$LOG_DIR/$t-$s.txt" >>"$LOG_DIR/$t-claude-ui.txt"
    done
    kubectl -n "$NS" logs "$name" -c body --tail=-1 2>&1 | strip_ctrl >"$LOG_DIR/$t-body-log.txt" || true
    # 세대는 끝내기 키 결과(claude-exit-keys)에서 읽는다. /c/out의 단계 결과는 세대를 넘어 남으므로, claude-first가 다른 세대의
    # 것이면 이 세대의 첫 화면 증거가 없다. 그때는 판정하지 않는다(이 세대에서 claude-first부터 다시 돈다).
    # kubectl logs는 지금 컨테이너의 로그만 읽는다(--previous 아님). 본체만 다시 뜬 뒤에는 앞 본체의 o10mc 줄이 없다.
    gen_of() { sed -n 's/^시작 [^ ]* 세대 \([0-9a-f]\{12\}\) .*/\1/p' "$1" | head -n 1; }
    gen=$(gen_of "$LOG_DIR/$t-claude-exit-keys.txt") gen1=$(gen_of "$LOG_DIR/$t-claude-first.txt")
    echo "파드 $name uid $uid 세대 ${gen:-?} 핀 $ver ${sha:0:16}"
    if [ -z "$gen" ] || [ "$gen" != "$gen1" ]; then
      echo "claude-exit-keys 세대(${gen:-없음})와 claude-first 세대(${gen1:-없음})가 다르다. 이 세대에서 claude-first부터 다시 돈다" >&2
      exit 6
    fi
    python3 -I "$HERE/claude-judge.py" "$uid" "${gen:-unknown}" "$sha" "$ver" "$LOG_DIR/$t-claude-ui.txt" "$LOG_DIR/$t-body-log.txt" 2>&1 |
      keep claude-judge
    ;;
  audit-logs)
    # 실행 뒤 기록 폴더 전체를 진짜 값으로 훑는다. 값은 표준 입력으로만 받고(cred-put과 같다), 건수만 찍는다(파일 이름도 찍지 않는다).
    # 예: infisical run … -- sh -c 'printf %s "$CLAUDE_CODE_OAUTH_TOKEN" | tools/olive-o10m/run.sh audit-logs'
    # 출력은 기록 폴더에 남기지 않는다(훑는 대상을 바꾸지 않게).
    unset CLAUDE_CODE_OAUTH_TOKEN
    if [ -t 0 ]; then
      echo "거절: 표준 입력이 단말이다. 값을 파이프로 넘긴다(위 예)" >&2
      exit 2
    fi
    python3 -I -B "$HERE/audit.py" "$LOG_DIR"
    ;;
  *) usage ;;
esac