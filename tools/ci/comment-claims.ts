// 주석의 시점 주장 찾기(docs/code-rules.md "주석"). 저장소의 다른 자리가 어떤 상태인지 단정하는 주석은 그 자리를 바꾸는
// PR의 diff에 들지 않아 그대로 남는다. 같은 주석 덩이에 결정·티켓 번호가 있으면 그 작업이 고칠 자리로 보고 넘긴다.
// 함정: 실행 중 잠깐의 상태를 말하는 문장도 같은 글자다. 글자만으로 가를 수 없어 main.ts는 이 결과를 경고로만 낸다.
export type Claim = { rule: string; path: string; line: number; text: string };

// 단정으로 끝나는 꼴만 본다. "…면", "…을 때" 같은 조건절은 실행 흐름의 설명이라 뺀다.
const RULE_RE: Record<string, RegExp> = {
  "not-yet": /아직 없다(?![가-힣])/,
  "for-now": /지금은 [^.]*?(?:하나(?:다|뿐이다)?|뿐이다|없다)(?![가-힣])/,
};
export const CLAIM_RULES = Object.keys(RULE_RE);

// 결정(D-38)·티켓(T12, O10, C05)·단계(E7)·호스트 항목(H5)·ADR 번호와 PR·이슈 번호.
const REF = /(?<![A-Za-z0-9])(?:ADR |[DTOCEH]-?)\d+|#\d{2,}/;

const HASH = /(?:\.(?:sh|py|ya?ml|tf|toml|env|conf|hcl|tpl)|(?:^|\/)Dockerfile)$/;
const SLASH = /\.(?:ts|js|mjs|hujson)$/;
// 문서는 사람이 통째로 읽고 고친다. 시험의 주석은 장면 속 상태("기록은 … 없다")를 말한다.
const SKIP = /^docs\/|\.md$|(?:^|\/)(?:tests?|fixtures)\/|\.test\.[a-z]+$/;

export function scanned(path: string): boolean {
  return (HASH.test(path) || SLASH.test(path)) && !SKIP.test(path);
}

type Line = { line: number; text: string };

// 줄 단위로 읽는다. 문자열 안의 주석 기호는 가르지 못한다(경고 전용이라 받아들인다).
function commentLines(path: string, text: string): Line[] {
  const out: Line[] = [];
  const slash = SLASH.test(path);
  let inBlock = false;
  text.split("\n").forEach((raw, i) => {
    const t = raw.trim();
    let c: string | undefined;
    if (inBlock) {
      c = raw;
      if (raw.includes("*/")) inBlock = false;
    } else if (slash ? t.startsWith("/*") : /\{\{-?\s*\/\*/.test(raw)) {
      // helm 템플릿의 {{/* … */}}도 여러 줄 주석이다.
      c = raw;
      inBlock = !raw.includes("*/");
    } else if (slash) {
      c = t.startsWith("//") ? t.slice(2) : raw.match(/\s\/\/\s(.*)$/)?.[1];
    } else {
      c = t.startsWith("#") ? t.slice(1) : raw.match(/\s#\s(.*)$/)?.[1];
    }
    if (c !== undefined) out.push({ line: i + 1, text: c });
  });
  return out;
}

export function checkCommentClaims(files: { path: string; text: string }[]): Claim[] {
  const out: Claim[] = [];
  for (const f of files) {
    // 이어진 주석 줄은 한 덩이다. 번호는 덩이 어디에 있어도 된다.
    const blocks: Line[][] = [];
    for (const l of commentLines(f.path, f.text)) {
      const last = blocks[blocks.length - 1];
      const prev = last?.[last.length - 1];
      if (last && prev && prev.line + 1 === l.line) last.push(l);
      else blocks.push([l]);
    }
    for (const b of blocks) {
      if (REF.test(b.map((l) => l.text).join("\n"))) continue;
      for (const l of b) {
        for (const rule of CLAIM_RULES) {
          if (RULE_RE[rule]?.test(l.text)) out.push({ rule, path: f.path, line: l.line, text: l.text.trim() });
        }
      }
    }
  }
  return out;
}
