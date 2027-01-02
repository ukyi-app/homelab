// 관측 스택의 경보 검사(설계 C.3.7, U11). 룰 단위 시험(vmalert-tool), 룰마다 발화 시험이 있는지, Alertmanager 설정.
// 도구는 PATH에서 찾는다: vmalert-tool-prod(vmutils), amtool(alertmanager). 로컬은 mise install, CI는 ci.yaml이 깐다.
import { basename, dirname, join } from "node:path";
import { type Violation, ROOT, gitFiles, parseAll, readText, run } from "./lib";
import { OLIVE_FAKE_MARK, OLIVE_TARGETS_FILE, readOliveRows, readOliveTargets, targetList } from "./olive";

const STACK = "platform/observability/stack";
export const RULES = `${STACK}/vmalert/rules`;
const TESTS = `${STACK}/vmalert/tests`;
const AM_CONFIG = `${STACK}/alertmanager/alertmanager.yml`;
// Telegram은 "dns-outage.md" 같은 상대 경로를 .md(몰도바) 도메인으로 자동 링크한다(라이브 실측). 그래서 전체 URL만 받는다.
export const RUNBOOK_BASE = "https://github.com/ukyi-app/homelab/blob/main/";

const OLIVE_RULE_FILE = `${RULES}/olive.yaml`;
// olive_self 라벨은 이 파일들의 경보만 단다. 검사는 파일들을 YAML 문서로 이어 함께 본다.
const OLIVE_RULE_FILES = [OLIVE_RULE_FILE, `${RULES}/olive-worker.yaml`, `${RULES}/olive-model.yaml`, `${RULES}/olive-session.yaml`, `${RULES}/olive-account.yaml`];
const VECTOR_FILE = `${STACK}/vector/vector.yaml`;
const OLIVE_ALERT_FIXTURES = "tools/ci/fixtures/alerting/*.yaml";
const OLIVE_MARKER_LABEL = "annotation_homelab_ukyi_app_olive_started";
// 가짜 자격 표식(OLIVE_FAKE_MARK)은 다는 쪽(올리브 차트), 지표로 내는 쪽(kube-state-metrics), 읽는 쪽(규칙)이 같은 이름이어야 한다.
const OLIVE_FAKE_LABEL = `annotation_${OLIVE_FAKE_MARK.replace(/[^A-Za-z0-9]/g, "_")}`;
const OLIVE_NAMESPACES_FILE = "platform/olive/templates/namespaces.yaml";
// 사람이 손봐야 낫는 StopFailure의 이름과 경보 글이 가르는 종류. 저절로 낫는 오류(rate_limit, overloaded 등)를 더하면 일시 오류가 경보를 울리고 푼다.
const OLIVE_AUTH_KINDS: Record<string, string> = {
  authentication_failed: "login",
  oauth_org_not_allowed: "login",
  cloud_credential_error: "login",
  account_on_hold: "account",
  billing_error: "account",
};
// 모델 자격을 보는 경보. 자격이 가짜인 클러스터에서는 모두 빠져야 한다.
const OLIVE_CREDENTIAL_ALERTS = ["OliveModelAuthFailed", "OliveModelTokenRefused", "OliveModelCheckUnknown", "OliveAccountLocked", "OliveAccountMoved", "OliveAccountRefused", "OliveAccountAllBlocked"];
// 토큰이 끊겼는지를 말해 주는 판정. 의심이나 모름을 더하면 0으로 바뀌어 울던 경보가 거짓으로 풀린다.
const OLIVE_TOKEN_VERDICTS = ["정상", "끊김"];
// 까닭 모를 멈춤의 종류. 경보 글은 blocked가 아니면 모두 세션이 새로 열린다고 적는다.
const OLIVE_STALL_STATES = ["blocked", "error"];
// 멈춤을 푸는 하나뿐인 줄. 글은 olive 저장소의 src/session/input.ts(TURN_ACCEPTED)와 src/main/session-executor.ts(log)가 정한다.
const OLIVE_TURN_ACCEPTED = "olive session-executor: 정상으로 끝난 턴의 보고를 받아들였다";
// 감독의 계정 줄, 배운 문장의 줄과 그 칸마다의 지표. 줄의 꼴은 ukyi-app/olive 저장소의 src/supervisor/accounts/와 src/supervisor/learned/watch.ts가 정한다. 칸의 이름이나 차례가 다르면 줄이 통째로 버려져 경보는 조용하고 하루 글은 계정을 확인하지 못했다고 적는다. 배운 문장의 수는 지표에 남지 않는다.
// 계정 이름의 꼴은 별칭만 받는다. 넓히면 이메일이나 토큰이 든 글이 라벨이 되어 Telegram까지 간다.
const OLIVE_SUPERVISOR_LINES: Record<string, { line: string; metrics: { field: string; name: string; tags: Record<string, string> }[] }> = {
  olive_accounts: {
    line: String.raw`^olive supervisor: account_watch account=(?P<account>[a-z0-9][a-z0-9-]{0,31}) locked=(?P<locked>[01]) moved=(?P<moved>[01]) refused_main=(?P<refused_main>[01]) refused_diagnosis=(?P<refused_diagnosis>[01])$`,
    metrics: [
      { field: "locked", name: "account_locked", tags: { account: "{{ account }}" } },
      { field: "moved", name: "account_moved", tags: { account: "{{ account }}" } },
      { field: "refused_main", name: "account_refused", tags: { account: "{{ account }}", role: "main" } },
      { field: "refused_diagnosis", name: "account_refused", tags: { account: "{{ account }}", role: "diagnosis" } },
    ],
  },
  olive_account_main: {
    line: String.raw`^olive supervisor: account_watch_main blocked=(?P<blocked>[01])$`,
    metrics: [{ field: "blocked", name: "account_main_blocked", tags: {} }],
  },
  olive_account_note: {
    line: String.raw`^olive supervisor: account_note picked=(?P<picked>[01]) expiring=(?P<expiring>[01]) unknown=(?P<unknown>[01])$`,
    metrics: ["picked", "expiring", "unknown"].map((field) => ({ field, name: `account_note_${field}`, tags: {} })),
  },
  olive_learned: {
    line: String.raw`^olive supervisor: learned_notes waiting=(?P<waiting>[0-9]{1,9}) merged=(?P<merged>[0-9]{1,9}) saved=(?P<saved>[0-9]{1,9}) corrected=(?P<corrected>[0-9]{1,9}) recorrected=(?P<recorrected>[0-9]{1,9}) dropped=(?P<dropped>[0-9]{1,9}) merged_ever=(?P<merged_ever>[0-9]{1,9})$`,
    metrics: [
      { field: "waiting", name: "learned_notes", tags: { state: "waiting" } },
      { field: "merged", name: "learned_notes", tags: { state: "merged" } },
      { field: "saved", name: "learned_count", tags: { event: "saved" } },
      { field: "corrected", name: "learned_count", tags: { event: "corrected" } },
      { field: "recorrected", name: "learned_count", tags: { event: "recorrected" } },
      { field: "dropped", name: "learned_count", tags: { event: "dropped" } },
      { field: "merged_ever", name: "learned_count", tags: { event: "merged" } },
    ],
  },
};
const OLIVE_VALUES_FILE = "platform/olive/values.yaml";
// 자리 묶임의 문턱은 실행의 기한에 종료 확인과 정리의 여유를 더한 값 이상이어야 한다. 모자라면 정상 실행에 운다.
const OLIVE_SLOT_MARGIN_S = 900;
const OLIVE_LOCK_NAME = "olive-stop";
const OLIVE_LOCK_OWNER_LABEL = "label_homelab_ukyi_app_olive_stop";
const OLIVE_LOCK_OWNER_VALUE = "lock";

type Rule = { alert?: string; record?: string; expr?: string; labels?: Record<string, string>; annotations?: { runbook?: string } };
type RuleFile = { groups?: { name: string; labels?: Record<string, string>; rules?: Rule[] }[] };
type TestFile = { rule_files?: string[]; tests?: { alert_rule_test?: { alertname: string; exp_alerts?: unknown[] }[] }[] };
type Matcher = { op: string; value: string };
type VectorConfig = { transforms: Record<string, { type?: string; source?: string; inputs?: string[]; condition?: string; route?: Record<string, string>; metrics?: { field?: string; name?: string; namespace?: string; tags?: Record<string, string> }[] }>; sinks: Record<string, { type?: string; inputs?: string[] }> };

// 연산자까지 읽는다. =~가 =로 바뀌면 값은 같아 보여도 실제 파드 이름에 맞지 않아 경보가 조용해진다.
function selectors(expr: string, metric: string): Record<string, Matcher>[] {
  return [...expr.matchAll(new RegExp(`\\b${metric}\\{([^}]*)\\}`, "g"))].map((m) => Object.fromEntries([...m[1].matchAll(/([a-zA-Z_]+)(=~|!~|!=|=)"([^"]*)"/g)].map((l) => [l[1], { op: l[2], value: l[3] }])));
}
const val = (m?: Matcher) => m?.value ?? "";
const is = (m: Matcher | undefined, op: string, value: string) => m?.op === op && m.value === value;

// 경보의 대상과 targets.yaml이 어긋나면 정지·꺼짐을 놓치거나 정지 대상이 아닌 파드로 거짓 경보가 난다.
// rawRows: 작성·리뷰의 줄까지 합친 대상(readOliveRows). 작업자 경보만 이것을 본다. 그 역할을 켜기 전에 규칙이 먼저 있어야 해서다.
// valuesText: 역할마다의 실행 기한(<대상 id>.limits.assignDeadlineMs)을 읽는 차트 값.
export function checkOliveAlerts(oliveText: string, rawTargets: unknown, others: { file: string; text: string }[], vectorText: string, rawRows: unknown, valuesText: string): Violation[] {
  const out: Violation[] = [];
  const bad = (message: string) => out.push({ rule: "olive-alert-targets", where: OLIVE_RULE_FILE, message });
  const same = (what: string, got: Set<string>, want: Set<string>) => {
    for (const w of want) if (!got.has(w)) bad(`${what}에 ${w}가 빠졌다(${OLIVE_TARGETS_FILE})`);
    for (const g of got) if (!want.has(g)) bad(`${what}의 ${g}가 ${OLIVE_TARGETS_FILE}의 대상이 아니다`);
  };
  // vmalert는 한 파일의 YAML 문서를 모두 평가한다. 첫 문서만 보면 둘째 문서의 그룹을 놓친다.
  const groupsOf = (text: string) => (parseAll(text) as RuleFile[]).flatMap((d) => d.groups ?? []);
  const rules = groupsOf(oliveText).flatMap((g) => g.rules ?? []);
  const expr = (name: string) => {
    const r = rules.find((x) => x.alert === name);
    if (!r) bad(`경보 ${name}가 없다`);
    return r?.expr ?? "";
  };
  for (const r of rules) if (r.alert && r.labels?.olive_self !== "true") bad(`${r.alert}에 olive_self: "true" 라벨이 없다. 봇 receiver로 샌다`);
  for (const o of others) {
    for (const g of groupsOf(o.text)) {
      // vmalert는 그룹 공통 라벨을 규칙마다 합친다. 그룹에 달아도 그 경보들이 봇 receiver를 건너뛴다.
      if (g.labels?.olive_self !== undefined) out.push({ rule: "olive-alert-targets", where: o.file, message: `규칙 그룹 ${g.name}의 공통 olive_self 라벨은 쓸 수 없다. ${OLIVE_RULE_FILES.join(", ")}의 경보만 단다` });
      for (const r of g.rules ?? []) if (r.labels?.olive_self !== undefined) out.push({ rule: "olive-alert-targets", where: o.file, message: `${r.alert}의 olive_self 라벨은 ${OLIVE_RULE_FILES.join(", ")}의 경보만 단다` });
    }
  }

  const targets = targetList(rawTargets);
  const pair = (t: { namespace: string; deployment: string }) => `${t.namespace}/${t.deployment}`;
  const startable = targets.filter((t) => t.start === true);
  const stoppable = targets.filter((t) => t.stop === true);

  const down = expr("OliveDownWhileEnabled");
  const ready = selectors(down, "kube_deployment_status_replicas_ready");
  same("OliveDownWhileEnabled의 켤 수 있는 대상", new Set(ready.map((s) => `${val(s.namespace)}/${val(s.deployment)}`)), new Set(startable.map(pair)));
  for (const s of ready) if (s.namespace?.op !== "=" || s.deployment?.op !== "=") bad(`OliveDownWhileEnabled의 ${val(s.namespace)} 선택자는 네임스페이스와 Deployment를 =로 맞춰야 한다`);
  const markers = selectors(down, "kube_namespace_annotations");
  same("OliveDownWhileEnabled의 표식 네임스페이스", new Set(markers.map((s) => val(s.namespace))), new Set(startable.map((t) => t.namespace)));
  for (const m of markers) {
    if (!is(m[OLIVE_MARKER_LABEL], "=", "true")) bad(`OliveDownWhileEnabled의 표식 선택자(${val(m.namespace)})는 ${OLIVE_MARKER_LABEL}="true"까지 맞춰야 한다`);
    if (m.namespace?.op !== "=") bad(`OliveDownWhileEnabled의 표식 선택자(${val(m.namespace)})는 네임스페이스를 =로 맞춰야 한다`);
  }

  const pods = selectors(expr("OlivePodsUpWhileStopped"), "kube_pod_info");
  for (const p of pods) {
    if (val(p.created_by_kind) !== "ReplicaSet" || !/^.+-\[a-z0-9\]\+$/.test(val(p.created_by_name))) bad(`OlivePodsUpWhileStopped의 ${val(p.namespace)} 선택자는 ReplicaSet과 <Deployment>-[a-z0-9]+로 골라야 한다`);
    if (p.namespace?.op !== "=" || p.created_by_kind?.op !== "=" || p.created_by_name?.op !== "=~") bad(`OlivePodsUpWhileStopped의 ${val(p.namespace)} 선택자는 namespace·created_by_kind를 =로, created_by_name을 =~로 맞춰야 한다`);
  }
  same("OlivePodsUpWhileStopped의 정지 대상", new Set(pods.map((p) => `${val(p.namespace)}/${val(p.created_by_name).replace(/-\[a-z0-9\]\+$/, "")}`)), new Set(stoppable.map(pair)));

  const locks = selectors(expr("OliveStopEngaged"), "kube_resourcequota").filter((l) => is(l.resource, "=", "pods"));
  same("OliveStopEngaged의 네임스페이스", new Set(locks.flatMap((l) => val(l.namespace).split("|"))), new Set(stoppable.map((t) => t.namespace)));
  for (const l of locks) if (l.namespace?.op !== "=~") bad("OliveStopEngaged의 네임스페이스는 =~로 맞춰야 한다");

  // 작업자 경보가 보는 Deployment, 역할, 자물쇠 네임스페이스. 이름이 어긋나면 켠 클러스터에서도 조용하다.
  // 진단은 제 규칙 셋(OliveWorker*)이, 나머지 역할은 역할마다 괄호 하나인 규칙 셋(OliveRole*)이 본다.
  const sup = targets.find((t) => t.id === "supervisor") ?? { namespace: "(supervisor 줄 없음)", deployment: "" };
  const workers = targetList(rawRows).filter((t) => t.kind === "executor").map((t) => ({ ...t, role: String(t.role) }));
  const [diagnosis, roleRows] = [workers.filter((t) => t.role === "diagnosis"), workers.filter((t) => t.role !== "diagnosis")];
  if (diagnosis.length !== 1) bad(`역할 diagnosis의 실행기 줄이 ${diagnosis.length}개다(기대 1)`);
  const SPEC = "kube_deployment_spec_replicas";
  const READY = "kube_deployment_status_replicas_ready";
  // 진단의 나이(HELD)만 이름이 따로이고 target이 없다. 까닭은 vector.yaml의 olive_metrics 주석에 있다.
  const [LINKED, HELD, ROLE_HELD] = ["olive_supervisor_worker_linked", "olive_supervisor_worker_held_seconds", "olive_supervisor_role_held_seconds"];
  const workerAlerts: Record<string, { rows: typeof workers; on: string; metric: string; supervisor?: true }> = {
    OliveWorkerSlotStuck: { rows: diagnosis, on: SPEC, metric: HELD },
    OliveWorkerDetached: { rows: diagnosis, on: READY, metric: LINKED },
    OliveWorkerWatchMissing: { rows: diagnosis, on: SPEC, metric: LINKED, supervisor: true },
    OliveRoleSlotStuck: { rows: roleRows, on: SPEC, metric: ROLE_HELD },
    OliveRoleDetached: { rows: roleRows, on: READY, metric: LINKED },
    OliveRoleWatchMissing: { rows: roleRows, on: SPEC, metric: LINKED, supervisor: true },
  };
  for (const [name, { rows, on, metric, supervisor }] of Object.entries(workerAlerts)) {
    const e = expr(name);
    const want = [...rows.map((t) => `${on} ${pair(t)}`), ...(supervisor ? [`${READY} ${pair(sup)}`] : [])];
    const got = [SPEC, READY].flatMap((m) => selectors(e, m).map((s) => {
      if (s.namespace?.op !== "=" || s.deployment?.op !== "=") bad(`${name}의 ${m} 선택자는 네임스페이스와 Deployment를 =로 맞춰야 한다`);
      return `${m} ${val(s.namespace)}/${val(s.deployment)}`;
    }));
    same(`${name}가 보는 Deployment`, new Set(got), new Set(want));
    // 괄호마다 실행기 하나와 그 역할의 지표 하나가 이 차례로 온다. 짝이 바뀌면 다른 역할의 값으로 울고, 라벨을 빼면 모든 역할의 값을 섞는다.
    if (metric !== HELD) {
      const seen = selectors(e, metric);
      const uses = [...e.matchAll(new RegExp(`\\b${metric}\\b`, "g"))].length;
      if (uses !== seen.length || seen.some((s) => s.target?.op !== "=")) bad(`${name}가 읽는 ${metric}는 자리마다 target을 =로 맞춰야 한다`);
      const pairs = selectors(e, on).map((s, i) => `${val(s.namespace)}의 역할 ${val(seen[i]?.target) || "(target 없음)"}`);
      same(`${name}의 짝`, new Set(pairs), new Set(rows.map((t) => `${t.namespace}의 역할 ${t.role}`)));
    }
    const lock = selectors(e, "kube_resourcequota").filter((l) => is(l.resource, "=", "pods"));
    same(`${name}의 자물쇠 네임스페이스`, new Set(lock.flatMap((l) => val(l.namespace).split("|"))), new Set([sup.namespace, ...rows.map((t) => t.namespace)]));
    for (const l of lock) if (l.namespace?.op !== "=~" && !(l.namespace?.op === "=" && !val(l.namespace).includes("|"))) bad(`${name}의 자물쇠 네임스페이스는 =~로 맞춰야 한다`);
  }
  const values = parseAll(valuesText)[0] as Record<string, { limits?: { assignDeadlineMs?: number }; pulls?: { limits?: { assignDeadlineMs?: number } } } | undefined>;
  for (const t of workers) {
    const v = values[t.id];
    const deadline = Math.max(...[v?.limits, ...(v?.pulls ? [v.pulls.limits] : [])].map((l) => Number(l?.assignDeadlineMs))) / 1000;
    const [name, held] = t.role === "diagnosis" ? ["OliveWorkerSlotStuck", HELD] : ["OliveRoleSlotStuck", `${ROLE_HELD}\\{target="${t.role}"\\}`];
    const limit = Number(new RegExp(`${held}\\[5m\\]\\)\\) > (\\d+)`).exec(expr(name))?.[1]);
    if (!(limit >= deadline + OLIVE_SLOT_MARGIN_S)) bad(`${name}의 ${t.role} 문턱 ${limit}초는 실행의 기한 ${deadline}초(${OLIVE_VALUES_FILE})에 여유 ${OLIVE_SLOT_MARGIN_S}초를 더한 값 이상이어야 한다`);
  }

  // 가짜 자격 클러스터를 빼는 조건. 네임스페이스나 값이 어긋나면 시험 클러스터가 말을 걸 때마다 울고, 조건이 넓으면 운영까지 조용해진다.
  for (const name of OLIVE_CREDENTIAL_ALERTS) {
    const fakes = selectors(expr(name), "kube_namespace_annotations");
    same(`${name}의 가짜 자격 네임스페이스`, new Set(fakes.map((s) => val(s.namespace))), new Set(targets.filter((t) => t.kind === "session").map((t) => t.namespace)));
    for (const s of fakes) if (s.namespace?.op !== "=" || !is(s[OLIVE_FAKE_LABEL], "=", "fake")) bad(`${name}의 가짜 자격 선택자는 네임스페이스를 =로, ${OLIVE_FAKE_LABEL}="fake"까지 맞춰야 한다`);
  }

  // 정지로 보는 Deployment가 세션이 아니면 정지한 뒤에도 울거나, 늘 0인 다른 Deployment 때문에 켜 둔 동안에도 조용하다.
  const halted = selectors(expr("OliveModelCheckUnknown"), SPEC);
  same("OliveModelCheckUnknown이 정지로 보는 Deployment", new Set(halted.map((s) => `${val(s.namespace)}/${val(s.deployment)}`)), new Set(targets.filter((t) => t.kind === "session").map(pair)));
  for (const s of halted) if (s.namespace?.op !== "=" || s.deployment?.op !== "=") bad("OliveModelCheckUnknown의 정지 선택자는 네임스페이스와 Deployment를 =로 맞춰야 한다");

  // 규칙이 읽는 지표를 vector가 그 이름과 라벨로 만들고 vmsingle이 긁는 출구(prometheus_exporter)까지 이어야 한다. 어느 쪽이든 끊기면 그 경보가 조용해진다.
  // 이름 하나를 여러 변환이 라벨만 달리해 낼 수 있다. 선택자마다 라벨이 모두 맞는 것을 고른다(없는 라벨은 빈 글과 같다).
  const made = new Map<string, { tags: Record<string, string>; from: string }[]>();
  const { transforms, sinks } = parseAll(vectorText)[0] as VectorConfig;
  for (const [from, t] of Object.entries(transforms)) {
    if (t.type === "log_to_metric") for (const m of t.metrics ?? []) made.set(`${m.namespace}_${m.name}`, [...(made.get(`${m.namespace}_${m.name}`) ?? []), { tags: m.tags ?? {}, from }]);
  }
  const exported = new Set(Object.values(sinks).filter((s) => s.type === "prometheus_exporter").flatMap((s) => s.inputs ?? []));
  for (const r of rules) {
    for (const metric of new Set([...(r.expr ?? "").matchAll(/\bolive_(?:supervisor|session)_[a-z_]+/g)].map((m) => m[0]))) {
      const sources = made.get(metric);
      if (!sources) {
        bad(`${r.alert}가 읽는 ${metric}를 ${VECTOR_FILE}가 내지 않는다`);
        continue;
      }
      const picks = selectors(r.expr ?? "", metric).map((s) => {
        const fits = sources.filter(({ tags }) => Object.entries(s).every(([k, m]) => is(m, "=", tags[k] ?? "")));
        if (fits.length === 0) for (const k of Object.keys(s)) bad(`${r.alert}가 읽는 ${metric}의 라벨 ${k}가 ${VECTOR_FILE}와 다르다`);
        return fits;
      });
      for (const from of new Set((picks.length > 0 ? picks.flat() : sources).map((s) => s.from))) if (!exported.has(from)) bad(`${r.alert}가 읽는 ${metric}를 만드는 ${from}가 ${VECTOR_FILE}의 prometheus_exporter inputs에 없다`);
    }
  }

  // 작업자의 상태 줄. 한 역할이라도 식에서 빠지거나 다른 갈래로 가면 그 역할의 줄 없음이 거짓으로 울거나, 다른 역할의 값을 덮는다.
  const lineOf = (name: string) => /parse_regex\(\.message, r'([^']*)'\)/.exec(transforms[name]?.source ?? "")?.[1] ?? "";
  const roleLine = lineOf("olive_role_watch");
  const named = /target=\(\?P<target>([^)]*)\)/.exec(roleLine);
  same(`${VECTOR_FILE} olive_role_watch가 받는 역할`, new Set(named?.[1].split("|") ?? []), new Set(roleRows.map((t) => t.role)));
  if (!lineOf("olive_watch").includes(" target=diagnosis ") || roleLine.replace(named?.[0] ?? "", () => "target=diagnosis") !== lineOf("olive_watch")) bad(`olive_watch와 olive_role_watch가 받는 줄의 꼴이 역할 말고도 다르다(${VECTOR_FILE})`);
  // 입력이 다르면 줄이 앞에서 버려져, 식과 갈래가 맞아도 지표가 나오지 않는다.
  for (const [name, input] of [["olive_watch", "fields"], ["olive_role_watch", "fields"], ["olive_role_split", "olive_role_watch"]]) if ((transforms[name]?.inputs ?? []).join() !== input) bad(`${name}의 inputs는 ${input} 하나여야 한다(${VECTOR_FILE})`);
  const routes = transforms.olive_role_split?.route ?? {};
  same(`${VECTOR_FILE} olive_role_split의 갈래`, new Set(Object.keys(routes)), new Set(roleRows.map((t) => t.role)));
  for (const [role, condition] of Object.entries(routes)) if (condition !== `.target == "${role}"`) bad(`olive_role_split의 갈래 ${role}가 다른 줄을 고른다(${VECTOR_FILE})`);
  for (const [role, input] of workers.map((t) => [t.role, t.role === "diagnosis" ? "olive_watch" : `olive_role_split.${t.role}`])) {
    const got = Object.values(transforms).filter((t) => t.type === "log_to_metric" && t.inputs?.includes(input)).flatMap((t) => (t.inputs?.length === 1 ? t.metrics ?? [] : [])).map((m) => `${m.field} → ${m.namespace}_${m.name} ${JSON.stringify(m.tags ?? {})}`);
    const want = [["linked", LINKED], ["held", role === "diagnosis" ? HELD : ROLE_HELD]].map(([field, metric]) => `${field} → ${metric} ${JSON.stringify(metric === HELD ? {} : { target: role })}`);
    if (JSON.stringify(got.sort()) !== JSON.stringify(want.sort())) bad(`${input}에서 만드는 지표(${got.join(", ") || "없음"})가 정한 것(${want.join(", ")})과 다르다(${VECTOR_FILE})`);
  }

  // ci는 vector를 돌리지 못해 까닭의 목록을 여기서 글자로 대조한다. 줄에서 받는 이름과 지표를 내는 이름이 다르면 그 까닭은 울지 않거나 풀리지 않는다.
  const reasons = (what: string, got: string[]) => {
    for (const w of Object.keys(OLIVE_AUTH_KINDS)) if (!got.includes(w)) bad(`${what}에 ${w}가 빠졌다(${VECTOR_FILE})`);
    for (const g of got) if (!Object.hasOwn(OLIVE_AUTH_KINDS, g)) bad(`${what}의 ${g}는 사람이 손봐야 낫는 까닭이 아니다(${VECTOR_FILE})`);
  };
  reasons("olive_turns가 줄에서 받는 까닭", /\(\?P<reason>([^)]*)\)/.exec(transforms.olive_turns?.source ?? "")?.[1].split("|") ?? []);
  // 턴이 끝날 때 0으로 되돌리는 목록. 빠진 까닭은 정상 턴 뒤에도 옛 값 1이 남아 경보가 풀리지 않는다.
  reasons("olive_turns가 0으로 두는 까닭", [...(/^\. = \{([^}]*)\}$/m.exec(transforms.olive_turns?.source ?? "")?.[1] ?? "").matchAll(/"([a-z_]+)": 0(?=,|$)/g)].map((m) => m[1]));
  const auth = (transforms.olive_turn_metrics?.metrics ?? []).filter((m) => m.name === "model_auth_failed");
  reasons("model_auth_failed 지표의 까닭", auth.map((m) => m.tags?.reason ?? ""));
  for (const m of auth) {
    const reason = m.tags?.reason ?? "";
    if (m.field !== reason) bad(`model_auth_failed의 ${reason} 지표가 다른 칸 ${m.field}를 읽는다(${VECTOR_FILE})`);
    if (m.tags?.kind !== OLIVE_AUTH_KINDS[reason]) bad(`model_auth_failed의 ${reason} 지표는 kind가 ${OLIVE_AUTH_KINDS[reason]}여야 한다(${VECTOR_FILE})`);
  }

  // 토큰 확인의 판정을 거르는 자리. 거르는 변환을 건너뛰어 이어도 목록이 넓어진 것과 같다.
  const verdicts = [...(transforms.olive_token_checks?.condition ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  for (const w of OLIVE_TOKEN_VERDICTS) if (!verdicts.includes(w)) bad(`olive_token_checks가 받는 판정에 ${w}이 빠졌다(${VECTOR_FILE})`);
  for (const g of verdicts) if (!OLIVE_TOKEN_VERDICTS.includes(g)) bad(`olive_token_checks가 받는 판정 ${g}은 토큰이 끊겼는지 말해 주지 않는다(${VECTOR_FILE})`);
  if ((transforms.olive_token_metrics?.inputs ?? []).join() !== "olive_token_checks") bad(`olive_token_metrics의 inputs는 olive_token_checks 하나여야 한다(${VECTOR_FILE})`);
  if ((transforms.olive_known_checks?.inputs ?? []).join() !== "olive_auth_checks") bad(`olive_known_checks의 inputs는 olive_auth_checks 하나여야 한다(${VECTOR_FILE})`);

  // 멈춤을 푸는 갈래. 글이 다르면 경보가 풀리지 않고, 본체의 "턴을 놓아준다"를 함께 받으면 제어가 버린 늦은 성공이 멈춤을 지운다.
  const clears = [...(transforms.olive_stalls?.source ?? "").matchAll(/\bif (.+) \{\n\s*\. = \{"timestamp": \.timestamp, "blocked": 0, "error": 0\}/g)].map((m) => m[1]);
  if (clears.length !== 1 || clears[0] !== `.container == "control" && .message == "${OLIVE_TURN_ACCEPTED}"`) bad(`olive_stalls가 멈춤을 푸는 조건은 제어의 "${OLIVE_TURN_ACCEPTED}" 하나여야 한다(${VECTOR_FILE})`);
  const stalled = (transforms.olive_stall_metrics?.metrics ?? []).filter((m) => m.name === "stalled");
  for (const state of OLIVE_STALL_STATES) if (!stalled.some((m) => m.tags?.state === state)) bad(`stalled 지표에 state ${state}가 빠졌다(${VECTOR_FILE})`);
  for (const m of stalled) {
    const state = m.tags?.state ?? "";
    if (!OLIVE_STALL_STATES.includes(state)) bad(`stalled 지표의 state ${state}는 아는 멈춤이 아니다(${VECTOR_FILE})`);
    if (m.field !== state) bad(`stalled의 ${state} 지표가 다른 칸 ${m.field}를 읽는다(${VECTOR_FILE})`);
  }

  for (const [name, { line, metrics }] of Object.entries(OLIVE_SUPERVISOR_LINES)) {
    const source = transforms[name]?.source ?? "";
    // 입력이 다르면 줄이 앞에서 버려져, 아래가 모두 맞아도 지표가 나오지 않는다. vector test는 변환에 바로 넣어 이것을 보지 못한다.
    if ((transforms[name]?.inputs ?? []).join() !== "fields") bad(`${name}의 inputs는 fields 하나여야 한다(${VECTOR_FILE})`);
    if (/parse_regex\(\.message, r'([^']*)'\)/.exec(source)?.[1] !== line) bad(`${name}가 받는 줄의 꼴이 olive의 상태 줄과 다르다(${VECTOR_FILE})`);
    for (const { field } of metrics) if (!source.includes(`"${field}": to_int!(line.${field})`)) bad(`${name}가 칸 ${field}를 그 이름으로 옮기지 않는다(${VECTOR_FILE})`);
    const makers = Object.entries(transforms).filter(([, t]) => t.type === "log_to_metric" && t.inputs?.includes(name));
    // 위의 지표 이름과 출구 대조는 경보가 읽는 지표만 본다. 경보가 읽지 않는 지표는 여기서 본다.
    for (const [from, t] of makers) {
      if (!exported.has(from)) bad(`${name}의 지표를 만드는 ${from}가 ${VECTOR_FILE}의 prometheus_exporter inputs에 없다`);
      for (const m of t.metrics ?? []) if (m.namespace !== "olive_supervisor") bad(`${name}의 지표 ${m.name}의 namespace는 olive_supervisor여야 한다(${VECTOR_FILE})`);
    }
    const outputs = makers.flatMap(([, t]) => t.metrics ?? []);
    const text = (m: { field?: string; name?: string; tags?: Record<string, string> }) => `${m.field} → ${m.name}{${Object.entries(m.tags ?? {}).map(([k, v]) => `${k}=${v}`).sort().join(",")}}`;
    const [got, want] = [outputs.map(text), metrics.map(text)];
    for (const w of want) if (!got.includes(w)) bad(`${name}의 지표에 ${w}가 빠졌다(${VECTOR_FILE})`);
    for (const g of got) if (!want.includes(g)) bad(`${name}의 지표 ${g}는 정한 칸과 라벨이 아니다(${VECTOR_FILE})`);
  }

  // 올리브 경보는 자물쇠를 모두 같은 조건으로 봐야 한다. 하나만 넓으면 CLI가 자물쇠로 인정하지 않는 quota가 경보를 가리거나 정지로 알려진다.
  for (const name of ["OliveDownWhileEnabled", "OlivePodsUpWhileStopped", "OliveStopEngaged", ...Object.keys(workerAlerts)]) {
    const e = expr(name);
    // 자물쇠를 두 번 보는 규칙은 두 곳 모두에 조건이 있어야 한다.
    const locked = Math.max(1, selectors(e, "kube_resourcequota").filter((s) => is(s.resource, "=", "pods")).length);
    if (locked !== selectors(e, "kube_resourcequota").filter((s) => is(s.resourcequota, "=", OLIVE_LOCK_NAME) && is(s.resource, "!=", "pods") && is(s.type, "=", "hard")).length) bad(`${name}의 자물쇠 판정은 pods 밖의 hard 자원이 있는 quota를 빼야 한다`);
    if (locked !== selectors(e, "kube_resourcequota_labels").filter((s) => is(s.resourcequota, "=", OLIVE_LOCK_NAME) && is(s[OLIVE_LOCK_OWNER_LABEL], "!=", OLIVE_LOCK_OWNER_VALUE)).length) bad(`${name}의 자물쇠 판정은 소유 라벨이 다른 quota를 빼야 한다`);
  }
  return out;
}

// 음성 fixture: 실제 규칙 파일에 replace를, vector.yaml에 vector를 얹거나 other 규칙 파일을 더하면 # match:의 위반이 나야 한다.
function checkOliveAlertFixtures(oliveText: string, rawTargets: unknown, vectorText: string, rawRows: unknown, valuesText: string): Violation[] {
  const out: Violation[] = [];
  const files = gitFiles(OLIVE_ALERT_FIXTURES);
  if (files.length === 0) out.push({ rule: "fixture", where: OLIVE_ALERT_FIXTURES, message: "음성 fixture가 없다" });
  for (const f of files) {
    const text = readText(f);
    const match = text.match(/^# match: (.+)$/m)?.[1].trim();
    const doc = parseAll(text)[0] as { replace?: { from: string; to: string }[]; vector?: { from: string; to: string }[]; other?: string };
    if (!match) {
      out.push({ rule: "fixture", where: f, message: "머리 주석 # match:가 필요하다" });
      continue;
    }
    const mutate = (text: string, edits: { from: string; to: string }[] = []) => edits.reduce((s, r) => {
      if (!s.includes(r.from)) out.push({ rule: "fixture", where: f, message: `원본에 없는 문자열이다: ${r.from}` });
      return s.replace(r.from, () => r.to);
    }, text);
    const got = checkOliveAlerts(mutate(oliveText, doc.replace), rawTargets, doc.other ? [{ file: f, text: doc.other }] : [], mutate(vectorText, doc.vector), rawRows, valuesText);
    if (!got.some((v) => v.message.includes(match))) out.push({ rule: "fixture", where: f, message: `기대한 위반이 나지 않았다(나온 것: ${got.map((v) => v.message).join(" / ") || "없음"})` });
  }
  return out;
}

const KSM_FILE = `${STACK}/kube-state-metrics.yaml`;

// 이름이 갈라지면 가짜 자격 클러스터가 말을 걸 때마다 운다.
export function checkOliveFakeMark(ksmText: string, namespacesText: string): Violation[] {
  const out: Violation[] = [];
  const allowed = /--metric-annotations-allowlist=namespaces=\[([^\]]*)\]/.exec(ksmText)?.[1]?.split(",") ?? [];
  if (!allowed.includes(OLIVE_FAKE_MARK)) out.push({ rule: "olive-alert-targets", where: KSM_FILE, message: `--metric-annotations-allowlist의 namespaces에 ${OLIVE_FAKE_MARK}가 없다` });
  if (!namespacesText.split("\n").some((l) => l.trim() === `${OLIVE_FAKE_MARK}: fake`)) out.push({ rule: "olive-alert-targets", where: OLIVE_NAMESPACES_FILE, message: `가짜 자격 표식 ${OLIVE_FAKE_MARK}: fake를 달지 않는다` });
  return out;
}

// kube-state-metrics는 --resources의 자원마다 list·watch를 한다. ClusterRole에 그 자원이 없으면 그 자원 지표가 오류 로그만 남기고
// 조용히 비어 경보가 울리지 않는다. 반대로 --resources에 없는 권한은 쓰이지 않는 권한이다. 두 목록이 같아야 한다.
export function checkKubeStateMetrics(text: string): Violation[] {
  const out: Violation[] = [];
  const bad = (message: string) => out.push({ rule: "kube-state-metrics", where: KSM_FILE, message });
  const docs = parseAll(text);
  const role = docs.find((d) => d.kind === "ClusterRole");
  const deploy = docs.find((d) => d.kind === "Deployment" && d.metadata?.name === "kube-state-metrics");
  if (!role) bad("ClusterRole이 없다");
  if (!deploy) bad("Deployment kube-state-metrics가 없다");
  if (!role || !deploy) return out;
  const granted = new Set<string>((role.rules ?? []).flatMap((r: { resources?: string[] }) => r.resources ?? []));
  const container = (deploy.spec?.template?.spec?.containers ?? []).find((c: { name?: string }) => c.name === "kube-state-metrics");
  const flags: string[] = (container?.args ?? []).filter((a: string) => String(a).startsWith("--resources="));
  if (flags.length !== 1) {
    bad(`kube-state-metrics 컨테이너의 --resources= 인자가 ${flags.length}개다(기대 1)`);
    return out;
  }
  const listed = new Set(flags[0].slice("--resources=".length).split(",").filter(Boolean));
  for (const r of listed) if (!granted.has(r)) bad(`--resources의 ${r}가 ClusterRole에 없다(그 지표가 조용히 빈다)`);
  for (const r of granted) if (!listed.has(r)) bad(`ClusterRole의 ${r}가 --resources에 없다`);
  return out;
}

export function checkAlerting(): Violation[] {
  const out: Violation[] = [];
  const ruleFiles = gitFiles(`${RULES}/*.yaml`);
  const testFiles = gitFiles(`${TESTS}/*.test.yaml`);
  if (ruleFiles.length === 0) out.push({ rule: "alert-rules", where: RULES, message: "룰 파일이 0개다(L40)" });
  if (testFiles.length === 0) out.push({ rule: "alert-rules", where: TESTS, message: "단위 시험 파일이 0개다(L40)" });

  // kustomization의 vmalert-rules 목록과 rules/ 파일이 같아야 한다. 빠진 파일은 시험만 통과하고 배포되지 않는다.
  const kust = parseAll(readText(`${STACK}/kustomization.yaml`))[0];
  const listed: string[] = (kust.configMapGenerator ?? []).find((g: { name: string }) => g.name === "vmalert-rules")?.files ?? [];
  const want = ruleFiles.map((f) => f.slice(STACK.length + 1)).sort();
  if (JSON.stringify([...listed].sort()) !== JSON.stringify(want)) {
    out.push({ rule: "alert-rules", where: `${STACK}/kustomization.yaml`, message: `vmalert-rules 목록(${listed.join(", ")})이 ${RULES}의 파일(${want.join(", ")})과 다르다` });
  }

  out.push(...checkKubeStateMetrics(readText(KSM_FILE)));
  out.push(...checkOliveFakeMark(readText(KSM_FILE), readText(OLIVE_NAMESPACES_FILE)));

  // 경보 룰마다 발화를 기대하는 시험이 하나 이상 있어야 한다(비어 있지 않은 exp_alerts). 이름이 겹치면 어느 쪽을 시험했는지 모른다.
  const alerts = new Map<string, string>();
  for (const f of ruleFiles) {
    // vmalert는 한 파일의 YAML 문서를 모두 읽는다(checkOliveAlerts의 groupsOf와 같은 이유).
    for (const g of (parseAll(readText(f)) as RuleFile[]).flatMap((d) => d?.groups ?? [])) {
      for (const r of g.rules ?? []) {
        if (!r.alert) continue;
        if (alerts.has(r.alert)) out.push({ rule: "alert-rules", where: f, message: `경보 이름 ${r.alert}가 ${alerts.get(r.alert)}에도 있다` });
        alerts.set(r.alert, f);
        const rb = r.annotations?.runbook;
        // gitFiles는 pathspec이라 디렉터리·glob도 여러 파일에 맞는다. 결과가 그 경로 하나여야 파일이다.
        const rbPath = rb?.slice(RUNBOOK_BASE.length);
        if (rb !== undefined && (!rb.startsWith(RUNBOOK_BASE) || JSON.stringify(gitFiles(rbPath!)) !== JSON.stringify([rbPath]))) {
          out.push({ rule: "alert-rules", where: f, message: `경보 ${r.alert}의 runbook(${rb})은 ${RUNBOOK_BASE}로 시작하고 저장소에 있는 파일을 가리켜야 한다` });
        }
      }
    }
  }
  const fired = new Set<string>();
  const testedRuleFiles = new Set<string>();
  for (const f of testFiles) {
    const t = parseAll(readText(f))[0] as TestFile;
    for (const rf of t.rule_files ?? []) testedRuleFiles.add(join(dirname(f), rf));
    for (const tc of t.tests ?? []) for (const a of tc.alert_rule_test ?? []) if ((a.exp_alerts ?? []).length > 0) fired.add(a.alertname);
  }
  for (const [name, f] of alerts) if (!fired.has(name)) out.push({ rule: "alert-rules", where: f, message: `경보 ${name}의 발화 시험이 없다(${TESTS})` });
  for (const f of ruleFiles) if (!testedRuleFiles.has(f)) out.push({ rule: "alert-rules", where: f, message: `어느 시험의 rule_files에도 없다` });

  const oliveText = OLIVE_RULE_FILES.map(readText).join("\n---\n");
  const vectorText = readText(VECTOR_FILE);
  const oliveTargets = readOliveTargets();
  const oliveRows = readOliveRows();
  const oliveValues = readText(OLIVE_VALUES_FILE);
  out.push(...checkOliveAlerts(oliveText, oliveTargets, ruleFiles.filter((f) => !OLIVE_RULE_FILES.includes(f)).map((f) => ({ file: f, text: readText(f) })), vectorText, oliveRows, oliveValues));
  out.push(...checkOliveAlertFixtures(oliveText, oliveTargets, vectorText, oliveRows, oliveValues));

  // 시험 파일의 rule_files는 그 파일 기준 상대 경로라 tests 폴더에서 돌린다.
  const vt = run(["vmalert-tool-prod", "unittest", ...testFiles.flatMap((f) => ["-files", basename(f)])], { cwd: join(ROOT, TESTS) });
  const vtOut = (vt.stdout + vt.stderr).trim();
  if (vtOut) console.log(vtOut);
  if (vt.code !== 0) out.push({ rule: "alert-rules", where: TESTS, message: `vmalert-tool unittest exit ${vt.code}` });

  const am = run(["amtool", "check-config", AM_CONFIG], { cwd: ROOT });
  console.log((am.stdout + am.stderr).trim());
  if (am.code !== 0) out.push({ rule: "alertmanager-config", where: AM_CONFIG, message: `amtool check-config exit ${am.code}` });

  // 라벨별 receiver(설계 C.8, D-10). check-config는 route 결과를 보지 않는다. 봇 route의 continue만 남고 Telegram 형제
  // route가 빠지면 warning·critical이 봇에만 가서, 봇이 멈출 때 아무 데도 안 온다. 기대 순서는 amtool 출력(route 순서) 그대로다.
  const ROUTES: [string[], string][] = [
    [["severity=warning"], "bot,telegram"],
    [["severity=critical"], "bot,telegram"],
    [["severity=info"], "telegram"],
    // 봇 모델 멈춤(봇 C21)은 원인을 Telegram으로만 알린다. 봇 receiver에도 가지만 service 라벨이 없어 봇이 버린다(Discord에 안 감).
    // 종류마다 경보 이름이 다르다. 이 이름·kind 라벨로 Telegram을 빼는 route가 생기면 여기서 막힌다.
    [["alertname=HomelabBotModelPausedRateLimit", "severity=warning", "kind=rate_limit"], "bot,telegram"],
    [["alertname=HomelabBotModelPausedAuthExpired", "severity=warning", "kind=auth_expired"], "bot,telegram"],
    [["alertname=HomelabBotModelPausedBilling", "severity=warning", "kind=billing"], "bot,telegram"],
    // 되풀이 간격만 다른 자식 route를 지난다. 봇 receiver에도 가지만 service 라벨이 없어 봇이 버린다.
    [["alertname=HomelabBotFrontWordsUnanswered", "severity=warning", "words=1"], "bot,telegram"],
    [["alertname=HomelabBotFrontWordsUncounted", "severity=warning"], "bot,telegram"],
    // 봇이 받지 못한 말을 알리는 유일한 길이라 Telegram이 빠지면 안 된다. 해소 글이 없는 receiver로 간다.
    [["alertname=HomelabBotFrontWordDropped", "severity=warning", "words=1"], "bot,telegram-no-resolved"],
    [["alertname=HomelabBotFrontChannelChanged", "severity=warning", "channel=conversation"], "bot,telegram"],
    // 잊어 달라고 한 말의 지우기가 멈춘 것을 관리자에게 알리는 길이라 Telegram이 빠지면 안 된다.
    [["alertname=HomelabBotFrontForgetStuck", "severity=warning"], "bot,telegram"],
    [["alertname=Watchdog", "severity=none"], "healthchecks"],
    // 올리브 자신의 경보는 심각도와 상관없이 Telegram으로만 간다. 봇 receiver가 끼면 올리브가 자기 장애 알림을 받는 되먹임이 된다.
    [["alertname=OliveDownWhileEnabled", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OlivePodsUpWhileStopped", "severity=critical", "olive_self=true"], "telegram"],
    [["alertname=OliveStopEngaged", "severity=info", "olive_self=true"], "telegram"],
    [["alertname=OliveWorkerSlotStuck", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveWorkerDetached", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveWorkerWatchMissing", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveRoleSlotStuck", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveRoleDetached", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveRoleWatchMissing", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveModelAuthFailed", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveModelTokenRefused", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveSessionStalled", "severity=warning", "olive_self=true"], "telegram"],
    [["alertname=OliveModelCheckUnknown", "severity=info", "olive_self=true"], "telegram"],
    [["alertname=OliveAccountLocked", "severity=warning", "olive_self=true", "account=claude-work"], "telegram"],
    [["alertname=OliveAccountMoved", "severity=info", "olive_self=true", "account=claude-work"], "telegram"],
    [["alertname=OliveAccountRefused", "severity=warning", "olive_self=true", "account=claude-work", "role=main"], "telegram"],
    [["alertname=OliveAccountAllBlocked", "severity=critical", "olive_self=true"], "telegram"],
    // 라벨 값이 다르면 올리브 route에 들지 않는다.
    [["alertname=OliveDownWhileEnabled", "severity=warning", "olive_self=false"], "bot,telegram"],
  ];
  for (const [labels, want] of ROUTES) {
    const r = run(["amtool", "config", "routes", "test", `--config.file=${AM_CONFIG}`, `--verify.receivers=${want}`, ...labels], { cwd: ROOT });
    if (r.code !== 0) {
      out.push({ rule: "alertmanager-routes", where: AM_CONFIG, message: `${labels.join(" ")}: ${(r.stdout + r.stderr).trim().split("\n")[0]}(기대 ${want})` });
    }
  }

  console.log(`경보 룰 ${alerts.size}개, 시험 파일 ${testFiles.length}개`);
  return out;
}
