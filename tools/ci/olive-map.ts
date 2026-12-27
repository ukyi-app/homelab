// 올리브의 지도(tools/olive-map/generate.ts)가 저장소에서 만들어지고, 허용한 칸만 담고, 저장소와 같은지.
// 지도는 커밋하지 않으므로 맞출 사본이 없다. 대신 만든 지도를 여기서 따로 뽑은 것(렌더된 Application과 렌더 대상, vmalert ConfigMap)과 클러스터마다 견준다.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type Report, compareMap } from "../olive-map/compare";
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

// 대조의 결과를 한 줄에 하나로 편다. 칸이 늘어도 빠뜨리지 않게 이름 뒤의 칸은 있는 그대로 잇는다.
function reportLines({ version: _version, cluster: _cluster, verdict, compared, ...lists }: Report): string[] {
  const rows = Object.entries(lists).flatMap(([section, list]) => list.map((e: any) => {
    const { kind, namespace, name, ...rest } = e;
    const tail = Object.entries(rest).map(([k, v]) => (k === "map" || k === "cluster" ? JSON.stringify(v) : String(v)));
    return [section, kind, ...("name" in e ? [`${namespace}/${name}`] : []), ...tail].join(" ");
  }));
  return [`verdict ${verdict}`, ...compared.map((c) => `compared ${c.kind} ${c.map} ${c.cluster}`), ...rows];
}

// cluster.yaml: 가짜 클러스터의 목록을 repo.yaml의 prod 지도와 견준다. 실제 클러스터에는 붙지 않는다.
function clusterErrors(map: OliveMap): string[] {
  const { lists, absent, want, cases } = parseAll(readText(`${FIXTURES}/cluster.yaml`))[0];
  const out: string[] = [];
  // 같은 줄이 둘일 수 있어 개수까지 센다.
  const minus = (a: string[], b: string[]) => b.reduce((left, x) => (left.includes(x) ? left.toSpliced(left.indexOf(x), 1) : left), a);
  const expectLines = (at: string, got: string[], expected: string[]) => {
    const [extra, lost] = [minus(got, expected), minus(expected, got)];
    if (extra.length + lost.length > 0) out.push(`cluster ${at}: 더 나온 줄 [${extra.join(" / ")}], 나오지 않은 줄 [${lost.join(" / ")}]`);
  };
  const leaks = (at: string, text: string, hidden: string[]) => {
    for (const s of hidden) if (text.includes(s)) out.push(`cluster ${at}: 결과에 ${s}가 실렸다`);
  };
  for (const s of absent) if (!JSON.stringify(lists).includes(s)) out.push(`cluster absent의 ${s}가 목록에 없다. 새는지 보지 못한다`);
  const base = compareMap(map, "prod", lists);
  expectLines("대조군", reportLines(base), want);
  leaks("대조군", JSON.stringify(base), absent);
  const changed = (from: unknown, edits: any[]) => {
    const copy = JSON.parse(JSON.stringify(from));
    for (const e of edits) {
      const parent = e.at.slice(0, -1).reduce((o: any, k: string | number) => o[k], copy);
      const last = e.at.at(-1);
      if (e.remove) parent.splice(last, 1);
      else if (e.push) parent[last].push(e.push);
      else parent[last] = e.set;
    }
    return copy;
  };
  for (const c of cases) {
    let text: string;
    try {
      const report = compareMap(changed(map, c.map ?? []), "prod", changed(lists, c.edits));
      text = JSON.stringify(report);
      const lines = reportLines(report);
      if (c.throws) out.push(`cluster ${c.name}: 멈추지 않았다`);
      else expectLines(c.name, [...minus(lines, want), ...minus(want, lines).map((l) => `-${l}`)], c.want);
    } catch (x) {
      text = (x as Error).message;
      if (!c.throws || !text.includes(c.throws)) out.push(`cluster ${c.name}: ${text}`);
    }
    leaks(c.name, text, [...absent, ...[c.hide ?? []].flat()]);
  }
  // 부르는 쪽은 종료 코드로 판정을 가른다. 종료 코드 하나에 까닭이 여럿이라 글까지 보고, 거부의 글은 입력이 덧붙지 않게 전체를 견준다.
  const dir = mkdtempSync(join(tmpdir(), "olive-map-"));
  try {
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    };
    const mapFile = file("map.json", mapText(map));
    const all = JSON.stringify(lists);
    const named = (name: string) => JSON.stringify(changed(lists, cases.find((c: any) => c.name === name).edits));
    const runs: { name: string; code: number; args: string[]; stdin: string; verdict?: string; says: string }[] = [
      { name: "일치", code: 0, args: [mapFile, "prod"], stdin: all, verdict: "match", says: "일치: 지도에만 0, 클러스터에만 0, 값이 다름 0, 따로 센 것 8, 읽지 못한 종류 0" },
      { name: "어긋남", code: 3, args: [mapFile, "prod"], stdin: named("지도에만 있음"), verdict: "mismatch", says: "어긋남: 지도에만 1, 클러스터에만 0, 값이 다름 0, 따로 센 것 8, 읽지 못한 종류 0" },
      { name: "모름", code: 4, args: [mapFile, "prod"], stdin: named("종류가 빠짐"), verdict: "unknown", says: "모름: 지도에만 0, 클러스터에만 0, 값이 다름 0, 따로 센 것 7, 읽지 못한 종류 1" },
      { name: "JSON이 아닌 목록", code: 4, args: [mapFile, "prod"], stdin: "{ broken-input", says: "모름: 목록을 JSON으로 읽지 못했다" },
      { name: "객체가 아닌 목록", code: 4, args: [mapFile, "prod"], stdin: "[]", says: "모름: 목록이 종류를 열쇠로 하는 JSON 객체가 아니다" },
      { name: "읽지 않는 종류", code: 4, args: [mapFile, "prod"], stdin: named("읽지 않는 종류"), says: "모름: 목록에 읽지 않는 종류가 있다. 받는 종류: Application, Deployment, StatefulSet, DaemonSet, CronJob, PersistentVolumeClaim, Cluster, Database" },
      { name: "JSON이 아닌 지도", code: 4, args: [file("broken.json", "{ broken-input"), "prod"], stdin: all, says: "모름: 지도 파일을 JSON으로 읽지 못했다" },
      { name: "모르는 칸이 있는 지도", code: 4, args: [file("extra.json", JSON.stringify({ ...map, "host.internal.example": 0 })), "prod"], stdin: all, says: "모름: 지도가 허용한 모양이 아니다(1건)" },
      { name: "목록이 아닌 지도의 칸", code: 4, args: [file("shape.json", JSON.stringify({ version: 1, applications: {}, alerts: [] })), "prod"], stdin: all, says: "모름: 지도가 허용한 모양이 아니다(1건)" },
      { name: "지도에 없는 클러스터", code: 4, args: [mapFile, "gone"], stdin: all, says: "모름: 지도에 없는 클러스터다" },
      { name: "모르는 인자", code: 2, args: [mapFile, "prod", "--all"], stdin: "", says: "사용: bun tools/olive-map/compare.ts <지도 파일> <클러스터> [<목록 파일>]" },
    ];
    for (const { name, code, args, stdin, verdict, says } of runs) {
      const p = Bun.spawnSync(["bun", "tools/olive-map/compare.ts", ...args], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
      // 판정이 없을 때는 표준 출력에 아무것도 내지 않는다.
      const got = p.stdout.length === 0 ? undefined : JSON.parse(p.stdout.toString()).verdict;
      if (p.exitCode !== code || got !== verdict) out.push(`cluster 진입점 ${name}: 종료 ${p.exitCode}, 판정 ${got}(기대 ${code}, ${verdict})`);
      // 사용법은 뒤에 목록을 만드는 명령이 이어져 첫 줄만 본다.
      const said = code === 2 ? p.stderr.toString().split("\n")[0] : p.stderr.toString().trimEnd();
      if (said !== says) out.push(`cluster 진입점 ${name}: 표준 오류가 "${said}"다(기대 "${says}")`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`클러스터 대조 사례 ${cases.length}건`);
  return out;
}

// repo.yaml은 작은 가짜 저장소와 그 지도의 기대값, cases.yaml은 그 저장소에서 경보의 앱을 정하는 사례, 지도를 하나씩 망가뜨린 사례, 입력을 바꾼 사례다. cluster.yaml은 clusterErrors가 읽는다.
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
  out.push(...clusterErrors(map));
  console.log(`경보의 앱 사례 ${cases.applications.length}건, 망가뜨린 지도 ${cases.shape.length + cases.compare.length}건, 바꾼 입력 ${cases.inputs.length}건`);
  return bad(FIXTURES, out);
}
