// Infisical 세션 만료·인증 거부를 정해진 낱말로만 분류해 next를 infisical login으로 둔다.
// 값이 실릴 수 있는 호출의 오류 원문은 그대로 버린다(메시지·출력에 원문이 없다).
import { describe, expect, test } from "bun:test";
import type { WriteCtx } from "../../src/core/command";
import { LOGIN_NEXT, argvFor } from "../../src/core/infisical";
import { CliError } from "../../src/core/result";
import { Secret } from "../../src/core/secret";
import { FAKE_PROJECT, FAKE_SECRETS, REST, applyWith, expectNoSecrets, infisicalList, infisicalSession, infisicalSet, kubectlRule, rule, runCli, testCtx, type Resp } from "../harness";
import { folders, homelab } from "../fixtures/app-add-world/world";

// 0.45.21 바이너리의 문구(infisical.ts 주석). 원문이 새면 잡히도록 가짜 시크릿을 함께 싣는다.
const PHRASES = [
  "Your login session has expired. Please run [infisical login]",
  "You must be logged in to run this command. To login, run [infisical login]",
  "we couldn't find your logged in details, try running [infisical login] then try again",
  "CallGetAllSecretsV3: Unsuccessful response [GET https://app.infisical.com/api/v3/secrets/raw] [status-code=401] [request-id=x]",
  'error: {"statusCode":401,"message":"Token expired","error":"Unauthorized"}',
];
const fail = (stderr: string): Resp => ({ code: 1, stderr: `${stderr}\n${FAKE_SECRETS[0]}\n` });

function caught(fn: () => unknown): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("던지지 않았다");
}

describe("Infisical 로그인 만료 분류(T12-05 F9)", () => {
  test("목록(값이 실릴 수 있는 호출): 정해진 낱말이면 CliError + infisical login, 메시지에 원문 없음", () => {
    for (const phrase of PHRASES) {
      const { ctx } = testCtx("plan", [infisicalList("/apps/memo", [fail(phrase)])]);
      const e = caught(() => ctx.infisical.listKeys("/apps/memo"));
      expect(e).toBeInstanceOf(CliError);
      expect((e as CliError).next).toBe(LOGIN_NEXT);
      expect(e.message).toBe("Infisical /apps/memo 목록: Infisical 로그인이 만료됐거나 거부됐다");
    }
  });

  test("다른 실패는 지금처럼 원문을 버린 일반 오류다(로그인으로 오분류하지 않는다)", () => {
    const { ctx } = testCtx("plan", [infisicalList("/apps/memo", [fail("error: Forbidden: project access denied [status-code=403]")])]);
    const e = caught(() => ctx.infisical.listKeys("/apps/memo"));
    expect(e).not.toBeInstanceOf(CliError);
    expect(e.message).toBe("Infisical /apps/memo 목록: exit 1(값이 실릴 수 있는 호출이라 오류 원문을 버렸다)");
  });

  test("성공한 목록의 값에 그 낱말이 있어도 판정하지 않는다(실패일 때만 본다)", () => {
    const { ctx } = testCtx("plan", [infisicalList("/apps/memo", { NOTE: "Unauthorized [infisical login] status-code=401" })]);
    expect(ctx.infisical.listKeys("/apps/memo")).toEqual(["NOTE"]);
  });

  test("폴더 목록·쓰기·폴더 만들기·삭제도 같은 분류", async () => {
    const expired = fail(PHRASES[0]);
    const read = testCtx("plan", [rule(argvFor.folders(FAKE_PROJECT, "/apps"), expired)]);
    const e = caught(() => read.ctx.infisical.folderExists("/apps/memo"));
    expect([e instanceof CliError, (e as CliError).next]).toEqual([true, LOGIN_NEXT]);

    const writes: [string, (w: WriteCtx) => unknown][] = [
      ["쓰기", (w) => w.infisical.setValue("/apps/memo", "API_TOKEN", new Secret(FAKE_SECRETS[1]))],
      ["폴더 만들기", (w) => w.infisical.createFolder("/apps/memo")],
      ["삭제", (w) => w.infisical.removeKey("/apps/memo", "API_TOKEN")],
    ];
    for (const [what, fn] of writes) {
      const { ctx } = testCtx("apply", [
        infisicalSet("/apps/memo", expired),
        rule(argvFor.folders(FAKE_PROJECT, "/"), { stdout: JSON.stringify([{ folderId: "f", folderName: "apps", folderPath: "/apps" }]) }),
        rule(argvFor.folders(FAKE_PROJECT, "/apps"), { stdout: "null" }),
        rule(argvFor.createFolder(FAKE_PROJECT, "/apps", "memo"), expired),
        rule(argvFor.remove(FAKE_PROJECT, "/apps/memo", "API_TOKEN"), expired),
      ]);
      const err = await applyWith(ctx, fn).then(
        () => null,
        (x: Error) => x,
      );
      expect([what, err instanceof CliError, (err as CliError).next, err!.message.includes(FAKE_SECRETS[0])]).toEqual([what, true, LOGIN_NEXT, false]);
    }
  });

  test("명령 끝까지: secret sync가 '읽지 못함'에 더해 next로 infisical login을 안내하고 원문을 내지 않는다", async () => {
    const values = "chartVersion: 1.1.0\nkind: web\nport: 8080\nresources: { cpu: 50m, memory: 64Mi }\nsecrets: [API_TOKEN]\n";
    const notFound = { code: 1, stderr: 'Error from server (NotFound): x "y" not found\n' };
    const rules = [
      ...homelab({ "apps/memo/values.yaml": values }),
      ...folders({ "/apps": ["memo"] }),
      infisicalList("/apps/memo", [fail(PHRASES[0])]),
      kubectlRule(["-n", "app-memo", "get", "externalsecrets.external-secrets.io", "memo-app", "-o", "json"], notFound),
    ];
    for (const args of [["secret", "sync", "memo", "--json"], ["secret", "sync", "memo"]]) {
      const r = await runCli(args, rules);
      expect(r.code).toBe(1);
      expectNoSecrets(r);
      if (r.json) {
        expect(r.json.steps.find((s: any) => s.id === "infisical-keys").detail).toBe("읽지 못함");
        expect(r.json.error.next).toBe(LOGIN_NEXT);
      } else {
        expect(r.stdout + r.stderr).toContain(`다음: ${LOGIN_NEXT}`);
        expect(r.stdout + r.stderr).not.toContain("session has expired");
      }
    }
  });
});

// 세션이 없거나 만료된 Infisical CLI 0.45.21은 데이터 호출에서 스스로 로그인 화면을 띄우고 입력을 기다린다(infisical.ts sessionOf 주석).
// 가짜는 그 모양을 따른다: stdin을 다 읽고(로그인 화면이 키 입력을 읽는 자리) 화면 글을 낸 뒤 시간 제한(3초)보다 오래 잔다.
const LOGIN_SCREEN: Resp = { stdout: "? Select your hosting option: \n", sleepMs: 10_000 };
const STOPPED = "Infisical 로그인이 없거나 만료됐다(로그인 화면을 띄우지 않고 멈췄다)";
const SESSION_ARGV = ["infisical", "profile", "list"];
const loginScreen = (state: "expired" | "none" | "absent") => [infisicalSession(state), rule(["infisical", "secrets", REST], LOGIN_SCREEN)];
// 로그인 화면 시나리오는 고치기 전 코드에서 시간 제한(3초)까지 기다린 뒤 실패한다. bun 기본 제한(5초)보다 넉넉히 둔다.
const SLOW = 30_000;

describe("Infisical 세션 없음: 로그인 화면을 띄우는 호출을 하지 않는다", () => {
  test(
    "읽기(목록·폴더 목록): 세션 확인만 하고 CliError + infisical login",
    () => {
      for (const state of ["expired", "none", "absent"] as const) {
        for (const read of [(c: ReturnType<typeof testCtx>["ctx"]) => c.infisical.listKeys("/apps/memo"), (c: ReturnType<typeof testCtx>["ctx"]) => c.infisical.folderExists("/apps/memo")]) {
          const { ctx, calls } = testCtx("plan", loginScreen(state));
          const e = caught(() => read(ctx));
          expect([state, e instanceof CliError, (e as CliError).next, e.message]).toEqual([state, true, LOGIN_NEXT, STOPPED]);
          expect(calls().calls.map((c) => c.argv)).toEqual([SESSION_ARGV]);
        }
      }
    },
    SLOW,
  );

  test(
    "쓰기: 값을 Infisical CLI의 stdin으로 넘기지 않고 멈춘다(폴더 만들기·삭제도 같다)",
    async () => {
      const writes: [string, (w: WriteCtx) => unknown][] = [
        ["쓰기", (w) => w.infisical.setValue("/apps/memo", "API_TOKEN", new Secret(FAKE_SECRETS[1]))],
        ["폴더 만들기", (w) => w.infisical.createFolder("/apps/memo")],
        ["삭제", (w) => w.infisical.removeKey("/apps/memo", "API_TOKEN")],
      ];
      for (const [what, fn] of writes) {
        const { ctx, calls } = testCtx("apply", loginScreen("expired"));
        const err = await applyWith(ctx, fn).then(
          () => null,
          (x: Error) => x,
        );
        expect([what, err instanceof CliError, (err as CliError).next, err!.message]).toEqual([what, true, LOGIN_NEXT, STOPPED]);
        expect(calls().calls.map((c) => [c.argv, c.stdinLength])).toEqual([[SESSION_ARGV, 0]]);
      }
    },
    SLOW,
  );

  test(
    "명령 끝까지: secret set --apply가 값을 넘기지 않고 infisical login을 안내한다",
    async () => {
      const r = await runCli(["secret", "set", "memo", "API_TOKEN", "--apply", "--json"], [...homelab({ "apps/memo/values.yaml": null }), ...loginScreen("expired")], { stdin: `${FAKE_SECRETS[1]}\n` });
      expect(r.code).toBe(1);
      expect(r.json.error.next).toBe(LOGIN_NEXT);
      expect(r.calls.filter((c) => c.argv[0] === "infisical").map((c) => [c.argv, c.stdinLength])).toEqual([[SESSION_ARGV, 0]]);
      expectNoSecrets(r);
    },
    SLOW,
  );

  test("세션이 active면 데이터 호출로 넘어간다(확인이 정상 경로를 막지 않는다)", () => {
    const { ctx, calls } = testCtx("plan", [infisicalSession("active"), infisicalList("/apps/memo", { API_TOKEN: FAKE_SECRETS[0] })]);
    expect(ctx.infisical.listKeys("/apps/memo")).toEqual(["API_TOKEN"]);
    expect(calls().calls.map((c) => c.argv[1])).toEqual(["profile", "secrets"]);
  });

  test("조직 이름에 BMP 밖 문자(이모지)가 있어도 SESSION 칸을 읽는다(tabwriter는 코드 포인트 수로 정렬한다)", () => {
    const header = "CURRENT  NAME                   EMAIL                  ORGANIZATION  SESSION  DOMAIN                  DIRECTORY SCOPES\n";
    const row = "*        dummy@example.invalid  dummy@example.invalid  Home 🏠        active   http://127.0.0.1:19446  -\n";
    const { ctx, calls } = testCtx("plan", [rule(SESSION_ARGV, { stdout: header + row }), infisicalList("/apps/memo", { API_TOKEN: FAKE_SECRETS[0] })]);
    expect(ctx.infisical.listKeys("/apps/memo")).toEqual(["API_TOKEN"]);
    expect(calls().calls.map((c) => c.argv[1])).toEqual(["profile", "secrets"]);
  });

  test("profile list를 읽지 못하면 로그인 안내가 아니라 일반 오류다(없음과 읽지 못함을 섞지 않는다)", () => {
    for (const resp of [{ code: 1, stderr: "Unable to read the Infisical config file\n" }, { stdout: "NAME SESSION\n* x active\n" }]) {
      const { ctx, calls } = testCtx("plan", [rule(SESSION_ARGV, resp), rule(["infisical", "secrets", REST], LOGIN_SCREEN)]);
      const e = caught(() => ctx.infisical.listKeys("/apps/memo"));
      expect(e).not.toBeInstanceOf(CliError);
      expect(e.message.startsWith("Infisical 로그인 확인: ")).toBe(true);
      expect(calls().calls.map((c) => c.argv)).toEqual([SESSION_ARGV]);
    }
  });
});
