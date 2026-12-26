// 올리브의 지도(tools/olive-map/generate.ts)가 저장소에서 만들어지고, 허용한 칸만 담고, 저장소와 같은지.
// 지도는 커밋하지 않으므로 맞출 사본이 없다. 대신 만든 지도를 생성기가 읽지 않은 쪽(렌더된 vmalert ConfigMap, 렌더 대상 목록)과 견준다.
import { type MapInput, type OliveMap, attribute, buildMap, clustersOf, evidence, mapText, repoInput, shapeErrors } from "../olive-map/generate";
import { type Violation, parseAll, readText } from "./lib";
import { parseRendered } from "./render";

const RULE = "olive-map";
const FIXTURES = "tools/ci/fixtures/olive-map";

export function compareErrors(map: OliveMap, input: MapInput): string[] {
  const out: string[] = [];
  const at = (cluster: string) => map.applications.filter((a) => a.clusters.includes(cluster));
  const clusters = new Set<string>();
  for (const { origin } of input.targets) {
    const m = /^(?:(app|data):)?([^:[]+)\[([^\]]+)\](?::(.+))?$/.exec(origin);
    if (!m) continue;
    const [, kind, name, cluster, path] = m;
    clusters.add(cluster);
    const hit = kind ? at(cluster).some((a) => a.kind === kind && a.valueFiles.includes(`${kind === "app" ? "apps" : "data"}/${name}/values.yaml`)) : at(cluster).some((a) => a.application === name && a.sources.some((s) => s.type === "path" && s.path === path));
    if (!hit) out.push(`렌더한 ${origin}이 지도에 없다`);
  }
  for (const c of clusters) {
    const names = at(c).map((a) => a.application);
    for (const n of new Set(names)) if (names.filter((x) => x === n).length > 1) out.push(`${c}의 Application ${n}이 지도에 두 번 있다. (application, cluster)로 고르지 못한다`);
  }
  // vmalert가 실제로 읽는 것은 이 ConfigMap이다. 생성기는 규칙 파일을 읽는다.
  const loaded = new Set(input.docs.filter((d) => /\[[^\]]+\]:/.test(d.origin) && d.obj.kind === "ConfigMap" && /^vmalert-rules(-|$)/.test(d.obj.metadata?.name))
    .flatMap((d) => Object.values(d.obj.data ?? {})).flatMap((t) => parseAll(String(t))).flatMap((d) => d?.groups ?? []).flatMap((g: any) => g.rules ?? []).flatMap((r: any) => (r.alert ? [r.alert as string] : [])));
  if (loaded.size === 0) out.push("렌더에서 vmalert-rules의 경보를 찾지 못했다(찾는 이름이 깨졌을 수 있다)");
  const mapped = map.alerts.map((a) => a.alert);
  for (const a of loaded) if (!mapped.includes(a)) out.push(`배포되는 경보 ${a}가 지도에 없다`);
  for (const a of mapped) if (!loaded.has(a)) out.push(`지도의 경보 ${a}가 배포되지 않는다`);
  return out;
}

const bad = (where: string, messages: string[]): Violation[] => messages.map((message) => ({ rule: RULE, where, message }));

export function checkOliveMap(): Violation[] {
  const input = repoInput();
  const map = buildMap(input);
  const flipped: MapInput = { ...input, targets: input.targets.toReversed(), docs: input.docs.toReversed(), rules: input.rules.toReversed(), files: input.files.toReversed() };
  const out = [...shapeErrors(map, input.files), ...compareErrors(map, input), ...(mapText(buildMap(flipped)) === mapText(map) ? [] : ["읽는 순서를 뒤집으면 다른 지도가 나온다"])];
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
