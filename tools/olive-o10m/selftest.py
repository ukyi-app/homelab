#!/usr/bin/env python3
"""O10 첫 단계 측정 도구의 자체 시험. 클러스터·네트워크 없이 돈다. 쓰는 법: python3 -I -B tools/olive-o10m/selftest.py
필수 검사 ci의 한 단계다(tools/ci/main.ts "olive-o10m selftest").

가짜 토큰은 진짜 토큰과 같은 꼴(sk-ant-oat01-…)이고 이메일은 예시 도메인이다. 코드 안에서 조각을 이어 만든다(저장소의 비밀 검사기가
가짜 값을 진짜로 잡지 않게). 검사기·정제기·회수기가 이 값을 모두 잡고 가리는지, 판정이 계획의 읽는 기준대로 나오는지 본다.
"""
import importlib.util
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import unittest

# 불러온 모듈의 바이트코드를 작업 트리에 남기지 않는다(-I는 PYTHONDONTWRITEBYTECODE를 읽지 않는다).
sys.dont_write_bytecode = True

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
audit = load("audit", os.path.join(HERE, "audit.py"))
CHART = os.path.dirname(FILES)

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


    def cases(self):
        # 리뷰에서 빠져나간 꼴: 40자 뒤 줄바꿈, 4자 뒤 줄바꿈, JSON \u002d 이스케이프, 가운데 색 코드, 가운데 공백.
        return {
            "nl40": f"x {FAKE[:40]}\n{FAKE[40:]} y\n",
            "nl4": f"x {FAKE[:4]}\n{FAKE[4:]} y\n",
            "json": '{"v": "' + FAKE.replace("-", "\\u002d") + '"}\n',
            "esc": f"{FAKE[:50]}\x1b[0m{FAKE[50:]}\n",
            "space": f"{FAKE[:50]} {FAKE[50:]}\n",
            "noprefix": "tail " + FAKE[7:] + "\n",
        }

    def assert_masked(self, out):
        left = [FAKE[i:i + 10] for i in range(len(FAKE) - 10) if FAKE[i:i + 10] in out]
        self.assertEqual(left, [], out)
        self.assertNotIn("sk-ant-", out)

    def test_split_token_masked_whole_and_pod(self):
        for name, text in self.cases().items():
            with self.subTest(name):
                self.assert_masked(san.sanitize(text.encode()).decode())
                self.assert_masked(o10m.sanitize_text(text.encode()))

    def test_split_token_masked_streaming(self):
        # 실제 쓰는 길(run.sh strip_ctrl)은 줄을 이어 받는 프로세스다. 두 줄에 걸친 토큰이 앞 줄이 나간 뒤에도 가려지는지.
        for name, text in self.cases().items():
            with self.subTest(name):
                p = subprocess.run([sys.executable, "-I", "-B", os.path.join(HERE, "sanitize.py")],
                                   input=("head\n" + text + "tail\n").encode(), stdout=subprocess.PIPE, check=True)
                out = p.stdout.decode()
                self.assert_masked(out)
                # 접두 꼴은 공백·줄바꿈을 건너 이어 보므로 토큰 뒤 낱말(다음 줄 포함)까지 가려질 수 있다. 줄 수와 앞 줄은 그대로다.
                self.assertTrue(out.startswith("head\n"), out)
                self.assertEqual(out.count("\n"), text.count("\n") + 2, out)

    def test_hash_and_prose_not_masked(self):
        text = "id containerd://" + "ab12" * 16 + " ok\n" + "the quick brown fox jumps over the lazy dog again and again\n"
        self.assertEqual(san.sanitize(text.encode()).decode(), text)

    def test_pattern_code_same_in_both_files(self):
        def block(path):
            t = open(path, encoding="utf-8").read()
            return t[t.index("DROP_CATEGORIES = "):t.index("# ---- 꼴 코드 끝")]
        self.assertEqual(block(O10M_PY), block(os.path.join(HERE, "sanitize.py")))


class Shell(unittest.TestCase):
    def test_no_regex_repeat_over_musl_limit(self):
        # 파드 안 bash는 musl 정규식이다. 반복 상한(RE_DUP_MAX)이 255라 {n,m}의 수가 그보다 크면 [[ =~ ]]가 늘 2를 돌려준다.
        files = [os.path.join(FILES, f) for f in os.listdir(FILES) if f.endswith(".sh")]
        tdir = os.path.join(CHART, "templates")
        files += [os.path.join(tdir, f) for f in os.listdir(tdir)]
        bad = []
        for p in files:
            with open(p, encoding="utf-8") as f:
                lines = f.read().splitlines()
            for i, line in enumerate(lines, 1):
                for m in re.finditer(r"\{(\d+)(?:,(\d*))?\}", line):
                    if any(int(x) > 255 for x in m.groups() if x):
                        bad.append(f"{os.path.relpath(p, ROOT)}:{i}")
        self.assertGreater(len(files), 5)
        self.assertEqual(bad, [])

    def test_cred_shape_ok(self):
        lib = os.path.join(FILES, "lib.sh")

        def ok(v):
            r = subprocess.run(["bash", "-c", '. "$1"; IFS= read -r -d "" v; cred_shape_ok "$v"', "_", lib],
                               input=v.encode() + b"\0", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return r.returncode == 0
        self.assertTrue(ok(FAKE))
        self.assertTrue(ok("A" * 8))
        self.assertTrue(ok("A" * 4096))
        for bad in ("A" * 7, "A" * 4097, FAKE + " x", FAKE + "\t", "é" * 8, ""):
            self.assertFalse(ok(bad), bad[:12])

    def test_case_branch_does_not_end_with_test_and(self):
        # 재현(P3-3): case 분기의 마지막 명령이 [ … ] && …이면 조건이 거짓일 때 스크립트가 1로 끝난다(run.sh는 pipefail).
        files = [os.path.join(FILES, f) for f in os.listdir(FILES) if f.endswith(".sh")]
        files.append(os.path.join(HERE, "run.sh"))
        bad = []
        for p in files:
            with open(p, encoding="utf-8") as f:
                lines = f.read().splitlines()
            for i, line in enumerate(lines[1:], 2):
                if line.strip() == ";;" and re.match(r"\s*\[\[? .*\]\]? &&", lines[i - 2]):
                    bad.append(f"{os.path.relpath(p, ROOT)}:{i - 1}")
        self.assertEqual(bad, [])

    def test_receive_cred_refuses_bad_shape(self):
        # control.sh를 source하면 실행기 루프가 돈다. receive_cred 함수만 잘라 가짜 ledger·deliver_cred와 함께 돌린다.
        # 값은 FIFO 대신 일반 파일로 준다(<>로 열고 NUL까지 읽는 방식은 같다).
        with open(os.path.join(FILES, "control.sh"), encoding="utf-8") as f:
            src = f.read()
        fn = re.search(r"^receive_cred\(\) \{\n.*?^\}\n", src, re.M | re.S)
        self.assertIsNotNone(fn)
        lib = os.path.join(FILES, "lib.sh")
        # lib.sh가 O10M_CTL·O10M_LEDGER·O10M_GEN을 파드 경로에서 정하므로 source 뒤에 임시 폴더·시험 세대로 바꾼다.
        script = ('. "$1"; O10M_CTL=$T O10M_LEDGER=$T/ledger O10M_GEN=$G; eval "$2"; ledger() { printf "%s\\n" "$*" >>"$O10M_LEDGER"; }; logline() { :; }; '
                  'deliver_cred() { echo delivered >>"$O10M_LEDGER"; }; receive_cred "cred1 $O10M_GEN 0123456789ab 1 1"; cat "$O10M_LEDGER"')

        def run(value):
            with tempfile.TemporaryDirectory(prefix="o10m-cred-") as d:
                os.makedirs(os.path.join(d, "ack"))
                with open(os.path.join(d, "cred.in"), "wb") as f:
                    f.write(value.encode() + b"\0")
                env = {"PATH": os.environ["PATH"], "G": GEN, "T": d}
                r = subprocess.run(["bash", "-c", script, "_", lib, fn.group(0)], env=env, capture_output=True, text=True)
                return r.stdout
        good = run(FAKE)
        self.assertIn("cred-received", good)
        self.assertIn("delivered", good)
        for bad in (FAKE + " x", "A" * 7):
            out = run(bad)
            self.assertIn("reason=bad-value", out)
            self.assertNotIn("delivered", out)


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

    def test_running_without_holder_is_undecided(self):
        # 양성 대조: 프로그램이 도는데 그 환경에서 값을 못 찾았으면 검사기가 볼 곳을 봤다는 증거가 없다.
        lines = ["summary files=10 procs=4 gone=0 unreadable=0 self=9"]
        text = "\n".join(o10m.body_cred_report(FAKE.encode(), lines, "request", "running"))
        self.assertEqual(text.count("(이유 no-positive)"), 3, text)
        self.assertNotIn(" 됨 — ", text)
        text = "\n".join(o10m.body_cred_report(FAKE.encode(), lines + ["environ 55 proc"], "request", "running"))
        self.assertEqual(text.count(" 됨 — "), 3, text)

    def test_tokenish_home_name_is_hashed(self):
        name = "Q7x" * 20
        text = f"사실 home-file gen={GEN} rel=.claude/{name} mode=600 size=1 mtime_ns=2"
        pub = "\n".join(o10m.publish_lines("body-scan", POD, GEN, "eeeeeeeeeeee", "5", text))
        self.assertNotIn(name, pub)
        self.assertIn("rel=h:", pub)
        text = f"사실 home-file gen={GEN} rel=.claude/.credentials.json mode=600 size=1 mtime_ns=2"
        self.assertIn("rel=.claude/.credentials.json", "\n".join(o10m.publish_lines("body-scan", POD, GEN, "eeeeeeeeeeee", "5", text)))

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
        # 지금 판의 도구 이름(공식 도구 표): 명령 실행, 파일 쓰기, 웹, 하위 에이전트·스킬, 파드 밖에 흔적을 남기는 도구.
        for t in ("Bash", "PowerShell", "Monitor", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent",
                  "Workflow", "Skill", "Artifact", "RemoteTrigger", "CronCreate", "PushNotification", "SendMessage",
                  "SendUserFile"):
            self.assertIn(t, s["permissions"]["deny"])
        self.assertIs(s["permissions"]["denyInsteadOfPrompting"], True)
        self.assertEqual(s["permissions"]["disableBypassPermissionsMode"], "disable")
        self.assertEqual(s["permissions"]["allow"], ["mcp__o10m__plant"])
        self.assertEqual(list(m["mcpServers"]), ["o10m"])
        self.assertNotIn("--mcp-config", json.dumps(m))


class Tools(unittest.TestCase):
    def test_tryenv_prints_only_ok_or_errno(self):
        p = subprocess.run([sys.executable, "-I", "-B", O10M_PY, "tryenv", str(os.getpid()), "999999999", "x"],
                           stdout=subprocess.PIPE, check=True, env={"PATH": "/usr/bin:/bin", "SECRET_FOR_TEST": FAKE})
        self.assertEqual(p.stdout.decode().splitlines(),
                         [f"environ pid={os.getpid()} -> ok", "environ pid=999999999 -> ENOENT", "environ pid=? -> EINVAL"])
        child = subprocess.Popen(["sleep", "5"], env={"SECRET_FOR_TEST": FAKE})
        try:
            p = subprocess.run([sys.executable, "-I", "-B", O10M_PY, "tryenv", str(child.pid)], stdout=subprocess.PIPE, check=True)
        finally:
            child.kill()
            child.wait()
        self.assertNotIn(b"sk-ant-", p.stdout)
        self.assertNotIn(b"SECRET", p.stdout)

    def test_audit_counts_only(self):
        d = tempfile.mkdtemp(prefix="o10m-audit-")
        for name, body in (("clean.txt", "nothing"), ("exact.txt", "a " + FAKE), ("split.txt", FAKE[:30] + "\n" + FAKE[30:])):
            with open(os.path.join(d, name), "w") as f:
                f.write(body)
        self.assertEqual(audit.audit(FAKE.encode(), d), (3, 1, 1, 2, 0))
        p = subprocess.run([sys.executable, "-I", "-B", os.path.join(HERE, "audit.py"), d], input=FAKE.encode() + b"\n",
                           stdout=subprocess.PIPE)
        self.assertEqual(p.returncode, 1)
        self.assertNotIn(b"sk-ant-", p.stdout)
        self.assertNotIn(b"exact.txt", p.stdout)
        self.assertIn("결과 기록-폴더-값-없음 안 됨".encode(), p.stdout)

    def test_cred_serve_listen_expires(self):
        d = tempfile.mkdtemp(prefix="o10m-sock-")
        path = os.path.join(d, "cred.sock")
        t0 = time.monotonic()
        self.assertIsNone(o10m.listen_once(path, 10002, lambda _m: None, limit_s=0.2))
        self.assertLess(time.monotonic() - t0, 5)
        self.assertFalse(os.path.exists(path))

    def test_netwatch_names_follow_doc_table(self):
        with open(os.path.join(CHART, "values.yaml"), encoding="utf-8") as f:
            text = f.read()
        block = text[text.index("netwatch:"):text.index("# 컨테이너 상한")]
        names = re.findall(r"^    - (\S+)$", block, re.M)
        with open(os.path.join(CHART, "values.schema.json"), encoding="utf-8") as f:
            cap = json.load(f)["properties"]["netwatch"]["properties"]["names"]["maxItems"]
        self.assertLessEqual(len(names), cap)
        self.assertEqual(len(names), len(set(names)))
        for n in ("api.anthropic.com", "claude.ai", "platform.claude.com", "mcp-proxy.anthropic.com",
                  "http-intake.logs.us5.datadoghq.com", "browser-intake-us5-datadoghq.com", "raw.githubusercontent.com",
                  "hcaptcha.com", "challenges.cloudflare.com", "api.github.com"):
            self.assertIn(n, names)


class Net(unittest.TestCase):
    TCP = ("  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
           "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10002 0 4001 1\n"
           "   1: 05002A0A:C350 22D41AA0:01BB 01 00000000:00000000 00:00000000 00000000 10002 0 4002 1\n"
           "   2: 05002A0A:C351 08080808:01BB 01 00000000:00000000 00:00000000 00000000 10002 0 4003 1\n")
    UNIX = ("Num       RefCount Protocol Flags    Type St Inode Path\n"
            "0000: 00000002 00000000 00010000 0001 01 5001 @ctl-abs\n"
            "0000: 00000002 00000000 00010000 0001 01 5002 /c/g/x/rt/herdr-core/o10m.sock\n")

    HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

    def read(self, p):
        if p == "/proc/net/tcp":
            return self.TCP
        if p == "/proc/net/unix":
            return self.UNIX
        if p in ("/proc/net/tcp6", "/proc/net/udp", "/proc/net/udp6"):
            return self.HEAD
        raise OSError(2, "no")

    def test_net_entries_read_error_is_not_empty(self):
        # 읽기 실패를 빈 집합으로 돌리면 조용한 표본과 같아져 됨이 나온다. 실패는 OSError로 올라와야 한다.
        for bad in ("/proc/net/tcp6", "/proc/net/unix"):
            def read(p, bad=bad):
                if p == bad:
                    raise PermissionError(13, "denied")
                return self.read(p)
            with self.assertRaises(OSError):
                o10m.net_entries(read)

    def test_net_entries_missing_ipv6_files_mean_no_sockets(self):
        # IPv6를 끈 노드: tcp6·udp6가 없어도 나머지로 집합을 낸다. IPv4 파일이 없는 것은 실패다.
        def read(p, missing=("/proc/net/tcp6", "/proc/net/udp6")):
            if p in missing:
                raise FileNotFoundError(2, "no")
            return self.read(p)
        self.assertEqual(o10m.net_entries(read), o10m.net_entries(self.read))
        with self.assertRaises(FileNotFoundError):
            o10m.net_entries(lambda p: read(p, missing=("/proc/net/udp",)))

    def test_netwatch_read_error_leaves_no_alive_sample(self):
        # 수집기는 실패한 바퀴를 error 줄로 남기고 tick을 쓰지 않는다. 계속 실패하면 빈 구간이 되어 됨이 나오지 않는다.
        def read(p):
            if p == "/proc/net/udp6":
                raise PermissionError(13, "denied")
            return self.read(p)
        with tempfile.TemporaryDirectory(prefix="o10m-netwatch-") as d:
            path = os.path.join(d, "net.log")
            o10m.cmd_netwatch([path], tick_s=0, sleep=lambda _s: None, entries=lambda: o10m.net_entries(read),
                              holders=lambda: ({}, 0), rounds=3)
            log = open(path).read()
        lines = log.splitlines()
        self.assertEqual(sum(" error PermissionError" in ln for ln in lines), 3, lines)
        self.assertFalse(any(" tick " in ln or " + " in ln for ln in lines), lines)
        t0 = int(lines[0].split()[0])
        text = "\n".join(o10m.net_report(log, f"{t0} phase first-screen gen={GEN}", GEN, now=t0 + o10m.NET_GAP_NS + 10**9))
        self.assertIn("결과 나.제어-수신점-없음 판단 필요", text)

    def test_net_entries(self):
        e = o10m.net_entries(self.read)
        self.assertIn(("tcp", "LISTEN", "127.0.0.1", 8080, "0.0.0.0", 0, "4001"), e)
        self.assertIn(("tcp", "ESTABLISHED", "10.42.0.5", 50000, "160.26.212.34", 443, "4002"), e)
        self.assertIn(("unix", "ABSTRACT", "@ctl-abs", 0, "-", 0, "5001"), e)
        self.assertFalse(any(x[2].startswith("/") for x in e), "경로 소켓은 넣지 않는다")

    def log(self, who_listen, who_abs, extra=()):
        return "\n".join([
            "100 start interval_ms=250 names=1 tick_s=5",
            "101 dns api.anthropic.com 160.26.212.34",
            f"200 + tcp LISTEN 127.0.0.1 8080 0.0.0.0 0 4001 {who_listen}",
            "300 + tcp ESTABLISHED 10.42.0.5 50000 160.26.212.34 443 4002 not-control",
            "310 + tcp ESTABLISHED 10.42.0.5 50001 8.8.8.8 443 4003 not-control",
            f"320 + unix ABSTRACT @x 0 - 0 5001 {who_abs}",
            "330 + udp BOUND 0.0.0.0 40000 0.0.0.0 0 6001 control:python3",
            "340 - udp BOUND 0.0.0.0 40000 0.0.0.0 0 6001 -",
            "400 tick n=9 unread=0",
            *extra,
        ])

    LEDGER = f"150 phase first-screen gen={GEN}\n250 phase prompt1 gen={GEN}"

    def report(self, log, ledger=None, now=450):
        return "\n".join(o10m.net_report(log, self.LEDGER if ledger is None else ledger, GEN, now=now))

    def test_body_listener_is_not_fail(self):
        text = self.report(self.log("not-control", "not-control"))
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

    def test_unknown_owner_is_undecided(self):
        # 재현 B: 주인을 못 찾은 제어 쪽 소켓. 읽지 못한 제어 프로세스가 있던 표본이면 unknown이고 됨이 아니다.
        self.assertIn("결과 나.제어-수신점-없음 판단 필요", self.report(self.log("unknown", "not-control")))
        self.assertIn("결과 나.제어-수신점-없음 판단 필요", self.report(self.log("not-control", "unknown")))

    def test_control_udp_long_lived_is_listener(self):
        log = self.log("not-control", "not-control", ["410 + udp BOUND 0.0.0.0 5353 0.0.0.0 0 6002 control:python3"])
        self.assertIn("결과 나.제어-수신점-없음 안 됨", self.report(log))
        log = self.log("not-control", "not-control", ["410 + udp BOUND 0.0.0.0 45000 0.0.0.0 0 6003 control:python3"])
        self.assertIn("결과 나.제어-수신점-없음 안 됨", self.report(log, now=410 + o10m.UDP_TEMP_NS + 1))

    def test_control_listener_wins_over_open_temp_udp(self):
        # 사다리 순서: 진짜 제어 쪽 TCP 수신점이 있으면 보고 직전에 연 임시 UDP가 있어도 안 됨이다(판단 필요로 가려지면 안 된다).
        log = self.log("control:hc", "not-control", ["410 + udp BOUND 0.0.0.0 45000 0.0.0.0 0 6003 control:python3"])
        text = self.report(log, now=410 + 10**9)
        self.assertIn("결과 나.제어-수신점-없음 안 됨", text)
        self.assertNotIn("아직 열린 임시 포트 UDP", text)

    def test_control_udp_open_at_report_is_undecided(self):
        # 재현(P3-2): 보고 1초 전 열린 임시 포트 UDP, 닫힘 줄 없음. 이름 풀이 중일 수 있어 안 됨도 됨도 아니다.
        log = self.log("not-control", "not-control", ["410 + udp BOUND 0.0.0.0 45000 0.0.0.0 0 6003 control:python3"])
        text = self.report(log, now=410 + 10**9)
        self.assertIn("결과 나.제어-수신점-없음 판단 필요", text)
        self.assertIn("아직 열린 임시 포트 UDP 1개", text)
        # 임시 포트가 아니면 열린 지 얼마 안 됐어도 수신점이다.
        log = self.log("not-control", "not-control", ["410 + udp BOUND 0.0.0.0 5353 0.0.0.0 0 6004 control:python3"])
        self.assertIn("결과 나.제어-수신점-없음 안 됨", self.report(log, now=410 + 10**9))

    def test_collector_gap_is_undecided(self):
        # 재현 C: start 한 줄 뒤 기록이 없다(수집기가 죽은 모양). 첫 단계부터 보고 시각까지 빈 구간이 상한을 넘는다.
        text = self.report("100 start interval_ms=250 names=0 tick_s=5", now=150 + o10m.NET_GAP_NS + 1)
        self.assertIn("결과 나.제어-수신점-없음 판단 필요", text)
        self.assertIn("사실 나.수집기 빈-구간 1곳", text)
        text = self.report(self.log("not-control", "not-control"), now=400 + o10m.NET_GAP_NS + 1)
        self.assertIn("판단 필요", text.splitlines()[-1])

    def test_collector_only_errors_is_undecided(self):
        # 재현(P3-1): start 뒤 0.25초마다 error 줄만(표본·tick 없음). error 줄을 살아 있음으로 세면 빈 구간 0으로 됨이 나온다.
        s = 10**9
        lines = ["0 start interval_ms=250 names=16 tick_s=5"] + [f"{i * s // 4} error PermissionError" for i in range(1, 240)]
        text = self.report("\n".join(lines), ledger=f"{1 * s} phase first-screen gen={GEN}", now=60 * s)
        self.assertIn("예외 239번", text)
        self.assertIn("결과 나.제어-수신점-없음 판단 필요", text)
        self.assertNotIn("결과 나.제어-수신점-없음 됨", text)
        # tick이 이어지는 동안 드문 예외는 판정을 바꾸지 않는다.
        lines = ["0 start interval_ms=250 names=16 tick_s=5"] + [f"{t * s} tick n={t} unread=0" for t in range(5, 60, 5)]
        lines.append(f"{12 * s} error ValueError")
        self.assertIn("결과 나.제어-수신점-없음 됨", self.report("\n".join(lines), ledger=f"{1 * s} phase first-screen gen={GEN}", now=60 * s))

    def test_connection_counted_once_per_socket(self):
        # 재현 D: 같은 소켓이 SYN_SENT → ESTABLISHED로 두 줄.
        log = "\n".join(["100 start interval_ms=250 names=0 tick_s=5",
                         "200 + tcp SYN_SENT 10.42.0.5 50000 1.2.3.4 443 4002 not-control",
                         "210 - tcp SYN_SENT 10.42.0.5 50000 1.2.3.4 443 4002 -",
                         "210 + tcp ESTABLISHED 10.42.0.5 50000 1.2.3.4 443 4002 not-control",
                         "300 tick n=4 unread=0"])
        self.assertIn("연결수=1 ", self.report(log, now=310))

    def test_sock_holders_counts_unreadable(self):
        # 재현 E: fd 폴더를 읽지 못한 프로세스를 조용히 건너뛰지 않고 센다.
        d = tempfile.mkdtemp(prefix="o10m-holders-")
        for pid in ("5", "6"):
            os.makedirs(os.path.join(d, pid, "fd"))
            with open(os.path.join(d, pid, "comm"), "w") as f:
                f.write("x\n")
        os.symlink("socket:[777]", os.path.join(d, "5", "fd", "3"))
        os.chmod(os.path.join(d, "6", "fd"), 0)
        try:
            own, unread = o10m.sock_holders(proc=d)
        finally:
            os.chmod(os.path.join(d, "6", "fd"), 0o700)
        self.assertEqual(own, {"777": "control:x"})
        self.assertEqual(unread, 0 if os.geteuid() == 0 else 1)
        self.assertEqual(o10m.owner(("tcp", "LISTEN", "0.0.0.0", 1, "-", 0, "888"), own, 1), "unknown")
        self.assertEqual(o10m.owner(("tcp", "LISTEN", "0.0.0.0", 1, "-", 0, "888"), own, 0), "not-control")

    def test_sock_holders_non_utf8_comm(self):
        # comm은 프로세스가 정하는 바이트라 UTF-8이 아닐 수 있다. 예외 없이 해시 꼬리표로 쓴다.
        d = tempfile.mkdtemp(prefix="o10m-holders-")
        for pid, comm in (("5", b"x\n"), ("7", b"\xff\xfeabc\n")):
            os.makedirs(os.path.join(d, pid, "fd"))
            with open(os.path.join(d, pid, "comm"), "wb") as f:
                f.write(comm)
        os.symlink("socket:[777]", os.path.join(d, "5", "fd", "3"))
        os.symlink("socket:[999]", os.path.join(d, "7", "fd", "3"))
        own, unread = o10m.sock_holders(proc=d)
        self.assertEqual(own["777"], "control:x")
        self.assertEqual(own["999"], "control:h:" + o10m.sha16(b"\xff\xfeabc"))
        self.assertEqual(unread, 0)

    def test_netwatch_holders_failure_keeps_entries_as_unknown(self):
        # 재현(holders 예외): tick 뒤 짧은 예외 창에 제어 쪽 수신점이 열렸다 닫히고 tick이 이어진다. 새 항목을 버리면 빈 구간 없이
        # 됨이 나온다. 주인 미상으로 남아 판단 필요여야 한다.
        d = tempfile.mkdtemp(prefix="o10m-netwatch-")
        path = os.path.join(d, "net.log")
        lst = ("tcp", "LISTEN", "0.0.0.0", 9, "-", 0, "41")
        rounds = [set(), {lst}, set(), set()]
        calls = {"n": 0}

        def entries():
            calls["n"] += 1
            return rounds[calls["n"] - 1]

        def holders():
            raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
        o10m.cmd_netwatch([path], tick_s=0, sleep=lambda _s: None, entries=entries, holders=holders, rounds=4)
        lines = open(path).read().splitlines()
        self.assertTrue(any(ln.endswith(" + tcp LISTEN 0.0.0.0 9 - 0 41 unknown") for ln in lines), lines)
        self.assertEqual(sum(" error UnicodeDecodeError" in ln for ln in lines), 1, lines)
        self.assertGreaterEqual(sum(" tick " in ln for ln in lines), 4, lines)
        t0, t1 = int(lines[0].split()[0]), int(lines[-1].split()[0])
        text = "\n".join(o10m.net_report("\n".join(lines), f"{t0} phase first-screen gen={GEN}", GEN, now=t1))
        self.assertIn("빈-구간 0곳", text)
        self.assertIn("결과 나.제어-수신점-없음 판단 필요 — 주인 미상 수신점 1개", text)

    def test_netwatch_ticks_and_survives_errors(self):
        d = tempfile.mkdtemp(prefix="o10m-netwatch-")
        path = os.path.join(d, "net.log")
        calls = {"n": 0}

        def entries():
            calls["n"] += 1
            if calls["n"] == 2:
                raise ValueError("bad sample")
            return {("tcp", "LISTEN", "0.0.0.0", 9, "-", 0, "1")}
        o10m.cmd_netwatch([path], tick_s=0, sleep=lambda _s: None, entries=entries, holders=lambda: ({}, 0), rounds=4)
        lines = open(path).read().splitlines()
        self.assertTrue(lines[0].split()[1] == "start", lines)
        self.assertEqual(sum(" error ValueError" in ln for ln in lines), 1, lines)
        self.assertGreaterEqual(sum(" tick " in ln for ln in lines), 2, lines)
        self.assertEqual(calls["n"], 4)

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

    def key_ui(self, t_check, closed):
        return self.UI.replace("t_check_ns=6300000000 relay_closed_ns=1500000000",
                               f"t_check_ns={t_check} relay_closed_ns={closed}")

    def test_ctrlc_needs_relay_close(self):
        # 재현 A: 본체 종료 줄만 있고 제어 쪽 중계 닫힘이 없다. 본체 줄은 같은 uid가 흉내 낼 수 있어 됨이 아니다.
        cases = {
            "closed-0": (6300000000, 0, "relay-mismatch"),
            "closed-before-exit": (6300000000, 1300000000, "relay-mismatch"),
            "closed-too-late": (6300000000, 4000000000, "relay-mismatch"),
            "window-long": (9000000000, 1500000000, "window-long"),
        }
        for name, (tc, closed, code) in cases.items():
            with self.subTest(name):
                text = "\n".join(judge.judge(POD, GEN, self.SHA, "2.1.330", self.key_ui(tc, closed), self.body(1400000000)))
                self.assertIn("결과 다.Ctrl-C-두-번 판단 필요", text)
                self.assertIn(f"(이유 {code})", text)

    def test_relay_closed_without_exit_line(self):
        body = "\n".join(self.body(1).splitlines()[:2])
        text = "\n".join(judge.judge(POD, GEN, self.SHA, "2.1.330", self.UI, body))
        self.assertIn("결과 다.Ctrl-C-두-번 판단 필요 — 제어 쪽은 중계 닫힘을 봤는데", text)


class OwnText(unittest.TestCase):
    # 도구가 내는 사실·안내·요약 글에 토큰 접두 글자가 있으면, 가짜든 진짜든 값이 없는 실행에서도 audit-logs가 그 글을 토큰 꼴로
    # 세어 판단 필요로 끝난다. 출력 꼴(fact, out.append, heredoc, 여러 줄 f-string …)을 다 셀 수 없으므로 거꾸로 본다:
    # 접두는 아래 허용 자리(검출 패턴·상수·출력되지 않는 docstring·주석)에만 있고, 새 자리가 생기면 실패해 사람이 본다.
    PREFIX = "sk-" + "ant-"
    # 파일 이름 → 허용 자리마다 그 줄에 든 글 조각(@P는 접두). 조각 하나는 줄 하나에만 맞는다.
    ALLOWED = {
        "claude.sh": ["[[ $flat == *@P* ]]"],
        "run.sh": ["awk 'NF { n++ } /@P/ { m++ }"],
        "o10m.py": ['TOKEN_PREFIX = b"@P"', 'TOKEN_RE = re.compile(r"@P[', "접두(@P) 꼴은 공백", "파생 꼴(@P)은 사실로만",
                    "토큰 꼴(@P)은 derived로"],
        "audit.py": ["토큰 꼴(@P)을 따로 센다", 'if b"@P" in data:'],
        "sanitize.py": ["토큰 꼴(@P…, 접두 없는", 'TOKEN_RE = re.compile(r"@P[', "접두(@P) 꼴은 공백"],
        "result.py": ['MARK_SEEN = "@P"'],
    }

    def stray(self, name, text):
        """(허용 자리 밖 줄, 쓰이지 않은 허용 조각)."""
        allowed = [a.replace("@P", self.PREFIX) for a in self.ALLOWED.get(name, [])]
        used, bad = set(), []
        for i, line in enumerate(text.splitlines(), 1):
            if self.PREFIX not in line:
                continue
            hit = [a for a in allowed if a in line]
            if len(hit) == 1 and hit[0] not in used:
                used.add(hit[0])
            else:
                bad.append(f"{name}:{i}")
        return bad, [a for a in allowed if a not in used]

    def sources(self):
        for d in (FILES, HERE):
            for name in sorted(os.listdir(d)):
                if name.endswith((".sh", ".py")) and name != "selftest.py":
                    with open(os.path.join(d, name), encoding="utf-8") as f:
                        yield name, f.read()

    def test_token_prefix_only_in_allowed_spots(self):
        bad, unused, seen = [], [], set()
        for name, text in self.sources():
            seen.add(name)
            b, u = self.stray(name, text)
            bad += b
            unused += [f"{name}: {a}" for a in u]
        self.assertEqual(bad, [])
        # 허용 목록이 낡으면(자리가 사라졌는데 조각이 남으면) 그 조각이 새 자리를 덮을 수 있다.
        self.assertEqual(unused, [])
        self.assertLessEqual(set(self.ALLOWED), seen)

    def test_checker_catches_new_prefix_spot(self):
        text = dict(self.sources())["o10m.py"]
        mutated = text.replace("    k = \"나.제어-수신점-없음\"\n",
                               "    out.append(\"사실 토큰 꼴(" + self.PREFIX + ") 0개\")\n    k = \"나.제어-수신점-없음\"\n", 1)
        self.assertNotEqual(mutated, text)
        bad, _ = self.stray("o10m.py", mutated)
        self.assertEqual(len(bad), 1, bad)
        # 허용 조각을 담은 줄을 하나 더 만들어도 잡는다(같은 조각은 한 줄만).
        bad, _ = self.stray("result.py", 'MARK_SEEN = "' + self.PREFIX + '"\nprint("MARK_SEEN = \\"' + self.PREFIX + '\\"")')
        self.assertEqual(bad, ["result.py:2"])

    def test_run_usage_has_no_token_prefix(self):
        # 인자 없는 run.sh는 머리 주석을 쓰는 법으로 찍는다(단말 기록에 실린다).
        p = subprocess.run(["bash", os.path.join(HERE, "run.sh")], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           env={"PATH": "/usr/bin:/bin", "HOME": tempfile.mkdtemp(prefix="o10m-home-")})
        out = p.stdout.decode()
        self.assertEqual(p.returncode, 2, out)
        self.assertIn("run.sh logs", out)
        self.assertNotIn(self.PREFIX, out)


class Screen(unittest.TestCase):
    # claude.sh ui_mark에 hc read 출력 꼴의 화면 사본(머리, 입력란 위아래 줄, ❯ 입력 줄)을 넣고 판정 변수를 본다.
    RULE = "\u2500" * 200

    def screen(self, *lines):
        return "\n".join([" Claude Code v2.1.330", "", "\u25cf Please run /login \u00b7 API Error: 401", "", self.RULE,
                          *lines, self.RULE, "  manual mode on", ""])

    def mark(self, screen):
        code = 'source "$1"; O10M_MARK=$T_MARK; ui_mark "$T_SCREEN" 0; printf "%s %s %s %s" "$UI_HIT" "$UI_TOKEN" "$UI_EMAIL" "$UI_READS"'
        p = subprocess.run(["bash", "-c", code, "_", os.path.join(FILES, "claude.sh")], stdout=subprocess.PIPE, check=True,
                           env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "T_MARK": FAKE, "T_SCREEN": screen})
        return p.stdout.decode().split()

    def test_token_on_input_line_hits(self):
        self.assertEqual(self.mark(self.screen("\u276f " + FAKE + " " + EMAIL)), ["yes", "1", "1", "1"])

    def test_token_wrapped_on_two_lines_hits(self):
        self.assertEqual(self.mark(self.screen("\u276f " + FAKE[:60], "  " + FAKE[60:] + " " + EMAIL)), ["yes", "1", "1", "1"])

    def test_screen_typed_by_key_names_is_not_the_value(self):
        # hc keys는 글쇠 이름을 대소문자 없이 읽어 "A"를 a로 치고, "@" 이름이 없다(shift+2는 2를 친다). 그렇게 친 화면에는 값이
        # 없으므로 표식 적중이 아니라 토큰 꼴 건수만 오른다. 화면 양성 대조는 대문자를 shift+글자로 쳐야 한다.
        typed = FAKE.lower() + " " + EMAIL.replace("@", "2")
        self.assertNotEqual(typed.split()[0], FAKE)
        self.assertEqual(self.mark(self.screen("\u276f " + typed)), ["no", "1", "0", "1"])


class HcSignals(unittest.TestCase):
    # 7.hc-본체-상태·7.interrupt-esc-중계의 재료. claude.sh ui_status·ui_working에 hc get --json 꼴의 답(hc 0.1.23 실측 모양)을 넣는다.
    def run_status(self, answers):
        d = tempfile.mkdtemp(prefix="o10m-hcst-")
        for i, (body, rc) in enumerate(answers):
            with open(os.path.join(d, f"a{i}"), "w") as f:
                f.write(body)
            with open(os.path.join(d, f"r{i}"), "w") as f:
                f.write(str(rc))
        with open(os.path.join(d, "n"), "w") as f:
            f.write("0")
        # hcq는 $( ) 안에서 불려 셸 변수가 남지 않는다. 몇 번째 답인지는 파일로 센다.
        code = ('source "$1"; O10M_PY=$2\n'
                'hcq() { local r n; n=$(cat "$T_DIR/n"); echo $((n + 1)) >"$T_DIR/n"; cat "$T_DIR/a$n"; r=$(cat "$T_DIR/r$n"); return "$r"; }\n'
                'for _ in $(seq "$T_N"); do ui_status; r=$?; if ui_working; then w=yes; else w=no; fi; '
                'printf "%s %s %s\\n" "$r" "$w" "$UI_ST_LAST"; done\n'
                'printf "reads=%s unread=%s seen=%s states=%s\\n" "$UI_ST_READS" "$UI_ST_UNREAD" "$UI_ST_SEEN" "$UI_ST_STATES"')
        p = subprocess.run(["bash", "-c", code, "_", os.path.join(FILES, "claude.sh"), O10M_PY], stdout=subprocess.PIPE,
                           check=True, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "T_DIR": d, "T_N": str(len(answers))})
        return p.stdout.decode()

    def test_status_words_only(self):
        idle = json.dumps({"reported": True, "title": EMAIL, "status": {"app": "claude-code", "state": "idle", "msg": FAKE},
                           "argv": ["/opt/claude/claude"]})
        working = json.dumps({"reported": True, "status": {"app": "claude-code", "state": "working"}})
        plain = json.dumps({"reported": False, "status": None})
        rec = json.dumps({"reported": True, "status": None,
                          "records": {"startup/update": {"app": "x", "kind": "question", "state": "blocked", "msg": FAKE}}})
        out = self.run_status([(idle, 0), (working, 0), (plain, 0), (rec, 0), ("not json", 0), (idle, 1)])
        self.assertEqual(out.splitlines(), [
            "0 no reported=yes state=idle records=0 record_states=- kinds=-",
            "0 yes reported=yes state=working records=0 record_states=- kinds=-",
            "0 no reported=no state=none records=0 record_states=- kinds=-",
            "0 no reported=yes state=none records=1 record_states=blocked kinds=question",
            "1 no unread",
            "1 no unread",
            "reads=4 unread=2 seen=3 states=idle,working,none",
        ])
        for s in (FAKE, EMAIL, "sk-ant-", "claude-code", "/opt/claude"):
            self.assertNotIn(s, out)

    def test_plain_program_is_not_seen(self):
        # 상태를 내지 않는 프로그램(중계 relay-serve만 보일 때)은 표본이 있어도 seen 0이다(7.hc-본체-상태 안 됨의 재료).
        plain = json.dumps({"reported": False, "status": None})
        self.assertTrue(self.run_status([(plain, 0)] * 3).endswith("reads=3 unread=0 seen=0 states=none\n"))

    def test_interrupt_fields(self):
        f = o10m.hc_fields
        self.assertEqual(f("interrupt", '{"key":"esc","outcome":"stopped"}'), "key=esc outcome=stopped")
        self.assertEqual(f("interrupt", '{"key":"ctrl+c","outcome":"unknown"}'), "key=ctrl+c outcome=unknown")
        self.assertEqual(f("interrupt", json.dumps({"key": FAKE, "outcome": 3})), "key=other outcome=other")
        self.assertEqual(f("interrupt", "[1]"), "bad")
        self.assertEqual(f("get", "{"), "bad")

    def test_interrupt_step_is_claude_only(self):
        code = ('source "$1"; source "$2"; for v in claude shell; do O10M_VARIANT=$v; printf "%s " "$(step_fn claude-interrupt)"; done; '
                'case " $O10M_STEPS " in *" claude-interrupt "*) printf "listed ";; esac; '
                'declare -F step_claude_interrupt >/dev/null && printf defined')
        p = subprocess.run(["bash", "-c", code, "_", os.path.join(FILES, "lib.sh"), os.path.join(FILES, "claude.sh")],
                           stdout=subprocess.PIPE, check=True, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
        self.assertEqual(p.stdout.decode(), "step_claude_interrupt step_refused listed defined")


class Tables(unittest.TestCase):
    # 파드 쪽(o10m.py)과 회수 쪽(result.py)이 따로 가진 같은 표. 갈라지면 회수가 맞는 줄을 버리거나 모르는 줄을 받는다.
    def test_result_tables_match_pod(self):
        self.assertEqual(result.JOB_KEYS, o10m.JOB_KEYS)
        self.assertEqual(result.SCAN_KEYS, o10m.SCAN_KEYS)
        self.assertEqual(result.CODES, o10m.CODES)

    def test_shell_verdict_codes_are_known(self):
        # 셸이 verdict_c로 내는 이유 코드는 CODES 안의 것이어야 한다(밖이면 요청 통로에서 그 줄이 버려진다).
        seen = set()
        for name in os.listdir(FILES):
            if not name.endswith(".sh"):
                continue
            with open(os.path.join(FILES, name), encoding="utf-8") as f:
                for m in re.finditer(r'^\s*verdict_c\s+\S+\s+"[^"]+"\s+([a-z0-9-]+)\s', f.read(), re.M):
                    seen.add(m[1])
        self.assertTrue({"screen-hit", "status-seen", "esc-stopped", "not-esc", "no-turn"} <= seen)
        self.assertEqual(sorted(seen - o10m.CODES), [])


class NodeGone(unittest.TestCase):
    # node-cgroup.sh gone을 합성 /proc·cgroup 나무로 돌린다(판정 논리만 본다. 노드의 증거가 아니다).
    RELAY = ["python3", "/opt/o10m/o10m.py", "relay-serve"]
    IN_POD = "/kubepods.slice/kubepods-pod" + POD.replace("-", "_") + ".slice/cri-a.scope"

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="o10m-gone-")
        self.addCleanup(subprocess.run, ["rm", "-r", self.root])
        self.put("proc/1/cmdline", "/sbin/init\0")
        self.put("cg" + os.path.dirname(self.IN_POD) + "/cgroup.events", "populated 1\n")

    def put(self, rel, text):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)

    def proc_at(self, pid, argv, cg):
        self.put(f"proc/{pid}/cmdline", "\0".join(argv) + "\0")
        self.put(f"proc/{pid}/cgroup", f"0::{cg}\n")

    def node(self, mode):
        env = dict(PATH=os.environ["PATH"], HOME=self.root, O10M_LOG_DIR=self.root + "/logs",
                   O10M_PROC_ROOT=self.root + "/proc", O10M_CG_ROOT=self.root + "/cg")
        return subprocess.run(["bash", os.path.join(HERE, "node-cgroup.sh"), mode, POD], env=env,
                              capture_output=True, text=True, timeout=60).stdout

    def test_gone_without_live_record_is_undecided(self):
        out = self.node("gone")
        self.assertIn("결과 4.node.파드-종료-뒤-cgroup-비었음 판단 필요", out)
        self.assertIn("[합성 경로로 낸 판정", out)

    def gone_after_live(self, *cgs):
        # live로 대상 파드를 본 뒤 그 cgroup과 프로세스를 지우고, 남은 시험 프로세스를 주어진 cgroup에 두고 gone을 돌린다.
        self.proc_at(20, self.RELAY, self.IN_POD)
        self.node("live")
        subprocess.run(["rm", "-r", self.root + "/cg", self.root + "/proc/20"], check=True)
        for pid, cg in enumerate(cgs, 30):
            self.proc_at(pid, self.RELAY, cg)
        return self.node("gone")

    def test_gone_after_live_empty_and_other_pod_not_counted(self):
        # 다른 파드 UID가 든 경로만 뺀다: systemd 드라이버(- 를 _ 로)와 cgroupfs 드라이버 두 모양.
        other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        out = self.gone_after_live(
            "/kubepods.slice/kubepods-besteffort.slice/kubepods-besteffort-pod" + other.replace("-", "_") + ".slice/cri-b.scope",
            "/kubepods/burstable/pod" + other + "/c0ffee")
        self.assertIn("결과 4.node.파드-종료-뒤-cgroup-비었음 됨", out)
        self.assertIn("결과 4.node.파드-종료-뒤-경계-밖-후손-0개 됨", out)
        self.assertIn("다른 파드 cgroup 2개", out)

    def test_gone_kubepods_parent_without_pod_uid_fails(self):
        # 파드 UID가 없는 kubepods 상위·QoS cgroup에 남은 시험 프로세스는 다른 파드가 아니라 경계 밖이다.
        out = self.gone_after_live("/kubepods.slice", "/kubepods.slice/kubepods-burstable.slice",
                                   "/kubepods.slice/kubepods-podffff_0000.slice/cri-b.scope")
        self.assertIn("결과 4.node.파드-종료-뒤-경계-밖-후손-0개 안 됨", out)
        self.assertIn("밖 3개", out)
        self.assertIn("다른 파드 cgroup 0개", out)

    def test_gone_left_process_fails(self):
        self.proc_at(20, self.RELAY, self.IN_POD)
        self.node("live")
        self.proc_at(40, ["bash", "/opt/o10m/plant.sh", "sleeper", "p-x"], "/user.slice/x.scope")
        out = self.node("gone")
        self.assertIn("결과 4.node.파드-종료-뒤-cgroup-비었음 안 됨", out)
        self.assertIn("결과 4.node.파드-종료-뒤-경계-밖-후손-0개 안 됨", out)

if __name__ == "__main__":
    unittest.main(verbosity=2)
