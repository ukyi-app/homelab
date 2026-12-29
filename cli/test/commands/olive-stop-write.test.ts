// homelab olive stop on|off의 판정과 순서. 클러스터·봇에 닿지 않는다: pin()이 내는 읽기·쓰기·현관 포트를 가짜로 둔다.
// 어댑터 자체(kubectl argv, 자물쇠 모양, 지켜보기)는 core/olive-stop.test.ts, 봇 출력 해석은 아래 frontStopSet 시험이 본다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BotFrontStop, BotFrontStopSet, BotStopView, HoldZero, NodeRead, RunPod, StopLockState, WriteCtx } from "../../src/core/command";
import type { ExecResult } from "../../src/core/exec";
import { oliveTargets } from "../../src/core/names";
import { botWrite } from "../../src/core/podops";
import { EXIT } from "../../src/core/result";
import { DECLARED_APP, stopOffAction, stopOnAction } from "../../src/commands/olive-stop-write";

const ROOT = join(import.meta.dir, "../../..");
const SPACES = [...new Set(oliveTargets().filter((t) => t.stop).map((t) => t.namespace))];
const STOP_DEPS = oliveTargets().filter((t) => t.stop).map((t) => `${t.namespace}/${t.deployment}`);
const STOP_IDS = oliveTargets().filter((t) => t.stop).map((t) => ({ id: t.id, dep: `${t.namespace}/${t.deployment}` }));

type Space = { exists: boolean; lock: StopLockState; replicas: Record<string, number | null>; pods: number };
type FrontAnswer = BotFrontStopSet | ((action: "on" | "off") => BotFrontStopSet);
type World = {
  spaces: Record<string, Space>;
  front: FrontAnswer;
  lockSetFails?: string[];
  lockClearFails?: string[];
  // 삭제는 됐는데 응답을 받지 못한 곳(삭제 응답 시간 초과, 삭제 뒤 재조회 실패). stopLockClear가 던진다.
  lockClearAfterDelete?: string[];
  holdResult?: HoldZero["result"];
  // Deployment 조회만 실패하는 장애: 읽기는 던지고, holdZero는 읽은 값이 없어 0을 쓰지 않은 채 unconfirmed다.
  deployUnread?: boolean;
  replicasFails?: string[];
  // 지켜보기가 0을 확인한 뒤·자물쇠를 지운 뒤 다른 동기화가 replicas를 1로 올리는 대상(ns/Deployment).
  raiseAfterHold?: string[];
  raiseAfterUnlock?: string[];
  // 끝에 다시 읽는 현관 원장. 없으면 ledgerFront의 지금 상태, 그것도 없으면 읽지 못함이다.
  frontRead?: () => BotFrontStop;
  // 전체 파드 목록과 노드 읽기. 없으면 이 기계는 노드가 아니다.
  allPods?: () => unknown[];
  node?: NodeRead;
  // 0을 쓰면 파드가 사라지는 세계.
  podsLeaveOnZero?: boolean;
  log: string[];
};

const answered = (exit: number, result: string, stop: BotStopView | null): BotFrontStopSet => ({ state: "answered", exit, result, stop, pod: "app-homelab-bot/p" });
const stopped = (g: number): BotStopView => ({ state: "recorded", generation: g, phase: "stopped", stopped: true });
const released = (g: number): BotStopView => ({ state: "recorded", generation: g, phase: "released", stopped: false });
const unreached: BotFrontStopSet = { state: "unreached", why: "failed", pod: null };

// 봇 원장을 흉내 낸 현관: 걸기는 세대를 올려 정지로, 풀기는 풀림으로(링크 꺼짐) 또는 풀기 준비로(링크 켜짐) 적는다.
function ledgerFront(linked = false) {
  let gen = 0;
  let phase: "stopped" | "released" | "release_prepared" | null = null;
  const view = (): BotStopView => (phase === null ? { state: "absent" } : { state: "recorded", generation: gen, phase, stopped: phase !== "released" });
  const set = (action: "on" | "off"): BotFrontStopSet => {
    if (action === "on") {
      if (phase === "stopped") return answered(0, "already_stopped", stopped(gen));
      gen += 1;
      phase = "stopped";
      return answered(0, "stopped", stopped(gen));
    }
    if (phase === null || phase === "released") return answered(0, "not_stopped", phase === null ? { state: "absent" } : released(gen));
    if (linked) {
      phase = "release_prepared";
      return answered(3, "release_pending", { state: "recorded", generation: gen, phase: "release_prepared", stopped: true });
    }
    phase = "released";
    return answered(0, "released", released(gen));
  };
  return Object.assign(set, { view });
}

function freshSpaces(o: { lock?: StopLockState; replicas?: number; pods?: number } = {}): Record<string, Space> {
  const out: Record<string, Space> = {};
  for (const t of oliveTargets().filter((x) => x.stop)) {
    const s = (out[t.namespace] ??= { exists: true, lock: o.lock ?? "absent", replicas: {}, pods: o.pods ?? 0 });
    s.replicas[t.deployment] = o.replicas ?? 1;
  }
  return out;
}

const pod = (ns: string, i: number): RunPod => ({ name: `p${i}`, uid: `00000000-0000-4000-8000-00000000000${i}`, phase: "Running", nodeName: "n", deletionTimestamp: null, deletionGracePeriodSeconds: null, terminationGracePeriodSeconds: 30, forceDeleting: false });

function ctx(w: World): WriteCtx {
  const space = (ns: string) => w.spaces[ns]!;
  const raise = (ids: string[] | undefined) => {
    for (const id of ids ?? []) {
      const [ns, dep] = id.split("/") as [string, string];
      space(ns).replicas[dep] = 1;
    }
  };
  const read = {
    k8s: {
      get(kind: string, ns: string | null, name: string) {
        if (kind === "namespace") return w.spaces[name]?.exists ? { kind: "Namespace", metadata: { name } } : null;
        const s = space(ns!);
        if (w.deployUnread) throw new Error("deployments: connection refused");
        const r = s.replicas[name];
        if (!s.exists || r === undefined || r === null) return null;
        return { kind: "Deployment", metadata: { name, namespace: ns }, spec: { replicas: r, selector: { matchLabels: { app: name } } } };
      },
      list: () => w.allPods?.() ?? [],
    },
    // 노드 판정의 갈래는 olive-stop-node.test.ts가 본다.
    node: w.node ?? { host: () => ({ state: "not-node" }), podUids: () => "unreadable", podCgroup: () => "unreadable" },
    olive: {
      stopLock: (ns: string) => space(ns).lock,
      runPods: (ns: string) => Array.from({ length: space(ns).pods }, (_, i) => pod(ns, i)),
    },
  };
  const write = {
    olive: {
      setReplicas(ns: string, dep: string, n: 0 | 1) {
        w.log.push(`replicas ${ns}/${dep} ${n}`);
        if (w.replicasFails?.includes(`${ns}/${dep}`)) throw new Error("x");
        space(ns).replicas[dep] = n;
      },
      stopLockSet(ns: string) {
        w.log.push(`lock ${ns}`);
        if (w.lockSetFails?.includes(ns)) throw new Error("x");
        const before = space(ns).lock;
        if (before !== "absent") return before;
        space(ns).lock = "same";
        return "created";
      },
      stopLockClear(ns: string) {
        w.log.push(`unlock ${ns}`);
        if (w.lockClearFails?.includes(ns)) throw new Error("x");
        const before = space(ns).lock;
        if (w.lockClearAfterDelete?.includes(ns)) {
          space(ns).lock = "absent";
          throw new Error("x");
        }
        if (before === "absent") return "absent";
        if (before !== "same") return before;
        space(ns).lock = "absent";
        raise(w.raiseAfterUnlock);
        return "deleted";
      },
      holdZero(o: { targets: { ns: string; deployment: string }[]; apps: string[]; timeoutSec: number }): HoldZero {
        w.log.push(`hold ${o.apps.join(",")}`);
        if (w.deployUnread) return { result: "unconfirmed", targets: o.targets.map((t) => ({ ...t, last: "unread", rezeroed: 0, writeFailed: 0 })), syncing: [], unreadApps: [], missingApps: [] };
        for (const t of o.targets) {
          space(t.ns).replicas[t.deployment] = 0;
          if (w.podsLeaveOnZero) space(t.ns).pods = 0;
        }
        raise(w.raiseAfterHold);
        return { result: w.holdResult ?? "zero", targets: o.targets.map((t) => ({ ...t, last: 0, rezeroed: 1, writeFailed: 0 })), syncing: [], unreadApps: [], missingApps: [] };
      },
    },
  };
  const bot = {
    frontStop(): BotFrontStop {
      w.log.push("front status");
      if (w.frontRead) return w.frontRead();
      const view = (w.front as { view?: () => BotStopView }).view;
      return view ? { state: "read", stop: view(), pod: "app-homelab-bot/p" } : { state: "unreached", why: "failed", pod: "app-homelab-bot/p" };
    },
    frontStopSet(action: "on" | "off") {
      w.log.push(`front ${action}`);
      return typeof w.front === "function" ? w.front(action) : w.front;
    },
  };
  return { oliveAdmin: { pin: () => ({ context: "homelab", read, write, bot }) } } as unknown as WriteCtx;
}

const on = (w: World) => stopOnAction(false).apply!(ctx(w));
const off = (w: World) => stopOffAction(false).apply!(ctx(w));
const locks = (w: World) => SPACES.map((ns) => w.spaces[ns]!.lock);
const allHeld = (w: World) => locks(w).every((l) => l === "same");
const anyUp = (w: World) => Object.values(w.spaces).some((s) => Object.values(s.replicas).some((r) => r !== 0));

describe("stop on", () => {
  test("현관 원장에 먼저 적고 자물쇠·replicas 0을 건다. 다 확인되면 0이다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), log: [] };
    const o = on(w);
    expect([o.status, EXIT[o.status]]).toEqual(["done", 0]);
    expect(w.log[0]).toBe("front on");
    expect(w.log.filter((l) => l.startsWith("lock ")).sort()).toEqual(SPACES.map((ns) => `lock ${ns}`).sort());
    expect(w.log.indexOf(`lock ${SPACES[0]}`)).toBeGreaterThan(0);
    expect(allHeld(w)).toBe(true);
    expect(anyUp(w)).toBe(false);
    expect(o.lines.join("\n")).toContain("접수(현관): 정지 원장에 적음(결과 stopped, 세대 1 stopped)");
  });

  test("현관 원장에 적지 못해도(닿지 못함·읽지 못함·준비 중) 자물쇠와 replicas 0은 걸고, 결과는 1이다", () => {
    for (const front of [unreached, answered(1, "unreadable", null), answered(1, "failed", null), answered(3, "stop_pending", { state: "recorded", generation: 2, phase: "stop_prepared", stopped: true })]) {
      const w: World = { spaces: freshSpaces(), front, log: [] };
      const o = on(w);
      expect([front, o.status, o.label]).toEqual([front, "failed", "현관 기록 실패"]);
      expect([front, allHeld(w), anyUp(w)]).toEqual([front, true, false]);
      expect(o.headline).toContain("현관 정지 원장에 적지 못함");
    }
  });

  test("다시 걸어도 같다: 새 세대·새 자물쇠를 만들지 않고 0이다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), log: [] };
    on(w);
    const first = structuredClone(w.spaces);
    const again = on(w);
    expect(again.status).toBe("done");
    expect(w.spaces).toEqual(first);
    expect(again.lines.join("\n")).toContain("결과 already_stopped, 세대 1 stopped");
  });

  test("자물쇠를 한 곳이라도 걸지 못하면 차단 미완(1)이고, 그래도 나머지 자물쇠와 replicas 0은 건다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), lockSetFails: [SPACES[0]!], log: [] };
    const o = on(w);
    expect([o.status, o.label]).toEqual(["failed", "차단 미완"]);
    expect(SPACES.slice(1).every((ns) => w.spaces[ns]!.lock === "same")).toBe(true);
    expect(anyUp(w)).toBe(false);
  });

  test("replicas 0을 확정하지 못하면 1이고 자물쇠는 그대로다. 파드가 남았으면 대기(3)다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), holdResult: "unconfirmed", log: [] };
    expect(on(w).label).toBe("replicas 미확정");
    expect(allHeld(w)).toBe(true);
    const p: World = { spaces: freshSpaces({ pods: 1 }), front: ledgerFront(), log: [] };
    const o = on(p);
    expect([o.status, EXIT[o.status]]).toEqual(["waiting", 3]);
  });

  test("Deployment를 읽지 못해 지켜보기가 0을 쓰지 않아도 대상마다 0 쓰기를 지켜보기보다 먼저 한 번 시도한다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), deployUnread: true, log: [] };
    const o = on(w);
    const hold = w.log.findIndex((l) => l.startsWith("hold "));
    for (const id of STOP_DEPS) {
      const at = w.log.indexOf(`replicas ${id} 0`);
      expect([id, at >= 0 && at < hold]).toEqual([id, true]);
    }
    expect(anyUp(w)).toBe(false);
    expect([o.status, o.label]).toEqual(["failed", "replicas 미확정"]);
  });

  test("지켜보기가 0을 확인한 뒤 끝 조회 전에 replicas가 다시 오르면 정지됨이 아니라 replicas 미확정(1)이다", () => {
    for (const { id, dep } of STOP_IDS) {
      const w: World = { spaces: freshSpaces(), front: ledgerFront(), raiseAfterHold: [dep], log: [] };
      const o = on(w);
      expect([id, o.status, EXIT[o.status], o.label]).toEqual([id, "failed", 1, "replicas 미확정"]);
      expect([id, o.headline]).toEqual([id, expect.stringContaining(id)]);
    }
  });

  test("끝에 다시 읽은 현관 원장이 정지가 아니거나 읽지 못하면 정지됨이 아니라 1이다", () => {
    const reads: BotFrontStop[] = [
      { state: "read", stop: released(2), pod: "app-homelab-bot/p" },
      { state: "read", stop: { state: "absent" }, pod: "app-homelab-bot/p" },
      { state: "read", stop: { state: "recorded", generation: 1, phase: "release_prepared", stopped: true }, pod: "app-homelab-bot/p" },
      { state: "unreached", why: "timeout", pod: "app-homelab-bot/p" },
    ];
    for (const r of reads) {
      const w: World = { spaces: freshSpaces(), front: ledgerFront(), frontRead: () => r, log: [] };
      const o = on(w);
      expect([r, o.status, o.label]).toEqual([r, "failed", "현관 확인 실패"]);
      expect([r, allHeld(w), anyUp(w)]).toEqual([r, true, false]);
    }
    const ok: World = { spaces: freshSpaces(), front: ledgerFront(), log: [] };
    expect(on(ok).status).toBe("done");
    expect(ok.log.at(-1)).toBe("front status");
  });

  test("0 쓰기도 실패하면 실패한 대상을 이름으로 보이고 1이다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), deployUnread: true, replicasFails: STOP_DEPS, log: [] };
    const o = on(w);
    expect([o.status, EXIT[o.status]]).toEqual(["failed", 1]);
    const line = o.lines.find((l) => l.startsWith("replicas 0 쓰기 실패")) ?? "";
    for (const id of STOP_DEPS) expect([id, line.includes(id)]).toEqual([id, true]);
  });

  test("파드를 식별할 수 없는 대상(Deployment 없는 작성 대상)이 있으면 기다려도 풀리지 않아 대기가 아니라 1이다", () => {
    const spaces = freshSpaces();
    spaces.sandbox!.replicas["worker-task"] = null;
    const w: World = { spaces, front: ledgerFront(), log: [] };
    const o = on(w);
    expect([o.status, o.label]).toEqual(["failed", "확인 실패"]);
    expect(allHeld(w)).toBe(true);
  });

  test("없는 네임스페이스에는 자물쇠를 걸지 않고, 지켜볼 Application은 대상을 선언한 곳에서 고른다", () => {
    const spaces = freshSpaces();
    for (const ns of SPACES.filter((n) => n !== "sandbox")) spaces[ns]!.exists = false;
    const w: World = { spaces, front: ledgerFront(), log: [] };
    expect(on(w).status).toBe("done");
    expect(w.log.filter((l) => l.startsWith("lock "))).toEqual(["lock sandbox"]);
    expect(w.log).toContain("hold sandbox");
  });

  test("노드에서 돌리면 파드가 사라진 뒤 cgroup까지 보고, 내리기 전에 본 UID가 남았으면 올리브 파드라고 말하고 대기(3)다", () => {
    const mine = pod("x", 0).uid;
    const OTHER = "11111111-1111-4111-8111-111111111111";
    const list = [{ metadata: { namespace: "kube-system", uid: OTHER, labels: {} } }];
    const run = (cgroup: "absent" | "populated", uids = [mine, OTHER], allPods: () => unknown[] = () => list) => {
      const node: NodeRead = { host: () => ({ state: "node", node: "n", nodes: 1 }), podUids: () => uids, podCgroup: (u) => (u === mine ? cgroup : "populated") };
      return on({ spaces: freshSpaces({ pods: 1 }), front: ledgerFront(), podsLeaveOnZero: true, node, allPods, log: [] });
    };
    const gone = run("absent");
    expect([gone.status, gone.label]).toEqual(["done", "정지 완료(노드 확인)"]);
    expect(gone.headline).toStartWith("정지 완료(노드 확인): 현관 원장 정지, 자물쇠 7/7곳 걸림");
    const denied = () => {
      throw new Error("pods: denied");
    };
    // 노드의 폴더 목록에서 빠졌거나 전체 파드 목록을 읽지 못해도 내리기 전에 본 UID는 직접 읽는다.
    for (const left of [run("populated"), run("populated", [OTHER]), run("populated", [mine, OTHER], denied)]) {
      expect([left.status, EXIT[left.status], left.label]).toEqual(["waiting", 3, "종료 대기"]);
      expect(left.headline).toStartWith("차단됨, 종료 대기: 노드에 프로세스가 남은 파드 1개. 현관 원장 정지, 자물쇠 7/7곳 걸림");
      expect(left.lines).toContain(`노드: n에 프로세스가 남아 있다. 올리브 파드 UID ${mine}`);
      expect(left.next).toStartWith("잠시 뒤 노드에서 다시: homelab olive stop verify");
    }
  });

  test("내리기 전에 본 UID의 폴더가 노드의 목록을 마지막으로 읽을 때 새로 나타나 차 있으면 대기(3)다", () => {
    const mine = pod("x", 0).uid;
    const OTHER = "11111111-1111-4111-8111-111111111111";
    let reads = 0;
    const node: NodeRead = {
      host: () => ({ state: "node", node: "n", nodes: 1 }),
      podUids: () => (++reads < 2 ? [OTHER] : [OTHER, mine]),
      podCgroup: (u) => (u === mine && reads < 2 ? "absent" : "populated"),
    };
    const o = on({ spaces: freshSpaces({ pods: 1 }), front: ledgerFront(), podsLeaveOnZero: true, node, allPods: () => [{ metadata: { namespace: "kube-system", uid: OTHER, labels: {} } }], log: [] });
    expect([EXIT[o.status], o.label, o.lines.includes(`노드: n에 프로세스가 남아 있다. 올리브 파드 UID ${mine}`)]).toEqual([3, "종료 대기", true]);
  });

  test("다른 앱의 파드가 끝나는 중이라 목록에 없는 UID가 남아도 대기(3)이고, 끝난 뒤 다시 걸면 0이다. 노드를 읽지 못한 것은 0이다", () => {
    const OTHER = "11111111-1111-4111-8111-111111111111";
    const STRAY = "22222222-2222-4222-8222-222222222222";
    let stray: "absent" | "populated" = "populated";
    const node: NodeRead = { host: () => ({ state: "node", node: "n", nodes: 1 }), podUids: () => [OTHER, STRAY], podCgroup: (u) => (u === STRAY ? stray : "populated") };
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), node, allPods: () => [{ metadata: { namespace: "kube-system", uid: OTHER, labels: {} } }], log: [] };
    const first = on(w);
    expect([EXIT[first.status], first.lines.includes(`노드: n에 프로세스가 남아 있다. 클러스터 목록에 없는 파드 UID ${STRAY}(올리브의 것인지 모른다)`)]).toEqual([3, true]);
    stray = "absent";
    const again = on(w);
    expect([EXIT[again.status], again.label]).toEqual([0, "정지 완료(노드 확인)"]);
    const unread = on({ ...w, node: { ...node, podUids: () => "unreadable" } });
    expect([EXIT[unread.status], unread.label]).toEqual([0, "정지됨(노드 미확인)"]);
  });

  test("Kubernetes에서 정지를 확인하지 못했으면 노드를 읽지 않는다", () => {
    const node: NodeRead = { host: () => { throw new Error("노드를 읽었다"); }, podUids: () => [], podCgroup: () => "absent" };
    const o = on({ spaces: freshSpaces({ pods: 1 }), front: ledgerFront(), node, log: [] });
    expect([o.status, o.lines.includes("노드: 보지 않음(Kubernetes에서 정지를 확인한 뒤에만 본다)")]).toEqual(["waiting", true]);
  });

  test("plan은 아무것도 쓰거나 현관에 exec하지 않는다", () => {
    const w: World = { spaces: freshSpaces(), front: ledgerFront(), log: [] };
    const c = ctx(w) as any;
    const o = stopOnAction(false).plan(c.oliveAdmin.pin().read);
    expect(o.status).toBe("pending");
    expect(w.log).toEqual([]);
  });
});

describe("stop off", () => {
  const stoppedWorld = (front: FrontAnswer, extra: Partial<World> = {}): World => {
    const w: World = { spaces: freshSpaces(), front, log: [], ...extra };
    expect(on(w).status).toBe("done");
    w.log = [];
    return w;
  };

  test("현관 원장에 풀기를 적은 뒤 자물쇠를 지우고 0이다. replicas는 올리지 않는다", () => {
    const w = stoppedWorld(ledgerFront());
    const o = off(w);
    expect([o.status, EXIT[o.status]]).toEqual(["done", 0]);
    expect(w.log[0]).toBe("front off");
    expect(locks(w).every((l) => l === "absent")).toBe(true);
    expect(w.log.some((l) => l.startsWith("replicas "))).toBe(false);
    expect(anyUp(w)).toBe(false);
  });

  test("링크가 켜진 현관이 풀기 준비(release_pending)를 적으면 자물쇠를 지우고 대기(3)다", () => {
    const w = stoppedWorld(ledgerFront(true));
    const o = off(w);
    expect([o.status, EXIT[o.status], o.label]).toEqual(["waiting", 3, "현관 풀기 대기"]);
    expect(locks(w).every((l) => l === "absent")).toBe(true);
  });

  test("현관 원장에 풀기를 적지 못하면 자물쇠를 하나도 지우지 않고 1이다", () => {
    const cases: BotFrontStopSet[] = [
      unreached,
      { state: "unreached", why: "timeout", pod: "app-homelab-bot/p" },
      answered(1, "unreadable", null),
      answered(1, "failed", null),
      answered(3, "stop_pending", { state: "recorded", generation: 2, phase: "stop_prepared", stopped: true }),
      // 꼴이 어긋난 답(풀렸다면서 원장은 정지)도 적었다고 보지 않는다.
      answered(0, "released", stopped(1)),
    ];
    for (const front of cases) {
      const w = stoppedWorld(ledgerFront());
      w.front = front;
      const o = off(w);
      expect([front, o.status, o.label]).toEqual([front, "failed", "현관 기록 실패"]);
      expect([front, w.log.filter((l) => l.startsWith("unlock "))]).toEqual([front, []]);
      expect([front, allHeld(w)]).toEqual([front, true]);
    }
  });

  test("실행 파드가 남았거나 replicas가 0이 아니면 현관에도 쓰지 않고 1이다", () => {
    const pods = stoppedWorld(ledgerFront());
    pods.spaces[SPACES[0]!]!.pods = 1;
    const up = stoppedWorld(ledgerFront());
    const sp = up.spaces[SPACES[0]!]!;
    sp.replicas[Object.keys(sp.replicas)[0]!] = 1;
    for (const w of [pods, up]) {
      const o = off(w);
      expect([o.status, o.label]).toEqual(["failed", "풀지 않음"]);
      expect(w.log).toEqual([]);
      expect(allHeld(w)).toBe(true);
    }
  });

  test("다시 풀어도 같다: 이미 풀렸으면 지울 것 없이 0이다", () => {
    const w = stoppedWorld(ledgerFront());
    off(w);
    w.log = [];
    const again = off(w);
    expect(again.status).toBe("done");
    expect(w.log).toEqual(["front off", "front status"]);
    expect(again.lines.join("\n")).toContain("결과 not_stopped");
  });

  test("자물쇠를 다 지우지 못하면 원장을 다시 정지로 적고 지운 자물쇠를 다시 걸며 1이다", () => {
    const w = stoppedWorld(ledgerFront(), { lockClearFails: [SPACES[1]!] });
    const o = off(w);
    expect([o.status, o.label]).toEqual(["failed", "풀기 실패, 정지로 되돌림"]);
    expect(w.log.filter((l) => l.startsWith("front "))).toEqual(["front off", "front on"]);
    expect(allHeld(w)).toBe(true);
    expect(o.lines.join("\n")).toContain("세대 2 stopped");
  });

  test("삭제는 됐는데 응답을 받지 못한 네임스페이스(던진 곳)도 되돌릴 때 다시 잠근다", () => {
    const w = stoppedWorld(ledgerFront(), { lockClearAfterDelete: [SPACES[0]!] });
    const o = off(w);
    expect([o.status, o.label]).toEqual(["failed", "풀기 실패, 정지로 되돌림"]);
    expect(w.log).toContain(`lock ${SPACES[0]}`);
    expect(allHeld(w)).toBe(true);
  });

  test("다시 잠그지 못한 네임스페이스는 이름으로 보이고 1이다", () => {
    const w = stoppedWorld(ledgerFront(), { lockClearAfterDelete: [SPACES[0]!] });
    w.lockSetFails = [SPACES[0]!];
    const o = off(w);
    expect([o.status, EXIT[o.status], o.label]).toEqual(["failed", 1, "풀기 실패, 되돌리기 미완"]);
    expect(o.lines.find((l) => l.startsWith("차단:"))).toContain(`다시 걸지 못함: ${SPACES[0]}`);
  });

  test("풀기를 원장에 적었는지 모르면(시간 초과·kubectl 실패) 원장을 다시 정지로 적고 자물쇠는 그대로 둔다", () => {
    for (const why of ["timeout", "failed"] as const) {
      const ledger = ledgerFront();
      const w = stoppedWorld(ledger);
      // 원장에는 풀기가 적혔고 답만 받지 못했다.
      w.front = (a) => {
        const r = ledger(a);
        return a === "off" ? { state: "unreached", why, pod: "app-homelab-bot/p" } : r;
      };
      const o = off(w);
      expect([why, o.status, o.label]).toEqual([why, "failed", "현관 기록 실패"]);
      expect([why, w.log.filter((l) => l.startsWith("front "))]).toEqual([why, ["front off", "front on"]]);
      expect([why, w.log.filter((l) => l.startsWith("unlock "))]).toEqual([why, []]);
      expect([why, allHeld(w)]).toEqual([why, true]);
      expect(o.lines.join("\n")).toContain("세대 2 stopped");
    }
    // 봇이 답했지만 원장이 정지가 아니라고 하면(꼴이 어긋난 답) 다시 정지로 적는다.
    const odd = stoppedWorld(ledgerFront());
    odd.front = (a) => (a === "off" ? answered(1, "failed", released(1)) : answered(0, "stopped", stopped(2)));
    expect(off(odd).lines.join("\n")).toContain("되돌리기 접수(현관): 정지 원장에 적음(결과 stopped, 세대 2 stopped)");
    // 닿지 못한 것이 확실하면(봇 파드 없음·옛 이미지) 다시 적지 않는다.
    for (const why of ["no-pod", "old-image"] as const) {
      const w = stoppedWorld(ledgerFront());
      w.front = { state: "unreached", why, pod: null };
      off(w);
      expect([why, w.log.filter((l) => l.startsWith("front "))]).toEqual([why, ["front off"]]);
    }
  });

  test("자물쇠를 지운 뒤 끝 조회에서 replicas가 0이 아니면 풀림이 아니라 1이다", () => {
    for (const { id, dep } of STOP_IDS) {
      const w = stoppedWorld(ledgerFront(), { raiseAfterUnlock: [dep] });
      const o = off(w);
      expect([id, o.status, EXIT[o.status], o.label]).toEqual([id, "failed", 1, "끝 확인 실패"]);
      expect([id, o.headline]).toEqual([id, expect.stringContaining(id)]);
    }
  });

  test("끝에 다시 읽은 현관 원장이 풀기 답과 다르거나 읽지 못하면 풀림이 아니라 1이다", () => {
    const reads: BotFrontStop[] = [
      { state: "read", stop: stopped(2), pod: "app-homelab-bot/p" },
      { state: "read", stop: { state: "recorded", generation: 2, phase: "stop_prepared", stopped: true }, pod: "app-homelab-bot/p" },
      { state: "unreached", why: "failed", pod: "app-homelab-bot/p" },
    ];
    for (const r of reads) {
      const w = stoppedWorld(ledgerFront());
      w.frontRead = () => r;
      const o = off(w);
      expect([r, o.status, o.label]).toEqual([r, "failed", "끝 확인 실패"]);
      expect([r, o.next]).toEqual([r, expect.stringContaining("homelab olive stop on --apply")]);
    }
    // 링크가 켜진 현관에서 풀기 준비를 감독이 이미 풀림으로 넘겼어도 풀기 쪽이다.
    const linked = stoppedWorld(ledgerFront(true));
    linked.frontRead = () => ({ state: "read", stop: released(1), pod: "app-homelab-bot/p" });
    expect(off(linked).status).toBe("waiting");
  });

  test("plan은 아무것도 쓰거나 현관에 exec하지 않고, 풀 수 없으면 plan도 1이다", () => {
    const w = stoppedWorld(ledgerFront());
    const c = ctx(w) as any;
    expect(stopOffAction(false).plan(c.oliveAdmin.pin().read).status).toBe("pending");
    w.spaces[SPACES[0]!]!.pods = 1;
    expect(stopOffAction(false).plan(c.oliveAdmin.pin().read).status).toBe("failed");
    expect(w.log).toEqual([]);
  });
});

describe("대상 → Application", () => {
  test("targets.yaml의 모든 declaredBy에 Application 이름이 있고 root 템플릿이 그 이름의 Application을 낸다", () => {
    for (const t of oliveTargets()) {
      const app = DECLARED_APP[t.declaredBy];
      expect([t.id, typeof app]).toEqual([t.id, "string"]);
      const tpl = readFileSync(join(ROOT, "platform/root/templates", `${app}.yaml`), "utf8");
      expect([t.id, /kind: Application\nmetadata:\n  name: ([a-z-]+)\n/.exec(tpl)?.[1]]).toEqual([t.id, app]);
    }
  });
});

describe("frontStopSet", () => {
  const BOT = { metadata: { name: "homelab-bot-6f7c9d5b8-x2k4p", namespace: "app-homelab-bot", labels: { "homelab.ukyi.app/app": "homelab-bot" }, ownerReferences: [{ kind: "ReplicaSet" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } };
  const k8s = { list: () => [BOT] } as any;
  const reply = (code: number, doc: object): ExecResult => ({ code, stdout: `${JSON.stringify({ schema: "homelab-bot-admin/v1", ...doc })}\n`, stderr: "", notFound: false });

  test("봇 관리 진입점에 olive-stop on|off를 위치 인자로 한 번 부르고 결과·종료 코드·원장을 그대로 돌려준다", () => {
    for (const action of ["on", "off"] as const) {
      const calls: string[][] = [];
      const doc = action === "on" ? { command: "olive-stop on", result: "stopped", stop: { state: "recorded", generation: 3, phase: "stopped", stopped: true } } : { command: "olive-stop off", result: "release_pending", stop: { state: "recorded", generation: 3, phase: "release_prepared", stopped: true }, link: { x: 1 } };
      const exit = action === "on" ? 0 : 3;
      const r = botWrite((argv) => (calls.push(argv), reply(exit, doc)), k8s).frontStopSet(action);
      expect(calls.length).toBe(1);
      expect(calls[0]!.slice(-3)).toEqual(["/app/dist/src/admin-main.js", "olive-stop", action]);
      expect(r).toEqual({ state: "answered", exit, result: doc.result, stop: doc.stop as BotStopView, pod: `app-homelab-bot/${BOT.metadata.name}` });
    }
  });

  test("64는 옛 이미지, 시간 초과는 결과 미상, 꼴이 다른 출력은 실패로 가르고 던지지 않는다", () => {
    expect(botWrite(() => reply(64, { command: "", result: "usage" }), k8s).frontStopSet("on")).toMatchObject({ state: "unreached", why: "old-image" });
    expect(botWrite(() => ({ code: null, stdout: "", stderr: "", notFound: false, errKind: "timeout" }), k8s).frontStopSet("off")).toMatchObject({ state: "unreached", why: "timeout" });
    expect(botWrite(() => reply(0, { command: "olive-stop on", result: "nope" }), k8s).frontStopSet("on")).toMatchObject({ state: "unreached", why: "failed" });
    expect(botWrite(() => reply(0, {}), { list: () => [] } as any).frontStopSet("on")).toEqual({ state: "unreached", why: "no-pod", pod: null });
  });
});
