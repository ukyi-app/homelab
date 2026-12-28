// 올리브 감독 관리 진입점 어댑터의 계정 쪽(core/olive-admin.ts): 두 답의 파서와 argv 조립. 실제 클러스터·감독에 닿지 않는다.
import { describe, expect, test } from "bun:test";
import { OLIVE_PICK_DEFAULT, olivePickMinutes } from "../../src/core/names";
import { parseAccountAction, parseAccounts } from "../../src/core/olive-admin";
import { applyWith, testCtx } from "../harness";

const FIXED = "감독 관리 진입점 출력이 정해진 꼴이 아니다";
const line = (x: unknown) => `${JSON.stringify(x)}\n`;
const WAIT = { seat: "diagnosis", cause: "access_policy", since: 1798300000000 };
const ACCOUNT = { account: "claude-work", method: "subscription", registered: true, enabled: true, state: "limited", cause: "rate_limit", seenAt: 1798300000000, recheckAt: 1798303600000, lastSuccessAt: null, waits: [WAIT] };
const PICK = { account: "claude-sub", method: "subscription", pickedAt: 1798300000000, until: 1798386400000 };
const SEAT = { seat: "orchestrator", next: { account: "claude-sub", method: "subscription" }, idle: null, manual: "used", pick: PICK };
const doc = (o: Record<string, unknown> = {}) => ({ schema: "olive-accounts/v1", at: 1798300000000, source: "file", switching: false, creditsEnabled: false, accounts: [ACCOUNT], seats: [SEAT], omitted: 0, ...o });
// v2는 맨 위의 switching이 없고 역할 줄마다 있다.
const docV2 = (o: Record<string, unknown> = {}) => {
  const { switching: _, ...rest } = doc();
  return { ...rest, schema: "olive-accounts/v2", seats: [{ ...SEAT, switching: true }, { ...SEAT, seat: "code_author", switching: false }], ...o };
};
const ACTION = { schema: "olive-account-action/v1", outcome: "picked", account: "claude-sub", method: "subscription", seat: "orchestrator", until: 1798386400000, effect: "used", switching: false };

describe("계정 목록 파서(olive-accounts/v1·v2)", () => {
  test("v1: 거절 대기가 든 줄까지 정해진 칸을 그대로 옮기고, 맨 위의 switching을 모든 역할에 옮긴다", () => {
    for (const switching of [false, true]) {
      const { schema: _, ...rest } = doc({ switching });
      const author = { ...SEAT, seat: "code_author" };
      expect(parseAccounts(line(doc({ switching, seats: [SEAT, author] })))).toEqual({ ...rest, seats: [{ ...SEAT, switching }, { ...author, switching }] } as any);
    }
  });

  test("v2: 역할마다의 switching을 옮기고 맨 위의 값은 null이다", () => {
    const { schema: _, ...rest } = docV2();
    expect(parseAccounts(line(docV2()))).toEqual({ ...rest, switching: null } as any);
  });

  test("tokenExpiry: 세 값을 그대로 옮기고, 칸이 없는 답은 없는 채로 읽는다", () => {
    for (const tokenExpiry of [null, { kind: "unknown" }, { kind: "known", at: 1829836000000 }]) {
      expect(parseAccounts(line(docV2({ accounts: [{ ...ACCOUNT, tokenExpiry }] }))).accounts[0]!.tokenExpiry).toEqual(tokenExpiry as any);
    }
    expect(Object.hasOwn(parseAccounts(line(docV2())).accounts[0]!, "tokenExpiry")).toBe(false);
  });

  test("tokenExpiry의 꼴이 틀리거나 일부 줄에만 있으면 받지 않는다", () => {
    const known = { kind: "known", at: 1829836000000 };
    const bad: [string, unknown][] = [
      ["글자", "unknown"],
      ["배열", []],
      ["불리언", false],
      ["빈 객체", {}],
      ["모르는 kind", { kind: "estimated", at: known.at }],
      ["known에 at 없음", { kind: "known" }],
      ["unknown에 at", { kind: "unknown", at: known.at }],
      ["known의 at이 null", { kind: "known", at: null }],
      ["known의 at이 글자", { kind: "known", at: "1829836000000" }],
      ["known의 at이 0", { kind: "known", at: 0 }],
      ["날짜로 바꿀 수 없는 at", { kind: "known", at: 8_640_000_000_000_001 }],
      ["남는 칸", { ...known, issued: 1 }],
    ];
    for (const [why, tokenExpiry] of bad) expect(() => parseAccounts(line(docV2({ accounts: [{ ...ACCOUNT, tokenExpiry }] }))), why).toThrow(FIXED);
    expect(() => parseAccounts(line(docV2({ accounts: [{ ...ACCOUNT, tokenExpiry: known }, { ...ACCOUNT, account: "claude-sub" }] }))), "일부 줄에만").toThrow(FIXED);
    expect(() => parseAccounts(line(doc({ accounts: [{ ...ACCOUNT, tokenExpiry: known }] }))), "v1").toThrow(FIXED);
  });

  test("판과 칸이 어긋난 답은 받지 않는다", () => {
    const { switching: _, ...noTop } = doc();
    const bad: [string, unknown][] = [
      ["v1의 역할 줄에 switching", doc({ seats: [{ ...SEAT, switching: false }] })],
      ["v1의 맨 위에 switching 없음", noTop],
      ["v2의 역할 줄 하나에 switching 없음", docV2({ seats: [{ ...SEAT, switching: true }, SEAT] })],
      ["v2의 맨 위에 switching", docV2({ switching: false })],
      ["v2의 switching이 불리언이 아님", docV2({ seats: [{ ...SEAT, switching: "true" }] })],
      ["모르는 판", docV2({ schema: "olive-accounts/v3" })],
    ];
    for (const [why, x] of bad) expect(() => parseAccounts(line(x)), why).toThrow(FIXED);
  });

  test("칸이 남거나 모자라거나 모르는 이름·틀린 시각이면 원문 없이 던진다", () => {
    const bad: unknown[] = [
      doc({ schema: "olive-accounts/v2" }),
      doc({ extra: 1 }),
      doc({ omitted: -1 }),
      doc({ at: 0 }),
      doc({ at: 8_640_000_000_000_001 }),
      doc({ source: "env" }),
      doc({ switching: "false" }),
      doc({ accounts: [{ ...ACCOUNT, account: "someone@example.com" }] }),
      doc({ accounts: [{ ...ACCOUNT, state: "using" }] }),
      doc({ accounts: [{ ...ACCOUNT, cause: "made_up" }] }),
      doc({ accounts: [{ ...ACCOUNT, waits: [{ ...WAIT, note: { deep: 1 } }] }] }),
      doc({ accounts: [{ ...ACCOUNT, waits: [{ ...WAIT, seat: "worker" }] }] }),
      doc({ seats: [{ ...SEAT, next: null }] }),
      doc({ seats: [{ ...SEAT, idle: "all_blocked" }] }),
      doc({ seats: [{ ...SEAT, pick: { ...PICK, until: PICK.pickedAt } }] }),
    ];
    for (const x of bad) expect(() => parseAccounts(line(x))).toThrow(FIXED);
    expect(() => parseAccounts(line(doc()).replace('"omitted":0', '"omitted":0,"omitted":0'))).toThrow(FIXED);
  });
});

describe("계정 쓰기 답 파서(olive-account-action/v1)", () => {
  test("끝 시각과 효과는 picked에만 있다", () => {
    const { schema: _, ...rest } = ACTION;
    expect(parseAccountAction(line(ACTION))).toEqual(rest as any);
    for (const o of [{ until: null }, { effect: null }, { outcome: "unlocked" }, { outcome: "made_up" }, { account: "Someone" }, { extra: 1 }]) expect(() => parseAccountAction(line({ ...ACTION, ...o }))).toThrow(FIXED);
  });
});

describe("계정 명령 argv", () => {
  test("명령이 거르지 않은 값도 어떤 호출도 하기 전에 던지고 값을 되찍지 않는다", async () => {
    const use = { command: "account-use", account: "claude-sub", method: "subscription", seat: "orchestrator", minutes: 1440 };
    const bad: unknown[] = [
      null,
      { command: "account-remove", account: "claude-sub" },
      { ...use, account: "--all" },
      { ...use, account: "someone@example.com" },
      { ...use, method: "oauth" },
      { ...use, seat: "main" },
      { ...use, minutes: 0 },
      { ...use, minutes: 10_081 },
      { ...use, minutes: "1440" },
      { command: "account-unlock", account: "claude-sub", method: "api_key" },
    ];
    for (const call of bad) {
      const { ctx, calls } = testCtx("apply", []);
      await expect(applyWith(ctx, (w) => w.oliveAdmin.account(call as any))).rejects.toThrow("계정 명령의 값이 정해진 꼴이 아니다");
      expect(calls().calls).toEqual([]);
    }
  });

  // olive protocol.ts ACCOUNT_PICK_MINUTES의 standard 1440, max 10080과 같은 값이다.
  test("기간의 기본은 24시간, 상한은 7일이다", () => {
    expect(olivePickMinutes(OLIVE_PICK_DEFAULT)).toBe(1440);
    expect(["1m", "7d", "10080m", "8d", "10081m", "0m", "24"].map(olivePickMinutes)).toEqual([1, 10080, 10080, null, null, null, null]);
  });
});
