// origin에서 받는 길(lib.ts gitFetcher)의 시험(단계 git fetch retry). 이 기계 안의 저장소만 쓰고, 기다림은 적기만 한다.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RunResult, type Violation, baseCommit, fakeGit, gitFetcher, run, tempDir, treeAt } from "./lib";

// 명령이 없는 기계에서는 gitFetcher도 그것 없이 받는다.
const HAS_FLOCK = Bun.which("flock") !== null;
const HAS_TIMEOUT = Bun.which("timeout") !== null;

export function checkGitFetch(): Violation[] {
  const out: Violation[] = [];
  const same = (where: string, got: unknown, want: unknown) => {
    if (!Bun.deepEquals(got, want)) out.push({ rule: "git-fetch", where, message: `기대 ${JSON.stringify(want)}, 결과 ${JSON.stringify(got)}` });
  };
  const down = (n: number): RunResult => ({ code: 128, stdout: "", stderr: `끊김 ${n}\n` });

  // 태그 a가 아직 없는 저장소. answer는 n번째 fetch 대신 답하고, arrive로 태그를 만든다. 띄우려던 인자와, 기다린 시간과 그때 자물쇠가 잠겼는지를 적는다.
  const setup = (answer: (n: number, arrive: () => void) => RunResult) => {
    const { dir, git } = fakeGit("git-fetch-repo");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const lock = join(dir, ".git", "homelab-ci-fetch.lock");
    const calls: string[][] = [];
    const waits: number[] = [];
    const heldWaits: number[] = [];
    const arrive = () => void git("tag", "a");
    const fetch = gitFetcher({
      exec: (cmd) => answer(calls.push(cmd), arrive),
      wait: (ms) => void (waits.push(ms), HAS_FLOCK && run(["flock", "-n", lock, "true"]).code !== 0 && heldWaits.push(ms)),
    });
    // 상한이 자물쇠 바깥에 있으면 다른 단계를 기다린 시간까지 센다.
    const command = (tag: string) => [...(HAS_FLOCK ? ["flock", lock] : []), ...(HAS_TIMEOUT ? ["timeout", "-k", "5", "20"] : []), "git", "-c", "fetch.unpackLimit=1", "fetch", "origin", tag];
    return { ask: (tag: string) => fetch(dir, `refs/tags/${tag}`, "origin", tag), arrive, command, calls, waits, heldWaits };
  };
  const from = (first: number) => (n: number, arrive: () => void) => (n < first ? down(n) : (arrive(), { code: 0, stdout: "", stderr: "" }));

  // [이름, fetch의 답, 기대하는 까닭(받았으면 undefined), 부른 횟수, 기다린 시간]
  const cases: [string, Parameters<typeof setup>[0], string | undefined, number, number[]][] = [
    ["첫 번에 받음", from(1), undefined, 1, []],
    ["두 번 끊기고 셋째에 받음", from(3), undefined, 3, [2000, 4000]],
    ["끝까지 끊김", down, "끊김 4\n4번 시도했다(마지막 종료 코드 128)", 4, [2000, 4000, 8000]],
    ["끝까지 끊겼지만 다른 단계가 받아 둠", (n, arrive) => (n === 4 && arrive(), down(n)), undefined, 4, [2000, 4000, 8000]],
    ["0으로 끝났지만 태그가 없음", () => ({ code: 0, stdout: "", stderr: "" }), "4번 시도했다(마지막 종료 코드 0)", 4, []],
    ["상한에 끊김", () => ({ code: 124, stdout: "", stderr: "" }), "4번 시도했다(마지막 종료 코드 124, 20초 안에 끝나지 않아 끊었다)", 4, [2000, 4000, 8000]],
  ];
  for (const [name, answer, want, times, waits] of cases) {
    const s = setup(answer);
    same(name, s.ask("a"), want);
    same(`${name}: 띄운 인자`, s.calls, Array(times).fill(s.command("a")));
    same(`${name}: 기다린 시간`, s.waits, waits);
    same(`${name}: 자물쇠를 쥔 채 기다림`, s.heldWaits, []);
  }

  // 끝난 실패를 다시 묻는 렌더(render.ts pathAtRevision)가 물을 때마다 기다리지 않는다.
  const again = setup(down);
  const first = again.ask("a");
  same("같은 것을 다시 물음", again.ask("a"), first);
  same("다른 것을 물음", again.ask("b"), "끊김 5\n1번 시도했다(마지막 종료 코드 128)");
  again.arrive();
  same("실패한 뒤 다른 단계가 받아 둠", again.ask("a"), undefined);
  same("실패 뒤에 띄운 인자", again.calls, [...Array(4).fill(again.command("a")), again.command("b")]);
  same("실패 뒤에 기다린 시간", again.waits, [2000, 4000, 8000]);

  // 부모 커밋이 없는 얕은 사본. origin은 빈 저장소라 받을 수 없다.
  const src = fakeGit("git-fetch-src");
  for (const f of ["a", "b"]) writeFileSync(join(src.dir, f), `${f}\n`);
  src.git("add", "a", "b");
  src.git("commit", "-q", "-m", "first");
  src.git("rm", "-q", "a", "b");
  src.git("commit", "-q", "--allow-empty", "-m", "second");
  const parent = src.git("rev-parse", "HEAD^");
  const clone = join(tempDir("git-fetch-clone"), "repo");
  src.git("clone", "-q", "--depth=1", `file://${src.dir}`, clone);
  src.git("-C", clone, "remote", "set-url", "origin", `file://${fakeGit("git-fetch-empty").dir}`);
  const base = (o: Parameters<typeof gitFetcher>[0], root = clone) => baseCommit(root, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }, gitFetcher(o));
  const asked: string[][] = [];
  const reason = `기준 커밋 ${parent}을 origin에서 받지 못했다: 끊김 4\n4번 시도했다(마지막 종료 코드 128)`;
  same("기준 커밋을 받지 못함", base({ exec: (cmd) => down(asked.push(cmd.slice(cmd.indexOf("git")))), wait: () => {} }), { ok: false, reason });
  same("기준 커밋을 받는 인자", asked, Array(4).fill(["git", "-c", "fetch.unpackLimit=1", "fetch", "--depth=1", "--no-tags", "origin", parent]));
  // 진짜 명령으로 한 번 실패한 뒤, 기다리는 동안 다른 단계가 그 커밋을 받는다. 그 뒤로는 받지 않는다.
  const waits: number[] = [];
  const other = (ms: number) => void (waits.push(ms), src.git("-C", clone, "fetch", "-q", "--depth=1", `file://${src.dir}`, parent));
  same("기다리는 동안 다른 단계가 기준 커밋을 받음", base({ wait: other }), { ok: true, commit: parent });
  same("기다리는 동안 다른 단계가 기준 커밋을 받음: 기다린 시간", waits, [2000]);

  // 파일 하나의 낱개 객체가 놓일 폴더 자리를 막는다. 낱개로 푸는 fetch는 커밋을 쓴 뒤 그 파일에서 멈춘다. 다시 받기 전에는 푼다.
  // 커밋과 앞 두 글자가 같은 파일을 막으면 커밋부터 쓰지 못해 다른 상황이 된다.
  const half = join(tempDir("git-fetch-half"), "repo");
  src.git("clone", "-q", "--depth=1", `file://${src.dir}`, half);
  const blob = ["a", "b"].map((f) => src.git("rev-parse", `${parent}:${f}`)).find((h) => h.slice(0, 2) !== parent.slice(0, 2))!;
  const slot = join(half, ".git", "objects", blob.slice(0, 2));
  writeFileSync(slot, "");
  same("파일을 쓰다 끊김", base({ wait: () => rmSync(slot, { force: true }) }, half), { ok: true, commit: parent });
  let files: string[] | string;
  try {
    const tree = treeAt(half, parent, ["a", "b"]);
    files = ["a", "b"].map((f) => readFileSync(join(tree, f), "utf8"));
  } catch (e) {
    files = (e as Error).message;
  }
  same("파일을 쓰다 끊김: 받았다고 한 커밋의 파일", files, ["a\n", "b\n"]);

  console.log(`git 다시 받기 사례 ${cases.length + 4}개${HAS_TIMEOUT ? ", 상한" : ""}${HAS_FLOCK ? ", 자물쇠" : ""}`);
  return out;
}
