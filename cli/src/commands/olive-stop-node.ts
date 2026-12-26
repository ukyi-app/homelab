// 정지의 노드 단계(supervisor.md 7.4절, D-39): Kubernetes에서 정지를 확인한 뒤, 이 기계가 그 클러스터의 노드이면 파드 cgroup까지 본다.
// 파드가 API에서 사라지면 그 UID가 올리브의 것이었는지 물을 곳이 없다. 그래서 볼 대상을 넓게 잡는다: 올리브로 아는 UID 전부와,
// 노드에 있는데 API가 다른 앱의 것이라고 말하지 않는 UID 전부다. 강제 삭제로 목록에서만 사라진 파드도 여기서 드러난다.
import type { KubeRead, NodeHost, NodeRead } from "../core/command";
import { podEnded, podSelector, targetLabel, type TargetView } from "./olive-state";

export type NodeCheck =
  | { state: "gone"; node: string }
  // olive는 올리브 파드로 아는 UID, stray는 클러스터 목록에 없어 누구의 것인지 모르는 UID다.
  | { state: "left"; node: string; olive: string[]; stray: string[] }
  // 대상별 조회에는 없었는데 전체 파드 목록에서는 끝나지 않은 올리브 파드(그사이 떴거나 선택자 라벨을 잃음).
  | { state: "running"; pods: string[] }
  | { state: "not-node" }
  | { state: "unknown"; why: string };

const unknown = (why: string): NodeCheck => ({ state: "unknown", why });
export const NO_CONTEXT = unknown("kubectl 문맥을 정하지 못했다");
// 그사이 뜬 파드를 목록과 다시 맞추는 횟수.
const ROUNDS = 3;

function matches(selector: string | null, labels: any): boolean {
  // 셀렉터를 모르면 그 네임스페이스의 파드를 모두 올리브의 것으로 본다(남은 것을 놓치지 않는 쪽).
  return selector === null || selector.split(",").every((pair) => labels?.[pair.slice(0, pair.indexOf("="))] === pair.slice(pair.indexOf("=") + 1));
}
// 함정: 선택자 라벨을 잃은 파드는 ReplicaSet이 놓아 replicas 0으로도 지워지지 않는다. 대상 라벨만 남아도 올리브 파드다.
const isOlive = (views: TargetView[], p: any): boolean =>
  views.some((v) => p?.metadata?.namespace === v.target.namespace && [podSelector(v.target, v.deployment), targetLabel(v.target)].some((sel) => matches(sel, p?.metadata?.labels)));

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
  let before = c.node.podUids();
  for (let round = 1; ; round++) {
    // 다른 앱의 것이라고 API가 말하는 UID. null은 목록을 읽지 못해 아무것도 가를 수 없는 것이다.
    let others = null as Set<string> | null;
    // 함정: 파드 목록은 cgroup 목록보다 나중에 읽는다. 먼저 읽으면 그사이 뜬 다른 파드가 목록에 없는 파드로 보인다.
    try {
      const pods: any[] = c.k8s.list("pod", null);
      const mine = pods.filter((p) => olive.has(p?.metadata?.uid) || isOlive(views, p));
      const running = mine.filter((p) => !podEnded(p?.status?.phase));
      if (running.length > 0) return { state: "running", pods: running.map((p) => `${p.metadata.namespace}/${p.metadata.name}(UID ${p.metadata.uid})`) };
      for (const p of mine) olive.add(p.metadata.uid);
      others = new Set(pods.map((p) => p?.metadata?.uid).filter((u) => !olive.has(u)));
    } catch {
      // 아는 UID가 남았는지는 목록 없이도 본다.
    }
    const after = c.node.podUids();
    const uids = [...new Set([before, after].flatMap((x) => (x === "unreadable" ? [] : x)))];
    const theirs = uids.filter((u) => others?.has(u));
    const silent = others === null ? [] : uids.filter((u) => !theirs.includes(u) && !olive.has(u));
    // 목록을 읽은 뒤에 나타난 UID는 새로 뜬 다른 앱일 수도, 그사이 켜진 올리브일 수도 있다. 목록을 다시 읽어야 갈린다.
    const fresh = before !== "unreadable" && silent.some((u) => !before.includes(u));
    if (fresh && round < ROUNDS) {
      before = after;
      continue;
    }
    const now = [...olive, ...silent].map((uid) => ({ uid, cgroup: c.node.podCgroup(uid) }));
    const left = now.filter((x) => x.cgroup === "populated").map((x) => x.uid);
    // 남은 것을 읽었으면 다른 것을 못 읽었거나 대조군이 없어도 남은 것이다. 아래의 모름은 모두 "남은 것이 안 보인다"에만 붙는다.
    if (left.length > 0) return { state: "left", node: host.node, olive: left.filter((u) => olive.has(u)), stray: left.filter((u) => !olive.has(u)) };
    if (before === "unreadable" || after === "unreadable") return unknown("노드의 파드 cgroup 목록을 읽지 못했다");
    if (others === null) return unknown("클러스터의 전체 파드 목록을 읽지 못했다");
    if (now.some((x) => x.cgroup === "unreadable")) return unknown("cgroup을 읽지 못한 파드가 있다");
    if (fresh) return unknown("파드가 계속 새로 생겨 클러스터 목록과 맞추지 못했다");
    // 대조군: 도는 다른 파드가 cgroup에서 하나도 안 보이면 자리나 클러스터가 틀린 것이라, 올리브가 안 보이는 것도 증거가 아니다.
    const control = theirs.map((u) => c.node.podCgroup(u));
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
