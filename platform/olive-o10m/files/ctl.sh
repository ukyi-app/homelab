#!/bin/bash
# 관리자가 kubectl exec로 제어 컨테이너에서 부르는 창구. 단계 이름을 실행기의 FIFO에 쓰고, 끝나기를 기다려 결과를 찍는다.
# 쓰는 법: ctl.sh list | ctl.sh <단계> [기다릴 초] | ctl.sh show <단계> | ctl.sh show-req <요청 ID> | ctl.sh gate
#          ctl.sh cred-put(표준 입력의 자격을 실행기에 넘긴다) | ctl.sh screen(가린 화면을 이 단말에만)
# hc를 직접 부르지 않는다. hc는 실행기만 쥔다.
# gate는 실행기가 단계를 받지 않을 때 세대·허가·장부를 읽기만 한다. 제어 컨테이너가 떠 있어야 exec가 된다.
# 규칙 누락 변형의 CrashLoopBackOff처럼 컨테이너가 멈춰 있으면 gate도 못 부른다. 그때는 control 로그(문지기 줄)를 본다.
# shellcheck source=lib.sh
. /opt/o10m/lib.sh

show() { python3 "$O10M_PY" sanitize <"$O10M_OUT/$1.txt"; }
known() { grep -qxF -- "$1" "$O10M_CTL/steps" 2>/dev/null; }
# alive <pid>: yes | no | denied. kill -0의 실패를 없음(ESRCH)과 그 밖(권한 거부 등)으로 나눈다. 이 노드에서 exec로 들어온
# 이 셸과 원래 프로세스는 AppArmor 라벨이 달라 신호가 막힐 수 있다. 막히면 /proc/<pid>가 있는지만 본다.
alive() {
  local e
  if e=$(kill -0 "$1" 2>&1); then
    echo yes
    return
  fi
  case "$e" in
    *"No such process"*) echo no ;;
    *) if [ -d "/proc/$1" ]; then echo denied; else echo no; fi ;;
  esac
}

step=${1:-list}
case "$step" in
  cred-put)
    # 값은 표준 입력으로만 받는다. 이 셸은 값을 읽지 않고 제출자로 바뀐다(exec). 값은 argv·환경·파일에 두지 않는다.
    exec python3 -I "$O10M_PY" cred-put
    ;;
  screen)
    # 사람이 볼 화면. 파일에 쓰지 않고 이 exec의 표준 출력으로만 낸다. 토큰 꼴·이메일 꼴은 sanitize가 가린다.
    # 자격 검사 요청(submit cred) 중에는 부르지 않는다(검사 순간 살아 있는 exec 프로세스는 읽지 못한 대상이 된다).
    hc_env
    hcq read body --lines 0 2>/dev/null </dev/null | python3 -I "$O10M_PY" sanitize
    exit 0
    ;;
  list)
    cat "$O10M_CTL/steps"
    echo "(자격 검사는 단계가 아니다: kubectl exec … python3 /opt/o10m/o10m.py submit cred, 회수는 run.sh result)"
    exit 0
    ;;
  show-req)
    # 요청 결과 파일(근거 글 전체). 로그의 판정 줄 why= 값은 이 파일의 그 줄 sha다. 검사가 끝난 뒤에만 부른다.
    if ! [[ ${2:-} =~ ^[0-9a-f]{12}$ ]] || [ ! -e "$O10M_OUT/req-$2.txt" ]; then
      echo "모르는 요청: ${2:-}" >&2
      exit 2
    fi
    show "req-$2"
    exit 0
    ;;
  show)
    if ! known "${2:-}"; then
      echo "모르는 단계: ${2:-}" >&2
      exit 2
    fi
    show "$2"
    exit 0
    ;;
  gate)
    {
      echo "== 세대 기록"
      cat /c/boot/history
      echo "== 장부 끝"
      tail -n 30 "$O10M_LEDGER"
    } 2>&1 | python3 "$O10M_PY" sanitize
    exit 0
    ;;
esac
limit=${2:-240}

if [ "$step" = cred ]; then
  echo "cred는 요청 통로로만 받는다: run.sh submit cred → run.sh result <요청 ID>" >&2
  exit 2
fi
if ! known "$step"; then
  echo "모르는 단계다. ctl.sh list로 목록을 본다." >&2
  exit 2
fi
pid=$(cat "$O10M_CTL/executor.pid" 2>/dev/null)
case "$([ -n "$pid" ] && alive "$pid")" in
  yes) ;;
  denied) echo "실행기(pid $pid)에 신호 0이 거부됐다(권한). /proc/$pid가 있어 계속한다." >&2 ;;
  *)
    echo "실행기가 떠 있지 않다." >&2
    exit 3
    ;;
esac
if [ -s "$O10M_CTL/busy" ]; then
  echo "다른 단계가 도는 중이다: $(head -n 1 "$O10M_CTL/busy" | tr -cd 'a-z0-9-'). 한 번에 하나만 돌린다." >&2
  exit 4
fi

rm -f "$O10M_OUT/$step.done"
# 실행기가 FIFO를 읽고 있지 않으면 쓰기가 멈추므로 시간 상한을 둔다. 작은따옴표 안의 $1·$2는 안쪽 bash가 푼다.
# shellcheck disable=SC2016
if ! timeout 5 bash -c 'printf "%s\n" "$1" >"$2"' _ "$step" "$O10M_CTL/in"; then
  echo "실행기가 단계를 받지 않는다." >&2
  exit 3
fi

waited=0
while [ ! -e "$O10M_OUT/$step.done" ]; do
  sleep 1
  waited=$((waited + 1))
  # 전체 재시작·실행기 종료 단계는 끝 표시를 남기지 못한다. 실행기가 사라지면 지금까지의 결과를 찍고 끝난다.
  if [ "$(alive "$pid")" = no ]; then
    echo "실행기(pid $pid)가 끝났다. 지금까지의 결과:" >&2
    show "$step"
    exit 6
  fi
  if [ "$waited" -ge "$limit" ]; then
    echo "시간 초과(${limit}초). 지금까지의 결과:" >&2
    show "$step"
    exit 5
  fi
done
show "$step"