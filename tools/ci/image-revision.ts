// 이미지 digest를 바꾼 PR이 짝인 프로필 판(profileRevision)도 바꿨는지 기준 커밋과 견준다(단계 image revision).
// 판을 그대로 두면 옛 이미지로 접수된 일을 새 이미지의 실행기가 같은 판으로 보고 받는다(platform/olive/values.yaml session·diagnosis 주석).
// 한 트리의 값만 봐서는 빠뜨린 것이 드러나지 않아, 이 검사는 다른 단계와 달리 git 기준 커밋이 있어야 돈다.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT, type Violation, gitFiles, parseAll, readText, run, tempDir, warnLine } from "./lib";
import { helmTemplate, loadValues, mergeValues } from "./render";

const CHART_VALUES = "platform/olive/values.yaml";
const ROOT_CHART = "platform/root";

// 함께 바뀌어야 하는 차트 값의 짝.
const PAIRS = [
  { name: "세션 본체 이미지", digest: "session.body.image.digest", revision: "session.profileRevision" },
  { name: "진단 이미지", digest: "diagnosis.image.digest", revision: "diagnosis.profileRevision" },
] as const;

// 위반을 경고로만 알리는 클러스터 값 파일. 시험 클러스터가 운영보다 먼저 이미지를 돌려 볼 때 공용 판을 올리면 운영 세션 파드까지 다시 뜬다.
// 여기 없는 클러스터는 실패다. 운영과 새 클러스터를 여기에 더하지 않는다.
const WARN_ONLY = [`${ROOT_CHART}/values-vm.yaml`];

type Env = Record<string, string | undefined>;
type Values = Record<string, unknown>;
export type Base = { ok: true; commit: string } | { ok: false; reason: string };

// 견줄 기준 커밋.
//   Actions: HEAD의 첫 부모다. PR 실행의 HEAD는 GitHub가 만든 병합 커밋이라 첫 부모가 그때의 main이고, main push는 squash 커밋이라 앞 main이다.
//     checkout이 커밋 하나만 받아 부모 객체가 없으므로 그 SHA만 더 받는다(공개 저장소라 자격이 들지 않는다. render.ts의 차트 태그와 같다).
//   로컬: origin/main과 갈라진 커밋이다. 사람의 ref를 움직이지 않으려고 여기서 fetch하지 않는다. origin/main이 오래됐으면 기준도 오래된 것이고,
//     마지막 판정은 PR의 ci가 한다.
export function baseCommit(root: string, env: Env): Base {
  const git = (...args: string[]) => run(["git", ...args], { cwd: root });
  if (env.GITHUB_ACTIONS === "true") {
    const event = env.GITHUB_EVENT_NAME;
    if (event !== "pull_request" && event !== "push") return { ok: false, reason: `Actions 이벤트 ${event ?? "(없음)"}에서 기준을 정하는 법이 없다` };
    // rev-parse HEAD^와 git log는 얕은 사본에서 부모가 없다고 답한다. 커밋 객체의 머리에는 부모 SHA가 남아 있다.
    const head = git("cat-file", "commit", "HEAD");
    if (head.code !== 0) return { ok: false, reason: `HEAD 커밋을 읽지 못했다: ${head.stderr.trim()}` };
    const parents = head.stdout.split("\n\n")[0].split("\n").filter((l) => l.startsWith("parent ")).map((l) => l.slice("parent ".length));
    // 병합 커밋이 아닌 PR HEAD의 첫 부모는 main이 아니라 그 브랜치의 앞 커밋이다. 앞 커밋에서 이미 빠뜨린 것을 놓친다.
    if (event === "pull_request" && parents.length !== 2) return { ok: false, reason: `PR 실행의 HEAD가 병합 커밋이 아니다(부모 ${parents.length}개). ci.yaml checkout의 ref를 바꿨으면 여기도 고친다` };
    if (parents.length === 0) return { ok: false, reason: "HEAD에 부모 커밋이 없다" };
    const commit = parents[0];
    if (git("cat-file", "-e", `${commit}^{commit}`).code !== 0) {
      const f = git("fetch", "--depth=1", "--no-tags", "origin", commit);
      if (f.code !== 0) return { ok: false, reason: `기준 커밋 ${commit}을 origin에서 받지 못했다: ${f.stderr.trim()}` };
    }
    return { ok: true, commit };
  }
  if (git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}").code !== 0) return { ok: false, reason: "origin/main이 없다. git fetch origin main 뒤 다시 돌린다" };
  const mb = git("merge-base", "HEAD", "refs/remotes/origin/main");
  if (mb.code !== 0) return { ok: false, reason: `HEAD와 origin/main의 공통 조상을 찾지 못했다(얕은 사본이면 git fetch --unshallow 뒤 다시 돌린다): ${mb.stderr.trim() || `exit ${mb.code}`}` };
  return { ok: true, commit: mb.stdout.trim() };
}

const at = (v: unknown, path: string): unknown => path.split(".").reduce<any>((o, k) => o?.[k], v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

// 트리 하나에서 올리브 차트가 받는 값. 키는 값이 정해진 파일이다: 차트의 공용 값과, 클러스터마다 root가 넘긴 값을 그 위에 얹은 것.
// 덮어쓰는 칸의 이름을 여기 옮겨 적지 않고 root를 렌더해 읽는다. root가 덮는 값이 늘어도 따라간다. 올리브를 켜지 않은 클러스터는 없다.
function oliveValues(root: string): Map<string, Values> {
  const chart = loadValues(readFileSync(join(root, CHART_VALUES), "utf8"));
  const out = new Map<string, Values>([[CHART_VALUES, chart]]);
  for (const f of readdirSync(join(root, ROOT_CHART)).filter((x) => /^values-.+\.yaml$/.test(x)).sort()) {
    const cluster = f.replace(/^values-/, "").replace(/\.yaml$/, "");
    const r = helmTemplate(`root-${cluster}`, join(root, ROOT_CHART), "argocd", [join(root, ROOT_CHART, f)]);
    if (!r.ok) throw new Error(`${ROOT_CHART}/${f} 렌더 실패: ${r.out.trim()}`);
    const app = parseAll(r.out).find((d) => d?.kind === "Application" && d.metadata?.name === "olive");
    if (app) out.set(`${ROOT_CHART}/${f}`, mergeValues(chart, app.spec?.source?.helm?.valuesObject ?? {}));
  }
  return out;
}

// 기준 커밋에서 위 함수가 읽는 파일만 꺼낸다.
function baseTree(root: string, commit: string): string {
  const dst = tempDir("image-revision-base");
  const archive = Bun.spawnSync(["git", "archive", "--format=tar", commit, ROOT_CHART, CHART_VALUES], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (archive.exitCode !== 0) throw new Error(`git archive 실패: ${archive.stderr.toString().trim()}`);
  const x = Bun.spawnSync(["tar", "-x", "-C", dst], { stdin: archive.stdout, stderr: "pipe" });
  if (x.exitCode !== 0) throw new Error(`tar 실패: ${x.stderr.toString().trim()}`);
  return dst;
}

// root의 작업 트리를 기준 커밋과 견준다. 기준을 얻지 못하면 통과가 아니라 위반이다. WARN_ONLY의 것은 돌려주지 않고 경고로 낸다.
export function checkImageRevisions(root: string = ROOT, env: Env = process.env): Violation[] {
  const noBase = (reason: string): Violation[] => [{ rule: "image-revision-base", where: "git", message: `견줄 기준 커밋을 얻지 못해 이미지와 판을 대조하지 못했다: ${reason}` }];
  const base = baseCommit(root, env);
  if (!base.ok) return noBase(base.reason);
  let before: Map<string, Values>;
  try {
    before = oliveValues(baseTree(root, base.commit));
  } catch (e) {
    return noBase(`${base.commit}의 값을 읽지 못했다: ${(e as Error).message}`);
  }
  const after = oliveValues(root);
  const out: Violation[] = [];
  for (const p of PAIRS) {
    // 칸의 자리가 옮겨지면 두 값이 모두 없음으로 읽혀 늘 통과한다.
    for (const path of [p.digest, p.revision]) {
      if (typeof at(after.get(CHART_VALUES), path) !== "string") out.push({ rule: "image-revision", where: CHART_VALUES, message: `${path} 값을 글로 읽지 못했다. 자리를 옮겼으면 tools/ci/image-revision.ts의 짝도 고친다` });
    }
    let shared: string | undefined;
    for (const [where, a] of after) {
      const b = before.get(where);
      if (!b) continue;
      const [oldDigest, newDigest] = [text(at(b, p.digest)), text(at(a, p.digest))];
      const revision = text(at(a, p.revision));
      // 기준이 빈 값이면 그 판으로 돈 이미지가 없다. 빈 값으로 되돌리는 쪽은 본다: 놓치면 비웠다가 다른 이미지로 채우는 두 PR이 같은 판을 쓴다.
      if (oldDigest === "" || oldDigest === newDigest || revision !== text(at(b, p.revision))) continue;
      const change = `${oldDigest} ${newDigest}`;
      if (where === CHART_VALUES) shared = change;
      // 공용 값의 위반이 클러스터마다 되풀이되지 않게 한다.
      else if (change === shared) continue;
      const what = `${p.name}(${p.digest})가 기준 ${base.commit.slice(0, 8)}과 다른데 ${p.revision}이 그대로 ${JSON.stringify(revision)}이다`;
      if (WARN_ONLY.includes(where)) {
        // 덮어쓰기를 지운 PR에는 새 digest가 이 파일에 없다. 그때는 첫 줄에 단다.
        const line = newDigest === "" ? 0 : readFileSync(join(root, where), "utf8").split("\n").findIndex((l) => l.includes(newDigest));
        warnLine(where, Math.max(line, 0) + 1, `${what}. 옛 이미지로 접수된 시작의 재전송을 새 실행기가 받을 수 있다`);
        continue;
      }
      const note = where === CHART_VALUES ? "" : `. 판은 공용 값(${CHART_VALUES})이라 올리면 이 이미지를 쓰지 않는 클러스터의 파드도 새 판으로 다시 뜬다`;
      out.push({ rule: "image-revision", where, message: `${what}. 같은 PR에서 판도 올린다${note}` });
    }
  }
  if (root === ROOT) console.log(`기준 ${base.commit.slice(0, 8)}, 견준 값 ${[...after.keys()].filter((k) => before.has(k)).join(", ")}`);
  return out;
}

const FIXTURES = "tools/ci/fixtures/image-revision";
// 진짜 값 파일 위에 얹는 값. unlisted는 시험 클러스터 값을 베낀 가짜 새 클러스터(values-ci-unlisted.yaml)이고, 적은 fixture에만 생긴다.
type Layer = { chart?: Values; vm?: Values; prod?: Values; unlisted?: Values };

// fixture의 가짜 저장소. 사람의 git 설정(서명, 훅)이 섞이지 않게 환경을 새로 만든다.
function fakeRepo(): { dir: string; git: (...args: string[]) => string; write: (l: Layer) => void } {
  const dir = tempDir("image-revision-repo");
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "ci", GIT_AUTHOR_EMAIL: "ci@example.invalid", GIT_COMMITTER_NAME: "ci", GIT_COMMITTER_EMAIL: "ci@example.invalid" };
  const git = (...args: string[]) => {
    const r = run(["git", ...args], { cwd: dir, env });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} 실패(exit ${r.code}): ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  for (const f of [...gitFiles(`${ROOT_CHART}/`), CHART_VALUES]) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(ROOT, f), join(dir, f));
  }
  // 진짜 값 파일 위에 얹어 JSON으로 다시 쓴다(YAML 파서가 그대로 읽는다).
  const layer = (f: string, v: Values | undefined, to = f) => writeFileSync(join(dir, to), JSON.stringify(mergeValues(loadValues(readText(f)), v ?? {}), null, 2));
  const values = (c: string) => `${ROOT_CHART}/values-${c}.yaml`;
  const write = (l: Layer) => {
    layer(CHART_VALUES, l.chart);
    layer(values("vm"), l.vm);
    layer(values("prod"), l.prod);
    if (l.unlisted) layer(values("vm"), l.unlisted, values("ci-unlisted"));
  };
  return { dir, git, write };
}

const LOCAL: Env = {};
const PULL: Env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" };
const PUSH: Env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" };

// 검사 한 번이 돌려준 위반과 화면에 낸 경고. 경고는 warnLine이 찍은 줄에서 읽는다. 검사가 경고를 내지 않게 되면 여기서 비어 보인다.
function observe(root: string, env: Env): { violations: Violation[]; warnings: string[] } {
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { violations: checkImageRevisions(root, env), warnings: lines.filter((l) => /^(WARN |::warning )/.test(l)) };
  } finally {
    console.log = log;
  }
}

// fixture(before를 커밋하고 after를 작업 트리에 둔 저장소)와 기준 커밋을 정하는 길의 시험.
export function checkImageRevisionFixtures(): Violation[] {
  const out: Violation[] = [];
  const bad = (where: string, message: string) => out.push({ rule: "fixture", where, message });
  // want(위반)와 warn(경고)은 "위치: 메시지 일부"의 목록이다. 개수까지 같아야 한다(둘 다 비면 대조군).
  const expect = (where: string, root: string, env: Env, want: string[], warn: string[] = []) => {
    const got = observe(root, env);
    const parts = (w: string) => [w.slice(0, w.indexOf(": ")), w.slice(w.indexOf(": ") + 2)];
    const same = (kind: string, lines: string[], wants: string[], hit: (w: string, l: string) => boolean) => {
      if (lines.length !== wants.length || !wants.every((w, i) => hit(w, lines[i]))) bad(where, `기대한 ${kind}(${wants.join(" / ") || "없음"})와 다르다: ${lines.join(" / ") || "없음"}`);
    };
    same("위반", got.violations.map((v) => `${v.where}: ${v.message}`), want, (w, l) => l.startsWith(`${parts(w)[0]}: `) && l.includes(parts(w)[1]));
    same("경고", got.warnings, warn, (w, l) => parts(w).every((x) => l.includes(x)));
  };
  const files = gitFiles(`${FIXTURES}/*.yaml`);
  let controls = 0;
  for (const f of files) {
    const c = parseAll(readText(f))[0];
    if (!Array.isArray(c?.want) || !Array.isArray(c.warn ?? []) || !c.before || !c.after) {
      bad(f, "want(위반 목록), before, after가 필요하다. 경고가 나야 하면 warn(경고 목록)도 적는다");
      continue;
    }
    if (c.want.length === 0 && !c.warn) controls++;
    const repo = fakeRepo();
    // root의 단언은 시험 클러스터 밖의 덮어쓰기를 렌더에서 먼저 멈춘다. 그 단언이 없어도 이 검사가 거절하는지 보는 fixture가 뺀다.
    if (c.withoutClusterCheck) rmSync(join(repo.dir, ROOT_CHART, "templates/cluster-check.yaml"));
    repo.write(c.before);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "before");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.write(mergeValues(c.before, c.after) as Layer);
    expect(f, repo.dir, LOCAL, c.want, c.warn);
  }
  if (controls === 0 || controls === files.length) bad(FIXTURES, `대조군(want: [])과 음성 fixture가 모두 있어야 한다(파일 ${files.length}, 대조군 ${controls})`);

  // 기준을 정하는 길. main에서 갈라진 브랜치가 두 커밋으로 이미지만 바꾸고, 병합 커밋을 깊이 1로 받은 사본이 Actions의 checkout이다.
  const chart = (digit: string): Layer => ({ chart: { session: { profileRevision: "session-a", body: { image: { digest: `sha256:${digit.repeat(64)}` } } } } });
  const missed = [`${CHART_VALUES}: 세션 본체 이미지(session.body.image.digest)가 기준`];
  const src = fakeRepo();
  const commit = (l: Layer, message: string) => {
    src.write(l);
    src.git("add", "-A");
    src.git("commit", "-q", "-m", message);
  };
  commit(chart("1"), "main");
  src.git("checkout", "-q", "-b", "pr");
  commit(chart("2"), "image");
  src.git("commit", "-q", "--allow-empty", "-m", "later");
  src.git("checkout", "-q", "main");
  src.git("commit", "-q", "--allow-empty", "-m", "main moved");
  src.git("checkout", "-q", "-b", "merge");
  src.git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  src.git("checkout", "-q", "main");
  src.git("checkout", "-q", "-b", "squash");
  commit(chart("2"), "squash");
  const clone = (branch: string, shallow = true) => {
    const dir = join(tempDir("image-revision-clone"), "repo");
    src.git("clone", "-q", ...(shallow ? ["--depth=1"] : []), "--branch", branch, `file://${src.dir}`, dir);
    return dir;
  };
  expect("Actions PR", clone("merge"), PULL, missed);
  expect("Actions main push", clone("squash"), PUSH, missed);
  expect("로컬 브랜치", clone("pr", false), LOCAL, missed);
  expect("Actions PR인데 병합 커밋이 아님", clone("pr"), PULL, ["git: PR 실행의 HEAD가 병합 커밋이 아니다(부모 1개)"]);
  expect("Actions의 모르는 이벤트", clone("merge"), { ...PULL, GITHUB_EVENT_NAME: "workflow_dispatch" }, ["git: Actions 이벤트 workflow_dispatch에서"]);
  const cut = clone("merge");
  src.git("-C", cut, "remote", "set-url", "origin", join(src.dir, "none"));
  expect("Actions에서 기준을 받지 못함", cut, PULL, ["git: origin에서 받지 못했다"]);
  const alone = clone("pr", false);
  src.git("-C", alone, "remote", "remove", "origin");
  expect("로컬에 origin/main이 없음", alone, LOCAL, ["git: origin/main이 없다. git fetch origin main"]);
  console.log(`image revision fixture ${files.length}개, 기준 커밋 사례 7개`);
  return out;
}
