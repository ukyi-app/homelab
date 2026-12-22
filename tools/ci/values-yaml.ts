// Helm이 값으로 읽는 YAML 파일을 CI의 파서(Bun, YAML 1.2)도 같은 값으로 읽는지(단계 values yaml).
// Helm의 파서는 YAML 1.1의 표기도 읽는다. 따옴표 없는 on·yes·y는 Helm에서 참이고 CI에서는 글이며, 010은 Helm에서 8이고 CI에서는 10이다.
// CI의 여러 검사가 값 파일을 직접 읽어 무엇이 켜졌는지 정하므로(platform/root/values-*.yaml), 갈라진 값 하나로 그 검사가 실제 렌더와 다른
// 클러스터를 본다. 검사마다 막지 않고 파일을 여기서 거절한다.
//
// 표기 목록을 적어 원문을 훑지 않고 두 파서의 결과를 견준다. 따옴표 붙은 "on", 여러 줄 글 안의 on, 이름의 일부(on-call)는 두 파서가 같은 글로
// 읽어 걸리지 않고, 목록에 없는 갈라짐(8진수, 1_000, 키 자리의 on)도 드러난다.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Violation, mustRun, tempDir } from "./lib";

// Helm과 CI가 함께 읽는 파일: 값 파일, 차트 시험 값, 앱·데이터 값, 차트가 .Files.Get으로 읽는 표.
export const HELM_YAML_FILES = [
  ":(glob)platform/**/values*.yaml",
  ":(glob)platform/**/ci/*.yaml",
  "apps/*/values.yaml",
  "apps/*/image.yaml",
  "data/*/values.yaml",
  "platform/olive/targets.yaml",
  "platform/root/files/front-door-clusters.yaml",
];

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown) => (v === undefined ? "없음" : JSON.stringify(v));

type Diff = { path: string; helm: unknown; ci: unknown };
function diff(path: string, helm: unknown, ci: unknown): Diff[] {
  if (isMap(helm) && isMap(ci)) return [...new Set([...Object.keys(ci), ...Object.keys(helm)])].flatMap((k) => diff(path === "" ? k : `${path}.${k}`, helm[k], ci[k]));
  if (Array.isArray(helm) && Array.isArray(ci) && helm.length === ci.length) return ci.flatMap((x, i) => diff(`${path}[${i}]`, helm[i], x));
  return Object.is(helm, ci) ? [] : [{ path, helm, ci }];
}

// 파일마다 두 파서의 결과가 갈라지는 자리. 파일을 임시 차트에 넣고 Helm의 fromYaml로 읽게 한다(-f 값 파일과 같은 파서).
export function yamlDiffs(files: { path: string; text: string }[]): Map<string, Diff[]> {
  const dir = tempDir("values-yaml");
  mkdirSync(join(dir, "in"));
  mkdirSync(join(dir, "templates"));
  writeFileSync(join(dir, "Chart.yaml"), "apiVersion: v2\nname: values-yaml\nversion: 0.0.0\n");
  // 한 줄에 파일 하나를 JSON으로 낸다. 이름은 차례 번호다.
  writeFileSync(join(dir, "templates/out.yaml"), '{{ range $p, $_ := .Files.Glob "in/*" }}\n---\n{{ dict "file" (base $p) "value" ($.Files.Get $p | fromYaml) | toJson }}\n{{ end }}');
  files.forEach((f, i) => writeFileSync(join(dir, "in", String(i)), f.text));
  const helm = new Map<string, unknown>();
  for (const line of mustRun(["helm", "template", "values-yaml", dir]).split("\n")) {
    if (!line.startsWith("{")) continue;
    const r = JSON.parse(line);
    helm.set(r.file, r.value);
  }
  return new Map(
    files.map((f, i) => {
      if (!helm.has(String(i))) throw new Error(`${f.path}: Helm이 읽은 결과가 없다`);
      let ci: unknown;
      try {
        ci = Bun.YAML.parse(f.text) ?? {};
      } catch (e) {
        throw new Error(`${f.path}: CI 파서가 읽지 못한다: ${(e as Error).message}`);
      }
      return [f.path, diff("", helm.get(String(i)), ci)];
    }),
  );
}

export function checkValuesYaml(files: { path: string; text: string }[]): Violation[] {
  return [...yamlDiffs(files)].flatMap(([where, ds]) =>
    ds.map((d) => ({ rule: "values-yaml", where, message: `${d.path || "문서 전체"}: Helm은 ${show(d.helm)}, CI는 ${show(d.ci)}로 읽는다. 참·거짓은 따옴표 없는 true·false로, 글은 따옴표로 감싸 적는다` })),
  );
}
