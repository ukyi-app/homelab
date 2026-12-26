// Application이 옛 정의로 새 커밋을 읽는 순간에 리소스가 사라지는 PR을 막는다(단계 app path).
// 병합된 커밋은 root와 자식 Application이 저마다 읽는다. 자식이 먼저 읽으면 옛 path와 옛 values로 새 커밋을 렌더하고, prune이 켜져 있어
// 그 렌더에 없는 리소스를 지운다. 곧 root가 정의를 바꾸면 다시 만들어지지만 그동안 앱이 내려가고, 보호 주석(Prune=false)이 빠진 PVC는
// 빈 볼륨으로 시작한다. 주석이 있는지는 volume.ts가 본다.
// 병합 앞뒤의 끝 모습만 견주면 드러나지 않아, 기준 커밋의 정의로 새 트리를 렌더한 중간 상태를 따로 만든다.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Env, REPO_URL, ROOT, type Violation, baseCommit, effectiveSources, fakeGit, fmt, gitFiles, parseAll, readText, sameRepo, tempDir, treeAt } from "./lib";
import { expand } from "./policy";
import { mergeValues, parseRendered, renderLocalSource } from "./render";
import { useUpstreamFiles } from "./upstream";

const ROOT_CHART = "platform/root";
const RULE = "app-path";

type App = { cluster: string; app: any };
type Resource = { cluster: string; owner: string; path: string; kind: string; name: string; obj: any };
type State = { resources: Map<string, Resource>; held: Map<string, string | undefined>; gone: Map<string, "absent" | "empty"> };

const where = (a: App) => `${a.app.metadata?.name}[${a.cluster}]`;
// 이 저장소에서 렌더하는 source만. 외부 차트는 정확한 버전으로 고정돼 이 저장소의 커밋이 바뀌어도 내용이 같다.
const localSources = (app: any): any[] => effectiveSources(app.spec).filter((s) => sameRepo(s.repoURL) && s.path);

// metadata.namespace가 없어도 destination의 ns에 적용되지 않는 내장 종류. 빠진 종류는 ns가 다른 Application 사이로 옮길 때만 놓친다.
const CLUSTER_SCOPED = new Set(["Namespace", "PersistentVolume", "StorageClass", "ClusterRole", "ClusterRoleBinding", "CustomResourceDefinition", "PriorityClass", "IngressClass", "RuntimeClass", "ValidatingWebhookConfiguration", "MutatingWebhookConfiguration", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding", "APIService"]);

// Argo CD는 도는 리소스의 이 주석을 보고 지우지 않는다(gitops-engine pkg/sync/sync_context.go).
const keptByAnnotation = (obj: any): boolean =>
  String(obj.metadata?.annotations?.["argocd.argoproj.io/sync-options"] ?? "").split(",").some((o) => o.trim() === "Prune=false");

// apps의 정의로 tree를 렌더한다. between이 아니면(기준과 끝 모습) 렌더되지 않는 source는 오류다.
// between(옛 정의, 새 트리)에서는 렌더되지 않는 것이 있을 수 있다. Argo CD v3.6.6 기준으로:
//   helm: 차트가 옛 values를 거절하면 비교 오류로 멈추고 아무것도 지우지 않는다(held). 차트와 필수 values를 함께 바꾸는 흔한 PR이라 막지 않는다.
//   empty: 빈 앱으로 읽는다. 리소스가 전부 사라질 때만 자동 동기화가 멈추고, 다른 source에 하나라도 남으면 지운다.
//   absent: 비교 오류로 멈춘다. 그래도 사라진 것으로 센다. 파일 하나만 남아도 empty가 되고, 고치는 법도 같다.
function render(tree: string, apps: App[], tmp: string, between = false): State {
  const st: State = { resources: new Map(), held: new Map(), gone: new Map() };
  for (const a of apps) {
    // 저절로 지우지 않는 Application(argocd)은 옛 정의로 읽어도 리소스가 남는다.
    if (between && a.app.spec?.syncPolicy?.automated?.prune !== true) st.held.set(where(a), undefined);
    for (const src of localSources(a.app)) {
      const r = renderLocalSource(tree, a.app, a.cluster, src, tmp);
      if (!r.ok) {
        if (between && (r.why === "absent" || r.why === "empty")) st.gone.set(`${where(a)} ${src.path}`, r.why);
        else if (between && r.why === "helm") st.held.set(where(a), `차트가 옛 values를 거절한다: ${r.out}`);
        else throw new Error(`${where(a)}:${src.path} 렌더 실패: ${r.out}`);
        continue;
      }
      const parsed = parseRendered(`${where(a)}:${src.path}`, r.out, a.app.spec?.destination?.namespace);
      if (parsed.violations.length > 0) throw new Error(parsed.violations.map(fmt).join("; "));
      for (const d of expand(parsed.docs)) {
        const { kind, apiVersion, metadata } = d.obj ?? {};
        if (typeof kind !== "string" || !metadata?.name) continue;
        const ns = metadata.namespace ?? (CLUSTER_SCOPED.has(kind) ? undefined : d.ns);
        const name = ns ? `${ns}/${metadata.name}` : String(metadata.name);
        const group = String(apiVersion).includes("/") ? String(apiVersion).split("/")[0] : "";
        st.resources.set(JSON.stringify([a.cluster, group, kind, name]), { cluster: a.cluster, owner: where(a), path: src.path, kind, name, obj: d.obj });
      }
    }
  }
  return st;
}

// tree의 클러스터마다 root와 그 바로 아래 Application. root의 템플릿이 넘기는 values까지 든 정의다.
function definitions(tree: string, tmp: string): App[] {
  const roots: App[] = readdirSync(join(tree, ROOT_CHART))
    .filter((f) => /^root-.+\.yaml$/.test(f))
    .sort()
    .flatMap((f) => parseAll(readFileSync(join(tree, ROOT_CHART, f), "utf8")).filter((d) => d?.kind === "Application").map((app) => ({ cluster: f.replace(/^root-/, "").replace(/\.yaml$/, ""), app })));
  if (roots.length === 0) throw new Error(`${ROOT_CHART}에 root-<클러스터>.yaml의 Application이 없다`);
  const children = [...render(tree, roots, tmp).resources.values()].filter((r) => r.kind === "Application").map((r) => ({ cluster: r.cluster, app: r.obj }));
  return [...roots, ...children];
}

const FIRST = ["PersistentVolumeClaim", "PersistentVolume"];
const rank = (r: Resource) => (FIRST.includes(r.kind) ? FIRST.indexOf(r.kind) : FIRST.length);
const SHOWN = 10;

// 기준 트리의 리소스. 원격 base는 새 머리의 규칙과 묶음으로 읽으므로, 주소가 커밋 SHA가 아니거나 묶음에 없으면 실패다.
function renderBase(before: string, apps: App[], tmp: string): Map<string, Resource> {
  try {
    return render(before, apps, tmp).resources;
  } catch (e) {
    throw new Error(`기준 트리를 렌더하지 못해 사라질 리소스를 알 수 없다: ${(e as Error).message}. 원격 base의 주소를 바꾸는 PR이면 그 변경만 먼저 병합하고 나머지는 다음 PR로 나눈다`);
  }
}

// 기준 트리와 새 트리 사이에서 사라졌다가 다시 만들어질 리소스를 Application마다 하나의 위반으로 낸다. 렌더하지 못하면 던진다.
export function lostBetween(before: string, after: string): { violations: Violation[]; summary: string } {
  const tmp = tempDir("app-path");
  const [oldApps, newApps] = [definitions(before, tmp), definitions(after, tmp)];
  const final = render(after, newApps, tmp);
  // root가 만들지 않은 Application은 definitions에 없어 그 리소스가 검사에서 빠진다.
  const nested = [...final.resources.values()].filter((r) => r.kind === "Application" && !/^root-/.test(r.owner));
  if (nested.length > 0) throw new Error(`root 바로 아래가 아닌 Application(${nested.map((r) => `${r.name}, 만든 곳 ${r.owner}`).join("; ")})은 이 검사가 따라가지 않는다. tools/ci/app-path.ts definitions를 넓힌다`);
  const between = render(after, oldApps, tmp, true);
  const missing = [...final.resources.keys()].filter((k) => !between.resources.has(k));
  // 기준 렌더는 끝 모습에만 있는 리소스가 있을 때만, 리소스를 지울 수 있는 Application만 한다. 나머지는 사라질 것이 없고,
  // 원격 base의 옛 주소는 새 머리의 업스트림 묶음에 없어 렌더하지 못할 수 있다.
  const base = missing.length > 0 ? renderBase(before, oldApps.filter((a) => !between.held.has(where(a))), tmp) : new Map<string, Resource>();
  const lost = new Map<string, [Resource, Resource][]>();
  for (const k of missing) {
    const old = base.get(k);
    if (!old || keptByAnnotation(old.obj)) continue;
    lost.set(old.owner, [...(lost.get(old.owner) ?? []), [old, final.resources.get(k)!]]);
  }
  const violations = [...lost].map(([owner, pairs]): Violation => {
    const olds = pairs.map(([o]) => o).sort((a, b) => rank(a) - rank(b) || `${a.kind} ${a.name}`.localeCompare(`${b.kind} ${b.name}`));
    const paths = [...new Set(olds.map((o) => o.path))];
    const how = paths.map((p) => {
      const g = between.gone.get(`${owner} ${p}`);
      return `${p}(${g === "absent" ? "새 머리에 없다" : g === "empty" ? "새 머리에 바로 읽을 매니페스트가 없다" : "새 머리에서 옛 정의로는 아래 리소스를 내지 않는다"})`;
    });
    const list = olds.slice(0, SHOWN).map((o) => `${o.kind} ${o.name}`).join(", ") + (olds.length > SHOWN ? ` 외 ${olds.length - SHOWN}개` : "");
    const pvc = olds.some((o) => o.kind === "PersistentVolumeClaim") ? " PVC는 새 볼륨으로 비어 시작한다." : "";
    const now = newApps.find((a) => where(a) === owner);
    const keepsPath = now !== undefined && paths.every((p) => localSources(now.app).some((s) => s.path === p));
    const fix = !keepsPath
      ? "PR 둘로 나눈다: 먼저 Application의 path만 바꾸고 옛 폴더는 그대로 둔다. 그것이 클러스터에 반영된 뒤 다음 PR에서 옛 폴더를 지운다"
      : pairs.every(([, n]) => n.owner === owner)
        ? "PR 둘로 나눈다: 먼저 차트가 옛 values와 새 values 모두에서 이 리소스를 내게 하고 values를 바꾼다. 그것이 클러스터에 반영된 뒤 다음 PR에서 옛 values를 읽는 줄을 지운다"
        : `PR 둘로 나눈다: 먼저 이 리소스에 argocd.argoproj.io/sync-options: Prune=false를 단다. 그것이 클러스터에 반영된 뒤 다음 PR에서 ${[...new Set(pairs.map(([, n]) => n.owner))].join(", ")}로 옮긴다`;
    return {
      rule: RULE,
      where: owner,
      message: `옛 path ${how.join(", ")}. 병합하면 이 Application이 새 정의를 받기 전에 새 커밋을 옛 정의로 읽어 리소스 ${olds.length}개를 지웠다가 다시 만들 수 있다: ${list}.${pvc} ${fix}`,
    };
  });
  const clusters = [...new Set(oldApps.map((a) => a.cluster))].join(", ");
  const held = [...between.held].flatMap(([a, why]) => (why ? [`\n  ${a}: ${why.split("\n")[0]}. 옛 정의로 읽는 동안 비교 오류로 멈추고 지우지 않는다`] : [])).join("");
  return { violations, summary: `클러스터 ${clusters}, 기준의 Application ${oldApps.length}개, 끝 모습 리소스 ${final.resources.size}개, 중간 상태에 없는 것 ${missing.length}개, 그중 지워졌다가 다시 생길 것 ${[...lost.values()].flat().length}개${held}` };
}

// root의 작업 트리를 기준 커밋과 견준다. 기준을 얻지 못하거나 렌더하지 못하면 통과가 아니라 위반이다.
export function checkAppPaths(root: string = ROOT, env: Env = process.env): Violation[] {
  const base = baseCommit(root, env);
  if (!base.ok) return [{ rule: `${RULE}-base`, where: "git", message: `견줄 기준 커밋을 얻지 못해 중간 상태를 보지 못했다: ${base.reason}` }];
  try {
    const r = lostBetween(treeAt(root, base.commit, ["platform"]), root);
    if (root === ROOT) console.log(`기준 ${base.commit.slice(0, 8)}, ${r.summary}`);
    return r.violations;
  } catch (e) {
    return [{ rule: `${RULE}-render`, where: "platform", message: `기준 ${base.commit.slice(0, 8)}의 정의로 새 트리를 읽는 중간 상태를 판정하지 못했다: ${(e as Error).message}` }];
  }
}

const FIXTURES = "tools/ci/fixtures/app-path";

// fixture의 Application: paths마다 source 하나. values는 첫 source의 helm.valuesObject다. prune을 적지 않으면 켬이다.
type FakeApp = { paths: string[]; ns?: string; values?: Record<string, unknown>; prune?: boolean };
// apps: 클러스터 → Application 이름 → 정의(null은 없음). files: 경로 → 내용(글은 그대로, 객체는 매니페스트 하나, null은 없음).
type Layer = { apps?: Record<string, Record<string, FakeApp | null>>; files?: Record<string, unknown> };

function spec(a: FakeApp): Record<string, unknown> {
  return {
    sources: a.paths.map((path, i) => ({ repoURL: REPO_URL, targetRevision: "main", path, ...(i === 0 && a.values ? { helm: { valuesObject: a.values } } : {}) })),
    destination: { server: "https://kubernetes.default.svc", namespace: a.ns ?? "demo" },
    syncPolicy: { automated: { ...(a.prune === false ? {} : { prune: true }), selfHeal: true } },
  };
}

// 진짜 root를 베끼지 않는다. 진짜 구성 요소가 바뀌어도 fixture의 기대값이 움직이지 않게, values가 적은 Application을 그대로 내는 작은 root를 쓴다.
const FAKE_ROOT = `{{- range $name, $spec := .Values.apps }}
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: {{ $name }}
  namespace: argocd
spec: {{ $spec | toJson }}
{{- end }}
`;

function writeLayer(dir: string, l: Layer): void {
  const put = (f: string, text: string) => {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  };
  if (existsSync(join(dir, "platform"))) rmSync(join(dir, "platform"), { recursive: true });
  put(`${ROOT_CHART}/Chart.yaml`, "apiVersion: v2\nname: root\nversion: 0.0.0\n");
  put(`${ROOT_CHART}/templates/apps.yaml`, FAKE_ROOT);
  for (const [cluster, apps] of Object.entries(l.apps ?? {})) {
    const root = { repoURL: REPO_URL, targetRevision: "main", path: ROOT_CHART, helm: { valueFiles: [`values-${cluster}.yaml`] } };
    put(`${ROOT_CHART}/root-${cluster}.yaml`, JSON.stringify({ apiVersion: "argoproj.io/v1alpha1", kind: "Application", metadata: { name: `root-${cluster}`, namespace: "argocd" }, spec: { source: root, destination: { namespace: "argocd" }, syncPolicy: { automated: { prune: true, selfHeal: true } } } }));
    put(`${ROOT_CHART}/values-${cluster}.yaml`, JSON.stringify({ apps: Object.fromEntries(Object.entries(apps).flatMap(([n, a]) => (a ? [[n, spec(a)]] : []))) }));
  }
  for (const [f, c] of Object.entries(l.files ?? {})) if (c !== null) put(f, typeof c === "string" ? c : JSON.stringify(c));
}

// upstream(경로 → 매니페스트)은 그 fixture가 읽을 업스트림 묶음이다. 저장소의 묶음을 쓰면 Argo CD를 올릴 때마다 fixture의 주소도 바꿔야 한다.
// fixture마다 before를 커밋하고 before 위에 after를 얹은 것을 작업 트리에 둔 저장소에서 검사를 돌린다.
export function checkAppPathFixtures(): Violation[] {
  const out: Violation[] = [];
  const bad = (f: string, message: string) => out.push({ rule: "fixture", where: f, message });
  const files = gitFiles(`${FIXTURES}/*.yaml`);
  let controls = 0;
  let last = "";
  for (const f of files) {
    const c = parseAll(readText(f))[0];
    if (!Array.isArray(c?.want) || !c.before || !c.after) {
      bad(f, "want(위반마다 위치와 메시지 조각의 목록), before, after가 필요하다");
      continue;
    }
    if (c.want.length === 0) controls++;
    const { dir, git } = fakeGit("app-path-repo");
    last = dir;
    writeLayer(dir, c.before);
    git("add", "-A");
    git("commit", "-q", "-m", "before");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeLayer(dir, mergeValues(c.before, c.after) as Layer);
    useUpstreamFiles(Object.fromEntries(Object.entries(c.upstream ?? {}).map(([p, m]) => [p, JSON.stringify(m)])));
    const got = checkAppPaths(dir, {});
    useUpstreamFiles(undefined);
    // want의 한 줄은 [위치, 메시지 조각...]이다. 개수와 순서까지 같아야 한다.
    const same = got.length === c.want.length && (c.want as string[][]).every(([w, ...parts], i) => got[i].where === w && parts.every((p) => got[i].message.includes(p)));
    if (!same) bad(f, `기대한 위반(${JSON.stringify(c.want)})과 다르다: ${got.map(fmt).join(" / ") || "없음"}`);
  }
  if (controls === 0 || controls === files.length) bad(FIXTURES, `대조군(want: [])과 음성 fixture가 모두 있어야 한다(파일 ${files.length}, 대조군 ${controls})`);
  // 기준을 얻지 못하면 실패다. 기준을 정하는 길 자체는 image-revision.ts의 fixture가 같은 함수(lib.ts baseCommit)로 본다.
  if (last) {
    const got = checkAppPaths(last, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch" });
    if (got.length !== 1 || got[0].rule !== "app-path-base" || !got[0].message.includes("workflow_dispatch")) bad("기준을 얻지 못한 실행", `app-path-base 위반 하나가 아니다: ${got.map(fmt).join(" / ") || "없음"}`);
  }
  console.log(`app path fixture ${files.length}개(대조군 ${controls})`);
  return out;
}
