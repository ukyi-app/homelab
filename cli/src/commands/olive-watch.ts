// homelab olive watch: 올리브 작업의 단계와 막힘을 되풀이해 읽어 보인다(D-37·D-243). 감독 관리 통로의 읽기 셋(status, holds, runs)만 부른다.
// 입력을 보내지 않고, 세션 파드와 hc에 가지 않고, 없는 감독을 띄우지 않는다. exec는 쓰기로 판정되므로 --apply에서만 읽는다.
// 함정: holds에는 자리를 쥔 실행만 있다. 줄이 사라진 까닭은 runs의 끝난 줄에 있을 때만 말하고, 없으면 끝났다고 쓰지 않는다(최근 것만 실리고 잘릴 수 있다).
// runs를 모르는 옛 감독이면 진입점이 64로 끝난다. 실패가 아니라 status와 holds만으로 보인다.
// 읽는 동안의 줄은 진행 줄(stderr)로 나간다. stdout은 끝날 때의 결과 하나다.
import { defineCommand, type OliveAdminWrite, type OliveHoldObservation, type OliveHoldRun, type OliveHolds, type OliveHoldsOutcome, type OliveAdminOutcome, type OliveRunEnd, type OliveRunLine, type OliveRuns, type OliveRunsOutcome, type OliveSupervisorMissing, type OliveSupervisorStatus, type ReadCtx, type Step, type WriteCtx } from "../core/command";
import { OLIVE_HOLD_WORD, OLIVE_STATE_WORD, oliveShortId, oliveTime, oliveWorkerTarget, shellWord, supervisorTarget } from "../core/names";
import type { Result, Status } from "../core/result";

const EVERY_MS = 10_000;
// 끝난 실행을 --verbose 없이 한 번에 보이는 수. 지켜보던 실행이 끝난 줄은 세지 않고 늘 보인다.
const ENDED_SHOWN = 3;
const EVERY = `${EVERY_MS / 1000}초`;
const RELEASE = "homelab olive release --apply";
const AGAIN = "다시 보기: homelab olive watch --apply";
const clock = (at: number) => oliveTime(at).slice(11, 19);

type Outcome = { status: Status; label: string; headline: string; lines: string[]; next?: string | null };
// 한 번 읽은 것. rows의 열쇠는 실행 ID나 관측 번호이고, who는 줄이 사라졌을 때 부를 이름이다.
type Row = { who: string; text: string };
// ended의 열쇠는 rows와 같고, 새로 끝난 것부터다. null이면 실행 목록을 모르는 옛 감독이다. holdsCut·runsCut은 그 답이 잘렸다는 뜻이다.
type Shot = { pod: string; head: string; rows: Map<string, Row>; ended: Map<string, Row> | null; holdsCut: boolean; runsCut: boolean };

// told는 이미 다룬 끝난 실행(보였거나 더 있다고 셌다), lost는 까닭 모름으로 빠졌다고 보인 줄이다. 열쇠는 Shot과 같다.
type Seen = { told: Set<string>; lost: Set<string> };

const MISSING: Record<OliveSupervisorMissing["state"], { status: Status; label: string; why: string; next: string | null }> = {
  absent: { status: "same", label: "볼 것 없음", why: "볼 것 없음. 조회된 감독 파드 없음", next: null },
  "not-owned": { status: "failed", label: "감독 확인 실패", why: "감독 Deployment의 파드로 확인되지 않아 읽지 않았다", next: "homelab olive status로 감독 파드를 확인한다" },
  "not-ready": { status: "waiting", label: "감독 대기", why: "감독이 준비되지 않았다", next: `잠시 뒤 ${AGAIN}` },
  terminating: { status: "waiting", label: "감독 대기", why: "감독이 내려가는 중이다", next: `잠시 뒤 ${AGAIN}` },
  multiple: { status: "waiting", label: "감독 대기", why: "감독 파드가 여럿이라 고르지 않았다", next: `잠시 뒤 ${AGAIN}` },
};
const STOP_WORD: Record<OliveSupervisorStatus["stop"], string> = { none: "정지 없음", stopping: "정지하는 중", stopped: "정지됨" };

function missing(t: OliveSupervisorMissing): Outcome {
  const m = MISSING[t.state];
  return { status: m.status, label: m.label, headline: `올리브 보기: ${m.why}`, lines: [], next: m.next };
}
const failed = (label: string, why: string, next: string): Outcome => ({ status: "failed", label, headline: `올리브 보기: ${why}`, lines: [], next });
const UNREAD = failed("읽지 못함", "읽지 못했다. 감독 파드를 읽지 못했거나 감독 관리 진입점이 실패했다", "kubectl 접속을 확인한 뒤 다시: homelab olive watch --apply");
const SWAPPED = failed("읽지 못함", "읽지 못했다. 두 번 읽는 사이에 감독 파드가 바뀌었다(교체 중)", `잠시 뒤 ${AGAIN}`);

// 읽지 못한 답을 끝 상태로 옮긴다. 진입점의 종료 코드는 다른 olive 명령과 같게 읽는다(3은 복원 전이라 대기, 64는 판 어긋남이라 실패).
function unread(r: Exclude<OliveAdminOutcome | OliveHoldsOutcome | OliveRunsOutcome, { state: "reported" }>): Outcome {
  if (r.state === "no-target") return missing(r.target);
  if (r.state === "failed") return UNREAD;
  if (r.state === "unknown") return failed("읽지 못함", "읽지 못했다. 감독의 답을 확인하지 못했다(시간 초과이거나 답의 꼴이 다르다)", "homelab olive status --apply로 감독을 확인한다");
  if (r.code === 3) return { status: "waiting", label: "감독 복원 전", headline: `올리브 보기: 감독이 복원을 마치지 않아 아직 모른다(${r.reason?.word ?? "종료 코드 3"})`, lines: [], next: `감독이 복원을 마친 뒤 ${AGAIN}` };
  if (r.code === 64) return failed("판 어긋남", "읽지 못했다. 감독 진입점이 요청을 받지 않았다(종료 코드 64, CLI와 감독 이미지의 판이 다를 수 있다)", "감독 이미지가 자리 목록을 아는 판인지 확인한다");
  return failed("읽지 못함", `읽지 못했다. 감독이 답을 내지 못했다(${r.reason?.word ?? `종료 코드 ${r.code}`})`, "homelab olive status --apply로 감독을 확인한다");
}

const who = (x: Pick<OliveHoldRun, "runId" | "kind" | "executorId">): string => `${oliveShortId(x.runId)} ${x.kind === "session" ? "본체" : (oliveWorkerTarget(x.executorId)?.role ?? "모르는 실행기")}`;

// 단계의 말. 함정: 취소된 실행도 failed_stopped로 오고 종료 까닭은 holds에 없어, 함께 쓰는 말("실패로 끝났고")을 쓰지 않는다.
// 종료를 확인하지 못한 작업자 실행은 실행기가 종료를 알리면 저절로 풀린다. 다시 붙은 것만으로는 단계가 바뀌지 않는다. 세션 실행은 다시 붙어도 풀리지 않는다.
function phase(run: Pick<OliveHoldRun, "kind" | "state">): string {
  if (run.state === "failed_stopped") return "종료 확인, 정리 대기";
  const word = OLIVE_STATE_WORD[run.state];
  if (run.state === "queued") return `대기 중, ${word}`;
  if (run.kind !== "worker") return word;
  if (run.state === "unknown_running") return `${word}. 실행기가 다시 붙어 종료를 알리면 스스로 풀릴 수 있음`;
  return run.state === "stopping" ? `${word}. 종료가 확인되면 스스로 풀릴 수 있음` : word;
}

const END_WORD: Record<OliveRunEnd, string> = { completed: "완료", cancelled: "취소됨", deadline: "기한을 넘김", failed: "실패", unknown: "까닭 모름" };

// 끝난 실행의 말. 함정: 상태 not_started에는 관리자가 실패로 닫은 실행과, 실행기가 받지 않았다고 보고 감독이 닫은 실행(까닭 unknown)도 든다.
// 둘 다 돌았을 수 있어 "시작하지 않음"이라고 하지 않는다. 뒤의 것은 시작 영수증이 늦게 오기도 한다.
function ending(state: OliveRunLine["state"], reason: OliveRunEnd): string {
  if (state !== "not_started") return `끝남: ${END_WORD[reason]}`;
  if (reason === "failed") return "관리자가 실패로 닫음, 돌았을 수 있음";
  return reason === "cancelled" ? "시작 전에 취소됨" : `장부에서 닫힘, ${END_WORD[reason]}`;
}

// 막힘은 스스로 풀리지 않는다고 아는 것만이다. 정상으로도 잠깐 지나는 단계(멈추는 중, 결과·정리 기다림)는 오래 그대로일 때 볼 곳만 알린다.
// 세션 실행은 release가 풀지 않으므로 단계만 보인다.
function stuck(run: OliveHoldRun): string {
  if (run.kind === "session") return "";
  // 종료를 확인하지 못한 실행이다. 감독의 세 답에는 실행기가 다시 붙었는지가 없어, 줄이 그대로인 것을 닫을 근거로 쓰지 않게 볼 곳을 먼저 적는다. 닫은 뒤 실행기가 종료와 결과를 알리면 그 결과는 버려진다. 닫을 수 없는 실행의 까닭을 release에서 보면 장부 초기화로 이어지므로 거기로 보내지 않는다.
  if (run.next === "close_unconfirmed") return run.closableAt === null ? " | 자리 풀기로 닫을 수 없음" : ` | 다시 붙었는지는 이 화면으로 모름: 감독 로그의 worker_executors 줄과 실행기 로그를 먼저 봄. 모르면 닫지 않음. 안 붙은 것을 확인했으면: ${RELEASE} 로 푸는 법 보기(닫으면 늦게 온 결과를 잃음)`;
  if (run.next === "none" && run.state === "failed_stopped") return ` | 막힘: 자리 풀기로 풀 수 없음, ${RELEASE} 로 까닭 보기`;
  if (run.next === "close_store_reset") return ` | 막힘: ${RELEASE} 로 푸는 법 보기`;
  return run.next === "none" ? "" : ` | 오래 그대로면: ${RELEASE} 로 푸는 법 보기`;
}

function shotOf(pod: string, s: OliveSupervisorStatus, h: OliveHolds, r: OliveRuns | null): Shot {
  const rows = new Map<string, Row>();
  for (const run of h.runs) {
    const since = run.checkingSince === null ? "" : `(${oliveTime(run.checkingSince)}부터)`;
    rows.set(`run ${run.runId}`, { who: who(run), text: `${phase(run)}${since}${stuck(run)}` });
  }
  for (const hold of h.slotHolds) {
    // release는 대상 목록에서 찾은 작업자의 관측만 푼다.
    const how = hold.kind === "worker" && oliveWorkerTarget(hold.executorId) !== null ? ` | 막힘: ${RELEASE} 로 푸는 법 보기` : "";
    rows.set(`hold ${hold.observation}`, { who: `${who(hold)} 점유 관측 ${hold.observation}`, text: `${OLIVE_HOLD_WORD[hold.why] ?? "자리를 막는 관측"}${how}` });
  }
  // runs가 나중에 읽은 답이다. 그사이 끝난 실행은 끝난 줄로만 보인다. 자리 목록에 없는 실행(대기, 그사이 자리를 받음, 자리 목록이 잘림)과
  // 그사이 단계가 바뀐 실행은 단계만 보인다: 막힘을 가를 칸이 runs에 없고, 자리 목록의 막힘과 시각은 앞 단계의 것이다.
  const ended = r === null ? null : new Map<string, Row>();
  const held = new Map(h.runs.map((run) => [run.runId, run.state]));
  for (const run of r?.runs ?? []) {
    const key = `run ${run.runId}`;
    const kind = run.role === "session" ? "session" : "worker";
    const name = who({ runId: run.runId, kind, executorId: run.executorId });
    if (run.reason !== null) {
      rows.delete(key);
      ended?.set(key, { who: name, text: `${ending(run.state, run.reason)}(${oliveTime(run.changedAt)})` });
    } else if (held.get(run.runId) !== run.state) rows.set(key, { who: name, text: `${phase({ kind, state: run.state })}${run.state === "queued" ? `(${oliveTime(run.changedAt)}부터)` : ""}` });
  }
  // 감독의 대기 수에는 배정 전 부탁도 든다. 그 부탁은 실행 줄이 없어 수로만 안다.
  const unlisted = r !== null && s.queued > r.runs.filter((run) => run.state === "queued").length ? "(배정 전 부탁은 줄이 없음)" : "";
  // 답마다 읽은 때가 달라 실행 수와 줄 수가 어긋날 수 있다. 어느 쪽이 나중 것인지 보이게 가른다.
  const state = [`감독 ${s.alive ? "살아 있음" : "응답했지만 살아 있지 않음"}`, `대기 ${s.queued}${unlisted}`, `실행 ${s.running}`, STOP_WORD[s.stop]].join(", ");
  const list = [`작업자 자리 ${h.slotFree ? "비어 있음" : "없음"}`, ...(h.truncated ? ["목록이 길어 앞쪽만 보임"] : [])].join(", ");
  const cut = r?.truncated ? " | 실행 목록이 길어 빠진 실행이 있음" : "";
  return { pod, head: `${state} | 이어서 읽은 자리 목록: ${list}${cut}`, rows, ended, holdsCut: h.truncated, runsCut: r?.truncated ?? false };
}

const elsewhere = (r: OliveHoldsOutcome | OliveRunsOutcome, pod: string): boolean => "pod" in r && r.pod !== null && r.pod !== pod;

// swapped: 답들의 감독 파드가 달라 버렸다. 합치면 서로 다른 감독의 값이 한 상태로 보인다.
// 실패한 답도 읽은 파드를 알면 실패보다 먼저 견준다: 새로 뜬 감독은 복원 중이라 3으로 답하고, 그것은 교체이지 이 감독의 대기가 아니다.
// before가 같은 파드의 옛 감독이면 runs를 다시 묻지 않는다. 파드가 같으면 이미지도 같아 답이 바뀌지 않는다.
function readShot(admin: OliveAdminWrite, before: Shot | null): Shot | Outcome | "swapped" {
  try {
    const s = admin.run("status");
    if (s.state !== "reported") return unread(s);
    const h = admin.holds();
    if (elsewhere(h, s.pod)) return "swapped";
    if (h.state !== "reported") return unread(h);
    if (before?.pod === s.pod && before.ended === null) return shotOf(s.pod, s.status, h.holds, null);
    const r = admin.runs();
    if (elsewhere(r, s.pod)) return "swapped";
    const old = r.state === "exit" && r.code === 64;
    if (r.state !== "reported" && !old) return unread(r);
    return shotOf(s.pod, s.status, h.holds, r.state === "reported" ? r.runs : null);
  } catch {
    // exec 전의 탐색 실패만 던진다. 원문에는 kubectl stderr가 섞일 수 있어 싣지 않는다.
    return UNREAD;
  }
}

// 빠진 줄의 까닭을 모를 때의 꼬리말. 실행 목록이 온전하면 끝나지 않은 실행이 모두 거기 있으므로, 자리 목록이 잘렸어도 아직 있을 수 있다고 하지 않는다.
// downgraded: 실행 목록을 내던 감독이 옛 감독으로 바뀌었다. 대기 줄은 아직 대기 중이어도 답에서 빠진다.
function maybe(key: string, now: Shot, downgraded: boolean): string {
  if (downgraded && key.startsWith("run ")) return "(바뀐 감독이 실행 목록을 몰라 아직 있거나 끝났을 수 있다)";
  if (now.ended === null || key.startsWith("hold ")) return now.holdsCut ? "(목록이 잘려 아직 있을 수 있다)" : "";
  return now.runsCut ? "(실행 목록이 잘려 아직 있거나 끝났을 수 있다)" : "";
}

// 앞에 보인 것과 달라진 줄만. 달라진 것이 없으면 빈 목록이다. 줄이 있으면 시각이 든 머리 줄이 늘 앞에 온다.
// seen은 되풀이 내내 쥐고 여기서 더한다. 끝난 줄은 잘렸다가 다시 실릴 수 있어 앞의 한 번과만 견주면 같은 줄을 또 쓰거나, 지켜보던 실행을 처음 보는 것으로 센다.
function changes(before: Shot | null, now: Shot, at: number, { told, lost }: Seen, all: boolean): string[] {
  const lines: string[] = [];
  const downgraded = before !== null && before.ended !== null && now.ended === null;
  for (const [key, row] of now.rows) if (before?.rows.get(key)?.text !== row.text) lines.push(`  ${row.who} ${row.text}`);
  for (const [key, row] of before?.rows ?? []) {
    if (now.rows.has(key)) continue;
    const end = now.ended?.get(key);
    (end === undefined ? lost : told).add(key);
    lines.push(`  ${row.who} ${end?.text ?? `목록에서 빠짐, 까닭 모름${maybe(key, now, downgraded)}`}`);
  }
  const fresh = [...(now.ended ?? [])].filter(([key]) => !told.has(key));
  for (const [key] of fresh) told.add(key);
  // 까닭 모름으로 빠졌던 실행이 돌아온 것도 지켜보던 실행이 끝난 것이라 세지 않는다.
  const back = fresh.filter(([key]) => lost.has(key));
  const others = fresh.filter(([key]) => !lost.has(key));
  const shown = all ? others : others.slice(0, ENDED_SHOWN);
  for (const [, row] of [...back, ...shown]) lines.push(`  ${row.who} ${row.text}`);
  if (others.length > shown.length) lines.push(`  끝난 실행 ${others.length - shown.length}개 더 있음: --verbose로 보기`);
  if (lines.length === 0 && before?.head === now.head) return [];
  return [`${clock(at)} ${now.head}`, ...lines];
}

function pinned<T extends object>(pin: () => T | null): T | Outcome {
  let p: T | null;
  try {
    p = pin();
  } catch {
    return UNREAD;
  }
  // 문맥을 정하지 못하면 어느 클러스터를 읽을지 모르므로 다른 kubectl을 부르지 않는다.
  return p ?? failed("문맥 모름", "읽지 않았다. kubectl 문맥을 정하지 못했다(현재 문맥이 없거나 이름을 읽지 못했다)", "kubectl config current-context로 문맥을 확인한 뒤 다시: homelab olive watch --apply");
}

function planned(c: ReadCtx): Outcome {
  const p = pinned(() => c.oliveAdmin.pin());
  if ("status" in p) return p;
  let t;
  try {
    t = p.admin.target("status");
  } catch {
    return UNREAD;
  }
  if (t.state !== "ready") return missing(t);
  return { status: "pending", label: "읽을 예정", headline: `올리브 보기: --apply로 ${EVERY}마다 읽는다(바꾸는 것은 없다)`, lines: [supervisorTarget(p.context, t.pod), `실행(위 문맥으로): ${t.argv.map(shellWord).join(" ")}`, "이어서 같은 꼴로 holds와 runs를 읽는다"] };
}

// once(--json)면 한 번만 읽고 줄을 결과에 싣는다. 아니면 읽지 못할 때까지 되풀이한다. 사람이 끝내는 길은 Ctrl-C다.
// verbose와 once는 끝난 실행을 모두 보인다.
async function applied(w: WriteCtx, once: boolean, verbose: boolean): Promise<Outcome> {
  const p = pinned(() => w.oliveAdmin.pin());
  if ("status" in p) return p;
  let before: Shot | null = null;
  const seen: Seen = { told: new Set(), lost: new Set() };
  for (;;) {
    const now = readShot(p.admin, before);
    if (now === "swapped") {
      if (once) return SWAPPED;
      w.progress(`${clock(Date.now())} 감독 파드가 교체 중이라 이번에 읽은 것을 버림. 다음 번에 다시 읽음`);
      await w.pause(EVERY_MS);
      continue;
    }
    if ("status" in now) return before === null ? now : { ...now, lines: [`멈춘 시각: ${oliveTime(Date.now())}`] };
    const target = supervisorTarget(p.context, now.pod);
    const lines = changes(before, now, Date.now(), seen, verbose || once);
    if (once) return { status: "done", label: "읽음", headline: "올리브 보기: 한 번 읽었다", lines: [target, ...lines], next: null };
    if (before === null) w.progress(`${EVERY}마다 읽고 달라졌을 때만 쓴다. Ctrl-C로 끝낸다`);
    if (before?.pod !== now.pod) w.progress(target);
    for (const line of lines) w.progress(line);
    before = now;
    await w.pause(EVERY_MS);
  }
}

export default defineCommand({
  path: ["olive", "watch"],
  summary: "올리브 작업의 단계와 막힘 지켜보기",
  help: {
    about:
      `올리브 감독의 상태와 도는 실행, 대기 중인 실행, 최근에 끝난 실행과 그 까닭을 ${EVERY}마다 읽고, 달라졌을 때만 새 줄을 씁니다. 보기만 하고 아무것도 바꾸지 않습니다. Ctrl-C로 끝냅니다. 감독 파드에 들어가 읽으므로 --apply를 줘야 읽고, 없으면 대상만 보입니다. 달라지지 않은 실행은 다시 쓰지 않습니다. 아직 배정되지 않은 부탁은 대기 수로만 보입니다. 끝난 실행은 새것 ${ENDED_SHOWN}개까지 보이고 나머지는 --verbose로 봅니다(지켜보던 실행이 끝나면 늘 보입니다). 까닭은 감독이 아는 만큼만 말하고, 정하지 못했거나 최근 목록에 없으면 까닭 모름이라고 씁니다. 실행 목록을 모르는 옛 감독이면 자리를 쥔 실행만 보이고, 시작 전 실행은 대기 수로만, 빠진 실행은 까닭 모름으로 보입니다. 종료를 확인하지 못한 작업자 실행은 실행기가 종료를 알리면 스스로 풀릴 수 있습니다. 실행기가 다시 붙었는지는 이 화면에 나오지 않으므로, 줄이 그대로여도 돌아왔을 수 있습니다. 작업자 파드를 바꾸거나 닫기 전에 감독 로그의 worker_executors 줄과 실행기 로그로 연결을 확인하고, 모르면 닫지 않습니다. 닫으면 늦게 온 결과를 잃습니다. 읽는 사이에 감독 파드가 바뀌면 그 결과를 버리고 다음 번에 다시 읽습니다(--json은 1로 끝납니다). 본체 화면은 보이지 않습니다. 작업자 자리는 감독 장부만 본 값입니다. --json은 한 번만 읽고 끝난 실행을 모두 싣습니다. 종료 코드는 0 볼 것 없음(조회된 감독 파드 없음)·한 번 읽음·계획, 1 읽지 못함·시간 초과, 3 대기(감독이 복원 전이거나 준비 전)입니다. 읽지 못하면 다시 시도하지 않고 끝납니다.`,
    examples: ["homelab olive watch --apply"],
    related: ["olive", "olive release"],
  },
  // 감독 파드에 exec해서(쓰기로 판정) --apply를 받아야 한다.
  kind: "change",
  args: [],
  flags: [{ name: "verbose", kind: "bool", help: `최근에 끝난 실행을 모두 보기(없으면 새것 ${ENDED_SHOWN}개까지)` }],
  async run(ctx, input) {
    let done = null as Outcome | null;
    let plan = null as Outcome | null;
    const step: Step = {
      id: "olive-watch",
      target: "올리브 보기",
      async read(c) {
        if (done) return { state: "same", action: "none", detail: done.label };
        if (c.mode === "apply") return { state: "differs", action: "update", detail: "읽기" };
        plan = planned(c);
        return { state: "differs", action: "update", detail: plan.label };
      },
      async apply(w) {
        done = await applied(w, ctx.json, input.flags.verbose === true);
      },
    };
    const r = await ctx.engine({ command: "olive watch", steps: [step] });
    const o: Outcome | null = done ?? plan;
    if (o === null || r.status === "failed") return r;
    const steps = r.steps.map((s) => ({ ...s, detail: o.label, result: o.status === "failed" ? ("failed" as const) : o.status === "waiting" ? ("waiting" as const) : o.status === "same" ? ("skipped" as const) : s.result }));
    const next = o.next === undefined ? r.next : o.next;
    const result: Result = { ...r, title: "homelab olive watch", status: o.status, steps, body: [o.headline, ...o.lines].join("\n"), next };
    if (o.status === "failed") result.error = { message: o.headline, next: next ?? AGAIN };
    return result;
  },
});
