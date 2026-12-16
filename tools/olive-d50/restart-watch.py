#!/usr/bin/env python3
"""올리브 D-50·D-104 재시작 순서 점검: 노드에서 파드 하나의 옛 컨테이너가 모두 사라진 때와 새 컨테이너가 시작한 때를 견준다.

  restart-watch.py watch <재시작 전 파드.json> <기록.json> [최대 초]
      전체 재시작(RestartAllContainers)을 부르기 "전에" 띄운다. 파드 json(kubectl get pod <이름> -o json)의 컨테이너 ID로
      노드의 컨테이너 cgroup을 찾아 그 안의 프로세스를 (pid, 시작 tick)으로 고정하고 "armed"를 찍는다. 그 뒤 5ms 간격으로
      고정한 프로세스와 옛 컨테이너 cgroup에 남은 프로세스(armed 뒤 생긴 자식 포함)가 모두 사라질 때까지 보고,
      사라진 뒤 20초 더 새로 생기는 컨테이너 cgroup을 적는다.
  restart-watch.py judge <기록.json> <재시작 뒤 파드.json>
      기록과 재시작 뒤 파드 json을 견줘 "결과" 줄을 낸다. 종료 코드: 0 모두 됨, 1 안 됨이 있음, 3 판단 필요가 있음(안 됨은 없음).

파드 모양(세션 파드, 작업자 실행기 파드, 시험 파드)에 묶이지 않는다. 컨테이너를 명령줄이 아니라 컨테이너 ID로 가린다.
sudo가 필요 없다. /proc/<pid>/stat과 cgroup.procs는 누구나 읽는다. 노드(시험 클러스터라면 VM 안)의 셸에서 돌린다.
cgroup 드라이버는 둘 다 읽는다: systemd(kubepods-…-pod<UID의 -를 _로>.slice/cri-containerd-<ID>.scope), cgroupfs(pod<UID>/<ID>).
시각은 모두 부팅 기준(CLOCK_BOOTTIME)이다. 커널의 프로세스 시작 시각도 부팅 기준 tick이라 시계 변환 없이 견준다.
한계: tick(보통 10ms) 안에서 겹친 시작은 앞뒤를 가르지 못해 판단 필요가 된다. 5ms 안에 시작하고 끝난 컨테이너는 못 볼 수 있다.
"""
import json
import os
import re
import sys
import time

USAGE = "\n\n".join(__doc__.split("\n\n")[:2])
POLL_S = 0.005
SETTLE_NS = 20 * 10**9
ID_RE = re.compile(r"([0-9a-f]{64})")
CID_RE = re.compile(r"[a-z]+://([0-9a-f]{64})")
EXIT = {"됨": 0, "안 됨": 1, "판단 필요": 3}


class Usage(Exception):
    pass


def boot_ns():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME)


def pod_containers(pod):
    """파드 json에서 (UID, {컨테이너 ID: (init 여부, 이름)})."""
    uid = pod["metadata"]["uid"]
    ids = {}
    for key, is_init in (("initContainerStatuses", True), ("containerStatuses", False)):
        for s in pod.get("status", {}).get(key) or []:
            m = CID_RE.fullmatch(s.get("containerID", ""))
            if m:
                ids[m.group(1)] = (is_init, s["name"])
    return uid, ids


def find_pod_dir(cg_root, uid):
    names = {f"pod{uid}", f"pod{uid.replace('-', '_')}"}
    for d, subdirs, _ in os.walk(cg_root):
        if d[len(cg_root):].count(os.sep) >= 7:
            subdirs[:] = []
        for s in subdirs:
            if any(s.endswith(n) or s.endswith(n + ".slice") for n in names):
                return os.path.join(d, s)
    return None


def child_ids(pod_dir):
    """파드 cgroup 바로 아래의 {컨테이너 ID: 폴더}. ID 없는 폴더는 건너뛴다."""
    out = {}
    try:
        entries = os.listdir(pod_dir)
    except OSError:
        return out
    for e in entries:
        p = os.path.join(pod_dir, e)
        m = ID_RE.search(e)
        if m and os.path.isdir(p):
            out[m.group(1)] = p
    return out


def start_tick(proc_root, pid):
    try:
        with open(f"{proc_root}/{pid}/stat") as f:
            stat = f.read()
    except OSError:
        return None
    # comm(괄호 안)에 공백·괄호가 들 수 있어 마지막 ")" 뒤에서 센다. starttime은 그 뒤 20번째 칸이다.
    return int(stat.rsplit(")", 1)[1].split()[19])


def procs(proc_root, cg_dir):
    """cg_dir 아래(하위 cgroup 포함)의 {(pid, 시작 tick)}. 그새 끝난 프로세스는 빠진다."""
    out = set()
    for d, _, files in os.walk(cg_dir):
        if "cgroup.procs" not in files:
            continue
        try:
            with open(os.path.join(d, "cgroup.procs")) as f:
                pids = [int(x) for x in f.read().split()]
        except OSError:
            continue
        for pid in pids:
            t = start_tick(proc_root, pid)
            if t is not None:
                out.add((pid, t))
    return out


class Watcher:
    def __init__(self, pod, cg_root="/sys/fs/cgroup", proc_root="/proc"):
        self.uid, self.ids = pod_containers(pod)
        self.cg_root, self.proc_root = cg_root, proc_root
        self.pod_dir = None
        self.old = {}
        self.old_dirs = {}
        self.pre = set()
        self.new = {}
        self.last_alive = None
        self.gone = None

    def arm(self):
        self.pod_dir = find_pod_dir(self.cg_root, self.uid)
        if not self.pod_dir:
            return "파드 cgroup 폴더를 찾지 못했다"
        children = child_ids(self.pod_dir)
        # 샌드박스(pause)도 이 아래에 있지만 파드 json에 없는 ID라 old에 들지 않는다. 전체 재시작은 샌드박스를 남긴다.
        self.pre = set(children)
        for cid, path in children.items():
            ps = procs(self.proc_root, path)
            if cid in self.ids and ps:
                self.old[cid] = {"name": self.ids[cid][1], "init": self.ids[cid][0], "procs": sorted(ps)}
                self.old_dirs[cid] = path
        return None if self.old else "고정할 옛 컨테이너 프로세스가 없다(파드 json이 지금 파드의 것인지 본다)"

    def alive(self):
        for cid, c in self.old.items():
            for pid, tick in c["procs"]:
                if start_tick(self.proc_root, pid) == tick:
                    return True
            # 고정한 프로세스가 끝나도 armed 뒤 낳은 자식이 옛 cgroup에 남아 있을 수 있다. 검사마다 cgroup을 다시 읽는다.
            # 컨테이너가 끝나면 cgroup 폴더가 지워져 빈 집합이 된다.
            if procs(self.proc_root, self.old_dirs[cid]):
                return True
        return False

    def poll(self, t_lo, t_hi_fn):
        """검사 하나. t_lo는 검사 전 시각, t_hi_fn은 검사 뒤 시각을 준다(시험은 가짜 시계를 넘긴다)."""
        live = self.alive()
        for cid, path in child_ids(self.pod_dir).items():
            if cid in self.pre:
                continue
            ticks = [t for _, t in procs(self.proc_root, path)]
            rec = self.new.setdefault(cid, {"min_tick": None})
            if ticks and (rec["min_tick"] is None or min(ticks) < rec["min_tick"]):
                rec["min_tick"] = min(ticks)
        t_hi = t_hi_fn()
        if live:
            self.last_alive = t_lo
            # 다시 살아 있는 것으로 보이면(같은 pid·시작 tick은 다시 생길 수 없다) 앞의 소멸 판단은 읽기가 흔들린 것이다.
            self.gone = None
        elif self.gone is None:
            self.gone = t_hi
        return t_hi

    def record(self, tick_ns):
        return {"uid": self.uid, "pod_dir": self.pod_dir, "tick_ns": tick_ns, "old": self.old,
                "pre": sorted(self.pre), "new": self.new, "last_alive": self.last_alive, "gone": self.gone}


def cmd_watch(pod_path, out_path, limit_s):
    if os.path.exists(out_path):
        print(f"이미 기록이 있다: {out_path}(앞 회차의 기록을 이번 증거로 쓰지 않는다)", file=sys.stderr)
        return 2
    with open(pod_path) as f:
        w = Watcher(json.load(f))
    why = w.arm()
    if why:
        print(f"결과 order.armed 판단 필요 — {why}")
        return 3
    names = ", ".join(f"{c['name']}({len(c['procs'])})" for c in w.old.values())
    print(f"armed uid={w.uid} 옛 컨테이너 {names}", flush=True)
    start = boot_ns()
    while True:
        t_hi = w.poll(boot_ns(), boot_ns)
        if w.gone is not None and t_hi - w.gone > SETTLE_NS:
            break
        if t_hi - start > limit_s * 10**9:
            print("최대 시간에 닿아 멈춘다", flush=True)
            break
        time.sleep(POLL_S)
    with open(out_path, "x") as f:
        json.dump(w.record(10**9 // os.sysconf("SC_CLK_TCK")), f)
    print(f"기록 {out_path}: 옛 소멸 {'봄' if w.gone else '못 봄'}, 새 컨테이너 cgroup {len(w.new)}개")
    return 0


def judge(rec, pod_after):
    """(이름, 판정, 까닭) 목록."""
    out = []
    uid, after = pod_containers(pod_after)
    if uid != rec["uid"]:
        return [("order.same-pod", "판단 필요", f"파드 UID가 다르다({uid} 대 {rec['uid']}). 전체 재시작은 UID를 바꾸지 않는다")]
    T, gone, last = rec["tick_ns"], rec["gone"], rec["last_alive"]
    kept = [c["name"] for cid, c in rec["old"].items() if cid in after and not c["init"]]
    if kept:
        out.append(("order.all-replaced", "판단 필요", f"재시작 뒤에도 같은 ID인 컨테이너: {', '.join(kept)}(재시작이 일어나지 않았다)"))
    else:
        out.append(("order.all-replaced", "됨", "옛 본 컨테이너 ID가 재시작 뒤 상태에 하나도 없다"))
    if gone is None:
        out.append(("order.old-gone", "판단 필요", "관측 동안 옛 프로세스가 모두 사라진 것을 보지 못했다"))
    else:
        out.append(("order.old-gone", "됨", f"옛 컨테이너 {len(rec['old'])}개의 프로세스가 모두 사라졌다"))
    seen = {cid: r["min_tick"] for cid, r in rec["new"].items() if r["min_tick"] is not None}
    inits = [(seen[cid], name) for cid, (is_init, name) in after.items() if is_init and cid in seen]
    early = [after.get(cid, (False, cid[:12]))[1] for cid, t in seen.items() if last is not None and (t + 1) * T <= last]
    if early:
        out.append(("order.new-after-old-gone", "안 됨", f"옛 프로세스가 살아 있는 동안 시작한 새 컨테이너: {', '.join(early)}"))
    elif not inits:
        out.append(("order.new-after-old-gone", "판단 필요", "재시작 뒤 init 컨테이너의 cgroup을 노드에서 보지 못했다"))
    elif gone is None or min(seen.values()) * T <= gone:
        out.append(("order.new-after-old-gone", "판단 필요", "새 컨테이너 시작이 소멸 확인과 같은 tick 안이거나 앞이다"))
    else:
        first, name = min(inits)
        out.append(("order.new-after-old-gone", "됨",
                    f"새 컨테이너 {len(seen)}개가 모두 소멸 확인 뒤 시작했다. 첫 init {name}은 {(first * T - gone) // 10**6}ms 이상 뒤"))
    return out


def main(argv):
    if not argv or argv[0] not in ("watch", "judge"):
        raise Usage()
    if argv[0] == "watch":
        if len(argv) not in (3, 4) or (len(argv) == 4 and not argv[3].isdigit()):
            raise Usage()
        return cmd_watch(argv[1], argv[2], int(argv[3]) if len(argv) == 4 else 180)
    if len(argv) != 3:
        raise Usage()
    with open(argv[1]) as f:
        rec = json.load(f)
    with open(argv[2]) as f:
        pod = json.load(f)
    codes = set()
    for name, v, why in judge(rec, pod):
        print(f"결과 {name} {v} — {why}")
        codes.add(EXIT[v])
    # 안 됨이 판단 필요보다 앞선다. 하나라도 안 됨이면 순서가 깨진 증거가 있는 것이다.
    return 1 if 1 in codes else 3 if 3 in codes else 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Usage:
        print(USAGE, file=sys.stderr)
        sys.exit(64)
