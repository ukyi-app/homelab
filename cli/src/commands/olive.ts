// homelab olive: 올리브의 상태와 비상 정지 상태를 읽고, start로 켠다(supervisor.md 7·10절, D-38·D-62).
// 대상 목록은 빌드할 때 실행 파일에 들어가 GitHub·네트워크에 기대지 않는다.
// 감독 상태는 kubectl exec로 읽어 쓰기로 판정되므로 --apply에서만 나온다.
import { defineCommand, type BotFrontStop, type OliveAdminExit, type OliveAdminOutcome, type OliveAdminReason, type OliveAdminWrite, type OliveSupervisorMissing, type OliveSupervisorTarget, type ReadCtx, type WriteCtx } from "../core/command";
import { contextTarget, oliveTargets, supervisorTarget } from "../core/names";
import { UsageError } from "../core/result";
import { countPods, lockSummary, podWords, readAll, readFailed, replicasWords, runAction, targetLine, type Action, type Outcome, type TargetView } from "./olive-state";
import { startAction } from "./olive-start";
import { stopStatus, stopVerify } from "./olive-stop";

const MISSING_WORD: Record<OliveSupervisorMissing["state"], string> = {
  absent: "꺼져 있음(파드 없음)",
  "not-owned": "대조 실패(감독 Deployment의 파드로 확인되지 않아 실행하지 않았다)",
  "not-ready": "준비되지 않음",
  terminating: "내려가는 중",
  multiple: "파드가 여럿이라 고르지 않았다",
};

// 따로 등록된 olive 하위 명령(registry.ts)도 적는다. 시험(olive.test.ts)이 등록 표와 대조한다.
const UNSUPPORTED = "이 CLI가 지원하는 olive 동작은 status, start, stop status, stop verify이고, 따로 된 명령으로 ledger-init, 시험 클러스터 전용 test-job, release가 있습니다. 정지 걸기·풀기, 노드 확인, 런타임 대조는 아직 지원하지 않습니다.";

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
  return { line: `감독: ${s.alive ? "살아 있음" : "응답했지만 살아 있지 않음"}, 대기 ${s.queued}, 실행 ${s.running}, 자동 진단 ${s.diagnosis === "active" ? "켜짐" : "멈춤"}, 정지 ${s.stop}(세대 ${s.stopGeneration}), 접수 ${s.intakeOpen ? "열림" : "닫힘"}`, status: "ok", target };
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
    summary: "올리브 상태와 정지 상태 보기, 켜기",
    help: {
      about:
        "올리브의 상태와 비상 정지 상태를 읽어 보여 주고, start로 켭니다. 정지를 걸거나 푸는 명령은 이 CLI에 아직 없습니다. start는 대상 목록에서 start: true인 대상만 켜고, 쓰는 것은 그 네임스페이스의 '켠 적 있음' 표식과 replicas 0 → 1 둘뿐입니다(표식 먼저). 정지 자물쇠가 한 곳이라도 걸려 있거나 읽지 못하면 쓰지 않습니다. start --apply는 쓴 뒤 다시 읽어 판정하고 파드 준비를 기다리지 않습니다. stop verify는 밖에서 실제로 걸린 자물쇠만 판독합니다. 기본 status도 감독 파드 탐색 결과를 표시합니다. 준비된 파드에서는 예정 명령도 표시하며, 감독 프로세스의 상태 응답은 status --apply에서 조회합니다. status --apply는 시작에 kubectl 문맥을 한 번 읽어 대상별 읽기(replicas·자물쇠·파드)와 감독 호출을 모두 그 문맥으로 하고, 문맥을 정하지 못하면 아무것도 읽지 않습니다. 감독에 exec했으면 결과 둘째 줄에 그 문맥과 exec한 감독 파드를 보입니다. status --apply는 같은 문맥으로 현관(봇)의 정지 원장도 읽어 접수 줄로 보입니다. 현관을 읽지 못하면 접수를 확인하지 못함으로 적을 뿐 정지 판정과 종료 코드는 바꾸지 않습니다. 종료 코드는 1 실패·차단 미완·켜기 거절·켜기 미완, 3 대기(status --apply에서 감독이 복원 전이라 상태를 모를 때, start --apply에서 켜 뒀지만 파드가 아직 준비 전일 때), 64 사용법이고, 0의 뜻은 동작마다 다릅니다: status·stop status는 읽은 상태를 보고했다, stop verify는 Kubernetes에서 자물쇠와 파드 소멸까지 확인했다(정지됨, 노드 미확인), start --apply는 다시 읽어 표식·replicas 1·자물쇠 없음·준비된 파드를 확인했다(start 계획은 거절이 아니면 0).",
      examples: ["homelab olive status", "homelab olive start", "homelab olive stop verify"],
      actions: [
        { name: "status", about: "정지 여부·replicas·자물쇠·실행 파드 보기" },
        { name: "start", about: "켜기(표식을 쓰고 replicas 0 → 1)" },
        { name: "stop", target: "status", about: "정지 상태 보기" },
        { name: "stop", target: "verify", about: "Kubernetes에서 실행 파드 소멸 확인(노드 확인 없음)" },
      ],
    },
    // start --apply가 쓰고, status --apply가 감독 파드에 exec해서(쓰기로 판정) --apply를 받아야 한다.
    kind: "change",
    args: [
      // on·off는 받기만 하고 run에서 고정 안내와 함께 64로 거절한다. 공통 파서의 "형식이 아니다"로는 지원하지 않는 동작인지 알 수 없다.
      { name: "action", required: true, help: "동작(아래 동작 목록)", pattern: /status|stop|start/ },
      { name: "sub", required: false, help: "stop의 동작(status, verify)", pattern: /status|verify|on|off/ },
    ],
    flags: [{ name: "verbose", kind: "bool", help: "대상별 줄까지 보기" }],
    async run(ctx, input) {
      const action = input.args.action as string;
      const sub = input.args.sub;
      const verbose = input.flags.verbose === true;
      if (action === "stop" && (sub === "on" || sub === "off")) throw new UsageError(UNSUPPORTED);
      if (action === "stop" && sub === undefined) throw new UsageError("stop 뒤에 status, verify 중 하나를 준다");
      if (action !== "stop" && sub !== undefined) throw new UsageError(`${action}에는 뒤 인자를 주지 않는다`);
      if (action === "stop" && input.apply) throw new UsageError(`stop ${sub}는 읽기 동작이라 --apply를 받지 않는다`);
      if (action === "status") return runAction(ctx, statusAction(verbose));
      if (action === "start") return runAction(ctx, startAction(verbose));
      if (sub === "status") return runAction(ctx, stopStatus(verbose));
      return runAction(ctx, stopVerify(verbose));
    },
  });
}

export default makeOlive();
