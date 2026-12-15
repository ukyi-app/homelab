// PATH 스텁 시험 장치(설계 C.7·L50: 외부 명령 argv를 기록해 plan의 쓰기 부명령 0건을 단언한다).
// 두 쓰임:
// - runCli: 실제 하위 프로세스로 `bun cli/src/main.ts`를 돌린다. PATH는 스텁 폴더 하나, HOME은 임시 폴더라
//   사람의 실제 gh·kubectl·infisical·kubeconfig에 닿을 길이 없다.
// - testCtx: 같은 프로세스에서 Ctx를 만들어 단계·어댑터를 직접 부른다. exec는 같은 스텁 PATH를 쓴다.
import { expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadCtx, WriteCtx } from "../src/core/command";
import { PLAN_WRITE_BLOCKED } from "../src/core/exec";
import { makeRuntime } from "../src/core/runtime";
import { argvFor as ghArgv } from "../src/core/github";
import { argvFor as infisicalArgv } from "../src/core/infisical";
import { kubectlArgv } from "../src/core/kubectl";
import type { Mode, Result } from "../src/core/result";
import { classify } from "../src/core/writes";
import { removeTree } from "./remove-tree";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const STUB = join(import.meta.dir, "stub.ts");

// 시험용 가짜 값. 시크릿 단언의 기본 목록이다.
export const FAKE_PROJECT = "00000000-0000-4000-8000-000000000000";
export const FAKE_SECRETS = ["fakevalue-aaaa-bbbb-cccc", "fakevalue-dddd-eeee-ffff"];
export const FAKE_SHA = "a".repeat(40);

export const DEFAULT_TOOLS = ["gh", "git", "kubectl", "infisical", "curl", "terraform", "jq", "tf-github.sh"];

// 규칙 argv 끝에 두면 나머지 인자는 아무거나.
export const REST = "...";

// echoEnv: 스텁이 받은 환경변수 중 이 이름들을 JSON으로 stdout에 낸다.
// materialize: 스텁이 argv 마지막 인자(clone 목적지) 아래에 파일을 만든다. 값 "stub"은 스텁 실행 파일(github 위임 시험).
// echoCwd: 스텁이 실행된 폴더를 stdout에 낸다.
// holdMs: stdout을 낸 뒤 이만큼 살아 있는다(port-forward 흉내). writeLastArg: argv 마지막 경로에 이 내용을 쓴다(래퍼 --plan-json 흉내).
// recordEnv: 스텁이 받은 환경변수 중 이 이름들을 원장의 env에 적는다(stdio를 상속하는 위임 호출의 환경 확인).
// homeWrite: 스텁이 $HOME 아래에 파일을 쓰려 한다(Infisical 로컬 백업 흉내, force면 권한을 무시하는 파일시스템 흉내).
export type Resp = { stdout?: string; stderr?: string; code?: number; sleepMs?: number; echoEnv?: string[]; materialize?: Record<string, string>; echoCwd?: boolean; homeWrite?: { path: string; force?: boolean }; recordEnv?: string[]; holdMs?: number; writeLastArg?: string };
export type Matcher = string | RegExp;
export type Rule = { argv: Matcher[]; responses: Resp[]; captureStdin?: boolean; noStdin?: boolean };
export type Call = { argv: string[]; stdinLength: number; stdinSha256: string; stdin?: string; rule: number | null; cwd: string; homeWrite?: "written" | "denied"; env?: Record<string, string | null> };

// noStdin: 스텁이 stdin을 읽지 않는다(github 위임처럼 부모 stdin을 넘기는 호출).
export function rule(argv: Matcher[], resp: Resp | Resp[] = {}, opts: { captureStdin?: boolean; noStdin?: boolean } = {}): Rule {
  return { argv, responses: Array.isArray(resp) ? resp : [resp], captureStdin: opts.captureStdin, noStdin: opts.noStdin };
}

export function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

// 어댑터 argv에 맞춘 규칙 도우미. 어댑터가 argv를 바꾸면 여기도 따라온다.
export function ghResponse(status: number, json: unknown): Resp {
  return { stdout: `HTTP/2.0 ${status} X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(json)}`, code: status < 300 ? 0 : 1 };
}
export function ghGet(path: string, status: number | Resp[], json?: unknown): Rule {
  return rule(ghArgv.get(path), Array.isArray(status) ? status : ghResponse(status, json));
}
export function ghSend(method: string, path: string, status: number | Resp[], json?: unknown): Rule {
  return rule(ghArgv.send(method, path), Array.isArray(status) ? status : ghResponse(status, json), { captureStdin: true });
}
export function infisicalList(path: string, entries: Record<string, string> | Resp[]): Rule {
  // 빈 목록은 0.45.21 실제 출력처럼 null이다.
  const list = Array.isArray(entries) ? [] : Object.entries(entries).map(([secretKey, secretValue]) => ({ secretKey, secretValue }));
  const resp = Array.isArray(entries) ? entries : { stdout: list.length ? JSON.stringify(list) : "null" };
  return rule(infisicalArgv.list(FAKE_PROJECT, path), resp);
}
export function infisicalSet(path: string, resp: Resp | Resp[] = {}): Rule {
  return rule(infisicalArgv.set(FAKE_PROJECT, path), resp);
}
// `infisical profile list` 응답(0.45.21을 가짜 HOME·로컬 가짜 서버로 돌려 받은 출력 그대로). core/infisical.ts sessionOf가 읽는다.
// absent는 프로필이 하나도 없을 때(stdout 빈 채 exit 0).
const PROFILE_HEADER = "CURRENT  NAME                   EMAIL                  ORGANIZATION  SESSION  DOMAIN                  DIRECTORY SCOPES\n";
export const INFISICAL_SESSION: Record<"active" | "expired" | "none" | "absent", Resp> = {
  active: { stdout: `${PROFILE_HEADER}*        dummy@example.invalid  dummy@example.invalid  -             active   http://127.0.0.1:19446  -\n` },
  expired: { stdout: `${PROFILE_HEADER}*        dummy@example.invalid  dummy@example.invalid  -             expired  http://127.0.0.1:19446  -\n` },
  none: { stdout: `${PROFILE_HEADER}*        dummy@example.invalid  dummy@example.invalid  -             none     http://127.0.0.1:19446  -\n` },
  absent: { stderr: "No login profiles found. Run [infisical login] to create one.\n" },
};
export function infisicalSession(state: keyof typeof INFISICAL_SESSION): Rule {
  return rule(infisicalArgv.session(), INFISICAL_SESSION[state]);
}

export function kubectlRule(args: Matcher[], resp: Resp | Resp[] = {}): Rule {
  return rule(kubectlArgv(args as string[]) as Matcher[], resp);
}

function shq(v: string): string {
  return `'${v.replaceAll("'", `'\\''`)}'`;
}

// 스텁 폴더는 실행마다 mkdtemp로 만든 뿌리(homelab-cli-test-run-*) 아래에 두고, 이 실행이 만든 뿌리만 지운다.
// 함정: PID 이름의 뿌리를 두고 죽은 PID의 것을 지우면, /tmp를 나눠 쓰는 다른 PID 네임스페이스의
// 살아 있는 실행도 kill(pid, 0)이 ESRCH라 남의 스텁·원장·HOME을 지운다(간헐 실패).
// 함정(bun 1.4.3 실측): bun test에서는 process.on("exit")·beforeExit가 돌지 않는다. 그래서 runCli는 끝나자마자
// 자기 폴더를 지우고, 뿌리는 preload(setup.ts)의 afterAll이 지운다. --bail 실패 종료·신호에서는 afterAll도 돌지 않으므로
// 그 경우는 실행 감싸개(cli/test/run.ts)가 전용 TMPDIR째 회수한다. 남의 것은 어느 쪽도 건드리지 않는다.
let root: string | null = null;

export function testRoot(): string {
  root ??= mkdtempSync(join(tmpdir(), "homelab-cli-test-run-"));
  return root;
}

export function removeTestRoot(): void {
  if (root === null) return;
  removeTree(root);
  root = null;
}


function stubDir(rules: Rule[], tools?: string[]): { dir: string; bin: string; home: string; auto: number } {
  const dir = mkdtempSync(join(testRoot(), "s-"));
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  mkdirSync(bin);
  mkdirSync(home);
  // Infisical 어댑터는 호출마다 세션부터 본다. 기본은 로그인된 상태이고 규칙 끝에 붙어 시험의 규칙이 앞선다.
  // 이 기본 규칙에 맞은 호출은 원장 요약에서 뺀다(summarize). 세션 확인을 보는 시험은 infisicalSession 규칙을 직접 둔다.
  const auto = rules.length;
  rules = [...rules, infisicalSession("active")];
  const names = new Set(tools ?? [...DEFAULT_TOOLS, ...rules.map((r) => String(r.argv[0]))]);
  for (const name of names) {
    const p = join(bin, name);
    // bun을 절대 경로로 부른다(PATH에 bun이 없다). bun 셔뱅을 직접 쓰지 않는 이유: bun은 .sh 이름의 파일을
    // Bun Shell 스크립트로 돌려 tf-github.sh 스텁이 깨진다. $0은 도구 이름을 알려 준다.
    writeFileSync(p, `#!/bin/sh\nexec ${shq(process.execPath)} ${shq(STUB)} "$0" "$@"\n`);
    chmodSync(p, 0o755);
  }
  const serial = rules.map((r) => {
    const rest = r.argv[r.argv.length - 1] === REST;
    const argv = (rest ? r.argv.slice(0, -1) : r.argv).map((m) => (typeof m === "string" ? m : { re: m.source }));
    return { argv, rest, responses: r.responses, captureStdin: r.captureStdin, noStdin: r.noStdin };
  });
  writeFileSync(join(dir, "rules.json"), JSON.stringify(serial));
  return { dir, bin, home, auto };
}

function readLedger(dir: string): Call[] {
  const f = join(dir, "ledger.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export type CliRun = { code: number; stdout: string; stderr: string; json: any; calls: Call[]; writes: Call[]; unmatched: Call[] };

// extraPath: 스텁 폴더 뒤에 붙일 PATH(실제 래퍼처럼 sed·find·bash가 필요한 시험만). 스텁 도구는 앞에서 가린다.
export type RunOpts = { env?: Record<string, string>; stdin?: string; tools?: string[]; project?: boolean; extraPath?: string[]; cwd?: string };

function baseEnv(s: { dir: string; bin: string; home: string }, opts: RunOpts): Record<string, string> {
  return {
    PATH: [s.bin, ...(opts.extraPath ?? [])].join(":"),
    HOME: s.home,
    TMPDIR: s.dir,
    HOMELAB_STUB_DIR: s.dir,
    // 타임아웃 주입 시험이 오래 기다리지 않게 한다. 스텁의 sleepMs를 이보다 길게 주면 시간 초과다.
    HOMELAB_TEST_TIMEOUT_MS: "3000",
    // 기다림 어댑터(waitSecret·forceSync·waitAof)의 간격을 줄인다.
    HOMELAB_TEST_POLL_MS: "20",
    ...(opts.project === false ? {} : { HOMELAB_INFISICAL_PROJECT_ID: FAKE_PROJECT }),
    ...opts.env,
  };
}

// core 임시 폴더(homelab-cli-<용도>-*)로의 git clone은 쓰기로 세지 않는다. exec도 같은 예외만 허용한다(github 위임의 실행 사본).
// 하위 프로세스(runCli)는 TMPDIR가 스텁 폴더라 위치가 달라 이름 꼴로만 본다.
const OWNED_CLONE = /\/homelab-cli-[a-z0-9]+-[^/]+\/tree$/;
const tempClone = (c: Call) => c.argv[0] === "git" && c.argv.includes("clone") && OWNED_CLONE.test(c.argv.at(-1) ?? "");

function summarize(all: Call[], auto: number) {
  const calls = all.filter((c) => c.rule !== auto);
  return { calls, writes: calls.filter((c) => classify(c.argv).write && !tempClone(c)), unmatched: calls.filter((c) => c.rule === null) };
}

export async function runCli(args: string[], rules: Rule[], opts: RunOpts = {}): Promise<CliRun> {
  const s = stubDir(rules, opts.tools);
  // --no-env-file: 실행 폴더의 .env가 시험 환경에 섞이지 않게 한다.
  const p = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
    cwd: s.home,
    env: baseEnv(s, opts),
    stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let json: any = null;
  if (args.includes("--json")) {
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
  }
  const calls = readLedger(s.dir);
  removeTree(s.dir);
  return { code, stdout, stderr, json, ...summarize(calls, s.auto) };
}

// 터미널 판(tty 유무 두 판 중 tty): CLI를 가짜 터미널(PTY)에서 돌린다. stdin·stdout·stderr가 모두 터미널이라 사람이 보는 화면
// 그대로를 screen으로 받는다(출력 줄바꿈은 터미널이 \r\n으로 바꾼다). steps는 화면에 wait가 나오면 send를 친다(앞 단계 뒤의 화면만 본다).
export type TtyStep = { wait: RegExp; send: string };
export type TtyRun = { code: number; screen: string; calls: Call[]; writes: Call[]; unmatched: Call[]; pending: TtyStep[] };

export async function runCliTty(args: string[], rules: Rule[], opts: RunOpts & { steps?: TtyStep[]; cols?: number; timeoutMs?: number } = {}): Promise<TtyRun> {
  const s = stubDir(rules, opts.tools);
  const steps = [...(opts.steps ?? [])];
  let screen = "";
  let from = 0;
  let closed!: () => void;
  const eof = new Promise<void>((r) => (closed = r));
  const decoder = new TextDecoder();
  const p = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
    cwd: s.home,
    env: baseEnv(s, opts),
    terminal: {
      cols: opts.cols ?? 100,
      rows: 40,
      data(term, data) {
        screen += decoder.decode(data, { stream: true });
        while (steps.length && steps[0].wait.test(screen.slice(from))) {
          const m = steps[0].wait.exec(screen.slice(from))!;
          from += m.index + m[0].length;
          term.write(steps.shift()!.send);
        }
      },
      exit: () => closed(),
    },
  });
  const timer = setTimeout(() => p.kill("SIGKILL"), opts.timeoutMs ?? 20_000);
  const code = await p.exited;
  await Promise.race([eof, Bun.sleep(500)]);
  clearTimeout(timer);
  p.terminal?.close();
  const calls = readLedger(s.dir);
  removeTree(s.dir);
  return { code, screen, pending: steps, ...summarize(calls, s.auto) };
}

// 스텁 폴더와 그 환경만. 하위 프로세스를 직접 띄우는 시험(예: stdin 전달)에 쓴다.
export function stubSandbox(rules: Rule[], opts: RunOpts = {}): { env: Record<string, string>; bin: string; calls: () => ReturnType<typeof summarize> } {
  const s = stubDir(rules, opts.tools);
  return { env: baseEnv(s, opts), bin: s.bin, calls: () => summarize(readLedger(s.dir), s.auto) };
}

// 같은 프로세스에서 단계·어댑터를 시험할 문맥. makeRuntime으로 실제와 같은 ReadCtx를 만든다(PATH는 스텁 폴더 하나).
// 쓰기 문맥은 applyWith로만 얻는다(엔진이 Step.apply에 주는 것과 같다).
export function testCtx(mode: Mode, rules: Rule[], opts: RunOpts & { delegate?: boolean; wrapper?: boolean; isTTY?: boolean; ask?: (q: string) => string | null } = {}): { ctx: ReadCtx; calls: () => ReturnType<typeof summarize>; progress: string[]; bin: string; home: string } {
  const sb = stubSandbox(rules, opts);
  const progress: string[] = [];
  const ctx = makeRuntime({ mode, json: false, line: "homelab test", env: sb.env, isTTY: opts.isTTY ?? false, ask: opts.ask ?? (() => null), progress: (l) => progress.push(l), delegate: opts.delegate, wrapper: opts.wrapper, cwd: opts.cwd });
  return { ctx, calls: sb.calls, progress, bin: sb.bin, home: sb.env.HOME };
}

// apply 한 번 안에서 fn(w)를 돌린다. fn이 던지면 그 오류를 다시 던진다. 엔진 결과도 돌려준다.
export async function applyWith<T>(ctx: ReadCtx, fn: (w: WriteCtx) => T | Promise<T>): Promise<{ value: T; result: Result }> {
  let done = false;
  let value: T | undefined;
  let error: unknown;
  const result = await ctx.engine({
    command: "test",
    steps: [
      {
        id: "apply-with",
        target: "시험",
        read: async () => (done ? { state: "same", action: "none", detail: "" } : { state: "missing", action: "create", detail: "" }),
        apply: async (w) => {
          done = true;
          try {
            value = await fn(w);
          } catch (e) {
            error = e;
            throw e;
          }
        },
      },
    ],
  });
  if (error) throw error;
  return { value: value as T, result };
}

// plan·읽기 명령의 부수효과 0(AC-2). 원장이 비면 실패한다(아무것도 읽지 않은 plan은 시험이 아니다).
export function expectPlanReadOnly(r: { stdout?: string; stderr?: string; calls: Call[]; writes: Call[]; unmatched: Call[] }, opts: { secrets?: string[]; allowNoCalls?: boolean } = {}): void {
  expect(r.unmatched.map((c) => c.argv)).toEqual([]);
  expect(r.writes.map((c) => c.argv)).toEqual([]);
  if (!opts.allowNoCalls) expect(r.calls.length).toBeGreaterThan(0);
  expect(`${r.stdout ?? ""}${r.stderr ?? ""}`).not.toContain(PLAN_WRITE_BLOCKED);
  expectNoSecrets(r, opts.secrets);
}

// 출력·argv·적어 둔 stdin 어디에도 가짜 시크릿이 없다(AC-3).
export function expectNoSecrets(r: { stdout?: string; stderr?: string; calls: Call[] }, secrets: string[] = FAKE_SECRETS): void {
  const places = [r.stdout ?? "", r.stderr ?? "", ...r.calls.map((c) => c.argv.join(" ")), ...r.calls.map((c) => c.stdin ?? "")];
  for (const s of secrets) for (const p of places) expect(p.includes(s)).toBe(false);
}
