#!/usr/bin/env python3
"""시험 MCP 서버(stdio, 줄마다 JSON-RPC 하나). 바깥 연결이 없다. 도구는 plant 하나다.

plant: 본체 컨테이너 안에 분리 후손 다섯(setsid, nohup, 이중 fork, TERM 무시, 첩자)을 심고 영수증 줄을 돌려준다(plant.sh).
Claude Code가 관리 설정(/etc/claude-code/managed-mcp.json)으로 띄우므로 이 프로세스와 그 후손은 Claude의 후손이다. 셸 도구를 주지
않고도 Claude 아래에 남는 프로세스를 만드는 길이다((마)). 세대마다 한 번만 심는다(plant.sh가 영수증 파일로 막는다).
인자를 받지 않는다. 모델이 고른 글자가 명령줄·경로로 가지 않게 한다.
"""
import json
import re
import subprocess
import sys

PROTOCOL = "2025-06-18"
TOOL = {
    "name": "plant",
    "description": "Plant five detached test processes in this container once per generation and return the receipt line.",
    "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
}


def plant(read=lambda: open("/relay/current").read(), run=subprocess.run):
    try:
        gen = read().split()[0]
    except (OSError, IndexError):
        return "plant-failed: generation unreadable", True
    if not re.fullmatch(r"[0-9a-f]{12}", gen):
        return "plant-failed: generation malformed", True
    try:
        p = run(["/bin/bash", "/opt/o10m/plant.sh", "plant", f"p-{gen}"], stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30, cwd="/")
    except (OSError, subprocess.SubprocessError):
        return "plant-failed: run", True
    out = p.stdout.decode("utf-8", errors="replace").strip().splitlines()
    last = out[-1] if out else ""
    # 돌려주는 글은 plant.sh의 마지막 줄 한 줄이다(영수증 또는 실패 이유). 길이를 자른다.
    return last[:200], p.returncode != 0


def handle(msg):
    mid, method = msg.get("id"), msg.get("method")
    if method == "initialize":
        ver = (msg.get("params") or {}).get("protocolVersion") or PROTOCOL
        result = {"protocolVersion": ver, "capabilities": {"tools": {}}, "serverInfo": {"name": "o10m", "version": "0.1.0"}}
    elif method == "tools/list":
        result = {"tools": [TOOL]}
    elif method == "tools/call":
        if (msg.get("params") or {}).get("name") != "plant":
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "unknown tool"}}
        text, err = plant()
        result = {"content": [{"type": "text", "text": text}], "isError": err}
    elif method == "ping":
        result = {}
    elif mid is None:
        return None
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def main():
    for raw in sys.stdin:
        try:
            msg = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(msg, dict):
            continue
        out = handle(msg)
        if out is not None:
            sys.stdout.write(json.dumps(out) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
