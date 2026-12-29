// 정지의 노드 단계. 실제 클러스터와 이 기계의 cgroup에 닿지 않는다: kubectl은 PATH 스텁이고, cgroup·machine-id는 임시 폴더다.
// 실제 nodeRead·kubeRead를 stop verify에 물려 판정과 출력까지 본다. 대상별 읽기의 갈래는 olive.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NodeRead, ReadCtx } from "../../src/core/command";
import { makeExec } from "../../src/core/exec";
import { pinned } from "../../src/core/kube-context";
import { nodeRead, podCgroupDirs } from "../../src/core/node";
import { oliveTargets } from "../../src/core/names";
import { EXIT } from "../../src/core/result";
import { stopVerify } from "../../src/commands/olive-stop";
import { checkNode } from "../../src/commands/olive-stop-node";
import { expectPlanReadOnly, kubectlRule, rule, stubSandbox, testCtx, testRoot, type Resp, type Rule } from "../harness";

const HOST_ID = "0123456789abcdef0123456789abcdef";
const VM_ID = "fedcba9876543210fedcba9876543210";
const OLIVE = "8afa2150-81af-4018-9753-0183509606ad";
const DNS = "1b5d2dd3-e830-49fd-bb90-4e93022446e8";
const GONE = "2c6e3ee4-f941-4a0e-8ca1-5fa4133557f9";
const RELAY = "3d7f4ff5-0a52-4b1f-9db2-60b5244668a0";
const PIN = "--context=here";

const json = (x: unknown): Resp => ({ stdout: JSON.stringify(x) });
const ROOT = join(import.meta.dir, "../../..");
const notFound: Resp = { code: 1, stderr: "Error from server (NotFound): not found\n" };
const denied: Resp = { code: 1, stderr: "Error from server (Forbidden): denied\n" };
const nodes = (...ids: string[]) => json({ items: ids.map((id, i) => ({ metadata: { name: `n${i}` }, status: { nodeInfo: { machineID: id } } })) });
const pod = (namespace: string, uid: string, labels: Record<string, string>, phase = "Running") => ({ metadata: { name: "p", namespace, uid, labels }, status: { phase } });
const dns = pod("kube-system", DNS, { "k8s-app": "kube-dns" });

// noDeployment: Deployment가 없는(네임스페이스는 있는) 대상의 id. oddDir: kubepods.slice 아래에 더 두는 폴더. appear: 노드의 파드 목록을 읽을 때마다, 그 읽기가 끝난 직후 생기는 cgroup. arrive: 같은 읽기의 직전에 생기거나 바뀌는 cgroup.
type Cg = [uid: string, qos: 0 | 1 | 2, events: string | null];
const RUNNING: Cg = [DNS, 1, "populated 1\n"];
type Node = { cgroups?: Cg[]; machineId?: string; nodes?: Resp; allPods?: Resp | Resp[]; context?: Resp; noTree?: boolean; brokenQos?: boolean; oddDir?: string; targetPods?: Resp; appear?: Cg[][]; arrive?: Cg[][]; noDeployment?: string };

function verify(o: Node) {
  const targets = oliveTargets().filter((t) => t.stop);
  const rules: Rule[] = [rule(["kubectl", "config", "current-context"], o.context ?? { stdout: "here\n" })];
  const both = (args: (string | RegExp)[], resp: Resp | Resp[]) => rules.push(kubectlRule([PIN, ...args], resp), kubectlRule(args, resp));
  both(["get", "nodes", "-o", "json"], o.nodes ?? nodes(HOST_ID));
  both(["get", "pods", "-A", "-o", "json"], o.allPods ?? json({ items: [dns] }));
  for (const t of targets) {
    both(["get", "namespaces", t.namespace, "-o", "json"], json({ kind: "Namespace", metadata: { name: t.namespace } }));
    both(["-n", t.namespace, "get", "deployments.apps", t.deployment, "-o", "json"], t.id === o.noDeployment ? notFound : json({ kind: "Deployment", metadata: { name: t.deployment, namespace: t.namespace }, spec: { replicas: 0, selector: { matchLabels: { app: t.id } } } }));
    both(["-n", t.namespace, "get", "resourcequotas", "olive-stop", "-o", "json"], json({ kind: "ResourceQuota", metadata: { name: "olive-stop", namespace: t.namespace, labels: { "homelab.ukyi.app/olive-stop": "lock" } }, spec: { hard: { pods: "0" } } }));
    both(["-n", t.namespace, "get", "pods", "-l", t.id === o.noDeployment ? `homelab.ukyi.app/olive-target=${t.id}` : `app=${t.id}`, "-o", "json"], o.targetPods ?? json({ kind: "List", metadata: {}, items: [] }));
  }
  const root = mkdtempSync(join(testRoot(), "node-"));
  const paths = { cgroup: join(root, "cgroup"), machineId: join(root, "machine-id") };
  writeFileSync(paths.machineId, `${o.machineId ?? HOST_ID}\n`);
  if (!o.noTree) mkdirSync(join(paths.cgroup, "kubepods.slice"), { recursive: true });
  const put = ([uid, qos, events]: Cg) => {
    const dir = podCgroupDirs(paths.cgroup, uid)[qos]!;
    mkdirSync(dir, { recursive: true });
    if (events !== null) writeFileSync(join(dir, "cgroup.events"), events);
  };
  for (const cg of o.cgroups ?? [RUNNING]) put(cg);
  if (o.oddDir) mkdirSync(join(paths.cgroup, "kubepods.slice", o.oddDir), { recursive: true });
  if (o.brokenQos) writeFileSync(join(paths.cgroup, "kubepods.slice", "kubepods-burstable.slice"), "");
  const t = testCtx("plan", rules);
  // 실제 문맥 고정은 그대로 쓰고 노드 경로의 뿌리만 임시 폴더로 바꾼다.
  const exec = makeExec("read", { env: stubSandbox(rules).env });
  const appear = [...(o.appear ?? [])];
  const arrive = [...(o.arrive ?? [])];
  const nodeAt = (context: string) => {
    const real = nodeRead(pinned(exec, context), paths);
    const podUids = () => {
      for (const cg of arrive.shift() ?? []) put(cg);
      const uids = real.podUids();
      for (const cg of appear.shift() ?? []) put(cg);
      return uids;
    };
    return { ...real, podUids };
  };
  const c = {
    ...t.ctx,
    oliveAdmin: {
      ...t.ctx.oliveAdmin,
      pin() {
        const p = t.ctx.oliveAdmin.pin();
        return p === null ? null : { ...p, read: { ...p.read, node: nodeAt(p.context) } };
      },
    },
  } as ReadCtx;
  const r = stopVerify(false).plan(c);
  expectPlanReadOnly(t.calls());
  return { ...r, code: EXIT[r.status], node: r.lines.find((l) => l.startsWith("노드: ")) };
}

const FACTS = "자물쇠 7/7곳 걸림, 실행 파드 0개(삭제 중 0개, 강제 삭제 중 0개)";
const UNCONFIRMED = `정지됨(노드 미확인): ${FACTS}`;

describe("stop verify의 노드 단계", () => {
  test("올리브 cgroup이 모두 사라졌거나 폴더만 남고 프로세스가 0이면 정지 완료(노드 확인)이고 0이다", () => {
    for (const cgroups of [[RUNNING], [RUNNING, [OLIVE, 0, "populated 0\nfrozen 0\n"]]] as Cg[][]) {
      const r = verify({ cgroups });
      expect([r.code, r.label, r.headline, r.node, r.next]).toEqual([0, "정지 완료(노드 확인)", `정지 완료(노드 확인): ${FACTS}`, "노드: n0에서 확인함. 올리브 파드의 cgroup이 모두 사라졌거나 비었다", null]);
    }
  });

  test("클러스터 목록에 없는 파드의 프로세스가 남았으면 다른 앱의 것일 수 있어도 종료 대기(3)이고, 끝난 뒤 다시 돌리면 0이다", () => {
    const r = verify({ cgroups: [RUNNING, [GONE, 2, "populated 1\n"]] });
    expect([r.code, r.label, r.headline]).toEqual([3, "종료 대기", `종료 대기: 노드에 프로세스가 남은 파드 1개. ${FACTS}`]);
    expect(r.node).toBe(`노드: n0에 프로세스가 남아 있다. 클러스터 목록에 없는 파드 UID ${GONE}(올리브의 것인지 모른다)`);
    expect(r.next).toStartWith("잠시 뒤 노드에서 다시: homelab olive stop verify");
    for (const cgroups of [[RUNNING, [GONE, 2, "populated 0\n"]], [RUNNING]] as Cg[][]) {
      const again = verify({ cgroups });
      expect([again.code, again.label]).toEqual([0, "정지 완료(노드 확인)"]);
    }
  });

  test("끝난 것으로 나오는 올리브 파드라도 프로세스가 남았으면, 대조군이 읽히지 않아도 올리브 파드라고 말하고 3이다. 같은 네임스페이스의 다른 파드는 세지 않는다", () => {
    const relay = pod("sandbox", RELAY, { app: "relay" });
    for (const labels of [{ app: "writer", x: "1" }, { "homelab.ukyi.app/olive-target": "writer" }] as Record<string, string>[]) {
      const allPods = json({ items: [dns, pod("sandbox", OLIVE, labels, "Failed"), relay] });
      for (const control of ["populated 1\n", null]) {
        const r = verify({ allPods, cgroups: [[DNS, 1, control], [OLIVE, 1, "populated 1\n"], [RELAY, 1, control]] });
        expect([labels, control, r.code, r.node]).toEqual([labels, control, 3, `노드: n0에 프로세스가 남아 있다. 올리브 파드 UID ${OLIVE}`]);
      }
    }
  });

  test("전체 파드 목록에 끝나지 않은 올리브 파드가 있으면 완료가 아니라 종료 대기(3)이다: 그사이 뜬 파드, 선택자 라벨을 잃고 대상 라벨만 남은 파드", () => {
    const session: Cg = [OLIVE, 1, "populated 1\n"];
    const rows: [string, Node][] = [
      ["노드의 목록을 읽은 뒤에 뜸", { appear: [[session]], allPods: json({ items: [dns, pod("olive-session", OLIVE, { app: "session" })] }) }],
      ["선택자 라벨을 잃음", { cgroups: [RUNNING, session], allPods: json({ items: [dns, pod("olive-session", OLIVE, { "homelab.ukyi.app/olive-target": "session" })] }) }],
    ];
    for (const [name, o] of rows) {
      const r = verify(o);
      expect([name, r.code, r.label, r.node]).toEqual([name, 3, "종료 대기", `노드: 판정하지 않음(대상별 조회에 없던 올리브 파드가 아직 끝나지 않았다: olive-session/p(UID ${OLIVE}))`]);
    }
  });

  test("노드의 목록을 읽은 뒤에 생긴 UID는 클러스터 목록을 다시 읽어 가른다. 끝까지 갈리지 않으면 완료라고 하지 않는다", () => {
    const forced = verify({ appear: [[[GONE, 1, "populated 1\n"]]] });
    expect([forced.code, forced.node]).toEqual([3, `노드: n0에 프로세스가 남아 있다. 클러스터 목록에 없는 파드 UID ${GONE}(올리브의 것인지 모른다)`]);
    const other = verify({ appear: [[[RELAY, 1, "populated 1\n"]]], allPods: [json({ items: [dns] }), json({ items: [dns, pod("sandbox", RELAY, { app: "relay" })] })] });
    expect([other.code, other.label]).toEqual([0, "정지 완료(노드 확인)"]);
    const churn = verify({ appear: [GONE, RELAY, OLIVE].map((uid): Cg[] => [[uid, 1, "populated 0\n"]]) });
    expect([churn.code, churn.label, churn.node]).toEqual([0, "정지됨(노드 미확인)", "노드: 확인하지 못함(파드가 계속 새로 생겨 클러스터 목록과 맞추지 못했다)"]);
  });

  test("올리브 네임스페이스의 파드는 Deployment가 없어도, 라벨을 잃어도 올리브 파드다: 돌고 있으면 기다리고, 끝난 것으로 나와도 프로세스가 남았으면 3이다", () => {
    const rows: Record<string, string>[] = [{ "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "session" }, { "homelab.ukyi.app/olive-target": "session" }, {}];
    for (const noDeployment of ["session", undefined]) {
      for (const labels of rows) {
        const at = (phase: string) => verify({ noDeployment, cgroups: [RUNNING, [OLIVE, 1, "populated 1\n"]], allPods: json({ items: [dns, pod("olive-session", OLIVE, labels, phase)] }) });
        const running = at("Running");
        expect([noDeployment, labels, running.code, running.node]).toEqual([noDeployment, labels, 3, `노드: 판정하지 않음(대상별 조회에 없던 올리브 파드가 아직 끝나지 않았다: olive-session/p(UID ${OLIVE}))`]);
        const ended = at("Failed");
        expect([noDeployment, labels, ended.code, ended.node]).toEqual([noDeployment, labels, 3, `노드: n0에 프로세스가 남아 있다. 올리브 파드 UID ${OLIVE}`]);
      }
    }
    const gone = verify({ noDeployment: "session" });
    expect([gone.code, gone.label]).toEqual([0, "정지 완료(노드 확인)"]);
  });

  test("성공한 목록보다 먼저 노드에 있던 UID의 잔류는 뒤에 목록을 다시 읽지 못해도 3이고, 방금 뜬 UID만으로는 3이 아니다", () => {
    const listed = (...uids: string[]) => json({ items: [dns, ...uids.map((u) => pod("sandbox", u, { app: "relay" }))] });
    const late: Cg = [RELAY, 1, "populated 1\n"];
    // 둘째 줄은 첫 바퀴에서 cgroup.events를 읽지 못했고 다음 바퀴에서 읽힌 것이다.
    const early: Node[] = [{ cgroups: [RUNNING, [GONE, 1, "populated 1\n"]], appear: [[late]] }, { cgroups: [RUNNING, [GONE, 1, null]], appear: [[late], [], [[GONE, 1, "populated 1\n"]]] }];
    for (const [i, o] of early.entries()) {
      const left = verify({ ...o, allPods: [listed(), denied] });
      expect([i, left.code, left.node]).toEqual([i, 3, `노드: n0에 프로세스가 남아 있다. 클러스터 목록에 없는 파드 UID ${GONE}(올리브의 것인지 모른다)`]);
    }
    const unread = verify({ appear: [[late]], allPods: [listed(), denied] });
    expect([unread.code, unread.node]).toEqual([0, "노드: 확인하지 못함(클러스터의 전체 파드 목록을 읽지 못했다)"]);
    const busy = verify({ appear: [RELAY, GONE, OLIVE].map((uid): Cg[] => [[uid, 1, "populated 1\n"]]), allPods: [listed(), listed(RELAY), listed(RELAY, GONE)] });
    expect([busy.code, busy.node]).toEqual([0, "노드: 확인하지 못함(파드가 계속 새로 생겨 클러스터 목록과 맞추지 못했다)"]);
  });

  test("노드의 목록을 마지막으로 읽을 때 차 있는 cgroup은 그 앞에 비었거나 없었어도 남은 것(3)이다", () => {
    const refilled = verify({ cgroups: [RUNNING, [GONE, 1, "populated 0\n"]], arrive: [[], [[GONE, 1, "populated 1\n"]]] });
    expect([refilled.code, refilled.node]).toEqual([3, `노드: n0에 프로세스가 남아 있다. 클러스터 목록에 없는 파드 UID ${GONE}(올리브의 것인지 모른다)`]);
    const ended = json({ items: [dns, pod("olive-session", OLIVE, { app: "session" }, "Failed")] });
    const appeared = verify({ arrive: [[], [[OLIVE, 1, "populated 1\n"]]], allPods: ended });
    expect([appeared.code, appeared.node]).toEqual([3, `노드: n0에 프로세스가 남아 있다. 올리브 파드 UID ${OLIVE}`]);
  });

  test("노드의 목록을 읽지 못해도 올리브 파드로 아는 UID가 차 있으면 3이다", () => {
    const r = verify({ oddDir: "extra", cgroups: [RUNNING, [OLIVE, 1, "populated 1\n"]], allPods: json({ items: [dns, pod("olive-session", OLIVE, { app: "session" }, "Failed")] }) });
    expect([r.code, r.node]).toEqual([3, `노드: n0에 프로세스가 남아 있다. 올리브 파드 UID ${OLIVE}`]);
  });

  test("차트가 렌더하는 파드 가운데 정지 대상만 올리브 파드로 본다(Deployment를 읽지 못하는 상태에서)", () => {
    const render = (chart: string, values: string): { ns: string; name: string; labels: Record<string, string> }[] => {
      const r = Bun.spawnSync(["helm", "template", chart, join(ROOT, "platform", chart), "--namespace", chart, "-f", join(ROOT, "platform", chart, "ci", values)]);
      expect([chart, r.exitCode, r.stderr.toString()]).toEqual([chart, 0, ""]);
      return (Bun.YAML.parse(r.stdout.toString()) as any[])
        .filter((d) => d?.kind === "Deployment")
        .map((d) => ({ ns: d.metadata.namespace ?? chart, name: d.metadata.name, labels: d.spec.template.metadata.labels }));
    };
    const views = oliveTargets().filter((t) => t.stop).map((target) => ({ target, namespace: "present" as const, deployment: { state: "absent" as const }, lock: "same" as const, pods: [], blind: false }));
    const node: NodeRead = { host: () => ({ state: "node", node: "n", nodes: 1 }), podUids: () => [], podCgroup: () => "absent" };
    const mine = (chart: string, values: string) => {
      const all = render(chart, values);
      const olive = all.filter((p) => checkNode({ k8s: { list: () => [pod(p.ns, OLIVE, p.labels)] } as any, node }, views).state === "running");
      return { olive: olive.map((p) => `${p.ns}/${p.name}`).sort(), rest: all.length - olive.length };
    };
    const olive = mine("olive", "session.yaml");
    expect(olive.olive).toEqual(["olive-control/supervisor", "olive-diagnosis/executor", "olive-reader/executor", "olive-session/session"]);
    const sandbox = mine("sandbox", "task-enabled.yaml");
    expect(sandbox.olive).toEqual(["sandbox/worker-task"]);
    // 대상이 아닌 파드(출구 프록시, 모델 중계)도 렌더돼 있어야 위 대조가 뜻이 있다.
    expect([olive.rest > 0, sandbox.rest > 0]).toEqual([true, true]);
  });

  test("노드가 아니거나 문맥이 다른 클러스터(시험 VM)를 가리키면 이 기계의 cgroup을 보지 않는다", () => {
    for (const o of [{ machineId: VM_ID }, { nodes: nodes(VM_ID) }]) {
      const r = verify({ ...o, cgroups: [RUNNING] });
      expect([r.code, r.headline, r.node]).toEqual([0, UNCONFIRMED, "노드: 보지 않음(이 기계는 이 클러스터의 노드가 아니다). 노드에서 homelab olive stop verify를 돌리면 확인한다"]);
    }
  });

  test("machine-id가 같아도 그 클러스터의 도는 파드가 이 기계의 cgroup에 없으면 확인하지 않는다", () => {
    const r = verify({ allPods: json({ items: [pod("kube-system", GONE, {})] }), cgroups: [[DNS, 1, "populated 0\n"]] });
    expect(r.node).toBe("노드: 확인하지 못함(클러스터에서 도는 파드가 이 기계의 cgroup에 보이지 않는다)");
  });

  test("읽지 못한 것은 없음이 아니라 확인하지 못함이고 까닭을 가른다. 종료 코드는 0이다", () => {
    const rows: [string, Node, string][] = [
      ["올리브 cgroup.events 못 읽음", { cgroups: [RUNNING, [OLIVE, 1, null]] }, "cgroup을 읽지 못한 파드가 있다"],
      ["모든 cgroup.events 못 읽음", { cgroups: [[DNS, 1, null]] }, "파드 cgroup을 읽지 못했다"],
      ["cgroup 뿌리 없음", { noTree: true, cgroups: [] }, "kubepods.slice가 없다(cgroup 꼴이 다르다)"],
      ["전체 파드 목록 못 읽음", { allPods: denied }, "클러스터의 전체 파드 목록을 읽지 못했다"],
      ["전체 파드 목록의 꼴이 다름", { allPods: json({ items: {} }) }, "클러스터의 전체 파드 목록을 읽지 못했다"],
      ["Node 목록 못 읽음", { nodes: denied }, "Node 목록을 읽지 못했다"],
      ["노드가 둘", { nodes: nodes(HOST_ID, VM_ID) }, "노드가 2개라 이 기계만 봐서는 모른다"],
      ["문맥 모름", { context: { code: 1, stderr: "error: current-context is not set\n" } }, "kubectl 문맥을 정하지 못했다"],
    ];
    for (const [name, o, why] of rows) {
      const r = verify(o);
      expect([name, r.code, r.headline, r.node]).toEqual([name, 0, `${UNCONFIRMED}. 노드를 확인하지 못했다`, `노드: 확인하지 못함(${why})`]);
    }
  });

  test("등급 폴더를 열지 못하거나(읽기 거절) 모르는 폴더가 있으면 그 안의 파드를 없는 것으로 보지 않는다", () => {
    // 폴더 자리의 파일은 ENOTDIR이다. 권한 거절은 root로 도는 러너에서 나지 않는다.
    for (const o of [{ cgroups: [[DNS, 0, "populated 1\n"]] as Cg[], brokenQos: true }, { oddDir: `extra/pod${GONE}` }]) {
      const r = verify(o);
      expect([o, r.node]).toEqual([o, "노드: 확인하지 못함(노드의 파드 cgroup 목록을 읽지 못했다)"]);
    }
  });

  test("대상 파드 목록을 읽지 못하면 노드를 보지 않고 지금처럼 1이다", () => {
    const r = verify({ targetPods: denied });
    expect([r.code, r.label, r.node]).toEqual([1, "확인 실패", "노드: 보지 않음(Kubernetes에서 정지를 확인한 뒤에만 본다)"]);
  });
});
