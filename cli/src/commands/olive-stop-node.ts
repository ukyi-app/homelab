// 정지의 노드 단계(supervisor.md 7.4절, D-39): Kubernetes에서 정지를 확인한 뒤, 이 기계가 그 클러스터의 노드이면 파드 cgroup까지 본다.
// 파드가 API에서 사라지면 그 UID가 올리브의 것이었는지 물을 곳이 없다. 그래서 볼 대상을 넓게 잡는다: 올리브로 아는 UID 전부와,
// 노드에 있는데 API가 다른 앱의 것이라고 말하지 않는 UID 전부다. 강제 삭제로 목록에서만 사라진 파드도 여기서 드러난다.
import type { KubeRead, NodeHost, NodeRead } from "../core/command";
import { ownsPod, podEnded, type TargetView } from "./olive-state";

export type NodeCheck =
  | { state: "gone"; node: string }
  // olive는 올리브 파드로 아는 UID, stray는 클러스터 목록에 없어 누구의 것인지 모르는 UID다.
  | { state: "left"; node: string; olive: string[]; stray: string[] }
  // 대상별 조회에는 없었는데 전체 파드 목록에서는 끝나지 않은 올리브 파드(그사이 떴거나, 라벨을 잃었거나, Deployment가 없음).
  | { state: "running"; pods: string[] }
  | { state: "not-node" }
  | { state: "unknown"; why: string };

const unknown = (why: string): NodeCheck => ({ state: "unknown", why });
export const NO_CONTEXT = unknown("kubectl 문맥을 정하지 못했다");
// 그사이 뜬 파드를 목록과 다시 맞추는 횟수.
const ROUNDS = 3;

function allPods(k8s: Pick<KubeRead, "list">): any[] | null {
  try {
    const pods: unknown = k8s.list("pod", null);
    return Array.isArray(pods) ? pods : null;
  } catch {
    return null;
  }
}

// 판정의 차례. 한 바퀴는 노드의 UID(before) → 클러스터의 전체 파드 목록 → 노드의 UID(after) → cgroup 순서로 읽는다.
//   1. 목록에 끝나지 않은 올리브 파드가 있으면 running이다. 올리브 파드는 ownsPod가 맞거나 이미 올리브로 아는 UID다.
//   2. 올리브 UID와, before에 있었는데 목록이 설명하지 못하는 UID를 그 자리에서 읽는다. 하나라도 차 있으면 left다. 목록이나 after를 못 읽었어도 바뀌지 않는다.
//   3. 목록이나 노드의 UID를 읽지 못했으면 unknown이다.
//   4. after에서 처음 본 UID는 방금 뜬 다른 앱의 파드일 수 있어 남은 것으로 치지 않고, after를 before로 삼아 한 바퀴 더 돈다. 목록이 설명하면 풀리고 아니면 2에 걸린다.
//   5. 못 읽은 cgroup이 있거나, ROUNDS 안에 4가 끝나지 않거나, 도는 다른 앱의 파드가 cgroup에서 하나도 안 보이면 unknown이고, 나머지가 gone이다.
// 함정: cgroup은 after보다 나중에 읽는다. 폴더 이름만으로는 빈 cgroup이 다시 찬 것이 보이지 않아, 먼저 읽은 "비었다"로 gone을 말하면 그사이 든 프로세스를 놓친다.
// gone은 마지막 after 뒤에 한 번 읽은 cgroup까지만 말한다. 그 읽기 뒤에 다시 차거나 새로 생긴 것은 보장하지 않는다.
// 함정: 목록은 before보다 나중에 읽는다. 파드는 API에 먼저 생기고 cgroup이 나중에 생기므로, before에 있는데 목록에 없으면 API에서 지워진 파드다.
// seen: 내리기 전에 본 올리브 파드의 UID. 라벨이나 목록에서 사라져도 올리브의 것으로 본다.
export function checkNode(c: { k8s: Pick<KubeRead, "list">; node: NodeRead }, views: TargetView[], seen: string[] = []): NodeCheck {
  let host: NodeHost;
  try {
    host = c.node.host();
  } catch {
    return unknown("이 기계가 노드인지 알아내지 못했다");
  }
  if (host.state === "not-node") return host;
  if (host.state === "unknown") return unknown(host.reason);
  if (host.nodes !== 1) return unknown(`노드가 ${host.nodes}개라 이 기계만 봐서는 모른다`);
  const olive = new Set<string>(seen);
  // 다른 앱의 것이라고 API가 말한 UID.
  const others = new Set<string>();
  // 성공한 목록보다 먼저 노드에 있던 UID.
  const older = new Set<string>();
  const unexplained = (u: string) => !olive.has(u) && !others.has(u);
  let before = c.node.podUids();
  for (let round = 1; ; round++) {
    const pods = allPods(c.k8s);
    if (pods !== null) {
      const mine = pods.filter((p) => olive.has(p?.metadata?.uid) || views.some((v) => ownsPod(v, p)));
      const running = mine.filter((p) => !podEnded(p?.status?.phase));
      if (running.length > 0) return { state: "running", pods: running.map((p) => `${p.metadata.namespace}/${p.metadata.name}(UID ${p.metadata.uid})`) };
      for (const p of mine) olive.add(p.metadata.uid);
      for (const p of pods) if (!olive.has(p?.metadata?.uid)) others.add(p?.metadata?.uid);
      if (before !== "unreadable") for (const u of before) older.add(u);
    }
    const after = c.node.podUids();
    // 목록을 읽지 못한 바퀴에서도 올리브 UID와 앞 바퀴에서 설명되지 않은 UID는 읽는다.
    const now = [...olive, ...[...older].filter(unexplained)].map((uid) => ({ uid, cgroup: c.node.podCgroup(uid) }));
    const left = now.filter((x) => x.cgroup === "populated").map((x) => x.uid);
    if (left.length > 0) return { state: "left", node: host.node, olive: left.filter((u) => olive.has(u)), stray: left.filter((u) => !olive.has(u)) };
    if (pods === null) return unknown("클러스터의 전체 파드 목록을 읽지 못했다");
    if (after === "unreadable") return unknown("노드의 파드 cgroup 목록을 읽지 못했다");
    const fresh = after.some((u) => unexplained(u) && !older.has(u));
    if (fresh && round < ROUNDS) {
      before = after;
      continue;
    }
    if (now.some((x) => x.cgroup === "unreadable")) return unknown("cgroup을 읽지 못한 파드가 있다");
    if (fresh) return unknown("파드가 계속 새로 생겨 클러스터 목록과 맞추지 못했다");
    // 대조군: 도는 다른 파드가 cgroup에서 하나도 안 보이면 자리나 클러스터가 틀린 것이라, 올리브가 안 보이는 것도 증거가 아니다.
    const control = after.filter((u) => others.has(u)).map((u) => c.node.podCgroup(u));
    if (!control.includes("populated")) return unknown(control.includes("unreadable") ? "파드 cgroup을 읽지 못했다" : "클러스터에서 도는 파드가 이 기계의 cgroup에 보이지 않는다");
    return { state: "gone", node: host.node };
  }
}

export const NODE_SKIPPED = "노드: 보지 않음(Kubernetes에서 정지를 확인한 뒤에만 본다)";

// facts는 Kubernetes에서 확인한 것의 한 줄이다. waiting이면 호출자가 대기(3)로 끝낸다: 종료 코드만 보는 쪽이 프로세스가 남은 정지를 끝난 것으로 읽지 않게 한다.
// 노드가 아니거나 읽지 못한 것은 대기가 아니다. 기다려도 풀리지 않고, 노드 밖에서 돌린 정상 정지가 끝나지 않은 것으로 보인다.
export function stoppedReport(check: NodeCheck, facts: string): { waiting: boolean; label: string; headline: string; line: string; next: string | null } {
  if (check.state === "gone") return { waiting: false, label: "정지 완료(노드 확인)", headline: `정지 완료(노드 확인): ${facts}`, line: `노드: ${check.node}에서 확인함. 올리브 파드의 cgroup이 모두 사라졌거나 비었다`, next: null };
  const label = "정지됨(노드 미확인)";
  const headline = `${label}: ${facts}`;
  if (check.state === "not-node") return { waiting: false, label, headline, line: "노드: 보지 않음(이 기계는 이 클러스터의 노드가 아니다). 노드에서 homelab olive stop verify를 돌리면 확인한다", next: null };
  if (check.state === "unknown") return { waiting: false, label, headline: `${headline}. 노드를 확인하지 못했다`, line: `노드: 확인하지 못함(${check.why})`, next: "노드 줄의 까닭을 본 뒤 노드에서 다시: homelab olive stop verify" };
  if (check.state === "running") return { waiting: true, label: "종료 대기", headline: `종료 대기: 전체 파드 목록을 읽으니 끝나지 않은 올리브 파드가 ${check.pods.length}개 있다`, line: `노드: 판정하지 않음(대상별 조회에 없던 올리브 파드가 아직 끝나지 않았다: ${check.pods.join(", ")})`, next: "잠시 뒤 다시: homelab olive stop verify. 계속 남으면 그 파드의 라벨과 소유자를 확인한다(선택자 라벨을 잃은 파드는 replicas 0으로 지워지지 않는다)" };
  const who = [...(check.olive.length ? [`올리브 파드 UID ${check.olive.join(", ")}`] : []), ...(check.stray.length ? [`클러스터 목록에 없는 파드 UID ${check.stray.join(", ")}(올리브의 것인지 모른다)`] : [])].join(", ");
  return { waiting: true, label: "종료 대기", headline: `종료 대기: 노드에 프로세스가 남은 파드 ${check.olive.length + check.stray.length}개. ${facts}`, line: `노드: ${check.node}에 프로세스가 남아 있다. ${who}`, next: "잠시 뒤 노드에서 다시: homelab olive stop verify. 계속 남으면 그 UID의 프로세스를 노드에서 직접 확인한다" };
}
