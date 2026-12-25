// 업스트림 묶음(tools/ci/upstream/)을 다시 만든다. 사람이 돌리고 결과를 커밋한다: bun tools/ci/upstream-update.ts
// 언제 돌리는지는 tools/ci/upstream.ts 머리 주석에 있다. ci는 이 파일을 부르지 않는다.
//
// 지금 kustomization의 원격 base와 렌더에 나오는 kind의 스키마만 담는다. 늘 전부 새로 받으므로, 바꾼 것이 없을 때 다시 돌려
// SHA256SUMS에 차이가 없으면 묶음이 업스트림과 같다는 확인이 된다.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT, fmt, gitFiles } from "./lib";
import { KUSTOMIZATION_FILES, kubeVersion, kubeconform, readKustomization, renderAll } from "./render";
import { SCHEMA_TEMPLATES, UPSTREAM, UPSTREAM_BUNDLE, UPSTREAM_INDEX, type UpstreamFiles, formatIndex, isPinnedBase, mapRefs, pack, resolveRef, useUpstreamFiles } from "./upstream";

// 없음(404)은 undefined, 받지 못함은 예외다. 섞으면 장애 때 있는 스키마를 없다고 보고 다음 자리의 것을 담는다.
async function download(path: string): Promise<string | undefined> {
  let last = "";
  for (let i = 0; i < 5; i++) {
    if (i > 0) await Bun.sleep(1000 * 2 ** i);
    try {
      const res = await fetch(`${UPSTREAM}${path}`, { signal: AbortSignal.timeout(60_000) });
      if (res.status === 404) return undefined;
      if (res.ok) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await res.arrayBuffer());
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
  }
  throw new Error(`받지 못했다: ${path}: ${last}`);
}

// kubeconform이 -schema-location 틀을 채우는 규칙(kubeconform pkg/registry schemaPath)과 같다. 어긋나면 끝의 kubeconform 확인이 실패한다.
function schemaPath(template: string, apiVersion: string, kind: string): string {
  const [group, version] = apiVersion.includes("/") ? apiVersion.split("/") : ["", apiVersion];
  const vars: Record<string, string> = {
    NormalizedKubernetesVersion: `v${kubeVersion()}`,
    StrictSuffix: "-strict",
    ResourceKind: kind.toLowerCase(),
    ResourceAPIVersion: version,
    Group: group,
    KindSuffix: group ? `-${group.split(".")[0]}-${version}` : `-${version}`,
  };
  return template.replace(/{{\.(\w+)}}/g, (_, name) => vars[name]);
}

async function main(): Promise<number> {
  if (process.argv.length > 2) {
    console.error("사용법: bun tools/ci/upstream-update.ts (인자 없음)");
    return 2;
  }
  const files: UpstreamFiles = {};
  for (const dir of new Set(gitFiles(...KUSTOMIZATION_FILES.map((n) => `:(glob)platform/**/${n}`)).map(dirname))) {
    for (const url of readKustomization(dir).remote) {
      if (!isPinnedBase(url)) throw new Error(`${dir}의 원격 base는 ${UPSTREAM}<소유자>/<저장소>/<40자 커밋 SHA>/<경로>만 담는다: ${url}`);
      const path = url.slice(UPSTREAM.length);
      const text = await download(path);
      if (text === undefined) throw new Error(`${dir}의 원격 base가 없다: ${url}`);
      files[path] = text;
    }
  }
  const bases = Object.keys(files).length;
  // 새 base로 렌더해야 필요한 kind가 나온다.
  useUpstreamFiles(files);
  const rendered = renderAll();
  if (rendered.violations.length > 0) {
    console.error(`렌더가 실패해 필요한 kind를 알 수 없다:\n${rendered.violations.map(fmt).join("\n")}`);
    return 1;
  }
  const kinds = [...new Set(rendered.docs.map((d) => `${d.obj.apiVersion} ${d.obj.kind}`))].sort();
  // 다른 파일을 가리키는 $ref까지 담는다(_definitions.json).
  const add = async (path: string, text: string): Promise<void> => {
    files[path] = text;
    const targets: string[] = [];
    mapRefs(JSON.parse(text), (ref) => {
      targets.push(resolveRef(path, ref).path);
      return ref;
    });
    for (const target of new Set(targets)) {
      if (target in files) continue;
      const body = await download(target);
      if (body === undefined) throw new Error(`${path}의 $ref 대상이 없다: ${target}`);
      await add(target, body);
    }
  };
  for (const gvk of kinds) {
    const [apiVersion, kind] = gvk.split(" ");
    let found = false;
    for (const template of SCHEMA_TEMPLATES) {
      const path = schemaPath(template, apiVersion, kind);
      const text = await download(path);
      if (text === undefined) continue;
      await add(path, text);
      found = true;
      break;
    }
    if (!found) throw new Error(`스키마가 없는 kind: ${gvk} (tools/ci/upstream.ts의 커밋을 그 스키마가 있는 커밋으로 옮긴다)`);
  }
  const { index, bundle } = pack(files);
  writeFileSync(join(ROOT, UPSTREAM_INDEX), formatIndex(index));
  writeFileSync(join(ROOT, UPSTREAM_BUNDLE), bundle);
  console.log(`kind ${kinds.length}개, 스키마 ${Object.keys(index).length - bases}개, 원격 base ${bases}개, 묶음 ${bundle.length}바이트`);
  useUpstreamFiles(undefined);
  const bad = kubeconform(rendered.targets);
  for (const v of bad) console.error(fmt(v));
  return bad.length > 0 ? 1 : 0;
}

process.exit(await main());
