// 올리브의 지도(tools/olive-map/generate.ts)가 저장소에서 만들어지고, 허용한 칸만 담고, 저장소와 같은지.
// 지도는 커밋하지 않으므로 맞출 사본이 없다. 대신 만든 지도를 여기서 따로 뽑은 것(렌더된 Application과 렌더 대상, vmalert ConfigMap)과 클러스터마다 견준다.
import { join, relative } from "node:path";
import { type MapInput, type OliveMap, appLabel, attribute, buildMap, clustersOf, evidence, mapText, repoInput, severityOf, shapeErrors } from "../olive-map/generate";
import { type Violation, effectiveSources, parseAll, readText } from "./lib";
import { expand } from "./policy";
import { parseRendered } from "./render";

const RULE = "olive-map";
const FIXTURES = "tools/ci/fixtures/olive-map";

type Facts = { kind: string; sources: string[]; valueFiles: string[] };

// 저장소가 그 클러스터에 두는 Application. 생성기를 부르지 않고 렌더된 선언과 등록된 앱·데이터의 렌더 대상에서 따로 뽑는다.
function wanted(input: MapInput): Map<string, Map<string, Facts>> {
  const tracked = new Set(input.files);
  const out = new Map<string, Map<string, Facts>>();
  const add = (cluster: string, name: string, facts: Facts) => out.set(cluster, (out.get(cluster) ?? new Map()).set(name, facts));
  for (const d of expand(input.docs)) {
    const root = /^platform\/root\/root-(.+)\.yaml$/.exec(d.origin)?.[1];
    const cluster = root ?? clusterOf(d.origin);
    if (!cluster || d.obj.kind !== "Application") continue;
    const sources = effectiveSources(d.obj.spec);
    const files = sources.filter((s) => s.path).flatMap((s) => [...(s.helm?.valueFiles ?? []).map((f: string) => relative("", join(s.path, f))), ...[relative("", join(s.path, "values.yaml"))].filter((f) => tracked.has(f))]);
    add(cluster, d.obj.metadata.name, { kind: root ? "root" : "platform", sources: sources.map((s) => (s.path ? relative("", s.path) : s.chart)), valueFiles: files });
  }
  for (const { origin } of input.targets) {
    const m = /^(app|data):([^[]+)\[([^\]]+)\]$/.exec(origin);
    if (!m) continue;
    const [, kind, name, cluster] = m;
    if (kind === "app") add(cluster, name, { kind, sources: ["platform/charts/app"], valueFiles: ["values.yaml", "image.yaml"].map((f) => `apps/${name}/${f}`).filter((f) => tracked.has(f)) });
    else add(cluster, `${name}-data`, { kind, sources: ["platform/charts/app-data"], valueFiles: [`data/${name}/values.yaml`] });
  }
  return out;
}

// "이름[클러스터]:경로" 꼴의 렌더 대상이 속한 클러스터. 차트의 시험 렌더에는 없다.
const clusterOf = (origin: string): string | undefined => /^[^:[]+\[([^\]]+)\]:/.exec(origin)?.[1];
const same = (a: string[], b: string[]) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

export function compareErrors(map: OliveMap, input: MapInput): string[] {
  const found = new Map<string, string[]>();
  const note = (cluster: string, message: string) => found.set(message, [...(found.get(message) ?? []), cluster]);
  const want = wanted(input);
  for (const cluster of new Set([...want.keys(), ...map.applications.flatMap((a) => a.clusters)])) {
    const here = want.get(cluster) ?? new Map<string, Facts>();
    const got = map.applications.filter((a) => a.clusters.includes(cluster));
    for (const name of here.keys()) if (!got.some((a) => a.application === name)) note(cluster, `지도에 빠진 Application: ${appLabel(name)}`);
    for (const name of new Set(got.map((a) => a.application))) {
      const entries = got.filter((a) => a.application === name);
      const facts = here.get(name);
      if (!facts) note(cluster, `저장소에 없는 Application: ${appLabel(name)}`);
      // (application, cluster)로 고르지 못한다.
      else if (entries.length > 1) note(cluster, `지도에 두 번 있는 Application: ${appLabel(name)}`);
      else {
        const [a] = entries;
        if (a.kind !== facts.kind) note(cluster, `kind가 저장소와 다른 Application: ${appLabel(name)}`);
        if (!same(a.sources.map((s) => (s.type === "path" ? s.path : s.chart)), facts.sources)) note(cluster, `source가 저장소와 다른 Application: ${appLabel(name)}`);
        if (!same(a.valueFiles, facts.valueFiles)) note(cluster, `값 파일이 저장소와 다른 Application: ${appLabel(name)}`);
      }
    }
  }
  // vmalert가 실제로 읽는 것은 이 ConfigMap이다. 생성기는 규칙 파일을 읽는다.
  const loaded = new Map<string, Map<string, string>>();
  for (const d of expand(input.docs)) {
    const cluster = clusterOf(d.origin);
    if (!cluster || d.obj.kind !== "ConfigMap" || !/^vmalert-rules(-|$)/.test(d.obj.metadata?.name)) continue;
    const alerts = loaded.get(cluster) ?? new Map<string, string>();
    for (const g of Object.values(d.obj.data ?? {}).flatMap((t) => parseAll(String(t))).flatMap((f) => f?.groups ?? [])) for (const r of g.rules ?? []) if (r.alert) alerts.set(r.alert, severityOf(g, r));
    if (alerts.size > 0) loaded.set(cluster, alerts);
  }
  const mapped = new Map(map.alerts.map((a) => [a.alert, a.severity]));
  for (const [cluster, alerts] of loaded) {
    for (const [name, severity] of alerts) {
      if (!mapped.has(name)) note(cluster, `지도에 빠진 경보: ${name}`);
      else if (mapped.get(name) !== severity) note(cluster, `심각도가 배포되는 규칙과 다른 경보: ${name}`);
    }
    for (const name of mapped.keys()) if (!alerts.has(name)) note(cluster, `배포되지 않는 경보: ${name}`);
  }
  return [...(loaded.size === 0 ? ["렌더에서 vmalert-rules의 경보를 찾지 못했다(찾는 이름이 깨졌을 수 있다)"] : []), ...[...found].map(([message, clusters]) => `${message}(${clusters.join(", ")})`)];
}

const bad = (where: string, messages: string[]): Violation[] => messages.map((message) => ({ rule: RULE, where, message }));

export function checkOliveMap(): Violation[] {
  const input = repoInput();
  const map = buildMap(input);
  const flipped: MapInput = { ...input, targets: input.targets.toReversed(), docs: input.docs.toReversed(), rules: input.rules.toReversed(), files: input.files.toReversed() };
  const shape = shapeErrors(map, input.files);
  // 꼴이 어긋난 지도는 견주지 않는다. 대조의 오류 글은 지도에 든 이름을 옮겨 적는다.
  const out = [...(shape.length > 0 ? shape : compareErrors(map, input)), ...(mapText(buildMap(flipped)) === mapText(map) ? [] : ["읽는 순서를 뒤집으면 다른 지도가 나온다"])];
  const count = (f: (a: OliveMap["alerts"][number]) => boolean) => map.alerts.filter(f).length;
  console.log(`Application 항목 ${map.applications.length}개, 경보 ${map.alerts.length}개(앱을 아는 것 ${count((a) => a.application.state === "known")}개), ${new TextEncoder().encode(mapText(map)).length}바이트`);
  return bad("tools/olive-map/generate.ts", out);
}

// tracked: set의 경로를 추적된 파일로 친다. 그래야 추적 여부가 아니라 글자의 꼴로 거절하는지 보인다.
type Edit = { at: (string | number)[]; set?: unknown; remove?: true; copy?: true; tracked?: true; match: string | string[] };
type InputEdit = { origin: string; from: string; to: string; throws?: string; hide?: string; alert?: string; want?: string };

// at이 가리키는 자리를 바꾸거나 지우거나 한 번 더 넣은 사본.
function edited(map: OliveMap, e: Edit): OliveMap {
  const copy = JSON.parse(JSON.stringify(map));
  const parent = e.at.slice(0, -1).reduce((o, k) => o[k], copy);
  const last = e.at.at(-1)!;
  if (e.remove) parent.splice(last as number, 1);
  else if (e.copy) parent.push(parent[last]);
  else parent[last] = e.set;
  return copy;
}

// repo.yaml은 작은 가짜 저장소와 그 지도의 기대값, cases.yaml은 그 저장소에서 경보의 앱을 정하는 사례, 지도를 하나씩 망가뜨린 사례, 입력을 바꾼 사례다.
export function checkOliveMapFixtures(): Violation[] {
  const repo = parseAll(readText(`${FIXTURES}/repo.yaml`))[0];
  const cases = parseAll(readText(`${FIXTURES}/cases.yaml`))[0] as { applications: { expr: string; want: string }[]; shape: Edit[]; compare: Edit[]; inputs: InputEdit[] };
  const out: string[] = [];
  const inputOf = (targets: any[]): MapInput => {
    const parsed = targets.map((t) => parseRendered(t.origin, t.text, t.ns));
    for (const v of parsed.flatMap((p) => p.violations)) out.push(`렌더가 받지 않는 입력이다: ${v.where}: ${v.message}`);
    return { targets, docs: parsed.flatMap((p) => p.docs), rules: repo.rules, files: repo.files };
  };
  const input = inputOf(repo.targets);
  const map = buildMap(input);
  const [got, want] = [mapText(map), `${JSON.stringify(repo.want, null, 2)}\n`].map((t) => t.split("\n"));
  const i = got.findIndex((l, n) => l !== want[n]);
  if (i >= 0 || got.length !== want.length) out.push(`지도가 기대와 다르다(${i + 1}째 줄): ${got.slice(i, i + 4).join(" ")} / 기대 ${want.slice(i, i + 4).join(" ")}`);
  for (const s of repo.absent) {
    if (!JSON.stringify(input.targets).includes(s) && !JSON.stringify(input.rules).includes(s)) out.push(`absent의 ${s}가 입력에 없다. 새는지 보지 못한다`);
    if (mapText(map).includes(s)) out.push(`지도에 ${s}가 실렸다`);
  }
  for (const e of [...shapeErrors(map, input.files), ...compareErrors(map, input)]) out.push(`대조군이 걸렸다: ${e}`);
  const refText = (ref: OliveMap["alerts"][number]["application"]) => (ref.state === "known" ? ref.application : `? ${ref.reason}`);
  const found = clustersOf(input).map(evidence);
  for (const c of cases.applications) {
    const is = refText(attribute(c.expr, found));
    if (is !== c.want) out.push(`${c.expr}: ${is}(기대 ${c.want})`);
  }
  for (const [name, list, check] of [["shape", cases.shape, (m: OliveMap, e: Edit) => shapeErrors(m, e.tracked ? [...input.files, e.set as string] : input.files)], ["compare", cases.compare, (m: OliveMap) => compareErrors(m, input)]] as const) {
    for (const e of list) {
      const errors = check(edited(map, e), e);
      const match = [e.match].flat();
      if (errors.length !== match.length || !match.every((m) => errors.some((x) => x.includes(m)))) out.push(`${name} ${e.at.join(".")}: "${match.join(" / ")}"만 걸려야 한다(걸린 것: ${errors.join(" / ") || "없음"})`);
      // 대조의 오류 글은 꼴을 통과한 지도의 이름을 적는다.
      if (name === "shape" && typeof e.set === "string" && errors.some((x) => x.includes(e.set as string))) out.push(`${name} ${e.at.join(".")}: 오류 글에 걸린 값이 실렸다`);
    }
  }
  for (const e of cases.inputs) {
    const at = `inputs ${e.origin} ${e.to}`;
    if (repo.targets.filter((t: any) => t.origin === e.origin && t.text.includes(e.from)).length !== 1) {
      out.push(`${at}: 바꿀 글이 입력에 없다`);
      continue;
    }
    let got: string;
    try {
      const changed = buildMap(inputOf(repo.targets.map((t: any) => (t.origin === e.origin ? { ...t, text: t.text.replace(e.from, () => e.to) } : t))));
      got = e.alert ? refText(changed.alerts.find((a) => a.alert === e.alert)!.application) : "지도가 나왔다";
    } catch (x) {
      got = (x as Error).message;
    }
    if (e.throws ? !got.includes(e.throws) : got !== e.want) out.push(`${at}: ${got}(기대 ${e.throws ?? e.want})`);
    if (e.hide && got.includes(e.hide)) out.push(`${at}: 오류 글에 걸린 값이 실렸다`);
  }
  console.log(`경보의 앱 사례 ${cases.applications.length}건, 망가뜨린 지도 ${cases.shape.length + cases.compare.length}건, 바꾼 입력 ${cases.inputs.length}건`);
  return bad(FIXTURES, out);
}
