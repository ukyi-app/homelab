// homelab olive account: 올리브의 본체와 작업자가 쓰는 계정을 보고, 역할마다 직접 고르고, 되돌리고, 잠금과 기다림을 푼다(D-41).
// 감독 관리 통로로만 한다. kubectl exec라 쓰기로 판정되므로 보기도 --apply에서만 실행한다.
// 쓰기는 한 번에 역할 하나, 진입점 호출 하나다. 여럿을 묶으면 중간에 답을 잃었을 때 어디까지 적혔는지 말할 수 없다.
import { defineCommand, type OliveAccountCall, type OliveAccountOutcome, type OliveAccountSeat, type OliveSupervisorTarget, type ReadCtx, type Step, type WriteCtx } from "../core/command";
import { accountTarget, OLIVE_ACCOUNT_NAME, OLIVE_PICK, OLIVE_PICK_DEFAULT, OLIVE_PICK_FORMS, olivePickMinutes, shellWord } from "../core/names";
import { UsageError, type Result } from "../core/result";
import { exited, isWrite, listed, missing, noCluster, noContext, planned, ROLES, titleOf, unsure, written, type Outcome } from "./olive-account-view";

const SELF = "homelab olive account";
const SEATS = Object.keys(ROLES) as OliveAccountSeat[];
const ROLE_FORMS = SEATS.map((seat) => `${ROLES[seat].word}(${ROLES[seat].label})`).join(", ");

function seatOf(word: string): OliveAccountSeat {
  const seat = SEATS.find((s) => ROLES[s].word === word);
  if (seat === undefined) throw new UsageError(`역할이 아니다. 받는 역할: ${ROLE_FORMS}`);
  return seat;
}

type Words = { target?: string; role?: string; by?: string; for?: string };

function callOf(action: string, w: Words): OliveAccountCall {
  if (action !== "use" && (w.by !== undefined || w.for !== undefined)) throw new UsageError("--by와 --for는 use에만 준다");
  if (action === "list") {
    if (w.target !== undefined) throw new UsageError("list에는 뒤 인자를 주지 않는다. 계정 하나는 status로 본다");
    return { command: "accounts" };
  }
  if (action === "auto") {
    if (w.target === undefined || w.role !== undefined) throw new UsageError(`auto에는 역할 하나만 준다: ${ROLE_FORMS}`);
    return { command: "account-auto", seat: seatOf(w.target) };
  }
  if (w.target === undefined) throw new UsageError(`${action} 뒤에 계정 이름을 준다`);
  const account = w.target;
  if (action === "status" || action === "unlock") {
    if (w.role !== undefined) throw new UsageError(`${action}에는 계정 이름만 준다`);
    return action === "status" ? { command: "account-status", account } : { command: "account-unlock", account, method: "subscription" };
  }
  if (w.role === undefined) throw new UsageError(`계정 이름 뒤에 역할을 준다: ${ROLE_FORMS}`);
  const seat = seatOf(w.role);
  if (action === "resume") return { command: "account-resume", account, seat };
  const minutes = olivePickMinutes(w.for ?? OLIVE_PICK_DEFAULT);
  if (minutes === null) throw new UsageError(`--for가 너무 길다(${OLIVE_PICK_FORMS})`);
  return { command: "account-use", account, method: w.by === "api" ? "api_key" : "subscription", seat, minutes };
}

function plan(c: ReadCtx, call: OliveAccountCall): Outcome {
  let context: string;
  let t: OliveSupervisorTarget;
  try {
    const pin = c.oliveAdmin.pin();
    if (pin === null) return noContext(call);
    context = pin.context;
    t = pin.admin.accountTarget(call);
  } catch {
    return noCluster(call);
  }
  if (t.state !== "ready") return missing(call, t);
  const o = planned(call);
  const { line: target, copyable } = accountTarget(context, t.pod);
  // 표시용 argv에는 문맥이 없다(고정한 exec가 실행 때 붙인다). 보이는 줄이 실제로 가는 곳과 같게 붙여 보인다.
  const shown = copyable ? `실행: ${[t.argv[0] as string, `--context=${context}`, ...t.argv.slice(1)].map(shellWord).join(" ")}` : "실행할 줄은 적지 않는다: 문맥 이름에 이메일이나 보이지 않는 글자가 있다";
  const lines = isWrite(call) ? [...o.lines, target] : o.lines;
  return { status: "pending", label: "실행 전", head: o.head, lines, details: isWrite(call) ? [shown] : [target, shown], next: null };
}

// 문맥은 여기서 한 번 정하고 감독 파드 찾기·소유 대조·exec가 모두 그 문맥으로 간다. 정하지 못하면 다른 kubectl을 부르지 않는다.
function apply(w: WriteCtx, call: OliveAccountCall): Outcome {
  let context: string;
  let r: OliveAccountOutcome;
  try {
    const pin = w.oliveAdmin.pin();
    if (pin === null) return noContext(call);
    context = pin.context;
    r = pin.admin.account(call);
  } catch {
    return noCluster(call);
  }
  if (r.state === "no-target") return missing(call, r.target);
  const o = r.state === "listed" ? listed(r.accounts, call.command === "account-status" ? call.account : null) : r.state === "exit" ? exited(call, r) : r.state === "written" && isWrite(call) ? written(call, r.answer) : unsure(call);
  // 쓰기는 어느 클러스터에 보냈는지를 늘 보인다. 문맥을 잘못 고른 것을 결과에서 알아채는 자리다.
  const target = accountTarget(context, r.pod).line;
  return isWrite(call) ? { ...o, lines: [...o.lines, target] } : { ...o, details: [target, ...o.details] };
}

// olive test-job과 같은 꼴의 한 단계: apply 뒤의 끝 상태는 엔진이 아니라 Outcome이 정한다.
async function runAccount(ctx: ReadCtx, call: OliveAccountCall, verbose: boolean): Promise<Result> {
  const title = titleOf(call);
  let done = null as Outcome | null;
  let before = null as Outcome | null;
  const step: Step = {
    id: "olive-account",
    target: title,
    async read(c) {
      if (done) return { state: "same", action: "none", detail: done.label };
      if (c.mode === "apply") return { state: "differs", action: "update", detail: "실행" };
      before = plan(c, call);
      return { state: "differs", action: "update", detail: before.label };
    },
    async apply(w) {
      done = apply(w, call);
    },
  };
  const r = await ctx.engine({ command: "olive account", steps: [step], summary: { names: { "olive-account": title }, done: () => ({ head: title, lines: [], next: null }) } });
  const o: Outcome | null = done ?? before;
  if (o === null || r.status === "failed") return r;
  const outcome = o.status === "failed" ? ("failed" as const) : o.status === "waiting" ? ("waiting" as const) : null;
  const next = o.status === "pending" ? r.next : o.next;
  const lines = [...o.lines, ...(verbose || ctx.json ? o.details : [])];
  const result: Result = { ...r, status: o.status, steps: r.steps.map((s) => ({ ...s, detail: o.label, result: outcome ?? s.result })), body: [o.head, ...lines].join("\n"), next };
  if (o.status === "failed") result.error = { message: o.head, next: next ?? LISTED };
  if (ctx.summary) result.summary = { head: o.head, lines, next };
  return result;
}
const LISTED = `${SELF} list --apply`;

export default defineCommand({
  path: ["olive", "account"],
  summary: "올리브가 쓰는 계정 보기·고르기·풀기",
  help: {
    about:
      "올리브의 본체와 작업자가 쓰는 모델 계정을 보고, 역할마다 직접 고르고, 되돌립니다. 직접 고른 계정은 감독이 계정을 바꾸는 역할에서 그 계정이 막혀 있지 않을 때만 다음 실행부터(본체는 다음 새 대화부터) 쓰이고, 이미 시작한 대화나 진단은 그대로입니다. 바꾸지 않는 역할에는 고른 것을 기록만 하고 실행에는 반영하지 않으며, 그때는 화면이 그렇게 알립니다. 정한 시간이 지나면 자동 순서로 돌아가고, 끝이 없는 고르기는 없습니다. unlock은 구독 잠금만, resume은 그 계정에서 거절당해 기다리는 역할 하나만 풉니다. 감독 안에서 실행하므로 보기도 --apply가 있어야 실행합니다.",
    examples: [`${SELF} list --apply`, `${SELF} use claude-sub main --for 6h --apply`, `${SELF} auto main --apply`],
    related: ["olive"],
    actions: [
      { name: "list", about: "계정마다의 상태와 역할마다의 차례 보기" },
      { name: "status", target: "<계정>", about: "계정 하나 보기" },
      { name: "use", target: "<계정> <역할>", about: `그 역할이 쓸 계정 직접 고르기(기본 ${OLIVE_PICK_DEFAULT}, 다시 고르면 앞의 것을 바꿈)` },
      { name: "auto", target: "<역할>", about: "직접 고른 것을 지우고 자동 순서로 되돌리기" },
      { name: "unlock", target: "<계정>", about: "인증 실패로 잠긴 구독 풀기" },
      { name: "resume", target: "<계정> <역할>", about: "그 계정에서 거절당해 기다리는 역할 풀기" },
    ],
  },
  kind: "change",
  terminalSummary: true,
  args: [
    { name: "action", required: true, help: "동작(아래 동작 목록)", pattern: /list|status|use|auto|unlock|resume/ },
    { name: "target", required: false, help: "계정 이름. auto에서는 역할", pattern: OLIVE_ACCOUNT_NAME },
    { name: "role", required: false, help: `역할: ${ROLE_FORMS}`, pattern: /[a-z]+/ },
  ],
  flags: [
    { name: "by", kind: "value", valueName: "방식", help: "use에서 subscription(기본, 구독) 또는 api(API 크레딧)", values: ["subscription", "api"] },
    { name: "for", kind: "value", valueName: "시간", help: `use가 이어지는 시간(${OLIVE_PICK_FORMS}. 기본 ${OLIVE_PICK_DEFAULT})`, pattern: OLIVE_PICK },
    { name: "verbose", kind: "bool", help: "계획에서는 감독 파드와 보낼 줄, 실행 뒤에는 감독 파드와 감독이 답한 원래 값까지 보기" },
  ],
  async run(ctx, input) {
    const f = input.flags;
    const text = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);
    const call = callOf(input.args.action as string, { target: input.args.target, role: input.args.role, by: text(f.by), for: text(f.for) });
    return runAccount(ctx, call, f.verbose === true);
  },
});
