#!/usr/bin/env python3
"""디스크를 많이 쓸 수 있는 자리의 크기. homelab-disk-monitor.timer가 돌린다.

"디스크가 늘었다. 어느 묶음이 늘었나"에 답하려고 GROUPS의 묶음마다 할당된 바이트를 재서 node-exporter textfile
형식으로 쓴다. 표준 라이브러리만 쓴다. 호스트의 /usr/bin/python3로 돌고 설치할 것이 없다.

지표와 로그에는 GROUPS의 묶음 이름만 나간다. 폴더·파일·사용자 이름은 넣지 않는다(공개 저장소, 지표 저장소에 남는다).
읽기 권한이 넓은 채로(CAP_DAC_READ_SEARCH) 일반 사용자가 바꿀 수 있는 폴더를 걷는다. 그래서 경로를 다시 풀지 않는다. 시작 폴더부터
루트의 fd에서 한 단계씩, 심링크를 따라가지 않고 열고, 그렇게 연 fd로 걷는다.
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
# 다른 묶음의 시작 폴더를 만나면 세지 않는다. 그래서 home은 podman·caches를 뺀 나머지, other는 루트 파일시스템의 나머지다.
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
# 없거나, 목록을 읽은 뒤 지워졌거나, 폴더가 아니다(심링크 포함). 쓰는 중인 폴더에서는 늘 있는 일이라 실패가 아니다.
GONE = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)


class Expired(Exception):
    """시간 상한."""


class Found:
    """한 묶음의 시작 폴더를 찾은 결과. 후보 하나의 실패가 다른 후보를 지우지 않게 따로 둔다."""

    def __init__(self):
        self.opened = []  # (경로, fd, inode)
        self.failed = []  # (열지 못한 경로, errno)
        self.outside = 0  # 다른 파일시스템이 붙어 있어 뺀 자리
        self.late = False


def find(root, root_fd, device, patterns, foreign, check_time):
    """시작 폴더를 찾아 연 채로 낸다. fd는 부른 쪽이 닫는다.

    심링크를 지나야 닿는 자리는 없는 것으로 본다. 실제 자리를 품은 묶음이 센다.
    """
    found = Found()

    def descend(path, fd, parts):
        """path를 연 fd에서 parts를 따라 내려간다. fd는 여기서 닫거나 found에 넘긴다."""
        try:
            check_time()
            info = os.fstat(fd)
            if info.st_dev != device:
                found.outside += 1
                return
            if not parts:
                found.opened.append((path, fd, info.st_ino))
                fd = None
                return
            names = parts[:1]
            if names == [b"*"]:
                try:
                    names = []
                    with os.scandir(fd) as entries:
                        for entry in entries:
                            check_time()
                            names.append(os.fsencode(entry.name))
                    names.sort()
                except OSError as error:
                    found.failed.append((path, error.errno))
                    return
            for name in names:
                # 붙은 파일시스템은 열기 전에 뺀다. 답하지 않는 네트워크 디스크면 여는 데서 멈춘다.
                if name in foreign.get(path, ()):
                    found.outside += 1
                    continue
                child = os.path.join(path, name)
                try:
                    child_fd = os.open(name, DIR_FLAGS, dir_fd=fd)
                except OSError as error:
                    if error.errno not in GONE:
                        found.failed.append((child, error.errno))
                    continue
                descend(child, child_fd, parts[1:])
        finally:
            if fd is not None:
                os.close(fd)

    try:
        for pattern in patterns:
            descend(root, os.dup(root_fd), [part for part in pattern.split(b"/") if part])
    except Expired:
        found.late = True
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


def scan(start, start_fd, others, skip, device, seen, check_time):
    """start를 연 start_fd 아래에 할당된 바이트와 오류 종류별 개수. du -x처럼 st_blocks를 세고 폴더 자신도 센다.

    others는 다른 묶음의 시작 폴더의 inode다. 경로로 견주면 재는 도중에 이름을 바꾼 폴더를 두 번 센다.
    seen은 이미 센 하드 링크의 inode다. device의 것만 센다.
    """
    total = 0
    errors = collections.Counter()
    pending = []  # (fd, 경로, 아직 안 들어간 하위 폴더 이름)

    def visit(fd, path):
        """연 폴더의 파일을 세고 pending에 올린다. fd는 pending과 함께 닫힌다. 다른 파일시스템이나 다른 묶음이면 세지 않는다."""
        nonlocal total
        subdirs = []
        pending.append((fd, path, subdirs))
        info = os.fstat(fd)
        if info.st_dev != device or info.st_ino in others:
            return
        total += info.st_blocks * 512
        # scandir(fd)의 이름은 str이다.
        hidden = {os.fsdecode(name) for name in skip.get(path, ())}
        with os.scandir(fd) as entries:
            for entry in entries:
                # 파일이 수백만 개인 폴더 하나가 상한을 다 쓸 수 있어 항목마다 본다.
                check_time()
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
                    if item.st_ino in seen:
                        continue
                    seen.add(item.st_ino)
                total += item.st_blocks * 512

    try:
        try:
            visit(os.dup(start_fd), start)
        except OSError as error:
            errors[error.errno] += 1
        while pending:
            check_time()
            fd, path, names = pending[-1]
            if not names:
                pending.pop()
                os.close(fd)
                continue
            name = names.pop()
            try:
                visit(os.open(name, DIR_FLAGS, dir_fd=fd), os.path.join(path, os.fsencode(name)))
            except OSError as error:
                if error.errno not in GONE:
                    errors[error.errno] += 1
    finally:
        for fd, _, _ in pending:
            os.close(fd)
    return total, errors


def unsure_groups(found):
    """시작 폴더 하나를 열지 못했으면 그 자리를 품은 묶음도 무엇을 빼야 하는지 모른다. 그런 묶음의 이름을 낸다."""
    starts = [(path, group) for group, one in found.items() for path, _, _ in one.opened]
    unsure = set()
    for one in found.values():
        for failed, _ in one.failed:
            around = [(len(path), group) for path, group in starts if os.path.commonpath([path, failed]) == path]
            if around:
                unsure.add(max(around)[1])
    return unsure


def measure(root, mountinfo, budget, clock=time.monotonic):
    """묶음마다 (이름, 있음(모르면 None), 바이트(못 쟀으면 None), 실패, 끝난 시각, 걸린 초)."""
    deadline = clock() + budget

    def check_time():
        if clock() > deadline:
            raise Expired

    def log(group, text):
        print(f"{group}: {text}", file=sys.stderr)

    results, found, seen = [], {}, set()
    root_fd = os.open(root, DIR_FLAGS)
    try:
        # 다른 파일시스템이 시작 폴더나 그 위에 붙어 있을 수 있다. 기준은 시작 폴더가 아니라 루트의 장치다.
        device = os.fstat(root_fd).st_dev
        foreign = foreign_mounts(mountinfo)
        for group, patterns in GROUPS:
            found[group] = find(root, root_fd, device, patterns, foreign, check_time)
        unsure = unsure_groups(found)
        # 시작 폴더의 fd는 끝까지 연 채로 둔다. 닫은 뒤 지워지면 다른 폴더가 같은 inode 번호를 받을 수 있다.
        # 찾는 사이에 이름이 바뀐 폴더는 두 이름으로 열릴 수 있다. 어느 묶음의 것인지 알 수 없으니 그것을 연 묶음은 모두 실패로 둔다.
        inodes = collections.Counter(inode for one in found.values() for _, _, inode in one.opened)
        for group, one in found.items():
            begun = clock()
            total, late = 0, one.late
            repeated = any(inodes[inode] > 1 for _, _, inode in one.opened)
            errors = collections.Counter(code for _, code in one.failed)
            try:
                # 파드가 뜨고 지면 마운트가 바뀐다. 묶음마다 새로 읽는다.
                skip = foreign_mounts(mountinfo)
                for path, fd, inode in one.opened:
                    size, failed = scan(path, fd, inodes.keys() - {inode}, skip, device, seen, check_time)
                    total += size
                    errors += failed
                    check_time()
            except Expired:
                late = True
            if late:
                log(group, f"시간 상한 {budget:g}초를 넘었다")
            if errors:
                kinds = ", ".join(f"{errno.errorcode.get(code, code)} {count}" for code, count in sorted(errors.items()))
                log(group, f"읽지 못한 항목이 있다({kinds})")
            if group in unsure:
                log(group, "안에 있는 다른 묶음의 시작 폴더를 열지 못해 범위를 정하지 못했다")
            if repeated:
                log(group, "찾는 사이에 옮겨진 시작 폴더가 두 번 잡혔다")
            if one.outside:
                log(group, f"다른 파일시스템이 붙은 자리를 뺐다({one.outside})")
            present = True if one.opened else None if one.failed or late else False
            incomplete = bool(errors) or late or repeated or group in unsure
            measured = total if present and not incomplete else None
            results.append((group, present, measured, incomplete, int(time.time()), clock() - begun))
    finally:
        for one in found.values():
            for _, fd, _ in one.opened:
                os.close(fd)
        os.close(root_fd)
    return results


def render(results, now):
    # 라벨 이름이 name인 까닭: 올리브의 관측 중계는 아는 라벨만 내주고 나머지는 이름까지 뺀다(ukyi-app/olive src/observation/facts.ts LABELS).
    # 표에 없는 이름을 쓰면 올리브는 어느 묶음의 값인지 모르는 숫자만 받는다.
    lines = []
    for name, text, value in (
        ("bytes", "묶음에 할당된 바이트. 이번에 끝까지 잰 묶음만", lambda r: r[2]),
        ("measured_timestamp_seconds", "bytes를 잰 시각", lambda r: r[4] if r[2] is not None else None),
        ("present", "1이면 루트 파일시스템에 폴더가 있음, 0이면 없음. 읽지 못해 모르면 줄이 없다", lambda r: None if r[1] is None else int(r[1])),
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
