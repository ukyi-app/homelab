// Helm이 값으로 읽는 YAML 파일을 CI의 파서(Bun, YAML 1.2)도 같은 값으로 읽는지(단계 values yaml).
// Helm의 파서는 YAML 1.1의 표기도 읽는다. 따옴표 없는 on·yes·y는 Helm에서 참이고 CI에서는 글이며, 010은 Helm에서 8이고 CI에서는 10이다.
// CI의 여러 검사가 값 파일을 직접 읽어 무엇이 켜졌는지 정하므로(platform/root/values-*.yaml), 갈라진 값 하나로 그 검사가 실제 렌더와 다른
// 클러스터를 본다. 검사마다 막지 않고 파일을 여기서 거절한다.
//
// 표기 목록을 적어 원문을 훑지 않고 두 파서의 결과를 견준다. 따옴표 붙은 "on", 여러 줄 글 안의 on, 이름의 일부(on-call)는 두 파서가 같은 글로
// 읽어 걸리지 않고, 목록에 없는 갈라짐(8진수, 1_000, 키 자리의 on)도 드러난다.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadValues } from "./render";
import { type Violation, mustRun, tempDir } from "./lib";

// Helm과 CI가 함께 읽는 파일과 읽는 길. 길마다 여러 문서를 다루는 법이 달라 CI 쪽도 그 길의 파서로 읽는다.
//   values: helm -f로 넘기는 값 파일. Helm은 문서를 차례로 겹치고 CI는 loadValues로 읽는다. 이 목록은 꺼 둔 차트의 값까지 보려고 둔다.
//     이름이 이 꼴이 아닌 값 파일은 렌더가 실제로 넘긴 경로(tools/ci/olive.ts renderedValueFiles)에서 더한다.
//   fromYaml: 문서 하나로 읽는 파일. 차트가 .Files.Get | fromYaml로 읽는 표와, render.ts가 문서 하나로 읽는 앱·데이터 값이다. fromYaml은
//     첫 문서만 읽으므로 여러 문서면 갈라진다.
export type Reader = "values" | "fromYaml";
export const HELM_YAML_FILES: Record<Reader, string[]> = {
  values: [":(glob)platform/**/values*.yaml", ":(glob)platform/**/ci/*.yaml"],
  fromYaml: ["apps/*/values.yaml", "apps/*/image.yaml", "data/*/values.yaml", "platform/olive/targets.yaml", "platform/root/files/front-door-clusters.yaml"],
};

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown) => (v === undefined ? "없음" : JSON.stringify(v));

type Diff = { path: string; helm: unknown; ci: unknown };
function diff(path: string, helm: unknown, ci: unknown): Diff[] {
  if (isMap(helm) && isMap(ci)) return [...new Set([...Object.keys(ci), ...Object.keys(helm)])].flatMap((k) => diff(path === "" ? k : `${path}.${k}`, helm[k], ci[k]));
  if (Array.isArray(helm) && Array.isArray(ci) && helm.length === ci.length) return ci.flatMap((x, i) => diff(`${path}[${i}]`, helm[i], x));
  return Object.is(helm, ci) ? [] : [{ path, helm, ci }];
}

export type YamlFile = { path: string; text: string; reader: Reader };

// 파일마다 두 파서의 결과가 갈라지는 자리(files와 같은 차례). path가 비면 문서 전체다.
export function yamlDiffs(files: YamlFile[]): Diff[][] {
  const dir = tempDir("values-yaml");
  const input = join(dir, "input.yaml");
  mkdirSync(join(dir, "files"));
  mkdirSync(join(dir, "templates"));
  writeFileSync(join(dir, "Chart.yaml"), "apiVersion: v2\nname: values-yaml\nversion: 0.0.0\n");
  // 읽은 값을 한 줄 JSON으로 낸다. 값을 v 아래에 두는 이유: Helm이 렌더 결과의 최상위 kind·metadata를 매니페스트로 읽는다.
  const template: Record<Reader, string> = { values: "{{ dict \"v\" .Values | toJson }}", fromYaml: '{{ dict "v" (.Files.Get "files/input.yaml" | fromYaml) | toJson }}' };
  return files.map((f) => {
    writeFileSync(join(dir, "templates/out.yaml"), template[f.reader]);
    writeFileSync(f.reader === "values" ? input : join(dir, "files/input.yaml"), f.text);
    let line: string | undefined;
    try {
      line = mustRun(["helm", "template", "values-yaml", dir, ...(f.reader === "values" ? ["-f", input] : [])]).split("\n").find((l) => l.startsWith("{"));
    } catch (e) {
      throw new Error(`${f.path}: Helm이 읽지 못한다: ${(e as Error).message}`);
    }
    if (line === undefined) throw new Error(`${f.path}: Helm이 읽은 결과가 없다`);
    let ci: unknown;
    try {
      ci = f.reader === "values" ? loadValues(f.text) : (Bun.YAML.parse(f.text) ?? {});
    } catch (e) {
      throw new Error(`${f.path}: CI 파서가 읽지 못한다: ${(e as Error).message}`);
    }
    return diff("", JSON.parse(line).v, ci);
  });
}

export function checkValuesYaml(files: YamlFile[]): Violation[] {
  return yamlDiffs(files).flatMap((ds, i) =>
    ds.map((d) => ({ rule: "values-yaml", where: files[i].path, message: `${d.path || "문서 전체"}: Helm은 ${show(d.helm)}, CI는 ${show(d.ci)}로 읽는다. 참·거짓은 따옴표 없는 true·false로, 글은 따옴표로 감싸 적는다` })),
  );
}
