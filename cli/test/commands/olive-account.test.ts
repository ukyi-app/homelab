// homelab olive account. 실제 클러스터·감독에 닿지 않는다: kubectl은 PATH 스텁이고, 감독의 답은 olive 관리 진입점이 내는 줄(client.ts exitFor)을 글자 그대로 둔 가짜다.
import { describe, expect, test } from "bun:test";
import { expectNoSecrets, expectPlanReadOnly, kubectlRule, rule, runCli, runCliTty, type Resp, type Rule } from "../harness";

const POD = "supervisor-7c9d8f6b5-x2k4q";
const RS = "supervisor-7c9d8f6b5";
const DEPLOY_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RS_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SELECTOR = "app.kubernetes.io/name=olive,app.kubernetes.io/component=supervisor,homelab.ukyi.app/olive-target=supervisor";
const MAIN_LATER = "지금 대화는 그대로다. 계정이 막혀 멈춘 대화면 곧, 아니면 늦어도 다음 새벽 4시 교체 뒤에 넘어간다";
const PIN = "--context=homelab";
const CURRENT = ["kubectl", "config", "current-context"];
const ENTRY = ["kubectl", PIN, "-n", "olive-control", "exec", POD, "-c", "supervisor", "--request-timeout=20s", "--", "bun", "src/main/admin.ts"];
const TARGET = `대상: 문맥 homelab, 감독 파드 olive-control/${POD}`;
const CANARY = "canary-raw-output-7f3a";
const LIST = "homelab olive account list --apply";
const RECORD_ONLY = "모델 계정이 바뀌지 않는 역할(계정은 계산한 값이고, 직접 골라도 모델의 자격은 그대로다)";
const MAIN_REPICK = "지금 대화는 그대로다. 다음 새 대화를 열 때 계정을 다시 고르고, 본체에 거절이 남아 있으면 계속 기다린다";
const MAY_KEEP = "  본체는 쓰던 계정을 이어 쓰거나, 계정을 바꾼 지 얼마 안 되면 잠시 기다릴 수 있다";
const PICKED = "  본체에 직접 고른 계정은 기한 안에 새 대화가 열릴 때 쓰인다";
const BY_DEPLOY = "계정을 여기서 고르지 않고, 켜져 있으면 배포 설정에 정한 계정으로 돈다";
const NOT_SWITCHING = "지금 감독은 직접 고른 계정을 기록만 하고 실행에는 반영하지 않는다";

const NO_EXPIRY = "이 올리브는 만료일을 알려 주지 않는다";

const json = (x: unknown): Resp => ({ stdout: JSON.stringify(x) });
const line = (x: unknown): Resp => ({ stdout: `${JSON.stringify(x)}\n` });
const owner = (kind: string, name: string, uid: string) => [{ apiVersion: "apps/v1", kind, name, uid, controller: true }];
const supPod = { apiVersion: "v1", kind: "Pod", metadata: { name: POD, namespace: "olive-control", uid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "supervisor", "homelab.ukyi.app/olive-target": "supervisor" }, ownerReferences: owner("ReplicaSet", RS, RS_UID) }, spec: { containers: [{ name: "supervisor" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } };
const supervisor = (pods: Resp = json({ kind: "List", metadata: {}, items: [supPod] }), context = "homelab"): Rule[] => [
  rule(CURRENT, { stdout: `${context}\n` }),
  kubectlRule([`--context=${context}`, "-n", "olive-control", "get", "pods", "-l", SELECTOR, "-o", "json"], pods),
  kubectlRule([`--context=${context}`, "-n", "olive-control", "get", "deployments.apps", "supervisor", "-o", "json"], json({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "supervisor", namespace: "olive-control", uid: DEPLOY_UID } })),
  kubectlRule([`--context=${context}`, "-n", "olive-control", "get", "replicasets.apps", RS, "-o", "json"], json({ apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: RS, namespace: "olive-control", uid: RS_UID, ownerReferences: owner("Deployment", "supervisor", DEPLOY_UID) } })),
];
const exit = (text: string, code = 1): Resp => ({ code, stderr: `olive admin: ${text}\ncommand terminated with exit code ${code}\n` });
const refused = (word: string) => exit(`감독이 요청을 거절했다(${word})`);
const run = (args: string[], words: string[], resp: Resp) => runCli(["olive", "account", ...args, "--apply", "--json"], [...supervisor(), rule([...ENTRY, ...words], resp)]);
const execs = (r: { calls: { argv: string[] }[] }) => r.calls.filter((c) => c.argv.includes("exec")).map((c) => c.argv);

const AT = Date.parse("2026-12-27T01:00:00Z");
const RECHECK = Date.parse("2026-12-27T05:30:00Z");
const UNTIL = Date.parse("2026-12-28T01:00:00Z");
const account = (o: Record<string, unknown> = {}) => ({ account: "claude-work", method: "subscription", registered: true, enabled: true, state: "none", cause: null, seenAt: null, recheckAt: null, lastSuccessAt: null, waits: [], ...o });
const seat = (name: string, o: Record<string, unknown> = {}) => ({ seat: name, next: null, idle: "no_candidate", manual: "none", pick: null, ...o });
const ref = (name: string, method = "subscription") => ({ account: name, method });
const accountsDoc = (o: Record<string, unknown> = {}) => ({ schema: "olive-accounts/v1", at: AT, source: "file", switching: true, creditsEnabled: false, accounts: [account()], seats: [seat("orchestrator", { next: ref("claude-work"), idle: null })], omitted: 0, ...o });
// v2: 맨 위의 switching이 없고 역할 줄마다 있다.
const accountsV2 = (seats: Record<string, unknown>[], o: Record<string, unknown> = {}) => {
  const { switching: _, ...rest } = accountsDoc();
  return { ...rest, schema: "olive-accounts/v2", seats, ...o };
};
const action = (outcome: string, o: Record<string, unknown> = {}) => ({ schema: "olive-account-action/v1", outcome, account: null, method: null, seat: null, until: null, effect: null, switching: true, ...o });
const picked = (o: Record<string, unknown> = {}) => action("picked", { ...ref("claude-sub"), seat: "orchestrator", until: UNTIL, effect: "used", ...o });

const USE = ["use", "claude-sub", "main"];
const USE_WORDS = ["account-use", "claude-sub", "subscription", "orchestrator", "1440"];
const RESUME_WORDS = ["account-resume", "claude-sub", "diagnosis"];

// CLI의 동작과 감독 명령의 짝. 감독 쪽은 olive src/supervisor/admin/protocol.ts의 ACCOUNT_FIELDS 차례다.
const PAIRS: [string[], string[]][] = [
  [["list"], ["accounts"]],
  [["status", "claude-sub"], ["account-status", "claude-sub"]],
  [USE, USE_WORDS],
  [["use", "claude-sub", "diagnosis", "--by", "api", "--for", "90m"], ["account-use", "claude-sub", "api_key", "diagnosis", "90"]],
  [["auto", "main"], ["account-auto", "orchestrator"]],
  [["unlock", "claude-work"], ["account-unlock", "claude-work", "subscription"]],
  [["resume", "claude-sub", "diagnosis"], RESUME_WORDS],
];

describe("olive account 계획", () => {
  test("여섯 동작 모두 --apply 없이는 실행하지 않고, 보낼 줄만 보인다", async () => {
    for (const [args, words] of PAIRS) {
      const r = await runCli(["olive", "account", ...args, "--json"], supervisor());
      expect([args, r.code, r.json.status]).toEqual([args, 0, "pending"]);
      expectPlanReadOnly(r);
      expect(execs(r)).toEqual([]);
      expect(r.json.body).toContain(`실행: ${[...ENTRY, ...words].join(" ")}`);
      expect(r.json.body).toContain(TARGET);
      expect(r.json.next).toBe(`homelab olive account ${args.join(" ")} --apply`);
    }
  });

  test("고르기의 계획은 언제까지인지, 이미 시작한 일이 그대로임, 언제 쓰이는지의 조건을 말한다", async () => {
    for (const [flags, span] of [[[], "24시간이 지나면"], [["--for", "30m"], "30분이 지나면"], [["--for", "7d"], "7일이 지나면"]] as const) {
      const r = await runCli(["olive", "account", ...USE, ...flags, "--json"], supervisor());
      expect(r.json.body).toContain(`${span} 자동 순서로 돌아간다`);
      expect(r.json.body).toContain("이미 시작한 대화나 진단은 그대로다. 계정 바꾸기를 켠 감독이고 그 계정이 막혀 있지 않을 때만 다음 실행부터 쓴다");
    }
  });
});

describe("olive account 문맥 이름", () => {
  // [문맥, 대상 줄에 보이는 꼴, 화면 어디에도 나오면 안 되는 글자]
  const HIDDEN = "대상: 문맥 이름은 가림(이메일이 들어 있다)";
  const cases: [string, string, string][] = [
    ["test-user@example.invalid", HIDDEN, "test-user"],
    ["prod/test-user@example.invalid:6443", HIDDEN, "example.invalid"],
    ["test-user＠example.invalid", HIDDEN, "test-user"],
    ["a\u202eb", '대상: 문맥 "a\\u{202e}b"', "\u202e"],
  ];
  const list = json({ kind: "List", metadata: {}, items: [supPod] });

  test("이메일과 보이지 않는 글자는 계획과 결과의 어느 출력에도 없고, 부르는 문맥은 그대로다", async () => {
    for (const [context, shown, banned] of cases) {
      const pin = `--context=${context}`;
      const rules = [...supervisor(list, context), rule(["kubectl", pin, ...ENTRY.slice(2), ...USE_WORDS], line(picked()))];
      const plan = await runCli(["olive", "account", ...USE, "--json"], rules);
      const applied = await runCli(["olive", "account", ...USE, "--apply", "--json"], rules);
      const screens = [await runCliTty(["olive", "account", ...USE, "--verbose"], rules, { cols: 200 }), await runCliTty(["olive", "account", ...USE, "--apply", "--verbose"], rules, { cols: 200 })];
      expect([context, plan.code, applied.code, ...screens.map((s) => s.code)]).toEqual([context, 0, 0, 0, 0]);
      for (const r of [plan, applied]) expect(r.json.body).toContain(shown);
      for (const text of [plan.stdout, plan.stderr, plan.json.body, applied.stdout, applied.stderr, applied.json.body, ...screens.map((s) => s.screen)]) expect([context, text.includes(banned)]).toEqual([context, false]);
      // 가린 이름을 담은 줄은 복사해도 같은 곳으로 가지 않으므로 실행 줄이 없다.
      expect(plan.json.body).not.toContain("실행: kubectl");
      expect(execs(applied)).toEqual([["kubectl", pin, ...ENTRY.slice(2), ...USE_WORDS]]);
    }
  });

  test("이메일이 아닌 @와 공백·한글은 가리지 않고 실행 줄을 보인다", async () => {
    for (const [context, shown] of [["kubernetes-admin@kubernetes", "대상: 문맥 kubernetes-admin@kubernetes,"], ["집 서버", '대상: 문맥 "집 서버",']] as const) {
      const r = await runCli(["olive", "account", ...USE, "--json"], supervisor(list, context));
      expect(r.json.body).toContain(shown);
      expect(r.json.body).toContain(`--context=${context}`);
    }
  });
});

describe("olive account 인자", () => {
  test("역할 여섯은 쉬운 낱말로 받아 감독의 자리 이름으로 보낸다", async () => {
    for (const [word, name] of [["main", "orchestrator"], ["diagnosis", "diagnosis"], ["author", "code_author"], ["reader", "isolated_reader"], ["review", "pr_review"], ["memory", "memory_curator"]] as const) {
      const r = await run(["auto", word], ["account-auto", name], line(action("pick_cleared", { seat: name })));
      expect([word, r.code, execs(r)]).toEqual([word, 0, [[...ENTRY, "account-auto", name]]]);
    }
  });

  test("기간은 분으로 바꿔 보낸다(1분~7일)", async () => {
    for (const [value, minutes] of [["1m", "1"], ["6h", "360"], ["7d", "10080"], ["168h", "10080"], ["10080m", "10080"]] as const) {
      const r = await run([...USE, "--for", value], [...USE_WORDS.slice(0, -1), minutes], line(picked()));
      expect([value, r.code]).toEqual([value, 0]);
    }
  });

  test("틀린 인자는 외부 명령을 부르기 전에 64로 거절하고 친 말을 되찍지 않는다", async () => {
    const cases: string[][] = [
      ["remove"], ["list", "claude-sub"], ["status"], ["status", "claude-sub", "main"], ["unlock"], ["unlock", "claude-sub", "main"],
      ["use"], ["use", "claude-sub"], ["use", "claude-sub", "worker"], ["resume", "claude-sub"], ["auto"], ["auto", "claude-sub"], ["auto", "main", "main"],
      ["status", "someone@example.com"], ["status", "Claude-Sub"], ["use", "someone@example.com", "main"], ["status", "a".repeat(33)],
      [...USE, "--by", "oauth"], ["unlock", "claude-sub", "--by", "api"], ["auto", "main", "--for", "6h"],
      ...["8d", "169h", "10081m", "0h", "1.5h", "6", "6H", "1w", ""].map((v) => [...USE, "--for", v]),
    ];
    for (const args of cases) {
      const r = await runCli(["olive", "account", ...args, "--apply", "--json"], supervisor());
      expect([args, r.code, r.calls.length]).toEqual([args, 64, 0]);
      expect((r.stdout + r.stderr).includes("someone@example.com")).toBe(false);
    }
  });
});

describe("olive account 보기", () => {
  test("상태마다 쉬운 말과 한국 시각으로 보인다", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{}, "claude-work(구독): 기록된 제한 없음"],
      [{ state: "limited", cause: "usage_limit_reached", seenAt: AT, recheckAt: RECHECK }, "claude-work(구독): 한도로 쉬는 중(2026-12-27 14:30 KST까지, 그 뒤 다시 확인)"],
      [{ state: "limited", cause: "rate_limit", seenAt: AT, recheckAt: RECHECK + 59_991 }, "claude-work(구독): 한도로 쉬는 중(2026-12-27 14:30:59 KST까지, 그 뒤 다시 확인)"],
      [{ state: "limited", cause: "rate_limit", seenAt: AT, recheckAt: AT }, "claude-work(구독): 한도로 쉬는 중(쉬는 시간이 지나 다음 일에서 다시 확인)"],
      [{ state: "locked", cause: "subscription_auth_failed", seenAt: AT }, "claude-work(구독): 잠김(풀 때까지 쓰지 않음)"],
      [{ state: "held", cause: "api_billing_unclear", seenAt: AT, recheckAt: RECHECK }, "claude-work(구독): 까닭을 모르는 오류로 쉬는 중(2026-12-27 14:30 KST까지, 그 뒤 다시 확인)"],
      [{ waits: [{ seat: "diagnosis", cause: "access_policy", since: AT }] }, "claude-work(구독): 진단 일이 거절당해 기다림(접근 정책)"],
      [{ enabled: false }, "claude-work(구독): 꺼 둠"],
      [{ registered: false, enabled: false, state: "locked" }, "claude-work(구독): 등록에 없음(기록만 남음), 잠김(풀 때까지 쓰지 않음)"],
      [{ method: "api_key" }, "claude-work(API 크레딧): API 크레딧을 켜지 않아 쓰지 않음"],
    ];
    for (const [row, text] of cases) {
      const r = await run(["list"], ["accounts"], line(accountsDoc({ accounts: [account(row)] })));
      expect([text, r.code, r.json.status]).toEqual([text, 0, "done"]);
      expect(r.json.body.split("\n")).toContain(text);
    }
  });

  test("역할마다 차례인 계정과 직접 고른 것의 끝을 보이고, 정한 계정이 없는 역할은 한 줄로 모으고, 작성과 리뷰는 따로 적는다", async () => {
    const pick = { ...ref("claude-sub"), pickedAt: AT, until: UNTIL };
    const cases: [Record<string, unknown>, string][] = [
      [{ next: ref("claude-work"), idle: null }, "  본체: claude-work(구독)"],
      [{ next: ref("claude-sub"), idle: null, manual: "used", pick }, "  본체: claude-sub(구독), 직접 고름(2026-12-28 10:00 KST까지, 1일 남음)"],
      [{ next: ref("claude-sub"), idle: null, manual: "used", pick: { ...pick, until: AT + 1 } }, "  본체: claude-sub(구독), 직접 고름(2026-12-27 10:00:00 KST까지, 1분 미만 남음)"],
      [{ next: ref("claude-sub"), idle: null, manual: "used", pick: { ...pick, until: AT + 119_999 } }, "  본체: claude-sub(구독), 직접 고름(2026-12-27 10:01:59 KST까지, 1분 남음)"],
      [{ next: ref("claude-work"), idle: null, manual: "blocked", pick }, "  본체: claude-work(구독), 직접 고른 claude-sub(구독)은 지금 막힘(2026-12-28 10:00 KST까지, 1일 남음, 그동안 자동 순서)"],
      [{ next: ref("claude-work"), idle: null, manual: "expired", pick }, "  본체: claude-work(구독), 직접 고른 시간이 지나 자동 순서로 돌아감"],
      [{ idle: "account_waiting" }, "  본체: 멈춤(거절당해 관리자를 기다림)"],
      [{ idle: "all_blocked" }, "  본체: 기다림(쓸 계정이 모두 막힘)"],
    ];
    for (const [row, text] of cases) {
      const r = await run(["list"], ["accounts"], line(accountsDoc({ seats: [seat("orchestrator", row), seat("code_author"), seat("pr_review"), seat("memory_curator")] })));
      const lines = r.json.body.split("\n");
      expect(lines).toContain(text);
      expect(lines).toContain(`코드 작성, PR 리뷰: ${BY_DEPLOY}`);
      expect(lines).toContain("정해 둔 계정이 없는 역할: 기억 정리");
    }
  });

  test("감독이 고른 계정을 아직 쓰지 않으면 그렇게 말하고, 쓰면 말하지 않는다", async () => {
    const off = await run(["list"], ["accounts"], line(accountsDoc({ switching: false })));
    expect(off.json.body).toContain(NOT_SWITCHING);
    expect(off.json.body).toContain("고를 차례인 계정(계산한 값)");
    const on = await run(["list"], ["accounts"], line(accountsDoc()));
    expect(on.json.body).not.toContain(NOT_SWITCHING);
    expect(on.json.body).toContain("다음 실행에 쓸 계정");
  });

  // 감독 이미지는 CLI와 따로 배포된다. v1을 내는 감독의 화면이 달라지면 여기서 드러난다.
  test("v1 감독의 화면은 상세까지 글자 그대로다", async () => {
    const pick = { ...ref("claude-sub"), pickedAt: AT, until: UNTIL };
    const seats = [seat("orchestrator", { next: ref("claude-work"), idle: null }), seat("diagnosis", { next: ref("claude-sub"), idle: null, manual: "used", pick }), seat("pr_review")];
    const r = await run(["list"], ["accounts"], line(accountsDoc({ switching: false, seats })));
    expect(r.json.body.split("\n")).toEqual([
      "올리브 계정 1개",
      "claude-work(구독): 기록된 제한 없음",
      "역할마다 고를 차례인 계정(계산한 값)",
      "  본체: claude-work(구독)",
      "  진단: claude-sub(구독), 직접 고름(2026-12-28 10:00 KST까지, 1일 남음)",
      `PR 리뷰: ${BY_DEPLOY}`,
      NOT_SWITCHING,
      TARGET,
      `감독의 답: at=2026-12-27 10:00 KST(${AT}) source=file switching=false creditsEnabled=false omitted=0`,
      "계정 claude-work/subscription: registered=true enabled=true state=none cause=none seen=none recheck=none lastSuccess=none",
      "역할 orchestrator: next=claude-work/subscription idle=none manual=none pick=none",
      `역할 diagnosis: next=claude-sub/subscription idle=none manual=used pick=claude-sub/subscription picked=2026-12-27 10:00 KST(${AT}) until=2026-12-28 10:00 KST(${UNTIL})`,
      "역할 pr_review: next=none idle=no_candidate manual=none pick=none",
      NO_EXPIRY,
    ]);
  });

  test("v2: 계정이 바뀌는 역할과 바뀌지 않는 역할이 섞이면 나눠 보인다", async () => {
    const next = { next: ref("claude-work"), idle: null };
    const seats = [seat("orchestrator", { ...next, switching: true }), seat("diagnosis", { ...next, switching: true }), seat("isolated_reader", { ...next, switching: false }), seat("code_author", { ...next, switching: false }), seat("pr_review", { switching: false })];
    const r = await run(["list"], ["accounts"], line(accountsV2(seats)));
    expect(r.json.body.split("\n")).toEqual([
      "올리브 계정 1개",
      "claude-work(구독): 기록된 제한 없음",
      "역할마다 다음 실행에 쓸 계정",
      "  본체: claude-work(구독)",
      "  진단: claude-work(구독)",
      MAY_KEEP,
      RECORD_ONLY,
      "  조사: claude-work(구독)",
      "  코드 작성: claude-work(구독)",
      `PR 리뷰: ${BY_DEPLOY}`,
      TARGET,
      `감독의 답: at=2026-12-27 10:00 KST(${AT}) source=file creditsEnabled=false omitted=0`,
      "계정 claude-work/subscription: registered=true enabled=true state=none cause=none seen=none recheck=none lastSuccess=none",
      "역할 orchestrator: next=claude-work/subscription idle=none manual=none pick=none switching=true",
      "역할 diagnosis: next=claude-work/subscription idle=none manual=none pick=none switching=true",
      "역할 isolated_reader: next=claude-work/subscription idle=none manual=none pick=none switching=false",
      "역할 code_author: next=claude-work/subscription idle=none manual=none pick=none switching=false",
      "역할 pr_review: next=none idle=no_candidate manual=none pick=none switching=false",
      NO_EXPIRY,
    ]);
  });

  const DAY = 86_400_000;
  const NEW_TOKEN = "claude-work의 새 토큰을 발급해 넣는다: docs/runbooks-public/olive-prod.md 4절(더한 계정은 14절)";
  const expiring = (accounts: Record<string, unknown>[], o: Record<string, unknown> = {}) => line(accountsV2([seat("orchestrator", { next: ref("claude-work"), idle: null, switching: true })], { accounts, ...o }));
  const known = (ms: number) => ({ tokenExpiry: { kind: "known", at: ms } });
  const unknown = { tokenExpiry: { kind: "unknown" } };

  test("토큰 만료: 날짜와 남은 날을 계정 줄 아래에 보이고, 30일부터 주의와 새 토큰을 넣는 길을 붙인다", async () => {
    // AT은 2026-12-27 10:00 KST다. [만료, 계정 줄 아래의 글, 다음 행동]
    const cases: [Record<string, unknown>, string | null, string | null][] = [
      [{ tokenExpiry: null }, null, null],
      [unknown, "  토큰 만료일을 모름", null],
      [known(AT + 364 * DAY), "  토큰 만료일 2027-12-26(364일 남음)", null],
      [known(AT + 30 * DAY + 1), "  토큰 만료일 2027-01-26(30일 남음)", null],
      [known(AT + 30 * DAY), "  주의: 토큰 만료일이 가까움, 2027-01-26(30일 남음)", NEW_TOKEN],
      [known(AT + 30 * DAY - 1), "  주의: 토큰 만료일이 가까움, 2027-01-26(29일 남음)", NEW_TOKEN],
      // UTC로는 아직 12-27인 시각이다.
      [known(Date.parse("2026-12-27T15:30:00Z")), "  주의: 토큰 만료일이 가까움, 2026-12-28(1일 미만 남음)", NEW_TOKEN],
      [known(AT + 1), "  주의: 토큰 만료일이 가까움, 2026-12-27(1일 미만 남음)", NEW_TOKEN],
      [known(AT), "  주의: 토큰 만료됨(2026-12-27)", NEW_TOKEN],
      [known(AT - DAY), "  주의: 토큰 만료됨(2026-12-26)", NEW_TOKEN],
    ];
    for (const [row, text, next] of cases) {
      for (const [args, words] of [[["list"], ["accounts"]], [["status", "claude-work"], ["account-status", "claude-work"]]] as const) {
        const r = await run([...args], [...words], expiring([account(row)]));
        expect(r.code).toBe(0);
        expect(r.json.body.split("\n").slice(1, text === null ? 3 : 4)).toEqual(["claude-work(구독): 기록된 제한 없음", ...(text === null ? [] : [text]), "역할마다 다음 실행에 쓸 계정"]);
        expect(r.json.next).toBe(next);
        expect(r.json.body).not.toContain(NO_EXPIRY);
      }
    }
  });

  test("토큰 만료: 계정과 방식마다 따로 말하고, 다음 행동은 가장 이른 만료를 가리킨다", async () => {
    const api = account({ method: "api_key", tokenExpiry: null });
    const mixed = await run(["list"], ["accounts"], expiring([account(known(AT + 100 * DAY)), api, account({ account: "claude-sub", ...unknown })], { creditsEnabled: true }));
    expect(mixed.json.body.split("\n").slice(0, 6)).toEqual([
      "올리브 계정 2개",
      "claude-work(구독): 기록된 제한 없음",
      "  토큰 만료일 2027-04-06(100일 남음)",
      "claude-work(API 크레딧): 기록된 제한 없음",
      "claude-sub(구독): 기록된 제한 없음",
      "  토큰 만료일을 모름",
    ]);
    expect(mixed.json.next).toBeNull();
    expect(mixed.json.body).toContain(`lastSuccess=none tokenExpiry=2027-04-06 10:00 KST(${AT + 100 * DAY})\n`);
    expect(mixed.json.body).toContain("계정 claude-work/api_key: registered=true enabled=true state=none cause=none seen=none recheck=none lastSuccess=none tokenExpiry=none\n");
    expect(mixed.json.body).toContain("lastSuccess=none tokenExpiry=unknown\n");
    const both = await run(["list"], ["accounts"], expiring([account({ account: "claude-sub", ...known(AT + 20 * DAY) }), account(known(AT + 10 * DAY))], { omitted: 1 }));
    expect(both.json.next).toBe(NEW_TOKEN);
  });

  test("토큰 만료: 거절과 잠금의 다음 행동이 먼저다", async () => {
    const waits = [{ seat: "diagnosis", cause: "access_policy", since: AT }];
    const waiting = await run(["list"], ["accounts"], expiring([account({ waits, ...known(AT) })]));
    expect(waiting.json.next).toStartWith("거절된 까닭(접근 정책)을 고친 뒤");
    const locked = await run(["list"], ["accounts"], expiring([account({ state: "locked", ...known(AT) })]));
    expect(locked.json.next).toStartWith("로그인 토큰을 고친 뒤 잠금을 푼다");
  });

  test("토큰 만료: 칸이 없는 올리브의 기본 화면은 그대로이고, 상세에만 알려 주지 않는다고 적는다", async () => {
    const plain = async (row: Record<string, unknown>, flags: string[] = []) => (await runCli(["olive", "account", "list", "--apply", ...flags], [...supervisor(), rule([...ENTRY, "accounts"], expiring([account(row)]))])).stdout;
    expect(await plain({})).not.toContain("만료");
    expect(await plain({})).toBe(await plain({ tokenExpiry: null }));
    expect(await plain({}, ["--verbose"])).toContain(NO_EXPIRY);
    expect(await plain({ registered: false })).toBe(await plain({ registered: false, tokenExpiry: null }));
    for (const row of [{ registered: false }, { method: "api_key" }]) expect(await plain(row, ["--verbose"])).not.toContain(NO_EXPIRY);
  });

  test("토큰 만료: 칸의 꼴이 틀리면 원문 없이 답으로 보지 않는다", async () => {
    const r = await run(["list"], ["accounts"], expiring([account({ tokenExpiry: CANARY })]));
    expect([r.code, r.json.error.message]).toEqual([1, "감독의 답을 받지 못했거나 알아볼 수 없다"]);
    expect(r.stdout + r.stderr).not.toContain(CANARY);
  });

  test("v2: 역할이 모두 같으면 한 묶음이고, 모두 기록만 할 때만 감독 전체를 그렇게 말한다", async () => {
    const both = (switching: boolean) => ["orchestrator", "code_author"].map((name) => seat(name, { next: ref("claude-work"), idle: null, switching }));
    const rows = ["  본체: claude-work(구독)", "  코드 작성: claude-work(구독)"];
    for (const [switching, lines] of [[true, ["역할마다 다음 실행에 쓸 계정", ...rows, MAY_KEEP]], [false, ["역할마다 고를 차례인 계정(계산한 값)", ...rows, NOT_SWITCHING]]] as const) {
      const r = await run(["list"], ["accounts"], line(accountsV2(both(switching))));
      expect(r.json.body.split("\n").slice(2, 2 + lines.length + 1)).toEqual([...lines, TARGET]);
    }
    // 본체 줄 아래의 말: 직접 고른 계정은 이어 쓰기보다 앞서고, 거절당해 기다리는 본체는 아무 계정도 쓰지 않는다.
    const pick = { ...ref("claude-work"), pickedAt: AT, until: UNTIL };
    const main = async (o: Record<string, unknown>) => (await run(["list"], ["accounts"], line(accountsV2([seat("orchestrator", { ...o, switching: true })])))).json.body.split("\n").slice(4, 5);
    expect(await main({ next: ref("claude-work"), idle: null, manual: "used", pick })).toEqual([PICKED]);
    expect(await main({ idle: "account_waiting" })).toEqual([TARGET]);
    // 계정 하나만 보면 계정이 바뀌지 않는 역할만 남을 수 있다. 다른 역할은 바꾸는 감독이다.
    const seats = [seat("orchestrator", { next: ref("claude-work"), idle: null, switching: true }), seat("code_author", { next: ref("claude-sub"), idle: null, switching: false })];
    const one = await run(["status", "claude-sub"], ["account-status", "claude-sub"], line(accountsV2(seats, { accounts: [account({ account: "claude-sub" })] })));
    expect(one.json.body.split("\n").slice(2, 5)).toEqual([RECORD_ONLY, "  코드 작성: claude-sub(구독)", TARGET]);
  });

  test("등록된 계정이 없어도 고정 계정으로 돈다고 하지 않는다", async () => {
    const r = await run(["list"], ["accounts"], line(accountsDoc({ source: "fixed", switching: false, accounts: [], seats: [seat("orchestrator")] })));
    expect(r.json.body).toStartWith(`등록된 올리브 계정이 없다\n정해 둔 계정이 없는 역할: 본체\n${NOT_SWITCHING}\n대상: `);
  });

  test("요약은 계정을 이름으로, 상태를 방식으로 세고 단위를 붙인다", async () => {
    const both = (o: Record<string, unknown>) => [account(o), account({ method: "api_key", ...o })];
    const waits = [{ seat: "diagnosis", cause: "access_policy", since: AT }];
    for (const [accounts, head] of [
      [both({ state: "locked" }), "올리브 계정 1개, 잠긴 방식 2개"],
      [[...both({ state: "limited", recheckAt: RECHECK }), account({ account: "claude-sub", waits })], "올리브 계정 2개, 쉬는 방식 2개, 거절당해 기다리는 방식 1개"],
    ] as const) {
      const r = await run(["list"], ["accounts"], line(accountsDoc({ accounts })));
      expect(r.json.body.split("\n")[0]).toBe(head);
    }
  });

  test("상세에는 시각의 원래 밀리초가 남는다", async () => {
    const pick = { ...ref("claude-sub"), pickedAt: AT, until: UNTIL + 991 };
    const r = await run(["list"], ["accounts"], line(accountsDoc({ seats: [seat("orchestrator", { next: ref("claude-sub"), idle: null, manual: "used", pick })] })));
    expect(r.json.body).toContain(`until=2026-12-28 10:00:00 KST(${UNTIL + 991})`);
  });

  test("다음 행동: 거절당한 기다림, 잠긴 구독, 빠진 줄의 차례로 하나만 말한다", async () => {
    const waits = [{ seat: "diagnosis", cause: "subscription_billing", since: AT }];
    const cases: [Record<string, unknown>, string | null][] = [
      [{ accounts: [account({ state: "locked" }), account({ account: "claude-sub", waits })], omitted: 1 }, "거절된 까닭(구독 결제)을 고친 뒤 기다림을 푼다: homelab olive account resume claude-sub diagnosis --apply"],
      [{ accounts: [account({ state: "locked" })], omitted: 1 }, "로그인 토큰을 고친 뒤 잠금을 푼다: homelab olive account unlock claude-work --apply"],
      [{ omitted: 3 }, "빠진 계정은 이름으로 본다: homelab olive account status <계정> --apply"],
      [{}, null],
    ];
    for (const [doc, next] of cases) {
      const r = await run(["list"], ["accounts"], line(accountsDoc(doc)));
      expect(r.json.next).toBe(next);
    }
    const cut = await run(["list"], ["accounts"], line(accountsDoc({ omitted: 3 })));
    expect(cut.json.body).toContain("답이 길어 계정 3줄이 빠졌다");
  });

  test("status는 그 계정이 걸린 역할만 보이고, 다른 계정의 줄이 섞이면 답으로 보지 않는다", async () => {
    const seats = [seat("orchestrator", { next: ref("claude-work"), idle: null }), seat("diagnosis", { next: ref("claude-sub"), idle: null })];
    const ok = await run(["status", "claude-sub"], ["account-status", "claude-sub"], line(accountsDoc({ accounts: [account({ account: "claude-sub" })], seats })));
    expect(ok.code).toBe(0);
    expect(ok.json.body).toContain("  진단: claude-sub(구독)");
    expect(ok.json.body).not.toContain("  본체:");
    const other = await run(["status", "claude-sub"], ["account-status", "claude-sub"], line(accountsDoc()));
    expect([other.code, other.json.error.message]).toEqual([1, "감독의 답을 받지 못했거나 알아볼 수 없다"]);
  });
});

describe("olive account 쓰기", () => {
  test("고르기: 언제부터 쓰고 언제 돌아가는지, 되돌리는 명령을 말하고 한 번만 부른다", async () => {
    const r = await run(USE, USE_WORDS, line(picked()));
    expect([r.code, r.json.status]).toEqual([0, "done"]);
    expect(r.json.body).toStartWith(`본체 계정으로 claude-sub(구독)을 골라 적었다\n${MAIN_LATER}\n2026-12-28 10:00 KST가 지나면 자동 순서로 돌아간다\n그때까지 새 대화가 열리지 않으면 고른 계정은 쓰이지 않는다\n`);
    expect(r.json.body).toContain(TARGET);
    expect(r.json.next).toBe("지금 되돌리려면: homelab olive account auto main --apply");
    expect(execs(r)).toEqual([[...ENTRY, ...USE_WORDS]]);
    // 실행 뒤의 상세는 대상과 감독의 답이다. 보낼 줄은 계획에만 있다.
    expect(r.json.body).toContain(`감독의 답: outcome=picked effect=used until=2026-12-28 10:00 KST(${UNTIL}) switching=true`);
    expect(r.json.body).not.toContain("실행: ");
  });

  test("본체의 계정이 바뀌는 감독이면 지금 대화가 언제 넘어가는지 말하고, 아니면 말하지 않는다", async () => {
    const MAY_STAY = "쓰던 계정이 멀쩡하면 이번 업무일이 끝날 때까지 그대로일 수 있고, 교체 직전에 바뀐 계정이면 하루 더 갈 수 있다";
    const AGAIN = "까닭이 그대로면 다음 일에서 다시 거절당해 기다린다";
    const LIMITS = "그 계정의 잠금과 한도, 다른 역할의 기다림은 그대로다";
    const NEXT = "다음 실행부터 자동 순서를 따른다. 이미 시작한 대화나 진단은 그대로다";
    type Case = [string[], string[], Record<string, unknown>];
    const auto = (outcome: string, name: string, word: string, switching: boolean): Case => [["auto", word], ["account-auto", name], action(outcome, { seat: name, switching })];
    const resume = (outcome: string, name: string, word: string, switching: boolean): Case => [["resume", "claude-sub", word], ["account-resume", "claude-sub", name], action(outcome, { ...ref("claude-sub"), seat: name, switching })];
    const cases: [Case, string[]][] = [
      [auto("pick_cleared", "orchestrator", "main", true), [MAIN_REPICK, MAY_STAY]],
      [auto("nothing_to_clear", "orchestrator", "main", true), []],
      [auto("pick_cleared", "orchestrator", "main", false), [NOT_SWITCHING]],
      [auto("nothing_to_clear", "orchestrator", "main", false), []],
      [auto("pick_cleared", "diagnosis", "diagnosis", true), [NEXT]],
      [resume("resumed", "orchestrator", "main", true), [MAIN_REPICK, AGAIN, LIMITS]],
      [resume("nothing_to_resume", "orchestrator", "main", true), []],
      [resume("resumed", "orchestrator", "main", false), [AGAIN, LIMITS]],
      [resume("resumed", "diagnosis", "diagnosis", true), [AGAIN, LIMITS]],
    ];
    for (const [[args, words, doc], lines] of cases) {
      const r = await run(args, words, line(doc));
      expect([args, doc.outcome, doc.switching, r.code, r.json.body.split("\n").slice(1, 1 + lines.length + 1)]).toEqual([args, doc.outcome, doc.switching, 0, [...lines, TARGET]]);
    }
    const use = await run(["use", "claude-sub", "diagnosis"], ["account-use", "claude-sub", "subscription", "diagnosis", "1440"], line(picked({ seat: "diagnosis" })));
    expect(use.json.body.split("\n")[1]).toBe("다음 실행부터 쓴다. 이미 시작한 대화나 진단은 그대로다");
  });

  test("고르기: 끝 시각이 분으로 떨어지지 않으면 초까지 보인다", async () => {
    const r = await run([...USE, "--for", "1m"], [...USE_WORDS.slice(0, -1), "1"], line(picked({ until: Date.parse("2026-12-31T15:00:59.991Z") })));
    expect(r.json.body).toContain("2027-01-01 00:00:59 KST가 지나면 자동 순서로 돌아간다");
  });

  test("고르기: 감독이 계정을 바꾸고 그 계정이 막히지 않았을 때만 다음 실행부터 쓴다고 한다", async () => {
    const END = "고른 것은 2026-12-28 10:00 KST에 끝난다";
    const cases: [Record<string, unknown>, string[]][] = [
      [{ switching: true, effect: "blocked" }, ["주의: 그 계정은 지금 한도 등으로 막혀 있어 쓸 수 없다. 그동안은 자동 순서를 따르고, 거절당해 기다리는 역할이면 계속 기다린다", END]],
      [{ switching: false, effect: "used" }, [NOT_SWITCHING, END]],
      [{ switching: false, effect: "blocked" }, [NOT_SWITCHING, "주의: 그 계정은 지금 한도 등으로 막혀 있다", END]],
    ];
    for (const [answer, lines] of cases) {
      const r = await run(USE, USE_WORDS, line(picked(answer)));
      expect([answer, r.code, r.json.body.split("\n").slice(1, 1 + lines.length + 1)]).toEqual([answer, 0, [...lines, TARGET]]);
      expect([answer, r.stdout.includes("다음 실행부터")]).toEqual([answer, false]);
    }
  });

  test("기다림 풀기: 구독이 아닌 방식의 답은 이 요청의 답이 아니다", async () => {
    for (const method of ["api_key", null]) {
      const r = await run(["resume", "claude-sub", "diagnosis"], RESUME_WORDS, line(action("resumed", { account: "claude-sub", method, seat: "diagnosis" })));
      expect([method, r.code]).toEqual([method, 1]);
      expect(r.json.error.message).toContain("바뀌었는지 모른다");
      expect(r.json.error.next).toContain(LIST);
    }
  });

  test("되돌리기·잠금 풀기·기다림 풀기: 한 것과 바꾼 것 없음을 다른 말로 알린다", async () => {
    const sub = ref("claude-sub");
    const cases: [string[], string[], Record<string, unknown>, string][] = [
      [["auto", "main"], ["account-auto", "orchestrator"], action("pick_cleared", { seat: "orchestrator" }), "본체에 직접 고른 계정을 지웠다"],
      [["auto", "main"], ["account-auto", "orchestrator"], action("nothing_to_clear", { seat: "orchestrator" }), "본체에는 직접 고른 계정이 없다. 바꾼 것은 없다"],
      [["unlock", "claude-sub"], ["account-unlock", "claude-sub", "subscription"], action("unlocked", sub), "claude-sub의 구독 잠금을 풀었다"],
      [["unlock", "claude-sub"], ["account-unlock", "claude-sub", "subscription"], action("nothing_to_unlock", sub), "claude-sub의 구독은 잠겨 있지 않다. 바꾼 것은 없다"],
      [["resume", "claude-sub", "diagnosis"], RESUME_WORDS, action("resumed", { ...sub, seat: "diagnosis" }), "claude-sub에서 거절당해 기다리던 진단 일을 풀었다"],
      [["resume", "claude-sub", "diagnosis"], RESUME_WORDS, action("nothing_to_resume", { ...sub, seat: "diagnosis" }), "claude-sub에서 거절당해 기다리는 진단 일이 없다. 바꾼 것은 없다"],
    ];
    for (const [args, words, doc, head] of cases) {
      const r = await run(args, words, line(doc));
      expect([r.code, r.json.body.split("\n")[0]]).toEqual([0, head]);
    }
  });
});

describe("olive account 실패", () => {
  test("감독이 이 기능을 켜지 않았으면(disabled) 여섯 모두 그렇게 말한다", async () => {
    for (const [args, words] of PAIRS) {
      const r = await run(args, words, refused("disabled"));
      expect([args, r.code]).toEqual([args, 1]);
      expect(r.json.error.message).toStartWith("감독이 아직 이 기능을 켜지 않았다");
      expect(r.json.error.next).toBe("계정 관리를 켠 올리브 이미지가 배포된 뒤 다시 실행한다");
    }
  });

  test("거절마다 까닭과 다음 행동을 말하고 바꾼 것이 없다고 한다", async () => {
    const cases: [string, string, string][] = [
      ["account_unknown", "claude-sub 계정이 등록에도 기록에도 없다", LIST],
      ["account_not_registered", "claude-sub 계정은 그 방식으로 등록되어 있지 않다", LIST],
      ["account_disabled", "claude-sub 계정은 꺼 둔 것이다", LIST],
      ["method_not_allowed", "본체 일에는 구독 방식을 쓸 수 없다", "--by 없이"],
      ["credits_disabled", "API 크레딧을 쓰지 않는 설정이다", LIST],
      ["not_in_order", "claude-sub 계정은 본체의 차례에 없다", LIST],
      ["method_locked", "claude-sub의 구독이 잠겨 있다", "homelab olive account unlock claude-sub --apply"],
      ["account_waiting", "본체 일이 바로 이 계정에서 거절당해 기다리는 중이다", "homelab olive account resume claude-sub main --apply"],
      ["clock_behind", "감독의 시계가", "잠시 뒤"],
      ["duration_out_of_range", "감독이 받지 않는 시간이다", "--for를 줄여"],
      ["unlock_subscription_only", "감독은 구독 잠금만 푼다", LIST],
      ["malformed", "감독이 값을 받지 않았다", "값을 고쳐"],
      ["unknown_command", "이 감독은 아직 계정 명령을 모른다", "올리브 이미지가 배포된 뒤"],
      ["busy", "감독이 다른 관리 명령을 처리하는 중이다", "잠시 뒤"],
      ["ledger_refused:ledger_unwritable", "감독의 장부가 받지 않았다", "homelab olive status --apply"],
    ];
    for (const [word, why, next] of cases) {
      const r = await run(USE, USE_WORDS, refused(word));
      expect([word, r.code, r.json.status]).toEqual([word, 1, "failed"]);
      expect(r.json.error.message).toStartWith(why);
      expect(r.json.error.message).toEndWith("바꾼 것은 없다");
      expect([word, r.json.error.next]).toEqual([word, expect.stringContaining(next)]);
    }
  });

  test("API 방식의 거절은 구독과 다른 다음 행동을 말한다", async () => {
    const args = ["use", "claude-sub", "diagnosis", "--by", "api"];
    const words = ["account-use", "claude-sub", "api_key", "diagnosis", "1440"];
    const locked = await run(args, words, refused("method_locked"));
    expect(locked.json.error.next).toContain("API 잠금은 이 명령으로 풀 수 없다");
    const method = await run(args, words, refused("method_not_allowed"));
    expect(method.json.error.next).toContain("--by subscription");
  });

  test("쓰기의 결과를 모르면 바꾼 것이 없다고 하지 않고, 다시 보내기 전에 목록을 보게 한다", async () => {
    const cases: Resp[] = [
      exit("계정 모름: 장부에 적혔는지 모른다(write_unknown)"),
      exit("계정 모름: 장부에 적혔는지 모른다(write_unknown:timeout)"),
      exit(`계정 모름: ${CANARY}`),
      exit("자리 풀기 모름: 감독의 답을 받지 못했다(timeout)"),
      refused("made_up_word"),
      { code: 1, stderr: "error: unable to upgrade connection\n" },
      { stdout: "" },
      { stdout: `{"schema":"olive-account-action/v1","outcome":"${CANARY}` },
      line(picked({ account: "claude-work" })),
      line(picked({ seat: "diagnosis" })),
      line(picked({ until: null, effect: null })),
      line(action("pick_cleared", { seat: "orchestrator" })),
      line(accountsDoc()),
    ];
    for (const resp of cases) {
      const r = await run(USE, USE_WORDS, resp);
      expect([resp, r.code]).toEqual([resp, 1]);
      expect(r.json.error.message).toContain("바뀌었는지 모른다");
      expect(r.stdout).not.toContain("바꾼 것은 없다");
      expect(r.json.error.next).toBe(`다시 보내기 전에 지금 상태를 본다: ${LIST}`);
      expect(r.stdout + r.stderr).not.toContain(CANARY);
      expect(execs(r)).toHaveLength(1);
    }
  });

  test("감독에 닿지 못함·답 없음은 보내지 못한 것이라 바꾼 것이 없다고 한다", async () => {
    for (const text of ["계정 모름: 감독에 닿지 못했다(connect_failed)", "계정 모름: 감독의 답을 받지 못했다(write_failed)"]) {
      const r = await run(USE, USE_WORDS, exit(text));
      expect([text, r.code, r.json.error.message]).toEqual([text, 1, expect.stringContaining("바꾼 것은 없다")]);
      expect(r.json.error.next).toContain("homelab olive status --apply");
    }
  });

  test("복원 전은 대기(3), 이 명령을 모르는 감독(64)은 판이 다른 실패(1)다", async () => {
    const waiting = await run(USE, USE_WORDS, exit("계정 모름: 감독이 복원을 마치지 않았다(restore_not_done)", 3));
    expect([waiting.code, waiting.json.status]).toEqual([3, "waiting"]);
    const old = await run(USE, USE_WORDS, exit("사용법: bun src/main/admin.ts status", 64));
    expect([old.code, old.json.error.message]).toEqual([1, "이 감독은 아직 계정 명령을 모른다(CLI와 올리브 이미지의 판이 다르다). 바꾼 것은 없다"]);
  });

  test("감독이 꺼져 있거나 클러스터를 읽지 못하거나 문맥이 없으면 보내지 않는다", async () => {
    const cases: [Rule[], string][] = [
      [supervisor(json({ kind: "List", metadata: {}, items: [] })), "올리브 감독이 꺼져 있다"],
      [supervisor({ code: 1, stderr: `error: ${CANARY}\n` }), "클러스터에서 올리브 감독을 찾지 못했다"],
      [[rule(CURRENT, { code: 1, stderr: "error: current-context is not set\n" })], "어느 클러스터인지 정하지 못했다"],
    ];
    for (const [rules, why] of cases) {
      const r = await runCli(["olive", "account", ...USE, "--apply", "--json"], rules);
      expect([why, r.code, execs(r)]).toEqual([why, 1, []]);
      expect(r.json.error.message).toStartWith(why);
      expect(r.stdout + r.stderr).not.toContain(CANARY);
    }
  });
});

describe("olive account 터미널", () => {
  // 짧은 화면에 나오면 안 되는 말(감독의 낱말, 실행한 줄).
  const NOISE = ["kubectl", "admin.ts", "switching", "usage_limit", "orchestrator", "exit"];

  test("보기는 쉬운 말 몇 줄이고, 감독의 원래 값은 --verbose에만 있다", async () => {
    const rules = [...supervisor(), rule([...ENTRY, "accounts"], line(accountsDoc({ accounts: [account({ state: "limited", cause: "usage_limit_reached", seenAt: AT, recheckAt: RECHECK })] })))];
    const r = await runCliTty(["olive", "account", "list", "--apply"], rules, { cols: 120 });
    expect(r.code).toBe(0);
    expect(r.screen).toContain("올리브 계정 1개, 쉬는 방식 1개");
    expect(r.screen).toContain("한도로 쉬는 중(2026-12-27 14:30 KST까지");
    for (const noise of [...NOISE, POD]) expect([noise, r.screen.includes(noise)]).toEqual([noise, false]);
    const v = await runCliTty(["olive", "account", "list", "--apply", "--verbose"], rules, { cols: 200 });
    expect(v.screen).toContain("cause=usage_limit_reached");
    expect(v.screen).toContain(POD);
  });

  test("거절의 짧은 화면에는 쉬운 까닭과 다음 행동만 있고 감독의 낱말은 --verbose에 있다", async () => {
    const rules = [...supervisor(), rule([...ENTRY, ...USE_WORDS], refused("disabled"))];
    const r = await runCliTty(["olive", "account", ...USE, "--apply"], rules, { cols: 120 });
    expect(r.code).toBe(1);
    expect(r.screen).toContain("감독이 아직 이 기능을 켜지 않았다");
    for (const noise of [...NOISE, "disabled"]) expect([noise, r.screen.includes(noise)]).toEqual([noise, false]);
    const v = await runCliTty(["olive", "account", ...USE, "--apply", "--verbose"], rules, { cols: 120 });
    expect(v.screen).toContain("refused disabled");
    expectNoSecrets({ stdout: v.screen, calls: v.calls });
  });
});
