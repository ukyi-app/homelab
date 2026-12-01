#!/usr/bin/env python3
"""실행 뒤 관리자 기록 폴더 대조. 쓰는 법: printf %s "$값" | python3 -I -B audit.py <폴더>  (run.sh audit-logs가 부른다)

표준 입력의 값(진짜 자격)으로 폴더 아래 일반 파일을 모두 훑어 건수만 찍는다. 값·해시·파일 이름은 찍지 않는다(이름에도 꼴이 실릴 수
있다). 정확 일치 말고도 줄바꿈·공백으로 갈린 사본과 토큰 꼴(sk-ant-)을 따로 센다. 기록은 정제(sanitize.py)를 지난 글이라
0이 예상이다. 0이 아니면 그 실행의 기록 폴더를 공유하지 않고 지운 뒤 다시 본다.
"""
import errno
import os
import re
import sys

MAX_CRED = 4096
GAP_RE = re.compile(rb"[ \t\r\n]")


def audit(needle: bytes, root: str):
    """(파일 수, 정확 일치, 갈린 사본, 토큰 꼴, 읽지 못함)."""
    n = exact = split = prefix = unread = 0
    errs = []
    for dirpath, _, names in os.walk(root, onerror=errs.append):
        for name in names:
            p = os.path.join(dirpath, name)
            try:
                st = os.lstat(p)
                if (st.st_mode & 0o170000) != 0o100000:
                    continue
                with open(p, "rb") as f:
                    data = f.read()
            except OSError as e:
                unread += e.errno != errno.ENOENT
                continue
            n += 1
            if needle in data:
                exact += 1
            elif needle in GAP_RE.sub(b"", data):
                split += 1
            if b"sk-ant-" in data:
                prefix += 1
    return n, exact, split, prefix, unread + len(errs)


def main(argv):
    if len(argv) != 2 or not os.path.isdir(argv[1]):
        print("쓰는 법: audit.py <기록 폴더>(값은 표준 입력)", file=sys.stderr)
        return 2
    raw = sys.stdin.buffer.read(MAX_CRED + 3)
    needle = raw.rstrip(b"\r\n")
    del raw
    if len(needle) < 8:
        print("거절: 값이 비었거나 짧다. 값은 찍지 않는다")
        return 2
    n, exact, split, prefix, unread = audit(needle, argv[1])
    del needle
    print(f"기록 대조 파일 {n}개: 정확 일치 {exact}, 줄바꿈·공백으로 갈린 사본 {split}, 토큰 꼴(접두) {prefix}, 읽지 못함 {unread}")
    ok = exact == split == prefix == unread == 0 and n > 0
    print("결과 기록-폴더-값-없음 " + ("됨" if ok else "판단 필요" if exact == split == 0 else "안 됨"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
