// homelab olive stop on|off: 비상 정지 걸기·풀기(supervisor.md 7.3·7.6절, D-76).
// 현관(봇) 정지 원장이 정지의 유일한 권위이고, 이 명령은 봇 관리 진입점의 olive-stop on|off로 원장에 적는다.
// 걸기는 실패에 닫힌다: 원장에 적지 못해도 자물쇠(파드 0개 quota)와 replicas 0은 그대로 건다. 접수·차단·소멸을 따로 보고한다.
// 풀기는 원장에 풀기를 적은 뒤에만 자물쇠를 지운다. 적지 못하면 아무것도 풀지 않는다. replicas는 올리지 않는다(켜기는 start).
// 자물쇠를 지우다 실패하거나 풀기가 적혔는지 모르면 다시 정지로 되돌린다(D-76 "실패한 풀기는 정지로 되돌린다").
// 끝 판정(자물쇠·replicas·파드·원장)은 앞 단계의 답이 아니라 모든 쓰기가 끝난 뒤 다시 읽은 값으로 한다. 그 사이에 다른 동기화나
// 다른 걸기·풀기가 끼어들 수 있기 때문이다.
import type { BotFrontStop, BotFrontStopSet, HoldZero, ReadCtx, StopTarget, WriteCtx } from "../core/command";
import { contextTarget } from "../core/names";
import { countPods, forcedPods, lockSummary, podWords, readAll, readFailed, replicasWords, stopTargets, targetLine, uniqueNamespaces, type Action, type Outcome, type TargetView } from "./olive-state";
import { NODE_SKIPPED, checkNode, stoppedReport } from "./olive-stop-node";

// replicas를 지켜보는 상한(초). supervisor.md 7.3의 6단계 "정한 상한"이고 값은 O09가 정한다. 그 전의 임시값이다.
export const HOLD_ZERO_SEC = 120;
// 대상을 선언한 곳(targets.yaml declaredBy) → 그 Deployment를 동기화하는 Argo CD Application 이름(platform/root/templates).
// 시험(olive-stop-write.test.ts)이 targets.yaml의 모든 declaredBy가 여기 있고 root 템플릿에 그 이름의 Application이 있는지 본다.
export const DECLARED_APP: Readonly<Record<string, string>> = { "platform/olive": "olive", "platform/sandbox": "sandbox" };

const ON_AGAIN = "같은 명령을 다시: homelab olive stop on --apply";
const OFF_AGAIN = "homelab olive stop off --apply";
const names = (xs: string[]) => xs.join(", ");

type Pin = NonNullable<ReturnType<WriteCtx["oliveAdmin"]["pin"]>>;

function pinned(w: WriteCtx): Pin | Outcome {
  let pin: ReturnType<WriteCtx["oliveAdmin"]["pin"]>;
  try {
    pin = w.oliveAdmin.pin();
  } catch {
    return { status: "failed", label: "읽지 못함", headline: "실패: kubectl을 부르지 못했다. 아무것도 쓰지 않았다", lines: [], next: "kubectl 접속을 확인한 뒤 다시 실행한다. 클러스터에 닿지 못하면 정지를 보장할 수 없다" };
  }
  if (pin === null) return { status: "failed", label: "문맥 모름", headline: "실패: kubectl 문맥을 정하지 못했다. 아무것도 쓰지 않았다", lines: [], next: "kubectl config current-context로 문맥을 확인한 뒤 다시 실행한다" };
  return pin;
}

const FRONT_UNREACHED: Record<Extract<BotFrontStopSet, { state: "unreached" }>["why"], string> = {
  "no-pod": "봇 파드를 하나로 정하지 못했다",
  "old-image": "봇이 olive-stop을 받지 않는다(옛 이미지)",
  timeout: "시간 초과(결과 미상, 적혔을 수 있다)",
  failed: "kubectl 실패 또는 응답 꼴이 다르다",
};

const LEDGER_UNREAD: Record<Extract<BotFrontStop, { state: "unreached" }>["why"], string> = { ...FRONT_UNREACHED, timeout: "시간 초과", unreadable: "봇이 원장을 읽지 못함" };

// 끝에 다시 읽은 현관 원장 줄.
function ledgerLine(r: BotFrontStop): string {
  if (r.state === "unreached") return `끝 확인(현관): 원장을 읽지 못함(${LEDGER_UNREAD[r.why]})`;
  return `끝 확인(현관): ${r.stop.state === "absent" ? "원장 기록 없음" : `세대 ${r.stop.generation} ${r.stop.phase}`}`;
}

// 다시 읽은 replicas가 0이 아닌 대상. 읽지 못한 값(null·unread)은 readFailed가 따로 잡는다.
const upReplicas = (views: TargetView[]): string[] => views.filter((v) => v.deployment.state === "present" && v.deployment.replicas !== null && v.deployment.replicas !== 0).map((v) => v.target.id);

function stopWords(f: Extract<BotFrontStopSet, { state: "answered" }>): string {
  const s = f.stop;
  if (s === null) return `결과 ${f.result}`;
  if (s.state === "absent") return `결과 ${f.result}, 원장 기록 없음`;
  return `결과 ${f.result}, 세대 ${s.generation} ${s.phase}`;
}

// 현관 줄. ok는 원장이 그 동작대로 적혔다고 봇이 답한 것이다.
function frontOn(f: BotFrontStopSet): { ok: boolean; line: string } {
  if (f.state === "unreached") return { ok: false, line: `접수(현관): 정지 원장에 적지 못함(${FRONT_UNREACHED[f.why]})` };
  const ok = f.exit === 0 && (f.result === "stopped" || f.result === "already_stopped") && f.stop?.state === "recorded" && f.stop.phase === "stopped";
  return { ok, line: ok ? `접수(현관): 정지 원장에 적음(${stopWords(f)})` : `접수(현관): 정지 원장에 적지 못함(${stopWords(f)}, 봇 종료 코드 ${f.exit})` };
}

// 앞 회차의 값이 아니라 다 끝난 뒤 다시 읽은 자물쇠로 차단을 판정한다.
function blockedAll(after: TargetView[]): boolean {
  const locks = lockSummary(after);
  return locks.present > 0 && locks.held === locks.present && !uniqueNamespaces(after).some((v) => v.namespace === "unread" || v.lock === "unread");
}

function holdWords(h: HoldZero | "none" | "threw"): string {
  if (h === "none") return "replicas: 지켜볼 Deployment 없음";
  if (h === "threw") return "replicas: 미확정(지켜보기 실패)";
  const re = h.targets.filter((t) => t.rezeroed > 0).map((t) => `${t.ns}/${t.deployment} ${t.rezeroed}번`);
  const wf = h.targets.filter((t) => t.writeFailed > 0).map((t) => `${t.ns}/${t.deployment}`);
  const why = [...(h.syncing.length ? [`동기화 중 ${names(h.syncing)}`] : []), ...(h.unreadApps.length ? [`Application 읽지 못함 ${names(h.unreadApps)}`] : []), ...(h.missingApps.length ? [`Application 없음 ${names(h.missingApps)}`] : []), ...(wf.length ? [`0 쓰기 실패 ${names(wf)}`] : [])];
  const head = h.result === "zero" ? `replicas: 0 확인(상한 ${HOLD_ZERO_SEC}초 안)` : `replicas: 미확정(상한 ${HOLD_ZERO_SEC}초${why.length ? `, ${names(why)}` : ""})`;
  return re.length ? `${head}, 0으로 내림 ${names(re)}` : head;
}

function onApplied(w: WriteCtx, verbose: boolean): Outcome {
  const pin = pinned(w);
  if ("status" in pin) return pin;
  const where = contextTarget(pin.context, "올리브 정지 대상과 현관 정지 원장");
  // 1. 접수: 현관 원장에 먼저 적는다. 결과와 상관없이 2부터 계속한다.
  const front = frontOn(pin.bot.frontStopSet("on"));
  // 2. 자물쇠: 있는(또는 읽지 못한) 네임스페이스마다 건다. 없는 네임스페이스에는 걸 자리가 없다.
  const before = readAll(pin.read, stopTargets());
  const lockFails: string[] = [];
  for (const v of uniqueNamespaces(before).filter((x) => x.namespace !== "absent")) {
    let r: ReturnType<Pin["write"]["olive"]["stopLockSet"]> | "threw";
    try {
      r = pin.write.olive.stopLockSet(v.target.namespace);
    } catch {
      r = "threw";
    }
    if (r !== "created" && r !== "same") lockFails.push(`${v.target.namespace} ${r === "threw" ? "실패 또는 시간 초과" : r === "different" ? "다른 모양의 quota가 자리에 있음" : "지우는 중인 quota가 있음"}`);
  }
  // 5·6의 대상: Deployment가 있거나 읽지 못한 대상. 강제 삭제는 쓰지 않는다.
  const watched = before.filter((v) => v.namespace !== "absent" && v.deployment.state !== "absent").map((v) => v.target);
  const targets: StopTarget[] = watched.map((t) => ({ ns: t.namespace, deployment: t.deployment }));
  const apps = [...new Set(watched.map((t) => DECLARED_APP[t.declaredBy] ?? `?${t.declaredBy}`))];
  // 5. 지켜보기와 따로 대상마다 0을 먼저 한 번 쓴다. holdZero는 읽은 값이 0이 아닐 때만 쓰므로
  // Deployment 조회만 실패하는 장애에서는 한 번도 쓰지 않는다. 0 쓰기는 몇 번 해도 같다.
  const zeroFails: string[] = [];
  for (const t of targets) {
    try {
      pin.write.olive.setReplicas(t.ns, t.deployment, 0);
    } catch {
      zeroFails.push(`${t.ns}/${t.deployment}`);
    }
  }
  let hold: HoldZero | "none" | "threw" = "none";
  if (targets.length > 0) {
    try {
      // 모르는 declaredBy는 "?"가 붙어 holdZero의 이름 검사에서 던진다(지켜볼 Application을 모르면 0을 확정하지 않는다).
      hold = pin.write.olive.holdZero({ targets, apps, timeoutSec: HOLD_ZERO_SEC });
    } catch {
      hold = "threw";
    }
  }
  // 7. 소멸: 다시 읽은 값으로 판정한다.
  const after = readAll(pin.read, stopTargets());
  const locks = lockSummary(after);
  const pods = countPods(after);
  const forced = forcedPods(after);
  // 지켜보기가 0을 확인한 뒤에도 다른 동기화가 다시 올릴 수 있다. 끝 조회의 값을 함께 본다(지켜볼 대상이 없던 곳에 새로 생긴 Deployment도).
  const up = upReplicas(after);
  // 걸기 답 뒤에 다른 풀기가 원장을 풀었을 수 있다. 적지 못했으면 이미 실패라 다시 읽지 않는다.
  const ledger = front.ok ? pin.bot.frontStop() : null;
  const ledgerStopped = ledger?.state === "read" && ledger.stop.state === "recorded" && ledger.stop.phase === "stopped";
  const linesWith = (node: string) => [
    where,
    front.line,
    ...(ledger ? [ledgerLine(ledger)] : []),
    `차단: ${locks.words}${lockFails.length ? `. 걸지 못함: ${names(lockFails)}` : ""}`,
    holdWords(hold),
    ...(zeroFails.length ? [`replicas 0 쓰기 실패: ${names(zeroFails)}`] : []),
    replicasWords(after),
    `소멸: ${podWords(pods)}${forced.length ? `. 강제 삭제 중: ${names(forced)}` : ""}`,
    "확인 범위: Kubernetes에서 본 자물쇠·replicas·파드까지다. 노드에서 본 것은 노드 줄에 따로 적는다",
    node,
    ...(verbose ? after.map(targetLine) : []),
  ];
  const lines = linesWith(NODE_SKIPPED);
  const fail = (label: string, headline: string, next: string): Outcome => ({ status: "failed", label, headline, lines, next });
  if (!blockedAll(after)) return fail("차단 미완", `차단 미완: ${locks.words}. ${front.ok ? "현관 원장에는 적었다" : "현관 원장에도 적지 못했다"}`, `${ON_AGAIN}. 클러스터에 닿지 못하면 호스트에서 직접 건다`);
  if (!front.ok) return fail("현관 기록 실패", "차단됨, 현관 정지 원장에 적지 못함. 접수는 닫혔는지 모른다", `${ON_AGAIN}(걸린 것은 그대로 두고 원장만 다시 적는다). 상태: homelab olive status --apply`);
  if (!ledgerStopped) return fail("현관 확인 실패", `차단됨, 끝에 다시 읽은 현관 정지 원장이 정지가 아니다(${ledger ? ledgerLine(ledger).replace("끝 확인(현관): ", "") : "읽지 않음"}). 접수는 닫혔는지 모른다`, `${ON_AGAIN}(걸린 것은 그대로 두고 원장만 다시 적는다). 상태: homelab olive status --apply`);
  if ((hold !== "none" && (hold === "threw" || hold.result !== "zero")) || up.length > 0) return fail("replicas 미확정", `차단됨, replicas 미확정${up.length ? `(끝 조회에서 0이 아님: ${names(up)})` : ""}. 자물쇠는 그대로 두었다`, `${ON_AGAIN}. 동기화가 끝난 뒤 확인: homelab olive stop verify`);
  // 파드를 식별할 수 없는 대상(blind)은 기다려도 풀리지 않아 대기가 아니라 확인 실패다(stop verify와 같다).
  if (readFailed(after) || pods.forced > 0 || pods.blind > 0) return fail("확인 실패", `차단됨, 소멸 확인 실패: ${podWords(pods)}`, forced.length ? "강제 삭제된 파드가 목록에서 사라진 뒤 노드에서 확인한다: homelab olive stop verify" : "homelab olive stop verify --verbose로 대상별 상태를 본다");
  if (pods.live > 0) return { status: "waiting", label: "종료 대기", headline: `차단됨, 종료 대기: ${podWords(pods)}`, lines, next: "잠시 뒤 확인: homelab olive stop verify" };
  const seen = before.flatMap((v) => (v.pods ?? []).map((p) => p.uid));
  const report = stoppedReport(checkNode(pin.read, after, seen), `현관 원장 정지, ${locks.words}, ${podWords(pods)}`);
  return { status: report.waiting ? "waiting" : "done", label: report.label, headline: report.waiting ? `차단됨, ${report.headline}` : report.headline, lines: linesWith(report.line), next: report.next };
}

function onPlanned(c: ReadCtx, verbose: boolean): Outcome {
  const views = readAll(c, stopTargets());
  const spaces = uniqueNamespaces(views).filter((v) => v.namespace !== "absent").map((v) => v.target.namespace);
  const deps = views.filter((v) => v.namespace !== "absent" && v.deployment.state !== "absent").map((v) => v.target.id);
  return {
    status: "pending",
    label: "정지 계획",
    headline: `정지 계획: 현관 정지 원장에 걸기, 자물쇠 ${spaces.length}곳(${names(spaces)}), replicas 0 ${names(deps) || "대상 없음"}. 아직 쓰지 않았다`,
    lines: [replicasWords(views), "현관 원장에 적지 못해도 자물쇠와 replicas 0은 건다", ...(verbose ? views.map(targetLine) : [])],
  };
}

export function stopOnAction(verbose: boolean): Action {
  return { command: "olive stop on", target: "올리브 정지 걸기", plan: (c) => onPlanned(c, verbose), apply: (w) => onApplied(w, verbose) };
}

// 풀기 전에 막는 경우. 하나라도 걸리면 현관에도 쓰지 않는다.
function offRefused(views: TargetView[]): { why: string; next: string } | null {
  if (readFailed(views)) return { why: "읽지 못한 대상이 있다", next: "kubectl 접속을 확인한 뒤 다시: homelab olive stop status --verbose" };
  const pods = countPods(views);
  if (pods.blind > 0) return { why: "파드를 식별할 수 없는 대상이 있다", next: "homelab olive stop verify --verbose로 대상을 확인한다" };
  if (pods.live > 0) return { why: `실행 파드가 남았다(${podWords(pods)})`, next: "homelab olive stop verify로 소멸을 확인한 뒤 다시" };
  const up = upReplicas(views);
  if (up.length > 0) return { why: `replicas가 0이 아닌 대상이 있다(${names(up)}). 자물쇠를 지우면 바로 뜬다`, next: "homelab olive stop on --apply로 replicas를 0으로 내린 뒤 다시" };
  const odd = uniqueNamespaces(views).filter((v) => v.lock === "different" || v.lock === "deleting").map((v) => v.target.namespace);
  if (odd.length > 0) return { why: `자물쇠 자리에 다른 모양이거나 지우는 중인 quota가 있다(${names(odd)})`, next: "homelab olive stop status --verbose로 대상별 상태를 본다" };
  return null;
}

// 원장이 풀림 쪽으로 적혔는가. released·not_stopped는 원장이 정지 아님(0), release_pending은 링크가 켜진 배치에서 풀기 준비를 적은 것(3)이다.
function frontOff(f: BotFrontStopSet): { ok: "released" | "pending" | null; line: string; stopPending: boolean } {
  if (f.state === "unreached") return { ok: null, line: `접수(현관): 풀기를 적지 못함(${FRONT_UNREACHED[f.why]})`, stopPending: false };
  const s = f.stop;
  if (f.exit === 0 && (f.result === "released" || f.result === "not_stopped") && s !== null && (s.state === "absent" || s.phase === "released")) return { ok: "released", line: `접수(현관): 원장 풀림(${stopWords(f)})`, stopPending: false };
  if (f.exit === 3 && f.result === "release_pending" && s?.state === "recorded" && s.phase === "release_prepared") return { ok: "pending", line: `접수(현관): 풀기 준비를 적음(${stopWords(f)}). 감독이 확인하면 현관이 풀림으로 적는다`, stopPending: false };
  return { ok: null, line: `접수(현관): 풀기를 적지 못함(${stopWords(f)}, 봇 종료 코드 ${f.exit})`, stopPending: f.result === "stop_pending" };
}

// 풀기를 원장에 적었을 수 있는 답. 결과 미상(시간 초과, 진입점에 닿은 뒤일 수 있는 kubectl 실패·꼴이 다른 응답)이거나
// 봇이 원장이 정지가 아니라고 답한 것이다. 봇 파드 없음·옛 이미지는 진입점에 닿지 않아 적혔을 리 없다.
function offMayHaveWritten(f: BotFrontStopSet): boolean {
  if (f.state === "unreached") return f.why === "timeout" || f.why === "failed";
  return !(f.stop?.state === "recorded" && f.stop.stopped);
}

function offApplied(w: WriteCtx, verbose: boolean): Outcome {
  const pin = pinned(w);
  if ("status" in pin) return pin;
  const where = contextTarget(pin.context, "올리브 정지 대상과 현관 정지 원장");
  const before = readAll(pin.read, stopTargets());
  const detail = (views: TargetView[]) => (verbose ? views.map(targetLine) : []);
  const stop = offRefused(before);
  if (stop) return { status: "failed", label: "풀지 않음", headline: `풀지 않음: ${stop.why}. 아무것도 쓰지 않았다`, lines: [where, lockSummary(before).words, replicasWords(before), ...detail(before)], next: stop.next };
  const offAnswer = pin.bot.frontStopSet("off");
  const front = frontOff(offAnswer);
  if (front.ok === null) {
    // 자물쇠는 그대로이므로 원장만 풀린 채 두지 않는다. 적히지 않았으면 다시 걸기는 already_stopped로 끝난다.
    const back = offMayHaveWritten(offAnswer) ? frontOn(pin.bot.frontStopSet("on")) : null;
    const lost = back !== null && !back.ok;
    const next = lost ? "homelab olive status --apply로 접수(현관) 줄을 본다. 정지가 아니면 homelab olive stop on --apply로 원장을 다시 정지로 적는다" : front.stopPending ? "현관 원장에 정지 준비가 남았다. homelab olive stop on --apply로 정지를 확정한 뒤 다시" : `현관(봇) 상태를 확인한 뒤 다시: ${OFF_AGAIN}`;
    const headline = lost ? "풀지 않음: 현관 정지 원장에 풀기가 적혔는지 모르고 정지로 다시 적지도 못했다. 자물쇠는 그대로다" : "풀지 않음: 현관 정지 원장에 풀기를 적지 못했다. 자물쇠는 그대로다";
    return { status: "failed", label: "현관 기록 실패", headline, lines: [where, front.line, ...(back ? [`되돌리기 ${back.line}`] : []), lockSummary(before).words, ...detail(before)], next };
  }
  const held = uniqueNamespaces(before).filter((v) => v.namespace !== "absent" && v.lock === "same").map((v) => v.target.namespace);
  const cleared: string[] = [];
  const clearFails: string[] = [];
  for (const ns of held) {
    let r: ReturnType<Pin["write"]["olive"]["stopLockClear"]> | "threw";
    try {
      r = pin.write.olive.stopLockClear(ns);
    } catch {
      r = "threw";
    }
    if (r === "deleted" || r === "absent") cleared.push(ns);
    else clearFails.push(`${ns} ${r === "threw" ? "실패 또는 시간 초과" : r === "deleting" ? "삭제가 끝나지 않음" : "다른 모양으로 바뀜"}`);
  }
  if (clearFails.length > 0) {
    // 일부만 풀린 채 두지 않는다. 원장을 다시 정지로 적고(새 세대) 지우기를 시도한 모든 곳에 자물쇠를 다시 건다.
    // 던진 곳도 넣는다: 삭제 응답 시간 초과나 삭제 뒤 재조회 실패로 던졌으면 이미 지워졌을 수 있다. 남아 있으면 same으로 끝난다.
    const back = frontOn(pin.bot.frontStopSet("on"));
    const relock: string[] = [];
    for (const ns of held) {
      try {
        const r = pin.write.olive.stopLockSet(ns);
        if (r !== "created" && r !== "same") relock.push(ns);
      } catch {
        relock.push(ns);
      }
    }
    const after = readAll(pin.read, stopTargets());
    const reverted = back.ok && relock.length === 0 && blockedAll(after);
    return {
      status: "failed",
      label: reverted ? "풀기 실패, 정지로 되돌림" : "풀기 실패, 되돌리기 미완",
      headline: reverted ? `풀기 실패: 자물쇠를 다 지우지 못해(${names(clearFails)}) 원장과 자물쇠를 정지로 되돌렸다` : `풀기 실패, 되돌리기 미완: 자물쇠를 다 지우지 못했고(${names(clearFails)}) 정지로 되돌리지도 못했다`,
      lines: [where, front.line, `되돌리기 ${back.line}`, `차단: ${lockSummary(after).words}${relock.length ? `. 다시 걸지 못함: ${names(relock)}` : ""}`, replicasWords(after), ...detail(after)],
      next: reverted ? `자물쇠 자리를 확인한 뒤 다시: ${OFF_AGAIN}` : "정지를 다시 건다: homelab olive stop on --apply",
    };
  }
  const after = readAll(pin.read, stopTargets());
  const locks = lockSummary(after);
  const odd = uniqueNamespaces(after).filter((v) => v.lock === "different" || v.lock === "deleting").map((v) => v.target.namespace);
  // 자물쇠를 지운 뒤 replicas가 0이 아니면 파드가 뜬다. 이 명령은 올리지 않았으니 다른 곳이 올린 것이다.
  const up = upReplicas(after);
  // 풀기 답 뒤에 다른 걸기가 원장을 다시 정지로 적었을 수 있다. 링크가 켜진 현관의 풀기 준비는 감독이 그사이 풀림으로 넘겼을 수 있다.
  const ledger = pin.bot.frontStop();
  const ledgerReleased = ledger.state === "read" && (ledger.stop.state === "absent" || ledger.stop.phase === "released" || (front.ok === "pending" && ledger.stop.phase === "release_prepared"));
  const lines = [where, front.line, ledgerLine(ledger), `자물쇠: 지움 ${cleared.length ? names(cleared) : "없음(이미 없음)"}. 지금 ${locks.words}`, replicasWords(after), "replicas는 올리지 않았다", ...detail(after)];
  const unconfirmed = (headline: string, next: string): Outcome => ({ status: "failed", label: "끝 확인 실패", headline, lines, next });
  if (readFailed(after) || locks.held > 0 || odd.length > 0) return unconfirmed(`확인 실패: 지운 뒤 ${locks.words}${odd.length ? `, 다른 모양이거나 지우는 중인 quota ${names(odd)}` : ""}`, `homelab olive stop status --verbose로 확인한 뒤 다시: ${OFF_AGAIN}`);
  if (!ledgerReleased) return unconfirmed(`확인 실패: 자물쇠를 지웠지만 끝에 다시 읽은 현관 원장이 풀림이 아니다(${ledgerLine(ledger).replace("끝 확인(현관): ", "")})`, "원장이 정지면 자물쇠를 다시 건다: homelab olive stop on --apply. 원장 확인: homelab olive status --apply");
  if (up.length > 0) return unconfirmed(`확인 실패: 자물쇠를 지운 뒤 replicas가 0이 아니다(${names(up)}). 이 명령은 올리지 않았다`, "켤 뜻이 아니었으면 바로 다시 건다: homelab olive stop on --apply");
  if (front.ok === "pending") return { status: "waiting", label: "현관 풀기 대기", headline: "자물쇠를 지웠다. 현관 원장은 풀기 준비이고 감독이 확인하면 풀림이 된다", lines, next: "켜기: homelab olive start --apply. 원장 확인: homelab olive status --apply" };
  return { status: "done", label: "풀림", headline: "풀림: 현관 원장 풀림, 자물쇠 없음. 켜지는 않았다", lines, next: "켜려면: homelab olive start --apply" };
}

function offPlanned(c: ReadCtx, verbose: boolean): Outcome {
  const views = readAll(c, stopTargets());
  const stop = offRefused(views);
  const lines = [lockSummary(views).words, replicasWords(views), ...(verbose ? views.map(targetLine) : [])];
  if (stop) return { status: "failed", label: "풀지 않음", headline: `풀지 않음: ${stop.why}`, lines, next: stop.next };
  const held = uniqueNamespaces(views).filter((v) => v.namespace !== "absent" && v.lock === "same").map((v) => v.target.namespace);
  return { status: "pending", label: "풀기 계획", headline: `풀기 계획: 현관 정지 원장에 풀기를 적은 뒤 자물쇠 ${held.length}곳 지우기(${names(held) || "없음"}). replicas는 올리지 않는다. 아직 쓰지 않았다`, lines: ["현관 원장에 적지 못하면 자물쇠를 지우지 않는다", ...lines] };
}

export function stopOffAction(verbose: boolean): Action {
  return { command: "olive stop off", target: "올리브 정지 풀기", plan: (c) => offPlanned(c, verbose), apply: (w) => offApplied(w, verbose) };
}

