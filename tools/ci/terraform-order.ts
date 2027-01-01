// 값이 같아 terraform test가 구별하지 못하는 적용 순서를 `terraform graph`의 의존 관계로 본다(단계 terraform).
import type { Violation } from "./lib";

// later가 earlier에 직접, 또는 다른 자원을 거쳐 기대는지. dot은 `terraform graph`의 출력이고 간선 "a" -> "b"는 a가 b를 기다린다는 뜻이다.
// 함정: Terraform은 돌아가는 길이 있는 간선을 출력에서 뺀다. 직접 간선만 찾으면 순서가 지켜지는데도 실패할 수 있어 길을 따라간다.
export function checkApplyOrder(dot: string, where: string, later: string, earlier: string): Violation[] {
  const nodes = new Set<string>();
  const waits = new Map<string, string[]>();
  for (const line of dot.split("\n")) {
    const edge = line.match(/^\s*"([^"]+)" -> "([^"]+)";$/);
    if (edge) waits.set(edge[1], [...(waits.get(edge[1]) ?? []), edge[2]]);
    const node = line.match(/^\s*"([^"]+)" \[label=/);
    if (node) nodes.add(node[1]);
  }
  const missing = [later, earlier].filter((n) => !nodes.has(n));
  if (missing.length > 0) return [{ rule: "terraform-order", where, message: `terraform graph에 ${missing.join(", ")}가 없어 적용 순서를 볼 수 없다. 자원 이름을 바꿨으면 이 검사의 이름도 바꾼다` }];
  const seen = new Set([later]);
  for (const n of seen) for (const next of waits.get(n) ?? []) seen.add(next);
  if (seen.has(earlier)) return [];
  return [{ rule: "terraform-order", where, message: `${later}가 ${earlier}에 기대지 않는다. 값이 같아도 적용 순서가 사라진다. 같은 이름이 든 local 대신 ${earlier}를 직접 참조한다` }];
}

export function checkApplyOrderCases(): Violation[] {
  const node = (n: string) => `  "${n}" [label="${n}"];\n`;
  const edge = (a: string, b: string) => `  "${a}" -> "${b}";\n`;
  const all = node("t.fence") + node("t.bot") + node("t.mid");
  // [이름, 그래프, 기대 위반의 메시지 앞부분]
  const cases: [string, string, string | undefined][] = [
    ["직접 기댐", all + edge("t.fence", "t.bot"), undefined],
    ["다른 자원을 거쳐 기댐", all + edge("t.fence", "t.mid") + edge("t.mid", "t.bot"), undefined],
    ["기대지 않음", all + edge("t.mid", "t.fence") + edge("t.mid", "t.bot"), "t.fence가 t.bot에 기대지 않는다"],
    ["거꾸로 기댐", all + edge("t.bot", "t.fence"), "t.fence가 t.bot에 기대지 않는다"],
    ["먼저 만들 자원이 없음", node("t.fence"), "terraform graph에 t.bot가 없어"],
    ["나중에 바꿀 자원이 없음", node("t.bot"), "terraform graph에 t.fence가 없어"],
    ["빈 출력", "", "terraform graph에 t.fence, t.bot가 없어"],
  ];
  return cases.flatMap(([name, body, want]) => {
    const got = checkApplyOrder(`digraph G {\n${body}}\n`, name, "t.fence", "t.bot").map((v) => v.message);
    const ok = want === undefined ? got.length === 0 : got.length === 1 && got[0].startsWith(want);
    return ok ? [] : [{ rule: "fixture", where: `terraform order: ${name}`, message: `기대 ${want ?? "통과"}, 실제 ${got.join(" / ") || "통과"}` }];
  });
}
