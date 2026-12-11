#!/usr/bin/env bash
# 하드웨어 감시(install.sh --watchdog, verify.sh check_hw_watchdog)의 시험. ci가 부른다. root·실제 감시 장치 없이 돈다.
# systemctl·busctl은 가짜이고 감시 장치 sysfs와 ACPI 표는 임시 파일이다. 가짜 systemctl enable --now가 드라이버가 올라온 것처럼
# identity를 쓰고, 가짜 busctl set-property가 PID1이 장치를 연 것처럼 state·timeout을 쓴다.
# 실제 장치가 켜지는지는 사람이 sudo로 설치할 때 install.sh의 마지막 확인과 verify가 본다.
# 실행 틀은 시험마다 서브셸에서 값을 바꿔 서로 섞이지 않게 한다. 바깥으로 새지 않는 것이 의도다.
# shellcheck disable=SC2030,SC2031,SC2034
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ME="$(id -u):$(id -g)"

# --------------------------------------------------------------------------- 가짜 명령
# 상태는 STUB_STATE 아래 파일이다. enabled: is-enabled 답, identity: 올라올 드라이버 이름,
# no_device: enable --now가 장치를 만들지 않음, enable_fail: enable --now 실패.
STUB="$TMP/stub"
mkdir -p "$STUB"
cat >"$STUB/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >>"$STUB_LOG"
case "$1" in
  is-enabled) cat "$STUB_STATE/enabled"; [ "$(cat "$STUB_STATE/enabled")" = enabled ] ;;
  daemon-reload) ;;
  enable)
    [ ! -e "$STUB_STATE/enable_fail" ] || exit 1
    if [ ! -e "$STUB_STATE/no_device" ]; then
      mkdir -p "$STUB_SYSFS"
      cat "$STUB_STATE/identity" >"$STUB_SYSFS/identity"
      echo inactive >"$STUB_SYSFS/state"
    fi
    ;;
  *) exit 9 ;;
esac
EOF
# PID1은 장치를 열지 못해도 set-property에 성공을 돌려준다(systemd 259 manager_override_watchdog가 watchdog_setup의 실패를 버린다).
cat >"$STUB/busctl" <<'EOF'
#!/usr/bin/env bash
echo "busctl $*" >>"$STUB_LOG"
[ "$1" = set-property ] || exit 9
if [ -e "$STUB_SYSFS/identity" ]; then
  echo active >"$STUB_SYSFS/state"
  echo $(($7 / 1000000)) >"$STUB_SYSFS/timeout"
fi
EOF
chmod +x "$STUB"/*

new_case() {
  local d="$TMP/$1"
  mkdir -p "$d/state" "$d/acpi"
  : >"$d/log"
  echo enabled >"$d/state/enabled"
  echo wdat_wdt >"$d/state/identity"
  : >"$d/acpi/WDAT"
  printf '%s' "$d"
}

set_paths() {
  local d="$1"
  WATCHDOG_UNIT_DIR="$d/units"
  WATCHDOG_CONF_DIR="$d/conf"
  WATCHDOG_ACPI_TABLE="$d/acpi/WDAT"
  WATCHDOG_SYSFS="$d/sysfs"
  WATCHDOG_FILE_OWNER="$ME"
  TMPD="$d/tmpd"
  mkdir -p "$TMPD"
}

run_install() {
  local d="$1" cluster="${2:-prod}" rc=0
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log" STUB_SYSFS="$d/sysfs"
    # shellcheck source=../host/install.sh
    . "$ROOT/host/install.sh"
    load_cluster "$cluster"
    set_paths "$d"
    [ -z "${SEC:-}" ] || WATCHDOG_SEC="$SEC"
    hw_watchdog
  ) >"$d/out" 2>&1 || rc=$?
  echo "$rc" >"$d/rc"
}

run_verify() {
  local d="$1" cluster="${2:-prod}" rc=0
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log" STUB_SYSFS="$d/sysfs"
    # shellcheck source=../host/verify.sh
    . "$ROOT/host/verify.sh"
    load_cluster "$cluster"
    set_paths "$d"
    check_hw_watchdog
    finish
  ) >"$d/out" 2>&1 || rc=$?
  echo "$rc" >"$d/rc"
}

expect() {
  local desc="$1" d="$2" c bad=""
  shift 2
  for c in "$@"; do
    case "$c" in
      rc:*) [ "$(cat "$d/rc")" = "${c#rc:}" ] || bad+=" 종료 $(cat "$d/rc")(기대 ${c#rc:})" ;;
      out:*) grep -qF -- "${c#out:}" "$d/out" || bad+=" 출력에 없음: ${c#out:}" ;;
      '!out:'*) if grep -qF -- "${c#!out:}" "$d/out"; then bad+=" 출력에 있음: ${c#!out:}"; fi ;;
      log:*) grep -qF -- "${c#log:}" "$d/log" || bad+=" 호출 없음: ${c#log:}" ;;
      '!log:'*) if grep -qF -- "${c#!log:}" "$d/log"; then bad+=" 호출 있음: ${c#!log:}"; fi ;;
      *) bad+=" 모르는 조건: ${c}" ;;
    esac
  done
  if [ -z "$bad" ]; then pass "$desc"; else fail "${desc}:${bad} / $(cat "$d/out")"; fi
}

# 멈춘 경우 아무것도 깔리지 않았는지.
no_files() {
  local desc="$1" d="$2"
  if [ ! -e "$d/units" ] && [ ! -e "$d/conf" ]; then pass "$desc"; else fail "${desc}: 파일이 깔렸다"; fi
}

# ------------------------------------------------------------------------------ install
D="$(new_case first)"
run_install "$D"
expect "설치: 통과, 드라이버 유닛을 켜고 PID1에 300초를 건다" "$D" rc:0 "log:systemctl daemon-reload" \
  "log:systemctl enable --now homelab-watchdog.service" \
  "log:busctl set-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager RuntimeWatchdogUSec t 300000000" \
  "out:하드웨어 감시 켬"
if cmp -s "$ROOT/host/watchdog/homelab-watchdog.service" "$D/units/homelab-watchdog.service" \
  && cmp -s "$ROOT/host/watchdog/10-homelab-watchdog.conf" "$D/conf/10-homelab-watchdog.conf"; then
  pass "설치: 파일이 Git과 같다"
else
  fail "설치: 파일이 Git과 다르다"
fi
if [ "$(stat -c %a "$D/units/homelab-watchdog.service")" = 644 ] && [ "$(stat -c %a "$D/conf/10-homelab-watchdog.conf")" = 644 ]; then
  pass "설치: 모드 0644"
else
  fail "설치 모드: $(stat -c '%n %a' "$D/units/homelab-watchdog.service" "$D/conf/10-homelab-watchdog.conf")"
fi
run_verify "$D"
expect "verify: 설치 뒤 통과" "$D" rc:0 "out:homelab-watchdog.service enabled" "out:감시 장치 wdat_wdt 켜짐(300초)" "!out:FAIL"
: >"$D/log"
run_install "$D"
expect "설치: 다시 돌려도 통과" "$D" rc:0 "out:하드웨어 감시 켬"

D="$(new_case vm)"
run_install "$D" vm
expect "설치(VM): 건너뛰고 아무것도 부르지 않는다" "$D" rc:0 "out:HW_WATCHDOG=false라 건너뛴다" "!log:systemctl" "!log:busctl"
no_files "설치(VM): 파일이 없다" "$D"
run_verify "$D" vm
expect "verify(VM): 통과" "$D" rc:0 "out:HW_WATCHDOG=false" "!log:is-enabled"

D="$(new_case noacpi)"
rm "$D/acpi/WDAT"
run_install "$D"
expect "설치: ACPI WDAT 표가 없으면 아무것도 바꾸지 않고 멈춘다" "$D" rc:1 "out:ACPI WDAT 표" "!log:systemctl" "!log:busctl"
no_files "설치: 표가 없으면 파일이 없다" "$D"

D="$(new_case pair)"
SEC=60 run_install "$D"
expect "설치: 설정 파일의 초가 lib.sh 값과 다르면 멈춘다" "$D" rc:1 "out:RuntimeWatchdogSec=60s 줄이 없다" "!log:systemctl"
no_files "설치: 짝이 어긋나면 파일이 없다" "$D"

D="$(new_case enablefail)"
touch "$D/state/enable_fail"
run_install "$D"
expect "설치: 드라이버 유닛을 못 켜면 멈춘다" "$D" rc:1 "out:homelab-watchdog.service를 켜지 못했다" "!log:busctl"

D="$(new_case nodevice)"
touch "$D/state/no_device"
run_install "$D"
expect "설치: 장치가 안 생기면 멈춘다" "$D" rc:1 "out:감시 장치 드라이버가 다르다: 없음" "out:감시 장치가 켜져 있지 않다(state: 없음)"

D="$(new_case otherdrv)"
echo iTCO_wdt >"$D/state/identity"
run_install "$D"
expect "설치: 다른 드라이버가 0번이면 멈춘다" "$D" rc:1 "out:감시 장치 드라이버가 다르다: iTCO_wdt(기대 wdat_wdt"

# ------------------------------------------------------------------------------- verify
installed() {
  local d
  d="$(new_case "$1")"
  run_install "$d"
  printf '%s' "$d"
}

D="$(installed v-disabled)"
echo disabled >"$D/state/enabled"
run_verify "$D"
expect "verify: 유닛이 꺼져 있으면 실패" "$D" rc:1 "out:homelab-watchdog.service가 enabled가 아니다(disabled"

D="$(installed v-conf)"
printf '# 손으로 고침\n' >>"$D/conf/10-homelab-watchdog.conf"
run_verify "$D"
expect "verify: 설정 파일이 Git과 다르면 실패" "$D" rc:1 "out:10-homelab-watchdog.conf가 없거나"

D="$(installed v-unit)"
rm "$D/units/homelab-watchdog.service"
run_verify "$D"
expect "verify: 유닛 파일이 없으면 실패" "$D" rc:1 "out:homelab-watchdog.service가 없거나"

D="$(installed v-inactive)"
echo inactive >"$D/sysfs/state"
run_verify "$D"
expect "verify: 장치가 꺼져 있으면 실패" "$D" rc:1 "out:감시 장치가 켜져 있지 않다(state: inactive)"

D="$(installed v-timeout)"
echo 60 >"$D/sysfs/timeout"
run_verify "$D"
expect "verify: 장치 시간이 다르면 실패" "$D" rc:1 "out:감시 장치 시간이 다르다: 60(기대 300초)"

printf 'host-watchdog: '
if [ "$FAILS" -eq 0 ]; then
  echo "${CASES}건 통과"
else
  echo "${FAILS}/${CASES}건 실패" >&2
  exit 1
fi
