// 올리브 대상 목록. 실행 파일에 들어간 목록이 저장소의 platform/olive/targets.yaml과 같은지 파일을 직접 읽어 대조한다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canBeOff, oliveTargets, parseOliveTargets } from "../../src/core/olive-targets";

const FILE = join(import.meta.dir, "..", "..", "..", "platform", "olive", "targets.yaml");
const good = { id: "a", kind: "executor", namespace: "ns-a", deployment: "dep", declaredBy: "", stop: true, start: false };

describe("올리브 대상 목록", () => {
  test("저장소의 targets.yaml과 칸까지 같다", () => {
    const raw = Bun.YAML.parse(readFileSync(FILE, "utf8")) as { targets: unknown[] };
    expect(oliveTargets()).toEqual(raw.targets as any);
    expect(oliveTargets().length).toBeGreaterThan(0);
  });

  test("꼴이 다르면 빈 목록으로 넘어가지 않고 던진다", () => {
    const bad: unknown[] = [
      null,
      {},
      { targets: [] },
      { targets: "x" },
      { targets: [{ ...good, stop: "true" }] },
      { targets: [{ ...good, namespace: "Bad_NS" }] },
      { targets: [{ ...good, deployment: undefined }] },
      { targets: [good, good] },
      { targets: [{ ...good, roles: "diagnosis" }] },
      { targets: [{ ...good, roles: [1] }] },
      { targets: [{ ...good, roles: ["isolated_reader"], role: 1 }] },
      { targets: [{ ...good, roles: ["isolated_reader"], role: "pr_review" }] },
      { targets: [{ ...good, role: "isolated_reader" }] },
    ];
    for (const raw of bad) expect(() => parseOliveTargets(raw)).toThrow("올리브 대상");
  });

  test("켜고 끌 수 있는 대상은 세션과 진단이 아닌 실행기다. 감독과 진단은 늘 있어야 한다", () => {
    const always = oliveTargets().filter((t) => t.declaredBy === "platform/olive" && !canBeOff(t));
    expect(always.map((t) => t.id).sort()).toEqual(["diagnosis", "supervisor"]);
    const rows: [string, string | undefined, string, boolean][] = [
      ["supervisor", undefined, "platform/olive", false],
      ["executor", "diagnosis", "platform/olive", false],
      ["session", undefined, "platform/olive", true],
      ["executor", "isolated_reader", "platform/olive", true],
      ["executor", "code_author", "platform/olive", true],
      ["executor", "pr_review", "platform/olive", true],
      ["writer", undefined, "platform/sandbox", false],
    ];
    for (const [kind, role, declaredBy, off] of rows) expect([kind, role, canBeOff({ kind, role, declaredBy })]).toEqual([kind, role, off]);
  });

  test("허용 역할 목록(roles)은 길이를 막지 않고 배정 역할(role)은 그 안의 값 하나로 들고 있다", () => {
    const two = { ...good, roles: ["isolated_reader", "pr_review"], role: "isolated_reader" };
    expect(parseOliveTargets({ targets: [two] })).toEqual([two]);
  });
});
