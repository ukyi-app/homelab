import { describe, expect, test } from "bun:test";
import { botWrite } from "../../src/core/podops";
import type { KubeRead } from "../../src/core/command";
import type { Exec } from "../../src/core/exec";
import { expectPlanReadOnly, kubectlRule, rule, runCli, runCliTty, type Resp } from "../harness";
import { adminArgv, execCalls, NS, pod, pods } from "../fixtures/bot-account";

// homelab bot auto-diagnosis. 실제 프로세스 + 가짜 kubectl. 봇의 답은 봇 관리 진입점이 내는 JSON 한 줄을 글자 그대로 둔다.
const line = (command: string, result: string, diagnosis?: string) =>
  `{"schema":"homelab-bot-admin/v1","command":"${command}","result":"${result}"${diagnosis === undefined ? "" : `,"diagnosis":${diagnosis}`}}\n`;
const PAUSED = '{"mode":"diagnose","paused":true,"until":"2026-12-24T16:30:00Z"}';
const RUNNING = '{"mode":"diagnose","paused":false,"until":null}';
const USAGE = line("", "usage");
const world = (words: string[], resp: Resp) => [pods(pod()), rule(adminArgv("auto-diagnosis", ...words), resp)];
const run = (args: string[], words: string[], resp: Resp) => runCli(["bot", "auto-diagnosis", ...args, "--apply", "--json"], world(words, resp));
const NOT_USED = "지금은 자동 진단을 쓰지 않는 설정이다. 심각 경보가 울려도 진단하지 않는다";
const FORMS = "30m·4h처럼 분(m)이나 시간(h), 1분~24시간";
// 터미널 요약에 나오면 안 되는 말(파드, 결과 이름, 원시 칸).
const NOISE = ["kubectl", "admin-main.js", "파드", "diagnosis_", "mode=", "exit"];

describe("bot auto-diagnosis", () => {
  test("plan: 세 동작 모두 실행하지 않고 대상 파드와 argv만 보인다. 기간을 안 주면 4h를 넘긴다", async () => {
    const cases: [string[], string[]][] = [[["status"], ["status"]], [["off"], ["off", "4h"]], [["off", "30m"], ["off", "30m"]], [["on"], ["on"]]];
    for (const [args, words] of cases) {
      const r = await runCli(["bot", "auto-diagnosis", ...args, "--json"], [pods(pod())]);
      expect([args, r.code]).toEqual([args, 0]);
      expectPlanReadOnly(r);
      expect(r.json.steps[0].detail).toEndWith(adminArgv("auto-diagnosis", ...words).join(" "));
      expect(r.json.next).toBe(`homelab bot auto-diagnosis ${args.join(" ")} --apply`);
    }
  });

  test("apply: 결과마다 지금 상태와 다시 켜지는 한국 시각을 말하고, 봇을 한 번만 부른다", async () => {
    const cases: [string[], string[], string, string, string][] = [
      [["status"], ["status"], "diagnosis_status", RUNNING, "자동 진단이 켜져 있다"],
      [["status"], ["status"], "diagnosis_status", PAUSED, "자동 진단이 잠시 꺼져 있다\n2026-12-25 01:30 KST에 저절로 다시 켜진다"],
      [["off"], ["off", "4h"], "diagnosis_paused", PAUSED, "자동 진단을 잠시 껐다\n2026-12-25 01:30 KST에 저절로 다시 켜진다"],
      [["on"], ["on"], "diagnosis_resumed", RUNNING, "자동 진단을 다시 켰다"],
      [["on"], ["on"], "diagnosis_not_paused", RUNNING, "자동 진단은 이미 켜져 있다. 바꾼 것은 없다"],
    ];
    for (const [args, words, result, diagnosis, body] of cases) {
      const r = await run(args, words, { stdout: line(`auto-diagnosis ${words[0]}`, result, diagnosis) });
      expect([result, r.code, r.json.status, r.json.body]).toEqual([result, 0, "done", body]);
      expect(execCalls(r)).toEqual([adminArgv("auto-diagnosis", ...words)]);
      expect(r.json.notes[0]).toContain(`결과 ${result} (mode=diagnose, `);
      expect(r.json.next).toBe(diagnosis === PAUSED ? "지금 다시 켜려면: homelab bot auto-diagnosis on --apply" : null);
    }
  });

  test("apply: 배포 스위치가 진단이 아니면 켜져 있다고 하지 않고 쓰지 않는 설정이라고 말한다", async () => {
    for (const mode of ["off", "post"]) {
      const running = `{"mode":"${mode}","paused":false,"until":null}`;
      const paused = `{"mode":"${mode}","paused":true,"until":"2026-12-24T16:30:00Z"}`;
      const cases: [string[], string, string, string][] = [
        [["status"], "diagnosis_status", running, `${NOT_USED}\n잠시 꺼 둔 것은 없다`],
        [["status"], "diagnosis_status", paused, `자동 진단이 잠시 꺼져 있다\n잠시 끄기는 2026-12-25 01:30 KST에 끝난다\n${NOT_USED}`],
        [["off", "4h"], "diagnosis_paused", paused, `자동 진단을 잠시 껐다\n잠시 끄기는 2026-12-25 01:30 KST에 끝난다\n${NOT_USED}`],
        [["on"], "diagnosis_resumed", running, `잠시 끄기를 풀었다\n${NOT_USED}`],
        [["on"], "diagnosis_not_paused", running, `잠시 꺼 둔 것이 없어 바꾼 것은 없다\n${NOT_USED}`],
      ];
      for (const [words, result, diagnosis, body] of cases) {
        const r = await run(words, words, { stdout: line(`auto-diagnosis ${words[0]}`, result, diagnosis) });
        expect([mode, result, r.code, r.json.body]).toEqual([mode, result, 0, body]);
        expect(r.json.next).toBe(diagnosis === paused ? "잠시 끄기를 지금 풀려면: homelab bot auto-diagnosis on --apply" : null);
      }
    }
  });

  test("기간은 1분부터 24시간까지 그대로 넘긴다", async () => {
    for (const duration of ["1m", "1h", "24h", "1440m"]) {
      const r = await run(["off", duration], ["off", duration], { stdout: line("auto-diagnosis off", "diagnosis_paused", PAUSED) });
      expect([duration, r.code]).toEqual([duration, 0]);
      expect(execCalls(r)).toEqual([adminArgv("auto-diagnosis", "off", duration)]);
    }
  });

  test("틀린 기간은 외부 명령을 부르기 전에 64로 거절하고 받을 수 있는 꼴을 알린다", async () => {
    const cases: [string, string][] = [
      ["1441m", "끄는 기간이 너무 길다"], ["25h", "끄는 기간이 너무 길다"], ["9999h", "끄는 기간이 너무 길다"], ["", "<duration>: 값이 비었다"],
      ...["0", "0m", "0h", "01h", "1.5h", "30", "h", "4H", "4d", "1h30m", " 4h", "10000m"].map((v): [string, string] => [v, "<duration>: 형식이 아니다"]),
    ];
    for (const [duration, message] of cases) {
      const r = await runCli(["bot", "auto-diagnosis", "off", duration, "--apply", "--json"], [pods(pod())]);
      expect([duration, r.code, r.json.error.message]).toEqual([duration, 64, `${message}(${FORMS})`]);
      expect([duration, r.calls.length]).toEqual([duration, 0]);
    }
  });

  test("기간은 off에만 받고 모르는 동작은 거절한다(외부 호출 0건)", async () => {
    const cases: [string[], string][] = [[["status", "4h"], "기간은 off에만 준다"], [["on", "4h"], "기간은 off에만 준다"], [["pause"], "<action>: 형식이 아니다"]];
    for (const [args, message] of cases) {
      const r = await runCli(["bot", "auto-diagnosis", ...args, "--apply", "--json"], [pods(pod())]);
      expect([args, r.code, r.json.error.message, r.calls.length]).toEqual([args, 64, message, 0]);
    }
  });

  test("봇이 명령을 모름·값을 읽지 못함·실패를 서로 다른 말과 다음 행동으로 알린다", async () => {
    const check = "지금 상태를 확인한다: homelab bot auto-diagnosis status --apply";
    const cases: [string[], Resp, string, string][] = [
      [["status"], { stdout: USAGE, code: 64 }, "이 이미지의 봇은 아직 이 명령을 모른다", "새 봇 이미지가 배포된 뒤"],
      [["off", "4h"], { stdout: USAGE, code: 64 }, "이 이미지의 봇은 아직 이 명령을 모른다", "새 봇 이미지가 배포된 뒤"],
      [["on"], { stdout: USAGE, code: 64 }, "이 이미지의 봇은 아직 이 명령을 모른다", "새 봇 이미지가 배포된 뒤"],
      [["status"], { stdout: line("auto-diagnosis status", "unreadable"), code: 1 }, "꺼 두었는지 읽지 못했다", "homelab bot auto-diagnosis off --apply"],
      [["status"], { stdout: line("auto-diagnosis", "failed"), code: 1 }, "봇이 이 명령을 처리하지 못했다", "homelab logs homelab-bot"],
      [["off", "4h"], { stdout: line("auto-diagnosis", "failed"), code: 1 }, "봇이 이 명령을 처리하지 못했다", check],
      [["on"], { stderr: "error: unable to upgrade connection\n", code: 1 }, "봇의 답을 받지 못했거나 알아볼 수 없다. 바뀌었는지 모른다", check],
    ];
    for (const [words, resp, message, next] of cases) {
      const r = await run(words, words, resp);
      expect([words, r.code]).toEqual([words, 1]);
      expect(r.json.error.message).toContain(message);
      expect(r.json.error.next).toContain(next);
      expect(execCalls(r)).toHaveLength(1);
    }
  });

  test("봇이 없음·여럿·클러스터를 읽지 못함은 서로 다른 말로 알리고 실행하지 않는다", async () => {
    const list = ["-n", NS, "get", "pods", "-l", "homelab.ukyi.app/app=homelab-bot", "-o", "json"];
    const cases = [
      [pods(), "지금 쓸 수 있는 봇이 없다", "homelab status homelab-bot"],
      [pods(pod(), pod({ name: "homelab-bot-6f7c9d5b8-zzzzz" })), "봇이 둘 이상 떠 있어", "잠시 뒤 다시"],
      [kubectlRule(list, { stderr: "error: connection refused\n", code: 1 }), "클러스터를 읽지 못해", "homelab doctor"],
    ] as const;
    for (const [answer, message, next] of cases) {
      const r = await runCli(["bot", "auto-diagnosis", "status", "--apply", "--json"], [answer]);
      expect([message, r.code, execCalls(r).length]).toEqual([message, 1, 0]);
      expect(r.json.error.message).toContain(message);
      expect(r.json.error.next).toContain(next);
    }
  });

  test("꼴이 다른 답은 성공으로 보지 않고 원문을 옮기지 않는다", async () => {
    const status = (diagnosis?: string) => line("auto-diagnosis status", "diagnosis_status", diagnosis);
    const cases: [string, string[], Resp][] = [
      ["깨진 JSON", ["status"], { stdout: '{"schema":"homelab-bot-admin/v1","result":"fixture-leak' }],
      ["빈 출력", ["status"], { stdout: "" }],
      ["다른 schema", ["status"], { stdout: status(RUNNING).replace("admin/v1", "admin/v2") }],
      ["모르는 결과 이름", ["status"], { stdout: line("auto-diagnosis status", "fixture-leak", RUNNING) }],
      ["다른 동작의 결과 이름", ["off", "4h"], { stdout: line("auto-diagnosis off", "diagnosis_status", PAUSED) }],
      ["다른 명령의 결과 이름", ["status"], { stdout: line("status", "status") }],
      ["diagnosis 없음", ["status"], { stdout: status() }],
      ["diagnosis가 null", ["status"], { stdout: status("null") }],
      ["until 없음(꺼짐)", ["off", "4h"], { stdout: line("auto-diagnosis off", "diagnosis_paused", '{"mode":"diagnose","paused":true}') }],
      ["until 없음(켜짐)", ["status"], { stdout: status('{"mode":"diagnose","paused":false}') }],
      ["mode 없음", ["status"], { stdout: status('{"paused":false,"until":null}') }],
      ["paused 없음", ["status"], { stdout: status('{"mode":"diagnose","until":null}') }],
      ["모르는 mode", ["status"], { stdout: status('{"mode":"fixture-leak","paused":false,"until":null}') }],
      ["모르는 칸", ["status"], { stdout: status('{"mode":"diagnose","paused":false,"until":null,"reason":"fixture-leak"}') }],
      ["꺼졌는데 시각이 null", ["status"], { stdout: status('{"mode":"diagnose","paused":true,"until":null}') }],
      ["켜졌는데 시각이 있음", ["status"], { stdout: status('{"mode":"diagnose","paused":false,"until":"2026-12-24T16:30:00Z"}') }],
      ["초 단위 UTC가 아닌 시각", ["status"], { stdout: status('{"mode":"diagnose","paused":true,"until":"2026-12-24T16:30:00+09:00"}') }],
      ["없는 날짜", ["status"], { stdout: status('{"mode":"diagnose","paused":true,"until":"2026-13-24T16:30:00Z"}') }],
      ["껐다는데 켜져 있음", ["off", "4h"], { stdout: line("auto-diagnosis off", "diagnosis_paused", RUNNING) }],
      ["켰다는데 꺼져 있음", ["on"], { stdout: line("auto-diagnosis on", "diagnosis_resumed", PAUSED) }],
      ["성공 이름에 실패 코드", ["status"], { stdout: status(RUNNING), code: 1 }],
      ["usage에 다른 코드", ["status"], { stdout: USAGE, code: 1 }],
      ["unreadable을 끄기가 냄", ["off", "4h"], { stdout: line("auto-diagnosis off", "unreadable"), code: 1 }],
    ];
    for (const [label, words, resp] of cases) {
      const r = await run(words, words, resp);
      expect([label, r.code]).toEqual([label, 1]);
      expect([label, r.json.error.message]).toEqual([label, expect.stringContaining("봇의 답을 받지 못했거나 알아볼 수 없다")]);
      expect([label, (r.stdout + r.stderr).includes("fixture-leak")]).toEqual([label, false]);
    }
  });

  test("터미널 요약은 쉬운 말 몇 줄이고, 자세한 것은 --verbose에만 있다", async () => {
    const rules = world(["off", "2h"], { stdout: line("auto-diagnosis off", "diagnosis_paused", PAUSED) });
    const r = await runCliTty(["bot", "auto-diagnosis", "off", "2h", "--apply"], rules);
    expect(r.code).toBe(0);
    expect(r.screen).toContain("◆  자동 진단을 잠시 껐다\r\n│  2026-12-25 01:30 KST에 저절로 다시 켜진다\r\n");
    expect(r.screen).toContain("다음: 지금 다시 켜려면: homelab bot auto-diagnosis on --apply");
    for (const noise of NOISE) expect([noise, r.screen.includes(noise)]).toEqual([noise, false]);
    const v = await runCliTty(["bot", "auto-diagnosis", "off", "2h", "--apply", "--verbose"], rules);
    expect(v.screen).toContain("admin-main.js auto-diagnosis off 2h");
    expect(v.screen).toContain("결과 diagnosis_paused (mode=diagnose, paused=true, until=2026-12-24T16:30:00Z)");
  });

  test("터미널 요약(실패): 원인은 쉬운 말로, 결과 이름과 파드 수는 --verbose에만 있다", async () => {
    const old = world(["status"], { stdout: USAGE, code: 64 });
    const cases = [
      [old, "■  실패: 자동 진단 상태 보기\r\n│  이 이미지의 봇은 아직 이 명령을 모른다", "결과 usage, exit 64"],
      [[pods()], "■  실패: 자동 진단 상태 보기\r\n│  지금 쓸 수 있는 봇이 없다", "봇 게시 서버 파드 0개"],
    ] as const;
    for (const [rules, text, detail] of cases) {
      const r = await runCliTty(["bot", "auto-diagnosis", "status", "--apply"], [...rules]);
      expect(r.code).toBe(1);
      expect(r.screen).toContain(text);
      for (const noise of [...NOISE, "usage"]) expect([noise, r.screen.includes(noise)]).toEqual([noise, false]);
      const v = await runCliTty(["bot", "auto-diagnosis", "status", "--apply", "--verbose"], [...rules]);
      expect(v.screen.replace(/\s+/g, " ")).toContain(detail);
    }
  });
});

describe("w.bot.autoDiagnosis", () => {
  const k8s = { list: () => [pod()] } as unknown as KubeRead;

  test("시간 초과는 답 없음과 다른 값이고 다시 부르지 않는다", () => {
    let calls = 0;
    const exec = (() => {
      calls++;
      return { code: null, stdout: "", stderr: "", errKind: "timeout" };
    }) as unknown as Exec;
    expect(botWrite(exec, k8s).autoDiagnosis({ name: "auto-diagnosis", action: "off", duration: "4h" })).toMatchObject({ state: "unreached", why: "timeout" });
    expect(calls).toBe(1);
  });

  test("계획 뒤에 봇이 사라지거나 둘이 되면 까닭을 갈라 내고 실행하지 않는다", () => {
    const exec = (() => {
      throw new Error("실행하면 안 된다");
    }) as unknown as Exec;
    const lists: [() => object[], string][] = [
      [() => [], "no-pod"],
      [() => [pod(), pod({ name: "homelab-bot-6f7c9d5b8-zzzzz" })], "many-pods"],
      [() => { throw new Error("connection refused"); }, "no-cluster"],
    ];
    for (const [list, why] of lists) expect(botWrite(exec, { list } as unknown as KubeRead).autoDiagnosis({ name: "auto-diagnosis", action: "on" })).toMatchObject({ state: "unreached", why });
  });

  test("명령이 거르지 않은 기간도 봇에 보내지 않는다", () => {
    let calls = 0;
    const exec = (() => {
      calls++;
      return { code: 0, stdout: "", stderr: "" };
    }) as unknown as Exec;
    for (const duration of ["1441m", "4h;id", ""]) expect(() => botWrite(exec, k8s).autoDiagnosis({ name: "auto-diagnosis", action: "off", duration })).toThrow("봇 관리 명령이 아니다");
    expect(calls).toBe(0);
  });
});
