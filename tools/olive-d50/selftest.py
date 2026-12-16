#!/usr/bin/env python3
"""tools/olive-d50/restart-watch.py의 자체 시험. 가짜 cgroup·/proc 나무와 가짜 시계로 돈다(클러스터·노드 불필요).
쓰는 법: python3 -I -B tools/olive-d50/selftest.py. 필수 검사 ci의 한 단계다(tools/ci/main.ts "olive-d50 selftest").
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "restart-watch.py")
spec = importlib.util.spec_from_file_location("restart_watch", TOOL)
rw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rw)

UID = "11111111-2222-3333-4444-555555555555"
OLD = "a" * 64
SANDBOX = "f" * 64
INIT = "b" * 64
NEW = "c" * 64
T = 10**7  # 10ms tick


def pod(init_id, main_id):
    return {"metadata": {"uid": UID}, "status": {
        "initContainerStatuses": [{"name": "olive-init", "containerID": f"containerd://{init_id}"}],
        "containerStatuses": [{"name": "executor", "containerID": f"containerd://{main_id}"}]}}


class Tree:
    """systemd 드라이버 꼴의 가짜 파드 cgroup과 /proc."""

    def __init__(self, layout="systemd"):
        self.root = tempfile.mkdtemp()
        self.cg = os.path.join(self.root, "cg")
        self.proc = os.path.join(self.root, "proc")
        if layout == "systemd":
            self.pod = os.path.join(self.cg, "kubepods.slice", "kubepods-besteffort.slice",
                                    f"kubepods-besteffort-pod{UID.replace('-', '_')}.slice")
            self.name = lambda cid: f"cri-containerd-{cid}.scope"
        else:
            self.pod = os.path.join(self.cg, "kubepods", "besteffort", f"pod{UID}")
            self.name = lambda cid: cid
        os.makedirs(self.pod)

    def add(self, cid, pids):
        d = os.path.join(self.pod, self.name(cid))
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "cgroup.procs"), "w") as f:
            f.write("".join(f"{p}\n" for p, _ in pids))
        for p, tick in pids:
            os.makedirs(os.path.join(self.proc, str(p)), exist_ok=True)
            with open(os.path.join(self.proc, str(p), "stat"), "w") as f:
                # comm에 공백과 괄호를 넣어 마지막 ")" 뒤에서 세는지 본다.
                f.write(f"{p} (a) b) S " + "0 " * 18 + f"{tick} 0 0\n")

    def remove(self, cid, pids):
        shutil.rmtree(os.path.join(self.pod, self.name(cid)))
        for p, _ in pids:
            shutil.rmtree(os.path.join(self.proc, str(p)))

    def close(self):
        shutil.rmtree(self.root)


def run(new_ticks, after=None, layout="systemd"):
    """옛 executor(pid 10·11, tick 100)와 샌드박스가 있는 파드에서 재시작을 흉내 낸다.
    2.00초 검사에서 옛 것이 살아 있고, 2.01~2.02초 검사에서 사라지고, 그 뒤 검사에서 new_ticks의 새 컨테이너가 보인다.
    new_ticks: {컨테이너 ID: 시작 tick}. 시작 tick이 2.00초보다 앞인 것은 옛 것이 살아 있을 때 이미 있던 것으로 넣는다."""
    t = Tree(layout)
    try:
        old = [(10, 100), (11, 100)]
        t.add(OLD, old)
        t.add(SANDBOX, [(1, 50)])
        w = rw.Watcher(pod("e" * 64, OLD), cg_root=t.cg, proc_root=t.proc)
        assert w.arm() is None
        for i, (cid, tick) in enumerate(new_ticks.items()):
            if tick * T < 200 * T:
                t.add(cid, [(20 + i, tick)])
        w.poll(200 * T, lambda: 200 * T + 10**5)
        t.remove(OLD, old)
        w.poll(201 * T, lambda: 202 * T)
        for i, (cid, tick) in enumerate(new_ticks.items()):
            if tick * T >= 200 * T:
                t.add(cid, [(20 + i, tick)])
        w.poll(260 * T, lambda: 260 * T + 10**5)
        rec = w.record(T)
        return rec, rw.judge(rec, after or pod(INIT, NEW))
    finally:
        t.close()


def verdicts(res):
    return {k: v for k, v, _ in res}


class Order(unittest.TestCase):
    def test_new_after_old_gone(self):
        rec, res = run({INIT: 210, NEW: 220})
        self.assertEqual(verdicts(res), {"order.all-replaced": "됨", "order.old-gone": "됨", "order.new-after-old-gone": "됨"})
        self.assertEqual(rec["gone"], 202 * T)
        self.assertEqual(sorted(rec["old"]), [OLD])  # 샌드박스는 파드 json에 없어 고정하지 않는다
        self.assertIn("80ms 이상 뒤", dict((k, w) for k, _, w in res)["order.new-after-old-gone"])

    def test_cgroupfs_layout(self):
        _, res = run({INIT: 210, NEW: 220}, layout="cgroupfs")
        self.assertEqual(verdicts(res)["order.new-after-old-gone"], "됨")

    def test_init_started_while_old_alive(self):
        _, res = run({INIT: 150, NEW: 220})
        self.assertEqual(verdicts(res)["order.new-after-old-gone"], "안 됨")
        self.assertIn("olive-init", dict((k, w) for k, _, w in res)["order.new-after-old-gone"])

    def test_start_in_same_tick_as_gone(self):
        _, res = run({INIT: 202, NEW: 220})
        self.assertEqual(verdicts(res)["order.new-after-old-gone"], "판단 필요")

    def test_init_not_seen(self):
        _, res = run({NEW: 220})
        self.assertEqual(verdicts(res)["order.new-after-old-gone"], "판단 필요")
        self.assertIn("init 컨테이너의 cgroup", dict((k, w) for k, _, w in res)["order.new-after-old-gone"])

    def test_not_restarted(self):
        _, res = run({INIT: 210}, after=pod(INIT, OLD))
        self.assertEqual(verdicts(res)["order.all-replaced"], "판단 필요")

    def test_other_pod(self):
        after = pod(INIT, NEW)
        after["metadata"]["uid"] = "99999999-2222-3333-4444-555555555555"
        _, res = run({INIT: 210, NEW: 220}, after=after)
        self.assertEqual(verdicts(res), {"order.same-pod": "판단 필요"})

    def test_reappearing_old_process_clears_gone(self):
        t = Tree()
        try:
            t.add(OLD, [(10, 100)])
            w = rw.Watcher(pod(INIT, OLD), cg_root=t.cg, proc_root=t.proc)
            self.assertIsNone(w.arm())
            os.rename(os.path.join(t.proc, "10"), os.path.join(t.proc, "10x"))
            w.poll(201 * T, lambda: 202 * T)
            self.assertEqual(w.gone, 202 * T)
            os.rename(os.path.join(t.proc, "10x"), os.path.join(t.proc, "10"))
            w.poll(203 * T, lambda: 204 * T)
            self.assertIsNone(w.gone)
            self.assertEqual(w.last_alive, 203 * T)
        finally:
            t.close()

    def test_init_started_while_child_spawned_after_arm_alive(self):
        # 고정한 pid 10은 2.01초 전에 끝났지만 armed 뒤 낳은 자식 pid 12가 2.20초 검사까지 옛 cgroup에 남는다.
        # 그 사이 2.10초에 시작한 init은 옛 것이 살아 있을 때 시작한 것이다.
        t = Tree()
        try:
            t.add(OLD, [(10, 100)])
            w = rw.Watcher(pod("e" * 64, OLD), cg_root=t.cg, proc_root=t.proc)
            self.assertIsNone(w.arm())
            t.remove(OLD, [(10, 100)])
            t.add(OLD, [(12, 150)])
            w.poll(201 * T, lambda: 202 * T)
            self.assertIsNone(w.gone)
            t.add(INIT, [(20, 210)])
            w.poll(220 * T, lambda: 220 * T + 10**5)
            t.remove(OLD, [(12, 150)])
            w.poll(225 * T, lambda: 226 * T)
            self.assertEqual(w.gone, 226 * T)
            t.add(NEW, [(21, 240)])
            w.poll(260 * T, lambda: 260 * T + 10**5)
            res = rw.judge(w.record(T), pod(INIT, NEW))
            self.assertEqual(verdicts(res)["order.new-after-old-gone"], "안 됨")
        finally:
            t.close()

    def test_arm_without_old_processes(self):
        t = Tree()
        try:
            w = rw.Watcher(pod(INIT, OLD), cg_root=t.cg, proc_root=t.proc)
            self.assertEqual(w.arm(), "고정할 옛 컨테이너 프로세스가 없다(파드 json이 지금 파드의 것인지 본다)")
        finally:
            t.close()


class Cli(unittest.TestCase):
    def call(self, *args):
        return subprocess.run([sys.executable, "-I", "-B", TOOL, *args], capture_output=True, text=True)

    def test_unknown_mode_is_usage(self):
        p = self.call("live", "x")
        self.assertEqual((p.returncode, p.stdout), (64, ""))
        self.assertIn("restart-watch.py watch", p.stderr)

    def test_bad_limit_is_usage_before_reading(self):
        p = self.call("watch", "/nonexistent/pod.json", "/nonexistent/out.json", "3m")
        self.assertEqual((p.returncode, p.stdout), (64, ""))

    def test_existing_record_refused(self):
        with tempfile.NamedTemporaryFile() as f:
            p = self.call("watch", "/nonexistent/pod.json", f.name)
        self.assertEqual(p.returncode, 2)
        self.assertIn("이미 기록이 있다", p.stderr)

    def test_judge_exit_codes(self):
        with tempfile.TemporaryDirectory() as d:
            for ticks, code in (({INIT: 210, NEW: 220}, 0), ({INIT: 150, NEW: 220}, 1), ({NEW: 220}, 3)):
                rec, _ = run(ticks)
                rp, pp = os.path.join(d, "rec.json"), os.path.join(d, "pod.json")
                for path, obj in ((rp, rec), (pp, pod(INIT, NEW))):
                    with open(path, "w") as f:
                        json.dump(obj, f)
                p = self.call("judge", rp, pp)
                self.assertEqual(p.returncode, code, p.stdout)


if __name__ == "__main__":
    unittest.main()
