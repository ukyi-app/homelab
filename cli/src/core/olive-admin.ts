// 올리브 감독 파드의 고정 관리 진입점 어댑터. 관리자의 Kubernetes 인증으로 kubectl exec해 감독 상태를 읽는 것까지가 결정(D-60)이고,
// 같은 길로 시험 작업 한 줄을 넣고(D-98·D-101) 관리자 자리 풀기(D-149 ④, D-156)와 계정 관리(D-41)의 읽기·쓰기를 부른다. 진입점 argv·schema·응답 칸·stderr 사유 꼴은 감독 쪽(olive
// src/supervisor/admin/protocol.ts·client.ts)과 같아야 한다. 감독 이미지와 CLI는 따로 배포되므로 모르는 꼴은 해석하지 않는다.
// exec는 쓰기로 판정되므로(writes.ts) 읽기 문맥은 대상 파드와 표시용 argv만 내고, 실행은 쓰기 문맥에서 한 번만 한다.
// ns·라벨·Deployment·컨테이너·진입점·schema는 여기 상수다. 명령이 넘기는 것은 동작 이름과 시험 작업의 값 여섯, 자리 풀기 쓰기와 계정 명령의 칸뿐이라
// 다른 파드나 임의 kubectl 인자로 갈 자리가 없다(값은 꼴을 본 뒤 `--` 뒤에 진입점의 인자로만 들어간다).
// 작업자 실행기 파드는 읽기(get)만 한다. 명령은 대상 목록의 id만 넘기고 ns·Deployment는 대상 목록에서 꺼낸다. exec는 감독 파드에만 간다.
// 라벨은 같은 ns의 어느 파드든 붙일 수 있어 신원의 근거가 아니다. 파드 → ReplicaSet → Deployment의 제어 참조를 실제 객체의 UID로 대조한 파드만 대상이다.
// 진입점의 출력과 kubectl의 stderr 원문은 밖으로 내지 않는다. 오류 문구에는 종료 코드만, 결과에는 닫힌 목록의 사유 낱말만 넣는다.
import type {
  OliveAccountAnswer,
  OliveAccountCall,
  OliveAccountMethod,
  OliveAccountOutcome,
  OliveAccountRef,
  OliveAccountRow,
  OliveAccounts,
  OliveAccountSeat,
  OliveAccountSeatRow,
  OliveAdminAction,
  OliveAdminExit,
  OliveAdminOutcome,
  OliveAdminRead,
  OliveAdminReason,
  OliveAdminWrite,
  OliveHoldAction,
  OliveHoldObservation,
  OliveHoldRun,
  OliveHolds,
  OliveHoldsOutcome,
  OlivePinnedRead,
  OliveReleaseAnswer,
  OliveReleaseCall,
  OliveReleaseOutcome,
  OliveRunEnd,
  OliveRunLine,
  OliveRunRole,
  OliveRuns,
  OliveRunsOutcome,
  OliveRunState,
  OliveSupervisorMissing,
  OliveSupervisorStatus,
  OliveSupervisorTarget,
  OliveTestJob,
  OliveTestJobOutcome,
  OliveTokenExpiry,
  OliveWorkerPod,
} from "./command";
import { ExecTimeout, type Exec, type ExecResult } from "./exec";
import { entries, isArray, jsonParse, jsonStringify } from "./intrinsics";
import { currentContext, pinned } from "./kube-context";
import { kubeRead, kubectlArgv } from "./kubectl";
import { fullMatch, OLIVE_ACCOUNT_NAME, OLIVE_PICK_MAX_MINUTES, OLIVE_TEST_JOB_FIELDS, oliveTestJobFits } from "./names";
import { nodeRead } from "./node";
import { POD_UID, oliveRead, oliveWrite } from "./olive";
import { oliveTargets } from "./olive-targets";
import { botWrite } from "./podops";

export const OLIVE_ADMIN_NS = "olive-control";
export const OLIVE_ADMIN_DEPLOYMENT = "supervisor";
export const OLIVE_ADMIN_CONTAINER = "supervisor";
export const OLIVE_ADMIN_LABELS: Readonly<Record<string, string>> = {
  "app.kubernetes.io/name": "olive",
  "app.kubernetes.io/component": "supervisor",
  "homelab.ukyi.app/olive-target": "supervisor",
};
export const OLIVE_ADMIN_SELECTOR = entries(OLIVE_ADMIN_LABELS).map(([k, v]) => `${k}=${v}`).join(",");
export const OLIVE_ADMIN_ENTRY = ["bun", "src/main/admin.ts"];
// 칸을 바꾸면 판을 올린다. 감독 이미지와 CLI는 따로 배포되므로 모르는 판은 해석하지 않고 거부한다.
export const OLIVE_ADMIN_STATUS_SCHEMA = "olive-supervisor-status/v1";
export const OLIVE_ADMIN_TEST_JOB_SCHEMA = "olive-test-job/v1";
// 장부 판 9·10 감독이 같은 판을 낸다. 그래서 자리 목록으로는 감독이 확정 멈춤(waive-finalize)을 아는지 알 수 없다.
export const OLIVE_ADMIN_HOLDS_SCHEMA = "olive-holds/v2";
// 감독 이미지가 v2로 바뀌기 전의 판. 칸 checkingSince가 없다(읽으면 null). 감독 이미지가 모두 v2가 된 뒤에 뺀다.
export const OLIVE_ADMIN_HOLDS_SCHEMA_V1 = "olive-holds/v1";
export const OLIVE_ADMIN_RUNS_SCHEMA = "olive-runs/v1";
export const OLIVE_ADMIN_RELEASE_SCHEMA = "olive-release/v1";
export const OLIVE_ADMIN_ACCOUNTS_SCHEMA = "olive-accounts/v2";
// 역할마다의 switching이 없고 맨 위에 하나만 있는 판. 감독 이미지가 모두 v2가 된 뒤에 뺀다.
export const OLIVE_ADMIN_ACCOUNTS_SCHEMA_V1 = "olive-accounts/v1";
export const OLIVE_ADMIN_ACCOUNT_ACTION_SCHEMA = "olive-account-action/v1";
// 작업자 실행기 파드의 제어 컨테이너 이름(platform/olive/templates/executor-deployments.yaml). 파드 모양 대조에만 쓴다.
export const OLIVE_WORKER_CONTAINER = "executor";
export const OLIVE_ADMIN_MAX_OUTPUT = 4_096;

const REQUEST_TIMEOUT = "--request-timeout=20s";
const EXEC_TIMEOUT_MS = 30_000;
const POD_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const MAX_COUNT = 1_000_000;
const STATUS_FIELDS = ["schema", "alive", "queued", "running", "diagnosis", "stop", "stopGeneration", "intakeOpen"];
const TEST_JOB_FIELDS = ["schema", "outcome", "ref"];
const REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTION_WORDS: Record<OliveAdminAction, string[]> = { status: ["status"], "test-job": ["test-job"], holds: ["holds"], runs: ["runs"] };
// 자리 풀기 쓰기의 칸과 차례(olive protocol.ts RELEASE_FIELDS). 진입점 argv는 명령 이름 뒤에 이 차례의 값이다.
const RELEASE_FIELDS = {
  "close-unconfirmed": ["runId", "fromState", "podName", "podStartedAt"],
  "abandon-result": ["runId", "reason", "stopReceiptId"],
  "close-store-reset": ["runId", "fromState", "podName", "podStartedAt"],
  "release-hold": ["executorId", "runId", "runGeneration", "observation", "podName", "podStartedAt"],
  // executorId는 사람이 넘긴 실행기다. 감독이 그 실행 줄의 실행기와 대조해 다르면 reference_mismatch로 거절한다.
  "waive-finalize": ["executorId", "runId", "checkedBy", "podName", "podStartedAt"],
} as const;
type ReleaseCommand = keyof typeof RELEASE_FIELDS;
// 성공 답이 가질 outcome·released(olive protocol.ts RELEASE_EXPECTED). 다르면 적혔는지 모른다.
const RELEASE_EXPECTED: Record<ReleaseCommand, { outcome: OliveReleaseAnswer["outcome"]; released: boolean }> = {
  "close-unconfirmed": { outcome: "closed", released: true },
  "abandon-result": { outcome: "abandoned", released: false },
  "close-store-reset": { outcome: "closed", released: true },
  "release-hold": { outcome: "hold_released", released: true },
  // 확정 멈춤의 대상은 닫을 때 이미 자리를 놓았다.
  "waive-finalize": { outcome: "waived", released: false },
};
// 계정 명령의 칸과 차례(olive protocol.ts ACCOUNT_FIELDS), 쓰기마다 받을 수 있는 결과(ACCOUNT_OUTCOMES), 답의 닫힌 이름들.
const ACCOUNT_FIELDS: Record<OliveAccountCall["command"], readonly ("account" | "method" | "seat" | "minutes")[]> = {
  accounts: [],
  "account-status": ["account"],
  "account-use": ["account", "method", "seat", "minutes"],
  "account-auto": ["seat"],
  "account-unlock": ["account", "method"],
  "account-resume": ["account", "seat"],
};
const ACCOUNT_OUTCOMES = {
  "account-use": ["picked"],
  "account-auto": ["pick_cleared", "nothing_to_clear"],
  "account-unlock": ["unlocked", "nothing_to_unlock"],
  "account-resume": ["resumed", "nothing_to_resume"],
} as const;
const ACCOUNT_METHODS: readonly OliveAccountMethod[] = ["subscription", "api_key"];
const ACCOUNT_SEATS: readonly OliveAccountSeat[] = ["orchestrator", "diagnosis", "isolated_reader", "code_author", "pr_review", "memory_curator"];
const ACCOUNT_STATES: readonly OliveAccountRow["state"][] = ["none", "locked", "limited", "spend_limited", "exhausted", "held"];
const ACCOUNT_CAUSES = ["rate_limit", "usage_limit_reached", "subscription_auth_failed", "api_auth_failed", "workspace_spend_limit", "api_billing_unclear"] as const;
const ACCOUNT_WAIT_CAUSES = ["access_policy", "subscription_billing"] as const;
const ACCOUNT_IDLE = ["no_candidate", "all_blocked", "account_waiting"] as const;
const ACCOUNT_MANUAL: readonly OliveAccountSeatRow["manual"][] = ["none", "used", "blocked", "expired", "refused"];
// 이보다 큰 epoch ms는 날짜로 바꿀 때 던진다(Date의 끝은 8.64e15).
const MAX_TIME = 8_000_000_000_000_000;
// 감독이 받는 요청 한 줄의 상한(olive protocol.ts ADMIN_LIMITS.requestMaxBytes, 줄바꿈 포함).
const REQUEST_MAX_BYTES = 1_024;
const RUN_STATES: readonly OliveRunState[] = ["queued", "preparing", "running", "stopping", "checking", "ready_result", "finalized", "not_started", "failed_stopped", "unknown_running", "cleanup_pending"];
const HOLD_ACTIONS: readonly OliveHoldAction[] = ["close_unconfirmed", "abandon_result", "wait_cleanup", "close_store_reset", "release_hold", "none"];
// 실행 목록의 닫힌 이름들(olive protocol.ts RUN_ROLES·ENDED_STATES·RUN_END_REASONS).
const RUN_ROLES: readonly OliveRunRole[] = ["session", "diagnosis", "isolated_reader", "code_author", "pr_review", "memory_curator"];
const ENDED_STATES: readonly OliveRunState[] = ["finalized", "not_started"];
const RUN_ENDS: readonly OliveRunEnd[] = ["completed", "cancelled", "deadline", "failed", "unknown"];
const ABANDON_REASONS = ["no_answer", "not_known", "unstorable"] as const;
// 확정 멈춤의 확인 방법(olive 장부 FINALIZE_WAIVER_CHECKS). 장부가 늘리면 이 목록도 같은 판에서 늘린다.
const WAIVER_CHECKS = ["store_reset"] as const;
// 장부의 실행기 ID 꼴(olive ledger/input.ts REF, protocol.ts EXECUTOR_REF).
const EXECUTOR_REF = /^[A-Za-z0-9][A-Za-z0-9._:/@+=-]{0,199}$/;
// 장부의 거절 이름(olive protocol.ts LEDGER_REFUSALS). 자리 풀기 쓰기를 장부가 거절하면 stderr에 ledger_refused:<이름>으로 온다.
// 목록 밖 이름은 사유로 읽지 않는다(감독이 더 새 판이면 이 CLI는 그 거절을 모른다).
export const OLIVE_LEDGER_REFUSALS: readonly string[] = [
  "ledger_unwritable", "intake_closed", "stop_unknown", "stopped", "stop_generation_mismatch", "stop_generation_lower", "slot_busy", "run_blocked",
  "input_cancelled", "input_expired", "transition_denied", "unknown_run", "unknown_instruction", "receipt_conflict", "sender_mismatch",
  "run_generation_mismatch", "run_generation_stale", "not_startable", "deadline_passed", "budget_grows", "publication_confirmed", "publication_conflict",
  "reference_mismatch", "permit_used", "session_start_closed", "snapshot_hold", "invariant_violation", "answer_time_unknown", "answer_too_early",
  "run_in_answer", "receipt_seen", "run_sighted", "sent_by_other_open", "started_before_migration", "budget_reduced", "snapshot_bound_unknown",
  "created_before_snapshot", "run_not_worker", "run_ended", "stop_confirmed", "start_may_launch", "pod_started_too_early", "not_checking",
  "stop_unconfirmed", "slot_not_held", "report_pending", "outcome_unknown", "failed_at_unknown", "not_operator_closed", "waiver_exists",
  "finalize_not_due", "stop_preparing",
];
// 자리 풀기 쓰기 요청을 다 보낸 뒤 답을 받지 못한 까닭(olive client.ts의 write_unknown:<까닭>).
const WRITE_UNKNOWN_DETAILS: readonly string[] = ["closed", "too_long", "malformed", "timeout", "clock", "mismatched"];
// 진입점의 사유 낱말(olive protocol.ts의 REFUSED_REASONS·UNKNOWN_REASONS, client.ts의 AskOutcome). malformed는 두 갈래에 있어
// 낱말만으로는 거절인지 답을 받지 못한 것인지 모른다. 그래서 갈래는 stderr 줄의 머리로 가른다.
const REASON_WORDS: Record<OliveAdminReason["kind"], readonly string[]> = {
  refused: ["malformed", "unknown_command", "busy", "disabled", "not_alive", "stopped", "intake_closed", "owner_inactive", "limit", "late", "conflict", "invariant_violation", "ledger_refused", "pod_started_later", "state_changed"],
  unreached: ["no_socket", "not_listening", "connect_failed"],
  "no-reply": ["timeout", "closed", "too_long", "malformed", "write_failed", "clock"],
  unknown: ["restore_not_done", "ledger_unreadable", "stop_unrecorded", "clock_unavailable", "out_of_range", "read_threw", "random_unavailable", "write_unknown"],
};
// 계정 명령만 받는 거절 낱말. 다른 명령의 답에 오면 사유로 읽지 않는다: 자리 풀기는 읽은 거절을 "적힌 것 없음"으로 단정하므로, 그 명령이 낼 수
// 없는 낱말까지 읽으면 적혔을 수 있는 쓰기를 적히지 않았다고 말하게 된다.
const ACCOUNT_REFUSALS: readonly string[] = [
  "account_unknown", "account_not_registered", "account_disabled", "method_not_allowed", "credits_disabled", "not_in_order", "method_locked", "account_waiting", "clock_behind", "duration_out_of_range", "unlock_subscription_only",
];
// 진입점(olive client.ts exitFor)이 0이 아닐 때 stderr에 쓰는 한 줄. 문구가 바뀌면 사유는 null이 되고 종료 코드만으로 말한다.
// 자리 풀기와 계정은 낱말 뒤에 :<detail>이 붙을 수 있다(ledger_refused:<장부의 거절 이름>, write_unknown:<까닭>).
const REFUSED_LINE = /^olive admin: 감독이 요청을 거절했다\(([a-z_]+)(?::([a-z_]+))?\)$/;
const UNKNOWN_LINE = /^olive admin: (?:상태|시험 작업|자리 목록|실행 목록|자리 풀기) 모름: ([^()]*)\(([a-z_]+)(?::([a-z_]+))?\)$/;
const ACCOUNT_UNKNOWN_LINE = /^olive admin: 계정 모름: ([^()]*)\(([a-z_]+)(?::([a-z_]+))?\)$/;
const UNREACHED_HEAD = "감독에 닿지 못했다";
const NO_REPLY_HEAD = "감독의 답을 받지 못했다";
// 진입점의 종료 코드: 0 완료, 1 실패, 3 복원 전(모름), 64 사용법. 3은 restore_not_done만 낸다.
const WAITING_EXIT = 3;
// kubectl이 API 서버에서 답을 받지 못해 끝난 경우의 stderr 마지막 줄. 진입점이 돌았는지 알 수 없으므로 실패가 아니라 결과 미상이다.
const KUBECTL_TIMEOUT = /^(?:Error from server \((?:Timeout|ServerTimeout)\):|(?:Unable to connect to the server|Error from server|error): .*(?:Client\.Timeout|context deadline exceeded|request canceled|i\/o timeout|TLS handshake timeout))/;
// exec.ts가 stderr를 앞에서부터 이 길이까지만 남긴다.
const STDERR_KEPT = 2_000;

// kubectl은 자기 오류를 stderr 맨 끝에 쓴다. 잘린 stderr는 끝 줄을 알 수 없어 null이다.
const endLine = (r: ExecResult) => (r.stderr.length >= STDERR_KEPT ? null : r.stderr.slice(r.stderr.lastIndexOf("\n") + 1));

// stdout과 stderr의 앞부분은 진입점이 쓸 수 있으므로 분류에 쓰지 않는다. 원격 명령이 0이 아니게 끝나면 kubectl이 stderr 맨 끝에
// "command terminated with exit code N"을 붙인다. 진입점의 stderr에 마지막 줄바꿈이 없으면 그 문구가 같은 줄에 이어지므로 줄 시작이 아니라
// 줄 끝을 실제 종료 코드와 대조한다.
// 잘린 stderr는 진입점이 잘리는 자리에 맞춰 kubectl 오류를 흉내 낼 수 있어 시간 초과로 치지 않는다.
function timedOut(r: ExecResult): boolean {
  if (r.errKind === "timeout") return true;
  if (r.code === 0) return false;
  const end = endLine(r);
  if (end === null || end.endsWith(`command terminated with exit code ${r.code}`)) return false;
  return KUBECTL_TIMEOUT.test(end);
}

function wordsOf(action: OliveAdminAction): string[] {
  if (typeof action !== "string" || !Object.hasOwn(ACTION_WORDS, action)) throw new Error("감독 관리 동작은 status, test-job, holds, runs만");
  return ACTION_WORDS[action];
}

// 진입점 뒤의 인자. status·holds·runs는 인자가 없고 test-job은 값 여섯을 정해진 차례로 옮긴다(받은 객체를 펼치지 않는다).
// 꼴이 아니면 값을 되찍지 않고 던진다. 명령의 인자 검사를 지난 값만 오지만, argv는 이 파일이 만들므로 여기서도 본다.
function entryArgs(action: OliveAdminAction, job: unknown): string[] {
  const words = wordsOf(action);
  if (action !== "test-job") return words;
  const values = typeof job === "object" && job !== null ? OLIVE_TEST_JOB_FIELDS.map((f) => (Object.hasOwn(job, f) ? (job as Record<string, unknown>)[f] : undefined)) : [];
  if (!oliveTestJobFits(values as string[])) throw new Error("시험 작업 값이 정해진 꼴이 아니다");
  return [...words, ...(values as string[])];
}

const failure = (r: ExecResult) => (r.errKind === "not-found" ? "kubectl이 없다" : r.errKind ?? r.signal ?? `exit ${r.code}`);
const present = (v: unknown) => v !== undefined && v !== null;
const isName = (v: unknown): v is string => typeof v === "string" && v.length <= 253 && POD_NAME.test(v);
const isUid = (v: unknown): v is string => typeof v === "string" && POD_UID.test(v);
// 목록의 항목은 타입 정보를 생략할 수 있다. 적혀 있으면 기대한 값이어야 한다.
const versionFits = (doc: any, want: string) => doc?.apiVersion === undefined || doc.apiVersion === want;
const isReady = (p: any) => isArray(p?.status?.conditions) && p.status.conditions.some((c: any) => c?.type === "Ready" && c?.status === "True");
// 쫓겨나거나 끝난 파드는 Deployment가 지우기 전까지 목록에 남는다. 지금 도는 감독으로 세지 않는다.
const finished = (p: any) => p?.status?.phase === "Succeeded" || p?.status?.phase === "Failed";

// 요청한 ns·셀렉터의 파드 응답인지만 본다. 감독의 것인지는 ownedBySupervisor가 실제 객체로 가른다.
function isSupervisorPod(p: any, bareItems: boolean): boolean {
  const labels = p?.metadata?.labels;
  const containers = p?.spec?.containers;
  return (
    (p?.kind === "Pod" || (bareItems && p?.kind === undefined)) &&
    versionFits(p, "v1") &&
    isName(p?.metadata?.name) &&
    isUid(p?.metadata?.uid) &&
    p?.metadata?.namespace === OLIVE_ADMIN_NS &&
    entries(OLIVE_ADMIN_LABELS).every(([k, v]) => labels?.[k] === v) &&
    isArray(containers) &&
    containers.some((c: any) => c?.name === OLIVE_ADMIN_CONTAINER)
  );
}

function listPods(exec: Exec): any[] {
  const r = exec(kubectlArgv(["-n", OLIVE_ADMIN_NS, "get", "pods", "-l", OLIVE_ADMIN_SELECTOR, "-o", "json"]));
  if (timedOut(r)) throw new ExecTimeout("감독 파드 찾기: 시간 초과(결과 미상)");
  if (r.code !== 0) throw new Error(`감독 파드를 읽지 못했다(${failure(r)})`);
  let doc: any;
  try {
    doc = jsonParse(r.stdout);
  } catch {
    throw new Error("감독 파드를 읽지 못했다(응답이 JSON이 아니다)");
  }
  // 다른 종류의 빈 목록이나 남은 페이지가 있는 부분 목록을 받으면 "감독 없음"을 지어낸다.
  if ((doc?.kind !== "List" && doc?.kind !== "PodList") || !versionFits(doc, "v1") || !isArray(doc?.items)) throw new Error("감독 파드를 읽지 못했다(파드 목록 응답이 아니다)");
  if (present(doc?.metadata?.continue) && doc.metadata.continue !== "") throw new Error("감독 파드를 읽지 못했다(남은 페이지가 있는 부분 목록이다)");
  if (!doc.items.every((p: any) => isSupervisorPod(p, doc.kind === "PodList"))) throw new Error("감독 파드를 읽지 못했다(감독 파드 모양이 아닌 항목이 있다)");
  return doc.items;
}

// 소유 사슬을 읽는 자리. 감독 파드는 고정 ns·Deployment, 작업자 실행기 파드는 대상 목록의 ns·Deployment다. who는 오류 문구의 주어다.
type Owner = { ns: string; deployment: string; who: string };
const SUPERVISOR_OWNER: Owner = { ns: OLIVE_ADMIN_NS, deployment: OLIVE_ADMIN_DEPLOYMENT, who: "감독" };

// 소유 사슬의 한 객체. 없으면 null(대상 아님의 근거다), 읽지 못했거나 다른 객체가 오면 던진다.
// 없다는 근거는 이 호출이 읽은 객체를 가리키는 kubectl의 끝 줄뿐이다. ExecResult.notFound는 stderr 어느 줄이든 맞아서 다른 오류를 가린다.
function readOwner(exec: Exec, kind: "Deployment" | "ReplicaSet", name: string, at: Owner): any | null {
  const resource = kind === "Deployment" ? "deployments.apps" : "replicasets.apps";
  const r = exec(kubectlArgv(["-n", at.ns, "get", resource, name, "-o", "json"]));
  if (timedOut(r)) throw new ExecTimeout(`${at.who} ${kind} 읽기: 시간 초과(결과 미상)`);
  if (r.code === 1 && endLine(r) === `Error from server (NotFound): ${resource} "${name}" not found`) return null;
  if (r.code !== 0) throw new Error(`${at.who} 파드를 읽지 못했다(${kind}: ${failure(r)})`);
  let doc: any;
  try {
    doc = jsonParse(r.stdout);
  } catch {
    throw new Error(`${at.who} 파드를 읽지 못했다(${kind} 응답이 JSON이 아니다)`);
  }
  if (doc?.apiVersion !== "apps/v1" || doc?.kind !== kind || doc?.metadata?.name !== name || doc?.metadata?.namespace !== at.ns || !isUid(doc?.metadata?.uid)) throw new Error(`${at.who} 파드를 읽지 못했다(${kind} 응답이 그 객체가 아니다)`);
  return doc;
}

// 제어 참조는 객체마다 많아야 하나다. 이름은 다음 조회의 argv에 들어가므로 형식부터 본다.
function controllerOf(doc: any, kind: "Deployment" | "ReplicaSet"): { name: string; uid: string } | null {
  const owners = doc?.metadata?.ownerReferences;
  if (!isArray(owners)) return null;
  const controllers = owners.filter((o: any) => o?.controller === true);
  if (controllers.length !== 1) return null;
  const c = controllers[0];
  return c?.apiVersion === "apps/v1" && c?.kind === kind && isName(c?.name) && isUid(c?.uid) ? { name: c.name, uid: c.uid } : null;
}

// 목록의 모든 파드가 그 Deployment의 것인지 파드 → ReplicaSet → Deployment 순으로 이름·UID를 대조한다.
function ownedBy(exec: Exec, pods: any[], at: Owner): boolean {
  const refs = pods.map((p) => controllerOf(p, "ReplicaSet"));
  if (refs.some((ref) => ref === null)) return false;
  const deployment = readOwner(exec, "Deployment", at.deployment, at);
  if (deployment === null) return false;
  const replicaSets = new Map<string, any | null>();
  for (const ref of refs as { name: string; uid: string }[]) {
    if (!replicaSets.has(ref.name)) replicaSets.set(ref.name, readOwner(exec, "ReplicaSet", ref.name, at));
    const replicaSet = replicaSets.get(ref.name);
    if (replicaSet === null || replicaSet.metadata.uid !== ref.uid) return false;
    const parent = controllerOf(replicaSet, "Deployment");
    if (parent === null || parent.name !== at.deployment || parent.uid !== deployment.metadata.uid) return false;
  }
  return true;
}

function findPod(exec: Exec): { state: "ready"; pod: string } | OliveSupervisorMissing {
  const items = listPods(exec);
  if (items.length === 0) return { state: "absent", pods: 0 };
  if (!ownedBy(exec, items, SUPERVISOR_OWNER)) return { state: "not-owned", pods: items.length };
  const active = items.filter((p) => !finished(p));
  if (active.length === 0) return { state: "not-ready", pods: items.length };
  if (active.length > 1) return { state: "multiple", pods: active.length };
  const pod = active[0];
  if (present(pod.metadata.deletionTimestamp)) return { state: "terminating", pods: 1 };
  if (pod.status?.phase !== "Running" || !isReady(pod)) return { state: "not-ready", pods: items.length };
  return { state: "ready", pod: pod.metadata.name };
}

// pod는 findPod가 형식을 확인한 이름만, args는 entryArgs가 만든 것만 온다.
function adminArgv(pod: string, args: string[]): string[] {
  // --request-timeout은 -- 앞에 둔다(뒤에 두면 진입점의 인자가 된다).
  return ["kubectl", "-n", OLIVE_ADMIN_NS, "exec", pod, "-c", OLIVE_ADMIN_CONTAINER, REQUEST_TIMEOUT, "--", ...OLIVE_ADMIN_ENTRY, ...args];
}

// 원격 명령이 0이 아닌 코드로 끝난 것을 kubectl의 끝 줄로 확인했을 때만 그 코드다. 시간 초과 판정은 timedOut이 먼저 한다.
function remoteCode(r: ExecResult): number | null {
  if (r.code === null || r.code === 0 || r.errKind !== undefined || r.signal) return null;
  const end = endLine(r);
  return end !== null && end.endsWith(`command terminated with exit code ${r.code}`) ? r.code : null;
}

// 사유는 stderr가 진입점의 한 줄과 kubectl의 끝 줄, 꼭 두 줄일 때만 읽는다. 앞에 다른 줄이 있거나 잘렸으면 null이다.
// 낱말은 그 갈래의 닫힌 목록에 있고 코드와 맞아야 한다(3은 restore_not_done뿐, 나머지는 1).
// account: 계정 명령의 답인가. 주어와 거절 낱말의 목록이 그에 따라 갈린다.
function reasonOf(r: ExecResult, code: number, account: boolean): OliveAdminReason | null {
  const lines = r.stderr.split("\n");
  if (lines.length !== 2 || lines[1] !== `command terminated with exit code ${code}`) return null;
  const line = lines[0] as string;
  let reason: OliveAdminReason | null = null;
  const refused = REFUSED_LINE.exec(line);
  const unknown = (account ? ACCOUNT_UNKNOWN_LINE : UNKNOWN_LINE).exec(line);
  let detail: string | undefined;
  if (refused) {
    reason = { kind: "refused", word: refused[1] as string };
    detail = refused[2];
  } else if (unknown) {
    const head = (unknown[1] as string).trim();
    const kind = head === UNREACHED_HEAD ? "unreached" : head === NO_REPLY_HEAD ? "no-reply" : "unknown";
    reason = { kind, word: unknown[2] as string };
    detail = unknown[3];
  }
  if (reason === null) return null;
  if (!REASON_WORDS[reason.kind].includes(reason.word) && !(account && reason.kind === "refused" && ACCOUNT_REFUSALS.includes(reason.word))) return null;
  // detail은 두 자리에서만 닫힌 목록의 값으로 받는다. 그 밖에 붙은 detail은 모르는 꼴이다.
  if (detail !== undefined) {
    const known = (reason.kind === "refused" && reason.word === "ledger_refused" && OLIVE_LEDGER_REFUSALS.includes(detail)) || (reason.kind === "unknown" && reason.word === "write_unknown" && WRITE_UNKNOWN_DETAILS.includes(detail));
    if (!known) return null;
    reason.detail = detail;
  }
  const wants = reason.word === "restore_not_done" ? WAITING_EXIT : 1;
  return wants === code ? reason : null;
}

const exitOf = (pod: string, r: ExecResult, code: number, account = false): OliveAdminExit => ({ state: "exit", pod, code, reason: reasonOf(r, code, account) });

const MEMBER = /[ \t\r]*("(?:[^"\\]|\\.)*")[ \t\r]*:[ \t\r]*(?:"(?:[^"\\]|\\.)*"|true|false|0|[1-9][0-9]*)[ \t\r]*([,}])/y;

// jsonParse는 같은 키의 앞 값을 버리고 수를 반올림한 뒤에 돌려주므로 그 전에 글자로 본다. 받는 문서는 중첩 없는 객체 하나이고 값은
// 문자열·불리언·부호 없는 십진 정수뿐이라 이 문법만 통과시킨다. 문자열 안쪽의 유효성과 키 이름의 디코딩은 jsonParse에 맡긴다.
function flatDocument(line: string): boolean {
  const open = /^[ \t\r]*\{/.exec(line);
  if (open === null) return false;
  const keys = new Set<string>();
  let at = open[0].length;
  for (;;) {
    MEMBER.lastIndex = at;
    const member = MEMBER.exec(line);
    if (member === null) return false;
    const key: string = jsonParse(member[1]);
    if (keys.has(key)) return false;
    keys.add(key);
    at = MEMBER.lastIndex;
    if (member[2] === "}") return /^[ \t\r]*$/.test(line.slice(at));
  }
}

// 정해진 칸만 타입 있는 값으로 옮긴다. 자유 문자열 칸이 없어 원문·자격 값이 실릴 자리가 없다.
// JSON 해석 오류의 문구에는 입력 조각이 들어가므로 그대로 던지지 않는다.
export function parseStatus(stdout: string): OliveSupervisorStatus {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  if (Buffer.byteLength(stdout) > OLIVE_ADMIN_MAX_OUTPUT) throw fail();
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (line === "" || line.includes("\n")) throw fail();
  let doc: any;
  try {
    if (!flatDocument(line)) throw fail();
    doc = jsonParse(line);
  } catch {
    throw fail();
  }
  const keys = Object.keys(doc);
  if (keys.length !== STATUS_FIELDS.length || !STATUS_FIELDS.every((k) => Object.hasOwn(doc, k))) throw fail();
  const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) < MAX_COUNT;
  const valid =
    doc.schema === OLIVE_ADMIN_STATUS_SCHEMA &&
    typeof doc.alive === "boolean" &&
    count(doc.queued) &&
    count(doc.running) &&
    (doc.diagnosis === "active" || doc.diagnosis === "paused") &&
    (doc.stop === "none" || doc.stop === "stopping" || doc.stop === "stopped") &&
    Number.isSafeInteger(doc.stopGeneration) &&
    doc.stopGeneration >= 0 &&
    typeof doc.intakeOpen === "boolean";
  if (!valid) throw fail();
  return { alive: doc.alive, queued: doc.queued, running: doc.running, diagnosis: doc.diagnosis, stop: doc.stop, stopGeneration: doc.stopGeneration, intakeOpen: doc.intakeOpen };
}

// 시험 작업 한 줄(olive-test-job/v1). 칸 셋만, ref는 감독이 만든 소문자 UUID만 받는다.
export function parseTestJob(stdout: string): { outcome: "created" | "existing"; ref: string } {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  if (Buffer.byteLength(stdout) > OLIVE_ADMIN_MAX_OUTPUT) throw fail();
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (line === "" || line.includes("\n")) throw fail();
  let doc: any;
  try {
    if (!flatDocument(line)) throw fail();
    doc = jsonParse(line);
  } catch {
    throw fail();
  }
  const keys = Object.keys(doc);
  if (keys.length !== TEST_JOB_FIELDS.length || !TEST_JOB_FIELDS.every((k) => Object.hasOwn(doc, k))) throw fail();
  if (doc.schema !== OLIVE_ADMIN_TEST_JOB_SCHEMA || (doc.outcome !== "created" && doc.outcome !== "existing") || typeof doc.ref !== "string" || !REF.test(doc.ref)) throw fail();
  return { outcome: doc.outcome, ref: doc.ref };
}


const WS = /[ \t\r]*/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/y;
const LITERAL = /true|false|null|0|[1-9][0-9]{0,15}/y;
// holds·release의 깊이. 계정 목록은 계정마다 waits의 객체가 있어 한 단계 더 깊다.
const MAX_DEPTH = 4;
const ACCOUNTS_DEPTH = 5;

// 중첩이 있는 한 줄(holds·release)을 jsonParse 전에 글자로 본다. flatDocument와 같은 까닭이다(같은 키의 앞 값을 버림, 큰 수의 반올림).
// 받는 문법: 객체·배열(깊이 maxDepth까지)·문자열·true·false·null·부호 없는 십진 정수(16자리까지). 같은 객체의 같은 키는 거절한다.
function strictDocument(line: string, maxDepth: number): boolean {
  let at = 0;
  const skip = () => {
    WS.lastIndex = at;
    WS.exec(line);
    at = WS.lastIndex;
  };
  const take = (re: RegExp): string | null => {
    re.lastIndex = at;
    const m = re.exec(line);
    if (m === null) return null;
    at = re.lastIndex;
    return m[0];
  };
  const value = (depth: number): boolean => {
    skip();
    const c = line[at];
    if (c === "{" || c === "[") {
      if (depth >= maxDepth) return false;
      const close = c === "{" ? "}" : "]";
      const keys = new Set<string>();
      at++;
      skip();
      if (line[at] === close) {
        at++;
        return true;
      }
      for (;;) {
        if (c === "{") {
          skip();
          const k = take(STRING);
          if (k === null) return false;
          const key: string = jsonParse(k);
          if (keys.has(key)) return false;
          keys.add(key);
          skip();
          if (line[at] !== ":") return false;
          at++;
        }
        if (!value(depth + 1)) return false;
        skip();
        if (line[at] === ",") {
          at++;
          continue;
        }
        if (line[at] !== close) return false;
        at++;
        return true;
      }
    }
    if (c === '"') return take(STRING) !== null;
    return take(LITERAL) !== null;
  };
  if (!value(0)) return false;
  skip();
  return at === line.length;
}

// 진입점 stdout 한 줄을 글자 검사 뒤 객체로. 꼴이 아니면 원문 없이 던진다.
function strictLine(stdout: string, maxDepth: number = MAX_DEPTH): any {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  if (Buffer.byteLength(stdout) > OLIVE_ADMIN_MAX_OUTPUT) throw fail();
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (line === "" || line.includes("\n")) throw fail();
  let doc: any;
  try {
    if (!strictDocument(line, maxDepth)) throw fail();
    doc = jsonParse(line);
  } catch {
    throw fail();
  }
  if (typeof doc !== "object" || doc === null || isArray(doc)) throw fail();
  return doc;
}

const exactKeys = (doc: any, keys: readonly string[]) => typeof doc === "object" && doc !== null && !isArray(doc) && Object.keys(doc).length === keys.length && keys.every((k) => Object.hasOwn(doc, k));
const isInt = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
const isRunKind = (v: unknown): v is "worker" | "session" => v === "worker" || v === "session";

const HOLD_RUN_KEYS_V1 = ["runId", "kind", "state", "executorId", "runGeneration", "accepted", "finalizeSent", "closableAt", "stopReceiptId", "next"] as const;
const HOLD_RUN_KEYS_V2 = ["runId", "kind", "state", "executorId", "runGeneration", "accepted", "finalizeSent", "closableAt", "checkingSince", "stopReceiptId", "next"] as const;

// 자리 목록 한 줄(olive-holds/v2, 옛 판 v1도). 칸·꼴은 olive protocol.ts holdsOf와 같다. 정해진 칸만 타입 있는 값으로 옮긴다.
// 판마다 실행 줄의 칸을 정확히 대조한다: v1 줄에 checkingSince가 있거나 v2 줄에 없으면 꼴 틀림이다.
export function parseHolds(stdout: string): OliveHolds {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  const doc = strictLine(stdout);
  if (!exactKeys(doc, ["schema", "slotFree", "runs", "slotHolds", "truncated"]) || !(doc.schema === OLIVE_ADMIN_HOLDS_SCHEMA || doc.schema === OLIVE_ADMIN_HOLDS_SCHEMA_V1)) throw fail();
  const v2 = doc.schema === OLIVE_ADMIN_HOLDS_SCHEMA;
  if (typeof doc.slotFree !== "boolean" || typeof doc.truncated !== "boolean" || !isArray(doc.runs) || !isArray(doc.slotHolds)) throw fail();
  const runs: OliveHoldRun[] = doc.runs.map((run: any) => {
    if (!exactKeys(run, v2 ? HOLD_RUN_KEYS_V2 : HOLD_RUN_KEYS_V1)) throw fail();
    if (v2 && !(run.checkingSince === null || isInt(run.checkingSince, 1))) throw fail();
    if (typeof run.runId !== "string" || !REF.test(run.runId) || !isRunKind(run.kind) || !oneOf(run.state, RUN_STATES)) throw fail();
    if (typeof run.executorId !== "string" || !EXECUTOR_REF.test(run.executorId) || !isInt(run.runGeneration, 0)) throw fail();
    if (typeof run.accepted !== "boolean" || typeof run.finalizeSent !== "boolean" || !(run.closableAt === null || isInt(run.closableAt, 1))) throw fail();
    if (!(run.stopReceiptId === null || (typeof run.stopReceiptId === "string" && REF.test(run.stopReceiptId))) || !oneOf(run.next, HOLD_ACTIONS)) throw fail();
    return { runId: run.runId, kind: run.kind, state: run.state, executorId: run.executorId, runGeneration: run.runGeneration, accepted: run.accepted, finalizeSent: run.finalizeSent, closableAt: run.closableAt, checkingSince: v2 ? run.checkingSince : null, stopReceiptId: run.stopReceiptId, next: run.next };
  });
  const slotHolds: OliveHoldObservation[] = doc.slotHolds.map((hold: any) => {
    if (!exactKeys(hold, ["observation", "executorId", "runId", "kind", "runGeneration", "why", "heldAt", "next"])) throw fail();
    if (!isInt(hold.observation, 0) || typeof hold.executorId !== "string" || !EXECUTOR_REF.test(hold.executorId) || typeof hold.runId !== "string" || !REF.test(hold.runId)) throw fail();
    if (!isRunKind(hold.kind) || !isInt(hold.runGeneration, 0) || typeof hold.why !== "string" || !/^[a-z_]{1,32}$/.test(hold.why) || !isInt(hold.heldAt, 0) || hold.next !== "release_hold") throw fail();
    return { observation: hold.observation, executorId: hold.executorId, runId: hold.runId, kind: hold.kind, runGeneration: hold.runGeneration, why: hold.why, heldAt: hold.heldAt };
  });
  return { slotFree: doc.slotFree, runs, slotHolds, truncated: doc.truncated };
}

// 실행 목록 한 줄(olive-runs/v1). 칸·꼴은 olive protocol.ts runsOf와 같다. 까닭은 끝난 줄에만, 끝난 줄에는 반드시 있다.
export function parseRuns(stdout: string): OliveRuns {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  const doc = strictLine(stdout);
  if (!exactKeys(doc, ["schema", "runs", "truncated"]) || doc.schema !== OLIVE_ADMIN_RUNS_SCHEMA || typeof doc.truncated !== "boolean" || !isArray(doc.runs)) throw fail();
  const runs: OliveRunLine[] = doc.runs.map((run: any) => {
    if (!exactKeys(run, ["runId", "role", "executorId", "state", "changedAt", "reason"])) throw fail();
    if (typeof run.runId !== "string" || !REF.test(run.runId) || !oneOf(run.role, RUN_ROLES) || typeof run.executorId !== "string" || !EXECUTOR_REF.test(run.executorId)) throw fail();
    if (!oneOf(run.state, RUN_STATES) || !isInt(run.changedAt, 1) || !(run.reason === null || oneOf(run.reason, RUN_ENDS))) throw fail();
    if (oneOf(run.state, ENDED_STATES) !== (run.reason !== null)) throw fail();
    return { runId: run.runId, role: run.role, executorId: run.executorId, state: run.state, changedAt: run.changedAt, reason: run.reason };
  });
  return { runs, truncated: doc.truncated };
}

// 자리 풀기 한 줄(olive-release/v1). 칸 다섯, slotFree만 null을 받는다.
export function parseRelease(stdout: string): OliveReleaseAnswer {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  const doc = strictLine(stdout);
  if (!exactKeys(doc, ["schema", "outcome", "runId", "released", "slotFree"]) || doc.schema !== OLIVE_ADMIN_RELEASE_SCHEMA) throw fail();
  if (!oneOf(doc.outcome, ["closed", "abandoned", "hold_released", "waived"] as const) || typeof doc.runId !== "string" || !REF.test(doc.runId) || typeof doc.released !== "boolean") throw fail();
  if (!(doc.slotFree === null || typeof doc.slotFree === "boolean")) throw fail();
  return { outcome: doc.outcome, runId: doc.runId, released: doc.released, slotFree: doc.slotFree };
}

// 받은 답이 보낸 요청의 것인지(olive client.ts matches와 같은 대조). 다르면 적혔는지 모른다.
function answersCall(call: OliveReleaseCall, answer: OliveReleaseAnswer): boolean {
  const expected = RELEASE_EXPECTED[call.command];
  if (answer.runId !== call.runId || answer.outcome !== expected.outcome || answer.released !== expected.released) return false;
  // 포기한 실행은 failed_stopped로 자리를 쥐므로 같은 처리에서 읽은 자리는 false이거나 모름이다.
  return call.command !== "abandon-result" || answer.slotFree !== true;
}

const decimal = (v: unknown, min: number): string => {
  if (!isInt(v, min)) throw new Error("자리 풀기 값이 정해진 꼴이 아니다");
  return String(v);
};

// 자리 풀기 쓰기의 진입점 인자(명령 이름 + RELEASE_FIELDS 차례의 값). 받은 객체를 펼치지 않고 칸마다 꼴을 본다.
// 꼴이 아니면 값을 되찍지 않고 던진다. 장부·감독이 다시 보지만 argv는 이 파일이 만들므로 여기서도 막는다.
function releaseArgs(call: unknown): string[] {
  const fail = () => new Error("자리 풀기 값이 정해진 꼴이 아니다");
  if (typeof call !== "object" || call === null) throw fail();
  const c = call as Record<string, unknown>;
  const command = Object.hasOwn(c, "command") ? c.command : undefined;
  if (typeof command !== "string" || !Object.hasOwn(RELEASE_FIELDS, command)) throw fail();
  const field = (name: string) => (Object.hasOwn(c, name) ? c[name] : undefined);
  const text = (name: string, ok: (v: string) => boolean): string => {
    const v = field(name);
    if (typeof v !== "string" || !ok(v)) throw fail();
    return v;
  };
  const values: Record<string, string> = {};
  for (const name of RELEASE_FIELDS[command as ReleaseCommand]) {
    if (name === "runId" || name === "stopReceiptId") values[name] = text(name, (v) => REF.test(v));
    else if (name === "fromState") values[name] = text(name, (v) => (RUN_STATES as readonly string[]).includes(v));
    else if (name === "reason") values[name] = text(name, (v) => (ABANDON_REASONS as readonly string[]).includes(v));
    else if (name === "checkedBy") values[name] = text(name, (v) => (WAIVER_CHECKS as readonly string[]).includes(v));
    else if (name === "podName") values[name] = text(name, isName);
    else if (name === "executorId") values[name] = text(name, (v) => EXECUTOR_REF.test(v));
    else if (name === "podStartedAt") values[name] = decimal(field(name), 1);
    else values[name] = decimal(field(name), 0);
  }
  const names = RELEASE_FIELDS[command as ReleaseCommand];
  const body: Record<string, string> = { command };
  for (const name of names) body[name] = values[name] as string;
  if (Buffer.byteLength(jsonStringify(body)) + 1 > REQUEST_MAX_BYTES) throw fail();
  return [command, ...names.map((name) => values[name] as string)];
}

const isTime = (v: unknown): v is number => isInt(v, 1) && v <= MAX_TIME;
const isTimeOrNull = (v: unknown): v is number | null => v === null || isTime(v);
const nullOr = <T extends string>(v: unknown, list: readonly T[]): v is T | null => v === null || oneOf(v, list);
const isAccountName = (v: unknown): v is string => typeof v === "string" && fullMatch(OLIVE_ACCOUNT_NAME, v);
const isAccountRef = (doc: any): doc is OliveAccountRef => isAccountName(doc.account) && oneOf(doc.method, ACCOUNT_METHODS);

const ACCOUNT_ROW_KEYS = ["account", "method", "registered", "enabled", "state", "cause", "seenAt", "recheckAt", "lastSuccessAt", "waits"] as const;
const ACCOUNT_ROW_KEYS_EXPIRY = [...ACCOUNT_ROW_KEYS, "tokenExpiry"] as const;
const isTokenExpiry = (v: any): v is OliveTokenExpiry | null => v === null || (exactKeys(v, ["kind"]) && v.kind === "unknown") || (exactKeys(v, ["kind", "at"]) && v.kind === "known" && isTime(v.at));

const ACCOUNTS_KEYS_V2 = ["schema", "at", "source", "creditsEnabled", "accounts", "seats", "omitted"] as const;
const ACCOUNTS_KEYS_V1 = [...ACCOUNTS_KEYS_V2, "switching"] as const;
const ACCOUNT_SEAT_KEYS_V1 = ["seat", "next", "idle", "manual", "pick"] as const;
const ACCOUNT_SEAT_KEYS_V2 = [...ACCOUNT_SEAT_KEYS_V1, "switching"] as const;

// 계정 목록 한 줄(olive-accounts/v2, 옛 판 v1도). 칸·꼴은 olive protocol.ts accountsOf와 같다. 정해진 칸만 타입 있는 값으로 옮긴다.
// switching은 v1이면 맨 위에만, v2면 역할 줄마다 있다. 다른 판의 자리에 있으면 꼴 틀림이다. v1의 값은 모든 역할에 옮긴다.
// tokenExpiry는 v2의 계정 줄에만 있고, 만료일을 알려 주지 않는 감독의 답이면 모든 줄에 없다. 일부 줄에만 있으면 꼴 틀림이다.
export function parseAccounts(stdout: string): OliveAccounts {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  const doc = strictLine(stdout, ACCOUNTS_DEPTH);
  const v2 = doc.schema === OLIVE_ADMIN_ACCOUNTS_SCHEMA;
  if ((!v2 && doc.schema !== OLIVE_ADMIN_ACCOUNTS_SCHEMA_V1) || !exactKeys(doc, v2 ? ACCOUNTS_KEYS_V2 : ACCOUNTS_KEYS_V1)) throw fail();
  if (!isTime(doc.at) || !oneOf(doc.source, ["fixed", "file"] as const) || !(v2 || typeof doc.switching === "boolean") || typeof doc.creditsEnabled !== "boolean") throw fail();
  if (!isInt(doc.omitted, 0) || !isArray(doc.accounts) || !isArray(doc.seats)) throw fail();
  const withExpiry = v2 && doc.accounts.some((row: any) => typeof row === "object" && row !== null && Object.hasOwn(row, "tokenExpiry"));
  const accounts: OliveAccountRow[] = doc.accounts.map((row: any) => {
    if (!exactKeys(row, withExpiry ? ACCOUNT_ROW_KEYS_EXPIRY : ACCOUNT_ROW_KEYS) || !isAccountRef(row)) throw fail();
    const { tokenExpiry } = row as any;
    if (withExpiry && !isTokenExpiry(tokenExpiry)) throw fail();
    const { registered, enabled, state, cause, seenAt, recheckAt, lastSuccessAt, waits } = row as any;
    if (typeof registered !== "boolean" || typeof enabled !== "boolean" || !oneOf(state, ACCOUNT_STATES) || !nullOr(cause, ACCOUNT_CAUSES)) throw fail();
    if (!isTimeOrNull(seenAt) || !isTimeOrNull(recheckAt) || !isTimeOrNull(lastSuccessAt) || !isArray(waits)) throw fail();
    return {
      account: row.account,
      method: row.method,
      registered,
      enabled,
      state,
      cause,
      seenAt,
      recheckAt,
      lastSuccessAt,
      waits: waits.map((wait: any) => {
        if (!exactKeys(wait, ["seat", "cause", "since"]) || !oneOf(wait.seat, ACCOUNT_SEATS) || !oneOf(wait.cause, ACCOUNT_WAIT_CAUSES) || !isTime(wait.since)) throw fail();
        return { seat: wait.seat, cause: wait.cause, since: wait.since };
      }),
      ...(withExpiry ? { tokenExpiry } : {}),
    };
  });
  const seats: OliveAccountSeatRow[] = doc.seats.map((row: any) => {
    if (!exactKeys(row, v2 ? ACCOUNT_SEAT_KEYS_V2 : ACCOUNT_SEAT_KEYS_V1) || !oneOf(row.seat, ACCOUNT_SEATS) || !nullOr(row.idle, ACCOUNT_IDLE) || !oneOf(row.manual, ACCOUNT_MANUAL)) throw fail();
    const { next, pick } = row;
    const switching = v2 ? row.switching : doc.switching;
    if (typeof switching !== "boolean") throw fail();
    if ((next === null) !== (row.idle !== null)) throw fail();
    if (next !== null && !(exactKeys(next, ["account", "method"]) && isAccountRef(next))) throw fail();
    if (pick !== null && !(exactKeys(pick, ["account", "method", "pickedAt", "until"]) && isTime(pick.pickedAt) && isTime(pick.until) && pick.until > pick.pickedAt && isAccountRef(pick))) throw fail();
    return {
      seat: row.seat,
      next: next === null ? null : { account: next.account, method: next.method },
      idle: row.idle,
      manual: row.manual,
      pick: pick === null ? null : { account: pick.account, method: pick.method, pickedAt: pick.pickedAt, until: pick.until },
      switching,
    };
  });
  return { at: doc.at, source: doc.source, switching: v2 ? null : doc.switching, creditsEnabled: doc.creditsEnabled, accounts, seats, omitted: doc.omitted };
}

// 계정 쓰기 한 줄(olive-account-action/v1).
export function parseAccountAction(stdout: string): OliveAccountAnswer {
  const fail = () => new Error("감독 관리 진입점 출력이 정해진 꼴이 아니다");
  const doc = strictLine(stdout);
  if (!exactKeys(doc, ["schema", "outcome", "account", "method", "seat", "until", "effect", "switching"]) || doc.schema !== OLIVE_ADMIN_ACCOUNT_ACTION_SCHEMA) throw fail();
  const { outcome, account, method, seat, until, effect, switching } = doc;
  if (!oneOf(outcome, Object.values(ACCOUNT_OUTCOMES).flat()) || !(account === null || isAccountName(account)) || !nullOr(method, ACCOUNT_METHODS) || !nullOr(seat, ACCOUNT_SEATS)) throw fail();
  if (!isTimeOrNull(until) || !nullOr(effect, ["used", "blocked"] as const) || typeof switching !== "boolean") throw fail();
  if ((outcome === "picked") !== (until !== null) || (until === null) !== (effect === null)) throw fail();
  return { outcome, account, method, seat, until, effect, switching };
}

// 계정 명령의 진입점 인자(명령 이름 + ACCOUNT_FIELDS 차례의 값). releaseArgs와 같은 까닭으로 여기서도 꼴을 보고, 값은 되찍지 않는다.
function accountArgs(call: unknown): string[] {
  const fail = () => new Error("계정 명령의 값이 정해진 꼴이 아니다");
  if (typeof call !== "object" || call === null) throw fail();
  const c = call as Record<string, unknown>;
  const command = Object.hasOwn(c, "command") ? c.command : undefined;
  if (typeof command !== "string" || !Object.hasOwn(ACCOUNT_FIELDS, command)) throw fail();
  const values = ACCOUNT_FIELDS[command as OliveAccountCall["command"]].map((name) => {
    const v = Object.hasOwn(c, name) ? c[name] : undefined;
    if (name === "minutes") {
      if (!isInt(v, 1) || v > OLIVE_PICK_MAX_MINUTES) throw fail();
      return String(v);
    }
    const fits = name === "account" ? isAccountName(v) : name === "seat" ? oneOf(v, ACCOUNT_SEATS) : oneOf(v, ACCOUNT_METHODS) && (command !== "account-unlock" || v === "subscription");
    if (!fits) throw fail();
    return v as string;
  });
  return [command, ...values];
}

// 받은 답을 보낸 요청과 대조해 결과로 옮긴다(olive client.ts matchesAccount의 대조에 기다림 풀기의 방식을 더했다). 꼴이 다르거나 맞지 않으면 null이다.
function accountAnswer(call: OliveAccountCall, pod: string, stdout: string): OliveAccountOutcome | null {
  try {
    if (call.command === "accounts" || call.command === "account-status") {
      const accounts = parseAccounts(stdout);
      return call.command === "accounts" || accounts.accounts.every((row) => row.account === call.account) ? { state: "listed", pod, accounts } : null;
    }
    const answer = parseAccountAction(stdout);
    const asked = call as Record<string, unknown>;
    const same = (["account", "method", "seat"] as const).every((name) => !Object.hasOwn(asked, name) || asked[name] === answer[name]);
    // 기다림 풀기의 요청에는 방식 칸이 없고 감독은 구독의 기다림만 푼다. 다른 방식의 답은 이 요청의 답이 아니다.
    if (call.command === "account-resume" && answer.method !== "subscription") return null;
    return same && oneOf(answer.outcome, ACCOUNT_OUTCOMES[call.command]) ? { state: "written", pod, answer } : null;
  } catch {
    return null;
  }
}

const K8S_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

// 작업자 실행기 대상 하나(대상 목록의 kind executor 줄). 명령이 넘긴 id 밖의 ns·Deployment로 갈 자리가 없다.
function workerOwner(targetId: unknown): Owner & { labels: Record<string, string> } {
  const t = typeof targetId === "string" ? oliveTargets().find((x) => x.kind === "executor" && x.id === targetId) : undefined;
  if (t === undefined) throw new Error("작업자 실행기 대상이 아니다");
  // 차트의 olive.labels(templates/_helpers.tpl)와 같은 셋. 라벨은 신원의 근거가 아니고 소유 사슬이 가른다.
  return { ns: t.namespace, deployment: t.deployment, who: "작업자", labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "executor", "homelab.ukyi.app/olive-target": t.id } };
}

function isWorkerPod(p: any, bareItems: boolean, at: Owner & { labels: Record<string, string> }): boolean {
  const labels = p?.metadata?.labels;
  const containers = p?.spec?.containers;
  return (
    (p?.kind === "Pod" || (bareItems && p?.kind === undefined)) &&
    versionFits(p, "v1") &&
    isName(p?.metadata?.name) &&
    isUid(p?.metadata?.uid) &&
    p?.metadata?.namespace === at.ns &&
    typeof p?.metadata?.creationTimestamp === "string" &&
    K8S_TIME.test(p.metadata.creationTimestamp) &&
    entries(at.labels).every(([k, v]) => labels?.[k] === v) &&
    isArray(containers) &&
    containers.some((c: any) => c?.name === OLIVE_WORKER_CONTAINER)
  );
}

// 작업자 실행기 파드 하나와 그 creationTimestamp. 쓰기는 없다. 읽지 못하면 던지고 시간 초과는 ExecTimeout이다.
// 함정: creationTimestamp는 API 객체가 생긴 시각이라 실행기가 뜬 시각보다 늦지 않다. 준비 시각(Ready)처럼 실행기가 이미 돌던 뒤의
// 시각을 넘기면 장부가 너무 일찍 닫을 수 있다(olive ledger.md "관리자 닫기를 부르는 쪽").
function findWorkerPod(exec: Exec, targetId: unknown): OliveWorkerPod {
  const at = workerOwner(targetId);
  const selector = entries(at.labels).map(([k, v]) => `${k}=${v}`).join(",");
  const r = exec(kubectlArgv(["-n", at.ns, "get", "pods", "-l", selector, "-o", "json"]));
  if (timedOut(r)) throw new ExecTimeout("작업자 파드 찾기: 시간 초과(결과 미상)");
  if (r.code !== 0) throw new Error(`작업자 파드를 읽지 못했다(${failure(r)})`);
  let doc: any;
  try {
    doc = jsonParse(r.stdout);
  } catch {
    throw new Error("작업자 파드를 읽지 못했다(응답이 JSON이 아니다)");
  }
  if ((doc?.kind !== "List" && doc?.kind !== "PodList") || !versionFits(doc, "v1") || !isArray(doc?.items)) throw new Error("작업자 파드를 읽지 못했다(파드 목록 응답이 아니다)");
  if (present(doc?.metadata?.continue) && doc.metadata.continue !== "") throw new Error("작업자 파드를 읽지 못했다(남은 페이지가 있는 부분 목록이다)");
  if (!doc.items.every((p: any) => isWorkerPod(p, doc.kind === "PodList", at))) throw new Error("작업자 파드를 읽지 못했다(작업자 파드 모양이 아닌 항목이 있다)");
  const items: any[] = doc.items;
  if (items.length === 0) return { state: "absent", pods: 0 };
  if (!ownedBy(exec, items, at)) return { state: "not-owned", pods: items.length };
  const active = items.filter((p) => !finished(p));
  if (active.length === 0) return { state: "not-ready", pods: items.length };
  if (active.length > 1) return { state: "multiple", pods: active.length };
  const pod = active[0];
  if (present(pod.metadata.deletionTimestamp)) return { state: "terminating", pods: 1 };
  if (pod.status?.phase !== "Running" || !isReady(pod)) return { state: "not-ready", pods: items.length };
  const created = Date.parse(pod.metadata.creationTimestamp);
  if (!Number.isSafeInteger(created) || created <= 0) throw new Error("작업자 파드를 읽지 못했다(creationTimestamp 형식이 아니다)");
  return { state: "ready", name: pod.metadata.name, uid: pod.metadata.uid, createdAt: Math.floor(created / 1000) * 1000 };
}

function targetWith(readExec: Exec, args: string[]): OliveSupervisorTarget {
  const found = findPod(readExec);
  return found.state === "ready" ? { ...found, argv: adminArgv(found.pod, args) } : found;
}
const targetOf = (readExec: Exec, action: OliveAdminAction, job: unknown) => targetWith(readExec, entryArgs(action, job));

// 조회만 쓴다. 기다림 간격(KubeOpts.pollMs)을 쓰는 호출이 없어 기본값으로 만든다.
function pinnedRead(readAt: Exec): OlivePinnedRead {
  const node = nodeRead(readAt);
  return { k8s: kubeRead(readAt), olive: oliveRead(readAt), node };
}

export function oliveAdminRead(readExec: Exec): OliveAdminRead {
  return {
    target: (action: OliveAdminAction, job?: OliveTestJob) => targetOf(readExec, action, job),
    accountTarget: (call: OliveAccountCall) => targetWith(readExec, accountArgs(call)),
    workerPod: (targetId: string) => findWorkerPod(readExec, targetId),
    pin() {
      const context = currentContext(readExec);
      if (context === null) return null;
      const readAt = pinned(readExec, context);
      return { context, admin: oliveAdminRead(readAt), read: pinnedRead(readAt) };
    },
  };
}

// alive: 끝난 apply의 쓰기 문맥이면 던진다. target은 읽기 exec만 쓰고 run도 파드 조회 뒤에야 쓰기 exec의 막기에 닿으므로 두 입구에서 먼저 본다.
export function oliveAdminWrite(exec: Exec, readExec: Exec, alive: () => void): OliveAdminWrite {
  // 감독 쪽은 읽기다. 파드 찾기의 시간 초과와 실행의 시간 초과·꼴이 다른 출력은 모름(unknown), 원격 코드가 확인되지 않은 kubectl 실패는 failed다.
  const readList = <T>(action: "holds" | "runs", parse: (stdout: string) => T): { state: "reported"; pod: string; value: T } | Exclude<OliveHoldsOutcome, { state: "reported" }> => {
    alive();
    const args = entryArgs(action, undefined);
    let target: ReturnType<typeof findPod>;
    try {
      target = findPod(readExec);
    } catch (e) {
      if (e instanceof ExecTimeout) return { state: "unknown", pod: null };
      throw e;
    }
    if (target.state !== "ready") return { state: "no-target", target };
    // 함정: kubectl exec에는 UID 조건이 없어 대조와 실행 사이에 같은 이름의 파드로 바뀌는 경쟁은 남는다.
    const r = exec(adminArgv(target.pod, args), { timeoutMs: EXEC_TIMEOUT_MS });
    if (timedOut(r)) return { state: "unknown", pod: target.pod };
    const code = remoteCode(r);
    if (code !== null) return exitOf(target.pod, r, code);
    if (r.code !== 0) return { state: "failed", pod: target.pod, kind: "kubectl" };
    try {
      return { state: "reported", pod: target.pod, value: parse(r.stdout) };
    } catch {
      return { state: "unknown", pod: target.pod };
    }
  };
  return {
    // 쓰기 exec와 읽기 exec에 같은 문맥을 붙인다. 감독 파드 찾기·exec와 작업자 파드·소유 객체 읽기가 한 클러스터로 간다.
    pin() {
      alive();
      const context = currentContext(readExec);
      if (context === null) return null;
      const readAt = pinned(readExec, context);
      const writeAt = pinned(exec, context);
      const read = pinnedRead(readAt);
      return { context, admin: oliveAdminWrite(writeAt, readAt, alive), read, write: { olive: oliveWrite(writeAt, readAt) }, bot: { frontStop: () => (alive(), botWrite(writeAt, read.k8s).frontStop()), frontStopSet: (action) => (alive(), botWrite(writeAt, read.k8s).frontStopSet(action)) } };
    },
    target(action: OliveAdminAction, job?: OliveTestJob) {
      alive();
      return targetOf(readExec, action, job);
    },
    accountTarget(call: OliveAccountCall) {
      alive();
      return targetWith(readExec, accountArgs(call));
    },
    workerPod(targetId: string) {
      alive();
      return findWorkerPod(readExec, targetId);
    },
    run(action): OliveAdminOutcome {
      alive();
      if (wordsOf(action) !== ACTION_WORDS.status) throw new Error("감독 관리 동작 run은 status만");
      const args = entryArgs(action, undefined);
      let target: ReturnType<typeof findPod>;
      try {
        target = findPod(readExec);
      } catch (e) {
        if (e instanceof ExecTimeout) return { state: "unknown", pod: null };
        throw e;
      }
      if (target.state !== "ready") return { state: "no-target", target };
      // 함정: kubectl exec에는 UID 조건이 없어 대조와 실행 사이에 같은 이름의 파드로 바뀌는 경쟁은 남는다.
      const r = exec(adminArgv(target.pod, args), { timeoutMs: EXEC_TIMEOUT_MS });
      if (timedOut(r)) return { state: "unknown", pod: target.pod };
      const code = remoteCode(r);
      if (code !== null) return exitOf(target.pod, r, code);
      if (r.code !== 0) return { state: "failed", pod: target.pod, kind: "kubectl" };
      try {
        return { state: "reported", pod: target.pod, status: parseStatus(r.stdout) };
      } catch {
        return { state: "failed", pod: target.pod, kind: "reply" };
      }
    },
    // 실행 전 실패(파드 목록·소유 사슬을 읽지 못함, 그 시간 초과)는 던진다: 아무것도 보내지 않았다.
    // 실행 뒤 결과를 확인하지 못하면 unknown이다: 감독이 장부에 적었을 수 있다.
    testJob(job: OliveTestJob): OliveTestJobOutcome {
      alive();
      const args = entryArgs("test-job", job);
      const target = findPod(readExec);
      if (target.state !== "ready") return { state: "no-target", target };
      // 함정: kubectl exec에는 UID 조건이 없어 대조와 실행 사이에 같은 이름의 파드로 바뀌는 경쟁은 남는다.
      const r = exec(adminArgv(target.pod, args), { timeoutMs: EXEC_TIMEOUT_MS });
      if (timedOut(r)) return { state: "unknown", pod: target.pod };
      const code = remoteCode(r);
      if (code !== null) return exitOf(target.pod, r, code);
      if (r.code !== 0) return { state: "unknown", pod: target.pod };
      try {
        return { state: "accepted", pod: target.pod, ...parseTestJob(r.stdout) };
      } catch {
        return { state: "unknown", pod: target.pod };
      }
    },
    holds(): OliveHoldsOutcome {
      const r = readList("holds", parseHolds);
      return r.state === "reported" ? { state: r.state, pod: r.pod, holds: r.value } : r;
    },
    runs(): OliveRunsOutcome {
      const r = readList("runs", parseRuns);
      return r.state === "reported" ? { state: r.state, pod: r.pod, runs: r.value } : r;
    },
    // 실행 전 실패(값의 꼴, 파드 목록·소유 사슬을 읽지 못함, 그 시간 초과)는 던진다: 아무것도 보내지 않았다.
    // 실행 뒤 결과를 확인하지 못하면(시간 초과, 원격 코드가 확인되지 않은 실패, 꼴이 다르거나 요청과 맞지 않는 답) unknown이다: 적혔을 수 있다.
    release(call: OliveReleaseCall): OliveReleaseOutcome {
      alive();
      const args = releaseArgs(call);
      const target = findPod(readExec);
      if (target.state !== "ready") return { state: "no-target", target };
      // 함정: kubectl exec에는 UID 조건이 없어 대조와 실행 사이에 같은 이름의 파드로 바뀌는 경쟁은 남는다.
      const r = exec(adminArgv(target.pod, args), { timeoutMs: EXEC_TIMEOUT_MS });
      if (timedOut(r)) return { state: "unknown", pod: target.pod };
      const code = remoteCode(r);
      if (code !== null) return exitOf(target.pod, r, code);
      if (r.code !== 0) return { state: "unknown", pod: target.pod };
      try {
        const answer = parseRelease(r.stdout);
        return answersCall(call, answer) ? { state: "released", pod: target.pod, answer } : { state: "unknown", pod: target.pod };
      } catch {
        return { state: "unknown", pod: target.pod };
      }
    },
    // 던지는 경우와 unknown의 뜻은 release와 같다. 보기의 unknown은 읽지 못한 것이다.
    account(call: OliveAccountCall): OliveAccountOutcome {
      alive();
      const args = accountArgs(call);
      const target = findPod(readExec);
      if (target.state !== "ready") return { state: "no-target", target };
      // 함정: kubectl exec에는 UID 조건이 없어 대조와 실행 사이에 같은 이름의 파드로 바뀌는 경쟁은 남는다.
      const r = exec(adminArgv(target.pod, args), { timeoutMs: EXEC_TIMEOUT_MS });
      if (timedOut(r)) return { state: "unknown", pod: target.pod };
      const code = remoteCode(r);
      if (code !== null) return exitOf(target.pod, r, code, true);
      const answered = r.code === 0 ? accountAnswer(call, target.pod, r.stdout) : null;
      return answered ?? { state: "unknown", pod: target.pod };
    },
  };
}
