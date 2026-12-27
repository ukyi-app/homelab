// 저장소가 Argo CD에 내는 매니페스트를 Argo CD와 같은 방식으로 렌더한다(설계 C.4.6 "렌더 + 스키마").
//
// 대상은 디렉터리 목록을 적지 않고 찾는다.
// 1. root Application 파일(platform/root/root-<클러스터>.yaml)마다 그 선언(path, helm.valueFiles, releaseName,
//    destination)대로 root 차트를 렌더한다. root-<클러스터>는 values-<클러스터>.yaml 하나만 읽어야 하고,
//    짝 없는 values-*.yaml도 실패다(VM이 운영 값을 읽는 실수, E8 VM 격리 1번).
// 2. 그 렌더의 Application 중 이 저장소를 가리키는 source를 그 Application이 넘기는 값(valuesObject 등)으로 렌더한다.
//    외부 Helm 저장소의 차트는 렌더하지 않는다. 외부 레지스트리 조회는 필수 검사에 넣지 않는다(설계 C.4.6, P27).
//    Argo CD가 렌더에 쓰는 source 옵션 중 여기서 재현하지 않는 것(kustomize, directory, plugin 등)은 실패로 둔다.
// 3. 위에서 안 다룬 추적 kustomization도 모두 build한다(꺼진 구성 요소도 깨지지 않게).
// 4. 차트의 시험 values(platform/charts/<차트>/ci/*.yaml)로 렌더한다. 공유 차트 PR은 어느 앱에도 바로 적용되지 않으므로
//    이것이 그 PR의 렌더 검사다(설계 C.4.5).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { type Doc, type Violation, ARGOCD_SOURCE_OVERRIDE, ROOT, deepFreeze, effectiveSources, gitFetch, gitFiles, parseAll, readText, run, sameRepo, tempDir, toolVersion } from "./lib";
import { UPSTREAM, UPSTREAM_UPDATE, isPinnedBase, schemaLocations, upstreamFiles } from "./upstream";

export type Rendered = { origin: string; text: string };
// valueFiles: Application source의 렌더가 Helm에 넘긴 저장소 값 파일(helm.valueFiles를 푼 경로, 저장소 기준). 시험용으로 얹은 값은 들지 않는다.
export type RenderResult = { targets: Rendered[]; docs: Doc[]; violations: Violation[]; skipped: string[]; valueFiles: string[] };

// 자기 저장소 source에서 받아들이는 키. 나머지는 Argo CD 렌더를 바꾸는데 여기서 재현하지 않으므로 실패로 둔다.
const SOURCE_KEYS = new Set(["repoURL", "targetRevision", "path", "helm", "ref"]);
const HELM_KEYS = new Set(["valuesObject", "valueFiles", "releaseName"]);
// Kustomize가 찾는 파일 이름 셋(kustomize의 konfig.RecognizedKustomizationFileNames).
export const KUSTOMIZATION_FILES = ["kustomization.yaml", "kustomization.yml", "Kustomization"];

export function kubeVersion(): string {
  return toolVersion("kubectl");
}

export function helmTemplate(release: string, chartDir: string, namespace: string | undefined, valueFiles: string[]): { ok: boolean; out: string } {
  // --include-crds: Argo CD는 skipCrds 기본값이 false라 차트의 crds/도 적용한다.
  // --skip-tests: Argo CD는 helm.sh/hook: test 리소스를 hook으로 보지만 맞는 단계가 없어 적용하지 않는다
  // (v3.5.5 gitops-engine/pkg/sync/hook/helm/type.go는 pre/post-install·upgrade만 단계로 바꾼다). 공식 valkey 차트의
  // 시험 Pod가 그 예다. 렌더에 남기면 클러스터에 생기지 않는 Pod를 정책이 검사한다.
  const args = ["helm", "template", release, chartDir, "--include-crds", "--skip-tests", "--kube-version", kubeVersion()];
  if (namespace) args.push("--namespace", namespace);
  const key = helmKey(args, chartDir, valueFiles);
  const hit = key === undefined ? undefined : helmResults.get(key);
  if (hit) return { ...hit };
  const r = run([...args, ...valueFiles.flatMap((f) => ["-f", f])]);
  const res = { ok: r.code === 0, out: r.code === 0 ? r.stdout : r.stderr || r.stdout };
  // 실패는 담지 않는다. 오류 문구에 값 파일의 경로가 들어가, 내용이 같은 다른 파일의 이름으로 보고된다.
  if (key !== undefined && res.ok) helmResults.set(key, res);
  return { ...res };
}

// helm template 결과를 이 프로세스 안에서 다시 쓴다. 클러스터 하나의 값만 바꾼 렌더도 앱·데이터 차트를 모두 다시 렌더하기 때문이다.
// 열쇠에는 결과를 바꾸는 입력이 모두 든다: 인자, 차트 폴더의 모든 파일(경로와 내용), 값 파일의 내용과 순서. 경로만 넣으면 시험이 같은
// 자리에서 고친 차트나 값 파일이 고치기 전 결과를 받는다. 시험: checkHelmReuse.
// 읽지 못하는 것(없는 값 파일, 폴더를 가리키는 링크)이 있으면 undefined다. 그때는 다시 쓰지 않고 helm이 판단한다.
// 값 파일 경로에 쉼표·큰따옴표·CR·LF가 있어도 그렇다. helm은 -f의 값을 CSV로 나눠 읽어, 여기서 읽은 파일이 아닌 것을 열거나 거절한다.
const helmResults = new Map<string, { ok: boolean; out: string }>();
function helmKey(args: string[], chartDir: string, valueFiles: string[]): string | undefined {
  if (valueFiles.some((f) => /[,"\r\n]/.test(f))) return undefined;
  const h = new Bun.CryptoHasher("sha256");
  // 길이를 함께 넣는다. 이어 붙이기만 하면 경계가 다른 두 입력이 같은 열쇠가 된다.
  const add = (label: string, body: string | Uint8Array) => h.update(`${label}\0${body.length}\0`).update(body);
  try {
    add("args", JSON.stringify(args));
    const dir = resolve(ROOT, chartDir);
    for (const f of walkFiles(dir).sort()) add(`chart ${relative(dir, f)}`, readFileSync(f));
    for (const f of valueFiles) add("values", readFileSync(resolve(ROOT, f)));
  } catch {
    return undefined;
  }
  return h.digest("hex");
}

// helmKey의 시험. 결과를 바꾸는 입력을 하나씩 바꾸면 새로 렌더하고, 내용이 같으면 경로가 달라도 다시 쓴다.
export function checkHelmReuse(): Violation[] {
  const out: Violation[] = [];
  const chart = join(tempDir("helm-reuse"), "chart");
  const put = (f: string, text: string) => {
    mkdirSync(dirname(join(chart, f)), { recursive: true });
    writeFileSync(join(chart, f), text);
    return join(chart, f);
  };
  const vals = tempDir("helm-reuse-values");
  const val = (f: string, text: string) => {
    writeFileSync(join(vals, f), text);
    return join(vals, f);
  };
  put("Chart.yaml", "apiVersion: v2\nname: reuse\nversion: 0.0.1\n");
  put("values.yaml", "a: chart\nb: chart\n");
  put("files/x.txt", "file-1");
  put("templates/cm.yaml", 'kind: ConfigMap\ndata:\n  got: "{{ .Release.Name }}/{{ .Release.Namespace }}/{{ .Values.a }}/{{ .Values.b }}/{{ .Files.Get "files/x.txt" }}"\n');
  const [one, two] = [val("one.yaml", "a: one\n"), val("two.yaml", "a: two\n")];
  // [바꾼 것, 렌더 전에 할 일, 인자, 기대 값, 새로 렌더해야 하는지]
  const cases: [string, () => void, [string, string | undefined, string[]], string, boolean][] = [
    ["첫 렌더", () => {}, ["r", "ns", [one]], "r/ns/one/chart/file-1", true],
    ["같은 입력", () => {}, ["r", "ns", [one]], "r/ns/one/chart/file-1", false],
    ["내용이 같은 다른 값 파일", () => val("copy.yaml", "a: one\n"), ["r", "ns", [join(vals, "copy.yaml")]], "r/ns/one/chart/file-1", false],
    ["릴리스 이름", () => {}, ["r2", "ns", [one]], "r2/ns/one/chart/file-1", true],
    ["네임스페이스", () => {}, ["r", "ns2", [one]], "r/ns2/one/chart/file-1", true],
    ["값 파일 더하기", () => {}, ["r", "ns", [one, two]], "r/ns/two/chart/file-1", true],
    ["값 파일 순서", () => {}, ["r", "ns", [two, one]], "r/ns/one/chart/file-1", true],
    ["같은 경로의 값 파일 내용", () => val("one.yaml", "a: one\nb: one\n"), ["r", "ns", [one]], "r/ns/one/one/file-1", true],
    ["차트 기본값", () => put("values.yaml", "a: chart\nb: chart2\n"), ["r", "ns", [two]], "r/ns/two/chart2/file-1", true],
    ["차트의 다른 파일", () => put("files/x.txt", "file-2"), ["r", "ns", [two]], "r/ns/two/chart2/file-2", true],
    ["내용이 같은 파일의 이름", () => renameSync(join(chart, "files/x.txt"), join(chart, "files/y.txt")), ["r", "ns", [two]], "r/ns/two/chart2/", true],
    ["템플릿", () => put("templates/cm.yaml", 'kind: ConfigMap\ndata:\n  got: "changed"\n'), ["r", "ns", [two]], "changed", true],
  ];
  for (const [name, prepare, [release, ns, files], want, fresh] of cases) {
    prepare();
    const before = helmResults.size;
    const r = helmTemplate(release, chart, ns, files);
    const got = r.ok ? (parseAll(r.out)[0] as any)?.data?.got : r.out.trim();
    if (got !== want) out.push({ rule: "helm-reuse", where: name, message: `렌더가 ${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` });
    if (helmResults.size - before !== (fresh ? 1 : 0)) out.push({ rule: "helm-reuse", where: name, message: fresh ? "바뀐 입력을 새로 렌더하지 않았다" : "같은 입력을 다시 렌더했다" });
  }
  const missing = join(vals, "missing.yaml");
  if (helmTemplate("r", chart, "ns", [missing]).ok) out.push({ rule: "helm-reuse", where: "없는 값 파일", message: "helm이 거절하지 않았다" });
  writeFileSync(missing, "a: late\n");
  if (!helmTemplate("r", chart, "ns", [missing]).ok) out.push({ rule: "helm-reuse", where: "뒤에 생긴 값 파일", message: "앞의 실패를 다시 썼다" });
  // 이미 렌더한 값과 내용이 같아도 helm은 이 이름들을 열지 못한다. 다시 쓰면 통과로 보인다.
  const split = [",", '"', "\r", "\n"];
  for (const c of split) {
    if (helmTemplate("r", chart, "ns", [val(`split.yaml${c}`, readFileSync(two, "utf8"))]).ok) out.push({ rule: "helm-reuse", where: `값 파일 경로의 ${JSON.stringify(c)}`, message: "helm이 거절할 경로에 앞의 렌더를 다시 썼다" });
  }
  console.log(`helm 렌더 다시 쓰기 ${cases.length + 2 + split.length}건`);
  return out;
}

// kustomize가 주소를 받아 다른 매니페스트를 끌어오는 목록. bases는 옛 이름이지만 아직 resources처럼 읽는다.
const BASE_KEYS = ["resources", "bases", "components"];

// dir의 kustomization과, 위 목록의 항목 가운데 그 트리에 파일이 없는 것(원격 base). dir은 저장소 기준 경로거나 꺼낸 트리의 절대 경로다.
export function readKustomization(dir: string): { file: string; doc: Record<string, any>; remote: string[] } {
  const abs = resolve(ROOT, dir);
  const file = KUSTOMIZATION_FILES.find((f) => existsSync(join(abs, f)));
  if (!file) throw new Error(`${dir}에 kustomization이 없다`);
  const doc = Bun.YAML.parse(readFileSync(join(abs, file), "utf8")) as Record<string, any>;
  return { file, doc, remote: BASE_KEYS.flatMap((k) => doc[k] ?? []).filter((r: string) => !existsSync(join(abs, r))) };
}

// 원격 base는 저장소의 묶음(upstream.ts)에서 읽는다. kustomize에 주소를 넘기면 렌더마다 바깥에서 받고, 그 요청 하나가 실패하면
// 이 렌더를 함께 쓰는 단계가 모두 실패한다. 폴더의 파일을 임시 폴더에 옮기고 그 주소만 파일 이름으로 바꾼 kustomization으로 build한다.
export function kustomizeBuild(dir: string): { ok: boolean; out: string } {
  const { file, doc, remote } = readKustomization(dir);
  let target = dir;
  if (remote.length > 0) {
    // 클러스터의 Argo CD는 이 주소에서 다시 받는다. 내용이 바뀔 수 있는 주소면 묶음에 있어도 ci가 검사한 것과 다른 것이 적용될 수 있다.
    const unpinned = remote.filter((r) => !isPinnedBase(r));
    if (unpinned.length > 0) return { ok: false, out: `저장소에 없는 base가 커밋 SHA로 고정한 주소도 아니다: ${unpinned.join(", ")} (${UPSTREAM}<소유자>/<저장소>/<40자 커밋 SHA>/<경로>만 받는다)` };
    const files = upstreamFiles();
    const missing = remote.filter((r) => !Object.hasOwn(files, r.slice(UPSTREAM.length)));
    if (missing.length > 0) return { ok: false, out: `원격 base가 업스트림 묶음에 없다: ${missing.join(", ")} (${UPSTREAM_UPDATE}로 묶음에 더한다)` };
    target = tempDir("kustomize");
    for (const f of filesUnder(dir)) {
      const dst = join(target, relative(resolve(ROOT, dir), f));
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(f, dst);
    }
    const local = new Map(remote.map((r, i) => [r, `upstream-${i}.yaml`]));
    for (const [r, name] of local) writeFileSync(join(target, name), files[r.slice(UPSTREAM.length)]);
    writeFileSync(join(target, file), JSON.stringify({ ...doc, ...Object.fromEntries(BASE_KEYS.filter((k) => doc[k]).map((k) => [k, doc[k].map((r: string) => local.get(r) ?? r)])) }));
  }
  const r = run(["kustomize", "build", target]);
  return { ok: r.code === 0, out: r.code === 0 ? r.stdout : r.stderr || r.stdout };
}

function isKustomizeDir(dir: string): boolean {
  return KUSTOMIZATION_FILES.some((f) => existsSync(resolve(ROOT, dir, f)));
}

// 차트 트리 전체에서 Helm이 템플릿으로 읽는 파일: 루트와 의존 차트(charts/<dep>/...)의 templates/ 아래 전부.
// 묶음 의존 차트(charts/*.tgz)는 풀어서 같은 규칙으로 본다.
function templateFiles(dir: string, tmp: string): string[] {
  const abs = resolve(ROOT, dir);
  const files = filesUnder(dir);
  const out = files.filter((f) => /(^|\/)templates\//.test(relative(abs, f)));
  for (const tgz of files.filter((f) => /(^|\/)charts\/[^/]+\.tgz$/.test(relative(abs, f)))) {
    const dst = join(tmp, "deps", relative(ROOT, tgz).replaceAll("/", "_"));
    mkdirSync(dst, { recursive: true });
    const x = Bun.spawnSync(["tar", "-xzf", tgz, "-C", dst], { stderr: "pipe" });
    if (x.exitCode !== 0) throw new Error(`의존 차트를 풀지 못했다: ${relative(ROOT, tgz)}`);
    out.push(...templateFiles(dst, tmp));
  }
  return [...new Set(out)];
}

// dir 아래 파일의 절대 경로. 작업 트리(저장소 기준 경로)면 추적 파일만, 꺼낸 트리(절대 경로)면 전부다.
function filesUnder(dir: string): string[] {
  return dir.startsWith("/") ? walkFiles(dir) : gitFiles(`${dir}/`).map((f) => join(ROOT, f));
}

function walkFiles(d: string): string[] {
  const out: string[] = [];
  if (!existsSync(d)) return out;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

// 공유 차트를 태그 시점 내용으로 꺼낸다. 태그가 로컬에 없으면(얕은 checkout) origin에서 그 태그만 받는다.
// 차트 태그(<이름>-v<semver>)만 받는다. 브랜치 이름은 움직이므로 렌더 근거가 못 된다.
const revCache = new Map<string, string>();
export function pathAtRevision(tag: string, path: string, tmp: string): string {
  const key = `${tag}:${path}`;
  const hit = revCache.get(key);
  if (hit) return hit;
  if (!/^[a-z-]+-v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`차트 태그 형식이 아니다: ${tag}`);
  if (run(["git", "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]).code !== 0) {
    const f = gitFetch(ROOT, "--depth=1", "--no-tags", "origin", `refs/tags/${tag}:refs/tags/${tag}`);
    if (f.code !== 0) throw new Error(`태그 ${tag}가 없다: ${f.stderr.trim()}`);
  }
  const dst = join(tmp, "rev", tag);
  mkdirSync(dst, { recursive: true });
  // tar는 바이너리라 문자열로 받지 않는다.
  const archive = Bun.spawnSync(["git", "archive", "--format=tar", tag, path], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (archive.exitCode !== 0) throw new Error(`git archive ${tag} ${path} 실패: ${archive.stderr.toString()}`);
  const x = Bun.spawnSync(["tar", "-x", "-C", dst], { stdin: archive.stdout, stderr: "pipe" });
  if (x.exitCode !== 0) throw new Error(`tar 실패: ${x.stderr.toString()}`);
  const out = join(dst, path);
  // 태그 트리의 source override도 막는다. 태그는 main을 지난 커밋에 달지만, 그 커밋이 이 검사 전의 것일 수 있다.
  const override = (readdirSync(out, { recursive: true }) as string[]).filter((f) => ARGOCD_SOURCE_OVERRIDE.test(basename(f)));
  if (override.length > 0) throw new Error(`${tag}의 ${path}에 .argocd-source 파일이 있다: ${override.join(", ")}`);
  revCache.set(key, out);
  return out;
}

// dir이 절대 경로면 꺼낸 트리라 추적 파일을 따로 고르지 않는다(filesUnder와 같다).
function plainDir(dir: string): SourceRender {
  // Argo CD directory 소스의 기본값(recurse 없음)과 같이 바로 아래 .yaml·.yml·.json. JSON은 YAML로도 읽힌다.
  const files = dir.startsWith("/")
    ? readdirSync(dir).filter((f) => /\.(ya?ml|json)$/.test(f)).sort().map((f) => join(dir, f))
    : gitFiles(`${dir}/*.yaml`, `${dir}/*.yml`, `${dir}/*.json`).filter((f) => dirname(f) === dir);
  if (files.length === 0) return { ok: false, why: "empty", out: `${dir}에 매니페스트가 없다` };
  return { ok: true, out: files.map((f) => readFileSync(resolve(ROOT, f), "utf8")).join("\n---\n") };
}

// 로컬 차트가 Capabilities를 쓰면 그 이유. Argo CD는 대상 클러스터의 API 목록·버전을 Helm에 넘기고 CI는 그것을 재현하지 않으므로
// Capabilities 자체를 막는다. 별칭($c := .Capabilities)이나 index로 돌아가도 이름은 남으므로 토큰으로 찾는다. 의존 차트(charts/<dep>, charts/*.tgz)도 본다.
function capsError(chartDir: string, tmp: string): string | undefined {
  const caps = templateFiles(chartDir, tmp).filter((f) => /\bCapabilities\b/.test(readFileSync(f, "utf8")));
  if (caps.length === 0) return undefined;
  return `로컬 차트가 Capabilities를 쓴다(CI 렌더와 Argo CD 렌더가 달라진다): ${caps.map((f) => (f.startsWith(tmp) ? `(묶음 의존 차트) ${relative(join(tmp, "deps"), f)}` : relative(ROOT, f))).join(", ")}`;
}

// 렌더 실패의 종류. 중간 상태를 보는 검사(tools/ci/app-path.ts)가 이것으로 Argo CD의 다음 동작을 가른다.
//   absent: path가 없다. empty: 폴더는 있는데 바로 읽을 매니페스트가 없다. helm: 차트가 이 값의 렌더를 거절했다. other: 나머지.
export type SourceRender = { ok: true; out: string } | { ok: false; why: "absent" | "empty" | "helm" | "other"; out: string };

// Application의 자기 저장소 source 하나를 tree(저장소 뿌리)의 내용으로 렌더한다. tree가 ROOT가 아니면 추적 파일만 든 트리여야 한다.
// extra는 valueFiles 뒤, valuesObject 앞에 얹는 YAML이다(RenderOptions clusterText). valueFiles에는 Helm에 넘긴 저장소 값 파일을 더한다.
export function renderLocalSource(tree: string, app: any, cluster: string, src: any, tmp: string, o: { extra?: string; fill?: Record<string, unknown>; valueFiles?: string[] } = {}): SourceRender {
  const other = (out: string): SourceRender => ({ ok: false, why: "other", out });
  const name = app.metadata?.name;
  const path: string = src.path;
  const unknownKeys = Object.keys(src).filter((k) => !SOURCE_KEYS.has(k));
  if (unknownKeys.length > 0) return other(`render.ts가 재현하지 않는 source 필드: ${unknownKeys.join(", ")}. Argo CD와 같게 렌더하도록 이 파일을 넓힌다`);
  if (!path || !existsSync(join(tree, path))) return { ok: false, why: "absent", out: "source path가 저장소에 없다" };
  const ns = app.spec?.destination?.namespace;
  // main이 아닌 revision(공유 차트 태그, 정책이 그것만 허용)은 그 태그의 트리로 렌더한다. 작업 트리로 렌더하면
  // 태그 뒤에 바뀐 차트를 검사해 Argo CD가 실제로 쓰는 옛 차트를 놓친다.
  const tagged = src.targetRevision !== "main";
  let srcDir = tree === ROOT ? path : join(tree, path);
  if (tagged) {
    const rev = String(src.targetRevision);
    if (!rev.startsWith("refs/tags/")) return other(`main이 아닌 revision은 태그의 전체 ref(refs/tags/...)여야 한다: ${rev}`);
    try {
      srcDir = pathAtRevision(rev.slice("refs/tags/".length), path, tmp);
    } catch (e) {
      return other((e as Error).message);
    }
  }
  const isChart = existsSync(resolve(ROOT, srcDir, "Chart.yaml"));
  if (src.helm && !isChart) return other("helm 필드가 있는데 Chart.yaml이 없다");
  if (isChart) {
    const caps = capsError(srcDir, tmp);
    if (caps) return other(caps);
    const helm = src.helm ?? {};
    const unknown = Object.keys(helm).filter((k) => !HELM_KEYS.has(k));
    if (unknown.length > 0) return other(`render.ts가 재현하지 않는 helm 필드: ${unknown.join(", ")}`);
    const files: string[] = [];
    for (const f of helm.valueFiles ?? []) {
      if (String(f).startsWith("$")) return other(`ref 값 파일(${f})은 렌더하지 않는다. 같은 저장소의 다른 revision 참조는 Argo CD가 거부한다`);
      const file = join(srcDir, f);
      files.push(file);
      // 렌더가 실패해도 남긴다. 두 파서가 갈라진 값이 실패의 원인일 수 있다(단계 values yaml). 없는 파일은 렌더가 실패로 낸다.
      const abs = resolve(ROOT, file);
      if (existsSync(abs)) o.valueFiles?.push(relative(ROOT, abs));
    }
    if (o.extra !== undefined) {
      const efile = join(tmp, `${name}-${cluster}-extra.yaml`);
      writeFileSync(efile, o.extra);
      files.push(efile);
    }
    const valuesObject = filledValuesObject(srcDir, files, helm.valuesObject, o.fill);
    if (valuesObject) {
      const vfile = join(tmp, `${name}-${cluster}-values.json`);
      writeFileSync(vfile, JSON.stringify(valuesObject));
      files.push(vfile);
    }
    const release = helm.releaseName ?? name;
    const key = JSON.stringify(["helm", srcDir, ns, release, helm.valueFiles ?? [], valuesObject ?? null, o.extra ?? null]);
    const r = cache.get(key) ?? helmTemplate(release, srcDir, ns, files);
    cache.set(key, r);
    return r.ok ? { ok: true, out: r.out } : { ok: false, why: "helm", out: r.out.trim() };
  }
  if (tagged) return other("main이 아닌 revision은 공유 차트만 받는다");
  if (isKustomizeDir(srcDir)) {
    const key = JSON.stringify(["kustomize", srcDir]);
    const r = cache.get(key) ?? kustomizeBuild(srcDir);
    cache.set(key, r);
    return r.ok ? { ok: true, out: r.out } : other(r.out.trim());
  }
  return plainDir(srcDir);
}

// ApplicationSet 이름 → 그 모양이 render.ts의 전개와 같은지 보는 함수(true 또는 어긋난 이유).
// 같은 모양일 때만 아래 단계가 생성될 Application을 대신 렌더한 것이 된다. 복구 멈춤 값은 클러스터마다 달라 함께 받는다.
const APPSET_RENDERERS: Record<string, (set: any, restore: Restore, attach: Record<string, unknown>) => true | string> = {};
// 클러스터 값 파일의 tailnet 접두(cluster.tailscale.prefix). ApplicationSet이 앱 values에 넣는 값과 같다.
function clusterPrefixes(clusterFiles: string[]): [string, string][] {
  return clusterFiles.map((vf) => {
    const cluster = vf.replace(/^platform\/root\/values-/, "").replace(/\.yaml$/, "");
    const v = Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) as any;
    const prefix = v?.cluster?.tailscale?.prefix;
    if (typeof prefix !== "string") throw new Error(`${vf}에 cluster.tailscale.prefix가 없다`);
    return [cluster, prefix];
  });
}

// 복구 동안 이 클러스터에서만 바꿀 값(cluster.restore). 비어 있지 않으면 ApplicationSet apps·data의 templatePatch가
// files/restore-patch.tpl·external-secrets-patch.tpl로 바뀌어 그 앱의 values를 덮어쓴다(platform/appsets/*/templates/applicationset.yaml).
// externalSecretsOff: 복구 스위치 cluster.restore.externalSecrets가 bool false(platform/root/templates/_helpers.tpl과 같은 판정).
export type Restore = { suspendedApps: string[]; valkey: Record<string, string>; externalSecretsOff: boolean };
export function clusterRestore(vf: string, overlay?: RootOverlay): Restore {
  const r = (Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) as any)?.cluster?.restore ?? {};
  const o = overlay?.cluster?.restore ?? {};
  const es = "externalSecrets" in o ? o.externalSecrets : r.externalSecrets;
  // 모양이 틀린 값(목록·맵이 아님)은 ApplicationSet 차트 렌더가 실패로 막는다. 여기서는 빈 값으로 본다.
  // bool이 아닌 스위치 값은 root의 cluster-check.yaml이 렌더를 막는다.
  return {
    suspendedApps: Array.isArray(r.suspendedApps) ? r.suspendedApps.map(String) : [],
    valkey: r.valkey && typeof r.valkey === "object" && !Array.isArray(r.valkey) ? r.valkey : {},
    externalSecretsOff: es === false,
  };
}

// 끈 렌더(tools/ci/switch.ts). root 값 위에 얹는 값과, 로컬 차트 시험 values 위에 얹는 값이다.
// 덧씌우기가 있으면 3.(남은 kustomization) build는 건너뛴다. 배포되지 않는 디렉터리라 스위치와 상관없고, 켠 렌더가 이미 본다.
// components와 cluster.olive는 꺼 둔 구성 요소를 켠 렌더(tools/ci/olive.ts)가 쓴다.
export type RootOverlay = { cluster?: { restore?: Record<string, unknown>; olive?: Record<string, unknown>; frontRaw?: Record<string, unknown>; oliveO10m?: { enabled: boolean } }; components?: Record<string, { enabled: boolean }> };
// fill: source path → 최종 값이 비었을 때만 채울 값. 배포 전이라 비어 있는 필수 입력(digest 등)을 보충해 실제 Application 값으로
// 렌더한다(tools/ci/olive.ts RENDER_FILL). 최종 값은 Helm과 같은 순서(차트 values.yaml → valueFiles → valuesObject)로 합친 것이다.
// rootText: 시험용. root 파일 경로 → 저장소 파일 대신 읽을 내용(tools/ci/olive.ts renderSelfTests가 root 파일 자체의 목록을 넣는다).
// clusterOverlay: 시험용. 클러스터 이름 → 그 클러스터의 root에만 rootOverlay 위에 더 얹는 값(tools/ci/olive.ts 클러스터 배선 시험이
// 한 클러스터만 켠 렌더를 만든다). rootOverlay는 모든 root에 같은 값을 얹으므로 클러스터 값의 분리를 보이지 못한다.
// clusterBase: 시험용. rootOverlay와 clusterOverlay 사이에 얹는 클러스터별 값이다. clusterOverlay를 통째로 갈아 끼우는 시험에도 남는다(tools/ci/olive.ts readerOffBase).
// clusterText: 시험용. 클러스터 이름 → 그 root의 값 파일 바로 뒤에 글자 그대로 얹는 YAML. 덧씌우기는 JSON으로 넘어가 따옴표 없는 on처럼
// Helm과 CI 파서가 다르게 읽는 표기를 만들지 못한다. root 렌더에만 닿고, 값 파일을 따로 읽는 검사(clusterRestore 등)에는 닿지 않는다.
export type RenderOptions = { rootOverlay?: RootOverlay; clusterBase?: Record<string, RootOverlay>; clusterOverlay?: Record<string, RootOverlay>; chartOverlay?: Record<string, unknown>; fill?: Record<string, Record<string, unknown>>; rootText?: Record<string, string>; clusterText?: Record<string, string> };

// 그 클러스터의 root에 얹을 값. Helm 값 합치기처럼 맵은 깊게, 나머지는 뒤 값이 이긴다.
function rootOverlayFor(opts: RenderOptions, cluster: string): RootOverlay | undefined {
  const layers = [opts.clusterBase?.[cluster], opts.clusterOverlay?.[cluster]].filter((x) => x !== undefined);
  if (layers.length === 0) return opts.rootOverlay;
  return layers.reduce<Record<string, unknown>>((a, b) => mergeValues(a, structuredClone(b)), structuredClone(opts.rootOverlay ?? {})) as RootOverlay;
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
// Helm이 값의 두 층을 겹치는 규칙: 양쪽이 맵이면 깊게 합치고, 나머지는 뒤 값이 이긴다. 뒤 층의 null은 앞 층의 맵을 통째로 지운다.
export function mergeValues(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isMap(v) && isMap(out[k]) ? mergeValues(out[k] as Record<string, unknown>, v) : v;
  return out;
}
const isEmptyValue = (v: unknown) => v === undefined || v === null || v === "";
// layers: 차트 values.yaml과 valueFiles를 읽은 값(앞이 먼저). fill의 잎마다 layers와 valuesObject를 차례로 덮어 본 최종 값이 비었을 때만
// valuesObject에 그 잎을 쓴다. valuesObject의 명시적 빈 값("", null)도 비었다고 보고 덮는다. 아무것도 채우지 않으면 base를 그대로 돌려준다.
export function fillEmpty(layers: unknown[], base: Record<string, unknown> | undefined, fill: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!fill) return base;
  let out = base;
  const walk = (node: Record<string, unknown>, path: string[]) => {
    for (const [k, v] of Object.entries(node)) {
      const p = [...path, k];
      if (isMap(v)) {
        walk(v, p);
        continue;
      }
      const at = (o: unknown) => p.reduce<unknown>((x, key) => (isMap(x) ? x[key] : undefined), o);
      let final: unknown = undefined;
      for (const layer of [...layers, base]) {
        const x = at(layer);
        if (x !== undefined) final = x;
      }
      if (!isEmptyValue(final)) continue;
      out = structuredClone(out ?? {});
      let cur: Record<string, unknown> = out;
      for (const key of p.slice(0, -1)) {
        if (!isMap(cur[key])) cur[key] = {};
        cur = cur[key] as Record<string, unknown>;
      }
      cur[p[p.length - 1]] = structuredClone(v);
    }
  };
  walk(fill, []);
  return out;
}

// 값 파일 하나를 Helm 4.3.3과 같이 읽는다: 문서를 차례로 읽어 뒤 문서가 앞 문서를 깊게 덮는다(pkg/chart/v2/loader/load.go
// LoadValues·MergeMaps, pkg/cli/values/options.go). 한 번에 파싱하면 여러 문서가 배열로 와 fillEmpty가 안의 정상 값을 보지 못하고
// 시험값으로 덮는다.
export function loadValues(text: string): Record<string, unknown> {
  let out: Record<string, unknown> = {};
  for (const doc of parseAll(text)) if (isMap(doc)) out = mergeValues(out, doc);
  return out;
}

// 저장소 값 파일 하나를 loadValues로 읽은 값. 검사마다 같은 파일을 읽으므로 파싱을 다시 쓴다. 열쇠가 내용이라 파일이 바뀌면 다시 파싱한다.
// 돌려주는 값은 얼려 둔다. 고쳐 쓸 때는 structuredClone한다.
const parsedValues = new Map<string, Record<string, unknown>>();
export function readValues(path: string): Record<string, unknown> {
  const text = readText(path);
  const v = parsedValues.get(text) ?? deepFreeze(loadValues(text));
  parsedValues.set(text, v);
  return v;
}

// 로컬 차트 source의 최종 valuesObject. fill이 있으면 차트 values.yaml → valueFiles(files) → valuesObject 순서의 최종 값이 빈 잎만
// 채운다(fillEmpty). 없으면 valuesObject를 그대로 돌려준다.
export function filledValuesObject(srcDir: string, files: string[], valuesObject: Record<string, unknown> | undefined, fill: Record<string, unknown> | undefined) {
  if (!fill) return valuesObject;
  const readLayer = (f: string) => {
    const abs = f.startsWith("/") ? f : join(ROOT, f);
    return existsSync(abs) ? loadValues(readFileSync(abs, "utf8")) : undefined;
  };
  return fillEmpty([readLayer(join(srcDir, "values.yaml")), ...files.map(readLayer)], valuesObject, fill);
}
// 차트 schema가 덧씌우기의 키를 거부하는가. 복구 스위치가 없는 닫힌 schema(bot-slot은 ExternalSecret이 없다)는 root도 그 키를 넘기지 않으므로 덧씌우지 않는다.
function schemaRejects(dir: string, overlay: Record<string, unknown>): boolean {
  const path = join(ROOT, dir, "values.schema.json");
  if (!existsSync(path)) return false;
  const schema = JSON.parse(readFileSync(path, "utf8"));
  return schema.additionalProperties === false && Object.keys(overlay).some((k) => !(k in (schema.properties ?? {})));
}

// 복구 스위치를 끈 값. ApplicationSet이 생성 Application에 넣는 값과 같다(platform/appsets/*/files/external-secrets-patch.tpl).
export const EXTERNAL_SECRETS_OFF = { externalSecrets: { enabled: false } };
const ES_PATCH_LINE = '{{- $_ := set $v "externalSecrets" (dict "enabled" false) }}';

// 복구 스위치를 아는 첫 공유 차트 버전. 그 전 태그는 닫힌 schema가 externalSecrets를 거부하고 ExternalSecret도 그대로 낸다.
// 기존 앱은 옛 태그에 머물 수 있으므로(설계 C.4.5) 스위치를 실제로 끈 클러스터에서만 실패다. 일반 PR의 가상 끔 렌더에서는
// tools/ci/switch.ts가 이 rule을 정보 줄로 바꾼다.
export const ES_SWITCH_SINCE = { app: "1.2.0", data: "1.1.0" } as const;
export const ES_CHART_RULE = "external-secrets-chart";
function esSwitchUnsupported(kind: "app" | "data", app: string, version: unknown): string | undefined {
  const parse = (s: string) => (/^\d+\.\d+\.\d+$/.test(s) ? s.split(".").map(Number) : undefined);
  const have = parse(String(version));
  const since = parse(ES_SWITCH_SINCE[kind])!;
  // 형식이 틀린 chartVersion은 아래 태그 조회가 실패로 막는다.
  if (!have) return undefined;
  const i = have.findIndex((n, k) => n !== since[k]);
  if (i < 0 || have[i] > since[i]) return undefined;
  const file = kind === "app" ? `apps/${app}/values.yaml` : `data/${app}/values.yaml`;
  const chart = kind === "app" ? "앱 차트" : "데이터 차트";
  return `복구 스위치(cluster.restore.externalSecrets: false)는 ${chart} ${ES_SWITCH_SINCE[kind]}부터 지원한다(지금 chartVersion ${version}). 스위치를 끄기 전에 ${file}의 chartVersion을 올린다`;
}

// 앱 values.yaml(사람)과 image.yaml(배포 App)에 둘 수 없는 키(아래 5.와 음성 fixture tools/ci/fixtures/apps/가 함께 쓴다).
// ApplicationSet은 path·values를 생성기 변수로 덮고 tailnetPrefix는 클러스터 값으로 덮는다. 사람이 적은 같은 키는
// 조용히 사라지므로(예: probe 경로를 최상위 path로 적음) 지우지 않고 실패로 둔다. 두 파일의 키도 서로 겹치지 않는다.
// cacheServer는 차트 내부 값(공식 valkey 차트)이다. 앱 values가 덮으면 이미지·인증·크기를 바꿀 수 있다.
// global도 의존 차트로 내려간다(global.imageRegistry가 고정한 이미지 레지스트리를 덮는다).
// externalSecrets는 복구 스위치, attach는 붙이기 칸(D-227)이라 ApplicationSet만 넣는다. values.yaml은 운영·VM 공용이라
// 여기에 적으면 운영 앱도 꺼지거나 운영 파드에 붙는다.
export const APP_RESERVED_KEYS = ["path", "values", "tailnetPrefix", "cacheServer", "global", "externalSecrets", "attach"];
export const APP_IMAGE_KEYS = ["repository", "digest", "revision", "hold"];
// 올리브 실제 현관의 env 이름(봇 OLIVE_LINK*, 감독 OLIVE_LIVE_FRONTDOOR·OLIVE_FRONTDOOR_*·OLIVE_V2_SIGNING_KEY_FILE). 대소문자는 가리지 않는다.
// 앱 values.yaml은 운영·VM 공용이라 env·secrets에 이 이름을 두면 운영 파드에 닿는다. 봇의 링크 값은 실제 현관을 켠 클러스터에서만 붙이기 칸
// (olive-link-env)으로 들어간다(D-227). 차트 env는 envFrom보다 이겨서, 공용 env에 같은 이름을 두면 켠 클러스터에서도 붙인 값을 조용히 덮는다.
export const FRONT_DOOR_ENV_LIKE = /^(olive_link|olive_live_frontdoor$|olive_frontdoor_|olive_v2_signing_key_file$)/i;
export function appKeysError(human: Record<string, unknown>, image: Record<string, unknown>): string | undefined {
  const badHuman = Object.keys(human).filter((k) => APP_RESERVED_KEYS.includes(k) || APP_IMAGE_KEYS.includes(k));
  const badImage = Object.keys(image).filter((k) => !APP_IMAGE_KEYS.includes(k));
  if (badHuman.length > 0) return `values.yaml에 둘 수 없는 키: ${badHuman.join(", ")}(생성기 변수·클러스터 값·복구 스위치·붙이기·image.yaml 키)`;
  if (badImage.length > 0) return `image.yaml에는 ${APP_IMAGE_KEYS.join(", ")}만 둔다: ${badImage.join(", ")}`;
  const env = human.env && typeof human.env === "object" && !Array.isArray(human.env) ? Object.keys(human.env) : [];
  const secrets = Array.isArray(human.secrets) ? human.secrets.map(String) : [];
  const link = [...env, ...secrets].filter((k) => FRONT_DOOR_ENV_LIKE.test(k));
  if (link.length > 0) return `values.yaml의 env·secrets에 올리브 현관 키를 두지 않는다: ${link.join(", ")}(운영·VM 공용 값이라 두 클러스터의 파드에 모두 닿는다. 링크 값은 실제 현관을 켠 클러스터에서만 붙이기 칸으로 들어간다, D-227)`;
  return undefined;
}

// ApplicationSet apps의 templatePatch가 만드는 앱 values(아래 5.와 tools/ci/appset-patch.ts가 함께 쓴다).
// params는 values.yaml + image.yaml 키(생성기 변수 path·values 제외)다. tailnetPrefix는 클러스터 값이 이긴다.
// attach: 앱 이름 → 붙이기 칸 값(root가 appset-apps에 넘긴 valuesObject.attach, appsetAttach). 그 앱에만 들어간다.
export function appValues(app: string, params: Record<string, any>, prefix: string, restore: Restore, attach: Record<string, unknown> = {}): Record<string, any> {
  const values: Record<string, any> = { ...params, tailnetPrefix: prefix };
  if (restore.suspendedApps.includes(app)) values.suspended = true;
  if (restore.externalSecretsOff) Object.assign(values, structuredClone(EXTERNAL_SECRETS_OFF));
  if (attach[app] !== undefined) values.attach = structuredClone(attach[app]);
  return values;
}

// root가 ApplicationSet apps 차트에 넘긴 붙이기 칸(appset-apps Application의 valuesObject.attach). 실제 현관을 켠 클러스터에서만 있다
// (platform/root/templates/appset-apps.yaml). 클러스터 값 파일이 아니라 root 렌더에서 읽어 root의 판정을 그대로 따른다.
export function appsetAttach(docs: any[]): Record<string, unknown> {
  const app = docs.find((d) => d?.kind === "Application" && d?.metadata?.name === "appset-apps");
  const a = app?.spec?.source?.helm?.valuesObject?.attach;
  return a && typeof a === "object" && !Array.isArray(a) ? a : {};
}

// ApplicationSet data의 templatePatch가 만드는 데이터 values(아래 6.와 tools/ci/appset-patch.ts가 함께 쓴다).
// 복구 멈춤 맵에 있으면 사람 values의 valkey.running·restoreMode를 버리고 모드 값으로 다시 쓴다.
export function dataValues(app: string, human: Record<string, any>, bucket: string, restore: Restore): Record<string, any> {
  const values: Record<string, any> = { ...human, backup: { bucket } };
  const mode = restore.valkey[app];
  if (mode !== undefined) {
    const { running: _running, restoreMode: _restoreMode, ...rest } = (human.valkey ?? {}) as Record<string, any>;
    values.valkey = { ...rest, running: mode === "restoreMode", ...(mode === "restoreMode" ? { restoreMode: true } : {}) };
  }
  if (restore.externalSecretsOff) Object.assign(values, structuredClone(EXTERNAL_SECRETS_OFF));
  return values;
}

// ApplicationSet 템플릿이 정하는 Application의 이름과 기본 네임스페이스. 아래 두 생성기 검사와 클러스터 대조(tools/olive-map/compare.ts)가 함께 쓴다.
const APP_VAR = "{{ .values.app }}";
const APPSET_TARGETS = {
  app: { name: APP_VAR, namespace: `app-${APP_VAR}` },
  data: { name: `${APP_VAR}-data`, namespace: `app-${APP_VAR}` },
} as const;
export function appsetNamespace(kind: keyof typeof APPSET_TARGETS, application: string): string {
  const { name, namespace } = APPSET_TARGETS[kind];
  const [head, tail] = name.split(APP_VAR);
  return namespace.replace(APP_VAR, () => application.slice(head.length, application.length - tail.length));
}

// root가 읽는 값 파일은 그 클러스터의 것 하나다. renderAll은 선언 파일을, 클러스터 대조(tools/olive-map/compare.ts)는 클러스터의 root를 이것으로 본다.
export const rootHelmOk = (cluster: string, helm: any): boolean => JSON.stringify(helm?.valueFiles) === JSON.stringify([`values-${cluster}.yaml`]) && !helm?.valuesObject;

// ApplicationSet apps(platform/appsets/apps/files/applicationset.yaml). 아래 5.가 그 Application을 대신 렌더하므로
// 생성기·템플릿·값 합치기가 그 전개와 같은지 본다. 하나를 바꾸면 이 함수와 5.를 함께 바꾼다.
APPSET_RENDERERS.apps = (set, restore, attach) => {
  const gens: any[] = set.spec?.generators?.[0]?.merge?.generators ?? [];
  const files = gens.map((g) => (g.git?.files ?? []).map((f: any) => f.path).join(",")).join("|");
  if (set.spec?.generators?.length !== 1 || files !== "apps/*/values.yaml|apps/*/image.yaml") {
    return "생성기가 apps/*/values.yaml과 apps/*/image.yaml의 merge 하나가 아니다";
  }
  if (gens.some((g) => g.git?.values?.app !== "{{ .path.basename }}") || JSON.stringify(set.spec.generators[0].merge.mergeKeys) !== '["values"]') {
    return "merge 짝 키가 values.app(디렉터리 이름)이 아니다";
  }
  const t = set.spec?.template ?? {};
  const src = t.spec?.source ?? {};
  if (
    t.metadata?.name !== APPSET_TARGETS.app.name ||
    t.spec?.destination?.namespace !== APPSET_TARGETS.app.namespace ||
    src.path !== "platform/charts/app" ||
    src.targetRevision !== "refs/tags/app-chart-v{{ .chartVersion }}" ||
    t.spec?.sources !== undefined
  ) {
    return "템플릿 이름·ns·source가 render.ts의 앱 렌더(app-<앱>, platform/charts/app@refs/tags/app-chart-v<chartVersion>)와 다르다";
  }
  const patch = String(set.spec?.templatePatch ?? "");
  // 복구 스위치 주입은 끈 클러스터에만 있어야 한다. 켠 클러스터에 있으면 아래 5.가 재현하지 않는 값이 앱에 들어간다.
  if (patch.includes(ES_PATCH_LINE) !== restore.externalSecretsOff) return "templatePatch의 복구 스위치 주입(externalSecrets)이 클러스터 값과 다르다";
  // 붙이기 칸 주입은 root가 넘긴 앱에만 있어야 한다(값 자체는 tools/ci/appset-patch.ts가 실행해 아래 5.의 재현과 견준다).
  const attachApps = [...patch.matchAll(/\{\{- if eq \.values\.app ("[^"]*") \}\}\n\s*attach:/g)].map((m) => JSON.parse(m[1]) as string).sort();
  if (JSON.stringify(attachApps) !== JSON.stringify(Object.keys(attach).sort())) return `templatePatch의 붙이기 주입 앱(${JSON.stringify(attachApps)})이 root가 넘긴 attach(${JSON.stringify(Object.keys(attach).sort())})와 다르다`;
  if (restore.suspendedApps.length === 0 && !restore.externalSecretsOff) {
    if (!patch.includes('omit . "path" "values" "tailnetPrefix" | toYaml')) return "templatePatch의 값 합치기가 render.ts와 다르다";
    return true;
  }
  const want = ['{{- $v := omit . "path" "values" "tailnetPrefix" }}', "{{- $v | toYaml | nindent 8 }}"];
  // 복구 멈춤: 목록의 앱에만 suspended: true(아래 5.와 같은 전개).
  if (restore.suspendedApps.length > 0) {
    const list = restore.suspendedApps.map((a) => JSON.stringify(a)).join(" ");
    want.push(`{{- if has .values.app (list ${list}) }}`, '{{- $_ := set $v "suspended" true }}');
  }
  if (want.some((w) => !patch.includes(w))) return "templatePatch의 복구 주입(suspendedApps·externalSecrets)이 render.ts의 전개와 다르다";
  return true;
};

// ApplicationSet data(platform/appsets/data/files/applicationset.yaml). 아래 6.이 그 Application을 대신 렌더한다.
APPSET_RENDERERS.data = (set, restore, _attach) => {
  const gens: any[] = set.spec?.generators ?? [];
  const files = (gens[0]?.git?.files ?? []).map((f: any) => f.path).join(",");
  if (gens.length !== 1 || files !== "data/*/values.yaml" || gens[0].git?.values?.app !== "{{ .path.basename }}") {
    return "생성기가 data/*/values.yaml git 생성기 하나(values.app = 디렉터리 이름)가 아니다";
  }
  const t = set.spec?.template ?? {};
  const src = t.spec?.source ?? {};
  if (
    t.metadata?.name !== APPSET_TARGETS.data.name ||
    t.spec?.destination?.namespace !== APPSET_TARGETS.data.namespace ||
    src.path !== "platform/charts/app-data" ||
    src.targetRevision !== "refs/tags/data-chart-v{{ .chartVersion }}" ||
    JSON.stringify(src.helm) !== '{"releaseName":"{{ .values.app }}"}' ||
    t.spec?.sources !== undefined
  ) {
    return "템플릿 이름·ns·source가 render.ts의 데이터 렌더(<앱>-data, 릴리스 <앱>, platform/charts/app-data@refs/tags/data-chart-v<chartVersion>)와 다르다";
  }
  const patch = String(set.spec?.templatePatch ?? "");
  if (patch.includes(ES_PATCH_LINE) !== restore.externalSecretsOff) return "templatePatch의 복구 스위치 주입(externalSecrets)이 클러스터 값과 다르다";
  const apps = Object.keys(restore.valkey).sort();
  if (apps.length === 0 && !restore.externalSecretsOff) {
    if (!patch.includes('omit . "path" "values" "backup" | toYaml')) return "templatePatch의 값 합치기가 render.ts와 다르다";
    return true;
  }
  const want = ['{{- $v := omit . "path" "values" "backup" }}', "{{- $v | toYaml | nindent 8 }}"];
  // 복구 멈춤: 맵의 앱에만 valkey.running·restoreMode를 모드 값으로 다시 쓴다(아래 6.과 같은 전개).
  if (apps.length > 0) {
    const pairs = apps.map((a) => `${JSON.stringify(a)} ${JSON.stringify(String(restore.valkey[a]))}`).join(" ");
    want.push(
      `{{- $mode := get (dict ${pairs}) .values.app }}`,
      '{{- $vk := omit (get $v "valkey" | default dict) "running" "restoreMode" }}',
      '{{- $_ := set $vk "running" (eq $mode "restoreMode") }}',
      '{{- $_ := set $vk "restoreMode" true }}',
      '{{- $_ := set $v "valkey" $vk }}',
    );
  }
  if (want.some((w) => !patch.includes(w))) return "templatePatch의 복구 주입(valkeyRestore·externalSecrets)이 render.ts의 전개와 다르다";
  return true;
};

// 클러스터 값 파일의 백업 버킷(cluster.backup.bucket). ApplicationSet data가 데이터 values에 넣는 값과 같다.
function clusterBuckets(clusterFiles: string[]): [string, string | undefined][] {
  return clusterFiles.map((vf) => {
    const cluster = vf.replace(/^platform\/root\/values-/, "").replace(/\.yaml$/, "");
    const v = Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) as any;
    const bucket = v?.cluster?.backup?.bucket;
    return [cluster, typeof bucket === "string" ? bucket : undefined];
  });
}

// 목록 문서(items가 배열인 것: v1 List와 *List) 안의 Application·ApplicationSet. Argo CD는 목록을 펴서 항목마다 적용하지만
// (v3.6.6 reposerver/repository/repository.go) renderAll은 최상위 문서에서만 자식 Application을 찾아 렌더한다. 펴서 따라가면
// 같은 렌더를 두 길로 재현해야 하므로, 목록 안에 두는 것을 실패로 둔다. 지금 저장소에는 없다.
export function listedArgoApps(obj: any): string[] {
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.items)) return [];
  return obj.items.flatMap((it: any) => [
    ...(it?.kind === "Application" || it?.kind === "ApplicationSet" ? [`${it.kind}/${it.metadata?.name}`] : []),
    ...listedArgoApps(it),
  ]);
}

// 목록 문서(최상위 items가 배열)는 자식이 apiVersion·kind를 다 적은 한 겹만 받는다. 그 밖의 모양은 도구마다 다르게 편다.
// 고정한 k3s(호스트 매니페스트)는 타입을 생략한 자식에 목록 kind에서 복원한 타입을 채워 적용하고, Argo CD v3.6.6은 한 겹만 펴서
// 안쪽 목록을 객체 하나로 다루며, kubeconform은 직계 항목만 본다. 검사(policy.ts expand)가 그 전개를 흉내 내면 한 도구와 어긋날 때마다
// 리소스가 검사에서 빠지거나 배포되지 않는 손자를 배포된 것으로 센다. 그래서 검사가 정확히 다루는 모양 밖은 거절한다. 지금 저장소에는 없다.
export function listShapeErrors(obj: any): string[] {
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.items)) return [];
  const typed = (v: unknown) => typeof v === "string" && v !== "";
  return obj.items.flatMap((it: any, i: number) => {
    const at = `목록 ${obj.kind ?? "(kind 없음)"}의 items[${i}]`;
    const out: string[] = [];
    if (!it || typeof it !== "object" || !typed(it.apiVersion) || !typed(it.kind)) out.push(`${at}에 apiVersion·kind가 없다. 목록의 자식은 타입을 다 적는다(생략한 타입은 도구마다 다르게 복원된다)`);
    if (Array.isArray(it?.items)) out.push(`${at}(${it.kind ?? "kind 없음"})가 다시 목록이다. 목록 안의 목록은 받지 않는다(Argo CD는 한 겹만 편다)`);
    return out;
  });
}

// 렌더 결과 텍스트 하나를 문서로 나눈다. renderAll의 모든 렌더(root 파일 자체, Application source, 차트 시험 values, 남은
// kustomization, apps·data 전개)가 이 함수를 지난다. 목록 안 Application과 목록 모양의 거절을 여기 두는 이유: root 파일처럼 visit을
// 거치지 않는 입력도 운영자가 그대로 적용한다(bootstrap). visit에만 두면 그 입력의 목록 속 자식이 검사 없이 지나간다.
export function parseRendered(origin: string, text: string, ns?: string): { docs: Doc[]; violations: Violation[] } {
  const docs: Doc[] = [];
  const violations: Violation[] = [];
  try {
    for (const obj of parseAll(text)) {
      // 최상위 목록: '---' 없이 '...'(문서 끝)으로만 이은 문서를 Bun은 목록으로 돌려주는데, Argo CD는 '---'로만 나눈 조각의
      // 첫 문서만 적용한다. 건너뛰면 적용되는 문서가 검사 없이 지나간다. 진짜 최상위 목록도 Argo CD가 적용하지 않으니 함께 거절한다.
      if (Array.isArray(obj)) {
        violations.push({ rule: "render", where: origin, message: "최상위가 목록인 YAML 문서다. 문서 사이는 '...'가 아니라 '---'로 나눈다(Argo CD는 '---'로 나눈 조각의 첫 문서만 적용한다)" });
        continue;
      }
      if (typeof obj !== "object") continue;
      docs.push({ origin, obj, ns });
      const nested = listedArgoApps(obj);
      if (nested.length > 0) violations.push({ rule: "render", where: origin, message: `목록(items) 안의 ${nested.join(", ")}는 render.ts가 따라가지 않는다. 최상위 문서로 둔다` });
      for (const m of listShapeErrors(obj)) violations.push({ rule: "render", where: origin, message: m });
    }
  } catch (e) {
    violations.push({ rule: "render", where: origin, message: `YAML 파싱 실패: ${(e as Error).message}` });
  }
  return { docs, violations };
}

// 렌더 결과 캐시. 같은 차트·값이면 결과가 같으므로 켠 렌더와 끈 렌더(tools/ci/switch.ts)가 함께 쓴다.
// 기본 렌더 결과도 한 번만 만든다.
const cache = new Map<string, { ok: boolean; out: string }>();
let defaultResult: RenderResult | undefined;

export function renderAll(opts: RenderOptions = {}): RenderResult {
  const plain = !opts.rootOverlay && !opts.clusterBase && !opts.clusterOverlay && !opts.chartOverlay && !opts.fill && !opts.rootText && !opts.clusterText;
  if (plain && defaultResult) return defaultResult;
  const res: RenderResult = { targets: [], docs: [], violations: [], skipped: [], valueFiles: [] };
  const tmp = tempDir("render");
  const covered = new Set<string>();

  const add = (origin: string, text: string, ns?: string) => {
    res.targets.push({ origin, text });
    const p = parseRendered(origin, text, ns);
    res.docs.push(...p.docs);
    res.violations.push(...p.violations);
  };
  const fail = (origin: string, message: string) => res.violations.push({ rule: "render", where: origin, message });

  // Application 하나의 자기 저장소 source를 렌더한다. 렌더한 텍스트를 돌려준다(실패·외부 source면 undefined).
  const renderSource = (app: any, cluster: string, src: any, extra?: string): string | undefined => {
    const name = app.metadata?.name;
    if (!sameRepo(src.repoURL)) {
      // 외부 Helm 차트만 렌더하지 않는다(revision은 정책이 정확한 semver로 묶는다). 외부 git source는 렌더하지 않으면
      // 그 매니페스트가 검사 없이 배포되므로 받지 않는다. 필요해지면 이 파일이 그 SHA를 받아 렌더하도록 넓힌다.
      if (!src.chart) {
        fail(`${name}[${cluster}]`, `외부 git source(${src.repoURL})는 렌더 검사를 못 해 받지 않는다`);
        return undefined;
      }
      res.skipped.push(`${name}[${cluster}]: ${src.repoURL} ${src.chart}@${src.targetRevision ?? ""}`);
      return undefined;
    }
    if (src.ref && !src.path) return undefined; // 값 파일 참조용 source는 렌더 대상이 아니다
    const path: string = src.path;
    const where = `${name}[${cluster}]:${path}`;
    const r = renderLocalSource(ROOT, app, cluster, src, tmp, { extra, fill: opts.fill?.[path], valueFiles: res.valueFiles });
    if (r.ok || r.why !== "absent") covered.add(path);
    if (!r.ok) {
      fail(where, r.out);
      return undefined;
    }
    add(where, r.out, app.spec?.destination?.namespace);
    return r.out;
  };

  // 1. root, 클러스터마다(root-<클러스터>.yaml의 선언대로)
  const rootFiles = gitFiles("platform/root/root-*.yaml");
  const valueFiles = new Set(gitFiles("platform/root/values-*.yaml"));
  // 클러스터 → root가 ApplicationSet apps에 넘긴 붙이기 칸(appsetAttach). 아래 5.가 앱 values에 넣는다.
  const attachOf = new Map<string, Record<string, unknown>>();
  if (rootFiles.length === 0) fail("platform/root", "root Application 파일(root-<클러스터>.yaml)이 0개다");
  const clusterFiles: string[] = [];
  for (const rf of rootFiles) {
    const text = opts.rootText?.[rf] ?? readFileSync(join(ROOT, rf), "utf8");
    // root 파일 자체도 검사 대상이다(revision, kubeconform). templates/ 밖이라 root가 렌더하지 않는다.
    add(rf, text);
    const roots = parseAll(text).filter((d) => d?.kind === "Application");
    const cluster = rf.replace(/^platform\/root\/root-/, "").replace(/\.yaml$/, "");
    if (roots.length !== 1 || roots[0].metadata?.name !== `root-${cluster}`) {
      fail(rf, `Application root-${cluster} 하나만 둔다`);
      continue;
    }
    // spec.sources가 있으면 Argo CD는 단수 source를 무시한다. root는 source 하나로만 둔다.
    if (roots[0].spec?.sources !== undefined) {
      fail(rf, `root-${cluster}에 spec.sources를 두지 않는다(있으면 Argo CD가 spec.source를 무시한다)`);
      continue;
    }
    const src = roots[0].spec?.source ?? {};
    const want = `values-${cluster}.yaml`;
    if (src.path !== "platform/root" || !rootHelmOk(cluster, src.helm)) {
      fail(rf, `root-${cluster}는 platform/root를 helm.valueFiles [${want}] 하나로만 렌더한다`);
      continue;
    }
    valueFiles.delete(`platform/root/${want}`);
    clusterFiles.push(`platform/root/${want}`);
    // 덧씌우기는 valuesObject로 넘긴다. Argo CD와 같이 valueFiles 위에 합쳐진다(renderSource). root 파일 검사는 위에서 끝났다.
    const overlay = rootOverlayFor(opts, cluster);
    const out = renderSource(roots[0], cluster, overlay ? { ...src, helm: { ...src.helm, valuesObject: overlay } } : src, opts.clusterText?.[cluster]);
    if (out === undefined) continue;
    const attach = appsetAttach(parseAll(out));
    attachOf.set(cluster, attach);
    // 2. root가 만든 Application의 자기 저장소 source. 렌더 결과에 다시 Application이 있으면(app-of-apps) 그것도 따라간다.
    // 목록 안 Application·ApplicationSet은 add(parseRendered)가 거절한다. 여기서는 최상위 문서만 따라간다.
    const visit = (text: string, depth: number) => {
      // ApplicationSet이 만드는 Application도 검사해야 한다. 어느 단계에서 나오든 여기서 전개하는 것만 받는다(아래 5.).
      for (const set of parseAll(text).filter((d) => d?.kind === "ApplicationSet")) {
        const ok = APPSET_RENDERERS[set.metadata?.name]?.(set, clusterRestore(`platform/root/values-${cluster}.yaml`, overlay), attach);
        if (ok !== true) fail(`${set.metadata?.name}[${cluster}]`, `ApplicationSet ${set.metadata?.name}: ${ok ?? "render.ts가 전개하지 않는 ApplicationSet이다"}`);
      }
      for (const app of parseAll(text).filter((d) => d?.kind === "Application")) {
        if (depth > 3) {
          fail(`${app.metadata?.name}[${cluster}]`, "Application 중첩이 너무 깊다(3단계까지)");
          continue;
        }
        const sources = effectiveSources(app.spec);
        for (const s2 of sources) {
          const t2 = renderSource(app, cluster, s2);
          if (t2 === undefined) continue;
          visit(t2, depth + 1);
        }
      }
    };
    visit(out, 1);
  }
  for (const vf of valueFiles) fail(vf, "이 값 파일을 읽는 root-<클러스터>.yaml이 없다");
  // 복구 멈춤 값의 이름이 등록된 앱인지. ApplicationSet은 없는 이름을 조용히 지나가 그 앱이 멈추지 않는다(빈 DB로 뜬다).
  const appDirs = new Set(gitFiles("apps/*/values.yaml").map((f) => basename(dirname(f))));
  const dataDirs = new Set(gitFiles("data/*/values.yaml").map((f) => basename(dirname(f))));
  for (const vf of clusterFiles) {
    const r = clusterRestore(vf);
    for (const a of r.suspendedApps.filter((a) => !appDirs.has(a))) fail(vf, `cluster.restore.suspendedApps의 ${a}: apps/${a}/values.yaml이 없다`);
    for (const a of Object.keys(r.valkey).filter((a) => !dataDirs.has(a))) fail(vf, `cluster.restore.valkey의 ${a}: data/${a}/values.yaml이 없다`);
  }
  // 봇 자리의 Kubernetes API egress 주소(설계 C.8). 노드 IP는 host/clusters/<클러스터>.env와 root 값 두 곳에 있어
  // 한쪽만 바꾸면 봇의 API 연결이 조용히 끊긴다. 단일 노드라 [NODE_IP/32]와 같아야 한다. 다중 노드가 되면 이 대조를 바꾼다.
  for (const vf of clusterFiles) {
    const cluster = vf.replace(/^platform\/root\/values-/, "").replace(/\.yaml$/, "");
    const env = `host/clusters/${cluster}.env`;
    const nodeIp = existsSync(join(ROOT, env)) ? readFileSync(join(ROOT, env), "utf8").match(/^NODE_IP=["']?([0-9.]+)["']?\s*$/m)?.[1] : undefined;
    const got = (Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) as any)?.cluster?.kubernetesApi?.endpointCIDRs;
    if (!nodeIp) fail(vf, `${env}에서 NODE_IP를 읽지 못했다(cluster.kubernetesApi.endpointCIDRs 대조 기준)`);
    else if (JSON.stringify(got) !== JSON.stringify([`${nodeIp}/32`])) {
      fail(vf, `cluster.kubernetesApi.endpointCIDRs는 [${nodeIp}/32](${env}의 NODE_IP)이다. 지금 ${JSON.stringify(got)}`);
    }
    // 원장·작업 레인 PV의 nodeAffinity 노드. 노드 이름이 다르면 PV에 묶인 파드가 어느 노드에도 뜨지 못한다. 값이 없으면 PV가 없다.
    const clusterValues = (Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) as any)?.cluster;
    for (const key of ["deletionLedger", "taskStateVolume", "frontRaw"]) {
      const pvNode = clusterValues?.[key]?.nodeName;
      if (pvNode === undefined) continue;
      const nodeName = existsSync(join(ROOT, env)) ? readFileSync(join(ROOT, env), "utf8").match(/^NODE_NAME=["']?([a-z0-9-]+)["']?\s*$/m)?.[1] : undefined;
      if (pvNode !== nodeName) fail(vf, `cluster.${key}.nodeName은 ${env}의 NODE_NAME(${nodeName ?? "못 읽음"})이다. 지금 ${JSON.stringify(pvNode)}`);
    }
    // 원장 PV 경로는 그 클러스터 호스트가 install.sh --bulk-ssd로 마운트하는 BULK_MOUNT 아래 원장 디렉터리(host/lib.sh LEDGER_DIR_REL)다.
    // BULK_MOUNT가 비면 설치기가 디스크 단계를 건너뛰어 그 경로가 없고, 다르면 PV가 마운트 안 된 루트 디스크 쪽 경로를 가리킨다.
    const ledger = clusterValues?.deletionLedger;
    if (ledger?.nodeName !== undefined || ledger?.path !== undefined) {
      const bulkMount = existsSync(join(ROOT, env)) ? readFileSync(join(ROOT, env), "utf8").match(/^BULK_MOUNT=["']?([^"'\s]*)["']?\s*$/m)?.[1] : undefined;
      const ledgerRel = readFileSync(join(ROOT, "host/lib.sh"), "utf8").match(/^\s*LEDGER_DIR_REL=([A-Za-z0-9/_-]+)\s*$/m)?.[1];
      if (!bulkMount) fail(vf, `cluster.deletionLedger가 있는데 ${env}의 BULK_MOUNT가 비었거나 읽지 못했다. 원장 디스크가 마운트되지 않는다`);
      else if (!ledgerRel) fail(vf, "host/lib.sh에서 LEDGER_DIR_REL을 읽지 못했다(cluster.deletionLedger.path 대조 기준)");
      else if (ledger.path !== `${bulkMount}/${ledgerRel}`) {
        fail(vf, `cluster.deletionLedger.path는 ${bulkMount}/${ledgerRel}(${env}의 BULK_MOUNT + host/lib.sh LEDGER_DIR_REL)이다. 지금 ${JSON.stringify(ledger.path)}`);
      }
    }
    // 현관 원문 PV 경로(D-234). 주 폴더는 그 클러스터 호스트의 FRONT_RAW_HOST_DIR(루트 디스크), 사본은 BULK_MOUNT 아래 host/lib.sh FRONT_RAW_COPY_REL(SSD)이고
    // install.sh --front-raw가 둘을 만든다. 값과 호스트 키는 함께 채우거나 함께 비운다. 값만 있으면 설치기가 건너뛰어 PV가 없는 폴더를 가리켜
    // 현관을 켠 날 봇 파드가 마운트에서 멈추고, 호스트 키만 있으면 아무도 정리하지 않는 원문 폴더가 생긴다.
    const raw = clusterValues?.frontRaw ?? {};
    const envText = existsSync(join(ROOT, env)) ? readFileSync(join(ROOT, env), "utf8") : "";
    const rawHost = envText.match(/^FRONT_RAW_HOST_DIR=["']?([^"'\s]*)["']?\s*$/m)?.[1];
    if (clusterValues?.frontRaw === undefined) fail(vf, "cluster.frontRaw가 없다. 끈 클러스터도 빈 값({})으로 둔다(두 값 파일의 키 모양이 같다)");
    if (rawHost === undefined) fail(vf, `${env}에 FRONT_RAW_HOST_DIR 줄이 없다. 끈 클러스터도 빈 값으로 둔다(두 env 파일의 키가 같다)`);
    else if (Object.keys(raw).length === 0) {
      if (rawHost !== "") fail(vf, `cluster.frontRaw가 비었는데 ${env}의 FRONT_RAW_HOST_DIR가 ${rawHost}다. 둘을 함께 채우거나 함께 비운다`);
    } else {
      const bulkMount = envText.match(/^BULK_MOUNT=["']?([^"'\s]*)["']?\s*$/m)?.[1];
      const copyRel = readFileSync(join(ROOT, "host/lib.sh"), "utf8").match(/^\s*FRONT_RAW_COPY_REL=([A-Za-z0-9/_-]+)\s*$/m)?.[1];
      if (raw.primaryPath !== rawHost) fail(vf, `cluster.frontRaw.primaryPath는 ${env}의 FRONT_RAW_HOST_DIR(${rawHost || "빈 값"})이다. 지금 ${JSON.stringify(raw.primaryPath)}`);
      if (!bulkMount) fail(vf, `cluster.frontRaw가 있는데 ${env}의 BULK_MOUNT가 비었거나 읽지 못했다. 원문 사본 디스크가 마운트되지 않는다`);
      else if (!copyRel) fail(vf, "host/lib.sh에서 FRONT_RAW_COPY_REL을 읽지 못했다(cluster.frontRaw.copyPath 대조 기준)");
      else if (raw.copyPath !== `${bulkMount}/${copyRel}`) {
        fail(vf, `cluster.frontRaw.copyPath는 ${bulkMount}/${copyRel}(${env}의 BULK_MOUNT + host/lib.sh FRONT_RAW_COPY_REL)이다. 지금 ${JSON.stringify(raw.copyPath)}`);
      }
    }
  }

  // 3. 나머지 kustomization(덧씌운 렌더는 건너뛴다, RenderOptions)
  for (const f of plain ? gitFiles(...KUSTOMIZATION_FILES.map((n) => `:(glob)platform/**/${n}`)) : []) {
    const dir = dirname(f);
    if (covered.has(dir)) continue;
    covered.add(dir);
    const r = kustomizeBuild(dir);
    if (!r.ok) fail(`kustomize:${dir}`, r.out.trim());
    else add(`kustomize:${dir}`, r.out);
  }

  // 4. 로컬 차트의 시험 values(<차트>/ci/*.yaml). 공유 차트(platform/charts/*)는 늘 하나 이상 있어야 한다.
  //    root가 아직 렌더하지 않는 로컬 차트(꺼진 구성 요소)도 시험 values가 있어야 한다. 켜기 전에 틀린 템플릿이 들어오지 않게.
  for (const c of gitFiles(":(glob)platform/**/Chart.yaml")) {
    const dir = dirname(c);
    if (dir === "platform/root") continue;
    // 다른 차트의 의존 차트(<차트>/charts/<dep>)는 부모 차트 렌더에 들어간다. 따로 시험 values를 요구하지 않는다.
    if (dirname(dir).endsWith("/charts") && existsSync(join(ROOT, dirname(dirname(dir)), "Chart.yaml"))) continue;
    const ciFiles = gitFiles(`${dir}/ci/*.yaml`);
    if (ciFiles.length === 0) {
      // 덧씌운 렌더에서는 끄는 Application(Store 등)의 차트가 렌더되지 않는다. 이 검사는 켠 렌더가 한다.
      if (plain && (dir.startsWith("platform/charts/") || !covered.has(dir))) fail(dir, "차트 시험 values(ci/*.yaml)가 없다(공유 차트이거나 root가 아직 렌더하지 않는 차트)");
      continue;
    }
    const chart = relative(dirname(dir), dir);
    const caps = capsError(dir, tmp);
    if (caps) {
      fail(`chart:${relative("platform", dir)}`, caps);
      continue;
    }
    for (const f of ciFiles) {
      const origin = `chart:${relative("platform", dir)}/${relative(dir, f)}`;
      const files = [f];
      if (opts.chartOverlay && !schemaRejects(dir, opts.chartOverlay)) {
        const vfile = join(tmp, `chart-overlay-${relative("platform", dir).replaceAll("/", "_")}.json`);
        writeFileSync(vfile, JSON.stringify(opts.chartOverlay));
        files.push(vfile);
      }
      const key = JSON.stringify(["chart-ci", dir, f, opts.chartOverlay ?? null]);
      const r = cache.get(key) ?? helmTemplate(chart, dir, `app-${chart}`, files);
      cache.set(key, r);
      if (!r.ok) fail(origin, r.out.trim());
      else add(origin, r.out);
    }
  }

  // 5. 등록된 앱(apps/<앱>/values.yaml). ApplicationSet apps(platform/appsets/apps/files/applicationset.yaml)와
  //    같게 values.yaml + image.yaml + 클러스터 tailnet 접두를 values로, 차트는 그 앱의 태그로 렌더한다.
  //    그 클러스터의 복구 멈춤 목록(cluster.restore.suspendedApps)에 있으면 suspended: true로 덮는다.
  //    root가 그 클러스터의 ApplicationSet에 붙이기 칸을 넘겼으면(실제 현관, appsetAttach) 그 앱에 attach를 넣는다.
  //    복구 스위치를 끈 클러스터에서 스위치를 모르는 옛 차트 앱은 렌더하지 않고 원인을 적어 실패로 둔다(ES_SWITCH_SINCE).
  //    값 합치기가 실제 templatePatch 실행 결과와 같은지는 tools/ci/appset-patch.ts가 본다.
  //    앱이 0개인 것은 정상이라 세지 않는다.
  for (const vf of gitFiles("apps/*/values.yaml")) {
    const app = basename(dirname(vf));
    for (const [cluster, prefix] of clusterPrefixes(clusterFiles)) {
      const where = `app:${app}[${cluster}]`;
      const restore = clusterRestore(`platform/root/values-${cluster}.yaml`, rootOverlayFor(opts, cluster));
      try {
        const human = (Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) ?? {}) as Record<string, any>;
        const imageFile = join(ROOT, "apps", app, "image.yaml");
        const image = (existsSync(imageFile) ? Bun.YAML.parse(readFileSync(imageFile, "utf8")) ?? {} : {}) as Record<string, any>;
        const keyError = appKeysError(human, image);
        if (keyError) throw new Error(keyError);
        const values = appValues(app, { ...human, ...image }, prefix, restore, attachOf.get(cluster) ?? {});
        const old = restore.externalSecretsOff ? esSwitchUnsupported("app", app, values.chartVersion) : undefined;
        if (old) {
          res.violations.push({ rule: ES_CHART_RULE, where, message: old });
          continue;
        }
        const chartDir = pathAtRevision(`app-chart-v${values.chartVersion}`, "platform/charts/app", tmp);
        const vfile = join(tmp, `app-${app}-${cluster}.json`);
        writeFileSync(vfile, JSON.stringify(values));
        const r = helmTemplate(app, chartDir, `app-${app}`, [vfile]);
        if (!r.ok) fail(where, r.out.trim());
        else add(where, r.out, `app-${app}`);
      } catch (e) {
        fail(where, (e as Error).message);
      }
    }
  }

  // 6. 등록된 데이터(data/<앱>/values.yaml). ApplicationSet data(platform/appsets/data/files/applicationset.yaml)와
  //    같게 values.yaml + 클러스터 백업 버킷을 values로, 릴리스 이름은 앱 이름, 차트는 그 앱의 태그로 렌더한다.
  //    그 클러스터의 복구 멈춤 맵(cluster.restore.valkey)에 있으면 valkey.running·restoreMode를 모드 값으로 다시 쓴다.
  //    복구 스위치와 옛 차트, templatePatch 실행 대조는 5.와 같다.
  for (const vf of gitFiles("data/*/values.yaml")) {
    const app = basename(dirname(vf));
    for (const [cluster, bucket] of clusterBuckets(clusterFiles)) {
      const where = `data:${app}[${cluster}]`;
      const restore = clusterRestore(`platform/root/values-${cluster}.yaml`, rootOverlayFor(opts, cluster));
      try {
        const human = (Bun.YAML.parse(readFileSync(join(ROOT, vf), "utf8")) ?? {}) as Record<string, any>;
        // valkeyServer·global은 차트 내부 값(공식 valkey 차트로 내려간다)이다. backup은 클러스터 값이라 ApplicationSet이 덮는다.
        // externalSecrets는 복구 스위치라 ApplicationSet만 넣는다(앱과 같은 이유).
        const bad = Object.keys(human).filter((k) => ["path", "values", "backup", "valkeyServer", "global", "externalSecrets"].includes(k));
        if (bad.length > 0) throw new Error(`data values.yaml에 둘 수 없는 키: ${bad.join(", ")}(생성기 변수·클러스터 값·차트 내부 값·복구 스위치)`);
        if (bucket === undefined) throw new Error(`platform/root/values-${cluster}.yaml에 cluster.backup.bucket이 없다`);
        const values = dataValues(app, human, bucket, restore);
        const old = restore.externalSecretsOff ? esSwitchUnsupported("data", app, values.chartVersion) : undefined;
        if (old) {
          res.violations.push({ rule: ES_CHART_RULE, where, message: old });
          continue;
        }
        const chartDir = pathAtRevision(`data-chart-v${values.chartVersion}`, "platform/charts/app-data", tmp);
        const vfile = join(tmp, `data-${app}-${cluster}.json`);
        writeFileSync(vfile, JSON.stringify(values));
        const r = helmTemplate(app, chartDir, `app-${app}`, [vfile]);
        if (!r.ok) fail(where, r.out.trim());
        else add(where, r.out, `app-${app}`);
      } catch (e) {
        fail(where, (e as Error).message);
      }
    }
  }

  if (res.targets.length === 0) fail("render", "렌더 대상이 0개다(찾는 식이 깨졌을 수 있다, L40)");
  if (plain) defaultResult = res;
  return res;
}

// 렌더 결과를 파일로 써서 kubeconform에 넘긴다. 스키마는 저장소의 묶음(upstream.ts)만 읽는다. 주소를 넘기지 않으므로 바깥에서 받지 않는다.
// 스키마가 없는 kind는 실패로 둔다. 빠뜨리면 CRD 오타가 초록으로 지나간다. 건너뛰는 kind는 없다.
export function kubeconform(targets: Rendered[]): Violation[] {
  const dir = tempDir("kubeconform");
  targets.forEach((t, i) => writeFileSync(join(dir, `${String(i).padStart(3, "0")}.yaml`), t.text));
  const r = run([
    "kubeconform",
    "-strict",
    "-summary",
    "-output",
    "json",
    "-kubernetes-version",
    kubeVersion(),
    ...schemaLocations().flatMap((l) => ["-schema-location", l]),
    dir,
  ]);
  const out: Violation[] = [];
  let report: any;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return [{ rule: "kubeconform", where: "kubeconform", message: `출력을 읽지 못했다(exit ${r.code})\n${r.stderr}` }];
  }
  for (const res of report.resources ?? []) {
    if (res.status === "statusValid") continue;
    const idx = Number(String(res.filename).match(/(\d+)\.yaml$/)?.[1]);
    const origin = targets[idx]?.origin ?? res.filename;
    const hint = String(res.msg).startsWith("could not find schema") ? ` (새 kind·apiVersion이면 ${UPSTREAM_UPDATE}로 묶음에 더한다)` : "";
    out.push({ rule: "kubeconform", where: `${origin} ${res.kind}/${res.name}`, message: `${res.status}: ${res.msg}${hint}` });
  }
  const summary = report.summary ?? {};
  console.log(`kubeconform: valid ${summary.valid ?? 0}, invalid ${summary.invalid ?? 0}, errors ${summary.errors ?? 0}, skipped ${summary.skipped ?? 0}`);
  if ((summary.valid ?? 0) === 0) out.push({ rule: "kubeconform", where: "kubeconform", message: "검사한 리소스가 0개다(L40)" });
  if (r.code !== 0 && out.length === 0) out.push({ rule: "kubeconform", where: "kubeconform", message: `exit ${r.code}\n${r.stderr}` });
  return out;
}
