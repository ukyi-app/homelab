import { describe, expect, test } from "bun:test";
import { argvFor as infArgv } from "../../src/core/infisical";
import { runEngine } from "../../src/core/engine";
import { renderSummary } from "../../src/core/output";
import { workerHashArgv } from "../../src/core/podops";
import { Secret, revealSecret } from "../../src/core/secret";
import type { BotAdminCommand, BotAdminReport, BotMarker, BotMethod, Plan, ReadCtx, WorkerLane, WriteCtx } from "../../src/core/command";
import type { Input } from "../../src/core/args";
import { FAKE_PROJECT, applyWith, expectNoSecrets, expectPlanReadOnly, infisicalList, kubectlRule, rule, runCli, runCliTty, testCtx, type Resp } from "../harness";
import { folderJson } from "../fixtures/app-add-world/world";
import { API_CHAT, API_TASK, CHAT, FOLDER, POD, TASK, WORKER, hash12, pod, pods } from "../fixtures/bot-account";
import add from "../../src/commands/bot-account-add";
import use from "../../src/commands/bot-account-use";
import list from "../../src/commands/bot-account-list";

// homelab bot account use(봇 COLLEAGUE_SPEC §4.8 "계정 전환", AC-21·AC-22). 경계 S3: 명령 엔진 + 가짜 infisical·kubectl.
// 값 노출(argv·출력)과 plan 부수효과 0은 실제 프로세스(runCli, PATH 스텁)로, 단계 순서(두 레인, 반영 전 해제 없음, 방식 표시와 자격이
// 함께 바뀜)와 재실행은 상태가 있는 가짜 세계(아래 AccountWorld)로 본다. PATH 스텁은 "쓰면 다음 읽기가 바뀌는" 흐름을 볼 수 없다.
// 키 이름과 방식 표시 값은 봇 DECISIONS "C23 API 크레딧 방식" 표 그대로다.

const OLD = { chat: "fakevalue-old-chat-aaaaaaaa", task: "fakevalue-old-task-aaaaaaaa" };
// 레인 모델 중계 Secret(자격)과 작업자 Secret(방식 표시만). 이름은 platform/sandbox 차트 그대로다.
const SUB_SECRET = "model-relay-chat-credential";
const TASK_SECRET = "model-relay-task-credential";
const SUB_MARKER_SECRET = "worker-credential-claude-subscription";
const TASK_MARKER_SECRET = "worker-task-credential-claude-subscription";
// ExternalSecret(platform/sandbox 템플릿 꼴). data는 [Secret 키, Infisical 키]. BEFORE는 중계가 구독 토큰 하나만 옮기는 배포다.
const esJson = (data: [string, string][], extra: object = {}): Resp => ({ stdout: JSON.stringify({ apiVersion: "external-secrets.io/v1", kind: "ExternalSecret",
  spec: { secretStoreRef: { kind: "ClusterSecretStore", name: "infisical-sandbox" }, target: { template: { engineVersion: "v2", mergePolicy: "Merge" } },
    data: data.map(([secretKey, key]) => ({ secretKey, remoteRef: { key } })), ...extra } }) });
const ES_BEFORE: Record<string, [string, string][]> = { [SUB_SECRET]: [["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]],
  [TASK_SECRET]: [["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_TASK"]], [SUB_MARKER_SECRET]: [], [TASK_MARKER_SECRET]: [] };
const ES_AFTER: Record<string, [string, string][]> = {
  [SUB_SECRET]: [...ES_BEFORE[SUB_SECRET]!, ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"], ["CLAUDE_AUTH_METHOD", "CLAUDE_AUTH_METHOD"]],
  [TASK_SECRET]: [...ES_BEFORE[TASK_SECRET]!, ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_TASK"], ["CLAUDE_AUTH_METHOD", "CLAUDE_AUTH_METHOD"]],
  [SUB_MARKER_SECRET]: [["CLAUDE_AUTH_METHOD", "CLAUDE_AUTH_METHOD"]], [TASK_MARKER_SECRET]: [["CLAUDE_AUTH_METHOD", "CLAUDE_AUTH_METHOD"]] };
const esRules = (es: Record<string, [string, string][]>) => [SUB_SECRET, TASK_SECRET, SUB_MARKER_SECRET, TASK_MARKER_SECRET].map((n) =>
  kubectlRule(["-n", "sandbox", "get", "externalsecrets.external-secrets.io", n, "-o", "json"], esJson(es[n]!)));
const planWorld = (account: Record<string, string>, es: Record<string, [string, string][]>) => {
  const secret = (v: string): Resp => ({ stdout: JSON.stringify({ data: { CLAUDE_CODE_OAUTH_TOKEN: Buffer.from(v).toString("base64") } }) });
  return [
    rule(infArgv.folders(FAKE_PROJECT, "/bot-accounts"), { stdout: folderJson("/bot-accounts", ["main"]) }),
    infisicalList(FOLDER, account),
    infisicalList(WORKER, { CLAUDE_CODE_OAUTH_TOKEN: OLD.chat, CLAUDE_CODE_OAUTH_TOKEN_TASK: OLD.task }),
    kubectlRule(["-n", "sandbox", "get", "secret", SUB_SECRET, "-o", "json"], secret(OLD.chat)),
    kubectlRule(["-n", "sandbox", "get", "secret", TASK_SECRET, "-o", "json"], secret(OLD.task)),
    kubectlRule(["-n", "sandbox", "get", "secret", SUB_MARKER_SECRET, "-o", "json"], { stdout: JSON.stringify({ data: {} }) }),
    kubectlRule(["-n", "sandbox", "get", "secret", TASK_MARKER_SECRET, "-o", "json"], { stdout: JSON.stringify({ data: {} }) }),
    ...esRules(es),
    pods(pod()),
  ];
};
const STEPS = ["account-tokens", "worker-mapping", "account-record", "worker-keys", "worker-secrets", "worker-volumes", "worker-old-keys", "bot-account-use"];
describe("bot account use", () => {
  test("plan(runCli): Infisical·Secret 해시와 ExternalSecret 매핑만 읽고 쓰기·exec 0건, 값은 출력에 없다. 지금 배포(구독 토큰만 옮김)에서 구독은 막히지 않는다", async () => {
    const r = await runCli(["bot", "account", "use", "main", "--json"], planWorld({ CLAUDE_CODE_OAUTH_TOKEN: CHAT, CLAUDE_CODE_OAUTH_TOKEN_TASK: TASK }, ES_BEFORE));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r, { secrets: [CHAT, TASK, OLD.chat, OLD.task] });
    expect(r.json.steps.map((s: any) => [s.id, s.state])).toEqual(STEPS.map((id) => [id, ["account-tokens", "worker-mapping"].includes(id) ? "same" : "differs"]));
  });

  test("plan --by api(runCli): ExternalSecret이 API 키·방식 표시를 옮기는 배포면 계정의 API 키 둘과 작업자 키를 해시로만 읽고 쓰기·exec 0건", async () => {
    const r = await runCli(["bot", "account", "use", "main", "--by", "api", "--json"], planWorld({ ANTHROPIC_API_KEY: API_CHAT, ANTHROPIC_API_KEY_TASK: API_TASK }, ES_AFTER));
    expect(r.code).toBe(0);
    expectPlanReadOnly(r, { secrets: [API_CHAT, API_TASK, OLD.chat, OLD.task] });
    expect(r.json.steps.map((s: any) => [s.id, s.state])).toEqual(STEPS.map((id) => [id, ["account-tokens", "worker-mapping"].includes(id) ? "same" : "differs"]));
    expect(JSON.stringify(r.json)).toContain("API 크레딧");
  });

  test("plan --by api(runCli): 지금 배포(ExternalSecret이 구독 토큰만 옮김)면 plan이 그 사실과 sandbox PR 안내로 실패하고 쓰기 0건", async () => {
    const r = await runCli(["bot", "account", "use", "main", "--by", "api", "--json"], planWorld({ ANTHROPIC_API_KEY: API_CHAT, ANTHROPIC_API_KEY_TASK: API_TASK }, ES_BEFORE));
    expect(r.code).toBe(1);
    expectPlanReadOnly(r, { secrets: [API_CHAT, API_TASK, OLD.chat, OLD.task] });
    expect(r.json.status).toBe("failed");
    expect(r.json.error.message).toContain("ANTHROPIC_API_KEY_TASK→ANTHROPIC_API_KEY·CLAUDE_AUTH_METHOD→CLAUDE_AUTH_METHOD를 옮기지 않는다");
    expect(r.json.error.next).toContain("모델 중계·작업자 ExternalSecret");
    expect(r.json.steps.find((s: any) => s.id === "worker-mapping").state).toBe("differs");
  });

  test("터미널 요약(plan 실패): 막힌 확인 단계의 쉬운 이름과 sandbox PR 안내가 보이고 값·kubectl exec 줄은 없다", async () => {
    const r = await runCliTty(["bot", "account", "use", "main", "--by", "api"], planWorld({ ANTHROPIC_API_KEY: API_CHAT, ANTHROPIC_API_KEY_TASK: API_TASK }, ES_BEFORE));
    expect(r.code).toBe(1);
    expect(r.screen).toContain("■  실패: 작업자 설정(ExternalSecret) 확인");
    expect(r.screen).toContain("모델 중계·작업자 ExternalSecret");
    for (const noise of ["admin-main.js", "fakevalue", "레인"]) expect([noise, r.screen.includes(noise)]).toEqual([noise, false]);
  }, 30_000);

  test("터미널 요약(plan): 할 일을 쉬운 말로 잇고 실행 줄을 보인다", async () => {
    const r = await runCliTty(["bot", "account", "use", "main"], planWorld({ CLAUDE_CODE_OAUTH_TOKEN: CHAT, CLAUDE_CODE_OAUTH_TOKEN_TASK: TASK }, ES_BEFORE));
    expect(r.code).toBe(0);
    expect(r.screen).toContain("할 일: 봇 DB의 계정 기록 확인 → 작업자 자격 바꾸기 → 작업자 Secret 동기화 → 모델 중계 두 파드 반영 확인 → API 크레딧 자격 비우기 → 봇의 지금 계정 바꾸기와 멈춘 일 해제");
    expect(r.screen).toContain("다음: homelab bot account use main --apply");
    expect(r.screen).not.toContain("admin-main.js");
  }, 30_000);
});

// ---- 상태가 있는 가짜 세계: Infisical·작업자 Secret(ESO)·작업자 볼륨(kubelet)·봇 DB ----
const MARKER = "CLAUDE_AUTH_METHOD";
// 레인마다 ExternalSecret이 옮기는 키(Secret 키 ← Infisical 키). sandbox 배포(할 일 6) 전에는 구독 토큰 하나뿐이다.
const LANES: { lane: WorkerLane; secret: string; markerSecret: string; before: Record<string, string>; after: Record<string, string> }[] = [
  { lane: "chat", secret: SUB_SECRET, markerSecret: SUB_MARKER_SECRET, before: { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN" },
    after: { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN", ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY", [MARKER]: MARKER } },
  { lane: "task", secret: TASK_SECRET, markerSecret: TASK_MARKER_SECRET, before: { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN_TASK" },
    after: { CLAUDE_CODE_OAUTH_TOKEN: "CLAUDE_CODE_OAUTH_TOKEN_TASK", ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY_TASK", [MARKER]: MARKER } },
];
const FILE: Record<BotMethod, string> = { subscription: "CLAUDE_CODE_OAUTH_TOKEN", api: "ANTHROPIC_API_KEY" };
type Account = { name: string; method: BotMethod; current: boolean };
class AccountWorld {
  infisical = new Map<string, Map<string, string>>();
  secrets = new Map<string, Map<string, string>>();
  volumes = new Map<WorkerLane, Map<string, string>>();
  // sandbox 배포(ExternalSecret이 API 키·방식 표시도 옮김) 뒤인지.
  sandboxApi = false;
  // 볼륨이 Secret을 따라오기까지 남은 확인 횟수(kubelet 지연). 0이면 확인 때 바로 따라온다.
  volumeLag: Record<WorkerLane, number> = { chat: 0, task: 0 };
  // ESO가 이 ExternalSecret을 동기화하지 못한다(예: store 장애).
  esoBroken = new Set<string>();
  // 레인 키를 쓰다 실패한다(Infisical 장애 주입).
  failSet = new Set<string>();
  // ExternalSecret 응답을 바꾼다(매핑 일부만, dataFrom 등). 없으면 sandboxApi에 맞는 LANES 매핑이다.
  esOverride = new Map<string, object>();
  // 동기화 뒤 Secret에 방식 표시가 고른 자격이 없던 순간(작업자가 실행을 거부하는 틈). 비어 있어야 한다.
  gaps: string[] = [];
  accounts: Account[] = [{ name: "main", method: "subscription", current: false }, { name: "main", method: "api", current: false },
    { name: "old", method: "subscription", current: true }];
  log: string[] = [];

  constructor() {
    this.set(FOLDER, "CLAUDE_CODE_OAUTH_TOKEN", CHAT);
    this.set(FOLDER, "CLAUDE_CODE_OAUTH_TOKEN_TASK", TASK);
    this.set(FOLDER, "ANTHROPIC_API_KEY", API_CHAT);
    this.set(FOLDER, "ANTHROPIC_API_KEY_TASK", API_TASK);
    this.set(WORKER, "CLAUDE_CODE_OAUTH_TOKEN", OLD.chat);
    this.set(WORKER, "CLAUDE_CODE_OAUTH_TOKEN_TASK", OLD.task);
    for (const l of LANES) { this.sync(l.secret); this.sync(l.markerSecret); }
    for (const l of LANES) this.volumes.set(l.lane, new Map(this.secrets.get(l.secret)));
  }
  set(path: string, key: string, value: string) {
    if (!this.infisical.has(path)) this.infisical.set(path, new Map());
    this.infisical.get(path)!.set(key, value);
  }
  worker(key: string) { return this.infisical.get(WORKER)!.get(key); }
  // ExternalSecret 동기화. 옮길 원격 키가 하나라도 없으면 Degraded라 Secret을 바꾸지 않는다.
  // 작업자 Secret은 방식 표시 하나만 옮긴다(배포 전 꼴이면 아무것도 옮기지 않는다). 자격이 없어 틈 검사에서 뺀다.
  mapOf(es: string): Record<string, string> {
    const lane = LANES.find((l) => l.secret === es || l.markerSecret === es)!;
    if (es === lane.markerSecret) return this.sandboxApi ? { [MARKER]: MARKER } : {};
    return this.sandboxApi ? lane.after : lane.before;
  }
  sync(es: string) {
    const map = this.mapOf(es);
    const values = Object.entries(map).map(([k, remote]) => [k, this.worker(remote)] as const);
    if (values.some(([, v]) => v === undefined)) return;
    const files = new Map(values as [string, string][]);
    this.secrets.set(es, files);
    if (LANES.some((l) => l.markerSecret === es)) return;
    const method = (files.get(MARKER) ?? "subscription") as BotMethod;
    const cred = files.get(FILE[method]);
    if (cred === undefined || cred === "unset") this.gaps.push(`${es}: ${method} 자격 없음`);
  }
  externalSecret(name: string) {
    if (this.esOverride.has(name)) return this.esOverride.get(name);
    const map = this.mapOf(name);
    return { spec: { data: Object.entries(map).map(([secretKey, key]) => ({ secretKey, remoteRef: { key } })) } };
  }
  admin(cmd: BotAdminCommand): BotAdminReport {
    this.log.push(`admin ${cmd.name === "account" ? cmd.action === "list" ? "account list" : `account ${cmd.action} ${cmd.method}` : cmd.name}`);
    if (cmd.name !== "account") throw new Error("계정 명령만");
    if (cmd.action === "list") return { exit: 0, result: "accounts", state: null, paused: { rate_limit: 0, auth_expired: 0, billing: 0 },
      accounts: this.accounts.map((a) => ({ name: a.name, method: a.method, current: a.current, issuedAt: null, expiresAt: null, limit: null })) };
    if (cmd.action === "use") {
      if (!this.accounts.some((a) => a.name === cmd.account && a.method === cmd.method)) return { exit: 3, result: "unknown_account", state: null };
      for (const a of this.accounts) a.current = a.name === cmd.account && a.method === cmd.method;
      return { exit: 0, result: "switched", state: null, switch: { resumed: 2, waiting: 0, held: null } };
    }
    return { exit: 0, result: "recorded", state: null };
  }
  progress: string[] = [];
  ctx(mode: "plan" | "apply", summary = false): ReadCtx {
    const w = this;
    const infRead = {
      folderExists: (p: string) => w.infisical.has(p),
      valueHash: (p: string, k: string) => { const v = w.infisical.get(p)?.get(k); return v === undefined ? null : hash12(v); },
      getValue: (p: string, k: string) => { const v = w.infisical.get(p)?.get(k); return v === undefined ? null : new Secret(v); },
    };
    const k8s = {
      get: (kind: string, ns: string, name: string) => {
        expect([kind, ns]).toEqual(["externalsecret", "sandbox"]);
        return w.externalSecret(name) ?? null;
      },
      secretHash: (ns: string, name: string, key: string) => {
        expect(ns).toBe("sandbox");
        const v = w.secrets.get(name)?.get(key);
        return v === undefined ? null : hash12(v);
      },
      waitSecret: (ns: string, name: string, key: string, want: { hash: string }) => k8s.secretHash(ns, name, key) === want.hash,
    };
    const bot = { pod: () => POD, argv: (_pod: string, cmd: BotAdminCommand) => ["admin", JSON.stringify(cmd)] };
    const ctx: any = { mode, json: !summary, summary, line: "homelab bot account use main", k8s, infisical: infRead, bot, progress: (l: string) => w.progress.push(l) };
    ctx.engine = (plan: Plan) => runEngine(ctx, plan, () => ({ w: w.write(ctx), revoke() {} }));
    return ctx as ReadCtx;
  }
  write(ctx: any): WriteCtx {
    const w = this;
    return {
      ...ctx,
      infisical: { ...ctx.infisical,
        setValue(p: string, k: string, v: Secret) {
          if (w.failSet.has(k)) throw new Error(`Infisical ${p}/${k} 쓰기 실패`);
          w.log.push(`set ${p}/${k}`);
          w.set(p, k, revealSecret(v));
        },
        setMarker(p: string, k: string, v: BotMarker) {
          if (w.failSet.has(k)) throw new Error(`Infisical ${p}/${k} 쓰기 실패`);
          w.log.push(`mark ${p}/${k}=${v}`);
          w.set(p, k, v);
        } },
      k8s: { ...ctx.k8s, forceSync(ns: string, es: string) {
        w.log.push(`forceSync ${ns}/${es}`);
        if (!w.esoBroken.has(es)) w.sync(es);
      } },
      bot: { ...ctx.bot, admin: (cmd: BotAdminCommand) => w.admin(cmd), waitWorkerCredentials(want: Record<WorkerLane, string>, _timeout: number, method: BotMethod) {
        w.log.push(`waitWorkerCredentials ${method}`);
        const seen = { chat: false, task: false };
        for (const l of LANES) {
          if (w.volumeLag[l.lane] > 0) { w.volumeLag[l.lane]--; continue; }
          const files = new Map(w.secrets.get(l.secret)!);
          w.volumes.set(l.lane, files);
          const marker = files.get(MARKER);
          const markerOk = method === "api" ? marker === "api" : marker === undefined || marker === "subscription";
          const file = files.get(FILE[method]);
          seen[l.lane] = file !== undefined && hash12(file) === want[l.lane] && markerOk;
        }
        return seen;
      } },
    } as unknown as WriteCtx;
  }
}
const input = (args: Record<string, string>, flags: Record<string, unknown> = {}): Input => ({ args, flags } as unknown as Input);
const runUse = (w: AccountWorld, by?: BotMethod) => use.run(w.ctx("apply"), input({ name: "main" }, by ? { by } : {}));
// 새 방식 자격 → 방식 표시(반영 확인 전)와 옛 방식 자격 비움(반영 확인 뒤)은 다른 단계다.
const SUB_NEW = [`set ${WORKER}/CLAUDE_CODE_OAUTH_TOKEN`, `set ${WORKER}/CLAUDE_CODE_OAUTH_TOKEN_TASK`, `mark ${WORKER}/${MARKER}=subscription`];
const SUB_CLEAR = [`mark ${WORKER}/ANTHROPIC_API_KEY=unset`, `mark ${WORKER}/ANTHROPIC_API_KEY_TASK=unset`];
const API_NEW = [`set ${WORKER}/ANTHROPIC_API_KEY`, `set ${WORKER}/ANTHROPIC_API_KEY_TASK`, `mark ${WORKER}/${MARKER}=api`];
const API_CLEAR = [`mark ${WORKER}/CLAUDE_CODE_OAUTH_TOKEN=unset`, `mark ${WORKER}/CLAUDE_CODE_OAUTH_TOKEN_TASK=unset`];
// 옛 자격 비움 뒤에는 자격을 옮기는 중계 Secret만, 새 자격 동기화 때는 방식 표시를 든 작업자 Secret도 함께 동기화한다.
const SYNCS = [`forceSync sandbox/${SUB_SECRET}`, `forceSync sandbox/${TASK_SECRET}`];
const ALL_SYNCS = [`forceSync sandbox/${SUB_SECRET}`, `forceSync sandbox/${SUB_MARKER_SECRET}`, `forceSync sandbox/${TASK_SECRET}`, `forceSync sandbox/${TASK_MARKER_SECRET}`];

describe("bot account use 흐름(가짜 세계)", () => {
  const subHashes = (w: AccountWorld) => LANES.map((l) => w.secrets.get(l.secret)!.get(FILE.subscription));

  test("대화용·작업용이 같은 토큰(로그인 한 번으로 등록)이어도 Secret 해시·두 파드 지문 확인이 그대로 돌고 끝난다", async () => {
    const w = new AccountWorld();
    w.set(FOLDER, "CLAUDE_CODE_OAUTH_TOKEN_TASK", CHAT);
    const r = await runUse(w);
    expect(r.status).toBe("done");
    expect(w.log).toEqual(["admin account list", ...SUB_NEW, ...ALL_SYNCS, "waitWorkerCredentials subscription", ...SUB_CLEAR, "admin account use subscription"]);
    expect([w.volumes.get("chat")!.get(FILE.subscription), w.volumes.get("task")!.get(FILE.subscription)]).toEqual([CHAT, CHAT]);
    expect(w.gaps).toEqual([]);
  });

  test("터미널 요약(전환 성공): 지금 계정·반영 확인·해제 건수 몇 줄이고, 진행 줄은 무엇을 얼마나 기다리는지 쉬운 말로 보인다", async () => {
    const w = new AccountWorld();
    const r = await use.run(w.ctx("apply", true), input({ name: "main" }));
    expect(r.status).toBe("done");
    expect(r.summary).toEqual({ head: "지금 계정: main(구독)", lines: ["모델 중계 두 파드에 새 자격 반영을 확인했다", "멈춘 일 2건 해제 · 아직 대기 0건"], next: null });
    expect(w.progress).toEqual(["봇 DB의 계정 기록 확인", "작업자 자격 바꾸기", "작업자 Secret 동기화를 기다린다(최대 2분 30초)",
      "모델 중계 두 파드에 새 자격이 반영되길 기다린다(보통 1분 안팎, 최대 3분)", "API 크레딧 자격을 비우고 동기화를 기다린다(최대 2분 30초)", "봇의 지금 계정 바꾸기와 멈춘 일 해제"]);
    const text = renderSummary(r);
    for (const noise of ["kubectl", "admin-main.js", "worker-keys", "레인", "fakevalue"]) expect([noise, text.includes(noise)]).toEqual([noise, false]);
    expect(text).toContain("◆  지금 계정: main(구독)\n│  모델 중계 두 파드에 새 자격 반영을 확인했다\n│  멈춘 일 2건 해제 · 아직 대기 0건\n");
  });

  test("터미널 요약(전환 실패): 실패한 단계의 쉬운 이름·원인·다음 행동이 보이고 해제는 하지 않았다", async () => {
    const w = new AccountWorld();
    w.volumeLag.task = 99;
    const r = await use.run(w.ctx("apply", true), input({ name: "main" }));
    expect(r.status).toBe("failed");
    expect(r.summary).toEqual({ head: "실패: 모델 중계 두 파드 반영 확인", lines: ["작업용 모델 중계에 180초 안에 반영되지 않았다. 멈춘 일은 해제하지 않았다"],
      next: "kubectl -n sandbox get pods로 모델 중계 파드(model-relay-chat·model-relay-task)를 보고 같은 명령을 다시 실행한다(된 단계는 건너뛴다)" });
    expect(renderSummary(r)).toContain("■  실패: 모델 중계 두 파드 반영 확인\n");
  });

  test("요약 모드가 아니면(--json·--verbose·파이프) 결과에 summary가 없고 진행 줄은 지금 꼴(번호 id: 설명)이다", async () => {
    const w = new AccountWorld();
    const r = await runUse(w);
    expect(r.summary).toBeUndefined();
    expect(w.progress[0]).toStartWith("3/8 account-record: ");
  });

  test("지금 배포(ExternalSecret이 구독 토큰만 옮김)에서 구독: 두 레인 자격 →방식 표시 → 동기화 → 볼륨 확인 → API 자리 비움 → 해제 순서로 끝난다", async () => {
    const w = new AccountWorld();
    const r = await runUse(w);
    expect(r.status).toBe("done");
    // API 키를 옮기지 않는 Secret이라 비움 뒤 동기화할 것이 없다.
    expect(w.log).toEqual(["admin account list", ...SUB_NEW, ...ALL_SYNCS, "waitWorkerCredentials subscription", ...SUB_CLEAR, "admin account use subscription"]);
    expect([w.volumes.get("chat")!.get(FILE.subscription), w.volumes.get("task")!.get(FILE.subscription)]).toEqual([CHAT, TASK]);
    expect(w.volumes.get("chat")!.has(MARKER)).toBe(false);
    expect(w.gaps).toEqual([]);
    expect(w.accounts.find((a) => a.current)).toEqual({ name: "main", method: "subscription", current: true });
    expect(r.notes.join("\n")).toContain("switched · 해제 2건 · 아직 대기 0건");
    expectNoSecrets({ stdout: JSON.stringify(r), calls: [] });
  });

  test("--by api(배포 뒤): API 키 둘 → 방식 표시 api → 동기화 → 볼륨 확인 뒤에만 구독 토큰을 비우고 다시 동기화한다. 자격 없는 순간이 없다", async () => {
    const w = new AccountWorld();
    w.sandboxApi = true;
    const r = await runUse(w, "api");
    expect(r.status).toBe("done");
    expect(w.log).toEqual(["admin account list", ...API_NEW, ...ALL_SYNCS, "waitWorkerCredentials api", ...API_CLEAR, ...SYNCS, "admin account use api"]);
    expect(["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_TASK", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_TASK", MARKER].map((k) => w.worker(k)))
      .toEqual([API_CHAT, API_TASK, "unset", "unset", "api"]);
    for (const l of LANES) expect(Object.fromEntries(w.secrets.get(l.secret)!)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "unset",
      ANTHROPIC_API_KEY: l.lane === "chat" ? API_CHAT : API_TASK, [MARKER]: "api" });
    expect(w.gaps).toEqual([]);
    expect(w.accounts.find((a) => a.current)).toEqual({ name: "main", method: "api", current: true });
    expectNoSecrets({ stdout: JSON.stringify(r), calls: [] }, [API_CHAT, API_TASK, CHAT, TASK]);
    // 구독으로 돌아가면 그 반대다: 구독 토큰이 볼륨에 들어온 것을 본 뒤에만 API 키를 비운다.
    w.log = [];
    const back = await runUse(w);
    expect(back.status).toBe("done");
    expect(w.log).toEqual(["admin account list", ...SUB_NEW, ...ALL_SYNCS, "waitWorkerCredentials subscription", ...SUB_CLEAR, ...SYNCS, "admin account use subscription"]);
    for (const l of LANES) expect(Object.fromEntries(w.secrets.get(l.secret)!)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: l.lane === "chat" ? CHAT : TASK,
      ANTHROPIC_API_KEY: "unset", [MARKER]: "subscription" });
    expect(w.gaps).toEqual([]);
  });

  test("--by api인데 ExternalSecret이 API 키·방식 표시를 옮기지 않으면(sandbox PR 전) Infisical에 아무것도 쓰지 않고 실패하며 구독 토큰 해시가 그대로다", async () => {
    const w = new AccountWorld();
    const before = subHashes(w);
    const r = await runUse(w, "api");
    expect(r.status).toBe("failed");
    expect(r.error?.message).toContain("CLAUDE_AUTH_METHOD→CLAUDE_AUTH_METHOD");
    expect(r.error?.next).toContain("모델 중계·작업자 ExternalSecret");
    expect(w.log).toEqual([]);
    expect([w.worker("CLAUDE_CODE_OAUTH_TOKEN"), w.worker("CLAUDE_CODE_OAUTH_TOKEN_TASK"), w.worker(MARKER)]).toEqual([OLD.chat, OLD.task, undefined]);
    // ESO가 주기 동기화해도 Secret은 그대로다(쓴 것이 없다).
    for (const l of LANES) w.sync(l.secret);
    expect(subHashes(w)).toEqual(before);
    expect(w.gaps).toEqual([]);
  });

  test("ExternalSecret 매핑이 일부만 있거나(방식 표시 없음) dataFrom처럼 판정할 수 없는 모양이면 쓰지 않고 실패한다", async () => {
    const partial = new AccountWorld();
    partial.sandboxApi = true;
    partial.esOverride.set(LANES[1]!.secret, { spec: { data: Object.entries(LANES[1]!.after).filter(([k]) => k !== MARKER).map(([secretKey, key]) => ({ secretKey, remoteRef: { key } })) } });
    const a = await runUse(partial, "api");
    expect(a.status).toBe("failed");
    expect(a.error?.message).toContain("작업용 model-relay-task-credential");
    expect(partial.log).toEqual([]);
    const shaped = new AccountWorld();
    shaped.sandboxApi = true;
    shaped.esOverride.set(LANES[0]!.secret, { spec: { dataFrom: [{ find: { path: "/" } }], data: [] } });
    const b = await runUse(shaped, "api");
    expect(b.status).toBe("failed");
    expect(b.error?.message).toContain("판정하지 못한다");
    expect(shaped.log).toEqual([]);
    const gone = new AccountWorld();
    gone.esOverride.set(LANES[0]!.secret, null as unknown as object);
    const c = await runUse(gone);
    expect(c.status).toBe("failed");
    expect(c.error?.message).toContain("ExternalSecret이 없다");
    expect(gone.log).toEqual([]);
  });

  test("--by api인데 작업자 ExternalSecret이 방식 표시를 옮기지 않으면 쓰지 않고 실패한다(작업자가 구독 자리 이름을 넣어 중계가 거절한다)", async () => {
    const w = new AccountWorld();
    w.sandboxApi = true;
    w.esOverride.set(TASK_MARKER_SECRET, { spec: { data: [] } });
    const r = await runUse(w, "api");
    expect(r.status).toBe("failed");
    expect(r.error?.message).toContain(`작업용 ${TASK_MARKER_SECRET}이 CLAUDE_AUTH_METHOD→CLAUDE_AUTH_METHOD를 옮기지 않는다`);
    expect(w.log).toEqual([]);
  });

  test("작업자 Secret의 방식 표시가 바뀌지 않으면(ESO 실패) 중계 반영 확인·자격 비움·해제로 넘어가지 않는다", async () => {
    const w = new AccountWorld();
    w.sandboxApi = true;
    for (const l of LANES) w.sync(l.markerSecret);
    w.esoBroken.add(SUB_MARKER_SECRET);
    const r = await runUse(w, "api");
    expect(r.status).toBe("failed");
    expect(r.steps.find((s) => s.id === "worker-secrets")?.result).not.toBe("applied");
    expect(w.log).not.toContain("waitWorkerCredentials api");
    expect(w.log.some((l) => API_CLEAR.includes(l) || l.startsWith("admin account use"))).toBe(false);
  });

  test("방식 표시 쓰기가 실패하면 동기화·해제로 넘어가지 않고 구독 토큰도 비우지 않으며, 다시 실행하면 이어 쓴다", async () => {
    const w = new AccountWorld();
    w.sandboxApi = true;
    w.failSet.add(MARKER);
    const first = await runUse(w, "api");
    expect(first.status).toBe("failed");
    expect(w.log).toEqual(["admin account list", ...API_NEW.slice(0, 2)]);
    expect(w.worker("CLAUDE_CODE_OAUTH_TOKEN")).toBe(OLD.chat);
    w.failSet.clear();
    w.log = [];
    const again = await runUse(w, "api");
    expect(again.status).toBe("done");
    expect(w.log.filter((l) => l.startsWith("set ") || l.startsWith("mark "))).toEqual([...API_NEW, ...API_CLEAR]);
    expect(w.gaps).toEqual([]);
  });

  test("옛 자격 비우기가 실패해도 작업자는 방식 표시대로 새 자격으로 돌 수 있고(자격 둘이 보이는 틈) 해제는 하지 않으며, 다시 실행하면 비우고 해제한다", async () => {
    const w = new AccountWorld();
    w.sandboxApi = true;
    w.failSet.add("CLAUDE_CODE_OAUTH_TOKEN");
    const first = await runUse(w, "api");
    expect(first.status).toBe("failed");
    expect(w.log.some((l) => l.startsWith("admin account use"))).toBe(false);
    for (const l of LANES) expect(Object.fromEntries(w.volumes.get(l.lane)!)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: l.lane === "chat" ? OLD.chat : OLD.task,
      ANTHROPIC_API_KEY: l.lane === "chat" ? API_CHAT : API_TASK, [MARKER]: "api" });
    w.failSet.clear();
    w.log = [];
    const again = await runUse(w, "api");
    expect(again.status).toBe("done");
    expect(w.log).toEqual(["admin account list", "waitWorkerCredentials api", ...API_CLEAR, ...SYNCS, "admin account use api"]);
    expect(w.gaps).toEqual([]);
  });

  test("작업 레인 볼륨이 기한 안에 따라오지 않으면 옛 자격을 비우지 않고 해제하지 않으며, 다시 실행하면 된 단계는 건너뛰고 이어서 비우고 해제한다", async () => {
    const w = new AccountWorld();
    w.volumeLag.task = 1;
    const first = await runUse(w);
    expect(first.status).toBe("failed");
    expect(first.error?.message).toContain("작업용 모델 중계에");
    expect(w.log).not.toContain("admin account use subscription");
    expect(w.log.some((l) => SUB_CLEAR.includes(l))).toBe(false);
    expect(w.accounts.find((a) => a.current)?.name).toBe("old");
    w.log = [];
    const again = await runUse(w);
    expect(again.status).toBe("done");
    expect(w.log).toEqual(["admin account list", "waitWorkerCredentials subscription", ...SUB_CLEAR, "admin account use subscription"]);
  });

  test("작업 레인 키 쓰기가 실패하면 동기화·해제로 넘어가지 않고, 다시 실행하면 남은 레인을 이어 쓴다(한 레인만 바뀐 채 해제 없음)", async () => {
    const w = new AccountWorld();
    w.failSet.add("CLAUDE_CODE_OAUTH_TOKEN_TASK");
    const first = await runUse(w);
    expect(first.status).toBe("failed");
    expect(w.log).toEqual(["admin account list", `set ${WORKER}/CLAUDE_CODE_OAUTH_TOKEN`]);
    expect(w.secrets.get(SUB_SECRET)!.get("CLAUDE_CODE_OAUTH_TOKEN")).toBe(OLD.chat);
    w.failSet.clear();
    w.log = [];
    const again = await runUse(w);
    expect(again.status).toBe("done");
    expect(w.log.filter((l) => l.startsWith("set ") || l.startsWith("mark "))).toEqual([...SUB_NEW, ...SUB_CLEAR]);
    expect(w.log.at(-1)).toBe("admin account use subscription");
  });

  test("ESO가 Secret을 바꾸지 못하면 볼륨 확인·자격 비움·해제로 넘어가지 않는다", async () => {
    const w = new AccountWorld();
    w.sandboxApi = true;
    w.esoBroken.add(TASK_SECRET);
    const r = await runUse(w, "api");
    expect(r.status).toBe("failed");
    expect(w.log).not.toContain("waitWorkerCredentials api");
    expect(w.log.some((l) => API_CLEAR.includes(l))).toBe(false);
    expect(w.log.some((l) => l.startsWith("admin account use"))).toBe(false);
    expect(w.secrets.get(TASK_SECRET)!.get(FILE.subscription)).toBe(OLD.task);
  });

  test("계정 폴더에 그 방식의 레인 값이 하나라도 없거나 봇 DB에 그 방식의 기록이 없으면 작업자 키를 바꾸지 않는다", async () => {
    const missing = new AccountWorld();
    missing.infisical.get(FOLDER)!.delete("CLAUDE_CODE_OAUTH_TOKEN_TASK");
    const a = await runUse(missing);
    expect(a.status).toBe("failed");
    expect(a.error?.next).toBe("homelab bot account add main");
    expect(missing.log).toEqual([]);
    const apiMissing = new AccountWorld();
    apiMissing.sandboxApi = true;
    apiMissing.infisical.get(FOLDER)!.delete("ANTHROPIC_API_KEY_TASK");
    const b = await runUse(apiMissing, "api");
    expect(b.status).toBe("failed");
    expect(b.error?.next).toBe("homelab bot account add main --by api");
    expect(apiMissing.log).toEqual([]);
    const unknown = new AccountWorld();
    unknown.sandboxApi = true;
    unknown.accounts = [{ name: "main", method: "subscription", current: false }, { name: "old", method: "subscription", current: true }];
    const c = await runUse(unknown, "api");
    expect(c.status).toBe("failed");
    expect(unknown.log).toEqual(["admin account list"]);
    expect(unknown.worker("CLAUDE_CODE_OAUTH_TOKEN")).toBe(OLD.chat);
  });

  test("이미 그 계정이면 자격 단계는 건너뛰고 지문 확인 뒤 해제만 다시 한다(같은 계정에서 푼 결제 멈춤의 해제 경로)", async () => {
    const w = new AccountWorld();
    await runUse(w);
    w.log = [];
    const again = await runUse(w);
    expect(again.status).toBe("done");
    expect(w.log).toEqual(["admin account list", "waitWorkerCredentials subscription", "admin account use subscription"]);
  });
});

describe("작업자 자격 지문 대기(core botWrite.waitWorkerCredentials)", () => {
  const line = (v: string, file: string) => `${new Bun.CryptoHasher("sha256").update(v).digest("hex")}  /run/model-relay-credential/${file}\n`;
  const sum = (v: string, marker?: string) => ({ stdout: line(v, "CLAUDE_CODE_OAUTH_TOKEN") + (marker === undefined ? "" : line(marker, "CLAUDE_AUTH_METHOD")),
    ...(marker === undefined ? { code: 1, stderr: "sha256sum: /run/model-relay-credential/CLAUDE_AUTH_METHOD: No such file or directory" } : {}) });
  const apiSum = (v: string, marker?: string) => ({ stdout: line(v, "ANTHROPIC_API_KEY") + (marker === undefined ? "" : line(marker, "CLAUDE_AUTH_METHOD")) });
  const want = { chat: hash12(CHAT), task: hash12(TASK) };
  test("exec가 죽거나(정리 sweep) 옛 값이면 다시 보고, 두 레인이 맞으면 끝난다. 방식 표시 파일이 없는 구독(sandbox 배포 전)도 맞다", async () => {
    const { ctx, calls } = testCtx("apply", [
      rule(workerHashArgv("chat", "subscription"), sum(CHAT)),
      rule(workerHashArgv("task", "subscription"), [{ code: 137, stderr: "command terminated with exit code 137" }, sum(OLD.task), sum(TASK, "subscription")]),
    ], { env: { HOMELAB_TEST_POLL_MS: "10" } });
    const { value } = await applyWith(ctx, (w) => w.bot.waitWorkerCredentials(want, 5, "subscription"));
    expect(value).toEqual({ chat: true, task: true });
    expect(calls().calls.map((c) => c.argv[4])).toEqual(["deploy/model-relay-chat", "deploy/model-relay-task", "deploy/model-relay-task", "deploy/model-relay-task"]);
  });
  test("기한 안에 맞지 않은 레인은 false다. 구독인데 방식 표시가 api인 레인도 false다", async () => {
    const { ctx } = testCtx("apply", [rule(workerHashArgv("chat", "subscription"), sum(CHAT)), rule(workerHashArgv("task", "subscription"), sum(TASK, "api"))], { env: { HOMELAB_TEST_POLL_MS: "200" } });
    const { value } = await applyWith(ctx, (w) => w.bot.waitWorkerCredentials(want, 1, "subscription"));
    expect(value).toEqual({ chat: true, task: false });
    await expect(applyWith(ctx, (w) => w.bot.waitWorkerCredentials({ chat: "x", task: want.task }, 1, "subscription"))).rejects.toThrow("sha256 앞 12자");
  });
  test("API 방식은 API 키 파일과 방식 표시 api가 함께 맞아야 한다(표시가 없거나 subscription이면 false)", async () => {
    const apiWant = { chat: hash12(API_CHAT), task: hash12(API_TASK) };
    const { ctx } = testCtx("apply", [rule(workerHashArgv("chat", "api"), apiSum(API_CHAT, "api")), rule(workerHashArgv("task", "api"), [apiSum(API_TASK, "subscription"), apiSum(API_TASK)])], { env: { HOMELAB_TEST_POLL_MS: "200" } });
    const { value } = await applyWith(ctx, (w) => w.bot.waitWorkerCredentials(apiWant, 1, "api"));
    expect(value).toEqual({ chat: true, task: false });
  });
});

describe("bot account add·list 문맥", () => {
  test("add·list 명령은 등록 표의 경로와 같다", () => {
    expect([add.path, use.path, list.path]).toEqual([["bot", "account", "add"], ["bot", "account", "use"], ["bot", "account", "list"]]);
  });
  test("자격 지문 확인 argv는 sandbox ns의 모델 중계 두 Deployment, 컨테이너 relay, 고정 파일(방식의 자격·방식 표시)만 본다", () => {
    expect(workerHashArgv("chat", "subscription")).toEqual(["kubectl", "-n", "sandbox", "exec", "deploy/model-relay-chat", "-c", "relay", "--request-timeout=20s", "--", "sha256sum",
      "/run/model-relay-credential/CLAUDE_CODE_OAUTH_TOKEN", "/run/model-relay-credential/CLAUDE_AUTH_METHOD"]);
    expect(workerHashArgv("task", "api").slice(4)).toEqual(["deploy/model-relay-task", "-c", "relay", "--request-timeout=20s", "--", "sha256sum",
      "/run/model-relay-credential/ANTHROPIC_API_KEY", "/run/model-relay-credential/CLAUDE_AUTH_METHOD"]);
  });
});
