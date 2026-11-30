// homelab olive release(관리자 자리 풀기). 실제 클러스터·감독에 닿지 않는다: kubectl은 PATH 스텁이고 감독 진입점의 답은 가짜다.
import { describe, expect, test } from "bun:test";
import { reportedLine, waitedLine } from "../../src/commands/olive-release";
import { expectNoSecrets, expectPlanReadOnly, kubectlRule, rule, runCli, type Call, type Resp, type Rule } from "../harness";

const POD = "supervisor-7c9d8f6b5-x2k4q";
const RS = "supervisor-7c9d8f6b5";
const DEPLOY_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RS_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const POD_UID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SELECTOR = "app.kubernetes.io/name=olive,app.kubernetes.io/component=supervisor,homelab.ukyi.app/olive-target=supervisor";
// 한 실행의 kubectl 호출은 시작에 한 번 읽은 문맥을 --context로 받는다(current-context 한 번만 예외).
const CTX = "homelab";
const PIN = `--context=${CTX}`;
const CURRENT = ["kubectl", "config", "current-context"];
const ENTRY = ["kubectl", PIN, "-n", "olive-control", "exec", POD, "-c", "supervisor", "--request-timeout=20s", "--", "bun", "src/main/admin.ts"];
const HOLDS_EXEC = [...ENTRY, "holds"];

// 작업자 실행기(대상 목록의 diagnosis 줄).
const W_NS = "olive-diagnosis";
const W_POD = "executor-5d8f7c9b4-q7w2e";
const W_RS = "executor-5d8f7c9b4";
const W_DEPLOY_UID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const W_RS_UID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const W_POD_UID = "12121212-1212-4212-8212-121212121212";
const W_SELECTOR = "app.kubernetes.io/name=olive,app.kubernetes.io/component=executor,homelab.ukyi.app/olive-target=diagnosis";
const EXECUTOR = "executor/diagnosis/diagnosis/store-1a2b3c";

const RUN = "3f2a9c41-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const STOP = "7a7a7a7a-0000-4000-8000-000000000007";
const CLOSABLE = Date.parse("2026-11-27T07:10:00Z");
const CREATED = "2026-11-27T07:10:05Z";
const CREATED_MS = Date.parse(CREATED);
const CANARY = "canary-raw-output-7f3a";

const json = (x: unknown): Resp => ({ stdout: JSON.stringify(x) });
const list = (...items: unknown[]): Resp => json({ kind: "List", metadata: {}, items });
const supPod = { apiVersion: "v1", kind: "Pod", metadata: { name: POD, namespace: "olive-control", uid: POD_UID, labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "supervisor", "homelab.ukyi.app/olive-target": "supervisor" }, ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: RS, uid: RS_UID, controller: true }] }, spec: { containers: [{ name: "supervisor" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } };

type WPod = { created?: string; phase?: string; deleting?: boolean; rsUid?: string };
const workerPod = (o: WPod = {}) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: {
    name: W_POD,
    namespace: W_NS,
    uid: W_POD_UID,
    creationTimestamp: o.created ?? CREATED,
    labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "executor", "app.kubernetes.io/part-of": "olive", "homelab.ukyi.app/olive-target": "diagnosis" },
    ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: W_RS, uid: o.rsUid ?? W_RS_UID, controller: true }],
    ...(o.deleting ? { deletionTimestamp: "2026-11-27T07:11:00Z" } : {}),
  },
  spec: { containers: [{ name: "executor" }, { name: "role" }] },
  status: { phase: o.phase ?? "Running", conditions: [{ type: "Ready", status: "True" }] },
});

// context: current-context의 답(차례대로). 앞의 것만 이 시험의 문맥이다.
function supervisor(context: Resp | Resp[] = { stdout: `${CTX}\n` }, ctx = CTX): Rule[] {
  const pin = `--context=${ctx}`;
  return [
    rule(CURRENT, context),
    kubectlRule([pin, "-n", "olive-control", "get", "pods", "-l", SELECTOR, "-o", "json"], list(supPod)),
    kubectlRule([pin, "-n", "olive-control", "get", "deployments.apps", "supervisor", "-o", "json"], json({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "supervisor", namespace: "olive-control", uid: DEPLOY_UID } })),
    kubectlRule([pin, "-n", "olive-control", "get", "replicasets.apps", RS, "-o", "json"], json({ apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: RS, namespace: "olive-control", uid: RS_UID, ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "supervisor", uid: DEPLOY_UID, controller: true }] } })),
  ];
}

function worker(pods: Resp = list(workerPod()), ctx = CTX): Rule[] {
  const pin = `--context=${ctx}`;
  return [
    kubectlRule([pin, "-n", W_NS, "get", "pods", "-l", W_SELECTOR, "-o", "json"], pods),
    kubectlRule([pin, "-n", W_NS, "get", "deployments.apps", "executor", "-o", "json"], json({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "executor", namespace: W_NS, uid: W_DEPLOY_UID } })),
    kubectlRule([pin, "-n", W_NS, "get", "replicasets.apps", W_RS, "-o", "json"], json({ apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: W_RS, namespace: W_NS, uid: W_RS_UID, ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "executor", uid: W_DEPLOY_UID, controller: true }] } })),
  ];
}

type Run = { runId?: string; kind?: string; state: string; executorId?: string; runGeneration?: number; accepted?: boolean; finalizeSent?: boolean; closableAt?: number | null; stopReceiptId?: string | null; next: string };
const run = (o: Run) => ({ runId: o.runId ?? RUN, kind: o.kind ?? "worker", state: o.state, executorId: o.executorId ?? EXECUTOR, runGeneration: o.runGeneration ?? 1, accepted: o.accepted ?? true, finalizeSent: o.finalizeSent ?? false, closableAt: o.closableAt === undefined ? CLOSABLE : o.closableAt, stopReceiptId: o.stopReceiptId ?? null, next: o.next });
const hold = (o: { observation?: number; runId?: string; heldAt?: number } = {}) => ({ observation: o.observation ?? 4, executorId: EXECUTOR, runId: o.runId ?? RUN, kind: "worker", runGeneration: 2, why: "outside_ledger", heldAt: o.heldAt ?? CLOSABLE, next: "release_hold" });
const holdsLine = (runs: unknown[], slotHolds: unknown[] = [], slotFree = false, truncated = false): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-holds/v1", slotFree, runs, slotHolds, truncated })}\n` });
// 감독 판 v2: 실행 줄에 checkingSince가 더 있다(checking에만 값).
const v2run = (o: Run, checkingSince: unknown = null) => ({ ...run(o), checkingSince });
const holdsLineV2 = (runs: unknown[], slotHolds: unknown[] = [], slotFree = false): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-holds/v2", slotFree, runs, slotHolds, truncated: false })}\n` });
const CLOCK_NOTE = "시계: 결과를 기다린 시간은 감독 시계의 시작 시각부터 이 컴퓨터 시계의 지금까지다. 두 시계가 다르면 그만큼 어긋난다";
// 하위 프로세스의 시계는 고정할 수 없어 지금에서 2시간 30분 10초 앞으로 둔다(실행이 50초 안에 끝나면 문구가 같다).
const sinceAgo = () => Date.now() - (2 * 3_600_000 + 30 * 60_000 + 10_000);
const kst = (ms: number) => `${new Date(ms + 9 * 3_600_000).toISOString().slice(0, 19).replace("T", " ")} KST`;
const releaseLine = (outcome: string, released: boolean, slotFree: boolean | null, runId = RUN): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-release/v1", outcome, runId, released, slotFree })}\n` });
const entryExit = (code: number, line: string): Resp => ({ code, stderr: `${line}\ncommand terminated with exit code ${code}\n` });
const execCalls = (r: { calls: Call[] }) => r.calls.filter((c) => c.argv.includes("exec")).map((c) => c.argv);
const writeExec = (r: { calls: Call[] }) => execCalls(r).filter((a) => a.join(" ") !== HOLDS_EXEC.join(" "));
const workerReads = (r: { calls: Call[] }) => r.calls.filter((c) => c.argv.includes(W_NS));

const CLOSE_EXEC = (from = "unknown_running") => [...ENTRY, "close-unconfirmed", RUN, from, W_POD, String(CREATED_MS)];
const STORE_EXEC = (from: string) => [...ENTRY, "close-store-reset", RUN, from, W_POD, String(CREATED_MS)];
const ABANDON_EXEC = (reason: string) => [...ENTRY, "abandon-result", RUN, reason, STOP];
const HOLD_EXEC = [...ENTRY, "release-hold", EXECUTOR, RUN, "2", "4", W_POD, String(CREATED_MS)];

const cli = (argv: string[], rules: Rule[]) => runCli(["olive", "release", ...argv, "--json"], rules);

describe("plan: --apply 없이는 쓰지 않는다", () => {
  test("목록 plan은 대상 파드와 holds argv만 보이고 exec하지 않는다", async () => {
    const r = await cli([], [...supervisor(), rule(HOLDS_EXEC, holdsLine([]))]);
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(execCalls(r)).toEqual([]);
    expect(r.json.body).toContain(`대상 파드 ${POD}`);
    expect(r.json.body).toContain(`실행: ${HOLDS_EXEC.join(" ")}`);
    expect(r.json.next).toBe("homelab olive release --apply");
  });

  test("실행 ID와 확인 플래그가 있어도 plan은 exec하지 않고 작업자 파드도 읽지 않는다", async () => {
    for (const flags of [["--pod-replaced"], ["--abandon-result", "no_answer"], ["--store-reset"], ["--pod-replaced", "--observation", "4"]]) {
      const r = await cli([RUN, ...flags], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine([])), rule(CLOSE_EXEC(), releaseLine("closed", true, true))]);
      expect([flags.join(" "), r.code]).toEqual([flags.join(" "), 0]);
      expectPlanReadOnly(r);
      expect(execCalls(r)).toEqual([]);
      expect(workerReads(r)).toEqual([]);
      expect(r.json.next).toBe(`homelab olive release ${RUN} ${flags.join(" ")} --apply`);
    }
  });
});

describe("사용법(64): 아무것도 부르지 않는다", () => {
  const rows: [string[], string][] = [
    [["--pod-replaced", "--store-reset", RUN], "하나만"],
    [["--pod-replaced"], "실행 ID와 함께"],
    [[RUN, "--observation", "4"], "--pod-replaced와 함께"],
    [["3F2A9C41-5B6D-4E7F-8A9B-0C1D2E3F4A5B"], "형식"],
    [[RUN, "--abandon-result", "because"], "no_answer"],
    [[RUN, "--pod-replaced", "--observation", "01"], "형식"],
  ];
  test("표의 각 줄", async () => {
    for (const [argv, text] of rows) {
      const r = await cli([...argv, "--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLine([]))]);
      expect([argv.join(" "), r.code]).toEqual([argv.join(" "), 64]);
      expect(JSON.stringify(r.json)).toContain(text);
      expect(r.calls).toEqual([]);
    }
  });
});

describe("--apply 목록: 읽기만 한다", () => {
  test("다음 행동마다 쉬운 말 안내와 붙여 쓸 명령, 경고를 보이고 exec는 holds 한 번이다", async () => {
    const R = (n: number) => `3f2a9c41-5b6d-4e7f-8a9b-0c1d2e3f4a5${n}`;
    const runs = [
      run({ runId: R(1), state: "unknown_running", next: "close_unconfirmed", accepted: false }),
      run({ runId: R(2), state: "checking", next: "abandon_result", stopReceiptId: STOP }),
      run({ runId: R(3), state: "ready_result", next: "wait_cleanup", finalizeSent: true }),
      run({ runId: R(4), state: "failed_stopped", next: "close_store_reset" }),
      run({ runId: R(6), state: "failed_stopped", next: "none" }),
      run({ runId: R(7), state: "stopping", next: "close_unconfirmed", closableAt: null }),
    ];
    const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLine(runs, [hold({ runId: R(8) })]))]);
    expect(r.code).toBe(0);
    expect(execCalls(r)).toEqual([HOLDS_EXEC]);
    expect(workerReads(r)).toEqual([]);
    const body: string = r.json.body;
    expect(body.split("\n")[0]).toBe("자리 풀기: 자리를 쥔 실행 6, 점유 관측 1. 작업자 자리 사용 가능: 아니오");
    expect(body).toContain(`실행 ${R(1)}(diagnosis 실행기): 끝났는지 모름(unknown_running)`);
    expect(body).toContain("절차 1) 실행기 olive-diagnosis/executor를 replicas 0으로 줄이고");
    expect(body).toContain("절차 2) 새 파드는 2026-11-27 16:10:00 KST 뒤에 떠야 한다");
    expect(body).toContain(`절차 3) homelab olive release ${R(1)} --apply --pod-replaced`);
    expect(body).toContain("주의: 실행기가 이 실행을 받았다고 알린 적이 없다");
    expect(body).toContain(`명령: homelab olive release ${R(2)} --apply --abandon-result <no_answer|not_known|unstorable>`);
    expect(body).toContain("경고: 이 실행의 결과를 버린다");
    expect(body).toContain("result_check_alert(result_wait_overdue)");
    expect(body).toContain(`명령: homelab olive release ${R(3)} --apply --store-reset`);
    expect(body).toContain("다음: 기다린다. 실행기가 확정과 정리 영수증을 내면 저절로 풀린다");
    expect(body).toContain("다음: 기다려도 풀리지 않는다(확정 결과를 장부 사실로 정할 수 없다)");
    expect(body).toContain("경고: 저장소를 비우면 그 실행기의 다른 기록도 모두 잃는다");
    expect(body).toContain("실패 시각이 없는 옛 줄이라 이 명령으로 풀 수 없다");
    expect(body).toContain("관리자 닫기로 닫히지 않는다(기다려도 풀리지 않는다, 남은 길은 장부 초기화)");
    expect(body).toContain(`절차 3) homelab olive release ${R(8)} --apply --pod-replaced --observation 4`);
    expect(body).toContain("실행기 쪽: 감독 장부의 자리가 풀려도");
    // 확정 멈춤에 붙여 쓸 값이라 닫기 안내(close_unconfirmed)에만 장부 실행기 ID를 보인다.
    expect(body.split("\n").filter((l) => l.includes(EXECUTOR))).toEqual([`  실행기 ID: ${EXECUTOR}(닫은 뒤 확정 멈춤을 쓰면 --executor에 그대로)`]);
  });

  test("자리가 없으면 한 줄, --verbose는 실행기 ID·시각을 더한다", async () => {
    const empty = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLine([], [], true))]);
    expect([empty.code, empty.json.body]).toEqual([0, "자리 풀기: 자리를 쥔 실행 없음. 작업자 자리 사용 가능: 예"]);
    const v = await cli(["--apply", "--verbose"], [...supervisor(), rule(HOLDS_EXEC, holdsLine([run({ state: "unknown_running", next: "close_unconfirmed" })], [], false, true))]);
    expect(v.json.body).toContain(`실행기 ${EXECUTOR}, 세대 1`);
    expect(v.json.body).toContain(`(${CLOSABLE})`);
    expect(v.json.body).toContain("목록이 잘렸다");
  });

  test("모르는 판·꼴이 다른 답은 해석하지 않고 1, 복원 전은 3, 진입점 64는 1(판 어긋남)", async () => {
    const v4 = { stdout: `${JSON.stringify({ schema: "olive-holds/v4", slotFree: true, runs: [], slotHolds: [], truncated: false })}\n` };
    const rows: [Resp, number, string][] = [
      [v4, 1, "판이 다를 수 있다"],
      [{ stdout: `{"schema":"olive-holds/v1","slotFree":true,"slotFree":false,"runs":[],"slotHolds":[],"truncated":false}\n` }, 1, "판이 다를 수 있다"],
      [entryExit(3, "olive admin: 자리 목록 모름: 감독이 복원을 마치지 않았다(restore_not_done)"), 3, "감독이 복원을 마치지 않았다(restore_not_done)"],
      [entryExit(64, "olive admin: 사용법: bun src/main/admin.ts status"), 1, "종료 코드 64"],
      [entryExit(1, "olive admin: 자리 목록 모름: 감독이 상태를 읽지 못했다(ledger_unreadable)"), 1, "(ledger_unreadable)"],
      [entryExit(1, `olive admin: ${CANARY}`), 1, "(종료 코드 1)"],
    ];
    for (const [resp, code, text] of rows) {
      const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, resp)]);
      expect([text, r.code]).toEqual([text, code]);
      expect(r.json.body).toContain(text);
      expect(r.stdout + r.stderr).not.toContain(CANARY);
    }
  });
});

describe("결과를 기다린 시간(olive-holds/v2의 checkingSince)", () => {
  test("고정 시계: 분·시간·일, 1분 미만, 시작 시각이 지금보다 늦으면 모름", () => {
    const since = Date.parse("2026-11-27T07:10:00Z");
    const rows: [number, string][] = [
      [0, "1분 미만"],
      [59_999, "1분 미만"],
      [60_000, "1분"],
      [3_599_999, "59분"],
      [3_600_000, "1시간 0분"],
      [2 * 3_600_000 + 30 * 60_000 + 10_000, "2시간 30분"],
      [27 * 3_600_000 + 59 * 60_000, "1일 3시간"],
    ];
    for (const [ms, span] of rows) expect([ms, waitedLine(since, since + ms)]).toEqual([ms, `결과를 기다린 시간: ${span}(2026-11-27 16:10:00 KST부터)`]);
    expect(waitedLine(since, since - 1)).toBe("결과를 기다린 시간: 모름(시작 시각 2026-11-27 16:10:00 KST이 이 컴퓨터 시계의 지금보다 늦다)");
  });

  test("v2 목록: checking 실행에 기다린 시간과 시작 시각(KST), 시계 꼬리말은 한 번, 옛 문구 없음", async () => {
    const R = (n: number) => `3f2a9c41-5b6d-4e7f-8a9b-0c1d2e3f4a5${n}`;
    const since = sinceAgo();
    const runs = [
      v2run({ runId: R(1), state: "checking", next: "abandon_result", stopReceiptId: STOP }, since),
      v2run({ runId: R(2), state: "checking", next: "abandon_result", stopReceiptId: STOP }, since),
      v2run({ runId: R(3), state: "unknown_running", next: "close_unconfirmed" }),
    ];
    const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV2(runs))]);
    expect(r.code).toBe(0);
    const body: string = r.json.body;
    expect(body).toContain(`  결과를 기다린 시간: 2시간 30분(${kst(since)}부터)`);
    expect(body.split("\n").filter((l) => l.includes("결과를 기다린 시간:"))).toHaveLength(2);
    expect(body.split("\n").filter((l) => l === CLOCK_NOTE)).toHaveLength(1);
    expect(body.split("\n").at(-1)).toBe(CLOCK_NOTE);
    expect(body).not.toContain("result_check_alert");
    expect(body).not.toContain(String(since));
    const v = await cli(["--apply", "--verbose"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV2(runs))]);
    expect(v.json.body).toContain(`, 결과 기다림 시작 ${kst(since)}(${since}), 다음 abandon_result`);
    expect(v.json.body).not.toMatch(/닫을 수 있는 시각 [^\n]*결과 기다림 시작[^\n]*다음 close_unconfirmed/);
  });

  test("v2라도 checkingSince가 null이면 옛 문구, 시계 꼬리말 없음", async () => {
    const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV2([v2run({ state: "checking", next: "abandon_result", stopReceiptId: STOP })]))]);
    expect(r.code).toBe(0);
    expect(r.json.body).toContain("result_check_alert(result_wait_overdue)");
    expect(r.json.body).not.toContain("결과를 기다린 시간:");
    expect(r.json.body).not.toContain("시계:");
  });

  test("v1 감독이면 옛 문구 그대로, 시계 꼬리말 없음", async () => {
    const r = await cli(["--apply", "--verbose"], [...supervisor(), rule(HOLDS_EXEC, holdsLine([run({ state: "checking", next: "abandon_result", stopReceiptId: STOP })]))]);
    expect(r.code).toBe(0);
    expect(r.json.body).toContain("머문 시간: 자리 목록에는 결과를 기다린 시간이 없다. 감독 로그의 result_check_alert(result_wait_overdue) 줄의 waitedMs로 본다");
    expect(r.json.body).not.toContain("결과 기다림 시작");
    expect(r.json.body).not.toContain("시계:");
  });

  test("결과 포기 쓰기도 v2의 기다린 시간을 보이고 넘기는 값은 같다", async () => {
    const since = sinceAgo();
    const runs = [v2run({ state: "checking", next: "abandon_result", stopReceiptId: STOP }, since)];
    const r = await cli([RUN, "--apply", "--abandon-result", "no_answer"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV2(runs)), rule(ABANDON_EXEC("no_answer"), releaseLine("abandoned", false, false))]);
    expect(r.code).toBe(0);
    expect(execCalls(r)).toEqual([HOLDS_EXEC, ABANDON_EXEC("no_answer")]);
    expect(r.json.body).toContain(`결과를 기다린 시간: 2시간 30분(${kst(since)}부터)`);
    expect(r.json.body.split("\n").at(-1)).toBe(CLOCK_NOTE);
  });

  test("v2의 checkingSince 빠짐·문자열·0·음수, v1 줄에 checkingSince는 해석하지 않고 1(판 어긋남)", async () => {
    const base = { state: "checking", next: "abandon_result", stopReceiptId: STOP } as const;
    const rows: [string, Resp][] = [
      ["빠짐", holdsLineV2([run(base)])],
      ["문자열", holdsLineV2([v2run(base, "1764227300000")])],
      ["0", holdsLineV2([v2run(base, 0)])],
      ["음수", holdsLineV2([v2run(base, -1)])],
      ["v1 줄에 있음", holdsLine([v2run(base, 1764227300000)])],
    ];
    for (const [name, resp] of rows) {
      const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, resp)]);
      expect([name, r.code]).toEqual([name, 1]);
      expect(r.json.body).toContain("판이 다를 수 있다");
    }
  });
});

describe("--apply 쓰기: 앞 상태를 다시 읽고 맞는 쓰기 하나", () => {
  const closeRules = (resp: Resp, runs = [run({ state: "unknown_running", next: "close_unconfirmed" })], pods?: Resp) => [...supervisor(), ...worker(pods), rule(HOLDS_EXEC, holdsLine(runs)), rule(CLOSE_EXEC(runs[0]!.state), resp)];

  test("--pod-replaced: 소유 사슬로 확인한 새 파드의 이름과 creationTimestamp(초 단위 내림)를 fromState와 함께 넘긴다", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, false)));
    expect(r.code).toBe(0);
    expect(execCalls(r)).toEqual([HOLDS_EXEC, CLOSE_EXEC()]);
    const body: string = r.json.body;
    expect(body.split("\n")).toEqual([
      `자리 풀기: 실행 ${RUN}를 실패로 닫았다`,
      "그 실행의 자리를 놓았다: 예",
      "작업자 자리 사용 가능: 아니오",
      `닫은 실행의 실행기 ID: ${EXECUTOR}(뒤에 확정 멈춤을 쓰면 --executor에 그대로)`,
      "실행기 쪽: 감독 장부의 자리가 풀려도 실행기 저장소에 그 기록이 남아 있으면 실행기가 새 시작을 거절할 수 있다(이 명령은 실행기 저장소를 보지 않는다)",
    ]);
    expect(r.json.next).toBe("homelab olive release --apply로 남은 자리를 본다");
    expectNoSecrets(r);
    // stopping도 같은 길이다(fromState는 읽은 값 그대로).
    const stopping = [run({ state: "stopping", next: "close_unconfirmed" })];
    const s = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, true), stopping));
    expect([s.code, execCalls(s).at(-1)]).toEqual([0, CLOSE_EXEC("stopping")]);
    expect(s.json.next).toBeNull();
  });

  test("밀리초가 붙은 creationTimestamp는 초 단위로 내린다", async () => {
    const pods = list(workerPod({ created: "2026-11-27T07:10:05.987Z" }));
    const r = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, true), undefined, pods));
    expect([r.code, execCalls(r).at(-1)]).toEqual([0, CLOSE_EXEC()]);
  });

  test("접수 영수증이 없는 실행은 D-94 경고를 함께 보인다", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, true), [run({ state: "unknown_running", next: "close_unconfirmed", accepted: false })]));
    expect(r.code).toBe(0);
    expect(r.json.body).toContain("주의: 실행기가 이 실행을 받았다고 알린 적이 없다");
  });

  test("새 파드가 한도 전에 떴거나, 준비 전·내려가는 중·여럿·없음·대조 실패면 쓰지 않는다", async () => {
    const rows: [Resp, number, string][] = [
      [list(workerPod({ created: "2026-11-27T07:09:59Z" })), 1, "새 파드가 닫을 수 있는 시각(2026-11-27 16:10:00 KST) 전에 떴다(2026-11-27 16:09:59 KST)"],
      [list(workerPod({ phase: "Pending" })), 3, "새 파드가 아직 준비되지 않았다(olive-diagnosis/executor)"],
      [list(workerPod({ deleting: true })), 3, "옛 파드가 아직 내려가는 중이다"],
      [list(workerPod(), { ...workerPod(), metadata: { ...workerPod().metadata, name: "executor-5d8f7c9b4-zzzzz" } }), 3, "작업자 파드가 여럿이다"],
      [list(), 1, "작업자 파드가 없다(olive-diagnosis/executor)"],
      [list(workerPod({ rsUid: "99999999-9999-4999-8999-999999999999" })), 1, "그 실행기 Deployment의 것으로 확인되지 않았다"],
    ];
    for (const [pods, code, text] of rows) {
      const r = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, true), undefined, pods));
      expect([text, r.code]).toEqual([text, code]);
      expect(r.json.body).toContain(text);
      expect(writeExec(r)).toEqual([]);
    }
    const early = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, true), undefined, list(workerPod({ created: "2026-11-27T07:09:59Z" }))));
    expect(early.json.next).toBe("2026-11-27 16:10:00 KST 뒤에 작업자 파드를 다시 바꾼 뒤 같은 명령을 다시 실행한다");
  });

  test("닫을 수 있는 시각이 없으면(시작 이력) 파드를 읽지 않고 쓰지 않는다", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], closeRules(releaseLine("closed", true, true), [run({ state: "unknown_running", next: "close_unconfirmed", closableAt: null })]));
    expect(r.code).toBe(1);
    expect(r.json.body).toContain("관리자 닫기로 닫히지 않는다");
    expect(writeExec(r)).toEqual([]);
    expect(workerReads(r)).toEqual([]);
  });

  test("--abandon-result: 종료 영수증 ID는 holds 값 그대로, 사유는 사람이 고른 값, 파드는 읽지 않는다", async () => {
    for (const reason of ["no_answer", "not_known", "unstorable"]) {
      const runs = [run({ state: "checking", next: "abandon_result", stopReceiptId: STOP })];
      const r = await cli([RUN, "--apply", "--abandon-result", reason], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine(runs)), rule(ABANDON_EXEC(reason), releaseLine("abandoned", false, false))]);
      expect([reason, r.code]).toEqual([reason, 0]);
      expect(execCalls(r)).toEqual([HOLDS_EXEC, ABANDON_EXEC(reason)]);
      expect(workerReads(r)).toEqual([]);
      const body: string = r.json.body;
      expect(body).toContain(`자리 풀기: 실행 ${RUN}의 결과를 버렸다(실패로 옮김)`);
      expect(body).toContain("그 실행의 자리를 놓았다: 아니오(실패 확정과 실행기의 정리 영수증 뒤에 놓는다)");
      expect(body).toContain(`(${reason})`);
      expect(body).toContain("경고: 이 실행의 결과를 버린다");
    }
  });

  test("--store-reset: checking·ready_result·확정 가능한 failed_stopped에서 새 파드 근거와 함께 저장소 비움 닫기", async () => {
    for (const [state, next] of [["ready_result", "wait_cleanup"], ["checking", "abandon_result"], ["failed_stopped", "close_store_reset"], ["failed_stopped", "wait_cleanup"]] as const) {
      const runs = [run({ state, next, stopReceiptId: state === "checking" ? STOP : null })];
      const r = await cli([RUN, "--apply", "--store-reset"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine(runs)), rule(STORE_EXEC(state), releaseLine("closed", true, true))]);
      expect([state, next, r.code]).toEqual([state, next, 0]);
      expect(execCalls(r)).toEqual([HOLDS_EXEC, STORE_EXEC(state)]);
      expect(r.json.body).toContain("경고: 그 실행기 저장소를 비우고 작업자 파드를 새로 띄운 뒤에만 쓴다");
    }
  });

  test("점유 관측 풀기: --observation의 관측을 holds에서 찾아 그 세대·번호 그대로, 관측 시각 뒤에 뜬 파드로", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced", "--observation", "4"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine([], [hold()])), rule(HOLD_EXEC, releaseLine("hold_released", true, true))]);
    expect(r.code).toBe(0);
    expect(execCalls(r)).toEqual([HOLDS_EXEC, HOLD_EXEC]);
    expect(r.json.body).toContain(`자리 풀기: 점유 관측 4(실행 ${RUN})을 풀었다`);
    const late = await cli([RUN, "--apply", "--pod-replaced", "--observation", "4"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine([], [hold({ heldAt: CREATED_MS + 1000 })])), rule(HOLD_EXEC, releaseLine("hold_released", true, true))]);
    expect(late.code).toBe(1);
    expect(late.json.body).toContain("새 파드가 관측을 적은 시각(2026-11-27 16:10:06 KST) 전에 떴다");
    expect(writeExec(late)).toEqual([]);
  });
});

describe("확인 플래그와 앞 상태 대조: 맞지 않으면 64, 쓰기 없음", () => {
  // [holds의 줄, 준 플래그, 안내에 들어갈 글]
  const rows: [ReturnType<typeof run> | null, ReturnType<typeof hold>[], string[], string][] = [
    [run({ state: "checking", next: "abandon_result", stopReceiptId: STOP }), [], ["--pod-replaced"], "--abandon-result <no_answer|not_known|unstorable>"],
    [run({ state: "unknown_running", next: "close_unconfirmed" }), [], ["--abandon-result", "no_answer"], "--pod-replaced"],
    [run({ state: "unknown_running", next: "close_unconfirmed" }), [], ["--store-reset"], "--pod-replaced"],
    [run({ state: "cleanup_pending", next: "wait_cleanup" }), [], ["--store-reset"], "다음: 기다린다"],
    [run({ state: "failed_stopped", next: "none" }), [], ["--store-reset"], "실패 시각이 없는 옛 줄"],
    [run({ state: "running", next: "none" }), [], ["--pod-replaced"], "진행 중"],
    [run({ state: "unknown_running", next: "close_unconfirmed", kind: "session" }), [], ["--pod-replaced"], "세션 실행"],
    [run({ state: "checking", next: "abandon_result", stopReceiptId: STOP }), [], [], "확인 플래그가 없다"],
    [null, [hold()], ["--pod-replaced"], "--observation 4"],
    [null, [hold()], ["--pod-replaced", "--observation", "5"], "점유 관측 5이 없다"],
  ];
  test("표의 각 줄", async () => {
    for (const [line, holds, flags, text] of rows) {
      const r = await cli([RUN, "--apply", ...flags], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine(line ? [line] : [], holds))]);
      expect([flags.join(" "), text, r.code]).toEqual([flags.join(" "), text, 64]);
      expect(r.json.body).toContain(text);
      expect(execCalls(r)).toEqual([HOLDS_EXEC]);
      expect(workerReads(r)).toEqual([]);
      expect(r.json.next).toBe("homelab olive release --apply");
    }
  });

  test("목록에 없는 실행은 1(잘린 목록이면 그 말을 한다)", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), rule(HOLDS_EXEC, holdsLine([]))]);
    expect([r.code, r.json.body]).toEqual([1, "자리 풀기: 쓰지 않았다. 그 실행은 지금 자리를 쥐고 있지 않다"]);
    const t = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), rule(HOLDS_EXEC, holdsLine([], [], false, true))]);
    expect(t.json.body).toContain("목록이 잘려 빠졌을 수 있다");
  });
});

describe("쓰기 진입점의 종료 코드 옮기기", () => {
  const refusedLine = (word: string) => entryExit(1, `olive admin: 감독이 요청을 거절했다(${word})`);
  const unknownLine = (head: string, word: string, code = 1) => entryExit(code, `olive admin: 자리 풀기 모름: ${head}(${word})`);
  const REREAD = "다시 쓰기 전에 homelab olive release --apply로 자리를 다시 읽는다";
  // [진입점의 결과, CLI 종료 코드, 머리 줄, 다음 행동]
  const rows: [string, Resp, number, string, string | null][] = [
    ["장부 거절 pod_started_too_early", refusedLine("ledger_refused:pod_started_too_early"), 1, "자리 풀기 거절(ledger_refused:pod_started_too_early): 새 파드가 닫을 수 있는 시각 전에 떴다. 적힌 것 없음, 자리는 그대로", "그 시각 뒤에 작업자 파드를 한 번 더 바꾼 뒤 같은 명령을 다시 실행한다"],
    ["장부 거절 start_may_launch", refusedLine("ledger_refused:start_may_launch"), 1, "자리 풀기 거절(ledger_refused:start_may_launch): 아직 시작이 새로 뜰 수 있는 때이거나, 시작 이력 때문에 닫을 수 없다. 적힌 것 없음, 자리는 그대로", "2026-11-27 16:10:00 KST 뒤에 작업자 파드를 다시 바꾼 뒤 같은 명령을 다시 실행한다"],
    ["장부 거절 목록 밖 쉬운 말", refusedLine("ledger_refused:slot_busy"), 1, "자리 풀기 거절(ledger_refused:slot_busy): 장부가 거절했다. 적힌 것 없음, 자리는 그대로", "원인을 고친 뒤 같은 명령을 다시 실행한다"],
    ["state_changed", refusedLine("state_changed"), 1, "자리 풀기 거절(state_changed): 앞 상태가 바뀌었다. 적힌 것 없음", "homelab olive release --apply로 다시 읽고 절차를 다시 고른다"],
    ["pod_started_later", refusedLine("pod_started_later"), 1, "자리 풀기 거절(pod_started_later): 넘긴 파드 시각이 감독 시계보다 늦다(시계가 어긋났을 수 있다). 적힌 것 없음", "원인을 고친 뒤 같은 명령을 다시 실행한다"],
    ["write_unknown:closed", unknownLine("장부에 적혔는지 모른다", "write_unknown:closed"), 1, "자리 풀기: 결과 모름. 장부에 적혔는지 모른다(write_unknown:closed). 장부에 적혔을 수 있다", REREAD],
    ["write_unknown", unknownLine("장부에 적혔는지 모른다", "write_unknown"), 1, "자리 풀기: 결과 모름. 장부에 적혔는지 모른다(write_unknown). 장부에 적혔을 수 있다", REREAD],
    ["restore_not_done", unknownLine("감독이 복원을 마치지 않았다", "restore_not_done", 3), 3, "자리 풀기: 쓰지 않았다. 감독이 복원을 마치지 않았다(restore_not_done)", "감독이 복원을 마친 뒤 같은 명령을 다시 실행한다"],
    ["no_socket", unknownLine("감독에 닿지 못했다", "no_socket"), 1, "자리 풀기: 쓰지 않았다. 감독에 닿지 못했다(no_socket)", "homelab olive status --apply로 감독을 확인한다"],
    ["ledger_unreadable", unknownLine("감독이 상태를 읽지 못했다", "ledger_unreadable"), 1, "자리 풀기: 쓰지 않았다. 감독이 쓰기 전에 멈췄다(ledger_unreadable)", "원인을 고친 뒤 같은 명령을 다시 실행한다"],
    ["진입점 64", entryExit(64, "olive admin: 사용법: bun src/main/admin.ts status"), 1, "자리 풀기: 쓰지 않았다. 감독 진입점이 요청을 받지 않았다(종료 코드 64, CLI와 감독 이미지의 판이 다를 수 있다)", "감독 이미지가 자리 풀기를 아는 판인지 확인한다"],
    ["모르는 장부 거절 이름", refusedLine("ledger_refused:made_up_refusal"), 1, "자리 풀기: 결과 모름. 감독 진입점이 종료 코드 1로 끝났다. 장부에 적혔을 수 있다", REREAD],
    ["모르는 write_unknown 까닭", unknownLine("장부에 적혔는지 모른다", "write_unknown:other"), 1, "자리 풀기: 결과 모름. 감독 진입점이 종료 코드 1로 끝났다. 장부에 적혔을 수 있다", REREAD],
    ["사유 꼴이 다름", entryExit(1, `olive admin: ${CANARY}`), 1, "자리 풀기: 결과 모름. 감독 진입점이 종료 코드 1로 끝났다. 장부에 적혔을 수 있다", REREAD],
    ["다른 실행의 답", releaseLine("closed", true, true, "00000000-0000-4000-8000-000000000000"), 1, "자리 풀기: 결과 모름. 실행했지만 감독의 답을 확인하지 못했다. 장부에 적혔을 수 있다", REREAD],
    ["모르는 판의 답", { stdout: `${JSON.stringify({ schema: "olive-release/v2", outcome: "closed", runId: RUN, released: true, slotFree: true })}\n` }, 1, "자리 풀기: 결과 모름. 실행했지만 감독의 답을 확인하지 못했다. 장부에 적혔을 수 있다", REREAD],
    ["kubectl 실패(원격 코드 없음)", { code: 1, stderr: `Error from server (Forbidden): ${CANARY}\n` }, 1, "자리 풀기: 결과 모름. 실행했지만 감독의 답을 확인하지 못했다. 장부에 적혔을 수 있다", REREAD],
  ];
  // 줄마다 CLI 하위 프로세스 하나와 가짜 kubectl 여러 번이라, 한 시험에 모으면 느린 러너에서 기본 한도(5초)를 넘는다. 줄마다 나눈다.
  test.each(rows)("표의 줄 %s: 종료 코드·머리 줄·다음 행동, 쓰기 exec는 한 번, 원문 없음", async (name, resp, code, head, next) => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine([run({ state: "unknown_running", next: "close_unconfirmed" })])), rule(CLOSE_EXEC(), resp)]);
    expect([name, r.code]).toEqual([name, code]);
    expect([name, r.json.body.split("\n")[0]]).toEqual([name, head]);
    expect([name, r.json.next]).toEqual([name, next]);
    expect(writeExec(r)).toEqual([CLOSE_EXEC()]);
    expect(r.stdout + r.stderr).not.toContain(CANARY);  });

  test("결과 포기의 outcome_unknown·report_pending은 기다림과 저장소 비움 닫기를 안내한다", async () => {
    const runs = [run({ state: "checking", next: "abandon_result", stopReceiptId: STOP })];
    for (const [name, next] of [["outcome_unknown", "--store-reset"], ["report_pending", "결과 검사가 그 보고를 판정하기를 기다린 뒤"]] as const) {
      const r = await cli([RUN, "--apply", "--abandon-result", "no_answer"], [...supervisor(), rule(HOLDS_EXEC, holdsLine(runs)), rule(ABANDON_EXEC("no_answer"), refusedLine(`ledger_refused:${name}`))]);
      expect([name, r.code]).toEqual([name, 1]);
      expect(r.json.body).toContain(`(ledger_refused:${name})`);
      expect(r.json.next).toContain(next);
    }
  });

  test("결과 포기의 답이 slotFree true면(포기한 실행은 자리를 쥔다) 적혔는지 모름으로 본다", async () => {
    const runs = [run({ state: "checking", next: "abandon_result", stopReceiptId: STOP })];
    const r = await cli([RUN, "--apply", "--abandon-result", "no_answer"], [...supervisor(), rule(HOLDS_EXEC, holdsLine(runs)), rule(ABANDON_EXEC("no_answer"), releaseLine("abandoned", false, true))]);
    expect(r.code).toBe(1);
    expect(r.json.body).toContain("결과 모름");
  });

  test("쓰기의 kubectl 시간 초과는 결과 모름이다", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine([run({ state: "unknown_running", next: "close_unconfirmed" })])), rule(CLOSE_EXEC(), { sleepMs: 5_000 })]);
    expect(r.code).toBe(1);
    expect(r.json.body).toContain("결과 모름");
    expect(r.json.next).toBe(REREAD);
  }, 20_000);
});

// 감독 판 v3(장부 판 10): 실행 줄에 lastReportedAt이 더 있다.
const v3run = (o: Run, lastReportedAt: unknown = null, checkingSince: unknown = null) => ({ ...v2run(o, checkingSince), lastReportedAt });
const holdsLineV3 = (runs: unknown[], slotHolds: unknown[] = [], slotFree = false, truncated = false): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-holds/v3", slotFree, runs, slotHolds, truncated })}\n` });
const REPORT_NOTE = "시계: 마지막 보고는 감독 시계의 시각이고 몇 분 전인지는 이 컴퓨터 시계의 지금으로 쟀다. 두 시계가 다르면 그만큼 어긋난다";
const REPORTED_WHY = "그 실행기가 파드를 바꾼 뒤에도 그 실행을 돌고 있다고 알렸다";

describe("마지막 보고(olive-holds/v3의 lastReportedAt)", () => {
  test("v3 목록: 마지막 보고를 몇 분 전과 KST로, 절차에 그 시각 뒤를 더하고, 시계 꼬리말은 한 번", async () => {
    const R = (n: number) => `3f2a9c41-5b6d-4e7f-8a9b-0c1d2e3f4a5${n}`;
    const last = sinceAgo();
    const runs = [
      v3run({ runId: R(1), state: "unknown_running", next: "close_unconfirmed" }, last),
      v3run({ runId: R(2), state: "running", next: "none" }, last),
      v3run({ runId: R(3), state: "unknown_running", next: "close_unconfirmed" }, null),
    ];
    const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV3(runs))]);
    expect(r.code).toBe(0);
    const body: string = r.json.body;
    expect(body.split("\n").filter((l) => l === `  마지막 보고(실행기가 이 실행을 아직 돌고 있다고 알림): 2시간 30분 전(${kst(last)})`)).toHaveLength(2);
    expect(body).toContain(`절차 2) 새 파드는 2026-11-27 16:10:00 KST 뒤, 그리고 마지막 보고(${kst(last)}) 뒤에 떠야 한다`);
    expect(body).toContain("절차 2) 새 파드는 2026-11-27 16:10:00 KST 뒤에 떠야 한다");
    expect(body.split("\n").filter((l) => l === REPORT_NOTE)).toHaveLength(1);
    expect(body.split("\n").at(-1)).toBe(REPORT_NOTE);
    expect(body).not.toContain(String(last));
    const v = await cli(["--apply", "--verbose"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV3(runs))]);
    expect(v.json.body).toContain(`, 마지막 보고 ${kst(last)}(${last}), 다음 close_unconfirmed`);
  });

  test("v3에 결과 기다림과 마지막 보고가 함께 있으면 꼬리말 둘이 한 번씩", async () => {
    const since = sinceAgo();
    const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV3([v3run({ state: "checking", next: "abandon_result", stopReceiptId: STOP }, since, since)]))]);
    expect(r.code).toBe(0);
    const lines: string[] = r.json.body.split("\n");
    expect(lines.filter((l) => l === CLOCK_NOTE)).toHaveLength(1);
    expect(lines.filter((l) => l === REPORT_NOTE)).toHaveLength(1);
  });

  test("마지막 보고가 이 컴퓨터 시계의 지금보다 늦으면 몇 분 전을 지어내지 않는다", async () => {
    const future = Date.now() + 3_600_000;
    const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, holdsLineV3([v3run({ state: "unknown_running", next: "close_unconfirmed" }, future)]))]);
    expect(r.json.body).toContain(`마지막 보고(실행기가 이 실행을 아직 돌고 있다고 알림): 모름(${kst(future)}이 이 컴퓨터 시계의 지금보다 늦다)`);
  });

  test("v3 줄의 lastReportedAt 빠짐·문자열·0, v2 줄에 lastReportedAt은 해석하지 않고 1(판 어긋남)", async () => {
    const base = { state: "unknown_running", next: "close_unconfirmed" } as const;
    const rows: [string, Resp][] = [
      ["빠짐", holdsLineV3([v2run(base)])],
      ["문자열", holdsLineV3([v3run(base, "1764227300000")])],
      ["0", holdsLineV3([v3run(base, 0)])],
      ["v2 줄에 있음", holdsLineV2([v3run(base, 1764227300000)])],
    ];
    for (const [name, resp] of rows) {
      const r = await cli(["--apply"], [...supervisor(), rule(HOLDS_EXEC, resp)]);
      expect([name, r.code]).toEqual([name, 1]);
      expect(r.json.body).toContain("판이 다를 수 있다");
    }
  });

  test("날짜로 바꿀 수 없는 큰 시각은 값과 표시 범위 밖을 보이고 다른 줄을 막지 않는다", async () => {
    const huge = Number.MAX_SAFE_INTEGER;
    expect(reportedLine(huge, Date.now())).toBe(`마지막 보고(실행기가 이 실행을 아직 돌고 있다고 알림): 모름(${huge}(시각 표시 범위 밖)이 이 컴퓨터 시계의 지금보다 늦다)`);
    const R = (n: number) => `3f2a9c41-5b6d-4e7f-8a9b-0c1d2e3f4a5${n}`;
    const runs = [v3run({ runId: R(1), state: "unknown_running", next: "close_unconfirmed" }, huge), v3run({ runId: R(2), state: "unknown_running", next: "close_unconfirmed" }, null)];
    for (const verbose of [[], ["--verbose"]]) {
      const r = await cli(["--apply", ...verbose], [...supervisor(), rule(HOLDS_EXEC, holdsLineV3(runs))]);
      expect([verbose.join(""), r.code]).toEqual([verbose.join(""), 0]);
      expect(r.json.body).toContain(`${huge}(시각 표시 범위 밖)`);
      expect(r.json.body).toContain(`실행 ${R(2)}(diagnosis 실행기): 끝났는지 모름(unknown_running)`);
    }
  });
});

describe("관리자 닫기의 사전 확인: 새 파드는 마지막 보고 뒤에 떠야 한다", () => {
  const closeV3 = (last: number | null, resp: Resp = releaseLine("closed", true, true)) => [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLineV3([v3run({ state: "unknown_running", next: "close_unconfirmed" }, last)])), rule(CLOSE_EXEC(), resp)];

  test("파드 시각 = 마지막 보고, < 마지막 보고면 쓰지 않고 1, 그 시각 뒤에 파드를 다시 바꾸라고 한다", async () => {
    for (const last of [CREATED_MS, CREATED_MS + 1]) {
      const r = await cli([RUN, "--apply", "--pod-replaced"], closeV3(last));
      expect([last, r.code]).toEqual([last, 1]);
      expect(writeExec(r)).toEqual([]);
      const body: string = r.json.body;
      expect(body.split("\n")[0]).toBe(`자리 풀기: 쓰지 않았다. ${REPORTED_WHY}(마지막 보고 ${kst(last)}, 새 파드 ${kst(CREATED_MS)})`);
      expect(body).toContain("새 파드도 계속 알리면: 그 실행기 저장소를 비우고 새 저장소 ID로 작업자 파드를 새로 띄운 뒤 다시 실행한다");
      expect(body).toContain(`닫은 뒤 작업자 파드만 한 번 더 바꾸고(저장소는 다시 비우지 않는다) homelab olive release ${RUN} --waive-finalize store_reset --executor ${EXECUTOR} --apply로 확정 재전송을 멈춘다`);
      expect(r.json.next).toBe(`${kst(last)} 뒤에 작업자 파드를 한 번 더 바꾼 뒤 같은 명령을 다시 실행한다`);
    }
  });

  test("파드 시각 > 마지막 보고, 보고 없음(null), v2 감독이면 그대로 쓴다", async () => {
    for (const last of [CREATED_MS - 1, null]) {
      const r = await cli([RUN, "--apply", "--pod-replaced"], closeV3(last));
      expect([last, r.code]).toEqual([last, 0]);
      expect(writeExec(r)).toEqual([CLOSE_EXEC()]);
    }
    const v2 = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLineV2([v2run({ state: "unknown_running", next: "close_unconfirmed" })])), rule(CLOSE_EXEC(), releaseLine("closed", true, true))]);
    expect([v2.code, writeExec(v2)]).toEqual([0, [CLOSE_EXEC()]]);
  });

  test("감독이 reported_after_pod로 거절해도 같은 글, 적힌 것 없음", async () => {
    const r = await cli([RUN, "--apply", "--pod-replaced"], closeV3(CREATED_MS - 1, entryExit(1, "olive admin: 감독이 요청을 거절했다(ledger_refused:reported_after_pod)")));
    expect(r.code).toBe(1);
    expect(writeExec(r)).toEqual([CLOSE_EXEC()]);
    const body: string = r.json.body;
    expect(body.split("\n")[0]).toBe(`자리 풀기 거절(ledger_refused:reported_after_pod): ${REPORTED_WHY}. 적힌 것 없음, 자리는 그대로`);
    expect(body).toContain("새 파드도 계속 알리면: 그 실행기 저장소를 비우고 새 저장소 ID로 작업자 파드를 새로 띄운 뒤 다시 실행한다");
    expect(r.json.next).toBe("homelab olive release --apply로 마지막 보고 시각을 다시 읽고, 그 뒤에 작업자 파드를 한 번 더 바꾼 뒤 같은 명령을 다시 실행한다");
  });

  test("파드 < 닫을 수 있는 시각 < 마지막 보고면 두 조건과 저장소 비움 절차를 함께 보이고 쓰지 않는다", async () => {
    const closable = CREATED_MS + 1_000;
    const last = CREATED_MS + 9_000;
    const runs = [v3run({ state: "unknown_running", next: "close_unconfirmed", closableAt: closable }, last)];
    const r = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLineV3(runs)), rule(CLOSE_EXEC(), releaseLine("closed", true, true))]);
    expect(r.code).toBe(1);
    expect(writeExec(r)).toEqual([]);
    const body: string = r.json.body;
    expect(body.split("\n")[0]).toBe(`자리 풀기: 쓰지 않았다. 새 파드가 닫을 수 있는 시각(${kst(closable)}) 전에 떴고, 마지막 보고(${kst(last)}) 뒤에 뜨지도 않았다(${kst(CREATED_MS)})`);
    expect(body).toContain("새 파드도 계속 알리면: 그 실행기 저장소를 비우고 새 저장소 ID로 작업자 파드를 새로 띄운 뒤 다시 실행한다");
    expect(r.json.next).toBe(`닫을 수 있는 시각(${kst(closable)}) 이후이고 마지막 보고(${kst(last)})보다 늦게 뜬 파드로 한 번 더 바꾼 뒤 같은 명령을 다시 실행한다`);
  });
});

describe("--waive-finalize store_reset: 관리자가 닫은 실행의 확정 멈춤", () => {
  const WAIVE_EXEC = [...ENTRY, "waive-finalize", EXECUTOR, RUN, "store_reset", W_POD, String(CREATED_MS)];
  const WAIVE = [RUN, "--waive-finalize", "store_reset", "--executor", EXECUTOR];
  const IRREVERSIBLE = "경고: 확정 멈춤은 되돌릴 수 없다";
  const SAME = `${W_POD}@${CREATED_MS}`;
  const RETRY = `처음 보낸 파드 근거를 붙인 같은 명령(homelab olive release ${RUN} --waive-finalize store_reset --executor ${EXECUTOR} --same-pod ${SAME} --apply)을 다시 실행해 waived(이번에 멈춤)나 ledger_refused:waiver_exists(이미 멈춤)를 확인한다`;
  const waiveRules = (resp: Resp, holds: Resp = holdsLineV3([]), pods?: Resp) => [...supervisor(), ...worker(pods), rule(HOLDS_EXEC, holds), rule(WAIVE_EXEC, resp)];

  test("plan: exec하지 않고 작업자 파드도 읽지 않으며, 되돌릴 수 없다는 경고와 저장소 비움 전제를 보인다", async () => {
    const r = await cli(WAIVE, waiveRules(releaseLine("waived", false, true)));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(execCalls(r)).toEqual([]);
    expect(workerReads(r)).toEqual([]);
    const body: string = r.json.body;
    expect(body.split("\n")[0]).toBe(`확정 멈춤: --apply로 자리 목록을 다시 읽은 뒤 실행 ${RUN}에 확정을 다시 보내지 않게 한다. 대상 파드 ${POD}`);
    expect(body).toContain(IRREVERSIBLE);
    expect(body).toContain("장부와 이 명령은 저장소를 정말 비웠는지 확인하지 못한다");
    expect(body).toContain("diagnosis 실행기(olive-diagnosis/executor)");
    expect(r.json.next).toBe(`homelab olive release ${WAIVE.join(" ")} --apply`);
  });

  test("적용: 자리 목록을 다시 읽고 그 실행기의 새 파드 이름·시각으로 waive-finalize, 결과 waived", async () => {
    const r = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true)));
    expect(r.code).toBe(0);
    expect(execCalls(r)).toEqual([HOLDS_EXEC, WAIVE_EXEC]);
    const lines: string[] = r.json.body.split("\n");
    expect(lines[0]).toBe(`확정 멈춤: 실행 ${RUN}에 확정을 다시 보내지 않는다(자리는 바뀌지 않는다)`);
    expect(lines).toContain("자리 목록에 그 실행이 없다(닫힌 실행은 목록에 나오지 않는다). 관리자가 닫은 실행인지는 감독이 장부로 판정한다");
    expect(lines).toContain("작업자 자리 사용 가능: 예");
    expect(lines.some((l) => l.startsWith(IRREVERSIBLE))).toBe(true);
    expect(r.json.next).toBeNull();
    expectNoSecrets(r);
  });

  const RECHECK = "실행 ID가 맞는지와 그 실행의 지금 상태를 homelab olive release --apply로 다시 확인한다";
  test("자리 목록의 실행 줄에 그 실행이 있으면 쓰지 않고 64, 파드도 읽지 않고 다른 쓰기 명령을 내지 않는다", async () => {
    for (const line of [v3run({ state: "unknown_running", next: "close_unconfirmed" }), v3run({ state: "checking", next: "abandon_result", stopReceiptId: STOP })]) {
      const r = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true), holdsLineV3([line])));
      expect([line.state, r.code]).toEqual([line.state, 64]);
      expect(execCalls(r)).toEqual([HOLDS_EXEC]);
      expect(workerReads(r)).toEqual([]);
      const body: string = r.json.body;
      expect(body.split("\n")[0]).toBe(`확정 멈춤: 쓰지 않았다. 그 실행 ID가 자리 목록의 실행 줄에 있다(지금 상태 ${line.state}). 확정 멈춤은 관리자가 닫아 자리 목록에서 빠진 실행에만 쓴다`);
      for (const flag of ["--pod-replaced", "--abandon-result", "--store-reset", "--observation"]) expect([line.state, body.includes(flag)]).toEqual([line.state, false]);
      expect(r.json.next).toBe(RECHECK);
    }
  });

  test("점유 관측에만 그 실행 ID가 있어도 쓰지 않고 64, 어느 쪽에서 보았는지 알리고 파드 읽기·쓰기는 0회", async () => {
    const r = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true), holdsLineV3([], [{ ...hold(), why: "ended_in_ledger" }])));
    expect(r.code).toBe(64);
    expect(execCalls(r)).toEqual([HOLDS_EXEC]);
    expect(workerReads(r)).toEqual([]);
    expect(r.json.body.split("\n")[0]).toBe("확정 멈춤: 쓰지 않았다. 그 실행 ID가 자리 목록의 점유 관측 4에 있다. 확정 멈춤은 관리자가 닫아 자리 목록에서 빠진 실행에만 쓴다");
    expect(r.json.body).not.toContain("--observation");
    expect(r.json.next).toBe(RECHECK);
    const both = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true), holdsLineV3([v3run({ state: "unknown_running", next: "close_unconfirmed" })], [hold(), hold({ observation: 5 })])));
    expect([both.code, workerReads(both), writeExec(both)]).toEqual([64, [], []]);
    expect(both.json.body.split("\n")[0]).toContain("자리 목록의 실행 줄과 점유 관측 4, 5에 있다");
  });

  test("목록이 잘렸으면 그 말을 하고 감독 판정에 맡긴다(v2 감독도 같은 길)", async () => {
    const r = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, null), holdsLineV2([], [], false)));
    expect(r.code).toBe(0);
    const t = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, null), holdsLineV3([], [], false, true)));
    expect(t.code).toBe(0);
    expect(t.json.body).toContain("목록이 잘려 있어 그 실행이 빠졌을 수 있고");
    expect(t.json.body).toContain("작업자 자리 사용 가능: 모름");
  });

  test("작업자 파드가 없거나 준비 전이면 쓰지 않는다", async () => {
    const none = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true), holdsLineV3([]), list()));
    expect([none.code, writeExec(none)]).toEqual([1, []]);
    expect(none.json.body).toContain("작업자 파드가 없다(olive-diagnosis/executor)");
    const pending = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true), holdsLineV3([]), list(workerPod({ phase: "Pending" }))));
    expect([pending.code, writeExec(pending)]).toEqual([3, []]);
  });

  const refusedLine = (word: string) => entryExit(1, `olive admin: 감독이 요청을 거절했다(${word})`);
  // [이름, 진입점 결과, 종료 코드, 머리 줄, 다음 행동]
  const rows: [string, Resp, number, string, string][] = [
    ["waiver_exists", refusedLine("ledger_refused:waiver_exists"), 1, "확정 멈춤 거절(ledger_refused:waiver_exists): 그 실행은 이미 확정을 멈췄다. 이번에 적은 것 없음", "할 일 없음(감독은 그 실행에 확정을 다시 보내지 않는다)"],
    ["finalize_not_due", refusedLine("ledger_refused:finalize_not_due"), 1, "확정 멈춤 거절(ledger_refused:finalize_not_due): 감독이 그 실행에 확정을 보내고 있지 않아 멈출 것이 없다. 이번에 적은 것 없음", "할 일 없음. 멈춤 근거가 적혔다는 뜻은 아니다(이미 정리됐거나, 저장소 비움으로 닫혔거나, 실행기가 받은 적 없는 실행일 수 있다)"],
    ["not_operator_closed", refusedLine("ledger_refused:not_operator_closed"), 1, "확정 멈춤 거절(ledger_refused:not_operator_closed): 관리자가 파드 교체로 닫은 실행이 아니다. 이번에 적은 것 없음", "homelab olive release --apply로 그 실행이 아직 자리를 쥐는지 보고, 쥐고 있으면 먼저 닫는다"],
    ["pod_started_too_early", refusedLine("ledger_refused:pod_started_too_early"), 1, "확정 멈춤 거절(ledger_refused:pod_started_too_early): 새 파드가 그 실행을 닫은 시각 전에 떴다. 이번에 적은 것 없음", "그 실행을 닫은 뒤에 작업자 파드만 한 번 더 바꾼 뒤 같은 명령을 다시 실행한다(저장소는 다시 비우지 않는다)"],
    ["reference_mismatch", refusedLine("ledger_refused:reference_mismatch"), 1, "확정 멈춤 거절(ledger_refused:reference_mismatch): 그 실행의 실행기가 아니다(감독이 장부의 실행기와 대조함). 이번에 적은 것 없음", "그 실행을 닫을 때 보인 실행기로 다시 실행한다"],
    ["transition_denied", refusedLine("ledger_refused:transition_denied"), 1, "확정 멈춤 거절(ledger_refused:transition_denied): 장부가 판 10 전이라 확정 멈춤을 받지 않는다. 이번에 적은 것 없음", "감독 이미지가 장부 판 10을 담은 판인지 확인한다"],
    ["write_unknown:closed", entryExit(1, "olive admin: 자리 풀기 모름: 장부에 적혔는지 모른다(write_unknown:closed)"), 1, "확정 멈춤: 결과 모름. 장부에 적혔는지 모른다(write_unknown:closed). 적혔을 수 있고, 자리 목록으로는 확인할 수 없다", RETRY],
    ["답 대조 실패", releaseLine("waived", true, true), 1, "확정 멈춤: 결과 모름. 실행했지만 감독의 답을 확인하지 못했다. 적혔을 수 있고, 자리 목록으로는 확인할 수 없다", RETRY],
    ["판 9 감독(진입점 64)", entryExit(64, "olive admin: 사용법: bun src/main/admin.ts status | holds"), 1, "확정 멈춤: 쓰지 않았다. 감독이 확정 멈춤을 모른다(종료 코드 64, 장부 판 10 전 감독 이미지일 수 있다)", "감독 이미지가 장부 판 10을 담은 판인지 확인한다"],
  ];
  test.each(rows)("결과 %s: 종료 코드·머리 줄·다음 행동", async (name, resp, code, head, next) => {
    const r = await cli([...WAIVE, "--apply"], waiveRules(resp));
    expect([name, r.code]).toEqual([name, code]);
    expect([name, r.json.body.split("\n")[0]]).toEqual([name, head]);
    expect([name, r.json.next]).toEqual([name, next]);
    expect(writeExec(r)).toEqual([WAIVE_EXEC]);
  });

  test("--executor: 맞는 ID는 waived, 다른 ID는 그 값 그대로 보내고 감독의 reference_mismatch 글, 대상 목록에 없는 ID는 1", async () => {
    const ok = await cli([...WAIVE, "--apply"], waiveRules(releaseLine("waived", false, true)));
    expect([ok.code, writeExec(ok)]).toEqual([0, [WAIVE_EXEC]]);
    const OTHER = "executor/diagnosis/diagnosis/store-9z9z9z";
    const otherExec = [...ENTRY, "waive-finalize", OTHER, RUN, "store_reset", W_POD, String(CREATED_MS)];
    const other = await cli([RUN, "--waive-finalize", "store_reset", "--executor", OTHER, "--apply"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLineV3([])), rule(otherExec, refusedLine("ledger_refused:reference_mismatch"))]);
    expect([other.code, writeExec(other)]).toEqual([1, [otherExec]]);
    expect(other.json.body.split("\n")[0]).toBe("확정 멈춤 거절(ledger_refused:reference_mismatch): 그 실행의 실행기가 아니다(감독이 장부의 실행기와 대조함). 이번에 적은 것 없음");
    expect(other.json.next).toBe("그 실행을 닫을 때 보인 실행기로 다시 실행한다");
    for (const missing of ["executor/diagnosis/nope/store-1a2b3c", "executor/session/diagnosis/store-1a2b3c", "executor/reader/diagnosis/store-1a2b3c"]) {
      const r = await cli([RUN, "--waive-finalize", "store_reset", "--executor", missing, "--apply"], waiveRules(releaseLine("waived", false, true)));
      expect([missing, r.code, writeExec(r), workerReads(r)]).toEqual([missing, 1, [], []]);
      expect(r.json.body).toContain("이 CLI의 대상 목록에서 그 실행기를 찾지 못했다");
    }
  });

  test("pod_started_too_early: 저장소를 이미 비운 경로와 비우지 않은 경로를 갈라 보인다", async () => {
    const r = await cli([...WAIVE, "--apply"], waiveRules(refusedLine("ledger_refused:pod_started_too_early")));
    const body: string = r.json.body;
    expect(body).toContain("저장소를 비운 뒤 그 파드로 실행을 닫았으면(마지막 보고가 이어져 저장소 비움으로 넘어간 경우) 그 파드는 닫기 전에 떴다. 저장소는 다시 비우지 않고 작업자 파드만 한 번 더 바꾼다");
    expect(body).toContain("닫은 뒤에 아직 저장소를 비우지 않았으면: 그 실행기 저장소를 비우고 새 저장소 ID로 작업자 파드를 띄운 뒤 다시 실행한다");
    expect(body).not.toContain("저장소를 비우고 작업자 파드를 한 번 더");
  });

  test("결과 모름: 보낸 파드 이름·시각을 보이고, --same-pod로 다시 부르면 그 파드일 때만 같은 근거로 보낸다", async () => {
    const unknown = await cli([...WAIVE, "--apply"], waiveRules(entryExit(1, "olive admin: 자리 풀기 모름: 장부에 적혔는지 모른다(write_unknown:closed)")));
    expect(unknown.json.body).toContain(`보낸 근거: 작업자 파드 ${W_POD}, 뜬 시각 ${kst(CREATED_MS)}(${CREATED_MS})`);
    expect(unknown.json.next).toBe(RETRY);
    const same = await cli([...WAIVE, "--same-pod", SAME, "--apply"], waiveRules(refusedLine("ledger_refused:waiver_exists")));
    expect([same.code, writeExec(same)]).toEqual([1, [WAIVE_EXEC]]);
    expect(same.json.body.split("\n")[0]).toBe("확정 멈춤 거절(ledger_refused:waiver_exists): 그 실행은 이미 확정을 멈췄다. 이번에 적은 것 없음");
    const ok = await cli([...WAIVE, "--same-pod", SAME, "--apply"], waiveRules(releaseLine("waived", false, true)));
    expect([ok.code, writeExec(ok)]).toEqual([0, [WAIVE_EXEC]]);
  });

  test("--same-pod의 파드와 지금 파드가 다르면(이름이나 시각) 쓰지 않고 새 근거 확인을 요구한다", async () => {
    for (const sent of [`executor-5d8f7c9b4-zzzzz@${CREATED_MS}`, `${W_POD}@${CREATED_MS - 1000}`]) {
      const r = await cli([...WAIVE, "--same-pod", sent, "--apply"], waiveRules(releaseLine("waived", false, true)));
      expect([sent, r.code, writeExec(r)]).toEqual([sent, 1, []]);
      const [name, ms] = sent.split("@") as [string, string];
      expect(r.json.body.split("\n")[0]).toBe(`확정 멈춤: 쓰지 않았다. 지금 작업자 파드(${W_POD}, ${kst(CREATED_MS)})가 처음 보낸 파드(${name}, ${kst(Number(ms))})와 다르다`);
      expect(r.json.next).toBe(`처음 요청이 적혔는지 모른다. 지금 파드가 그 실행을 닫은 뒤 저장소를 비우고 띄운 파드인지 확인한 뒤 --same-pod 없이 다시 실행한다(처음 요청이 적혔으면 ledger_refused:waiver_exists로 끝난다)`);
    }
  });

  test("사용법(64): 아무것도 부르지 않는다", async () => {
    const usage: [string[], string][] = [
      [[RUN, "--pod-replaced", "--same-pod", SAME], "--same-pod는 --waive-finalize와 함께"],
      [[...WAIVE, "--same-pod", W_POD], "형식"],
      [["--waive-finalize", "store_reset", "--executor", EXECUTOR], "실행 ID와 함께"],
      [[RUN, "--waive-finalize", "store_reset"], "--executor"],
      [[RUN, "--executor", EXECUTOR, "--pod-replaced"], "--executor는 --waive-finalize와 함께"],
      [[...WAIVE, "--pod-replaced"], "하나만"],
      [[...WAIVE, "--store-reset"], "하나만"],
      [[RUN, "--waive-finalize", "pod_replaced", "--executor", EXECUTOR], "store_reset"],
      [[RUN, "--waive-finalize", "store_reset", "--executor", "diagnosis"], "형식"],
      [[RUN, "--waive-finalize", "store_reset", "--executor", "executor/diagnosis/Diagnosis/store-1a2b3c"], "형식"],
    ];
    for (const [argv, text] of usage) {
      const r = await cli([...argv, "--apply"], waiveRules(releaseLine("waived", false, true)));
      expect([argv.join(" "), r.code]).toEqual([argv.join(" "), 64]);
      expect(JSON.stringify(r.json)).toContain(text);
      expect(r.calls).toEqual([]);
    }
  });
});

describe("장부 판 10의 새 거절 이름: 쉬운 말과 원래 낱말", () => {
  test("자리 풀기 쓰기에서 받은 넷 모두 ledger_refused:<이름>과 쉬운 말을 보인다", async () => {
    const want: Record<string, string> = {
      reported_after_pod: REPORTED_WHY,
      not_operator_closed: "관리자가 파드 교체로 닫은 실행이 아니다",
      waiver_exists: "그 실행은 이미 확정을 멈췄다",
      finalize_not_due: "감독이 그 실행에 확정을 보내고 있지 않아 멈출 것이 없다",
    };
    for (const [name, why] of Object.entries(want)) {
      const r = await cli([RUN, "--apply", "--pod-replaced"], [...supervisor(), ...worker(), rule(HOLDS_EXEC, holdsLine([run({ state: "unknown_running", next: "close_unconfirmed" })])), rule(CLOSE_EXEC(), entryExit(1, `olive admin: 감독이 요청을 거절했다(ledger_refused:${name})`))]);
      expect([name, r.code]).toEqual([name, 1]);
      expect(r.json.body.split("\n")[0]).toBe(`자리 풀기 거절(ledger_refused:${name}): ${why}. 적힌 것 없음, 자리는 그대로`);
    }
  });
});

describe("kubectl 문맥: 시작에 한 번 정하고 모든 호출에 같은 문맥", () => {
  const kubectlCalls = (r: { calls: Call[] }) => r.calls.filter((c) => c.argv[0] === "kubectl").map((c) => c.argv);
  // 둘째 답은 도중에 바뀐 기본 문맥이다. 두 번 읽으면 그 문맥의 규칙이 없어 맞지 않는 호출로 남는다.
  const moved = [{ stdout: `${CTX}\n` }, { stdout: "other\n" }];
  const WAIVE_EXEC = [...ENTRY, "waive-finalize", EXECUTOR, RUN, "store_reset", W_POD, String(CREATED_MS)];
  const cases: [string, string[], Rule[]][] = [
    ["목록 plan", [], [rule(HOLDS_EXEC, holdsLineV3([]))]],
    ["목록 --apply", ["--apply"], [rule(HOLDS_EXEC, holdsLineV3([]))]],
    ["닫기", [RUN, "--apply", "--pod-replaced"], [rule(HOLDS_EXEC, holdsLineV3([v3run({ state: "unknown_running", next: "close_unconfirmed" })])), rule(CLOSE_EXEC(), releaseLine("closed", true, true))]],
    ["확정 멈춤", [RUN, "--waive-finalize", "store_reset", "--executor", EXECUTOR, "--apply"], [rule(HOLDS_EXEC, holdsLineV3([])), rule(WAIVE_EXEC, releaseLine("waived", false, true))]],
  ];
  test.each(cases)("%s: current-context는 한 번, 그 뒤 호출은 모두 같은 --context 하나", async (name, argv, rules) => {
    const r = await cli(argv, [...supervisor(moved), ...worker(), ...rules]);
    expect([name, r.code]).toEqual([name, 0]);
    expect(r.unmatched).toEqual([]);
    const kubectl = kubectlCalls(r);
    expect(kubectl[0]).toEqual(CURRENT);
    expect(kubectl.filter((a) => a.join(" ") === CURRENT.join(" "))).toHaveLength(1);
    expect(kubectl.length).toBeGreaterThan(1);
    expect(kubectl.slice(1).every((a) => a[1] === PIN && a.filter((x) => x.startsWith("--context")).length === 1)).toBe(true);
  });

  test("문맥을 정하지 못하면 다른 kubectl을 부르지 않고 쓰지 않는다", async () => {
    for (const context of [{ code: 1, stderr: "error: current-context is not set\n" }, { stdout: "\n" }, { stdout: CTX }]) {
      for (const argv of [[RUN, "--waive-finalize", "store_reset", "--executor", EXECUTOR, "--apply"], [RUN, "--apply", "--pod-replaced"], ["--apply"], []]) {
        const r = await cli(argv, [...supervisor(context), ...worker(), rule(HOLDS_EXEC, holdsLineV3([]))]);
        expect([argv.join(" "), r.code]).toEqual([argv.join(" "), 1]);
        expect(kubectlCalls(r)).toEqual([CURRENT]);
        expect(r.json.body).toContain("kubectl 문맥을 정하지 못했다");
      }
    }
  });
});
