// 작성·리뷰 이미지가 부르는 모델과 그 역할의 중계가 받는 모델(relay.model)이 같은지 견준다(단계 olive models).
// 중계는 허용 목록에 없는 모델을 403으로 거절한다. 둘이 갈라지면 그 역할의 모든 실행이 실패하는데 렌더에는 드러나지 않는다.
// 이미지의 모델은 이미지 이름표가 적은 olive 커밋의 소스에서 읽는다.
// digest나 relay.model이 기준 커밋과 다른 역할만 받는다. 늘 받으면 레지스트리 장애가 상관없는 PR까지 막는다(설계 C.4.6).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHART_VALUES, ROOT_CHART, type Values, at, oliveValuesSince, text } from "./image-revision";
import { type Env, type Fetch, ROOT, type Violation, fakeGit, fetchBytes } from "./lib";
import { mergeValues } from "./render";
import { UPSTREAM } from "./upstream";

const HERE = "tools/ci/olive-models.ts";
const OLIVE = "ukyi-app/olive";
const REGISTRY = "ghcr.io";

// line은 선언 줄의 온전한 꼴이고 첫 묶음이 모델 이름이다.
type Source = { file: string; constant: string; line: RegExp };
type Role = { id: string; name: string; source?: Source };
const ROLES: Role[] = [
  { id: "author", name: "작성", source: { file: "src/author/model.ts", constant: "AUTHOR_MODEL", line: /^export const AUTHOR_MODEL = "([^"\\]+)";$/ } },
  { id: "reviewer", name: "리뷰", source: { file: "src/reviewer/model.ts", constant: "REVIEW_MODEL", line: /^export const REVIEW_MODEL = \{ name: "([^"\\]+)", effort: "[^"\\]+" \} as const;$/ } },
  // 읽기는 선언의 자리를 정하지 않았다. 줄을 빼면 이미지를 처음 적는 PR이 아무것도 견주지 않고 통과하므로, 자리만 두어 그 PR을 멈춘다.
  { id: "reader", name: "읽기" },
];

// 묶음(index)의 형식도 청한다. 빼면 레지스트리가 묶음인 이미지를 404로 답해 없는 이미지로 읽힌다.
const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.distribution.manifest.list.v2+json"].join(", ");

// 요청 한 번의 상한. 받는 것이 모두 작은 글이라 fetchBytes의 기본값(큰 스키마도 받는 상한)을 쓰지 않는다. 그대로 쓰면 답이 없는 주소 하나에 5분 넘게 붙잡힌다.
const TIMEOUT_MS = 10_000;

class Unreachable extends Error {}
type Read = { ok: true; model: string; commit: string } | { ok: false; message: string };

const digestOf = (body: Uint8Array): string => `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
function json(body: Uint8Array): any {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
}

// 이미지 하나가 부르는 모델. 받지 못함은 Unreachable이고, 받은 것이 기대와 다르면 그 까닭이다.
async function imageModel(repository: string, digest: string, source: Source, fetchIt: Fetch): Promise<Read> {
  const no = (message: string): Read => ({ ok: false, message });
  const get: Fetch = async (url, opts) => {
    try {
      return await fetchIt(url, { ...opts, timeoutMs: TIMEOUT_MS });
    } catch (e) {
      throw new Unreachable((e as Error).message);
    }
  };
  const image = `${repository}@${digest}`;
  const name = repository.match(/^ghcr\.io\/(ukyi-app\/[a-z0-9-]+)$/)?.[1];
  if (!name || !/^sha256:[0-9a-f]{64}$/.test(digest)) return no(`이미지 주소가 ${REGISTRY}/ukyi-app/<이름>@sha256:<64자> 꼴이 아니다: ${image}`);
  // 공개 이미지도 익명 토큰이 있어야 읽힌다. 없는 저장소에는 토큰부터 403이다. 레지스트리가 잠시 막은 403과 가를 근거가 없어, 다시 돌려 볼 것을 글로 알린다.
  const token = await get(`https://${REGISTRY}/token?service=${REGISTRY}&scope=repository:${name}:pull`, { absent: [401, 403, 404] });
  if (!token) return no(`이미지가 없거나 익명으로 읽을 수 없다: ${repository}. 주소가 맞으면 레지스트리가 잠시 막은 것일 수 있으니 잠시 뒤 다시 돌려 본다`);
  const bearer = json(token)?.token;
  if (typeof bearer !== "string") throw new Unreachable(`${REGISTRY}의 토큰 답을 읽지 못했다`);
  const authorization = `Bearer ${bearer}`;
  const manifest = await get(`https://${REGISTRY}/v2/${name}/manifests/${digest}`, { headers: { authorization, accept: MANIFEST_TYPES } });
  if (!manifest) return no(`이미지가 없다(404): ${image}`);
  if (digestOf(manifest) !== digest) return no(`받은 매니페스트의 sha256이 부른 digest와 다르다: ${image}`);
  const config = json(manifest)?.config?.digest;
  if (typeof config !== "string" || !/^sha256:[0-9a-f]{64}$/.test(config)) return no(`매니페스트에 설정이 없다: ${image}. 여러 플랫폼의 묶음으로 짓기 시작했으면 ${HERE}가 그 안의 이미지를 고르게 고친다`);
  const blob = await get(`https://${REGISTRY}/v2/${name}/blobs/${config}`, { headers: { authorization } });
  if (!blob) return no(`이미지의 설정이 없다(404): ${image}`);
  if (digestOf(blob) !== config) return no(`받은 이미지 설정의 sha256이 매니페스트가 적은 것과 다르다: ${image}`);
  const labels = json(blob)?.config?.Labels;
  const [commit, origin] = [labels?.["org.opencontainers.image.revision"], labels?.["org.opencontainers.image.source"]];
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit) || origin !== `https://github.com/${OLIVE}`) {
    return no(`이미지의 이름표가 없거나 꼴이 다르다: org.opencontainers.image.revision ${JSON.stringify(commit)}(40자 커밋), source ${JSON.stringify(origin)}(https://github.com/${OLIVE})`);
  }
  const from = `${OLIVE} ${commit.slice(0, 8)}의 ${source.file}`;
  const file = await get(`${UPSTREAM}${OLIVE}/${commit}/${source.file}`);
  if (!file) return no(`${from} 파일이 없다(404). 선언을 옮긴 뒤의 이미지면 ${HERE}의 ROLES를 고친다. 그 파일이 생기기 전의 이미지로는 올리거나 되돌릴 수 없다`);
  // 온전한 꼴만 세면, 꼴이 바뀐 진짜 선언 옆의 주석이나 글 속 옛 줄을 읽을 수 있다. 이름을 선언하는 줄을 모두 센다.
  const declared = new TextDecoder().decode(file).split("\n").filter((l) => new RegExp(`\\b(?:const|let|var)\\s+${source.constant}\\b`).test(l));
  const model = declared.length === 1 ? declared[0].match(source.line)?.[1] : undefined;
  if (model === undefined) return no(`${from}에서 ${source.constant} 선언을 정확히 한 줄로 읽지 못했다(이름을 선언하는 줄 ${declared.length}개). olive에서 꼴이 바뀌었으면 ${HERE} ROLES의 line을 고친다`);
  return { ok: true, model, commit };
}

export async function checkOliveModels(root: string = ROOT, env: Env = process.env, get: Fetch = fetchBytes): Promise<Violation[]> {
  const base = oliveValuesSince(root, env);
  if (!base.ok) return [{ rule: "olive-models-base", where: "git", message: `견줄 기준 커밋을 얻지 못해 이미지의 모델과 중계의 모델을 대조하지 못했다: ${base.reason}` }];
  const out: Violation[] = [];
  const bad = (where: string, message: string) => out.push({ rule: "olive-models", where, message });
  // 클러스터들은 대개 공용 값을 그대로 쓴다. 같은 이미지는 한 번만 받고, 같은 짝의 위반은 먼저 나온 파일에만 단다.
  const images = new Map<string, Read>();
  const pairs = new Set<string>();
  for (const { id, name, source } of ROLES) {
    const [digestAt, modelAt, repositoryAt] = [`${id}.image.digest`, `${id}.relay.model`, `${id}.image.repository`];
    // 칸의 자리가 옮겨지면 앞뒤 값이 모두 없음으로 읽혀 늘 통과한다.
    for (const path of [digestAt, modelAt, repositoryAt]) {
      if (typeof at(base.after.get(CHART_VALUES), path) !== "string") bad(CHART_VALUES, `${path} 값을 글로 읽지 못했다. 자리를 옮겼으면 ${HERE}도 고친다`);
    }
    for (const [where, a] of base.after) {
      const b = base.before.get(where);
      const [digest, model, repository] = [digestAt, modelAt, repositoryAt].map((path) => text(at(a, path)));
      if (digest === "" || model === "") continue;
      if (b && digest === text(at(b, digestAt)) && model === text(at(b, modelAt))) continue;
      const image = `${id} ${repository}@${digest}`;
      if (pairs.has(`${image} ${model}`)) continue;
      pairs.add(`${image} ${model}`);
      if (!source) {
        bad(where, `${name} 이미지(${digestAt})가 부르는 모델을 읽을 자리가 없다. ${HERE} ROLES의 ${id}에 olive의 선언 파일과 줄의 꼴을 적는다`);
        continue;
      }
      let read = images.get(image);
      try {
        if (!read) images.set(image, (read = await imageModel(repository, digest, source, get)));
      } catch (e) {
        if (!(e instanceof Unreachable)) throw e;
        // 장애면 나머지도 같은 재시도를 되풀이하므로 여기서 멈춘다.
        return [...out, { rule: "olive-models-fetch", where, message: `${name} 이미지가 부르는 모델을 확인하지 못했다. 코드 탓이 아니라 바깥 연결 실패다. 잠시 뒤 ci를 다시 돌린다: ${e.message}`, unreachable: true }];
      }
      if (!read.ok) bad(where, `${name} 이미지가 부르는 모델을 읽지 못했다. ${read.message}`);
      // 글자 그대로 견준다. 중계가 요청의 모델을 허용 목록의 글자와 그대로 견줘(ukyi-app/homelab-bot src/model-relay.ts bodyRefusal), 날짜만 붙은 이름도 403이다.
      else if (read.model !== model) {
        bad(where, `${name} 이미지가 부르는 모델 ${JSON.stringify(read.model)}(olive ${read.commit.slice(0, 8)})과 중계가 받는 모델 ${JSON.stringify(model)}의 이름이 다르다. 이대로면 모든 실행이 403이다. ${modelAt}을 고치거나, ${OLIVE} ${source.file}의 ${source.constant}을 고쳐 지은 이미지로 ${digestAt}를 바꾼다`);
      }
    }
  }
  if (root === ROOT) console.log(`기준 ${base.commit.slice(0, 8)}, 모델을 읽은 이미지 ${images.size}개${images.size === 0 ? "(digest와 relay.model이 그대로거나 비었다)" : ""}`);
  for (const [image, read] of images) if (root === ROOT && read.ok) console.log(`${image.split("@")[0]}: olive ${read.commit.slice(0, 8)} ${read.model}`);
  return out;
}

// 가짜 저장소와 가짜 레지스트리로 보는 사례. 받은 횟수까지 같아야 한다.
export async function checkOliveModelsCases(): Promise<Violation[]> {
  const out: Violation[] = [];
  const [now, old] = ["a".repeat(40), "b".repeat(40)];
  const [opus, sonnet] = ["claude-opus-5-5", "claude-sonnet-5-6"];
  const author = (model: string) => `// 작성의 모델\nexport const AUTHOR_MODEL = "${model}";\n`;
  const reviewer = (model: string) => `export const REVIEW_MODEL = { name: "${model}", effort: "high" } as const;\nexport const REVIEWER = { model: REVIEW_MODEL.name };\n`;

  // 주소 → 답. 레지스트리처럼 토큰 없이는 읽히지 않고, 묶음은 그 형식을 청할 때만 준다.
  const served = new Map<string, string>();
  const raw = (commit: string, path: string) => `https://raw.githubusercontent.com/ukyi-app/olive/${commit}/${path}`;
  const sha = (body: string) => `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
  const label = (revision: string, source = "https://github.com/ukyi-app/olive") => ({ "org.opencontainers.image.revision": revision, "org.opencontainers.image.source": source });
  // 이미지를 올리고 digest를 돌려준다. swap은 digest를 정한 뒤 바꿔 줄 내용이다.
  const push = (name: string, labels: Record<string, string> | undefined, swap: { manifest?: string; config?: string } = {}): string => {
    const config = JSON.stringify({ architecture: "amd64", config: { Labels: labels } });
    const manifest = JSON.stringify({ schemaVersion: 2, name, config: { digest: sha(config) } });
    const at = `https://ghcr.io/v2/ukyi-app/${name}`;
    served.set(`https://ghcr.io/token?service=ghcr.io&scope=repository:ukyi-app/${name}:pull`, '{"token":"anonymous"}');
    served.set(`${at}/manifests/${sha(manifest)}`, swap.manifest ?? manifest);
    served.set(`${at}/blobs/${sha(config)}`, swap.config ?? config);
    return sha(manifest);
  };
  const serve: Fetch = async (url, opts) => {
    const body = served.get(url);
    if (body === undefined) return undefined;
    if (url.includes("/v2/") && opts?.headers?.authorization !== "Bearer anonymous") throw new Error("HTTP 401");
    if (body.includes('"manifests"') && !opts?.headers?.accept?.includes("application/vnd.oci.image.index.v1+json")) return undefined;
    return new TextEncoder().encode(body);
  };
  const down: Fetch = () => Promise.reject(new Error("HTTP 503"));
  const rawDown: Fetch = (url, opts) => (url.startsWith("https://raw.") ? down(url) : serve(url, opts));

  for (const commit of [now, old]) {
    served.set(raw(commit, "src/author/model.ts"), author(opus));
    served.set(raw(commit, "src/reviewer/model.ts"), reviewer(sonnet));
  }
  // 커밋마다 작성 모델의 선언이 다른 이미지. text가 없으면 그 커밋에 파일이 없다.
  let n = 0;
  const declares = (text?: string): string => {
    const commit = (++n).toString(16).padStart(40, "0");
    if (text !== undefined) served.set(raw(commit, "src/author/model.ts"), text);
    return push("olive-author", label(commit));
  };
  const [authorNow, authorOld, reviewerNow, reviewerOld] = [push("olive-author", label(now)), push("olive-author", label(old)), push("olive-reviewer", label(now)), push("olive-reviewer", label(old))];
  const index = JSON.stringify({ schemaVersion: 2, manifests: [{ digest: authorOld }] });
  served.set(`https://ghcr.io/v2/ukyi-app/olive-author/manifests/${sha(index)}`, index);

  const image = (id: string, digest: string | null, model?: string): Values => ({ [id]: { image: { digest }, ...(model === undefined ? {} : { relay: { model } }) } });
  const relay = (id: string, model: string | null): Values => ({ [id]: { relay: { model } } });
  const chart: Values = {
    author: { note: "", image: { repository: "ghcr.io/ukyi-app/olive-author", digest: authorNow }, relay: { model: opus } },
    reviewer: { image: { repository: "ghcr.io/ukyi-app/olive-reviewer", digest: reviewerNow }, relay: { model: sonnet } },
    reader: { image: { repository: "ghcr.io/ukyi-app/olive-reader", digest: "" }, relay: { model: sonnet } },
  };
  const { dir, git } = fakeGit("olive-models-repo");
  const put = (f: string, body: string) => (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), body));
  const cluster = (c: string) => `${ROOT_CHART}/values-${c}.yaml`;
  put(`${ROOT_CHART}/Chart.yaml`, "apiVersion: v2\nname: root\nversion: 0.0.1\n");
  // 진짜 root는 이 칸들을 덮지 않는다. 덮기 시작해도 따라가는지 보려고 클러스터 값을 그대로 넘기는 root를 쓴다.
  put(`${ROOT_CHART}/templates/olive.yaml`, "kind: Application\nmetadata:\n  name: olive\nspec:\n  source:\n    helm:\n      valuesObject: {{ toJson .Values.olive }}\n");
  type Layer = { chart?: Values; vm?: Values; added?: Values };
  const write = (l: Layer) => {
    put(CHART_VALUES, JSON.stringify(mergeValues(chart, l.chart ?? {})));
    put(cluster("prod"), JSON.stringify({ olive: { author: { enabled: true } } }));
    put(cluster("vm"), JSON.stringify({ olive: mergeValues({ author: { enabled: true } }, l.vm ?? {}) }));
    rmSync(join(dir, cluster("added")), { force: true });
    if (l.added) put(cluster("added"), JSON.stringify({ olive: l.added }));
  };
  write({});
  for (const args of [["add", "-A"], ["commit", "-q", "-m", "base"], ["update-ref", "refs/remotes/origin/main", "HEAD"]]) git(...args);

  const expect = async (name: string, get: Fetch, want: string[], requests: number) => {
    let asked = 0;
    let slow = 0;
    const counted: Fetch = (url, opts) => (asked++, (slow += opts?.timeoutMs === 10_000 ? 0 : 1), get(url, opts));
    const got = (await checkOliveModels(dir, {}, counted)).map((v) => `${v.unreachable ? "못 받음 " : ""}${v.where}: ${v.message}`);
    if (slow > 0) out.push({ rule: "fixture", where: `이미지 모델 사례 ${name}`, message: `10초 상한 없이 부른 요청이 ${slow}번이다` });
    const parts = (w: string) => [w.slice(0, w.indexOf(": ") + 2), w.slice(w.indexOf(": ") + 2)];
    const same = got.length === want.length && want.every((w, i) => got[i].startsWith(parts(w)[0]) && got[i].includes(parts(w)[1]));
    if (!same || asked !== requests) out.push({ rule: "fixture", where: `이미지 모델 사례 ${name}`, message: `기대 ${want.join(" / ") || "통과"}·요청 ${requests}, 결과 ${got.join(" / ") || "통과"}·요청 ${asked}` });
  };
  const [shared, vm] = [CHART_VALUES, cluster("vm")];
  const authorIs = (digest: string): Layer => ({ chart: image("author", digest) });
  // [이름, 바꾼 값, 내려받기, 기대 위반("위치: 메시지 일부". 받지 못함으로 가른 것은 앞에 "못 받음"), 받은 횟수]
  const cases: [string, Layer, Fetch, string[], number][] = [
    ["바뀌지 않음", {}, down, [], 0],
    ["상관없는 값만 바뀜", { chart: { author: { note: "x" } }, vm: { author: { note: "y" } } }, down, [], 0],
    ["작성 이미지만 바뀌고 이름이 같음", authorIs(authorOld), serve, [], 4],
    ["두 이미지를 앞 커밋의 것으로 되돌림", { chart: { ...image("author", authorOld), ...image("reviewer", reviewerOld) } }, serve, [], 8],
    ["작성의 중계 값만 바뀜", { chart: relay("author", "claude-opus-5-6") }, serve, [`${shared}: 작성 이미지가 부르는 모델 "claude-opus-5-5"(olive aaaaaaaa)과 중계가 받는 모델 "claude-opus-5-6"의 이름이 다르다`], 4],
    ["리뷰의 중계 값만 바뀜", { chart: relay("reviewer", "claude-haiku-5-5") }, serve, [`${shared}: 리뷰 이미지가 부르는 모델 "claude-sonnet-5-6"(olive aaaaaaaa)과 중계가 받는 모델 "claude-haiku-5-5"의 이름이 다르다`], 4],
    ["이미지의 이름에만 날짜가 붙음", authorIs(declares(author("claude-opus-5-5-20260101"))), serve, [`${shared}: "claude-opus-5-5-20260101"(olive 00000000)과 중계가 받는 모델 "claude-opus-5-5"의 이름이 다르다`], 4],
    ["이미지와 중계 값이 함께 바뀜", { chart: image("author", declares(author("claude-opus-5-6")), "claude-opus-5-6") }, serve, [], 4],
    ["클러스터가 덮은 중계 값", { vm: relay("author", "claude-opus-5-6") }, serve, [`${vm}: 중계가 받는 모델 "claude-opus-5-6"의 이름이 다르다`], 4],
    ["새 이미지에 한 클러스터만 다른 중계 값", { ...authorIs(authorOld), vm: relay("author", "claude-opus-5-6") }, serve, [`${vm}: "claude-opus-5-5"(olive bbbbbbbb)과 중계가 받는 모델 "claude-opus-5-6"의 이름이 다르다`], 4],
    ["기준에 없던 클러스터", { added: relay("reviewer", "claude-haiku-5-5") }, serve, [`${cluster("added")}: 리뷰 이미지가 부르는 모델 "claude-sonnet-5-6"`], 8],
    ["이미지를 비움", { chart: image("author", "") }, down, [], 0],
    ["중계 값을 비움", { chart: relay("author", "") }, down, [], 0],
    ["레지스트리에서 받지 못함", { chart: { ...image("author", authorOld), ...image("reviewer", reviewerOld) } }, down, [`못 받음 ${shared}: 바깥 연결 실패다. 잠시 뒤 ci를 다시 돌린다: HTTP 503`], 1],
    ["소스를 받지 못함", authorIs(authorOld), rawDown, [`못 받음 ${shared}: 바깥 연결 실패다. 잠시 뒤 ci를 다시 돌린다: HTTP 503`], 4],
    ["토큰 답이 다름", authorIs(authorOld), async () => new TextEncoder().encode("<html>"), [`못 받음 ${shared}: 바깥 연결 실패다. 잠시 뒤 ci를 다시 돌린다: ghcr.io의 토큰 답을 읽지 못했다`], 1],
    ["저장소가 없음", { chart: { author: { image: { repository: "ghcr.io/ukyi-app/none", digest: authorOld } } } }, serve, [`${shared}: 이미지가 없거나 익명으로 읽을 수 없다: ghcr.io/ukyi-app/none. 주소가 맞으면 레지스트리가 잠시 막은 것일 수 있으니 잠시 뒤 다시 돌려 본다`], 1],
    ["이미지가 없음", authorIs(`sha256:${"0".repeat(64)}`), serve, [`${shared}: 이미지가 없다(404)`], 2],
    ["다른 레지스트리", { chart: { author: { image: { repository: "example.com/ukyi-app/olive-author", digest: authorOld } } } }, serve, [`${shared}: 이미지 주소가 ghcr.io/ukyi-app/`], 0],
    ["매니페스트의 내용이 digest와 다름", authorIs(push("olive-author", label("c".repeat(40)), { manifest: served.get(`https://ghcr.io/v2/ukyi-app/olive-author/manifests/${authorOld}`) })), serve, [`${shared}: 받은 매니페스트의 sha256이 부른 digest와 다르다`], 2],
    ["설정의 내용이 digest와 다름", authorIs(push("olive-author", label("d".repeat(40)), { config: JSON.stringify({ config: { Labels: label(old) } }) })), serve, [`${shared}: 받은 이미지 설정의 sha256이 매니페스트가 적은 것과 다르다`], 3],
    ["여러 플랫폼의 묶음", authorIs(sha(index)), serve, [`${shared}: 매니페스트에 설정이 없다`], 2],
    ["이름표가 없음", authorIs(push("olive-author", undefined)), serve, [`${shared}: 이미지의 이름표가 없거나 꼴이 다르다`], 3],
    ["커밋이 40자가 아님", authorIs(push("olive-author", label("main"))), serve, [`${shared}: 이미지의 이름표가 없거나 꼴이 다르다`], 3],
    ["다른 저장소의 이미지", authorIs(push("olive-author", label(old, "https://github.com/ukyi-app/homelab-bot"))), serve, [`${shared}: 이미지의 이름표가 없거나 꼴이 다르다`], 3],
    ["그 커밋에 파일이 없음", authorIs(declares()), serve, [`${shared}: src/author/model.ts 파일이 없다(404)`], 4],
    ["선언이 둘", authorIs(declares(author(opus) + author("claude-opus-5-6"))), serve, [`${shared}: AUTHOR_MODEL 선언을 정확히 한 줄로 읽지 못했다(이름을 선언하는 줄 2개)`], 4],
    ["선언의 꼴이 바뀌고 옛 줄이 글에 남음", authorIs(declares(`/*\n${author(opus)}*/\nexport const AUTHOR_MODEL: string = "claude-opus-5-6";\n`)), serve, [`${shared}: AUTHOR_MODEL 선언을 정확히 한 줄로 읽지 못했다(이름을 선언하는 줄 2개)`], 4],
    ["선언이 없음", authorIs(declares("export {};\n")), serve, [`${shared}: AUTHOR_MODEL 선언을 정확히 한 줄로 읽지 못했다(이름을 선언하는 줄 0개)`], 4],
    ["중계 값의 자리가 옮겨짐", { chart: relay("author", null) }, down, [`${shared}: author.relay.model 값을 글로 읽지 못했다`], 0],
    ["digest의 자리가 옮겨짐", { chart: image("reviewer", null) }, down, [`${shared}: reviewer.image.digest 값을 글로 읽지 못했다`], 0],
    ["읽기 이미지를 처음 적음", { chart: image("reader", `sha256:${"1".repeat(64)}`) }, down, [`${shared}: 읽기 이미지(reader.image.digest)가 부르는 모델을 읽을 자리가 없다`], 0],
  ];
  for (const [name, layer, get, want, requests] of cases) {
    write(layer);
    await expect(name, get, want, requests);
  }
  write({});
  git("update-ref", "-d", "refs/remotes/origin/main");
  await expect("기준을 읽지 못함", down, ["git: 견줄 기준 커밋을 얻지 못해"], 0);
  console.log(`이미지 모델 사례 ${cases.length + 1}개`);
  return out;
}
