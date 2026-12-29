// homelab olive start: 대상 목록에서 start: true인 대상을 켠다(D-38 (1), D-62).
// 쓰기는 둘뿐이다: 대상 네임스페이스의 "켠 적 있음" 표식과 그 Deployment의 replicas 0 → 1. 파드를 지우거나 다른 칸을 고치는 길은 없다.
// 순서는 표식 → replicas다. 둘 사이에서 멈추면 표식만 남아 15분 뒤 "켜 둔다고 했는데 꺼짐" 경보가 운다(켜려던 것이 실제로 꺼져 있다).
// 반대 순서는 replicas 1에 표식이 없는 상태를 남길 수 있고, 그 뒤 감독이 내려가도 경보가 울리지 않는다.
// 판정은 쓰기 응답이 아니라 쓴 뒤 다시 읽은 값으로 한다. 응답만 시간 초과로 잃고 실제로는 반영된 쓰기가 있다.
// 파드 준비는 한 번 읽어 보기만 하고 기다리지 않는다. 준비 전이면 3(대기)이고, 다시 부르면 이미 맞는 것은 쓰지 않고 다시 읽는다.
// 대상 차례는 platform/olive/targets.yaml의 줄 차례다(대상마다 표식 → replicas). 앞 대상이 준비되기를 기다리지 않는다.
// --only <id>는 start: true 대상 하나만 켠다. 세션 파드의 첫 기동은 감독이 0인 동안 세션만 띄워 저장소 ID를 읽고, 등록표에 줄을 넣은 뒤
// 감독을 켜야 한다(감독은 등록표를 기동 때만 읽는다). 골라도 자물쇠는 모든 정지 대상 네임스페이스에서 본다: 한 곳이라도 정지 중이면 켜지 않는다.
import type { KubeRead, OliveRead, OliveWrite, ReadCtx, StartMark, StopLockState, WriteCtx } from "../core/command";
import { canBeOff, contextTarget, oliveTargets, type OliveTarget } from "../core/names";
import { UsageError } from "../core/result";
import { sameJson } from "../core/values";
import type { Action, Outcome } from "./olive-state";
import { DECLARED_APP } from "./olive-stop-write";

type Reader = { k8s: KubeRead; olive: OliveRead };
type Dep = { state: "present"; replicas: number; ready: boolean; deleting: boolean } | { state: "absent" } | { state: "unread" };
// 이 클러스터가 그 대상을 켜지 않았다는 근거. none은 근거가 없는 것이고, why는 네임스페이스만 있을 때 확인하지 못한 까닭이다.
type Off = { state: "no-namespace" | "left" } | { state: "none"; why?: string };
type Spot = { target: OliveTarget; mark: StartMark | "unread"; dep: Dep; off: Off };
// only: --only로 고른 대상 id. null이면 start: true 대상 전부다.
type Seen = { locks: { ns: string; state: StopLockState | "unread" }[]; spots: Spot[]; only: string | null };

const again = (only: string | null) => `homelab olive start${only === null ? "" : ` --only ${only}`} --apply`;

// --only 값을 대상 표에 대조한다. 받는 값은 표의 start: true 줄의 id이고 따로 적은 목록이 없다.
// 표에 없는 값과 start: false 대상은 클러스터를 읽기 전에 사용법 오류(64)로 서로 다른 문구로 거절한다.
// 표에 없는 값은 되찍지 않는다(시크릿을 잘못 넣은 경우 출력에 퍼진다, core/args.ts와 같은 이유).
export function pickStart(only: string | undefined): string | null {
  if (only === undefined) return null;
  const all = oliveTargets();
  const startable = all.filter((t) => t.start).map((t) => t.id);
  const t = all.find((x) => x.id === only);
  if (t === undefined) throw new UsageError(`--only: 대상 표에 없는 이름이다(켤 수 있는 대상: ${startable.join(", ")})`);
  if (!t.start) throw new UsageError(`--only ${t.id}: 켤 수 있는 대상이 아니다(대상 표에서 start: false). 켤 수 있는 대상: ${startable.join(", ")}`);
  return t.id;
}

// 클러스터마다 켜고 끄는 대상(canBeOff)이 이 클러스터에 없으면 고장이 아니라 "켜지 않음"으로 보고 건너뛴다. 다른 대상이 없는 것은
// 배포가 빠진 것이라 켜기를 막는다.
// 함정: 켠 클러스터에서 Argo CD가 아직 네임스페이스를 만들지 못했어도 "네임스페이스 없음"과 같은 모양이라 건너뛴다. 건너뜀은 출력의 한 줄로만 보인다.
const absentHere = (s: Spot) => s.off.state !== "none";
const live = (seen: Seen) => seen.spots.filter((s) => !absentHere(s));
const offWord = (s: Spot) => `${s.target.id}(네임스페이스 ${s.target.namespace}${s.off.state === "left" ? "만 남음" : " 없음"})`;
const skipped = (seen: Seen): string[] => {
  const off = seen.spots.filter(absentHere).map(offWord);
  return off.length > 0 ? [`건너뜀: ${names(off)}. 이 클러스터는 그 대상을 켜지 않았다`] : [];
};

// 네임스페이스는 있는데 Deployment가 없는 대상이 일부러 끈 것인지 Argo CD에 묻는다. 켰다가 끄면 네임스페이스와 PVC는 Prune=false라 남고,
// "켠 적 있음" 표식도 남아 네임스페이스만 봐서는 배포가 빠진 것과 가를 수 없다.
// Argo CD는 Git에서 빠졌는데 클러스터에 남은 리소스를 requiresPruning: true와 OutOfSync로 적는다. 비교하지 못하면 requiresPruning은 그대로 true일 수
// 있고 상태만 Unknown이다(v3.6.6 controller/state.go CompareAppState). 그래서 둘을 함께 본다.
// 비교한 source가 지금 source와 다르면 값을 바꾼 직후의 옛 결과라 믿지 않는다. 확인하지 못하면 건너뛰지 않고 그 까닭을 돌려준다.
function leftBehind(c: Reader, t: OliveTarget): Off {
  const app = DECLARED_APP[t.declaredBy];
  const none = (why: string): Off => ({ state: "none", why });
  const a = attempt(() => c.k8s.get("application", "argocd", app));
  if (a === null) return none(`Argo CD Application ${app}가 없다`);
  if (a === "unread" || a?.kind !== "Application" || a?.metadata?.name !== app) return none(`Argo CD Application ${app}를 읽지 못했다`);
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  // SyncError는 비교가 끝난 뒤 적용하다 난 오류라 비교 결과는 그대로 맞다.
  const broken = list(a.status?.conditions).find((x) => typeof x?.type === "string" && x.type.endsWith("Error") && x.type !== "SyncError");
  if (broken) return none(`Argo CD가 Git과 비교하지 못했다(${broken.type})`);
  if (!a.spec?.source || !sameJson(a.spec.source, a.status?.sync?.comparedTo?.source)) return none("Argo CD가 지금 값을 아직 비교하지 않았다");
  const row = list(a.status?.resources).find((x) => !x?.group && x?.kind === "Namespace" && x?.name === t.namespace);
  return row?.requiresPruning === true && row.status === "OutOfSync" ? { state: "left" } : none("Argo CD가 이 네임스페이스를 Git에서 빠진 것으로 적지 않았다");
}

function readOff(c: Reader, target: OliveTarget, mark: Spot["mark"], dep: Dep): Off {
  if (!canBeOff(target)) return { state: "none" };
  if (mark === "no-namespace") return { state: "no-namespace" };
  return (mark === "set" || mark === "unset") && dep.state === "absent" ? leftBehind(c, target) : { state: "none" };
}

function attempt<T>(read: () => T): T | "unread" {
  try {
    return read();
  } catch {
    return "unread";
  }
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

// 응답이 그 ns·이름의 Deployment가 아니거나 replicas가 없으면 읽지 못한 것이다(0으로 보지 않는다).
// 준비됨: replicas 1, 삭제 시각 없음, 컨트롤러가 지금 세대를 봤고(observedGeneration ≥ generation) 준비된 파드가 1개 이상.
// 삭제 시각이 붙은 Deployment는 replicas를 올려도 파드를 만들지 않아, 쓰면 다시 불러도 계속 "준비 전"(3)이 된다.
function readDep(c: Reader, t: OliveTarget): Dep {
  const d = attempt(() => c.k8s.get("deployment", t.namespace, t.deployment));
  if (d === "unread") return { state: "unread" };
  if (d === null) return { state: "absent" };
  if (d?.kind !== "Deployment" || d?.metadata?.namespace !== t.namespace || d?.metadata?.name !== t.deployment) return { state: "unread" };
  const replicas = num(d?.spec?.replicas);
  if (replicas === null) return { state: "unread" };
  const s = d?.status ?? {};
  const seen = (num(s.observedGeneration) ?? -1) >= (num(d?.metadata?.generation) ?? 0);
  const deleting = d?.metadata?.deletionTimestamp !== undefined && d?.metadata?.deletionTimestamp !== null;
  const ready = replicas === 1 && !deleting && seen && (num(s.readyReplicas) ?? 0) >= 1;
  return { state: "present", replicas, ready, deleting };
}

// 자물쇠는 정지 대상 전부의 네임스페이스에서 본다. 한 곳이라도 걸려 있으면 정지 중이라 켜지 않는다.
function read(c: Reader, only: string | null): Seen {
  const all = oliveTargets();
  const spaces = [...new Set(all.filter((t) => t.stop || t.start).map((t) => t.namespace))];
  const locks = spaces.map((ns) => ({ ns, state: attempt(() => c.olive.stopLock(ns)) }));
  const spots = picked(all, only)
    .map((target) => {
      const mark = attempt(() => c.olive.startMark(target.namespace));
      const dep: Dep = mark === "no-namespace" ? { state: "absent" } : readDep(c, target);
      return { target, mark, dep, off: readOff(c, target, mark, dep) };
    });
  return { locks, spots, only };
}

const picked = (all: OliveTarget[], only: string | null) => all.filter((t) => t.start && (only === null || t.id === only));

const MARK_WORD: Record<Spot["mark"], string> = { set: "있음", unset: "없음", "no-namespace": "네임스페이스 없음", terminating: "네임스페이스 지우는 중", unread: "읽지 못함" };
const LOCK_WORD: Record<StopLockState | "unread", string> = { absent: "없음", same: "걸림", different: "다른 모양", deleting: "지우는 중", unread: "읽지 못함" };

function depWord(d: Dep): string {
  if (d.state === "absent") return "Deployment 없음";
  if (d.state === "unread") return "replicas 읽지 못함";
  if (d.deleting) return `Deployment 지우는 중, replicas ${d.replicas}`;
  return `replicas ${d.replicas}${d.replicas === 1 ? (d.ready ? ", 준비된 파드 있음" : ", 준비된 파드 없음") : ""}`;
}

// --only로 고른 대상은 건너뛰지 않으므로(refused의 "이 클러스터에 없음") 건너뜀이라고 적지 않는다.
const spotLine = (s: Spot, only: string | null = null) => (absentHere(s) ? `${s.target.id} ${s.target.namespace}/${s.target.deployment}: 이 클러스터에 없음${s.off.state === "left" ? ", 네임스페이스만 남음" : ""}${only === null ? "(건너뜀)" : ""}` : `${s.target.id} ${s.target.namespace}/${s.target.deployment}: 표식 ${MARK_WORD[s.mark]}, ${depWord(s.dep)}`);
const detail = (seen: Seen): string[] => [...seen.spots.map((s) => spotLine(s, seen.only)), `자물쇠: ${seen.locks.map((l) => `${l.ns} ${LOCK_WORD[l.state]}`).join(", ")}`];
const names = (xs: string[]) => xs.join(", ");

function failed(label: string, headline: string, seen: Seen, next: string, head: string[] = []): Outcome {
  return { status: "failed", label, headline, lines: [...head, ...detail(seen)], next };
}

// 쓰기 전에 막는 경우. 정지 중(사실)을 읽지 못함(미상)보다 먼저 말한다. 막으면 아무것도 쓰지 않는다.
function refused(seen: Seen, head: string[]): Outcome | null {
  const held = seen.locks.filter((l) => l.state === "same").map((l) => l.ns);
  if (held.length > 0) return failed("정지 중", `켜지 않음: 정지 중이다(자물쇠 ${names(held)})`, seen, "정지 상태 보기: homelab olive stop status", head);
  const odd = seen.locks.filter((l) => l.state === "different" || l.state === "deleting").map((l) => l.ns);
  if (odd.length > 0) return failed("다른 quota", `켜지 않음: 자물쇠 자리(olive-stop)에 다른 모양이거나 지우는 중인 quota가 있다(${names(odd)})`, seen, "homelab olive stop status --verbose로 대상별 상태를 본다", head);
  if (seen.locks.some((l) => l.state === "unread") || seen.spots.some((s) => s.mark === "unread" || s.dep.state === "unread")) {
    return failed("읽지 못함", "확인 실패: 자물쇠·표식·replicas 가운데 읽지 못한 것이 있어 켜지 않았다", seen, `kubectl 접속을 확인한 뒤 다시: homelab olive start${seen.only === null ? "" : ` --only ${seen.only}`}`, head);
  }
  // 골라서 부른 대상이 이 클러스터에 없으면 건너뛰지 않고 거절한다. 건너뛰고 0을 내면 세션 파드가 떴다고 오해한 채 다음 차례로 간다.
  const here = seen.only === null ? [] : seen.spots.filter(absentHere);
  if (here.length > 0) return failed("이 클러스터에 없음", `켤 수 없음: ${names(here.map(offWord))}. 이 클러스터는 그 대상을 켜지 않았다`, seen, `클러스터 값(platform/root/values-<클러스터>.yaml cluster.olive)과 kubectl 문맥을 확인한다`, head);
  if (seen.spots.length === 0) return failed("대상 없음", "켤 대상이 없다(대상 목록에 start: true인 줄이 없다)", seen, "platform/olive/targets.yaml을 확인한다", head);
  const missing = (s: Spot) => s.mark === "no-namespace" || s.mark === "terminating" || s.dep.state === "absent" || (s.dep.state === "present" && s.dep.deleting);
  const gone = live(seen).filter(missing);
  if (gone.length > 0) {
    const why = gone.flatMap((s) => (s.off.state === "none" && s.off.why !== undefined ? [`${s.target.id}: Deployment가 없는데 일부러 끈 것인지 확인하지 못했다. ${s.off.why}`] : []));
    // 늘 있어야 하는 대상(감독, 진단)이 빠졌으면 하나씩 켜기를 권하지 않는다.
    const rest = live(seen).filter((s) => !missing(s)).map((s) => s.target.id);
    const oneByOne = seen.only === null && gone.every((s) => canBeOff(s.target)) && rest.length > 0 ? `. 나머지는 하나씩 켤 수 있다(${names(rest)}): homelab olive start --only <대상> --apply` : "";
    return failed("대상 없음", `켤 수 없음: 네임스페이스나 Deployment가 없거나 지우는 중이다(${names(gone.map((s) => s.target.id))})`, seen, `올리브 배포(Argo CD Application olive)를 확인한다${oneByOne}`, [...head, ...why]);
  }
  const odd2 = live(seen).filter((s) => s.dep.state === "present" && s.dep.replicas > 1).map((s) => s.target.id);
  if (odd2.length > 0) return failed("replicas 다름", `켜지 않음: replicas가 0·1이 아니다(${names(odd2)}). 손대지 않았다`, seen, "homelab olive status --verbose로 대상별 상태를 본다", head);
  return null;
}

type Todo = { mark: string[]; scale: string[] };
function todo(seen: Seen): Todo {
  return {
    mark: live(seen).filter((s) => s.mark === "unset").map((s) => s.target.namespace),
    scale: live(seen).filter((s) => s.dep.state === "present" && s.dep.replicas === 0).map((s) => s.target.id),
  };
}

function todoWords(t: Todo): string {
  const parts = [...(t.mark.length > 0 ? [`표식 쓰기 ${names(t.mark)}`] : []), ...(t.scale.length > 0 ? [`replicas 0 → 1 ${names(t.scale)}`] : [])];
  return parts.length > 0 ? names(parts) : "없음";
}

function planned(c: ReadCtx, verbose: boolean, only: string | null): Outcome {
  const seen = read(c, only);
  const stop = refused(seen, []);
  if (stop) return stop;
  const t = todo(seen);
  const lines = [...chosen(only), ...skipped(seen), ...(verbose ? detail(seen) : [])];
  if (t.mark.length === 0 && t.scale.length === 0) return { status: "same", label: "이미 켜 둠", headline: `이미 켜 둠: 쓸 것 없음. ${names(live(seen).map((s) => `${s.target.id} ${depWord(s.dep)}`))}`, lines };
  return { status: "pending", label: "켤 계획", headline: `켤 계획: ${todoWords(t)}. 아직 쓰지 않았다`, lines };
}

// 쓰기 하나. 던지면(실패·시간 초과) 결과 미상으로 적고 넘어간다. 실제 상태는 끝의 다시 읽기가 정한다.
function tryWrite(what: string, done: string[], unknown: string[], write: () => void): boolean {
  try {
    write();
    done.push(what);
    return true;
  } catch {
    unknown.push(what);
    return false;
  }
}

function writeAll(o: OliveWrite, seen: Seen): { done: string[]; unknown: string[] } {
  const done: string[] = [];
  const unknown: string[] = [];
  for (const s of live(seen)) {
    const { namespace: ns, deployment, id } = s.target;
    // 표식을 쓰지 못했으면 그 대상의 replicas는 쓰지 않는다(표식 없이 켜진 상태를 만들지 않는다).
    if (s.mark === "unset" && !tryWrite(`표식 ${ns}`, done, unknown, () => o.markStarted(ns))) continue;
    if (s.dep.state === "present" && s.dep.replicas === 0) tryWrite(`replicas 0 → 1 ${id}`, done, unknown, () => o.setReplicas(ns, deployment, 1));
  }
  return { done, unknown };
}

const chosen = (only: string | null): string[] => (only === null ? [] : [`고른 대상: ${only}(--only). 다른 대상의 표식·replicas는 읽거나 쓰지 않는다(자물쇠는 모든 정지 대상에서 본다)`]);

// 쓰기 전에 켤 대상이던 것은 다시 읽었을 때 사라졌어도 건너뛰지 않는다. 건너뛰면 켜는 사이 꺼진 대상을 켜졌다고 보고한다.
function stillWanted(before: Seen, after: Seen): Seen {
  const wanted = new Set(live(before).map((s) => s.target.id));
  return { ...after, spots: after.spots.map((s): Spot => (wanted.has(s.target.id) ? { ...s, off: { state: "none" } } : s)) };
}

function verdict(after: Seen, head: string[], verbose: boolean): Outcome {
  const AGAIN = again(after.only);
  const lines = [...head, ...skipped(after), ...(verbose ? detail(after) : [])];
  const locked = after.locks.filter((l) => l.state !== "absent" && l.state !== "unread").map((l) => l.ns);
  if (locked.length > 0) return failed("정지 생김", `켜는 사이 자물쇠 자리에 quota가 생겼다(${names(locked)}). 쓴 것은 되돌리지 않았다`, after, "정지 상태 보기: homelab olive stop status", head);
  if (after.locks.some((l) => l.state === "unread")) return failed("끝 확인 실패", "확인 실패: 쓴 뒤 자물쇠를 다시 읽지 못했다", after, `kubectl 접속을 확인한 뒤 다시: ${AGAIN}`, head);
  // 다시 읽지 못한 대상은 켜졌을 수도 있어 "미완"이라고 단정하지 않는다.
  const unread = after.spots.filter((s) => s.mark === "unread" || s.dep.state === "unread").map((s) => s.target.id);
  if (unread.length > 0) return failed("끝 확인 실패", `확인 실패: 쓴 뒤 표식·replicas를 다시 읽지 못했다(${names(unread)})`, after, `kubectl 접속을 확인한 뒤 다시: ${AGAIN}`, head);
  const short = live(after).filter((s) => s.mark !== "set" || s.dep.state !== "present" || s.dep.replicas !== 1);
  if (short.length > 0) {
    // 표식만 남고 replicas가 1이 아니면 15분 뒤 꺼짐 경보가 운다. 다시 실행하면 남은 쓰기만 한다.
    const alarm = short.some((s) => s.mark === "set") ? ["표식이 남아 있어 그대로 두면 15분 뒤 '켜 둔다고 했는데 꺼짐' 경보가 울린다"] : [];
    return failed("켜기 미완", `켜기 미완: ${names(short.map((s) => spotLine(s, after.only)))}`, after, `같은 명령을 다시 실행한다: ${AGAIN}`, [...head, ...alarm]);
  }
  const waiting = live(after).filter((s) => s.dep.state === "present" && !s.dep.ready).map((s) => s.target.id);
  if (waiting.length > 0) return { status: "waiting", label: "준비 전", headline: `켜 둠(replicas 1, 표식 있음). 파드는 아직 준비 전이다(${names(waiting)})`, lines, next: `잠시 뒤 다시 확인: ${AGAIN}. 15분 넘게 준비되지 않으면 경보가 울린다` };
  return { status: "done", label: "켜짐", headline: `켜짐: ${names(live(after).map((s) => s.target.id))} 준비된 파드 있음`, lines, next: null };
}

// 문맥을 한 번 정해 읽기·쓰기·다시 읽기를 모두 그 문맥으로 한다. 정하지 못하면 아무것도 읽지 않는다.
function applied(w: WriteCtx, verbose: boolean, only: string | null): Outcome {
  const AGAIN = again(only);
  let pin: ReturnType<WriteCtx["oliveAdmin"]["pin"]>;
  try {
    pin = w.oliveAdmin.pin();
  } catch {
    return { status: "failed", label: "읽지 못함", headline: "확인 실패: kubectl을 부르지 못했다. 아무것도 쓰지 않았다", lines: [], next: `kubectl 접속을 확인한 뒤 다시: ${AGAIN}` };
  }
  if (pin === null) return { status: "failed", label: "문맥 모름", headline: "확인 실패: kubectl 문맥을 정하지 못했다. 아무것도 쓰지 않았다", lines: [], next: `kubectl config current-context로 문맥을 확인한 뒤 다시: ${AGAIN}` };
  const where = contextTarget(pin.context, `켤 대상 ${names(picked(oliveTargets(), only).map((t) => `${t.namespace}/${t.deployment}`))}${only === null ? "" : "(--only)"}`);
  const before = read(pin.read, only);
  const stop = refused(before, [where]);
  if (stop) return stop;
  const { done, unknown } = writeAll(pin.write.olive, before);
  const wrote = [`쓴 것: ${done.length > 0 ? names(done) : "없음(이미 켜 둠)"}`, ...(unknown.length > 0 ? [`결과 미상(실패 또는 시간 초과): ${names(unknown)}`] : [])];
  return verdict(stillWanted(before, read(pin.read, only)), [where, ...wrote], verbose);
}

export function startAction(verbose: boolean, only: string | null = null): Action {
  return {
    command: "olive start",
    target: "올리브 켜기",
    plan: (c) => planned(c, verbose, only),
    apply: (w) => applied(w, verbose, only),
  };
}
