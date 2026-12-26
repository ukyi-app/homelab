// ci가 읽는 업스트림 파일: kubeconform의 Kubernetes·CRD JSON 스키마와 kustomization의 원격 base(Argo CD install.yaml).
// 필수 검사가 바깥 연결에 기대지 않게 저장소에 묶음으로 둔다. 묶음과 목록은 둘 다 PR의 입력이라 서로 맞는 것만으로는 원본과 같다고
// 할 수 없다. 그래서 이것을 바꾼 실행에서만 원본을 받아 대조한다(upstream-origin.ts).
//
// - tools/ci/upstream/SHA256SUMS: 파일마다 업스트림 원본의 sha256(sha256sum 형식). 사람이 PR에서 보는 것은 이 목록이다.
//   JSON으로 적지 않는다. secret·api가 든 경로 뒤에 해시가 오면 gitleaks가 키로 본다.
// - tools/ci/upstream/bundle.json.zst: 경로 → 원본 글자. 원본을 고치지 않고 담아 sha256이 업스트림 파일과 같다.
//
// 두 파일은 bun tools/ci/upstream-update.ts가 함께 쓴다. 손으로 고치지 않는다. 다시 돌려야 하는 때:
// - kubectl(.tool-versions), 아래 커밋, kustomization의 원격 주소를 바꿀 때(경로에 모두 들어 있어 옛 묶음은 맞지 않는다)
// - 렌더에 새 kind나 새 apiVersion이 생길 때
//
// 함정: 원격 base는 클러스터의 Argo CD가 묶음이 아니라 주소에서 직접 받는다. 태그나 브랜치 주소면 업스트림이 그 내용을 바꿨을 때
// ci는 묶음의 옛 내용을 검사하고 클러스터는 새 내용을 적용한다. 그래서 커밋 SHA 주소만 받는다(isPinnedBase, render.ts kustomizeBuild가 거절한다).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, type Violation, tempDir, toolVersion } from "./lib";

// 묶음 안의 경로는 이 주소 아래의 경로다.
export const UPSTREAM = "https://raw.githubusercontent.com/";
export const UPSTREAM_INDEX = "tools/ci/upstream/SHA256SUMS";
export const UPSTREAM_BUNDLE = "tools/ci/upstream/bundle.json.zst";
export const UPSTREAM_UPDATE = "bun tools/ci/upstream-update.ts";

// 원격 base의 주소가 커밋 SHA로 고정됐는가. 파서가 고쳐 쓰는 주소(/../로 다른 ref를 가리키는 것 등)는 적힌 것과 받는 것이 달라 거절한다.
export function isPinnedBase(url: string): boolean {
  if (!URL.canParse(url) || new URL(url).href !== url || !url.startsWith(UPSTREAM)) return false;
  return /^[\w.-]+\/[\w.-]+\/[0-9a-f]{40}\/[\w./-]+$/.test(url.slice(UPSTREAM.length));
}

// 커밋 SHA로 고정한다(태그·브랜치는 움직인다). 이 커밋에 .tool-versions kubectl 판의 디렉터리(v<판>-standalone-strict)가 있어야 한다.
// kubectl을 올릴 때 이 저장소에 그 판이 생긴 뒤의 커밋으로 함께 옮긴다.
const K8S = "yannh/kubernetes-json-schema/8f3a9bddccbbf525cf0ec3580f752659011e1fa8";
const CRDS = "datreeio/CRDs-catalog/501527ab9c40c827144c8f45945b25a023e344ce";

// kubeconform -schema-location 순서.
// 마지막은 standalone 묶음에 없는 kind(CustomResourceDefinition)를 $ref를 쓰는 묶음에서 찾는 자리다.
export const SCHEMA_TEMPLATES = [
  `${K8S}/{{.NormalizedKubernetesVersion}}-standalone{{.StrictSuffix}}/{{.ResourceKind}}{{.KindSuffix}}.json`,
  `${CRDS}/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json`,
  `${K8S}/{{.NormalizedKubernetesVersion}}/{{.ResourceKind}}{{.KindSuffix}}.json`,
];

export type UpstreamIndex = Record<string, string>;
export type UpstreamFiles = Record<string, string>;

export const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

export const formatIndex = (index: UpstreamIndex): string => Object.entries(index).map(([path, sum]) => `${sum}  ${path}\n`).join("");
export function parseIndex(text: string): UpstreamIndex {
  const index: UpstreamIndex = {};
  for (const line of text.split("\n").filter(Boolean)) {
    const m = line.match(/^([0-9a-f]{64})  (\S+)$/);
    if (!m || Object.hasOwn(index, m[2])) throw new Error(`${UPSTREAM_INDEX}의 줄이 '<sha256>  <경로>' 꼴이 아니거나 경로가 겹친다: ${line}`);
    index[m[2]] = m[1];
  }
  return index;
}

export function pack(files: UpstreamFiles): { index: UpstreamIndex; bundle: Uint8Array } {
  const sorted = Object.fromEntries(Object.keys(files).sort().map((p) => [p, files[p]]));
  const index = Object.fromEntries(Object.entries(sorted).map(([p, text]) => [p, sha256(text)]));
  return { index, bundle: Bun.zstdCompressSync(JSON.stringify(sorted), { level: 19 }) };
}

// 묶음을 풀어 목록과 대조한다. 하나라도 어긋나면 파일을 돌려주지 않는다. 일부만 쓰면 kubeconform이 다음 자리에서 찾은 다른 스키마로 통과할 수 있다.
export function unpack(index: UpstreamIndex, bundle: Uint8Array): { files: UpstreamFiles; errors: string[] } {
  let files: UpstreamFiles;
  try {
    files = JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(bundle)));
  } catch (e) {
    return { files: {}, errors: [`묶음을 풀지 못했다: ${(e as Error).message}`] };
  }
  const errors: string[] = [];
  for (const [path, sum] of Object.entries(index)) {
    if (!Object.hasOwn(files, path)) errors.push(`목록에 있는 파일이 묶음에 없다: ${path}`);
    else if (sha256(files[path]) !== sum) errors.push(`sha256 불일치: ${path}`);
  }
  for (const path of Object.keys(files)) if (!Object.hasOwn(index, path)) errors.push(`목록에 없는 파일이 묶음에 있다: ${path}`);
  return errors.length > 0 ? { files: {}, errors } : { files, errors };
}

// 없음(404)은 undefined, 받지 못함은 예외다. 섞으면 장애 때 있는 스키마를 없다고 보고 다음 자리의 것을 담는다.
export async function download(path: string): Promise<string | undefined> {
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

let loaded: UpstreamFiles | undefined;

// 묶음의 파일. 어긋난 묶음은 예외다.
export function upstreamFiles(): UpstreamFiles {
  if (loaded) return loaded;
  const { files, errors } = unpack(parseIndex(readFileSync(join(ROOT, UPSTREAM_INDEX), "utf8")), readFileSync(join(ROOT, UPSTREAM_BUNDLE)));
  if (errors.length > 0) throw new Error(`${UPSTREAM_BUNDLE}: ${errors.join("; ")} (${UPSTREAM_UPDATE}로 다시 만든다)`);
  loaded = files;
  return files;
}
// 읽을 묶음을 바꾼다. upstream-update.ts는 새 원격 base로 렌더해야 필요한 스키마를 알 수 있고, main.ts "schema fixtures"는 묶음에 든
// 주소도 거절하는지 본다. app-path.ts의 fixture는 가짜 원격 base를 넣는다. undefined면 저장소의 묶음을 다시 읽는다.
export function useUpstreamFiles(files: UpstreamFiles | undefined): void {
  loaded = files;
}

// from의 $ref가 가리키는 묶음 안의 파일과 조각. 같은 파일 안이면 path가 from이다.
// 업스트림은 $ref에 고정 커밋이 아니라 master 주소를 적는다. 그대로 두면 kubeconform이 움직이는 파일을 바깥에서 받으므로 같은 커밋의 파일로 읽는다.
const K8S_MASTER = `${UPSTREAM}${dirname(K8S)}/master/`;
export function resolveRef(from: string, ref: string): { path: string; fragment: string } {
  const [target, fragment = ""] = ref.split("#");
  if (target === "") return { path: from, fragment };
  if (target.startsWith(K8S_MASTER)) return { path: `${K8S}/${target.slice(K8S_MASTER.length)}`, fragment };
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) throw new Error(`${from}의 $ref가 모르는 주소다: ${ref}`);
  return { path: join(dirname(from), target), fragment };
}

// 문자열인 $ref마다 f를 부르고, 돌려준 값으로 바꾼 사본을 낸다. 값이 객체인 $ref는 그 이름의 속성 정의라 안으로 들어간다.
export function mapRefs(node: unknown, f: (ref: string) => string): unknown {
  if (Array.isArray(node)) return node.map((x) => mapRefs(x, f));
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, k === "$ref" && typeof v === "string" ? f(v) : mapRefs(v, f)]));
}

// 판이나 커밋만 바꾸고 묶음을 그대로 두면 모든 리소스가 하나씩 실패한다. 원인을 한 줄로 먼저 알린다.
export function kubernetesError(files: UpstreamFiles, version: string): string | undefined {
  const dir = `${K8S}/v${version}-standalone-strict/`;
  return Object.keys(files).some((p) => p.startsWith(dir)) ? undefined : `Kubernetes ${version} 스키마가 묶음에 없다: ${dir} (${UPSTREAM_UPDATE}로 다시 만든다)`;
}

let locations: string[] | undefined;

// 스키마를 임시 폴더에 풀고 kubeconform -schema-location 값을 돌려준다.
export function schemaLocations(): string[] {
  if (locations) return locations;
  const files = upstreamFiles();
  const error = kubernetesError(files, toolVersion("kubectl"));
  if (error) throw new Error(error);
  const dir = tempDir("schemas");
  const local = (from: string, ref: string) => {
    const { path, fragment } = resolveRef(from, ref);
    return path === from ? `#${fragment}` : `${pathToFileURL(join(dir, path))}#${fragment}`;
  };
  for (const [path, text] of Object.entries(files)) {
    if (!path.endsWith(".json")) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text.includes('"$ref"') ? JSON.stringify(mapRefs(JSON.parse(text), (ref) => local(path, ref))) : text);
  }
  locations = SCHEMA_TEMPLATES.map((t) => join(dir, t));
  return locations;
}

// 묶음 대조의 음성 사례. 파일 하나짜리 정상 묶음을 하나씩 어긋나게 만든다. 걸리지 않으면 묶음이 목록과 달라도 검사가 그대로 돈다.
export function checkUpstreamCases(): Violation[] {
  const path = `${K8S}/v1.0.0-standalone-strict/service-v1.json`;
  const other = `${K8S}/v1.0.0-standalone-strict/pod-v1.json`;
  const text = '{"type":"object"}';
  const good = pack({ [path]: text });
  const cases: [string, UpstreamIndex, Uint8Array, string | undefined][] = [
    ["정상", good.index, good.bundle, undefined],
    ["내용이 다름", good.index, pack({ [path]: "{}" }).bundle, "sha256 불일치: "],
    ["묶음에 빠짐", { ...good.index, [other]: good.index[path] }, good.bundle, "목록에 있는 파일이 묶음에 없다: "],
    ["묶음에 더 있음", good.index, pack({ [path]: text, [other]: "{}" }).bundle, "목록에 없는 파일이 묶음에 있다: "],
    ["깨진 묶음", good.index, good.bundle.slice(0, 10), "묶음을 풀지 못했다: "],
  ];
  const out: Violation[] = [];
  const bad = (name: string, want: string, got: string) => out.push({ rule: "upstream", where: `묶음 사례 ${name}`, message: `기대 ${want}, 결과 ${got}` });
  for (const [name, index, bundle, want] of cases) {
    const { files, errors } = unpack(index, bundle);
    const ok = want === undefined ? errors.length === 0 && files[path] === text : errors.length === 1 && errors[0].startsWith(want) && Object.keys(files).length === 0;
    if (!ok) bad(name, want ?? "통과", errors.join("; ") || "통과");
  }
  for (const [version, want] of [["1.0.0", undefined], ["1.0.1", "Kubernetes 1.0.1 스키마가 묶음에 없다: "]] as const) {
    const got = kubernetesError({ [path]: text }, version);
    if (want === undefined ? got !== undefined : !got?.startsWith(want)) bad(`Kubernetes ${version}`, want ?? "통과", got ?? "통과");
  }
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const bases: [string, boolean][] = [
    [`https://raw.githubusercontent.com/o/r/${commit}/install.yaml`, true],
    ["https://raw.githubusercontent.com/o/r/v1.0.0/install.yaml", false],
    ["https://raw.githubusercontent.com/o/r/refs/heads/main/install.yaml", false],
    [`https://raw.githubusercontent.com/o/r/${commit.slice(0, 7)}/install.yaml`, false],
    [`https://raw.githubusercontent.com/o/r/${commit}/../main/install.yaml`, false],
    [`https://raw.githubusercontent.com/o/r/${commit}/..%2Fmain/install.yaml`, false],
    [`https://github.com/o/r//manifests?ref=${commit}`, false],
  ];
  for (const [url, want] of bases) if (isPinnedBase(url) !== want) bad(`원격 base ${url}`, want ? "통과" : "거절", want ? "거절" : "통과");
  // 모르는 주소의 $ref를 그대로 넘기면 kubeconform이 바깥에서 받는다.
  let refused = "";
  try {
    resolveRef(path, "https://example.com/other.json#/definitions/x");
  } catch (e) {
    refused = (e as Error).message;
  }
  if (!refused.includes("$ref가 모르는 주소다")) bad("$ref", "모르는 주소 거절", refused || "통과");
  console.log(`묶음 사례 ${cases.length + bases.length + 3}개`);
  return out;
}
