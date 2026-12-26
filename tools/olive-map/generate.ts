// 저장소에서 홈랩의 지도를 만든다(올리브 D-27): Argo CD Application마다 네임스페이스·선언 파일·값 파일·워크로드·데이터, 경보마다 심각도·규칙·런북·앱.
// 진단이 "이 경보는 어느 앱이고 설정은 어느 파일인가"를 찾는 데 쓴다. 값 자체는 싣지 않는다. 값은 지도가 가리키는 파일에서 읽는다.
//
// 사용: bun tools/olive-map/generate.ts > <파일>
//   지도 JSON을 표준 출력에 낸다. 렌더에 실패했거나 허용한 모양이 아니면 아무것도 내지 않고 1로 끝난다.
//
// 만든 파일은 커밋하지 않는다. 커밋하면 앱을 더하는 PR마다 이것을 다시 만들어야 하고, main-checks가 최신 main을 요구하지 않아
// (infra/github/rulesets.tf) 따로 초록이던 PR 둘이 병합된 뒤 낡은 사본이 상관없는 배포 PR의 ci까지 막는다. ci 단계 "olive map"이 PR마다 만들어 저장소와 대조한다.
//
// 읽는 법:
//   - 같은 Application이 클러스터마다 다르면 항목이 둘이다. (application, clusters의 하나)로 고른다. 내용이 같으면 한 항목에 두 클러스터가 있다.
//   - state: "unknown"은 이 저장소만 봐서는 모른다는 뜻이다. 빈 목록과 null은 없음을 확인했다는 뜻이다.
//   - 경보의 application이 unknown이면 울린 경보의 namespace 라벨로 applications를 찾는다. 규칙 하나가 여러 앱에 울리면 식만으로는 정해지지 않는다.
//   - 경보의 application이 known이면 두 클러스터에서 같은 앱이다. 한 클러스터에만 있는 대상을 보는 경보는 unknown이다.
//   - namespaces에는 그 네임스페이스에 리소스를 둔 앱과 Namespace 자체를 선언한 앱이 함께 나온다.
//   - 플랫폼 구성 요소가 읽는 클러스터 값은 같은 클러스터의 kind: "root" 항목의 valueFiles에 있다.
//   - 어느 커밋에서 만들었는지는 싣지 않는다. 받는 쪽이 만든 커밋을 함께 적는다.
import { basename, dirname, join } from "node:path";
import { RULES, RUNBOOK_BASE } from "../ci/alerting";
import { type Doc, effectiveSources, gitFiles, parseAll, readText } from "../ci/lib";
import { expand, podSpec } from "../ci/policy";
import { type Rendered, renderAll } from "../ci/render";

export type AppRef = { state: "known"; application: string } | { state: "unknown"; reason: "no_evidence" | "ambiguous" };
export type Workload = { kind: string; namespace: string; name: string };
export type Data = {
  postgres: { namespace: string; cluster: string; database: string | null; declaredBy: AppRef }[];
  valkey: { namespace: string; service: string; declaredBy: AppRef }[];
  volumeClaims: { namespace: string; name: string; declaredBy: AppRef }[];
};
// partial: 외부 차트가 섞여 이 저장소에서 렌더한 것만 보인다. unknown: 외부 차트뿐이라 무엇을 만드는지 모른다.
export type Resources = ({ state: "known" | "partial"; workloads: Workload[] } & Data) | { state: "unknown" };
export type Source = { type: "path"; path: string; revision: "main" | "tag" } | { type: "chart"; chart: string };
export type AppEntry = {
  application: string;
  kind: "root" | "platform" | "app" | "data";
  clusters: string[];
  definition: string;
  namespaces: string[];
  sources: Source[];
  valueFiles: string[];
  resources: Resources;
};
export type AlertEntry = { alert: string; severity: string; group: string; ruleFile: string; runbook: string | null; application: AppRef };
export type OliveMap = { version: 1; applications: AppEntry[]; alerts: AlertEntry[] };
export type MapInput = { targets: Rendered[]; docs: Doc[]; rules: { file: string; text: string }[]; files: string[] };

// 로케일에 기대지 않는 순서라야 어느 기계에서 만들어도 바이트가 같다.
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const uniq = (xs: string[]) => [...new Set(xs)].sort(byText);
function uniqBy<T>(xs: T[]): T[] {
  return [...new Map(xs.map((x) => [JSON.stringify(x), x])).entries()].sort(([a], [b]) => byText(a, b)).map(([, x]) => x);
}

// ---- Application

const WORKLOADS = ["Deployment", "StatefulSet", "DaemonSet", "CronJob", "Job"];
const known = (application: string): AppRef => ({ state: "known", application });
const nsOf = (d: Doc): string | undefined => d.obj.metadata?.namespace ?? d.ns;
// 경로를 Helm에 넘기는 렌더(tools/ci/render.ts)처럼 편다. "./extra.yaml"과 "extra.yaml"은 같은 파일이다.
const repoPath = (...parts: string[]) => join(...parts).replace(/\/$/, "");
const isCnpg = (d: Doc, kind: string) => d.obj.kind === kind && String(d.obj.apiVersion ?? "").startsWith("postgresql.cnpg.io/");

// helm template은 문서마다 "# Source: <차트>/<파일>"을 적는다. 그 파일이 Application을 선언한 자리다.
function definitions(targets: Rendered[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of targets) {
    const dir = /^[^:[]+\[[^\]]+\]:(.+)$/.exec(t.origin)?.[1];
    if (!dir) continue;
    for (const chunk of t.text.split(/^---$/m)) {
      const file = /^# Source: [^/\n]+\/(.+)$/m.exec(chunk)?.[1];
      if (!file) continue;
      for (const o of parseAll(chunk)) if (o.kind === "Application" || o.kind === "ApplicationSet") out.set(`${t.origin} ${o.kind}/${o.metadata?.name}`, repoPath(dir, file));
    }
  }
  return out;
}

// valueFiles는 Application이 이름을 적어 넘기는 파일이라 없으면 렌더가 실패한다. optionalFiles는 있으면 읽는 파일(차트의 values.yaml, ApplicationSet 생성기의 파일)이다.
type Declared = { name: string; kind: AppEntry["kind"]; cluster: string; definition: string; spec: any; valueFiles: string[]; optionalFiles: string[]; own: string[]; sibling?: string };

// 두 클러스터가 갖는 Application 전부. 등록된 앱과 데이터는 ApplicationSet의 이름·네임스페이스·파일 규칙을 그대로 풀어 얻는다.
function declared(input: Pick<MapInput, "targets" | "docs" | "files">): Declared[] {
  const defs = definitions(input.targets);
  const out: Declared[] = [];
  for (const d of input.docs) {
    const rootFile = /^platform\/root\/root-(.+)\.yaml$/.exec(d.origin);
    const inCluster = /^[^:[]+\[([^\]]+)\]:/.exec(d.origin);
    const cluster = rootFile?.[1] ?? inCluster?.[1];
    // chart:·kustomize: 렌더는 어느 클러스터에도 없는 시험 렌더다.
    if (!cluster) continue;
    const { kind } = d.obj;
    const name = d.obj.metadata?.name;
    const definition = rootFile ? d.origin : defs.get(`${d.origin} ${kind}/${name}`);
    if (kind !== "Application" && kind !== "ApplicationSet") continue;
    if (!definition) throw new Error(`${cluster}의 ${kind} ${appLabel(name)}을 선언한 파일을 찾지 못했다`);
    if (kind === "Application") {
      const srcs = effectiveSources(d.obj.spec).filter((s) => s.path);
      const valueFiles = srcs.flatMap((s) => (s.helm?.valueFiles ?? []).map((f: string) => repoPath(s.path, f)));
      const optionalFiles = srcs.map((s) => repoPath(s.path, "values.yaml"));
      out.push({ name, kind: rootFile ? "root" : "platform", cluster, definition, spec: d.obj.spec, valueFiles, optionalFiles, own: srcs.map((s) => `${name}[${cluster}]:${s.path}`) });
      continue;
    }
    if (name !== "apps" && name !== "data") throw new Error(`ApplicationSet ${appLabel(name)}을 지도로 푸는 법이 없다`);
    const kindOf = name === "apps" ? "app" : "data";
    const globs: string[] = (d.obj.spec.generators ?? []).flatMap((g: any) => g.merge?.generators ?? [g]).flatMap((g: any) => g.git?.files ?? []).map((f: any) => f.path);
    for (const app of uniq(input.files.filter((f) => new RegExp(`^${name}/[^/]+/values\\.yaml$`).test(f)).map((f) => basename(dirname(f))))) {
      const text = JSON.stringify({ name: d.obj.spec.template.metadata.name, spec: d.obj.spec.template.spec }).replaceAll("{{ .values.app }}", () => app);
      const t = JSON.parse(text);
      // sibling: 데이터 Application이 만든 DB·Valkey·PVC는 앱 쪽 항목에도 싣는다. 진단은 앱에서 출발한다.
      out.push({ name: t.name, kind: kindOf, cluster, definition, spec: t.spec, valueFiles: [], optionalFiles: globs.map((g) => g.replace("*", () => app)), own: [`${kindOf}:${app}[${cluster}]`], sibling: kindOf === "app" ? `data:${app}[${cluster}]` : undefined });
    }
  }
  return out;
}

// 매니페스트가 만드는 PVC의 이름.
function claimsOf(d: Doc): string[] {
  if (d.obj.kind === "PersistentVolumeClaim") return [d.obj.metadata.name];
  if (d.obj.kind !== "StatefulSet") return [];
  // StatefulSet의 PVC는 매니페스트에 없고 <틀>-<StatefulSet>-<번호>로 생긴다. 번호는 ordinals.start부터 센다.
  const start = d.obj.spec?.ordinals?.start ?? 0;
  return (d.obj.spec?.volumeClaimTemplates ?? []).flatMap((t: any) => Array.from({ length: d.obj.spec.replicas ?? 1 }, (_, i) => `${t.metadata.name}-${d.obj.metadata.name}-${start + i}`));
}

function resourcesOf(a: Declared, docs: Doc[], ownerOf: Map<string, string>, state: "known" | "partial"): Resources {
  const mine = docs.filter((d) => a.own.includes(d.origin));
  const withData = docs.filter((d) => a.own.includes(d.origin) || d.origin === a.sibling);
  const by = (d: Doc) => known(ownerOf.get(d.origin)!);
  const workloads = mine.filter((d) => WORKLOADS.includes(d.obj.kind)).map((d) => ({ kind: d.obj.kind, namespace: nsOf(d)!, name: d.obj.metadata.name }));
  const postgres = withData.flatMap((d) => {
    if (isCnpg(d, "Cluster")) return [{ namespace: nsOf(d)!, cluster: d.obj.metadata.name, database: null, declaredBy: by(d) }];
    if (isCnpg(d, "Database")) return [{ namespace: nsOf(d)!, cluster: d.obj.spec.cluster.name, database: d.obj.spec.name, declaredBy: by(d) }];
    return [];
  });
  // 캐시든 영속이든 Service 이름이 <앱>-valkey다(ci 단계 "valkey wiring").
  const valkey = withData.filter((d) => /^(app|data):/.test(d.origin) && d.obj.kind === "Service" && d.obj.metadata.name === `${/^\w+:([^[]+)/.exec(d.origin)![1]}-valkey`)
    .map((d) => ({ namespace: nsOf(d)!, service: d.obj.metadata.name, declaredBy: by(d) }));
  const claims = withData.flatMap((d) => claimsOf(d).map((name) => ({ namespace: nsOf(d)!, name, declaredBy: by(d) })));
  // 파드가 붙이는 PVC는 다른 Application이 만들었을 수 있다(봇 파드의 원문 볼륨은 bot-slot이 만든다).
  const mounted = mine.filter((d) => WORKLOADS.includes(d.obj.kind)).flatMap((d) => (podSpec(d.obj)?.volumes ?? []).filter((v: any) => v?.persistentVolumeClaim?.claimName).map((v: any) => {
    const [namespace, name] = [nsOf(d)!, v.persistentVolumeClaim.claimName as string];
    const maker = docs.find((x) => x.obj.kind === "PersistentVolumeClaim" && nsOf(x) === namespace && x.obj.metadata.name === name && ownerOf.has(x.origin));
    return { namespace, name, declaredBy: maker ? by(maker) : ({ state: "unknown", reason: "no_evidence" } as AppRef) };
  })).filter((m) => !claims.some((c) => c.namespace === m.namespace && c.name === m.name));
  return { state, workloads: uniqBy(workloads), postgres: uniqBy(postgres), valkey: uniqBy(valkey), volumeClaims: uniqBy([...claims, ...mounted]) };
}

type Cluster = { cluster: string; apps: Declared[]; ownerOf: Map<string, string>; docs: Doc[] };

// 클러스터마다 그 클러스터의 렌더만 본다. 섞으면 한쪽에만 있는 PVC가 다른 쪽 파드에 붙은 것처럼 보인다.
export function clustersOf(input: Pick<MapInput, "targets" | "docs" | "files">): Cluster[] {
  const docs = expand(input.docs);
  const all = declared({ ...input, docs });
  return uniq(all.map((a) => a.cluster)).map((cluster) => {
    const apps = all.filter((a) => a.cluster === cluster);
    const ownerOf = new Map(apps.flatMap((a) => a.own.map((o) => [o, a.name] as const)));
    return { cluster, apps, ownerOf, docs: docs.filter((d) => ownerOf.has(d.origin)) };
  });
}

// Namespace 객체는 자기 이름의 네임스페이스를 선언한다. 나머지 리소스는 놓이는 네임스페이스를 본다.
const declaredNs = (d: Doc): string | undefined => (d.obj.kind === "Namespace" ? d.obj.metadata?.name : nsOf(d));

function applications(clusters: Cluster[], tracked: string[]): AppEntry[] {
  const files = new Set(tracked);
  const merged = new Map<string, AppEntry>();
  for (const { cluster, apps, ownerOf, docs } of clusters) {
    for (const a of apps) {
      // 빼고 지나가면 진단이 그 파일을 "없음"으로 읽는다. 걸린 경로는 옮겨 적지 않는다(walk와 같은 이유).
      const lost = a.valueFiles.filter((f) => !files.has(f)).length;
      if (lost > 0) throw new Error(`${cluster}의 Application ${appLabel(a.name)}이 helm.valueFiles로 넘기는 파일 ${lost}개가 저장소에 추적된 파일이 아니다`);
      const sources = effectiveSources(a.spec).map((s): Source => (s.path ? { type: "path", path: repoPath(s.path), revision: s.targetRevision === "main" ? "main" : "tag" } : { type: "chart", chart: s.chart }));
      const local = sources.filter((s) => s.type === "path").length;
      const namespaces = [a.spec.destination?.namespace, ...docs.filter((d) => a.own.includes(d.origin)).map(declaredNs)].filter((n): n is string => typeof n === "string");
      const entry: AppEntry = {
        application: a.name,
        kind: a.kind,
        clusters: [],
        definition: a.definition,
        namespaces: uniq(namespaces),
        sources,
        valueFiles: uniq([...a.valueFiles, ...a.optionalFiles.filter((f) => files.has(f))]),
        resources: local === 0 ? { state: "unknown" } : resourcesOf(a, docs, ownerOf, local === sources.length ? "known" : "partial"),
      };
      const key = JSON.stringify(entry);
      const same = merged.get(key) ?? entry;
      same.clusters.push(cluster);
      merged.set(key, same);
    }
  }
  return [...merged.values()].sort((a, b) => byText(a.application, b.application) || byText(a.clusters.join(), b.clusters.join()));
}

// ---- 경보가 어느 앱의 것인지

export type Selector = { metric: string; labels: Record<string, string> };
const LABEL_LISTS = ["by", "without", "on", "ignoring", "group_left", "group_right"];
const WORDS = ["and", "or", "unless", "offset", "bool", "default", "if", "ifnot", "atan2", "limit", "keep_metric_names", "inf", "nan"];

// 식의 지표 선택자. labels에는 =로 맞춘 라벨만 담는다. 모르는 낱말은 지표로 세므로, 놓친 문법은 앱을 틀리게 하지 않고 모름으로 만든다.
export function selectorsOf(expr: string): Selector[] {
  const tokens = expr.match(/#.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\d[\w.]*|[a-zA-Z_][\w:.]*|=~|!~|!=|\S/g)?.filter((t) => !t.startsWith("#")) ?? [];
  const out: Selector[] = [];
  const until = (i: number, close: string) => {
    const end = tokens.indexOf(close, i);
    return end < 0 ? tokens.length : end;
  };
  for (let i = 0; i < tokens.length; i++) {
    const word = /^[a-zA-Z_]/.test(tokens[i]);
    if (word && LABEL_LISTS.includes(tokens[i].toLowerCase())) {
      if (tokens[i + 1] === "(") i = until(i, ")");
      continue;
    }
    // 함수와 집계는 지표가 아니다. 집계는 괄호 앞에 라벨 목록이 올 수 있다(max by (kind) (…)).
    if (word && (WORDS.includes(tokens[i].toLowerCase()) || tokens[i + 1] === "(" || ["by", "without"].includes(tokens[i + 1]?.toLowerCase()))) continue;
    if (!word && tokens[i] !== "{") continue;
    const labels: Record<string, string> = {};
    const open = word ? i + 1 : i;
    if (tokens[open] === "{") {
      const end = until(open, "}");
      const body = tokens.slice(open + 1, end);
      // MetricsQL은 중괄호 안에 or를 받는다. 그때는 어느 라벨도 늘 맞는 것이 아니다.
      if (!body.includes("or")) for (let j = 0; j + 2 < body.length; j++) if (body[j + 1] === "=" && /^["']/.test(body[j + 2])) labels[body[j]] = body[j + 2].slice(1, -1);
      i = end;
    }
    out.push({ metric: word ? tokens[open - 1] : "", labels });
  }
  return out;
}

// 이름이 정확히 같을 때 근거로 삼는 라벨과 그 라벨이 부르는 종류. 네임스페이스 라벨과 함께 있을 때만 쓴다.
const RESOURCE_LABELS: Record<string, string> = { deployment: "Deployment", statefulset: "StatefulSet", daemonset: "DaemonSet", cronjob: "CronJob", job_name: "Job", persistentvolumeclaim: "PersistentVolumeClaim" };

export type Evidence = { apps: Set<string>; find: (s: Selector) => string[] };

// 한 클러스터에서 선택자 하나가 가리키는 Application을 찾는다. 근거는 렌더에 있는 네임스페이스·워크로드·Job·PVC의 이름뿐이다.
// 지표 이름과 수집 job은 근거가 아니다: 등록된 앱의 이름이 남의 지표 접두와 같을 수 있고(node_…), 수집 job은 대상이 아니라 수집기의 자리일 수 있다.
export function evidence({ apps, ownerOf, docs }: Cluster): Evidence {
  const owners = new Map<string, Set<string>>();
  const add = (app: string, ...key: string[]) => owners.set(key.join("/"), (owners.get(key.join("/")) ?? new Set()).add(app));
  // 이 저장소가 만드는 네임스페이스만 주인을 정한다. kube-system처럼 밖에서 만든 곳에는 저장소가 모르는 워크로드가 있다.
  const ours = new Set([...apps.map((a) => a.spec.destination?.namespace), ...docs.filter((d) => d.obj.kind === "Namespace").map((d) => d.obj.metadata?.name)]);
  for (const a of apps) add(a.name, "Namespace", a.spec.destination?.namespace);
  for (const d of docs) {
    const [app, ns] = [ownerOf.get(d.origin)!, nsOf(d)!];
    // Namespace를 선언만 한 앱은 그 안에서 도는 것의 주인이 아니다.
    if (d.obj.kind === "Namespace") continue;
    // 끝나면 사라지는 Job도 센다. 네임스페이스를 함께 쓰는 앱이 하나라도 더 있으면 이름만으로는 정하지 못한다.
    add(app, "Namespace", ns);
    if (WORKLOADS.includes(d.obj.kind)) add(app, d.obj.kind, ns, d.obj.metadata.name);
    for (const claim of claimsOf(d)) add(app, "PersistentVolumeClaim", ns, claim);
  }
  return {
    apps: new Set(apps.map((a) => a.name)),
    find: ({ labels }) => {
      if (!labels.namespace) return [];
      const named = Object.keys(RESOURCE_LABELS).filter((l) => labels[l] !== undefined);
      // 이름을 적었는데 렌더에 없으면 네임스페이스로 물러서지 않는다. 저장소가 모르는 리소스다.
      if (named.length > 0) {
        const hits = named.map((l) => [...(owners.get([RESOURCE_LABELS[l], labels.namespace, labels[l]].join("/")) ?? [])]);
        return hits.some((h) => h.length === 0) ? [] : uniq(hits.flat());
      }
      return ours.has(labels.namespace) ? [...(owners.get(`Namespace/${labels.namespace}`) ?? [])] : [];
    },
  };
}

// 모든 클러스터에서 같은 앱으로 정해질 때만 안다고 한다. 지도의 경보에는 클러스터 칸이 없어, 한쪽에만 맞는 답은 다른 쪽에서 틀린다.
function agreed(clusters: Evidence[], each: (c: Evidence) => string[][]): AppRef {
  const hits = clusters.flatMap(each);
  if (hits.length === 0 || hits.some((h) => h.length === 0)) return { state: "unknown", reason: "no_evidence" };
  const apps = uniq(hits.flat());
  return apps.length === 1 ? known(apps[0]) : { state: "unknown", reason: "ambiguous" };
}

// 식의 모든 선택자가 한 앱을 가리켜야 한다. 하나만 보면 제외 조건(unless …{namespace="app-x"})에 적힌 앱을 주인으로 읽는다.
export function attribute(expr: string, clusters: Evidence[]): AppRef {
  const selectors = selectorsOf(expr);
  return agreed(clusters, (c) => selectors.map(c.find));
}

export const SEVERITIES = ["critical", "warning", "info", "none"];
// 규칙의 라벨이 그룹의 라벨을 덮는다. 템플릿처럼 식을 돌려야 정해지는 값은 unknown이다.
export function severityOf(group: any, rule: any): string {
  const severity = rule.labels?.severity ?? group.labels?.severity;
  return SEVERITIES.includes(severity) ? severity : "unknown";
}

function alerts(rules: MapInput["rules"], clusters: Evidence[]): AlertEntry[] {
  const out: AlertEntry[] = [];
  for (const { file, text } of rules) {
    for (const g of parseAll(text).flatMap((d) => d?.groups ?? [])) {
      for (const r of (g.rules ?? []).filter((r: any) => r.alert)) {
        const runbook: string | undefined = r.annotations?.runbook;
        out.push({
          alert: r.alert,
          severity: severityOf(g, r),
          group: g.name,
          ruleFile: file,
          runbook: runbook === undefined ? null : runbook.replace(RUNBOOK_BASE, ""),
          // olive_self는 올리브 자신의 경보에만 단다(ci 단계 "alerting"의 olive-alert-targets).
          application: { ...g.labels, ...r.labels }.olive_self === "true" ? agreed(clusters, (c) => [c.apps.has("olive") ? ["olive"] : []]) : attribute(r.expr ?? "", clusters),
        });
      }
    }
  }
  return out.sort((a, b) => byText(a.alert, b.alert));
}

export function buildMap(input: MapInput): OliveMap {
  const clusters = clustersOf(input);
  return { version: 1, applications: applications(clusters, input.files), alerts: alerts(input.rules, clusters.map(evidence)) };
}

export const mapText = (map: OliveMap): string => `${JSON.stringify(map, null, 2)}\n`;

// ---- 허용한 모양

// 지도는 아래 칸만 싣는다. 모르는 칸이 하나라도 있거나 글자가 정한 꼴이 아니면 거절한다. 이름에 점·@·/·공백이 없어 호스트 이름·IP·이메일·주소·
// 자유 글이 들어올 수 없다. 경로는 저장소에 추적된 것뿐이고, 추적된 파일의 이름에도 그런 값이 들 수 있어 글자를 따로 본다. 경보의 설명 글, Ingress 호스트, 이미지, env, Secret 이름은 칸 자체가 없다.
type Ctx = { paths: Set<string>; apps: Set<string> };
type Shape = ((v: unknown, c: Ctx) => string | undefined) | [Shape] | { [k: string]: Shape };
const text = (re: RegExp, what: string): Shape => (v) => (typeof v === "string" && re.test(v) ? undefined : `${what}이 아니다`);
const oneOf = (...vs: unknown[]): Shape => (v) => (vs.includes(v) ? undefined : `허용값(${vs.join(", ")})이 아니다`);
const orNull = (s: Shape): Shape => (v, c) => (v === null ? undefined : walk(s, v, c, "")[0]);
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const NAME = text(NAME_RE, "점 없는 자원 이름");
// 점은 마지막 확장자 앞 하나뿐이다. 그래서 이메일(@), tailnet 이름과 다른 호스트 이름, IPv4(점 여럿), IPv6(:)이 경로에 들지 못한다.
const PATH_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*(\.(ya?ml|json|md))?$/;
const PATH: Shape = (v, c) => (typeof v !== "string" || !PATH_RE.test(v) ? "경로에 허용한 글자 꼴이 아니다" : c.paths.has(v) ? undefined : "저장소에 추적된 경로가 아니다");
const APP: Shape = (v, c) => (c.apps.has(v as string) ? undefined : "지도에 없는 Application이다");
// 같은 자리에 올 수 있는 모양들을 칸 하나(key)의 값으로 가른다.
const variant = (key: string, shapes: Record<string, Record<string, Shape>>): Shape => (v, c) => {
  const tag = (v as any)?.[key];
  if (!Object.hasOwn(shapes, tag)) return `${key}가 허용값(${Object.keys(shapes).join(", ")})이 아니다`;
  return walk({ [key]: oneOf(tag), ...shapes[tag] }, v, c, "")[0];
};
const REF = variant("state", { known: { application: APP }, unknown: { reason: oneOf("no_evidence", "ambiguous") } });
const RESOURCES = {
  workloads: [{ kind: oneOf(...WORKLOADS), namespace: NAME, name: NAME }] as [Shape],
  postgres: [{ namespace: NAME, cluster: NAME, database: orNull(NAME), declaredBy: REF }] as [Shape],
  valkey: [{ namespace: NAME, service: NAME, declaredBy: REF }] as [Shape],
  volumeClaims: [{ namespace: NAME, name: NAME, declaredBy: REF }] as [Shape],
};
const MAP: Shape = {
  version: oneOf(1),
  applications: [{
    application: NAME,
    kind: oneOf("root", "platform", "app", "data"),
    clusters: [NAME],
    definition: PATH,
    namespaces: [NAME],
    sources: [variant("type", { path: { path: PATH, revision: oneOf("main", "tag") }, chart: { chart: NAME } })],
    valueFiles: [PATH],
    resources: variant("state", { known: RESOURCES, partial: RESOURCES, unknown: {} }),
  }],
  alerts: [{ alert: text(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, "경보 이름"), severity: oneOf(...SEVERITIES, "unknown"), group: NAME, ruleFile: PATH, runbook: orNull(PATH), application: REF }],
};

// 오류 글에 적을 Application 이름. 이름의 꼴이 아니면 적지 않는다(walk가 걸린 값을 옮기지 않는 것과 같은 이유).
export const appLabel = (name: unknown): string => (typeof name === "string" && NAME_RE.test(name) ? name : "(이름의 꼴이 아님)");

function walk(s: Shape, v: unknown, c: Ctx, at: string): string[] {
  if (typeof s === "function") {
    const e = s(v, c);
    // 걸린 값은 옮겨 적지 않는다. 새면 안 되는 값일 수 있고 ci 로그는 공개다.
    return e ? [`${at}: ${e}`.replace(/^: /, "")] : [];
  }
  if (Array.isArray(s)) return Array.isArray(v) ? v.flatMap((x, i) => walk(s[0], x, c, `${at}[${i}]`)) : [`${at}: 목록이 아니다`];
  if (typeof v !== "object" || v === null || Array.isArray(v)) return [`${at}: 객체가 아니다`];
  const extra = Object.keys(v).filter((k) => !Object.hasOwn(s, k));
  return [...(extra.length > 0 ? [`${at}: 허용하지 않은 칸이다(${extra.join(", ")})`] : []), ...Object.keys(s).flatMap((k) => (Object.hasOwn(v, k) ? walk(s[k], (v as any)[k], c, `${at}.${k}`) : [`${at}.${k}: 칸이 없다`]))];
}

export function shapeErrors(map: unknown, files: string[]): string[] {
  const paths = new Set(files);
  for (const f of files) for (let d = dirname(f); d !== "."; d = dirname(d)) paths.add(d);
  const apps = new Set<string>(((map as any)?.applications ?? []).map((a: any) => a?.application));
  return walk(MAP, map, { paths, apps }, "");
}

export function repoInput(): MapInput {
  const r = renderAll();
  // 일부만 렌더된 채 만들면 빠진 Application이 "없음"으로 읽힌다.
  if (r.violations.length > 0) throw new Error(`렌더가 실패해 지도를 만들지 않는다(${r.violations.length}건, ci 단계 "render, policy, kubeconform"이 내용을 보인다)`);
  return { targets: r.targets, docs: r.docs, rules: gitFiles(`${RULES}/*.yaml`).map((file) => ({ file, text: readText(file) })), files: gitFiles() };
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    console.error("사용: bun tools/olive-map/generate.ts > <파일>");
    process.exit(2);
  }
  try {
    const input = repoInput();
    const map = buildMap(input);
    const errors = shapeErrors(map, input.files);
    if (errors.length > 0) throw new Error(`허용한 모양이 아니다:\n${errors.join("\n")}`);
    process.stdout.write(mapText(map));
  } catch (e) {
    console.error(`FAIL: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
