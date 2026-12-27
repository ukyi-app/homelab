// homelab CLI 시험(단계 cli)을 파일마다 한 프로세스로 나눈다. 시험은 파일 안에서만 순서와 전역 상태를 나눠 쓰고, 임시 폴더는 감싸개(cli/test/run.ts)가
// 실행마다 따로 만든다.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Violation, ROOT, gitFiles, tempDir } from "./lib";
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

// 시험 파일마다 bun이 적는 JUnit 보고 파일. 통과 수는 여기서만 읽는다. 로그에는 시험이 출력한 글이 섞여, 요약과 같은 모양의 글을 통과로 센다.
const reports = new Map<string, string>();

// 경로 앞의 ./는 bun test가 이름 일부가 아니라 그 파일 하나로 읽게 한다.
export function cliJobs(files: string[] = cliTestFiles()): Job[] {
  const dir = tempDir("cli-junit");
  return files.map((f, i) => {
    const text = readFileSync(join(ROOT, f), "utf8");
    const report = join(dir, `${i}.xml`);
    reports.set(f, report);
    return { name: f, cmd: [process.execPath, "cli/test/run.ts", "--reporter=junit", `--reporter-outfile=${report}`, `./${f}`], weight: text.length / 1500, quiet: TIMED.test(text) };
  });
}

// 보고 파일의 통과 수와 실행 수(건너뛴 시험은 뺀다). 가릴 수 없으면 그 이유를 글로 돌려준다.
// 함정(bun 1.4.5 실측): 시험이 0건이거나 시험이 process.exit(0)을 부르면 bun은 보고 파일 없이 0으로 끝난다.
function readCounts(name: string): { pass: number; ran: number } | string {
  const path = reports.get(name);
  if (!path || !existsSync(path)) return "시험 결과 보고가 없다(시험이 0건이거나 도중에 끝났다)";
  const roots: (string | null)[][] = [];
  const files: (string | null)[] = [];
  let closed = 0;
  new HTMLRewriter()
    .on("testsuites", {
      element(e) {
        roots.push(["tests", "failures", "skipped"].map((k) => e.getAttribute(k)));
        e.onEndTag(() => void closed++);
      },
    })
    .on("testsuites > testsuite", { element: (e) => void files.push(e.getAttribute("file")) })
    .transform(readFileSync(path, "utf8"));
  if (roots.length !== 1 || closed !== 1 || !roots[0].every((n) => n !== null && /^\d+$/.test(n))) return "시험 결과 보고가 불완전하다";
  if (files.length !== 1 || files[0] !== name) return `시험 결과 보고가 이 파일 하나의 것이 아니다: ${files.join(", ") || "0개"}`;
  const [tests, failures, skipped] = roots[0].map(Number);
  return { pass: tests - failures - skipped, ran: tests - skipped };
}

// 파일마다 시험이 하나 이상 통과하고 0으로 끝나야 한다. files는 돌았어야 하는 목록이다.
export function mergeCliTests(results: JobResult[], files: string[] = cliTestFiles()): Violation[] {
  const out: Violation[] = [];
  const v = (where: string, message: string) => out.push({ rule: "cli", where, message });
  const ran = results.map((r) => r.name).sort();
  if (JSON.stringify(ran) !== JSON.stringify([...files].sort())) v(DIR, `돈 파일 ${ran.length}개가 시험 파일 ${files.length}개와 다르다: ${[...files.filter((f) => !ran.includes(f)), ...ran.filter((f, i) => !files.includes(f) || ran.indexOf(f) !== i)].join(", ")}`);
  let total = 0;
  for (const r of results) {
    const bad = badExit(r);
    const n = readCounts(r.name);
    if (typeof n !== "string") total += n.pass;
    if (bad) v(r.name, `bun test ${bad}`);
    else if (typeof n === "string") v(r.name, n);
    else if (n.pass <= 0 || n.ran <= 0) v(r.name, `통과한 시험이 ${n.pass}건이다(실행 ${n.ran}건)`);
  }
  console.log(`cli 시험 파일 ${results.length}개, 통과 ${total}건`);
  return out;
}

// mergeCliTests의 음성 사례. 묶음 하나가 빠지거나 0건이거나 떨어졌는데 단계가 통과하면 드러난다.
export function checkCliMerge(): Violation[] {
  const files = ["cli/a.test.ts", "cli/b.test.ts"];
  const summary = (n: number) => `\n ${n} pass\n 0 fail\nRan ${n} tests across 1 file. [1.00ms]\n`;
  const xml = (file: string, tests: number, skipped = 0) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="${tests}" assertions="0" failures="0" skipped="${skipped}" time="0.03">\n  <testsuite name="${file}" file="${file}" tests="${tests}" assertions="0" failures="0" skipped="${skipped}" time="0.02" hostname="h">\n    <testsuite name="묶음" file="${file}" line="1" tests="${tests}" assertions="0" failures="0" skipped="${skipped}" time="0" hostname="h">\n      <testcase name="t" classname="묶음" time="0" file="${file}" line="1" assertions="0" />\n    </testsuite>\n  </testsuite>\n</testsuites>\n`;
  const ok = (name: string, over: Partial<JobResult> = {}): JobResult => ({ name, code: 0, signal: null, ms: 1, out: summary(2), ...over });
  const [a, b] = files.map((f) => ok(f));
  const good = xml(files[1], 2);
  const none = "시험 결과 보고가 없다(시험이 0건이거나 도중에 끝났다)";
  const broken = "시험 결과 보고가 불완전하다";
  // [이름, 결과, 둘째 파일의 보고(undefined면 없음), 기대 위반]
  const cases: [string, JobResult[], string | undefined, string[]][] = [
    ["모두 통과", [a, b], good, []],
    ["파일 하나가 돌지 않음", [a], good, ["돈 파일 1개가 시험 파일 2개와 다르다: cli/b.test.ts"]],
    ["같은 파일이 두 번 돎", [a, b, b], good, ["돈 파일 3개가 시험 파일 2개와 다르다: cli/b.test.ts"]],
    ["시험이 떨어짐", [a, ok(files[1], { code: 1 })], good, ["bun test exit 1"]],
    ["신호로 끝남", [a, ok(files[1], { code: null, signal: "SIGKILL", out: "" })], undefined, ["bun test 신호 SIGKILL로 끝났다"]],
    ["성공 문구를 출력한 시험 0건", [a, ok(files[1], { out: `${summary(1)}${summary(0)}` })], undefined, [none]],
    ["모두 건너뜀", [a, b], xml(files[1], 2, 2), ["통과한 시험이 0건이다(실행 0건)"]],
    ["잘린 보고", [a, b], good.slice(0, good.indexOf("</testsuites>")), [broken]],
    ["수가 없는 보고", [a, b], good.replaceAll(' tests="2"', ""), [broken]],
    ["다른 파일의 보고", [a, b], xml(files[0], 2), ["시험 결과 보고가 이 파일 하나의 것이 아니다: cli/a.test.ts"]],
  ];
  const out: Violation[] = [];
  const saved = new Map(reports);
  for (const [name, results, report, want] of cases) {
    const dir = tempDir("cli-junit");
    for (const [i, text] of [xml(files[0], 2), report].entries()) {
      const path = join(dir, `${i}.xml`);
      if (text !== undefined) writeFileSync(path, text);
      reports.set(files[i], path);
    }
    const got = quietly(() => mergeCliTests(results, files)).map((v) => v.message);
    if (JSON.stringify(got) !== JSON.stringify(want)) out.push({ rule: "ci-runner", where: `cli 합치기: ${name}`, message: `${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` });
  }
  reports.clear();
  for (const [k, p] of saved) reports.set(k, p);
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
