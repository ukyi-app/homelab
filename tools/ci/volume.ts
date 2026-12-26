// 앱 볼륨 검사(봇 기억 삭제 원장, 설계 C.5.5·C.8). 원장 계약 v1의 StorageClass·PV·PVC가 서로 맞는지, 원장을 게시 서버
// Deployment 하나만 붙이는지, 공유 차트 앱이 PVC를 붙이면 Recreate·fsGroup 없음인지(단일 작성자, persistence와 붙이기 칸 claims),
// 공유 차트 Job에 PVC가 없는지, 앱 ns에 직접 hostPath가 없는지 본다.
// 현관 원문 볼륨(D-201·D-234)은 원장과 StorageClass로 갈라 따로 본다(checkFrontRaw).
// 렌더 맥락(클러스터)마다 따로 잇는다. 운영과 VM은 같은 이름의 리소스를 따로 갖는다(policy.ts context).
import { type Doc, type Violation, SYNC_OPTIONS, protectedRes, selects } from "./lib";
import { WORKLOAD_KINDS, context, expand, id, podSpec } from "./policy";

const SC = "local-ledger";
const CLAIM = "deletion-ledger";
// 원장 계약 v1의 호스트 경로. platform/bot-slot/values.schema.json의 deletionLedger.path와 같다.
const HOST_PATH = "/mnt/bulk/homelab-bot/deletion-ledger";

const nsOf = (d: Doc): string | undefined => d.obj.metadata?.namespace ?? d.ns;
const clusterOf = (origin: string): string | undefined => origin.match(/\[([a-z0-9-]+)\]/)?.[1];

// 영속 Valkey의 PVC는 폐기 PR(purge: true)이 보호 주석을 일부러 뺀다(platform/charts/app-data/templates/_helpers.tpl data.protect). 렌더에는
// purge 값이 남지 않아 앱 데이터 렌더와 폐기 시험 values에서 이 이름만 뺀다. 평소 주석은 같은 차트의 다른 시험 values(ci/persistent.yaml) 렌더가 본다.
const purgeable = (d: Doc): boolean => d.obj.metadata?.name === "valkey-data" && (d.origin.startsWith("data:") || d.origin === "chart:charts/app-data/ci/purge.yaml");

// Kubernetes 수량(Ki·Mi·Gi·Ti만). 모르는 단위는 NaN이라 비교가 실패로 드러난다.
function bytes(q: unknown): number {
  const m = String(q ?? "").match(/^([0-9]+)(Ki|Mi|Gi|Ti)$/);
  if (!m) return Number.NaN;
  return Number(m[1]) * 1024 ** { Ki: 1, Mi: 2, Gi: 3, Ti: 4 }[m[2] as "Ki" | "Mi" | "Gi" | "Ti"];
}

export function checkVolumes(input: Doc[]): Violation[] {
  const docs = expand(input);
  const out: Violation[] = [];
  const push = (d: Doc | string, message: string) => out.push({ rule: "volume", where: typeof d === "string" ? d : id(d), message });
  const byCtx = new Map<string, Doc[]>();
  for (const d of docs) {
    const c = context(d.origin);
    byCtx.set(c, [...(byCtx.get(c) ?? []), d]);
  }

  for (const [ctx, ds] of byCtx) {
    const scs = ds.filter((d) => d.obj.kind === "StorageClass" && d.obj.metadata?.name === SC);
    const pvs = ds.filter((d) => d.obj.kind === "PersistentVolume");
    const pvcs = ds.filter((d) => d.obj.kind === "PersistentVolumeClaim");
    const ledgerPvs = pvs.filter((d) => d.obj.spec?.storageClassName === SC);
    const ledgerPvcs = pvcs.filter((d) => d.obj.spec?.storageClassName === SC);

    // 모든 PV·PVC: Git에서 빼지 않아도 Application이 매니페스트를 잠깐 비게 읽으면(path를 옮기는 병합) prune이 지운다. PV가 Retain이어도 새 PVC는
    // 빈 볼륨에 묶이고, 정적 PV면 옛 uid를 쥔 채 Released라 새 PVC가 Pending이다.
    for (const d of [...pvs, ...pvcs]) {
      if (!protectedRes(d) && !purgeable(d)) push(d, `${SYNC_OPTIONS}에 Prune=false,Delete=false가 없다. 정리(prune)나 Application 삭제가 이 볼륨을 지운다`);
    }

    // StorageClass: 동적 생성 없음, 소비자 대기, Retain, 확장 불가, Argo CD가 지우지 않음.
    for (const d of scs) {
      const o = d.obj;
      if (o.provisioner !== "kubernetes.io/no-provisioner") push(d, `provisioner가 kubernetes.io/no-provisioner가 아니다(${o.provisioner}). 동적 생성이 원장을 다른 디스크에 만든다`);
      if (o.volumeBindingMode !== "WaitForFirstConsumer") push(d, `volumeBindingMode가 WaitForFirstConsumer가 아니다(${o.volumeBindingMode})`);
      if (o.reclaimPolicy !== "Retain") push(d, `reclaimPolicy가 Retain이 아니다(${o.reclaimPolicy})`);
      if (o.allowVolumeExpansion === true) push(d, "allowVolumeExpansion을 켜지 않는다(local 볼륨은 확장되지 않는다)");
      if (!protectedRes(d)) push(d, `${SYNC_OPTIONS}에 Prune=false,Delete=false가 없다`);
    }
    if (scs.length > 1) push(`${ctx} StorageClass/${SC}`, "같은 렌더 맥락에 둘 이상이다");

    // 원장 PV: SSD 디렉터리의 local 볼륨, Retain, 노드 고정, 예약은 이름·ns만, 보호.
    for (const d of ledgerPvs) {
      const s = d.obj.spec ?? {};
      if (s.hostPath !== undefined) push(d, "hostPath PV를 쓰지 않는다. local(정적, 노드 고정)이어야 한다");
      if (s.local?.path !== HOST_PATH) push(d, `local.path가 원장 계약 경로 ${HOST_PATH}가 아니다(${s.local?.path})`);
      if (s.persistentVolumeReclaimPolicy !== "Retain") push(d, `persistentVolumeReclaimPolicy가 Retain이 아니다(${s.persistentVolumeReclaimPolicy})`);
      if (JSON.stringify(s.accessModes) !== JSON.stringify(["ReadWriteOnce"])) push(d, `accessModes는 [ReadWriteOnce]다(${JSON.stringify(s.accessModes)})`);
      if (s.volumeMode !== "Filesystem") push(d, `volumeMode가 Filesystem이 아니다(${s.volumeMode})`);
      const terms: any[] = s.nodeAffinity?.required?.nodeSelectorTerms ?? [];
      const exprs: any[] = terms[0]?.matchExpressions ?? [];
      const e = exprs[0];
      if (terms.length !== 1 || exprs.length !== 1 || e?.key !== "kubernetes.io/hostname" || e?.operator !== "In" || !Array.isArray(e?.values) || e.values.length !== 1) {
        push(d, "nodeAffinity는 kubernetes.io/hostname In [노드 하나] 하나여야 한다");
      }
      const ref = s.claimRef ?? {};
      const refKeys = Object.keys(ref).sort().join(",");
      if (refKeys !== "name,namespace") push(d, `claimRef는 name·namespace만 적는다(지금 ${refKeys || "없음"}). uid를 고정하면 재구축 때 새 PVC에 묶이지 않는다`);
      if (ref.name !== CLAIM) push(d, `claimRef.name이 ${CLAIM}이 아니다(${ref.name})`);
      if (scs.length === 0) push(d, `같은 렌더 맥락에 StorageClass ${SC}가 없다`);
    }

    // 원장 PVC: 미리 묶은 PV와 서로 가리키는지, 보호, 용량.
    for (const d of ledgerPvcs) {
      const s = d.obj.spec ?? {};
      if (d.obj.metadata?.name !== CLAIM) push(d, `${SC} PVC 이름은 ${CLAIM}이다`);
      if (JSON.stringify(s.accessModes) !== JSON.stringify(["ReadWriteOnce"])) push(d, `accessModes는 [ReadWriteOnce]다(${JSON.stringify(s.accessModes)})`);
      if (typeof s.volumeName !== "string" || s.volumeName === "") push(d, "volumeName으로 원장 PV를 정확히 고른다(다른 PV에 묶이지 않게)");
      const cluster = clusterOf(d.origin);
      if (cluster === undefined) continue; // 차트 시험 values 렌더에는 PV가 없다
      const pv = pvs.find((p) => p.obj.metadata?.name === s.volumeName);
      // 클러스터 렌더에는 원장 PV가 꼭 있어야 한다. 운영은 SSD, VM은 VM 안 가상 둘째 디스크다(docs/runbooks-public/vm.md).
      if (!pv) {
        push(d, `같은 클러스터(${cluster})에 PV ${s.volumeName}가 없다. 원장 PVC가 Pending으로 남는다(platform/root/values-${cluster}.yaml의 cluster.deletionLedger)`);
        continue;
      }
      if (pv.obj.spec?.storageClassName !== s.storageClassName) push(d, `PV ${s.volumeName}의 storageClassName(${pv.obj.spec?.storageClassName})이 PVC(${s.storageClassName})와 다르다`);
      const ref = pv.obj.spec?.claimRef ?? {};
      if (ref.name !== d.obj.metadata?.name || ref.namespace !== nsOf(d)) push(d, `PV ${s.volumeName}의 claimRef(${ref.namespace}/${ref.name})가 이 PVC(${nsOf(d)}/${d.obj.metadata?.name})가 아니다`);
      const want = bytes(s.resources?.requests?.storage);
      const have = bytes(pv.obj.spec?.capacity?.storage);
      if (!(want <= have)) push(d, `요청 용량 ${s.resources?.requests?.storage}이 PV 용량 ${pv.obj.spec?.capacity?.storage}보다 크다(묶이지 않는다)`);
    }
    // PV가 예약한 PVC가 같은 맥락에 있으면 그 PVC도 이 PV를 골라야 한다(SC가 다른 PVC가 같은 이름을 쓰는 실수).
    for (const pv of ledgerPvs) {
      const ref = pv.obj.spec?.claimRef ?? {};
      const pvc = pvcs.find((p) => p.obj.metadata?.name === ref.name && nsOf(p) === ref.namespace);
      if (pvc && (pvc.obj.spec?.storageClassName !== SC || pvc.obj.spec?.volumeName !== pv.obj.metadata?.name)) {
        push(pv, `예약한 PVC ${ref.namespace}/${ref.name}가 이 PV를 고르지 않는다(storageClassName ${pvc.obj.spec?.storageClassName}, volumeName ${pvc.obj.spec?.volumeName})`);
      }
    }

    // 워크로드. 원장 claim은 이름(deletion-ledger)이나 같은 맥락의 local-ledger PVC로 알아본다. 차트 시험 values는 PVC 없이 렌더된다.
    const ledgerNames = new Set(ledgerPvcs.map((p) => `${nsOf(p)}/${p.obj.metadata?.name}`));
    const users: Doc[] = [];
    for (const d of ds) {
      if (!WORKLOAD_KINDS.has(d.obj.kind)) continue;
      const spec = podSpec(d.obj) ?? {};
      const ns = nsOf(d);
      const vols: any[] = spec.volumes ?? [];
      // 직접 hostPath는 앱 ns에 두지 않는다(PSA restricted가 거부하지만 렌더에서 먼저 막는다). sandbox는 policy.ts checkSandbox가 본다.
      if (ns?.startsWith("app-")) for (const v of vols) if (v?.hostPath) push(d, `앱 ns에 hostPath 볼륨 ${v.name}을 두지 않는다. 데이터는 PVC로 붙인다`);
      // 참조 이름은 문자열이어야 한다. 템플릿이 따옴표 없이 "null"을 내면 YAML null이 되는데, kubeconform -strict는 이 필드에 null을 받아
      // 참조가 소리 없이 사라진다("123"·"true"는 타입 오류로 잡는다). 공유 차트 ci/attach-edge.yaml이 이 경우를 렌더한다.
      const refs: [string, unknown][] = [];
      for (const v of vols) {
        if (v?.secret) refs.push([`volumes ${v.name} secret.secretName`, v.secret.secretName]);
        if (v?.configMap) refs.push([`volumes ${v.name} configMap.name`, v.configMap.name]);
      }
      for (const c of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
        for (const e of c?.envFrom ?? []) {
          if (e?.configMapRef) refs.push([`${c.name} envFrom configMapRef.name`, e.configMapRef.name]);
          if (e?.secretRef) refs.push([`${c.name} envFrom secretRef.name`, e.secretRef.name]);
        }
      }
      for (const [where, name] of refs) if (typeof name !== "string" || name === "") push(d, `${where}: 비지 않은 문자열이어야 한다(지금 ${JSON.stringify(name)}). 템플릿에서 | quote로 낸다`);
      const claims = vols.filter((v) => v?.persistentVolumeClaim).map((v) => String(v.persistentVolumeClaim.claimName));
      const isLedger = (c: string) => c === CLAIM || ledgerNames.has(`${ns}/${c}`);
      const ledger = claims.some(isLedger);
      const role = d.obj.spec?.template?.metadata?.labels?.["homelab.ukyi.app/role"];
      const sharedApp = String(d.obj.metadata?.labels?.["homelab.ukyi.app/chart"] ?? "").match(/^app-[0-9]/) !== null;
      // 공유 차트 앱의 영속 볼륨은 단일 작성자다. RollingUpdate는 새 파드가 Ready가 될 때까지 옛 파드와 함께 쓴다.
      if (d.obj.kind === "Deployment" && sharedApp && claims.length > 0 && d.obj.spec?.strategy?.type !== "Recreate") {
        push(d, `PVC(${claims.join(", ")})를 붙인 앱은 strategy Recreate여야 한다(단일 작성자, 지금 ${d.obj.spec?.strategy?.type})`);
      }
      if (sharedApp && !ledger) {
        // 공유 차트의 PVC(persistence·붙이기 칸 claims)는 앱 컨테이너 몫이다. 마이그레이션 Job이 붙이면 Sync hook이 앱 파드와 함께 같은 볼륨에 쓴다.
        // 원장은 아래 원장 규칙이 같은 것을 본다.
        if (d.obj.kind !== "Deployment" && claims.length > 0) push(d, `공유 차트 ${d.obj.kind}에 PVC(${claims.join(", ")})를 붙이지 않는다. 마이그레이션 Job에는 볼륨이 /tmp뿐이다`);
        // fsGroup이 있으면 kubelet이 볼륨을 g+rw·setgid로 바꿔 0700을 요구하는 앱이 시작을 거절한다(공유 차트 _helpers.tpl app.podSecurity).
        if (d.obj.kind === "Deployment" && claims.length > 0 && spec.securityContext?.fsGroup !== undefined) push(d, `PVC(${claims.join(", ")})를 붙인 공유 차트 앱 파드에 fsGroup을 두지 않는다(볼륨 권한이 g+rw·setgid로 바뀐다)`);
      }
      // 원장은 persistence 볼륨으로만 붙인다. 붙이기 칸(attach.claims, 볼륨 claim-<이름>)은 ApplicationSet이 클러스터별로 넣는 값이라
      // 원장을 가리키면 원장 계약(게시 서버 하나, 단일 작성자)을 사람 값 밖에서 바꾼다.
      if (sharedApp) for (const v of vols) if (v?.persistentVolumeClaim && v.name !== "persistence" && isLedger(String(v.persistentVolumeClaim.claimName))) {
        push(d, `원장 PVC ${v.persistentVolumeClaim.claimName}를 볼륨 ${v.name}로 붙인다. 원장은 persistence로만 붙인다(붙이기 칸 claims 불가)`);
      }
      if (!ledger) continue;
      users.push(d);
      if (d.obj.kind !== "Deployment") push(d, `원장 PVC는 게시 서버 Deployment만 붙인다(${d.obj.kind}). 마이그레이션·백업·복원 Job에는 붙이지 않는다`);
      if (ns === "sandbox" || !ns?.startsWith("app-")) push(d, `원장 PVC를 ${ns ?? "ns 없음"} 워크로드에 붙이지 않는다(작업자에는 원장이 보이지 않아야 한다, 설계 C.8)`);
      if (role !== undefined) push(d, `원장 PVC를 role ${role} 파드에 붙이지 않는다`);
      if (d.obj.kind === "Deployment") {
        if (d.obj.spec?.strategy?.type !== "Recreate") push(d, `원장 PVC를 붙인 Deployment는 strategy Recreate여야 한다(지금 ${d.obj.spec?.strategy?.type})`);
        if (typeof d.obj.spec?.replicas !== "number" || d.obj.spec.replicas > 1) push(d, `원장 PVC를 붙인 Deployment는 replicas 0 또는 1이다(지금 ${d.obj.spec?.replicas})`);
      }
      // fsGroup이 있으면 kubelet이 볼륨을 g+rw·setgid로 바꿔 원장 계약 권한(0600·0750)이 깨진다(공유 차트 _helpers.tpl app.podSecurity).
      if (spec.securityContext?.fsGroup !== undefined) push(d, "원장 PVC를 붙인 파드에 fsGroup을 두지 않는다(볼륨 권한이 0660·2770으로 바뀐다)");
    }
    if (users.length > 1) push(`${ctx} PVC/${CLAIM}`, `원장 PVC를 붙인 워크로드가 ${users.length}개다(${users.map((u) => `${u.obj.kind}/${u.obj.metadata?.name}`).join(", ")}). 게시 서버 하나만`);
  }
  return [...out, ...checkFrontRaw(input)];
}

// 현관 원문 보관소의 두 볼륨(D-201·D-234, platform/bot-slot/templates/front-raw.yaml, 봇 src/front-raw-store.ts).
// 원장과 다른 점: PVC도 bot-slot이 만들고, 봇 Deployment에는 붙이기 칸(attach.claims)으로 붙고, 뒤에 정리 CronJob이 함께 붙을 수 있다.
// 그래서 원장 규칙(게시 서버 Deployment 하나, persistence로만)에 넣지 않고 StorageClass local-front-raw로 갈라 여기서 본다.
//   1. 켤 수 있는 클러스터: FRONT_RAW_CLUSTERS 밖 클러스터 렌더에는 원문 리소스가 하나도 없다(SC·PV·PVC·env ConfigMap·그것을 가리키는 파드·FRONT_RAW_ env).
//   2. SC·PV·PVC: 원장과 같은 보호(Retain, no-provisioner, Prune=false,Delete=false, 노드 고정, claimRef 이름·ns만)에 더해, 역할마다 호스트 경로·PVC
//      이름이 정해진 짝이고 두 PV는 같은 노드다. 클러스터 렌더에서 PVC는 둘이 함께 있고 각자 자기 PV를 고른다.
//   3. 붙이는 쪽: 둘 중 하나만 붙이면 안 된다(봇은 env 둘이 다 있어야 연다). 공유 차트 앱은 Deployment 하나, replicas 0·1(보관소는 한 프로세스만
//      연다는 전제), 붙이기 칸 볼륨(claim-<이름>)으로만, 앱 컨테이너 app만. 그 컨테이너는 env ConfigMap front-raw-env를 envFrom으로 받고, 그 값
//      FRONT_RAW_DIR·FRONT_RAW_COPY_DIR가 각각 주·사본 claim의 마운트 경로와 같다(바꿔 적으면 봇이 역할 표식이 달라 열지 않는다).
//      공유 차트 밖 워크로드는 정리 CronJob 하나만(platform/bot-slot/templates/front-raw-purge.yaml). 같은 uid라 정리 작업도 원문을 읽을 수 있어
//      집행 자리는 파일 권한이 아니라 정리 컨테이너의 고정 명령이고, 원장·봇 자격·DB 접근을 주지 않는 것으로 범위를 묶는다. 그래서 정리 CronJob은
//      Forbid, Job 기한, 컨테이너 하나(고정 command, 봇 이미지 digest, 읽기 전용 루트·권한 상승 없음·drop ALL·uid 65532), fsGroup 없음,
//      서비스 계정 토큰·Service env 없음, 봇 selector 라벨 없음, env·마운트 짝(봇과 같은 규칙)을 모두 지켜야 하고, 파드·컨테이너 키와 볼륨·마운트·
//      envFrom은 허용 목록(FRONT_RAW_PURGE_*_KEYS, 원문 PVC 둘, front-raw-env 하나) 밖을 두지 않는다. 정리 파드를 고르는 NetworkPolicy 허용은
//      그 ns의 공유 차트 정책뿐이다. 그 정책은 모든 파드를 골라 여기서 뺄 수 없다.
export const FRONT_RAW_SC = "local-front-raw";
export const FRONT_RAW_ENV_CM = "front-raw-env";
// 역할 → PVC 이름·호스트 경로(host/lib.sh FRONT_RAW_COPY_REL, host/clusters/*.env FRONT_RAW_HOST_DIR, bot-slot schema)·봇 env 키(봇 src/front-raw-config.ts).
export const FRONT_RAW = [
  { role: "primary", claim: "front-raw", hostPath: "/var/lib/homelab-bot/front-raw", env: "FRONT_RAW_DIR" },
  { role: "copy", claim: "front-raw-copy", hostPath: "/mnt/bulk/homelab-bot/front-raw-copy", env: "FRONT_RAW_COPY_DIR" },
] as const;
// 원문 볼륨을 둘 수 있는 클러스터(D-234). platform/root/values-<클러스터>.yaml frontRaw와 이 표를 함께 바꾼다.
export const FRONT_RAW_CLUSTERS = ["prod", "vm"];
// 정리 CronJob의 고정 명령(봇 src/front-raw-purge-main.ts)과 이미지. 봇 Dockerfile의 ENTRYPOINT가 비어 command가 그대로 돈다.
export const FRONT_RAW_PURGE_COMMAND = ["node", "dist/src/front-raw-purge-main.js"];
const FRONT_RAW_PURGE_IMAGE = /^ghcr\.io\/ukyi-app\/homelab-bot@sha256:[0-9a-f]{64}$/;
// 정리 CronJob 파드·컨테이너에 둘 수 있는 키(허용 목록). 정리 작업은 봇과 같은 uid라 이 밖의 키 하나로 고정 명령 옆에서 다른 코드가
// 원문을 읽는다(lifecycle·probe의 exec, env NODE_OPTIONS, workingDir, 진입점을 덮는 볼륨). 막을 키를 나열하면 빠진 키가 그대로 길이 된다.
// 파드 키는 템플릿(platform/bot-slot/templates/front-raw-purge.yaml)이 쓰는 것뿐이다. API 서버가 채우는 기본 키(dnsPolicy·schedulerName 등)는
// 렌더에 없어 받지 않는다. initContainers도 여기서 막는다. 키를 더할 때는 그 키가 다른 프로세스·파일·env를 들이지 않는지 먼저 본다.
const FRONT_RAW_PURGE_POD_KEYS = new Set(["restartPolicy", "automountServiceAccountToken", "enableServiceLinks", "securityContext", "containers", "volumes"]);
const FRONT_RAW_PURGE_CONTAINER_KEYS = new Set([
  "name",
  "image",
  "imagePullPolicy",
  "command",
  "envFrom",
  "securityContext",
  "resources",
  "volumeMounts",
  "terminationMessagePath",
  "terminationMessagePolicy",
]);
// 봇 보관소는 폴더·파일 소유자가 자기 uid여야 연다(공유 차트 runAsUser와 같은 값).
const BOT_UID = 65532;
// 봇 파드 selector 키(platform/bot-slot/templates/_helpers.tpl botSlot.targetSelector). 정리 파드가 가지면 봇 전용 NetworkPolicy 허용을 받는다.
const BOT_SELECTOR_KEY = "homelab.ukyi.app/app";
const isSharedApp = (d: Doc): boolean => /^app-[0-9]/.test(String(d.obj.metadata?.labels?.["homelab.ukyi.app/chart"] ?? ""));
// 파드 템플릿 라벨. CronJob은 jobTemplate 아래에 있어 spec.template만 보면 빈다.
const podLabels = (o: any): Record<string, unknown> =>
  (o?.kind === "Pod" ? o : o?.kind === "CronJob" ? o?.spec?.jobTemplate?.spec?.template : o?.spec?.template)?.metadata?.labels ?? {};

export function checkFrontRaw(input: Doc[]): Violation[] {
  const docs = expand(input);
  const out: Violation[] = [];
  const push = (d: Doc | string, message: string) => out.push({ rule: "front-raw", where: typeof d === "string" ? d : id(d), message });
  const byCtx = new Map<string, Doc[]>();
  for (const d of docs) {
    const c = context(d.origin);
    byCtx.set(c, [...(byCtx.get(c) ?? []), d]);
  }
  const claimNames = new Set<string>(FRONT_RAW.map((r) => r.claim));
  const hostPaths = new Set<string>(FRONT_RAW.map((r) => r.hostPath));
  const envKeys = new Set<string>(FRONT_RAW.map((r) => r.env));

  for (const [ctx, ds] of byCtx) {
    const cluster = clusterOf(ds[0]?.origin ?? "");
    const scs = ds.filter((d) => d.obj.kind === "StorageClass" && d.obj.metadata?.name === FRONT_RAW_SC);
    const pvs = ds.filter((d) => d.obj.kind === "PersistentVolume");
    const pvcs = ds.filter((d) => d.obj.kind === "PersistentVolumeClaim");
    const rawPvs = pvs.filter((d) => d.obj.spec?.storageClassName === FRONT_RAW_SC || hostPaths.has(String(d.obj.spec?.local?.path ?? d.obj.spec?.hostPath?.path)));
    const rawPvcs = pvcs.filter((d) => d.obj.spec?.storageClassName === FRONT_RAW_SC || claimNames.has(String(d.obj.metadata?.name)));
    const envCms = ds.filter((d) => d.obj.kind === "ConfigMap" && (d.obj.metadata?.name === FRONT_RAW_ENV_CM || Object.keys(d.obj.data ?? {}).some((k) => envKeys.has(k))));
    const isRaw = (c: string) => claimNames.has(c);
    const workloads = ds.filter((d) => WORKLOAD_KINDS.has(d.obj.kind));
    const refsOf = (spec: any) => {
      const vols: any[] = spec?.volumes ?? [];
      const claims = vols.filter((v) => v?.persistentVolumeClaim && isRaw(String(v.persistentVolumeClaim.claimName)));
      const ctrs: any[] = [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])];
      const envFrom = ctrs.filter((c) => (c?.envFrom ?? []).some((e: any) => e?.configMapRef?.name === FRONT_RAW_ENV_CM));
      const envDirect = ctrs.filter((c) => (c?.env ?? []).some((e: any) => envKeys.has(String(e?.name))));
      return { claims, envFrom, envDirect };
    };

    // 1. 켤 수 있는 클러스터 밖에는 원문 리소스 0.
    if (cluster !== undefined && !FRONT_RAW_CLUSTERS.includes(cluster)) {
      for (const d of [...scs, ...rawPvs, ...rawPvcs, ...envCms]) push(d, `${cluster}에는 현관 원문 리소스를 두지 않는다(D-234: 지금은 ${FRONT_RAW_CLUSTERS.join(", ")}만, 표 tools/ci/volume.ts FRONT_RAW_CLUSTERS)`);
      for (const d of workloads) {
        const r = refsOf(podSpec(d.obj));
        if (r.claims.length + r.envFrom.length + r.envDirect.length > 0) push(d, `${cluster}에서 현관 원문 볼륨·env를 가리킨다(D-234, 표 tools/ci/volume.ts FRONT_RAW_CLUSTERS)`);
      }
      continue;
    }

    // 2. SC·PV·PVC.
    for (const d of scs) {
      const o = d.obj;
      if (o.provisioner !== "kubernetes.io/no-provisioner") push(d, `provisioner가 kubernetes.io/no-provisioner가 아니다(${o.provisioner}). 동적 생성이 원문을 다른 디스크에 만든다`);
      if (o.volumeBindingMode !== "WaitForFirstConsumer") push(d, `volumeBindingMode가 WaitForFirstConsumer가 아니다(${o.volumeBindingMode})`);
      if (o.reclaimPolicy !== "Retain") push(d, `reclaimPolicy가 Retain이 아니다(${o.reclaimPolicy})`);
      if (o.allowVolumeExpansion === true) push(d, "allowVolumeExpansion을 켜지 않는다(local 볼륨은 확장되지 않는다)");
      if (!protectedRes(d)) push(d, `${SYNC_OPTIONS}에 Prune=false,Delete=false가 없다`);
    }
    if (scs.length > 1) push(`${ctx} StorageClass/${FRONT_RAW_SC}`, "같은 렌더 맥락에 둘 이상이다");
    const nodes = new Set<string>();
    for (const d of rawPvs) {
      const s = d.obj.spec ?? {};
      if (s.storageClassName !== FRONT_RAW_SC) push(d, `원문 경로(${s.local?.path ?? s.hostPath?.path})의 PV는 StorageClass ${FRONT_RAW_SC}다(지금 ${s.storageClassName})`);
      if (s.hostPath !== undefined) push(d, "hostPath PV를 쓰지 않는다. local(정적, 노드 고정)이어야 한다");
      const want = FRONT_RAW.find((r) => r.hostPath === s.local?.path);
      if (!want) push(d, `local.path가 원문 폴더(${[...hostPaths].join(", ")})가 아니다(${s.local?.path})`);
      else if (s.claimRef?.name !== want.claim) push(d, `${want.role} 폴더 ${want.hostPath}의 PV는 PVC ${want.claim}에 묶는다(지금 claimRef.name ${s.claimRef?.name}). 바뀌면 봇이 역할 표식이 다른 폴더를 받는다`);
      if (s.persistentVolumeReclaimPolicy !== "Retain") push(d, `persistentVolumeReclaimPolicy가 Retain이 아니다(${s.persistentVolumeReclaimPolicy})`);
      if (JSON.stringify(s.accessModes) !== JSON.stringify(["ReadWriteOnce"])) push(d, `accessModes는 [ReadWriteOnce]다(${JSON.stringify(s.accessModes)})`);
      if (s.volumeMode !== "Filesystem") push(d, `volumeMode가 Filesystem이 아니다(${s.volumeMode})`);
      const terms: any[] = s.nodeAffinity?.required?.nodeSelectorTerms ?? [];
      const e = terms[0]?.matchExpressions?.[0];
      if (terms.length !== 1 || (terms[0]?.matchExpressions ?? []).length !== 1 || e?.key !== "kubernetes.io/hostname" || e?.operator !== "In" || !Array.isArray(e?.values) || e.values.length !== 1) {
        push(d, "nodeAffinity는 kubernetes.io/hostname In [노드 하나] 하나여야 한다");
      } else nodes.add(String(e.values[0]));
      const refKeys = Object.keys(s.claimRef ?? {}).sort().join(",");
      if (refKeys !== "name,namespace") push(d, `claimRef는 name·namespace만 적는다(지금 ${refKeys || "없음"}). uid를 고정하면 재구축 때 새 PVC에 묶이지 않는다`);
      if (!protectedRes(d)) push(d, `${SYNC_OPTIONS}에 Prune=false,Delete=false가 없다`);
      if (scs.length === 0) push(d, `같은 렌더 맥락에 StorageClass ${FRONT_RAW_SC}가 없다`);
    }
    if (nodes.size > 1) push(`${ctx} PersistentVolume(${FRONT_RAW_SC})`, `원문 PV 둘의 노드가 다르다(${[...nodes].join(", ")}). 봇 파드가 두 볼륨을 함께 붙일 노드가 없다`);
    for (const r of FRONT_RAW) {
      const n = rawPvs.filter((d) => d.obj.spec?.local?.path === r.hostPath).length;
      if (n > 1) push(`${ctx} PersistentVolume(${r.hostPath})`, `같은 원문 폴더를 가리키는 PV가 ${n}개다`);
    }
    for (const d of rawPvcs) {
      const s = d.obj.spec ?? {};
      if (!claimNames.has(String(d.obj.metadata?.name))) push(d, `${FRONT_RAW_SC} PVC 이름은 ${[...claimNames].join("·")}다`);
      if (s.storageClassName !== FRONT_RAW_SC) push(d, `원문 PVC ${d.obj.metadata?.name}의 storageClassName은 ${FRONT_RAW_SC}다(지금 ${s.storageClassName})`);
      if (JSON.stringify(s.accessModes) !== JSON.stringify(["ReadWriteOnce"])) push(d, `accessModes는 [ReadWriteOnce]다(${JSON.stringify(s.accessModes)})`);
      if (typeof s.volumeName !== "string" || s.volumeName === "") push(d, "volumeName으로 원문 PV를 정확히 고른다(다른 PV에 묶이지 않게)");
      if (!protectedRes(d)) push(d, `${SYNC_OPTIONS}에 Prune=false,Delete=false가 없다. 값을 꺼도 claim이 남아야 PV가 Released로 떨어지지 않는다`);
      if (cluster === undefined) continue; // 차트 시험 values 렌더에는 다른 차트의 PV가 없을 수 있다
      const pv = pvs.find((p) => p.obj.metadata?.name === s.volumeName);
      if (!pv) {
        push(d, `같은 클러스터(${cluster})에 PV ${s.volumeName}가 없다. 원문 PVC가 Pending으로 남는다(platform/root/values-${cluster}.yaml의 cluster.frontRaw)`);
        continue;
      }
      if (pv.obj.spec?.storageClassName !== s.storageClassName) push(d, `PV ${s.volumeName}의 storageClassName(${pv.obj.spec?.storageClassName})이 PVC(${s.storageClassName})와 다르다`);
      const ref = pv.obj.spec?.claimRef ?? {};
      if (ref.name !== d.obj.metadata?.name || ref.namespace !== nsOf(d)) push(d, `PV ${s.volumeName}의 claimRef(${ref.namespace}/${ref.name})가 이 PVC(${nsOf(d)}/${d.obj.metadata?.name})가 아니다`);
      if (!(bytes(s.resources?.requests?.storage) <= bytes(pv.obj.spec?.capacity?.storage))) push(d, `요청 용량 ${s.resources?.requests?.storage}이 PV 용량 ${pv.obj.spec?.capacity?.storage}보다 크다(묶이지 않는다)`);
    }
    if (cluster !== undefined && rawPvcs.length > 0) {
      for (const r of FRONT_RAW) {
        const n = rawPvcs.filter((p) => p.obj.metadata?.name === r.claim).length;
        if (n !== 1) push(`${ctx} PVC/${r.claim}`, `원문 PVC ${r.claim}가 ${n}개다. 주·사본 PVC는 하나씩 함께 있어야 한다(봇은 두 폴더가 다 있어야 연다)`);
      }
    }

    // 3. 붙이는 쪽.
    const users = { deploy: [] as Doc[], cron: [] as Doc[] };
    for (const d of workloads) {
      const spec = podSpec(d.obj) ?? {};
      const r = refsOf(spec);
      if (r.claims.length + r.envFrom.length + r.envDirect.length === 0) continue;
      const ns = nsOf(d);
      const sharedApp = isSharedApp(d);
      const mounted = new Set(r.claims.map((v) => String(v.persistentVolumeClaim.claimName)));
      for (const x of FRONT_RAW) if (!mounted.has(x.claim)) push(d, `원문 PVC ${x.claim}가 없다(지금 ${[...mounted].join(", ") || "없음"}). 원문 볼륨·env는 주·사본 둘을 함께 붙인다`);
      for (const c of r.envDirect) push(d, `컨테이너 ${c.name}의 env에 ${[...envKeys].join("·")}를 직접 둔다. 값은 bot-slot의 ConfigMap ${FRONT_RAW_ENV_CM} 하나로만 넘긴다(앱 values는 운영·VM 공용이다)`);
      if (ns === "sandbox" || !ns?.startsWith("app-")) push(d, `원문 볼륨을 ${ns ?? "ns 없음"} 워크로드에 붙이지 않는다(작업자에는 원문이 보이지 않아야 한다)`);
      const role = podLabels(d.obj)["homelab.ukyi.app/role"];
      if (role !== undefined) push(d, `원문 볼륨을 role ${role} 파드에 붙이지 않는다`);
      // 컨테이너 하나가 env ConfigMap을 그대로(prefix 없이) 받고, 그 두 값이 각 claim의 읽기·쓰기 마운트 경로와 같은지(봇·정리 작업 공통).
      // 바꿔 적으면 보관소가 역할 표식이 다른 폴더를 받아 열지 않는다.
      const envMountPair = (c: any, who: string) => {
        const prefix = (c.envFrom ?? []).find((e: any) => e?.configMapRef?.name === FRONT_RAW_ENV_CM)?.prefix;
        if (prefix !== undefined && prefix !== "") push(d, `envFrom ${FRONT_RAW_ENV_CM}에 prefix(${prefix})가 있다. ${who}가 ${[...envKeys].join("·")}를 찾지 못한다`);
        const cms = envCms.filter((x) => x.obj.metadata?.name === FRONT_RAW_ENV_CM && nsOf(x) === ns);
        if (cms.length !== 1) {
          push(d, `같은 ns(${ns})의 ConfigMap ${FRONT_RAW_ENV_CM}가 이 렌더에 ${cms.length}개다(하나여야 한다, bot-slot frontRaw). 없으면 컨테이너가 만들어지지 않는다`);
          return;
        }
        const data = cms[0].obj.data ?? {};
        for (const x of FRONT_RAW) {
          const vol = r.claims.find((v) => v.persistentVolumeClaim.claimName === x.claim);
          if (!vol) continue; // 위에서 "없다"로 이미 걸렸다
          const mounts = (c.volumeMounts ?? []).filter((m: any) => m?.name === vol?.name);
          if (mounts.length !== 1 || mounts[0].readOnly === true || mounts[0].subPath !== undefined || mounts[0].subPathExpr !== undefined) {
            push(d, `${who} 컨테이너에 원문 PVC ${x.claim}의 읽기·쓰기 마운트(subPath 없음)가 하나 있어야 한다(지금 ${JSON.stringify(mounts)})`);
            continue;
          }
          if (data[x.env] !== mounts[0].mountPath) push(d, `env ${x.env}(${JSON.stringify(data[x.env])}, ConfigMap ${FRONT_RAW_ENV_CM})가 ${x.role} PVC ${x.claim}의 마운트 경로 ${mounts[0].mountPath}와 다르다. 보관소는 역할 표식이 맞지 않으면 열지 않는다`);
        }
      };
      if (sharedApp && d.obj.kind === "Deployment") {
        users.deploy.push(d);
        if (typeof d.obj.spec?.replicas !== "number" || d.obj.spec.replicas > 1) push(d, `원문 볼륨을 붙인 Deployment는 replicas 0 또는 1이다(지금 ${d.obj.spec?.replicas}). 보관소는 한 프로세스만 연다`);
        for (const v of r.claims) if (!String(v.name).startsWith("claim-")) push(d, `원문 PVC ${v.persistentVolumeClaim.claimName}를 볼륨 ${v.name}로 붙인다. 붙이기 칸(attach.claims, 볼륨 claim-<이름>)으로만 붙인다`);
        const app = (spec.containers ?? []).find((c: any) => c?.name === "app");
        const ctrs: any[] = [...(spec.initContainers ?? []), ...(spec.containers ?? [])];
        for (const c of ctrs) {
          if (c === app) continue;
          if ((c?.volumeMounts ?? []).some((m: any) => r.claims.some((v) => v.name === m?.name))) push(d, `컨테이너 ${c?.name}에 원문 볼륨이 붙었다(앱 컨테이너 app만)`);
          if (r.envFrom.includes(c)) push(d, `컨테이너 ${c?.name}가 ${FRONT_RAW_ENV_CM}를 받는다(앱 컨테이너 app만)`);
        }
        if (!app || !r.envFrom.includes(app)) {
          push(d, `앱 컨테이너 app이 ConfigMap ${FRONT_RAW_ENV_CM}를 envFrom으로 받지 않는다. 봇은 env가 없으면 원문 볼륨을 쓰지 않는다`);
          continue;
        }
        envMountPair(app, "앱");
      } else if (!sharedApp && d.obj.kind === "CronJob") {
        users.cron.push(d);
        if (d.obj.spec?.concurrencyPolicy !== "Forbid") push(d, `원문 정리 CronJob의 concurrencyPolicy는 Forbid다(지금 ${d.obj.spec?.concurrencyPolicy}). 두 정리가 같은 폴더를 함께 열지 않는다`);
        // 같은 uid라 정리 작업도 원문을 읽을 수 있다. 범위는 허용 목록이 정한다: 파드·컨테이너 키(FRONT_RAW_PURGE_*_KEYS), 원문 PVC 볼륨 둘과
        // 그 마운트 둘, envFrom front-raw-env 하나, 고정 command. Secret·원장 PVC·configMap 덧씌우기도 이 목록 밖이라 걸린다.
        const extraKeys = (o: any, keys: string[]) => Object.keys(o ?? {}).filter((k) => !keys.includes(k));
        const podExtra = extraKeys(spec, [...FRONT_RAW_PURGE_POD_KEYS]);
        if (podExtra.length > 0) push(d, `원문 정리 파드 spec에 허용 목록 밖 키(${podExtra.join(", ")})가 있다. 허용: ${[...FRONT_RAW_PURGE_POD_KEYS].join("·")}`);
        // 원문 claim이 빠진 경우는 위 "원문 PVC …가 없다"가 본다. 여기서는 그 밖의 볼륨과 같은 claim을 두 번 붙인 볼륨을 본다.
        const vols: any[] = spec.volumes ?? [];
        const rawVol = (v: any) => extraKeys(v, ["name", "persistentVolumeClaim"]).length === 0 && extraKeys(v?.persistentVolumeClaim, ["claimName"]).length === 0 && isRaw(String(v?.persistentVolumeClaim?.claimName));
        const volClaims = vols.map((v) => String(v?.persistentVolumeClaim?.claimName));
        if (!vols.every(rawVol) || new Set(volClaims).size !== vols.length) {
          push(d, `원문 정리 파드 볼륨은 원문 PVC 볼륨 둘만 둔다(${[...claimNames].join("·")}, 키 name·persistentVolumeClaim.claimName. 지금 ${JSON.stringify(vols)}). 다른 볼륨은 진입점을 덮거나 자격·원장을 준다`);
        }
        // 마운트에서 멈춘 파드도 다음 정시(1시간) 전에 실패로 끝나야 Forbid가 다음 실행을 막지 않고 정리 실패 경보가 운다.
        const deadline = d.obj.spec?.jobTemplate?.spec?.activeDeadlineSeconds;
        if (!Number.isInteger(deadline) || deadline < 1 || deadline > 3599) push(d, `원문 정리 Job에 activeDeadlineSeconds(1~3599초)가 있어야 한다(지금 ${deadline}). 멈춘 파드가 끝나지 않으면 Forbid가 다음 정리를 막는다`);
        // fsGroup이 있으면 kubelet이 두 폴더를 g+rw·setgid로 바꿔(0700 → 2770) 봇이 permissions_too_open으로 보관소를 열지 않는다.
        if (spec.securityContext?.fsGroup !== undefined) push(d, `원문 정리 파드에 fsGroup(${spec.securityContext.fsGroup})을 두지 않는다. 두 폴더 권한이 g+rw·setgid로 바뀌어 봇이 보관소를 열지 않는다`);
        if (spec.automountServiceAccountToken !== false) push(d, `원문 정리 파드는 automountServiceAccountToken: false다(지금 ${spec.automountServiceAccountToken}). 서비스 계정 토큰을 주지 않는다`);
        if (spec.enableServiceLinks !== false) push(d, `원문 정리 파드는 enableServiceLinks: false다(지금 ${spec.enableServiceLinks}). 같은 ns Service 주소를 env로 받지 않는다`);
        const selector = podLabels(d.obj)[BOT_SELECTOR_KEY];
        if (selector !== undefined) push(d, `원문 정리 파드 라벨에 봇 selector ${BOT_SELECTOR_KEY}(${selector})를 두지 않는다. 봇 전용 NetworkPolicy 허용(작업자·Kubernetes API 등)을 함께 받는다`);
        // 허용은 합집합이라 정책 하나가 더해지면 그만큼 길이 열린다. 규칙이 빈 정책(모두 막음)은 길을 열지 않아 받는다. 선택자를 뺀 정책은 모든 파드를 고른다.
        for (const np of ds) {
          if (np.obj.kind !== "NetworkPolicy" || nsOf(np) !== ns || !selects(np.obj.spec?.podSelector ?? {}, podLabels(d.obj) as Record<string, string>)) continue;
          if (isSharedApp(np) || (np.obj.spec?.ingress ?? []).length + (np.obj.spec?.egress ?? []).length === 0) continue;
          push(d, `NetworkPolicy ${np.obj.metadata?.name}가 원문 정리 파드에 길을 더 연다. 공유 앱 차트 정책 밖의 허용은 정리 파드를 고르지 않는다(podSelector ${JSON.stringify(np.obj.spec?.podSelector ?? {})})`);
        }
        const ctrs: any[] = spec.containers ?? [];
        if (ctrs.length !== 1) {
          push(d, `원문 정리 파드는 컨테이너 하나만 둔다(지금 ${ctrs.length}개). 고정 명령 밖 프로세스가 두 폴더를 연다`);
          continue;
        }
        const c = ctrs[0];
        const ctrExtra = extraKeys(c, [...FRONT_RAW_PURGE_CONTAINER_KEYS]);
        if (ctrExtra.length > 0) push(d, `원문 정리 컨테이너 ${c.name}에 허용 목록 밖 키(${ctrExtra.join(", ")})가 있다. 허용: ${[...FRONT_RAW_PURGE_CONTAINER_KEYS].join("·")}`);
        // 원문 마운트의 모양(하나씩, 읽기·쓰기, subPath 없음, 경로 짝)은 아래 envMountPair가 본다. 여기서는 원문 볼륨이 아닌 마운트와 그 밖의 키를 본다.
        const rawVolNames = new Set(vols.filter(rawVol).map((v) => String(v.name)));
        const badMounts = (c.volumeMounts ?? []).filter((m: any) => !rawVolNames.has(String(m?.name)) || extraKeys(m, ["name", "mountPath", "readOnly", "subPath", "subPathExpr"]).length > 0);
        if (badMounts.length > 0) push(d, `원문 정리 컨테이너 마운트는 원문 PVC 볼륨 둘만 둔다(키 name·mountPath. 지금 ${JSON.stringify(badMounts)})`);
        // prefix는 envMountPair가 본다. 둘째 envFrom은 같은 키(FRONT_RAW_DIR 등)를 덮거나 다른 값을 env로 들인다.
        const envFroms: any[] = c.envFrom ?? [];
        const envFromOk = (e: any) => extraKeys(e, ["configMapRef", "prefix"]).length === 0 && extraKeys(e?.configMapRef, ["name"]).length === 0 && e?.configMapRef?.name === FRONT_RAW_ENV_CM;
        if (envFroms.length > 1 || !envFroms.every(envFromOk)) push(d, `원문 정리 컨테이너 envFrom은 ConfigMap ${FRONT_RAW_ENV_CM} 하나뿐이다(지금 ${JSON.stringify(envFroms)})`);
        if (JSON.stringify(c.command) !== JSON.stringify(FRONT_RAW_PURGE_COMMAND) || (c.args ?? []).length > 0) {
          push(d, `원문 정리 컨테이너 command는 정확히 ${JSON.stringify(FRONT_RAW_PURGE_COMMAND)}이고 args가 없다(지금 command ${JSON.stringify(c.command)}, args ${JSON.stringify(c.args)})`);
        }
        if (typeof c.image !== "string" || !FRONT_RAW_PURGE_IMAGE.test(c.image)) push(d, `원문 정리 컨테이너 이미지는 ghcr.io/ukyi-app/homelab-bot@sha256:<digest>다(지금 ${c.image}). 고정 명령은 봇 이미지의 정리 진입점이다`);
        const sc = c.securityContext ?? {};
        const pod = spec.securityContext ?? {};
        const want: string[] = [];
        if (sc.readOnlyRootFilesystem !== true) want.push("readOnlyRootFilesystem: true");
        if (sc.allowPrivilegeEscalation !== false) want.push("allowPrivilegeEscalation: false");
        if (sc.privileged === true) want.push("privileged 없음");
        if (!(sc.capabilities?.drop ?? []).includes("ALL") || (sc.capabilities?.add ?? []).length > 0) want.push("capabilities drop [ALL]·add 없음");
        if ((sc.runAsUser ?? pod.runAsUser) !== BOT_UID || (sc.runAsGroup ?? pod.runAsGroup) !== BOT_UID) want.push(`runAsUser·runAsGroup ${BOT_UID}`);
        if ((sc.runAsNonRoot ?? pod.runAsNonRoot) !== true) want.push("runAsNonRoot: true");
        if (want.length > 0) push(d, `원문 정리 컨테이너 securityContext가 ${want.join(", ")}를 지키지 않는다. 봇과 같은 uid로, 읽기 전용 루트·권한 상승 없이 돈다`);
        if (!r.envFrom.includes(c)) {
          push(d, `원문 정리 컨테이너가 ConfigMap ${FRONT_RAW_ENV_CM}를 envFrom으로 받지 않는다. 정리 진입점은 env가 없으면 설정 오류(종료 2)로 끝난다`);
          continue;
        }
        envMountPair(c, "정리");
      } else {
        push(d, `원문 볼륨·env는 공유 차트 앱 Deployment(붙이기 칸)와 정리 CronJob만 붙인다(지금 ${d.obj.kind}${sharedApp ? ", 공유 차트" : ""})`);
      }
    }
    if (users.deploy.length > 1) push(`${ctx} PVC/front-raw`, `원문 볼륨을 붙인 Deployment가 ${users.deploy.length}개다(${users.deploy.map(id).join(", ")}). 봇 하나만`);
    if (users.cron.length > 1) push(`${ctx} PVC/front-raw`, `원문 볼륨을 붙인 CronJob이 ${users.cron.length}개다(${users.cron.map(id).join(", ")}). 정리 작업 하나만`);
  }
  return out;
}

// 붙이기 PVC(attach.claims) 하나마다 Deployment의 PVC 볼륨 claim-<name> 하나와 앱 컨테이너 app의 읽기·쓰기 마운트 하나가 정확히
// 대응하는지. checkVolumes는 파드 volumes만 봐서 마운트가 빠지거나 다른 컨테이너로 가도 모른다. Job 등 다른 워크로드에는 claim이 없어야 한다.
// 공유 차트 통과 표본 렌더 하나(문서 목록)를 받는다(tools/ci/main.ts app chart claims).
export function claimMountErrors(docs: any[], claims: { name: string; claimName: string; mountPath: string }[]): string[] {
  const errs: string[] = [];
  const deps = docs.filter((d) => d?.kind === "Deployment");
  if (deps.length !== 1) return [`Deployment가 ${deps.length}개다(하나여야 한다)`];
  const spec = deps[0].spec?.template?.spec ?? {};
  const apps = (spec.containers ?? []).filter((c: any) => c?.name === "app");
  if (apps.length !== 1) return [`앱 컨테이너 app이 ${apps.length}개다(하나여야 한다)`];
  const vols: any[] = spec.volumes ?? [];
  const mounts: any[] = apps[0].volumeMounts ?? [];
  const others = [...(spec.initContainers ?? []), ...(spec.containers ?? []).filter((c: any) => c !== apps[0])];
  for (const c of claims) {
    const vol = `claim-${c.name}`;
    const v = vols.filter((x) => x?.persistentVolumeClaim?.claimName === c.claimName || x?.name === vol);
    if (v.length !== 1 || v[0].name !== vol || v[0].persistentVolumeClaim?.claimName !== c.claimName || v[0].persistentVolumeClaim?.readOnly === true) {
      errs.push(`claim ${c.name}: Deployment에 볼륨 ${vol}(PVC ${c.claimName}, 읽기·쓰기) 하나가 있어야 한다(지금 ${JSON.stringify(v)})`);
    }
    const m = mounts.filter((x) => x?.name === vol);
    if (m.length !== 1 || m[0].mountPath !== c.mountPath || m[0].readOnly === true || m[0].subPath !== undefined || m[0].subPathExpr !== undefined) {
      errs.push(`claim ${c.name}: 앱 컨테이너에 ${vol}의 읽기·쓰기 마운트 ${c.mountPath} 하나가 있어야 한다(지금 ${JSON.stringify(m)})`);
    }
    for (const o of others) if ((o?.volumeMounts ?? []).some((x: any) => x?.name === vol)) errs.push(`claim ${c.name}: 컨테이너 ${o.name}에도 ${vol}가 붙었다(앱 컨테이너만)`);
  }
  const want = new Set(claims.map((c) => `claim-${c.name}`));
  for (const x of vols) if (String(x?.name).startsWith("claim-") && !want.has(x.name)) errs.push(`요청하지 않은 볼륨 ${x.name}가 있다`);
  for (const d of docs) {
    if (!d || d.kind === "Deployment" || !WORKLOAD_KINDS.has(d.kind)) continue;
    const s = podSpec(d) ?? {};
    const vs = (s.volumes ?? []).filter((x: any) => String(x?.name).startsWith("claim-") || x?.persistentVolumeClaim);
    const ms = [...(s.initContainers ?? []), ...(s.containers ?? [])].flatMap((c: any) => c?.volumeMounts ?? []).filter((x: any) => String(x?.name).startsWith("claim-"));
    if (vs.length > 0 || ms.length > 0) errs.push(`${d.kind}/${d.metadata?.name}에 PVC·claim 볼륨이나 마운트가 있다(앱 컨테이너만): ${[...vs, ...ms].map((x: any) => x.name).join(", ")}`);
  }
  return errs;
}
