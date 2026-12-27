// homelab bot auto-diagnosis: 심각 경보가 울리면 봇이 올리브에 맡기는 자동 진단을 보고, 잠시 끄고, 다시 켠다.
// 끄기에는 끝나는 시각이 늘 있어(기본 4시간, 상한 24시간) 켜는 것을 잊어도 저절로 다시 켜진다.
// 봇 파드 안의 관리 진입점으로만 하므로 다른 homelab bot 명령처럼 상태 보기까지 --apply에서만 실행한다.
// 진입점의 결과는 읽기 문맥에서 다시 읽을 수 없어 이 실행의 답을 들고 있다가 same으로 낸다.
import { defineCommand, type BotDiagnosisCommand, type BotDiagnosisResult, type BotDiagnosisView, type BotDiagnosisUnreached, type BotDiagnosisWhy, type Observation, type Plan, type Step } from "../core/command";
import { BOT_PAUSE, BOT_PAUSE_DEFAULT, BOT_PAUSE_FORMS, botPauseMinutes, kstSeconds } from "../core/names";
import { CliError, UsageError } from "../core/result";

const SELF = "homelab bot auto-diagnosis";
const ACTION_HELP = [
  { name: "status", about: "지금 켜져 있는지, 꺼져 있으면 언제 다시 켜지는지 보기" },
  { name: "off", target: "[<기간>]", about: `잠시 끄기(기본 ${BOT_PAUSE_DEFAULT}). 이미 꺼져 있으면 끝나는 시각을 지금부터 다시 정함` },
  { name: "on", about: "다시 켜기" },
];
const NOT_USED = "지금은 자동 진단을 쓰지 않는 설정이다. 심각 경보가 울려도 진단하지 않는다";

function commandOf(action: string, duration: string | undefined): BotDiagnosisCommand {
  if (action === "off") {
    const value = duration ?? BOT_PAUSE_DEFAULT;
    if (botPauseMinutes(value) === null) throw new UsageError(`끄는 기간이 너무 길다(${BOT_PAUSE_FORMS})`);
    return { name: "auto-diagnosis", action, duration: value };
  }
  if (duration !== undefined) throw new UsageError("기간은 off에만 준다");
  if (action === "status" || action === "on") return { name: "auto-diagnosis", action };
  throw new UsageError("동작은 status | off | on 중 하나");
}

const TODO: Record<BotDiagnosisCommand["action"], string> = { status: "자동 진단 상태 보기", off: "자동 진단 잠시 끄기", on: "자동 진단 다시 켜기" };
const todo = (cmd: BotDiagnosisCommand) => (cmd.action === "off" ? `${TODO.off}(${cmd.duration.slice(0, -1)}${cmd.duration.endsWith("h") ? "시간" : "분"})` : TODO[cmd.action]);

// 첫 줄이 터미널 요약의 머리다. 배포 스위치가 진단이 아니면 "켜져 있다"고 하지 않는다: 꺼 두지 않았을 뿐 진단은 돌지 않는다.
function describe(result: BotDiagnosisResult, d: BotDiagnosisView): string[] {
  const used = d.mode === "diagnose";
  if (d.until !== null) {
    const head = result === "diagnosis_paused" ? "자동 진단을 잠시 껐다" : "자동 진단이 잠시 꺼져 있다";
    return used ? [head, `${kstSeconds(d.until)}에 저절로 다시 켜진다`] : [head, `잠시 끄기는 ${kstSeconds(d.until)}에 끝난다`, NOT_USED];
  }
  if (result === "diagnosis_resumed") return used ? ["자동 진단을 다시 켰다"] : ["잠시 끄기를 풀었다", NOT_USED];
  if (result === "diagnosis_not_paused") return used ? ["자동 진단은 이미 켜져 있다. 바꾼 것은 없다"] : ["잠시 꺼 둔 것이 없어 바꾼 것은 없다", NOT_USED];
  return used ? ["자동 진단이 켜져 있다"] : [NOT_USED, "잠시 꺼 둔 것은 없다"];
}

const CHECK = `지금 상태를 확인한다: ${SELF} status --apply`;
const LOGS = "잠시 뒤 다시 실행하고, 계속되면 봇 로그를 본다: homelab logs homelab-bot";

function failure(why: BotDiagnosisWhy, cmd: BotDiagnosisCommand): { message: string; next: string } {
  const reading = cmd.action === "status";
  const unsure = reading ? "" : ". 바뀌었는지 모른다";
  switch (why) {
    case "no-pod":
      return { message: "지금 쓸 수 있는 봇이 없다(꺼져 있거나 아직 준비 중이다)", next: "봇이 떴는지 보고 다시 실행한다: homelab status homelab-bot" };
    case "many-pods":
      return { message: "봇이 둘 이상 떠 있어 어느 봇에 보낼지 정하지 못했다", next: "새 버전으로 바뀌는 중일 수 있다. 잠시 뒤 다시 실행한다" };
    case "no-cluster":
      return { message: "클러스터를 읽지 못해 봇이 떠 있는지 모른다", next: "클러스터 연결을 확인한다: homelab doctor" };
    case "pod-changed":
      return { message: "확인한 봇이 그사이 새 봇으로 바뀌었다. 보낸 것은 없다", next: `다시 실행한다: ${SELF} ${cmd.action === "off" ? `off ${cmd.duration}` : cmd.action} --apply` };
    case "old-image":
      return { message: "이 이미지의 봇은 아직 이 명령을 모른다. 바꾼 것은 없다", next: "이 명령을 아는 새 봇 이미지가 배포된 뒤 다시 실행한다" };
    case "unreadable":
      return { message: "봇이 자동 진단을 꺼 두었는지 읽지 못했다. 읽지 못하는 동안은 봇도 진단하지 않는다", next: `값을 새로 적으면 고쳐질 수 있다. 켜기: ${SELF} on --apply, 끄기: ${SELF} off --apply` };
    case "failed":
      return { message: "봇이 이 명령을 처리하지 못했다", next: reading ? LOGS : CHECK };
    case "timeout":
      return { message: `봇이 제때 답하지 않았다${unsure}`, next: reading ? LOGS : CHECK };
    case "no-answer":
      return { message: `봇의 답을 받지 못했거나 알아볼 수 없다${unsure}`, next: reading ? LOGS : CHECK };
    case "expired":
      return { message: `봇이 알린 끝나는 시각이 이미 지났다${reading ? ". 지금도 꺼져 있는지 모른다" : unsure}`, next: CHECK };
    case "wrong-until":
      return { message: `봇이 알린 끝나는 시각이 요청한 기간과 맞지 않는다${unsure}`, next: CHECK };
  }
}

// 끝나는 시각 앞뒤에서는 봇이 꺼져 있다고 답했어도 지금도 그런지 모른다. 상태를 답하지 못했으므로 성공으로 끝내지 않는다.
function ending(mode: BotDiagnosisView["mode"], until: string): { message: string; next: string } {
  const near = `잠시 끄기가 끝나는 시각(${kstSeconds(until)}) 앞뒤 1분 안이라`;
  return {
    message: mode === "diagnose" ? `${near} 자동 진단이 이미 다시 켜졌을 수 있다` : `${near} 이미 끝났을 수 있다. ${NOT_USED}`,
    next: `1분 뒤 다시 본다: ${SELF} status --apply`,
  };
}

export default defineCommand({
  path: ["bot", "auto-diagnosis"],
  summary: "봇의 자동 진단 보기·잠시 끄기·다시 켜기",
  help: {
    about:
      "심각 경보가 새로 울리면 봇이 올리브에 진단을 맡기는 기능을 다룹니다. 끄면 정한 시각에 저절로 다시 켜지고, 이미 맡긴 진단은 거두지 않습니다. 봇 안에서 실행하므로 상태 보기도 --apply가 있어야 실행합니다.",
    examples: [`${SELF} status --apply`, `${SELF} off 2h --apply`, `${SELF} on --apply`],
    related: ["bot"],
    actions: ACTION_HELP,
  },
  kind: "change",
  terminalSummary: true,
  args: [
    { name: "action", required: true, help: "동작(아래 동작 목록)", pattern: /status|off|on/ },
    { name: "duration", required: false, help: `off의 기간(${BOT_PAUSE_FORMS}. 기본 ${BOT_PAUSE_DEFAULT})`, pattern: BOT_PAUSE, forms: BOT_PAUSE_FORMS },
  ],
  flags: [{ name: "verbose", kind: "bool", help: "터미널에서도 단계 표 전체 보기" }],
  async run(ctx, input) {
    const cmd = commandOf(input.args.action as string, input.args.duration);
    // 원인(파드, 결과 이름, 종료 코드)은 터미널 요약에서 빼고 --verbose·--json·파이프에만 싣는다.
    const error = (f: { message: string; next: string }, reason: string) => new CliError(ctx.summary ? f.message : `${f.message} [${reason}]`, f.next);
    const fail = ({ why, reason }: BotDiagnosisUnreached) => error(failure(why, cmd), reason);
    // 실행 기록에 남는 파드. 실행도 이 파드에만 한다.
    let chosen = "";
    let seen: string | null = null;
    let next: string | null = null;
    const step: Step = {
      id: "bot-auto-diagnosis",
      target: todo(cmd),
      async read(c): Promise<Observation> {
        if (seen !== null) return { state: "same", action: "none", detail: seen, warn: seen };
        const found = c.bot.onlyPod();
        if (found.state === "unreached") throw fail(found);
        chosen = found.pod;
        return { state: "differs", action: "update", detail: `실행: ${c.bot.argv(chosen, cmd).join(" ")}` };
      },
      async apply(w) {
        const r = w.bot.autoDiagnosis(cmd, chosen);
        if (r.state === "unreached") throw fail(r);
        if (r.state === "ending") throw error(ending(r.mode, r.until), `until=${r.until}, exit 0`);
        const d = r.diagnosis;
        seen = `결과 ${r.result} (mode=${d.mode}, paused=${d.paused}, until=${d.until ?? "none"})`;
        if (d.paused) next = `${d.mode === "diagnose" ? "지금 다시 켜려면" : "잠시 끄기를 지금 풀려면"}: ${SELF} on --apply`;
        plan.body = describe(r.result, d).join("\n");
      },
    };
    const plan: Plan = {
      command: "bot auto-diagnosis",
      steps: [step],
      next: (status) => (status === "done" ? next : undefined) as string | null,
      summary: {
        names: { "bot-auto-diagnosis": todo(cmd) },
        done: (r) => {
          const [head, ...lines] = (r.body ?? "").split("\n");
          return { head, lines, next };
        },
      },
    };
    return ctx.engine(plan);
  },
});
