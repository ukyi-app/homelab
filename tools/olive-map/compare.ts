// 만든 지도(generate.ts)를 실제 클러스터의 목록과 견준다. 클러스터에는 스스로 붙지 않고, 부르는 쪽이 읽어 준 목록만 본다.
//
// 사용: bun tools/olive-map/compare.ts <지도 파일> <클러스터> [<목록 파일>]
//   목록 파일이 없으면 표준 입력에서 읽는다. 인자 없이 부르면 목록을 만드는 명령을 보인다.
//   목록은 종류를 열쇠로 하는 JSON 객체 하나다: { "Deployment": <kubectl get … -A -o json의 출력>, … }. 종류마다 따로 읽어야 빈 목록과 읽지 못한 종류가 갈린다.
//
// 종료 코드: 0 일치, 3 어긋남, 4 모름(목록이 빠지거나 잘렸고, 읽은 것에서는 어긋남이 없다. 입력을 읽지 못해도 이것이다), 2 사용법 오류.
//   1은 쓰지 않는다. bun이 이 파일을 돌리지 못했을 때의 코드라 판정과 섞인다.
//
// 읽는 법:
//   - onlyInMap, onlyInCluster, different가 어긋남이다. excluded는 지도가 일부러 싣지 않거나 이 대조가 보지 않는 것이고, reason이 그 까닭이다.
//   - unread에 있는 종류는 견주지 않았다. 어긋남과 함께 있으면 판정은 어긋남이다.
//   - Database의 이름은 <Cluster>/<데이터베이스>다.
//   - 이름이 null이면 클러스터에는 있지만 공개해도 되는 이름의 꼴이 아니어서 싣지 않은 것이다.
//   - 지도에 칸이 없는 것(외부 차트의 버전, 차트 태그의 버전, repoURL)은 달라도 여기서 드러나지 않는다.
import { readFileSync } from "node:fs";
import { effectiveSources } from "../ci/lib";
import { type AppEntry, type AppRef, NAME_RE, type OliveMap, PATH_RE, type Source, repoPath, shapeErrors } from "./generate";

// 견주는 종류와 kubectl에 줄 이름. Secret과 ConfigMap은 여기에 없고, 여기에 없는 종류가 입력에 있으면 거절한다.
export const KINDS = {
  Application: { group: "argoproj.io", plural: "applications" },
  Deployment: { group: "apps", plural: "deployments" },
  StatefulSet: { group: "apps", plural: "statefulsets" },
  DaemonSet: { group: "apps", plural: "daemonsets" },
  CronJob: { group: "batch", plural: "cronjobs" },
  PersistentVolumeClaim: { group: "", plural: "persistentvolumeclaims" },
  Cluster: { group: "postgresql.cnpg.io", plural: "clusters" },
  Database: { group: "postgresql.cnpg.io", plural: "databases" },
} as const;
export type Kind = keyof typeof KINDS;
const ALL = Object.keys(KINDS) as Kind[];

export type Verdict = "match" | "mismatch" | "unknown";
export const EXIT: Record<Verdict, number> = { match: 0, mismatch: 3, unknown: 4 };
type Named = { kind: string; namespace: string | null; name: string | null };
// controller: 다른 리소스의 컨트롤러가 만들었다. external_chart: 이 저장소가 렌더하지 않는 차트의 것이다. job, service: 이 대조가 읽지 않는 종류다.
export type Reason = "controller" | "external_chart" | "k3s" | "tailscale_operator" | "job" | "service";
export type Report = {
  version: 1;
  cluster: string;
  verdict: Verdict;
  compared: { kind: Kind; map: number; cluster: number }[];
  onlyInMap: (Named & { application: string })[];
  onlyInCluster: (Named & { application: string | null })[];
  different: (Named & { field: string; map: unknown; cluster: unknown })[];
  excluded: (Named & { reason: Reason })[];
  // missing: 목록이 없다. truncated: 뒤가 잘렸다. malformed: 그 종류의 목록이 아니다. owner: 어느 Application의 것인지 읽지 못했다.
  unread: { kind: Kind; reason: "missing" | "truncated" | "malformed" | "owner" }[];
};

// ---- 클러스터의 목록

type Item = { kind: Kind; namespace: string; name: string; object: string; controlled: boolean; appSet: string | null };
type LiveApp = Item & { sources: Source[]; destination: { namespace: string | null; local: boolean }; manages: Set<string> | null };
type Live = { items: Item[]; apps: LiveApp[]; unread: Report["unread"] };

const refKey = (kind: string, namespace: string, object: string) => [kind, namespace, object].join(" ");
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const groupOf = (apiVersion: unknown) => (String(apiVersion).includes("/") ? String(apiVersion).split("/")[0] : "");

// 원본에서 아래 칸만 꺼내고 나머지(env, 주석, 라벨, 이미지)는 버린다. 꼴이 다르면 null이다.
function pick(kind: Kind, o: any, listKind: unknown): Item | LiveApp | null {
  // --raw로 읽은 목록의 항목에는 kind와 apiVersion이 없고, 목록이 <종류>List라고 말한다.
  const typed = o?.kind === kind ? groupOf(o.apiVersion) === KINDS[kind].group : o?.kind === undefined && listKind === `${kind}List`;
  const { name: object, namespace } = o?.metadata ?? {};
  if (!typed || !isText(object) || !isText(namespace)) return null;
  const owners: any[] = Array.isArray(o.metadata.ownerReferences) ? o.metadata.ownerReferences : [];
  const item: Item = {
    kind, namespace, object,
    name: object,
    controlled: owners.some((r) => r?.controller === true),
    appSet: owners.find((r) => r?.kind === "ApplicationSet" && groupOf(r.apiVersion) === KINDS.Application.group)?.name ?? null,
  };
  if (kind === "Database") {
    if (!isText(o.spec?.name) || !isText(o.spec.cluster?.name)) return null;
    return { ...item, name: `${o.spec.cluster.name}/${o.spec.name}` };
  }
  if (kind !== "Application") return item;
  const sources = effectiveSources(o.spec);
  if (sources.length === 0 || !sources.every((s) => isText(s?.path) || isText(s?.chart))) return null;
  const d = o.spec.destination ?? {};
  const managed = o.status?.resources;
  return {
    ...item,
    // 지도의 revision에는 other가 없다. 브랜치 이름이나 짧은 태그 이름은 늘 다르다고 나온다.
    sources: sources.map((s) => (isText(s.path) ? { type: "path", path: repoPath(s.path), revision: s.targetRevision === "main" ? "main" : /^refs\/tags\//.test(s.targetRevision) ? "tag" : "other" } : { type: "chart", chart: s.chart }) as Source),
    destination: { namespace: d.namespace ?? null, local: d.server === "https://kubernetes.default.svc" || d.name === "in-cluster" },
    // 어느 Application이 이 리소스를 관리하는지는 Argo CD가 여기에 이름으로 적는다. 추적 주석을 읽지 않아도 된다.
    manages: Array.isArray(managed) ? new Set(managed.filter((r) => Object.hasOwn(KINDS, r?.kind) && (r.group ?? "") === KINDS[r.kind as Kind].group).map((r) => refKey(r.kind, r.namespace, r.name))) : null,
  };
}

export function readLists(lists: unknown): Live {
  if (typeof lists !== "object" || lists === null || Array.isArray(lists)) throw new Error("목록이 종류를 열쇠로 하는 JSON 객체가 아니다");
  if (Object.keys(lists).some((k) => !Object.hasOwn(KINDS, k))) throw new Error(`목록에 읽지 않는 종류가 있다. 받는 종류: ${ALL.join(", ")}`);
  const live: Live = { items: [], apps: [], unread: [] };
  for (const kind of ALL) {
    const list = (lists as any)[kind];
    const fail = (reason: Report["unread"][number]["reason"]) => live.unread.push({ kind, reason });
    if (list === undefined || list === null) fail("missing");
    else if (!Array.isArray(list.items) || !["List", `${kind}List`].includes(list.kind)) fail("malformed");
    else if (list.metadata?.continue || list.metadata?.remainingItemCount) fail("truncated");
    else {
      const items = list.items.map((o: unknown) => pick(kind, o, list.kind));
      if (items.includes(null)) fail("malformed");
      else if (kind === "Application") live.apps = items;
      else live.items.push(...items);
    }
  }
  return live;
}

// ---- 대조

// 점이 없어도 tailnet 이름이나 Tailscale 주소를 옮긴 것일 수 있는 꼴. 점과 콜론은 NAME_RE가 막는다.
const TAILNET_RE = /ts-net|(^|-)tail[0-9a-f]{4,}|(^|-)100(-\d{1,3}){3}(-|$)|fd7a-?115c/;
const shown = (name: string) => name.split("/").every((p) => NAME_RE.test(p) && !TAILNET_RE.test(p));
const show = (name: string) => (shown(name) ? name : null);
const showSource = (s: Source) => (s.type === "path" ? { ...s, path: PATH_RE.test(s.path) ? s.path : null } : { ...s, chart: show(s.chart) });

// 이 저장소도 ownerReferences도 말해 주지 않지만 만든 이가 정해진 것. 이름의 꼴로만 가르므로 그 꼴로 남은 옛 프록시는 여기서 드러나지 않는다.
const MADE_OUTSIDE: { kind: Kind; namespace: string; name: RegExp; reason: Reason }[] = [
  { kind: "Deployment", namespace: "kube-system", name: /^(coredns|local-path-provisioner)$/, reason: "k3s" },
  // k3s의 servicelb가 LoadBalancer Service마다 만든다.
  { kind: "DaemonSet", namespace: "kube-system", name: /^svclb-.+-[0-9a-f]{8}$/, reason: "k3s" },
  // operator가 노출한 Ingress·Service마다 만든다. 부모가 다른 네임스페이스에 있어 ownerReferences를 달지 못한다.
  { kind: "StatefulSet", namespace: "tailscale", name: /^ts-.+-[a-z0-9]{5}$/, reason: "tailscale_operator" },
];

type Expected = { kind: Kind; namespace: string; name: string; application: string; declaredBy: AppRef };

// 지도에서 이 클러스터에 있어야 하는 것. DB와 PVC는 앱과 데이터 양쪽 항목에 실려 있어 한 번만 센다.
function expectedOf(entries: AppEntry[]): { expected: Map<string, Expected>; excluded: Report["excluded"] } {
  const expected = new Map<string, Expected>();
  const excluded = new Map<string, Report["excluded"][number]>();
  for (const a of entries) {
    const r = a.resources;
    if (r.state === "unknown") continue;
    const own: AppRef = { state: "known", application: a.application };
    const add = (kind: string, namespace: string, name: string, declaredBy: AppRef) => {
      const skipped = kind === "Job" ? "job" : kind === "Service" ? "service" : null;
      const key = refKey(kind, namespace, name);
      if (skipped) excluded.set(key, { kind, namespace, name, reason: skipped });
      else expected.set(key, { kind: kind as Kind, namespace, name, declaredBy, application: declaredBy.state === "known" ? declaredBy.application : a.application });
    };
    for (const w of r.workloads) add(w.kind, w.namespace, w.name, own);
    for (const p of r.postgres) add(p.database === null ? "Cluster" : "Database", p.namespace, p.database === null ? p.cluster : `${p.cluster}/${p.database}`, p.declaredBy);
    for (const v of r.valkey) add("Service", v.namespace, v.service, v.declaredBy);
    for (const c of r.volumeClaims) add("PersistentVolumeClaim", c.namespace, c.name, c.declaredBy);
  }
  return { expected, excluded: [...excluded.values()] };
}

const canon = (xs: unknown[]) => xs.map((x) => JSON.stringify(x)).sort().join();
const sourceKey = (s: Source) => (s.type === "path" ? [s.type, s.path, s.revision] : [s.type, s.chart]);

export function compareMap(map: OliveMap, cluster: string, lists: unknown): Report {
  const entries = map.applications.filter((a) => a.clusters.includes(cluster));
  if (entries.length === 0) throw new Error("지도에 없는 클러스터다");
  const live = readLists(lists);
  const { expected, excluded } = expectedOf(entries);
  const out: Report = { version: 1, cluster, verdict: "match", compared: [], onlyInMap: [], onlyInCluster: [], different: [], excluded, unread: live.unread };
  const read = (kind: Kind) => !live.unread.some((u) => u.kind === kind && u.reason !== "owner");
  const unowned = (kind: Kind) => {
    if (!live.unread.some((u) => u.kind === kind)) live.unread.push({ kind, reason: "owner" });
  };
  const managers = (key: string) => live.apps.filter((a) => a.manages?.has(key)).map((a) => a.name);
  // 이 Application이 무엇을 관리하는지 읽었는지. 클러스터에 그 Application이 없으면 없다는 것을 읽은 것이다.
  const manages = (app: string) => read("Application") && live.apps.every((a) => a.name !== app || a.manages !== null);

  // Application은 root가 선언하거나 ApplicationSet이 만든다. root 자신은 사람이 올려 아무도 관리하지 않는다.
  const root = entries.find((a) => a.kind === "root");
  const rootNs = root?.namespaces ?? [];
  const liveApps = new Map(live.apps.map((a) => [rootNs.includes(a.namespace) ? a.name : `${a.namespace}/${a.name}`, a]));
  for (const a of read("Application") ? entries : []) {
    const [is, at] = [liveApps.get(a.application), { kind: "Application", namespace: rootNs[0] ?? null, name: a.application }];
    if (!is) {
      out.onlyInMap.push({ ...at, application: a.application });
      continue;
    }
    const differs = (field: string, want: unknown, got: unknown) => out.different.push({ ...at, field, map: want, cluster: got });
    if (canon(a.sources.map(sourceKey)) !== canon(is.sources.map(sourceKey))) differs("sources", a.sources, is.sources.map(showSource));
    if (is.destination.namespace !== null && !a.namespaces.includes(is.destination.namespace)) differs("destination.namespace", a.namespaces, show(is.destination.namespace));
    if (!is.destination.local) differs("destination.cluster", "in-cluster", "other");
    const want = { root: [], platform: [root?.application], app: ["ApplicationSet/apps"], data: ["ApplicationSet/data"] }[a.kind];
    const got = is.appSet === null ? managers(refKey("Application", is.namespace, is.object)) : [`ApplicationSet/${is.appSet}`];
    if (is.appSet === null && root && !manages(root.application)) unowned("Application");
    else if (canon(want) !== canon(got)) differs("owner", want, got.map(show));
  }
  const names = new Set(entries.map((a) => a.application));
  for (const [key, a] of liveApps) if (!names.has(key)) out.onlyInCluster.push({ kind: "Application", namespace: show(a.namespace), name: show(a.name), application: null });

  const items = new Map(live.items.map((i) => [refKey(i.kind, i.namespace, i.name), i]));
  // StatefulSet의 volumeClaimTemplates로 생긴 PVC는 Argo CD가 관리하는 목록에 없다.
  const templated = (e: Expected) => e.kind === "PersistentVolumeClaim" && [...expected.values()].some((s) => s.kind === "StatefulSet" && s.namespace === e.namespace && e.name.replace(/-\d+$/, "").endsWith(`-${s.name}`));
  for (const [key, e] of expected) {
    if (!read(e.kind)) continue;
    const [is, at] = [items.get(key), { kind: e.kind, namespace: e.namespace, name: e.name }];
    if (!is) out.onlyInMap.push({ ...at, application: e.application });
    else if (e.declaredBy.state === "known" && !templated(e)) {
      const got = managers(refKey(is.kind, is.namespace, is.object));
      if (canon(got) === canon([e.application])) continue;
      if (manages(e.application)) out.different.push({ ...at, field: "owner", map: [e.application], cluster: got.map(show) });
      else unowned(e.kind);
    }
  }
  const external = new Set(entries.filter((a) => a.resources.state !== "known").map((a) => a.application));
  for (const [key, i] of items) {
    if (expected.has(key)) continue;
    const at = { kind: i.kind, namespace: show(i.namespace), name: show(i.name) };
    const by = managers(refKey(i.kind, i.namespace, i.object));
    const outside = MADE_OUTSIDE.find((m) => m.kind === i.kind && m.namespace === i.namespace && m.name.test(i.name));
    // DB는 컨트롤러가 만드는 것이 아니라 선언하는 것이다. 주인이 있어도 지도에 없으면 어긋남이다.
    if (i.controlled && i.kind !== "Cluster" && i.kind !== "Database") out.excluded.push({ ...at, reason: "controller" });
    else if (by.length > 0 && by.every((a) => external.has(a))) out.excluded.push({ ...at, reason: "external_chart" });
    else if (outside && by.length === 0) out.excluded.push({ ...at, reason: outside.reason });
    // 외부 차트의 Application이 만들었을 수 있는데 그 목록을 읽지 못했다.
    else if (by.length === 0 && [...external].some((a) => !manages(a))) unowned(i.kind);
    else out.onlyInCluster.push({ ...at, application: by.length === 1 ? show(by[0]) : null });
  }
  for (const kind of ALL.filter(read)) {
    out.compared.push({ kind, map: kind === "Application" ? entries.length : [...expected.values()].filter((e) => e.kind === kind).length, cluster: kind === "Application" ? live.apps.length : live.items.filter((i) => i.kind === kind).length });
  }
  const order = (a: object, b: object) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
  for (const list of [out.onlyInMap, out.onlyInCluster, out.different, out.excluded, out.unread]) list.sort(order);
  out.verdict = out.onlyInMap.length + out.onlyInCluster.length + out.different.length > 0 ? "mismatch" : out.unread.length > 0 ? "unknown" : "match";
  return out;
}

// ---- 진입점

const LIST_COMMAND = `for k in ${ALL.map((k) => `${k}=${[KINDS[k].plural, KINDS[k].group].filter(Boolean).join(".")}`).join(" ")}; do
  kubectl get "\${k#*=}" -A -o json | jq "{\${k%%=*}: .}"
done | jq -s add | bun tools/olive-map/compare.ts <지도 파일> <클러스터>`;

if (import.meta.main) {
  const [mapFile, cluster, listFile, ...rest] = process.argv.slice(2);
  if (!mapFile || !cluster || rest.length > 0 || process.argv.slice(2).some((a) => a.startsWith("-"))) {
    console.error(`사용: bun tools/olive-map/compare.ts <지도 파일> <클러스터> [<목록 파일>]

목록은 이렇게 만든다. 원본에는 env와 주석이 들어 있으니 파일로 남기지 않는다.

${LIST_COMMAND}`);
    process.exit(2);
  }
  // 파서의 오류 글에는 입력의 조각이 실릴 수 있어 옮기지 않는다.
  const readJson = (what: string, from: string | number): unknown => {
    try {
      return JSON.parse(readFileSync(from, "utf8"));
    } catch {
      throw new Error(`${what}을 JSON으로 읽지 못했다`);
    }
  };
  try {
    const map = readJson("지도 파일", mapFile);
    const errors = shapeErrors(map, null);
    if (errors.length > 0) throw new Error(`지도가 허용한 모양이 아니다:\n${errors.join("\n")}`);
    const report = compareMap(map as OliveMap, cluster, readJson("목록", listFile ?? 0));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    console.error(`${{ match: "일치", mismatch: "어긋남", unknown: "모름" }[report.verdict]}: 지도에만 ${report.onlyInMap.length}, 클러스터에만 ${report.onlyInCluster.length}, 값이 다름 ${report.different.length}, 따로 센 것 ${report.excluded.length}, 읽지 못한 종류 ${report.unread.length}`);
    process.exitCode = EXIT[report.verdict];
  } catch (e) {
    console.error(`모름: ${(e as Error).message}`);
    process.exitCode = EXIT.unknown;
  }
}
