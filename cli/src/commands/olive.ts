// homelab olive: 올리브의 상태와 비상 정지 상태를 읽고, start로 켠다(supervisor.md 7·10절, D-38·D-62).
// 대상 목록은 빌드할 때 실행 파일에 들어가 GitHub·네트워크에 기대지 않는다.
// 감독 상태는 kubectl exec로 읽어 쓰기로 판정되므로 --apply에서만 나온다.
import { defineCommand, type BotFrontStop, type OliveAdminExit, type OliveAdminOutcome, type OliveAdminReason, type OliveAdminWrite, type OliveSupervisorMissing, type OliveSupervisorTarget, type ReadCtx, type WriteCtx } from "../core/command";
import { contextTarget, oliveTargets, supervisorTarget } from "../core/names";
import { UsageError } from "../core/result";
import { countPods, lockSummary, podWords, readAll, readFailed, replicasWords, runAction, targetLine, type Action, type Outcome, type TargetView } from "./olive-state";
import { pickStart, startAction } from "./olive-start";
import { stopStatus, stopVerify } from "./olive-stop";
import { stopOffAction, stopOnAction } from "./olive-stop-write";

const MISSING_WORD: Record<OliveSupervisorMissing["state"], string> = {
  absent: "꺼져 있음(파드 없음)",
  "not-owned": "대조 실패(감독 Deployment의 파드로 확인되지 않아 실행하지 않았다)",
  "not-ready": "준비되지 않음",
  terminating: "내려가는 중",
  multiple: "파드가 여럿이라 고르지 않았다",
};


// next: 감독 줄이 정한 다음 행동. 없으면 상태마다의 기본이다. target: 감독에 exec한 결과의 대상 줄(exec하지 않았으면 없다).
type Supervisor = { line: string; status: "ok" | "waiting" | "failed"; next?: string; target?: string };

const REASON_WORD: Record<OliveAdminReason["kind"], string> = { refused: "요청 거절", unreached: "닿지 못함", "no-reply": "답을 받지 못함", unknown: "상태를 읽지 못함" };

// 감독 진입점의 종료 코드를 CLI 공통 규칙(D-61: 0 완료, 1 실패, 3 대기, 64 사용법)으로 옮긴다.
// 3은 감독이 답했지만 복원 전이라 상태를 모르는 것이라 대기(3)다. 꺼짐·실패로 읽지 않는다.
// 함정: 현관(O08)이 붙기 전에는 감독이 복원 1단계를 되풀이해 3이 풀리지 않는다. 3을 기다려 되풀이하는 스크립트는 끝나지 않는다.
// 진입점의 64는 이 CLI가 만든 argv를 감독이 받지 않은 것이다. 사람의 사용법 오류가 아니라 판 어긋남일 수 있어 실패(1)다.
function exited(r: OliveAdminExit): Supervisor {
  if (r.code === 3) return { line: `감독: 상태 모름(복원 전, ${r.reason?.word ?? "종료 코드 3"})`, status: "waiting", next: "현관(O08)이 붙기 전에는 감독이 복원을 마치지 않아 다시 불러도 3이다. 현관이 붙은 뒤 다시: homelab olive status --apply" };
  if (r.code === 64) return { line: "감독: 관리 진입점이 요청을 받지 않았다(종료 코드 64, CLI와 감독 이미지의 판이 다를 수 있다)", status: "failed" };
  if (r.reason !== null) return { line: `감독: ${REASON_WORD[r.reason.kind]}(${r.reason.word})`, status: "failed" };
  return { line: `감독: 관리 진입점이 실패했다(종료 코드 ${r.code})`, status: "failed" };
}

function missing(t: OliveSupervisorMissing): Supervisor {
  const status = t.state === "absent" ? "ok" : t.state === "not-owned" ? "failed" : "waiting";
  return { line: `감독: ${MISSING_WORD[t.state]}`, status };
}

function plannedSupervisor(c: ReadCtx): Supervisor {
  let t: OliveSupervisorTarget;
  try {
    t = c.oliveAdmin.target("status");
  } catch {
    return { line: "감독: 읽지 못함", status: "failed" };
  }
  return t.state === "ready" ? { line: `감독: --apply로 읽는다. 대상 파드 ${t.pod}, 실행: ${t.argv.join(" ")}`, status: "ok" } : missing(t);
}

// 대상 줄은 applied()가 고정한 문맥과 실제로 exec한 파드다. 던지는 것은 exec 전의 탐색 실패뿐이라 그때는 대상 줄이 없다.
function reportedSupervisor(admin: OliveAdminWrite, context: string): Supervisor {
  const failed = "감독: 관리 진입점이 실패했거나 응답 꼴이 다르다";
  let r: OliveAdminOutcome;
  try {
    r = admin.run("status");
  } catch {
    return { line: failed, status: "failed" };
  }
  if (r.state === "no-target") return missing(r.target);
  if (r.state === "failed") return { line: failed, status: "failed", target: supervisorTarget(context, r.pod) };
  if (r.state === "unknown") {
    const line = "감독: 결과 미상(시간 초과. 꺼짐으로 읽지 않는다)";
    return r.pod === null ? { line, status: "failed" } : { line, status: "failed", target: supervisorTarget(context, r.pod) };
  }
  const target = supervisorTarget(context, r.pod);
  if (r.state === "exit") return { ...exited(r), target };
  const s = r.status;
  // diagnosis는 감독이 자동 진단을 잠시 멈췄는지만 말한다. 자동 진단을 쓰는 설정인지는 봇이 정하므로(bot auto-diagnosis) "켜짐"으로 내지 않는다.
  return { line: `감독: ${s.alive ? "살아 있음" : "응답했지만 살아 있지 않음"}, 대기 ${s.queued}, 실행 ${s.running}, 자동 진단 잠시 멈춤 ${s.diagnosis === "active" ? "없음" : "있음"}, 정지 ${s.stop}(세대 ${s.stopGeneration}), 접수 ${s.intakeOpen ? "열림" : "닫힘"}`, status: "ok", target };
}

const FRONT_WHY: Record<Extract<BotFrontStop, { state: "unreached" }>["why"], string> = {
  "no-pod": "봇 파드를 하나로 정하지 못했다: 없음, 여럿, 또는 목록을 읽지 못함",
  "old-image": "봇이 정지 원장 명령을 받지 않았다. 봇 이미지와 이 CLI의 판이 다를 수 있다",
  unreadable: "현관이 정지 원장을 읽지 못했다",
  timeout: "시간 초과, 결과 미상",
  failed: "현관 관리 진입점이 실패했거나 응답 꼴이 다르다",
};
// 접수 줄과, 현관에 exec했으면 그 대상 줄(--verbose에만 보인다).
type Front = { line: string; target?: string };
const FRONT_PLANNED: Front = { line: "접수(현관): --apply로 정지 원장을 읽는다" };

// 현관 정지 원장(봇)의 접수 줄. 정지 판정(자물쇠·파드)과 종료 코드에는 쓰지 않는다: 현관에 닿지 못해도 차단은 CLI 쪽에서
// 따로 확인하고(supervisor.md 7절), 읽지 못한 것은 "확인하지 못함"으로만 적는다.
// 머리를 "접수(현관)"으로 둔다: 감독 줄 끝의 "접수"는 감독이 본 값이고, 권위는 현관 원장이다(D-76). 둘은 다를 수 있다.
// 열림·닫힘은 봇 intakeOpen과 같다(기록 없음·풀림만 열림). 정지 준비 중도 닫힘이다.
function frontLine(f: BotFrontStop, context: string): Front {
  const target = f.pod === null ? {} : { target: contextTarget(context, `현관 파드 ${f.pod}`) };
  return { line: `접수(현관): ${frontWords(f)}`, ...target };
}

function frontWords(f: BotFrontStop): string {
  if (f.state === "unreached") return `확인하지 못함(${FRONT_WHY[f.why]})`;
  const s = f.stop;
  if (s.state === "absent") return "열림(정지 기록 없음)";
  if (s.phase === "stopped") return `정지 중(세대 ${s.generation})`;
  if (s.phase === "stop_prepared") return `닫힘, 정지 준비 중(세대 ${s.generation}, 확정 전)`;
  if (s.phase === "release_prepared") return `풀기 준비 중(세대 ${s.generation}, 아직 정지)`;
  return `열림(세대 ${s.generation} 정지를 풀었다)`;
}

function statusOutcome(views: TargetView[], sup: Supervisor, front: Front, verbose: boolean, planned: boolean): Outcome {
  const locks = lockSummary(views);
  const state = locks.held === 0 ? "정지 아님" : locks.held === locks.present ? "정지 중" : "일부만 정지";
  const head = sup.target === undefined ? [] : [sup.target];
  const frontLines = [front.line, ...(verbose && front.target !== undefined ? [front.target] : [])];
  const lines = [...head, sup.line, ...frontLines, replicasWords(views), ...(verbose ? views.map(targetLine) : [])];
  const summary = `${locks.words}, ${podWords(countPods(views))}`;
  if (readFailed(views)) return { status: "failed", label: "읽지 못함", headline: `확인 실패: 읽지 못한 대상이 있다. ${summary}`, lines: [...head, sup.line, ...frontLines, replicasWords(views), ...views.map(targetLine)], next: "kubectl 접속을 확인한 뒤 다시: homelab olive status" };
  if (sup.status === "failed") return { status: "failed", label: "감독 확인 실패", headline: `${state}: ${summary}. ${sup.line}`, lines, next: sup.next ?? "homelab olive status --verbose로 대상별 상태를 본다" };
  if (sup.status === "waiting") return { status: "waiting", label: "감독 대기", headline: `${state}: ${summary}. ${sup.line}`, lines, next: sup.next ?? "잠시 뒤 다시: homelab olive status --apply" };
  return { status: planned ? "pending" : "done", label: state, headline: `${state}: ${summary}`, lines, ...(planned ? {} : { next: null }) };
}

const NO_CONTEXT_NEXT = "kubectl config current-context로 문맥을 확인한 뒤 다시: homelab olive status --apply";

// --apply는 문맥을 먼저 한 번 정해 대상별 읽기(replicas·자물쇠·파드)와 감독 호출에 모두 넘긴다. 결과 전체가 한 클러스터의 값이다.
// 함정: 대상마다 기본 문맥을 쓰면 그사이 current-context가 바뀔 때 첫 줄(정지 상태)과 대상 줄(감독)이 다른 클러스터를 말한다.
// 문맥을 정하지 못하면 어느 클러스터를 읽을지 모르므로 다른 kubectl을 부르지 않는다.
function applied(w: WriteCtx, verbose: boolean): Outcome {
  let pin: ReturnType<WriteCtx["oliveAdmin"]["pin"]>;
  try {
    pin = w.oliveAdmin.pin();
  } catch {
    return { status: "failed", label: "읽지 못함", headline: "확인 실패: kubectl을 부르지 못했다. 아무것도 읽지 않았다", lines: [], next: "kubectl 접속을 확인한 뒤 다시: homelab olive status --apply" };
  }
  if (pin === null) return { status: "failed", label: "문맥 모름", headline: "확인 실패: kubectl 문맥을 정하지 못했다(현재 문맥이 없거나 이름을 읽지 못했다). 아무것도 읽지 않았다", lines: [], next: NO_CONTEXT_NEXT };
  const views = readAll(pin.read, oliveTargets());
  const sup = reportedSupervisor(pin.admin, pin.context);
  return statusOutcome(views, sup, frontLine(pin.bot.frontStop(), pin.context), verbose, false);
}

function statusAction(verbose: boolean): Action {
  return {
    command: "olive status",
    target: "올리브 상태",
    title: "homelab olive status",
    plan: (c) => statusOutcome(readAll(c, oliveTargets()), plannedSupervisor(c), FRONT_PLANNED, verbose, true),
    apply: (w) => applied(w, verbose),
  };
}

export function makeOlive() {
  return defineCommand({
    path: ["olive"],
    summary: "올리브 상태 보기, 켜기, 정지 걸기·풀기",
    help: {
      about:
        "올리브의 상태와 비상 정지 상태를 읽어 보여 주고, start로 켜고, stop on·stop off로 정지를 걸고 풉니다. stop on --apply는 현관(봇) 정지 원장에 정지를 적고(olive-stop on), 적지 못해도 정지 대상 네임스페이스마다 자물쇠(파드 0개 quota)를 걸고, 대상마다 replicas 0을 먼저 한 번 쓴 뒤 상한까지 지켜보며 0으로 내리고 접수·차단·소멸을 따로 보고합니다. stop off --apply는 실행 파드 0개·replicas 0·자물쇠 모양을 확인한 뒤 현관 정지 원장에 풀기를 적고(olive-stop off), 적었을 때만 자물쇠를 지웁니다. 풀기가 적혔는지 모르면(시간 초과 등) 원장을 다시 정지로 적습니다. 자물쇠를 다 지우지 못하면 원장을 정지로 되돌리고 지우려 한 모든 곳에 자물쇠를 다시 겁니다. stop off는 replicas를 올리지 않습니다(켜기는 start). start는 대상 목록에서 start: true인 대상만 목록 차례대로 켜고(세션 파드처럼 클러스터마다 켜고 끄는 대상은 이 클러스터가 켜지 않았으면 건너뛰고 이름을 보입니다. 감독이나 진단이 없으면 막습니다), start --only <대상>은 start: true 대상 하나만 켭니다(세션 파드의 첫 기동처럼 감독이 0인 동안 세션 파드만 띄울 때. 대상 표에 없는 이름과 start: false 대상은 64, 고른 대상이 이 클러스터에 없으면 건너뛰지 않고 1), 쓰는 것은 그 네임스페이스의 '켠 적 있음' 표식과 replicas 0 → 1 둘뿐입니다(표식 먼저). 정지 자물쇠가 한 곳이라도 걸려 있거나 읽지 못하면 쓰지 않습니다. start --apply는 쓴 뒤 다시 읽어 판정하고 파드 준비를 기다리지 않습니다. stop verify는 밖에서 실제로 걸린 자물쇠만 판독합니다. 클러스터의 노드에서 돌리면 stop on --apply와 stop verify는 파드가 모두 사라진 뒤 노드에 남은 프로세스가 없는지도 보고 '정지 완료(노드 확인)'이라고 합니다. 남은 것이 있으면 '종료 대기'이고 3입니다. 노드가 아니거나 읽지 못했으면 '정지됨(노드 미확인)'이고 0이며 노드 줄이 까닭을 말합니다. 기본 status도 감독 파드 탐색 결과를 표시합니다. 준비된 파드에서는 예정 명령도 표시하며, 감독 프로세스의 상태 응답은 status --apply에서 조회합니다. status --apply는 시작에 kubectl 문맥을 한 번 읽어 대상별 읽기(replicas·자물쇠·파드)와 감독 호출을 모두 그 문맥으로 하고, 문맥을 정하지 못하면 아무것도 읽지 않습니다. 감독에 exec했으면 결과 둘째 줄에 그 문맥과 exec한 감독 파드를 보입니다. status --apply는 같은 문맥으로 현관(봇)의 정지 원장도 읽어 접수 줄로 보입니다. 현관을 읽지 못하면 접수를 확인하지 못함으로 적을 뿐 정지 판정과 종료 코드는 바꾸지 않습니다. 종료 코드는 1 실패·차단 미완·현관 기록 실패·replicas 미확정·풀기 거절·켜기 거절·켜기 미완, 3 대기(status --apply에서 감독이 복원 전이라 상태를 모를 때, start --apply에서 켜 뒀지만 파드가 아직 준비 전일 때, stop on --apply와 stop verify에서 차단했지만 파드나 노드의 프로세스가 아직 남았을 때, stop off --apply에서 자물쇠를 지웠지만 현관 원장이 감독의 풀기 확인을 기다릴 때), 64 사용법이고, 0의 뜻은 동작마다 다릅니다: status·stop status는 읽은 상태를 보고했다, stop verify는 Kubernetes에서 자물쇠와 파드 소멸까지 확인했다, stop on --apply는 현관 원장 정지와 자물쇠·replicas 0·파드 소멸까지 확인했다, stop off --apply는 현관 원장 풀림과 자물쇠 없음을 확인했다, start --apply는 다시 읽어 표식·replicas 1·자물쇠 없음·준비된 파드를 확인했다(start·stop on·stop off 계획은 거절이 아니면 0).",
      examples: ["homelab olive status", "homelab olive start --only session", "homelab olive stop on --apply"],
      actions: [
        { name: "status", about: "정지 여부·replicas·자물쇠·실행 파드 보기" },
        { name: "start", about: "켜기(표식을 쓰고 replicas 0 → 1, --only로 대상 하나만)" },
        { name: "stop", target: "on", about: "정지 걸기(현관 원장, 자물쇠, replicas 0)" },
        { name: "stop", target: "off", about: "정지 풀기(현관 원장에 적은 뒤 자물쇠 지우기, 켜지는 않음)" },
        { name: "stop", target: "status", about: "정지 상태 보기" },
        { name: "stop", target: "verify", about: "실행 파드 소멸 확인(노드에서 돌리면 남은 프로세스까지)" },
      ],
    },
    // start·stop on·stop off --apply가 쓰고, status --apply가 감독 파드에 exec해서(쓰기로 판정) --apply를 받아야 한다.
    kind: "change",
    args: [
      { name: "action", required: true, help: "동작(아래 동작 목록)", pattern: /status|stop|start/ },
      { name: "sub", required: false, help: "stop의 동작(on, off, status, verify)", pattern: /status|verify|on|off/ },
    ],
    flags: [
      { name: "verbose", kind: "bool", help: "대상별 줄까지 보기" },
      // 허용 값은 여기 적지 않는다. 대상 표(platform/olive/targets.yaml)가 원천이고 run에서 pickStart가 대조한다.
      { name: "only", kind: "value", valueName: "대상", help: "start에서 켤 대상 하나만 고르기(대상 표의 start: true인 id, 예: session)" },
    ],
    async run(ctx, input) {
      const action = input.args.action as string;
      const sub = input.args.sub;
      const verbose = input.flags.verbose === true;
      if (action === "stop" && sub === undefined) throw new UsageError("stop 뒤에 on, off, status, verify 중 하나를 준다");
      if (action !== "stop" && sub !== undefined) throw new UsageError(`${action}에는 뒤 인자를 주지 않는다`);
      if (action === "stop" && (sub === "status" || sub === "verify") && input.apply) throw new UsageError(`stop ${sub}는 읽기 동작이라 --apply를 받지 않는다`);
      const only = input.flags.only;
      if (only !== undefined && action !== "start") throw new UsageError("--only는 start에만 준다");
      if (action === "status") return runAction(ctx, statusAction(verbose));
      if (action === "start") return runAction(ctx, startAction(verbose, pickStart(only === true ? undefined : only)));
      if (sub === "on") return runAction(ctx, stopOnAction(verbose));
      if (sub === "off") return runAction(ctx, stopOffAction(verbose));
      if (sub === "status") return runAction(ctx, stopStatus(verbose));
      return runAction(ctx, stopVerify(verbose));
    },
  });
}

export default makeOlive();
