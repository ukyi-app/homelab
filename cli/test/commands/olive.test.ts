// homelab olive(상태 보기·정지 상태 확인·켜기). 실제 클러스터에 닿지 않는다: kubectl은 PATH 스텁이다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseInput } from "../../src/core/args";
import { allFlags } from "../../src/core/help";
import { kubectlArgv } from "../../src/core/kubectl";
import { STARTED_MARK, STARTED_MARK_VALUE } from "../../src/core/olive";
import { EXIT } from "../../src/core/result";
import { makeOlive } from "../../src/commands/olive";
import { pickStart } from "../../src/commands/olive-start";
import { oliveTargets } from "../../src/core/names";
import { expectNoSecrets, expectPlanReadOnly, kubectlRule, rule, runCli, testCtx, type Call, type Resp, type Rule } from "../harness";

const TARGETS = [
  { id: "supervisor", ns: "olive-control", dep: "supervisor" },
  { id: "diagnosis", ns: "olive-diagnosis", dep: "executor" },
  { id: "reader", ns: "olive-reader", dep: "executor" },
  { id: "session", ns: "olive-session", dep: "session" },
  { id: "author", ns: "olive-author", dep: "executor" },
  { id: "reviewer", ns: "olive-reviewer", dep: "executor" },
  { id: "writer", ns: "sandbox", dep: "worker-task" },
];
const NAMESPACES = TARGETS.map((t) => t.ns);
const UID_A = "8afa2150-81af-4018-9753-0183509606ad";
const UID_B = "1b5d2dd3-e830-49fd-bb90-4e93022446e8";
const DEPLOY_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RS_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUP_POD = "supervisor-7c9d8f6b5-x2k4q";
const SUP_RS = "supervisor-7c9d8f6b5";

const json = (x: unknown): Resp => ({ stdout: JSON.stringify(x) });
const notFound: Resp = { code: 1, stderr: "Error from server (NotFound): not found\n" };
const denied: Resp = { code: 1, stderr: "Error from server (Forbidden): denied\n" };

const lockDoc = (ns: string) =>
  json({
    kind: "ResourceQuota",
    metadata: { name: "olive-stop", namespace: ns, uid: "0f0e0d0c-0b0a-4908-8706-050403020100", resourceVersion: "10", labels: { "homelab.ukyi.app/olive-stop": "lock" } },
    spec: { hard: { pods: "0" } },
  });
// 작성 작업자는 올리브 차트가 아니라 platform/sandbox가 선언해 파드 라벨이 다르다.
const podLabels = (t: (typeof TARGETS)[number]): Record<string, string> => (t.id === "writer" ? { app: "worker-task" } : { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": t.id });
const deploymentSelector = (t: (typeof TARGETS)[number]) => Object.entries(podLabels(t)).map(([k, v]) => `${k}=${v}`).sort().join(",");
const OLIVE_CHART_TARGETS = new Set(["supervisor", "diagnosis", "reader", "author", "reviewer"]);
const ADMIN_SELECTOR = "app.kubernetes.io/name=olive,app.kubernetes.io/component=supervisor,homelab.ukyi.app/olive-target=supervisor";
// status --apply는 시작에 한 번 읽은 문맥을 대상별 읽기와 감독 호출(파드 찾기·소유 대조·exec)에 모두 --context로 넘긴다. plan의 읽기는 기본 문맥이다.
const CTX = "homelab";
const PIN = `--context=${CTX}`;
const CURRENT = ["kubectl", "config", "current-context"];
const depDoc = (t: (typeof TARGETS)[number], replicas: number) =>
  json({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: t.dep, namespace: t.ns, uid: DEPLOY_UID },
    spec: { replicas, selector: { matchLabels: podLabels(t) } },
  });
type PodOpts = { uid?: string; deleting?: boolean; forced?: boolean; phase?: string; owned?: boolean };
const podDoc = (ns: string, o: PodOpts = {}) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: {
    name: SUP_POD,
    namespace: ns,
    uid: o.uid ?? UID_A,
    labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "supervisor", "homelab.ukyi.app/olive-target": "supervisor" },
    ownerReferences: o.owned === false ? [] : [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: SUP_RS, uid: RS_UID, controller: true }],
    ...(o.deleting || o.forced ? { deletionTimestamp: "2026-11-19T01:00:00Z", deletionGracePeriodSeconds: o.forced ? 0 : 30 } : {}),
  },
  spec: { containers: [{ name: "supervisor" }], terminationGracePeriodSeconds: 30 },
  status: { phase: o.phase ?? "Running", conditions: [{ type: "Ready", status: "True" }] },
});
const podList = (...items: unknown[]): Resp => json({ kind: "List", metadata: {}, items });

type World = {
  noNs?: string[];
  noDep?: string[];
  locks?: Record<string, Resp[]>;
  replicas?: Record<string, Resp[]>;
  pods?: Record<string, Resp[]>;
  extra?: Rule[];
  // --apply가 고정할 문맥. 대상별 읽기의 규칙을 기본 문맥과 이 문맥 양쪽에 둔다.
  ctx?: string;
  // 현관(봇) 파드 목록과 olive-stop status 응답. 없으면 봇 파드가 없다.
  botPods?: Resp;
  front?: Resp | Resp[];
};

// 현관(봇) 관리 진입점. status --apply만 고정 문맥으로 부른다.
const BOT_NS = "app-homelab-bot";
const BOT_POD = "homelab-bot-6f7c9d5b8-x2k4p";
const BOT_PODS = ["-n", BOT_NS, "get", "pods", "-l", "homelab.ukyi.app/app=homelab-bot", "-o", "json"];
const frontExecAt = (pin: string) => ["kubectl", pin, "-n", BOT_NS, "exec", BOT_POD, "-c", "app", "--request-timeout=20s", "--", "node", "/app/dist/src/admin-main.js", "olive-stop", "status"];
const botPodDoc = {
  metadata: { name: BOT_POD, namespace: BOT_NS, labels: { "homelab.ukyi.app/app": "homelab-bot" }, ownerReferences: [{ kind: "ReplicaSet", name: "homelab-bot-6f7c9d5b8" }] },
  status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
};
const botPod: Resp = json({ items: [botPodDoc] });
const frontReport = (result: string, extra: object = {}) => ({ stdout: `${JSON.stringify({ schema: "homelab-bot-admin/v1", command: "olive-stop status", result, ...extra })}\n` });
const ledger = (stop: object): Resp => frontReport("stop_status", { stop });
const recorded = (generation: number, phase: string) => ledger({ state: "recorded", generation, phase, stopped: phase !== "released" });

// 시험을 돌리는 기계의 machine-id와 같을 수 없는 값이라, 실제 하위 프로세스로 도는 stop verify는 언제나 "노드가 아님"이다.
const otherNode = json({ items: [{ metadata: { name: "other" }, status: { nodeInfo: { machineID: "f".repeat(32) } } }] });

function world(o: World = {}): Rule[] {
  const pin = `--context=${o.ctx ?? CTX}`;
  const rules: Rule[] = [...(o.extra ?? []), rule(CURRENT, { stdout: `${CTX}\n` })];
  rules.push(kubectlRule([pin, ...BOT_PODS], o.botPods ?? json({ items: [] })));
  if (o.front !== undefined) rules.push(rule(frontExecAt(pin), o.front));
  // 같은 답을 기본 문맥(plan)과 고정 문맥(--apply) 양쪽에 둔다. 응답 차례(Resp[])는 규칙마다 따로 센다.
  const both = (args: (string | RegExp)[], resp: Resp | Resp[]) => rules.push(kubectlRule(args, resp), kubectlRule([pin, ...args], resp));
  both(["get", "nodes", "-o", "json"], otherNode);
  for (const t of TARGETS) {
    both(["get", "namespaces", t.ns, "-o", "json"], o.noNs?.includes(t.ns) ? notFound : json({ kind: "Namespace", metadata: { name: t.ns } }));
    both(["-n", t.ns, "get", "deployments.apps", t.dep, "-o", "json"], o.noDep?.includes(t.id) ? notFound : (o.replicas?.[t.id] ?? [depDoc(t, 1), depDoc(t, 0)]));
    both(["-n", t.ns, "get", "resourcequotas", "olive-stop", "-o", "json"], o.locks?.[t.ns] ?? notFound);
    // 실제 API처럼 셀렉터에 맞는 파드만 돌려준다. 틀린 셀렉터는 빈 목록을 받아 남은 파드를 놓친다.
    const pods = o.pods?.[t.ns] ?? podList();
    both(["-n", t.ns, "get", "pods", "-l", deploymentSelector(t), "-o", "json"], pods);
    if (OLIVE_CHART_TARGETS.has(t.id)) both(["-n", t.ns, "get", "pods", "-l", `homelab.ukyi.app/olive-target=${t.id}`, "-o", "json"], pods);
    if (t.id === "supervisor") {
      both(["-n", t.ns, "get", "pods", "-l", ADMIN_SELECTOR, "-o", "json"], pods);
      rules.push(kubectlRule([pin, "-n", t.ns, "get", "deployments.apps", t.dep, "-o", "json"], depDoc(t, 1)));
    }
    both(["-n", t.ns, "get", "pods", "-l", /.+/, "-o", "json"], podList());
  }
  return rules;
}

const heldLocks = (): Record<string, Resp[]> => Object.fromEntries(NAMESPACES.map((ns) => [ns, [lockDoc(ns)]]));
const zeroed = (): Record<string, Resp[]> => Object.fromEntries(TARGETS.map((t) => [t.id, [depDoc(t, 0)]]));

const line = (c: Call) => c.argv.join(" ");
// stop status·stop verify는 현관에 exec하지 않는다(--apply를 받지 않는 읽기 동작). 접수는 status --apply로 본다.
const INTAKE_HINT = "접수(현관): 확인하지 못함. 정지 원장은 homelab olive status --apply로 본다";

// 모르는 플래그(--uids, --deep)와 틀린 조합은 공통 파서·run이 거절한다. 입력 값(UID)을 오류에 되찍지 않는다.
function expectUnsupportedWords(args: string[], message: string) {
  expect([args, message.includes(UID_A)]).toEqual([args, false]);
}

// 결과 객체를 직접 보는 시험은 같은 프로세스에서 명령을 돌린다.
async function direct(tokens: string[], rules: Rule[]) {
  const cmd = makeOlive();
  const t = testCtx("plan", rules);
  const r = await cmd.run(t.ctx, parseInput(allFlags(cmd), cmd.args, tokens));
  return { r, code: EXIT[r.status], body: r.body ?? "", ...t.calls() };
}

describe("plan", () => {
  test("plan: --apply 없이는 어떤 동작도 쓰기를 부르지 않는다", async () => {
    const cases: [string[], World][] = [
      [["status"], {}],
      [["stop", "status"], { locks: heldLocks(), replicas: zeroed() }],
      [["stop", "verify"], { locks: heldLocks(), replicas: zeroed() }],
      [["start"], { replicas: zeroed() }],
      [["start", "--verbose"], { replicas: zeroed() }],
      [["stop", "on"], {}],
      [["stop", "off"], { locks: heldLocks(), replicas: zeroed() }],
    ];
    for (const [args, w] of cases) {
      const r = await runCli(["olive", ...args, "--json"], world(w));
      expect([args, r.code]).toEqual([args, 0]);
      expectPlanReadOnly(r);
      expect([args, r.writes.length]).toEqual([args, 0]);
    }
  }, 60_000);

  test("읽기 동작에 --apply를 주면 사용법 오류이고 stop에 동작이 없어도 사용법 오류다", async () => {
    for (const args of [["stop", "status", "--apply"], ["stop", "verify", "--apply"], ["stop"], ["start", "on"], ["status", "--deep"], ["stop", "on", "--uids", UID_A]]) {
      const r = await runCli(["olive", ...args, "--json"], []);
      expect([args, r.code]).toEqual([args, 64]);
      expect(r.calls).toEqual([]);
      expectUnsupportedWords(args, r.json.error.message);
    }
  });

  test("런타임 대조는 없는 플래그라 사용법 오류이고 아무것도 읽지 않는다", async () => {
    for (const args of [["stop", "off", "--deep"], ["stop", "verify", "--deep"], ["stop", "verify", "--uids", UID_A]]) {
      const r = await runCli(["olive", ...args, "--json"], []);
      expect([args, r.code]).toEqual([args, 64]);
      expect(r.calls).toEqual([]);
      expectUnsupportedWords(args, r.json.error.message);
    }
  });

  test("start에 뒤 인자를 주거나 모르는 플래그를 주면 사용법 오류이고 아무것도 읽지 않는다", async () => {
    for (const args of [["start", "on"], ["start", "verify", "--apply"], ["stop", "on", "--uids", UID_A], ["status", "--uids", UID_A], ["stop", "status", "--deep"]]) {
      const r = await runCli(["olive", ...args, "--json"], []);
      expect([args, r.code]).toEqual([args, 64]);
      expect(r.calls).toEqual([]);
      expectUnsupportedWords(args, r.json.error.message);
    }
  });

  test("남은 동작의 출력·다음 행동과 도움말은 없는 명령·플래그를 안내하지 않는다", async () => {
    const gone = /--uids|--deep/;
    const runs = [
      await runCli(["olive", "status", "--json"], world()),
      await runCli(["olive", "status", "--apply", "--json"], world()),
      await runCli(["olive", "stop", "status", "--verbose", "--json"], world({ locks: { ...heldLocks(), sandbox: [notFound] }, replicas: zeroed() })),
      await runCli(["olive", "stop", "verify", "--json"], world({ locks: { ...heldLocks(), "olive-reader": [notFound] }, replicas: { ...zeroed(), reader: [depDoc(TARGETS[2], 1)] } })),
      await runCli(["olive", "stop", "verify", "--json"], world({ locks: heldLocks(), replicas: { ...zeroed(), reader: [depDoc(TARGETS[2], 1)] }, pods: { "olive-control": [podList(podDoc("olive-control", { deleting: true }))] } })),
      await runCli(["olive", "stop", "verify", "--json"], world({ locks: heldLocks(), replicas: zeroed(), pods: { "olive-control": [podList(podDoc("olive-control", { forced: true }))] } })),
      await runCli(["olive", "stop", "verify", "--json"], world({ noNs: NAMESPACES })),
    ];
    for (const [i, r] of runs.entries()) {
      const text = `${r.json.body ?? ""}\n${r.json.next ?? ""}\n${r.json.error?.next ?? ""}`;
      expect([i, text.match(gone)]).toEqual([i, null]);
    }
    const help = (await runCli(["olive", "-h"], [])).stdout.replace(/\s+/g, " ");
    expect(help.match(gone)).toBeNull();
    expect(help).toContain("stop on·stop off로 정지를 걸고 풉니다");
    expect(help).toContain("stop verify는 밖에서 실제로 걸린 자물쇠만 판독합니다");
  }, 60_000);
});

describe("stop status", () => {
  test("대상별 자물쇠·replicas·실행 파드 수를 읽기만 하고, 읽지 못하면 1이다", async () => {
    const r = await runCli(["olive", "stop", "status", "--verbose", "--json"], world({ locks: heldLocks(), replicas: zeroed() }));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(r.json.body).toContain("정지 중: 자물쇠 7/7곳 걸림");
    expect(r.json.body).toContain("supervisor olive-control/supervisor: replicas 0, 자물쇠 걸림, 실행 파드 0개");
    expect(r.json.body).toContain(INTAKE_HINT);
    const bad = await runCli(["olive", "stop", "status", "--json"], world({ locks: { ...heldLocks(), sandbox: [denied] }, replicas: zeroed() }));
    expect(bad.code).toBe(1);
    expect(bad.json.error.message).toContain("확인 실패");
  });

  test("자물쇠를 하나도 읽지 못하면 걸리지 않은 곳으로 세지 않고 미상으로 적으며 1이다", async () => {
    const locks = Object.fromEntries(NAMESPACES.map((ns) => [ns, [denied]]));
    for (const args of [["stop", "status"], ["stop", "verify"], ["status"]]) {
      const r = await runCli(["olive", ...args, "--json"], world({ locks, replicas: zeroed() }));
      expect([args, r.code]).toEqual([args, 1]);
      const text = `${r.json.error.message}\n${r.json.body}`;
      expect([args, text.includes("0/7곳 걸림")]).toEqual([args, false]);
      expect([args, text.includes("자물쇠 상태 미상 7곳")]).toEqual([args, true]);
    }
    const some = await runCli(["olive", "stop", "status", "--json"], world({ locks: { ...heldLocks(), sandbox: [denied] }, replicas: zeroed() }));
    expect(some.json.error.message).toContain("자물쇠 읽은 6곳 중 6곳 걸림, 미상 1곳");
  }, 30_000);
});

describe("stop verify", () => {
  const held = () => world({ locks: heldLocks(), replicas: zeroed() });

  test("기본 단계를 모두 확인했지만 노드가 아니면 정지됨(노드 미확인)이고, 읽기를 모두 한 문맥으로 한다", async () => {
    const r = await runCli(["olive", "stop", "verify", "--json"], held());
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(r.json.body).toContain("정지됨(노드 미확인)");
    expect(r.json.body).toContain("노드: 보지 않음(이 기계는 이 클러스터의 노드가 아니다)");
    expect(r.calls.map(line).filter((l) => l !== CURRENT.join(" ") && !l.startsWith(`kubectl ${PIN} `))).toEqual([]);
    expect(r.json.body).toContain(INTAKE_HINT);
    expect(r.json.body).not.toContain("관리 진입점이 아직 없다");
    expect(r.json.body).not.toContain("정지 완료");
  });

  test("기본 단계는 소멸 확인이고 replicas 유지는 보지 않는다고 말한다", async () => {
    const d = await direct(["stop", "verify"], held());
    expect(d.body).toContain("replicas가 0으로 유지되는지는 보지 않는다");
  });

  test("기본 단계: 자물쇠가 빠졌거나 강제 삭제 중이면 1, 파드가 남았으면 3, 읽지 못하면 1이다", async () => {
    const noLock = await direct(["stop", "verify"], world({ locks: { ...heldLocks(), sandbox: [notFound] }, replicas: zeroed() }));
    expect([noLock.code, noLock.body.includes("차단 미완")]).toEqual([1, true]);
    const forced = await direct(["stop", "verify"], world({ locks: heldLocks(), replicas: zeroed(), pods: { "olive-control": [podList(podDoc("olive-control", { forced: true }))] } }));
    expect([forced.code, forced.body.includes("강제 삭제 중")]).toEqual([1, true]);
    const left = await direct(["stop", "verify"], world({ locks: heldLocks(), replicas: zeroed(), pods: { "olive-control": [podList(podDoc("olive-control", { deleting: true }))] } }));
    expect([left.code, left.body.includes("종료 대기")]).toEqual([3, true]);
    const unread = await direct(["stop", "verify"], world({ locks: heldLocks(), replicas: zeroed(), pods: { sandbox: [denied] } }));
    expect([unread.code, unread.body.includes("확인 실패")]).toEqual([1, true]);
  });

  test("강제 삭제 중인 파드를 보면 1이고 그 파드를 적은 채 목록에서 사라진 뒤 노드에서 다시 보라고 한다", async () => {
    const r = await runCli(["olive", "stop", "verify", "--json"], world({ locks: heldLocks(), replicas: zeroed(), pods: { "olive-control": [podList(podDoc("olive-control", { forced: true }))] } }));
    expect(r.code).toBe(1);
    expect(r.json.body).toContain(`강제 삭제 중인 파드: olive-control/${SUP_POD}(UID ${UID_A})`);
    expect(r.json.next).toContain("파드가 목록에서 사라진 뒤 노드에서 다시: homelab olive stop verify");
    expect(r.json.body).toContain("노드: 보지 않음(Kubernetes에서 정지를 확인한 뒤에만 본다)");
    expect(r.json.body).not.toContain("정지됨");
  });

  test("자물쇠가 없는 대상에는 자물쇠가 새 파드를 막고 있다고 쓰지 않는다", async () => {
    const replicas = { ...zeroed(), reader: [depDoc(TARGETS[2], 1)] };
    const open = await runCli(["olive", "stop", "verify", "--json"], world({ locks: { ...heldLocks(), "olive-reader": [notFound] }, replicas }));
    expect(open.code).toBe(1);
    expect(open.json.error.message).toContain("차단 미완");
    expect(open.json.body).toContain("주의: replicas가 0이 아닌 대상 reader");
    expect(open.json.body).not.toContain("자물쇠가 새 파드만 막고 있다");
    const locked = await runCli(["olive", "stop", "verify", "--json"], world({ locks: heldLocks(), replicas }));
    expect(locked.json.body).toContain("이 가운데 reader는 자물쇠가 새 파드만 막고 있다");
  });

  test("대상 네임스페이스가 전부 없으면 정지됨이 아니고 1이다", async () => {
    const verify = await runCli(["olive", "stop", "verify", "--json"], world({ noNs: NAMESPACES }));
    expect(verify.code).toBe(1);
    expect(verify.json.error.message).toContain("확인할 네임스페이스가 하나도 없다");
    expect(verify.json.body).not.toContain("정지됨(노드 미확인)");
  });

  test("자물쇠가 모두 걸리고 파드가 없어도 작성 대상의 Deployment가 없으면 두 stop 조회 모두 1이고 정지됨이 아니다", async () => {
    const blind = () => world({ locks: heldLocks(), replicas: zeroed(), noDep: ["writer"] });
    const status = await runCli(["olive", "stop", "status", "--json"], blind());
    expect(status.code).toBe(1);
    expect(status.json.error.message).toContain("파드를 식별할 수 없는 대상");
    const verify = await runCli(["olive", "stop", "verify", "--json"], blind());
    expect(verify.code).toBe(1);
    expect(verify.json.error.message).toContain("파드를 식별할 수 없는 대상");
    expect(verify.json.body).not.toContain("정지됨");
  });

  test("작성 대상의 Deployment가 있으면 그 셀렉터로 남은 파드를 찾는다", async () => {
    const r = await runCli(["olive", "stop", "verify", "--json"], world({ locks: heldLocks(), replicas: zeroed(), pods: { sandbox: [podList(podDoc("sandbox"))] } }));
    expect(r.code).toBe(3);
    expect(r.json.body).toContain("실행 파드 1개");
    expect(r.calls.some((c) => c.argv.includes("app=worker-task"))).toBe(true);
  });

  test("끝난 파드라도 강제 삭제 표식을 먼저 본다", async () => {
    const r = await runCli(["olive", "stop", "verify", "--json"], world({ locks: heldLocks(), replicas: zeroed(), pods: { "olive-control": [podList(podDoc("olive-control", { forced: true, phase: "Succeeded" }))] } }));
    expect(r.code).toBe(1);
    expect(r.json.error.message).toContain("강제 삭제");
    expect(r.json.body).not.toContain("정지됨(노드 미확인)");
  });
});

describe("status", () => {
  const execAt = (pin: string[], name: string) => ["kubectl", ...pin, "-n", "olive-control", "exec", name, "-c", "supervisor", "--request-timeout=20s", "--", "bun", "src/main/admin.ts", "status"];
  const execArgv = execAt([], SUP_POD);
  const applyExec = execAt([PIN], SUP_POD);
  const TARGET = `대상: 문맥 ${CTX}, 감독 파드 olive-control/${SUP_POD}`;
  const rs = json({ apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: SUP_RS, namespace: "olive-control", uid: RS_UID, ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "supervisor", uid: DEPLOY_UID, controller: true }] } });
  const report = JSON.stringify({ schema: "olive-supervisor-status/v1", alive: true, queued: 2, running: 1, diagnosis: "active", stop: "none", stopGeneration: 4, intakeOpen: true });
  const supervisor = (resp: Resp, pod: PodOpts = {}): World => ({
    replicas: { supervisor: [depDoc(TARGETS[0], 1)] },
    pods: { "olive-control": [podList(podDoc("olive-control", pod))] },
    extra: [kubectlRule(["-n", "olive-control", "get", "replicasets.apps", SUP_RS, "-o", "json"], rs), kubectlRule([PIN, "-n", "olive-control", "get", "replicasets.apps", SUP_RS, "-o", "json"], rs), rule(applyExec, resp)],
  });
  const execCalls = (r: { calls: Call[] }) => r.calls.filter((c) => c.argv.includes("exec"));

  test("status: plan에서는 감독에 exec하지 않고, --apply에서만 감독 줄을 낸다", async () => {
    const plan = await runCli(["olive", "status", "--json"], world(supervisor({ stdout: report })));
    expect(plan.code).toBe(0);
    expectPlanReadOnly(plan);
    expect(execCalls(plan)).toEqual([]);
    expect(plan.json.body).toContain(`대상 파드 ${SUP_POD}`);
    expect(plan.json.body).toContain(execArgv.join(" "));
    expect(plan.json.body).not.toContain("대기 2");
    expect(plan.json.next).toBe("homelab olive status --apply");

    const applied = await runCli(["olive", "status", "--apply", "--json"], world(supervisor({ stdout: report })));
    expect(applied.code).toBe(0);
    expect(execCalls(applied).map((c) => c.argv)).toEqual([applyExec]);
    expect(applied.json.body.split("\n").slice(1, 3)).toEqual([TARGET, "감독: 살아 있음, 대기 2, 실행 1, 자동 진단 잠시 멈춤 없음, 정지 none(세대 4), 접수 열림"]);

    const paused = await runCli(["olive", "status", "--apply", "--json"], world(supervisor({ stdout: report.replace('"diagnosis":"active"', '"diagnosis":"paused"') })));
    expect(paused.json.body.split("\n")[2]).toBe("감독: 살아 있음, 대기 2, 실행 1, 자동 진단 잠시 멈춤 있음, 정지 none(세대 4), 접수 열림");
  });

  test("감독의 꺼짐·대조 실패·결과 미상을 서로 다른 말로 낸다", async () => {
    const off = await runCli(["olive", "status", "--apply", "--json"], world({}));
    expect(off.code).toBe(0);
    expect(off.json.body).toContain("감독: 꺼져 있음(파드 없음)");

    const stranger = await runCli(["olive", "status", "--apply", "--json"], world(supervisor({ stdout: report }, { owned: false })));
    expect(stranger.code).toBe(1);
    expect(stranger.json.body).toContain("감독: 대조 실패");
    expect(execCalls(stranger)).toEqual([]);

    const unknown = await runCli(["olive", "status", "--apply", "--json"], world(supervisor({ sleepMs: 3_500 })));
    expect(unknown.code).toBe(1);
    expect(unknown.json.body).toContain("감독: 결과 미상");
    expect(unknown.json.body).not.toContain("꺼져 있음");
  }, 30_000);

  test("status --apply: 감독 진입점의 종료 코드를 CLI 공통 규칙으로 옮긴다(3 모름은 대기, 1·64는 실패)", async () => {
    const entryExit = (code: number, line: string): Resp => ({ code, stderr: `${line}\ncommand terminated with exit code ${code}\n` });
    const rows: [string, Resp, number, string, string][] = [
      ["3 restore_not_done", entryExit(3, "olive admin: 상태 모름: 감독이 복원을 마치지 않았다(restore_not_done)"), 3, "감독: 상태 모름(복원 전, restore_not_done)", "현관(O08)이 붙기 전에는 감독이 복원을 마치지 않아 다시 불러도 3이다. 현관이 붙은 뒤 다시: homelab olive status --apply"],
      ["1 no_socket", entryExit(1, "olive admin: 상태 모름: 감독에 닿지 못했다(no_socket)"), 1, "감독: 닿지 못함(no_socket)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["1 timeout", entryExit(1, "olive admin: 상태 모름: 감독의 답을 받지 못했다(timeout)"), 1, "감독: 답을 받지 못함(timeout)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["1 ledger_unreadable", entryExit(1, "olive admin: 상태 모름: 감독이 상태를 읽지 못했다(ledger_unreadable)"), 1, "감독: 상태를 읽지 못함(ledger_unreadable)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["1 busy", entryExit(1, "olive admin: 감독이 요청을 거절했다(busy)"), 1, "감독: 요청 거절(busy)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["1 계정 명령의 거절", entryExit(1, "olive admin: 감독이 요청을 거절했다(account_waiting)"), 1, "감독: 관리 진입점이 실패했다(종료 코드 1)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["1 주어가 계정", entryExit(1, "olive admin: 계정 모름: 감독의 답을 받지 못했다(timeout)"), 1, "감독: 관리 진입점이 실패했다(종료 코드 1)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["1 사유 꼴이 다름", entryExit(1, "olive admin: canary-raw-output-7f3a"), 1, "감독: 관리 진입점이 실패했다(종료 코드 1)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["64 사용법", entryExit(64, "olive admin: 사용법: bun src/main/admin.ts status | test-job"), 1, "감독: 관리 진입점이 요청을 받지 않았다(종료 코드 64, CLI와 감독 이미지의 판이 다를 수 있다)", "homelab olive status --verbose로 대상별 상태를 본다"],
      ["5 모르는 코드", entryExit(5, "olive admin: 감독이 요청을 거절했다(busy)"), 1, "감독: 관리 진입점이 실패했다(종료 코드 5)", "homelab olive status --verbose로 대상별 상태를 본다"],
    ];
    for (const [name, resp, code, sup, next] of rows) {
      const r = await runCli(["olive", "status", "--apply", "--json"], world(supervisor(resp)));
      expect([name, r.code]).toEqual([name, code]);
      expect([name, r.json.body.split("\n")[0].endsWith(sup)]).toEqual([name, true]);
      expect([name, r.json.next]).toEqual([name, next]);
      expect([name, execCalls(r).length]).toEqual([name, 1]);
      expect([name, `${r.stdout}${r.stderr}`.includes("canary-raw-output-7f3a")]).toEqual([name, false]);
    }
  }, 60_000);

  test("status --apply: 둘째 줄이 실제로 exec한 문맥과 감독 파드다(계획과 다른 문맥·파드)", async () => {
    const otherCtx = "lab two";
    const otherPod = "supervisor-7c9d8f6b5-z9z9z";
    const pin = `--context=${otherCtx}`;
    const base = podDoc("olive-control");
    const moved = (resp: Resp): World => ({
      ctx: otherCtx,
      replicas: { supervisor: [depDoc(TARGETS[0], 1)] },
      pods: { "olive-control": [podList(base)] },
      extra: [
        rule(CURRENT, { stdout: `${otherCtx}\n` }),
        kubectlRule([pin, "-n", "olive-control", "get", "pods", "-l", ADMIN_SELECTOR, "-o", "json"], podList({ ...base, metadata: { ...base.metadata, name: otherPod } })),
        kubectlRule([pin, "-n", "olive-control", "get", "deployments.apps", "supervisor", "-o", "json"], depDoc(TARGETS[0], 1)),
        kubectlRule([pin, "-n", "olive-control", "get", "replicasets.apps", SUP_RS, "-o", "json"], rs),
        rule(execArgv, { stdout: report }),
        rule(execAt([pin], otherPod), resp),
      ],
    });
    const rows: [string, Resp, number][] = [
      ["0 상태", { stdout: report }, 0],
      ["1 busy", { code: 1, stderr: "olive admin: 감독이 요청을 거절했다(busy)\ncommand terminated with exit code 1\n" }, 1],
      ["시간 초과", { sleepMs: 3_500 }, 1],
    ];
    for (const [name, resp, code] of rows) {
      const r = await runCli(["olive", "status", "--apply", "--json"], world(moved(resp)));
      expect([name, r.code]).toEqual([name, code]);
      expect([name, r.json.body.split("\n")[1]]).toEqual([name, `대상: 문맥 "lab two", 감독 파드 olive-control/${otherPod}`]);
      expect([name, execCalls(r).map((c) => c.argv)]).toEqual([name, [execAt([pin], otherPod)]]);
    }
  }, 60_000);

  test("status --apply: 문맥을 정하지 못하면 감독에 exec하지 않고 대상 줄도 없다", async () => {
    const r = await runCli(["olive", "status", "--apply", "--json"], world({ ...supervisor({ stdout: report }), extra: [rule(CURRENT, { code: 1, stderr: "error: current-context is not set\n" }), ...(supervisor({ stdout: report }).extra ?? []), rule(execArgv, { stdout: report })] }));
    expect(r.code).toBe(1);
    expect(execCalls(r)).toEqual([]);
    expect(r.json.body).not.toContain("대상:");
    expect(r.json.body).toContain("kubectl 문맥을 정하지 못했다");
  });

  test("status --apply: exec 뒤의 실패(응답 꼴이 다름, 원격 코드 없는 kubectl 실패)도 둘째 줄에 대상을 보이고 감독 줄·종료 코드는 같다", async () => {
    const rows: [string, Resp][] = [
      ["응답 꼴이 다름", { stdout: "{}\n" }],
      ["원격 코드 없는 kubectl 실패", { code: 1, stderr: "Error from server (Forbidden): canary-raw-output-7f3a\n" }],
    ];
    for (const [name, resp] of rows) {
      const r = await runCli(["olive", "status", "--apply", "--json"], world(supervisor(resp)));
      expect([name, r.code]).toEqual([name, 1]);
      expect([name, r.json.body.split("\n").slice(1, 3)]).toEqual([name, [TARGET, "감독: 관리 진입점이 실패했거나 응답 꼴이 다르다"]]);
      expect([name, r.json.next]).toEqual([name, "homelab olive status --verbose로 대상별 상태를 본다"]);
      expect([name, execCalls(r).map((c) => c.argv)]).toEqual([name, [applyExec]]);
      expect([name, `${r.stdout}${r.stderr}`.includes("canary-raw-output-7f3a")]).toEqual([name, false]);
    }
  }, 30_000);

  test("status --apply: exec 전의 탐색 실패는 대상 줄이 없다", async () => {
    const r = await runCli(["olive", "status", "--apply", "--json"], world({ ...supervisor({ stdout: report }), extra: [kubectlRule([PIN, "-n", "olive-control", "get", "pods", "-l", ADMIN_SELECTOR, "-o", "json"], denied), ...(supervisor({ stdout: report }).extra ?? [])] }));
    expect(r.code).toBe(1);
    expect(execCalls(r)).toEqual([]);
    expect(r.json.body).not.toContain("대상:");
    expect(r.json.body).toContain("감독: 관리 진입점이 실패했거나 응답 꼴이 다르다");
  });

  test("status --apply: 문맥을 한 번 정해 대상별 읽기와 감독 호출을 모두 그 문맥으로 한다(그사이 기본 문맥이 바뀌어도)", async () => {
    // 기본 문맥(고정하지 않은 호출)에서는 자물쇠가 모두 걸린 다른 클러스터처럼 답한다. 고정한 문맥의 자물쇠는 없다.
    const elsewhere = NAMESPACES.map((ns) => kubectlRule(["-n", ns, "get", "resourcequotas", "olive-stop", "-o", "json"], lockDoc(ns)));
    const r = await runCli(["olive", "status", "--apply", "--json"], world({ ...supervisor({ stdout: report }), extra: [rule(CURRENT, [{ stdout: `${CTX}\n` }, { stdout: "lab two\n" }]), ...elsewhere, ...(supervisor({ stdout: report }).extra ?? [])] }));
    expect(r.code).toBe(0);
    const kubectl = r.calls.filter((c) => c.argv[0] === "kubectl");
    expect(kubectl.filter((c) => line(c) === CURRENT.join(" ")).length).toBe(1);
    expect(kubectl.filter((c) => line(c) !== CURRENT.join(" ") && c.argv[1] !== PIN).map(line)).toEqual([]);
    expect(r.json.body.split("\n")[0]).toStartWith("정지 아님: 자물쇠 0/7곳 걸림");
    expect(r.json.body.split("\n")[1]).toBe(TARGET);
  });

  test("status --apply: 문맥을 정하지 못하면 대상별 읽기도 하지 않고, 대상 조회가 실패할 자리여도 안내는 문맥 확인 뒤 status --apply다", async () => {
    const r = await runCli(["olive", "status", "--apply", "--json"], world({ replicas: { diagnosis: [denied] }, extra: [rule(CURRENT, { code: 1, stderr: "error: current-context is not set\n" })] }));
    expect(r.code).toBe(1);
    expect(r.calls.map(line)).toEqual([CURRENT.join(" ")]);
    expect(r.json.body).toContain("kubectl 문맥을 정하지 못했다");
    expect(r.json.body).not.toContain("대상:");
    expect(r.json.next).toBe("kubectl config current-context로 문맥을 확인한 뒤 다시: homelab olive status --apply");
  });

  test("status: 없는 대상은 없음이고 실패가 아니다", async () => {
    const r = await runCli(["olive", "status", "--verbose", "--json"], world({ noNs: ["olive-session", "olive-reader"], noDep: ["writer"] }));
    expect(r.code).toBe(0);
    expect(r.json.body).toContain("session olive-session/session: 네임스페이스 없음");
    expect(r.json.body).toContain("writer sandbox/worker-task: Deployment 없음");
  });

  test("status: 기본 출력에 관측한 replicas를 넣고 없는 대상과 미상을 구별한다", async () => {
    const seen = await runCli(["olive", "status", "--json"], world({ replicas: { ...zeroed(), supervisor: [depDoc(TARGETS[0], 1)] }, noNs: ["olive-session"], noDep: ["reader"] }));
    expect(seen.code).toBe(0);
    expect(seen.json.body).toContain("replicas: supervisor 1, diagnosis 0, reader 없음, session 없음, author 0, reviewer 0, writer 0");
    const unread = await runCli(["olive", "status", "--json"], world({ replicas: { ...zeroed(), diagnosis: [denied] } }));
    expect(unread.code).toBe(1);
    expect(unread.json.body).toContain("diagnosis 미상");
  });

  test("status: Deployment가 없어 파드를 식별할 수 없는 대상은 0개로 세지 않고 미상으로 적는다", async () => {
    const r = await runCli(["olive", "status", "--json"], world({ replicas: zeroed(), noDep: ["writer"] }));
    expect(r.code).toBe(0);
    expect(r.json.body).toContain("식별할 수 없는 대상 1곳");
  });

  test("전부 읽지 못하면 0개로 시작하지 않고 개수 미상이다", async () => {
    const pods = Object.fromEntries(NAMESPACES.map((ns) => [ns, [denied]]));
    const r = await runCli(["olive", "status", "--json"], world({ replicas: zeroed(), pods }));
    expect(r.code).toBe(1);
    expect(r.json.error.message).toContain("실행 파드 개수 미상");
    expect(r.json.error.message).not.toContain("실행 파드 0개");
  });

  test("일부만 읽으면 읽은 수와 미상 수를 가른다", async () => {
    const r = await runCli(["olive", "status", "--json"], world({ replicas: zeroed(), pods: { sandbox: [denied] } }));
    expect(r.code).toBe(1);
    expect(r.json.error.message).toContain("읽은 대상 6곳의 실행 파드 0개");
    expect(r.json.error.message).toContain("읽지 못한 대상 1곳");
  });

  test("읽지 못한 대상은 없음으로 바꾸지 않고 1이다", async () => {
    const r = await runCli(["olive", "status", "--verbose", "--json"], world({ pods: { sandbox: [denied] } }));
    expect(r.code).toBe(1);
    expect(r.json.error.message).toContain("확인 실패");
    expect(r.json.body).toContain("읽지 못한 대상 1곳");
  });

  test("삭제 중과 강제 삭제 중을 구별해 센다", async () => {
    const pods = { "olive-control": [podList(podDoc("olive-control", { deleting: true }), podDoc("olive-control", { uid: UID_B, forced: true }))] };
    const r = await runCli(["olive", "status", "--json"], world({ pods }));
    expect(r.json.body).toContain("실행 파드 2개(삭제 중 1개, 강제 삭제 중 1개)");
  });

  test("끝난 파드는 실행 파드로 세지 않는다", async () => {
    const pods = { "olive-control": [podList(podDoc("olive-control", { phase: "Succeeded" }))] };
    const r = await runCli(["olive", "status", "--json"], world({ pods }));
    expect(r.json.body).toContain("실행 파드 0개");
  });

  const withFront = (front: Resp, sup: World = supervisor({ stdout: report })): World => ({ ...sup, botPods: botPod, front });
  // 본문: 머리, 대상, 감독, 접수 차례다.
  const frontLine = (r: { json: any }) => r.json.body.split("\n")[3];

  test("status --apply: 접수 줄은 현관 정지 원장을 읽어 보인다(세대·단계)", async () => {
    const rows: [string, Resp, string][] = [
      ["absent", ledger({ state: "absent" }), "접수(현관): 열림(정지 기록 없음)"],
      ["stopped", recorded(7, "stopped"), "접수(현관): 정지 중(세대 7)"],
      ["stop_prepared", recorded(8, "stop_prepared"), "접수(현관): 닫힘, 정지 준비 중(세대 8, 확정 전)"],
      ["release_prepared", recorded(7, "release_prepared"), "접수(현관): 풀기 준비 중(세대 7, 아직 정지)"],
      ["released", recorded(7, "released"), "접수(현관): 열림(세대 7 정지를 풀었다)"],
    ];
    for (const [name, front, want] of rows) {
      const r = await runCli(["olive", "status", "--apply", "--json"], world(withFront(front)));
      expect([name, r.code]).toEqual([name, 0]);
      expect([name, frontLine(r)]).toEqual([name, want]);
      expect([name, r.json.body.split("\n")[0]]).toEqual([name, expect.stringMatching(/^정지 아님: 자물쇠 0\/7곳 걸림/)]);
      expect([name, execCalls(r).map((c) => c.argv)]).toEqual([name, [applyExec, frontExecAt(PIN)]]);
    }
  }, 30_000);

  test("status --apply: 접수 줄은 정지 판정(자물쇠·파드)과 섞지 않는다", async () => {
    const r = await runCli(["olive", "status", "--apply", "--json"], world({ ...withFront(ledger({ state: "absent" }), supervisor({ stdout: report })), locks: heldLocks() }));
    expect(r.code).toBe(0);
    expect(r.json.body.split("\n")[0]).toStartWith("정지 중: 자물쇠 7/7곳 걸림");
    expect(frontLine(r)).toBe("접수(현관): 열림(정지 기록 없음)");
  }, 30_000);

  test("status --apply: 현관을 읽지 못하면 접수만 확인하지 못함이고 종료 코드는 그대로다", async () => {
    const shape = "접수(현관): 확인하지 못함(현관 관리 진입점이 실패했거나 응답 꼴이 다르다)";
    const noPod = "접수(현관): 확인하지 못함(봇 파드를 하나로 정하지 못했다: 없음, 여럿, 또는 목록을 읽지 못함)";
    const rows: [string, World, string][] = [
      ["봇 파드 없음", supervisor({ stdout: report }), noPod],
      ["봇 파드 둘", { ...supervisor({ stdout: report }), botPods: json({ items: [botPodDoc, { ...botPodDoc, metadata: { ...botPodDoc.metadata, name: "homelab-bot-6f7c9d5b8-z9q1w" } }] }) }, noPod],
      ["봇 파드 목록 실패", { ...supervisor({ stdout: report }), botPods: { code: 1, stderr: "Error from server (Forbidden): canary-raw-output-7f3a\n" } }, noPod],
      ["옛 이미지 64", withFront({ ...frontReport("usage"), code: 64, stderr: "command terminated with exit code 64\n" }), "접수(현관): 확인하지 못함(봇이 정지 원장 명령을 받지 않았다. 봇 이미지와 이 CLI의 판이 다를 수 있다)"],
      ["unreadable", withFront({ ...frontReport("unreadable"), code: 1, stderr: "command terminated with exit code 1\n" }), "접수(현관): 확인하지 못함(현관이 정지 원장을 읽지 못했다)"],
      ["failed", withFront({ ...frontReport("failed"), code: 1 }), shape],
      ["세대 0", withFront(ledger({ state: "recorded", generation: 0, phase: "stopped", stopped: true })), shape],
      ["모르는 단계", withFront(ledger({ state: "recorded", generation: 3, phase: "paused", stopped: true })), shape],
      ["stopped와 단계가 어긋남", withFront(ledger({ state: "recorded", generation: 3, phase: "released", stopped: true })), shape],
      ["모르는 칸", withFront(ledger({ state: "absent", note: "canary-raw-output-7f3a" })), shape],
      ["모르는 state", withFront(ledger({ state: "unreadable" })), shape],
      ["stop 칸 없음", withFront(frontReport("stop_status")), shape],
      ["원장 결과가 아님", withFront(frontReport("not_stopped", { stop: { state: "absent" } })), shape],
      ["원격 코드 없는 kubectl 실패", withFront({ code: 1, stderr: "Error from server (Forbidden): canary-raw-output-7f3a\n" }), shape],
      ["시간 초과", withFront({ sleepMs: 3_500 }), "접수(현관): 확인하지 못함(시간 초과, 결과 미상)"],
    ];
    for (const [name, w, want] of rows) {
      const r = await runCli(["olive", "status", "--apply", "--json"], world(w));
      expect([name, r.code]).toEqual([name, 0]);
      expect([name, r.json.status]).toEqual([name, "done"]);
      expect([name, frontLine(r)]).toEqual([name, want]);
      expect([name, r.json.body.split("\n")[0]]).toEqual([name, expect.stringMatching(/^정지 아님: 자물쇠 0\/7곳 걸림/)]);
      expect([name, `${r.stdout}${r.stderr}`.includes("canary-raw-output-7f3a")]).toEqual([name, false]);
    }
  }, 90_000);

  test("status --apply: 감독이 대기(3)·실패(1)일 때 현관을 읽지 못해도 그 코드 그대로다", async () => {
    const entryExit = (code: number, words: string): Resp => ({ code, stderr: `${words}\ncommand terminated with exit code ${code}\n` });
    const waiting = await runCli(["olive", "status", "--apply", "--json"], world(withFront({ ...frontReport("unreadable"), code: 1 }, supervisor(entryExit(3, "olive admin: 상태 모름: 감독이 복원을 마치지 않았다(restore_not_done)")))));
    expect(waiting.code).toBe(3);
    expect(frontLine(waiting)).toBe("접수(현관): 확인하지 못함(현관이 정지 원장을 읽지 못했다)");
    const failed = await runCli(["olive", "status", "--apply", "--json"], world(withFront(recorded(2, "stopped"), supervisor(entryExit(1, "olive admin: 감독이 요청을 거절했다(busy)")))));
    expect(failed.code).toBe(1);
    expect(frontLine(failed)).toBe("접수(현관): 정지 중(세대 2)");
  }, 30_000);

  test("status --apply --verbose: 현관에 exec한 파드를 대상 줄 꼴로 한 줄 더 보이고 기본 출력에는 없다", async () => {
    const frontTarget = `대상: 문맥 ${CTX}, 현관 파드 ${BOT_NS}/${BOT_POD}`;
    const long = await runCli(["olive", "status", "--apply", "--verbose", "--json"], world(withFront(recorded(2, "stopped"))));
    expect(long.code).toBe(0);
    expect(long.json.body.split("\n").slice(3, 5)).toEqual(["접수(현관): 정지 중(세대 2)", frontTarget]);
    const short = await runCli(["olive", "status", "--apply", "--json"], world(withFront(recorded(2, "stopped"))));
    expect(short.json.body).not.toContain("현관 파드");
    expect(short.json.body.split("\n").length).toBe(long.json.body.split("\n").length - 1 - TARGETS.length);
    // exec 뒤에 실패해도 exec한 파드를 보인다.
    const failed = await runCli(["olive", "status", "--apply", "--verbose", "--json"], world(withFront({ ...frontReport("failed"), code: 1 })));
    expect(failed.json.body).toContain(frontTarget);
    // 파드를 하나로 정하지 못하면 exec하지 않아 현관 대상 줄이 없다.
    const none = await runCli(["olive", "status", "--apply", "--verbose", "--json"], world(supervisor({ stdout: report })));
    expect(none.json.body).not.toContain("현관 파드");
  }, 30_000);

  test("status plan: 현관에 exec하지 않고 접수 줄은 --apply로 읽는다고 말한다", async () => {
    const r = await runCli(["olive", "status", "--json"], world(withFront(recorded(2, "stopped"))));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(r.json.body).toContain("접수(현관): --apply로 정지 원장을 읽는다");
    expect(r.calls.some((c) => c.argv.includes(BOT_NS))).toBe(false);
  });

  test("status --apply는 감독·현관 exec 둘 말고 쓰기·삭제 호출이 없고 가짜 시크릿이 출력에 없다", async () => {
    const r = await runCli(["olive", "status", "--apply"], world(withFront(recorded(2, "stopped"))));
    for (const c of r.calls) expect([line(c), /--force|--grace-period|delete pods?\b|\bscale\b|\bcreate\b/.test(line(c))]).toEqual([line(c), false]);
    expect(r.writes.map((c) => c.argv)).toEqual([applyExec, frontExecAt(PIN)]);
    expectNoSecrets(r);
  }, 30_000);
});

describe("start", () => {
  const SUP = TARGETS[0];
  const DIAG = TARGETS[1];
  const READER = TARGETS[2];
  const SES = TARGETS[3];
  const AUTHOR = TARGETS[4];
  const REVIEWER = TARGETS[5];
  // 진단 실행기의 start는 진단을 켜고 끄는 PR이 바꾼다. 어느 값에서도 같은 시험이 돌도록 표를 직접 읽고, startWorld의 진단은 따로 주지 않으면
  // 이미 켜져 준비된 대상이다(쓸 것이 없다). diag(글)은 켤 수 있는 대상을 이름으로 적는 줄에서 진단 몫이고, 자리는 표의 차례(감독, 진단, 세션, 작성, 리뷰)다.
  // 작성과 리뷰도 따로 주지 않으면 이미 켜져 준비된 대상이라 쓸 것이 없다.
  const DIAG_STARTABLE = (Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "platform", "olive", "targets.yaml"), "utf8")) as { targets: { id: string; start: boolean }[] }).targets.some((t) => t.id === "diagnosis" && t.start);
  const diag = (s: string) => (DIAG_STARTABLE ? s : "");
  const MARK_ARG = `${STARTED_MARK}=${STARTED_MARK_VALUE}`;
  const annotateArgsOf = (t: (typeof TARGETS)[number]) => [PIN, "annotate", "namespaces", t.ns, MARK_ARG, "--overwrite"];
  const scaleArgsOf = (t: (typeof TARGETS)[number]) => [PIN, "-n", t.ns, "scale", "deployments.apps", t.dep, "--replicas=1"];
  const nsGetOf = (t: (typeof TARGETS)[number]) => ["get", "namespaces", t.ns, "-o", "json"];
  const depGetOf = (t: (typeof TARGETS)[number]) => ["-n", t.ns, "get", "deployments.apps", t.dep, "-o", "json"];
  const annotateArgs = annotateArgsOf(SUP);
  const scaleArgs = scaleArgsOf(SUP);
  // mark: 표식 값(없으면 annotation 없음). ready: 컨트롤러가 지금 세대를 봤고 준비된 파드가 1개다.
  const nsDocOf = (t: (typeof TARGETS)[number], mark?: string) => json({ kind: "Namespace", metadata: { name: t.ns, ...(mark === undefined ? {} : { annotations: { [STARTED_MARK]: mark } }) } });
  const depOf = (t: (typeof TARGETS)[number], replicas: number, ready = false, deleting = false) =>
    json({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: t.dep, namespace: t.ns, uid: DEPLOY_UID, generation: 3, ...(deleting ? { deletionTimestamp: "2026-12-01T00:00:00Z" } : {}) },
      spec: { replicas, selector: { matchLabels: podLabels(t) } },
      status: { observedGeneration: 3, readyReplicas: ready ? 1 : 0 },
    });
  const nsDoc = (mark?: string) => nsDocOf(SUP, mark);
  const dep = (replicas: number, ready = false, deleting = false) => depOf(SUP, replicas, ready, deleting);
  // ns·dep는 --apply의 읽기 차례(쓰기 전, 쓴 뒤)이고 plan은 첫 응답을 쓴다.
  // session: 세션 대상의 ns·dep 응답. 없으면 세션 값을 켜지 않은 클러스터(세션 네임스페이스 없음)다.
  type Side = { ns: Resp[]; dep?: Resp[]; annotate?: Resp; scale?: Resp };
  type Start = { ns?: Resp[]; dep?: Resp[]; annotate?: Resp; scale?: Resp; locks?: Record<string, Resp[]>; extra?: Rule[]; diagnosis?: Side; session?: Side; author?: Side; reviewer?: Side };
  const sideRules = (t: (typeof TARGETS)[number], s: Side): Rule[] => [
    kubectlRule(nsGetOf(t), s.ns[0]),
    kubectlRule([PIN, ...nsGetOf(t)], s.ns),
    kubectlRule(depGetOf(t), (s.dep ?? [notFound])[0]),
    kubectlRule([PIN, ...depGetOf(t)], s.dep ?? [notFound]),
    kubectlRule(annotateArgsOf(t), s.annotate ?? {}),
    kubectlRule(scaleArgsOf(t), s.scale ?? {}),
  ];
  const startWorld = (s: Start = {}) =>
    world({
      locks: s.locks,
      extra: [
        ...(s.extra ?? []),
        ...sideRules(SUP, { ns: s.ns ?? [nsDoc(), nsDoc("true")], dep: s.dep ?? [dep(0), dep(1, true)], annotate: s.annotate, scale: s.scale }),
        ...sideRules(DIAG, s.diagnosis ?? { ns: [nsDocOf(DIAG, "true")], dep: [depOf(DIAG, 1, true)] }),
        ...sideRules(SES, s.session ?? { ns: [notFound] }),
        ...sideRules(AUTHOR, s.author ?? { ns: [nsDocOf(AUTHOR, "true")], dep: [depOf(AUTHOR, 1, true)] }),
        ...sideRules(REVIEWER, s.reviewer ?? { ns: [nsDocOf(REVIEWER, "true")], dep: [depOf(REVIEWER, 1, true)] }),
      ],
    });
  const writes = (r: { writes: Call[] }) => r.writes.map((c) => c.argv);
  const ANNOTATE = kubectlArgv(annotateArgs);
  const SCALE = kubectlArgv(scaleArgs);
  const SKIP_LINE = "건너뜀: session(네임스페이스 olive-session 없음). 이 클러스터는 그 대상을 켜지 않았다";

  test("start --apply: 쓰기는 표식과 replicas 1 두 건뿐이고 표식이 먼저다. 모든 kubectl 호출이 시작에 정한 문맥으로 간다", async () => {
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld());
    expect(r.code).toBe(0);
    expect(writes(r)).toEqual([ANNOTATE, SCALE]);
    expect(r.unmatched).toEqual([]);
    for (const c of r.calls) expect([line(c), /--force|--grace-period|delete|\bcreate\b|--replicas=0/.test(line(c))]).toEqual([line(c), false]);
    const kubectl = r.calls.filter((c) => c.argv[0] === "kubectl" && line(c) !== CURRENT.join(" "));
    expect(kubectl.filter((c) => c.argv[1] !== PIN).map(line)).toEqual([]);
    expect(r.json.body.split("\n").slice(0, 4)).toEqual([`켜짐: supervisor${diag(", diagnosis")}, author, reviewer 준비된 파드 있음`, `대상: 문맥 ${CTX}, 켤 대상 olive-control/supervisor${diag(", olive-diagnosis/executor")}, olive-session/session, olive-author/executor, olive-reviewer/executor`, "쓴 것: 표식 olive-control, replicas 0 → 1 supervisor", SKIP_LINE]);
    expectNoSecrets(r);
  }, 30_000);

  test("start plan: 읽기만 하고 쓸 것을 보인다. 정지 중이면 plan도 1이다", async () => {
    const plan = await runCli(["olive", "start", "--json"], startWorld());
    expect(plan.code).toBe(0);
    expectPlanReadOnly(plan);
    expect(plan.json.body.split("\n")[0]).toBe("켤 계획: 표식 쓰기 olive-control, replicas 0 → 1 supervisor. 아직 쓰지 않았다");
    expect(plan.json.next).toBe("homelab olive start --apply");
    const held = await runCli(["olive", "start", "--json"], startWorld({ locks: { sandbox: [lockDoc("sandbox")] } }));
    expect(held.code).toBe(1);
    expectPlanReadOnly(held);
    expect(held.json.error.message).toBe("켜지 않음: 정지 중이다(자물쇠 sandbox)");
  }, 30_000);

  test("start --apply: 이미 켜 둔 것은 쓰지 않는다(준비됨 0, 준비 전 3)", async () => {
    const on = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc("true")], dep: [dep(1, true)] }));
    expect([on.code, writes(on)]).toEqual([0, []]);
    expect(on.json.body).toContain("쓴 것: 없음(이미 켜 둠)");
    const starting = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc("true")], dep: [dep(1, false)] }));
    expect([starting.code, writes(starting)]).toEqual([3, []]);
    expect(starting.json.body.split("\n")[0]).toBe("켜 둠(replicas 1, 표식 있음). 파드는 아직 준비 전이다(supervisor)");
    // replicas는 1인데 표식만 없으면(예: 시험 클러스터에서 kubectl scale로 켠 뒤) 표식만 쓴다.
    const unmarked = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc(), nsDoc("true")], dep: [dep(1, true)] }));
    expect([unmarked.code, writes(unmarked)]).toEqual([0, [ANNOTATE]]);
    // 값이 "true"가 아닌 표식은 경보가 읽지 않으므로 덮어쓴다.
    const other = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc("false"), nsDoc("true")], dep: [dep(1, true)] }));
    expect([other.code, writes(other)]).toEqual([0, [ANNOTATE]]);
  }, 30_000);

  test("start --apply: 표식을 쓰지 못하면 replicas를 쓰지 않는다", async () => {
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc()], dep: [dep(0)], annotate: denied }));
    expect(r.code).toBe(1);
    expect(writes(r)).toEqual([ANNOTATE]);
    expect(r.json.body).toContain("결과 미상(실패 또는 시간 초과): 표식 olive-control");
    expect(r.json.error.message).toBe("켜기 미완: supervisor olive-control/supervisor: 표식 없음, replicas 0");
  }, 30_000);

  test("start --apply: 판정은 쓰기 응답이 아니라 다시 읽은 값이다", async () => {
    // replicas 응답을 시간 초과로 잃었지만 실제로는 반영됐다.
    const lost = await runCli(["olive", "start", "--apply", "--json"], startWorld({ scale: { sleepMs: 3_500 } }));
    expect(lost.code).toBe(0);
    expect(writes(lost)).toEqual([ANNOTATE, SCALE]);
    expect(lost.json.body).toContain("결과 미상(실패 또는 시간 초과): replicas 0 → 1 supervisor");
    // replicas 쓰기가 실패해 0으로 남았다. 표식은 남아 15분 뒤 꺼짐 경보가 울린다고 알린다.
    const half = await runCli(["olive", "start", "--apply", "--json"], startWorld({ dep: [dep(0)], scale: denied }));
    expect(half.code).toBe(1);
    expect(writes(half)).toEqual([ANNOTATE, SCALE]);
    expect(half.json.error.message).toBe("켜기 미완: supervisor olive-control/supervisor: 표식 있음, replicas 0");
    expect(half.json.body).toContain("표식이 남아 있어 그대로 두면 15분 뒤 '켜 둔다고 했는데 꺼짐' 경보가 울린다");
    expect(half.json.next).toBe("같은 명령을 다시 실행한다: homelab olive start --apply");
    // 두 쓰기 모두 성공 응답인데 다시 읽은 값은 표식 없음·replicas 0이다.
    const ignored = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc()], dep: [dep(0)] }));
    expect([ignored.code, writes(ignored)]).toEqual([1, [ANNOTATE, SCALE]]);
    expect(ignored.json.error.message).toBe("켜기 미완: supervisor olive-control/supervisor: 표식 없음, replicas 0");
    // 쓴 뒤 표식을 다시 읽지 못하면 켜졌을 수 있으니 "미완"이 아니라 확인 실패다.
    const blind = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ns: [nsDoc(), denied] }));
    expect([blind.code, writes(blind)]).toEqual([1, [ANNOTATE, SCALE]]);
    expect(blind.json.error.message).toBe("확인 실패: 쓴 뒤 표식·replicas를 다시 읽지 못했다(supervisor)");
    expect(blind.json.next).toBe("kubectl 접속을 확인한 뒤 다시: homelab olive start --apply");
  }, 60_000);

  test("start --apply: 정지 자물쇠가 한 곳이라도 있거나 읽지 못하면 아무것도 쓰지 않고, 읽지 못함을 정지 중으로 말하지 않는다", async () => {
    const rows: [string, Record<string, Resp[]>, string][] = [
      ["걸림", { "olive-reader": [lockDoc("olive-reader")] }, "켜지 않음: 정지 중이다(자물쇠 olive-reader)"],
      ["다른 모양", { "olive-control": [json({ kind: "ResourceQuota", metadata: { name: "olive-stop", namespace: "olive-control" }, spec: { hard: { pods: "5" } } })] }, "켜지 않음: 자물쇠 자리(olive-stop)에 다른 모양이거나 지우는 중인 quota가 있다(olive-control)"],
      ["읽지 못함", { sandbox: [denied] }, "확인 실패: 자물쇠·표식·replicas 가운데 읽지 못한 것이 있어 켜지 않았다"],
    ];
    for (const [name, locks, message] of rows) {
      const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ locks }));
      expect([name, r.code, writes(r)]).toEqual([name, 1, []]);
      expect([name, r.json.error.message]).toEqual([name, message]);
    }
  }, 60_000);

  test("start --apply: 쓴 뒤 자물쇠가 보이면 1이고 쓴 것을 되돌리지 않는다", async () => {
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ locks: { "olive-diagnosis": [notFound, lockDoc("olive-diagnosis")] } }));
    expect(r.code).toBe(1);
    expect(writes(r)).toEqual([ANNOTATE, SCALE]);
    expect(r.json.error.message).toBe("켜는 사이 자물쇠 자리에 quota가 생겼다(olive-diagnosis). 쓴 것은 되돌리지 않았다");
  }, 30_000);

  test("start --apply: 네임스페이스·Deployment가 없거나 지우는 중이거나 읽지 못하거나 replicas가 0·1이 아니면 쓰지 않는다", async () => {
    const rows: [string, Start, string][] = [
      ["네임스페이스 없음", { ns: [notFound] }, "켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(supervisor)"],
      ["네임스페이스 지우는 중", { ns: [json({ kind: "Namespace", metadata: { name: SUP.ns, deletionTimestamp: "2026-12-01T00:00:00Z" }, status: { phase: "Terminating" } })] }, "켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(supervisor)"],
      ["Deployment 없음", { dep: [notFound] }, "켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(supervisor)"],
      ["Deployment 지우는 중", { dep: [dep(0, false, true)] }, "켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(supervisor)"],
      ["표식 읽지 못함", { ns: [denied] }, "확인 실패: 자물쇠·표식·replicas 가운데 읽지 못한 것이 있어 켜지 않았다"],
      ["Deployment 읽지 못함", { dep: [denied] }, "확인 실패: 자물쇠·표식·replicas 가운데 읽지 못한 것이 있어 켜지 않았다"],
      ["replicas 2", { dep: [dep(2)] }, "켜지 않음: replicas가 0·1이 아니다(supervisor). 손대지 않았다"],
    ];
    for (const [name, s, message] of rows) {
      const r = await runCli(["olive", "start", "--apply", "--json"], startWorld(s));
      expect([name, r.code, writes(r)]).toEqual([name, 1, []]);
      expect([name, r.json.error.message]).toEqual([name, message]);
    }
  }, 90_000);

  test("start --apply: 문맥을 정하지 못하면 아무것도 읽거나 쓰지 않는다", async () => {
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ extra: [rule(CURRENT, { code: 1, stderr: "error: current-context is not set\n" })] }));
    expect(r.code).toBe(1);
    expect(r.calls.map(line)).toEqual([CURRENT.join(" ")]);
    expect(r.json.next).toBe("kubectl config current-context로 문맥을 확인한 뒤 다시: homelab olive start --apply");
  });

  test("start: 기본 출력은 짧고 대상별 줄은 --verbose에만 있다", async () => {
    const short = await runCli(["olive", "start", "--apply", "--json"], startWorld());
    expect(short.json.body).not.toContain("자물쇠: ");
    const long = await runCli(["olive", "start", "--apply", "--verbose", "--json"], startWorld());
    expect(long.json.body).toContain("supervisor olive-control/supervisor: 표식 있음, replicas 1, 준비된 파드 있음");
    expect(long.json.body).toContain("session olive-session/session: 이 클러스터에 없음(건너뜀)");
    expect(long.json.body).toContain("자물쇠: olive-control 없음, olive-diagnosis 없음, olive-reader 없음, olive-session 없음, olive-author 없음, olive-reviewer 없음, sandbox 없음");
  }, 30_000);

  // 세션 값을 켠 클러스터: 세션 네임스페이스와 replicas 0의 Deployment가 있다.
  const sessionOn = (o: Partial<Side> = {}): Side => ({ ns: [nsDocOf(SES), nsDocOf(SES, "true")], dep: [depOf(SES, 0), depOf(SES, 1, true)], ...o });
  const SES_ANNOTATE = kubectlArgv(annotateArgsOf(SES));
  const SES_SCALE = kubectlArgv(scaleArgsOf(SES));

  test("start --apply: 세션을 켠 클러스터에서는 세션 파드도 켜고, 감독의 표식·replicas를 먼저 쓴다", async () => {
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ session: sessionOn() }));
    expect(r.code).toBe(0);
    expect(writes(r)).toEqual([ANNOTATE, SCALE, SES_ANNOTATE, SES_SCALE]);
    expect(r.unmatched).toEqual([]);
    expect(r.json.body.split("\n").slice(0, 3)).toEqual([`켜짐: supervisor${diag(", diagnosis")}, session, author, reviewer 준비된 파드 있음`, `대상: 문맥 ${CTX}, 켤 대상 olive-control/supervisor${diag(", olive-diagnosis/executor")}, olive-session/session, olive-author/executor, olive-reviewer/executor`, "쓴 것: 표식 olive-control, replicas 0 → 1 supervisor, 표식 olive-session, replicas 0 → 1 session"]);
    expect(r.json.body).not.toContain("건너뜀");
    // 세션 파드가 아직 준비 전이면 3이고 그 대상을 이름으로 말한다.
    const waiting = await runCli(["olive", "start", "--apply", "--json"], startWorld({ session: sessionOn({ dep: [depOf(SES, 0), depOf(SES, 1, false)] }) }));
    expect([waiting.code, waiting.json.body.split("\n")[0]]).toEqual([3, "켜 둠(replicas 1, 표식 있음). 파드는 아직 준비 전이다(session)"]);
  }, 60_000);

  test("start --apply: 꺼진 진단 실행기는 대상 표에서 start: true일 때만 켜고, 감독 다음에 쓴다", async () => {
    const diagnosis = { ns: [nsDocOf(DIAG), nsDocOf(DIAG, "true")], dep: [depOf(DIAG, 0), depOf(DIAG, 1, true)] };
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ diagnosis }));
    expect(r.code).toBe(0);
    expect(writes(r)).toEqual([ANNOTATE, SCALE, ...(DIAG_STARTABLE ? [kubectlArgv(annotateArgsOf(DIAG)), kubectlArgv(scaleArgsOf(DIAG))] : [])]);
    expect(r.unmatched).toEqual([]);
  }, 30_000);

  test("start --only --apply: 작성과 리뷰는 저마다 그 표식과 replicas만 쓰고, 켜지 않은 클러스터에서는 아무것도 쓰지 않는다", async () => {
    for (const [t, key] of [[AUTHOR, "author"], [REVIEWER, "reviewer"]] as const) {
      const off = { ns: [nsDocOf(t), nsDocOf(t, "true")], dep: [depOf(t, 0), depOf(t, 1, true)] };
      const r = await runCli(["olive", "start", "--only", key, "--apply", "--json"], startWorld({ [key]: off }));
      expect([key, r.code, writes(r)]).toEqual([key, 0, [kubectlArgv(annotateArgsOf(t)), kubectlArgv(scaleArgsOf(t))]]);
      const none = await runCli(["olive", "start", "--only", key, "--apply", "--json"], startWorld({ [key]: { ns: [notFound] } }));
      expect([key, none.code, writes(none)]).toEqual([key, 1, []]);
    }
  }, 60_000);

  test("start plan: 세션을 켠 클러스터의 계획에 세션 줄이 있고, 끈 클러스터의 계획은 건너뜀을 말한다", async () => {
    const on = await runCli(["olive", "start", "--json"], startWorld({ session: sessionOn() }));
    expect(on.code).toBe(0);
    expectPlanReadOnly(on);
    expect(on.json.body.split("\n")[0]).toBe("켤 계획: 표식 쓰기 olive-control, olive-session, replicas 0 → 1 supervisor, session. 아직 쓰지 않았다");
    const off = await runCli(["olive", "start", "--json"], startWorld());
    expect(off.code).toBe(0);
    expectPlanReadOnly(off);
    expect(off.json.body.split("\n").slice(0, 2)).toEqual(["켤 계획: 표식 쓰기 olive-control, replicas 0 → 1 supervisor. 아직 쓰지 않았다", SKIP_LINE]);
  }, 30_000);

  test("start --apply: 세션 네임스페이스가 없는 클러스터에서는 세션 쪽에 아무것도 쓰지 않고 감독만 켠다", async () => {
    const r = await runCli(["olive", "start", "--apply", "--json"], startWorld());
    expect(r.code).toBe(0);
    expect(writes(r)).toEqual([ANNOTATE, SCALE]);
    expect(r.calls.filter((c) => c.argv.includes(SES.ns) && c.argv.includes("get") === false).map(line)).toEqual([]);
    expect(r.json.body).toContain(SKIP_LINE);
    // 이미 켜 둔 감독만 있으면 쓸 것이 없다(세션 없음을 미완으로 보지 않는다).
    const same = await runCli(["olive", "start", "--json"], startWorld({ ns: [nsDoc("true")], dep: [dep(1, true)] }));
    expect([same.code, same.json.body.split("\n")[0]]).toEqual([0, `이미 켜 둠: 쓸 것 없음. supervisor replicas 1, 준비된 파드 있음${diag(", diagnosis replicas 1, 준비된 파드 있음")}, author replicas 1, 준비된 파드 있음, reviewer replicas 1, 준비된 파드 있음`]);
  }, 30_000);

  test("start --apply: 세션 네임스페이스가 있는데 Deployment가 없거나 지우는 중이면 건너뛰지 않고 아무것도 쓰지 않는다", async () => {
    const rows: [string, Side][] = [
      ["Deployment 없음", { ns: [nsDocOf(SES)], dep: [notFound] }],
      ["네임스페이스 지우는 중", { ns: [json({ kind: "Namespace", metadata: { name: SES.ns, deletionTimestamp: "2026-12-01T00:00:00Z" }, status: { phase: "Terminating" } })] }],
    ];
    for (const [name, session] of rows) {
      const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ session }));
      expect([name, r.code, writes(r)]).toEqual([name, 1, []]);
      expect([name, r.json.error.message]).toEqual([name, "켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(session)"]);
    }
  }, 60_000);

  // 켰다가 끈 세션: 네임스페이스는 Prune=false라 남고 Deployment만 없다. Argo CD v3.6.6은 Git에서 빠졌는데 남은 리소스를
  // status.resources에 OutOfSync와 requiresPruning: true로 적고, 비교에 실패하면 Unknown으로 적는다(controller/state.go).
  const APP_SOURCE = { repoURL: "https://example.invalid/homelab.git", path: "platform/olive", targetRevision: "main", helm: { valuesObject: { session: { enabled: false } } } };
  const pruned = (t: (typeof TARGETS)[number], o: object = {}) => ({ version: "v1", kind: "Namespace", name: t.ns, status: "OutOfSync", requiresPruning: true, ...o });
  const appDoc = (resources: object[], status: object = {}) =>
    json({
      kind: "Application",
      metadata: { name: "olive", namespace: "argocd" },
      spec: { source: APP_SOURCE },
      status: { sync: { status: "OutOfSync", comparedTo: { source: APP_SOURCE } }, resources, ...status },
    });
  const APP_GET = ["-n", "argocd", "get", "applications.argoproj.io", "olive", "-o", "json"];
  const appRules = (r: Resp): Rule[] => [kubectlRule(APP_GET, r), kubectlRule([PIN, ...APP_GET], r)];
  const leftNs = (t: (typeof TARGETS)[number], mark?: string): Side => ({ ns: [nsDocOf(t, mark)], dep: [notFound] });

  test("start: 켰다가 끈 세션은 네임스페이스가 남아도 건너뛰고 그 네임스페이스에 표식을 쓰지 않는다", async () => {
    const LINE = "건너뜀: session(네임스페이스 olive-session만 남음). 이 클러스터는 그 대상을 켜지 않았다";
    for (const mark of ["true", undefined]) {
      const w = startWorld({ session: leftNs(SES, mark), extra: appRules(appDoc([pruned(SES)])) });
      const plan = await runCli(["olive", "start", "--json"], w);
      expect([mark, plan.code, plan.json.body.split("\n").slice(0, 2)]).toEqual([mark, 0, ["켤 계획: 표식 쓰기 olive-control, replicas 0 → 1 supervisor. 아직 쓰지 않았다", LINE]]);
      const r = await runCli(["olive", "start", "--apply", "--json"], w);
      expect([mark, r.code, writes(r), r.unmatched]).toEqual([mark, 0, [ANNOTATE, SCALE], []]);
      expect(r.json.body).toContain(LINE);
    }
  }, 60_000);

  test("start: 세션의 네임스페이스만 있고 일부러 껐다는 증거가 없으면 막고, 까닭과 --only를 알린다", async () => {
    const stale = { sync: { status: "OutOfSync", comparedTo: { source: { ...APP_SOURCE, helm: { valuesObject: { session: { enabled: true } } } } } } };
    const NOT_PRUNED = "Argo CD가 이 네임스페이스를 Git에서 빠진 것으로 적지 않았다";
    const rows: [string, Resp, string][] = [
      ["Application 읽지 못함", denied, "Argo CD Application olive를 읽지 못했다"],
      ["Application 없음", notFound, "Argo CD Application olive가 없다"],
      ["비교 실패", appDoc([pruned(SES)], { conditions: [{ type: "ComparisonError" }] }), "Argo CD가 Git과 비교하지 못했다(ComparisonError)"],
      ["새 값 비교 전", appDoc([pruned(SES)], stale), "Argo CD가 지금 값을 아직 비교하지 않았다"],
      ["상태 모름", appDoc([pruned(SES, { status: "Unknown" })]), NOT_PRUNED],
      ["Git이 원하는 네임스페이스", appDoc([pruned(SES, { status: "Synced", requiresPruning: undefined })]), NOT_PRUNED],
      ["다른 대상만 빠짐", appDoc([pruned(READER)]), NOT_PRUNED],
    ];
    for (const [name, app, why] of rows) {
      const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ session: leftNs(SES, "true"), extra: appRules(app) }));
      expect([name, r.code, writes(r), r.json.error.message]).toEqual([name, 1, [], "켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(session)"]);
      expect([name, r.json.body.split("\n").filter((l: string) => l.startsWith("session: "))]).toEqual([name, [`session: Deployment가 없는데 일부러 끈 것인지 확인하지 못했다. ${why}`]]);
      expect(r.json.next).toBe(`올리브 배포(Argo CD Application olive)를 확인한다. 나머지는 하나씩 켤 수 있다(supervisor${diag(", diagnosis")}, author, reviewer): homelab olive start --only <대상> --apply`);
    }
  }, 90_000);

  test("start: 감독과 진단은 Argo CD가 빠졌다고 적어도 건너뛰지 않고, 지우는 중이거나 읽지 못한 세션을 없음으로 보지 않는다", async () => {
    const terminating = json({ kind: "Namespace", metadata: { name: SES.ns, deletionTimestamp: "2026-12-01T00:00:00Z" } });
    const gone = (id: string) => `켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(${id})`;
    const UNREAD = "확인 실패: 자물쇠·표식·replicas 가운데 읽지 못한 것이 있어 켜지 않았다";
    const rows: [string, Start, string][] = [
      ["감독 네임스페이스 없음", { ns: [notFound] }, gone("supervisor")],
      ["감독 네임스페이스만 남음", { ns: [nsDoc("true")], dep: [notFound] }, gone("supervisor")],
      ...(DIAG_STARTABLE ? ([["진단 네임스페이스 없음", { diagnosis: { ns: [notFound] } }, gone("diagnosis")], ["진단 네임스페이스만 남음", { diagnosis: leftNs(DIAG, "true") }, gone("diagnosis")]] as [string, Start, string][]) : []),
      ["세션 네임스페이스 지우는 중", { session: { ns: [terminating] } }, gone("session")],
      ["세션 Deployment 지우는 중", { session: { ns: [nsDocOf(SES, "true")], dep: [depOf(SES, 0, false, true)] } }, gone("session")],
      ["세션 네임스페이스 읽지 못함", { session: { ns: [denied] } }, UNREAD],
      ["세션 Deployment 읽지 못함", { session: { ns: [nsDocOf(SES, "true")], dep: [denied] } }, UNREAD],
    ];
    for (const [name, s, message] of rows) {
      const r = await runCli(["olive", "start", "--apply", "--json"], startWorld({ ...s, extra: appRules(appDoc([SUP, DIAG, SES].map((t) => pruned(t)))) }));
      expect([name, r.code, writes(r), r.json.error?.message]).toEqual([name, 1, [], message]);
    }
  }, 90_000);

  test("start --only session: 켰다가 끈 클러스터에서도 건너뛰지 않고 1이며 아무것도 쓰지 않는다", async () => {
    const r = await runCli(["olive", "start", "--only", "session", "--apply", "--json"], startWorld({ session: leftNs(SES, "true"), extra: appRules(appDoc([pruned(SES)])) }));
    expect([r.code, writes(r)]).toEqual([1, []]);
    expect(r.json.error.message).toBe("켤 수 없음: session(네임스페이스 olive-session만 남음). 이 클러스터는 그 대상을 켜지 않았다");
    expect(r.json.body).not.toContain("건너뜀");
  }, 30_000);

  test("start: 켜는 사이 세션이 꺼져 네임스페이스만 남거나 통째로 사라지면 건너뛰지 않고 켜기 미완(1)이다", async () => {
    const rows: [string, Side, string][] = [
      ["네임스페이스만 남음", { ns: [nsDocOf(SES, "true")], dep: [depOf(SES, 0), notFound] }, "표식 있음"],
      ["네임스페이스도 없음", { ns: [nsDocOf(SES, "true"), notFound], dep: [depOf(SES, 0)] }, "표식 네임스페이스 없음"],
    ];
    for (const [name, session, mark] of rows) {
      for (const only of [["--only", "session"], []]) {
        const r = await runCli(["olive", "start", ...only, "--apply", "--json"], startWorld({ ns: [nsDoc("true")], dep: [dep(1, true)], session, extra: appRules(appDoc([pruned(SES)])) }));
        expect([name, only, r.code, r.json.error?.message]).toEqual([name, only, 1, `켜기 미완: session olive-session/session: ${mark}, Deployment 없음`]);
        expect(r.json.body).not.toContain("건너뜀");
      }
    }
  }, 60_000);

  // --only: start: true 대상 하나만 켠다. 세션 파드의 첫 기동은 감독이 0인 동안 세션 파드만 띄운다(docs/runbooks-public/olive-session.md 4절).
  // 감독 쪽 읽기는 자물쇠 조회 말고 없어야 한다(자물쇠는 모든 정지 대상에서 본다).
  const supReads = (r: { calls: Call[] }) => r.calls.filter((c) => (c.argv.includes(SUP.ns) || c.argv.includes(SUP.dep)) && !c.argv.includes("resourcequotas")).map(line);
  const lockReadsOf = (r: { calls: Call[] }) => [...new Set(r.calls.filter((c) => c.argv.includes("resourcequotas") || c.argv.includes("resourcequota")).map((c) => c.argv.find((a) => NAMESPACES.includes(a))))].sort();

  test("start --only session --apply: 세션의 표식·replicas만 쓰고 감독은 읽지도 쓰지도 않는다. 자물쇠는 모든 정지 대상에서 본다", async () => {
    const r = await runCli(["olive", "start", "--only", "session", "--apply", "--json"], startWorld({ session: sessionOn() }));
    expect(r.code).toBe(0);
    expect(writes(r)).toEqual([SES_ANNOTATE, SES_SCALE]);
    expect(supReads(r)).toEqual([]);
    expect(lockReadsOf(r)).toEqual([...NAMESPACES].sort());
    expect(r.json.body.split("\n").slice(0, 3)).toEqual(["켜짐: session 준비된 파드 있음", `대상: 문맥 ${CTX}, 켤 대상 olive-session/session(--only)`, "쓴 것: 표식 olive-session, replicas 0 → 1 session"]);
    // 감독 없이 뜬 세션 파드가 아직 준비 전이면 3이고, 다시 부를 명령에 --only가 남는다.
    const waiting = await runCli(["olive", "start", "--only", "session", "--apply", "--json"], startWorld({ session: sessionOn({ dep: [depOf(SES, 0), depOf(SES, 1, false)] }) }));
    expect([waiting.code, waiting.json.body.split("\n")[0], waiting.json.next]).toEqual([3, "켜 둠(replicas 1, 표식 있음). 파드는 아직 준비 전이다(session)", "잠시 뒤 다시 확인: homelab olive start --only session --apply. 15분 넘게 준비되지 않으면 경보가 울린다"]);
  }, 60_000);

  test("start --only session plan: 고른 대상만 계획에 보이고 쓰지 않는다", async () => {
    const r = await runCli(["olive", "start", "--only", "session", "--json"], startWorld({ session: sessionOn() }));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r);
    expect(supReads(r)).toEqual([]);
    expect(r.json.body.split("\n").slice(0, 2)).toEqual(["켤 계획: 표식 쓰기 olive-session, replicas 0 → 1 session. 아직 쓰지 않았다", "고른 대상: session(--only). 다른 대상의 표식·replicas는 읽거나 쓰지 않는다(자물쇠는 모든 정지 대상에서 본다)"]);
    expect(r.json.body).not.toContain("supervisor");
    expect(r.json.next).toBe("homelab olive start --only session --apply");
    const verbose = await runCli(["olive", "start", "--only", "session", "--verbose", "--json"], startWorld({ session: sessionOn() }));
    expect(verbose.json.body).toContain("session olive-session/session: 표식 없음, replicas 0");
    expect(verbose.json.body).not.toContain("supervisor olive-control/supervisor");
  }, 30_000);

  test("start --only supervisor --apply: 세션을 켠 클러스터에서도 감독만 켠다(세션이 먼저 떠 있으면 첫 기동의 마지막 차례)", async () => {
    const r = await runCli(["olive", "start", "--only", "supervisor", "--apply", "--json"], startWorld({ session: sessionOn() }));
    expect(r.code).toBe(0);
    expect(writes(r)).toEqual([ANNOTATE, SCALE]);
    expect(r.calls.filter((c) => c.argv.includes(SES.dep) || (c.argv.includes(SES.ns) && !c.argv.some((a) => a.startsWith("resourcequota")))).map(line)).toEqual([]);
    // 플래그 없이 불러도 이미 켠 세션은 쓰지 않고 감독만 쓴다.
    const plain = await runCli(["olive", "start", "--apply", "--json"], startWorld({ session: sessionOn({ ns: [nsDocOf(SES, "true")], dep: [depOf(SES, 1, true)] }) }));
    expect([plain.code, writes(plain)]).toEqual([0, [ANNOTATE, SCALE]]);
  }, 60_000);

  test("start --only: 다른 대상의 네임스페이스에 정지 자물쇠가 있거나 읽지 못해도 아무것도 쓰지 않는다", async () => {
    const rows: [string, Record<string, Resp[]>, string][] = [
      ["감독 자물쇠", { "olive-control": [lockDoc("olive-control")] }, "켜지 않음: 정지 중이다(자물쇠 olive-control)"],
      ["작성 작업자 자물쇠", { sandbox: [lockDoc("sandbox")] }, "켜지 않음: 정지 중이다(자물쇠 sandbox)"],
      ["읽지 못함", { "olive-reader": [denied] }, "확인 실패: 자물쇠·표식·replicas 가운데 읽지 못한 것이 있어 켜지 않았다"],
    ];
    for (const [name, locks, message] of rows) {
      for (const apply of [[], ["--apply"]]) {
        const r = await runCli(["olive", "start", "--only", "session", ...apply, "--json"], startWorld({ locks, session: sessionOn() }));
        expect([name, apply, r.code, writes(r), r.json.error?.message]).toEqual([name, apply, 1, [], message]);
      }
    }
  }, 60_000);

  test("start --only session: 세션 네임스페이스가 없는 클러스터면 건너뛰지 않고 1이며 아무것도 쓰지 않는다", async () => {
    for (const apply of [[], ["--apply"]]) {
      const r = await runCli(["olive", "start", "--only", "session", ...apply, "--json"], startWorld());
      expect([apply, r.code, writes(r)]).toEqual([apply, 1, []]);
      expect(r.json.error.message).toBe("켤 수 없음: session(네임스페이스 olive-session 없음). 이 클러스터는 그 대상을 켜지 않았다");
      expect(r.json.body).not.toContain("건너뜀");
      expect(r.json.body).toContain("session olive-session/session: 이 클러스터에 없음\n");
    }
  }, 30_000);

  test("start --only: 받는 값은 대상 표의 start: true 줄이고 start: false 줄은 모두 거절한다", async () => {
    const table = oliveTargets();
    expect(table.filter((t) => t.start).map((t) => t.id)).toEqual(["supervisor", ...(DIAG_STARTABLE ? ["diagnosis"] : []), "session", "author", "reviewer"]);
    for (const t of table) {
      if (t.start) expect([t.id, pickStart(t.id)]).toEqual([t.id, t.id]);
      else expect(() => pickStart(t.id)).toThrow(`--only ${t.id}: 켤 수 있는 대상이 아니다`);
    }
    expect(pickStart(undefined)).toBe(null);
  });

  test("start --only: 대상 표에 없는 이름, start: false 대상, start 밖의 동작은 클러스터를 읽기 전에 서로 다른 사용법 오류다", async () => {
    const STARTABLE = `켤 수 있는 대상: supervisor${diag(", diagnosis")}, session, author, reviewer`;
    const rows: [string[], string][] = [
      [["start", "--only", "no-such-target"], `--only: 대상 표에 없는 이름이다(${STARTABLE})`],
      [["start", "--only", "reader", "--apply"], `--only reader: 켤 수 있는 대상이 아니다(대상 표에서 start: false). ${STARTABLE}`],
      [["start", "--only", "writer"], `--only writer: 켤 수 있는 대상이 아니다(대상 표에서 start: false). ${STARTABLE}`],
      [["status", "--only", "session"], "--only는 start에만 준다"],
      [["stop", "on", "--only", "session", "--apply"], "--only는 start에만 준다"],
      [["start", "--only", "session", "--only", "supervisor"], "--only를 두 번 줬다(중복 플래그는 받지 않는다)"],
    ];
    for (const [args, message] of rows) {
      const r = await runCli(["olive", ...args, "--json"], []);
      expect([args, r.code, r.calls, r.json.error.message]).toEqual([args, 64, [], message]);
    }
  });

  test("표식 이름·값이 꺼짐 경보의 식과 kube-state-metrics 허용 목록에 있는 것과 같다", () => {
    const root = join(import.meta.dir, "..", "..", "..", "platform", "observability", "stack");
    const label = `annotation_${STARTED_MARK.replace(/[^A-Za-z0-9]/g, "_")}`;
    expect(readFileSync(join(root, "vmalert", "rules", "olive.yaml"), "utf8")).toContain(`${label}="${STARTED_MARK_VALUE}"`);
    const allowed = /--metric-annotations-allowlist=namespaces=\[([^\]]*)\]/.exec(readFileSync(join(root, "kube-state-metrics.yaml"), "utf8"))?.[1]?.split(",");
    expect(allowed).toContain(STARTED_MARK);
  });
});
