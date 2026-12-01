#!/usr/bin/env python3
"""O10 첫 단계 측정 도구의 자체 시험. 클러스터·네트워크 없이 돈다. 쓰는 법: python3 -I tools/olive-o10m/selftest.py

가짜 토큰은 진짜 토큰과 같은 꼴(sk-ant-oat01-…)이고 이메일은 예시 도메인이다. 코드 안에서 조각을 이어 만든다(저장소의 비밀 검사기가
가짜 값을 진짜로 잡지 않게). 검사기·정제기·회수기가 이 값을 모두 잡고 가리는지, 판정이 계획의 읽는 기준대로 나오는지 본다.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
FILES = os.path.join(ROOT, "platform", "olive-o10m", "files")
O10M_PY = os.path.join(FILES, "o10m.py")


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


o10m = load("o10m", O10M_PY)
san = load("sanitize", os.path.join(HERE, "sanitize.py"))
result = load("result", os.path.join(HERE, "result.py"))
judge = load("claude_judge", os.path.join(HERE, "claude-judge.py"))
mcp = load("mcp", os.path.join(FILES, "mcp.py"))

FAKE = "sk-" + "ant-" + "oat01-" + "Q7x" * 30 + "_-AA"
OTHER = "sk-" + "ant-" + "oat01-" + "Zz" * 20
EMAIL = "someone.test" + "@" + "example.com"
GEN = "0123456789ab"
POD = "11111111-2222-3333-4444-555555555555"


class Mask(unittest.TestCase):
    def test_tools_sanitize_masks_token_and_email(self):
        raw = f"login {EMAIL} token {FAKE}\n\x1b[31mred\u200b {OTHER}\n".encode()
        out = san.sanitize(raw).decode()
        self.assertNotIn(FAKE, out)
        self.assertNotIn(OTHER, out)
        self.assertNotIn(EMAIL, out)
        self.assertNotIn("sk-ant-", out)
        self.assertIn("<토큰꼴>", out)
        self.assertIn("<이메일>", out)

    def test_zero_width_inside_token_still_masked(self):
        hidden = FAKE[:20] + "\u200b" + FAKE[20:]
        for fn in (lambda b: san.sanitize(b).decode(), o10m.sanitize_text):
            out = fn(hidden.encode())
            self.assertNotIn("sk-ant-", out)

    def test_pod_sanitize_same_as_tools(self):
        raw = f"a {FAKE} b {EMAIL}\n".encode()
        self.assertEqual(o10m.sanitize_text(raw), san.sanitize(raw).decode())

    def test_sanitize_command_end_to_end(self):
        p = subprocess.run([sys.executable, "-I", O10M_PY, "sanitize"], input=f"{FAKE} {EMAIL}".encode(),
                           stdout=subprocess.PIPE, check=True)
        self.assertNotIn(b"sk-ant-", p.stdout)
        self.assertNotIn(EMAIL.encode(), p.stdout)


class Scan(unittest.TestCase):
    def tree(self):
        d = tempfile.mkdtemp(prefix="o10m-scan-")
        home = os.path.join(d, "home", ".claude")
        os.makedirs(home)
        with open(os.path.join(home, ".credentials.json"), "w") as f:
            json.dump({"accessToken": FAKE}, f)
        with open(os.path.join(d, "tmpfile"), "w") as f:
            f.write("x" + FAKE + "y")
        with open(os.path.join(d, "derived.log"), "w") as f:
            f.write("refresh " + OTHER)
        # 가짜 /proc은 검사 뿌리 밖에 둔다(뿌리 안이면 environ 파일이 파일 적중으로도 잡힌다).
        self.proc = tempfile.mkdtemp(prefix="o10m-fakeproc-")
        proc = os.path.join(self.proc, "1")
        os.makedirs(proc)
        with open(os.path.join(proc, "environ"), "wb") as f:
            f.write(b"PATH=/bin\0" + ("CLAUDE_CODE_OAUTH_TOKEN=" + FAKE).encode() + b"\0")
        with open(os.path.join(proc, "cmdline"), "wb") as f:
            f.write(b"python3\0x\0")
        return d

    def test_scan_core_finds_exact_and_derived(self):
        d = self.tree()
        lines = o10m.scan_core(FAKE.encode(), [d], proc=self.proc)
        files = [ln for ln in lines if ln.startswith("file ")]
        self.assertEqual(len(files), 2, lines)
        self.assertTrue(any(ln.startswith("derived ") and ln.endswith("derived.log") for ln in lines), lines)
        self.assertIn("environ 1 executor", lines)
        self.assertFalse(any(FAKE in ln for ln in lines), "검사기 출력에 값이 실렸다")

    def test_scan_command_takes_needle_on_stdin_only(self):
        d = self.tree()
        p = subprocess.run([sys.executable, "-I", O10M_PY, "scan", d], input=FAKE.encode(), stdout=subprocess.PIPE,
                           check=True)
        self.assertIn(b"file ", p.stdout)
        self.assertNotIn(b"sk-ant-", p.stdout)


class Report(unittest.TestCase):
    def lines(self):
        home, tmpd = f"/b/{GEN}/home", f"/b/{GEN}/tmp"
        return [f"file {home}" + "/.claude/.credentials.json", f"file {tmpd}" + "/x", f"derived {home}" + "/log", "environ 55 proc",
                "environ 1 executor",
                "summary files=10 procs=4 gone=0 unreadable=0 self=9"]

    def lstat(self, _p):
        class S:
            st_mode, st_size, st_mtime_ns = 0o100600, 120, 7
        return S()

    def test_home_hit_is_fact_not_fail(self):
        out = o10m.body_cred_report(FAKE.encode(), self.lines(), "request", "running", lstat=self.lstat)
        text = "\n".join(out)
        self.assertIn("결과 가.HOME-파일 사실", text)
        self.assertIn("결과 가.HOME-밖-본체-파일-없음 안 됨", text)
        self.assertIn("결과 가.PID1-환경-argv-없음 안 됨", text)
        self.assertIn("사실 home-file gen=0123456789ab rel=.claude/.credentials.json mode=600 size=120", text)
        self.assertIn("사실 derived-files home=1 other=0", text)

    def test_clean_report(self):
        lines = ["environ 55 proc", "summary files=10 procs=4 gone=0 unreadable=0 self=9"]
        text = "\n".join(o10m.body_cred_report(FAKE.encode(), lines, "after-exit", "exited"))
        self.assertIn("결과 가.HOME-파일 됨", text)
        self.assertIn("결과 가.HOME-밖-본체-파일-없음 됨", text)
        self.assertIn("결과 가.PID1-환경-argv-없음 됨", text)

    def test_no_needle_is_undecided(self):
        text = "\n".join(o10m.body_cred_report(b"", [], "request", "none"))
        self.assertEqual(text.count("판단 필요"), 3)

    def test_publish_then_collect_scan(self):
        text = "\n".join(o10m.body_cred_report(FAKE.encode(), self.lines(), "before-launch", "none", lstat=self.lstat))
        pub = o10m.publish_lines("body-scan", POD, GEN, "aaaaaaaaaaaa", "5", text, phase="before-launch")
        self.assertTrue(pub[0].endswith("phase=before-launch"))
        self.assertFalse(any("sk-ant-" in ln for ln in pub))
        state, code, rows = result.collect("\n".join(pub), POD, GEN, "aaaaaaaaaaaa", "body-scan")
        self.assertEqual((state, code), ("complete", "ok"), rows)
        self.assertTrue(any(r.startswith("결과 가.HOME-파일 사실") for r in rows))
        self.assertTrue(any(r.startswith("fact home-file ") for r in rows))

    def test_collect_rejects_token_in_log_line(self):
        text = "\n".join(o10m.body_cred_report(FAKE.encode(), self.lines(), "request", "running", lstat=self.lstat))
        pub = o10m.publish_lines("body-scan", POD, GEN, "bbbbbbbbbbbb", "5", text)
        head = f"o10mr {POD} {GEN} bbbbbbbbbbbb "
        pub.insert(2, head + "fact label-self=" + FAKE)
        state, code, _ = result.collect("\n".join(pub), POD, GEN, "bbbbbbbbbbbb", "body-scan")
        self.assertEqual(state, "incomplete")

    def test_collect_body_cred_needs_gate(self):
        text = "\n".join(o10m.body_cred_report(FAKE.encode(), self.lines(), "request", "running", lstat=self.lstat))
        gate = ["gate state=gone code=gone pid=7 start=9 waited_ms=10", "job state=done rc=0"]
        pub = o10m.publish_lines("body-cred", POD, GEN, "cccccccccccc", "5", text, gate_lines=gate)
        state, code, rows = result.collect("\n".join(pub), POD, GEN, "cccccccccccc", "body-cred")
        self.assertEqual((state, code), ("complete", "ok"), rows)
        pub2 = o10m.publish_lines("body-cred", POD, GEN, "dddddddddddd", "5", text)
        self.assertEqual(result.collect("\n".join(pub2), POD, GEN, "dddddddddddd", "body-cred")[0], "incomplete")


class Procs(unittest.TestCase):
    def test_procs_report_lists_without_cmdline(self):
        d = tempfile.mkdtemp(prefix="o10m-proc-")
        for pid, ppid, comm in (("1", "0", "python3"), ("40", "1", "claude"), ("41", "1", "bash")):
            os.makedirs(os.path.join(d, pid, "fd"))
            with open(os.path.join(d, pid, "stat"), "w") as f:
                f.write(f"{pid} ({comm}) S {ppid} {pid} {pid} 0 -1 " + " ".join(["0"] * 15) + " 123 0 0\n")
            with open(os.path.join(d, pid, "comm"), "w") as f:
                f.write(comm + "\n")
            with open(os.path.join(d, pid, "cmdline"), "w") as f:
                f.write("secret-argv " + FAKE)
        os.symlink("socket:[777]", os.path.join(d, "40", "fd", "3"))
        out = o10m.procs_report(proc=d)
        text = "\n".join(out)
        self.assertIn("사실 proc pid=40 ppid=1 sid=40 state=S comm=claude socks=777", text)
        self.assertIn("결과 마.후손-목록 사실 — 본체 컨테이너 프로세스 3개", text)
        self.assertNotIn("sk-ant-", text)
        self.assertNotIn("secret-argv", text)


class Env(unittest.TestCase):
    def test_prog_environ_allowlist(self):
        env = o10m.prog_environ("/b/g/home", "/b/g/tmp", GEN, POD, FAKE.encode(),
                                {"DISABLE_AUTOUPDATER": "1", "LINES": "50", "COLUMNS": "200"})
        self.assertEqual(env["CLAUDE_CODE_OAUTH_TOKEN"], FAKE)
        self.assertEqual(env["DISABLE_AUTOUPDATER"], "1")
        self.assertTrue(set(env) <= set(o10m.PROG_ENV_KEYS))
        for bad in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "DISABLE_TELEMETRY",
                    "DISABLE_ERROR_REPORTING", "DO_NOT_TRACK", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"):
            self.assertNotIn(bad, o10m.PROG_ENV_KEYS)
        with self.assertRaises(ValueError):
            o10m.prog_environ("/h", "/t", GEN, POD, b"", {"ANTHROPIC_API_KEY": "x"})

    def test_claude_json_has_no_credential(self):
        j = json.dumps(o10m.claude_json(f"/b/{GEN}/work", "2.1.330"))
        self.assertNotIn("sk-ant-", j)
        self.assertNotIn("oauth", j.lower())

    def test_cred_value(self):
        self.assertEqual(o10m.cred_value(FAKE.encode() + b"\n"), FAKE.encode())
        self.assertEqual(o10m.cred_value(FAKE.encode() + b"\r\n"), FAKE.encode())
        for bad in (b"", b"short", FAKE.encode() + b" x", FAKE.encode() + b"\n\n", b"a\x00" + FAKE.encode(), b"x" * 5000):
            self.assertIsNone(o10m.cred_value(bad))

    def test_managed_settings(self):
        s = json.load(open(os.path.join(FILES, "managed-settings.json")))
        m = json.load(open(os.path.join(FILES, "managed-mcp.json")))
        for t in ("Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"):
            self.assertIn(t, s["permissions"]["deny"])
        self.assertEqual(s["permissions"]["allow"], ["mcp__o10m__plant"])
        self.assertEqual(list(m["mcpServers"]), ["o10m"])
        self.assertNotIn("--mcp-config", json.dumps(m))


class Net(unittest.TestCase):
    TCP = ("  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
           "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10002 0 4001 1\n"
           "   1: 05002A0A:C350 22D41AA0:01BB 01 00000000:00000000 00:00000000 00000000 10002 0 4002 1\n"
           "   2: 05002A0A:C351 08080808:01BB 01 00000000:00000000 00:00000000 00000000 10002 0 4003 1\n")
    UNIX = ("Num       RefCount Protocol Flags    Type St Inode Path\n"
            "0000: 00000002 00000000 00010000 0001 01 5001 @ctl-abs\n"
            "0000: 00000002 00000000 00010000 0001 01 5002 /c/g/x/rt/herdr-core/o10m.sock\n")

    def read(self, p):
        if p == "/proc/net/tcp":
            return self.TCP
        if p == "/proc/net/unix":
            return self.UNIX
        raise OSError(2, "no")

    def test_net_entries(self):
        e = o10m.net_entries(self.read)
        self.assertIn(("tcp", "LISTEN", "127.0.0.1", 8080, "0.0.0.0", 0, "4001"), e)
        self.assertIn(("tcp", "ESTABLISHED", "10.42.0.5", 50000, "160.26.212.34", 443, "4002"), e)
        self.assertIn(("unix", "ABSTRACT", "@ctl-abs", 0, "-", 0, "5001"), e)
        self.assertFalse(any(x[2].startswith("/") for x in e), "경로 소켓은 넣지 않는다")

    def log(self, who_listen, who_abs):
        return "\n".join([
            "100 start interval_ms=250 names=1",
            "101 dns api.anthropic.com 160.26.212.34",
            f"200 + tcp LISTEN 127.0.0.1 8080 0.0.0.0 0 4001 {who_listen}",
            "300 + tcp ESTABLISHED 10.42.0.5 50000 160.26.212.34 443 4002 not-control",
            "310 + tcp ESTABLISHED 10.42.0.5 50001 8.8.8.8 443 4003 not-control",
            f"320 + unix ABSTRACT @x 0 - 0 5001 {who_abs}",
            "330 + udp BOUND 0.0.0.0 40000 0.0.0.0 0 6001 control:python3",
        ])

    def test_body_listener_is_not_fail(self):
        ledger = f"150 phase first-screen gen={GEN}\n250 phase prompt1 gen={GEN}"
        out = o10m.net_report(self.log("not-control", "not-control"), ledger, GEN)
        text = "\n".join(out)
        self.assertIn("결과 나.제어-수신점-없음 됨", text)
        self.assertIn("사실 나.수신점 tcp 127.0.0.1 8080 scope=loopback who=not-control 처음=first-screen", text)
        self.assertIn("이름=api.anthropic.com", text)
        self.assertIn("이름=문서-밖", text)
        self.assertIn("사실 나.제어-UDP-임시 1개", text)

    def test_control_listener_fails(self):
        text = "\n".join(o10m.net_report(self.log("control:hc", "not-control"), "", GEN))
        self.assertIn("결과 나.제어-수신점-없음 안 됨", text)
        text = "\n".join(o10m.net_report(self.log("not-control", "control:python3"), "", GEN))
        self.assertIn("결과 나.제어-수신점-없음 안 됨", text)

    def test_no_log_is_undecided(self):
        self.assertIn("판단 필요", o10m.net_report("", "", GEN)[-1])


class Mcp(unittest.TestCase):
    def test_protocol(self):
        r = mcp.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
        self.assertEqual(r["result"]["capabilities"], {"tools": {}})
        r = mcp.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        self.assertEqual([t["name"] for t in r["result"]["tools"]], ["plant"])
        self.assertIsNone(mcp.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        r = mcp.handle({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "other"}})
        self.assertIn("error", r)

    def test_plant_argv_fixed(self):
        seen = {}

        def run(argv, **kw):
            seen["argv"] = argv

            class P:
                stdout, returncode = b"receipt p-0123456789ab roles=5 sha=0123456789abcdef\n", 0
            return P()
        text, err = mcp.plant(read=lambda: f"{GEN} 1", run=run)
        self.assertEqual(seen["argv"], ["/bin/bash", "/opt/o10m/plant.sh", "plant", f"p-{GEN}"])
        self.assertFalse(err)
        self.assertTrue(text.startswith("receipt p-"))
        self.assertTrue(mcp.plant(read=lambda: "bad gen", run=run)[1])


class Judge(unittest.TestCase):
    SHA = "5" * 64

    def body(self, exit_t, status="exit:0"):
        return "\n".join([
            f"o10mc {POD} {GEN} prog-check check=ok sha={self.SHA} version=2.1.330 ino=1:2 t_ns=1",
            f"o10mc {POD} {GEN} prog-launch pid=9 start=1 exe=match rows=50 cols=200 sync=before-exec t_ns=2",
            f"o10mc {POD} {GEN} prog-exit pid=9 status={status} t_ns={exit_t}",
        ])

    UI = "\n".join([
        "claude-ui first t_ns=10 rc=0 t_read_ns=20 read_rc=0 h=0123456789abcdef nonblank=8 maxw=50",
        "claude-key ctrlc t_ns=1000000000 rc=0 t_check_ns=6300000000 relay_closed_ns=1500000000",
        "결과 2.claude.화면-표식-없음 됨 — x (이유 screen-clean)",
    ])

    def test_ctrlc_exit(self):
        out = judge.judge(POD, GEN, self.SHA, "2.1.330", self.UI, self.body(1400000000))
        text = "\n".join(out)
        self.assertIn("결과 2.claude.첫-화면 됨", text)
        self.assertIn("결과 다.Ctrl-C-두-번 됨", text)
        self.assertIn("결과 다.Ctrl-D-두-번 판단 필요", text)
        self.assertIn("결과 2.claude.화면-표식-없음 됨", text)

    def test_ctrlc_not_exited(self):
        text = "\n".join(judge.judge(POD, GEN, self.SHA, "2.1.330", self.UI, self.body(9900000000)))
        self.assertIn("결과 다.Ctrl-C-두-번 안 됨", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
