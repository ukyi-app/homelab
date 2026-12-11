// homelab db add: PostgreSQL 연결(설계 C.7, G 시나리오 2).
// 데이터 values(역할·DB)와 앱 values(uses.postgres)를 한 PR에 넣는다. 데이터 Application이 늦으면 마이그레이션 Job이
// 한 번 실패하고 retry로 수렴한다(실측). 마이그레이션 명령은 앱 values의 몫이라 건드리지 않는다.
import { defineCommand, type Observation, type ReadCtx, type Step } from "../core/command";
import { APP_NAME, appNameProblem } from "../core/names";
import { prStep } from "../core/pr";
import { CliError, UsageError } from "../core/result";
import { DATA_VALUES_HEADER as HEADER, editValues as edit, envProblem, valuesMap as obj } from "../core/values";

const same = (detail: string): Observation => ({ state: "same", action: "none", detail });

export function dbValues(current: string | null, latestChart: string): string | null {
  const now = obj(current);
  return edit(current, HEADER, { ...(current === null ? { chartVersion: latestChart } : {}), postgres: { ...(now.postgres ?? {}), enabled: true } });
}

export function appUsesPostgres(current: string): string | null {
  const now = obj(current);
  const out = edit(current, "", { uses: { ...(now.uses ?? {}), postgres: true } });
  const problem = out === null ? null : envProblem(obj(out));
  if (problem) throw new Error(problem);
  return out;
}

function latestData(ctx: ReadCtx): string {
  const r = ctx.gh.get("repos/ukyi-app/homelab/git/matching-refs/tags/data-chart-v");
  const vs = (Array.isArray(r.json) ? r.json : []).map((x: any) => /^refs\/tags\/data-chart-v([0-9]+\.[0-9]+\.[0-9]+)$/.exec(String(x?.ref))?.[1]).filter(Boolean) as string[];
  const cmp = (a: string, b: string) => a.split(".").map(Number).reduce((d, n, i) => d || n - Number(b.split(".")[i]), 0);
  const v = vs.sort(cmp).at(-1);
  if (r.status !== 200 || !v) throw new CliError(`차트 태그 data-chart-v*를 읽지 못했다(HTTP ${r.status})`, "gh auth status로 로그인을 확인한 뒤 다시 실행한다");
  return v;
}

export default defineCommand({
  path: ["db", "add"],
  summary: "PostgreSQL 붙이기 (PR)",
  help: {
    about: "앱에 PostgreSQL DB를 붙입니다. 비밀번호를 Infisical에 만들고(없을 때만) 데이터 설정(data/<app>/)과 앱 설정을 바꾸는 PR을 엽니다.",
    examples: ["homelab db add smoke", "homelab db add smoke --apply"],
    related: ["app add", "db rotate", "status"],
  },
  kind: "change",
  args: [{ name: "app", required: true, help: "앱 이름", pattern: APP_NAME }],
  flags: [],
  async run(ctx, input) {
    const app = input.args.app as string;
    const problem = appNameProblem(app);
    if (problem) throw new UsageError(problem);
    const appPath = `apps/${app}/values.yaml`;
    const dataPath = `data/${app}/values.yaml`;
    const folder = `/apps/${app}/postgres`;
    const chart = latestData(ctx);
    const registered = ctx.repo.readFile(appPath, ctx.repo.mainSha()) !== null;

    const steps: Step[] = [
      {
        id: "registered",
        target: `등록 ${appPath}`,
        async read() {
          return !registered ? { state: "missing", action: "none", detail: "없음(등록 전)", next: `homelab app add ${app} --postgres` } : same("있음");
        },
      },
      {
        id: "infisical-password",
        target: `Infisical homelab/prod ${folder}/PASSWORD`,
        async read(c) {
          if (!c.infisical.folderExists(`/apps/${app}`) || !c.infisical.folderExists(folder)) return { state: "missing", action: "create", detail: "없음 → 생성(폴더 포함)" };
          return c.infisical.has(folder, "PASSWORD") ? same("있음 (그대로 사용)") : { state: "missing", action: "create", detail: "없음 → 생성" };
        },
        async apply(w) {
          if (!w.infisical.folderExists(`/apps/${app}`) || !w.infisical.folderExists(folder)) w.infisical.createFolder(folder);
          if (!w.infisical.has(folder, "PASSWORD")) w.infisical.setValue(folder, "PASSWORD", w.generatePassword());
        },
      },
      prStep({
        command: "db add",
        app,
        title: `db add: ${app}`,
        body: `homelab db add가 만든 PR이다(설계 C.7). ${app}에 공유 PostgreSQL 역할·DB(data)와 DATABASE_URL(앱)을 연결한다. 비밀번호는 Infisical ${folder}/PASSWORD에만 있다.`,
        files: [dataPath, appPath],
        edit(cur) {
          // 등록 전이면(앱 values 없음) 등록 단계가 막는다. 여기서는 내용을 바꾸지 않는다.
          return { [dataPath]: dbValues(cur[dataPath], chart), [appPath]: cur[appPath] === null ? null : appUsesPostgres(cur[appPath]) };
        },
        describe: (path, before, after) => (path === dataPath ? (before === null ? "생성 (postgres)" : "postgres.enabled → true") : `uses.postgres: ${obj(before).uses?.postgres === true} → ${obj(after).uses?.postgres === true}`),
      }),
    ];
    return ctx.engine({ command: "db add", app, steps, notes: ["데이터 Application이 늦으면 마이그레이션 Job이 한 번 실패하고 retry로 수렴한다(시나리오 2)"] });
  },
});
