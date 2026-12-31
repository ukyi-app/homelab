// 업스트림 묶음(upstream.ts)이 주소의 원본과 같은지 원본을 받아 대조한다(단계 upstream origin).
// 묶음, 목록, 원격 base의 주소, 스키마 커밋이 기준 커밋과 모두 같으면 아무것도 받지 않는다. 그 내용은 기준에 들어갈 때 이미 대조했다.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT, type Violation, baseCommit, mustRun, tempDir } from "./lib";
import { KUSTOMIZATION_FILES } from "./render";
import { UPSTREAM, UPSTREAM_BUNDLE, UPSTREAM_INDEX, UPSTREAM_UPDATE, type UpstreamFiles, download, formatIndex, isPinnedBase, pack, parseIndex, sha256, unpack } from "./upstream";

const SCHEMA_COMMITS = "tools/ci/upstream.ts";

// 기준을 얻지 못하거나 원본을 받지 못하면 통과가 아니라 위반이다.
export async function checkUpstreamOrigin(root: string = ROOT, env: Record<string, string | undefined> = process.env, get: typeof download = download): Promise<Violation[]> {
  const base = baseCommit(root, env);
  if (!base.ok) return [{ rule: "upstream-base", where: "git", message: `견줄 기준 커밋을 읽지 못해 업스트림 묶음이 바뀌었는지 알 수 없다: ${base.reason}` }];
  const diff = (...args: string[]) => mustRun(["git", "diff", "--name-only", ...args], { cwd: root }).split("\n").filter(Boolean);
  // 둘째는 40자 커밋 SHA가 든 줄이 바뀐 파일만 고른다. 원격 base의 주소와 스키마 커밋이 그런 줄이다.
  // --text가 없으면 .gitattributes에 이진 파일이라고 적은 파일을 -G가 건너뛴다.
  const changed = [
    ...diff(base.commit, "--", UPSTREAM_INDEX, UPSTREAM_BUNDLE),
    ...diff("--text", "-G[0-9a-f]{40}", base.commit, "--", SCHEMA_COMMITS, ...KUSTOMIZATION_FILES.map((n) => `:(glob)platform/**/${n}`)),
  ];
  if (root === ROOT) console.log(`기준 ${base.commit.slice(0, 8)}, 바뀐 파일 ${changed.join(", ") || "없음(원본을 받지 않는다)"}`);
  if (changed.length === 0) return [];
  const index = parseIndex(readFileSync(join(root, UPSTREAM_INDEX), "utf8"));
  const errors = unpack(index, readFileSync(join(root, UPSTREAM_BUNDLE))).errors;
  // 함정: 경로에 #이나 ..이 있으면 받는 주소와 스키마를 푸는 파일 자리가 갈라져, 무해한 파일을 대조하고 다른 스키마를 덮어쓸 수 있다.
  for (const path of Object.keys(index)) if (!isPinnedBase(`${UPSTREAM}${path}`)) errors.push(`커밋 SHA로 고정한 경로가 아니다: ${path}`);
  if (errors.length > 0) return errors.map((message) => ({ rule: "upstream-origin", where: UPSTREAM_INDEX, message }));
  const out: Violation[] = [];
  for (const [path, sum] of Object.entries(index)) {
    let text: string | undefined;
    try {
      text = await get(path);
    } catch (e) {
      // 장애면 나머지도 같은 재시도를 되풀이하므로 여기서 멈춘다.
      return [...out, { rule: "upstream-fetch", where: path, message: `원본을 받지 못해 묶음과 대조하지 못했다. 코드 탓이 아니라 바깥 연결 실패다. 잠시 뒤 ci를 다시 돌린다: ${(e as Error).message}`, unreachable: true }];
    }
    if (text === undefined) out.push({ rule: "upstream-origin", where: path, message: "주소에 원본이 없다(404)" });
    else if (sha256(text) !== sum) out.push({ rule: "upstream-origin", where: path, message: `묶음의 내용이 주소의 원본과 다르다(${UPSTREAM_UPDATE}로 다시 만든다)` });
  }
  if (root === ROOT) console.log(`원본과 대조한 파일 ${Object.keys(index).length}개, 다름 ${out.length}개`);
  return out;
}

// 가짜 저장소와 가짜 내려받기로 보는 사례. 받은 횟수까지 같아야 한다.
export async function checkUpstreamOriginCases(): Promise<Violation[]> {
  const out: Violation[] = [];
  const [sha, other] = ["1".repeat(40), "2".repeat(40)];
  const path = `o/r/${sha}/install.yaml`;
  const origin: UpstreamFiles = { [path]: "kind: A\n", [`o/r/${other}/install.yaml`]: "kind: B\n" };
  const kustomization = "platform/x/kustomization.yaml";
  const bundle = (files: UpstreamFiles) => ({ [UPSTREAM_INDEX]: formatIndex(pack(files).index), [UPSTREAM_BUNDLE]: pack(files).bundle });
  const good: Record<string, string | Uint8Array> = { ".gitattributes": "* -diff\n", ...bundle({ [path]: origin[path] }), [kustomization]: `resources:\n  - ${UPSTREAM}${path}\n`, [SCHEMA_COMMITS]: `const K8S = "o/r/${sha}";\n` };
  const root = tempDir("upstream-origin");
  const write = (files: typeof good) => Object.entries(files).forEach(([f, body]) => (mkdirSync(dirname(join(root, f)), { recursive: true }), writeFileSync(join(root, f), body)));
  // 사람의 git 설정(서명, 훅)이 섞이지 않게 한다.
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args: string) => mustRun(["git", "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", ...args.split(" ")], { cwd: root, env });
  write(good);
  for (const args of ["init -q -b main", "add -A", "commit -q -m base", "update-ref refs/remotes/origin/main HEAD"]) git(args);
  const serve = async (p: string) => origin[p];
  const down = () => Promise.reject(new Error("HTTP 503"));
  const evil = bundle({ [path]: "kind: Evil\n" });
  const escaped = `o/r/${other}/x#/../../../../${path}`;
  // [이름, 바꾼 파일, 내려받기, 기대 위반의 메시지 앞부분(받지 못함으로 가른 것은 앞에 "못 받음"), 받은 횟수]
  const cases: [string, typeof good, typeof download, string | undefined, number][] = [
    ["바뀌지 않음", {}, down, undefined, 0],
    ["주소·커밋이 아닌 줄만 바뀜", { [kustomization]: `${good[kustomization]}namespace: x\n`, [SCHEMA_COMMITS]: `// 설명\n${good[SCHEMA_COMMITS]}` }, down, undefined, 0],
    ["원본대로 바뀜", bundle(origin), serve, undefined, 2],
    ["주소는 그대로인데 내용이 다름", evil, serve, "묶음의 내용이 주소의 원본과 다르다", 1],
    ["목록만 바뀜", { [UPSTREAM_INDEX]: evil[UPSTREAM_INDEX] }, serve, "sha256 불일치: ", 0],
    ["묶음만 바뀜", { [UPSTREAM_BUNDLE]: Bun.zstdCompressSync(JSON.stringify({ [path]: origin[path] }, null, 2)) }, serve, undefined, 1],
    ["원격 base 주소만 바뀜", { [kustomization]: `resources:\n  - ${UPSTREAM}o/r/${other}/install.yaml\n` }, serve, undefined, 1],
    ["스키마 커밋만 바뀜", { [SCHEMA_COMMITS]: `const K8S = "o/r/${other}";\n` }, serve, undefined, 1],
    ["받지 못함", bundle(origin), down, "못 받음 원본을 받지 못해 묶음과 대조하지 못했다. 코드 탓이 아니라", 1],
    ["원본이 없음", bundle({ [`o/r/${sha}/none.yaml`]: "" }), serve, "주소에 원본이 없다(404)", 1],
    ["받는 주소와 푸는 자리가 다른 경로", bundle({ [escaped]: "" }), async () => "", "커밋 SHA로 고정한 경로가 아니다: ", 0],
  ];
  const expect = async (name: string, get: typeof download, want: string | undefined, requests: number) => {
    let n = 0;
    const got = (await checkUpstreamOrigin(root, {}, (p) => (n++, get(p)))).map((v) => `${v.unreachable ? "못 받음 " : ""}${v.message}`);
    const ok = want === undefined ? got.length === 0 : got.length === 1 && got[0].startsWith(want);
    if (!ok || n !== requests) out.push({ rule: "fixture", where: `원본 대조 사례 ${name}`, message: `기대 ${want ?? "통과"}·요청 ${requests}, 결과 ${got.join("; ") || "통과"}·요청 ${n}` });
  };
  for (const [name, files, get, want, requests] of cases) {
    write({ ...good, ...files });
    await expect(name, get, want, requests);
  }
  write(good);
  git("update-ref -d refs/remotes/origin/main");
  await expect("기준을 읽지 못함", serve, "견줄 기준 커밋을 읽지 못해", 0);
  console.log(`원본 대조 사례 ${cases.length + 1}개`);
  return out;
}
