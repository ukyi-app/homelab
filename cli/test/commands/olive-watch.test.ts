// homelab olive watch(작업의 단계와 막힘 보기). 실제 클러스터·감독에 닿지 않는다: kubectl은 PATH 스텁이고 감독 진입점의 답은 가짜다.
// 되풀이의 끝은 감독 파드 목록이 비는 것으로 만든다. 한 번 읽을 때 목록을 답마다 부른다(status, holds, runs가 저마다 파드를 다시 찾는다).
// 따로 적지 않으면 감독은 runs를 모르는 옛 감독(64)이다. 그래서 runs를 주지 않은 시험의 화면은 옛 감독에서 보이는 화면이다.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { expectPlanReadOnly, kubectlRule, rule, runCli, stubSandbox, type Call, type Resp, type Rule } from "../harness";

const POD = "supervisor-7c9d8f6b5-x2k4q";
// 교체 뒤의 감독 파드.
const POD2 = "supervisor-7c9d8f6b5-q8w3z";
const RS = "supervisor-7c9d8f6b5";
const DEPLOY_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RS_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const POD_UID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SELECTOR = "app.kubernetes.io/name=olive,app.kubernetes.io/component=supervisor,homelab.ukyi.app/olive-target=supervisor";
const ENTRY = ["kubectl", "--context=homelab", "-n", "olive-control", "exec", POD, "-c", "supervisor", "--request-timeout=20s", "--", "bun", "src/main/admin.ts"];
const TARGET = `대상: 문맥 homelab, 감독 파드 olive-control/${POD}`;
const INTRO = "10초마다 읽고 달라졌을 때만 쓴다. Ctrl-C로 끝낸다";
const HINT = "homelab olive release --apply 로 푸는 법 보기";
const EXECUTOR = "executor/diagnosis/diagnosis/store-1a2b3c";
const A = "3f9a1c20-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const B = "81be07d4-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const STOP = "7a7a7a7a-0000-4000-8000-000000000007";

const json = (x: unknown): Resp => ({ stdout: JSON.stringify(x) });
const supPod = (o: { name?: string; deleting?: boolean } = {}) => ({ apiVersion: "v1", kind: "Pod", metadata: { name: o.name ?? POD, namespace: "olive-control", uid: POD_UID, ...(o.deleting ? { deletionTimestamp: "2026-12-27T01:00:00Z" } : {}), labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "supervisor", "homelab.ukyi.app/olive-target": "supervisor" }, ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: RS, uid: RS_UID, controller: true }] }, spec: { containers: [{ name: "supervisor" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } });
const pods = (...items: unknown[]): Resp => json({ kind: "List", metadata: {}, items });
// 감독이 n번 읽힌 뒤 사라진다. 옛 감독에는 runs를 처음 한 번만 묻는다.
const upFor = (n: number): Resp[] => [...Array.from({ length: n * 2 + 1 }, () => pods(supPod())), pods()];
const upForRuns = (n: number): Resp[] => [...Array.from({ length: n * 3 }, () => pods(supPod())), pods()];
const askedOld = (n: number) => ["status", "holds", "runs", ...Array.from({ length: n - 1 }, () => ["status", "holds"]).flat()];

function rules(o: { pods?: Resp | Resp[]; status?: Resp | Resp[]; holds?: Resp | Resp[]; runs?: Resp | Resp[]; status2?: Resp; holds2?: Resp; runs2?: Resp; context?: Resp }): Rule[] {
  const at = ["--context=homelab", "-n", "olive-control", "get"];
  const entry2 = ENTRY.map((a) => (a === POD ? POD2 : a));
  return [
    rule(["kubectl", "config", "current-context"], o.context ?? { stdout: "homelab\n" }),
    kubectlRule([...at, "pods", "-l", SELECTOR, "-o", "json"], o.pods ?? pods(supPod())),
    kubectlRule([...at, "deployments.apps", "supervisor", "-o", "json"], json({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "supervisor", namespace: "olive-control", uid: DEPLOY_UID } })),
    kubectlRule([...at, "replicasets.apps", RS, "-o", "json"], json({ apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: RS, namespace: "olive-control", uid: RS_UID, ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "supervisor", uid: DEPLOY_UID, controller: true }] } })),
    rule([...ENTRY, "status"], o.status ?? status()),
    rule([...ENTRY, "holds"], o.holds ?? holds([])),
    rule([...ENTRY, "runs"], o.runs ?? OLD),
    rule([...entry2, "status"], o.status2 ?? status()),
    rule([...entry2, "holds"], o.holds2 ?? holds([])),
    rule([...entry2, "runs"], o.runs2 ?? OLD),
  ];
}
const status = (o: Record<string, unknown> = {}): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-supervisor-status/v1", alive: true, queued: 1, running: 2, diagnosis: "active", stop: "none", stopGeneration: 3, intakeOpen: true, ...o })}\n` });
type Run = { runId?: string; kind?: string; executorId?: string; state: string; next?: string; accepted?: boolean; closableAt?: number | null; checkingSince?: number | null };
const run = (o: Run) => ({ runId: o.runId ?? A, kind: o.kind ?? "worker", state: o.state, executorId: o.executorId ?? EXECUTOR, runGeneration: 1, accepted: o.accepted ?? true, finalizeSent: false, closableAt: o.closableAt === undefined ? 1_798_000_000_000 : o.closableAt, checkingSince: o.checkingSince ?? null, stopReceiptId: o.state === "checking" ? STOP : null, next: o.next ?? "none" });
const hold = (o: Record<string, unknown> = {}) => ({ observation: 4, executorId: EXECUTOR, runId: B, kind: "worker", runGeneration: 2, why: "outside_ledger", heldAt: 1_798_000_000_000, next: "release_hold", ...o });
const holds = (runs: unknown[], o: { slotHolds?: unknown[]; slotFree?: boolean; truncated?: boolean } = {}): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-holds/v2", slotFree: o.slotFree ?? false, runs, slotHolds: o.slotHolds ?? [], truncated: o.truncated ?? false })}\n` });
const entryExit = (code: number, line: string): Resp => ({ code, stderr: `${line}\ncommand terminated with exit code ${code}\n` });

const OLD = entryExit(64, "usage: bun src/main/admin.ts <status|holds>");
const RESTORING = entryExit(3, "olive admin: 실행 목록 모름: 감독이 복원을 마치지 않았다(restore_not_done)");
// 실행 목록의 줄. 시각은 2026-12-27 10:00:00 KST에서 min분 뒤다.
const at = (min: number) => Date.parse("2026-12-27T01:00:00Z") + min * 60_000;
type Line = { runId?: string; role?: string; executorId?: string; state?: string; min?: number; reason?: string | null };
const ran = (o: Line) => ({ runId: o.runId ?? A, role: o.role ?? "diagnosis", executorId: o.executorId ?? EXECUTOR, state: o.state ?? (o.reason ? "finalized" : "running"), changedAt: at(o.min ?? 0), reason: o.reason ?? null });
const runs = (lines: unknown[], truncated = false): Resp => ({ stdout: `${JSON.stringify({ schema: "olive-runs/v1", runs: lines, truncated })}\n` });
const id = (n: number) => `0000000${n}-5b6d-4e7f-8a9b-0c1d2e3f4a5b`;

const watch = (o: Parameters<typeof rules>[0], ...more: string[]) => runCli(["olive", "watch", "--apply", ...more], rules(o));
const execs = (r: { calls: Call[] }) => r.calls.filter((c) => c.argv.includes("exec")).map((c) => c.argv);
const asked = (r: { calls: Call[] }) => execs(r).map((a) => a.at(-1));
// 읽는 동안 나온 줄(엔진의 단계 줄은 뺀다). 시각은 실행마다 달라 글자만 바꾼다.
const shown = (stderr: string) => stderr.split("\n").filter((l) => l !== "" && !l.startsWith("1/1 ")).map((l) => l.replace(/^\d{2}:\d{2}:\d{2} /, "<시각> "));
const HEAD = "<시각> 감독 살아 있음, 대기 1, 실행 2, 정지 없음 | 이어서 읽은 자리 목록: 작업자 자리 없음";
// 화면이 그대로인 것은 실행기가 안 돌아왔다는 뜻이 아니다. 푸는 법보다 연결을 볼 곳이 앞에 온다.
const CLOSE = `다시 붙었는지는 이 화면으로 모름: 감독 로그의 worker_executors 줄과 실행기 로그를 먼저 봄. 모르면 닫지 않음. 안 붙은 것을 확인했으면: ${HINT}(닫으면 늦게 온 결과를 잃음)`;
const WAIT = "끝났는지 모름. 실행기가 다시 붙어 종료를 알리면 스스로 풀릴 수 있음";
const LOST = `${WAIT} | ${CLOSE}`;

describe("--apply 없이는 대상만 보인다", () => {
  test("exec하지 않고 대상과 보낼 줄을 보인다", async () => {
    const r = await runCli(["olive", "watch", "--json"], rules({}));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(execs(r)).toEqual([]);
    expect(r.json.body.split("\n").slice(1)).toEqual([TARGET, `실행(위 문맥으로): ${[ENTRY[0], ...ENTRY.slice(2)].join(" ")} status`, "이어서 같은 꼴로 holds와 runs를 읽는다"]);
    expect(r.json.next).toBe("homelab olive watch --apply");
  });
});

describe("되풀이해 읽기", () => {
  test("달라졌을 때만 줄이 늘고, 줄마다 짧은 ID·역할·단계·막힘이 있고, 사라진 실행을 끝났다고 하지 않는다", async () => {
    const both = [run({ state: "running" }), run({ runId: B, state: "unknown_running", next: "close_unconfirmed" })];
    const r = await watch({ pods: upFor(6), holds: [holds(both), holds(both), holds(both), holds([{ ...both[0], state: "checking", next: "abandon_result", stopReceiptId: STOP, checkingSince: Date.parse("2026-12-27T01:12:00Z") }, both[1]]), holds([both[1]]), holds([both[1]])] });
    expect(shown(r.stderr)).toEqual([
      INTRO,
      TARGET,
      HEAD,
      "  3f9a1c20 diagnosis 도는 중",
      `  81be07d4 diagnosis ${LOST}`,
      HEAD,
      `  3f9a1c20 diagnosis 종료는 확인됐고 결과를 기다림(2026-12-27 10:12:00 KST부터) | 오래 그대로면: ${HINT}`,
      HEAD,
      "  3f9a1c20 diagnosis 목록에서 빠짐, 까닭 모름",
    ]);
    // 여섯 번 읽고, 감독이 사라지자 띄우지 않고 끝났다.
    expect(asked(r)).toEqual(askedOld(6));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("올리브 보기: 볼 것 없음. 조회된 감독 파드 없음");
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/완료|취소|끝남/);
  });

  test("머리 값(감독, 대기, 실행, 정지, 자리)이 바뀌면 머리 줄만 는다", async () => {
    const r = await watch({ pods: upFor(3), status: [status(), status({ alive: false, queued: 0, running: 0, stop: "stopping" }), status({ stop: "stopped" })], holds: [holds([run({ state: "running" })]), holds([run({ state: "running" })], { slotFree: true })] });
    expect(shown(r.stderr).slice(2)).toEqual([
      HEAD,
      "  3f9a1c20 diagnosis 도는 중",
      "<시각> 감독 응답했지만 살아 있지 않음, 대기 0, 실행 0, 정지하는 중 | 이어서 읽은 자리 목록: 작업자 자리 비어 있음",
      "<시각> 감독 살아 있음, 대기 1, 실행 2, 정지됨 | 이어서 읽은 자리 목록: 작업자 자리 비어 있음",
    ]);
  });

  test("막힘은 스스로 풀리지 않는 단계에만 붙고, 본체·모르는 실행기·점유 관측도 이름이 있다", async () => {
    const lines = [
      run({ runId: id(1), state: "stopping", next: "close_unconfirmed" }),
      run({ runId: id(2), state: "stopping", next: "close_unconfirmed", closableAt: null }),
      run({ runId: id(3), state: "failed_stopped", next: "close_store_reset" }),
      run({ runId: id(4), state: "failed_stopped", next: "none" }),
      run({ runId: id(5), state: "cleanup_pending", next: "wait_cleanup" }),
      run({ runId: id(6), kind: "session", executorId: "executor/session/session/store-1", state: "unknown_running", next: "none" }),
      run({ runId: id(7), executorId: "executor/diagnosis/other/store-1", state: "preparing" }),
      run({ runId: id(8), kind: "session", executorId: "executor/session/session/store-1", state: "stopping", next: "none" }),
    ];
    const r = await watch({ holds: holds(lines, { slotHolds: [hold()] }) }, "--json");
    const STOPPING = "멈추는 중이고 종료를 확인하지 못함. 종료가 확인되면 스스로 풀릴 수 있음";
    const NO = "막힘: 자리 풀기로 풀 수 없음, homelab olive release --apply 로 까닭 보기";
    expect(r.json.body.split("\n").slice(3)).toEqual([
      `  00000001 diagnosis ${STOPPING} | ${CLOSE}`,
      `  00000002 diagnosis ${STOPPING} | 자리 풀기로 닫을 수 없음`,
      `  00000003 diagnosis 종료 확인, 정리 대기 | 막힘: ${HINT}`,
      `  00000004 diagnosis 종료 확인, 정리 대기 | ${NO}`,
      `  00000005 diagnosis 정리를 기다림 | 오래 그대로면: ${HINT}`,
      "  00000006 본체 끝났는지 모름",
      "  00000007 모르는 실행기 준비 중",
      "  00000008 본체 멈추는 중이고 종료를 확인하지 못함",
      `  81be07d4 diagnosis 점유 관측 4 장부에 없는 실행을 실행기가 쥐고 있었다 | 막힘: ${HINT}`,
    ]);
  });

  test("끝났는지 모르는 작업자 실행은 접수 여부와 상관없이 막힘이 아니고, 닫을 때 잃는 것을 함께 말한다", async () => {
    const runs = [
      run({ state: "unknown_running", next: "close_unconfirmed" }),
      run({ runId: B, state: "unknown_running", next: "close_unconfirmed", accepted: false }),
      run({ runId: STOP, state: "unknown_running", next: "close_unconfirmed", closableAt: null }),
    ];
    const r = await watch({ holds: holds(runs) }, "--json");
    expect(r.json.body.split("\n").slice(3)).toEqual([`  3f9a1c20 diagnosis ${LOST}`, `  81be07d4 diagnosis ${LOST}`, `  7a7a7a7a diagnosis ${WAIT} | 자리 풀기로 닫을 수 없음`]);
  });

  test("종료가 확인된 실행을 실패라고 하지 않는다", async () => {
    const r = await watch({ holds: holds([run({ state: "failed_stopped", next: "wait_cleanup" })]) }, "--json");
    expect(r.json.body.split("\n").slice(3)).toEqual([`  3f9a1c20 diagnosis 종료 확인, 정리 대기 | 오래 그대로면: ${HINT}`]);
  });

  test("점유 관측의 푸는 법은 대상 목록에서 찾은 작업자에만 붙는다", async () => {
    const slotHolds = [hold(), hold({ observation: 5, kind: "session", executorId: "executor/session/session/store-1" }), hold({ observation: 6, executorId: "executor/diagnosis/other/store-1" })];
    const r = await watch({ holds: holds([], { slotHolds }) }, "--json");
    const WHY = "장부에 없는 실행을 실행기가 쥐고 있었다";
    expect(r.json.body.split("\n").slice(3)).toEqual([`  81be07d4 diagnosis 점유 관측 4 ${WHY} | 막힘: ${HINT}`, `  81be07d4 본체 점유 관측 5 ${WHY}`, `  81be07d4 모르는 실행기 점유 관측 6 ${WHY}`]);
  });

  test("역할 칸은 실행기 이름이 아니라 역할이다", async () => {
    const r = await watch({ holds: holds([run({ state: "running", executorId: "executor/isolated_reader/reader/store-1" })]) }, "--json");
    expect(r.json.body.split("\n").slice(3)).toEqual(["  3f9a1c20 isolated_reader 도는 중"]);
  });

  test("두 답의 감독 파드가 다르면 그 결과를 버리고 다음 번에 다시 읽는다", async () => {
    const [one, two] = [supPod(), supPod({ name: POD2 })];
    const r = await watch({ pods: [one, one, one, one, two, two, two, two].map((p) => pods(p)).concat(pods()), status: [status(), status({ queued: 9 })], holds: holds([run({ state: "running" })]), status2: status({ queued: 0, running: 1 }), holds2: holds([run({ runId: B, state: "running" })]) });
    expect(shown(r.stderr)).toEqual([
      INTRO,
      TARGET,
      HEAD,
      "  3f9a1c20 diagnosis 도는 중",
      "<시각> 감독 파드가 교체 중이라 이번에 읽은 것을 버림. 다음 번에 다시 읽음",
      TARGET.replace(POD, POD2),
      "<시각> 감독 살아 있음, 대기 0, 실행 1, 정지 없음 | 이어서 읽은 자리 목록: 작업자 자리 없음",
      "  81be07d4 diagnosis 도는 중",
      "  3f9a1c20 diagnosis 목록에서 빠짐, 까닭 모름",
    ]);
    // 새 파드에는 runs를 다시 묻는다.
    expect(asked(r)).toEqual(["status", "holds", "runs", "status", "holds", "status", "holds", "runs"]);
    expect(r.code).toBe(0);
  });

  test("--json은 두 답의 감독 파드가 다르면 읽지 못함으로 끝난다. 새 파드가 복원 중이라 답을 못 내도 같다", async () => {
    for (const holds2 of [holds([run({ state: "running" })]), RESTORING]) {
      const r = await watch({ pods: [pods(supPod()), pods(supPod({ name: POD2 }))], holds2 }, "--json");
      expect([r.code, r.json.status]).toEqual([1, "failed"]);
      expect(r.json.body).toBe("올리브 보기: 읽지 못했다. 두 번 읽는 사이에 감독 파드가 바뀌었다(교체 중)");
      expect(asked(r)).toEqual(["status", "holds"]);
    }
  });

  test("목록이 잘렸으면 빠진 실행이 아직 있을 수 있다고 한다", async () => {
    const r = await watch({ pods: upFor(2), holds: [holds([run({ state: "running" })]), holds([], { truncated: true })] });
    expect(shown(r.stderr).slice(-2)).toEqual([`${HEAD}, 목록이 길어 앞쪽만 보임`, "  3f9a1c20 diagnosis 목록에서 빠짐, 까닭 모름(목록이 잘려 아직 있을 수 있다)"]);
  });

  test("앞 읽기가 끝나야 다음을 읽고, exec에 입력·단말 플래그가 없고, 다른 파드로 가지 않는다", async () => {
    // holds가 읽기 간격(시험에서 20ms)보다 오래 걸린다. 겹쳐 읽으면 status가 잇달아 온다.
    const r = await watch({ pods: upFor(3), holds: { ...holds([]), sleepMs: 120 } });
    expect(asked(r)).toEqual(askedOld(3));
    for (const argv of execs(r)) expect(argv.slice(0, -1)).toEqual(ENTRY);
    expect(r.calls.flatMap((c) => c.argv).filter((a) => /^(-[a-z]*[it][a-z]*|--stdin.*|--tty.*|hc|attach)$/.test(a))).toEqual([]);
    expect(r.calls.filter((c) => c.stdinLength > 0)).toEqual([]);
    expect(r.unmatched).toEqual([]);
  });

  test("--json은 한 번만 읽고 줄을 결과에 싣는다", async () => {
    const r = await watch({ holds: holds([run({ state: "running" })]) }, "--json");
    expect([r.code, r.json.status]).toEqual([0, "done"]);
    expect(asked(r)).toEqual(["status", "holds", "runs"]);
    expect(shown(r.json.body)).toEqual(["올리브 보기: 한 번 읽었다", TARGET, HEAD, "  3f9a1c20 diagnosis 도는 중"]);
  });

  test("Ctrl-C(SIGINT)로 끝나고 그 뒤로 읽지 않는다", async () => {
    const s = stubSandbox(rules({ holds: holds([run({ state: "running" })]) }));
    const p = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "..", "..", "src", "main.ts"), "olive", "watch", "--apply"], { env: s.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of p.stderr) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("도는 중")) p.kill("SIGINT");
    }
    await p.exited;
    expect(p.signalCode).toBe("SIGINT");
    expect(await new Response(p.stdout).text()).toBe("");
    // 신호가 닿을 때 이미 떠 있던 kubectl 하나가 원장에 늦게 적힐 수 있어, 그것이 끝난 뒤부터 센다.
    await Bun.sleep(300);
    const before = s.calls().calls.length;
    await Bun.sleep(300);
    expect(s.calls().calls.length).toBe(before);
  });
});

describe("실행 목록을 아는 감독", () => {
  const body = (r: Awaited<ReturnType<typeof watch>>) => shown(r.json.body).slice(2);
  const NOTE = HEAD.replace("대기 1", "대기 1(배정 전 부탁은 줄이 없음)");

  test("도는 것, 기다리는 것, 끝난 것의 차례로 보이고 끝난 것은 새것 셋까지다. --verbose와 --json은 모두 보인다", async () => {
    const ended = [ran({ runId: id(5), min: 9, reason: "failed" }), ran({ runId: id(4), min: 8, reason: "deadline" }), ran({ runId: id(3), min: 7, reason: "cancelled" }), ran({ runId: id(2), min: 6, reason: "completed" }), ran({ runId: id(1), min: 5, reason: "unknown" })];
    const o = { holds: holds([run({ state: "running" })]), runs: runs([ran({}), ran({ runId: B, state: "queued", min: 3 }), ...ended]) };
    const open = [HEAD, "  3f9a1c20 diagnosis 도는 중", "  81be07d4 diagnosis 대기 중, 자리를 받기 전(2026-12-27 10:03:00 KST부터)"];
    const words = ["  00000005 diagnosis 끝남: 실패(2026-12-27 10:09:00 KST)", "  00000004 diagnosis 끝남: 기한을 넘김(2026-12-27 10:08:00 KST)", "  00000003 diagnosis 끝남: 취소됨(2026-12-27 10:07:00 KST)", "  00000002 diagnosis 끝남: 완료(2026-12-27 10:06:00 KST)", "  00000001 diagnosis 끝남: 까닭 모름(2026-12-27 10:05:00 KST)"];
    // 두 번 읽어도 같은 줄은 다시 나오지 않는다.
    expect(shown((await watch({ ...o, pods: upForRuns(2) })).stderr).slice(2)).toEqual([...open, ...words.slice(0, 3), "  끝난 실행 2개 더 있음: --verbose로 보기"]);
    expect(shown((await watch({ ...o, pods: upForRuns(2) }, "--verbose")).stderr).slice(2)).toEqual([...open, ...words]);
    expect(body(await watch(o, "--json"))).toEqual([...open, ...words]);
  });

  test("지켜보던 실행이 끝나면 까닭을 한 번만 보이고, 끝난 줄에 없으면 까닭 모름이다", async () => {
    const running = (...ids: string[]) => holds(ids.map((runId) => run({ runId, state: "running" })));
    const end = (runId: string, min: number, reason: string) => ran({ runId, min, reason });
    const r = await watch({
      pods: upForRuns(5),
      status: status({ queued: 0 }),
      holds: [running(A, B, id(1), id(2), id(3)), running(B), running(), running(), running()],
      runs: [
        runs([A, B, id(1), id(2), id(3)].map((runId) => ran({ runId }))),
        // 한꺼번에 넷이 끝나도 지켜보던 것은 모두 보인다.
        runs([ran({ runId: B }), end(A, 5, "completed"), end(id(1), 4, "failed"), end(id(2), 3, "cancelled"), end(id(3), 2, "deadline")]),
        // B의 까닭은 답에 없고, 앞의 끝난 줄은 빠졌다가 다음 번에 다시 실린다.
        runs([]),
        runs([end(A, 5, "completed")]),
        runs([end(id(9), 6, "completed"), end(A, 5, "completed")]),
      ],
    });
    const head = HEAD.replace("대기 1", "대기 0");
    expect(shown(r.stderr).slice(8)).toEqual([
      head,
      "  3f9a1c20 diagnosis 끝남: 완료(2026-12-27 10:05:00 KST)",
      "  00000001 diagnosis 끝남: 실패(2026-12-27 10:04:00 KST)",
      "  00000002 diagnosis 끝남: 취소됨(2026-12-27 10:03:00 KST)",
      "  00000003 diagnosis 끝남: 기한을 넘김(2026-12-27 10:02:00 KST)",
      head,
      "  81be07d4 diagnosis 목록에서 빠짐, 까닭 모름",
      head,
      "  00000009 diagnosis 끝남: 완료(2026-12-27 10:06:00 KST)",
    ]);
    expect(asked(r)).toEqual(Array.from({ length: 5 }, () => ["status", "holds", "runs"]).flat());
  });

  test("시작하지 않고 닫힌 실행은 까닭마다 말이 다르고, 돌았을 수 있는 실행을 시작하지 않았다고 하지 않는다", async () => {
    const closed = (n: number, reason: string) => ran({ runId: id(n), state: "not_started", reason });
    const r = await watch({ runs: runs([closed(1, "failed"), closed(2, "cancelled"), closed(3, "unknown"), ran({ runId: id(4), role: "session", executorId: "executor/session/session/store-1", reason: "unknown" })]) }, "--json");
    const when = "(2026-12-27 10:00:00 KST)";
    expect(body(r)).toEqual([NOTE, `  00000001 diagnosis 관리자가 실패로 닫음, 돌았을 수 있음${when}`, `  00000002 diagnosis 시작 전에 취소됨${when}`, `  00000003 diagnosis 장부에서 닫힘, 까닭 모름${when}`, `  00000004 본체 끝남: 까닭 모름${when}`]);
  });

  test("나중에 읽은 실행 목록에서 끝난 실행은 도는 중으로 보이지 않고, 자리 목록에 없던 실행은 단계만 보인다", async () => {
    const r = await watch({ holds: holds([run({ state: "running" })]), runs: runs([ran({ runId: B, state: "preparing" }), ran({ min: 1, reason: "completed" })]) }, "--json");
    expect(body(r)).toEqual([NOTE, "  81be07d4 diagnosis 준비 중", "  3f9a1c20 diagnosis 끝남: 완료(2026-12-27 10:01:00 KST)"]);
  });

  test("잘린 실행 목록이면 빠진 것이 있다고 하고, 사라진 실행이 끝났다고도 남았다고도 하지 않는다", async () => {
    const r = await watch({ pods: upForRuns(2), runs: [runs([ran({ state: "queued" })]), runs([], true)] });
    expect(shown(r.stderr).slice(-2)).toEqual([`${NOTE} | 실행 목록이 길어 빠진 실행이 있음`, "  3f9a1c20 diagnosis 목록에서 빠짐, 까닭 모름(실행 목록이 잘려 아직 있거나 끝났을 수 있다)"]);
  });

  test("나중에 읽은 실행 목록의 단계가 자리 목록과 다르면 그 단계만 보이고, 앞 단계의 막힘과 시각을 붙이지 않는다", async () => {
    const lost = holds([run({ state: "unknown_running", next: "close_unconfirmed" })]);
    const checking = run({ state: "checking", next: "abandon_result", checkingSince: at(2) });
    const line = (state: string) => runs([ran({ state })]);
    const r = await watch({ pods: upForRuns(4), holds: [lost, lost, holds([checking]), holds([checking])], runs: [line("unknown_running"), line("checking"), line("checking"), line("ready_result")] });
    expect(shown(r.stderr).slice(2)).toEqual([
      NOTE,
      `  3f9a1c20 diagnosis ${LOST}`,
      NOTE,
      "  3f9a1c20 diagnosis 종료는 확인됐고 결과를 기다림",
      NOTE,
      `  3f9a1c20 diagnosis 종료는 확인됐고 결과를 기다림(2026-12-27 10:02:00 KST부터) | 오래 그대로면: ${HINT}`,
      NOTE,
      "  3f9a1c20 diagnosis 결과를 받았고 정리를 기다림",
    ]);
  });

  test("잘려서 까닭 모름으로 빠진 실행이 끝난 줄로 돌아오면, 처음 보는 끝난 실행의 수 제한에 밀리지 않는다", async () => {
    const others = [1, 2, 3, 4].map((n) => ran({ runId: id(n), min: 9 - n, reason: "completed" }));
    const r = await watch({ pods: upForRuns(4), runs: [runs([ran({ state: "queued" })]), runs([], true), runs([...others, ran({ min: 1, reason: "failed" })]), runs([...others, ran({ min: 1, reason: "failed" })])] });
    expect(shown(r.stderr).slice(-6)).toEqual([
      NOTE,
      "  3f9a1c20 diagnosis 끝남: 실패(2026-12-27 10:01:00 KST)",
      "  00000001 diagnosis 끝남: 완료(2026-12-27 10:08:00 KST)",
      "  00000002 diagnosis 끝남: 완료(2026-12-27 10:07:00 KST)",
      "  00000003 diagnosis 끝남: 완료(2026-12-27 10:06:00 KST)",
      "  끝난 실행 1개 더 있음: --verbose로 보기",
    ]);
  });

  test("보는 중에 옛 감독으로 바뀌면, 빠진 대기 줄이 아직 있을 수 있다고 한다", async () => {
    const [one, two] = [pods(supPod()), pods(supPod({ name: POD2 }))];
    const r = await watch({ pods: [one, one, one, two, two, two, pods()], runs: runs([ran({ state: "queued" })]) });
    expect(shown(r.stderr).slice(-2)).toEqual([HEAD, "  3f9a1c20 diagnosis 목록에서 빠짐, 까닭 모름(바뀐 감독이 실행 목록을 몰라 아직 있거나 끝났을 수 있다)"]);
  });

  test("실행 목록만 다른 감독 파드의 답이면 버린다. 옛 감독의 64와 복원 중의 3도 같다", async () => {
    for (const runs2 of [runs([]), OLD, RESTORING]) {
      const r = await watch({ pods: [pods(supPod()), pods(supPod()), pods(supPod({ name: POD2 }))], runs2 }, "--json");
      expect([r.code, r.json.body]).toEqual([1, "올리브 보기: 읽지 못했다. 두 번 읽는 사이에 감독 파드가 바뀌었다(교체 중)"]);
    }
  });

  test("runs를 모르는 옛 감독이면 실패하지 않고 자리를 쥔 실행만 보인다", async () => {
    const r = await watch({ holds: holds([run({ state: "running" })]), runs: OLD }, "--json");
    expect([r.code, r.json.status]).toEqual([0, "done"]);
    expect(body(r)).toEqual([HEAD, "  3f9a1c20 diagnosis 도는 중"]);
  });
});

describe("읽지 못한 때", () => {
  const cases: [string, Parameters<typeof rules>[0], number, string, number][] = [
    ["감독 없음", { pods: pods() }, 0, "볼 것 없음", 0],
    ["감독이 내려가는 중", { pods: pods(supPod({ deleting: true })) }, 3, "내려가는 중", 0],
    ["파드 목록 실패", { pods: { code: 1, stderr: "Unable to connect to the server: canary-raw\n" } }, 1, "감독 파드를 읽지 못했거나", 0],
    ["문맥 없음", { context: { code: 1, stderr: "error: current-context is not set\n" } }, 1, "kubectl 문맥을 정하지 못했다", 0],
    ["status 실패", { status: entryExit(1, "olive admin: 감독에 닿지 못했다") }, 1, "감독이 답을 내지 못했다(종료 코드 1)", 1],
    ["holds 실패", { holds: entryExit(1, "olive admin: 자리 목록 모름: 감독에 닿지 못했다(no_socket)") }, 1, "감독이 답을 내지 못했다(no_socket)", 2],
    ["시간 초과", { holds: { ...holds([]), sleepMs: 6_000 } }, 1, "시간 초과이거나 답의 꼴이 다르다", 2],
    ["복원 전", { status: entryExit(3, "olive admin: 상태 모름: 감독이 복원을 마치지 않았다(restore_not_done)") }, 3, "복원을 마치지 않아", 1],
    ["자리 목록도 모르는 감독", { holds: entryExit(64, "usage") }, 1, "판이 다를 수 있다", 2],
    ["runs 실패", { runs: entryExit(1, "olive admin: 실행 목록 모름: 감독이 상태를 읽지 못했다(ledger_unreadable)") }, 1, "감독이 답을 내지 못했다(ledger_unreadable)", 3],
    ["runs의 복원 전", { runs: entryExit(3, "olive admin: 실행 목록 모름: 감독이 복원을 마치지 않았다(restore_not_done)") }, 3, "복원을 마치지 않아", 3],
    ["runs의 꼴이 다름", { runs: runs([{ ...ran({}), purpose: "canary-raw" }]) }, 1, "답의 꼴이 다르다", 3],
  ];
  for (const [name, o, code, text, count] of cases) {
    test(`${name}: 종료 ${code}, exec ${count}번`, async () => {
      const r = await watch(o);
      expect([r.code, execs(r).length]).toEqual([code, count]);
      expect(r.stdout).toContain(text);
      expect(`${r.stdout}${r.stderr}`).not.toContain("canary-raw");
    });
  }

  test("읽던 중에 실패하면 다시 시도하지 않고 1로 끝난다", async () => {
    const r = await watch({ status: [status(), entryExit(1, "olive admin: 감독에 닿지 못했다")] });
    expect(r.code).toBe(1);
    expect(asked(r)).toEqual(["status", "holds", "runs", "status"]);
    expect(r.stdout).toMatch(/멈춘 시각: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} KST/);
  });
});

describe("답에 심은 제어 문자", () => {
  // 제목 변경(OSC 0), 클립보드 쓰기(OSC 52), C1의 OSC(U+009D), 양방향 글자(U+202E).
  const planted = ["\x1b]0;pwn\x07", "\x1b]52;c;cHdu\x07", "\u009d0;pwn\u009c", "\u202epwn"];
  const RAW = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  const good = holds([run({ state: "running" })]);
  const places: [string, (p: string) => Parameters<typeof rules>[0]][] = [
    ["실행 ID", (p) => ({ holds: [good, holds([run({ runId: `${A}${p}`, state: "running" })])] })],
    ["실행기 ID", (p) => ({ holds: [good, holds([run({ executorId: `${EXECUTOR}${p}`, state: "running" })])] })],
    ["단계", (p) => ({ holds: [good, holds([run({ state: `running${p}` })])] })],
    ["관측 까닭", (p) => ({ holds: [good, holds([], { slotHolds: [hold({ why: `outside_ledger${p}` })] })] })],
    ["정지 상태", (p) => ({ holds: good, status: [status(), status({ stop: `none${p}` })] })],
    ["실행 목록의 종류", (p) => ({ holds: good, runs: [runs([]), runs([ran({ role: `diagnosis${p}` })])] })],
    ["끝난 까닭", (p) => ({ holds: good, runs: [runs([]), runs([ran({ state: "finalized", reason: `failed${p}` })])] })],
    ["진입점 stderr", (p) => ({ holds: good, status: [status(), entryExit(1, `olive admin: 감독이 요청을 거절했다(busy${p})`)] })],
    ["파드 이름", (p) => ({ holds: good, pods: [pods(supPod()), pods(supPod()), pods(supPod()), pods(supPod({ name: `${POD}${p}` }))] })],
  ];
  for (const [name, make] of places) {
    test(`${name}: 단말에 그대로 나가지 않고 1로 끝난다`, async () => {
      for (const p of planted) {
        const r = await watch(make(p));
        expect([p, r.code]).toEqual([p, 1]);
        expect(shown(r.stderr)).toContain("  3f9a1c20 diagnosis 도는 중");
        expect([p, RAW.test(`${r.stdout}${r.stderr}`)]).toEqual([p, false]);
      }
    });
  }

  test("문맥 이름의 양방향 글자는 글자로 바꿔 보인다", async () => {
    const r = await runCli(["olive", "watch"], rules({ context: { stdout: "home\u202elab\n" } }).map((x) => ({ ...x, argv: x.argv.map((a) => (a === "--context=homelab" ? "--context=home\u202elab" : a)) })));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('문맥 "home\\u{202e}lab"');
    expect(RAW.test(r.stdout)).toBe(false);
  });
});
