#!/usr/bin/env bash
# host/install.sh --bulk-ssd·--front-raw와 verify.sh check_bulk_ssd·check_front_raw의 시험(삭제 원장 SSD, 현관 원문 두 폴더). ci가 부른다.
# root·실제 디스크·마운트 없이 돈다. 가짜 blkid·findmnt·mount·lsblk·systemctl·install·sudo와 임시 디렉터리
# (가짜 fstab, 가짜 마운트 지점)를 쓴다. "마운트됨"은 가짜 findmnt가 상태 파일을 보고 답하는 것이다.
# 실제 장치·fstab·systemd 마운트는 사람이 병합 뒤 sudo host/install.sh --cluster prod --bulk-ssd로 본다.
#   fstab: 없으면 한 줄 더하고 백업, 같은 줄이면 그대로(중복 없음), 같은 지점·같은 라벨의 다른 줄·중복이면 멈춤.
#   장치: 라벨 장치가 정확히 하나이고 ext4, 다른 곳에 마운트돼 있지 않아야 한다. 포맷 명령은 코드에 없다.
#   마운트: findmnt --mountpoint의 원본이 그 장치이고 ext4·rw일 때만 원장 디렉터리를 만든다. 아니면 아무것도 만들지 않는다.
#   마운트 전 루트 쪽 마운트 지점이 비어 있지 않으면 멈춘다.
#   원장: 비었으면 빈 deletions.jsonl과 계약 v1 표식을 0600으로 만든다. 둘 다 있으면 그대로(내용·generation 유지).
#   비어 있지 않은데 하나라도 없으면 멈추고 만들지 않는다. 소유·모드·표식 형식(달력 밖 시각 포함)이 다르면 고치지 않고 멈춘다.
#   첫 초기화 쓰기는 O_EXCL이라, 빈 디렉터리를 본 뒤 두 파일 자리에 링크(FIFO·끊긴 링크·일반 파일로 가는)가 생기면 열지도 쓰지도 않고 멈춘다.
#   값: BULK_SSD_LABEL·BULK_MOUNT가 빈 클러스터는 건너뛴다. 하나만 채우거나 형식이 틀리면 load_cluster가 멈춘다.
#   원문 폴더: SSD 마운트·fstab이 --bulk-ssd 상태일 때만 주 폴더(루트 디스크)·사본 폴더(SSD)를 0700으로 만들고, 비었으면 역할별 표식을
#   0600으로 쓴다. 있으면 내용 그대로. 두 폴더가 같은 장치, 표식 없는 비지 않은 폴더, 모드·역할 다름은 고치지 않고 멈춘다.
#   장치 번호는 path_dev를 바꿔 흉내 낸다(임시 디렉터리는 한 파일시스템에 있다).
# 실행 틀(run_install·run_verify)은 시험마다 서브셸에서 값을 바꿔 서로 섞이지 않게 한다. 바깥으로 새지 않는 것이 의도다.
# verify.sh가 source되며 정의하는 FAILS도 그 서브셸 안의 것이라 이 파일의 FAILS와 별개다.
# shellcheck disable=SC2030,SC2031
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ME="$(id -u):$(id -g)"
DEV=/dev/fake-nvme1n1p1
FAKE_UUID=00000000-0000-4000-8000-000000000000

# ------------------------------------------------------------------------------ 가짜 명령
# 상태는 STUB_STATE 아래 파일이다.
#   devices: 라벨 장치 목록(줄마다 하나), fstype: blkid TYPE, mounted: 마운트 지점의 findmnt 줄(원본 형식 옵션 라벨),
#   mountpoint: 마운트 지점 경로, elsewhere: 같은 장치의 다른 마운트 지점, mount_result: mount 뒤 mounted에 쓸 줄,
#   mount_fail: 있으면 mount 실패, labels: lsblk 라벨 목록
STUB="$TMP/stub"
mkdir -p "$STUB"
cat >"$STUB/blkid" <<'EOF'
#!/usr/bin/env bash
echo "blkid $*" >>"$STUB_LOG"
case " $* " in
  *" -t "*) [ -s "$STUB_STATE/devices" ] || exit 2; cat "$STUB_STATE/devices" ;;
  *" -s TYPE "*) cat "$STUB_STATE/fstype" ;;
  *" -s UUID "*) echo "$FAKE_UUID" ;;
  *) exit 9 ;;
esac
EOF
cat >"$STUB/findmnt" <<'EOF'
#!/usr/bin/env bash
mp="" src=""
while [ "$#" -gt 0 ]; do
  case "$1" in --mountpoint) mp="$2"; shift 2 ;; --source) src="$2"; shift 2 ;; *) shift ;; esac
done
if [ -n "$mp" ]; then
  [ "$mp" = "$(cat "$STUB_STATE/mountpoint")" ] && [ -s "$STUB_STATE/mounted" ] || exit 1
  cat "$STUB_STATE/mounted"
elif [ -n "$src" ]; then
  out=""
  if [ -s "$STUB_STATE/mounted" ] && [ "$(cut -d ' ' -f 1 "$STUB_STATE/mounted" | head -n 1)" = "$src" ]; then
    out="$(cat "$STUB_STATE/mountpoint")"
  fi
  if [ -s "$STUB_STATE/elsewhere" ]; then out="${out:+$out$'\n'}$(cat "$STUB_STATE/elsewhere")"; fi
  [ -n "$out" ] || exit 1
  printf '%s\n' "$out"
else
  exit 9
fi
EOF
cat >"$STUB/mount" <<'EOF'
#!/usr/bin/env bash
echo "mount $*" >>"$STUB_LOG"
[ ! -e "$STUB_STATE/mount_fail" ] || exit 32
cp "$STUB_STATE/mount_result" "$STUB_STATE/mounted"
EOF
cat >"$STUB/lsblk" <<'EOF'
#!/usr/bin/env bash
cat "$STUB_STATE/labels"
EOF
cat >"$STUB/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >>"$STUB_LOG"
EOF
# -o·-g를 빼고 진짜 install을 부른다(root가 아니어도 돌게). 소유 판정은 시험이 LEDGER_*OWNER를 자기 uid로 바꿔 본다.
cat >"$STUB/install" <<'EOF'
#!/usr/bin/env bash
args=()
while [ "$#" -gt 0 ]; do case "$1" in -o | -g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
PATH="${PATH#*:}" exec install "${args[@]}"
EOF
# STUB_NO_SUDO면 자격 없음(sudo -n 실패). 아니면 -n을 빼고 그대로 부른다.
cat >"$STUB/sudo" <<'EOF'
#!/usr/bin/env bash
[ -z "${STUB_NO_SUDO:-}" ] || exit 1
[ "${1:-}" != -n ] || shift
exec "$@"
EOF
chmod +x "$STUB"/*

# host/ 사본: 값 형식 시험용 클러스터 파일을 더한다.
# 원문 경로는 비운다. 경로가 있으면 bulk 마운트를 요구해(아래 t-raw-nobulk) bulk가 빈 사례가 다른 이유로 멈춘다.
cp -R "$ROOT/host" "$TMP/host"
mkenv() { sed -e "s|^BULK_SSD_LABEL=.*|BULK_SSD_LABEL=\"$2\"|" -e "s|^BULK_MOUNT=.*|BULK_MOUNT=\"$3\"|" \
  -e 's|^FRONT_RAW_HOST_DIR=.*|FRONT_RAW_HOST_DIR=""|' "$ROOT/host/clusters/prod.env" >"$TMP/host/clusters/$1.env"; }
mkenv t-empty "" ""
mkenv t-label-only bulk-ssd ""
mkenv t-root bulk-ssd /
mkenv t-dotdot bulk-ssd /mnt/../etc
mkenv t-space "bulk ssd" /mnt/bulk
mkenv t-long "abcdefghijklmnopq" /mnt/bulk
# 원문 폴더 값. 경로는 실행 틀이 임시 디렉터리로 바꾼다. 값 형식 시험은 그대로 쓴다.
mkraw() { sed -e "s|^FRONT_RAW_HOST_DIR=.*|FRONT_RAW_HOST_DIR=\"$3\"|" "$TMP/host/clusters/$2.env" >"$TMP/host/clusters/$1.env"; }
mkraw t-raw prod /var/lib/homelab-bot/front-raw
mkraw t-raw-empty prod ""
mkraw t-raw-under prod /mnt/bulk/front-raw
mkraw t-raw-nobulk t-empty /var/lib/homelab-bot/front-raw
mkraw t-raw-short prod /front-raw

# ------------------------------------------------------------------------------ 실행 틀
# new_case <이름>: 새 가짜 루트. 장치 1개(ext4), 미마운트, 빈 마운트 지점, 기존 fstab 두 줄(끝 개행 없음).
new_case() {
  D="$TMP/$1"
  mkdir -p "$D/state" "$D/mnt/bulk" "$D/tmpd"
  : >"$D/log"
  printf '%s\n' "$DEV" >"$D/state/devices"
  echo ext4 >"$D/state/fstype"
  printf '%s\n' "$D/mnt/bulk" >"$D/state/mountpoint"
  printf '%s ext4 rw,nosuid,nodev,noexec,relatime bulk-ssd\n' "$DEV" >"$D/state/mount_result"
  printf 'bulk-ssd\n' >"$D/state/labels"
  echo 3f2a8c1e-5b7d-4e9a-8c0f-1a2b3c4d5e6f >"$D/uuid"
  printf '/dev/mapper/vg-root / ext4 defaults 0 1\n/boot/efi vfat umask=0077 0 1' >"$D/fstab"
}

want_line() { printf 'LABEL=bulk-ssd %s ext4 defaults,nodev,nosuid,noexec,nofail,x-systemd.device-timeout=10s 0 2' "$1/mnt/bulk"; }

# mounted_now <케이스 디렉터리>: install 없이 이미 마운트된 상태로 둔다.
mounted_now() { cp "$1/state/mount_result" "$1/state/mounted"; }

# ledger_dirs <케이스 디렉터리>: 원장 디렉터리를 계약 모드로 미리 만든다(기존 원장 시험용).
ledger_dirs() { mkdir -p "$1/mnt/bulk/homelab-bot/deletion-ledger"; chmod 0755 "$1/mnt/bulk/homelab-bot"; chmod 0750 "$1/mnt/bulk/homelab-bot/deletion-ledger"; }
LD() { printf '%s/mnt/bulk/homelab-bot/deletion-ledger' "$1"; }

# run_install <케이스 디렉터리> [클러스터]: install.sh를 source해 bulk_ssd만 부른다. 출력은 $D/out, 종료 코드는 $D/rc.
# LEDGER_BEFORE에 명령(함수 이름과 인자)을 주면 source 뒤 bulk_ssd 전에 그 서브셸 안에서 부른다(설치기 함수를 감싸는 시험용).
run_install() {
  local d="$1" cluster="${2:-prod}" rc=0
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log" FAKE_UUID
    # shellcheck source=../host/install.sh
    . "$TMP/host/install.sh"
    load_cluster "$cluster"
    if [ -n "$BULK_MOUNT" ]; then BULK_MOUNT="$d/mnt/bulk"; fi
    FSTAB="$d/fstab" TMPD="$d/tmpd" UUID_SRC="$d/uuid" LEDGER_OWNER="$ME" LEDGER_PARENT_OWNER="$ME"
    ${LEDGER_BEFORE:-:}
    bulk_ssd
  ) >"$d/out" 2>&1 || rc=$?
  echo "$rc" >"$d/rc"
}

# expect <설명> <케이스 디렉터리> <조건...>
#   rc:<n>, out:<글자>, !out:<글자>, log:<글자>, !log:<글자>, nodir(원장 상위 디렉터리 없음),
#   fstab=<파일>(fstab이 그 파일과 같음), backups:<n>(fstab 백업 수), want:<n>(기대 줄 수)
expect() {
  local desc="$1" d="$2" c bad="" got
  shift 2
  for c in "$@"; do
    case "$c" in
      rc:*) [ "$(cat "$d/rc")" = "${c#rc:}" ] || bad+=" 종료 $(cat "$d/rc")(기대 ${c#rc:})" ;;
      out:*) grep -qF -- "${c#out:}" "$d/out" || bad+=" 출력에 '${c#out:}' 없음" ;;
      '!out:'*) if grep -qF -- "${c#!out:}" "$d/out"; then bad+=" 출력에 '${c#!out:}' 있음"; fi ;;
      log:*) grep -qF -- "${c#log:}" "$d/log" || bad+=" 로그에 '${c#log:}' 없음" ;;
      '!log:'*) if grep -qF -- "${c#!log:}" "$d/log"; then bad+=" 로그에 '${c#!log:}' 있음"; fi ;;
      nodir) if [ -e "$d/mnt/bulk/homelab-bot" ]; then bad+=" 원장 디렉터리가 생겼다"; fi ;;
      fstab=*) cmp -s "$d/fstab" "${c#fstab=}" || bad+=" fstab이 바뀌었다" ;;
      backups:*)
        got="$(find "$d" -maxdepth 1 -name 'fstab.pre-host-install.*' | grep -c . || true)"
        [ "$got" = "${c#backups:}" ] || bad+=" 백업 ${got}개(기대 ${c#backups:})" ;;
      want:*)
        got="$(grep -cxF -- "$(want_line "$d")" "$d/fstab" || true)"
        [ "$got" = "${c#want:}" ] || bad+=" 기대 줄 ${got}개(기대 ${c#want:})" ;;
      *) bad+=" 모르는 조건 ${c}" ;;
    esac
  done
  if [ -z "$bad" ]; then pass "$desc"; else fail "${desc}:${bad}"$'\n'"$(cat "$d/out")"; fi
}

mode_of() { stat -c '%a' -- "$1"; }

# ------------------------------------------------------------------------------ 첫 실행·재실행
new_case first
cp "$D/fstab" "$D/fstab.orig"
run_install "$D"
expect "첫 실행: fstab 한 줄 더함(백업 1), daemon-reload 뒤 mount, 장치·UUID 출력" "$D" rc:0 want:1 backups:1 \
  "log:systemctl daemon-reload" "log:mount -- $D/mnt/bulk" "out:장치 ${DEV}, ext4, UUID ${FAKE_UUID}" "out:첫 초기화"
if [ "$(head -n 2 "$D/fstab")" = "$(cat "$D/fstab.orig")" ] && [ "$(tail -n 1 "$D/fstab")" = "$(want_line "$D")" ] \
  && [ "$(wc -l <"$D/fstab")" -eq 3 ]; then
  pass "첫 실행: 기존 줄 그대로, 끝 개행 없던 마지막 줄에 붙지 않고 새 줄로 더함"
else
  fail "첫 실행 fstab 모양:"$'\n'"$(cat "$D/fstab")"
fi
L="$(LD "$D")"
if [ "$(mode_of "$D/mnt/bulk/homelab-bot")" = 755 ] && [ "$(mode_of "$L")" = 750 ] \
  && [ "$(mode_of "$L/deletions.jsonl")" = 600 ] && [ "$(mode_of "$L/ledger.json")" = 600 ] && [ ! -s "$L/deletions.jsonl" ]; then
  pass "첫 실행: 상위 0755, 원장 디렉터리 0750, 빈 deletions.jsonl·ledger.json 0600"
else
  fail "첫 실행 모드: $(stat -c '%n %a %s' "$D/mnt/bulk/homelab-bot" "$L" "$L"/* 2>&1)"
fi
MARK="$(cat "$L/ledger.json"; printf .)"
if [[ "$MARK" =~ ^\{\"format\":\"homelab-bot-deletion-ledger\",\"version\":1,\"generation\":\"3f2a8c1e-5b7d-4e9a-8c0f-1a2b3c4d5e6f\",\"initializedAt\":\"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\"\}$'\n'\.$ ]]; then
  pass "첫 실행: 표식이 계약 v1의 정확한 한 줄 + 개행(generation은 UUID 원천)"
else
  fail "첫 실행 표식: ${MARK}"
fi
cp "$L/ledger.json" "$D/marker.first"
cp "$D/fstab" "$D/fstab.after1"

: >"$D/log"
run_install "$D"
expect "재실행: fstab 그대로(줄 1개, 백업 늘지 않음), mount 다시 안 부름, 원장 그대로" "$D" rc:0 want:1 backups:1 \
  "fstab=$D/fstab.after1" "!log:mount --" "out:이미 있다" "out:이미 마운트돼 있다" "out:원장이 이미 있다" "!out:첫 초기화"
if cmp -s "$L/ledger.json" "$D/marker.first"; then pass "재실행: 표식(generation) 그대로"; else fail "재실행: 표식이 바뀌었다"; fi

printf '{"memoryId":"m-1","createdAt":"2026-11-02T00:00:00Z","deletedAt":"2026-11-02T00:01:00Z"}\n' >>"$L/deletions.jsonl"
cp "$L/deletions.jsonl" "$D/jsonl.before"
run_install "$D"
expect "기록이 있는 원장 재실행: 통과" "$D" rc:0 "out:원장이 이미 있다"
if cmp -s "$L/deletions.jsonl" "$D/jsonl.before" && cmp -s "$L/ledger.json" "$D/marker.first"; then
  pass "기록이 있는 원장 재실행: 원장·표식을 덮지 않음"
else
  fail "기록이 있는 원장 재실행: 원장이나 표식이 바뀌었다"
fi

touch "$L/notes.txt"
chmod 0600 "$L/notes.txt"
run_install "$D"
expect "계약 밖 항목이 있어도 두 파일이 맞으면 통과하고 알린다" "$D" rc:0 "out:계약 밖 항목이 있다" "out:notes.txt"
FIRST="$D"

# ------------------------------------------------------------------------------ 건너뜀·값 형식
new_case empty
cp "$D/fstab" "$D/fstab.orig"
run_install "$D" t-empty
expect "빈 값: 건너뜀, blkid·mount 없음, fstab 그대로" "$D" rc:0 "out:건너뛴다" "!log:blkid" "!log:mount" nodir "fstab=$D/fstab.orig"

for c in "t-label-only:둘 다 비우거나 둘 다 채운다" "t-root:BULK_MOUNT는" "t-dotdot:BULK_MOUNT는" \
  "t-space:BULK_SSD_LABEL 형식" "t-long:BULK_SSD_LABEL 형식"; do
  out="$(cd "$TMP" && bash -c '. "$1/host/lib.sh" && load_cluster "$2"' _ "$TMP" "${c%%:*}" 2>&1)" && rc=0 || rc=$?
  if [ "$rc" -ne 0 ] && grep -qF -- "${c#*:}" <<<"$out"; then pass "값 형식 ${c%%:*}: load_cluster가 멈춤"; else fail "값 형식 ${c%%:*}: rc=${rc} ${out}"; fi
done

# ------------------------------------------------------------------------------ fstab 충돌
fstab_conflict() {
  new_case "$1"
  printf '\n%s\n' "$2" >>"$D/fstab"
  cp "$D/fstab" "$D/fstab.orig"
  run_install "$D"
  expect "$3" "$D" rc:1 "out:다른 줄이 있다" "fstab=$D/fstab.orig" backups:0 "!log:mount" nodir
}
fstab_conflict conflict-uuid "UUID=1111-2222 $TMP/conflict-uuid/mnt/bulk ext4 defaults 0 2" "같은 마운트 지점의 다른 줄(UUID=): 멈춤, 바꾸지 않음"
fstab_conflict conflict-opts "LABEL=bulk-ssd $TMP/conflict-opts/mnt/bulk ext4 defaults,nofail 0 2" "같은 지점·같은 라벨에 옵션만 다른 줄: 멈춤"
fstab_conflict conflict-label "LABEL=bulk-ssd /srv/other ext4 defaults 0 2" "같은 라벨이 다른 지점에: 멈춤"
new_case conflict-dup
printf '\n%s\n%s\n' "$(want_line "$D")" "$(want_line "$D")" >>"$D/fstab"
cp "$D/fstab" "$D/fstab.orig"
run_install "$D"
expect "기대 줄이 이미 둘(중복): 멈춤, 더하지 않음" "$D" rc:1 "out:다른 줄이 있다" "fstab=$D/fstab.orig" want:2 nodir
new_case comment
printf '\n# LABEL=bulk-ssd %s ext4 defaults 0 2\n' "$D/mnt/bulk" >>"$D/fstab"
run_install "$D"
expect "주석 처리한 옛 줄은 충돌로 보지 않음" "$D" rc:0 want:1

# ------------------------------------------------------------------------------ 장치
device_case() {
  new_case "$1"
  cp "$D/fstab" "$D/fstab.orig"
  "$2"
  run_install "$D"
  expect "$3" "$D" rc:1 "out:$4" "fstab=$D/fstab.orig" backups:0 "!log:mount" nodir
}
no_dev() { : >"$D/state/devices"; }
two_dev() { printf '%s\n/dev/fake-sda1\n' "$DEV" >"$D/state/devices"; }
xfs() { echo xfs >"$D/state/fstype"; }
elsewhere() { echo /media/usb >"$D/state/elsewhere"; }
other_mounted() { printf '/dev/fake-sdb1 ext4 rw,relatime other\n' >"$D/state/mounted"; }
ro_mounted() { printf '%s ext4 ro,nosuid,nodev,noexec,relatime bulk-ssd\n' "$DEV" >"$D/state/mounted"; }
stale_root() { touch "$D/mnt/bulk/leftover"; }
device_case dev-none no_dev "라벨 장치 0개: 멈춤" "장치가 0개다"
device_case dev-two two_dev "라벨 장치 2개: 멈춤" "장치가 2개다"
device_case dev-xfs xfs "ext4가 아님: 멈춤, 포맷하지 않음" "포맷하지 않는다"
device_case dev-elsewhere elsewhere "장치가 다른 곳에도 마운트: 멈춤" "밖에도 마운트돼 있다"
device_case mp-other other_mounted "마운트 지점에 다른 장치가 이미 마운트: 멈춤" "원본이 /dev/fake-sdb1다"
device_case mp-ro ro_mounted "이미 읽기 전용으로 마운트: 멈춤" "쓰기 가능(rw)이 아니다"
new_case stale-root
cp "$D/fstab" "$D/fstab.orig"
stale_root
run_install "$D"
expect "미마운트인데 루트 쪽 마운트 지점이 비어 있지 않음: 멈춤, 마운트로 가리지 않음" "$D" rc:1 \
  "out:비어 있지 않다" "out:leftover" "fstab=$D/fstab.orig" "!log:mount" nodir

# ------------------------------------------------------------------------------ 마운트 실패·불일치
new_case mount-fail
touch "$D/state/mount_fail"
run_install "$D"
expect "mount 실패: 원장 디렉터리를 만들지 않음" "$D" rc:1 "out:원장 디렉터리를 만들지 않았다" "log:mount --" nodir
new_case mount-wrong
printf '/dev/fake-sdb1 ext4 rw,relatime bulk-ssd\n' >"$D/state/mount_result"
run_install "$D"
expect "mount 뒤 findmnt 원본이 다른 장치: 원장 디렉터리를 만들지 않음" "$D" rc:1 "out:마운트 확인 실패" nodir
new_case mount-ro
printf '%s ext4 ro,relatime bulk-ssd\n' "$DEV" >"$D/state/mount_result"
run_install "$D"
expect "mount 뒤 읽기 전용: 원장 디렉터리를 만들지 않음" "$D" rc:1 "out:마운트 확인 실패" nodir
new_case mount-silent
: >"$D/state/mount_result"
run_install "$D"
expect "mount가 0으로 끝났는데 findmnt에 없음: 원장 디렉터리를 만들지 않음" "$D" rc:1 "out:마운트가 없다" nodir
new_case mount-nolabel
printf '%s ext4 rw,relatime \n' "$DEV" >"$D/state/mount_result"
run_install "$D"
expect "mount 뒤 라벨이 다름: 원장 디렉터리를 만들지 않음" "$D" rc:1 "out:라벨을 읽지 못했다" nodir

# ------------------------------------------------------------------------------ 기존 원장 디렉터리
existing() {
  new_case "$1"
  mounted_now "$D"
  ledger_dirs "$D"
}
existing only-jsonl
L="$(LD "$D")"
printf '{"memoryId":"m-1","createdAt":"2026-11-02T00:00:00Z","deletedAt":"2026-11-02T00:01:00Z"}\n' >"$L/deletions.jsonl"
chmod 0600 "$L/deletions.jsonl"
run_install "$D"
expect "비어 있지 않은데 표식 없음: 멈춤, restore.md 안내" "$D" rc:1 "out:ledger.json이(가) 없다" "out:restore.md" "out:만들지 않고 멈춘다"
if [ ! -e "$L/ledger.json" ]; then pass "표식 없음: 표식을 만들지 않음"; else fail "표식 없음: 표식이 생겼다"; fi

existing only-marker
L="$(LD "$D")"
printf '{"format":"homelab-bot-deletion-ledger","version":1,"generation":"3f2a8c1e-5b7d-4e9a-8c0f-1a2b3c4d5e6f","initializedAt":"2026-11-02T00:00:00Z"}\n' >"$L/ledger.json"
chmod 0600 "$L/ledger.json"
run_install "$D"
expect "비어 있지 않은데 원장 파일 없음: 멈춤" "$D" rc:1 "out:deletions.jsonl이(가) 없다" "out:restore.md"
if [ ! -e "$L/deletions.jsonl" ]; then pass "원장 파일 없음: 빈 원장을 만들지 않음"; else fail "원장 파일 없음: 빈 원장이 생겼다"; fi

existing other-only
L="$(LD "$D")"
touch "$L/stray" "$L/$(printf 'x\033[2Jy')"
run_install "$D"
expect "비어 있지 않은데 둘 다 없음(다른 파일만): 멈춤" "$D" rc:1 "out: deletions.jsonl ledger.json이(가) 없다" "out:stray"
# 항목 이름은 봇 uid가 정한다. 이름 속 ESC가 sudo 터미널에 그대로 나가면 화면을 지우거나 꾸민다.
expect "멈춤 문구의 항목 이름: 제어 문자를 인용해 낸다" "$D" "!out:"$'\033' "out:x\\E[2Jy"

new_case extra-ctrl
run_install "$D"
L="$(LD "$D")"
touch "$L/$(printf 'n\033]0;t\007')"
run_install "$D"
expect "계약 밖 항목 알림의 이름: 제어 문자를 인용해 낸다" "$D" rc:0 "out:계약 밖 항목이 있다" "!out:"$'\033' "!out:"$'\007'

existing bad-mode
L="$(LD "$D")"
: >"$L/deletions.jsonl"
cp "$FIRST/marker.first" "$L/ledger.json"
chmod 0644 "$L/deletions.jsonl"
chmod 0600 "$L/ledger.json"
run_install "$D"
expect "둘 다 있고 원장 파일 모드 0644: 멈춤, 고치지 않음" "$D" rc:1 "out:소유·모드가 계약 v1과 다르다" "out:644"
if [ "$(mode_of "$L/deletions.jsonl")" = 644 ]; then pass "모드 다름: chmod하지 않음"; else fail "모드 다름: 모드를 바꿨다"; fi

existing bad-marker
L="$(LD "$D")"
: >"$L/deletions.jsonl"
printf '{"format":"homelab-bot-deletion-ledger","version":1,"generation":"x"}\n' >"$L/ledger.json"
chmod 0600 "$L/deletions.jsonl" "$L/ledger.json"
run_install "$D"
expect "둘 다 있고 표식 형식이 틀림: 멈춤" "$D" rc:1 "out:한 줄 형식이 아니다"

existing two-lines
L="$(LD "$D")"
: >"$L/deletions.jsonl"
{ cat "$FIRST/marker.first"; cat "$FIRST/marker.first"; } >"$L/ledger.json"
chmod 0600 "$L/deletions.jsonl" "$L/ledger.json"
run_install "$D"
expect "표식이 두 줄: 멈춤" "$D" rc:1 "out:한 줄 형식이 아니다"

existing no-newline
L="$(LD "$D")"
: >"$L/deletions.jsonl"
printf '%s' "$(cat "$FIRST/marker.first")" >"$L/ledger.json"
chmod 0600 "$L/deletions.jsonl" "$L/ledger.json"
run_install "$D"
expect "표식 끝 개행 없음: 멈춤" "$D" rc:1 "out:한 줄 형식이 아니다"

existing empty-dir
run_install "$D"
expect "원장 디렉터리가 이미 있고 비어 있음: 초기화" "$D" rc:0 "out:첫 초기화" "!log:mount --"

existing dir-mode
chmod 0755 "$(LD "$D")"
run_install "$D"
expect "원장 디렉터리 모드 0755: 멈춤, 파일 만들지 않음" "$D" rc:1 "out:755 directory (기대 ${ME} 750 directory)"
if [ -z "$(find "$(LD "$D")" -mindepth 1)" ]; then pass "디렉터리 모드 다름: 파일을 만들지 않음"; else fail "디렉터리 모드 다름: 파일이 생겼다"; fi

existing dir-symlink
rm -rf "$(LD "$D")"
mkdir "$D/elsewhere-dir"
ln -s "$D/elsewhere-dir" "$(LD "$D")"
run_install "$D"
expect "원장 디렉터리가 심링크: 멈춤" "$D" rc:1 "out:symbolic link"

new_case bad-uuid
echo not-a-uuid >"$D/uuid"
run_install "$D"
expect "generation 원천이 UUID v4가 아님: 아무 파일도 만들지 않음" "$D" rc:1 "out:아무 파일도 만들지 않았다"
if [ -z "$(find "$(LD "$D")" -mindepth 1 2>/dev/null)" ]; then pass "UUID 이상: 원장 파일 없음"; else fail "UUID 이상: 원장 파일이 생겼다"; fi

# ledger_with_time <케이스 디렉터리> <시각>: 두 파일을 계약 모드로 두고 표식의 initializedAt만 바꾼다.
ledger_with_time() {
  local l
  l="$(LD "$1")"
  : >"$l/deletions.jsonl"
  sed -E 's/"initializedAt":"[^"]*"/"initializedAt":"'"$2"'"/' "$FIRST/marker.first" >"$l/ledger.json"
  chmod 0600 "$l/deletions.jsonl" "$l/ledger.json"
}
# 꼴은 맞지만 달력에 없는 시각은 표식으로 받지 않는다.
for c in "feb30|2026-02-30T00:00:00Z" "month13|2026-13-01T00:00:00Z" "hour24|2026-11-02T24:00:00Z"; do
  existing "date-${c%%|*}"
  ledger_with_time "$D" "${c#*|}"
  run_install "$D"
  expect "표식 시각이 달력 밖(${c#*|}): 멈춤" "$D" rc:1 "out:한 줄 형식이 아니다"
done
existing date-leap
ledger_with_time "$D" 2028-02-29T23:59:59Z
run_install "$D"
expect "표식 시각이 달력 안(윤일 2028-02-29T23:59:59Z): 통과" "$D" rc:0 "out:원장이 이미 있다" "out:표식 형식 v1"

# link_ledger_on_write <file|marker>: 빈 디렉터리 판정 뒤, 쓰기 전에 원장 파일이나 표식 자리를 LINK_TARGET으로 가는 링크로 바꾼다
# (봇 uid의 끼어들기 흉내). 첫 쓰기는 O_EXCL이라 설치기가 그 이름을 열지도 쓰지도 않고 멈춰야 한다.
link_ledger_on_write() {
  LINK_AT="$1"
  eval "orig_$(declare -f ledger_marker_ok)"
  # 설치기의 ledger_init이 이 이름으로 부른다. f·m은 ledger_init의 지역 변수다(shellcheck는 source한 쪽 호출을 보지 못한다).
  # shellcheck disable=SC2329,SC2154
  ledger_marker_ok() {
    local t="$f"
    if [ "$LINK_AT" = marker ]; then t="$m"; fi
    if [ ! -e "$t" ] && [ ! -L "$t" ]; then ln -s "$LINK_TARGET" "$t"; fi
    orig_ledger_marker_ok "$@"
  }
}
# link_target_new <fifo|dangling|regular>: $D 안에 링크 대상을 두고 LINK_TARGET에 경로를 둔다. /dev/null은 쓰기를 볼 수 없어
# 시험 uid 소유 FIFO(fd 3으로 읽기·쓰기로 열어 둔다. 열기에서 막히지 않고, 쓰인 것이 있으면 read -t 0이 성공한다),
# 없는 경로(끊긴 링크), 일반 파일을 쓴다.
link_target_new() {
  case "$1" in
    fifo) LINK_TARGET="$D/fifo"; mkfifo "$LINK_TARGET"; chmod 0644 "$LINK_TARGET"; exec 3<>"$LINK_TARGET" ;;
    dangling) LINK_TARGET="$D/nowhere" ;;
    regular) LINK_TARGET="$D/victim"; printf 'victim\n' >"$LINK_TARGET"; chmod 0644 "$LINK_TARGET" ;;
  esac
  LINK_BEFORE="$(link_target_state "$LINK_TARGET")"
}
# link_target_state <대상>: 모드·종류와 일반 파일이면 내용 해시. 없으면 "없음".
link_target_state() {
  if [ ! -e "$1" ]; then echo 없음; return; fi
  stat -c '%a %F' -- "$1"
  if [ -f "$1" ]; then sha256sum <"$1"; fi
}
# link_target_check <설명> <링크> <fifo|dangling|regular>: 링크가 그대로 대상을 가리키고, 대상이 그대로이고, FIFO면 쓰인 것이 없다.
link_target_check() {
  local desc="$1" link="$2" kind="$3" written=no
  if [ "$kind" = fifo ]; then
    if read -r -t 0 -u 3; then written=yes; fi
    exec 3<&-
  fi
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$LINK_TARGET" ] && [ "$(link_target_state "$LINK_TARGET")" = "$LINK_BEFORE" ] \
    && [ "$written" = no ]; then
    pass "${desc}: 링크와 대상이 그대로, 대상에 쓴 것 없음"
  else
    fail "${desc}: 링크나 대상이 바뀌었거나 대상에 썼다(쓰기 ${written}): $(stat -c '%n %a %F' "$link" "$LINK_TARGET" 2>&1)"
  fi
}
for c in "file|deletions.jsonl|fifo" "marker|ledger.json|fifo" "file|deletions.jsonl|dangling" "marker|ledger.json|regular"; do
  IFS='|' read -r at name kind <<<"$c"
  new_case "ledger-link-${at}-${kind}"
  link_target_new "$kind"
  LINK_TARGET="$LINK_TARGET" LEDGER_BEFORE="link_ledger_on_write ${at}" run_install "$D"
  expect "원장: 첫 초기화 중 ${name} 자리에 링크(${kind})가 생기면 열지 않고 멈춤" "$D" rc:1 \
    "out:${name} 자리에 이 설치기가 만들지 않은 항목이 있다" "out:봇을 멈춘 뒤 확인한다" "out:restore.md 4.5" "!out:첫 초기화"
  link_target_check "원장 ${name} 링크(${kind})" "$(LD "$D")/${name}" "$kind"
done

# ------------------------------------------------------------------------------ 포맷 명령 없음
# 주석이 아닌 줄에 포맷·파티션·라벨 변경 명령이 나오면 실패한다. 설명 주석의 "mkfs"는 #에서 걸러진다.
# 예외는 작업 레인 이미지를 새로 만드는 두 줄뿐이다(--task-state-volume, 사용자 결정 2026-11-05). 줄 전체가 같을 때만 뺀다.
# 그 포맷은 블록 장치가 아니라 새 임시 파일에만 간다. 아래에서 함수와 대상을 보고, 동작은 tools/host-task-state.test.sh가 본다.
# shellcheck disable=SC2016  # 작은따옴표 안은 스크립트 줄 글자 그대로다
ALLOWED_REQUIRE='  require_cmds fallocate mkfs.ext4 blkid findmnt losetup systemctl stat sync mv chown chmod install find'
# dd는 원장·원문 표식 첫 쓰기의 한 줄(new_file_excl)과 그 두 단계의 require_cmds만 뺀다. conv=excl(O_CREAT|O_EXCL)이라
# 이미 있는 장치·파일은 열지 않는다. 자리와 대상은 아래에서 본다.
# shellcheck disable=SC2016
ALLOWED_DD='  if ! (umask 077 && dd of="$path" conv=excl status=none); then'
ALLOWED_REQUIRE_BULK='  require_cmds blkid findmnt mount systemctl stat sync readlink find chown install dd'
ALLOWED_REQUIRE_RAW='  require_cmds blkid findmnt stat sync readlink find chown install date wc dd'
# shellcheck disable=SC2016,SC1003  # 줄 끝 역슬래시도 스크립트 줄 글자다
ALLOWED_MKFS='  mkfs.ext4 -q -F -m 0 -L "$TASK_STATE_LABEL" -U "$uuid" -E nodiscard,lazy_itable_init=0,lazy_journal_init=0 "$tmp" \'
hits="$(grep -hE '^[^#]*\b(mkfs(\.[a-z0-9]+)?|mke2fs|wipefs|tune2fs|e2label|sgdisk|parted|fdisk|sfdisk|dd)\b' \
  "$ROOT/host/install.sh" "$ROOT/host/lib.sh" "$ROOT/host/verify.sh" | grep -vxF -e "$ALLOWED_REQUIRE" -e "$ALLOWED_MKFS" \
  -e "$ALLOWED_DD" -e "$ALLOWED_REQUIRE_BULK" -e "$ALLOWED_REQUIRE_RAW" || true)"
if [ -n "$hits" ]; then
  fail "host 스크립트에 포맷·파티션·라벨 변경 명령이 있다: ${hits}"
else
  pass "host 스크립트에 포맷·파티션·라벨 변경 명령이 없다(작업 레인 이미지 두 줄 제외)"
fi
# shellcheck disable=SC2016
make_image="$(bash -c '. "$1/host/install.sh" && declare -f task_state_make_image' _ "$ROOT")"
# shellcheck disable=SC2016
if [ "$(grep -cxF -- "$ALLOWED_MKFS" "$ROOT/host/install.sh")" = 1 ] && grep -q 'mkfs.ext4' <<<"$make_image" \
  && grep -qF 'local tmp="${TASK_STATE_IMAGE}.new"' <<<"$make_image"; then
  pass "포맷은 task_state_make_image 안 한 곳이고 대상은 새 임시 파일이다"
else
  fail "포맷 호출의 자리나 대상이 다르다"
fi
# shellcheck disable=SC2016
new_file="$(bash -c '. "$1/host/install.sh" && declare -f new_file_excl' _ "$ROOT")"
if [ "$(grep -cxF -- "$ALLOWED_DD" "$ROOT/host/install.sh")" = 1 ] && grep -qF 'conv=excl' <<<"$new_file"; then
  pass "dd는 new_file_excl 안 한 곳이고 conv=excl(이미 있는 이름은 열지 않음)이다"
else
  fail "dd 호출의 자리나 옵션이 다르다"
fi

# ------------------------------------------------------------------------------ verify.sh check_bulk_ssd
# run_verify <케이스 디렉터리> [클러스터]: verify.sh를 source해 check_bulk_ssd만 부른다. 끝에 FAILS·UNVERIFIED를 낸다.
run_verify() {
  local d="$1" cluster="${2:-prod}"
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log"
    # shellcheck source=../host/verify.sh
    . "$TMP/host/verify.sh"
    load_cluster "$cluster"
    if [ -n "$BULK_MOUNT" ]; then BULK_MOUNT="$d/mnt/bulk"; fi
    FSTAB="$d/fstab" LEDGER_OWNER="$ME" LEDGER_PARENT_OWNER="$ME"
    check_bulk_ssd
    echo "FAILS=${FAILS} UNVERIFIED=${UNVERIFIED}"
  ) 2>&1
}

# vexpect <설명> <출력> <조건...>: 조건은 있어야 할 글자, !없어야 할 글자
vexpect() {
  local desc="$1" out="$2" t bad=""
  shift 2
  for t in "$@"; do
    case "$t" in
      '!'*) if grep -qF -- "${t#!}" <<<"$out"; then bad+=" '${t#!}'가 있다"; fi ;;
      *) grep -qF -- "$t" <<<"$out" || bad+=" '${t}'가 없다" ;;
    esac
  done
  if [ -z "$bad" ]; then pass "$desc"; else fail "verify ${desc}:${bad}"$'\n'"${out}"; fi
}

# 원장 내용은 출력하지 않는다(기억 ID). FIRST의 원장에는 m-1 기록이 있다.
vexpect "정상(install 뒤): 모두 ok, 원장 내용 출력 없음" "$(run_verify "$FIRST")" "FAILS=0 UNVERIFIED=0" \
  "ok   라벨 bulk-ssd 블록 장치 1개" "ok   fstab" "마운트(ext4, rw, 라벨 bulk-ssd)" "표식 형식 v1" '!m-1' '!FAIL '
vexpect "빈 값: 건너뜀" "$(run_verify "$TMP/empty" t-empty)" "FAILS=0 UNVERIFIED=0" "쓰지 않는다(BULK_SSD_LABEL 빈 값)"

new_case v-unmounted
cp -R "$FIRST/mnt" "$D/"
want_line "$D" >"$D/fstab"
vexpect "미마운트 + 루트 쪽에 원장 경로: FAIL 둘" "$(run_verify "$D")" "FAILS=2" "마운트가 없다" "루트 디스크 쪽에"

# SSD가 ro로 마운트돼 있으면 보이는 원장 경로는 SSD 위의 것이다. 루트 디스크 쪽 경고를 내면 원인을 잘못 가리킨다.
new_case v-ro
cp -R "$FIRST/mnt" "$D/"
want_line "$D" >"$D/fstab"
printf '%s ext4 ro,relatime bulk-ssd\n' "$DEV" >"$D/state/mounted"
vexpect "ro 마운트 + 원장 경로 있음: rw 아님 FAIL 하나, 루트 디스크 경고 없음" "$(run_verify "$D")" "FAILS=1" \
  "쓰기 가능(rw)이 아니다" '!루트 디스크 쪽에'

new_case v-nofstab
mounted_now "$D"
vexpect "fstab 줄 없음·마운트만 있음: FAIL" "$(run_verify "$D")" "FAIL fstab" "줄이 기대와 다르다"

new_case v-twolabels
cp -R "$FIRST/mnt" "$D/"
want_line "$D" >"$D/fstab"
mounted_now "$D"
printf 'bulk-ssd\nbulk-ssd\n' >"$D/state/labels"
vexpect "라벨 장치 2개: FAIL" "$(run_verify "$D")" "블록 장치가 2개다"

new_case v-badmarker
cp -R "$FIRST/mnt" "$D/"
want_line "$D" >"$D/fstab"
mounted_now "$D"
printf '{"format":"x"}\n' >"$(LD "$D")/ledger.json"
vexpect "표식 형식 틀림: FAIL" "$(run_verify "$D")" "FAILS=1" "한 줄 형식이 아니다"

sed -E 's/"initializedAt":"[^"]*"/"initializedAt":"2026-02-30T00:00:00Z"/' "$FIRST/marker.first" >"$(LD "$D")/ledger.json"
vexpect "표식 시각이 달력 밖(02-30): FAIL" "$(run_verify "$D")" "FAILS=1" "한 줄 형식이 아니다"

chmod 0640 "$(LD "$D")/deletions.jsonl"
vexpect "원장 파일 모드 0640: FAIL" "$(run_verify "$D")" "FAILS=1" "원장 파일이 계약 v1과 다르다" "640 regular file"

if [ "$(id -u)" -ne 0 ]; then
  vexpect "sudo 자격 없음: 원장 파일은 SKIP(미검증), 실패 아님" "$(STUB_NO_SUDO=1 run_verify "$FIRST")" \
    "FAILS=0 UNVERIFIED=1" "SKIP 원장 파일"
fi

# ------------------------------------------------------------------------------ 현관 원문 폴더(--front-raw)
# 주 폴더는 케이스의 root/ 아래, 사본은 가짜 마운트 지점 아래다. path_dev는 마운트 지점 아래면 2, 아니면 1(서로 다른 디스크)을 낸다.
# STUB_SAME_DEV면 모두 1(같은 디스크)이다.
RAW_REL=root/var/lib/homelab-bot/front-raw
PRIMARY() { printf '%s/%s' "$1" "$RAW_REL"; }
COPY() { printf '%s/mnt/bulk/homelab-bot/front-raw-copy' "$1"; }
fake_path_dev() {
  if [ -z "${STUB_SAME_DEV:-}" ]; then case "$1" in "$BULK_MOUNT" | "$BULK_MOUNT"/*) echo 2; return ;; esac; fi
  echo 1
}

# run_raw <케이스 디렉터리> [클러스터]: install.sh를 source해 front_raw만 부른다. 출력은 $D/out, 종료 코드는 $D/rc.
# RAW_BEFORE에 함수 이름을 주면 source 뒤 front_raw 전에 그 서브셸 안에서 부른다(설치기 함수를 감싸는 시험용).
run_raw() {
  local d="$1" cluster="${2:-t-raw}" rc=0
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log" FAKE_UUID
    # shellcheck source=../host/install.sh
    . "$TMP/host/install.sh"
    load_cluster "$cluster"
    if [ -n "$BULK_MOUNT" ]; then BULK_MOUNT="$d/mnt/bulk"; fi
    if [ -n "$FRONT_RAW_HOST_DIR" ]; then FRONT_RAW_HOST_DIR="$(PRIMARY "$d")"; fi
    FSTAB="$d/fstab" TMPD="$d/tmpd" UUID_SRC="$d/uuid" FRONT_RAW_OWNER="$ME" FRONT_RAW_PARENT_OWNER="$ME"
    path_dev() { fake_path_dev "$@"; }
    ${RAW_BEFORE:-:}
    front_raw
  ) >"$d/out" 2>&1 || rc=$?
  echo "$rc" >"$d/rc"
}

# raw_ready <케이스 디렉터리>: --bulk-ssd가 끝난 상태(fstab 줄, 마운트, 루트 쪽 /var/lib).
raw_ready() { want_line "$1" >"$1/fstab"; mounted_now "$1"; mkdir -p "$1/root/var/lib"; }
# noraw <케이스 디렉터리>: 원문 폴더가 하나도 생기지 않았다.
noraw() { [ ! -e "$(PRIMARY "$1")" ] && [ ! -e "$(COPY "$1")" ]; }
marker_re() { printf '^\\{"format":"homelab-bot-front-raw","version":1,"role":"%s","generation":"3f2a8c1e-5b7d-4e9a-8c0f-1a2b3c4d5e6f","initializedAt":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"\\}\n\\.$' "$1"; }

new_case raw-first
raw_ready "$D"
run_raw "$D"
expect "원문 첫 실행: 두 폴더와 표식 첫 초기화, mount·fstab은 건드리지 않음" "$D" rc:0 want:1 backups:0 \
  "out:첫 초기화(primary)" "out:첫 초기화(copy)" "!log:mount --" "!log:systemctl"
P="$(PRIMARY "$D")" C="$(COPY "$D")"
if [ "$(mode_of "$(dirname "$P")")" = 755 ] && [ "$(mode_of "$P")" = 700 ] && [ "$(mode_of "$C")" = 700 ] \
  && [ "$(mode_of "$P/front-raw.json")" = 600 ] && [ "$(mode_of "$C/front-raw.json")" = 600 ]; then
  pass "원문 첫 실행: 부모 0755, 두 폴더 0700, 표식 0600"
else
  fail "원문 첫 실행 모드: $(stat -c '%n %a' "$(dirname "$P")" "$P" "$C" "$P"/* "$C"/* 2>&1)"
fi
for r in primary copy; do
  if [ "$r" = primary ]; then f="$P/front-raw.json"; else f="$C/front-raw.json"; fi
  got="$(cat "$f"; printf .)"
  re="$(marker_re "$r")"
  if [[ "$got" =~ $re ]]; then pass "원문 첫 실행: ${r} 표식이 봇 계약 v1의 정확한 한 줄 + 개행"; else fail "원문 ${r} 표식: ${got}"; fi
done
cp "$P/front-raw.json" "$D/p.first"
cp "$C/front-raw.json" "$D/c.first"
# 봇이 쓴 것처럼 원문 파일과 시각 하한 파일을 둔다. 재실행은 이름·내용을 내지 않고 그대로 둔다.
printf 'raw-secret-body\n' >"$P/0b6f1c3e-1d2a-4c5b-8e9f-0a1b2c3d4e5f"
printf 'x\n' >"$C/front-raw-clock.json"
run_raw "$D"
expect "원문 재실행: 폴더·표식 그대로, 원문 파일 이름·내용 출력 없음" "$D" rc:0 "out:primary 폴더가 이미 있다" "out:copy 폴더가 이미 있다" \
  "out:다른 항목 1개" "!out:첫 초기화" "!out:raw-secret-body" "!out:0b6f1c3e"
if cmp -s "$P/front-raw.json" "$D/p.first" && cmp -s "$C/front-raw.json" "$D/c.first" && [ -s "$P/0b6f1c3e-1d2a-4c5b-8e9f-0a1b2c3d4e5f" ]; then
  pass "원문 재실행: 표식·원문 파일을 덮거나 지우지 않음"
else
  fail "원문 재실행: 표식이나 원문 파일이 바뀌었다"
fi
RAWOK="$D"

new_case raw-empty
run_raw "$D" t-raw-empty
expect "원문 빈 값: 건너뜀, blkid 없음" "$D" rc:0 "out:건너뛴다" "!log:blkid"
if noraw "$D"; then pass "원문 빈 값: 폴더 없음"; else fail "원문 빈 값: 폴더가 생겼다"; fi

new_case raw-unmounted
want_line "$D" >"$D/fstab"
mkdir -p "$D/root/var/lib"
run_raw "$D"
expect "원문: SSD 미마운트면 멈춤(--bulk-ssd 먼저), 아무것도 만들지 않음" "$D" rc:1 "out:마운트가 없다" "out:--bulk-ssd" "!log:mount --"
if noraw "$D"; then pass "원문 미마운트: 두 폴더 모두 없음"; else fail "원문 미마운트: 폴더가 생겼다"; fi

new_case raw-nofstab
mounted_now "$D"
mkdir -p "$D/root/var/lib"
cp "$D/fstab" "$D/fstab.orig"
run_raw "$D"
expect "원문: fstab 줄 없음이면 멈춤, fstab을 바꾸지 않음" "$D" rc:1 "out:fstab의" "fstab=$D/fstab.orig"
if noraw "$D"; then pass "원문 fstab 없음: 폴더 없음"; else fail "원문 fstab 없음: 폴더가 생겼다"; fi

new_case raw-samedev
raw_ready "$D"
STUB_SAME_DEV=1 run_raw "$D"
expect "원문: 주 폴더 자리가 SSD와 같은 장치면 멈춤" "$D" rc:1 "out:같은 장치다"
if noraw "$D"; then pass "원문 같은 장치: 폴더 없음"; else fail "원문 같은 장치: 폴더가 생겼다"; fi

new_case raw-mode
raw_ready "$D"
mkdir -p "$(PRIMARY "$D")"
chmod 0755 "$(dirname "$(PRIMARY "$D")")" "$(PRIMARY "$D")"
run_raw "$D"
expect "원문: 주 폴더 모드 0755면 멈춤, 고치지 않음" "$D" rc:1 "out:755 directory (기대 ${ME} 700 directory)"
if [ "$(mode_of "$(PRIMARY "$D")")" = 755 ] && [ ! -e "$(PRIMARY "$D")/front-raw.json" ] && [ ! -e "$(COPY "$D")" ]; then
  pass "원문 모드 다름: chmod·표식·사본 없음"
else
  fail "원문 모드 다름: 무언가 바뀌었다"
fi

new_case raw-nomarker
raw_ready "$D"
mkdir -p "$(PRIMARY "$D")"
chmod 0755 "$(dirname "$(PRIMARY "$D")")"
chmod 0700 "$(PRIMARY "$D")"
printf 'stray\n' >"$(PRIMARY "$D")/stray"
run_raw "$D"
expect "원문: 비어 있지 않은데 표식 없음이면 멈춤, 표식을 만들지 않음" "$D" rc:1 "out:front-raw.json가 없다(항목 1개)" "!out:stray"
if [ ! -e "$(PRIMARY "$D")/front-raw.json" ]; then pass "원문 표식 없음: 표식을 만들지 않음"; else fail "원문 표식 없음: 표식이 생겼다"; fi

new_case raw-role
raw_ready "$D"
mkdir -p "$(PRIMARY "$D")"
chmod 0755 "$(dirname "$(PRIMARY "$D")")"
chmod 0700 "$(PRIMARY "$D")"
cp "$RAWOK/c.first" "$(PRIMARY "$D")/front-raw.json"
chmod 0600 "$(PRIMARY "$D")/front-raw.json"
run_raw "$D"
expect "원문: 주 폴더에 사본 역할 표식이면 멈춤" "$D" rc:1 "out:primary 한 줄이 아니다"

new_case raw-baddate
raw_ready "$D"
mkdir -p "$(PRIMARY "$D")"
chmod 0755 "$(dirname "$(PRIMARY "$D")")"
chmod 0700 "$(PRIMARY "$D")"
sed -E 's/"initializedAt":"[^"]*"/"initializedAt":"2026-02-30T00:00:00Z"/' "$RAWOK/p.first" >"$(PRIMARY "$D")/front-raw.json"
chmod 0600 "$(PRIMARY "$D")/front-raw.json"
run_raw "$D"
expect "원문: 표식 시각이 달력에 없는 날(02-30)이면 멈춤" "$D" rc:1 "out:primary 한 줄이 아니다"

# link_marker_on_write: 빈 폴더 판정 뒤, 표식을 쓰기 전에 주 폴더 표식 자리를 LINK_TARGET으로 가는 링크로 바꾼다(봇 uid의 끼어들기 흉내).
link_marker_on_write() {
  eval "orig_$(declare -f front_raw_marker_ok)"
  # 설치기의 front_raw_dir_init이 이 이름으로 부른다(shellcheck는 source한 쪽 호출을 보지 못한다).
  # shellcheck disable=SC2329
  front_raw_marker_ok() {
    if [ "$2" = primary ] && [ ! -e "$m" ] && [ ! -L "$m" ]; then ln -s "$LINK_TARGET" "$m"; fi
    orig_front_raw_marker_ok "$@"
  }
}
new_case raw-link
raw_ready "$D"
link_target_new fifo
LINK_TARGET="$LINK_TARGET" RAW_BEFORE=link_marker_on_write run_raw "$D"
expect "원문: 첫 초기화 중 표식 자리에 링크(fifo)가 생기면 열지 않고 멈춤" "$D" rc:1 \
  "out:front-raw.json 자리에 이 설치기가 만들지 않은 항목이 있다" "out:restore.md 4.5" "!out:첫 초기화(primary)"
link_target_check "원문 표식 링크(fifo)" "$(PRIMARY "$D")/front-raw.json" fifo

new_case raw-markermode
raw_ready "$D"
run_raw "$D"
chmod 0644 "$(COPY "$D")/front-raw.json"
run_raw "$D"
expect "원문: 표식 모드 0644면 멈춤, 고치지 않음" "$D" rc:1 "out:표식의 소유·모드가 계약 v1과 다르다" "out:644"

for c in "t-raw-under:BULK_MOUNT(/mnt/bulk) 아래다" "t-raw-nobulk:BULK_MOUNT가 비었다" "t-raw-short:두 단계 이상"; do
  out="$(cd "$TMP" && bash -c '. "$1/host/lib.sh" && load_cluster "$2"' _ "$TMP" "${c%%:*}" 2>&1)" && rc=0 || rc=$?
  if [ "$rc" -ne 0 ] && grep -qF -- "${c#*:}" <<<"$out"; then pass "원문 값 형식 ${c%%:*}: load_cluster가 멈춤"; else fail "원문 값 형식 ${c%%:*}: rc=${rc} ${out}"; fi
done

# run_raw_verify <케이스 디렉터리> [클러스터]: verify.sh를 source해 check_front_raw만 부른다.
run_raw_verify() {
  local d="$1" cluster="${2:-t-raw}"
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log"
    # shellcheck source=../host/verify.sh
    . "$TMP/host/verify.sh"
    load_cluster "$cluster"
    if [ -n "$BULK_MOUNT" ]; then BULK_MOUNT="$d/mnt/bulk"; fi
    if [ -n "$FRONT_RAW_HOST_DIR" ]; then FRONT_RAW_HOST_DIR="$(PRIMARY "$d")"; fi
    FSTAB="$d/fstab" FRONT_RAW_OWNER="$ME" FRONT_RAW_PARENT_OWNER="$ME"
    path_dev() { fake_path_dev "$@"; }
    check_front_raw
    echo "FAILS=${FAILS} UNVERIFIED=${UNVERIFIED}"
  ) 2>&1
}

vexpect "원문 정상: 폴더·장치·표식 둘 ok, 원문 파일 출력 없음" "$(run_raw_verify "$RAWOK")" "FAILS=0 UNVERIFIED=0" \
  "서로 다른 장치" "역할 primary" "역할 copy" '!raw-secret-body' '!0b6f1c3e' '!FAIL '
vexpect "원문 빈 값: 건너뜀" "$(run_raw_verify "$TMP/raw-empty" t-raw-empty)" "FAILS=0 UNVERIFIED=0" "쓰지 않는다(FRONT_RAW_HOST_DIR 빈 값)"
vexpect "원문 같은 장치: FAIL" "$(STUB_SAME_DEV=1 run_raw_verify "$RAWOK")" "FAILS=1" "같은 장치다"
if [ "$(id -u)" -ne 0 ]; then
  vexpect "원문 sudo 자격 없음: 표식은 SKIP(미검증)" "$(STUB_NO_SUDO=1 run_raw_verify "$RAWOK")" "FAILS=0 UNVERIFIED=1" "SKIP 현관 원문 표식"
fi

new_case v-raw-unmounted
cp -R "$RAWOK/mnt" "$RAWOK/root" "$D/"
want_line "$D" >"$D/fstab"
vexpect "원문 미마운트 + 루트 쪽에 사본 경로: FAIL 둘" "$(run_raw_verify "$D")" "FAILS=2" "마운트가 없다" "루트 디스크 쪽에"

new_case v-raw-ro
cp -R "$RAWOK/mnt" "$RAWOK/root" "$D/"
want_line "$D" >"$D/fstab"
printf '%s ext4 ro,relatime bulk-ssd\n' "$DEV" >"$D/state/mounted"
vexpect "원문 ro 마운트 + 사본 경로 있음: rw 아님 FAIL 하나, 루트 디스크 경고 없음" "$(run_raw_verify "$D")" "FAILS=1" \
  "쓰기 가능(rw)이 아니다" '!루트 디스크 쪽에'

new_case v-raw-role
cp -R "$RAWOK/mnt" "$RAWOK/root" "$D/"
want_line "$D" >"$D/fstab"
mounted_now "$D"
cp "$RAWOK/p.first" "$(COPY "$D")/front-raw.json"
vexpect "원문 사본 폴더에 주 역할 표식: FAIL" "$(run_raw_verify "$D")" "FAILS=1" "copy 한 줄이 아니다"

chmod 0750 "$(COPY "$D")"
vexpect "원문 사본 폴더 모드 0750: FAIL" "$(run_raw_verify "$D")" "FAILS=1" "750 directory"

# ------------------------------------------------------------------------------ 연결
# 출력을 다 받은 뒤 grep에 넘긴다. 파이프로 이으면 grep -q가 먼저 끝날 때 pipefail이 실패로 읽는다.
# shellcheck disable=SC2016
if grep -qw check_bulk_ssd <<<"$(bash -c '. "$1/host/verify.sh" && declare -f main' _ "$TMP")"; then
  pass "verify main이 check_bulk_ssd를 부른다"
else
  fail "verify main에 check_bulk_ssd가 없다"
fi
# shellcheck disable=SC2016
if grep -qw check_front_raw <<<"$(bash -c '. "$1/host/verify.sh" && declare -f main' _ "$TMP")"; then
  pass "verify main이 check_front_raw를 부른다"
else
  fail "verify main에 check_front_raw가 없다"
fi
# shellcheck disable=SC2016
if grep -qw front_raw <<<"$(bash -c '. "$1/host/install.sh" && declare -f main' _ "$TMP")"; then
  pass "install main이 --front-raw를 front_raw로 보낸다"
else
  fail "install main에 front_raw가 없다"
fi
# shellcheck disable=SC2016
got="$(bash -c '. "$1/host/lib.sh" && load_cluster prod && printf "%s;" "$FRONT_RAW_HOST_DIR" && load_cluster vm && printf "%s" "$FRONT_RAW_HOST_DIR"' _ "$ROOT" 2>&1)" || true
if [ "$got" = "/var/lib/homelab-bot/front-raw;/var/lib/homelab-bot/front-raw" ]; then
  pass "저장소 값: 운영과 vm의 FRONT_RAW_HOST_DIR는 루트 디스크 /var/lib/homelab-bot/front-raw"
else
  fail "저장소 원문 값이 다르다: ${got}"
fi
# shellcheck disable=SC2016
if grep -qw bulk_ssd <<<"$(bash -c '. "$1/host/install.sh" && declare -f main' _ "$TMP")"; then
  pass "install main이 --bulk-ssd를 bulk_ssd로 보낸다"
else
  fail "install main에 bulk_ssd가 없다"
fi
# shellcheck disable=SC2016
got="$(bash -c '. "$1/host/lib.sh" && load_cluster prod && printf "%s|%s;" "$BULK_SSD_LABEL" "$BULK_MOUNT" && load_cluster vm && printf "%s|%s" "$BULK_SSD_LABEL" "$BULK_MOUNT"' _ "$ROOT" 2>&1)" || true
if [ "$got" = "bulk-ssd|/mnt/bulk;vm-bulk|/mnt/bulk" ]; then
  pass "저장소 값: prod는 bulk-ssd·/mnt/bulk, vm은 vm-bulk·/mnt/bulk(원장 계약 v1 경로는 같고 라벨만 다르다)"
else
  fail "저장소 값이 계약과 다르다: ${got}"
fi

# 0건 통과는 실패다(B.8 E7).
[ "$CASES" -gt 0 ] || { echo "FAIL 시험이 0건이다" >&2; exit 1; }
[ "$FAILS" -eq 0 ] || { echo "host-bulk: ${FAILS}/${CASES} 실패" >&2; exit 1; }
echo "host-bulk: ${CASES}건 통과"
