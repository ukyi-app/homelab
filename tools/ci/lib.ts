// ci 검사 공통 도구. 외부 패키지 없이 Bun 내장 기능만 쓴다(의존성 설치가 필수 검사를 막지 않게).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_URL = "https://github.com/ukyi-app/homelab";
export const ROOT = join(import.meta.dir, "..", "..");

// 렌더된 매니페스트 하나와 그 출처. 출처는 실패 메시지와 출처별 예외(policy.ts)에 쓴다.
// ns: 렌더한 Application의 유효 destination namespace. metadata.namespace가 없는 namespaced 리소스는 Argo CD가 여기에 적용한다.
export type Doc = { origin: string; obj: Record<string, any>; ns?: string };

// Argo CD는 spec.sources가 비어 있지 않을 때만 그것을 쓰고, 비었거나 없으면 단수 spec.source로 돌아간다.
export function effectiveSources(spec: any): any[] {
  if (Array.isArray(spec?.sources) && spec.sources.length > 0) return spec.sources;
  return spec?.source ? [spec.source] : [];
}

// unreachable: 바깥 주소에서 받지 못해 확인하지 못했다. 고칠 것이 아니라 다시 돌릴 것이라, main.ts가 글이 아니라 이 값으로 종료 코드를 가른다.
// 단계의 결과는 자식 프로세스에서 JSON으로 넘어온다. JSON에 남지 않는 값(클래스, Symbol)으로 바꾸면 갈래가 사라진다.
export type Violation = { rule: string; where: string; message: string; unreachable?: true };

// Argo CD가 정리(prune)로도 Application 삭제(cascade)로도 지우지 않는 리소스인지. 둘은 따로 판정돼 한쪽만 있으면 다른 길로 지워진다.
export const SYNC_OPTIONS = "argocd.argoproj.io/sync-options";
export function protectedRes(d: Doc): boolean {
  const opts = String(d.obj.metadata?.annotations?.[SYNC_OPTIONS] ?? "").split(",").map((s) => s.trim());
  return opts.includes("Prune=false") && opts.includes("Delete=false");
}

export function fmt(v: Violation): string {
  return `[${v.rule}] ${v.where}: ${v.message}`;
}

export type RunResult = { code: number; stdout: string; stderr: string };

// argv 배열로만 실행한다(셸을 거치지 않는다). 실패 출력은 호출한 쪽이 판단한다.
export function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; input?: string } = {}): RunResult {
  const p = Bun.spawnSync(cmd, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ?? process.env,
    stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

export function mustRun(cmd: string[], opts: Parameters<typeof run>[1] = {}): string {
  const r = run(cmd, opts);
  if (r.code !== 0) {
    throw new Error(`${cmd.join(" ")} 실패(exit ${r.code})\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

// 여러 문서 YAML을 객체 배열로. 빈 문서(null)는 뺀다. 별칭(&·*)과 병합 키(<<)는 파서가 푼다.
export function parseAll(text: string): any[] {
  const parsed = Bun.YAML.parse(text);
  const docs = Array.isArray(parsed) && /^---/m.test(text) ? parsed : [parsed];
  return docs.filter((d) => d !== null && d !== undefined);
}

export function readText(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

// 추적 파일만 본다. 작업 사본의 미추적 파일이 결과를 바꾸지 않게 한다.
// Argo CD는 source 경로의 .argocd-source.yaml·.argocd-source-<앱>.yaml을 source 매개변수(kustomize.images,
// helm.parameters 등) 위에 합친다. ci는 그 합치기를 재현하지 않으므로 파일 자체를 막는다(작업 트리는 main.ts tracked files, 태그 트리는 render.ts).
export const ARGOCD_SOURCE_OVERRIDE = /^\.argocd-source(-.+)?\.ya?ml$/;

// 답은 이 프로세스 안에서 다시 쓴다. 렌더마다 같은 목록을 수십 번 묻는다. 실행 도중 index를 바꾸는 검사는 ROOT가 아닌 가짜 저장소(fakeGit)를 쓴다.
const listed = new Map<string, string[]>();
export function gitFiles(...pathspecs: string[]): string[] {
  const key = JSON.stringify(pathspecs);
  let files = listed.get(key);
  if (!files) {
    files = mustRun(["git", "ls-files", "-z", "--", ...pathspecs]).split("\0").filter(Boolean).sort();
    listed.set(key, files);
  }
  return [...files];
}

// 여럿이 나눠 쓰는 값을 얼린다. 한 검사가 고치면 다음 검사가 고친 값을 읽는 대신 그 자리에서 TypeError가 난다.
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// 이 실행이 만든 임시 폴더. 끝날 때 모두 지운다(정상, 실패 exit, 잡히지 않은 예외, SIGINT·SIGTERM·SIGHUP).
// 함정: terraform 사본은 provider까지 들어 개당 수백 MB다. 남기면 tmpfs 사용자 할당량을 넘겨 다음 terraform init이
// "disk quota exceeded"로 실패한다(로컬 실측: 387개, 24GB). 시험: ci 단계 "temp cleanup".
const temps = new Set<string>();
let cleanupInstalled = false;

export function removeTempDirs(): void {
  for (const d of temps) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch (e) {
      console.error(`임시 폴더를 지우지 못했다: ${d}: ${(e as Error).message}`);
    }
  }
  temps.clear();
}

function installCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  // exit 처리기는 동기 작업만 돈다. rmSync라 충분하다.
  process.on("exit", removeTempDirs);
  // 신호 처리기를 달면 기본 종료가 사라지므로 직접 128+신호 번호로 끝낸다.
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.on(sig, () => {
      removeTempDirs();
      process.exit(code);
    });
  }
}

export function tempDir(prefix: string): string {
  installCleanup();
  const d = mkdtempSync(join(tmpdir(), `homelab-ci-${prefix}-`));
  temps.add(d);
  return d;
}

// i번째 다시 부르기(1부터) 앞에서 기다리는 시간(ms). gitFetch와 fetchBytes가 함께 쓴다.
const retryWait = (i: number): number => 1000 * 2 ** i;

// origin에서 받는다. 단계가 여러 프로세스로 함께 도는데(main.ts), 얕은 사본에서 fetch 둘이 겹치면 shallow.lock을 잡지 못한 쪽이 실패한다.
// 자물쇠는 사본의 git 폴더에 두고 flock이 쥔다. 쥔 프로세스가 죽으면 커널이 푼다. flock이 없는 기계에서는 그냥 받는다.
//
// 실패는 종류를 가르지 않고 모두 다시 받는다. git은 끊김에도 없는 태그에도 128로 끝나고, 둘을 가르는 글은 git의 판과 언어를 따라 바뀐다.
// 소용없는 실패가 늦어지는 것은 기다림의 합(retryWait)만큼이다.
// 받았는지는 fetch의 종료 코드가 아니라 want(git 객체 이름)가 사본에 있는지로 정한다. 끊긴 사이에 다른 단계가 같은 것을 받아 둘 수 있다.
// 자물쇠는 시도마다 다시 쥔다. 쥔 채 기다리면 그동안 다른 단계도 받지 못한다.
// 상한(FETCH_LIMIT, 초)은 자물쇠 안쪽의 git에만 건다. 밖에 걸면 다른 단계를 기다린 시간까지 센다. Bun.spawnSync의 timeout은 직접 띄운 flock만 끝내
// 매달린 git이 자물쇠를 계속 쥔다. timeout 명령은 git이 띄운 전송 프로세스까지 끝낸다. 이 명령이 없는 기계에서는 상한 없이 받는다.
// 받은 객체는 몇 개든 팩 하나로 둔다(fetch.unpackLimit=1). 적게 받으면 git은 낱개로 푸는데, 커밋을 그 파일보다 먼저 쓴다. want는 자물쇠 밖에서 보므로
// 푸는 도중이거나 풀다 끊긴 커밋이 다 받은 것으로 보이고, 읽는 쪽이 없는 파일에서 죽는다. 팩의 객체는 마지막에 놓이는 .idx로 한꺼번에 보인다.
// want가 이미 있으면 받지 않는다. 있거나 받았으면 undefined, 끝내 받지 못했으면 그 까닭을 돌려준다.
export type GitFetch = (root: string, want: string, ...args: string[]) => string | undefined;
const FETCH_TRIES = 4;
// 얕은 사본 전체도 몇 초면 받는다. TERM에 끝나지 않으면 5초 뒤 KILL을 보낸다. KILL부터 보내면 git이 shallow.lock을 지우지 못해 다음 시도도 실패한다.
const FETCH_LIMIT = 20;
// exec은 fetch 명령만 띄운다. 시험이 그 인자를 보고 답을 정한다.
export function gitFetcher({ exec = run, wait = Bun.sleepSync as (ms: number) => void } = {}): GitFetch {
  // 끝내 받지 못한 것. 렌더는 같은 태그를 한 프로세스에서 수십 번 묻는다. 물을 때마다 다시 받으면 장애 한 번이 job의 시간 상한까지 간다.
  const failed = new Map<string, string>();
  return (root, want, ...args) => {
    const has = () => run(["git", "cat-file", "-e", want], { cwd: root }).code === 0;
    if (has()) return undefined;
    const key = JSON.stringify([root, want, ...args]);
    const known = failed.get(key);
    if (known !== undefined) return known;
    const dir = run(["git", "rev-parse", "--git-common-dir"], { cwd: root });
    const lock = dir.code === 0 && Bun.which("flock") ? ["flock", join(resolve(root, dir.stdout.trim()), "homelab-ci-fetch.lock")] : [];
    const cap = Bun.which("timeout") ? ["timeout", "-k", "5", String(FETCH_LIMIT)] : [];
    // 이미 끝까지 실패한 프로세스는 짧은 끊김을 만난 것이 아니다. 나머지는 한 번씩만 받는다.
    const tries = failed.size > 0 ? 1 : FETCH_TRIES;
    let last: RunResult = { code: 0, stdout: "", stderr: "" };
    for (let i = 1; i <= tries; i++) {
      last = exec([...lock, ...cap, "git", "-c", "fetch.unpackLimit=1", "fetch", ...args], { cwd: root });
      if (last.code !== 0 && i < tries) wait(retryWait(i));
      if (has()) return undefined;
    }
    // GNU timeout은 상한에 끊으면 124로 끝난다. 끊긴 git은 아무 글도 남기지 않는다. 다른 코드로 끝나는 구현(BusyBox)에서는 이 설명만 빠진다.
    const note = `${tries}번 시도했다(마지막 종료 코드 ${last.code}${last.code === 124 ? `, ${FETCH_LIMIT}초 안에 끝나지 않아 끊었다` : ""})`;
    const why = [last.stderr.trim(), note].filter(Boolean).join("\n");
    failed.set(key, why);
    return why;
  };
}
export const gitFetch = gitFetcher();

export type Env = Record<string, string | undefined>;
export type Base = { ok: true; commit: string } | { ok: false; reason: string };

// 견줄 기준 커밋.
//   Actions: HEAD의 첫 부모다. PR 실행의 HEAD는 GitHub가 만든 병합 커밋이라 첫 부모가 그때의 main이고, main push는 squash 커밋이라 앞 main이다.
//     checkout이 커밋 하나만 받아 부모 객체가 없으므로 그 SHA만 더 받는다(공개 저장소라 자격이 들지 않는다. render.ts의 차트 태그와 같다).
//   로컬: origin/main과 갈라진 커밋이다. 사람의 ref를 움직이지 않으려고 여기서 fetch하지 않는다. origin/main이 오래됐으면 기준도 오래된 것이고,
//     마지막 판정은 PR의 ci가 한다.
export function baseCommit(root: string, env: Env, fetch: GitFetch = gitFetch): Base {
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
    const why = fetch(root, `${commit}^{commit}`, "--depth=1", "--no-tags", "origin", commit);
    return why === undefined ? { ok: true, commit } : { ok: false, reason: `기준 커밋 ${commit}을 origin에서 받지 못했다: ${why}` };
  }
  if (git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}").code !== 0) return { ok: false, reason: "origin/main이 없다. git fetch origin main 뒤 다시 돌린다" };
  const mb = git("merge-base", "HEAD", "refs/remotes/origin/main");
  if (mb.code !== 0) return { ok: false, reason: `HEAD와 origin/main의 공통 조상을 찾지 못했다(얕은 사본이면 git fetch --unshallow 뒤 다시 돌린다): ${mb.stderr.trim() || `exit ${mb.code}`}` };
  return { ok: true, commit: mb.stdout.trim() };
}

// 커밋의 paths만 임시 폴더에 꺼낸다. 사람의 작업 트리와 index는 건드리지 않는다.
export function treeAt(root: string, commit: string, paths: string[]): string {
  const dst = tempDir("tree");
  // tar는 바이너리라 문자열로 받지 않는다.
  const archive = Bun.spawnSync(["git", "archive", "--format=tar", commit, ...paths], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (archive.exitCode !== 0) throw new Error(`git archive 실패: ${archive.stderr.toString().trim()}`);
  const x = Bun.spawnSync(["tar", "-x", "-C", dst], { stdin: archive.stdout, stderr: "pipe" });
  if (x.exitCode !== 0) throw new Error(`tar 실패: ${x.stderr.toString().trim()}`);
  return dst;
}

// 기준 커밋이 필요한 검사의 fixture가 쓰는 빈 저장소(브랜치 main). 사람의 git 설정(서명, 훅)이 섞이지 않게 환경을 새로 만든다.
export function fakeGit(prefix: string): { dir: string; git: (...args: string[]) => string } {
  const dir = tempDir(prefix);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "ci", GIT_AUTHOR_EMAIL: "ci@example.invalid", GIT_COMMITTER_NAME: "ci", GIT_COMMITTER_EMAIL: "ci@example.invalid" };
  const git = (...args: string[]) => {
    const r = run(["git", ...args], { cwd: dir, env });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} 실패(exit ${r.code}): ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  return { dir, git };
}

export function toolVersion(name: string): string {
  for (const line of readText(".tool-versions").split("\n")) {
    const [tool, version] = line.trim().split(/\s+/);
    if (tool === name && version) return version;
  }
  throw new Error(`.tool-versions에 ${name} 버전이 없다`);
}

// 주소 하나를 받는다. 없음(absent에 적은 상태)은 undefined, 받지 못함은 예외다. 섞으면 장애가 "없다"로 읽힌다.
// 시간 상한과 재시도는 짧은 끊김용이다. absent가 아닌 실패는 모두 다시 부른다. timeoutMs는 요청 한 번의 상한이다.
export type Fetch = (url: string, opts?: { headers?: Record<string, string>; absent?: number[]; timeoutMs?: number }) => Promise<Uint8Array | undefined>;
export const fetchBytes: Fetch = async (url, { headers, absent = [404], timeoutMs = 60_000 } = {}) => {
  let last = "";
  for (let i = 0; i < 5; i++) {
    if (i > 0) await Bun.sleep(retryWait(i));
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (absent.includes(res.status)) return undefined;
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
  }
  throw new Error(`받지 못했다: ${url}: ${last}`);
};

// GitHub Actions에서는 접힌 그룹으로, 로컬에서는 제목 줄로 보인다.
const inActions = process.env.GITHUB_ACTIONS === "true";
export function group(title: string): void {
  console.log(inActions ? `::group::${title}` : `\n== ${title}`);
}
export function endGroup(): void {
  if (inActions) console.log("::endgroup::");
}
// 실패로 세지 않는 알림. Actions에서는 그 줄의 annotation으로 뜬다.
export function warnLine(path: string, line: number, message: string): void {
  console.log(inActions ? `::warning file=${path},line=${line}::${message.replaceAll("\n", "%0A")}` : `WARN ${path}:${line}: ${message}`);
}
export function errorLine(message: string): void {
  console.log(inActions ? `::error::${message.replaceAll("\n", "%0A")}` : `ERROR ${message}`);
}

// 올리브 작업자의 역할 프로필(platform/olive/templates/executor-deployments.yaml의 ConfigMap과 그 키). 템플릿의 이름을 바꾸면 여기도 함께 고친다.
export const PROFILE_CONFIGMAP = "olive-role-profile";
export const PROFILE_KEY = "profile.json";

// 레인 모델 중계(platform/sandbox templates/model-relay.yaml, 올리브 O27). policy.ts checkSandbox(방화벽 예외, 작업자 MODEL_RELAY_URL 대조)와
// model-relay.ts(자격 분리, 고정본)가 이 목록 하나를 읽는다. 차트의 이름과 갈리면 중계가 방화벽 검사에 걸리고 작업자 대조가 Service를 찾지 못한다.
export const MODEL_RELAY_NS = "sandbox";
export const MODEL_RELAY_LANES = [
  { lane: "chat", name: "model-relay-chat", secret: "model-relay-chat-credential", worker: "worker" },
  { lane: "task", name: "model-relay-task", secret: "model-relay-task-credential", worker: "worker-task" },
] as const;
export type ModelRelayLane = (typeof MODEL_RELAY_LANES)[number];
const nsOfDoc = (d: Doc) => d.obj.metadata?.namespace ?? d.ns;
// 이 문서가 레인 중계 Deployment면 그 레인. 이름과 ns로만 가른다. 같은 이름의 다른 워크로드는 model-relay.ts 고정본 대조에 걸린다.
export function modelRelayOf(d: Doc): ModelRelayLane | undefined {
  if (d.obj.kind !== "Deployment" || nsOfDoc(d) !== MODEL_RELAY_NS) return undefined;
  return MODEL_RELAY_LANES.find((l) => l.name === d.obj.metadata?.name);
}
// 이 문서가 레인 작업자 Deployment면 그 레인.
export function modelRelayWorkerLane(d: Doc): ModelRelayLane | undefined {
  if (d.obj.kind !== "Deployment" || nsOfDoc(d) !== MODEL_RELAY_NS) return undefined;
  return MODEL_RELAY_LANES.find((l) => l.worker === d.obj.metadata?.name);
}

export type PodRef = { kind: "ConfigMap" | "Secret"; name: string };

// 파드 스펙이 이름으로 가리키는 ConfigMap·Secret. 컨테이너 세 종류의 envFrom·env valueFrom과 볼륨·projected를 모두 본다.
// 볼륨만 세면 env로 붙인 자격이 검사에서 빠진다. 새 참조 자리는 여기 한 곳에 더한다.
export function podObjectRefs(spec: any): PodRef[] {
  const out: { kind: PodRef["kind"]; name: unknown }[] = [];
  for (const c of [...(spec?.containers ?? []), ...(spec?.initContainers ?? []), ...(spec?.ephemeralContainers ?? [])]) {
    for (const f of c?.envFrom ?? []) out.push({ kind: "ConfigMap", name: f?.configMapRef?.name }, { kind: "Secret", name: f?.secretRef?.name });
    for (const e of c?.env ?? []) out.push({ kind: "ConfigMap", name: e?.valueFrom?.configMapKeyRef?.name }, { kind: "Secret", name: e?.valueFrom?.secretKeyRef?.name });
  }
  for (const v of spec?.volumes ?? []) {
    out.push({ kind: "Secret", name: v?.secret?.secretName }, { kind: "ConfigMap", name: v?.configMap?.name });
    for (const s of v?.projected?.sources ?? []) out.push({ kind: "Secret", name: s?.secret?.name }, { kind: "ConfigMap", name: s?.configMap?.name });
  }
  return out.filter((r): r is PodRef => typeof r.name === "string");
}

export function sameRepo(url: unknown): boolean {
  if (typeof url !== "string") return false;
  const norm = url
    .trim()
    .toLowerCase()
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^http:\/\//, "https://")
    // 끝 슬래시를 먼저 떼야 homelab.git/도 같은 저장소로 본다.
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  return norm === REPO_URL;
}
