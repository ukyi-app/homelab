#!/usr/bin/env python3
"""관리자 단말에 찍기 직전의 정제. 표준 입력을 읽어 표준 출력에 쓴다. run.sh와 node-cgroup.sh가 쓴다.

파드와 파드 안 프로세스의 명령줄은 믿지 않는 입력이다. 본체 컨테이너의 출력은 특히 그렇다(본체가 쓰는 바이트다).
바이트 단위로 C0·DEL만 지우면 UTF-8로 적힌 C1(U+0080~U+009F)과 서식 문자(방향 뒤집기, 폭 없는 문자, 태그)가 남는다.
그래서 UTF-8로 풀어 유니코드 범주로 지운다.

- 남기는 제어 문자는 줄바꿈과 탭뿐이다. 단말 제어열(ESC [ … m 등)은 통째로 지운다.
- UTF-8이 아닌 바이트는 U+FFFD로 바꾼다. 날것의 0x80~0x9F 바이트를 C1 제어로 읽는 단말이 있다.
- 아래 꼴 코드는 platform/olive-o10m/files/o10m.py의 같은 이름과 글자 그대로 같다(바꾸면 함께 바꾼다. 자체 시험이 대조한다).
- 지운 뒤 토큰 꼴(sk-ant-…, 접두 없는 40자 이상 토막)과 이메일 꼴을 가린다. 이 출력은 기록 파일에도 남으므로,
  정확한 자격이 아니어도 같은 꼴은 남기지 않는다. 지우기보다 먼저 가리면 폭 없는 문자를 끼운 꼴이 빠져나간다.
- 화면 폭에서 갈린 토큰은 두 줄에 걸친다. 한 줄을 붙잡아 두고 다음 줄과 이어서 가린다. 1초 동안 새 줄이 없으면 붙잡은 줄을 낸다
  (오래 도는 관측의 마지막 줄이 늦게 나오지 않게).
"""
import os
import re
import select
import sys
import unicodedata

# ---- 꼴 코드 시작(o10m.py와 같다)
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


def sanitize(data: bytes) -> bytes:
    return mask_text(clean_text(data.decode("utf-8", errors="replace"))).encode("utf-8")


class Stream:
    """줄을 하나 붙잡아 두고 다음 줄과 이어 가린 뒤 붙잡은 줄만 낸다. force는 다음 줄 머리에서 이미 가리기로 정한 글자 수다."""

    def __init__(self, write):
        self.write, self.held, self.force = write, None, 0

    def feed(self, raw: bytes):
        cur = clean_text(raw.decode("utf-8", errors="replace"))
        if self.held is not None:
            self._emit(self.held + cur, len(self.held))
        self.held = cur

    def flush(self):
        if self.held is not None:
            self._emit(self.held, len(self.held))
            self.held = None

    def _emit(self, text, cut):
        spans = merge_spans(token_spans(text) + ([(0, self.force)] if self.force else []))
        self.write(mask_text(text[:cut], [(s, min(e, cut)) for s, e in spans if s < cut]).encode("utf-8"))
        self.force = max([e - cut for s, e in spans if s < cut < e] or [0])


def main() -> None:
    out = sys.stdout.buffer

    def write(b):
        out.write(b)
        out.flush()

    st, buf = Stream(write), b""
    while True:
        ready, _, _ = select.select([0], [], [], 1.0)
        if not ready:
            st.flush()
            continue
        data = os.read(0, 65536)
        if not data:
            break
        *lines, buf = (buf + data).split(b"\n")
        for line in lines:
            st.feed(line + b"\n")
    if buf:
        st.feed(buf)
    st.flush()


if __name__ == "__main__":
    main()
