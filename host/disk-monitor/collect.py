#!/usr/bin/env python3
"""디스크를 많이 쓸 수 있는 자리의 크기. homelab-disk-monitor.timer가 돌린다.

"디스크가 늘었다. 어느 묶음이 늘었나"에 답하려고 GROUPS의 묶음마다 할당된 바이트를 재서 node-exporter textfile
형식으로 쓴다. 표준 라이브러리만 쓴다. 호스트의 /usr/bin/python3로 돌고 설치할 것이 없다.

지표와 로그에는 GROUPS의 묶음 이름만 나간다. 폴더·파일·사용자 이름은 넣지 않는다(공개 저장소, 지표 저장소에 남는다).
읽기 권한이 넓은 채로(CAP_DAC_READ_SEARCH) 일반 사용자가 바꿀 수 있는 폴더를 걷는다. 그래서 경로를 다시 풀지 않고
연 폴더의 fd에서 한 단계씩, 심링크를 따라가지 않고 내려간다.
"""
import argparse
import collections
import errno
import os
import re
import stat
import sys
import tempfile
import time

# (묶음 이름, 시작 폴더들). *는 그 자리의 폴더 하나하나다.
# 다른 묶음의 시작 폴더를 만나면 들어가지 않는다. 그래서 home은 podman·caches를 뺀 나머지, other는 루트 파일시스템의 나머지다.
# 순서에 뜻이 있다. 하드 링크로 묶인 파일은 먼저 재는 묶음에만 들어가고(캐시에서 링크한 node_modules는 caches),
# 시간 상한에 걸리면 뒤의 묶음부터 값이 빠진다.
GROUPS = (
    ("crash", (b"/var/crash",)),
    ("logs", (b"/var/log",)),
    ("kubelet", (b"/var/lib/kubelet",)),
    ("volumes", (b"/var/lib/rancher/k3s/storage",)),
    ("containerd", (b"/var/lib/rancher/k3s/agent/containerd",)),
    ("podman", (b"/home/*/.local/share/containers",)),
    ("caches", (b"/home/*/.cache", b"/home/*/.npm", b"/home/*/.bun/install/cache")),
    ("other", (b"/",)),
    ("home", (b"/home",)),
)

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
# 목록을 읽은 뒤 지워졌거나 다른 종류로 바뀐 항목. 쓰는 중인 폴더에서는 늘 있는 일이라 실패가 아니다.
GONE = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)


class Expired(Exception):
    """시간 상한."""


def expand(root, pattern):
    """시작 폴더 목록. 없으면 빈 목록이고, 있는지조차 읽지 못하면 OSError다."""
    path = root if pattern == b"/" else root.rstrip(b"/") + pattern
    base, star, rest = path.partition(b"/*/")
    if star:
        try:
            with os.scandir(base) as entries:
                candidates = sorted(os.path.join(base, e.name, rest) for e in entries if e.is_dir(follow_symlinks=False))
        except FileNotFoundError:
            return []
    else:
        candidates = [path]
    found = []
    for candidate in candidates:
        try:
            mode = os.lstat(candidate).st_mode
        except (FileNotFoundError, NotADirectoryError):
            continue
        # 경로 중간이 심링크면 실제 자리를 품은 묶음이 센다. 여기서도 세면 두 번이다.
        if stat.S_ISDIR(mode) and os.path.realpath(candidate) == candidate:
            found.append(candidate)
    return found


def foreign_mounts(mountinfo):
    """들어가면 안 되는 마운트 지점을 {부모 폴더: {이름}}으로 낸다.

    장치 번호만 비교하면 같은 파일시스템의 다른 폴더를 다시 붙인 자리를 두 번 센다(kubelet이 파드마다 붙이는 PV).
    systemd가 이 유닛의 읽기 전용 막이로 제자리에 다시 붙인 폴더(/home, /root)는 내용이 원래 자리 것이라 남긴다.
    """
    def unescape(field):
        return re.sub(rb"\\([0-7]{3})", lambda m: bytes([int(m[1], 8)]), field)

    table = {}
    with open(mountinfo, "rb") as lines:
        for line in lines:
            fields = line.split(b" ")
            table[unescape(fields[4])] = (fields[2], unescape(fields[3]))
    foreign = {}
    for point, (dev, source) in table.items():
        if point == b"/":
            continue
        outer = os.path.dirname(point)
        while outer not in table and outer != b"/":
            outer = os.path.dirname(outer)
        outer_dev, outer_source = table.get(outer, (None, b"/"))
        if dev == outer_dev and source == os.path.join(outer_source, os.path.relpath(point, outer)):
            continue
        foreign.setdefault(os.path.dirname(point), set()).add(os.path.basename(point))
    return foreign


def scan(start, skip, seen, check_time):
    """start 아래에 할당된 바이트와 오류 종류별 개수. du -x처럼 st_blocks를 세고 폴더 자신도 센다."""
    total = 0
    errors = collections.Counter()
    device = None
    pending = []  # (fd, 경로, 아직 안 들어간 하위 폴더 이름)

    def enter(name, dir_fd, path):
        """폴더를 열어 파일을 세고 pending에 올린다. start와 다른 파일시스템이면 세지 않는다."""
        nonlocal total, device
        check_time()
        fd = os.open(name, DIR_FLAGS, dir_fd=dir_fd)
        subdirs = []
        pending.append((fd, path, subdirs))
        info = os.fstat(fd)
        if device is None:
            device = info.st_dev
        if info.st_dev != device:
            return
        total += info.st_blocks * 512
        # scandir(fd)의 이름은 str이다.
        hidden = {os.fsdecode(name) for name in skip.get(path, ())}
        with os.scandir(fd) as entries:
            for entry in entries:
                if entry.name in hidden:
                    continue
                try:
                    if entry.is_dir(follow_symlinks=False):
                        subdirs.append(entry.name)
                        continue
                    item = entry.stat(follow_symlinks=False)
                except OSError as error:
                    if error.errno not in GONE:
                        errors[error.errno] += 1
                    continue
                if item.st_dev != device:
                    continue
                if item.st_nlink > 1:
                    inodes = seen.setdefault(device, set())
                    if item.st_ino in inodes:
                        continue
                    inodes.add(item.st_ino)
                total += item.st_blocks * 512

    try:
        try:
            enter(start, None, start)
        except OSError as error:
            errors[error.errno] += 1
            return total, errors
        while pending:
            fd, path, names = pending[-1]
            if not names:
                pending.pop()
                os.close(fd)
                continue
            name = names.pop()
            try:
                enter(name, fd, os.path.join(path, os.fsencode(name)))
            except OSError as error:
                if error.errno not in GONE:
                    errors[error.errno] += 1
    finally:
        for fd, _, _ in pending:
            os.close(fd)
    return total, errors


def measure(root, mountinfo, budget, clock=time.monotonic):
    """묶음마다 (이름, 있음(모르면 None), 바이트(못 쟀으면 None), 끝난 시각, 걸린 초)."""
    deadline = clock() + budget

    def check_time():
        if clock() > deadline:
            raise Expired

    starts, unreadable = {}, {}
    for group, patterns in GROUPS:
        try:
            starts[group] = [path for pattern in patterns for path in expand(root, pattern)]
        except OSError as error:
            starts[group], unreadable[group] = [], error.errno
    results, seen = [], {}
    for group, _ in GROUPS:
        begun = clock()
        total, errors, late = 0, collections.Counter(), False
        if group in unreadable:
            errors[unreadable[group]] += 1
        try:
            # 파드가 뜨고 지면 마운트가 바뀐다. 묶음마다 새로 읽는다.
            skip = foreign_mounts(mountinfo)
            for paths in starts.values():
                for path in paths:
                    skip.setdefault(os.path.dirname(path), set()).add(os.path.basename(path))
            for path in starts[group]:
                size, failed = scan(path, skip, seen, check_time)
                total += size
                errors += failed
        except Expired:
            late = True
        if late:
            print(f"{group}: 시간 상한 {budget:g}초를 넘었다", file=sys.stderr)
        if errors:
            kinds = ", ".join(f"{errno.errorcode.get(code, code)} {count}" for code, count in sorted(errors.items()))
            print(f"{group}: 읽지 못한 항목이 있다({kinds})", file=sys.stderr)
        present = None if group in unreadable else bool(starts[group])
        measured = total if present and not errors and not late else None
        failed = bool(errors) or late
        results.append((group, present, measured, failed, int(time.time()), clock() - begun))
    return results


def render(results, now):
    # 라벨 이름이 name인 까닭: 올리브의 관측 중계는 아는 라벨만 내주고 나머지는 이름까지 뺀다(ukyi-app/olive src/observation/facts.ts LABELS).
    # 표에 없는 이름을 쓰면 올리브는 어느 묶음의 값인지 모르는 숫자만 받는다.
    lines = []
    for name, text, value in (
        ("bytes", "묶음에 할당된 바이트. 이번에 끝까지 잰 묶음만", lambda r: r[2]),
        ("measured_timestamp_seconds", "bytes를 잰 시각", lambda r: r[4] if r[2] is not None else None),
        ("present", "1이면 폴더가 있음, 0이면 없음. 읽지 못해 모르면 줄이 없다", lambda r: None if r[1] is None else int(r[1])),
        ("success", "0이면 읽지 못한 항목이 있거나 시간 상한을 넘음", lambda r: 0 if r[3] else 1),
        ("duration_seconds", "묶음을 재는 데 든 시간", lambda r: f"{r[5]:.1f}"),
    ):
        rows = [(r[0], value(r)) for r in results if value(r) is not None]
        if rows:
            lines += [f"# HELP homelab_disk_group_{name} {text}", f"# TYPE homelab_disk_group_{name} gauge"]
            lines += [f'homelab_disk_group_{name}{{name="{group}"}} {v}' for group, v in rows]
    lines += [
        "# HELP homelab_disk_collect_timestamp_seconds 마지막 실행이 끝난 시각",
        "# TYPE homelab_disk_collect_timestamp_seconds gauge",
        f"homelab_disk_collect_timestamp_seconds {now}",
    ]
    return "\n".join(lines) + "\n"


def write_atomic(path, text):
    """node-exporter가 쓰는 중인 파일을 읽지 않게 같은 디렉터리에서 바꿔 넣는다. node-exporter는 다른 uid라 0644다."""
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".disk_usage.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--budget", type=float, required=True, help="전체 시간 상한(초)")
    parser.add_argument("--root", default="/")
    parser.add_argument("--mountinfo", default="/proc/self/mountinfo")
    args = parser.parse_args()
    results = measure(os.path.realpath(os.fsencode(args.root)), args.mountinfo, args.budget)
    # 못 잰 묶음도 실패로 적어 파일을 바꾼다. 그대로 두면 옛 값이 이번 값처럼 보인다.
    # 파일을 못 쓰면 예외로 끝나 유닛이 failed가 되고 NodeSystemdUnitFailed가 본다.
    write_atomic(args.out, render(results, int(time.time())))


if __name__ == "__main__":
    main()
