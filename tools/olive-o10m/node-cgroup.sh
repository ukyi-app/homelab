#!/usr/bin/env bash
# 올리브 계획 O10 첫 단계 측정: 노드에서 본 세션 파드 cgroup. sudo 없이 노드를 읽기만 한다(O02·O25 시험과 같은 방법).
#
#   node-cgroup.sh live <파드 UID>
#       두 컨테이너의 프로세스가 모두 이 파드 cgroup 안인지, 어느 컨테이너 cgroup에 어느 uid로 있는지, 밖에 시험 프로세스가 없는지
#       기대 역할: core, holder, relay(제어 쪽) + bodyinit(본체 PID 1). 하나라도 없으면 "판단 필요"다
#       하위 cgroup마다 memory.oom.group·cpu.max·throttle 횟수·OOM 그룹 종료 횟수도 찍는다(O02 할 일 3의 상한). 부하 앞뒤로 견준다
#   node-cgroup.sh watch <파드 UID> <세대 ID> [최대 초]
#       재시작 요청 "전에" 띄운다(따로 터미널에서, 끝날 때까지 둔다). 그 세대에 심은 다섯 역할과 본체 PID 1을 pid·시작 시각·
#       컨테이너 cgroup으로 고정하고(3.node.준비-대상-고정), "armed"를 찍은 뒤 모두 사라질 때까지 5ms 간격으로 본다
#   node-cgroup.sh judge <파드 UID> <세대 ID> <새 init ns> <새 자격 제공 ns>
#       watch 기록과 제어 쪽 after-restart의 "노드 판정 입력" 줄을 견준다. 순서의 최종 판정이다
#       입력은 같은 회차의 after-restart 줄을 그대로 쓴다. 종료 코드 0은 통과가 아니다. 필수 "결과" 줄이 모두 됨이어야 한다
#   node-cgroup.sh after <파드 UID> <옛 세대 ID>
#       전체 재시작 뒤: 옛 세대에 심은 것(plant.sh의 p-<세대>-*, 첩자)이 노드 어디에도 없는지, 본체 PID 1이 새로 떴는지
#       그 세대의 watch 고정 기록이 있어야 한다(없는 세대 인자로 "0개"가 통과하지 않게)
#   node-cgroup.sh gone <파드 UID>
#       파드를 지운 뒤(O02 할 일 4): 그 UID의 cgroup이 비었거나 사라졌는지, 시험 프로세스가 노드에 남았는지
#       (kubepods 아래 다른 파드 UID의 cgroup에 든 것만 따로 세고, 파드 UID가 없는 kubepods 상위·QoS cgroup은 밖으로 센다)
#       같은 UID를 live로 본 기록이 있어야 판정한다(UID를 잘못 적어도 "비었다"로 보인다)
#
# 파드 UID는 run.sh status가 찍는다. 전체 재시작(RestartAllContainers)은 파드 UID를 바꾸지 않는다. 출력은 O10M_LOG_DIR에도 남긴다.
# Podman 리허설에서는 파드 UID 자리에 Podman 파드 ID(64자)를 준다.
# 파드 안 프로세스의 명령줄은 믿지 않는 입력이다. 한 줄로 만들고 모든 출력을 sanitize.py에 통과시킨 뒤에 찍는다.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LOG_DIR=${O10M_LOG_DIR:-$HOME/.local/state/olive-o10m/run}
# 합성 /proc·cgroup 나무로 판정을 시험할 때(selftest)만 바꾼다. 그때의 판정은 노드의 증거가 아니라 판정 줄에 표시하고, 기록 이름도
# 달리해 gone이 합성 live 기록을 근거로 삼지 못하게 한다. watch·judge(node-watch.py)는 이 값을 쓰지 않는다.
PROC=${O10M_PROC_ROOT:-/proc}
CG=${O10M_CG_ROOT:-/sys/fs/cgroup}
synth=
[ "$PROC $CG" = "/proc /sys/fs/cgroup" ] || synth=synth-

mode=${1:-}
uid=${2:-}
gen=${3:-}
usage() {
  sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}
[[ $mode =~ ^(live|after|watch|judge|gone)$ && $uid =~ ^([0-9a-f-]{36}|[0-9a-f]{64})$ ]] || usage
[[ $mode =~ ^(live|gone)$ ]] || [[ $gen =~ ^[0-9a-f]{12}$ ]] || usage
mkdir -p "$LOG_DIR"
watch_rec="$LOG_DIR/node-watch-$uid-$gen.json"
case "$mode" in
  watch)
    limit=${4:-180}
    [[ $limit =~ ^[0-9]+$ ]] || usage
    # 기록 파일은 세대마다 하나다. 앞 회차의 기록을 이번 회차의 증거로 쓰지 않게 이미 있으면 거절한다.
    if [ -e "$watch_rec" ]; then
      echo "이미 이 세대의 watch 기록이 있다: $watch_rec" >&2
      exit 3
    fi
    python3 -I "$HERE/node-watch.py" watch "$uid" "$gen" "$watch_rec" "$limit" 2>&1 | python3 -I "$HERE/sanitize.py" | tee "$LOG_DIR/node-watch-$uid-$gen.txt"
    # 종료 코드는 관측기가 끝까지 돌았는지만 말한다. 판정은 "결과" 줄로 본다(0이어도 판단 필요·안 됨일 수 있다).
    exit "${PIPESTATUS[0]}"
    ;;
  judge)
    [[ ${4:-} =~ ^([0-9]{19}|-)$ && ${5:-} =~ ^([0-9]{19}|-)$ ]] || usage
    # 기록 안의 파드·세대가 인자와 다르면 judge가 판단 필요를 낸다(파일 이름만 맞춘 다른 회차의 기록).
    python3 -I "$HERE/node-watch.py" judge "$watch_rec" "$uid" "$gen" "$4" "$5" 2>&1 | python3 -I "$HERE/sanitize.py" | tee "$LOG_DIR/node-judge-$uid-$gen-$(date -u +%Y%m%dT%H%M%SZ).txt"
    exit "${PIPESTATUS[0]}"
    ;;
esac
# systemd cgroup 드라이버는 UID의 - 를 _ 로 바꿔 쓴다.
uid_us=${uid//-/_}
# 경로 조각 하나가 파드 UID 폴더인지: systemd 드라이버 kubepods-…-pod<UID의 - 를 _ 로>.slice, cgroupfs 드라이버 …/pod<UID>/.
# 이 UID가 대상과 다른지는 따로 보지 않는다. 대상 UID가 든 경로는 이 검사 전에 안으로 센다.
pod_uid_re='(^|[/-])pod([0-9a-f]{8}(_[0-9a-f]{4}){3}_[0-9a-f]{12}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})(\.slice)?(/|$)'

verdict() { printf '결과 %s %s — %s%s\n' "$1" "$2" "$3" "${synth:+ [합성 경로로 낸 판정: 노드의 증거가 아니다]}"; }
# 2>/dev/null을 < 앞에 둔다. 뒤에 두면 그새 끝난 프로세스의 파일을 못 연 셸 오류가 찍힌다.
cmd_line() { tr '\0\n\r\t' '    ' 2>/dev/null <"$1" | cut -c1-90; }

# classify <cmdline 파일>: argv의 자리로 역할을 가른다.
classify() {
  local -a a=()
  local a0
  { mapfile -d '' -t a <"$1"; } 2>/dev/null || {
    echo none
    return
  }
  # 커널 스레드는 argv가 비어 있다. set -u에서 ${a[0]}을 바로 쓰면 이 함수가 아무것도 내지 않고 끝난다.
  [ "${#a[@]}" -gt 0 ] || {
    echo none
    return
  }
  a0=${a[0]}
  case "$a0" in
    /opt/hc/*)
      case " ${a[*]:1} " in
        *" serve "*) echo core ;;
        *" hold "*) echo holder ;;
        *) echo client ;;
      esac
      return
      ;;
  esac
  case "${a0##*/} ${a[1]:-} ${a[2]:-}" in
    "python3 /opt/o10m/o10m.py relay-serve") echo relay ;;
    "python3 /opt/o10m/o10m.py cred-serve") echo credsrv ;;
    "python3 /opt/o10m/o10m.py body-init") echo bodyinit ;;
    "python3 /opt/o10m/o10m.py spy") echo "spy:${a[3]:-}" ;;
    "bash /opt/o10m/plant.sh sleeper" | "bash /opt/o10m/plant.sh stubborn") echo "plant:${a[3]:-}" ;;
    "bash /opt/o10m/control.sh"*) echo control ;;
    *)
      case "${a[*]}" in
        *"/opt/o10m/"* | *"/opt/hc/"*) echo other ;;
        *) echo none ;;
      esac
      ;;
  esac
}

uid_of() { awk '/^Uid:/ { print $2; exit }' 2>/dev/null <"$1/status"; }
start_of() {
  local stat f
  { read -r stat <"$1/stat"; } 2>/dev/null || return
  read -ra f <<<"${stat##*) }"
  printf '%s' "${f[19]:-}"
}

main() {
  local pod_dir d role cg u inside=0 outside=0 other_pod=0 populated="" live_seen=no can_see=yes lack="" old_alive=0 bodyinit=0 k
  local -A count=()
  pod_dir=$(find "$CG" -maxdepth 7 -type d \( -name "*pod${uid_us}*" -o -name "*pod${uid}*" -o -name "*pod_${uid}*" \) 2>/dev/null | head -n 1)
  if [ -n "$pod_dir" ]; then
    echo "== 파드 cgroup: $pod_dir"
    populated=$(awk '$1 == "populated" { print $2 }' 2>/dev/null <"$pod_dir/cgroup.events")
    # 차트는 컨테이너별 pid 상한을 주지 못한다. 파드 단위(kubelet podPidsLimit)와 그 위의 실제 값을 사실로 남긴다.
    printf -- '-- 파드 단위 pids.max=%s pids.current=%s, 위 단계 pids.max=%s\n' "$(cat 2>/dev/null <"$pod_dir/pids.max")" \
      "$(cat 2>/dev/null <"$pod_dir/pids.current")" "$(cat 2>/dev/null <"${pod_dir%/*}/pids.max")"
    for c in "$pod_dir"/*/; do
      [ -d "$c" ] || continue
      printf -- '-- 하위 cgroup %s: populated=%s pids=%s memory.max=%s memory.oom.group=%s cpu.max=%s nr_throttled=%s oom_group_kill=%s\n' "$(basename "$c")" \
        "$(awk '$1 == "populated" { print $2 }' 2>/dev/null <"${c}cgroup.events")" "$(cat 2>/dev/null <"${c}pids.current")" "$(cat 2>/dev/null <"${c}memory.max")" \
        "$(cat 2>/dev/null <"${c}memory.oom.group")" "$(cat 2>/dev/null <"${c}cpu.max")" "$(awk '$1 == "nr_throttled" { print $2 }' 2>/dev/null <"${c}cpu.stat")" \
        "$(awk '$1 == "oom_group_kill" { print $2 }' 2>/dev/null <"${c}memory.events")"
      while read -r pid; do
        [[ $pid =~ ^[0-9]+$ ]] || continue
        printf '   pid %s uid %s 시작 %s 역할 %s :: %s\n' "$pid" "$(uid_of "$PROC/$pid")" "$(start_of "$PROC/$pid")" "$(classify "$PROC/$pid/cmdline")" "$(cmd_line "$PROC/$pid/cmdline")"
      done 2>/dev/null <"${c}cgroup.procs"
    done
  else
    echo "== 파드 cgroup 폴더가 없다(UID $uid)"
  fi

  echo "== 노드의 모든 프로세스에서 시험 프로세스 찾기"
  if [ -z "$(tr -d '\0' 2>/dev/null <"$PROC/1/cmdline")" ]; then
    can_see=no
    echo "pid 1의 명령줄을 읽지 못했다. 다른 프로세스를 보지 못할 수 있다"
  fi
  for d in "$PROC"/[0-9]*; do
    role=$(classify "$d/cmdline")
    [ "$role" = none ] && continue
    cg=$(sed -n 's/^0:://p' 2>/dev/null <"$d/cgroup" | tr -d '\n')
    u=$(uid_of "$d")
    case "$role" in
      spy:p-"$gen"-* | plant:p-"$gen"-*)
        [ "$mode" = after ] && {
          old_alive=$((old_alive + 1))
          printf '옛 세대의 심은 것: pid %s uid %s 역할 %s cgroup %s\n' "${d##*/}" "$u" "$role" "$cg"
        }
        ;;
    esac
    [ "$role" = bodyinit ] && [[ $cg == *"$uid_us"* || $cg == *"$uid"* ]] && bodyinit=$((bodyinit + 1))
    case "$cg" in
      *"$uid_us"* | *"$uid"*)
        inside=$((inside + 1))
        count[${role%%:*}]=$((${count[${role%%:*}]:-0} + 1))
        ;;
      *)
        # 지운 뒤 Deployment가 띄운 새 파드 같은 다른 파드는 이 파드의 후손이 아니다. kubepods만 보고 빼면
        # 파드 UID가 없는 상위·QoS cgroup(/kubepods.slice 등)으로 빠져나간 후손까지 빠지므로 다른 파드 UID 조각이 있어야 뺀다.
        if [ "$mode" = gone ] && [[ $cg == *kubepods* && $cg =~ $pod_uid_re ]]; then
          other_pod=$((other_pod + 1))
          printf '다른 파드의 cgroup: pid %s 역할 %s %s\n' "${d##*/}" "$role" "$cg"
          continue
        fi
        outside=$((outside + 1))
        printf '파드 cgroup 밖: pid %s uid %s 역할 %s %s :: %s\n' "${d##*/}" "$u" "$role" "${cg:-(못 읽음)}" "$(cmd_line "$d/cmdline")"
        ;;
    esac
  done
  printf '이 파드 cgroup 안 %s개(' "$inside"
  for k in "${!count[@]}"; do printf '%s=%s ' "$k" "${count[$k]}"; done
  printf '), 밖 %s개\n' "$outside"
  [ "$mode" = gone ] && echo "다른 파드 cgroup ${other_pod}개(다른 파드 UID가 든 경로, 판정에 세지 않는다)"

  if [ "$mode" = live ]; then
    for k in core holder relay bodyinit; do [ "${count[$k]:-0}" -gt 0 ] || lack="$lack $k"; done
    k="1.node.두-컨테이너-모두-파드-cgroup-안"
    if [ -z "$pod_dir" ]; then
      verdict "$k" "판단 필요" "파드 cgroup 폴더를 찾지 못했다"
    elif [ "$outside" -gt 0 ]; then
      verdict "$k" "안 됨" "파드 cgroup 밖에 ${outside}개(위 줄. 이 명령을 돌린 쪽의 검색 명령이면 시험 프로세스가 아니다)"
    elif [ "$can_see" = no ] || [ -n "$lack" ]; then
      verdict "$k" "판단 필요" "다른 프로세스를 못 보거나 기대 역할이 없다:${lack:- 없음}"
    else
      verdict "$k" "됨" "제어 쪽(core·holder·relay)과 본체 PID 1이 모두 이 파드 cgroup 안이고 밖에 0개다. 하위 cgroup별 uid는 위 줄"
    fi
  elif [ "$mode" = gone ]; then
    grep -qs '^== 파드 cgroup: ' "$LOG_DIR/${synth}node-live-$uid-"*.txt && live_seen=yes
    k="4.node.파드-종료-뒤-cgroup-비었음"
    if [ "$live_seen" = no ]; then
      verdict "$k" "판단 필요" "UID $uid 의 파드 cgroup을 live로 본 기록이 없다. UID가 틀려도 '비었다'로 보인다"
    elif [ "$can_see" = no ]; then
      verdict "$k" "판단 필요" "다른 프로세스를 보지 못해 '0개'를 믿을 수 없다"
    elif [ "$inside" -gt 0 ] || [ "$populated" = 1 ]; then
      verdict "$k" "안 됨" "populated=${populated:-?}, 그 cgroup에 남은 시험 프로세스 ${inside}개"
    elif [ -z "$pod_dir" ] || [ "$populated" = 0 ]; then
      verdict "$k" "됨" "live로 봤던 UID $uid 의 cgroup이 ${pod_dir:+비었고(populated=0)}${pod_dir:-사라졌고}, 그 cgroup에 든 시험 프로세스가 0개다"
    else
      verdict "$k" "판단 필요" "cgroup은 남았는데 populated를 읽지 못했다"
    fi
    k="4.node.파드-종료-뒤-경계-밖-후손-0개"
    if [ "$outside" -gt 0 ]; then
      verdict "$k" "안 됨" "파드 cgroup 밖(다른 파드 UID의 cgroup 제외)에 시험 프로세스로 보이는 것이 ${outside}개(위 줄)"
    elif [ "$live_seen" = no ] || [ "$can_see" = no ]; then
      verdict "$k" "판단 필요" "live로 본 기록이 없거나 다른 프로세스를 보지 못한다"
    else
      verdict "$k" "됨" "파드 cgroup 밖(다른 파드 UID의 cgroup 제외)의 시험 프로세스 0개"
    fi
  else
    k="3.node.옛-세대-심은-것-0"
    if ! grep -q '"armed": true' "$watch_rec" 2>/dev/null; then
      verdict "$k" "판단 필요" "세대 $gen 의 watch 고정 기록이 없다(재시작 전에 watch로 그 세대의 대상을 고정해야 '0개'가 뜻이 있다)"
    elif [ "$can_see" = no ]; then
      verdict "$k" "판단 필요" "다른 프로세스를 보지 못해 '0개'를 믿을 수 없다"
    elif [ "$old_alive" -gt 0 ]; then
      verdict "$k" "안 됨" "옛 세대 $gen 에 심은 것 ${old_alive}개가 노드에 남았다"
    elif [ "$bodyinit" -ge 1 ]; then
      verdict "$k" "됨" "옛 세대 $gen 에 심은 분리 후손·첩자가 노드 어디에도 없고, 이 파드 cgroup에 본체 PID 1이 있다(새 컨테이너인지는 run.sh status의 startedAt으로 본다)"
    else
      verdict "$k" "판단 필요" "옛 세대 것은 0개지만 본체 PID 1도 보이지 않는다(파드가 떠 있는지 본다)"
    fi
  fi
}

mkdir -p "$LOG_DIR"
main 2>&1 | python3 -I "$HERE/sanitize.py" | tee "$LOG_DIR/${synth}node-$mode-$uid-$(date -u +%Y%m%dT%H%M%SZ).txt"