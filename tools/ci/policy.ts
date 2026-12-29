// 렌더 결과 정책 검사(설계 C.4.6 "렌더 결과 정책"). 입력은 render.ts의 Doc 목록이고, 위반 목록을 돌려준다.
// 규칙마다 "대상 0건이면 실패"는 main.ts가 아니라 여기서 센다(L40). 앱이 없는 저장소처럼 대상이 0일 수 있는 규칙은
// 세지 않는다.
import { type Doc, type Violation, MODEL_RELAY_LANES, SYNC_OPTIONS, effectiveSources, gitFiles, modelRelayOf, modelRelayWorkerLane, podObjectRefs, protectedRes, readText, sameRepo } from "./lib";

// 렌더에 나오는 상류 매니페스트의 예외. Argo CD는 공식 install.yaml을 그대로 쓴다(설계 C.3.3).
// 이미지는 install.yaml에 적힌 태그로 받고(digest 아님), 자원 상한이 없고, 빈 Secret 둘을 낸다. 값은 저장소에 없다.
// 예외는 platform/argocd 렌더 안의 알려진 상류 리소스와 상류 이미지에만 건다. 같은 kustomization에 로컬 워크로드를
// 더하거나 patch로 이미지를 바꾸면 예외가 적용되지 않는다.
const UPSTREAM_ARGOCD_ORIGIN = /:platform\/argocd$/;
// 상류 워크로드와 그 컨테이너(initContainers / containers 이름, 순서 그대로). 예외는 이 집합과 정확히 같을 때만이다.
// patch로 sidecar·initContainer를 더하면(허용된 상류 이미지를 써도) 예외가 사라지고 일반 검사를 받는다.
const UPSTREAM_ARGOCD_WORKLOADS: Record<string, { init: string[]; containers: string[] }> = {
  "Deployment/argocd-applicationset-controller": { init: [], containers: ["argocd-applicationset-controller"] },
  "Deployment/argocd-dex-server": { init: ["copyutil"], containers: ["dex"] },
  "Deployment/argocd-notifications-controller": { init: [], containers: ["argocd-notifications-controller"] },
  "Deployment/argocd-redis": { init: ["secret-init"], containers: ["redis"] },
  "Deployment/argocd-repo-server": { init: ["copyutil"], containers: ["argocd-repo-server"] },
  "Deployment/argocd-server": { init: [], containers: ["argocd-server"] },
  "StatefulSet/argocd-application-controller": { init: [], containers: ["argocd-application-controller"] },
};
const UPSTREAM_ARGOCD_IMAGES = new Set([
  "quay.io/argoproj/argocd:v3.6.6",
  "ghcr.io/dexidp/dex:v2.46.0",
  "public.ecr.aws/docker/library/redis:8.10.1-alpine",
]);
const UPSTREAM_ARGOCD_SECRETS = new Set(["argocd-secret", "argocd-notifications-secret"]);

function upstreamArgocdWorkload(d: Doc, spec: any): boolean {
  const want = UPSTREAM_ARGOCD_WORKLOADS[`${d.obj.kind}/${d.obj.metadata?.name}`];
  if (!UPSTREAM_ARGOCD_ORIGIN.test(d.origin) || !want) return false;
  const init: any[] = spec.initContainers ?? [];
  const main: any[] = spec.containers ?? [];
  const names = (cs: any[]) => JSON.stringify(cs.map((c) => c.name));
  return (
    names(init) === JSON.stringify(want.init) &&
    names(main) === JSON.stringify(want.containers) &&
    [...init, ...main].every((c) => UPSTREAM_ARGOCD_IMAGES.has(String(c.image)))
  );
}

export const WORKLOAD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "ReplicationController", "Job", "CronJob", "Pod"]);
const DIGEST_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;
const PUBLIC_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.ukyi\.app$/;
// Tailscale 기기 이름: 문자로 시작하고 끝나는 DNS 라벨(tailscale.com custom-machine-names).
const TAILNET_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z])?$/;
// Ingress가 아닌 tailnet 기기 이름. 같은 이름의 Ingress 프록시가 생기면 뒤에 붙은 쪽 이름이 바뀐다.
// go·vm-go는 D-30 리다이렉터, tailscale-operator는 operator(platform/root/templates/tailscale.yaml),
// 노드(호스트는 tailnet 기기)는 host/clusters/*.env의 TAILNET_DEVICE_NAME이고, 비면 NODE_NAME이다. 둘 다 예약한다.
const RESERVED_TAILNET_NAMES = new Set(["go", "vm-go", "tailscale-operator", "vm-tailscale-operator", ...nodeNames()]);

function nodeNames(): string[] {
  return gitFiles("host/clusters/*.env").flatMap((f) =>
    readText(f)
      .split("\n")
      .map((l) => l.match(/^(?:NODE_NAME|TAILNET_DEVICE_NAME)=["']?([a-z0-9-]+)["']?\s*$/)?.[1])
      .filter((x): x is string => !!x),
  );
}

export const READONLY_LABEL = "homelab.ukyi.app/readonly";
const READONLY_VERBS = new Set(["get", "list", "watch"]);
// 읽기 전용 역할이 가지면 안 되는 자원. Secret·임의 ConfigMap·로그·exec는 봇 R05~R06과 같이 막는다(설계 C.8).
const READONLY_FORBIDDEN_RESOURCES = new Set([
  "secrets",
  "configmaps",
  "pods/log",
  "pods/exec",
  "pods/attach",
  "pods/portforward",
  "pods/proxy",
  "services/proxy",
  "nodes/proxy",
  "serviceaccounts/token",
]);
// 봇 읽기 계정 SA. 이 SA를 포함하는 주체를 묶는 바인딩은 읽기 전용 라벨이 붙은 역할만 가리켜야 한다(roleRef 우회, L30).
// SA는 system:serviceaccounts, system:serviceaccounts:<ns>, system:authenticated 그룹에 자동으로 든다.
const READONLY_SUBJECTS = new Set(["bot-reader"]);
function coversReader(s: any): boolean {
  if (s?.kind === "ServiceAccount") return READONLY_SUBJECTS.has(s.name);
  if (s?.kind === "User") return /^system:serviceaccount:[^:]+:bot-reader$/.test(String(s.name));
  if (s?.kind === "Group") return /^system:(serviceaccounts(:.+)?|authenticated)$/.test(String(s.name));
  return false;
}

// 관측 중계(platform/olive/templates/observation-relay.yaml)의 SA와 역할 이름. 진단 모델의 조회가 이 토큰으로 API 서버에 닿아 bot-reader보다 좁게 본다:
// 이 ns의 SA와 이 역할은 ClusterRoleBinding 하나로 서로만 묶고, 역할의 권한은 아래 표와 정확히 같다.
export const OBSERVATION = { ns: "olive-observation", sa: "observation-relay", role: "olive-observation-relay" };
const OBSERVATION_VERBS = new Set(["get", "list"]);
// 그 역할이 읽는 리소스의 전부(그룹 → 리소스). ukyi-app/olive src/observation/resources.ts의 표를 옮긴 것이고 CI는 그 저장소를 읽지 못한다.
// 역할과 따로 적는다: 역할만 넓히는 PR이 여기서 걸린다. 저쪽보다 좁으면 중계가 그 리소스에 upstream_forbidden을 낸다.
const OBSERVATION_RESOURCES: Record<string, string[]> = {
  "": ["pods", "services", "events", "nodes", "namespaces", "persistentvolumes", "persistentvolumeclaims"],
  apps: ["deployments", "replicasets", "statefulsets", "daemonsets"],
  batch: ["jobs", "cronjobs"],
  "networking.k8s.io": ["ingresses"],
  "events.k8s.io": ["events"],
  "postgresql.cnpg.io": ["clusters", "databases", "backups", "scheduledbackups"],
  "external-secrets.io": ["externalsecrets"],
  "argoproj.io": ["applications"],
  "cert-manager.io": ["certificates", "certificaterequests", "issuers", "clusterissuers"],
  "acme.cert-manager.io": ["orders", "challenges"],
};
// 빈 namespace의 SA 주체는 바인딩의 ns로 풀린다. SA 이름은 보지 않는다(그 ns의 default SA도 이 규칙을 받는다).
function coversObservation(s: any, bindingNs: string | undefined): boolean {
  if (s?.kind === "ServiceAccount") return (s.namespace || bindingNs) === OBSERVATION.ns;
  if (s?.kind === "User") return String(s.name).startsWith(`system:serviceaccount:${OBSERVATION.ns}:`);
  if (s?.kind === "Group") return ["system:serviceaccounts", `system:serviceaccounts:${OBSERVATION.ns}`, "system:authenticated"].includes(String(s.name));
  return false;
}

// 목록 문서의 items를 펼친다. Argo CD v3.6.6(reposerver/repository/repository.go GenerateManifests)은 apimachinery
// Unstructured.IsList로 목록을 고른다. kind와 상관없이 최상위 items가 배열이면 목록이다(v1 List, JobList 등 <종류>List 모두).
// kind만 보면 JobList 안의 Job이 검사에서 빠진다. 항목은 목록과 같은 Application에서 렌더됐으므로 부모의 유효 ns(destination)를 물려받는다.
// Argo CD처럼 한 겹만 편다. 타입을 생략한 자식과 목록 안의 목록은 render.ts listShapeErrors가 렌더·호스트 입력에서 거절한다.
export function expand(docs: Doc[]): Doc[] {
  return docs.flatMap((d) => (Array.isArray(d.obj?.items) ? d.obj.items.map((obj: any) => ({ origin: d.origin, obj, ns: d.ns })) : [d]));
}

export function podSpec(obj: any): any | undefined {
  switch (obj.kind) {
    case "Pod":
      return obj.spec;
    case "CronJob":
      return obj.spec?.jobTemplate?.spec?.template?.spec;
    default:
      return obj.spec?.template?.spec;
  }
}

export function id(d: Doc): string {
  const ns = d.obj.metadata?.namespace ? `${d.obj.metadata.namespace}/` : "";
  return `${d.origin} ${d.obj.kind}/${ns}${d.obj.metadata?.name}`;
}

// kind: Secret 0건(설계 C.6.2). 시크릿 값은 Infisical에만 있고 Kubernetes Secret은 ESO가 만든다.
export function checkNoSecrets(docs: Doc[]): Violation[] {
  docs = expand(docs);
  return docs
    .filter((d) => d.obj.kind === "Secret" && d.obj.apiVersion === "v1")
    // 값 필드(data, stringData, binaryData 등)가 하나도 없는 상류 Secret만 예외다. 허용 키 밖이 있으면 걸린다.
    .filter(
      (d) =>
        !(
          UPSTREAM_ARGOCD_ORIGIN.test(d.origin) &&
          UPSTREAM_ARGOCD_SECRETS.has(d.obj.metadata?.name) &&
          Object.keys(d.obj).every((k) => ["apiVersion", "kind", "metadata", "type"].includes(k))
        ),
    )
    .map((d) => ({ rule: "no-secret", where: id(d), message: "kind: Secret을 렌더한다. 값은 Infisical, 사본은 ExternalSecret으로" }));
}

// L27 이미지는 digest로(sha256: + 64자. 접두만 재면 sha256:deadbeef가 통과한다), L28 requests와 memory limit.
export function checkWorkloads(docs: Doc[]): Violation[] {
  docs = expand(docs);
  const out: Violation[] = [];
  let seen = 0;
  for (const d of docs) {
    if (!WORKLOAD_KINDS.has(d.obj.kind)) continue;
    const spec = podSpec(d.obj) ?? {};
    const containers = [...(spec.initContainers ?? []), ...(spec.containers ?? [])];
    // image volume(Kubernetes 1.36 stable)도 OCI 참조를 끌어온다. 상류 예외보다 먼저, 모든 워크로드에 본다.
    for (const v of spec.volumes ?? []) {
      if (v?.image !== undefined && !(typeof v.image.reference === "string" && DIGEST_IMAGE.test(v.image.reference))) {
        out.push({ rule: "image-digest", where: `${id(d)} volume ${v.name}`, message: `image volume이 digest 고정이 아니다: ${v.image?.reference} (L27)` });
      }
    }
    if (upstreamArgocdWorkload(d, spec)) continue;
    seen++;
    if (containers.length === 0) out.push({ rule: "workload", where: id(d), message: "컨테이너가 없다" });
    for (const c of containers) {
      const where = `${id(d)} container ${c.name}`;
      if (typeof c.image !== "string" || !DIGEST_IMAGE.test(c.image)) {
        out.push({ rule: "image-digest", where, message: `이미지가 digest 고정이 아니다: ${c.image} (L27)` });
      }
      const r = c.resources ?? {};
      for (const [k, v] of [
        ["requests.cpu", r.requests?.cpu],
        ["requests.memory", r.requests?.memory],
        ["limits.memory", r.limits?.memory],
      ]) {
        if (v === undefined || v === null || v === "") out.push({ rule: "resources", where, message: `${k}가 없다 (L28)` });
      }
    }
  }
  if (seen === 0) out.push({ rule: "workload", where: "render", message: "검사한 워크로드가 0개다(L40)" });
  return out;
}

// L31 자기 저장소를 가리키는 Argo CD 참조는 main. 공유 차트만 자기 태그(app-chart-v*, data-chart-v*)다.
// ApplicationSet git 생성기의 키는 targetRevision이 아니라 revision이라 따로 본다.
// 정확한 릴리스 태그의 전체 ref만. 접두만 보면 app-chart-v-dev 같은 움직이는 브랜치를 가리킬 수 있고, 짧은 이름은
// Argo CD가 같은 이름의 브랜치로 풀 수 있다(render.ts는 refs/tags/로 렌더하므로 검사한 차트와 배포 차트가 갈린다).
// ApplicationSet 템플릿은 앱마다 고른 버전을 쓰므로 그 템플릿 식 하나만 더 받는다(값은 차트 schema가 semver로 묶는다).
const CHART_TAGS: Record<string, RegExp> = {
  "platform/charts/app": /^refs\/tags\/app-chart-v(\d+\.\d+\.\d+|\{\{ \.chartVersion \}\})$/,
  "platform/charts/app-data": /^refs\/tags\/data-chart-v(\d+\.\d+\.\d+|\{\{ \.chartVersion \}\})$/,
};

// 외부 source는 움직이지 않는 revision만: Helm 차트는 정확한 semver, 그 밖(git)은 40자 커밋 SHA.
// 외부 차트는 렌더하지 않으므로(외부 레지스트리 조회는 필수 검사 밖) 이 검사가 유일한 그물이다.
// semver.org의 권장 정규식(선행 0·빈 식별자 거부)에 v 접두를 더해 둔다. build 메타데이터(+...)는 받지 않는다.
const EXACT_SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-((0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

function checkRevision(where: string, src: any, out: Violation[]): void {
  if (!src) return;
  if (!sameRepo(src.repoURL)) {
    const rev = src.targetRevision ?? src.revision;
    const ok = src.chart ? typeof rev === "string" && EXACT_SEMVER.test(rev) : typeof rev === "string" && /^[0-9a-f]{40}$/.test(rev);
    if (!ok) out.push({ rule: "revision", where, message: `외부 source의 revision이 고정값이 아니다(차트는 정확한 semver, git은 커밋 SHA): ${src.repoURL} ${rev}` });
    return;
  }
  const rev = src.targetRevision ?? src.revision;
  const tag = src.path ? CHART_TAGS[src.path] : undefined;
  if (tag) {
    if (typeof rev !== "string" || !tag.test(rev)) out.push({ rule: "revision", where, message: `공유 차트 ${src.path}는 자기 태그의 전체 ref(refs/tags/<이름>-vX.Y.Z)로 고정한다: ${rev}` });
    return;
  }
  if (rev !== "main") out.push({ rule: "revision", where, message: `자기 저장소 참조의 revision이 main이 아니다: ${rev} (L31)` });
}

// 외부 차트의 이미지 판을 차트 버전과 대조하는 표. 외부 차트는 렌더하지 않아(위 checkRevision 주석) L27 digest 검사가 이 이미지에
// 닿지 않는다. Renovate는 차트(argocd 매니저, targetRevision)와 이미지(Renovate 표시 줄, regex 매니저)를 따로 찾는다.
// renovate.json의 groupName이 둘을 한 PR로 묶지만, 한쪽만 먼저 나오면 짝이 깨진 PR이 열리고 이미지가 옛 판에 남으면
// 새 차트의 CRD를 옛 컨트롤러가 다룬다.
// digest가 그 태그의 것인지는 외부 레지스트리 조회라 보지 않는다.
// tag가 undefined를 돌려주면 그 차트 버전의 이미지 판을 모른다는 뜻이고, 그것도 위반이다.
type ChartImage = {
  tag: (rev: string) => string | undefined;
  // digest 칸이 없는 차트: values의 tag에 "<태그>@sha256:<digest>"로 고정한다. 그 값 바로 위에 Renovate 표시 줄
  // (# renovate: image=<image>, 태그 없음)이 있어야 Renovate가 이미지를 올린다. 렌더된 값에는 주석이 없어 표시 줄은
  // imageMarkers가 파일에서 읽고, 같은 이미지·태그·digest의 표시 줄이 없으면 위반이다.
  paths?: { image: string; path: string[] }[];
  // values에는 digest만 있고 태그는 바로 위 Renovate 표시 줄(# renovate: image=<image>:<태그>)에만 있는 칸.
  // 표시 줄은 renovate.json의 매니저 규칙 그대로 읽는다(imageMarkers). 줄이 없거나 깨지면 태그를 모르므로 위반이다.
  marked?: { image: string; path: string[] }[];
};

const CHART_IMAGES: Record<string, ChartImage> = {
  // ESO 차트는 appVersion이 v + 차트 버전이고, 컨트롤러·webhook·cert-controller가 같은 이미지다(platform/root/templates/external-secrets.yaml).
  "https://charts.external-secrets.io external-secrets": {
    tag: (rev) => `v${rev}`,
    paths: [
      { image: "ghcr.io/external-secrets/external-secrets", path: ["image", "tag"] },
      { image: "ghcr.io/external-secrets/external-secrets", path: ["webhook", "image", "tag"] },
      { image: "ghcr.io/external-secrets/external-secrets", path: ["certController", "image", "tag"] },
    ],
  },
  // CNPG 차트는 버전과 appVersion이 따로 간다. 그래서 https://cloudnative-pg.io/charts/index.yaml 의 appVersion을 표로 옮긴다.
  // 표에 없는 차트 버전은 위반이라, 차트만 올린 PR은 이 표와 이미지 tag를 함께 고치기 전에는 ci를 통과하지 않는다.
  "https://cloudnative-pg.io/charts cloudnative-pg": {
    tag: (rev) => new Map([["0.30.0", "1.31.0"]]).get(rev),
    paths: [{ image: "ghcr.io/cloudnative-pg/cloudnative-pg", path: ["image", "tag"] }],
  },
  // sidecar(인스턴스 파드에 주입)도 plugin과 같은 판이어야 한다. 업스트림 문서는 판이 다른 sidecar를 운영에 권하지 않는다
  // (plugin-barman-cloud v0.16.0 web/docs/images.md).
  "https://cloudnative-pg.io/charts plugin-barman-cloud": {
    tag: (rev) => new Map([["0.9.0", "v0.16.0"]]).get(rev),
    paths: [
      { image: "ghcr.io/cloudnative-pg/plugin-barman-cloud", path: ["image", "tag"] },
      { image: "ghcr.io/cloudnative-pg/plugin-barman-cloud-sidecar", path: ["sidecarImage", "tag"] },
    ],
  },
  // 표는 https://traefik.github.io/charts/index.yaml 의 appVersion이다. 범위(proxy-min-version~proxy-max-version)가 아니라
  // 정확히 같아야 한다: image.tag 없이 digest만 주면 차트는 Proxy 판을 appVersion으로 보고(_helpers.tpl traefik.proxyVersion)
  // 그 판으로 값의 판 요건(requirements.yaml)과 라벨 app.kubernetes.io/version을 정한다. 이미지가 낮으면 그 판정이 거짓이 된다.
  // 차트 Chart.yaml의 traefik.io/proxy-max-version도 appVersion과 같은 값이라(43.3.0: v3.8.2), 차트보다 먼저 나온 Traefik 패치도 막힌다.
  "https://traefik.github.io/charts traefik": {
    tag: (rev) => new Map([["43.3.0", "v3.8.2"]]).get(rev),
    marked: [{ image: "docker.io/library/traefik", path: ["image", "digest"] }],
  },
  // jetstack 차트는 버전과 appVersion이 같다(charts.jetstack.io index, v1.21.3·v0.29.0). 컨트롤러·acmesolver·webhook·cainjector는
  // 따로 받지만 한 판으로 나온다. 차트만 올리면 새 CRD 위에서 옛 컨트롤러가 돈다.
  "https://charts.jetstack.io cert-manager": {
    tag: (rev) => rev,
    marked: [
      { image: "quay.io/jetstack/cert-manager-controller", path: ["image", "digest"] },
      { image: "quay.io/jetstack/cert-manager-acmesolver", path: ["acmesolver", "image", "digest"] },
      { image: "quay.io/jetstack/cert-manager-webhook", path: ["webhook", "image", "digest"] },
      { image: "quay.io/jetstack/cert-manager-cainjector", path: ["cainjector", "image", "digest"] },
    ],
  },
  "https://charts.jetstack.io cert-manager-approver-policy": {
    tag: (rev) => rev,
    marked: [{ image: "quay.io/jetstack/cert-manager-approver-policy", path: ["image", "digest"] }],
  },
};

// Renovate 표시 줄에서 읽은 이미지 하나(renovate.json customManagers의 정규식 이름 그룹).
export type ImageMarker = { file: string; depName: string; currentValue: string; currentDigest: string };
type DockerManager = { files: RegExp[]; matches: RegExp[] };

// Renovate 설정 값의 정규식 꼴은 "/…/" 또는 "/…/i"다(Renovate util/string-match.ts isRegexMatch). 그 밖(glob, "!" 부정)은
// 여기서 재현하지 않으므로 규칙을 모른다고 실패한다.
function renovateRegex(pattern: string): RegExp {
  const m = pattern.match(/^\/(.+)\/(i?)$/);
  if (!m) throw new Error(`renovate.json의 managerFilePatterns ${pattern}는 /정규식/ 꼴이 아니다. tools/ci/policy.ts imageMarkers가 읽지 못한다`);
  return new RegExp(m[1], m[2]);
}

// 표시 줄 규칙의 원천은 renovate.json의 datasource docker regex 매니저다. 사본을 두지 않아 Renovate가 읽는 태그와 ci가 대조하는 태그가
// 갈라지지 않는다. Renovate는 matchStrings를 'g' 플래그로 따로따로 전체 내용에 건다(matchStringsStrategy any,
// custom/regex/strategies.ts handleAny). 다른 strategy는 재현하지 않으므로 실패로 둔다.
function dockerManagers(): DockerManager[] {
  const cfg = JSON.parse(readText("renovate.json"));
  const managers = (cfg.customManagers ?? []).filter((m: any) => m.customType === "regex" && m.datasourceTemplate === "docker");
  if (managers.length === 0) throw new Error("renovate.json에 datasourceTemplate docker인 regex customManager가 없다. tools/ci/policy.ts imageMarkers가 표시 줄을 읽지 못한다");
  return managers.map((m: any) => {
    if ((m.matchStringsStrategy ?? "any") !== "any") throw new Error(`renovate.json docker 매니저의 matchStringsStrategy ${m.matchStringsStrategy}는 tools/ci/policy.ts imageMarkers가 재현하지 않는다`);
    return { files: m.managerFilePatterns.map(renovateRegex), matches: m.matchStrings.map((s: string) => new RegExp(s, "g")) };
  });
}

// 한 파일 내용에서 표시 줄을 찾는다. 파일 이름 규칙은 보지 않는다(fixture는 platform/ 밖에 있다).
export function imageMarkers(file: string, text: string, managers: DockerManager[] = dockerManagers()): ImageMarker[] {
  const out: ImageMarker[] = [];
  for (const mgr of managers)
    for (const re of mgr.matches)
      for (const m of text.matchAll(re)) {
        const g = m.groups ?? {};
        if (g.depName && g.currentValue && g.currentDigest) out.push({ file, depName: g.depName, currentValue: g.currentValue, currentDigest: g.currentDigest });
      }
  return out;
}

// Renovate가 저장소 경로 하나에서 읽는 표시 줄. covers는 그 경로를 읽는 docker 매니저가 있는지(managerFilePatterns, ignorePaths 뺌),
// markers는 그 매니저들로만 찾은 표시 줄이다. 경로는 파일 위치가 아니라 Renovate가 볼 경로라 fixture가 가짜 경로를 넘길 수 있다.
// ignorePaths는 Renovate filterIgnoredFiles(부분 문자열 포함 또는 minimatch dot:true)를 Bun.Glob으로 흉내 낸다.
export type RenovateDocker = { covers: (path: string) => boolean; markers: (path: string, text: string) => ImageMarker[] };
export function renovateDocker(): RenovateDocker {
  const managers = dockerManagers();
  const ignore: string[] = JSON.parse(readText("renovate.json")).ignorePaths ?? [];
  const ignored = (f: string) => ignore.some((p) => f.includes(p) || new Bun.Glob(p).match(f));
  const reading = (f: string) => (ignored(f) ? [] : managers.filter((m) => m.files.some((re) => re.test(f))));
  return { covers: (f) => reading(f).length > 0, markers: (f, text) => imageMarkers(f, text, reading(f)) };
}

// 저장소에서 Renovate가 읽는 파일의 표시 줄 전부.
let repoMarkers: ImageMarker[] | undefined;
function repoImageMarkers(): ImageMarker[] {
  if (repoMarkers) return repoMarkers;
  const r = renovateDocker();
  repoMarkers = gitFiles().filter(r.covers).flatMap((f) => r.markers(f, readText(f)));
  return repoMarkers;
}

// markers: 표시 줄 목록을 돌려주는 함수. 기본은 저장소 전체이고, fixture는 그 파일의 표시 줄을 넘긴다.
export function checkChartImages(docs: Doc[], markers: () => ImageMarker[] = repoImageMarkers): Violation[] {
  const out: Violation[] = [];
  for (const d of expand(docs)) {
    if (d.obj.kind !== "Application" || !d.obj.apiVersion?.startsWith("argoproj.io/")) continue;
    for (const s of effectiveSources(d.obj.spec)) {
      const rule = CHART_IMAGES[`${s?.repoURL} ${s?.chart}`];
      if (!rule) continue;
      const want = rule.tag(String(s.targetRevision));
      if (want === undefined) {
        out.push({ rule: "chart-image", where: `${id(d)} ${s.chart}`, message: `차트 ${s.targetRevision}의 이미지 판을 모른다. 차트 index의 appVersion을 tools/ci/policy.ts CHART_IMAGES에 더하고 이미지 tag도 그 판으로 옮긴다` });
        continue;
      }
      const values = s.helm?.valuesObject;
      for (const { image, path } of rule.paths ?? []) {
        const where = `${id(d)} ${s.chart} ${path.join(".")}`;
        const got = path.reduce((o: any, k) => o?.[k], values);
        const m = typeof got === "string" ? got.match(/^(.+)@(sha256:[0-9a-f]{64})$/) : null;
        if (m?.[1] !== want) {
          out.push({ rule: "chart-image", where, message: `이미지 태그가 ${want}@sha256:<64 hex>(차트 ${s.targetRevision}의 이미지)가 아니다: ${got}` });
          continue;
        }
        // 판이 맞아도 표시 줄이 없거나 깨지면 Renovate가 이 이미지를 찾지 못해 다음 차트 PR에서 이미지만 옛 판에 남는다.
        if (!markers().some((x) => x.depName === image && x.currentValue === want && x.currentDigest === m[2]))
          out.push({ rule: "chart-image", where, message: `값 바로 위에 Renovate 표시 줄(# renovate: image=${image})이 없거나 renovate.json 규칙과 맞지 않아 Renovate가 이 이미지를 올리지 못한다` });
      }
      for (const { image, path } of rule.marked ?? []) {
        const where = `${id(d)} ${s.chart} ${path.join(".")}`;
        const got = path.reduce((o: any, k) => o?.[k], values);
        if (typeof got !== "string" || !/^sha256:[0-9a-f]{64}$/.test(got)) {
          out.push({ rule: "chart-image", where, message: `이미지 digest가 sha256:<64 hex>가 아니다: ${got}` });
          continue;
        }
        // 렌더된 값에는 주석이 없어 표시 줄을 digest로 잇는다. 정규식이 표시 줄과 바로 아래 digest 줄을 한 번에 잡으므로 짝이 맞다.
        const tags = [...new Set(markers().filter((x) => x.depName === image && x.currentDigest === got).map((x) => x.currentValue))];
        if (tags.length === 0) out.push({ rule: "chart-image", where, message: `digest 바로 위에 Renovate 표시 줄(# renovate: image=${image}:<태그>)이 없거나 renovate.json 규칙과 맞지 않아 태그를 모른다(차트 ${s.targetRevision}의 이미지는 ${want})` });
        else if (tags.length > 1) out.push({ rule: "chart-image", where, message: `같은 digest의 표시 줄 태그가 여럿이다(${tags.join(", ")}). 차트 ${s.targetRevision}의 이미지 ${want} 하나로 맞춘다` });
        else if (tags[0] !== want) out.push({ rule: "chart-image", where, message: `이미지 태그가 ${want}(차트 ${s.targetRevision}의 이미지)가 아니다: ${tags[0]}` });
      }
    }
  }
  return out;
}

function walkGenerators(gens: any[] | undefined, where: string, out: Violation[]): void {
  for (const g of gens ?? []) {
    if (g.git) checkRevision(`${where} generator.git`, g.git, out);
    walkGenerators(g.matrix?.generators, where, out);
    walkGenerators(g.merge?.generators, where, out);
  }
}

// spec.sourceHydrator가 있으면 Argo CD v3.6.6 GetSource·GetSources가 source·sources 대신 syncSource를 돌려준다(types.go).
// effectiveSources는 그 필드를 보지 않으므로 렌더와 위 revision 검사를 비켜 간다. 쓰지 않는 기능이라 두지 않는다.
const HYDRATOR_MESSAGE = "spec.sourceHydrator를 두지 않는다(있으면 Argo CD가 source·sources 대신 syncSource로 동기화해 ci 렌더와 revision 검사를 비켜 간다)";

export function checkRevisions(docs: Doc[]): Violation[] {
  docs = expand(docs);
  const out: Violation[] = [];
  let seen = 0;
  for (const d of docs) {
    const where = id(d);
    if (d.obj.kind === "Application" && d.obj.apiVersion?.startsWith("argoproj.io/")) {
      seen++;
      for (const s of effectiveSources(d.obj.spec)) checkRevision(where, s, out);
      if (d.obj.spec?.sourceHydrator !== undefined) out.push({ rule: "revision", where, message: HYDRATOR_MESSAGE });
    }
    if (d.obj.kind === "ApplicationSet" && d.obj.apiVersion?.startsWith("argoproj.io/")) {
      seen++;
      for (const s of effectiveSources(d.obj.spec?.template?.spec)) checkRevision(where, s, out);
      if (d.obj.spec?.template?.spec?.sourceHydrator !== undefined) out.push({ rule: "revision", where, message: HYDRATOR_MESSAGE });
      walkGenerators(d.obj.spec?.generators, where, out);
    }
  }
  if (seen === 0) out.push({ rule: "revision", where: "render", message: "검사한 Argo CD Application이 0개다(L40)" });
  return out;
}

// L30 읽기 전용 역할의 verb·자원과 roleRef. 라벨을 떼면 첫 검사를 피하므로, bot-reader 바인딩과 이름 homelab-readonly도 본다.
// 렌더 맥락(클러스터). 역할과 바인딩은 같은 맥락 안에서만 잇는다. 클러스터마다 같은 이름의 역할이 렌더되므로
// 하나의 맵에 넣으면 한쪽이 다른 쪽을 덮어 위반을 놓친다.
export function context(origin: string): string {
  return origin.match(/\[([a-z0-9-]+)\]/)?.[1] ?? origin;
}

// 관측 중계 역할의 권한(그룹/리소스 verb)을 표와 견준다. 읽기 밖 verb·금지 자원·와일드카드는 아래 공통 검사가 내므로 여기서 다시 내지 않는다.
function observationRole(d: Doc, labeled: boolean): Violation[] {
  const out: Violation[] = [];
  const push = (message: string) => out.push({ rule: "readonly-rbac", where: id(d), message });
  if (!labeled) push(`${OBSERVATION.role}에 라벨 ${READONLY_LABEL}이 없다`);
  const rules: any[] = d.obj.rules ?? [];
  const grants = (groups: string[], resources: string[], verbs: Iterable<string>) => groups.flatMap((g) => resources.flatMap((r) => [...verbs].map((v) => `${g === "" ? "core" : g}/${r} ${v}`)));
  const want = new Set(Object.entries(OBSERVATION_RESOURCES).flatMap(([g, rs]) => grants([g], rs, OBSERVATION_VERBS)));
  const got = new Set(rules.flatMap((r) => grants(r?.apiGroups ?? [], r?.resources ?? [], r?.verbs ?? [])));
  // 공통 검사가 낼 것을 뺀 권한. 라벨이 없으면 공통 검사가 돌지 않지만 위 라벨 위반이 이미 막는다.
  const plain = rules.flatMap((r) =>
    grants(
      (r?.apiGroups ?? []).filter((g: string) => g !== "*"),
      (r?.resources ?? []).filter((x: string) => x !== "*" && !x.endsWith("/*") && !READONLY_FORBIDDEN_RESOURCES.has(x)),
      (r?.verbs ?? []).filter((v: string) => OBSERVATION_VERBS.has(v)),
    ),
  );
  const extra = [...new Set(plain)].filter((g) => !want.has(g));
  const missing = [...want].filter((g) => !got.has(g));
  if (extra.length > 0) push(`${OBSERVATION.role}에 표(tools/ci/policy.ts OBSERVATION_RESOURCES) 밖 권한이 있다: ${extra.join(", ")}`);
  if (missing.length > 0) push(`${OBSERVATION.role}에 표(tools/ci/policy.ts OBSERVATION_RESOURCES)의 권한이 빠졌다: ${missing.join(", ")}`);
  return out;
}

export function checkReadonlyRbac(docs: Doc[]): Violation[] {
  docs = expand(docs);
  const out: Violation[] = [];
  const roles: Doc[] = docs.filter(
    (d) => (d.obj.kind === "ClusterRole" || d.obj.kind === "Role") && d.obj.apiVersion === "rbac.authorization.k8s.io/v1",
  );
  const isReadonly = (d: Doc) => d.obj.metadata?.labels?.[READONLY_LABEL] !== undefined;
  // Role·RoleBinding의 ns는 렌더한 Application의 유효 destination namespace까지 본다(metadata.namespace가 없을 때).
  const nsOf = (d: Doc) => d.obj.metadata?.namespace ?? d.ns;
  const find = (ctx: string, kind: string, name: string, ns?: string) =>
    roles.find((r) => context(r.origin) === ctx && r.obj.kind === kind && r.obj.metadata?.name === name && (kind === "ClusterRole" || (ns !== undefined && nsOf(r) === ns)));

  // 같은 맥락에 같은 역할이 둘이면 어느 쪽이 적용될지 렌더만으로 알 수 없다(Argo CD 다중 source는 뒤가 이긴다).
  // roleRef 판정이 앞의 것을 보고 통과하지 않게 중복 자체를 막는다.
  const seenRoles = new Set<string>();
  for (const d of roles) {
    const key = `${context(d.origin)}|${d.obj.kind}|${d.obj.kind === "ClusterRole" ? "" : (nsOf(d) ?? "")}|${d.obj.metadata?.name}`;
    if (seenRoles.has(key)) out.push({ rule: "readonly-rbac", where: id(d), message: "같은 렌더 맥락에 같은 kind·이름의 역할이 둘 있다" });
    seenRoles.add(key);
  }

  // 역할 문서는 하나도 빼지 않고 모두 본다.
  for (const d of roles) {
    if (d.obj.metadata?.name === "homelab-readonly" && !isReadonly(d)) {
      out.push({ rule: "readonly-rbac", where: id(d), message: `homelab-readonly에 라벨 ${READONLY_LABEL}이 없다` });
    }
    const observation = d.obj.kind === "ClusterRole" && d.obj.metadata?.name === OBSERVATION.role;
    if (observation) out.push(...observationRole(d, isReadonly(d)));
    if (!isReadonly(d)) continue;
    if (d.obj.aggregationRule) out.push({ rule: "readonly-rbac", where: id(d), message: "aggregationRule은 다른 역할의 권한을 끌어온다" });
    (d.obj.rules ?? []).forEach((rule: any, i: number) => {
      const where = `${id(d)} rules[${i}]`;
      const verbs: string[] = rule.verbs ?? [];
      const bad = verbs.filter((v) => !(observation ? OBSERVATION_VERBS : READONLY_VERBS).has(v));
      if (bad.length) out.push({ rule: "readonly-rbac", where, message: `읽기 밖 verb: ${bad.join(", ")}` });
      if (rule.nonResourceURLs) out.push({ rule: "readonly-rbac", where, message: "nonResourceURLs를 쓰지 않는다" });
      for (const g of rule.apiGroups ?? []) if (g === "*") out.push({ rule: "readonly-rbac", where, message: "apiGroups에 *" });
      for (const r of rule.resources ?? []) {
        if (r === "*" || r.endsWith("/*")) out.push({ rule: "readonly-rbac", where, message: `resources에 와일드카드: ${r}` });
        if (READONLY_FORBIDDEN_RESOURCES.has(r)) out.push({ rule: "readonly-rbac", where, message: `읽기 전용 역할이 ${r}를 읽는다` });
      }
    });
  }

  for (const d of docs) {
    const k = d.obj.kind;
    if (k !== "ClusterRoleBinding" && k !== "RoleBinding") continue;
    const subjects: any[] = d.obj.subjects ?? [];
    const ref = d.obj.roleRef ?? {};
    const target = find(context(d.origin), ref.kind, ref.name, nsOf(d));
    const refDesc = `${ref.kind}/${ref.name}`;
    const bindsReader = subjects.some(coversReader);
    if (bindsReader && !(target && isReadonly(target))) {
      out.push({ rule: "readonly-rbac", where: id(d), message: `bot-reader(또는 그 SA가 드는 그룹)를 같은 렌더의 읽기 전용 라벨 역할이 아닌 ${refDesc}에 묶는다` });
    }
    // 위 줄이 이미 낸 바인딩은 다시 내지 않는다(원인 하나에 위반 하나). 역할이 그 렌더에 있는지는 olive.ts olive-observation-relay가 본다.
    else if (subjects.some((s) => coversObservation(s, nsOf(d))) || (ref.kind === "ClusterRole" && ref.name === OBSERVATION.role)) {
      const s = subjects[0] ?? {};
      const pair = k === "ClusterRoleBinding" && ref.kind === "ClusterRole" && ref.name === OBSERVATION.role && subjects.length === 1 && s.kind === "ServiceAccount" && s.name === OBSERVATION.sa && s.namespace === OBSERVATION.ns;
      if (!pair) {
        out.push({ rule: "readonly-rbac", where: id(d), message: `관측 중계의 SA(${OBSERVATION.ns}/${OBSERVATION.sa})와 ClusterRole/${OBSERVATION.role}은 ClusterRoleBinding 하나로 서로만 묶는다(지금 ${k}, 역할 ${refDesc}, 주체 ${JSON.stringify(subjects)})` });
      }
    }
    if (ref.name === "homelab-readonly" && !target) {
      out.push({ rule: "readonly-rbac", where: id(d), message: `읽기 전용 역할 ${refDesc}가 같은 렌더에 없다` });
    }
  }
  return out;
}

// Ingress host(설계 C.3.4 공개 host 한 단계, C.3.5·D-30 tailnet 이름).
export function checkIngress(docs: Doc[]): Violation[] {
  docs = expand(docs);
  const out: Violation[] = [];
  // 같은 클러스터 안에서 host는 하나의 Ingress만 갖는다. tailnet은 같은 이름의 기기가 있으면 새 기기 이름을 바꿔
  // 선언한 주소(와 go/<이름>)로 닿지 않고, 공개 host는 Traefik이 두 Ingress를 섞는다.
  const owners = new Map<string, string>();
  // tailnet은 운영과 VM이 함께 쓴다(접두 ""와 "vm-"). 그래서 클러스터 렌더의 tailscale 이름은 클러스터를 넘어 비교한다
  // (앱 A의 foo가 VM에서 vm-foo, 앱 B의 vm-foo가 운영에서 vm-foo). 차트 시험 values 같은 비배포 렌더는 제 맥락 안에서만.
  const claim = (d: Doc, cls: string, host: string, where: string) => {
    const ctx = context(d.origin);
    const scope = cls === "tailscale" && ctx !== d.origin ? "tailnet" : ctx;
    const key = `${scope}|${cls}|${host}`;
    const prev = owners.get(key);
    if (prev && prev !== where) out.push({ rule: "ingress", where, message: `${cls} host ${host}를 ${prev}도 쓴다` });
    else owners.set(key, where);
  };
  for (const d of docs) {
    if (d.obj.kind !== "Ingress") continue;
    const cls = d.obj.spec?.ingressClassName;
    const where = id(d);
    if (cls === "traefik") {
      const rules: any[] = d.obj.spec?.rules ?? [];
      if (rules.length === 0) out.push({ rule: "ingress", where, message: "traefik Ingress에 host 규칙이 없다" });
      for (const r of rules) {
        if (typeof r.host !== "string" || !PUBLIC_HOST.test(r.host)) out.push({ rule: "ingress", where, message: `공개 host는 <이름>.ukyi.app 한 단계만: ${r.host}` });
        else claim(d, "traefik", r.host, where);
      }
      if (d.obj.spec?.defaultBackend) out.push({ rule: "ingress", where, message: "traefik Ingress에 defaultBackend를 두지 않는다(모르는 host는 404)" });
    } else if (cls === "tailscale") {
      // 이름은 tls.hosts가 정한다. rules의 host를 쓰면 tls.hosts의 이름과 같아야 한다.
      const tlsHosts: unknown[] = (d.obj.spec?.tls ?? []).flatMap((t: any) => t.hosts ?? []);
      if (tlsHosts.length === 0) out.push({ rule: "ingress", where, message: "tailscale Ingress에 tls.hosts가 없다" });
      for (const h of tlsHosts) {
        if (typeof h !== "string" || !TAILNET_NAME.test(h)) out.push({ rule: "ingress", where, message: `tailnet 이름은 문자로 시작·끝나는 DNS 라벨 하나: ${h}` });
        else if (RESERVED_TAILNET_NAMES.has(h)) out.push({ rule: "ingress", where, message: `${h}는 Ingress가 아닌 tailnet 기기(리다이렉터 D-30, operator, 노드)의 이름이라 예약돼 있다` });
        else claim(d, "tailscale", h, where);
      }
      for (const r of d.obj.spec?.rules ?? []) {
        if (r.host !== undefined && !tlsHosts.includes(r.host)) out.push({ rule: "ingress", where, message: `rules의 host ${r.host}가 tls.hosts에 없다` });
      }
    } else {
      out.push({ rule: "ingress", where, message: `ingressClassName은 traefik이나 tailscale: ${cls}` });
    }
  }
  return out;
}

// 격리 작업 공간(설계 C.8 격리 행). sandbox ns 워크로드의 자격·권한과 작업자의 프록시 주소를 본다.
// 방화벽 init(egress-firewall)은 첫 init으로 꼭 있어야 한다. 없으면 netpol 적용 전 공백과 노드 로컬 경로가 열린다.
// NET_ADMIN은 그 컨테이너에만. 다른 init·본 컨테이너가 가지면 출력 차단 규칙을 지우고 노드 로컬 경로로 나간다.
// automount만 끄면 projected serviceAccountToken 볼륨으로 여전히 토큰을 받을 수 있다.
// RoleBinding은 다른 ns에 있어도 subject로 sandbox SA를 묶을 수 있어 바인딩 ns와 subject를 둘 다 본다.
// SA는 kind: User(system:serviceaccount:sandbox:<이름>)로도 묶인다. API 서버가 SA 토큰을 그 사용자 이름으로 인증한다.
// 방화벽 init은 이름·capability만 보면 기본 DROP을 빼거나 허용 주소를 바꿔도 통과한다. 그래서 명령과 규칙 줄을
// 고정본과 맞추고(빈 줄·주석 줄은 뺀다), PROXY_IP·PROXY_PORT env도 egress-proxy Service와 맞춘다.
// 규칙이 실제로 걸리게 이미지·env·마운트도 고정한다. 아니면 PATH나 마운트로 no-op iptables를 앞세워 통과한다.
// args는 문자열 하나다. sh -c는 첫 원소만 스크립트로 돌리고 나머지는 $0·$1이 된다.
// 같은 이름의 env가 둘이면 kubelet은 뒤의 값을 쓰는데 검사가 앞의 값을 보면 어긋난다. 그래서 중복 이름을 거부한다.
// HTTPS_PROXY는 같은 렌더 맥락의 egress/egress-proxy Service clusterIP·포트여야 한다. 어긋나면 init 규칙이 허용한 주소와
// 작업자가 쓰는 주소가 달라 모든 외부 연결이 끊기거나, 다른 주소를 허용하게 된다. Service가 없으면 비교할 기준이 없어 실패로 본다.
// sandbox 구성 요소를 끄면 대상이 0이라 세지 않는다.
//
// 레인 모델 중계(올리브 O27, lib.ts MODEL_RELAY_LANES). 중계 Deployment는 DNS·인터넷 443으로 직접 나가 방화벽 init과 HTTPS_PROXY가 없다.
// 그 둘만 빼고 나머지(SA 토큰, capability, hostPath 등)는 같다. 빼 주는 대신 command·env는 model-relay.ts 규칙 3이 고정본과 맞춘다.
// 작업자 쪽: 방화벽의 중계 줄(MODEL_RELAY_IP·MODEL_RELAY_PORT), 본 컨테이너의 MODEL_RELAY_URL, NO_PROXY의 중계 IP가 같은 렌더 맥락의
// 그 레인 중계 Service와 같아야 한다. 하나만 있거나 주소가 갈리면 모델 요청이 막히거나 다른 레인 중계(다른 레인 자격)로 간다.
// Claude 작업자(WORKER_EXECUTOR claude)는 중계가 꼭 있다. 없으면 모델 호스트를 프록시에 다시 여는 쪽으로 고치기 쉽다(model-relay.ts 규칙 1이 막는다).
//
// 작업 레인 보안 조합(봇 DECISIONS "(2) 파드 실측 결과와 대가 수용"). hostUsers: false·procMount: Unmasked·Localhost 프로필은
// bwrap을 돌리려고 연 권한이고 전용 프로필은 containerd 기본의 복사본이다. worker-task의 worker 컨테이너 밖으로 번지면 그 파드의
// seccomp·AppArmor 경계가 조용히 넓어진다. 그래서 모든 ns의 워크로드를 본다. 켠 렌더는 platform/sandbox/ci/task-enabled.yaml이다.
// 옛 AppArmor 주석도 같은 효과라 함께 막는다.
// shareProcessNamespace는 pause를 PID 1로 두어 좀비를 회수하게 하려고 worker-task에 꼭 있어야 한다. 다른 파드에서는 컨테이너끼리
// 프로세스와 그 환경이 보이므로 허용하지 않는다. 정리 sweep이 PID 1과 작업자 밖을 모두 끝내므로 exec probe·lifecycle을 막는다.
// 저장 공간은 호스트 고정 크기 볼륨의 정적 PV에 묶는다. local 볼륨은 크기를 강제하지 않아 상한은 그 파일시스템에서만 온다.
// 라벨·자격·PVC도 나눈다. app: worker를 함께 달면 Service worker가 대화·리뷰 요청을 작업 파드로 보내고, 자격을 함께 붙이면
// 한 레인의 토큰만 철회한다는 분리가 사라진다.
const SANDBOX_NS = "sandbox";
const SANDBOX_TASK = "worker-task";
const SANDBOX_TASK_CONTAINER = "worker";
const SANDBOX_TASK_LABELS = { app: SANDBOX_TASK };
const SANDBOX_TASK_SECRET = "worker-task-credential-claude-subscription";
const SANDBOX_TASK_PVC = "worker-task-state";
// host/lib.sh SANDBOX_SECCOMP_DIR(kubelet seccomp 아래 homelab/)와 host/sandbox-profiles/의 정식 이름.
const SANDBOX_TASK_SECCOMP = "homelab/sandbox-worker-v1.json";
const SANDBOX_TASK_APPARMOR = "homelab-sandbox-worker-v1";
// host/lib.sh TASK_STATE_*와 같은 값. 2GiB 고정 크기 볼륨의 마운트 지점이다.
const SANDBOX_TASK_VOLUME_MOUNT = "/var/lib/taskstate/mnt";
const SANDBOX_TASK_VOLUME_SIZE = "2Gi";
// 작업 레인 밖의 Localhost 프로필 예외는 하나다. node-exporter의 systemd 수집기는 containerd 기본 AppArmor가 시스템 버스를
// 막아 실패해서, 기본값에 유닛 읽기 호출을 더한 AppArmor를 쓴다(host/sandbox-profiles/). seccomp Localhost는 받지 않는다.
const NODE_EXPORTER = { ns: "observability", kind: "DaemonSet", name: "node-exporter", container: "node-exporter" };
const NODE_EXPORTER_APPARMOR = /^homelab-sandbox-node-exporter-v\d+$/;
const SANDBOX_TASK_VOLUME_BYTES = 2147483648;
const LEGACY_PROFILE_ANNOTATION = /^(container\.apparmor\.security\.beta\.kubernetes\.io|container\.seccomp\.security\.alpha\.kubernetes\.io|seccomp\.security\.alpha\.kubernetes\.io)\//;
const podTemplateMeta = (obj: any): any => (obj.kind === "Pod" ? obj.metadata : obj.kind === "CronJob" ? obj.spec?.jobTemplate?.spec?.template?.metadata : obj.spec?.template?.metadata);

// 커밋한 프로필과 이름이 어긋나면 노드에 없는 프로필을 참조해 파드가 뜨지 않는다.
function sandboxTaskProfileFiles(): Violation[] {
  const where = "host/sandbox-profiles";
  const out: Violation[] = [];
  const seccomp = SANDBOX_TASK_SECCOMP.replace(/^homelab\//, "");
  if (!gitFiles(`host/sandbox-profiles/seccomp/${seccomp}`).length) out.push({ rule: "sandbox", where, message: `seccomp 프로필 ${seccomp}이 없다` });
  if (!readText("host/lib.sh").includes('/seccomp/homelab"')) out.push({ rule: "sandbox", where: "host/lib.sh", message: "SANDBOX_SECCOMP_DIR가 kubelet seccomp 아래 homelab이 아니다" });
  const apparmor = `host/sandbox-profiles/apparmor/${SANDBOX_TASK_APPARMOR}`;
  if (!gitFiles(apparmor).length || !readText(apparmor).includes(`\nprofile ${SANDBOX_TASK_APPARMOR} `)) out.push({ rule: "sandbox", where, message: `AppArmor 프로필 ${SANDBOX_TASK_APPARMOR}이 없다` });
  const lib = readText("host/lib.sh");
  if (!lib.includes(`TASK_STATE_MOUNT=${SANDBOX_TASK_VOLUME_MOUNT}\n`) || !lib.includes(`TASK_STATE_BYTES=${SANDBOX_TASK_VOLUME_BYTES}\n`) || !lib.includes('TASK_STATE_DATA="${TASK_STATE_MOUNT}/data"\n')) {
    out.push({ rule: "sandbox", where: "host/lib.sh", message: `TASK_STATE_* 값이 PV ${SANDBOX_TASK_PVC}와 다르다(${SANDBOX_TASK_VOLUME_MOUNT}/data, ${SANDBOX_TASK_VOLUME_BYTES}바이트)` });
  }
  return out;
}

// 저장 공간이 고정 크기 볼륨 안에 있는지. 동적 local-retain으로 돌아가거나 경로가 어긋나면 비신뢰 코드가 노드 루트 디스크를 채운다.
function checkSandboxTaskVolume(d: Doc): Violation[] {
  const out: Violation[] = [];
  const bad = (message: string) => out.push({ rule: "sandbox", where: id(d), message: `저장 공간: ${message}` });
  const s = d.obj.spec ?? {};
  if (d.obj.kind === "PersistentVolumeClaim") {
    if (s.storageClassName !== "" || s.volumeName !== SANDBOX_TASK_PVC) bad(`PVC는 storageClassName ""와 volumeName ${SANDBOX_TASK_PVC}로 정적 PV에 묶는다(지금 ${JSON.stringify(s.storageClassName)}, ${s.volumeName})`);
    if (s.resources?.requests?.storage !== SANDBOX_TASK_VOLUME_SIZE) bad(`PVC 요청이 ${SANDBOX_TASK_VOLUME_SIZE}가 아니다`);
    return out;
  }
  if (s.local?.path !== `${SANDBOX_TASK_VOLUME_MOUNT}/data` || s.hostPath !== undefined) bad(`PV는 local ${SANDBOX_TASK_VOLUME_MOUNT}/data여야 한다(마운트 지점 자체면 마운트가 빠질 때 루트 디스크로 샌다)`);
  if (s.persistentVolumeReclaimPolicy !== "Retain" || s.storageClassName !== "" || s.capacity?.storage !== SANDBOX_TASK_VOLUME_SIZE) bad(`PV는 Retain, storageClassName "", 용량 ${SANDBOX_TASK_VOLUME_SIZE}다`);
  const ref = s.claimRef ?? {};
  if (Object.keys(ref).sort().join() !== "name,namespace" || ref.name !== SANDBOX_TASK_PVC || ref.namespace !== SANDBOX_NS) bad(`claimRef는 ${SANDBOX_NS}/${SANDBOX_TASK_PVC}의 이름·ns만 적는다(uid를 적으면 재구축 때 묶이지 않는다)`);
  const terms: any[] = s.nodeAffinity?.required?.nodeSelectorTerms ?? [];
  const e = terms[0]?.matchExpressions?.[0];
  if (terms.length !== 1 || terms[0]?.matchExpressions?.length !== 1 || e?.key !== "kubernetes.io/hostname" || e?.operator !== "In" || e?.values?.length !== 1 || !e.values[0]) bad("nodeAffinity는 kubernetes.io/hostname In [노드 하나] 하나다");
  return out;
}

// 올리브 코드 작성 실행기(platform/olive/author-target.yaml). 작업 레인 밖에서 같은 조합을 쓰는 파드는 이것 하나이고, 그 안에서도 역할 컨테이너만이다.
const AUTHOR_NS = "olive-author";
const AUTHOR_DEPLOYMENT = "executor";
const AUTHOR_ROLE = "role";
const isAuthorPod = (d: Doc) => d.obj.kind === "Deployment" && (d.obj.metadata?.namespace ?? d.ns) === AUTHOR_NS && d.obj.metadata?.name === AUTHOR_DEPLOYMENT;

// 조합이 worker-task의 worker 컨테이너와 작성 실행기의 역할 컨테이너에만 있는지. 모든 ns의 워크로드에 적용한다.
// 작성 실행기에 조합이 빠짐없이 있는지는 checkOliveAuthorPod가 본다.
function checkSandboxTaskScope(d: Doc, isTask: boolean, spec: any, inSandbox: boolean): Violation[] {
  const out: Violation[] = [];
  const where = id(d);
  const push = (w: string, message: string) => out.push({ rule: "sandbox", where: w, message });
  const isAuthor = isAuthorPod(d);
  if (spec.hostUsers === false && !isTask && !isAuthor) push(where, `hostUsers: false는 ${SANDBOX_TASK}에만 쓴다`);
  if (spec.shareProcessNamespace === true && !isTask) push(where, `shareProcessNamespace: true는 ${SANDBOX_TASK}에만 쓴다`);
  const podSc = spec.securityContext ?? {};
  // 파드 수준 값은 NET_ADMIN을 든 init 방화벽까지 받는다.
  if (podSc.seccompProfile?.type === "Localhost" || podSc.appArmorProfile?.type === "Localhost") push(where, `Localhost 프로필은 파드 수준에 두지 않는다(${SANDBOX_TASK}의 ${SANDBOX_TASK_CONTAINER} 컨테이너만)`);
  if (inSandbox && (podSc.seccompProfile?.type === "Unconfined" || podSc.appArmorProfile?.type === "Unconfined")) push(where, "Unconfined 프로필을 쓰지 않는다");
  for (const k of Object.keys(podTemplateMeta(d.obj)?.annotations ?? {})) {
    if (LEGACY_PROFILE_ANNOTATION.test(k)) push(where, `프로필 주석 ${k}을 쓰지 않는다(securityContext로만 고른다)`);
  }
  const others: any[] = [...(spec.initContainers ?? []), ...(spec.ephemeralContainers ?? [])];
  for (const c of [...others, ...(spec.containers ?? [])]) {
    const allowed = !others.includes(c) && ((isTask && c.name === SANDBOX_TASK_CONTAINER) || (isAuthor && c.name === AUTHOR_ROLE));
    const sc = c.securityContext ?? {};
    const cw = `${where} container ${c.name}`;
    if (sc.procMount !== undefined && sc.procMount !== "Default" && !allowed) push(cw, `procMount: ${sc.procMount}는 ${SANDBOX_TASK}의 ${SANDBOX_TASK_CONTAINER} 컨테이너만 쓴다`);
    const nodeExporterAppArmor = (d.obj.metadata?.namespace ?? d.ns) === NODE_EXPORTER.ns && d.obj.kind === NODE_EXPORTER.kind && d.obj.metadata?.name === NODE_EXPORTER.name
      && !others.includes(c) && c.name === NODE_EXPORTER.container && sc.seccompProfile?.type !== "Localhost"
      && sc.appArmorProfile?.type === "Localhost" && NODE_EXPORTER_APPARMOR.test(sc.appArmorProfile?.localhostProfile ?? "");
    if ((sc.seccompProfile?.type === "Localhost" || sc.appArmorProfile?.type === "Localhost") && !allowed && !nodeExporterAppArmor) push(cw, `Localhost 프로필은 ${SANDBOX_TASK}의 ${SANDBOX_TASK_CONTAINER} 컨테이너(와 node-exporter AppArmor 하나)만 쓴다`);
    if (inSandbox && (sc.seccompProfile?.type === "Unconfined" || sc.appArmorProfile?.type === "Unconfined")) push(cw, "Unconfined 프로필을 쓰지 않는다");
  }
  return out;
}

// 작업 레인 Deployment가 있으면 조합이 다 있어야 한다. 하나라도 빠지면 작업 격리가 다른 것이 된다.
function checkSandboxTaskShape(d: Doc, spec: any): Violation[] {
  const out: Violation[] = [];
  const where = id(d);
  const bad = (message: string, w = where) => out.push({ rule: "sandbox", where: w, message: `${SANDBOX_TASK}: ${message}` });
  if (spec.hostUsers !== false) bad("hostUsers: false가 아니다");
  if (spec.shareProcessNamespace !== true) bad("shareProcessNamespace: true가 아니다(PID 1이 좀비를 회수하지 않는다)");
  // Git 값은 0만 받는다. 이 Deployment는 올리브 작성 대상이고(platform/olive/targets.yaml writer, D-38) O13 전에는 켜지 않는다(D-17).
  // 켜고 끄기는 O13 뒤 관리자 CLI가 live replicas로 한다. 그때 필요한 sandbox Application의 replicas 예외는 tools/ci/olive.ts가 본다.
  // values.schema.json은 0과 1을 받으므로 이 줄이 1을 막는 자리다.
  // Recreate: 교체 중 두 파드가 같은 PVC를 쓰면 정리 판정의 "작업 전용 파드" 전제가 깨진다(CLI가 켠 뒤에도 같다).
  if (d.obj.spec?.replicas !== 0) bad(`replicas가 0이 아니다(${JSON.stringify(d.obj.spec?.replicas)}). Git 값은 0이고 켜고 끄기는 O13 뒤 관리자 CLI다`);
  if (d.obj.spec?.strategy?.type !== "Recreate") bad("strategy가 Recreate가 아니다");
  const containers: any[] = spec.containers ?? [];
  if (containers.length !== 1 || containers[0]?.name !== SANDBOX_TASK_CONTAINER) bad(`본 컨테이너는 ${SANDBOX_TASK_CONTAINER} 하나여야 한다`);
  // 재시작형 init(사이드카)은 PID 공간을 함께 써 정리 sweep이 끝내고, 그동안 기준 상태 확인이 어긋난다.
  if ((spec.initContainers ?? []).length !== 1) bad(`init은 ${SANDBOX_FIREWALL} 하나여야 한다`);
  for (const c of [...(spec.initContainers ?? []), ...containers]) {
    const cw = `${where} container ${c.name}`;
    for (const p of ["readinessProbe", "livenessProbe", "startupProbe"]) if (c[p]?.exec) bad(`${p}에 exec를 쓰지 않는다(정리 sweep에 죽는다)`, cw);
    for (const h of ["postStart", "preStop"]) if (c.lifecycle?.[h]?.exec) bad(`lifecycle ${h}에 exec를 쓰지 않는다(정리 sweep에 죽는다)`, cw);
  }
  const c = containers.find((x) => x?.name === SANDBOX_TASK_CONTAINER);
  if (c) {
    const cw = `${where} container ${c.name}`;
    const sc = c.securityContext ?? {};
    if (sc.procMount !== "Unmasked") bad("procMount: Unmasked가 아니다", cw);
    if (sc.seccompProfile?.type !== "Localhost" || sc.seccompProfile?.localhostProfile !== SANDBOX_TASK_SECCOMP) bad(`seccomp가 Localhost ${SANDBOX_TASK_SECCOMP}가 아니다`, cw);
    if (sc.appArmorProfile?.type !== "Localhost" || sc.appArmorProfile?.localhostProfile !== SANDBOX_TASK_APPARMOR) bad(`AppArmor가 Localhost ${SANDBOX_TASK_APPARMOR}가 아니다`, cw);
    if (sc.runAsNonRoot !== true || sc.runAsUser !== 10001 || sc.runAsGroup !== 10001) bad("uid·gid 10001 비root가 아니다", cw);
    if (sc.readOnlyRootFilesystem !== true) bad("readOnlyRootFilesystem: true가 아니다", cw);
  }
  const labels = d.obj.spec?.template?.metadata?.labels ?? {};
  if (JSON.stringify(labels) !== JSON.stringify(SANDBOX_TASK_LABELS) || JSON.stringify(d.obj.spec?.selector?.matchLabels) !== JSON.stringify(SANDBOX_TASK_LABELS)) {
    bad(`파드 라벨·selector가 정확히 app: ${SANDBOX_TASK}가 아니다(Service worker에 섞인다)`);
  }
  return out;
}

// 레인 사이 공유 금지와 Service selector. 같은 렌더 맥락의 sandbox 문서를 함께 본다.
function checkSandboxLaneSplit(docs: Doc[], nsOf: (d: Doc) => string | undefined): Violation[] {
  const out: Violation[] = [];
  const inSandbox = docs.filter((d) => nsOf(d) === SANDBOX_NS);
  for (const d of inSandbox) {
    if (!WORKLOAD_KINDS.has(d.obj.kind)) continue;
    const isTask = d.obj.kind === "Deployment" && d.obj.metadata?.name === SANDBOX_TASK;
    const vols: any[] = podSpec(d.obj)?.volumes ?? [];
    // env·envFrom으로 붙인 Secret도 센다. 같은 Secret을 두 자리에서 가리키는 것은 한 번으로 본다.
    const secrets = [...new Set(podObjectRefs(podSpec(d.obj)).filter((r) => r.kind === "Secret").map((r) => r.name))];
    const claims = vols.map((v) => v?.persistentVolumeClaim?.claimName).filter(Boolean);
    const where = id(d);
    if (isTask) {
      if (secrets.join() !== SANDBOX_TASK_SECRET) out.push({ rule: "sandbox", where, message: `자격 분리: Secret은 ${SANDBOX_TASK_SECRET} 하나만 붙인다(지금 ${secrets.join(", ")})` });
      if (claims.join() !== SANDBOX_TASK_PVC) out.push({ rule: "sandbox", where, message: `자격 분리: PVC는 ${SANDBOX_TASK_PVC} 하나만 붙인다(지금 ${claims.join(", ")})` });
    } else if (secrets.includes(SANDBOX_TASK_SECRET) || claims.includes(SANDBOX_TASK_PVC)) {
      out.push({ rule: "sandbox", where, message: `자격 분리: ${SANDBOX_TASK}의 Secret·PVC를 다른 워크로드에 붙이지 않는다` });
    }
  }
  const tasks = inSandbox.filter((d) => d.obj.kind === "Deployment" && d.obj.metadata?.name === SANDBOX_TASK);
  for (const svc of inSandbox.filter((d) => d.obj.kind === "Service")) {
    const sel: Record<string, unknown> = svc.obj.spec?.selector ?? {};
    const name = svc.obj.metadata?.name;
    if (name === SANDBOX_TASK && JSON.stringify(sel) !== JSON.stringify(SANDBOX_TASK_LABELS)) {
      out.push({ rule: "sandbox", where: id(svc), message: `Service selector 분리: selector가 정확히 app: ${SANDBOX_TASK}가 아니다` });
    }
    for (const t of tasks) {
      if (context(t.origin) !== context(svc.origin) || name === SANDBOX_TASK) continue;
      const labels = t.obj.spec?.template?.metadata?.labels ?? {};
      if (Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels[k] === v)) {
        out.push({ rule: "sandbox", where: id(svc), message: `Service selector 분리: 이 Service가 ${SANDBOX_TASK} 파드를 고른다` });
      }
    }
  }
  return out;
}
const SANDBOX_FIREWALL = "egress-firewall";
const SANDBOX_FIREWALL_CAPS = new Set(["NET_ADMIN"]);
// sandbox SA를 담는 그룹. 바인딩 subject로 오면 sandbox:default에 권한이 생긴다.
const SANDBOX_GROUPS = new Set([`system:serviceaccounts:${SANDBOX_NS}`, "system:serviceaccounts", "system:authenticated"]);
// platform/sandbox/templates/_helpers.tpl의 sandbox.egressFirewall. 규칙을 바꾸면 같은 PR에서 이 고정본도 바꾼다.
const SANDBOX_FIREWALL_COMMAND = ["/bin/sh", "-euc"];
const SANDBOX_FIREWALL_IMAGE = "docker.io/nicolaka/netshoot:v0.17@sha256:7c6d613e96cbd29bc74f2d1d35035eeb2ec5e7b1cfbbc3277bd697bc3db7b40a";
// iptables 잠금 파일(/run/xtables.lock) 자리. 이름은 emptyDir 볼륨이어야 한다.
const SANDBOX_FIREWALL_MOUNT = { name: "firewall-run", mountPath: "/run" };
const SANDBOX_FIREWALL_SCRIPT = [
  "for t in iptables ip6tables; do",
  '"$t" -P OUTPUT DROP',
  '"$t" -F OUTPUT',
  '"$t" -A OUTPUT -o lo -j ACCEPT',
  '"$t" -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
  "done",
  'iptables -A OUTPUT -d "$PROXY_IP/32" -p tcp --dport "$PROXY_PORT" -m conntrack --ctstate NEW -j ACCEPT',
  "iptables -A OUTPUT -j REJECT",
  "ip6tables -A OUTPUT -j REJECT",
  "iptables -S OUTPUT",
  "ip6tables -S OUTPUT",
];
// 레인 중계 줄. 방화벽 env에 MODEL_RELAY_IP가 있을 때만 프록시 줄 바로 뒤에 온다.
const SANDBOX_FIREWALL_RELAY_LINE = 'iptables -A OUTPUT -d "$MODEL_RELAY_IP/32" -p tcp --dport "$MODEL_RELAY_PORT" -m conntrack --ctstate NEW -j ACCEPT';
const firewallScript = (relay: boolean): string[] => {
  const at = SANDBOX_FIREWALL_SCRIPT.findIndex((l) => l.includes("$PROXY_IP"));
  return relay ? [...SANDBOX_FIREWALL_SCRIPT.slice(0, at + 1), SANDBOX_FIREWALL_RELAY_LINE, ...SANDBOX_FIREWALL_SCRIPT.slice(at + 1)] : SANDBOX_FIREWALL_SCRIPT;
};
const scriptLines = (args: unknown): string[] =>
  (Array.isArray(args) ? args : [])
    .join("\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
// 작성 실행기의 init 방화벽이 여는 주소(templates/_helpers.tpl olive.author.firewall의 ALLOW): 감독, 출구 프록시의 터널 문과 배포본 문, 모델 중계.
// 이 주소가 렌더된 Service와 같은지는 olive.ts checkAuthor가 본다.
export const AUTHOR_ALLOW = "10.43.0.32:8443 10.43.0.36:3128 10.43.0.36:3129 10.43.0.37:8083";
const AUTHOR_FIREWALL_SCRIPT = SANDBOX_FIREWALL_SCRIPT.flatMap((l) =>
  l.includes("$PROXY_IP") ? ["for a in $ALLOW; do", 'iptables -A OUTPUT -d "${a%:*}/32" -p tcp --dport "${a#*:}" -m conntrack --ctstate NEW -j ACCEPT', "done"] : [l],
);
// 작성 실행기 파드의 격리 조합(platform/olive values.yaml author). ns olive-author의 PSA enforce가 privileged라 API 서버가 거르지 않는 몫을 여기서 묶는다.
// 하나라도 빠지면 모델이 고친 코드를 가두는 경계가 달라진다. 볼륨·마운트·env의 전체 표는 olive.ts olive-executor-split이 본다.
export function checkOliveAuthorPod(docs: Doc[]): Violation[] {
  const out: Violation[] = [];
  for (const d of expand(docs)) {
    if (!WORKLOAD_KINDS.has(d.obj.kind) || (d.obj.metadata?.namespace ?? d.ns) !== AUTHOR_NS) continue;
    const where = id(d);
    const bad = (message: string, w = where) => out.push({ rule: "olive-author-pod", where: w, message });
    if (!isAuthorPod(d)) {
      bad(`ns ${AUTHOR_NS}에는 Deployment ${AUTHOR_DEPLOYMENT} 하나만 둔다(이 ns는 PSA가 privileged다)`);
      continue;
    }
    const spec = podSpec(d.obj) ?? {};
    const podSc = spec.securityContext ?? {};
    if (d.obj.spec?.replicas !== 0) bad(`replicas(${JSON.stringify(d.obj.spec?.replicas)})가 0이 아니다. 켜고 끄기는 관리자 CLI다`);
    if (spec.hostUsers !== false) bad("hostUsers: false가 아니다");
    if (spec.shareProcessNamespace) bad("shareProcessNamespace를 켜지 않는다(제어의 프로세스가 역할 쪽에 보인다)");
    if (spec.automountServiceAccountToken !== false) bad("automountServiceAccountToken: false가 아니다");
    if (spec.enableServiceLinks !== false) bad("enableServiceLinks: false가 아니다");
    for (const f of ["hostNetwork", "hostPID", "hostIPC"]) if (spec[f]) bad(`${f}를 쓰지 않는다`);
    if (podSc.seccompProfile?.type !== "RuntimeDefault") bad("파드 seccomp가 RuntimeDefault가 아니다(init과 제어가 받는 값이다)");
    if (podSc.runAsNonRoot !== true) bad("파드 runAsNonRoot: true가 아니다");
    const volumes = new Map<unknown, any>((spec.volumes ?? []).map((v: any) => [v?.name, v]));
    for (const v of volumes.values()) if (v?.projected !== undefined || v?.hostPath !== undefined) bad(`볼륨 ${v.name}: projected·hostPath를 쓰지 않는다(서비스 계정 토큰, 노드 경로)`);
    const inits: any[] = spec.initContainers ?? [];
    const mains: any[] = spec.containers ?? [];
    if (inits[0]?.name !== SANDBOX_FIREWALL || inits.filter((c) => c?.name === SANDBOX_FIREWALL).length !== 1) bad(`첫 init이 ${SANDBOX_FIREWALL} 하나가 아니다(출력 차단 전에 다른 컨테이너가 돈다)`);
    if (mains.filter((c) => c?.name === AUTHOR_ROLE).length !== 1) bad(`역할 컨테이너 ${AUTHOR_ROLE}이 하나가 아니다`);
    for (const c of [...inits, ...mains, ...(spec.ephemeralContainers ?? [])]) {
      const cw = `${where} container ${c?.name}`;
      const sc = c?.securityContext ?? {};
      const firewall = inits.includes(c) && c.name === SANDBOX_FIREWALL;
      if (sc.privileged) bad("privileged를 쓰지 않는다", cw);
      if (sc.allowPrivilegeEscalation !== false) bad("allowPrivilegeEscalation: false가 아니다", cw);
      if (sc.readOnlyRootFilesystem !== true) bad("readOnlyRootFilesystem: true가 아니다", cw);
      if (JSON.stringify(sc.capabilities?.drop) !== '["ALL"]') bad('capabilities.drop이 ["ALL"]이 아니다', cw);
      if (JSON.stringify(sc.capabilities?.add ?? []) !== (firewall ? '["NET_ADMIN"]' : "[]")) bad(`capabilities.add(${JSON.stringify(sc.capabilities?.add ?? [])})가 ${firewall ? "NET_ADMIN 하나가" : "비어 있지"} 않다(NET_ADMIN은 ${SANDBOX_FIREWALL}만)`, cw);
      if (firewall) {
        const env: any[] = c.env ?? [];
        if (c.image !== SANDBOX_FIREWALL_IMAGE || JSON.stringify(c.command) !== JSON.stringify(SANDBOX_FIREWALL_COMMAND) || JSON.stringify(scriptLines(c.args)) !== JSON.stringify(AUTHOR_FIREWALL_SCRIPT)) bad("방화벽 이미지·명령·규칙이 고정본(tools/ci/policy.ts AUTHOR_FIREWALL_SCRIPT)과 다르다", cw);
        if (env.length !== 1 || env[0]?.name !== "ALLOW" || env[0]?.value !== AUTHOR_ALLOW || c.envFrom !== undefined) bad(`방화벽이 여는 주소가 ${AUTHOR_ALLOW}가 아니다`, cw);
      } else if ((sc.runAsUser ?? podSc.runAsUser) === 0 || sc.runAsNonRoot === false) bad(`root로 돌지 않는다(${SANDBOX_FIREWALL}만)`, cw);
      if (c?.name !== AUTHOR_ROLE || !mains.includes(c)) continue;
      if (sc.procMount !== "Unmasked") bad("역할 컨테이너가 procMount: Unmasked가 아니다(bwrap이 /proc을 붙이지 못한다)", cw);
      if (sc.seccompProfile?.type !== "Localhost" || sc.seccompProfile?.localhostProfile !== SANDBOX_TASK_SECCOMP) bad(`역할 컨테이너의 seccomp가 Localhost ${SANDBOX_TASK_SECCOMP}가 아니다`, cw);
      if (sc.appArmorProfile?.type !== "Localhost" || sc.appArmorProfile?.localhostProfile !== SANDBOX_TASK_APPARMOR) bad(`역할 컨테이너의 AppArmor가 Localhost ${SANDBOX_TASK_APPARMOR}가 아니다`, cw);
      if (sc.runAsUser !== 10002 || sc.runAsGroup !== 10002) bad("역할 컨테이너의 uid·gid가 10002가 아니다", cw);
      for (const e of c.env ?? []) {
        if (/^no_proxy$/i.test(String(e?.name))) bad(`역할 컨테이너에 ${e.name}를 두지 않는다(그 주소가 프록시를 건너뛴다)`, cw);
        if (e?.valueFrom !== undefined) bad(`역할 컨테이너의 env ${e.name}에 valueFrom을 두지 않는다(자격이 들어올 자리다)`, cw);
      }
      if (c.envFrom !== undefined) bad("역할 컨테이너에 envFrom을 두지 않는다(자격이 들어올 자리다)", cw);
      for (const m of c.volumeMounts ?? []) if (volumes.get(m?.name)?.secret !== undefined) bad(`역할 컨테이너에 Secret 볼륨 ${m.name}을 붙이지 않는다`, cw);
    }
  }
  return out;
}

export function checkSandbox(docs: Doc[]): Violation[] {
  docs = expand(docs);
  const out: Violation[] = [];
  const nsOf = (d: Doc) => d.obj.metadata?.namespace ?? d.ns;
  const proxies = new Map<string, { ip: string; port: number; url: string }>();
  for (const d of docs) {
    if (d.obj.kind !== "Service" || nsOf(d) !== "egress" || d.obj.metadata?.name !== "egress-proxy") continue;
    const ip = d.obj.spec?.clusterIP;
    const port = (d.obj.spec?.ports ?? [])[0]?.port;
    // 고정 IPv4 clusterIP·숫자 포트여야 init 규칙에 쓸 수 있다(None·빈 값이면 Service가 없는 것과 같다).
    if (typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && Number.isInteger(port)) proxies.set(context(d.origin), { ip, port, url: `http://${ip}:${port}` });
  }
  // 맥락·레인 → 레인 중계 Service 주소.
  const relays = new Map<string, { ip: string; port: number; url: string }>();
  for (const d of docs) {
    const lane = MODEL_RELAY_LANES.find((l) => l.name === d.obj.metadata?.name);
    if (!lane || d.obj.kind !== "Service" || nsOf(d) !== SANDBOX_NS) continue;
    const ip = d.obj.spec?.clusterIP;
    const port = (d.obj.spec?.ports ?? [])[0]?.port;
    if (typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && Number.isInteger(port)) relays.set(`${context(d.origin)} ${lane.lane}`, { ip, port, url: `http://${ip}:${port}` });
  }
  out.push(...checkSandboxLaneSplit(docs, nsOf));
  let taskSeen = false;
  for (const d of docs) {
    const k = d.obj.kind;
    if (d.obj.metadata?.name === SANDBOX_TASK_PVC && (k === "PersistentVolume" || (k === "PersistentVolumeClaim" && nsOf(d) === SANDBOX_NS))) out.push(...checkSandboxTaskVolume(d));
    if (WORKLOAD_KINDS.has(k)) {
      const isTask = k === "Deployment" && nsOf(d) === SANDBOX_NS && d.obj.metadata?.name === SANDBOX_TASK;
      const taskSpec = podSpec(d.obj) ?? {};
      out.push(...checkSandboxTaskScope(d, isTask, taskSpec, nsOf(d) === SANDBOX_NS));
      if (isTask) {
        taskSeen = true;
        out.push(...checkSandboxTaskShape(d, taskSpec));
      }
    }
    if (k === "RoleBinding" || k === "ClusterRoleBinding") {
      const bound = (d.obj.subjects ?? []).some(
        (s: any) =>
          (s?.kind === "ServiceAccount" && s.namespace === SANDBOX_NS) ||
          (s?.kind === "User" && String(s.name).startsWith(`system:serviceaccount:${SANDBOX_NS}:`)) ||
          (s?.kind === "Group" && SANDBOX_GROUPS.has(s.name)),
      );
      if ((k === "RoleBinding" && nsOf(d) === SANDBOX_NS) || bound) {
        out.push({ rule: "sandbox", where: id(d), message: "sandbox에 RBAC 바인딩을 두지 않는다(설계 C.8)" });
      }
    }
    if (!WORKLOAD_KINDS.has(k) || nsOf(d) !== SANDBOX_NS) continue;
    const spec = podSpec(d.obj) ?? {};
    const where = id(d);
    if (spec.automountServiceAccountToken !== false) out.push({ rule: "sandbox", where, message: "automountServiceAccountToken: false가 아니다" });
    if (spec.serviceAccountName && spec.serviceAccountName !== "default") out.push({ rule: "sandbox", where, message: `serviceAccountName ${spec.serviceAccountName}을 쓰지 않는다` });
    for (const f of ["hostNetwork", "hostPID", "hostIPC"]) if (spec[f] === true) out.push({ rule: "sandbox", where, message: `${f}를 쓰지 않는다` });
    for (const v of spec.volumes ?? []) {
      if (v?.hostPath) out.push({ rule: "sandbox", where, message: `hostPath 볼륨 ${v.name}을 쓰지 않는다` });
      if ((v?.projected?.sources ?? []).some((s: any) => s?.serviceAccountToken)) out.push({ rule: "sandbox", where, message: `projected 볼륨 ${v.name}에 serviceAccountToken을 넣지 않는다` });
    }
    const inits: any[] = spec.initContainers ?? [];
    const isRelay = modelRelayOf(d) !== undefined;
    if (!isRelay && (inits[0]?.name !== SANDBOX_FIREWALL || inits.filter((c) => c?.name === SANDBOX_FIREWALL).length !== 1)) {
      out.push({ rule: "sandbox", where, message: `첫 init 컨테이너가 ${SANDBOX_FIREWALL} 하나여야 한다(출력 차단 규칙)` });
    }
    const proxy = proxies.get(context(d.origin));
    if (!proxy && !isRelay) out.push({ rule: "sandbox", where, message: "같은 렌더 맥락에 egress/egress-proxy Service(IPv4 clusterIP·포트)가 없다" });
    const workerLane = modelRelayWorkerLane(d);
    const relay = workerLane ? relays.get(`${context(d.origin)} ${workerLane.lane}`) : undefined;
    const envValue = (c: any, name: string) => (c?.env ?? []).find((e: any) => e?.name === name)?.value;
    const firewallRelayIP = envValue(inits.find((c) => c?.name === SANDBOX_FIREWALL), "MODEL_RELAY_IP");
    const check = (c: any, init: boolean) => {
      const cw = `${where} container ${c.name}`;
      const sc = c.securityContext ?? {};
      if (sc.privileged === true) out.push({ rule: "sandbox", where: cw, message: "privileged를 쓰지 않는다" });
      if (sc.allowPrivilegeEscalation !== false) out.push({ rule: "sandbox", where: cw, message: "allowPrivilegeEscalation: false가 아니다" });
      const drop: string[] = sc.capabilities?.drop ?? [];
      if (!drop.includes("ALL")) out.push({ rule: "sandbox", where: cw, message: "capabilities.drop에 ALL이 없다" });
      const add: string[] = sc.capabilities?.add ?? [];
      const bad = add.filter((a) => !(init && c.name === SANDBOX_FIREWALL && SANDBOX_FIREWALL_CAPS.has(a)));
      if (bad.length) out.push({ rule: "sandbox", where: cw, message: `capability ${bad.join(", ")}를 더한다(NET_ADMIN은 ${SANDBOX_FIREWALL}만)` });
      const envNames: string[] = (c.env ?? []).map((e: any) => e?.name);
      const dup = [...new Set(envNames.filter((n, i) => envNames.indexOf(n) !== i))];
      if (dup.length) out.push({ rule: "sandbox", where: cw, message: `env 이름 ${dup.join(", ")}가 둘 이상이다(kubelet은 뒤의 값을 쓴다)` });
      const envOf = (name: string) => (c.env ?? []).find((e: any) => e.name === name)?.value;
      if (init && c.name === SANDBOX_FIREWALL) {
        const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);
        const args = Array.isArray(c.args) && c.args.length === 1 && typeof c.args[0] === "string" ? c.args : null;
        const withRelay = envNames.includes("MODEL_RELAY_IP");
        if (!same(Array.isArray(c.command) ? c.command : [], SANDBOX_FIREWALL_COMMAND) || !args || !same(scriptLines(args), firewallScript(withRelay))) {
          out.push({ rule: "sandbox", where: cw, message: "방화벽 명령·규칙이 고정본(tools/ci/policy.ts SANDBOX_FIREWALL_SCRIPT)과 다르다" });
        }
        const mounts: any[] = c.volumeMounts ?? [];
        const vol = (spec.volumes ?? []).find((v: any) => v?.name === SANDBOX_FIREWALL_MOUNT.name);
        const envOk = c.envFrom === undefined && [...envNames].sort().join(",") === (withRelay ? "MODEL_RELAY_IP,MODEL_RELAY_PORT,PROXY_IP,PROXY_PORT" : "PROXY_IP,PROXY_PORT");
        const mountOk =
          mounts.length === 1 &&
          Object.keys(mounts[0] ?? {}).sort().join(",") === "mountPath,name" &&
          mounts[0].name === SANDBOX_FIREWALL_MOUNT.name &&
          mounts[0].mountPath === SANDBOX_FIREWALL_MOUNT.mountPath &&
          vol?.emptyDir !== undefined;
        if (c.image !== SANDBOX_FIREWALL_IMAGE || !envOk || !mountOk || c.workingDir !== undefined) {
          out.push({ rule: "sandbox", where: cw, message: "방화벽 실행 환경(이미지·env·마운트)이 고정본과 다르다" });
        }
        if (proxy && (envOf("PROXY_IP") !== proxy.ip || envOf("PROXY_PORT") !== String(proxy.port))) {
          out.push({ rule: "sandbox", where: cw, message: `PROXY_IP·PROXY_PORT ${envOf("PROXY_IP")}:${envOf("PROXY_PORT")}가 egress-proxy Service ${proxy.ip}:${proxy.port}와 다르다` });
        }
        if (withRelay && (!relay || envOf("MODEL_RELAY_IP") !== relay.ip || envOf("MODEL_RELAY_PORT") !== String(relay.port))) {
          out.push({ rule: "sandbox", where: cw, message: `MODEL_RELAY_IP·MODEL_RELAY_PORT ${envOf("MODEL_RELAY_IP")}:${envOf("MODEL_RELAY_PORT")}가 이 레인 중계 Service ${relay ? `${relay.ip}:${relay.port}` : "(없음)"}와 다르다` });
        }
      }
      if (init || isRelay) return;
      if (proxy) {
        const env = envOf("HTTPS_PROXY");
        if (env !== proxy.url) out.push({ rule: "sandbox", where: cw, message: `HTTPS_PROXY ${env}가 egress-proxy Service 주소 ${proxy.url}와 다르다` });
      }
      const url = envOf("MODEL_RELAY_URL");
      if (envOf("WORKER_EXECUTOR") === "claude" && url === undefined) out.push({ rule: "sandbox", where: cw, message: "Claude 작업자(WORKER_EXECUTOR claude)에 MODEL_RELAY_URL이 없다(모델 호출은 레인 중계로만 간다)" });
      if ((url === undefined) !== (firewallRelayIP === undefined)) out.push({ rule: "sandbox", where: cw, message: "MODEL_RELAY_URL과 방화벽 중계 줄(MODEL_RELAY_IP)은 함께 있어야 한다" });
      if (url !== undefined) {
        if (!relay || url !== relay.url) out.push({ rule: "sandbox", where: cw, message: `MODEL_RELAY_URL ${url}가 이 레인 중계 Service 주소 ${relay?.url ?? "(없음)"}와 다르다` });
        const noProxy = `127.0.0.1,localhost,${relay?.ip ?? ""}`;
        if (relay && envOf("NO_PROXY") !== noProxy) out.push({ rule: "sandbox", where: cw, message: `NO_PROXY ${envOf("NO_PROXY")}가 ${noProxy}가 아니다(중계 요청이 프록시로 간다)` });
      }
    };
    for (const c of inits) check(c, true);
    for (const c of spec.containers ?? []) check(c, false);
  }
  if (taskSeen) out.push(...sandboxTaskProfileFiles());
  return out;
}

// R08 수신 프록시 전용 태그(설계 C.3.5, platform/bot-slot/templates/r08.yaml).
const R08_TAG = "tag:k8s-r08";
const TAILNET_POLICY = "infra/tailscale/policy.hujson";

export function readTailnetPolicy(): any {
  return Bun.JSONC.parse(readText(TAILNET_POLICY));
}

// operator 프록시 태그가 저장소의 ACL에 있는지 본다. 없으면 operator가 인증 키를 못 받아 Ingress·Service가 Progressing에 머물고
// 경보도 울리지 않는다. 저장소의 파일만 본다. owner가 실제로 apply했는지는 CI가 알 수 없어 켜는 PR 전에 사람이 확인한다(설계 C.8).
export function checkTailnetTags(docs: Doc[], policy: any = readTailnetPolicy()): Violation[] {
  const out: Violation[] = [];
  for (const d of expand(docs)) {
    const annotations = d.obj.metadata?.annotations ?? {};
    const raw = annotations["tailscale.com/tags"];
    const where = id(d);
    if (d.obj.kind === "Ingress" && String(d.obj.metadata?.name).endsWith("-r08")) {
      if (raw !== R08_TAG) out.push({ rule: "tailnet-tags", where, message: `R08 Ingress의 태그는 ${R08_TAG} 하나다. 없으면 operator 기본 태그 tag:k8s로 member·호스트 태그에 열린다: ${raw}` });
      if (annotations["tailscale.com/funnel"] !== undefined) out.push({ rule: "tailnet-tags", where, message: "R08 Ingress는 Funnel을 쓰지 않는다(인터넷 공개)" });
    }
    if (raw === undefined) continue;
    const tags = String(raw).split(",");
    for (const t of tags) {
      if (!policy.tagOwners?.[t]?.includes("tag:k8s-operator")) out.push({ rule: "tailnet-tags", where, message: `${t}의 tagOwners에 tag:k8s-operator가 없다(${TAILNET_POLICY}). 프록시가 태그를 받지 못한다` });
    }
    if (tags.includes(R08_TAG) && tags.length !== 1) out.push({ rule: "tailnet-tags", where, message: `${R08_TAG}는 다른 태그와 함께 붙이지 않는다. 함께 붙이면 그 태그의 ACL도 이 프록시에 적용된다: ${raw}` });
  }
  return out;
}

// 호스트 태그(infra/tailscale/policy.hujson).
const HOST_TAGS = ["tag:host"];

// ACL이 R08 경로를 넓히지 않는지 본다(사용자 결정 2026-11-06). 사람은 owner만, 호스트 태그 → 사람 기기 경로는 없다(D-11 (c)).
export function checkTailnetPolicy(policy: any): Violation[] {
  const out: Violation[] = [];
  const v = (message: string) => out.push({ rule: "tailnet-policy", where: TAILNET_POLICY, message });
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(policy.tagOwners?.[R08_TAG], ["tag:k8s-operator"])) v(`${R08_TAG}의 tagOwners는 tag:k8s-operator 하나다`);
  const acls: any[] = policy.acls ?? [];
  const r08 = acls.filter((r) => [...(r.src ?? []), ...(r.dst ?? [])].some((x: string) => x.startsWith(R08_TAG)));
  const exact = r08.length === 1 && r08[0].action === "accept" && r08[0].proto === "tcp" && same(r08[0].src, ["autogroup:owner"]) && same(r08[0].dst, [`${R08_TAG}:443`]);
  if (!exact) v(`${R08_TAG}를 쓰는 ACL은 autogroup:owner → ${R08_TAG}:443(proto tcp) 한 줄뿐이다`);
  for (const r of acls) {
    if ((r.dst ?? []).some((x: string) => x.startsWith("*"))) v(`ACL의 와일드카드 목적지는 ${R08_TAG}도 연다: ${r.dst}`);
  }
  // 호스트 태그에서 나가는 규칙은 태그 기기로만 간다. acls·grants·ssh 모두 같은 길을 열 수 있다.
  // 출발 "*"와 autogroup:tagged는 호스트 태그를 포함하고, 출발 IP·CIDR·hosts 별칭은 호스트 주소일 수 있어 같은 규칙을 건다.
  // grants의 via(경유)는 출발이 아니라 보지 않는다.
  const hostAliases = new Set(Object.keys(policy.hosts ?? {}));
  const isAddr = (x: string) => /^[0-9a-f.:]+(\/\d+)?$/i.test(x) && /[.:]/.test(x);
  const fromHost = (src: string[] = []) => src.some((x) => x === "*" || x === "autogroup:tagged" || HOST_TAGS.includes(x) || isAddr(x) || hostAliases.has(x));
  for (const [key, rules] of [["acls", acls], ["grants", policy.grants ?? []], ["ssh", policy.ssh ?? []]] as [string, any[]][]) {
    for (const r of rules) if (fromHost(r.src) && (r.dst ?? []).some((x: string) => !x.startsWith("tag:"))) v(`${key}에서 호스트 태그의 목적지는 태그 기기만이다(D-11 (c)): ${r.dst}`);
  }
  for (const key of ["grants", "ssh"]) {
    const rules: any[] = policy[key] ?? [];
    if (JSON.stringify(rules).includes(R08_TAG)) v(`${key}에 ${R08_TAG}를 두지 않는다`);
    if (rules.some((r) => (r.dst ?? []).some((x: string) => x === "*" || x.startsWith("*:")))) v(`${key}의 와일드카드 목적지는 ${R08_TAG}도 연다`);
  }
  return out;
}

// bot-slot은 root의 맨 뒤 wave여야 한다. 맨 뒤 wave는 Argo CD가 health를 기다리지 않아(gitops-engine sync_context.go, "EVEN if those
// objects subsequently degrades") 이 Application의 무제한 재시도나 R08 Ingress의 Progressing이 root를 막지 않는다(설계 C.3.1).
// 뒤에 wave를 더하면 root가 bot-slot의 Healthy를 기다려 그 wave가 막힌다.
export function checkBotSlotLastWave(docs: Doc[]): Violation[] {
  const out: Violation[] = [];
  const all = expand(docs);
  const wave = (d: Doc) => Number(d.obj.metadata?.annotations?.["argocd.argoproj.io/sync-wave"] ?? 0);
  for (const slot of all.filter((d) => d.obj.kind === "Application" && d.obj.metadata?.name === "bot-slot")) {
    const later = all.filter((d) => d.origin === slot.origin && wave(d) > wave(slot));
    if (later.length > 0) out.push({ rule: "bot-slot-wave", where: id(slot), message: `bot-slot은 root의 맨 뒤 wave다. 더 뒤에 있다: ${later.map(id).join(", ")}` });
  }
  return out;
}

// ApplicationSet apps·data가 만드는 Application 이름(<앱>, <앱>-data)은 root가 렌더한 Application이나 서로와 겹치지 않는다.
// ApplicationSet은 ownerReference 없는 같은 이름 Application을 덮어쓰고 자기를 controller로 단다(argo-cd v3.6.6
// applicationset_controller.go의 CreateOrUpdate → SetControllerReference). 그 앱 디렉터리를 지우면 덮인 Application도 지운다.
// 생성 이름은 render.ts가 앱·데이터 렌더에 붙인 출처(app:<앱>[클러스터], data:<앱>[클러스터])에서 읽는다.
export function checkAppNames(docs: Doc[]): Violation[] {
  const owners = new Map<string, Set<string>>();
  const put = (cluster: string, name: string, who: string) => {
    const key = `${cluster} ${name}`;
    owners.set(key, (owners.get(key) ?? new Set<string>()).add(who));
  };
  for (const d of docs) {
    const gen = d.origin.match(/^(app|data):([a-z0-9-]+)\[([a-z0-9-]+)\]$/);
    if (gen) put(gen[3], gen[1] === "app" ? gen[2] : `${gen[2]}-data`, `${gen[1]}:${gen[2]}`);
    if (d.obj?.kind === "Application" && d.obj.apiVersion?.startsWith("argoproj.io/") && typeof d.obj.metadata?.name === "string") {
      // root 파일 자체(platform/root/root-<클러스터>.yaml)는 출처에 [클러스터]가 없다.
      const root = d.origin.match(/^platform\/root\/root-([a-z0-9-]+)\.yaml$/);
      put(root?.[1] ?? context(d.origin), d.obj.metadata.name, "Application");
    }
  }
  const out: Violation[] = [];
  for (const [key, who] of owners) {
    if (who.size < 2) continue;
    const [cluster, name] = key.split(" ");
    out.push({ rule: "app-name", where: `${name}[${cluster}]`, message: `Application 이름 ${name}을 여럿이 만든다(${[...who].sort().join(", ")}). ApplicationSet이 같은 이름의 Application을 덮어쓰고 controller가 된다` });
  }
  return out;
}

// ApplicationSet이 정리되거나 지워지면 만든 Application이 ownerReference로 함께 지워지고, 그 resources-finalizer가 워크로드까지 지운다.
export function checkAppsetGuard(docs: Doc[]): Violation[] {
  const sets = expand(docs).filter((d) => d.obj.kind === "ApplicationSet" && d.obj.apiVersion?.startsWith("argoproj.io/"));
  if (sets.length === 0) return [{ rule: "appset-guard", where: "render", message: "검사한 ApplicationSet이 0개다" }];
  return sets
    .filter((d) => !protectedRes(d))
    .map((d) => ({ rule: "appset-guard", where: id(d), message: `metadata의 ${SYNC_OPTIONS}에 Prune=false,Delete=false가 없다. 정리(prune)나 삭제가 만든 Application과 그 워크로드를 모두 지운다` }));
}

export function checkAll(docs: Doc[]): Violation[] {
  return [
    ...checkAppNames(docs),
    ...checkAppsetGuard(docs),
    ...checkChartImages(docs),
    ...checkNoSecrets(docs),
    ...checkWorkloads(docs),
    ...checkRevisions(docs),
    ...checkReadonlyRbac(docs),
    ...checkIngress(docs),
    ...checkSandbox(docs),
    ...checkOliveAuthorPod(docs),
    ...checkTailnetTags(docs),
    ...checkBotSlotLastWave(docs),
  ];
}
