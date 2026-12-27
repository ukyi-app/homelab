// 단계와 묶음을 여러 프로세스로 함께 돌리는 실행기(main.ts, cli-tests.ts). 검사 대부분이 동기 자식 프로세스(lib.ts run)나 계산이라
// 한 프로세스 안에서는 겹쳐 돌지 못한다.
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { type Violation, ROOT, tempDir } from "./lib";

// weight: 긴 것부터 시작하려는 어림(초). 틀려도 결과는 같고 끝나는 때만 달라진다.
// quiet: 실제 시간을 재는 시험. 다른 일이 모두 끝난 뒤 절반의 자리에서만 돈다. 자리를 다 채우면 CPU를 나눠 써 짧은 상한을 넘긴다.
export type Job = { name: string; cmd: string[]; weight: number; quiet?: boolean };
// code는 신호로 끝났으면 null이다. out은 stdout과 stderr를 나온 차례대로 이은 것이다.
export type JobResult = { name: string; code: number | null; signal: string | null; out: string; ms: number };

// 함께 돌리는 프로세스 수. 기본은 코어 수, 많아야 4다. 운영 노드에서도 같은 명령을 돌려 코어와 메모리를 다 쓰지 않는다.
export const JOBS_ENV = "HOMELAB_CI_JOBS";
const DEFAULT_MAX = 4;
export function workers(env: Record<string, string | undefined>, cores = availableParallelism()): number {
  const v = env[JOBS_ENV];
  if (v === undefined || v === "") return Math.max(1, Math.min(DEFAULT_MAX, cores));
  if (!/^([1-9]|1[0-6])$/.test(v)) throw new Error(`${JOBS_ENV}는 1부터 16까지의 정수다. 지금 ${JSON.stringify(v)}`);
  return Number(v);
}

// 모든 일을 끝까지 돌린다. 하나가 실패해도 나머지를 멈추지 않는다. 일이 끝날 때마다 done을 부른다. 결과는 jobs의 차례다.
export async function runJobs(jobs: Job[], slots: number, done: (r: JobResult) => void = () => {}): Promise<JobResult[]> {
  const results = new Map<Job, JobResult>();
  const live = new Set<Bun.Subprocess>();
  // 이 프로세스가 신호나 예외로 먼저 끝나면 자식이 남아 CPU와 임시 폴더를 계속 쓴다.
  const kill = () => {
    for (const p of live) p.kill("SIGTERM");
  };
  process.on("exit", kill);
  const dir = tempDir("jobs");
  const one = async (job: Job, i: number) => {
    const t0 = performance.now();
    const log = join(dir, `${i}.log`);
    let r: Pick<JobResult, "code" | "signal">;
    let failed = "";
    // 두 출력을 한 파일로 받는다. 파이프 둘로 받으면 오류 문구가 어느 시험 뒤에 나왔는지 잃는다.
    const fd = openSync(log, "w");
    try {
      const p = Bun.spawn(job.cmd, { cwd: ROOT, env: process.env, stdin: "ignore", stdout: fd, stderr: fd });
      live.add(p);
      await p.exited;
      live.delete(p);
      r = { code: p.exitCode, signal: p.signalCode === null ? null : String(p.signalCode) };
    } catch (e) {
      failed = `띄우지 못했다: ${(e as Error).message}`;
      r = { code: 127, signal: null };
    } finally {
      closeSync(fd);
    }
    const res = { name: job.name, ...r, out: `${readFileSync(log, "utf8")}${failed}`, ms: performance.now() - t0 };
    results.set(job, res);
    done(res);
  };
  const phase = async (list: Job[], n: number) => {
    const queue = [...list].sort((a, b) => b.weight - a.weight);
    await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await one(job, jobs.indexOf(job));
    }));
  };
  try {
    await phase(jobs.filter((j) => !j.quiet), slots);
    await phase(jobs.filter((j) => j.quiet), Math.max(1, Math.floor(slots / 2)));
  } finally {
    kill();
    process.off("exit", kill);
  }
  return jobs.map((j) => results.get(j)!);
}

// 프로세스가 끝난 모양. 0으로 끝났으면 undefined다.
export const badExit = (r: JobResult): string | undefined => (r.code === 0 ? undefined : r.signal ? `신호 ${r.signal}로 끝났다` : `exit ${r.code}`);

// 무게를 고르게 나눈다. 무거운 것부터 가장 가벼운 묶음에 넣는다. 빈 묶음은 내지 않는다.
export function balance<T>(items: T[], n: number, weight: (x: T) => number): T[][] {
  const bins = Array.from({ length: n }, () => ({ sum: 0, items: [] as T[] }));
  for (const x of [...items].sort((a, b) => weight(b) - weight(a))) {
    const b = bins.reduce((m, c) => (c.sum < m.sum ? c : m));
    b.items.push(x);
    b.sum += weight(x);
  }
  return bins.map((b) => b.items).filter((b) => b.length > 0);
}

// 실행기의 시험: 결과가 빠지거나 바뀌지 않는지, 동시에 도는 수가 자리 수를 넘지 않는지, quiet가 나머지 뒤에 도는지.
export async function checkRunner(): Promise<Violation[]> {
  const out: Violation[] = [];
  const expect = (where: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) out.push({ rule: "ci-runner", where, message: `${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` });
  };
  const scripts = tempDir("runner");
  const sh = (name: string, script: string, o: Partial<Job> = {}): Job => {
    const path = join(scripts, `${name}.sh`);
    writeFileSync(path, script);
    return { name, cmd: ["bash", path], weight: 1, ...o };
  };
  const mixed = await runJobs([
    sh("성공", "echo out; echo err >&2; echo out2"),
    sh("실패", "echo why; exit 3", { weight: 9 }),
    sh("신호", "kill -KILL $$"),
    { name: "없는 명령", cmd: [join(scripts, "none")], weight: 1 },
    sh("실패 뒤", "echo ran", { weight: 0 }),
  ], 1);
  expect("이름의 차례", mixed.map((r) => r.name), ["성공", "실패", "신호", "없는 명령", "실패 뒤"]);
  expect("끝난 모양", mixed.map(badExit), [undefined, "exit 3", "신호 SIGKILL로 끝났다", "exit 127", undefined]);
  expect("나온 차례대로의 출력", mixed[0].out, "out\nerr\nout2\n");
  expect("실패한 일의 출력", mixed[1].out, "why\n");

  // 저마다 시작과 끝을 한 줄씩 적는다. 짝이 될 때까지 기다리게 해, 자리가 둘이면 반드시 둘이 겹친다.
  const dir = tempDir("runner");
  const ledger = join(dir, "ledger");
  writeFileSync(ledger, "");
  const note = (n: string) => `echo + >>${ledger}; touch ${dir}/${n}; for _ in $(seq 200); do [ -e ${dir}/a ] && [ -e ${dir}/b ] && break; sleep 0.05; done; [ -e ${dir}/a ] && [ -e ${dir}/b ] || exit 9; echo - >>${ledger}`;
  const quiet = (n: string) => sh(n, `echo q+ >>${ledger}; sleep 0.05; echo q- >>${ledger}`, { quiet: true, weight: 99 });
  const both = await runJobs([quiet("q1"), quiet("q2"), sh("a", note("a")), sh("b", note("b")), sh("c", note("c")), sh("d", note("d"))], 2);
  expect("겹쳐 돈 일이 모두 끝남", both.map(badExit), both.map(() => undefined));
  const lines = existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n") : [];
  let now = 0;
  let max = 0;
  for (const l of lines) max = Math.max(max, (now += l.endsWith("+") ? 1 : -1));
  expect("동시에 돈 수", max, 2);
  expect("quiet는 마지막에 하나씩", lines.slice(-4), ["q+", "q-", "q+", "q-"]);

  expect("묶음 나누기", balance([5, 4, 3, 3, 1], 2, (x) => x), [[5, 3], [4, 3, 1]]);
  expect("일보다 많은 묶음", balance([1], 3, (x) => x), [[1]]);
  expect("기본 자리 수", [1, 2, 4, 12].map((c) => workers({}, c)), [1, 2, 4, 4]);
  expect("정한 자리 수", workers({ [JOBS_ENV]: "2" }, 12), 2);
  for (const v of ["0", "17", "2.5", "all"]) {
    let threw = false;
    try {
      workers({ [JOBS_ENV]: v }, 4);
    } catch {
      threw = true;
    }
    expect(`${JOBS_ENV}=${v} 거절`, threw, true);
  }
  return out;
}
