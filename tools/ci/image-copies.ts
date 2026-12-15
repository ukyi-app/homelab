// 같은 이미지를 여러 파일에 적은 사본 검사. 원천은 Renovate가 올리는 한 자리이고, 사본(TypeScript 상수, 런북의 매니페스트 블록,
// 시험 입력)은 형식이 달라 원천에서 읽어 올 수 없다. 그래서 사본마다 원천과 같은 글자인지, Renovate가 그 사본을 찾아 원천과
// 같은 PR에서 올리는지(renovate.json의 docker regex 매니저)를 함께 본다. 둘 중 하나가 빠지면 Renovate PR이 원천만
// 올리고 사본은 옛 판에 남는다.
import { type Violation, readText, run } from "./lib";
import type { RenovateDocker } from "./policy";

export type ImageCopy = { image: string; source: string };

// image-copy-source: 원천에서 Renovate가 읽는 값이 하나가 아니다. image-copy: 사본이 원천과 다르다.
// image-copy-renovate: Renovate가 사본을 못 찾아 원천만 올린다. 규칙마다 음성 fixture가 있어야 한다(ci image copies fixtures).
export const IMAGE_COPY_RULES = ["image-copy-source", "image-copy", "image-copy-renovate"] as const;
type Rule = (typeof IMAGE_COPY_RULES)[number];

// image는 Renovate depName(레지스트리까지), source는 원천 파일이다.
export const IMAGE_COPIES: ImageCopy[] = [
  // 데이터 차트의 Valkey 백업 업로드가 원천이다. 사본(DB 복원 도우미 Job cli/src/core/pgrestore.ts, restore.md의 Job)도 같은 rclone
  // 설정(s3 provider Cloudflare, no_check_bucket)으로 R2를 읽고 쓴다. 백업이 쓰는 판과 갈라지면 복원 때만 다른 rclone 동작을 만난다.
  { image: "docker.io/rclone/rclone", source: "platform/charts/app-data/templates/valkey.yaml" },
];

export type RepoFile = { file: string; text: string };

// 레지스트리 호스트(첫 성분에 점)는 빼고 찾는다. 호스트 없이 적은 사본도 참조로 잡아 원천과 다르다고 알린다.
function repoPath(image: string): string {
  const [first, ...rest] = image.split("/");
  return first.includes(".") && rest.length > 0 ? rest.join("/") : image;
}

// 태그나 digest가 붙은 참조만 센다. 이름만 적은 곳(renovate.json matchDepNames, 설명 문장)은 판이 없어 갈라질 것이 없다.
// 참조 끝은 공백·따옴표·백틱과 YAML·마크다운 구두점(,;)]}>)에서 끊는다. 태그와 digest에는 이 글자가 없다.
function references(image: string, text: string): { token: string; line: number }[] {
  const name = repoPath(image).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9._/-])(?:[A-Za-z0-9.-]+/)*${name}[:@][^\\s"'\`,;)\\]}>]*`, "g");
  return [...text.matchAll(re)].map((m) => ({ token: m[0], line: text.slice(0, m.index).split("\n").length }));
}

// files: 이미지 이름이 든 파일(원천 포함). 경로는 Renovate가 볼 저장소 경로다.
export function checkImageCopies(files: RepoFile[], renovate: RenovateDocker, copies: ImageCopy[] = IMAGE_COPIES): Violation[] {
  const out: Violation[] = [];
  const fail = (rule: Rule, where: string, message: string) => out.push({ rule, where, message });
  for (const { image, source } of copies) {
    const src = files.find((f) => f.file === source);
    const read = src ? renovate.markers(src.file, src.text).filter((m) => m.depName === image) : [];
    const values = [...new Set(read.map((m) => `${m.depName}:${m.currentValue}@${m.currentDigest}`))];
    if (values.length !== 1) {
      const got = values.length > 0 ? `: ${values.join(", ")}` : "";
      fail("image-copy-source", source, `원천에서 Renovate가 읽는 ${image} 값이 ${values.length}개다(1개여야 사본과 대조한다)${got}`);
      continue;
    }
    const want = values[0];
    for (const f of files) {
      const refs = references(image, f.text);
      if (refs.length === 0) continue;
      for (const r of refs) {
        if (r.token !== want) fail("image-copy", `${f.file}:${r.line}`, `${r.token}가 원천 ${source}의 ${want}와 다르다`);
      }
      const found = renovate.markers(f.file, f.text).filter((m) => m.depName === image).length;
      if (found < refs.length) {
        fail("image-copy-renovate", f.file, `${image} 참조 ${refs.length}곳 중 Renovate가 찾는 곳은 ${found}곳이다. renovate.json docker regex 매니저(managerFilePatterns·matchStrings)가 이 파일의 참조를 모두 찾아야 원천과 같은 PR에서 오른다`);
      }
    }
  }
  return out;
}

// 저장소의 추적 파일 중 이미지 이름이 든 것. 음성 fixture(tools/ci/fixtures/)는 일부러 다른 값을 적어 뺀다(Renovate ignorePaths에도 있다).
export function repoImageCopyFiles(copies: ImageCopy[] = IMAGE_COPIES): RepoFile[] {
  const files = new Set<string>();
  for (const { image } of copies) {
    const r = run(["git", "grep", "-z", "-l", "-I", "-F", "-e", repoPath(image), "--", ".", ":(exclude)tools/ci/fixtures/**"]);
    // git grep: 0은 찾음, 1은 없음, 그 밖은 실패다. 실패를 "사본 없음"으로 읽으면 원천도 없다는 위반으로 잘못 보인다.
    if (r.code > 1) throw new Error(`git grep ${repoPath(image)} 실패(exit ${r.code}): ${r.stderr}`);
    for (const f of r.stdout.split("\0").filter(Boolean)) files.add(f);
  }
  return [...files].sort().map((file) => ({ file, text: readText(file) }));
}
