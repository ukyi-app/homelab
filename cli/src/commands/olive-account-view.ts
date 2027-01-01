// homelab olive account의 화면 문구. 감독이 답한 값을 쉬운 말로 옮긴다. 원래 낱말(state·cause·manual)은 details에만 둔다.
// 함정: 고른 계정을 다음 실행에 쓰는 것은 그 역할의 switching이 참이고 effect가 used일 때뿐이다. switching이 거짓이면 감독은 기록만 하고, blocked면
// 다른 계정을 고르거나 기다린다. 본체는 새 대화를 열 때만 계정을 고르므로 "다음 실행부터"라고 하지 않는다.
// 감독이 지금 어느 계정으로 도는지(고정 계정이 있는지도)는 답에 없으므로 말하지 않는다.
import type { OliveAccountAnswer, OliveAccountMethod, OliveAccountRef, OliveAccountRow, OliveAccounts, OliveAccountSeat, OliveAccountSeatRow, OliveAccountWriteCall, OliveAdminExit, OliveSupervisorMissing, OliveAccountCall } from "../core/command";
import { kst, kstSeconds } from "../core/names";
import type { Status } from "../core/result";

// details는 --verbose와 --json에만 보인다.
export type Outcome = { status: Status; label: string; head: string; lines: string[]; details: string[]; next: string | null };

const SELF = "homelab olive account";
export const LIST = `${SELF} list --apply`;
const SUPERVISOR = "감독을 확인한다: homelab olive status --apply";
const TOKEN_RUNBOOK = "docs/runbooks-public/olive-prod.md 4절(더한 계정은 14절)";
const AGAIN = "잠시 뒤 같은 명령을 다시 실행한다";

// 감독의 자리 이름마다 사람이 치는 낱말과 화면의 이름.
export const ROLES: Record<OliveAccountSeat, { word: string; label: string }> = {
  orchestrator: { word: "main", label: "본체" },
  diagnosis: { word: "diagnosis", label: "진단" },
  code_author: { word: "author", label: "코드 작성" },
  isolated_reader: { word: "reader", label: "조사" },
  pr_review: { word: "review", label: "PR 리뷰" },
  memory_curator: { word: "memory", label: "기억 정리" },
};
// 감독이 계정을 고르지 않는 역할. 배포 설정에 정한 계정을 쥔 중계로 돈다(platform/olive/values.yaml author.relay.account, reviewer.relay.account).
// 조사도 중계로 돌지만 그 계정을 차례(같은 파일 accountOrders.isolated_reader)에 적으므로 후보로 온다.
const BY_DEPLOY: readonly OliveAccountSeat[] = ["code_author", "pr_review"];
const METHOD: Record<OliveAccountMethod, string> = { subscription: "구독", api_key: "API 크레딧" };
const STATE: Record<Exclude<OliveAccountRow["state"], "none">, string> = {
  locked: "잠김(풀 때까지 쓰지 않음)",
  limited: "한도로 쉬는 중",
  spend_limited: "지출 한도로 쉬는 중",
  exhausted: "크레딧을 다 써서 쉬는 중",
  held: "까닭을 모르는 오류로 쉬는 중",
};
const WAIT_CAUSE = { access_policy: "접근 정책", subscription_billing: "구독 결제" };

// 분으로 떨어지지 않는 시각을 분까지만 적으면 실제보다 이르게 보인다.
const at = (ms: number) => (ms % 60_000 === 0 ? kst : kstSeconds)(new Date(ms).toISOString());
const atMs = (ms: number) => `${at(ms)}(${ms})`;
const named = (ref: OliveAccountRef) => `${ref.account}(${METHOD[ref.method]})`;
const role = (seat: OliveAccountSeat) => ROLES[seat].label;
const resume = (account: string, seat: OliveAccountSeat) => `${SELF} resume ${account} ${ROLES[seat].word} --apply`;
const unlock = (account: string) => `${SELF} unlock ${account} --apply`;
const auto = (seat: OliveAccountSeat) => `${SELF} auto ${ROLES[seat].word} --apply`;

const NOT_SWITCHING = "지금 감독은 직접 고른 계정을 기록만 하고 실행에는 반영하지 않는다";
const KEEPS_RUNNING = "이미 시작한 대화나 진단은 그대로다";
const RECORD_ONLY_ROLES = "모델 계정이 바뀌지 않는 역할(계정은 계산한 값이고, 직접 골라도 모델의 자격은 그대로다)";
const MAIN_LATER = "지금 대화는 그대로다. 계정이 막혀 멈춘 대화면 곧, 아니면 늦어도 다음 새벽 4시 교체 뒤에 넘어간다";
const MAIN_REPICK = "지금 대화는 그대로다. 다음 새 대화를 열 때 계정을 다시 고르고, 본체에 거절이 남아 있으면 계속 기다린다";
// 감독은 저절로 바뀐 계정을 한동안 다시 바꾸지 않는다. 자동 순서로 되돌린 것도 저절로 바뀌는 쪽이라 이 제한을 받는다
// (olive src/supervisor/accounts/account-judge.md "앞 계정으로 돌아가는 때").
const MAIN_MAY_STAY = "쓰던 계정이 멀쩡하면 이번 업무일이 끝날 때까지 그대로일 수 있고, 교체 직전에 바뀐 계정이면 하루 더 갈 수 있다";

// ---- 보기 ----

function accountWords(row: OliveAccountRow, list: OliveAccounts): string {
  const words: string[] = [];
  if (!row.registered) words.push("등록에 없음(기록만 남음)");
  else if (!row.enabled) words.push("꺼 둠");
  else if (row.method === "api_key" && !list.creditsEnabled) words.push("API 크레딧을 켜지 않아 쓰지 않음");
  if (row.state !== "none") {
    const until = row.recheckAt === null ? "" : row.recheckAt > list.at ? `(${at(row.recheckAt)}까지, 그 뒤 다시 확인)` : "(쉬는 시간이 지나 다음 일에서 다시 확인)";
    words.push(`${STATE[row.state]}${until}`);
  }
  for (const wait of row.waits) words.push(`${role(wait.seat)} 일이 거절당해 기다림(${WAIT_CAUSE[wait.cause]})`);
  // 역할의 차례에 없는 계정도 여기로 온다. 답에는 역할마다의 후보 전체가 없어 고를 수 있는지는 모른다.
  return words.length === 0 ? "기록된 제한 없음" : words.join(", ");
}

// 남은 시간. 이 컴퓨터의 시계가 아니라 감독이 답한 시각(at)에서 잰다.
function left(until: number, now: number): string {
  const minutes = Math.floor((until - now) / 60_000);
  if (minutes < 1) return "1분 미만 남음";
  const parts = [[Math.floor(minutes / 1440), "일"], [Math.floor((minutes % 1440) / 60), "시간"], [minutes % 60, "분"]] as const;
  return `${parts.filter(([n]) => n > 0).slice(0, 2).map(([n, unit]) => `${n}${unit}`).join(" ")} 남음`;
}

const DAY_MS = 86_400_000;
// 감독의 안내 줄(olive src/supervisor/accounts/note.ts EXPIRING_AFTER_MS)과 같은 경계다: 꼭 30일 남은 때부터 알린다.
const EXPIRY_NOTICE_MS = 30 * DAY_MS;
const expiresSoon = (until: number, now: number) => until - now <= EXPIRY_NOTICE_MS;

// 계정 줄 아래에 붙는 토큰 만료 한 줄. 셀 대상이 아니거나 감독이 알려 주지 않으면 줄이 없다.
function expiryLines({ tokenExpiry }: OliveAccountRow, now: number): string[] {
  if (tokenExpiry === undefined || tokenExpiry === null) return [];
  if (tokenExpiry.kind === "unknown") return ["  토큰 만료일을 모름"];
  const until = tokenExpiry.at;
  const date = at(until).slice(0, 10);
  if (until <= now) return [`  주의: 토큰 만료됨(${date})`];
  const days = Math.floor((until - now) / DAY_MS);
  const remaining = days < 1 ? "1일 미만 남음" : `${days}일 남음`;
  return [`  ${expiresSoon(until, now) ? "주의: 토큰 만료일이 가까움," : "토큰 만료일"} ${date}(${remaining})`];
}

function pickWords({ manual, pick, idle }: OliveAccountSeatRow, now: number): string {
  if (pick === null) return "";
  switch (manual) {
    case "used":
      return `, 직접 고름(${at(pick.until)}까지, ${left(pick.until, now)})`;
    case "blocked":
      return `, 직접 고른 ${named(pick)}은 지금 막힘(${at(pick.until)}까지, ${left(pick.until, now)}${idle === null ? ", 그동안 자동 순서" : ""})`;
    case "expired":
      return ", 직접 고른 시간이 지나 자동 순서로 돌아감";
    case "refused":
      return `, 직접 고른 ${named(pick)}은 쓰지 않음(이 역할의 차례에 없거나 고른 시각이 맞지 않음)`;
    case "none":
      return "";
  }
}

const IDLE: Record<NonNullable<OliveAccountSeatRow["idle"]>, string> = {
  no_candidate: "정해 둔 계정이 없음",
  all_blocked: "기다림(쓸 계정이 모두 막힘)",
  account_waiting: "멈춤(거절당해 관리자를 기다림)",
};
const seatWords = (row: OliveAccountSeatRow, now: number) => `${row.next === null ? IDLE[row.idle ?? "no_candidate"] : named(row.next)}${pickWords(row, now)}`;

function listNext(list: OliveAccounts): string | null {
  for (const row of list.accounts) for (const wait of row.waits) return `거절된 까닭(${WAIT_CAUSE[wait.cause]})을 고친 뒤 기다림을 푼다: ${resume(row.account, wait.seat)}`;
  const locked = list.accounts.find((row) => row.state === "locked" && row.method === "subscription" && row.enabled);
  if (locked !== undefined) return `로그인 토큰을 고친 뒤 잠금을 푼다: ${unlock(locked.account)}`;
  const expiring = list.accounts
    .flatMap(({ account, tokenExpiry }) => (tokenExpiry?.kind === "known" && expiresSoon(tokenExpiry.at, list.at) ? [{ account, until: tokenExpiry.at }] : []))
    .sort((a, b) => a.until - b.until)[0];
  if (expiring !== undefined) return `${expiring.account}의 새 토큰을 발급해 넣는다: ${TOKEN_RUNBOOK}`;
  return list.omitted > 0 ? `빠진 계정은 이름으로 본다: ${SELF} status <계정> --apply` : null;
}

// only가 있으면 그 계정 하나를 본 것이다. 역할은 그 계정이 걸린 줄만 보인다.
export function listed(list: OliveAccounts, only: string | null): Outcome {
  const { accounts, omitted } = list;
  // 계정 하나만 볼 때도 모든 역할로 정한다. 보이는 역할만 보면 다른 역할은 바꾸는 감독을 "기록만 한다"고 말하게 된다.
  const recordOnly = !(list.switching ?? list.seats.some((row) => row.switching));
  const touches = (row: OliveAccountSeatRow) => row.next?.account === only || row.pick?.account === only || accounts.some(({ waits }) => waits.some((wait) => wait.seat === row.seat));
  const seats = only === null ? list.seats : list.seats.filter(touches);
  // 후보가 없는 역할은 이름만 한 줄로 모은다. 감독이 고르지 않는 역할은 계정이 없는 것이 아니라 따로 모은다.
  // 그 역할이 켜져 있는지는 답에 없어 조건으로만 말한다.
  const unused = seats.filter((row) => row.idle === "no_candidate" && row.pick === null);
  const shown = seats.filter((row) => !unused.includes(row));
  const lines = accounts.flatMap((row) => [`${named(row)}: ${accountWords(row, list)}`, ...expiryLines(row, list.at)]);
  if (omitted > 0) lines.push(`답이 길어 계정 ${omitted}줄이 빠졌다. 빠진 계정은 이름으로 본다: ${SELF} status <계정> --apply`);
  const group = (title: string, rows: OliveAccountSeatRow[]) => {
    if (rows.length > 0) lines.push(title, ...rows.map((row) => `  ${role(row.seat)}: ${seatWords(row, list.at)}`));
  };
  group("역할마다 다음 실행에 쓸 계정", shown.filter((row) => row.switching));
  // 감독의 목록은 본체가 쓰던 계정을 이어 쓰는 규칙과 한동안 다시 바꾸지 않는 규칙을 세지 않는다(olive src/supervisor/accounts/account-judge.md).
  // 직접 고른 계정은 두 규칙보다 앞서고, 후보가 없으면 본체는 기다린다.
  const main = list.switching === null ? shown.find((row) => row.seat === "orchestrator" && row.switching && row.next !== null) : undefined;
  if (main !== undefined) lines.push(main.manual === "used" ? "  본체에 직접 고른 계정은 기한 안에 새 대화가 열릴 때 쓰인다" : "  본체는 쓰던 계정을 이어 쓰거나, 계정을 바꾼 지 얼마 안 되면 잠시 기다릴 수 있다");
  group(recordOnly ? "역할마다 고를 차례인 계정(계산한 값)" : RECORD_ONLY_ROLES, shown.filter((row) => !row.switching));
  const names = (rows: OliveAccountSeatRow[]) => rows.map((row) => role(row.seat)).join(", ");
  const byDeploy = unused.filter((row) => BY_DEPLOY.includes(row.seat));
  const none = unused.filter((row) => !byDeploy.includes(row));
  if (byDeploy.length > 0) lines.push(`${names(byDeploy)}: 계정을 여기서 고르지 않고, 켜져 있으면 배포 설정에 정한 계정으로 돈다`);
  if (none.length > 0) lines.push(`정해 둔 계정이 없는 역할: ${names(none)}`);
  if (recordOnly) lines.push(NOT_SWITCHING);
  // 계정은 이름으로, 상태는 방식(구독, API 크레딧)마다의 줄로 센다. 단위가 달라 상태 쪽에는 "방식"을 붙인다.
  const count = new Set(accounts.map((row) => row.account)).size;
  const counted = (word: string, rows: OliveAccountRow[]) => (rows.length === 0 ? "" : `, ${word} 방식 ${rows.length}개`);
  const resting = accounts.filter((row) => row.state !== "none" && row.state !== "locked");
  const waiting = accounts.filter((row) => row.waits.length > 0);
  const tally = `${counted("잠긴", accounts.filter((row) => row.state === "locked"))}${counted("쉬는", resting)}${counted("거절당해 기다리는", waiting)}`;
  const head = only !== null ? `올리브 계정 ${only}` : count === 0 && omitted === 0 ? "등록된 올리브 계정이 없다" : `올리브 계정 ${count}개${omitted > 0 ? " 표시" : ""}${tally}`;
  return { status: "done", label: "읽음", head, lines, details: listDetails(list), next: listNext(list) };
}

function listDetails(list: OliveAccounts): string[] {
  // 감독의 답에 있던 자리에만 보인다: v1은 맨 위, v2는 역할 줄.
  const top = list.switching === null ? "" : ` switching=${list.switching}`;
  const own = (row: OliveAccountSeatRow) => (list.switching === null ? ` switching=${row.switching}` : "");
  const time = (ms: number | null) => (ms === null ? "none" : atMs(ms));
  const ref = (r: OliveAccountRef | null) => (r === null ? "none" : `${r.account}/${r.method}`);
  const expiry = ({ tokenExpiry: t }: OliveAccountRow) => (t === undefined ? "" : ` tokenExpiry=${t === null ? "none" : t.kind === "unknown" ? "unknown" : atMs(t.at)}`);
  const silent = list.accounts.some((r) => r.registered && r.method === "subscription" && r.tokenExpiry === undefined);
  return [
    `감독의 답: at=${atMs(list.at)} source=${list.source}${top} creditsEnabled=${list.creditsEnabled} omitted=${list.omitted}`,
    ...list.accounts.map((r) => `계정 ${ref(r)}: registered=${r.registered} enabled=${r.enabled} state=${r.state} cause=${r.cause ?? "none"} seen=${time(r.seenAt)} recheck=${time(r.recheckAt)} lastSuccess=${time(r.lastSuccessAt)}${expiry(r)}${r.waits.map((w) => ` wait=${w.seat}/${w.cause}/${atMs(w.since)}`).join("")}`),
    ...list.seats.map((r) => `역할 ${r.seat}: next=${ref(r.next)} idle=${r.idle ?? "none"} manual=${r.manual} pick=${ref(r.pick)}${r.pick === null ? "" : ` picked=${atMs(r.pick.pickedAt)} until=${atMs(r.pick.until)}`}${own(r)}`),
    ...(silent ? ["이 올리브는 만료일을 알려 주지 않는다"] : []),
  ];
}

// ---- 계획 ----

const TITLE: Record<OliveAccountCall["command"], string> = {
  accounts: "계정 목록 보기",
  "account-status": "계정 하나 보기",
  "account-use": "계정 직접 고르기",
  "account-auto": "자동 순서로 되돌리기",
  "account-unlock": "구독 잠금 풀기",
  "account-resume": "거절당한 기다림 풀기",
};
export const titleOf = (call: OliveAccountCall) => TITLE[call.command];
export const isWrite = (call: OliveAccountCall): call is OliveAccountWriteCall => call.command !== "accounts" && call.command !== "account-status";

function span(minutes: number): string {
  if (minutes % (24 * 60) === 0 && minutes > 24 * 60) return `${minutes / (24 * 60)}일`;
  return minutes % 60 === 0 ? `${minutes / 60}시간` : `${minutes}분`;
}

const UNLOCK_LIMITS = "한도로 쉬는 상태, 거절당한 기다림, 비상 정지는 그대로다";
const RESUME_LIMITS = "그 계정의 잠금과 한도, 다른 역할의 기다림은 그대로다";

export function planned(call: OliveAccountCall): Pick<Outcome, "head" | "lines"> {
  switch (call.command) {
    case "accounts":
      return { head: "--apply를 붙이면 올리브 계정 목록을 읽는다. 바꾸는 것은 없다", lines: [] };
    case "account-status":
      return { head: `--apply를 붙이면 ${call.account}의 상태를 읽는다. 바꾸는 것은 없다`, lines: [] };
    case "account-use":
      return {
        head: `--apply를 붙이면 ${role(call.seat)} 계정으로 ${named(call)}을 골라 적는다`,
        lines: [`${KEEPS_RUNNING}. 계정 바꾸기를 켠 감독이고 그 계정이 막혀 있지 않을 때만 다음 실행부터 쓴다`, `${span(call.minutes)}이 지나면 자동 순서로 돌아간다`],
      };
    case "account-auto":
      return { head: `--apply를 붙이면 ${role(call.seat)}에 직접 고른 계정을 지우고 자동 순서로 되돌린다`, lines: [KEEPS_RUNNING] };
    case "account-unlock":
      return { head: `--apply를 붙이면 ${call.account}의 구독 잠금을 푼다`, lines: [UNLOCK_LIMITS] };
    case "account-resume":
      return { head: `--apply를 붙이면 ${call.account}에서 거절당해 기다리는 ${role(call.seat)} 일을 푼다`, lines: [RESUME_LIMITS] };
  }
}

// ---- 쓰기 ----

export function written(call: OliveAccountWriteCall, answer: OliveAccountAnswer): Outcome {
  const details = [`감독의 답: outcome=${answer.outcome} effect=${answer.effect ?? "none"} until=${answer.until === null ? "none" : atMs(answer.until)} switching=${answer.switching}`];
  const done = (label: string, head: string, lines: string[], next: string | null): Outcome => ({ status: "done", label, head, lines, details, next });
  const nothing = (head: string) => done("바꾼 것 없음", `${head}. 바꾼 것은 없다`, [], LIST);
  const mainSwitches = answer.switching && "seat" in call && call.seat === "orchestrator";
  switch (call.command) {
    case "account-use": {
      const blocked = answer.effect === "blocked";
      const used = answer.switching && !blocked;
      const lines = [used ? (mainSwitches ? MAIN_LATER : `다음 실행부터 쓴다. ${KEEPS_RUNNING}`) : answer.switching ? "주의: 그 계정은 지금 한도 등으로 막혀 있어 쓸 수 없다. 그동안은 자동 순서를 따르고, 거절당해 기다리는 역할이면 계속 기다린다" : NOT_SWITCHING];
      if (blocked && !answer.switching) lines.push("주의: 그 계정은 지금 한도 등으로 막혀 있다");
      if (answer.until !== null) lines.push(used ? `${at(answer.until)}가 지나면 자동 순서로 돌아간다` : `고른 것은 ${at(answer.until)}에 끝난다`);
      if (used && mainSwitches) lines.push("그때까지 새 대화가 열리지 않으면 고른 계정은 쓰이지 않는다");
      return done("적음", `${role(call.seat)} 계정으로 ${named(call)}을 골라 적었다`, lines, `지금 되돌리려면: ${auto(call.seat)}`);
    }
    case "account-auto":
      if (answer.outcome === "nothing_to_clear") return nothing(`${role(call.seat)}에는 직접 고른 계정이 없다`);
      return done("되돌림", `${role(call.seat)}에 직접 고른 계정을 지웠다`, mainSwitches ? [MAIN_REPICK, MAIN_MAY_STAY] : [answer.switching ? `다음 실행부터 자동 순서를 따른다. ${KEEPS_RUNNING}` : NOT_SWITCHING], mainSwitches ? LIST : null);
    case "account-unlock":
      if (answer.outcome === "nothing_to_unlock") return nothing(`${call.account}의 구독은 잠겨 있지 않다`);
      return done("풀음", `${call.account}의 구독 잠금을 풀었다`, ["다음에 그 계정을 쓰는 일에서 또 인증에 실패하면 다시 잠긴다", UNLOCK_LIMITS], LIST);
    case "account-resume":
      if (answer.outcome === "nothing_to_resume") return nothing(`${call.account}에서 거절당해 기다리는 ${role(call.seat)} 일이 없다`);
      return done("풀음", `${call.account}에서 거절당해 기다리던 ${role(call.seat)} 일을 풀었다`, [...(mainSwitches ? [MAIN_REPICK] : []), "까닭이 그대로면 다음 일에서 다시 거절당해 기다린다", RESUME_LIMITS], LIST);
  }
}

// ---- 실패 ----

const failed = (label: string, head: string, next: string, details: string[] = []): Outcome => ({ status: "failed", label, head, lines: [], details, next });
// 쓰기면 적히지 않았다는 말을 붙인다. 적혔는지 모르는 경우에는 쓰지 않는다.
const unwritten = (call: OliveAccountCall, why: string) => (isWrite(call) ? `${why}. 바꾼 것은 없다` : why);

export const noContext = (call: OliveAccountCall) => failed("문맥 모름", unwritten(call, "어느 클러스터인지 정하지 못했다(kubectl 문맥이 없다)"), "문맥을 확인한 뒤 다시 실행한다: kubectl config current-context");
export const noCluster = (call: OliveAccountCall) => failed("읽지 못함", unwritten(call, "클러스터에서 올리브 감독을 찾지 못했다(읽지 못했거나 시간 초과)"), "클러스터 연결을 확인한 뒤 다시 실행한다: homelab doctor");

const MISSING: Record<OliveSupervisorMissing["state"], { why: string; wait: boolean }> = {
  absent: { why: "올리브 감독이 꺼져 있다", wait: false },
  "not-owned": { why: "감독인지 확인되지 않는 파드가 있어 보내지 않았다", wait: false },
  "not-ready": { why: "올리브 감독이 아직 준비되지 않았다", wait: true },
  terminating: { why: "올리브 감독이 내려가는 중이다", wait: true },
  multiple: { why: "감독 파드가 여럿이라 고르지 않았다", wait: true },
};
export function missing(call: OliveAccountCall, target: OliveSupervisorMissing): Outcome {
  const { why, wait } = MISSING[target.state];
  const o = failed(wait ? "감독 대기" : "감독 없음", unwritten(call, why), wait ? AGAIN : "감독 상태를 본다: homelab olive status", [`감독 파드 ${target.state}(${target.pods}개)`]);
  return wait ? { ...o, status: "waiting" } : o;
}

export function unsure(call: OliveAccountCall, details: string[] = []): Outcome {
  if (!isWrite(call)) return failed("읽지 못함", "감독의 답을 받지 못했거나 알아볼 수 없다", SUPERVISOR, details);
  return failed("결과 모름", "바뀌었는지 모른다. 보냈지만 감독의 답을 확인하지 못했다", `다시 보내기 전에 지금 상태를 본다: ${LIST}`, details);
}

const OLD_IMAGE = { why: "이 감독은 아직 계정 명령을 모른다(CLI와 올리브 이미지의 판이 다르다)", next: "계정 명령을 아는 올리브 이미지가 배포된 뒤 다시 실행한다" };
const OTHER = `다른 계정을 고른다: ${LIST}`;
const NAME = `이름과 방식을 확인한다: ${LIST}`;

// 감독의 거절마다 까닭과 다음 행동. 보기가 받는 것은 malformed·unknown_command·busy·disabled·account_unknown뿐이다.
function refusal(call: OliveAccountCall, word: string): { why: string; next: string } {
  const account = "account" in call ? call.account : "";
  const seat = "seat" in call ? call.seat : "orchestrator";
  const api = "method" in call && call.method === "api_key";
  const known: Record<string, { why: string; next: string }> = {
    disabled: { why: "감독이 아직 이 기능을 켜지 않았다", next: "계정 관리를 켠 올리브 이미지가 배포된 뒤 다시 실행한다" },
    unknown_command: OLD_IMAGE,
    malformed: { why: "감독이 값을 받지 않았다", next: "값을 고쳐 다시 실행한다. 그대로면 CLI와 올리브 이미지의 판을 맞춘다" },
    busy: { why: "감독이 다른 관리 명령을 처리하는 중이다", next: AGAIN },
    not_alive: { why: "감독이 끝나는 중이다", next: AGAIN },
    late: { why: "감독이 제때 처리하지 못했다", next: AGAIN },
    ledger_refused: { why: "감독의 장부가 받지 않았다", next: SUPERVISOR },
    account_unknown: { why: `${account} 계정이 등록에도 기록에도 없다`, next: NAME },
    account_not_registered: { why: `${account} 계정은 그 방식으로 등록되어 있지 않다`, next: NAME },
    account_disabled: { why: `${account} 계정은 꺼 둔 것이다`, next: OTHER },
    method_not_allowed: { why: `${role(seat)} 일에는 ${METHOD[api ? "api_key" : "subscription"]} 방식을 쓸 수 없다`, next: seat === "orchestrator" ? "본체는 구독만 쓴다. --by 없이 다시 고른다" : `다른 방식으로 고른다: --by ${api ? "subscription" : "api"}. 그것도 거절되면 고를 수 없는 역할이다` },
    credits_disabled: { why: "API 크레딧을 쓰지 않는 설정이다", next: `구독 계정을 고른다: ${LIST}` },
    not_in_order: { why: `${account} 계정은 ${role(seat)}의 차례에 없다`, next: OTHER },
    method_locked: api ? { why: `${account}의 API 키가 잠겨 있다`, next: `API 잠금은 이 명령으로 풀 수 없다. ${OTHER}` } : { why: `${account}의 구독이 잠겨 있다`, next: `로그인 토큰을 고친 뒤 잠금을 풀고 다시 고른다: ${unlock(account)}` },
    account_waiting: { why: `${role(seat)} 일이 바로 이 계정에서 거절당해 기다리는 중이다`, next: `까닭을 고친 뒤 기다림을 풀고 다시 고른다: ${resume(account, seat)}` },
    clock_behind: { why: "감독의 시계가 거절당한 시각을 아직 지나지 않았다", next: AGAIN },
    duration_out_of_range: { why: "감독이 받지 않는 시간이다", next: "--for를 줄여 다시 실행한다" },
    unlock_subscription_only: { why: "감독은 구독 잠금만 푼다", next: LIST },
  };
  return Object.hasOwn(known, word) ? known[word]! : { why: "감독이 거절했다", next: SUPERVISOR };
}

// 감독 진입점의 종료 코드를 CLI 공통 규칙으로 옮긴다(3은 복원 전, 64는 이 명령을 모르는 옛 이미지다. 사람의 사용법 오류가 아니다).
export function exited(call: OliveAccountCall, r: OliveAdminExit): Outcome {
  const reason = r.reason;
  const details = [`진입점 종료 코드 ${r.code}, 사유 ${reason === null ? "읽지 못함" : `${reason.kind} ${reason.word}${reason.detail === undefined ? "" : `:${reason.detail}`}`}`];
  if (r.code === 3) return { ...failed("감독 복원 전", unwritten(call, "감독이 뜬 뒤 기록을 되살리는 중이다"), AGAIN, details), status: "waiting" };
  if (r.code === 64) return failed("판 어긋남", unwritten(call, OLD_IMAGE.why), OLD_IMAGE.next, details);
  if (r.code !== 1 || reason === null || reason.word === "write_unknown") return unsure(call, details);
  if (reason.kind === "refused") {
    const { why, next } = refusal(call, reason.word);
    return failed("거절", unwritten(call, why), next, details);
  }
  if (reason.kind === "unreached") return failed("닿지 못함", unwritten(call, "감독에 닿지 못했다"), SUPERVISOR, details);
  // 쓰기를 다 보낸 뒤의 실패는 진입점이 write_unknown으로 낸다. 여기의 no-reply는 다 보내기 전이다.
  if (reason.kind === "no-reply") return failed("답 없음", unwritten(call, "감독의 답을 받지 못했다"), SUPERVISOR, details);
  return failed("읽지 못함", unwritten(call, "감독이 장부나 시각을 읽지 못해 멈췄다"), SUPERVISOR, details);
}
