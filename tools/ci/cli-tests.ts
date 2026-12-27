// homelab CLI 시험(단계 cli)을 파일마다 한 프로세스로 나눈다. 시험은 파일 안에서만 순서와 전역 상태를 나눠 쓰고, 임시 폴더는 감싸개(cli/test/run.ts)가
// 실행마다 따로 만든다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Violation, ROOT, gitFiles } from "./lib";
import { type Job, type JobResult, badExit } from "./parallel";

const DIR = "cli/";
// bun test가 시험으로 여기는 파일 이름(Bun 문서 "Test file patterns").
const TEST_FILE = /[._](test|spec)\.(js|jsx|ts|tsx|cjs|mjs|cts|mts)$/;
// 실제 시간을 재거나 정한 만큼 자는 시험. 상한이 1초인 것도 있어 자리를 다 채운 채 돌리지 않는다(parallel.ts quiet).
const TIMED = /\bDate\.now\(\) - [a-z]\w*\)?[;)]|\bBun\.sleep(Sync)?\(/;

// 목록은 폴더에서 찾는다. 새 시험 파일은 저절로 든다. 추적한 파일이 여기서 빠지면(찾는 식이 깨짐) 던진다.
export function cliTestFiles(): string[] {
  const files = [...new Bun.Glob(`${DIR}**/*`).scanSync({ cwd: ROOT, onlyFiles: true })].filter((f) => TEST_FILE.test(f) && !f.includes("node_modules/")).sort();
  const lost = gitFiles(DIR).filter((f) => TEST_FILE.test(f) && !files.includes(f));
  if (files.length === 0 || lost.length > 0) throw new Error(`${DIR}의 시험 파일을 찾지 못했다: ${lost.join(", ") || "0개"}`);
  return files;
}

// 경로 앞의 ./는 bun test가 이름 일부가 아니라 그 파일 하나로 읽게 한다.
export const cliJobs = (files: string[] = cliTestFiles()): Job[] =>
  files.map((f) => {
    const text = readFileSync(join(ROOT, f), "utf8");
    return { name: f, cmd: [process.execPath, "cli/test/run.ts", `./${f}`], weight: text.length / 1500, quiet: TIMED.test(text) };
  });

// 파일마다 시험이 하나 이상 통과하고 0으로 끝나야 한다. files는 돌았어야 하는 목록이다.
export function mergeCliTests(results: JobResult[], files: string[] = cliTestFiles()): Violation[] {
  const out: Violation[] = [];
  const v = (where: string, message: string) => out.push({ rule: "cli", where, message });
  const ran = results.map((r) => r.name).sort();
  if (JSON.stringify(ran) !== JSON.stringify([...files].sort())) v(DIR, `돈 파일 ${ran.length}개가 시험 파일 ${files.length}개와 다르다: ${[...files.filter((f) => !ran.includes(f)), ...ran.filter((f, i) => !files.includes(f) || ran.indexOf(f) !== i)].join(", ")}`);
  let total = 0;
  for (const r of results) {
    const bad = badExit(r);
    const pass = Number(r.out.match(/^\s*(\d+) pass$/m)?.[1] ?? 0);
    total += pass;
    if (bad) v(r.name, `bun test ${bad}`);
    else if (pass === 0) v(r.name, "통과한 시험이 0건이다");
    else if (!/^Ran \d+ tests? across 1 file\./m.test(r.out)) v(r.name, "bun test가 이 파일 하나만 돌렸다는 끝줄이 없다");
  }
  console.log(`cli 시험 파일 ${results.length}개, 통과 ${total}건`);
  return out;
}

// mergeCliTests의 음성 사례. 묶음 하나가 빠지거나 0건이거나 떨어졌는데 단계가 통과하면 드러난다.
export function checkCliMerge(): Violation[] {
  const ok = (name: string, over: Partial<JobResult> = {}): JobResult => ({ name, code: 0, signal: null, ms: 1, out: "\n 2 pass\n 0 fail\nRan 2 tests across 1 file. [1.00ms]\n", ...over });
  const files = ["cli/a.test.ts", "cli/b.test.ts"];
  const [a, b] = files.map((f) => ok(f));
  const cases: [string, JobResult[], string[]][] = [
    ["모두 통과", [a, b], []],
    ["파일 하나가 돌지 않음", [a], ["돈 파일 1개가 시험 파일 2개와 다르다: cli/b.test.ts"]],
    ["같은 파일이 두 번 돎", [a, b, b], ["돈 파일 3개가 시험 파일 2개와 다르다: cli/b.test.ts"]],
    ["시험이 떨어짐", [a, ok(files[1], { code: 1 })], ["bun test exit 1"]],
    ["신호로 끝남", [a, ok(files[1], { code: null, signal: "SIGKILL", out: "" })], ["bun test 신호 SIGKILL로 끝났다"]],
    ["시험 0건", [a, ok(files[1], { out: "\n 0 pass\n 0 fail\nRan 0 tests across 1 file. [1.00ms]\n" })], ["통과한 시험이 0건이다"]],
    ["끝줄 없음", [a, ok(files[1], { out: "\n 2 pass\n" })], ["bun test가 이 파일 하나만 돌렸다는 끝줄이 없다"]],
  ];
  const out: Violation[] = [];
  for (const [name, results, want] of cases) {
    const got = quietly(() => mergeCliTests(results, files)).map((v) => v.message);
    if (JSON.stringify(got) !== JSON.stringify(want)) out.push({ rule: "ci-runner", where: `cli 합치기: ${name}`, message: `${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` });
  }
  return out;
}

// 합치는 함수가 내는 요약 줄을 시험에서는 보이지 않는다. 진짜 요약과 섞이면 돈 수를 잘못 읽는다.
export function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}
