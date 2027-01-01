// 올리브 실행 대상 검사(D-38·D-39, docs/plans/2026-11-13-olive/supervisor.md §1.1·§7.1·§7.2, AC-29).
// 비상 정지는 실행 대상 목록 하나(platform/olive/targets.yaml)를 믿는다. 차트가 만드는 Deployment, Argo CD 예외(ignoreDifferences),
// CLI가 내리고 올리는 대상이 이 목록과 어긋나면 정지가 덮지 못하는 파드가 생긴다. 규칙 이름은 OLIVE_RULES, 각 함수 머리 주석이 이유다.
// 구성 요소를 root에서 꺼 둬도 돈다. 차트의 ci/*.yaml 렌더, 지금 root와 대상 차트를 켠 root의 실제 Application 값 렌더,
// 호스트가 설치하는 매니페스트(host/k3s-manifests)를 함께 본다.
// CLI의 올리브 명령(cli/src/commands/olive-*.ts)이 쓰는 대상은 이 검사가 대조하지 않는다(켜기가 건너뛰는 대상만 checkStartSkips가 본다).
// 그 명령은 대상을 이 파일에서 읽어야 하고, 손으로 적은 목록을 두면 이 검사가 그 목록을 보지 못한다.
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { type Doc, type Violation, PROFILE_CONFIGMAP, PROFILE_KEY, ROOT, effectiveSources, fmt, gitFiles, parseAll, podObjectRefs, readText, sameRepo, tempDir } from "./lib";
import { authorRevision, readerRevision, reviewerRevision } from "./image-revision";
import { AUTHOR_ALLOW, OBSERVATION, WORKLOAD_KINDS, checkOliveAuthorPod, checkReadonlyRbac, checkSandbox, context, expand, id, podSpec } from "./policy";
import { type RenderOptions, type RootOverlay, clusterRestore, fillEmpty, filledValuesObject, helmTemplate, listShapeErrors, listedArgoApps, loadValues, mergeValues, parseRendered, readValues, renderAll } from "./render";
import { balance } from "./parallel";
import { FRONT_RAW_ENV_CM } from "./volume";
import { canBeOff } from "../../cli/src/core/olive-targets";

export const OLIVE_TARGETS_FILE = "platform/olive/targets.yaml";
const OLIVE_CHART = "platform/olive";
const TARGET_KEYS = ["id", "kind", "namespace", "deployment", "declaredBy", "stop", "start"];
// platform/olive가 만드는 모양(templates/_helpers.tpl olive.targets). 나머지는 다른 차트가 선언하거나 아직 선언되지 않았다.
const OLIVE_KINDS = new Set(["supervisor", "executor", "session"]);
// platform/olive만 만드는 모양. 세션은 이 차트가 선언하지만 다른 차트가 선언하는 경우(대조군 O10)도 목록 검사가 받는다.
const OLIVE_ONLY_KINDS = new Set(["supervisor", "executor"]);
// 그 렌더에 리소스가 없어야 하는 platform/olive 대상(templates/_helpers.tpl olive.targets가 빼는 줄과 같은 규칙).
//   세션 줄(kind session): 값 session.enabled가 true일 때만 있다.
//   작업자 실행기 줄(kind executor): 값 workerExecutors.enabled가 false거나 그 id가 빠진 목록일 때 없다(차트 기본값이 true, executorOn).
// get: 그 렌더의 값(renderValues). 값을 읽지 못하면(그 렌더의 소유 Application이 없음) 둘 다 꺼진 것으로 본다. 소유 누락은 olive-ignore-differences가 낸다.
const SESSION_KIND = "session";
const EXECUTOR_KIND = "executor";
const executorOn = (enabled: unknown, id: string) => (Array.isArray(enabled) ? enabled.includes(id) : enabled !== false);
// 코드 작성 실행기와 자체 리뷰 실행기는 workerExecutors가 아니라 이 스위치로만 켠다(역할 → 값).
const ROLE_SWITCHES: Record<string, string> = { code_author: "author.enabled", pr_review: "reviewer.enabled" };
const switchOf = (t: Target): string | undefined => (t.kind === EXECUTOR_KIND && Object.hasOwn(ROLE_SWITCHES, String(t.role)) ? ROLE_SWITCHES[String(t.role)] : undefined);
const isAuthor = (t: Target) => switchOf(t) === "author.enabled";
const isReviewer = (t: Target) => switchOf(t) === "reviewer.enabled";
const targetOff = (t: Target, get: ((p: string) => unknown) | undefined) =>
  t.declaredBy === OLIVE_CHART && switchOf(t) ? get?.(String(switchOf(t))) !== true : t.declaredBy === OLIVE_CHART && ((t.kind === SESSION_KIND && get?.("session.enabled") !== true) || (t.kind === EXECUTOR_KIND && (get === undefined || !executorOn(get("workerExecutors.enabled"), t.id))));
// 렌더 variant에서 클러스터 c의 olive Application 값. 배포 렌더의 출처 꼴(<Application>[<클러스터>]:<path>)로 renderValues에 넘긴다.
const clusterValues = (c: string, deployed: Record<string, Doc[]>, variant: string) => renderValues(`olive[${c}]:${OLIVE_CHART}`, deployed, variant)?.get;
const TARGET_KINDS = new Set([...OLIVE_KINDS, "session", "writer"]);
// ns·Deployment 이름은 CLI 정지 어댑터(cli/src/core/olive.ts LABEL)와 같은 DNS label이다. 다르면 CLI가 그 대상을 거부한다.
const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const REPLICAS_POINTER = ["/spec/replicas"];
// kind executor인 줄의 roles(대상이 맡을 수 있는 역할 목록, D-64 등록표)와 role(이 실행기에 배정한 역할 하나). 값은 ukyi-app/olive
// 계약 v1의 역할 이름(src/contract/v1/role.ts ROLES)과 같아야 한다. 실행기는 이 밖의 값을 받지 않아 감독에 붙기 전에 끝난다.
// 계약의 판이 바뀌면 함께 고친다.
const TARGET_OPTIONAL_KEYS = ["roles", "role"];
const V1_ROLES = new Set(["diagnosis", "isolated_reader", "code_author", "pr_review", "memory_curator"]);
export const OLIVE_RULES = ["olive-targets", "olive-replicas", "olive-chart-targets", "olive-owner", "olive-ignore-differences", "olive-isolation", "olive-executor-store", "olive-executor-split", "olive-executor-key", "olive-supervisor-env", "olive-fake-mark"];

// 격리 검사를 다른 검사에 맡기는 실행 네임스페이스. sandbox는 작업자 보안 예외까지 아는 policy.ts checkSandbox가 본다.
// 여기 없는 대상 ns는 누가 선언하든(뒤 티켓이 다른 차트에 선언해도) 올리브 격리 검사를 받는다.
const ISOLATION_DELEGATED: Record<string, string> = { sandbox: "policy.ts checkSandbox" };

// 배포 렌더의 이름. REAL은 root의 실제 값 전체 렌더(render 단계와 같은 것), FORCED는 대상 차트의 components를 켠 root 렌더다.
const REAL = "root";
const FORCED = "root+켬";

export type Target = { id: string; kind: string; namespace: string; deployment: string; declaredBy: string; stop: unknown; start: unknown; roles?: unknown; role?: unknown };
// targets: targets.yaml의 파싱 결과 그대로. charts: declaredBy → 켠 값 파일 렌더, chartRenders: 그 렌더 호출의 출처(문서가 0개여도 남는다).
// deployed: REAL·FORCED → 전체 렌더 문서(출처는 render.ts의 `<Application>[<클러스터>]:<source path>` 등).
// host: 호스트가 설치하는 매니페스트(host/k3s-manifests). 격리 검사의 PV·StorageClass 입력이다.
// keySwitch: 클러스터 → FORCED 렌더에서 platform/olive에 넣은 복구 스위치(externalSecrets.enabled) 값(renderedKeySwitch).
//   렌더할 때 정해 둔다. fixture가 소유 Application을 지워도 이미 그 값으로 렌더한 문서는 그대로라, 문서에서 다시 읽으면
//   차트 기본값(켬)으로 돌아가 끈 클러스터에 store·ES를 요구한다.
// author: 클러스터 → deployed를 렌더한 클러스터 값 cluster.olive.author. 값 파일과 다르게 렌더한 입력은 그 값을 함께 적는다. checkAuthor가 이 값과 견준다.
// reviewer, reader: 같은 뜻의 cluster.olive.reviewer, cluster.olive.reader. checkReviewer, checkReader가 견준다.
export type OliveInput = { targets: any; charts: Record<string, Doc[]>; chartRenders: Record<string, string[]>; deployed: Record<string, Doc[]>; host: HostManifests; keySwitch: Record<string, boolean>; author: Record<string, unknown>; reviewer: Record<string, unknown>; reader: Record<string, unknown> };

// 빈 문자열도 생략과 같다. Argo CD는 namespaced 리소스의 빈 namespace를 Application destination으로 채운다(v3.6.6 controller/state.go).
const nsOf = (d: Doc): string | undefined => d.obj.metadata?.namespace || d.ns;
// namespace를 생략한 문서를 Application이 채울 ns로 적는 id. id만 쓰면 어느 ns의 문서인지 보이지 않는다.
const idInNs = (d: Doc) => id({ ...d, obj: { ...d.obj, metadata: { ...d.obj.metadata, namespace: nsOf(d) } } });
const isString = (v: unknown): v is string => typeof v === "string";

// 렌더 출처에서 그 문서를 낸 Application·클러스터·source path. cluster가 없으면 배포되지 않는 렌더(차트 시험 값, 남은 kustomization)다.
type Source = { readonly app?: string; readonly cluster?: string; readonly path: string };
// 검사마다 문서 전부의 출처를 다시 푼다. 답이 출처 글자로만 정해져 한 번 푼 것을 다시 쓴다.
const sources = new Map<string, Source>();
function sourceOf(origin: string): Source {
  const s = sources.get(origin) ?? parseSource(origin);
  sources.set(origin, s);
  return s;
}
function parseSource(origin: string): Source {
  let m = origin.match(/^(.+)\[([a-z0-9-]+)\]:(.+)$/);
  if (m) return { app: m[1], cluster: m[2], path: m[3] };
  m = origin.match(/^(app|data):(.+)\[([a-z0-9-]+)\]$/);
  if (m) return m[1] === "app" ? { app: m[2], cluster: m[3], path: "platform/charts/app" } : { app: `${m[2]}-data`, cluster: m[3], path: "platform/charts/app-data" };
  m = origin.match(/^chart:(.+?)\/ci\//);
  if (m) return { path: `platform/${m[1]}` };
  m = origin.match(/^kustomize:(.+)$/);
  return { path: m ? m[1] : origin };
}
const deployedDoc = (d: Doc) => sourceOf(d.origin).cluster !== undefined;
const srcName = (s: Source) => (s.app ? `${s.app}(${s.path})` : s.path);

function clusterNames(): string[] {
  return gitFiles("platform/root/values-*.yaml").map((vf) => basename(vf).replace(/^values-/, "").replace(/\.yaml$/, ""));
}

// 자리(ns·Deployment·declaredBy)를 읽을 수 있는 줄. 모양 위반은 checkTargetShape가 따로 낸다. 여기서 빼면 그 줄의 Deployment가
// "목록 밖"으로 한 번 더 걸려 원인이 둘로 보인다.
export function targetList(raw: any): Target[] {
  const list: unknown[] = Array.isArray(raw?.targets) ? raw.targets : [];
  return list.filter((t: any): t is Target => !!t && typeof t === "object" && isString(t.namespace) && isString(t.deployment) && isString(t.declaredBy));
}

// 목록의 모양. 줄은 정의상 실행 Deployment(supervisor.md §1.1 "0개"인 다섯)라 start와 상관없이 stop: true다.
// 지금 켤 수 없는 대상도 다른 경로로 떠 있을 수 있어 정지·소멸 확인이 덮어야 한다.
function checkTargetShape(raw: any): Violation[] {
  const out: Violation[] = [];
  const bad = (where: string, message: string) => out.push({ rule: "olive-targets", where: `${OLIVE_TARGETS_FILE} ${where}`.trim(), message });
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.targets) || raw.targets.length === 0) {
    bad("", "targets 목록이 없다");
    return out;
  }
  const extraTop = Object.keys(raw).filter((k) => k !== "targets");
  if (extraTop.length) bad("", `targets 밖의 칸: ${extraTop.join(", ")}`);
  raw.targets.forEach((t: any, i: number) => {
    const w = `targets[${i}]${isString(t?.id) ? `(${t.id})` : ""}`;
    if (!t || typeof t !== "object" || Array.isArray(t)) return bad(w, "대상은 맵이다");
    const keys = Object.keys(t);
    const missing = TARGET_KEYS.filter((k) => !keys.includes(k));
    const extra = keys.filter((k) => !TARGET_KEYS.includes(k) && !TARGET_OPTIONAL_KEYS.includes(k));
    if (missing.length) bad(w, `칸이 없다: ${missing.join(", ")}`);
    if (extra.length) bad(w, `모르는 칸: ${extra.join(", ")}`);
    for (const k of ["id", "namespace", "deployment"]) {
      if (k in t && !(isString(t[k]) && t[k].length <= 63 && LABEL.test(t[k]))) bad(w, `${k}는 DNS label이다: ${JSON.stringify(t[k])}`);
    }
    if ("kind" in t && !TARGET_KINDS.has(t.kind)) bad(w, `kind는 ${[...TARGET_KINDS].join("·")} 중 하나다: ${JSON.stringify(t.kind)}`);
    if ("declaredBy" in t) {
      const d = t.declaredBy;
      const ok = d === "" || (isString(d) && /^platform\/[a-z0-9-]+$/.test(d) && existsSync(join(ROOT, d, "Chart.yaml")));
      if (!ok) bad(w, `declaredBy는 빈 값이거나 이 저장소의 차트(platform/<이름>)다: ${JSON.stringify(d)}`);
      else if (TARGET_KINDS.has(t.kind) && (d === OLIVE_CHART ? !OLIVE_KINDS.has(t.kind) : OLIVE_ONLY_KINDS.has(t.kind))) bad(w, `kind ${t.kind}와 declaredBy ${JSON.stringify(d)}가 맞지 않는다(${OLIVE_CHART}는 ${[...OLIVE_KINDS].join("·")}만 만들고, ${[...OLIVE_ONLY_KINDS].join("·")}는 ${OLIVE_CHART}만 만든다)`);
    }
    for (const k of ["stop", "start"]) if (k in t && typeof t[k] !== "boolean") bad(w, `${k}는 true·false다: ${JSON.stringify(t[k])}`);
    if (t.stop === false) bad(w, `stop이 true가 아니다(start: ${JSON.stringify(t.start)}). 실행 대상은 켤 수 있는지와 상관없이 비상 정지·소멸 확인이 덮는다`);
    if (t.start === true && t.declaredBy === "") bad(w, "declaredBy가 빈 대상은 start: true일 수 없다(선언되지 않은 Deployment를 켜지 않는다)");
    // roles는 길이를 막지 않는다(한 대상에 여러 역할, D-64). 실행기 하나와 그 서명 키에는 역할 하나라 배정은 role 하나다.
    // roles가 틀리면 role이 그 안인지는 보지 않는다(원인 하나에 위반 하나).
    // 다른 kind는 역할을 이 칸으로 받지 않는다(세션·작성의 역할은 그 티켓이 정한다).
    if (t.kind === "executor") {
      const r = t.roles;
      const rolesOk = Array.isArray(r) && r.length > 0 && r.every((x) => isString(x) && V1_ROLES.has(x)) && new Set(r).size === r.length;
      if (!rolesOk) bad(w, `roles는 계약 v1 역할 이름(${[...V1_ROLES].join("·")})이 겹치지 않는 목록이다(이 대상이 맡을 수 있는 역할, D-64): ${JSON.stringify(r)}`);
      if (!(isString(t.role) && V1_ROLES.has(t.role) && (!rolesOk || r.includes(t.role)))) {
        bad(w, `role은 roles 안의 계약 v1 역할 이름 하나다(이 실행기에 배정한 역할. 차트가 OLIVE_ROLE과 역할 이미지를 이 값으로 고른다, D-64): role ${JSON.stringify(t.role)}, roles ${JSON.stringify(r)}`);
      }
    } else for (const k of ["roles는", "role은"]) if (k.slice(0, -1) in t) bad(w, `${k} kind executor인 줄에만 둔다(kind ${JSON.stringify(t.kind)})`);
  });
  const list = targetList(raw);
  const dup = (keyOf: (t: any) => string, what: string) => {
    const seen = new Set<string>();
    for (const t of raw.targets) {
      if (!t || typeof t !== "object") continue;
      const k = keyOf(t);
      if (seen.has(k)) bad("", `${what}이 둘 이상이다: ${k}`);
      seen.add(k);
    }
  };
  dup((t) => String(t.id), "id");
  dup((t) => `${t.namespace}/${t.deployment}`, "대상 Deployment");
  // 자원 한도(olive-limits)와 정지 자물쇠가 ns마다 하나다. platform/olive의 두 대상이 한 ns를 쓰면 한도가 둘로 렌더된다.
  const oliveNs = list.filter((t) => t.declaredBy === OLIVE_CHART).map((t) => t.namespace);
  for (const ns of new Set(oliveNs)) if (oliveNs.filter((x) => x === ns).length > 1) bad("", `${OLIVE_CHART} 대상의 namespace ${ns}가 둘 이상이다`);
  const sup = raw.targets.filter((t: any) => t?.kind === "supervisor").length;
  if (sup !== 1) bad("", `supervisor 대상은 하나다(지금 ${sup})`);
  return out;
}

function replicasViolations(d: Doc, t: Target): Violation[] {
  const spec = d.obj.spec ?? {};
  if (!Object.hasOwn(spec, "replicas")) return [{ rule: "olive-replicas", where: id(d), message: `대상 ${t.id}의 spec.replicas 칸이 없다(없으면 1로 뜬다). Git 값은 0이다(D-38)` }];
  if (spec.replicas !== 0) return [{ rule: "olive-replicas", where: id(d), message: `대상 ${t.id}의 spec.replicas가 0이 아니다(${JSON.stringify(spec.replicas)}). Git 값은 0이고 켜고 끄기는 관리자 CLI다(D-38)` }];
  return [];
}

// 대상 Deployment 자신에 두면 Argo CD v3.6.6이 그 리소스의 diff·동기 상태를 바꾸는 주석. 예외를 둘 자리는 소유 Application의
// ignoreDifferences 하나다(checkIgnoreDifferences가 모양을 본다). 값과 상관없이 키가 있으면 거절한다.
//   ignore-differences: Application 예외에 더해 diff에서 뺀다(util/argo/diff/ignore.go ExtractIgnoreDifferencesFromAnnotations, diff.go StateDiffs).
//   compare-options: 리소스 비교 옵션(IgnoreExtraneous, controller/state.go).
//   hook 둘: hook 리소스는 동기 상태에 들지 않아 selfHeal이 replicas를 고치지 않는다(gitops-engine/pkg/sync/hook/hook.go IsHook, controller/state.go).
export const ARGO_RESOURCE_ANNOTATIONS = ["argocd.argoproj.io/ignore-differences", "argocd.argoproj.io/compare-options", "argocd.argoproj.io/hook", "helm.sh/hook"];
function annotationViolations(d: Doc, t: Target): Violation[] {
  const ann = d.obj.metadata?.annotations ?? {};
  return ARGO_RESOURCE_ANNOTATIONS.filter((k) => Object.hasOwn(ann, k)).map((k) => ({
    rule: "olive-ignore-differences",
    where: id(d),
    message: `대상 ${t.id}의 Deployment에 Argo CD 주석 ${k}를 두지 않는다. 예외는 소유 Application의 ignoreDifferences에만 둔다`,
  }));
}

// 작업자 실행기의 상태 저장소와 감독 신원(D-75, D-100, platform/olive/templates/executor-pvc.yaml·executor-deployments.yaml).
// platform/olive를 렌더한 곳(ci/*.yaml 렌더, 켠 root의 olive Application)마다 이 차트의 실행기 대상을 본다.
//   - 실행기 ns의 PVC가 정확히 하나이고 local-retain이며 wave가 Deployment와 같고 Prune=false·Delete=false다. 둘이면 어느 것이
//     저장소인지 렌더로 가를 수 없고, wave가 앞서면 첫 배포가 Pending PVC에서 멈추며, 보존 옵션이 없으면 저장소가 지워져 재등록이 필요하다.
//   - 그 PVC를 가리키는 볼륨이 하나이고 실행기 컨테이너(이름으로 고른다)에만 붙는다. 다른 uid의 역할 컨테이너(D-100)에 붙으면
//     모델이 저장소 ID·nonce·영수증을 고칠 수 있다. 컨테이너 순서는 보지 않는다.
//   - OLIVE_STORE_DIR가 그 마운트 경로 아래이고, OLIVE_SUPERVISOR_URI가 같은 렌더의 감독 Certificate URI SAN과 같다.
//     Certificate가 없는 렌더(pki 꺼짐)는 olive.pki.uri의 꼴(spiffe://olive.internal/ns/<감독 ns>/supervisor)과 견준다.
const EXECUTOR_CONTAINER = "executor";
const STORE_CLASS = "local-retain";

// platform/olive를 렌더한 곳(출처)마다의 문서. 켠 root 렌더에는 차트 ci 렌더도 들어 있어, 같은 출처가 두 번 세지지 않게 거기서는
// 배포되는 Application의 문서만 고른다.
function oliveChartGroups(charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): Map<string, Doc[]> {
  const groups = new Map<string, Doc[]>();
  const docs = [...expand(charts[OLIVE_CHART] ?? []), ...expand(deployed[FORCED] ?? []).filter((d) => deployedDoc(d) && sourceOf(d.origin).path === OLIVE_CHART)];
  for (const d of docs) groups.set(d.origin, [...(groups.get(d.origin) ?? []), d]);
  return groups;
}
function checkExecutorStore(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-executor-store", where, message });
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  const executors = targets.filter((t) => t.kind === "executor" && t.declaredBy === OLIVE_CHART);
  // 감독 줄이 없으면 checkTargetShape가 낸다.
  if (!sup) return out;
  const wave = (d: Doc) => String(d.obj.metadata?.annotations?.["argocd.argoproj.io/sync-wave"] ?? "0");
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    const certs = group.filter((d) => d.obj.kind === "Certificate" && nsOf(d) === sup.namespace);
    let wantUri: string | undefined = `spiffe://olive.internal/ns/${sup.namespace}/supervisor`;
    if (certs.length > 0) {
      const uris = certs.map((d) => d.obj.spec?.uris);
      wantUri = certs.length === 1 && Array.isArray(uris[0]) && uris[0].length === 1 && isString(uris[0][0]) ? uris[0][0] : undefined;
      if (wantUri === undefined) push(origin, `감독 ns ${sup.namespace}의 Certificate URI SAN이 하나가 아니다(${JSON.stringify(uris)}). 실행기 env와 견줄 수 없다`);
    }
    for (const t of executors) {
      const dep = group.find((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
      // 대상 Deployment가 없으면 olive-chart-targets가 낸다.
      if (!dep) continue;
      const where = id(dep);
      const pvcs = group.filter((d) => d.obj.kind === "PersistentVolumeClaim" && nsOf(d) === t.namespace);
      if (pvcs.length !== 1) {
        push(where, `대상 ${t.id}의 네임스페이스 ${t.namespace}에 PVC가 정확히 하나가 아니다(${pvcs.length}개). 실행기 상태 저장소는 인스턴스마다 하나다(D-75)`);
        continue;
      }
      const pvc = pvcs[0];
      const pvcName = pvc.obj.metadata?.name;
      if (pvc.obj.spec?.storageClassName !== STORE_CLASS) push(id(pvc), `실행기 저장소 PVC의 storageClassName이 ${STORE_CLASS}가 아니다(${JSON.stringify(pvc.obj.spec?.storageClassName)})`);
      if (wave(pvc) !== wave(dep)) push(id(pvc), `실행기 저장소 PVC의 sync-wave ${wave(pvc)}가 Deployment의 ${wave(dep)}와 다르다(WaitForFirstConsumer라 앞 wave면 동기가 멈춘다)`);
      const opts = String(pvc.obj.metadata?.annotations?.["argocd.argoproj.io/sync-options"] ?? "").split(",").map((s) => s.trim());
      if (!opts.includes("Prune=false") || !opts.includes("Delete=false")) push(id(pvc), "실행기 저장소 PVC에 sync-options Prune=false,Delete=false가 없다(지워지면 재등록 전 배정이 0이다)");
      const spec = podSpec(dep.obj) ?? {};
      const vols = (spec.volumes ?? []).filter((v: any) => v?.persistentVolumeClaim?.claimName === pvcName);
      if (vols.length !== 1) {
        push(where, `대상 ${t.id}의 파드에 PVC ${pvcName}를 가리키는 볼륨이 정확히 하나가 아니다(${vols.length}개)`);
        continue;
      }
      const vol = vols[0].name;
      const mine = (spec.containers ?? []).filter((c: any) => c?.name === EXECUTOR_CONTAINER);
      if (mine.length !== 1) {
        push(where, `대상 ${t.id}의 파드에 실행기 컨테이너 ${EXECUTOR_CONTAINER}가 정확히 하나가 아니다(${mine.length}개)`);
        continue;
      }
      const c = mine[0];
      for (const other of [...(spec.initContainers ?? []), ...(spec.containers ?? []), ...(spec.ephemeralContainers ?? [])]) {
        if (other !== c && (other?.volumeMounts ?? []).some((m: any) => m?.name === vol)) push(`${where} container ${other?.name}`, `저장소 볼륨(${vol})을 실행기 컨테이너 ${EXECUTOR_CONTAINER} 밖에 붙이지 않는다(역할 컨테이너가 저장소 ID·nonce·영수증을 고칠 수 있다, D-100)`);
      }
      const cw = `${where} container ${EXECUTOR_CONTAINER}`;
      const mounts = (c.volumeMounts ?? []).filter((m: any) => m?.name === vol);
      if (mounts.length !== 1 || mounts[0].readOnly === true || mounts[0].subPath !== undefined || !isString(mounts[0].mountPath)) {
        push(cw, `저장소 볼륨(${vol})을 쓰기 가능하게 한 번(subPath 없이) 붙이지 않았다`);
        continue;
      }
      const mp = String(mounts[0].mountPath).replace(/\/+$/, "");
      const env = (name: string) => (c.env ?? []).filter((e: any) => e?.name === name);
      const dir = env("OLIVE_STORE_DIR");
      const dirValue = dir.length === 1 ? dir[0].value : undefined;
      if (!isString(dirValue) || !(dirValue === mp || dirValue.startsWith(`${mp}/`))) push(cw, `OLIVE_STORE_DIR(${JSON.stringify(dir.map((e: any) => e.value))})가 저장소 마운트 경로 ${mp} 아래 하나가 아니다`);
      const uri = env("OLIVE_SUPERVISOR_URI");
      if (wantUri !== undefined && (uri.length !== 1 || uri[0].value !== wantUri)) push(cw, `OLIVE_SUPERVISOR_URI(${JSON.stringify(uri.map((e: any) => e.value))})가 감독 인증서의 URI SAN ${wantUri}와 다르다`);
    }
  }
  return out;
}

// 작업자 실행기 파드의 제어·역할 분할(D-100·D-102·D-103·D-107, platform/olive/templates/executor-deployments.yaml 머리 주석).
// 역할 컨테이너에서는 모델과 도구가 돈다. 경계를 어기면 모델이 TLS 개인 키나 저장소에 닿거나, 제어 프로세스를 들여다보거나,
// 대리를 바꿔칠 수 있다. 상대 비교(두 uid가 다르다, 두 경로가 같다)는 둘이 함께 틀리면 통과하므로 아래 경계 표의 절대 값과 렌더를
// 그대로 대조한다. 템플릿 값을 바꾸는 PR은 이 표를 함께 고친다. platform/olive를 렌더한 곳(ci/*.yaml 렌더, 켠 root의 olive
// Application)마다 이 차트의 대상을 본다. 위반 하나는 메시지 하나로 낸다(fixture가 원인을 하나씩 확인한다).
//
// 경계 표(실행기 줄마다 같은 모양. 값은 아래 SPLIT_* 상수):
//   진단 역할을 켠 렌더(값 diagnosis.enabled)의 진단 실행기는 여기에 init fetch와 볼륨 claude-bin을 더한 표를 쓴다(DIAGNOSIS_CONTAINERS·DIAGNOSIS_VOLUMES).
//   파드: 일반 컨테이너 executor·role, init olive-init 하나, 임시 컨테이너 없음(어긋나면 나머지는 보지 않는다).
//     securityContext는 SPLIT_POD_SECURITY 그대로(runAsNonRoot, 65532:65532, seccomp RuntimeDefault). fsGroup·supplementalGroups가
//     없다(둘 다 모든 컨테이너에 보조 그룹으로 붙어 역할이 제어의 그룹이 된다). shareProcessNamespace가 없다(D-102. 있으면
//     /proc/<pid>/root로 제어의 파일에 닿는다).
//   컨테이너(SPLIT_CONTAINERS): 실효 uid·gid(컨테이너 값, 없으면 파드 값), 나머지 securityContext(SPLIT_CONTAINER_SECURITY, restricted),
//     command(args 없음), 재시작(아래 "회복"), 마운트 집합(이름, 고정 경로, readOnly. subPath·subPathExpr 등 다른 칸 없음), env.
//       (모두)      role-shm /dev/shm, role-mqueue /dev/mqueue 읽기 전용(DEV_MOUNTS). 붙이지 않은 컨테이너에는 런타임이 파드가 함께 쓰는
//                   쓰기 가능한 것을 준다.
//                   role의 terminationMessagePath는 생략하거나 기본값이다(대리가 실행 뒤 비우는 종료 메시지 파일은 기본 경로뿐이다).
//       olive-init  65532:65532  ["bun", "src/main/agent-install.ts"]  agent-bin /opt/olive-agent, olive-generation /opt/olive-generation 쓰기.
//                                                                     env 없음
//       executor    65532:65532  ["bun", "src/main/executor.ts"]       tmp /tmp, agent-link /run/olive/agent, store(값 경로) 쓰기.
//                                                                     effect-signing /run/olive/effect-signing, profile /run/olive/profile,
//                                                                     olive-generation /opt/olive-generation 읽기 전용.
//                                                                     tls(값 경로)·trust /run/olive/trust는 있으면 읽기 전용.
//                                                                     env는 아래 일곱만 본다(나머지 이름은 olive-executor-store 등):
//                                                                       OLIVE_ROLE = targets.yaml role, OLIVE_AGENT_SOCKET,
//                                                                       OLIVE_INSTANCE = 대상 id(templates/_helpers.tpl olive.instance),
//                                                                       OLIVE_POLICY_REVISION = 계약 v1 revision 꼴이고 같은 렌더의 감독 값과 같다(D-108),
//                                                                       OLIVE_SIGNING_KEY_FILE = /run/olive/effect-signing/EFFECT_SIGNING_KEY,
//                                                                       OLIVE_PROFILE_FILE = /run/olive/profile/profile.json(내용은 olive-role-profile),
//                                                                       OLIVE_POD_UID = valueFrom.fieldRef.fieldPath metadata.uid 그대로(D-155.
//                                                                       role·init에 넣으면 아래 "비밀"의 valueFrom 규칙이 거절한다)
//       role        10002:10002  ["/opt/olive-agent/olive-agent"]     agent-bin /opt/olive-agent, agent-link /run/olive/agent 읽기 전용,
//                                (대리가 PID 1, D-102)                 role-tmp /tmp 쓰기. env는 정확히 OLIVE_AGENT_SOCKET과 빈 BUN_OPTIONS·
//                                                                     BUN_BE_BUN·LD_PRELOAD(대리 안의 Bun·로더가 이미지 ENV를 대리 코드보다
//                                                                     먼저 읽는다. 이미지 ENV 자체는 렌더로 볼 수 없다, values.yaml roleImages)
//     /opt/olive-agent와 대리 파일 이름은 올리브 설치기(src/main/agent-install.ts)의 고정 경로다. 마운트만 옮기면 설치한 대리가 없다.
//     소켓은 /run/olive/agent/agent.sock 하나다. 두 컨테이너가 같은 폴더 전체를 붙이고 그 바로 아래 같은 파일 이름이어야 같은 파일이다.
//   볼륨(SPLIT_VOLUMES): agent-bin 디스크 256Mi, agent-link 메모리 1Mi, olive-generation 메모리 1Mi, role-tmp 디스크 512Mi, role-shm·role-mqueue 메모리 1Mi, tmp 디스크 64Mi, store PVC
//     (olive-executor-store가 본다), effect-signing Secret olive-effect-signing-key의 키 EFFECT_SIGNING_KEY 하나(복구 스위치와
//     상관없이 늘 있다. 끄면 Secret을 손으로 만든다), profile ConfigMap olive-role-profile의 키 profile.json 하나. tls Secret·trust
//     ConfigMap(있으면)과 effect-signing·profile은 파일마다 유효 모드 0444(fsGroup 없이 65532가 읽는다).
//   비밀: secret·PVC·projected 볼륨은 executor에만 붙는다. executor 밖 컨테이너에 envFrom·env valueFrom이 없다(볼륨 없이도 Secret이 들어간다).
//   겹침: 한 컨테이너 안의 마운트 경로는 같거나 포개지지 않는다(값이 정하는 tls·store 경로 포함. 같으면 PodTemplate이 무효이고 포개면
//     한쪽 파일이 가려진다).
//   role: 프로브·lifecycle·ports가 없다(D-74, kubelet이 그 안에서 명령을 돌리지 않게).
//   회복(D-104, ukyi-app/olive README "회복의 차트"): executor만 컨테이너 수준 restartPolicy Always와 restartPolicyRules
//     [94 → RestartAllContainers] 하나를 둔다(SPLIT_CONTAINERS restart). olive-init·role과 감독 파드의 컨테이너에는 restartPolicyRules가 없다
//     (94는 제어 진입점 안에서만 다른 코드와 겹치지 않는다). 세대 표식 볼륨 olive-generation은 init 쓰기·executor 읽기 전용이고 role에는
//     없다(역할 쪽이 표식을 바꾸면 회복이 거짓으로 닫힌다). 경로는 올리브 코드 상수다. 실행기 Deployment strategy는 Recreate다(교체가 겹치면
//     새 init의 표식이 옛 역할 컨테이너가 도는 동안 그 실행을 닫는다. replicas 0·1은 olive-replicas와 CLI가 지킨다).
//     함정: 기능 게이트가 꺼진 API 서버는 두 칸을 말없이 지운다. 이 렌더 검사가 통과해도 적용은 켤 때 API에 남은 값으로 따로 본다.
//   이미지: olive-init = executor = ghcr.io/ukyi-app/olive@sha256(대리와 실행기의 링크 계약이 같은 커밋이다). role은 대상 role의
//     역할 이미지다. 기대 값은 그 렌더에 넣은 값에서 읽는다(차트 ci 렌더는 ci 파일, 켠 root 렌더는 클러스터 값 cluster.olive.roleImages,
//     비면 RENDER_FILL). 시험 값(RENDER_FILL = ci/enabled.yaml)이 역할마다 다른 가짜 참조라 대상↔이미지 대응이 렌더에 보인다.
//   한도: 같은 ns의 ResourceQuota olive-limits가 파드의 실효 limits(max(일반 컨테이너 합, 가장 큰 init))와 같다. 작으면 파드가
//     거부되고, 크면 두 번째 파드가 들어갈 자리가 생긴다(templates/resourcequota.yaml). 상시 실행 init(restartPolicy Always)은 이 식에
//     맞지 않아 위 컨테이너 표가 거절한다. 파드 단위 spec.resources도 두지 않는다. 있으면 쿠버네티스가 컨테이너 합 대신 그 값을
//     파드의 limits로 써서 이 식이 실제와 달라진다.
//   작업 폴더: olive-init·executor의 command는 이미지 작업 폴더(IMAGE_WORKDIR) 기준 상대 경로라 workingDir는 생략하거나 그 폴더다.
//   하나: 렌더마다 대상(감독 포함) Deployment와 olive-limits가 각각 정확히 하나다. 둘이면 CI는 첫 문서를, Argo CD는 마지막 문서를
//     고른다. olive-limits가 없으면 그 네임스페이스의 총량 상한이 사라진다.
//   감독: 실행기에서 뺀 fsGroup 65532가 감독 파드에는 있다. 감독은 0440 Secret(서명 키·계정·TLS)을 그 그룹으로 읽는다.
//     감독 컨테이너의 OLIVE_POLICY_REVISION도 계약 v1 revision 꼴이어야 한다(실행기 값과 견주는 기준).
//     현관의 정책 값(templates/front-door.yaml의 OLIVE_LINK_POLICY_REVISION)은 여기서 견주지 않는다. olive-front-door 검사가 감독 값과 견준다.
const ROLE_CONTAINER = "role";
const SUPERVISOR_CONTAINER = "supervisor";
// 효과 서명 키(D-73·D-100, templates/_helpers.tpl olive.effectKey.*). 템플릿 값을 바꾸면 여기도 함께 고친다.
const EFFECT_KEY = "EFFECT_SIGNING_KEY";
const EFFECT_KEY_SECRET = "olive-effect-signing-key";
const EFFECT_KEY_DIR = "/run/olive/effect-signing";
const EFFECT_KEY_FILE = `${EFFECT_KEY_DIR}/${EFFECT_KEY}`;
const effectKeyStore = (t: Target) => `infisical-olive-executor-${t.id}`;
const effectKeyPath = (t: Target) => `/olive/executors/${t.id}`;
// 역할 프로필(templates/executor-deployments.yaml의 ConfigMap, olive src/executor/runtime.ts parseProfile). 템플릿 값을 바꾸면 여기도 함께 고친다.
const PROFILE_VOLUME = "profile";
const PROFILE_DIR = "/run/olive/profile";
const PROFILE_FILE = `${PROFILE_DIR}/${PROFILE_KEY}`;
const PROFILE_ANNOTATION = "checksum/role-profile";
// 파드 UID env(D-155). 실행기는 정리 의도에 적은 UID와 지금 UID가 다르면 파드가 바뀌었다고 본다. 값 항목이나 다른 칸이면 교체를 가르지 못한다.
const POD_UID_ENV = { name: "OLIVE_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } };
// 계약 v1 revision 꼴(ukyi-app/olive src/executor/runtime.ts REVISION). 감독·실행기 진입점은 이 꼴이 아니면 81로 끝난다.
const POLICY_REVISION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INIT_CONTAINER = "olive-init";
const AGENT_DIR = "/opt/olive-agent";
const AGENT_LINK_DIR = "/run/olive/agent";
const AGENT_SOCKET = `${AGENT_LINK_DIR}/agent.sock`;
// 세대 표식 폴더(ukyi-app/olive src/main/agent-install.ts GENERATION_TARGET의 폴더, 제어도 같은 상수를 읽는다).
const GENERATION_VOLUME = "olive-generation";
const GENERATION_DIR = "/opt/olive-generation";
// 제어가 실행 중 대리 링크를 잃었을 때의 코드. 이 코드에만 파드 전체를 다시 띄운다(D-104).
const RECOVERY_RULES = [{ action: "RestartAllContainers", exitCodes: { operator: "In", values: [94] } }];
// 올리브 이미지의 작업 폴더(ukyi-app/olive Dockerfile의 WORKDIR). 다른 폴더면 bun이 상대 경로 진입점을 찾지 못한다.
const IMAGE_WORKDIR = "/app";
// 쿠버네티스의 기본 종료 메시지 경로.
const DEFAULT_TERMINATION_PATH = "/dev/termination-log";
const SECRET_VOLUME_TYPES = ["secret", "persistentVolumeClaim", "projected"];
const OLIVE_IMAGE = /^ghcr\.io\/ukyi-app\/olive@sha256:[0-9a-f]{64}$/;
const SECRET_FILE_MODE = 0o444;
const SUPERVISOR_FS_GROUP = 65532;
const SPLIT_POD_SECURITY: Record<string, unknown> = { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: "RuntimeDefault" } };
const SPLIT_CONTAINER_SECURITY: Record<string, unknown> = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
// path가 없으면 값 파일이 정하는 경로다(겹침만 본다). optional은 값에 따라 생기는 마운트다(pki, 직접 준 TLS Secret).
// why는 빠졌거나 readOnly가 틀렸을 때 메시지에 붙는 이유다.
type MountRule = { path?: string; readOnly: boolean; optional?: boolean; why?: string };
// restart가 없으면 restartPolicy·restartPolicyRules 둘 다 없어야 한다.
// script면 args(셸 본문)가 있어야 하고, 본문과 env는 그 컨테이너의 규칙이 본다. security가 없으면 보안 칸은 SPLIT_CONTAINER_SECURITY 그대로다.
type ContainerRule = { uid: number; gid: number; command: string[]; what: string; mounts: Record<string, MountRule>; env?: Record<string, string>; restart?: { policy: string; rules: unknown[] }; script?: boolean; security?: Record<string, unknown> };
// 실행기 파드(SPLIT_CONTAINERS)와 세션 파드(checkSessionPod)의 모든 컨테이너가 붙인다. 하나라도 빠지면 그 컨테이너가 쓴 파일이 실행 뒤 정리
// (역할의 /tmp, 세션의 실행 폴더만 비운다) 밖에 남는다.
const SHM_VOLUME = "role-shm";
const SHM_MOUNT: Record<string, MountRule> = {
  [SHM_VOLUME]: devCoverMount("/dev/shm"),
};
const MQUEUE_VOLUME = "role-mqueue";
const DEV_MOUNTS: Record<string, MountRule> = { ...SHM_MOUNT, [MQUEUE_VOLUME]: devCoverMount("/dev/mqueue") };
// 파드의 컨테이너가 함께 쓰는 /dev 아래 자리를 덮는 빈 폴더의 규칙.
function devCoverMount(path: string): MountRule {
  return { path, readOnly: true, why: `읽기 전용으로 덮지 않으면 ${path}에 쓴 파일이 정리되지 않고 다음 실행과 옆 컨테이너에 보인다` };
}
function devCoverVolume(path: string): VolumeRule {
  return { type: "emptyDir", emptyDir: { medium: "Memory", sizeLimit: "1Mi" }, what: "메모리 emptyDir(sizeLimit 1Mi)", why: `${path}을 덮는 빈 폴더다` };
}
const SPLIT_CONTAINERS: Record<string, ContainerRule> = {
  [INIT_CONTAINER]: {
    uid: 65532,
    gid: 65532,
    command: ["bun", "src/main/agent-install.ts"],
    what: "대리 설치기",
    mounts: {
      "agent-bin": { path: AGENT_DIR, readOnly: false },
      [GENERATION_VOLUME]: { path: GENERATION_DIR, readOnly: false, why: "세대 표식을 쓰는 digest의 init은 그 폴더가 없으면 대리를 놓은 뒤 95로 끝나 파드가 뜨지 않는다(D-104)" },
      ...DEV_MOUNTS,
    },
    env: {},
  },
  [EXECUTOR_CONTAINER]: {
    uid: 65532,
    gid: 65532,
    command: ["bun", "src/main/executor.ts"],
    what: "실행기 진입점",
    mounts: {
      tmp: { path: "/tmp", readOnly: false },
      "agent-link": { path: AGENT_LINK_DIR, readOnly: false },
      store: { readOnly: false },
      "effect-signing": { path: EFFECT_KEY_DIR, readOnly: true },
      [PROFILE_VOLUME]: { path: PROFILE_DIR, readOnly: true, why: "실행기는 역할 프로필을 읽기만 한다. 없으면 OLIVE_PROFILE_FILE이 없는 파일이라 82로 끝난다" },
      [GENERATION_VOLUME]: { path: GENERATION_DIR, readOnly: true, why: "제어는 init이 쓴 세대 표식을 읽기만 한다. 없으면 표식이 늘 모름이라 회복이 실행을 닫지 못한다(D-104)" },
      tls: { readOnly: true, optional: true },
      trust: { path: "/run/olive/trust", readOnly: true, optional: true },
      ...DEV_MOUNTS,
    },
    restart: { policy: "Always", rules: RECOVERY_RULES },
  },
  [ROLE_CONTAINER]: {
    uid: 10002,
    gid: 10002,
    command: [`${AGENT_DIR}/olive-agent`],
    what: "agent-bin 안의 대리",
    mounts: { "agent-bin": { path: AGENT_DIR, readOnly: true }, "agent-link": { path: AGENT_LINK_DIR, readOnly: true }, "role-tmp": { path: "/tmp", readOnly: false }, ...DEV_MOUNTS },
    env: { OLIVE_AGENT_SOCKET: AGENT_SOCKET, BUN_OPTIONS: "", BUN_BE_BUN: "", LD_PRELOAD: "" },
  },
};
// emptyDir는 칸까지 그대로 본다. source는 그 종류(secret·configMap)의 defaultMode 밖의 칸(이름·items)을 그대로 본다. mode는 파일마다 유효 모드 0444를 본다.
type VolumeRule = { type: string; emptyDir?: Record<string, string>; source?: Record<string, unknown>; what?: string; why?: string; optional?: boolean; mode?: boolean };
const SPLIT_VOLUMES: Record<string, VolumeRule> = {
  "agent-bin": { type: "emptyDir", emptyDir: { sizeLimit: "256Mi" }, what: "디스크 emptyDir(sizeLimit 256Mi)", why: "메모리 매체면 대리(약 104MiB)가 메모리 상한에 든다" },
  "agent-link": { type: "emptyDir", emptyDir: { medium: "Memory", sizeLimit: "1Mi" }, what: "메모리 emptyDir(sizeLimit 1Mi)", why: "소켓 파일 하나만 두는 자리다" },
  [GENERATION_VOLUME]: { type: "emptyDir", emptyDir: { medium: "Memory", sizeLimit: "1Mi" }, what: "메모리 emptyDir(sizeLimit 1Mi)", why: "세대 표식 파일 하나만 두는 자리다(D-104)" },
  "role-tmp": { type: "emptyDir", emptyDir: { sizeLimit: "512Mi" }, what: "디스크 emptyDir(sizeLimit 512Mi)", why: "역할 전용 /tmp의 상한이다(넘으면 kubelet이 파드를 쫓아낸다)" },
  [SHM_VOLUME]: devCoverVolume("/dev/shm"),
  [MQUEUE_VOLUME]: devCoverVolume("/dev/mqueue"),
  tmp: { type: "emptyDir", emptyDir: { sizeLimit: "64Mi" }, what: "디스크 emptyDir(sizeLimit 64Mi)", why: "제어 전용 /tmp의 상한이다" },
  store: { type: "persistentVolumeClaim" },
  "effect-signing": {
    type: "secret",
    source: { secretName: EFFECT_KEY_SECRET, items: [{ key: EFFECT_KEY, path: EFFECT_KEY }] },
    what: `Secret ${EFFECT_KEY_SECRET}의 키 ${EFFECT_KEY} 하나`,
    why: "OLIVE_SIGNING_KEY_FILE이 그 파일을 가리키고, 다른 Secret이면 실행기가 다른 키로 서명하거나 기동하지 못한다",
    mode: true,
  },
  [PROFILE_VOLUME]: {
    type: "configMap",
    source: { name: PROFILE_CONFIGMAP, items: [{ key: PROFILE_KEY, path: PROFILE_KEY }] },
    what: `ConfigMap ${PROFILE_CONFIGMAP}의 키 ${PROFILE_KEY} 하나`,
    why: "OLIVE_PROFILE_FILE이 그 파일을 가리키고, 다른 ConfigMap이면 실행기가 다른 프로필로 뜨거나 82로 끝난다",
    mode: true,
  },
  tls: { type: "secret", optional: true, mode: true },
  trust: { type: "configMap", optional: true, mode: true },
};
// 진단 역할을 켠 렌더(값 diagnosis.enabled)의 진단 실행기는 위 두 표에 이것만 더한다: 고정 Claude Code를 받는 init과, 역할이 읽기 전용으로 보는 그 볼륨.
const DIAGNOSIS_FETCH = "fetch";
const DIAGNOSIS_CLAUDE = { volume: "claude-bin", dir: "/opt/claude" };
const DIAGNOSIS_CONTAINERS: Record<string, ContainerRule> = {
  ...SPLIT_CONTAINERS,
  [DIAGNOSIS_FETCH]: { uid: 10001, gid: 10001, command: ["/bin/sh", "-euc"], what: "셸", mounts: { [DIAGNOSIS_CLAUDE.volume]: { path: "/cl", readOnly: false }, ...DEV_MOUNTS }, script: true },
  [ROLE_CONTAINER]: {
    ...SPLIT_CONTAINERS[ROLE_CONTAINER],
    mounts: { ...SPLIT_CONTAINERS[ROLE_CONTAINER].mounts, [DIAGNOSIS_CLAUDE.volume]: { path: DIAGNOSIS_CLAUDE.dir, readOnly: true, why: "쓰기로 붙이면 모델이 대조를 마친 실행 파일 옆에 다른 파일을 둔다" } },
  },
};
const DIAGNOSIS_VOLUMES: Record<string, VolumeRule> = {
  ...SPLIT_VOLUMES,
  [DIAGNOSIS_CLAUDE.volume]: { type: "emptyDir", emptyDir: { sizeLimit: "384Mi" }, what: "디스크 emptyDir(sizeLimit 384Mi)", why: "메모리 매체면 받은 Claude Code가 메모리 상한에 든다" },
};
// 작성 실행기(값 author.enabled)는 진단의 두 표에 출력 차단 init, 작업 볼륨, 역할의 샌드박스 조합을 더한다. 조합의 뜻과 방화벽 규칙은 policy.ts
// checkOliveAuthorPod가 본다. 여기서는 표 밖의 칸이 끼지 않는지까지 본다.
const AUTHOR_FIREWALL = "egress-firewall";
const AUTHOR_WORK = { volume: "role-work", dir: "/work" };
const AUTHOR_CONTAINERS: Record<string, ContainerRule> = {
  ...DIAGNOSIS_CONTAINERS,
  [AUTHOR_FIREWALL]: {
    uid: 0,
    gid: 0,
    command: ["/bin/sh", "-euc"],
    what: "셸",
    mounts: { "firewall-run": { path: "/run", readOnly: false }, ...DEV_MOUNTS },
    script: true,
    security: { ...SPLIT_CONTAINER_SECURITY, runAsNonRoot: false, capabilities: { drop: ["ALL"], add: ["NET_ADMIN"] } },
  },
  [ROLE_CONTAINER]: {
    ...DIAGNOSIS_CONTAINERS[ROLE_CONTAINER],
    mounts: { ...DIAGNOSIS_CONTAINERS[ROLE_CONTAINER].mounts, [AUTHOR_WORK.volume]: { path: AUTHOR_WORK.dir, readOnly: false, why: "역할 프로그램은 /tmp 아래의 작업 폴더를 거절한다" } },
    security: {
      ...SPLIT_CONTAINER_SECURITY,
      procMount: "Unmasked",
      seccompProfile: { type: "Localhost", localhostProfile: "homelab/sandbox-worker-v1.json" },
      appArmorProfile: { type: "Localhost", localhostProfile: "homelab-sandbox-worker-v1" },
    },
  },
};
const AUTHOR_VOLUMES: Record<string, VolumeRule> = {
  ...DIAGNOSIS_VOLUMES,
  [AUTHOR_WORK.volume]: { type: "emptyDir", emptyDir: { sizeLimit: "1Gi" }, what: "디스크 emptyDir(sizeLimit 1Gi)", why: "메모리 매체면 받은 원본이 메모리 상한에 든다" },
  "firewall-run": { type: "emptyDir", emptyDir: { medium: "Memory", sizeLimit: "1Mi" }, what: "메모리 emptyDir(sizeLimit 1Mi)", why: "iptables의 잠금 파일 하나만 두는 자리다" },
};
// 리뷰 실행기(값 reviewer.enabled)의 컨테이너는 DIAGNOSIS_CONTAINERS 그대로다. 작성의 완화가 하나라도 들어오면 표와 달라 걸린다. 볼륨은 역할의 /tmp만 다르다.
const REVIEWER_VOLUMES: Record<string, VolumeRule> = {
  ...DIAGNOSIS_VOLUMES,
  "role-tmp": { type: "emptyDir", emptyDir: { medium: "Memory", sizeLimit: "512Mi" }, what: "메모리 emptyDir(sizeLimit 512Mi)", why: "리뷰 역할의 Claude Code 설정 폴더가 여기 놓인다. 디스크 매체면 역할 프로그램이 시작하지 않는다" },
};
// 볼륨 하나가 표의 emptyDir인지. 문제 문장을 낸다(맞으면 undefined).
function emptyDirProblem(v: any, name: string, vr: VolumeRule): string | undefined {
  const types = Object.keys(v ?? {}).filter((x) => x !== "name");
  if (types.length === 1 && types[0] === "emptyDir" && same(v.emptyDir ?? {}, vr.emptyDir)) return undefined;
  return `볼륨 ${name}이 표의 ${vr.what}가 아니다(${JSON.stringify({ ...v, name: undefined })}). ${vr.why}`;
}
// 컨테이너 who의 마운트 가운데 볼륨 name이 표의 줄(한 번, readOnly, 고정 경로, 다른 칸 없음)과 같은지. 문제 문장 목록을 낸다(빈 목록이면 통과).
function mountProblems(mounts: any[], who: string, name: string, mr: MountRule): string[] {
  const ms = mounts.filter((m) => m?.name === name);
  if (ms.length === 0) return mr.optional ? [] : [`${name}을 ${who}에 붙이지 않았다(표: ${mr.path ?? "값 파일의 경로"}, ${mr.readOnly ? "읽기 전용" : "쓰기"})${mr.why ? `. ${mr.why}` : ""}`];
  if (ms.length > 1) return [`${name}을 ${who}에 한 번 붙이지 않았다(${ms.length}번)`];
  const m = ms[0];
  const out: string[] = [];
  // 함정: 따옴표 없는 yes·on은 Bun.YAML(1.2)이 문자열로, 쿠버네티스·Argo CD(sigs.k8s.io/yaml, YAML 1.1)가 true로 읽는다. 불리언만 받는다.
  if (m.readOnly !== undefined && typeof m.readOnly !== "boolean") out.push(`${name} 마운트의 readOnly(${show(m.readOnly)})가 불리언이 아니다(${who}. 쿠버네티스는 yes·on 같은 값을 true로 읽어 CI와 실제가 갈린다. 생략·true·false만 쓴다)`);
  else if ((m.readOnly === true) !== mr.readOnly) out.push((mr.readOnly ? `${name}을 readOnly: true로 붙이지 않았다(${who})` : `${name}을 쓰기 가능하게 붙이지 않았다(${who})`) + (mr.why ? `. ${mr.why}` : ""));
  if (mr.path !== undefined && m.mountPath !== mr.path) out.push(`${name}의 mountPath ${show(m.mountPath)}가 표의 고정 경로 ${mr.path}가 아니다(${who})`);
  for (const k of Object.keys(m)) if (!["name", "mountPath", "readOnly"].includes(k)) out.push(`${name} 마운트에 ${k}(${show(m[k])})를 두지 않는다(${who}. 볼륨 폴더 전체를 붙여야 컨테이너끼리 같은 파일을 본다)`);
  return out;
}
// 컨테이너 who의 마운트 가운데 경로가 같거나 한쪽이 다른 쪽 안에 있는 쌍. 쌍마다 문제 문장 하나를 낸다(빈 목록이면 통과).
function overlapProblems(mounts: any[], who: string): string[] {
  const paths: [string, string][] = mounts.filter((m) => isString(m?.mountPath)).map((m) => [String(m.name), normPath(m.mountPath)]);
  const out: string[] = [];
  for (const [i, [a, pa]] of paths.entries()) {
    for (const [b, pb] of paths.slice(i + 1)) {
      if (under(pa, pb) || under(pb, pa)) out.push(`마운트 경로가 겹친다: ${a}(${pa})와 ${b}(${pb})(${who}. 같으면 PodTemplate이 유효하지 않고, 한쪽이 다른 쪽 안이면 그 파일이 가려진다)`);
    }
  }
  return out;
}
const readerOn = (get: ((p: string) => unknown) | undefined, role: unknown) => role === "isolated_reader" && get?.("reader.enabled") === true;
const diagnosisOn = (get: ((p: string) => unknown) | undefined, role: unknown) => role === "diagnosis" && get?.("diagnosis.enabled") === true;
const show = (v: unknown) => (v === undefined ? "없음" : JSON.stringify(v));
const asList = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const sortKeys = (v: any): any => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
const keysOf = (a: any, b: Record<string, unknown>) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b)])];
// 쿠버네티스 Secret·ConfigMap 볼륨의 파일별 유효 모드: items[].mode, 없으면 defaultMode, 없으면 0644.
// 함정: 렌더 원문의 0444는 쿠버네티스(YAML 1.1)가 8진으로, Bun.YAML(1.2)이 십진 444로 읽는다. 차트는 두 해석이 같은 십진 292로 적고,
// 이 검사는 Bun이 읽은 수를 그대로 0o444와 견준다. 0444로 적힌 렌더는 444로 읽혀 실패한다(실제와 다른 값을 통과시키지 않는다).
const fileModes = (src: any): [string, unknown][] => {
  const def = src?.defaultMode ?? 0o644;
  return Array.isArray(src?.items) && src.items.length > 0 ? src.items.map((it: any) => [String(it?.path), it?.mode ?? def]) : [["(모든 키)", def]];
};
const modeText = (m: unknown) => (typeof m === "number" && Number.isInteger(m) ? `0${m.toString(8)}(십진 ${m})` : show(m));
const normPath = (p: string) => {
  const n = posix.normalize(p);
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
};
const under = (a: string, b: string) => a === b || a.startsWith(b === "/" ? "/" : `${b}/`);
// 이 렌더에 넣은 값의 역할 이미지(위 표 "이미지"). get은 renderValues의 것이다.
const roleImageWanted = (get: (p: string) => unknown, role: unknown): string | undefined => {
  const from = role === "code_author" ? "author.image" : role === "pr_review" ? "reviewer.image" : diagnosisOn(get, role) ? "diagnosis.image" : readerOn(get, role) ? "reader.image" : `roleImages.${String(role)}`;
  const repo = get(`${from}.repository`);
  const digest = get(`${from}.digest`);
  return isString(role) && isString(repo) && repo !== "" && isString(digest) && digest !== "" ? `${repo}@${digest}` : undefined;
};
// 수량을 밀리코어·바이트로. 모르는 꼴은 NaN이라 비교가 실패로 드러난다.
const cpuMilli = (q: unknown): number => {
  const m = String(q ?? "").match(/^([0-9]+(?:\.[0-9]+)?)(m?)$/);
  return m ? (m[2] ? Number(m[1]) : Number(m[1]) * 1000) : NaN;
};
const memBytes = (q: unknown): number => {
  const m = String(q ?? "").match(/^([0-9]+)(Ki|Mi|Gi|Ti|k|M|G|T)?$/);
  const unit: Record<string, number> = { "": 1, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, k: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  return m ? Number(m[1]) * unit[m[2] ?? ""] : NaN;
};
// 쿠버네티스가 받는 양수 수량인지. 문법은 k8s.io/apimachinery pkg/api/resource/quantity.go의 머리 주석이다(.5, 1., 5e-1, 0.25Gi도 받는다).
// 크기를 셈하지 않는다. 합산은 위 둘이 한다.
const isPositiveQuantity = (q: unknown): boolean => {
  const m = String(q ?? "").match(/^\+?([0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[KMGTPE]i|[mkMGTPE]|[eE][+-]?[0-9]+)?$/);
  return m !== null && /[1-9]/.test(m[1]);
};
// 이름이 같은 env 항목들과, 그것이 값 항목 하나일 때의 값.
const envOf = (c: any, name: string): any[] => (c?.env ?? []).filter((x: any) => x?.name === name);
const plainOne = (list: any[]): string | undefined => (list.length === 1 && list[0].valueFrom === undefined && isString(list[0].value) ? list[0].value : undefined);
const envValues = (list: any[]) => JSON.stringify(list.map((x: any) => x.value));
const policyShapeMessage = (list: any[], who: string) =>
  `OLIVE_POLICY_REVISION(${envValues(list)})이 계약 v1 revision 꼴(${POLICY_REVISION.source})의 값 하나가 아니다(${who}. 비거나 꼴이 틀리면 진입점이 81로 끝난다, values.yaml policy.revision)`;
function checkExecutorSplit(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-executor-split", where, message });
  const mine = targets.filter((t) => t.declaredBy === OLIVE_CHART && OLIVE_KINDS.has(t.kind));
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    // 역할 이미지의 기대 값을 읽을 이 렌더의 값. 켠 root 렌더에 소유 Application이 없으면 olive-owner가 낸다.
    const get = renderValues(origin, deployed)?.get;
    // 실행기 값과 견줄 감독의 정책 판 번호. 감독 쪽이 틀리면 그 위반 하나만 내고 실행기는 꼴만 본다(원인 하나에 위반 하나).
    let supRevision: string | undefined;
    const supT = mine.find((t) => t.kind === "supervisor");
    const supDeps = supT ? group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === supT.namespace && d.obj.metadata?.name === supT.deployment) : [];
    if (supDeps.length === 1) {
      const c = (podSpec(supDeps[0].obj)?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
      const list = envOf(c, "OLIVE_POLICY_REVISION");
      const v = plainOne(list);
      if (isString(v) && POLICY_REVISION.test(v)) supRevision = v;
      else push(`${id(supDeps[0])} container ${SUPERVISOR_CONTAINER}`, policyShapeMessage(list, "감독"));
    }
    for (const t of mine) {
      // 꺼진 렌더에는 그 ns의 리소스가 없다. 켠 세션 파드는 olive-session-pod가 본다.
      if (targetOff(t, get)) continue;
      const deps = group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
      const quotas = group.filter((d) => d.obj.kind === "ResourceQuota" && nsOf(d) === t.namespace && d.obj.metadata?.name === "olive-limits");
      const twice = "정확히 하나여야 한다(CI는 첫 문서를, Argo CD는 마지막 문서를 고른다)";
      if (deps.length > 1) push(origin, `대상 ${t.id}의 Deployment ${t.namespace}/${t.deployment}가 같은 렌더에 ${deps.length}개다. ${twice}`);
      if (quotas.length > 1) push(origin, `대상 ${t.id}의 ResourceQuota ${t.namespace}/olive-limits가 같은 렌더에 ${quotas.length}개다. ${twice}`);
      if (quotas.length === 0) push(origin, `대상 ${t.id}의 네임스페이스 ${t.namespace}에 ResourceQuota olive-limits가 없다(그 네임스페이스의 총량 상한이 사라진다)`);
      // 대상 Deployment가 없으면 olive-chart-targets가 낸다.
      if (deps.length !== 1 || quotas.length !== 1) continue;
      if (t.kind === "supervisor") {
        const supSpec = podSpec(deps[0].obj) ?? {};
        for (const c of [...(supSpec.initContainers ?? []), ...(supSpec.containers ?? [])]) {
          if (c?.restartPolicyRules !== undefined) push(`${id(deps[0])} container ${c?.name}`, recoveryRuleMessage(c.restartPolicyRules, "감독"));
        }
        const fsGroup = podSpec(deps[0].obj)?.securityContext?.fsGroup;
        if (fsGroup !== SUPERVISOR_FS_GROUP) push(id(deps[0]), `감독 파드의 fsGroup(${show(fsGroup)})이 ${SUPERVISOR_FS_GROUP}가 아니다. 감독은 0440 Secret(서명 키·계정·TLS)을 이 그룹으로 읽는다(실행기 파드에서만 뺐다, D-103)`);
      } else if (t.kind === "executor") out.push(...executorPodViolations(t, deps[0], quotas[0], supRevision, get));
    }
  }
  return out;
}

// 실행기 파드 하나를 위 경계 표와 대조한다. supRevision: 같은 렌더 감독의 정책 판 번호(감독 쪽이 틀리면 undefined).
// get: 이 렌더에 넣은 값(renderValues). 없으면 역할 이미지 대조를 건너뛴다.
function executorPodViolations(t: Target, dep: Doc, quota: Doc, supRevision: string | undefined, get: ((p: string) => unknown) | undefined): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-executor-split", where, message });
  const where = id(dep);
  const spec = podSpec(dep.obj) ?? {};
  const containers: any[] = spec.containers ?? [];
  const inits: any[] = spec.initContainers ?? [];
  const names = (list: any[]) => list.map((c) => String(c?.name)).sort();
  const [containerRules, volumeRules] = isAuthor(t) ? [AUTHOR_CONTAINERS, AUTHOR_VOLUMES] : isReviewer(t) ? [DIAGNOSIS_CONTAINERS, REVIEWER_VOLUMES] : diagnosisOn(get, t.role) || readerOn(get, t.role) ? [DIAGNOSIS_CONTAINERS, DIAGNOSIS_VOLUMES] : [SPLIT_CONTAINERS, SPLIT_VOLUMES];
  const initNames = Object.keys(containerRules).filter((n) => n !== EXECUTOR_CONTAINER && n !== ROLE_CONTAINER).sort();
  if (JSON.stringify(names(containers)) !== JSON.stringify([EXECUTOR_CONTAINER, ROLE_CONTAINER]) || JSON.stringify(names(inits)) !== JSON.stringify(initNames) || (spec.ephemeralContainers ?? []).length > 0) {
    push(where, `대상 ${t.id}의 파드 구성이 일반 컨테이너 ${EXECUTOR_CONTAINER}·${ROLE_CONTAINER}, init ${initNames.length === 1 ? `${INIT_CONTAINER} 하나` : initNames.join("·")}가 아니다(일반 ${JSON.stringify(names(containers))}, init ${JSON.stringify(names(inits))}, 임시 ${(spec.ephemeralContainers ?? []).length}개)`);
    return out;
  }
  const exec = containers.find((c) => c.name === EXECUTOR_CONTAINER);
  const role = containers.find((c) => c.name === ROLE_CONTAINER);
  const init = inits.find((c) => c.name === INIT_CONTAINER);
  const cw = (c: any) => `${where} container ${c?.name}`;

  // 파드.
  const podSc = spec.securityContext ?? {};
  for (const k of keysOf(podSc, SPLIT_POD_SECURITY)) {
    if (same(podSc[k], SPLIT_POD_SECURITY[k])) continue;
    if (k === "fsGroup") push(where, `파드에 fsGroup(${show(podSc.fsGroup)})을 두지 않는다. 역할 컨테이너도 그 그룹이 된다(D-103)`);
    else if (k === "supplementalGroups") {
      if (Array.isArray(podSc.supplementalGroups) && podSc.supplementalGroups.length === 0) push(where, "파드에 supplementalGroups([])를 두지 않는다. 빈 목록은 그룹을 더하지 않지만 표에서는 이 필드를 생략한다");
      else push(where, `파드에 supplementalGroups(${show(podSc.supplementalGroups)})를 두지 않는다. 역할 컨테이너도 그 그룹이 된다(D-103)`);
    }
    else push(where, `파드 securityContext.${k}(${show(podSc[k])})가 표의 값(${show(SPLIT_POD_SECURITY[k])})과 다르다`);
  }
  if (spec.shareProcessNamespace === false) push(where, "shareProcessNamespace(false)를 두지 않는다. false는 PID 공간을 나누지 않지만 표에서는 이 필드를 생략한다");
  else if (spec.shareProcessNamespace !== undefined) push(where, "shareProcessNamespace를 두지 않는다. 역할 컨테이너가 제어 프로세스와 그 파일(/proc/<pid>/root)에 닿는다(D-102)");
  const strategySpec = dep.obj.spec?.strategy;
  const strategy = strategySpec?.type;
  if (strategy !== "Recreate") push(where, `strategy(${show(strategy)})가 Recreate가 아니다(대상 ${t.id}. 교체가 겹치면 새 파드의 init이 쓴 세대 표식이 옛 역할 컨테이너가 도는 동안 그 실행을 닫고, 두 파드가 함께 olive-limits에 걸린다, D-104)`);
  else if (!same(strategySpec, { type: "Recreate" })) push(where, `strategy(${show(strategySpec)})가 {"type":"Recreate"} 하나가 아니다(대상 ${t.id}. 쿠버네티스는 Recreate에 rollingUpdate가 있으면 Deployment를 거부해 동기화가 실패한다)`);
  if (spec.resources !== undefined) push(where, `파드 단위 resources(${show(spec.resources)})를 두지 않는다. 있으면 쿠버네티스가 컨테이너 합 대신 그 값을 파드의 limits로 써서 olive-limits 대조가 실제와 달라진다(한도는 컨테이너 단위로만 준다)`);

  // 볼륨.
  // 함정: 아래 Map은 같은 이름의 앞 항목을 버려 마지막 항목만 본다. 쿠버네티스는 중복 이름을 거부하므로 합치기 전에 센다.
  const volumeCount = new Map<string, number>();
  for (const v of spec.volumes ?? []) volumeCount.set(String(v?.name), (volumeCount.get(String(v?.name)) ?? 0) + 1);
  for (const [name, n] of volumeCount) if (n > 1) push(where, `파드 볼륨 ${name}이 ${n}번 선언됐다(이름마다 하나여야 한다. 쿠버네티스는 중복 이름을 거부해 이 Deployment를 적용하지 못한다)`);
  const volumes = new Map<string, any>((spec.volumes ?? []).map((v: any) => [String(v?.name), v]));
  const typeOf = (name: string) => Object.keys(volumes.get(name) ?? {}).filter((x) => x !== "name");
  for (const name of volumes.keys()) if (!Object.hasOwn(volumeRules, name)) push(where, `파드 볼륨 ${name}은 표에 없다(표: ${Object.keys(volumeRules).join("·")})`);
  for (const [name, vr] of Object.entries(volumeRules)) {
    const v = volumes.get(name);
    if (!v) {
      if (!vr.optional) push(where, `파드 볼륨 ${name}이 없다(표: ${vr.what ?? vr.type})`);
      continue;
    }
    const types = typeOf(name);
    if (vr.emptyDir) {
      const problem = emptyDirProblem(v, name, vr);
      if (problem) push(where, problem);
    } else if (types.length !== 1 || types[0] !== vr.type) push(where, `볼륨 ${name}이 표의 ${vr.type}가 아니다(${types.join(",")})`);
    else {
      if (vr.source) {
        const { defaultMode: _mode, ...rest } = v[vr.type] ?? {};
        if (!same(rest, vr.source)) push(where, `볼륨 ${name}이 표의 ${vr.what}가 아니다(${JSON.stringify(rest)}). ${vr.why}`);
      }
      if (vr.mode) {
        for (const [file, mode] of fileModes(v[vr.type])) {
          if (mode !== SECRET_FILE_MODE) push(where, `볼륨 ${name}의 파일 ${file} 유효 모드 ${modeText(mode)}가 표의 0444가 아니다. 파드에 fsGroup이 없어 uid 65532는 기타 읽기 권한으로 읽는다`);
        }
      }
    }
  }

  // 컨테이너.
  for (const c of [...inits, exec, role]) {
    const rule = containerRules[c.name];
    const who = String(c.name);
    const sc = c.securityContext ?? {};
    for (const [k, want] of [["runAsUser", rule.uid], ["runAsGroup", rule.gid]] as const) {
      const eff = sc[k] ?? podSc[k];
      if (eff === want) continue;
      if (c === role) push(cw(c), `역할 컨테이너의 실효 ${k}(${show(eff)})가 표의 ${want}가 아니다. 제어(${SPLIT_CONTAINERS[EXECUTOR_CONTAINER].uid})와 다른 uid·gid여야 모델이 제어의 파일을 읽지 못한다(D-100·D-103)`);
      else push(cw(c), `${who}의 실효 ${k}(${show(eff)})가 표의 ${want}가 아니다`);
    }
    const security = rule.security ?? SPLIT_CONTAINER_SECURITY;
    for (const k of keysOf(sc, security)) {
      if (k !== "runAsUser" && k !== "runAsGroup" && !same(sc[k], security[k])) push(cw(c), `securityContext.${k}(${show(sc[k])})가 표의 값(${show(security[k])})과 다르다(${who})`);
    }
    if (!same(c.command, rule.command)) push(cw(c), `command(${JSON.stringify(c.command)})가 ${rule.what} [${rule.command.join(", ")}] 하나가 아니다${c === role ? "(대리가 PID 1이어야 한다, D-102)" : ""}`);
    if (rule.script ? !(Array.isArray(c.args) && c.args.length > 0) : c.args !== undefined) push(cw(c), `${rule.script ? `args가 없다(${who}의 셸 본문)` : `args(${show(c.args)})를 두지 않는다(${who}의 명령은 표의 command 하나다)`}`);
    // 함정: kubelet은 terminationMessagePath에 빈 종료 로그 파일을 따로 붙이고, 상대 경로는 컨테이너 루트 기준으로 푼다.
    // 표식 마운트 아래면 표식 폴더에 파일 마운트가 끼어든다. kubelet의 경로 해석을 흉내 내지 않고, 표식 볼륨을 붙이는 컨테이너(init·executor)는
    // 생략 또는 기본값만 받는다. role도 같다: 대리가 실행 뒤 비우는 종료 메시지 파일은 기본 경로뿐이다(ukyi-app/olive src/executor/workspace.ts).
    const movedTermination = c.terminationMessagePath !== undefined && c.terminationMessagePath !== DEFAULT_TERMINATION_PATH;
    if (movedTermination && c === role) {
      push(cw(c), `terminationMessagePath(${show(c.terminationMessagePath)})를 생략하거나 기본값 ${DEFAULT_TERMINATION_PATH}로 둔다(${who}. 대리가 실행 뒤 비우는 것은 기본 경로뿐이라, 다른 경로에 쓴 글은 다음 실행에 보인다)`);
    }
    if (movedTermination && Object.hasOwn(rule.mounts, GENERATION_VOLUME)) {
      push(cw(c), `terminationMessagePath(${show(c.terminationMessagePath)})를 생략하거나 기본값 ${DEFAULT_TERMINATION_PATH}로 둔다(${who}. 세대 표식 볼륨 ${GENERATION_DIR}을 붙이는 컨테이너다. kubelet이 그 경로에 빈 종료 로그 파일을 따로 붙이고 상대 경로는 / 기준으로 풀므로, 표식 마운트 아래로 풀리는 값이면 표식 폴더 안에 파일 마운트가 생긴다. 경로마다 따지지 않고 기본값만 받는다, D-104)`);
    }
    const relative = rule.command.slice(1).filter((a) => !a.startsWith("/"));
    if (relative.length > 0 && c.workingDir !== undefined && c.workingDir !== IMAGE_WORKDIR) {
      push(cw(c), `workingDir(${show(c.workingDir)})가 생략도 이미지 작업 폴더 ${IMAGE_WORKDIR}도 아니다(${who}. command의 상대 경로 ${relative.join("·")}를 그 폴더에서 찾는다)`);
    }
    if (rule.restart) {
      if (c.restartPolicy !== rule.restart.policy) push(cw(c), `restartPolicy(${show(c.restartPolicy)})가 표의 ${rule.restart.policy}가 아니다(${who}. restartPolicyRules를 쓰면 컨테이너 수준 restartPolicy가 있어야 하고, 94 밖의 코드는 이 값으로 제어만 다시 뜬다, D-104)`);
      if (!same(c.restartPolicyRules, rule.restart.rules)) push(cw(c), `restartPolicyRules(${show(c.restartPolicyRules)})가 표의 ${show(rule.restart.rules)} 하나가 아니다(${who}. 94에만 RestartAllContainers를 건다. 없으면 94로 끝나도 제어만 다시 떠 그 실행이 닫히지 않는다, D-104)`);
    } else {
      if (c.restartPolicy !== undefined) {
        push(cw(c), `restartPolicy(${show(c.restartPolicy)})를 두지 않는다(${who}. ${inits.includes(c) ? "Always면 설치 뒤 끝나지 않는 상시 실행 init이라 실효 limits가 일반 컨테이너 합에 더해져 olive-limits를 넘는다" : "표에 없는 재시작 규칙이다"})`);
      }
      if (c.restartPolicyRules !== undefined) push(cw(c), recoveryRuleMessage(c.restartPolicyRules, who));
    }
    // 마운트: 표 밖의 것, 표의 것(한 번, readOnly, 고정 경로, 다른 칸 없음), 겹침.
    const mounts: any[] = c.volumeMounts ?? [];
    for (const m of mounts) {
      const name = String(m?.name);
      if (Object.hasOwn(rule.mounts, name)) continue;
      if (c !== exec && typeOf(name).some((x) => SECRET_VOLUME_TYPES.includes(x))) push(cw(c), `비밀·PVC 볼륨 ${name}(${typeOf(name).join(",")})을 ${EXECUTOR_CONTAINER} 밖에 붙이지 않는다(모델이 키·저장소에 닿는다, D-73·D-100)`);
      else if (name === GENERATION_VOLUME) push(cw(c), `세대 표식 볼륨 ${name}을 ${who}에 붙이지 않는다(${INIT_CONTAINER} 쓰기·${EXECUTOR_CONTAINER} 읽기 전용이다. 역할 쪽이 표식을 바꾸면 제어가 회복을 거짓으로 닫는다, D-104)`);
      else push(cw(c), `${name}을 ${who}에 붙이지 않는다(표 밖의 볼륨이다. ${who}의 표: ${Object.keys(rule.mounts).join("·")})`);
    }
    for (const [name, mr] of Object.entries(rule.mounts)) for (const p of mountProblems(mounts, who, name, mr)) push(cw(c), p);
    for (const p of overlapProblems(mounts, who)) push(cw(c), p);
    // env: executor 밖에는 Secret을 넣는 칸이 없고, 표가 있는 컨테이너는 이름 집합과 값이 표와 같다.
    if (c !== exec) {
      if ((c.envFrom ?? []).length > 0) push(cw(c), `envFrom을 두지 않는다(볼륨 없이도 Secret·ConfigMap 값이 ${EXECUTOR_CONTAINER} 밖으로 들어간다)`);
      for (const e of c.env ?? []) if (e?.valueFrom !== undefined) push(cw(c), `env ${e.name}에 valueFrom을 두지 않는다(볼륨 없이도 Secret 값이 ${EXECUTOR_CONTAINER} 밖으로 들어간다)`);
    }
    if (rule.env) {
      const tableEnv = rule.env;
      for (const [name, want] of Object.entries(tableEnv)) {
        const e = (c.env ?? []).filter((x: any) => x?.name === name);
        // valueFrom 항목은 위에서 따로 낸다(원인 하나에 위반 하나). 남은 값 항목만 표와 견준다.
        const plain = e.filter((x: any) => x?.valueFrom === undefined);
        if (plain.length === 0 && e.length > 0) continue;
        if (plain.length === 1 && (plain[0].value ?? "") === want) continue;
        if (name === "OLIVE_AGENT_SOCKET") push(cw(c), socketMessage(plain));
        else push(cw(c), `역할 컨테이너 env에 ${name}이 빈 값으로 한 번 있지 않다(${JSON.stringify(plain.map((x: any) => x.value))}). 대리 안의 Bun·로더가 이미지 ENV를 대리 코드보다 먼저 읽는다`);
      }
      // valueFrom 항목은 위에서 따로 낸다(원인 하나에 위반 하나).
      const extra = [...new Set((c.env ?? []).filter((x: any) => x?.valueFrom === undefined).map((x: any) => String(x?.name)).filter((n: string) => !Object.hasOwn(tableEnv, n)))];
      if (extra.length > 0) push(cw(c), `env에 표 밖의 이름 ${extra.join("·")}를 두지 않는다(${who}의 표: ${Object.keys(tableEnv).join("·") || "없음"}. 모델이 도는 환경과 설치기에 들어가는 값은 표의 것뿐이다)`);
    }
  }
  const execSocket = (exec.env ?? []).filter((x: any) => x?.name === "OLIVE_AGENT_SOCKET");
  if (!(execSocket.length === 1 && execSocket[0].valueFrom === undefined && execSocket[0].value === AGENT_SOCKET)) push(cw(exec), socketMessage(execSocket));
  const roleEnv = (exec.env ?? []).filter((x: any) => x?.name === "OLIVE_ROLE");
  if (roleEnv.length !== 1 || roleEnv[0].value !== t.role) push(cw(exec), `OLIVE_ROLE(${JSON.stringify(roleEnv.map((x: any) => x.value))})이 ${OLIVE_TARGETS_FILE}의 대상 ${t.id} role(${show(t.role)})과 같은 값 하나가 아니다(실행기는 배정한 v1 역할 하나만 받는다)`);
  const instance = envOf(exec, "OLIVE_INSTANCE");
  if (plainOne(instance) !== t.id) push(cw(exec), `OLIVE_INSTANCE(${envValues(instance)})이 대상 id ${t.id} 하나가 아니다(인스턴스 이름은 대상 id다, templates/_helpers.tpl olive.instance. 다르면 등록표 행과 효과 키 폴더 ${effectKeyPath(t)}가 어긋난다)`);
  const revision = envOf(exec, "OLIVE_POLICY_REVISION");
  const revisionValue = plainOne(revision);
  if (!isString(revisionValue) || !POLICY_REVISION.test(revisionValue)) push(cw(exec), policyShapeMessage(revision, `대상 ${t.id}`));
  else if (supRevision !== undefined && revisionValue !== supRevision) {
    push(cw(exec), `OLIVE_POLICY_REVISION(${JSON.stringify(revisionValue)})이 감독의 값(${JSON.stringify(supRevision)})과 다르다(대상 ${t.id}. 한 값 policy.revision에서 렌더해야 한다, D-108. 다르면 감독이 그 실행기에 새 일을 배정하지 않는다)`);
  }
  const keyFile = envOf(exec, "OLIVE_SIGNING_KEY_FILE");
  if (plainOne(keyFile) !== EFFECT_KEY_FILE) push(cw(exec), `OLIVE_SIGNING_KEY_FILE(${envValues(keyFile)})이 표의 ${EFFECT_KEY_FILE}(effect-signing 마운트 ${EFFECT_KEY_DIR} 안의 키 파일) 하나가 아니다`);
  const profileFile = envOf(exec, "OLIVE_PROFILE_FILE");
  if (plainOne(profileFile) !== PROFILE_FILE) push(cw(exec), `OLIVE_PROFILE_FILE(${envValues(profileFile)})이 표의 ${PROFILE_FILE}(profile 마운트 ${PROFILE_DIR} 안의 역할 프로필) 하나가 아니다(없으면 실행기가 81, 그 파일이 없으면 82로 끝난다)`);
  const podUid = envOf(exec, POD_UID_ENV.name);
  if (!(podUid.length === 1 && same(podUid[0], POD_UID_ENV))) push(cw(exec), `OLIVE_POD_UID(${show(podUid.map((x: any) => x?.valueFrom ?? x?.value))})가 표의 ${show(POD_UID_ENV.valueFrom)} 하나가 아니다(실행기는 이 파드의 UID로 파드 교체를 가른다, D-155. 그 env를 읽는 olive digest는 없거나 소문자 UUID가 아니면 81로 끝난다)`);
  for (const k of ["livenessProbe", "readinessProbe", "startupProbe", "lifecycle", "ports"]) {
    if (role[k] !== undefined) push(cw(role), `역할 컨테이너에 ${k}를 두지 않는다(D-74: kubelet이 그 안에서 명령을 돌리지 않게)`);
  }

  // 이미지.
  if (!isString(exec.image) || !OLIVE_IMAGE.test(exec.image)) push(cw(exec), `이미지(${show(exec.image)})가 ghcr.io/ukyi-app/olive@sha256:<64 hex>가 아니다`);
  if (init.image !== exec.image) push(cw(init), `${INIT_CONTAINER} 이미지(${init.image})가 ${EXECUTOR_CONTAINER} 이미지(${exec.image})와 다르다. 대리와 실행기는 같은 판이어야 한다(D-103)`);
  const wantImage = get === undefined ? null : roleImageWanted(get, t.role);
  if (wantImage === undefined) push(cw(role), `대상 ${t.id}의 role(${show(t.role)})에 이 렌더의 역할 이미지 값이 없다(roleImages. 켠 root 렌더는 cluster.olive.roleImages 또는 RENDER_FILL)`);
  else if (wantImage !== null && role.image !== wantImage) push(cw(role), `역할 컨테이너 이미지(${show(role.image)})가 대상 ${t.id}의 역할 ${String(t.role)} 이미지(${wantImage})가 아니다`);

  // 한도.
  for (const [k, parse] of [["limits.cpu", cpuMilli], ["limits.memory", memBytes]] as const) {
    const field = k.split(".")[1];
    const sum = containers.reduce((a, c) => a + parse(c?.resources?.limits?.[field]), 0);
    const want = Math.max(sum, ...inits.map((c) => parse(c?.resources?.limits?.[field])));
    const have = parse(quota.obj.spec?.hard?.[k]);
    if (!(Number.isFinite(want) && have === want)) push(id(quota), `ResourceQuota ${k}(${JSON.stringify(quota.obj.spec?.hard?.[k])})가 대상 ${t.id} 파드의 실효 limits(${Number.isFinite(want) ? want : "읽을 수 없음"}, 일반 컨테이너 합과 가장 큰 init 중 큰 값)와 같지 않다`);
  }
  return out;
}
const recoveryRuleMessage = (rules: unknown, who: string) =>
  `restartPolicyRules(${show(rules)})를 두지 않는다(${who}. 94 → RestartAllContainers는 작업자 제어(${EXECUTOR_CONTAINER})에만 둔다. 94는 그 진입점 안에서만 다른 코드와 겹치지 않는다, D-104)`;
const socketMessage = (e: any[]) =>
  `OLIVE_AGENT_SOCKET(${JSON.stringify(e.map((x: any) => x.value))})이 표의 ${AGENT_SOCKET} 하나가 아니다(agent-link 마운트 ${AGENT_LINK_DIR} 바로 아래 정상 파일 이름이어야 두 컨테이너가 같은 파일을 본다)`;

// 작업자 실행기의 효과 서명 키 비밀 연결(D-73·D-100, templates/clustersecretstore.yaml·executor-externalsecrets.yaml).
// Free 플랜에는 Infisical 경로 권한이 없어 store의 secretsPath는 경계가 아니다. 절대 키(/로 시작)는 secretsPath를 무시하고 감독 폴더
// (/olive/supervisor)나 계정 폴더까지 읽는다(앱 store의 같은 함정은 data.ts checkSecretPaths). 상대 키도 폴더 성분(../)을 붙이면 provider가
// 기본 폴더와 합쳐 정규화하므로 글자만 봐서는 폴더 안인지 알 수 없다. 그래서 경계는 실행기 ns에 열린 store와 그 ns의 ExternalSecret
// 목록 자체이고, 이 검사가 렌더 단위(keyUnits)마다 둘을 본다:
//   - 실행기 ns에 열린 store는 켠 렌더에서 그 실행기의 store 하나, 끈 렌더에서 0개다. 같은 클러스터의 모든 배포 출처를 본다
//     (ClusterSecretStore는 어느 차트가 만들든 클러스터 전체에 하나다). conditions가 없으면 모든 ns가 쓰고, namespaceSelector는
//     렌더로 풀 수 없어 열린 것으로 본다. namespaceRegexes는 좁은 문법만 직접 풀어 실행기 ns 이름과 맞춘다(namespaceRegexOpens).
//   - 켠 렌더: 실행기마다 store infisical-olive-executor-<인스턴스>가 정확히 하나, conditions는 [{namespaces: [그 ns]}] 그대로,
//     secretsPath는 /olive/executors/<인스턴스>다(인스턴스 = 대상 id, templates/_helpers.tpl olive.instance). 감독 store는 출처와
//     상관없이 이름으로 모아 정확히 하나, conditions는 감독 ns 하나다(다른 차트가 같은 이름을 내도 클러스터에는 하나만 남는다).
//   - 켠 렌더의 실행기 ns ExternalSecret은 효과 키 ExternalSecret(target olive-effect-signing-key) 하나뿐이다. 자기 store
//     (kind ClusterSecretStore)를 쓰고 data는 EFFECT_SIGNING_KEY → EFFECT_SIGNING_KEY 하나, dataFrom은 없다(파일 이름 = Secret 키 =
//     Infisical 키. OLIVE_SIGNING_KEY_FILE과 볼륨 items는 olive-executor-split이 본다). 다른 Secret이 필요한 계약이 생기면
//     그 대상·store·키를 여기에 명시해 늘린다. 이름만 다른 ExternalSecret을 허용하면 위 정규화 함정으로 폴더 경계가 사라진다.
//   - 끈 렌더(복구 스위치 externalSecrets.enabled=false): 이 차트의 store·ExternalSecret이 0개, 실행기 ns의 ExternalSecret도 0개다.
//     같은 이름 Secret은 사람이 손으로 만든다(restore.md 3절 U40). 볼륨은 스위치와 상관없이 olive-executor-split이 본다.
//   - 감독·사본 ns에는 각 연결을 켰을 때만 해당 전용 store를 허용한다. 다른 출처의 감독 ExternalSecret은 항상 거절한다. 이 차트가 감독 ns에
//     내는 ExternalSecret의 표는 olive-supervisor-env, 사본 ns의 문서 표는 olive-ledger-copy가 본다.
// 켬·끔은 문서 개수가 아니라 렌더에 넣은 값으로 정한다. 문서로 정하면 ExternalSecret 생성이 빠진 렌더가 store 검사까지 건너뛴다.
// 배포 렌더는 실제(REAL)·강제(FORCED)를 따로, 각각 그 렌더의 값과 문서로 판정한다. 문서를 합치면 정상 store가 둘로 세어지고, 한쪽만 보면 다른
// 쪽에만 있는 store·ExternalSecret을 놓친다. 위반도 렌더마다 그대로 내고 where 앞에 렌더 이름을 붙인다. 같은 문서가 두 렌더에 있으면 두 건이다.
// 함정: 같아 보이는 위반을 하나로 줄이면 문서·대상이 다른 위반까지 사라질 수 있다.
function checkExecutorKey(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>): Violation[] {
  const executors = targets.filter((t) => t.kind === "executor" && t.declaredBy === OLIVE_CHART);
  const sessions = targets.filter((t) => t.kind === SESSION_KIND && t.declaredBy === OLIVE_CHART);
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  // 세션 실행기도 같은 꼴의 효과 키(/olive/executors/session)다. 그 렌더에서 켠 대상만 자기 store·ES를 요구한다.
  // 끈 대상(작업자 실행기·세션)의 ns에도 store가 열려 있으면 안 된다(그 클러스터에서 켜는 순간 열린 채로 생긴다). 켬·끔 목록은 같은 대상
  // 목록을 targetOff 하나로 가른다. 따로 고르면 두 목록에서 다 빠진 대상의 ns가 키 검사에서 빠진다.
  const all = [...executors, ...sessions];
  return keyUnits(charts, deployed, keySwitch).flatMap((u) => {
    const get = u.deployed === undefined ? renderValues(u.where, deployed)?.get : clusterValues(u.deployed.cluster, deployed, u.deployed.variant);
    const real = u.deployed?.variant === REAL;
    // 실제 렌더에 소유 Application이 없으면 올리브 전체가 꺼진 클러스터다. 감독 store를 요구하지 않고 다른 출처의 store·ExternalSecret만 본다.
    return executorKeyViolations(u, all.filter((t) => !targetOff(t, get)), sup, all.filter((t) => targetOff(t, get)), get !== undefined, !(real && get === undefined));
  });
}

// 키 검사의 렌더 단위. docs: 그 렌더의 문서 전부, owned: 이 차트가 낸 문서인지, enabled: 그 렌더에 넣은 복구 스위치 값,
// deployed: 배포 렌더의 이름과 클러스터(차트 ci 렌더에는 없다).
type KeyUnit = { where: string; docs: Doc[]; owned: (d: Doc) => boolean; enabled: boolean; deployed?: { variant: string; cluster: string } };
const SUPERVISOR_STORE = "infisical-olive";

// 차트 ci 렌더는 값 파일마다 하나(문서가 모두 이 차트 것), 배포 렌더는 강제·실제 렌더의 클러스터마다 하나(모든 배포 출처)다.
// 강제 렌더의 복구 스위치는 렌더할 때 정해 둔 keySwitch, 실제 렌더의 것은 그 렌더의 Application 값이다.
function keyUnits(charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>): KeyUnit[] {
  const units: KeyUnit[] = [];
  const base = chartLayer();
  const byOrigin = new Map<string, Doc[]>();
  for (const d of expand(charts[OLIVE_CHART] ?? [])) byOrigin.set(d.origin, [...(byOrigin.get(d.origin) ?? []), d]);
  for (const [origin, docs] of byOrigin) {
    const m = origin.match(/^chart:olive\/(ci\/.+)$/);
    units.push({ where: origin, docs, owned: () => true, enabled: switchOn([...base, ...(m ? valueLayers(`${OLIVE_CHART}/${m[1]}`) : [])]) });
  }
  for (const [variant, switches] of [[FORCED, keySwitch], [REAL, renderedKeySwitch(deployed[REAL] ?? [])]] as const) {
    const all = expand(deployed[variant] ?? []).filter(deployedDoc);
    for (const cluster of new Set(all.map((d) => sourceOf(d.origin).cluster!))) {
      const docs = all.filter((d) => sourceOf(d.origin).cluster === cluster);
      units.push({ where: `${variant}[${cluster}]`, docs, owned: (d) => sourceOf(d.origin).path === OLIVE_CHART, enabled: switches[cluster] ?? switchOn(base), deployed: { variant, cluster } });
    }
  }
  return units;
}
// 배포 렌더 하나의 문서에서 클러스터마다 platform/olive를 낸 Application의 스위치 값. root는 platform/olive에 valuesObject만 넘긴다
// (platform/root/templates/olive.yaml). valueFiles가 생겨도 같은 순서로 쌓는다. 같은 차트를 내는 Application이 여럿이거나 없으면
// olive-owner가 낸다. 여기서는 하나라도 켰으면 켠 것으로, 없으면 값을 두지 않아 keyUnits가 차트 기본값으로 본다.
function renderedKeySwitch(rendered: Doc[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const docs = expand(rendered).filter(deployedDoc);
  for (const cluster of [...new Set(docs.map((d) => sourceOf(d.origin).cluster!))]) {
    const apps = argoApps(docs.filter((d) => sourceOf(d.origin).cluster === cluster)).flatMap(oliveSources);
    if (apps.length > 0) out[cluster] = apps.some((s) => switchOn(sourceLayers(s)));
  }
  return out;
}
// 값 파일 하나의 층. valueLayers는 Helm처럼 파일 안의 문서를 먼저 합친 층 하나이고 최종 값(lastValue)에 쓴다. valueDocs는 문서마다
// 층 하나이고 "어느 문서든 켠 적이 있는가"를 보는 데만 쓴다. 문서를 앞 파일 위에 하나씩 겹치면 최종 값이 Helm과 갈린다.
function valueLayers(path: string): unknown[] {
  return existsSync(join(ROOT, path)) ? [readValues(path)] : [];
}
function valueDocs(path: string): unknown[] {
  return existsSync(join(ROOT, path)) ? parseAll(readText(path)) : [];
}
// Application이 platform/olive를 배포하는 source와, 그 source가 Helm에 겹치는 값. sourceLayers는 차트 기본값 → valueFiles → valuesObject의
// 층이고, passedLayers는 Application이 넘기는 것만 문서 단위로 편 것이다.
const oliveSources = (app: Doc): any[] => effectiveSources(app.obj.spec).filter((s) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART);
const appLayers = (s: any, read: (path: string) => unknown[]): unknown[] => [...(s?.helm?.valueFiles ?? []).flatMap((f: unknown) => (isString(f) ? read(posix.join(OLIVE_CHART, f)) : [])), s?.helm?.valuesObject];
const passedLayers = (s: any): unknown[] => appLayers(s, valueDocs);
const sourceLayers = (s: any): unknown[] => [...chartLayer(), ...appLayers(s, valueLayers)];
// 차트 기본값. 여러 문서여도 층 하나로 읽는다(lastValue가 첫 층을 기본값으로 본다).
const chartLayer = (): unknown[] => [readValues(`${OLIVE_CHART}/values.yaml`)];
// Helm이 층을 겹친 최종 값. 첫 층은 차트 기본값이다. Helm은 넘긴 층끼리 먼저 합치고 남은 빈자리를 기본값으로 채운다.
// 함정: 경로 끝의 값을 층마다 따로 찾아 마지막 것을 고르면, 중간 층이 상위 맵을 비워(frontDoor: null) 사라진 값이 남는다.
function lastValue(layers: unknown[], path: string): unknown {
  const [chart, ...passed] = layers.map((l) => (isMapValue(l) ? (l as Record<string, unknown>) : {}));
  return getPath(mergeValues(chart ?? {}, passed.reduce((a, b) => mergeValues(a, b), {})), path);
}
// Helm의 if가 참으로 읽는 값인지.
const helmOn = (v: unknown) => !(v === undefined || v === null || v === false || v === 0 || v === "");
// 비어 있으면 Helm의 if처럼 꺼짐이다. 어느 층에도 없으면 켬이다(차트 기본값이 켬).
function switchOn(layers: unknown[]): boolean {
  const v = lastValue(layers, "externalSecrets.enabled");
  return !(v === false || v === null || v === 0 || v === "");
}

// store의 conditions가 ns에 열리는 이유. 닫혀 있으면 undefined.
function storeOpensTo(conds: unknown, ns: string): string | undefined {
  if (!Array.isArray(conds) || conds.length === 0) return "conditions 없음: 모든 ns가 쓴다";
  for (const c of conds as any[]) {
    if (c?.namespaceSelector !== undefined) return `namespaceSelector ${JSON.stringify(c.namespaceSelector)}: 렌더로 풀 수 없다`;
    if (Array.isArray(c?.namespaces) && c.namespaces.includes(ns)) return `conditions namespaces에 ${ns}가 있다`;
    for (const re of Array.isArray(c?.namespaceRegexes) ? c.namespaceRegexes : c?.namespaceRegexes === undefined ? [] : [c.namespaceRegexes]) {
      if (!isString(re)) return `namespaceRegexes ${JSON.stringify(re)}: 문자열이 아니다`;
      const hit = namespaceRegexOpens(re, ns);
      if (hit === undefined) return `namespaceRegexes ${JSON.stringify(re)}: 이 검사가 풀지 않는 정규식 문법이다(ESO와 같은 뜻인지 보장할 수 없다)`;
      if (hit) return `namespaceRegexes ${JSON.stringify(re)}가 ${ns}에 맞는다`;
    }
  }
  return undefined;
}

// ESO는 namespaceRegexes를 Go regexp.MatchString(RE2, 앞뒤를 고정하지 않는 부분 일치)으로 맞춘다(v2.15.0 client_manager.go).
// JS RegExp는 같은 글자를 다르게 읽는 문법이 있다(예: [[:lower:]]는 Go에서 소문자 하나, JS에서 "[:lower" 중 하나 뒤의 "]").
// 그래서 두 엔진에서 뜻이 같다고 확인한 좁은 문법만 직접 푼다. 맞으면 true, 안 맞으면 false, 그 밖의 문법은 undefined(열린 것으로 본다).
//   문법: 앞의 ^(선택) + 원자 0개 이상 + 뒤의 $(선택). 원자는 글자 [a-z0-9-] 하나, 또는 그 글자와 범위(a-z 안, 0-9 안)만 든
//   [...](부정 ^·이스케이프·[: 없음). 원자 뒤에 +나 *를 하나 붙일 수 있다. 앞에 ^가 없으면 아무 위치에서, $가 없으면 뒤에 무엇이 와도 맞는다.
// 이 밖의 정규식(. ? {} | () \ 대문자, POSIX 클래스 등)을 쓰는 store가 생기면 실행기 ns에 열린 것으로 걸린다. 그 문법이 필요하면
// 두 엔진의 뜻을 확인한 뒤 여기에 더한다.
const REGEX_CHAR = /^[a-z0-9-]$/;
type RegexAtom = { chars: (c: string) => boolean; min: number; many: boolean };
function namespaceRegexOpens(re: string, ns: string): boolean | undefined {
  let i = 0;
  const start = re.startsWith("^");
  if (start) i = 1;
  const end = re.length > i && re.endsWith("$");
  const body = re.slice(i, end ? -1 : undefined);
  const atoms: RegexAtom[] = [];
  for (let p = 0; p < body.length; ) {
    let chars: (c: string) => boolean;
    if (body[p] === "[") {
      const close = body.indexOf("]", p + 1);
      if (close < 0) return undefined;
      const inner = body.slice(p + 1, close);
      if (inner === "") return undefined;
      const tests: ((c: string) => boolean)[] = [];
      for (let q = 0; q < inner.length; ) {
        const a = inner[q];
        if (!REGEX_CHAR.test(a)) return undefined;
        if (inner[q + 1] === "-" && q + 2 < inner.length) {
          const b = inner[q + 2];
          const sameKind = (/[a-z]/.test(a) && /[a-z]/.test(b)) || (/[0-9]/.test(a) && /[0-9]/.test(b));
          if (!sameKind || a > b) return undefined;
          tests.push((c) => c.length === 1 && c >= a && c <= b && sameKindAs(c, a));
          q += 3;
        } else {
          tests.push((c) => c === a);
          q += 1;
        }
      }
      chars = (c) => tests.some((t) => t(c));
      p = close + 1;
    } else if (REGEX_CHAR.test(body[p])) {
      const a = body[p];
      chars = (c) => c === a;
      p += 1;
    } else return undefined;
    const q = body[p];
    if (q === "+" || q === "*") p += 1;
    atoms.push({ chars, min: q === "*" ? 0 : 1, many: q === "+" || q === "*" });
  }
  // 원자 k부터 ns의 위치 at에서 맞는지(되돌아가며 찾는다). 이름이 짧아 지수 시간이 문제 되지 않는다.
  const from = (k: number, at: number): boolean => {
    if (k === atoms.length) return !end || at === ns.length;
    const a = atoms[k];
    let n = 0;
    while (n < a.min) {
      if (at + n >= ns.length || !a.chars(ns[at + n])) return false;
      n += 1;
    }
    if (!a.many) return from(k + 1, at + n);
    let top = n;
    while (at + top < ns.length && a.chars(ns[at + top])) top += 1;
    for (let m = top; m >= n; m -= 1) if (from(k + 1, at + m)) return true;
    return false;
  };
  for (let s = 0; s <= (start ? 0 : ns.length); s += 1) if (from(0, s)) return true;
  return false;
}
const sameKindAs = (c: string, a: string) => (/[a-z]/.test(a) ? /[a-z]/.test(c) : /[0-9]/.test(c));

// off: 이 렌더에서 끈 작업자 실행기·세션. 자기 store·ES는 요구하지 않고, 그 ns에 열린 store(감독 store 포함)와 그 ns의 ExternalSecret이 0개인지 본다.
// valuesKnown: 렌더 값을 읽었는지. false면 소유 Application을 읽지 못해 끔으로 본 것이라(누락은 olive-ignore-differences가 낸다)
//   이 차트 자신의 store·ES는 끈 대상 검사에서 빼고, 감독 store 조건은 감독 store 검사가 직접 낸다.
// needSupStore: 이 렌더에 감독 store를 요구하는지. false면(올리브 전체가 꺼진 렌더) 감독 ns에 열린 store는 이름과 상관없이 표 밖이다.
function executorKeyViolations(u: KeyUnit, executors: Target[], sup: Target | undefined, off: Target[] = [], valuesKnown = true, needSupStore = true): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-executor-key", where, message });
  const label = (d: Doc) => (d.obj.kind === "ExternalSecret" ? idInNs(d) : id(d));
  // 문서 출처에는 클러스터만 있고 어느 배포 렌더인지는 없다. 차트 ci 렌더는 출처가 곧 렌더 이름이다.
  const pushDoc = (d: Doc, message: string) => push(u.deployed ? `${u.where} ${label(d)}` : label(d), message);
  const counted = (docs: Doc[]) => `${docs.length}개${docs.length > 0 ? `: ${docs.map(label).join(", ")}` : ""}`;
  const stores = u.docs.filter((d) => d.obj.kind === "ClusterSecretStore");
  const esTarget = (d: Doc) => d.obj.spec?.target?.name ?? d.obj.metadata?.name;
  // 끈 대상 검사가 건너뛰는 문서: 복구 스위치를 끈 렌더의 이 차트 문서(스위치 검사가 이미 낸다)와 값을 읽지 못한 렌더의 이 차트 문서.
  const offSkips = (d: Doc) => u.owned(d) && (!u.enabled || !valuesKnown);
  if (!u.enabled) {
    const left = u.docs.filter((d) => u.owned(d) && (d.obj.kind === "ClusterSecretStore" || d.obj.kind === "ExternalSecret"));
    if (left.length > 0) push(u.where, `복구 스위치(externalSecrets.enabled)를 끈 렌더에 이 차트의 store·ExternalSecret이 ${left.length}개 있다(${left.map(label).join(", ")}). 끄면 0개다(같은 이름 Secret은 사람이 만든다)`);
  } else if (sup && needSupStore) {
    // 켠 렌더에서는 출처와 상관없이 이름으로 모은다. 다른 차트가 같은 이름으로 감독 ns를 막은 store를 내도 클러스터의 store는 하나다.
    // 실행기 ns에 열린 경우는 아래 실행기별·끈 대상별 검사가 낸다(원인 하나에 위반 하나). 그 검사가 건너뛰는 문서(offSkips)는 여기서 낸다.
    const supStores = stores.filter((d) => d.obj.metadata?.name === SUPERVISOR_STORE);
    if (supStores.length !== 1) push(u.where, `감독 store ${SUPERVISOR_STORE}가 정확히 하나가 아니다(${supStores.length}개: ${supStores.map((d) => d.origin).join(", ") || "없음"}). 감독 ns가 서명 키·계정 폴더를 읽는 연결은 하나다`);
    for (const s of supStores) {
      const conds = s.obj.spec?.conditions;
      const reportedBy = [...executors, ...(offSkips(s) ? [] : off)];
      if (!same(conds, [{ namespaces: [sup.namespace] }]) && !reportedBy.some((t) => storeOpensTo(conds, t.namespace))) {
        pushDoc(s, `감독 store ${SUPERVISOR_STORE}의 conditions(${show(conds)})가 [{namespaces: [${sup.namespace}]}]가 아니다(감독 ns 하나만 계정·서명 키 폴더를 읽는다)`);
      }
    }
  }
  // conditions가 정해진 ns 하나인지 이름으로 이미 견주는 store. 감독 store는 위에서, 켠 실행기의 전용 store는 아래에서 낸다(원인 하나에 위반 하나).
  const pinned = new Set(u.enabled ? [...(sup && needSupStore ? [SUPERVISOR_STORE] : []), ...executors.map(effectKeyStore)] : []);
  const guarded: [string, string, string][] = [...(sup ? [["감독 ns", sup.namespace, SUPERVISOR_STORE] as [string, string, string]] : []), ["장부 사본 ns", LEDGER_COPY_NS, LEDGER_COPY_STORE]];
  for (const s of stores) {
    const name = s.obj.metadata?.name;
    // 이 차트의 사본 store는 olive-ledger-copy가, 복구 스위치를 끈 렌더에 남은 이 차트 store는 위의 스위치 검사가 낸다.
    if (pinned.has(name) || (u.owned(s) && (!u.enabled || name === LEDGER_COPY_STORE))) continue;
    for (const [what, ns, table] of guarded) {
      const why = storeOpensTo(s.obj.spec?.conditions, ns);
      if (why) pushDoc(s, `store ${name}가 ${what} ${ns}에 열려 있다(${why}). 이 ns에 여는 store는 ${OLIVE_CHART}의 ${table} 하나뿐이다`);
    }
  }
  if (sup) {
    for (const es of u.docs.filter((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === sup.namespace && !u.owned(d))) {
      pushDoc(es, `감독 ns ${sup.namespace}에 다른 출처의 ExternalSecret이 있다(target ${show(esTarget(es))}). 감독 ns의 ExternalSecret은 ${OLIVE_CHART}만 낸다(서명 키·계정 Secret을 덮거나 감독 store로 계정 폴더를 읽는다)`);
    }
  }
  for (const t of off) {
    const offRender = `${t.kind === SESSION_KIND ? "세션을" : "작업자 실행기를"} 끈 렌더`;
    // 출처와 상관없이 본다. 이 차트의 감독 store가 조건을 잃어도, 다른 차트가 그 ns에 ExternalSecret을 내도 켜는 순간 열린 채로 생긴다.
    for (const s of stores) {
      if (offSkips(s)) continue;
      const why = storeOpensTo(s.obj.spec?.conditions, t.namespace);
      if (why) pushDoc(s, `store ${s.obj.metadata?.name}가 실행기 ns ${t.namespace}에 열려 있다(${why}). ${offRender}라 그 ns에 열린 store는 없다(감독 ns용 비밀 연결을 실행기에 열지 않는다, D-73)`);
    }
    for (const es of u.docs.filter((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === t.namespace && !offSkips(d))) {
      pushDoc(es, `${offRender}의 실행기 ns ${t.namespace}에 ExternalSecret이 있다(target ${show(esTarget(es))}). 끈 실행기 ns의 ExternalSecret은 출처와 상관없이 0개다`);
    }
  }
  for (const t of executors) {
    const want = effectKeyStore(t);
    if (u.enabled) {
      const own = stores.filter((d) => d.obj.metadata?.name === want);
      if (own.length !== 1) push(u.where, `대상 ${t.id}의 ClusterSecretStore ${want}가 정확히 하나가 아니다(${counted(own)}). 실행기 ns마다 전용 store 하나다(D-73)`);
      else {
        const conds = own[0].obj.spec?.conditions;
        if (!same(conds, [{ namespaces: [t.namespace] }])) pushDoc(own[0], `store ${want}의 conditions(${show(conds)})가 [{namespaces: [${t.namespace}]}]가 아니다(그 실행기 ns 하나만 이 store를 쓴다)`);
        const path = own[0].obj.spec?.provider?.infisical?.secretsScope?.secretsPath;
        if (path !== effectKeyPath(t)) pushDoc(own[0], `store ${want}의 secretsPath(${show(path)})가 ${effectKeyPath(t)}가 아니다(인스턴스 이름 = 대상 id의 폴더)`);
      }
    }
    for (const s of stores) {
      // 켠 렌더의 자기 store는 위에서, 끈 렌더의 이 차트 store는 스위치 검사가 낸다.
      if (u.enabled ? s.obj.metadata?.name === want : u.owned(s)) continue;
      const why = storeOpensTo(s.obj.spec?.conditions, t.namespace);
      if (why) pushDoc(s, `store ${s.obj.metadata?.name}가 실행기 ns ${t.namespace}에 열려 있다(${why}). 실행기 ns에 열린 store는 ${u.enabled ? want : "없다(복구 스위치 끔)"}${u.enabled ? " 하나다" : ""}(감독 ns용 비밀 연결을 실행기에 열지 않는다, D-73)`);
    }
    const ess = u.docs.filter((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === t.namespace);
    if (!u.enabled) {
      for (const es of ess.filter((d) => !u.owned(d))) pushDoc(es, `복구 스위치를 끈 렌더의 실행기 ns ${t.namespace}에 ExternalSecret이 있다. 끄면 그 ns의 ExternalSecret은 0개다`);
      continue;
    }
    for (const es of ess.filter((d) => esTarget(d) !== EFFECT_KEY_SECRET)) {
      pushDoc(es, `실행기 ns ${t.namespace}의 ExternalSecret(target ${show(esTarget(es))})은 허용 목록 밖이다. 실행기 ns의 ExternalSecret은 효과 서명 키(target ${EFFECT_KEY_SECRET}) 하나다(상대 키의 폴더 성분과 dataFrom이 기본 폴더 밖을 읽는다. 늘리려면 대상·store·키를 이 검사에 명시한다)`);
    }
    const effect = ess.filter((d) => esTarget(d) === EFFECT_KEY_SECRET);
    if (effect.length !== 1) {
      push(u.where, `대상 ${t.id}의 ns ${t.namespace}에 효과 서명 키 ExternalSecret(target ${EFFECT_KEY_SECRET})이 정확히 하나가 아니다(${counted(effect)})`);
      continue;
    }
    const es = effect[0];
    const ref = es.obj.spec?.secretStoreRef ?? {};
    if (ref.kind !== "ClusterSecretStore" || ref.name !== want) pushDoc(es, `실행기 ns ${t.namespace}의 ExternalSecret이 자기 store(ClusterSecretStore ${want})가 아닌 ${show(ref.kind)} ${show(ref.name)}를 쓴다`);
    const keys: unknown[] = [
      ...(es.obj.spec?.data ?? []).map((x: any) => x?.remoteRef?.key),
      ...(es.obj.spec?.dataFrom ?? []).flatMap((x: any) => [x?.extract?.key, x?.find?.path]),
    ];
    const absolute = keys.filter((k): k is string => isString(k) && k.startsWith("/"));
    for (const k of absolute) pushDoc(es, `실행기 ns ${t.namespace}의 ExternalSecret이 절대 키 ${k}를 쓴다(secretsPath를 무시하고 감독·계정 폴더까지 읽는다. Free 플랜에는 경로 권한이 없다)`);
    // 절대 키는 위에서 따로 낸다(원인 하나에 위반 하나).
    if (absolute.length > 0) continue;
    const spec = es.obj.spec ?? {};
    if (!same(spec.data, [{ secretKey: EFFECT_KEY, remoteRef: { key: EFFECT_KEY } }]) || spec.dataFrom !== undefined) {
      pushDoc(es, `실행기 ns ${t.namespace}의 효과 서명 키 ExternalSecret의 data(${show(spec.data)}${spec.dataFrom !== undefined ? `, dataFrom ${show(spec.dataFrom)}` : ""})가 ${EFFECT_KEY} → ${EFFECT_KEY} 하나가 아니다(파일 이름 = Secret 키 = Infisical 키)`);
    }
  }
  return out;
}

const argoApps = (docs: Doc[]) => docs.filter((d) => d.obj.kind === "Application" && String(d.obj.apiVersion).startsWith("argoproj.io/") && deployedDoc(d));
const deployersOf = (apps: Doc[], cluster: string, chart: string) =>
  apps.filter((a) => context(a.origin) === cluster && effectiveSources(a.obj.spec).some((s) => sameRepo(s?.repoURL) && s?.path === chart));

// 차트의 ci/*.yaml 렌더마다 그 차트가 선언한 대상이 있고 replicas가 0인지. 렌더 호출 단위로 보므로 문서가 0개인 값 파일도 걸린다.
// platform/olive는 목록과 렌더가 같은 집합이어야 한다.
function checkChartTargets(targets: Target[], charts: Record<string, Doc[]>, renders: Record<string, string[]>): Violation[] {
  const out: Violation[] = [];
  for (const chart of [...new Set(targets.map((t) => t.declaredBy).filter((d) => d !== ""))]) {
    const mine = targets.filter((t) => t.declaredBy === chart);
    const docs = expand(charts[chart] ?? []);
    const origins = renders[chart] ?? [];
    if (origins.length === 0) out.push({ rule: "olive-chart-targets", where: chart, message: "켠 값 파일(ci/*.yaml)의 렌더가 없다. 대상 Deployment를 확인할 수 없다" });
    for (const origin of origins) {
      const deps = docs.filter((d) => d.origin === origin && d.obj.kind === "Deployment");
      const get = chart === OLIVE_CHART ? renderValues(origin, {})?.get : undefined;
      for (const t of mine) {
        const found = deps.filter((d) => nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
        if (targetOff(t, get)) {
          if (found.length > 0) out.push({ rule: "olive-chart-targets", where: origin, message: `대상 ${t.id}가 값(session.enabled 또는 workerExecutors.enabled)으로 끈 렌더에 있다(Deployment ${t.namespace}/${t.deployment})` });
          continue;
        }
        if (found.length === 0) out.push({ rule: "olive-chart-targets", where: origin, message: `${OLIVE_TARGETS_FILE}의 대상 ${t.id}(Deployment ${t.namespace}/${t.deployment})가 렌더에 없다` });
        for (const d of found) out.push(...replicasViolations(d, t), ...annotationViolations(d, t));
      }
      if (chart !== OLIVE_CHART) continue;
      for (const d of deps) {
        if (!mine.some((t) => t.namespace === nsOf(d) && t.deployment === d.obj.metadata?.name) && !nonTargetDeployment(d)) {
          out.push({ rule: "olive-chart-targets", where: id(d), message: `${OLIVE_TARGETS_FILE}에 없는 Deployment다. 비상 정지·소멸 확인이 이 파드를 덮지 못한다` });
        }
      }
    }
  }
  return out;
}

// 실제 Application 값의 렌더(AC-29: 최초 배포 때 1로 생기면 안 된다). 클러스터마다 본다.
//   - REAL(지금 root): 그 클러스터에 대상 차트를 source로 하는 Application이 있으면 그 렌더에 대상이 있어야 한다(없으면 꺼진 구성
//     요소라 요구하지 않는다). FORCED(대상 차트를 켠 root): 꺼 둔 구성 요소도 실제 값으로 보며 대상이 꼭 있어야 한다.
//     소유 Application의 존재·개수는 checkIgnoreDifferences가 본다(FORCED는 클러스터마다 하나, REAL은 둘 이상이면 실패).
//   - 소유(olive-owner): 대상 자리(유효 ns·Deployment 이름)의 Deployment는 declaredBy 차트를 source로 하는 Application 하나만 낸다.
//     declaredBy가 빈 대상의 자리에는 어느 렌더에도 Deployment가 없다. 다른 소스가 같은 자리에 내면 그 replicas·예외를 아무도 보지 않는다.
//   유효 ns는 metadata.namespace, 없으면 Application의 destination.namespace다(render.ts가 Doc.ns로 넘긴다).
function checkDeployed(targets: Target[], deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const deployedAll = deployed;
  const clusters = clusterNames();
  for (const [variant, raw] of Object.entries(deployed)) {
    const docs = expand(raw);
    const forced = variant === FORCED;
    const applications = argoApps(docs);
    const seenClusters = new Set(docs.map((d) => sourceOf(d.origin).cluster).filter(isString));
    for (const c of clusters) if (!seenClusters.has(c)) out.push({ rule: "olive-chart-targets", where: `${variant}[${c}]`, message: "이 클러스터의 Application 렌더가 없다. 실제 값의 대상을 확인할 수 없다" });
    for (const t of targets) {
      const at = docs.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
      if (t.declaredBy === "") {
        for (const d of at) out.push({ rule: "olive-owner", where: id(d), message: `declaredBy가 빈 대상 ${t.id}의 자리에 ${srcName(sourceOf(d.origin))}가 Deployment를 낸다. 선언하는 PR이 targets.yaml의 declaredBy를 함께 채운다` });
        continue;
      }
      for (const d of at) {
        const s = sourceOf(d.origin);
        if (s.path !== t.declaredBy) out.push({ rule: "olive-owner", where: id(d), message: `대상 ${t.id}의 자리에 다른 소스 ${srcName(s)}가 Deployment를 낸다(소유는 ${t.declaredBy})` });
      }
      for (const c of clusters) {
        const own = at.filter((d) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === t.declaredBy);
        const apps = [...new Set(own.map((d) => sourceOf(d.origin).app))];
        if (apps.length > 1) out.push({ rule: "olive-owner", where: `${variant}[${c}]`, message: `대상 ${t.id}를 Application ${apps.join(", ")}가 함께 낸다(하나여야 한다)` });
        const get = clusterValues(c, deployedAll, variant);
        // 값을 읽었고 그 값이 대상을 끈 렌더(get이 없으면 소유 Application 누락이라 olive-ignore-differences가 낸다). 끈 대상은 Deployment뿐
        // 아니라 Namespace와 그 ns의 문서도 내지 않는다. 남으면 끈 실행기가 PVC·ServiceAccount와 함께 다시 선언된다(D-279).
        if (get !== undefined && targetOff(t, get)) {
          const left = docs.filter((d) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART && (nsOf(d) === t.namespace || (d.obj.kind === "Namespace" && d.obj.metadata?.name === t.namespace)));
          if (left.length > 0) out.push({ rule: "olive-chart-targets", where: `${variant}[${c}]`, message: `값으로 끈 대상 ${t.id}의 ns ${t.namespace} 문서가 있다(${left.map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).join(", ")}). 끈 대상은 그 Namespace와 ns 문서를 렌더하지 않는다` });
          continue;
        }
        // 값을 못 읽은 렌더도 실행기·세션은 요구하지 않는다(targetOff가 끔으로 본다).
        const deployed = (forced || deployersOf(applications, c, t.declaredBy).length > 0) && !targetOff(t, get);
        if (deployed && own.length === 0) out.push({ rule: "olive-chart-targets", where: `${variant}[${c}]`, message: `대상 ${t.id}(Deployment ${t.namespace}/${t.deployment})가 ${t.declaredBy}의 실제 값 렌더에 없다` });
        for (const d of own) out.push(...replicasViolations(d, t), ...annotationViolations(d, t));
      }
    }
    for (const d of docs) {
      const s = sourceOf(d.origin);
      if (s.cluster === undefined || s.path !== OLIVE_CHART || d.obj.kind !== "Deployment") continue;
      if (!targets.some((t) => t.declaredBy === OLIVE_CHART && t.namespace === nsOf(d) && t.deployment === d.obj.metadata?.name) && !nonTargetDeployment(d)) {
        out.push({ rule: "olive-chart-targets", where: id(d), message: `${OLIVE_TARGETS_FILE}에 없는 Deployment다. 비상 정지·소멸 확인이 이 파드를 덮지 못한다` });
      }
    }
  }
  return out;
}

// Argo CD v3.6.6 util/argo/normalizers/diff_normalizer.go(ignoreNormalizer.Normalize)의 선택: group·kind는 glob(gobwas, 빈 값은 빈
// group·kind에만 맞는다), name·namespace는 빈 값이면 전부, 아니면 정확히 같을 때. 이 검사는 glob을 풀지 않고 glob 문자가 든 값과
// 문자열이 아닌 값을 "적용된다"로 본다(보수적: 대상과 겹치지 않는 glob, 예 kind Stateful*도 거절한다).
// jqPathExpressions·managedFieldsManagers도 같은 선택을 거친다.
const GLOB_CHARS = /[*?[\]{}\\!]/;
function fieldApplies(pattern: unknown, value: string, emptyIsAll: boolean): boolean {
  if (pattern === undefined || pattern === null || pattern === "") return emptyIsAll;
  if (!isString(pattern) || GLOB_CHARS.test(pattern)) return true;
  return pattern === value;
}
const applies = (e: any, t: Target) =>
  fieldApplies(e?.group, "apps", false) && fieldApplies(e?.kind, "Deployment", false) && fieldApplies(e?.name, t.deployment, true) && fieldApplies(e?.namespace, t.namespace, true);
const exactSelector = (e: any, t: Target) => e?.group === "apps" && e?.kind === "Deployment" && e?.namespace === t.namespace && e?.name === t.deployment;
const exactEntry = (e: any, t: Target) =>
  exactSelector(e, t) && Object.keys(e).every((k) => ["group", "kind", "namespace", "name", "jsonPointers"].includes(k)) && JSON.stringify(e.jsonPointers) === JSON.stringify(REPLICAS_POINTER);

// 대상을 배포하는 Application의 replicas 예외(supervisor.md §7.1 1). 클러스터마다 두 렌더에서 본다. FORCED(대상 차트를 켠 root)에는
// 소유 Application이 꼭 하나다. REAL(지금 root)은 지금 실제로 배포하는 Application이라 그 예외가 클러스터에 적용되는 값이다.
// REAL에 소유 Application이 없으면(꺼진 구성 요소) 보지 않는다. FORCED만 보면 지금 켜진 Application이 꺼진 조합에서만 내는 예외를 놓친다.
// 예외가 없으면 selfHeal이 CLI가 켠 값을 Git 값 0으로 되돌리고, RespectIgnoreDifferences가 없으면 다른 이유의 sync가 덮는다.
// 대상에 적용되는 항목은 정확한 모양 하나만이다. 넓은 선택자나 다른 칸이 끼면 그 칸의 라이브 변경(이미지, 볼륨, 다른 Deployment)을
// Git이 되돌리지 않는다. platform/olive 밖의 대상은 start: true일 때만 예외를 둔다(그 전에는 손으로 올린 값을 selfHeal이 내린다).
function checkIgnoreDifferences(targets: Target[], deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-ignore-differences", where, message });
  const charts = [...new Set(targets.map((t) => t.declaredBy).filter((d) => d !== ""))];
  const clusters = clusterNames();
  const appsOf: Record<string, Doc[]> = { [REAL]: argoApps(expand(deployed[REAL] ?? [])), [FORCED]: argoApps(expand(deployed[FORCED] ?? [])) };
  for (const [variant, c] of [REAL, FORCED].flatMap((v) => clusters.map((x) => [v, x] as const))) {
    for (const chart of charts) {
      const mine = targets.filter((t) => t.declaredBy === chart);
      const deployers = deployersOf(appsOf[variant], c, chart);
      if (variant === REAL && deployers.length === 0) continue;
      if (deployers.length !== 1) {
        push(`${variant}[${c}] ${chart}`, `${chart}를 배포하는 Application이 ${deployers.length}개다(하나여야 그 예외를 확인한다)`);
        continue;
      }
      const app = deployers[0];
      const appName = app.obj.metadata?.name;
      const entries: any[] = Array.isArray(app.obj.spec?.ignoreDifferences) ? app.obj.spec.ignoreDifferences : [];
      // 값을 읽지 못한 렌더(get 없음)는 끈 것으로 보지 않는다. 그 경우는 위의 소유 Application 개수 검사가 낸다.
      const get = clusterValues(c, deployed, variant);
      const offHere = (t: Target) => get !== undefined && targetOff(t, get);
      entries.forEach((e, i) => {
        const w = `${id(app)} ignoreDifferences[${i}]`;
        const hit = mine.filter((t) => applies(e, t));
        if (hit.length === 0) {
          if (chart === OLIVE_CHART) push(w, `${OLIVE_TARGETS_FILE}에 없는 리소스의 예외다(${e?.kind} ${e?.namespace}/${e?.name}). ${appName}의 예외는 대상 Deployment의 /spec/replicas뿐이다`);
          return;
        }
        for (const t of hit) {
          // 값으로 끈 대상의 예외는 모양과 상관없이 거절한다. root는 켠 클러스터에만 넣는다(platform/root/templates/olive.yaml).
          if (offHere(t)) {
            push(w, `값으로 끈 대상 ${t.id}의 replicas 예외다(Deployment ${t.namespace}/${t.deployment}). 끈 대상의 예외는 렌더하지 않는다`);
            continue;
          }
          if (exactSelector(e, t) && !exactEntry(e, t)) {
            const extra = Object.keys(e).filter((k) => !["group", "kind", "namespace", "name", "jsonPointers"].includes(k));
            push(w, `대상 ${t.id}의 예외가 /spec/replicas 말고 다른 칸을 가리킨다(jsonPointers ${JSON.stringify(e.jsonPointers ?? [])}${extra.length ? `, ${extra.join(", ")}` : ""})`);
          } else if (!exactSelector(e, t)) {
            push(w, `대상 ${t.id}(Deployment ${t.namespace}/${t.deployment})에 적용되는 넓은 예외다(group ${JSON.stringify(e?.group)}, kind ${JSON.stringify(e?.kind)}, namespace ${JSON.stringify(e?.namespace)}, name ${JSON.stringify(e?.name)}). group apps·kind Deployment·그 namespace·name·/spec/replicas만 적는다`);
          } else if (chart !== OLIVE_CHART && t.start !== true) {
            push(w, `대상 ${t.id}가 start: true가 아닌데 ${appName}에 그 replicas 예외가 있다. 손으로 올린 값을 selfHeal이 되돌리지 못한다(켜는 PR이 start와 함께 넣는다)`);
          }
        }
      });
      // platform/olive는 대상 전부(start와 상관없이 켜고 끄기는 CLI다). 다른 차트는 지금 켤 수 있는(start: true) 대상만 요구한다.
      // 선택자가 정확한 항목이 있으면 칸이 틀린 것은 위에서 따로 낸다(원인을 둘로 보이지 않게).
      for (const t of mine) {
        // 세션·작업자 실행기 Deployment는 값을 켠 클러스터에만 있고 root도 그때만 예외를 넣는다(platform/root/templates/olive.yaml).
        if (targetOff(t, get)) continue;
        if (entries.some((e) => exactSelector(e, t))) continue;
        if (chart === OLIVE_CHART) push(id(app), `대상 ${t.id}(Deployment ${t.namespace}/${t.deployment})의 /spec/replicas 예외가 없다`);
        else if (t.start === true) push(id(app), `대상 ${t.id}가 start: true인데 그 Deployment(${t.namespace}/${t.deployment})를 배포하는 ${appName}에 /spec/replicas 예외가 없다. selfHeal이 CLI가 켠 값을 0으로 되돌린다`);
      }
      const hasTargetEntry = entries.some((e) => mine.some((t) => applies(e, t)));
      const respect = (app.obj.spec?.syncPolicy?.syncOptions ?? []).includes("RespectIgnoreDifferences=true");
      if ((chart === OLIVE_CHART || hasTargetEntry) && !respect) {
        push(id(app), "syncOptions에 RespectIgnoreDifferences=true가 없다. 다른 이유의 sync가 Git 값 0으로 덮어 CLI가 켠 파드를 내린다");
      }
    }
  }
  return out;
}

// olive targets 단계. 규칙 검사에 더해 값 파일의 복구 스위치가 올리브 Application까지 전달됐는지 본다.
// 배선 검사는 저장소의 값 파일을 읽으므로 fixture·합성 사례가 쓰는 oliveChecks(allChecks)에는 넣지 않는다.
// frontDoorRoot: 입력과 상관없이 클러스터 이름마다 root를 렌더하는 느린 검사다. 진입점의 배선만 보는 자기 시험이 이것을 뺀다.
export function checkOliveTargets(input: OliveInput, frontDoorRoot: () => Violation[] = checkFrontDoorRoot): Violation[] {
  return [...oliveChecks(input), ...checkKeySwitchWiring(input.keySwitch, restoreOffClusters()), ...checkClusterEnable(input.deployed[REAL] ?? [], targetList(input.targets), clusterNames()), ...checkAccountRevision(input.deployed[REAL] ?? [], clusterNames()), ...checkOlivePki(input), ...checkTestValueFiles(), ...checkFrontDoorDefault(), ...frontDoorRoot(), ...checkStartSkips(targetList(input.targets), input.deployed), ...checkContainerLimits(input)];
}

// 파드별 CPU·메모리 한도(D-57). 실행 대상의 네임스페이스에서는 olive-limits가 한도 없는 파드를 거절하지만, 그 밖의 네임스페이스(출구 프록시, 중계)에는
// 그 ResourceQuota가 없어 빠져도 파드가 그대로 뜬다. 그래서 올리브 차트가 낸 모든 파드의 모든 컨테이너(init 포함)를 렌더에서 본다. 값의 크기는 보지 않는다.
// ci/*.yaml 렌더도 보므로 어느 클러스터도 켜지 않은 기능의 파드도 든다. 다른 차트의 파드는 보지 않는다.
// 0도 거절한다. 이 검사는 양수 한도를 요구하고, 요청량이 양수면 0 한도는 API 검증에서도 걸린다.
// oliveChecks(fixture가 도는 검사)에는 넣지 않는다. 다른 규칙을 깨려고 더한 fixture의 파드에는 한도가 없어 규칙마다 두 위반이 난다.
const CONTAINER_LIMITS_RULE = "olive-container-limits";
function checkContainerLimits(input: Pick<OliveInput, "charts" | "deployed">): Violation[] {
  const docs = expand([...Object.values(input.charts), ...Object.values(input.deployed)].flat()).filter((d) => sourceOf(d.origin).path === OLIVE_CHART && WORKLOAD_KINDS.has(d.obj.kind));
  const out: Violation[] = [];
  let seen = 0;
  for (const d of docs) {
    const spec = podSpec(d.obj) ?? {};
    for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
      seen++;
      const limits = c?.resources?.limits;
      const missing = [...(isPositiveQuantity(limits?.cpu) ? [] : ["cpu"]), ...(isPositiveQuantity(limits?.memory) ? [] : ["memory"])];
      if (missing.length > 0) out.push({ rule: CONTAINER_LIMITS_RULE, where: `${idInNs(d)} container ${c?.name}`, message: `limits.${missing.join("·limits.")}가 없거나 0이거나 읽을 수 없다(지금 ${show(limits)}). 올리브의 CPU·메모리는 파드별 한도로 강제한다(D-57)` });
    }
  }
  if (seen === 0) out.push({ rule: CONTAINER_LIMITS_RULE, where: OLIVE_CHART, message: "검사한 컨테이너가 0개다" });
  // 지금 root와 켠 root는 같은 출처로 같은 문서를 낸다. 한 번만 보인다.
  return [...new Map(out.map((v) => [fmt(v), v])).values()];
}

// CLI의 켜기(homelab olive start)가 이 클러스터에 없으면 건너뛰는 대상(cli/src/core/olive-targets.ts canBeOff)과 실제 클러스터 값의 대조.
// 제 스위치가 있는 대상(세션, 작성, 리뷰)과 지금 어느 클러스터가 끈 대상은 건너뛸 수 있어야 한다. 아니면 그 클러스터에서 비상 정지를 푼 뒤 켜기가
// 통째로 막힌다. 반대쪽(감독과 진단은 건너뛰지 않음)은 cli/test/core/olive-targets.test.ts가 본다: 모든 클러스터가 켰다는 것만으로는 늘 있어야 하는지 알 수 없다.
function checkStartSkips(targets: Target[], deployed: Record<string, Doc[]>): Violation[] {
  const values = clusterNames().map((c) => [c, clusterValues(c, deployed, REAL)] as const);
  return targets.filter((t) => t.declaredBy === OLIVE_CHART).flatMap((t) => {
    const off = values.filter(([, get]) => get !== undefined && targetOff(t, get)).map(([c]) => c);
    if (t.kind !== SESSION_KIND && switchOf(t) === undefined && off.length === 0) return [];
    if (canBeOff({ kind: t.kind, declaredBy: t.declaredBy, role: isString(t.role) ? t.role : undefined })) return [];
    return [{ rule: "olive-targets", where: `cli/src/core/olive-targets.ts canBeOff(${t.id})`, message: `클러스터 값으로 켜고 끄는 대상${off.length > 0 ? `(끈 클러스터: ${off.join(", ")})` : ""}인데 CLI의 켜기가 건너뛰지 않는다. 끈 클러스터에서 homelab olive start가 아무것도 켜지 못한다` }];
  });
}

// 자격 판(D-282). 감독 env OLIVE_ACCOUNT_REVISION은 클러스터마다 그 Infisical 환경의 토큰을 가리키므로 값은 클러스터 값
// (platform/root/values-<클러스터>.yaml cluster.olive.accountRevision)이고 root가 차트 supervisor.account.revision으로 넘긴다.
// 보는 것:
//   차트 기본값이 빈 값: 기본값이 있으면 값을 넘기지 않은 클러스터가 그 판(다른 클러스터 토큰의 이름)으로 뜬다. 꺼 둔 클러스터의 렌더에는
//     나타나지 않아 렌더 대조로는 못 잡는다.
//   꼴: 있으면 글이고 빈 값이거나 계약 v1 revision 꼴.
//   올리브를 켠 클러스터(cluster.olive.enabled true)는 판이 있다. 비면 차트 required로 렌더가 멈추지만, 그 멈춤을 풀어도 여기서 걸린다.
//   두 클러스터가 같은 판 이름을 쓰지 않는다: 같은 이름이면 서로 다른 토큰이 같은 자격 참조로 실린다(한 번 쓴 이름을 다시 쓰지 않는 규칙,
//     docs/runbooks-public/olive-prod.md 4절. 지난 이름의 재사용은 Git 이력이라 여기서 보지 않는다).
//   지금 root 렌더(REAL)의 olive Application이 받은 supervisor.account.revision이 그 클러스터 값과 같다(root가 넘기는지).
//   vm 밖의 클러스터는 FAKE_REVISION_PREFIX로 시작하는 판을 쓰지 않는다: 차트(templates/namespaces.yaml)가 그 이름을 가짜 자격으로 읽어
//     경보 OliveModelAuthFailed를 끈다.
const ACCOUNT_REVISION_RULE = "olive-account-revision";
const FAKE_REVISION_PREFIX = "vm-fake-";
export function checkAccountRevision(
  docs: Doc[],
  clusters: string[],
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValues: Record<string, unknown> = Object.fromEntries(clusters.map((c) => [c, readValues(`platform/root/values-${c}.yaml`)])),
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: ACCOUNT_REVISION_RULE, where, message });
  const chartDefault = getPath(chartValues, "supervisor.account.revision");
  if (chartDefault !== "") push(`${OLIVE_CHART}/values.yaml`, `supervisor.account.revision 기본값은 빈 값이다(지금 ${show(chartDefault)}). 판은 클러스터 값 cluster.olive.accountRevision이고, 기본값이 있으면 값을 넘기지 않은 클러스터가 그 판으로 뜬다`);
  const named = new Map<string, string[]>();
  for (const c of clusters) {
    const file = `platform/root/values-${c}.yaml`;
    const v = getPath(clusterValues[c], "cluster.olive.accountRevision");
    if (v !== undefined && !(isString(v) && (v === "" || POLICY_REVISION.test(v)))) push(file, `cluster.olive.accountRevision(${show(v)})이 계약 v1 revision 꼴의 글이 아니다`);
    const name = isString(v) && v !== "" ? v : undefined;
    if (getPath(clusterValues[c], "cluster.olive.enabled") === true && name === undefined) push(file, `올리브를 켠 클러스터 ${c}에 자격 판 cluster.olive.accountRevision이 없다(지금 ${show(v)}). 판 없이 뜬 감독은 새 실행을 시작하지 않는다`);
    if (c !== "vm" && name?.startsWith(FAKE_REVISION_PREFIX)) push(file, `${c}의 자격 판 ${JSON.stringify(name)}은 가짜 자격의 이름(${FAKE_REVISION_PREFIX})이다. 이 이름이면 경보 OliveModelAuthFailed가 울지 않는다`);
    // 더한 계정의 판(cluster.olive.extraAccounts)도 이름의 규칙이 같다. 꼴은 차트의 스키마가 본다. 한 클러스터 안에서는 별칭이 달라 같은 이름이 섞이지 않는다.
    const extra = asList(getPath(clusterValues[c], "cluster.olive.extraAccounts")).map((a: any) => a?.revision).filter(isString);
    for (const r of c === "vm" ? [] : extra) if (r.startsWith(FAKE_REVISION_PREFIX)) push(file, `${c}의 더한 계정의 판 ${JSON.stringify(r)}은 가짜 자격의 이름(${FAKE_REVISION_PREFIX})이다. 진짜 자격의 클러스터에 시험 클러스터의 값이 섞였다`);
    for (const r of new Set([...(name === undefined ? [] : [name]), ...extra])) named.set(r, [...(named.get(r) ?? []), c]);
    const apps = deployersOf(argoApps(expand(docs).filter((d) => deployedDoc(d) && sourceOf(d.origin).cluster === c)), c, OLIVE_CHART);
    for (const a of apps) {
      const src = effectiveSources(a.obj.spec).find((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART);
      const got = getPath(src?.helm?.valuesObject, "supervisor.account.revision");
      if (got !== name) push(`${REAL}[${c}]`, `olive Application이 받은 supervisor.account.revision(${show(got)})이 클러스터 값 cluster.olive.accountRevision(${show(name)})과 다르다(root가 넘기는지 본다)`);
    }
  }
  for (const [name, cs] of named) if (cs.length > 1) push(cs.map((c) => `platform/root/values-${c}.yaml`).join(", "), `클러스터 ${cs.join("·")}가 같은 자격 판 ${JSON.stringify(name)}을 쓴다. 판은 클러스터마다 그 토큰에만 쓰는 이름이다`);
  return out;
}

// 가짜 자격 표식. 경보 OliveModelAuthFailed는 이 표식이 세션 네임스페이스에 있는 클러스터에서 울지 않는다. 진짜 자격을 쓰는 클러스터에 붙으면
// 경보가 늘 조용하고, 가짜 자격 클러스터에서 빠지면 말을 걸 때마다 운다. 붙이는 조건은 차트(templates/namespaces.yaml)에 있어 FAKE_REVISION_PREFIX와
// 따로 바뀔 수 있으므로 글자가 아니라 렌더 결과를 본다: 배포 렌더의 세션 네임스페이스에 표식이 있는 것은 시험 클러스터의 olive 차트가
// FAKE_REVISION_PREFIX로 시작하는 판을 받았을 때뿐이다. 시험 클러스터가 진짜 자격의 판을 쓰는 동안은 표식이 없어야 맞다.
export const OLIVE_FAKE_MARK = "homelab.ukyi.app/olive-model-credential";
const FAKE_MARK_RULE = "olive-fake-mark";
function checkFakeMark(targets: Target[], deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const sessionNs = new Set(targets.filter((t) => t.kind === SESSION_KIND).map((t) => t.namespace));
  for (const [variant, docs] of Object.entries(deployed)) {
    for (const d of expand(docs)) {
      if (d.obj.kind !== "Namespace" || !sessionNs.has(d.obj.metadata?.name)) continue;
      const { cluster, path } = sourceOf(d.origin);
      if (cluster === undefined) continue;
      let want: string | undefined;
      if (path === OLIVE_CHART && OLIVE_TEST_CLUSTERS.includes(cluster)) {
        const get = clusterValues(cluster, deployed, variant);
        // 소유 Application이 없으면 판을 읽지 못한다. 그 누락은 olive-ignore-differences가 낸다.
        if (get === undefined) continue;
        if (String(get("supervisor.account.revision") ?? "").startsWith(FAKE_REVISION_PREFIX)) want = "fake";
      }
      const got = d.obj.metadata?.annotations?.[OLIVE_FAKE_MARK];
      if (got === want) continue;
      const why = want === undefined ? "이 클러스터의 자격은 가짜가 아니므로 표식이 없어야 한다. 있으면 경보 OliveModelAuthFailed가 울지 않는다" : `판이 ${FAKE_REVISION_PREFIX}로 시작하므로 ${want}여야 한다. 없으면 말을 걸 때마다 경보가 운다`;
      out.push({ rule: FAKE_MARK_RULE, where: `${variant} ${d.origin} Namespace/${d.obj.metadata?.name}`, message: `가짜 자격 표식 ${OLIVE_FAKE_MARK}가 ${show(got)}다. ${why}` });
    }
  }
  return out;
}

// 시험 클러스터의 판을 바꿔 차트를 다시 렌더한다. 표식은 가짜 자격의 판에만 붙고, 진짜 자격의 판으로 바꾼 PR을 checkFakeMark가 막지 않아야 한다.
// 값 파일의 지금 판이 어느 쪽이든 두 경우를 모두 본다.
function fakeMarkTests(base: OliveInput): string[] {
  const bad: string[] = [];
  for (const accountRevision of ["vm-fake-ci", "vm-real-ci"]) {
    const r = renderAll({ ...authorOffReal(), clusterOverlay: { vm: { cluster: { olive: { accountRevision } } } } });
    const got = [...r.violations, ...checkFakeMark(targetList(base.targets), { [REAL]: r.docs })];
    if (got.length > 0) bad.push(`vm의 판 ${accountRevision}: 위반이 없어야 한다: ${got.map(fmt).join("; ")}`);
  }
  return bad;
}

// checkAccountRevision의 사례. 값 파일 자리는 합성 값으로 직접 부르고(렌더 없음), 배선은 지금 root 렌더의 olive Application을 고쳐 본다.
// 값 → 렌더의 멈춤(차트 required, root cluster-check)은 helm으로 직접 본다. 기대는 계약(빈 기본값, 켠 클러스터의 판, 클러스터마다 다른 이름)에서 정한다.
function accountRevisionTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const clusters = clusterNames();
  const real = base.deployed[REAL] ?? [];
  const expectHits = (name: string, got: Violation[], want: string[]) => {
    if (got.length !== want.length || want.some((w, i) => got[i].rule !== ACCOUNT_REVISION_RULE || !got[i].message.includes(w))) bad.push(`${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  };
  if (!clusters.includes("prod") || !clusters.includes("vm")) return [`클러스터 prod·vm을 전제로 한 사례다(지금 ${clusters.join("·")})`];
  const files = (prod: Record<string, unknown>, vm: Record<string, unknown>) => ({ prod: { cluster: { olive: prod } }, vm: { cluster: { olive: vm } } });
  const ok = files({ enabled: false, accountRevision: "" }, { enabled: true, accountRevision: "vm-a" });
  const chart = { supervisor: { account: { revision: "" } } };
  expectHits("켠 vm에만 판", checkAccountRevision([], clusters, chart, ok), []);
  expectHits("두 클러스터가 다른 판", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "prod-a" }, { enabled: true, accountRevision: "vm-a" })), []);
  expectHits("두 클러스터가 같은 판", checkAccountRevision([], clusters, chart, files({ enabled: false, accountRevision: "vm-a" }, { enabled: true, accountRevision: "vm-a" })), ['클러스터 prod·vm가 같은 자격 판 "vm-a"을 쓴다']);
  expectHits("운영에 가짜 자격의 이름", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "vm-fake-9" }, { enabled: true, accountRevision: "vm-a" })), ['prod의 자격 판 "vm-fake-9"은 가짜 자격의 이름']);
  expectHits("vm에 가짜 자격의 이름", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "prod-a" }, { enabled: true, accountRevision: "vm-fake-9" })), []);
  const extra = (revision: string) => ({ extraAccounts: [{ name: "ci-second", revision }] });
  expectHits("더한 계정의 판이 두 클러스터에서 다름", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "prod-a", ...extra("prod-a") }, { enabled: true, accountRevision: "vm-a", ...extra("vm-fake-b") })), []);
  expectHits("더한 계정의 판이 두 클러스터에서 같음", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "prod-a", ...extra("same") }, { enabled: true, accountRevision: "vm-a", ...extra("same") })), ['클러스터 prod·vm가 같은 자격 판 "same"을 쓴다']);
  expectHits("더한 계정의 판이 운영에서 가짜 이름", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "prod-a", ...extra("vm-fake-9") }, { enabled: true, accountRevision: "vm-a" })), ['prod의 더한 계정의 판 "vm-fake-9"은 가짜 자격의 이름']);
  expectHits("켠 클러스터의 빈 판", checkAccountRevision([], clusters, chart, files({ enabled: false }, { enabled: true, accountRevision: "" })), ["올리브를 켠 클러스터 vm에 자격 판"]);
  expectHits("켠 클러스터에 판 칸 없음", checkAccountRevision([], clusters, chart, files({ enabled: false }, { enabled: true })), ["올리브를 켠 클러스터 vm에 자격 판"]);
  expectHits("운영을 켜며 판 없음", checkAccountRevision([], clusters, chart, files({ enabled: true, accountRevision: "" }, { enabled: true, accountRevision: "vm-a" })), ["올리브를 켠 클러스터 prod에 자격 판"]);
  expectHits("판이 수", checkAccountRevision([], clusters, chart, files({ enabled: false, accountRevision: 1.1 }, { enabled: true, accountRevision: "vm-a" })), ["cluster.olive.accountRevision(1.1)이 계약 v1 revision 꼴의 글이 아니다"]);
  expectHits("판 꼴", checkAccountRevision([], clusters, chart, files({ enabled: false, accountRevision: "a b" }, { enabled: true, accountRevision: "vm-a" })), ['cluster.olive.accountRevision("a b")이 계약 v1 revision 꼴의 글이 아니다']);
  expectHits("차트 기본값에 판", checkAccountRevision([], clusters, { supervisor: { account: { revision: "vm-a" } } }, ok), ["supervisor.account.revision 기본값은 빈 값이다"]);
  expectHits("차트 기본값 칸 없음", checkAccountRevision([], clusters, {}, ok), ["supervisor.account.revision 기본값은 빈 값이다"]);
  // 배선: 지금 root 렌더의 vm olive Application에서 판을 빼거나 클러스터 값과 다른 이름으로 바꾼다. 값 파일은 실제 파일 그대로다.
  // 다른 이름은 유효한 두 이름 중 지금 판과 다른 것을 고른다. 고정 이름 하나면 vm 값이 그 이름이 되는 날 바꾼 렌더가 지금과 같아져 정상 값을 거절하고,
  // 지금 판에 글을 붙이면 상한(64자) 가까운 판에서 꼴부터 틀려 이름 대조 없이 꼴만 보는 검사도 이 사례를 통과한다.
  const vmApp = (docs: Doc[]) => {
    const app = deployersOf(argoApps(docs.filter((d) => sourceOf(d.origin).cluster === "vm")), "vm", OLIVE_CHART)[0];
    return app ? effectiveSources(app.obj.spec).find((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART) : undefined;
  };
  expectHits("지금 root 렌더와 값 파일", checkAccountRevision(real, clusters), []);
  const revPath = "helm.valuesObject.supervisor.account.revision";
  for (const [name, change] of [
    ["root가 판을 넘기지 않은 렌더", (s: any) => unsetPath(s, revPath)],
    ["root가 다른 판을 넘긴 렌더", (s: any) => setPath(s, revPath, getPath(s, revPath) === "other-rev" ? "other-rev-2" : "other-rev")],
  ] as const) {
    const docs = structuredClone(expand(real));
    const s = vmApp(docs);
    if (!s) {
      bad.push(`${name}: 지금 root 렌더에서 vm의 olive Application을 찾지 못했다`);
      continue;
    }
    change(s);
    expectHits(name, checkAccountRevision(docs, clusters), [`supervisor.account.revision(${show(getPath(s, revPath))})이 클러스터 값`]);
  }
  // root 렌더: 수로 읽히는 판은 cluster-check가 멈춘다.
  const dir = tempDir("olive-account-revision");
  const vfile = join(dir, "number.json");
  writeFileSync(vfile, JSON.stringify({ cluster: { olive: { accountRevision: 1.1 } } }));
  const num = helmTemplate("root-prod", "platform/root", "argocd", ["platform/root/values-prod.yaml", vfile]);
  if (num.ok || !num.out.includes("cluster.olive.accountRevision은 글이다")) bad.push(`수인 cluster.olive.accountRevision을 root 렌더가 막지 않았다: ${num.ok ? "렌더됨" : num.out.trim().slice(0, 300)}`);
  // 전체 렌더: 켠 vm의 판을 비우면 root는 넘기지 않고 olive 차트 렌더가 required로 멈춘다.
  const empty = renderAll({ ...authorOffReal(), clusterOverlay: { vm: { cluster: { olive: { accountRevision: "" } } } } });
  if (!empty.violations.some((v) => v.message.includes("supervisor.account.revision is required"))) bad.push(`켠 vm의 판을 비운 렌더가 차트 required로 멈추지 않았다: ${empty.violations.map(fmt).join("; ").slice(0, 300) || "위반 없음"}`);
  return bad;
}

// 감독에 계정을 더 붙인 렌더(supervisor.extraAccounts)와 틀린 조합의 멈춤. 별칭과 판은 가짜다. 등록 설정은 다른 저장소의 파서가 읽으므로 기대값을 글자로
// 적는다: 꼴은 ukyi-app/olive src/supervisor/accounts/registry.ts이고 어긋나면 감독이 91로 끝난다.
function extraAccountTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const dir = tempDir("olive-extra-accounts");
  const chart = (name: string, overlay: unknown) => {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    return helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/reader.yaml`, f]);
  };
  const row = (name: string, enabled = true) => ({ enabled, methods: ["subscription"], name });
  const supervisorOf = (docs: any[]) => docs.find((d) => d?.kind === "Deployment" && d.metadata?.namespace === "olive-control" && d.metadata?.name === "supervisor");
  const accountEnv = (docs: any[]) => Object.fromEntries((supervisorOf(docs)?.spec.template.spec.containers[0].env ?? []).filter((e: any) => e.name.startsWith("OLIVE_ACCOUNT_")).map((e: any) => [e.name, e.value]));
  const registryOf = (docs: any[]) => docs.find((d) => d?.kind === "ConfigMap" && d.metadata?.namespace === "olive-control" && d.metadata?.name === SUP_ACCOUNT_REGISTRY)?.data;

  // 중계의 계정을 등록에 더하고 격리 읽기의 차례에 그 계정만 적은 모양. 별칭 registry는 등록 설정의 볼륨 이름과 겹치기 쉬운 이름이다.
  const extraAccounts = [{ name: "ci-reader-account", revision: "reader-1" }, { name: "registry", revision: "1.10", enabled: false }];
  const accountOrders = { orchestrator: ["ci-account", "registry"], diagnosis: ["ci-reader-account", "ci-account"], isolated_reader: ["ci-reader-account"] };
  const supervisor = { extraAccounts, accountOrders };
  const on = chart("on", { supervisor });
  if (!on.ok) return [`계정을 더 붙인 차트 렌더가 멈췄다: ${on.out.trim().slice(0, 400)}`];
  const docs = parseAll(on.out);
  const wantEnv = { OLIVE_ACCOUNT_NAME: "ci-account", OLIVE_ACCOUNT_REVISION: "ci-account-rev", OLIVE_ACCOUNT_REVISIONS: '{"ci-reader-account":"reader-1","registry":"1.10"}', OLIVE_ACCOUNT_REGISTRY_FILE: "/run/olive/account-registry/accounts.json" };
  if (!same(accountEnv(docs), wantEnv)) bad.push(`감독의 계정 env가 ${show(accountEnv(docs))}다(기대 ${show(wantEnv)})`);
  const text = registryOf(docs)?.["accounts.json"];
  const wantRegistry = {
    schema: "olive-account-registry/v1",
    creditsEnabled: false,
    accounts: [row("ci-account"), row("ci-reader-account"), row("registry", false)],
    orders: { orchestrator: { subscriptions: ["ci-account", "registry"] }, diagnosis: { credits: [], subscriptions: ["ci-reader-account", "ci-account"] }, isolated_reader: { subscriptions: ["ci-reader-account"] } },
  };
  if (!same(Object.keys(registryOf(docs) ?? {}), ["accounts.json"]) || !isString(text) || !same(JSON.parse(text), wantRegistry)) bad.push(`등록 설정이 ${show(registryOf(docs))}다(기대 accounts.json 하나, ${show(wantRegistry)})`);
  const recordOnly = chart("record-only", { supervisor: { accountRecord: true } });
  const recorded = recordOnly.ok ? parseAll(recordOnly.out) : [];
  if (accountEnv(recorded).OLIVE_ACCOUNT_RECORD !== "on" || registryOf(recorded) !== undefined) bad.push(`계정을 더하지 않고 적기만 켠 렌더: env ${show(accountEnv(recorded))}, 등록 설정 ${show(registryOf(recorded))}(기대 OLIVE_ACCOUNT_RECORD "on"과 등록 설정 없음)`);

  // 계정 바꾸기를 켜면 감독의 env 한 줄만 는다. 진단의 차례는 꺼진 계정 뒤에 고정 계정이 아닌 켜진 계정이 오는 모양이다: 켜진 것이 하나면 받는다.
  const recording = { extraAccounts, accountOrders: { ...accountOrders, diagnosis: ["registry", "ci-reader-account"] }, accountRecord: true };
  const [kept, switched] = [false, true].map((accountSwitching) => chart(`switching-${accountSwitching}`, { supervisor: { ...recording, accountSwitching } }));
  if (!kept.ok || !switched.ok) bad.push(`계정 바꾸기를 끄고 켠 렌더가 멈췄다: ${[kept, switched].filter((r) => !r.ok).map((r) => r.out.trim().slice(0, 400)).join("; ")}`);
  else {
    const [before, after] = [parseAll(kept.out), parseAll(switched.out)];
    const env = supervisorOf(after).spec.template.spec.containers[0].env;
    const added = env.filter((e: any) => e.name === "OLIVE_ACCOUNT_SWITCHING");
    supervisorOf(after).spec.template.spec.containers[0].env = env.filter((e: any) => e.name !== "OLIVE_ACCOUNT_SWITCHING");
    if (!same(added, [{ name: "OLIVE_ACCOUNT_SWITCHING", value: "on" }]) || !same(after, before)) bad.push(`계정 바꾸기를 켠 렌더가 끈 렌더에 OLIVE_ACCOUNT_SWITCHING "on" 한 줄을 더한 것과 다르다: 그 env ${show(added)}`);
  }

  const second = { name: "ci-second", revision: "second-1" };
  const orders = { orchestrator: ["ci-account"], diagnosis: ["ci-account"] };
  // 계정 바꾸기를 켰을 때만 막는 차례. 끈 채로는 선다.
  const bodyFirst = { extraAccounts: [second], accountOrders: { ...orders, orchestrator: ["ci-second", "ci-account"] }, accountRecord: true };
  const diagnosisOff = { extraAccounts: [{ ...second, enabled: false }], accountOrders: { ...orders, diagnosis: ["ci-second"] }, accountRecord: true };
  const readerIdle = { extraAccounts: [{ ...extraAccounts[0], enabled: false }], accountOrders: { ...orders, isolated_reader: ["ci-reader-account"] }, accountRecord: true };
  for (const [name, over] of Object.entries({ bodyFirst, diagnosisOff, readerIdle })) {
    const r = chart(`unswitched-${name}`, { supervisor: over });
    if (!r.ok) bad.push(`${name}: 계정 바꾸기를 끈 차트 렌더가 멈췄다: ${r.out.trim().slice(0, 400)}`);
  }
  for (const [name, over, match] of [
    ["fixed-again", { extraAccounts: [{ name: "ci-account", revision: "r", enabled: false }], accountOrders: orders }, "supervisor.extraAccounts lists ci-account twice or repeats supervisor.account.name"],
    ["twice", { extraAccounts: [second, { ...second, revision: "second-2" }], accountOrders: orders }, "supervisor.extraAccounts lists ci-second twice or repeats supervisor.account.name"],
    ["alias-shape", { extraAccounts: [{ ...second, name: "Second_1" }], accountOrders: orders }, "/supervisor/extraAccounts/0/name"],
    ["alias-tail", { extraAccounts: [{ ...second, name: "second-" }], accountOrders: orders }, "/supervisor/extraAccounts/0/name"],
    ["revision-shape", { extraAccounts: [{ ...second, revision: "a b" }], accountOrders: orders }, "/supervisor/extraAccounts/0/revision"],
    ["revision-empty", { extraAccounts: [{ ...second, revision: "" }], accountOrders: orders }, "/supervisor/extraAccounts/0/revision"],
    ["revision-number", { extraAccounts: [{ ...second, revision: 1.1 }], accountOrders: orders }, "/supervisor/extraAccounts/0/revision"],
    ["no-revision", { extraAccounts: [{ name: "ci-second" }], accountOrders: orders }, "missing property 'revision'"],
    ["too-many", { extraAccounts: Array.from({ length: 8 }, (_, i) => ({ name: `ci-${i}`, revision: "r" })), accountOrders: orders }, "/supervisor/extraAccounts"],
    ["order-unknown", { extraAccounts: [second], accountOrders: { ...orders, diagnosis: ["ci-other"] } }, "supervisor.accountOrders.diagnosis names ci-other"],
    ["order-twice", { extraAccounts: [second], accountOrders: { ...orders, diagnosis: ["ci-second", "ci-second"] } }, "/supervisor/accountOrders/diagnosis"],
    ["order-role", { extraAccounts: [second], accountOrders: { ...orders, code_author: ["ci-second"] } }, "'code_author'"],
    ["no-body-order", { extraAccounts: [second], accountOrders: { diagnosis: ["ci-account"] } }, "supervisor.accountOrders.orchestrator must include supervisor.account.name (ci-account)"],
    ["body-order-without-fixed", { extraAccounts: [second], accountOrders: { ...orders, orchestrator: ["ci-second"] } }, "supervisor.accountOrders.orchestrator must include supervisor.account.name (ci-account)"],
    ["no-diagnosis-order", { extraAccounts: [second], accountOrders: { orchestrator: ["ci-account"] } }, "supervisor.accountOrders.diagnosis is required"],
    ["orders-alone", { accountOrders: orders }, "is set but supervisor.extraAccounts is empty"],
    ["reader-not-relay", { extraAccounts: [second], accountOrders: { ...orders, isolated_reader: ["ci-second"] } }, 'supervisor.accountOrders.isolated_reader is ["ci-second"] but the model relay of the reader holds reader.relay.account "ci-reader-account"'],
    ["reader-more", { extraAccounts, accountOrders: { ...orders, isolated_reader: ["ci-reader-account", "ci-account"] } }, "supervisor.accountOrders.isolated_reader is"],
    ["switching-no-record", { extraAccounts: [second], accountOrders: orders, accountSwitching: true }, "supervisor.accountSwitching needs supervisor.accountRecord"],
    ["switching-alone", { accountRecord: true, accountSwitching: true }, "supervisor.accountSwitching needs supervisor.extraAccounts"],
    ["switching-body-first", { ...bodyFirst, accountSwitching: true }, 'supervisor.accountSwitching needs supervisor.account.name (ci-account) first in supervisor.accountOrders.orchestrator (now ["ci-second","ci-account"])'],
    ["switching-no-diagnosis", { ...diagnosisOff, accountSwitching: true }, 'supervisor.accountSwitching needs an enabled account in supervisor.accountOrders.diagnosis (now ["ci-second"]'],
    ["switching-no-reader", { ...readerIdle, accountSwitching: true }, 'supervisor.accountSwitching needs an enabled account in supervisor.accountOrders.isolated_reader while reader.assign (cluster.olive.readerAssign) is on (now ["ci-reader-account"]'],
  ] as [string, Record<string, unknown>, string][]) {
    const r = chart(name, { supervisor: over });
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  // 진단을 꺼도 감독은 진단의 차례를 본다. 읽기는 진단에 기대므로 함께 끈다.
  const noDiagnosis = { diagnosis: { enabled: false }, reader: { enabled: false, assign: false } };
  const [idle, refused] = [false, true].map((accountSwitching) => chart(`no-diagnosis-${accountSwitching}`, { ...noDiagnosis, supervisor: { ...diagnosisOff, accountSwitching } }));
  if (!idle.ok) bad.push(`진단과 계정 바꾸기를 끈 차트 렌더가 멈췄다: ${idle.out.trim().slice(0, 400)}`);
  if (refused.ok || !refused.out.includes("supervisor.accountSwitching needs an enabled account in supervisor.accountOrders.diagnosis")) bad.push(`진단을 끄고 계정 바꾸기를 켠 차트 렌더가 진단의 차례로 멈추지 않았다: ${refused.ok ? "렌더됨" : refused.out.trim().slice(0, 400)}`);
  // 계정 상태 줄에서 hidden으로 합쳐지는 별칭(values.schema.json의 maskedAlias). 길이는 앞머리 뒤의 글자 수이고, 하나 짧으면 받는다.
  // 앞머리의 목록은 ukyi-app/olive src/secret-scan/scan.ts의 PREFIXED에서 별칭의 글자로 적을 수 있는 것이다.
  const prefixes: [string, number][] = [["glpat-", 16], ["sk-", 16], ...[..."abeoprs"].map((k): [string, number] => [`xox${k}-`, 8]), ["xapp-", 8], ["tskey-", 8]];
  const masked = ["hidden", "task-diagnosis-north01", ...prefixes.flatMap(([head, n]) => [head + "a".repeat(n), `x${head}${"0".repeat(n)}`])];
  const rejects = (name: string, over: unknown, at: string) => {
    const r = chart(name, over);
    if (r.ok || !r.out.includes(`at '${at}': 'not' failed`)) bad.push(`${name}: 상태 줄에서 가려지는 별칭을 ${at}가 거절하지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  };
  for (const name of masked) rejects(`masked-${name}`, { supervisor: { extraAccounts: [{ ...second, name }], accountOrders: orders } }, "/supervisor/extraAccounts/0/name");
  rejects("masked-fixed", { supervisor: { account: { name: "hidden" } } }, "/supervisor/account/name");
  rejects("masked-order", { supervisor: { extraAccounts: [second], accountOrders: { ...orders, diagnosis: ["hidden"] } } }, "/supervisor/accountOrders/diagnosis/0");
  for (const role of ["author", "reviewer", "reader"]) rejects(`masked-relay-${role}`, { [role]: { relay: { account: "hidden" } } }, `/${role}/relay/account`);
  const plain = ["hidden-2", "unhidden", "xoxc-aaaaaaaa", "desk-north", ...prefixes.map(([head, n]) => head + "a".repeat(n - 1))];
  for (let i = 0; i < plain.length; i += 7) {
    const names = plain.slice(i, i + 7);
    const r = chart(`plain-${i}`, { supervisor: { extraAccounts: names.map((name) => ({ ...second, name })), accountOrders: orders } });
    if (!r.ok) bad.push(`가려지지 않는 별칭 ${names.join(", ")}을 차트가 거절했다: ${r.out.trim().slice(0, 400)}`);
  }
  const readerOff = chart("reader-off", { supervisor, reader: { enabled: false, assign: false } });
  if (readerOff.ok || !readerOff.out.includes("(reader.enabled false)")) bad.push(`읽기를 끄고 격리 읽기의 차례를 남긴 렌더가 멈추지 않았다: ${readerOff.ok ? "렌더됨" : readerOff.out.trim().slice(0, 400)}`);

  // root 배선과 감독 표. 표(checkSupervisorEnv)는 Application이 받은 값에서 기대를 얻으므로, root가 값을 버리는 것은 아래 글자 대조가 잡는다.
  for (const c of clusterNames()) {
    if (getPath(loadValues(readText(`platform/root/values-${c}.yaml`)), "cluster.olive.enabled") !== true) continue;
    const olive = { extraAccounts: [second], accountOrders: { orchestrator: ["claude-olive", "ci-second"], diagnosis: ["claude-olive", "ci-second"] }, accountRecord: true, accountSwitching: true };
    const label = `${c}에 계정을 더 붙인 root 렌더`;
    const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster: { olive, restore: { externalSecrets: true } } } } });
    const keySwitch = renderedKeySwitch(r.docs);
    const got = r.violations.length > 0 ? r.violations : [...oliveChecks({ ...base, deployed: { [REAL]: r.docs, [FORCED]: r.docs }, keySwitch }).filter((v) => !isClusterValuePair(v)), ...checkSandbox(r.docs)];
    if (got.length > 0) {
      bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
      continue;
    }
    const own = (d: Doc) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART;
    const objs = r.docs.filter(own).map((d) => d.obj);
    const env = accountEnv(objs);
    if (env.OLIVE_ACCOUNT_REVISIONS !== '{"ci-second":"second-1"}' || env.OLIVE_ACCOUNT_RECORD !== "on" || env.OLIVE_ACCOUNT_SWITCHING !== "on") bad.push(`${label}: 감독의 계정 env가 ${show(env)}다`);
    const accounts = JSON.parse(registryOf(objs)?.["accounts.json"] ?? "{}").accounts;
    if (!same(accounts, [row("claude-olive"), row("ci-second")])) bad.push(`${label}: 등록의 계정이 ${show(accounts)}다`);

    const pick = (ds: Doc[], kind: string, ns: string, name: string) => ds.find((d) => own(d) && d.obj.kind === kind && nsOf(d) === ns && d.obj.metadata?.name === name)!;
    const sup = (ds: Doc[]) => pick(ds, "Deployment", "olive-control", "supervisor").obj.spec.template;
    const secret = { name: "leak", secret: { secretName: "olive-account-ci-second", defaultMode: SUP_SECRET_MODE } };
    for (const [name, change, match] of [
      ["실행기 파드에 계정 Secret", (ds) => ds.find((d) => own(d) && d.obj.kind === "Deployment" && nsOf(d) !== "olive-control")!.obj.spec.template.spec.volumes.push(secret), "감독이 아닌 파드가 계정의 Secret"],
      ["감독의 init에 계정 마운트", (ds) => sup(ds).spec.initContainers[0].volumeMounts.push({ name: "account-ci-second", mountPath: "/leak", readOnly: true }), "init 마운트가 표와 다르다"],
      ["다른 ns의 ExternalSecret이 계정 원본을 읽음", (ds) => {
        const es = structuredClone(pick(ds, "ExternalSecret", "olive-control", "olive-account-ci-second"));
        es.obj.metadata.namespace = "olive-session";
        ds.push(es);
      }, "밖의 ExternalSecret이 계정별 원본(/bot-accounts/)을 절대 키로 읽는다"],
      ["더한 계정의 ExternalSecret 없음", (ds) => ds.splice(ds.indexOf(pick(ds, "ExternalSecret", "olive-control", "olive-account-ci-second")), 1), '빠짐 ["olive-account-ci-second"]'],
      ["더한 계정의 볼륨 없음", (ds) => { sup(ds).spec.volumes = sup(ds).spec.volumes.filter((v: any) => v.name !== "account-ci-second"); }, '빠짐 ["account-ci-second"]'],
      ["더한 계정의 판이 다름", (ds) => { sup(ds).spec.containers[0].env.find((e: any) => e.name === "OLIVE_ACCOUNT_REVISIONS").value = '{"ci-second":"second-2"}'; }, "env OLIVE_ACCOUNT_REVISIONS("],
      ["계정 바꾸기 env 없음", (ds) => { const c = sup(ds).spec.containers[0]; c.env = c.env.filter((e: any) => e.name !== "OLIVE_ACCOUNT_SWITCHING"); }, '빠짐 ["OLIVE_ACCOUNT_SWITCHING"], 표 밖 []'],
      ["등록 설정의 지문 없음", (ds) => { delete sup(ds).metadata.annotations; }, "등록이 바뀌어도 감독이 다시 뜨지 않는다"],
      ["등록 설정 없음", (ds) => ds.splice(ds.indexOf(pick(ds, "ConfigMap", "olive-control", SUP_ACCOUNT_REGISTRY)), 1), "계정 등록 설정 ConfigMap olive-account-registry가 0개다"],
    ] as [string, (ds: Doc[]) => unknown, string][]) {
      const ds = structuredClone(r.docs);
      change(ds);
      const hits = checkSupervisorEnv(targets, {}, { [FORCED]: ds }, keySwitch);
      if (hits.length !== 1 || !hits[0].message.includes(match)) bad.push(`${label}, ${name}: "${match}" 하나로 거절하지 않았다: ${hits.map(fmt).join("; ") || "통과"}`);
    }
    for (const k of ["accountRecord", "accountSwitching"]) {
      const f = join(dir, `root-${c}-${k}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: { [k]: "false" } } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !v.out.includes(`cluster.olive.${k}는 true 또는 false다`)) bad.push(`${c}: 문자열 "false"인 cluster.olive.${k}를 root 렌더가 막지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
  }
  return bad;
}

// 값 파일(platform/root/values-<클러스터>.yaml)에서 cluster.restore.externalSecrets를 bool false로 끈 클러스터(복구 PR).
function restoreOffClusters(): string[] {
  return gitFiles("platform/root/values-*.yaml")
    .filter((f) => clusterRestore(f).externalSecretsOff)
    .map((f) => f.replace(/^platform\/root\/values-/, "").replace(/\.yaml$/, ""));
}
// 끈 클러스터는 켠 렌더(FORCED)의 olive Application이 받은 스위치도 끔이어야 한다. root가 값을 넘기지 않으면 차트 기본값(켬)으로
// 렌더되어 실행기 store·ES가 생기는데, 키 검사는 그 켬을 그대로 믿어 통과시킨다. 값이 읽히지 않은 경우(Application 없음)도 막는다.
function checkKeySwitchWiring(keySwitch: Record<string, boolean>, offClusters: string[]): Violation[] {
  return offClusters
    .filter((c) => keySwitch[c] !== false)
    .map((c) => ({
      rule: "olive-executor-key",
      where: `${FORCED}[${c}]`,
      message: `값 파일(platform/root/values-${c}.yaml)이 복구 스위치(cluster.restore.externalSecrets)를 껐는데 olive Application이 받은 externalSecrets.enabled가 ${keySwitch[c] === undefined ? "읽히지 않았다" : "켬이다"}(root가 값을 넘기는지 본다)`,
    }));
}

// 클러스터마다 올리브와 내부 인증서가 켜졌는지(D-116). 지금 root 렌더(REAL)가 이 표와 정확히 같아야 한다.
// 값 파일(platform/root/values-<클러스터>.yaml cluster.olive)이 아니라 이 표가 기준인 이유: 켜짐을 바꾸는 PR이 값 파일 한 줄만 고쳐도
// Argo CD는 그 렌더를 곧 적용한다. 표도 함께 고쳐야 CI가 통과하므로 어느 클러스터가 켜지는지가 검토에 드러난다.
// 줄을 true로 바꾸는 것은 그 클러스터의 켜기 PR이다(관리자 승인). 운영 줄은 운영 켜기 결정 뒤에만 바꾼다.
// 보는 것(클러스터마다, 목록 문서는 펴서):
//   올리브: platform/olive를 source로 하는 Application, 그 출처의 문서, 올리브 대상 네임스페이스(targets.yaml에서 declaredBy가
//     platform/olive인 줄)의 문서와 그 Namespace. 꺼짐이면 모두 0개, 켬이면 Application이 꼭 하나다. 출처를 묻지 않는 이유: 다른 차트가
//     그 네임스페이스에 낸 문서도 꺼 둔 클러스터에 올리브 자리를 만든다.
//   인증서: cert-manager.io 문서 가운데 올리브 pki 라벨(part-of olive, component pki)이 있거나 이름이 olive-로 시작하는 것. 꺼짐이면 0개,
//     켬이면 하나 이상. 신뢰 묶음 ConfigMap은 발급이 아니라 클러스터 값 trustBundlePem을 따르므로 세지 않는다.
// 값 파일의 cluster.olive.enabled·pki.enabled도 표와 같아야 한다. 공용 스위치(components.olive.enabled)가 꺼진 동안에는 값 파일만 켜도
// 렌더가 그대로라, 나중에 공용 스위치를 켜는 PR이 표에 없는 클러스터까지 켠다.
// 차트 기본값 pki.enabled도 false여야 한다. root는 클러스터 값이 true일 때만 넘기므로(platform/root/templates/olive.yaml) 기본값이 true면
// 클러스터 값이 false인 곳에서도 켜진다. 꺼 둔 클러스터의 렌더에는 그 차이가 나타나지 않아 렌더 대조만으로는 못 잡는다.
export const OLIVE_CLUSTER_STATE: Record<string, { olive: boolean; pki: boolean }> = {
  prod: { olive: true, pki: true },
  vm: { olive: true, pki: true },
};
const OLIVE_CLUSTER_RULE = "olive-cluster-enable";
const OLIVE_CLUSTER_TABLE = "tools/ci/olive.ts OLIVE_CLUSTER_STATE";
const isOlivePki = (d: Doc) => {
  const labels = d.obj.metadata?.labels ?? {};
  return String(d.obj.apiVersion ?? "").startsWith("cert-manager.io/") && ((labels["app.kubernetes.io/part-of"] === "olive" && labels["app.kubernetes.io/component"] === "pki") || String(d.obj.metadata?.name ?? "").startsWith("olive-"));
};
export function checkClusterEnable(
  docs: Doc[],
  targets: Target[],
  clusters: string[],
  state: Record<string, { olive: boolean; pki: boolean }> = OLIVE_CLUSTER_STATE,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValues: Record<string, unknown> = Object.fromEntries(clusters.map((c) => [c, readValues(`platform/root/values-${c}.yaml`)])),
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: OLIVE_CLUSTER_RULE, where, message });
  for (const c of clusters) if (!(c in state)) push(OLIVE_CLUSTER_TABLE, `클러스터 ${c}의 줄이 없다(platform/root/values-${c}.yaml이 있다). 켜짐을 정해 적는다`);
  for (const c of Object.keys(state)) if (!clusters.includes(c)) push(OLIVE_CLUSTER_TABLE, `값 파일이 없는 클러스터 ${c}의 줄이 있다`);
  for (const [c, s] of Object.entries(state)) if (s.pki && !s.olive) push(OLIVE_CLUSTER_TABLE, `${c}: pki만 켬이다. 인증서는 올리브를 켠 클러스터에만 생긴다`);
  const chartPki = getPath(chartValues, "pki.enabled");
  if (chartPki !== false) push(`${OLIVE_CHART}/values.yaml`, `pki.enabled 기본값은 false다(지금 ${show(chartPki)}). root는 클러스터 값이 true일 때만 넘겨, 기본값이 true면 꺼 둔 클러스터에도 발급 기관이 생긴다`);
  const oliveNs = new Set(targets.filter((t) => t.declaredBy === OLIVE_CHART).map((t) => t.namespace));
  const all = expand(docs).filter(deployedDoc);
  const label = (d: Doc) => `${d.obj.kind}/${nsOf(d) ? `${nsOf(d)}/` : ""}${d.obj.metadata?.name}(${d.origin})`;
  const list = (ds: Doc[]) => ds.slice(0, 5).map(label).join(", ") + (ds.length > 5 ? ` 외 ${ds.length - 5}개` : "");
  for (const c of clusters) {
    const s = state[c];
    if (!s) continue;
    const mine = all.filter((d) => sourceOf(d.origin).cluster === c);
    const apps = deployersOf(argoApps(mine), c, OLIVE_CHART);
    const placed = mine.filter((d) => sourceOf(d.origin).path === OLIVE_CHART || oliveNs.has(nsOf(d) ?? "") || (d.obj.kind === "Namespace" && oliveNs.has(d.obj.metadata?.name)));
    const pki = mine.filter(isOlivePki);
    for (const [path, want] of [["cluster.olive.enabled", s.olive], ["cluster.olive.pki.enabled", s.pki]] as const) {
      const v = getPath(clusterValues[c], path);
      if (v !== want) push(`platform/root/values-${c}.yaml`, `${path}(지금 ${show(v)})가 표(${want})와 다르다. 켜짐을 바꾸는 PR은 값 파일과 ${OLIVE_CLUSTER_TABLE}를 함께 고친다`);
    }
    const where = `${REAL}[${c}]`;
    if (!s.olive && apps.length + placed.length > 0) push(where, `올리브가 꺼짐인데 root 렌더에 있다: ${list([...apps, ...placed])} (${OLIVE_CLUSTER_TABLE})`);
    if (s.olive && apps.length !== 1) push(where, `올리브가 켬인데 platform/olive를 배포하는 Application이 ${apps.length}개다(하나여야 한다, ${OLIVE_CLUSTER_TABLE})`);
    if (!s.pki && pki.length > 0) push(where, `인증서(pki)가 꺼짐인데 root 렌더에 발급 리소스가 있다: ${list(pki)} (${OLIVE_CLUSTER_TABLE})`);
    if (s.pki && pki.length === 0) push(where, `인증서(pki)가 켬인데 root 렌더에 발급 리소스가 없다(${OLIVE_CLUSTER_TABLE})`);
  }
  return out;
}

// checkClusterEnable의 음성 사례. 값 파일을 읽는 배선 검사라 fixture(대조군 셋) 대신 지금 root 렌더에 문서를 더해 직접 부른다.
function clusterEnableTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const clusters = clusterNames();
  const real = base.deployed[REAL] ?? [];
  const off = { pki: { enabled: false } };
  // 값 파일 자리는 표와 같은 합성 값이다. 실제 값 파일의 어긋남은 olive targets 단계의 실제 검사가 한 번만 낸다.
  const filesOf = (state: Record<string, { olive: boolean; pki: boolean }>): Record<string, unknown> =>
    Object.fromEntries(clusters.map((c) => [c, { cluster: { olive: { enabled: state[c]?.olive, pki: { enabled: state[c]?.pki } } } }]));
  const files = filesOf(OLIVE_CLUSTER_STATE);
  const expectHits = (name: string, got: Violation[], want: string[]) => {
    if (got.length !== want.length || want.some((w, i) => !got[i].message.includes(w))) bad.push(`${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  };
  expectHits("지금 root 렌더와 지금 표", checkClusterEnable(real, targets, clusters, OLIVE_CLUSTER_STATE, off, files), []);
  const oliveNs = new Set(targets.filter((t) => t.declaredBy === OLIVE_CHART).map((t) => t.namespace));
  const oliveOf = (c: string) => (d: Doc) =>
    sourceOf(d.origin).cluster === c &&
    (sourceOf(d.origin).path === OLIVE_CHART || deployersOf(argoApps([d]), c, OLIVE_CHART).length > 0 || oliveNs.has(nsOf(d) ?? "") || (d.obj.kind === "Namespace" && oliveNs.has(d.obj.metadata?.name)) || isOlivePki(d));
  // 아래 운영 사례는 꺼 둔 클러스터에 올리브가 새는 것을 본다. 운영을 켠 값 파일에서도 같은 것을 보도록 표·값 파일·렌더를 운영 끔으로 직접 만든다.
  const prodOff = { ...OLIVE_CLUSTER_STATE, prod: { olive: false, pki: false } };
  const prodOffFiles = filesOf(prodOff);
  const realNoProd = real.filter((d) => !oliveOf("prod")(d));
  const runProdOff = (docs: Doc[], values = prodOffFiles) => checkClusterEnable(docs, targets, clusters, prodOff, off, values);
  expectHits("운영을 끈 렌더와 표", runProdOff(realNoProd), []);
  // 켠 root 렌더의 운영 pki는 값 파일을 따른다. 켠 값이면 발급 리소스가 정상으로 나오므로 빼고, 그 위반은 아래 발급 기관 사례가 본다.
  // 끈 값이면 그대로 넘긴다. 올리브만 켜도 발급은 꺼져 있어야 하고, 새어 나온 발급 리소스는 아래에서 기대 밖 위반으로 드러난다.
  const prodOlive = (base.deployed[FORCED] ?? []).filter((d) => sourceOf(d.origin).cluster === "prod" && (!OLIVE_CLUSTER_STATE.prod.pki || !isOlivePki(d)) && (sourceOf(d.origin).path === OLIVE_CHART || deployersOf(argoApps([d]), "prod", OLIVE_CHART).length > 0));
  if (deployersOf(argoApps(prodOlive), "prod", OLIVE_CHART).length !== 1 || prodOlive.length < 2) bad.push(`켠 root 렌더에서 운영의 olive Application과 그 문서를 찾지 못했다(${prodOlive.length}개)`);
  expectHits("운영에 올리브를 켠 렌더", runProdOff([...realNoProd, ...prodOlive]), ["올리브가 꺼짐인데 root 렌더에 있다: Application/argocd/olive"]);
  const ns: Doc = { origin: "adguard[prod]:platform/adguard", obj: { apiVersion: "v1", kind: "Namespace", metadata: { name: "olive-control" } } };
  expectHits("다른 출처가 운영에 올리브 네임스페이스를 낸 렌더", runProdOff([...realNoProd, ns]), ["올리브가 꺼짐인데 root 렌더에 있다: Namespace/olive-control"]);
  const issuer: Doc = {
    origin: "cert-manager[prod]:platform/cert-manager",
    obj: { apiVersion: "cert-manager.io/v1", kind: "ClusterIssuer", metadata: { name: "ci-issuer", labels: { "app.kubernetes.io/part-of": "olive", "app.kubernetes.io/component": "pki" } } },
  };
  expectHits("운영에 올리브 발급 기관만 있는 렌더", runProdOff([...realNoProd, issuer]), ["인증서(pki)가 꺼짐인데"]);
  // vm은 켬(올리브·인증서)이다. 지금 root 렌더에서 vm의 올리브 문서를 빼거나 표를 끔으로 바꿔 두 방향의 어긋남을 본다.
  if (!OLIVE_CLUSTER_STATE.vm?.olive || !OLIVE_CLUSTER_STATE.vm?.pki) bad.push("아래 vm 사례는 표의 vm 줄이 켬(올리브·인증서)이라고 둔다. 줄을 바꾸는 PR은 사례도 고친다");
  const vmOn = { ...OLIVE_CLUSTER_STATE, vm: { olive: true, pki: true } };
  const vmOff = { ...OLIVE_CLUSTER_STATE, vm: { olive: false, pki: false } };
  const vmPkiOff = { ...OLIVE_CLUSTER_STATE, vm: { olive: true, pki: false } };
  const realNoVm = real.filter((d) => !oliveOf("vm")(d));
  if (realNoVm.length === real.length) bad.push("지금 root 렌더에서 vm의 올리브 문서를 찾지 못했다");
  expectHits("vm 올리브 문서를 뺀 렌더(표와 값 파일은 켬)", checkClusterEnable(realNoVm, targets, clusters, vmOn, off, filesOf(vmOn)), ["올리브가 켬인데", "인증서(pki)가 켬인데"]);
  expectHits("표와 값 파일만 vm 끔으로 바꾼 렌더", checkClusterEnable(real, targets, clusters, vmOff, off, filesOf(vmOff)), ["올리브가 꺼짐인데 root 렌더에 있다: Application/argocd/olive", "인증서(pki)가 꺼짐인데"]);
  expectHits("표만 vm 끔으로 바꾼 렌더", checkClusterEnable(real, targets, clusters, vmOff, off, filesOf(vmOn)), ["cluster.olive.enabled(지금 true)가 표(false)와 다르다", "cluster.olive.pki.enabled(지금 true)가 표(false)와 다르다", "올리브가 꺼짐인데 root 렌더에 있다", "인증서(pki)가 꺼짐인데"]);
  expectHits("표와 값 파일만 vm 인증서 끔으로 바꾼 렌더", checkClusterEnable(real, targets, clusters, vmPkiOff, off, filesOf(vmPkiOff)), ["인증서(pki)가 꺼짐인데 root 렌더에 발급 리소스가 있다"]);
  const prodValueOn = { ...prodOffFiles, prod: { cluster: { olive: { enabled: true, pki: { enabled: false } } } } };
  expectHits("값 파일만 운영 켬(공용 스위치가 꺼져 렌더는 그대로)", runProdOff(realNoProd, prodValueOn), ["cluster.olive.enabled(지금 true)가 표(false)와 다르다"]);
  expectHits("vm 줄이 없는 표", checkClusterEnable(real, targets, clusters, { prod: OLIVE_CLUSTER_STATE.prod }, off, files), ["클러스터 vm의 줄이 없다"]);
  expectHits("pki만 켠 표", checkClusterEnable(real, targets, clusters, { ...OLIVE_CLUSTER_STATE, vm: { olive: false, pki: true } }, off, files), ["vm: pki만 켬이다", "cluster.olive.enabled(지금 true)가 표(false)와 다르다", "올리브가 꺼짐인데 root 렌더에 있다"]);
  expectHits("차트 기본값 pki.enabled가 true", checkClusterEnable(real, targets, clusters, OLIVE_CLUSTER_STATE, { pki: { enabled: true } }, files), ["pki.enabled 기본값은 false다"]);
  return bad;
}

// 올리브 내부 인증서의 발급 범위(D-207). 규칙 셋(olive-pki-policy, olive-pki-approver, olive-pki-requesters)이고 각 함수 머리 주석이 이유다.
// 승인 규칙 플러그인(approver-policy)이 올리브 ClusterIssuer 요청을 대상마다의 규칙으로 대조하고, cert-manager 기본 승인자는 네임스페이스 Issuer만
// 승인한다. 이 셋 중 하나가 어긋나면 규칙이 효과가 없거나(넓게 열림) 올리브 발급이 멈춘다(닫힘). 렌더로 볼 수 있는 쪽을 여기서 지킨다.
const PKI_POLICY_RULE = "olive-pki-policy";
const PKI_APPROVER_RULE = "olive-pki-approver";
const PKI_REQUESTER_RULE = "olive-pki-requesters";
const CRP_GROUP = "policy.cert-manager.io";
const isCrp = (d: Doc) => d.obj.kind === "CertificateRequestPolicy" && String(d.obj.apiVersion ?? "").startsWith(CRP_GROUP + "/");
const POLICY_USE_ROLE = "olive-pki-policy-use";
// Certificate에서 만든 CertificateRequest의 요청자. 이름은 cert-manager의 Helm 릴리스 이름(Application 이름 cert-manager)에서 나온다.
const CERT_MANAGER_SA = { kind: "ServiceAccount", name: "cert-manager", namespace: "cert-manager" };
const CM_CHART = "cert-manager";
const APPROVER_CHART = "cert-manager-approver-policy";
const CM_SIGNERS = ["issuers.cert-manager.io/*"];
const APPROVER_SIGNERS = ["clusterissuers.cert-manager.io/*"];

// olive-pki-policy: platform/olive를 렌더한 곳(oliveChartGroups)마다 leaf(Certificate olive-tls)와 승인 규칙(CertificateRequestPolicy)이 짝인지 본다.
//   - platform/olive 대상 줄마다 leaf가 하나, 그 네임스페이스를 고르는 규칙이 하나다. 현관 leaf(Certificate olive-front-door, frontDoor.live)도
//     그 ns를 대상 하나(id front-door)로 같은 짝을 본다. 현관 leaf만 있거나 규칙만 있으면 아래 두 줄(규칙 0개, 고르지 않는 규칙)로 걸린다. 네임스페이스 선택이 없거나 와일드카드·라벨이면 모든 대상을
//     고르는 것으로 센다. 규칙의 네임스페이스 선택은 정확히 matchNames: [그 네임스페이스]다.
//   - 규칙의 spec은 leaf에서 나온 값과 정확히 같다: selector.issuerRef = leaf issuerRef, allowed = isCA false·usages·uris(required)·dnsNames(leaf에
//     있을 때만, required), constraints = maxDuration(leaf duration)·privateKey(leaf 알고리즘, min = max = leaf 크기). 다른 칸(plugins, CEL 등)은 없다.
//     차트는 두 쪽을 helper 하나(olive.pki.leaf)에서 내지만, 템플릿을 고치는 PR이 한쪽만 바꾸면 렌더에서만 드러난다.
//   - 규칙 사용 권한(use)은 ClusterRole olive-pki-policy-use 하나가 그 렌더의 규칙 이름 전부에만 주고, ClusterRoleBinding 하나(같은 이름)가
//     cert-manager 컨트롤러 SA 하나에만 묶는다. 다른 주체가 use를 가지면 그 주체가 직접 낸 요청도 규칙에 걸려,
//     네임스페이스·발급 기관과 요청 내용이 규칙에 맞으면 승인된다.
//   - leaf가 없는 렌더(pki 꺼짐)에는 규칙·권한도 없다.
function coversNs(p: Doc, ns: string): boolean {
  const sel = p.obj.spec?.selector?.namespace;
  if (sel === undefined || sel === null) return true;
  if (sel.matchLabels !== undefined) return true;
  const names: unknown[] = Array.isArray(sel.matchNames) ? sel.matchNames : [];
  return names.some((n) => isString(n) && new RegExp("^" + n.split("*").map((s) => s.replace(/[.+?^$|()[\]{}\\]/g, "\\$&")).join(".*") + "$").test(ns));
}
export function checkPkiPolicy(targets: Target[], groups: Map<string, Doc[]>, deployed: Record<string, Doc[]> = {}): Violation[] {
  const out: Violation[] = [];
  for (const [origin, docs] of groups) {
    const get = renderValues(origin, deployed)?.get;
    const oliveTargets = targets.filter((t) => t.declaredBy === OLIVE_CHART && !targetOff(t, get));
    const push = (what: string, message: string) => out.push({ rule: PKI_POLICY_RULE, where: origin + " " + what, message });
    const fronts = docs.filter((d) => d.obj.kind === "Certificate" && d.obj.metadata?.name === FRONT_DOOR_CERT);
    const copies = docs.filter((d) => d.obj.kind === "Certificate" && d.obj.metadata?.name === LEDGER_COPY_CERT);
    const leaves = [...docs.filter((d) => d.obj.kind === "Certificate" && d.obj.metadata?.name === "olive-tls"), ...fronts, ...copies];
    const policies = docs.filter(isCrp);
    const roles = docs.filter((d) => (d.obj.kind === "ClusterRole" || d.obj.kind === "Role") && d.obj.metadata?.name === POLICY_USE_ROLE);
    const bindings = docs.filter((d) => (d.obj.kind === "ClusterRoleBinding" || d.obj.kind === "RoleBinding") && d.obj.roleRef?.name === POLICY_USE_ROLE);
    if (leaves.length === 0) {
      for (const d of [...policies, ...roles, ...bindings]) push(d.obj.kind + "/" + d.obj.metadata?.name, "leaf 인증서가 없는 렌더(pki 꺼짐)에 승인 규칙·사용 권한이 있다");
      continue;
    }
    const used = new Set<Doc>();
    // 현관 leaf(frontDoor.live)는 실행 대상이 아니지만 같은 짝 규칙을 받는다. 렌더에 있는 현관 leaf의 ns마다 가짜 대상 하나로 센다.
    if (fronts.length > 1) push("Certificate/" + FRONT_DOOR_CERT, "현관 leaf가 " + fronts.length + "개다(현관 ns 하나에 하나여야 한다): " + show(fronts.map(nsOf)));
    const pairs = [
      ...oliveTargets.map((t) => ({ id: t.id, namespace: t.namespace, leafName: "olive-tls" })),
      ...[...new Set(fronts.map(nsOf))].map((ns) => ({ id: FRONT_DOOR_ID, namespace: String(ns), leafName: FRONT_DOOR_CERT })),
      // 장부 사본 작업 leaf(ledgerCopy, D-266)도 실행 대상이 아니지만 같은 짝 규칙을 받는다.
      ...[...new Set(copies.map(nsOf))].map((ns) => ({ id: LEDGER_COPY_ID, namespace: String(ns), leafName: LEDGER_COPY_CERT })),
    ];
    for (const t of pairs) {
      const mine = leaves.filter((d) => nsOf(d) === t.namespace && d.obj.metadata?.name === t.leafName);
      const picks = policies.filter((p) => coversNs(p, t.namespace));
      picks.forEach((p) => used.add(p));
      if (mine.length !== 1) push("Certificate/" + t.namespace + "/" + t.leafName, "대상 " + t.id + "의 leaf가 " + mine.length + "개다(하나여야 한다)");
      if (picks.length !== 1) push("CertificateRequestPolicy", "대상 " + t.id + "(" + t.namespace + ")를 고르는 승인 규칙이 " + picks.length + "개다(하나여야 한다): " + show(picks.map((p) => p.obj.metadata?.name)));
      if (mine.length !== 1 || picks.length !== 1) continue;
      const leaf = mine[0].obj.spec ?? {};
      const key = leaf.privateKey ?? {};
      const want = {
        selector: { issuerRef: leaf.issuerRef, namespace: { matchNames: [t.namespace] } },
        allowed: { isCA: false, usages: leaf.usages, uris: { values: leaf.uris, required: true }, ...(leaf.dnsNames === undefined ? {} : { dnsNames: { values: leaf.dnsNames, required: true } }) },
        constraints: { maxDuration: leaf.duration, privateKey: { algorithm: key.algorithm, minSize: key.size, maxSize: key.size } },
      };
      if (!same(picks[0].obj.spec, want)) push("CertificateRequestPolicy/" + picks[0].obj.metadata?.name, "승인 규칙이 대상 " + t.id + "의 leaf와 다르다: " + show(picks[0].obj.spec) + ", 기대 " + show(want));
    }
    for (const p of policies) if (!used.has(p)) push("CertificateRequestPolicy/" + p.obj.metadata?.name, "올리브 대상을 고르지 않는 승인 규칙이다(대상마다 하나만 둔다)");
    const names = policies.map((p) => p.obj.metadata?.name).sort();
    const wantRules = [{ apiGroups: [CRP_GROUP], resources: ["certificaterequestpolicies"], verbs: ["use"], resourceNames: names }];
    const roleOk = roles.length === 1 && roles[0].obj.kind === "ClusterRole" && same((roles[0].obj.rules ?? []).map((r: any) => ({ ...r, resourceNames: [...(r.resourceNames ?? [])].sort() })), wantRules) && !roles[0].obj.aggregationRule;
    if (!roleOk) push("ClusterRole/" + POLICY_USE_ROLE, "규칙 사용 권한 역할이 하나이고 그 렌더의 규칙 이름 전부에 use만 주는 ClusterRole이 아니다: " + show(roles.map((r) => ({ kind: r.obj.kind, rules: r.obj.rules }))) + ", 기대 " + show(wantRules));
    const b = bindings[0];
    const bindOk = bindings.length === 1 && b.obj.kind === "ClusterRoleBinding" && b.obj.metadata?.name === POLICY_USE_ROLE && b.obj.roleRef?.kind === "ClusterRole" && same(b.obj.subjects, [CERT_MANAGER_SA]);
    if (!bindOk) push("ClusterRoleBinding/" + POLICY_USE_ROLE, "규칙 사용 권한은 ClusterRoleBinding 하나로 cert-manager 컨트롤러 SA 하나에만 묶는다: " + show(bindings.map((x) => ({ kind: x.obj.kind, name: x.obj.metadata?.name, subjects: x.obj.subjects }))));
  }
  return out;
}

// olive-pki-approver: 기본 승인자의 범위와 승인 규칙 플러그인이 클러스터마다 짝인지(D-207).
//   값 파일: 어느 클러스터든 cluster.olive.pki.enabled가 true면 공용 components.certManagerApproverPolicy.enabled와 그 클러스터의
//     cluster.certManagerApproverPolicy.enabled도 true다. 공용 스위치(components.olive)가 꺼진 동안은 렌더에 차이가 없어 값으로 본다.
//   렌더(지금 root, 켠 root), 클러스터마다:
//     ClusterIssuer(누가 냈든)나 승인 규칙이 있으면 플러그인 Application이 있다. 없으면 기본 승인자가 ClusterIssuer 요청을 내용과 상관없이
//       승인하고, 규칙은 CRD가 없어 올리브 동기화가 멈춘다.
//     플러그인이 있으면 cert-manager 값 approveSignerNames가 정확히 ["issuers.cert-manager.io/*"], 플러그인 값 app.approveSignerNames가 정확히
//       ["clusterissuers.cert-manager.io/*"]다. 두 차트 모두 빈 목록은 "모든 발급 기관"이고, 기본 승인자가 clusterissuers를 가지면 규칙과 경쟁해
//       먼저 승인한다.
//     플러그인이 없으면 cert-manager 값에 approveSignerNames가 없다(차트 기본값). 좁히기만 남으면 ClusterIssuer 요청을 아무도 승인하지 않는다.
//     disableAutoApproval은 쓰지 않는다. 켜면 Barman TLS와 올리브 CA bootstrap(네임스페이스 Issuer)의 승인까지 플러그인에 걸린다.
export function checkPkiApprover(
  deployed: Record<string, Doc[]>,
  clusters: string[],
  rootValues: unknown = readValues("platform/root/values.yaml"),
  clusterValues: Record<string, unknown> = Object.fromEntries(clusters.map((c) => [c, readValues("platform/root/values-" + c + ".yaml")])),
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: PKI_APPROVER_RULE, where, message });
  const common = getPath(rootValues, "components.certManagerApproverPolicy.enabled");
  for (const c of clusters) {
    if (getPath(clusterValues[c], "cluster.olive.pki.enabled") !== true) continue;
    const own = getPath(clusterValues[c], "cluster.certManagerApproverPolicy.enabled");
    if (common !== true) push("platform/root/values.yaml", c + ": cluster.olive.pki.enabled가 true인데 components.certManagerApproverPolicy.enabled가 true가 아니다(지금 " + show(common) + "). 올리브 발급 기관을 켠 클러스터는 승인 규칙 플러그인도 켠다");
    if (own !== true) push("platform/root/values-" + c + ".yaml", c + ": cluster.olive.pki.enabled가 true인데 cluster.certManagerApproverPolicy.enabled가 true가 아니다(지금 " + show(own) + "). 올리브 발급 기관을 켠 클러스터는 승인 규칙 플러그인도 켠다");
  }
  const chartOf = (d: Doc) => effectiveSources(d.obj.spec).find((s: any) => s?.chart === CM_CHART || s?.chart === APPROVER_CHART)?.chart;
  for (const [render, docs] of Object.entries(deployed)) {
    const all = expand(docs).filter(deployedDoc);
    for (const c of clusters) {
      const where = render + "[" + c + "]";
      const mine = all.filter((d) => sourceOf(d.origin).cluster === c);
      const apps = argoApps(mine);
      const cms = apps.filter((d) => chartOf(d) === CM_CHART);
      const approvers = apps.filter((d) => chartOf(d) === APPROVER_CHART);
      const issuers = mine.filter((d) => d.obj.kind === "ClusterIssuer" && String(d.obj.apiVersion ?? "").startsWith("cert-manager.io/"));
      const policies = mine.filter(isCrp);
      if (approvers.length > 1) push(where, "승인 규칙 플러그인 Application이 " + approvers.length + "개다");
      if (approvers.length === 0 && issuers.length + policies.length > 0) push(where, "ClusterIssuer·승인 규칙이 있는데 승인 규칙 플러그인 Application이 없다: " + show([...issuers, ...policies].map((d) => d.obj.kind + "/" + d.obj.metadata?.name)) + ". 기본 승인자가 ClusterIssuer 요청을 내용과 상관없이 승인한다");
      const vo = (d: Doc) => effectiveSources(d.obj.spec).find((s: any) => s?.chart === chartOf(d))?.helm?.valuesObject ?? {};
      for (const cm of cms) {
        const v = vo(cm);
        if (v.disableAutoApproval !== undefined) push(where, "cert-manager 값 disableAutoApproval을 쓰지 않는다(지금 " + show(v.disableAutoApproval) + "). 기본 승인자는 네임스페이스 Issuer 요청을 계속 맡는다");
        if (approvers.length > 0 && !same(v.approveSignerNames, CM_SIGNERS)) push(where, "승인 규칙 플러그인이 있는데 cert-manager 값 approveSignerNames가 " + show(CM_SIGNERS) + "가 아니다(지금 " + show(v.approveSignerNames) + "). 기본 승인자가 ClusterIssuer 요청을 먼저 승인한다");
        if (approvers.length === 0 && v.approveSignerNames !== undefined) push(where, "승인 규칙 플러그인이 없는데 cert-manager 값에 approveSignerNames가 있다(지금 " + show(v.approveSignerNames) + "). 기본 승인자 범위는 플러그인과 함께만 바꾼다");
      }
      for (const a of approvers) {
        const got = getPath(vo(a), "app.approveSignerNames");
        if (!same(got, APPROVER_SIGNERS)) push(where, "승인 규칙 플러그인 값 app.approveSignerNames가 " + show(APPROVER_SIGNERS) + "가 아니다(지금 " + show(got) + ", 빈 목록은 모든 발급 기관이다)");
      }
    }
  }
  return out;
}

// olive-pki-requesters: 올리브 발급 기관에 요청을 낼 수 있는 주체가 Argo CD·관리자(와 cert-manager 컨트롤러)뿐인지(D-207). 렌더 전부(지금 root,
// 켠 root, 차트 ci 렌더)에서 역할과 그 역할을 주체에 묶는 바인딩을 함께 본다. 역할만 보면 다른 출처가 허용된 역할이나 렌더에 없는 외부 역할에
// 자기 SA를 묶어도 지나간다.
//   권한: cert-manager.io certificates·certificaterequests create·update·patch(요청), cert-manager.io signers approve(승인),
//     policy.cert-manager.io certificaterequestpolicies use(규칙 사용), serviceaccounts·users·groups impersonate(행세), roles·clusterroles
//     bind·escalate(권한 올리기), cert-manager 네임스페이스의 pods create·serviceaccounts/token create·워크로드 create·update·patch(파드).
//     apiGroups·resources·verbs의 *도 같다. certificates의 update·patch도 요청이다. 있는 Certificate의 SAN을 바꾸면 cert-manager가 새 요청을 낸다.
//     행세·권한 올리기·파드는 cert-manager 컨트롤러 SA로 행세하거나 그 토큰을 얻어 규칙에 걸리는 요청을 만드는 길이다.
//   역할: 이 권한을 주는 Role·ClusterRole은 허용 목록(PKI_REQUESTER_ALLOW, 출처 path와 kind·이름이 모두 같아야 한다) 밖에 두지 않는다.
//     파드 권한은 cert-manager 네임스페이스 Role이면 역할에서, ClusterRole이면 그 네임스페이스에 닿는 바인딩(ClusterRoleBinding, cert-manager
//     네임스페이스 RoleBinding)에서 본다. 다른 네임스페이스에서 파드를 만드는 역할은 흔하고 발급과 상관없다.
//   바인딩: RoleBinding·ClusterRoleBinding의 roleRef가 다음 중 하나면 허용 목록(PKI_BINDING_ALLOW, 출처 path·kind·이름·roleRef·subjects가 모두
//     같아야 한다)에 있을 때만 통과한다.
//     (가) 같은 클러스터(차트 ci 렌더는 같은 렌더)에 렌더된 역할 중 위 권한을 주는 것. 허용 목록 역할도 같다. 허용된 역할(Argo CD 컨트롤러,
//       olive-pki-policy-use)에 다른 SA를 묶으면 그 SA가 요청·규칙 사용 권한을 얻는다.
//     (나) 렌더에 없는 역할. 외부 차트(cert-manager-edit, cert-manager-controller-* 등)와 Kubernetes 기본 역할의 규칙은 렌더로 볼 수 없다.
//       cert-manager·system:으로 시작하는 이름은 렌더에 같은 이름의 역할이 있어도 외부 역할로 센다. 같은 이름이면 클러스터에 어느 쪽이 남는지
//       렌더만으로 알 수 없다. edit·admin·cluster-admin은 cert-manager 차트가 cert-manager-edit를 aggregate 라벨로 합치는 역할이라 따로 낸다.
//     지금 렌더에서 (나)에 걸리는 바인딩은 0개다. view 같은 기본 역할에 묶는 새 platform 차트는 PKI_BINDING_ALLOW에 그 바인딩을 더해 사람이 본다.
//   aggregationRule이 있는 ClusterRole도 두지 않는다(무엇을 끌어올지 렌더만으로 알 수 없다).
//   문서: CertificateRequestPolicy, 올리브 네임스페이스의 cert-manager.io 문서, 올리브 발급 기관·CA Secret(olive-internal-)을 적은 cert-manager.io
//     문서는 platform/olive 출처만 낸다. cert-manager.io/ 애너테이션(ingress-shim, gateway-shim)이 olive-로 시작하는 발급 기관을 가리키면 실패다.
//   함정(남는 길): 외부 차트(cert-manager, approver-policy, ESO, CNPG 등)는 Application만 렌더되어 그 안의 RBAC는 보이지 않는다. 그 차트를
//     올리는 PR에서 사람이 본다. 관리자(kubeconfig)와 Argo CD 계정의 권한도 렌더 밖이다. cert-manager 네임스페이스 Secret 읽기는 보지 않는다.
//     CA 키를 읽으면 승인 없이 직접 서명할 수 있지만, 지금 렌더에서는 Argo CD 역할(applicationset-controller ClusterRole의 secrets get·list·watch
//     포함)만 가진다.
type PkiPower = "request" | "approve" | "use" | "impersonate" | "escalate" | "pods";
const ALL_PKI_POWERS: PkiPower[] = ["request", "approve", "use", "impersonate", "escalate", "pods"];
const PKI_REQUESTER_ALLOW: { path: string; kind: string; name: string; powers: PkiPower[] }[] = [
  { path: "platform/argocd", kind: "ClusterRole", name: "argocd-application-controller", powers: ALL_PKI_POWERS },
  { path: "platform/argocd", kind: "ClusterRole", name: "argocd-server", powers: ALL_PKI_POWERS },
  { path: OLIVE_CHART, kind: "ClusterRole", name: POLICY_USE_ROLE, powers: ["use"] },
];
const argoSa = (name: string) => ({ kind: "ServiceAccount", name, namespace: "argocd" });
const PKI_BINDING_ALLOW: { path: string; kind: string; name: string; roleRef: { kind: string; name: string }; subjects: unknown[] }[] = [
  { path: "platform/argocd", kind: "ClusterRoleBinding", name: "argocd-application-controller", roleRef: { kind: "ClusterRole", name: "argocd-application-controller" }, subjects: [argoSa("argocd-application-controller")] },
  { path: "platform/argocd", kind: "ClusterRoleBinding", name: "argocd-server", roleRef: { kind: "ClusterRole", name: "argocd-server" }, subjects: [argoSa("argocd-server")] },
  { path: OLIVE_CHART, kind: "ClusterRoleBinding", name: POLICY_USE_ROLE, roleRef: { kind: "ClusterRole", name: POLICY_USE_ROLE }, subjects: [CERT_MANAGER_SA] },
];
const BROAD_ROLES = new Set(["edit", "admin", "cluster-admin"]);
const EXTERNAL_ROLE_PREFIXES = ["cert-manager", "system:"];
const PKI_POWER_WORDS: Record<PkiPower, string> = {
  request: "인증서 요청(certificates·certificaterequests create·update·patch)",
  approve: "승인(signers approve)",
  use: "승인 규칙 사용(certificaterequestpolicies use)",
  impersonate: "행세(serviceaccounts·users·groups impersonate)",
  escalate: "권한 올리기(roles·clusterroles bind·escalate)",
  pods: "cert-manager 네임스페이스 파드(pods·serviceaccounts/token create, 워크로드 create·update·patch)",
};
function ruleGrants(rule: any, group: string, resources: string[], verbs: string[]): boolean {
  const has = (list: unknown, vals: string[]) => Array.isArray(list) && list.some((x) => x === "*" || vals.includes(String(x)));
  return has(rule?.apiGroups, [group]) && has(rule?.resources, resources) && has(rule?.verbs, verbs);
}
function pkiPowers(role: Doc): Set<PkiPower> {
  const powers = new Set<PkiPower>();
  const write = ["create", "update", "patch"];
  for (const r of role.obj.rules ?? []) {
    if (ruleGrants(r, "cert-manager.io", ["certificates", "certificaterequests"], write)) powers.add("request");
    if (ruleGrants(r, "cert-manager.io", ["signers"], ["approve"])) powers.add("approve");
    if (ruleGrants(r, CRP_GROUP, ["certificaterequestpolicies"], ["use"])) powers.add("use");
    if (ruleGrants(r, "", ["serviceaccounts", "users", "groups"], ["impersonate"])) powers.add("impersonate");
    if (ruleGrants(r, "rbac.authorization.k8s.io", ["roles", "clusterroles"], ["bind", "escalate"])) powers.add("escalate");
    if (
      ruleGrants(r, "", ["pods", "serviceaccounts/token"], ["create"]) ||
      ruleGrants(r, "apps", ["deployments", "statefulsets", "daemonsets", "replicasets"], write) ||
      ruleGrants(r, "batch", ["jobs", "cronjobs"], write)
    )
      powers.add("pods");
  }
  return powers;
}
export function checkPkiRequesters(docs: Doc[], targets: Target[]): Violation[] {
  const out: Violation[] = [];
  const push = (d: Doc, message: string) => out.push({ rule: PKI_REQUESTER_RULE, where: id(d), message });
  const oliveNs = new Set(targets.filter((t) => t.declaredBy === OLIVE_CHART).map((t) => t.namespace));
  const all = expand(docs);
  const isRbac = (d: Doc) => String(d.obj.apiVersion ?? "").startsWith("rbac.authorization.k8s.io/");
  // 역할은 같은 클러스터(차트 ci 렌더는 같은 렌더) 안에서만 찾는다. 다른 클러스터에만 있는 역할은 이 클러스터에서는 렌더 밖이다.
  const scopeOf = (d: Doc) => sourceOf(d.origin).cluster ?? d.origin;
  const roleKey = (scope: string, kind: string, ns: string | undefined, name: unknown) => [scope, kind, kind === "Role" ? (ns ?? "") : "", String(name)].join("/");
  const roles = new Map<string, Doc[]>();
  for (const d of all) {
    if ((d.obj.kind !== "Role" && d.obj.kind !== "ClusterRole") || !isRbac(d)) continue;
    const k = roleKey(scopeOf(d), d.obj.kind, nsOf(d), d.obj.metadata?.name);
    roles.set(k, [...(roles.get(k) ?? []), d]);
  }
  for (const d of all) {
    const k = d.obj.kind;
    const path = sourceOf(d.origin).path;
    if ((k === "Role" || k === "ClusterRole") && isRbac(d)) {
      if (k === "ClusterRole" && d.obj.aggregationRule) push(d, "aggregationRule이 있는 ClusterRole을 두지 않는다(cert-manager-edit 같은 합쳐지는 역할을 끌어올 수 있다)");
      const powers = pkiPowers(d);
      if (k === "ClusterRole" || nsOf(d) !== CERT_MANAGER_SA.namespace) powers.delete("pods");
      const allow = PKI_REQUESTER_ALLOW.find((a) => a.path === path && a.kind === k && a.name === d.obj.metadata?.name);
      const bad = [...powers].filter((p) => !allow?.powers.includes(p));
      if (bad.length > 0) push(d, bad.map((p) => PKI_POWER_WORDS[p]).join(", ") + " 권한을 주는 역할은 허용 목록(Argo CD, 올리브 규칙 사용 권한) 밖에 두지 않는다");
    }
    if ((k === "RoleBinding" || k === "ClusterRoleBinding") && isRbac(d)) {
      const ref = d.obj.roleRef ?? {};
      const name = String(ref.name ?? "");
      const allowed = PKI_BINDING_ALLOW.some((a) => a.path === path && a.kind === k && a.name === d.obj.metadata?.name && a.roleRef.kind === ref.kind && a.roleRef.name === name && same(d.obj.subjects, a.subjects));
      const what = k + " " + (d.obj.metadata?.name ?? "") + " → " + ref.kind + "/" + name;
      if (ref.kind === "ClusterRole" && BROAD_ROLES.has(name)) {
        push(d, "기본 역할 " + name + "에 묶지 않는다. cert-manager 차트가 인증서 요청 권한을 그 역할에 합친다");
        continue;
      }
      const found = roles.get(roleKey(scopeOf(d), String(ref.kind), nsOf(d), name)) ?? [];
      if (found.length === 0 || EXTERNAL_ROLE_PREFIXES.some((p) => name.startsWith(p))) {
        if (!allowed) push(d, what + ": 렌더에 없는 역할(외부 차트·Kubernetes 기본 역할)에 묶는 바인딩은 허용 목록(PKI_BINDING_ALLOW) 밖에 두지 않는다. 규칙을 렌더로 볼 수 없어 인증서 요청 권한을 줄 수 있다");
        continue;
      }
      const powers = new Set<PkiPower>();
      for (const r of found) for (const p of pkiPowers(r)) powers.add(p);
      if (k === "RoleBinding" && nsOf(d) !== CERT_MANAGER_SA.namespace) powers.delete("pods");
      if (powers.size > 0 && !allowed) push(d, what + ": " + [...powers].map((p) => PKI_POWER_WORDS[p]).join(", ") + " 권한을 주는 역할에 묶는 바인딩은 허용 목록(PKI_BINDING_ALLOW, 출처·이름·주체가 모두 같아야 한다) 밖에 두지 않는다");
    }
    const isCm = String(d.obj.apiVersion ?? "").startsWith("cert-manager.io/") || isCrp(d);
    if (isCm && path !== OLIVE_CHART && (isCrp(d) || oliveNs.has(nsOf(d) ?? "") || JSON.stringify(d.obj).includes("olive-internal"))) {
      push(d, "승인 규칙, 올리브 네임스페이스의 cert-manager 문서, 올리브 발급 기관·CA를 가리키는 문서는 platform/olive만 낸다");
    }
    for (const [a, v] of Object.entries(d.obj.metadata?.annotations ?? {})) {
      if (a.startsWith("cert-manager.io/") && String(v).startsWith("olive-")) push(d, "애너테이션 " + a + "=" + v + "가 올리브 발급 기관을 가리킨다(cert-manager가 이 문서로 인증서를 대신 요청한다)");
    }
  }
  return out;
}

// checkOlivePki의 음성 사례(실패하는 사본). 지금 렌더를 복사해 한 곳을 바꾸고 기대한 규칙·메시지가 그대로 나는지 본다. 원인 하나에 진단 하나라
// 기대 목록과 실제 위반이 개수·차례까지 같아야 한다. 지금 렌더에서 고칠 문서를 찾지 못하면 그 자체를 실패로 낸다(사례가 아무것도 증명하지 않는다).
function olivePkiTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const clusters = clusterNames();
  const expectHits = (name: string, got: Violation[], want: [string, string][]) => {
    if (got.length !== want.length || want.some(([r, m], i) => got[i].rule !== r || !got[i].message.includes(m))) bad.push(name + ": 기대 " + JSON.stringify(want) + ", 실제 " + JSON.stringify(got.map(fmt)));
  };
  const P = PKI_POLICY_RULE, A = PKI_APPROVER_RULE, R = PKI_REQUESTER_RULE;

  // olive-pki-policy: 차트 ci 렌더 한 곳(pki 켬)을 고친다.
  const chartDocs = expand(base.charts[OLIVE_CHART] ?? []);
  const origin = chartDocs.find((d) => isCrp(d) && d.origin === CI_ENABLED)?.origin;
  if (!origin) bad.push("차트 ci 렌더에서 승인 규칙을 찾지 못했다");
  const group = () => structuredClone(chartDocs.filter((d) => d.origin === origin));
  const policyOf = (docs: Doc[], id: string) => docs.find((d) => isCrp(d) && d.obj.metadata?.name === "olive-tls-" + id);
  const leafOf = (docs: Doc[], ns: string) => docs.find((d) => d.obj.kind === "Certificate" && d.obj.metadata?.name === "olive-tls" && nsOf(d) === ns);
  const runPolicy = (name: string, change: (docs: Doc[]) => Doc[] | void, want: [string, string][]) => {
    const docs = group();
    const changed = change(docs) ?? docs;
    expectHits("olive-pki-policy " + name, checkPkiPolicy(targets, new Map([[origin ?? "", changed]])), want);
  };
  if (origin) {
    runPolicy("지금 렌더", () => {}, []);
    runPolicy("실행기 leaf에만 DNS 이름을 더함", (d) => { leafOf(d, "olive-reader")!.obj.spec.dnsNames = ["supervisor.olive-control.svc"]; }, [[P, "승인 규칙이 대상 reader의 leaf와 다르다"]]);
    runPolicy("규칙의 URI를 와일드카드로 넓힘", (d) => { policyOf(d, "diagnosis")!.obj.spec.allowed.uris.values = ["spiffe://olive.internal/*"]; }, [[P, "승인 규칙이 대상 diagnosis의 leaf와 다르다"]]);
    runPolicy("실행기 규칙에 server auth를 더함", (d) => { policyOf(d, "reader")!.obj.spec.allowed.usages.push("server auth"); }, [[P, "승인 규칙이 대상 reader의 leaf와 다르다"]]);
    runPolicy("규칙의 isCA를 true로", (d) => { policyOf(d, "supervisor")!.obj.spec.allowed.isCA = true; }, [[P, "승인 규칙이 대상 supervisor의 leaf와 다르다"]]);
    runPolicy("규칙의 수명 상한을 8760h로", (d) => { policyOf(d, "supervisor")!.obj.spec.constraints.maxDuration = "8760h"; }, [[P, "승인 규칙이 대상 supervisor의 leaf와 다르다"]]);
    runPolicy("규칙에 CEL 검사를 더함", (d) => { policyOf(d, "reader")!.obj.spec.allowed.uris.validations = [{ rule: "true" }]; }, [[P, "승인 규칙이 대상 reader의 leaf와 다르다"]]);
    runPolicy("leaf만 세대 2로 옮김", (d) => { for (const l of d.filter((x) => x.obj.kind === "Certificate" && x.obj.metadata?.name === "olive-tls")) l.obj.spec.issuerRef.name = "olive-internal-g2"; }, [[P, "대상 supervisor의 leaf와 다르다"], [P, "대상 diagnosis의 leaf와 다르다"], [P, "대상 reader의 leaf와 다르다"]]);
    runPolicy("읽기 실행기 규칙을 뺌", (d) => d.filter((x) => x !== policyOf(d, "reader")), [[P, "대상 reader(olive-reader)를 고르는 승인 규칙이 0개다"], [P, "규칙 사용 권한 역할이"]]);
    runPolicy("네임스페이스 선택이 없는 규칙을 더함", (d) => {
      const extra = structuredClone(policyOf(d, "supervisor")!);
      extra.obj.metadata.name = "olive-tls-any";
      delete extra.obj.spec.selector.namespace;
      return [...d, extra];
    }, [[P, "대상 supervisor(olive-control)를 고르는 승인 규칙이 2개다"], [P, "대상 diagnosis(olive-diagnosis)를 고르는 승인 규칙이 2개다"], [P, "대상 reader(olive-reader)를 고르는 승인 규칙이 2개다"], [P, "규칙 사용 권한 역할이"]]);
    runPolicy("사용 권한에 와일드카드 이름", (d) => { d.find((x) => x.obj.kind === "ClusterRole" && x.obj.metadata?.name === POLICY_USE_ROLE)!.obj.rules[0].resourceNames.push("*"); }, [[P, "규칙 사용 권한 역할이"]]);
    runPolicy("사용 권한 바인딩에 그룹을 더함", (d) => { d.find((x) => x.obj.kind === "ClusterRoleBinding" && x.obj.metadata?.name === POLICY_USE_ROLE)!.obj.subjects.push({ kind: "Group", name: "system:authenticated", apiGroup: "rbac.authorization.k8s.io" }); }, [[P, "규칙 사용 권한은 ClusterRoleBinding 하나로"]]);
    runPolicy("leaf가 없는 렌더(pki 꺼짐)에 규칙만 남음", (d) => d.filter((x) => x.obj.kind !== "Certificate" || x.obj.metadata?.name !== "olive-tls"), [[P, "leaf 인증서가 없는 렌더"], [P, "leaf 인증서가 없는 렌더"], [P, "leaf 인증서가 없는 렌더"], [P, "leaf 인증서가 없는 렌더"], [P, "leaf 인증서가 없는 렌더"]]);
  }

  // olive-pki-approver: 값 파일 자리는 합성 값, 렌더는 지금 root·켠 root의 사본이다.
  const rootOn = { components: { certManagerApproverPolicy: { enabled: true } } };
  const files = (over: Record<string, unknown> = {}) => ({ ...Object.fromEntries(clusters.map((c) => [c, readValues("platform/root/values-" + c + ".yaml")])), ...over });
  const deployed = () => structuredClone(base.deployed);
  const appIn = (dep: Record<string, Doc[]>, render: string, c: string, chart: string) => (dep[render] ?? []).find((d) => d.obj.kind === "Application" && sourceOf(d.origin).cluster === c && effectiveSources(d.obj.spec).some((s: any) => s?.chart === chart));
  const helmOf = (app: Doc | undefined, chart: string) => effectiveSources(app?.obj.spec).find((s: any) => s?.chart === chart)?.helm?.valuesObject;
  if (!appIn(base.deployed, REAL, "vm", APPROVER_CHART) || !appIn(base.deployed, REAL, "prod", CM_CHART)) bad.push("지금 root 렌더에서 vm 승인 규칙 플러그인이나 운영 cert-manager Application을 찾지 못했다(아래 사례는 vm에 플러그인이 켜졌다고 둔다)");
  // 원본에서 본다. 아래 운영 사례(prodPluginOff)는 사본에서 플러그인과 좁힌 승인자 범위를 지우고, 둘이 함께 있으면 checkPkiApprover는 짝이 맞다고 본다.
  if (!OLIVE_CLUSTER_STATE.prod.pki && appIn(base.deployed, REAL, "prod", APPROVER_CHART)) bad.push("올리브 발급 기관을 끈 운영(OLIVE_CLUSTER_STATE)의 지금 root 렌더에 승인 규칙 플러그인 Application이 있다. 플러그인은 발급 기관과 함께만 켠다");
  expectHits("olive-pki-approver 지금 렌더", checkPkiApprover(base.deployed, clusters, rootOn, files()), []);
  const prodPkiOn = files({ prod: { cluster: { olive: { pki: { enabled: true } }, certManagerApproverPolicy: { enabled: false } } } });
  expectHits("olive-pki-approver 운영 값 파일만 pki 켬", checkPkiApprover(base.deployed, clusters, rootOn, prodPkiOn), [[A, "prod: cluster.olive.pki.enabled가 true인데 cluster.certManagerApproverPolicy.enabled가 true가 아니다(지금 false)"]]);
  // 켠 클러스터마다 한 건씩 나므로 운영은 값 파일과 상관없이 끔으로 둔다.
  const prodPkiOff = files({ prod: { cluster: { olive: { pki: { enabled: false } }, certManagerApproverPolicy: { enabled: false } } } });
  expectHits("olive-pki-approver 공용 스위치 끔", checkPkiApprover(base.deployed, clusters, { components: { certManagerApproverPolicy: { enabled: false } } }, prodPkiOff), [[A, "vm: cluster.olive.pki.enabled가 true인데 components.certManagerApproverPolicy.enabled가 true가 아니다(지금 false)"]]);
  const runApprover = (name: string, change: (dep: Record<string, Doc[]>) => void, want: [string, string][]) => {
    const dep = deployed();
    change(dep);
    expectHits("olive-pki-approver " + name, checkPkiApprover(dep, clusters, rootOn, files()), want);
  };
  runApprover("vm 지금 root에서 플러그인 Application을 뺌", (dep) => { dep[REAL] = dep[REAL].filter((d) => d !== appIn(dep, REAL, "vm", APPROVER_CHART)); }, [[A, "ClusterIssuer·승인 규칙이 있는데 승인 규칙 플러그인 Application이 없다"], [A, "승인 규칙 플러그인이 없는데 cert-manager 값에 approveSignerNames가 있다"]]);
  runApprover("vm 기본 승인자를 빈 목록으로", (dep) => { helmOf(appIn(dep, REAL, "vm", CM_CHART), CM_CHART).approveSignerNames = []; }, [[A, "approveSignerNames가 [\"issuers.cert-manager.io/*\"]가 아니다(지금 [])"]]);
  runApprover("vm 기본 승인자 범위를 뺌", (dep) => { delete helmOf(appIn(dep, REAL, "vm", CM_CHART), CM_CHART).approveSignerNames; }, [[A, "approveSignerNames가 [\"issuers.cert-manager.io/*\"]가 아니다(지금 없음)"]]);
  runApprover("vm 기본 승인자에 clusterissuers를 더함", (dep) => { helmOf(appIn(dep, REAL, "vm", CM_CHART), CM_CHART).approveSignerNames.push("clusterissuers.cert-manager.io/*"); }, [[A, "승인 규칙 플러그인이 있는데 cert-manager 값 approveSignerNames가"]]);
  runApprover("vm 플러그인 서명자를 빈 목록으로", (dep) => { helmOf(appIn(dep, REAL, "vm", APPROVER_CHART), APPROVER_CHART).app.approveSignerNames = []; }, [[A, "app.approveSignerNames가 [\"clusterissuers.cert-manager.io/*\"]가 아니다(지금 []"]]);
  runApprover("운영 기본 승인자를 끔", (dep) => { helmOf(appIn(dep, REAL, "prod", CM_CHART), CM_CHART).disableAutoApproval = true; }, [[A, "disableAutoApproval을 쓰지 않는다"]]);
  // 아래 두 사례의 전제는 플러그인도 올리브 발급 기관도 없는 운영이다. 운영에서 둘을 켠 값 파일에서도 같은 전제가 되게 지금 root의 사본에서
  // 직접 뺀다. 올리브 문서는 출처로 골라, 다른 출처의 ClusterIssuer가 생기면 이 전제 사례가 그것을 낸다.
  const prodPluginOff = (dep: Record<string, Doc[]>) => {
    const plugin = appIn(dep, REAL, "prod", APPROVER_CHART);
    dep[REAL] = dep[REAL].filter((d) => d !== plugin && !(sourceOf(d.origin).cluster === "prod" && sourceOf(d.origin).path === OLIVE_CHART));
    delete helmOf(appIn(dep, REAL, "prod", CM_CHART), CM_CHART).approveSignerNames;
  };
  runApprover("운영에 플러그인도 올리브 발급 기관도 없음", prodPluginOff, []);
  runApprover("운영에 플러그인 없이 기본 승인자만 좁힘", (dep) => { prodPluginOff(dep); helmOf(appIn(dep, REAL, "prod", CM_CHART), CM_CHART).approveSignerNames = ["issuers.cert-manager.io/*"]; }, [[A, "승인 규칙 플러그인이 없는데 cert-manager 값에 approveSignerNames가 있다"]]);
  runApprover("운영에 다른 출처의 ClusterIssuer", (dep) => {
    prodPluginOff(dep);
    dep[REAL].push({ origin: "adguard[prod]:platform/adguard", obj: { apiVersion: "cert-manager.io/v1", kind: "ClusterIssuer", metadata: { name: "ci-issuer" }, spec: { selfSigned: {} } } });
  }, [[A, "ClusterIssuer·승인 규칙이 있는데 승인 규칙 플러그인 Application이 없다"]]);
  // 템플릿 배선: vm 값에서 플러그인만 끈 root 렌더. 플러그인 Application과 기본 승인자 좁히기가 함께 사라지고(같은 helper), 올리브 발급 기관은 남아 걸린다.
  const dir = tempDir("olive-pki-approver");
  const vfile = join(dir, "approver-off.json");
  writeFileSync(vfile, JSON.stringify({ cluster: { certManagerApproverPolicy: { enabled: false } } }));
  const r = helmTemplate("root-vm", "platform/root", "argocd", ["platform/root/values-vm.yaml", vfile]);
  if (!r.ok) bad.push("플러그인을 끈 vm root 렌더가 실패했다: " + r.out.trim().slice(0, 300));
  else {
    const rootOrigin = (base.deployed[REAL] ?? []).find((d) => sourceOf(d.origin).cluster === "vm" && sourceOf(d.origin).path === "platform/root")?.origin ?? "root-vm[vm]:platform/root";
    const offRoot = parseAll(r.out).filter((o) => o && typeof o === "object").map((obj) => ({ origin: rootOrigin, obj }));
    const rest = (base.deployed[REAL] ?? []).filter((d) => d.origin !== rootOrigin);
    const cmApp = offRoot.find((d) => d.obj.kind === "Application" && d.obj.metadata?.name === "cert-manager");
    if (!cmApp || helmOf(cmApp, CM_CHART)?.approveSignerNames !== undefined) bad.push("플러그인을 끈 vm root 렌더의 cert-manager 값에 approveSignerNames가 남았다(같은 helper homelab.approverPolicyOn을 읽어야 한다)");
    expectHits("olive-pki-approver 플러그인을 끈 vm root 렌더", checkPkiApprover({ [REAL]: [...rest, ...offRoot] }, clusters, rootOn, files()), [[A, "ClusterIssuer·승인 규칙이 있는데 승인 규칙 플러그인 Application이 없다"]]);
  }

  // olive-pki-requesters: 지금 렌더 전부에 문서 하나를 더한다.
  const all = [...Object.values(base.deployed).flat(), ...Object.values(base.charts).flat()];
  expectHits("olive-pki-requesters 지금 렌더", checkPkiRequesters(all, targets), []);
  const sb = "sandbox[vm]:platform/sandbox";
  const role = (kind: string, name: string, rules: unknown[], o = sb, extra: Record<string, unknown> = {}): Doc => ({ origin: o, obj: { apiVersion: "rbac.authorization.k8s.io/v1", kind, metadata: { name, ...(kind === "Role" ? { namespace: "sandbox" } : {}) }, rules, ...extra } });
  const runReq = (name: string, doc: Doc, want: string) => expectHits("olive-pki-requesters " + name, checkPkiRequesters([...all, doc], targets), [[R, want]]);
  runReq("Role이 certificaterequests create", role("Role", "ci-req", [{ apiGroups: ["cert-manager.io"], resources: ["certificaterequests"], verbs: ["create"] }]), "인증서 요청(certificates·certificaterequests create·update·patch)");
  runReq("ClusterRole이 certificates patch", role("ClusterRole", "ci-patch", [{ apiGroups: ["cert-manager.io"], resources: ["certificates"], verbs: ["patch"] }]), "인증서 요청");
  runReq("ClusterRole 와일드카드", role("ClusterRole", "ci-wild", [{ apiGroups: ["*"], resources: ["*"], verbs: ["create"] }]), "인증서 요청");
  runReq("ClusterRole이 signers approve", role("ClusterRole", "ci-approve", [{ apiGroups: ["cert-manager.io"], resources: ["signers"], verbs: ["approve"] }]), "승인(signers approve)");
  runReq("다른 차트가 규칙 use", role("ClusterRole", "ci-use", [{ apiGroups: [CRP_GROUP], resources: ["certificaterequestpolicies"], verbs: ["use"] }]), "승인 규칙 사용");
  runReq("Argo CD 역할 이름을 다른 출처가 씀", role("ClusterRole", "argocd-server", [{ apiGroups: ["*"], resources: ["*"], verbs: ["patch"] }]), "인증서 요청");
  runReq("aggregationRule", role("ClusterRole", "ci-agg", [], sb, { aggregationRule: { clusterRoleSelectors: [{ matchLabels: { "rbac.authorization.k8s.io/aggregate-to-edit": "true" } }] } }), "aggregationRule이 있는 ClusterRole");
  runReq("edit 바인딩", { origin: sb, obj: { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: { name: "ci-edit", namespace: "sandbox" }, roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "edit" }, subjects: [{ kind: "ServiceAccount", name: "worker", namespace: "sandbox" }] } }, "기본 역할 edit에 묶지 않는다");
  runReq("다른 출처의 올리브 네임스페이스 Certificate", { origin: sb, obj: { apiVersion: "cert-manager.io/v1", kind: "Certificate", metadata: { name: "ci-cert", namespace: "olive-control" }, spec: { issuerRef: { kind: "Issuer", name: "x" } } } }, "platform/olive만 낸다");
  runReq("다른 출처가 올리브 CA Secret으로 Issuer", { origin: sb, obj: { apiVersion: "cert-manager.io/v1", kind: "Issuer", metadata: { name: "ci-issuer", namespace: "cert-manager" }, spec: { ca: { secretName: "olive-internal-ca-g1" } } } }, "platform/olive만 낸다");
  runReq("다른 출처의 승인 규칙", { origin: sb, obj: { apiVersion: CRP_GROUP + "/v1alpha1", kind: "CertificateRequestPolicy", metadata: { name: "ci-policy" }, spec: {} } }, "platform/olive만 낸다");
  runReq("Ingress 애너테이션이 올리브 발급 기관", { origin: sb, obj: { apiVersion: "networking.k8s.io/v1", kind: "Ingress", metadata: { name: "ci-ing", namespace: "sandbox", annotations: { "cert-manager.io/cluster-issuer": "olive-internal-g1" } }, spec: {} } }, "애너테이션 cert-manager.io/cluster-issuer=olive-internal-g1");
  // 바인딩: 다른 출처가 렌더된 역할(허용 목록 역할 포함)이나 렌더에 없는 외부 역할에 자기 SA를 묶는다.
  const bind = (kind: string, name: string, roleRef: { kind: string; name: string }, subjects: unknown[], ns?: string, o = sb): Doc => ({
    origin: o,
    obj: { apiVersion: "rbac.authorization.k8s.io/v1", kind, metadata: { name, ...(ns ? { namespace: ns } : {}) }, roleRef: { apiGroup: "rbac.authorization.k8s.io", ...roleRef }, subjects },
  });
  const worker = [{ kind: "ServiceAccount", name: "worker", namespace: "sandbox" }];
  runReq("올리브 네임스페이스에서 cert-manager-edit에 묶음", bind("RoleBinding", "ci-cm-edit", { kind: "ClusterRole", name: "cert-manager-edit" }, worker, "olive-reader"), "렌더에 없는 역할");
  runReq("다른 출처가 olive-pki-policy-use에 묶음", bind("ClusterRoleBinding", "ci-use", { kind: "ClusterRole", name: POLICY_USE_ROLE }, worker), "승인 규칙 사용");
  runReq("다른 출처가 Argo CD 컨트롤러 역할에 묶음", bind("ClusterRoleBinding", "ci-argo", { kind: "ClusterRole", name: "argocd-application-controller" }, worker), "인증서 요청");
  runReq("cert-manager 컨트롤러 역할에 묶음", bind("ClusterRoleBinding", "ci-cm-ctrl", { kind: "ClusterRole", name: "cert-manager-controller-certificates" }, worker), "렌더에 없는 역할");
  runReq("올리브 사용 권한 바인딩에 주체를 더함", bind("ClusterRoleBinding", POLICY_USE_ROLE, { kind: "ClusterRole", name: POLICY_USE_ROLE }, [CERT_MANAGER_SA, ...worker], undefined, "olive[vm]:" + OLIVE_CHART), "승인 규칙 사용");
  expectHits(
    "olive-pki-requesters 외부 역할 이름의 빈 역할을 렌더에 두고 묶음",
    checkPkiRequesters([...all, role("ClusterRole", "cert-manager-edit", []), bind("ClusterRoleBinding", "ci-shadow", { kind: "ClusterRole", name: "cert-manager-edit" }, worker)], targets),
    [[R, "렌더에 없는 역할"]],
  );
  // 행세·권한 올리기·cert-manager 네임스페이스 파드: cert-manager 컨트롤러 SA로 요청을 만드는 길.
  const cmRole = (name: string, rules: unknown[]) => {
    const r = role("Role", name, rules);
    r.obj.metadata.namespace = CERT_MANAGER_SA.namespace;
    return r;
  };
  runReq("ClusterRole이 serviceaccounts impersonate", role("ClusterRole", "ci-imp", [{ apiGroups: [""], resources: ["serviceaccounts"], verbs: ["impersonate"] }]), "행세");
  runReq("ClusterRole이 clusterroles bind", role("ClusterRole", "ci-bind", [{ apiGroups: ["rbac.authorization.k8s.io"], resources: ["clusterroles"], verbs: ["bind"] }]), "권한 올리기");
  runReq("cert-manager 네임스페이스 Role이 serviceaccounts/token create", cmRole("ci-token", [{ apiGroups: [""], resources: ["serviceaccounts/token"], verbs: ["create"] }]), "cert-manager 네임스페이스 파드");
  runReq("cert-manager 네임스페이스 Role이 pods create", cmRole("ci-pod", [{ apiGroups: [""], resources: ["pods"], verbs: ["create"] }]), "cert-manager 네임스페이스 파드");
  expectHits("olive-pki-requesters 다른 네임스페이스 Role의 pods create는 통과", checkPkiRequesters([...all, role("Role", "ci-sandbox-pod", [{ apiGroups: [""], resources: ["pods"], verbs: ["create"] }])], targets), []);
  expectHits(
    "olive-pki-requesters deployments patch ClusterRole을 cert-manager 네임스페이스에 묶음",
    checkPkiRequesters([...all, role("ClusterRole", "ci-deploy", [{ apiGroups: ["apps"], resources: ["deployments"], verbs: ["patch"] }]), bind("RoleBinding", "ci-deploy", { kind: "ClusterRole", name: "ci-deploy" }, worker, CERT_MANAGER_SA.namespace)], targets),
    [[R, "cert-manager 네임스페이스 파드"]],
  );
  return bad;
}

export function checkOlivePki(input: OliveInput): Violation[] {
  const targets = targetList(input.targets);
  const all = [...Object.values(input.deployed).flat(), ...Object.values(input.charts).flat()];
  return [...checkPkiPolicy(targets, oliveChartGroups(input.charts, input.deployed), input.deployed), ...checkPkiApprover(input.deployed, clusterNames()), ...checkPkiRequesters(all, targets)];
}

// 클러스터 값의 분리(D-116): 한 클러스터만 켠 렌더에서 다른 클러스터의 렌더는 지금 root와 문서 하나까지 같고, 켠 클러스터도 올리브 문서를
// 빼면 같으며, 켠 클러스터의 olive Application에는 그 클러스터 값(인증서 켜짐·세대)이 들어간다. 클러스터마다 한 번씩 본다.
// 공용 스위치(components.olive.enabled)는 두 root 모두 켠다. 클러스터 값만으로 갈라지는지 보기 위해서다. 켜지 않는 클러스터의 켜짐은
// 표(OLIVE_CLUSTER_STATE) 값으로 둔다. 값 파일과 표가 다른 것은 olive-cluster-enable이 따로 낸다(원인 하나에 진단 하나).
// 세대는 차트 기본값([1], 1)과 다른 값([1, 2], 2)을 넣어 root가 차트 기본값이 아니라 클러스터 값을 넘기는지 본다.
// 신뢰 묶음(cluster.olive.trustBundlePem)은 root가 비지 않을 때만 넘기므로 기대 pki도 그때만 그 칸을 둔다. 첫 클러스터에는 시험 값을
// 얹어 root가 넘기는지 보고, 나머지는 값 파일 그대로를 기대한다. 발급 뒤 값 파일에 묶음을 넣는 PR이 정확 비교에서 거짓 실패하지 않게 하려는 것이다.
function clusterWiringTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const real = base.deployed[REAL] ?? [];
  const clusters = clusterNames();
  const key = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  const ofCluster = (docs: Doc[], c: string) => docs.filter((d) => sourceOf(d.origin).cluster === c);
  const isOlive = (d: Doc, c: string) => sourceOf(d.origin).path === OLIVE_CHART || deployersOf(argoApps([d]), c, OLIVE_CHART).length > 0;
  const firstDiff = (got: string[], want: string[]) => {
    const i = got.findIndex((g, k) => g !== want[k]);
    const at = i < 0 ? Math.min(got.length, want.length) : i;
    const origin = (s: string | undefined) => (s === undefined ? "없음" : JSON.parse(s).origin);
    return `문서 ${got.length}개(기대 ${want.length}개), 첫 차이 ${at}번째: ${origin(got[at])} / 기대 ${origin(want[at])}`;
  };
  const testTrust = CI_TRUST_PEM;
  for (const [i, on] of clusters.entries()) {
    const tag = `${on}만 켠 렌더`;
    const trust = i === 0 ? testTrust : getPath(readValues(`platform/root/values-${on}.yaml`), "cluster.olive.trustBundlePem");
    const pkiWant = { enabled: true, ca: { generations: [1, 2], activeGeneration: 2 }, ...(trust === undefined || trust === null || trust === "" ? {} : { trustBundlePem: trust }) };
    const onValues = { enabled: true, pki: { enabled: true, generations: [1, 2], activeGeneration: 2 }, ...(i === 0 ? { trustBundlePem: testTrust } : {}) };
    const r = renderAll({
      ...authorOffReal(),
      rootOverlay: { ...authorOffReal().rootOverlay, components: { olive: { enabled: true } } },
      clusterOverlay: Object.fromEntries(clusters.map((c) => [c, { cluster: { olive: c === on ? onValues : { enabled: OLIVE_CLUSTER_STATE[c]?.olive ?? false } } }])),
      fill: renderFill(),
    });
    if (r.violations.length > 0) {
      bad.push(`${tag}가 실패했다: ${r.violations.map(fmt).join("; ")}`);
      continue;
    }
    for (const c of clusters) {
      // 켠 클러스터는 양쪽에서 올리브 문서를 뺀다. 지금 root에서 이미 켠 클러스터(표가 켬)는 지금 렌더에도 올리브 문서가 있다.
      const got = ofCluster(r.docs, c).filter((d) => c !== on || !isOlive(d, c)).map(key);
      const want = ofCluster(real, c).filter((d) => c !== on || !isOlive(d, c)).map(key);
      if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${tag}: ${c} 렌더가 지금 root와 다르다${c === on ? "(올리브 문서를 뺀 나머지)" : ""}. ${firstDiff(got, want)}`);
    }
    const mine = ofCluster(r.docs, on);
    const apps = deployersOf(argoApps(mine), on, OLIVE_CHART);
    const src = apps.length === 1 ? effectiveSources(apps[0].obj.spec).find((s) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART) : undefined;
    const pki = src?.helm?.valuesObject?.pki;
    if (apps.length !== 1 || !same(pki, pkiWant)) bad.push(`${tag}: olive Application(${apps.length}개)이 받은 pki가 클러스터 값과 다르다: ${show(pki)}, 기대 ${show(pkiWant)}`);
    const issuers = mine.filter((d) => d.obj.kind === "ClusterIssuer" && isOlivePki(d)).map((d) => d.obj.metadata?.name).sort();
    if (!same(issuers, ["olive-internal-g1", "olive-internal-g2"])) bad.push(`${tag}: 올리브 ClusterIssuer가 세대 [1, 2]의 둘이 아니다: ${show(issuers)}`);
    const leaf = mine.filter((d) => d.obj.kind === "Certificate" && d.obj.metadata?.name === "olive-tls").map((d) => d.obj.spec?.issuerRef?.name);
    if (leaf.length === 0 || leaf.some((n) => n !== "olive-internal-g2")) bad.push(`${tag}: leaf olive-tls가 세대 2의 발급 기관을 가리키지 않는다: ${show(leaf)}`);
  }
  // 켜짐 값이 문자열이면 root 렌더가 멈춘다(templates/cluster-check.yaml). templates/olive.yaml은 참·거짓으로만 읽어 "false"가 켬이 된다.
  const dir = tempDir("olive-cluster-bool");
  for (const [path, overlay] of [
    ["enabled", { cluster: { olive: { enabled: "false" } } }],
    ["pki.enabled", { cluster: { olive: { pki: { enabled: "false" } } } }],
    ["ledgerCopy", { cluster: { olive: { ledgerCopy: "false" } } }],
    ["observationRelay", { cluster: { olive: { observationRelay: "false" } } }],
    ["diagnosis", { cluster: { olive: { diagnosis: "false" } } }],
    ["sessionBody", { cluster: { olive: { sessionBody: "false" } } }],
    ["sessionTarget", { cluster: { olive: { sessionTarget: "false" } } }],
    ["authorBodyTools", { cluster: { olive: { authorBodyTools: "false" } } }],
    ["authorCardPaths", { cluster: { olive: { authorCardPaths: "false" } } }],
    ["authorChangeNotesBody", { cluster: { olive: { authorChangeNotesBody: "false" } } }],
    ["authorChangeNotes", { cluster: { olive: { authorChangeNotes: "false" } } }],
    ["authorGitNotes", { cluster: { olive: { authorGitNotes: "false" } } }],
    ["reader", { cluster: { olive: { reader: "false" } } }],
    ["readerAssign", { cluster: { olive: { readerAssign: "false" } } }],
    ["readerBodyTools", { cluster: { olive: { readerBodyTools: "false" } } }],
    ["reviewerAssign", { cluster: { olive: { reviewerAssign: "false" } } }],
    ["reviewerBodyTools", { cluster: { olive: { reviewerBodyTools: "false" } } }],
    ["pullReview", { cluster: { olive: { pullReview: "false" } } }],
    ["pullReviewAssign", { cluster: { olive: { pullReviewAssign: "false" } } }],
    ["pullReviewBodyTools", { cluster: { olive: { pullReviewBodyTools: "false" } } }],
    ["memoSearch", { cluster: { olive: { memoSearch: "false" } } }],
    ["memoBodyTools", { cluster: { olive: { memoBodyTools: "false" } } }],
    ["memoRecallBodyTools", { cluster: { olive: { memoRecallBodyTools: "false" } } }],
    ["knowledgeSearch", { cluster: { olive: { knowledgeSearch: "false" } } }],
    ["knowledgeBodyTools", { cluster: { olive: { knowledgeBodyTools: "false" } } }],
    ["rememberBodyTools", { cluster: { olive: { rememberBodyTools: "false" } } }],
    ["learnBodyTools", { cluster: { olive: { learnBodyTools: "false" } } }],
    ["forgetBodyTools", { cluster: { olive: { forgetBodyTools: "false" } } }],
    ["askForgetBodyTools", { cluster: { olive: { askForgetBodyTools: "false" } } }],
    ["replyStartSend", { cluster: { olive: { replyStartSend: "false" } } }],
    ["replyStartBody", { cluster: { olive: { replyStartBody: "false" } } }],
  ] as const) {
    const vfile = join(dir, `${path}.json`);
    writeFileSync(vfile, JSON.stringify(overlay));
    const r = helmTemplate("root-prod", "platform/root", "argocd", ["platform/root/values-prod.yaml", vfile]);
    if (r.ok || !r.out.includes(`cluster.olive.${path}는 true 또는 false다`)) bad.push(`문자열 "false"인 cluster.olive.${path}를 root 렌더가 막지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }
  return bad;
}

// 감독 파드 표(D-37). 감독 진입점(ukyi-app/olive src/main/supervisor.ts SUPERVISOR_ENV, README "감독 진입점 › 환경")이 읽는 env와
// 그 env가 가리키는 파일을 내는 마운트·볼륨·생산자(ExternalSecret)를 렌더마다 정확한 표로 대조한다. 경로를 풀어 보거나 정규식으로 맞추지 않는다.
//   파드: 일반 컨테이너 supervisor 하나와 init result-dir 하나, 임시 컨테이너 없음(감독 전용 Secret을 받는 컨테이너는 감독 하나다). 어긋나면 나머지는 보지 않는다.
//   init: 결과 폴더 준비(D-177, ukyi-app/olive src/main/result-dir-init.ts)만 한다. 칸은 name·image·command·env·securityContext·resources·
//     volumeMounts뿐이고 모두 표 그대로다: 이미지 = 감독 이미지, command 고정, env는 OLIVE_RESULT_DIR 하나(= 장부 마운트 + "/" + 결과 마운트의
//     subPath, 감독과 같은 폴더), 마운트는 장부 PVC 뿌리를 쓰기로 한 번(subPath 없음), securityContext는 차트 olive.containerSecurity 그대로(uid는
//     파드 값이라 폴더 소유가 감독과 같다), resources는 감독 컨테이너와 같다(파드 실효 limits = max(일반 합, 가장 큰 init)가 olive-limits인 감독 limits로
//     남는다). Secret 볼륨·envFrom·valueFrom이 없으니 Secret을 받지 않는다. restartPolicy(상시 실행 init)는 실효 limits 식을 바꿔 표 밖이다.
//     restartPolicyRules는 olive-executor-split이 낸다(원인 하나에 진단 하나).
//   env: 이름 집합이 표 그대로, 값도 표 그대로(표 밖 이름은 진입점이 읽지 않아 오타가 조용히 남는다). 필수 열한 개(없으면 91)와 배정 값
//     OLIVE_ACCOUNT_NAME(= 계정 별칭)·OLIVE_PROFILE_REVISIONS, 그리고 계정 판(supervisor.account.revision)이 있을 때만 OLIVE_ACCOUNT_REVISION
//     (= 그 값)이다. 배정 값은 없어도 뜨지만 배정이 늘 보류되므로 표에 둔다. 판이 비면 env가 없어야 한다(감독은 없음과 빈 값을 같은 모름으로 읽는다).
//     실제 현관(frontDoor.live)이면 OLIVE_LIVE_FRONTDOOR("on")·OLIVE_FRONTDOOR_NAMESPACE(= frontDoor.namespace)·OLIVE_FRONTDOOR_KEY_FILE·
//     OLIVE_V2_SIGNING_KEY_FILE과 v2 키 마운트·볼륨(v2-signing)·생산자(olive-v2-signing-key)가 더해지고, 끔이면 없어야 한다.
//     OLIVE_POLICY_REVISION의 값은 olive-executor-split이(감독·실행기 값 대조), OLIVE_PROFILE_REVISIONS의 값은 olive-role-profile이 본다. OLIVE_TARGETS는 targets.yaml의 실행기 줄이고
//     차트 olive.supervisorTargetsJson의 키 차례다. 그 줄을 바꾸는 PR은 이 값을 함께 고친다(fixture는 targets만 고치고 렌더는 그대로라 계산하지 않는다).
//     렌더 값 workerExecutors.enabled가 끈 실행기의 줄은 없다(executorOn). session.supervisorTarget이 true면 끝에 세션 줄 SUP_SESSION_ROW가 하나 더 붙는다
//     (줄 수와 스위치의 짝은 olive-session-pod도 본다).
//     장부 사본(ledgerCopy.enabled)이면 OLIVE_LEDGER_COPY_NAMESPACE(= 사본 ns)가 더해지고, 끔이면 없어야 한다(감독은 있을 때만 사본을 내준다).
//     진단(diagnosis.enabled)이면 OLIVE_DIAGNOSIS_* 일곱(DIAGNOSIS_ENV_VALUES)이 더해지고, 끔이면 없어야 한다(감독은 일부만 있으면 91이다).
//     작성(author.enabled)의 OLIVE_AUTHOR_* 둘(AUTHOR_ENV_VALUES)과 읽기 배정(reader.assign)의 OLIVE_READER_* 둘(READER_ENV_VALUES)도 같다.
//     리뷰는 자체 리뷰(reviewer.assign, REVIEW_ENV_VALUES)와 공개 PR 리뷰(reviewer.pulls.assign, PULL_REVIEW_ENV_VALUES)가 저마다 둘이다.
//     진단 메모는 memo.keep이 "off"가 아니면 OLIVE_MEMO_KEEP(그 값)이, memo.search면 OLIVE_SEARCH_MEMORY가 더해지고, 끔이면 없어야 한다.
//     시작 알림의 목적(replyStart.send)이면 OLIVE_REPLY_START("on")가 더해지고, 끔이면 없어야 한다.
//     확인 카드로 물을 보호 파일(author.cardPaths)이면 OLIVE_CARD_PATHS("on")가 더해지고, 끔이면 없어야 한다.
//     고친 내용을 답에 넣기(author.changeNotes)면 OLIVE_CHANGE_NOTES("on")가 더해지고, 끔이면 없어야 한다.
//     병합된 지식 글 찾기(knowledge.search)면 OLIVE_KNOWLEDGE("on")가 더해지고, 끔이면 없어야 한다.
//     대화에서 배우기(learn.keep)면 OLIVE_LEARN("on")이 더해지고, 끔이면 없어야 한다.
//     계정을 더 붙이면(supervisor.extraAccounts) OLIVE_ACCOUNT_REVISIONS·OLIVE_ACCOUNT_REGISTRY_FILE, 계정마다의 마운트·볼륨·생산자, 등록 설정 ConfigMap과 그 지문
//     주석이 더해지고, 없으면 모두 없어야 한다. 적기(supervisor.accountRecord)면 OLIVE_ACCOUNT_RECORD가, 계정 바꾸기(supervisor.accountSwitching)면 OLIVE_ACCOUNT_SWITCHING이 더해진다. 등록 설정의 내용은 extraAccountTests가 글자로 본다.
//     계정의 Secret(olive-account-*)과 계정별 원본의 절대 키는 이 차트의 다른 문서에 없어야 한다: 진짜 토큰 여럿이 감독 밖으로 나가는 길이다.
//   마운트: 목록 전체가 표와 같다. 항목의 칸은 name·mountPath·readOnly(생략은 false)뿐이고 subPath는 결과 마운트의 results만 받는다
//     (subPathExpr 등은 폴더 자리를 파일 하나로 바꾸거나 필수 파일을 가린다).
//   볼륨: 이름마다 하나이고 내용이 표와 같다. Secret 모드는 십진 288(0440, fsGroup 65532로 읽는다), 신뢰 ConfigMap은 292(0444).
//   생산자: 복구 스위치가 켠 렌더에서 이 차트가 감독 ns에 낸 ExternalSecret이 표의 셋(현관 켬이면 넷)과 같다(store infisical-olive, target 이름 = 볼륨의
//     secretName, data의 Secret 키 = 볼륨 items의 key). 끈 렌더의 0개와 다른 출처가 낸 것은 olive-executor-key가 본다(끈 렌더의 같은 이름 Secret은
//     사람이 만든다).
// 렌더마다 다른 칸(등록표 키, 클러스터 이름, 계정 별칭, 장부 경로, pki 켬, 신뢰 묶음, 직접 준 TLS Secret)은 그 렌더에 넣은 값에서 얻는다:
// 차트 ci 렌더는 values.yaml + ci 파일, 켠 root 렌더는 values.yaml + Application의 valueFiles·valuesObject + RENDER_FILL(빈 칸만).
// TLS 볼륨·마운트는 값이 TLS Secret을 정할 때(pki 켬이면 olive-tls, 끄면 supervisor.tls.secretName), 신뢰는 pki 켬과 묶음이 있을 때 있어야 한다.
// 장부 경로의 values.yaml 기본값. 표는 렌더에 넣은 값(supervisor.ledger.mountPath)을 쓰고, 이 값은 차트 ci 렌더를 고치는 시험만 쓴다.
const SUP_LEDGER_DIR = "/var/lib/olive";
const SUP_RESULT_DIR = "/var/lib/olive-results";
const SUP_RESULT_SUBPATH = "results";
// 결과 폴더 준비 init(D-177, ukyi-app/olive src/main/result-dir-init.ts). 템플릿 값을 바꾸면 여기도 함께 고친다.
const SUP_INIT_CONTAINER = "result-dir";
const SUP_INIT_COMMAND = ["bun", "src/main/result-dir-init.ts"];
const SUP_TLS_DIR = "/run/olive/tls";
const SUP_TRUST_DIR = "/run/olive/trust";
const SUP_SECRET_MODE = 0o440;
const SUP_TRUST_MODE = 0o444;
const SUP_STORE_REF = { kind: "ClusterSecretStore", name: SUPERVISOR_STORE };
// 실제 현관(frontDoor.live)일 때 감독이 받는 키 둘(templates/_helpers.tpl olive.frontDoor.supervisorKeyFile·olive.v2Key.*). 템플릿을 바꾸면 함께 고친다.
const SUP_FRONT_DOOR_KEY_FILE = `${SUP_TRUST_DIR}/front-door-signing.pub`;
const SUP_V2_KEY_SECRET = "olive-v2-signing-key";
const SUP_V2_KEY_DIR = "/run/olive/v2-signing";
const SUP_V2_KEY_NAME = "supervisor-v2.key";
const SUP_V2_KEY_FILE = `${SUP_V2_KEY_DIR}/${SUP_V2_KEY_NAME}`;
// 계정 등록 설정(templates/_helpers.tpl olive.accountRegistry.*). 템플릿을 바꾸면 함께 고친다.
const SUP_ACCOUNT_REGISTRY = "olive-account-registry";
const SUP_ACCOUNT_REGISTRY_DIR = "/run/olive/account-registry";
const SUP_ACCOUNT_REGISTRY_KEY = "accounts.json";
const SUP_ACCOUNT_REGISTRY_MARK = "checksum/account-registry";
const SUP_TARGET_ROWS = [
  { namespace: "olive-diagnosis", roles: ["diagnosis"], target: "diagnosis" },
  { namespace: "olive-reader", roles: ["isolated_reader"], target: "reader" },
];
// 작성·리뷰 실행기의 줄(author.enabled, reviewer.enabled일 때만). author-target.yaml, reviewer-target.yaml의 줄이라 이 차례로 표의 맨 뒤에 온다.
const SUP_AUTHOR_ROW = { namespace: "olive-author", roles: ["code_author"], target: "author" };
const SUP_REVIEWER_ROW = { namespace: "olive-reviewer", roles: ["pr_review"], target: "reviewer" };
// 세션 대상 줄(session.supervisorTarget일 때만). targets.yaml의 session 줄에서 차트가 만든다. 감독은 roles의 session으로 세션 자리를 안다.
const SUP_SESSION_ROW = { namespace: "olive-session", roles: ["session"], target: "session" };
// 렌더 시험용 신뢰 묶음(PEM 꼴만 맞춘 가짜). 신뢰 묶음이 빈 클러스터 값에서 세션·현관을 켜는 시험이 쓴다. 실제 값 파일에는 넣지 않는다.
const CI_TRUST_PEM = "-----BEGIN CERTIFICATE-----\nY2ktdHJ1c3QtYnVuZGxl\n-----END CERTIFICATE-----\n";
const SUP_MOUNT_KEYS = ["name", "mountPath", "readOnly", "subPath"];
const SUP_INIT_KEYS = ["name", "image", "command", "env", "securityContext", "resources", "volumeMounts"];
const SUP_INIT_SECURITY = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
type SupValues = { registryKey: unknown; environment: unknown; ledgerDir: unknown; account: unknown; accountKey: unknown; accountRevision: unknown; extraAccounts: { name: string; revision: string }[]; accountRecord: boolean; accountSwitching: boolean; signingKey: unknown; pki: boolean; trust: boolean; tlsSecret: unknown; externalSecrets: boolean; test: Record<TestKey, unknown>; frontDoor: { live: boolean; namespace: unknown; v2Key: unknown }; sessionTarget: boolean; workerExecutors: unknown; author: Record<string, string> | undefined; reviewer: boolean; review: Record<string, string> | undefined; pullReview: Record<string, string> | undefined; reader: Record<string, string> | undefined; ledgerCopy: boolean; diagnosis: Record<string, string> | undefined; memo: Record<string, string>; replyStart: boolean; cardPaths: boolean; changeNotes: boolean; knowledge: boolean; learn: boolean };
// 렌더(출처)에 넣은 값을 Helm처럼 겹쳐 읽는다. 차트 ci 렌더는 values.yaml + ci 파일, root 렌더는 values.yaml + Application의
// valueFiles·valuesObject + RENDER_FILL(빈 칸만). variant는 Application을 읽을 root 렌더(기본은 켠 root 렌더 FORCED)다. 실제·강제 렌더를
// 함께 도는 검사는 지금 보는 렌더를 넘긴다(두 렌더의 Application 값이 다를 수 있다). 그 렌더에 소유 Application이 없으면 undefined다
// (olive-owner·olive-ignore-differences가 낸다). layers는 채우기 전의 층, cluster는 root 렌더의 클러스터다.
type RenderValues = { get: (p: string) => unknown; layers: unknown[]; cluster?: string };
function renderValues(origin: string, deployed: Record<string, Doc[]>, variant: string = FORCED): RenderValues | undefined {
  let layers: unknown[];
  let fill: Record<string, string | number> = {};
  let cluster: string | undefined;
  const m = origin.match(/^chart:olive\/(ci\/.+)$/);
  if (m) layers = [...chartLayer(), ...valueLayers(`${OLIVE_CHART}/${m[1]}`)];
  else {
    cluster = sourceOf(origin).cluster;
    if (cluster === undefined) return undefined;
    const docs = expand(deployed[variant] ?? []).filter((d) => deployedDoc(d) && sourceOf(d.origin).cluster === cluster);
    const s = argoApps(docs).flatMap(oliveSources)[0];
    if (!s) return undefined;
    layers = sourceLayers(s);
    fill = RENDER_FILL[OLIVE_CHART];
  }
  // 빈 값("", null)만 RENDER_FILL이 채운다(render.ts fillEmpty).
  const get = (p: string) => {
    const v = lastValue(layers, p);
    return (v === undefined || v === null || v === "") && fill[p] !== undefined ? fill[p] : v;
  };
  return { get, layers, cluster };
}
// 진단을 켠 렌더(diagnosis.enabled)의 감독 env 일곱과 그 값이 나오는 자리(templates/_helpers.tpl olive.diagnosis.supervisorEnv).
const DIAGNOSIS_ENV_VALUES = {
  OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS: "diagnosis.limits.programMs",
  OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS: "diagnosis.limits.assignDeadlineMs",
  OLIVE_DIAGNOSIS_RUN_TOKENS: "diagnosis.limits.runTokens",
  OLIVE_DIAGNOSIS_OUTPUT_TOKENS: "diagnosis.limits.outputTokens",
  OLIVE_DIAGNOSIS_QUERY_LIMIT: "diagnosis.limits.queries",
  OLIVE_DIAGNOSIS_REQUEST_TOKENS: "diagnosis.limits.requestTokens",
  OLIVE_DIAGNOSIS_BRIEF_PROFILE: "diagnosis.profileRevision",
};
// 작성을 켠 렌더(author.enabled)의 감독 env 둘과 그 값이 나오는 자리(templates/_helpers.tpl olive.author.supervisorEnv).
const AUTHOR_ENV_VALUES = { OLIVE_AUTHOR_ASSIGN_DEADLINE_MS: "author.limits.assignDeadlineMs", OLIVE_AUTHOR_RUN_TOKENS: "author.limits.runTokens" };
// 읽기 배정을 켠 렌더(reader.assign)의 감독 env 둘과 그 값이 나오는 자리(templates/_helpers.tpl olive.reader.supervisorEnv).
const READER_ENV_VALUES = { OLIVE_READER_ASSIGN_DEADLINE_MS: "reader.limits.assignDeadlineMs", OLIVE_READER_RUN_TOKENS: "reader.limits.runTokens" };
// 리뷰 배정을 켠 렌더(reviewer.assign, reviewer.pulls.assign)의 감독 env와 그 값이 나오는 자리(templates/_helpers.tpl olive.reviewer.supervisorEnv).
const REVIEW_ENV_VALUES = { OLIVE_REVIEW_ASSIGN_DEADLINE_MS: "reviewer.limits.assignDeadlineMs", OLIVE_REVIEW_RUN_TOKENS: "reviewer.limits.runTokens" };
const PULL_REVIEW_ENV_VALUES = { OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS: "reviewer.pulls.limits.assignDeadlineMs", OLIVE_PULL_REVIEW_RUN_TOKENS: "reviewer.pulls.limits.runTokens" };
// 감독 표에 쓰는 이 렌더의 값.
function supervisorValues(origin: string, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>): SupValues | undefined {
  const rv = renderValues(origin, deployed);
  if (!rv) return undefined;
  const { get, layers, cluster } = rv;
  // 복구 스위치는 olive-executor-key와 같은 값(렌더 때 정한 keySwitch)을 쓴다. 차트 ci 렌더는 값 파일 그대로다.
  const switchValue = cluster === undefined ? undefined : keySwitch[cluster];
  const on = (v: unknown) => !(v === undefined || v === null || v === false || v === 0 || v === "");
  const pki = on(get("pki.enabled"));
  return {
    registryKey: get("supervisor.registry.key"),
    environment: get("supervisor.registry.environment"),
    ledgerDir: get("supervisor.ledger.mountPath"),
    account: get("supervisor.account.name"),
    accountKey: get("supervisor.account.key"),
    accountRevision: get("supervisor.account.revision"),
    extraAccounts: asList(get("supervisor.extraAccounts")) as { name: string; revision: string }[],
    accountRecord: get("supervisor.accountRecord") === true,
    accountSwitching: get("supervisor.accountSwitching") === true,
    signingKey: get("supervisor.signingKey.key"),
    pki,
    trust: pki && on(get("pki.trustBundlePem")),
    tlsSecret: pki ? "olive-tls" : get("supervisor.tls.secretName") || undefined,
    externalSecrets: switchValue ?? switchOn(layers),
    test: { jobs: get("supervisor.test.jobs"), frontDoor: get("supervisor.test.frontDoor") },
    frontDoor: { live: on(get("frontDoor.live")), namespace: get("frontDoor.namespace"), v2Key: get("supervisor.v2SigningKey.key") },
    sessionTarget: get("session.supervisorTarget") === true,
    workerExecutors: get("workerExecutors.enabled"),
    author: get("author.enabled") === true ? Object.fromEntries(Object.entries(AUTHOR_ENV_VALUES).map(([name, path]) => [name, String(get(path))])) : undefined,
    reviewer: get("reviewer.enabled") === true,
    review: get("reviewer.assign") === true ? Object.fromEntries(Object.entries(REVIEW_ENV_VALUES).map(([name, path]) => [name, String(get(path))])) : undefined,
    pullReview: get("reviewer.pulls.assign") === true ? Object.fromEntries(Object.entries(PULL_REVIEW_ENV_VALUES).map(([name, path]) => [name, String(get(path))])) : undefined,
    reader: get("reader.assign") === true ? Object.fromEntries(Object.entries(READER_ENV_VALUES).map(([name, path]) => [name, String(get(path))])) : undefined,
    ledgerCopy: on(get("ledgerCopy.enabled")),
    diagnosis: get("diagnosis.enabled") === true ? Object.fromEntries(Object.entries(DIAGNOSIS_ENV_VALUES).map(([name, path]) => [name, String(get(path))])) : undefined,
    memo: { ...(get("memo.keep") === "off" ? {} : { OLIVE_MEMO_KEEP: String(get("memo.keep")) }), ...(get("memo.search") === true ? { OLIVE_SEARCH_MEMORY: "on" } : {}) },
    replyStart: get("replyStart.send") === true,
    cardPaths: get("author.cardPaths") === true,
    changeNotes: get("author.changeNotes") === true,
    knowledge: get("knowledge.search") === true,
    learn: get("learn.keep") === true,
  };
}
function supervisorTable(v: SupValues) {
  // 감독 env·마운트와 init 마운트는 값 그대로, init env는 차트처럼 clean한 경로 + "/" + subPath다(진입점은 정규화된 절대 경로만 받는다).
  const ledgerDir = String(v.ledgerDir);
  const env: Record<string, string | undefined> = {
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_LEDGER_DIR: ledgerDir,
    OLIVE_SIGNING_KEY_DIR: "/run/olive/signing",
    OLIVE_ACCOUNTS_DIR: "/run/olive/accounts",
    OLIVE_TLS_DIR: SUP_TLS_DIR,
    OLIVE_TRUST_DIR: SUP_TRUST_DIR,
    OLIVE_REGISTRY_FILE: "/run/olive/registry/registry.json",
    OLIVE_ENVIRONMENT: String(v.environment),
    OLIVE_TARGETS: JSON.stringify([...SUP_TARGET_ROWS.filter((r) => executorOn(v.workerExecutors, r.target)), ...(v.sessionTarget ? [SUP_SESSION_ROW] : []), ...(v.author ? [SUP_AUTHOR_ROW] : []), ...(v.reviewer ? [SUP_REVIEWER_ROW] : [])]),
    OLIVE_POLICY_REVISION: undefined,
    OLIVE_RESULT_DIR: SUP_RESULT_DIR,
    OLIVE_ACCOUNT_NAME: String(v.account),
    // 판이 비면 이름째 없어야 한다(templates/supervisor-deployment.yaml은 with로 감싼다).
    ...(v.accountRevision === undefined || v.accountRevision === null || v.accountRevision === "" ? {} : { OLIVE_ACCOUNT_REVISION: String(v.accountRevision) }),
    ...(v.extraAccounts.length > 0
      ? { OLIVE_ACCOUNT_REVISIONS: JSON.stringify(sortKeys(Object.fromEntries(v.extraAccounts.map((a) => [a.name, a.revision])))), OLIVE_ACCOUNT_REGISTRY_FILE: `${SUP_ACCOUNT_REGISTRY_DIR}/${SUP_ACCOUNT_REGISTRY_KEY}` }
      : {}),
    ...(v.accountRecord ? { OLIVE_ACCOUNT_RECORD: "on" } : {}),
    ...(v.accountSwitching ? { OLIVE_ACCOUNT_SWITCHING: "on" } : {}),
    OLIVE_PROFILE_REVISIONS: undefined,
    // 실제 현관 넷(frontDoor.live일 때만, templates/supervisor-deployment.yaml). 꺼진 렌더에서는 표 밖이라 위반이다.
    ...(v.frontDoor.live
      ? { OLIVE_LIVE_FRONTDOOR: "on", OLIVE_FRONTDOOR_NAMESPACE: String(v.frontDoor.namespace), OLIVE_FRONTDOOR_KEY_FILE: SUP_FRONT_DOOR_KEY_FILE, OLIVE_V2_SIGNING_KEY_FILE: SUP_V2_KEY_FILE }
      : {}),
    // 값은 olive-ledger-copy가 사본 ns와 대조한다(원인 하나에 위반 하나).
    ...(v.ledgerCopy ? { OLIVE_LEDGER_COPY_NAMESPACE: undefined } : {}),
    // 감독이 받는 꼴과 서로의 짝은 olive-diagnosis가 본다.
    ...v.diagnosis,
    // 감독이 받는 꼴은 olive-author, olive-reader, olive-reviewer가 본다.
    ...v.author,
    ...v.reader,
    ...v.review,
    ...v.pullReview,
    ...v.memo,
    ...(v.replyStart ? { OLIVE_REPLY_START: "on" } : {}),
    ...(v.cardPaths ? { OLIVE_CARD_PATHS: "on" } : {}),
    ...(v.changeNotes ? { OLIVE_CHANGE_NOTES: "on" } : {}),
    ...(v.knowledge ? { OLIVE_KNOWLEDGE: "on" } : {}),
    ...(v.learn ? { OLIVE_LEARN: "on" } : {}),
  };
  const mounts: Record<string, unknown>[] = [
    { name: "ledger", mountPath: ledgerDir, readOnly: false },
    { name: "ledger", mountPath: SUP_RESULT_DIR, readOnly: false, subPath: SUP_RESULT_SUBPATH },
    { name: "registry", mountPath: "/run/olive/registry", readOnly: true },
    { name: "signing", mountPath: "/run/olive/signing", readOnly: true },
    { name: "account", mountPath: `/run/olive/accounts/${v.account}`, readOnly: true },
    ...v.extraAccounts.map((a) => ({ name: `account-${a.name}`, mountPath: `/run/olive/accounts/${a.name}`, readOnly: true })),
    ...(v.extraAccounts.length > 0 ? [{ name: "accounts-registry", mountPath: SUP_ACCOUNT_REGISTRY_DIR, readOnly: true }] : []),
    ...(v.tlsSecret ? [{ name: "tls", mountPath: SUP_TLS_DIR, readOnly: true }] : []),
    ...(v.trust ? [{ name: "trust", mountPath: SUP_TRUST_DIR, readOnly: true }] : []),
    ...(v.frontDoor.live ? [{ name: "v2-signing", mountPath: SUP_V2_KEY_DIR, readOnly: true }] : []),
    // 관리 소켓 /tmp/olive-admin.sock 자리(O09 켜기 전 목록 (22)). 쓰기 가능해야 감독이 듣는다. olive-supervisor-admin 머리 주석.
    { name: "tmp", mountPath: "/tmp", readOnly: false },
  ];
  const tlsItems = v.pki ? { items: [{ key: "tls.crt", path: "tls.crt" }, { key: "tls.key", path: "tls.key" }] } : {};
  const volumes: Record<string, unknown>[] = [
    { name: "ledger", persistentVolumeClaim: { claimName: "ledger" } },
    { name: "signing", secret: { secretName: "olive-signing-key", defaultMode: SUP_SECRET_MODE, items: [{ key: v.signingKey, path: "supervisor-signing.key" }] } },
    { name: "registry", secret: { secretName: "olive-registry", defaultMode: SUP_SECRET_MODE, items: [{ key: v.registryKey, path: "registry.json" }] } },
    { name: "account", secret: { secretName: `olive-account-${v.account}`, defaultMode: SUP_SECRET_MODE } },
    ...v.extraAccounts.map((a) => ({ name: `account-${a.name}`, secret: { secretName: `olive-account-${a.name}`, defaultMode: SUP_SECRET_MODE } })),
    ...(v.extraAccounts.length > 0 ? [{ name: "accounts-registry", configMap: { name: SUP_ACCOUNT_REGISTRY, defaultMode: SUP_TRUST_MODE } }] : []),
    ...(v.tlsSecret ? [{ name: "tls", secret: { secretName: v.tlsSecret, defaultMode: SUP_SECRET_MODE, ...tlsItems } }] : []),
    ...(v.trust ? [{ name: "trust", configMap: { name: "olive-trust", defaultMode: SUP_TRUST_MODE } }] : []),
    ...(v.frontDoor.live ? [{ name: "v2-signing", secret: { secretName: SUP_V2_KEY_SECRET, defaultMode: SUP_SECRET_MODE, items: [{ key: v.frontDoor.v2Key, path: SUP_V2_KEY_NAME }] } }] : []),
    { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
  ];
  const data = (secretKey: unknown, key: unknown) => [{ secretKey, remoteRef: { key } }];
  const externalSecrets: Record<string, unknown> = {
    "olive-signing-key": { store: SUP_STORE_REF, target: "olive-signing-key", data: data(v.signingKey, v.signingKey) },
    "olive-registry": { store: SUP_STORE_REF, target: "olive-registry", data: data(v.registryKey, v.registryKey) },
    ...Object.fromEntries([String(v.account), ...v.extraAccounts.map((a) => a.name)].map((name) => [`olive-account-${name}`, { store: SUP_STORE_REF, target: `olive-account-${name}`, data: [v.accountKey, "TOKEN_ISSUE"].flatMap((k) => data(k, `/bot-accounts/${name}/${k}`)) }])),
    ...(v.frontDoor.live ? { [SUP_V2_KEY_SECRET]: { store: SUP_STORE_REF, target: SUP_V2_KEY_SECRET, data: data(v.frontDoor.v2Key, v.frontDoor.v2Key) } } : {}),
  };
  const init = {
    env: [{ name: "OLIVE_RESULT_DIR", value: `${normPath(ledgerDir)}/${SUP_RESULT_SUBPATH}` }],
    mounts: [{ name: "ledger", mountPath: ledgerDir, readOnly: false }],
  };
  return { env, mounts, volumes, externalSecrets, init };
}
// 감독 파드의 컨테이너 구성이 표(일반 supervisor 하나, init result-dir 하나, 임시 없음)와 같은지. olive-supervisor-admin도 이 조건으로 건너뛴다.
function supervisorPodShape(spec: any): boolean {
  const names = (list: any[] | undefined) => (list ?? []).map((c) => String(c?.name));
  return same(names(spec.containers), [SUPERVISOR_CONTAINER]) && same(names(spec.initContainers), [SUP_INIT_CONTAINER]) && (spec.ephemeralContainers ?? []).length === 0;
}
// 두 목록(JSON 문자열)의 차이. 중복도 센다.
function listDiff(got: string[], want: string[]): { missing: string[]; extra: string[] } {
  const rest = [...got];
  const missing: string[] = [];
  for (const w of want) {
    const i = rest.indexOf(w);
    if (i >= 0) rest.splice(i, 1);
    else missing.push(w);
  }
  return { missing, extra: rest };
}
function checkSupervisorEnv(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>): Violation[] {
  const out: Violation[] = [];
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (!sup) return out;
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    const deps = group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    // 없거나 둘 이상이면 olive-chart-targets·olive-executor-split이 낸다.
    if (deps.length !== 1) continue;
    const podWhere = id(deps[0]);
    const values = supervisorValues(origin, deployed, keySwitch);
    if (!values) continue;
    const want = supervisorTable(values);
    const spec = podSpec(deps[0].obj) ?? {};
    // 계정의 자격이 감독 밖에 닿는 길. 파드 모양이 표와 달라도 본다.
    for (const d of group) {
      if (d === deps[0]) continue;
      const pod = podSpec(d.obj);
      if (pod && JSON.stringify(pod).includes(`"olive-account-`)) out.push({ rule: "olive-supervisor-env", where: id(d), message: "감독이 아닌 파드가 계정의 Secret(olive-account-*)을 쓴다. 계정의 자격은 감독 컨테이너에만 붙인다" });
      if (d.obj.kind === "ExternalSecret" && nsOf(d) !== sup.namespace && JSON.stringify(d.obj.spec ?? {}).includes('"/bot-accounts/')) out.push({ rule: "olive-supervisor-env", where: id(d), message: `감독 ns ${sup.namespace} 밖의 ExternalSecret이 계정별 원본(/bot-accounts/)을 절대 키로 읽는다` });
    }
    // 등록 설정과 그 지문. 지문이 없으면 등록이 바뀌어도 감독이 옛 등록으로 돈다.
    {
      const maps = group.filter((d) => d.obj.kind === "ConfigMap" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUP_ACCOUNT_REGISTRY);
      const wantMaps = values.extraAccounts.length > 0 ? 1 : 0;
      const text = maps[0]?.obj.data?.[SUP_ACCOUNT_REGISTRY_KEY];
      const wantMark = wantMaps === 1 && isString(text) ? createHash("sha256").update(text).digest("hex") : undefined;
      const mark = deps[0].obj.spec?.template?.metadata?.annotations?.[SUP_ACCOUNT_REGISTRY_MARK];
      if (maps.length !== wantMaps) out.push({ rule: "olive-supervisor-env", where: podWhere, message: `계정 등록 설정 ConfigMap ${SUP_ACCOUNT_REGISTRY}가 ${maps.length}개다(기대 ${wantMaps}. supervisor.extraAccounts가 있을 때만 하나다)` });
      else if (mark !== wantMark) out.push({ rule: "olive-supervisor-env", where: podWhere, message: `감독 파드의 ${SUP_ACCOUNT_REGISTRY_MARK}(${show(mark)})가 등록 설정의 sha256(${show(wantMark)})이 아니다. 등록이 바뀌어도 감독이 다시 뜨지 않는다` });
    }
    const names = (list: any[] | undefined) => (list ?? []).map((c) => String(c?.name));
    if (!supervisorPodShape(spec)) {
      out.push({
        rule: "olive-supervisor-env",
        where: podWhere,
        message: `감독 파드 구성이 일반 컨테이너 ${SUPERVISOR_CONTAINER} 하나, init ${SUP_INIT_CONTAINER} 하나(임시 컨테이너 없음)가 아니다(일반 ${JSON.stringify(names(spec.containers))}, init ${JSON.stringify(names(spec.initContainers))}, 임시 ${(spec.ephemeralContainers ?? []).length}개). 감독 전용 Secret(서명 키·계정·등록표·TLS)을 받는 컨테이너는 감독 하나이고 init은 결과 폴더 준비만 한다`,
      });
      continue;
    }
    const c = spec.containers[0];
    // init(결과 폴더 준비). 칸마다 표와 견주고 위반은 init 자리로 낸다.
    {
      const init = spec.initContainers[0];
      const iw = `${podWhere} container ${SUP_INIT_CONTAINER}`;
      const ipush = (message: string) => out.push({ rule: "olive-supervisor-env", where: iw, message });
      const extra = Object.keys(init ?? {}).filter((k) => !SUP_INIT_KEYS.includes(k) && k !== "restartPolicyRules");
      if (extra.length > 0) ipush(`init에 표 밖 칸 ${JSON.stringify(extra)}이 있다(허용 칸: ${SUP_INIT_KEYS.join("·")}. envFrom·args는 표 밖 입력이고, restartPolicy Always면 상시 실행 init이라 실효 limits가 감독 limits를 넘는다)`);
      if (init.image !== c.image) ipush(`init 이미지(${show(init.image)})가 감독 이미지(${show(c.image)})와 다르다. 결과 폴더 검사와 감독의 결과 보관소는 같은 판이어야 한다`);
      if (!same(init.command, SUP_INIT_COMMAND)) ipush(`init command(${show(init.command)})가 결과 폴더 준비 진입점 ${show(SUP_INIT_COMMAND)}이 아니다`);
      const ienv: any[] = Array.isArray(init.env) ? init.env : [];
      if (!same(ienv.map((x) => x?.name), want.init.env.map((x) => x.name))) ipush(`init env 이름(${show(ienv.map((x) => x?.name))})이 표의 ${show(want.init.env.map((x) => x.name))} 하나가 아니다`);
      else {
        const list = envOf(init, "OLIVE_RESULT_DIR");
        const v = plainOne(list);
        if (v !== want.init.env[0].value) ipush(`init env OLIVE_RESULT_DIR(${envValues(list)})가 장부 마운트 + 결과 subPath ${show(want.init.env[0].value)} 하나가 아니다(감독의 결과 마운트와 같은 폴더여야 한다. valueFrom은 받지 않는다)`);
      }
      if (!same(init.securityContext, SUP_INIT_SECURITY)) ipush(`init securityContext(${show(init.securityContext)})가 차트 olive.containerSecurity ${show(SUP_INIT_SECURITY)} 그대로가 아니다(uid·gid는 파드 값이어야 결과 폴더 소유가 감독과 같다)`);
      if (!same(init.resources, c.resources)) ipush(`init resources(${show(init.resources)})가 감독 컨테이너(${show(c.resources)})와 다르다. 파드 실효 limits는 max(일반 합, 가장 큰 init)이고 olive-limits는 감독 limits다`);
      const imounts: any[] = Array.isArray(init.volumeMounts) ? init.volumeMounts : [];
      const icanon = (m: any) => JSON.stringify(sortKeys({ ...m, readOnly: m?.readOnly === undefined ? false : m.readOnly }));
      const imDiff = listDiff(imounts.map(icanon), want.init.mounts.map(icanon));
      if (imDiff.missing.length > 0 || imDiff.extra.length > 0) {
        ipush(`init 마운트가 표와 다르다: 빠짐 [${imDiff.missing.join(", ")}], 표 밖 [${imDiff.extra.join(", ")}](장부 PVC 뿌리를 쓰기로 한 번, subPath·다른 칸 없음. Secret·/tmp는 붙이지 않는다)`);
      }
    }
    const where = `${podWhere} container ${SUPERVISOR_CONTAINER}`;
    const push = (message: string) => out.push({ rule: "olive-supervisor-env", where, message });
    // env.
    if (c.envFrom !== undefined) push(`envFrom(${show(c.envFrom)})이 있다. 감독 env는 표의 이름만 값으로 받는다`);
    const envNames: string[] = (c.env ?? []).map((x: any) => x?.name);
    const wantNames = Object.keys(want.env);
    const missingEnv = wantNames.filter((n) => !envNames.includes(n));
    // 시험 값 둘은 켤 때만 있고 olive-test-values가 본다. 이름의 대소문자 변형은 여기서 표 밖으로 걸린다.
    const extraEnv = [...new Set(envNames.filter((n) => !wantNames.includes(n) && !TEST_ENV_NAMES.includes(n)))];
    if (missingEnv.length > 0 || extraEnv.length > 0) {
      push(`env 이름이 감독 표(진입점 필수 열한 개와 배정 값 OLIVE_ACCOUNT_NAME·OLIVE_PROFILE_REVISIONS, 계정 판이 있으면 OLIVE_ACCOUNT_REVISION, 더한 계정이 있으면 OLIVE_ACCOUNT_REVISIONS·OLIVE_ACCOUNT_REGISTRY_FILE, 적기 켬이면 OLIVE_ACCOUNT_RECORD, 계정 바꾸기 켬이면 OLIVE_ACCOUNT_SWITCHING, 현관 켬이면 실제 현관 넷, 장부 사본 켬이면 OLIVE_LEDGER_COPY_NAMESPACE, 진단 켬이면 OLIVE_DIAGNOSIS_* 일곱, 작성 켬이면 OLIVE_AUTHOR_* 둘, 메모 보관이 off가 아니면 OLIVE_MEMO_KEEP, 지난 일 찾기 켬이면 OLIVE_SEARCH_MEMORY, 시작 알림의 목적 켬이면 OLIVE_REPLY_START, 확인 카드로 물을 보호 파일 켬이면 OLIVE_CARD_PATHS, 고친 내용을 답에 넣기 켬이면 OLIVE_CHANGE_NOTES, 병합된 지식 글 찾기 켬이면 OLIVE_KNOWLEDGE, 대화에서 배우기 켬이면 OLIVE_LEARN. 시험 값 둘 제외)와 다르다: 빠짐 ${JSON.stringify(missingEnv)}, 표 밖 ${JSON.stringify(extraEnv)}`);
    }
    for (const [name, wantValue] of Object.entries(want.env)) {
      const list = envOf(c, name);
      if (list.length === 0) continue;
      if (list.length > 1) {
        push(`env ${name}가 ${list.length}번 있다(값 ${envValues(list)}). 하나여야 한다`);
        continue;
      }
      const v = plainOne(list);
      if (v === undefined) push(`env ${name}이 valueFrom 없는 문자열 값이 아니다(${show(list[0])})`);
      else if (wantValue !== undefined && v !== wantValue) push(`env ${name}(${show(v)})이 표의 값 ${show(wantValue)}과 다르다(이 렌더에 넣은 값에서 얻은 기대 값이다)`);
    }
    // 볼륨. 같은 이름이 둘이면 쿠버네티스가 거부하므로 합치기 전에 센다. 빠진 볼륨의 마운트는 볼륨 쪽 위반 하나로 낸다(원인 하나에 위반 하나).
    const vols: any[] = spec.volumes ?? [];
    const volDiff = listDiff(names(vols), want.volumes.map((v) => String(v.name)));
    if (volDiff.missing.length > 0 || volDiff.extra.length > 0) {
      push(`볼륨 이름이 감독 표와 다르다: 빠짐 ${JSON.stringify(volDiff.missing)}, 표 밖 또는 중복 ${JSON.stringify(volDiff.extra)}(TLS는 pki 켬 또는 supervisor.tls.secretName, 신뢰는 pki 켬과 묶음이 있을 때 필요하다)`);
    }
    for (const w of want.volumes) {
      const got = vols.filter((v) => v?.name === w.name);
      if (got.length === 1 && !same(got[0], w)) {
        push(`볼륨 ${w.name}(${show(got[0])})이 표의 ${show(w)}와 다르다(Secret 이름은 생산자 ExternalSecret의 target, items의 key는 그 Secret 키, path는 진입점이 읽는 파일 이름, 모드는 십진 표기다. 장부는 PVC ledger다)`);
      }
    }
    // 마운트.
    const mounts: any[] = c.volumeMounts ?? [];
    for (const m of mounts) {
      for (const k of Object.keys(m ?? {})) {
        if (!SUP_MOUNT_KEYS.includes(k)) push(`마운트 ${String(m?.name)}(${show(m?.mountPath)})에 ${k}(${show(m[k])})를 두지 않는다(허용 칸: name·mountPath·readOnly, subPath는 결과 마운트의 results만. 다른 칸은 폴더 자리를 바꾸거나 필수 파일을 가린다)`);
      }
      if (m?.readOnly !== undefined && typeof m.readOnly !== "boolean") push(`마운트 ${String(m?.name)}의 readOnly(${show(m.readOnly)})가 불리언이 아니다(쿠버네티스는 yes·on 같은 값을 true로 읽어 CI와 실제가 갈린다)`);
    }
    const canon = (m: any) => JSON.stringify(sortKeys({ name: m?.name, mountPath: m?.mountPath, readOnly: m?.readOnly === undefined ? false : m.readOnly, ...(m?.subPath === undefined ? {} : { subPath: m.subPath }) }));
    const skip = new Set(volDiff.missing);
    const mountDiff = listDiff(mounts.filter((m) => !skip.has(String(m?.name))).map(canon), want.mounts.filter((m) => !skip.has(String(m.name))).map(canon));
    if (mountDiff.missing.length > 0 || mountDiff.extra.length > 0) {
      push(`마운트가 감독 표와 다르다: 빠짐 [${mountDiff.missing.join(", ")}], 표 밖 [${mountDiff.extra.join(", ")}](readOnly 생략은 false다. 결과 폴더는 쓰기, Secret·신뢰는 읽기 전용이다)`);
    }
    // 생산자.
    if (values.externalSecrets) {
      const ess = group.filter((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === sup.namespace);
      const esDiff = listDiff(ess.map((d) => String(d.obj.metadata?.name)), Object.keys(want.externalSecrets));
      if (esDiff.missing.length > 0 || esDiff.extra.length > 0) {
        out.push({ rule: "olive-supervisor-env", where: podWhere, message: `ns ${sup.namespace}의 ExternalSecret이 감독 표와 다르다: 빠짐 ${JSON.stringify(esDiff.missing)}, 표 밖 또는 중복 ${JSON.stringify(esDiff.extra)}` });
      }
      for (const [name, w] of Object.entries(want.externalSecrets)) {
        const got = ess.filter((d) => d.obj.metadata?.name === name);
        if (got.length !== 1) continue;
        const s = got[0].obj.spec ?? {};
        const g = { store: s.secretStoreRef, target: s.target?.name, data: s.data, dataFrom: s.dataFrom };
        if (!same(g, w)) out.push({ rule: "olive-supervisor-env", where: id(got[0]), message: `ExternalSecret ${name}의 store·target·data(${show(g)})가 표의 ${show(w)}와 다르다(감독 볼륨이 읽는 Secret 이름·키와 생산자가 어긋나면 그 Secret이 없어 감독이 마운트 단계에서 멈춘다)` });
      }
    }
  }
  return out;
}

// 역할 프로필과 감독의 기대 revision(ukyi-app/olive README "작업자 실행기 진입점"·"감독 진입점 › 환경", src/supervisor/runtime/assign-policy.md).
// 실행기 제어는 OLIVE_PROFILE_FILE의 JSON을 기동 때 읽고(꼴이 틀리면 82) 그 revision으로 인사한다. 감독은 OLIVE_PROFILE_REVISIONS(역할 →
// revision)와 견주어 다르면 그 실행기에 배정하지 않는다(꼴이 틀리면 91). 차트는 두 값을 한 helper에서 만들지만 렌더마다 두 문서를 그대로 대조한다:
//   - 실행기 대상마다 그 ns의 ConfigMap olive-role-profile이 정확히 하나, data는 profile.json 하나(binaryData 없음).
//   - profile.json은 olive parseProfile·fixProfile이 받는 꼴이다: 칸 일곱 그대로, role은 그 실행기의 OLIVE_ROLE, revision은 계약 v1 꼴, program·cwd는
//     절대 경로, argv는 글 목록(256개 이하), env는 글 값 맵(128개 이하, 이름 [A-Z_][A-Z0-9_]{0,63}, credentialEnv와 다름), credentialEnv도 같은
//     이름 꼴, 글에 NUL 없음. 대리 링크 틀 크기(65,536바이트)는 olive 인코더로만 잴 수 있어 보지 않는다(넘으면 실행기가 82로 끝난다).
//   - 감독 OLIVE_PROFILE_REVISIONS는 olive profileRevisionsFromEnv가 받는 꼴(JSON 객체, v1 역할 이름 키, 계약 v1 revision 값, 거듭된 칸 없음)이고,
//     칸은 실행기들의 OLIVE_ROLE 집합과 같고 값은 그 실행기 프로필의 revision이다.
//   - 위가 모두 맞으면 값이 모두 같다: 감독은 기대 revision을 하나만 쓰고 칸마다 다르면 모든 배정을 보류한다(assign-policy.md "함정").
//     역할마다 견주는 olive 판이 나오면 그 PR이 이 줄을 푼다.
// env가 없거나 거듭되거나 valueFrom이면 olive-supervisor-env가, 마운트·볼륨·OLIVE_PROFILE_FILE은 olive-executor-split이 낸다(원인 하나에 진단 하나).
// 프로필 쪽이 틀리면 감독 값과의 대조는 건너뛴다(같은 이유). 파드 템플릿의 checksum/role-profile은 렌더 시험(roleProfileRenderTest)이 본다.
const ROLE_PROFILE_RULE = "olive-role-profile";
const PROFILE_FIELDS = ["argv", "credentialEnv", "cwd", "env", "program", "revision", "role"];
// 있어도 되고 없어도 되는 칸. 있으면 이 값만 받는다(olive parseProfile).
const PROFILE_STDIN = "brief";
const PROFILE_INPUT_FILES = ["bundle", "bundle_or_pull_request"];
const PROFILE_ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const PROFILE_MAX_ARGV = 256;
const PROFILE_MAX_ENV = 128;
// profile.json 하나의 문제 목록과, 문제가 없으면 그 revision.
function profileProblems(text: unknown, role: unknown): { revision?: string; problems: string[] } {
  if (!isString(text)) return { problems: [`${PROFILE_KEY}가 없거나 글이 아니다`] };
  let p: any;
  try {
    p = JSON.parse(text);
  } catch {
    return { problems: [`${PROFILE_KEY}가 JSON이 아니다(실행기는 82로 끝난다)`] };
  }
  if (!isMapValue(p)) return { problems: [`${PROFILE_KEY}가 JSON 객체가 아니다(실행기는 82로 끝난다)`] };
  const problems: string[] = [];
  const keys = Object.keys(p).sort();
  if (p.stdin !== undefined && p.stdin !== PROFILE_STDIN) problems.push(`stdin(${show(p.stdin)})이 "${PROFILE_STDIN}"가 아니다. 실행기는 다른 값이면 82로 끝난다`);
  if (p.artifact !== undefined && !(p.artifact === "bytes" && role === "code_author")) problems.push(`artifact(${show(p.artifact)})는 역할 code_author의 "bytes"만 받는다. 실행기는 아니면 82로 끝난다`);
  if (p.inputFile !== undefined && !(PROFILE_INPUT_FILES.includes(p.inputFile) && role === "pr_review" && p.stdin === PROFILE_STDIN)) problems.push(`inputFile(${show(p.inputFile)})은 역할 pr_review의 ${PROFILE_INPUT_FILES.map((n) => `"${n}"`).join("·")}만, stdin "${PROFILE_STDIN}"와 함께만 받는다. 실행기는 아니면 82로 끝난다`);
  if (!same(keys.filter((k) => k !== "stdin" && k !== "artifact" && k !== "inputFile"), PROFILE_FIELDS)) problems.push(`칸이 ${PROFILE_FIELDS.join("·")} 일곱 그대로가 아니다(${keys.join("·")}). 실행기는 칸이 빠지거나 stdin 밖의 칸이 더 있으면 82로 끝난다`);
  if (p.role !== role) problems.push(`role(${show(p.role)})이 그 실행기의 OLIVE_ROLE(${show(role)})이 아니다. 실행기는 다르면 82로 끝난다`);
  if (!isString(p.revision) || !POLICY_REVISION.test(p.revision)) problems.push(`revision(${show(p.revision)})이 계약 v1 revision 꼴이 아니다`);
  for (const k of ["program", "cwd"]) if (!isString(p[k]) || !p[k].startsWith("/")) problems.push(`${k}(${show(p[k])})가 절대 경로가 아니다(실행기는 PATH로 찾지 않는다)`);
  const argvOk = Array.isArray(p.argv) && p.argv.every(isString);
  if (!argvOk) problems.push(`argv(${show(p.argv)})가 글 목록이 아니다`);
  else if (p.argv.length > PROFILE_MAX_ARGV) problems.push(`argv가 ${p.argv.length}개다(대리 링크는 ${PROFILE_MAX_ARGV}개까지 싣는다)`);
  const envOk = isMapValue(p.env) && Object.values(p.env).every(isString);
  if (!envOk) problems.push(`env(${show(p.env)})가 글 값의 맵이 아니다`);
  else {
    const names = Object.keys(p.env);
    if (names.length > PROFILE_MAX_ENV) problems.push(`env가 ${names.length}개다(대리 링크는 ${PROFILE_MAX_ENV}개까지 싣는다)`);
    const bad = names.filter((n) => !PROFILE_ENV_NAME.test(n));
    if (bad.length > 0) problems.push(`env 이름 ${bad.join("·")}가 ${PROFILE_ENV_NAME.source} 꼴이 아니다`);
    if (isString(p.credentialEnv) && names.includes(p.credentialEnv)) problems.push(`env에 자격 이름 ${p.credentialEnv}가 있다(자격 값은 그 이름 하나에만 들어간다, olive fixProfile)`);
  }
  if (!isString(p.credentialEnv) || !PROFILE_ENV_NAME.test(p.credentialEnv)) problems.push(`credentialEnv(${show(p.credentialEnv)})가 ${PROFILE_ENV_NAME.source} 꼴의 이름이 아니다`);
  const texts = [p.program, p.cwd, ...(argvOk ? p.argv : []), ...(envOk ? Object.values(p.env) : [])].filter(isString);
  if (texts.some((s) => s.includes("\0"))) problems.push("program·cwd·argv·env 값에 NUL이 있다");
  return problems.length === 0 ? { revision: p.revision, problems } : { problems };
}
// 감독 OLIVE_PROFILE_REVISIONS를 olive profileRevisionsFromEnv처럼 읽는다. 감독이 받지 않는 꼴이면 그 이유(감독은 91로 끝난다).
function profileRevisionsOf(raw: string): Record<string, string> | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "JSON이 아니다";
  }
  if (!isMapValue(parsed)) return "JSON 객체가 아니다";
  const entries = Object.entries(parsed as object);
  for (const [role, revision] of entries) {
    if (!V1_ROLES.has(role)) return `${role}은 v1 역할 이름이 아니다`;
    if (!isString(revision) || !POLICY_REVISION.test(revision)) return `역할 ${role}의 값(${show(revision)})이 계약 v1 revision 꼴이 아니다`;
  }
  // 함정: JSON.parse는 거듭된 칸의 앞 값을 조용히 버린다. olive처럼 원문의 문자열 토큰 수가 칸 수의 두 배인지 본다.
  if ((raw.match(/"(?:[^"\\]|\\.)*"/g) ?? []).length !== entries.length * 2) return "거듭된 칸이 있다(JSON.parse가 앞 값을 버려 틀린 값이 지나간다)";
  return Object.fromEntries(entries) as Record<string, string>;
}
function checkRoleProfile(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: ROLE_PROFILE_RULE, where, message });
  const mine = targets.filter((t) => t.declaredBy === OLIVE_CHART && OLIVE_KINDS.has(t.kind));
  const sup = mine.find((t) => t.kind === "supervisor");
  const executors = mine.filter((t) => t.kind === "executor");
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    // 대상 → 꼴이 맞는 프로필의 revision. 하나라도 틀리면 감독 값과의 대조는 건너뛴다.
    const revisions = new Map<Target, string>();
    // 대상 → 그 실행기 제어가 받는 OLIVE_ROLE(렌더된 값). 실행기가 프로필과 견주는 것은 이 값이다. 그 값이 없거나 대상 표의 role과 다르면
    // olive-executor-split(렌더)·olive-targets(표)가 내므로 그 대상은 건너뛴다(원인 하나에 진단 하나).
    const roleOf = new Map<Target, string>();
    let profilesOk = true;
    // 렌더 값으로 끈 작업자 실행기는 실행기가 없는 것이 정상이라 건너뛴다. 그러면 남은 실행기의 역할 집합(끄면 빈 집합)과 감독 값을 그대로
    // 대조해, 끈 실행기의 프로필 칸이 감독에 남은 것을 잡는다. 값을 읽지 못한 렌더(소유 Application 누락)는 끔으로 보지 않는다.
    const get = renderValues(origin, deployed)?.get;
    for (const t of executors) {
      if (get !== undefined && targetOff(t, get)) continue;
      const deps = group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
      const exec = deps.length === 1 ? (podSpec(deps[0].obj)?.containers ?? []).find((x: any) => x?.name === EXECUTOR_CONTAINER) : undefined;
      const role = plainOne(envOf(exec, "OLIVE_ROLE"));
      if (role === undefined || role !== t.role) {
        profilesOk = false;
        continue;
      }
      roleOf.set(t, role);
      const cms = group.filter((d) => d.obj.kind === "ConfigMap" && nsOf(d) === t.namespace && d.obj.metadata?.name === PROFILE_CONFIGMAP);
      if (cms.length !== 1) {
        push(origin, `대상 ${t.id}의 ConfigMap ${t.namespace}/${PROFILE_CONFIGMAP}가 ${cms.length}개다(정확히 하나여야 한다. 없으면 실행기 볼륨이 붙지 않아 파드가 뜨지 않고, 둘이면 CI와 Argo CD가 다른 문서를 고른다)`);
        profilesOk = false;
        continue;
      }
      const where = id(cms[0]);
      const data = cms[0].obj.data ?? {};
      if (!same(Object.keys(data), [PROFILE_KEY]) || cms[0].obj.binaryData !== undefined) {
        push(where, `data가 ${PROFILE_KEY} 하나가 아니다(data ${show(Object.keys(data))}, binaryData ${show(cms[0].obj.binaryData === undefined ? undefined : Object.keys(cms[0].obj.binaryData))}). 실행기 볼륨은 그 키 하나만 붙인다`);
      }
      const r = profileProblems(data[PROFILE_KEY], role);
      for (const p of r.problems) push(where, `역할 프로필(대상 ${t.id}): ${p}`);
      if (r.revision === undefined) profilesOk = false;
      else revisions.set(t, r.revision);
    }
    if (!sup) continue;
    const deps = group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    if (deps.length !== 1) continue;
    const c = (podSpec(deps[0].obj)?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
    const raw = plainOne(envOf(c, "OLIVE_PROFILE_REVISIONS"));
    if (raw === undefined) continue;
    const where = `${id(deps[0])} container ${SUPERVISOR_CONTAINER}`;
    const parsed = profileRevisionsOf(raw);
    if (typeof parsed === "string") {
      push(where, `OLIVE_PROFILE_REVISIONS(${show(raw)})를 감독이 받지 않는다: ${parsed}(감독은 91로 끝난다)`);
      continue;
    }
    if (!profilesOk) continue;
    const roles = [...new Set(roleOf.values())].sort();
    const keys = Object.keys(parsed).sort();
    let matched = true;
    if (!same(keys, roles)) {
      push(where, `OLIVE_PROFILE_REVISIONS의 역할(${keys.join("·") || "없음"})이 실행기들의 OLIVE_ROLE(${roles.join("·") || "없음"})과 다르다. 칸이 없는 역할의 실행기에는 배정하지 않고, 실행기가 없는 역할의 칸은 쓰이지 않는다`);
      matched = false;
    }
    for (const [t, revision] of revisions) {
      const role = roleOf.get(t) ?? "";
      const want = parsed[role];
      if (want !== undefined && want !== revision) {
        push(where, `OLIVE_PROFILE_REVISIONS의 ${role}(${show(want)})이 실행기 ${t.id} 프로필의 revision(${show(revision)})과 다르다. 감독이 그 실행기의 인사를 기대값과 다르다고 보아 배정하지 않는다`);
        matched = false;
      }
    }
    if (!matched) continue;
    if (new Set(Object.values(parsed)).size > 1) {
      push(where, `역할 프로필 revision이 역할마다 다르다(${show(parsed)}). 감독은 기대 revision을 하나만 써서 칸마다 다르면 모든 배정을 보류한다(olive assign-policy.md "함정"). 실행기가 있는 역할의 revision을 하나로 맞춘다`);
    }
  }
  return out;
}

// 시험 클러스터 전용 감독 길 둘(D-98·D-101·D-109, olive README "시험 현관 대역"·"감독 관리 통로", O09 켜기 전 목록 (20)). 감독은
// OLIVE_TEST_JOBS=on이면 관리 통로의 시험 작업 넣기를 받고, OLIVE_TEST_FRONTDOOR=on이면 현관 대신 대역이 만든 정지 아님 기록·시험 소유자
// 입력을 장부에 쓴다. 감독은 어느 클러스터에서 도는지 모르므로 운영에서 꺼져 있음은 배포 값이 지킨다. 세 겹으로 막는다:
//   1. root 렌더: platform/root/templates/cluster-check.yaml이 vm 밖에서 켜거나, bool이 아니거나, 없는 키이거나, 대역만 켜면 렌더를 멈춘다
//      (CI의 render 단계와 Argo CD의 root sync가 함께 멈춘다).
//   2. 값 파일(checkTestValueFiles): 같은 규칙을 이 파서로 따로 본다. Helm(YAML 1.1)은 따옴표 없는 on·yes를 true로 읽고 Bun(YAML 1.2)은
//      문자열로 읽으므로, bool false와 없음 밖의 값은 모두 켬으로 본다. 차트 기본값(platform/olive/values.yaml)도 false여야 한다
//      (root는 true일 때만 넘겨, 기본값이 켬이면 모든 클러스터가 켜진다). root 공용 values.yaml도 클러스터마다 함께 읽는다.
//   3. 렌더(checkTestEnv): 시험 클러스터 밖의 배포 렌더(지금 root와 켠 root)에는 출처·컨테이너와 상관없이 OLIVE_TEST_로 시작하는 env가
//      없어야 하고(이름 대소문자를 가리지 않는다), olive Application이 시험 값을 넘기지 않아야 한다. 시험 클러스터와 차트 ci 렌더에서는
//      감독 env가 그 렌더의 값과 맞아야 한다(켬이면 "on" 하나, 끔이면 없음). 대역은 OLIVE_TEST_JOBS가 "on"일 때만이다(아니면 91).
//   4. 대역 이름(D-125): 감독은 OLIVE_ENVIRONMENT가 시험 클러스터 이름(OLIVE_TEST_FRONTDOOR_ENVIRONMENT)과 글자까지 같을 때만 대역을 받는다.
//      checkTestEnv도 대역을 켠 렌더(값 supervisor.test.frontDoor나 env OLIVE_TEST_FRONTDOOR가 꺼짐이 아님)에서 감독 env OLIVE_ENVIRONMENT가
//      정확히 그 이름 하나가 아니면 거절한다(감독·차트 CI 이중). 운영 렌더는 3이 시험 env부터 거절한다. 시험 클러스터 밖의 배포 렌더(지금 root와
//      켠 root)에서는 감독 env OLIVE_ENVIRONMENT가 그 이름과 글자까지 같으면 대역을 켜지 않았어도 거절한다(값 cluster.olive.registryEnvironment).
// 이 목록을 바꾸는 PR은 cluster-check.yaml의 "vm"도 함께 고친다.
export const OLIVE_TEST_CLUSTERS = ["vm"];
// ukyi-app/olive src/supervisor/frontdoor/test-double.ts TEST_FRONT_DOOR_ENVIRONMENT와 같아야 한다. 바꾸는 PR은 두 저장소와
// platform/root/values-vm.yaml cluster.olive.registryEnvironment를 함께 고친다. 어긋나면 감독이 91로 끝난다.
export const OLIVE_TEST_FRONTDOOR_ENVIRONMENT = "vm";
const OLIVE_TEST_RULE = "olive-test-values";
const TEST_KEYS = ["jobs", "frontDoor"] as const;
type TestKey = (typeof TEST_KEYS)[number];
const TEST_ENV: Record<TestKey, string> = { jobs: "OLIVE_TEST_JOBS", frontDoor: "OLIVE_TEST_FRONTDOOR" };
const TEST_ENV_NAMES = Object.values(TEST_ENV);
const TEST_ENV_LIKE = /^olive_test_/i;
// 없음과 bool false만 끔이다. 그 밖의 값(true, "on", "off", "false", 1, null)은 켬이거나 Helm과 이 파서가 다르게 읽을 수 있다.
const testOff = (v: unknown) => v === undefined || v === false;
const isMapValue = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);

export function checkTestValueFiles(
  clusters: string[] = clusterNames(),
  testClusters: string[] = OLIVE_TEST_CLUSTERS,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  rootValues: unknown = readValues("platform/root/values.yaml"),
  clusterValues: Record<string, unknown> = Object.fromEntries(clusters.map((c) => [c, readValues(`platform/root/values-${c}.yaml`)])),
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: OLIVE_TEST_RULE, where, message });
  const table = "tools/ci/olive.ts OLIVE_TEST_CLUSTERS";
  if (testClusters.includes("prod")) push(table, "운영(prod)이 시험 클러스터 목록에 있다. 시험 값은 운영에서 켜지 않는다(D-98·D-109)");
  for (const c of testClusters) if (!clusters.includes(c)) push(table, `값 파일이 없는 클러스터 ${c}가 시험 클러스터 목록에 있다`);
  for (const k of TEST_KEYS) {
    const v = getPath(chartValues, `supervisor.test.${k}`);
    if (v !== false) push(`${OLIVE_CHART}/values.yaml`, `supervisor.test.${k} 기본값은 false다(지금 ${show(v)}). root는 클러스터 값이 true일 때만 넘겨, 기본값이 켬이면 운영도 켜진다`);
  }
  const rootFile = "platform/root/values.yaml";
  // 파일마다 모양(맵, 키 둘)을 한 번 본다. 모양이 틀린 층의 값은 아래 켜짐 판정에 쓰지 않는다(원인 하나에 진단 하나).
  const shapeOk = (file: string, test: unknown): boolean => {
    if (test === undefined) return true;
    if (!isMapValue(test)) {
      push(file, `cluster.olive.test는 jobs·frontDoor를 가진 맵이다(지금 ${show(test)})`);
      return false;
    }
    const unknownKeys = Object.keys(test as object).filter((k) => !(TEST_KEYS as readonly string[]).includes(k));
    if (unknownKeys.length > 0) push(file, `cluster.olive.test에 없는 키 ${JSON.stringify(unknownKeys)}가 있다. 키는 jobs·frontDoor 둘뿐이다(대소문자 그대로, root는 다른 키를 읽지 않는다)`);
    return true;
  };
  const rootTest = getPath(rootValues, "cluster.olive.test");
  const rootOk = shapeOk(rootFile, rootTest);
  for (const c of clusters) {
    const file = `platform/root/values-${c}.yaml`;
    const own = getPath(clusterValues[c], "cluster.olive.test");
    if (!shapeOk(file, own)) continue;
    // Helm처럼 클러스터 값 파일이 공용 values.yaml을 덮는다. 위반은 값을 정한 파일에 낸다.
    const pick = (layer: unknown, k: TestKey) => (isMapValue(layer) && k in (layer as object) ? { set: true, v: (layer as any)[k] } : { set: false, v: undefined });
    const eff = Object.fromEntries(
      TEST_KEYS.map((k) => {
        const mine = pick(own, k);
        return [k, mine.set ? { v: mine.v, file } : { v: rootOk ? pick(rootTest, k).v : undefined, file: rootFile }];
      }),
    ) as Record<TestKey, { v: unknown; file: string }>;
    const isTest = testClusters.includes(c);
    for (const k of TEST_KEYS) {
      const { v, file: at } = eff[k];
      if (testOff(v)) continue;
      if (!isTest) push(at, `cluster.olive.test.${k}(지금 ${show(v)})를 ${c}에서 켤 수 없다. 시험 값은 시험 클러스터(${testClusters.join("·")})에서만 켠다. bool false와 없음 밖의 값은 모두 켬으로 본다(Helm은 따옴표 없는 on·yes도 true로 읽는다)`);
      else if (typeof v !== "boolean") push(at, `cluster.olive.test.${k}는 따옴표 없는 true 또는 false다(지금 ${show(v)}, ${c}). 문자열은 root가 켬으로 읽는다`);
    }
    if (isTest && eff.frontDoor.v === true && eff.jobs.v !== true) push(eff.frontDoor.file, `${c}: cluster.olive.test.frontDoor는 jobs와 함께만 켠다(jobs 지금 ${show(eff.jobs.v)}). 감독은 jobs가 on이 아닌데 대역이 on이면 운영 값으로 보고 91로 끝난다`);
  }
  return out;
}

function checkTestEnv(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>, testClusters: string[] = OLIVE_TEST_CLUSTERS): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: OLIVE_TEST_RULE, where, message });
  const isTest = (c: string | undefined) => c !== undefined && testClusters.includes(c);
  const seen = new Set<string>();
  const supTarget = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  for (const [render, docs] of Object.entries(deployed)) {
    for (const d of expand(docs).filter(deployedDoc)) {
      const c = sourceOf(d.origin).cluster;
      if (isTest(c)) continue;
      // 대역 이름(D-125)을 시험 클러스터 밖 감독이 가지면 그 감독은 시험 현관 대역을 받을 수 있는 이름으로 뜬다. 값 파일 주석만으로는 막지 못한다.
      if (supTarget && d.obj.kind === "Deployment" && nsOf(d) === supTarget.namespace && d.obj.metadata?.name === supTarget.deployment) {
        const ctr = (podSpec(d.obj)?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
        const list = ctr ? envOf(ctr, "OLIVE_ENVIRONMENT") : [];
        const key = `${c}|${id(d)}|OLIVE_ENVIRONMENT`;
        if (list.some((e: any) => e?.value === OLIVE_TEST_FRONTDOOR_ENVIRONMENT) && !seen.has(key)) {
          seen.add(key);
          push(`${render} ${id(d)} container ${SUPERVISOR_CONTAINER}`, `${c} 감독의 env OLIVE_ENVIRONMENT가 시험 클러스터 이름 ${JSON.stringify(OLIVE_TEST_FRONTDOOR_ENVIRONMENT)}다. 감독은 이 이름이면 시험 현관 대역을 받을 수 있다(D-125). 시험 클러스터(${testClusters.join("·")}) 밖에서는 이 이름을 쓰지 않는다. 값은 platform/root/values-${c}.yaml cluster.olive.registryEnvironment다`);
        }
      }
      const spec = podSpec(d.obj);
      for (const ctr of spec ? [...(spec.containers ?? []), ...(spec.initContainers ?? []), ...(spec.ephemeralContainers ?? [])] : []) {
        const hits = (ctr?.env ?? []).filter((e: any) => TEST_ENV_LIKE.test(String(e?.name ?? "")));
        // 지금 root의 문서는 켠 root에도 있다. 같은 자리는 한 번만 낸다.
        const key = `${id(d)}|${String(ctr?.name)}|${JSON.stringify(hits)}`;
        if (hits.length === 0 || seen.has(key)) continue;
        seen.add(key);
        push(`${render} ${id(d)} container ${String(ctr?.name)}`, `시험 env ${hits.map((e: any) => `${e?.name}=${show(e?.value ?? e?.valueFrom)}`).join(", ")}가 ${c} 렌더에 있다. 시험 값은 시험 클러스터(${testClusters.join("·")})에서만 켠다(D-98·D-109, 값·이름의 대소문자와 상관없이 거절한다)`);
      }
    }
    for (const app of argoApps(expand(docs))) {
      const c = sourceOf(app.origin).cluster;
      if (isTest(c)) continue;
      for (const s of oliveSources(app)) {
        for (const k of TEST_KEYS) {
          const set = passedLayers(s).map((l) => getPath(l, `supervisor.test.${k}`)).filter((v) => !testOff(v));
          const key = `${id(app)}|${k}`;
          if (set.length === 0 || seen.has(key)) continue;
          seen.add(key);
          push(`${render} ${id(app)}`, `olive Application이 ${c}에 시험 값 supervisor.test.${k}=${set.map((v) => show(v)).join(", ")}을 넘긴다. 시험 값은 시험 클러스터(${testClusters.join("·")})에서만 켠다`);
        }
      }
    }
  }
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (!sup) return out;
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    const c = sourceOf(origin).cluster;
    if (c !== undefined && !isTest(c)) continue;
    const deps = group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    if (deps.length !== 1) continue;
    const values = supervisorValues(origin, deployed, keySwitch);
    const ctr = (podSpec(deps[0].obj)?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
    if (!values || !ctr) continue;
    const where = `${id(deps[0])} container ${SUPERVISOR_CONTAINER}`;
    const got: Partial<Record<TestKey, string>> = {};
    for (const k of TEST_KEYS) {
      const name = TEST_ENV[k];
      const list = envOf(ctr, name);
      if (list.length > 1) {
        push(where, `env ${name}가 ${list.length}번 있다(값 ${envValues(list)}). 하나여야 한다`);
        continue;
      }
      const v = list.length === 0 ? undefined : plainOne(list);
      if (list.length === 1 && v === undefined) {
        push(where, `env ${name}이 valueFrom 없는 문자열 값이 아니다(${show(list[0])})`);
        continue;
      }
      got[k] = v;
      const want = values.test[k] === true ? "on" : undefined;
      if (v !== want) push(where, `env ${name}(${show(v)})가 이 렌더의 값 supervisor.test.${k}(${show(values.test[k])})와 맞지 않는다. 켬이면 "on" 하나, 끔이면 env가 없어야 한다(감독은 "on"만 켬으로 읽고 on·off 밖의 값은 91이다)`);
    }
    const fd = got.frontDoor;
    const fdOn = fd !== undefined && fd.trim() !== "" && fd.trim().toLowerCase() !== "off";
    if (fdOn && got.jobs !== "on") {
      push(where, `env ${TEST_ENV.frontDoor}(${show(fd)})가 꺼짐이 아닌데 ${TEST_ENV.jobs}가 "on"이 아니다(${show(got.jobs)}). 감독은 운영 값으로 보고 91로 끝난다(D-109)`);
    }
    // 대역 이름(D-125). 값과 env 가운데 하나라도 대역을 켜면 본다. env가 둘 이상이거나 valueFrom이면 이름을 확정할 수 없어 거절한다.
    if (values.test.frontDoor === true || fdOn) {
      const list = envOf(ctr, "OLIVE_ENVIRONMENT");
      if (plainOne(list) !== OLIVE_TEST_FRONTDOOR_ENVIRONMENT) {
        push(where, `시험 현관 대역을 켠 렌더의 env OLIVE_ENVIRONMENT(${envValues(list)})가 시험 클러스터 이름 ${JSON.stringify(OLIVE_TEST_FRONTDOOR_ENVIRONMENT)} 하나가 아니다. 감독은 이 이름과 글자까지 같을 때만 대역을 받는다(D-125, olive TEST_FRONT_DOOR_ENVIRONMENT). VM 값은 platform/root/values-vm.yaml cluster.olive.registryEnvironment다`);
      }
    }
  }
  return out;
}

// 실제 현관(O08 F4, D-202, olive README "실제 현관", 봇 저장소 src/olive-link-config.ts). frontDoor.live면 차트가 감독 env 넷·v2 키와 함께
// 봇 ns에 현관 재료(leaf·승인 규칙·ConfigMap 둘·store·ExternalSecret)를 낸다. 켤 수 있는 클러스터는 아래 표가 정한다. 켠 클러스터는 감독과 봇의
// 짝을 모두 보고, 표에 없거나 꺼 둔 클러스터에는 재료와 길이 하나도 없어야 한다. 네 겹으로 본다:
//   1. 값 파일(checkFrontDoorDefault): 차트 기본값 frontDoor.live는 false이고 봇 스위치도 끔이다(root가 넘기지 않는 클러스터가 모두 켜지지 않게).
//   2. root 렌더(checkFrontDoorRoot): root가 표의 클러스터에서만 켜진다. 표는 root 차트 안의 파일 하나이고 root와 여기가 같은 파일을 읽는다.
//   3. 켜지 않은 클러스터의 렌더(지금 root·켠 root): 출처·컨테이너와 상관없이 현관 env(OLIVE_LINK*, OLIVE_LIVE_FRONTDOOR, OLIVE_FRONTDOOR_*,
//      OLIVE_V2_SIGNING_KEY_FILE, 이름 대소문자 무시), 현관 재료 문서, 그 재료(같은 접두의 이름 포함)를 envFrom·env·볼륨으로 가리키는 파드,
//      붙이기 칸(attach)·oliveLink를 넘기는 Application, 감독 ns로 가는 egress가 없다. 켜짐은 그 렌더의 olive Application이
//      넘기는 값을 Helm처럼 겹친 최종 frontDoor.live로 정한다. 켜지지 않은 클러스터는 뒤 층이 끄더라도 켬 값을 넘기는 것부터 거절한다.
//   4. 차트 ci 렌더와 켠 클러스터의 렌더: 켬이면 재료가 감독과 짝이다. 봇 env(olive-link-env)는 정확히 열셋과 값이 켠 봇 스위치이고 값이 감독 렌더(환경 이름,
//      포트, 정책 판, 감독 leaf DNS SAN, 감독 ns)와 현관 값(ns, 파일 경로)에서 얻은 것과 같다. 파일 ConfigMap의 신뢰 묶음은 감독 olive-trust와 같고
//      감독 v2 공개 키는 현관 공개 키와 다르다(봇은 자기 키를 감독 키로 받지 않는다). 현관 leaf는 그 ns의 front-door URI·클라이언트 용도·DNS SAN 없음·
//      감독 leaf와 같은 발급 기관이고, 감독 NetworkPolicy가 그 ns를 받는다. 복구 스위치가 켜져 있으면 현관 store는 그 ns 하나·/olive/front-door이고
//      그 ns의 이 차트 ExternalSecret은 서명 키 하나다. 실제 현관과 시험 현관 대역을 함께 켜면(감독 91), 감독의 환경 이름이 표에서 그 클러스터의
//      이름이 아니면 거절한다. 끔이면 재료가 하나도 없다. 감독 env·볼륨의 정확한 표는 olive-supervisor-env, leaf와 승인 규칙의 짝은 olive-pki-policy가 본다.
//
// 표(FRONT_DOOR_TABLE): 클러스터 → 그 클러스터의 감독 OLIVE_ENVIRONMENT와 봇 OLIVE_LINK_ENVIRONMENT가 함께 쓰는 이름. 여기 있는 것은 켤 수 있다는
// 뜻이고, 켜짐은 값 파일(cluster.olive.frontDoor)이 정한다. 이름을 더할 때의 승인과 짝은 그 파일 머리 주석에 있다.
// 함정: 감독과 봇은 자기가 어느 클러스터에서 도는지 모르고, 자기 이미지의 목록에 있는 이름이면 받는다. 그래서 클러스터마다 표의 이름과 견준다.
const FRONT_DOOR_TABLE = "platform/root/files/front-door-clusters.yaml";
// 모양이 틀리면 던진다. 빈 표로 바꾸면 "아무 데서도 켤 수 없다"로 읽혀 원인이 가려진다.
function frontDoorEnvironments(): Record<string, string> {
  const doc = Bun.YAML.parse(readText(FRONT_DOOR_TABLE)) as any;
  const table = doc?.environments;
  const name = (v: unknown) => isString(v) && LABEL.test(v);
  if (!isMapValue(doc) || Object.keys(doc).join() !== "environments" || !isMapValue(table) || Object.keys(table).length === 0 || !Object.entries(table).every(([c, e]) => name(c) && name(e))) {
    throw new Error(`${FRONT_DOOR_TABLE}은 environments 하나(클러스터 이름 → 환경 이름, 둘 다 소문자·숫자·하이픈)여야 한다: ${show(doc)}`);
  }
  return table;
}
const frontDoorClusters = (table: Record<string, string>) => Object.keys(table).sort().join("·");
const FRONT_DOOR_RULE = "olive-front-door";
const FRONT_DOOR_ID = "front-door";
const FRONT_DOOR_CERT = "olive-front-door";
const FRONT_DOOR_TLS = "olive-front-door-tls";
const FRONT_DOOR_ENV_CM = "olive-link-env";
const FRONT_DOOR_FILES_CM = "olive-link-files";
const FRONT_DOOR_STORE = "infisical-olive-front-door";
const FRONT_DOOR_PATH = "/olive/front-door";
const FRONT_DOOR_KEY_SECRET = "olive-front-door-signing-key";
const FRONT_DOOR_POLICY = "olive-tls-front-door";
// 봇 안의 파일 경로(templates/_helpers.tpl olive.frontDoor.*Dir). 봇 Deployment에 붙이는 쪽이 같은 자리에 마운트한다.
const LINK_FILES: Record<string, string> = {
  OLIVE_LINK_TLS_TRUST_FILE: "/run/olive-link/trust/ca-bundle.pem",
  OLIVE_LINK_TLS_CERT_FILE: "/run/olive-link/tls/tls.crt",
  OLIVE_LINK_TLS_KEY_FILE: "/run/olive-link/tls/tls.key",
  OLIVE_LINK_SIGNING_KEY_FILE: `/run/olive-link/signing/${EFFECT_KEY}`,
  OLIVE_LINK_SUPERVISOR_KEY_FILE: "/run/olive-link/trust/supervisor-v2.pub",
};
// 봇이 읽는 env 열셋(src/olive-link-config.ts OLIVE_LINK_SWITCH_KEYS·VALUE_KEYS·FILE_KEYS). 바꾸면 그 파일과 templates/front-door.yaml을 함께 고친다.
const LINK_ENV_KEYS = ["OLIVE_LINK", "OLIVE_LINK_ENVIRONMENT", "OLIVE_LINK_SUPERVISOR_HOST", "OLIVE_LINK_SUPERVISOR_PORT", "OLIVE_LINK_SUPERVISOR_NAMESPACE", "OLIVE_LINK_SUPERVISOR_DNS_NAME", "OLIVE_LINK_FRONT_DOOR_NAMESPACE", "OLIVE_LINK_POLICY_REVISION", ...Object.keys(LINK_FILES)];
// 봇 스위치(봇 저장소 src/config.ts). 켠 것만 olive-link-env에 있고, 봇은 없는 키를 끔으로 읽는다. 값 이름 → env 이름과 켠 값.
// with: 그 스위치가 켬일 때만 함께 나가는 env와 그 값이 나오는 자리.
const FRONT_SWITCHES: Record<string, { env: string; on: string; isOn: (v: unknown) => boolean; with?: Record<string, string> }> = {
  "frontDoor.history": { env: "FRONT_HISTORY", on: "on", isOn: (v) => v === true },
  "frontDoor.historyReplies": { env: "FRONT_HISTORY_REPLIES", on: "on", isOn: (v) => v === true },
  "frontDoor.alertThreads": { env: "ALERT_THREADS", on: "post", isOn: (v) => v === "post" },
  "frontDoor.inputVersion": { env: "FRONT_INPUT_VERSION", on: "2", isOn: (v) => v === 2 },
  "frontDoor.forget": { env: "FRONT_FORGET", on: "on", isOn: (v) => v === true },
  "frontDoor.reread": { env: "FRONT_REREAD", on: "on", isOn: (v) => v === true },
  "frontDoor.baseLookup": { env: "FRONT_BASE_LOOKUP", on: "on", isOn: (v) => v === true },
  "frontDoor.publication": { env: "FRONT_PUBLICATION", on: "on", isOn: (v) => v === true },
  "frontDoor.approval": { env: "FRONT_APPROVAL", on: "on", isOn: (v) => v === true },
  "frontDoor.pullLookup": { env: "FRONT_PULL_LOOKUP", on: "on", isOn: (v) => v === true },
  "frontDoor.review": { env: "FRONT_REVIEW", on: "on", isOn: (v) => v === true },
  "frontDoor.knowledgeLookup": { env: "FRONT_KNOWLEDGE_LOOKUP", on: "on", isOn: (v) => v === true, with: { FRONT_KNOWLEDGE_REPOSITORY_ID: "frontDoor.knowledgeRepositoryId" } },
  "frontDoor.remember": { env: "FRONT_REMEMBER", on: "on", isOn: (v) => v === true },
  "frontDoor.learn": { env: "FRONT_LEARN", on: "on", isOn: (v) => v === true },
  "frontDoor.learnPull": { env: "FRONT_LEARN_PULL", on: "on", isOn: (v) => v === true },
  "frontDoor.closePull": { env: "FRONT_CLOSE_PULL", on: "on", isOn: (v) => v === true },
  "frontDoor.feedback": { env: "FRONT_FEEDBACK", on: "on", isOn: (v) => v === true },
  "frontDoor.eraseAsk": { env: "FRONT_ERASE_ASK", on: "on", isOn: (v) => v === true },
};
// 봇 스위치가 봇 앱의 env(apps/homelab-bot/values.yaml)에 기대는 짝. 올리브 차트와 root는 그 파일을 읽지 않아 렌더에서 멈추지 못한다.
// env는 있기만 하면 된다. 비밀 키의 내용과 정책(RUNTIME_POLICIES)은 Infisical에 있어 여기서 보지 못한다.
const FRONT_SWITCH_APP_ENV: Record<string, { env: string[]; why: string }> = {
  FRONT_PUBLICATION: { env: ["GITHUB_WRITER_APP_ID", "GITHUB_WRITER_APP_PRIVATE_KEY"], why: "봇이 기동을 거절해 모든 답이 멈춘다" },
  FRONT_REVIEW: { env: ["GITHUB_REVIEW_APP_ID", "GITHUB_REVIEW_APP_PRIVATE_KEY"], why: "하나만 없으면 봇이 기동을 거절하고, 둘 다 없으면 봇은 뜨지만 받은 PR 리뷰를 달지 않는다" },
  FRONT_KNOWLEDGE_LOOKUP: { env: ["GITHUB_REVIEW_APP_ID", "GITHUB_REVIEW_APP_PRIVATE_KEY"], why: "하나라도 없으면 봇이 기동을 거절해 모든 답이 멈춘다" },
  FRONT_REMEMBER: { env: ["GITHUB_WRITER_APP_ID", "GITHUB_WRITER_APP_PRIVATE_KEY"], why: "하나라도 없으면 봇이 기동을 거절해 모든 답이 멈춘다" },
  FRONT_LEARN_PULL: { env: ["GITHUB_WRITER_APP_ID", "GITHUB_WRITER_APP_PRIVATE_KEY", "BRIEFING_TIME"], why: "하나라도 없으면 봇이 기동을 거절해 모든 답이 멈춘다" },
};
// 시험용. 렌더에서 클러스터 c의 봇 env name을 value 하나로 둔다(글자가 아니면 valueFrom, 없으면 뺀다). 앱 값 파일은 렌더의 덧씌우기가 닿지 않아 렌더한 문서를 고친다.
function setBotEnv(docs: Doc[], c: string, name: string, value?: string | { secretKeyRef: { name: string; key: string } }): void {
  const bot = docs.find((d) => sourceOf(d.origin).cluster === c && d.obj.kind === "Deployment" && d.obj.metadata?.name === "homelab-bot");
  const ctr = podSpec(bot?.obj ?? {})?.containers?.[0];
  if (!ctr) throw new Error(`${c} 렌더에 봇 Deployment가 없다`);
  ctr.env = [...(ctr.env ?? []).filter((e: any) => e?.name !== name), ...(value === undefined ? [] : [isString(value) ? { name, value } : { name, valueFrom: value }])];
}
// 시험용. FRONT_SWITCH_APP_ENV의 env를 모두 갖춘 봇으로 둔다. 봇 스위치를 켠 시험이 앱 값 파일의 지금 값에 기대면, 스위치를 쓰지 않는 봇에서 그 env를 빼는 PR이 막힌다.
function fillSwitchEnv(docs: Doc[], c: string): void {
  for (const { env } of Object.values(FRONT_SWITCH_APP_ENV)) {
    for (const name of env) setBotEnv(docs, c, name, { secretKeyRef: { name: "ci-placeholder", key: name } });
  }
}
// 클러스터 값 cluster.olive에서 켜고 끄는 값마다 끈 모양(off)과 기대는 값(needs)이다. 기대는 값이 꺼진 채 켜져 있으면 root나 올리브 차트의 렌더가 멈춘다. 그래서
// 값 파일에서 무엇을 끄는 시험용 덧씌우기는 oliveOff로 만든다. 끄는 값만 적으면 거기에 기대는 값을 켜는 PR이 들어오는 날 그 렌더가 멈춰 필수 검사가 막힌다.
// 규칙의 원천은 platform/root/templates/cluster-check.yaml과 platform/olive/templates/_helpers.tpl이다. 이 표가 그 거절과 갈라지면 oliveOffTests가 실패한다.
// needs에는 바로 앞의 것만 적는다. 그 앞의 것은 oliveOff가 따라간다.
const OLIVE_SWITCHES: Record<string, { off: unknown; needs: string[] }> = {
  enabled: { off: false, needs: [] },
  "pki.enabled": { off: false, needs: [] },
  workerExecutors: { off: false, needs: [] },
  sessionEgress: { off: false, needs: [] },
  session: { off: false, needs: ["enabled", "pki.enabled", "sessionEgress"] },
  sessionBody: { off: false, needs: ["session"] },
  sessionTarget: { off: false, needs: ["sessionBody"] },
  ledgerCopy: { off: false, needs: ["enabled", "pki.enabled"] },
  observationRelay: { off: false, needs: ["enabled"] },
  diagnosis: { off: false, needs: ["observationRelay", "workerExecutors"] },
  author: { off: false, needs: ["pki.enabled", "diagnosis"] },
  authorBodyTools: { off: false, needs: ["author", "session"] },
  authorCardPaths: { off: false, needs: ["reviewerAssign", "frontApproval"] },
  authorChangeNotesBody: { off: false, needs: ["authorBodyTools"] },
  // authorBodyTools가 켜져 있을 때만 기댄다. 표는 모두 켠 값에서 하나씩 끄므로 늘 기대는 것으로 적는다. authorBodyTools와 함께 꺼도 이 값은 남길 수 있는 것은 changeNotesTests가 본다.
  authorChangeNotes: { off: false, needs: ["authorChangeNotesBody"] },
  // 작성의 역할 프로필에 싣는 두 값. 끔은 프로필에 아무것도 더하지 않는 기본값이다. 어느 값에도 기대지 않아, 다른 스위치를 끄는 PR이 이 값에 걸리지 않는 것을 oliveOffTests가 함께 본다.
  authorStopTokens: { off: "", needs: [] },
  authorGitNotes: { off: true, needs: [] },
  reviewer: { off: false, needs: ["author"] },
  reviewerAssign: { off: false, needs: ["reviewer"] },
  reviewerBodyTools: { off: false, needs: ["reviewerAssign", "authorBodyTools", "frontDoor"] },
  pullReview: { off: false, needs: ["reviewer"] },
  pullReviewAssign: { off: false, needs: ["pullReview"] },
  pullReviewBodyTools: { off: false, needs: ["pullReviewAssign", "session", "frontDoor"] },
  reader: { off: false, needs: ["pki.enabled", "diagnosis"] },
  // 읽기의 차례에는 계정 바꾸기를 함께 켰을 때만 기댄다. 표는 모두 켠 값에서 하나씩 끄므로 늘 기대는 것으로 적는다.
  readerAssign: { off: false, needs: ["reader", "accountOrders.isolated_reader"] },
  readerBodyTools: { off: false, needs: ["readerAssign", "session"] },
  "accountOrders.isolated_reader": { off: [], needs: ["reader"] },
  accountRecord: { off: false, needs: [] },
  accountSwitching: { off: false, needs: ["accountRecord"] },
  frontDoor: { off: false, needs: ["enabled", "pki.enabled"] },
  frontHistory: { off: false, needs: ["frontDoor"] },
  frontHistoryReplies: { off: false, needs: ["frontHistory"] },
  alertThreads: { off: "off", needs: ["frontDoor"] },
  frontInputVersion: { off: 1, needs: ["frontDoor"] },
  frontForget: { off: false, needs: ["frontDoor"] },
  frontReread: { off: false, needs: ["frontHistory", "frontForget"] },
  frontBaseLookup: { off: false, needs: ["frontDoor"] },
  frontPublication: { off: false, needs: ["frontDoor"] },
  frontApproval: { off: false, needs: ["frontDoor"] },
  frontPullLookup: { off: false, needs: ["frontDoor"] },
  frontReview: { off: false, needs: ["frontDoor"] },
  frontKnowledgeLookup: { off: false, needs: ["frontDoor"] },
  memoKeep: { off: "off", needs: ["diagnosis", "sessionTarget", "frontDoor"] },
  memoSearch: { off: false, needs: ["sessionTarget", "frontDoor"] },
  memoBodyTools: { off: false, needs: ["memoSearch"] },
  // memoKeep이 "purge"여도 멈춘다. 이 표는 끔("off")만 보므로 그 짝은 memoTests가 본다.
  memoRecallBodyTools: { off: false, needs: ["memoBodyTools", "memoKeep"] },
  knowledgeSearch: { off: false, needs: ["memoSearch", "frontKnowledgeLookup"] },
  frontRemember: { off: false, needs: ["knowledgeSearch"] },
  knowledgeBodyTools: { off: false, needs: ["memoBodyTools", "knowledgeSearch"] },
  rememberBodyTools: { off: false, needs: ["knowledgeBodyTools"] },
  learn: { off: false, needs: ["knowledgeSearch"] },
  // rememberBodyTools와 함께 켜지 못한다. 그래서 oliveAllOn은 이 값을 끄고, 켠 바탕은 oliveLearnBodyOn이 만든다.
  learnBodyTools: { off: false, needs: ["learn", "knowledgeBodyTools"] },
  frontLearn: { off: false, needs: ["learn", "frontKnowledgeLookup"] },
  frontLearnPull: { off: false, needs: ["frontLearn"] },
  frontClosePull: { off: false, needs: ["frontPublication"] },
  // frontForget에는 기대지 않는다. 봇만 급히 끄는 PR이 세션을 다시 띄우지 않게 한다. 한쪽만 켠 모양은 forgetTests가 본다.
  forgetBodyTools: { off: false, needs: ["session"] },
  frontFeedback: { off: false, needs: ["frontDoor"] },
  frontEraseAsk: { off: false, needs: ["frontForget"] },
  // frontEraseAsk에는 기대지 않는다. 까닭은 forgetBodyTools와 같다.
  askForgetBodyTools: { off: false, needs: ["forgetBodyTools"] },
  replyStartSend: { off: false, needs: ["sessionTarget", "frontDoor"] },
  replyStartBody: { off: false, needs: ["session"] },
};
// 시험용 지식 저장소 번호. 실제 번호가 아니다. 열 자리인 까닭: Helm이 숫자를 float64로 읽어, 자릿수가 크면 정수로 바꾸지 않은 템플릿이 1.23e+09 꼴을 낸다.
const CI_KNOWLEDGE_REPOSITORY = 1234567890;
const atPath = (path: string, value: unknown): Record<string, unknown> => path.split(".").reduceRight<unknown>((v, k) => ({ [k]: v }), value) as Record<string, unknown>;
// names를 끄고 거기에 기대는 값까지 모두 끈 cluster.olive 덧씌우기.
export function oliveOff(...names: string[]): Record<string, unknown> {
  const off = new Set(names);
  // Set은 도는 동안 더한 것도 돈다. 그래서 기대는 값에 다시 기대는 값까지 따라간다.
  for (const name of off) {
    if (!Object.hasOwn(OLIVE_SWITCHES, name)) throw new Error(`tools/ci/olive.ts OLIVE_SWITCHES에 없는 값이다: ${name}`);
    for (const [k, s] of Object.entries(OLIVE_SWITCHES)) if (s.needs.includes(name)) off.add(k);
  }
  return [...off].reduce<Record<string, unknown>>((a, k) => mergeValues(a, atPath(k, structuredClone(OLIVE_SWITCHES[k].off))), {});
}
// 클러스터 c에서 표의 값을 모두 켠 cluster.olive 덧씌우기. 값 파일의 지금 상태와 상관없이, 켜는 PR이 모두 들어간 뒤의 값 파일을 흉내 낸다.
// test는 끈다(진단, 실제 현관과 함께 켤 수 없다). 운영의 frontHistoryReplies는 허락되지 않은 값이라 켜지 않는다. learnBodyTools는 rememberBodyTools와 함께 켤 수 없어 끈다.
export function oliveAllOn(c: string): Record<string, unknown> {
  const values = loadValues(readText(`platform/root/values-${c}.yaml`));
  const readerAccount = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "reader.relay.account") || RENDER_FILL[OLIVE_CHART]["reader.relay.account"];
  const fixedAccount = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "supervisor.account.name");
  return {
    enabled: true,
    pki: { enabled: true },
    ...(getPath(values, "cluster.olive.trustBundlePem") ? {} : { trustBundlePem: CI_TRUST_PEM }),
    extraAccounts: [{ name: "ci-extra-account", revision: "ci-extra-1" }, ...(readerAccount === fixedAccount ? [] : [{ name: readerAccount, revision: "ci-reader-1" }])],
    accountOrders: { orchestrator: [fixedAccount], diagnosis: [fixedAccount], isolated_reader: [readerAccount] },
    accountRecord: true,
    accountSwitching: true,
    test: { jobs: false, frontDoor: false },
    workerExecutors: ["diagnosis", "reader"],
    sessionEgress: true,
    session: true,
    sessionBody: true,
    sessionTarget: true,
    ledgerCopy: true,
    observationRelay: true,
    diagnosis: true,
    author: true,
    authorBodyTools: true,
    authorCardPaths: true,
    authorChangeNotesBody: true,
    authorChangeNotes: true,
    // 뜻 없는 가장 작은 수다. 예산(author.limits.runTokens)을 어떻게 바꿔도 그보다 크지 않아 이 렌더가 멈추지 않는다.
    authorStopTokens: 1,
    authorGitNotes: false,
    reviewer: true,
    reviewerAssign: true,
    reviewerRunTokens: 100000,
    reviewerBodyTools: true,
    pullReview: true,
    pullReviewAssign: true,
    pullReviewRunTokens: 100000,
    pullReviewBodyTools: true,
    reader: true,
    readerAssign: true,
    readerRunTokens: 200000,
    readerBodyTools: true,
    frontDoor: true,
    ...LIVE_FRONT_DOOR_KEYS,
    frontHistory: true,
    ...(c === "vm" ? { frontHistoryReplies: true } : {}),
    alertThreads: "post",
    frontInputVersion: 2,
    frontForget: true,
    frontReread: true,
    frontBaseLookup: true,
    frontPublication: true,
    frontApproval: true,
    frontPullLookup: true,
    frontReview: true,
    frontKnowledgeLookup: true,
    frontKnowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY,
    memoKeep: "on",
    memoSearch: true,
    memoBodyTools: true,
    memoRecallBodyTools: true,
    knowledgeSearch: true,
    knowledgeBodyTools: true,
    frontRemember: true,
    rememberBodyTools: true,
    learn: true,
    learnBodyTools: false,
    frontLearn: true,
    frontLearnPull: true,
    frontClosePull: true,
    forgetBodyTools: true,
    frontFeedback: true,
    frontEraseAsk: true,
    askForgetBodyTools: true,
    replyStartSend: true,
    replyStartBody: true,
  };
}
// oliveAllOn에서 본체의 안내만 "기억해 둬"에서 배우기로 바꾼 값. 둘은 함께 켤 수 없다.
const oliveLearnBodyOn = (c: string): Record<string, unknown> => ({ ...oliveAllOn(c), rememberBodyTools: false, learnBodyTools: true });
// cluster.olive의 최상위 칸 가운데 켜고 끄는 값이 아닌 것과, 위 까닭으로 켜 보지 않는 것. 새 칸은 여기나 OLIVE_SWITCHES에 있어야 한다.
const OLIVE_PLAIN_KEYS = ["trustBundlePem", "supervisorSigningPublicKeyPem", "frontDoorSigningPublicKeyPem", "supervisorV2SigningPublicKeyPem", "registryEnvironment", "accountRevision", "extraAccounts", "test", "imageDigests", "profileRevisions", "roleImages", "roleProfiles", "ledgerCopyBucket", "reviewerRunTokens", "pullReviewRunTokens", "readerRunTokens", "frontKnowledgeRepositoryId"];
// OLIVE_SWITCHES가 차트의 거절과 같은지. 모두 켠 값에서 하나씩 꺼 root와 올리브 차트를 실제로 렌더한다.
//   - 하나를 oliveOff로 끈 렌더는 선다. 차트가 새 짝을 거절하기 시작했는데 표에 없으면 여기서 멈춘다.
//   - 거기서 기대는 값 하나만 다시 켜면 그 값을 대며 멈춘다. 차트가 놓은 짝이 표에 남거나, 실제 값의 틀린 조합을 거절하지 않게 되면 걸린다.
function oliveOffTests(): string[] {
  const bad: string[] = [];
  const dir = tempDir("olive-off");
  const chartValues = readValues(`${OLIVE_CHART}/values.yaml`);
  const fill = renderFill()[OLIVE_CHART];
  for (const c of clusterNames()) {
    const allOn = oliveAllOn(c);
    const file = readValues(`platform/root/values-${c}.yaml`);
    const known = new Set([...Object.keys(OLIVE_SWITCHES).map((k) => k.split(".")[0]), ...OLIVE_PLAIN_KEYS]);
    const unknown = Object.keys(getPath(file, "cluster.olive") ?? {}).filter((k) => !known.has(k));
    if (unknown.length > 0) bad.push(`${c}: cluster.olive의 ${unknown.join("·")}가 OLIVE_SWITCHES에도 OLIVE_PLAIN_KEYS에도 없다. 켜고 끄는 값이면 기대는 값과 함께 OLIVE_SWITCHES에 적는다`);
    const learnOn = oliveLearnBodyOn(c);
    const isOff = (values: Record<string, unknown>, k: string) => getPath(values, k) === undefined || same(getPath(values, k), OLIVE_SWITCHES[k].off);
    const still = Object.keys(OLIVE_SWITCHES).filter((k) => !(c !== "vm" && k === "frontHistoryReplies") && isOff(allOn, k) && isOff(learnOn, k));
    if (still.length > 0) bad.push(`${c}: oliveAllOn과 oliveLearnBodyOn이 ${still.join("·")}를 켜지 않는다`);
    let n = 0;
    const render = (olive: Record<string, unknown>) => {
      const f = join(dir, `${c}-${n++}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive } }));
      const root = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      const app = root.ok ? parseAll(root.out).find((d: any) => d?.kind === "Application" && d.metadata?.name === "olive") : undefined;
      if (!root.ok || (!app && getPath(olive, "enabled") === false)) return root;
      if (!app) return { ok: false, out: "root 렌더에 olive Application이 없다" };
      const v = join(dir, `${c}-${n++}.json`);
      writeFileSync(v, JSON.stringify(fillEmpty([chartValues], app.spec.source.helm.valuesObject, fill)));
      return helmTemplate("olive", OLIVE_CHART, "olive-control", [v]);
    };
    const keys = Object.keys(OLIVE_SWITCHES);
    // 둘째 바탕은 첫째에서 꺼 둔 learnBodyTools만 본다. 나머지 짝은 첫째가 이미 본다.
    for (const [all, names, pairs] of [
      [allOn, keys, keys],
      [learnOn, keys.filter((k) => oliveOff(k).learnBodyTools === false), ["learnBodyTools"]],
    ] as [Record<string, unknown>, string[], string[]][]) {
      const on = render(all);
      if (!on.ok) {
        bad.push(`${c}: 모두 켠 값의 렌더가 멈췄다: ${on.out.trim().slice(0, 400)}`);
        continue;
      }
      for (const name of names) {
        const off = mergeValues(all, oliveOff(name));
        // 읽기를 끄면 그 실행기는 고정 프로그램(roleProfiles)을 쓴다. 그 칸이 없는 클러스터는 목록에서도 빼야 한다(readerOffBase와 같다).
        if (off.reader === false && Array.isArray(off.workerExecutors)) off.workerExecutors = off.workerExecutors.filter((id) => id !== "reader");
        const r = render(off);
        if (!r.ok) {
          bad.push(`${c}: 모두 켠 값에서 oliveOff("${name}")로 끈 렌더가 멈췄다. 함께 끌 값이 OLIVE_SWITCHES에 없다: ${r.out.trim().slice(0, 400)}`);
          continue;
        }
        for (const k of pairs) {
          const value = getPath(all, k);
          if (!OLIVE_SWITCHES[k].needs.includes(name) || isOff(all, k)) continue;
          // 읽기를 다시 켤 때는 그 실행기도 목록에 돌려놓는다. 빠진 채면 root가 실행기가 없다는 까닭으로 멈춰, 지금 보는 짝이 사라져도 드러나지 않는다.
          const executors = k === "reader" ? { workerExecutors: all.workerExecutors } : {};
          const back = render(mergeValues(off, { ...executors, ...atPath(k, value) }));
          if (back.ok || !back.out.includes(k)) bad.push(`${c}: ${name}을 끈 채 ${k}만 켠 값이 ${k}를 대며 멈추지 않았다: ${back.ok ? "렌더됨" : back.out.trim().slice(0, 400)}`);
        }
      }
    }
  }
  return bad;
}
const FRONT_DOOR_ENV_LIKE = /^(olive_link|olive_live_frontdoor$|olive_frontdoor_|olive_v2_signing_key_file$|front_history|alert_threads$|front_input_version$|front_forget$|front_reread$)/i;
// 봇의 GitHub 스위치 이름. 다른 앱이 제 설정에 쓸 만한 이름이라 봇 앱에서만 현관 env로 본다.
const FRONT_GITHUB_ENV_LIKE = /^front_(base_lookup|publication|approval|pull_lookup|review|knowledge_lookup|knowledge_repository_id|remember|learn|learn_pull|close_pull|feedback|erase_ask)$/i;
const isBotFrontDoorEnv = (n: string) => FRONT_DOOR_ENV_LIKE.test(n) || FRONT_GITHUB_ENV_LIKE.test(n);
const FRONT_DOOR_DOCS: [string, string][] = [
  ["ConfigMap", FRONT_DOOR_ENV_CM],
  ["ConfigMap", FRONT_DOOR_FILES_CM],
  ["Certificate", FRONT_DOOR_CERT],
  ["CertificateRequestPolicy", FRONT_DOOR_POLICY],
  ["ClusterSecretStore", FRONT_DOOR_STORE],
  ["ExternalSecret", FRONT_DOOR_KEY_SECRET],
  ["ExternalSecret", SUP_V2_KEY_SECRET],
];
const FRONT_DOOR_REFS = new Set([FRONT_DOOR_ENV_CM, FRONT_DOOR_FILES_CM, FRONT_DOOR_TLS, FRONT_DOOR_KEY_SECRET, SUP_V2_KEY_SECRET]);
const isFrontDoorDoc = (d: Doc) => FRONT_DOOR_DOCS.some(([k, n]) => d.obj.kind === k && d.obj.metadata?.name === n);
// 현관 재료 이름: 정해진 다섯과 같은 접두의 이름(대소문자 무시). 현관을 켜지 않은 클러스터의 렌더에서는 이름을 바꾼 사본을 가리키는 파드도 거절한다.
const isFrontDoorRef = (n: string) => FRONT_DOOR_REFS.has(n) || /^(olive-front-door|olive-link)/i.test(n);
// 봇 안 파일 env가 풀려야 하는 원천(platform/root/templates/_helpers.tpl homelab.frontDoorAttach가 붙이는 것). 원천은 올리브 차트의 재료다.
const LINK_SOURCES: Record<string, { kind: "secret" | "configMap"; name: string; key: string }> = {
  OLIVE_LINK_TLS_TRUST_FILE: { kind: "configMap", name: FRONT_DOOR_FILES_CM, key: "ca-bundle.pem" },
  OLIVE_LINK_TLS_CERT_FILE: { kind: "secret", name: FRONT_DOOR_TLS, key: "tls.crt" },
  OLIVE_LINK_TLS_KEY_FILE: { kind: "secret", name: FRONT_DOOR_TLS, key: "tls.key" },
  OLIVE_LINK_SIGNING_KEY_FILE: { kind: "secret", name: FRONT_DOOR_KEY_SECRET, key: EFFECT_KEY },
  OLIVE_LINK_SUPERVISOR_KEY_FILE: { kind: "configMap", name: FRONT_DOOR_FILES_CM, key: "supervisor-v2.pub" },
};
// 0444. 봇 파드는 persistence가 있어 fsGroup이 없고(uid 65532), Secret 볼륨 파일은 root 소유라 그룹 권한으로는 읽지 못한다.
const LINK_FILE_MODE = 292;
// 봇 ns NetworkPolicy가 감독 ns로 여는 egress 규칙들(올리브 차트 밖 출처만).
function egressToNs(docs: Doc[], toNs: string): { np: Doc; rule: any; to: any }[] {
  const out: { np: Doc; rule: any; to: any }[] = [];
  for (const np of docs.filter((d) => d.obj.kind === "NetworkPolicy" && sourceOf(d.origin).path !== OLIVE_CHART)) {
    for (const rule of np.obj.spec?.egress ?? []) {
      for (const to of rule?.to ?? []) if (to?.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === toNs) out.push({ np, rule, to });
    }
  }
  return out;
}
// 파드 템플릿 라벨(CronJob은 jobTemplate 안).
const podLabelsOf = (o: any): Record<string, string> => (o?.kind === "CronJob" ? o.spec?.jobTemplate?.spec?.template : o?.spec?.template)?.metadata?.labels ?? {};
// 쿠버네티스 LabelSelector 판정. matchLabels와 matchExpressions가 모두 맞아야 고른다. 빈 선택자는 모두를, 없는 선택자는 아무것도 고르지 않는다.
function selects(sel: any, labels: Record<string, string>): boolean {
  if (!sel || typeof sel !== "object") return false;
  for (const [k, v] of Object.entries(sel.matchLabels ?? {})) if (labels[k] !== v) return false;
  for (const e of sel.matchExpressions ?? []) {
    const has = Object.hasOwn(labels, e?.key);
    const vals: unknown[] = e?.values ?? [];
    if (e?.operator === "In" ? !(has && vals.includes(labels[e.key])) : e?.operator === "NotIn" ? has && vals.includes(labels[e.key]) : e?.operator === "Exists" ? !has : e?.operator === "DoesNotExist" ? has : true) return false;
  }
  return true;
}
// 파드가 이름으로 가리키는 ConfigMap·Secret 이름(종류는 가리지 않는다).
function podRefs(spec: any): string[] {
  return podObjectRefs(spec).map((r) => r.name);
}
// 없음과 "off"·빈 값만 끔이다(감독과 봇의 읽기). valueFrom처럼 값을 확정할 수 없으면 켬으로 본다.
const envOn = (list: any[]) => list.length > 0 && !(list.length === 1 && (plainOne(list) === "off" || plainOne(list) === ""));

export function checkFrontDoorDefault(chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`)): Violation[] {
  const out: Violation[] = [];
  const push = (message: string) => out.push({ rule: FRONT_DOOR_RULE, where: `${OLIVE_CHART}/values.yaml`, message });
  const v = getPath(chartValues, "frontDoor.live");
  if (v !== false) push(`frontDoor.live 기본값은 false다(지금 ${show(v)}). root가 넘기지 않는 클러스터가 모두 실제 현관을 켠다(D-202)`);
  for (const [path, s] of Object.entries(FRONT_SWITCHES)) {
    const d = getPath(chartValues, path);
    if (s.isOn(d)) push(`${path} 기본값은 끔이다(지금 ${show(d)}). root는 켠 클러스터에만 이 값을 넘겨, 기본값이 켬이면 현관을 켠 클러스터가 모두 켜진다`);
  }
  return out;
}

// root가 표의 클러스터에서만 현관을 켜게 하는지. 값 파일은 그 클러스터의 것을 쓰고 켜기 조건(올리브·인증서 켬, 대역 끔, 공개 키 둘)만 덮어,
// 이름 말고 다른 이유로는 멈추지 않는다.
//   - 표의 클러스터는 값 파일이 있고 렌더된다.
//   - 표 밖 이름은 root가 FRONT_DOOR_REJECT로 거절한다. 볼 이름은 셋에서 모은다: 값 파일이 있는 클러스터, 어디에도 없는 ci-unlisted,
//     root의 판정 템플릿에 문자열로 적힌 낱말(rootWords). 셋째가 없으면 표를 읽은 뒤 조건에 이름 하나를 덧붙여 넓힌 것이 드러나지 않는다.
// 거절의 이유를 FRONT_DOOR_REJECT로 가르는 이유: 표 밖 이름은 뒤의 VM 격리 단언에도 걸려, 렌더가 멈춘 것만 보면 이 거절이 빠져도 통과한다.
// 한계: 이름마다 릴리스 이름 root로 한 번씩만 렌더한다. 릴리스 이름 같은 다른 입력에 따라 허용하거나, 허용할 이름을 두 템플릿의 글자가 아닌 곳에서
// 가져오는 조건은 보지 못한다. 그런 템플릿은 PR 검토가 막는다.
const FRONT_DOOR_REJECT = "front-door-cluster-not-listed";
// 시험 클러스터 전용 덮어쓰기(cluster.olive.imageDigests·profileRevisions)를 모두 비운 값.
const NO_OVERRIDE = { imageDigests: { olive: "", body: "", diagnosis: "" }, profileRevisions: { session: "", diagnosis: "" } };
// 표에서 그 클러스터의 행이 이름이 아닐 때 root가 내는 거절.
const FRONT_DOOR_ROW_REJECT = "front-door-table-row";
const ROOT_CHECK_TEMPLATES = ["templates/cluster-check.yaml", "templates/_helpers.tpl"];
// 템플릿 동작 안의 문자열에 든 낱말. 주석과, 사람이 읽는 문구(한글이 든 문자열)는 뺀다.
function rootWords(chart: string): string[] {
  return ROOT_CHECK_TEMPLATES.flatMap((f) => {
    const code = readFileSync(resolve(ROOT, chart, f), "utf8").replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, "");
    const strings = [...code.matchAll(/"((?:[^"\\]|\\.)*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2]);
    return strings.filter((s) => !/[가-힣]/.test(s)).flatMap((s) => s.match(/[a-z0-9][a-z0-9-]*/g) ?? []);
  });
}
// 클러스터 name의 실제 현관을 켠 root 렌더. 켜기 조건은 모두 채운다. imageDigests와 profileRevisions는 비운다: 시험 클러스터 이름에서만 채우는 칸이라,
// 값 파일이 채워 두었으면 이름만 바꾼 렌더가 표의 거절보다 먼저 멈춘다.
function renderFrontDoorRoot(name: string, chart: string): { ok: boolean; out: string } {
  const vfile = join(tempDir("olive-front-door-root"), "values.json");
  writeFileSync(vfile, JSON.stringify({ cluster: { name, olive: { enabled: true, pki: { enabled: true }, test: { jobs: false, frontDoor: false }, ...NO_OVERRIDE, frontDoor: true, ...LIVE_FRONT_DOOR_KEYS } } }));
  // 릴리스 이름이 root면 cluster-check의 root-<클러스터> 이름 대조를 건너뛴다. 값 파일이 없는 이름을 넣기 위해서다.
  return helmTemplate("root", chart, "argocd", [`platform/root/values-${clusterNames().includes(name) ? name : "vm"}.yaml`, vfile]);
}
export function checkFrontDoorRoot(table: Record<string, string> = frontDoorEnvironments(), chart = "platform/root"): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: FRONT_DOOR_RULE, where, message });
  const rootCheck = `platform/root/${ROOT_CHECK_TEMPLATES[0]}`;
  const clusters = clusterNames();
  const tail = (r: { ok: boolean; out: string }) => (r.ok ? "렌더됨" : r.out.trim().slice(0, 300));
  const names = [...new Set([...clusters, "ci-unlisted", ...rootWords(chart)])].filter((n) => !Object.hasOwn(table, n));
  const passed = names.map((n) => [n, renderFrontDoorRoot(n, chart)] as const).filter(([, r]) => r.ok || !r.out.includes(FRONT_DOOR_REJECT));
  if (passed.length > 0) push(rootCheck, `표(${FRONT_DOOR_TABLE})에 없는 클러스터 ${passed.map(([n]) => n).join("·")}의 실제 현관을 ${FRONT_DOOR_REJECT}로 거절하지 않는다: ${tail(passed[0][1])}`);
  for (const c of Object.keys(table)) {
    if (!clusters.includes(c)) {
      push(FRONT_DOOR_TABLE, `값 파일이 없는 클러스터 ${c}의 줄이 있다`);
      continue;
    }
    const r = renderFrontDoorRoot(c, chart);
    if (!r.ok) push(rootCheck, `표에 있는 클러스터 ${c}에서 실제 현관을 켠 렌더가 멈춘다: ${tail(r)}`);
  }
  return out;
}

// olive Application이 넘기는 frontDoor.live 값 가운데 꺼짐(없음·bool false)이 아닌 것. 뒤 층이 끈 값도 든다.
const liveValues = (app: Doc): unknown[] => oliveSources(app).flatMap(passedLayers).map((l) => getPath(l, "frontDoor.live")).filter((v) => !testOff(v));
// 배포 렌더 하나에서 클러스터 c의 실제 현관이 켜졌는지: olive Application의 최종 frontDoor.live를 Helm의 if처럼 읽는다.
export const frontDoorLive = (docs: Doc[], c: string): boolean =>
  argoApps(expand(docs)).some((a) => sourceOf(a.origin).cluster === c && oliveSources(a).some((s) => helmOn(lastValue(sourceLayers(s), "frontDoor.live"))));
// 배포 렌더 하나에서 실제 현관을 켠 표 안의 클러스터.
// 함정: 올리브 문서는 있는데 olive Application이 없는 클러스터는 켜짐을 알 수 없다. 켬으로 두어, 재료마다 "꺼졌는데 있다"를 더 내지 않는다
// (원인 하나에 진단 하나). 그 원인은 켠 root 렌더에서 olive-ignore-differences가 소유 Application 개수로 낸다.
function frontDoorOn(docs: Doc[], table: Record<string, string>): Set<string> {
  const flat = expand(docs);
  const apps = argoApps(flat);
  return new Set(
    Object.keys(table).filter((c) => frontDoorLive(docs, c) || (deployersOf(apps, c, OLIVE_CHART).length === 0 && flat.some((d) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART))),
  );
}

function checkFrontDoor(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>, table: Record<string, string> = frontDoorEnvironments()): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: FRONT_DOOR_RULE, where, message });
  const why = (c: string | undefined) =>
    c !== undefined && Object.hasOwn(table, c)
      ? `${c}의 실제 현관은 꺼져 있다(olive Application의 최종 frontDoor.live가 켬이 아니다). 현관 재료와 길은 cluster.olive.frontDoor로 함께 켜고 끈다`
      : `실제 현관을 켤 수 있는 클러스터는 ${frontDoorClusters(table)}뿐이다(${FRONT_DOOR_TABLE})`;
  const seen = new Set<string>();
  // 3. 현관을 켜지 않은 클러스터의 렌더. 지금 root의 문서는 켠 root에도 있어 같은 자리는 한 번만 낸다.
  for (const [render, docs] of Object.entries(deployed)) {
    const live = frontDoorOn(docs, table);
    const isOn = (c: string | undefined) => c !== undefined && live.has(c);
    for (const d of expand(docs).filter(deployedDoc)) {
      const c = sourceOf(d.origin).cluster;
      if (isOn(c)) continue;
      const hit = (what: string) => {
        const key = `${id(d)}|${what}`;
        if (seen.has(key)) return;
        seen.add(key);
        push(`${render} ${id(d)}`, `${what}가 ${c} 렌더에 있다. ${why(c)}`);
      };
      if (isFrontDoorDoc(d)) hit(`현관 재료 ${d.obj.kind}/${d.obj.metadata?.name}`);
      const spec = podSpec(d.obj);
      if (!spec) continue;
      const isDoorEnv = sourceOf(d.origin).app === "homelab-bot" ? isBotFrontDoorEnv : (n: string) => FRONT_DOOR_ENV_LIKE.test(n);
      for (const ctr of [...(spec.containers ?? []), ...(spec.initContainers ?? []), ...(spec.ephemeralContainers ?? [])]) {
        const names = (ctr?.env ?? []).map((e: any) => String(e?.name ?? "")).filter(isDoorEnv);
        if (names.length > 0) hit(`container ${String(ctr?.name)}의 현관 env ${JSON.stringify(names)}(이름 대소문자와 상관없이 거절한다)`);
      }
      const refs = [...new Set(podRefs(spec).filter(isFrontDoorRef))];
      if (refs.length > 0) hit(`현관 재료를 가리키는 파드(${JSON.stringify(refs)})`);
    }
    // 봇 → 감독 egress(bot-slot oliveLink). 감독이 없는 클러스터에서도 길이 먼저 열리지 않게 본다.
    for (const { np } of egressToNs(expand(docs).filter((d) => deployedDoc(d) && !isOn(sourceOf(d.origin).cluster)), "olive-control")) {
      const key = `${id(np)}|egress`;
      if (seen.has(key)) continue;
      seen.add(key);
      push(`${render} ${id(np)}`, `감독 ns olive-control로 가는 egress가 ${sourceOf(np.origin).cluster} 렌더에 있다(bot-slot oliveLink). ${why(sourceOf(np.origin).cluster)}`);
    }
    for (const app of argoApps(expand(docs))) {
      const c = sourceOf(app.origin).cluster;
      if (isOn(c)) continue;
      // root가 넘기는 켬 값 둘(붙이기 칸, 봇 → 감독 egress). 값만 넘어가도 다음 렌더에 재료를 가리키는 파드와 길이 생긴다.
      for (const s of effectiveSources(app.obj.spec).filter((x: any) => sameRepo(x?.repoURL))) {
        const vo = s?.helm?.valuesObject ?? {};
        const set = [
          ...(vo.attach !== undefined && !same(vo.attach, {}) ? [`attach=${show(vo.attach)}`] : []),
          ...(vo.oliveLink !== undefined && !testOff(vo.oliveLink?.enabled) ? [`oliveLink.enabled=${show(vo.oliveLink?.enabled)}`] : []),
        ];
        const key = `${id(app)}|${s?.path}|attach`;
        if (set.length === 0 || seen.has(key)) continue;
        seen.add(key);
        push(`${render} ${id(app)}`, `Application이 ${c}에 현관 켬 값 ${set.join(", ").slice(0, 200)}을 넘긴다(${s?.path}). ${why(c)}`);
      }
      const set = liveValues(app);
      const key = `${id(app)}|frontDoor.live`;
      if (set.length === 0 || seen.has(key)) continue;
      seen.add(key);
      push(`${render} ${id(app)}`, `olive Application이 ${c}에 frontDoor.live=${set.map((v) => show(v)).join(", ")}을 넘긴다. ${why(c)}`);
    }
  }
  // 4. 차트 ci 렌더와 켠 클러스터의 렌더(oliveChartGroups가 보는 켠 root).
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (!sup) return out;
  const forcedOn = frontDoorOn(deployed[FORCED] ?? [], table);
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    const c = sourceOf(origin).cluster;
    if (c !== undefined && !forcedOn.has(c)) continue;
    const rv = renderValues(origin, deployed);
    if (!rv) continue;
    const live = helmOn(rv.get("frontDoor.live"));
    const dep = group.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    const ctr = (podSpec(dep?.obj ?? {})?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
    const supWhere = dep ? `${id(dep)} container ${SUPERVISOR_CONTAINER}` : origin;
    const envOne = (name: string) => (ctr ? plainOne(envOf(ctr, name)) : undefined);
    const liveOn = live || (ctr !== undefined && envOn(envOf(ctr, "OLIVE_LIVE_FRONTDOOR")));
    const testOn = rv.get("supervisor.test.frontDoor") === true || (ctr !== undefined && envOn(envOf(ctr, TEST_ENV.frontDoor)));
    if (liveOn && testOn) push(supWhere, `실제 현관(frontDoor.live·OLIVE_LIVE_FRONTDOOR)과 시험 현관 대역(supervisor.test.frontDoor·${TEST_ENV.frontDoor})을 함께 켰다. 감독은 현관이 하나라 91로 끝난다(D-202)`);
    // 차트 ci 렌더에는 클러스터가 없어 표의 이름 가운데 하나면 된다. 배포 렌더의 이름은 checkFrontDoorLink가 클러스터마다 본다.
    if (c === undefined && liveOn && ctr && !Object.values(table).includes(envOne("OLIVE_ENVIRONMENT") ?? "")) {
      push(supWhere, `실제 현관을 켠 렌더의 env OLIVE_ENVIRONMENT(${envValues(envOf(ctr, "OLIVE_ENVIRONMENT"))})가 표의 환경 이름 ${Object.values(table).map((e) => JSON.stringify(e)).join("·")}이 아니다(${FRONT_DOOR_TABLE})`);
    }
    const mine = group.filter(isFrontDoorDoc);
    if (!live) {
      if (mine.length > 0) push(origin, `frontDoor.live가 꺼진 렌더에 현관 재료가 있다: ${mine.map(id).join(", ")}`);
      continue;
    }
    const ns = rv.get("frontDoor.namespace");
    if (!isString(ns) || ns === "") {
      push(origin, `frontDoor.live인데 현관 ns(frontDoor.namespace)가 비었다(${show(ns)})`);
      continue;
    }
    const one = (kind: string, name: string, inNs: string | null) => {
      const got = group.filter((d) => d.obj.kind === kind && d.obj.metadata?.name === name && (inNs === null || nsOf(d) === inNs));
      if (got.length !== 1) push(origin, `${kind} ${inNs === null ? "" : inNs + "/"}${name}가 ${got.length}개다(현관을 켠 렌더에 정확히 하나)`);
      return got.length === 1 ? got[0] : undefined;
    };
    // 감독 쪽 값(이 렌더의 감독 Deployment·leaf·신뢰).
    const supLeaf = one("Certificate", "olive-tls", sup.namespace);
    const supDns: unknown[] = supLeaf?.obj.spec?.dnsNames ?? [];
    if (supLeaf && supDns.length !== 1) push(id(supLeaf), `감독 leaf의 DNS SAN이 하나가 아니다(${show(supDns)}). 봇은 그 이름 하나로 감독 인증서를 확인한다`);
    const supTrust = group.find((d) => d.obj.kind === "ConfigMap" && nsOf(d) === sup.namespace && d.obj.metadata?.name === "olive-trust");
    // 봇 env.
    const envCm = one("ConfigMap", FRONT_DOOR_ENV_CM, ns);
    if (envCm) {
      const want: Record<string, unknown> = {
        OLIVE_LINK: "on",
        OLIVE_LINK_ENVIRONMENT: envOne("OLIVE_ENVIRONMENT"),
        OLIVE_LINK_SUPERVISOR_HOST: supDns[0],
        OLIVE_LINK_SUPERVISOR_PORT: envOne("OLIVE_SUPERVISOR_PORT"),
        OLIVE_LINK_SUPERVISOR_NAMESPACE: sup.namespace,
        OLIVE_LINK_SUPERVISOR_DNS_NAME: supDns[0],
        OLIVE_LINK_FRONT_DOOR_NAMESPACE: ns,
        OLIVE_LINK_POLICY_REVISION: envOne("OLIVE_POLICY_REVISION"),
        ...LINK_FILES,
      };
      const switches = Object.entries(FRONT_SWITCHES).filter(([path, s]) => s.isOn(rv.get(path)));
      for (const [, s] of switches) {
        want[s.env] = s.on;
        for (const [env, path] of Object.entries(s.with ?? {})) want[env] = String(rv.get(path));
      }
      const allowed = [...LINK_ENV_KEYS, ...switches.flatMap(([, s]) => [s.env, ...Object.keys(s.with ?? {})])];
      const data = envCm.obj.data ?? {};
      const keys = Object.keys(data);
      const missing = allowed.filter((k) => !keys.includes(k));
      const extra = keys.filter((k) => !allowed.includes(k));
      if (missing.length > 0 || extra.length > 0 || envCm.obj.binaryData !== undefined) {
        push(id(envCm), `봇 env가 열셋(봇 src/olive-link-config.ts)과 값이 켠 스위치 ${JSON.stringify(switches.map(([path]) => path))}가 아니다: 빠짐 ${JSON.stringify(missing)}, 표 밖 ${JSON.stringify(extra)}${envCm.obj.binaryData !== undefined ? ", binaryData 있음" : ""}`);
      }
      for (const k of allowed) {
        if (k in data && data[k] !== want[k]) push(id(envCm), `봇 env ${k}(${show(data[k])})가 짝 값 ${show(want[k])}와 다르다(감독 렌더·현관 값에서 얻은 값. 어긋나면 인사가 거절되거나 봇이 기동을 거절한다)`);
      }
    }
    // 파일 ConfigMap과 공개 키.
    const filesCm = one("ConfigMap", FRONT_DOOR_FILES_CM, ns);
    const supV2 = rv.get("supervisor.v2SigningKey.publicKeyPem");
    const fdKey = rv.get("frontDoor.signingPublicKeyPem");
    if (filesCm) {
      const want = { "ca-bundle.pem": supTrust?.obj.data?.["ca-bundle.pem"], "supervisor-v2.pub": supV2 };
      if (!same(filesCm.obj.data, want) || filesCm.obj.binaryData !== undefined) push(id(filesCm), `파일 ConfigMap(${show(Object.keys(filesCm.obj.data ?? {}))})이 감독 신뢰 묶음(olive-trust ca-bundle.pem)과 감독 v2 공개 키 둘이 아니다`);
    }
    if (supTrust && supTrust.obj.data?.["front-door-signing.pub"] !== fdKey) push(id(supTrust), `감독 olive-trust의 front-door-signing.pub이 frontDoor.signingPublicKeyPem과 다르다(감독 env OLIVE_FRONTDOOR_KEY_FILE이 읽는 현관 공개 키)`);
    if (isString(supV2) && isString(fdKey) && supV2.trim() === fdKey.trim()) push(origin, "감독 v2 공개 키가 현관 공개 키와 같다. 봇은 감독 키 자리의 자기 키를 거절한다");
    // 현관 leaf.
    const leaf = one("Certificate", FRONT_DOOR_CERT, ns);
    if (leaf) {
      const s = leaf.obj.spec ?? {};
      const want = { secretName: FRONT_DOOR_TLS, uris: [`spiffe://olive.internal/ns/${ns}/${FRONT_DOOR_ID}`], usages: ["digital signature", "client auth"], dnsNames: undefined, issuerRef: supLeaf?.obj.spec?.issuerRef };
      const got = { secretName: s.secretName, uris: s.uris, usages: s.usages, dnsNames: s.dnsNames, issuerRef: s.issuerRef };
      if (!same(got, want)) push(id(leaf), `현관 leaf(${show(got)})가 ${show(want)}가 아니다(URI의 ns는 현관 ns, 클라이언트 용도만, DNS SAN 없음, 감독 leaf와 같은 발급 기관. 감독과 봇이 URI ns를 글자까지 대조한다)`);
    }
    // 감독 NetworkPolicy.
    const np = group.find((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === "supervisor-from-clients");
    const allowed = (np?.obj.spec?.ingress ?? []).flatMap((r: any) => (r?.from ?? []).flatMap((f: any) => (f?.namespaceSelector?.matchExpressions ?? []).flatMap((e: any) => (e?.operator === "In" ? (e?.values ?? []) : []))));
    if (!allowed.includes(ns)) push(np ? id(np) : origin, `감독 NetworkPolicy supervisor-from-clients가 현관 ns ${ns}를 받지 않는다(받는 ns ${show(allowed)}). 봇이 감독 포트에 닿지 못한다`);
    // 비밀 연결.
    const esOn = c === undefined ? switchOn(rv.layers) : (keySwitch[c] ?? switchOn(rv.layers));
    if (esOn) {
      const store = one("ClusterSecretStore", FRONT_DOOR_STORE, null);
      if (store) {
        const conds = store.obj.spec?.conditions;
        const path = store.obj.spec?.provider?.infisical?.secretsScope?.secretsPath;
        if (!same(conds, [{ namespaces: [ns] }]) || path !== FRONT_DOOR_PATH) push(id(store), `현관 store의 conditions·secretsPath(${show(conds)}, ${show(path)})가 [{namespaces: [${ns}]}]·${FRONT_DOOR_PATH}가 아니다(현관 ns 하나만 현관 폴더를 읽는다)`);
      }
      const ess = group.filter((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === ns);
      for (const es of ess.filter((d) => d.obj.metadata?.name !== FRONT_DOOR_KEY_SECRET)) push(id(es), `현관 ns ${ns}에 이 차트가 내는 ExternalSecret은 서명 키(${FRONT_DOOR_KEY_SECRET}) 하나다`);
      const es = one("ExternalSecret", FRONT_DOOR_KEY_SECRET, ns);
      if (es) {
        const s = es.obj.spec ?? {};
        const got = { store: s.secretStoreRef, target: s.target?.name, data: s.data, dataFrom: s.dataFrom };
        const want = { store: { kind: "ClusterSecretStore", name: FRONT_DOOR_STORE }, target: FRONT_DOOR_KEY_SECRET, data: [{ secretKey: EFFECT_KEY, remoteRef: { key: EFFECT_KEY } }], dataFrom: undefined };
        if (!same(got, want)) push(id(es), `현관 서명 키 ExternalSecret(${show(got)})이 ${show(want)}가 아니다(자기 store의 상대 키 하나, 파일 이름 = Secret 키 = Infisical 키)`);
      }
    }
  }
  return [...out, ...checkFrontDoorLink(sup, deployed, keySwitch, table)];
}

// 4의 봇 쪽(O08 F4d, D-227). 현관을 켠 클러스터의 렌더(지금 root·켠 root, 앱 렌더 포함)에서 올리브 차트가 낸 재료와 봇에 붙인 것(ApplicationSet attach,
// bot-slot egress)이 짝인지 본다. 둘은 다른 차트·다른 Application이라 이름과 경로를 서로 참조하지 못한다(platform/root/templates/_helpers.tpl).
//   - 감독 env OLIVE_ENVIRONMENT는 표에서 그 클러스터의 이름 하나다. 두 렌더를 모두 보는 이유: 실제 root의 렌더가 클러스터에 적용되는 값이다.
//   - olive-link-env가 없으면 재료를 가리키는 봇 파드와 감독 egress가 없어야 한다(있으면 봇 컨테이너가 만들어지지 않거나 길만 남는다).
//   - 있으면: OLIVE_LINK=on, OLIVE_LINK_ENVIRONMENT는 표에서 그 클러스터의 이름, 현관 ns 하나 = ConfigMap ns = 봇 env OLIVE_LINK_FRONT_DOOR_NAMESPACE = 감독 env
//     OLIVE_FRONTDOOR_NAMESPACE = 현관 leaf URI의 ns. 재료를 가리키는 봇 워크로드는 그 ns의 하나이고, envFrom(prefix 없음)으로 받는 앱 컨테이너(init 아님)도 하나다.
//     그 컨테이너 env에 현관 env 이름이 없다(차트 env가 envFrom을 이겨 붙인 값을 조용히 덮는다). 켠 스위치가 기대는 앱 env(FRONT_SWITCH_APP_ENV)는
//     그 컨테이너에 있다. 봇 파드의 컨테이너(init 포함)가 envFrom으로 받는
//     나머지 원천은 모두 이 렌더의 ConfigMap이고, prefix를 붙인 키가 현관 env 이름이 아니다(envFrom은 뒤 원천이 이긴다). *_FILE 다섯은 그 컨테이너 마운트의 볼륨 항목으로
//     풀리고, 원천이 LINK_SOURCES의 Secret·ConfigMap 키이며 그 원천이 렌더에 있다. 마운트는 읽기 전용·subPath 없음(kubelet이 subPath를
//     갱신하지 않아 D-231의 다시 읽기가 옛 파일을 본다)·파일별 유효 모드(항목 mode 우선) 0444. 봇 ns에서 감독 ns로 가는 egress 규칙은 정확히
//     하나이고, 포트 항목은 봇 env 포트·감독 컨테이너 포트와 같은 TCP 하나(endPort 없음), 목적지 peer는 감독 파드 라벨에 맞는 하나, 그 정책은
//     봇 파드를 고르고 같은 ns의 다른 파드(마이그레이션 Job)는 고르지 않는다.
function checkFrontDoorLink(sup: Target, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>, table: Record<string, string>): Violation[] {
  const out: Violation[] = [];
  const seen = new Set<string>();
  const push = (where: string, message: string) => {
    const k = `${where}|${message}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ rule: FRONT_DOOR_RULE, where, message });
  };
  for (const [render, docs] of Object.entries(deployed)) {
    const all = expand(docs).filter(deployedDoc);
    for (const c of frontDoorOn(docs, table)) {
      const mine = all.filter((d) => sourceOf(d.origin).cluster === c);
      const at = (d: Doc) => `${render} ${id(d)}`;
      const envCms = mine.filter((d) => d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_DOOR_ENV_CM);
      const bots = mine.filter((d) => sourceOf(d.origin).path !== OLIVE_CHART && podSpec(d.obj) && podRefs(podSpec(d.obj)).some(isFrontDoorRef));
      const egress = egressToNs(mine, sup.namespace);
      const supDep = mine.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
      const supCtr = (podSpec(supDep?.obj ?? {})?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
      if (supDep && supCtr && frontDoorLive(docs, c) && plainOne(envOf(supCtr, "OLIVE_ENVIRONMENT")) !== table[c]) {
        push(`${at(supDep)} container ${SUPERVISOR_CONTAINER}`, `실제 현관을 켠 렌더의 env OLIVE_ENVIRONMENT(${envValues(envOf(supCtr, "OLIVE_ENVIRONMENT"))})가 ${c}의 환경 이름 ${JSON.stringify(table[c])}이 아니다(${FRONT_DOOR_TABLE}). 값은 platform/root/values-${c}.yaml cluster.olive.registryEnvironment다`);
      }
      if (envCms.length === 0) {
        for (const b of bots) push(at(b), `현관 재료(${show([...new Set(podRefs(podSpec(b.obj)).filter(isFrontDoorRef))])})를 가리키는데 이 렌더에 ConfigMap ${FRONT_DOOR_ENV_CM}가 없다. 봇 컨테이너가 만들어지지 않는다`);
        for (const { np } of egress) push(at(np), `현관 env ConfigMap이 없는 렌더에 봇 → 감독 ns ${sup.namespace} egress가 있다(bot-slot oliveLink는 현관과 함께 켠다)`);
        continue;
      }
      if (envCms.length !== 1) {
        push(`${render}[${c}]`, `ConfigMap ${FRONT_DOOR_ENV_CM}가 ${envCms.length}개다(${envCms.map(id).join(", ")}). 현관은 하나다`);
        continue;
      }
      const cm = envCms[0];
      const ns = nsOf(cm) ?? "";
      const data = cm.obj.data ?? {};
      if (data.OLIVE_LINK !== "on") push(at(cm), `봇 env OLIVE_LINK(${show(data.OLIVE_LINK)})가 "on"이 아니다`);
      if (data.OLIVE_LINK_ENVIRONMENT !== table[c]) push(at(cm), `봇 env OLIVE_LINK_ENVIRONMENT(${show(data.OLIVE_LINK_ENVIRONMENT)})가 ${c}의 환경 이름 ${JSON.stringify(table[c])}과 다르다(${FRONT_DOOR_TABLE}, D-225)`);
      if (data.OLIVE_LINK_FRONT_DOOR_NAMESPACE !== ns) push(at(cm), `봇 env OLIVE_LINK_FRONT_DOOR_NAMESPACE(${show(data.OLIVE_LINK_FRONT_DOOR_NAMESPACE)})가 이 ConfigMap의 ns ${ns}와 다르다`);
      // 까닭은 platform/root/templates/cluster-check.yaml의 같은 거절에 있다. 그 조건을 거치지 않은 길(차트 기본값, 다른 값 층)도 렌더에서 막는다.
      if (data.FRONT_HISTORY_REPLIES !== undefined && !OLIVE_TEST_CLUSTERS.includes(c)) push(at(cm), `봇 env FRONT_HISTORY_REPLIES(${show(data.FRONT_HISTORY_REPLIES)})가 ${c} 렌더에 있다. 시험 클러스터(${OLIVE_TEST_CLUSTERS.join("·")})에서만 켠다. 올리브의 답 글이 봇의 원문 보관소에 사본으로 남는 것을 관리자가 허락하지 않았다`);
      const supNs = supCtr ? plainOne(envOf(supCtr, "OLIVE_FRONTDOOR_NAMESPACE")) : undefined;
      if (supNs !== ns) push(supDep ? at(supDep) : `${render}[${c}]`, `감독 env OLIVE_FRONTDOOR_NAMESPACE(${show(supNs)})가 현관 ns ${ns}와 다르다. 감독은 현관 인증서 URI의 ns를 이 값과 글자까지 대조한다`);
      const leaf = mine.find((d) => d.obj.kind === "Certificate" && d.obj.metadata?.name === FRONT_DOOR_CERT);
      const leafNs = /^spiffe:\/\/olive\.internal\/ns\/([^/]+)\/front-door$/.exec(String(leaf?.obj.spec?.uris?.[0] ?? ""))?.[1];
      if (!leaf || nsOf(leaf) !== ns || leafNs !== ns) push(leaf ? at(leaf) : `${render}[${c}]`, `현관 leaf(${leaf ? `${nsOf(leaf)}, URI ns ${show(leafNs)}` : "없음"})가 현관 ns ${ns}의 것이 아니다`);
      // 봇.
      if (bots.length !== 1) push(`${render}[${c}]`, `현관 재료를 가리키는 봇 워크로드가 ${bots.length}개다(${bots.map(id).join(", ") || "없음"}). 붙이기 칸은 봇 앱 하나에만 넣는다`);
      for (const bot of bots) {
        if (nsOf(bot) !== ns) push(at(bot), `봇 ns ${show(nsOf(bot))}가 현관 ns ${ns}와 다르다. 현관 인증서·재료는 그 ns에만 있다`);
        const spec = podSpec(bot.obj);
        // 함정: 같은 이름을 주는 envFrom이 여럿이면 뒤의 것이 이긴다. 다른 ConfigMap이 OLIVE_LINK_ENVIRONMENT를 주면 olive-link-env는 맞아도 봇은
        // 다른 이름으로 뜬다. 앞뒤 차례는 가리지 않는다. 키를 이 렌더에서 볼 수 없는 원천(Secret, 렌더에 없는 ConfigMap)도 거절한다.
        // 봇의 비밀은 키마다 env valueFrom으로 받는다. envFrom이 필요한 새 원천이 생기면 그 이름과 이유를 여기 적어 허용한다.
        for (const x of [...(spec.containers ?? []), ...(spec.initContainers ?? [])]) {
          for (const f of x?.envFrom ?? []) {
            const name = f?.configMapRef?.name;
            if (name === FRONT_DOOR_ENV_CM) continue;
            const from = `${at(bot)} container ${String(x?.name)}`;
            // 봇 ns가 현관 ns와 다른 것은 위에서 따로 낸다. 여기서는 현관 ns에서 찾아 같은 원인을 두 번 내지 않는다.
            const cms = mine.filter((d) => isString(name) && d.obj.kind === "ConfigMap" && nsOf(d) === ns && d.obj.metadata?.name === name);
            if (cms.length === 0) {
              push(from, `envFrom ${show(f)}의 키를 이 렌더에서 확인할 수 없다(${ns}의 ConfigMap이 아니다). 현관 env를 덮는지 알 수 없다`);
              continue;
            }
            const over = [...new Set(cms.flatMap((d) => Object.keys(d.obj.data ?? {})).map((k) => `${f.prefix ?? ""}${k}`))].filter(isBotFrontDoorEnv);
            if (over.length > 0) push(from, `envFrom ConfigMap ${name}가 현관 env ${JSON.stringify(over)}를 준다. envFrom은 뒤 원천이 이겨 ${FRONT_DOOR_ENV_CM}의 값을 조용히 덮는다`);
          }
        }
        // 봇 프로세스는 일반 컨테이너에서 돈다. init만 받으면 봇에는 현관 env가 없어 링크가 꺼진다.
        const ref = (x: any) => (x?.envFrom ?? []).find((f: any) => f?.configMapRef?.name === FRONT_DOOR_ENV_CM);
        const ctrs = (spec.containers ?? []).filter((x: any) => ref(x) !== undefined);
        if (ctrs.length !== 1) {
          const inits = (spec.initContainers ?? []).filter((x: any) => ref(x) !== undefined).map((x: any) => String(x?.name));
          push(at(bot), `${FRONT_DOOR_ENV_CM}를 envFrom으로 받는 앱 컨테이너(init 아님)가 ${ctrs.length}개다(앱 컨테이너 하나${inits.length > 0 ? `. init ${show(inits)}만 받으면 봇 프로세스에는 현관 env가 없다` : ""})`);
          continue;
        }
        const ctr = ctrs[0];
        const where = `${at(bot)} container ${String(ctr?.name)}`;
        // 함정: prefix가 있으면 쿠버네티스가 열세 키 모두에 접두사를 붙여, 봇은 OLIVE_LINK가 없다고 보고 링크를 끈다.
        const prefix = ref(ctr)?.prefix;
        if (prefix !== undefined && prefix !== "") push(where, `envFrom ${FRONT_DOOR_ENV_CM}에 prefix(${show(prefix)})가 있다. 봇 env 이름이 바뀌어 봇이 OLIVE_LINK를 찾지 못하고 링크를 끈다`);
        const shadow = (ctr?.env ?? []).map((e: any) => String(e?.name ?? "")).filter(isBotFrontDoorEnv);
        if (shadow.length > 0) push(where, `env에 현관 env ${JSON.stringify(shadow)}가 있다. env가 envFrom을 이겨 붙인 값을 조용히 덮는다(앱 values.yaml은 공용이라 거기에도 두지 않는다)`);
        for (const [name, need] of Object.entries(FRONT_SWITCH_APP_ENV)) {
          if (data[name] === undefined) continue;
          for (const key of need.env) {
            const got = envOf(ctr, key);
            const ok = got.length === 1 && (isString(got[0].valueFrom?.secretKeyRef?.name) || !!plainOne(got));
            if (!ok) push(where, `봇 스위치 ${name}에 필요한 env ${key}가 이 컨테이너에 없다(apps/homelab-bot/values.yaml). ${need.why}`);
          }
        }
        for (const [k, want] of Object.entries(LINK_SOURCES)) {
          const path = data[k];
          if (!isString(path)) continue;
          const mounts = (ctr?.volumeMounts ?? []).filter((m: any) => isString(m?.mountPath) && path.startsWith(`${m.mountPath.replace(/\/+$/, "")}/`));
          const m = mounts.sort((a: any, b: any) => b.mountPath.length - a.mountPath.length)[0];
          if (!m) {
            push(where, `${k}(${path})가 이 컨테이너의 마운트로 풀리지 않는다. 봇은 파일이 없으면 기동을 거절한다`);
            continue;
          }
          if (m.subPath !== undefined || m.subPathExpr !== undefined) push(where, `${k}의 마운트 ${m.name}가 subPath를 쓴다. kubelet은 subPath 마운트를 갱신하지 않아 봇이 갱신된 재료를 다시 읽지 못한다(D-231)`);
          if (m.readOnly !== true) push(where, `${k}의 마운트 ${m.name}가 읽기 전용이 아니다`);
          const vol = (spec.volumes ?? []).find((x: any) => x?.name === m.name);
          const src = vol?.secret ? { kind: "secret", name: vol.secret.secretName, items: vol.secret.items, defaultMode: vol.secret.defaultMode } : vol?.configMap ? { kind: "configMap", name: vol.configMap.name, items: vol.configMap.items, defaultMode: vol.configMap.defaultMode } : undefined;
          const rel = path.slice(m.mountPath.replace(/\/+$/, "").length + 1);
          const item = src && Array.isArray(src.items) ? src.items.find((i: any) => i?.path === rel) : undefined;
          const key = src ? (Array.isArray(src.items) ? item?.key : rel.includes("/") ? undefined : rel) : undefined;
          if (!src || src.kind !== want.kind || src.name !== want.name || key !== want.key) {
            push(where, `${k}(${path})가 ${src ? `${src.kind} ${src.name}의 키 ${show(key)}` : `원천을 모르는 볼륨 ${m.name}`}로 풀린다. 기대 ${want.kind} ${want.name}의 ${want.key}(올리브 차트 재료)`);
            continue;
          }
          // 유효 모드는 항목 mode, 없으면 defaultMode, 없으면 0644다(fileModes와 같은 규칙).
          const mode = item?.mode ?? src.defaultMode ?? 0o644;
          if (mode !== LINK_FILE_MODE) push(where, `${k}의 볼륨 ${m.name} 파일 ${rel} 유효 모드 ${modeText(mode)}가 0444(십진 292)가 아니다(항목 mode가 defaultMode보다 앞선다). fsGroup 없는 봇(uid 65532)이 root 소유 파일을 읽지 못한다`);
          // 원천이 이 렌더에 있는가(ConfigMap 키, cert-manager Secret, ExternalSecret 대상).
          const has =
            want.kind === "configMap"
              ? mine.some((d) => d.obj.kind === "ConfigMap" && nsOf(d) === ns && d.obj.metadata?.name === want.name && isString(d.obj.data?.[want.key]))
              : want.name === FRONT_DOOR_TLS
                ? mine.some((d) => d.obj.kind === "Certificate" && nsOf(d) === ns && d.obj.spec?.secretName === want.name)
                : keySwitch[c] === false || mine.some((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === ns && d.obj.spec?.target?.name === want.name && (d.obj.spec?.data ?? []).some((x: any) => x?.secretKey === want.key));
          if (!has) push(where, `${k}의 원천 ${want.kind} ${ns}/${want.name}(키 ${want.key})을 내는 문서가 이 렌더에 없다`);
        }
      }
      // 봇 → 감독 egress.
      const rules = egress.filter(({ np }) => nsOf(np) === ns);
      for (const { np } of egress.filter(({ np }) => nsOf(np) !== ns)) push(at(np), `현관 ns 밖(${show(nsOf(np))})에서 감독 ns ${sup.namespace}로 가는 egress가 있다`);
      if (rules.length !== 1) {
        push(`${render}[${c}]`, `봇 ns ${ns}에서 감독 ns ${sup.namespace}로 가는 egress 규칙이 ${rules.length}개다(정확히 하나, bot-slot oliveLink). 없으면 봇이 감독에 닿지 못한다`);
        continue;
      }
      const { np, rule, to } = rules[0];
      const port = Number(data.OLIVE_LINK_SUPERVISOR_PORT);
      const supPorts = (supCtr?.ports ?? []).map((p: any) => p?.containerPort);
      // 포트 항목 전체를 견준다. endPort가 있으면 범위가 열린다.
      const ports = (rule.ports ?? []).map((p: any) => ({ ...p, protocol: p?.protocol ?? "TCP" }));
      if (!same(ports, [{ protocol: "TCP", port }]) || !supPorts.includes(port)) push(at(np), `감독 egress 포트(${show(ports)})가 봇 env OLIVE_LINK_SUPERVISOR_PORT(${show(data.OLIVE_LINK_SUPERVISOR_PORT)})·감독 컨테이너 포트(${show(supPorts)})와 같은 TCP 하나가 아니다`);
      const sel = to?.podSelector?.matchLabels;
      const podLabels = supDep?.obj.spec?.template?.metadata?.labels ?? {};
      if (!sel || Object.keys(sel).length === 0 || (to?.podSelector?.matchExpressions ?? []).length > 0 || Object.entries(sel).some(([k, v]) => podLabels[k] !== v)) {
        push(at(np), `감독 egress의 파드 선택자(${show(to?.podSelector)})가 감독 파드 라벨(${show(podLabels)})에 맞는 matchLabels가 아니다(비면 감독 ns 전체가 열린다)`);
      }
      // 같은 규칙의 다른 peer도 감독 포트로 열린다.
      const peers: any[] = rule.to ?? [];
      if (peers.length !== 1 || !same(Object.keys(to ?? {}).sort(), ["namespaceSelector", "podSelector"]) || !same(to?.namespaceSelector, { matchLabels: { "kubernetes.io/metadata.name": sup.namespace } })) {
        push(at(np), `감독 egress 규칙의 목적지(${show(peers)})가 감독 ns ${sup.namespace}의 감독 파드 peer 하나가 아니다. 같은 규칙의 다른 peer도 감독 포트로 열린다`);
      }
      // 출발: 정책이 봇 파드를 고르고, 같은 ns의 다른 파드(마이그레이션 Job)는 고르지 않는다.
      const from = np.obj.spec?.podSelector;
      if (bots.length === 1) {
        const botLabels = podLabelsOf(bots[0].obj);
        if (!selects(from, botLabels)) push(at(np), `감독 egress 정책의 파드 선택자(${show(from)})가 봇 파드 라벨(${show(botLabels)})을 고르지 않는다. 봇이 감독에 닿지 못한다`);
        for (const d of mine.filter((x) => x !== bots[0] && nsOf(x) === ns && podSpec(x.obj))) {
          if (selects(from, podLabelsOf(d.obj))) push(at(np), `감독 egress 정책의 파드 선택자(${show(from)})가 봇이 아닌 ${id(d)}의 파드도 고른다(마이그레이션 Job은 homelab.ukyi.app/role로 뺀다)`);
        }
      }
    }
  }
  return out;
}

// 감독 관리 통로의 차트 쪽 조건(O09 켜기 전 목록 (22), olive README "감독 관리 통로 › 뒤 조각이 지켜야 할 것"). homelab olive는 감독
// 컨테이너에 exec로 관리 진입점을 띄우고, 진입점은 감독이 연 경로 유닉스 소켓 /tmp/olive-admin.sock(0600)에 붙는다.
//   - command는 진입점 그대로(셸로 감싸지 않는다), args 없음: 소켓 권한은 bind 때의 umask로 정해지고 0600은 그 뒤다. 쿠버네티스에는
//     umask 칸이 없어 런타임 기본(022)을 바꾸는 길은 command를 셸로 감싸는 것뿐이고, 다른 진입점은 소켓을 열지 않는다.
//   - uid 하나: 파드의 runAsUser·runAsGroup이 정수로 정해져 있고 컨테이너가 다른 값을 두지 않는다. 0600 소켓에는 같은 uid만 붙고, emptyDir는
//     컨테이너 재시작에도 남아 새 프로세스가 지난 프로세스의 소켓을 지워야 한다. 파드 값으로 정하면 이미지의 USER가 바뀌어도 uid가 그대로다.
//   - /tmp: 쓰기 가능한 emptyDir를 감독 컨테이너 하나에만 /tmp로 붙인다. olive-supervisor-env의 표(마운트 tmp, 볼륨 emptyDir, 일반 컨테이너
//     하나, /tmp를 붙이지 않은 init)가 이미 정확히 고정하므로 여기서 다시 보지 않는다(원인 하나에 진단 하나). 그 표의 tmp 줄을 바꾸는 PR은 이 조건을 함께 본다.
// 파드 구성이 표(일반 컨테이너 supervisor 하나, init result-dir 하나)와 다르면 olive-supervisor-env가 내므로 건너뛴다. init의 uid도 그 표가 본다.
const OLIVE_ADMIN_RULE = "olive-supervisor-admin";
const SUPERVISOR_COMMAND = ["bun", "src/main/supervisor.ts"];
// 감독 ns NetworkPolicy 계약(D-55, platform/olive/templates/networkpolicy-supervisor.yaml 머리 주석). 일반 검사(checkSupervisorPolicy)와
// 단계별 시험(workerExecutorTests)이 이 정의 하나로 기대를 만든다. 렌더를 다시 돌려 기대를 얻지 않는다(템플릿이 틀리면 기대도 함께 틀린다).
//   - default-deny: ns 전체의 Ingress·Egress 거부. 다른 ns의 default-deny(세션 출구 프록시, 장부 사본)도 같은 spec이다(DENY_ALL_SPEC).
//   - supervisor-from-clients: 받는 ns가 있을 때만. 감독 파드만 고르고 그 ns 목록에서 TCP 감독 포트 수신만 연다. 받는 ns가 없으면 정책이 없다
//     (빈 In 목록은 Kubernetes가 거절한다).
//   - 그 밖의 이름은 없다. NetworkPolicy는 합집합이라 다른 이름의 허용 정책 하나가 위 둘을 무력하게 만든다.
const DENY_ALL_SPEC = { podSelector: {}, policyTypes: ["Ingress", "Egress"] };
const SUPERVISOR_DENY = "default-deny";
const SUPERVISOR_ALLOW = "supervisor-from-clients";
// 감독 포트(platform/olive/values.yaml supervisor.port). 계약 값이라 값 파일에서 읽지 않는다: 포트만 바꾸는 PR은 여기서 걸려 함께 고친다.
const SUPERVISOR_PORT = 8443;
function supervisorPolicyContract(podLabels: unknown, clients: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { [SUPERVISOR_DENY]: DENY_ALL_SPEC };
  if (clients.length === 0) return out;
  const from = [{ namespaceSelector: { matchExpressions: [{ key: "kubernetes.io/metadata.name", operator: "In", values: [...new Set(clients)].sort() }] } }];
  out[SUPERVISOR_ALLOW] = { podSelector: { matchLabels: podLabels }, policyTypes: ["Ingress"], ingress: [{ from, ports: [{ protocol: "TCP", port: SUPERVISOR_PORT }] }] };
  return out;
}
// 허용 정책이 받는 ns 목록(정렬). 그 자리의 값이 문자열 목록이 아니면 undefined.
function allowClients(spec: any): string[] | undefined {
  const v = spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchExpressions?.[0]?.values;
  return Array.isArray(v) && v.every(isString) ? [...new Set(v as string[])].sort() : undefined;
}
// 견주기 전에 받는 ns 목록만 정렬한다(순서는 뜻이 없다). 나머지 칸은 그대로 둔다.
function normalPolicy(name: unknown, spec: any): unknown {
  const clients = name === SUPERVISOR_ALLOW ? allowClients(spec) : undefined;
  if (!clients) return spec;
  const out = structuredClone(spec);
  out.ingress[0].from[0].namespaceSelector.matchExpressions[0].values = clients;
  return out;
}

function checkSupervisorAdmin(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (!sup) return out;
  for (const [, group] of oliveChartGroups(charts, deployed)) {
    const deps = group.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    if (deps.length !== 1) continue;
    const spec = podSpec(deps[0].obj) ?? {};
    const containers: any[] = spec.containers ?? [];
    if (!supervisorPodShape(spec)) continue;
    const c = containers[0];
    const where = `${id(deps[0])} container ${SUPERVISOR_CONTAINER}`;
    const push = (message: string) => out.push({ rule: OLIVE_ADMIN_RULE, where, message });
    if (!same(c.command, SUPERVISOR_COMMAND) || c.args !== undefined) {
      push(`command·args(${show(c.command)}, ${show(c.args)})가 감독 진입점 ${show(SUPERVISOR_COMMAND)}과 args 없음이 아니다. 관리 소켓 /tmp/olive-admin.sock의 권한은 bind 때 umask로 정해져, 셸로 감싸 umask를 바꾸면 0600이 되기 전에 그룹·기타 쓰기가 열린다`);
    }
    const pod = spec.securityContext ?? {};
    const own = c.securityContext ?? {};
    for (const k of ["runAsUser", "runAsGroup"]) {
      if (!Number.isInteger(pod[k])) push(`파드 securityContext.${k}(${show(pod[k])})가 정수로 정해져 있지 않다. 감독과 exec로 들어온 관리 진입점이 같은 uid여야 0600 소켓에 붙는다(이미지 USER에 기대지 않는다)`);
      else if (own[k] !== undefined && own[k] !== pod[k]) push(`컨테이너 securityContext.${k}(${show(own[k])})가 파드 값(${pod[k]})과 다르다. 감독 컨테이너는 파드 값 uid 하나로 돈다`);
    }
  }
  return out;
}

// 세션 파드 전용 출구 프록시(D-251·D-263, platform/olive/templates/session-egress.yaml). 차트 ci 렌더와 실제 값 렌더(지금 root, 켠 root)마다
// 프록시가 있는 렌더를 본다. 꺼진 렌더(sessionEgress.enabled false)에는 ns olive-egress의 문서가 하나도 없어야 한다.
//   - 허용 이름: Envoy 설정의 CONNECT 허용 domains와 SNI server_names가 정확히 SESSION_EGRESS_HOSTS다(와일드카드·셋째 이름 없음).
//   - sandbox와 같음: 허용 이름·포트를 뺀 Envoy 설정 전체, Envoy 이미지, 프록시 NetworkPolicy의 egress(DNS + 인터넷 443과 except)가
//     같은 맥락의 platform/sandbox 렌더(egress/egress-proxy)와 같다. 두 차트가 helper를 함께 쓰지 못해 따로 적은 사본이라서다.
//   - 들어오는 길: 세션 대상(targets.yaml kind session)의 ns와 그 olive.selectorLabels 파드에서 프록시 포트 하나뿐이다.
//   - 자리: ns olive-egress에는 Namespace(PSA restricted)·ConfigMap·Deployment·Service·NetworkPolicy 둘(default-deny, egress-proxy)만 있다.
//     이 차트만 낸다. 프록시가 꺼진 렌더와 올리브 전체가 꺼진 클러스터에서도 다른 출처의 문서는 종류와 이름에 상관없이 0개다.
//     Service의 clusterIP는 같은 맥락의 다른 Service 주소와 겹치지 않는다(겹치면 생성이 실패한다).
//   - 차트 기본값 sessionEgress.enabled는 false다(root가 넘기지 않는 클러스터가 모두 켜지지 않게).
const SESSION_EGRESS_RULE = "olive-session-egress";
const SESSION_EGRESS_NS = "olive-egress";
const SESSION_EGRESS_NAME = "egress-proxy";
// D-251·D-270·D-271이 정한 허용 목적지 넷: 모델 호출·제품 통계 둘과, 세션 파드 fetch init이 고정 파일을 받는 배포처 둘.
// 차트 값(sessionEgress.allowedDomains)과 따로 적는다: 값만 넓히는 PR이 여기서 걸려 관리자 결정을 거친다.
const SESSION_EGRESS_HOSTS = ["api.anthropic.com", "http-intake.logs.us5.datadoghq.com", "downloads.claude.ai", "releases.herdr.dev"];
const EGRESS_PROXY_KINDS = ["/Namespace", "/ConfigMap", "apps/Deployment", "/Service", "networking.k8s.io/NetworkPolicy"];
const SANDBOX_CHART = "platform/sandbox";
const SANDBOX_PROXY_NS = "egress";
const SANDBOX_PROXY_NAME = "egress-proxy";
// 차트가 targets.yaml 대상 밖에 내는 Deployment(ns/이름). checkChartTargets·checkDeployed가 이 자리만 넘긴다.
// 세션 출구 프록시: 자격·모델 프로세스가 없고 실행 ns 밖이라 비상 정지가 내릴 대상이 아니다(D-263, B-16).
// 관측 중계: 모델 프로세스도 모델 자격도 없다. 쥔 것은 읽기 토큰뿐이고, 정지 중에는 부를 진단 실행기가 없다(checkObservationRelay).
// 진단 출구 프록시: 세션 프록시와 같은 이유다(checkDiagnosis).
const DIAGNOSIS_EGRESS_NS = "olive-diagnosis-egress";
const DIAGNOSIS_EGRESS_NAME = "diagnosis-egress";
// 작성 출구 프록시, 작성과 리뷰의 모델 중계: 모델 프로세스가 없고, 정지 중에는 부를 실행기가 없다(checkAuthor, checkReviewer).
const AUTHOR_EGRESS_NS = "olive-author-egress";
const AUTHOR_EGRESS_NAME = "author-egress";
const AUTHOR_RELAY_NS = "olive-author-relay";
const AUTHOR_RELAY_NAME = "author-relay";
const REVIEWER_RELAY_NS = "olive-reviewer-relay";
const REVIEWER_RELAY_NAME = "reviewer-relay";
// 읽기 출구 프록시와 읽기의 모델 중계: 작성의 것과 같은 이유다(checkReader).
const READER_EGRESS_NS = "olive-reader-egress";
const READER_EGRESS_NAME = "reader-egress";
const READER_RELAY_NS = "olive-reader-relay";
const READER_RELAY_NAME = "reader-relay";
const OLIVE_NON_TARGET_DEPLOYMENTS = new Set([`${READER_EGRESS_NS}/${READER_EGRESS_NAME}`, `${READER_RELAY_NS}/${READER_RELAY_NAME}`, `${REVIEWER_RELAY_NS}/${REVIEWER_RELAY_NAME}`, `${AUTHOR_EGRESS_NS}/${AUTHOR_EGRESS_NAME}`, `${AUTHOR_RELAY_NS}/${AUTHOR_RELAY_NAME}`, `${SESSION_EGRESS_NS}/${SESSION_EGRESS_NAME}`, `${OBSERVATION.ns}/${OBSERVATION.sa}`, `${DIAGNOSIS_EGRESS_NS}/${DIAGNOSIS_EGRESS_NAME}`]);
const nonTargetDeployment = (d: Doc) => OLIVE_NON_TARGET_DEPLOYMENTS.has(`${nsOf(d)}/${d.obj.metadata?.name}`);

type EnvoyParts = { port: unknown; domains: unknown; serverNames: unknown[]; shape: unknown; release: { listeners: unknown[]; clusters: unknown[] } };
// Envoy 설정에서 허용 이름·포트를 읽고, 그 칸을 자리표시로 바꾼 나머지(shape)를 낸다. 모양이 예상과 다르면 문자열(문제)을 낸다.
// withRelease면 배포본 문(이름 release인 리스너·클러스터)을 shape에서 떼어 따로 낸다. 아니면 shape에 남아 sandbox와의 대조에서 걸린다.
function envoyParts(text: unknown, withRelease = false): EnvoyParts | string {
  if (typeof text !== "string") return "envoy.yaml이 없다";
  let cfg: any;
  try {
    cfg = Bun.YAML.parse(text);
  } catch (e) {
    return `envoy.yaml을 읽지 못했다: ${(e as Error).message}`;
  }
  const listeners: any[] = cfg?.static_resources?.listeners ?? [];
  const connect = listeners.filter((l) => l?.name === "connect");
  const gate = listeners.filter((l) => l?.name === "sni_gate");
  if (connect.length !== 1 || gate.length !== 1) return `리스너 connect·sni_gate가 하나씩이 아니다(${connect.length}, ${gate.length})`;
  const vhosts: any[] = connect[0]?.filter_chains?.[0]?.filters?.[0]?.typed_config?.route_config?.virtual_hosts ?? [];
  const allowed = vhosts.filter((v) => v?.name === "allowed");
  if (allowed.length !== 1) return `허용 virtual host(allowed)가 하나가 아니다(${allowed.length})`;
  const chains: any[] = gate[0]?.filter_chains ?? [];
  const shape = structuredClone(cfg);
  const take = (k: "listeners" | "clusters") => {
    const all: any[] = shape.static_resources[k] ?? [];
    const got = withRelease ? all.filter((x) => x?.name === "release") : [];
    shape.static_resources[k] = all.filter((x) => !got.includes(x));
    return got;
  };
  const release = { listeners: take("listeners"), clusters: take("clusters") };
  const sc = shape.static_resources.listeners.find((l: any) => l?.name === "connect");
  const port = sc.address?.socket_address?.port_value;
  if (sc.address?.socket_address) sc.address.socket_address.port_value = "<port>";
  const sa = sc.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts.find((v: any) => v?.name === "allowed");
  const domains = sa.domains;
  sa.domains = "<names>";
  for (const ch of shape.static_resources.listeners.find((l: any) => l?.name === "sni_gate").filter_chains ?? []) if (ch?.filter_chain_match) ch.filter_chain_match.server_names = "<names>";
  return { port, domains, serverNames: chains.map((c) => c?.filter_chain_match?.server_names), shape, release };
}

// 한 맥락(차트 ci 렌더 하나, 또는 실제 값 렌더의 클러스터 하나)의 올리브 문서와 같은 맥락의 sandbox 문서.
// variant·cluster는 실제 값 렌더의 맥락에만 있다.
type EgressUnit = { where: string; olive: Doc[]; sandbox: Doc[]; others: Doc[]; variant?: string; cluster?: string };
function sessionEgressUnits(charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): EgressUnit[] {
  const units: EgressUnit[] = [];
  const sandboxCi = expand(charts[SANDBOX_CHART] ?? []);
  const firstSandbox = sandboxCi.filter((d) => d.origin === sandboxCi[0]?.origin);
  const oliveCi = expand(charts[OLIVE_CHART] ?? []);
  for (const origin of [...new Set(oliveCi.map((d) => d.origin))]) {
    const olive = oliveCi.filter((d) => d.origin === origin);
    units.push({ where: origin, olive, sandbox: firstSandbox, others: [...olive, ...firstSandbox] });
  }
  for (const [variant, raw] of Object.entries(deployed)) {
    const docs = expand(raw);
    for (const c of [...new Set(docs.map((d) => sourceOf(d.origin).cluster).filter(isString))]) {
      const mine = docs.filter((d) => sourceOf(d.origin).cluster === c);
      units.push({ where: `${variant}[${c}]`, olive: mine.filter((d) => sourceOf(d.origin).path === OLIVE_CHART), sandbox: mine.filter((d) => sourceOf(d.origin).path === SANDBOX_CHART), others: mine, variant, cluster: c });
    }
  }
  return units;
}

// 출구 프록시 하나의 계약(위 "허용 이름"부터 "자리"까지). 세션 프록시와 진단 프록시(checkDiagnosis)가 이 함수 하나로 견준다.
// hosts는 터널 문의 허용 이름, release는 배포본 문이다. release가 없으면 그 문이 설정에 없어야 한다.
type EgressProxy = {
  ns: string;
  name: string;
  hosts: string[];
  why: string;
  client?: { what: string; namespace: string; kind: string };
  release?: { host: string; path: string };
  // client 다음 줄로 같은 포트를 여는 다른 실행기.
  also?: { namespace: string; kind: string };
};
// 배포본 문. 이름으로 가는 터널은 없고, 파일 하나를 프록시가 TLS로 받아 평문으로 내준다. 이 표를 넓히면 같은 파드의 역할 컨테이너가 닿는 곳이 넓어진다.
function releaseDoor(host: string, path: string, port: unknown): { listeners: unknown[]; clusters: unknown[] } {
  const ext = "type.googleapis.com/envoy.extensions";
  const http = {
    "@type": `${ext}.filters.network.http_connection_manager.v3.HttpConnectionManager`,
    stat_prefix: "release",
    access_log: [{ name: "envoy.access_loggers.stdout", typed_config: { "@type": `${ext}.access_loggers.stream.v3.StdoutAccessLog` } }],
    http_filters: [{ name: "envoy.filters.http.router", typed_config: { "@type": `${ext}.filters.http.router.v3.Router` } }],
    route_config: {
      virtual_hosts: [
        {
          name: "release",
          domains: ["*"],
          routes: [
            {
              match: { path, headers: [{ name: ":method", string_match: { exact: "GET" } }, { name: ":path", string_match: { exact: path } }] },
              route: { cluster: "release", host_rewrite_literal: host, timeout: "0s" },
            },
            { match: { prefix: "/" }, direct_response: { status: 403 } },
          ],
        },
      ],
    },
  };
  const tls = {
    "@type": `${ext}.transport_sockets.tls.v3.UpstreamTlsContext`,
    sni: host,
    common_tls_context: { validation_context: { trusted_ca: { filename: "/etc/ssl/certs/ca-certificates.crt" }, match_typed_subject_alt_names: [{ san_type: "DNS", matcher: { exact: host } }] } },
  };
  return {
    listeners: [
      { name: "release", address: { socket_address: { address: "0.0.0.0", port_value: port } }, filter_chains: [{ filters: [{ name: "envoy.filters.network.http_connection_manager", typed_config: http }] }] },
    ],
    clusters: [
      {
        name: "release",
        type: "LOGICAL_DNS",
        dns_lookup_family: "V4_ONLY",
        load_assignment: { cluster_name: "release", endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: host, port_value: 443 } } } }] }] },
        transport_socket: { name: "envoy.transport_sockets.tls", typed_config: tls },
      },
    ],
  };
}
// 한 맥락에서 프록시 문서를 견주고, 올리브 차트가 그 ns에 낸 문서를 돌려준다(0개면 꺼진 렌더다).
function egressProxyDocs(px: EgressProxy, u: EgressUnit, push: (where: string, message: string) => void): Doc[] {
  const wantHosts = [...px.hosts].sort();
  const inNs = (d: Doc) => nsOf(d) === px.ns || (d.obj.kind === "Namespace" && d.obj.metadata?.name === px.ns);
  const mine = u.olive.filter(inNs);
  // 다른 출처의 클러스터 범위 문서에는 Application destination이 붙지 않는다. ClusterSecretStore를 CLUSTER_SCOPED_KINDS에 더하면
  // olive-isolation의 허용 종류 검사까지 느슨해져 여기서만 뺀다.
  const foreignInNs = (d: Doc) => {
    const gk = groupKind(d);
    if (gk === "/Namespace") return d.obj.metadata?.name === px.ns;
    const clusterScoped = CLUSTER_SCOPED_KINDS.has(gk) || gk === "external-secrets.io/ClusterSecretStore";
    return (clusterScoped ? d.obj.metadata?.namespace : nsOf(d)) === px.ns;
  };
  // 아래 개수 검사와 합치지 않는다. 합치면 프록시가 꺼진 렌더의 문서 하나가 필수 프록시 문서 누락 위반까지 낸다.
  for (const d of u.others.filter((x) => foreignInNs(x) && sourceOf(x.origin).path !== OLIVE_CHART)) {
    push(`${u.where} ${d.obj.kind === "Namespace" ? id(d) : idInNs(d)}`, `${px.ns}에 다른 출처의 문서가 있다. 이 ns의 문서는 ${OLIVE_CHART}만 낸다(프록시 ns에 자격이나 표 밖 문서를 두지 않는다)`);
  }
  if (mine.length === 0) return mine;
  const one = (gk: string, name: string) => {
    const got = mine.filter((d) => groupKind(d) === gk && d.obj.metadata?.name === name);
    if (got.length !== 1) push(u.where, `${px.ns}의 ${gk} ${name}이 ${got.length}개다(하나여야 한다)`);
    return got[0];
  };
  for (const d of mine) {
    const gk = groupKind(d);
    const known = EGRESS_PROXY_KINDS.includes(gk) && (d.obj.metadata?.name === px.name || (gk === "/Namespace" && d.obj.metadata?.name === px.ns) || (gk === "networking.k8s.io/NetworkPolicy" && d.obj.metadata?.name === "default-deny"));
    if (!known) push(id(d), `${px.ns}에는 프록시 문서만 둔다(${gk} ${d.obj.metadata?.name}는 밖이다)`);
  }
  const ns = one("/Namespace", px.ns);
  const cm = one("/ConfigMap", px.name);
  const dep = one("apps/Deployment", px.name);
  const svc = one("/Service", px.name);
  const np = one("networking.k8s.io/NetworkPolicy", px.name);
  const deny = one("networking.k8s.io/NetworkPolicy", "default-deny");
  if (ns && ns.obj.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "restricted") push(id(ns), "pod-security.kubernetes.io/enforce: restricted가 없다");
  if (deny && !same(deny.obj.spec, DENY_ALL_SPEC)) push(id(deny), `default-deny가 ns 전체의 Ingress·Egress 거부가 아니다(${show(deny.obj.spec)})`);
  const ref = (k: string) => u.sandbox.filter((d) => d.obj.kind === k && nsOf(d) === SANDBOX_PROXY_NS && d.obj.metadata?.name === SANDBOX_PROXY_NAME);
  const [refCm, refDep, refNp] = [ref("ConfigMap"), ref("Deployment"), ref("NetworkPolicy")];
  if (refCm.length !== 1 || refDep.length !== 1 || refNp.length !== 1) {
    push(u.where, `견줄 sandbox 프록시(egress/egress-proxy ConfigMap·Deployment·NetworkPolicy)가 같은 맥락에 하나씩 없다(${refCm.length}·${refDep.length}·${refNp.length})`);
    return mine;
  }
  const svcPorts: unknown[] = (svc?.obj.spec?.ports ?? []).map((x: any) => x?.port);
  if (svc && svcPorts.length !== (px.release ? 2 : 1)) push(id(svc), `Service 포트가 ${px.release ? "둘(터널 문, 배포본 문)" : "하나"}가 아니다(${show(svcPorts)})`);
  if (cm) {
    const p = envoyParts(cm.obj.data?.["envoy.yaml"], px.release !== undefined);
    const r = envoyParts(refCm[0].obj.data?.["envoy.yaml"]);
    if (typeof p === "string") push(id(cm), p);
    else if (typeof r === "string") push(id(refCm[0]), `sandbox 프록시 설정: ${r}`);
    else {
      const wantDomains = px.hosts.map((h) => `${h}:443`).sort();
      if (!Array.isArray(p.domains) || !same([...p.domains].sort(), wantDomains)) push(id(cm), `CONNECT 허용 이름이 ${show(wantDomains)}가 아니다(지금 ${show(p.domains)}). ${px.why}`);
      if (p.serverNames.length !== 1 || !Array.isArray(p.serverNames[0]) || !same([...(p.serverNames[0] as unknown[])].sort(), wantHosts)) push(id(cm), `SNI 허용 이름(sni_gate server_names)이 ${show(wantHosts)} 하나의 체인이 아니다(지금 ${show(p.serverNames)}). 체인이 더 있거나 이름이 없는 체인은 목록 밖 SNI를 받는다`);
      if (p.port !== svcPorts[0]) push(id(cm), `Envoy 리스너 포트 ${show(p.port)}가 Service 포트 ${show(svcPorts[0])}와 다르다`);
      if (!same(p.shape, r.shape)) push(id(cm), "허용 이름·포트를 뺀 Envoy 설정이 sandbox 프록시(platform/sandbox/templates/proxy-configmap.yaml)와 다르다. 두 사본을 같은 PR에서 함께 바꾼다");
      if (px.release) {
        const want = releaseDoor(px.release.host, px.release.path, svcPorts[1]);
        for (const k of ["listeners", "clusters"] as const) if (!same(p.release[k], want[k])) push(id(cm), `배포본 문의 ${k}가 표와 다르다(지금 ${show(p.release[k])}). ${px.release.host}의 ${px.release.path} 하나만 GET으로 내준다`);
      }
    }
  }
  if (dep) {
    const spec = podSpec(dep.obj) ?? {};
    const img = (spec.containers ?? []).map((c: any) => c?.image);
    const refImg = (podSpec(refDep[0].obj)?.containers ?? []).map((c: any) => c?.image);
    if (!same(img, refImg)) push(id(dep), `Envoy 이미지 ${show(img)}가 sandbox 프록시 ${show(refImg)}와 다르다`);
    if (spec.automountServiceAccountToken !== false) push(id(dep), "automountServiceAccountToken이 false가 아니다");
    const vols = (spec.volumes ?? []).map((v: any) => Object.keys(v ?? {}).filter((k) => k !== "name"));
    if (!same(vols, [["configMap"]]) || spec.volumes?.[0]?.configMap?.name !== px.name) push(id(dep), `볼륨은 ConfigMap ${px.name} 하나여야 한다(지금 ${show(spec.volumes)}). 프록시에는 자격을 붙이지 않는다`);
    if (np && !same(np.obj.spec?.podSelector?.matchLabels, dep.obj.spec?.template?.metadata?.labels)) push(id(np), `podSelector ${show(np.obj.spec?.podSelector)}가 프록시 파드 라벨 ${show(dep.obj.spec?.template?.metadata?.labels)}와 다르다`);
  }
  if (svc) {
    const ip = svc.obj.spec?.clusterIP;
    const clash = u.others.filter((d) => d !== svc && d.obj.kind === "Service" && d.obj.spec?.clusterIP === ip);
    if (clash.length > 0) push(id(svc), `clusterIP ${show(ip)}를 같은 맥락의 ${clash.map(id).join(", ")}도 쓴다(Service 생성이 실패한다)`);
  }
  if (np) {
    // 부르는 쪽 대상이 하나가 아니면 호출자가 낸다.
    if (px.client) {
      const s = px.client;
      const also = px.also;
      const rule = (c: { namespace: string; kind: string }) => ({ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": c.namespace } }, podSelector: { matchLabels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": c.kind } } }], ports: svcPorts.map((port: unknown) => ({ protocol: "TCP", port })) });
      const want = [rule(s), ...(also ? [rule(also)] : [])];
      if (!same(np.obj.spec?.ingress, want)) push(id(np), `ingress가 ${s.what}(ns ${s.namespace}, component ${s.kind})의 프록시 포트 ${svcPorts.join("·")}${also ? `와 ns ${also.namespace}의 ${svcPorts.join("·")}` : ""}가 아니다(지금 ${show(np.obj.spec?.ingress)})`);
    }
    if (!same(np.obj.spec?.policyTypes, ["Ingress", "Egress"])) push(id(np), `policyTypes가 Ingress·Egress가 아니다(${show(np.obj.spec?.policyTypes)})`);
    if (!same(np.obj.spec?.egress, refNp[0].obj.spec?.egress)) push(id(np), "egress(DNS와 인터넷 443, except)가 sandbox 프록시 정책과 다르다. 두 사본을 같은 PR에서 함께 바꾼다");
  }
  return mine;
}

export function checkSessionEgress(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`)): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: SESSION_EGRESS_RULE, where, message });
  const def = getPath(chartValues, "sessionEgress.enabled");
  if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `sessionEgress.enabled 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 출구 프록시를 켠다`);
  const sessions = targets.filter((t) => t.kind === "session");
  let onInCi = 0;
  for (const u of sessionEgressUnits(charts, deployed)) {
    const client = sessions.length === 1 ? { what: "세션 대상", namespace: sessions[0].namespace, kind: sessions[0].kind } : undefined;
    const mine = egressProxyDocs({ ns: SESSION_EGRESS_NS, name: SESSION_EGRESS_NAME, hosts: SESSION_EGRESS_HOSTS, why: "허용 목적지는 D-251·D-270·D-271의 넷이고 더 여는 것은 관리자 결정이다", client }, u, push);
    if (mine.length === 0) continue;
    if (!client) push(u.where, `targets.yaml의 kind session 줄이 하나가 아니다(${sessions.length}). 프록시 ingress를 견줄 수 없다`);
    if (!deployedDoc(mine[0])) onInCi++;
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "출구 프록시를 켠 차트 ci 렌더가 없다. 프록시 문서를 확인할 수 없다");
  return out;
}

// checkSessionEgress가 계약을 깬 렌더를 거절하는지. 켠 ci 렌더(ci/enabled.yaml)의 문서를 하나씩 바꿔 본다.
function sessionEgressTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const run = (i: OliveInput, chartValues?: unknown) => checkSessionEgress(targets, i.charts, i.deployed, chartValues);
  const clean = run(base);
  if (clean.length > 0) bad.push(`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`);
  const pick = (i: OliveInput, kind: string, name: string) => i.charts[OLIVE_CHART].find((d) => d.origin === CI_ENABLED && d.obj.kind === kind && nsOf(d) === SESSION_EGRESS_NS && d.obj.metadata?.name === name)!;
  const cases: [string, (i: OliveInput) => void, string][] = [
    ["CONNECT·SNI에 다섯째 이름", (i) => {
      const cm = pick(i, "ConfigMap", SESSION_EGRESS_NAME);
      const cfg: any = Bun.YAML.parse(cm.obj.data["envoy.yaml"]);
      cfg.static_resources.listeners.find((l: any) => l.name === "connect").filter_chains[0].filters[0].typed_config.route_config.virtual_hosts.find((v: any) => v.name === "allowed").domains.push("raw.githubusercontent.com:443");
      cfg.static_resources.listeners.find((l: any) => l.name === "sni_gate").filter_chains[0].filter_chain_match.server_names.push("raw.githubusercontent.com");
      cm.obj.data["envoy.yaml"] = JSON.stringify(cfg);
    }, "CONNECT 허용 이름이"],
    ["배포처 이름 하나 빠짐", (i) => {
      const cm = pick(i, "ConfigMap", SESSION_EGRESS_NAME);
      const cfg: any = Bun.YAML.parse(cm.obj.data["envoy.yaml"]);
      const vh = cfg.static_resources.listeners.find((l: any) => l.name === "connect").filter_chains[0].filters[0].typed_config.route_config.virtual_hosts.find((v: any) => v.name === "allowed");
      vh.domains = vh.domains.filter((d: string) => d !== "releases.herdr.dev:443");
      cm.obj.data["envoy.yaml"] = JSON.stringify(cfg);
    }, "CONNECT 허용 이름이"],
    ["SNI 기본 체인 더함", (i) => {
      const cm = pick(i, "ConfigMap", SESSION_EGRESS_NAME);
      const cfg: any = Bun.YAML.parse(cm.obj.data["envoy.yaml"]);
      const gate = cfg.static_resources.listeners.find((l: any) => l.name === "sni_gate");
      gate.filter_chains.push({ filters: gate.filter_chains[0].filters });
      cm.obj.data["envoy.yaml"] = JSON.stringify(cfg);
    }, "SNI 허용 이름"],
    ["평문 HTTP 거절 줄 뺌", (i) => {
      const cm = pick(i, "ConfigMap", SESSION_EGRESS_NAME);
      const cfg: any = Bun.YAML.parse(cm.obj.data["envoy.yaml"]);
      const vh = cfg.static_resources.listeners[0].filter_chains[0].filters[0].typed_config.route_config.virtual_hosts.find((v: any) => v.name === "allowed");
      vh.routes = vh.routes.filter((r: any) => !r.direct_response);
      cm.obj.data["envoy.yaml"] = JSON.stringify(cfg);
    }, "Envoy 설정이 sandbox 프록시"],
    ["이미지 다름", (i) => {
      podSpec(pick(i, "Deployment", SESSION_EGRESS_NAME).obj).containers[0].image = "docker.io/envoyproxy/envoy:distroless-v1.39.0@sha256:" + "a".repeat(64);
    }, "Envoy 이미지"],
    ["ingress를 감독 ns에서", (i) => {
      pick(i, "NetworkPolicy", SESSION_EGRESS_NAME).obj.spec.ingress[0].from[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"] = "olive-control";
    }, "ingress가 세션 대상"],
    ["egress except 하나 뺌", (i) => {
      pick(i, "NetworkPolicy", SESSION_EGRESS_NAME).obj.spec.egress[1].to[0].ipBlock.except.pop();
    }, "egress(DNS와 인터넷 443"],
    ["clusterIP를 감독 주소로", (i) => {
      const sup = i.charts[OLIVE_CHART].find((d) => d.origin === CI_ENABLED && d.obj.kind === "Service" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor")!;
      pick(i, "Service", SESSION_EGRESS_NAME).obj.spec.clusterIP = sup.obj.spec.clusterIP;
    }, "clusterIP"],
    ["ns에 Secret 더함", (i) => {
      i.charts[OLIVE_CHART].push({ origin: CI_ENABLED, obj: { apiVersion: "v1", kind: "Secret", metadata: { name: "x", namespace: SESSION_EGRESS_NS } } });
    }, "프록시 문서만 둔다"],
    ["Service에 둘째 포트", (i) => { pick(i, "Service", SESSION_EGRESS_NAME).obj.spec.ports.push({ name: "release", port: 3129, targetPort: 3129, protocol: "TCP" }); }, "Service 포트가 하나가 아니다"],
    ["배포본 문을 세션 프록시에", (i) => {
      const cm = pick(i, "ConfigMap", SESSION_EGRESS_NAME);
      const cfg: any = Bun.YAML.parse(cm.obj.data["envoy.yaml"]);
      cfg.static_resources.listeners.push({ ...cfg.static_resources.listeners[0], name: "release" });
      cm.obj.data["envoy.yaml"] = JSON.stringify(cfg);
    }, "Envoy 설정이 sandbox 프록시"],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(base);
    mutate(i);
    const got = run(i);
    if (!got.some((v) => v.message.includes(match))) bad.push(`${name}: "${match}" 위반이 없다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  const defaultOn = run(base, { sessionEgress: { enabled: true } });
  if (!defaultOn.some((v) => v.message.includes("sessionEgress.enabled 기본값은 false"))) bad.push("차트 기본값 true를 거절하지 않았다");
  const off = structuredClone(base);
  off.charts[OLIVE_CHART] = off.charts[OLIVE_CHART].filter((d) => !(nsOf(d) === SESSION_EGRESS_NS || d.obj.metadata?.name === SESSION_EGRESS_NS));
  if (!run(off).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("프록시가 없는 ci 렌더를 빈 통과로 두었다");
  return bad;
}

// 장부 R2 사본 정기 작업(platform/olive/templates/ledger-copy.yaml, D-204·D-266~D-269). 규칙 olive-ledger-copy.
// platform/olive를 렌더한 곳(ci 렌더, 지금·켠 root 렌더의 클러스터)마다 본다. 사본 ns의 문서가 있으면 켠 렌더다.
//   - 꺼짐: 차트 기본값 ledgerCopy.enabled가 false다. root 렌더에서는 그 클러스터 값 cluster.olive.ledgerCopy가 true일 때만 사본 문서가 있다.
//     켜지 않은 렌더에는 사본 store도, 감독 ingress의 사본 ns도 없다.
//   - 문서: 사본 ns에는 LEDGER_COPY_DOCS만 하나씩 둔다(ExternalSecret은 복구 스위치가 끄면 없다). ns는 PSA restricted다.
//   - 일정: CronJob이 매일 03:30 Asia/Seoul(D-269)이고 동시 실행 금지다. 값은 차트 값이 아니라 결정이라 여기 따로 적는다.
//   - 파드: 장부 볼륨을 붙이지 않는다(D-266: 볼륨은 Secret·ConfigMap·emptyDir만, hostPath·PVC 없음). SA 토큰·호스트 네임스페이스 없음,
//     컨테이너 하나, 감독과 같은 olive 이미지, 사본 진입점 command, env 이름이 LEDGER_COPY_ENV와 정확히 같고 보관 일수는 14(D-204),
//     권한 상승 없음·읽기 전용 루트·capability 없음.
//   - init: 감독 포트를 기다리는 LEDGER_COPY_WAIT 하나이고 모양 전체가 ledgerCopyWait와 같다. 표 밖의 칸(볼륨·envFrom·restartPolicy 등)도 거절하므로
//     자격이 붙지 않는다. 이미지·자원·securityContext·감독 주소는 본 컨테이너의 것과 견준다(본 컨테이너의 값은 위 줄이 본다).
//   - 자격: ExternalSecret은 자기 store만, 상대 키 셋만 읽는다. store는 사본 ns 하나에만 열리고 폴더는 /olive/ledger-copy다.
//     store·ExternalSecret이 하나씩 있어야 하는 것은 복구 스위치(externalSecrets.enabled)를 켠 렌더뿐이다. 끈 렌더에서는 차트가 둘 다 내지 않고
//     (같은 이름 Secret은 사람이 만든다, restore.md 3절 U40) 남은 것은 olive-executor-key가 낸다. 스위치 값은 ci 렌더면 그 값 파일,
//     클러스터 렌더면 렌더 때 읽은 keySwitch다(문서 개수로 정하면 store가 빠진 켠 렌더가 끈 렌더로 보인다).
//   - 길: default-deny가 ns 전체를 막고, 작업 파드의 정책은 egress만이며 감독 포트·DNS·인터넷 443(sandbox 프록시와 같은 except) 셋과 정확히 같다.
//     감독 NetworkPolicy supervisor-from-clients가 사본 ns를 받는다.
//   - 감독: env OLIVE_LEDGER_COPY_NAMESPACE가 사본 ns와 글자까지 같다(감독은 사본 작업 leaf URI의 ns를 이 값과 대조한다). 있고 없음은
//     olive-supervisor-env의 표가 본다(켠 렌더에만 있다).
// 인증서 leaf와 승인 규칙의 짝은 olive-pki-policy가 본다.
const LEDGER_COPY_RULE = "olive-ledger-copy";
const LEDGER_COPY_NS = "olive-ledger-copy";
const LEDGER_COPY_NAME = "ledger-copy";
const LEDGER_COPY_ID = "ledger-copy";
const LEDGER_COPY_CERT = "olive-ledger-copy";
const LEDGER_COPY_STORE = "infisical-olive-ledger-copy";
const LEDGER_COPY_PATH = "/olive/ledger-copy";
const LEDGER_COPY_ES = "olive-ledger-copy-r2";
const LEDGER_COPY_COMMAND = ["bun", "src/main/ledger-copy.ts"];
const LEDGER_COPY_WAIT = "wait-supervisor";
const LEDGER_COPY_WAIT_FILE = `${OLIVE_CHART}/files/wait-supervisor.js`;
const ledgerCopyWait = (copy: any): Record<string, unknown> => ({
  name: LEDGER_COPY_WAIT,
  image: copy?.image,
  command: ["bun", "-e", readText(LEDGER_COPY_WAIT_FILE)],
  env: (copy?.env ?? []).filter((e: any) => e?.name === "OLIVE_SUPERVISOR_ADDR"),
  resources: copy?.resources,
  securityContext: copy?.securityContext,
});
const LEDGER_COPY_SCHEDULE = { schedule: "30 3 * * *", timeZone: "Asia/Seoul", concurrencyPolicy: "Forbid" };
const LEDGER_COPY_RETENTION_DAYS = "14";
const LEDGER_COPY_R2_KEYS = ["R2_ACCESS_KEY_ID", "R2_ENDPOINT", "R2_SECRET_ACCESS_KEY"];
const LEDGER_COPY_ENV = ["OLIVE_LEDGER_COPY_BUCKET", "OLIVE_LEDGER_COPY_R2_DIR", "OLIVE_LEDGER_COPY_RETENTION_DAYS", "OLIVE_SUPERVISOR_ADDR", "OLIVE_SUPERVISOR_SERVER_NAME", "OLIVE_SUPERVISOR_URI", "OLIVE_TLS_DIR", "OLIVE_TRUST_DIR"];
const LEDGER_COPY_VOLUME_TYPES = new Set(["secret", "configMap", "emptyDir"]);
const LEDGER_COPY_DOCS: [string, string][] = [
  ["/Namespace", LEDGER_COPY_NS],
  ["/ServiceAccount", LEDGER_COPY_NAME],
  ["/ConfigMap", "olive-ledger-copy-trust"],
  ["external-secrets.io/ExternalSecret", LEDGER_COPY_ES],
  ["batch/CronJob", LEDGER_COPY_NAME],
  ["networking.k8s.io/NetworkPolicy", "default-deny"],
  ["networking.k8s.io/NetworkPolicy", LEDGER_COPY_NAME],
  ["cert-manager.io/Certificate", LEDGER_COPY_CERT],
];
const CI_LEDGER_COPY = "chart:olive/ci/ledger-copy.yaml";

// 한 맥락의 올리브 문서와 sandbox 문서(인터넷 443 블록을 견준다). cluster는 root 렌더일 때만 있다. secrets: 그 렌더의 복구 스위치 값.
// all: 그 맥락의 문서 전부(출처와 상관없이). 감독 허용 정책은 여기서 고른다. 다른 차트가 감독 ns에 낸 정책도 사본 ns를 열 수 있다.
type CopyUnit = { where: string; cluster?: string; olive: Doc[]; sandbox: Doc[]; secrets: boolean; all: Doc[] };
function ledgerCopyUnits(charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>, keySwitch: Record<string, boolean>): CopyUnit[] {
  const units: CopyUnit[] = [];
  const base = chartLayer();
  const sandboxCi = expand(charts[SANDBOX_CHART] ?? []);
  const firstSandbox = sandboxCi.filter((d) => d.origin === sandboxCi[0]?.origin);
  const oliveCi = expand(charts[OLIVE_CHART] ?? []);
  for (const origin of [...new Set(oliveCi.map((d) => d.origin))]) {
    const m = origin.match(/^chart:olive\/(ci\/.+)$/);
    const olive = oliveCi.filter((d) => d.origin === origin);
    units.push({ where: origin, olive, sandbox: firstSandbox, secrets: switchOn([...base, ...(m ? valueLayers(`${OLIVE_CHART}/${m[1]}`) : [])]), all: olive });
  }
  for (const [variant, raw] of Object.entries(deployed)) {
    const docs = expand(raw);
    for (const c of [...new Set(docs.map((d) => sourceOf(d.origin).cluster).filter(isString))]) {
      const mine = docs.filter((d) => sourceOf(d.origin).cluster === c);
      units.push({ where: `${variant}[${c}]`, cluster: c, olive: mine.filter((d) => sourceOf(d.origin).path === OLIVE_CHART || nsOf(d) === LEDGER_COPY_NS), sandbox: mine.filter((d) => sourceOf(d.origin).path === SANDBOX_CHART), secrets: keySwitch[c] ?? switchOn(base), all: mine });
    }
  }
  return units;
}

// 값 파일(platform/root/values-<클러스터>.yaml)의 사본 스위치. root는 이 값이 true일 때만 차트에 ledgerCopy.enabled를 넘긴다.
const ledgerCopyClusterValue = (c: string) => getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.ledgerCopy");

export function checkLedgerCopy(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  keySwitch: Record<string, boolean>,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValue: (c: string) => unknown = ledgerCopyClusterValue,
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: LEDGER_COPY_RULE, where, message });
  const def = getPath(chartValues, "ledgerCopy.enabled");
  if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `ledgerCopy.enabled 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 사본 작업을 켠다`);
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  let onInCi = 0;
  for (const u of ledgerCopyUnits(charts, deployed, keySwitch)) {
    const mine = u.olive.filter((d) => nsOf(d) === LEDGER_COPY_NS || (d.obj.kind === "Namespace" && d.obj.metadata?.name === LEDGER_COPY_NS));
    const on = mine.length > 0;
    const stores = u.olive.filter((d) => d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === LEDGER_COPY_STORE);
    const supNp = u.all.filter((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === sup?.namespace && d.obj.metadata?.name === SUPERVISOR_ALLOW);
    const admits = supNp.some((np) => (np.obj.spec?.ingress ?? []).some((r: any) => (r?.from ?? []).some((f: any) => (f?.namespaceSelector?.matchExpressions ?? []).some((e: any) => e?.operator === "In" && (e?.values ?? []).includes(LEDGER_COPY_NS)))));
    if (u.cluster !== undefined && u.olive.some((d) => sourceOf(d.origin).path === OLIVE_CHART)) {
      const want = clusterValue(u.cluster) === true;
      if (want !== on) push(u.where, `사본 문서(${mine.length}개)가 클러스터 값 cluster.olive.ledgerCopy(${show(clusterValue(u.cluster))})와 맞지 않는다. root는 그 값이 true일 때만 켠다`);
    }
    if (!on) {
      if (stores.length > 0) push(u.where, `사본 작업이 꺼진 렌더에 store ${LEDGER_COPY_STORE}가 있다`);
      if (admits) push(u.where, `사본 작업이 꺼진 렌더에서 감독 NetworkPolicy supervisor-from-clients가 ${LEDGER_COPY_NS}를 받는다`);
      continue;
    }
    if (!deployedDoc(mine[0])) onInCi++;
    for (const d of mine) {
      const gk = groupKind(d);
      if (!LEDGER_COPY_DOCS.some(([k, n]) => k === gk && n === d.obj.metadata?.name)) push(id(d), `${LEDGER_COPY_NS}에는 사본 작업 문서만 둔다(${gk} ${d.obj.metadata?.name}는 밖이다)`);
    }
    const one = (gk: string, name: string, optional = false) => {
      const got = mine.filter((d) => groupKind(d) === gk && d.obj.metadata?.name === name);
      if (got.length > 1 || (got.length === 0 && !optional)) push(u.where, `${LEDGER_COPY_NS}의 ${gk} ${name}이 ${got.length}개다(하나여야 한다)`);
      return got[0];
    };
    const [ns, , , es, cj, deny, np] = LEDGER_COPY_DOCS.map(([k, n]) => one(k, n, k === "external-secrets.io/ExternalSecret" && !u.secrets));
    if (ns && ns.obj.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "restricted") push(id(ns), "pod-security.kubernetes.io/enforce: restricted가 없다");
    if (deny && !same(deny.obj.spec, DENY_ALL_SPEC)) push(id(deny), `default-deny가 ns 전체의 Ingress·Egress 거부가 아니다(${show(deny.obj.spec)})`);
    if (cj) {
      const got = { schedule: cj.obj.spec?.schedule, timeZone: cj.obj.spec?.timeZone, concurrencyPolicy: cj.obj.spec?.concurrencyPolicy };
      if (!same(got, LEDGER_COPY_SCHEDULE)) push(id(cj), `일정이 ${show(LEDGER_COPY_SCHEDULE)}가 아니다(지금 ${show(got)}). 시각은 D-269, 동시 실행 금지는 감독 쓰기가 막히는 시간이 겹치지 않게 하려는 것이다`);
      const spec = cj.obj.spec?.jobTemplate?.spec?.template?.spec ?? {};
      const cw = id(cj);
      if (spec.automountServiceAccountToken !== false) push(cw, "파드의 automountServiceAccountToken이 false가 아니다");
      if (spec.serviceAccountName !== LEDGER_COPY_NAME) push(cw, `serviceAccountName이 ${LEDGER_COPY_NAME}가 아니다(지금 ${show(spec.serviceAccountName)})`);
      for (const f of ["hostNetwork", "hostPID", "hostIPC", "hostUsers"]) if (spec[f] !== undefined) push(cw, `${f}를 두지 않는다`);
      for (const v of spec.volumes ?? []) {
        const types = Object.keys(v ?? {}).filter((x) => x !== "name");
        if (types.length !== 1 || !LEDGER_COPY_VOLUME_TYPES.has(types[0])) push(cw, `볼륨 ${v?.name}의 종류 ${types.join(",")}를 쓰지 않는다(${[...LEDGER_COPY_VOLUME_TYPES].join("·")}만). 작업은 장부 볼륨을 붙이지 않고 감독에게서 사본을 받는다(D-266)`);
      }
      const cs: any[] = spec.containers ?? [];
      const inits: any[] = spec.initContainers ?? [];
      const ctrNames = (l: any[]) => l.map((x) => x?.name);
      if (cs.length !== 1 || (spec.ephemeralContainers ?? []).length > 0) push(cw, `컨테이너는 copy 하나다(임시 없음, 지금 ${show(ctrNames([...cs, ...(spec.ephemeralContainers ?? [])]))})`);
      const c = cs[0] ?? {};
      if (!same(ctrNames(inits), [LEDGER_COPY_WAIT])) push(cw, `init은 ${LEDGER_COPY_WAIT} 하나다(지금 ${show(ctrNames(inits))}). 새 파드의 첫 접속은 감독 정책의 허용 집합에 들기 전이라 거부될 수 있어 본 작업 앞에서 기다린다`);
      else {
        const want = ledgerCopyWait(c);
        for (const k of keysOf(inits[0], want)) if (!same(inits[0][k], want[k])) push(cw, `init ${LEDGER_COPY_WAIT}의 ${k}가 표와 다르다(지금 ${show(inits[0][k])}, 기대 ${show(want[k])}). 이 단계에는 자격·볼륨을 붙이지 않고 이미지·자원·보안 설정은 본 컨테이너와 같다`);
      }
      const supDep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup?.namespace && d.obj.metadata?.name === sup?.deployment);
      const supImage = podSpec(supDep?.obj ?? {})?.containers?.find((x: any) => x?.name === SUPERVISOR_CONTAINER)?.image;
      if (!OLIVE_IMAGE.test(String(c.image)) || (supImage !== undefined && c.image !== supImage)) push(cw, `이미지 ${show(c.image)}가 감독과 같은 olive digest 이미지가 아니다(감독 ${show(supImage)})`);
      if (!same(c.command, LEDGER_COPY_COMMAND) || c.args !== undefined) push(cw, `command가 사본 진입점 ${show(LEDGER_COPY_COMMAND)} 하나가 아니다(지금 ${show(c.command)}, args ${show(c.args)})`);
      if (c.envFrom !== undefined) push(cw, "envFrom을 두지 않는다(env는 표의 이름만)");
      const env: any[] = c.env ?? [];
      const names = env.map((e) => e?.name).sort();
      if (!same(names, LEDGER_COPY_ENV)) push(cw, `env 이름이 ${show(LEDGER_COPY_ENV)}가 아니다(지금 ${show(names)})`);
      const keep = env.find((e) => e?.name === "OLIVE_LEDGER_COPY_RETENTION_DAYS");
      if (keep && keep.value !== LEDGER_COPY_RETENTION_DAYS) push(cw, `OLIVE_LEDGER_COPY_RETENTION_DAYS가 ${LEDGER_COPY_RETENTION_DAYS}가 아니다(지금 ${show(keep.value)}). 보관 14일은 D-204다`);
      if (env.some((e) => e?.valueFrom !== undefined)) push(cw, "env에 valueFrom을 두지 않는다(자격은 파일로만 받는다)");
      const sc = c.securityContext ?? {};
      if (sc.allowPrivilegeEscalation !== false || sc.readOnlyRootFilesystem !== true || !(sc.capabilities?.drop ?? []).includes("ALL") || (sc.capabilities?.add ?? []).length > 0 || sc.privileged === true) push(cw, `컨테이너 securityContext가 권한 상승 없음·읽기 전용 루트·capability 없음이 아니다(${show(sc)})`);
      if (spec.securityContext?.runAsNonRoot !== true) push(cw, "파드 runAsNonRoot가 true가 아니다");
      if (np && !same(np.obj.spec?.podSelector?.matchLabels, cj.obj.spec?.jobTemplate?.spec?.template?.metadata?.labels)) push(id(np), `podSelector ${show(np.obj.spec?.podSelector)}가 작업 파드 라벨과 다르다`);
    }
    if (es) {
      if (!same(es.obj.spec?.secretStoreRef, { kind: "ClusterSecretStore", name: LEDGER_COPY_STORE })) push(id(es), `store가 ${LEDGER_COPY_STORE}가 아니다(지금 ${show(es.obj.spec?.secretStoreRef)})`);
      const keys = (es.obj.spec?.data ?? []).map((x: any) => x?.remoteRef?.key);
      if (!same([...keys].sort(), LEDGER_COPY_R2_KEYS) || keys.some((k: unknown) => !isString(k) || k.startsWith("/")) || es.obj.spec?.dataFrom !== undefined) push(id(es), `읽는 키가 상대 키 ${show(LEDGER_COPY_R2_KEYS)}가 아니다(지금 ${show(keys)}, dataFrom ${show(es.obj.spec?.dataFrom)}). 절대 키는 store 폴더 밖까지 읽는다`);
    }
    // 복구 스위치를 끈 렌더에 남은 store·ExternalSecret은 olive-executor-key가 낸다(원인 하나에 위반 하나).
    if (u.secrets && stores.length !== 1) push(u.where, `store ${LEDGER_COPY_STORE}가 ${stores.length}개다(하나여야 한다)`);
    else if (u.secrets) {
      const s = stores[0].obj.spec ?? {};
      if (!same(s.conditions, [{ namespaces: [LEDGER_COPY_NS] }])) push(id(stores[0]), `store가 ${LEDGER_COPY_NS} 하나에만 열리지 않는다(지금 ${show(s.conditions)})`);
      if (s.provider?.infisical?.secretsScope?.secretsPath !== LEDGER_COPY_PATH) push(id(stores[0]), `store 폴더가 ${LEDGER_COPY_PATH}가 아니다(지금 ${show(s.provider?.infisical?.secretsScope?.secretsPath)})`);
    }
    if (np) {
      if (!same(np.obj.spec?.policyTypes, ["Egress"]) || np.obj.spec?.ingress !== undefined) push(id(np), `작업 파드 정책은 egress만이다(지금 policyTypes ${show(np.obj.spec?.policyTypes)}, ingress ${show(np.obj.spec?.ingress)})`);
      const refNp = u.sandbox.filter((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === SANDBOX_PROXY_NS && d.obj.metadata?.name === SESSION_EGRESS_NAME);
      const port = supNp[0]?.obj.spec?.ingress?.[0]?.ports?.[0]?.port;
      const toSup = { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": sup?.namespace } }, podSelector: { matchLabels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "supervisor" } } }], ports: [{ protocol: "TCP", port }] };
      if (refNp.length !== 1) push(u.where, `견줄 sandbox 프록시 정책(egress/egress-proxy)이 같은 맥락에 하나가 아니다(${refNp.length})`);
      else if (!same(np.obj.spec?.egress, [toSup, ...(refNp[0].obj.spec?.egress ?? [])])) push(id(np), `egress가 감독 포트·DNS·인터넷 443(sandbox 프록시와 같은 except) 셋이 아니다(지금 ${show(np.obj.spec?.egress)})`);
    }
    if (!admits) push(supNp[0] ? id(supNp[0]) : u.where, `감독 NetworkPolicy supervisor-from-clients가 ${LEDGER_COPY_NS}를 받지 않는다. 작업이 감독 포트에 닿지 못한다`);
    for (const d of u.olive.filter((x) => x.obj.kind === "Deployment" && nsOf(x) === sup?.namespace && x.obj.metadata?.name === sup?.deployment)) {
      const list = envOf(podSpec(d.obj)?.containers?.find((x: any) => x?.name === SUPERVISOR_CONTAINER), "OLIVE_LEDGER_COPY_NAMESPACE");
      if (list.length > 0 && (list.length !== 1 || plainOne(list) !== LEDGER_COPY_NS)) {
        push(`${id(d)} container ${SUPERVISOR_CONTAINER}`, `감독 env OLIVE_LEDGER_COPY_NAMESPACE(${envValues(list)})가 사본 ns ${LEDGER_COPY_NS} 하나가 아니다. 감독은 사본 작업 leaf URI의 ns와 이 값을 글자까지 대조해 다르면 사본을 내주지 않는다`);
      }
    }
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "사본 작업을 켠 차트 ci 렌더가 없다. 사본 문서를 확인할 수 없다");
  return out;
}

// 렌더된 wait-supervisor 명령을 실제 포트에 돌린다. 어느 경우에도 0으로 끝나야 본 작업이 돌아 112·110을 남긴다.
// 시각과 쉼은 앞에 붙인 가짜가 맡는다: 쉬면 시계가 그만큼 가고, opens-later면 첫 쉼에서 포트를 연다. 기대값은 60초 한도와 0.5초 쉼에서 나온다.
// 실행 기한은 한도를 잃은 명령이 ci를 끝없이 붙들지 않게 하는 것이고 시간을 재는 단언이 아니다.
function waitSupervisorTests(command: string[]): string[] {
  const bad: string[] = [];
  const fake = `
let clock = 0;
performance.now = () => clock;
const listen = (port) => Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
const first = listen(0);
const port = first.port;
if (process.env.MODE !== "open") first.stop(true);
if (process.env.MODE !== "no-address") process.env.OLIVE_SUPERVISOR_ADDR = "127.0.0.1:" + port;
Bun.sleep = async (ms) => {
  clock += ms;
  if (process.env.MODE === "opens-later" && clock === ms) listen(port);
};
`;
  const cases: [string, string, Record<string, unknown>][] = [
    ["열린 포트", "open", { event: "supervisor_reached", attempts: 1, ms: 0 }],
    ["처음에 거부하다 열리는 포트", "opens-later", { event: "supervisor_reached", attempts: 2, ms: 500 }],
    ["끝까지 닫힌 포트", "closed", { event: "supervisor_unreached", attempts: 121, ms: 60_000, last: "ECONNREFUSED" }],
    ["주소 없음", "no-address", { event: "wait_skipped" }],
  ];
  for (const [name, mode, want] of cases) {
    const r = Bun.spawnSync([process.execPath, ...command.slice(1, -1), `${fake}${command.at(-1)}`], { env: { MODE: mode }, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const out = r.stdout.toString().trim();
    let got: any;
    try {
      got = JSON.parse(out);
    } catch {
      got = {};
    }
    if (mode === "no-address") delete got.reason;
    if (r.exitCode !== 0 || !same(got, want)) bad.push(`wait-supervisor(${name}): 끝 코드 ${r.exitCode}, 기록 ${out}(기대 0과 ${JSON.stringify(want)}): ${r.stderr.toString().trim()}`);
  }
  return bad;
}

// checkLedgerCopy가 계약을 깬 렌더를 거절하는지. 켠 ci 렌더(ci/ledger-copy.yaml)의 문서를 하나씩 바꿔 본다.
// 대조는 입력을 만든 값 파일의 클러스터 값과 렌더 때 읽은 복구 스위치로 한다. 운영·VM에서 사본이나 복구 스위치를 바꾼 PR에서도
// 같은 결과여야 해서, 클러스터 값에 기대는 사례는 그 값을 뒤집거나 렌더를 새로 만들어 전제를 직접 세운다.
function ledgerCopyTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const run = (i: OliveInput, chartValues?: unknown, cv?: (c: string) => unknown) => checkLedgerCopy(targets, i.charts, i.deployed, i.keySwitch, chartValues, cv);
  const clean = run(base);
  if (clean.length > 0) bad.push(`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`);
  const pick = (i: OliveInput, kind: string, ns: string | null, name: string) => {
    const d = i.charts[OLIVE_CHART].find((x) => x.origin === CI_LEDGER_COPY && x.obj.kind === kind && (ns === null || nsOf(x) === ns) && x.obj.metadata?.name === name);
    if (!d) throw new Error(`${CI_LEDGER_COPY}에 ${kind} ${name}이 없다`);
    return d;
  };
  const pod = (i: OliveInput) => pick(i, "CronJob", LEDGER_COPY_NS, LEDGER_COPY_NAME).obj.spec.jobTemplate.spec.template.spec;
  const cases: [string, (i: OliveInput) => void, string][] = [
    ["장부 PVC를 붙임", (i) => {
      pod(i).volumes.push({ name: "ledger", persistentVolumeClaim: { claimName: "ledger" } });
    }, "장부 볼륨을 붙이지 않고"],
    ["hostPath를 붙임", (i) => {
      pod(i).volumes.push({ name: "host", hostPath: { path: "/var/lib/rancher" } });
    }, "장부 볼륨을 붙이지 않고"],
    ["시각을 04:00으로", (i) => {
      pick(i, "CronJob", LEDGER_COPY_NS, LEDGER_COPY_NAME).obj.spec.schedule = "0 4 * * *";
    }, "일정이"],
    ["시간대 없음", (i) => {
      delete pick(i, "CronJob", LEDGER_COPY_NS, LEDGER_COPY_NAME).obj.spec.timeZone;
    }, "일정이"],
    ["동시 실행 허용", (i) => {
      pick(i, "CronJob", LEDGER_COPY_NS, LEDGER_COPY_NAME).obj.spec.concurrencyPolicy = "Allow";
    }, "일정이"],
    ["보관 30일", (i) => {
      pod(i).containers[0].env.find((e: any) => e.name === "OLIVE_LEDGER_COPY_RETENTION_DAYS").value = "30";
    }, "보관 14일은 D-204"],
    ["env 하나 더함", (i) => {
      pod(i).containers[0].env.push({ name: "OLIVE_LEDGER_DIR", value: "/var/lib/olive" });
    }, "env 이름이"],
    ["command 바꿈", (i) => {
      pod(i).containers[0].command = ["bun", "src/main/supervisor.ts"];
    }, "command가 사본 진입점"],
    ["SA 토큰 붙임", (i) => {
      pod(i).automountServiceAccountToken = true;
    }, "automountServiceAccountToken"],
    ["init 없음", (i) => { delete pod(i).initContainers; }, "init은 wait-supervisor 하나다"],
    ["다른 init 더함", (i) => { pod(i).initContainers.push({ ...pod(i).initContainers[0], name: "extra" }); }, "init은 wait-supervisor 하나다"],
    ["다른 이름의 init", (i) => { pod(i).initContainers[0].name = "extra"; }, "init은 wait-supervisor 하나다"],
    ["임시 컨테이너 더함", (i) => { pod(i).ephemeralContainers = [{ name: "debug" }]; }, "컨테이너는 copy 하나다"],
    ["init 이미지 다름", (i) => { pod(i).initContainers[0].image = "ghcr.io/ukyi-app/olive@sha256:" + "a".repeat(64); }, "init wait-supervisor의 image가"],
    ["init 명령 다름", (i) => { pod(i).initContainers[0].command = ["bun", "src/main/ledger-copy.ts"]; }, "init wait-supervisor의 command가"],
    ["init에 args", (i) => { pod(i).initContainers[0].args = ["x"]; }, "init wait-supervisor의 args가"],
    ["init에 인증서 키 볼륨", (i) => { pod(i).initContainers[0].volumeMounts = [{ name: "tls", mountPath: "/run/olive/tls", readOnly: true }]; }, "init wait-supervisor의 volumeMounts가"],
    ["init에 R2 자격 env", (i) => {
      pod(i).initContainers[0].env.push({ name: "R2_SECRET_ACCESS_KEY", valueFrom: { secretKeyRef: { name: LEDGER_COPY_ES, key: "R2_SECRET_ACCESS_KEY" } } });
    }, "init wait-supervisor의 env가"],
    ["init에 R2 자격 envFrom", (i) => { pod(i).initContainers[0].envFrom = [{ secretRef: { name: LEDGER_COPY_ES } }]; }, "init wait-supervisor의 envFrom가"],
    ["init 주소가 본 작업과 다름", (i) => { pod(i).initContainers[0].env[0].value = "10.43.0.99:7443"; }, "init wait-supervisor의 env가"],
    ["init 메모리 한도가 본 작업보다 큼", (i) => { pod(i).initContainers[0].resources.limits.memory = "1Gi"; }, "init wait-supervisor의 resources가"],
    ["init 루트 쓰기", (i) => { pod(i).initContainers[0].securityContext.readOnlyRootFilesystem = false; }, "init wait-supervisor의 securityContext가"],
    ["init이 계속 도는 사이드카", (i) => { pod(i).initContainers[0].restartPolicy = "Always"; }, "init wait-supervisor의 restartPolicy가"],
    ["절대 키", (i) => {
      pick(i, "ExternalSecret", LEDGER_COPY_NS, LEDGER_COPY_ES).obj.spec.data[0].remoteRef.key = "/olive/supervisor/INSTRUCTION_SIGNING_KEY";
    }, "상대 키"],
    ["store를 감독 ns에도", (i) => {
      pick(i, "ClusterSecretStore", null, LEDGER_COPY_STORE).obj.spec.conditions[0].namespaces.push("olive-control");
    }, "하나에만 열리지 않는다"],
    ["egress except 하나 뺌", (i) => {
      pick(i, "NetworkPolicy", LEDGER_COPY_NS, LEDGER_COPY_NAME).obj.spec.egress[2].to[0].ipBlock.except.pop();
    }, "egress가 감독 포트"],
    ["ingress 더함", (i) => {
      const np = pick(i, "NetworkPolicy", LEDGER_COPY_NS, LEDGER_COPY_NAME).obj.spec;
      np.policyTypes = ["Ingress", "Egress"];
      np.ingress = [{}];
    }, "egress만이다"],
    ["감독 ingress에서 사본 ns 뺌", (i) => {
      const e = pick(i, "NetworkPolicy", "olive-control", "supervisor-from-clients").obj.spec.ingress[0].from[0].namespaceSelector.matchExpressions[0];
      e.values = e.values.filter((v: string) => v !== LEDGER_COPY_NS);
    }, "받지 않는다"],
    ["ns에 Secret 더함", (i) => {
      i.charts[OLIVE_CHART].push({ origin: CI_LEDGER_COPY, obj: { apiVersion: "v1", kind: "Secret", metadata: { name: "x", namespace: LEDGER_COPY_NS } } });
    }, "사본 작업 문서만 둔다"],
    ["복구 스위치를 켠 렌더에서 ExternalSecret 뺌", (i) => {
      const es = pick(i, "ExternalSecret", LEDGER_COPY_NS, LEDGER_COPY_ES);
      i.charts[OLIVE_CHART] = i.charts[OLIVE_CHART].filter((d) => d !== es);
    }, `ExternalSecret ${LEDGER_COPY_ES}이 0개다`],
    ["감독 사본 ns가 감독 ns", (i) => {
      podSpec(pick(i, "Deployment", "olive-control", "supervisor").obj).containers.find((c: any) => c.name === SUPERVISOR_CONTAINER).env.find((e: any) => e.name === "OLIVE_LEDGER_COPY_NAMESPACE").value = "olive-control";
    }, "감독 env OLIVE_LEDGER_COPY_NAMESPACE"],
    ["복구 스위치를 켠 렌더에서 store 뺌", (i) => {
      const s = pick(i, "ClusterSecretStore", null, LEDGER_COPY_STORE);
      i.charts[OLIVE_CHART] = i.charts[OLIVE_CHART].filter((d) => d !== s);
    }, `store ${LEDGER_COPY_STORE}가 0개다`],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(base);
    try {
      mutate(i);
    } catch (e) {
      bad.push(`${name}: ${(e as Error).message}`);
      continue;
    }
    const got = run(i);
    if (!got.some((v) => v.message.includes(match))) bad.push(`${name}: "${match}" 위반이 없다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  // 모양이 틀린 렌더는 위 대조가 이미 냈고 돌릴 명령이 없을 수 있다.
  if (clean.length === 0) bad.push(...waitSupervisorTests(pod(base).initContainers[0].command));
  // 감독 env OLIVE_LEDGER_COPY_NAMESPACE가 켠 렌더에만 있는지는 olive-supervisor-env의 표가 본다.
  const supEnvOf = (i: OliveInput, origin: string) => podSpec(i.charts[OLIVE_CHART].find((d) => d.origin === origin && d.obj.kind === "Deployment" && nsOf(d) === "olive-control")!.obj).containers.find((c: any) => c.name === SUPERVISOR_CONTAINER);
  const noEnv = structuredClone(base);
  const onSup = supEnvOf(noEnv, CI_LEDGER_COPY);
  onSup.env = onSup.env.filter((e: any) => e.name !== "OLIVE_LEDGER_COPY_NAMESPACE");
  if (!checkSupervisorEnv(targets, noEnv.charts, noEnv.deployed, noEnv.keySwitch).some((v) => v.message.includes("빠짐 [\"OLIVE_LEDGER_COPY_NAMESPACE\"]"))) bad.push("사본을 켠 렌더에서 감독 env OLIVE_LEDGER_COPY_NAMESPACE가 빠진 것을 거절하지 않았다");
  const extraEnv = structuredClone(base);
  supEnvOf(extraEnv, CI_SESSION).env.push({ name: "OLIVE_LEDGER_COPY_NAMESPACE", value: LEDGER_COPY_NS });
  if (!checkSupervisorEnv(targets, extraEnv.charts, extraEnv.deployed, extraEnv.keySwitch).some((v) => v.message.includes("표 밖 [\"OLIVE_LEDGER_COPY_NAMESPACE\"]"))) bad.push("사본을 끈 렌더의 감독 env OLIVE_LEDGER_COPY_NAMESPACE를 거절하지 않았다");
  const defaultOn = run(base, { ledgerCopy: { enabled: true } });
  if (!defaultOn.some((v) => v.message.includes("ledgerCopy.enabled 기본값은 false"))) bad.push("차트 기본값 true를 거절하지 않았다");
  const off = structuredClone(base);
  off.charts[OLIVE_CHART] = off.charts[OLIVE_CHART].filter((d) => d.origin !== CI_LEDGER_COPY);
  if (!run(off).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("사본 작업을 켠 ci 렌더가 없는데 빈 통과로 두었다");
  // 클러스터 값과의 짝: 올리브를 켠 root 렌더 클러스터 하나의 값만 뒤집어 읽으면(문서는 그대로) 걸려야 한다.
  const oliveCluster = [...new Set(expand(base.deployed[REAL] ?? []).filter((d) => deployedDoc(d) && sourceOf(d.origin).path === OLIVE_CHART).map((d) => sourceOf(d.origin).cluster))][0];
  if (oliveCluster === undefined) bad.push("올리브를 켠 root 렌더 클러스터가 없어 클러스터 값 짝을 시험하지 못했다");
  else {
    const flipped = ledgerCopyClusterValue(oliveCluster) !== true;
    if (!run(base, undefined, (c) => (c === oliveCluster ? flipped : ledgerCopyClusterValue(c))).some((v) => v.message.includes("클러스터 값 cluster.olive.ledgerCopy"))) {
      bad.push(`${oliveCluster} 값을 ${flipped}로 읽었는데 사본 문서가 그 반대인 root 렌더를 거절하지 않았다`);
    }
  }
  // 사본 leaf와 승인 규칙의 짝(olive-pki-policy): 규칙을 빼면 그 대상이 고르는 규칙 0개로 걸린다.
  const noRule = structuredClone(base);
  noRule.charts[OLIVE_CHART] = noRule.charts[OLIVE_CHART].filter((d) => !(d.origin === CI_LEDGER_COPY && isCrp(d) && d.obj.metadata?.name === `olive-tls-${LEDGER_COPY_ID}`));
  const pki = checkPkiPolicy(targets, oliveChartGroups(noRule.charts, noRule.deployed), noRule.deployed);
  if (!pki.some((v) => v.message.includes(`대상 ${LEDGER_COPY_ID}(${LEDGER_COPY_NS})를 고르는 승인 규칙이 0개다`))) bad.push(`사본 leaf의 승인 규칙을 뺀 렌더를 olive-pki-policy가 거절하지 않았다(걸린 것: ${pki.map(fmt).join("; ") || "없음"})`);
  // root 배선: 올리브·발급 기관을 켠 클러스터에서 클러스터 값만 켜면 그 클러스터 버킷으로 사본 문서가 나오고 이 검사를 지난다.
  // 같은 클러스터에서 복구 스위치(cluster.restore.externalSecrets)까지 끄면 사본 ns에 ExternalSecret이, 클러스터에 사본 store가 없고
  // 그래도 이 검사를 지난다. 그 렌더를 스위치 켬으로 읽으면 store를 요구해야 한다(스위치 값이 store 요구를 가른다).
  // 올리브가 꺼진 클러스터에서 켜면 root 렌더(templates/cluster-check.yaml)가 멈춘다.
  for (const c of clusterNames()) {
    const cv = readValues(`platform/root/values-${c}.yaml`);
    const ready = getPath(cv, "cluster.olive.enabled") === true && getPath(cv, "cluster.olive.pki.enabled") === true;
    const valueOn = (x: string) => (x === c ? true : ledgerCopyClusterValue(x));
    // 덧씌우지 않은 렌더의 복구 스위치는 값 파일의 것이다(복구 PR이면 이미 끔).
    const fileOff = getPath(cv, "cluster.restore.externalSecrets") === false;
    // 사본 작업은 신뢰 묶음을 요구하는데, 묶음은 발급 기관이 생긴 뒤에 넣어 올리브·PKI만 켠 M1 값 파일에는 없다(olive-prod.md 3절).
    // 그때만 시험용 묶음을 덧씌운다. 실제 값 파일에는 넣지 않는다.
    const trust = getPath(cv, "cluster.olive.trustBundlePem");
    const trustFill = ready && (trust === undefined || trust === null || trust === "") ? { trustBundlePem: CI_TRUST_PEM } : {};
    for (const forceOff of ready ? [false, true] : [false]) {
      const restoreOff = forceOff || fileOff;
      const label = `${c}에서 사본 작업을 켠${restoreOff ? "(복구 스위치 끔)" : ""} root 렌더`;
      const r = renderAll({ ...authorOffReal(), clusterOverlay: { [c]: { cluster: { olive: { ...trustFill, ledgerCopy: true }, ...(forceOff ? { restore: { externalSecrets: false } } : {}) } } }, fill: renderFill() });
      if (!ready) {
        if (!r.violations.some((v) => v.message.includes("cluster.olive.ledgerCopy는 cluster.olive.enabled·pki.enabled가 모두 true일 때만 켠다"))) bad.push(`${c}(올리브 또는 발급 기관 꺼짐)에서 사본 작업을 켠 root 렌더가 멈추지 않았다: ${r.violations.map(fmt).join("; ") || "통과"}`);
        continue;
      }
      if (r.violations.length > 0) {
        bad.push(`${label}가 실패했다: ${r.violations.map(fmt).join("; ")}`);
        continue;
      }
      const mine = expand(r.docs).filter((d) => sourceOf(d.origin).cluster === c);
      const jobs = mine.filter((d) => d.obj.kind === "CronJob" && nsOf(d) === LEDGER_COPY_NS);
      const bucket = jobs[0]?.obj.spec?.jobTemplate?.spec?.template?.spec?.containers?.[0]?.env?.find((e: any) => e?.name === "OLIVE_LEDGER_COPY_BUCKET")?.value;
      const want = getPath(cv, "cluster.olive.ledgerCopyBucket");
      if (jobs.length !== 1 || bucket !== want) bad.push(`${label}의 사본 CronJob(${jobs.length}개)이 그 클러스터 버킷 ${show(want)}를 받지 않았다(지금 ${show(bucket)})`);
      const ks = renderedKeySwitch(r.docs);
      if (ks[c] !== !restoreOff) bad.push(`${label}에서 olive Application의 복구 스위치를 ${show(ks[c])}로 읽었다(기대 ${!restoreOff})`);
      const secrets = mine.filter((d) => (d.obj.kind === "ExternalSecret" && nsOf(d) === LEDGER_COPY_NS) || (d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === LEDGER_COPY_STORE));
      if (secrets.length !== (restoreOff ? 0 : 2)) bad.push(`${label}의 사본 store·ExternalSecret이 ${secrets.length}개다(기대 ${restoreOff ? 0 : 2})`);
      const got = checkLedgerCopy(targets, base.charts, { [REAL]: r.docs }, ks, undefined, valueOn);
      if (got.length > 0) bad.push(`${label}가 olive-ledger-copy에 걸렸다: ${got.map(fmt).join("; ")}`);
      if (restoreOff && !checkLedgerCopy(targets, base.charts, { [REAL]: r.docs }, { ...ks, [c]: true }, undefined, valueOn).some((v) => v.message.includes(`store ${LEDGER_COPY_STORE}가 0개다`))) {
        bad.push(`${label}를 복구 스위치 켬으로 읽었는데 사본 store가 없는 것을 거절하지 않았다`);
      }
    }
  }
  return bad;
}

// 세션 파드(platform/olive/templates/session-deployment.yaml·networkpolicy-session.yaml, O10 D-254~D-269). 규칙 olive-session-pod.
// platform/olive를 렌더한 곳(ci 렌더, 켠 root 렌더)마다 본다.
//   - 문: 감독 env OLIVE_TARGETS의 세션 줄(대상 id나 ns가 세션이거나 roles에 session)이 렌더 값 session.supervisorTarget이 true면 정확히
//     {namespace, roles: [session], target} 하나이고, 아니면 0개다. 감독은 그 줄이 들어오는 순간 세션 박자를 돌린다. 문을 연 렌더의 제어 env
//     OLIVE_SESSION_BODY는 "on"이다(꺼진 본체 포트는 시작을 기록만 한다). 차트 기본값 supervisorTarget은 false다.
//   - 클러스터 값 짝: 올리브를 켠 root 렌더에서 olive Application이 받은 session.bodyPort가 "on"인지와 supervisorTarget이 값 파일의
//     cluster.olive.sessionBody·sessionTarget과 같다(root가 값을 넘기지 않으면 켠 클러스터에서도 꺼진 채 통과한다).
//   - 꺼짐: 값 session.enabled가 true가 아니면 세션 ns의 문서가 0개다. 차트 기본값도 false다(root는 클러스터 값이 true일 때만 넘긴다).
//   - 켬: Deployment가 하나이고 Recreate, 파드는 SA 토큰 없음·PID 공간 나누지 않음·hostUsers 없음(자격 소켓의 SO_PEERCRED 대조는 두 컨테이너가 같은
//     user namespace일 때만 성립한다)·uid 65532·fsGroup 없음·seccomp RuntimeDefault. 컨테이너는 init olive-init·fetch, 제어 control, 본체 body다.
//     제어는 olive 이미지의 세션 실행기 진입점이고 uid를 바꾸지 않으며, 본체 포트 스위치(OLIVE_SESSION_BODY)는 on·off 하나이고 차트 기본값은 off다.
//     hc는 OLIVE_HC_BIN = hc-bin 마운트 안의 고정 경로다. 본체는 본체 이미지, uid·gid 10002이고 env는 HTTPS_PROXY(세션 출구 프록시)와
//     빈 값 셋뿐이다(자격·olive 값을 받지 않는다). 본체 command의 Claude 경로는 claude-bin 마운트 안의 고정 경로다.
//     fetch init은 digest로 고정한 이미지, 제어·본체와 다른 uid 10001이고 env는 프록시·HOME과 고정 파일 둘의 판·주소·sha256·크기뿐이다.
//     주소는 https이고 호스트가 SESSION_EGRESS_HOSTS와 값 sessionEgress.allowedDomains 둘 다에 있다(프록시 밖으로는 받지 못한다).
//     모든 컨테이너는 권한 상승 없음·읽기 전용 루트·capability 없음이고, init의 limits는 olive-limits(제어+본체 합)를 넘지 않는다.
//   - 볼륨 권한: 컨테이너마다 붙는 볼륨과 읽기 전용 여부가 SESSION_MOUNTS와 정확히 같다(비밀·저장소·세대 표식은 제어에만, relay는 제어 쓰기·본체 읽기,
//     받은 실행 파일은 fetch만 쓰기이고 hc는 제어만, Claude는 본체만 읽기 전용으로 본다).
//     role-shm은 그 표에 적지 않고, 모든 컨테이너의 마운트와 볼륨을 실행기 파드와 같은 표(SHM_MOUNT, SPLIT_VOLUMES)로 본다.
//     한 컨테이너 안에서 마운트 경로가 같거나 한쪽이 다른 쪽 안에 있지 않다(overlapProblems, 실행기 파드와 같은 함수).
//     어느 컨테이너도 /etc/claude-code(본체 이미지의 관리 설정 자리)나 그 위·아래에 붙이지 않는다.
//   - egress: 세션 ns의 NetworkPolicy가 기본 거부와 egress 정책 하나이고, egress 항목이 감독 포트와 출구 프록시 포트 둘과 정확히 같다. ingress 항목은 없다.
//   - 한도: olive-limits가 제어와 본체 limits의 합이다.
const SESSION_RULE = "olive-session-pod";
const SESSION_CONTROL = "control";
const SESSION_BODY = "body";
const SESSION_COMMAND = ["bun", "src/main/session-executor.ts"];
const SESSION_BODY_UID = 10002;
const SESSION_CONTROL_UID = 65532;
const MANAGED_SETTINGS_DIR = "/etc/claude-code";
const SESSION_FETCH = "fetch";
const SESSION_FETCH_UID = 10001;
// 받은 실행 파일이 붙는 자리. 본체 init의 셋째 인자(olive src/body/config.ts)와 세션 실행기의 OLIVE_HC_BIN(src/session/config.ts)이 이 경로다.
const SESSION_CLAUDE_MOUNT = { volume: "claude-bin", dir: "/opt/claude", bin: "/opt/claude/claude" };
const SESSION_HC_MOUNT = { volume: "hc-bin", dir: "/opt/hc", bin: "/opt/hc/hc" };
const SESSION_BODY_SWITCH_VALUES = ["on", "off"];
// 세션 실행기가 OLIVE_TRUST_DIR 안에서 읽는 감독 지시 검증 공개 키의 파일 이름(olive src/session/config.ts files.supervisorKey).
// 못 읽으면 기동 단계 material에서 supervisor_key_unreadable로 멈춘다(src/session/runtime.ts).
const SESSION_SUPERVISOR_KEY_FILE = "supervisor-signing.pub";
// fetch init의 고정 파일 둘. 접두사마다 _VERSION·_URL·_SHA256·_SIZE를 받는다.
const SESSION_FETCH_FILES = ["HC", "CLAUDE"];
const SESSION_FETCH_ENV = ["HOME", "HTTPS_PROXY", ...SESSION_FETCH_FILES.flatMap((p) => ["VERSION", "URL", "SHA256", "SIZE"].map((k) => `${p}_${k}`))].sort();
const DIGEST_IMAGE = /@sha256:[0-9a-f]{64}$/;
// 컨테이너 → 볼륨 이름 → 읽기 전용. 템플릿을 바꾸면 이 표도 함께 고친다. 모든 컨테이너에 붙는 SHM_VOLUME은 SHM_MOUNT로 따로 본다.
const SESSION_MOUNTS: Record<string, Record<string, boolean>> = {
  [INIT_CONTAINER]: { "agent-bin": false, "olive-generation": false },
  [SESSION_FETCH]: { [SESSION_HC_MOUNT.volume]: false, [SESSION_CLAUDE_MOUNT.volume]: false },
  [SESSION_CONTROL]: { tls: true, trust: true, "effect-signing": true, store: false, "olive-generation": true, tmp: false, relay: false, "sessions-ctl": false, [SESSION_HC_MOUNT.volume]: true },
  [SESSION_BODY]: { relay: true, "sessions-body": false, [SESSION_CLAUDE_MOUNT.volume]: true },
};
// fetch init 한 줄의 꼴. 문제 문장 목록을 낸다(빈 목록이면 통과).
function fetchEnvProblems(fetch: any, proxy: string, allowed: unknown): string[] {
  const out: string[] = [];
  const env: any[] = fetch?.env ?? [];
  if (!same(env.map((e) => e?.name).sort(), SESSION_FETCH_ENV) || env.some((e) => e?.valueFrom !== undefined)) out.push(`env 이름(${show(env.map((e) => e?.name))})이 ${show(SESSION_FETCH_ENV)}의 평문 값이 아니다`);
  if (plainOne(envOf(fetch, "HTTPS_PROXY")) !== proxy) out.push(`HTTPS_PROXY(${show(plainOne(envOf(fetch, "HTTPS_PROXY")))})가 세션 출구 프록시 ${proxy}가 아니다(세션 ns의 바깥 길은 그 프록시 하나다)`);
  const allowedList = Array.isArray(allowed) ? allowed : [];
  for (const p of SESSION_FETCH_FILES) {
    const v = (k: string) => plainOne(envOf(fetch, `${p}_${k}`)) ?? "";
    if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(v("VERSION"))) out.push(`${p}_VERSION(${show(v("VERSION"))})이 x.y.z가 아니다`);
    if (!/^[0-9a-f]{64}$/.test(v("SHA256"))) out.push(`${p}_SHA256(${show(v("SHA256"))})이 64자 소문자 hex가 아니다`);
    if (!/^[1-9][0-9]*$/.test(v("SIZE"))) out.push(`${p}_SIZE(${show(v("SIZE"))})가 양의 정수가 아니다(curl --max-filesize와 크기 대조에 쓴다)`);
    let u: URL | undefined;
    try {
      u = new URL(v("URL"));
    } catch {
      u = undefined;
    }
    if (!u || u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") out.push(`${p}_URL(${show(v("URL"))})이 포트·사용자 정보 없는 https 주소가 아니다`);
    else if (!SESSION_EGRESS_HOSTS.includes(u.hostname) || !allowedList.includes(u.hostname)) out.push(`${p}_URL의 호스트 ${u.hostname}이 출구 프록시 허용 목록(${show(SESSION_EGRESS_HOSTS)}, 값 ${show(allowed)}) 밖이다`);
  }
  return out;
}
const SESSION_BODY_ENV = ["BUN_BE_BUN", "BUN_OPTIONS", "HTTPS_PROXY", "LD_PRELOAD"];
// 값 파일(platform/root/values-<클러스터>.yaml)의 세션 스위치. root는 cluster.olive.session이 켜진 클러스터에서 이 둘이 true일 때만 넘긴다.
type SessionSwitch = "sessionBody" | "sessionTarget";
const sessionClusterValue = (c: string, key: SessionSwitch) => getPath(readValues(`platform/root/values-${c}.yaml`), `cluster.olive.${key}`);
const overlapsPath = (a: string, b: string) => a === b || a.startsWith(b.endsWith("/") ? b : b + "/") || b.startsWith(a.endsWith("/") ? a : a + "/");

export function checkSessionPod(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValue: (c: string, key: SessionSwitch) => unknown = sessionClusterValue,
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: SESSION_RULE, where, message });
  const defaultOn = getPath(chartValues, "session.enabled");
  if (defaultOn !== false) push(`${OLIVE_CHART}/values.yaml`, `session.enabled 기본값은 false다(지금 ${show(defaultOn)}). root는 클러스터 값이 true일 때만 넘겨, 기본값이 true면 올리브를 켠 모든 클러스터에 세션 파드가 생긴다`);
  const defaultPort = getPath(chartValues, "session.bodyPort");
  if (defaultPort !== "off") push(`${OLIVE_CHART}/values.yaml`, `session.bodyPort 기본값은 "off"다(지금 ${show(defaultPort)}). 기본값을 켜면 세션을 켠 모든 클러스터에서 본체 포트가 열린다`);
  const defaultTarget = getPath(chartValues, "session.supervisorTarget");
  if (defaultTarget !== false) push(`${OLIVE_CHART}/values.yaml`, `session.supervisorTarget 기본값은 false다(지금 ${show(defaultTarget)}). 기본값을 켜면 세션을 켠 모든 클러스터의 감독이 세션 박자를 돌린다`);
  const t = targets.find((x) => x.kind === SESSION_KIND && x.declaredBy === OLIVE_CHART);
  const sup = targets.find((x) => x.kind === "supervisor" && x.declaredBy === OLIVE_CHART);
  if (!t || !sup) return out;
  let onInCi = 0;
  const sessionRow = { namespace: t.namespace, roles: [SESSION_KIND], target: t.id };
  for (const [origin, group] of oliveChartGroups(charts, deployed)) {
    // 렌더 값을 읽지 못하는 root 렌더(소유 Application 없음)는 olive-owner·olive-ignore-differences가 낸다. 값 없이 보면 세션을 켠 클러스터의
    // 세션 문서와 세션 줄을 모두 끈 렌더의 위반으로 잘못 읽는다.
    const rv = renderValues(origin, deployed);
    if (rv === undefined) continue;
    const get = rv.get;
    const targetOn = get("session.supervisorTarget") === true;
    // 클러스터 값 짝.
    if (rv.cluster !== undefined) {
      const c = rv.cluster;
      const bodyOn = get("session.bodyPort") === "on";
      if (bodyOn !== (clusterValue(c, "sessionBody") === true)) push(origin, `olive Application이 받은 session.bodyPort(${show(get("session.bodyPort"))})가 클러스터 값 cluster.olive.sessionBody(${show(clusterValue(c, "sessionBody"))})와 맞지 않는다. root는 그 값이 true일 때만 "on"을 넘긴다`);
      if (targetOn !== (clusterValue(c, "sessionTarget") === true)) push(origin, `olive Application이 받은 session.supervisorTarget(${show(get("session.supervisorTarget"))})이 클러스터 값 cluster.olive.sessionTarget(${show(clusterValue(c, "sessionTarget"))})와 맞지 않는다. root는 그 값이 true일 때만 넘긴다`);
    }
    // 문. 감독 Deployment가 없거나 env가 JSON이 아니면 olive-supervisor-env가 낸다.
    for (const d of group.filter((x) => x.obj.kind === "Deployment" && nsOf(x) === sup.namespace && x.obj.metadata?.name === sup.deployment)) {
      const c = (podSpec(d.obj)?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
      let rows: unknown;
      try {
        rows = JSON.parse(plainOne(envOf(c, "OLIVE_TARGETS")) ?? "[]");
      } catch {
        rows = [];
      }
      const hits = (Array.isArray(rows) ? rows : []).filter((r: any) => r?.target === t.id || r?.namespace === t.namespace || (Array.isArray(r?.roles) && r.roles.includes(SESSION_KIND)));
      const where = `${id(d)} container ${SUPERVISOR_CONTAINER}`;
      if (!targetOn && hits.length > 0) push(where, `감독 OLIVE_TARGETS에 세션 줄이 있다(${show(hits)}). 감독은 그 줄이 들어오는 순간 세션 박자를 돌린다. 세션 대상 문(session.supervisorTarget)이 꺼진 렌더다`);
      if (targetOn && !same(hits, [sessionRow])) push(where, `감독 OLIVE_TARGETS의 세션 줄(${show(hits)})이 ${show(sessionRow)} 하나가 아니다(session.supervisorTarget 켬). 감독은 roles의 session으로 세션 자리를 알고, 둘이면 세션 실행기를 고르지 못한다`);
    }
    const on = get?.("session.enabled") === true;
    const inNs = group.filter((d) => nsOf(d) === t.namespace || (d.obj.kind === "Namespace" && d.obj.metadata?.name === t.namespace));
    if (!on) {
      if (inNs.length > 0) push(origin, `값 session.enabled가 켜지지 않은 렌더에 세션 ns ${t.namespace}의 문서가 있다: ${inNs.map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).join(", ")}`);
      continue;
    }
    if (origin.startsWith("chart:")) onInCi++;
    const deps = inNs.filter((d) => d.obj.kind === "Deployment");
    if (deps.length !== 1 || deps[0].obj.metadata?.name !== t.deployment) {
      push(origin, `세션 ns ${t.namespace}의 Deployment가 ${t.deployment} 하나가 아니다(${deps.map((d) => d.obj.metadata?.name).join(", ") || "없음"})`);
      continue;
    }
    const dep = deps[0];
    const where = id(dep);
    const cw = (c: any) => `${where} container ${c?.name}`;
    if (dep.obj.spec?.strategy?.type !== "Recreate") push(where, `strategy가 Recreate가 아니다(${show(dep.obj.spec?.strategy)}). 두 파드가 겹치면 세대 표식과 저장소가 겹친다`);
    const spec = podSpec(dep.obj) ?? {};
    if (spec.automountServiceAccountToken !== false) push(where, "파드의 automountServiceAccountToken이 false가 아니다");
    if (spec.shareProcessNamespace !== undefined && spec.shareProcessNamespace !== false) push(where, "shareProcessNamespace를 두지 않는다(본체가 제어 프로세스를 보면 경계가 마운트뿐이 아니게 된다)");
    if (spec.hostUsers !== undefined) push(where, `hostUsers(${show(spec.hostUsers)})를 두지 않는다. 자격 소켓의 상대 uid 대조는 두 컨테이너가 같은 user namespace일 때만 성립한다`);
    const podSc = spec.securityContext ?? {};
    const wantPodSc = { runAsNonRoot: true, runAsUser: SESSION_CONTROL_UID, runAsGroup: SESSION_CONTROL_UID, seccompProfile: { type: "RuntimeDefault" } };
    if (!same(podSc, wantPodSc)) push(where, `파드 securityContext(${show(podSc)})가 ${show(wantPodSc)}와 다르다(fsGroup을 두면 본체도 제어의 그룹이 된다)`);
    const containers: any[] = spec.containers ?? [];
    const inits: any[] = spec.initContainers ?? [];
    const names = (l: any[]) => l.map((c) => String(c?.name)).sort();
    if (!same(names(containers), [SESSION_BODY, SESSION_CONTROL]) || !same(names(inits), [SESSION_FETCH, INIT_CONTAINER].sort()) || (spec.ephemeralContainers ?? []).length > 0) {
      push(where, `파드 구성이 일반 컨테이너 ${SESSION_CONTROL}·${SESSION_BODY}, init ${INIT_CONTAINER}·${SESSION_FETCH}가 아니다(일반 ${show(names(containers))}, init ${show(names(inits))})`);
      continue;
    }
    const control = containers.find((c) => c.name === SESSION_CONTROL);
    const body = containers.find((c) => c.name === SESSION_BODY);
    const oliveImage = `${get?.("image.repository")}@${get?.("image.digest")}`;
    const bodyImage = `${get?.("session.body.image.repository")}@${get?.("session.body.image.digest")}`;
    for (const c of [...inits, ...containers]) {
      const sc = c.securityContext ?? {};
      if (sc.allowPrivilegeEscalation !== false || sc.readOnlyRootFilesystem !== true || !same(sc.capabilities, { drop: ["ALL"] }) || sc.privileged === true) {
        push(cw(c), `권한 상승 없음·읽기 전용 루트·capability drop ALL이 아니다(${show(sc)})`);
      }
      for (const m of c.volumeMounts ?? []) {
        if (isString(m?.mountPath) && overlapsPath(m.mountPath, MANAGED_SETTINGS_DIR)) push(cw(c), `${m.mountPath}에 볼륨 ${m.name}을 붙였다. ${MANAGED_SETTINGS_DIR}는 본체 이미지 안의 관리 설정 자리라 위·아래에 아무것도 붙이지 않는다(D-256)`);
        if (m?.subPath !== undefined || m?.subPathExpr !== undefined) push(cw(c), `마운트 ${m.name}이 subPath를 쓴다`);
      }
      for (const [name, mr] of Object.entries(SHM_MOUNT)) for (const p of mountProblems(c.volumeMounts ?? [], c.name, name, mr)) push(cw(c), p);
      for (const p of overlapProblems(c.volumeMounts ?? [], c.name)) push(cw(c), p);
      const own = (c.volumeMounts ?? []).filter((m: any) => !Object.hasOwn(SHM_MOUNT, m?.name));
      const got = Object.fromEntries(own.map((m: any) => [m?.name, m?.readOnly === true]));
      const want = SESSION_MOUNTS[c.name] ?? {};
      if (!same(got, want) || own.length !== Object.keys(want).length) push(cw(c), `볼륨과 읽기 전용 여부(${show(got)})가 ${show(want)}와 다르다(비밀·저장소·세대 표식은 제어에만, relay는 제어 쓰기·본체 읽기 전용)`);
      if ((c.envFrom ?? []).length > 0) push(cw(c), "envFrom을 두지 않는다");
      if ((c.volumeDevices ?? []).length > 0) push(cw(c), "volumeDevices를 두지 않는다");
    }
    const shmVolume = (spec.volumes ?? []).find((v: any) => v?.name === SHM_VOLUME);
    const shmProblem = emptyDirProblem(shmVolume, SHM_VOLUME, SPLIT_VOLUMES[SHM_VOLUME]);
    if (shmProblem) push(where, shmProblem);
    if (!same(control.command, SESSION_COMMAND)) push(cw(control), `command(${show(control.command)})가 세션 실행기 진입점 ${show(SESSION_COMMAND)}가 아니다`);
    if (control.image !== oliveImage) push(cw(control), `이미지(${control.image})가 olive 이미지(${oliveImage})가 아니다`);
    const controlUid = control.securityContext?.runAsUser ?? podSc.runAsUser;
    if (controlUid !== SESSION_CONTROL_UID || (control.securityContext?.runAsGroup !== undefined && control.securityContext.runAsGroup !== SESSION_CONTROL_UID)) push(cw(control), `제어의 uid(${show(controlUid)})가 ${SESSION_CONTROL_UID}가 아니다. 본체 init은 소켓을 연 쪽이 이 uid인지 본다`);
    const bodySwitch = plainOne(envOf(control, "OLIVE_SESSION_BODY"));
    if (bodySwitch === undefined || !SESSION_BODY_SWITCH_VALUES.includes(bodySwitch)) push(cw(control), `OLIVE_SESSION_BODY(${show(envOf(control, "OLIVE_SESSION_BODY"))})가 on·off 평문 값 하나가 아니다. 다른 값이면 세션 실행기가 81로 끝난다`);
    else if (targetOn && bodySwitch !== "on") push(cw(control), `세션 대상 문(session.supervisorTarget)을 연 렌더인데 OLIVE_SESSION_BODY가 ${bodySwitch}다. 본체 포트가 꺼진 세션 실행기는 감독의 시작을 기록만 하고 자격 값을 버린다`);
    if (plainOne(envOf(control, "OLIVE_HC_BIN")) !== SESSION_HC_MOUNT.bin) push(cw(control), `OLIVE_HC_BIN(${show(envOf(control, "OLIVE_HC_BIN"))})이 fetch가 대조한 hc 자리 ${SESSION_HC_MOUNT.bin}가 아니다`);
    const mountAt = (c: any, v: string) => (c?.volumeMounts ?? []).filter((m: any) => m?.name === v).map((m: any) => m?.mountPath);
    if (!same(mountAt(control, SESSION_HC_MOUNT.volume), [SESSION_HC_MOUNT.dir])) push(cw(control), `${SESSION_HC_MOUNT.volume}이 ${SESSION_HC_MOUNT.dir}에 붙지 않았다(${show(mountAt(control, SESSION_HC_MOUNT.volume))})`);
    if (!same(mountAt(body, SESSION_CLAUDE_MOUNT.volume), [SESSION_CLAUDE_MOUNT.dir])) push(cw(body), `${SESSION_CLAUDE_MOUNT.volume}이 ${SESSION_CLAUDE_MOUNT.dir}에 붙지 않았다(${show(mountAt(body, SESSION_CLAUDE_MOUNT.volume))})`);
    const changes = get("reviewer.bodyTools") === true ? ["publish"] : get("author.bodyTools") === true ? ["author"] : [];
    const wantBodyCommand = [get("session.body.initPath"), "/run/olive/relay", "/b", SESSION_CLAUDE_MOUNT.bin, String(SESSION_CONTROL_UID), ...changes, ...(get("reader.bodyTools") === true ? ["reading"] : []), ...(get("reviewer.pulls.bodyTools") === true ? ["pull-review"] : []), ...(get("memo.bodyTools") === true ? ["search-memory"] : []), ...(get("memo.recallBodyTools") === true ? ["memos"] : []), ...(get("knowledge.bodyTools") === true ? ["knowledge"] : []), ...(get("replyStart.body") === true ? ["reply-start"] : []), ...(get("remember.bodyTools") === true ? ["remember"] : []), ...(get("forget.bodyTools") === true ? [get("forget.ask") === true ? "ask-forget" : "forget"] : []), ...(get("learn.bodyTools") === true ? ["learn"] : []), ...(get("author.changeNotesBody") === true ? ["change-notes"] : [])];
    if (!same(body.command, wantBodyCommand)) push(cw(body), `본체 command(${show(body.command)})가 ${show(wantBodyCommand)}와 다르다. 셋째 인자는 fetch가 대조한 Claude 실행 파일이고, 그 뒤의 author는 본체의 변경 도구(author.bodyTools)를, 그 자리의 publish는 리뷰와 초안 PR까지(reviewer.bodyTools)를, reading은 읽기 도구(reader.bodyTools)를, pull-review는 공개 PR 리뷰의 도구(reviewer.pulls.bodyTools)를, search-memory는 지난 일 찾기(memo.bodyTools)를, memos는 앞의 진단을 메모에서 먼저 찾기(memo.recallBodyTools)를, knowledge는 지식 글 찾기(knowledge.bodyTools)를, reply-start는 시작 알림의 목적(replyStart.body)을, remember는 기억해 달라는 말의 안내(remember.bodyTools)를, forget은 지워 달라는 말의 안내(forget.bodyTools)를, 그 자리의 ask-forget은 확인 버튼의 부탁(forget.ask)을, learn은 대화에서 배우기(learn.bodyTools)를 켠 렌더에만 있다`);
    if (body.args !== undefined) push(cw(body), `본체 args(${show(body.args)})를 두지 않는다. 본체 init의 인자는 command가 다 준다`);
    // 감독 공개 키: 제어의 OLIVE_TRUST_DIR에 붙은 ConfigMap 볼륨을 따라가 그 폴더의 supervisor-signing.pub이 값 supervisor.signingKey.publicKeyPem인지 본다.
    const supKey = get?.("supervisor.signingKey.publicKeyPem");
    if (isString(supKey) && supKey !== "") {
      const trustDir = plainOne(envOf(control, "OLIVE_TRUST_DIR"));
      const trustMount = (control.volumeMounts ?? []).find((m: any) => m?.mountPath === trustDir);
      const trustVol = (spec.volumes ?? []).find((v: any) => v?.name === trustMount?.name)?.configMap;
      const items: any[] | undefined = trustVol?.items;
      const key = items === undefined ? SESSION_SUPERVISOR_KEY_FILE : items.find((x: any) => x?.path === SESSION_SUPERVISOR_KEY_FILE)?.key;
      const cm = inNs.find((d) => d.obj.kind === "ConfigMap" && d.obj.metadata?.name === trustVol?.name);
      const got = isString(key) ? cm?.obj.data?.[key] : undefined;
      if (got !== supKey) {
        push(cw(control), `OLIVE_TRUST_DIR(${show(trustDir)})의 ${SESSION_SUPERVISOR_KEY_FILE}이 값 supervisor.signingKey.publicKeyPem이 아니다(볼륨 ${show(trustMount?.name)}, ConfigMap ${show(trustVol?.name)}의 키 ${show(key)}: ${got === undefined ? "없음" : "다른 값"}). 세션 실행기가 감독 지시를 검증하지 못해 기동 단계 material에서 멈춘다`);
      }
    }
    const fetch = inits.find((c) => c.name === SESSION_FETCH);
    const proxyUrl = `http://${get?.("sessionEgress.clusterIP")}:${get?.("sessionEgress.port")}`;
    for (const m of fetchEnvProblems(fetch, proxyUrl, get?.("sessionEgress.allowedDomains"))) push(cw(fetch), `fetch: ${m}`);
    if (!isString(fetch.image) || !DIGEST_IMAGE.test(fetch.image)) push(cw(fetch), `fetch: 이미지(${show(fetch.image)})가 digest로 고정되지 않았다`);
    const fsc = fetch.securityContext ?? {};
    if (fsc.runAsUser !== SESSION_FETCH_UID || fsc.runAsGroup !== SESSION_FETCH_UID) push(cw(fetch), `fetch: uid·gid(${show(fsc.runAsUser)}·${show(fsc.runAsGroup)})가 ${SESSION_FETCH_UID}가 아니다. 받은 파일은 제어(${SESSION_CONTROL_UID})도 본체(${SESSION_BODY_UID})도 아닌 uid가 소유한다`);
    if (body.image !== bodyImage || body.image === oliveImage) push(cw(body), `이미지(${body.image})가 본체 이미지 값(${bodyImage})이 아니다`);
    const bsc = body.securityContext ?? {};
    if (bsc.runAsUser !== SESSION_BODY_UID || bsc.runAsGroup !== SESSION_BODY_UID) push(cw(body), `본체의 uid·gid(${show(bsc.runAsUser)}·${show(bsc.runAsGroup)})가 ${SESSION_BODY_UID}가 아니다. 자격 소켓은 이 uid의 연결에만 값을 넘긴다`);
    const benv: any[] = body.env ?? [];
    const proxy = proxyUrl;
    if (!same(benv.map((e) => e?.name).sort(), SESSION_BODY_ENV) || benv.some((e) => e?.valueFrom !== undefined) || plainOne(envOf(body, "HTTPS_PROXY")) !== proxy || ["BUN_BE_BUN", "BUN_OPTIONS", "LD_PRELOAD"].some((n) => plainOne(envOf(body, n)) !== "")) {
      push(cw(body), `본체 env(${show(benv)})가 HTTPS_PROXY(${proxy})와 빈 값 BUN_BE_BUN·BUN_OPTIONS·LD_PRELOAD뿐이 아니다(본체는 자격·olive 값을 env로 받지 않는다)`);
    }
    // egress.
    const nps = inNs.filter((d) => d.obj.kind === "NetworkPolicy");
    const denies = nps.filter((d) => same(d.obj.spec, DENY_ALL_SPEC));
    if (denies.length !== 1) push(origin, `세션 ns의 기본 거부 NetworkPolicy가 ${denies.length}개다(정확히 하나)`);
    const ingress = nps.flatMap((d) => d.obj.spec?.ingress ?? []);
    if (ingress.length > 0) push(origin, `세션 ns에 ingress 허용 항목이 있다(${show(ingress)}). 세션 파드는 듣지 않는다`);
    const supLabels = { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": sup.kind };
    const wantEgress = [
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": sup.namespace } }, podSelector: { matchLabels: supLabels } }], ports: [{ protocol: "TCP", port: get?.("supervisor.port") }] },
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": SESSION_EGRESS_NS } }, podSelector: { matchLabels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": SESSION_EGRESS_NAME } } }], ports: [{ protocol: "TCP", port: get?.("sessionEgress.port") }] },
    ];
    const egress = nps.flatMap((d) => d.obj.spec?.egress ?? []);
    if (!same(egress, wantEgress)) push(origin, `세션 ns의 egress 항목(${show(egress)})이 감독 포트와 출구 프록시 포트 둘이 아니다(D-251·D-263)`);
    // 한도.
    const quota = inNs.find((d) => d.obj.kind === "ResourceQuota" && d.obj.metadata?.name === "olive-limits");
    const sumCpu = cpuMilli(control.resources?.limits?.cpu) + cpuMilli(body.resources?.limits?.cpu);
    const sumMem = memBytes(control.resources?.limits?.memory) + memBytes(body.resources?.limits?.memory);
    if (!quota || cpuMilli(quota.obj.spec?.hard?.["limits.cpu"]) !== sumCpu || memBytes(quota.obj.spec?.hard?.["limits.memory"]) !== sumMem) {
      push(origin, `세션 ns의 olive-limits(${show(quota?.obj.spec?.hard)})가 제어와 본체 limits의 합(cpu ${sumCpu}m, 메모리 ${sumMem}바이트)이 아니다`);
    }
    // 파드 실효 limits는 max(일반 합, 가장 큰 init)이다. init이 합을 넘으면 실효 limits가 olive-limits를 넘어 파드가 생기지 않는다.
    for (const c of inits) {
      const lim = c.resources?.limits ?? {};
      if (!(cpuMilli(lim.cpu) > 0 && cpuMilli(lim.cpu) <= sumCpu && memBytes(lim.memory) > 0 && memBytes(lim.memory) <= sumMem)) push(cw(c), `init limits(${show(lim)})가 없거나 제어와 본체 limits의 합(cpu ${sumCpu}m, 메모리 ${sumMem}바이트)을 넘는다`);
    }
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "세션 파드를 켠 차트 ci 렌더가 없다. 세션 파드 문서를 확인할 수 없다");
  return out;
}

// 세션 스위치 넷의 차례와 root 배선(platform/root/templates/cluster-check.yaml, templates/olive.yaml, 차트 _helpers.tpl olive.session.switches).
// 올리브·발급 기관을 켠 클러스터마다 값 파일의 스위치 넷을 모두 덮어 렌더한다. 값 파일이 이미 켠 스위치도 덮으므로 VM에서 켜는 PR에서도
// 같은 결과다. 켠 렌더의 세션 본체 이미지·판은 RENDER_FILL의 가짜다.
//   - 멈춤: 출구 프록시 없이 세션, 세션 없이 본체 포트, 본체 포트 없이 세션 대상(root 렌더만 본다). 올리브가 꺼진 클러스터에서 세션.
//   - 통과: 문 닫힌 세션 파드, 네 스위치 모두, 네 스위치와 장부 사본을 켜고 복구 스위치(cluster.restore.externalSecrets)를 끈 렌더.
//     올리브 검사 전부(oliveChecks)가 위반 0이어야 한다. 클러스터 값 짝은 그 렌더의 값으로 읽는다.
//   - 모양: 감독 OLIVE_TARGETS의 세션 줄은 대상 문을 열었을 때만 정확히 하나, 제어 env OLIVE_SESSION_BODY는 본체 포트 값, 사본을 켜면 감독 env
//     OLIVE_LEDGER_COPY_NAMESPACE가 사본 ns다. 네 스위치를 켠 렌더를 바꿔 문 검사가 거절하는지도 본다.
function sessionSwitchTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const dir = tempDir("olive-session-switches");
  const sw = (sessionEgress: boolean, session: boolean, sessionBody: boolean, sessionTarget: boolean) => ({ sessionEgress, session, sessionBody, sessionTarget });
  const rootOnly = (c: string, name: string, overlay: unknown) => {
    const f = join(dir, `${c}-${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    return helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
  };
  const SESSION_STOP = "cluster.olive.session은 cluster.olive.enabled·pki.enabled·sessionEgress가 모두 true일 때만 켠다";
  for (const c of clusterNames()) {
    const cv = readValues(`platform/root/values-${c}.yaml`);
    const ready = getPath(cv, "cluster.olive.enabled") === true && getPath(cv, "cluster.olive.pki.enabled") === true;
    const stops: [string, Record<string, boolean>, string][] = ready
      ? [
          ["session-no-egress", sw(false, true, false, false), SESSION_STOP],
          ["body-no-session", sw(true, false, true, false), "cluster.olive.sessionBody는 cluster.olive.session이 true일 때만 켠다"],
          ["target-no-body", sw(true, true, false, true), "cluster.olive.sessionTarget는 cluster.olive.session·sessionEgress·sessionBody가 모두 true일 때만 켠다"],
        ]
      : [["session-olive-off", sw(true, true, false, false), SESSION_STOP]];
    for (const [name, olive, match] of stops) {
      const r = rootOnly(c, name, { cluster: { olive } });
      if (r.ok || !r.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
    }
    if (!ready) continue;
    // 신뢰 묶음은 발급 기관이 생긴 뒤에 넣는 값이라(olive-prod.md 3절 M1 → M2) 올리브·PKI만 켠 M1 값 파일에는 없다. 세션을 켜는 양성
    // 사례는 그때만 시험용 묶음을 덧씌운다. 실제 값 파일에는 넣지 않는다.
    const trust = getPath(cv, "cluster.olive.trustBundlePem");
    const trustFill = trust === undefined || trust === null || trust === "" ? { trustBundlePem: CI_TRUST_PEM } : {};
    const passes: [string, Record<string, boolean>, boolean, boolean][] = [
      ["세션 파드(대상 문 닫힘)", sw(true, true, false, false), false, false],
      ["세션 스위치 넷", sw(true, true, true, true), false, false],
      ["세션 스위치 넷·장부 사본·복구 스위치 끔", sw(true, true, true, true), true, true],
    ];
    for (const [label, olive, copy, restoreOff] of passes) {
      const tag = `${c} ${label}`;
      // 다른 클러스터는 FORCED 렌더처럼 올리브를 켠다(oliveChecks가 클러스터마다 소유 Application을 본다).
      const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster: { olive: { ...olive, ...trustFill, ledgerCopy: copy }, ...(restoreOff ? { restore: { externalSecrets: false } } : {}) } } } });
      if (r.violations.length > 0) {
        bad.push(`${tag}: root 렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`);
        continue;
      }
      const ks = renderedKeySwitch(r.docs);
      const deployed = { [REAL]: r.docs, [FORCED]: r.docs };
      const sessionValue = (x: string, key: SessionSwitch) => (x === c ? olive[key] : sessionClusterValue(x, key));
      const copyValue = (x: string) => (x === c ? copy : ledgerCopyClusterValue(x));
      // 클러스터 값 짝은 두 규칙이 값 파일을 읽으므로 이 렌더의 값으로 따로 부른다. 나머지 올리브 검사는 그대로 모두 돈다.
      const pairs = isClusterValuePair;
      const input = { ...base, deployed, keySwitch: ks };
      const got = [
        ...oliveChecks(input).filter((v) => !pairs(v)),
        ...checkSessionPod(targets, base.charts, deployed, undefined, sessionValue).filter(pairs),
        ...checkLedgerCopy(targets, base.charts, deployed, ks, undefined, copyValue).filter(pairs),
      ];
      if (got.length > 0) bad.push(`${tag}: 올리브 검사에 걸렸다: ${got.map(fmt).join("; ")}`);
      const mine = r.docs.filter((d) => sourceOf(d.origin).cluster === c);
      const supDep = mine.find((d) => d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor");
      const supC = podSpec(supDep?.obj ?? {})?.containers?.find((x: any) => x?.name === SUPERVISOR_CONTAINER);
      const rows: any[] = JSON.parse(plainOne(envOf(supC, "OLIVE_TARGETS")) ?? "[]");
      const sessionRows = rows.filter((x) => x?.target === "session" || x?.namespace === "olive-session");
      const wantRows = olive.sessionTarget ? [{ namespace: "olive-session", roles: ["session"], target: "session" }] : [];
      if (!same(sessionRows, wantRows)) bad.push(`${tag}: 감독 OLIVE_TARGETS의 세션 줄이 ${show(sessionRows)}다(기대 ${show(wantRows)})`);
      const control = podSpec(mine.find((d) => d.obj.kind === "Deployment" && nsOf(d) === "olive-session")?.obj ?? {})?.containers?.find((x: any) => x?.name === SESSION_CONTROL);
      const wantBody = olive.sessionBody ? "on" : "off";
      if (plainOne(envOf(control, "OLIVE_SESSION_BODY")) !== wantBody) bad.push(`${tag}: 제어 env OLIVE_SESSION_BODY가 ${show(envOf(control, "OLIVE_SESSION_BODY"))}다(기대 "${wantBody}")`);
      const copyNs = plainOne(envOf(supC, "OLIVE_LEDGER_COPY_NAMESPACE"));
      if (copyNs !== (copy ? "olive-ledger-copy" : undefined)) bad.push(`${tag}: 감독 env OLIVE_LEDGER_COPY_NAMESPACE가 ${show(copyNs)}다(기대 ${copy ? "olive-ledger-copy" : "없음"})`);
      if (!olive.sessionTarget || copy) continue;
      // 네 스위치를 켠 렌더를 바꿔 문 검사가 거절하는지. 문서는 두 렌더 칸이 같은 객체를 나눠 쓴다.
      const door = (name: string, mutate: () => void, undo: () => void, match: string, cvf = sessionValue) => {
        mutate();
        const hit = checkSessionPod(targets, base.charts, deployed, undefined, cvf).some((v) => v.message.includes(match));
        undo();
        if (!hit) bad.push(`${tag} ${name}: "${match}" 위반이 없다`);
      };
      const envTargets = supC.env.find((e: any) => e.name === "OLIVE_TARGETS");
      const keep = envTargets.value;
      door("세션 줄 빠짐", () => (envTargets.value = JSON.stringify(rows.filter((x) => x?.target !== "session"))), () => (envTargets.value = keep), "감독 OLIVE_TARGETS의 세션 줄");
      door("세션 줄 둘", () => (envTargets.value = JSON.stringify([...rows, ...sessionRows])), () => (envTargets.value = keep), "감독 OLIVE_TARGETS의 세션 줄");
      door("세션 줄 roles가 작업자 역할", () => (envTargets.value = JSON.stringify(rows.map((x) => (x?.target === "session" ? { ...x, roles: ["diagnosis"] } : x)))), () => (envTargets.value = keep), "감독 OLIVE_TARGETS의 세션 줄");
      const bodyEnv = control.env.find((e: any) => e.name === "OLIVE_SESSION_BODY");
      door("대상 문을 열고 본체 포트 off", () => (bodyEnv.value = "off"), () => (bodyEnv.value = "on"), "세션 대상 문(session.supervisorTarget)을 연 렌더");
      door("값 파일은 대상 끔", () => {}, () => {}, "cluster.olive.sessionTarget", (x, key) => (x === c && key === "sessionTarget" ? false : sessionValue(x, key)));
      door("값 파일은 본체 포트 끔", () => {}, () => {}, "cluster.olive.sessionBody", (x, key) => (x === c && key === "sessionBody" ? false : sessionValue(x, key)));
    }
  }
  return bad;
}

// checkSessionPod가 계약을 깬 렌더를 거절하는지. 세션을 켠 ci 렌더(ci/session.yaml)의 문서를 하나씩 바꿔 본다.
function sessionPodTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const run = (i: OliveInput, chartValues?: unknown) => checkSessionPod(targets, i.charts, i.deployed, chartValues);
  const clean = run(base);
  if (clean.length > 0) bad.push(`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`);
  const pick = (i: OliveInput, kind: string, ns: string, name: string) => i.charts[OLIVE_CHART].find((d) => d.origin === CI_SESSION && d.obj.kind === kind && nsOf(d) === ns && d.obj.metadata?.name === name);
  const pod = (i: OliveInput) => podSpec(pick(i, "Deployment", "olive-session", "session")!.obj);
  const ctr = (i: OliveInput, n: string) => pod(i).containers.find((c: any) => c.name === n);
  const cases: [string, (i: OliveInput) => void, string][] = [
    ["감독 OLIVE_TARGETS에 세션 줄", (i) => {
      const c = podSpec(pick(i, "Deployment", "olive-control", "supervisor")!.obj).containers.find((x: any) => x.name === SUPERVISOR_CONTAINER);
      const e = c.env.find((x: any) => x.name === "OLIVE_TARGETS");
      e.value = JSON.stringify([...JSON.parse(e.value), { namespace: "olive-session", roles: ["session"], target: "session" }]);
    }, "감독 OLIVE_TARGETS에 세션 줄"],
    ["본체 uid 65532", (i) => { ctr(i, SESSION_BODY).securityContext.runAsUser = 65532; }, "본체의 uid"],
    ["제어 uid 0", (i) => { ctr(i, SESSION_CONTROL).securityContext.runAsUser = 0; }, "제어의 uid"],
    ["본체 relay 쓰기", (i) => { delete ctr(i, SESSION_BODY).volumeMounts.find((m: any) => m.name === "relay").readOnly; }, "볼륨과 읽기 전용 여부"],
    ["본체에 저장소", (i) => { ctr(i, SESSION_BODY).volumeMounts.push({ name: "store", mountPath: "/s2" }); }, "볼륨과 읽기 전용 여부"],
    ["본체 /etc/claude-code에 ConfigMap", (i) => {
      pod(i).volumes.push({ name: "managed", configMap: { name: "managed" } });
      ctr(i, SESSION_BODY).volumeMounts.push({ name: "managed", mountPath: "/etc/claude-code", readOnly: true });
    }, "/etc/claude-code"],
    ["제어 /etc에 볼륨", (i) => { ctr(i, SESSION_CONTROL).volumeMounts.find((m: any) => m.name === "tmp").mountPath = "/etc"; }, "/etc/claude-code"],
    ["egress에 인터넷 443", (i) => {
      pick(i, "NetworkPolicy", "olive-session", "session-egress")!.obj.spec.egress.push({ to: [{ ipBlock: { cidr: "0.0.0.0/0" } }], ports: [{ protocol: "TCP", port: 443 }] });
    }, "egress 항목"],
    ["ingress 허용", (i) => { pick(i, "NetworkPolicy", "olive-session", "session-egress")!.obj.spec.ingress = [{}]; }, "ingress 허용"],
    ["본체 포트 on·off 밖 값", (i) => { ctr(i, SESSION_CONTROL).env.find((e: any) => e.name === "OLIVE_SESSION_BODY").value = "true"; }, "OLIVE_SESSION_BODY"],
    ["본체 포트 env 없음", (i) => { ctr(i, SESSION_CONTROL).env = ctr(i, SESSION_CONTROL).env.filter((e: any) => e.name !== "OLIVE_SESSION_BODY"); }, "OLIVE_SESSION_BODY"],
    ["OLIVE_HC_BIN이 본체 폴더", (i) => { ctr(i, SESSION_CONTROL).env.find((e: any) => e.name === "OLIVE_HC_BIN").value = "/s/hc"; }, "OLIVE_HC_BIN"],
    ["제어 hc-bin 쓰기", (i) => { delete ctr(i, SESSION_CONTROL).volumeMounts.find((m: any) => m.name === "hc-bin").readOnly; }, "볼륨과 읽기 전용 여부"],
    ["본체 claude-bin 쓰기", (i) => { delete ctr(i, SESSION_BODY).volumeMounts.find((m: any) => m.name === "claude-bin").readOnly; }, "볼륨과 읽기 전용 여부"],
    ["본체에 hc-bin", (i) => { ctr(i, SESSION_BODY).volumeMounts.push({ name: "hc-bin", mountPath: "/opt/hc", readOnly: true }); }, "볼륨과 읽기 전용 여부"],
    ["제어에 claude-bin", (i) => { ctr(i, SESSION_CONTROL).volumeMounts.push({ name: "claude-bin", mountPath: "/opt/claude", readOnly: true }); }, "볼륨과 읽기 전용 여부"],
    ["본체 claude-bin 자리 다름", (i) => { ctr(i, SESSION_BODY).volumeMounts.find((m: any) => m.name === "claude-bin").mountPath = "/opt/claude2"; }, "claude-bin이 /opt/claude"],
    ["본체 Claude 경로가 쓰기 폴더", (i) => { ctr(i, SESSION_BODY).command[3] = "/b/claude"; }, "Claude 실행 파일"],
    ["fetch 없음", (i) => { pod(i).initContainers = pod(i).initContainers.filter((c: any) => c.name !== "fetch"); }, "파드 구성"],
    ["fetch 주소가 허용 밖 호스트", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "CLAUDE_URL").value = "https://example.com/claude"; }, "fetch: CLAUDE_URL의 호스트"],
    ["fetch 주소가 http", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "HC_URL").value = "http://releases.herdr.dev/core/0.1.23/herdr-core-linux-x86_64.tar.gz"; }, "fetch: HC_URL"],
    ["fetch sha256 짧음", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "HC_SHA256").value = "abc"; }, "fetch: HC_SHA256"],
    ["fetch 크기 지수 표기", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "CLAUDE_SIZE").value = "3.05579144e+08"; }, "fetch: CLAUDE_SIZE"],
    ["fetch 프록시 없음", (i) => { const f = pod(i).initContainers.find((c: any) => c.name === "fetch"); f.env = f.env.filter((e: any) => e.name !== "HTTPS_PROXY"); }, "fetch: HTTPS_PROXY"],
    ["fetch 이미지 태그만", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").image = "docker.io/nicolaka/netshoot:v0.17"; }, "fetch: 이미지"],
    ["fetch uid가 본체", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").securityContext.runAsUser = 10002; }, "fetch: uid"],
    ["fetch 읽기 전용 루트 아님", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").securityContext.readOnlyRootFilesystem = false; }, "권한 상승 없음"],
    ["fetch limits가 한도 넘음", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").resources.limits.memory = "4Gi"; }, "init limits"],
    ["본체 env에 자격", (i) => { ctr(i, SESSION_BODY).env.push({ name: "CLAUDE_CODE_OAUTH_TOKEN", valueFrom: { secretKeyRef: { name: "x", key: "y" } } }); }, "본체 env"],
    ["hostUsers false", (i) => { pod(i).hostUsers = false; }, "hostUsers"],
    ["shareProcessNamespace", (i) => { pod(i).shareProcessNamespace = true; }, "shareProcessNamespace"],
    ["본체가 olive 이미지", (i) => { ctr(i, SESSION_BODY).image = ctr(i, SESSION_CONTROL).image; }, "본체 이미지 값"],
    ["한도가 제어 몫만", (i) => { pick(i, "ResourceQuota", "olive-session", "olive-limits")!.obj.spec.hard["limits.cpu"] = "500m"; }, "olive-limits"],
    ["RollingUpdate", (i) => { pick(i, "Deployment", "olive-session", "session")!.obj.spec.strategy = { type: "RollingUpdate" }; }, "Recreate"],
    ["세션 olive-trust에 감독 공개 키 없음", (i) => { delete pick(i, "ConfigMap", "olive-session", "olive-trust")!.obj.data["supervisor-signing.pub"]; }, "supervisor-signing.pub"],
    ["세션 olive-trust의 감독 공개 키가 다른 값", (i) => { pick(i, "ConfigMap", "olive-session", "olive-trust")!.obj.data["supervisor-signing.pub"] = "-----BEGIN PUBLIC KEY-----\nother\n-----END PUBLIC KEY-----\n"; }, "supervisor-signing.pub"],
    ["trust 볼륨 items가 감독 공개 키를 뺌", (i) => { pod(i).volumes.find((v: any) => v.name === "trust").configMap.items = [{ key: "ca-bundle.pem", path: "ca-bundle.pem" }]; }, "supervisor-signing.pub"],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(base);
    try {
      mutate(i);
    } catch (e) {
      bad.push(`${name}: 켠 ci 렌더에서 바꿀 문서를 찾지 못했다(${e})`);
      continue;
    }
    const got = run(i);
    if (!got.some((v) => v.message.includes(match))) bad.push(`${name}: "${match}" 위반이 없다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  // /dev/shm 덮개. 바꾼 자리 하나에 위반 하나만 나와야 한다.
  const anyCtr = (i: OliveInput, n: string) => [...pod(i).initContainers, ...pod(i).containers].find((c: any) => c.name === n);
  const shmCases: [string, (i: OliveInput) => void, string][] = [
    ...["olive-init", "fetch", "control", "body"].flatMap((n): [string, (i: OliveInput) => void, string][] => [
      [`${n}에 /dev/shm 덮개 없음`, (i) => { const c = anyCtr(i, n); c.volumeMounts = c.volumeMounts.filter((m: any) => m.name !== "role-shm"); }, `role-shm을 ${n}에 붙이지 않았다`],
      [`${n}의 /dev/shm 덮개가 쓰기 가능`, (i) => { delete anyCtr(i, n).volumeMounts.find((m: any) => m.name === "role-shm").readOnly; }, `role-shm을 readOnly: true로 붙이지 않았다(${n})`],
      [`${n}의 덮개가 다른 자리`, (i) => { anyCtr(i, n).volumeMounts.find((m: any) => m.name === "role-shm").mountPath = "/dev/shm2"; }, `role-shm의 mountPath "/dev/shm2"가 표의 고정 경로 /dev/shm가 아니다(${n})`],
    ]),
    ["덮개 볼륨이 디스크", (i) => { delete pod(i).volumes.find((v: any) => v.name === "role-shm").emptyDir.medium; }, "볼륨 role-shm이 표의 메모리 emptyDir(sizeLimit 1Mi)가 아니다"],
    ["덮개 볼륨이 호스트의 /dev/shm", (i) => { const v = pod(i).volumes.find((x: any) => x.name === "role-shm"); delete v.emptyDir; v.hostPath = { path: "/dev/shm" }; }, "볼륨 role-shm이 표의 메모리 emptyDir(sizeLimit 1Mi)가 아니다"],
    ["제어의 tmp가 덮개 아래", (i) => { ctr(i, SESSION_CONTROL).volumeMounts.find((m: any) => m.name === "tmp").mountPath = "/dev/shm/x"; }, "마운트 경로가 겹친다: tmp(/dev/shm/x)와 role-shm(/dev/shm)(control."],
    ["본체의 sessions-body가 덮개와 같은 자리", (i) => { ctr(i, SESSION_BODY).volumeMounts.find((m: any) => m.name === "sessions-body").mountPath = "/dev/shm"; }, "마운트 경로가 겹친다: sessions-body(/dev/shm)와 role-shm(/dev/shm)(body."],
  ];
  for (const [name, mutate, match] of shmCases) {
    const i = structuredClone(base);
    try {
      mutate(i);
    } catch (e) {
      bad.push(`${name}: 켠 ci 렌더에서 바꿀 자리를 찾지 못했다(${e})`);
      continue;
    }
    const got = run(i);
    if (got.length !== 1 || !got[0].message.includes(match)) bad.push(`${name}: "${match}" 위반 하나가 아니다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  if (!run(base, { session: { enabled: true } }).some((v) => v.message.includes("session.enabled 기본값은 false"))) bad.push("차트 기본값 true를 거절하지 않았다");
  if (!run(base, { session: { enabled: false, bodyPort: "on" } }).some((v) => v.message.includes("session.bodyPort 기본값"))) bad.push("차트 기본값 bodyPort \"on\"을 거절하지 않았다");
  // 본체 포트 on은 허용 값이다(hc가 fetch로 들어온다). on이 거절되면 켜는 PR이 막힌다.
  const portOn = structuredClone(base);
  ctr(portOn, SESSION_CONTROL).env.find((e: any) => e.name === "OLIVE_SESSION_BODY").value = "on";
  const onGot = run(portOn);
  if (onGot.length > 0) bad.push(`본체 포트 on 렌더가 걸렸다: ${onGot.map(fmt).join("; ")}`);
  // 꺼진 렌더(ci/front-door.yaml)에 세션 문서가 끼면 거절한다.
  const leak = structuredClone(base);
  const dep = leak.charts[OLIVE_CHART].find((d) => d.origin === CI_SESSION && d.obj.kind === "Deployment" && nsOf(d) === "olive-session");
  if (!dep) bad.push("세션을 켠 ci 렌더에 세션 Deployment가 없다");
  else {
    leak.charts[OLIVE_CHART].push({ ...structuredClone(dep), origin: CI_FRONT_DOOR });
    if (!run(leak).some((v) => v.message.includes("켜지지 않은 렌더에 세션 ns"))) bad.push("세션을 끈 렌더의 세션 Deployment를 거절하지 않았다");
  }
  const off = structuredClone(base);
  off.charts[OLIVE_CHART] = off.charts[OLIVE_CHART].filter((d) => !(nsOf(d) === "olive-session" || d.obj.metadata?.name === "olive-session"));
  if (!run(off).some((v) => v.message.includes("세션 ns olive-session의 Deployment"))) bad.push("켠 ci 렌더에서 세션 문서가 빠진 것을 거절하지 않았다");
  // ci/session.yaml은 ci/enabled.yaml에 세션 칸(session)만 더한 사본이다. 나머지가 갈라지면 세션 렌더가 다른 값 묶음을 검사하게 된다.
  const strip = (f: string) => {
    const v: any = structuredClone(readValues(`${OLIVE_CHART}/ci/${f}`));
    delete v?.session;
    return v;
  };
  if (!same(strip("session.yaml"), strip("enabled.yaml"))) bad.push("ci/session.yaml에서 session 칸을 뺀 값이 ci/enabled.yaml과 다르다(같은 PR에서 함께 고친다)");
  return bad;
}

function oliveChecks(input: OliveInput): Violation[] {
  const targets = targetList(input.targets);
  // 실제 값으로 켠 렌더에도 격리 검사를 건다. render 단계는 지금 root(꺼진 구성 요소 없음)와 ci/*.yaml 렌더만 본다.
  const forcedApps = (input.deployed[FORCED] ?? []).filter(deployedDoc);
  return [
    ...checkTargetShape(input.targets),
    ...checkChartTargets(targets, input.charts, input.chartRenders),
    ...checkExecutorStore(targets, input.charts, input.deployed),
    ...checkExecutorSplit(targets, input.charts, input.deployed),
    ...checkExecutorKey(targets, input.charts, input.deployed, input.keySwitch),
    ...checkSupervisorEnv(targets, input.charts, input.deployed, input.keySwitch),
    ...checkRoleProfile(targets, input.charts, input.deployed),
    ...checkTestEnv(targets, input.charts, input.deployed, input.keySwitch),
    ...checkFrontDoor(targets, input.charts, input.deployed, input.keySwitch),
    ...checkSupervisorAdmin(targets, input.charts, input.deployed),
    ...checkSupervisorPolicy(targets, input.charts, input.deployed),
    ...checkSessionEgress(targets, input.charts, input.deployed),
    ...checkSessionPod(targets, input.charts, input.deployed),
    ...checkLedgerCopy(targets, input.charts, input.deployed, input.keySwitch),
    ...checkObservationRelay(targets, input.charts, input.deployed),
    ...checkDiagnosis(targets, input.charts, input.deployed),
    ...checkAuthor(targets, input.charts, input.deployed, undefined, (c) => input.author[c]),
    ...checkReviewer(targets, input.charts, input.deployed, undefined, (c) => input.reviewer[c]),
    ...checkReader(targets, input.charts, input.deployed, undefined, (c) => input.reader[c]),
    ...checkFakeMark(targets, input.deployed),
    ...checkDeployed(targets, input.deployed),
    ...checkIgnoreDifferences(targets, input.deployed),
    ...checkOliveIsolation(forcedApps, input.targets, input.host),
    ...checkLabelSelectors([...Object.values(input.charts).flat(), ...forcedApps]),
  ];
}

// 관측 중계(templates/observation-relay.yaml, 값 observationRelay). 모델이 도는 진단 실행기가 부르고, 클러스터 전체를 읽는 토큰을 쥔 파드다.
// 중계는 부르는 쪽을 확인하지 않아 네트워크 정책이 유일한 신원 확인이다. 그래서 문서를 부분이 아니라 통째로 아래 표와 견준다.
// 표는 차트에서 읽지 않고 글자로 적는다: 차트만 고친 PR이 여기서 걸린다. 부르는 쪽(진단 실행기의 egress·환경)도 이 주소를 그대로 쓴다.
//   - ns olive-observation에는 표의 문서만 둔다(출처와 상관없이). 정책은 합집합이라 허용 정책 하나가 길을 연다. RoleBinding과 Secret도 여기서 걸린다.
//   - 그 ns는 targets.yaml 밖이다. 대상 ns에는 SA 바인딩과 토큰을 두지 않는다(olive-isolation).
//   - 역할의 권한과 바인딩의 짝은 policy.ts readonly-rbac이 본다. 여기서는 둘이 하나씩 있는지만 본다.
//   - 맥락은 checkLedgerCopy와 같다: 차트 ci 렌더 하나씩, 실제 값 렌더의 클러스터 하나씩. 켠 ci 렌더가 하나도 없으면 실패한다.
const OBSERVATION_RULE = "olive-observation-relay";
const OBSERVATION_LABELS = { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "observation-relay", "app.kubernetes.io/part-of": "olive" };
const OBSERVATION_VMAUTH = "olive-observation-vmauth";
const OBSERVATION_IP = "10.43.0.33";
const OBSERVATION_VMAUTH_IP = "10.43.0.34";
const OBSERVATION_PORT = 8080;
const VMAUTH_NS = "observability";
const VMAUTH_LABELS = { "app.kubernetes.io/name": "vmauth" };
const VMAUTH_PORT = 8427;
const OBSERVATION_CLIENT = { ns: "olive-diagnosis", deployment: "executor", labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "executor" } };
const peer = (ns: string, labels: Record<string, string>) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": ns } }, podSelector: { matchLabels: labels } });
const tcp = (port: number) => [{ protocol: "TCP", port }];
// 실행기 파드의 라벨(차트 helper olive.selectorLabels). 허용 정책의 선택자와 실제 파드를 모두 이 값에 견준다.
const executorLabels = (kind: string) => ({ "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": kind });
// 실행기 ns의 허용 정책 가운데 실행기 파드의 egress에 걸리지 않는 것. 그런 정책의 길은 열리지 않고 전체 거부만 남는데, 규칙만 모아 견주면 드러나지 않는다.
const strayEgress = (nps: Doc[], kind: string) =>
  nps.filter((d) => (d.obj.spec?.egress ?? []).length > 0 && !(same(d.obj.spec.podSelector, { matchLabels: executorLabels(kind) }) && same(d.obj.spec.policyTypes, ["Egress"])));
const strayWords = (d: Doc) => `실행기 파드의 출구 정책이 아니다(podSelector ${show(d.obj.spec?.podSelector)}, policyTypes ${show(d.obj.spec?.policyTypes)}). 이 정책의 길이 열리지 않는다`;
// 정책은 그대로인데 파드의 라벨만 바뀌면 strayEgress에 걸리지 않고 그 파드에는 전체 거부만 남는다. Deployment가 없거나 거듭되면 olive-chart-targets가 낸다.
const missedPods = (docs: Doc[], t: Target) =>
  docs.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment && !selects({ matchLabels: executorLabels(t.kind) }, podLabelsOf(d.obj)));
const missedWords = (d: Doc) => `출구 정책이 고르는 라벨이 실행기 파드와 맞지 않는다(${show(podLabelsOf(d.obj))}). 이 파드에는 전체 거부만 걸린다`;
const OBSERVATION_API_DIR = "/run/olive/kubernetes-api";
const OBSERVATION_ENV = [
  { name: "OLIVE_OBSERVATION_PORT", value: String(OBSERVATION_PORT) },
  { name: "OLIVE_OBSERVATION_AUTHORITY", value: `${OBSERVATION_IP}:${OBSERVATION_PORT}` },
  { name: "OLIVE_OBSERVATION_API_URL", value: "https://10.43.0.1" },
  { name: "OLIVE_OBSERVATION_TOKEN_FILE", value: `${OBSERVATION_API_DIR}/token` },
  { name: "OLIVE_OBSERVATION_CA_FILE", value: `${OBSERVATION_API_DIR}/ca.crt` },
  { name: "OLIVE_OBSERVATION_LOGS_METRICS_URL", value: `http://${OBSERVATION_VMAUTH_IP}:${VMAUTH_PORT}` },
  { name: "OLIVE_OBSERVATION_FREE_TEXT", value: "off" },
];
// 파드 spec과 컨테이너의 칸 전부. 표에 없는 칸(hostNetwork, initContainers, envFrom 등)이 있어도 걸린다. image는 따로 보고 resources는 schema가 본다.
const OBSERVATION_POD: Record<string, unknown> = {
  serviceAccountName: OBSERVATION.sa,
  automountServiceAccountToken: false,
  enableServiceLinks: false,
  securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: "RuntimeDefault" } },
  volumes: [
    {
      name: "kubernetes-api",
      projected: { defaultMode: 0o444, sources: [{ serviceAccountToken: { path: "token", expirationSeconds: 3600 } }, { configMap: { name: "kube-root-ca.crt", items: [{ key: "ca.crt", path: "ca.crt" }] } }] },
    },
  ],
};
const OBSERVATION_CONTAINER: Record<string, unknown> = {
  name: "relay",
  command: ["bun", "src/main/observation-relay.ts"],
  env: OBSERVATION_ENV,
  ports: [{ name: "http", containerPort: OBSERVATION_PORT, protocol: "TCP" }],
  readinessProbe: { httpGet: { path: "/readyz", port: "http" }, periodSeconds: 10 },
  securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
  volumeMounts: [{ name: "kubernetes-api", mountPath: OBSERVATION_API_DIR, readOnly: true }],
};
const OBSERVATION_DOCS: [string, string, string][] = [
  ["/Namespace", "", OBSERVATION.ns],
  ["/ServiceAccount", OBSERVATION.ns, OBSERVATION.sa],
  ["apps/Deployment", OBSERVATION.ns, OBSERVATION.sa],
  ["/Service", OBSERVATION.ns, OBSERVATION.sa],
  ["networking.k8s.io/NetworkPolicy", OBSERVATION.ns, "default-deny"],
  ["networking.k8s.io/NetworkPolicy", OBSERVATION.ns, OBSERVATION.sa],
  ["rbac.authorization.k8s.io/ClusterRole", "", OBSERVATION.role],
  ["rbac.authorization.k8s.io/ClusterRoleBinding", "", OBSERVATION.role],
  ["/Service", VMAUTH_NS, OBSERVATION_VMAUTH],
  ["networking.k8s.io/NetworkPolicy", VMAUTH_NS, OBSERVATION_VMAUTH],
];

// 한 맥락. cidrs는 API 서버의 실제 목적지다: ci 렌더는 ci 값의 가짜 주소, 클러스터는 값 파일의 cluster.kubernetesApi.endpointCIDRs
// (그 값이 노드 주소인지는 render.ts가 host/clusters/<클러스터>.env의 NODE_IP와 견준다).
type ObservationUnit = { where: string; cluster?: string; docs: Doc[]; cidrs: unknown };
function observationUnits(charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): ObservationUnit[] {
  const units: ObservationUnit[] = [];
  const ci = expand(charts[OLIVE_CHART] ?? []);
  for (const origin of [...new Set(ci.map((d) => d.origin))]) units.push({ where: origin, docs: ci.filter((d) => d.origin === origin), cidrs: ["192.0.2.10/32"] });
  for (const [variant, raw] of Object.entries(deployed)) {
    const docs = expand(raw);
    for (const c of [...new Set(docs.map((d) => sourceOf(d.origin).cluster).filter(isString))]) {
      units.push({ where: `${variant}[${c}]`, cluster: c, docs: docs.filter((d) => sourceOf(d.origin).cluster === c), cidrs: getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.kubernetesApi.endpointCIDRs") });
    }
  }
  return units;
}
const observationClusterValue = (c: string) => getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.observationRelay");

export function checkObservationRelay(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValue: (c: string) => unknown = observationClusterValue,
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: OBSERVATION_RULE, where, message });
  const def = getPath(chartValues, "observationRelay.enabled");
  if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `observationRelay.enabled 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 관측 중계를 켠다`);
  for (const t of targets.filter((x) => x.namespace === OBSERVATION.ns)) {
    push(OLIVE_TARGETS_FILE, `대상 ${t.id}의 ns가 관측 중계의 ${OBSERVATION.ns}다. 이 ns는 대상 목록 밖이다(대상 ns에는 SA 바인딩과 토큰을 두지 않는다)`);
  }
  let onInCi = 0;
  for (const u of observationUnits(charts, deployed)) {
    const key = (d: Doc): [string, string, string] => [groupKind(d), ["Namespace", "ClusterRole", "ClusterRoleBinding"].includes(d.obj.kind) ? "" : (nsOf(d) ?? ""), String(d.obj.metadata?.name)];
    const listed = (d: Doc) => OBSERVATION_DOCS.some((want) => same(want, key(d)));
    const mine = u.docs.filter((d) => listed(d) || nsOf(d) === OBSERVATION.ns);
    if (u.cluster !== undefined && (clusterValue(u.cluster) === true) !== mine.length > 0) {
      push(u.where, `관측 중계 문서(${mine.length}개)가 클러스터 값 cluster.olive.observationRelay(${show(clusterValue(u.cluster))})와 맞지 않는다. root는 그 값이 true일 때만 켠다`);
    }
    if (mine.length === 0) continue;
    if (u.cluster === undefined) onInCi++;
    for (const d of mine) if (!listed(d)) push(id(d), `${OBSERVATION.ns}에는 관측 중계 문서만 둔다(${groupKind(d)} ${d.obj.metadata?.name}는 밖이다)`);
    const one = ([gk, ns, name]: [string, string, string]) => {
      const got = mine.filter((d) => same(key(d), [gk, ns, name]));
      if (got.length !== 1) push(u.where, `관측 중계의 ${gk} ${ns ? `${ns}/` : ""}${name}이 ${got.length}개다(하나여야 한다)`);
      return got[0];
    };
    const [ns, sa, dep, svc, deny, np, , , vmSvc, vmNp] = OBSERVATION_DOCS.map(one);
    const spec = (d: Doc | undefined, want: unknown, what: string) => {
      if (d && !same(d.obj.spec, want)) push(id(d), `${what}(지금 ${show(d.obj.spec)})`);
    };
    if (ns && ns.obj.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "restricted") push(id(ns), "pod-security.kubernetes.io/enforce: restricted가 없다");
    if (sa && sa.obj.automountServiceAccountToken !== false) push(id(sa), "SA의 automountServiceAccountToken이 false가 아니다");
    spec(deny, DENY_ALL_SPEC, "default-deny가 ns 전체의 Ingress·Egress 거부가 아니다");
    if (np) {
      const { podSelector, policyTypes, ingress, egress, ...rest } = np.obj.spec ?? {};
      if (!same(podSelector, { matchLabels: OBSERVATION_LABELS }) || !same(policyTypes, ["Ingress", "Egress"]) || Object.keys(rest).length > 0) push(id(np), `정책이 중계 파드의 Ingress·Egress를 모두 막지 않는다(podSelector ${show(podSelector)}, policyTypes ${show(policyTypes)})`);
      if (!same(ingress, [{ from: [peer(OBSERVATION_CLIENT.ns, OBSERVATION_CLIENT.labels)], ports: tcp(OBSERVATION_PORT) }])) push(id(np), `ingress가 진단 실행기 파드(${OBSERVATION_CLIENT.ns}/${OBSERVATION_CLIENT.deployment})의 ${OBSERVATION_PORT} 하나가 아니다(지금 ${show(ingress)}). 중계는 부르는 쪽을 확인하지 않는다`);
      const wantEgress = [{ to: (Array.isArray(u.cidrs) ? u.cidrs : []).map((cidr) => ({ ipBlock: { cidr } })), ports: tcp(6443) }, { to: [peer(VMAUTH_NS, VMAUTH_LABELS)], ports: tcp(VMAUTH_PORT) }];
      if (!same(egress, wantEgress)) push(id(np), `egress가 API 서버(${show(u.cidrs)} 6443)와 vmauth(${VMAUTH_PORT}) 둘이 아니다(지금 ${show(egress)})`);
    }
    spec(svc, { type: "ClusterIP", clusterIP: OBSERVATION_IP, selector: OBSERVATION_LABELS, ports: [{ name: "http", port: OBSERVATION_PORT, targetPort: "http", protocol: "TCP" }] }, `중계 Service가 ${OBSERVATION_IP}:${OBSERVATION_PORT}이 아니다`);
    spec(vmSvc, { type: "ClusterIP", clusterIP: OBSERVATION_VMAUTH_IP, selector: VMAUTH_LABELS, ports: [{ name: "http", port: VMAUTH_PORT, targetPort: VMAUTH_PORT, protocol: "TCP" }] }, `vmauth 고정 주소 Service가 ${OBSERVATION_VMAUTH_IP}:${VMAUTH_PORT}이 아니다`);
    spec(vmNp, { podSelector: { matchLabels: VMAUTH_LABELS }, policyTypes: ["Ingress"], ingress: [{ from: [peer(OBSERVATION.ns, OBSERVATION_LABELS)], ports: tcp(VMAUTH_PORT) }] }, `vmauth 쪽 허용이 관측 중계 파드에서 ${VMAUTH_PORT} 하나가 아니다`);
    if (dep) {
      const where = id(dep);
      const s = dep.obj.spec ?? {};
      if (s.replicas !== 1 || s.strategy?.type !== "Recreate") push(where, `replicas 1과 Recreate가 아니다(지금 ${show(s.replicas)}, ${show(s.strategy)}). 다음 쪽 커서가 프로세스 메모리에 있다`);
      if (!same(s.selector, { matchLabels: OBSERVATION_LABELS }) || !same(s.template?.metadata?.labels, OBSERVATION_LABELS)) push(where, `파드 라벨이 정책과 Service가 고르는 ${show(OBSERVATION_LABELS)}가 아니다`);
      const { containers, ...pod } = s.template?.spec ?? {};
      for (const k of new Set([...Object.keys(OBSERVATION_POD), ...Object.keys(pod)])) if (!same(pod[k], OBSERVATION_POD[k])) push(where, `파드 spec의 ${k}가 표와 다르다(지금 ${show(pod[k])}, 기대 ${show(OBSERVATION_POD[k])})`);
      if (containers?.length !== 1) push(where, `컨테이너가 relay 하나가 아니다(${containers?.length ?? 0}개)`);
      const { image, resources: _, ...c } = containers?.[0] ?? {};
      const supImage = podSpec(u.docs.find((d) => d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor")?.obj ?? {})?.containers?.find((x: any) => x?.name === SUPERVISOR_CONTAINER)?.image;
      if (!OLIVE_IMAGE.test(String(image)) || image !== supImage) push(where, `이미지 ${show(image)}가 감독과 같은 olive digest 이미지가 아니다(감독 ${show(supImage)})`);
      for (const k of new Set([...Object.keys(OBSERVATION_CONTAINER), ...Object.keys(c)])) if (!same(c[k], OBSERVATION_CONTAINER[k])) push(where, `relay 컨테이너의 ${k}가 표와 다르다(지금 ${show(c[k])}, 기대 ${show(OBSERVATION_CONTAINER[k])})`);
    }
    // 정책이 고르는 라벨이 실제 파드와 맞는지. 어긋나면 정책은 그럴듯한데 길이 조용히 막힌다. 진단 실행기는 켠 맥락에서만, vmauth는 스택을 함께 렌더하는 클러스터에서만 본다.
    const podsOf = (n: string, name: string) => u.docs.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === n && d.obj.metadata?.name === name).map((d) => d.obj.spec?.template);
    for (const t of podsOf(OBSERVATION_CLIENT.ns, OBSERVATION_CLIENT.deployment)) if (!selects({ matchLabels: OBSERVATION_CLIENT.labels }, t?.metadata?.labels ?? {})) push(u.where, `중계 ingress가 고르는 라벨이 진단 실행기 파드와 맞지 않는다(${show(t?.metadata?.labels)})`);
    if (u.cluster !== undefined) {
      const vm = podsOf(VMAUTH_NS, "vmauth");
      const ok = vm.length === 1 && selects({ matchLabels: VMAUTH_LABELS }, vm[0]?.metadata?.labels ?? {}) && (vm[0]?.spec?.containers ?? []).some((x: any) => (x?.ports ?? []).some((p: any) => p?.containerPort === VMAUTH_PORT));
      if (!ok) push(u.where, `${VMAUTH_NS}의 vmauth 파드가 하나이고 라벨 ${show(VMAUTH_LABELS)}와 포트 ${VMAUTH_PORT}를 갖지 않는다(${vm.length}개). 중계의 로그·지표 길이 끊긴다`);
    }
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "관측 중계를 켠 차트 ci 렌더가 없다. 중계 문서를 확인할 수 없다");
  return out;
}

// checkObservationRelay가 계약을 깬 렌더를 거절하는지. 켠 ci 렌더의 문서를 하나씩 바꿔 본다. 역할과 바인딩의 음성은 tools/ci/fixtures/policy/readonly-rbac--observation-*.yaml이다.
function observationRelayTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const run = (i: OliveInput, chartValues?: unknown, cv?: (c: string) => unknown) => checkObservationRelay(targetList(i.targets), i.charts, i.deployed, chartValues, cv);
  const clean = run(base);
  if (clean.length > 0) bad.push(`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`);
  const pick = (i: OliveInput, kind: string, ns: string, name: string) => {
    const d = i.charts[OLIVE_CHART].find((x) => x.origin === CI_ENABLED && x.obj.kind === kind && nsOf(x) === ns && x.obj.metadata?.name === name);
    if (!d) throw new Error(`${CI_ENABLED}에 ${kind} ${ns}/${name}이 없다`);
    return d.obj;
  };
  const pod = (i: OliveInput) => pick(i, "Deployment", "olive-observation", "observation-relay").spec.template.spec;
  const policy = (i: OliveInput) => pick(i, "NetworkPolicy", "olive-observation", "observation-relay").spec;
  const add = (i: OliveInput, obj: any) => i.charts[OLIVE_CHART].push({ origin: CI_ENABLED, obj });
  const cases: [string, (i: OliveInput) => void, string][] = [
    ["ns를 대상 목록에 넣음", (i) => {
      i.targets.targets.push({ id: "observation", kind: "executor", namespace: "olive-observation", deployment: "observation-relay", declaredBy: OLIVE_CHART, stop: true, start: false, roles: ["diagnosis"], role: "diagnosis" });
    }, "이 ns는 대상 목록 밖이다"],
    ["ingress를 읽기 실행기에도", (i) => {
      policy(i).ingress[0].from.push(peer("olive-reader", { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "executor" }));
    }, "ingress가 진단 실행기 파드"],
    ["ingress를 진단 ns 전체에", (i) => {
      delete policy(i).ingress[0].from[0].podSelector;
    }, "ingress가 진단 실행기 파드"],
    ["ingress의 ns 조건을 뺌", (i) => {
      delete policy(i).ingress[0].from[0].namespaceSelector;
    }, "ingress가 진단 실행기 파드"],
    ["egress에 kubelet 포트", (i) => {
      policy(i).egress[0].ports.push({ protocol: "TCP", port: 10250 });
    }, "egress가 API 서버"],
    ["egress에 DNS", (i) => {
      policy(i).egress.push({ to: [peer("kube-system", { "k8s-app": "kube-dns" })], ports: [{ protocol: "UDP", port: 53 }] });
    }, "egress가 API 서버"],
    ["egress에 다른 노드 주소", (i) => {
      policy(i).egress[0].to.push({ ipBlock: { cidr: "192.0.2.11/32" } });
    }, "egress가 API 서버"],
    ["egress를 vmsingle에도", (i) => {
      policy(i).egress[1].to.push(peer("observability", { "app.kubernetes.io/name": "vmsingle" }));
    }, "egress가 API 서버"],
    ["정책이 Egress를 막지 않음", (i) => {
      policy(i).policyTypes = ["Ingress"];
    }, "정책이 중계 파드의 Ingress·Egress를 모두 막지 않는다"],
    ["허용 정책을 하나 더함", (i) => {
      add(i, { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "extra", namespace: "olive-observation" }, spec: { podSelector: {}, policyTypes: ["Ingress"], ingress: [{}] } });
    }, "관측 중계 문서만 둔다"],
    ["RoleBinding을 더함", (i) => {
      add(i, { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: { name: "x", namespace: "olive-observation" }, roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" }, subjects: [] });
    }, "관측 중계 문서만 둔다"],
    ["기본 거부에서 Egress를 뺌", (i) => {
      pick(i, "NetworkPolicy", "olive-observation", "default-deny").spec.policyTypes = ["Ingress"];
    }, "default-deny가 ns 전체의"],
    ["ns의 restricted를 뺌", (i) => {
      const ns = i.charts[OLIVE_CHART].find((x) => x.origin === CI_ENABLED && x.obj.kind === "Namespace" && x.obj.metadata?.name === "olive-observation")!;
      ns.obj.metadata.labels["pod-security.kubernetes.io/enforce"] = "baseline";
    }, "enforce: restricted가 없다"],
    ["SA 토큰 자동 마운트", (i) => {
      delete pick(i, "ServiceAccount", "olive-observation", "observation-relay").automountServiceAccountToken;
    }, "SA의 automountServiceAccountToken이"],
    ["파드 토큰 자동 마운트", (i) => {
      pod(i).automountServiceAccountToken = true;
    }, "파드 spec의 automountServiceAccountToken가"],
    ["토큰 수명을 하루로", (i) => {
      pod(i).volumes[0].projected.sources[0].serviceAccountToken.expirationSeconds = 86400;
    }, "파드 spec의 volumes가"],
    ["hostNetwork", (i) => {
      pod(i).hostNetwork = true;
    }, "파드 spec의 hostNetwork가"],
    ["프록시 환경", (i) => {
      pod(i).containers[0].env.push({ name: "HTTPS_PROXY", value: "http://10.43.0.31:8080" });
    }, "relay 컨테이너의 env가"],
    ["로그·지표 주소 빠짐", (i) => {
      pod(i).containers[0].env = pod(i).containers[0].env.filter((e: any) => e.name !== "OLIVE_OBSERVATION_LOGS_METRICS_URL");
    }, "relay 컨테이너의 env가"],
    ["로그·지표 주소가 vmsingle", (i) => {
      pod(i).containers[0].env.find((e: any) => e.name === "OLIVE_OBSERVATION_LOGS_METRICS_URL").value = "http://10.43.0.34:8428";
    }, "relay 컨테이너의 env가"],
    ["자유 글 설정이 대조표와 다름", (i) => {
      const e = pod(i).containers[0].env.find((x: any) => x.name === "OLIVE_OBSERVATION_FREE_TEXT");
      e.value = e.value === "on" ? "off" : "on";
    }, "relay 컨테이너의 env가"],
    ["envFrom", (i) => {
      pod(i).containers[0].envFrom = [{ configMapRef: { name: "proxy" } }];
    }, "relay 컨테이너의 envFrom가"],
    ["쓰기 가능한 루트", (i) => {
      pod(i).containers[0].securityContext.readOnlyRootFilesystem = false;
    }, "relay 컨테이너의 securityContext가"],
    ["다른 이미지", (i) => {
      pod(i).containers[0].image = `ghcr.io/ukyi-app/olive@sha256:${"5".repeat(64)}`;
    }, "감독과 같은 olive digest 이미지가 아니다"],
    ["컨테이너를 하나 더함", (i) => {
      pod(i).containers.push({ name: "side", image: "example.invalid/x" });
    }, "컨테이너가 relay 하나가 아니다"],
    ["replicas 2", (i) => {
      pick(i, "Deployment", "olive-observation", "observation-relay").spec.replicas = 2;
    }, "replicas 1과 Recreate가 아니다"],
    ["파드 라벨 바꿈", (i) => {
      pick(i, "Deployment", "olive-observation", "observation-relay").spec.template.metadata.labels["app.kubernetes.io/component"] = "relay";
    }, "파드 라벨이 정책과 Service가 고르는"],
    ["중계 주소 바꿈", (i) => {
      pick(i, "Service", "olive-observation", "observation-relay").spec.clusterIP = "10.43.0.40";
    }, "중계 Service가 10.43.0.33:8080이 아니다"],
    ["vmauth 고정 주소를 vmsingle로", (i) => {
      pick(i, "Service", "observability", "olive-observation-vmauth").spec.selector = { "app.kubernetes.io/name": "vmsingle" };
    }, "vmauth 고정 주소 Service가"],
    ["vmauth 허용을 모든 파드에", (i) => {
      pick(i, "NetworkPolicy", "observability", "olive-observation-vmauth").spec.ingress[0].from = [{ namespaceSelector: {} }];
    }, "vmauth 쪽 허용이"],
    ["ClusterRoleBinding이 없음", (i) => {
      i.charts[OLIVE_CHART] = i.charts[OLIVE_CHART].filter((d) => !(d.origin === CI_ENABLED && d.obj.kind === "ClusterRoleBinding" && d.obj.metadata?.name === "olive-observation-relay"));
    }, "ClusterRoleBinding olive-observation-relay이 0개다"],
    ["진단 실행기 파드의 라벨이 바뀜", (i) => {
      pick(i, "Deployment", "olive-diagnosis", "executor").spec.template.metadata.labels["app.kubernetes.io/component"] = "worker";
    }, "라벨이 진단 실행기 파드와 맞지 않는다"],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(base);
    mutate(i);
    const got = run(i);
    // 기대한 문구 밖의 위반이 섞이면 그 단언이 사라져도 초록으로 남는다.
    if (got.length === 0 || !got.every((v) => v.message.includes(match))) bad.push(`${name}: "${match}" 위반만 나야 한다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  if (!run(base, { observationRelay: { enabled: true } }).some((v) => v.message.includes("observationRelay.enabled 기본값은 false"))) bad.push("차트 기본값 true를 거절하지 않았다");
  const off = structuredClone(base);
  const relayDoc = (d: Doc) => nsOf(d) === "olive-observation" || String(d.obj.metadata?.name).startsWith("olive-observation");
  off.charts[OLIVE_CHART] = off.charts[OLIVE_CHART].filter((d) => !relayDoc(d));
  if (!run(off).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("관측 중계를 켠 ci 렌더가 없는데 빈 통과로 두었다");
  // root 배선: 클러스터 값만 켜면 그 클러스터의 API 서버 주소로 중계 문서가 나오고 이 검사와 readonly-rbac을 지난다. 다른 클러스터에는 나오지 않는다.
  // 올리브가 꺼진 클러스터에서 켜면 root 렌더(templates/cluster-check.yaml)가 멈춘다.
  for (const c of clusterNames()) {
    const cv = readValues(`platform/root/values-${c}.yaml`);
    const label = `${c}에서 관측 중계를 켠 root 렌더`;
    const res = renderAll({ ...authorOffReal(), clusterOverlay: { [c]: { cluster: { olive: { observationRelay: true } } } }, fill: renderFill() });
    if (getPath(cv, "cluster.olive.enabled") !== true) {
      if (!res.violations.some((v) => v.message.includes("cluster.olive.observationRelay는 cluster.olive.enabled가 true일 때만 켠다"))) bad.push(`${c}(올리브 꺼짐)에서 관측 중계를 켠 root 렌더가 멈추지 않았다: ${res.violations.map(fmt).join("; ") || "통과"}`);
      continue;
    }
    if (res.violations.length > 0) {
      bad.push(`${label}가 실패했다: ${res.violations.map(fmt).join("; ")}`);
      continue;
    }
    const valueOn = (x: string) => (x === c ? true : observationClusterValue(x));
    const got = [...checkObservationRelay(targetList(base.targets), base.charts, { [REAL]: res.docs }, undefined, valueOn), ...checkReadonlyRbac(res.docs)];
    if (got.length > 0) bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
    if (!checkObservationRelay(targetList(base.targets), base.charts, { [REAL]: res.docs }, undefined, () => false).some((v) => v.message.includes("클러스터 값 cluster.olive.observationRelay"))) bad.push(`${label}를 값 false로 읽었는데 남은 중계 문서를 거절하지 않았다`);
    const noVmauth = res.docs.filter((d) => !(d.obj?.kind === "Deployment" && nsOf(d) === "observability" && d.obj.metadata?.name === "vmauth"));
    if (!checkObservationRelay(targetList(base.targets), base.charts, { [REAL]: noVmauth }, undefined, valueOn).some((v) => v.message.includes("로그·지표 길이 끊긴다"))) bad.push(`${label}에서 vmauth가 없는 것을 거절하지 않았다`);
  }
  return bad;
}

// 진단 역할의 실제 모양(값 diagnosis, templates/diagnosis-egress.yaml·executor-deployments.yaml·networkpolicy-executors.yaml). 모델이 도는 파드라
// 닿는 곳과 받는 것을 차트에서 읽지 않고 여기 글자로 적는다: 차트만 넓힌 PR이 여기서 걸린다. 맥락은 checkSessionEgress와 같다.
//   - 꺼짐: 차트 기본값이 false다. 값이 켜지지 않은 맥락에는 ns olive-diagnosis-egress의 문서가 없다. 실제 값 렌더의 켜짐은 클러스터 값
//     cluster.olive.diagnosis와 같다. 켠 ci 렌더가 하나도 없으면 실패한다(볼 문서가 없다).
//   - 바깥 이름: 터널 문은 DIAGNOSIS_EGRESS_HOSTS, 배포본 문은 DIAGNOSIS_RELEASE_HOST의 고정 파일 하나다(egressProxyDocs, releaseDoor).
//     터널 문에 배포처 이름을 더하면 같은 파드의 역할 컨테이너가 배포처의 모든 경로에 닿는다.
//   - 파드가 나가는 곳: 진단 ns의 정책을 모두 합친 egress가 감독, 출구 프록시의 두 문, 관측 중계뿐이고 ingress는 없다. 끈 렌더에는 감독뿐이다.
//     다른 출처의 정책도 센다.
//   - 감독의 진단 설정: env 일곱이 감독이 받는 꼴과 짝이고 진단 프로그램의 고정값과 같다(diagnosisEnvProblems). 같은 렌더에 관측 중계가 있다.
//   - 역할 프로필: 표와 칸까지 같다. 관측 주소는 checkObservationRelay가 중계의 OLIVE_OBSERVATION_AUTHORITY와 견주는 상수에서 만든다.
//   - fetch init: digest로 고정한 이미지, 판이 고정된 glibc(linux-x64) 배포본의 주소, sha256과 크기. sha256이 본체의 배포본(musl)과 같으면 안 된다.
//     셸 본문이 틀린 파일을 남기지 않는지는 fetchScriptTests가 실행해 본다.
// 역할 이미지, 컨테이너마다의 uid·gid·보안 칸·마운트·env, Secret·hostPath 볼륨은 olive-executor-split(DIAGNOSIS_CONTAINERS·DIAGNOSIS_VOLUMES)이,
// 서비스 계정 토큰은 olive-isolation이 본다.
const DIAGNOSIS_RULE = "olive-diagnosis";
const DIAGNOSIS_EGRESS_HOSTS = ["api.anthropic.com"];
const DIAGNOSIS_RELEASE_HOST = "downloads.claude.ai";
const DIAGNOSIS_EGRESS_IP = "10.43.0.35";
const DIAGNOSIS_PROXY_PORT = 3128;
const DIAGNOSIS_RELEASE_PORT = 3129;
const DIAGNOSIS_EGRESS_LABELS = { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "diagnosis-egress" };
const DIAGNOSIS_PROFILE = {
  role: "diagnosis",
  program: "/opt/olive/olive-diagnosis",
  argv: [`${DIAGNOSIS_CLAUDE.dir}/claude`, "/opt/olive/olive-diagnosis-mcp"],
  cwd: "/tmp/work",
  env: { OLIVE_OBSERVATION_URL: `http://${OBSERVATION_IP}:${OBSERVATION_PORT}`, HTTPS_PROXY: `http://${DIAGNOSIS_EGRESS_IP}:${DIAGNOSIS_PROXY_PORT}` },
  credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  stdin: "brief",
};
// 진단 프로그램이 자기 안에 고정한 한도(ukyi-app/olive src/diagnosis/limits.ts LIMITS). 감독은 이 값을 프로그램에 보낼 칸이 없어, 차트만 바꾸면
// 관리자에게 알리는 시간과 장부의 예산이 실제와 달라진다. 다른 값을 고정한 진단 이미지로 올리는 PR이 이 표도 고친다.
const DIAGNOSIS_PROGRAM_ENV = { OLIVE_DIAGNOSIS_PROGRAM_LIMIT_MS: "300000", OLIVE_DIAGNOSIS_RUN_TOKENS: "200000", OLIVE_DIAGNOSIS_OUTPUT_TOKENS: "12000", OLIVE_DIAGNOSIS_QUERY_LIMIT: "60" };
const DIAGNOSIS_DEADLINE_MARGIN_MS = 60_000;
// 대리의 seccomp 필터가 막은 호출을 쓰지 않는다고 잰 Claude Code의 판. 새 판이 그 호출을 쓰면 진단이 거절을 받는데, 실제 판은 이 저장소가 정해
// olive의 CI가 보지 못한다. 다시 잰 뒤에만 고친다.
const DIAGNOSIS_SEAL_MEASURED = "2.1.358";
// 진단을 켠 감독 env를 olive 감독처럼 읽는다(src/supervisor/runtime/diagnosis-assign.ts diagnosisFromEnv, src/main/supervisor.ts). 어긋나면 감독이 91로
// 끝나 대화까지 멈춘다. 다른 규칙이 이미 보는 것은 여기서 내지 않는다: 이름이 빠지거나 거듭된 것과 값 파일과의 차이(olive-supervisor-env), 감독과 실행기의
// 정책 판(olive-executor-split), 역할마다 다른 revision(olive-role-profile), 값과 다른 시험 작업 env(olive-test-values. 값으로 함께 켜면 차트가 멈춘다).
function diagnosisEnvProblems(ctr: any): string[] {
  const out: string[] = [];
  const env = (name: string) => plainOne(envOf(ctr, name));
  const count = (name: string): number | undefined => {
    const v = env(name);
    if (v === undefined) return undefined;
    if (/^[1-9][0-9]{0,8}$/.test(v)) return Number(v);
    out.push(`${name}(${show(v)})가 1~9자리 양의 정수가 아니다`);
  };
  const [limit, deadline, run, output, , request] = Object.keys(DIAGNOSIS_ENV_VALUES).filter((n) => n !== "OLIVE_DIAGNOSIS_BRIEF_PROFILE").map(count);
  if (limit !== undefined && deadline !== undefined && deadline < limit + DIAGNOSIS_DEADLINE_MARGIN_MS) out.push(`배정 기한(${deadline})이 프로그램 상한(${limit}) + ${DIAGNOSIS_DEADLINE_MARGIN_MS}보다 짧다`);
  if (output !== undefined && run !== undefined && output > run) out.push(`출력 토큰(${output})이 실행 토큰(${run})보다 크다`);
  if (request !== undefined && run !== undefined && request < run) out.push(`요청 토큰(${request})이 실행 토큰(${run})보다 작다`);
  for (const [name, want] of Object.entries(DIAGNOSIS_PROGRAM_ENV)) {
    const v = env(name);
    if (v !== undefined && v !== want) out.push(`${name}(${show(v)})가 진단 프로그램의 고정값 ${want}와 다르다`);
  }
  const brief = env("OLIVE_DIAGNOSIS_BRIEF_PROFILE");
  const revisions = profileRevisionsOf(env("OLIVE_PROFILE_REVISIONS") ?? "");
  if (brief !== undefined && isMapValue(revisions) && (revisions as Record<string, string>).diagnosis !== brief) out.push(`OLIVE_DIAGNOSIS_BRIEF_PROFILE(${show(brief)})이 OLIVE_PROFILE_REVISIONS(${show(revisions)})의 diagnosis와 같지 않다`);
  let rows: unknown;
  try {
    rows = JSON.parse(env("OLIVE_TARGETS") ?? "null");
  } catch {
    rows = undefined;
  }
  if (!Array.isArray(rows) || !rows.some((r: any) => r?.target === "diagnosis" && Array.isArray(r.roles) && r.roles.includes("diagnosis"))) out.push(`OLIVE_TARGETS(${show(rows)})에 진단 역할을 맡는 대상 diagnosis가 없다`);
  return out;
}
const diagnosisReleasePath = (version: unknown) => `/claude-code-releases/${String(version)}/linux-x64/claude`;
const diagnosisClusterValue = (c: string) => getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.diagnosis");

export function checkDiagnosis(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValue: (c: string) => unknown = diagnosisClusterValue,
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: DIAGNOSIS_RULE, where, message });
  const def = getPath(chartValues, "diagnosis.enabled");
  if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `diagnosis.enabled 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 진단 역할을 켠다`);
  const t = targets.find((x) => x.declaredBy === OLIVE_CHART && x.kind === EXECUTOR_KIND && x.role === "diagnosis");
  const sup = targets.find((x) => x.declaredBy === OLIVE_CHART && x.kind === "supervisor");
  if (!t || !sup) return out;
  let onInCi = 0;
  for (const u of sessionEgressUnits(charts, deployed)) {
    const get = u.cluster === undefined ? renderValues(u.where, deployed)?.get : clusterValues(u.cluster, deployed, u.variant ?? "");
    // 올리브 문서는 있는데 소유 Application이 없어 값을 읽지 못한 렌더는 olive-owner·olive-ignore-differences가 낸다. 값 없이 보면 켠 문서가 모두 틀려 보인다.
    if (get === undefined && u.olive.length > 0) continue;
    const on = get?.("diagnosis.enabled") === true;
    const version = get?.("diagnosis.fetch.claude.version");
    const px: EgressProxy = {
      ns: DIAGNOSIS_EGRESS_NS,
      name: DIAGNOSIS_EGRESS_NAME,
      hosts: DIAGNOSIS_EGRESS_HOSTS,
      why: "역할 컨테이너가 이 문으로 나간다. 더 여는 것은 관리자 결정이다",
      client: { what: "진단 실행기", namespace: t.namespace, kind: t.kind },
      release: { host: DIAGNOSIS_RELEASE_HOST, path: diagnosisReleasePath(version) },
    };
    const mine = egressProxyDocs(px, u, push);
    if (u.cluster !== undefined && (clusterValue(u.cluster) === true) !== on) {
      push(u.where, `olive Application이 받은 diagnosis.enabled(${show(get?.("diagnosis.enabled"))})가 클러스터 값 cluster.olive.diagnosis(${show(clusterValue(u.cluster))})와 맞지 않는다. root는 그 값이 true일 때만 넘긴다`);
    }
    if (on !== mine.length > 0) push(u.where, `진단 출구 프록시 문서(${mine.length}개)가 이 렌더의 diagnosis.enabled(${show(on)})와 맞지 않는다`);
    // 파드가 나가는 곳. 끈 렌더에는 감독만 남는다(스위치 밖에 남은 길이 여기서 걸린다). 진단 실행기까지 끈 렌더에는 볼 정책이 없다.
    const nps = u.others.filter((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === t.namespace);
    if (on || nps.length > 0) {
      if (nps.filter((d) => same(d.obj.spec, DENY_ALL_SPEC)).length !== 1) push(u.where, `진단 ns ${t.namespace}에 전체 거부 정책이 하나가 아니다`);
      const ingress = nps.flatMap((d) => d.obj.spec?.ingress ?? []);
      if (ingress.length > 0) push(u.where, `진단 ns ${t.namespace}에 ingress 허용이 있다(${show(ingress)}). 실행기 파드는 듣지 않는다`);
      const egress = nps.flatMap((d) => d.obj.spec?.egress ?? []);
      const wantEgress = [
        { to: [peer(sup.namespace, { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": sup.kind })], ports: tcp(SUPERVISOR_PORT) },
        ...(on
          ? [
              { to: [peer(DIAGNOSIS_EGRESS_NS, DIAGNOSIS_EGRESS_LABELS)], ports: [...tcp(DIAGNOSIS_PROXY_PORT), ...tcp(DIAGNOSIS_RELEASE_PORT)] },
              { to: [peer(OBSERVATION.ns, OBSERVATION_LABELS)], ports: tcp(OBSERVATION_PORT) },
            ]
          : []),
      ];
      const sorted = (l: unknown[]) => l.map((x) => JSON.stringify(sortKeys(x))).sort();
      if (!same(sorted(egress), sorted(wantEgress))) push(u.where, `진단 ns ${t.namespace}의 egress가 ${on ? "감독, 출구 프록시의 두 문, 관측 중계" : "감독 하나"}가 아니다(지금 ${show(egress)})`);
    }
    if (!on) continue;
    if (u.cluster === undefined) onInCi++;
    const supDep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    const supCtr = (podSpec(supDep?.obj ?? {})?.containers ?? []).find((c: any) => c?.name === SUPERVISOR_CONTAINER);
    if (supDep && supCtr) for (const p of diagnosisEnvProblems(supCtr)) push(`${id(supDep)} container ${SUPERVISOR_CONTAINER}`, `감독의 진단 설정: ${p}`);
    // 중계의 env와 주소는 olive-observation-relay가 표와 견준다. 중계가 통째로 없으면 그 규칙은 끈 렌더로 본다.
    if (!u.others.some((d) => d.obj.kind === "Deployment" && nsOf(d) === OBSERVATION.ns && d.obj.metadata?.name === OBSERVATION.sa)) push(u.where, "진단을 켠 렌더에 관측 중계가 없다. 진단이 클러스터를 보지 못한다");
    const svc = mine.find((d) => d.obj.kind === "Service");
    const ports = [{ name: "proxy", port: DIAGNOSIS_PROXY_PORT, targetPort: "proxy", protocol: "TCP" }, { name: "release", port: DIAGNOSIS_RELEASE_PORT, targetPort: "release", protocol: "TCP" }];
    if (svc && !same(svc.obj.spec, { type: "ClusterIP", clusterIP: DIAGNOSIS_EGRESS_IP, selector: DIAGNOSIS_EGRESS_LABELS, ports })) push(id(svc), `출구 Service가 ${DIAGNOSIS_EGRESS_IP}의 두 문(${DIAGNOSIS_PROXY_PORT}·${DIAGNOSIS_RELEASE_PORT})이 아니다(지금 ${show(svc.obj.spec)})`);

    // 프로필과 fetch init. 문서가 없거나 거듭되면 olive-role-profile·olive-executor-split이 낸다.
    const cm = u.olive.find((d) => d.obj.kind === "ConfigMap" && nsOf(d) === t.namespace && d.obj.metadata?.name === PROFILE_CONFIGMAP);
    if (cm) {
      let profile: any;
      try {
        profile = JSON.parse(cm.obj.data?.[PROFILE_KEY]);
      } catch {
        continue;
      }
      const want: Record<string, unknown> = { ...DIAGNOSIS_PROFILE, revision: get?.("diagnosis.profileRevision") };
      for (const k of keysOf(profile, want)) if (!same(profile?.[k], want[k])) push(id(cm), `진단 프로필의 ${k}(${show(profile?.[k])})가 표의 ${show(want[k])}가 아니다`);
    }
    const dep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
    const fetch = (podSpec(dep?.obj ?? {})?.initContainers ?? []).find((c: any) => c?.name === DIAGNOSIS_FETCH);
    if (!dep || !fetch) continue;
    const where = `${id(dep)} container ${DIAGNOSIS_FETCH}`;
    if (!isString(fetch.image) || !DIGEST_IMAGE.test(fetch.image)) push(where, `이미지(${show(fetch.image)})가 digest로 고정되지 않았다`);
    const v = (n: string) => plainOne(envOf(fetch, n)) ?? "";
    const names = (fetch.env ?? []).map((e: any) => e?.name).sort();
    if (!same(names, ["CLAUDE_SHA256", "CLAUDE_SIZE", "CLAUDE_URL", "CLAUDE_VERSION", "HOME"])) push(where, `env 이름(${names.join("·")})이 HOME과 CLAUDE_VERSION·URL·SHA256·SIZE뿐이 아니다`);
    if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(v("CLAUDE_VERSION"))) push(where, `CLAUDE_VERSION(${show(v("CLAUDE_VERSION"))})이 x.y.z로 고정되지 않았다`);
    else if (v("CLAUDE_VERSION") !== DIAGNOSIS_SEAL_MEASURED) push(where, `CLAUDE_VERSION(${show(v("CLAUDE_VERSION"))})이 대리의 필터를 잰 판 ${DIAGNOSIS_SEAL_MEASURED}이 아니다. ukyi-app/olive README "판을 올리면 필터를 다시 잰다"를 먼저 하고 tools/ci/olive.ts DIAGNOSIS_SEAL_MEASURED를 고친다`);
    const url = `http://${DIAGNOSIS_EGRESS_IP}:${DIAGNOSIS_RELEASE_PORT}${diagnosisReleasePath(v("CLAUDE_VERSION"))}`;
    if (v("CLAUDE_URL") !== url) push(where, `CLAUDE_URL(${show(v("CLAUDE_URL"))})이 배포본 문의 glibc 배포본 ${url}이 아니다(musl 배포본은 진단 이미지에서 돌지 않는다)`);
    if (!/^[0-9a-f]{64}$/.test(v("CLAUDE_SHA256"))) push(where, `CLAUDE_SHA256(${show(v("CLAUDE_SHA256"))})이 64자 소문자 hex가 아니다`);
    else if (v("CLAUDE_SHA256") === get?.("session.fetch.claude.sha256")) push(where, "CLAUDE_SHA256이 본체가 받는 musl 배포본의 값(session.fetch.claude.sha256)과 같다. 공식 manifest의 linux-x64 값을 쓴다");
    if (!/^[1-9][0-9]*$/.test(v("CLAUDE_SIZE"))) push(where, `CLAUDE_SIZE(${show(v("CLAUDE_SIZE"))})가 양의 정수가 아니다`);
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "진단 역할을 켠 차트 ci 렌더가 없다. 진단 문서를 확인할 수 없다");
  return out;
}

// 켠 ci 렌더의 fetch 셸 본문을 가짜 curl로 돌린다. 배포본 문까지는 평문이라 이 대조가 바뀐 파일을 거르는 유일한 자리다.
function fetchScriptTests(script: string): string[] {
  const bad: string[] = [];
  const good = "claude-bytes";
  const sha = createHash("sha256").update(good).digest("hex");
  const cases: [string, string, boolean][] = [["맞는 파일", good, true], ["크기가 같고 내용이 다른 파일", "claude-bytez", false], ["크기가 다른 파일", good.slice(1), false]];
  for (const [name, body, ok] of cases) {
    const dir = tempDir("olive-diagnosis-fetch");
    writeFileSync(join(dir, "body"), body);
    writeFileSync(join(dir, "curl"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && cp "${dir}/body" "$2"; shift; done\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["/bin/sh", "-euc", script.replaceAll("/cl/", `${dir}/`), "olive-fetch"], {
      env: { PATH: `${dir}:/usr/bin:/bin`, CLAUDE_VERSION: "1.2.3", CLAUDE_URL: "http://127.0.0.1/x", CLAUDE_SIZE: String(good.length), CLAUDE_SHA256: sha },
      stdout: "pipe",
      stderr: "pipe",
    });
    const left = ["claude", "claude.part"].filter((f) => existsSync(join(dir, f)));
    if (r.success !== ok || !same(left, ok ? ["claude"] : [])) bad.push(`fetch 본문에 ${name}: 끝 코드 ${r.exitCode}, 남은 파일 ${left.join("·") || "없음"}(기대 ${ok ? "0과 claude" : "실패와 남은 파일 없음"}): ${r.stderr.toString().trim()}`);
  }
  return bad;
}

// 모델 중계(templates/model-relays.yaml) 하나. 중계 ns에는 아래 want의 문서만 둔다: 중계는 부르는 쪽을 확인하지 않아 수신 정책이 자격을 쓸 수 있는 파드를
// 정하고, ExternalSecret은 구독 토큰 하나만 옮긴다. 만든 모델이 제 변경을 리뷰하지 않도록 중계마다 모델이 하나뿐인지도 이 표(model)로 본다.
// accountElse는 그 중계의 계정 값이 비었을 때 쓰는 값의 자리다.
type ModelRelay = { id: string; ns: string; name: string; ip: string; store: string; secret: string; key: string; lane: string; model: string; accountElse?: string };
const MODEL_RELAY_PORT = 8083;
const relayDocsOf = (r: Pick<ModelRelay, "ns" | "store">, u: EgressUnit) => u.others.filter((d) => nsOf(d) === r.ns || [r.ns, r.store].includes(d.obj.metadata?.name));
function checkModelRelay(r: ModelRelay, t: Target, u: EgressUnit, get: ((p: string) => unknown) | undefined, push: (where: string, message: string) => void) {
  const relayDocs = relayDocsOf(r, u);
  const labels = { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": r.name };
  const from = [{ from: [peer(t.namespace, { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": t.kind })], ports: tcp(MODEL_RELAY_PORT) }];
  const refNp = u.sandbox.find((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === SANDBOX_PROXY_NS && d.obj.metadata?.name === SANDBOX_PROXY_NAME);
  const container = {
    name: "relay",
    // 클러스터에서는 작업 레인이 쓰는 봇 이미지와 같은 판이어야 한다. 차트 ci의 digest는 채움 값이다.
    image: u.cluster === undefined ? `${get?.(`${r.id}.relay.image.repository`)}@${get?.(`${r.id}.relay.image.digest`)}` : sandboxBotImage(),
    command: ["node", "dist/src/model-relay-main.js"],
    ports: [{ name: "http", containerPort: MODEL_RELAY_PORT, protocol: "TCP" }],
    env: [{ name: "MODEL_RELAY_LANE", value: r.lane }, { name: "MODEL_RELAY_CREDENTIAL_DIR", value: "/run/model-relay-credential" }, { name: "MODEL_RELAY_MODELS", value: r.model }],
    readinessProbe: { httpGet: { path: "/healthz", port: "http" }, periodSeconds: 10 },
    securityContext: SPLIT_CONTAINER_SECURITY,
    volumeMounts: [{ name: "credential", mountPath: "/run/model-relay-credential", readOnly: true }, { name: "tmp", mountPath: "/tmp" }],
    resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { cpu: "200m", memory: "256Mi" } },
  };
  const relayPod = {
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } },
    containers: [container],
    volumes: [{ name: "credential", secret: { secretName: r.secret, defaultMode: 0o440 } }, { name: "tmp", emptyDir: { sizeLimit: "16Mi" } }],
  };
  const want: Record<string, unknown> = {
    [`Deployment/${r.name}`]: { replicas: 1, selector: { matchLabels: labels }, template: { metadata: { labels: labels }, spec: relayPod } },
    [`Service/${r.name}`]: { type: "ClusterIP", clusterIP: r.ip, selector: labels, ports: [{ name: "http", port: MODEL_RELAY_PORT, targetPort: "http", protocol: "TCP" }] },
    "NetworkPolicy/default-deny": DENY_ALL_SPEC,
    [`NetworkPolicy/${r.name}`]: { podSelector: { matchLabels: labels }, policyTypes: ["Ingress", "Egress"], ingress: from, egress: refNp?.obj.spec?.egress },
  };
  if (get?.("externalSecrets.enabled") !== false) {
    const template = { engineVersion: "v2", mergePolicy: "Merge" };
    want[`ExternalSecret/${r.secret}`] = {
      refreshInterval: "1h",
      secretStoreRef: { kind: "ClusterSecretStore", name: r.store },
      target: { name: r.secret, creationPolicy: "Owner", deletionPolicy: "Retain", template },
      data: [{ secretKey: r.key, remoteRef: { key: r.key } }],
    };
    const stores = relayDocs.filter((d) => d.obj.kind === "ClusterSecretStore");
    const path = `/bot-accounts/${get?.(`${r.id}.relay.account`) || (r.accountElse && get?.(r.accountElse))}`;
    if (stores.length !== 1 || !same(stores[0].obj.spec?.conditions, [{ namespaces: [r.ns] }]) || stores[0].obj.spec?.provider?.infisical?.secretsScope?.secretsPath !== path) push(u.where, `중계 store ${r.store}가 ns ${r.ns}에만 열린 ${path} 하나가 아니다`);
  }
  const nsDoc = relayDocs.filter((d) => d.obj.kind === "Namespace");
  if (nsDoc.length !== 1 || nsDoc[0].obj.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "restricted") push(u.where, `중계 ns ${r.ns}가 enforce restricted 하나가 아니다`);
  const inRelay = relayDocs.filter((d) => !["Namespace", "ClusterSecretStore"].includes(d.obj.kind));
  for (const d of inRelay) if (!Object.hasOwn(want, `${d.obj.kind}/${d.obj.metadata?.name}`)) push(id(d), `${r.ns}에는 표의 문서만 둔다(${Object.keys(want).join("·")})`);
  for (const [k, spec] of Object.entries(want)) {
    const got = inRelay.filter((d) => `${d.obj.kind}/${d.obj.metadata?.name}` === k);
    if (got.length !== 1) push(u.where, `${r.ns}의 ${k}가 ${got.length}개다(하나여야 한다)`);
    else if (!same(got[0].obj.spec, spec)) push(id(got[0]), `중계 문서가 표와 다르다: ${keysOf(got[0].obj.spec, spec as any).filter((f) => !same(got[0].obj.spec?.[f], (spec as any)?.[f])).map((f) => `${f} ${show(got[0].obj.spec?.[f])}`).join(", ")}`);
  }
}

// 코드 작성 실행기(values.yaml author, templates/author-egress.yaml, model-relays.yaml). 표는 차트에서 읽지 않고 글자로 적는다: 차트만 고친 PR이 여기서 걸린다.
//   - 끈 렌더에는 ns 셋(실행기, 출구 프록시, 중계)과 중계 store가 하나도 없다. 실행기 ns의 나머지 종류는 olive-chart-targets가 본다.
//   - 실행기 ns의 egress는 감독, 출구 프록시의 두 문, 중계뿐이고 방화벽이 여는 주소는 그 Service들의 주소다.
//   - 중계는 checkModelRelay가 본다.
//   - 감독은 작성 env의 기한이 AUTHOR_DEADLINE_MIN_MS 이하이거나 꼴이 틀리거나 진단 env가 없으면 91로 끝난다(ukyi-app/olive
//     src/supervisor/runtime/author-assign.ts). 이름이 빠진 것과 값 파일과의 차이, 대상 표는 olive-supervisor-env가 본다.
//   - 실제 클러스터에서 켜려면 그 줄이 targets.yaml에 있어야 한다. 정지 명령과 경보는 그 파일만 읽는다.
// 파드의 보안 조합은 policy.ts checkOliveAuthorPod, 컨테이너·볼륨 표는 olive-executor-split(AUTHOR_CONTAINERS·AUTHOR_VOLUMES)이 본다.
const AUTHOR_RULE = "olive-author";
const AUTHOR_EGRESS_HOSTS = ["codeload.github.com"];
const AUTHOR_EGRESS_IP = "10.43.0.36";
const AUTHOR_EGRESS_LABELS = { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "author-egress" };
// model은 역할 프로그램이 부르는 모델이다(ukyi-app/olive src/author/model.ts AUTHOR_MODEL). 중계의 허용 목록이 다르면 모든 실행이 403이다.
// 여기는 렌더가 이 글자와 같은지만 본다. 이미지가 부르는 모델과 같은지는 ci 단계 olive models가 이미지를 바꾼 실행에서 본다.
const AUTHOR_RELAY: ModelRelay = { id: "author", ns: AUTHOR_RELAY_NS, name: AUTHOR_RELAY_NAME, ip: "10.43.0.37", store: "infisical-olive-author-relay", secret: "author-relay-credential", key: "CLAUDE_CODE_OAUTH_TOKEN", lane: "task", model: "claude-opus-5-6" };
// 이 판의 내장 샌드박스가 대리의 필터와 노드 프로필 안에서 도는 것을 쟀다. 다시 잰 뒤에만 고친다.
const AUTHOR_SEAL_MEASURED = "2.1.358";
const AUTHOR_PROFILE = {
  role: "code_author",
  program: "/opt/olive/olive-author",
  argv: [`${DIAGNOSIS_CLAUDE.dir}/claude`, AUTHOR_WORK.dir, AGENT_LINK_DIR],
  cwd: "/tmp",
  env: { OLIVE_AUTHOR_AUTH: "subscription", OLIVE_MODEL_RELAY_URL: `http://${AUTHOR_RELAY.ip}:${MODEL_RELAY_PORT}`, HTTPS_PROXY: `http://${AUTHOR_EGRESS_IP}:${DIAGNOSIS_PROXY_PORT}` },
  credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  stdin: "brief",
  artifact: "bytes",
};
// 값이 기본값이 아닐 때만 프로필에 더하는 env. 이름과 글은 작성 프로그램이 읽는 것이라 글자로 적는다. 다른 이름은 말없이 지나가고, 십진 정수나 off가 아닌 글은 모든 부탁을 설정 오류로 끝낸다.
function authorSwitchEnv(get: ((path: string) => unknown) | undefined): Record<string, string> {
  const stop = get?.("author.limits.stopTokens");
  return { ...(stop === "" || stop === undefined ? {} : { OLIVE_AUTHOR_STOP_TOKENS: String(stop) }), ...(get?.("author.gitNotes") === false ? { OLIVE_AUTHOR_GIT_NOTES: "off" } : {}) };
}
const AUTHOR_DEADLINE_MIN_MS = 2_400_000;
function authorEnvProblems(ctr: any): string[] {
  const out: string[] = [];
  for (const name of Object.keys(AUTHOR_ENV_VALUES)) {
    const v = plainOne(envOf(ctr, name));
    if (v === undefined) continue;
    if (!/^[1-9][0-9]{0,8}$/.test(v)) out.push(`${name}(${show(v)})가 1~9자리 양의 정수가 아니다`);
    else if (name === "OLIVE_AUTHOR_ASSIGN_DEADLINE_MS" && Number(v) <= AUTHOR_DEADLINE_MIN_MS) out.push(`배정 기한(${v})이 작성 프로그램의 단계 상한 ${AUTHOR_DEADLINE_MIN_MS}보다 길지 않다`);
  }
  if (Object.keys(DIAGNOSIS_ENV_VALUES).every((name) => envOf(ctr, name).length === 0)) out.push("작성을 켠 감독에 진단 env(OLIVE_DIAGNOSIS_*)가 없다. 감독이 91로 끝난다");
  return out;
}
const authorClusterValue = (c: string) => getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.author");
const sandboxBotImage = () => getPath(readValues(`${SANDBOX_CHART}/values.yaml`), "task.image");

export function checkAuthor(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValue: (c: string) => unknown = authorClusterValue,
  stopTargets: Target[] = targetList(readOliveTargets()),
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: AUTHOR_RULE, where, message });
  const def = getPath(chartValues, "author.enabled");
  if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `author.enabled 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 작성 실행기를 켠다`);
  const t = targets.find((x) => x.declaredBy === OLIVE_CHART && isAuthor(x));
  const sup = targets.find((x) => x.declaredBy === OLIVE_CHART && x.kind === "supervisor");
  if (!t || !sup) return out;
  let onInCi = 0;
  for (const u of sessionEgressUnits(charts, deployed)) {
    const get = u.cluster === undefined ? renderValues(u.where, deployed)?.get : clusterValues(u.cluster, deployed, u.variant ?? "");
    // 소유 Application이 없어 값을 읽지 못한 렌더는 olive-owner·olive-ignore-differences가 낸다.
    if (get === undefined && u.olive.length > 0) continue;
    const on = get?.("author.enabled") === true;
    const px: EgressProxy = {
      ns: AUTHOR_EGRESS_NS,
      name: AUTHOR_EGRESS_NAME,
      hosts: AUTHOR_EGRESS_HOSTS,
      why: "역할 컨테이너가 이 문으로 나간다. 모델은 중계로만 부른다. 더 여는 것은 관리자 결정이다",
      client: { what: "작성 실행기", namespace: t.namespace, kind: t.kind },
      release: { host: DIAGNOSIS_RELEASE_HOST, path: diagnosisReleasePath(get?.("author.fetch.claude.version")) },
      also: get?.("reviewer.enabled") === true ? targets.find((x) => x.declaredBy === OLIVE_CHART && isReviewer(x)) : undefined,
    };
    const proxy = egressProxyDocs(px, u, push);
    const relayDocs = relayDocsOf(AUTHOR_RELAY, u);
    if (u.cluster !== undefined && (clusterValue(u.cluster) === true) !== on) {
      push(u.where, `olive Application이 받은 author.enabled(${show(get?.("author.enabled"))})가 클러스터 값 cluster.olive.author(${show(clusterValue(u.cluster))})와 맞지 않는다. root는 그 값이 true일 때만 넘긴다`);
    }
    if (!on) {
      const left = [...new Set([...proxy, ...relayDocs, ...u.others.filter((d) => nsOf(d) === t.namespace || d.obj.metadata?.name === t.namespace)])];
      if (left.length > 0) push(u.where, `끈 렌더에 작성 실행기의 문서가 남았다: ${left.map(id).join(", ")}`);
      continue;
    }
    if (u.cluster === undefined) onInCi++;
    else if (!stopTargets.some((x) => isAuthor(x) && x.namespace === t.namespace && x.stop === true)) {
      push(u.where, `작성 실행기를 켰는데 ${OLIVE_TARGETS_FILE}에 그 줄이 없다. 정지 명령과 경보가 이 파드를 모른다. ${OLIVE_CHART}/author-target.yaml의 줄을 옮긴다`);
    }

    // 감독 env. 감독 Deployment가 없거나 거듭되면 olive-chart-targets·olive-executor-split이 낸다.
    const supDep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    const supCtr = (podSpec(supDep?.obj ?? {})?.containers ?? []).find((c: any) => c?.name === SUPERVISOR_CONTAINER);
    if (supDep && supCtr) for (const m of authorEnvProblems(supCtr)) push(`${id(supDep)} container ${SUPERVISOR_CONTAINER}`, m);

    // 출구 프록시.
    const svc = proxy.find((d) => d.obj.kind === "Service");
    const ports = [{ name: "proxy", port: DIAGNOSIS_PROXY_PORT, targetPort: "proxy", protocol: "TCP" }, { name: "release", port: DIAGNOSIS_RELEASE_PORT, targetPort: "release", protocol: "TCP" }];
    if (proxy.length === 0) push(u.where, "작성 실행기를 켠 렌더에 출구 프록시가 없다");
    if (svc && !same(svc.obj.spec, { type: "ClusterIP", clusterIP: AUTHOR_EGRESS_IP, selector: AUTHOR_EGRESS_LABELS, ports })) push(id(svc), `출구 Service가 ${AUTHOR_EGRESS_IP}의 두 문(${DIAGNOSIS_PROXY_PORT}·${DIAGNOSIS_RELEASE_PORT})이 아니다(지금 ${show(svc.obj.spec)})`);

    // 실행기 ns의 길과 방화벽.
    const nps = u.others.filter((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === t.namespace);
    if (nps.filter((d) => same(d.obj.spec, DENY_ALL_SPEC)).length !== 1) push(u.where, `작성 ns ${t.namespace}에 전체 거부 정책이 하나가 아니다`);
    if (nps.some((d) => (d.obj.spec?.ingress ?? []).length > 0)) push(u.where, `작성 ns ${t.namespace}에 ingress 허용이 있다. 실행기 파드는 듣지 않는다`);
    for (const d of strayEgress(nps, t.kind)) push(id(d), strayWords(d));
    for (const d of missedPods(u.olive, t)) push(id(d), missedWords(d));
    const egress = nps.flatMap((d) => d.obj.spec?.egress ?? []);
    const wantEgress = [
      { to: [peer(sup.namespace, { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": sup.kind })], ports: tcp(SUPERVISOR_PORT) },
      { to: [peer(AUTHOR_EGRESS_NS, AUTHOR_EGRESS_LABELS)], ports: [...tcp(DIAGNOSIS_PROXY_PORT), ...tcp(DIAGNOSIS_RELEASE_PORT)] },
      { to: [peer(AUTHOR_RELAY_NS, { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": AUTHOR_RELAY_NAME })], ports: tcp(MODEL_RELAY_PORT) },
    ];
    const sorted = (l: unknown[]) => l.map((x) => JSON.stringify(sortKeys(x))).sort();
    if (!same(sorted(egress), sorted(wantEgress))) push(u.where, `작성 ns ${t.namespace}의 egress가 감독, 출구 프록시의 두 문, 모델 중계가 아니다(지금 ${show(egress)})`);
    const serviceAddrs = [[sup.namespace, sup.deployment], [AUTHOR_EGRESS_NS, AUTHOR_EGRESS_NAME], [AUTHOR_RELAY_NS, AUTHOR_RELAY_NAME]].flatMap(([ns, name]) => {
      const s = u.others.find((d) => d.obj.kind === "Service" && nsOf(d) === ns && d.obj.metadata?.name === name);
      return (s?.obj.spec?.ports ?? []).map((p: any) => `${s?.obj.spec?.clusterIP}:${p?.port}`);
    });
    if (serviceAddrs.join(" ") !== AUTHOR_ALLOW) push(u.where, `감독·출구 프록시·중계 Service의 주소(${serviceAddrs.join(" ")})가 방화벽이 여는 주소(policy.ts AUTHOR_ALLOW ${AUTHOR_ALLOW})와 다르다`);

    checkModelRelay(AUTHOR_RELAY, t, u, get, push);

    // 프로필과 fetch init. 문서가 없거나 거듭되면 olive-role-profile·olive-executor-split이 낸다.
    const cm = u.olive.find((d) => d.obj.kind === "ConfigMap" && nsOf(d) === t.namespace && d.obj.metadata?.name === PROFILE_CONFIGMAP);
    if (cm && isString(cm.obj.data?.[PROFILE_KEY])) {
      let profile: any;
      try {
        profile = JSON.parse(cm.obj.data[PROFILE_KEY]);
      } catch {
        continue;
      }
      // revision이 감독의 기대값과 같은지는 olive-role-profile이 본다.
      const wantProfile: Record<string, unknown> = { ...AUTHOR_PROFILE, env: { ...AUTHOR_PROFILE.env, ...authorSwitchEnv(get) } };
      for (const k of keysOf(profile, wantProfile)) if (k !== "revision" && !same(profile?.[k], wantProfile[k])) push(id(cm), `작성 프로필의 ${k}(${show(profile?.[k])})가 표의 ${show(wantProfile[k])}가 아니다`);
    }
    const dep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
    const fetch = (podSpec(dep?.obj ?? {})?.initContainers ?? []).find((c: any) => c?.name === DIAGNOSIS_FETCH);
    if (!dep || !fetch) continue;
    const env = Object.fromEntries((fetch.env ?? []).map((e: any) => [e?.name, e?.value]));
    const wantEnv = {
      HOME: "/cl",
      CLAUDE_VERSION: AUTHOR_SEAL_MEASURED,
      CLAUDE_URL: `http://${AUTHOR_EGRESS_IP}:${DIAGNOSIS_RELEASE_PORT}${diagnosisReleasePath(AUTHOR_SEAL_MEASURED)}`,
      CLAUDE_SHA256: get?.("author.fetch.claude.sha256"),
      CLAUDE_SIZE: String(get?.("author.fetch.claude.size")),
    };
    if (!same(env, wantEnv)) push(`${id(dep)} container ${DIAGNOSIS_FETCH}`, `fetch의 env(${show(env)})가 잰 판 ${AUTHOR_SEAL_MEASURED}의 표(${show(wantEnv)})와 다르다. 판을 올리면 작성 이미지의 샌드박스를 다시 재고 tools/ci/olive.ts AUTHOR_SEAL_MEASURED를 고친다`);
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "작성 실행기를 켠 차트 ci 렌더가 없다. 그 문서를 확인할 수 없다");
  return out;
}

// checkAuthor와 작성 실행기 표가 계약을 깬 렌더를 거절하는지. 켠 ci 렌더(ci/author.yaml)의 문서를 하나씩 바꾼다. 보안 조합의 빠짐은
// fixtures/policy/olive-author-pod--*.yaml이 하나씩 본다.
function authorTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const small: OliveInput = { ...base, charts: { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => d.origin === CI_AUTHOR) }, deployed: {} };
  const run = (i: OliveInput) => [
    ...checkAuthor(targets, i.charts, i.deployed),
    ...checkExecutorSplit(targets, i.charts, i.deployed),
    ...checkOliveAuthorPod(i.charts[OLIVE_CHART]),
    ...checkOliveIsolation(i.charts[OLIVE_CHART], i.targets, null),
  ];
  const clean = run(small);
  if (clean.length > 0) return [`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`];
  const pick = (i: OliveInput, kind: string, ns: string, name: string) => {
    const d = i.charts[OLIVE_CHART].find((x) => x.obj.kind === kind && (nsOf(x) ?? "") === ns && x.obj.metadata?.name === name);
    if (!d) throw new Error(`${CI_AUTHOR}에 ${kind} ${ns}/${name}이 없다`);
    return d.obj;
  };
  const pod = (i: OliveInput) => pick(i, "Deployment", "olive-author", "executor").spec.template.spec;
  const role = (i: OliveInput) => pod(i).containers.find((c: any) => c.name === "role");
  const relay = (i: OliveInput) => pick(i, "Deployment", "olive-author-relay", "author-relay").spec.template.spec;
  const profile = (i: OliveInput, change: (p: any) => void) => {
    const cm = pick(i, "ConfigMap", "olive-author", "olive-role-profile");
    const p = JSON.parse(cm.data["profile.json"]);
    change(p);
    cm.data["profile.json"] = JSON.stringify(p);
  };
  const supervisor = (i: OliveInput) => pick(i, "Deployment", "olive-control", "supervisor").spec.template.spec.containers.find((c: any) => c.name === SUPERVISOR_CONTAINER);
  const supEnv = (i: OliveInput, name: string) => supervisor(i).env.find((e: any) => e.name === name);
  const cases: [string, (i: OliveInput) => void, string][] = [
    ["터널 문에 모델 API 이름", (i) => { const cm = pick(i, "ConfigMap", "olive-author-egress", "author-egress"); cm.data["envoy.yaml"] = cm.data["envoy.yaml"].replaceAll("codeload.github.com", "api.anthropic.com"); }, "허용 이름"],
    ["실행기 ns에 DNS", (i) => { pick(i, "NetworkPolicy", "olive-author", "executor-to-author").spec.egress.push({ to: [peer("kube-system", { "k8s-app": "kube-dns" })], ports: [{ protocol: "UDP", port: 53 }] }); }, "의 egress가 감독, 출구 프록시의 두 문, 모델 중계가 아니다"],
    ["바깥 길의 정책이 다른 파드를 고름", (i) => { pick(i, "NetworkPolicy", "olive-author", "executor-to-author").spec.podSelector.matchLabels["app.kubernetes.io/component"] = "supervisor"; }, "실행기 파드의 출구 정책이 아니다"],
    ["파드의 라벨만 바뀜", (i) => { const s = pick(i, "Deployment", "olive-author", "executor").spec; for (const l of [s.selector.matchLabels, s.template.metadata.labels]) l["app.kubernetes.io/component"] = "worker"; }, "출구 정책이 고르는 라벨이 실행기 파드와 맞지 않는다"],
    ["실행기 ns에 전체 거부 없음", (i) => { pick(i, "NetworkPolicy", "olive-author", "default-deny").spec.policyTypes = ["Ingress"]; }, "전체 거부 정책이 하나가 아니다"],
    ["중계를 다른 ns에 엶", (i) => { pick(i, "NetworkPolicy", "olive-author-relay", "author-relay").spec.ingress[0].from.push({ namespaceSelector: {} }); }, "중계 문서가 표와 다르다: ingress"],
    ["중계에 API 키도 옮김", (i) => { pick(i, "ExternalSecret", "olive-author-relay", "author-relay-credential").spec.data.push({ secretKey: "ANTHROPIC_API_KEY", remoteRef: { key: "ANTHROPIC_API_KEY" } }); }, "중계 문서가 표와 다르다: data"],
    ["중계 store를 실행기 ns에도 엶", (i) => { pick(i, "ClusterSecretStore", "", "infisical-olive-author-relay").spec.conditions[0].namespaces.push("olive-author"); }, "중계 store"],
    ["중계가 다른 모델도 받음", (i) => { relay(i).containers[0].env[2].value = `${AUTHOR_RELAY.model},claude-haiku-5-5`; }, "중계 문서가 표와 다르다: template"],
    ["중계 ns에 문서를 더함", (i) => { i.charts[OLIVE_CHART].push({ origin: CI_AUTHOR, obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "x", namespace: "olive-author-relay" } } }); }, "표의 문서만 둔다"],
    ["중계 주소가 방화벽과 다름", (i) => { pick(i, "Service", "olive-author-relay", "author-relay").spec.clusterIP = "10.43.0.99"; }, "10.43.0.99"],
    ["프로필에 NO_PROXY", (i) => profile(i, (p) => { p.env.NO_PROXY = "10.43.0.37"; }), "작성 프로필의 env"],
    ["프로필의 링크 폴더 끝에 /", (i) => profile(i, (p) => { p.argv[2] += "/"; }), "작성 프로필의 argv"],
    ["프로필이 묶음을 나르지 않음", (i) => profile(i, (p) => { delete p.artifact; }), "작성 프로필의 artifact"],
    ["재지 않은 판의 Claude Code", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "CLAUDE_VERSION").value = "2.1.359"; }, "fetch의 env"],
    ["작업 볼륨이 /tmp 아래", (i) => { role(i).volumeMounts.find((m: any) => m.name === "role-work").mountPath = "/tmp/work"; }, "/tmp"],
    ["작업 볼륨이 메모리", (i) => { pod(i).volumes.find((v: any) => v.name === "role-work").emptyDir.medium = "Memory"; }, "볼륨 role-work이 표의 디스크 emptyDir"],
    ["ns가 restricted가 아닌 다른 ns로 번짐", (i) => { pick(i, "Namespace", "", "olive-diagnosis").metadata.labels["pod-security.kubernetes.io/enforce"] = "privileged"; }, "olive-diagnosis에 pod-security.kubernetes.io/enforce: restricted가 없다"],
    ["작성 배정의 기한이 40분", (i) => { supEnv(i, "OLIVE_AUTHOR_ASSIGN_DEADLINE_MS").value = "2400000"; }, "배정 기한(2400000)이 작성 프로그램의 단계 상한 2400000보다 길지 않다"],
    ["작성 예산이 지수 꼴", (i) => { supEnv(i, "OLIVE_AUTHOR_RUN_TOKENS").value = "1.5e+06"; }, 'OLIVE_AUTHOR_RUN_TOKENS("1.5e+06")가 1~9자리 양의 정수가 아니다'],
    ["작성을 켠 감독에 진단 env가 없음", (i) => { const c = supervisor(i); c.env = c.env.filter((e: any) => !e.name.startsWith("OLIVE_DIAGNOSIS_")); }, "진단 env(OLIVE_DIAGNOSIS_*)가 없다"],
    ["작성 ns의 warn이 느슨함", (i) => { pick(i, "Namespace", "", "olive-author").metadata.labels["pod-security.kubernetes.io/warn"] = "privileged"; }, "작성 실행기 네임스페이스"],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(small);
    mutate(i);
    const got = run(i);
    if (got.length === 0 || !got.every((v) => v.message.includes(match))) bad.push(`${name}: "${match}" 위반만 나야 한다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  const leak = structuredClone(base);
  leak.charts[OLIVE_CHART].push({ origin: CI_ENABLED, obj: structuredClone(pick(small, "Deployment", "olive-author-relay", "author-relay")) });
  if (!checkAuthor(targets, leak.charts, leak.deployed).some((v) => v.message.includes("끈 렌더에 작성 실행기의 문서가 남았다"))) bad.push("끈 렌더에 남은 중계를 거절하지 않았다");
  if (!checkAuthor(targets, base.charts, {}, { author: { enabled: true } }).some((v) => v.message.includes("author.enabled 기본값은 false"))) bad.push("차트 기본값 true를 거절하지 않았다");
  if (!checkAuthor(targets, { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => ![CI_AUTHOR, CI_REVIEWER].includes(d.origin)) }, {}).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("작성을 켠 ci 렌더가 없는데 빈 통과로 두었다");

  // 스위치 하나로 모두 사라지고, 켤 수 없는 값은 차트가 멈춘다.
  const dir = tempDir("olive-author");
  const chart = (file: string, name: string, overlay: unknown) => {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    return helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/${file}.yaml`, f]);
  };
  const [off, without] = [chart("author", "off", { author: { enabled: false } }), chart("diagnosis", "without", {})];
  if (!off.ok || !without.ok || off.out !== without.out) bad.push("ci/author.yaml에서 author.enabled만 끈 렌더가 작성 값이 없는 ci/diagnosis.yaml 렌더와 다르다(스위치 밖에 남은 문서나 두 ci 값의 다른 칸)");
  // ci/author.yaml과 다른 판·정책 판이어야 helper가 입력을 버리고 고정 값을 내는 것을 가려낸다.
  const aloneValues = { author: { profileRevision: "ci-alone" }, policy: { revision: "2026-11-24.1_a" }, workerExecutors: { enabled: ["diagnosis"] }, diagnosis: { profileRevision: "ci-alone" } };
  const alone = chart("author", "alone", aloneValues);
  if (!alone.ok || !alone.out.includes("namespace: olive-author\n") || alone.out.includes("namespace: olive-reader\n")) bad.push(`작성과 진단만 켠 렌더가 다른 실행기에 기댄다: ${alone.ok ? "문서가 다름" : alone.out.trim().slice(0, 400)}`);
  // 단계 image revision이 값에서 읽는 판(authorRevision)은 차트 helper의 사본이다. 판을 비운 렌더, 적은 렌더, 차트가 멈추는 값(아래 no-diagnosis)에서 견준다.
  const values = mergeValues(readValues(`${OLIVE_CHART}/values.yaml`), readValues(`${OLIVE_CHART}/ci/author.yaml`));
  if (alone.ok) {
    const docs = parseAll(alone.out);
    const at = (kind: string, name: string) => docs.find((d) => d?.kind === kind && d.metadata?.namespace === "olive-author" && d.metadata?.name === name);
    const text = String(at("ConfigMap", PROFILE_CONFIGMAP)?.data?.[PROFILE_KEY]);
    const dep = at("Deployment", "executor");
    const hash = createHash("sha256").update(text).digest("hex");
    const ann = dep?.spec?.template?.metadata?.annotations?.[PROFILE_ANNOTATION];
    if (ann !== hash) bad.push(`작성 파드의 ${PROFILE_ANNOTATION}(${show(ann)})가 ${PROFILE_KEY}의 sha256(${hash})이 아니다. 프로필이 바뀌어도 실행기가 다시 뜨지 않는다`);
    const policy = envOf((podSpec(dep)?.containers ?? []).find((c: any) => c?.name === EXECUTOR_CONTAINER), "OLIVE_POLICY_REVISION");
    if (plainOne(policy) !== "2026-11-24.1_a") bad.push(`작성 실행기의 OLIVE_POLICY_REVISION이 입력 그대로가 아니다(${envValues(policy)})`);
    for (const [want, rendered, v] of [["ci-profile", pick(small, "ConfigMap", "olive-author", "olive-role-profile").data["profile.json"], values], ["ci-alone", text, mergeValues(values, aloneValues)]] as const) {
      const got = [JSON.parse(rendered).revision, authorRevision(v)?.value];
      if (got.some((x) => x !== want)) bad.push(`작성 판이 ${want}가 아니다: 렌더 ${show(got[0])}, tools/ci/image-revision.ts authorRevision ${show(got[1])}`);
    }
  }
  // 켜는 PR이 values.yaml의 빈 칸을 채운 뒤에도 같은 까닭으로 멈추게, 보려는 칸을 여기서 비운다.
  const noDiagnosis = { author: { profileRevision: "" }, workerExecutors: { enabled: false }, diagnosis: { enabled: false }, observationRelay: { enabled: false } };
  const stops: [string, unknown, string][] = [
    ["no-digest", { author: { image: { digest: "" } } }, "author.image.digest is required when author.enabled is true"],
    ["tag", { author: { image: { digest: "latest" } } }, "/author/image/digest"],
    ["no-diagnosis", noDiagnosis, "author.enabled needs diagnosis.enabled"],
    ["no-run-tokens", { author: { limits: { runTokens: "" } } }, "author.limits.runTokens is required when author.enabled is true"],
    ["no-deadline", { author: { limits: { assignDeadlineMs: "" } } }, "author.limits.assignDeadlineMs is required when author.enabled is true"],
    ["deadline-short", { author: { limits: { assignDeadlineMs: 2400000 } } }, "author.limits.assignDeadlineMs must be greater than 2400000"],
    ["tokens-zero", { author: { limits: { runTokens: 0 } } }, "/author/limits/runTokens"],
    ["tokens-ten-digits", { author: { limits: { runTokens: 1000000000 } } }, "/author/limits/runTokens"],
    ["body-no-author", { author: { enabled: false, bodyTools: true } }, "author.bodyTools needs author.enabled"],
    ["body-no-session", { author: { bodyTools: true } }, "author.bodyTools needs session.enabled"],
    ["other-revision", { author: { profileRevision: "other-1" } }, "roleProfiles.code_author.revision is other-1 but diagnosis.profileRevision is ci-profile"],
    ["no-relay-digest", { author: { relay: { image: { digest: "" } } } }, "author.relay.image.digest is required when author.enabled is true"],
    ["no-account", { author: { relay: { account: "" } } }, "author.relay.account is required when author.enabled is true"],
    ["same-port", { author: { egress: { releasePort: 3128 } } }, "author.egress.port and author.egress.releasePort must differ"],
    ["via-workers", { workerExecutors: { enabled: ["diagnosis", "author"] } }, "workerExecutors.enabled: author is not the id of an executor target"],
  ];
  for (const [name, overlay, match] of stops) {
    const r = chart("author", name, overlay);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  const none = authorRevision(mergeValues(values, noDiagnosis));
  if (none !== undefined) bad.push(`no-diagnosis: 차트가 멈추는 값인데 authorRevision이 판 ${show(none)}를 냈다`);
  // 경계는 렌더되고, 백만 이상의 수도 감독이 받는 십진 글자로 나온다.
  const edge = chart("author", "edge", { author: { limits: { assignDeadlineMs: 2400001, runTokens: 1500000 } } });
  const edgeCtr = parseAll(edge.ok ? edge.out : "").find((o: any) => o?.kind === "Deployment" && o.metadata?.name === "supervisor")?.spec?.template?.spec?.containers?.[0];
  const edgeGot = ["OLIVE_AUTHOR_ASSIGN_DEADLINE_MS", "OLIVE_AUTHOR_RUN_TOKENS"].map((n) => plainOne(envOf(edgeCtr, n)));
  if (!same(edgeGot, ["2400001", "1500000"])) bad.push(`경계의 한도로 켠 렌더의 감독 env가 다르다: ${edge.ok ? show(edgeGot) : edge.out.trim().slice(0, 400)}`);
  // 감독은 대상 표에서 id author를 글자로 찾는다. 그 줄은 켜는 PR이 author-target.yaml에서 targets.yaml로 옮긴다.
  const moved = join(tempDir("olive-author-target"), "olive");
  cpSync(join(ROOT, OLIVE_CHART), moved, { recursive: true });
  const [rowFile, rowId] = existsSync(join(moved, "author-target.yaml")) ? ["author-target.yaml", "  id: author\n"] : ["targets.yaml", "  - id: author\n"];
  const row = readFileSync(join(moved, rowFile), "utf8");
  if (row.split(rowId).length !== 2) bad.push(`${rowFile}에서 작성 대상의 id 줄을 하나 찾지 못했다`);
  writeFileSync(join(moved, rowFile), row.replace(rowId, () => rowId.replace("author", "coder")));
  const coder = join(dir, "coder.json");
  writeFileSync(coder, JSON.stringify({ executors: { coder: getPath(values, "executors.author") } }));
  const renamed = helmTemplate("olive", moved, "olive-control", [`${OLIVE_CHART}/ci/author.yaml`, coder]);
  if (renamed.ok || !renamed.out.includes("author.enabled needs the target id author, got coder")) bad.push(`작성 대상의 id가 다른 차트가 멈추지 않았다: ${renamed.ok ? "렌더됨" : renamed.out.trim().slice(0, 400)}`);

  // root 배선: 클러스터 값 하나로 켜지고, 줄을 targets.yaml로 옮기지 않으면 막힌다.
  const fill = renderFill() as Record<string, any>;
  fill[OLIVE_CHART].author.relay.image.digest = String(sandboxBotImage()).split("@")[1];
  // 다른 시험은 작성을 끈 바탕(authorOffBase)에서 돈다. 켠 렌더에서만 드러나는 짝을 여기서 하나씩 깬다.
  const inAuthor = (d: Doc, kind: string) => d.obj.kind === kind && nsOf(d) === "olive-author";
  const containerOf = (docs: Doc[], own: (d: Doc) => boolean, ns: string, name: string, container: string) =>
    (podSpec(docs.find((d) => own(d) && d.obj.kind === "Deployment" && nsOf(d) === ns && d.obj.metadata?.name === name)?.obj)?.containers ?? []).find((x: any) => x?.name === container);
  const supervisorOf = (docs: Doc[], own: (d: Doc) => boolean) => containerOf(docs, own, "olive-control", "supervisor", SUPERVISOR_CONTAINER);
  const supervisorEnv = (docs: Doc[], own: (d: Doc) => boolean, name: string) => envOf(supervisorOf(docs, own), name)[0];
  const bodyCommand = (docs: Doc[], own: (d: Doc) => boolean) => containerOf(docs, own, "olive-session", "session", SESSION_BODY)?.command;
  const rootCases: [string, (docs: Doc[], own: (d: Doc) => boolean, c: string) => boolean, [string, string][]][] = [
    [
      "중계의 구독 토큰 ExternalSecret을 작성 ns에 복사",
      (docs, own) => {
        const es = structuredClone(docs.find((d) => own(d) && d.obj.kind === "ExternalSecret" && d.obj.metadata?.name === AUTHOR_RELAY.secret));
        if (!es) return false;
        es.obj.metadata.namespace = "olive-author";
        docs.push(es);
        return true;
      },
      [["olive-executor-key", `실행기 ns olive-author의 ExternalSecret(target "${AUTHOR_RELAY.secret}")은 허용 목록 밖이다`]],
    ],
    [
      "효과 서명 키 ExternalSecret 빠짐",
      (docs, own) => {
        const at = docs.findIndex((d) => own(d) && inAuthor(d, "ExternalSecret"));
        if (at >= 0) docs.splice(at, 1);
        return at >= 0;
      },
      [["olive-executor-key", "대상 author의 ns olive-author에 효과 서명 키 ExternalSecret"]],
    ],
    [
      "다른 차트의 store가 작성 ns에 열림",
      (docs, _own, c) => docs.push({ origin: `external-secrets-stores[${c}]:platform/external-secrets`, obj: { ...structuredClone(EXTRA_STORE), spec: { ...structuredClone(EXTRA_STORE.spec), conditions: [{ namespaces: ["olive-author"] }] } } }) > 0,
      [["olive-executor-key", "store ci-extra가 실행기 ns olive-author에 열려 있다"]],
    ],
    [
      "감독 허용 정책에서 작성 ns 빠짐",
      (docs, own) => {
        const np = docs.find((d) => own(d) && d.obj.kind === "NetworkPolicy" && d.obj.metadata?.name === SUPERVISOR_ALLOW);
        const v = np?.obj.spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchExpressions?.[0]?.values;
        if (!Array.isArray(v) || !v.includes("olive-author")) return false;
        v.splice(v.indexOf("olive-author"), 1);
        return true;
      },
      [["olive-isolation", "받아야 할 ns olive-author 수신이 없다"]],
    ],
    [
      "olive Application에 작성 실행기의 replicas 예외가 없음",
      (docs, _own, c) => {
        const app = argoApps(docs).find((a) => sourceOf(a.origin).cluster === c && a.obj.metadata?.name === "olive");
        const list = app?.obj.spec?.ignoreDifferences;
        const at = Array.isArray(list) ? list.findIndex((e: any) => e?.namespace === "olive-author") : -1;
        if (at >= 0) list.splice(at, 1);
        return at >= 0;
      },
      [["olive-ignore-differences", "대상 author(Deployment olive-author/executor)의 /spec/replicas 예외가 없다"]],
    ],
    [
      "감독의 기대 프로필에 작성 역할이 없음",
      (docs, own) => {
        const e = supervisorEnv(docs, own, "OLIVE_PROFILE_REVISIONS");
        const { code_author, ...rest } = JSON.parse(e?.value ?? "{}");
        if (code_author === undefined) return false;
        e.value = JSON.stringify(rest);
        return true;
      },
      [[ROLE_PROFILE_RULE, "OLIVE_PROFILE_REVISIONS의 역할("]],
    ],
    [
      "감독의 대상 표에 작성 실행기가 없음",
      (docs, own) => {
        const e = supervisorEnv(docs, own, "OLIVE_TARGETS");
        const rows = JSON.parse(e?.value ?? "[]");
        const rest = rows.filter((r: any) => r?.target !== "author");
        if (rest.length === rows.length) return false;
        e.value = JSON.stringify(rest);
        return true;
      },
      [["olive-supervisor-env", "OLIVE_TARGETS"]],
    ],
    [
      "감독의 작성 env 하나가 없음",
      (docs, own) => {
        const env = supervisorOf(docs, own)?.env;
        const at = Array.isArray(env) ? env.findIndex((e: any) => e?.name === "OLIVE_AUTHOR_RUN_TOKENS") : -1;
        if (at >= 0) env.splice(at, 1);
        return at >= 0;
      },
      [["olive-supervisor-env", '빠짐 ["OLIVE_AUTHOR_RUN_TOKENS"]']],
    ],
    [
      "본체의 변경 도구를 끈 렌더의 본체에 다섯째 인자",
      (docs, own) => {
        const command = bodyCommand(docs, own);
        return Array.isArray(command) && command.push("author") > 0;
      },
      [[SESSION_RULE, "본체 command("]],
    ],
  ];
  bad.push(...imageOverrideTests(base, true).map((m) => `작성 실행기까지 켠 vm: ${m}`));
  for (const c of clusterNames()) {
    const olive = { author: true };
    // restore.externalSecrets를 적는다: 값 파일이 복구 중(false)이어도 rootCases가 깨는 ExternalSecret이 렌더에 있어야 한다. 끈 렌더는 아래에서 따로 본다.
    const clusterOverlay = { [c]: { cluster: { olive, restore: { externalSecrets: true } } } };
    const label = `${c}에서 작성 실행기를 켠 root 렌더`;
    const text = renderAll({ ...authorOffReal(), clusterOverlay: { [c]: { cluster: { olive: { author: "false" } } } } });
    if (!text.violations.some((v) => v.message.includes("cluster.olive.author는 true 또는 false다"))) bad.push(`${c}의 문자열 "false"를 거절하지 않았다`);
    if (getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.enabled") !== true) continue;
    const r = renderAll({ ...authorOffOptions(base), clusterOverlay, fill });
    if (r.violations.length > 0) {
      bad.push(`${label}가 실패했다: ${r.violations.map(fmt).join("; ")}`);
      continue;
    }
    const on = (x: string) => (x === c ? true : base.author[x]);
    // 올리브 검사 전체. 정지 대상은 줄을 targets.yaml로 옮긴 뒤의 것으로 본다. forced만 고치면 위반은 한 번씩 난다.
    const checked = (docs: Doc[], forced = docs) => {
      const deployed = { [REAL]: docs, [FORCED]: forced };
      return [...oliveChecks({ ...base, deployed, keySwitch: renderedKeySwitch(forced) }).filter((v) => v.rule !== AUTHOR_RULE), ...checkAuthor(targets, base.charts, deployed, undefined, on, targets)];
    };
    const got = checked(r.docs);
    if (got.length > 0) bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
    for (const [name, mutate, want] of rootCases) {
      const docs = structuredClone(r.docs);
      if (!mutate(docs, (d) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART, c)) {
        bad.push(`${label} ${name}: 렌더에 변이할 문서가 없다(이 시험의 전제)`);
        continue;
      }
      const hits = checked(r.docs, docs);
      if (hits.length !== want.length || !want.every(([rule, m]) => hits.filter((v) => v.rule === rule && v.message.includes(m)).length === 1)) bad.push(`${label} ${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(hits.map(fmt))}`);
    }
    const own = (d: Doc) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART;
    const command = ["/opt/olive/olive-body-init", "/run/olive/relay", "/b", "/opt/claude/claude", "65532"];
    // 작성을 켠 채 다른 스위치를 바꾸는 PR. 다른 스위치의 클러스터 값 짝은 값 파일과 달라 뺀다.
    const session = { sessionEgress: true, session: true };
    for (const [name, cluster, wantCommand] of [
      ["작업자 실행기는 진단만 켬", { olive: { ...olive, ...session, workerExecutors: ["diagnosis"] } }, command],
      ["복구 스위치를 끔", { olive: { ...olive, ...session }, restore: { externalSecrets: false } }, command],
      ["본체의 변경 도구까지 켬", { olive: { ...olive, ...session, authorBodyTools: true } }, [...command, "author"]],
    ] as [string, NonNullable<RootOverlay["cluster"]>, string[]][]) {
      const v = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster } }, fill });
      const hits = v.violations.length > 0 ? v.violations : checked(v.docs).filter((x) => x.rule === AUTHOR_RULE || !isClusterValuePair(x));
      if (hits.length > 0) bad.push(`${label} ${name}: 위반이 없어야 한다: ${hits.map(fmt).join("; ")}`);
      else if (!same(bodyCommand(v.docs, own), wantCommand)) bad.push(`${label} ${name}: 본체 command가 ${show(bodyCommand(v.docs, own))}다(기대 ${show(wantCommand)})`);
    }
    for (const [name, over, match] of [
      ["no-diagnosis", { ...olive, diagnosis: false }, "cluster.olive.author는 cluster.olive.diagnosis가 true일 때만 켠다"],
      ["body-no-author", { author: false, authorBodyTools: true }, "cluster.olive.authorBodyTools는 cluster.olive.author·session이 모두 true일 때만 켠다"],
      ["body-no-session", { ...olive, session: false, sessionBody: false, sessionTarget: false, authorBodyTools: true }, "cluster.olive.authorBodyTools는 cluster.olive.author·session이 모두 true일 때만 켠다"],
    ] as const) {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: over } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !v.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const unmoved = checkAuthor(targets, base.charts, { [REAL]: r.docs, [FORCED]: r.docs }, undefined, on, targets.filter((x) => !isAuthor(x)));
    if (unmoved.length === 0 || !unmoved.every((v) => v.message.includes("정지 명령과 경보가 이 파드를 모른다"))) bad.push(`${label}: 정지 대상에 없는 것을 거절하지 않았다(${unmoved.map(fmt).join("; ") || "통과"})`);
  }
  return bad;
}

// 자체 리뷰 실행기(values.yaml reviewer, reviewer-target.yaml). 표는 checkAuthor처럼 차트에서 읽지 않고 글자로 적는다.
//   - 끈 렌더에는 실행기 ns, 중계 ns, 중계 store가 없다. 작성 출구 프록시의 수신 허용이 켬과 맞는지는 checkAuthor(also)가 본다.
//   - 실행기 ns의 egress는 감독, 작성 출구 프록시의 두 문, 자기 중계뿐이다. 작성의 중계로 가는 길이 있으면 이 역할이 변경을 만든 모델을 부를 수 있다.
//     길마다 그 정책이 실행기 파드의 egress에 걸리는지도 본다(strayEgress).
//   - 역할의 메모리 상한은 역할 프로그램이 적은 하한 이상이다. /tmp가 메모리 볼륨이라 모자라면 큰 저장소에서 OOM으로 끝난다.
//   - fetch init은 작성의 값(author.fetch)으로 받고, 그 판은 역할 프로그램이 받는 판이다.
//   - 실제 클러스터에서 켜려면 그 줄이 targets.yaml에 있어야 한다(checkAuthor와 같은 이유).
//   - 프로필의 inputFile은 공개 PR 리뷰를 받는 실행기(reviewer.pulls.enabled)만 bundle_or_pull_request다. 배정만 켜면 실행기가 부탁마다 리뷰 없이 닫는다.
//   - 본체의 도구(command의 publish, pull-review)는 감독에 그 배정의 env 둘과 실제 현관이 있을 때만 있다. 본체만 켜면 맡길 수 있다고 말하고 늘 거절당한다.
//   - 감독은 리뷰 env의 기한이 REVIEW_DEADLINE_MIN_MS보다 길지 않거나 예산이 REVIEW_RUN_TOKENS_MIN보다 작거나 꼴이 틀리거나 앞선 역할(자체 리뷰는 작성, 공개 PR 리뷰는
//     진단)의 env가 없으면 91로 끝난다(ukyi-app/olive src/main/supervisor.ts). 이름이 빠진 것과 값 파일과의 차이, 대상 표는 olive-supervisor-env가 본다.
// 파드의 모양은 olive-executor-split(DIAGNOSIS_CONTAINERS·REVIEWER_VOLUMES)이, 작성에만 허용한 완화가 이 파드로 오지 않는지는 policy.ts checkSandbox와
// checkOliveIsolation이 본다.
const REVIEWER_RULE = "olive-reviewer";
// model은 여기 적지 않고 차트 값에서 읽는다(checkReviewer): 리뷰의 모델을 값 한 곳에서만 바꾸기 위해서다. 작성과 같은 모델은 차트가 거절하고 reviewerTests가 그것을 본다.
const REVIEWER_RELAY: Omit<ModelRelay, "model"> = { id: "reviewer", ns: REVIEWER_RELAY_NS, name: REVIEWER_RELAY_NAME, ip: "10.43.0.38", store: "infisical-olive-reviewer-relay", secret: "reviewer-relay-credential", key: "CLAUDE_CODE_OAUTH_TOKEN", lane: "task", accountElse: "author.relay.account" };
// 역할 프로그램이 받는 판(ukyi-app/olive src/claude/version.ts CLAUDE_VERSION).
const REVIEWER_CLAUDE_VERSION = "2.1.358";
const REVIEWER_PROFILE = {
  role: "pr_review",
  program: "/opt/olive/olive-reviewer",
  argv: ["/opt/claude/claude", "/tmp/review"],
  cwd: "/tmp",
  env: { OLIVE_REVIEWER_AUTH: "subscription", OLIVE_MODEL_RELAY_URL: `http://${REVIEWER_RELAY.ip}:${MODEL_RELAY_PORT}`, HTTPS_PROXY: `http://${AUTHOR_EGRESS_IP}:${DIAGNOSIS_PROXY_PORT}` },
  credentialEnv: "OLIVE_REVIEWER_TOKEN",
  stdin: "brief",
  inputFile: "bundle_or_pull_request",
};
const REVIEWER_MEMORY_MIN = "768Mi";
const REVIEW_DEADLINE_MIN_MS = 1_200_000;
const REVIEW_RUN_TOKENS_MIN = 100_000;
function reviewerEnvProblems(ctr: any): string[] {
  const out: string[] = [];
  const has = (names: object) => Object.keys(names).some((name) => envOf(ctr, name).length > 0);
  for (const name of Object.keys({ ...REVIEW_ENV_VALUES, ...PULL_REVIEW_ENV_VALUES })) {
    const v = plainOne(envOf(ctr, name));
    if (v === undefined) continue;
    if (!/^[1-9][0-9]{0,8}$/.test(v)) out.push(`${name}(${show(v)})가 1~9자리 양의 정수가 아니다`);
    else if (name.endsWith("_ASSIGN_DEADLINE_MS") && Number(v) <= REVIEW_DEADLINE_MIN_MS) out.push(`${name}(${v})가 ${REVIEW_DEADLINE_MIN_MS}보다 길지 않다. 감독이 91로 끝난다`);
    else if (name.endsWith("_RUN_TOKENS") && Number(v) < REVIEW_RUN_TOKENS_MIN) out.push(`${name}(${v})가 하한 ${REVIEW_RUN_TOKENS_MIN}보다 작다. 감독이 91로 끝난다`);
  }
  if (has(REVIEW_ENV_VALUES) && !has(AUTHOR_ENV_VALUES)) out.push("자체 리뷰를 배정하는 감독에 작성 env(OLIVE_AUTHOR_*)가 없다. 감독이 91로 끝난다");
  if (has(PULL_REVIEW_ENV_VALUES) && !has(DIAGNOSIS_ENV_VALUES)) out.push("공개 PR 리뷰를 배정하는 감독에 진단 env(OLIVE_DIAGNOSIS_*)가 없다. 감독이 91로 끝난다");
  return out;
}
// 본체 init의 리뷰 인자와 그 인자가 뜻을 가지려면 감독에 있어야 하는 env.
const BODY_REVIEW_ARGS: [string, string[]][] = [
  ["publish", [...Object.keys(REVIEW_ENV_VALUES), "OLIVE_LIVE_FRONTDOOR"]],
  ["pull-review", [...Object.keys(PULL_REVIEW_ENV_VALUES), "OLIVE_LIVE_FRONTDOOR"]],
];
const reviewerClusterValue = (c: string) => getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.reviewer");

export function checkReviewer(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  chartValues: unknown = readValues(`${OLIVE_CHART}/values.yaml`),
  clusterValue: (c: string) => unknown = reviewerClusterValue,
  stopTargets: Target[] = targetList(readOliveTargets()),
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: REVIEWER_RULE, where, message });
  for (const key of ["reviewer.enabled", "reviewer.assign", "reviewer.pulls.enabled", "reviewer.pulls.assign"]) {
    const def = getPath(chartValues, key);
    if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `${key} 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 리뷰를 켠다`);
  }
  const t = targets.find((x) => x.declaredBy === OLIVE_CHART && isReviewer(x));
  const sup = targets.find((x) => x.declaredBy === OLIVE_CHART && x.kind === "supervisor");
  if (!t || !sup) return out;
  let onInCi = 0;
  for (const u of sessionEgressUnits(charts, deployed)) {
    const get = u.cluster === undefined ? renderValues(u.where, deployed)?.get : clusterValues(u.cluster, deployed, u.variant ?? "");
    // 소유 Application이 없어 값을 읽지 못한 렌더는 olive-owner·olive-ignore-differences가 낸다.
    if (get === undefined && u.olive.length > 0) continue;
    const on = get?.("reviewer.enabled") === true;
    if (u.cluster !== undefined && (clusterValue(u.cluster) === true) !== on) {
      push(u.where, `olive Application이 받은 reviewer.enabled(${show(get?.("reviewer.enabled"))})가 클러스터 값 cluster.olive.reviewer(${show(clusterValue(u.cluster))})와 맞지 않는다. root는 그 값이 true일 때만 넘긴다`);
    }
    // 감독 Deployment가 없거나 거듭되면 olive-chart-targets·olive-executor-split이 낸다.
    const supDep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    const supCtr = (podSpec(supDep?.obj ?? {})?.containers ?? []).find((c: any) => c?.name === SUPERVISOR_CONTAINER);
    for (const d of u.olive.filter((x) => x.obj.kind === "Deployment")) {
      const command = (podSpec(d.obj)?.containers ?? []).find((c: any) => c?.name === SESSION_BODY)?.command ?? [];
      for (const [arg, names] of BODY_REVIEW_ARGS) {
        const missing = names.filter((name) => plainOne(envOf(supCtr ?? {}, name)) === undefined);
        if (command.includes(arg) && missing.length > 0) push(id(d), `본체 command에 ${arg}가 있는데 감독에 ${missing.join("·")}가 없다. 본체가 맡길 수 있다고 말하고 늘 거절당한다`);
      }
    }
    const inNs = u.others.filter((d) => nsOf(d) === t.namespace || d.obj.metadata?.name === t.namespace);
    if (!on) {
      const left = [...new Set([...relayDocsOf(REVIEWER_RELAY, u), ...inNs])];
      if (left.length > 0) push(u.where, `끈 렌더에 리뷰 실행기의 문서가 남았다: ${left.map(id).join(", ")}`);
      continue;
    }
    if (u.cluster === undefined) onInCi++;
    else if (!stopTargets.some((x) => isReviewer(x) && x.namespace === t.namespace && x.stop === true)) {
      push(u.where, `리뷰 실행기를 켰는데 ${OLIVE_TARGETS_FILE}에 그 줄이 없다. 정지 명령과 경보가 이 파드를 모른다. ${OLIVE_CHART}/reviewer-target.yaml의 줄을 옮긴다`);
    }

    const nps = inNs.filter((d) => d.obj.kind === "NetworkPolicy");
    if (nps.filter((d) => same(d.obj.spec, DENY_ALL_SPEC)).length !== 1) push(u.where, `리뷰 ns ${t.namespace}에 전체 거부 정책이 하나가 아니다`);
    if (nps.some((d) => (d.obj.spec?.ingress ?? []).length > 0)) push(u.where, `리뷰 ns ${t.namespace}에 ingress 허용이 있다. 실행기 파드는 듣지 않는다`);
    for (const d of strayEgress(nps, t.kind)) push(id(d), strayWords(d));
    for (const d of missedPods(inNs, t)) push(id(d), missedWords(d));
    const olive = (component: string) => ({ "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": component });
    const wantEgress = [
      { to: [peer(sup.namespace, olive(sup.kind))], ports: tcp(SUPERVISOR_PORT) },
      { to: [peer(AUTHOR_EGRESS_NS, AUTHOR_EGRESS_LABELS)], ports: [...tcp(DIAGNOSIS_PROXY_PORT), ...tcp(DIAGNOSIS_RELEASE_PORT)] },
      { to: [peer(REVIEWER_RELAY.ns, olive(REVIEWER_RELAY.name))], ports: tcp(MODEL_RELAY_PORT) },
    ];
    const egress = nps.flatMap((d) => d.obj.spec?.egress ?? []);
    const sorted = (l: unknown[]) => l.map((x) => JSON.stringify(sortKeys(x))).sort();
    if (!same(sorted(egress), sorted(wantEgress))) push(u.where, `리뷰 ns ${t.namespace}의 egress가 감독, 작성 출구 프록시의 두 문, 자기 모델 중계가 아니다(지금 ${show(egress)})`);

    if (supDep && supCtr) for (const m of reviewerEnvProblems(supCtr)) push(`${id(supDep)} container ${SUPERVISOR_CONTAINER}`, m);

    checkModelRelay({ ...REVIEWER_RELAY, model: String(getPath(chartValues, "reviewer.relay.model")) }, t, u, get, push);

    // 문서가 없거나 거듭되면 olive-role-profile·olive-chart-targets가, JSON이 아니면 olive-role-profile이 낸다. revision도 거기서 본다.
    const cm = inNs.find((d) => d.obj.kind === "ConfigMap" && d.obj.metadata?.name === PROFILE_CONFIGMAP);
    let profile: any;
    try {
      profile = JSON.parse(cm?.obj.data?.[PROFILE_KEY]);
    } catch {}
    const wantProfile: Record<string, unknown> = { ...REVIEWER_PROFILE, inputFile: get?.("reviewer.pulls.enabled") === true ? "bundle_or_pull_request" : "bundle" };
    if (cm && isMapValue(profile)) for (const k of keysOf(profile, wantProfile)) if (k !== "revision" && !same(profile[k], wantProfile[k])) push(id(cm), `리뷰 프로필의 ${k}(${show(profile[k])})가 표의 ${show(wantProfile[k])}가 아니다`);
    const dep = inNs.find((d) => d.obj.kind === "Deployment" && d.obj.metadata?.name === t.deployment);
    const memory = (podSpec(dep?.obj ?? {})?.containers ?? []).find((c: any) => c?.name === ROLE_CONTAINER)?.resources?.limits?.memory;
    if (dep && !(memBytes(memory) >= memBytes(REVIEWER_MEMORY_MIN))) push(`${id(dep)} container ${ROLE_CONTAINER}`, `메모리 상한(${show(memory)})이 역할 프로그램의 하한 ${REVIEWER_MEMORY_MIN}보다 작다`);
    const fetch = (podSpec(dep?.obj ?? {})?.initContainers ?? []).find((c: any) => c?.name === DIAGNOSIS_FETCH);
    if (!dep || !fetch) continue;
    const env = Object.fromEntries((fetch.env ?? []).map((e: any) => [e?.name, e?.value]));
    const wantEnv = {
      HOME: "/cl",
      CLAUDE_VERSION: REVIEWER_CLAUDE_VERSION,
      CLAUDE_URL: `http://${AUTHOR_EGRESS_IP}:${DIAGNOSIS_RELEASE_PORT}${diagnosisReleasePath(REVIEWER_CLAUDE_VERSION)}`,
      CLAUDE_SHA256: get?.("author.fetch.claude.sha256"),
      CLAUDE_SIZE: String(get?.("author.fetch.claude.size")),
    };
    if (!same(env, wantEnv)) push(`${id(dep)} container ${DIAGNOSIS_FETCH}`, `fetch의 env(${show(env)})가 리뷰 역할이 받는 판 ${REVIEWER_CLAUDE_VERSION}의 표(${show(wantEnv)})와 다르다. 판은 리뷰 이미지와 함께 올리고 tools/ci/olive.ts REVIEWER_CLAUDE_VERSION을 고친다`);
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "리뷰 실행기를 켠 차트 ci 렌더가 없다. 그 문서를 확인할 수 없다");
  return out;
}

// checkReviewer와 파드 검사들이 계약을 깬 렌더를 거절하는지. 켠 ci 렌더(ci/reviewer.yaml)의 문서를 하나씩 바꾼다.
function reviewerTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const small: OliveInput = { ...base, charts: { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => d.origin === CI_REVIEWER) }, deployed: {} };
  const run = (i: OliveInput) => [
    ...checkReviewer(targets, i.charts, i.deployed),
    ...checkAuthor(targets, i.charts, i.deployed),
    ...checkExecutorSplit(targets, i.charts, i.deployed),
    ...checkRoleProfile(targets, i.charts, i.deployed),
    ...checkSandbox(i.charts[OLIVE_CHART]),
    ...checkOliveIsolation(i.charts[OLIVE_CHART], i.targets, null),
  ];
  const clean = run(small);
  if (clean.length > 0) return [`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`];
  const pick = (i: OliveInput, kind: string, ns: string, name: string) => {
    const d = i.charts[OLIVE_CHART].find((x) => x.obj.kind === kind && (nsOf(x) ?? "") === ns && x.obj.metadata?.name === name);
    if (!d) throw new Error(`${CI_REVIEWER}에 ${kind} ${ns}/${name}이 없다`);
    return d.obj;
  };
  const pod = (i: OliveInput, ns = "olive-reviewer") => pick(i, "Deployment", ns, "executor").spec.template.spec;
  const role = (i: OliveInput, ns?: string) => pod(i, ns).containers.find((c: any) => c.name === "role");
  const egressTo = (i: OliveInput, to: unknown, port: number) => pick(i, "NetworkPolicy", "olive-reviewer", "executor-to-reviewer").spec.egress.push({ to: [to], ports: tcp(port) });
  const profile = (i: OliveInput, change: (p: any) => void) => {
    const cm = pick(i, "ConfigMap", "olive-reviewer", "olive-role-profile");
    const p = JSON.parse(cm.data["profile.json"]);
    change(p);
    cm.data["profile.json"] = JSON.stringify(p);
  };
  const supervisor = (i: OliveInput) => pick(i, "Deployment", "olive-control", "supervisor").spec.template.spec.containers[0];
  const supEnv = (i: OliveInput, name: string) => supervisor(i).env.find((e: any) => e.name === name);
  const dropEnv = (i: OliveInput, prefix: string) => { supervisor(i).env = supervisor(i).env.filter((e: any) => !e.name.startsWith(prefix)); };
  const EGRESS = "리뷰 ns olive-reviewer의 egress가";
  // 위반마다 문구 하나와 맞고, 문구마다 위반이 있어야 한다.
  const cases: [string, (i: OliveInput) => void, string[]][] = [
    ["작성 역할의 보안 조합을 그대로 옮김", (i) => { role(i).securityContext = structuredClone(role(i, "olive-author").securityContext); }, ["procMount: Unmasked는", "Localhost 프로필은", "securityContext.procMount", "securityContext.seccompProfile", "securityContext.appArmorProfile"]],
    ["작성 파드의 hostUsers를 옮김", (i) => { pod(i).hostUsers = false; }, ["hostUsers: false는"]],
    ["작성의 방화벽 init을 옮김", (i) => { pod(i).initContainers.unshift(structuredClone(pod(i, "olive-author").initContainers[0])); }, ["init fetch·olive-init가 아니다", "capability NET_ADMIN를 더하지 않는다"]],
    ["ns가 작성처럼 privileged", (i) => { pick(i, "Namespace", "", "olive-reviewer").metadata.labels["pod-security.kubernetes.io/enforce"] = "privileged"; }, ["olive-reviewer에 pod-security.kubernetes.io/enforce: restricted가 없다"]],
    ["루트가 쓰기 가능", (i) => { delete role(i).securityContext.readOnlyRootFilesystem; }, ["securityContext.readOnlyRootFilesystem"]],
    ["새 권한 허용", (i) => { role(i).securityContext.allowPrivilegeEscalation = true; }, ["securityContext.allowPrivilegeEscalation", "allowPrivilegeEscalation: false가 아니다"]],
    ["역할의 uid가 제어와 같음", (i) => { role(i).securityContext.runAsUser = 65532; }, ["실효 runAsUser(65532)"]],
    ["역할의 /tmp가 디스크", (i) => { delete pod(i).volumes.find((v: any) => v.name === "role-tmp").emptyDir.medium; }, ["볼륨 role-tmp이 표의 메모리 emptyDir"]],
    ["역할의 메모리가 하한 아래", (i) => { role(i).resources.limits.memory = "767Mi"; }, ["메모리 상한(\"767Mi\")이", "ResourceQuota limits.memory"]],
    ["작성의 중계로 길을 냄", (i) => egressTo(i, peer("olive-author-relay", { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "author-relay" }), 8083), [EGRESS]],
    ["배포본 문으로 가는 길이 없음", (i) => { pick(i, "NetworkPolicy", "olive-reviewer", "executor-to-reviewer").spec.egress[0].ports.pop(); }, [EGRESS]],
    ["바깥 길의 정책이 다른 파드를 고름", (i) => { pick(i, "NetworkPolicy", "olive-reviewer", "executor-to-reviewer").spec.podSelector.matchLabels["app.kubernetes.io/component"] = "supervisor"; }, ["실행기 파드의 출구 정책이 아니다"]],
    ["파드의 라벨만 바뀜", (i) => { const s = pick(i, "Deployment", "olive-reviewer", "executor").spec; for (const l of [s.selector.matchLabels, s.template.metadata.labels]) l["app.kubernetes.io/component"] = "worker"; }, ["출구 정책이 고르는 라벨이 실행기 파드와 맞지 않는다"]],
    ["감독으로 가는 정책이 Ingress만 봄", (i) => { pick(i, "NetworkPolicy", "olive-reviewer", "executor-to-supervisor").spec.policyTypes = ["Ingress"]; }, ["실행기 파드의 출구 정책이 아니다"]],
    ["작성 출구 프록시가 배포본 문을 열지 않음", (i) => { pick(i, "NetworkPolicy", "olive-author-egress", "author-egress").spec.ingress[1].ports.pop(); }, ["와 ns olive-reviewer의 3128·3129가 아니다"]],
    ["받는 Claude Code의 판이 다름", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "CLAUDE_VERSION").value = "2.1.359"; }, ["리뷰 역할이 받는 판 2.1.358의 표"]],
    ["역할의 claude-bin 쓰기", (i) => { delete role(i).volumeMounts.find((m: any) => m.name === "claude-bin").readOnly; }, ["claude-bin을 readOnly: true로 붙이지 않았다"]],
    ["작성의 중계가 리뷰 ns에도 열림", (i) => { pick(i, "NetworkPolicy", "olive-author-relay", "author-relay").spec.ingress[0].from.push(peer("olive-reviewer", {})); }, ["중계 문서가 표와 다르다: ingress"]],
    ["리뷰 중계에 Codex 토큰", (i) => { pick(i, "ExternalSecret", "olive-reviewer-relay", "reviewer-relay-credential").spec.data[0].remoteRef.key = "CODEX_ACCESS_TOKEN"; }, ["중계 문서가 표와 다르다: data"]],
    ["리뷰 중계가 Codex의 레인", (i) => { pick(i, "Deployment", "olive-reviewer-relay", "reviewer-relay").spec.template.spec.containers[0].env[0].value = "review"; }, ["중계 문서가 표와 다르다: template"]],
    ["리뷰 중계가 작성의 모델도 받음", (i) => { pick(i, "Deployment", "olive-reviewer-relay", "reviewer-relay").spec.template.spec.containers[0].env[2].value += `,${AUTHOR_RELAY.model}`; }, ["중계 문서가 표와 다르다: template"]],
    ["프로필에 NO_PROXY", (i) => profile(i, (p) => { p.env.NO_PROXY = "10.43.0.38"; }), ["리뷰 프로필의 env"]],
    ["프로필이 묶음을 받지 않음", (i) => profile(i, (p) => { delete p.inputFile; }), ["리뷰 프로필의 inputFile"]],
    ["PR 리뷰를 켰는데 프로필은 묶음만 받음", (i) => profile(i, (p) => { p.inputFile = "bundle"; }), ['리뷰 프로필의 inputFile("bundle")가 표의 "bundle_or_pull_request"']],
    ["감독의 기대 프로필에 리뷰가 없음", (i) => { const e = supEnv(i, "OLIVE_PROFILE_REVISIONS"); const { pr_review: _, ...rest } = JSON.parse(e.value); e.value = JSON.stringify(rest); }, ["pr_review"]],
    ["자체 리뷰의 기한이 하한과 같음", (i) => { supEnv(i, "OLIVE_REVIEW_ASSIGN_DEADLINE_MS").value = "1200000"; }, ["OLIVE_REVIEW_ASSIGN_DEADLINE_MS(1200000)가 1200000보다 길지 않다"]],
    ["자체 리뷰의 예산이 하한 아래", (i) => { supEnv(i, "OLIVE_REVIEW_RUN_TOKENS").value = "99999"; }, ["OLIVE_REVIEW_RUN_TOKENS(99999)가 하한 100000보다 작다"]],
    ["PR 리뷰의 기한이 하한과 같음", (i) => { supEnv(i, "OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS").value = "1200000"; }, ["OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS(1200000)가 1200000보다 길지 않다"]],
    ["PR 리뷰의 예산이 하한 아래", (i) => { supEnv(i, "OLIVE_PULL_REVIEW_RUN_TOKENS").value = "99999"; }, ["OLIVE_PULL_REVIEW_RUN_TOKENS(99999)가 하한 100000보다 작다"]],
    ["PR 리뷰의 예산이 지수 꼴", (i) => { supEnv(i, "OLIVE_PULL_REVIEW_RUN_TOKENS").value = "1.2e+05"; }, ['OLIVE_PULL_REVIEW_RUN_TOKENS("1.2e+05")가 1~9자리 양의 정수가 아니다']],
    ["작성 없이 자체 리뷰를 배정함", (i) => dropEnv(i, "OLIVE_AUTHOR_"), ["자체 리뷰를 배정하는 감독에 작성 env"]],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(small);
    mutate(i);
    const got = run(i);
    if (!got.every((v) => match.some((m) => v.message.includes(m))) || !match.every((m) => got.some((v) => v.message.includes(m)))) bad.push(`${name}: ${show(match)} 위반만 나야 한다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  const leak = structuredClone(base);
  leak.charts[OLIVE_CHART].push({ origin: CI_AUTHOR, obj: structuredClone(pick(small, "Deployment", "olive-reviewer-relay", "reviewer-relay")) });
  if (!checkReviewer(targets, leak.charts, {}).some((v) => v.message.includes("끈 렌더에 리뷰 실행기의 문서가 남았다"))) bad.push("끈 렌더에 남은 중계를 거절하지 않았다");
  for (const key of ["enabled", "assign", "pulls.enabled", "pulls.assign"]) {
    const on = (k: string) => k === key;
    const values = { reviewer: { enabled: on("enabled"), assign: on("assign"), pulls: { enabled: on("pulls.enabled"), assign: on("pulls.assign") } } };
    const got = checkReviewer(targets, base.charts, {}, values).filter((v) => v.message.includes("기본값은 false"));
    if (got.length !== 1 || !got[0].message.startsWith(`reviewer.${key} 기본값은 false`)) bad.push(`차트 기본값 reviewer.${key} true를 그 하나로 거절하지 않았다: ${got.map(fmt).join("; ") || "통과"}`);
  }
  if (!checkReviewer(targets, { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => d.origin !== CI_REVIEWER) }, {}).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("리뷰를 켠 ci 렌더가 없는데 빈 통과로 두었다");
  // 다른 역할이거나 부탁을 받지 않는 프로필에 묶음 칸이 있으면 실행기가 82로 끝난다.
  for (const [role, over, ok] of [["pr_review", {}, true], ["pr_review", { inputFile: "bundle" }, true], ["pr_review", { inputFile: "bytes" }, false], ["pr_review", { stdin: undefined }, false], ["code_author", {}, false]] as const) {
    const got = profileProblems(JSON.stringify({ ...REVIEWER_PROFILE, role, revision: "ci-profile", ...over }), role).problems;
    if (ok ? got.length > 0 : got.length !== 1 || !got[0].startsWith("inputFile(")) bad.push(`역할 ${role}의 프로필(${show(over)})을 ${ok ? "거절했다" : "inputFile 문제 하나로 거절하지 않았다"}: ${show(got)}`);
  }

  const dir = tempDir("olive-reviewer");
  const chart = (file: string, name: string, overlay: unknown) => {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    return helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/${file}.yaml`, f]);
  };
  const [off, without] = [chart("reviewer", "off", { reviewer: { enabled: false, assign: false, pulls: { enabled: false, assign: false } } }), chart("author", "without", {})];
  // 배정만 끈 렌더: 새로 뜬 감독이 대기 리뷰를 닫고 남은 리뷰의 끝을 확인하려면 실행기, 프록시, 중계가 그대로여야 한다.
  // 함정: 실행기가 그대로여도 도는 리뷰는 남은 임대까지만 간다. 새 감독이 그 실행의 임대를 이어 주지 않는다.
  const full = chart("reviewer", "full", {});
  for (const [name, reviewer, names] of [
    ["reviewer.assign", { assign: false }, ["OLIVE_REVIEW_ASSIGN_DEADLINE_MS", "OLIVE_REVIEW_RUN_TOKENS"]],
    ["reviewer.pulls.assign", { pulls: { assign: false } }, ["OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS", "OLIVE_PULL_REVIEW_RUN_TOKENS"]],
  ] as [string, unknown, string[]][]) {
    const held = chart("reviewer", "held", { reviewer });
    const [fullDocs, heldDocs] = [full, held].map((r) => (r.ok ? parseAll(r.out) : []));
    const ctr = fullDocs.find((d: any) => d?.kind === "Deployment" && d.metadata?.namespace === "olive-control" && d.metadata?.name === "supervisor")?.spec.template.spec.containers[0];
    if (ctr) ctr.env = ctr.env.filter((e: any) => !names.includes(e.name));
    if (!full.ok || !held.ok || full.out === held.out || !same(heldDocs, fullDocs)) bad.push(`${name}만 끈 렌더가 켠 렌더에서 감독의 ${names.join("·")}만 뺀 것과 다르다`);
  }
  const edge = chart("reviewer", "edge", { reviewer: { limits: { assignDeadlineMs: 1200001, runTokens: 100000 }, pulls: { limits: { assignDeadlineMs: 1200001, runTokens: 100000 } } } });
  if (!edge.ok) bad.push(`감독이 받는 가장 작은 기한과 예산을 차트가 거절했다: ${edge.out.trim().slice(0, 400)}`);
  if (!off.ok || !without.ok || off.out !== without.out) bad.push("ci/reviewer.yaml에서 리뷰의 스위치 넷을 끈 렌더가 ci/author.yaml 렌더와 다르다(스위치 밖에 남은 문서나 두 ci 값의 다른 칸)");
  const values = mergeValues(readValues(`${OLIVE_CHART}/values.yaml`), readValues(`${OLIVE_CHART}/ci/reviewer.yaml`));
  const text = pick(small, "ConfigMap", "olive-reviewer", "olive-role-profile").data["profile.json"];
  const hash = createHash("sha256").update(text).digest("hex");
  const ann = pick(small, "Deployment", "olive-reviewer", "executor").spec.template.metadata.annotations?.["checksum/role-profile"];
  if (ann !== hash) bad.push(`리뷰 파드의 checksum/role-profile(${show(ann)})이 profile.json의 sha256(${hash})이 아니다. 프로필이 바뀌어도 실행기가 다시 뜨지 않는다`);
  const revision = [JSON.parse(text).revision, reviewerRevision(values)?.value];
  if (!same(revision, ["ci-profile", "ci-profile"])) bad.push(`리뷰 판이 ci-profile이 아니다: 렌더 ${show(revision[0])}, tools/ci/image-revision.ts reviewerRevision ${show(revision[1])}`);
  // 계정을 따로 적으면 리뷰의 중계만 옮겨 간다. 비운 것(작성의 계정)은 위의 대조 렌더가 본다.
  const moved = chart("reviewer", "own-account", { reviewer: { relay: { account: "ci-reviewer-account" } } });
  // 폴더의 목록만 견주면 작성과 리뷰의 계정이 뒤바뀌어도 같다. 그래서 store 이름마다 본다. 감독은 store가 아니라 절대 키로 계정을 고른다.
  const folders = (moved.ok ? parseAll(moved.out) : []).flatMap((d): [string, string][] => {
    const paths = d.kind === "ClusterSecretStore" ? [d.spec.provider.infisical.secretsScope.secretsPath] : d.kind === "ExternalSecret" ? d.spec.data.map((e: any) => e.remoteRef.key) : [];
    return paths.filter((p: string) => p.startsWith("/bot-accounts/")).map((p: string) => [d.metadata.name, p]);
  });
  const wantFolders = [
    ["infisical-olive-author-relay", "/bot-accounts/ci-author-account"],
    [REVIEWER_RELAY.store, "/bot-accounts/ci-reviewer-account"],
    ["olive-account-ci-account", "/bot-accounts/ci-account/CLAUDE_CODE_OAUTH_TOKEN"],
    ["olive-account-ci-account", "/bot-accounts/ci-account/TOKEN_ISSUE"],
  ];
  if (!same(folders.sort(), wantFolders)) bad.push(`리뷰의 계정만 바꾼 렌더의 계정 폴더가 표와 다르다: ${moved.ok ? show(folders) : moved.out.trim().slice(0, 400)}`);
  for (const [name, overlay, match] of [
    ["no-author", { author: { enabled: false } }, "reviewer.enabled needs author.enabled"],
    ["no-digest", { reviewer: { image: { digest: "" } } }, "reviewer.image.digest is required when reviewer.enabled is true"],
    ["no-relay-digest", { reviewer: { relay: { image: { digest: "" } } } }, "reviewer.relay.image.digest is required when reviewer.enabled is true"],
    ["no-account", { author: { relay: { account: "" } } }, "author.relay.account is required when author.enabled is true"],
    ["gpt-model", { reviewer: { relay: { model: "gpt-6.3-astra" } } }, "/reviewer/relay/model"],
    ["no-model", { reviewer: { relay: { model: "" } } }, "/reviewer/relay/model"],
    ["same-model", { author: { relay: { model: "claude-x-1" } }, reviewer: { relay: { model: "claude-x-1" } } }, "must be a different model from author.relay.model"],
    ["same-model-dated", { author: { relay: { model: "claude-x-1" } }, reviewer: { relay: { model: "claude-x-1-20260101" } } }, "must be a different model from author.relay.model"],
    ["other-revision", { reviewer: { profileRevision: "other-1" } }, "roleProfiles.pr_review.revision is other-1 but diagnosis.profileRevision is ci-profile"],
    ["no-diagnosis", { diagnosis: { enabled: false } }, "author.enabled needs diagnosis.enabled"],
    ["assign-no-reviewer", { reviewer: { enabled: false, pulls: { enabled: false, assign: false } } }, "reviewer.assign needs reviewer.enabled"],
    ["no-deadline", { reviewer: { limits: { assignDeadlineMs: "" } } }, "reviewer.limits.assignDeadlineMs is required when reviewer.assign is true"],
    ["no-run-tokens", { reviewer: { limits: { runTokens: "" } } }, "reviewer.limits.runTokens is required when reviewer.assign is true"],
    ["deadline-short", { reviewer: { limits: { assignDeadlineMs: 1200000 } } }, "reviewer.limits.assignDeadlineMs must be greater than 1200000"],
    ["run-tokens-short", { reviewer: { limits: { runTokens: 99999 } } }, "reviewer.limits.runTokens must be at least 100000"],
    ["pulls-no-reviewer", { reviewer: { enabled: false, assign: false } }, "reviewer.pulls.enabled needs reviewer.enabled"],
    ["pulls-assign-no-pulls", { reviewer: { pulls: { enabled: false } } }, "reviewer.pulls.assign needs reviewer.pulls.enabled"],
    ["pulls-no-deadline", { reviewer: { pulls: { limits: { assignDeadlineMs: "" } } } }, "reviewer.pulls.limits.assignDeadlineMs is required when reviewer.pulls.assign is true"],
    ["pulls-no-run-tokens", { reviewer: { pulls: { limits: { runTokens: "" } } } }, "reviewer.pulls.limits.runTokens is required when reviewer.pulls.assign is true"],
    ["pulls-deadline-short", { reviewer: { pulls: { limits: { assignDeadlineMs: 1200000 } } } }, "reviewer.pulls.limits.assignDeadlineMs must be greater than 1200000"],
    ["pulls-run-tokens-short", { reviewer: { pulls: { limits: { runTokens: 99999 } } } }, "reviewer.pulls.limits.runTokens must be at least 100000"],
    ["body-no-assign", { reviewer: { assign: false, bodyTools: true } }, "reviewer.bodyTools needs reviewer.assign"],
    ["body-no-author-tools", { reviewer: { bodyTools: true } }, "reviewer.bodyTools needs author.bodyTools"],
    ["pulls-body-no-assign", { reviewer: { pulls: { assign: false, bodyTools: true } } }, "reviewer.pulls.bodyTools needs reviewer.pulls.assign"],
    ["pulls-body-no-session", { reviewer: { pulls: { bodyTools: true } } }, "reviewer.pulls.bodyTools needs session.enabled"],
    ["body-no-front-door", { session: { enabled: true }, author: { bodyTools: true }, reviewer: { bodyTools: true } }, "reviewer.bodyTools needs frontDoor.live"],
    ["pulls-body-no-front-door", { session: { enabled: true }, reviewer: { pulls: { bodyTools: true } } }, "reviewer.pulls.bodyTools needs frontDoor.live"],
    ["via-workers", { workerExecutors: { enabled: ["diagnosis", "reviewer"] } }, "workerExecutors.enabled: reviewer is not the id of an executor target"],
  ] as [string, unknown, string][]) {
    const r = chart("reviewer", name, overlay);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }

  // root 배선: 클러스터 값 하나로 켜지고, 줄을 targets.yaml로 옮기지 않으면 막힌다.
  const fill = renderFill() as Record<string, any>;
  for (const k of ["author", "reviewer", "reader"]) fill[OLIVE_CHART][k].relay.image.digest = String(sandboxBotImage()).split("@")[1];
  for (const c of clusterNames()) {
    const label = `${c}에서 리뷰 실행기를 켠 root 렌더`;
    for (const [name, over, match] of [
      ["text", { author: true, reviewer: "false" }, "cluster.olive.reviewer는 true 또는 false다"],
      ["no-author", { ...oliveOff("author"), reviewer: true }, "cluster.olive.reviewer는 cluster.olive.author가 true일 때만 켠다"],
    ] as const) {
      const f = join(dir, `root-${c}-${name}.json`);
      const need = name === "text" ? { enabled: true, pki: { enabled: true }, workerExecutors: ["diagnosis"], observationRelay: true, diagnosis: true, test: { jobs: false } } : {};
      writeFileSync(f, JSON.stringify({ cluster: { olive: { ...need, ...over } } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !v.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    if (getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.enabled") !== true) continue;
    const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster: { olive: { author: true, reviewer: true }, restore: { externalSecrets: true } } } }, fill });
    if (r.violations.length > 0) {
      bad.push(`${label}가 실패했다: ${r.violations.map(fmt).join("; ")}`);
      continue;
    }
    const deployed = { [REAL]: r.docs, [FORCED]: r.docs };
    const on = (off: Record<string, unknown>) => (x: string) => (x === c ? true : off[x]);
    const got = [
      ...oliveChecks({ ...base, deployed, keySwitch: renderedKeySwitch(r.docs) }).filter((v) => ![AUTHOR_RULE, REVIEWER_RULE].includes(v.rule)),
      ...checkAuthor(targets, base.charts, deployed, undefined, on(base.author), targets),
      ...checkReviewer(targets, base.charts, deployed, undefined, on(base.reviewer), targets),
      ...checkSandbox(r.docs),
    ];
    if (got.length > 0) bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
    const unmoved = checkReviewer(targets, base.charts, deployed, undefined, on(base.reviewer), targets.filter((x) => !isReviewer(x)));
    if (unmoved.length === 0 || !unmoved.every((v) => v.message.includes("정지 명령과 경보가 이 파드를 모른다"))) bad.push(`${label}: 정지 대상에 없는 것을 거절하지 않았다(${unmoved.map(fmt).join("; ") || "통과"})`);
    bad.push(...reviewSwitchTests(base, targets, c, fill, dir));
  }
  return bad;
}

// 클러스터 c에서 리뷰의 배정과 본체 도구를 root 값으로 켠 렌더. 현관은 값 파일이 끈 때에도 서도록 켠 값을 적는다.
function reviewSwitchTests(base: OliveInput, targets: Target[], c: string, fill: Record<string, any>, dir: string): string[] {
  const bad: string[] = [];
  const trust = getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.trustBundlePem") ? {} : { trustBundlePem: CI_TRUST_PEM };
  const olive = { author: true, authorBodyTools: true, reviewer: true, sessionEgress: true, session: true, frontDoor: true, ...LIVE_FRONT_DOOR_KEYS, ...trust };
  const self = { reviewerAssign: true, reviewerRunTokens: 1500000 };
  const pulls = { pullReview: true, pullReviewAssign: true, pullReviewRunTokens: 1600000 };
  const noFrontDoor = oliveOff("frontDoor");
  for (const [name, over, match] of [
    ["assign-no-reviewer", { ...self, reviewer: false }, "cluster.olive.reviewerAssign는 cluster.olive.reviewer가 true일 때만 켠다"],
    ["no-tokens", { ...self, reviewerRunTokens: "" }, "cluster.olive.reviewerAssign를 켜려면 reviewerRunTokens"],
    ["text-tokens", { ...self, reviewerRunTokens: "100000" }, "cluster.olive.reviewerAssign를 켜려면 reviewerRunTokens"],
    ["short-tokens", { ...self, reviewerRunTokens: 99999 }, "cluster.olive.reviewerRunTokens는 100000 이상이다"],
    ["body-no-assign", { reviewerBodyTools: true }, "cluster.olive.reviewerBodyTools는 cluster.olive.reviewerAssign·authorBodyTools·frontDoor가 모두 true일 때만 켠다(지금 false, true, true)"],
    ["body-no-author-tools", { ...self, ...oliveOff("authorBodyTools"), reviewerBodyTools: true }, "authorBodyTools·frontDoor가 모두 true일 때만 켠다(지금 true, false, true)"],
    ["body-no-front-door", { ...self, ...noFrontDoor, reviewerBodyTools: true }, "authorBodyTools·frontDoor가 모두 true일 때만 켠다(지금 true, true, false)"],
    ["pulls-no-reviewer", { ...pulls, reviewer: false }, "cluster.olive.pullReview는 cluster.olive.reviewer가 true일 때만 켠다"],
    ["pulls-assign-no-pulls", { ...pulls, pullReview: false }, "cluster.olive.pullReviewAssign는 cluster.olive.pullReview가 true일 때만 켠다"],
    ["pulls-no-tokens", { ...pulls, pullReviewRunTokens: "" }, "cluster.olive.pullReviewAssign를 켜려면 pullReviewRunTokens"],
    ["pulls-short-tokens", { ...pulls, pullReviewRunTokens: 99999 }, "cluster.olive.pullReviewRunTokens는 100000 이상이다"],
    ["pulls-body-no-assign", { ...pulls, pullReviewAssign: false, pullReviewBodyTools: true }, "cluster.olive.pullReviewBodyTools는 cluster.olive.pullReviewAssign·session·frontDoor가 모두 true일 때만 켠다(지금 false, true, true)"],
    ["pulls-body-no-front-door", { ...pulls, ...noFrontDoor, pullReviewBodyTools: true }, "pullReviewAssign·session·frontDoor가 모두 true일 때만 켠다(지금 true, true, false)"],
  ] as [string, Record<string, unknown>, string][]) {
    const f = join(dir, `root-${c}-switch-${name}.json`);
    // 설명의 두 값도 끈다. 본체 쪽만 꺼진 값 파일 위에서 authorBodyTools를 켜면 다른 검사에서 먼저 멈춘다.
    writeFileSync(f, JSON.stringify({ cluster: { olive: { ...oliveOff("reviewer", "authorChangeNotesBody"), ...olive, ...over } } }));
    const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
    if (v.ok || !v.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
  }

  const command = ["/opt/olive/olive-body-init", "/run/olive/relay", "/b", "/opt/claude/claude", "65532"];
  const selfEnv = { OLIVE_REVIEW_ASSIGN_DEADLINE_MS: "1500000", OLIVE_REVIEW_RUN_TOKENS: "1500000" };
  const pullEnv = { OLIVE_PULL_REVIEW_ASSIGN_DEADLINE_MS: "1320000", OLIVE_PULL_REVIEW_RUN_TOKENS: "1600000" };
  // 계정 바꾸기는 끈다. 값 파일이 켜 두고 읽기의 차례를 비웠으면 읽기를 배정하는 렌더가 멈춘다.
  const reader = { workerExecutors: ["diagnosis", "reader"], reader: true, readerAssign: true, readerRunTokens: 200000, readerBodyTools: true, accountSwitching: false };
  for (const [name, over, wantCommand, wantEnv, wantInput, cuts] of [
    ["실행기만", {}, [...command, "author"], {}, "bundle", []],
    ["자체 리뷰의 본체 도구까지", { ...self, reviewerBodyTools: true }, [...command, "publish"], selfEnv, "bundle", [["OLIVE_REVIEW_RUN_TOKENS", "publish"]]],
    ["PR 리뷰의 본체 도구까지", { ...pulls, authorBodyTools: false, pullReviewBodyTools: true }, [...command, "pull-review"], pullEnv, "bundle_or_pull_request", [["OLIVE_PULL_REVIEW_RUN_TOKENS", "pull-review"], ["OLIVE_LIVE_FRONTDOOR", "pull-review"]]],
    ["읽기까지 모두", { ...self, ...pulls, ...reader, reviewerBodyTools: true, pullReviewBodyTools: true }, [...command, "publish", "reading", "pull-review"], { ...selfEnv, ...pullEnv }, "bundle_or_pull_request", []],
  ] as [string, Record<string, unknown>, string[], Record<string, string>, string, [string, string][]][]) {
    const label = `${c}에서 리뷰의 스위치를 ${name} 켠 root 렌더`;
    const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster: { olive: { ...olive, ...over }, restore: { externalSecrets: true } } } }, fill });
    const on = (off: Record<string, unknown>, v: unknown) => (x: string) => (x === c ? v : off[x]);
    const deployed = { [REAL]: r.docs, [FORCED]: r.docs };
    const got = r.violations.length > 0 ? r.violations : [
      ...oliveChecks({ ...base, deployed, keySwitch: renderedKeySwitch(r.docs) }).filter((v) => ![AUTHOR_RULE, REVIEWER_RULE, READER_RULE].includes(v.rule) && !isClusterValuePair(v)),
      ...checkAuthor(targets, base.charts, deployed, undefined, on(base.author, true), targets),
      ...checkReviewer(targets, base.charts, deployed, undefined, on(base.reviewer, true), targets),
      ...checkReader(targets, base.charts, deployed, undefined, on(base.reader, "reader" in over)),
      ...checkSandbox(r.docs),
    ];
    if (got.length > 0) {
      bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
      continue;
    }
    const find = (docs: Doc[], kind: string, ns: string, n: string) => docs.find((d) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART && d.obj.kind === kind && nsOf(d) === ns && d.obj.metadata?.name === n)?.obj;
    const body = (podSpec(find(r.docs, "Deployment", "olive-session", "session"))?.containers ?? []).find((x: any) => x?.name === SESSION_BODY)?.command;
    if (!same(body, wantCommand)) bad.push(`${label}: 본체 command가 ${show(body)}다(기대 ${show(wantCommand)})`);
    const env = Object.fromEntries((podSpec(find(r.docs, "Deployment", "olive-control", "supervisor"))?.containers?.[0]?.env ?? []).filter((e: any) => /^OLIVE_(PULL_)?REVIEW_/.test(e.name)).map((e: any) => [e.name, e.value]));
    if (!same(env, wantEnv)) bad.push(`${label}: 감독의 리뷰 env가 ${show(env)}다(기대 ${show(wantEnv)})`);
    const input = JSON.parse(find(r.docs, "ConfigMap", "olive-reviewer", "olive-role-profile")?.data?.["profile.json"] ?? "{}").inputFile;
    if (input !== wantInput) bad.push(`${label}: 실행기 프로필의 inputFile이 ${show(input)}다(기대 ${show(wantInput)})`);
    // 본체의 인자만 남은 렌더. 감독의 배정이나 현관을 먼저 끈 모양이다.
    for (const [gone, arg] of cuts) {
      const cut = structuredClone(r.docs);
      const s = podSpec(find(cut, "Deployment", "olive-control", "supervisor")).containers[0];
      s.env = s.env.filter((e: any) => e.name !== gone);
      const hits = checkReviewer(targets, base.charts, { [FORCED]: cut }, undefined, on(base.reviewer, true), targets);
      if (hits.length !== 1 || !hits[0].message.includes(`본체 command에 ${arg}가 있는데 감독에 ${gone}가 없다`)) bad.push(`${label}: 감독의 ${gone} 없이 남은 본체의 ${arg}를 거절하지 않았다(${hits.map(fmt).join("; ") || "통과"})`);
    }
  }
  return bad;
}

// 격리 읽기 역할의 실제 모양(values.yaml reader, templates/reader-egress.yaml·model-relays.yaml). 표는 checkAuthor처럼 차트에서 읽지 않고 글자로 적는다.
//   - 끈 렌더에는 출구 프록시 ns, 중계 ns, 중계 store가 없고 실행기 ns의 길은 감독뿐이다. 실행기는 workerExecutors가 켜므로 끈 렌더에도 있을 수 있다.
//   - 켠 렌더의 길은 감독, 자기 출구 프록시의 두 문, 자기 중계뿐이다. 다른 역할의 중계나 프록시로 가는 길이 있으면 남의 글을 읽은 역할이 그 자격과 이름에 닿는다.
//   - 프로필에는 진짜 자격도 NO_PROXY도 없다(칸까지 표와 같다). 중계는 checkModelRelay가 본다.
//   - 본체의 읽기 도구(command의 reading)는 감독에 읽기 env 둘이 있을 때만 있다. 본체만 켜면 읽을 수 있다고 말하고 늘 거절당한다.
//   - 감독은 읽기 env의 기한이 READER_DEADLINE_MIN_MS보다 짧거나 예산이 READER_RUN_TOKENS_MIN보다 작거나 꼴이 틀리거나 진단 env가 없으면 91로 끝난다(ukyi-app/olive
//     src/supervisor/runtime/reader-assign.ts). 이름이 빠진 것과 값 파일과의 차이, 대상 표는 olive-supervisor-env가 본다.
// 파드의 모양은 olive-executor-split(진단과 같은 표)이, 작성에만 허용한 완화가 이 파드로 오지 않는지는 policy.ts checkSandbox와 checkOliveIsolation이 본다.
const READER_RULE = "olive-reader";
const READER_EGRESS_HOSTS = ["api.github.com"];
const READER_EGRESS_IP = "10.43.0.39";
const READER_EGRESS_LABELS = { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "reader-egress" };
// model은 역할 프로그램이 부르는 모델이다(ukyi-app/olive src/diagnosis/limits.ts). 중계의 허용 목록이 다르면 모든 실행이 403이다.
const READER_RELAY: ModelRelay = { id: "reader", ns: READER_RELAY_NS, name: READER_RELAY_NAME, ip: "10.43.0.42", store: "infisical-olive-reader-relay", secret: "reader-relay-credential", key: "CLAUDE_CODE_OAUTH_TOKEN", lane: "task", model: "claude-sonnet-5-6" };
// 역할 프로그램이 받는 판(ukyi-app/olive src/reader/claude.ts CLAUDE_VERSION).
const READER_CLAUDE_VERSION = "2.1.358";
const READER_PROFILE = {
  role: "isolated_reader",
  program: "/opt/olive/olive-reader",
  argv: ["/opt/claude/claude", "/tmp/reader"],
  cwd: "/tmp",
  env: { OLIVE_READER_AUTH: "subscription", OLIVE_MODEL_RELAY_URL: `http://${READER_RELAY.ip}:${MODEL_RELAY_PORT}`, HTTPS_PROXY: `http://${READER_EGRESS_IP}:${DIAGNOSIS_PROXY_PORT}` },
  credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  stdin: "brief",
};
const READER_DEADLINE_MIN_MS = 420_000;
// 역할 프로그램이 실행 하나에 쓰는 고정 상한이다. 예산이 이보다 작으면 허락한 것보다 많이 쓸 수 있다.
const READER_RUN_TOKENS_MIN = 200_000;
function readerEnvProblems(ctr: any): string[] {
  const out: string[] = [];
  for (const name of Object.keys(READER_ENV_VALUES)) {
    const v = plainOne(envOf(ctr, name));
    if (v === undefined) continue;
    if (!/^[1-9][0-9]{0,8}$/.test(v)) out.push(`${name}(${show(v)})가 1~9자리 양의 정수가 아니다`);
    else if (name === "OLIVE_READER_ASSIGN_DEADLINE_MS" && Number(v) < READER_DEADLINE_MIN_MS) out.push(`배정 기한(${v})이 감독이 받는 하한 ${READER_DEADLINE_MIN_MS}보다 짧다`);
    else if (name === "OLIVE_READER_RUN_TOKENS" && Number(v) < READER_RUN_TOKENS_MIN) out.push(`토큰 예산(${v})이 역할 프로그램의 고정 상한 ${READER_RUN_TOKENS_MIN}보다 작다`);
  }
  if (Object.keys(DIAGNOSIS_ENV_VALUES).every((name) => envOf(ctr, name).length === 0)) out.push("읽기를 켠 감독에 진단 env(OLIVE_DIAGNOSIS_*)가 없다. 감독이 91로 끝난다");
  return out;
}
const readerClusterValue = (c: string) => getPath(loadValues(readText(`platform/root/values-${c}.yaml`)), "cluster.olive.reader");

export function checkReader(
  targets: Target[],
  charts: Record<string, Doc[]>,
  deployed: Record<string, Doc[]>,
  chartValues: unknown = loadValues(readText(`${OLIVE_CHART}/values.yaml`)),
  clusterValue: (c: string) => unknown = readerClusterValue,
): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: READER_RULE, where, message });
  for (const key of ["reader.enabled", "reader.assign"]) {
    const def = getPath(chartValues, key);
    if (def !== false) push(`${OLIVE_CHART}/values.yaml`, `${key} 기본값은 false다(지금 ${show(def)}). root가 넘기지 않는 클러스터가 모두 읽기 역할을 켠다`);
  }
  const t = targets.find((x) => x.declaredBy === OLIVE_CHART && x.kind === EXECUTOR_KIND && x.role === "isolated_reader");
  const sup = targets.find((x) => x.declaredBy === OLIVE_CHART && x.kind === "supervisor");
  if (!t || !sup) return out;
  let onInCi = 0;
  for (const u of sessionEgressUnits(charts, deployed)) {
    const get = u.cluster === undefined ? renderValues(u.where, deployed)?.get : clusterValues(u.cluster, deployed, u.variant ?? "");
    // 소유 Application이 없어 값을 읽지 못한 렌더는 olive-owner·olive-ignore-differences가 낸다.
    if (get === undefined && u.olive.length > 0) continue;
    const on = get?.("reader.enabled") === true;
    const px: EgressProxy = {
      ns: READER_EGRESS_NS,
      name: READER_EGRESS_NAME,
      hosts: READER_EGRESS_HOSTS,
      why: "역할 컨테이너가 이 문으로 나간다. 모델은 중계로만 부른다. 더 여는 것은 관리자 결정이다",
      client: { what: "읽기 실행기", namespace: t.namespace, kind: t.kind },
      release: { host: DIAGNOSIS_RELEASE_HOST, path: diagnosisReleasePath(READER_CLAUDE_VERSION) },
    };
    const proxy = egressProxyDocs(px, u, push);
    if (u.cluster !== undefined && (clusterValue(u.cluster) === true) !== on) {
      push(u.where, `olive Application이 받은 reader.enabled(${show(get?.("reader.enabled"))})가 클러스터 값 cluster.olive.reader(${show(clusterValue(u.cluster))})와 맞지 않는다. root는 그 값이 true일 때만 넘긴다`);
    }
    // 감독 Deployment가 없거나 거듭되면 olive-chart-targets·olive-executor-split이 낸다.
    const supDep = u.olive.find((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    const supCtr = (podSpec(supDep?.obj ?? {})?.containers ?? []).find((c: any) => c?.name === SUPERVISOR_CONTAINER);
    for (const d of u.olive.filter((x) => x.obj.kind === "Deployment")) {
      const body = (podSpec(d.obj)?.containers ?? []).find((c: any) => c?.name === SESSION_BODY);
      const missing = Object.keys(READER_ENV_VALUES).filter((name) => plainOne(envOf(supCtr ?? {}, name)) === undefined);
      if ((body?.command ?? []).includes("reading") && missing.length > 0) push(id(d), `본체 command에 reading이 있는데 감독에 ${missing.join("·")}가 없다. 본체가 읽을 수 있다고 말하고 늘 거절당한다`);
    }
    const inNs = u.others.filter((d) => nsOf(d) === t.namespace);
    const nps = inNs.filter((d) => d.obj.kind === "NetworkPolicy");
    const olive = (component: string) => ({ "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": component });
    if (on || nps.length > 0) {
      if (nps.filter((d) => same(d.obj.spec, DENY_ALL_SPEC)).length !== 1) push(u.where, `읽기 ns ${t.namespace}에 전체 거부 정책이 하나가 아니다`);
      if (nps.some((d) => (d.obj.spec?.ingress ?? []).length > 0)) push(u.where, `읽기 ns ${t.namespace}에 ingress 허용이 있다. 실행기 파드는 듣지 않는다`);
      for (const d of strayEgress(nps, t.kind)) push(id(d), strayWords(d));
      for (const d of missedPods(inNs, t)) push(id(d), missedWords(d));
      const wantEgress = [
        { to: [peer(sup.namespace, olive(sup.kind))], ports: tcp(SUPERVISOR_PORT) },
        ...(on
          ? [
              { to: [peer(READER_EGRESS_NS, READER_EGRESS_LABELS)], ports: [...tcp(DIAGNOSIS_PROXY_PORT), ...tcp(DIAGNOSIS_RELEASE_PORT)] },
              { to: [peer(READER_RELAY_NS, olive(READER_RELAY_NAME))], ports: tcp(MODEL_RELAY_PORT) },
            ]
          : []),
      ];
      const egress = nps.flatMap((d) => d.obj.spec?.egress ?? []);
      const sorted = (l: unknown[]) => l.map((x) => JSON.stringify(sortKeys(x))).sort();
      if (!same(sorted(egress), sorted(wantEgress))) push(u.where, `읽기 ns ${t.namespace}의 egress가 ${on ? "감독, 자기 출구 프록시의 두 문, 자기 모델 중계" : "감독 하나"}가 아니다(지금 ${show(egress)})`);
    }
    if (!on) {
      const left = [...new Set([...proxy, ...relayDocsOf(READER_RELAY, u)])];
      if (left.length > 0) push(u.where, `끈 렌더에 읽기 역할의 문서가 남았다: ${left.map(id).join(", ")}`);
      continue;
    }
    if (u.cluster === undefined) onInCi++;

    if (supDep && supCtr) for (const m of readerEnvProblems(supCtr)) push(`${id(supDep)} container ${SUPERVISOR_CONTAINER}`, m);

    const svc = proxy.find((d) => d.obj.kind === "Service");
    const ports = [{ name: "proxy", port: DIAGNOSIS_PROXY_PORT, targetPort: "proxy", protocol: "TCP" }, { name: "release", port: DIAGNOSIS_RELEASE_PORT, targetPort: "release", protocol: "TCP" }];
    if (proxy.length === 0) push(u.where, "읽기를 켠 렌더에 출구 프록시가 없다");
    if (svc && !same(svc.obj.spec, { type: "ClusterIP", clusterIP: READER_EGRESS_IP, selector: READER_EGRESS_LABELS, ports })) push(id(svc), `출구 Service가 ${READER_EGRESS_IP}의 두 문(${DIAGNOSIS_PROXY_PORT}·${DIAGNOSIS_RELEASE_PORT})이 아니다(지금 ${show(svc.obj.spec)})`);
    checkModelRelay(READER_RELAY, t, u, get, push);

    // 문서가 없거나 거듭되거나 JSON이 아니면 olive-role-profile·olive-executor-split이 낸다. revision도 거기서 본다.
    const cm = inNs.find((d) => d.obj.kind === "ConfigMap" && d.obj.metadata?.name === PROFILE_CONFIGMAP);
    let profile: any;
    try {
      profile = JSON.parse(cm?.obj.data?.[PROFILE_KEY]);
    } catch {}
    const wantProfile: Record<string, unknown> = READER_PROFILE;
    if (cm && isMapValue(profile)) for (const k of keysOf(profile, wantProfile)) if (k !== "revision" && !same(profile[k], wantProfile[k])) push(id(cm), `읽기 프로필의 ${k}(${show(profile[k])})가 표의 ${show(wantProfile[k])}가 아니다`);
    const dep = inNs.find((d) => d.obj.kind === "Deployment" && d.obj.metadata?.name === t.deployment);
    const fetch = (podSpec(dep?.obj ?? {})?.initContainers ?? []).find((c: any) => c?.name === DIAGNOSIS_FETCH);
    if (!dep || !fetch) continue;
    const env = Object.fromEntries((fetch.env ?? []).map((e: any) => [e?.name, e?.value]));
    const wantEnv = {
      HOME: "/cl",
      CLAUDE_VERSION: READER_CLAUDE_VERSION,
      CLAUDE_URL: `http://${READER_EGRESS_IP}:${DIAGNOSIS_RELEASE_PORT}${diagnosisReleasePath(READER_CLAUDE_VERSION)}`,
      CLAUDE_SHA256: get?.("reader.fetch.claude.sha256"),
      CLAUDE_SIZE: String(get?.("reader.fetch.claude.size")),
    };
    if (!same(env, wantEnv)) push(`${id(dep)} container ${DIAGNOSIS_FETCH}`, `fetch의 env(${show(env)})가 읽기 역할이 받는 판 ${READER_CLAUDE_VERSION}의 표(${show(wantEnv)})와 다르다. 판은 읽기 이미지와 함께 올리고 tools/ci/olive.ts READER_CLAUDE_VERSION을 고친다`);
  }
  if (onInCi === 0) push(`${OLIVE_CHART}/ci`, "읽기 역할을 켠 차트 ci 렌더가 없다. 그 문서를 확인할 수 없다");
  return out;
}

// checkReader와 파드 검사들이 계약을 깬 렌더를 거절하는지. 켠 ci 렌더(ci/reader.yaml)의 문서를 하나씩 바꾼다. 보안 칸과 마운트를 하나씩 깨는 것은
// 같은 표를 쓰는 diagnosisTests가 하고, 여기서는 그 표가 이 파드에 걸리는지만 본다.
function readerTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const small: OliveInput = { ...base, charts: { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => d.origin === CI_READER) }, deployed: {} };
  const run = (i: OliveInput) => [
    ...checkReader(targets, i.charts, i.deployed),
    ...checkExecutorSplit(targets, i.charts, i.deployed),
    ...checkRoleProfile(targets, i.charts, i.deployed),
    ...checkSandbox(i.charts[OLIVE_CHART]),
    ...checkOliveIsolation(i.charts[OLIVE_CHART], i.targets, null),
  ];
  const clean = run(small);
  if (clean.length > 0) return [`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`];
  const pick = (i: OliveInput, kind: string, ns: string, name: string) => {
    const d = i.charts[OLIVE_CHART].find((x) => x.obj.kind === kind && (nsOf(x) ?? "") === ns && x.obj.metadata?.name === name);
    if (!d) throw new Error(`${CI_READER}에 ${kind} ${ns}/${name}이 없다`);
    return d.obj;
  };
  const pod = (i: OliveInput) => pick(i, "Deployment", "olive-reader", "executor").spec.template.spec;
  const role = (i: OliveInput) => pod(i).containers.find((c: any) => c.name === "role");
  const egressTo = (i: OliveInput, to: unknown, ports: unknown) => pick(i, "NetworkPolicy", "olive-reader", "executor-to-reader").spec.egress.push({ to: [to], ports });
  const olive = (component: string) => ({ "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": component });
  const profile = (i: OliveInput, change: (p: any) => void) => {
    const cm = pick(i, "ConfigMap", "olive-reader", "olive-role-profile");
    const p = JSON.parse(cm.data["profile.json"]);
    change(p);
    cm.data["profile.json"] = JSON.stringify(p);
  };
  const envoy = (i: OliveInput, from: string, to: string) => { const cm = pick(i, "ConfigMap", "olive-reader-egress", "reader-egress"); cm.data["envoy.yaml"] = cm.data["envoy.yaml"].replaceAll(from, () => to); };
  const supEnv = (i: OliveInput, name: string) => pick(i, "Deployment", "olive-control", "supervisor").spec.template.spec.containers[0].env.find((e: any) => e.name === name);
  const EGRESS = "읽기 ns olive-reader의 egress가";
  // 위반마다 문구 하나와 맞고, 문구마다 위반이 있어야 한다.
  const cases: [string, (i: OliveInput) => void, string[]][] = [
    ["터널 문이 다른 이름도 엶", (i) => { envoy(i, '["api.github.com:443"]', '["api.github.com:443", "codeload.github.com:443"]'); envoy(i, '["api.github.com"]', '["api.github.com", "codeload.github.com"]'); }, ["CONNECT 허용 이름이", "SNI 허용 이름"]],
    ["출구 프록시가 진단 실행기에도 열림", (i) => { pick(i, "NetworkPolicy", "olive-reader-egress", "reader-egress").spec.ingress[0].from.push(peer("olive-diagnosis", olive("executor"))); }, ["ingress가 읽기 실행기"]],
    ["작성의 중계로 길을 냄", (i) => egressTo(i, peer("olive-author-relay", olive("author-relay")), tcp(8083)), [EGRESS]],
    ["진단의 출구로 길을 냄", (i) => egressTo(i, peer("olive-diagnosis-egress", olive("diagnosis-egress")), tcp(3128)), [EGRESS]],
    ["DNS를 엶", (i) => egressTo(i, peer("kube-system", { "k8s-app": "kube-dns" }), [{ protocol: "UDP", port: 53 }]), [EGRESS]],
    ["바깥 길의 정책이 다른 파드를 고름", (i) => { pick(i, "NetworkPolicy", "olive-reader", "executor-to-reader").spec.podSelector.matchLabels["app.kubernetes.io/component"] = "supervisor"; }, ["실행기 파드의 출구 정책이 아니다"]],
    ["읽기의 중계가 작성 ns에도 열림", (i) => { pick(i, "NetworkPolicy", "olive-reader-relay", "reader-relay").spec.ingress[0].from.push(peer("olive-author", {})); }, ["중계 문서가 표와 다르다: ingress"]],
    ["중계가 다른 모델도 받음", (i) => { pick(i, "Deployment", "olive-reader-relay", "reader-relay").spec.template.spec.containers[0].env[2].value = "claude-sonnet-5-6,claude-opus-5-5"; }, ["중계 문서가 표와 다르다: template"]],
    ["중계 store가 실행기 ns에도 열림", (i) => { pick(i, "ClusterSecretStore", "", "infisical-olive-reader-relay").spec.conditions[0].namespaces.push("olive-reader"); }, ["중계 store"]],
    ["역할 env에 진짜 자격", (i) => { role(i).env = [...(role(i).env ?? []), { name: "CLAUDE_CODE_OAUTH_TOKEN", valueFrom: { secretKeyRef: { name: "reader-relay-credential", key: "CLAUDE_CODE_OAUTH_TOKEN" } } }]; }, ["env CLAUDE_CODE_OAUTH_TOKEN"]],
    ["프로필에 NO_PROXY", (i) => profile(i, (p) => { p.env.NO_PROXY = "10.43.0.42"; }), ["읽기 프로필의 env"]],
    ["프로필에 빈 NO_PROXY", (i) => profile(i, (p) => { p.env.NO_PROXY = ""; }), ["읽기 프로필의 env"]],
    ["프로필이 작성의 중계를 부름", (i) => profile(i, (p) => { p.env.OLIVE_MODEL_RELAY_URL = "http://10.43.0.37:8083"; }), ["읽기 프로필의 env"]],
    ["프로필의 판이 진단과 다름", (i) => profile(i, (p) => { p.revision = "other-1"; }), ["OLIVE_PROFILE_REVISIONS의 isolated_reader("]],
    ["받는 Claude Code의 판이 다름", (i) => { pod(i).initContainers.find((c: any) => c.name === "fetch").env.find((e: any) => e.name === "CLAUDE_VERSION").value = "2.1.359"; }, ["fetch의 env"]],
    ["역할의 claude-bin 쓰기", (i) => { delete role(i).volumeMounts.find((m: any) => m.name === "claude-bin").readOnly; }, ["claude-bin을 readOnly: true로 붙이지 않았다"]],
    ["작성처럼 hostUsers를 끔", (i) => { pod(i).hostUsers = false; }, ["hostUsers: false는"]],
    ["배정 기한이 하한 아래", (i) => { supEnv(i, "OLIVE_READER_ASSIGN_DEADLINE_MS").value = "419999"; }, ["배정 기한(419999)이 감독이 받는 하한 420000보다 짧다"]],
    ["예산이 고정 상한 아래", (i) => { supEnv(i, "OLIVE_READER_RUN_TOKENS").value = "199999"; }, ["토큰 예산(199999)이 역할 프로그램의 고정 상한 200000보다 작다"]],
    ["예산이 지수 꼴", (i) => { supEnv(i, "OLIVE_READER_RUN_TOKENS").value = "2e+05"; }, ['OLIVE_READER_RUN_TOKENS("2e+05")가 1~9자리 양의 정수가 아니다']],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(small);
    mutate(i);
    const got = run(i);
    if (!got.every((v) => match.some((m) => v.message.includes(m))) || !match.every((m) => got.some((v) => v.message.includes(m)))) bad.push(`${name}: ${show(match)} 위반만 나야 한다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  // 출처를 적지 않은 fixture의 edit가 켠 읽기 파드를 고르는지. 마운트 목록을 통째로 바꾸는 것만 건너뛴다(docPicked).
  for (const [name, set, picked] of [["이미지", { image: "ci" }, true], ["마운트 목록", { volumeMounts: [] }, false]] as const) {
    const err = applyPatch(structuredClone(small), [{ in: "chart", select: { kind: "Deployment", namespace: "olive-reader", name: "executor" }, edit: { "spec.template.spec.containers": { match: { name: "role" }, set } } }]);
    if ((err === undefined) !== picked) bad.push(`${name}를 바꾸는 edit가 켠 읽기 파드를 ${picked ? "건너뛰었다" : "골랐다"}(${err ?? "오류 없음"})`);
  }
  // 끈 렌더(ci/diagnosis.yaml)에 켠 렌더의 중계나 길이 남은 모양.
  for (const [kind, ns, name, match] of [["Deployment", "olive-reader-relay", "reader-relay", "끈 렌더에 읽기 역할의 문서가 남았다"], ["NetworkPolicy", "olive-reader", "executor-to-reader", "egress가 감독 하나가 아니다"]] as const) {
    const leak = checkReader(targets, { ...base.charts, [OLIVE_CHART]: [...base.charts[OLIVE_CHART], { origin: CI_DIAGNOSIS, obj: pick(small, kind, ns, name) }] }, {});
    if (leak.length !== 1 || !leak[0].message.includes(match)) bad.push(`끈 렌더에 남은 ${ns}/${name}를 "${match}" 하나로 거절하지 않았다: ${leak.map(fmt).join("; ") || "없음"}`);
  }
  for (const [key, values] of [["reader.enabled", { enabled: true, assign: false }], ["reader.assign", { enabled: false, assign: true }]] as const) {
    if (!checkReader(targets, base.charts, {}, { reader: values }).some((v) => v.message.includes(`${key} 기본값은 false`))) bad.push(`차트 기본값 ${key} true를 거절하지 않았다`);
  }
  if (!checkReader(targets, { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => d.origin !== CI_READER) }, {}).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("읽기를 켠 ci 렌더가 없는데 빈 통과로 두었다");

  const dir = tempDir("olive-reader");
  const chart = (file: string, name: string, overlay: unknown) => {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    return helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/${file}.yaml`, f]);
  };
  const [off, without] = [chart("reader", "off", { reader: { enabled: false, assign: false } }), chart("diagnosis", "without", {})];
  if (!off.ok || !without.ok || off.out !== without.out) bad.push("ci/reader.yaml에서 reader.enabled와 reader.assign을 끈 렌더가 ci/diagnosis.yaml 렌더와 다르다(스위치 밖에 남은 문서나 두 ci 값의 다른 칸)");
  // 배정만 끈 렌더: 새로 뜬 감독이 대기 읽기를 닫고 도는 읽기의 끝을 확인하려면 실행기, 프록시, 중계가 그대로여야 한다. 그대로여도 새 감독은 앞 실행의
  // 임대를 이어 주지 않아, 남은 임대 안에 끝나지 않은 읽기는 실패한다.
  const [full, held] = [chart("reader", "full", {}), chart("reader", "no-assign", { reader: { assign: false } })];
  const [fullDocs, heldDocs] = [full, held].map((r) => (r.ok ? parseAll(r.out) : []));
  const supervisorCtr = fullDocs.find((d: any) => d?.kind === "Deployment" && d.metadata?.namespace === "olive-control" && d.metadata?.name === "supervisor")?.spec.template.spec.containers[0];
  if (supervisorCtr) supervisorCtr.env = supervisorCtr.env.filter((e: any) => !["OLIVE_READER_ASSIGN_DEADLINE_MS", "OLIVE_READER_RUN_TOKENS"].includes(e.name));
  if (!full.ok || !held.ok || full.out === held.out || !same(heldDocs, fullDocs)) bad.push("reader.assign만 끈 렌더가 켠 렌더에서 감독의 OLIVE_READER_* 둘만 뺀 것과 다르다");
  const values = mergeValues(loadValues(readText(`${OLIVE_CHART}/values.yaml`)), loadValues(readText(`${OLIVE_CHART}/ci/reader.yaml`)));
  const revision = [JSON.parse(pick(small, "ConfigMap", "olive-reader", "olive-role-profile").data["profile.json"]).revision, readerRevision(values)?.value];
  if (!same(revision, ["ci-profile", "ci-profile"])) bad.push(`읽기 판이 ci-profile이 아니다: 렌더 ${show(revision[0])}, tools/ci/image-revision.ts readerRevision ${show(revision[1])}`);
  for (const [name, overlay, match] of [
    ["no-diagnosis", { diagnosis: { enabled: false } }, "reader.enabled needs diagnosis.enabled"],
    ["no-executor", { workerExecutors: { enabled: ["diagnosis"] } }, "reader.enabled needs the executor reader in workerExecutors.enabled"],
    ["no-digest", { reader: { image: { digest: "" } } }, "reader.image.digest is required when reader.enabled is true"],
    ["no-relay-digest", { reader: { relay: { image: { digest: "" } } } }, "reader.relay.image.digest is required when reader.enabled is true"],
    ["no-account", { reader: { relay: { account: "" } } }, "reader.relay.account is required when reader.enabled is true"],
    ["no-run-tokens", { reader: { limits: { runTokens: "" } } }, "reader.limits.runTokens is required when reader.assign is true"],
    ["run-tokens-short", { reader: { limits: { runTokens: 199999 } } }, "reader.limits.runTokens must be at least 200000"],
    ["deadline-short", { reader: { limits: { assignDeadlineMs: 419999 } } }, "reader.limits.assignDeadlineMs must be at least 420000"],
    ["same-port", { reader: { egress: { releasePort: 3128 } } }, "reader.egress.port and reader.egress.releasePort must differ"],
    ["other-revision", { reader: { profileRevision: "other-1" } }, "roleProfiles.isolated_reader.revision is other-1 but diagnosis.profileRevision is ci-profile"],
    ["assign-no-reader", { reader: { enabled: false } }, "reader.assign needs reader.enabled"],
    ["body-no-assign", { reader: { assign: false, bodyTools: true } }, "reader.bodyTools needs reader.assign"],
    ["body-no-session", { reader: { bodyTools: true } }, "reader.bodyTools needs session.enabled"],
  ] as [string, unknown, string][]) {
    const r = chart("reader", name, overlay);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }

  // root 배선: 작성을 끈 채 클러스터 값으로 켜지고, 전제가 빠지면 root가 멈춘다.
  const fill = renderFill() as Record<string, any>;
  for (const k of ["author", "reader"]) fill[OLIVE_CHART][k].relay.image.digest = String(sandboxBotImage()).split("@")[1];
  const command = ["/opt/olive/olive-body-init", "/run/olive/relay", "/b", "/opt/claude/claude", "65532"];
  for (const c of clusterNames()) {
    if (getPath(loadValues(readText(`platform/root/values-${c}.yaml`)), "cluster.olive.enabled") !== true) continue;
    // 계정 바꾸기는 끈다. 값 파일이 켜 두고 읽기의 차례를 비웠으면 읽기를 배정하는 렌더가 멈춘다.
    const olive = { workerExecutors: ["diagnosis", "reader"], sessionEgress: true, session: true, reader: true, readerAssign: true, readerRunTokens: 1500000, accountSwitching: false };
    for (const [name, over, match] of [
      ["no-diagnosis", { ...oliveOff("author"), diagnosis: false }, "cluster.olive.reader는 cluster.olive.diagnosis와 pki.enabled가 true일 때만 켠다"],
      ["no-executor", { workerExecutors: ["diagnosis"] }, "cluster.olive.reader는 workerExecutors에 reader가 있을 때만 켠다"],
      ["no-tokens", { readerRunTokens: "" }, "cluster.olive.readerAssign를 켜려면 readerRunTokens"],
      ["text-tokens", { readerRunTokens: "200000" }, "cluster.olive.readerAssign를 켜려면 readerRunTokens"],
      ["short-tokens", { readerRunTokens: 199999 }, "cluster.olive.readerRunTokens는 200000 이상이다"],
      ["assign-no-reader", { reader: false }, "cluster.olive.readerAssign는 cluster.olive.reader가 true일 때만 켠다"],
      ["body-no-assign", { readerAssign: false, readerBodyTools: true }, "cluster.olive.readerBodyTools는 cluster.olive.readerAssign·session이 모두 true일 때만 켠다"],
    ] as const) {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: { ...olive, ...over } } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !v.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    for (const [name, over, wantCommand] of [
      ["배정을 끈 읽기만", { readerAssign: false }, command],
      ["읽기만", {}, command],
      ["본체의 읽기 도구까지", { readerBodyTools: true }, [...command, "reading"]],
      ["작성과 두 본체 도구까지", { author: true, authorBodyTools: true, readerBodyTools: true }, [...command, "author", "reading"]],
    ] as [string, Record<string, unknown>, string[]][]) {
      const label = `${c}에서 ${name} 켠 root 렌더`;
      const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster: { olive: { ...olive, ...over }, restore: { externalSecrets: true } } } }, fill });
      const deployed = { [REAL]: r.docs, [FORCED]: r.docs };
      const on = (off: Record<string, unknown>, v: unknown) => (x: string) => (x === c ? v : off[x]);
      const checked = (docs: Doc[]) => {
        const d = { [REAL]: r.docs, [FORCED]: docs };
        return [
          ...oliveChecks({ ...base, deployed: d, keySwitch: renderedKeySwitch(docs) }).filter((v) => ![AUTHOR_RULE, READER_RULE].includes(v.rule) && !isClusterValuePair(v)),
          ...checkAuthor(targets, base.charts, d, undefined, on(base.author, over.author === true), targets),
          ...checkReader(targets, base.charts, d, undefined, on(base.reader, true)),
          ...checkSandbox(docs),
        ];
      };
      const got = r.violations.length > 0 ? r.violations : checked(deployed[FORCED]);
      if (got.length > 0) {
        bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
        continue;
      }
      const own = (d: Doc) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART;
      const body = (podSpec(r.docs.find((d) => own(d) && d.obj.kind === "Deployment" && nsOf(d) === "olive-session")?.obj)?.containers ?? []).find((x: any) => x?.name === SESSION_BODY)?.command;
      if (!same(body, wantCommand)) bad.push(`${label}: 본체 command가 ${show(body)}다(기대 ${show(wantCommand)})`);
      const supervisor = podSpec(r.docs.find((d) => own(d) && d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor")?.obj)?.containers?.[0];
      const readerEnv = (supervisor?.env ?? []).map((e: any) => e.name).filter((n: string) => n.startsWith("OLIVE_READER_"));
      const wantEnv = over.readerAssign === false ? [] : ["OLIVE_READER_ASSIGN_DEADLINE_MS", "OLIVE_READER_RUN_TOKENS"];
      if (!same(readerEnv, wantEnv)) bad.push(`${label}: 감독의 읽기 env가 ${show(readerEnv)}다(기대 ${show(wantEnv)})`);
      if (name === "본체의 읽기 도구까지") {
        const cut = structuredClone(r.docs);
        const s = cut.find((d) => own(d) && d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor")!.obj.spec.template.spec.containers[0];
        s.env = s.env.filter((e: any) => e.name !== "OLIVE_READER_RUN_TOKENS");
        const hits = checkReader(targets, base.charts, { [FORCED]: cut }, undefined, on(base.reader, true));
        if (hits.length !== 1 || !hits[0].message.includes("본체 command에 reading이 있는데 감독에 OLIVE_READER_RUN_TOKENS가 없다")) bad.push(`${label}: 감독 env 없이 남은 본체의 reading을 거절하지 않았다(${hits.map(fmt).join("; ") || "통과"})`);
      }
      if (name !== "읽기만") continue;
      // 중계의 구독 토큰을 역할 ns로 옮긴 렌더. 역할에 진짜 자격이 닿는 길이다.
      const docs = structuredClone(r.docs);
      const es = structuredClone(docs.find((d) => own(d) && d.obj.kind === "ExternalSecret" && d.obj.metadata?.name === READER_RELAY.secret));
      if (!es) throw new Error(`${label}에 중계의 ExternalSecret이 없다`);
      es.obj.metadata.namespace = "olive-reader";
      docs.push(es);
      const hits = checked(docs);
      if (hits.length !== 1 || hits[0].rule !== "olive-executor-key" || !hits[0].message.includes(`실행기 ns olive-reader의 ExternalSecret(target "${READER_RELAY.secret}")은 허용 목록 밖이다`)) bad.push(`${label}: 읽기 ns로 옮긴 중계의 자격을 거절하지 않았다(${hits.map(fmt).join("; ") || "통과"})`);
    }
  }
  return bad;
}

// 클러스터 c의 cluster.olive를 olive로 덮은 root 렌더가 올리브의 검사를 모두 지나는지 보고, 그 문서를 낸다. 검사에 걸리면 그 글이다.
function checkedRender(base: OliveInput, c: string, given: Record<string, unknown>): Doc[] | string {
  const targets = targetList(base.targets);
  const fill = renderFill() as Record<string, any>;
  for (const k of ["author", "reviewer", "reader"]) fill[OLIVE_CHART][k].relay.image.digest = String(sandboxBotImage()).split("@")[1];
  const olive = { ...given } as Record<string, any>;
  if (olive.reader === false && Array.isArray(olive.workerExecutors)) olive.workerExecutors = olive.workerExecutors.filter((id: string) => id !== "reader");
  const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { [c]: { cluster: { olive, restore: { externalSecrets: true } } } }, fill });
  const on = (was: Record<string, unknown>, v: unknown) => (x: string) => (x === c ? v : was[x]);
  if (r.violations.length === 0) fillSwitchEnv(r.docs, c);
  const deployed = { [REAL]: r.docs, [FORCED]: r.docs };
  const got = r.violations.length > 0 ? r.violations : [
    ...oliveChecks({ ...base, deployed, keySwitch: renderedKeySwitch(r.docs) }).filter((v) => ![AUTHOR_RULE, REVIEWER_RULE, READER_RULE].includes(v.rule) && !isClusterValuePair(v)),
    ...checkAuthor(targets, base.charts, deployed, undefined, on(base.author, olive.author), targets),
    ...checkReviewer(targets, base.charts, deployed, undefined, on(base.reviewer, olive.reviewer), targets),
    ...checkReader(targets, base.charts, deployed, undefined, on(base.reader, olive.reader)),
  ];
  return got.length > 0 ? got.map(fmt).join("; ") : r.docs;
}
// 그 렌더의 본체 command와 감독 env. 검사에 걸리면 그 글이다.
function bodyAndSupervisor(base: OliveInput, c: string, given: Record<string, unknown>): { command: unknown; env: Record<string, unknown> } | string {
  const docs = checkedRender(base, c, given);
  return typeof docs === "string" ? docs : bodyAndSupervisorOf(docs, c);
}
function bodyAndSupervisorOf(docs: Doc[], c: string): { command: unknown; env: Record<string, unknown> } {
  const containers = (ns: string, n: string): any[] => podSpec(docs.find((d) => sourceOf(d.origin).cluster === c && sourceOf(d.origin).path === OLIVE_CHART && d.obj.kind === "Deployment" && nsOf(d) === ns && d.obj.metadata?.name === n)?.obj)?.containers ?? [];
  return {
    command: containers("olive-session", "session").find((x) => x?.name === SESSION_BODY)?.command,
    env: Object.fromEntries((containers("olive-control", "supervisor")[0]?.env ?? []).map((e: any) => [e.name, e.value])),
  };
}
const BODY_COMMAND = ["/opt/olive/olive-body-init", "/run/olive/relay", "/b", "/opt/claude/claude", "65532"];

// 진단 메모 보관과 지난 일 찾기(memo). 이름, 값, 인자의 자리는 다른 저장소의 파서가 읽으므로 기대값을 글자로 적는다: 감독은 ukyi-app/olive src/main/supervisor.ts,
// 본체는 src/body/config.ts다. 감독이 모르는 값은 91, 본체가 모르는 인자나 차례는 81로 끝난다.
function memoTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const defaults = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "memo");
  if (!same(defaults, { keep: "off", search: false, bodyTools: false, recallBodyTools: false })) bad.push(`차트 기본값 memo가 모두 끔이 아니다(${show(defaults)}). 올리브를 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-memo");
  const search = { session: { bodyPort: "on", supervisorTarget: true }, memo: { search: true, bodyTools: true, recallBodyTools: true } };
  for (const [name, overlay, match, ci = ["diagnosis"]] of [
    ["keep-no-diagnosis", { diagnosis: { enabled: false }, memo: { keep: "on" } }, "memo.keep on needs diagnosis.enabled"],
    ["keep-no-session", { memo: { keep: "on" } }, "memo.keep on needs session.supervisorTarget"],
    ["purge-no-front-door", { diagnosis: { enabled: false }, memo: { keep: "purge" } }, "memo.keep purge needs frontDoor.live or supervisor.test.frontDoor"],
    ["keep-unquoted", { memo: { keep: true } }, "/memo/keep"],
    ["keep-unknown", { memo: { keep: "yes" } }, "/memo/keep"],
    ["search-no-session", { memo: { search: true } }, "memo.search needs session.supervisorTarget and frontDoor.live"],
    ["body-no-search", { memo: { bodyTools: true } }, "memo.bodyTools needs memo.search"],
    ["recall-no-keep", search, "memo.recallBodyTools needs memo.bodyTools and memo.keep on (got true, off)", ["session", "front-door"]],
    ["recall-purge", mergeValues(search, { memo: { keep: "purge" } }), "memo.recallBodyTools needs memo.bodyTools and memo.keep on (got true, purge)", ["session", "front-door"]],
    ["recall-no-body", mergeValues(search, { memo: { keep: "on", bodyTools: false } }), "memo.recallBodyTools needs memo.bodyTools and memo.keep on (got false, on)", ["diagnosis", "session", "front-door"]],
    ["recall-quoted", { memo: { recallBodyTools: "on" } }, "/memo/recallBodyTools"],
  ] as [string, unknown, string, string[]?][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [...ci.map((x) => `${OLIVE_CHART}/ci/${x}.yaml`), f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }

  const command = BODY_COMMAND;
  for (const c of clusterNames()) {
    // 시작 알림의 목적, 지식 글 찾기, 기억해 달라는 말과 지워 달라는 말의 안내, 고친 내용을 답에 넣기는 본체 인자를 하나씩 더한다. 함께 켠 모양은 replyStartTests가 본다.
    const all = mergeValues(oliveAllOn(c), oliveOff("replyStartSend", "replyStartBody", "knowledgeBodyTools", "forgetBodyTools", "authorChangeNotesBody"));
    for (const [name, olive, match] of [
      ["keep-no-diagnosis", { ...oliveOff("diagnosis"), memoKeep: "on" }, 'cluster.olive.memoKeep "on"은 cluster.olive.diagnosis·sessionTarget이 모두 true일 때만 켠다(지금 false, true)'],
      ["keep-no-session", { ...oliveOff("sessionTarget"), memoKeep: "on" }, 'cluster.olive.memoKeep "on"은 cluster.olive.diagnosis·sessionTarget이 모두 true일 때만 켠다(지금 true, false)'],
      ["keep-no-front-door", { ...oliveOff("frontDoor"), memoKeep: "on" }, 'cluster.olive.memoKeep "on" 값은 cluster.olive.frontDoor나 test.frontDoor가 true일 때만 쓴다'],
      ["purge-no-front-door", { ...oliveOff("frontDoor"), memoKeep: "purge" }, 'cluster.olive.memoKeep "purge" 값은 cluster.olive.frontDoor나 test.frontDoor가 true일 때만 쓴다'],
      ["purge-no-olive", { ...oliveOff("enabled"), memoKeep: "purge" }, 'cluster.olive.memoKeep "purge"는 cluster.olive.enabled가 true일 때만 쓴다'],
      ["keep-unquoted", { memoKeep: false }, 'cluster.olive.memoKeep은 따옴표를 붙인 "off", "on", "purge" 가운데 하나다(지금 false, bool)'],
      ["keep-unknown", { memoKeep: "yes" }, 'cluster.olive.memoKeep은 따옴표를 붙인 "off", "on", "purge" 가운데 하나다(지금 yes, string)'],
      ["search-no-session", { ...oliveOff("sessionTarget"), memoSearch: true }, "cluster.olive.memoSearch는 cluster.olive.sessionTarget·frontDoor가 모두 true일 때만 켠다(지금 false, true)"],
      ["search-no-front-door", { ...oliveOff("frontDoor"), memoSearch: true }, "cluster.olive.memoSearch는 cluster.olive.sessionTarget·frontDoor가 모두 true일 때만 켠다(지금 true, false)"],
      ["body-no-search", { memoSearch: false }, "cluster.olive.memoBodyTools는 cluster.olive.memoSearch가 true일 때만 켠다"],
      // 메모를 끄거나 지우는 PR이 이 값에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
      ...([["recall-no-keep", { memoKeep: "off" }, "true, off"], ["recall-purge", { memoKeep: "purge" }, "true, purge"], ["recall-no-body", { memoBodyTools: false }, "false, on"]] as const).map(([name, olive, now]) => [name, olive, `cluster.olive.memoRecallBodyTools는 cluster.olive.memoBodyTools가 true이고 memoKeep이 "on"일 때만 켠다(지금 ${now}). 앞의 것이 꺼지면 본체가 81로 끝나 세션이 서지 않고, 뒤의 것이 "on"이 아니면 본체가 메모를 찾을 때마다 거절당한다. 그 값을 바꾸려면 memoRecallBodyTools도 함께 끄고 세션 판을 올린다`]),
    ] as [string, Record<string, unknown>, string][]) {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, olive) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !v.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    for (const [name, off, over, wantCommand, wantEnv] of [
      ["진단을 끈 채 purge만", ["diagnosis", "memoSearch"], { workerExecutors: false, memoKeep: "purge" }, command, { OLIVE_MEMO_KEEP: "purge" }],
      // 시험 현관 대역은 시험 클러스터에서만, 진단 없이만 켠다.
      ...(c === "vm" ? [["실제 현관과 진단을 끄고 시험 현관 대역으로 purge만", ["diagnosis", "frontDoor"], { workerExecutors: false, test: { jobs: true, frontDoor: true }, memoKeep: "purge" }, command, { OLIVE_MEMO_KEEP: "purge" }]] : []),
      ["보관만", ["author", "reader", "memoSearch"], {}, command, { OLIVE_MEMO_KEEP: "on" }],
      ["보관 없이 감독의 찾기만", ["author", "reader", "memoKeep", "memoBodyTools"], {}, command, { OLIVE_SEARCH_MEMORY: "on" }],
      // 켜는 차례에서 보관이 본체의 인자 memos보다 먼저이고, 끄는 차례에서는 그 인자를 뺀 뒤에 지운다. 두 단계 모두 지난 일 찾기는 켜 둘 수 있다.
      ["본체의 인자 memos만 빼고", ["author", "reader", "memoRecallBodyTools"], {}, [...command, "search-memory"], { OLIVE_MEMO_KEEP: "on", OLIVE_SEARCH_MEMORY: "on" }],
      ["찾기를 켠 채 purge를", ["author", "reader", "memoKeep"], { memoKeep: "purge" }, [...command, "search-memory"], { OLIVE_MEMO_KEEP: "purge", OLIVE_SEARCH_MEMORY: "on" }],
      ["다른 본체 도구와 함께 모두", [], {}, [...command, "publish", "reading", "pull-review", "search-memory", "memos"], { OLIVE_MEMO_KEEP: "on", OLIVE_SEARCH_MEMORY: "on" }],
    ] as [string, string[], Record<string, unknown>, string[], Record<string, string>][]) {
      const label = `${c}에서 진단 메모를 ${name} 켠 root 렌더`;
      const got = bodyAndSupervisor(base, c, { ...mergeValues(all, oliveOff(...off)), ...over });
      if (typeof got === "string") {
        bad.push(`${label}가 걸렸다: ${got}`);
        continue;
      }
      if (!same(got.command, wantCommand)) bad.push(`${label}: 본체 command가 ${show(got.command)}다(기대 ${show(wantCommand)})`);
      const env = Object.fromEntries(Object.entries(got.env).filter(([k]) => /^OLIVE_(MEMO_|SEARCH_)/.test(k)));
      if (!same(env, wantEnv)) bad.push(`${label}: 감독의 메모 env가 ${show(env)}다(기대 ${show(wantEnv)})`);
    }
  }
  return bad;
}

// 시작 알림의 목적(replyStart). 기대값을 글자로 적는 까닭과 감독, 본체의 종료 코드는 memoTests와 같다.
function replyStartTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const defaults = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "replyStart");
  if (!same(defaults, { send: false, body: false })) bad.push(`차트 기본값 replyStart가 모두 끔이 아니다(${show(defaults)}). 올리브를 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-reply-start");
  for (const [name, replyStart, match] of [
    ["send-no-session", { send: true }, "replyStart.send needs session.supervisorTarget and frontDoor.live"],
    ["body-no-session", { body: true }, "replyStart.body needs session.enabled"],
    ["send-quoted", { send: "on" }, "/replyStart/send"],
    ["body-quoted", { body: "on" }, "/replyStart/body"],
  ] as [string, unknown, string][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify({ replyStart }));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/diagnosis.yaml`, f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  for (const c of clusterNames()) {
    const all = oliveAllOn(c);
    for (const [name, olive, match] of [
      ["send-no-session", { ...oliveOff("sessionTarget"), replyStartSend: true }, "cluster.olive.replyStartSend는 cluster.olive.sessionTarget·frontDoor가 모두 true일 때만 켠다(지금 false, true)"],
      ["send-no-front-door", { ...oliveOff("frontDoor"), replyStartSend: true }, "cluster.olive.replyStartSend는 cluster.olive.sessionTarget·frontDoor가 모두 true일 때만 켠다(지금 true, false)"],
      ["body-no-session", { ...oliveOff("session"), replyStartBody: true }, "cluster.olive.replyStartBody는 cluster.olive.session이 true일 때만 켠다"],
    ] as [string, Record<string, unknown>, string][]) {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, olive) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !v.out.includes(match)) bad.push(`${c} ${name}: root 렌더가 "${match}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const plain = ["author", "reader", "memoKeep", "memoSearch", "forgetBodyTools"];
    // 하나만 켠 둘도 서야 한다. 켤 때 감독만, 끌 때 본체만 켜진 단계가 그 모양이다. 현관을 끈 PR에서도 본체의 인자는 남을 수 있다.
    for (const [name, off, wantCommand, wantEnv] of [
      ["감독만", [...plain, "replyStartBody"], BODY_COMMAND, "on"],
      ["본체만", [...plain, "replyStartSend"], [...BODY_COMMAND, "reply-start"], undefined],
      ["현관 없이 본체만", [...plain, "frontDoor"], [...BODY_COMMAND, "reply-start"], undefined],
      ["다른 본체 도구와 함께 모두", [], [...BODY_COMMAND, "publish", "reading", "pull-review", "search-memory", "memos", "knowledge", "reply-start", "remember", "ask-forget", "change-notes"], "on"],
    ] as [string, string[], string[], string | undefined][]) {
      const label = `${c}에서 시작 알림의 목적을 ${name} 켠 root 렌더`;
      const got = bodyAndSupervisor(base, c, mergeValues(all, oliveOff(...off)));
      if (typeof got === "string") {
        bad.push(`${label}가 걸렸다: ${got}`);
        continue;
      }
      if (!same(got.command, wantCommand)) bad.push(`${label}: 본체 command가 ${show(got.command)}다(기대 ${show(wantCommand)})`);
      if (got.env.OLIVE_REPLY_START !== wantEnv) bad.push(`${label}: 감독의 OLIVE_REPLY_START가 ${show(got.env.OLIVE_REPLY_START)}다(기대 ${show(wantEnv)})`);
    }
  }
  return bad;
}

// 확인 카드로 물을 보호 파일(author.cardPaths). 기대값을 글자로 적는 까닭과 감독의 종료 코드는 memoTests와 같다. 바탕은 모두 켠 값이다: 지금 값 파일에 기대면
// 작성이나 현관을 끄는 PR이 이 시험에서 막힌다.
function cardPathsTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const byDefault = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "author.cardPaths");
  if (byDefault !== false) bad.push(`차트 기본값 author.cardPaths가 false가 아니다(${show(byDefault)}). 작성을 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-card-paths");
  for (const [name, ci, overlay, match] of [
    ["no-review", "front-door", { author: { cardPaths: true }, frontDoor: { approval: true } }, "author.cardPaths needs reviewer.assign and frontDoor.approval (got false, true)"],
    ["no-approval", "reviewer", { author: { cardPaths: true } }, "author.cardPaths needs reviewer.assign and frontDoor.approval (got true, false)"],
    ["quoted", "reviewer", { author: { cardPaths: "on" } }, "/author/cardPaths"],
  ] as [string, string, unknown, string][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/${ci}.yaml`, f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  for (const c of clusterNames()) {
    const all = oliveAllOn(c);
    // 급히 끄는 PR이 이 값에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
    for (const [name, off, now] of [
      ["작성을 끔", "author", "false, true"],
      ["확인 카드를 끔", "frontApproval", "true, false"],
      ["현관을 끔", "frontDoor", "true, false"],
    ]) {
      const f = join(dir, `root-${c}-${off}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, { ...oliveOff(off), authorCardPaths: true }) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      const want = [`cluster.olive.authorCardPaths는 cluster.olive.reviewerAssign·frontApproval이 모두 true일 때만 켠다(지금 ${now})`, "그 값을 끄려면 authorCardPaths도 함께 끈다"];
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const seen: Record<string, { command: unknown; env: Record<string, unknown> }> = {};
    for (const [name, off, want] of [
      ["모두 켬", [], "on"],
      ["이 값만 끔", ["authorCardPaths"], undefined],
      // 봇만 다시 띄워 게시를 급히 끄는 PR과, 본체의 도구부터 끄는 끄기의 첫 단계다. 둘 다 이 값을 켠 채로 서야 한다.
      ["봇의 게시를 끔", ["frontPublication"], "on"],
      ["본체의 변경 도구를 끔", ["authorBodyTools"], "on"],
    ] as [string, string[], string | undefined][]) {
      const got = bodyAndSupervisor(base, c, mergeValues(all, oliveOff(...off)));
      if (typeof got === "string") {
        bad.push(`${c} ${name}: 렌더가 걸렸다: ${got}`);
        continue;
      }
      seen[name] = got;
      if (got.env.OLIVE_CARD_PATHS !== want) bad.push(`${c} ${name}: 감독의 OLIVE_CARD_PATHS가 ${show(got.env.OLIVE_CARD_PATHS)}다(기대 ${show(want)})`);
    }
    const [on, off] = [seen["모두 켬"], seen["이 값만 끔"]];
    if (on && off && !same({ ...off, env: { ...off.env, OLIVE_CARD_PATHS: "on" } }, on)) bad.push(`${c}: 이 값만 바꿨는데 감독의 다른 env나 본체 command가 함께 바뀌었다`);
  }
  return bad;
}

// 병합된 지식 글 찾기(knowledge.search, knowledge.bodyTools). 기대값을 글자로 적는 까닭과 감독, 본체의 종료 코드는 memoTests와 같고, 바탕을 모두 켠 값으로 두는 까닭은 cardPathsTests와 같다.
// 봇이 받는 두 env는 frontSwitchTests가 본다.
function knowledgeTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const chartValues = readValues(`${OLIVE_CHART}/values.yaml`);
  const byDefault = { ...getPath(chartValues, "knowledge"), repositoryId: getPath(chartValues, "frontDoor.knowledgeRepositoryId") };
  if (!same(byDefault, { search: false, bodyTools: false, repositoryId: "" })) bad.push(`차트 기본값 knowledge와 frontDoor.knowledgeRepositoryId가 끔과 빈 값이 아니다(${show(byDefault)}). 올리브를 켠 모든 클러스터에 걸린다`);
  const dir = tempDir("olive-knowledge");
  const lookup = { knowledgeLookup: true, knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY };
  const target = { bodyPort: "on", supervisorTarget: true };
  for (const [name, ci, overlay, match] of [
    ["no-memo", ["front-door"], { frontDoor: lookup, knowledge: { search: true } }, "knowledge.search needs memo.search and frontDoor.knowledgeLookup (got false, true)"],
    ["no-lookup", ["session", "front-door"], { session: target, memo: { search: true }, knowledge: { search: true } }, "knowledge.search needs memo.search and frontDoor.knowledgeLookup (got true, false)"],
    ["quoted", ["front-door"], { knowledge: { search: "on" } }, "/knowledge/search"],
    ["body-no-search", ["session", "front-door"], { session: target, memo: { search: true, bodyTools: true }, knowledge: { bodyTools: true } }, "knowledge.bodyTools needs memo.bodyTools and knowledge.search (got true, false)"],
    ["body-no-memo", ["session", "front-door"], { session: target, frontDoor: lookup, memo: { search: true }, knowledge: { search: true, bodyTools: true } }, "knowledge.bodyTools needs memo.bodyTools and knowledge.search (got false, true)"],
    ["body-quoted", ["front-door"], { knowledge: { bodyTools: "on" } }, "/knowledge/bodyTools"],
  ] as [string, string[], unknown, string][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [...ci.map((x) => `${OLIVE_CHART}/ci/${x}.yaml`), f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  for (const c of clusterNames()) {
    // 본체의 지식 글 찾기와 "기억해 둬" 스위치 둘, 배우기의 스위치 넷은 이 값에 기댄다. 켜 두면 이 값만 끈 렌더에서 본체 command도 함께 바뀐다. 본체의 것은 아래에서 따로 켜고, 나머지는 rememberTests와 learnTests가 본다.
    // 인자 memos는 뺀다. 그것 없이 knowledge가 search-memory 바로 뒤에 오는 차례를 여기서 보고, 함께 켠 차례는 replyStartTests와 rememberTests가 본다.
    const all = mergeValues(oliveAllOn(c), oliveOff("frontRemember", "learn", "knowledgeBodyTools", "memoRecallBodyTools", "forgetBodyTools", "authorChangeNotesBody"));
    // 급히 끄는 PR이 이 값에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
    for (const [name, off, now] of [
      ["지난 일 찾기를 끔", "memoSearch", "false, true"],
      ["봇의 조회를 끔", "frontKnowledgeLookup", "true, false"],
      ["현관을 끔", "frontDoor", "false, false"],
    ]) {
      const f = join(dir, `root-${c}-${off}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, { ...oliveOff(off), knowledgeSearch: true }) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      const want = [`cluster.olive.knowledgeSearch는 cluster.olive.memoSearch·frontKnowledgeLookup이 모두 true일 때만 켠다(지금 ${now})`, "그 값을 끄려면 knowledgeSearch도 함께 끈다"];
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const seen: Record<string, { command: unknown; env: Record<string, unknown> }> = {};
    for (const [name, off, want] of [
      ["모두 켬", [], "on"],
      ["이 값만 끔", ["knowledgeSearch"], undefined],
      // 켜는 차례에서 본체의 도구는 맨 뒤이고 끄는 차례에서는 맨 앞이다. 메모 보관은 지식 글과 상관없다.
      ["본체의 찾기와 메모 보관을 끔", ["memoBodyTools", "memoKeep"], "on"],
    ] as [string, string[], string | undefined][]) {
      const got = bodyAndSupervisor(base, c, mergeValues(all, oliveOff(...off)));
      if (typeof got === "string") {
        bad.push(`${c} ${name}: 렌더가 걸렸다: ${got}`);
        continue;
      }
      seen[name] = got;
      if (got.env.OLIVE_KNOWLEDGE !== want) bad.push(`${c} ${name}: 감독의 OLIVE_KNOWLEDGE가 ${show(got.env.OLIVE_KNOWLEDGE)}다(기대 ${show(want)})`);
    }
    const [on, off] = [seen["모두 켬"], seen["이 값만 끔"]];
    if (on && off && !same({ ...off, env: { ...off.env, OLIVE_KNOWLEDGE: "on" } }, on)) bad.push(`${c}: 이 값만 바꿨는데 감독의 다른 env나 본체 command가 함께 바뀌었다`);
    // 본체의 지식 글 찾기. 끄는 PR이 이 값에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
    for (const [name, off, now] of [
      ["본체를 켠 채 감독의 지식 글 찾기를 끔", "knowledgeSearch", "true, false"],
      ["본체를 켠 채 본체의 찾기를 끔", "memoBodyTools", "false, true"],
    ]) {
      const f = join(dir, `root-${c}-body-${off}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(oliveAllOn(c), { ...oliveOff(off), knowledgeBodyTools: true }) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      const want = [`cluster.olive.knowledgeBodyTools는 cluster.olive.memoBodyTools·knowledgeSearch가 모두 true일 때만 켠다(지금 ${now})`, "그 값을 끄려면 knowledgeBodyTools, rememberBodyTools, learnBodyTools도 함께 끄고 세션 판을 올린다. knowledgeSearch를 끄려면 frontRemember, learn, frontLearn, frontLearnPull도 함께 끈다"];
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const bodyOn = bodyAndSupervisor(base, c, mergeValues(all, { knowledgeBodyTools: true }));
    if (typeof bodyOn === "string") {
      bad.push(`${c} 본체의 지식 글 찾기까지 켬: 렌더가 걸렸다: ${bodyOn}`);
      continue;
    }
    const tools = [...BODY_COMMAND, "publish", "reading", "pull-review", "search-memory"];
    if (!same(bodyOn.command, [...tools, "knowledge", "reply-start"])) bad.push(`${c} 본체의 지식 글 찾기까지 켬: 본체 command가 ${show(bodyOn.command)}다`);
    // 감독만 켠 것은 켜는 차례의 가운데 단계다.
    if (on && !same(on, { ...bodyOn, command: [...tools, "reply-start"] })) bad.push(`${c} 감독의 지식 글 찾기만 켬: 본체까지 켠 렌더와 인자 knowledge 말고도 다르다(command ${show(on.command)})`);
  }
  return bad;
}

// 봇의 스위치와 본체의 안내가 짝인 값 둘. all에서 하나씩 꺼, 봇의 env와 본체 command가 저마다 자기 값만 따르고 다른 문서는 그대로인지 본다.
function botAndBodyPair(base: OliveInput, c: string, all: Record<string, unknown>, env: string, names: { bot: string; body: string }, command: { on: string[]; off: string[] }): string[] {
  const bad: string[] = [];
  const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  let on: Doc[] | undefined;
  for (const [name, off, wantBot, wantCommand, wantChanged] of [
    ["모두 켬", [], "on", command.on, []],
    // 봇만 급히 끄는 PR이다. 세션 파드가 그대로라 세션 판을 올리지 않아도 된다.
    ["봇만 끔", [names.bot], undefined, command.on, ["Application/olive", `ConfigMap/${FRONT_DOOR_ENV_CM}`]],
    // 켜는 차례의 첫 단계와 끄는 차례의 첫 단계다.
    ["본체만 끔", [names.body], "on", command.off, ["Application/olive", "Deployment/session"]],
  ] as [string, string[], string | undefined, string[], string[]][]) {
    const docs = checkedRender(base, c, mergeValues(all, oliveOff(...off)));
    if (typeof docs === "string") {
      bad.push(`${c} ${name}: 렌더가 걸렸다: ${docs}`);
      continue;
    }
    on ??= docs;
    const bot = docs.find((d) => sourceOf(d.origin).cluster === c && d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_DOOR_ENV_CM)?.obj.data?.[env];
    if (bot !== wantBot) bad.push(`${c} ${name}: ${FRONT_DOOR_ENV_CM}의 ${env}가 ${show(bot)}다(기대 ${show(wantBot)})`);
    const { command: got } = bodyAndSupervisorOf(docs, c);
    if (!same(got, wantCommand)) bad.push(`${c} ${name}: 본체 command가 ${show(got)}다(기대 ${show(wantCommand)})`);
    const before = new Set(on.map(full));
    const changed = docs.filter((d) => !before.has(full(d))).map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).sort();
    if (docs.length !== on.length || !same(changed, wantChanged)) bad.push(`${c} ${name}: 모두 켠 렌더와 다른 문서가 ${show(changed)}다(기대 ${show(wantChanged)})`);
  }
  return bad;
}

// "기억해 둬" 스위치 둘(frontDoor.remember, remember.bodyTools). 기대값을 글자로 적는 까닭과 본체의 종료 코드는 memoTests와 같고, 바탕을 모두 켠 값으로 두는 까닭은 cardPathsTests와 같다.
// frontDoor.remember의 기본값과 꼴, 현관의 짝은 다른 봇 스위치와 함께 olive-front-door와 frontSwitchTests가 본다.
function rememberTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const byDefault = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "remember");
  if (!same(byDefault, { bodyTools: false })) bad.push(`차트 기본값 remember가 끔이 아니다(${show(byDefault)}). 올리브를 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-remember");
  const lookup = { knowledgeLookup: true, knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY };
  const target = { bodyPort: "on", supervisorTarget: true };
  for (const [name, ci, overlay, match] of [
    ["bot-no-knowledge", ["front-door"], { frontDoor: { ...lookup, remember: true } }, "frontDoor.remember needs knowledge.search"],
    ["body-no-knowledge", ["session", "front-door"], { session: target, frontDoor: lookup, memo: { search: true, bodyTools: true }, knowledge: { search: true }, remember: { bodyTools: true } }, "remember.bodyTools needs knowledge.bodyTools"],
    ["body-quoted", ["front-door"], { remember: { bodyTools: "on" } }, "/remember/bodyTools"],
  ] as [string, string[], unknown, string][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [...ci.map((x) => `${OLIVE_CHART}/ci/${x}.yaml`), f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  const targets = targetList(base.targets);
  for (const c of clusterNames()) {
    const all = oliveAllOn(c);
    // 급히 끄는 PR이 이 값들에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
    for (const [name, off, on, want] of [
      ["둘을 켠 채 지식 글 찾기를 끔", "knowledgeSearch", { frontRemember: true, rememberBodyTools: true }, ["cluster.olive.frontRemember 값은 cluster.olive.knowledgeSearch가 true일 때만 켠다", "knowledgeSearch를 끄려면 frontRemember, knowledgeBodyTools, rememberBodyTools도 함께 끈다"]],
      ["본체의 지식 글 찾기를 끔", "knowledgeBodyTools", { rememberBodyTools: true }, ["cluster.olive.rememberBodyTools는 cluster.olive.knowledgeBodyTools가 true일 때만 켠다", "knowledgeBodyTools를 끄려면 rememberBodyTools도 함께 끄고 세션 판을 올린다"]],
    ] as [string, string, Record<string, unknown>, string[]][]) {
      const f = join(dir, `root-${c}-${off}-${Object.keys(on).length}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, { ...oliveOff(off), ...on }) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const tools = [...BODY_COMMAND, "publish", "reading", "pull-review", "search-memory", "memos", "knowledge", "reply-start"];
    bad.push(...botAndBodyPair(base, c, all, "FRONT_REMEMBER", { bot: "frontRemember", body: "rememberBodyTools" }, { on: [...tools, "remember", "ask-forget", "change-notes"], off: [...tools, "ask-forget", "change-notes"] }));
    // 게시(frontPublication)와 아침 PR(frontLearnPull)도 같은 키 둘을 요구한다. 켜 두면 그 오류가 섞여 FRONT_REMEMBER의 요구만 볼 수 없다.
    const alone = checkedRender(base, c, mergeValues(all, oliveOff("frontPublication", "frontLearnPull")));
    if (typeof alone === "string") {
      bad.push(`${c} 게시를 끔: 렌더가 걸렸다: ${alone}`);
      continue;
    }
    for (const key of ["GITHUB_WRITER_APP_ID", "GITHUB_WRITER_APP_PRIVATE_KEY"]) {
      const docs = structuredClone(alone);
      setBotEnv(docs, c, key);
      const want = `봇 스위치 FRONT_REMEMBER에 필요한 env ${key}가 이 컨테이너에 없다`;
      const got = checkFrontDoor(targets, {}, { [FORCED]: docs }, renderedKeySwitch(docs)).map((v) => v.message);
      if (got.length !== 1 || !got[0].includes(want)) bad.push(`${c} 쓰기 App 키 ${key}가 없음: 기대 ${show([want])}, 실제 ${show(got)}`);
    }
  }
  return bad;
}

// 대화에서 배우기의 스위치 넷(learn.keep, learn.bodyTools, frontDoor.learn, frontDoor.learnPull)과 PR 닫기(frontDoor.closePull). 기대값을 글자로 적는 까닭과 감독, 본체의 종료 코드는 memoTests와 같고,
// 바탕을 모두 켠 값으로 두는 까닭은 cardPathsTests와 같다. 봇 스위치 셋의 기본값과 꼴, 현관의 짝은 다른 봇 스위치와 함께 olive-front-door와 frontSwitchTests가 본다.
function learnTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const byDefault = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "learn");
  if (!same(byDefault, { keep: false, bodyTools: false })) bad.push(`차트 기본값 learn이 모두 끔이 아니다(${show(byDefault)}). 올리브를 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-learn");
  const lookup = { knowledgeLookup: true, knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY };
  const session = { bodyPort: "on", supervisorTarget: true };
  const body = { session, memo: { search: true, bodyTools: true } };
  for (const [name, ci, overlay, match] of [
    ["keep-no-knowledge", ["front-door"], { learn: { keep: true } }, "learn.keep needs knowledge.search"],
    ["body-no-keep", ["session", "front-door"], { ...body, frontDoor: lookup, knowledge: { search: true, bodyTools: true }, learn: { bodyTools: true } }, "learn.bodyTools needs learn.keep and knowledge.bodyTools (got false, true)"],
    ["body-no-knowledge", ["session", "front-door"], { ...body, frontDoor: lookup, knowledge: { search: true }, learn: { keep: true, bodyTools: true } }, "learn.bodyTools needs learn.keep and knowledge.bodyTools (got true, false)"],
    ["body-with-remember", ["session", "front-door"], { ...body, frontDoor: lookup, knowledge: { search: true, bodyTools: true }, learn: { keep: true, bodyTools: true }, remember: { bodyTools: true } }, "learn.bodyTools cannot be combined with remember.bodyTools"],
    ["bot-no-keep", ["front-door"], { frontDoor: { ...lookup, learn: true } }, "frontDoor.learn needs learn.keep and frontDoor.knowledgeLookup (got false, true)"],
    ["bot-no-lookup", ["front-door"], { frontDoor: { learn: true }, learn: { keep: true } }, "frontDoor.learn needs learn.keep and frontDoor.knowledgeLookup (got true, false)"],
    ["pull-no-learn", ["front-door"], { frontDoor: { learnPull: true } }, "frontDoor.learnPull needs frontDoor.learn"],
    ["close-no-publication", ["front-door"], { frontDoor: { closePull: true } }, "frontDoor.closePull needs frontDoor.publication"],
    ["keep-quoted", ["front-door"], { learn: { keep: "true" } }, "/learn/keep"],
    ["body-quoted", ["front-door"], { learn: { bodyTools: "true" } }, "/learn/bodyTools"],
  ] as [string, string[], unknown, string][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [...ci.map((x) => `${OLIVE_CHART}/ci/${x}.yaml`), f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  const targets = targetList(base.targets);
  const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  const botLike = /^FRONT_(LEARN|LEARN_PULL|CLOSE_PULL)$/;
  const botKeys = (docs: Doc[], c: string) =>
    Object.fromEntries(Object.entries(docs.find((d) => sourceOf(d.origin).cluster === c && d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_DOOR_ENV_CM)?.obj.data ?? {}).filter(([k]) => botLike.test(k)));
  for (const c of clusterNames()) {
    const all = oliveLearnBodyOn(c);
    // root의 거절. 끄는 PR이 이 값들에 걸렸을 때, 함께 바꿀 값을 오류 글이 말해 주는지까지 본다.
    for (const [name, olive, want] of [
      ["keep-quoted", { learn: "true" }, ["cluster.olive.learn 값은 true 또는 false다(지금 true, string)"]],
      ["keep-no-knowledge", { ...oliveOff("knowledgeSearch"), learn: true }, ["cluster.olive.learn 값은 cluster.olive.knowledgeSearch가 true일 때만 켠다", "knowledgeSearch를 끄려면 learn, learnBodyTools, frontLearn, frontLearnPull도 함께 끄고 세션 판을 올린다"]],
      ["body-no-keep", { ...oliveOff("learn"), learnBodyTools: true }, ["cluster.olive.learnBodyTools는 cluster.olive.learn·knowledgeBodyTools가 모두 true일 때만 켠다(지금 false, true)", "그 값을 끄려면 learnBodyTools도 함께 끄고 세션 판을 올린다"]],
      ["body-no-knowledge", { ...oliveOff("knowledgeBodyTools"), learnBodyTools: true }, ["cluster.olive.learnBodyTools는 cluster.olive.learn·knowledgeBodyTools가 모두 true일 때만 켠다(지금 true, false)"]],
      ["body-with-remember", { rememberBodyTools: true }, ["cluster.olive.learnBodyTools와 cluster.olive.rememberBodyTools는 함께 켜지 않는다", "rememberBodyTools를 끄고 세션 판을 올린다"]],
      ["bot-no-keep", { ...oliveOff("learn"), frontLearn: true }, ["cluster.olive.frontLearn 값은 cluster.olive.learn·frontKnowledgeLookup이 모두 true일 때만 켠다(지금 false, true)", "그 값을 끄려면 frontLearn과 frontLearnPull도 함께 끄고 봇 파드를 다시 띄운다"]],
      ["pull-no-learn", { ...oliveOff("frontLearn"), frontLearnPull: true }, ["cluster.olive.frontLearnPull 값은 cluster.olive.frontLearn이 true일 때만 켠다", "frontLearn을 끄려면 frontLearnPull도 함께 끈다"]],
      ["close-no-publication", { ...oliveOff("frontPublication"), frontClosePull: true }, ["cluster.olive.frontClosePull 값은 cluster.olive.frontPublication이 true일 때만 켠다", "frontPublication을 끄려면 frontClosePull도 함께 끈다"]],
      // 다섯을 켠 채 감독의 지식 글 찾기만 급히 끄는 PR이다. 먼저 걸리는 것은 본체의 지식 글 찾기이고, 그 글 하나가 함께 끌 값을 모두 말한다.
      ["knowledge-off-alone", { frontRemember: false, knowledgeSearch: false }, ["cluster.olive.knowledgeBodyTools는 cluster.olive.memoBodyTools·knowledgeSearch가 모두 true일 때만 켠다(지금 true, false)", "그 값을 끄려면 knowledgeBodyTools, rememberBodyTools, learnBodyTools도 함께 끄고 세션 판을 올린다. knowledgeSearch를 끄려면 frontRemember, learn, frontLearn, frontLearnPull도 함께 끈다"]],
    ] as [string, Record<string, unknown>, string[]][]) {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, olive) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    // 켜는 차례의 단계마다 그 값이 바꾸는 자리만 바뀐다. 모두 끈 값과 모두 켠 값만 보면, root나 차트가 다른 스위치를 보고 넘겨도 드러나지 않는다.
    const off = mergeValues(all, oliveOff("learn", "frontClosePull"));
    const command = (...learn: string[]) => [...BODY_COMMAND, "publish", "reading", "pull-review", "search-memory", "memos", "knowledge", "reply-start", "ask-forget", ...learn, "change-notes"];
    const [app, cm, supervisor, pod] = ["Application/olive", `ConfigMap/${FRONT_DOOR_ENV_CM}`, "Deployment/supervisor", "Deployment/session"];
    let before: Doc[] | undefined;
    for (const [name, on, wantEnv, wantBot, wantCommand, wantChanged] of [
      ["다섯을 모두 끔", {}, undefined, {}, command(), []],
      ["감독만", { learn: true }, "on", {}, command(), [app, supervisor]],
      ["감독과 봇", { learn: true, frontLearn: true }, "on", { FRONT_LEARN: "on" }, command(), [app, cm, supervisor]],
      ["감독과 본체", { learn: true, learnBodyTools: true }, "on", {}, command("learn"), [app, pod, supervisor]],
      ["감독, 봇, 아침 PR", { learn: true, frontLearn: true, frontLearnPull: true }, "on", { FRONT_LEARN: "on", FRONT_LEARN_PULL: "on" }, command(), [app, cm, supervisor]],
      ["PR 닫기만", { frontClosePull: true }, undefined, { FRONT_CLOSE_PULL: "on" }, command(), [app, cm]],
      ["다섯을 모두 켬", { learn: true, learnBodyTools: true, frontLearn: true, frontLearnPull: true, frontClosePull: true }, "on", { FRONT_LEARN: "on", FRONT_LEARN_PULL: "on", FRONT_CLOSE_PULL: "on" }, command("learn"), [app, cm, pod, supervisor]],
    ] as [string, Record<string, unknown>, string | undefined, Record<string, string>, string[], string[]][]) {
      const docs = checkedRender(base, c, mergeValues(off, on));
      if (typeof docs === "string") {
        bad.push(`${c} ${name}: 렌더가 걸렸다: ${docs}`);
        continue;
      }
      before ??= docs;
      const got = bodyAndSupervisorOf(docs, c);
      if (got.env.OLIVE_LEARN !== wantEnv) bad.push(`${c} ${name}: 감독의 OLIVE_LEARN이 ${show(got.env.OLIVE_LEARN)}다(기대 ${show(wantEnv)})`);
      if (!same(got.command, wantCommand)) bad.push(`${c} ${name}: 본체 command가 ${show(got.command)}다(기대 ${show(wantCommand)})`);
      const bot = botKeys(docs, c);
      if (!same(bot, wantBot)) bad.push(`${c} ${name}: ${FRONT_DOOR_ENV_CM}의 배우기 키가 ${show(bot)}다(기대 ${show(wantBot)})`);
      const seen = new Set(before.map(full));
      const changed = docs.filter((d) => !seen.has(full(d))).map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).sort();
      if (docs.length !== before.length || !same(changed, wantChanged)) bad.push(`${c} ${name}: 다섯을 끈 렌더와 다른 문서가 ${show(changed)}다(기대 ${show(wantChanged)})`);
    }
    // 지식 글 찾기를 급히 끄는 PR이 함께 꺼야 하는 값은 이 다섯이다(docs/runbooks-public/olive-prod.md 12.5절). PR 닫기와 봇의 조회는 켠 채 선다.
    const urgent = checkedRender(base, c, mergeValues(all, { frontRemember: false, knowledgeSearch: false, knowledgeBodyTools: false, learn: false, learnBodyTools: false, frontLearn: false, frontLearnPull: false }));
    if (typeof urgent === "string") bad.push(`${c} 지식 글 찾기를 급히 끔: 렌더가 걸렸다: ${urgent}`);
    else if (!same(botKeys(urgent, c), { FRONT_CLOSE_PULL: "on" })) bad.push(`${c} 지식 글 찾기를 급히 끔: 봇의 배우기 키가 ${show(botKeys(urgent, c))}다`);
    // 게시와 "기억해 둬"도 같은 키 둘을 요구한다. 켜 두면 그 오류가 섞여 FRONT_LEARN_PULL의 요구만 볼 수 없다.
    const alone = checkedRender(base, c, mergeValues(all, oliveOff("frontPublication", "frontRemember")));
    if (typeof alone === "string") {
      bad.push(`${c} 게시와 기억해 둬를 끔: 렌더가 걸렸다: ${alone}`);
      continue;
    }
    for (const key of ["GITHUB_WRITER_APP_ID", "GITHUB_WRITER_APP_PRIVATE_KEY", "BRIEFING_TIME"]) {
      const docs = structuredClone(alone);
      setBotEnv(docs, c, key);
      const want = `봇 스위치 FRONT_LEARN_PULL에 필요한 env ${key}가 이 컨테이너에 없다`;
      const got = checkFrontDoor(targets, {}, { [FORCED]: docs }, renderedKeySwitch(docs)).map((v) => v.message);
      if (got.length !== 1 || !got[0].includes(want)) bad.push(`${c} ${key}가 없음: 기대 ${show([want])}, 실제 ${show(got)}`);
    }
  }
  return bad;
}

// 지워 달라는 말의 안내(forget.bodyTools), 그 자리에서 확인 버튼을 부탁하는 것(forget.ask)과 짝인 봇의 스위치(frontDoor.forget, eraseAsk), 의견 버튼(frontDoor.feedback). 기대값을 글자로 적는 까닭과 본체의 종료 코드는 memoTests와 같고, 바탕을 모두 켠 값으로 두는 까닭은
// cardPathsTests와 같다. 봇 스위치 셋의 기본값과 꼴, 현관의 짝은 다른 봇 스위치와 함께 olive-front-door와 frontSwitchTests가 본다.
function forgetTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const byDefault = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "forget");
  if (!same(byDefault, { bodyTools: false, ask: false })) bad.push(`차트 기본값 forget이 모두 끔이 아니다(${show(byDefault)}). 올리브를 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-forget");
  for (const [name, forget, match] of [
    ["body-no-session", { bodyTools: true }, "forget.bodyTools needs session.enabled"],
    ["body-quoted", { bodyTools: "on" }, "/forget/bodyTools"],
    ["ask-no-body", { ask: true }, "forget.ask needs forget.bodyTools"],
    ["ask-quoted", { ask: "on" }, "/forget/ask"],
  ] as [string, unknown, string][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify({ forget }));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/diagnosis.yaml`, f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  for (const c of clusterNames()) {
    // 다시 읽기는 봇의 "잊어 줘"에 기댄다. 켜 두면 봇만 끈 렌더에서 그 env까지 함께 바뀐다.
    const all = mergeValues(oliveAllOn(c), oliveOff("frontReread"));
    const f = join(dir, `root-${c}-body-no-session.json`);
    writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, { ...oliveOff("session"), forgetBodyTools: true }) } }));
    const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
    const want = "cluster.olive.forgetBodyTools는 cluster.olive.session이 true일 때만 켠다";
    if (v.ok || !v.out.includes(want)) bad.push(`${c} 세션 없이 켬: root 렌더가 "${want}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    const tools = [...BODY_COMMAND, "publish", "reading", "pull-review", "search-memory", "memos", "knowledge", "reply-start", "remember"];
    bad.push(...botAndBodyPair(base, c, all, "FRONT_FORGET", { bot: "frontForget", body: "forgetBodyTools" }, { on: [...tools, "ask-forget", "change-notes"], off: [...tools, "change-notes"] }));
    // 본체의 다른 값에 기대지 않는다. 현관을 끈 PR에서도 본체의 인자는 남을 수 있다.
    const alone = bodyAndSupervisor(base, c, mergeValues(all, oliveOff("author", "reader", "frontDoor", "replyStartBody")));
    if (typeof alone === "string") bad.push(`${c} 현관과 본체의 다른 값 없이 켬: 렌더가 걸렸다: ${alone}`);
    else if (!same(alone.command, [...BODY_COMMAND, "ask-forget"])) bad.push(`${c} 현관과 본체의 다른 값 없이 켬: 본체 command가 ${show(alone.command)}다`);
    // 끄는 PR이 이 값들에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
    for (const [name, olive, want] of [
      ["ask-no-body", { forgetBodyTools: false }, ["cluster.olive.askForgetBodyTools는 cluster.olive.forgetBodyTools가 true일 때만 켠다", "forgetBodyTools를 끄려면 askForgetBodyTools도 함께 끄고 세션 판을 올린다"]],
      ["erase-no-forget", { frontForget: false }, ["cluster.olive.frontEraseAsk 값은 cluster.olive.frontForget이 true일 때만 켠다", "frontForget을 끄려면 frontEraseAsk도 함께 끈다. askForgetBodyTools는 나중에 꺼도 된다"]],
      ["reread-and-erase-no-forget", { frontReread: true, frontForget: false }, ["cluster.olive.frontReread는 cluster.olive.frontHistory·frontForget이 모두 true일 때만 켠다(지금 true, false)", "frontForget을 끄려면 frontEraseAsk도 함께 끈다"]],
      ["feedback-no-front-door", { ...oliveOff("frontDoor"), frontFeedback: true }, ["cluster.olive.frontFeedback 값은 cluster.olive.frontDoor가 true일 때만 켠다", "frontDoor를 끄려면 frontFeedback도 함께 끈다"]],
    ] as [string, Record<string, unknown>, string[]][]) {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, olive) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    // 셋은 저마다 자기 자리만 바꾼다. 배우기까지 켠 바탕에서 본체 인자의 차례도 함께 본다.
    const learnOn = oliveLearnBodyOn(c);
    const off = mergeValues(learnOn, oliveOff("frontFeedback", "frontEraseAsk", "askForgetBodyTools"));
    const command = (word: string) => [...BODY_COMMAND, "publish", "reading", "pull-review", "search-memory", "memos", "knowledge", "reply-start", word, "learn", "change-notes"];
    const [app, cm, pod] = ["Application/olive", `ConfigMap/${FRONT_DOOR_ENV_CM}`, "Deployment/session"];
    const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
    let before: Doc[] | undefined;
    for (const [name, on, wantBot, wantCommand, wantChanged] of [
      ["셋을 모두 끔", {}, {}, command("forget"), []],
      ["의견만", { frontFeedback: true }, { FRONT_FEEDBACK: "on" }, command("forget"), [app, cm]],
      ["지우기 확인의 봇만", { frontEraseAsk: true }, { FRONT_ERASE_ASK: "on" }, command("forget"), [app, cm]],
      // 봇만 급히 끈 모양이다. 세션 파드가 그대로라 진행 중 대화가 끊기지 않는다.
      ["지우기 확인의 본체만", { askForgetBodyTools: true }, {}, command("ask-forget"), [app, pod]],
      ["셋을 모두 켬", { frontFeedback: true, frontEraseAsk: true, askForgetBodyTools: true }, { FRONT_FEEDBACK: "on", FRONT_ERASE_ASK: "on" }, command("ask-forget"), [app, cm, pod]],
    ] as [string, Record<string, unknown>, Record<string, string>, string[], string[]][]) {
      const docs = checkedRender(base, c, mergeValues(off, on));
      if (typeof docs === "string") {
        bad.push(`${c} ${name}: 렌더가 걸렸다: ${docs}`);
        continue;
      }
      before ??= docs;
      const env = docs.find((d) => sourceOf(d.origin).cluster === c && d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_DOOR_ENV_CM)?.obj.data ?? {};
      const bot = Object.fromEntries(Object.entries(env).filter(([k]) => /^FRONT_(FEEDBACK|ERASE_ASK)$/.test(k)));
      if (!same(bot, wantBot)) bad.push(`${c} ${name}: ${FRONT_DOOR_ENV_CM}의 버튼 키가 ${show(bot)}다(기대 ${show(wantBot)})`);
      const { command: got } = bodyAndSupervisorOf(docs, c);
      if (!same(got, wantCommand)) bad.push(`${c} ${name}: 본체 command가 ${show(got)}다(기대 ${show(wantCommand)})`);
      const seen = new Set(before.map(full));
      const changed = docs.filter((d) => !seen.has(full(d))).map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).sort();
      if (docs.length !== before.length || !same(changed, wantChanged)) bad.push(`${c} ${name}: 셋을 끈 렌더와 다른 문서가 ${show(changed)}다(기대 ${show(wantChanged)})`);
    }
  }
  return bad;
}

// 고친 내용을 답에 넣기(author.changeNotesBody, author.changeNotes). 기대값을 글자로 적는 까닭과 본체의 종료 코드는 memoTests와 같고, 바탕을 모두 켠 값으로 두는 까닭은 cardPathsTests와 같다.
function changeNotesTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const author = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "author");
  const byDefault = { changeNotesBody: author?.changeNotesBody, changeNotes: author?.changeNotes };
  if (!same(byDefault, { changeNotesBody: false, changeNotes: false })) bad.push(`차트 기본값 author의 두 값이 모두 끔이 아니다(${show(byDefault)}). 작성을 켠 모든 클러스터가 켜진다`);
  const dir = tempDir("olive-change-notes");
  for (const [name, overlay, match, ci = ["author"]] of [
    ["body-no-tools", { changeNotesBody: true }, "author.changeNotesBody needs author.bodyTools"],
    ["supervisor-alone", { bodyTools: true, changeNotes: true }, "author.changeNotes with author.bodyTools needs author.changeNotesBody", ["session", "author"]],
    ["body-quoted", { changeNotesBody: "on" }, "'/author/changeNotesBody'"],
    ["supervisor-quoted", { changeNotes: "on" }, "'/author/changeNotes'"],
  ] as [string, unknown, string, string[]?][]) {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify({ author: overlay }));
    const r = helmTemplate("olive", OLIVE_CHART, "olive-control", [...ci.map((x) => `${OLIVE_CHART}/ci/${x}.yaml`), f]);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  for (const c of clusterNames()) {
    const all = oliveAllOn(c);
    // 급히 끄는 PR이 이 값들에 걸렸을 때, 함께 끌 값을 오류 글이 말해 주는지까지 본다.
    const tools = ["cluster.olive.authorChangeNotesBody는 cluster.olive.authorBodyTools가 true일 때만 켠다", "authorBodyTools를 끄려면 authorChangeNotesBody와 reviewerBodyTools도 함께 끄고 세션 판을 올린다. authorChangeNotes는 나중에 꺼도 된다"];
    for (const [name, olive, want] of [
      ["본체의 변경 도구만 끔", { authorBodyTools: false }, tools],
      ["두 값만 켠 채 본체의 변경 도구를 끔", { ...oliveOff("authorBodyTools"), authorChangeNotesBody: true, authorChangeNotes: true }, tools],
      ["감독을 켠 채 본체의 값을 끔", { authorChangeNotesBody: false }, ["cluster.olive.authorChangeNotes는 cluster.olive.authorBodyTools가 true이면 authorChangeNotesBody도 true일 때만 켠다", "authorChangeNotesBody만 끄려면 authorChangeNotes도 함께 끄고"]],
    ] as [string, Record<string, unknown>, string[]][]) {
      const f = join(dir, `root-${c}-${Object.keys(olive).length}-${Object.keys(olive)[0]}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive: mergeValues(all, olive) } }));
      const v = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
      if (v.ok || !want.every((m) => v.out.includes(m))) bad.push(`${c} ${name}: root 렌더가 ${show(want)}로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    const rest = ["reading", "pull-review", "search-memory", "memos", "knowledge", "reply-start", "remember", "ask-forget"];
    const [app, session, supervisor] = ["Application/olive", "Deployment/session", "Deployment/supervisor"];
    let on: Doc[] | undefined;
    for (const [name, off, wantCommand, wantEnv, wantChanged] of [
      ["모두 켬", {}, ["publish", ...rest, "change-notes"], "on", []],
      // 본체만 켠 모양이다. 켜는 차례와 끄는 차례의 가운데 단계이고, 세션 파드는 그대로다.
      ["감독만 끔", oliveOff("authorChangeNotes"), ["publish", ...rest, "change-notes"], undefined, [app, supervisor]],
      ["둘 다 끔", oliveOff("authorChangeNotesBody"), ["publish", ...rest], undefined, [app, session, supervisor]],
      // 두 값을 건드리지 않고 리뷰의 도구만 끌 수 있다.
      ["리뷰의 본체 도구를 끔", oliveOff("reviewerBodyTools"), ["author", ...rest, "change-notes"], "on", [app, session]],
      // 급히 끄는 PR이다. 감독의 값은 켠 채라 감독이 다시 뜨지 않고 도는 작업이 끊기지 않는다.
      ["본체의 변경 도구를 급히 끔", { ...oliveOff("authorBodyTools"), authorChangeNotes: true }, rest, "on", [app, session]],
    ] as [string, Record<string, unknown>, string[], string | undefined, string[]][]) {
      const docs = checkedRender(base, c, mergeValues(all, off));
      if (typeof docs === "string") {
        bad.push(`${c} ${name}: 렌더가 걸렸다: ${docs}`);
        continue;
      }
      on ??= docs;
      const got = bodyAndSupervisorOf(docs, c);
      if (!same(got.command, [...BODY_COMMAND, ...wantCommand])) bad.push(`${c} ${name}: 본체 command가 ${show(got.command)}다(기대 ${show([...BODY_COMMAND, ...wantCommand])})`);
      if (got.env.OLIVE_CHANGE_NOTES !== wantEnv) bad.push(`${c} ${name}: 감독의 OLIVE_CHANGE_NOTES가 ${show(got.env.OLIVE_CHANGE_NOTES)}다(기대 ${show(wantEnv)})`);
      const before = new Set(on.map(full));
      const changed = docs.filter((d) => !before.has(full(d))).map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).sort();
      if (docs.length !== on.length || !same(changed, wantChanged)) bad.push(`${c} ${name}: 모두 켠 렌더와 다른 문서가 ${show(changed)}다(기대 ${show(wantChanged)})`);
    }
    // 본체의 다른 인자 없이 author 바로 뒤에 오는 모양이다.
    const alone = bodyAndSupervisor(base, c, mergeValues(all, oliveOff("reviewer", "reader", "memoKeep", "memoSearch", "replyStartBody", "forgetBodyTools")));
    if (typeof alone === "string") bad.push(`${c} 작성 말고는 본체의 값 없이 켬: 렌더가 걸렸다: ${alone}`);
    else if (!same(alone.command, [...BODY_COMMAND, "author", "change-notes"])) bad.push(`${c} 작성 말고는 본체의 값 없이 켬: 본체 command가 ${show(alone.command)}다`);
  }
  return bad;
}

// 작성 실행을 토큰 수에서 멈추는 값(author.limits.stopTokens)과 git 안내를 끄는 값(author.gitNotes). 기대값을 글자로 적는 까닭은 memoTests와 같다: 읽는 쪽은 작성 이미지의 프로그램이다.
// 바탕은 모두 켠 값(oliveAllOn)이다. 다른 스위치를 하나씩 끈 렌더가 이 값들을 켠 채 서는지는 oliveOffTests가 본다.
function authorStopTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const author = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "author");
  const byDefault = { stopTokens: author?.limits?.stopTokens, gitNotes: author?.gitNotes };
  if (!same(byDefault, { stopTokens: "", gitNotes: true })) bad.push(`차트 기본값 author의 두 값이 빈 글과 true가 아니다(${show(byDefault)}). root는 기본값을 넘기지 않아 작성을 켠 모든 클러스터가 바뀐다`);
  const dir = tempDir("olive-author-stop");
  const chart = (name: string, overlay: unknown, ci = "author") => {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify({ author: overlay }));
    return helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/${ci}.yaml`, f]);
  };
  const profiles = (docs: any[]): Record<string, any> => Object.fromEntries(docs.filter((d) => d?.kind === "ConfigMap" && d.metadata?.name === PROFILE_CONFIGMAP).map((d) => [d.metadata.namespace, JSON.parse(d.data[PROFILE_KEY])]));
  const plain = { OLIVE_AUTHOR_AUTH: "subscription", OLIVE_MODEL_RELAY_URL: "http://10.43.0.37:8083", HTTPS_PROXY: "http://10.43.0.36:3128" };
  // ci/reviewer.yaml에는 다른 작업자의 프로필이 모두 있다. 작성의 env 말고 달라진 칸이 있으면 다른 역할로 샌 것이다.
  const before = chart("before", {}, "reviewer");
  const without = profiles(before.ok ? parseAll(before.out) : []);
  if (Object.keys(without).sort().join(" ") !== "olive-author olive-diagnosis olive-reader olive-reviewer") bad.push(`ci/reviewer.yaml 렌더의 역할 프로필이 넷이 아니다(이 시험의 전제): ${before.ok ? Object.keys(without).join("·") : before.out.trim().slice(0, 400)}`);
  for (const [name, overlay, more] of [
    ["기본값", {}, {}],
    ["토큰 수만", { limits: { runTokens: 150000, stopTokens: 150000 } }, { OLIVE_AUTHOR_STOP_TOKENS: "150000" }],
    ["백만을 넘는 수", { limits: { runTokens: 999999999, stopTokens: 1500000 } }, { OLIVE_AUTHOR_STOP_TOKENS: "1500000" }],
    ["가장 큰 수", { limits: { runTokens: 999999999, stopTokens: 999999999 } }, { OLIVE_AUTHOR_STOP_TOKENS: "999999999" }],
    ["git 안내만", { gitNotes: false }, { OLIVE_AUTHOR_GIT_NOTES: "off" }],
    ["둘 다", { limits: { stopTokens: 1 }, gitNotes: false }, { OLIVE_AUTHOR_STOP_TOKENS: "1", OLIVE_AUTHOR_GIT_NOTES: "off" }],
  ] as [string, unknown, Record<string, string>][]) {
    const r = chart("profile", overlay, "reviewer");
    const got = profiles(r.ok ? parseAll(r.out) : []);
    const want = { ...without, "olive-author": { ...without["olive-author"], env: { ...plain, ...more } } };
    if (!r.ok || !same(got, want)) bad.push(`${name}: 역할 프로필이 기대와 다르다: ${r.ok ? show(Object.fromEntries(Object.entries(got).map(([k, p]) => [k, p.env]))) : r.out.trim().slice(0, 400)}`);
  }
  for (const [name, overlay, match] of [
    ["over-budget", { limits: { runTokens: 150000, stopTokens: 150001 } }, "author.limits.stopTokens (150001) must not exceed author.limits.runTokens (150000): a run could spend more than the ledger reserves for it. Lower cluster.olive.authorStopTokens, or raise author.limits.runTokens in the same change"],
    ["stop-quoted", { limits: { stopTokens: "1000" } }, "/author/limits/stopTokens"],
    ["stop-zero", { limits: { stopTokens: 0 } }, "/author/limits/stopTokens"],
    ["stop-negative", { limits: { stopTokens: -1 } }, "/author/limits/stopTokens"],
    ["stop-fraction", { limits: { stopTokens: 1000.5 } }, "/author/limits/stopTokens"],
    ["stop-ten-digits", { limits: { stopTokens: 1000000000 } }, "/author/limits/stopTokens"],
    ["notes-quoted", { gitNotes: "false" }, "/author/gitNotes"],
  ] as [string, unknown, string][]) {
    const r = chart(name, overlay);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  // 작성을 끈 차트는 두 값을 읽지 않는다. 예산보다 큰 값이 남아 있어도 작성을 끄는 PR이 막히지 않는다.
  const [off, none] = [chart("off", { enabled: false, limits: { runTokens: 150000, stopTokens: 150001 }, gitNotes: false }), chart("none", { enabled: false })];
  if (!off.ok || !none.ok || off.out !== none.out) bad.push(`작성을 끈 렌더가 두 값에 따라 달라진다: ${off.ok ? "문서가 다름" : off.out.trim().slice(0, 400)}`);

  const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  for (const c of clusterNames()) {
    const root = (name: string, olive: Record<string, unknown>) => {
      const f = join(dir, `root-${c}-${name}.json`);
      writeFileSync(f, JSON.stringify({ cluster: { olive } }));
      return helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, f]);
    };
    for (const [name, value, seen] of [
      ["quoted", "1000", '"1000"'],
      ["zero", 0, "0"],
      ["negative", -1, "-1"],
      ["fraction", 1000.5, "1000.5"],
      ["ten-digits", 1000000000, "1000000000"],
      ["bool", true, "true"],
    ] as [string, unknown, string][]) {
      const want = `cluster.olive.authorStopTokens(작성 실행 하나를 멈추는 토큰 수)는 빈 글이나 따옴표 없는 1~9자리 양의 정수다(지금 ${seen})`;
      const v = root(name, { authorStopTokens: value });
      if (v.ok || !v.out.includes(want)) bad.push(`${c} ${name}: root 렌더가 "${want}"로 멈추지 않았다: ${v.ok ? "렌더됨" : v.out.trim().slice(0, 300)}`);
    }
    // 예산을 모르는 root는 큰 수도 그대로 넘긴다. 예산과 견주는 것은 위에서 본 차트다.
    const passed = root("passed", mergeValues(oliveAllOn(c), { authorStopTokens: 1500000 }));
    const app = parseAll(passed.ok ? passed.out : "").find((d: any) => d?.kind === "Application" && d.metadata?.name === "olive");
    const got = getPath(app, "spec.source.helm.valuesObject.author");
    if (!same({ limits: got?.limits, gitNotes: got?.gitNotes }, { limits: { stopTokens: 1500000 }, gitNotes: false })) bad.push(`${c}: root가 넘긴 author의 두 값이 다르다: ${passed.ok ? show(got) : passed.out.trim().slice(0, 300)}`);

    const all = oliveAllOn(c);
    const [appDoc, session, profile, executor] = ["Application/olive", "Deployment/session", "ConfigMap/olive-role-profile", "Deployment/executor"];
    let on: Doc[] | undefined;
    for (const [name, over, wantEnv, wantChanged] of [
      ["둘 다 켬", {}, { OLIVE_AUTHOR_STOP_TOKENS: "1", OLIVE_AUTHOR_GIT_NOTES: "off" }, []],
      // 판을 올리지 않고 값만 바꾸면 작성 실행기만 다시 뜬다. 감독과 세션은 그대로다.
      ["토큰 수만 비움", { authorStopTokens: "" }, { OLIVE_AUTHOR_GIT_NOTES: "off" }, [appDoc, profile, executor]],
      ["git 안내만 되돌림", { authorGitNotes: true }, { OLIVE_AUTHOR_STOP_TOKENS: "1" }, [appDoc, profile, executor]],
      ["둘 다 되돌림", { authorStopTokens: "", authorGitNotes: true }, {}, [appDoc, profile, executor]],
      // "고쳐 줘"를 급히 끄는 PR이다. 두 값을 켠 채 두어도 서고, 세션만 다시 떠 도는 작성이 끊기지 않는다.
      ["본체의 변경 도구를 급히 끔", { ...oliveOff("authorBodyTools"), authorChangeNotes: true }, { OLIVE_AUTHOR_STOP_TOKENS: "1", OLIVE_AUTHOR_GIT_NOTES: "off" }, [appDoc, session]],
    ] as [string, Record<string, unknown>, Record<string, string>, string[]][]) {
      const docs = checkedRender(base, c, mergeValues(all, over));
      if (typeof docs === "string") {
        bad.push(`${c} ${name}: 렌더가 걸렸다: ${docs}`);
        continue;
      }
      on ??= docs;
      const env = profiles(docs.filter((d) => sourceOf(d.origin).cluster === c).map((d) => d.obj))["olive-author"]?.env;
      if (!same(env, { ...plain, ...wantEnv })) bad.push(`${c} ${name}: 작성 프로필의 env가 ${show(env)}다(기대 ${show({ ...plain, ...wantEnv })})`);
      const was = new Set(on.map(full));
      const changed = docs.filter((d) => !was.has(full(d)));
      const names = changed.map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).sort();
      const elsewhere = changed.filter((d) => [profile, executor].includes(`${d.obj.kind}/${d.obj.metadata?.name}`) && nsOf(d) !== "olive-author");
      if (docs.length !== on.length || !same(names, [...wantChanged].sort()) || elsewhere.length > 0) bad.push(`${c} ${name}: 둘 다 켠 렌더와 다른 문서가 ${show(changed.map(id))}다(기대 ${show(wantChanged)}, 프로필과 실행기는 ns olive-author)`);
    }
  }
  return bad;
}

// 값 파일이 작성, 리뷰, 읽기를 켠 뒤에도 이 묶음의 바탕(authorOffBase)이 서는지. 값 파일의 지금 상태에 기대지 않게 두 클러스터를 켠 값으로 덮고 시작한다.
// 끈 렌더는 켜기 전과 같아야 하고, 고정 셸 읽기 실행기는 그 프로필이 있는 시험 클러스터에만 남아야 한다. base는 authorOffBase의 결과다.
// 값 파일은 감독에 계정을 더 붙이고 격리 읽기의 차례까지 적은 것으로 본다. 견주는 쪽은 그 차례만 비운 것이라, 끄면서 계정이나 다른 차례까지 지우면 다르다고 나온다.
function readerOffTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const accounts = (isolated_reader: string[]) => ({ extraAccounts: [{ name: "ci-reader-account", revision: "ci-reader-1" }], accountOrders: { orchestrator: ["claude-olive"], diagnosis: ["claude-olive"], isolated_reader } });
  const before = authorOffBase(base, Object.fromEntries(clusterNames().map((c) => [c, { cluster: { olive: accounts([]) } }])));
  if (typeof before === "string") return [`계정을 더 붙인 값 파일에서 시작한 ${before}`];
  const on = (workerExecutors: unknown): RootOverlay => ({ cluster: { olive: { ...accounts(["ci-reader-account"]), workerExecutors, reader: true, readerAssign: true, readerRunTokens: 200000, readerBodyTools: true, author: true, authorBodyTools: true, reviewer: true, ...Object.fromEntries(Object.keys(oliveOff("reviewer")).map((k) => [k, true])), reviewerRunTokens: 100000, pullReviewRunTokens: 100000 } } });
  const off = authorOffBase(base, { prod: on(["diagnosis", "reader"]), vm: on(true) });
  if (typeof off === "string") return [`작성, 리뷰, 읽기를 켠 값 파일에서 시작한 ${off}`];
  for (const variant of [REAL, FORCED]) {
    if (!same(off.deployed[variant], before.deployed[variant])) bad.push(`읽기를 켠 값 파일에서 시작한 끈 렌더(${variant})가 켜기 전과 다르다`);
    for (const [c, want] of [["prod", 0], ["vm", 1]] as const) {
      const got = off.deployed[variant].filter((d) => sourceOf(d.origin).cluster === c && d.obj.kind === "Deployment" && nsOf(d) === "olive-reader").length;
      if (got !== want) bad.push(`읽기를 켠 값 파일에서 시작한 끈 렌더(${variant}): ${c}의 읽기 실행기가 ${got}개다(기대 ${want})`);
    }
  }
  return bad;
}

// checkDiagnosis와 진단을 켠 실행기 표가 계약을 깬 렌더를 거절하는지. 켠 ci 렌더(ci/diagnosis.yaml)의 문서를 하나씩 바꾼다.
function diagnosisTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  // 사례마다 이 렌더 하나와 이 파드를 보는 검사만 돌린다. 저장소 전체 렌더에 걸면 사례 수만큼 느려진다.
  const small: OliveInput = { ...base, charts: { ...base.charts, [OLIVE_CHART]: base.charts[OLIVE_CHART].filter((d) => d.origin === CI_DIAGNOSIS) }, deployed: {} };
  const run = (i: OliveInput) => [
    ...checkDiagnosis(targets, i.charts, i.deployed),
    ...checkExecutorSplit(targets, i.charts, i.deployed),
    ...checkRoleProfile(targets, i.charts, i.deployed),
    ...checkOliveIsolation(i.charts[OLIVE_CHART], i.targets, null),
    ...checkSupervisorEnv(targets, i.charts, i.deployed, i.keySwitch),
  ];
  const clean = run(small);
  if (clean.length > 0) bad.push(`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`);
  const pick = (i: OliveInput, kind: string, ns: string, name: string) => {
    const d = i.charts[OLIVE_CHART].find((x) => x.origin === CI_DIAGNOSIS && x.obj.kind === kind && nsOf(x) === ns && x.obj.metadata?.name === name);
    if (!d) throw new Error(`${CI_DIAGNOSIS}에 ${kind} ${ns}/${name}이 없다`);
    return d.obj;
  };
  const pod = (i: OliveInput) => pick(i, "Deployment", "olive-diagnosis", "executor").spec.template.spec;
  const role = (i: OliveInput) => pod(i).containers.find((c: any) => c.name === "role");
  const fetch = (i: OliveInput) => pod(i).initContainers.find((c: any) => c.name === "fetch");
  const fetchEnv = (i: OliveInput, n: string) => fetch(i).env.find((e: any) => e.name === n);
  const policy = (i: OliveInput) => pick(i, "NetworkPolicy", "olive-diagnosis", "executor-to-diagnosis").spec;
  const envoy = (i: OliveInput, change: (cfg: any) => void) => {
    const cm = pick(i, "ConfigMap", "olive-diagnosis-egress", "diagnosis-egress");
    const cfg = Bun.YAML.parse(cm.data["envoy.yaml"]);
    change(cfg);
    cm.data["envoy.yaml"] = JSON.stringify(cfg);
  };
  const listener = (cfg: any, name: string) => cfg.static_resources.listeners.find((l: any) => l.name === name);
  const allowed = (cfg: any) => listener(cfg, "connect").filter_chains[0].filters[0].typed_config.route_config.virtual_hosts.find((v: any) => v.name === "allowed");
  const names = (cfg: any) => listener(cfg, "sni_gate").filter_chains[0].filter_chain_match;
  const releaseRoute = (cfg: any) => listener(cfg, "release").filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes[0];
  const profile = (i: OliveInput, change: (p: any) => void) => {
    const cm = pick(i, "ConfigMap", "olive-diagnosis", "olive-role-profile");
    const p = JSON.parse(cm.data["profile.json"]);
    change(p);
    cm.data["profile.json"] = JSON.stringify(p);
  };
  const add = (i: OliveInput, obj: any) => i.charts[OLIVE_CHART].push({ origin: CI_DIAGNOSIS, obj });
  const supCtr = (i: OliveInput) => pick(i, "Deployment", "olive-control", "supervisor").spec.template.spec.containers[0];
  const supEnv = (i: OliveInput, n: string, value: string) => {
    const e = supCtr(i).env.find((x: any) => x.name === n);
    if (!e) throw new Error(`${CI_DIAGNOSIS}의 감독에 env ${n}이 없다`);
    e.value = value;
  };
  // 값 파일과의 차이. 렌더된 env만 고친 사례에는 늘 함께 난다.
  const offValue = (n: string) => `env ${n}`;
  // 셋째 칸은 기대 위반의 문구다. 두 규칙이 함께 보는 것은 둘을 적고, 적은 문구가 모두 나와야 한다.
  const cases: [string, (i: OliveInput) => void, string | string[]][] = [
    ["터널 문에 배포처 이름", (i) => envoy(i, (c) => allowed(c).domains.push("downloads.claude.ai:443")), "CONNECT 허용 이름이"],
    ["터널 문에서 모델 이름을 뺌", (i) => envoy(i, (c) => { allowed(c).domains = []; }), "CONNECT 허용 이름이"],
    ["SNI에 배포처 이름", (i) => envoy(i, (c) => names(c).server_names.push("downloads.claude.ai")), "SNI 허용 이름"],
    ["SNI에서 모델 이름을 뺌", (i) => envoy(i, (c) => { names(c).server_names = []; }), "SNI 허용 이름"],
    ["배포본 문이 모든 경로를 받음", (i) => envoy(i, (c) => { releaseRoute(c).match = { prefix: "/" }; }), "배포본 문의 listeners가"],
    ["배포본 문이 질의 문자열을 받음", (i) => envoy(i, (c) => { releaseRoute(c).match.headers.pop(); }), "배포본 문의 listeners가"],
    ["배포본 문이 musl 경로를 냄", (i) => envoy(i, (c) => { releaseRoute(c).match.path = releaseRoute(c).match.path.replace("linux-x64", "linux-x64-musl"); }), "배포본 문의 listeners가"],
    ["배포본 문의 인증서 이름 대조를 뺌", (i) => envoy(i, (c) => {
      delete c.static_resources.clusters.find((x: any) => x.name === "release").transport_socket.typed_config.common_tls_context.validation_context.match_typed_subject_alt_names;
    }), "배포본 문의 clusters가"],
    ["배포본 문이 다른 호스트로 감", (i) => envoy(i, (c) => {
      c.static_resources.clusters.find((x: any) => x.name === "release").load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address.address = "example.com";
    }), "배포본 문의 clusters가"],
    ["이름이 다른 셋째 문", (i) => envoy(i, (c) => c.static_resources.listeners.push({ ...listener(c, "release"), name: "extra" })), "Envoy 설정이 sandbox 프록시"],
    ["출구 ingress를 읽기 실행기에도", (i) => {
      pick(i, "NetworkPolicy", "olive-diagnosis-egress", "diagnosis-egress").spec.ingress[0].from.push(peer("olive-reader", { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "executor" }));
    }, "ingress가 진단 실행기"],
    ["출구 egress의 사설 대역 예외를 뺌", (i) => { pick(i, "NetworkPolicy", "olive-diagnosis-egress", "diagnosis-egress").spec.egress[1].to[0].ipBlock.except.pop(); }, "egress(DNS와 인터넷 443"],
    ["출구 ns에 Secret", (i) => add(i, { apiVersion: "v1", kind: "Secret", metadata: { name: "x", namespace: "olive-diagnosis-egress" } }), "프록시 문서만 둔다"],
    ["출구 프록시 문서가 모두 없음", (i) => { i.charts[OLIVE_CHART] = i.charts[OLIVE_CHART].filter((d) => nsOf(d) !== "olive-diagnosis-egress" && d.obj.metadata?.name !== "olive-diagnosis-egress"); }, "진단 출구 프록시 문서(0개)가"],
    ["출구 Service가 없음", (i) => { i.charts[OLIVE_CHART] = i.charts[OLIVE_CHART].filter((d) => !(d.obj.kind === "Service" && nsOf(d) === "olive-diagnosis-egress")); }, ["/Service diagnosis-egress이 0개다", "Envoy 리스너 포트", "배포본 문의 listeners가", "ingress가 진단 실행기"]],
    ["출구 ns의 restricted를 뺌", (i) => {
      delete i.charts[OLIVE_CHART].find((d) => d.obj.kind === "Namespace" && d.obj.metadata?.name === "olive-diagnosis-egress")!.obj.metadata.labels["pod-security.kubernetes.io/enforce"];
    }, "enforce: restricted가 없다"],
    ["출구 ns의 기본 거부에서 Egress를 뺌", (i) => { pick(i, "NetworkPolicy", "olive-diagnosis-egress", "default-deny").spec.policyTypes = ["Ingress"]; }, "default-deny가 ns 전체의"],
    ["터널 문의 포트가 다름", (i) => envoy(i, (c) => { listener(c, "connect").address.socket_address.port_value = 8080; }), "Envoy 리스너 포트"],
    ["출구 이미지가 다름", (i) => { pick(i, "Deployment", "olive-diagnosis-egress", "diagnosis-egress").spec.template.spec.containers[0].image = `docker.io/envoyproxy/envoy@sha256:${"a".repeat(64)}`; }, "Envoy 이미지"],
    ["출구에 서비스 계정 토큰", (i) => { pick(i, "Deployment", "olive-diagnosis-egress", "diagnosis-egress").spec.template.spec.automountServiceAccountToken = true; }, "automountServiceAccountToken이 false가 아니다"],
    ["출구에 Secret 볼륨", (i) => { pick(i, "Deployment", "olive-diagnosis-egress", "diagnosis-egress").spec.template.spec.volumes.push({ name: "k", secret: { secretName: "k" } }); }, "볼륨은 ConfigMap diagnosis-egress 하나여야 한다"],
    ["출구 정책이 다른 파드를 고름", (i) => { pick(i, "NetworkPolicy", "olive-diagnosis-egress", "diagnosis-egress").spec.podSelector.matchLabels["app.kubernetes.io/component"] = "egress-proxy"; }, "가 프록시 파드 라벨"],
    ["출구 정책이 Egress를 막지 않음", (i) => { pick(i, "NetworkPolicy", "olive-diagnosis-egress", "diagnosis-egress").spec.policyTypes = ["Ingress"]; }, "policyTypes가 Ingress·Egress가 아니다"],
    ["출구 주소 바꿈", (i) => { pick(i, "Service", "olive-diagnosis-egress", "diagnosis-egress").spec.clusterIP = "10.43.0.40"; }, "출구 Service가 10.43.0.35의 두 문"],
    ["진단 ns에 인터넷 443", (i) => { policy(i).egress.push({ to: [{ ipBlock: { cidr: "0.0.0.0/0" } }], ports: tcp(443) }); }, "egress가 감독, 출구 프록시의 두 문, 관측 중계가 아니다"],
    ["진단 ns에 DNS", (i) => { policy(i).egress.push({ to: [peer("kube-system", { "k8s-app": "kube-dns" })], ports: [{ protocol: "UDP", port: 53 }] }); }, "egress가 감독, 출구 프록시의 두 문, 관측 중계가 아니다"],
    ["진단이 세션 출구로", (i) => { policy(i).egress[0].to.push(peer("olive-egress", { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "egress-proxy" })); }, "egress가 감독, 출구 프록시의 두 문, 관측 중계가 아니다"],
    ["진단 ns의 기본 거부에서 Egress를 뺌", (i) => { pick(i, "NetworkPolicy", "olive-diagnosis", "default-deny").spec.policyTypes = ["Ingress"]; }, ["전체 거부 정책이 하나가 아니다"]],
    ["진단 ns에 ingress", (i) => { policy(i).ingress = [{}]; }, "ingress 허용이 있다"],
    ["프로필의 관측 주소가 다름", (i) => profile(i, (p) => { p.env.OLIVE_OBSERVATION_URL = "http://10.43.0.40:8080"; }), "진단 프로필의 env"],
    ["프로필에 env를 더함", (i) => profile(i, (p) => { p.env.ANTHROPIC_BASE_URL = "http://10.43.0.40"; }), "진단 프로필의 env"],
    ["프로필의 자격 이름이 다름", (i) => profile(i, (p) => { p.credentialEnv = "ANTHROPIC_API_KEY"; }), "진단 프로필의 credentialEnv"],
    ["프로필에서 stdin을 뺌", (i) => profile(i, (p) => { delete p.stdin; }), "진단 프로필의 stdin"],
    ["프로필의 stdin이 다른 값", (i) => profile(i, (p) => { p.stdin = "text"; }), ["진단 프로필의 stdin", 'stdin("text")이 "brief"가 아니다']],
    ["감독의 진단 env 하나가 빠짐", (i) => { supCtr(i).env = supCtr(i).env.filter((e: any) => e.name !== "OLIVE_DIAGNOSIS_QUERY_LIMIT"); }, '빠짐 ["OLIVE_DIAGNOSIS_QUERY_LIMIT"]'],
    ["감독의 토큰이 지수 표기", (i) => supEnv(i, "OLIVE_DIAGNOSIS_REQUEST_TOKENS", "2e+05"), [offValue("OLIVE_DIAGNOSIS_REQUEST_TOKENS"), "1~9자리 양의 정수가 아니다"]],
    ["감독의 배정 기한이 짧음", (i) => supEnv(i, "OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS", "359999"), [offValue("OLIVE_DIAGNOSIS_ASSIGN_DEADLINE_MS"), "배정 기한(359999)이 프로그램 상한(300000) + 60000보다 짧다"]],
    ["감독의 요청 토큰이 실행 토큰보다 작음", (i) => supEnv(i, "OLIVE_DIAGNOSIS_REQUEST_TOKENS", "199999"), [offValue("OLIVE_DIAGNOSIS_REQUEST_TOKENS"), "요청 토큰(199999)이 실행 토큰(200000)보다 작다"]],
    ["감독의 출력 토큰이 실행 토큰보다 큼", (i) => supEnv(i, "OLIVE_DIAGNOSIS_OUTPUT_TOKENS", "200001"), [offValue("OLIVE_DIAGNOSIS_OUTPUT_TOKENS"), "출력 토큰(200001)이 실행 토큰(200000)보다 크다", "진단 프로그램의 고정값 12000와 다르다"]],
    ["감독의 질문 프로필이 다름", (i) => supEnv(i, "OLIVE_DIAGNOSIS_BRIEF_PROFILE", "other-1"), [offValue("OLIVE_DIAGNOSIS_BRIEF_PROFILE"), "감독의 진단 설정: OLIVE_DIAGNOSIS_BRIEF_PROFILE("]],
    ["감독의 기대 프로필에 다른 revision", (i) => supEnv(i, "OLIVE_PROFILE_REVISIONS", '{"diagnosis":"ci-profile","isolated_reader":"other-1"}'), "OLIVE_PROFILE_REVISIONS의 isolated_reader("],
    ["감독의 정책 판이 실행기와 다름", (i) => supEnv(i, "OLIVE_POLICY_REVISION", "other-1"), "이 감독의 값("],
    ["감독의 대상 표에 진단이 없음", (i) => supEnv(i, "OLIVE_TARGETS", '[{"namespace":"olive-reader","roles":["isolated_reader"],"target":"reader"}]'), [offValue("OLIVE_TARGETS"), "진단 역할을 맡는 대상 diagnosis가 없다"]],
    ["관측 중계가 없음", (i) => { i.charts[OLIVE_CHART] = i.charts[OLIVE_CHART].filter((d) => nsOf(d) !== OBSERVATION.ns); }, "진단을 켠 렌더에 관측 중계가 없다"],
    ["fetch 이미지 태그만", (i) => { fetch(i).image = "docker.io/nicolaka/netshoot:v0.17"; }, "digest로 고정되지 않았다"],
    ["fetch 판이 latest", (i) => { fetchEnv(i, "CLAUDE_VERSION").value = "latest"; fetchEnv(i, "CLAUDE_URL").value = fetchEnv(i, "CLAUDE_URL").value.replace(/releases\/[^/]+/, "releases/latest"); }, "x.y.z로 고정되지 않았다"],
    ["fetch 판만 올림(필터를 재지 않은 판)", (i) => { fetchEnv(i, "CLAUDE_VERSION").value = "2.1.359"; fetchEnv(i, "CLAUDE_URL").value = fetchEnv(i, "CLAUDE_URL").value.replace("2.1.358", "2.1.359"); }, 'CLAUDE_VERSION("2.1.359")이 대리의 필터를 잰 판 2.1.358이 아니다'],
    ["fetch 주소가 musl", (i) => { fetchEnv(i, "CLAUDE_URL").value = fetchEnv(i, "CLAUDE_URL").value.replace("linux-x64", "linux-x64-musl"); }, "glibc 배포본"],
    ["fetch sha256이 본체의 musl 값", (i) => { fetchEnv(i, "CLAUDE_SHA256").value = getPath(readValues(`${OLIVE_CHART}/values.yaml`), "session.fetch.claude.sha256"); }, "본체가 받는 musl 배포본의 값"],
    ["fetch sha256이 빔", (i) => { fetchEnv(i, "CLAUDE_SHA256").value = ""; }, "64자 소문자 hex가 아니다"],
    ["fetch 크기 지수 표기", (i) => { fetchEnv(i, "CLAUDE_SIZE").value = "3.2646008e+08"; }, "양의 정수가 아니다"],
    ["fetch에 프록시 env", (i) => { fetch(i).env.push({ name: "HTTPS_PROXY", value: "http://10.43.0.35:3128" }); }, "env 이름("],
    ["fetch 없음", (i) => { pod(i).initContainers = pod(i).initContainers.filter((c: any) => c.name !== "fetch"); }, "파드 구성이"],
    ["fetch uid가 역할", (i) => { fetch(i).securityContext.runAsUser = 10002; }, "fetch의 실효 runAsUser"],
    ["역할의 claude-bin 쓰기", (i) => { delete role(i).volumeMounts.find((m: any) => m.name === "claude-bin").readOnly; }, "claude-bin을 readOnly: true로 붙이지 않았다"],
    ...["role-shm", "role-mqueue"].flatMap((cover): [string, (i: OliveInput) => void, string][] => [
      [`역할의 ${cover} 쓰기`, (i) => { delete role(i).volumeMounts.find((m: any) => m.name === cover).readOnly; }, `${cover}을 readOnly: true로 붙이지 않았다(role)`],
      [`제어에 ${cover} 없음`, (i) => { const c = pod(i).containers.find((x: any) => x.name === EXECUTOR_CONTAINER); c.volumeMounts = c.volumeMounts.filter((m: any) => m.name !== cover); }, `${cover}을 executor에 붙이지 않았다`],
      [`fetch에 ${cover} 없음`, (i) => { fetch(i).volumeMounts = fetch(i).volumeMounts.filter((m: any) => m.name !== cover); }, `${cover}을 fetch에 붙이지 않았다`],
    ]),
    ["역할 uid 65532", (i) => { role(i).securityContext.runAsUser = 65532; }, "역할 컨테이너의 실효 runAsUser"],
    ["역할의 쓰기 가능한 루트", (i) => { role(i).securityContext.readOnlyRootFilesystem = false; }, "securityContext.readOnlyRootFilesystem"],
    ["역할에 capability", (i) => { role(i).securityContext.capabilities = { drop: ["ALL"], add: ["NET_ADMIN"] }; }, ["securityContext.capabilities", "capability NET_ADMIN를 더하지 않는다"]],
    ["역할에 서비스 계정 토큰", (i) => { pod(i).automountServiceAccountToken = true; }, "파드의 automountServiceAccountToken이"],
    ["역할에 효과 서명 키 Secret", (i) => { role(i).volumeMounts.push({ name: "effect-signing", mountPath: "/k", readOnly: true }); }, "비밀·PVC 볼륨 effect-signing"],
    ["역할 env에 Secret", (i) => { role(i).env.push({ name: "X", valueFrom: { secretKeyRef: { name: "x", key: "y" } } }); }, "env X에 valueFrom을 두지 않는다"],
    ["hostPath 볼륨", (i) => { pod(i).volumes.push({ name: "host", hostPath: { path: "/" } }); }, ["파드 볼륨 host은 표에 없다", "hostPath 볼륨 host을 쓰지 않는다"]],
    ["역할 이미지가 읽기 역할의 것", (i) => { role(i).image = `example.invalid/olive-role-isolated-reader@sha256:${"1".repeat(64)}`; }, "이미지(ghcr.io/ukyi-app/olive-diagnosis@sha256:"],
  ];
  for (const [name, mutate, match] of cases) {
    const i = structuredClone(small);
    mutate(i);
    const got = run(i);
    const want = [match].flat();
    // 기대한 문구 밖의 위반이 섞이면 그 단언이 사라져도 초록으로 남는다.
    if (!want.every((m) => got.some((v) => v.message.includes(m))) || !got.every((v) => want.some((m) => v.message.includes(m)))) bad.push(`${name}: "${want.join('", "')}" 위반만 나야 한다(걸린 것: ${got.map(fmt).join("; ") || "없음"})`);
  }
  // 끈 렌더(ci/enabled.yaml)에 켠 렌더의 길이 남은 모양.
  const leak = structuredClone(base);
  leak.charts[OLIVE_CHART].push({ origin: CI_ENABLED, obj: structuredClone(pick(small, "NetworkPolicy", "olive-diagnosis", "executor-to-diagnosis")) });
  const leaked = checkDiagnosis(targets, leak.charts, leak.deployed);
  if (leaked.length !== 1 || !leaked[0].message.includes("egress가 감독 하나가 아니다")) bad.push(`끈 렌더에 남은 진단 egress를 거절하지 않았다(걸린 것: ${leaked.map(fmt).join("; ") || "없음"})`);
  if (!checkDiagnosis(targets, base.charts, base.deployed, { diagnosis: { enabled: true } }).some((v) => v.message.includes("diagnosis.enabled 기본값은 false"))) bad.push("차트 기본값 true를 거절하지 않았다");
  const noCi = structuredClone(base);
  noCi.charts[OLIVE_CHART] = noCi.charts[OLIVE_CHART].filter((d) => ![CI_DIAGNOSIS, CI_AUTHOR, CI_REVIEWER, CI_READER].includes(d.origin));
  if (!checkDiagnosis(targets, noCi.charts, noCi.deployed).some((v) => v.message.includes("켠 차트 ci 렌더가 없다"))) bad.push("진단을 켠 ci 렌더가 없는데 빈 통과로 두었다");
  bad.push(...fetchScriptTests(fetch(small).args[0]));

  // 스위치 하나로 모두 사라진다: ci/diagnosis.yaml에서 스위치만 끈 렌더가 진단 값이 없는 렌더와 글자까지 같다.
  const dir = tempDir("olive-diagnosis");
  const chart = (file: string, name: string, overlay: unknown) => {
    const f = join(dir, `${name}.json`);
    writeFileSync(f, JSON.stringify(overlay));
    return helmTemplate("olive", OLIVE_CHART, "olive-control", [`${OLIVE_CHART}/ci/${file}.yaml`, f]);
  };
  const [off, without] = [chart("diagnosis", "off", { diagnosis: { enabled: false } }), chart("enabled", "without", {})];
  if (!off.ok || !without.ok || off.out !== without.out) bad.push("ci/diagnosis.yaml에서 diagnosis.enabled만 끈 렌더가 진단 값이 없는 ci/enabled.yaml 렌더와 다르다(스위치 밖에 남은 문서나 두 ci 값의 다른 칸)");
  // 켤 수 없는 값은 차트가 멈춘다.
  const stops: [string, unknown, string][] = [
    ["no-digest", { diagnosis: { image: { digest: "" } } }, "diagnosis.image.digest is required when diagnosis.enabled is true"],
    ["tag", { diagnosis: { image: { digest: "latest" } } }, "/diagnosis/image/digest"],
    ["no-executor", { workerExecutors: { enabled: ["reader"] } }, "diagnosis.enabled needs the executor diagnosis in workerExecutors.enabled"],
    ["no-relay", { observationRelay: { enabled: false } }, "diagnosis.enabled needs observationRelay.enabled"],
    ["same-port", { diagnosis: { egress: { releasePort: 3128 } } }, "diagnosis.egress.port and diagnosis.egress.releasePort must differ"],
    ["version-latest", { diagnosis: { fetch: { claude: { version: "latest" } } } }, "/diagnosis/fetch/claude/version"],
    ["version-musl", { diagnosis: { fetch: { claude: { version: "2.1.358/linux-x64-musl" } } } }, "/diagnosis/fetch/claude/version"],
    ["no-sha", { diagnosis: { fetch: { claude: { sha256: "" } } } }, "/diagnosis/fetch/claude/sha256"],
    ["deadline-short", { diagnosis: { limits: { assignDeadlineMs: 359999 } } }, "diagnosis.limits.assignDeadlineMs must be at least"],
    ["output-over-run", { diagnosis: { limits: { outputTokens: 200001 } } }, "diagnosis.limits.outputTokens must not exceed"],
    ["request-under-run", { diagnosis: { limits: { requestTokens: 199999 } } }, "diagnosis.limits.requestTokens must not be below"],
    ["limit-zero", { diagnosis: { limits: { queries: 0 } } }, "/diagnosis/limits/queries"],
    ["test-jobs", { supervisor: { test: { jobs: true } } }, "diagnosis.enabled cannot be combined with supervisor.test.jobs"],
    ["reader-revision", { roleProfiles: { isolated_reader: { revision: "other-1" } } }, "roleProfiles.isolated_reader.revision is other-1 but diagnosis.profileRevision is ci-profile"],
  ];
  for (const [name, overlay, match] of stops) {
    const r = chart("diagnosis", name, overlay);
    if (r.ok || !r.out.includes(match)) bad.push(`${name}: 차트 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }
  // 경계는 렌더되고, 백만 이상의 수도 감독이 받는 십진 글자로 나온다.
  const edge = chart("diagnosis", "edge", { diagnosis: { limits: { programMs: 1000000, assignDeadlineMs: 1060000, runTokens: 2000000, outputTokens: 2000000, requestTokens: 2000000 } } });
  const edgeEnv = parseAll(edge.ok ? edge.out : "").find((o: any) => o?.kind === "Deployment" && o.metadata?.name === "supervisor")?.spec?.template?.spec?.containers?.[0];
  const edgeGot = Object.keys(DIAGNOSIS_ENV_VALUES).map((n) => plainOne(envOf(edgeEnv, n)));
  if (!same(edgeGot, ["1000000", "1060000", "2000000", "2000000", "60", "2000000", "ci-profile"])) bad.push(`경계의 한도로 켠 렌더의 감독 env가 다르다: ${edge.ok ? show(edgeGot) : edge.out.trim().slice(0, 400)}`);
  // 감독은 대상 표에서 id와 역할의 이름 diagnosis를 글자로 찾는다. 대상 표가 달라진 차트는 렌더가 멈춘다.
  const moved = join(tempDir("olive-diagnosis-targets"), "olive");
  cpSync(join(ROOT, OLIVE_CHART), moved, { recursive: true });
  const table = readText(OLIVE_TARGETS_FILE);
  const renamed = join(dir, "renamed.json");
  writeFileSync(renamed, JSON.stringify({ executors: { diag: getPath(readValues(`${OLIVE_CHART}/values.yaml`), "executors.diagnosis") } }));
  for (const [name, from, to, match] of [
    ["대상 id", "  - id: diagnosis\n", "  - id: diag\n", "diagnosis.enabled needs the target id diagnosis"],
    ["대상 roles", "    roles: [diagnosis]\n", "    roles: [isolated_reader]\n", "executor diagnosis needs role, one v1 role name from its roles"],
  ]) {
    if (table.split(from).length !== 2) {
      bad.push(`대상 표의 ${name}: ${show(from)}를 하나 찾지 못했다`);
      continue;
    }
    writeFileSync(join(moved, "targets.yaml"), table.replace(from, () => to));
    const r = helmTemplate("olive", moved, "olive-control", [`${OLIVE_CHART}/ci/diagnosis.yaml`, renamed]);
    if (r.ok || !r.out.includes(match)) bad.push(`대상 표의 ${name}만 바꾼 차트가 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 400)}`);
  }

  // root 배선: 클러스터 값만 켜면 그 클러스터가 올리브 검사 전부를 지난다. 이미지 digest를 채우지 않은 실제 값 렌더는 멈춘다.
  for (const c of clusterNames()) {
    // 시험 작업은 진단과 함께 켤 수 없다.
    const olive = { workerExecutors: ["diagnosis"], observationRelay: true, diagnosis: true, test: { jobs: false, frontDoor: false } };
    const clusterOverlay = { [c]: { cluster: { olive } } };
    const label = `${c}에서 진단을 켠 root 렌더`;
    if (getPath(readValues(`platform/root/values-${c}.yaml`), "cluster.olive.enabled") !== true) {
      const r = renderAll({ clusterOverlay });
      if (!r.violations.some((v) => v.message.includes("true일 때만 켠다"))) bad.push(`${label}(올리브 꺼짐)가 멈추지 않았다: ${r.violations.map(fmt).join("; ") || "통과"}`);
      continue;
    }
    if (getPath(readValues(`${OLIVE_CHART}/values.yaml`), "diagnosis.image.digest") === "") {
      const r = renderAll({ clusterOverlay });
      if (!r.violations.some((v) => v.message.includes("diagnosis.image.digest is required"))) bad.push(`${label}가 이미지 digest 없이 멈추지 않았다: ${r.violations.map(fmt).join("; ") || "통과"}`);
    }
    const r = renderAll({ ...authorOffOptions(base), clusterOverlay });
    if (r.violations.length > 0) {
      bad.push(`${label}가 실패했다: ${r.violations.map(fmt).join("; ")}`);
      continue;
    }
    const deployed = { [REAL]: r.docs, [FORCED]: r.docs };
    const pair = (on: (x: string) => unknown) => checkDiagnosis(targets, base.charts, deployed, undefined, on).filter(isClusterValuePair);
    const got = [...oliveChecks({ ...base, deployed, keySwitch: renderedKeySwitch(r.docs) }).filter((v) => !isClusterValuePair(v)), ...pair((x) => (x === c ? true : diagnosisClusterValue(x)))];
    if (got.length > 0) bad.push(`${label}가 걸렸다: ${got.map(fmt).join("; ")}`);
    if (pair((x) => (x === c ? false : diagnosisClusterValue(x))).length === 0) bad.push(`${label}를 값 false로 읽었는데 거절하지 않았다`);
    const noOwner = r.docs.filter((d) => !(sourceOf(d.origin).cluster === c && argoApps([d]).some((a) => a.obj.metadata?.name === "olive")));
    const orphan = checkDiagnosis(targets, base.charts, { [FORCED]: noOwner });
    if (orphan.length > 0) bad.push(`${label}에서 소유 Application이 빠진 것을 이 규칙이 또 냈다: ${orphan.map(fmt).join("; ")}`);
  }
  return bad;
}

// 감독 ns NetworkPolicy 계약을 맥락마다(차트 ci 렌더 하나, 실제 값 렌더의 클러스터 하나) 본다. 출처와 상관없이 감독 ns의 정책 전체가 대상이다.
// 감독 Deployment가 없는 맥락(올리브를 끈 클러스터)은 보지 않는다.
//   - 감독 Deployment는 하나다. 차트 ci·켠 root 렌더의 중복은 olive-executor-split이 내므로 여기서는 실제 렌더(REAL)만 낸다. 중복이어도 아래
//     검사는 모두 한다(중복을 핑계로 기본 거부 삭제를 놓치지 않게).
//   - default-deny가 정확히 하나이고 spec이 DENY_ALL_SPEC이다. 없으면 감독의 수신·송신 격리가 모두 사라진다.
//   - 그 밖에는 supervisor-from-clients 하나까지이고, 모양이 supervisorPolicyContract(감독 파드 라벨, 그 정책이 받는 ns)와 같다.
//   - 받는 ns는 정책에서 읽지 않는다. 같은 맥락의 값에서 따로 구한 받을 상대(supervisorClients)와 양쪽으로 견준다. 더 받아도, 덜 받아도,
//     받을 상대가 있는데 정책이 없어도 위반이다. 장부 사본 ns는 checkLedgerCopy가 켬·끔과 함께 같은 정책 목록(모든 출처)으로 본다.
//     값을 읽지 못한 맥락(소유 Application 누락)은 받을 상대를 견주지 않는다(olive-owner·olive-ignore-differences가 낸다).
function checkSupervisorPolicy(targets: Target[], charts: Record<string, Doc[]>, deployed: Record<string, Doc[]>): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-isolation", where, message });
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (!sup) return out;
  const clientTargets = targets.filter((t) => t.kind === EXECUTOR_KIND || t.kind === SESSION_KIND);
  for (const u of sessionEgressUnits(charts, deployed)) {
    const supDeps = u.olive.filter((d) => d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
    if (supDeps.length === 0) continue;
    if (supDeps.length > 1 && u.variant === REAL) push(u.where, `감독 Deployment ${sup.namespace}/${sup.deployment}가 이 렌더에 ${supDeps.length}개다. 정확히 하나여야 한다(CI는 첫 문서를, Argo CD는 마지막 문서를 고른다)`);
    const policies = u.others.filter((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace);
    const deny = policies.filter((d) => d.obj.metadata?.name === SUPERVISOR_DENY);
    if (deny.length !== 1) push(u.where, `감독 ns ${sup.namespace}의 ${SUPERVISOR_DENY}가 ${deny.length}개다(정확히 하나). 없으면 감독의 수신·송신 격리가 모두 사라진다`);
    for (const d of deny) if (!same(d.obj.spec, DENY_ALL_SPEC)) push(id(d), `감독 ns의 ${SUPERVISOR_DENY}가 ns 전체의 Ingress·Egress 거부가 아니다(${show(d.obj.spec)})`);
    for (const d of policies.filter((x) => x.obj.metadata?.name !== SUPERVISOR_DENY && x.obj.metadata?.name !== SUPERVISOR_ALLOW)) {
      push(id(d), `감독 ns ${sup.namespace}에 계약 밖 NetworkPolicy ${d.obj.metadata?.name}가 있다(${SUPERVISOR_DENY}와 ${SUPERVISOR_ALLOW}만 둔다). NetworkPolicy는 합집합이라 허용 정책 하나가 격리를 연다`);
    }
    const allow = policies.filter((d) => d.obj.metadata?.name === SUPERVISOR_ALLOW);
    if (allow.length > 1) push(u.where, `감독 ns의 ${SUPERVISOR_ALLOW}가 ${allow.length}개다(없거나 하나)`);
    const labels = supDeps[0].obj.spec?.selector?.matchLabels;
    const got = new Set<string>();
    let shapeOk = true;
    for (const d of allow) {
      const clients = allowClients(d.obj.spec);
      const want = clients && clients.length > 0 ? supervisorPolicyContract(labels, clients)[SUPERVISOR_ALLOW] : undefined;
      if (!clients || !want || !same(normalPolicy(SUPERVISOR_ALLOW, d.obj.spec), want)) {
        push(id(d), `감독 허용 정책이 계약 모양(감독 파드만, kubernetes.io/metadata.name In 받는 ns, TCP ${SUPERVISOR_PORT} 수신 하나)이 아니다(${show(d.obj.spec)})`);
        shapeOk = false;
        continue;
      }
      for (const ns of clients) got.add(ns);
    }
    const rv = u.cluster === undefined ? renderValues(u.where, deployed) : renderValues(`olive[${u.cluster}]:${OLIVE_CHART}`, deployed, u.variant);
    if (!rv || !shapeOk) continue;
    const { need, may, frontDoor } = supervisorClients(targets, rv.get, u.others, u.cluster !== undefined);
    const at = allow[0] ? id(allow[0]) : u.where;
    for (const ns of [...got].sort()) {
      if (ns === LEDGER_COPY_NS || need.has(ns) || may.has(ns)) continue;
      const owners = clientTargets.filter((t) => t.namespace === ns);
      const ids = owners.map((t) => t.id).join("·");
      if (owners.some((t) => t.declaredBy === OLIVE_CHART)) push(at, `감독 허용 정책이 렌더하지 않는 대상 ${ids}의 ns ${ns} 수신을 연다. 그 대상을 값으로 켠 렌더에서만 받는다`);
      else if (owners.length > 0 && owners.every((t) => t.declaredBy === "")) push(at, `감독 허용 정책이 아직 선언되지 않은 대상 ${ids}의 ns ${ns} 수신을 연다. 선언하는 PR이 받는 자리를 함께 연다`);
      else if (owners.length > 0) push(at, `감독 허용 정책이 이 렌더에 Deployment가 없는 대상 ${ids}(선언 ${owners.map((t) => t.declaredBy).join("·")})의 ns ${ns} 수신을 연다`);
      else push(at, `감독 허용 정책이 받을 상대가 아닌 ns ${ns} 수신을 연다(받을 상대: 켠 실행기·세션 ns, 실제 현관의 frontDoor.namespace, 켠 장부 사본 ns)`);
    }
    // 현관 ns 누락은 차트 ci·켠 root 렌더에서 checkFrontDoor가 낸다(원인 하나에 위반 하나). 실제 렌더만 여기서 낸다.
    const missing = [...need].filter((ns) => !got.has(ns) && (ns !== frontDoor || u.variant === REAL)).sort();
    if (missing.length === 0) continue;
    if (allow.length === 0) push(u.where, `감독 ns ${sup.namespace}에 ${SUPERVISOR_ALLOW}가 없는데 받을 ns(${missing.join(", ")})가 있다. 기본 거부 때문에 그 상대가 감독에 닿지 못한다`);
    else push(at, `감독 허용 정책에 받아야 할 ns ${missing.join(", ")} 수신이 없다. 기본 거부 때문에 그 상대가 감독에 닿지 못한다`);
  }
  return out;
}

// 감독 허용 정책이 받을 상대(templates/networkpolicy-supervisor.yaml의 $clients와 같은 규칙, 장부 사본 ns는 checkLedgerCopy 몫이라 뺀다).
// 정책이 아니라 그 맥락의 값(get)과 대상 표에서 구한다.
//   need: 이 차트가 선언하고 값으로 켠 실행기·세션 ns(targetOff), 실제 현관(frontDoor.live)일 때 frontDoor.namespace 한 곳(frontDoor로도 돌려준다).
//   may: 다른 차트가 선언한 실행기·세션 ns. 켬·끔은 그 차트가 정한다(대조군 O10). 실제 값 렌더(deployedRender)에서는 그 차트가 같은
//     맥락에 그 자리의 Deployment를 낼 때만, 차트 ci 렌더(다른 차트가 입력에 없다)에서는 선언만으로 받는다. 미선언(빈 declaredBy)은 받지 않는다.
// 함정: supervisor.extraClientNamespaces로 넓히는 PR은 이 규칙도 함께 고친다(아니면 넓힌 ns가 "받을 상대가 아닌 ns"로 걸린다).
function supervisorClients(targets: Target[], get: (p: string) => unknown, docs: Doc[], deployedRender: boolean): { need: Set<string>; may: Set<string>; frontDoor?: string } {
  const need = new Set<string>();
  const may = new Set<string>();
  for (const t of targets.filter((x) => x.kind === EXECUTOR_KIND || x.kind === SESSION_KIND)) {
    if (t.declaredBy === OLIVE_CHART) {
      if (!targetOff(t, get)) need.add(t.namespace);
    } else if (t.declaredBy !== "") {
      const declared = docs.some((d) => d.obj.kind === "Deployment" && sourceOf(d.origin).path === t.declaredBy && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment);
      if (!deployedRender || declared) may.add(t.namespace);
    }
  }
  // Helm의 참 판정(templates/_helpers.tpl olive.frontDoor.enabled의 if .Values.frontDoor.live).
  const live = get("frontDoor.live");
  const fdNs = get("frontDoor.namespace");
  const frontDoor = !(live === undefined || live === null || live === false || live === 0 || live === "") && isString(fdNs) && fdNs !== "" ? fdNs : undefined;
  if (frontDoor !== undefined) need.add(frontDoor);
  return { need, may, frontDoor };
}

// 렌더된 LabelSelector·NodeSelector 조건(matchExpressions)의 꼴. Kubernetes는 In·NotIn에 값이 없거나 Exists·DoesNotExist에 값이 있는
// 리소스를 거절한다(apimachinery ValidateLabelSelectorRequirement). helm 렌더와 다른 규칙은 이 꼴을 보지 않아, 값 목록을 렌더 값에서 모으는
// 정책(감독 정책의 허용 ns처럼)이 비는 조합에서 Argo CD 동기화가 멈춘다. 문서 안 어디에 있든 matchExpressions 배열을 모두 본다.
// docs: 차트 ci 렌더와 켠 root 렌더 전부(올리브 밖 차트도 같은 거절을 받으므로 출처로 거르지 않는다).
export function checkLabelSelectors(docs: Doc[]): Violation[] {
  const out: Violation[] = [];
  const walk = (v: unknown, path: string, d: Doc): void => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`, d));
    if (v === null || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      const at = `${path}.${k}`;
      if (k === "matchExpressions" && Array.isArray(x)) {
        x.forEach((e: any, i: number) => {
          const why = selectorRequirementProblem(e);
          if (why) out.push({ rule: "olive-isolation", where: id(d), message: `${at}[${i}] ${show(e)}: ${why}` });
        });
      }
      walk(x, at, d);
    }
  };
  for (const d of expand(docs)) walk(d.obj, "", d);
  return out;
}
// Gt·Lt(NodeSelector)와 모르는 연산자는 보지 않는다. 그 꼴은 Kubernetes가 따로 거절하고 이 검사가 막으려는 빈 목록 함정과 상관없다.
function selectorRequirementProblem(e: any): string | undefined {
  const values = e?.values;
  if (values !== undefined && values !== null && !Array.isArray(values)) return "values가 목록이 아니다(Kubernetes가 거절한다)";
  const n = Array.isArray(values) ? values.length : 0;
  if ((e?.operator === "In" || e?.operator === "NotIn") && n === 0) return `연산자 ${e.operator}에 값이 없다(Kubernetes가 거절해 동기화가 멈춘다. 고를 대상이 없으면 그 조건이나 규칙을 렌더하지 않는다)`;
  if ((e?.operator === "Exists" || e?.operator === "DoesNotExist") && n > 0) return `연산자 ${e.operator}에 값이 있다(Kubernetes가 거절한다)`;
  return undefined;
}

// 작성·리뷰 실행기의 줄(author-target.yaml, reviewer-target.yaml)까지 합친 대상 자료. 차트(templates/_helpers.tpl olive.targets)와 같은 규칙이다: targets.yaml에 같은 역할의 줄이 있으면
// 그 줄이 이긴다. 정지 경보와 관리자 CLI는 targets.yaml만 읽으므로 alerting.ts는 작업자 경보의 대조에만 이것을 쓴다.
export function readOliveRows(): any {
  const raw = readOliveTargets();
  if (!Array.isArray(raw?.targets)) return raw;
  const own = [["author-target.yaml", isAuthor], ["reviewer-target.yaml", isReviewer]] as const;
  const rows = own.filter(([, mine]) => !targetList(raw).some(mine)).map(([f]) => (Bun.YAML.parse(readText(`${OLIVE_CHART}/${f}`)) as any)?.target);
  return { ...raw, targets: [...raw.targets, ...rows] };
}
export function readOliveTargets(): any {
  return Bun.YAML.parse(readText(OLIVE_TARGETS_FILE));
}

// 올리브 실행 네임스페이스의 금지(D-37, supervisor.md §1.1, AC-29). 전체 렌더에서 본다. 다른 차트가 올리브 ns에 워크로드를 두거나
// 올리브 SA를 묶는 바인딩을 더해도 걸린다. 대상 ns는 대상 줄 전부의 ns에서 ISOLATION_DELEGATED를 뺀 것이다(선언 주체와 상관없다).
//   - 대상 자료 밖의 워크로드: 정지는 대상 Deployment만 0으로 내린다. 자물쇠는 새 파드만 막아 이미 뜬 파드가 남는다.
//     정지 중에도 떠야 하는 것은 실행 ns 밖에 둔다(B-16).
//   - RBAC: 감독에 Kubernetes 쓰기 권한이 없고 실행기에는 클러스터 자격이 없다. ns 안 Role·RoleBinding도, 밖에서 올리브 SA를 묶는 것도 막는다.
//     SA는 kind: User(system:serviceaccount:<ns>:<이름>)와 그룹으로도 묶인다.
//   - 토큰: 파드가 실제로 쓰는 SA(serviceAccountName, 없으면 default)가 같은 렌더 맥락·ns에 있어야 하고, 그 SA와 파드 양쪽의 자동
//     마운트가 꺼져 있다. 렌더에 없는 SA(클러스터의 default 포함)는 값을 확인할 수 없다. projected 토큰은 볼륨 허용 목록이 막는다.
//   - 호스트: hostNetwork·hostPID·hostIPC, hostPath(hc 소켓 자리), 0이 아닌 hostPort, privileged, allowPrivilegeEscalation, capability
//     추가를 막는다(초기화·임시 컨테이너 포함). Namespace에는 PSA enforce: restricted가 있어야 한다. 렌더에서 막는 이유: PSA는 생성 때만
//     거절하므로 잘못된 템플릿이 병합되면 다음 기동이 실패한다.
//   - 볼륨은 emptyDir·secret·configMap·PVC만. PVC는 OLIVE_PVC_CLASSES의 동적 프로비저닝만이다. selector·volumeName이 있거나 그 클래스로
//     묶일 수 있는 Git 정적 PV가 있으면 노드의 아무 경로나 가리키는 PV에 묶일 수 있다. 정적 PV·StorageClass는 플랫폼 렌더와
//     호스트가 설치하는 매니페스트(install.sh가 host/k3s-manifests 바로 아래 *.yaml을 k3s 자동 배포에 넣는다)를 함께 본다. 허용 클래스는 호스트
//     매니페스트에 선언돼 있고 provisioner가 정한 동적 프로비저너여야 한다.
//     이전 클래스 표기(volume.beta.kubernetes.io/storage-class 주석)는 Kubernetes가 spec.storageClassName보다 먼저 읽는다
//     (component-helpers storage/volume GetPersistentVolume(Claim)Class). 유효 클래스를 따로 계산하지 않고 올리브 PVC와
//     결합 후보 PV(claimRef 없음)에서 거절한다.
//   - 두 번째 조절 주체: 대상 Deployment(위임한 ns 포함)를 가리키는 HorizontalPodAutoscaler. CLI가 켠 뒤 replicas를 바꾼다.
//     이 저장소에는 다른 조절 리소스(KEDA·VPA)의 CRD가 없다.
const OLIVE_VOLUME_TYPES = new Set(["emptyDir", "secret", "configMap", "persistentVolumeClaim"]);
// 허용 클래스 → 그 provisioner. host/k3s-manifests/local-retain.yaml: rancher.io/local-path, WaitForFirstConsumer. 파드가 놓인 노드에
// PV를 새로 만든다. provisioner가 바뀌면(정적 PV만 쓰는 클래스 등) 이름이 같아도 동적 프로비저닝이 아니다.
const OLIVE_PVC_CLASSES = new Map([["local-retain", "rancher.io/local-path"]]);
const BETA_CLASS = "volume.beta.kubernetes.io/storage-class";
const HOST_MANIFEST_DIR = "host/k3s-manifests";
export const HOST_MANIFESTS = `${HOST_MANIFEST_DIR}/*.yaml`;
export type HostManifests = { docs: Doc[]; errors: string[] };
// install.sh의 설치 루프(bash 기본 glob "$HOST_DIR"/k3s-manifests/*.yaml)와 같은 범위: 바로 아래의 숨김 아닌 .yaml만.
// git pathspec의 *는 디렉터리 경계를 넘어 하위 디렉터리 파일도 고른다. 그 파일은 호스트에 설치되지 않으므로 거기 둔 StorageClass가
// 존재 검사를 채우면 안 된다(render.ts plainDir와 같은 거르기).
export function hostManifestFiles(tracked: string[]): string[] {
  return tracked.filter((f) => dirname(f) === HOST_MANIFEST_DIR && !basename(f).startsWith(".") && f.endsWith(".yaml"));
}
export function readHostManifests(tracked: string[] = gitFiles(HOST_MANIFESTS), read: (f: string) => string = readText): HostManifests {
  const out: HostManifests = { docs: [], errors: [] };
  const files = hostManifestFiles(tracked);
  if (files.length === 0) out.errors.push(`${HOST_MANIFESTS}에 바로 아래 추적 파일이 없다`);
  for (const f of files) {
    try {
      for (const obj of parseAll(read(f))) {
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
        out.docs.push({ origin: `host:${f}`, obj });
        // k3s는 타입을 생략한 목록 자식에 목록 kind에서 복원한 타입을 채워 적용한다. 검사는 복원하지 않으므로 그 모양을 거절한다.
        for (const m of listShapeErrors(obj)) out.errors.push(`${f}: ${m}`);
      }
    } catch (e) {
      out.errors.push(`${f}: ${(e as Error).message}`);
    }
  }
  return out;
}
// 대상 네임스페이스(sandbox 포함, targets.yaml)에 둘 수 있는 리소스 종류(그룹/kind). CNPG·ESO·tailscale·cert-manager 오퍼레이터는
// 클러스터 전체를 보고 자기 CR이 있는 ns에 파드·SA·Role을 만든다. 그 파드는 대상 자료 밖이라 비상 정지가 내리지 못하고,
// 아래 워크로드 검사도 렌더에 없는 그 파드를 보지 못한다. 그래서 금지 목록이 아니라 허용 목록이다.
// 워크로드 kind는 목록에 두지 않는다. 아래 대상 검사(sandbox는 policy.ts checkSandbox)가 따로 본다.
// 목록의 두 CR은 파드를 만들지 않고 Secret만 만든다: ExternalSecret(ESO), Certificate(올리브 ns에서는 platform/olive만 내고
// 발급 기관은 올리브 CA다, olive-pki-*). 새 종류가 필요하면 그 컨트롤러가 그 ns에 무엇을 만드는지 확인한 뒤 더한다.
const TARGET_NS_KINDS = new Set([
  "/ConfigMap",
  "/PersistentVolumeClaim",
  "/ResourceQuota",
  "/Service",
  "/ServiceAccount",
  "networking.k8s.io/NetworkPolicy",
  "external-secrets.io/ExternalSecret",
  "cert-manager.io/Certificate",
]);
// metadata.namespace 없이 렌더돼도 렌더 ns(Application destination)에 들지 않는 클러스터 범위 종류.
const CLUSTER_SCOPED_KINDS = new Set(["/Namespace", "/PersistentVolume", "storage.k8s.io/StorageClass", "rbac.authorization.k8s.io/ClusterRole", "rbac.authorization.k8s.io/ClusterRoleBinding"]);
const groupKind = (d: Doc): string => {
  const v = String(d.obj.apiVersion ?? "");
  return `${v.includes("/") ? v.split("/")[0] : ""}/${d.obj.kind}`;
};

// host: 호스트 매니페스트. null이면 그 몫(읽기 실패, 허용 클래스 선언)을 보지 않는다(같은 입력을 두 번 부를 때 한 번만 보려고).
export function checkOliveIsolation(docs: Doc[], raw: any = readOliveRows(), host: HostManifests | null = readHostManifests()): Violation[] {
  const out: Violation[] = [];
  const push = (where: string, message: string) => out.push({ rule: "olive-isolation", where, message });
  if (host) {
    for (const e of host.errors) push("host/k3s-manifests", `호스트 매니페스트를 읽지 못했다: ${e}`);
    // 읽지 못한 문서가 있으면 선언이 없는지 판단할 수 없다. 실패는 위 오류가 이미 낸다.
    if (host.errors.length === 0) for (const cls of OLIVE_PVC_CLASSES.keys()) {
      if (!expand(host.docs).some((d) => d.obj.kind === "StorageClass" && d.obj.metadata?.name === cls)) push(HOST_MANIFESTS, `허용 클래스 ${cls}의 StorageClass 선언이 없다(동적 프로비저닝인지 확인할 수 없다)`);
    }
    docs = [...docs, ...host.docs];
  }
  const targets = targetList(raw);
  const nss = new Set(targets.map((t) => t.namespace).filter((ns) => !Object.hasOwn(ISOLATION_DELEGATED, ns)));
  const inOlive = (d: Doc) => nss.has(nsOf(d) ?? "");
  const targetNss = new Set(targets.map((t) => t.namespace));
  const coversOlive = (s: any, bindingNs: string | undefined) => {
    // 빈 namespace의 SA 주체는 바인딩의 ns로 풀린다(RBAC authorizer appliesToUser).
    if (s?.kind === "ServiceAccount") return nss.has(s.namespace || bindingNs || "");
    if (s?.kind === "User") return nss.has(String(s.name).match(/^system:serviceaccount:([^:]+):/)?.[1] ?? "");
    if (s?.kind === "Group") {
      const n = String(s.name);
      return n === "system:serviceaccounts" || n === "system:authenticated" || nss.has(n.match(/^system:serviceaccounts:(.+)$/)?.[1] ?? "");
    }
    return false;
  };
  const all = expand(docs);
  const key = (d: Doc, ns: string | undefined, name: unknown) => `${context(d.origin)}|${ns}|${name}`;
  const serviceAccounts = new Map(all.filter((d) => d.obj.kind === "ServiceAccount").map((d) => [key(d, nsOf(d), d.obj.metadata?.name), d]));
  const namespaces = new Map(all.filter((d) => d.obj.kind === "Namespace").map((d) => [key(d, undefined, d.obj.metadata?.name), d]));
  const workloadNs = new Map<string, Doc>();
  let seen = 0;
  for (const d of all) {
    const k = d.obj.kind;
    const where = id(d);
    if (k === "HorizontalPodAutoscaler") {
      const ref = d.obj.spec?.scaleTargetRef ?? {};
      const t = targets.find((x) => x.namespace === nsOf(d) && x.deployment === ref.name);
      if (t && (ref.kind === "Deployment" || !isString(ref.kind))) push(where, `HorizontalPodAutoscaler가 대상 ${t.id}(Deployment ${t.namespace}/${t.deployment})를 조절한다. 켜고 끄기는 관리자 CLI 하나다(D-38)`);
      continue;
    }
    if (k === "Namespace" && nss.has(d.obj.metadata?.name)) {
      // 작성 실행기의 ns만 privileged다(templates/namespaces.yaml). 다른 ns로 번지면 아래 restricted 검사가 잡는다.
      const author = targets.some((t) => isAuthor(t) && t.namespace === d.obj.metadata.name);
      if (author) {
        const psa = ["enforce", "warn", "audit"].map((m) => d.obj.metadata?.labels?.[`pod-security.kubernetes.io/${m}`]);
        if (!same(psa, ["privileged", "restricted", "restricted"])) push(where, `작성 실행기 네임스페이스 ${d.obj.metadata.name}의 PSA(${show(psa)})가 enforce privileged, warn·audit restricted가 아니다`);
      } else if (d.obj.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "restricted") push(where, `올리브 네임스페이스 ${d.obj.metadata.name}에 pod-security.kubernetes.io/enforce: restricted가 없다`);
      continue;
    }
    if ((k === "Role" || k === "RoleBinding") && inOlive(d)) {
      push(where, `올리브 네임스페이스 ${nsOf(d)}에 ${k}를 두지 않는다(RBAC 없음, D-37)`);
      continue;
    }
    if ((k === "RoleBinding" || k === "ClusterRoleBinding") && (d.obj.subjects ?? []).some((s: any) => coversOlive(s, nsOf(d)))) {
      push(where, `올리브 SA(또는 그 SA가 드는 그룹)를 묶는 ${k}를 두지 않는다(RBAC 없음, D-37)`);
      continue;
    }
    if (k === "ServiceAccount" && inOlive(d) && d.obj.automountServiceAccountToken !== false) push(where, "ServiceAccount의 automountServiceAccountToken이 false가 아니다");
    if (k === "PersistentVolumeClaim" && inOlive(d)) {
      const spec = d.obj.spec ?? {};
      if (spec.volumeName !== undefined) push(where, `PVC를 정적 PV ${spec.volumeName}에 묶지 않는다(노드 경로를 고를 수 있다)`);
      if (spec.selector !== undefined) push(where, "PVC에 selector를 두지 않는다(동적 프로비저닝 대상이 아니고 조건에 맞는 정적 PV에 묶인다)");
      if (!OLIVE_PVC_CLASSES.has(spec.storageClassName)) push(where, `PVC의 storageClassName ${JSON.stringify(spec.storageClassName)}은 허용 클래스(${[...OLIVE_PVC_CLASSES.keys()].join("·")})가 아니다(없으면 기본 클래스, 빈 값이면 정적 PV)`);
      if (Object.hasOwn(d.obj.metadata?.annotations ?? {}, BETA_CLASS)) push(where, `PVC에 이전 클래스 주석 ${BETA_CLASS}를 두지 않는다(storageClassName보다 먼저 읽힌다)`);
    }
    if (k === "PersistentVolume") {
      const claimNs = d.obj.spec?.claimRef?.namespace;
      if (nss.has(claimNs ?? "")) push(where, `올리브 네임스페이스 ${claimNs}의 PVC에 묶인 정적 PV를 두지 않는다`);
      else if (OLIVE_PVC_CLASSES.has(d.obj.spec?.storageClassName) && claimNs === undefined) push(where, `storageClassName ${d.obj.spec.storageClassName}의 claimRef 없는 정적 PV는 올리브 PVC에 묶일 수 있다`);
      if (claimNs === undefined && Object.hasOwn(d.obj.metadata?.annotations ?? {}, BETA_CLASS)) push(where, `claimRef 없는 정적 PV에 이전 클래스 주석 ${BETA_CLASS}를 두지 않는다(올리브 PVC의 결합 후보가 될 수 있다)`);
    }
    if (k === "StorageClass" && OLIVE_PVC_CLASSES.has(d.obj.metadata?.name)) {
      const want = OLIVE_PVC_CLASSES.get(d.obj.metadata.name);
      if (d.obj.provisioner !== want) push(where, `허용 클래스 ${d.obj.metadata.name}의 provisioner가 ${JSON.stringify(d.obj.provisioner)}다(${want}여야 올리브 PVC가 동적 프로비저닝된다)`);
    }
    const gk = groupKind(d);
    if (targetNss.has(nsOf(d) ?? "") && !WORKLOAD_KINDS.has(k) && !TARGET_NS_KINDS.has(gk) && !(d.obj.metadata?.namespace === undefined && CLUSTER_SCOPED_KINDS.has(gk))) {
      push(where, `대상 네임스페이스 ${nsOf(d)}에 ${gk}를 두지 않는다(허용 종류 밖이다. 오퍼레이터가 이런 CR로 비상 정지가 모르는 파드·RBAC를 만든다. 클러스터 범위 종류면 CLUSTER_SCOPED_KINDS에 더한다)`);
    }
    if (!WORKLOAD_KINDS.has(k) || !inOlive(d)) continue;
    seen++;
    workloadNs.set(key(d, undefined, nsOf(d)), d);
    const isTarget = k === "Deployment" && targets.some((t) => t.namespace === nsOf(d) && t.deployment === d.obj.metadata?.name);
    if (!isTarget) push(where, `${OLIVE_TARGETS_FILE}의 대상 자료 밖의 워크로드다. 비상 정지가 이 파드를 내리지 못한다(정지 중에도 떠야 하면 실행 네임스페이스 밖에 둔다)`);
    const spec = podSpec(d.obj) ?? {};
    if (spec.automountServiceAccountToken !== false) push(where, "파드의 automountServiceAccountToken이 false가 아니다");
    const saName = spec.serviceAccountName ?? spec.serviceAccount ?? "default";
    if (!serviceAccounts.has(key(d, nsOf(d), saName))) push(where, `파드가 쓰는 ServiceAccount ${saName}이 같은 네임스페이스 ${nsOf(d)}에 렌더되지 않는다(토큰 자동 마운트 값을 확인할 수 없다)`);
    for (const f of ["hostNetwork", "hostPID", "hostIPC"]) if (spec[f] === true) push(where, `${f}를 쓰지 않는다`);
    for (const v of spec.volumes ?? []) {
      const types = Object.keys(v ?? {}).filter((x) => x !== "name");
      if (types.includes("hostPath")) push(where, `hostPath 볼륨 ${v.name}을 쓰지 않는다(호스트 경로·hc 소켓)`);
      else if (types.length !== 1 || !OLIVE_VOLUME_TYPES.has(types[0])) push(where, `볼륨 ${v?.name}의 종류 ${types.join(",")}를 쓰지 않는다(${[...OLIVE_VOLUME_TYPES].join("·")}만)`);
    }
    for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? []), ...(spec.ephemeralContainers ?? [])]) {
      const cw = `${where} container ${c?.name}`;
      const sc = c?.securityContext ?? {};
      for (const p of c?.ports ?? []) if (p?.hostPort !== undefined && p.hostPort !== 0) push(cw, `hostPort ${p.hostPort}를 쓰지 않는다`);
      if (sc.privileged === true) push(cw, "privileged를 쓰지 않는다");
      if (sc.allowPrivilegeEscalation !== false) push(cw, "allowPrivilegeEscalation: false가 아니다");
      if (!(sc.capabilities?.drop ?? []).includes("ALL")) push(cw, "capabilities.drop에 ALL이 없다");
      const add: unknown[] = sc.capabilities?.add ?? [];
      const firewall = targets.some((t) => isAuthor(t) && t.namespace === nsOf(d)) && (spec.initContainers ?? []).includes(c) && c.name === AUTHOR_FIREWALL && same(add, ["NET_ADMIN"]);
      if (add.length > 0 && !firewall) push(cw, `capability ${add.join(", ")}를 더하지 않는다`);
    }
  }
  for (const [k, d] of workloadNs) {
    const ns = nsOf(d);
    if (!namespaces.has(k)) push(`${d.origin} Namespace/${ns}`, `워크로드가 있는 올리브 네임스페이스 ${ns}의 Namespace가 같은 렌더에 없다(PSA restricted를 확인할 수 없다)`);
  }
  if (seen === 0) push("render", "올리브 네임스페이스에서 검사한 워크로드가 0개다(L40)");
  return out;
}

// 렌더에 꼭 필요한데 실제 배포 값이 아직 비운 키(source path → 점 경로 → 값). 빈 값이면 템플릿의 required가 렌더를 멈춘다.
// render.ts fillEmpty가 Application의 최종 값(차트 values.yaml → valueFiles → valuesObject)이 비었을 때만 채운다. 켜는 PR이 어느 자리에든
// 실제 값을 넣으면 그 값이 남는다. replicas·대상 켜짐(targets.yaml, executors, enabled)에 닿는 키는 두지 않는다.
// 값은 platform/olive/ci/enabled.yaml과 같은 가짜다(세션 칸은 ci/session.yaml, 진단 이미지는 ci/diagnosis.yaml과 같다). 세션 칸은 세션 파드를 켠 렌더(sessionSwitchTests, 값 파일에서
// 세션을 켠 클러스터)에만 쓰인다. 실제 배포 렌더(render 단계)는 채우지 않아, 본체 이미지 없이 세션을 켠 값은 거기서 멈춘다.
const RENDER_FILL: Record<string, Record<string, string | number>> = {
  [OLIVE_CHART]: {
    "image.digest": `sha256:${"0".repeat(64)}`,
    "diagnosis.image.digest": `sha256:${"5".repeat(64)}`,
    "author.image.digest": `sha256:${"6".repeat(64)}`,
    "author.relay.image.digest": `sha256:${"7".repeat(64)}`,
    "author.relay.account": "ci-author-account",
    "author.limits.runTokens": 150000,
    "reviewer.image.digest": `sha256:${"8".repeat(64)}`,
    "reviewer.relay.image.digest": `sha256:${"9".repeat(64)}`,
    "reader.image.digest": `sha256:${"a".repeat(64)}`,
    "reader.relay.image.digest": `sha256:${"b".repeat(64)}`,
    "reader.relay.account": "ci-reader-account",
    "session.profileRevision": "ci-session-profile",
    "session.body.image.repository": "example.invalid/olive-body",
    "session.body.image.digest": `sha256:${"2".repeat(64)}`,
    "supervisor.account.name": "ci-account",
    "supervisor.account.revision": "ci-account-rev",
    "supervisor.registry.key": "CI_REGISTRY",
    "supervisor.registry.environment": "ci",
    "policy.revision": "ci-policy",
    "roleImages.diagnosis.repository": "example.invalid/olive-role-diagnosis",
    "roleImages.diagnosis.digest": `sha256:${"1".repeat(64)}`,
    "roleImages.isolated_reader.repository": "example.invalid/olive-role-isolated-reader",
    "roleImages.isolated_reader.digest": `sha256:${"1".repeat(64)}`,
    "roleProfiles.diagnosis.revision": "ci-profile",
    "roleProfiles.diagnosis.program": "/ci/role-program",
    "roleProfiles.diagnosis.cwd": "/tmp",
    "roleProfiles.diagnosis.credentialEnv": "CI_CREDENTIAL",
    "roleProfiles.isolated_reader.revision": "ci-profile",
    "roleProfiles.isolated_reader.program": "/ci/role-program",
    "roleProfiles.isolated_reader.cwd": "/tmp",
    "roleProfiles.isolated_reader.credentialEnv": "CI_CREDENTIAL",
  },
};
export function renderFill(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [chart, paths] of Object.entries(RENDER_FILL)) {
    for (const [p, v] of Object.entries(paths)) {
      const parts = p.split(".");
      let node: any = (out[chart] ??= {});
      for (const k of parts.slice(0, -1)) node = node[k] ??= {};
      node[parts[parts.length - 1]] = v;
    }
  }
  return out;
}

// 입력: 대상 차트마다 ci/*.yaml 렌더(호출마다 출처를 남긴다), 지금 root의 전체 렌더(render 단계 캐시), 대상 차트를 켠 root의 전체 렌더.
// root 차트는 components.<디렉터리 이름>.enabled로 켠다. 이름이 다르면 Application이 렌더되지 않아 olive-chart-targets가 실패한다.
let cached: OliveInput | undefined;
export function oliveInput(): OliveInput {
  if (cached) return structuredClone(cached);
  const targets = readOliveRows();
  const declaring = declaringCharts(targets);
  const charts: Record<string, Doc[]> = {};
  const chartRenders: Record<string, string[]> = {};
  for (const dir of declaring) {
    const c = collectChartRenders(dir, gitFiles(`${dir}/ci/*.yaml`), (f) => helmTemplate(basename(dir), dir, `app-${basename(dir)}`, [f]));
    charts[dir] = c.docs;
    chartRenders[dir] = c.origins;
  }
  const real = renderAll();
  const forced = renderAll(forcedOptions(declaring));
  // 지금 root의 렌더 실패는 render 단계가 낸다. 켠 렌더에서만 나는 실패(꺼 둔 차트의 실제 값 렌더)는 이 검사의 입력이 없다는 뜻이다.
  const known = new Set(real.violations.map((v) => `${v.where}|${v.message}`));
  const extra = forced.violations.filter((v) => !known.has(`${v.where}|${v.message}`));
  if (extra.length > 0) throw new Error(`대상 차트를 켠 root 렌더 실패: ${extra.map(fmt).join("; ")}`);
  cached = { targets, charts, chartRenders, deployed: { [REAL]: real.docs, [FORCED]: forced.docs }, host: readHostManifests(), keySwitch: renderedKeySwitch(forced.docs), author: Object.fromEntries(clusterNames().map((c) => [c, authorClusterValue(c)])), reviewer: Object.fromEntries(clusterNames().map((c) => [c, reviewerClusterValue(c)])), reader: Object.fromEntries(clusterNames().map((c) => [c, readerClusterValue(c)])) };
  return structuredClone(cached);
}
const declaringCharts = (targets: any) =>
  [...new Set(targetList(targets).map((t) => t.declaredBy))].filter((d) => /^platform\/[a-z0-9-]+$/.test(d) && existsSync(join(ROOT, d, "Chart.yaml")));
const forcedOptions = (declaring: string[], olive: Record<string, unknown> = {}): RenderOptions => ({
  rootOverlay: {
    components: Object.fromEntries(declaring.map((d) => [basename(d), { enabled: true }])),
    // 올리브는 클러스터 값 cluster.olive.enabled도 켜야 Application이 나온다(platform/root/templates/olive.yaml, D-116).
    // 인증서 켜짐·세대는 덮지 않아 값 파일 그대로다.
    ...(declaring.includes(OLIVE_CHART) ? { cluster: { olive: { enabled: true, ...olive } } } : {}),
  },
  fill: renderFill(),
});
// 시험이 만드는 렌더의 옵션. 작성 실행기를 모든 클러스터에서 끄고 시작한다. 값 파일이 그것을 켜면 진단을 끄는 사례의 렌더가 멈추고(작성의 판은 진단의
// 판을 따른다) 기대 문서도 값 파일에 따라 달라진다. 켠 모양은 authorTests가 한 클러스터씩 clusterOverlay로 켜서 본다.
// 실제 검사의 입력(oliveInput)에는 쓰지 않는다. 값 파일이 켠 것을 보지 못한다.
// 작성에 기대는 본체의 작성 도구와 리뷰도 함께 꺼진다. 켠 리뷰의 모양은 reviewerTests가 본다. 읽기도 진단 없이 켜지지 않아 같은 까닭으로 끈다. 켠 모양은 readerTests가 본다.
// 진단 메모와 지난 일 찾기도 끈다. 진단, 세션 대상, 현관을 끄는 사례의 렌더가 멈추고, 본체 command를 글자로 적은 기대에 인자가 하나 더 붙는다. 켠 모양은 memoTests가 본다.
// 시작 알림의 목적과 지워 달라는 말의 안내도 같은 까닭으로 끈다. 켠 모양은 replyStartTests와 forgetTests가 본다.
const AUTHOR_OFF = oliveOff("author", "reader", "memoKeep", "memoSearch", "replyStartSend", "replyStartBody", "forgetBodyTools");
// 읽기를 끄면 그 실행기는 roleProfiles의 고정 프로그램으로 돌아간다. 그 칸이 없는 클러스터가 목록에 reader를 두면 빈 프로필에서 렌더가 멈추므로 목록에서도 뺀다.
// 칸이 있는 클러스터(시험 클러스터의 고정 셸)는 그대로 둔다. 값에 따라 달라져 OLIVE_SWITCHES에 적지 못하는 짝이다. on은 시험용이다: 값 파일 위에 얹어 그 값 파일이 읽기를 켠 것으로 본다.
function readerOffBase(on: Record<string, RootOverlay> = {}): Record<string, RootOverlay> {
  return Object.fromEntries(clusterNames().map((c) => {
    const olive = getPath(mergeValues(loadValues(readText(`platform/root/values-${c}.yaml`)), on[c] ?? {}), "cluster.olive");
    const ids = olive?.workerExecutors;
    const drop = Array.isArray(ids) && ids.includes("reader") && !olive.roleProfiles?.isolated_reader;
    return [c, mergeValues(on[c] ?? {}, { cluster: { olive: { ...AUTHOR_OFF, ...(drop ? { workerExecutors: ids.filter((id) => id !== "reader") } : {}) } } })];
  }));
}
const authorOffReal = (on?: Record<string, RootOverlay>): RenderOptions => ({ rootOverlay: { cluster: { olive: AUTHOR_OFF } }, clusterBase: readerOffBase(on) });
const authorOffForced = (declaring: string[], on?: Record<string, RootOverlay>): RenderOptions => ({ ...forcedOptions(declaring, AUTHOR_OFF), clusterBase: readerOffBase(on) });
const authorOffOptions = (base: OliveInput): RenderOptions => authorOffForced(declaringCharts(base.targets));
function authorOffBase(base: OliveInput, on?: Record<string, RootOverlay>): OliveInput | string {
  const real = renderAll(authorOffReal(on));
  const forced = renderAll(authorOffForced(declaringCharts(base.targets), on));
  const violations = [...real.violations, ...forced.violations];
  if (violations.length > 0) return `작성 실행기를 끈 렌더가 실패했다: ${violations.map(fmt).join("; ")}`;
  const off = Object.fromEntries(Object.keys(base.author).map((c) => [c, false]));
  return { ...base, deployed: { ...base.deployed, [REAL]: real.docs, [FORCED]: forced.docs }, keySwitch: renderedKeySwitch(forced.docs), author: off, reviewer: { ...off }, reader: { ...off } };
}

// 지금 root와 켠 root(꺼 둔 대상 차트까지)의 렌더가 Helm에 넘긴 저장소 값 파일. 렌더 실패는 render 단계와 oliveInput이 낸다.
export const renderedValueFiles = (): string[] => [...new Set([renderAll(), renderAll(forcedOptions(declaringCharts(readOliveTargets())))].flatMap((r) => r.valueFiles))].sort();

// 차트 ci 렌더 수집. 렌더 호출마다 문서 수와 상관없이 출처를 남긴다(문서 0개인 값 파일도 checkChartTargets가 본다).
export function collectChartRenders(dir: string, files: string[], render: (f: string) => { ok: boolean; out: string }): { docs: Doc[]; origins: string[] } {
  const docs: Doc[] = [];
  const origins: string[] = [];
  for (const f of files) {
    const origin = `chart:${relative("platform", dir)}/${relative(dir, f)}`;
    const r = render(f);
    if (!r.ok) throw new Error(`${origin} 렌더 실패: ${r.out.trim()}`);
    origins.push(origin);
    for (const obj of parseAll(r.out)) if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) docs.push({ origin, obj });
  }
  return { docs, origins };
}

// fixture(tools/ci/fixtures/olive/*.yaml). 대조군(FIXTURE_CONTROLS)마다 patch를 얹는다.
// 머리 주석: # expect: fail(# rule:, # match: 메시지 일부) 또는 pass. # also: <규칙,...>은 그 patch가 함께 내는 다른 규칙이고, 대조군마다
// 실제로 한 번 이상 나야 한다(안 나면 그 줄이 낡은 것이다). # count: n이 있으면 기대한 규칙·메시지의 위반이 정확히 n건이어야 한다
// (없으면 한 건 이상). 같은 진단이 두 번 나도 초록이면 원인 하나에 진단 하나라는 계약이 깨진 것을 놓친다.
// 음성 fixture는 자기 전제(대상의 start·declaredBy, 있어야 하거나 없어야 하는 리소스)를 patch로 직접 만든다. 지금 선언이 우연히 그
// 상태라서 통과하면 정상 전환(O10·O13) 뒤에 fixture가 깨지거나 아무것도 증명하지 않는다.
// patch 한 줄:
//   in: targets(select는 id 등 칸) | chart(chart: 기본 platform/olive. 렌더가 없는 차트는 빈 렌더 목록으로 시작한다)
//     | render(render: root·root+켬, 없으면 둘 다) | apps(Application. render가 없으면 두 렌더 모두) | all(차트 렌더 전부와 두 렌더)
//     | host(호스트 매니페스트)
//   select: targets 밖은 kind·namespace·name·origin(출처 그대로). 고를 것이 없으면 fixture 오류다(drop은 예외).
//   set({점 경로: 값}), unset([점 경로]): 고른 것마다. 점 경로의 숫자는 목록 번호다.
//   remove({목록 경로: {칸: 값}}): 칸이 모두 같은 항목을 지운다. 맵이 아닌 값(문자열 등)이면 그 값과 같은 항목을 지운다. 없어도 된다.
//   append({목록 경로: 값}): 끝에 더한다.
//   edit({목록 경로: {match: {칸: 값}, set: {점 경로: 값}}}): 맞는 항목이 하나 이상이어야 한다.
//   drop(true): 고른 문서를 지운다. 없어도 된다.
//   when({점 경로: 값}): select에 더하는 문서 조건. 그 경로의 값이 모두 같은 문서만 고른다(in: targets 밖에서만).
//   add(문서): chart는 그 차트의 ci 렌더마다, render는 origin(필수) 출처로, host는 host:<origin> 출처로 더한다.
//     ns는 그 출처 Application의 destination.namespace다.
//   addRender(출처): chart에 문서 0개인 ci 렌더 호출 하나를 더한다.
//   from(렌더 이름): in: render와 render가 필요하다. from 렌더에서 select에 맞는 문서(하나 이상)를 출처·ns 그대로 render에 복사한다.
//     지금 root에 소유 Application·대상이 있는지는 대조군과 클러스터 구성에 따라 다르다. 실제 root를 고치는 음성 사례는 이 클러스터의
//     기존 문서를 drop한 뒤 켠 root(클러스터마다 소유 Application이 하나, 대조군의 patch가 함께 얹힌 것)에서 복사해 전제를 만든다.
type PatchOp = {
  from?: string;
  ns?: string;
  drop?: boolean;
  addRender?: string;
  in?: string;
  chart?: string;
  render?: string;
  select?: Record<string, unknown>;
  set?: Record<string, unknown>;
  unset?: string[];
  remove?: Record<string, unknown>;
  append?: Record<string, unknown>;
  edit?: Record<string, { match?: Record<string, unknown>; set?: Record<string, unknown> }>;
  add?: unknown;
  origin?: string;
  when?: Record<string, unknown>;
};

function header(text: string, key: string): string | undefined {
  return text.match(new RegExp(`^# ${key}: (.+)$`, "m"))?.[1].trim();
}

function getPath(obj: any, path: string): any {
  return path.split(".").reduce((o, k) => o?.[k], obj);
}

function setPath(obj: any, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    if (cur[p] === undefined || cur[p] === null) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = structuredClone(value);
}

function unsetPath(obj: any, path: string): boolean {
  const parts = path.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    cur = cur?.[p];
    if (cur === undefined || cur === null) return false;
  }
  const last = parts[parts.length - 1];
  if (!(last in cur)) return false;
  if (Array.isArray(cur)) cur.splice(Number(last), 1);
  else delete cur[last];
  return true;
}

function docPicked(op: PatchOp, d: Doc): boolean {
  const sel = op.select ?? {};
  return (
    (op.in !== "apps" || (d.obj.kind === "Application" && deployedDoc(d))) &&
    (sel.kind === undefined || d.obj.kind === sel.kind) &&
    (sel.namespace === undefined || nsOf(d) === sel.namespace) &&
    (sel.name === undefined || d.obj.metadata?.name === sel.name) &&
    (sel.origin === undefined || d.origin === sel.origin) &&
    // 읽기를 켠 ci 렌더의 실행기는 마운트 표가 고정 셸의 것과 달라, 마운트 목록을 통째로 바꾸는 edit가 겨눈 것 밖의 위반까지 낸다.
    // 그런 edit는 origin으로 부를 때만 고른다. 그 파드의 마운트를 깨는 사례는 readerTests에 있다.
    (!Object.values(op.edit ?? {}).some((e) => "volumeMounts" in (e.set ?? {})) || sel.origin !== undefined || !(d.origin === CI_READER && d.obj.kind === "Deployment" && nsOf(d) === "olive-reader")) &&
    Object.entries(op.when ?? {}).every(([p, v]) => JSON.stringify(getPath(d.obj, p)) === JSON.stringify(v))
  );
}

const matches = (item: any, fields: Record<string, unknown>) => Object.entries(fields).every(([k, v]) => JSON.stringify(item?.[k]) === JSON.stringify(v));

export function applyPatch(input: OliveInput, ops: PatchOp[]): string | undefined {
  for (const [i, op] of ops.entries()) {
    const sel = op.select ?? {};
    let objs: any[];
    if (op.in === "targets") {
      if (op.when !== undefined) return `patch[${i}]: when은 문서를 고르는 patch에만 쓴다`;
      objs = (input.targets?.targets ?? []).filter((t: any) => Object.entries(sel).every(([k, v]) => t?.[k] === v));
    } else if (["chart", "render", "apps", "all", "host"].includes(op.in ?? "")) {
      const chart = op.chart ?? OLIVE_CHART;
      // 고를 문서가 든 목록들(drop은 이 목록에서 지운다).
      let lists: Doc[][];
      if (op.in === "chart") {
        if (!input.charts[chart]) {
          if (!existsSync(join(ROOT, chart, "Chart.yaml"))) return `patch[${i}]: 차트 ${chart}가 없다`;
          input.charts[chart] = [];
          input.chartRenders[chart] = [];
        }
        if (isString(op.addRender)) {
          input.chartRenders[chart].push(op.addRender);
          continue;
        }
        if (op.add !== undefined) {
          for (const origin of input.chartRenders[chart]) input.charts[chart].push({ origin, obj: structuredClone(op.add) as Record<string, any> });
          continue;
        }
        lists = [input.charts[chart]];
      } else if (op.in === "host") {
        if (op.add !== undefined) {
          input.host.docs.push({ origin: `host:${op.origin ?? "fixture"}`, obj: structuredClone(op.add) as Record<string, any> });
          continue;
        }
        lists = [input.host.docs];
      } else {
        const variants = op.render ? [op.render] : Object.keys(input.deployed);
        if (variants.some((v) => !input.deployed[v])) return `patch[${i}]: 렌더 ${op.render}가 없다(${Object.keys(input.deployed).join("·")})`;
        if (isString(op.from)) {
          if (op.in !== "render" || !op.render || !input.deployed[op.from]) return `patch[${i}]: from은 in: render와 render, 있는 렌더 이름이 필요하다`;
          const found = input.deployed[op.from].filter((d) => docPicked(op, d));
          if (found.length === 0) return `patch[${i}]: from ${op.from}에 select ${JSON.stringify(sel)}에 맞는 문서가 없다`;
          input.deployed[op.render].push(...structuredClone(found));
          continue;
        }
        if (op.add !== undefined) {
          if (op.in !== "render" || !isString(op.origin)) return `patch[${i}]: add는 in: render와 origin이 필요하다`;
          for (const v of variants) input.deployed[v].push({ origin: op.origin, obj: structuredClone(op.add) as Record<string, any>, ns: op.ns });
          continue;
        }
        lists = variants.map((v) => input.deployed[v]);
        if (op.in === "all") lists.push(...Object.values(input.charts));
      }
      const picked = (d: Doc) => docPicked(op, d);
      if (op.drop === true) {
        for (const list of lists) list.splice(0, list.length, ...list.filter((d) => !picked(d)));
        continue;
      }
      objs = lists.flat().filter(picked).map((d) => d.obj);
    } else return `patch[${i}]: in은 targets·chart·render·apps·all·host 중 하나다`;
    if (objs.length === 0) return `patch[${i}]: select ${JSON.stringify(sel)}에 맞는 것이 없다`;
    for (const o of objs) {
      for (const [p, v] of Object.entries(op.set ?? {})) setPath(o, p, v);
      for (const p of op.unset ?? []) if (!unsetPath(o, p)) return `patch[${i}]: 지울 경로 ${p}가 없다`;
      for (const [p, fields] of Object.entries(op.remove ?? {})) {
        const list = getPath(o, p);
        const hit = (x: unknown) => (fields !== null && typeof fields === "object" && !Array.isArray(fields) ? matches(x, fields as Record<string, unknown>) : JSON.stringify(x) === JSON.stringify(fields));
        if (Array.isArray(list)) setPath(o, p, list.filter((x) => !hit(x)));
      }
      for (const [p, v] of Object.entries(op.append ?? {})) {
        const list = getPath(o, p);
        if (list !== undefined && !Array.isArray(list)) return `patch[${i}]: ${p}가 목록이 아니다`;
        setPath(o, p, [...(list ?? []), v]);
      }
      for (const [p, e] of Object.entries(op.edit ?? {})) {
        const list = getPath(o, p);
        const hit = Array.isArray(list) ? list.filter((x) => matches(x, e.match ?? {})) : [];
        if (hit.length === 0) return `patch[${i}]: ${p}에 ${JSON.stringify(e.match)}에 맞는 항목이 없다`;
        for (const x of hit) for (const [q, v] of Object.entries(e.set ?? {})) setPath(x, q, v);
      }
    }
  }
  return undefined;
}

// render 단계는 지금 root 전체 렌더(차트 ci 렌더 포함)에 checkOliveIsolation을 건다. 여기서는 대상 차트 ci 렌더로 그 몫을 대신한다.
// 호스트 매니페스트의 몫은 checkOliveTargets 안의 호출이 한 번 본다.
export const allChecks = (input: OliveInput) => [...oliveChecks(input), ...checkOliveIsolation(Object.values(input.charts).flat(), input.targets, null)];

// 대조군. "지금"은 patch 없는 입력(작업 트리의 sandbox CI 값 포함), 나머지는 정상 전환을 그린 양성 fixture를 얹은 입력이다.
// fixture 묶음 전체가 대조군마다 같은 결과여야 한다. 한 대조군에서만 맞는 음성 fixture는 정상 전환 PR을 막거나 그 뒤 아무것도 증명하지 않는다.
const FIXTURE_DIR = "tools/ci/fixtures/olive";
// 차트 ci 렌더의 출처 둘. 음성 사례는 대부분 enabled.yaml 하나만 고친다(기대 위반 수가 렌더 하나 기준이다). front-door.yaml은 실제 현관 켬이다.
const CI_ENABLED = "chart:olive/ci/enabled.yaml";
const CI_FRONT_DOOR = "chart:olive/ci/front-door.yaml";
const CI_SESSION = "chart:olive/ci/session.yaml";
const CI_DIAGNOSIS = "chart:olive/ci/diagnosis.yaml";
const CI_AUTHOR = "chart:olive/ci/author.yaml";
const CI_REVIEWER = "chart:olive/ci/reviewer.yaml";
const CI_READER = "chart:olive/ci/reader.yaml";
const FIXTURE_CONTROLS: Record<string, string> = { O13: `${FIXTURE_DIR}/writer-start-o13.yaml`, O10: `${FIXTURE_DIR}/session-o10.yaml` };
// 대조군 이름을 따로 적는다. FIXTURE_CONTROLS에서 항목을 빼도 끝의 규칙별 음성 사례 검사는 초록으로 남으므로, 실제로 돈 대조군이 이 목록과
// 같아야 한다. 대조군을 바꾸는 PR은 두 곳을 함께 고친다.
const EXPECTED_CONTROLS = ["지금", "O13", "O10"];

type Fixture = { file: string; expect: string; rule?: string; match?: string; count?: number; also: Set<string>; ops: PatchOp[] };
function readFixture(f: string): Fixture | string {
  const text = readText(f);
  const expect = header(text, "expect") ?? "";
  const rule = header(text, "rule");
  const match = header(text, "match");
  const also = new Set((header(text, "also") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const countText = header(text, "count");
  const count = countText === undefined ? undefined : /^[1-9][0-9]*$/.test(countText) ? Number(countText) : NaN;
  const ops = (Bun.YAML.parse(text) as any)?.patch;
  const okHeader = expect === "pass" ? !rule && !match && also.size === 0 && count === undefined : expect === "fail" && !!rule && !!match && !also.has(rule) && !Number.isNaN(count);
  if (!okHeader || !Array.isArray(ops) || ops.length === 0 || [...also].some((r) => !OLIVE_RULES.includes(r))) {
    return "머리 주석 # expect: fail(# rule:, # match: 메시지 일부, 필요하면 # count: 기대 건수·# also: 다른 규칙) 또는 # expect: pass와 patch 목록이 필요하다";
  }
  return { file: f, expect, rule, match, count, also, ops };
}

// 렌더 경로의 작은 시험. fixture는 렌더가 끝난 입력에 patch를 얹으므로 렌더 쪽 판단(목록 안 Application, 보충값 우선순위, 0문서 출처)을
// 보지 못한다. 그 함수를 직접 부른다.
function renderSelfTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const list = Bun.YAML.parse("apiVersion: v1\nkind: List\nitems:\n  - {apiVersion: argoproj.io/v1alpha1, kind: Application, metadata: {name: child}}\n  - {kind: ConfigMapList, items: [{kind: ApplicationSet, metadata: {name: nested}}]}\n");
  if (JSON.stringify(listedArgoApps(list)) !== JSON.stringify(["Application/child", "ApplicationSet/nested"])) bad.push(`listedArgoApps가 목록 안 Application을 찾지 못했다: ${JSON.stringify(listedArgoApps(list))}`);
  if (listedArgoApps({ kind: "Application", metadata: { name: "top" } }).length !== 0) bad.push("listedArgoApps가 최상위 Application을 목록 항목으로 봤다");
  const fill = { image: { digest: "fill" } };
  const digest = (layers: unknown[], vo: any) => (fillEmpty(layers, vo, fill) as any)?.image?.digest;
  const cases: [string, unknown[], any, unknown][] = [
    ["값 파일의 정상 값이 남는다", [{ image: { digest: "" } }, { image: { digest: "sha256:real" } }], undefined, undefined],
    ["valuesObject의 정상 값이 남는다", [{ image: { digest: "" } }], { image: { digest: "sha256:real" } }, "sha256:real"],
    ["valuesObject의 빈 문자열은 채운다", [{ image: { digest: "sha256:real" } }], { image: { digest: "" } }, "fill"],
    ["모두 비면 채운다", [{ image: { digest: "" } }, undefined], { other: 1 }, "fill"],
  ];
  // lastValue: 넘긴 층끼리 먼저 합친 뒤 차트 기본값(첫 층)으로 채운다.
  const layered: [string, unknown[], unknown][] = [
    ["뒤 층이 이긴다", [{ a: { on: false } }, { a: { on: true } }, { a: { ns: "x" } }], true],
    ["중간 층이 상위 맵을 비우면 차트 기본값으로 돌아간다", [{ a: { on: false } }, { a: { on: true } }, { a: null }, { a: { ns: "x" } }], false],
    ["비운 맵의 기본값이 켬이면 켬이다", [{ a: { on: true } }, { a: { on: false } }, { a: null }, { a: { ns: "x" } }], true],
  ];
  for (const [name, layers, want] of layered) if (lastValue(layers, "a.on") !== want) bad.push(`lastValue(${name}): ${show(lastValue(layers, "a.on"))}, 기대 ${show(want)}`);
  for (const [name, layers, vo, want] of cases) if (digest(layers, vo) !== want) bad.push(`fillEmpty(${name}): ${JSON.stringify(digest(layers, vo))}, 기대 ${JSON.stringify(want)}`);
  const c = collectChartRenders("platform/x", ["platform/x/ci/a.yaml", "platform/x/ci/empty.yaml"], (f) => ({ ok: true, out: f.endsWith("a.yaml") ? "kind: ConfigMap\n" : "" }));
  if (JSON.stringify(c.origins) !== JSON.stringify(["chart:x/ci/a.yaml", "chart:x/ci/empty.yaml"]) || c.docs.length !== 1) bad.push(`collectChartRenders가 문서 0개인 렌더의 출처를 남기지 않았다: ${JSON.stringify(c.origins)}`);
  bad.push(...listedAppTests(), ...multiDocValuesTest(), ...valueFileLayerTests(), ...hostScopeTest(), ...executorTlsPathTest(), ...policyRevisionRenderTest(), ...registryRenderTest(), ...ledgerResultPathTest(base), ...roleProfileRenderTest(), ...sessionFetchRenderTest());
  return bad;
}

// 세션 파드 값 → 렌더 실패(templates/_helpers.tpl olive.session.validate, values.schema.json session). fixture는 렌더가 끝난 문서를 고치므로 여기서 본다.
// 켠 값 묶음(ci/session.yaml) 위에 한 칸씩 덮는다. 본체 포트 on은 렌더되고 제어 env가 그 값이어야 한다.
function sessionFetchRenderTest(): string[] {
  const dir = tempDir("olive-session-fetch");
  const render = (name: string, text: string) => {
    const f = join(dir, `${name}.yaml`);
    writeFileSync(f, text);
    return helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/session.yaml`, f]);
  };
  const bad: string[] = [];
  const fails: [string, string, string][] = [
    ["hc-host-not-allowed", "sessionEgress:\n  allowedDomains: [api.anthropic.com, http-intake.logs.us5.datadoghq.com, downloads.claude.ai]\n", "session.fetch.hc.url host releases.herdr.dev is not in sessionEgress.allowedDomains"],
    ["claude-host-not-allowed", "sessionEgress:\n  allowedDomains: [api.anthropic.com, http-intake.logs.us5.datadoghq.com, releases.herdr.dev]\n", "session.fetch.claude.url host downloads.claude.ai is not in sessionEgress.allowedDomains"],
    ["hc-sha-empty", "session:\n  fetch:\n    hc:\n      sha256: \"\"\n", "sha256"],
    ["claude-url-other-host", "session:\n  fetch:\n    claude:\n      url: https://example.com/claude-code-releases/2.1.348/linux-x64-musl/claude\n", "url"],
    ["port-bare-off", "session:\n  bodyPort: off\n", "bodyPort"],
    ["init-path-empty", "session:\n  body:\n    initPath: \"\"\n", "session.body.initPath is required"],
  ];
  for (const [name, text, match] of fails) {
    const r = render(name, text);
    if (r.ok || !r.out.includes(match)) bad.push(`세션 값 ${name}: 렌더가 "${match}"로 멈추지 않았다: ${r.ok ? "렌더 성공" : r.out.trim()}`);
  }
  const on = render("port-on", "session:\n  bodyPort: \"on\"\n");
  const control = on.ok ? podSpec(parseAll(on.out).find((o: any) => o?.kind === "Deployment" && o?.metadata?.namespace === "olive-session"))?.containers?.find((c: any) => c?.name === SESSION_CONTROL) : undefined;
  if (!on.ok || plainOne(envOf(control, "OLIVE_SESSION_BODY")) !== "on") bad.push(`본체 포트 "on" 값이 제어 env로 렌더되지 않았다: ${on.ok ? show(envOf(control, "OLIVE_SESSION_BODY")) : on.out.trim()}`);
  return bad;
}

// pki를 끄고 실행기 TLS Secret을 직접 줄 때 그 경로가 제어의 다른 마운트와 겹치면 렌더가 멈춘다(templates/_helpers.tpl olive.executorTlsPath).
// fixture는 렌더가 끝난 문서를 고치므로 값 → 렌더 실패는 여기서만 본다. 겹치지 않는 경로는 렌더된다(막는 범위가 넓지 않다).
// 신뢰 묶음 /run/olive/trust는 그 마운트가 생길 때(pki를 켜고 묶음을 줄 때)만 겹침 대상이다. pki를 켜면 스키마가 TLS 경로를
// /run/olive/tls로 고정해 그 겹침은 렌더 전에 막힌다.
function executorTlsPathTest(): string[] {
  const dir = tempDir("olive-tls-path");
  const values = (path: string) => {
    const f = join(dir, `${path.replaceAll("/", "_")}.yaml`);
    writeFileSync(f, `pki:\n  enabled: false\nexecutors:\n  reader:\n    tls:\n      secretName: ci-example\n      mountPath: ${path}\n`);
    return helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/enabled.yaml`, f]);
  };
  const bad: string[] = [];
  for (const [path, overlaps] of [["/run/olive/agent", "/run/olive/agent"], ["/run/olive", "/run/olive/agent"], ["/run/olive/agent/tls", "/run/olive/agent"], ["/run/olive/effect-signing/tls", EFFECT_KEY_DIR], ["/run/olive/profile", PROFILE_DIR]]) {
    const r = values(path);
    if (r.ok || !r.out.includes(`executors.reader.tls.mountPath ${path} overlaps the executor pod mount ${overlaps}`)) bad.push(`실행기 TLS 경로 ${path}가 ${overlaps}와 겹치는데 렌더가 그 이유로 멈추지 않았다: ${r.ok ? "렌더 성공" : r.out.trim()}`);
  }
  for (const path of ["/run/olive/ext-tls", "/run/olive/trust/client"]) {
    const ok = values(path);
    if (!ok.ok) bad.push(`pki를 끈 실행기 TLS 경로 ${path}는 실제 마운트와 겹치지 않는데 렌더되지 않았다: ${ok.out.trim()}`);
  }
  return bad;
}

// 역할 프로필(roleProfiles)과 계정 판(supervisor.account.revision)의 렌더. fixture는 렌더가 끝난 문서를 고치므로 값 → 렌더는 여기서만 본다.
//   - 비어서는 안 되는 칸이 비면 렌더가 required로 멈추고, 꼴이 틀리면 스키마가 그 자리로 거절한다.
//   - ci/enabled.yaml과 다른 값으로 렌더해 helper가 입력을 버리고 고정 값을 내는 것을 가려낸다: ConfigMap profile.json은 입력 그대로의 일곱 칸
//     (키 정렬, 맵은 Helm처럼 ci 파일과 깊게 합쳐진다), 감독 OLIVE_PROFILE_REVISIONS는 실행기 role마다 그 revision, 실행기 파드의
//     checksum/role-profile은 profile.json의 sha256이다(내용이 바뀌면 템플릿이 바뀌어 실행기가 다시 뜬다).
//   - 계정 판은 비면 렌더가 required로 멈추고, 값이 있으면 감독 env가 그 값 하나다. OLIVE_ACCOUNT_NAME은 계정 별칭 그대로다.
function roleProfileRenderTest(): string[] {
  const dir = tempDir("olive-role-profile");
  const render = (name: string, body: string) => {
    const f = join(dir, `${name}.yaml`);
    writeFileSync(f, body);
    return helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/enabled.yaml`, f]);
  };
  const bad: string[] = [];
  for (const [name, body, want] of [
    ["revision-empty", 'roleProfiles:\n  diagnosis:\n    revision: ""\n', "roleProfiles.diagnosis.revision is required"],
    ["program-empty", 'roleProfiles:\n  isolated_reader:\n    program: ""\n', "roleProfiles.isolated_reader.program is required"],
    ["cwd-empty", 'roleProfiles:\n  diagnosis:\n    cwd: ""\n', "roleProfiles.diagnosis.cwd is required"],
    ["credential-empty", 'roleProfiles:\n  isolated_reader:\n    credentialEnv: ""\n', "roleProfiles.isolated_reader.credentialEnv is required"],
    ["revision-shape", 'roleProfiles:\n  diagnosis:\n    revision: "-lead"\n', "/roleProfiles/diagnosis/revision"],
    ["program-relative", "roleProfiles:\n  diagnosis:\n    program: bin/sh\n", "/roleProfiles/diagnosis/program"],
    ["env-name", "roleProfiles:\n  diagnosis:\n    env:\n      lower: x\n", "invalid propertyName 'lower'"],
    ["account-revision-shape", 'supervisor:\n  account:\n    revision: "a b"\n', "/supervisor/account/revision"],
  ]) {
    const r = render(name, body);
    if (r.ok || !r.out.includes(want)) bad.push(`${name}: 렌더가 "${want}"로 멈추지 않았다: ${r.ok ? "렌더 성공" : r.out.trim().slice(0, 300)}`);
  }
  const revision = "rt-2026.11_a";
  const roles = ["diagnosis", "isolated_reader"];
  const body = "roleProfiles:\n" + roles.map((r) => `  ${r}:\n    revision: ${revision}\n    program: /rt/bin\n    argv: ["-c", "x y"]\n    cwd: /rt\n    env:\n      RT_ENV: ${r}\n    credentialEnv: RT_CRED\n`).join("");
  // ci/enabled.yaml의 진단 env(CI_ROLE)는 Helm 깊은 합치기로 남는다.
  const envWant: Record<string, Record<string, string>> = { diagnosis: { CI_ROLE: "diagnosis", RT_ENV: "diagnosis" }, isolated_reader: { RT_ENV: "isolated_reader" } };
  const ok = render("ok", body + "supervisor:\n  account:\n    revision: acct-2026.11_b\n");
  if (!ok.ok) return [...bad, `꼴이 맞는 역할 프로필이 렌더되지 않았다: ${ok.out.trim().slice(0, 300)}`];
  const docs = parseAll(ok.out);
  // 작성 실행기는 ci/enabled.yaml이 켜지 않고 프로필이 roleProfiles에서 오지 않는다. authorTests가 본다.
  for (const t of targetList(readOliveTargets()).filter((x) => x.declaredBy === OLIVE_CHART && x.kind === "executor" && !switchOf(x))) {
    const cms = docs.filter((d) => d?.kind === "ConfigMap" && d.metadata?.namespace === t.namespace && d.metadata?.name === PROFILE_CONFIGMAP);
    const text = cms.length === 1 ? cms[0].data?.[PROFILE_KEY] : undefined;
    const want = JSON.stringify(sortKeys({ role: t.role, revision, program: "/rt/bin", argv: ["-c", "x y"], cwd: "/rt", env: envWant[String(t.role)], credentialEnv: "RT_CRED" }));
    if (text !== want) bad.push(`대상 ${t.id}의 ${PROFILE_KEY}가 입력 그대로가 아니다(ConfigMap ${cms.length}개): ${show(text)}, 기대 ${want}`);
    const deps = docs.filter((d) => d?.kind === "Deployment" && d.metadata?.namespace === t.namespace && d.metadata?.name === t.deployment);
    const ann = deps.length === 1 ? deps[0].spec?.template?.metadata?.annotations?.[PROFILE_ANNOTATION] : undefined;
    const hash = isString(text) ? createHash("sha256").update(text).digest("hex") : undefined;
    if (hash === undefined || ann !== hash) bad.push(`대상 ${t.id} 파드의 ${PROFILE_ANNOTATION}(${show(ann)})가 ${PROFILE_KEY}의 sha256(${show(hash)})이 아니다. 프로필이 바뀌어도 실행기가 다시 뜨지 않는다`);
  }
  const supEnv = (ds: any[], name: string) => {
    const dep = ds.filter((d) => d?.kind === "Deployment" && d.metadata?.namespace === "olive-control" && d.metadata?.name === "supervisor");
    return envOf(dep.length === 1 ? (podSpec(dep[0])?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER) : undefined, name);
  };
  const revisionsWant = JSON.stringify({ diagnosis: revision, isolated_reader: revision });
  if (plainOne(supEnv(docs, "OLIVE_PROFILE_REVISIONS")) !== revisionsWant) bad.push(`감독 OLIVE_PROFILE_REVISIONS가 실행기 프로필의 revision이 아니다(${envValues(supEnv(docs, "OLIVE_PROFILE_REVISIONS"))}, 기대 ${revisionsWant})`);
  if (plainOne(supEnv(docs, "OLIVE_ACCOUNT_REVISION")) !== "acct-2026.11_b") bad.push(`supervisor.account.revision으로 렌더한 감독 OLIVE_ACCOUNT_REVISION이 입력 그대로가 아니다(${envValues(supEnv(docs, "OLIVE_ACCOUNT_REVISION"))})`);
  if (plainOne(supEnv(docs, "OLIVE_ACCOUNT_NAME")) !== "ci-account") bad.push(`감독 OLIVE_ACCOUNT_NAME이 계정 별칭 ci-account가 아니다(${envValues(supEnv(docs, "OLIVE_ACCOUNT_NAME"))})`);
  const empty = render("account-empty", 'supervisor:\n  account:\n    revision: ""\n');
  if (empty.ok || !empty.out.includes("supervisor.account.revision is required")) bad.push(`계정 판이 빈 값인데 렌더가 required로 멈추지 않았다: ${empty.ok ? "렌더 성공" : empty.out.trim().slice(0, 300)}`);
  return bad;
}

// 등록표 키 이름과 클러스터 이름(supervisor.registry)이 비면 렌더가 멈추고, 꼴이 틀리면 스키마가 거절한다. 꼴이 맞는 값은 입력 그대로
// 감독 env OLIVE_ENVIRONMENT, 등록표 볼륨 items의 key, ExternalSecret olive-registry의 secretKey·remoteRef.key가 된다.
// ci/enabled.yaml의 값(CI_REGISTRY, ci)과 다른 값으로 렌더해 helper가 입력을 버리고 고정 값을 내는 것을 가려낸다.
function registryRenderTest(): string[] {
  const dir = tempDir("olive-registry");
  const render = (name: string, key: string, environment: string) => {
    const f = join(dir, `${name}.yaml`);
    writeFileSync(f, `supervisor:\n  registry:\n    key: ${JSON.stringify(key)}\n    environment: ${JSON.stringify(environment)}\n`);
    return helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/enabled.yaml`, f]);
  };
  const bad: string[] = [];
  for (const [name, key, env, want] of [
    ["key-empty", "", "ci", "supervisor.registry.key is required"],
    ["env-empty", "CI_REGISTRY", "", "supervisor.registry.environment is required"],
    ["key-path", "olive/REG", "ci", "/supervisor/registry/key"],
    ["env-upper", "CI_REGISTRY", "Prod", "/supervisor/registry/environment"],
  ]) {
    const r = render(name, key, env);
    if (r.ok || !r.out.includes(want)) bad.push(`supervisor.registry(key ${JSON.stringify(key)}, environment ${JSON.stringify(env)})의 렌더가 "${want}"로 멈추지 않았다: ${r.ok ? "렌더 성공" : r.out.trim()}`);
  }
  const ok = render("ok", "EXECUTOR_REGISTRY_X", "prod-x");
  if (!ok.ok) return [...bad, `꼴이 맞는 supervisor.registry 값이 렌더되지 않았다: ${ok.out.trim()}`];
  const docs = parseAll(ok.out);
  const dep = docs.filter((d) => d?.kind === "Deployment" && d.metadata?.namespace === "olive-control" && d.metadata?.name === "supervisor");
  const spec = dep.length === 1 ? podSpec(dep[0]) : undefined;
  const c = (spec?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
  if (plainOne(envOf(c, "OLIVE_ENVIRONMENT")) !== "prod-x") bad.push(`supervisor.registry.environment "prod-x"로 렌더한 감독 OLIVE_ENVIRONMENT가 입력 그대로가 아니다(${envValues(envOf(c, "OLIVE_ENVIRONMENT"))})`);
  const vol = (spec?.volumes ?? []).filter((v: any) => v?.name === "registry");
  if (!same(vol.map((v: any) => v?.secret?.items), [[{ key: "EXECUTOR_REGISTRY_X", path: "registry.json" }]])) bad.push(`supervisor.registry.key로 렌더한 registry 볼륨 items가 입력 그대로가 아니다(${show(vol)})`);
  const es = docs.filter((d) => d?.kind === "ExternalSecret" && d.metadata?.name === "olive-registry");
  if (!same(es.map((d: any) => d.spec?.data), [[{ secretKey: "EXECUTOR_REGISTRY_X", remoteRef: { key: "EXECUTOR_REGISTRY_X" } }]])) bad.push(`supervisor.registry.key로 렌더한 ExternalSecret olive-registry의 data가 입력 그대로가 아니다(${show(es.map((d: any) => d.spec?.data))})`);
  // 스키마 꼴에 맞는 TRUE·NULL은 따옴표 없이 렌더하면 YAML 불리언·null이 되어 두 리소스가 스키마 검사에서 떨어진다. 파싱 뒤에도 같은 글자인지 본다.
  for (const key of ["TRUE", "NULL"]) {
    const r = render(`reserved-${key}`, key, "ci");
    if (!r.ok) {
      bad.push(`supervisor.registry.key ${key}가 렌더되지 않았다: ${r.out.trim()}`);
      continue;
    }
    const ds = parseAll(r.out);
    const items = ds.filter((d) => d?.kind === "Deployment" && d.metadata?.name === "supervisor").map((d) => (podSpec(d)?.volumes ?? []).find((v: any) => v?.name === "registry")?.secret?.items);
    const data = ds.filter((d) => d?.kind === "ExternalSecret" && d.metadata?.name === "olive-registry").map((d) => d.spec?.data);
    if (!same(items, [[{ key, path: "registry.json" }]]) || !same(data, [[{ secretKey: key, remoteRef: { key } }]])) bad.push(`supervisor.registry.key ${key}가 문자열로 남지 않았다(items ${show(items)}, data ${show(data)})`);
  }
  return bad;
}

// 결과 폴더 자리(/var/lib/olive-results)는 예약이다. 장부를 그 자리나 아래에 두면 렌더가 멈추고, 다른 /var/lib/ 경로는 렌더된다.
// 렌더되는 경로는 init과 감독이 같은 PVC 폴더를 보는지까지 본다. 렌더 성공만 보면 템플릿이 init env를 기본 경로로 고정해도 통과한다.
//   렌더: init env = 정규화한 장부 경로 + "/results", init 마운트 = 장부 경로에 PVC 뿌리 하나(subPath 없음),
//     감독 = OLIVE_LEDGER_DIR과 장부 뿌리 마운트는 값 그대로, 결과 마운트는 /var/lib/olive-results에 subPath results.
//   검사: 그 렌더의 장부 칸을 켠 vm root 렌더의 감독에 옮기고 olive Application 값도 같은 경로로 바꾸면 위반이 없어야 하고,
//     거기서 init env만 기본 경로(/var/lib/olive/results)로 두면 olive-supervisor-env의 init env 위반 하나여야 한다(기대값이 값에서 나온다).
function ledgerResultPathTest(base: OliveInput): string[] {
  const dir = tempDir("olive-ledger-path");
  const bad: string[] = [];
  for (const [name, path, fails, initDir] of [
    ["same", "/var/lib/olive-results", true, ""],
    ["slash", "/var/lib/olive-results/", true, ""],
    ["under", "/var/lib/olive-results/ledger", true, ""],
    ["sibling", "/var/lib/olive-ledger", false, "/var/lib/olive-ledger/results"],
    ["unclean", "/var/lib//olive-ledger/", false, "/var/lib/olive-ledger/results"],
  ] as const) {
    const f = join(dir, `${name}.yaml`);
    writeFileSync(f, `supervisor:\n  ledger:\n    mountPath: ${JSON.stringify(path)}\n`);
    const r = helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/enabled.yaml`, f]);
    if (fails && (r.ok || !r.out.includes("collides with the reserved result directory"))) bad.push(`supervisor.ledger.mountPath ${path}의 렌더가 결과 폴더 예약으로 멈추지 않았다: ${r.ok ? "렌더 성공" : r.out.trim()}`);
    if (!fails && !r.ok) bad.push(`supervisor.ledger.mountPath ${path}가 렌더되지 않았다: ${r.out.trim()}`);
    if (!fails && r.ok) bad.push(...ledgerPathCases(base, path, initDir, r.out));
  }
  return bad;
}
function ledgerPathCases(base: OliveInput, path: string, initDir: string, rendered: string): string[] {
  const at = `supervisor.ledger.mountPath ${path}`;
  const isSup = (d: Doc) => d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor";
  const parts = (d: Doc | undefined) => {
    const pod = podSpec(d?.obj ?? {});
    return { init: pod?.initContainers?.find((c: any) => c?.name === SUP_INIT_CONTAINER), ctr: pod?.containers?.find((c: any) => c?.name === SUPERVISOR_CONTAINER) };
  };
  const { init, ctr } = parts(parseRendered("chart:olive/ledger-path", rendered).docs.find(isSup));
  if (!init || !ctr) return [`${at}: 렌더에 감독의 init ${SUP_INIT_CONTAINER}·컨테이너 ${SUPERVISOR_CONTAINER}가 없다`];
  const got = {
    initEnv: init.env,
    initMounts: init.volumeMounts,
    ledgerEnv: envOf(ctr, "OLIVE_LEDGER_DIR"),
    ledgerMounts: (ctr.volumeMounts ?? []).filter((m: any) => m?.name === "ledger"),
  };
  const want = {
    initEnv: [{ name: "OLIVE_RESULT_DIR", value: initDir }],
    initMounts: [{ name: "ledger", mountPath: path }],
    ledgerEnv: [{ name: "OLIVE_LEDGER_DIR", value: path }],
    ledgerMounts: [{ name: "ledger", mountPath: path }, { name: "ledger", mountPath: "/var/lib/olive-results", subPath: "results" }],
  };
  if (!same(got, want)) return [`${at}: 렌더의 init env·마운트와 감독 장부 칸(${show(got)})이 ${show(want)}와 다르다(init과 감독이 같은 PVC 폴더 results를 봐야 한다)`];
  const transplant = (initValue: string) => {
    const input = flatInput(base);
    const vm = (input.deployed[FORCED] ?? []).find((d) => isSup(d) && sourceOf(d.origin).cluster === "vm");
    const app = argoApps(input.deployed[FORCED] ?? []).find((a) => sourceOf(a.origin).cluster === "vm" && effectiveSources(a.obj.spec).some((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
    const s = app ? effectiveSources(app.obj.spec).find((x: any) => sameRepo(x?.repoURL) && x?.path === OLIVE_CHART) : undefined;
    const p = parts(vm);
    if (!p.init || !p.ctr || !s?.helm?.valuesObject?.supervisor) throw new Error("켠 vm root 렌더의 감독·olive Application 값을 찾지 못했다");
    const sup = s.helm.valuesObject.supervisor;
    sup.ledger = { ...(sup.ledger ?? {}), mountPath: path };
    p.init.env = [{ name: "OLIVE_RESULT_DIR", value: initValue }];
    p.init.volumeMounts = structuredClone(init.volumeMounts);
    const ledgerEnv = envOf(p.ctr, "OLIVE_LEDGER_DIR");
    if (ledgerEnv.length !== 1) throw new Error(`vm 감독의 env OLIVE_LEDGER_DIR가 ${ledgerEnv.length}개다`);
    ledgerEnv[0].value = path;
    p.ctr.volumeMounts = [...structuredClone(got.ledgerMounts), ...(p.ctr.volumeMounts ?? []).filter((m: any) => m?.name !== "ledger")];
    return allChecks(input);
  };
  const bad: string[] = [];
  try {
    const ok = transplant(initDir);
    if (ok.length > 0) bad.push(`${at}: 렌더 그대로 옮긴 vm 감독이 걸렸다: ${ok.map(fmt).join("; ")}`);
    const pinned = transplant("/var/lib/olive/results");
    if (pinned.length !== 1 || pinned[0].rule !== "olive-supervisor-env" || !pinned[0].message.includes("init env OLIVE_RESULT_DIR")) {
      bad.push(`${at}: init env만 기본 경로로 둔 vm 감독이 init env 위반 하나로 걸리지 않았다: ${JSON.stringify(pinned.map(fmt))}`);
    }
  } catch (e) {
    bad.push(`${at}: ${(e as Error).message}`);
  }
  return bad;
}

// 정책 판 번호(D-108)가 비면 렌더가 멈추고(templates/_helpers.tpl olive.policyRevision), 계약 v1 꼴이 아니면 스키마가 거절한다.
// fixture는 렌더가 끝난 문서를 고치므로 값 → 렌더 실패는 여기서만 본다. 꼴이 맞는 값은 렌더된다(막는 범위가 넓지 않다).
function policyRevisionRenderTest(): string[] {
  const dir = tempDir("olive-policy");
  const render = (name: string, revision: string) => {
    const f = join(dir, `${name}.yaml`);
    writeFileSync(f, `policy:\n  revision: ${JSON.stringify(revision)}\n`);
    return helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/session.yaml`, f]);
  };
  const bad: string[] = [];
  const empty = render("empty", "");
  if (empty.ok || !empty.out.includes("policy.revision is required")) bad.push(`policy.revision이 빈 값인데 렌더가 그 이유로 멈추지 않았다: ${empty.ok ? "렌더 성공" : empty.out.trim()}`);
  for (const [name, v] of [["dash", "-lead"], ["long", "a".repeat(65)], ["space", "a b"]]) {
    const r = render(name, v);
    if (r.ok || !/policy\.revision|\/policy\/revision/.test(r.out)) bad.push(`policy.revision ${JSON.stringify(v)}는 계약 v1 꼴이 아닌데 스키마가 그 자리로 거절하지 않았다: ${r.ok ? "렌더 성공" : r.out.trim()}`);
  }
  // 렌더 성공만 보면 helper가 입력을 버리고 고정 값을 내도 통과한다. 감독·두 실행기·세션 실행기 env가 입력 문자열 그대로인지 본다(세션까지 켠 ci/session.yaml).
  // ci/enabled.yaml의 값(ci-policy)과 다른 값이어야 그 고정을 가려낸다.
  const want = "2026-11-24.1_a";
  const ok = render("ok", want);
  if (!ok.ok) bad.push(`policy.revision ${JSON.stringify(want)}는 꼴이 맞는데 렌더되지 않았다: ${ok.out.trim()}`);
  else {
    const docs = parseAll(ok.out);
    // 작성 실행기는 ci/session.yaml이 켜지 않는다. authorTests가 본다.
    for (const t of targetList(readOliveTargets()).filter((x) => x.declaredBy === OLIVE_CHART && OLIVE_KINDS.has(x.kind) && !switchOf(x))) {
      const name = t.kind === "supervisor" ? SUPERVISOR_CONTAINER : t.kind === SESSION_KIND ? SESSION_CONTROL : EXECUTOR_CONTAINER;
      const deps = docs.filter((d) => d?.kind === "Deployment" && d.metadata?.namespace === t.namespace && d.metadata?.name === t.deployment);
      const c = deps.length === 1 ? (podSpec(deps[0])?.containers ?? []).find((x: any) => x?.name === name) : undefined;
      const got = envOf(c, "OLIVE_POLICY_REVISION");
      if (plainOne(got) !== want) bad.push(`policy.revision ${JSON.stringify(want)}로 렌더한 대상 ${t.id}(${t.namespace}/${t.deployment} container ${name})의 OLIVE_POLICY_REVISION이 입력 그대로가 아니다(Deployment ${deps.length}개, env ${envValues(got)})`);
    }
  }
  return bad;
}

// 목록 안 Application은 모든 렌더가 지나는 parseRendered가 거절한다. root 차트 출력(Application source 렌더)과 root 파일 자체 둘 다.
// root 파일은 실제 renderAll에 내용을 바꿔 넣어 본다(root 파일은 visit을 거치지 않고 add만 지난다).
const LISTED_APP = "---\napiVersion: v1\nkind: List\nitems:\n  - {apiVersion: argoproj.io/v1alpha1, kind: Application, metadata: {name: child}}\n";
function listedAppTests(): string[] {
  const bad: string[] = [];
  const hit = (vs: Violation[], where: string) => vs.some((v) => v.rule === "render" && v.where === where && v.message.includes("목록(items) 안의 Application/child"));
  const out = parseRendered("root-prod[prod]:platform/root", `apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata: {name: adguard}\n${LISTED_APP}`, "argocd");
  if (out.docs.length !== 2 || !hit(out.violations, "root-prod[prod]:platform/root")) bad.push(`parseRendered가 root 차트 출력의 목록 안 Application을 거절하지 않았다: ${out.violations.map(fmt).join("; ") || "없음"}`);
  const rf = gitFiles("platform/root/root-*.yaml")[0];
  if (!rf) return [...bad, "root 파일(platform/root/root-*.yaml)이 없다"];
  const r = renderAll({ rootText: { [rf]: `${readText(rf)}\n${LISTED_APP}` } });
  if (!hit(r.violations, rf)) bad.push(`renderAll이 root 파일 ${rf} 자체의 목록 안 Application을 거절하지 않았다: ${r.violations.map(fmt).join("; ") || "없음"}`);
  return bad;
}

// 다중 문서 값 파일(Helm은 문서별로 읽어 뒤 문서가 덮는다). 첫 문서는 platform/olive/ci/enabled.yaml, 둘째 문서는 정상 digest다
// (올리브 이미지와 역할 이미지 둘 다. 최상위 키 단위로 덮이므로 역할 이미지는 repository까지 다시 적는다).
// 보충값을 거친 렌더의 Deployment 이미지가 Helm 단독 렌더와 같아야 한다(보충값이 정상 digest를 시험값으로 덮지 않는다).
function multiDocValuesTest(): string[] {
  const real = `sha256:${"7".repeat(64)}`;
  const dir = tempDir("olive-values");
  const vf = join(dir, "multi.yaml");
  const roles = ["diagnosis", "isolated_reader"].map((r) => `  ${r}:\n    repository: example.invalid/olive-role-${r.replace("_", "-")}\n    digest: ${real}\n`).join("");
  writeFileSync(vf, `${readText(`${OLIVE_CHART}/ci/enabled.yaml`)}\n---\nimage:\n  digest: ${real}\nroleImages:\n${roles}`);
  const images = (r: { ok: boolean; out: string }) =>
    // 출구 프록시(ns olive-egress)의 Envoy 이미지는 값이 아니라 템플릿에 고정이라 보충값과 상관없다. 그 이미지는 olive-session-egress가 본다.
    r.ok ? parseAll(r.out).filter((d) => d?.kind === "Deployment" && d.metadata?.namespace !== SESSION_EGRESS_NS).flatMap((d) => (podSpec(d)?.containers ?? []).map((c: any) => String(c.image))).sort() : [`렌더 실패: ${r.out.trim()}`];
  const helmOnly = images(helmTemplate("olive", OLIVE_CHART, "app-olive", [vf]));
  const vo = filledValuesObject(OLIVE_CHART, [vf], undefined, renderFill()[OLIVE_CHART]);
  const files = [vf];
  if (vo) {
    files.push(join(dir, "values.json"));
    writeFileSync(files[1], JSON.stringify(vo));
  }
  const filled = images(helmTemplate("olive", OLIVE_CHART, "app-olive", files));
  if (helmOnly.length === 0 || !helmOnly.every((i) => i.endsWith(`@${real}`)) || JSON.stringify(filled) !== JSON.stringify(helmOnly)) {
    return [`다중 문서 값 파일: 보충값 렌더 이미지 ${JSON.stringify(filled)}가 Helm 단독 ${JSON.stringify(helmOnly)}와 다르다(기대 digest ${real})`];
  }
  return [];
}

// 값 파일 하나의 여러 문서는 Helm이 그 파일 안에서 먼저 합치고, 합친 맵을 앞 파일 위에 겹친다. 문서를 앞 파일 위에 하나씩 겹치면
// 첫 문서의 `키: null`이 앞 파일의 값까지 지워 최종 값이 갈린다. 같은 두 문서를 파일 둘로 넘기면 앞 파일의 값이 지워진다(대조군).
function valueFileLayerTests(): string[] {
  const dir = tempDir("olive-value-layers");
  let n = 0;
  const valueFile = (text: string) => {
    const f = join(dir, `${n++}.yaml`);
    writeFileSync(f, text);
    // valueFiles는 차트 폴더에서의 상대 경로다.
    return relative(join(ROOT, OLIVE_CHART), f);
  };
  // [이름, 경로, 앞 파일, 뒤 문서 둘, 뒤 문서가 한 파일일 때, 파일 둘일 때]
  const cases: [string, string, string, [string, string], unknown, unknown][] = [
    ["감독 장부 경로", "supervisor.ledger.mountPath", "supervisor: {ledger: {mountPath: /var/lib/olive-alt}}", ["supervisor: {ledger: null}", "supervisor: {ledger: {size: 1Gi}}"], "/var/lib/olive-alt", "/var/lib/olive"],
    ["복구 스위치", "externalSecrets.enabled", "externalSecrets: {enabled: false}", ["externalSecrets: null", "externalSecrets: {}"], false, true],
    ["현관", "frontDoor.live", "frontDoor: {live: true}", ["frontDoor: null", "frontDoor: {namespace: app-homelab-bot}"], true, false],
  ];
  const bad: string[] = [];
  for (const [name, path, first, [a, b], one, two] of cases) {
    for (const [shape, late, want] of [["뒤 파일 하나", [`${a}\n---\n${b}\n`], one], ["뒤 파일 둘", [a, b], two]] as const) {
      const got = lastValue(sourceLayers({ helm: { valueFiles: [first, ...late].map(valueFile) } }), path);
      if (got !== want) bad.push(`값 파일 층(${name}, ${shape}): ${show(got)}, 기대 ${show(want)}`);
    }
  }
  return bad;
}

// 호스트 매니페스트는 install.sh와 같이 바로 아래의 숨김 아닌 .yaml만 읽는다. 허용 클래스가 하위 디렉터리나 숨김 파일에만 있으면 실패다.
function hostScopeTest(): string[] {
  const sc = "apiVersion: storage.k8s.io/v1\nkind: StorageClass\nmetadata: {name: local-retain}\nprovisioner: rancher.io/local-path\n";
  const tracked = [`${HOST_MANIFEST_DIR}/examples/local-retain.yaml`, `${HOST_MANIFEST_DIR}/.local-retain.yaml`, `${HOST_MANIFEST_DIR}/other.yaml`];
  const host = readHostManifests(tracked, (f) => (f.endsWith("/other.yaml") ? "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: x, namespace: kube-system}\n" : sc));
  const bad: string[] = [];
  if (JSON.stringify(host.docs.map((d) => d.origin)) !== JSON.stringify([`host:${HOST_MANIFEST_DIR}/other.yaml`])) bad.push(`readHostManifests가 바로 아래가 아닌 파일을 읽었다: ${JSON.stringify(host.docs.map((d) => d.origin))}`);
  if (!checkOliveIsolation([], readOliveTargets(), host).some((v) => v.message.includes("허용 클래스 local-retain의 StorageClass 선언이 없다"))) bad.push("허용 클래스가 하위 디렉터리·숨김 파일에만 있는데 olive-isolation이 실패하지 않았다");
  return bad;
}

// 목록 모양의 거절(render.ts listShapeErrors)이 렌더·호스트 입력 양쪽에 걸리는지.
// 타입을 생략한 자식은 "선언이 없다"가 아니라 거절 메시지로 실패해야 한다(복원하지 않는다는 것이 보이게).
const UNTYPED_SC = "apiVersion: storage.k8s.io/v1\nkind: StorageClassList\nitems:\n  - metadata: {name: local-retain}\n    provisioner: rancher.io/local-path\n    reclaimPolicy: Retain\n    volumeBindingMode: WaitForFirstConsumer\n";
const UNTYPED_PV = "apiVersion: v1\nkind: PersistentVolumeList\nitems:\n  - metadata: {name: stray}\n    spec: {capacity: {storage: 1Gi}, accessModes: [ReadWriteOnce], storageClassName: local-retain, hostPath: {path: /var/lib/stray}}\n";
const TYPED_SC = "apiVersion: storage.k8s.io/v1\nkind: StorageClass\nmetadata: {name: local-retain}\nprovisioner: rancher.io/local-path\n";
function listShapeTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const untyped = "에 apiVersion·kind가 없다";
  const nested = "가 다시 목록이다";
  const hosts: [string, Record<string, string>][] = [
    ["타입을 생략한 StorageClassList", { "sc.yaml": UNTYPED_SC }],
    ["타입을 생략한 PersistentVolumeList", { "local-retain.yaml": TYPED_SC, "stray-pv.yaml": UNTYPED_PV }],
  ];
  for (const [name, files] of hosts) {
    const host = readHostManifests(Object.keys(files).map((f) => `${HOST_MANIFEST_DIR}/${f}`), (f) => files[basename(f)]);
    const got = checkOliveIsolation([], readOliveTargets(), host).filter((v) => v.where.startsWith(HOST_MANIFEST_DIR));
    if (!got.some((v) => v.rule === "olive-isolation" && v.message.includes(untyped)) || got.some((v) => v.message.includes("StorageClass 선언이 없다"))) {
      bad.push(`호스트 ${name}가 목록 모양 거절로 실패하지 않았다: ${got.map(fmt).join("; ") || "없음"}`);
    }
    for (const text of Object.values(files)) {
      if (!text.includes("List\n")) continue;
      const r = parseRendered("fixture[vm]:platform/x", text, "x");
      if (!r.violations.some((v) => v.rule === "render" && v.message.includes(untyped))) bad.push(`렌더 ${name}를 parseRendered가 거절하지 않았다`);
    }
  }
  // 목록 안의 목록: 켠 root 렌더에서 olive-diagnosis의 Namespace를 List → NamespaceList 안에만 둔다. Argo CD가 배포하는 것은
  // NamespaceList 하나이므로 거절돼야 하고, 거절이 없어도 격리 검사가 Namespace를 손자에서 찾아 조용히 통과하면 안 된다.
  const docs = structuredClone(base.deployed[FORCED] ?? []);
  const wrapped = docs.filter((d) => d.obj.kind === "Namespace" && d.obj.metadata?.name === "olive-diagnosis");
  if (wrapped.length === 0) return [...bad, `${FORCED} 렌더에 olive-diagnosis Namespace가 없다`];
  for (const d of wrapped) d.obj = { apiVersion: "v1", kind: "List", items: [{ apiVersion: "v1", kind: "NamespaceList", items: [d.obj] }] };
  const r = parseRendered(wrapped[0].origin, JSON.stringify(wrapped[0].obj), wrapped[0].ns);
  if (!r.violations.some((v) => v.rule === "render" && v.message.includes(nested))) bad.push(`List → NamespaceList → Namespace를 parseRendered가 거절하지 않았다: ${r.violations.map(fmt).join("; ") || "없음"}`);
  if (!checkOliveIsolation(docs, base.targets, null).some((v) => v.message.includes("olive-diagnosis의 Namespace가 같은 렌더에 없다"))) bad.push("Namespace가 목록 안의 목록에만 있는데 격리 검사가 손자를 배포된 것으로 셌다");
  const host = readHostManifests([`${HOST_MANIFEST_DIR}/nested.yaml`, `${HOST_MANIFEST_DIR}/local-retain.yaml`], (f) => (f.endsWith("nested.yaml") ? `apiVersion: v1\nkind: List\nitems:\n  - ${JSON.stringify(wrapped[0].obj.items[0])}\n` : TYPED_SC));
  if (!host.errors.some((e) => e.includes(nested))) bad.push(`호스트의 목록 안의 목록을 거절하지 않았다: ${JSON.stringify(host.errors)}`);
  return bad;
}

// 원인이 둘 이상인 키 검사 사례(fixture는 위반 하나여야 해서 여기서 본다). 위반 목록이 기대와 개수까지 같아야 한다.
// 켠 값에서 ExternalSecret 생성이 모두 빠져도 store 검사가 남는지, 복구 스위치를 끈 클러스터 렌더가 이 차트 store·ES 0개를 요구하고
// 다른 출처의 store는 계속 보는지, 실제 차트를 끈 값으로 렌더한 출력이 통과하는지.
// 입력의 운영·VM 스위치가 켜졌든 꺼졌든(복구 PR) 같은 결과여야 한다. 그래서 각 사례가 전제(스위치 값, 남은 리소스)를 직접 만든다.
// 켠 store가 있어야 하는 사례(감독 store)는 클러스터 렌더가 아니라 합성 클러스터 ci에 차트 ci 렌더를 넣어 본다(아래 synthetic).
const EXTRA_STORE = { apiVersion: "external-secrets.io/v1", kind: "ClusterSecretStore", metadata: { name: "ci-extra" }, spec: { conditions: [{ namespaces: ["olive-reader"] }], provider: { fake: { data: [{ key: "PUBLIC_MARKER", value: "public" }] } } } };
// 두 배포 렌더의 키 검사 기대: [where 전체, 문구 조각...]. 순서와 상관없이 줄마다 정확히 한 건이고 다른 위반이 없어야 한다.
type KeyWant = [where: string, ...parts: string[]];
const keyHitsAre = (got: Violation[], want: KeyWant[]) =>
  got.length === want.length && want.every(([where, ...parts]) => got.filter((v) => v.rule === "olive-executor-key" && v.where === where && parts.every((p) => v.message.includes(p))).length === 1);
function executorKeyTests(base: OliveInput): string[] {
  const bad: string[] = [];
  // 작성 실행기는 아래 사례가 고치는 렌더(ci/enabled.yaml)에 없다.
  const executors = targetList(base.targets).filter((t) => t.kind === "executor" && t.declaredBy === OLIVE_CHART && !switchOf(t));
  const noEs = executors.map((t) => `대상 ${t.id}의 ns ${t.namespace}에 효과 서명 키 ExternalSecret(target ${EFFECT_KEY_SECRET})이 정확히 하나가 아니다(0개)`);
  // 감독 ns의 생산자 셋도 함께 빠진다(olive-supervisor-env).
  const noSupEs = 'ns olive-control의 ExternalSecret이 감독 표와 다르다: 빠짐 ["olive-signing-key","olive-registry","olive-account-ci-account"]';
  // 차트 ci 렌더 가운데 ci/enabled.yaml 하나만 고친다(기대 위반은 렌더 하나 기준이다).
  const dropEs: PatchOp[] = [{ in: "chart", select: { kind: "ExternalSecret", origin: CI_ENABLED }, drop: true }];
  const extraOpen = "store ci-extra가 실행기 ns olive-reader에 열려 있다";
  // 복구 스위치를 끈 클러스터(vm): 렌더 때 정한 스위치 값(keySwitch)을 끔으로 두고, dropOwned면 이 차트의 store·ES를 뺀다.
  // 0을 돌려주면 vm 렌더에 olive 문서가 없다는 뜻이다.
  const vm = (d: Doc) => sourceOf(d.origin).cluster === "vm";
  const switchOff = (input: OliveInput, dropOwned: boolean) => {
    input.keySwitch = { ...input.keySwitch, vm: false };
    const docs = input.deployed[FORCED];
    if (dropOwned) input.deployed[FORCED] = docs.filter((d) => !(vm(d) && sourceOf(d.origin).path === OLIVE_CHART && ["ClusterSecretStore", "ExternalSecret"].includes(d.obj.kind)));
    return docs.filter((d) => vm(d) && sourceOf(d.origin).path === OLIVE_CHART).length;
  };
  // 끈 값인데 남은 이 차트 리소스 하나. 차트 ci 렌더의 store를 vm 올리브 출처로 넣는다(입력 vm에 store가 없어도 같은 사례가 된다).
  const residual = expand(base.charts[OLIVE_CHART] ?? []).find((d) => d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === "infisical-olive-executor-reader");
  const leave = (input: OliveInput) => (residual ? input.deployed[FORCED].push({ origin: "olive[vm]:platform/olive", obj: structuredClone(residual.obj) }) : 0);
  const addVm = (input: OliveInput) => input.deployed[FORCED].push({ origin: "external-secrets-stores[vm]:platform/external-secrets", obj: structuredClone(EXTRA_STORE) });
  const STORES_PROD = "external-secrets-stores[prod]:platform/external-secrets";
  // 세션 ns도 작업자 실행기 ns처럼 운영 값이 켬이든 끔이든 한 번씩 걸린다.
  const prodExecutorNs = [...executors, ...targetList(base.targets).filter((t) => (t.kind === SESSION_KIND || switchOf(t)) && t.declaredBy === OLIVE_CHART)].map((t) => t.namespace);
  const posixOpen = (ns: string) => `store ci-posix-class가 실행기 ns ${ns}에 열려 있다(namespaceRegexes "[[:lower:]]": 이 검사가 풀지 않는 정규식 문법이다`;
  const cases: [string, PatchOp[], ((i: OliveInput) => unknown) | undefined, string[]][] = [
    ["켠 값에서 ExternalSecret이 0개", dropEs, undefined, [...noEs, noSupEs]],
    ["켠 값에서 ExternalSecret이 0개 + 실행기 ns에 열린 store", [...dropEs, { in: "chart", add: EXTRA_STORE }, { in: "chart", select: { name: "ci-extra", origin: CI_FRONT_DOOR }, drop: true }, { in: "chart", select: { name: "ci-extra", origin: CI_SESSION }, drop: true }, { in: "chart", select: { name: "ci-extra", origin: CI_LEDGER_COPY }, drop: true }, { in: "chart", select: { name: "ci-extra", origin: CI_DIAGNOSIS }, drop: true }, { in: "chart", select: { name: "ci-extra", origin: CI_AUTHOR }, drop: true }, { in: "chart", select: { name: "ci-extra", origin: CI_REVIEWER }, drop: true }, { in: "chart", select: { name: "ci-extra", origin: CI_READER }, drop: true }], undefined, [...noEs, noSupEs, extraOpen]],
    [
      "켠 값에서 ExternalSecret이 0개 + 전용 store 폴더가 하위 폴더",
      [...dropEs, { in: "chart", select: { kind: "ClusterSecretStore", name: "infisical-olive-executor-reader", origin: CI_ENABLED }, set: { "spec.provider.infisical.secretsScope.secretsPath": "/olive/executors/reader/ci" } }],
      undefined,
      [...noEs, noSupEs, `store infisical-olive-executor-reader의 secretsPath("/olive/executors/reader/ci")가 /olive/executors/reader가 아니다`],
    ],
    ["끈 값(vm)인데 이 차트 store가 남음", [], (i) => switchOff(i, true) && leave(i), ["복구 스위치(externalSecrets.enabled)를 끈 렌더에 이 차트의 store·ExternalSecret이 1개 있다"]],
    ["끈 값(vm)의 정상 렌더", [], (i) => switchOff(i, true), []],
    ["끈 값(vm) + 다른 차트 store가 실행기 ns에 열림", [], (i) => switchOff(i, true) && addVm(i), [`${extraOpen}(conditions namespaces에 olive-reader가 있다). 실행기 ns에 열린 store는 없다(복구 스위치 끔)`]],
    [
      "끈 값(vm)의 소유 Application이 없음",
      [],
      (i) => {
        const n = switchOff(i, true);
        i.deployed[FORCED] = i.deployed[FORCED].filter((d) => !(vm(d) && argoApps([d]).some((a) => effectiveSources(a.obj.spec).some((s) => s?.path === OLIVE_CHART))));
        return n;
      },
      // 소유 Application 누락은 olive-ignore-differences가 낸다. 키 검사는 렌더 때의 끔을 지켜 store·ES를 요구하지 않는다.
      ["platform/olive를 배포하는 Application이 0개다"],
    ],
    [
      "POSIX 문자 클래스 정규식 store(prod)",
      [],
      (i) =>
        i.deployed[FORCED].push({
          origin: STORES_PROD,
          obj: { ...structuredClone(EXTRA_STORE), metadata: { name: "ci-posix-class" }, spec: { ...structuredClone(EXTRA_STORE.spec), conditions: [{ namespaceRegexes: ["[[:lower:]]"] }] } },
        }),
      [...prodExecutorNs.map(posixOpen), ...["감독 ns olive-control", "장부 사본 ns olive-ledger-copy"].map((at) => `store ci-posix-class가 ${at}에 열려 있다(namespaceRegexes "[[:lower:]]": 이 검사가 풀지 않는 정규식 문법이다`)],
    ],
  ];
  const compare = (name: string, got: Violation[], want: string[]) => {
    const unmatched = got.filter((v) => !(["olive-executor-key", "olive-ignore-differences", "olive-supervisor-env"].includes(v.rule) && want.some((w) => v.message.includes(w))));
    const counts = want.map((w) => got.filter((v) => v.message.includes(w)).length);
    if (unmatched.length > 0 || counts.some((n) => n !== 1) || got.length !== want.length) {
      bad.push(`${name}: 기대한 위반 ${want.length}개(각 1번)와 다르다. 걸린 것: ${got.map(fmt).join("; ") || "없음"}`);
    }
  };
  for (const [name, ops, prep, want] of cases) {
    const input = flatInput(base);
    const err = applyPatch(input, ops);
    if (err) {
      bad.push(`${name}: ${err}`);
      continue;
    }
    if (prep && !prep(input)) {
      bad.push(`${name}: ${FORCED} 렌더에 사례의 전제 문서(올리브 문서, 차트 store, 감독 store)가 없다`);
      continue;
    }
    compare(name, allChecks(input), want);
  }
  // 실제 차트를 복구 스위치 끈 값으로 렌더한 출력. 이 차트 store·ES가 0개라 위반이 없어야 한다.
  const dir = tempDir("olive-key-off");
  const off = join(dir, "off.yaml");
  writeFileSync(off, "externalSecrets:\n  enabled: false\n");
  const r = helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/enabled.yaml`, off]);
  const enabled = switchOn([...chartLayer(), ...valueLayers(`${OLIVE_CHART}/ci/enabled.yaml`), { externalSecrets: { enabled: false } }]);
  if (!r.ok) bad.push(`복구 스위치 끈 값 렌더 실패: ${r.out.trim()}`);
  else {
    const unit = { where: "chart:olive/ci/enabled.yaml+off", docs: parseAll(r.out).map((obj) => ({ origin: "chart:olive/ci/enabled.yaml+off", obj })), owned: () => true, enabled };
    const sup = targetList(base.targets).find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
    const got = executorKeyViolations(unit, executors, sup);
    if (enabled || got.length > 0) bad.push(`복구 스위치 끈 값 렌더(스위치 ${enabled ? "켬" : "끔"}으로 읽음)가 통과하지 않았다: ${got.map(fmt).join("; ") || "없음"}`);
    bad.push(...syntheticKeyTests(base, parseAll(r.out), residual, compare));
  }
  // 배선 검사(checkKeySwitchWiring). 값 파일에서 끈 클러스터만 보고, Application이 받은 값이 끔이 아니거나 없으면 한 건이다.
  const wiring: [string, Record<string, boolean>, string[], number][] = [
    ["끈 클러스터가 끔을 받음", { vm: false, prod: true }, ["vm"], 0],
    ["끈 클러스터가 켬을 받음", { vm: true, prod: true }, ["vm"], 1],
    ["끈 클러스터의 값이 없음", { prod: true }, ["vm"], 1],
    ["끈 클러스터 없음", { vm: true, prod: true }, [], 0],
  ];
  for (const [name, ks, offs, n] of wiring) {
    const got = checkKeySwitchWiring(ks, offs);
    if (got.length !== n || got.some((v) => v.rule !== "olive-executor-key")) bad.push(`배선 ${name}: 위반 ${n}건이어야 하는데 ${got.length}건이다: ${got.map(fmt).join("; ") || "없음"}`);
  }
  return bad;
}

// 합성 클러스터 ci의 키 검사(checkExecutorKey: 클러스터별 렌더 단위 → 키 규칙, 다른 규칙은 보지 않는다). 실제 클러스터 값과 상관없다.
// 켠 문서는 차트 ci 렌더(ci/enabled.yaml), 끈 문서는 같은 값에 externalSecrets.enabled: false를 얹은 렌더(offObjs)다.
// 스위치 값은 실제 CI처럼 olive Application(지금 root 렌더의 것을 ci로 옮김)의 valuesObject에서 renderedKeySwitch로 읽는다.
// 소유 Application이 없는 사례는 렌더 때 읽은 끔을 그대로 넘긴다. fixture가 Application을 지워도 입력의 keySwitch는 남기 때문이다.
function syntheticKeyTests(base: OliveInput, offObjs: any[], residual: Doc | undefined, compare: (name: string, got: Violation[], want: string[]) => void): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const executors = targets.filter((t) => t.kind === "executor" && t.declaredBy === OLIVE_CHART && !switchOf(t));
  const ON = "chart:olive/ci/enabled.yaml";
  const CI_OLIVE = "olive[ci]:platform/olive";
  const CI_STORES = "external-secrets-stores[ci]:platform/external-secrets";
  const onObjs = expand(base.charts[OLIVE_CHART] ?? []).filter((d) => d.origin === ON).map((d) => d.obj);
  const app = argoApps(expand(base.deployed[FORCED] ?? [])).find((a) => effectiveSources(a.obj.spec).some((s) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
  const isSup = (d: Doc) => d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === SUPERVISOR_STORE;
  if (!app || onObjs.length === 0 || !onObjs.some((obj) => isSup({ origin: ON, obj })) || !residual) {
    return [`합성 클러스터 ci: 전제 문서(${FORCED}의 olive Application, ${ON} 렌더와 그 감독 store, 차트 store)가 없다`];
  }
  // 값은 유효 소스(단수 source든 배열 sources든) 중 이 저장소의 platform/olive 소스에만 넣는다. 다른 소스(값 ref 등)는 그대로 둔다.
  const appWith = (enabled: boolean): Doc => {
    const a = structuredClone(app);
    a.origin = a.origin.replace(/\[[^\]]+\]/, "[ci]");
    for (const s of effectiveSources(a.obj.spec).filter((s) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART)) {
      // 작업자 실행기는 켬, 세션은 끔으로 둔다. 견줄 차트 렌더(ci/enabled.yaml)에 작업자 실행기만 있다. 옮겨 온 클러스터의 값에 맡기면 그 클러스터가
      // 세션을 켜는 날 합성 렌더에 없는 세션 store를 요구한다.
      s.helm = { ...s.helm, valuesObject: { ...s.helm?.valuesObject, externalSecrets: { enabled }, workerExecutors: { enabled: true }, session: { enabled: false } } };
    }
    return a;
  };
  const olive = (objs: any[]): Doc[] => objs.map((obj) => ({ origin: CI_OLIVE, obj: structuredClone(obj) }));
  const run = (name: string, docs: Doc[], want: string[], keySwitch = renderedKeySwitch(docs), expectSwitch?: boolean) => {
    if (expectSwitch !== undefined && keySwitch.ci !== expectSwitch) return bad.push(`합성 ${name}: Application에서 읽은 스위치가 ${show(keySwitch.ci)}다(기대 ${expectSwitch})`);
    compare(`합성 ${name}`, checkExecutorKey(targets, {}, { [FORCED]: docs }, keySwitch), want);
  };
  const off = [appWith(false), ...olive(offObjs)];
  run("끔 + store·ES 0개", off, [], undefined, false);
  run("끔 + 이 차트 store 하나 남음", [...off, ...olive([residual.obj])], ["복구 스위치(externalSecrets.enabled)를 끈 렌더에 이 차트의 store·ExternalSecret이 1개 있다"], undefined, false);
  const noApp = off.slice(1);
  if (renderedKeySwitch(noApp).ci !== undefined) bad.push("합성 소유 Application 없음: Application이 없는데 스위치 값이 읽혔다");
  run("소유 Application 없음 + 렌더 때의 끔", noApp, [], renderedKeySwitch(off), false);
  run("켬 + store·ES 0개", [appWith(true), ...olive(offObjs)], [
    `감독 store ${SUPERVISOR_STORE}가 정확히 하나가 아니다(0개`,
    ...executors.flatMap((t) => [`대상 ${t.id}의 ClusterSecretStore ${effectKeyStore(t)}가 정확히 하나가 아니다(0개)`, `대상 ${t.id}의 ns ${t.namespace}에 효과 서명 키 ExternalSecret(target ${EFFECT_KEY_SECRET})이 정확히 하나가 아니다(0개)`]),
  ], undefined, true);
  const on = [appWith(true), ...olive(onObjs)];
  run("켬 정상", on, [], undefined, true);
  // 감독 store가 다른 출처에서만 오고 감독 ns를 막음, 또 같은 이름이 두 출처에 하나씩. 출처와 상관없이 이름으로 모아야 잡힌다.
  const moved = structuredClone(on);
  for (const d of moved.filter(isSup)) ((d.origin = CI_STORES), (d.obj.spec.conditions = [{ namespaceRegexes: ["^$"] }]));
  run("다른 출처의 감독 store가 감독 ns를 막음", moved, [`감독 store ${SUPERVISOR_STORE}의 conditions([{"namespaceRegexes":["^$"]}])가`], undefined, true);
  run("감독 store가 두 출처에 하나씩", [...on, ...on.filter(isSup).map((d) => ({ origin: CI_STORES, obj: structuredClone(d.obj) }))], [`감독 store ${SUPERVISOR_STORE}가 정확히 하나가 아니다(2개`], undefined, true);
  // 실제 렌더(REAL)도 켠 root 렌더와 같은 규칙을 그 렌더의 값과 문서로 받는다. 위반은 렌더마다 하나씩이고 where가 어느 렌더의 어느 문서인지 가른다.
  const runReal = (name: string, real: Doc[], forced: Doc[], want: KeyWant[]) => {
    const got = checkExecutorKey(targets, {}, { [REAL]: real, [FORCED]: forced }, renderedKeySwitch(forced));
    if (!keyHitsAre(got, want)) bad.push(`합성 ${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  };
  const extra: Doc = { origin: CI_STORES, obj: EXTRA_STORE };
  const noReaderStore = on.filter((d) => !(d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === "infisical-olive-executor-reader"));
  const extraOpen = (render: string): KeyWant => [`${render} external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/ci-extra`, "store ci-extra가 실행기 ns olive-reader에 열려 있다(conditions namespaces에 olive-reader가 있다)"];
  const readerMissing = (render: string): KeyWant => [render, "대상 reader의 ClusterSecretStore infisical-olive-executor-reader가 정확히 하나가 아니다(0개)"];
  runReal("두 렌더 정상", on, on, []);
  runReal("실제 렌더만 켠 실행기의 전용 store 없음", noReaderStore, on, [readerMissing("root[ci]")]);
  runReal("두 렌더 모두 켠 실행기의 전용 store 없음", noReaderStore, noReaderStore, [readerMissing("root[ci]"), readerMissing("root+켬[ci]")]);
  runReal("실제 렌더만 켠 실행기 ns에 다른 출처의 store", [...on, extra], on, [extraOpen("root[ci]")]);
  runReal("두 렌더 모두 켠 실행기 ns에 다른 출처의 store", [...on, extra], [...on, extra], [extraOpen("root[ci]"), extraOpen("root+켬[ci]")]);
  // 복구 스위치도 렌더마다 그 렌더의 Application 값이다. 다른 렌더의 값을 쓰면 끈 쪽에 store를 요구하거나 켠 쪽의 store를 거절한다.
  runReal("실제 렌더만 복구 스위치 끔", off, on, []);
  runReal("켠 root 렌더만 복구 스위치 끔", on, off, []);
  // 실제 렌더에 올리브가 없으면(꺼진 클러스터) 감독 store를 요구하지 않는다. 다른 출처가 실행기 ns에 연 store는 켜는 순간 열린 채로 남아 걸린다.
  runReal("실제 렌더에 올리브 없음 + 다른 출처의 store", [extra], on, [extraOpen("root[ci]")]);
  // 두 렌더에 서로 다른 문서가 하나씩 샌다. 문구가 같아도 렌더마다 한 건이고, 한쪽이 다른 쪽을 가리지 않는다.
  const CI_OTHER = "ci-other[ci]:platform/ci-other";
  const openTo = (name: string, ns: string, origin = CI_STORES): Doc => ({ origin, obj: { ...EXTRA_STORE, metadata: { name }, spec: { ...EXTRA_STORE.spec, conditions: [{ namespaces: [ns] }] } } });
  // 감독 ns·장부 사본 ns는 켬·끔 없이 본다. 복구 스위치를 끈 렌더, 올리브가 없는 렌더에서도 다른 출처의 것은 렌더마다 한 건이다.
  // 감독 store와 이름이 같은 store: 켠 렌더에서는 개수 검사가 내고, 끈 렌더와 올리브가 없는 렌더에는 그 검사가 없다.
  const supEs = (name: string, explicit = true): Doc => ({ origin: CI_OTHER, ns: "olive-control", obj: { apiVersion: "external-secrets.io/v1", kind: "ExternalSecret", metadata: explicit ? { name, namespace: "olive-control" } : { name }, spec: {} } });
  const supEsHit = (render: string, name: string): KeyWant => [`${render} ci-other[ci]:platform/ci-other ExternalSecret/olive-control/${name}`, "감독 ns olive-control에 다른 출처의 ExternalSecret이 있다"];
  const openHit = (render: string, name: string, at: string): KeyWant => [`${render} external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/${name}`, `store ${name}가 ${at}에 열려 있다(`];
  for (const [state, docs] of [["켠", on], ["복구 스위치를 끈", off], ["올리브가 없는", []]] as [string, Doc[]][]) {
    // 표의 이름과 같은 ExternalSecret, ns를 Application이 채운 ExternalSecret도 다른 출처면 걸린다.
    runReal(`${state} 실제 렌더의 감독 ns에 다른 출처의 ExternalSecret`, [...docs, supEs("olive-signing-key")], on, [supEsHit("root[ci]", "olive-signing-key")]);
    runReal(`${state} 실제 렌더와 켠 root 렌더의 감독 ns에 다른 출처의 ExternalSecret`, [...docs, supEs("ci-real")], [...on, supEs("ci-forced", false)], [supEsHit("root[ci]", "ci-real"), supEsHit("root+켬[ci]", "ci-forced")]);
    runReal(`${state} 실제 렌더의 감독 ns·사본 ns에 다른 이름의 store`, [...docs, openTo("ci-sup", "olive-control"), openTo("ci-copy", "olive-ledger-copy")], on, [openHit("root[ci]", "ci-sup", "감독 ns olive-control"), openHit("root[ci]", "ci-copy", "장부 사본 ns olive-ledger-copy")]);
    if (docs !== on) runReal(`${state} 실제 렌더에 다른 출처의 ${SUPERVISOR_STORE}`, [...docs, openTo(SUPERVISOR_STORE, "olive-control")], on, [openHit("root[ci]", "infisical-olive", "감독 ns olive-control")]);
  }
  runReal("복구 스위치를 끈 강제 렌더의 감독 ns에 다른 출처의 ExternalSecret과 store", on, [...off, supEs("ci-forced"), openTo("ci-sup", "olive-control")], [supEsHit("root+켬[ci]", "ci-forced"), openHit("root+켬[ci]", "ci-sup", "감독 ns olive-control")]);
  runReal("이름만 다른 store", [...on, openTo("ci-real", "olive-reader")], [...on, openTo("ci-forced", "olive-reader")], [
    ["root[ci] external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/ci-real", "store ci-real가 실행기 ns olive-reader에 열려 있다("],
    ["root+켬[ci] external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/ci-forced", "store ci-forced가 실행기 ns olive-reader에 열려 있다("],
  ]);
  runReal("출처만 다른 store", [...on, openTo("ci-same", "olive-reader")], [...on, openTo("ci-same", "olive-reader", CI_OTHER)], [
    ["root[ci] external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/ci-same", "store ci-same가 실행기 ns olive-reader에 열려 있다("],
    ["root+켬[ci] ci-other[ci]:platform/ci-other ClusterSecretStore/ci-same", "store ci-same가 실행기 ns olive-reader에 열려 있다("],
  ]);
  runReal("여는 실행기만 다른 store", [...on, openTo("ci-same", "olive-reader")], [...on, openTo("ci-same", "olive-diagnosis")], [
    ["root[ci] external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/ci-same", "store ci-same가 실행기 ns olive-reader에 열려 있다("],
    ["root+켬[ci] external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/ci-same", "store ci-same가 실행기 ns olive-diagnosis에 열려 있다("],
  ]);
  const readerStore = (origin: string): Doc => ({ origin, obj: structuredClone(residual.obj) });
  runReal("출처만 다른 전용 store 사본", [...on, readerStore(CI_STORES)], [...on, readerStore(CI_OTHER)], [
    ["root[ci]", "ClusterSecretStore infisical-olive-executor-reader가 정확히 하나가 아니다(2개: ", "external-secrets-stores[ci]:platform/external-secrets ClusterSecretStore/infisical-olive-executor-reader"],
    ["root+켬[ci]", "ClusterSecretStore infisical-olive-executor-reader가 정확히 하나가 아니다(2개: ", "ci-other[ci]:platform/ci-other ClusterSecretStore/infisical-olive-executor-reader"],
  ]);
  // key: 읽을 Infisical 키. explicit이 false면 namespace를 생략하고 Application의 destination(Doc.ns)만 둔다.
  const effectEs = (name: string, ns: string, { origin = CI_OTHER, key = "EFFECT_SIGNING_KEY", explicit = true } = {}): Doc => ({
    origin,
    ns,
    obj: {
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: explicit ? { name, namespace: ns } : { name },
      spec: {
        secretStoreRef: { kind: "ClusterSecretStore", name: `infisical-${ns.replace("olive-", "olive-executor-")}` },
        target: { name: "olive-effect-signing-key" },
        data: [{ secretKey: "EFFECT_SIGNING_KEY", remoteRef: { key } }],
      },
    },
  });
  runReal("이름만 다른 효과 키 ExternalSecret", [...on, effectEs("ci-real", "olive-reader")], [...on, effectEs("ci-forced", "olive-reader")], [
    ["root[ci]", "ns olive-reader에 효과 서명 키 ExternalSecret(target olive-effect-signing-key)이 정확히 하나가 아니다(2개: ", "ci-other[ci]:platform/ci-other ExternalSecret/olive-reader/ci-real"],
    ["root+켬[ci]", "ns olive-reader에 효과 서명 키 ExternalSecret(target olive-effect-signing-key)이 정확히 하나가 아니다(2개: ", "ci-other[ci]:platform/ci-other ExternalSecret/olive-reader/ci-forced"],
  ]);
  runReal("출처만 다른 효과 키 ExternalSecret", [...on, effectEs("ci-same", "olive-reader")], [...on, effectEs("ci-same", "olive-reader", { origin: CI_STORES })], [
    ["root[ci]", "이 정확히 하나가 아니다(2개: ", "ci-other[ci]:platform/ci-other ExternalSecret/olive-reader/ci-same"],
    ["root+켬[ci]", "이 정확히 하나가 아니다(2개: ", "external-secrets-stores[ci]:platform/external-secrets ExternalSecret/olive-reader/ci-same"],
  ]);
  // 그 실행기의 효과 키 ExternalSecret을 틀린 키를 읽는 문서로 바꾼다.
  const wrongKey = (ns: string, explicit: boolean) => [...on.filter((d) => !(d.obj.kind === "ExternalSecret" && nsOf(d) === ns)), effectEs("ci-same", ns, { key: "CI_WRONG", explicit })];
  const wrongHit = (render: string, ns: string): KeyWant => [`${render} ci-other[ci]:platform/ci-other ExternalSecret/${ns}/ci-same`, `실행기 ns ${ns}의 효과 서명 키 ExternalSecret의 data(`];
  runReal("효과 키 ExternalSecret을 바꾼 정상", [...on.filter((d) => !(d.obj.kind === "ExternalSecret" && nsOf(d) === "olive-reader")), effectEs("ci-same", "olive-reader", { explicit: false })], on, []);
  runReal("Application이 ns를 채운 다른 실행기의 ExternalSecret", wrongKey("olive-reader", false), wrongKey("olive-diagnosis", false), [wrongHit("root[ci]", "olive-reader"), wrongHit("root+켬[ci]", "olive-diagnosis")]);
  runReal("ns를 한쪽은 명시, 한쪽은 Application이 채운 ExternalSecret", wrongKey("olive-reader", true), wrongKey("olive-reader", false), [wrongHit("root[ci]", "olive-reader"), wrongHit("root+켬[ci]", "olive-reader")]);
  const sessionEs = (render: string, name: string): KeyWant => [`${render} ci-other[ci]:platform/ci-other ExternalSecret/olive-session/${name}`, "세션을 끈 렌더의 실행기 ns olive-session에 ExternalSecret이 있다"];
  runReal("끈 세션 ns의 이름만 다른 ExternalSecret", [...on, effectEs("ci-real", "olive-session")], [...on, effectEs("ci-forced", "olive-session", { explicit: false })], [sessionEs("root[ci]", "ci-real"), sessionEs("root+켬[ci]", "ci-forced")]);
  // 복구 스위치를 끈 두 렌더에 같은 잔여 문서가 다른 순서로 남는다.
  const left = [...olive([residual.obj]), effectEs("ci-left", "olive-reader", { origin: CI_OLIVE, explicit: false })];
  const leftHit = (render: string): KeyWant => [render, "복구 스위치(externalSecrets.enabled)를 끈 렌더에 이 차트의 store·ExternalSecret이 2개 있다", "olive[ci]:platform/olive ExternalSecret/olive-reader/ci-left"];
  runReal("복구 스위치를 끈 렌더의 잔여 문서 순서", [...off, ...left], [...off, ...[...left].reverse()], [leftHit("root[ci]"), leftHit("root+켬[ci]")]);
  return bad;
}

// 대조군과 fixture는 정책이 보는 모양(한 겹 목록을 편 문서, 출처·destination 유지)의 기존 입력에서 문서를 고른다(select·drop·from).
// 원본 모양 그대로면 다른 차트가 DeploymentList로 낸 세션을 O10 대조군이 지우지 못해 정상 전환이 소유 충돌로 깨진다.
// fixture가 새로 넣는 목록은 펴지 않고 정책에 넘긴다(목록 전개의 회귀를 그 사례가 잡는다).
function flatInput(input: OliveInput): OliveInput {
  const out = structuredClone(input);
  for (const k of Object.keys(out.charts)) out.charts[k] = expand(out.charts[k]);
  for (const k of Object.keys(out.deployed)) out.deployed[k] = expand(out.deployed[k]);
  out.host.docs = expand(out.host.docs);
  return out;
}

// 세션이 감독 허용 정책의 유일한 상대인 입력(작업자·현관·장부 사본을 끈 운영 M2)에서 세션 수신을 지우는 fixture가 빈 In을 남기지 않는지.
// 빈 In은 Kubernetes가 거절하는 모양이라 그 fixture가 대조군마다 기대하지 않은 위반으로 실패한다. 운영 M2 렌더 전체에 fixture를 다시
// 돌리는 대신 지금 입력의 root 렌더 출처(Application)가 낸 감독 허용 정책의 상대를 세션 하나로 줄이고 patch만 얹는다. 차트 ci 렌더는 그대로 둬
// 다른 상대가 남는 정책은 이름만 지우는지도 함께 본다.
const SESSION_ONLY_FIXTURES = ["owner-undeclared.yaml", "session-declared-elsewhere.yaml"];
function sessionOnlyClientTests(base: OliveInput, fixtures: Fixture[]): string[] {
  const bad: string[] = [];
  const values = "spec.ingress.0.from.0.namespaceSelector.matchExpressions.0.values";
  const isPolicy = (d: Doc) => d.obj.kind === "NetworkPolicy" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor-from-clients";
  for (const name of SESSION_ONLY_FIXTURES) {
    const fx = fixtures.find((x) => x.file === `${FIXTURE_DIR}/${name}`);
    if (!fx) {
      bad.push(`${FIXTURE_DIR}/${name}가 없다`);
      continue;
    }
    const input = structuredClone(base);
    const fromRoot = (d: Doc) => isPolicy(d) && !d.origin.startsWith("chart:");
    const deployed = Object.values(input.deployed).flat().filter(fromRoot);
    if (deployed.length === 0) {
      bad.push(`${name}: 배포 렌더에 감독 허용 정책이 없다(이 시험의 전제)`);
      continue;
    }
    for (const d of deployed) setPath(d.obj, values, ["olive-session"]);
    // 차트 ci 렌더의 기대: 출처마다 세션을 뺀 상대 목록. 남는 상대가 없는 출처는 정책을 통째로 지우므로 기대에서 뺀다.
    const clientsByOrigin = (ds: Doc[]) => ds.map((d) => [d.origin, getPath(d.obj, values)] as const);
    const chartWant = clientsByOrigin(Object.values(input.charts).flat().filter(isPolicy))
      .map(([o, v]) => [o, Array.isArray(v) ? v.filter((n) => n !== "olive-session") : v] as const)
      .filter(([, v]) => !Array.isArray(v) || v.length > 0);
    const err = applyPatch(input, fx.ops);
    if (err) {
      bad.push(`${name}: 세션만 받는 입력에 patch를 얹지 못했다: ${err}`);
      continue;
    }
    const left = Object.values(input.deployed).flat().filter(fromRoot);
    if (left.length > 0) bad.push(`${name}: 세션만 받던 감독 허용 정책이 남았다(${left.map((d) => `${d.origin} ${show(getPath(d.obj, values))}`).join(", ")}). 유일한 상대면 정책을 통째로 지운다`);
    const chartGot = clientsByOrigin(Object.values(input.charts).flat().filter(isPolicy));
    if (!same(chartGot, chartWant)) {
      bad.push(`${name}: 차트 ci 렌더의 감독 허용 정책이 출처마다 세션만 뺀 상대 목록이 아니다(남는 상대가 없으면 정책이 없다): ${show(chartGot)}, 기대 ${show(chartWant)}`);
    }
  }
  return bad;
}

function buildControls(base: OliveInput, fixtures: Fixture[]): { controls: [string, OliveInput][]; errors: Violation[] } {
  const flat = flatInput(base);
  const controls: [string, OliveInput][] = [["지금", flat]];
  const errors: Violation[] = [];
  for (const [name, f] of Object.entries(FIXTURE_CONTROLS)) {
    const fx = fixtures.find((x) => x.file === f);
    if (!fx || fx.expect !== "pass") {
      errors.push({ rule: "fixture", where: f, message: `대조군 ${name}의 양성 fixture가 없다` });
      continue;
    }
    const input = structuredClone(flat);
    const err = applyPatch(input, fx.ops);
    if (err) errors.push({ rule: "fixture", where: f, message: `대조군 ${name}: ${err}` });
    else controls.push([name, input]);
  }
  return { controls, errors };
}

// 다른 차트(platform/adguard)가 세션을 DeploymentList의 자식으로 이미 낸 입력. O10 대조군의 정리가 목록 안의 세션도 지워야
// 대조군 셋이 모두 통과한다. 그 입력은 O10 양성 fixture의 patch에서 차트 이름을 바꾸고 Deployment를 목록으로 감싸 만든다.
function listedSessionTest(base: OliveInput, fixtures: Fixture[]): string[] {
  const o10 = fixtures.find((x) => x.file === FIXTURE_CONTROLS.O10);
  if (!o10) return ["O10 양성 fixture가 없다"];
  const names = new Map([
    ["platform/go", "platform/adguard"],
    ["chart:go/ci/o10.yaml", "chart:adguard/ci/o10.yaml"],
    ["go[prod]:platform/go", "adguard[prod]:platform/adguard"],
    ["go[vm]:platform/go", "adguard[vm]:platform/adguard"],
    ["go", "adguard"],
  ]);
  const swap = (v: any): any =>
    typeof v === "string" ? (names.get(v) ?? v) : Array.isArray(v) ? v.map(swap) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v;
  const ops: PatchOp[] = swap(o10.ops).map((op: PatchOp) => ((op.add as any)?.kind === "Deployment" ? { ...op, add: { apiVersion: "apps/v1", kind: "DeploymentList", items: [op.add] } } : op));
  const input = structuredClone(base);
  const err = applyPatch(input, ops);
  if (err) return [`세션을 DeploymentList로 낸 입력을 만들지 못했다: ${err}`];
  if (!input.deployed[REAL].some((d) => d.obj.kind === "DeploymentList" && d.origin.startsWith("adguard["))) return ["세션을 DeploymentList로 낸 입력에 목록이 없다"];
  const { controls, errors } = buildControls(input, fixtures);
  const bad = errors.map(fmt);
  if (JSON.stringify(controls.map(([n]) => n)) !== JSON.stringify(EXPECTED_CONTROLS)) bad.push(`대조군이 ${controls.map(([n]) => n).join("·")}다`);
  for (const [name, c] of controls) {
    const hits = allChecks(c);
    if (hits.length > 0) bad.push(`대조군 ${name}가 걸렸다: ${hits.map(fmt).join("; ")}`);
  }
  return bad;
}

// olive-test-values의 음성·양성 사례. 값 파일 검사는 합성 값으로 직접 부르고, 렌더 검사는 지금 입력의 문서를 고친 사본에 allChecks를 건다
// (다른 규칙이 함께 걸리면 그것도 기대에 적는다). root 렌더(cluster-check.yaml)와 차트 렌더(fail·schema)의 멈춤은 helm으로 직접 본다.
// 마지막으로 vm에서 켠 시험 값이 감독 env까지 닿는지, 그 값을 끈 root 렌더와의 차이가 olive Application과 감독 둘뿐이고
// 운영 렌더는 문서 하나까지 같은지 본다. 렌더 사례의 vm은 시험 값 둘과 대역 이름(vm)을 켠 상태에서 시작한다. 값 파일의 vm은 실제 현관과 함께
// 켤 수 없는 대역을 꺼 두었으므로(O08 F4d), 렌더 사례는 켠 root 위에 vm 대역을 다시 켜고 실제 현관은 값 파일과 상관없이 끈 렌더로 만든다(둘을 함께 켜면 root 렌더가 멈춘다).
function testValueTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const clusters = clusterNames();
  const targets = targetList(base.targets);
  const compare = (name: string, got: Violation[], want: [string, string][]) => {
    const ok = got.length === want.length && want.every(([r, m], i) => got[i].rule === r && got[i].message.includes(m));
    if (!ok) bad.push(`${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  };
  const T = OLIVE_TEST_RULE;
  // 값 파일. 실제 값 파일의 어긋남은 olive targets 단계의 실제 검사가 한 번만 낸다.
  const chartOff = { supervisor: { test: { jobs: false, frontDoor: false } } };
  const offTest = { jobs: false, frontDoor: false };
  const files = (test: Record<string, unknown>, root: unknown = {}, chart: unknown = chartOff, tc: string[] = OLIVE_TEST_CLUSTERS) =>
    checkTestValueFiles(clusters, tc, chart, root, Object.fromEntries(clusters.map((c) => [c, { cluster: { olive: { test: c in test ? test[c] : offTest } } }])));
  const fileCases: [string, Violation[], [string, string][]][] = [
    ["지금 모양의 값", files({}), []],
    ["운영 jobs true", files({ prod: { jobs: true, frontDoor: false } }), [[T, "jobs(지금 true)를 prod에서 켤 수 없다"]]],
    ["운영 jobs 문자열 on", files({ prod: { jobs: "on" } }), [[T, "prod에서 켤 수 없다"]]],
    ["운영 jobs 문자열 ON", files({ prod: { jobs: "ON" } }), [[T, "prod에서 켤 수 없다"]]],
    ["운영 jobs 문자열 off(root는 켬으로 읽는다)", files({ prod: { jobs: "off" } }), [[T, "prod에서 켤 수 없다"]]],
    ["운영 jobs 1", files({ prod: { jobs: 1 } }), [[T, "prod에서 켤 수 없다"]]],
    ["운영 frontDoor 문자열 true", files({ prod: { frontDoor: "true" } }), [[T, "frontDoor(지금 \"true\")를 prod에서 켤 수 없다"]]],
    ["운영 키 대소문자 변형", files({ prod: { Jobs: true, frontdoor: true } }), [[T, "없는 키 [\"Jobs\",\"frontdoor\"]"]]],
    ["운영 test가 맵이 아님", files({ prod: "on" }), [[T, "jobs·frontDoor를 가진 맵이다"]]],
    ["공용 values.yaml이 켬", files({ prod: undefined, vm: undefined }, { cluster: { olive: { test: { jobs: true } } } }), [[T, "prod에서 켤 수 없다"]]],
    ["공용 켬을 운영 값 파일이 false로 덮음", files({ vm: undefined }, { cluster: { olive: { test: { jobs: true } } } }), []],
    ["vm jobs true", files({ vm: { jobs: true, frontDoor: false } }), []],
    ["vm 둘 다", files({ vm: { jobs: true, frontDoor: true } }), []],
    ["vm 대역만", files({ vm: { jobs: false, frontDoor: true } }), [[T, "frontDoor는 jobs와 함께만"]]],
    ["vm jobs 문자열 on", files({ vm: { jobs: "on" } }), [[T, "따옴표 없는 true 또는 false"]]],
    ["차트 기본값 jobs true", files({}, {}, { supervisor: { test: { jobs: true, frontDoor: false } } }), [[T, "supervisor.test.jobs 기본값은 false"]]],
    ["차트 기본값 없음", files({}, {}, { supervisor: {} }), [[T, "supervisor.test.jobs 기본값"], [T, "supervisor.test.frontDoor 기본값"]]],
    ["시험 클러스터 목록에 운영", files({}, {}, chartOff, ["vm", "prod"]), [[T, "운영(prod)이 시험 클러스터 목록에 있다"]]],
  ];
  for (const [name, got, want] of fileCases) compare(`값 파일: ${name}`, got, want);

  // 렌더. 켠 root(vm 대역을 다시 켬)의 문서를 고친 사본에 allChecks를 건다.
  // 운영의 실제 현관도 끈다. 켜져 있으면 운영 감독의 이름·대역을 고치는 사례가 olive-front-door에도 걸려 기대값이 값 파일에 따라 달라진다.
  // vm의 진단은 시험 작업과 함께 켤 수 없어 끈다. 진단을 켠 값 파일은 읽기 실행기의 revision을 진단에 맞춰 두므로, 끈 렌더의 두 역할 revision도
  // 여기서 하나로 맞춘다(다르면 모든 사례가 olive-role-profile에도 걸린다).
  const roleProfiles = { diagnosis: { revision: "ci-profile" }, isolated_reader: { revision: "ci-profile" } };
  const dbl = renderAll({ ...authorOffOptions(base), clusterOverlay: { prod: { cluster: { olive: oliveOff("frontDoor") } }, vm: { cluster: { olive: { ...oliveOff("frontDoor", "diagnosis"), roleProfiles, test: { jobs: true, frontDoor: true } } } } } });
  if (dbl.violations.length > 0) return [...bad, `vm 대역을 켠 렌더가 실패했다: ${dbl.violations.map(fmt).join("; ")}`];
  const flat = flatInput({ ...base, deployed: { ...base.deployed, [FORCED]: dbl.docs }, keySwitch: renderedKeySwitch(dbl.docs) });
  const isSup = (d: Doc) => d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor";
  const supOf = (i: OliveInput, cluster: string | undefined) =>
    (cluster === undefined ? Object.values(i.charts).flat() : (i.deployed[FORCED] ?? [])).find((d) => isSup(d) && sourceOf(d.origin).cluster === cluster);
  const appOf = (i: OliveInput, cluster: string) => argoApps(i.deployed[FORCED] ?? []).find((a) => sourceOf(a.origin).cluster === cluster && effectiveSources(a.obj.spec).some((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
  const addEnv = (d: Doc | undefined, env: Record<string, unknown>) => {
    const c = podSpec(d?.obj ?? {})?.containers?.[0];
    if (!c) throw new Error("문서를 찾지 못했다");
    (c.env ??= []).push(env);
  };
  const setTest = (a: Doc | undefined, test: Record<string, unknown>) => {
    const s = a ? effectiveSources(a.obj.spec).find((x: any) => sameRepo(x?.repoURL) && x?.path === OLIVE_CHART) : undefined;
    if (!s) throw new Error("olive Application을 찾지 못했다");
    s.helm ??= {};
    s.helm.valuesObject ??= {};
    s.helm.valuesObject.supervisor = { ...(s.helm.valuesObject.supervisor ?? {}), test };
  };
  const supCtrOf = (d: Doc | undefined) => {
    const c = podSpec(d?.obj ?? {})?.containers?.[0];
    if (!c) throw new Error("문서를 찾지 못했다");
    return c;
  };
  const setEnv = (d: Doc | undefined, name: string, value: string) => {
    const list = envOf(supCtrOf(d), name);
    if (list.length !== 1) throw new Error(`env ${name}가 ${list.length}개다`);
    list[0].value = value;
  };
  const dropEnv = (d: Doc | undefined, ...names: string[]) => {
    const c = supCtrOf(d);
    c.env = (c.env ?? []).filter((e: any) => !names.includes(e?.name));
  };
  // 값(olive Application의 supervisor.registry.environment)과 env를 함께 바꾼다. 감독 표(olive-supervisor-env)는 맞고 대역 이름만 다르다.
  const setEnvironment = (i: OliveInput, value: string, cluster = "vm") => {
    const a = appOf(i, cluster);
    const s = a ? effectiveSources(a.obj.spec).find((x: any) => sameRepo(x?.repoURL) && x?.path === OLIVE_CHART) : undefined;
    if (!s) throw new Error(`${cluster} olive Application을 찾지 못했다`);
    // 운영 root는 registryEnvironment가 비면 supervisor 값을 넘기지 않는다(platform/root/templates/olive.yaml). 그 자리를 만들어 값과 env를 함께 맞춘다.
    s.helm ??= {};
    s.helm.valuesObject ??= {};
    const sup = (s.helm.valuesObject.supervisor ??= {});
    sup.registry = { ...(sup.registry ?? {}), environment: value };
    setEnv(supOf(i, cluster), "OLIVE_ENVIRONMENT", value);
  };
  const D = "시험 현관 대역을 켠 렌더의 env OLIVE_ENVIRONMENT";
  const otherProdWorkload = (i: OliveInput) => (i.deployed[REAL] ?? []).find((d) => d.obj.kind === "Deployment" && sourceOf(d.origin).cluster === "prod" && sourceOf(d.origin).path !== OLIVE_CHART && (podSpec(d.obj)?.containers ?? []).length > 0);
  const renderCases: [string, (i: OliveInput) => void, [string, string][]][] = [
    ["지금 렌더", () => {}, []],
    ["운영 감독에 OLIVE_TEST_JOBS=on", (i) => addEnv(supOf(i, "prod"), { name: "OLIVE_TEST_JOBS", value: "on" }), [[T, "시험 env OLIVE_TEST_JOBS=\"on\"가 prod 렌더에 있다"]]],
    ["운영 감독에 대역 값 ON", (i) => addEnv(supOf(i, "prod"), { name: "OLIVE_TEST_FRONTDOOR", value: "ON" }), [[T, "OLIVE_TEST_FRONTDOOR=\"ON\"가 prod 렌더에 있다"]]],
    ["운영 감독에 이름 변형 olive_test_jobs", (i) => addEnv(supOf(i, "prod"), { name: "olive_test_jobs", value: "on" }), [["olive-supervisor-env", "표 밖 [\"olive_test_jobs\"]"], [T, "olive_test_jobs=\"on\"가 prod 렌더에 있다"]]],
    ["운영 감독에 valueFrom", (i) => addEnv(supOf(i, "prod"), { name: "OLIVE_TEST_JOBS", valueFrom: { configMapKeyRef: { name: "x", key: "y" } } }), [[T, "OLIVE_TEST_JOBS={\"configMapKeyRef\""]]],
    ["운영의 다른 워크로드", (i) => addEnv(otherProdWorkload(i), { name: "OLIVE_TEST_FRONTDOOR", value: "on" }), [[T, "가 prod 렌더에 있다"]]],
    ["운영 olive Application이 시험 값을 넘김", (i) => setTest(appOf(i, "prod"), { jobs: true }), [[T, "olive Application이 prod에 시험 값 supervisor.test.jobs=true"]]],
    ["vm 값 끔인데 env 켬", (i) => setTest(appOf(i, "vm"), { jobs: false, frontDoor: false }), [[T, "OLIVE_TEST_JOBS(\"on\")가 이 렌더의 값"], [T, "OLIVE_TEST_FRONTDOOR(\"on\")가 이 렌더의 값"]]],
    ["vm 대역 env만(jobs env 없음)", (i) => dropEnv(supOf(i, "vm"), "OLIVE_TEST_JOBS"), [[T, "OLIVE_TEST_JOBS(없음)가 이 렌더의 값 supervisor.test.jobs(true)"], [T, "91로 끝난다"]]],
    ["vm 값 켬인데 env 없음", (i) => dropEnv(supOf(i, "vm"), "OLIVE_TEST_JOBS", "OLIVE_TEST_FRONTDOOR"), [[T, "OLIVE_TEST_JOBS(없음)가 이 렌더의 값 supervisor.test.jobs(true)"], [T, "OLIVE_TEST_FRONTDOOR(없음)가 이 렌더의 값 supervisor.test.frontDoor(true)"]]],
    ["vm 값 켬인데 env 값 true", (i) => setEnv(supOf(i, "vm"), "OLIVE_TEST_JOBS", "true"), [[T, "OLIVE_TEST_JOBS(\"true\")가 이 렌더의 값"], [T, "91로 끝난다"]]],
    ["vm 대역 env 둘", (i) => addEnv(supOf(i, "vm"), { name: "OLIVE_TEST_FRONTDOOR", value: "off" }), [[T, "env OLIVE_TEST_FRONTDOOR가 2번 있다"]]],
    ["차트 ci 렌더 감독에 OLIVE_TEST_JOBS=On", (i) => addEnv(supOf(i, undefined), { name: "OLIVE_TEST_JOBS", value: "On" }), [[T, "OLIVE_TEST_JOBS(\"On\")가 이 렌더의 값"]]],
    // 대역 이름(D-125). 운영 이름과 그 변형, vm의 대소문자·공백·접미 변형, 차트 시험 이름을 값과 env에 함께 넣어 이 규칙 하나만 걸리게 한다.
    ...["prod", "Prod", "PROD", "prod-vm", "VM", "Vm", " vm", "vm ", "vm-1", "vm.", "ci"].map(
      (name): [string, (i: OliveInput) => void, [string, string][]] => [`vm 대역 켬인데 이름 ${JSON.stringify(name)}`, (i) => setEnvironment(i, name), [[T, `${D}([${JSON.stringify(name)}])`]]],
    ),
    ["vm 대역 켬인데 OLIVE_ENVIRONMENT env 없음", (i) => dropEnv(supOf(i, "vm"), "OLIVE_ENVIRONMENT"), [["olive-supervisor-env", '빠짐 ["OLIVE_ENVIRONMENT"]'], [T, `${D}([])`]]],
    ["vm 대역 켬인데 OLIVE_ENVIRONMENT env 두 번", (i) => addEnv(supOf(i, "vm"), { name: "OLIVE_ENVIRONMENT", value: "vm" }), [["olive-supervisor-env", "env OLIVE_ENVIRONMENT가 2번 있다"], [T, `${D}(["vm","vm"])`]]],
    ["vm 대역 켬인데 OLIVE_ENVIRONMENT valueFrom", (i) => {
      dropEnv(supOf(i, "vm"), "OLIVE_ENVIRONMENT");
      addEnv(supOf(i, "vm"), { name: "OLIVE_ENVIRONMENT", valueFrom: { configMapKeyRef: { name: "x", key: "y" } } });
    }, [["olive-supervisor-env", "OLIVE_ENVIRONMENT"], [T, D]]],
    // 값은 끔이어도 env가 대역을 켜면 이름을 본다.
    ["vm 값 끔, env 대역 켬, 이름 prod", (i) => {
      setTest(appOf(i, "vm"), { jobs: false, frontDoor: false });
      setEnvironment(i, "prod");
    }, [[T, "OLIVE_TEST_JOBS(\"on\")가 이 렌더의 값"], [T, "OLIVE_TEST_FRONTDOOR(\"on\")가 이 렌더의 값"], [T, `${D}(["prod"])`]]],
    // 대역을 끄고 시험 작업만 켠 렌더는 이름을 보지 않는다(감독도 대역을 켤 때만 이름을 본다).
    ["vm jobs만 켬이면 이름 prod도 지나감", (i) => {
      setTest(appOf(i, "vm"), { jobs: true, frontDoor: false });
      dropEnv(supOf(i, "vm"), "OLIVE_TEST_FRONTDOOR");
      setEnvironment(i, "prod");
    }, []],
    // 차트 ci 렌더(이름 ci)에서 대역 env를 켜면 값과 다르다는 것과 함께 이름도 걸린다.
    // 운영 감독의 이름이 대역 이름(vm)이면 대역을 켜지 않았어도 거절한다. 글자까지 같은 이름만 대역을 받으므로 다른 이름은 이 규칙이 보지 않는다.
    ["운영 감독 이름 vm", (i) => setEnvironment(i, "vm", "prod"), [[T, 'prod 감독의 env OLIVE_ENVIRONMENT가 시험 클러스터 이름 "vm"다']]],
    ...["prod", "prod-vm", "VM"].map(
      (name): [string, (i: OliveInput) => void, [string, string][]] => [`운영 감독 이름 ${JSON.stringify(name)}는 지나감`, (i) => setEnvironment(i, name, "prod"), []],
    ),
    ["차트 ci 렌더 감독에 대역 env 둘(이름 ci)", (i) => {
      addEnv(supOf(i, undefined), { name: "OLIVE_TEST_JOBS", value: "on" });
      addEnv(supOf(i, undefined), { name: "OLIVE_TEST_FRONTDOOR", value: "on" });
    }, [[T, "OLIVE_TEST_JOBS(\"on\")가 이 렌더의 값"], [T, "OLIVE_TEST_FRONTDOOR(\"on\")가 이 렌더의 값"], [T, `${D}(["ci"])`]]],
  ];
  for (const [name, mutate, want] of renderCases) {
    const input = structuredClone(flat);
    try {
      mutate(input);
    } catch (e) {
      bad.push(`렌더: ${name}: 입력을 만들지 못했다(${(e as Error).message})`);
      continue;
    }
    compare(`렌더: ${name}`, allChecks(input).filter((v) => !isClusterValuePair(v)), want);
  }

  // root 렌더와 차트 렌더의 멈춤. 값 파일 위에 덧씌운 파일로 helm을 직접 부른다.
  const dir = tempDir("olive-test-values");
  const helmCases: [string, string, string, string[], string][] = [
    ["운영 jobs true", "root-prod", "platform/root", ["platform/root/values-prod.yaml"], "cluster:\n  olive:\n    test:\n      jobs: true\n"],
    // Helm(YAML 1.1)은 따옴표 없는 on을 true로 읽는다.
    ["운영 jobs on(따옴표 없음)", "root-prod", "platform/root", ["platform/root/values-prod.yaml"], "cluster:\n  olive:\n    test:\n      jobs: on\n"],
    ["운영 jobs 문자열 ON", "root-prod", "platform/root", ["platform/root/values-prod.yaml"], 'cluster:\n  olive:\n    test:\n      jobs: "ON"\n'],
    ["vm jobs 문자열 on", "root-vm", "platform/root", ["platform/root/values-vm.yaml"], 'cluster:\n  olive:\n    test:\n      jobs: "on"\n'],
    ["vm 대역만", "root-vm", "platform/root", ["platform/root/values-vm.yaml"], "cluster:\n  olive:\n    test:\n      jobs: false\n      frontDoor: true\n"],
    ["vm 키 변형", "root-vm", "platform/root", ["platform/root/values-vm.yaml"], "cluster:\n  olive:\n    test:\n      FrontDoor: true\n"],
    ["차트 대역만", "olive", OLIVE_CHART, [`${OLIVE_CHART}/ci/enabled.yaml`], "supervisor:\n  test:\n    frontDoor: true\n"],
    ["차트 jobs 문자열 on", "olive", OLIVE_CHART, [`${OLIVE_CHART}/ci/enabled.yaml`], 'supervisor:\n  test:\n    jobs: "on"\n'],
  ];
  const helmWant: Record<string, string> = {
    "운영 jobs true": "시험 클러스터 vm에서만 켠다",
    "운영 jobs on(따옴표 없음)": "시험 클러스터 vm에서만 켠다",
    "운영 jobs 문자열 ON": "cluster.olive.test.jobs는 true 또는 false다",
    "vm jobs 문자열 on": "cluster.olive.test.jobs는 true 또는 false다",
    "vm 대역만": "frontDoor는 jobs와 함께만 켠다",
    "vm 키 변형": "cluster.olive.test.FrontDoor는 없는 키다",
    "차트 대역만": "supervisor.test.frontDoor needs supervisor.test.jobs",
    "차트 jobs 문자열 on": "jobs",
  };
  for (const [i, [name, release, chart, valueFiles, text]] of helmCases.entries()) {
    const vfile = join(dir, `case-${i}.yaml`);
    writeFileSync(vfile, text);
    const r = helmTemplate(release, chart, chart === OLIVE_CHART ? "app-olive" : "argocd", [...valueFiles, vfile]);
    if (r.ok || !r.out.includes(helmWant[name])) bad.push(`helm: ${name}: 렌더가 ${helmWant[name]}로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }

  // 배선 양성 사례. 켠 root에서 vm의 시험 작업만 켠 렌더는 감독 env가 "on"이고(대역은 끔) 이름이 vm이다. 시험 값을 모두 끈 렌더와의
  // 차이는 olive Application과 감독 Deployment 둘뿐이고(시험 값이 그 둘에만 닿는다), 운영 렌더는 둘 다 지금 켠 root와 문서 하나까지 같다.
  // 진단은 시험 작업과 함께 켤 수 없어 두 렌더에서 모두 끈다. 값 파일이 어느 쪽을 켜 두었든 같은 두 렌더를 본다.
  const opts = authorOffOptions(base);
  const vmTest = (jobs: boolean) => renderAll({ ...opts, clusterOverlay: { vm: { cluster: { olive: { ...oliveOff("diagnosis"), test: { jobs, frontDoor: false } } } } } });
  const [jobsOn, r] = [vmTest(true), vmTest(false)];
  if (jobsOn.violations.length > 0) return [...bad, `vm 시험 작업을 켠 렌더가 실패했다: ${jobsOn.violations.map(fmt).join("; ")}`];
  const forced = jobsOn.docs;
  const supNow = forced.find((d) => isSup(d) && sourceOf(d.origin).cluster === "vm");
  const envNow = (podSpec(supNow?.obj ?? {})?.containers?.[0]?.env ?? []).filter((e: any) => [...TEST_ENV_NAMES, "OLIVE_ENVIRONMENT"].includes(e?.name));
  const envWant = [{ name: "OLIVE_ENVIRONMENT", value: OLIVE_TEST_FRONTDOOR_ENVIRONMENT }, { name: "OLIVE_TEST_JOBS", value: "on" }];
  const byName = (l: any[]) => [...l].sort((a, b) => String(a?.name).localeCompare(String(b?.name)));
  if (!same(byName(envNow), byName(envWant))) bad.push(`vm 시험 작업을 켠 렌더의 감독 env가 시험 작업 "on"(대역 끔)과 이름 ${OLIVE_TEST_FRONTDOOR_ENVIRONMENT}가 아니다: ${show(envNow)}`);
  if (r.violations.length > 0) {
    bad.push(`vm 시험 값을 끈 렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`);
    return bad;
  }
  const key = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  const ofCluster = (docs: Doc[], c: string) => docs.filter((d) => sourceOf(d.origin).cluster === c).map(key);
  const prodNow = JSON.stringify(ofCluster(base.deployed[FORCED] ?? [], "prod"));
  for (const [name, docs] of [["켠", forced], ["끈", r.docs]] as const) {
    if (JSON.stringify(ofCluster(docs, "prod")) !== prodNow) bad.push(`vm 시험 값을 ${name} 렌더: 운영 렌더가 지금 켠 root와 다르다(vm 값이 운영에 번졌다)`);
  }
  const vmGot = ofCluster(r.docs, "vm");
  const vmWant = new Set(ofCluster(forced, "vm"));
  const changed = r.docs.filter((d) => sourceOf(d.origin).cluster === "vm" && !vmWant.has(key(d))).map((d) => `${d.obj.kind}/${d.obj.metadata?.name}`).sort();
  if (vmGot.length !== vmWant.size || !same(changed, ["Application/olive", "Deployment/supervisor"])) bad.push(`vm 시험 값을 끈 렌더: 바뀐 문서가 olive Application과 감독 Deployment 둘이 아니다: ${show(changed)}`);
  const sup = r.docs.find((d) => isSup(d) && sourceOf(d.origin).cluster === "vm");
  const env = (podSpec(sup?.obj ?? {})?.containers?.[0]?.env ?? []).filter((e: any) => TEST_ENV_LIKE.test(String(e?.name ?? "")));
  if (env.length > 0) bad.push(`vm 시험 값을 끈 렌더: 감독에 시험 env가 남았다: ${show(env)}`);
  const hits = [...checkTestEnv(targets, {}, { [FORCED]: r.docs }, renderedKeySwitch(r.docs)), ...checkSupervisorEnv(targets, {}, { [FORCED]: r.docs }, renderedKeySwitch(r.docs))];
  if (hits.length > 0) bad.push(`vm 시험 값을 끈 렌더가 검사에 걸렸다: ${hits.map(fmt).join("; ")}`);

  // 운영 값 파일의 registryEnvironment가 vm이면 켠 root의 운영 감독 env까지 닿아 실제 검사가 거절한다(값 파일 → root → 차트 렌더의 길).
  const vmName = renderAll({ ...opts, clusterOverlay: { prod: { cluster: { olive: { registryEnvironment: OLIVE_TEST_FRONTDOOR_ENVIRONMENT } } } } });
  if (vmName.violations.length > 0) {
    bad.push(`운영 registryEnvironment를 vm으로 둔 렌더가 실패했다: ${vmName.violations.map(fmt).join("; ")}`);
    return bad;
  }
  const nameHits = checkTestEnv(targets, {}, { [FORCED]: vmName.docs }, renderedKeySwitch(vmName.docs));
  if (nameHits.length !== 1 || !nameHits[0].message.includes(`prod 감독의 env OLIVE_ENVIRONMENT가 시험 클러스터 이름 "${OLIVE_TEST_FRONTDOOR_ENVIRONMENT}"다`)) {
    bad.push(`운영 registryEnvironment를 vm으로 둔 렌더: 기대 위반 하나(운영 감독 이름), 실제 ${JSON.stringify(nameHits.map(fmt))}`);
  }
  return bad;
}

// 지금 root·켠 root에서 운영의 실제 현관만 끈 입력. 운영 문서를 고치는 사례의 바탕이다. 렌더가 실패하면 그 문구를 준다.
// 끔을 덧씌우는 이유: 값 파일이 운영을 켠 뒤에는 감독 이름 하나를 고쳐도 현관 짝 위반이 함께 나 기대값이 값 파일에 따라 달라진다.
const prodFrontDoorOff = (base: OliveInput) => withOlive(base, "prod", oliveOff("frontDoor"), "운영 현관을 끈");
// 클러스터 c의 cluster.olive에 olive를 덧씌워 지금 root와 켠 root를 다시 렌더한 입력. what은 실패 문구에 쓰는 렌더의 이름이다.
function withOlive(base: OliveInput, c: string, olive: Record<string, unknown>, what: string): OliveInput | string {
  const clusterOverlay = { [c]: { cluster: { olive } } };
  const real = renderAll({ ...authorOffReal(), clusterOverlay });
  const forced = renderAll({ ...authorOffOptions(base), clusterOverlay });
  const violations = [...real.violations, ...forced.violations];
  if (violations.length > 0) return `${what} 렌더가 실패했다: ${violations.map(fmt).join("; ")}`;
  return { ...base, deployed: { ...base.deployed, [REAL]: real.docs, [FORCED]: forced.docs }, keySwitch: renderedKeySwitch(forced.docs) };
}

// olive-front-door의 음성 사례와 현관 짝(olive-pki-policy·olive-supervisor-env)이 잡는지. 지금 입력을 고친 사본에 allChecks를 걸고, 사례마다
// 정한 규칙의 위반만 기대와 견준다(차례는 보지 않는다). 기대에 없는 같은 규칙 위반이 나도 실패다(원인 하나에 진단 하나).
// 대부분 차트 ci 렌더 ci/front-door.yaml(현관 켬)의 문서를 고친다. 켜지 않은 클러스터의 거절은 운영 현관만 끈 렌더(prodFrontDoorOff)의 운영 문서를 고친다.
function frontDoorTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const FD = FRONT_DOOR_RULE, P = PKI_POLICY_RULE, E = "olive-supervisor-env", K = "olive-executor-key";
  const compare = (name: string, got: Violation[], want: [string, string][], rules: string[] | undefined) => {
    const pool = got.filter((v) => !rules || rules.includes(v.rule));
    const rest = [...pool];
    const missing = want.filter(([r, m]) => {
      const i = rest.findIndex((v) => v.rule === r && v.message.includes(m));
      if (i < 0) return true;
      rest.splice(i, 1);
      return false;
    });
    if (missing.length > 0 || rest.length > 0) bad.push(`${name}: 빠진 기대 ${JSON.stringify(missing)}, 기대 밖 ${JSON.stringify(rest.map(fmt))}`);
  };
  // 값 파일(차트 기본값).
  compare("값 파일: 지금 차트 기본값", checkFrontDoorDefault(), [], undefined);
  compare("값 파일: 차트 기본값 live true", checkFrontDoorDefault({ frontDoor: { live: true } }), [[FD, "frontDoor.live 기본값은 false다(지금 true)"]], undefined);
  compare("값 파일: 차트 기본값 없음", checkFrontDoorDefault({}), [[FD, "frontDoor.live 기본값은 false다(지금 없음)"]], undefined);
  compare("값 파일: 차트 기본값이 켠 스위치", checkFrontDoorDefault({ frontDoor: { live: false, history: true, historyReplies: true, alertThreads: "post", inputVersion: 2, forget: true, reread: true, baseLookup: true, publication: true, approval: true, pullLookup: true, review: true, knowledgeLookup: true, remember: true, learn: true, learnPull: true, closePull: true } }), [[FD, "frontDoor.history 기본값은 끔이다(지금 true)"], [FD, "frontDoor.historyReplies 기본값은 끔이다(지금 true)"], [FD, 'frontDoor.alertThreads 기본값은 끔이다(지금 "post")'], [FD, "frontDoor.inputVersion 기본값은 끔이다(지금 2)"], [FD, "frontDoor.forget 기본값은 끔이다(지금 true)"], [FD, "frontDoor.reread 기본값은 끔이다(지금 true)"], [FD, "frontDoor.baseLookup 기본값은 끔이다(지금 true)"], [FD, "frontDoor.publication 기본값은 끔이다(지금 true)"], [FD, "frontDoor.approval 기본값은 끔이다(지금 true)"], [FD, "frontDoor.pullLookup 기본값은 끔이다(지금 true)"], [FD, "frontDoor.review 기본값은 끔이다(지금 true)"], [FD, "frontDoor.knowledgeLookup 기본값은 끔이다(지금 true)"], [FD, "frontDoor.remember 기본값은 끔이다(지금 true)"], [FD, "frontDoor.learn 기본값은 끔이다(지금 true)"], [FD, "frontDoor.learnPull 기본값은 끔이다(지금 true)"], [FD, "frontDoor.closePull 기본값은 끔이다(지금 true)"]], undefined);

  // root의 거절. 지금 차트의 어긋남은 olive targets 단계의 실제 검사가 낸다. 여기서는 표나 차트 사본을 바꿔 갈라짐이 걸리는지 본다.
  const notRejected = (n: string): [string, string] => [FD, `에 없는 클러스터 ${n}의 실제 현관을 ${FRONT_DOOR_REJECT}로 거절하지 않는다`];
  compare("root 거절: root가 허용하는 운영이 표에 없음", checkFrontDoorRoot({ vm: "vm" }), [notRejected("prod")], undefined);
  compare("root 거절: 표에 값 파일이 없는 클러스터", checkFrontDoorRoot({ ...frontDoorEnvironments(), "ci-extra": "ci-extra" }), [[FD, "값 파일이 없는 클러스터 ci-extra의 줄이 있다"]], undefined);
  // 표는 그대로 두고 조건만 한 이름만큼 넓힌 차트 사본.
  const widened = join(tempDir("olive-front-door-widened"), "root");
  cpSync(join(ROOT, "platform/root"), widened, { recursive: true });
  const gate = join(widened, ROOT_CHECK_TEMPLATES[0]);
  const gateText = readFileSync(gate, "utf8");
  const condition = "{{- if not (hasKey $frontDoorClusters $name) }}";
  if (gateText.split(condition).length !== 2) bad.push(`root 거절: 조건만 넓힘: 차트에서 조건(${condition})을 하나 찾지 못했다`);
  else {
    writeFileSync(gate, gateText.replace(condition, () => '{{- if not (or (hasKey $frontDoorClusters $name) (eq $name "stage")) }}'));
    compare("root 거절: 조건만 넓힘", checkFrontDoorRoot(undefined, widened), [notRejected("stage")], undefined);
  }
  // 켜려는 클러스터의 행이 이름이 아닌 표. 맞는 행이 렌더되는 것은 olive targets 단계의 checkFrontDoorRoot가 본다.
  const badRow = join(tempDir("olive-front-door-row"), "root");
  cpSync(join(ROOT, "platform/root"), badRow, { recursive: true });
  for (const row of ["", '""', "[prod]", "1"]) {
    writeFileSync(join(badRow, relative("platform/root", FRONT_DOOR_TABLE)), `environments:\n  prod: ${row}\n  vm: vm\n`);
    const r = renderFrontDoorRoot("prod", badRow);
    if (r.ok || !r.out.includes(FRONT_DOOR_ROW_REJECT)) bad.push(`root 거절: 표의 운영 행이 ${row || "빈 값"}: ${FRONT_DOOR_ROW_REJECT}로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }

  const off = prodFrontDoorOff(base);
  if (typeof off === "string") return [...bad, off];
  const flat = flatInput(off);
  const chartDoc = (i: OliveInput, kind: string, ns: string | null, name: string, origin = CI_FRONT_DOOR) =>
    (i.charts[OLIVE_CHART] ?? []).find((d) => d.origin === origin && d.obj.kind === kind && (ns === null || nsOf(d) === ns) && d.obj.metadata?.name === name);
  const must = (d: Doc | undefined) => {
    if (!d) throw new Error("문서를 찾지 못했다");
    return d;
  };
  const supCtr = (d: Doc | undefined) => {
    const c = (podSpec(must(d).obj)?.containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER);
    if (!c) throw new Error("감독 컨테이너를 찾지 못했다");
    return c;
  };
  const prodSup = (i: OliveInput) => (i.deployed[FORCED] ?? []).find((d) => d.obj.kind === "Deployment" && sourceOf(d.origin).cluster === "prod" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor");
  const prodBot = (i: OliveInput) => (i.deployed[REAL] ?? []).find((d) => d.obj.kind === "Deployment" && d.origin === "app:homelab-bot[prod]");
  const prodReal = (i: OliveInput, kind: string, name: string) => must((i.deployed[REAL] ?? []).find((d) => sourceOf(d.origin).cluster === "prod" && d.obj.kind === kind && d.obj.metadata?.name === name));
  const dropChart = (i: OliveInput, kind: string, name: string) => {
    i.charts[OLIVE_CHART] = (i.charts[OLIVE_CHART] ?? []).filter((d) => !(d.origin === CI_FRONT_DOOR && d.obj.kind === kind && d.obj.metadata?.name === name));
  };
  const fdSup = (i: OliveInput) => chartDoc(i, "Deployment", "olive-control", "supervisor");
  const githubEnv = ["FRONT_BASE_LOOKUP", "FRONT_PUBLICATION", "FRONT_APPROVAL", "FRONT_PULL_LOOKUP", "FRONT_REVIEW"].map((name) => ({ name, value: "off" }));
  const cases: [string, (i: OliveInput) => void, [string, string][], string[] | undefined][] = [
    ["지금 렌더", () => {}, [], undefined],
    // 켜지 않은 클러스터(운영)의 거절.
    ["운영 감독에 OLIVE_LIVE_FRONTDOOR=on", (i) => supCtr(prodSup(i)).env.push({ name: "OLIVE_LIVE_FRONTDOOR", value: "on" }), [[E, '표 밖 ["OLIVE_LIVE_FRONTDOOR"]'], [FD, '현관 env ["OLIVE_LIVE_FRONTDOOR"]']], undefined],
    ["운영 봇에 이름 변형 olive_link", (i) => (must(prodBot(i)).obj.spec.template.spec.containers[0].env ??= []).push({ name: "olive_link", value: "on" }), [[FD, '현관 env ["olive_link"](이름 대소문자와 상관없이 거절한다)가 prod 렌더에 있다']], undefined],
    ["운영 봇에 GitHub 스위치 다섯", (i) => (must(prodBot(i)).obj.spec.template.spec.containers[0].env ??= []).push(...githubEnv), [[FD, '현관 env ["FRONT_BASE_LOOKUP","FRONT_PUBLICATION","FRONT_APPROVAL","FRONT_PULL_LOOKUP","FRONT_REVIEW"]']], undefined],
    ["봇이 아닌 운영 앱에 같은 이름 다섯", (i) => i.deployed[REAL].push({ origin: "app:ci-other[prod]", ns: "app-ci-other", obj: { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "ci-other", namespace: "app-ci-other" }, spec: { template: { spec: { containers: [{ name: "app", env: githubEnv }] } } } } }), [], [FD]],
    ["운영 봇이 현관 Secret을 볼륨으로 붙임", (i) => (must(prodBot(i)).obj.spec.template.spec.volumes ??= []).push({ name: "x", secret: { secretName: FRONT_DOOR_TLS } }), [[FD, `현관 재료를 가리키는 파드(["${FRONT_DOOR_TLS}"])가 prod 렌더에 있다. prod의 실제 현관은 꺼져 있다`]], undefined],
    ["운영 봇이 현관 env ConfigMap을 envFrom으로", (i) => (must(prodBot(i)).obj.spec.template.spec.containers[0].envFrom ??= []).push({ configMapRef: { name: FRONT_DOOR_ENV_CM } }), [[FD, "현관 재료를 가리키는 파드"]], undefined],
    ["운영 렌더에 현관 ConfigMap", (i) => i.deployed[REAL].push({ origin: "app:homelab-bot[prod]", ns: "app-homelab-bot", obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: FRONT_DOOR_ENV_CM, namespace: "app-homelab-bot" }, data: { OLIVE_LINK: "on" } } }), [[FD, `현관 재료 ConfigMap/${FRONT_DOOR_ENV_CM}가 prod 렌더에 있다`]], undefined],
    ["운영 appset-apps가 붙이기 칸을 넘김", (i) => { prodReal(i, "Application", "appset-apps").obj.spec.source.helm.valuesObject.attach = { "homelab-bot": { envFromConfigMaps: [FRONT_DOOR_ENV_CM] } }; }, [[FD, "Application이 prod에 현관 켬 값 attach="]], undefined],
    ["운영 bot-slot이 oliveLink를 받음", (i) => { prodReal(i, "Application", "bot-slot").obj.spec.source.helm.valuesObject.oliveLink = { enabled: true }; }, [[FD, "Application이 prod에 현관 켬 값 oliveLink.enabled=true"]], undefined],
    ["운영 봇 → 감독 egress", (i) => { prodReal(i, "NetworkPolicy", "bot-slot").obj.spec.egress.push({ to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "olive-control" } } }], ports: [{ protocol: "TCP", port: 8443 }] }); }, [[FD, "감독 ns olive-control로 가는 egress가 prod 렌더에 있다"]], undefined],
    ["운영 봇이 이름을 바꾼 현관 Secret을 붙임", (i) => { (podSpec(prodReal(i, "Deployment", "homelab-bot").obj).volumes ??= []).push({ name: "x", secret: { secretName: "Olive-Front-Door-tls-copy" } }); }, [[FD, '현관 재료를 가리키는 파드(["Olive-Front-Door-tls-copy"])가 prod 렌더에 있다']], undefined],
    ["앞 층이 켜고 뒤 층이 끈 운영에 현관 ConfigMap", (i) => {
      const helm = must((i.deployed[FORCED] ?? []).find((d) => sourceOf(d.origin).cluster === "prod" && d.obj.kind === "Application" && d.obj.metadata?.name === "olive")).obj.spec.source.helm;
      helm.valueFiles = ["ci/front-door.yaml"];
      helm.valuesObject.frontDoor = { live: false };
      i.deployed[FORCED].push({ origin: "bot-slot[prod]:platform/bot-slot", ns: "app-homelab-bot", obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: FRONT_DOOR_FILES_CM, namespace: "app-homelab-bot" }, data: {} } });
    }, [[FD, `현관 재료 ConfigMap/${FRONT_DOOR_FILES_CM}가 prod 렌더에 있다`], [FD, "olive Application이 prod에 frontDoor.live=true을 넘긴다"]], [FD]],
    ["중간 층이 frontDoor를 비워 꺼진 운영에 현관 ConfigMap", (i) => {
      const helm = must((i.deployed[FORCED] ?? []).find((d) => sourceOf(d.origin).cluster === "prod" && d.obj.kind === "Application" && d.obj.metadata?.name === "olive")).obj.spec.source.helm;
      const layerDir = tempDir("olive-front-door-layers");
      helm.valueFiles = ["frontDoor: {live: true}\n", "frontDoor: null\n"].map((text, n) => {
        writeFileSync(join(layerDir, `${n}.yaml`), text);
        return relative(join(ROOT, OLIVE_CHART), join(layerDir, `${n}.yaml`));
      });
      helm.valuesObject.frontDoor = { namespace: "app-homelab-bot" };
      i.deployed[FORCED].push({ origin: "bot-slot[prod]:platform/bot-slot", ns: "app-homelab-bot", obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: FRONT_DOOR_FILES_CM, namespace: "app-homelab-bot" }, data: {} } });
    }, [[FD, `현관 재료 ConfigMap/${FRONT_DOOR_FILES_CM}가 prod 렌더에 있다`], [FD, "olive Application이 prod에 frontDoor.live=true을 넘긴다"]], [FD]],
    // 켠 렌더의 짝.
    ["대역과 함께 켬", (i) => supCtr(fdSup(i)).env.push({ name: "OLIVE_TEST_JOBS", value: "on" }, { name: "OLIVE_TEST_FRONTDOOR", value: "on" }), [[FD, "시험 현관 대역(supervisor.test.frontDoor·OLIVE_TEST_FRONTDOOR)을 함께 켰다"]], [FD]],
    ["표에 없는 환경 이름", (i) => { envOf(supCtr(fdSup(i)), "OLIVE_ENVIRONMENT")[0].value = "ci-other"; }, [[FD, '실제 현관을 켠 렌더의 env OLIVE_ENVIRONMENT(["ci-other"])'], [FD, "봇 env OLIVE_LINK_ENVIRONMENT(\"vm\")가 짝 값 \"ci-other\""]], [FD]],
    ["현관 leaf만 바뀜", (i) => { must(chartDoc(i, "Certificate", "app-homelab-bot", FRONT_DOOR_CERT)).obj.spec.uris = ["spiffe://olive.internal/ns/app-homelab-bot/executor/reader"]; }, [[P, "승인 규칙이 대상 front-door의 leaf와 다르다"], [FD, "현관 leaf("]], [FD, P]],
    ["현관 규칙만 바뀜", (i) => { must(chartDoc(i, "CertificateRequestPolicy", null, FRONT_DOOR_POLICY)).obj.spec.allowed.usages.push("server auth"); }, [[P, "승인 규칙이 대상 front-door의 leaf와 다르다"]], [FD, P]],
    ["현관 규칙을 뺌", (i) => dropChart(i, "CertificateRequestPolicy", FRONT_DOOR_POLICY), [[P, "대상 front-door(app-homelab-bot)를 고르는 승인 규칙이 0개다"], [P, "규칙 사용 권한 역할이"]], [FD, P]],
    ["현관 leaf를 뺌", (i) => dropChart(i, "Certificate", FRONT_DOOR_CERT), [[P, "올리브 대상을 고르지 않는 승인 규칙이다"], [FD, `Certificate app-homelab-bot/${FRONT_DOOR_CERT}가 0개다`]], [FD, P]],
    ["감독 NetworkPolicy에서 현관 ns 누락", (i) => {
      const e = must(chartDoc(i, "NetworkPolicy", "olive-control", "supervisor-from-clients")).obj.spec.ingress[0].from[0].namespaceSelector.matchExpressions[0];
      e.values = e.values.filter((v: string) => v !== "app-homelab-bot");
    }, [[FD, "현관 ns app-homelab-bot를 받지 않는다"]], undefined],
    ["감독 env에서 현관 ns 누락", (i) => { const c = supCtr(fdSup(i)); c.env = c.env.filter((e: any) => e?.name !== "OLIVE_FRONTDOOR_NAMESPACE"); }, [[E, '빠짐 ["OLIVE_FRONTDOOR_NAMESPACE"]']], undefined],
    ["봇 env 정책 판 어긋남", (i) => { must(chartDoc(i, "ConfigMap", "app-homelab-bot", FRONT_DOOR_ENV_CM)).obj.data.OLIVE_LINK_POLICY_REVISION = "policy-other"; }, [[FD, '봇 env OLIVE_LINK_POLICY_REVISION("policy-other")가 짝 값 "ci-policy"']], undefined],
    ["봇 env 키 하나 빠짐", (i) => { delete must(chartDoc(i, "ConfigMap", "app-homelab-bot", FRONT_DOOR_ENV_CM)).obj.data.OLIVE_LINK_SUPERVISOR_KEY_FILE; }, [[FD, '빠짐 ["OLIVE_LINK_SUPERVISOR_KEY_FILE"]']], undefined],
    ["현관 store가 실행기 ns에도 열림", (i) => { must(chartDoc(i, "ClusterSecretStore", null, FRONT_DOOR_STORE)).obj.spec.conditions = [{ namespaces: ["app-homelab-bot", "olive-reader"] }]; }, [[K, `store ${FRONT_DOOR_STORE}가 실행기 ns olive-reader에 열려 있다`], [FD, "현관 store의 conditions"]], undefined],
    ["현관 서명 키가 절대 키", (i) => { must(chartDoc(i, "ExternalSecret", "app-homelab-bot", FRONT_DOOR_KEY_SECRET)).obj.spec.data[0].remoteRef.key = "/olive/supervisor/INSTRUCTION_SIGNING_KEY"; }, [[FD, "현관 서명 키 ExternalSecret("]], undefined],
    ["끈 렌더에 현관 ConfigMap", (i) => i.charts[OLIVE_CHART].push({ origin: CI_ENABLED, obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: FRONT_DOOR_ENV_CM, namespace: "app-homelab-bot" }, data: {} } }), [[FD, "frontDoor.live가 꺼진 렌더에 현관 재료가 있다"]], undefined],
  ];
  for (const [name, mutate, want, rules] of cases) {
    const input = structuredClone(flat);
    try {
      mutate(input);
    } catch (e) {
      bad.push(`렌더: ${name}: 입력을 만들지 못했다(${(e as Error).message})`);
      continue;
    }
    // leaf와 규칙의 짝(olive-pki-policy)은 allChecks 밖이라 함께 건다.
    compare(`렌더: ${name}`, [...allChecks(input), ...checkPkiPolicy(targetList(input.targets), oliveChartGroups(input.charts, input.deployed), input.deployed)], want, rules);
  }

  // 차트 렌더의 멈춤. ci/front-door.yaml 위에 덧씌운 파일로 helm을 직접 부른다.
  const dir = tempDir("olive-front-door");
  const helmCases: [string, string, string][] = [
    ["대역과 함께 켬", "supervisor:\n  test:\n    jobs: true\n    frontDoor: true\n", "cannot be combined with supervisor.test.frontDoor"],
    ["pki 끔", "pki:\n  enabled: false\n", "frontDoor.live needs pki.enabled"],
    ["현관 ns 빈 값", 'frontDoor:\n  namespace: ""\n', "frontDoor.namespace is required"],
    ["현관 ns가 실행기 ns", "frontDoor:\n  namespace: olive-reader\n", "is the namespace of olive target reader"],
    ["현관 공개 키 빈 값", 'frontDoor:\n  signingPublicKeyPem: ""\n', "frontDoor.signingPublicKeyPem is required"],
    ["감독 v2 공개 키 빈 값", 'supervisor:\n  v2SigningKey:\n    publicKeyPem: ""\n', "supervisor.v2SigningKey.publicKeyPem is required"],
    ["신뢰 묶음 빈 값", 'pki:\n  trustBundlePem: ""\n', "pki.trustBundlePem is required"],
    ["v2 키 이름이 지시 서명 키", "supervisor:\n  v2SigningKey:\n    key: INSTRUCTION_SIGNING_KEY\n", "must differ from supervisor.signingKey.key"],
    ["현관 키가 감독 v1 지시 서명 키", "frontDoor:\n  signingPublicKeyPem: |\n    -----BEGIN PUBLIC KEY-----\n    ci-placeholder\n    -----END PUBLIC KEY-----\n", "frontDoor.signingPublicKeyPem must differ from supervisor.signingKey.publicKeyPem"],
    ["현관 키가 감독 v2 키", "frontDoor:\n  signingPublicKeyPem: |\n    -----BEGIN PUBLIC KEY-----\n    ci-placeholder-supervisor-v2\n    -----END PUBLIC KEY-----\n", "must differ from supervisor.v2SigningKey.publicKeyPem"],
  ];
  for (const [i, [name, text, want]] of helmCases.entries()) {
    const vfile = join(dir, `case-${i}.yaml`);
    writeFileSync(vfile, text);
    const r = helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/front-door.yaml`, vfile]);
    if (r.ok || !r.out.includes(want)) bad.push(`helm: ${name}: 렌더가 ${want}로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }
  return bad;
}

// 실제 현관을 켠 root 렌더(O08 F4d)의 양성·음성 사례. 켤 수 있는 클러스터(표)마다 같은 사례를 모두 돈다. 값 파일이 끔이든 켬이든 같은 결과가 나도록,
// 켠 root(FORCED와 같은 덧씌우기) 위에 그 클러스터의 켜기 직전 값(frontDoorStages)과 현관 끔·켬(자리표시 공개 키)을 덮어 두 렌더를 만들어 견준다.
// 확인하는 것:
//   - 렌더가 되고, 다른 클러스터의 문서는 지금 켠 root와 문서 하나까지 같다(값이 번지지 않는다). 끈 렌더와 견주어 바뀐 앱 렌더는 봇 Deployment 하나다.
//   - 그 렌더를 켠 root 자리에 둔 입력에 allChecks와 olive-pki-policy가 아무것도 내지 않는다(봇 쪽 짝이 맞는다).
//   - 음성: 봇 마운트·볼륨·env·ns·egress와 감독·leaf의 짝을 하나씩 어긋나게 하면 olive-front-door가 기대한 것만 낸다.
//   - 운영을 켠 렌더를 운영이 없는 표로 보면 켬 값·재료·env·egress를 자리마다 모두 거절한다.
const LIVE_FRONT_DOOR_KEYS = {
  frontDoorSigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nci-placeholder-front-door\n-----END PUBLIC KEY-----\n",
  supervisorV2SigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nci-placeholder-supervisor-v2\n-----END PUBLIC KEY-----\n",
};
// 세션·사본·관측 중계·진단 검사가 렌더의 켜짐을 저장소 값 파일과 견준 위반. 값을 덧씌운 렌더는 값 파일과 달라 늘 나므로 그런 시험은 이것만 뺀다.
const isClusterValuePair = (v: Violation) => [SESSION_RULE, LEDGER_COPY_RULE, OBSERVATION_RULE, DIAGNOSIS_RULE, AUTHOR_RULE, REVIEWER_RULE, READER_RULE].includes(v.rule) && v.message.includes("클러스터 값 cluster.olive.");
// 클러스터 c의 실제 현관을 값 파일의 글자 그대로(live, 예: 따옴표 없는 on) 켠 렌더. 나머지는 켜기 직전 값이고 cluster는 그 위에 더 얹는 클러스터 값이다.
export function renderFrontDoorText(c: string, live: string, cluster: Record<string, unknown> = {}) {
  const stage = frontDoorStages()[c];
  const { frontDoor: _, ...olive } = stage.olive;
  const text = `cluster:\n  olive:\n    frontDoor: ${live}\n`;
  return { text, ...renderAll({ ...authorOffForced(declaringCharts(readOliveTargets())), clusterOverlay: { [c]: { cluster: { ...stage, ...cluster, olive: { ...olive, ...LIVE_FRONT_DOOR_KEYS } } } }, clusterText: { [c]: text } }) };
}
// 클러스터마다 현관을 켜기 직전의 값. vm은 값 파일에서 대역만 끄고, 운영은 M2 단계 칸(PROD_STAGES)이다. 운영 값 파일에 기대면 단계 PR마다 입력이 달라진다.
const frontDoorStages = (): Record<string, Record<string, any>> => ({
  prod: { certManagerApproverPolicy: { enabled: true }, restore: { externalSecrets: true }, olive: Object.fromEntries(PROD_STAGES)["M2"] },
  vm: { olive: { test: { frontDoor: false } } },
});
function frontDoorLinkTests(base: OliveInput): string[] {
  const stages = frontDoorStages();
  // 표에 클러스터를 더하는 PR은 그 클러스터의 켜기 직전 값도 더한다. 빠지면 그 클러스터의 짝은 시험되지 않는다.
  const table = Object.keys(frontDoorEnvironments());
  if (!same(Object.keys(stages).sort(), [...table].sort())) return [`현관 짝 시험의 클러스터(${Object.keys(stages)})가 ${FRONT_DOOR_TABLE}(${table})와 다르다`];
  return Object.entries(stages).flatMap(([c, stage]) => frontDoorLinkCases(base, c, stage));
}
function frontDoorLinkCases(base: OliveInput, c: string, stage: Record<string, any>): string[] {
  const bad: string[] = [];
  const FD = FRONT_DOOR_RULE;
  const opts = authorOffOptions(base);
  const overlay = (olive: Record<string, unknown>) => ({ [c]: { cluster: { ...stage, olive: { ...stage.olive, ...olive } } } });
  // 함정: 끔 기준을 켠 root 렌더(FORCED)로 두면 값 파일이 그 클러스터를 켠 날 기준도 켬이 되어 차이가 사라진다. 끔·켬을 덧씌우기로 정한다.
  const off = renderAll({ ...opts, clusterOverlay: overlay(oliveOff("frontDoor")) });
  if (off.violations.length > 0) return [`${c} 현관 끔 렌더가 실패했다: ${off.violations.map(fmt).join("; ")}`];
  const r = renderAll({ ...opts, clusterOverlay: overlay({ frontDoor: true, ...LIVE_FRONT_DOOR_KEYS }) });
  if (r.violations.length > 0) return [`${c} 현관 켬 렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`];
  const forced = base.deployed[FORCED] ?? [];
  const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  const ident = (d: Doc) => `${d.origin} ${d.obj.kind}/${nsOf(d) ?? ""}/${d.obj.metadata?.name}`;
  const mine = (docs: Doc[]) => docs.filter((d) => sourceOf(d.origin).cluster === c);
  const others = (docs: Doc[]) => JSON.stringify(docs.filter((d) => deployedDoc(d) && sourceOf(d.origin).cluster !== c).map(full));
  if (others(r.docs) !== others(forced)) bad.push(`${c} 현관 켬 렌더: 다른 클러스터의 렌더가 지금 켠 root와 다르다(${c} 값이 번졌다)`);
  const before = new Map(mine(off.docs).map((d) => [ident(d), full(d)]));
  const after = mine(r.docs);
  const added = after.filter((d) => !before.has(ident(d))).map(ident);
  const changed = after.filter((d) => before.has(ident(d)) && before.get(ident(d)) !== full(d)).map(ident);
  const removed = [...before.keys()].filter((k) => !after.some((d) => ident(d) === k));
  console.log(`${c} 현관 켬 렌더: 생김 ${added.length}개 ${JSON.stringify(added)}, 바뀜 ${changed.length}개 ${JSON.stringify(changed)}, 사라짐 ${removed.length}개 ${JSON.stringify(removed)}`);
  const appChanged = [...added, ...changed, ...removed].filter((k) => k.startsWith("app:") || k.startsWith("data:"));
  if (!same(appChanged, [`app:homelab-bot[${c}] Deployment/app-homelab-bot/homelab-bot`])) bad.push(`${c} 현관 켬 렌더: 바뀐 앱 렌더가 봇 Deployment 하나가 아니다: ${show(appChanged)}`);
  const live: OliveInput = flatInput({ ...structuredClone(base), deployed: { [REAL]: structuredClone(base.deployed[REAL] ?? []), [FORCED]: r.docs }, keySwitch: renderedKeySwitch(r.docs) });
  const checks = (i: OliveInput) => [...allChecks(i), ...checkPkiPolicy(targetList(i.targets), oliveChartGroups(i.charts, i.deployed), i.deployed)].filter((v) => !isClusterValuePair(v));
  const pos = checks(live);
  if (pos.length > 0) bad.push(`${c} 현관 켬 렌더가 검사에 걸렸다: ${pos.map(fmt).join("; ")}`);
  const compare = (name: string, got: Violation[], want: [string, string][], rules: string[] | undefined) => {
    const rest = got.filter((v) => !rules || rules.includes(v.rule));
    const missing = want.filter(([rr, m]) => {
      const k = rest.findIndex((v) => v.rule === rr && v.message.includes(m));
      if (k < 0) return true;
      rest.splice(k, 1);
      return false;
    });
    if (missing.length > 0 || rest.length > 0) bad.push(`${c} ${name}: 빠진 기대 ${JSON.stringify(missing)}, 기대 밖 ${JSON.stringify(rest.map(fmt))}`);
  };
  const must = (d: Doc | undefined, what: string) => {
    if (!d) throw new Error(`${what}를 찾지 못했다`);
    return d;
  };
  const own = (i: OliveInput, kind: string, name: string, ns?: string) =>
    must((i.deployed[FORCED] ?? []).find((d) => sourceOf(d.origin).cluster === c && d.obj.kind === kind && d.obj.metadata?.name === name && (ns === undefined || nsOf(d) === ns)), `${c} ${kind}/${name}`);
  const bot = (i: OliveInput) => own(i, "Deployment", "homelab-bot");
  const botCtr = (i: OliveInput) => podSpec(bot(i).obj).containers[0];
  const mount = (i: OliveInput, name: string) => must(botCtr(i).volumeMounts.find((m: any) => m.name === name), `마운트 ${name}`) as any;
  const vol = (i: OliveInput, name: string) => must(podSpec(bot(i).obj).volumes.find((v: any) => v.name === name), `볼륨 ${name}`) as any;
  const supEnv = (i: OliveInput, name: string) => envOf((podSpec(own(i, "Deployment", "supervisor", "olive-control").obj).containers ?? []).find((x: any) => x?.name === SUPERVISOR_CONTAINER), name);
  const botEgress = (i: OliveInput) => must(egressToNs([own(i, "NetworkPolicy", "bot-slot", "app-homelab-bot")], "olive-control")[0], "봇 → 감독 egress");
  // 봇이 olive-link-env 뒤에 원문 ConfigMap(front-raw-env)도 받게 한다. 원문이 붙는지는 값 파일마다 달라, 있던 것을 떼고 data로 새로 붙인다.
  const attachRaw = (i: OliveInput, data: Record<string, string>, prefix?: string) => {
    i.deployed[FORCED] = i.deployed[FORCED].filter((d) => !(sourceOf(d.origin).cluster === c && d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_RAW_ENV_CM));
    i.deployed[FORCED].push({ origin: `bot-slot[${c}]:platform/bot-slot`, ns: "app-homelab-bot", obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: FRONT_RAW_ENV_CM, namespace: "app-homelab-bot" }, data } });
    const x = botCtr(i);
    x.envFrom = [...x.envFrom.filter((f: any) => f?.configMapRef?.name !== FRONT_RAW_ENV_CM), { configMapRef: { name: FRONT_RAW_ENV_CM }, ...(prefix === undefined ? {} : { prefix }) }];
  };
  const RAW_DATA = { FRONT_RAW_DIR: "/var/lib/homelab-bot/front-raw", FRONT_RAW_COPY_DIR: "/var/lib/homelab-bot/front-raw-copy" };
  // 표의 이름은 클러스터 이름과 같다. 다른 쪽 이름은 표 안에 있는 다른 클러스터의 것이다.
  const other = c === "vm" ? "prod" : "vm";
  const cases: [string, (i: OliveInput) => void, [string, string][], string[] | undefined][] = [
    ["봇 tls 마운트 경로가 다름", (i) => { mount(i, "attach-olive-link-tls").mountPath = "/run/olive-link/tls2"; }, [[FD, "OLIVE_LINK_TLS_CERT_FILE(/run/olive-link/tls/tls.crt)가 이 컨테이너의 마운트로 풀리지 않는다"], [FD, "OLIVE_LINK_TLS_KEY_FILE(/run/olive-link/tls/tls.key)가 이 컨테이너의 마운트로 풀리지 않는다"]], undefined],
    ["봇 tls 마운트가 subPath", (i) => { mount(i, "attach-olive-link-tls").subPath = "x"; }, [[FD, "OLIVE_LINK_TLS_CERT_FILE의 마운트 attach-olive-link-tls가 subPath를 쓴다"], [FD, "OLIVE_LINK_TLS_KEY_FILE의 마운트 attach-olive-link-tls가 subPath를 쓴다"]], undefined],
    ["봇 tls 볼륨이 다른 Secret", (i) => { vol(i, "attach-olive-link-tls").secret.secretName = FRONT_DOOR_KEY_SECRET; }, [[FD, "OLIVE_LINK_TLS_CERT_FILE(/run/olive-link/tls/tls.crt)가 secret olive-front-door-signing-key의 키"], [FD, "OLIVE_LINK_TLS_KEY_FILE(/run/olive-link/tls/tls.key)가 secret olive-front-door-signing-key의 키"]], undefined],
    ["봇 신뢰 볼륨 항목 키가 다름", (i) => { vol(i, "attach-olive-link-trust").configMap.items[0].key = "supervisor-v2.pub"; }, [[FD, 'OLIVE_LINK_TLS_TRUST_FILE(/run/olive-link/trust/ca-bundle.pem)가 configMap olive-link-files의 키 "supervisor-v2.pub"로 풀린다']], undefined],
    ["봇 서명 키 볼륨 모드 0440", (i) => { vol(i, "attach-olive-link-signing").secret.defaultMode = 288; }, [[FD, "OLIVE_LINK_SIGNING_KEY_FILE의 볼륨 attach-olive-link-signing 파일 EFFECT_SIGNING_KEY 유효 모드 0440(십진 288)"]], undefined],
    ["봇 서명 키 항목 모드 0440(볼륨 기본값 그대로)", (i) => { vol(i, "attach-olive-link-signing").secret.items = [{ key: EFFECT_KEY, path: EFFECT_KEY, mode: 288 }]; }, [[FD, "OLIVE_LINK_SIGNING_KEY_FILE의 볼륨 attach-olive-link-signing 파일 EFFECT_SIGNING_KEY 유효 모드 0440(십진 288)"]], undefined],
    ["봇 envFrom에 prefix", (i) => { botCtr(i).envFrom.find((f: any) => f?.configMapRef?.name === FRONT_DOOR_ENV_CM).prefix = "X_"; }, [[FD, `envFrom ${FRONT_DOOR_ENV_CM}에 prefix("X_")가 있다`]], undefined],
    ["봇 envFrom을 init으로만 옮김", (i) => {
      const c = botCtr(i);
      c.envFrom = c.envFrom.filter((f: any) => f?.configMapRef?.name !== FRONT_DOOR_ENV_CM);
      (podSpec(bot(i).obj).initContainers ??= []).push({ name: "link-env", image: c.image, envFrom: [{ configMapRef: { name: FRONT_DOOR_ENV_CM } }] });
    }, [[FD, `${FRONT_DOOR_ENV_CM}를 envFrom으로 받는 앱 컨테이너(init 아님)가 0개다`]], [FD]],
    ["봇 env가 붙인 값을 덮음", (i) => { (botCtr(i).env ??= []).push({ name: "OLIVE_LINK_ENVIRONMENT", value: "prod" }); }, [[FD, 'env에 현관 env ["OLIVE_LINK_ENVIRONMENT"]가 있다']], undefined],
    ["뒤 ConfigMap에 원문 키만 있음(대조군)", (i) => attachRaw(i, RAW_DATA), [], undefined],
    ["뒤 ConfigMap이 다른 환경 이름을 줌", (i) => attachRaw(i, { ...RAW_DATA, OLIVE_LINK_ENVIRONMENT: other }), [[FD, `envFrom ConfigMap ${FRONT_RAW_ENV_CM}가 현관 env ["OLIVE_LINK_ENVIRONMENT"]를 준다`]], undefined],
    ["뒤 ConfigMap의 키가 prefix로 현관 env가 됨", (i) => attachRaw(i, { ENVIRONMENT: other }, "OLIVE_LINK_"), [[FD, `envFrom ConfigMap ${FRONT_RAW_ENV_CM}가 현관 env ["OLIVE_LINK_ENVIRONMENT"]를 준다`]], undefined],
    ["뒤 ConfigMap의 키가 prefix로 현관 env가 아니게 됨(대조군)", (i) => attachRaw(i, { OLIVE_LINK_ENVIRONMENT: other }, "X_"), [], undefined],
    ["봇이 Secret을 envFrom으로 받음", (i) => { botCtr(i).envFrom.push({ secretRef: { name: "homelab-bot-app" } }); }, [[FD, 'envFrom {"secretRef":{"name":"homelab-bot-app"}}의 키를 이 렌더에서 확인할 수 없다']], [FD]],
    ["봇이 렌더에 없는 ConfigMap을 envFrom으로 받음", (i) => { botCtr(i).envFrom.push({ configMapRef: { name: "ci-absent", optional: true } }); }, [[FD, 'envFrom {"configMapRef":{"name":"ci-absent","optional":true}}의 키를 이 렌더에서 확인할 수 없다']], [FD]],
    ["봇 init이 현관 env를 주는 ConfigMap을 받음", (i) => {
      attachRaw(i, { OLIVE_LINK: "off" });
      const x = botCtr(i);
      (podSpec(bot(i).obj).initContainers ??= []).push({ name: "ci-init", image: x.image, envFrom: [x.envFrom.pop()] });
    }, [[FD, `envFrom ConfigMap ${FRONT_RAW_ENV_CM}가 현관 env ["OLIVE_LINK"]를 준다`]], [FD]],
    ["봇 env가 다른 클러스터의 환경 이름", (i) => { own(i, "ConfigMap", FRONT_DOOR_ENV_CM).obj.data.OLIVE_LINK_ENVIRONMENT = other; }, [[FD, `봇 env OLIVE_LINK_ENVIRONMENT("${other}")가 ${c}의 환경 이름 "${c}"`], [FD, `봇 env OLIVE_LINK_ENVIRONMENT("${other}")가 짝 값 "${c}"`]], undefined],
    // 감독과 봇이 서로 같아 짝 대조로는 드러나지 않는다. 감독도 봇도 표 안의 다른 이름은 받는다.
    ["감독과 봇이 함께 다른 클러스터의 환경 이름", (i) => { supEnv(i, "OLIVE_ENVIRONMENT")[0].value = other; own(i, "ConfigMap", FRONT_DOOR_ENV_CM).obj.data.OLIVE_LINK_ENVIRONMENT = other; }, [[FD, `실제 현관을 켠 렌더의 env OLIVE_ENVIRONMENT(["${other}"])가 ${c}의 환경 이름 "${c}"`], [FD, `봇 env OLIVE_LINK_ENVIRONMENT("${other}")가 ${c}의 환경 이름 "${c}"`]], [FD]],
    // 켠 root(FORCED)는 그대로 두고 실제 root만 어긋나게 한다. 클러스터에 적용되는 것은 실제 root의 렌더다.
    ["실제 root의 감독만 표에 없는 환경 이름", (i) => {
      i.deployed[REAL] = structuredClone(i.deployed[FORCED]);
      const d = must(i.deployed[REAL].find((x) => sourceOf(x.origin).cluster === c && x.obj.kind === "Deployment" && nsOf(x) === "olive-control" && x.obj.metadata?.name === "supervisor"), `${c} 실제 root의 감독`);
      envOf(podSpec(d.obj).containers[0], "OLIVE_ENVIRONMENT")[0].value = "ci-unlisted";
    }, [[FD, `실제 현관을 켠 렌더의 env OLIVE_ENVIRONMENT(["ci-unlisted"])가 ${c}의 환경 이름 "${c}"`]], [FD]],
    ["봇 ns가 현관 ns와 다름", (i) => { const d = bot(i); d.obj.metadata.namespace = "app-other"; d.ns = "app-other"; }, [[FD, '봇 ns "app-other"가 현관 ns app-homelab-bot와 다르다']], undefined],
    ["감독 env 현관 ns가 다름", (i) => { supEnv(i, "OLIVE_FRONTDOOR_NAMESPACE")[0].value = "app-other"; }, [[FD, '감독 env OLIVE_FRONTDOOR_NAMESPACE("app-other")가 현관 ns app-homelab-bot와 다르다']], [FD]],
    ["현관 leaf URI ns가 다름", (i) => { own(i, "Certificate", FRONT_DOOR_CERT).obj.spec.uris = ["spiffe://olive.internal/ns/app-other/front-door"]; }, [[FD, '현관 leaf(app-homelab-bot, URI ns "app-other")가 현관 ns app-homelab-bot의 것이 아니다'], [FD, "가 아니다(URI의 ns는 현관 ns"]], [FD]],
    ["egress 포트가 다름", (i) => { botEgress(i).rule.ports[0].port = 9443; }, [[FD, "감독 egress 포트"]], undefined],
    ["egress 포트 범위(endPort)", (i) => { botEgress(i).rule.ports[0].endPort = 8444; }, [[FD, "감독 egress 포트"]], undefined],
    ["egress 목적지에 다른 peer", (i) => { botEgress(i).rule.to.push({ ipBlock: { cidr: "10.0.0.0/8" } }); }, [[FD, "감독 egress 규칙의 목적지"]], undefined],
    ["egress 정책이 봇을 고르지 않음(출발 라벨 불일치)", (i) => { own(i, "NetworkPolicy", "bot-slot", "app-homelab-bot").obj.spec.podSelector.matchLabels["homelab.ukyi.app/app"] = "other"; }, [[FD, "봇 파드 라벨"]], [FD]],
    ["egress 정책이 마이그레이션 Job도 고름", (i) => { delete own(i, "NetworkPolicy", "bot-slot", "app-homelab-bot").obj.spec.podSelector.matchExpressions; }, [[FD, "봇이 아닌"]], [FD]],
    ["egress 파드 선택자가 빔", (i) => { botEgress(i).to.podSelector = {}; }, [[FD, "감독 egress의 파드 선택자({})"]], undefined],
    ["egress 규칙이 빠짐", (i) => { const np = own(i, "NetworkPolicy", "bot-slot", "app-homelab-bot"); np.obj.spec.egress = np.obj.spec.egress.filter((x: any) => !(x.to ?? []).some((t: any) => t?.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === "olive-control")); }, [[FD, "감독 ns olive-control로 가는 egress 규칙이 0개다"]], undefined],
    ["현관 env ConfigMap이 없음(봇만 붙음)", (i) => { i.deployed[FORCED] = i.deployed[FORCED].filter((d) => !(sourceOf(d.origin).cluster === c && d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_DOOR_ENV_CM)); }, [[FD, "이 렌더에 ConfigMap olive-link-env가 없다. 봇 컨테이너가 만들어지지 않는다"], [FD, "현관 env ConfigMap이 없는 렌더에 봇 → 감독 ns olive-control egress가 있다"], [FD, `ConfigMap app-homelab-bot/${FRONT_DOOR_ENV_CM}가 0개다`]], [FD]],
    ["봇 워크로드가 둘", (i) => { const d = structuredClone(bot(i)); d.obj.metadata.name = "homelab-bot-2"; i.deployed[FORCED].push(d); }, [[FD, "현관 재료를 가리키는 봇 워크로드가 2개다"]], [FD]],
    ["감독에 대역도 켬", (i) => { podSpec(own(i, "Deployment", "supervisor", "olive-control").obj).containers[0].env.push({ name: "OLIVE_TEST_FRONTDOOR", value: "on" }); }, [[FD, "시험 현관 대역(supervisor.test.frontDoor·OLIVE_TEST_FRONTDOOR)을 함께 켰다"]], [FD]],
  ];
  for (const [name, mutate, want, rules] of cases) {
    const input = structuredClone(live);
    try {
      mutate(input);
    } catch (e) {
      bad.push(`${c} ${name}: 입력을 만들지 못했다(${(e as Error).message})`);
      continue;
    }
    const got = checks(input);
    compare(name, got, want, rules);
    console.log(`현관 음성 사례 ${c} ${name}: ${got.filter((v) => v.rule === FD).map((v) => v.message.slice(0, 160)).join(" | ")}`);
  }
  if (c === "prod") {
    const found = (what: string): [string, string] => [FD, `${what}가 prod 렌더에 있다`];
    const want: [string, string][] = [
      found(`현관 재료 ConfigMap/${FRONT_DOOR_ENV_CM}`),
      found(`현관 재료 ConfigMap/${FRONT_DOOR_FILES_CM}`),
      found(`현관 재료 Certificate/${FRONT_DOOR_CERT}`),
      found(`현관 재료 CertificateRequestPolicy/${FRONT_DOOR_POLICY}`),
      found(`현관 재료 ClusterSecretStore/${FRONT_DOOR_STORE}`),
      found(`현관 재료 ExternalSecret/${FRONT_DOOR_KEY_SECRET}`),
      found(`현관 재료 ExternalSecret/${SUP_V2_KEY_SECRET}`),
      found("(이름 대소문자와 상관없이 거절한다)"),
      found(`현관 재료를 가리키는 파드(["${SUP_V2_KEY_SECRET}"])`),
      found(`현관 재료를 가리키는 파드(["${FRONT_DOOR_ENV_CM}","${FRONT_DOOR_TLS}","${FRONT_DOOR_FILES_CM}","${FRONT_DOOR_KEY_SECRET}"])`),
      [FD, "감독 ns olive-control로 가는 egress가 prod 렌더에 있다"],
      [FD, "Application이 prod에 현관 켬 값 attach="],
      [FD, "Application이 prod에 현관 켬 값 oliveLink.enabled=true"],
      [FD, "olive Application이 prod에 frontDoor.live=true을 넘긴다. 실제 현관을 켤 수 있는 클러스터는 vm뿐이다"],
    ];
    compare("운영이 없는 표", checkFrontDoor(targetList(base.targets), {}, { [FORCED]: r.docs }, live.keySwitch, { vm: "vm" }), want, undefined);
  }
  return bad;
}

// 현관 봇 스위치(FRONT_SWITCHES. cluster.olive.front*·alertThreads → 차트 frontDoor.* → olive-link-env). 값 파일이
// 무엇을 켰든 같은 결과가 나도록 현관을 켠 단계 값(frontDoorStages) 위에 스위치 값을 모두 얹는다.
//   - 차트: 켤 수 있는 조합마다 켠 키만 더해지고 나머지 문서는 모두 끈 렌더와 같다. 틀린 조합과 값은 렌더가 멈춘다.
//   - root: 클러스터마다 켠 렌더에서 바뀌는 문서는 olive Application과 olive-link-env 둘이다. 봇 Deployment가 그대로라 봇은 저절로 다시 뜨지 않는다.
//   - 거절: 값 모양, 짝이 없는 켬, 운영의 답 스위치를 root가 멈추고, root를 거치지 않은 운영의 답 키는 olive-front-door가 낸다.
function frontSwitchTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const dir = tempDir("olive-front-switch");
  const envCmOf = (docs: Doc[], c?: string) => docs.find((d) => (c === undefined || sourceOf(d.origin).cluster === c) && d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_DOOR_ENV_CM);
  const switchKeys = (d: Doc | undefined) => Object.fromEntries(Object.entries(d?.obj.data ?? {}).filter(([k]) => !k.startsWith("OLIVE_LINK")));

  const chart = (name: string, frontDoor: Record<string, unknown>, file = "front-door") => {
    const vfile = join(dir, `${name}.json`);
    writeFileSync(vfile, JSON.stringify({ frontDoor }));
    return helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/${file}.yaml`, vfile]);
  };
  const chartDocs = (out: string): Doc[] => parseAll(out).map((obj: any) => ({ origin: CI_FRONT_DOOR, obj }));
  const restOf = (docs: Doc[]) => JSON.stringify(docs.filter((d) => d !== envCmOf(docs)).map((d) => sortKeys(d.obj)));
  const offChart = chart("off", { history: false, historyReplies: false, alertThreads: "off", inputVersion: 1, forget: false, reread: false, baseLookup: false, publication: false, approval: false, pullLookup: false, review: false, knowledgeLookup: false, remember: false, learn: false, learnPull: false, closePull: false, feedback: false, eraseAsk: false });
  if (!offChart.ok) return [`모두 끈 차트 렌더가 실패했다: ${offChart.out.trim().slice(0, 300)}`];
  const offDocs = chartDocs(offChart.out);
  const combos: [string, Record<string, unknown>, Record<string, string>][] = [
    ["모두 끔", { history: false, historyReplies: false, alertThreads: "off", inputVersion: 1, forget: false, reread: false, baseLookup: false, publication: false, approval: false, pullLookup: false, review: false, knowledgeLookup: false, remember: false, learn: false, learnPull: false, closePull: false, feedback: false, eraseAsk: false }, {}],
    ["앞말", { history: true, historyReplies: false, alertThreads: "off" }, { FRONT_HISTORY: "on" }],
    ["앞말+답", { history: true, historyReplies: true, alertThreads: "off" }, { FRONT_HISTORY: "on", FRONT_HISTORY_REPLIES: "on" }],
    ["경보", { history: false, historyReplies: false, alertThreads: "post" }, { ALERT_THREADS: "post" }],
    ["앞말+경보", { history: true, historyReplies: false, alertThreads: "post" }, { FRONT_HISTORY: "on", ALERT_THREADS: "post" }],
    ["판 2", { history: false, historyReplies: false, alertThreads: "off", inputVersion: 2 }, { FRONT_INPUT_VERSION: "2" }],
    ["앞말+판 2", { history: true, historyReplies: false, alertThreads: "off", inputVersion: 2 }, { FRONT_HISTORY: "on", FRONT_INPUT_VERSION: "2" }],
    ["잊기", { history: false, historyReplies: false, alertThreads: "off", forget: true }, { FRONT_FORGET: "on" }],
    ["앞말+잊기+다시 읽기", { history: true, historyReplies: false, alertThreads: "off", forget: true, reread: true }, { FRONT_HISTORY: "on", FRONT_FORGET: "on", FRONT_REREAD: "on" }],
    ["기준 조회", { baseLookup: true }, { FRONT_BASE_LOOKUP: "on" }],
    ["게시", { publication: true }, { FRONT_PUBLICATION: "on" }],
    ["승인", { approval: true }, { FRONT_APPROVAL: "on" }],
    ["PR 조회", { pullLookup: true }, { FRONT_PULL_LOOKUP: "on" }],
    ["PR 리뷰", { review: true }, { FRONT_REVIEW: "on" }],
    ["지식 글 조회", { knowledgeLookup: true, knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY }, { FRONT_KNOWLEDGE_LOOKUP: "on", FRONT_KNOWLEDGE_REPOSITORY_ID: "1234567890" }],
    ["게시+PR 닫기", { publication: true, closePull: true }, { FRONT_PUBLICATION: "on", FRONT_CLOSE_PULL: "on" }],
    ["의견", { feedback: true }, { FRONT_FEEDBACK: "on" }],
    ["잊기+지우기 확인", { forget: true, eraseAsk: true }, { FRONT_FORGET: "on", FRONT_ERASE_ASK: "on" }],
    ["지식 저장소 번호만", { knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY }, {}],
    ["모두 켬", { history: true, historyReplies: true, alertThreads: "post", inputVersion: 2, forget: true, reread: true, baseLookup: true, publication: true, approval: true, pullLookup: true, review: true, knowledgeLookup: true, knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY }, { FRONT_HISTORY: "on", FRONT_HISTORY_REPLIES: "on", ALERT_THREADS: "post", FRONT_INPUT_VERSION: "2", FRONT_FORGET: "on", FRONT_REREAD: "on", FRONT_BASE_LOOKUP: "on", FRONT_PUBLICATION: "on", FRONT_APPROVAL: "on", FRONT_PULL_LOOKUP: "on", FRONT_REVIEW: "on", FRONT_KNOWLEDGE_LOOKUP: "on", FRONT_KNOWLEDGE_REPOSITORY_ID: "1234567890" }],
  ];
  for (const [i, [name, values, want]] of combos.entries()) {
    const r = chart(`combo-${i}`, values);
    const docs = r.ok ? chartDocs(r.out) : [];
    const got = switchKeys(envCmOf(docs));
    if (!r.ok || !same(got, want)) bad.push(`차트 ${name}: olive-link-env의 스위치 키가 ${r.ok ? show(got) : r.out.trim().slice(0, 300)}다(기대 ${show(want)})`);
    else if (restOf(docs) !== restOf(offDocs)) bad.push(`차트 ${name}: olive-link-env 밖의 문서가 모두 끈 렌더와 다르다`);
  }
  for (const [i, [name, file, values, want]] of ([
    ["현관 끔에 앞말", "enabled", { history: true }, "need frontDoor.live"],
    ["현관 끔에 답", "enabled", { historyReplies: true }, "need frontDoor.live"],
    ["현관 끔에 경보", "enabled", { alertThreads: "post" }, "need frontDoor.live"],
    ["현관 끔에 판 2", "enabled", { inputVersion: 2 }, "need frontDoor.live"],
    ["현관 끔에 잊기", "enabled", { forget: true }, "need frontDoor.live"],
    ["현관 끔에 다시 읽기", "enabled", { reread: true }, "need frontDoor.live"],
    ["현관 끔에 기준 조회", "enabled", { baseLookup: true }, "need frontDoor.live"],
    ["현관 끔에 게시", "enabled", { publication: true }, "need frontDoor.live"],
    ["현관 끔에 승인", "enabled", { approval: true }, "need frontDoor.live"],
    ["현관 끔에 PR 조회", "enabled", { pullLookup: true }, "need frontDoor.live"],
    ["현관 끔에 PR 리뷰", "enabled", { review: true }, "need frontDoor.live"],
    ["현관 끔에 지식 글 조회", "enabled", { knowledgeLookup: true, knowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY }, "need frontDoor.live"],
    ["현관 끔에 기억해 둬", "enabled", { remember: true }, "need frontDoor.live"],
    ["현관 끔에 배우기", "enabled", { learn: true }, "need frontDoor.live"],
    ["현관 끔에 아침 PR", "enabled", { learnPull: true }, "need frontDoor.live"],
    ["현관 끔에 PR 닫기", "enabled", { closePull: true }, "need frontDoor.live"],
    ["현관 끔에 의견", "enabled", { feedback: true }, "need frontDoor.live"],
    ["현관 끔에 지우기 확인", "enabled", { eraseAsk: true }, "need frontDoor.live"],
    ["잊기 없이 지우기 확인", "front-door", { eraseAsk: true }, "frontDoor.eraseAsk needs frontDoor.forget"],
    ["번호 없이 지식 글 조회", "front-door", { knowledgeLookup: true }, "frontDoor.knowledgeLookup needs frontDoor.knowledgeRepositoryId"],
    ["답만 켬", "front-door", { historyReplies: true }, "frontDoor.historyReplies needs frontDoor.history"],
    ["앞말 없이 다시 읽기", "front-door", { forget: true, reread: true }, "frontDoor.reread needs frontDoor.history and frontDoor.forget"],
    ["잊기 없이 다시 읽기", "front-door", { history: true, reread: true }, "frontDoor.reread needs frontDoor.history and frontDoor.forget"],
    ["경보 diagnose", "front-door", { alertThreads: "diagnose" }, "'/frontDoor/alertThreads'"],
    ["앞말이 글", "front-door", { history: "on" }, "'/frontDoor/history'"],
    ["판 3", "front-door", { inputVersion: 3 }, "'/frontDoor/inputVersion'"],
    ["판이 글", "front-door", { inputVersion: "2" }, "'/frontDoor/inputVersion'"],
    ["잊기가 글", "front-door", { forget: "on" }, "'/frontDoor/forget'"],
    ["다시 읽기가 글", "front-door", { reread: "on" }, "'/frontDoor/reread'"],
    ["기준 조회 값이 글", "front-door", { baseLookup: "on" }, "'/frontDoor/baseLookup'"],
    ["게시 값이 글", "front-door", { publication: "on" }, "'/frontDoor/publication'"],
    ["승인 값이 글", "front-door", { approval: "on" }, "'/frontDoor/approval'"],
    ["PR 조회 값이 글", "front-door", { pullLookup: "on" }, "'/frontDoor/pullLookup'"],
    ["PR 리뷰 값이 글", "front-door", { review: "on" }, "'/frontDoor/review'"],
    ["지식 글 조회 값이 글", "front-door", { knowledgeLookup: "on" }, "'/frontDoor/knowledgeLookup'"],
    ["지식 저장소 번호가 글", "front-door", { knowledgeRepositoryId: "1234567890" }, "'/frontDoor/knowledgeRepositoryId'"],
    ["지식 저장소 번호가 0", "front-door", { knowledgeRepositoryId: 0 }, "'/frontDoor/knowledgeRepositoryId'"],
    ["기억해 둬 값이 글", "front-door", { remember: "on" }, "'/frontDoor/remember'"],
    ["배우기 값이 글", "front-door", { learn: "true" }, "'/frontDoor/learn'"],
    ["아침 PR 값이 글", "front-door", { learnPull: "true" }, "'/frontDoor/learnPull'"],
    ["PR 닫기 값이 글", "front-door", { closePull: "true" }, "'/frontDoor/closePull'"],
    ["의견 값이 글", "front-door", { feedback: "true" }, "'/frontDoor/feedback'"],
    ["지우기 확인 값이 글", "front-door", { eraseAsk: "true" }, "'/frontDoor/eraseAsk'"],
  ] as [string, string, Record<string, unknown>, string][]).entries()) {
    const r = chart(`reject-${i}`, values, file);
    if (r.ok || !r.out.includes(want)) bad.push(`차트 거절 ${name}: 렌더가 ${want}로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }

  const opts = authorOffOptions(base);
  const full = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  const targets = targetList(base.targets);
  for (const [c, stage] of Object.entries(frontDoorStages())) {
    const render = (values: Record<string, unknown>) =>
      renderAll({ ...opts, clusterOverlay: { [c]: { cluster: { ...stage, olive: { ...stage.olive, frontDoor: true, ...LIVE_FRONT_DOOR_KEYS, ...values } } } } });
    const replies = c === "vm";
    const [off, on] = [render({ ...oliveOff("frontDoor"), frontDoor: true, frontKnowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY }), render({ ...oliveOff("frontDoor"), frontDoor: true, frontHistory: true, frontHistoryReplies: replies, alertThreads: "post", frontInputVersion: 2, frontForget: true, frontReread: true, frontBaseLookup: true, frontPublication: true, frontApproval: true, frontPullLookup: true, frontReview: true, frontKnowledgeLookup: true, frontKnowledgeRepositoryId: CI_KNOWLEDGE_REPOSITORY })];
    const failed = [...off.violations, ...on.violations].map(fmt);
    if (failed.length > 0) {
      bad.push(`${c} 스위치 렌더가 실패했다: ${failed.join("; ")}`);
      continue;
    }
    const before = new Set(off.docs.map(full));
    const changed = on.docs.filter((d) => !before.has(full(d))).map((d) => `${sourceOf(d.origin).cluster} ${d.obj.kind}/${d.obj.metadata?.name}`).sort();
    if (off.docs.length !== on.docs.length || !same(changed, [`${c} Application/olive`, `${c} ConfigMap/${FRONT_DOOR_ENV_CM}`])) bad.push(`${c} 스위치를 켠 렌더: 바뀐 문서가 olive Application과 ${FRONT_DOOR_ENV_CM} 둘이 아니다: ${show(changed)}`);
    const offKeys = switchKeys(envCmOf(off.docs, c));
    if (!same(offKeys, {})) bad.push(`${c} 스위치를 끈 렌더의 ${FRONT_DOOR_ENV_CM}에 스위치 키가 있다: ${show(offKeys)}`);
    const wantOn = { FRONT_HISTORY: "on", ...(replies ? { FRONT_HISTORY_REPLIES: "on" } : {}), ALERT_THREADS: "post", FRONT_INPUT_VERSION: "2", FRONT_FORGET: "on", FRONT_REREAD: "on", FRONT_BASE_LOOKUP: "on", FRONT_PUBLICATION: "on", FRONT_APPROVAL: "on", FRONT_PULL_LOOKUP: "on", FRONT_REVIEW: "on", FRONT_KNOWLEDGE_LOOKUP: "on", FRONT_KNOWLEDGE_REPOSITORY_ID: "1234567890" };
    const onKeys = switchKeys(envCmOf(on.docs, c));
    if (!same(onKeys, wantOn)) bad.push(`${c} 스위치를 켠 렌더의 스위치 키가 ${show(onKeys)}다(기대 ${show(wantOn)})`);

    const check = (docs: Doc[]) => checkFrontDoor(targets, {}, { [FORCED]: docs }, renderedKeySwitch(docs));
    // 켠 렌더에는 스위치가 기대는 앱 env를 모두 두고, 끈 렌더에서는 모두 뺀다.
    fillSwitchEnv(on.docs, c);
    for (const { env } of Object.values(FRONT_SWITCH_APP_ENV)) for (const name of env) setBotEnv(off.docs, c, name);
    const cases: [string, Doc[], (docs: Doc[]) => void, string[]][] = [
      ["켠 렌더", on.docs, () => {}, []],
      ["끈 렌더(App 키 없음)", off.docs, () => {}, []],
      ["게시를 켰고 옛 변경 스위치는 끔", on.docs, (docs) => setBotEnv(docs, c, "CHANGE_PR_ENABLED", "false"), []],
      ["게시를 켰는데 쓰기 App 키가 없음", on.docs, (docs) => setBotEnv(docs, c, "GITHUB_WRITER_APP_PRIVATE_KEY"), ["봇 스위치 FRONT_PUBLICATION에 필요한 env GITHUB_WRITER_APP_PRIVATE_KEY가 이 컨테이너에 없다"]],
      ["리뷰와 지식 글 조회를 켰는데 리뷰 App 키가 없음", on.docs, (docs) => setBotEnv(docs, c, "GITHUB_REVIEW_APP_ID"), ["봇 스위치 FRONT_REVIEW에 필요한 env GITHUB_REVIEW_APP_ID가 이 컨테이너에 없다", "봇 스위치 FRONT_KNOWLEDGE_LOOKUP에 필요한 env GITHUB_REVIEW_APP_ID가 이 컨테이너에 없다"]],
      ["지식 저장소 번호가 없음", on.docs, (docs) => { delete envCmOf(docs, c)!.obj.data.FRONT_KNOWLEDGE_REPOSITORY_ID; }, ['빠짐 ["FRONT_KNOWLEDGE_REPOSITORY_ID"]']],
      ["지식 저장소 번호가 다른 값", on.docs, (docs) => { envCmOf(docs, c)!.obj.data.FRONT_KNOWLEDGE_REPOSITORY_ID = "1.23456789e+09"; }, ['봇 env FRONT_KNOWLEDGE_REPOSITORY_ID("1.23456789e+09")가 짝 값 "1234567890"']],
      ["끈 값인데 앞말 키가 있음", off.docs, (docs) => { envCmOf(docs, c)!.obj.data.FRONT_HISTORY = "on"; }, ['표 밖 ["FRONT_HISTORY"]']],
      ["켠 값인데 경보 키가 없음", on.docs, (docs) => { delete envCmOf(docs, c)!.obj.data.ALERT_THREADS; }, ['빠짐 ["ALERT_THREADS"]']],
      ["끈 값인데 판 키가 있음", off.docs, (docs) => { envCmOf(docs, c)!.obj.data.FRONT_INPUT_VERSION = "2"; }, ['표 밖 ["FRONT_INPUT_VERSION"]']],
      ["켠 값인데 판 키가 없음", on.docs, (docs) => { delete envCmOf(docs, c)!.obj.data.FRONT_INPUT_VERSION; }, ['빠짐 ["FRONT_INPUT_VERSION"]']],
      ["판 키가 다른 값", on.docs, (docs) => { envCmOf(docs, c)!.obj.data.FRONT_INPUT_VERSION = "1"; }, ['봇 env FRONT_INPUT_VERSION("1")가 짝 값 "2"']],
      ["경보 키가 다른 값", on.docs, (docs) => { envCmOf(docs, c)!.obj.data.ALERT_THREADS = "diagnose"; }, ['봇 env ALERT_THREADS("diagnose")가 짝 값 "post"']],
      ["앱 env가 스위치를 덮음", on.docs, (docs) => {
        const bot = docs.find((d) => sourceOf(d.origin).cluster === c && d.obj.kind === "Deployment" && d.obj.metadata?.name === "homelab-bot");
        (podSpec(bot!.obj).containers[0].env ??= []).push({ name: "FRONT_HISTORY", value: "off" }, { name: "ALERT_THREADS", value: "off" }, { name: "FRONT_INPUT_VERSION", value: "1" }, { name: "FRONT_FORGET", value: "off" }, { name: "FRONT_REREAD", value: "off" }, { name: "FRONT_BASE_LOOKUP", value: "off" }, { name: "FRONT_PUBLICATION", value: "off" }, { name: "FRONT_APPROVAL", value: "off" }, { name: "FRONT_PULL_LOOKUP", value: "off" }, { name: "FRONT_REVIEW", value: "off" }, { name: "FRONT_KNOWLEDGE_LOOKUP", value: "off" }, { name: "FRONT_KNOWLEDGE_REPOSITORY_ID", value: "1" }, { name: "FRONT_REMEMBER", value: "off" }, { name: "FRONT_LEARN", value: "off" }, { name: "FRONT_LEARN_PULL", value: "off" }, { name: "FRONT_CLOSE_PULL", value: "off" }, { name: "FRONT_FEEDBACK", value: "off" }, { name: "FRONT_ERASE_ASK", value: "off" });
      }, ['env에 현관 env ["FRONT_HISTORY","ALERT_THREADS","FRONT_INPUT_VERSION","FRONT_FORGET","FRONT_REREAD","FRONT_BASE_LOOKUP","FRONT_PUBLICATION","FRONT_APPROVAL","FRONT_PULL_LOOKUP","FRONT_REVIEW","FRONT_KNOWLEDGE_LOOKUP","FRONT_KNOWLEDGE_REPOSITORY_ID","FRONT_REMEMBER","FRONT_LEARN","FRONT_LEARN_PULL","FRONT_CLOSE_PULL","FRONT_FEEDBACK","FRONT_ERASE_ASK"]가 있다']],
      ...(replies ? [] : [["운영에 답 키가 있음", on.docs, (docs: Doc[]) => { envCmOf(docs, c)!.obj.data.FRONT_HISTORY_REPLIES = "on"; }, ['표 밖 ["FRONT_HISTORY_REPLIES"]', `봇 env FRONT_HISTORY_REPLIES("on")가 ${c} 렌더에 있다`]] as [string, Doc[], (docs: Doc[]) => void, string[]]]),
    ];
    for (const [name, docs, mutate, want] of cases) {
      const input = structuredClone(docs);
      mutate(input);
      const got = check(input).map((v) => v.message);
      if (got.length !== want.length || !want.every((m) => got.some((g) => g.includes(m)))) bad.push(`${c} ${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got)}`);
    }
  }

  // root의 거절. YAML 글자 그대로 넣는다: 따옴표 없는 off는 Helm이 거짓으로 읽는다. 모두 켠 값에서 현관에 기대는 값만 끄고 시작한다. 하나라도 켜져 있으면
  // 현관을 끈 사례가 보려는 거절보다 그 값의 거절에 먼저 걸린다.
  const need = "는 cluster.olive.frontDoor가 true일 때만 켠다";
  // root를 바로 부르는 아래 시험들의 바탕: 현관은 켜고 거기에 기대는 값은 모두 끈다. 지금 값 파일에 기대면 현관을 끄는 되돌림 PR이 이 시험에서 막힌다.
  const doorOnly = (c: string) => mergeValues(oliveAllOn(c), { ...oliveOff("frontDoor"), frontDoor: true });
  for (const [i, [name, c, olive, want]] of ([
    ["앞말이 글", "vm", 'frontHistory: "false"', "cluster.olive.frontHistory는 true 또는 false다"],
    ["답이 글", "vm", 'frontHistoryReplies: "false"', "cluster.olive.frontHistoryReplies는 true 또는 false다"],
    ["경보 diagnose", "vm", "alertThreads: diagnose", 'cluster.olive.alertThreads는 따옴표를 붙인 "off" 또는 "post"다(지금 diagnose'],
    ["경보에 따옴표 없는 off", "vm", "alertThreads: off", 'cluster.olive.alertThreads는 따옴표를 붙인 "off" 또는 "post"다(지금 false, bool)'],
    ["판이 글", "prod", 'frontInputVersion: "2"', "cluster.olive.frontInputVersion은 따옴표 없는 1 또는 2다(지금 2, string)"],
    ["판 3", "vm", "frontInputVersion: 3", "cluster.olive.frontInputVersion은 따옴표 없는 1 또는 2다(지금 3"],
    ["잊기가 글", "prod", 'frontForget: "false"', "cluster.olive.frontForget은 true 또는 false다(지금 false, string)"],
    ["다시 읽기가 글", "prod", 'frontReread: "false"', "cluster.olive.frontReread는 true 또는 false다(지금 false, string)"],
    ["기준 조회 값이 글", "vm", 'frontBaseLookup: "false"', "cluster.olive.frontBaseLookup 값은 true 또는 false다(지금 false, string)"],
    ["게시 값이 글", "prod", 'frontPublication: "false"', "cluster.olive.frontPublication 값은 true 또는 false다(지금 false, string)"],
    ["승인 값이 글", "vm", 'frontApproval: "false"', "cluster.olive.frontApproval 값은 true 또는 false다(지금 false, string)"],
    ["PR 조회 값이 글", "prod", 'frontPullLookup: "false"', "cluster.olive.frontPullLookup 값은 true 또는 false다(지금 false, string)"],
    ["PR 리뷰 값이 글", "vm", 'frontReview: "false"', "cluster.olive.frontReview 값은 true 또는 false다(지금 false, string)"],
    ["지식 글 조회 값이 글", "prod", 'frontKnowledgeLookup: "false"', "cluster.olive.frontKnowledgeLookup 값은 true 또는 false다(지금 false, string)"],
    ["기억해 둬 값이 글", "vm", 'frontRemember: "false"', "cluster.olive.frontRemember 값은 true 또는 false다(지금 false, string)"],
    ["배우기 값이 글", "prod", 'frontLearn: "true"', "cluster.olive.frontLearn 값은 true 또는 false다(지금 true, string)"],
    ["아침 PR 값이 글", "vm", 'frontLearnPull: "true"', "cluster.olive.frontLearnPull 값은 true 또는 false다(지금 true, string)"],
    ["PR 닫기 값이 글", "prod", 'frontClosePull: "true"', "cluster.olive.frontClosePull 값은 true 또는 false다(지금 true, string)"],
    ["의견 값이 글", "vm", 'frontFeedback: "true"', "cluster.olive.frontFeedback 값은 true 또는 false다(지금 true, string)"],
    ["지우기 확인 값이 글", "prod", 'frontEraseAsk: "true"', "cluster.olive.frontEraseAsk 값은 true 또는 false다(지금 true, string)"],
    ["지식 저장소 번호가 글", "vm", 'frontKnowledgeRepositoryId: "1234567890"', 'cluster.olive.frontKnowledgeRepositoryId는 따옴표 없는 1~15자리 양의 정수이거나 빈 ""다(지금 "1234567890")'],
    ["지식 저장소 번호가 0", "prod", "frontKnowledgeRepositoryId: 0", '빈 ""다(지금 0)'],
    ["지식 저장소 번호가 음수", "vm", "frontKnowledgeRepositoryId: -5", '빈 ""다(지금 -5)'],
    ["지식 저장소 번호가 소수", "prod", "frontKnowledgeRepositoryId: 1.5", '빈 ""다(지금 1.5)'],
    ["번호 없이 지식 글 조회", "prod", 'frontKnowledgeLookup: true, frontKnowledgeRepositoryId: ""', "번호를 비우려면 frontKnowledgeLookup도 함께 끈다"],
    ["답만 켬", "vm", "frontHistory: false, frontHistoryReplies: true", "cluster.olive.frontHistoryReplies는 cluster.olive.frontHistory가 true일 때만 켠다"],
    ["운영의 답", "prod", "frontHistory: true, frontHistoryReplies: true", "cluster.olive.frontHistoryReplies는 시험 클러스터 vm에서만 켠다(지금 prod)"],
    ["앞말 없이 다시 읽기", "vm", "frontHistory: false, frontForget: true, frontReread: true", "cluster.olive.frontReread는 cluster.olive.frontHistory·frontForget이 모두 true일 때만 켠다(지금 false, true)"],
    ["잊기 없이 다시 읽기", "prod", "frontHistory: true, frontForget: false, frontReread: true", "cluster.olive.frontReread는 cluster.olive.frontHistory·frontForget이 모두 true일 때만 켠다(지금 true, false)"],
    ["현관 끔에 앞말", "vm", "frontDoor: false, frontHistory: true", need],
    ["현관 끔에 답", "vm", "frontDoor: false, frontHistoryReplies: true", need],
    ["현관 끔에 경보", "prod", "frontDoor: false, alertThreads: post", need],
    ["현관 끔에 판 2", "prod", "frontDoor: false, frontInputVersion: 2", need],
    ["현관 끔에 잊기", "prod", "frontDoor: false, frontForget: true", need],
    ["현관 끔에 다시 읽기", "prod", "frontDoor: false, frontReread: true", need],
    ["현관 끔에 기준 조회", "prod", "frontDoor: false, frontBaseLookup: true", "cluster.olive.frontBaseLookup 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 게시", "vm", "frontDoor: false, frontPublication: true", "cluster.olive.frontPublication 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 승인", "prod", "frontDoor: false, frontApproval: true", "cluster.olive.frontApproval 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 PR 조회", "vm", "frontDoor: false, frontPullLookup: true", "cluster.olive.frontPullLookup 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 PR 리뷰", "prod", "frontDoor: false, frontReview: true", "cluster.olive.frontReview 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 지식 글 조회", "vm", "frontDoor: false, frontKnowledgeLookup: true", "cluster.olive.frontKnowledgeLookup 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 기억해 둬", "prod", "frontDoor: false, frontRemember: true", "cluster.olive.frontRemember 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 배우기", "vm", "frontDoor: false, frontLearn: true", "cluster.olive.frontLearn 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 아침 PR", "prod", "frontDoor: false, frontLearnPull: true", "cluster.olive.frontLearnPull 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 PR 닫기", "vm", "frontDoor: false, frontClosePull: true", "cluster.olive.frontClosePull 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 의견", "prod", "frontDoor: false, frontFeedback: true", "cluster.olive.frontFeedback 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
    ["현관 끔에 지우기 확인", "vm", "frontDoor: false, frontEraseAsk: true", "cluster.olive.frontEraseAsk 값은 cluster.olive.frontDoor가 true일 때만 켠다"],
  ] as [string, string, string, string][]).entries()) {
    const files = [JSON.stringify(doorOnly(c)), `{${olive}}`].map((text, n) => {
      const vfile = join(dir, `root-${i}-${n}.yaml`);
      writeFileSync(vfile, `cluster:\n  olive: ${text}\n`);
      return vfile;
    });
    const r = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, ...files]);
    if (r.ok || !r.out.includes(want)) bad.push(`root 거절 ${name}: 렌더가 "${want}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }

  // 앞말과 잊기만 켠 값에서 다시 읽기는 꺼진 채다. 모두 끈 값과 모두 켠 값만 보면, root가 다시 읽기 대신 그 둘을 보고 넘겨도 드러나지 않는다.
  for (const c of ["prod", "vm"]) {
    const vfile = join(dir, `root-${c}-reread-off.json`);
    writeFileSync(vfile, JSON.stringify({ cluster: { olive: { ...doorOnly(c), frontHistory: true, frontForget: true } } }));
    const r = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, vfile]);
    const passed = r.ok && /^\s*forget: true$/m.test(r.out) && !/^\s*reread:/m.test(r.out);
    if (!passed) bad.push(`root 다시 읽기만 끔 ${c}: ${r.ok ? "olive Application이 forget을 넘기지 않거나 reread를 넘긴다" : r.out.trim().slice(0, 300)}`);
  }

  // GitHub 스위치는 하나만 켜도 그 하나만 넘어간다. 모두 끈 값과 모두 켠 값만 보면, root가 다른 스위치를 보고 넘겨도 드러나지 않는다.
  const github = { frontBaseLookup: "baseLookup", frontPublication: "publication", frontApproval: "approval", frontPullLookup: "pullLookup", frontReview: "review", frontKnowledgeLookup: "knowledgeLookup" };
  for (const c of ["prod", "vm"]) {
    for (const [name, key] of Object.entries(github)) {
      const vfile = join(dir, `root-${c}-${name}.json`);
      writeFileSync(vfile, JSON.stringify({ cluster: { olive: { ...doorOnly(c), [name]: true } } }));
      const r = helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, vfile]);
      const app = r.ok ? parseAll(r.out).find((d: any) => d?.kind === "Application" && d.metadata?.name === "olive") : undefined;
      const passed = Object.fromEntries(Object.entries(app?.spec.source.helm.valuesObject.frontDoor ?? {}).filter(([k]) => Object.values(github).includes(k)));
      if (!same(passed, { [key]: true })) bad.push(`root ${name}만 켬 ${c}: olive Application이 넘긴 GitHub 스위치가 ${r.ok ? show(passed) : r.out.trim().slice(0, 300)}다(기대 ${show({ [key]: true })})`);
    }
  }

  // 값 파일에 판이 없으면 판 1이다. root가 넘기는 값이 없어야 차트 기본값(끔)이 남는다.
  for (const c of ["prod", "vm"]) {
    const text = readText(`platform/root/values-${c}.yaml`);
    const without = text.replace(/^    frontInputVersion: .*\n/m, "");
    const vfile = join(dir, `root-${c}-no-version.yaml`);
    writeFileSync(vfile, without);
    const r = helmTemplate(`root-${c}`, "platform/root", "argocd", [vfile]);
    if (without === text || !r.ok || /^\s*inputVersion:/m.test(r.out)) bad.push(`root 판 없음 ${c}: ${without === text ? "값 파일에 frontInputVersion 줄이 없다" : r.ok ? "olive Application이 inputVersion을 넘긴다" : r.out.trim().slice(0, 300)}`);
  }
  return bad;
}

// olive-role-profile의 음성 사례와, 역할 프로필·배정 값을 경계 표(olive-executor-split)와 감독 표(olive-supervisor-env)가 잡는지.
// 지금 입력의 문서를 고친 사본에 allChecks를 걸어 기대한 위반만 나는지 본다(원인 하나에 진단 하나). 대부분 차트 ci 렌더(ci/enabled.yaml)의
// 문서를 고치고, 판이 없는 운영 값과 클러스터 값의 역할 이미지는 켠 root 렌더(운영·vm)의 문서를 고친다.
function roleProfileTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const flat = flatInput(base);
  const S = "olive-executor-split";
  const E = "olive-supervisor-env";
  const P = ROLE_PROFILE_RULE;
  const chartDoc = (i: OliveInput, kind: string, ns: string, name: string) =>
    // 아래 기대 문구는 실행기가 둘인 렌더의 것이다. 작성이나 리뷰 실행기까지 켠 렌더는 역할이 더 많아 뺀다.
    Object.values(i.charts).flat().find((d) => ![CI_AUTHOR, CI_REVIEWER].includes(d.origin) && d.obj.kind === kind && nsOf(d) === ns && d.obj.metadata?.name === name);
  const forcedDoc = (i: OliveInput, cluster: string, ns: string, name: string) =>
    (i.deployed[FORCED] ?? []).find((d) => sourceOf(d.origin).cluster === cluster && d.obj.kind === "Deployment" && nsOf(d) === ns && d.obj.metadata?.name === name);
  const readerCm = (i: OliveInput) => chartDoc(i, "ConfigMap", "olive-reader", PROFILE_CONFIGMAP)!.obj;
  const readerPod = (i: OliveInput) => podSpec(chartDoc(i, "Deployment", "olive-reader", "executor")!.obj);
  const ctr = (pod: any, name: string) => pod.containers.find((c: any) => c.name === name);
  const supCtr = (i: OliveInput) => podSpec(chartDoc(i, "Deployment", "olive-control", "supervisor")!.obj).containers[0];
  const setEnv = (c: any, name: string, value: string) => (c.env.find((e: any) => e.name === name).value = value);
  const dropEnv = (c: any, name: string) => (c.env = c.env.filter((e: any) => e.name !== name));
  const profile = (i: OliveInput, change: (p: any) => void) => {
    const cm = readerCm(i);
    const p = JSON.parse(cm.data[PROFILE_KEY]);
    change(p);
    cm.data[PROFILE_KEY] = JSON.stringify(sortKeys(p));
  };
  const revisions = (i: OliveInput, value: string) => setEnv(supCtr(i), "OLIVE_PROFILE_REVISIONS", value);
  const cases: [string, (i: OliveInput) => void, [string, string][]][] = [
    ["지금", () => {}, []],
    ["OLIVE_PROFILE_FILE이 다른 파일", (i) => setEnv(ctr(readerPod(i), "executor"), "OLIVE_PROFILE_FILE", "/run/olive/profile/other.json"), [[S, 'OLIVE_PROFILE_FILE(["/run/olive/profile/other.json"])이 표의 /run/olive/profile/profile.json']]],
    ["OLIVE_PROFILE_FILE 없음", (i) => dropEnv(ctr(readerPod(i), "executor"), "OLIVE_PROFILE_FILE"), [[S, "OLIVE_PROFILE_FILE([])이 표의"]]],
    ["프로필을 역할 컨테이너에도", (i) => ctr(readerPod(i), "role").volumeMounts.push({ name: PROFILE_VOLUME, mountPath: PROFILE_DIR, readOnly: true }), [[S, "profile을 role에 붙이지 않는다(표 밖의 볼륨이다"]]],
    ["제어에 프로필 마운트 없음", (i) => { const c = ctr(readerPod(i), "executor"); c.volumeMounts = c.volumeMounts.filter((m: any) => m.name !== PROFILE_VOLUME); }, [[S, "profile을 executor에 붙이지 않았다"]]],
    ["프로필 마운트 쓰기 가능", (i) => { ctr(readerPod(i), "executor").volumeMounts.find((m: any) => m.name === PROFILE_VOLUME).readOnly = false; }, [[S, "profile을 readOnly: true로 붙이지 않았다(executor)"]]],
    ["프로필 볼륨이 다른 ConfigMap", (i) => { readerPod(i).volumes.find((v: any) => v.name === PROFILE_VOLUME).configMap.name = "olive-trust"; }, [[S, "볼륨 profile이 표의 ConfigMap olive-role-profile의 키 profile.json 하나가 아니다"]]],
    ["프로필 볼륨 모드 0644", (i) => { readerPod(i).volumes.find((v: any) => v.name === PROFILE_VOLUME).configMap.defaultMode = 420; }, [[S, "볼륨 profile의 파일 profile.json 유효 모드 0644"]]],
    ["vm 켠 root 렌더의 역할 이미지가 클러스터 값이 아님", (i) => { ctr(podSpec(forcedDoc(i, "vm", "olive-reader", "executor")!.obj), "role").image = `example.invalid/olive-role-isolated-reader@sha256:${"1".repeat(64)}`; }, [[S, "가 대상 reader의 역할 isolated_reader 이미지(docker.io/library/debian@sha256:"]]],
    ["프로필 ConfigMap 없음", (i) => { for (const k of Object.keys(i.charts)) i.charts[k] = i.charts[k].filter((d) => !(d.origin === CI_ENABLED && d.obj.kind === "ConfigMap" && nsOf(d) === "olive-reader" && d.obj.metadata?.name === PROFILE_CONFIGMAP)); }, [[P, "대상 reader의 ConfigMap olive-reader/olive-role-profile가 0개다"]]],
    ["프로필 data에 다른 키", (i) => { readerCm(i).data.extra = "x"; }, [[P, "data가 profile.json 하나가 아니다"]]],
    ["프로필이 JSON 아님", (i) => { readerCm(i).data[PROFILE_KEY] = "not json"; }, [[P, "profile.json가 JSON이 아니다"]]],
    ["프로필 칸 더함", (i) => profile(i, (p) => (p.image = "x")), [[P, "칸이 argv·credentialEnv·cwd·env·program·revision·role 일곱 그대로가 아니다"]]],
    ["프로필 role이 다른 역할", (i) => profile(i, (p) => (p.role = "diagnosis")), [[P, 'role("diagnosis")이 그 실행기의 OLIVE_ROLE("isolated_reader")이 아니다']]],
    ["프로필 revision 꼴", (i) => profile(i, (p) => (p.revision = "-lead")), [[P, 'revision("-lead")이 계약 v1 revision 꼴이 아니다']]],
    ["프로필 program 상대 경로", (i) => profile(i, (p) => (p.program = "ci/role-program")), [[P, 'program("ci/role-program")가 절대 경로가 아니다']]],
    ["프로필 argv가 글 목록 아님", (i) => profile(i, (p) => (p.argv = [1])), [[P, "argv([1])가 글 목록이 아니다"]]],
    ["프로필 argv 257개", (i) => profile(i, (p) => (p.argv = Array(257).fill("a"))), [[P, "argv가 257개다"]]],
    ["프로필 env 이름 꼴", (i) => profile(i, (p) => (p.env = { lower: "x" })), [[P, "env 이름 lower가"]]],
    ["프로필 env에 자격 이름", (i) => profile(i, (p) => (p.env = { CI_CREDENTIAL: "x" })), [[P, "env에 자격 이름 CI_CREDENTIAL가 있다"]]],
    ["프로필 credentialEnv 꼴", (i) => profile(i, (p) => (p.credentialEnv = "ci-cred")), [[P, 'credentialEnv("ci-cred")가']]],
    ["프로필 argv에 NUL", (i) => profile(i, (p) => (p.argv = ["a\u0000b"])), [[P, "NUL이 있다"]]],
    ["읽기 실행기 revision만 올림", (i) => profile(i, (p) => (p.revision = "ci-profile-2")), [[P, 'OLIVE_PROFILE_REVISIONS의 isolated_reader("ci-profile")이 실행기 reader 프로필의 revision("ci-profile-2")과 다르다']]],
    ["역할마다 다른 revision(두 쪽은 맞음)", (i) => { profile(i, (p) => (p.revision = "ci-profile-2")); revisions(i, '{"diagnosis":"ci-profile","isolated_reader":"ci-profile-2"}'); }, [[P, "역할 프로필 revision이 역할마다 다르다"]]],
    ["감독 기대값에 거듭된 칸", (i) => revisions(i, '{"diagnosis":"bad value","diagnosis":"ci-profile","isolated_reader":"ci-profile"}'), [[P, "거듭된 칸이 있다"]]],
    ["감독 기대값 칸이 대상 id", (i) => revisions(i, '{"diagnosis":"ci-profile","reader":"ci-profile"}'), [[P, "reader은 v1 역할 이름이 아니다"]]],
    ["감독 기대값이 JSON 아님", (i) => revisions(i, "diagnosis=ci-profile"), [[P, "를 감독이 받지 않는다: JSON이 아니다"]]],
    ["감독 기대값이 배열", (i) => revisions(i, '["ci-profile"]'), [[P, "를 감독이 받지 않는다: JSON 객체가 아니다"]]],
    ["감독 기대값 revision 꼴", (i) => revisions(i, '{"diagnosis":"a b","isolated_reader":"ci-profile"}'), [[P, '역할 diagnosis의 값("a b")이 계약 v1 revision 꼴이 아니다']]],
    ["감독 기대값에 실행기 없는 역할", (i) => revisions(i, '{"code_author":"ci-profile","diagnosis":"ci-profile","isolated_reader":"ci-profile"}'), [[P, "OLIVE_PROFILE_REVISIONS의 역할(code_author·diagnosis·isolated_reader)이 실행기들의 OLIVE_ROLE(diagnosis·isolated_reader)과 다르다"]]],
    ["감독 기대값에 역할 빠짐", (i) => revisions(i, '{"diagnosis":"ci-profile"}'), [[P, "OLIVE_PROFILE_REVISIONS의 역할(diagnosis)이 실행기들의 OLIVE_ROLE(diagnosis·isolated_reader)과 다르다"]]],
    ["감독 기대값 env 없음", (i) => dropEnv(supCtr(i), "OLIVE_PROFILE_REVISIONS"), [[E, '빠짐 ["OLIVE_PROFILE_REVISIONS"], 표 밖 []']]],
    ["감독 기대값 env 두 번", (i) => supCtr(i).env.push({ name: "OLIVE_PROFILE_REVISIONS", value: "{}" }), [[E, "env OLIVE_PROFILE_REVISIONS가 2번 있다"]]],
    ["계정 별칭 env 없음", (i) => dropEnv(supCtr(i), "OLIVE_ACCOUNT_NAME"), [[E, '빠짐 ["OLIVE_ACCOUNT_NAME"], 표 밖 []']]],
    ["계정 별칭 env가 다른 이름", (i) => setEnv(supCtr(i), "OLIVE_ACCOUNT_NAME", "other-account"), [[E, 'env OLIVE_ACCOUNT_NAME("other-account")이 표의 값 "ci-account"과 다르다']]],
    ["계정 판 env 없음(값은 있음)", (i) => dropEnv(supCtr(i), "OLIVE_ACCOUNT_REVISION"), [[E, '빠짐 ["OLIVE_ACCOUNT_REVISION"], 표 밖 []']]],
    ["계정 판 env가 다른 값", (i) => setEnv(supCtr(i), "OLIVE_ACCOUNT_REVISION", "acct-other"), [[E, 'env OLIVE_ACCOUNT_REVISION("acct-other")이 표의 값 "ci-account-rev"과 다르다']]],
    // 판이 없는 운영 값은 켠 root 렌더에서 RENDER_FILL의 판으로 채워진다. 표도 같은 채움을 읽어 다른 판 env를 거절하는지 본다.
    // 운영 값에 판이 있으면 렌더와 표가 그 판을 쓰므로, olive Application의 판을 먼저 지워 빈 판 전제를 만든다.
    ["판이 없는 운영 켠 root 렌더에 다른 판 env", (i) => {
      const app = argoApps(i.deployed[FORCED] ?? []).find((a) => sourceOf(a.origin).cluster === "prod" && effectiveSources(a.obj.spec).some((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
      const src = app && effectiveSources(app.obj.spec).find((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART);
      if (!src) throw new Error("운영 켠 root 렌더에 olive Application이 없다");
      unsetPath(src, "helm.valuesObject.supervisor.account.revision");
      setEnv(podSpec(forcedDoc(i, "prod", "olive-control", "supervisor")!.obj).containers[0], "OLIVE_ACCOUNT_REVISION", "acct-1");
    }, [[E, 'env OLIVE_ACCOUNT_REVISION("acct-1")이 표의 값 "ci-account-rev"과 다르다']]],
  ];
  for (const [name, mutate, want] of cases) {
    const input = structuredClone(flat);
    try {
      mutate(input);
    } catch (error) {
      bad.push(`${name}: 고칠 문서를 찾지 못했다(${String(error)})`);
      continue;
    }
    const got = allChecks(input);
    const ok = got.length === want.length && want.every(([r, m], k) => got[k].rule === r && got[k].message.includes(m));
    if (!ok) bad.push(`${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  return bad;
}

// olive-supervisor-admin의 음성 사례와, 관리 소켓의 /tmp 조건을 olive-supervisor-env의 표가 잡는지. 차트 ci 렌더의 감독 하나만 고친다.
function supervisorAdminTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const flat = flatInput(base);
  const A = OLIVE_ADMIN_RULE;
  const E = "olive-supervisor-env";
  const cases: [string, (c: any, pod: any) => void, [string, string][]][] = [
    ["지금", () => {}, []],
    ["셸로 감싼 command", (c) => (c.command = ["sh", "-c", "umask 000; exec bun src/main/supervisor.ts"]), [[A, "command·args"]]],
    ["args 추가", (c) => (c.args = ["--debug"]), [[A, "command·args"]]],
    ["컨테이너 runAsUser가 파드와 다름", (c) => (c.securityContext = { ...c.securityContext, runAsUser: 1000 }), [[A, "컨테이너 securityContext.runAsUser(1000)"]]],
    ["파드 runAsGroup 없음", (_c, pod) => delete pod.securityContext.runAsGroup, [[A, "파드 securityContext.runAsGroup"]]],
    ["/tmp 읽기 전용", (c) => (c.volumeMounts.find((m: any) => m.name === "tmp").readOnly = true), [[E, "마운트가 감독 표와 다르다"]]],
    ["/tmp 볼륨이 emptyDir 아님", (_c, pod) => (pod.volumes = pod.volumes.map((v: any) => (v.name === "tmp" ? { name: "tmp", configMap: { name: "x" } } : v))), [[E, "볼륨 tmp"]]],
  ];
  for (const [name, mutate, want] of cases) {
    const input = structuredClone(flat);
    const sup = Object.values(input.charts).flat().find((d) => d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor");
    const pod = podSpec(sup?.obj ?? {});
    if (!pod?.containers?.[0]) {
      bad.push(`${name}: 차트 ci 렌더의 감독을 찾지 못했다`);
      continue;
    }
    mutate(pod.containers[0], pod);
    const got = allChecks(input);
    const ok = got.length === want.length && want.every(([r, m], i) => got[i].rule === r && got[i].message.includes(m));
    if (!ok) bad.push(`${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  return bad;
}

// checkContainerLimits가 한도 빠진 컨테이너 하나를 그 자리(출처, 네임스페이스, 컨테이너)로 잡고 다른 차트의 파드에는 울리지 않는지.
function containerLimitsTests(base: OliveInput): string[] {
  const bad: string[] = [];
  type Seat = [origin: string, kind: string, ns: string, name: string, container: string];
  const cluster = clusterNames()[0];
  const forced = `olive[${cluster}]:${OLIVE_CHART}`;
  // 값을 바꿀 컨테이너의 limits를 고친다. 그 자리가 없으면 false다.
  const setLimits = (docs: Doc[], [origin, kind, ns, name, container]: Seat, limits: unknown): boolean => {
    const spec = podSpec(docs.find((d) => d.origin === origin && d.obj.kind === kind && nsOf(d) === ns && d.obj.metadata?.name === name)?.obj ?? {});
    const c = [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])].find((x: any) => x?.name === container);
    if (!c) return false;
    c.resources = { ...c.resources, limits };
    return true;
  };
  const ci = (i: OliveInput) => i.charts[OLIVE_CHART];
  const cases: [string, (i: OliveInput) => Doc[], Seat, unknown, string | undefined][] = [
    ["출구 프록시의 cpu 빠짐", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { memory: "128Mi" }, "limits.cpu가"],
    ["켜지 않은 읽기 출구 프록시의 cpu 빠짐", ci, ["chart:olive/ci/reader.yaml", "Deployment", "olive-reader-egress", "reader-egress", "envoy"], { memory: "128Mi" }, "limits.cpu가"],
    ["CronJob init의 cpu 빠짐", ci, [CI_LEDGER_COPY, "CronJob", LEDGER_COPY_NS, LEDGER_COPY_NAME, "wait-supervisor"], { memory: "128Mi" }, "limits.cpu가"],
    ["실제 값 렌더의 init 한도가 통째로 빠짐", (i) => i.deployed[FORCED], [forced, "Deployment", "olive-control", "supervisor", "result-dir"], undefined, "limits.cpu·limits.memory가"],
    ["memory 빠짐", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: "200m" }, "limits.memory가"],
    ["cpu가 0", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: "0", memory: "128Mi" }, "limits.cpu가"],
    ["cpu가 음수", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: "-1", memory: "128Mi" }, "limits.cpu가"],
    ["memory가 단위 붙은 0", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: "200m", memory: "0.0Gi" }, "limits.memory가"],
    ["memory의 모르는 단위", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: "200m", memory: "128MB" }, "limits.memory가"],
    ["정수부 없는 cpu와 소수 memory", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: ".5", memory: "0.25Gi" }, undefined],
    ["지수 cpu와 부호 붙은 memory", ci, [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { cpu: "5e-1", memory: "+1.Gi" }, undefined],
    ["다른 차트의 파드", (i) => i.deployed[FORCED], [`sandbox[${cluster}]:${SANDBOX_CHART}`, "Deployment", SANDBOX_PROXY_NS, SANDBOX_PROXY_NAME, "envoy"], undefined, undefined],
  ];
  const clean = checkContainerLimits(base);
  if (clean.length > 0) bad.push(`대조 렌더가 걸렸다: ${clean.map(fmt).join("; ")}`);
  for (const [name, docs, seat, limits, match] of cases) {
    const input = structuredClone(base);
    if (!setLimits(docs(input), seat, limits)) {
      bad.push(`${name}: 고칠 컨테이너(${seat.join(" ")})가 렌더에 없다`);
      continue;
    }
    const got = checkContainerLimits(input);
    const [origin, kind, ns, doc, container] = seat;
    const where = `${origin} ${kind}/${ns}/${doc} container ${container}`;
    const ok = match === undefined ? got.length === 0 : got.length === 1 && got[0].rule === CONTAINER_LIMITS_RULE && got[0].where === where && got[0].message.startsWith(match);
    if (!ok) bad.push(`${name}: 기대 ${match === undefined ? "위반 없음" : `${where}의 "${match}" 하나`}, 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  // 단계가 부르는 진입점이 이 검사를 부르는지. 이 대조 입력은 진입점의 다른 규칙에 걸릴 수 있어 이 규칙의 위반만 본다.
  const wired = structuredClone(base);
  setLimits(ci(wired), [CI_ENABLED, "Deployment", "olive-egress", "egress-proxy", "envoy"], { memory: "128Mi" });
  const hits = checkOliveTargets(wired, () => []).filter((v) => v.rule === CONTAINER_LIMITS_RULE);
  if (hits.length !== 1 || hits[0].where !== `${CI_ENABLED} Deployment/olive-egress/egress-proxy container envoy`) bad.push(`checkOliveTargets로 본 출구 프록시의 cpu 빠짐: 기대 위반 하나, 실제 ${JSON.stringify(hits.map(fmt))}`);
  const none = checkContainerLimits({ charts: {}, deployed: {} });
  if (none.length !== 1 || none[0].message !== "검사한 컨테이너가 0개다") bad.push(`문서가 없는 입력이 지나갔다: ${JSON.stringify(none.map(fmt))}`);
  return bad;
}

// 감독 파드의 결과 폴더 init(result-dir)을 olive-supervisor-env의 init 표가 잡는지. 차트 ci 렌더의 감독 하나만 고친다.
// 바꾼 칸마다 그 표의 위반 하나만 나와야 한다(다른 규칙이 함께 걸리면 원인 하나에 진단 하나가 깨진다).
function supervisorInitTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const flat = flatInput(base);
  const E = "olive-supervisor-env";
  const sc = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
  const initOf = (pod: any) => pod.initContainers.find((c: any) => c?.name === SUP_INIT_CONTAINER);
  const cases: [string, (init: any, pod: any) => void, [string, string][]][] = [
    ["지금", () => {}, []],
    ["init 빠짐", (_i, pod) => delete pod.initContainers, [[E, "감독 파드 구성"]]],
    ["init 이름 다름", (i) => (i.name = "results"), [[E, "감독 파드 구성"]]],
    ["두 번째 init", (i, pod) => pod.initContainers.push({ ...structuredClone(i), name: "second" }), [[E, "감독 파드 구성"]]],
    ["임시 컨테이너", (_i, pod) => (pod.ephemeralContainers = [{ name: "debug", image: "x", securityContext: sc }]), [[E, "감독 파드 구성"]]],
    ["이미지 다름", (i) => (i.image = `ghcr.io/ukyi-app/olive@sha256:${"1".repeat(64)}`), [[E, "이미지"]]],
    ["command 다름", (i) => (i.command = ["bun", "-e", "require('fs').mkdirSync('/var/lib/olive/results')"]), [[E, "command"]]],
    ["args 추가", (i) => (i.args = ["--x"]), [[E, "표 밖 칸"]]],
    ["restartPolicy Always(상시 실행 init)", (i) => (i.restartPolicy = "Always"), [[E, "표 밖 칸"]]],
    ["envFrom Secret", (i) => (i.envFrom = [{ secretRef: { name: "olive-registry" } }]), [[E, "표 밖 칸"]]],
    ["env 값이 감독의 결과 경로", (i) => (i.env[0].value = SUP_RESULT_DIR), [[E, "env OLIVE_RESULT_DIR"]]],
    ["env 값이 장부 뿌리", (i) => (i.env[0].value = SUP_LEDGER_DIR), [[E, "env OLIVE_RESULT_DIR"]]],
    ["env 둘", (i) => i.env.push({ name: "OLIVE_LEDGER_DIR", value: SUP_LEDGER_DIR }), [[E, "env"]]],
    ["env 없음", (i) => delete i.env, [[E, "env"]]],
    ["env valueFrom Secret", (i) => (i.env[0] = { name: "OLIVE_RESULT_DIR", valueFrom: { secretKeyRef: { name: "olive-registry", key: "k" } } }), [[E, "env OLIVE_RESULT_DIR"]]],
    ["마운트 subPath", (i) => (i.volumeMounts[0].subPath = SUP_RESULT_SUBPATH), [[E, "init 마운트"]]],
    ["마운트 읽기 전용", (i) => (i.volumeMounts[0].readOnly = true), [[E, "init 마운트"]]],
    ["마운트 자리 다름", (i) => (i.volumeMounts[0].mountPath = SUP_RESULT_DIR), [[E, "init 마운트"]]],
    ["Secret 마운트", (i) => i.volumeMounts.push({ name: "registry", mountPath: "/run/olive/registry", readOnly: true }), [[E, "init 마운트"]]],
    ["/tmp 마운트", (i) => i.volumeMounts.push({ name: "tmp", mountPath: "/tmp" }), [[E, "init 마운트"]]],
    ["마운트 subPathExpr", (i) => (i.volumeMounts[0].subPathExpr = "$(X)"), [[E, "init 마운트"]]],
    ["uid를 컨테이너에서 바꿈", (i) => (i.securityContext = { ...i.securityContext, runAsUser: 1000 }), [[E, "securityContext"]]],
    ["limits가 감독보다 큼", (i) => (i.resources = { ...i.resources, limits: { cpu: "1", memory: "768Mi" } }), [[E, "resources"]]],
  ];
  for (const [name, mutate, want] of cases) {
    const input = structuredClone(flat);
    const sup = Object.values(input.charts).flat().find((d) => d.obj.kind === "Deployment" && nsOf(d) === "olive-control" && d.obj.metadata?.name === "supervisor");
    const pod = podSpec(sup?.obj ?? {});
    const init = pod?.initContainers ? initOf(pod) : undefined;
    if (!init) {
      bad.push(`${name}: 차트 ci 렌더의 감독 init ${SUP_INIT_CONTAINER}를 찾지 못했다`);
      continue;
    }
    mutate(init, pod);
    const got = allChecks(input);
    const ok = got.length === want.length && want.every(([r, m], i) => got[i].rule === r && got[i].message.includes(m));
    if (!ok) bad.push(`${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  return bad;
}

// 작업자 실행기 스위치(cluster.olive.workerExecutors → 차트 workerExecutors.enabled). 운영에 런북 olive-prod.md 3.2(M1)·3.4(M2)의 칸을
// 덧씌운 root 렌더에서 그 값만 바꿔 본다. 단계 칸을 직접 넣는 이유: 실제 운영 값 파일을 쓰면 M1·M2 값 PR이 병합되는 날 기대값이 달라져
// 정상 PR의 필수 검사가 멈춘다.
//   끔: 역할 이미지·프로필을 채우지 않아도 렌더되고, 운영의 olive Application과 platform/olive 문서 어디에도 실행기 대상의 네임스페이스 이름과
//     효과 키 store 이름이 없다(리소스, 정책, 승인 규칙, 신뢰 묶음, replicas 예외, 감독 env 모두). 감독 OLIVE_TARGETS는 M1 [], M2 세션 줄 하나,
//     OLIVE_PROFILE_REVISIONS는 {}다. 감독 허용 정책은 M1에 없고(받을 ns가 없다) M2에는 세션 ns 하나만 받는다.
//   켬: 실행기 대상마다 Namespace와 Deployment, 효과 서명 키 ExternalSecret, 그 replicas 예외가 있다(끔의 0건이 다른 이유로 생긴 것이 아님을 보인다).
//   목록([diagnosis]): 적은 대상은 켬과 같고, 적지 않은 대상은 끔과 같다. 적지 않은 대상의 역할 이미지·프로필은 채우지 않고 렌더한다.
//     그 렌더도 올리브 검사 전체에서 위반 0건이고, 적지 않은 실행기를 노리는 변이가 걸린다(workerPartialMutationTests).
//   끔 렌더를 단계마다 올리브 검사 전체에 넣어 위반 0건을 보고, 끈 실행기 ns와 끈 세션 ns를 노리는 변이(감독 store 조건 삭제, 남은 세션 store,
//   다른 출처의 ExternalSecret, 감독에 남은 끈 실행기의 프로필 칸)가 각각 걸리는지 본다.
// 끔·켬 모두 다른 클러스터의 렌더는 지금 켠 root 렌더(FORCED)와 같다(클러스터 값이 그 클러스터에만 닿는다).
const CI_SIGNING_PEM = "-----BEGIN PUBLIC KEY-----\nci-placeholder\n-----END PUBLIC KEY-----\n";
const PROD_STAGE_M1 = {
  enabled: true,
  pki: { enabled: true, generations: [1], activeGeneration: 1 },
  registryEnvironment: "prod",
  supervisorSigningPublicKeyPem: CI_SIGNING_PEM,
  sessionEgress: false,
  session: false,
  sessionBody: false,
  sessionTarget: false,
  ledgerCopy: false,
  ...oliveOff("frontDoor", "observationRelay"),
};
const PROD_STAGES: [string, Record<string, unknown>][] = [
  ["M1", PROD_STAGE_M1],
  ["M2", { ...PROD_STAGE_M1, trustBundlePem: CI_TRUST_PEM, sessionEgress: true, session: true, sessionBody: true, sessionTarget: true }],
  // 런북 3.4 되돌리기: 세션 스위치 넷만 끄고 신뢰 묶음은 남긴다(그래도 렌더된다).
  ["M2 세션 다시 끔", { ...PROD_STAGE_M1, trustBundlePem: CI_TRUST_PEM }],
  // 런북 3.4절 장부 사본: M2에 사본 스위치를 더한 조합. 감독 정책이 세션 ns와 사본 ns를 함께 받는다.
  ["M2+장부 사본", { ...PROD_STAGE_M1, trustBundlePem: CI_TRUST_PEM, sessionEgress: true, session: true, sessionBody: true, sessionTarget: true, ledgerCopy: true }],
];
// 단계별 감독 정책이 받는 ns(supervisorPolicyContract의 clients). 켠 실행기의 ns를, 세션을 켠 단계는 세션 ns를, 사본을 켠 단계는 사본 ns를 받는다.
const stageClients = (workersOn: Target[], session: boolean, ledger: boolean) => [
  ...workersOn.map((t) => t.namespace),
  ...(session ? ["olive-session"] : []),
  ...(ledger ? [LEDGER_COPY_NS] : []),
];
// 스위치 값과 그 값이 켜는 대상 id, 채우지 않을 역할, 감독이 기대하는 프로필 revision.
const WORKER_SWITCHES: { value: boolean | string[]; ids: string[]; noFill: string[]; revisions: string }[] = [
  { value: true, ids: ["diagnosis", "reader"], noFill: [], revisions: '{"diagnosis":"ci-profile","isolated_reader":"ci-profile"}' },
  { value: ["diagnosis"], ids: ["diagnosis"], noFill: ["isolated_reader"], revisions: '{"diagnosis":"ci-profile"}' },
  { value: false, ids: [], noFill: ["diagnosis", "isolated_reader"], revisions: "{}" },
];
function workerExecutorTests(base: OliveInput, stages = PROD_STAGES): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const workers = targets.filter((t) => t.kind === EXECUTOR_KIND && t.declaredBy === OLIVE_CHART && !switchOf(t));
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (workers.length === 0 || !sup) return [`${OLIVE_TARGETS_FILE}에 platform/olive의 감독 줄이나 작업자 실행기 줄이 없다(이 시험의 전제)`];
  // 실행기를 더하면 WORKER_SWITCHES의 "모두"도 함께 는다. 어긋나면 아래 켬 기대가 새 실행기를 빠뜨린다.
  if (!same(workers.map((t) => t.id), WORKER_SWITCHES[0].ids)) return [`작업자 실행기 줄(${workers.map((t) => t.id).join("·")})이 WORKER_SWITCHES의 모두 켬(${WORKER_SWITCHES[0].ids.join("·")})과 다르다(이 시험의 전제)`];
  const key = (d: Doc) => JSON.stringify(sortKeys({ origin: d.origin, ns: d.ns ?? null, obj: d.obj }));
  const others = (docs: Doc[]) => docs.filter((d) => sourceOf(d.origin).cluster !== "prod").map(key).sort();
  const forcedOthers = others(base.deployed[FORCED] ?? []);
  for (const [stage, olive] of stages) {
    const session = olive.sessionTarget === true;
    const ledger = olive.ledgerCopy === true;
    // 켬을 먼저 렌더한다. 끈 렌더와 목록 렌더의 변이 시험이 켠 렌더의 실행기 문서를 옮겨 넣는다.
    let onProd: Doc[] = [];
    let onDocs: Doc[] = [];
    for (const { value, ids, noFill, revisions } of WORKER_SWITCHES) {
      const tag = `운영 ${stage} + workerExecutors ${JSON.stringify(value)}`;
      const on = workers.filter((t) => ids.includes(t.id));
      const off = workers.filter((t) => !ids.includes(t.id));
      const fill = renderFill() as Record<string, any>;
      for (const role of noFill) {
        delete fill[OLIVE_CHART].roleImages[role];
        delete fill[OLIVE_CHART].roleProfiles[role];
      }
      // restore.externalSecrets를 적는다: 운영 값 파일이 복구 중(false)이어도 이 시험은 감독 store가 있는 렌더를 본다(복구 스위치는 따로 검사한다).
      const overlay = { certManagerApproverPolicy: { enabled: true }, cluster: { certManagerApproverPolicy: { enabled: true }, restore: { externalSecrets: true }, olive: { ...olive, workerExecutors: value } } };
      const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { prod: overlay }, fill });
      if (r.violations.length > 0) {
        bad.push(`${tag} 렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`);
        continue;
      }
      if (JSON.stringify(others(r.docs)) !== JSON.stringify(forcedOthers)) bad.push(`${tag}: 운영 밖 렌더가 켠 root 렌더와 다르다`);
      const prod = expand(r.docs).filter((d) => sourceOf(d.origin).cluster === "prod");
      const selectors = checkLabelSelectors(prod);
      if (selectors.length > 0) bad.push(`${tag}: Kubernetes가 거절하는 선택자가 있다: ${selectors.map(fmt).join("; ")}`);
      const app = argoApps(prod).find((a) => effectiveSources(a.obj.spec).some((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
      if (!app) {
        bad.push(`${tag}: 운영 olive Application이 없다`);
        continue;
      }
      const supDep = prod.find((d) => d.obj.kind === "Deployment" && sourceOf(d.origin).path === OLIVE_CHART && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
      const supEnv = (name: string) => plainOne(envOf((podSpec(supDep?.obj)?.containers ?? []).find((c: any) => c?.name === SUPERVISOR_CONTAINER), name));
      let rows: unknown;
      try {
        rows = JSON.parse(supEnv("OLIVE_TARGETS") ?? "null");
      } catch (e) {
        bad.push(`${tag}: 감독 OLIVE_TARGETS(${show(supEnv("OLIVE_TARGETS"))})가 JSON이 아니다: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const wantRows = [...SUP_TARGET_ROWS.filter((r) => ids.includes(r.target)), ...(session ? [SUP_SESSION_ROW] : [])];
      if (!same(rows, wantRows)) bad.push(`${tag}: 감독 OLIVE_TARGETS가 ${show(rows)}다(기대 ${show(wantRows)})`);
      const exceptions: any[] = app.obj.spec?.ignoreDifferences ?? [];
      // 출처와 상관없이 감독 ns의 정책 전체를 단계 계약과 견준다(이름이 다른 허용 정책, 빠진 기본 거부도 여기서 걸린다).
      const policies = prod.filter((d) => d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace).map((d) => [d.obj.metadata?.name, normalPolicy(d.obj.metadata?.name, d.obj.spec)] as [unknown, unknown]);
      const wantPolicies = Object.entries(supervisorPolicyContract(supDep?.obj.spec?.selector?.matchLabels, stageClients(on, session, ledger)));
      const byName = (a: [unknown, unknown], b: [unknown, unknown]) => String(a[0]).localeCompare(String(b[0]));
      if (!same(policies.sort(byName), wantPolicies.sort(byName))) bad.push(`${tag}: 감독 ns ${sup.namespace}의 NetworkPolicy가 단계 계약과 다르다(지금 ${show(policies)}, 기대 ${show(wantPolicies)})`);
      if (supEnv("OLIVE_PROFILE_REVISIONS") !== revisions) bad.push(`${tag}: 감독 OLIVE_PROFILE_REVISIONS가 ${revisions}가 아니다: ${show(supEnv("OLIVE_PROFILE_REVISIONS"))}`);
      if (off.length > 0) {
        const names = off.flatMap((t) => [t.namespace, effectKeyStore(t)]);
        const hits = prod.filter((d) => (d === app || sourceOf(d.origin).path === OLIVE_CHART) && names.some((n) => JSON.stringify(d.obj).includes(n) || d.ns === n)).map((d) => `${d.origin} ${d.obj.kind}/${d.obj.metadata?.name}`);
        if (hits.length > 0) bad.push(`${tag}: 끈 실행기 대상(${names.join("·")})을 가리키는 문서가 있다: ${hits.join(", ")}`);
      }
      if (on.length === workers.length) {
        onProd = prod;
        onDocs = r.docs;
      } else if (on.length === 0) bad.push(...workerOffMutationTests(base, tag, r.docs, onProd, onDocs, workers, sup, session, ledger));
      else bad.push(...workerPartialMutationTests(base, tag, r.docs, onProd, on, off));
      for (const t of on) {
        if (!prod.some((d) => d.obj.kind === "ExternalSecret" && nsOf(d) === t.namespace && d.obj.spec?.target?.name === EFFECT_KEY_SECRET)) bad.push(`${tag}: ns ${t.namespace}에 효과 서명 키 ExternalSecret이 없다`);
        if (!prod.some((d) => d.obj.kind === "Namespace" && d.obj.metadata?.name === t.namespace)) bad.push(`${tag}: Namespace ${t.namespace}가 없다`);
        if (!prod.some((d) => d.obj.kind === "Deployment" && nsOf(d) === t.namespace && d.obj.metadata?.name === t.deployment)) bad.push(`${tag}: Deployment ${t.namespace}/${t.deployment}가 없다`);
        if (!exceptions.some((e) => exactEntry(e, t))) bad.push(`${tag}: olive Application에 Deployment ${t.namespace}/${t.deployment}의 /spec/replicas 예외가 없다`);
      }
    }
  }
  return bad;
}

// 목록으로 일부만 켠 렌더(docs)를 올리브 검사 전체에 넣는다. 정상은 위반 0건이다. 검사가 실행기마다 따로 판정하지 않으면 정상이 걸리거나
// (끈 실행기를 요구) 변이가 통과한다(켠 것으로 봄). onProd는 같은 단계에서 모두 켠 운영 렌더이고 끈 실행기 문서의 재료다.
function workerPartialMutationTests(base: OliveInput, tag: string, docs: Doc[], onProd: Doc[], on: Target[], off: Target[]): string[] {
  const bad: string[] = [];
  const prodOlive = (d: Doc) => sourceOf(d.origin).cluster === "prod" && sourceOf(d.origin).path === OLIVE_CHART;
  const [left, kept] = [off[0], on[0]];
  const cases: [string, (ds: Doc[]) => boolean, [string, string][]][] = [
    ["정상", () => true, []],
    [
      "끈 실행기의 Namespace가 남음",
      (ds) => {
        const got = onProd.filter((d) => prodOlive(d) && d.obj.kind === "Namespace" && d.obj.metadata?.name === left.namespace);
        ds.push(...structuredClone(got));
        return got.length === 1;
      },
      [["olive-chart-targets", `값으로 끈 대상 ${left.id}의 ns ${left.namespace} 문서가 있다`]],
    ],
    [
      "끈 실행기의 replicas 예외가 남음",
      (ds) => {
        const app = argoApps(ds).find((a) => sourceOf(a.origin).cluster === "prod" && effectiveSources(a.obj.spec).some((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
        app?.obj.spec.ignoreDifferences.push({ group: "apps", kind: "Deployment", namespace: left.namespace, name: left.deployment, jsonPointers: REPLICAS_POINTER });
        return app !== undefined;
      },
      [["olive-ignore-differences", `값으로 끈 대상 ${left.id}의 replicas 예외다`]],
    ],
    [
      "감독 허용 정책이 끈 실행기 ns를 받음",
      (ds) => {
        const np = ds.find((d) => prodOlive(d) && d.obj.kind === "NetworkPolicy" && d.obj.metadata?.name === SUPERVISOR_ALLOW);
        const v = np?.obj.spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchExpressions?.[0]?.values;
        if (!Array.isArray(v)) return false;
        v.push(left.namespace);
        return true;
      },
      [["olive-isolation", `렌더하지 않는 대상 ${left.id}의 ns ${left.namespace} 수신을 연다`]],
    ],
    [
      "켠 실행기의 효과 서명 키 ExternalSecret 빠짐",
      (ds) => {
        const at = ds.findIndex((d) => prodOlive(d) && d.obj.kind === "ExternalSecret" && nsOf(d) === kept.namespace);
        if (at < 0) return false;
        ds.splice(at, 1);
        return true;
      },
      [["olive-executor-key", `ns ${kept.namespace}에 효과 서명 키 ExternalSecret`]],
    ],
  ];
  for (const [name, mutate, want] of cases) {
    const input = flatInput({ ...structuredClone(base), deployed: { [REAL]: structuredClone(docs), [FORCED]: structuredClone(docs) }, keySwitch: renderedKeySwitch(docs) });
    if (!mutate(input.deployed[FORCED])) {
      bad.push(`${tag} ${name}: 렌더에 변이할 문서가 없다(이 시험의 전제)`);
      continue;
    }
    const got = allChecks(input).filter((v) => !isClusterValuePair(v));
    const ok = got.length === want.length && want.every(([rule, m]) => got.filter((v) => v.rule === rule && v.message.includes(m)).length === 1);
    if (!ok) bad.push(`${tag} ${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  return bad;
}

// 작업자 실행기 스위치가 받지 않는 값. 차트는 targets.yaml의 실행기 줄 id만 받고(이름이 틀리면 그 실행기가 말없이 꺼진다), root는 문자열과
// 빈 목록을 막는다. 마지막 둘은 root 값 파일부터 차트까지의 길이다: 클러스터 값에 적은 틀린 id가 CI의 root 렌더에서 멈추고, 맞는 id는 멈추지 않는다.
function workerSwitchValueTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const dir = tempDir("olive-worker-switch");
  const stopped = (name: string, r: { ok: boolean; out: string }, want: string) => {
    if (r.ok || !r.out.includes(want)) bad.push(`${name}: 렌더가 "${want}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  };
  const notExecutor = (x: string) => `workerExecutors.enabled: ${x} is not the id of an executor target`;
  const chart: [string, unknown, string][] = [
    ["없는 이름", ["nope"], notExecutor("nope")],
    ["감독", ["supervisor"], notExecutor("supervisor")],
    ["세션", ["session"], notExecutor("session")],
    ["다른 차트의 작성 대상", ["writer"], notExecutor("writer")],
    ["대상 id가 아닌 역할 이름", ["isolated_reader"], notExecutor("isolated_reader")],
    ["맞는 이름 뒤의 없는 이름", ["diagnosis", "nope"], notExecutor("nope")],
    ["빈 목록", [], "/workerExecutors/enabled"],
    ["거듭된 이름", ["diagnosis", "diagnosis"], "/workerExecutors/enabled"],
    ["목록이 아닌 이름", "diagnosis", "/workerExecutors/enabled"],
  ];
  for (const [i, [name, enabled, want]] of chart.entries()) {
    const vfile = join(dir, `chart-${i}.json`);
    writeFileSync(vfile, JSON.stringify({ workerExecutors: { enabled } }));
    stopped(`차트 ${name}`, helmTemplate("olive", OLIVE_CHART, "app-olive", [`${OLIVE_CHART}/ci/enabled.yaml`, vfile]), want);
  }
  for (const [i, [name, workerExecutors]] of ([["문자열 \"false\"", "false"], ["목록이 아닌 이름", "diagnosis"], ["빈 목록", []]] as [string, unknown][]).entries()) {
    const vfile = join(dir, `root-${i}.json`);
    writeFileSync(vfile, JSON.stringify({ cluster: { olive: { workerExecutors } } }));
    stopped(`root ${name}`, helmTemplate("root-prod", "platform/root", "argocd", ["platform/root/values-prod.yaml", vfile]), "cluster.olive.workerExecutors는 true, false, 비지 않은 대상 id 목록 가운데 하나다");
  }
  const viaRoot = (ids: string[]) => renderAll({ ...authorOffOptions(base), clusterOverlay: { prod: { cluster: { olive: { ...PROD_STAGE_M1, workerExecutors: ids } } } } }).violations.map(fmt);
  const wrong = viaRoot(["session"]);
  if (wrong.length !== 1 || !wrong[0].includes(notExecutor("session"))) bad.push(`root 값에서 차트까지 세션 이름: 기대 한 건(${notExecutor("session")}), 실제 ${JSON.stringify(wrong)}`);
  const right = viaRoot(["reader"]);
  if (right.length > 0) bad.push(`root 값에서 차트까지 읽기만 켬: 기대 [], 실제 ${JSON.stringify(right)}`);
  return bad;
}

// 이미지 digest와 판 덮어쓰기(cluster.olive.imageDigests·profileRevisions). 시험 클러스터에서만 새 이미지를 먼저 돌려 보는 칸이다.
//   켬: 이미지를 쓰는 자리를 모두 켠 vm에 새 digest와 새 판을 넣는다. 아래 자리마다 새 이미지이고, vm의 올리브 문서는 새 값을 옛 값으로 되돌리면
//     덮기 전과 글자까지 같다(한 자리라도 공용 값에 남거나 다른 것이 바뀌면 걸린다). vm 밖의 문서는 그대로다.
//   거절: 운영에서 채움, 짝이 어긋남, 없는 키는 root가, digest와 판의 꼴은 차트 schema가 멈춘다.
// 이미지를 쓰는 자리를 더하는 PR은 이 목록도 고친다.
const OVERRIDE_SEATS = {
  olive: [
    "olive-control/supervisor/result-dir",
    "olive-control/supervisor/supervisor",
    "olive-diagnosis/executor/executor",
    "olive-diagnosis/executor/olive-init",
    "olive-ledger-copy/ledger-copy/copy",
    "olive-ledger-copy/ledger-copy/wait-supervisor",
    "olive-observation/observation-relay/relay",
    "olive-reader/executor/executor",
    "olive-reader/executor/olive-init",
    "olive-session/session/control",
    "olive-session/session/olive-init",
  ],
  body: ["olive-session/session/body"],
  diagnosis: ["olive-diagnosis/executor/role"],
  // 작성 실행기를 켰을 때만 olive에 더해지는 자리.
  author: ["olive-author/executor/executor", "olive-author/executor/olive-init"],
};
// author: 작성 실행기까지 켠 vm에서 본다. 거절은 그 실행기와 상관없어 끈 쪽에서만 본다.
function imageOverrideTests(base: OliveInput, author = false): string[] {
  const bad: string[] = [];
  const digests = { olive: `sha256:${"3".repeat(64)}`, body: `sha256:${"4".repeat(64)}`, diagnosis: `sha256:${"5".repeat(64)}` };
  const revisions = { session: "ci-session-override", diagnosis: "ci-diagnosis-override" };
  const shared = loadValues(readFileSync(resolve(ROOT, OLIVE_CHART, "values.yaml"), "utf8")) as any;
  const allOn = { workerExecutors: true, sessionEgress: true, session: true, sessionBody: true, sessionTarget: true, ledgerCopy: true, observationRelay: true, diagnosis: true, author };
  // 읽기 칸의 판은 이 클러스터가 쓰는 진단 판과 같아야 렌더된다.
  const render = (imageDigests: Record<string, string>, profileRevisions: Record<string, string>) =>
    renderAll({
      ...authorOffOptions(base),
      clusterOverlay: { vm: { cluster: { olive: { ...allOn, imageDigests, profileRevisions, roleProfiles: { isolated_reader: { revision: profileRevisions.diagnosis || shared.diagnosis.profileRevision } } } } } },
    });
  const [before, after] = [render(NO_OVERRIDE.imageDigests, NO_OVERRIDE.profileRevisions), render(digests, revisions)];
  const failed = [...before.violations, ...after.violations].map(fmt);
  if (failed.length > 0) return [`vm 이미지 덮어쓰기 렌더가 실패했다: ${failed.join("; ")}`];
  const vm = (d: Doc) => sourceOf(d.origin).cluster === "vm";
  const seats = (image: string) =>
    expand(after.docs)
      .filter((d) => vm(d) && WORKLOAD_KINDS.has(d.obj.kind))
      .flatMap((d) => [...(podSpec(d.obj)?.initContainers ?? []), ...(podSpec(d.obj)?.containers ?? [])].filter((c: any) => c?.image === image).map((c: any) => `${nsOf(d)}/${d.obj.metadata?.name}/${c.name}`))
      .sort();
  for (const [name, image, want] of [
    ["olive", `ghcr.io/ukyi-app/olive@${digests.olive}`, [...OVERRIDE_SEATS.olive, ...(author ? OVERRIDE_SEATS.author : [])].sort()],
    ["olive-body", `ghcr.io/ukyi-app/olive-body@${digests.body}`, OVERRIDE_SEATS.body],
    ["olive-diagnosis", `ghcr.io/ukyi-app/olive-diagnosis@${digests.diagnosis}`, OVERRIDE_SEATS.diagnosis],
  ] as const) {
    if (!same(seats(image), want)) bad.push(`덮은 ${name} 이미지를 쓰는 vm 자리가 ${show(seats(image))}다(기대 ${show(want)})`);
  }
  const old = renderValues(`olive[vm]:${OLIVE_CHART}`, { [FORCED]: before.docs })?.get;
  // 새 값 → 덮기 전 값.
  const restores = [
    [digests.olive, old?.("image.digest")],
    [digests.body, old?.("session.body.image.digest")],
    [digests.diagnosis, old?.("diagnosis.image.digest")],
    [revisions.session, old?.("session.profileRevision")],
    [revisions.diagnosis, old?.("diagnosis.profileRevision")],
  ] as [string, string][];
  // 아래 비교는 되돌린 값이 같은지만 봐서, 넘기지 않은 값은 여기서만 드러난다.
  const now = renderValues(`olive[vm]:${OLIVE_CHART}`, { [FORCED]: after.docs })?.get;
  for (const [path, want] of [["image.digest", digests.olive], ["session.body.image.digest", digests.body], ["diagnosis.image.digest", digests.diagnosis], ["session.profileRevision", revisions.session], ["diagnosis.profileRevision", revisions.diagnosis]] as const) {
    if (now?.(path) !== want) bad.push(`덮은 vm의 차트 값 ${path}가 ${show(now?.(path))}다(기대 ${want})`);
  }
  const olds = restores.map(([, v]) => v);
  if (!olds.every(isString) || new Set(olds).size !== olds.length) return [...bad, `vm의 덮기 전 digest나 판을 읽지 못했거나 같은 것이 있다(${show(olds)}, 이 시험의 전제)`];
  // olive Application이 받은 값에서는 덮은 칸만 다르다. 나머지 문서는 새 값을 옛 값으로 되돌려 견준다.
  const isApp = (d: Doc) => argoApps([d]).some((a) => a.obj.metadata?.name === "olive");
  const text = (d: Doc, restore: boolean) => {
    const obj = structuredClone(d.obj);
    if (vm(d) && isApp(d)) {
      const values = obj.spec.source.helm.valuesObject;
      delete values.image;
      delete values.session?.body;
      delete values.session?.profileRevision;
      delete values.diagnosis?.image;
      delete values.diagnosis?.profileRevision;
    }
    // 프로필 ConfigMap의 해시라 판과 함께 바뀐다. 내용은 그 ConfigMap 문서가 견준다.
    if (vm(d)) delete obj.spec?.template?.metadata?.annotations?.["checksum/role-profile"];
    const s = JSON.stringify({ origin: d.origin, ns: d.ns ?? null, obj });
    return restore && vm(d) ? restores.reduce((t, [now, was]) => t.replaceAll(now, () => was), s) : s;
  };
  const [b, a] = [before.docs.map((d) => text(d, false)), after.docs.map((d) => text(d, true))];
  const at = a.length === b.length ? a.findIndex((s, i) => s !== b[i]) : Math.min(a.length, b.length);
  if (at >= 0) bad.push(`이미지와 판을 덮은 렌더가 그 값 말고도 다르다(문서 ${b.length}개 → ${a.length}개, 첫 차이 ${after.docs[at] ? `${after.docs[at].origin} ${id(after.docs[at])}` : "끝"})`);
  if (author) return bad;

  const dir = tempDir("olive-image-override");
  const root = (c: string, imageDigests: object, profileRevisions: object) => {
    const vfile = join(dir, `${c}.json`);
    writeFileSync(vfile, JSON.stringify({ cluster: { olive: { imageDigests: { ...NO_OVERRIDE.imageDigests, ...imageDigests }, profileRevisions: { ...NO_OVERRIDE.profileRevisions, ...profileRevisions } } } }));
    return helmTemplate(`root-${c}`, "platform/root", "argocd", [`platform/root/values-${c}.yaml`, vfile]);
  };
  const pair = "cluster.olive.imageDigests는 olive와 body를 함께 채우거나 함께 비운다";
  const vmOnly = "cluster.olive.imageDigests는 시험 클러스터 vm에서만 채운다(지금 prod)";
  const diagnosisPair = "cluster.olive.imageDigests.diagnosis와 profileRevisions.diagnosis는 함께 채우거나 함께 비운다";
  for (const [name, c, value, revision, want] of [
    ["운영에서 셋 다 채움", "prod", digests, {}, vmOnly],
    ["운영에서 하나만 채움", "prod", { olive: digests.olive }, {}, vmOnly],
    ["운영에서 진단만 채움", "prod", { diagnosis: digests.diagnosis }, {}, vmOnly],
    ["운영에서 판만 채움", "prod", {}, { diagnosis: revisions.diagnosis }, "cluster.olive.profileRevisions는 시험 클러스터 vm에서만 채운다(지금 prod)"],
    ["olive만 채움", "vm", { olive: digests.olive }, {}, pair],
    ["본체만 채움", "vm", { body: digests.body }, {}, pair],
    ["진단 이미지만 채움", "vm", { diagnosis: digests.diagnosis }, {}, diagnosisPair],
    ["진단 판만 채움", "vm", {}, { diagnosis: revisions.diagnosis }, diagnosisPair],
    ["세션 판만 채움", "vm", {}, { session: revisions.session }, "cluster.olive.profileRevisions.session은 imageDigests의 olive·body와 함께만 채운다"],
    ["저장소 이름", "vm", { repository: "ghcr.io/ukyi-app/olive" }, {}, "cluster.olive.imageDigests.repository는 없는 키다"],
    ["모르는 판", "vm", {}, { reader: "x" }, "cluster.olive.profileRevisions.reader는 없는 키다"],
  ] as [string, string, object, object, string][]) {
    const r = root(c, value, revision);
    if (r.ok || !r.out.includes(want)) bad.push(`${name}: root 렌더가 "${want}"로 멈추지 않았다: ${r.ok ? "렌더됨" : r.out.trim().slice(0, 300)}`);
  }
  const shape = render({ olive: "sha256:abc", body: "latest", diagnosis: "latest" }, { session: "a b", diagnosis: "a b" }).violations.map(fmt);
  if (shape.length !== 1 || !["/image/digest", "/session/body/image/digest", "/diagnosis/image/digest", "/session/profileRevision", "/diagnosis/profileRevision"].every((p) => shape[0].includes(`'${p}'`))) bad.push(`digest와 판의 꼴이 틀린 값을 차트 schema가 한 번에 막지 않았다: ${show(shape)}`);
  return bad;
}

// 감독 허용 정책의 받는 ns를 지금 시험 클러스터 렌더(현관만 켬)에서 바꿔 본다. 정상은 위반 0건이고, 변이마다 기대한 위반이 각각 정확히 한 번씩만 나와야 한다.
// 받을 상대는 렌더의 값에서 따로 구한다(켠 실행기·세션, 실제 현관 ns, 켠 장부 사본). 정책 자신이나 올리브 문서가 있는 ns로 정하면
// 발급 기관(cert-manager)·출구 프록시(olive-egress) ns처럼 올리브 문서가 있는 다른 ns도 받게 된다.
function supervisorPolicyTests(base: OliveInput): string[] {
  const bad: string[] = [];
  const targets = targetList(base.targets);
  const sup = targets.find((t) => t.kind === "supervisor" && t.declaredBy === OLIVE_CHART);
  if (!sup) return [`${OLIVE_TARGETS_FILE}에 platform/olive의 감독 줄이 없다(이 시험의 전제)`];
  const vmOlive = (d: Doc) => sourceOf(d.origin).cluster === "vm" && sourceOf(d.origin).path === OLIVE_CHART;
  const allowOf = (ds: Doc[]) => ds.find((d) => vmOlive(d) && d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUPERVISOR_ALLOW);
  const clientsOf = (ds: Doc[]) => allowOf(ds)?.obj.spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchExpressions?.[0]?.values;
  const admit = (ns: string) => (ds: Doc[]) => {
    const v = clientsOf(ds);
    if (!Array.isArray(v)) return false;
    v.push(ns);
    return true;
  };
  const without = (ns: string) => (ds: Doc[]) => {
    const v = clientsOf(ds);
    if (!Array.isArray(v) || !v.includes(ns)) return false;
    v.splice(v.indexOf(ns), 1);
    return true;
  };
  const BOTH = [REAL, FORCED];
  const missing = (ns: string) => [["olive-isolation", `받아야 할 ns ${ns} 수신이 없다`]] as [string, string][];
  // 현관은 켜 둔 렌더를 쓴다. 지금 값 파일에 기대면 시험 클러스터의 현관을 끄는 PR에서 현관 ns를 뺄 정책이 없어 이 시험이 막힌다.
  const live = withOlive(base, "vm", { ...frontDoorStages().vm.olive, frontDoor: true, ...LIVE_FRONT_DOOR_KEYS }, "시험 클러스터 현관을 켠");
  if (typeof live === "string") return [live];
  const fdNs = String(renderValues(`olive[vm]:${OLIVE_CHART}`, live.deployed, REAL)?.get("frontDoor.namespace"));
  const cases: [string, ((ds: Doc[]) => boolean) | undefined, [string, string][], string[]][] = [
    ["정상", undefined, [], [REAL]],
    ["vm 감독 허용 정책이 cert-manager를 받음", admit("cert-manager"), [["olive-isolation", "받을 상대가 아닌 ns cert-manager"]], BOTH],
    ["vm 감독 허용 정책이 olive-egress를 받음", admit(SESSION_EGRESS_NS), [["olive-isolation", `받을 상대가 아닌 ns ${SESSION_EGRESS_NS}`]], BOTH],
    ["vm 허용 정책에서 세션 ns 빠짐", without("olive-session"), missing("olive-session"), BOTH],
    ...targets.filter((t) => t.kind === EXECUTOR_KIND && t.declaredBy === OLIVE_CHART && !switchOf(t)).map((t) => [`vm 허용 정책에서 ${t.id} ns 빠짐`, without(t.namespace), missing(t.namespace), BOTH] as (typeof cases)[number]),
    // 현관 ns 누락은 켠 root 렌더에서 olive-front-door가, 실제 렌더에서 olive-isolation이 낸다(한 렌더에 위반 하나).
    ["vm 허용 정책에서 현관 ns 빠짐", without(fdNs), missing(fdNs), [REAL]],
    ["vm 허용 정책에서 현관 ns 빠짐", without(fdNs), [[FRONT_DOOR_RULE, `현관 ns ${fdNs}를 받지 않는다`]], [FORCED]],
    [
      "vm 실제 렌더만 다른 차트의 허용 정책이 장부 사본 ns를 받음",
      (ds) => {
        const np = allowOf(ds);
        if (!np || !admit(LEDGER_COPY_NS)(ds)) return false;
        np.origin = "bot-slot[vm]:platform/bot-slot";
        return true;
      },
      [[LEDGER_COPY_RULE, `사본 작업이 꺼진 렌더에서 감독 NetworkPolicy ${SUPERVISOR_ALLOW}가 ${LEDGER_COPY_NS}를 받는다`]],
      [REAL],
    ],
    [
      "vm 실제 렌더에 감독 Deployment 중복과 default-deny 삭제",
      (ds) => {
        const dep = ds.find((d) => vmOlive(d) && d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
        const at = ds.findIndex((d) => vmOlive(d) && d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUPERVISOR_DENY);
        if (!dep || at < 0) return false;
        ds.splice(at, 1);
        ds.push(structuredClone(dep));
        return true;
      },
      [
        ["olive-isolation", `감독 Deployment ${sup.namespace}/${sup.deployment}가 이 렌더에 2개다`],
        ["olive-isolation", `감독 ns ${sup.namespace}의 ${SUPERVISOR_DENY}가 0개다`],
      ],
      [REAL],
    ],
  ];
  const flat = flatInput(live);
  for (const [name, mutate, want, variants] of cases) {
    for (const variant of variants) {
      const input = structuredClone(flat);
      const at = mutate ? `${name}(${variant})` : name;
      if (mutate && !mutate(input.deployed[variant])) {
        bad.push(`${at}: 렌더에 변이할 문서가 없다(이 시험의 전제)`);
        continue;
      }
      const got = allChecks(input);
      const ok = got.length === want.length && want.every(([rule, m]) => got.filter((v) => v.rule === rule && v.message.includes(m)).length === 1);
      if (!ok) bad.push(`${at}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
    }
  }
  // 실제 렌더의 vm 값만 작업자 실행기를 끈 정상 조합(강제 렌더는 그대로 켬). 실제 렌더의 대상·예외는 실제 렌더의 Application 값으로 판정한다.
  // 진단은 작업자 실행기 없이 켤 수 없어 함께 끈다. 값 파일이 진단을 켜 두었으면 값 짝 위반이 나므로 뺀다.
  const r = renderAll({ ...authorOffOptions(base), clusterOverlay: { vm: { cluster: { olive: { workerExecutors: false, diagnosis: false } } } } });
  if (r.violations.length > 0) bad.push(`vm 작업자 끔 렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`);
  else {
    const input = flatInput({ ...structuredClone(base), deployed: { [REAL]: r.docs, [FORCED]: structuredClone(base.deployed[FORCED] ?? []) } });
    const got = allChecks(input).filter((v) => !isClusterValuePair(v));
    if (got.length > 0) bad.push(`vm 실제 렌더만 작업자 끔: 기대 [], 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  return bad;
}

// 작업자 실행기를 끈 운영 렌더(docs)를 올리브 검사 전체에 넣는다. 정상은 위반 0건이고, 변이마다 기대한 위반이 각각 정확히 한 번씩만 나와야 한다.
// 세션·장부 사본의 클러스터 값 짝 규칙은 값 파일을 읽으므로(덧씌운 단계 칸과 다르다) sessionSwitchTests처럼 뺀다.
// onProd: 같은 단계에서 작업자 실행기를 켠 운영 렌더. 끈 실행기의 문서를 옮겨 넣는 변이의 재료다. onDocs는 그 렌더 전체다.
function workerOffMutationTests(base: OliveInput, tag: string, docs: Doc[], onProd: Doc[], onDocs: Doc[], workers: Target[], sup: Target, session: boolean, ledger: boolean): string[] {
  const bad: string[] = [];
  const pairs = isClusterValuePair;
  const prodOlive = (d: Doc) => sourceOf(d.origin).cluster === "prod" && sourceOf(d.origin).path === OLIVE_CHART;
  const reader = workers.find((t) => t.id === "reader") ?? workers[0];
  const sessionTarget = targetList(base.targets).find((t) => t.kind === SESSION_KIND && t.declaredBy === OLIVE_CHART);
  if (!sessionTarget) return [`${OLIVE_TARGETS_FILE}에 platform/olive의 세션 줄이 없다(이 시험의 전제)`];
  const FOREIGN = "external-secrets-stores[prod]:platform/external-secrets";
  const addDoc = (d: Doc) => (ds: Doc[]) => ds.push(structuredClone(d)) > 0;
  const foreignStore = (name: string, namespaces: string[]): Doc => ({ origin: FOREIGN, obj: { ...EXTRA_STORE, metadata: { name }, spec: { ...EXTRA_STORE.spec, conditions: [{ namespaces }] } } });
  const addForeignEs = (t: Target) => (ds: Doc[]) => {
    ds.push({
      origin: "external-secrets-stores[prod]:platform/external-secrets",
      obj: {
        apiVersion: "external-secrets.io/v1",
        kind: "ExternalSecret",
        metadata: { name: "ci-foreign", namespace: t.namespace },
        spec: { secretStoreRef: { kind: "ClusterSecretStore", name: effectKeyStore(t) }, target: { name: EFFECT_KEY_SECRET }, data: [{ secretKey: EFFECT_KEY, remoteRef: { key: EFFECT_KEY } }] },
      },
    });
    return true;
  };
  // 켠 렌더의 reader 문서(Namespace와 그 ns의 문서 전부: ResourceQuota·ServiceAccount·ConfigMap·PVC·Deployment·ExternalSecret 등).
  const readerDocs = onProd.filter((d) => prodOlive(d) && (nsOf(d) === reader.namespace || (d.obj.kind === "Namespace" && d.obj.metadata?.name === reader.namespace)));
  const readerDoc = (kind: string) => readerDocs.filter((d) => d.obj.kind === kind);
  const add = (pick: () => Doc[]) => (ds: Doc[]) => {
    const got = pick();
    ds.push(...structuredClone(got));
    return got.length > 0;
  };
  const oliveApp = (ds: Doc[]) => argoApps(ds).find((a) => sourceOf(a.origin).cluster === "prod" && effectiveSources(a.obj.spec).some((s: any) => sameRepo(s?.repoURL) && s?.path === OLIVE_CHART));
  const offDocs = (t: Target) => `값으로 끈 대상 ${t.id}의 ns ${t.namespace} 문서가 있다`;
  const OLIVE_PROD = `olive[prod]:${OLIVE_CHART}`;
  const allowOf = (ds: Doc[]) => ds.find((d) => sourceOf(d.origin).cluster === "prod" && d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUPERVISOR_ALLOW);
  const supDepOf = (ds: Doc[]) => ds.find((d) => prodOlive(d) && d.obj.kind === "Deployment" && nsOf(d) === sup.namespace && d.obj.metadata?.name === sup.deployment);
  // 감독 허용 정책이 ns를 더 받게 한다(출처를 바꿀 수 있다). 허용 정책이 없는 단계(M1)는 계약 모양의 정책을 새로 만든다.
  const admit = (ns: string, origin = OLIVE_PROD) => (ds: Doc[]) => {
    const np = allowOf(ds);
    if (np) {
      np.origin = origin;
      np.obj.spec.ingress[0].from[0].namespaceSelector.matchExpressions[0].values.push(ns);
      return true;
    }
    const dep = supDepOf(ds);
    if (!dep) return false;
    const spec = supervisorPolicyContract(dep.obj.spec?.selector?.matchLabels, [ns])[SUPERVISOR_ALLOW];
    ds.push({ origin, obj: { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: SUPERVISOR_ALLOW, namespace: sup.namespace }, spec } });
    return true;
  };
  const BOT_NS = "app-homelab-bot";
  // 둘째 칸: 변이(렌더 하나를 고친다). 넷째 칸: 변이를 넣을 렌더. 기본은 켠 root 렌더(FORCED)만이고, 실제·강제 렌더 어느 한쪽에만
  // 생겨도 걸려야 하는 변이는 둘 각각에 넣는다(BOTH). 묶음 칸은 두 렌더에 함께 넣고, 기대한 위반은 렌더마다 한 건이다. 셋째 칸의 끝 값(문서)이
  // 있으면 where가 그 렌더의 그 문서인지까지 본다.
  const BOTH = [REAL, FORCED];
  const EACH_AND_TOGETHER = [REAL, FORCED, [REAL, FORCED]];
  const cases: [string, ((ds: Doc[]) => boolean) | undefined, [string, string, string?][], (string | string[])[]?][] = [
    ["정상", undefined, []],
    [
      "감독 default-deny 삭제",
      (ds) => {
        const at = ds.findIndex((d) => prodOlive(d) && d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUPERVISOR_DENY);
        if (at < 0) return false;
        ds.splice(at, 1);
        return true;
      },
      [["olive-isolation", `감독 ns ${sup.namespace}의 ${SUPERVISOR_DENY}가 0개다`]],
      BOTH,
    ],
    [
      "감독 ns에 다른 이름의 전체 허용 정책",
      (ds) => {
        ds.push({ origin: `olive[prod]:${OLIVE_CHART}`, obj: { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "ci-allow-all", namespace: sup.namespace }, spec: { podSelector: {}, policyTypes: ["Ingress"], ingress: [{}] } } });
        return true;
      },
      [["olive-isolation", `감독 ns ${sup.namespace}에 계약 밖 NetworkPolicy ci-allow-all`]],
      BOTH,
    ],
    ["끈 실행기 Namespace", add(() => readerDoc("Namespace")), [["olive-chart-targets", offDocs(reader)]], BOTH],
    // ExternalSecret은 뺀다: 그 ns의 ExternalSecret은 olive-executor-key가 따로 낸다(아래 다른 출처 사례).
    ["끈 실행기 Deployment와 ns 문서", add(() => readerDocs.filter((d) => d.obj.kind !== "ExternalSecret")), [["olive-chart-targets", offDocs(reader)]], BOTH],
    ["끈 실행기 ConfigMap만", add(() => readerDoc("ConfigMap")), [["olive-chart-targets", offDocs(reader)]], BOTH],
    ["끈 실행기 PVC만", add(() => readerDoc("PersistentVolumeClaim")), [["olive-chart-targets", offDocs(reader)]], BOTH],
    // 강제 렌더에서는 Deployment만 넣으면 PVC·ServiceAccount 부재를 다른 검사가 함께 낸다. 실제 렌더에서 따로 단언한다.
    ["끈 실행기 Deployment만", add(() => readerDoc("Deployment")), [["olive-chart-targets", offDocs(reader)]], [REAL]],
    ["감독 허용 정책이 cert-manager를 받음", admit("cert-manager"), [["olive-isolation", "받을 상대가 아닌 ns cert-manager"]], BOTH],
    [
      "현관을 끈 렌더의 봇 ns에 올리브 ConfigMap과 그 ns 수신",
      (ds) => {
        ds.push({ origin: OLIVE_PROD, obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "ci-unrelated", namespace: BOT_NS }, data: {} } });
        return admit(BOT_NS)(ds);
      },
      [["olive-isolation", `받을 상대가 아닌 ns ${BOT_NS}`]],
      BOTH,
    ],
    ...(!ledger
      ? ([["다른 차트의 감독 허용 정책이 장부 사본 ns를 받음", admit(LEDGER_COPY_NS, "bot-slot[prod]:platform/bot-slot"), [[LEDGER_COPY_RULE, `사본 작업이 꺼진 렌더에서 감독 NetworkPolicy ${SUPERVISOR_ALLOW}가 ${LEDGER_COPY_NS}를 받는다`]], BOTH]] as typeof cases)
      : []),
    [
      "실제 렌더에 감독 Deployment 중복과 default-deny 삭제",
      (ds) => {
        const dep = supDepOf(ds);
        const at = ds.findIndex((d) => prodOlive(d) && d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUPERVISOR_DENY);
        if (!dep || at < 0) return false;
        ds.splice(at, 1);
        ds.push(structuredClone(dep));
        return true;
      },
      [
        ["olive-isolation", `감독 Deployment ${sup.namespace}/${sup.deployment}가 이 렌더에 2개다`],
        ["olive-isolation", `감독 ns ${sup.namespace}의 ${SUPERVISOR_DENY}가 0개다`],
      ],
      [REAL],
    ],
    ...(session && !ledger
      ? ([
          [
            "감독 허용 정책 삭제",
            (ds) => {
              const np = allowOf(ds);
              if (!np) return false;
              ds.splice(ds.indexOf(np), 1);
              return true;
            },
            [["olive-isolation", `${SUPERVISOR_ALLOW}가 없는데 받을 ns(olive-session)가 있다`]],
            BOTH,
          ],
        ] as typeof cases)
      : []),
    ...(session && ledger
      ? ([
          [
            "허용 정책에서 세션 ns 빠짐",
            (ds) => {
              const v = allowOf(ds)?.obj.spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchExpressions?.[0]?.values;
              if (!Array.isArray(v) || !v.includes("olive-session")) return false;
              v.splice(v.indexOf("olive-session"), 1);
              return true;
            },
            [["olive-isolation", "받아야 할 ns olive-session 수신이 없다"]],
            BOTH,
          ],
        ] as typeof cases)
      : []),
    [
      "끈 실행기의 replicas 예외",
      (ds) => {
        const app = oliveApp(ds);
        if (!app) return false;
        (app.obj.spec.ignoreDifferences ??= []).push({ group: "apps", kind: "Deployment", namespace: reader.namespace, name: reader.deployment, jsonPointers: REPLICAS_POINTER });
        return true;
      },
      [["olive-ignore-differences", `값으로 끈 대상 ${reader.id}의 replicas 예외다`]],
      BOTH,
    ],
    ...(session
      ? ([
          [
            "감독 허용 정책이 끈 실행기 ns를 받음",
            (ds) => {
              const np = ds.find((d) => prodOlive(d) && d.obj.kind === "NetworkPolicy" && nsOf(d) === sup.namespace && d.obj.metadata?.name === SUPERVISOR_ALLOW);
              const e = np?.obj.spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchExpressions?.[0];
              if (!Array.isArray(e?.values)) return false;
              e.values.push(reader.namespace);
              return true;
            },
            [["olive-isolation", `렌더하지 않는 대상 ${reader.id}의 ns ${reader.namespace} 수신을 연다`]],
            BOTH,
          ],
        ] as typeof cases)
      : []),
    [
      "감독 store의 conditions 삭제",
      (ds) => {
        const s = ds.find((d) => prodOlive(d) && d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === SUPERVISOR_STORE);
        if (!s) return false;
        delete s.obj.spec.conditions;
        return true;
      },
      // 세션 ns와 작성 실행기 ns 몫은 그것을 켠 단계든 끈 단계든 한 번 나온다.
      [...workers.map((t) => t.namespace), ...targetList(base.targets).filter((t) => switchOf(t) && t.declaredBy === OLIVE_CHART).map((t) => t.namespace), "olive-session"].map((ns) => ["olive-executor-key", `store ${SUPERVISOR_STORE}가 실행기 ns ${ns}에 열려 있다(conditions 없음`, "olive[prod]:platform/olive ClusterSecretStore/infisical-olive"]),
      EACH_AND_TOGETHER,
    ],
    [
      "끈 실행기 ns에 다른 출처의 ExternalSecret",
      addForeignEs(reader),
      [["olive-executor-key", `작업자 실행기를 끈 렌더의 실행기 ns ${reader.namespace}에 ExternalSecret이 있다`, `external-secrets-stores[prod]:platform/external-secrets ExternalSecret/${reader.namespace}/ci-foreign`]],
      EACH_AND_TOGETHER,
    ],
    ...(!session
      ? ([
          [
            "끈 세션의 store가 이 차트에서 남음",
            (ds) => {
              const s = ds.find((d) => prodOlive(d) && d.obj.kind === "ClusterSecretStore" && d.obj.metadata?.name === SUPERVISOR_STORE);
              if (!s) return false;
              const left = structuredClone(s);
              left.obj.metadata.name = "infisical-olive-executor-session";
              left.obj.spec.provider.infisical.secretsScope.secretsPath = "/olive/executors/session";
              left.obj.spec.conditions = [{ namespaces: ["olive-session"] }];
              ds.push(left);
              return true;
            },
            [["olive-executor-key", "store infisical-olive-executor-session가 실행기 ns olive-session에 열려 있다(conditions namespaces에 olive-session가 있다). 세션을 끈 렌더라", "olive[prod]:platform/olive ClusterSecretStore/infisical-olive-executor-session"]],
            EACH_AND_TOGETHER,
          ],
          // 이 차트가 낸 ExternalSecret은 olive-chart-targets의 "ns 문서가 있다"에도 걸린다. 다른 출처는 olive-executor-key만 본다.
          ["끈 세션 ns에 다른 출처의 ExternalSecret", addForeignEs(sessionTarget), [["olive-executor-key", "세션을 끈 렌더의 실행기 ns olive-session에 ExternalSecret이 있다", "external-secrets-stores[prod]:platform/external-secrets ExternalSecret/olive-session/ci-foreign"]], EACH_AND_TOGETHER],
        ] as typeof cases)
      : []),
    // 감독·출구 프록시·장부 사본 ns. 단계마다 프록시와 사본이 켜졌든 꺼졌든 같은 결과다.
    ["감독 ns에 다른 출처의 ExternalSecret", addForeignEs(sup), [["olive-executor-key", "감독 ns olive-control에 다른 출처의 ExternalSecret이 있다", `${FOREIGN} ExternalSecret/olive-control/ci-foreign`]], EACH_AND_TOGETHER],
    ["출구 프록시 ns에 다른 출처의 ExternalSecret", addForeignEs({ ...sup, namespace: "olive-egress" }), [[SESSION_EGRESS_RULE, "olive-egress에 다른 출처의 문서가 있다", `${FOREIGN} ExternalSecret/olive-egress/ci-foreign`]], EACH_AND_TOGETHER],
    [
      "출구 프록시 ns에 다른 출처가 표와 같은 이름으로 낸 ConfigMap",
      addDoc({ origin: FOREIGN, ns: "olive-egress", obj: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "egress-proxy" }, data: {} } }),
      [[SESSION_EGRESS_RULE, "olive-egress에 다른 출처의 문서가 있다", `${FOREIGN} ConfigMap/olive-egress/egress-proxy`]],
      EACH_AND_TOGETHER,
    ],
    [
      "destination이 다른 ns인 다른 출처의 출구 프록시 Namespace",
      addDoc({ origin: FOREIGN, ns: "ci-other", obj: { apiVersion: "v1", kind: "Namespace", metadata: { name: "olive-egress" } } }),
      [[SESSION_EGRESS_RULE, "olive-egress에 다른 출처의 문서가 있다", `${FOREIGN} Namespace/olive-egress`]],
      EACH_AND_TOGETHER,
    ],
    // 클러스터 범위 문서는 Application destination이 출구 프록시 ns여도 그 ns의 문서가 아니다.
    ["destination이 출구 프록시 ns인 다른 이름의 Namespace", addDoc({ origin: FOREIGN, ns: "olive-egress", obj: { apiVersion: "v1", kind: "Namespace", metadata: { name: "ci-other" } } }), [], EACH_AND_TOGETHER],
    ["destination이 출구 프록시 ns인 무관한 ClusterSecretStore", addDoc({ ...foreignStore("ci-unrelated", ["ci-other"]), ns: "olive-egress" }), [], EACH_AND_TOGETHER],
    ["destination이 출구 프록시 ns인 ClusterRole", addDoc({ origin: FOREIGN, ns: "olive-egress", obj: { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: "ci-other" }, rules: [] } }), [], EACH_AND_TOGETHER],
    ["감독 ns에 다른 이름의 store", addDoc(foreignStore("ci-sup", ["olive-control"])), [["olive-executor-key", "store ci-sup가 감독 ns olive-control에 열려 있다(", `${FOREIGN} ClusterSecretStore/ci-sup`]], EACH_AND_TOGETHER],
    ["장부 사본 ns에 다른 이름의 store", addDoc(foreignStore("ci-copy", ["olive-ledger-copy"])), [["olive-executor-key", "store ci-copy가 장부 사본 ns olive-ledger-copy에 열려 있다(", `${FOREIGN} ClusterSecretStore/ci-copy`]], EACH_AND_TOGETHER],
    [
      "장부 사본 ns에 다른 출처가 사본 store와 같은 이름으로 연 store",
      addDoc(foreignStore("infisical-olive-ledger-copy", ["olive-ledger-copy"])),
      [["olive-executor-key", "store infisical-olive-ledger-copy가 장부 사본 ns olive-ledger-copy에 열려 있다(", `${FOREIGN} ClusterSecretStore/infisical-olive-ledger-copy`]],
      EACH_AND_TOGETHER,
    ],
    [
      "감독에 끈 실행기의 프로필 칸",
      (ds) => {
        const d = ds.find((x) => prodOlive(x) && x.obj.kind === "Deployment" && nsOf(x) === sup.namespace && x.obj.metadata?.name === sup.deployment);
        const env = (podSpec(d?.obj)?.containers ?? []).find((c: any) => c?.name === SUPERVISOR_CONTAINER)?.env;
        const e = Array.isArray(env) ? env.find((x: any) => x?.name === "OLIVE_PROFILE_REVISIONS") : undefined;
        if (!e) return false;
        e.value = JSON.stringify({ [workers[0].role as string]: "ci-profile" });
        return true;
      },
      [[ROLE_PROFILE_RULE, `OLIVE_PROFILE_REVISIONS의 역할(${workers[0].role})이 실행기들의 OLIVE_ROLE(없음)과 다르다`]],
    ],
  ];
  for (const [name, mutate, want, variants = [FORCED]] of cases) {
    for (const variant of mutate ? variants : [REAL]) {
      // REAL도 같은 렌더로 둔다. 실제 값 파일의 지금 root 렌더를 섞으면 운영 값 파일이 단계를 옮기는 날 두 렌더가 어긋나 정상 사례가 걸린다.
      const input = flatInput({ ...structuredClone(base), deployed: { [REAL]: structuredClone(docs), [FORCED]: structuredClone(docs) }, keySwitch: renderedKeySwitch(docs) });
      const into = [variant].flat();
      const at = mutate ? `${tag} ${name}(${into.join("·")})` : `${tag} ${name}`;
      if (mutate && !into.every((v) => mutate((input.deployed[v] ??= [])))) {
        bad.push(`${at}: 렌더에 변이할 문서가 없다(이 시험의 전제)`);
        continue;
      }
      const got = allChecks(input).filter((v) => !pairs(v));
      const each = into.flatMap((v) => want.map(([rule, m, doc]) => ({ rule, m, where: doc && `${v}[prod] ${doc}` })));
      const ok = got.length === each.length && each.every((e) => got.filter((v) => v.rule === e.rule && v.message.includes(e.m) && (e.where === undefined || v.where === e.where)).length === 1);
      if (!ok) bad.push(`${at}: 기대 ${JSON.stringify(each)}, 실제 ${JSON.stringify(got.map(fmt))}`);
    }
  }
  // 실제·강제 렌더의 작업자 스위치가 다른 정상 조합. 렌더마다 그 렌더의 olive Application 값으로 판정해야 한다(다른 렌더의 값을 읽으면
  // 한쪽에서 끈 실행기의 Deployment·예외를 요구하거나, 켠 쪽의 문서·예외를 끈 대상의 것으로 거절한다).
  for (const [name, real, forced] of [["실제 끔·강제 켬", docs, onDocs], ["실제 켬·강제 끔", onDocs, docs]] as const) {
    const input = flatInput({ ...structuredClone(base), deployed: { [REAL]: structuredClone(real), [FORCED]: structuredClone(forced) }, keySwitch: renderedKeySwitch(forced) });
    const got = allChecks(input).filter((v) => !pairs(v));
    if (got.length > 0) bad.push(`${tag} ${name}: 기대 [], 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  // 실제 렌더에서 올리브 전체가 꺼진 조합. 다른 차트가 연 store는 강제 렌더의 켬·끔과 상관없이 렌더마다, 열린 ns마다 한 건이다.
  const realOff = expand(docs).filter((d) => !prodOlive(d) && d !== oliveApp([d]));
  const openStore: Doc = {
    origin: "external-secrets-stores[prod]:platform/external-secrets",
    obj: { ...EXTRA_STORE, metadata: { name: "ci-open" }, spec: { ...EXTRA_STORE.spec, conditions: [{ namespaces: [reader.namespace, sessionTarget.namespace] }] } },
  };
  const opened = (render: string) => ["olive-reader", "olive-session"].map((ns): KeyWant => [`${render} external-secrets-stores[prod]:platform/external-secrets ClusterSecretStore/ci-open`, `store ci-open가 실행기 ns ${ns}에 열려 있다(`]);
  for (const [worker, forced] of [["강제 작업자 끔", docs], ["강제 작업자 켬", onDocs]] as const) {
    for (const [name, real, into, want] of [
      ["정상", realOff, forced, []],
      ["다른 차트의 열린 store가 실제에만", [...realOff, openStore], forced, opened("root[prod]")],
      ["다른 차트의 열린 store가 둘 다", [...realOff, openStore], [...forced, openStore], [...opened("root[prod]"), ...opened("root+켬[prod]")]],
    ] as [string, Doc[], Doc[], KeyWant[]][]) {
      const input = flatInput({ ...structuredClone(base), deployed: { [REAL]: structuredClone([...real]), [FORCED]: structuredClone([...into]) }, keySwitch: renderedKeySwitch(forced) });
      const got = allChecks(input).filter((v) => !pairs(v));
      if (!keyHitsAre(got, want)) bad.push(`${tag} 실제 올리브 꺼짐·${worker} ${name}: 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
    }
  }
  // 올리브 전체가 꺼진 실제 렌더에도 출구 프록시 ns의 다른 출처 문서는 남으면 안 된다(감독·사본 ns는 합성 클러스터 시험이 본다).
  for (const into of [[REAL], [REAL, FORCED]]) {
    const deployed: Record<string, Doc[]> = { [REAL]: structuredClone(realOff), [FORCED]: structuredClone(docs) };
    for (const v of into) addForeignEs({ ...sup, namespace: "olive-egress" })(deployed[v]);
    const got = allChecks(flatInput({ ...structuredClone(base), deployed, keySwitch: renderedKeySwitch(docs) })).filter((v) => !pairs(v));
    const want = into.map((v) => `${v}[prod] ${FOREIGN} ExternalSecret/olive-egress/ci-foreign`);
    if (got.length !== want.length || !want.every((w) => got.filter((v) => v.rule === SESSION_EGRESS_RULE && v.where === w).length === 1)) bad.push(`${tag} 실제 올리브 꺼짐·출구 프록시 ns의 다른 출처 ExternalSecret(${into.join("·")}): 기대 ${JSON.stringify(want)}, 실제 ${JSON.stringify(got.map(fmt))}`);
  }
  return bad;
}

// 단계 olive fixtures의 일 전부. 한 프로세스로는 몇 분이 걸려 main.ts가 이 목록을 나눠 여러 프로세스에 맡긴다(checkOliveFixtures가 받는 units).
// 이름이 목록이고, 합치는 쪽(mergeOliveFixtures)이 목록의 일이 저마다 한 번씩 돌았는지 본다.
// 함수를 그대로 넣지 않는다. 둘째 매개변수가 선택인 시험(imageOverrideTests)이 fixtures를 제 옵션으로 받는다.
const SELF_TESTS: Record<string, (base: OliveInput, fixtures: Fixture[]) => string[]> = {
  renderSelfTests: (base) => renderSelfTests(base),
  listShapeTests: (base) => listShapeTests(base),
  namespaceRegexTests: () => namespaceRegexTests(),
  executorKeyTests: (base) => executorKeyTests(base),
  clusterEnableTests: (base) => clusterEnableTests(base),
  clusterWiringTests: (base) => clusterWiringTests(base),
  accountRevisionTests: (base) => accountRevisionTests(base),
  extraAccountTests: (base) => extraAccountTests(base),
  fakeMarkTests: (base) => fakeMarkTests(base),
  // 한 시험이 나머지를 합친 만큼 걸려 운영 단계마다 나눈다.
  ...Object.fromEntries(PROD_STAGES.map((s) => [`workerExecutorTests(${s[0]})`, (base: OliveInput) => workerExecutorTests(base, [s])])),
  workerSwitchValueTests: (base) => workerSwitchValueTests(base),
  imageOverrideTests: (base) => imageOverrideTests(base),
  supervisorPolicyTests: (base) => supervisorPolicyTests(base),
  olivePkiTests: (base) => olivePkiTests(base),
  testValueTests: (base) => testValueTests(base),
  frontDoorTests: (base) => frontDoorTests(base),
  frontDoorLinkTests: (base) => frontDoorLinkTests(base),
  frontSwitchTests: (base) => frontSwitchTests(base),
  supervisorAdminTests: (base) => supervisorAdminTests(base),
  containerLimitsTests: (base) => containerLimitsTests(base),
  supervisorInitTests: (base) => supervisorInitTests(base),
  roleProfileTests: (base) => roleProfileTests(base),
  sessionEgressTests: (base) => sessionEgressTests(base),
  sessionPodTests: (base) => sessionPodTests(base),
  sessionSwitchTests: (base) => sessionSwitchTests(base),
  ledgerCopyTests: (base) => ledgerCopyTests(base),
  observationRelayTests: (base) => observationRelayTests(base),
  diagnosisTests: (base) => diagnosisTests(base),
  authorTests: (base) => authorTests(base),
  reviewerTests: (base) => reviewerTests(base),
  readerTests: (base) => readerTests(base),
  readerOffTests: (base) => readerOffTests(base),
  memoTests: (base) => memoTests(base),
  replyStartTests: (base) => replyStartTests(base),
  cardPathsTests: (base) => cardPathsTests(base),
  knowledgeTests: (base) => knowledgeTests(base),
  rememberTests: (base) => rememberTests(base),
  learnTests: (base) => learnTests(base),
  forgetTests: (base) => forgetTests(base),
  changeNotesTests: (base) => changeNotesTests(base),
  authorStopTests: (base) => authorStopTests(base),
  oliveOffTests: () => oliveOffTests(),
  listedSessionTest,
  sessionOnlyClientTests,
};
const fixtureFiles = (): string[] => gitFiles(`${FIXTURE_DIR}/*.yaml`);
const fixtureUnit = (control: string, file: string) => `${control} ${file}`;
export const oliveFixtureUnits = (): string[] => [...Object.keys(SELF_TESTS), ...EXPECTED_CONTROLS.flatMap((c) => fixtureFiles().map((f) => fixtureUnit(c, f)))];

// 일의 목록을 n묶음으로 나눈다. 시간은 이름 있는 시험의 어림(초)과 fixture 짝 하나의 어림이다. 틀리면 묶음의 끝나는 때만 어긋난다.
const UNIT_SECONDS: Record<string, number> = { ...Object.fromEntries(PROD_STAGES.map(([s]) => [`workerExecutorTests(${s})`, 16])), frontDoorTests: 15, oliveOffTests: 20, frontDoorLinkTests: 8, authorTests: 7, testValueTests: 5, imageOverrideTests: 5, reviewerTests: 9, memoTests: 9, replyStartTests: 7, cardPathsTests: 7, knowledgeTests: 7, rememberTests: 9, learnTests: 9, forgetTests: 7, changeNotesTests: 10, authorStopTests: 10, roleProfileTests: 4 };
export const oliveFixtureParts = (n: number): string[][] => balance(oliveFixtureUnits(), n, (u) => UNIT_SECONDS[u] ?? (Object.hasOwn(SELF_TESTS, u) ? 2 : 0.1));

// ran: 실제로 돈 일. covered: 음성 fixture가 돈 규칙. ms: 이름 있는 시험마다 걸린 시간.
export type OliveFixturePart = { violations: Violation[]; ran: string[]; covered: string[]; ms: Record<string, number> };

export function checkOliveFixtures(input: OliveInput, units: string[]): OliveFixturePart {
  const part: OliveFixturePart = { violations: [], ran: [], covered: [], ms: {} };
  const out = part.violations;
  const base = authorOffBase(input);
  if (typeof base === "string") {
    out.push({ rule: "fixture", where: "tools/ci/olive.ts authorOffBase", message: base });
    return part;
  }
  const fixtures: Fixture[] = [];
  for (const f of fixtureFiles()) {
    const fx = readFixture(f);
    if (typeof fx === "string") out.push({ rule: "fixture", where: f, message: fx });
    else fixtures.push(fx);
  }
  for (const [name, test] of Object.entries(SELF_TESTS)) {
    if (!units.includes(name)) continue;
    const t0 = performance.now();
    for (const m of test(base, fixtures)) out.push({ rule: "fixture", where: `tools/ci/olive.ts ${name}`, message: m });
    part.ran.push(name);
    part.ms[name] = Math.round(performance.now() - t0);
  }
  if (units.every((u) => Object.hasOwn(SELF_TESTS, u))) return part;
  const off = prodFrontDoorOff(base);
  if (typeof off === "string") {
    out.push({ rule: "fixture", where: FIXTURE_DIR, message: off });
    return part;
  }
  const { controls, errors } = buildControls(off, fixtures);
  out.push(...errors);
  const got = controls.map(([n]) => n);
  if (JSON.stringify(got) !== JSON.stringify(EXPECTED_CONTROLS)) out.push({ rule: "fixture", where: FIXTURE_DIR, message: `대조군이 ${EXPECTED_CONTROLS.length}개(${EXPECTED_CONTROLS.join("·")})가 아니다: ${got.join("·")}` });
  const t0 = performance.now();
  const run = runFixtures(controls, fixtures, new Set(units));
  part.ms.fixtures = Math.round(performance.now() - t0);
  out.push(...run.out);
  part.ran.push(...run.ran);
  part.covered.push(...run.covered);
  return part;
}

// 나눠 돌린 결과를 합친다. 목록의 일이 하나라도 돌지 않았거나 두 번 돌았으면 실패다. 묶음 하나가 조용히 빠지면 그 사례의 검사가 사라진다.
export function mergeOliveFixtures(parts: OliveFixturePart[], units: string[] = oliveFixtureUnits()): Violation[] {
  // 입력을 만드는 실패는 묶음마다 똑같이 난다. 한 번만 보인다.
  const out = [...new Map(parts.flatMap((p) => p.violations).map((v) => [fmt(v), v])).values()];
  const ran = parts.flatMap((p) => p.ran);
  const counts = new Map<string, number>();
  for (const u of ran) counts.set(u, (counts.get(u) ?? 0) + 1);
  const wrong = [...units.filter((u) => counts.get(u) !== 1).map((u) => `${u}(${counts.get(u) ?? 0}번)`), ...[...counts.keys()].filter((u) => !units.includes(u)).map((u) => `${u}(목록에 없음)`)];
  if (wrong.length > 0) out.push({ rule: "fixture", where: FIXTURE_DIR, message: `한 번씩 돌아야 할 일 ${units.length}개 가운데 ${wrong.length}개가 어긋났다: ${wrong.slice(0, 10).join(", ")}${wrong.length > 10 ? " …" : ""}` });
  const covered = new Set(parts.flatMap((p) => p.covered));
  for (const r of OLIVE_RULES) if (!covered.has(r)) out.push({ rule: "fixture", where: FIXTURE_DIR, message: `규칙 ${r}의 음성 fixture가 없다` });
  console.log(`olive fixture ${fixtureFiles().length}개 × 대조군 ${EXPECTED_CONTROLS.length}개(${EXPECTED_CONTROLS.join("·")}), 자체 시험 ${Object.keys(SELF_TESTS).length}개, 묶음 ${parts.length}개, 돈 일 ${ran.length}개`);
  return out;
}

// mergeOliveFixtures의 음성 사례. hush: 합치는 함수의 요약 줄을 가린다(cli-tests.ts quietly).
export function checkOliveFixtureMerge(hush: <T>(fn: () => T) => T): Violation[] {
  const units = ["t", "c f1", "c f2"];
  const part = (ran: string[], over: Partial<OliveFixturePart> = {}): OliveFixturePart => ({ violations: [], ran, covered: OLIVE_RULES, ms: {}, ...over });
  const broken: Violation = { rule: "fixture", where: "x", message: "x" };
  const wrong = (n: number, what: string) => `한 번씩 돌아야 할 일 3개 가운데 ${n}개가 어긋났다: ${what}`;
  const cases: [string, OliveFixturePart[], string[]][] = [
    ["모두 돎", [part(["t"]), part(["c f1", "c f2"])], []],
    ["묶음 하나가 빠짐", [part(["t"])], [wrong(2, "c f1(0번), c f2(0번)")]],
    ["두 번 돎", [part(["t"]), part(["c f1", "c f2", "t"])], [wrong(1, "t(2번)")]],
    ["목록 밖의 일", [part([...units, "z"])], [wrong(1, "z(목록에 없음)")]],
    ["묶음의 위반", [part(["t"]), part(["c f1", "c f2"], { violations: [broken] })], ["x"]],
    ["두 묶음의 같은 위반", [part(["t"], { violations: [broken] }), part(["c f1", "c f2"], { violations: [broken] })], ["x"]],
    ["규칙 하나의 음성 fixture가 없음", [part(units, { covered: OLIVE_RULES.slice(1) })], [`규칙 ${OLIVE_RULES[0]}의 음성 fixture가 없다`]],
  ];
  return cases.flatMap(([name, parts, want]) => {
    const got = hush(() => mergeOliveFixtures(parts, units)).map((v) => v.message);
    return JSON.stringify(got) === JSON.stringify(want) ? [] : [{ rule: "ci-runner", where: `olive fixtures 합치기: ${name}`, message: `${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` }];
  });
}

// 대조군마다 fixture를 얹어 본다. units에 없는 짝은 지나간다. 대조군 자체의 위반은 그 대조군의 fixture를 하나라도 맡은 묶음이 본다.
function runFixtures(controls: [string, OliveInput][], fixtures: Fixture[], units: Set<string>): { out: Violation[]; covered: Set<string>; ran: string[] } {
  const out: Violation[] = [];
  const covered = new Set<string>();
  const ran: string[] = [];
  for (const [name, control] of controls) {
    const mine = fixtures.filter((fx) => units.has(fixtureUnit(name, fx.file)));
    if (mine.length === 0) continue;
    const where = (f: string) => `${f} (대조군 ${name})`;
    const hits = allChecks(control);
    if (hits.length > 0) out.push({ rule: "fixture", where: `${FIXTURE_DIR} (대조군 ${name})`, message: `대조군이 걸렸다: ${hits.map(fmt).join("; ")}` });
    for (const fx of mine) {
      ran.push(fixtureUnit(name, fx.file));
      const input = structuredClone(control);
      const err = applyPatch(input, fx.ops);
      if (err) {
        out.push({ rule: "fixture", where: where(fx.file), message: err });
        continue;
      }
      const got = allChecks(input);
      if (fx.expect === "pass") {
        if (got.length > 0) out.push({ rule: "fixture", where: where(fx.file), message: `양성 fixture가 걸렸다: ${got.map(fmt).join("; ")}` });
        continue;
      }
      covered.add(fx.rule!);
      const expected = got.filter((v) => v.rule === fx.rule && v.message.includes(fx.match!));
      if (expected.length === 0) out.push({ rule: "fixture", where: where(fx.file), message: `${fx.rule}(${fx.match})가 걸리지 않았다(걸린 것: ${got.map(fmt).join("; ") || "없음"})` });
      else if (fx.count !== undefined && expected.length !== fx.count) out.push({ rule: "fixture", where: where(fx.file), message: `${fx.rule}(${fx.match})가 # count의 ${fx.count}건이 아니라 ${expected.length}건이다: ${expected.map(fmt).join("; ")}` });
      // 모든 위반이 기대한 규칙·메시지(또는 # also의 규칙)여야 한다. 다른 위반이 섞이면 대상 검사가 사라져도 fixture가 초록으로 남는다.
      const other = got.filter((v) => (v.rule !== fx.rule || !v.message.includes(fx.match!)) && !fx.also.has(v.rule));
      if (other.length > 0) out.push({ rule: "fixture", where: where(fx.file), message: `기대하지 않은 위반: ${other.map(fmt).join("; ")}` });
      for (const r of fx.also) if (!got.some((v) => v.rule === r)) out.push({ rule: "fixture", where: where(fx.file), message: `# also의 ${r}가 걸리지 않았다(낡은 줄이면 지운다)` });
    }
  }
  return { out, covered, ran };
}

// namespaceRegexOpens의 문법 경계. 기대 값은 Go regexp.MatchString(ESO가 쓰는 엔진)의 결과이고, undefined는 풀지 않는 문법이다.
function namespaceRegexTests(): string[] {
  const cases: [string, string, boolean | undefined][] = [
    ["^app-[a-z0-9-]+$", "app-homelab-bot", true],
    ["^app-[a-z0-9-]+$", "olive-reader", false],
    ["^app-[a-z0-9-]+$", "foo-app-bar", false],
    ["app-", "foo-app-bar", true],
    ["-reader$", "olive-reader", true],
    ["-reader$", "olive-reader-x", false],
    ["olive", "olive-diagnosis", true],
    ["^olive-reader$", "olive-reader", true],
    ["^olive-[a-z]*$", "olive-", true],
    ["^olive-[0-9]+$", "olive-reader", false],
    ["^[a-z-]+r$", "olive-reader", true],
    ["^$", "olive-reader", false],
    ["", "olive-reader", true],
    ["[[:lower:]]", "q", undefined],
    ["o.ive", "olive", undefined],
    ["^OLIVE$", "olive", undefined],
    ["^(olive|app)-x$", "olive-x", undefined],
    ["[^a]", "olive", undefined],
    ["olive-reade?r", "olive-reader", undefined],
    ["a\\-b", "a-b", undefined],
    ["[a-]", "-", true],
    ["[z-a]", "a", undefined],
    ["[0-z]", "a", undefined],
  ];
  return cases.filter(([re, ns, want]) => namespaceRegexOpens(re, ns) !== want).map(([re, ns, want]) => `${JSON.stringify(re)} → ${ns}: 기대 ${want}, 결과 ${namespaceRegexOpens(re, ns)}`);
}
