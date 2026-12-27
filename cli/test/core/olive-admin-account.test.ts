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
const ACTION = { schema: "olive-account-action/v1", outcome: "picked", account: "claude-sub", method: "subscription", seat: "orchestrator", until: 1798386400000, effect: "used", switching: false };

describe("계정 목록 파서(olive-accounts/v1)", () => {
  test("거절 대기가 든 줄까지 정해진 칸을 그대로 옮긴다", () => {
    const { schema: _, ...rest } = doc();
    expect(parseAccounts(line(doc()))).toEqual(rest as any);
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
