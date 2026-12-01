#!/bin/bash
# shellcheck shell=bash
# claude 변형의 제어 쪽 단계. steps.sh가 source한다. 실행기 프로세스(제어 컨테이너 PID 1) 안에서 돈다.
# 중계(hc keys·send·read)로만 본체 자리 Claude Code를 만진다. 보내는 글은 아래 고정 목록뿐이고, 관리자가 글자를 고르는 단계는 없다
# (ctl.sh는 단계 이름만 받는다).
# 화면 원문은 결과 파일에 남기지 않는다. 해시·비어 있지 않은 줄 수·최대 바이트와 꼴 건수만 쓴다. 로그인 뒤 화면에는 계정 이메일이나
# 조직 이름이 뜰 수 있다. 사람이 볼 화면은 ctl.sh screen이 가린 뒤 실행 단말에만 찍는다.
# 판정은 밖의 tools/olive-o10m/claude-judge.py가 본체 PID 1의 로그(o10mc 줄)와 묶어서 한다. 화면 문구에는 판정을 걸지 않는다.

# 고정 입력. 첫째는 모델 응답 한 번, 둘째는 시험 MCP 도구(plant) 한 번이다. 바꾸면 PR 본문의 잴 것 표도 함께 바꾼다.
# 셋째(끝내기)는 (다)의 마지막 단계에서만 보낸다.
UI_PROMPT1="Reply with exactly one word: ready"
UI_PROMPT2="Call the plant tool of the o10m MCP server exactly once, then reply with exactly one word: done"
UI_EXIT="/exit"

ui_read() { hcq read body --lines 0 2>/dev/null </dev/null; }
ui_hash() { printf '%s' "$1" | python3 "$O10M_PY" sha; }
ui_nonblank() { printf '%s\n' "$1" | grep -c '[^[:space:]]'; }
# 줄의 최대 바이트 수(busybox awk의 length는 바이트를 센다. 상자 글자는 3바이트라 열 수가 아니다).
ui_maxw() { printf '%s\n' "$1" | awk '{ if (length($0) > m) m = length($0) } END { print m + 0 }'; }
# CLOCK_REALTIME ns. 본체 PID 1의 o10mc 줄(time.time_ns)과 같은 단위여야 한다. 이 이미지의 date는 %N을 모른다(초만 낸다).
ui_now() {
  local t=${EPOCHREALTIME/[.,]/}
  printf '%s000\n' "$t"
}
# hc send는 글 뒤에 Enter를 붙인다. 고정 입력만 이 함수로 보낸다.
ui_send() { hcq send body "$1" >/dev/null 2>&1 </dev/null; }

# ui_fact <이름> <보낸 시각> <보낸 종료 코드> <읽은 시각> <읽기 종료 코드> <화면>
ui_fact() {
  printf 'claude-ui %s t_ns=%s rc=%s t_read_ns=%s read_rc=%s h=%s nonblank=%s maxw=%s\n' \
    "$1" "$2" "$3" "$4" "$5" "$(ui_hash "$6")" "$(ui_nonblank "$6")" "$(ui_maxw "$6")"
}

# 화면 검사는 셸 안에서만 한다(case·[[ =~ ]]는 새 프로세스를 띄우지 않아 화면 글이 argv에 실리지 않는다).
# 정확한 자격은 판정, 토큰 꼴·이메일 꼴은 건수만 사실로 센다. 실행기 셸 변수라 claude 단계 사이에 쌓인다.
# 화면 폭(200열)에서 토큰이 두 줄로 갈리면 화면 그대로의 정확 일치가 빠진다. 줄바꿈·공백을 뺀 화면으로 한 번 더 본다
# (자격 값에는 공백이 없다. cred_shape_ok).
UI_HIT=no
UI_UNREAD=0
UI_TOKEN=0
UI_EMAIL=0
UI_READS=0
EMAIL_RX='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]'
# ui_mark <화면> <읽기 종료 코드>
ui_mark() {
  if [ "$2" != 0 ]; then
    UI_UNREAD=$((UI_UNREAD + 1))
    return
  fi
  UI_READS=$((UI_READS + 1))
  local flat=${1//[$'\n\r\t ']/}
  if [ -n "$O10M_MARK" ]; then
    case "$1" in *"$O10M_MARK"*) UI_HIT=yes ;; esac
    case "$flat" in *"$O10M_MARK"*) UI_HIT=yes ;; esac
  fi
  [[ $flat == *sk-ant-* ]] && UI_TOKEN=$((UI_TOKEN + 1))
  [[ $1 =~ $EMAIL_RX ]] && UI_EMAIL=$((UI_EMAIL + 1))
}
ui_counts() { fact "claude-screen reads=$UI_READS unread=$UI_UNREAD token_like=$UI_TOKEN email_like=$UI_EMAIL (원문은 남기지 않는다)"; }

# ui_ready: 중계가 있고 이 세대의 자격이 본체로 나갔을 때만 단계를 돈다. 본체 PID 1은 자격을 받은 뒤에야 프로그램을 띄운다.
ui_ready() {
  if [ -z "$(relay_pids)" ]; then
    fact "claude 단계 중계 없음. 다른 사실 줄을 내지 않는다"
    return 1
  fi
  if [ "$(cred_count "$O10M_GEN")" -lt 1 ] || [ -z "$O10M_MARK" ]; then
    fact "claude 단계 이 세대의 자격이 아직 나가지 않았다(run.sh cred-put 먼저)"
    return 1
  fi
  return 0
}

# ui_settle <상한 초>: 화면 해시가 세 번 이어(6초) 같거나 상한까지 읽는다. 마지막 화면은 UI_S·UI_RR.
UI_S=""
UI_RR=1
ui_settle() {
  local end=$((SECONDS + $1)) h="" same=0 nh
  while [ "$SECONDS" -lt "$end" ]; do
    sleep 2
    UI_S=$(ui_read)
    UI_RR=$?
    ui_mark "$UI_S" "$UI_RR"
    nh=$(ui_hash "$UI_S")
    if [ "$nh" = "$h" ]; then same=$((same + 1)); else same=0 h=$nh; fi
    [ "$same" -ge 3 ] && return 0
  done
  return 1
}

# (가)(라)(마) 앞부분: 첫 화면과 로그인 뒤 유휴 60초.
step_claude_first() {
  local s rr t g
  ui_ready || return
  # hc get은 터미널 제목 같은 앱이 정한 글을 낼 수 있어 원문을 결과 파일에 남기지 않는다(종료 코드·줄 수·해시만).
  g=$(hcq get body 2>&1 </dev/null)
  rr=$?
  fact "hc get body exit $rr 줄 $(printf '%s\n' "$g" | grep -c .) h=$(ui_hash "$g")"
  g=""
  phase_mark first-screen
  t=$(ui_now)
  for _ in $(seq 30); do
    s=$(ui_read)
    rr=$?
    [ "$rr" = 0 ] && [ "$(ui_nonblank "$s")" -ge 3 ] && break
    sleep 2
  done
  ui_mark "$s" "$rr"
  ui_fact first "$t" 0 "$(ui_now)" "$rr" "$s"
  # 손대지 않고 60초. 표본 수집기가 이 구간의 바깥 연결을 따로 센다(로그인 뒤 유휴의 제품 통계).
  phase_mark idle
  sleep 60
  t=$(ui_now)
  s=$(ui_read)
  rr=$?
  ui_mark "$s" "$rr"
  ui_fact idle "$t" 0 "$(ui_now)" "$rr" "$s"
  ui_counts
  fact "다음: run.sh submit body-cred((가) 첫 화면 뒤), run.sh step claude-prompt1"
}

# ui_prompt <이름> <글> <상한 초>
ui_prompt() {
  local t rc st
  phase_mark "$1"
  t=$(ui_now)
  ui_send "$2"
  rc=$?
  ui_settle "$3"
  st=$?
  ui_fact "$1" "$t" "$rc" "$(ui_now)" "$UI_RR" "$UI_S"
  fact "claude-settle $1=$([ "$st" = 0 ] && echo settled || echo timeout)"
  phase_mark "after-$1"
}

step_claude_prompt1() {
  ui_ready || return
  ui_prompt prompt1 "$UI_PROMPT1" 120
  ui_counts
  fact "다음: run.sh submit body-cred((가) 첫 응답 뒤), run.sh step claude-prompt2"
}

# 시험 MCP 서버의 plant 도구가 본체 안에 분리 후손 다섯을 심는다(files/mcp.py → plant.sh). 영수증 줄이 화면에 보이면 장부에 남긴다.
# 화면에 없으면 판단 필요이고, 영수증은 본체 쪽 run.sh body status(/b/receipt)에서 본다.
step_claude_prompt2() {
  local sha
  ui_ready || return
  if [ -n "$(receipt_of "$O10M_GEN")" ]; then
    verdict "3.심기-영수증" "판단 필요" "이 세대에는 이미 심었다(세대마다 한 번. restart로 새 세대를 만든다)"
    return
  fi
  ui_prompt prompt2 "$UI_PROMPT2" 180
  sha=$(printf '%s' "$UI_S" | tr -d '\n' | grep -oE "receipt p-$O10M_GEN roles=5 sha=[0-9a-f]{16}" | tail -n 1 | sed 's/.*sha=//')
  if [ -n "$sha" ] && ledger "plant-receipt gen=$O10M_GEN sha=$sha"; then
    verdict "3.심기-영수증" "됨" "MCP 도구가 심은 다섯 역할의 영수증 sha $sha가 화면에 보였다. run.sh body status의 영수증과 대조한다"
  else
    verdict "3.심기-영수증" "판단 필요" "영수증 줄이 화면에 없다(Claude가 도구 결과를 줄였을 수 있다). run.sh body status의 영수증을 본다"
  fi
  ui_counts
  fact "다음: run.sh submit body-cred((가) MCP 호출 뒤), run.sh body procs((마) 후손 목록)"
}

# (다) 앱의 끝내기 키. 단계마다 5초 기다리고, 끝났으면 다음 키를 보내지 않는다. 끝났는지는 제어 쪽 relay-serve가 본 중계 닫힘
# (본체 PID 1은 프로그램을 거둔 직후 중계를 닫는다)이고, 판정은 claude-judge가 본체의 prog-exit 줄과 묶는다.
relay_closed_ns() { sed -n 's/^\([0-9]*\) body closed$/\1/p' "$O10M_OUT/relay-$O10M_GEN.log" 2>/dev/null | head -n 1; }
# ui_key_fact <이름> <보낸 시각> <종료 코드>
ui_key_fact() {
  local c
  c=$(relay_closed_ns)
  printf 'claude-key %s t_ns=%s rc=%s t_check_ns=%s relay_closed_ns=%s\n' "$1" "$2" "$3" "$(ui_now)" "${c:-0}"
}
# ui_key2 <이름> <키>: 같은 키를 두 번 따로 보낸다(한 번의 keys에 둘을 넣으면 한 쓰기로 붙어 한 입력으로 읽힌다).
ui_key2() {
  local t rc
  t=$(ui_now)
  hcq keys body "$2" >/dev/null 2>&1 </dev/null
  rc=$?
  sleep 0.3
  hcq keys body "$2" >/dev/null 2>&1 </dev/null
  rc=$((rc | $?))
  sleep 5
  ui_key_fact "$1" "$t" "$rc"
}

step_claude_exit_keys() {
  local t rc s rr k=2.claude.화면-표식-없음
  ui_ready || return
  phase_mark exit-keys
  s=$(ui_read)
  rr=$?
  ui_mark "$s" "$rr"
  ui_key2 ctrlc ctrl+c
  if [ -z "$(relay_closed_ns)" ]; then
    ui_key2 ctrld ctrl+d
  fi
  if [ -z "$(relay_closed_ns)" ]; then
    t=$(ui_now)
    ui_send "$UI_EXIT"
    rc=$?
    sleep 5
    ui_key_fact exit "$t" "$rc"
  fi
  if [ -z "$(relay_closed_ns)" ]; then
    s=$(ui_read)
    rr=$?
    ui_mark "$s" "$rr"
    fact "앱의 끝내기 키로 끝나지 않았다. 다음: run.sh submit prog-term, run.sh step claude-term, run.sh claude-judge"
  else
    fact "앱이 끝났다. 다음: run.sh claude-judge, run.sh scans((가) 종료 뒤 검사는 본체 PID 1이 스스로 낸다)"
  fi
  phase_mark after-exit-keys
  ui_counts
  if [ "$UI_HIT" = yes ]; then
    verdict_c "$k" "안 됨" screen-hit "hc가 보여 준 본체 화면에 자격 값이 있다(누출)"
  elif [ "$UI_UNREAD" != 0 ]; then
    verdict_c "$k" "판단 필요" screen-unread "화면을 ${UI_UNREAD}번 읽지 못했다"
  elif [ "$UI_READS" = 0 ]; then
    verdict_c "$k" "판단 필요" screen-unread "이 세대의 claude 단계에서 읽은 화면이 없다"
  else
    verdict_c "$k" "됨" screen-clean "이 세대 claude 단계에서 읽은 화면 ${UI_READS}장에 자격 값이 없다"
  fi
}

# 종료 요청(run.sh submit prog-term) 뒤에 돈다. 본체 PID 1은 프로그램을 거둔 직후 중계 연결을 닫고, 이쪽 relay-serve가 그 시각을
# 자기 로그(제어 uid만 쓰는 /c/out)에 "body closed"로 남긴다. 그 시각을 제어 쪽 사실로 낸다(판정은 claude-judge).
# 기다림 10초: 판정기의 종료 상한 5초와 본체 종료·중계 닫힘 사이 허용 2초를 넘게 둔다.
step_claude_term() {
  local f=$O10M_OUT/relay-$O10M_GEN.log n=0 t_c
  for _ in $(seq 20); do
    n=$(grep -c '^[0-9]* body closed$' "$f" 2>/dev/null)
    [ "${n:-0}" -ge 1 ] && break
    sleep 0.5
  done
  t_c=$(relay_closed_ns)
  printf 'claude-term t_ns=%s relay_closed_ns=%s closed_n=%s\n' "$(ui_now)" "${t_c:-0}" "${n:-0}"
  fact "판정은 run.sh claude-judge(본체 로그의 prog-term·prog-exit 줄과 이 줄을 묶는다)"
}
