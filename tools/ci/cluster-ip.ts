// 고정 clusterIP 겹침 검사(규칙 cluster-ip).
// 고정 clusterIP는 Service를 만들 때 잡히고, 같은 클러스터에서 이미 잡힌 주소를 달라는 Service는 만들어지지 않는다
// ("provided IP is already allocated"). 주소를 고르는 차트(platform/sandbox, platform/olive)는 저마다 스키마로 남의 주소를 막지만
// 차트끼리는 서로를 모르므로, 겹침은 한 클러스터의 렌더를 모아 봐야 보인다.
//   - 맥락: 배포 렌더는 클러스터(출처의 [<클러스터>]), 차트 ci 렌더는 그 출처 하나다(policy.ts context).
//   - k3s가 스스로 만드는 Service 주소(K3S_SERVICE_IPS)는 렌더에 없지만 모든 맥락에 있다고 본다.
//   - 지금 렌더만 보면 꺼 둔 구성 요소·스위치의 Service가 빠져, 켜는 PR이 들어갈 때까지 겹침이 숨는다. 그래서 root의 구성 요소와
//     올리브 클러스터 스위치(OLIVE_ON), 공용 값과 함께 켜야 나오는 클러스터 스위치(CLUSTER_ON)를 모두 켠 렌더도 본다.
//   - 덮음: 차트 ci 렌더에 나오는 고정 주소 Service(ns/이름)는 모두 켠 렌더의 클러스터마다 있어야 한다. 스위치 이름이 바뀌어
//     켜지지 않으면 모두 켠 렌더가 지금 렌더와 같아져, 이 대조 없이는 아무것도 덮지 못한 채 통과한다.
import { basename } from "node:path";
import { type Doc, type Violation, fmt, gitFiles, readText } from "./lib";
import { renderFill } from "./olive";
import { context, expand, id } from "./policy";
import { type RenderOptions, type RenderResult, loadValues, renderAll } from "./render";

const RULE = "cluster-ip";
// k3s 기본 서비스 대역(host/clusters/<클러스터>.env SERVICE_CIDR)의 첫 주소는 kubernetes, 열째 주소는 k3s cluster-dns 기본값이다.
const K3S_SERVICE_IPS: Record<string, string> = { "10.43.0.1": "default/kubernetes", "10.43.0.10": "kube-system/kube-dns" };
// 클러스터 값 cluster.olive에서 Service를 더 낼 수 있는 스위치를 모두 켠다. 차례 조건(platform/root/templates/cluster-check.yaml)을
// 지키는 조합이다(진단과 읽기는 workerExecutors에 그 실행기가 있어야 한다). frontDoor는 넣지 않는다: 클러스터 이름으로 막히는 값이고(cluster-check.yaml) Service를 내지 않는다.
// test는 끈다: 시험 작업은 진단과 함께 켤 수 없고 Service를 내지 않는다.
// 새 스위치가 Service를 내면 여기에 더한다. 빠뜨리면 아래 덮음 대조가 그 Service를 못 찾아 실패한다(차트 ci 렌더에 있을 때).
const OLIVE_ON = { enabled: true, pki: { enabled: true }, workerExecutors: ["diagnosis", "reader"], sessionEgress: true, session: true, sessionBody: true, sessionTarget: true, ledgerCopy: true, observationRelay: true, diagnosis: true, author: true, reviewer: true, reader: true, readerRunTokens: 200000, test: { jobs: false, frontDoor: false } };
// 구성 요소 스위치(components)와 함께 켜야 Application이 나오는 클러스터 스위치(templates/olive-o10m.yaml). 빠뜨리면 그 구성 요소가 모두 켠 렌더에서도 빠진다.
const CLUSTER_ON = { oliveO10m: { enabled: true } };
// 세션 실행기는 trustBundlePem이 없으면 차트가 렌더를 멈춘다. 값이 빈 클러스터(올리브를 켜지 않은 클러스터)만 자리 값을 넣는다.
const PLACEHOLDER_TRUST = "-----BEGIN CERTIFICATE-----\nY2ktY2x1c3Rlci1pcA==\n-----END CERTIFICATE-----\n";

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const nsName = (d: Doc) => `${d.obj.metadata?.namespace ?? d.ns ?? ""}/${d.obj.metadata?.name}`;

// Service가 요구하는 고정 IPv4 주소. None(headless)·빈 값·생략은 API 서버가 고르거나 주소가 없다.
function fixedIPs(d: Doc): string[] {
  if (d.obj?.kind !== "Service") return [];
  const spec = d.obj.spec ?? {};
  const ips = [spec.clusterIP, ...(Array.isArray(spec.clusterIPs) ? spec.clusterIPs : [])];
  return [...new Set(ips.filter((ip): ip is string => typeof ip === "string" && IPV4.test(ip)))];
}

export function checkClusterIPs(docs: Doc[]): Violation[] {
  const out: Violation[] = [];
  const byContext = new Map<string, Map<string, Set<string>>>();
  for (const d of expand(docs)) {
    for (const ip of fixedIPs(d)) {
      const ips = byContext.get(context(d.origin)) ?? new Map<string, Set<string>>();
      byContext.set(context(d.origin), ips);
      ips.set(ip, (ips.get(ip) ?? new Set()).add(id(d)));
    }
  }
  for (const [where, ips] of byContext) {
    for (const [ip, owners] of ips) {
      const list = [...owners].join(", ");
      if (K3S_SERVICE_IPS[ip]) out.push({ rule: RULE, where, message: `clusterIP ${ip}는 k3s의 ${K3S_SERVICE_IPS[ip]}가 쓴다(${list}). 그 Service는 만들어지지 않는다` });
      if (owners.size > 1) out.push({ rule: RULE, where, message: `clusterIP ${ip}를 ${list}가 함께 쓴다. 나중에 적용되는 Service는 만들어지지 않는다` });
    }
  }
  return out;
}

const clusterNames = () => gitFiles("platform/root/values-*.yaml").map((f) => basename(f, ".yaml").slice("values-".length));

// root의 구성 요소 전부와 클러스터마다 CLUSTER_ON·OLIVE_ON을 켠 렌더 옵션. 값은 덮을 뿐 저장소 파일은 바꾸지 않는다.
export function allOnOptions(): RenderOptions {
  const components = Object.fromEntries(Object.keys((loadValues(readText("platform/root/values.yaml")) as any).components ?? {}).map((k) => [k, { enabled: true }]));
  const clusterOverlay = Object.fromEntries(
    clusterNames().map((c) => {
      const trust = String((loadValues(readText(`platform/root/values-${c}.yaml`)) as any).cluster?.olive?.trustBundlePem ?? "").trim();
      return [c, { cluster: { ...CLUSTER_ON, olive: { ...OLIVE_ON, ...(trust ? {} : { trustBundlePem: PLACEHOLDER_TRUST }) } } }];
    }),
  );
  return { rootOverlay: { components }, clusterOverlay, fill: renderFill() };
}

// 지금 렌더와 모두 켠 렌더를 함께 본다. renders를 넘기면 그 렌더로 본다(자체 시험).
export function checkClusterIPRenders(renders?: { real: RenderResult; on: RenderResult }): Violation[] {
  const real = renders?.real ?? renderAll();
  const on = renders?.on ?? renderAll(allOnOptions());
  // 지금 렌더의 실패는 render 단계가 낸다. 모두 켠 렌더에서만 나는 실패는 이 검사의 입력이 없다는 뜻이라 실패로 둔다.
  const known = new Set(real.violations.map(fmt));
  const broken = on.violations.filter((v) => !known.has(fmt(v)));
  if (broken.length > 0) return broken.map((v) => ({ rule: RULE, where: v.where, message: `모두 켠 렌더가 실패해 주소를 견주지 못했다: ${v.message}` }));
  const out = checkClusterIPs(real.docs);
  const seen = new Set(out.map(fmt));
  for (const v of checkClusterIPs(on.docs)) if (!seen.has(fmt(v))) out.push({ ...v, message: `${v.message}(구성 요소·올리브 스위치를 모두 켠 렌더)` });
  const want = new Set(expand(real.docs).filter((d) => d.origin.startsWith("chart:") && fixedIPs(d).length > 0).map(nsName));
  for (const c of clusterNames()) {
    const have = new Set(expand(on.docs).filter((d) => context(d.origin) === c && fixedIPs(d).length > 0).map(nsName));
    const missing = [...want].filter((k) => !have.has(k));
    if (missing.length > 0) out.push({ rule: RULE, where: c, message: `차트 ci 렌더의 고정 주소 Service ${missing.join(", ")}가 모두 켠 렌더에 없다. 켜는 값(cluster-ip.ts OLIVE_ON, root components)이 그 Service를 켜지 못한다` });
  }
  return out;
}
