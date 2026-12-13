import { describe, expect, test } from "bun:test";
import { progressLine, render } from "../../src/core/output";
import type { Result } from "../../src/core/result";

// 줄바꿈·탭 밖의 C0·DEL·C1. 터미널은 이 글자로 시작하는 시퀀스(CSI·OSC 등)를 명령으로 읽는다.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
// 바깥 입력에 섞일 수 있는 값: 화면 지우기(CSI), 8비트 CSI, 창 제목 바꾸기(OSC).
const EVIL = "a\u001b[2Jb\u009b31m\u001b]0;t\u0007";

describe("사람용 출력의 제어 문자", () => {
  test("제목·단계·주의·실패·다음 문구의 제어 문자를 \\x 꼴 글자로 낸다", () => {
    const r: Result = {
      command: "data list",
      mode: "read",
      status: "failed",
      title: `제목 ${EVIL}`,
      steps: [
        { id: "a", state: "same", action: "none", target: `data/${EVIL}`, detail: `있음 ${EVIL}`, result: "failed" },
        { id: "b", state: "same", action: "none", target: "data/ok", detail: "있음", result: "skipped" },
      ],
      notes: [`주의 ${EVIL}`],
      next: `다음 ${EVIL}`,
      error: { message: `kubectl: ${EVIL}`, next: "x" },
    };
    const out = render(r, false);
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("a\\x1b[2Jb\\x9b31m");
    // 칸은 바꾼 글자의 너비로 맞춘다.
    const rows = out.split("\n").filter((l) => l.includes("있음"));
    expect(rows.map((l) => l.indexOf("있음"))).toEqual([rows[0].indexOf("있음"), rows[0].indexOf("있음")]);
  });

  test("요약 없는 명령의 진행 줄도 거른다", () => {
    expect(progressLine(`1/2 a: ${EVIL}`)).not.toMatch(CONTROL);
    expect(progressLine("1/2 a: 있음")).toBe("1/2 a: 있음\n");
  });
});
