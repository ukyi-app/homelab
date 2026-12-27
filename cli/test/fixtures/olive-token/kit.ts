// homelab olive token add 시험의 바깥 터미널. CLI를 가짜 터미널에서 띄우고 밖으로 나간 바이트를 하나도 빠짐없이 모은다.
// PATH는 가짜 claude와 infisical, 잠금에 쓰는 flock만 든 폴더 하나이고, 가짜는 실행 파일과 스크립트를 절대 경로로 부른다. 진짜를 부를 길이 없다.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRoot } from "../../harness";

const MAIN = join(import.meta.dir, "..", "..", "..", "src", "main.ts");
// 이어 붙여 만든다. 한 글자열로 적으면 비밀 검사가 진짜 토큰으로 본다.
export const TOKEN = ["sk", "ant", "oat01", "FAKE".repeat(24).slice(0, 95)].join("-");
export const OTHER = ["sk", "ant", "oat01", "OTHR".repeat(24).slice(0, 90)].join("-");
export const CODE = "fakecode-1234#fakestate";
// claude 2.1.358이 낸 주소의 꼴: 물음표 뒤에 이름과 = 없이 43자 하나.
export const LOGIN_CODE = "fake-login_".repeat(4).slice(0, 43);
export const URL_LINE = `https://claude.ai/oauth/authorize?${LOGIN_CODE}`;
// 이름이 있는 꼴. 어느 꼴이 나올지는 claude가 정하므로 둘 다 받는다.
export const LONG_URL = "https://claude.ai/oauth/authorize?code=true&client_id=fake&state=fakestate";
export const PROD_ID = "00000000-0000-4000-8000-000000000000";
export const VM_ID = "00000000-0000-4000-8000-000000000001";
export const FOLDER = "/bot-accounts/claude-second";
export const SLOT = `${PROD_ID} prod ${FOLDER}/CLAUDE_CODE_OAUTH_TOKEN`;
const FRAGMENT = 10;

// 색과 커서 글자를 걷어 내고 빈칸을 없앤 글, 받은 그대로의 글 둘 다에서 찾는다. base64로 나간 조각도 본다.
export function leaked(raw: string, token = TOKEN): boolean {
  const plain = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const texts = [raw, plain, plain.replace(/\x1b\][\s\S]*?(\x07|\x1b\\)/g, ""), plain.replace(/[\s│]/g, "")];
  const has = (v: string) => {
    for (let k = 0; k + FRAGMENT <= v.length; k++) if (texts.some((t) => t.includes(v.slice(k, k + FRAGMENT)))) return true;
    return false;
  };
  return [token, btoa(token), btoa(`x${token}`).slice(4), btoa(`xx${token}`).slice(4)].some(has);
}

export type Setup = { shape?: string; code?: string; probe?: string[]; token?: string; session?: string; putFails?: number; noteFails?: boolean; race?: string; folder?: boolean; note?: string; value?: string; urlMs?: number; noteLost?: boolean; foreignNote?: string; together?: boolean; preload?: string };
export type Kit = { preload?: string; dir: string; env: Record<string, string>; log: string; storeFile: string; tmp: string; locks: string };

export function kit(s: Setup = {}): Kit {
  const dir = mkdtempSync(join(testRoot(), "token-"));
  const bin = join(dir, "bin");
  const tmp = join(dir, "tmp");
  const locks = join(dir, "locks");
  for (const d of [bin, tmp, locks]) mkdirSync(d);
  const log = join(dir, "calls.log");
  const storeFile = join(dir, "store.json");
  const at = `${PROD_ID} prod ${FOLDER}/`;
  const values = { ...(s.note ? { [`${at}TOKEN_ISSUE`]: s.note } : {}), ...(s.value ? { [`${at}CLAUDE_CODE_OAUTH_TOKEN`]: s.value } : {}) };
  writeFileSync(storeFile, JSON.stringify({ folders: s.folder || s.note || s.value ? ["claude-olive", "claude-second"] : ["claude-olive"], values, notes: [], puts: 0 }));
  writeFileSync(join(dir, "claude.json"), JSON.stringify({ token: s.token ?? TOKEN, shape: s.shape ?? "one", url: s.shape === "longUrl" ? LONG_URL : URL_LINE, code: s.code, probe: s.probe, log, self: join(bin, "claude") }));
  writeFileSync(join(dir, "infisical.json"), JSON.stringify({ log, store: storeFile, session: s.session, putFails: s.putFails, noteFails: s.noteFails, race: s.race, noteLost: s.noteLost, foreignNote: s.foreignNote, together: s.together }));
  symlinkSync(Bun.which("flock")!, join(bin, "flock"));
  for (const name of ["claude", "infisical"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, `fake-${name}.ts`)}' '${join(dir, `${name}.json`)}' "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    preload: s.preload, dir, log, storeFile, tmp, locks,
    env: {
      PATH: bin, HOME: dir, TMPDIR: tmp, LANG: "C.UTF-8", TERM: "xterm-256color",
      HOMELAB_INFISICAL_PROJECT_ID: PROD_ID, HOMELAB_DEV_PROJECT_ID: VM_ID,
      KIT_LOCK_DIR: locks,
      HOMELAB_TEST_TIMEOUT_MS: String(s.urlMs ?? 20_000), HOMELAB_TEST_POLL_MS: "1500",
      // 자식에게 가면 안 되는 것들.
      ANTHROPIC_API_KEY: "must-not-pass", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", CLAUDE_CODE_OAUTH_TOKEN: "must-not-pass", CLAUDE_CONFIG_DIR: "/must-not-pass", INFISICAL_TOKEN: "must-not-pass",
      // Bun이 소스의 번역본을 HOME에 둔다. 소스에 있는 토큰 머리가 파일 검사에 걸린다.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
  };
}

// 바쁜 호스트에서도 한꺼번에 도는 수를 묶는다.
let free = 4;
const queue: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (free > 0) free--;
  else await new Promise<void>((ok) => queue.push(ok));
  try {
    return await fn();
  } finally {
    const next = queue.shift();
    if (next) next();
    else free++;
  }
}

export type Reply = [seen: string, keys: string];
export const START: Reply = ["시작하려면 Enter", "\r"];
export const YES: Reply = ["있으면 y", "y\r"];
// --checked로 시작했고 끝나지 않은 발급 기록이 있을 때만 나오는 물음.
export const CLEARED: Reply = ["정리했으면 y", "y\r"];
export type Played = { code: number | null; screen: string };
type Outer = ReturnType<typeof Bun.spawn>;

// replies는 화면에 그 글이 새로 나올 때마다 한 번씩 답한다. 창이 좁아 접혀도 바이트에는 줄바꿈이 끼지 않는다.
export function play(k: Kit, args: string[], cols = 80, replies: Reply[] = [START, YES], during?: (screen: string, p: Outer) => void): Promise<Played> {
  return slot(async () => {
    let screen = "";
    const decoder = new TextDecoder();
    const used = new Map<string, number>();
    const p: Outer = Bun.spawn([process.execPath, "--no-env-file", ...["lock-dir.ts", ...(k.preload ? [k.preload] : [])].flatMap((f) => ["--preload", join(import.meta.dir, f)]), MAIN, "olive", "token", "add", ...args], {
      env: k.env,
      cwd: k.dir,
      terminal: {
        cols,
        rows: 24,
        data: (t, d) => {
          screen += decoder.decode(d, { stream: true });
          for (const [seen, keys] of replies) {
            const n = screen.split(seen).length - 1;
            for (let i = used.get(seen) ?? 0; i < n; i++) t.write(keys);
            used.set(seen, n);
          }
          during?.(screen, p);
        },
      },
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), 50_000);
    await p.exited;
    clearTimeout(timer);
    await Bun.sleep(50);
    p.terminal?.close();
    return { code: p.exitCode, screen };
  });
}

export const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const store = (k: Kit) => JSON.parse(read(k.storeFile)) as { values: Record<string, string>; notes: string[]; puts: number };
export const value = (k: Kit, slotName = SLOT) => store(k).values[slotName] ?? null;
export const notes = (k: Kit) => store(k).notes;
export const marks = (k: Kit) => notes(k).map((l) => l.split(" ")[0]);
export const puts = (k: Kit) => store(k).puts;
export const calls = (k: Kit, start: string) => read(k.log).split("\n").filter((l) => l.startsWith(start));
export const logged = (k: Kit, name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(read(k.log))?.[1]);
export const running = (pid: number) => existsSync(`/proc/${pid}`) && !/\) [ZX] /.test(read(`/proc/${pid}/stat`));

// 가짜의 설정과 저장소에는 토큰이 있어야 하므로 그것만 빼고 본다.
function files(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !["claude.json", "infisical.json", "store.json"].includes(e.name))
    .map((e) => (e.isDirectory() ? files(join(dir, e.name)) : `${e.name}\n${read(join(dir, e.name))}`))
    .join("\n");
}
// 화면과 파일에 토큰 조각이 없고, 임시 폴더가 비었고, 띄운 claude가 하나도 남지 않았다.
export function residue(k: Kit, ...played: Played[]): { screen: boolean; files: boolean; tmp: string[]; alive: number } {
  const screen = played.map((r) => r.screen).join("");
  const pids = [...read(k.log).matchAll(/^claude .* pid=(\d+) /gm)].map((m) => Number(m[1]));
  return { screen: leaked(screen) || leaked(screen, OTHER), files: leaked(files(k.dir)), tmp: readdirSync(k.tmp), alive: pids.filter(running).length };
}
export const CLEAN = { screen: false, files: false, tmp: [] as string[], alive: 0 };
