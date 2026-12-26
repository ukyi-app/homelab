// 정지의 노드 단계. 실제 클러스터와 이 기계의 cgroup에 닿지 않는다: kubectl은 PATH 스텁이고, cgroup·machine-id는 임시 폴더다.
// 실제 nodeRead·kubeRead를 stop verify에 물려 판정과 출력까지 본다. 대상별 읽기의 갈래는 olive.test.ts가 본다.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadCtx } from "../../src/core/command";
import { makeExec } from "../../src/core/exec";
import { pinned } from "../../src/core/kube-context";
import { nodeRead, podCgroupDirs } from "../../src/core/node";
import { oliveTargets } from "../../src/core/names";
import { EXIT } from "../../src/core/result";
import { stopVerify } from "../../src/commands/olive-stop";
import { expectPlanReadOnly, kubectlRule, rule, stubSandbox, testCtx, testRoot, type Resp, type Rule } from "../harness";

const HOST_ID = "0123456789abcdef0123456789abcdef";
const VM_ID = "fedcba9876543210fedcba9876543210";
const OLIVE = "8afa2150-81af-4018-9753-0183509606ad";
const DNS = "1b5d2dd3-e830-49fd-bb90-4e93022446e8";
const GONE = "2c6e3ee4-f941-4a0e-8ca1-5fa4133557f9";
const PIN = "--context=here";

const json = (x: unknown): Resp => ({ stdout: JSON.stringify(x) });
const denied: Resp = { code: 1, stderr: "Error from server (Forbidden): denied\n" };
const nodes = (...ids: string[]) => json({ items: ids.map((id, i) => ({ metadata: { name: `n${i}` }, status: { nodeInfo: { machineID: id } } })) });
const pod = (namespace: string, uid: string, labels: Record<string, string>, phase = "Running") => ({ metadata: { name: "p", namespace, uid, labels }, status: { phase } });
const dns = pod("kube-system", DNS, { "k8s-app": "kube-dns" });

type Cg = [uid: string, qos: 0 | 1 | 2, events: string | null];
type Node = { cgroups?: Cg[]; machineId?: string; nodes?: Resp; allPods?: Resp; context?: Resp; noTree?: boolean; brokenQos?: boolean; targetPods?: Resp };

function verify(o: Node) {
  const targets = oliveTargets().filter((t) => t.stop);
  const rules: Rule[] = [rule(["kubectl", "config", "current-context"], o.context ?? { stdout: "here\n" })];
  const both = (args: (string | RegExp)[], resp: Resp) => rules.push(kubectlRule([PIN, ...args], resp), kubectlRule(args, resp));
  both(["get", "nodes", "-o", "json"], o.nodes ?? nodes(HOST_ID));
  both(["get", "pods", "-A", "-o", "json"], o.allPods ?? json({ items: [dns] }));
  for (const t of targets) {
    both(["get", "namespaces", t.namespace, "-o", "json"], json({ kind: "Namespace", metadata: { name: t.namespace } }));
    both(["-n", t.namespace, "get", "deployments.apps", t.deployment, "-o", "json"], json({ kind: "Deployment", metadata: { name: t.deployment, namespace: t.namespace }, spec: { replicas: 0, selector: { matchLabels: { app: t.id } } } }));
    both(["-n", t.namespace, "get", "resourcequotas", "olive-stop", "-o", "json"], json({ kind: "ResourceQuota", metadata: { name: "olive-stop", namespace: t.namespace, labels: { "homelab.ukyi.app/olive-stop": "lock" } }, spec: { hard: { pods: "0" } } }));
    both(["-n", t.namespace, "get", "pods", "-l", `app=${t.id}`, "-o", "json"], o.targetPods ?? json({ kind: "List", metadata: {}, items: [] }));
  }
  const root = mkdtempSync(join(testRoot(), "node-"));
  const paths = { cgroup: join(root, "cgroup"), machineId: join(root, "machine-id") };
  writeFileSync(paths.machineId, `${o.machineId ?? HOST_ID}\n`);
  if (!o.noTree) mkdirSync(join(paths.cgroup, "kubepods.slice"), { recursive: true });
  for (const [uid, qos, events] of o.cgroups ?? [[DNS, 1, "populated 1\n"]]) {
    const dir = podCgroupDirs(paths.cgroup, uid)[qos]!;
    mkdirSync(dir, { recursive: true });
    if (events !== null) writeFileSync(join(dir, "cgroup.events"), events);
  }
  if (o.brokenQos) writeFileSync(join(paths.cgroup, "kubepods.slice", "kubepods-burstable.slice"), "");
  const t = testCtx("plan", rules);
  // 실제 문맥 고정은 그대로 쓰고 노드 경로의 뿌리만 임시 폴더로 바꾼다.
  const exec = makeExec("read", { env: stubSandbox(rules).env });
  const c = {
    ...t.ctx,
    oliveAdmin: {
      ...t.ctx.oliveAdmin,
      pin() {
        const p = t.ctx.oliveAdmin.pin();
        return p === null ? null : { ...p, read: { ...p.read, node: nodeRead(pinned(exec, p.context), paths) } };
      },
    },
  } as ReadCtx;
  const r = stopVerify(false).plan(c);
  expectPlanReadOnly(t.calls());
  return { ...r, code: EXIT[r.status], node: r.lines.find((l) => l.startsWith("노드: ")) };
}

const RUNNING: Cg = [DNS, 1, "populated 1\n"];
const FACTS = "자물쇠 5/5곳 걸림, 실행 파드 0개(삭제 중 0개, 강제 삭제 중 0개)";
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

  test("끝난 것으로 나오는 올리브 파드라도 프로세스가 남았으면 올리브 파드라고 말한다. 같은 네임스페이스의 다른 파드는 세지 않는다", () => {
    const relay = "3d7f4ff5-0a52-4b1f-9db2-60b5244668a0";
    const allPods = json({ items: [dns, pod("sandbox", OLIVE, { app: "writer", x: "1" }, "Failed"), pod("sandbox", relay, { app: "relay" })] });
    const r = verify({ allPods, cgroups: [RUNNING, [OLIVE, 1, "populated 1\n"], [relay, 1, "populated 1\n"]] });
    expect([r.code, r.node]).toEqual([3, `노드: n0에 프로세스가 남아 있다. 올리브 파드 UID ${OLIVE}`]);
  });

  test("노드가 아니거나 문맥이 다른 클러스터(시험 VM)를 가리키면 이 기계의 cgroup을 보지 않는다", () => {
    for (const o of [{ machineId: VM_ID }, { nodes: nodes(VM_ID) }]) {
      const r = verify({ ...o, cgroups: [RUNNING] });
      expect([r.code, r.headline, r.node]).toEqual([0, UNCONFIRMED, "노드: 보지 않음(이 기계는 이 클러스터의 노드가 아니다). 노드에서 homelab olive stop verify를 돌리면 확인한다"]);
    }
  });

  test("machine-id가 같아도 그 클러스터의 도는 파드가 이 기계의 cgroup에 없으면 확인하지 않는다", () => {
    const r = verify({ allPods: json({ items: [pod("kube-system", GONE, {})] }), cgroups: [RUNNING] });
    expect(r.node).toBe("노드: 확인하지 못함(클러스터에서 도는 파드가 이 기계의 cgroup에 보이지 않는다)");
  });

  test("읽지 못한 것은 없음이 아니라 확인하지 못함이고 까닭을 가른다. 종료 코드는 0이다", () => {
    const rows: [string, Node, string][] = [
      ["올리브 cgroup.events 못 읽음", { cgroups: [RUNNING, [OLIVE, 1, null]] }, "cgroup을 읽지 못한 파드가 있다"],
      ["모든 cgroup.events 못 읽음", { cgroups: [[DNS, 1, null]] }, "파드 cgroup을 읽지 못했다"],
      ["cgroup 뿌리 없음", { noTree: true, cgroups: [] }, "kubepods.slice가 없다(cgroup 꼴이 다르다)"],
      ["전체 파드 목록 못 읽음", { allPods: denied }, "클러스터의 전체 파드 목록을 읽지 못했다"],
      ["Node 목록 못 읽음", { nodes: denied }, "Node 목록을 읽지 못했다"],
      ["노드가 둘", { nodes: nodes(HOST_ID, VM_ID) }, "노드가 2개라 이 기계만 봐서는 모른다"],
      ["문맥 모름", { context: { code: 1, stderr: "error: current-context is not set\n" } }, "kubectl 문맥을 정하지 못했다"],
    ];
    for (const [name, o, why] of rows) {
      const r = verify(o);
      expect([name, r.code, r.headline, r.node]).toEqual([name, 0, `${UNCONFIRMED}. 노드를 확인하지 못했다`, `노드: 확인하지 못함(${why})`]);
    }
  });

  test("등급 폴더를 열지 못하면(읽기 거절) 그 안의 파드를 없는 것으로 보지 않는다", () => {
    // 폴더 자리의 파일은 ENOTDIR이다. 권한 거절은 root로 도는 러너에서 나지 않는다.
    const r = verify({ cgroups: [[DNS, 0, "populated 1\n"]], brokenQos: true });
    expect(r.node).toBe("노드: 확인하지 못함(노드의 파드 cgroup 목록을 읽지 못했다)");
  });

  test("대상 파드 목록을 읽지 못하면 노드를 보지 않고 지금처럼 1이다", () => {
    const r = verify({ targetPods: denied });
    expect([r.code, r.label, r.node]).toEqual([1, "확인 실패", "노드: 보지 않음(Kubernetes에서 정지를 확인한 뒤에만 본다)"]);
  });
});
