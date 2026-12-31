// origin에서 받는 길(lib.ts gitFetcher)의 시험(단계 git fetch retry). 가짜 git과 이 기계 안의 저장소만 쓰고, 기다림은 적기만 한다.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Violation, baseCommit, fakeGit, gitFetcher, run, tempDir } from "./lib";

// flock이 없는 기계에서는 자물쇠를, timeout이 없는 기계에서는 상한을 보지 않는다. gitFetcher도 그때는 그것 없이 받는다.
const HAS_FLOCK = Bun.which("flock") !== null;
const HAS_TIMEOUT = Bun.which("timeout") !== null;

export async function checkGitFetch(): Promise<Violation[]> {
  const out: Violation[] = [];
  const same = (where: string, got: unknown, want: unknown) => {
    if (!Bun.deepEquals(got, want)) out.push({ rule: "git-fetch", where, message: `기대 ${JSON.stringify(want)}, 결과 ${JSON.stringify(got)}` });
  };
  const script = (path: string, body: string) => (writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 }), path);

  // 빈 저장소와 가짜 git. body는 몇 번째 부름인지를 $n으로 읽는다. 부를 때마다 받은 인자를, 기다릴 때마다 그 시간과 그때 자물쇠가 비었는지를 적는다.
  const setup = (body: string, limit?: number) => {
    const { dir } = fakeGit("git-fetch-repo");
    const bin = tempDir("git-fetch-bin");
    const [calls, lock] = [join(bin, "calls"), join(dir, ".git", "homelab-ci-fetch.lock")];
    const free = () => run(["flock", "-n", lock, "true"]).code === 0;
    const git = script(join(bin, "git"), `echo "$*" >> "${calls}"\nn=$(($(wc -l < "${calls}")))\n${body}`);
    const waits: number[] = [];
    const heldWaits: number[] = [];
    const fetch = gitFetcher({ git, limit, wait: (ms) => void (waits.push(ms), HAS_FLOCK && !free() && heldWaits.push(ms)) });
    return { dir, bin, lock, fetch, waits, heldWaits, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").slice(0, -1) : []) };
  };
  const downUntil = (n: number) => `[ $n -ge ${n} ] && { echo 받음; echo 알림 >&2; exit 0; }\necho "끊김 $n" >&2\nexit 128`;

  // [이름, 몇 번째부터 받아지는지, 기대 결과, 부른 횟수, 기다린 시간]
  const cases: [string, number, { code: number; stdout: string; stderr: string }, number, number[]][] = [
    ["첫 번에 받음", 1, { code: 0, stdout: "받음\n", stderr: "알림\n" }, 1, []],
    ["두 번 끊기고 셋째에 받음", 3, { code: 0, stdout: "받음\n", stderr: "알림\n" }, 3, [2000, 4000]],
    ["끝까지 끊김", 99, { code: 128, stdout: "", stderr: "끊김 4\n4번 시도했다(마지막 종료 코드 128)" }, 4, [2000, 4000, 8000]],
  ];
  for (const [name, from, want, times, waits] of cases) {
    const s = setup(downUntil(from));
    same(name, s.fetch(s.dir, "origin", "a"), want);
    same(`${name}: 부른 인자`, s.calls(), Array(times).fill("fetch origin a"));
    same(`${name}: 기다린 시간`, s.waits, waits);
    same(`${name}: 자물쇠를 쥔 채 기다림`, s.heldWaits, []);
  }

  // 끝난 실패를 다시 묻는 렌더(render.ts pathAtRevision)가 물을 때마다 기다리지 않는다.
  const again = setup(downUntil(99));
  const first = again.fetch(again.dir, "origin", "a");
  same("같은 것을 다시 물음", again.fetch(again.dir, "origin", "a"), first);
  same("다른 것을 물음", again.fetch(again.dir, "origin", "b").stderr, "끊김 5\n1번 시도했다(마지막 종료 코드 128)");
  same("실패 뒤에 부른 인자", again.calls(), [...Array(4).fill("fetch origin a"), "fetch origin b"]);
  same("실패 뒤에 기다린 시간", again.waits, [2000, 4000, 8000]);

  // 진짜 git. 없는 커밋은 다시 받아도 없다. 기준 커밋을 받는 쪽의 글에 git의 까닭과 시도한 횟수가 함께 남아야 한다.
  const src = fakeGit("git-fetch-src");
  for (const m of ["first", "second"]) src.git("commit", "-q", "--allow-empty", "-m", m);
  const clone = join(tempDir("git-fetch-clone"), "repo");
  src.git("clone", "-q", "--depth=1", `file://${src.dir}`, clone);
  src.git("-C", clone, "remote", "set-url", "origin", `file://${fakeGit("git-fetch-empty").dir}`);
  const missingWaits: number[] = [];
  const parent = src.git("rev-parse", "HEAD^");
  const missing = baseCommit(clone, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }, gitFetcher({ wait: (ms) => void missingWaits.push(ms) }));
  const reason = missing.ok ? "받음" : missing.reason;
  const head = `기준 커밋 ${parent}을 origin에서 받지 못했다: `;
  same("없는 커밋: 글의 머리", reason.slice(0, head.length), head);
  same("없는 커밋: git의 까닭", reason.slice(head.length).includes(parent), true);
  same("없는 커밋: 시도한 횟수", reason.split("\n").at(-1), "4번 시도했다(마지막 종료 코드 128)");
  same("없는 커밋: 기다린 시간", missingWaits, [2000, 4000, 8000]);

  if (HAS_TIMEOUT) {
    const hung = setup("exec sleep 5", 0.1);
    same("매달린 연결", hung.fetch(hung.dir, "origin", "a"), { code: 124, stdout: "", stderr: "4번 시도했다(마지막 종료 코드 124, 0.1초 안에 끝나지 않아 끊었다)" });
    same("매달린 연결: 기다린 시간", hung.waits, [2000, 4000, 8000]);
  }

  if (HAS_FLOCK) {
    // 다른 프로세스가 자물쇠를 쥔 동안에는 받지 않고, 놓으면 받는다. 기다린 것은 시도로 세지 않는다.
    const bin = tempDir("git-fetch-holder");
    const released = join(bin, "released");
    const s = setup(`[ -e "${released}" ] && echo 놓은 뒤 || echo 쥔 동안`);
    const holder = Bun.spawn(["flock", s.lock, script(join(bin, "holder"), `echo 쥠\nsleep 0.5\n: > "${released}"`)], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    same("다른 프로세스가 자물쇠를 쥠", s.fetch(s.dir, "origin", "a"), { code: 0, stdout: "놓은 뒤\n", stderr: "" });
    same("다른 프로세스가 자물쇠를 쥠: 기다린 시간", s.waits, []);
    same("자물쇠를 쥔 프로세스의 종료 코드", await holder.exited, 0);
    // 받는 동안에는 자물쇠를 쥔다.
    const held = setup(`flock -n "$PWD/.git/homelab-ci-fetch.lock" true && echo 비었음 || echo 쥠`);
    same("받는 동안의 자물쇠", held.fetch(held.dir, "origin", "a").stdout, "쥠\n");
    // 상한이 자물쇠 바깥에 있으면 다른 단계를 기다린 시간까지 센다. 그때는 git을 띄운 것이 timeout이 아니라 flock이다.
    const parentOf = setup("ps -o comm= -p $PPID");
    if (HAS_TIMEOUT) same("git을 띄운 명령", parentOf.fetch(parentOf.dir, "origin", "a").stdout, "timeout\n");
  }
  console.log(`git 다시 받기 사례 ${cases.length + 2}개${HAS_TIMEOUT ? ", 상한" : ""}${HAS_FLOCK ? ", 자물쇠" : ""}`);
  return out;
}
