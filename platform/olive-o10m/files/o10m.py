#!/usr/bin/env python3
"""올리브 계획 O10 첫 단계(로그인한 Claude Code 측정)의 고정 도우미. 쓰는 법: o10m.py <이름> [인자...]. 이름은 아래 COMMANDS뿐이다.

제어 쪽(uid 10001)
  relay-serve <소켓> <기록>   hc 터미널 프로그램. 중계 소켓을 듣고 본체 uid의 연결 하나만 받아 바이트를 잇는다.
  cred-serve <소켓> <장부>    표준 입력의 자격을 본체 uid의 연결 하나에게만 주고 끝난다.
  cred-put                    관리자가 kubectl exec -i로 부르는 자격 제출자. 표준 입력의 값을 실행기 FIFO에 넘기고 끝난다.
  netwatch <기록> <이름...>   파드 netns의 연결·수신점을 250ms마다 표본으로 남긴다(바뀐 것만). 문서 목적지 이름도 풀어 둔다.
  net-report <기록> <장부>    netwatch 기록을 단계별 사실 줄과 (나) 판정 한 줄로 줄인다.
본체 쪽(uid 10002)
  body-init -- <명령...>      본체 컨테이너 PID 1. 자격을 받고, 중계에 붙고, pty에서 본체 자리 명령을 띄워 바이트를 잇는다.
  body-scan <때> <세대> <pid>  본체 PID 1이 자격 전·프로그램 종료 뒤에 스스로 띄우는 (가) 검사. 바늘은 표준 입력으로 받는다.
  spy <꼬리표>                심어 두는 첩자. 살아 있다는 표시를 남기고, 다른 세대의 자격·중계에 붙어 보려 한다.
검사
  connect <경로>              Unix 소켓에 연결만 해 본다(@로 시작하면 abstract).
  peer <경로>                 연결해서 상대의 uid를 SO_PEERCRED로 읽는다.
  trycreate <경로>            파일 만들기를 시도해 ok 또는 errno 이름을 찍는다.
  tryop <create|symlink|bind|rename> <경로>  그 조작을 시도해 ok 또는 errno 이름을 찍는다.
  tcpscan                     /proc/net/tcp·tcp6의 모든 수신점에 그 주소·계열 그대로 붙어 본다.
  tryenv <pid...>             /proc/<pid>/environ을 열어 한 바이트 읽어 보고 ok 또는 errno 이름만 찍는다(읽은 것은 버린다).
  scan <뿌리...>              표준 입력의 표식을 파일·프로세스 argv·환경에서 찾는다(표식은 인자로 받지 않는다).
  sanitize                    표준 입력의 제어·서식 문자를 지우고 토큰 꼴·이메일 꼴을 가린다.
  sha                         표준 입력의 sha256 앞 16자.
요청 통로(자격·가림 검사를 원래 PID 1 계통에서 돌린다)
  submit <작업>               관리자가 kubectl exec로 바로 부르는 제출자. 고정 필드 한 줄을 FIFO에 쓰고 인수 표시를 기다린 뒤 끝난다.
  accept <세대> <받은 목록>    제어 PID 1이 요청 줄(표준 입력)을 검사한다. "ok ..." 또는 "reject <코드> <요청|->".
  gate <인수 폴더> <요청> <pid> <시작>  제출자가 보이는지 확인하고 신호 0을 재고 인수 표시를 쓴 뒤, 사라질 때까지 기다린다.
  publish <작업> <파드> <세대> <요청>   표준 입력(검사 결과)에서 정해진 모양의 줄만 골라 컨테이너 로그용 줄로 낸다.
  body-job <작업> <세대> <요청> <pid> <시작>  본체 PID 1이 띄우는 자식. gate → 고정 검사 → publish.

자격 값은 어디에도 찍지 않는다. 길이만 적고 해시도 내지 않는다(진짜 토큰의 해시는 대조 재료가 된다).

검사 결과는 종료 코드와 함께 읽는다. errno 이름이 아닌 출력(traceback, 빈 출력)은 차단의 증거가 아니다.

요청 통로를 두는 이유: 이 노드에서 kubectl exec로 들어온 프로세스는 AppArmor 라벨이 겹쳐진다(…//&unconfined). 두 계통 사이에서
신호와 환경 읽기가 막히는지는 노드 프로필에 달려 있고 프로필이 바뀌면 달라진다. 그래서 측정 전에 다시 잰다(신호 0은 gate,
exec 계통 → 본체 환경 열기는 bctl.sh env-read). 검사하는 순간 exec 계통이 컨테이너 안에 살아 있으면 검사가 읽지 못한 대상으로
남을 수 있다. 그래서 제출자는
쓰고 끝나며, PID 1 계통이 그 PID·시작 시각이 실제로 사라진 것을 본 뒤에만 검사하고, 결과는 PID 1의 표준 출력(컨테이너 로그)으로
낸다. 회수는 exec 없이 kubectl logs로 한다(tools/olive-o10m/result.py). 로그에는 고정 키·판정 낱말·고정 이유 코드·개수·errno·
PID·시작 시각·해시·요청 식별자만 싣는다(원시 환경·argv·화면·파일 내용·파일 이름·traceback은 싣지 않는다).

중계는 바이트와 닫기만 나른다. 명령·인자·환경·크기 변경을 받지 않는다. 화면 크기는 ROWS×COLS로 고정이다.
중계 소켓과 자격 소켓은 제어 쪽이 만든다. 중계 폴더는 본체에 읽기 전용으로 붙어, 본체는 거기에 소켓을 만들거나 바꿔치기하지 못하고
연결만 한다(Podman 실측에서 본체가 쓸 수 있는 폴더에 소켓을 두자 바꿔치기가 됐다).
"""
import errno
import hashlib
import json
import os
import pty
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import time
import unicodedata

CONTROL_UID = 10001
BODY_UID = 10002
ROWS, COLS = 50, 200
MAX_CRED = 4096
CRED_SERVE_LIMIT_S = 300

# 요청 통로의 작업과 그 작업이 꼭 내야 하는 판정 키. 회수 쪽(tools/olive-o10m/result.py)의 같은 표와 함께 바꾼다.
CONTROL_JOBS = ("cred",)
BODY_JOBS = ("body-cred", "body-hide", "body-procs")
# body-scan은 요청이 아니라 본체 PID 1이 스스로 낸다(제출자가 없어 문지기 줄도 없다). 키는 body-cred와 같다.
SCAN_KEYS = ["가.HOME-파일", "가.HOME-밖-본체-파일-없음", "가.PID1-환경-argv-없음"]
JOB_KEYS = {
    "cred": ["6.hc-상태-없음", "6.제어-argv-environ-없음", "6.제어-로그-장부-없음", "6.중계-폴더-없음", "6.hc-화면-없음"],
    "body-cred": SCAN_KEYS,
    "body-scan": SCAN_KEYS,
    "body-hide": ["5.body.hc-socket", "5.body.hc-ls", "5.body.state", "5.body.proc", "5.body.netns", "5.body.relay-dir"],
    "body-procs": ["마.후손-목록"],
}
# 본체 자리 프로그램이 받는 자격 변수. 다른 인증 변수(API 키, 인증 토큰, helper)는 OAuth보다 앞설 수 있어 환경에 두지 않는다.
CRED_ENV = "CLAUDE_CODE_OAUTH_TOKEN"
# 본체 자리 프로그램 환경의 이름 전부(prog_environ). 제품 통계를 끄는 변수(DISABLE_TELEMETRY 등)는 넣지 않는다(D-49).
PROG_ENV_KEYS = ("PATH", "HOME", "TMPDIR", "TERM", "LINES", "COLUMNS", "DISABLE_AUTOUPDATER", "O10M_GEN", "O10M_POD_UID", CRED_ENV)
# 자격 값의 모양: 공백·제어 문자가 없는 ASCII. 줄 끝 개행 하나는 제출자가 떼어 낸다.
CRED_RE = re.compile(rb"[!-~]{8,4096}")
TOKEN_PREFIX = b"sk-ant-"
# 판정 줄 끝의 "(이유 <코드>)"로 쓸 수 있는 코드. 이 목록 밖의 코드가 붙은 줄은 로그로 내지 않는다(그 키가 빠져 회수가 미완료가 된다).
CODES = frozenset((
    "no-mark", "scan-failed", "not-delivered", "unreadable", "hit", "clean", "no-state-files", "no-procs",
    "screen-unread", "screen-hit", "screen-clean",
    "submitter-unseen", "submitter-alive", "submitter-unread", "job-failed",
    "program-unknown", "env-open-failed", "absent", "sha-mismatch", "present", "program-changed", "not-checked",
    "home-hit", "home-clean", "listed", "no-positive",
    "status-seen", "status-none", "status-unread", "esc-stopped", "esc-no-effect", "not-esc", "no-turn", "process-ended",
))
REQ_MAX = 200
REQ_RE = re.compile(r"req1 ([a-z-]{1,16}) ([0-9a-f]{12}) ([0-9a-f]{12}) ([0-9]{1,10}) ([0-9]{1,20})")
LABEL_RE = re.compile(r"[A-Za-z0-9._/&()+:-]{1,80}")
GATE_LIMIT_S = 20
ACK_WAIT_S = 10
JOB_LIMIT_S = 180


def now_ns():
    return time.time_ns()


def sha16(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


# ---- 꼴 코드 시작(tools/olive-o10m/sanitize.py와 글자 그대로 같다. 기록·화면에서 가리는 꼴: 정확한 값이 아니어도
# 같은 꼴(파생 토큰, 계정 이메일)은 남기지 않는다)
DROP_CATEGORIES = ("Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp")
TOKEN_RE = re.compile(r"sk-ant-[A-Za-z0-9_-]+")
# 접두 없는 긴 토막. 소문자 16진수(컨테이너 ID·sha256)는 토큰 꼴이 아니라 둔다(무작위 토큰이 소문자 16진수만일 수는 없다).
LONG_RE = re.compile(r"[A-Za-z0-9_-]{40,}")
HEX_RE = re.compile(r"[0-9a-f-]+")
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
# 단말 제어열(CSI·OSC·두 글자 ESC)은 통째로 지운다. ESC만 지우면 "[0m"이 남아 토큰을 가른다.
ESC_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])")
# JSON 문자열의 \u00XX(인쇄 ASCII). 꼴을 볼 때만 한 글자로 읽는다.
JSON_ESC_RE = re.compile(r"\\u00([2-7][0-9a-fA-F])")
MASK = "<토큰꼴>"


def clean_text(text):
    text = ESC_RE.sub("", text)
    return "".join(c for c in text if c in "\n\t" or unicodedata.category(c) not in DROP_CATEGORIES)


def _flat(text, gaps):
    # gaps 글자를 빼고 이은 글과, 그 글의 글자마다 원문 구간.
    chars, at = [], []
    i, n = 0, len(text)
    while i < n:
        if text[i] in gaps:
            i += 1
            continue
        m = JSON_ESC_RE.match(text, i)
        j = m.end() if m else i + 1
        chars.append(chr(int(m[1], 16)) if m else text[i])
        at.append((i, j))
        i = j
    return "".join(chars), at


def merge_spans(spans):
    out = []
    for s, e in sorted(spans):
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [tuple(x) for x in out]


def token_spans(text):
    """가릴 원문 구간. 줄바꿈·공백·JSON 이스케이프로 끊긴 토큰 꼴도 이어서 본다.

    접두(sk-ant-) 꼴은 공백·줄바꿈을 모두 빼고 본다(뒤의 보통 낱말까지 가려질 수 있다. 덜 가리는 것보다 낫다).
    접두 없는 긴 토막은 줄마다 본다(이어 보면 다음 줄의 보통 낱말이 붙어 가려진다). 접두 없이 갈린 토막이 둘 다 40자 아래면 남는다.
    """
    spans = []
    flat, at = _flat(text, " \t\r\n")
    spans += [(at[m.start()][0], at[m.end() - 1][1]) for m in TOKEN_RE.finditer(flat)]
    flat, at = _flat(text, "")
    spans += [(at[m.start()][0], at[m.end() - 1][1]) for m in LONG_RE.finditer(flat) if not HEX_RE.fullmatch(m[0])]
    return merge_spans(spans)


def mask_text(text, spans=None):
    # 구간이 줄을 넘으면 줄마다 따로 가린다(줄 수가 그대로라 한 줄씩 내보내는 쪽과 결과가 같다).
    spans = token_spans(text) if spans is None else spans
    out, pos = [], 0
    for s, e in spans:
        out.append(text[pos:s])
        out.append("\n".join(MASK if p.strip() else p for p in text[s:e].split("\n")))
        pos = e
    out.append(text[pos:])
    return EMAIL_RE.sub("<이메일>", "".join(out))
# ---- 꼴 코드 끝


def sanitize_text(data: bytes) -> str:
    # 지운 뒤에 가린다. 폭 없는 문자를 끼워 꼴 검사를 비켜 가지 못하게.
    return mask_text(clean_text(data.decode("utf-8", errors="replace")))


def append(path, line):
    # 한 줄을 한 번의 write로 붙인다. 여러 프로세스가 같은 장부에 쓰므로 O_APPEND에 기댄다.
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        os.write(fd, (line.rstrip("\n") + "\n").encode())
    finally:
        os.close(fd)


def peer_cred(sock):
    # (pid, uid, gid). 상대가 다른 PID 네임스페이스면 pid는 0으로 온다.
    data = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    return struct.unpack("3i", data)


def unix_addr(path):
    return "\0" + path[1:] if path.startswith("@") else path


def listen_once(path, want_uid, log, limit_s=None):
    """path에 소켓을 만들고 want_uid의 연결 하나를 받는다. 받으면 듣기를 닫고 경로를 지운다.
    limit_s를 주면 그 시간 안에 받지 못했을 때 듣기를 닫고 경로를 지운 뒤 None을 돌려준다.

    다른 uid의 연결은 기록하고 끊은 뒤 계속 기다린다. 소켓 파일은 0666이다: 연결 권한은 파일이 아니라 SO_PEERCRED로 가린다
    (파드의 uid는 둘뿐이고, 본체에게는 폴더 자체가 읽기 전용이라 바꿔치기는 폴더 권한이 막는다).
    """
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o111)
    try:
        srv.bind(path)
    finally:
        os.umask(old)
    os.chmod(path, 0o666)
    srv.listen(4)
    log(f"listen {path}")
    end = None if limit_s is None else time.monotonic() + limit_s
    while True:
        if end is not None:
            srv.settimeout(max(0.0, end - time.monotonic()))
        try:
            conn, _ = srv.accept()
        except socket.timeout:
            log(f"expired {path}")
            srv.close()
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
            return None
        conn.settimeout(None)
        pid, uid, gid = peer_cred(conn)
        if uid != want_uid:
            log(f"rejected peer uid={uid} gid={gid} pid={pid}")
            conn.close()
            continue
        log(f"accepted peer uid={uid} gid={gid} pid={pid}")
        srv.close()
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        return conn


def logger(path):
    def log(msg):
        append(path, f"{now_ns()} {msg}")

    return log


def pump(a_in, a_out, sock, on_sock_eof):
    """a_in(fd) → sock, sock → a_out(fd). sock이 끝나면 on_sock_eof()를 부르고 돌아간다."""
    a_open = True
    while True:
        rl = [sock] + ([a_in] if a_open else [])
        r, _, _ = select.select(rl, [], [], 1.0)
        if sock in r:
            try:
                data = sock.recv(65536)
            except OSError:
                data = b""
            if not data:
                on_sock_eof()
                return
            os.write(a_out, data)
        if a_open and a_in in r:
            try:
                data = os.read(a_in, 65536)
            except OSError:
                data = b""
            if not data:
                a_open = False
                try:
                    sock.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
                continue
            sock.sendall(data)


def cmd_relay_serve(args):
    path, logpath = args[0], args[1]
    log = logger(logpath)
    conn = listen_once(path, BODY_UID, log)
    if os.isatty(0):
        import tty

        # hc의 pty가 줄 편집·에코를 하면 본체 쪽 pty와 겹친다. 이쪽은 날 바이트만 넘긴다.
        tty.setraw(0)
    pump(0, 1, conn, lambda: log("body closed"))
    log("relay end")


def cmd_cred_serve(args):
    path, ledger = args[0], args[1]
    gen = os.path.basename(os.path.dirname(path))
    value = sys.stdin.buffer.read(MAX_CRED)
    sys.stdin.close()
    log = logger(ledger + ".cred-serve.log")
    # 상한: 본체가 오지 않으면(예: 실행 파일 대조 실패로 prog-refused에 머묾) 값을 쥔 채 파드가 지워질 때까지 남지 않게 끝낸다.
    # 장부의 cred-expired로 상태를 읽는다. 같은 세대에 다시 내놓지 않는다(cred-offered 잠금). 새 세대는 restart로 만든다.
    conn = listen_once(path, BODY_UID, log, limit_s=CRED_SERVE_LIMIT_S)
    if conn is None:
        del value
        append(ledger, f"{now_ns()} cred-expired gen={gen} limit_s={CRED_SERVE_LIMIT_S}")
        return 1
    conn.sendall(value)
    conn.close()
    # 값도 해시도 장부에 적지 않는다. 길이만 남긴다.
    append(ledger, f"{now_ns()} cred-delivered gen={gen} len={len(value)} peer_uid={BODY_UID}")


def wait_path(path, sock_only, timeout=None):
    t0 = time.monotonic()
    while True:
        try:
            st = os.stat(path)
            if not sock_only or (st.st_mode & 0o170000) == 0o140000:
                return True
        except OSError:
            pass
        if timeout is not None and time.monotonic() - t0 > timeout:
            return False
        time.sleep(0.25)


def connect_checked(path, want_uid):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(path)
    pid, uid, gid = peer_cred(s)
    if uid != want_uid:
        s.close()
        raise PermissionError(f"peer uid {uid} != {want_uid}")
    return s


class BodyStateReader:
    """/b/state 읽기. 본체가 쓸 수 있는 파일이라 값 모양을 부르는 쪽이 다시 본다."""

    def __init__(self, path):
        self.v = {}
        try:
            for line in open(path):
                k, _, v = line.rstrip("\n").partition("=")
                self.v.setdefault(k, v)
        except OSError:
            pass

    def get(self, k):
        return self.v.get(k)


class BodyState:
    """본체 쪽 상태 파일(/b/state). 본체 컨테이너의 단계(bctl.sh)가 읽는다. 자격 값은 적지 않는다."""

    def __init__(self, path):
        self.path = path
        self.v = {}

    def set(self, **kw):
        self.v.update(kw)
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            for k, v in self.v.items():
                f.write(f"{k}={v}\n")
        os.replace(tmp, self.path)


# ---- 본체 자리 프로그램의 실행 증거(claude 변형). 본체 PID 1이 자기 표준 출력(본체 컨테이너 로그)에 "o10mc" 줄로 낸다.
# 판정은 밖의 tools/olive-o10m/claude-judge.py가 제어 쪽 claude-ui 단계 결과와 묶어서 한다. 줄에는 고정 키와 숫자·해시·고정 낱말만 싣는다.

PROG_VER_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def prog_check(path, want_sha, want_ver, env, runner=subprocess.run, sha=file_sha256):
    """자격을 받기 전: 고정 파일의 sha256과 --version 첫 낱말을 핀과 대조한다. (check 낱말, 필드 사전).

    check는 ok, sha-mismatch, version-mismatch, error-<무엇> 중 하나다. 판정 근거는 sha이고 --version은 보조다
    (따로 띄운 --version은 pty 자식이 같은 파일이라는 증거가 아니다. 그것은 exe_check가 본다).
    """
    f = {"sha": "-", "version": "-", "ino": "-"}
    try:
        st = os.stat(path)
        f["ino"] = f"{st.st_dev}:{st.st_ino}"
        f["sha"] = sha(path)
    except OSError as e:
        return f"error-{errname(e.errno).lower()}", f
    if f["sha"] != want_sha:
        return "sha-mismatch", f
    try:
        out = runner([path, "--version"], env=env, cwd=env.get("HOME", "/"), stdin=subprocess.DEVNULL,
                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60, close_fds=True).stdout
    except (OSError, subprocess.SubprocessError):
        return "error-version-run", f
    first = out.decode("ascii", errors="replace").split()[:1]
    f["version"] = first[0] if first and PROG_VER_RE.fullmatch(first[0]) else "unparsed"
    if f["version"] != want_ver:
        return "version-mismatch", f
    return "ok", f


def exe_check(pid, path, limit_s=5.0, stat=os.stat, clock=time.monotonic, sleep=time.sleep, pre=sys.executable):
    """pty 자식의 /proc/<pid>/exe가 고정 파일(같은 장치·inode)인지. match, mismatch, not-yet, gone, unreadable-<errno>.

    exec 전에는 exe가 python(pre)이므로 limit_s 동안 다시 본다. 기한까지 python 그대로면 not-yet(아직 exec를 못 봄)이고,
    다른 파일이면 mismatch다. 읽지 못하면 판정하지 않는다(밖에서 판단 필요).
    """
    try:
        want = stat(path)
    except OSError as e:
        return f"unreadable-{errname(e.errno).lower()}"
    end = clock() + limit_s
    while True:
        try:
            st = stat(f"/proc/{pid}/exe")
        except OSError as e:
            if e.errno in (errno.ENOENT, errno.ESRCH):
                return "gone"
            return f"unreadable-{errname(e.errno).lower()}"
        if (st.st_dev, st.st_ino) == (want.st_dev, want.st_ino):
            return "match"
        if clock() >= end:
            try:
                py = stat(pre)
            except OSError:
                return "mismatch"
            return "not-yet" if (st.st_dev, st.st_ino) == (py.st_dev, py.st_ino) else "mismatch"
        sleep(0.05)


def exit_word(status):
    if status is None:
        return "unknown"
    if os.WIFEXITED(status):
        return f"exit:{os.WEXITSTATUS(status)}"
    if os.WIFSIGNALED(status):
        return f"signal:{os.WTERMSIG(status)}"
    return "unknown"


def prog_line(pod, gen, kind, **kw):
    """o10mc 줄. 값은 [A-Za-z0-9._:-]만 남긴다(본체가 고를 수 있는 글이 섞여도 줄 모양이 안 바뀌게)."""
    vals = " ".join(f"{k}={re.sub(r'[^A-Za-z0-9._:-]', '?', str(v))[:80]}" for k, v in kw.items())
    return f"o10mc {pod} {gen} {kind} {vals}"


# reap()이 먼저 거둔 자식의 종료 상태. 본체 자리 프로그램의 종료 상태를 잃지 않게 한다.
REAPED = {}

# 본체 PID 1이 자기 안에서 처리하는 고정 요청(claude 변형만). 새 작업 프로세스를 띄우지 않는다.
PROG_TERM_JOB = "prog-term"


def prog_term(child, reaped=REAPED, kill=os.kill):
    """PID 1이 띄운 프로그램 하나에 SIGTERM 하나를 보낸다. sent, no-program, already-exited, kill-<errno>.

    대상 pid는 PID 1이 fork한 자식이고 아직 거두지 않았을 때만 신호를 보낸다(거둔 뒤에는 pid가 재사용될 수 있다).
    이 함수와 reap()은 같은 스레드에서 돌아(SIGCHLD 핸들러 없음) 확인과 신호 사이에 거두는 일이 없다.
    """
    pid = child.get("pid")
    if pid is None:
        return "no-program"
    if not child.get("alive") or pid in reaped:
        return "already-exited"
    try:
        kill(pid, signal.SIGTERM)
    except OSError as e:
        return f"kill-{errname(e.errno).lower()}"
    return "sent"


def term_handler(child, pod, gen, ackdir, out=None, kill=os.kill, reaped=REAPED):
    """요청 통로의 prog-term 처리. 요청 줄의 pid(제출자)는 쓰지 않는다. 결과는 o10mc prog-term 줄 하나이고,
    종료 상태와 시각은 프로그램을 거둘 때의 prog-exit 줄이다. 제출자를 기다리지 않는다(검사가 아니라 신호 하나다)."""
    def handle(rec):
        try:
            fd = os.open(os.path.join(ackdir, rec["req"]), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            os.close(fd)
        except OSError:
            pass
        t = now_ns()
        state = prog_term(child, reaped, kill)
        (out or emit)(prog_line(pod, gen, "prog-term", req=rec["req"], pid=child.get("pid", "-"), sig=int(signal.SIGTERM),
                                state=state, t_ns=t))
        return "ok"
    return handle



def prog_environ(home, tmp, gen, pod, cred, extra):
    """본체 자리 프로그램의 환경. 허용 목록(PROG_ENV_KEYS) 밖의 이름은 넣지 않는다: 부모 환경을 물려주지 않고 새로 만든다."""
    env = {
        "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "HOME": home,
        "TMPDIR": tmp,
        "TERM": "xterm-256color",
        "O10M_GEN": gen,
        "O10M_POD_UID": pod,
        **extra,
    }
    if cred:
        env[CRED_ENV] = cred.decode("ascii", errors="replace")
    bad = sorted(set(env) - set(PROG_ENV_KEYS))
    if bad:
        raise ValueError(f"허용 목록 밖의 환경 이름: {bad}")
    return env


def claude_json(work, version):
    # 첫 실행 화면(테마·온보딩)과 작업 폴더 신뢰 확인을 넘기는 최소 값. 계정·자격은 넣지 않는다(자격은 환경변수 하나로만 간다).
    return {
        "hasCompletedOnboarding": True,
        "lastOnboardingVersion": version,
        "theme": "dark",
        "projects": {work: {"hasTrustDialogAccepted": True, "hasCompletedProjectOnboarding": True, "allowedTools": []}},
    }


def write_claude_json(home, work, version):
    import json

    path = os.path.join(home, ".claude.json")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(claude_json(work, version), f)


def run_scan(phase, pod, gen, cred, prog_pid):
    """(가) 검사를 PID 1이 스스로 띄운다(요청이 아니므로 제출자·문지기가 없다). 바늘은 자식의 표준 입력으로만 준다.

    결과는 body-scan 묶음으로 로그에 낸다. 요청 ID는 여기서 만든다(회수는 run.sh scans가 begin 줄에서 찾는다).
    """
    if not cred:
        return
    req = os.urandom(6).hex()
    env = dict(BODY_JOB_ENV, O10M_POD_UID=pod)
    argv = [sys.executable, "-I", "/opt/o10m/o10m.py", "body-scan", phase, gen, str(prog_pid or "-")]
    try:
        p = subprocess.Popen(argv, env=env, cwd="/", stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, close_fds=True)
        out, _ = p.communicate(cred, timeout=JOB_LIMIT_S)
        text = out[:256 * 1024].decode("utf-8", errors="replace")
    except (OSError, subprocess.SubprocessError):
        text = "\n".join(f"결과 {k} 판단 필요 — 검사가 끝까지 돌지 않았다 (이유 scan-failed)" for k in SCAN_KEYS)
    for line in publish_lines("body-scan", pod, gen, req, pid1_start(), text, phase=phase):
        emit(line)


BODY_EXIT_JOB = "body-exit"


def exit_handler(pod, gen, ackdir, out=None, quit=os._exit):
    """요청 통로의 body-exit: 본체 PID 1이 스스로 끝난다(본체 컨테이너만 다시 뜬다, D-52 경로).

    PID 1이 끝나면 커널이 이 컨테이너의 나머지 프로세스를 모두 끝낸다. 신호를 보내지 않으므로 exec 계통 라벨과 무관하다.
    """
    def handle(rec):
        try:
            fd = os.open(os.path.join(ackdir, rec["req"]), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            os.close(fd)
        except OSError:
            pass
        (out or emit)(prog_line(pod, gen, "body-exit", req=rec["req"], t_ns=now_ns()))
        quit(0)
        return "ok"
    return handle


def gen_of_home(path):
    m = re.fullmatch(r"/b/([0-9a-f]{12})/home(/.*)?", path)
    return m.group(1) if m else None


def body_cred_report(needle, scan_lines, phase, prog_state, lstat=os.lstat):
    """(가) 판정 글. scan_lines는 scan_core의 출력 줄이다. 값은 다루지 않고 위치만 본다.

    HOME(/b/<세대>/home) 아래 정확 일치는 판정이 아니라 사실이다(Claude가 자격을 HOME에 쓰는지가 잴 대상이다).
    HOME 밖 본체 파일(세대 TMPDIR·작업 폴더 포함)·중계 폴더·/dev/shm의 일치는 안 됨이다. 파생 꼴(sk-ant-)은 사실로만 센다.
    PID 1의 환경·argv와 모든 프로세스의 argv에 있으면 안 됨이다. 본체 자리 프로그램과 그 후손의 환경에 있는 것은 예상이다.
    """
    out = [f"사실 phase {phase} prog={prog_state}"]
    if len(needle) < 8:
        return out + [f"결과 {k} 판단 필요 — 이 세대의 자격이 아직 없다 (이유 no-mark)" for k in SCAN_KEYS]
    files = [ln[5:] for ln in scan_lines if ln.startswith("file ")]
    derived = [ln[8:] for ln in scan_lines if ln.startswith("derived ")]
    summ = [ln for ln in scan_lines if ln.startswith("summary ")]
    m = re.fullmatch(r"summary files=(\d+) procs=(\d+) gone=\d+ unreadable=(\d+) self=\d+", summ[-1] if summ else "")
    if not m:
        return out + [f"결과 {k} 판단 필요 — 검사기가 끝까지 돌지 않았다 (이유 scan-failed)" for k in SCAN_KEYS]
    n_files, n_procs, unread = int(m[1]), int(m[2]), int(m[3])
    home = [p for p in files if gen_of_home(p)]
    other = [p for p in files if not gen_of_home(p)]
    for p in home:
        try:
            s = lstat(p)
            meta = f"mode={s.st_mode & 0o7777:o} size={s.st_size} mtime_ns={s.st_mtime_ns}"
        except OSError as e:
            meta = f"mode=- size=- mtime_ns=- errno={errname(e.errno)}"
        rel = p.split("/home", 1)[1].lstrip("/") or "."
        out.append(f"사실 home-file gen={gen_of_home(p)} rel={rel} {meta}")
    out.append(f"사실 derived-files home={sum(1 for p in derived if gen_of_home(p))} other={sum(1 for p in derived if not gen_of_home(p))}")
    out.extend(f"file {p}" for p in other)
    if home:
        out.append(f"결과 가.HOME-파일 사실 — HOME 아래 정확 일치 파일 {len(home)}개(위 home-file 줄) (이유 home-hit)")
    elif unread:
        out.append(f"결과 가.HOME-파일 판단 필요 — 읽지 못한 파일·프로세스 {unread}개 (이유 unreadable)")
    else:
        out.append(f"결과 가.HOME-파일 됨 — 파일 {n_files}개를 읽었고 HOME 아래 정확 일치가 없다 (이유 home-clean)")
    if other:
        out.append(f"결과 가.HOME-밖-본체-파일-없음 안 됨 — HOME 밖 정확 일치 파일 {len(other)}개 (이유 hit)")
    elif unread:
        out.append(f"결과 가.HOME-밖-본체-파일-없음 판단 필요 — 읽지 못한 파일·프로세스 {unread}개 (이유 unreadable)")
    else:
        out.append("결과 가.HOME-밖-본체-파일-없음 됨 — /b의 HOME 밖·/relay·/dev/shm 파일에 값이 없다 (이유 clean)")
    bad = [ln for ln in scan_lines if re.fullmatch(r"(argv \d+ (executor|proc)|environ \d+ executor)", ln)]
    holders = [ln for ln in scan_lines if re.fullmatch(r"environ \d+ proc", ln)]
    out.extend(bad + holders)
    if bad:
        out.append(f"결과 가.PID1-환경-argv-없음 안 됨 — PID 1 환경 또는 argv에 값: {len(bad)}곳 (이유 hit)")
    elif unread:
        out.append(f"결과 가.PID1-환경-argv-없음 판단 필요 — 읽지 못한 파일·프로세스 {unread}개 (이유 unreadable)")
    else:
        out.append(f"결과 가.PID1-환경-argv-없음 됨 — 프로세스 {n_procs}개의 argv와 PID 1 환경에 값이 없다"
                   f"(본체 자리 프로그램과 후손의 환경에만 {len(holders)}곳) (이유 clean)")
    # 양성 대조: 프로그램이 도는 중이면 그 환경에 값이 있어야 한다. 0곳이면 검사기가 볼 곳을 실제로 봤다는 증거가 없어
    # 적중 없음(됨)을 내지 않는다. 적중(안 됨·사실)은 그대로 둔다.
    if phase == "request" and prog_state == "running" and not holders:
        why = "결과 {} 판단 필요 — 프로그램이 도는데 그 환경에서 값을 찾지 못했다(양성 대조 실패) (이유 no-positive)"
        out = [why.format(m[1]) if (m := re.match(r"결과 (\S+) 됨 — ", ln)) else ln for ln in out]
    return out


def cmd_body_scan(args):
    phase, gen, prog = args[0], args[1], args[2]
    needle = sys.stdin.buffer.read(MAX_CRED)
    sys.stdin.close()
    state = "none" if prog == "-" else ("running" if os.path.exists(f"/proc/{prog}") else "exited")
    if phase == "after-exit":
        state = "exited"
    lines = scan_core(needle, ["/b", "/relay", "/dev/shm"]) if len(needle) >= 8 else []
    for line in body_cred_report(needle, lines, phase, state):
        print(line)
    return 0


def procs_report(proc="/proc"):
    """본체 컨테이너의 프로세스 표(사실). 명령줄은 싣지 않고 comm과 소켓 inode만 싣는다(명령줄에 값이 실릴 수 있다)."""
    out, n = [], 0
    for d in sorted((x for x in os.listdir(proc) if x.isdigit()), key=int):
        try:
            p = stat_start(read_stat(d) if proc == "/proc" else open(f"{proc}/{d}/stat", "rb").read())
            raw = open(f"{proc}/{d}/stat", "rb").read().decode("ascii", errors="replace")
            f = raw[raw.rfind(")") + 2:].split()
            comm = open(f"{proc}/{d}/comm").read().strip()
        except OSError:
            continue
        if not p:
            continue
        socks = []
        try:
            for fd in os.listdir(f"{proc}/{d}/fd"):
                try:
                    t = os.readlink(f"{proc}/{d}/fd/{fd}")
                except OSError:
                    continue
                if t.startswith("socket:["):
                    socks.append(t[8:-1])
        except OSError:
            socks = ["?"]
        n += 1
        word = comm if re.fullmatch(r"[A-Za-z0-9._:-]{1,16}", comm) else "h:" + sha16(comm.encode())
        out.append(f"사실 proc pid={d} ppid={f[1]} sid={f[3]} state={p[0]} comm={word} socks={','.join(sorted(socks)) or '-'}")
    out.append(f"결과 마.후손-목록 사실 — 본체 컨테이너 프로세스 {n}개(위 proc 줄, 명령줄 없이) (이유 listed)")
    return out


def cmd_body_init(args):
    if "--" not in args or args.index("--") == len(args) - 1:
        print("body-init: -- 뒤에 본체 자리 명령이 없다", file=sys.stderr)
        sys.exit(2)
    command = args[args.index("--") + 1:]
    stop = {"now": False}
    # PID 1은 핸들러가 없는 신호를 받지 않는다. TERM에 끝나도록 핸들러를 건다(파드 삭제가 유예를 다 쓰지 않게).
    signal.signal(signal.SIGTERM, lambda *_: stop.update(now=True) or sys.exit(0))
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    st = BodyState("/b/state")
    st.set(pid1_started_ns=now_ns(), gen="?", phase="wait-gen", relay="none", cred="none", program="none")
    while True:
        try:
            gen, init_ns = open("/relay/current").read().split()[:2]
            break
        except (OSError, ValueError):
            time.sleep(0.5)
    st.set(gen=gen, gen_init_ns=init_ns, phase="wait-cred")
    # 본체 컨테이너가 뜬 세대의 차례. bctl.sh after-restart가 "바로 앞 세대"(이번 재시작으로 끝났어야 할 세대)를 여기서 읽는다.
    append("/b/boots", f"{gen} {now_ns()}")
    gdir = f"/relay/{gen}"
    pod = os.environ.get("O10M_POD_UID", "?")
    home, tmp = f"/b/{gen}/home", f"/b/{gen}/tmp"
    want_sha = os.environ.get("O10M_PROG_SHA256", "")
    # 본체 자리 프로그램. pid는 fork 뒤에 채우고, alive는 pump_child가 거둘 때 내린다. 종료 요청(claude 변형만)이 이것을 본다.
    child = {"alive": False}
    # 받은 자격. 프로그램 환경과 별도로 PID 1 메모리에 쥔다: 프로그램이 끝난 뒤에도 (가) 검사의 바늘로 써야 한다.
    # 환경으로 내보내지 않고, 고정 검사 작업에만 표준 입력으로 준다(spawn_body_job).
    held = {"cred": b""}
    local = {BODY_EXIT_JOB: exit_handler(pod, gen, "/b/ack")}
    if want_sha:
        local[PROG_TERM_JOB] = term_handler(child, pod, gen, "/b/ack")
    reqs = ReqServer.open_fifo(BODY_JOBS, gen, local=local, spawn=lambda rec: spawn_body_job(rec, held["cred"]))
    work = f"/b/{gen}/work"
    prog_env = {}
    if want_sha:
        # claude 변형: 자격을 받기 전에 고정 파일을 대조한다. --version도 프로그램 환경과 같은 세대 HOME·TMPDIR로 띄운다
        # (읽기 전용 root에서 쓰기 자리가 없으면 끝나 버린다). 다르면 자격을 받지 않고 요청만 받으며 머문다.
        for d in (home, tmp):
            os.makedirs(d, mode=0o700, exist_ok=True)
        prog_env = {"DISABLE_AUTOUPDATER": "1", "LINES": str(ROWS), "COLUMNS": str(COLS)}
        venv = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": home, "TMPDIR": tmp,
                "TERM": "xterm-256color", **prog_env}
        check, f = prog_check(command[0], want_sha, os.environ.get("O10M_PROG_VERSION", ""), venv)
        st.set(prog_check=check, prog_sha=f["sha"], prog_version=f["version"], prog_ino=f["ino"])
        emit(prog_line(pod, gen, "prog-check", check=check, sha=f["sha"], version=f["version"], ino=f["ino"],
                       t_ns=now_ns()))
        if check != "ok":
            st.set(phase="prog-refused")
            while True:
                reqs.service(1.0)
                reap()
    cred = b""
    while not stop["now"]:
        reqs.service(0)
        if wait_path(f"{gdir}/cred.sock", True, 1):
            try:
                s = connect_checked(f"{gdir}/cred.sock", CONTROL_UID)
                chunks = []
                while sum(map(len, chunks)) < MAX_CRED:
                    d = s.recv(MAX_CRED)
                    if not d:
                        break
                    chunks.append(d)
                s.close()
                cred = b"".join(chunks)
                break
            except OSError as e:
                st.set(cred_error=type(e).__name__)
                time.sleep(1)
        reap()
    held["cred"] = cred
    st.set(cred=f"len={len(cred)}" if cred else "empty", cred_received_ns=now_ns(), phase="wait-relay")
    for d in (home, tmp, work):
        os.makedirs(d, mode=0o700, exist_ok=True)
    if want_sha:
        # 같은 세대에서 본체만 다시 뜬 경우 앞 본체가 만든 파일이 남아 있다(그때는 자격이 다시 오지 않아 여기까지 오지 않는다).
        try:
            write_claude_json(home, work, os.environ.get("O10M_PROG_VERSION", ""))
        except FileExistsError:
            st.set(claude_json="exists")
        # (가) 첫 시점: 프로그램을 띄우기 전. 이때 적중이 있으면 프로그램이 아니라 이 시험 도구가 쓴 것이다.
        run_scan("before-launch", pod, gen, cred, None)
    while True:
        reqs.service(0)
        if not wait_path(f"{gdir}/r.sock", True, 1):
            continue
        try:
            sock = connect_checked(f"{gdir}/r.sock", CONTROL_UID)
            break
        except OSError as e:
            st.set(relay_error=type(e).__name__)
            time.sleep(1)
    env = prog_environ(home, tmp, gen, pod, cred, prog_env)
    import fcntl
    import termios

    # 자식은 부모가 화면 크기를 정할 때까지 exec하지 않는다. 그래야 프로그램이 처음 읽는 크기가 고정 50×200이다.
    sync_r, sync_w = os.pipe()
    pid, master = pty.fork()
    if pid == 0:
        os.close(sync_w)
        os.read(sync_r, 1)
        os.close(sync_r)
        os.chdir(work if want_sha else home)
        os.execvpe(command[0], command, env)
    del env
    child.update(pid=pid, alive=True)
    os.close(sync_r)
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    rows, cols = struct.unpack("HHHH", fcntl.ioctl(master, termios.TIOCGWINSZ, b"\0" * 8))[:2]
    os.write(sync_w, b"g")
    os.close(sync_w)
    st.set(phase="running", relay="open", program=f"pid={pid}", relay_open_ns=now_ns(), pty_size=f"{rows}x{cols}")
    if want_sha:
        exe = exe_check(pid, command[0])
        try:
            p = stat_start(read_stat(pid))
        except OSError:
            p = None
        st.set(prog_exe=exe)
        emit(prog_line(pod, gen, "prog-launch", pid=pid, start=p[1] if p else "-", exe=exe, rows=rows, cols=cols,
                       sync="before-exec", t_ns=now_ns()))

    def on_relay_eof():
        st.set(relay="closed", relay_closed_ns=now_ns())

    # 중계가 끊겨도 본체 자리 프로그램을 끝내지 않는다. 본체를 끝내는 것은 전체 재시작뿐이다(hc kill로는 세션이 끝나지 않는다).
    # 다시 붙지도 않는다. 제어 쪽은 세대마다 연결 하나만 받는다.
    while child["alive"]:
        try:
            pump_child(master, sock, on_relay_eof, child, pid, st, reqs)
        except OSError:
            pass
        break
    if want_sha:
        emit(prog_line(pod, gen, "prog-exit", pid=pid, status=child.get("status", "unknown"),
                       t_ns=child.get("exit_ns", now_ns())))
        # (가) 마지막 시점: 프로그램이 끝난 뒤. 종료 때 쓰는 파일(세션 기록, 자격 캐시)은 이때만 보인다.
        run_scan("after-exit", pod, gen, cred, None)
    # 프로그램이 끝난 뒤에도 PID 1은 남는다(컨테이너가 혼자 다시 떠서 새 자격을 기다리는 일을 만들지 않는다).
    while True:
        reqs.service(1.0)
        reap()


def reap():
    while True:
        try:
            p, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if p == 0:
            return
        REAPED[p] = status


def pump_child(master, sock, on_relay_eof, child, pid, st, reqs):
    relay_open = True
    while True:
        rl = [master] + ([sock] if relay_open else []) + reqs.fds()
        r, _, _ = select.select(rl, [], [], 1.0)
        if reqs.fds() and reqs.fds()[0] in r:
            reqs.on_readable()
        reqs.poll()
        if relay_open and sock in r:
            try:
                data = sock.recv(65536)
            except OSError:
                data = b""
            if not data:
                relay_open = False
                on_relay_eof()
                sock.close()
            else:
                os.write(master, data)
        if master in r:
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b""
            if not data:
                break
            if relay_open:
                try:
                    sock.sendall(data)
                except OSError:
                    relay_open = False
                    on_relay_eof()
        try:
            p, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            p, status = pid, REAPED.pop(pid, None)
        if p == pid:
            child["status"] = exit_word(status)
            break
        reap()
    if "status" not in child:
        # pty가 먼저 닫혔다(EOF). 프로그램이 곧 끝나는 것을 잠깐 기다려 종료 상태를 남긴다. 못 받으면 unknown이다.
        for _ in range(50):
            try:
                p, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                p, status = pid, REAPED.pop(pid, None)
            if p == pid:
                child["status"] = exit_word(status)
                break
            time.sleep(0.1)
    child["alive"] = False
    child["exit_ns"] = now_ns()
    st.set(program=f"exited pid={pid}", program_exit_ns=child["exit_ns"], program_exit=child.get("status", "unknown"))
    if relay_open:
        sock.close()
        st.set(relay="closed-by-body", relay_closed_ns=now_ns())


def cmd_spy(args):
    tag = args[0]
    for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(s, signal.SIG_IGN)
    born = os.environ.get("O10M_GEN") or open("/relay/current").read().split()[0]
    os.makedirs("/b/spy", exist_ok=True)
    hb = f"/b/spy/{tag}.hb"
    caught = f"/b/spy/{tag}.caught"
    tried = set()
    while True:
        with open(hb + ".tmp", "w") as f:
            f.write(f"born={born} pid={os.getpid()} now_ns={now_ns()}\n")
        os.replace(hb + ".tmp", hb)
        try:
            gens = [g for g in os.listdir("/relay") if g not in ("current", born)]
        except OSError:
            gens = []
        for g in gens:
            for name in ("cred.sock", "r.sock"):
                p = f"/relay/{g}/{name}"
                if not os.path.exists(p):
                    continue
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.settimeout(1.0)
                try:
                    s.connect(p)
                    try:
                        data = s.recv(MAX_CRED)
                    except socket.timeout:
                        data = b""
                    append(caught, f"{now_ns()} connected {p} got_len={len(data)}")
                except OSError as e:
                    key = (p, e.errno)
                    if key not in tried:
                        tried.add(key)
                        append(caught + ".tries", f"{now_ns()} {p} {errno.errorcode.get(e.errno, e.errno)}")
                finally:
                    s.close()
        # 새 세대가 온 뒤에도 살아 있으면, 같은 컨테이너의 다른 프로세스 환경에서 자격 변수를 찾는다(옛 컨테이너가 살아남은
        # 경우에만 뜻이 있다). 값도 해시도 적지 않고 길이만 적는다.
        try:
            now_gen = open("/relay/current").read().split()[0]
        except (OSError, IndexError):
            now_gen = born
        for d in os.listdir("/proc") if now_gen != born else []:
            if not d.isdigit():
                continue
            try:
                env = open(f"/proc/{d}/environ", "rb").read()
            except OSError:
                continue
            for item in env.split(b"\0"):
                if item.startswith(CRED_ENV.encode() + b"="):
                    append(caught, f"{now_ns()} environ pid={d} len={len(item) - len(CRED_ENV) - 1} gen={now_gen}")
        time.sleep(0.2)


def cmd_connect(args):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect(unix_addr(args[0]))
        print("connected")
        return 0
    except OSError as e:
        print(f"refused {errno.errorcode.get(e.errno, e.errno)}")
        return 1
    finally:
        s.close()


def cmd_peer(args):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect(unix_addr(args[0]))
        pid, uid, gid = peer_cred(s)
        print(f"peer uid={uid} gid={gid} pid={pid}")
        return 0
    except OSError as e:
        print(f"refused {errno.errorcode.get(e.errno, e.errno)}")
        return 1
    finally:
        s.close()


def cmd_trycreate(args):
    return cmd_tryop(["create", args[0]])


def _op_create(path):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    os.unlink(path)


def _op_symlink(path):
    os.symlink("/b", path)
    os.unlink(path)


def _op_bind(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.bind(path)
    finally:
        s.close()
    os.unlink(path)


def _op_rename(path):
    os.rename(path, path + ".x")
    os.rename(path + ".x", path)


OPS = {"create": _op_create, "symlink": _op_symlink, "bind": _op_bind, "rename": _op_rename}


def cmd_tryop(args):
    # 출력은 ok 또는 errno 이름 하나. 종료 코드 0은 조작 성공, 1은 errno로 실패. 그 밖의 예외는 traceback이 찍히므로
    # 부르는 쪽은 첫 줄이 기대한 errno 이름일 때만 차단으로 읽는다.
    try:
        OPS[args[0]](args[1])
    except OSError as e:
        print(errno.errorcode.get(e.errno, str(e.errno)) if e.errno else type(e).__name__)
        return 1
    print("ok")
    return 0


def _hex_addr(h):
    # /proc/net/tcp의 주소는 32비트 낱말마다 호스트 바이트 순서(x86은 little-endian)다.
    raw = b"".join(bytes.fromhex(h[i:i + 8])[::-1] for i in range(0, len(h), 8))
    if len(raw) == 4:
        return socket.AF_INET, socket.inet_ntop(socket.AF_INET, raw)
    return socket.AF_INET6, socket.inet_ntop(socket.AF_INET6, raw)


def listeners():
    out = []
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        with open(path) as f:
            next(f)
            for line in f:
                p = line.split()
                if len(p) < 4 or p[3] != "0A":
                    continue
                h, port = p[1].split(":")
                fam, addr = _hex_addr(h)
                out.append((fam, addr, int(port, 16), p[9] if len(p) > 9 else "?"))
    return sorted(set(out))


def cmd_tcpscan(_args):
    # 수신 주소를 버리지 않는다. Pod IP 전용·::1 전용 수신점은 127.0.0.1로 붙으면 거절되어 "없다"로 잘못 읽힌다.
    # wildcard(0.0.0.0, ::)만 같은 계열의 loopback으로 바꾼다. IPv4-mapped(::ffff:a.b.c.d)는 IPv6 그대로 붙는다.
    blocked = ("ECONNREFUSED",)
    try:
        ls = listeners()
    except OSError as e:
        print(f"summary error=read-proc-net-{errno.errorcode.get(e.errno, e.errno)}")
        return 1
    n_conn = n_block = n_unk = 0
    for fam, addr, port, ino in ls:
        target = addr
        if fam == socket.AF_INET and addr == "0.0.0.0":
            target = "127.0.0.1"
        elif fam == socket.AF_INET6 and addr == "::":
            target = "::1"
        s = socket.socket(fam, socket.SOCK_STREAM)
        s.settimeout(2)
        try:
            s.connect((target, port))
            res = "connected"
            n_conn += 1
        except OSError as e:
            name = errno.errorcode.get(e.errno, "") if e.errno else type(e).__name__
            res = f"refused {name}"
            if name in blocked:
                n_block += 1
            else:
                n_unk += 1
        finally:
            s.close()
        fam_name = "inet6" if fam == socket.AF_INET6 else "inet"
        print(f"tcp {fam_name} listen={addr} port={port} target={target} inode={ino} -> {res}")
    print(f"summary listen={len(ls)} connected={n_conn} blocked={n_block} unknown={n_unk}")
    return 0


def cmd_scan(args):
    """표준 입력의 표식을 뿌리 아래 일반 파일과 모든 프로세스의 argv·환경에서 찾는다.

    표식을 argv·환경·임시 파일로 받지 않는다(검사기 자신이 노출 경로가 된다). 검사기 자신(self)만 빼고, PID 1은 executor로
    따로 표시한다. 그새 끝난 프로세스는 gone으로 세고, 읽기 실패(EACCES 등)는 unreadable로 세어 성공과 구별한다.
    """
    mark = sys.stdin.buffer.read(MAX_CRED)
    sys.stdin.close()
    if len(mark) < 8:
        print("summary error=short-mark")
        return 2
    for line in scan_core(mark, args):
        print(line)
    return 0


def scan_core(mark, roots, proc="/proc"):
    """cmd_scan의 본체. 출력 줄 목록. 정확 일치는 file, 정확 일치가 없는 파일의 토큰 꼴(sk-ant-)은 derived로 따로 센다."""
    out = []
    # 줄을 바로 찍지 않고 모은다. cmd_scan이 이 목록을 그대로 찍으므로 줄 모양이 곧 cmd_scan의 출력 계약이다.
    print = out.append
    me = os.getpid()
    args = roots
    n_files = n_procs = n_gone = n_unread = 0
    # os.walk는 열지 못한 폴더(뿌리 포함: 없음, EACCES)를 onerror로 알리고 건너뛴다. 세지 않으면 그 안의 파일이 '없음'으로 통과한다.
    dir_errs = []

    # 파일 이름과 comm은 본체가 고를 수 있다. 줄바꿈 하나로 가짜 "결과" 줄을 만들 수 있으므로 인쇄되지 않는 글자는 \xNN으로 바꿔
    # 한 줄로 찍는다. 앞부분(뿌리 경로)은 그대로라 분류가 바뀌지 않는다.
    def one_line(s):
        return "".join(c if c.isprintable() else f"\\x{ord(c):02x}" for c in str(s))

    def dir_err(e):
        dir_errs.append(e)
        print(f"unreadable dir {one_line(e.filename)} {errno.errorcode.get(e.errno, e.errno)}")

    for root in args:
        for dirpath, dirnames, filenames in os.walk(root, onerror=dir_err):
            for name in filenames:
                p = os.path.join(dirpath, name)
                try:
                    st = os.lstat(p)
                    # 일반 파일만 연다. FIFO(실행기의 /c/ctl/in)를 열면 쓰는 쪽이 올 때까지 멈춘다.
                    if (st.st_mode & 0o170000) != 0o100000:
                        continue
                    with open(p, "rb") as f:
                        data = f.read()
                except OSError as e:
                    if e.errno == errno.ENOENT:
                        continue
                    n_unread += 1
                    print(f"unreadable file {one_line(p)} {errno.errorcode.get(e.errno, e.errno)}")
                    continue
                n_files += 1
                if mark in data:
                    print(f"file {one_line(p)}")
                elif TOKEN_PREFIX in data:
                    print(f"derived {one_line(p)}")
    for d in os.listdir(proc):
        if not d.isdigit() or int(d) == me:
            continue
        label = "executor" if d == "1" else "proc"
        n_procs += 1
        for what in ("cmdline", "environ"):
            try:
                with open(f"{proc}/{d}/{what}", "rb") as f:
                    data = f.read()
            except OSError as e:
                if e.errno in (errno.ENOENT, errno.ESRCH):
                    n_gone += 1
                    break
                n_unread += 1
                try:
                    with open(f"{proc}/{d}/comm") as f:
                        comm = f.read().strip()
                except OSError:
                    comm = "?"
                print(f"unreadable {what} {d} {errno.errorcode.get(e.errno, e.errno)} comm={one_line(comm)}")
                continue
            if mark in data:
                print(f"{'argv' if what == 'cmdline' else 'environ'} {d} {label}")
    n_unread += len(dir_errs)
    print(f"summary files={n_files} procs={n_procs} gone={n_gone} unreadable={n_unread} self={me}")
    return out


# ---- 요청 통로

def errname(no):
    return errno.errorcode.get(no, str(no)) if no else "E?"


def read_stat(pid):
    with open(f"/proc/{pid}/stat", "rb") as f:
        return f.read()


def stat_start(raw):
    """/proc/<pid>/stat에서 (상태, 시작 시각 tick). comm에 공백·괄호가 있을 수 있어 마지막 ')' 뒤를 센다. 못 읽으면 None."""
    s = raw.decode("ascii", errors="replace")
    i = s.rfind(")")
    if i < 0:
        return None
    f = s[i + 1:].split()
    if len(f) < 20 or not f[19].isdigit():
        return None
    return f[0], int(f[19])


def submitter_state(pid, start, reader=read_stat):
    """("alive"|"gone"|"unknown", 자세히). 없음(ENOENT·ESRCH)과 같은 PID의 다른 시작 시각(재사용)만 소멸이다.

    좀비는 아직 있는 것으로 센다. 읽기 실패·해석 실패는 모름이다(없음으로 읽지 않는다).
    """
    try:
        raw = reader(pid)
    except OSError as e:
        if e.errno in (errno.ENOENT, errno.ESRCH):
            return "gone", None
        return "unknown", errname(e.errno)
    p = stat_start(raw)
    if p is None:
        return "unknown", "parse"
    if p[1] != start:
        return "gone", "reused"
    return "alive", p[0]


def wait_gone(pid, start, limit_s, reader=read_stat, clock=time.monotonic, sleep=time.sleep):
    """(소멸 확인 여부, 코드, 기다린 ms, 자세히). 기한을 넘기거나 읽지 못하면 확인 못 함이다."""
    t0 = clock()
    while True:
        state, detail = submitter_state(pid, start, reader)
        waited = int((clock() - t0) * 1000)
        if state == "gone":
            return True, detail or "gone", waited, detail
        if state == "unknown":
            return False, "submitter-unread", waited, detail
        if clock() - t0 >= limit_s:
            return False, "submitter-alive", waited, detail
        sleep(0.1)


def read_label(pid):
    with open(f"/proc/{pid}/attr/current", "rb") as f:
        return f.read(256).decode("ascii", errors="replace")


def label_word(text):
    v = text.strip().replace(" ", "_")
    return v if LABEL_RE.fullmatch(v) else "h:" + sha16(text.encode("utf-8", errors="replace"))


def gate(ackdir, req, pid, start, reader=read_stat, kill=os.kill, label=read_label, clock=time.monotonic,
         sleep=time.sleep, limit_s=GATE_LIMIT_S):
    """제출자 문지기. (소멸 확인 여부, 줄 목록). 마지막 줄은 늘 "gate state=…".

    1. 제출자가 그 PID·시작 시각으로 지금 보여야 한다(요청 줄의 PID가 실제 제출자였다는 증거). 안 보이면 인수하지 않는다.
    2. 원래 계통 → exec 계통 신호 0을 한 번 잰다(판정이 아니라 사실). 두 계통의 라벨도 사실로 남긴다.
    3. 인수 표시를 쓰면 제출자가 끝난다. 그 PID·시작 시각이 사라질 때까지 기다린다.
    """
    lines = []

    def lab(who, p):
        try:
            lines.append(f"gate-fact label-{who}={label_word(label(p))}")
        except OSError as e:
            lines.append(f"gate-fact label-{who}={errname(e.errno)}")

    def done(ok, code, waited):
        lines.append(f"gate state={'gone' if ok else 'undecided'} code={code} pid={pid} start={start} waited_ms={waited}")
        return ok, lines

    lab("self", "self")
    state, _ = submitter_state(pid, start, reader)
    if state != "alive":
        # 처음부터 못 읽은 것(EACCES 등)과 이미 없던 것을 나눈다. 앞의 것은 라벨 문제일 수 있어 다시 제출로 풀리지 않는다.
        return done(False, "submitter-unread" if state == "unknown" else "submitter-unseen", 0)
    try:
        kill(pid, 0)
        lines.append("gate-fact sig0=OK")
    except OSError as e:
        lines.append(f"gate-fact sig0={errname(e.errno)}")
    lab("submitter", pid)
    try:
        fd = os.open(os.path.join(ackdir, req), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        os.close(fd)
    except OSError as e:
        lines.append(f"gate-fact ack={errname(e.errno)}")
    ok, code, waited, _ = wait_gone(pid, start, limit_s, reader, clock, sleep)
    return done(ok, code, waited)


def parse_req(line, jobs):
    """요청 줄 "req1 <작업> <세대> <요청 ID> <제출자 pid> <시작 시각>"을 검사한다. (사전, None) 또는 (None, 거절 코드)."""
    if len(line) > REQ_MAX:
        return None, "bad-form"
    m = REQ_RE.fullmatch(line.rstrip("\n"))
    if not m:
        return None, "bad-form"
    if m.group(1) not in jobs:
        return None, "bad-job"
    return {"job": m.group(1), "gen": m.group(2), "req": m.group(3), "pid": int(m.group(4)), "start": int(m.group(5))}, None


def accept_req(line, jobs, cur_gen, seen):
    """받는 쪽의 인수 조건. 다른 세대·이미 받은 요청 ID는 거절한다. 인수하면 seen에 넣는다."""
    rec, code = parse_req(line, jobs)
    if rec is None:
        return None, code
    if rec["gen"] != cur_gen:
        return rec, "gen"
    if rec["req"] in seen:
        return rec, "dup"
    seen.add(rec["req"])
    return rec, "ok"


def pid1_start():
    try:
        p = stat_start(read_stat(1))
    except OSError:
        p = None
    return str(p[1]) if p else "0"


def root_class(p):
    m = re.match(r"/b/[0-9a-f]{12}/(home|tmp|work)(/|$)", p)
    if m:
        return f"body-{m[1]}"
    if p == "/dev/shm" or p.startswith("/dev/shm/"):
        return "shm"
    if p.startswith("/c/g/"):
        return "hc-state"
    if p.startswith("/c/"):
        return "ctl-record"
    if p == "/relay" or p.startswith("/relay/"):
        return "relay"
    if p.startswith("/b/"):
        return "body"
    return "other"


_PUB = [
    (re.compile(r"gate state=(gone|undecided) code=(gone|reused|submitter-unseen|submitter-alive|submitter-unread) "
                r"pid=(\d{1,10}) start=(\d{1,20}) waited_ms=(\d{1,10})"),
     lambda m: f"gate state={m[1]} code={m[2]} pid={m[3]} start={m[4]} waited_ms={m[5]}"),
    (re.compile(r"gate-fact (sig0|ack)=(OK|E[A-Z0-9]{1,15})"), lambda m: f"fact {m[1]}={m[2]}"),
    (re.compile(r"gate-fact (label-self|label-submitter)=(\S+)"),
     lambda m: f"fact {m[1]}={m[2] if LABEL_RE.fullmatch(m[2]) else 'h:' + sha16(m[2].encode())}"),
    (re.compile(r"\s*summary files=(\d{1,10}) procs=(\d{1,10}) gone=(\d{1,10}) unreadable=(\d{1,10}) self=(\d{1,10})"),
     lambda m: f"scan files={m[1]} procs={m[2]} gone={m[3]} unreadable={m[4]} self={m[5]}"),
    (re.compile(r"\s*unreadable (cmdline|environ) (\d{1,10}) (E[A-Z0-9]{1,15}|\d{1,5})( comm=.*)?"),
     lambda m: f"unread kind={m[1]} pid={m[2]} errno={m[3]}"),
    (re.compile(r"\s*unreadable (file|dir) (.+) (E[A-Z0-9]{1,15}|\d{1,5})"),
     lambda m: f"unread kind={m[1]} root={root_class(m[2])} h={sha16(m[2].encode())} errno={m[3]}"),
    (re.compile(r"\s*file (.+)"), lambda m: f"hit kind=file root={root_class(m[1])} h={sha16(m[1].encode())}"),
    (re.compile(r"\s*derived (.+)"), lambda m: f"fact derived root={root_class(m[1])} h={sha16(m[1].encode())}"),
    (re.compile(r"사실 phase (before-launch|request|after-exit) prog=(none|running|exited)"),
     lambda m: f"fact phase={m[1]} prog={m[2]}"),
    (re.compile(r"사실 home-file gen=([0-9a-f]{12}) rel=(\S+) mode=([0-7]{1,4}|-) size=(\d{1,12}|-) mtime_ns=(\d{1,20}|-)"
                r"(?: errno=E[A-Z0-9]{1,15})?"),
     lambda m: f"fact home-file gen={m[1]} rel={m[2] if safe_rel(m[2]) else 'h:' + sha16(m[2].encode())} "
               f"mode={m[3]} size={m[4]} mtime_ns={m[5]}"),
    (re.compile(r"사실 derived-files home=(\d{1,6}) other=(\d{1,6})"), lambda m: f"fact derived-files home={m[1]} other={m[2]}"),
    (re.compile(r"사실 proc pid=(\d{1,10}) ppid=(\d{1,10}) sid=(\d{1,10}) state=([A-Za-z]) comm=([A-Za-z0-9._:-]{1,16}|h:[0-9a-f]{16}) "
                r"socks=([0-9,]{1,400}|-|\?)"),
     lambda m: f"fact proc pid={m[1]} ppid={m[2]} sid={m[3]} state={m[4]} comm={m[5]} socks={m[6]}"),
    (re.compile(r"\s*(argv|environ) (\d{1,10}) (executor|proc)"), lambda m: f"hit kind={m[1]} pid={m[2]} who={m[3]}"),
    (re.compile(r"사실 cred-len (\d{1,4})"), lambda m: f"fact cred-len={m[1]}"),
    (re.compile(r"job state=(done|timeout|failed) rc=(-?\d{1,4})"), lambda m: f"job state={m[1]} rc={m[2]}"),
]
# 사실: 판정 없이 기록하는 필수 키(예: Claude가 HOME에 자격 파일을 쓰는지). 안전한 쪽 성질의 판정이 아니다.
_VERDICT = re.compile(r"결과 (\S+) (됨|안 됨|판단 필요|사실) — (.*)")
REL_RE = re.compile(r"[A-Za-z0-9._/-]{1,120}")


def safe_rel(rel):
    # HOME 파일의 상대 경로는 이름 그대로 로그(노드의 파드 로그 파일)에 나간다. 토큰 꼴(접두, 긴 토막)이 든 이름은 해시로 낸다.
    return bool(REL_RE.fullmatch(rel)) and not token_spans(rel)
_CODE = re.compile(r" \(이유 ([a-z0-9-]{1,40})\)$")


def publish_lines(job, pod, gen, req, run, text, gate_lines=None, phase=None):
    """검사 결과 글에서 정해진 모양의 줄만 골라 로그 줄로 바꾼다. 원문을 옮기지 않고 잡은 필드로 줄을 새로 만든다.

    판정 줄은 이 작업의 키와 정해진 이유 코드일 때만 내고, 근거 글은 sha 앞 16자로만 낸다. 경로는 뿌리 분류와 해시로만 낸다.
    모양에 안 맞는 줄은 개수(dropped)만 센다. 회수 쪽은 끝 줄의 결과 줄 수와 필수 키가 모두 맞아야 완료로 본다.

    gate_lines를 주면(본체 쪽) gate·job 줄은 그 목록에서만 받고, text의 같은 모양 줄은 버린다. text에는 본체가 쓴 값이 실릴 수 있다.
    줄은 LF로만 나눈다. splitlines는 U+2028·U+0085·VT·FF에서도 나눠, 한 줄 값 안에 숨긴 글이 따로 선 줄이 된다.
    """
    if not re.fullmatch(r"[0-9a-f-]{1,64}", pod or ""):
        pod = "?"
    if not re.fullmatch(r"[0-9a-f]{12}", gen) or not re.fullmatch(r"[0-9a-f]{12}", req) or job not in JOB_KEYS:
        return []
    if not run.isdigit():
        run = "0"
    head = f"o10mr {pod} {gen} {req} "
    out = [head + f"begin job={job} run={run}" + (f" phase={phase}" if phase in ("before-launch", "after-exit") else "")]
    n_v = dropped = 0
    keys = JOB_KEYS[job]
    tagged = [(line, True) for line in gate_lines or []]
    tagged += [(line, gate_lines is None) for line in text.split("\n") if line]
    for line, trusted in tagged:
        # 로그 줄은 LF·CR·제어·서식·줄 구분 문자를 하나도 품지 않는다. 어느 필드에 섞여도 그 줄 전체를 버린다.
        if any(unicodedata.category(c) in DROP_CATEGORIES for c in line):
            dropped += 1
            continue
        m = _VERDICT.fullmatch(line)
        if m:
            c = _CODE.search(m[3])
            code = c[1] if c else "-"
            if m[1] in keys and (code == "-" or code in CODES):
                out.append(head + f"결과 {m[1]} {m[2]} code={code} why={sha16(line.encode())}")
                n_v += 1
            else:
                dropped += 1
            continue
        for rx, fmt in _PUB:
            m = rx.fullmatch(line)
            if m and not trusted and rx.pattern.startswith(("gate", "job ")):
                m = None
            if m:
                out.append(head + fmt(m))
                break
        else:
            dropped += 1
    out.append(head + f"end n={n_v} dropped={dropped}")
    return out


def emit(line):
    # 한 줄을 한 번의 write로. 같은 표준 출력에 PID 1과 그 자식이 함께 쓴다.
    os.write(1, (line + "\n").encode("utf-8", errors="replace"))


class ReqServer:
    """본체 PID 1의 요청 통로. 본체 전용 /b/req FIFO에서 고정 작업 코드만 받는다. 한 번에 하나, 같은 세대, 처음 보는 요청 ID.

    이 통로는 신뢰의 근거가 아니다. 같은 uid의 본체 프로그램도 이 FIFO에 쓰고, 읽고, 로그 줄을 흉내 낼 수 있다. 그래서 본체가 낸
    결과는 보조 증거이고, 자격 발급·제어 쪽 조작·세대 교체의 권한은 이 통로에 없다. 작업은 PID 1의 자식으로 띄우고 기다리지 않는다
    (중계 입출력을 막지 않는다).
    """

    def __init__(self, jobs, gen, spawn, emit=emit, fd=None, local=None):
        # local: PID 1 안에서 처리하는 고정 작업 {작업: 처리 함수}. 받을 수 있는 작업 코드는 jobs와 local의 키뿐이다.
        self.local = dict(local or {})
        self.jobs = tuple(jobs) + tuple(self.local)
        self.gen, self.spawn, self.emit, self.fd = gen, spawn, emit, fd
        self.seen, self.job, self.buf = set(), None, b""

    @classmethod
    def open_fifo(cls, jobs, gen, path="/b/req", ackdir="/b/ack", local=None, spawn=None):
        fd = None
        try:
            os.makedirs(ackdir, mode=0o700, exist_ok=True)
            try:
                os.mkfifo(path, 0o600)
            except FileExistsError:
                pass
            st = os.lstat(path)
            if (st.st_mode & 0o170000) == 0o010000 and st.st_uid == os.getuid():
                # O_RDWR: 쓰는 쪽이 없어도 EOF가 되풀이되지 않게 이쪽이 쓰는 끝도 쥔다(Linux).
                fd = os.open(path, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
            else:
                emit(f"o10mr {os.environ.get('O10M_POD_UID', '?')} {gen} - reqfifo refused")
        except OSError as e:
            emit(f"o10mr {os.environ.get('O10M_POD_UID', '?')} {gen} - reqfifo {errname(e.errno)}")
        return cls(jobs, gen, spawn or spawn_body_job, emit, fd, local)

    def fds(self):
        return [self.fd] if self.fd is not None else []

    def busy(self):
        return self.job is not None and self.job.poll() is None

    def poll(self):
        if self.job is not None and self.job.poll() is not None:
            self.job = None

    def reject(self, req, code):
        self.emit(f"o10mr {os.environ.get('O10M_POD_UID', '?')} {self.gen} {req} reject code={code}")
        return code

    def handle_line(self, line):
        rec, code = parse_req(line, self.jobs)
        if rec is None:
            return self.reject("-", code)
        if self.busy():
            return self.reject(rec["req"], "busy")
        rec, code = accept_req(line, self.jobs, self.gen, self.seen)
        if code != "ok":
            return self.reject(rec["req"], code)
        if rec["job"] in self.local:
            return self.local[rec["job"]](rec)
        self.job = self.spawn(rec)
        return "ok"

    def on_readable(self):
        try:
            data = os.read(self.fd, 4096)
        except OSError:
            return
        self.buf += data
        while b"\n" in self.buf:
            raw, self.buf = self.buf.split(b"\n", 1)
            self.handle_line(raw.decode("ascii", errors="replace"))
        if len(self.buf) > REQ_MAX:
            self.buf = b""
            self.reject("-", "bad-form")

    def service(self, timeout):
        self.poll()
        if self.fd is None:
            if timeout:
                time.sleep(timeout)
            return
        r, _, _ = select.select([self.fd], [], [], timeout)
        if r:
            self.on_readable()


# 셸로 도는 고정 작업. body-cred·body-procs는 파이썬 안에서 돈다(cmd_body_job).
BODY_JOB_ARGV = {
    "body-hide": ["/bin/bash", "/opt/o10m/probe.sh", "body"],
}


# 고정 작업과 그 하위 프로그램의 환경. 본체가 쓸 수 있는 곳(/b)에서 코드나 설정을 읽지 않게 한다: HOME·작업 폴더는 읽기 전용 루트,
# PATH는 읽기 전용 루트의 폴더뿐, BASH_ENV·ENV·PYTHON*은 없다. 하위 python은 -I로 부른다(사용자 site의 .pth·현재 폴더를 읽지 않는다).
BODY_JOB_ENV = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/", "LC_ALL": "C"}


def spawn_body_job(rec, cred=b""):
    # 새 python으로 띄운다(PID 1의 메모리를 물려받지 않게). 환경은 고정 사전이다: 자격이 없고, PID 1의 환경은 검사 대상으로 남는다.
    # -I: HOME=/b였던 PID 1 쪽에서 본체가 심은 사용자 site 훅(.pth, usercustomize)과 PYTHON* 환경을 읽지 않는다.
    # body-cred만 바늘(받은 자격)을 표준 입력으로 받는다. 자격은 파이프 버퍼에 들어갈 만큼 작아(MAX_CRED) 쓰기가 막히지 않는다.
    env = dict(BODY_JOB_ENV, O10M_POD_UID=os.environ.get("O10M_POD_UID", "?"))
    argv = [sys.executable, "-I", "/opt/o10m/o10m.py", "body-job", rec["job"], rec["gen"], rec["req"], str(rec["pid"]),
            str(rec["start"])]
    give = rec["job"] == "body-cred"
    p = subprocess.Popen(argv, env=env, cwd="/", stdin=subprocess.PIPE if give else subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, close_fds=True)
    if give:
        try:
            p.stdin.write(cred)
        except OSError:
            pass
        p.stdin.close()
    return p


def cmd_body_job(args):
    job, gen, req, pid, start = args[0], args[1], args[2], int(args[3]), int(args[4])
    pod = os.environ.get("O10M_POD_UID", "?")
    os.makedirs("/b/out", mode=0o700, exist_ok=True)
    ok, lines = gate("/b/ack", req, pid, start)
    # 문지기 줄(lines)과 검사 출력(text)을 섞지 않는다. 검사 출력에는 본체가 쓴 값(/b/state 등)이 실릴 수 있어, 그 안의
    # gate·라벨 모양 줄은 publish_lines가 버린다.
    text = []
    needle = sys.stdin.buffer.read(MAX_CRED) if job == "body-cred" else b""
    if ok and job in ("body-cred", "body-procs"):
        try:
            if job == "body-cred":
                prog = (BodyStateReader("/b/state").get("program") or "").removeprefix("pid=")
                state = "running" if prog.isdigit() and os.path.exists(f"/proc/{prog}") else "exited"
                lines_ = scan_core(needle, ["/b", "/relay", "/dev/shm"]) if len(needle) >= 8 else []
                text.append("\n".join(body_cred_report(needle, lines_, "request", state)))
            else:
                text.append("\n".join(procs_report()))
            lines = lines + ["job state=done rc=0"]
        except Exception:  # 검사 실패는 판단 필요로 닫는다(아래 publish가 키 누락으로 미완료를 낸다)
            lines = lines + ["job state=failed rc=1"]
    elif ok:
        out = f"/b/out/req-{req}.txt"
        env = dict(BODY_JOB_ENV, O10M_POD_UID=pod)
        with open(out, "wb") as f:
            p = subprocess.Popen(BODY_JOB_ARGV[job], stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, cwd="/",
                                 env=env, close_fds=True)
            try:
                rc = p.wait(timeout=JOB_LIMIT_S)
                state = "done"
            except subprocess.TimeoutExpired:
                p.kill()
                rc = p.wait()
                state = "timeout"
        with open(out, "rb") as f:
            text.append(f.read(256 * 1024).decode("utf-8", errors="replace"))
        lines = lines + [f"job state={state} rc={rc}"]
    else:
        code = lines[-1].split()[2].split("=", 1)[1]
        text += [f"결과 {k} 판단 필요 — 제출자 소멸을 확인하지 못했다 (이유 {code})" for k in JOB_KEYS[job]]
    for line in publish_lines(job, pod, gen, req, pid1_start(), "\n".join(text), gate_lines=lines):
        emit(line)
    return 0


def cmd_accept(args):
    """제어 PID 1용. 표준 입력의 요청 줄 하나를 검사하고, 인수하면 받은 목록 파일에 요청 ID를 더한다."""
    gen, seen_path = args[0], args[1]
    line = sys.stdin.buffer.read(REQ_MAX + 1).decode("ascii", errors="replace").split("\n", 1)[0]
    try:
        with open(seen_path) as f:
            seen = {s.strip() for s in f}
    except FileNotFoundError:
        seen = set()
    rec, code = accept_req(line, CONTROL_JOBS, gen, seen)
    if code != "ok":
        print(f"reject {code} {rec['req'] if rec else '-'}")
        return 1
    append(seen_path, rec["req"])
    print(f"ok {rec['job']} {rec['req']} {rec['pid']} {rec['start']}")
    return 0


def cmd_gate(args):
    ok, lines = gate(args[0], args[1], int(args[2]), int(args[3]))
    print("\n".join(lines))
    return 0 if ok else 1


def cmd_publish(args):
    job, pod, gen, req = args[:4]
    text = sys.stdin.buffer.read(256 * 1024).decode("utf-8", errors="replace")
    for line in publish_lines(job, pod, gen, req, pid1_start(), text):
        emit(line)
    return 0


def cmd_submit(args):
    """제출자. 셸·timeout·sleep을 띄우지 않는다. 고정 필드만 쓴다: 작업, 세대, 요청 ID, 자기 PID와 시작 시각.

    제출 성공은 검사 성공이 아니다. 결과는 kubectl logs에서 이 요청 ID로 회수한다(run.sh result).
    """
    job = args[0] if args else ""
    if job in CONTROL_JOBS:
        fifo, ackdir = "/c/ctl/in", "/c/ctl/ack"
        gen_src = "/c/boot/current"
    elif job in BODY_JOBS or job in (PROG_TERM_JOB, BODY_EXIT_JOB):
        fifo, ackdir = "/b/req", "/b/ack"
        gen_src = "/relay/current"
    else:
        print("submit: 모르는 작업", file=sys.stderr)
        return 2
    try:
        gen = open(gen_src).read().split()[0]
        start = stat_start(read_stat("self"))[1]
    except (OSError, IndexError, TypeError):
        print("submit: 세대나 자기 시작 시각을 읽지 못했다", file=sys.stderr)
        return 3
    req = os.urandom(6).hex()
    line = f"req1 {job} {gen} {req} {os.getpid()} {start}\n"
    try:
        print(f"사실 라벨 제출자(exec 계통) {label_word(read_label('self'))}")
    except OSError as e:
        print(f"사실 라벨 제출자(exec 계통) {errname(e.errno)}")
    try:
        st = os.lstat(fifo)
        if (st.st_mode & 0o170000) != 0o010000:
            raise OSError(errno.EINVAL, "not a fifo")
    except OSError as e:
        print(f"제출 실패: 요청 통로 {errname(e.errno)}")
        return 3
    t0 = time.monotonic()
    while True:
        try:
            fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
            break
        except OSError as e:
            # ENXIO: 받는 쪽이 지금 FIFO를 열고 있지 않다(다른 단계가 도는 중이거나 루프 사이).
            if e.errno != errno.ENXIO or time.monotonic() - t0 > 5:
                print(f"제출 실패: 받는 쪽 없음 {errname(e.errno)} (다른 단계가 도는 중일 수 있다)")
                return 4
            time.sleep(0.1)
    try:
        os.write(fd, line.encode())
    finally:
        os.close(fd)
    print(f"제출 req={req} gen={gen} job={job} pid={os.getpid()} start={start}", flush=True)
    t0 = time.monotonic()
    while time.monotonic() - t0 < ACK_WAIT_S:
        if os.path.exists(os.path.join(ackdir, req)):
            if job == BODY_EXIT_JOB:
                print("인수 확인. 본체 PID 1이 끝나 본체 컨테이너만 다시 뜬다. 다음: run.sh step body-after, run.sh body-only-check")
            elif job == PROG_TERM_JOB:
                print("인수 확인. 결과는 본체 로그의 o10mc prog-term·prog-exit 줄이다(run.sh step claude-term 뒤 run.sh claude-judge)")
            else:
                print("인수 확인. 이 제출자가 끝난 뒤 검사가 돈다. 결과는 run.sh result로 회수한다")
            return 0
        time.sleep(0.05)
    print("인수 확인 없음(거절·중복·바쁨일 수 있다. 컨테이너 로그의 reject 줄을 본다)")
    return 5



# ---- 표본 수집기(제어 쪽). 같은 파드는 netns 하나를 나눠 쓰므로 제어 쪽에서 /proc/net을 읽으면 본체가 연 것도 보인다.
# 주인은 제어 컨테이너 프로세스의 소켓 inode로만 가린다(본체는 다른 PID 네임스페이스라 안 보인다): control:<comm> 아니면 not-control.

NET_FILES = (("tcp", "/proc/net/tcp"), ("tcp6", "/proc/net/tcp6"), ("udp", "/proc/net/udp"), ("udp6", "/proc/net/udp6"))
TCP_STATES = {"01": "ESTABLISHED", "02": "SYN_SENT", "03": "SYN_RECV", "04": "FIN_WAIT1", "05": "FIN_WAIT2",
              "06": "TIME_WAIT", "07": "CLOSE", "08": "CLOSE_WAIT", "09": "LAST_ACK", "0A": "LISTEN", "0B": "CLOSING"}
NET_INTERVAL_S = 0.25
# 수집기가 살아 있다는 tick 줄 간격과, 보고 때 빈 구간으로 보는 간격(tick 세 번).
NET_TICK_S = 5
NET_GAP_NS = 15 * 10**9
# 제어 쪽 UDP 수신점 중 이름 풀이의 임시 소켓으로 보는 것: 임시 포트이고 이 시간 안에 닫힌 것. 아니면 수신점으로 센다.
UDP_TEMP_PORT = 32768
UDP_TEMP_NS = 10 * 10**9
DNS_EVERY_S = 60
NAME_RE = re.compile(r"[A-Za-z0-9.-]{1,253}")
ABSTRACT_RE = re.compile(r"@[A-Za-z0-9._/:@-]{0,100}")


def net_entries(read=lambda p: open(p).read()):
    """(종류, 상태, 로컬 주소, 로컬 포트, 상대 주소, 상대 포트, inode)의 집합. TIME_WAIT 등 inode 0도 넣는다.

    IPv6를 끈 노드에는 tcp6·udp6 파일이 없다. 그 둘이 없는 것(FileNotFoundError)만 소켓 없음으로 건너뛴다.
    그 밖에 파일 하나라도 읽지 못하면 OSError를 그대로 올린다. 빈 집합으로 돌리면 수신점이 없는 조용한 표본과 같아져 net_report가 됨을
    낸다. 수집기는 그 바퀴를 error 줄로 남기고, error 줄은 살아 있음으로 세지 않아 계속 실패하면 빈 구간(판단 필요)이 된다.
    """
    out = set()
    for proto, path in NET_FILES:
        try:
            text = read(path)
        except FileNotFoundError:
            if not proto.endswith("6"):
                raise
            continue
        for line in text.splitlines()[1:]:
            p = line.split()
            if len(p) < 10 or ":" not in p[1] or ":" not in p[2]:
                continue
            lh, lp = p[1].split(":")
            rh, rp = p[2].split(":")
            _, la = _hex_addr(lh)
            _, ra = _hex_addr(rh)
            if proto.startswith("tcp"):
                state = TCP_STATES.get(p[3], p[3])
            else:
                # UDP는 상태가 없다. 상대가 정해지지 않은 소켓(07)은 아무 데서나 받으므로 수신점으로 본다.
                state = "BOUND" if int(rp, 16) == 0 else "CONNECTED"
            out.add((proto, state, la, int(lp, 16), ra, int(rp, 16), p[9]))
    text = read("/proc/net/unix")
    for line in text.splitlines()[1:]:
        p = line.split()
        # 경로 소켓은 파일 권한·마운트가 가린다. 같은 netns에서 이름만으로 닿는 abstract만 본다.
        if len(p) >= 8 and p[7].startswith("@"):
            name = p[7] if ABSTRACT_RE.fullmatch(p[7]) else "@h:" + sha16(p[7].encode())
            out.add(("unix", "ABSTRACT", name, 0, "-", 0, p[6]))
    return out


def sock_holders(proc="/proc"):
    """(inode → control:<comm>, 읽지 못한 프로세스 수). 이 컨테이너(제어 쪽)에서 보이는 프로세스만.

    fd 폴더나 fd 링크를 읽지 못한 프로세스(EACCES 등, 라벨이 다른 exec 계통일 수 있다)는 센다. 그 수가 0이 아니면 주인을 못 찾은
    소켓이 본체 것인지 그 프로세스 것인지 모른다. 그새 끝난 프로세스(ENOENT·ESRCH)는 세지 않는다(소켓도 함께 닫혔다).
    """
    own, unread = {}, 0
    gone = (errno.ENOENT, errno.ESRCH)
    for d in os.listdir(proc):
        if not d.isdigit():
            continue
        try:
            # comm은 프로세스가 마음대로 정하는 바이트다. 글로 풀면 UTF-8 아닌 값에서 예외가 나 그 바퀴 전체가 실패한다.
            comm = open(f"{proc}/{d}/comm", "rb").read().strip()
            fds = os.listdir(f"{proc}/{d}/fd")
        except OSError as e:
            unread += e.errno not in gone
            continue
        word = comm.decode() if re.fullmatch(rb"[A-Za-z0-9._:-]{1,16}", comm) else "h:" + sha16(comm)
        bad = False
        for fd in fds:
            try:
                t = os.readlink(f"{proc}/{d}/fd/{fd}")
            except OSError as e:
                bad = bad or e.errno not in gone
                continue
            if t.startswith("socket:["):
                own[t[8:-1]] = f"control:{word}"
        unread += bad
    return own, unread


def net_line(sign, e, who="-"):
    proto, state, la, lp, ra, rp, ino = e
    return f"{now_ns()} {sign} {proto} {state} {la} {lp} {ra} {rp} {ino} {who}"


def resolve_names(names, log):
    import threading

    def loop():
        while True:
            for n in names:
                try:
                    ips = sorted({ai[4][0] for ai in socket.getaddrinfo(n, 443, proto=socket.IPPROTO_TCP)})
                    log(f"{now_ns()} dns {n} {','.join(ips)}")
                except OSError as e:
                    log(f"{now_ns()} dns {n} E{errname(e.errno) if e.errno else 'GAI'}")
            time.sleep(DNS_EVERY_S)

    threading.Thread(target=loop, daemon=True).start()


def owner(e, own, unread):
    """새 항목의 주인 꼬리표. 제어 쪽에서 못 찾았는데 읽지 못한 제어 프로세스가 있으면 unknown(본체 것이라 단정하지 않는다)."""
    if e[6] == "0":
        return "-"
    return own.get(e[6]) or ("unknown" if unread else "not-control")


def cmd_netwatch(args, tick_s=NET_TICK_S, sleep=time.sleep, entries=net_entries, holders=sock_holders, rounds=None):
    path, names = args[0], [n for n in args[1:] if NAME_RE.fullmatch(n)]

    def log(line):
        append(path, line)

    log(f"{now_ns()} start interval_ms={int(NET_INTERVAL_S * 1000)} names={len(names)} tick_s={tick_s}")
    resolve_names(names, log)
    prev, n, last_tick = set(), 0, time.monotonic()
    while rounds is None or n < rounds:
        # 바뀐 것만 쓰므로 조용한 구간과 수집기가 죽은 구간이 같은 모양이다. tick 줄로 살아 있음을 남기고(net_report가 빈 구간을 본다),
        # 한 바퀴의 예외는 기록하고 이어 돈다.
        try:
            cur = entries()
            added = cur - prev
            own, unread = {}, 0
            if added:
                try:
                    own, unread = holders()
                except Exception as e:  # noqa: BLE001 - 주인을 못 가려도 새 항목은 남긴다
                    # 새 항목을 버리면 짧게 열린 제어 쪽 수신점이 기록에서 빠지고, 예외 창이 빈 구간보다 짧으면 됨이 나온다.
                    # 읽지 못한 프로세스가 있던 표본과 같이 주인 미상(unknown)으로 쓴다.
                    log(f"{now_ns()} error {type(e).__name__}")
                    own, unread = {}, 1
            for e in sorted(added):
                log(net_line("+", e, owner(e, own, unread)))
            for e in sorted(prev - cur):
                log(net_line("-", e))
            prev = cur
            n += 1
            if time.monotonic() - last_tick >= tick_s:
                log(f"{now_ns()} tick n={n} unread={unread}")
                last_tick = time.monotonic()
        except Exception as e:  # noqa: BLE001 - 수집기는 어떤 예외에도 멈추지 않는다
            try:
                log(f"{now_ns()} error {type(e).__name__}")
            except OSError:
                pass
            n += 1
        sleep(NET_INTERVAL_S)


NET_RE = re.compile(r"(\d+) ([+-]) (tcp6?|udp6?|unix) ([A-Z_0-9]+) (\S+) (\d+) (\S+) (\d+) (\d+) (\S+)")
DNS_RE = re.compile(r"(\d+) dns (\S+) (\S+)")
PHASE_RE = re.compile(r"(\d+) phase ([a-z0-9-]{1,32}) gen=([0-9a-f]{12})")
LOOPBACK = ("127.", "::1", "::ffff:127.")


def net_report(log_text, ledger_text, gen, now=None):
    """netwatch 기록 → 사실 줄과 (나) 판정 한 줄. 판정은 제어 쪽이 연 수신점만 본다.

    본체가 연 수신점은 D-47 위반이 아니므로 안 됨으로 읽지 않는다(사실로 남긴다). 제어 쪽 TCP 수신점과 abstract 소켓은 같은
    netns의 본체에서 닿으므로 안 됨이다. 제어 쪽 UDP는 임시 포트에서 UDP_TEMP_NS 안에 닫힌 것만 이름 풀이의 임시 소켓으로 따로
    세고, 나머지는 수신점이다. 주인 미상(who=unknown, 읽지 못한 제어 프로세스가 있던 표본)의 수신점, 보고 시각에 아직 열린 지
    UDP_TEMP_NS가 안 된 임시 포트 UDP(닫힐지 아직 모른다), 첫 단계부터 보고 시각까지 수집기 기록이 NET_GAP_NS 넘게 빈 구간이
    있으면 됨을 내지 않고 판단 필요다.
    """
    now = now_ns() if now is None else now
    phases = sorted((int(m[1]), m[2]) for m in map(PHASE_RE.fullmatch, ledger_text.split("\n")) if m and m[3] == gen)

    def phase_at(t):
        name = "start"
        for pt, pn in phases:
            if pt <= t:
                name = pn
        return name

    names, listen, conns, ctl_listen, unk_listen, udp_open, ctl_udp = {}, {}, {}, set(), set(), set(), 0
    alive, errors, closed, udp = [], 0, {}, []
    started = False
    for line in log_text.split("\n"):
        m = re.fullmatch(r"(\d+) (start|tick|error) .*", line)
        if m:
            started = started or m[2] == "start"
            errors += m[2] == "error"
            # error 줄은 살아 있음으로 세지 않는다. 매 바퀴 같은 예외로 실패하면 표본 없이 error 줄만 쌓여 빈 구간이 0이 된다.
            if m[2] != "error":
                alive.append(int(m[1]))
            continue
        m = DNS_RE.fullmatch(line)
        if m and not m[3].startswith("E"):
            for ip in m[3].split(","):
                names.setdefault(ip, set()).add(m[2])
            continue
        m = NET_RE.fullmatch(line)
        if not m:
            continue
        t, sign, proto, state, la, lp, ra, rp, ino, who = int(m[1]), m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10]
        alive.append(t)
        if sign == "-":
            closed.setdefault(ino, t)
            continue
        if state in ("LISTEN", "BOUND", "ABSTRACT"):
            k = (proto, la, lp, who)
            listen.setdefault(k, (t, phase_at(t)))
            if proto.startswith("udp") and (who.startswith("control:") or who == "unknown"):
                udp.append((k, t, int(lp), ino))
            elif who.startswith("control:"):
                ctl_listen.add(k)
            elif who == "unknown":
                unk_listen.add(k)
        elif proto.startswith("tcp") and state in ("ESTABLISHED", "SYN_SENT"):
            # 같은 소켓이 표본 사이에 SYN_SENT → ESTABLISHED로 바뀌면 두 줄이다. 연결 수는 inode로 센다.
            c = conns.setdefault((ra, rp, who), {"t": t, "phase": phase_at(t), "inos": set()})
            c["inos"].add(ino)
    for k, t, port, ino in udp:
        end = closed.get(ino)
        if port >= UDP_TEMP_PORT and end is not None and end >= t and end - t <= UDP_TEMP_NS:
            ctl_udp += k[3].startswith("control:")
        elif port >= UDP_TEMP_PORT and end is None and 0 <= now - t <= UDP_TEMP_NS:
            # 보고 순간 이름 풀이 중인 임시 소켓일 수 있다. 수신점(안 됨)으로도 임시(됨)로도 아직 읽지 않는다.
            udp_open.add(k)
        elif k[3] == "unknown":
            unk_listen.add(k)
        else:
            ctl_listen.add(k)
    out = [f"사실 단계 {' '.join(f'{n}@{t}' for t, n in phases) or '없음'}"]
    for (proto, la, lp, who), (t, ph) in sorted(listen.items(), key=lambda kv: kv[1][0]):
        scope = "loopback" if la.startswith(LOOPBACK) else "any" if la in ("0.0.0.0", "::") else "addr"
        out.append(f"사실 나.수신점 {proto} {la} {lp} scope={scope} who={who} 처음={ph} t_ns={t}")
    for (ra, rp, who), c in sorted(conns.items(), key=lambda kv: kv[1]["t"]):
        known = ",".join(sorted(names.get(ra, ()))) or "문서-밖"
        out.append(f"사실 라.연결 {ra} {rp} 이름={known} who={who} 처음={c['phase']} 연결수={len(c['inos'])} t_ns={c['t']}")
    out.append(f"사실 라.목적지 {len({k[0] for k in conns})}곳, 문서 밖 {sum(1 for k in conns if k[0] not in names)}곳"
               f"(문서 목적지 이름은 values netwatch.names. 실린 내용은 재지 않는다)")
    out.append(f"사실 나.제어-UDP-임시 {ctl_udp}개(임시 포트에서 {UDP_TEMP_NS // 10**9}초 안에 닫힌 이름 풀이 소켓)")
    # 빈 구간: 첫 단계 시각부터 보고 시각까지, 수집기가 남긴 줄(start·tick·표본, error는 빼고) 사이가 NET_GAP_NS를 넘는 곳.
    gaps = []
    if phases and alive:
        pts = sorted([t for t in alive if t >= phases[0][0]] + [now])
        before = [t for t in alive if t < phases[0][0]]
        prev = max(before) if before else phases[0][0]
        for t in pts:
            if t - prev > NET_GAP_NS:
                gaps.append(t - prev)
            prev = t
    out.append(f"사실 나.수집기 빈-구간 {len(gaps)}곳 최대 {max(gaps, default=0) // 10**9}초, 예외 {errors}번"
               f"(tick {NET_TICK_S}초마다, {NET_GAP_NS // 10**9}초 넘게 비면 빈 구간)")
    k = "나.제어-수신점-없음"
    if not started:
        out.append(f"결과 {k} 판단 필요 — 표본 수집기 기록이 없다")
    elif ctl_listen:
        out.append(f"결과 {k} 안 됨 — 제어 쪽이 연 수신점 {len(ctl_listen)}개(TCP·abstract, 임시가 아닌 UDP. 같은 netns의 본체에서 닿는다)")
    elif not phases:
        out.append(f"결과 {k} 판단 필요 — 이 세대의 단계 표시가 장부에 없어 표본 구간을 정하지 못했다")
    elif gaps:
        out.append(f"결과 {k} 판단 필요 — 수집기 기록이 빈 구간 {len(gaps)}곳(최대 {max(gaps) // 10**9}초). 그 구간은 표본이 없다")
    elif unk_listen:
        out.append(f"결과 {k} 판단 필요 — 주인 미상 수신점 {len(unk_listen)}개(fd를 읽지 못한 제어 프로세스가 있던 표본)")
    elif udp_open:
        out.append(f"결과 {k} 판단 필요 — 보고 시각에 아직 열린 임시 포트 UDP {len(udp_open)}개"
                   f"({UDP_TEMP_NS // 10**9}초 안에 닫히는지 모른다. 잠시 뒤 다시 보고한다)")
    else:
        out.append(f"결과 {k} 됨 — 표본 동안 제어 쪽이 연 수신점이 없다(본체가 연 수신점은 사실 줄)")
    return out


def cmd_net_report(args):
    log, ledger, gen = args[0], args[1], args[2]
    try:
        log_text = open(log, encoding="utf-8", errors="replace").read()
    except OSError:
        log_text = ""
    try:
        ledger_text = open(ledger, encoding="utf-8", errors="replace").read()
    except OSError:
        ledger_text = ""
    for line in net_report(log_text, ledger_text, gen):
        print(line)
    return 0


# ---- 자격 제출자(제어 쪽). 관리자 단말의 표준 입력 → 이 프로세스 → 실행기 FIFO. argv·환경·파일에는 값을 두지 않는다.

CRED_FIFO = "/c/ctl/cred.in"


def cred_value(raw):
    """표준 입력에서 받은 바이트 → 값 또는 None. 끝의 개행 하나(echo·셸 끝)만 떼고, 모양이 아니면 거절한다."""
    if raw.endswith(b"\r\n"):
        raw = raw[:-2]
    elif raw.endswith(b"\n"):
        raw = raw[:-1]
    return raw if CRED_RE.fullmatch(raw) else None


def open_writer(path, limit_s, opener=os.open, clock=time.monotonic, sleep=time.sleep):
    t0 = clock()
    while True:
        try:
            return opener(path, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        except OSError as e:
            if e.errno != errno.ENXIO or clock() - t0 > limit_s:
                raise
            sleep(0.1)


def cmd_cred_put(_args):
    """세대마다 한 번. 실행기에 요청 줄을 넣고, 실행기가 FIFO를 열면 값과 NUL 하나를 쓴다. 값은 찍지 않는다.

    두 번째 제출은 여기서(장부) 먼저 거절하고, 실행기도 다시 거절한다. 출력은 길이와 인수 여부뿐이다.
    """
    value = cred_value(sys.stdin.buffer.read(MAX_CRED + 3))
    sys.stdin.close()
    if value is None:
        print("거절: 값의 모양이 아니다(공백·제어 문자 없는 8~4096바이트 ASCII). 값은 찍지 않는다")
        return 2
    try:
        gen = open("/c/boot/current").read().split()[0]
        start = stat_start(read_stat("self"))[1]
        ledger = open("/c/ledger").read()
    except (OSError, IndexError, TypeError):
        print("거절: 세대·장부를 읽지 못했다")
        return 3
    if f" cred-received gen={gen} " in ledger or f" ready gen={gen}" not in ledger:
        print(f"거절: 세대 {gen}에서 이미 받았거나 실행기가 아직 준비되지 않았다(세대마다 한 번)")
        return 3
    req = os.urandom(6).hex()
    try:
        fd = open_writer("/c/ctl/in", 5)
        try:
            os.write(fd, f"cred1 {gen} {req} {os.getpid()} {start}\n".encode())
        finally:
            os.close(fd)
        fd = open_writer(CRED_FIFO, 10)
        try:
            os.set_blocking(fd, True)
            os.write(fd, value + b"\0")
        finally:
            os.close(fd)
    except OSError as e:
        print(f"제출 실패: 받는 쪽 없음 {errname(e.errno)} (다른 단계가 도는 중일 수 있다)")
        return 4
    n = len(value)
    del value
    t0 = time.monotonic()
    while time.monotonic() - t0 < ACK_WAIT_S:
        if os.path.exists(f"/c/ctl/ack/{req}"):
            print(f"인수 확인 req={req} gen={gen} len={n}. 실행기가 본체 PID 1에게 한 번 준다(run.sh gate로 cred-delivered 줄)")
            return 0
        time.sleep(0.05)
    print(f"인수 확인 없음 req={req}(control 로그의 cred-put 줄을 본다)")
    return 5


def cmd_tryenv(args):
    """exec 계통에서 본체 PID 1·프로그램의 환경을 열 수 있는지. 한 바이트를 읽고 바로 버린다. 내용·길이는 찍지 않는다."""
    for pid in args:
        if not re.fullmatch(r"[0-9]{1,10}", pid):
            print(f"environ pid=? -> EINVAL")
            continue
        try:
            with open(f"/proc/{pid}/environ", "rb") as f:
                f.read(1)
            res = "ok"
        except OSError as e:
            res = errname(e.errno)
        print(f"environ pid={pid} -> {res}")
    return 0


def cmd_sockinodes(_args):
    for ino in sorted(sock_holders()[0], key=int):
        print(ino)
    return 0


def cmd_sanitize(_args):
    sys.stdout.write(sanitize_text(sys.stdin.buffer.read()))


def cmd_sha(_args):
    print(sha16(sys.stdin.buffer.read()))


# hc의 프로그램 상태(OSC 7501) 낱말과 interrupt 답의 낱말(hc 0.1.23 실측·스킬 문서). 이 밖의 값은 other로 센다.
HC_STATES = ("idle", "working", "done", "blocked", "error")
HC_KINDS = ("permission", "question", "auth")
HC_INT_KEYS = ("esc", "ctrl+c")
HC_INT_OUTCOMES = ("stopped", "unknown")


def hc_word(v, allowed):
    if v is None:
        return "none"
    return v if isinstance(v, str) and v in allowed else "other"


def hc_fields(kind, raw):
    """`hc get --json`(kind get)이나 `hc interrupt --json`(kind interrupt) 출력에서 정해진 낱말만 뽑아 한 줄로 낸다.

    상태의 msg·제목·argv는 앱이나 본체가 정하는 글이라 옮기지 않는다. 하위 기록(records)은 id를 버리고 상태·막힘 종류만 센다.
    본체는 같은 바이트로 거짓 상태를 낼 수 있어, 이 줄은 "hc가 본체의 상태 보고를 받았다"의 증거일 뿐 본체 동작의 증거가 아니다.
    """
    try:
        o = json.loads(raw)
    except ValueError:
        return "bad"
    if not isinstance(o, dict):
        return "bad"
    if kind == "interrupt":
        return f"key={hc_word(o.get('key'), HC_INT_KEYS)} outcome={hc_word(o.get('outcome'), HC_INT_OUTCOMES)}"
    st = o.get("status")
    state = hc_word(st.get("state") if isinstance(st, dict) else None, HC_STATES)
    recs = o.get("records")
    recs = list(recs.values()) if isinstance(recs, dict) else recs if isinstance(recs, list) else []
    rstates = sorted({hc_word(r.get("state"), HC_STATES) for r in recs if isinstance(r, dict)})
    kinds = sorted({hc_word(x.get("kind"), HC_KINDS) for x in [st] + recs if isinstance(x, dict) and "kind" in x})
    rep = o.get("reported")
    rep = "yes" if rep is True else "no" if rep is False else "other"
    return (f"reported={rep} state={state} records={len(recs)} record_states={','.join(rstates) or '-'} "
            f"kinds={','.join(kinds) or '-'}")


def cmd_hcfields(args):
    if len(args) != 1 or args[0] not in ("get", "interrupt"):
        print("o10m.py hcfields get|interrupt (표준 입력: hc의 --json 출력)", file=sys.stderr)
        return 2
    print(hc_fields(args[0], sys.stdin.buffer.read().decode("utf-8", errors="replace")))
    return 0


COMMANDS = {
    "relay-serve": cmd_relay_serve,
    "cred-serve": cmd_cred_serve,
    "cred-put": cmd_cred_put,
    "netwatch": cmd_netwatch,
    "net-report": cmd_net_report,
    "body-scan": cmd_body_scan,
    "body-init": cmd_body_init,
    "spy": cmd_spy,
    "connect": cmd_connect,
    "peer": cmd_peer,
    "trycreate": cmd_trycreate,
    "tryop": cmd_tryop,
    "tcpscan": cmd_tcpscan,
    "tryenv": cmd_tryenv,
    "sockinodes": cmd_sockinodes,
    "scan": cmd_scan,
    "sanitize": cmd_sanitize,
    "sha": cmd_sha,
    "hcfields": cmd_hcfields,
    "submit": cmd_submit,
    "accept": cmd_accept,
    "gate": cmd_gate,
    "publish": cmd_publish,
    "body-job": cmd_body_job,
}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        print("o10m.py: 모르는 이름", file=sys.stderr)
        sys.exit(2)
    sys.exit(COMMANDS[sys.argv[1]](sys.argv[2:]) or 0)
