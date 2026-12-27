// 외부 명령 seam. cli/src에서 프로세스를 띄우는 곳은 여기 하나다. 명령(commands/)은 이 모듈을 볼 수 없고
// core 어댑터(runtime.ts가 문맥으로 준다)만 부른다. 어댑터마다 argv 모양이 고정이라 안전의 근거는 어댑터 모양이고,
// 아래 판정(writes.ts)은 원장 집계와 마지막 방어선이다(사용자 결정).
// seam은 재시도하지 않는다. 변이 호출의 타임아웃은 "결과 미상"이고 재시도는 두 번 실행이다(B.8 E7).
//
// - read exec: 쓰기로 판정된 argv를 실행하지 않는다. 예외는 core가 만든 임시 폴더로의 git clone 하나.
// - write exec: 엔진이 Step.apply() 한 번마다 새로 만들고 끝나면 폐기한다(live). 폐기한 exec를 붙잡아 두었다가 써도 막힌다.
//   전역 쓰기 창이 없으므로 다른 엔진·병렬 흐름의 read가 쓰기를 빌려 쓸 수 없다.
// - 직접 stdio(inherit, stdout-to-stderr)는 github 위임만. stdout-to-stderr는 부모 stdin을 넘긴다.
// - claude setup-token 로그인은 makeTerminalLogin(homelab bot account add)과 makeTokenClaude(homelab olive token add)만 띄운다.
//   둘 다 가짜 터미널, 쓰기 문맥, 고정 argv다.
// - 값을 내는 호출은 secretStdout으로만, 민감 호출의 stderr 원문은 돌려주지 않는다.
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { guardInfisicalBackup } from "./infisical-backup";
import { screenSize } from "./output";
import { Secret, containsTracked, isSecret, revealSecret } from "./secret";
import { beforeCleanup, ownedTemp } from "./temp";
import { classify } from "./writes";

export type ExecOpts = {
  input?: string | Secret;
  timeoutMs?: number;
  cwd?: string;
  stdio?: "pipe" | "inherit" | "stdout-to-stderr";
  secretStdout?: boolean;
  // 자식 환경에 더하거나 지울 값(undefined면 지움).
  env?: Record<string, string | undefined>;
  // 자식 환경을 이 값으로 바꾼다(env -i처럼). git clone이 전역·시스템 설정과 hook을 끊을 때 쓴다.
  cleanEnv?: Record<string, string>;
  // read exec에서 git clone을 허용할 core 임시 폴더. argv 마지막이 그 아래여야 한다.
  cloneInto?: string;
  // 민감 호출은 stderr 원문을 버린다. 판정에 필요한 오류는 core 고정 정규식으로 이름만 돌려받는다(예 비밀번호 거부).
  signals?: Record<string, RegExp>;
};

export type ExecResult = {
  code: number | null;
  stdout: string;
  stdoutSecret?: Secret;
  // 민감 호출이면 빈 문자열이고 stderrHidden이 true다.
  stderr: string;
  stderrHidden?: boolean;
  // kubectl API의 NotFound 응답(Error from server (NotFound))만. 인증 플러그인의 "not found" 같은 다른 오류는 아니다.
  notFound: boolean;
  errKind?: "not-found" | "timeout" | "spawn";
  // opts.signals 중 stdout·stderr에 맞은 이름.
  signals?: string[];
  // 자식이 신호로 끝났으면 그 이름(SIGTERM 등). 그때 code는 null이다(위임 종료 코드 보존).
  signal?: string;
};

export type Exec = (argv: string[], opts?: ExecOpts) => ExecResult;

// 쓰기 호출을 막았을 때 메시지에 넣는 표지. 시험이 이 글자를 찾는다.
export const PLAN_WRITE_BLOCKED = "plan-write-blocked";

const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 120_000;
const MAX_ERR = 2_000;
const KUBE_NOT_FOUND = /^Error from server \(NotFound\)/m;

function timeoutFor(write: boolean, env: Record<string, string | undefined>, asked?: number): number {
  const base = asked ?? (write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS);
  // 시험 전용: 타임아웃 주입 시험이 기다리지 않게 상한을 낮춘다.
  const cap = Number(env.HOMELAB_TEST_TIMEOUT_MS);
  return Number.isFinite(cap) && cap > 0 ? Math.min(base, cap) : base;
}

// 함정(실측): git hook 안에서 CLI를 띄우면 GIT_DIR·GIT_WORK_TREE·GIT_INDEX_FILE이 상속돼
// git -C <다른 곳>이 hook의 저장소를 본다. 자격이 없으면 프롬프트에서 멈추므로 GIT_TERMINAL_PROMPT=0. 판정은 basename.
// git을 부르는 래퍼(tf-github.sh)도 같다. GIT_CONFIG_COUNT·KEY·VALUE는 설정(core.fsmonitor 등)을
// 끼워 넣으므로 저장소 변수만이 아니라 GIT_* 전부를 지운다.
function childEnv(argv0: string, base: Record<string, string | undefined>, opts: ExecOpts): Record<string, string> {
  const env: Record<string, string | undefined> = opts.cleanEnv ? { ...opts.cleanEnv } : { ...base, ...opts.env };
  if (basename(argv0) === "git" || basename(argv0) === "tf-github.sh") {
    for (const k of Object.keys(env)) if (k.startsWith("GIT_") && !(opts.cleanEnv && k in opts.cleanEnv)) delete env[k];
    env.GIT_TERMINAL_PROMPT = "0";
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

type MakeOpts = {
  env: Record<string, string | undefined>;
  // 쓰기 exec만: 이 apply가 아직 진행 중인지. false면 모든 호출을 막는다.
  live?: () => boolean;
  // github 위임 명령의 exec. 직접 stdio를 쓸 수 있고, 쓰기는 래퍼(tf-github.sh) 하나만.
  delegate?: boolean;
};

// homelab bot account add의 브라우저 로그인(`claude setup-token`). 사람이 터미널에서 직접 답해야 하는 호출이다.
// 함정: 이 명령은 발급한 토큰을 출력한다. stdout-to-stderr로 넘기면 `--json >파일`에는 섞이지 않지만 화면 스크롤에 남는다.
// 그래서 터미널에서는 makeTerminalLogin이 가짜 터미널로 띄워 출력을 직접 받고, 화면에는 거른 글만 보인다(input.ts tokenScreenFilter).
function interactiveLogin(argv: string[]): boolean {
  return argv.length === 2 && argv[0] === "claude" && argv[1] === "setup-token";
}

export type LoginResult = { code: number | null; signal?: string; errKind?: "not-found" | "timeout" | "spawn" };
// screen: 자식 화면 글(디코딩한 조각). 값을 거르는 것은 부르는 쪽 몫이다.
// cols: 자식에게 줄 열 수(기본 사람 터미널 폭). 거르기가 접힌 토큰을 같은 폭으로 이어 읽으므로 부르는 쪽이 정해 함께 넘긴다.
export type TerminalLogin = (argv: string[], screen: (text: string) => void, timeoutMs: number, cols?: number) => Promise<LoginResult>;

// 쓰기 문맥 안에서만 돈다(live). 사람 터미널의 키 입력은 raw로 그대로 자식에게 넘긴다(코드 붙여 넣기·Enter·Ctrl-C).
// 함정: 자식(Ink 화면)은 받은 열 수로 줄을 접고 커서를 옮겨 다시 그린다. 실제 터미널보다 넓게 주면 실제 터미널이 긴 줄을 한 번 더
// 접어 다시 그리기가 엉뚱한 줄을 지운다. 그래서 실제 폭을 그대로 준다.
export function makeTerminalLogin(m: { env: Record<string, string | undefined>; live: () => boolean }): TerminalLogin {
  return async (argv, screen, timeoutMs, cols = screenSize().cols) => {
    if (!m.live()) throw new Error(`${PLAN_WRITE_BLOCKED}: 끝난 apply의 쓰기 문맥을 다시 썼다(Step.apply 밖)`);
    if (!interactiveLogin(argv)) throw new Error("가짜 터미널 로그인은 claude setup-token만 띄운다");
    const env = childEnv(argv[0], m.env, {});
    if (!Bun.which(argv[0], { PATH: env.PATH ?? "" })) return { code: null, errKind: "not-found" };
    const decoder = new TextDecoder();
    let closed!: () => void;
    const eof = new Promise<void>((r) => (closed = r));
    let p: ReturnType<typeof Bun.spawn>;
    try {
      p = Bun.spawn(argv, {
        env,
        terminal: {
          cols,
          rows: screenSize().rows,
          data: (_t, data) => screen(decoder.decode(data, { stream: true })),
          exit: () => closed(),
        },
      });
    } catch {
      return { code: null, errKind: "spawn" };
    }
    const stdin = process.stdin;
    const forward = (d: Buffer) => p.terminal?.write(d);
    const tty = Boolean(stdin.isTTY);
    if (tty) {
      stdin.setRawMode(true);
      stdin.on("data", forward);
      stdin.resume();
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill();
    }, timeoutMs);
    try {
      await p.exited;
      // 자식이 끝난 뒤에도 터미널에 남은 출력이 있다. 다 받은 뒤 판정해야 마지막 줄(토큰)이 빠지지 않는다.
      await Promise.race([eof, Bun.sleep(1_000)]);
    } finally {
      clearTimeout(timer);
      if (tty) {
        stdin.off("data", forward);
        stdin.setRawMode(false);
        stdin.pause();
      }
      p.terminal?.close();
    }
    const rest = decoder.decode();
    if (rest) screen(rest);
    if (timedOut) return { code: null, errKind: "timeout" };
    return { code: p.exitCode, ...(typeof p.signalCode === "string" ? { signal: p.signalCode } : {}) };
  };
}

// homelab olive token add의 자식 둘(setup-token, 토큰을 써 보는 -p). 화면을 내보내지 않으므로 창 너비를 사람 터미널에 맞추지 않는다:
// 넓게 주면 토큰과 주소가 접히지 않는다.
export const TOKEN_COLS = 1_000;
export const TOKEN_ROWS = 60;
const PROBE_TIMEOUT_MS = 60_000;
export const TOKEN_CLAUDE_DIRS = ["home", "config", "tmp"];

export type HiddenLogin = {
  ended(): boolean;
  type(text: string): void;
  // 자식과 그 자손들을 끝낸다. 끝내고도 남은 프로세스의 수를 낸다. 확인하지 못했으면 null이다.
  end(): Promise<number | null>;
};
export type ProbeResult = { code: number | null; signal?: string; stdout: string };
export type TokenClaude = {
  login(onText: (text: string) => void): HiddenLogin;
  probe(token: Secret): Promise<ProbeResult>;
};

// 프로세스 표. start(부팅 뒤 시작 시각)를 함께 봐야 번호를 다시 쓴 남의 프로세스와 갈린다. 다 읽지 못하면 null이다(/proc이 없는 macOS 포함).
// 환경변수(/proc/<pid>/environ)는 읽지 않는다: 남의 프로세스의 비밀이 거기 있다.
type Proc = { parent: number; session: number; start: string; dead: boolean };
export function processTable(proc = "/proc"): Map<number, Proc> | null {
  const table = new Map<number, Proc>();
  try {
    for (const id of readdirSync(proc)) {
      if (!/^\d+$/.test(id)) continue;
      let stat: string;
      try {
        stat = readFileSync(`${proc}/${id}/stat`, "utf8");
      } catch (e) {
        // 그 사이 끝났다.
        if (["ENOENT", "ESRCH"].includes((e as NodeJS.ErrnoException).code ?? "")) continue;
        return null;
      }
      // 이름 칸에 공백과 괄호가 들 수 있어 마지막 괄호 뒤부터 센다: 상태, 부모, 묶음, 세션, …, 시작 시각(20번째).
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (f[19] === undefined) return null;
      table.set(Number(id), { parent: Number(f[1]), session: Number(f[3]), start: f[19], dead: f[0] === "Z" || f[0] === "X" });
    }
  } catch {
    return null;
  }
  return table;
}

// 자식 하나와 거기서 나온 프로세스들. 세 가지로 찾는다: 부모에서 이어진 자손(세션과 폴더를 모두 떠나도), 자식의 세션, 임시 폴더에서 도는 것.
// 함정: 부모가 죽으면 자손의 부모 번호가 바뀌어 이어짐이 끊긴다. 그래서 끝내기 전에 자손을 적어 둔다. 그 전에 이미 부모를 잃은 것은
// 세션이나 폴더로만 찾는다.
function family(leader: number, dir: string, proc = "/proc") {
  const known = new Map<number, string>();
  // 띄운 직후에 적어야, 끝난 뒤 같은 번호를 받은 남의 프로세스를 자식으로 보지 않는다.
  const born = processTable(proc)?.get(leader)?.start;
  if (born !== undefined) known.set(leader, born);
  const survey = (): { ours: number[]; outside: number[] } | null => {
    const table = processTable(proc);
    if (table === null) return null;
    const same = (pid: number) => table.get(pid)?.start === known.get(pid);
    // 세션에 하나라도 남아 있으면 커널이 그 번호를 다시 쓰지 않는다. 다른 시작 시각이 보이면 세션도 남의 것이다.
    const reused = table.has(leader) && !same(leader);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [pid, p] of table) {
        if (known.has(pid) || !known.has(p.parent) || !same(p.parent)) continue;
        known.set(pid, p.start);
        grew = true;
      }
    }
    const ours: number[] = [];
    const outside: number[] = [];
    for (const [pid, p] of table) {
      if (p.dead) continue;
      if ((p.session === leader && !reused) || (known.has(pid) && same(pid))) {
        ours.push(pid);
        continue;
      }
      try {
        if (`${readlinkSync(`${proc}/${pid}/cwd`)}/`.startsWith(`${dir}/`)) outside.push(pid);
      } catch {
        // 그 사이 끝났거나 남의 프로세스다.
      }
    }
    return { ours, outside };
  };
  // 신호 처리기에서도 부르므로 기다리지 않는다.
  const kill = () => {
    const before = survey();
    // 묶음째 끝내야 그 사이 새로 갈라진 것도 함께 끝난다. 프로세스 표가 없는 기기에서는 이 둘이 전부다.
    if (before === null || before.ours.includes(leader)) {
      killQuietly(-leader);
      killQuietly(leader);
    }
    before?.ours.forEach(killQuietly);
    survey()?.ours.forEach(killQuietly);
  };
  return {
    kill,
    // 끝내고도 남은 수. 확인하지 못했으면 null이다. 임시 폴더에서 도는 것은 세기만 한다(자식에게서 나왔는지 모른다).
    async left(): Promise<number | null> {
      let left: number | null = null;
      // SIGKILL을 받은 프로세스가 사라지는 데 잠깐 걸린다.
      for (let i = 0; i < 20; i++) {
        const s = survey();
        left = s === null ? null : s.ours.length + s.outside.length;
        if (s === null || left === 0) break;
        s.ours.forEach(killQuietly);
        await Bun.sleep(50);
      }
      return left;
    },
  };
}

// 연 파일에 잠금을 건다. 이 프로세스가 파일을 닫거나 죽으면 커널이 푼다(자식은 이 파일을 물려받지 않는다). flock(1)은 걸고 바로 끝난다.
export type Lock = "held" | "busy" | "no-flock" | "failed";
const LOCK_BUSY = 75;
export function tryLock(fd: number, env: Record<string, string | undefined>): Lock {
  const flock = Bun.which("flock", { PATH: env.PATH ?? "" });
  if (!flock) return "no-flock";
  const code = Bun.spawnSync([flock, "-n", "-E", String(LOCK_BUSY), "0"], { env: {}, stdin: fd, stdout: "ignore", stderr: "ignore", timeout: READ_TIMEOUT_MS }).exitCode;
  return code === 0 ? "held" : code === LOCK_BUSY ? "busy" : "failed";
}

const killQuietly = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // 이미 끝났다.
  }
};

// dir: TOKEN_CLAUDE_DIRS를 하위로 둔 core 임시 폴더. claude가 PATH에 없으면 null.
// 함정: 부모의 환경변수를 넘기지 않는다. 지금 도는 로그인(CLAUDE_CONFIG_DIR, HOME)이나 다른 자격(ANTHROPIC_*, Infisical)이 끼면
// 그 계정으로 발급하거나 그 로그인을 바꿀 수 있다.
// proc: 시험만 준다(프로세스 표를 읽지 못하는 기기).
export function makeTokenClaude(m: { env: Record<string, string | undefined>; live: () => boolean; dir: string; proc?: string }): TokenClaude | null {
  if (!ownedTemp(m.dir)) throw new Error("토큰 발급은 이 실행이 만든 임시 폴더에서만 한다");
  const claude = Bun.which("claude", { PATH: m.env.PATH ?? "" });
  if (!claude) return null;
  const env = { PATH: m.env.PATH ?? "", HOME: `${m.dir}/home`, CLAUDE_CONFIG_DIR: `${m.dir}/config`, TMPDIR: `${m.dir}/tmp`, LANG: "C.UTF-8", TERM: "xterm-256color", DISABLE_AUTOUPDATER: "1" };
  const cwd = env.HOME;
  const alive = () => {
    if (!m.live()) throw new Error(`${PLAN_WRITE_BLOCKED}: 끝난 apply의 쓰기 문맥을 다시 썼다(Step.apply 밖)`);
  };
  return {
    login(onText) {
      alive();
      const decoder = new TextDecoder();
      const p = Bun.spawn([claude, "setup-token"], { env, cwd, terminal: { cols: TOKEN_COLS, rows: TOKEN_ROWS, data: (_t, d) => onText(decoder.decode(d, { stream: true })) } });
      let ended = false;
      void p.exited.then(() => (ended = true));
      // 가짜 터미널의 자식은 세션의 첫 프로세스라 pid가 세션과 프로세스 묶음의 번호이기도 하다.
      const all = family(p.pid, m.dir, m.proc);
      const forget = beforeCleanup(all.kill);
      return {
        ended: () => ended,
        type: (text) => void p.terminal?.write(text),
        async end() {
          all.kill();
          await p.exited;
          // 가짜 터미널에 남은 출력(토큰이 생겼는지의 근거)을 마저 받는다.
          await Bun.sleep(50);
          const left = await all.left();
          p.terminal?.close();
          onText(decoder.decode());
          forget();
          return left;
        },
      };
    },
    async probe(token) {
      alive();
      // 토큰은 이 자식의 환경변수로만 간다. 그동안 같은 사용자의 프로세스가 읽을 수 있다(cli/README.md에 적은 대가).
      const p = Bun.spawn([claude, "-p", "Reply with exactly one word: OK", "--model", "haiku", "--output-format", "json", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands"], {
        env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: revealSecret(token), CLAUDE_CODE_MAX_RETRIES: "1" },
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      const all = family(p.pid, m.dir, m.proc);
      const forget = beforeCleanup(all.kill);
      // 자손도 함께 끝낸다: 자손이 출력을 쥐고 있으면 자식만 끝내서는 아래 읽기가 끝나지 않는다.
      const timer = setTimeout(all.kill, PROBE_TIMEOUT_MS);
      try {
        const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
        return { code, stdout, ...(typeof p.signalCode === "string" ? { signal: p.signalCode } : {}) };
      } catch (e) {
        all.kill();
        throw e;
      } finally {
        clearTimeout(timer);
        forget();
      }
    },
  };
}

function cloneAllowed(argv: string[], opts: ExecOpts): boolean {
  if (!opts.cloneInto || !ownedTemp(opts.cloneInto)) return false;
  const pos = argv.slice(1).filter((a) => !a.startsWith("-"));
  return basename(argv[0]) === "git" && argv.includes("clone") && (argv.at(-1) ?? "").startsWith(`${opts.cloneInto}/`) && pos.length >= 3;
}

export function makeExec(kind: "read" | "write", m: MakeOpts): Exec {
  return (argv, opts = {}) => {
    if (argv.length === 0) throw new Error("빈 argv");
    if (kind === "write" && !(m.live?.() ?? false)) throw new Error(`${PLAN_WRITE_BLOCKED}: 끝난 apply의 쓰기 문맥을 다시 썼다(Step.apply 밖)`);
    for (const a of argv) {
      if (containsTracked(a)) throw new Error(`시크릿 값을 명령행 인자로 넘기려 했다: ${basename(argv[0])}(값은 stdin으로만 넘긴다)`);
      if (a.includes("\0")) throw new Error(`NUL이 든 인자: ${basename(argv[0])}`);
    }
    const verdict = classify(argv);
    if (verdict.write) {
      const ok = kind === "write" ? !m.delegate || basename(argv[0]) === "tf-github.sh" : cloneAllowed(argv, opts);
      if (!ok) throw new Error(`${PLAN_WRITE_BLOCKED}: ${kind === "read" ? "읽기 문맥" : "github 위임의 래퍼 밖"}에서 쓰기 호출을 막았다(${verdict.reason})`);
    }
    if (verdict.sensitiveOutput && !opts.secretStdout) throw new Error(`값을 내는 호출은 secretStdout으로만 실행한다: ${verdict.reason}`);
    const stdio = opts.stdio ?? "pipe";
    if (stdio !== "pipe") {
      if (!m.delegate) throw new Error(`stdio ${stdio}는 github 위임 명령만 쓴다(claude setup-token 로그인은 makeTerminalLogin)`);
      if (opts.secretStdout || isSecret(opts.input)) throw new Error(`stdio ${stdio}에 시크릿 입출력을 함께 쓰지 않는다`);
    }
    const sensitive = Boolean(opts.secretStdout) || isSecret(opts.input) || Boolean(verdict.sensitiveOutput);
    const input = opts.input === undefined ? undefined : isSecret(opts.input) ? revealSecret(opts.input) : opts.input;
    // 입력을 따로 주지 않은 위임 명령은 부모 stdin을 넘긴다(래퍼가 묻는 값과 마지막 yes를 사람이 직접 답한다).
    const stdin = input !== undefined ? new TextEncoder().encode(input) : stdio !== "pipe" ? "inherit" : "ignore";
    const env = childEnv(argv[0], m.env, opts);
    // 띄우기 실패는 값으로 돌려준다. 그래야 아래 백업 막기의 실패(던짐)와 섞이지 않는다.
    const spawn = (childEnvFinal: Record<string, string>): ReturnType<typeof Bun.spawnSync> | Error => {
      try {
        return Bun.spawnSync(argv, {
          cwd: opts.cwd,
          env: childEnvFinal,
          stdin,
          stdout: stdio === "pipe" ? "pipe" : stdio === "inherit" ? "inherit" : 2,
          stderr: stdio === "pipe" ? "pipe" : "inherit",
          timeout: timeoutFor(verdict.write, m.env, opts.timeoutMs),
        } as Parameters<typeof Bun.spawnSync>[1]);
      } catch (e) {
        return e as Error;
      }
    };
    // infisical은 어느 어댑터가 부르든 로컬 백업 막기를 거친다(infisical-backup.ts). 자식 HOME은 막은 폴더와 같은 실제 경로다.
    const p = basename(argv[0]) === "infisical" ? guardInfisicalBackup(env.HOME, (home) => spawn({ ...env, HOME: home })) : spawn(env);
    if (p instanceof Error) {
      const code = (p as NodeJS.ErrnoException).code;
      return { code: null, stdout: "", stderr: sensitive ? "" : p.message, stderrHidden: sensitive || undefined, notFound: false, errKind: code === "ENOENT" ? "not-found" : "spawn" };
    }
    const stdoutText = p.stdout ? p.stdout.toString() : "";
    const rawErr = p.stderr ? p.stderr.toString() : "";
    const result: ExecResult = {
      code: p.exitCode,
      stdout: opts.secretStdout ? "" : stdoutText,
      // 자식이 죽기 전에 쓴 stderr가 원인의 유일한 단서일 때가 많다. 민감 호출이 아니면 앞부분만 남긴다.
      stderr: sensitive ? "" : rawErr.trim().slice(0, MAX_ERR),
      notFound: basename(argv[0]) === "kubectl" && KUBE_NOT_FOUND.test(rawErr),
    };
    if (sensitive) result.stderrHidden = true;
    if (opts.signals) result.signals = Object.entries(opts.signals).filter(([, re]) => re.test(rawErr) || re.test(stdoutText)).map(([k]) => k);
    if (opts.secretStdout) result.stdoutSecret = new Secret(stdoutText);
    if ((p as { exitedDueToTimeout?: boolean }).exitedDueToTimeout) result.errKind = "timeout";
    if (typeof p.signalCode === "string") result.signal = p.signalCode;
    return result;
  };
}

// 결과 해석에 쓰는 짧은 원인 한 줄.
export function why(r: ExecResult): string {
  if (r.errKind === "not-found") return "명령이 없다";
  if (r.errKind === "timeout") return "시간 초과(결과 미상)";
  if (r.stderrHidden) return `exit ${r.code}(값이 실릴 수 있는 호출이라 오류 원문을 버렸다)`;
  const line = r.stderr.split("\n").find((l) => /^(error|fatal|gh:|Error)/i.test(l.trim())) ?? r.stderr.split("\n")[0] ?? "";
  return `exit ${r.code}${line ? `: ${line.trim()}` : ""}`;
}

// why에서 외부 오류의 원문을 뺀 것(종류와 종료 코드만). 원문이 화면과 JSON에 실리면 안 되는 명령이 쓴다.
export function whyKind(r: ExecResult): string {
  if (r.errKind === "not-found") return "명령이 없다";
  if (r.errKind === "timeout") return "시간 초과";
  if (r.errKind === "spawn") return "실행하지 못했다";
  return r.code === null ? `신호로 끝났다(${r.signal ?? "모름"})` : `exit ${r.code}`;
}

export class ExecTimeout extends Error {}
// kind는 whyKind다. message에는 외부 오류의 원문이 있다.
export class ExecFailed extends Error {
  constructor(message: string, readonly kind: string) {
    super(message);
  }
}

// 실패면 던진다. 타임아웃은 ExecTimeout(엔진이 재조회로 처리).
export function must(r: ExecResult, what: string): ExecResult {
  if (r.errKind === "timeout") throw new ExecTimeout(`${what}: 시간 초과(결과 미상)`);
  if (r.code !== 0) throw new ExecFailed(`${what}: ${why(r)}`, whyKind(r));
  return r;
}

// port-forward 하나를 백그라운드로 띄워 로컬 포트를 읽고, 그 포트로 curl 하나를 한 뒤 끝낸다(헬스 확인).
// 비동기 프로세스라 makeExec 밖의 이 모양 전용 함수로 둔다. argv는 core가 만들고(kubectl.ts), 쓰기 문맥이 살아 있을 때만 돈다.
// port-forward는 NetworkPolicy를 거치지 않는다.
export type Forward = (forwardArgs: string[], path: string, timeoutMs?: number) => Promise<number>;

const FORWARDING = /Forwarding from 127\.0\.0\.1:([0-9]{1,5}) ->/;

export function makeForward(exec: Exec, m: { env: Record<string, string | undefined>; live: () => boolean }): Forward {
  return async (forwardArgs, path, timeoutMs = 15_000) => {
    if (!m.live()) throw new Error(`${PLAN_WRITE_BLOCKED}: 끝난 apply의 쓰기 문맥을 다시 썼다(Step.apply 밖)`);
    const argv = ["kubectl", ...forwardArgs];
    if (argv[1] !== "-n" || !argv.includes("port-forward")) throw new Error("port-forward argv 모양이 아니다");
    for (const a of argv) if (containsTracked(a) || a.includes("\0")) throw new Error("port-forward 인자에 쓸 수 없는 값이 있다");
    const p = Bun.spawn(argv, { env: childEnv("kubectl", m.env, {}), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      const reader = p.stdout.getReader();
      const deadline = Date.now() + Math.min(timeoutMs, timeoutFor(false, m.env));
      let text = "";
      let port: string | undefined;
      while (!port) {
        const left = deadline - Date.now();
        if (left <= 0) throw new ExecTimeout("port-forward: 로컬 포트를 받지 못했다(시간 초과)");
        const chunk = await Promise.race([reader.read(), Bun.sleep(left).then(() => null)]);
        if (chunk === null) continue;
        if (chunk.done) throw new Error("port-forward가 포트를 알리기 전에 끝났다");
        text += new TextDecoder().decode(chunk.value);
        port = FORWARDING.exec(text)?.[1];
      }
      reader.releaseLock();
      const r = exec(["curl", "-q", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-m", "10", `http://127.0.0.1:${port}${path}`]);
      if (r.errKind === "timeout") throw new ExecTimeout("헬스 확인: 시간 초과");
      const code = Number(r.stdout.trim());
      if (!Number.isInteger(code)) throw new Error(`헬스 확인: 응답 코드를 읽지 못했다(${why(r)})`);
      return code;
    } finally {
      p.kill();
      await p.exited;
    }
  };
}

// kubectl 둘을 잇는 파이프(pg_dump | rclone rcat, rclone cat | pg_restore, 임시 클러스터 pg_dump | 복원 Job pg_restore).
// 데이터는 CLI 메모리를 흐름으로만 지나고 디스크에 남지 않는다(restore.md 1단계: 사람 기기에 데이터가 남지 않게).
// 판정은 두 종료 코드를 함께 본다(한쪽만 0이면 실패다: 앞이 죽으면 뒤는 잘린 입력으로 성공할 수 있다).
// stderr 원문은 돌려주지 않는다(pg_restore 오류에 행 데이터가 섞일 수 있다). 소비자 stdout만 상한까지 모은다.
export type PipeResult = { producerCode: number | null; consumerCode: number | null; stdout: string; timedOut: boolean };
export type Pipe = (producer: string[], consumer: string[], opts?: { timeoutMs?: number; maxStdout?: number }) => Promise<PipeResult>;

const PIPE_MAX_STDOUT = 32 * 1024 * 1024;

export function makePipe(m: { env: Record<string, string | undefined>; live: () => boolean }): Pipe {
  return async (producer, consumer, opts = {}) => {
    if (!m.live()) throw new Error(`${PLAN_WRITE_BLOCKED}: 끝난 apply의 쓰기 문맥을 다시 썼다(Step.apply 밖)`);
    for (const argv of [producer, consumer]) {
      if (argv[0] !== "kubectl" || argv[1] !== "-n" || !argv.includes("exec")) throw new Error("파이프는 kubectl exec 둘만 잇는다");
      for (const a of argv) if (containsTracked(a) || a.includes("\0")) throw new Error("파이프 인자에 쓸 수 없는 값이 있다");
    }
    const env = childEnv("kubectl", m.env, {});
    const max = opts.maxStdout ?? PIPE_MAX_STDOUT;
    const timeoutMs = timeoutFor(true, m.env, opts.timeoutMs ?? 3_600_000);
    const a = Bun.spawn(producer, { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const b = Bun.spawn(consumer, { env, stdin: a.stdout, stdout: "pipe", stderr: "ignore" });
    let timedOut = false;
    let tooBig = false;
    const timer = setTimeout(() => {
      timedOut = true;
      a.kill();
      b.kill();
    }, timeoutMs);
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const c of b.stdout) {
        size += c.length;
        if (size > max) {
          tooBig = true;
          a.kill();
          b.kill();
          break;
        }
        chunks.push(c);
      }
      const [producerCode, consumerCode] = await Promise.all([a.exited, b.exited]);
      if (tooBig) throw new Error(`파이프 출력이 상한(${max}바이트)을 넘었다`);
      return { producerCode: timedOut ? null : producerCode, consumerCode: timedOut ? null : consumerCode, stdout: new TextDecoder().decode(Buffer.concat(chunks)), timedOut };
    } finally {
      clearTimeout(timer);
    }
  };
}
