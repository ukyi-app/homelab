// homelab olive token add. 가짜 claude와 가짜 infisical로만 돈다(fixtures/olive-token/kit.ts).
// 발급하는 시험은 모두 residue로 끝난다: 밖으로 나간 바이트 전체에 토큰의 10자 조각이 없고 폴더와 프로세스가 남지 않는다.
import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { argvFor } from "../../src/core/infisical";
import { OLIVE_MASKED_ALIAS, OLIVE_TOKEN_ALIAS } from "../../src/core/names";
import { TOKEN_EXIT, oliveTokenWrite } from "../../src/core/olive-token";
import { OutputBlocked, render, writeStderr, writeStdout } from "../../src/core/output";
import { armTokenGate, resetTrackedForTests, watchToken } from "../../src/core/secret";
import { Screen, safeLoginUrl } from "../../src/core/token-screen";
import { CLEAN, CLEARED, CODE, FOLDER, LOGIN_CODE, LONG_URL, OTHER, PROD_ID, SLOT, START, TOKEN, URL_LINE, VM_ID, YES, calls, kit, leaked, logged, marks, notes, play, puts, read, residue, running, value } from "../fixtures/olive-token/kit";
import { FAKE_PROJECT, expectPlanReadOnly, infisicalList, infisicalSession, rule, runCli } from "../harness";

const REPO = join(import.meta.dir, "..", "..", "..");
const LIMIT = 120_000;
const ISSUE = ["claude-second", "--apply"];
const REHEARSE = ["claude-second", "--rehearse", "--apply"];
const setupTokens = (k: Parameters<typeof calls>[0]) => calls(k, 'claude ["setup-token"]').length;

describe("계획", () => {
  const folders = (names: string[], project = FAKE_PROJECT, env = "prod") => rule(argvFor.folders(project, "/bot-accounts", env), { stdout: JSON.stringify(names.map((folderName) => ({ folderName }))) });
  const add = (...args: string[]) => ["olive", "token", "add", "claude-second", ...args];

  test("빈 자리면 할 일만 보이고 아무것도 쓰거나 띄우지 않는다", async () => {
    const r = await runCli(add("--json"), [folders(["claude-second"]), infisicalList(FOLDER, {})]);
    expectPlanReadOnly(r);
    expect([r.code, r.json.status, r.json.steps[0].state]).toEqual([0, "pending", "missing"]);
  });

  test("값이 있으면 13, 끝나지 않은 발급이 있으면 40, 정리했다고 하면 다시 계획한다", async () => {
    const filled = await runCli(add("--json"), [folders(["claude-second"]), infisicalList(FOLDER, { CLAUDE_CODE_OAUTH_TOKEN: OTHER, TOKEN_ISSUE: "issued 2026-01-01T00:00:00Z" })]);
    expectPlanReadOnly(filled, { secrets: [OTHER] });
    expect([filled.code, filled.json.error.code, filled.json.error.message.includes(`길이 ${OTHER.length}`)]).toEqual([13, 13, true]);
    for (const [note, flags, code] of [["issued 2026-01-01T00:00:00Z", [], 40], ["started 2026-01-01T00:00:00Z", [], 40], ["모르는 글이 여기 들어 있다", [], 10], ["none pending-review", [], 10], ["stored somewhere", [], 10], ["issued pending-review", ["--checked"], 10], ["issued 2026-01-01T00:00:00Z", ["--checked"], 0], ["none 2026-01-01T00:00:00Z", [], 0]] as const) {
      const r = await runCli(add(...flags), [folders(["claude-second"]), infisicalList(FOLDER, { TOKEN_ISSUE: note })]);
      expect([note, flags.length, r.code]).toEqual([note, flags.length, code]);
      if (code === 10) expect([note, r.stdout.includes("글을 알아보지 못했다"), r.stdout.includes(note)]).toEqual([note, true, false]);
    }
    // --checked는 빈 자리에서만 듣는다.
    const both = await runCli(add("--checked"), [folders(["claude-second"]), infisicalList(FOLDER, { CLAUDE_CODE_OAUTH_TOKEN: OTHER })]);
    expect(both.code).toBe(13);
  });

  test("Infisical 로그인이 없으면 12, 읽지 못하면 10", async () => {
    expect((await runCli(add(), [infisicalSession("expired")])).code).toBe(12);
    expect((await runCli(add(), [rule(argvFor.folders(FAKE_PROJECT, "/bot-accounts"), { code: 1 })])).code).toBe(10);
    expect((await runCli(add(), [], { project: false })).code).toBe(10);
  });

  test("시험 클러스터는 다른 프로젝트와 환경을 본다", async () => {
    const r = await runCli(add("--cluster", "vm"), [folders([], VM_ID, "dev")], { env: { HOMELAB_DEV_PROJECT_ID: VM_ID } });
    expectPlanReadOnly(r);
    expect([r.code, r.stdout.includes("homelab-dev/dev")]).toEqual([0, true]);
  });

  test("연습의 계획은 아무것도 부르지 않는다", async () => {
    const r = await runCli(add("--rehearse"), []);
    expectPlanReadOnly(r, { allowNoCalls: true });
    expect([r.code, r.calls]).toEqual([0, []]);
  });

  test("받지 않는 별칭과 어긋난 플래그는 64이고 친 값을 되찍지 않는다", async () => {
    for (const bad of ["hidden", "Claude", "claude_sub", "-x", "x-", "a".repeat(33), "someone@example.invalid", TOKEN, ["sk", "abcdefgh12345678"].join("-"), ["tskey", "abcdefgh"].join("-")]) {
      const r = await runCli(["olive", "token", "add", bad], []);
      expect([bad, r.code, r.calls.length]).toEqual([bad, 64, 0]);
      if (bad.length > 6) expect([bad, `${r.stdout}${r.stderr}`.includes(bad)]).toEqual([bad, false]);
    }
    for (const flags of [["--rehearse", "--checked"], ["--rehearse", "--cluster", "vm"], ["--cluster", "dev"]]) expect((await runCli(add(...flags), [])).code).toBe(64);
  });
});

describe("다른 곳에 있는 규칙과 갈라지지 않는다", () => {
  test("별칭의 꼴은 올리브 차트가 받는 계정 이름과 같다", () => {
    const defs = JSON.parse(readFileSync(join(REPO, "platform/olive/values.schema.json"), "utf8")).definitions as Record<string, { pattern?: string } | undefined>;
    expect(defs.accountAlias?.pattern).toBe(`^${OLIVE_TOKEN_ALIAS.source}$`);
    // 차트에 가리는 이름의 규칙(maskedAlias)이 있으면 그것과도 같아야 한다.
    if (defs.maskedAlias) expect(defs.maskedAlias.pattern).toBe(OLIVE_MASKED_ALIAS.source);
  });

  test("발급 기록은 토큰과 함께 감독에만 간다: 계정 폴더를 읽는 매핑은 키 하나씩이고 폴더를 통째로 옮기지 않는다", () => {
    const dir = join(REPO, "platform/olive/templates");
    const files = readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")] as const);
    const keys = files.flatMap(([, t]) => [...t.matchAll(/^\s*key: (\/bot-accounts\/.*)$/gm)].map((m) => m[1]!));
    expect(keys).toEqual(["/bot-accounts/{{ $name }}/{{ $.Values.supervisor.account.key }}", "/bot-accounts/{{ $name }}/TOKEN_ISSUE"]);
    expect(files.filter(([, t]) => /^\s*(dataFrom|find|extract):/m.test(t)).map(([f]) => f)).toEqual([]);
    expect(files.filter(([, t]) => t.includes("TOKEN_ISSUE")).map(([f]) => f)).toEqual(["supervisor-externalsecrets.yaml"]);
  });

  test("README의 종료 코드 표가 코드와 같다", () => {
    const text = readFileSync(join(REPO, "cli/README.md"), "utf8");
    const table = text.slice(text.indexOf("| 코드 | 멈춘 때 |"));
    const listed = [...table.slice(0, table.indexOf("\n\n")).matchAll(/^\s*\| (\d+) \|/gm)].map((m) => Number(m[1]));
    expect(listed).toEqual([...Object.values(TOKEN_EXIT)].sort((a, b) => a - b));
  });
});

test("새는지 보는 함수가 조각을 잡는다", () => {
  expect(TOKEN.length).toBe(108);
  for (const bad of [TOKEN, TOKEN.slice(50, 60), `${TOKEN.slice(20, 26)}\x1b[1m\r\n ${TOKEN.slice(26, 32)}`, `\x1b]52;c;${btoa(TOKEN)}\x07`]) expect(leaked(bad)).toBe(true);
  expect(leaked("토큰을 받았습니다. 길이 108")).toBe(false);
});

test("출력 관문은 토큰의 머리나 조각이 섞인 글을 통째로 버리고, 다른 명령의 출력은 바꾸지 않는다", () => {
  const piece = `앞말 ${TOKEN.slice(40, 44)}\x1b[1m\r\n${TOKEN.slice(44, 48)} 뒷말`;
  const head = `앞말 ${["sk", "ant", ""].join("-")} 뒷말`;
  const out: string[] = [];
  const spies = [process.stderr, process.stdout].map((s) => spyOn(s, "write").mockImplementation((t) => (out.push(String(t)), true)));
  const result = (message: string) => ({ command: "olive token add", status: "failed" as const, steps: [], notes: [], next: null, error: { message, next: "x" } });
  try {
    writeStderr(piece);
    expect(out).toEqual([piece]);
    armTokenGate();
    watchToken(TOKEN);
    for (const bad of [piece, head]) {
      out.length = 0;
      writeStderr(bad);
      expect([out.length, out.join("").includes("앞말")]).toEqual([1, false]);
      expect(() => writeStdout(bad)).toThrow(OutputBlocked);
    }
    // 결과는 제어 글자를 글로 바꿔 적으므로 이어진 조각으로 본다.
    for (const bad of [TOKEN.slice(40, 48), head]) for (const json of [false, true]) expect(() => render(result(bad) as never, json)).toThrow(OutputBlocked);
    out.length = 0;
    writeStderr("토큰을 받았습니다. 길이 108\n");
    expect(out).toEqual(["토큰을 받았습니다. 길이 108\n"]);
  } finally {
    spies.forEach((s) => s.mockRestore());
    resetTrackedForTests();
  }
});

test("이름 있는 주소는 호스트와 길이 정한 짝일 때만 받는다", () => {
  const q = "?client_id=a&state=b";
  for (const at of ["claude.ai/oauth/authorize", "claude.com/cai/oauth/authorize"]) expect(safeLoginUrl(`https://${at}${q}`)).toBe(`https://${at}${q}`);
  for (const at of ["claude.com/oauth/authorize", "claude.ai/cai/oauth/authorize", "www.claude.ai/oauth/authorize", "console.anthropic.com/oauth/authorize", "claude.ai/x/oauth/authorize"]) expect([at, safeLoginUrl(`https://${at}${q}`)]).toEqual([at, null]);
  for (const bad of [`http://claude.ai/oauth/authorize${q}`, `https://claude.ai.example.invalid/oauth/authorize${q}`, `https://notclaude.ai/oauth/authorize${q}`, `https://claude.ai@example.invalid/oauth/authorize${q}`, `https://u:p@claude.ai/oauth/authorize${q}`, `https://claude.ai:8443/oauth/authorize${q}`, `https://claude.ai/other${q}`, "https://claude.ai/oauth/authorize?client_id=a", `https://claude.ai/oauth/authorize${q}&x=${["sk", "ant", "x"].join("-")}`, "claude.ai"]) expect([bad, safeLoginUrl(bad)]).toEqual([bad, null]);
});

test("이름 없는 주소는 물음표 뒤가 44자일 때만 화면의 글 그대로 받는다", () => {
  const seen = (url: string, cols = 1_000) => {
    const screen = new Screen(cols, 50);
    screen.feed(` Use the URL below to sign in (c to copy)\r\n${url}\r\n\r\n Paste code here if prompted > `);
    return screen.loginUrl();
  };
  const at = "https://claude.ai/oauth/authorize?";
  expect(LOGIN_CODE.length).toBe(44);
  for (const good of [URL_LINE, `${URL_LINE.slice(0, -1)}=`]) expect(seen(good)).toBe(good);
  for (const bad of [
    URL_LINE.slice(0, -1), `${URL_LINE}x`, `${URL_LINE}=`, `${URL_LINE.slice(0, -2)}==`, `${URL_LINE.slice(0, -1)}.`, `${URL_LINE}#x`, `${at}${LOGIN_CODE}&${LOGIN_CODE}`,
    URL_LINE.replace("https:", "http:"), URL_LINE.replace("claude.ai", "claude.ai.example.invalid"), URL_LINE.replace("claude.ai", "www.claude.ai"), URL_LINE.replace("claude.ai/", "claude.com/cai/"), URL_LINE.replace("/oauth/authorize", "/oauth/other"), URL_LINE.replace("/oauth/authorize", "/x/oauth/authorize"),
  ]) expect([bad, seen(bad)]).toEqual([bad, null]);
  // 접힌 주소는 잇지 않는다.
  expect(seen(URL_LINE, 60)).toBe(null);
});

describe("화면의 모양", () => {
  for (const shape of ["one", "bytes", "chunks", "lines", "box", "color", "cursor", "redraw", "erased", "follow", "renamed", "osc", "hang", "longUrl"])
    for (const cols of [20, 80])
      test.concurrent(`${shape}, 창 너비 ${cols}: 한 번 발급해 온전한 값을 넣고 조각을 내지 않는다`, async () => {
        const k = kit({ shape });
        const r = await play(k, ISSUE, cols);
        expect([r.code, value(k) === TOKEN, setupTokens(k), marks(k)]).toEqual([0, true, 1, ["started", "issued", "stored"]]);
        // 끊기 안내에 쓸 만든 시각과 넣은 시각이 초까지 남는다.
        expect(notes(k).at(-1)).toMatch(/^stored issued=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ stored=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        const url = shape === "longUrl" ? LONG_URL : URL_LINE;
        expect(r.screen).toContain(`\n${url}\r`);
        // 물음표 뒤의 값은 그 한 번만 나온다.
        expect(r.screen.split(url.slice(url.indexOf("?") + 1)).length).toBe(2);
        // 자식의 글은 한 줄도 나오지 않는다.
        for (const text of ["Welcome to", "This will guide", "Browser didn't open", "Paste code", "OAuth token", "열쇠"]) expect([text, r.screen.includes(text)]).toEqual([text, false]);
        expect(residue(k, r)).toEqual(CLEAN);
      }, LIMIT);
});

describe("자식에게 주는 것", () => {
  test.concurrent("빈 0700 폴더와 최소 환경변수만 준다. 토큰은 써 보는 claude의 환경변수에만 간다", async () => {
    const k = kit();
    const r = await play(k, ISSUE);
    const env = (line: string) => / env=(.*)$/.exec(line)![1]!.split(",").filter((n) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(n));
    const base = ["CLAUDE_CONFIG_DIR", "DISABLE_AUTOUPDATER", "HOME", "LANG", "PATH", "TERM", "TMPDIR"];
    expect(calls(k, 'claude ["setup-token"]').map(env)).toEqual([base]);
    expect(calls(k, 'claude ["-p"').map(env)).toEqual([[...base, "CLAUDE_CODE_MAX_RETRIES", "CLAUDE_CODE_OAUTH_TOKEN"].sort()]);
    expect(calls(k, "folder ")).toEqual(["folder mode=700 empty=true homeInside=true"]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("붙여 넣은 코드는 자식에게만 가고 화면에 나오지 않는다", async () => {
    const k = kit({ code: CODE });
    const r = await play(k, ISSUE, 80, [START, YES, ["코드가 없으면 그대로 두세요", `\r${CODE}\r`]]);
    expect([r.code, value(k) === TOKEN, r.screen.includes("fakecode")]).toEqual([0, true, false]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("길이가 다른 토큰도 받는다", async () => {
    const token = `${TOKEN}FAKEFAKE`;
    const k = kit({ shape: "lines", token });
    const r = await play(k, ISSUE, 40);
    expect([r.code, value(k) === token]).toEqual([0, true]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("시험 클러스터의 자리에 넣고 운영의 자리는 건드리지 않는다", async () => {
    const k = kit();
    const r = await play(k, [...ISSUE, "--cluster", "vm"]);
    expect([r.code, value(k), value(k, `${VM_ID} dev ${FOLDER}/CLAUDE_CODE_OAUTH_TOKEN`) === TOKEN]).toEqual([0, null, true]);
    expect(calls(k, "infisical").filter((l) => l.includes(PROD_ID))).toEqual([]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);
});

describe("알아보지 못하거나 끊기면 아무것도 내지 않고 멈춘다", () => {
  test.concurrent("토큰의 머리가 바뀜: 값을 내지 않고 35, 다시 실행해도 발급하지 않고 40", async () => {
    const k = kit({ shape: "newform" });
    const r = await play(k, ISSUE);
    expect([r.code, value(k), marks(k)]).toEqual([35, null, ["started"]]);
    const again = await play(k, ISSUE);
    expect([again.code, setupTokens(k)]).toEqual([40, 1]);
    expect(residue(k, r, again)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("토큰을 찍다가 claude가 죽음: 앞 조각을 넣지 않고 35", async () => {
    const k = kit({ shape: "cut" });
    const r = await play(k, ISSUE);
    expect([r.code, value(k), marks(k)]).toEqual([35, null, ["started", "issued"]]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129], ["SIGKILL", null]] as const)
    test.concurrent(`토큰을 받은 뒤 도구가 ${signal}로 끊김: 다음 실행이 새로 발급하지 않는다`, async () => {
      const k = kit({ probe: ["slow"] });
      const r = await play(k, ISSUE, 80, [START], (screen, p) => {
        if (screen.includes("답이 오는지")) p.kill(signal);
      });
      expect([r.code, value(k)]).toEqual([code, null]);
      if (signal !== "SIGKILL") expect([r.screen.includes("만든 토큰은 넣지 않았다"), r.screen.includes("다시 발급하지 마세요")]).toEqual([true, true]);
      const again = await play(k, ISSUE);
      expect([again.code, setupTokens(k)]).toEqual([40, 1]);
      const left = residue(k, r, again);
      // SIGKILL은 도구가 치울 틈이 없다. 그 밖의 신호에는 폴더와 자식이 모두 사라진다.
      expect(signal === "SIGKILL" ? { ...left, tmp: [], alive: 0 } : left).toEqual(CLEAN);
    }, LIMIT);

  for (const [signal, code] of [["SIGINT", 20], ["SIGTERM", 143], ["SIGHUP", 129]] as const)
    test.concurrent(`주소를 보여 준 뒤 ${signal}: ${code}, 토큰이 생겼을 수 있다고 알리고 claude와 폴더를 남기지 않는다`, async () => {
      const k = kit({ shape: "stubborn" });
      const r = await play(k, ISSUE, 80, [START], (screen, p) => {
        if (screen.includes(URL_LINE)) p.kill(signal);
      });
      expect([r.code, value(k), marks(k)]).toEqual([code, null, ["started"]]);
      expect([r.screen.includes("토큰이 생겼을 수 있다"), r.screen.includes("다시 발급하지 마세요")]).toEqual([true, true]);
      expect(residue(k, r)).toEqual(CLEAN);
    }, LIMIT);

  test.concurrent("값이 나온 뒤 받았다고 알리기 전에 SIGINT: 20, 만든 토큰을 넣지 않았다고 알린다", async () => {
    const k = kit({ shape: "hang" });
    let outer: { kill(s: "SIGINT"): void } | undefined;
    const played = play(k, ISSUE, 80, [START], (_, p) => (outer = p));
    while (!read(k.log).includes("printed")) await Bun.sleep(20);
    await Bun.sleep(200);
    outer!.kill("SIGINT");
    const r = await played;
    expect([r.code, value(k), r.screen.includes("만든 토큰은 넣지 않았다"), r.screen.includes("다시 발급하지 마세요")]).toEqual([20, null, true, true]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("시작 물음에서 SIGINT: 토큰이 없으므로 130이고 경고하지 않는다", async () => {
    const k = kit();
    const r = await play(k, ISSUE, 80, [], (screen, p) => {
      if (screen.includes("시작하려면 Enter")) p.kill("SIGINT");
    });
    expect([r.code, setupTokens(k), r.screen.includes("다시 발급하지 마세요")]).toEqual([130, 0, false]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  for (const shape of ["announced", "announcedErased"])
    test.concurrent(`발급됐다는 안내만 나오고 값이 없음(${shape}): 35, 다시 실행해도 발급하지 않고 40`, async () => {
      const k = kit({ shape, urlMs: 4_000 });
      const r = await play(k, ISSUE);
      expect([r.code, value(k), marks(k)]).toEqual([35, null, ["started"]]);
      const again = await play(k, ISSUE);
      expect([again.code, setupTokens(k)]).toEqual([40, 1]);
      expect(residue(k, r, again)).toEqual(CLEAN);
    }, LIMIT);

  test.concurrent("주소를 보여 준 뒤 도구가 실패함: 35, --checked로 시작했어도 그 명령을 다시 하라고 하지 않는다", async () => {
    const k = kit({ shape: "stubborn", note: "issued 2026-01-01T00:00:00Z", preload: "fail-after-url.ts" });
    const r = await play(k, [...ISSUE, "--checked"], 80, [CLEARED, YES]);
    expect([r.code, r.screen.includes("다시 발급하지 마세요"), r.screen.includes("--checked"), marks(k)]).toEqual([35, true, false, ["started"]]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  for (const shape of ["noUrl", "otherHost"])
    test.concurrent(`로그인 주소를 알아보지 못함(${shape}): 36, 다시 해도 된다`, async () => {
      const k = kit({ shape, urlMs: 4_000 });
      const r = await play(k, ISSUE);
      expect([r.code, marks(k), r.screen.includes("https://"), r.screen.includes(LOGIN_CODE.slice(0, 10))]).toEqual([36, ["started", "none"], false, false]);
      expect(residue(k, r)).toEqual(CLEAN);
    }, LIMIT);
});

describe("한 번 발급한 토큰을 버리지 않는다", () => {
  test.concurrent("Infisical 넣기가 두 번 실패해도 같은 토큰으로 다시 넣는다", async () => {
    const k = kit({ putFails: 2 });
    const r = await play(k, ISSUE, 80, [START, YES, ["같은 토큰으로 다시 넣습니다", "\r"]]);
    expect([r.code, value(k) === TOKEN, setupTokens(k), puts(k)]).toEqual([0, true, 1, 3]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("확인하는 동안 서버에 닿지 못하면 같은 토큰으로 다시 확인한다", async () => {
    const k = kit({ probe: ["net", "limit"] });
    const r = await play(k, ISSUE, 80, [START, YES, ["확인하지 못했습니다", "\r"]]);
    expect([r.code, value(k) === TOKEN, setupTokens(k), calls(k, 'claude ["-p"').length]).toEqual([0, true, 1, 3]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("확인할 claude를 띄우지 못하면 같은 토큰으로 다시 확인한다", async () => {
    const k = kit({ shape: "vanish", note: "issued 2026-01-01T00:00:00Z" });
    const claude = join(k.dir, "bin", "claude");
    let back = false;
    const r = await play(k, [...ISSUE, "--checked"], 80, [CLEARED, YES], (screen, p) => {
      if (back || !screen.includes("확인하지 못했습니다")) return;
      back = true;
      renameSync(`${claude}.gone`, claude);
      p.terminal?.write("\r");
    });
    expect([r.code, value(k) === TOKEN, setupTokens(k), calls(k, 'claude ["-p"').length]).toEqual([0, true, 1, 1]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("claude가 먼저 끝나고 그 자손이 출력을 쥐고 있음: 기다리지 않고 이어 가며, 끝난 claude의 묶음에 신호를 보내지 않는다", async () => {
    const k = kit({ shape: "leaves", probe: ["holds"] });
    const r = await play(k, ISSUE);
    const pids = ["leaves", "holds"].map((name) => logged(k, name));
    try {
      expect([r.code, value(k) === TOKEN, calls(k, 'claude ["-p"').length, pids.map(running)]).toEqual([0, true, 1, [true, true]]);
      expect(residue(k, r)).toEqual(CLEAN);
    } finally {
      for (const pid of pids) if (running(pid)) process.kill(pid, "SIGKILL");
    }
  }, LIMIT);

  test.concurrent("확인용 claude가 정한 시간 안에 답하지 않음: 묶음째 끝내고 같은 토큰으로 다시 확인한다", async () => {
    const k = kit({ probe: ["stuck"], urlMs: 8_000 });
    const r = await play(k, ISSUE, 80, [START, YES, ["확인하지 못했습니다", "\r"]]);
    expect([r.code, value(k) === TOKEN, setupTokens(k), calls(k, 'claude ["-p"').length, running(logged(k, "stuck"))]).toEqual([0, true, 1, 2, false]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("받은 뒤의 Ctrl+C 한 번은 버리지 않고, 두 번이면 넣지 않고 20", async () => {
    for (const [times, code] of [[1, 0], [2, 20]] as const) {
      const k = kit({ probe: ["slow"] });
      let sent = 0;
      const r = await play(k, ISSUE, 80, [START, YES], (screen, p) => {
        if (sent === 0 && screen.includes("답이 오는지")) {
          sent = 1;
          p.terminal?.write("\x03");
        }
        if (sent === 1 && times === 2 && screen.includes("한 번 더 누르세요")) {
          sent = 2;
          p.terminal?.write("\x03");
        }
      });
      expect([times, r.code, value(k) === TOKEN, r.screen.includes("한 번 더 누르세요")]).toEqual([times, code, times === 1, true]);
      expect(residue(k, r)).toEqual(CLEAN);
    }
  }, LIMIT);
});

describe("넣지 않고 멈춘다", () => {
  for (const [name, setup, code] of [
    ["Infisical 로그인이 끝남", { session: "expired" }, 12],
    ["Infisical에 쓰지 못함", { noteFails: true }, 10],
    ["앞 실행이 발급만 하고 끊김", { note: "issued 2026-01-01T00:00:00Z" }, 40],
    ["발급 기록의 글을 알아보지 못함", { note: "none pending-review" }, 10],
    ["값이 이미 있음", { value: OTHER }, 13],
  ] as const)
    test.concurrent(`${name}: ${code}, claude를 부르지 않는다`, async () => {
      const k = kit(setup);
      const r = await play(k, ISSUE);
      expect([r.code, setupTokens(k), puts(k), marks(k)]).toEqual([code, 0, 0, []]);
      expect(residue(k, r)).toEqual(CLEAN);
    }, LIMIT);

  test.concurrent("같은 별칭을 HOME이 다른 두 창에서 시작함: 한 창만 발급하고 다른 창은 10", async () => {
    const k = kit({ together: true });
    const outers: { exitCode: number | null; terminal?: { write(s: string): unknown } }[] = [];
    let ready = 0;
    const one = (HOME: string) => {
      let counted = false;
      const count = () => {
        if (counted) return;
        counted = true;
        // 두 창이 모두 물음에 닿았거나 끝난 뒤에 Enter를 누른다.
        if (++ready === 2) for (const p of outers) if (p.exitCode === null) p.terminal?.write("\r");
      };
      return play({ ...k, env: { ...k.env, HOME } }, ISSUE, 80, [YES], (screen, p) => {
        if (!outers.includes(p)) outers.push(p);
        if (screen.includes("시작하려면 Enter")) count();
      }).finally(count);
    };
    const otherHome = join(k.dir, "other-home");
    mkdirSync(otherHome);
    const [a, b] = await Promise.all([one(k.dir), one(otherHome)]);
    expect([setupTokens(k), [a.code, b.code].sort((x, y) => x! - y!), `${a.screen}${b.screen}`.includes("다른 창에서 같은 별칭의 토큰을 발급하고 있다")]).toEqual([1, [0, 10], true]);
    expect([value(k) === TOKEN, marks(k)]).toEqual([true, ["started", "issued", "stored"]]);
    expect(residue(k, a, b)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("잠금 파일은 다른 사용자도 읽을 수 있고, 쓸 수 없는 파일도 잠근다. 링크이거나 폴더가 없으면 발급하지 않고 10", async () => {
    const k = kit();
    const cancelled = await play(k, ISSUE, 80, [["시작하려면 Enter", "\x03"]]);
    const lock = join(k.locks, readdirSync(k.locks)[0]!);
    expect([cancelled.code, readdirSync(k.locks).length, statSync(lock).mode & 0o777]).toEqual([130, 1, 0o644]);
    renameSync(lock, `${lock}.real`);
    symlinkSync(`${lock}.real`, lock);
    const linked = await play(k, ISSUE);
    renameSync(`${lock}.real`, lock);
    renameSync(k.locks, `${k.locks}.gone`);
    const missing = await play(k, ISSUE);
    for (const r of [linked, missing]) expect([r.code, r.screen.includes("잠금 파일"), setupTokens(k), marks(k)]).toEqual([10, true, 0, []]);
    renameSync(`${k.locks}.gone`, k.locks);
    chmodSync(lock, 0o444);
    const r = await play(k, ISSUE);
    expect([r.code, value(k) === TOKEN]).toEqual([0, true]);
    expect(residue(k, cancelled, linked, missing, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("시작 기록을 적고도 실패로 답함: 10, 그 칸을 다른 글로 덮지 않는다", async () => {
    const k = kit({ noteLost: true });
    const r = await play(k, ISSUE);
    expect([r.code, setupTokens(k), marks(k)]).toEqual([10, 0, ["started"]]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("주소를 알아보지 못했어도 다른 실행이 적은 발급 기록은 지우지 않는다", async () => {
    const other = "issued 2026-01-01T00:00:00Z";
    const k = kit({ shape: "noUrl", urlMs: 4_000, foreignNote: other });
    const r = await play(k, ISSUE);
    expect([r.code, value(k, SLOT.replace("CLAUDE_CODE_OAUTH_TOKEN", "TOKEN_ISSUE"))]).toEqual([36, other]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("시작 물음에서 Ctrl+C: 130, 발급도 기록도 없다", async () => {
    const k = kit();
    const r = await play(k, ISSUE, 80, [["시작하려면 Enter", "\x03"]]);
    expect([r.code, setupTokens(k), marks(k)]).toEqual([130, 0, []]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("다른 계정으로 승인함: 37, 넣지 않는다", async () => {
    const k = kit();
    const r = await play(k, ISSUE, 80, [START, ["있으면 y", "n\r"]]);
    expect([r.code, value(k), puts(k)]).toEqual([37, null, 0]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("발급하는 사이 그 자리에 값이 생김: 13, 그 값을 덮어쓰지 않는다", async () => {
    const k = kit({ race: OTHER });
    const r = await play(k, ISSUE);
    expect([r.code, value(k) === OTHER, puts(k), setupTokens(k)]).toEqual([13, true, 0, 1]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("앞 실행의 줄을 정리한 뒤 --checked를 주고, 보여 준 기록에 y라고 답하면 다시 발급한다", async () => {
    const k = kit({ note: "issued 2026-01-01T00:00:00Z" });
    const r = await play(k, [...ISSUE, "--checked"], 80, [CLEARED, YES]);
    expect([r.code, value(k) === TOKEN, setupTokens(k), marks(k)]).toEqual([0, true, 1, ["started", "issued", "stored"]]);
    expect([r.screen.includes("토큰을 받았다(issued), 2026-01-01 09:00:00"), r.screen.includes("시작하려면 Enter")]).toEqual([true, false]);
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);

  test.concurrent("--checked의 물음에 y가 아닌 답: 40, 발급하지 않고 기록을 그대로 둔다", async () => {
    // 빈 입력, 다른 글, 입력의 끝(Ctrl+D), y를 치다 만 입력의 끝.
    for (const keys of ["\r", "n\r", "\x04", "y\x04"]) {
      const k = kit({ note: "started 2026-01-01T00:00:00Z" });
      const r = await play(k, [...ISSUE, "--checked"], 80, [[CLEARED[0], keys]]);
      expect([keys, r.code, setupTokens(k), marks(k), r.screen.includes("발급을 시작했다(started), 2026-01-01 09:00:00")]).toEqual([keys, 40, 0, [], true]);
      expect(residue(k, r)).toEqual(CLEAN);
    }
  }, LIMIT);

  test.concurrent("--checked의 물음에 답하는 사이 기록이 바뀜: 40, 발급하지 않고 그 기록을 덮지 않는다", async () => {
    // 비어 있던 자리에 다른 기기의 시작 기록이 생긴 경우도 --checked로 지나지 않는다.
    for (const [before, after] of [["issued 2026-01-01T00:00:00Z", "issued 2026-01-01T00:00:01Z"], ["started 2026-01-01T00:00:00Z", "none 2026-01-01T00:00:01Z"], [undefined, "started 2026-01-01T00:00:01Z"]] as const) {
      const k = kit({ note: before });
      const slotName = SLOT.replace("CLAUDE_CODE_OAUTH_TOKEN", "TOKEN_ISSUE");
      const [seen, keys] = before ? CLEARED : START;
      let changed = false;
      const r = await play(k, [...ISSUE, "--checked"], 80, [], (screen, p) => {
        if (changed || !screen.includes(seen)) return;
        changed = true;
        const s = JSON.parse(read(k.storeFile));
        s.values[slotName] = after;
        writeFileSync(k.storeFile, JSON.stringify(s));
        p.terminal?.write(keys);
      });
      expect([before, r.code, setupTokens(k), marks(k), value(k, slotName)]).toEqual([before, 40, 0, [], after]);
      expect(residue(k, r)).toEqual(CLEAN);
    }
  }, LIMIT);

  // 한 창이 다른 창을 기다리므로 함께 도는 수를 나눠 쓰는 시험들과 섞지 않는다.
  for (const early of [false, true]) test(`--checked로 먼저 띄워 둔 창이 있는 사이 다른 창이 토큰을 받고 멈춤${early ? ", 물음이 나오기 전에 y를 미리 침" : ""}: 그 기록을 보여 주고, 확인이 없으면 다시 발급하지 않고 40`, async () => {
    const k = kit({ note: "started 2026-01-01T00:00:00Z", probe: ["slow"] });
    const { HOMELAB_INFISICAL_PROJECT_ID: _, ...noId } = k.env;
    let first: ReturnType<typeof play> | undefined;
    let typed = false;
    const second = await play({ ...k, env: noId }, [...ISSUE, "--checked"], 80, [START, [CLEARED[0], "\r"], YES], (screen, p) => {
      // 이 줄과 물음 사이에 잠금과 infisical 호출이 이벤트 루프를 멈춘 채 돈다.
      if (early && !typed && screen.includes("1/1 olive-token")) {
        typed = true;
        p.terminal?.write("y\r");
      }
      if (first || !screen.includes("project ID: ")) return;
      first = play(k, [...ISSUE, "--checked"], 80, [START, CLEARED, ["답이 오는지", "\x03"], ["한 번 더 누르세요", "\x03"]]);
      void first.then(() => p.terminal?.write(`${PROD_ID}\r`));
    });
    const stopped = await first!;
    expect([setupTokens(k), stopped.code, second.code, marks(k)]).toEqual([1, 20, 40, ["started", "issued"]]);
    expect(typed).toBe(early);
    expect([second.screen.includes("토큰을 받았다(issued)"), second.screen.includes("발급을 시작했다(started)")]).toEqual([true, false]);
    expect(residue(k, stopped, second)).toEqual(CLEAN);
  }, LIMIT);
});

describe("연습", () => {
  test.concurrent("주소를 알아보면 그 사실만 말하고 끝낸다. 주소와 호스트를 내지 않고, 자식에게 치지 않고, Infisical을 부르지 않는다", async () => {
    // 끝내라는 신호를 듣지 않는 자식과, 자식의 묶음에 있는 프로세스도 끝낸다.
    for (const shape of ["waits", "stubborn", "grandchild"]) {
      const k = kit({ shape });
      const r = await play(k, REHEARSE);
      expect([shape, r.code, r.screen.includes("주소를 알아봤습니다."), r.screen.includes("이 명령이 띄운 claude는 끝났습니다. 그 claude가 따로 띄운 프로세스까지는 보지 않습니다."), r.screen.includes("임시 폴더는 지웠습니다.")]).toEqual([shape, 0, true, true, true]);
      for (const part of ["https://", "claude.ai", LOGIN_CODE.slice(0, 10)]) expect([shape, part, r.screen.includes(part)]).toEqual([shape, part, false]);
      expect([shape, calls(k, "infisical"), calls(k, "typed")]).toEqual([shape, [], []]);
      if (shape === "grandchild") expect([logged(k, shape) > 0, running(logged(k, shape))]).toEqual([true, false]);
      expect(residue(k, r)).toEqual(CLEAN);
    }
  }, LIMIT);

  for (const shape of ["noUrl", "otherHost"])
    test.concurrent(`주소를 알아보지 못함(${shape}): 36`, async () => {
      const k = kit({ shape, urlMs: 4_000 });
      const r = await play(k, REHEARSE);
      expect([r.code, r.screen.includes("https://"), r.screen.includes(LOGIN_CODE.slice(0, 10)), calls(k, "infisical")]).toEqual([36, false, false, []]);
      expect(residue(k, r)).toEqual(CLEAN);
    }, LIMIT);

  for (const shape of ["tokenEarly", "oscEarly"])
    test.concurrent(`토큰 꼴이 보임(${shape}): 38, 그 사실만 말한다`, async () => {
      const k = kit({ shape });
      const r = await play(k, REHEARSE);
      expect([r.code, r.screen.includes("토큰 꼴이 화면에 보였다"), calls(k, "infisical")]).toEqual([38, true, []]);
      expect(residue(k, r)).toEqual(CLEAN);
    }, LIMIT);

  for (const shape of ["announced", "announcedErased"])
    test.concurrent(`발급됐다는 안내가 나옴(${shape}): 38, 토큰이 없다고 하지 않는다`, async () => {
      const k = kit({ shape, urlMs: 4_000 });
      const r = await play(k, REHEARSE);
      expect([r.code, r.screen.includes("토큰이 발급됐다는 안내가 화면에 보였다"), r.screen.includes("토큰은 생기지 않았습니다")]).toEqual([38, true, false]);
      expect(residue(k, r)).toEqual(CLEAN);
    }, LIMIT);

  test("띄운 claude가 신호를 받고도 끝나지 않음: 39, 끝났다고 하지 않는다", async () => {
    const k = kit({ shape: "waits" });
    const none = (() => {
      throw new Error("연습은 Infisical을 부르지 않는다");
    }) as never;
    const w = oliveTokenWrite(none, none, none, { env: k.env, live: () => true, alive: () => {}, isTTY: false, quietMs: 1_500, urlMs: 20_000 });
    const out: string[] = [];
    // 커널에서 멈춘 프로세스처럼 신호가 듣지 않게 한다.
    const kill = spyOn(process, "kill").mockImplementation(() => true);
    const write = spyOn(process.stderr, "write").mockImplementation((t) => (out.push(String(t)), true));
    let e: { code: number; message: string } | null;
    let sent: unknown[][];
    try {
      e = await w.rehearse().then(() => null, (x) => x);
      sent = kill.mock.calls.map((c) => [...c]);
    } finally {
      kill.mockRestore();
      write.mockRestore();
      resetTrackedForTests();
    }
    const pid = Number(/pid=(\d+)/.exec(read(k.log))![1]);
    if (running(pid)) process.kill(pid, "SIGKILL");
    expect([e?.code, e?.message.includes("띄운 claude를 끝내지 못했다"), out.join("").includes("끝났습니다")]).toEqual([39, true, false]);
    expect(sent).toEqual([[-pid, "SIGKILL"]]);
  }, LIMIT);

  test.concurrent("폴더가 남음: 39", async () => {
    const k = kit({ shape: "locked" });
    const r = await play(k, REHEARSE);
    expect([r.code, r.screen.includes("를 지우지 못했다"), readdirSync(k.tmp).length]).toEqual([39, true, 1]);
    const dir = join(k.tmp, readdirSync(k.tmp)[0]!);
    chmodSync(join(dir, "config", "locked"), 0o700);
    rmSync(dir, { recursive: true });
    expect(residue(k, r)).toEqual(CLEAN);
  }, LIMIT);
});

test("claude가 없으면 10으로 멈춘다", async () => {
  const k = kit();
  rmSync(join(k.dir, "bin", "claude"));
  const r = await play(k, ISSUE);
  expect([r.code, marks(k), read(k.log).includes("claude")]).toEqual([10, [], false]);
  expect(residue(k, r)).toEqual(CLEAN);
}, LIMIT);
