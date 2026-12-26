#!/usr/bin/env bash
# 폴더 묶음 크기 수집의 시험. ci가 부른다. root 없이 돈다.
#   수집기(host/disk-monitor/collect.py): 임시 폴더 나무를 --root로 주고, 마운트는 가짜 mountinfo로 알린다.
#   install.sh --disk-monitor, verify.sh check_disk_monitor: 가짜 명령과 임시 경로로 본다.
# 운영 systemd 막이 아래에서 root만 읽는 폴더를 끝까지 재는지는 사람이 sudo로 설치할 때 본다(install.sh가 한 번 재서 결과를 확인한다).
# 실행 틀은 시험마다 서브셸에서 값을 바꿔 서로 섞이지 않게 한다. 바깥으로 새지 않는 것이 의도다.
# shellcheck disable=SC2030,SC2031,SC2034
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COLLECT="$ROOT/host/disk-monitor/collect.py"
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }

TMP="$(realpath "$(mktemp -d)")"
SHM=""
cleanup() {
  # 권한을 뺀 폴더는 그대로는 못 지운다.
  chmod -R u+rwX "$TMP" ${SHM:+"$SHM"}
  rm -rf "$TMP" ${SHM:+"$SHM"}
}
trap cleanup EXIT
ME="$(id -u):$(id -g)"
ME_NAME="$(id -un)"

# ------------------------------------------------------------------------------ 수집기
# 크기는 256KiB를 1로 센다. 묶음마다 다른 2의 거듭제곱을 넣어, 어느 묶음이 어디에 섞여도 합이 달라진다.
# 폴더 자신의 블록(파일시스템마다 0 또는 4KiB)은 반올림에 묻힌다.
put() {
  mkdir -p "$(dirname "$1")"
  head -c $(($2 * 262144)) /dev/zero >"$1"
}

# tree <루트>: 운영과 같은 자리의 폴더 나무. containerd는 두지 않는다(없는 폴더).
tree() {
  local h="$1"
  put "$h/var/crash/dump" 1
  put "$h/var/log/pods/x/0.log" 2
  put "$h/var/lib/kubelet/pods/uid/etc-hosts" 4
  put "$h/var/lib/rancher/k3s/storage/pvc/data" 8
  put "$h/home/secretuser/.local/share/containers/storage/layer" 16
  put "$h/home/secretuser/.cache/a" 12
  put "$h/home/secretuser/.npm/b" 12
  put "$h/home/secretuser/.bun/install/cache/c" 8
  put "$h/root/kept" 64
  put "$h/home/secretuser/secretproject/secretfile" 128
  # 같은 파일시스템의 PV를 kubelet 아래에 다시 붙인 자리(폴더와 파일 하나씩)와 다른 디스크.
  put "$h/var/lib/kubelet/pods/uid/volumes/pv 1/data" 8
  put "$h/var/lib/kubelet/pods/uid/subpath/conf" 8
  put "$h/mnt/bulk/data" 32
  # 다른 묶음의 자리를 가리키는 심링크. 따라가면 두 번 센다.
  mkdir -p "$h/home/other"
  ln -s "$h/home/secretuser/.local" "$h/home/other/.local"
  ln -s "$h/home/secretuser/.cache" "$h/home/other/.cache"
  ln -s "$h/home/secretuser" "$h/var/lib/link"
  # 할당하지 않은 구멍은 디스크를 쓰지 않는다.
  truncate -s 1G "$h/var/crash/sparse"
  {
    printf '1 0 8:1 / / rw - ext4 /dev/a rw\n'
    # systemd ProtectHome=read-only가 제자리에 다시 붙인 모양이다. 내용은 원래 자리 것이다.
    printf '2 1 8:1 %s/home %s/home ro - ext4 /dev/a rw\n' "$h" "$h"
    printf '3 1 8:1 %s/root %s/root ro - ext4 /dev/a rw\n' "$h" "$h"
    printf '4 1 8:1 %s/var/lib/rancher/k3s/storage/pvc %s/var/lib/kubelet/pods/uid/volumes/pv\\0401 rw - ext4 /dev/a rw\n' "$h" "$h"
    printf '5 1 8:1 %s/var/lib/rancher/k3s/storage/pvc/data %s/var/lib/kubelet/pods/uid/subpath/conf rw - ext4 /dev/a rw\n' "$h" "$h"
    printf '6 1 8:2 / %s/mnt/bulk rw - ext4 /dev/b rw\n' "$h"
  } >"$h.mountinfo"
}

# collect <루트> [인자...]: 지표 <루트>.prom, stderr <루트>.err, 종료 코드 <루트>.rc
collect() {
  local h="$1" rc=0
  shift
  python3 -I -B "$COLLECT" --root "$h" --mountinfo "$h.mountinfo" --budget 600 --out "$h.prom" "$@" 2>"$h.err" || rc=$?
  echo "$rc" >"$h.rc"
}

# units <루트> <묶음>: bytes를 256KiB 단위로. 줄이 없으면 "없음".
units() {
  awk -v want="homelab_disk_group_bytes{name=\"$2\"}" '$1 == want { printf "%d", $2 / 262144 + 0.5; n = 1 } END { if (!n) printf "없음" }' "$1.prom"
}
is() {
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: $2 (기대 $3)"; fi
}
# has <설명> <파일> <줄>: 정확히 그 줄이 있어야 한다. hasnot은 그 글자를 포함한 줄이 없어야 한다.
has() {
  if grep -qxF -- "$3" "$2"; then pass "$1"; else fail "$1: 줄 없음: $3 / $(cat "$2")"; fi
}
hasnot() {
  if grep -qF -- "$3" "$2"; then fail "$1: 있으면 안 됨: $3"; else pass "$1"; fi
}
ok_line() { printf 'homelab_disk_group_success{name="%s"} %s' "$1" "$2"; }
present_line() { printf 'homelab_disk_group_present{name="%s"} %s' "$1" "$2"; }

H="$TMP/ok"
tree "$H"
collect "$H"
is "정상: 종료 코드" "$(cat "$H.rc")" 0
is "crash: 할당한 만큼만 센다(구멍 제외)" "$(units "$H" crash)" 1
is "logs" "$(units "$H" logs)" 2
is "kubelet: 다시 붙인 PV(폴더, 파일)를 세지 않는다" "$(units "$H" kubelet)" 4
is "volumes" "$(units "$H" volumes)" 8
is "podman: 심링크로 이어진 다른 홈에서 또 세지 않는다" "$(units "$H" podman)" 16
is "caches: 세 폴더의 합" "$(units "$H" caches)" 32
is "other: 다른 묶음과 다른 디스크를 뺀 나머지, 제자리에 다시 붙은 폴더는 센다" "$(units "$H" other)" 64
is "home: podman·caches를 뺀 나머지" "$(units "$H" home)" 128
is "없는 폴더: 바이트 줄이 없다" "$(units "$H" containerd)" 없음
has "없는 폴더: 없다고 적는다" "$H.prom" "$(present_line containerd 0)"
has "없는 폴더: 실패가 아니다" "$H.prom" "$(ok_line containerd 1)"
has "있는 폴더: 있다고 적는다" "$H.prom" "$(present_line home 1)"
has "있는 폴더: 성공" "$H.prom" "$(ok_line home 1)"
is "없는 폴더: 잰 시각이 없다" "$(grep -c 'measured_timestamp_seconds{name="containerd"}' "$H.prom" || true)" 0
for name in 'homelab_disk_group_measured_timestamp_seconds{name="home"}' homelab_disk_collect_timestamp_seconds; do
  ts="$(awk -v want="$name" '$1 == want { print $2 }' "$H.prom")"
  if [ -n "$ts" ] && [ $(($(date +%s) - ts)) -le 600 ]; then pass "$name: 지금 시각"; else fail "$name: ${ts:-없음}"; fi
done
is "묶음마다 걸린 시간을 적는다" "$(grep -cE '^homelab_disk_group_duration_seconds\{name="[a-z]+"\} [0-9]+\.[0-9]$' "$H.prom")" 9
is "파일 0644(node-exporter가 다른 uid로 읽는다)" "$(stat -c %a "$H.prom")" 644
bad_lines="$(grep -vE '^(# (HELP|TYPE) homelab_disk_[a-z_]+ .+|homelab_disk_group_[a-z_]+\{name="(crash|logs|kubelet|volumes|containerd|podman|caches|other|home)"\} [0-9]+(\.[0-9])?|homelab_disk_collect_timestamp_seconds [0-9]+)$' "$H.prom" || true)"
is "textfile 형식이고 라벨은 정해 둔 묶음 이름뿐이다" "$bad_lines" ""

# 이름 바꾸기로 넣으면 inode가 바뀐다. 제자리에 쓰면 그대로다.
before="$(stat -c %i "$H.prom")"
collect "$H"
if [ "$(stat -c %i "$H.prom")" != "$before" ]; then pass "결과 파일을 통째로 바꿔 넣는다"; else fail "결과 파일을 제자리에서 고쳐 썼다"; fi
is "임시 파일을 남기지 않는다" "$(find "$TMP" -maxdepth 1 -name '.disk_usage.*' | wc -l)" 0

# 하드 링크: 캐시의 파일을 작업 폴더에 링크하고, 작업 폴더 안에서도 한 번 더 링크한다.
H="$TMP/links"
tree "$H"
ln "$H/home/secretuser/.cache/a" "$H/home/secretuser/secretproject/linked"
ln "$H/home/secretuser/secretproject/secretfile" "$H/home/secretuser/secretproject/again"
collect "$H"
is "하드 링크: 먼저 재는 caches에 한 번" "$(units "$H" caches)" 32
is "하드 링크: home에서 다시 세지 않는다" "$(units "$H" home)" 128

H="$TMP/empty"
mkdir "$H"
printf '1 0 8:1 / / rw - ext4 /dev/a rw\n' >"$H.mountinfo"
collect "$H"
is "빈 루트: 있는 것은 other 하나다" "$(grep -c '^homelab_disk_group_present{.*} 1$' "$H.prom")" 1
is "빈 루트: 바이트도 other 하나다" "$(grep -c '^homelab_disk_group_bytes{' "$H.prom")" 1
is "빈 루트: 실패가 없다" "$(grep -c '^homelab_disk_group_success{.*} 0$' "$H.prom" || true)" 0

if [ "$(id -u)" -eq 0 ]; then
  echo "SKIP 읽기 실패: root는 권한을 뺀 폴더도 읽는다" >&2
else
  H="$TMP/denied"
  tree "$H"
  mkdir "$H/home/secretuser/secretproject/secretclosed"
  chmod 000 "$H/home/secretuser/secretproject/secretclosed"
  collect "$H"
  has "읽기 실패: 실패로 적는다" "$H.prom" "$(ok_line home 0)"
  is "읽기 실패: 덜 센 값을 내지 않는다" "$(units "$H" home)" 없음
  has "읽기 실패: 폴더는 있다" "$H.prom" "$(present_line home 1)"
  is "읽기 실패: 다른 묶음은 그대로다" "$(units "$H" other)" 64
  is "읽기 실패: 유닛은 성공" "$(cat "$H.rc")" 0
  has "읽기 실패: 종류와 개수를 로그에 적는다" "$H.err" "home: 읽지 못한 항목이 있다(EACCES 1)"
  chmod 000 "$H/home/secretuser"
  collect "$H"
  has "있는지도 모름: 실패로 적는다" "$H.prom" "$(ok_line podman 0)"
  is "있는지도 모름: 없음(0)이라고 하지 않는다" "$(grep -c 'present{name="podman"}' "$H.prom" || true)" 0
fi

# 시작 폴더 자신이나 그 위에 다른 파일시스템이 붙은 경우. 홈은 하나만 다른 디스크다.
H="$TMP/startmounts"
tree "$H"
put "$H/home/moved/.cache/a" 256
{
  printf '7 1 8:2 / %s/var/crash rw - ext4 /dev/b rw\n' "$H"
  printf '8 1 8:1 %s/var/lib/kubelet %s/var/log rw - ext4 /dev/a rw\n' "$H" "$H"
  printf '9 2 8:3 / %s/home/moved rw - ext4 /dev/c rw\n' "$H"
} >>"$H.mountinfo"
collect "$H"
is "시작 폴더에 붙은 다른 디스크: 바이트가 없다" "$(units "$H" crash)" 없음
has "시작 폴더에 붙은 다른 디스크: 루트 디스크에는 없다고 적는다" "$H.prom" "$(present_line crash 0)"
has "시작 폴더에 붙은 다른 디스크: 실패가 아니다" "$H.prom" "$(ok_line crash 1)"
has "시작 폴더에 붙은 다른 디스크: 뺀 수를 로그에 적는다" "$H.err" "crash: 다른 파일시스템이 붙은 자리를 뺐다(1)"
is "시작 폴더에 다시 붙인 다른 묶음: 두 번 세지 않는다" "$(units "$H" logs)/$(units "$H" kubelet)" 없음/4
is "시작 폴더의 위에 붙은 다른 디스크: 그 홈만 빠진다" "$(units "$H" caches)/$(units "$H" home)" 32/128
is "시작 폴더에 붙은 다른 디스크: 나머지로도 세지 않는다" "$(units "$H" other)" 64

# 후보 하나가 잘못돼도 다른 홈의 캐시는 caches에 남는다.
H="$TMP/loop"
tree "$H"
ln -s .bun "$H/home/other/.bun"
collect "$H"
is "자기 자신을 가리키는 심링크: 다른 홈의 캐시가 home으로 옮겨 가지 않는다" "$(units "$H" caches)/$(units "$H" home)" 32/128

# 시간 상한. 앞 실행의 결과가 있는 자리에서 다시 돌린다.
H="$TMP/late"
tree "$H"
collect "$H"
is "시간 상한: 앞 실행은 값을 냈다" "$(units "$H" home)" 128
collect "$H" --budget 0
is "시간 상한: 앞 값을 다시 내지 않는다" "$(grep -c '^homelab_disk_group_bytes{' "$H.prom" || true)" 0
is "시간 상한: 잰 시각도 없다" "$(grep -c '^homelab_disk_group_measured_timestamp_seconds{' "$H.prom" || true)" 0
has "시간 상한: 실패로 적는다" "$H.prom" "$(ok_line home 0)"
has "시간 상한: 로그" "$H.err" "home: 시간 상한 0초를 넘었다"
is "시간 상한: 유닛은 성공" "$(cat "$H.rc")" 0

for H in "$TMP"/*.prom "$TMP"/*.err; do
  leak="$(grep -E "secret|$TMP|$ME_NAME" "$H" || true)"
  is "$(basename "$H"): 폴더·파일·사용자 이름과 경로가 없다" "$leak" ""
done

rc=0
python3 -I -B "$COLLECT" --root "$TMP/empty" --mountinfo "$TMP/empty.mountinfo" --budget 600 --out "$TMP/no/such/out.prom" 2>"$TMP/noout.log" || rc=$?
# 인자 오류는 종료 2다. 쓰는 데서 난 실패인지 오류 종류로 가린다.
is "파일을 못 쓰면 실패로 끝난다(NodeSystemdUnitFailed가 본다)" "$rc $(tail -n 1 "$TMP/noout.log" | cut -d : -f 1)" "1 FileNotFoundError"

# 걷는 도중에 바뀌는 일과 장치 경계는 함수를 직접 불러 본다.
# /dev/shm은 /dev와 다른 파일시스템이라 root 없이 쓸 수 있는 진짜 경계다. 마운트 목록을 비워 장치 번호 비교만 남긴다.
SHM="$(mktemp -d /dev/shm/host-disk-monitor.XXXXXX)"
head -c 8388608 /dev/zero >"$SHM/f"
# 넘어가서 걸으면 EACCES가 하나 는다. 세지 않더라도 남의 파일시스템(네트워크 디스크일 수 있다)을 걷지 않아야 한다.
mkdir -m 000 "$SHM/closed"
mkdir -p "$TMP/race"
cat >"$TMP/inner.py" <<'EOF'
import errno, importlib.util, os, shutil, sys
spec = importlib.util.spec_from_file_location("collect", sys.argv[1])
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
base = os.fsencode(sys.argv[2])


def check(name, good, detail):
    print(("ok   " if good else "FAIL ") + name + ("" if good else f": {detail}"))


def put(path, size):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(b"\0" * size)


assert os.stat("/dev").st_dev != os.stat("/dev/shm").st_dev, "/dev/shm이 따로 붙은 파일시스템이 아니다"


def scan(start, skip, tick):
    fd = os.open(start, c.DIR_FLAGS)
    try:
        return c.scan(start, fd, set(), skip, os.fstat(fd).st_dev, set(), tick)
    finally:
        os.close(fd)


total, errors = scan(b"/dev", {}, lambda: None)
check("다른 파일시스템의 파일을 세지 않는다(장치 번호)", total < 8388608, total)
_, expected = scan(b"/dev", {b"/dev": {b"shm"}}, lambda: None)
check("다른 파일시스템을 걷지 않는다(장치 번호)", errors == expected, (errors, expected))


real_open, real_scandir = os.open, os.scandir


def during(root, act):
    """목록을 읽은 뒤 하위 폴더를 처음 열기 직전에 act를 한다."""
    todo = [act]

    def opening(name, *args, **kwargs):
        if name in ("a", "b") and todo:
            todo.pop()()
        return real_open(name, *args, **kwargs)
    os.open = opening
    try:
        return scan(root, {}, lambda: None)
    finally:
        os.open = real_open
        assert not todo, "하위 폴더를 열지 않았다"


root = base + b"/gone"
put(root + b"/a/f", 1048576)
put(root + b"/b/f", 1048576)
total, errors = during(root, lambda: [shutil.rmtree(root + b"/a"), shutil.rmtree(root + b"/b")])
check("도중에 사라진 폴더는 실패가 아니다", not errors and total < 1048576, (total, errors))

root = base + b"/swap"
put(base + b"/target/f", 1048576)
os.makedirs(root + b"/a")
total, errors = during(root, lambda: [os.rmdir(root + b"/a"), os.symlink(base + b"/target", root + b"/a")])
check("도중에 심링크로 바뀐 폴더를 따라가지 않는다", not errors and total < 1048576, (total, errors))

# 시작 폴더 위의 폴더를 심링크로 바꾸는 일을 시계를 읽는 순간마다 한 번씩 넣어 본다. 시작 폴더를 찾은 직후도 그 가운데 있다.
# 따라가면 남의 작업 폴더 크기(4MiB)가 podman으로 나간다. 옮긴 제 저장소(2MiB)는 podman이나 home 한쪽에만 들어가야 한다.
wrong, step, measured = [], 0, 0
while True:
    step += 1
    host = base + b"/chain%d" % step
    put(host + b"/home/a/.local/share/containers/f", 2097152)
    put(host + b"/home/b/work/share/containers/f", 4194304)
    calls = [0]

    def clock():
        calls[0] += 1
        if calls[0] == step:
            os.rename(host + b"/home/a/.local", host + b"/home/a/moved")
            os.symlink(host + b"/home/b/work", host + b"/home/a/.local")
        return 0
    rows = {r[0]: (r[2] or 0) // 1048576 for r in c.measure(host, sys.argv[3], 1, clock)}
    shutil.rmtree(host)
    if calls[0] < step:
        break
    measured += rows["podman"] == 2
    if (rows["podman"], rows["home"]) not in ((2, 4), (0, 6)):
        wrong.append((step, rows["podman"], rows["home"]))
check("시작 폴더의 위가 심링크로 바뀌어도 다른 홈을 podman으로 세지 않는다", not wrong and measured, (wrong, measured))

# 시작 폴더 하나를 여는 것만 한 번 실패한다. 다시 열면 되므로 home의 순회에서는 오류가 나지 않는다.
host = base + b"/flaky"
put(host + b"/home/a/.cache/f", 1048576)
put(host + b"/home/b/.npm/f", 1048576)
put(host + b"/home/b/.local/share/containers/f", 1048576)
put(host + b"/opt/f", 1048576)
broken = [b".npm"]


def failing(name, *args, **kwargs):
    if os.fsencode(name) in broken:
        broken.remove(os.fsencode(name))
        raise OSError(errno.EIO, "")
    return real_open(name, *args, **kwargs)


os.open = failing
rows = {r[0]: r for r in c.measure(host, sys.argv[3], 600)}
os.open = real_open
check("시작 폴더 하나를 못 열면 그 묶음은 실패다", rows["caches"][1:4] == (True, None, True), rows["caches"])
check("시작 폴더 하나를 못 열면 그 자리를 품은 묶음도 실패다", rows["home"][1:4] == (True, None, True), rows["home"])
check("시작 폴더 하나를 못 열어도 다른 묶음은 값을 낸다", (rows["podman"][2] or 0) >= 1048576 and (rows["other"][2] or 0) >= 1048576, rows)

# 앞 후보를 연 뒤 다음 후보를 열기 직전에 앞 폴더를 다음 이름으로 옮긴다. 같은 폴더가 두 이름으로 열린다.
for label, source, target, twice in (
    ("같은 묶음", b".cache", b".npm", ("caches",)),
    ("다른 묶음", b".local/share/containers", b".cache", ("podman", "caches")),
):
    host = base + b"/renamed-" + target
    put(host + b"/home/a/" + source + b"/f", 1048576)
    put(host + b"/home/a/work/f", 2097152)
    put(host + b"/opt/f", 4194304)
    todo = [target]

    def renaming(name, *args, **kwargs):
        if name in todo:
            todo.remove(name)
            os.rename(host + b"/home/a/" + source, host + b"/home/a/" + target)
        return real_open(name, *args, **kwargs)
    os.open = renaming
    rows = {r[0]: r for r in c.measure(host, sys.argv[3], 600)}
    os.open = real_open
    assert not todo, "다음 후보를 열지 않았다"
    check(f"두 이름으로 열린 시작 폴더({label}): 그 폴더를 연 묶음은 실패다", all(rows[group][1:4] == (True, None, True) for group in twice), rows)
    rest = [(rows[group][2] or 0) // 1048576 for group in ("home", "other")]
    check(f"두 이름으로 열린 시작 폴더({label}): 나머지 묶음은 제 값을 낸다", rest == [2, 4], rest)

# 폴더 항목을 하나 읽을 때마다 1초 가는 시계다. 항목이 많은 폴더 하나가 상한을 넘긴다.
host = base + b"/partial"
put(host + b"/var/crash/f", 1048576)
for number in range(3000):
    put(host + b"/home/u/%d" % number, 0)
now = [0]


class Slow:
    def __init__(self, path):
        self.entries = real_scandir(path)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.entries.close()

    def __iter__(self):
        for entry in self.entries:
            now[0] += 1
            yield entry


os.scandir = Slow
rows = {r[0]: r for r in c.measure(host, sys.argv[3], 100, lambda: now[0])}
os.scandir = real_scandir
check("시간 상한 전에 잰 묶음은 값을 낸다", rows["crash"][2] is not None and not rows["crash"][3], rows["crash"])
check("시간 상한에 걸린 묶음만 값이 없다", rows["home"][2] is None and rows["home"][3], rows["home"])
check("한 폴더 안에서도 시간 상한에 멈춘다", rows["home"][5] < 1000, rows["home"][5])

host = base + b"/crowded"
for number in range(3000):
    put(host + b"/home/%d" % number, 0)
now[0] = 0
os.scandir = Slow
rows = {r[0]: r for r in c.measure(host, sys.argv[3], 100, lambda: now[0])}
os.scandir = real_scandir
check("시작 폴더를 찾는 동안에도 시간 상한에 멈춘다", now[0] < 1000, now[0])
check("찾다가 멈춘 묶음은 없음이 아니라 모름이다", rows["podman"][1:4] == (None, None, True), rows["podman"])
EOF
inner="$(python3 -I -B "$TMP/inner.py" "$COLLECT" "$TMP/race" "$TMP/empty.mountinfo" 2>"$TMP/inner.log")" \
  || inner+=$'\n'"FAIL 안쪽 시험이 끝까지 돌지 않았다: $(cat "$TMP/inner.log")"
while IFS= read -r line; do
  case "$line" in
    "ok   "*) pass "${line#ok   }" ;;
    *) fail "$line" ;;
  esac
done <<<"$inner"
is "안쪽 시험의 수" "$(grep -c '^ok   ' <<<"$inner" || true)" 17

# --------------------------------------------------------------------------- 가짜 명령
# 상태는 STUB_STATE 아래 파일이다. enabled·active: 타이머에 대한 systemctl 답, service: 서비스의 is-failed 답, start_fail: 있으면 start 실패, prom: start가 결과 파일로 복사할 내용.
STUB="$TMP/stub"
mkdir -p "$STUB"
cat >"$STUB/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >>"$STUB_LOG"
case "$1" in
  is-enabled) cat "$STUB_STATE/enabled"; [ "$(cat "$STUB_STATE/enabled")" = enabled ] ;;
  is-active) cat "$STUB_STATE/active"; [ "$(cat "$STUB_STATE/active")" = active ] ;;
  is-failed) [ "$2" = homelab-disk-monitor.service ] || exit 9; cat "$STUB_STATE/service"; [ "$(cat "$STUB_STATE/service")" = failed ] ;;
  daemon-reload | enable) ;;
  start)
    [ ! -e "$STUB_STATE/start_fail" ] || exit 1
    cp "$STUB_STATE/prom" "$STUB_PROM"
    ;;
  *) exit 9 ;;
esac
EOF
cat >"$STUB/useradd" <<'EOF'
#!/usr/bin/env bash
echo "useradd $*" >>"$STUB_LOG"
EOF
chmod +x "$STUB"/*

# prom <home 성공 0|1> <몇 초 전>
prom() {
  printf 'homelab_disk_group_bytes{name="crash"} 4096\nhomelab_disk_group_present{name="containerd"} 0\n'
  printf 'homelab_disk_group_success{name="crash"} 1\nhomelab_disk_group_success{name="home"} %s\n' "$1"
  printf 'homelab_disk_collect_timestamp_seconds %s\n' "$(($(date +%s) - $2))"
}

new_case() {
  local d="$TMP/$1"
  mkdir -p "$d/state" "$d/units" "$d/data"
  : >"$d/log"
  echo enabled >"$d/state/enabled"
  echo active >"$d/state/active"
  echo inactive >"$d/state/service"
  prom 1 0 >"$d/state/prom"
  printf '%s' "$d"
}

set_paths() {
  local d="$1"
  DISK_MONITOR_USER="$ME_NAME"
  DISK_MONITOR_DIR="$d/data/out"
  DISK_MONITOR_DIR_OWNER="$ME"
  DISK_MONITOR_PROM="$d/data/out/disk_usage.prom"
  DISK_MONITOR_LIB="$d/lib"
  DISK_MONITOR_UNIT_DIR="$d/units"
  DISK_MONITOR_FILE_OWNER="$ME"
  DISK_MONITOR_PYTHON="$(command -v python3)"
  TMPD="$d/tmpd"
  mkdir -p "$TMPD"
}

run_install() {
  local d="$1" rc=0
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log" STUB_PROM="$d/data/out/disk_usage.prom"
    # shellcheck source=../host/install.sh
    . "$ROOT/host/install.sh"
    load_cluster "${CLUSTER_NAME:-prod}"
    set_paths "$d"
    [ -z "${NEW_USER:-}" ] || DISK_MONITOR_USER="$NEW_USER"
    [ -z "${NO_PYTHON:-}" ] || DISK_MONITOR_PYTHON="$d/no-python"
    disk_monitor
  ) >"$d/out" 2>&1 || rc=$?
  echo "$rc" >"$d/rc"
}

run_verify() {
  local d="$1" rc=0
  (
    export PATH="$STUB:$PATH" STUB_STATE="$d/state" STUB_LOG="$d/log"
    # shellcheck source=../host/verify.sh
    . "$ROOT/host/verify.sh"
    load_cluster prod
    set_paths "$d"
    check_disk_monitor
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

# ------------------------------------------------------------------------------ install
D="$(new_case first)"
run_install "$D"
expect "설치: 통과, 타이머를 켜고 한 번 잰다" "$D" rc:0 "log:systemctl daemon-reload" "log:systemctl enable --now homelab-disk-monitor.timer" \
  "log:systemctl start homelab-disk-monitor.service" "out:설치 완료" "!log:useradd"
if cmp -s "$COLLECT" "$D/lib/collect.py" \
  && cmp -s "$ROOT/host/disk-monitor/homelab-disk-monitor.service" "$D/units/homelab-disk-monitor.service" \
  && cmp -s "$ROOT/host/disk-monitor/homelab-disk-monitor.timer" "$D/units/homelab-disk-monitor.timer"; then
  pass "설치: 파일이 Git과 같다"
else
  fail "설치: 파일이 Git과 다르다"
fi
is "설치: 모드(수집기, 유닛, 출력 디렉터리)" \
  "$(stat -c %a "$D/lib/collect.py" "$D/units/homelab-disk-monitor.service" "$D/data/out" | paste -sd ' ')" "755 644 755"
run_verify "$D"
expect "verify: 설치 뒤 통과. 없는 폴더는 실패가 아니다" "$D" rc:0 "out:homelab-disk-monitor.timer enabled, active" "out:결과가 최근 것이고 실패가 없다" "!out:FAIL"
run_install "$D"
expect "설치: 다시 돌려도 통과" "$D" rc:0 "out:설치 완료"

D="$(new_case vm)"
CLUSTER_NAME=vm run_install "$D"
expect "설치(VM): 같은 단계를 돈다" "$D" rc:0 "log:systemctl enable --now homelab-disk-monitor.timer"

D="$(new_case newuser)"
NEW_USER=homelab-no-such-user-for-test run_install "$D"
expect "설치: 사용자가 없으면 시스템 사용자로 만든다" "$D" rc:0 \
  "log:useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin homelab-no-such-user-for-test"

D="$(new_case nopython)"
NO_PYTHON=1 run_install "$D"
expect "설치: 파이썬이 없으면 아무것도 깔지 않고 멈춘다" "$D" rc:1 "out:no-python" "!log:systemctl"
if [ ! -e "$D/lib" ]; then pass "설치: 파이썬이 없으면 파일이 없다"; else fail "설치: 파이썬이 없는데 파일이 깔렸다"; fi

D="$(new_case startfail)"
touch "$D/state/start_fail"
run_install "$D"
OFF="끄기: sudo systemctl disable --now homelab-disk-monitor.timer && sudo systemctl stop homelab-disk-monitor.service && sudo rm -f $D/data/out/disk_usage.prom"
expect "설치: 수집기가 실패하면 멈추고, 남은 타이머와 끄는 차례를 알린다" "$D" rc:1 "out:homelab-disk-monitor.service가 실패했다" \
  "out:homelab-disk-monitor.timer는 켜진 채라" "out:$OFF"

D="$(new_case badresult)"
prom 0 0 >"$D/state/prom"
run_install "$D"
expect "설치: 끝까지 못 잰 묶음이 있으면 멈추고, 남은 타이머를 알린다" "$D" rc:1 "out:끝까지 재지 못한 묶음: home" "out:homelab-disk-monitor.timer는 켜진 채라"

# ------------------------------------------------------------------------------- verify
installed() {
  local d
  d="$(new_case "$1")"
  run_install "$d"
  printf '%s' "$d"
}

D="$(new_case v-none)"
run_verify "$D"
expect "verify: 설치 전이면 실패하고 명령을 알린다" "$D" rc:1 "out:disk_usage.prom가 없다" "out:sudo host/install.sh --cluster prod --disk-monitor"

D="$(installed v-timer)"
echo disabled >"$D/state/enabled"
run_verify "$D"
expect "verify: 타이머가 꺼져 있으면 실패" "$D" rc:1 "out:enabled·active가 아니다(disabled"

# 타이머도 결과 파일도 멀쩡해 보이는 채로 마지막 실행만 실패한 경우다.
D="$(installed v-service)"
echo failed >"$D/state/service"
run_verify "$D"
expect "verify: 마지막 실행이 실패했으면 실패" "$D" rc:1 "out:homelab-disk-monitor.service의 마지막 실행이 실패했다" "out:결과가 최근 것이고 실패가 없다"
: >"$D/state/service"
run_verify "$D"
expect "verify: 서비스 상태를 못 읽으면 통과가 아니다" "$D" rc:1 "out:homelab-disk-monitor.service의 상태를 읽지 못했다"

D="$(installed v-drift)"
printf '# 손으로 고침\n' >>"$D/lib/collect.py"
run_verify "$D"
expect "verify: 수집기가 Git과 다르면 실패" "$D" rc:1 "out:collect.py가 없거나"

D="$(installed v-stale)"
prom 1 50000 >"$D/data/out/disk_usage.prom"
run_verify "$D"
expect "verify: 결과가 오래되면 실패" "$D" rc:1 "out:결과가 46800초보다 오래됐다"

D="$(installed v-nobytes)"
grep -v '^homelab_disk_group_bytes' "$D/state/prom" >"$D/data/out/disk_usage.prom"
run_verify "$D"
expect "verify: 잰 묶음이 하나도 없으면 실패" "$D" rc:1 "out:크기를 잰 묶음이 하나도 없다"

D="$(installed v-nosuccess)"
grep -v '^homelab_disk_group_success' "$D/state/prom" >"$D/data/out/disk_usage.prom"
run_verify "$D"
expect "verify: 성공 여부를 적은 줄이 없으면 실패" "$D" rc:1 "out:성공 여부를 적은 줄이 없다" "!out:크기를 잰 묶음이 하나도 없다"

# 결과 파일은 수집기 계정이 쓴다. 그 계정이 쓴 글자가 root로 도는 install·verify의 터미널을 조작하면 안 된다.
D="$(installed v-ctrl)"
{
  prom 1 0
  printf 'homelab_disk_group_success{name="ho\033]0;x\007me"} 0\n'
} >"$D/data/out/disk_usage.prom"
run_verify "$D"
expect "verify: 모양이 다른 묶음 이름은 고정 문구로 알린다" "$D" rc:1 "out:끝까지 재지 못한 묶음: (이름 형식 밖)" "!out:$(printf '\033')"

# ------------------------------------------------------------------------- 사본끼리의 짝
# 유닛과 node-exporter에는 경로가, 런북에는 묶음 이름이 글자로 있다.
pairs="$(
  . "$ROOT/host/lib.sh"
  unit="$ROOT/host/disk-monitor/${DISK_MONITOR_SERVICE}"
  value() { sed -n "s/^$1=//p" "$unit"; }
  [ "$(value User)" = "$DISK_MONITOR_USER" ] || echo User
  [ "$(value Group)" = "$DISK_MONITOR_USER" ] || echo Group
  [ "$(value ReadWritePaths)" = "$DISK_MONITOR_DIR" ] || echo ReadWritePaths
  budget="$(sed -nE 's/^ExecStart=.* --budget ([0-9]+) .*/\1/p' "$unit")"
  [ "$(value ExecStart)" = "$DISK_MONITOR_PYTHON $DISK_MONITOR_LIB/collect.py --budget $budget --out $DISK_MONITOR_PROM" ] || echo ExecStart
  [ "$budget" -lt "$(value TimeoutStartSec)" ] || echo "budget이 TimeoutStartSec보다 짧지 않다"
  # 재려는 폴더를 빈 폴더로 가리는 막이. 켜면 0에 가까운 값이 성공으로 나간다.
  [ "$(value ProtectHome)" = read-only ] || echo ProtectHome
  grep -E '^(PrivateTmp|ProtectKernelModules|InaccessiblePaths|TemporaryFileSystem|PrivateUsers|RootDirectory|DynamicUser)=' "$unit" || true
  [ "$(value AmbientCapabilities)/$(value CapabilityBoundingSet)" = CAP_DAC_READ_SEARCH/CAP_DAC_READ_SEARCH ] || echo "권한이 읽기 하나가 아니다"
  [ "$(value SuccessExitStatus)" = SIGTERM ] || echo "도는 중에 멈추면 유닛이 failed가 된다"
  hours="$(sed -nE 's/^OnUnitActiveSec=([0-9]+)h$/\1/p' "$ROOT/host/disk-monitor/${DISK_MONITOR_TIMER}")"
  [ $((hours * 7200 + $(value TimeoutStartSec))) -le "$DISK_MONITOR_MAX_AGE" ] || echo "DISK_MONITOR_MAX_AGE가 타이머 두 번보다 짧다"
  glob="$(sed -n 's/^ *- --collector\.textfile\.directory=\/host\/root//p' "$ROOT/platform/observability/stack/node-exporter.yaml")"
  for dir in "$TLS_MONITOR_DIR" "$DISK_MONITOR_DIR"; do
    # Go의 글롭 *는 /를 넘지 않는다. 폴더 이름만 견준다.
    # shellcheck disable=SC2053  # 오른쪽은 글롭이다
    [ "$(dirname "$dir")" = "$(dirname "$glob")" ] && [[ "$(basename "$dir")" == $(basename "$glob") ]] || echo "node-exporter가 ${dir}를 읽지 않는다"
  done
)"
is "유닛·타이머·node-exporter가 lib.sh 값과 맞는다" "$pairs" ""
is "런북 disk.md의 끄는 명령이 install.sh의 안내와 같다" \
  "$(sed -n '/^  sudo systemctl disable --now homelab-disk-monitor.timer$/,/^  ```$/s/^  \(sudo .*\)/\1/p' "$ROOT/docs/runbooks-public/disk.md" | paste -sd '&' | sed 's/&/ \&\& /g')" \
  "$(. "$ROOT/host/lib.sh"; disk_monitor_off_command)"
# shellcheck disable=SC2016  # 백틱은 마크다운 글자다
is "런북 disk.md의 묶음 표가 수집기 목록과 같다" \
  "$(sed -n '/^| 묶음 |/,/^$/s/^| `\([a-z]*\)` |.*/\1/p' "$ROOT/docs/runbooks-public/disk.md" | sort | paste -sd ' ')" \
  "caches containerd crash home kubelet logs other podman volumes"

printf 'host-disk-monitor: '
if [ "$FAILS" -eq 0 ]; then
  echo "${CASES}건 통과"
else
  echo "${FAILS}/${CASES}건 실패" >&2
  exit 1
fi
