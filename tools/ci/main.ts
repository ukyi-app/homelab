// 필수 검사 ci의 본체(설계 C.4.6). CI와 로컬이 같은 명령 `bun run ci` 하나를 쓴다(L42).
// 도구(gitleaks, actionlint, shellcheck, helm, kustomize, kubeconform, terraform)는 PATH에서 찾는다.
// 로컬은 mise install, CI는 .github/workflows/ci.yaml이 .tool-versions의 버전을 sha256과 대조해 깐다.
//
// 모든 단계를 끝까지 돌리고 위반을 모아 한 번에 보인다. 하나라도 있으면 exit 1, 모두 바깥에서 받지 못한 것이면 exit 3(verdict), 인자가 틀리면 exit 2.
// 로컬에서 일부만: bun run ci --only workflows,render
//
// 단계는 여러 프로세스로 나뉘어 함께 돈다(runPlanned). 출력은 그 프로세스가 끝날 때 모아 내므로 섞이지 않고, 단계의 차례는 끝난 차례다.
// 함께 도는 수는 HOMELAB_CI_JOBS로 바꾼다(parallel.ts workers). 1이면 하나씩 돈다.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { checkAlerting } from "./alerting";
import { checkAppPathFixtures, checkAppPaths } from "./app-path";
import { checkAttestationArgs } from "./attestation-args";
import { checkCliMerge, cliJobs, mergeCliTests, quietly } from "./cli-tests";
import { checkClusterIPRenders, checkClusterIPs } from "./cluster-ip";
import { CLAIM_RULES, checkCommentClaims, scanned } from "./comment-claims";
import { checkPgAclOrder, checkSecretPaths, checkValkeyWiring, checkVendoredCharts } from "./data";
import { checkGitFetch } from "./git-fetch";
import { checkHandSecrets } from "./hand-secrets";
import { IMAGE_COPY_RULES, checkImageCopies, repoImageCopyFiles } from "./image-copies";
import { checkImageRevisionFixtures, checkImageRevisions } from "./image-revision";
import { checkOliveMap, checkOliveMapFixtures } from "./olive-map";
import { checkOliveModels, checkOliveModelsCases } from "./olive-models";
import { checkModelHostValues, checkModelRelay, checkModelRelayFixtures } from "./model-relay";
import { type Doc, type Violation, ARGOCD_SOURCE_OVERRIDE, ROOT, endGroup, errorLine, fmt, gitFiles, group, parseAll, readText, run, tempDir, toolVersion, warnLine } from "./lib";
import { type OliveFixturePart, checkOliveFixtures, checkOliveFixtureMerge, checkOliveIsolation, checkOliveTargets, frontDoorLive, mergeOliveFixtures, oliveAllOn, oliveFixtureParts, oliveInput, oliveOff, renderFill, renderFrontDoorText, renderedValueFiles } from "./olive";
import { type Job, type JobResult, badExit, checkRunner, runJobs, workers } from "./parallel";
import { checkAll, checkAppNames, checkAppsetGuard, checkBotSlotLastWave, checkChartImages, checkIngress, checkNoSecrets, checkOliveAuthorPod, checkReadonlyRbac, checkRevisions, checkSandbox, checkTailnetPolicy, checkTailnetTags, checkWorkloads, imageMarkers, readTailnetPolicy, renovateDocker } from "./policy";
import { type RenderOptions, appKeysError, checkHelmReuse, helmTemplate, kubeconform, kustomizeBuild, loadValues, mergeValues, parseRendered, pathAtRevision, renderAll } from "./render";
import { checkExternalSecretsSwitch } from "./switch";
import { checkApplyOrder, checkApplyOrderCases } from "./terraform-order";
import { checkUpstreamCases, useUpstreamFiles } from "./upstream";
import { checkUpstreamOrigin, checkUpstreamOriginCases } from "./upstream-origin";
import { HELM_YAML_FILES, type Reader, type YamlFile, checkValuesYaml, yamlDiffs } from "./values-yaml";
import { FRONT_RAW, FRONT_RAW_CLUSTERS, FRONT_RAW_ENV_CM, FRONT_RAW_SC, checkVolumes, claimMountErrors } from "./volume";
import { RULES, checkActionFile, checkBunPins, checkWorkflow, checkWorkflows } from "./workflow-guard";
import { type Facts, evaluate } from "../deploy-merge/conditions";

// needsDeps: npm 패키지(node_modules)가 있어야 도는 단계. NPM_DEPS 단계가 먼저 한 번 받는다.
// weight: 걸리는 시간의 어림(초, parallel.ts Job). 긴 단계에만 적는다.
// lane: 같은 이름의 단계는 한 프로세스에서 차례로 돈다. 전체 렌더(renderAll)를 함께 쓰는 단계가 저마다 다시 렌더하지 않게 한다.
type Step = { name: string; needsDeps?: boolean; weight?: number; lane?: string } & ({ run: () => Violation[] | Promise<Violation[]> } | { split: Split });
// 한 단계를 여러 프로세스로 나눈다. merge는 jobs의 결과 전부를 받아, 빠진 묶음과 0건을 위반으로 낸다.
type Split = { jobs: () => Job[]; merge: (results: JobResult[]) => Violation[] };
const NPM_DEPS = "npm deps";
// olive fixtures를 나누는 수. 묶음마다 입력 렌더를 다시 만들어, 자리 수보다 많이 늘리면 전체 일이 는다.
const OLIVE_PARTS = 4;

function tool(rule: string, cmd: string[], env?: Record<string, string | undefined>): Violation[] {
  const r = run(cmd, { env });
  const out = (r.stdout + r.stderr).trim();
  if (out) console.log(out);
  return r.code === 0 ? [] : [{ rule, where: cmd[0], message: `exit ${r.code}` }];
}

// 현관 원문 볼륨 렌더 검사(단계 front raw). vm에 실제 현관을 켠 덧씌우기다. 공개 키 둘은 자리 값이다(cluster-check는 있는지만 본다).
const FRONT_DOOR_ON = {
  vm: {
    cluster: {
      olive: {
        frontDoor: true,
        test: { frontDoor: false },
        frontDoorSigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nci-placeholder-front-door\n-----END PUBLIC KEY-----\n",
        supervisorV2SigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nci-placeholder-supervisor-v2\n-----END PUBLIC KEY-----\n",
      },
    },
  },
};

// 같은 검사의 꺼진 짝. 기본 렌더가 어느 쪽이든 꺼진 vm에서 봇에 원문이 붙지 않는지를 늘 본다. 올리브의 값을 모두 켠 vm에서 시작한다. 현관에 기대는 값을 켜는 PR이
// 들어온 뒤의 값 파일에서도 이 렌더가 서는지를 지금 보기 위해서다. 비어 있는 이미지와 예산은 fill이 채운다.
const FRONT_DOOR_OFF: RenderOptions = {
  clusterBase: { vm: { cluster: { olive: oliveAllOn("vm") } } },
  clusterOverlay: { vm: { cluster: { olive: { ...oliveOff("frontDoor"), frontDoorSigningPublicKeyPem: "", supervisorV2SigningPublicKeyPem: "" } } } },
  fill: renderFill(),
};

// 정리 CronJob 렌더 검사. 가짜 digest다. 실제 값은 platform/root/values-vm.yaml frontRaw.purgeImage(사람 PR)다.
const PURGE_IMAGE = `ghcr.io/ukyi-app/homelab-bot@sha256:${"0".repeat(64)}`;
const FRONT_RAW_PURGE_ON = { vm: { cluster: { ...FRONT_DOOR_ON.vm.cluster, frontRaw: { purgeImage: PURGE_IMAGE } } } };

function frontRawRenders(): Violation[] {
  const out: Violation[] = [];
  const v = (where: string, message: string) => out.push({ rule: "front-raw", where, message });
  const base = renderAll();
  const on = renderAll({ clusterOverlay: FRONT_DOOR_ON });
  const off = renderAll(FRONT_DOOR_OFF);
  const purge = renderAll({ clusterOverlay: FRONT_RAW_PURGE_ON });
  for (const [name, r] of [["기본", base], ["vm 현관 켬", on], ["vm 현관 끔", off], ["vm 정리 켬", purge]] as const) {
    if (r.violations.length > 0) v(`${name} 렌더`, `렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`);
  }
  if (out.length > 0) return out;
  const of = (docs: Doc[], c: string) => docs.filter((d) => d.origin.includes(`[${c}]`));
  const rawDocs = (docs: Doc[]) =>
    docs.filter(
      (d) =>
        (d.obj.kind === "StorageClass" && d.obj.metadata?.name === FRONT_RAW_SC) ||
        (["PersistentVolume", "PersistentVolumeClaim"].includes(d.obj.kind) && d.obj.spec?.storageClassName === FRONT_RAW_SC) ||
        (d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_RAW_ENV_CM),
    );
  const bot = (docs: Doc[], c = "vm") => of(docs, c).find((d) => d.obj.kind === "Deployment" && d.obj.metadata?.name === "homelab-bot" && d.origin.startsWith("app:"));
  const rawVols = (d: Doc | undefined) => (d?.obj.spec?.template?.spec?.volumes ?? []).filter((x: any) => FRONT_RAW.some((r) => r.claim === x?.persistentVolumeClaim?.claimName)).map((x: any) => x.name);
  const envFrom = (d: Doc | undefined) => (d?.obj.spec?.template?.spec?.containers ?? []).flatMap((c: any) => (c?.envFrom ?? []).map((e: any) => e?.configMapRef?.name));
  const count = (docs: Doc[], kind: string) => rawDocs(docs).filter((d) => d.obj.kind === kind).length;

  // 봇에 원문이 붙었는지. 켬이면 claim 둘과 env ConfigMap이 정확히, 끔이면 하나도 없어야 한다(붙이기는 homelab.frontRawOn).
  const attachErrors = (docs: Doc[], want: boolean, c = "vm"): string[] => {
    const b = bot(docs, c);
    if (!b) return ["봇 Deployment를 찾지 못했다"];
    const vols = rawVols(b).sort().join(",");
    const env = envFrom(b).includes(FRONT_RAW_ENV_CM);
    if (want) return vols === "claim-front-raw,claim-front-raw-copy" && env ? [] : [`실제 현관이 켜졌는데 봇 Deployment의 원문 볼륨(${vols || "없음"})·env(${JSON.stringify(envFrom(b))})가 claim 둘과 ${FRONT_RAW_ENV_CM}가 아니다`];
    return vols === "" && !env ? [] : [`실제 현관이 꺼졌는데 봇에 원문 볼륨(${vols || "없음"})·env가 붙었다(붙이기는 homelab.frontRawOn)`];
  };

  // 값 파일을 따르는 렌더에서 클러스터 c의 봇. 원문이 붙어야 하는지는 그 렌더가 켠 현관(frontDoorLive)으로 정한다. 값 파일을 읽어 정하면
  // Helm만 참으로 읽는 표기(따옴표 없는 on)에서 원문 없이 켜진 현관이 통과하고, 봇은 보관소가 없어 입력을 받지 못한다.
  // 값과 렌더가 다르면 그것도 위반이다. text는 값 파일 위에 글자 그대로 얹은 YAML(RenderOptions clusterText)이다.
  const frontDoorErrors = (docs: Doc[], c: string, text = ""): string[] => {
    const file = `platform/root/values-${c}.yaml`;
    const value = (loadValues(`${readText(file)}\n---\n${text}`) as any)?.cluster?.olive?.frontDoor ?? false;
    const live = frontDoorLive(docs, c);
    const differs = value === live ? [] : [`실제 현관이 렌더에서는 ${live ? "켜졌는데" : "꺼졌는데"} CI가 읽은 ${file} cluster.olive.frontDoor는 ${JSON.stringify(value)}다`];
    return [...differs, ...attachErrors(docs, live, c)];
  };
  const RAW_SET = "SC 1, PV 2, PVC 2, ConfigMap 1";
  const rawCounts = (docs: Doc[], c: string) => {
    const mine = of(docs, c);
    return `SC ${count(mine, "StorageClass")}, PV ${count(mine, "PersistentVolume")}, PVC ${count(mine, "PersistentVolumeClaim")}, ConfigMap ${count(mine, "ConfigMap")}`;
  };
  for (const [name, r] of [["기본", base], ["vm 현관 끔", off]] as const) {
    const got = rawCounts(r.docs, "vm");
    if (got !== RAW_SET) v(`${name} 렌더[vm]`, `원문 리소스가 ${got}다(기대 ${RAW_SET}, platform/root/values-vm.yaml frontRaw)`);
  }
  for (const e of frontDoorErrors(base.docs, "vm")) v("기본 렌더[vm]", e);
  for (const e of attachErrors(off.docs, false)) v("vm 현관 끔 렌더[vm]", e);
  // 운영: 표(FRONT_RAW_CLUSTERS)에 없으면 원문 리소스 0, 있으면 vm과 같은 한 벌이다. 값 파일만 채우거나 표만 바꾸면 어느 쪽이든 걸린다.
  // 봇에 붙는지는 vm처럼 렌더가 켠 현관만 따른다. 표로도 거르면 원문 볼륨 없이 현관만 켠 운영이 통과한다.
  const prodRaw = FRONT_RAW_CLUSTERS.includes("prod");
  for (const [name, r] of [["기본", base], ["vm 현관 켬", on], ["vm 현관 끔", off]] as const) {
    const n = rawDocs(of(r.docs, "prod")).length;
    if (!prodRaw && n !== 0) v(`${name} 렌더[prod]`, `운영 렌더에 원문 리소스가 ${n}개다(0이어야 한다, D-234)`);
    const got = rawCounts(r.docs, "prod");
    if (prodRaw && got !== RAW_SET) v(`${name} 렌더[prod]`, `원문 리소스가 ${got}다(기대 ${RAW_SET}, platform/root/values-prod.yaml frontRaw)`);
    for (const e of frontDoorErrors(r.docs, "prod")) v(`${name} 렌더[prod]`, e);
  }
  const full = (docs: Doc[]) => JSON.stringify(of(docs, "prod").map((d) => [d.origin, d.ns ?? null, d.obj]));
  if (full(base.docs) !== full(on.docs)) v("vm 현관 켬 렌더[prod]", "vm 값이 운영 렌더에 번졌다(기본 렌더와 다르다)");
  if (full(base.docs) !== full(off.docs)) v("vm 현관 끔 렌더[prod]", "vm 값이 운영 렌더에 번졌다(기본 렌더와 다르다)");
  if (full(base.docs) !== full(purge.docs)) v("vm 정리 켬 렌더[prod]", "vm 정리 이미지 값이 운영 렌더에 번졌다(기본 렌더와 다르다)");
  // 정리 CronJob: purgeImage가 있는 클러스터에만. 기본 렌더의 vm은 값이 있을 때(1)와 비웠을 때(0, 정리 끄기·봇 되돌리기 첫 단계) 모두 받는다.
  const purgeJobs = (docs: Doc[], c: string) => of(docs, c).filter((d) => d.obj.kind === "CronJob" && d.obj.metadata?.name === "front-raw-purge");
  for (const [name, r] of [["기본", base], ["vm 현관 켬", on], ["vm 정리 켬", purge]] as const) {
    if (purgeJobs(r.docs, "prod").length !== 0) v(`${name} 렌더[prod]`, "운영 렌더에 원문 정리 CronJob이 있다(0이어야 한다, D-234)");
  }
  if (purgeJobs(base.docs, "vm").length > 1) v("기본 렌더[vm]", "원문 정리 CronJob이 둘 이상이다");
  if (purgeJobs(purge.docs, "vm").length !== 1) v("vm 정리 켬 렌더[vm]", `원문 정리 CronJob이 ${purgeJobs(purge.docs, "vm").length}개다(1이어야 한다, cluster.frontRaw.purgeImage)`);
  const purgeViol = checkVolumes(purge.docs);
  for (const x of purgeViol) v(`vm 정리 켬 렌더 ${x.where}`, `${x.rule}: ${x.message}`);

  // 켠 렌더: 위반 0, 봇에 claim 둘과 env.
  const onViol = checkVolumes(on.docs);
  for (const x of onViol) v(`vm 현관 켬 렌더 ${x.where}`, `${x.rule}: ${x.message}`);
  for (const e of attachErrors(on.docs, true)) v("vm 현관 켬 렌더[vm]", e);
  const vols = rawVols(bot(on.docs)).sort().join(",");

  // 붙음 판정의 변이: 켠 렌더에서 원문을 떼거나 끈 렌더에 붙이면 attachErrors가 걸려야 한다.
  const isRawVol = (x: any) => FRONT_RAW.some((r) => r.claim === x?.persistentVolumeClaim?.claimName);
  const attachMutants: [string, Doc[], boolean, (s: any) => void][] = [
    ["켠 렌더 봇에서 원문 볼륨·env 떼기", on.docs, true, (s) => {
      const names = s.volumes.filter(isRawVol).map((x: any) => x.name);
      s.volumes = s.volumes.filter((x: any) => !isRawVol(x));
      for (const c of s.containers) {
        c.volumeMounts = (c.volumeMounts ?? []).filter((m: any) => !names.includes(m?.name));
        c.envFrom = (c.envFrom ?? []).filter((e: any) => e?.configMapRef?.name !== FRONT_RAW_ENV_CM);
      }
    }],
    ["끈 렌더 봇에 원문 볼륨·env 붙이기", off.docs, false, (s) => {
      const src = bot(on.docs)!.obj.spec.template.spec;
      s.volumes = [...(s.volumes ?? []), ...structuredClone(src.volumes.filter(isRawVol))];
      s.containers[0].envFrom = [...(s.containers[0].envFrom ?? []), { configMapRef: { name: FRONT_RAW_ENV_CM } }];
    }],
  ];
  for (const [name, src, want, mutate] of attachMutants) {
    const docs = structuredClone(src);
    mutate(bot(docs)!.obj.spec.template.spec);
    if (attachErrors(docs, want).length === 0) v(`변이 ${name}`, "봇 원문 붙음 판정이 걸리지 않았다");
  }

  // 원문 볼륨 없이 실제 현관만 켠 운영. Helm이 똑같이 참으로 읽는 두 표기에서 모두 원문 누락이 걸려야 한다. on은 CI가 읽은 값과 렌더도 다르다.
  const noRaw = "실제 현관이 켜졌는데 봇 Deployment의 원문 볼륨(없음)";
  for (const [live, want] of [["true", [noRaw]], ["on", ["실제 현관이 렌더에서는 켜졌는데", noRaw]]] as const) {
    const r = renderFrontDoorText("prod", live, { frontRaw: null });
    if (r.violations.length > 0) {
      v(`운영 현관만 ${live} 렌더`, `렌더가 실패했다: ${r.violations.map(fmt).join("; ")}`);
      continue;
    }
    const got = frontDoorErrors(r.docs, "prod", r.text);
    if (got.length !== want.length || !want.every((w, i) => got[i].startsWith(w))) v(`운영 현관만 ${live} 렌더`, `기대한 위반(${want.join(" / ")})이 아니다: ${got.join(" / ") || "없음"}`);
  }

  // 표 밖 클러스터의 이름과 기대 문구(원문 PVC, 정리 CronJob). ci-unlisted는 표에 들어갈 일이 없는 가짜 이름이라 늘 본다. 운영은 표에 없을 때만
  // 실제 이름으로도 본다. 가짜 이름만 쓰면 검사가 운영을 예외로 허용해도 드러나지 않고, 표에 든 운영에서는 다른 위반이 난다.
  const offTable: [string, string, string][] = [
    ["ci-unlisted", "ci-unlisted에는 현관 원문 리소스를 두지 않는다", "ci-unlisted에서 현관 원문 볼륨·env를 가리킨다"],
    ...(prodRaw ? [] : [["prod", "prod에는 현관 원문 리소스를 두지 않는다", "prod에서 현관 원문 볼륨·env를 가리킨다"] as [string, string, string]]),
  ];

  // 변이: 각 변이가 front-raw 위반으로 걸려야 한다. 검사가 조용히 빠지면 여기서 드러난다.
  const mutants: [string, (docs: Doc[]) => void, string][] = [
    ["env 두 값 바꾸기", (docs) => {
      const cm = of(docs, "vm").find((d) => d.obj.kind === "ConfigMap" && d.obj.metadata?.name === FRONT_RAW_ENV_CM)!;
      const { FRONT_RAW_DIR: a, FRONT_RAW_COPY_DIR: b } = cm.obj.data;
      cm.obj.data = { FRONT_RAW_DIR: b, FRONT_RAW_COPY_DIR: a };
    }, "마운트 경로"],
    ["봇에서 사본 claim 빼기", (docs) => {
      const s = bot(docs)!.obj.spec.template.spec;
      s.volumes = s.volumes.filter((x: any) => x?.name !== "claim-front-raw-copy");
      for (const c of s.containers) c.volumeMounts = (c.volumeMounts ?? []).filter((m: any) => m?.name !== "claim-front-raw-copy");
    }, "front-raw-copy가 없다"],
    ...offTable.map(([c, want]): [string, (docs: Doc[]) => void, string] => [`표 밖 클러스터(${c}) 렌더에 원문 PVC`, (docs) => {
      const pvc = of(docs, "vm").find((d) => d.obj.kind === "PersistentVolumeClaim" && d.obj.metadata?.name === "front-raw")!;
      docs.push({ ...structuredClone(pvc), origin: pvc.origin.replace("[vm]", `[${c}]`) });
    }, want]),
    ["사본 PV가 주 폴더를 가리킴", (docs) => {
      const pv = of(docs, "vm").find((d) => d.obj.kind === "PersistentVolume" && d.obj.metadata?.name === "homelab-bot-front-raw-copy")!;
      pv.obj.spec.local.path = FRONT_RAW[0].hostPath;
    }, "같은 원문 폴더"],
  ];
  // 정리 CronJob 변이는 실제 렌더한 CronJob에 건다(정책 fixture와 달리 템플릿이 내는 모양 그대로).
  const purgeSpec = (docs: Doc[]) => purgeJobs(docs, "vm")[0].obj.spec.jobTemplate.spec.template.spec;
  const purgeMutants: [string, (docs: Doc[]) => void, string][] = [
    ...offTable.map(([c, , want]): [string, (docs: Doc[]) => void, string] => [`표 밖 클러스터(${c}) 렌더에 정리 CronJob`, (docs) => {
      const job = purgeJobs(docs, "vm")[0];
      docs.push({ ...structuredClone(job), origin: job.origin.replace("[vm]", `[${c}]`) });
    }, want]),
    ["정리 파드에 fsGroup", (docs) => { purgeSpec(docs).securityContext.fsGroup = 65532; }, "fsGroup"],
    ["정리 command 바꾸기", (docs) => { purgeSpec(docs).containers[0].command = ["sh", "-c", "true"]; }, "command는 정확히"],
    ["정리 컨테이너에 postStart 훅", (docs) => { purgeSpec(docs).containers[0].lifecycle = { postStart: { exec: { command: ["sh", "-c", "true"] } } }; }, "허용 목록 밖 키(lifecycle)"],
    ["정리 마운트 경로 맞바꾸기", (docs) => {
      const [a, b] = purgeSpec(docs).containers[0].volumeMounts;
      [a.mountPath, b.mountPath] = [b.mountPath, a.mountPath];
    }, "마운트 경로"],
  ];
  for (const [list, src, prev] of [[mutants, on, onViol], [purgeMutants, purge, purgeViol]] as const) {
    for (const [name, mutate, want] of list) {
      const docs = structuredClone(src.docs);
      mutate(docs);
      const got = checkVolumes(docs).filter((x) => !prev.some((y) => y.where === x.where && y.message === x.message));
      if (!got.some((x) => x.rule === "front-raw" && x.message.includes(want))) v(`변이 ${name}`, `front-raw 위반(${want})이 나지 않았다: ${got.map(fmt).join("; ") || "위반 없음"}`);
    }
  }
  console.log(`기본 렌더[vm] 현관 ${frontDoorLive(base.docs, "vm") ? "켬" : "끔"}·정리 CronJob ${purgeJobs(base.docs, "vm").length}, 켠 렌더 봇 볼륨 ${vols || "없음"}, 정리 켠 렌더 CronJob ${purgeJobs(purge.docs, "vm").length}, 변이 ${mutants.length + purgeMutants.length + attachMutants.length}개`);
  return out;
}

// fixture 머리 주석: "# <키>: <값>"
function header(text: string, key: string): string | undefined {
  return text.match(new RegExp(`^# ${key}: (.+)$`, "m"))?.[1].trim();
}

// helm template 실패 출력을 오류 단위로 나눈다. schema 위반은 최상위 "- at ..." 항목마다(들여쓴 하위 줄 포함),
// 템플릿 fail은 "Error:" 줄 하나다. schema 위반은 한 번에 모두 나오므로 섞인 위반도 보인다.
function helmErrors(stderr: string): string[] {
  const lines = stderr.split("\n");
  if (!stderr.includes("don't meet the specifications of the schema")) return lines.filter((l) => l.startsWith("Error:"));
  const errs: string[] = [];
  for (const l of lines) {
    if (l.startsWith("- at ")) errs.push(l);
    else if (l.startsWith("  ") && errs.length > 0) errs[errs.length - 1] += ` ${l.trim()}`;
  }
  return errs;
}

// 음성 fixture의 helm 실패가 기대한 오류만인지. 다른 오류가 섞이면 대상 검사가 사라져도 fixture가 실패로 남는다.
function unexpectedFailure(f: string, r: { code: number; stderr: string }, match: string): Violation[] {
  if (r.code === 0) return [{ rule: "fixture", where: f, message: "렌더가 성공했다. 막아야 할 values다" }];
  const errs = helmErrors(r.stderr);
  const out: Violation[] = [];
  if (!errs.some((e) => e.includes(match))) out.push({ rule: "fixture", where: f, message: `기대한 오류(${match})가 없다: ${errs.join(" / ")}` });
  const other = errs.filter((e) => !e.includes(match));
  if (other.length > 0) out.push({ rule: "fixture", where: f, message: `기대하지 않은 오류: ${other.join(" / ")}` });
  return out;
}

// YAML로 읽히는 파일은 구조로(흐름 매핑 {kind: Secret} 포함), Helm 템플릿처럼 읽히지 않는 파일은 원문으로 본다.
const SECRET_KIND = /^\s*(-\s+)?["']?kind["']?\s*:\s*["']?Secret["']?\s*(#.*)?$/m;
// 흐름 매핑 안의 kind: Secret({apiVersion: v1, kind: Secret, ...}). 파싱되지 않는 템플릿에서 쓴다.
const SECRET_KIND_FLOW = /[{,]\s*["']?kind["']?\s*:\s*["']?Secret["']?\s*[,}]/;
function hasSecret(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasSecret);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.kind === "Secret" && typeof o.apiVersion === "string" && o.apiVersion === "v1") return true;
    return Object.values(o).some(hasSecret);
  }
  return false;
}

// 작업 트리 검사와 룰 시험이 같은 인자를 쓴다. 그래서 룰 시험의 gitleaks:allow 경우가 CI 호출의 플래그도 보증한다.
// --ignore-gitleaks-allow: 같은 줄의 gitleaks:allow 주석으로 룰을 비켜 가지 못하게 한다(.gitleaks.toml 머리 주석).
const GITLEAKS_DIR = ["gitleaks", "dir", "--config", join(ROOT, ".gitleaks.toml"), "--no-banner", "--ignore-gitleaks-allow"];

// .gitleaksignore의 fingerprint는 어느 룰의 finding이든 버린다. --gitleaks-ignore-path를 빈 곳으로 돌려도 gitleaks가
// 스캔 루트의 파일을 따로 읽어(v8.30.1 실측) 막지 못하므로, 루트에 있거나 어디든 추적되면 거부한다.
function gitleaksIgnoreFiles(dir: string, tracked: string[]): string[] {
  const found = tracked.filter((f) => basename(f) === ".gitleaksignore");
  if (existsSync(join(dir, ".gitleaksignore")) && !found.includes(".gitleaksignore")) found.push(".gitleaksignore");
  return found;
}

const steps: Step[] = [
  {
    name: "gitleaks",
    // 작업 트리만 본다. 히스토리 전체를 보면 옛 커밋의 오탐이나 이미 폐기한 옛 값 하나가 모든 PR을 막는다.
    // push된 커밋은 저장소의 secret scanning·push protection이 먼저 본다.
    run: () => [
      ...gitleaksIgnoreFiles(ROOT, gitFiles()).map((f) => ({ rule: "gitleaks", where: f, message: ".gitleaksignore를 두지 않는다(gitleaks finding을 버린다)" })),
      ...tool("gitleaks", [...GITLEAKS_DIR, "--redact", "--exit-code", "1", "."]),
    ],
  },
  {
    name: "gitleaks rules",
    // .gitleaks.toml의 D-23 룰(tailnet 이름, IPv4, IPv6)이 실제 꼴은 잡고 자리표시·면제 값은 놓아주는지. 실제 꼴의 값은 여기서 조립해
    // 임시 폴더에만 쓴다. 저장소에 그대로 적으면 위 gitleaks 단계가 이 파일을 잡는다.
    run: () => {
      const out: Violation[] = [];
      const ts = ["ts", "net"].join(".");
      const ip = (...o: number[]) => o.join(".");
      const host = "tail" + "1a2b3c";
      const v6 = ["fd7a", "115c", "a1e0"].join(":");
      const allow = "gitleaks" + ":allow";
      // [경로, 내용, 기대 룰(없으면 걸리지 않아야 함)]
      const cases: [string, string, string | undefined][] = [
        ["host.md", `${host}.${ts}`, "tailnet-hostname"],
        ["fqdn.md", `homelab.${host}.${ts}`, "tailnet-hostname"],
        ["upper.md", `${host.toUpperCase()}.${ts.toUpperCase()}`, "tailnet-hostname"],
        ["hyphen.md", `cobra-ghost.${ts}`, "tailnet-hostname"],
        ["underscore.md", `_${host}.${ts}_`, "tailnet-hostname"],
        ["allow-comment.md", `${host}.${ts} # ${allow}`, "tailnet-hostname"],
        ["example-elsewhere.md", `example.${ts}`, "tailnet-hostname"],
        ["tools/go-redirect.test.sh", `${host}.${ts}`, "tailnet-hostname"],
        ["placeholder.md", `<tailnet>.${ts} <서비스>.<tailnet>.${ts} *.${ts} .${ts}`, undefined],
        ["tools/go-redirect.test.sh", `example.${ts} example-tailnet.${ts} Example.${ts}`, undefined],
        // 면제 값 바로 뒤의 실제 값(뒤 경계를 소비하면 빠진다), 반대 순서, 밑줄.
        ["tools/go-redirect.test.sh", `example.${ts} ${host}.${ts}`, "tailnet-hostname"],
        ["tools/go-redirect.test.sh", `${host}.${ts} example.${ts}`, "tailnet-hostname"],
        ["tools/go-redirect.test.sh", `_example.${ts}_ _${host}.${ts}_`, "tailnet-hostname"],
        ["two-names.md", `a.${ts} b.${ts}`, "tailnet-hostname"],
        ["other-domain.md", `foo.${ts}work cdn.${ts}-mirror.example foo.${ts}.example _bar.${ts}.example.org_`, undefined],
        ["trailing-dot.md", `${host}.${ts}.`, "tailnet-hostname"],
        ["after-other-domain.md", `foo.${ts}.example ${host}.${ts}`, "tailnet-hostname"],
        ["ip.md", ip(100, 101, 2, 3), "tailscale-ip"],
        ["ip-low.md", ip(100, 64, 0, 1), "tailscale-ip"],
        ["ip-high.md", ip(100, 127, 255, 254), "tailscale-ip"],
        ["ip-other-cidr.md", `${ip(100, 64, 0, 0)}/12`, "tailscale-ip"],
        ["ip-underscore.md", `_${ip(100, 101, 2, 3)}_`, "tailscale-ip"],
        ["ip-allow-comment.md", `${ip(100, 101, 2, 3)} // ${allow}`, "tailscale-ip"],
        ["ip-outside.md", `${ip(100, 63, 255, 255)} ${ip(100, 128, 0, 1)} ${ip(1100, 64, 1, 1)}`, undefined],
        ["ip-not-ip.md", `${ip(100, 64, 999, 999)} ${ip(100, 64, 1, 2, 3)} ${ip(100, 64, 1, 256)} ${ip(100, 64, 1, 1000)} ${ip(100, 64, 0, 0)}/33 ${ip(5, 100, 64, 1, 1)}`, undefined],
        ["ip-cidr32.md", `${ip(100, 101, 2, 3)}/32`, "tailscale-ip"],
        ["ip-sentence-end.md", `주소는 ${ip(100, 101, 2, 3)}.`, "tailscale-ip"],
        ["ip-after-range.md", `${ip(100, 64, 0, 0)}/10 ${ip(100, 101, 2, 3)}`, "tailscale-ip"],
        ["ip-before-range.md", `${ip(100, 101, 2, 3)} ${ip(100, 64, 0, 0)}/10`, "tailscale-ip"],
        ["ip-after-quad100.md", `${ip(100, 100, 100, 100)},${ip(100, 101, 2, 3)}`, "tailscale-ip"],
        ["ip-after-not-ip.md", `${ip(100, 64, 999, 1)} ${ip(100, 101, 2, 3)}`, "tailscale-ip"],
        ["ip-underscore-pair.md", `_${ip(100, 64, 0, 0)}/10_ _${ip(100, 101, 2, 3)}_`, "tailscale-ip"],
        ["ip-range.md", `${ip(100, 64, 0, 0)}/10 ${ip(100, 100, 100, 100)}`, undefined],
        ["v6.md", `${v6}:ab12:4843:cd96:6258:b240`, "tailscale-ipv6"],
        ["v6-full-zero.md", `${v6}:0:0:0:0:1`, "tailscale-ipv6"],
        ["v6-short.md", `${v6}::1234:5678`, "tailscale-ipv6"],
        ["v6-upper.md", `${v6.toUpperCase()}::AB12`, "tailscale-ipv6"],
        ["v6-allow-comment.md", `${v6}::1 # ${allow}`, "tailscale-ipv6"],
        ["v6-range.md", `${v6}::/48 '${v6}:'`, undefined],
        ["v6-magicdns.md", `${v6}::53 ${v6.toUpperCase()}::53`, undefined],
        ["v6-after-magicdns.md", `${v6}::53 ${v6}::1234`, "tailscale-ipv6"],
        ["v6-magicdns-longer.md", `${v6}::5353`, "tailscale-ipv6"],
        ["v6-not-ip.md", `x${v6}::1 ${v6}::12345 ${v6}:::1 ${v6}::1::2 ${v6}:1:2:3:4:5:6 ${v6}:1:2:3:4:5:6:7 ${v6}::1: ${v6}::1g ${v6}:1:2:3:4:5:: ${v6}::1:2:3:4:5`, undefined],
        ["v6-trailing-double-colon.md", `${v6}:1:2:3:4::`, "tailscale-ipv6"],
        ["v6-underscore.md", `_${v6}::1_`, "tailscale-ipv6"],
        ["v6-cidr128.md", `${v6}::1/128`, "tailscale-ipv6"],
        ["v6-after-not-ip.md", `${v6}::12345 ${v6}::1`, "tailscale-ipv6"],
      ];
      // 경우마다 따로 스캔한다. 면제의 paths는 스캔 루트 기준이라 저장소와 같은 상대 경로에 둬야 한다.
      const reports = tempDir("gitleaks-report");
      cases.forEach(([path, text, want], i) => {
        const dir = tempDir("gitleaks-rules");
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), `${text}\n`);
        const report = join(reports, `${i}.json`);
        const r = run([...GITLEAKS_DIR, "--exit-code", "0", "--report-format", "json", "--report-path", report, "."], { cwd: dir });
        if (r.code !== 0) {
          out.push({ rule: "gitleaks-rules", where: `${i}:${path}`, message: `gitleaks exit ${r.code}: ${(r.stdout + r.stderr).trim()}` });
          return;
        }
        const rules = [...new Set((JSON.parse(readFileSync(report, "utf8")) as { RuleID: string }[]).map((x) => x.RuleID))];
        const ok = want ? rules.length === 1 && rules[0] === want : rules.length === 0;
        if (!ok) out.push({ rule: "gitleaks-rules", where: `${i}:${path}`, message: `기대 ${want ?? "없음"}, 결과 ${rules.join(",") || "없음"}` });
      });
      // .gitleaksignore 우회: 실제로 finding을 버리는지(거부가 필요한 이유)와 ci·pre-commit 훅이 그 파일을 거부하는지.
      const ign = tempDir("gitleaks-ignore");
      writeFileSync(join(ign, "f.md"), `${host}.${ts}\n`);
      const fpReport = join(reports, "ignore.json");
      run([...GITLEAKS_DIR, "--exit-code", "0", "--report-format", "json", "--report-path", fpReport, "."], { cwd: ign });
      const fp = (JSON.parse(readFileSync(fpReport, "utf8")) as { Fingerprint: string }[])[0]?.Fingerprint;
      if (!fp) out.push({ rule: "gitleaks-rules", where: "gitleaksignore", message: "우회 시험 값이 처음부터 걸리지 않았다" });
      writeFileSync(join(ign, ".gitleaksignore"), `${fp}\n`);
      if (run([...GITLEAKS_DIR, "--exit-code", "1", "."], { cwd: ign }).code !== 0) {
        console.log("참고: .gitleaksignore가 finding을 버리지 않았다(gitleaks 동작 변화). 거부는 그대로 둔다");
      }
      if (gitleaksIgnoreFiles(ign, []).length !== 1) out.push({ rule: "gitleaks-rules", where: "gitleaksignore", message: "ci가 루트 .gitleaksignore를 거부하지 않는다" });
      if (gitleaksIgnoreFiles(ROOT, ["a/b/.gitleaksignore"]).length === 0) out.push({ rule: "gitleaks-rules", where: "gitleaksignore", message: "ci가 추적된 하위 .gitleaksignore를 거부하지 않는다" });
      // pre-commit 훅: 설정의 entry를 그대로 .gitleaksignore가 있는 폴더에서 돌린다. gitleaks까지 가기 전에 멈춰야 한다.
      // 인라인 면제도 받지 않아야 한다(이 시험의 gitleaks 호출은 dir뿐이라 훅 인자는 원문으로 본다).
      const hook = parseAll(readText(".pre-commit-config.yaml"))[0].repos.flatMap((r: { hooks: { id: string; entry?: string }[] }) => r.hooks).find((h: { id: string }) => h.id === "gitleaks");
      const entry: string = hook?.entry ?? "";
      if (!entry.includes("--ignore-gitleaks-allow")) out.push({ rule: "gitleaks-rules", where: ".pre-commit-config.yaml", message: "gitleaks 훅에 --ignore-gitleaks-allow가 없다" });
      const h = run(["bash", "-c", entry], { cwd: ign });
      if (h.code === 0 || !h.stderr.includes(".gitleaksignore")) out.push({ rule: "gitleaks-rules", where: ".pre-commit-config.yaml", message: `gitleaks 훅이 .gitleaksignore를 거부하지 않는다(exit ${h.code})` });
      console.log(`gitleaks D-23 룰 ${cases.length}경우`);
      return out;
    },
  },
  {
    name: "tracked files",
    run: () => {
      const out: Violation[] = [];
      // kind: Secret 매니페스트 0건(설계 C.6.2). Helm 템플릿도 원문으로 본다. 음성 fixture만 뺀다(docs/도 본다).
      // JSON도 본다. plain 디렉터리 source는 .json 매니페스트도 배포한다.
      for (const f of gitFiles("*.yaml", "*.yml", "*.tpl", "*.json")) {
        if (f.startsWith("tools/ci/fixtures/")) continue;
        const text = readText(f);
        let found = SECRET_KIND.test(text) || SECRET_KIND_FLOW.test(text);
        if (!found) {
          try {
            found = hasSecret(parseAll(text));
          } catch {
            // 템플릿 등 YAML이 아닌 파일은 원문 검사만.
          }
        }
        if (found) out.push({ rule: "no-secret", where: f, message: "kind: Secret 매니페스트를 두지 않는다" });
      }
      // apps/<앱>/image.yaml은 app-build의 deploy-pr이 줄 단위로 읽는다(셸, 의존성 없음). 같은 형식을 여기서 강제한다:
      // 네 키가 한 줄씩 한 번, 그 밖에는 주석·빈 줄뿐. 사람이 롤백으로 고칠 때도 이 형식을 지킨다.
      for (const f of gitFiles("apps/*/image.yaml")) {
        const app = basename(dirname(f));
        const lines = readText(f).split("\n").filter((l) => !/^\s*(#.*)?$/.test(l));
        const want = [
          new RegExp(`^repository: ghcr\\.io/ukyi-app/${app}$`),
          /^digest: sha256:[0-9a-f]{64}$/,
          /^revision: [0-9a-f]{40}$/,
          /^hold: (true|false)$/,
        ];
        const ok = lines.length === want.length && want.every((re) => lines.filter((l) => re.test(l)).length === 1);
        if (!ok) out.push({ rule: "image-yaml", where: f, message: `repository: ghcr.io/ukyi-app/${app}, digest: sha256:<64자>, revision: <40자>, hold: true|false 네 줄만 둔다` });
      }
      // override 파일은 일반 .tf 위에 병합돼 리소스를 덮고, tfvars에는 자격이 들어가기 쉽다(설계 C.3.9).
      for (const f of gitFiles()) {
        const b = basename(f);
        if (/override\.tf/.test(b) || /\.tfvars/.test(b)) out.push({ rule: "terraform-files", where: f, message: "*override.tf*·*.tfvars* 파일을 커밋하지 않는다" });
        if (ARGOCD_SOURCE_OVERRIDE.test(b)) out.push({ rule: "argocd-source", where: f, message: ".argocd-source*.yaml을 두지 않는다(Argo CD가 source 매개변수를 덮어 ci 렌더와 실제 배포가 달라진다)" });
      }
      return out;
    },
  },
  { name: "actionlint", run: () => tool("actionlint", ["actionlint"]) },
  {
    name: "shellcheck",
    weight: 50,
    // 추적한 셸 스크립트 전부. -x로 source하는 파일까지 따라간다(host/lib.sh 등).
    run: () => {
      const files = gitFiles("*.sh");
      if (files.length === 0) return [{ rule: "shellcheck", where: ".", message: "셸 스크립트가 0개다(L40)" }];
      return tool("shellcheck", ["shellcheck", "-x", "-P", "SCRIPTDIR", ...files]);
    },
  },
  {
    name: "tf-github wrapper",
    // tools/tf-github.sh의 거부 규칙을 가짜 gh·infisical·terraform으로 시험한다(자격 없음).
    run: () => tool("tf-github", ["bash", "tools/tf-github.test.sh"]),
  },
  {
    name: "host k3s config",
    // install.sh --k3s가 node-name·node-ip는 설치 때 값으로 고정하고(다르면 멈춤), tls-san 차이는 출력만 하고 통과하는지.
    // 재시작 경로 고르기, 다시 뜬 k3s의 DNS·Service 확인(버전만 바뀐 재시작 포함)과 SAN 대기, verify.sh SAN 판정도 본다.
    // --host-config의 sysctl(inotify 한도) 즉시 적용과 verify.sh inotify 판정도 여기서 본다.
    run: () => tool("host-k3s", ["bash", "tools/host-k3s.test.sh"]),
  },
  {
    name: NPM_DEPS,
    // npm 패키지(실행 의존성 @clack/prompts, 개발 의존성 typescript·@types/bun)를 bun.lock의 무결성 해시로만 받는다.
    // needsDeps 단계보다 먼저 한 번 돈다. --only로 그 단계만 골라도 main()이 이 단계를 붙인다. node_modules가 없는 새 체크아웃(CI)에서
    // CLI 코드를 import하는 시험이 "Cannot find module"로 깨지기 때문이다. 루트 bunfig.toml의 preload(cli/test/setup.ts)가
    // CLI core를 불러오므로 cli/ 밖의 bun test(deploy-merge)도 해당한다.
    // --frozen-lockfile: package.json과 lockfile이 어긋나면 실패하고 새로 해석하지 않는다.
    // --ignore-scripts: 패키지 설치 스크립트를 돌리지 않는다(공급망). TS 7은 플랫폼 바이너리를 optional 의존으로 받아 스크립트가 필요 없다.
    run: () => tool("npm-deps", ["bun", "install", "--frozen-lockfile", "--ignore-scripts"]).map((v) => ({ ...v, message: `bun install --frozen-lockfile --ignore-scripts ${v.message}(bun.lock을 package.json과 같은 커밋에서 갱신한다)` })),
  },
  {
    name: "cli",
    // homelab CLI 시험(설계 C.4.6 CLI 행): PATH 스텁으로 plan의 쓰기 부명령 0건, 출력의 시크릿 0, 엔진의 재실행·실패 주입.
    // 0건 통과는 실패다(B.8 E7: 0건을 처리하고 성공하는 검사는 검사가 아니다).
    // 감싸개(cli/test/run.ts)가 전용 TMPDIR로 돌리고 끝나면 지운다. 시험이 남긴 임시 폴더가 /tmp에 쌓이지 않는다.
    // 시험 대부분이 CLI와 스텁을 자식 프로세스로 띄워 CPU를 쓴다. 파일마다 나눠 함께 돌린다(cli-tests.ts).
    needsDeps: true,
    split: { jobs: () => cliJobs(), merge: (r) => mergeCliTests(r) },
  },
  {
    name: "cli typecheck",
    // strict TypeScript(사용자 결정, 설계 C.4.6). bun test는 타입을 보지 않아 타입 계약(불투명 Secret의 메서드 없음,
    // 읽기 문맥에 쓰기 함수 없음)은 이 단계만 지킨다. typescript·@types/bun은 npm deps 단계가 받는다.
    // tsc는 bun으로 띄운다(bin/tsc의 셔뱅은 node다. node는 .tool-versions에 없다).
    needsDeps: true,
    run: () => {
      const cfg = JSON.parse(readText("cli/tsconfig.json"));
      if (cfg.compilerOptions?.strict !== true || cfg.compilerOptions?.noEmit !== true) {
        return [{ rule: "cli-typecheck", where: "cli/tsconfig.json", message: "compilerOptions.strict·noEmit은 true로 둔다" }];
      }
      return tool("cli-typecheck", ["bun", "node_modules/typescript/bin/tsc", "-p", "cli/tsconfig.json"]);
    },
  },
  {
    name: "ci runner",
    // 단계와 묶음을 함께 돌리는 실행기(parallel.ts)와 나눈 결과를 합치는 자리. 묶음 하나가 돌지 않았거나 떨어졌는데 통과로 보이면 드러난다.
    run: async () => [...(await checkRunner()), ...checkCliMerge(), ...checkOliveFixtureMerge(quietly), ...checkReports(), ...checkSelect()],
  },
  {
    name: "temp cleanup",
    // tempDir 폴더가 어떻게 끝나든 지워지는지(lib.ts). 자식 프로세스를 빈 TMPDIR로 돌려 끝난 뒤 남은 것을 센다.
    run: () => {
      const out: Violation[] = [];
      const cases: [string, number][] = [["ok", 0], ["exit", 3], ["throw", 1], ["reject", 1], ["sigterm", 143]];
      for (const [mode, want] of cases) {
        const tmp = tempDir("cleanup-test");
        const r = run(["bun", "tools/ci/temp-cleanup-child.ts", mode], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp } });
        const left = readdirSync(tmp);
        if (!r.stdout.includes("made 2")) out.push({ rule: "temp-cleanup", where: mode, message: `자식이 폴더를 만들지 못했다: ${(r.stdout + r.stderr).trim()}` });
        if (r.code !== want) out.push({ rule: "temp-cleanup", where: mode, message: `exit ${r.code}, 기대 ${want}` });
        if (left.length > 0) out.push({ rule: "temp-cleanup", where: mode, message: `남은 임시 폴더: ${left.join(", ")}` });
      }
      console.log(`임시 폴더 정리 ${cases.length}경우`);
      return out;
    },
  },
  {
    name: "git fetch retry",
    // 기준 커밋과 차트 태그를 받는 길(lib.ts gitFetcher)이 끊김에서 다시 받는지 가짜 git으로 본다(tools/ci/git-fetch.ts). 바깥에 닿지 않는다.
    run: checkGitFetch,
  },
  {
    name: "app-build deploy-pr",
    // app-build.yaml 배포 PR 단계를 그대로 꺼내 가짜 gh·git으로 돌린다(배포 브랜치 404·200·500의 lease, 설계 B.8 E5).
    run: () => tool("app-build", ["bash", "tools/app-build.test.sh"]),
  },
  {
    name: "host egress",
    // 파드 egress nft 규칙의 렌더(값·허용 순서·거부할 값)와 업스트림 DNS가 사는 곳(resolved·AdGuard)의 일치.
    // 실제 허용·차단은 root·podman이 필요해 ci 밖에서 bash tools/host-egress.test.sh --netns로 본다.
    run: () => tool("host-egress", ["bash", "tools/host-egress.test.sh"]),
  },
  {
    name: "host bulk ssd",
    // install.sh --bulk-ssd(삭제 원장 SSD)의 fstab 멱등·충돌 멈춤, 장치·마운트 대조 실패 때 원장 디렉터리 0,
    // 원장 첫 초기화와 기존 원장 보존·누락 시 멈춤, VM 빈 값 건너뜀, verify.sh 판정을 가짜 명령과 임시 경로로 본다.
    run: () => tool("host-bulk", ["bash", "tools/host-bulk.test.sh"]),
  },
  {
    name: "host sandbox profiles",
    // 커밋한 프로필 = base/ + generate.ts 변경, 이름·peer 규칙, k3s·containerd·go.mod 짝, install.sh --sandbox-profiles와 verify.sh 판정.
    // containerd에서 base/를 다시 뽑는 대조와 apparmor_parser 문법은 Go·apparmor_parser가 없어 ci 밖이다(tools/sandbox-profiles/regen.sh --check).
    run: () => tool("host-sandbox-profiles", ["bash", "tools/host-sandbox-profiles.test.sh"]),
  },
  {
    name: "host task state",
    // install.sh --task-state-volume(작업 레인 고정 크기 볼륨)의 포맷 금지·이미지 대조·마운트 대조 실패 때 data 0, verify.sh 판정을 가짜 명령과 임시 경로로 본다.
    run: () => tool("host-task-state", ["bash", "tools/host-task-state.test.sh"]),
  },
  {
    name: "host tls monitor",
    // tailnet TLS 수집기를 실제 TLS 서버로(정상·만료·이름 불일치·모르는 CA·연결 거부·목록 실패) 보고, install.sh --tls-monitor와 verify.sh 판정을 가짜 명령과 임시 경로로 본다.
    run: () => tool("host-tls-monitor", ["bash", "tools/host-tls-monitor.test.sh"]),
  },
  {
    name: "host disk monitor",
    // 폴더 묶음 크기 수집기를 임시 폴더 나무와 가짜 mountinfo로(겹침, 다른 파일시스템, 바인드 마운트, 하드 링크, 없는 폴더, 읽기 실패, 시간 상한,
    // 이름 노출) 보고, install.sh --disk-monitor와 verify.sh 판정, node-exporter 글롭과 출력 폴더의 짝을 본다. root 없이 돈다.
    run: () => tool("host-disk-monitor", ["bash", "tools/host-disk-monitor.test.sh"]),
  },
  {
    name: "host watchdog",
    // install.sh --watchdog(하드웨어 감시)의 WDAT 표·짝 대조 실패 때 변경 0, 유닛·설정 설치와 PID1에 값 걸기, 장치 확인, VM 건너뜀,
    // verify.sh 판정을 가짜 systemctl·busctl과 임시 sysfs로 본다.
    run: () => tool("host-watchdog", ["bash", "tools/host-watchdog.test.sh"]),
  },
  {
    name: "host keep ip",
    // install.sh --keep-ip(networkd IgnoreCarrierLoss와 예비 기본 경로)의 대상 대조 실패 때 변경 0, reload 동안 노드 IP 삭제 알림, drop-in 목록과 경로 확인,
    // verify.sh·preflight.sh 판정, 런북과 끄는 명령의 짝을 가짜 명령과 임시 경로로 본다.
    run: () => tool("host-keep-ip", ["bash", "tools/host-keep-ip.test.sh"]),
  },
  {
    name: "olive-o10m selftest",
    // O10 측정 도구(tools/olive-o10m, platform/olive-o10m/files)의 자체 시험. 클러스터·네트워크 없이 가짜 값으로 돈다.
    // python3는 러너·로컬의 것이다(host tls monitor 시험과 같다. .tool-versions에 없다). -B: 불러온 모듈의 바이트코드를
    // 작업 트리에 남기지 않는다(-I는 PYTHONDONTWRITEBYTECODE를 읽지 않는다).
    run: () => tool("olive-o10m-selftest", ["python3", "-I", "-B", "tools/olive-o10m/selftest.py"]),
  },
  {
    name: "olive-d50 selftest",
    // 재시작 순서 점검 도구(tools/olive-d50/restart-watch.py)의 자체 시험. 가짜 cgroup·/proc 나무와 가짜 시계로 돈다.
    run: () => tool("olive-d50-selftest", ["python3", "-I", "-B", "tools/olive-d50/selftest.py"]),
  },
  {
    name: "olive-pki status",
    weight: 68,
    // 올리브 내부 인증서 상태 확인(tools/olive-pki/status.sh)의 시험. 녹화 모양의 가짜 응답과 가짜 kubectl로 돌아 클러스터에 닿지 않는다.
    // 승인한 Secret 목록과 HEAD 렌더의 대조(targets)도 여기서 돈다. 차트가 바뀌어 읽을 Secret이 달라지면 이 단계가 실패한다.
    run: () => tool("olive-pki-status", ["bash", "tools/olive-pki/status.test.sh"]),
  },
  {
    name: "secret gone",
    // Secret 삭제 확인(tools/secret-gone.sh)의 시험. 가짜 kubectl과 로컬 유닉스 소켓의 가짜 API로 돌아 클러스터에 닿지 않는다.
    run: () => tool("secret-gone", ["bash", "tools/secret-gone.test.sh"]),
  },
  {
    name: "workflows",
    run: () => {
      const files = gitFiles(".github/workflows/*.yaml", ".github/workflows/*.yml").map((path) => ({ path, text: readText(path) }));
      // 로컬 composite action(action.yml)의 step uses도 같은 고정·허용 목록 규칙을 받는다. actionlint는 그 step을 보지 않는다.
      const actions = gitFiles("**/action.yml", "**/action.yaml", "action.yml", "action.yaml").map((path) => ({ path, text: readText(path) }));
      console.log(`워크플로 ${files.length}개, 로컬 action ${actions.length}개`);
      return [...checkWorkflows(files), ...actions.flatMap(checkActionFile), ...checkBunPins(files, toolVersion("bun"))];
    },
  },
  {
    name: "workflow-guard fixtures",
    // 음성 fixture마다 기대한 규칙이 걸리는지, 대조군은 아무것도 걸리지 않는지 본다. 규칙마다 음성 fixture가 하나 이상 있어야 한다.
    run: () => {
      const out: Violation[] = [];
      const covered = new Set<string>();
      const files = gitFiles("tools/ci/fixtures/workflow-guard/*.yaml");
      for (const f of files) {
        const text = readText(f);
        const path = header(text, "path");
        const expect = header(text, "expect");
        if (!path || !expect) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # path:와 # expect:가 필요하다" });
          continue;
        }
        const got = checkWorkflow({ path, text }).map((v) => v.rule);
        if (expect === "pass") {
          if (got.length > 0) out.push({ rule: "fixture", where: f, message: `대조군이 걸렸다: ${got.join(", ")}` });
        } else {
          covered.add(expect);
          // 기대 규칙만 걸려야 한다. 다른 위반이 섞이면 기대 규칙이 사라져도 fixture가 초록으로 남는다.
          if (!got.includes(expect)) out.push({ rule: "fixture", where: f, message: `${expect}가 걸리지 않았다(걸린 것: ${got.join(", ") || "없음"})` });
          const other = [...new Set(got.filter((r) => r !== expect))];
          if (other.length > 0) out.push({ rule: "fixture", where: f, message: `기대하지 않은 규칙도 걸렸다: ${other.join(", ")}` });
        }
      }
      for (const r of RULES) if (!covered.has(r)) out.push({ rule: "fixture", where: "tools/ci/fixtures/workflow-guard", message: `규칙 ${r}의 음성 fixture가 없다` });
      console.log(`workflow-guard fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "deploy-merge fixtures",
    // 자동 병합 조건 9개(tools/deploy-merge/conditions.ts). ok.json은 모두 참인 대조군이고, 나머지는 ok.json에
    // patch 하나를 얹어 기대한 조건 하나만 거짓이 되는지 본다. 조건마다 음성 fixture가 하나 이상 있어야 한다.
    // expect "pass"는 patch를 얹어도 모두 참이어야 하는 대조군이다(입력 해석의 정상 경로, 예: CODEOWNERS 404 뒤 다음 후보).
    run: () => {
      const out: Violation[] = [];
      const dir = "tools/deploy-merge/fixtures";
      const files = gitFiles(`${dir}/*.json`);
      if (!files.includes(`${dir}/ok.json`)) return [{ rule: "fixture", where: dir, message: "대조군 ok.json이 없다" }];
      const base = JSON.parse(readText(`${dir}/ok.json`));
      const merge = (a: any, b: any): any => {
        if (b && typeof b === "object" && !Array.isArray(b) && a && typeof a === "object" && !Array.isArray(a)) {
          const o = { ...a };
          for (const [k, v] of Object.entries(b)) o[k] = merge(a[k], v);
          return o;
        }
        return b;
      };
      const okFailures = evaluate(base as Facts).failures;
      if (okFailures.length > 0) out.push({ rule: "fixture", where: `${dir}/ok.json`, message: `대조군이 걸렸다: ${JSON.stringify(okFailures)}` });
      const covered = new Set<number>();
      for (const f of files.filter((x) => !x.endsWith("/ok.json"))) {
        const fx = JSON.parse(readText(f));
        const got = evaluate(merge(base, fx.patch) as Facts).failures.map((x) => x.cond);
        if (fx.expect === "pass") {
          if (got.length > 0) out.push({ rule: "fixture", where: f, message: `대조군이 걸렸다: 조건 ${[...new Set(got)].join(", ")}` });
          continue;
        }
        covered.add(fx.expect);
        if (!got.includes(fx.expect)) out.push({ rule: "fixture", where: f, message: `조건 ${fx.expect}가 걸리지 않았다(걸린 것: ${got.join(", ") || "없음"})` });
        const others = [...new Set(got.filter((c) => c !== fx.expect))];
        if (others.length > 0) out.push({ rule: "fixture", where: f, message: `다른 조건도 걸렸다: ${others.join(", ")}` });
      }
      for (let c = 1; c <= 9; c++) if (!covered.has(c)) out.push({ rule: "fixture", where: dir, message: `조건 ${c}의 음성 fixture가 없다` });
      console.log(`deploy-merge fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "deploy-merge merge",
    // 병합 단계의 재시도·상태 확인(tools/deploy-merge/merge.ts). GitHub은 가짜라 네트워크를 쓰지 않는다. 0건 통과는 실패다(B.8 E7).
    // 시험 파일은 CLI를 import하지 않지만 bunfig.toml preload가 CLI core를 불러와 npm 패키지가 필요하다.
    needsDeps: true,
    run: () => {
      const r = run(["bun", "cli/test/run.ts", "tools/deploy-merge/"]);
      const out = (r.stdout + r.stderr).trim();
      console.log(out);
      const pass = Number(out.match(/^\s*(\d+) pass$/m)?.[1] ?? 0);
      if (r.code !== 0) return [{ rule: "deploy-merge-merge", where: "tools/deploy-merge/", message: `bun test exit ${r.code}` }];
      if (pass === 0) return [{ rule: "deploy-merge-merge", where: "tools/deploy-merge/", message: "통과한 시험이 0건이다" }];
      return [];
    },
  },
  {
    name: "attestation args",
    // 앱 등록(app add)과 자동 병합의 build provenance 서명 검증 argv가 같은지. 자식이 CLI core를 불러 npm 패키지가 필요하다.
    needsDeps: true,
    run: checkAttestationArgs,
  },
  {
    name: "render, policy, kubeconform",
    lane: "render",
    run: () => {
      const r = renderAll();
      for (const t of r.targets) console.log(`렌더: ${t.origin}`);
      for (const s of r.skipped) console.log(`외부 차트(렌더하지 않음): ${s}`);
      // checkOliveIsolation은 전체 렌더에서 본다. 다른 차트가 올리브 ns에 워크로드를 두거나 올리브 SA를 묶어도 걸린다.
      return [...r.violations, ...checkAll(r.docs), ...checkOliveIsolation(r.docs), ...checkSecretPaths(r.docs), ...checkPgAclOrder(r.docs), ...checkVolumes(r.docs), ...kubeconform(r.targets)];
    },
  },
  {
    name: "schema fixtures",
    // 위 단계의 스키마 검사가 틀린 매니페스트와 스키마 없는 kind를 거절하는지(tools/ci/fixtures/schemas/*.yaml), 저장소의 업스트림 묶음이
    // 목록과 어긋나거나 원격 base가 묶음에 없거나 커밋 SHA로 고정되지 않으면 멈추는지(tools/ci/upstream.ts).
    run: () => {
      const out = checkUpstreamCases();
      const remote = "tools/ci/fixtures/schemas/remote-base";
      const built = kustomizeBuild(remote);
      if (built.ok || !built.out.startsWith("원격 base가 업스트림 묶음에 없다")) out.push({ rule: "fixture", where: remote, message: `묶음에 없는 원격 base를 거절하지 않았다: ${built.ok ? "통과" : built.out}` });
      const unpinned = "tools/ci/fixtures/schemas/remote-base-unpinned";
      const configMap = (name: string) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n`;
      useUpstreamFiles({ "example/tag/v0.0.1/install.yaml": configMap("tag"), "example/branch/main/install.yaml": configMap("branch") });
      const loose = kustomizeBuild(unpinned);
      useUpstreamFiles(undefined);
      const refusal = "저장소에 없는 base가 커밋 SHA로 고정한 주소도 아니다: https://raw.githubusercontent.com/example/tag/v0.0.1/install.yaml, https://raw.githubusercontent.com/example/branch/main/install.yaml ";
      if (loose.ok || !loose.out.startsWith(refusal)) out.push({ rule: "fixture", where: unpinned, message: `커밋 SHA가 아닌 원격 base를 거절하지 않았다: ${loose.ok ? "통과" : loose.out}` });
      const files = gitFiles(":(glob)tools/ci/fixtures/schemas/*.yaml");
      const got = kubeconform(files.map((f) => ({ origin: f, text: readText(f) })));
      const expects = { pass: 0, fail: 0 };
      for (const f of files) {
        const text = readText(f);
        const expect = header(text, "expect");
        const match = header(text, "match");
        if ((expect !== "pass" && expect !== "fail") || (expect === "fail") !== (match !== undefined)) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # expect: pass 또는 # expect: fail과 # match:(기대 오류 문구 일부)가 필요하다" });
          continue;
        }
        expects[expect]++;
        const mine = got.filter((v) => v.where.startsWith(`${f} `)).map((v) => v.message);
        const ok = match === undefined ? mine.length === 0 : mine.length === 1 && mine[0].includes(match);
        if (!ok) out.push({ rule: "fixture", where: f, message: `기대 ${match ?? "통과"}, 결과 ${mine.join("; ") || "통과"}` });
      }
      // 리소스가 아닌 실패(묶음을 읽지 못함, 출력을 읽지 못함)는 어느 fixture에도 걸리지 않으므로 그대로 올린다.
      out.push(...got.filter((v) => !files.some((f) => v.where.startsWith(`${f} `))));
      if (expects.pass === 0 || expects.fail === 0) out.push({ rule: "fixture", where: "tools/ci/fixtures/schemas", message: "대조군이나 음성 fixture가 없다" });
      console.log(`schema fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "upstream origin",
    // 업스트림 묶음을 바꾼 실행에서만 원본을 받아 대조한다(tools/ci/upstream-origin.ts). 묶음과 목록을 함께 고친 PR은 다른 단계에 걸리지 않는다.
    run: () => checkUpstreamOrigin(),
  },
  {
    name: "upstream origin fixtures",
    run: checkUpstreamOriginCases,
  },
  {
    name: "cluster ip",
    lane: "render",
    // 클러스터마다 고정 clusterIP가 겹치지 않는지(tools/ci/cluster-ip.ts). 지금 렌더와, root 구성 요소·올리브 스위치를 모두 켠 렌더를 본다.
    run: () => checkClusterIPRenders(),
  },
  {
    name: "model relay",
    lane: "render",
    // 모델 API 중계(올리브 O27, tools/ci/model-relay.ts): 프록시 허용 이름에 모델 호스트 없음, 레인 모델 자격은 그 레인 중계에만,
    // 중계 고정본. 저장소 sandbox values(기본과 ci/*.yaml), 위 단계의 렌더 캐시, fixture(tools/ci/fixtures/model-relay/)를 본다.
    run: () => {
      const values = gitFiles("platform/sandbox/values.yaml", "platform/sandbox/ci/*.yaml").flatMap((f) => checkModelHostValues(Bun.YAML.parse(readText(f)), f));
      return [...values, ...checkModelRelay(renderAll().docs), ...checkModelRelayFixtures()];
    },
  },
  {
    name: "olive targets",
    lane: "render",
    // 올리브 실행 대상(platform/olive/targets.yaml)과 차트의 실행 Deployment(Git replicas 0, 소유 Application), root의 replicas 예외가
    // 맞는지(tools/ci/olive.ts). ci/*.yaml 렌더와 실제 Application 값 렌더(꺼 둔 구성 요소는 root에서 켜서)를 함께 본다.
    // 정지가 덮지 못하는 파드를 병합 전에 막는 자리다(D-38·D-39). 위 단계의 렌더 캐시를 함께 쓴다.
    run: () => checkOliveTargets(oliveInput()),
  },
  {
    name: "olive fixtures",
    // 대조군 셋(지금 선언, 정상 O13 전환, 정상 O10 세션)마다 patch 하나를 얹은 사례(tools/ci/fixtures/olive/*.yaml)와 렌더 경로의
    // 작은 시험. 규칙마다 음성 사례가 하나 이상, 기대한 위반만 나야 한다.
    // 일의 목록을 나눠 여러 프로세스로 돌린다. 묶음마다 입력 렌더를 따로 만든다.
    split: {
      jobs: () => oliveFixtureParts(OLIVE_PARTS).map((units, i) => workerJob(`olive fixtures ${i + 1}/${OLIVE_PARTS}`, { olive: units }, 60)),
      merge: (results) => {
        const out: Violation[] = [];
        const parts: OliveFixturePart[] = [];
        for (const r of results) {
          const part = readReport<OliveFixturePart>(r);
          if (typeof part === "string") out.push({ rule: "fixture", where: r.name, message: part });
          else parts.push(part);
        }
        return [...out, ...mergeOliveFixtures(parts)];
      },
    },
  },
  {
    name: "external secrets switch",
    lane: "render",
    // 복구 스위치 cluster.restore.externalSecrets(설계 C.6.4). 끄면 Store·ExternalSecret 0개, 켬과의 차이는 시크릿뿐,
    // 스위치가 없으면 렌더가 그대로인지(tools/ci/switch.ts). 위 단계의 렌더 캐시를 함께 쓴다.
    run: checkExternalSecretsSwitch,
  },
  {
    name: "hand secrets",
    lane: "render",
    // 복구 스위치를 끌 때 손으로 만드는 Secret의 지도(restore.md 3.1, tools/ci/hand-secrets.ts). 클러스터마다 지도를 만들 수
    // 있는지, 끌 때 빠지는 것과 같은지, fixture의 조립 결과가 기대와 같은지. 위 단계의 렌더 캐시를 함께 쓴다.
    run: checkHandSecrets,
  },
  {
    name: "vendored charts",
    // 공유 차트에 커밋한 외부 차트 tgz와 Chart.yaml의 버전·sha256 주석(tools/ci/data.ts).
    run: checkVendoredCharts,
  },
  {
    name: "valkey wiring",
    // 앱마다 캐시와 영속 Valkey 중 하나만, uses.valkey면 그중 하나가 있어야 한다(tools/ci/data.ts).
    run: checkValkeyWiring,
  },
  {
    name: "image copies",
    // 형식이 달라 원천에서 읽지 못하는 이미지 사본(rclone: CLI 상수·런북·시험)이 원천(데이터 차트)과 같은 값인지,
    // renovate.json 매니저가 사본을 모두 찾아 원천과 같은 PR에서 올리는지(tools/ci/image-copies.ts).
    run: () => checkImageCopies(repoImageCopyFiles(), renovateDocker()),
  },
  {
    name: "image copies fixtures",
    // tools/ci/fixtures/image-copies/*.yaml의 files는 경로별 내용으로 만든 가짜 저장소이고, Renovate 규칙은 진짜 renovate.json이다.
    // 대조군은 아무것도 걸리지 않고, 음성 사례는 기대한 규칙·메시지만 걸려야 한다. 규칙마다 음성 사례가 하나 이상 있어야 한다.
    run: () => {
      const out: Violation[] = [];
      const renovate = renovateDocker();
      const covered = new Set<string>();
      let controls = 0;
      const files = gitFiles("tools/ci/fixtures/image-copies/*.yaml");
      for (const f of files) {
        const text = readText(f);
        const expect = header(text, "expect");
        const rule = header(text, "rule");
        const match = header(text, "match");
        const repo = parseAll(text)[0]?.files;
        const bad = !repo || typeof repo !== "object" || Object.values(repo).some((t) => typeof t !== "string");
        if (bad || (expect !== "pass" && expect !== "fail") || (expect === "fail" && (!rule || !match))) {
          out.push({ rule: "fixture", where: f, message: "files(경로: 내용)와 머리 주석 # expect:(pass|fail), 음성이면 # rule:과 # match:(메시지 일부)가 필요하다" });
          continue;
        }
        const got = checkImageCopies(Object.entries(repo as Record<string, string>).map(([file, t]) => ({ file, text: t })), renovate);
        if (expect === "pass") {
          controls++;
          if (got.length > 0) out.push({ rule: "fixture", where: f, message: `대조군이 걸렸다: ${got.map(fmt).join("; ")}` });
          continue;
        }
        covered.add(rule!);
        if (!got.some((v) => v.rule === rule && v.message.includes(match!))) out.push({ rule: "fixture", where: f, message: `${rule}(${match})가 걸리지 않았다(걸린 것: ${got.map(fmt).join("; ") || "없음"})` });
        const other = got.filter((v) => v.rule !== rule || !v.message.includes(match!));
        if (other.length > 0) out.push({ rule: "fixture", where: f, message: `기대하지 않은 위반: ${other.map(fmt).join("; ")}` });
      }
      for (const r of IMAGE_COPY_RULES) if (!covered.has(r)) out.push({ rule: "fixture", where: "tools/ci/fixtures/image-copies", message: `규칙 ${r}의 음성 fixture가 없다` });
      if (controls === 0) out.push({ rule: "fixture", where: "tools/ci/fixtures/image-copies", message: "대조군(# expect: pass)이 없다" });
      console.log(`image copies fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "image revision",
    // 올리브 본체와 작업자의 이미지 digest나 프로필의 내용을 바꾼 PR이 프로필 판도 바꿨는지 기준 커밋과 견준다(tools/ci/image-revision.ts).
    // 시험 클러스터만 덮어쓴 이미지와 프로필의 내용은 경고로만 낸다. 까닭은 그 파일의 WARN_ONLY와 warnProfiles에 있다.
    // 로컬에서는 origin/main이 있어야 한다. 없으면 통과가 아니라 실패다.
    run: () => checkImageRevisions(),
  },
  {
    name: "image revision fixtures",
    weight: 15,
    // tools/ci/fixtures/image-revision/*.yaml의 before를 커밋하고 after를 작업 트리에 둔 가짜 저장소로 위 검사를 돌린다.
    // 기준 커밋을 정하는 길(Actions의 얕은 checkout, 로컬)과 기준을 얻지 못한 경우도 본다.
    run: () => checkImageRevisionFixtures(oliveOff, oliveAllOn, renderFill()["platform/olive"]),
  },
  {
    name: "olive models",
    // 작성·리뷰 이미지가 부르는 모델이 그 역할의 중계가 받는 모델(relay.model)과 같은지 이미지의 소스를 받아 견준다(tools/ci/olive-models.ts).
    // 이미지나 그 값을 바꾼 실행에서만 받고, 받지 못하면 실패다. 기준 커밋을 얻는 길은 image revision과 같다.
    run: () => checkOliveModels(),
  },
  {
    name: "olive models fixtures",
    run: checkOliveModelsCases,
  },
  {
    name: "app path",
    // Application이 옛 path나 옛 values로 새 커밋을 읽는 순간에 리소스가 지워졌다가 다시 생기는 PR을 막는다(tools/ci/app-path.ts).
    // 기준 커밋을 얻는 길과 얻지 못하면 실패인 것은 image revision과 같다.
    run: () => checkAppPaths(),
  },
  {
    name: "app path fixtures",
    // tools/ci/fixtures/app-path/*.yaml의 before를 커밋하고 after를 작업 트리에 둔 가짜 저장소로 위 검사를 돌린다.
    run: checkAppPathFixtures,
  },
  {
    name: "alerting",
    weight: 40,
    // 경보 룰 단위 시험과 Alertmanager 설정 검사(tools/ci/alerting.ts).
    run: checkAlerting,
  },
  {
    name: "olive map",
    // 올리브의 지도(앱·데이터·경보의 목록)를 만들어 허용한 칸만 있는지, 렌더와 배포되는 경보를 빠짐없이 담는지 본다(tools/ci/olive-map.ts).
    // 만든 지도는 커밋하지 않는다. 까닭은 tools/olive-map/generate.ts 머리에 있다.
    run: checkOliveMap,
  },
  {
    name: "olive map fixtures",
    // tools/ci/fixtures/olive-map의 가짜 저장소로 지도의 기대값, 경보의 앱을 정하는 규칙, 거절하는 모양을, 가짜 클러스터 목록으로 지도와의 대조(tools/olive-map/compare.ts)를 본다. 렌더하지 않고 클러스터에도 붙지 않는다.
    run: checkOliveMapFixtures,
  },
  {
    name: "chart fixtures",
    // 공유 차트의 음성 values(tools/ci/fixtures/charts/<차트>/*.yaml). 렌더가 실패해야 한다.
    // schema와 템플릿 검사(go·vm-go 예약, 63자, 다른 앱 이미지 등)가 빠지면 여기서 드러난다.
    // root 아래 로컬 차트의 음성 values는 tools/ci/fixtures/platform/<이름>/*.yaml(platform/<이름>, 예: bot-slot의 API 주소 schema).
    run: () => {
      const out: Violation[] = [];
      const files = gitFiles("tools/ci/fixtures/charts/*/*.yaml", "tools/ci/fixtures/platform/*/*.yaml");
      for (const f of files) {
        const chart = basename(dirname(f));
        const chartDir = f.startsWith("tools/ci/fixtures/charts/") ? `platform/charts/${chart}` : `platform/${chart}`;
        if (!existsSync(join(ROOT, chartDir, "Chart.yaml"))) {
          out.push({ rule: "fixture", where: f, message: `${chartDir}가 없다` });
          continue;
        }
        const text = readText(f);
        const match = header(text, "match");
        if (header(text, "expect") !== "fail" || !match) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # expect: fail과 # match:(기대 오류 문구 일부)가 필요하다(정상 values는 차트의 ci/에 둔다)" });
          continue;
        }
        const r = run(["helm", "template", chart, chartDir, "--namespace", `app-${chart}`, "-f", f]);
        out.push(...unexpectedFailure(f, r, match));
      }
      for (const c of gitFiles(":(glob)platform/charts/*/Chart.yaml").map((p) => basename(dirname(p)))) {
        if (!files.some((f) => basename(dirname(f)) === c)) out.push({ rule: "fixture", where: `platform/charts/${c}`, message: "음성 values fixture가 없다(tools/ci/fixtures/charts/<차트>/)" });
      }
      console.log(`chart fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "app chart compat",
    // 공유 앱 차트 minor 판(선택 항목 추가, Chart.yaml 머리 주석)은 앞 판이 받는 값의 렌더를 바꾸지 않는다. 앱이 새 판을 고르면
    // 파드가 한 번 바뀌므로, 새 항목을 쓰지 않는 앱에는 그 한 번 말고 다른 차이가 없어야 한다.
    // 시험 values를 작업 트리와 앞 minor 판 태그(app-chart-v<X>.<Y-1>.0)로 렌더해 chart 라벨(app-<판>)만 빼고 바이트로 대조한다.
    // 앞 판 태그의 ci/*.yaml 원문은 필수다. 작업 트리에서 그 표본을 고치거나 지워도 앞 판 입력은 그대로 대조하고, 어느 차트든 렌더가
    // 실패하면 오류다. 작업 트리 쪽 표본은 원문과 다를 때만 더 대조한다. 앞 판에 있던 이름을 앞 판이 거절하게 바꾸면 오류이고
    // (새 항목은 새 표본 파일에 둔다), 새 이름의 표본만 앞 판이 거절할 때 건너뛴다. patch 판(버그 수정)과 major 판은 대조하지 않는다.
    run: () => {
      const out: Violation[] = [];
      const dir = "platform/charts/app";
      const version = String((Bun.YAML.parse(readText(`${dir}/Chart.yaml`)) as any)?.version ?? "");
      const m = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
      if (!m) return [{ rule: "chart-compat", where: `${dir}/Chart.yaml`, message: `version ${version}을 읽지 못했다` }];
      if (m[3] !== "0" || m[2] === "0") {
        console.log(`app chart ${version}: minor 판이 아니라 대조하지 않는다`);
        return out;
      }
      const base = `app-chart-v${m[1]}.${Number(m[2]) - 1}.0`;
      const old = pathAtRevision(base, dir, tempDir("chart-compat"));
      const norm = (s: string) => s.replace(/^(\s*homelab\.ukyi\.app\/chart: )app-\d+\.\d+\.\d+$/gm, "$1app-<판>");
      // 두 차트 렌더를 대조한다. 앞 판이 거절하면 null을 돌려 호출한 쪽이 판단한다.
      const compare = (where: string, f: string): "same" | "differ" | null => {
        const prev = helmTemplate("app", old, "app-app", [f]);
        if (!prev.ok) return null;
        const cur = helmTemplate("app", dir, "app-app", [f]);
        if (!cur.ok) {
          out.push({ rule: "chart-compat", where, message: `${base}는 렌더하는데 작업 트리가 실패한다: ${cur.out.trim()}` });
          return "differ";
        }
        const a = norm(prev.out).split("\n");
        const b = norm(cur.out).split("\n");
        const i = a.findIndex((l, k) => l !== b[k]);
        if (i < 0 && a.length === b.length) return "same";
        const k = i >= 0 ? i : Math.min(a.length, b.length);
        out.push({ rule: "chart-compat", where, message: `${base}와 렌더가 다르다(chart 라벨 빼고, ${k + 1}째 줄): ${JSON.stringify(a[k] ?? "")} → ${JSON.stringify(b[k] ?? "")}` });
        return "differ";
      };
      const oldNames = readdirSync(join(old, "ci")).filter((n) => n.endsWith(".yaml")).sort();
      const oldText = new Map(oldNames.map((n) => [n, readFileSync(join(old, "ci", n), "utf8")]));
      let sameOld = 0;
      for (const n of oldNames) {
        const where = `${base}:${dir}/ci/${n}`;
        const r = compare(where, join(old, "ci", n));
        if (r === null) out.push({ rule: "chart-compat", where, message: `앞 판 표본 원문을 ${base} 자신이 렌더하지 못한다` });
        else if (r === "same") sameOld++;
      }
      if (sameOld === 0) out.push({ rule: "chart-compat", where: dir, message: `${base}의 표본 원문과 대조해 같은 것이 0개다` });
      let sameCur = 0;
      const skipped: string[] = [];
      for (const f of gitFiles(`${dir}/ci/*.yaml`)) {
        const n = basename(f);
        if (oldText.get(n) === readText(f)) continue;
        const r = compare(f, join(ROOT, f));
        if (r === null) {
          if (oldText.has(n)) out.push({ rule: "chart-compat", where: f, message: `${base}에 있던 표본을 ${base}가 거절하게 바꿨다. 새 항목은 새 표본 파일에 둔다` });
          else skipped.push(n);
        } else if (r === "same") sameCur++;
      }
      console.log(`app chart ${version} ↔ ${base}: 앞 판 표본 원문 ${oldNames.length}개 중 같음 ${sameOld}개, 작업 트리에서 바뀌거나 새 표본 같음 ${sameCur}개, 앞 판이 거절해 건너뜀 ${skipped.length}개(${skipped.join(", ")})`);
      return out;
    },
  },
  {
    name: "app chart claims",
    // 붙이기 PVC(attach.claims) 통과 표본에서 요청한 claim마다 Deployment의 PVC 볼륨 하나와 앱 컨테이너의 읽기·쓰기 마운트 하나가
    // 정확히 대응하는지 본다. render 단계의 checkVolumes는 파드 volumes만 봐서 앱 컨테이너 마운트가 빠져도 통과한다.
    // 검사가 살아 있는지 앱 컨테이너 마운트를 뺀 렌더와 Job에 claim 볼륨을 넣은 렌더로 한 번 더 본다(둘 다 걸려야 한다).
    run: () => {
      const out: Violation[] = [];
      const dir = "platform/charts/app";
      for (const f of [`${dir}/ci/attach-claims.yaml`, `${dir}/ci/attach-claims-only.yaml`]) {
        const claims = (Bun.YAML.parse(readText(f)) as any)?.attach?.claims ?? [];
        if (!Array.isArray(claims) || claims.length === 0) {
          out.push({ rule: "chart-claims", where: f, message: "attach.claims가 없다" });
          continue;
        }
        const r = helmTemplate("app", dir, "app-app", [f]);
        if (!r.ok) {
          out.push({ rule: "chart-claims", where: f, message: `렌더 실패: ${r.out.trim()}` });
          continue;
        }
        const docs = parseAll(r.out);
        for (const e of claimMountErrors(docs, claims)) out.push({ rule: "chart-claims", where: f, message: e });
        const noMount = structuredClone(docs);
        for (const d of noMount) {
          if (d?.kind !== "Deployment") continue;
          for (const c of d.spec?.template?.spec?.containers ?? []) {
            if (c?.name === "app") c.volumeMounts = (c.volumeMounts ?? []).filter((v: any) => !String(v?.name).startsWith("claim-"));
          }
        }
        if (claimMountErrors(noMount, claims).length < claims.length) out.push({ rule: "chart-claims", where: f, message: "앱 컨테이너의 claim 마운트를 뺀 렌더를 잡지 못했다" });
        const jobs = docs.filter((d) => d?.kind === "Job");
        if (jobs.length > 0) {
          const withJob = structuredClone(docs);
          const job = withJob.find((d) => d?.kind === "Job");
          const v = { name: `claim-${claims[0].name}`, persistentVolumeClaim: { claimName: claims[0].claimName } };
          job.spec.template.spec.volumes = [...(job.spec.template.spec.volumes ?? []), v];
          if (claimMountErrors(withJob, claims).length === 0) out.push({ rule: "chart-claims", where: f, message: "Job에 claim 볼륨을 넣은 렌더를 잡지 못했다" });
        }
        console.log(`${basename(f)}: claim ${claims.length}개, Job ${jobs.length}개`);
      }
      return out;
    },
  },
  {
    name: "front raw",
    lane: "render",
    // 현관 원문 볼륨(D-234, tools/ci/volume.ts checkFrontRaw). 봇 파드에 붙는지는 렌더가 켠 현관이 정하므로, 값과 상관없이
    // 붙는 쪽과 안 붙는 쪽을 모두 보려고 vm에 실제 현관을 켠 렌더와 끈 렌더를 따로 만든다.
    //   - 기본 렌더: vm에 원문 SC 1·PV 2·PVC 2·env ConfigMap 1, 정리 CronJob 0 또는 1(values-vm.yaml purgeImage). 봇 Deployment의 원문 볼륨·env는
    //     그 렌더의 현관이 켜졌으면 claim 둘과 env ConfigMap, 꺼졌으면 없음. 운영 렌더는 FRONT_RAW_CLUSTERS에 없으면 원문 리소스 0,
    //     있으면 vm과 같은 한 벌이다. 봇의 원문은 표와 상관없이 그 렌더의 운영 현관을 따른다.
    //     켜짐이 CI가 읽은 값 파일과 다르면 그것도 위반이다.
    //   - 끈 렌더: vm 원문 리소스는 기본과 같고 봇에는 원문 볼륨·env가 없다. 운영 렌더는 기본 렌더와 글자까지 같다.
    //   - 켠 렌더: 위반 0, vm 봇 Deployment에 claim 둘과 env ConfigMap. 운영 렌더는 기본 렌더와 글자까지 같다.
    //   - 정리 켠 렌더(vm 실제 현관 + 가짜 digest purgeImage): 위반 0, vm 정리 CronJob 하나, 운영 렌더는 기본과 같고 CronJob 0.
    //   - 원문 볼륨 없이 운영 현관만 켠 렌더(값 표기 true와 on): 원문 누락이 걸린다.
    //   - 붙음 판정 변이 둘(켠 렌더에서 떼기, 끈 렌더에 붙이기)이 각각 걸린다.
    //   - 변이(env 바꾸기, 사본 claim 빼기, 표 밖 클러스터에 PVC, 같은 폴더 PV, 표 밖 클러스터에 정리 CronJob, 정리 fsGroup, 정리 command, 정리 postStart 훅,
    //     정리 마운트 맞바꿈)이 각각 걸린다(0건 통과 금지).
    run: () => frontRawRenders(),
  },
  {
    name: "app values fixtures",
    // 앱 values.yaml(사람)의 음성 사례(tools/ci/fixtures/apps/*.yaml). 예약 키(render.ts APP_RESERVED_KEYS)가 빠지면 드러난다.
    // 파일 하나가 values.yaml 하나이고 image.yaml은 비었다고 본다.
    run: () => {
      const out: Violation[] = [];
      const files = gitFiles("tools/ci/fixtures/apps/*.yaml");
      for (const f of files) {
        const text = readText(f);
        const match = header(text, "match");
        if (header(text, "expect") !== "fail" || !match) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # expect: fail과 # match:(기대 오류 문구 일부)가 필요하다" });
          continue;
        }
        const err = appKeysError((Bun.YAML.parse(text) ?? {}) as Record<string, unknown>, {});
        if (!err) out.push({ rule: "fixture", where: f, message: "키 검사를 통과했다. 막아야 할 values다" });
        else if (!err.includes(match)) out.push({ rule: "fixture", where: f, message: `기대한 오류(${match})가 없다: ${err}` });
      }
      if (files.length === 0) out.push({ rule: "fixture", where: "tools/ci/fixtures/apps", message: "앱 values 음성 fixture가 없다" });
      console.log(`app values fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "values yaml",
    lane: "render",
    // Helm과 CI의 파서가 값 파일을 같은 값으로 읽는지(tools/ci/values-yaml.ts). 이름 꼴로 찾은 파일에, 렌더가 Helm에 실제로 넘긴 값 파일을 더한다.
    // fixture는 머리 주석 # reads:에 읽는 길(values, fromYaml)을, # differs:에 갈라져야 하는 자리를 모두 적는다.
    run: () => {
      const read = (path: string, reader: Reader): YamlFile => ({ path, text: readText(path), reader });
      const rendered = renderedValueFiles();
      const files = [...[...new Set([...gitFiles(...HELM_YAML_FILES.values), ...rendered])].map((p) => read(p, "values")), ...gitFiles(...HELM_YAML_FILES.fromYaml).map((p) => read(p, "fromYaml"))];
      const out = checkValuesYaml(files);
      // root는 늘 클러스터 값 파일을 넘긴다. 하나라도 없으면 렌더가 넘긴 경로를 모으는 자리(render.ts renderSource)가 깨진 것이다.
      for (const f of gitFiles("platform/root/values-*.yaml")) if (!rendered.includes(f)) out.push({ rule: "values-yaml", where: f, message: "렌더가 넘긴 값 파일 목록에 없다. 이름 꼴 밖의 값 파일도 빠진다" });
      const readers = Object.keys(HELM_YAML_FILES) as Reader[];
      const cases: { f: YamlFile; want: string }[] = [];
      for (const path of gitFiles("tools/ci/fixtures/values-yaml/*.yaml")) {
        const text = readText(path);
        const reads = header(text, "reads")?.split(", ") ?? [];
        const want = header(text, "differs");
        if (!want || reads.length === 0 || reads.some((r) => !readers.includes(r as Reader))) {
          out.push({ rule: "fixture", where: path, message: `머리 주석 # reads:(${readers.join(", ")})와 # differs:가 필요하다` });
          continue;
        }
        cases.push(...reads.map((r) => ({ f: { path, text, reader: r as Reader }, want: want.split(", ").sort().join(", ") })));
      }
      for (const [i, ds] of yamlDiffs(cases.map((c) => c.f)).entries()) {
        const { f, want } = cases[i];
        const got = ds.map((d) => d.path || "문서 전체").sort().join(", ") || "없음";
        if (got !== want) out.push({ rule: "fixture", where: `${f.path}(${f.reader})`, message: `갈라진 자리가 # differs:와 다르다: ${got}(기대 ${want})` });
      }
      for (const r of readers) {
        const mine = cases.filter((c) => c.f.reader === r);
        if (!mine.some((c) => c.want === "없음") || !mine.some((c) => c.want !== "없음")) out.push({ rule: "fixture", where: "tools/ci/fixtures/values-yaml", message: `${r}의 음성 fixture와 대조군(# differs: 없음)이 모두 있어야 한다` });
      }
      console.log(`값 파일 ${files.length}개(렌더가 넘긴 것 ${rendered.length}개: ${rendered.join(", ")}), fixture ${cases.length}건`);
      return out;
    },
  },
  {
    name: "render parse fixtures",
    // 렌더 결과를 문서로 나누는 parseRendered(render.ts)의 음성 사례(tools/ci/fixtures/render/*.yaml).
    // Argo CD와 다르게 나뉘는 입력을 거절하지 않으면 적용되는 문서가 검사 없이 지나간다.
    // 같은 입력의 helm 렌더만 다시 쓰는지도 여기서 본다(render.ts checkHelmReuse).
    run: () => {
      const out: Violation[] = [];
      const files = gitFiles("tools/ci/fixtures/render/*.yaml");
      for (const f of files) {
        const text = readText(f);
        const match = header(text, "match");
        if (header(text, "expect") !== "fail" || !match) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # expect: fail과 # match:(기대 위반 문구 일부)가 필요하다" });
          continue;
        }
        const got = parseRendered(f, text).violations.map((v) => v.message);
        if (!got.some((m) => m.includes(match))) out.push({ rule: "fixture", where: f, message: `기대한 위반(${match})이 없다: ${got.join("; ") || "없음"}` });
      }
      if (files.length === 0) out.push({ rule: "fixture", where: "tools/ci/fixtures/render", message: "렌더 파싱 음성 fixture가 없다" });
      console.log(`render parse fixture ${files.length}개`);
      return [...out, ...checkHelmReuse()];
    },
  },
  {
    name: "root fixtures",
    // root 클러스터 값의 음성 값(tools/ci/fixtures/root/*.yaml). 머리 주석 # cluster: <클러스터>의 values-<클러스터>.yaml 위에
    // 얹어 root-<클러스터>로 렌더하면 실패해야 한다. VM 격리 단언(platform/root/templates/cluster-check.yaml)이 빠지면 드러난다.
    // # off: <값, ...>이 있으면 올리브의 값을 모두 켠 뒤 그 값과 거기에 기대는 값을 끄고(tools/ci/olive.ts oliveOff) 그 위에 얹는다. 기대는 값이 하나라도 켜져 있으면
    // 보려는 거절보다 그 값의 거절에 먼저 걸리므로, 끄는 목록을 사례 파일에 적지 않는다.
    run: () => {
      const out: Violation[] = [];
      const files = gitFiles("tools/ci/fixtures/root/*.yaml");
      const dir = tempDir("root-fixtures");
      for (const f of files) {
        const text = readText(f);
        const cluster = header(text, "cluster");
        const match = header(text, "match");
        if (header(text, "expect") !== "fail" || !match || !cluster || !existsSync(join(ROOT, `platform/root/values-${cluster}.yaml`))) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # expect: fail, # cluster:(values-<클러스터>.yaml이 있는 이름), # match:(기대 오류 문구 일부)가 필요하다" });
          continue;
        }
        const off = header(text, "off");
        const under: string[] = [];
        if (off) {
          under.push("-f", join(dir, `${basename(f)}.json`));
          writeFileSync(under[1], JSON.stringify({ cluster: { olive: mergeValues(oliveAllOn(cluster), oliveOff(...off.split(",").map((x) => x.trim()))) } }));
        }
        const r = run(["helm", "template", `root-${cluster}`, "platform/root", "--namespace", "argocd", "-f", `platform/root/values-${cluster}.yaml`, ...under, "-f", f]);
        out.push(...unexpectedFailure(f, r, match));
      }
      if (files.length === 0) out.push({ rule: "fixture", where: "tools/ci/fixtures/root", message: "root 음성 fixture가 없다(VM 격리 단언)" });
      console.log(`root fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "comment claims",
    // 저장소 훑기는 경고만 낸다(comment-claims.ts 머리 주석). fixture는 실패로 본다: 규칙이 걸리지 않게 되면 경고 0건과 구별되지 않는다.
    run: () => {
      const out: Violation[] = [];
      const covered = new Set<string>();
      const fixtures = gitFiles("tools/ci/fixtures/comment-claims/*");
      for (const f of fixtures) {
        const text = readText(f);
        const path = header(text, "path");
        const expect = header(text, "expect");
        if (!path || !expect) {
          out.push({ rule: "fixture", where: f, message: "머리 주석 # path:와 # expect:가 필요하다" });
          continue;
        }
        const got = (scanned(path) ? checkCommentClaims([{ path, text }]) : []).map((c) => c.rule);
        if (expect === "pass") {
          if (got.length > 0) out.push({ rule: "fixture", where: f, message: `대조군이 걸렸다: ${got.join(", ")}` });
        } else {
          covered.add(expect);
          if (got.length !== 1 || got[0] !== expect) out.push({ rule: "fixture", where: f, message: `${expect} 하나만 걸려야 한다(걸린 것: ${got.join(", ") || "없음"})` });
        }
      }
      for (const r of CLAIM_RULES) if (!covered.has(r)) out.push({ rule: "fixture", where: "tools/ci/fixtures/comment-claims", message: `규칙 ${r}의 음성 fixture가 없다` });
      const files = gitFiles().filter(scanned);
      const claims = checkCommentClaims(files.map((path) => ({ path, text: readText(path) })));
      for (const c of claims) warnLine(c.path, c.line, `[${c.rule}] 결정·티켓 번호 없는 시점 주장(docs/code-rules.md "주석"): ${c.text}`);
      console.log(`fixture ${fixtures.length}개, 주석 ${files.length}파일, 경고 ${claims.length}건`);
      return out;
    },
  },
  {
    name: "tailnet policy",
    // R08 ACL 범위(tools/ci/policy.ts checkTailnetPolicy). Terraform은 자격 없이 plan하지 않아 이 검사가 파일 내용을 본다.
    run: () => checkTailnetPolicy(readTailnetPolicy()),
  },
  {
    name: "policy fixtures",
    run: () => {
      const checks: Record<string, (d: Doc[], text: string, file: string) => Violation[]> = {
        "tailnet-tags": (d) => checkTailnetTags(d),
        // 파일의 첫 문서가 정책 본문이다(hujson 대신 같은 모양의 YAML).
        "tailnet-policy": (d) => checkTailnetPolicy(d[0].obj),
        "bot-slot-wave": checkBotSlotLastWave,
        "no-secret": checkNoSecrets,
        workload: checkWorkloads,
        revision: checkRevisions,
        "readonly-rbac": checkReadonlyRbac,
        ingress: checkIngress,
        sandbox: checkSandbox,
        "olive-author-pod": checkOliveAuthorPod,
        "secret-path": checkSecretPaths,
        "app-name": checkAppNames,
        "appset-guard": checkAppsetGuard,
        // 렌더된 값에는 주석이 없어, Renovate 표시 줄은 fixture 파일 내용에서 같은 규칙(policy.ts imageMarkers)으로 읽는다.
        "chart-image": (d, text, file) => checkChartImages(d, () => imageMarkers(file, text)),
        "pg-acl-order": checkPgAclOrder,
        volume: checkVolumes,
        "cluster-ip": checkClusterIPs,
      };
      const out: Violation[] = [];
      const covered = new Set<string>();
      const files = gitFiles("tools/ci/fixtures/policy/*.yaml");
      for (const f of files) {
        const text = readText(f);
        const check = header(text, "check");
        const expect = header(text, "expect");
        const rule = header(text, "rule");
        const match = header(text, "match");
        const fn = check ? checks[check] : undefined;
        if (!fn || (expect !== "pass" && expect !== "fail") || (expect === "fail" && (!rule || !match))) {
          out.push({ rule: "fixture", where: f, message: `머리 주석 # check:(${Object.keys(checks).join("|")}), # expect:(pass|fail), 음성이면 # rule:과 # match:(메시지 일부)가 필요하다` });
          continue;
        }
        // # ns: 렌더한 Application의 destination namespace(render.ts가 Doc.ns로 넘기는 값)를 흉내 낸다.
        const ns = header(text, "ns");
        // # origin: 렌더 출처(render.ts의 Doc.origin)를 흉내 낸다. 출처로 허용을 가르는 검사(secret-path)용.
        const origin = header(text, "origin") ?? `fixture:${basename(f)}`;
        const docs = parseAll(text).map((obj) => ({ origin, obj, ns }));
        const got = fn(docs, text, f);
        if (expect === "pass" && got.length > 0) out.push({ rule: "fixture", where: f, message: `대조군이 걸렸다: ${got.map(fmt).join("; ")}` });
        if (expect === "fail") {
          covered.add(check!);
          // 모든 위반이 기대한 규칙·메시지여야 한다. 다른 위반이 섞이면 대상 검사가 사라져도 fixture가 초록으로 남는다.
          if (!got.some((v) => v.rule === rule && v.message.includes(match!))) out.push({ rule: "fixture", where: f, message: `${rule}(${match})가 걸리지 않았다` });
          const other = got.filter((v) => v.rule !== rule || !v.message.includes(match!));
          if (other.length > 0) out.push({ rule: "fixture", where: f, message: `기대하지 않은 위반: ${other.map(fmt).join("; ")}` });
        }
      }
      for (const c of Object.keys(checks)) if (!covered.has(c)) out.push({ rule: "fixture", where: "tools/ci/fixtures/policy", message: `검사 ${c}의 음성 fixture가 없다` });
      console.log(`policy fixture ${files.length}개`);
      return out;
    },
  },
  {
    name: "terraform",
    // 자격 없이 하는 것만(설계 C.3.9): fmt, backend 없는 init, validate, tests/가 있는 root의 terraform test(mock),
    // infra/github의 적용 순서(tools/ci/terraform-order.ts).
    // plan은 하지 않는다. 작업 사본의 .terraform(owner의 backend 설정)을 건드리지 않게 추적 파일만 임시 사본으로 옮겨 돈다.
    run: () => {
      const out: Violation[] = checkApplyOrderCases();
      const fmtRes = tool("terraform-fmt", ["terraform", "fmt", "-check", "-recursive", "-diff", "infra"]);
      out.push(...fmtRes);
      const roots = [...new Set(gitFiles(":(glob)infra/*/*.tf").map(dirname))];
      if (roots.length === 0) out.push({ rule: "terraform", where: "infra", message: "Terraform root가 0개다(L40)" });
      const work = tempDir("terraform");
      // 자격이 들어가는 환경 변수는 넘기지 않는다. provider 캐시만 공유한다.
      // 캐시를 정하지 않으면 사용자 캐시 폴더를 쓴다. 없으면 root마다, 실행마다 provider를 새로 받아 사본에 푼다.
      // 캐시의 provider는 .terraform.lock.hcl 해시와 맞을 때만 쓰인다(lockfile=readonly). 동시 실행 두 개가 같은
      // provider를 처음 받는 순간만 겹칠 수 있다(Terraform 문서: 캐시는 동시 쓰기에 안전하지 않다).
      const pluginCache = process.env.TF_PLUGIN_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(process.env.HOME ?? tmpdir(), ".cache"), "homelab-ci", "terraform-plugins");
      mkdirSync(pluginCache, { recursive: true });
      const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: process.env.HOME, TF_IN_AUTOMATION: "1", TF_INPUT: "0", TF_PLUGIN_CACHE_DIR: pluginCache };
      for (const root of roots) {
        const dst = join(work, root);
        for (const f of gitFiles(`${root}/`)) {
          mkdirSync(dirname(join(work, f)), { recursive: true });
          cpSync(join(ROOT, f), join(work, f));
        }
        const tf = (args: string[], rule: string) => {
          const r = run(["terraform", `-chdir=${dst}`, ...args], { env });
          if (r.code !== 0) {
            console.log((r.stdout + r.stderr).trim());
            out.push({ rule, where: root, message: `terraform ${args[0]} exit ${r.code}` });
            return false;
          }
          return true;
        };
        console.log(`terraform: ${root}`);
        // lockfile=readonly: .terraform.lock.hcl 변경은 사람이 확인한다. CI가 몰래 고친 해시로 지나가지 않게 한다.
        if (!tf(["init", "-backend=false", "-lockfile=readonly", "-input=false", "-no-color"], "terraform-init")) continue;
        tf(["validate", "-no-color"], "terraform-validate");
        if (existsSync(join(dst, "tests"))) {
          const r = run(["terraform", `-chdir=${dst}`, "test", "-no-color"], { env });
          console.log((r.stdout + r.stderr).trim());
          if (r.code !== 0) out.push({ rule: "terraform-test", where: root, message: `terraform test exit ${r.code}` });
        }
        // app new의 목록 PR 모양(app-repos.json에 이름 하나만 더하고 시험은 그대로)으로 한 번 더 돈다. 시험이 목록 이름을
        // 손으로 적어 두면 그 PR의 필수 ci가 guard 8에서 깨진다. 고치는 것은 임시 사본뿐이다.
        // 더할 이름은 목록에 없는 것으로 고른다. 이미 있는 이름을 또 넣으면 mock 응답에는 둘, toset인 기대 집합에는 하나라
        // 정상 목록이 guard 8에 걸린다.
        if (root === "infra/github") {
          const list = join(dst, "app-repos.json");
          const names: string[] = JSON.parse(readFileSync(list, "utf8"));
          let extra = "ci-app-new-probe";
          for (let i = 2; names.includes(extra); i++) extra = `ci-app-new-probe-${i}`;
          writeFileSync(list, `${JSON.stringify([...names, extra].sort(), null, 2)}\n`);
          const r = run(["terraform", `-chdir=${dst}`, "test", "-no-color"], { env });
          if (r.code !== 0) {
            console.log((r.stdout + r.stderr).trim());
            out.push({ rule: "terraform-test", where: root, message: `app-repos.json에 ${extra}를 더한 사본에서 terraform test exit ${r.code}(목록만 고친 app new PR의 ci가 이렇게 실패한다. 위 출력에서 어느 run·guard인지 본다)` });
          } else console.log(`app-repos.json에 ${extra}를 더한 사본: 통과`);
          // terraform graph는 init된 backend를 요구한다. state를 읽지 않으므로 임시 사본에서 backend 선언을 빼면 자격 없이 돈다.
          // backend 선언이 다른 파일로 옮겨지면 graph가 실패해 여기서 멈춘다.
          rmSync(join(dst, "backend.tf"), { force: true });
          const graph = run(["terraform", `-chdir=${dst}`, "graph"], { env });
          const [fence, bot] = ["github_repository_ruleset.writer_fence", "github_repository_ruleset.bot_branches"];
          // 함정: 울타리가 bot-branches보다 먼저 bot/을 비우면, bot-branches 만들기가 실패했을 때 bot/에 걸린 규칙이 없다.
          const order = graph.code === 0 ? checkApplyOrder(graph.stdout, root, fence, bot) : [{ rule: "terraform-order", where: root, message: `terraform graph exit ${graph.code}` }];
          if (graph.code !== 0) console.log((graph.stdout + graph.stderr).trim());
          else if (order.length === 0) console.log(`적용 순서: ${bot} 다음에 ${fence}`);
          out.push(...order);
        }
      }
      return out;
    },
  },
];

// 돌릴 단계를 고른다. 단계 선언이나 --only가 잘못됐으면 그 이유를 글로 돌려준다.
function selectSteps(list: Step[], only: string | undefined): Step[] | string {
  // 자식 프로세스는 단계를 이름으로 찾고 결과도 이름으로 모은다. 이름이 겹치면 첫 단계만 두 번 돌고 둘째도 통과로 보인다.
  const names = list.map((s) => s.name);
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  if (twice.length > 0) return `단계 이름이 겹친다: ${twice.join(", ")}`;
  const wanted = only ? new Set(only.split(",")) : undefined;
  const depsAt = list.findIndex((s) => s.name === NPM_DEPS);
  const early = list.filter((s, i) => s.needsDeps && i < depsAt).map((s) => s.name);
  if (depsAt < 0 || early.length > 0) return `${NPM_DEPS} 단계가 needsDeps 단계보다 앞에 있어야 한다: ${early.join(", ") || "단계 없음"}`;
  // 모르는 이름을 조용히 빼면 오타 난 단계가 돌지 않았는데 통과로 보인다.
  const unknown = [...(wanted ?? [])].filter((w) => !list.some((s) => s.name === w || s.name.split(/[ ,]/)[0] === w));
  if (unknown.length > 0) return `--only의 모르는 단계: ${unknown.join(", ")}. 단계: ${names.join(" | ")}`;
  const matched = wanted ? list.filter((s) => wanted.has(s.name) || wanted.has(s.name.split(/[ ,]/)[0])) : list;
  if (matched.length === 0) return `--only에 맞는 단계가 없다. 단계: ${names.join(" | ")}`;
  const needDeps = matched.some((s) => s.needsDeps);
  return list.filter((s) => matched.includes(s) || (s.name === NPM_DEPS && needDeps));
}

async function main(): Promise<number> {
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length) ?? (process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined);
  const selected = selectSteps(steps, only);
  if (typeof selected === "string") {
    errorLine(selected);
    return 2;
  }
  let slots: number;
  try {
    slots = workers(process.env);
  } catch (e) {
    errorLine((e as Error).message);
    return 2;
  }
  const found = new Map<string, Violation[]>();
  // npm 패키지를 받는 동안 그것을 읽는 단계가 돌면 안 된다. 나머지를 띄우기 전에 혼자 끝낸다.
  const deps = selected.find((s) => s.name === NPM_DEPS);
  if (deps) found.set(deps.name, await runStep(deps));
  let rest = selected.filter((s) => s !== deps);
  if ((found.get(NPM_DEPS) ?? []).length > 0) {
    // 받지 못한 채 돌리면 같은 원인이 "Cannot find module"로 단계마다 흩어져 보인다.
    for (const s of rest.filter((s) => s.needsDeps)) found.set(s.name, finish(s.name, [{ rule: "npm-deps", where: s.name, message: `${NPM_DEPS} 단계 실패로 건너뛰었다` }]));
    rest = rest.filter((s) => !s.needsDeps);
  }
  for (const [name, vs] of await runPlanned(rest, slots)) found.set(name, vs);

  const failed = selected.flatMap((s) => (found.get(s.name) ?? [{ rule: "ci-runner", where: s.name, message: "단계가 돌지 않았다" }]).map((v) => ({ step: s.name, v })));
  if (failed.length > 0) {
    console.log("");
    for (const f of failed) errorLine(`${f.step}: ${fmt(f.v)}`);
  }
  const end = verdict(failed.map((f) => f.v), selected.length);
  console.log(`\n${end.line}`);
  return end.code;
}

// 종료 코드와 마지막 줄. 3은 "고칠 것 없이 다시 돌린다"는 뜻이라, 다른 까닭이 하나라도 섞이면 1이다.
function verdict(failed: Violation[], ran: number): { code: number; line: string } {
  if (failed.length === 0) return { code: 0, line: `ci 통과(${ran}단계)` };
  if (failed.every((v) => v.unreachable)) return { code: 3, line: `ci 실패: ${failed.length}건. 모두 바깥에서 받지 못한 것이다. 코드 탓이 아니라 바깥 연결 실패이니 잠시 뒤 다시 돌린다(종료 3)` };
  return { code: 1, line: `ci 실패: ${failed.length}건` };
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}초`;
function finish(name: string, vs: Violation[], ms?: number): Violation[] {
  console.log(`${vs.length === 0 ? "통과" : `실패 ${vs.length}건`}: ${name}${ms === undefined ? "" : ` (${seconds(ms)})`}`);
  return vs;
}

// 이 프로세스에서 단계 하나를 돌린다.
async function runStep(s: Step): Promise<Violation[]> {
  const t0 = performance.now();
  group(s.name);
  let vs: Violation[];
  try {
    if (!("run" in s)) throw new Error("나눠 도는 단계는 한 프로세스에서 돌리지 않는다");
    vs = await s.run();
  } catch (e) {
    vs = [{ rule: "error", where: s.name, message: (e as Error).message }];
  }
  endGroup();
  return finish(s.name, vs, performance.now() - t0);
}

// 자식 프로세스에 맡기는 일(인자 --worker). steps: 차례로 돌 단계. olive: 단계 olive fixtures의 일 묶음. report: 결과를 적을 파일.
type Work = { report: string } & ({ steps: string[] } | { olive: string[] });
type StepReport = Record<string, Violation[]>;
const reports = new Map<string, string>();
function workerJob(name: string, work: { steps: string[] } | { olive: string[] }, weight: number): Job {
  const report = join(tempDir("report"), "report.json");
  reports.set(name, report);
  return { name, cmd: [process.execPath, import.meta.path, "--worker", JSON.stringify({ report, ...work } satisfies Work)], weight };
}
// 자식이 적은 결과. 자식이 0으로 끝나지 않았거나 결과를 남기지 않았으면 그 이유를 글로 돌려준다.
function readReport<T>(r: JobResult): T | string {
  const bad = badExit(r);
  if (bad) return `자식 프로세스가 ${bad}`;
  const path = reports.get(r.name);
  if (!path || !existsSync(path)) return "자식 프로세스가 결과를 남기지 않고 끝났다";
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

async function work(w: Work): Promise<number> {
  if ("olive" in w) {
    const part = checkOliveFixtures(oliveInput(), w.olive);
    writeFileSync(w.report, JSON.stringify(part));
    console.log(`일 ${part.ran.length}개, 걸린 시간(ms) ${JSON.stringify(part.ms)}`);
    return 0;
  }
  const report: StepReport = {};
  for (const name of w.steps) {
    report[name] = await runStep(steps.find((s) => s.name === name)!);
    writeFileSync(w.report, JSON.stringify(report));
  }
  return 0;
}

// 단계를 프로세스로 나눠 돌리고 단계마다의 위반을 돌려준다. 단계나 묶음이 끝날 때마다 그 출력을 한 덩어리로 낸다.
async function runPlanned(list: Step[], slots: number): Promise<Map<string, Violation[]>> {
  const found = new Map<string, Violation[]>();
  type Owner = { jobs: Job[]; done: JobResult[]; end: (results: JobResult[]) => void };
  const owners: Owner[] = [];
  const lanes = new Map<string, Step[]>();
  for (const s of list) {
    if ("split" in s) {
      const t0 = performance.now();
      let jobs: Job[];
      try {
        jobs = s.split.jobs();
        if (jobs.length === 0) throw new Error("나눈 묶음이 0개다");
      } catch (e) {
        found.set(s.name, finish(s.name, [{ rule: "error", where: s.name, message: (e as Error).message }]));
        continue;
      }
      owners.push({
        jobs,
        done: [],
        end: (results) => {
          group(s.name);
          let vs: Violation[];
          for (const r of results) console.log(`-- ${r.name}: ${badExit(r) ?? "끝"} (${seconds(r.ms)})\n${r.out.trim()}`);
          try {
            vs = s.split.merge(results);
          } catch (e) {
            vs = [{ rule: "error", where: s.name, message: (e as Error).message }];
          }
          endGroup();
          found.set(s.name, finish(s.name, vs, performance.now() - t0));
        },
      });
    } else {
      const key = s.lane ? `lane ${s.lane}` : s.name;
      lanes.set(key, [...(lanes.get(key) ?? []), s]);
    }
  }
  for (const [key, ss] of lanes) {
    const job = workerJob(key, { steps: ss.map((s) => s.name) }, ss.reduce((a, s) => a + (s.weight ?? 5), 0));
    owners.push({
      jobs: [job],
      done: [],
      end: ([r]) => {
        // 단계의 제목과 통과·실패 줄은 자식이 이미 적었다.
        console.log(r.out.trimEnd());
        for (const [name, vs] of Object.entries(stepResults(r, ss.map((s) => s.name)))) found.set(name, vs);
      },
    });
  }
  const jobs = owners.flatMap((o) => o.jobs);
  const ownerOf = new Map(owners.flatMap((o) => o.jobs.map((j) => [j.name, o] as const)));
  if (ownerOf.size !== jobs.length) throw new Error("이름이 같은 묶음이 있다");
  await runJobs(jobs, slots, (r) => {
    const o = ownerOf.get(r.name)!;
    o.done.push(r);
    if (o.done.length === o.jobs.length) o.end(o.jobs.map((j) => o.done.find((d) => d.name === j.name)!));
  });
  return found;
}

// 자식이 맡은 단계마다의 위반. 자식이 도중에 죽었으면 끝낸 단계의 결과는 살리고 나머지는 위반으로 낸다.
function stepResults(r: JobResult, names: string[]): StepReport {
  const path = reports.get(r.name);
  const got: StepReport = path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const bad = badExit(r);
  const lost = names.filter((n) => !Object.hasOwn(got, n));
  const out: StepReport = Object.fromEntries(names.map((n) => [n, got[n] ?? [{ rule: "ci-runner", where: n, message: `단계가 끝나지 않았다(자식 프로세스가 ${bad ?? "결과를 남기지 않고 끝났다"})` }]]));
  // 결과를 모두 적은 뒤에 죽은 자식도 통과로 두지 않는다.
  if (bad && lost.length === 0) out[names[names.length - 1]].push({ rule: "ci-runner", where: names[names.length - 1], message: `자식 프로세스가 ${bad}` });
  return out;
}

// stepResults와 readReport의 음성 사례, 그리고 그 결과로 정한 종료 코드와 마지막 줄(verdict).
function checkReports(): Violation[] {
  const out: Violation[] = [];
  const end = (code: number | null, signal: string | null = null): JobResult => ({ name: "시험 묶음", code, signal, out: "", ms: 1 });
  const x: Violation = { rule: "x", where: "x", message: "x" };
  const gone: Violation = { ...x, unreachable: true };
  const again = (n: number) => `ci 실패: ${n}건. 모두 바깥에서 받지 못한 것이다. 코드 탓이 아니라 바깥 연결 실패이니 잠시 뒤 다시 돌린다(종료 3)`;
  const cases: [string, StepReport | undefined, JobResult, number[], number, string][] = [
    ["모두 끝남", { a: [], b: [] }, end(0), [0, 0], 0, "ci 통과(2단계)"],
    ["단계의 위반", { a: [x], b: [] }, end(0), [1, 0], 1, "ci 실패: 1건"],
    ["결과 없음", undefined, end(0), [1, 1], 1, "ci 실패: 2건"],
    ["둘째 단계에서 죽음", { a: [] }, end(null, "SIGKILL"), [0, 1], 1, "ci 실패: 1건"],
    ["결과를 적고 죽음", { a: [], b: [] }, end(1), [0, 1], 1, "ci 실패: 1건"],
    ["두 단계가 받지 못함", { a: [gone], b: [gone] }, end(0), [1, 1], 3, again(2)],
    ["한 단계에 받지 못함과 다른 위반", { a: [x, gone], b: [] }, end(0), [2, 0], 1, "ci 실패: 2건"],
    ["받지 못한 단계와 다른 위반의 단계", { a: [gone], b: [x] }, end(0), [1, 1], 1, "ci 실패: 2건"],
    ["받지 못한 뒤 죽음", { a: [gone] }, end(null, "SIGKILL"), [1, 1], 1, "ci 실패: 2건"],
    ["글과 규칙 이름만 받지 못함", { a: [{ rule: "olive-models-fetch", where: "x", message: "코드 탓이 아니라 바깥 연결 실패다" }], b: [] }, end(0), [1, 0], 1, "ci 실패: 1건"],
  ];
  for (const [name, report, r, want, code, line] of cases) {
    const path = join(tempDir("report"), "report.json");
    if (report) writeFileSync(path, JSON.stringify(report));
    reports.set(r.name, path);
    const results = Object.values(stepResults(r, ["a", "b"]));
    const got = results.map((v) => v.length);
    if (JSON.stringify(got) !== JSON.stringify(want)) out.push({ rule: "ci-runner", where: `단계 결과: ${name}`, message: `단계마다의 위반 수가 ${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` });
    const last = verdict(results.flat(), results.length);
    if (last.code !== code || last.line !== line) out.push({ rule: "ci-runner", where: `종료 코드: ${name}`, message: `${last.code} "${last.line}"다(기대 ${code} "${line}")` });
    const whole = r.code === 0 && report !== undefined;
    if ((typeof readReport(r) !== "string") !== whole) out.push({ rule: "ci-runner", where: `묶음 결과: ${name}`, message: `결과를 ${whole ? "읽지 못했다" : "받아들였다"}` });
  }
  reports.delete("시험 묶음");
  return out;
}

// selectSteps의 시험. 이름이 겹친 단계는 --only로 골라도, 전체로 돌려도 시작하지 않는다.
function checkSelect(): Violation[] {
  const step = (name: string, vs: Violation[] = []): Step => ({ name, run: () => vs });
  const deps = step(NPM_DEPS);
  const bad = step("a", [{ rule: "x", where: "x", message: "둘째 검사의 실패" }]);
  const cases: [string, Step[], string | undefined, string[] | string][] = [
    ["고유한 이름", [deps, step("a"), step("b")], undefined, [NPM_DEPS, "a", "b"]],
    ["하나만 고름", [deps, step("a"), step("b")], "b", ["b"]],
    ["겹친 이름", [deps, step("a"), bad], undefined, "단계 이름이 겹친다: a"],
    ["겹친 이름을 고름", [deps, step("a"), bad], "a", "단계 이름이 겹친다: a"],
    ["겹치지 않은 이름을 고름", [deps, step("a"), bad, step("b")], "b", "단계 이름이 겹친다: a"],
  ];
  return cases.flatMap(([name, list, only, want]) => {
    const r = selectSteps(list, only);
    const got = typeof r === "string" ? r : r.map((s) => s.name);
    return JSON.stringify(got) === JSON.stringify(want) ? [] : [{ rule: "ci-runner", where: `단계 고르기: ${name}`, message: `${JSON.stringify(got)}다(기대 ${JSON.stringify(want)})` }];
  });
}

const workerAt = process.argv.indexOf("--worker");
process.exit(await (workerAt < 0 ? main() : work(JSON.parse(process.argv[workerAt + 1]))));
