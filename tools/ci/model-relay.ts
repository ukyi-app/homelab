// 모델 API 중계 검사(올리브 O27, 설계 C.8 "남는 위험(쓰기 유출)", platform/sandbox templates/model-relay.yaml).
// 프록시는 CONNECT 이름과 SNI만 봐서, 모델 API 호스트가 프록시에 열려 있으면 작업자 안 프로세스가 자기 API 키로 같은 호스트의 저장형 API에
// 레인 자격·작업 내용을 쓸 수 있다. 그래서 모델 호출은 레인 중계를 거치고, 이 검사가 그 모양이 되돌아가지 않게 본다.
//   규칙 1(model-relay-host): 렌더한 프록시 허용 이름(domains·server_names)과 sandbox values의 허용 목록에 모델 호스트가 없다.
//   규칙 2(model-relay-secret): 레인 모델 자격 Secret(토큰·API 키를 옮기는 ExternalSecret의 대상, 중계 Secret)은 그 레인 중계에만 붙는다.
//   규칙 3(model-relay-shape): 중계 Deployment의 command·env·이미지·자격 볼륨이 고정본과 같다. 받은 자격을 넘기는 스위치나 프록시 env를
//     더하면 env 집합이 달라져 걸린다. 이미지와 허용 모델은 같은 렌더의 그 레인 작업자와 같아야 한다(한 원천).
// 중계 동작(헤더 덮어쓰기, 경로·본문 거절)은 봇 저장소 시험이 본다. 여기서는 그 동작을 바꿀 설정 자리가 생기지 않았는지만 본다.
import { basename } from "node:path";
import { type Doc, type ModelRelayLane, type Violation, MODEL_RELAY_LANES, MODEL_RELAY_NS, gitFiles, modelRelayOf, modelRelayWorkerLane, parseAll, podObjectRefs, readText } from "./lib";
import { WORKLOAD_KINDS, context, expand, id, podSpec } from "./policy";

// 모델 API 호스트. 중계 업스트림은 봇 코드에 고정이다.
export const MODEL_HOST = "api.anthropic.com";
// 중계 고정본. platform/sandbox/templates/model-relay.yaml과 같은 PR에서 바꾼다.
const RELAY_CONTAINER = "relay";
const RELAY_COMMAND = ["node", "dist/src/model-relay-main.js"];
const RELAY_DIR = "/run/model-relay-credential";
const RELAY_ENV = ["MODEL_RELAY_CREDENTIAL_DIR", "MODEL_RELAY_LANE", "MODEL_RELAY_MODELS"];
const SANDBOX_VALUES = "platform/sandbox/values.yaml";

const nsOf = (d: Doc) => d.obj.metadata?.namespace ?? d.ns;

// 허용 이름이 모델 호스트를 덮는지. Envoy domains는 host:port, 앞 *는 접미 와일드카드다. 앞 점은 schema가 막지만 같은 뜻으로 본다.
function covers(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const n = name.toLowerCase().replace(/:\d+$/, "");
  if (n === MODEL_HOST || n === "*") return true;
  if (n.startsWith("*")) return MODEL_HOST.endsWith(n.slice(1));
  return n.startsWith(".") && MODEL_HOST.endsWith(n);
}

// 규칙 1: sandbox values(또는 그 모양의 fixture)의 두 목록.
export function checkModelHostValues(values: any, where: string): Violation[] {
  const out: Violation[] = [];
  const lists: [string, unknown][] = [["proxy.allowedDomains", values?.proxy?.allowedDomains], ["worker.profile.egressHosts", values?.worker?.profile?.egressHosts]];
  for (const [key, list] of lists) {
    for (const n of Array.isArray(list) ? list : []) {
      if (covers(n)) out.push({ rule: "model-relay-host", where, message: `${key}에 모델 호스트(${n})가 있다. 모델 호출은 레인 중계로만 간다` });
    }
  }
  return out;
}

// 규칙 1: 렌더한 egress-proxy ConfigMap의 envoy.yaml. 허용으로 가는 virtual host의 domains와 sni_gate의 server_names를 본다.
function checkProxyConfig(d: Doc): Violation[] {
  const out: Violation[] = [];
  const bad = (n: string, where: string) => out.push({ rule: "model-relay-host", where: id(d), message: `프록시 ${where}에 모델 호스트(${n})가 있다. 모델 호출은 레인 중계로만 간다` });
  const raw = d.obj.data?.["envoy.yaml"];
  let cfg: any;
  try {
    cfg = typeof raw === "string" ? Bun.YAML.parse(raw) : undefined;
  } catch {
    cfg = undefined;
  }
  if (!cfg || typeof cfg !== "object") {
    out.push({ rule: "model-relay-host", where: id(d), message: "envoy.yaml을 읽지 못해 허용 이름을 판정하지 못한다" });
    return out;
  }
  for (const l of cfg.static_resources?.listeners ?? []) {
    for (const ch of l?.filter_chains ?? []) {
      for (const n of ch?.filter_chain_match?.server_names ?? []) if (covers(n)) bad(n, "server_names");
      for (const f of ch?.filters ?? []) {
        for (const vh of f?.typed_config?.route_config?.virtual_hosts ?? []) {
          // 모든 route가 direct_response인 virtual host(거부)는 허용 이름이 아니다.
          const routes: any[] = vh?.routes ?? [];
          if (routes.length > 0 && routes.every((r) => r?.direct_response !== undefined)) continue;
          for (const n of vh?.domains ?? []) if (covers(n)) bad(n, "domains");
        }
      }
    }
  }
  return out;
}

// sandbox values가 정한 레인별 원격 자격 키(토큰·API 키). 레인 자격 Secret을 원격 키로 가린다.
function laneRemoteKeys(values: any): Record<ModelRelayLane["lane"], Set<string>> {
  const p = values?.worker?.profile ?? {};
  const t = values?.task ?? {};
  return {
    chat: new Set([p.credentialKey, p.methods?.apiKey].filter((k): k is string => typeof k === "string")),
    task: new Set([t.remoteCredentialKey, t.remoteApiKey].filter((k): k is string => typeof k === "string")),
  };
}

// 규칙 2. 같은 렌더 맥락의 sandbox 문서를 함께 본다.
function checkSecrets(docs: Doc[], values: any): Violation[] {
  const out: Violation[] = [];
  const keys = laneRemoteKeys(values);
  // 맥락 → Secret 이름 → 그 Secret이 든 레인 자격의 레인들.
  const lanesOf = new Map<string, Map<string, Set<string>>>();
  const put = (ctx: string, secret: string, lane: string) => {
    const m = lanesOf.get(ctx) ?? new Map<string, Set<string>>();
    m.set(secret, (m.get(secret) ?? new Set<string>()).add(lane));
    lanesOf.set(ctx, m);
  };
  for (const d of docs) {
    if (nsOf(d) !== MODEL_RELAY_NS) continue;
    const ctx = context(d.origin);
    for (const l of MODEL_RELAY_LANES) put(ctx, l.secret, l.lane);
    if (d.obj.kind !== "ExternalSecret") continue;
    const target = d.obj.spec?.target?.name ?? d.obj.metadata?.name;
    for (const item of d.obj.spec?.data ?? []) {
      for (const l of MODEL_RELAY_LANES) if (keys[l.lane].has(item?.remoteRef?.key)) put(ctx, String(target), l.lane);
    }
  }
  for (const d of docs) {
    if (!WORKLOAD_KINDS.has(d.obj.kind) || nsOf(d) !== MODEL_RELAY_NS) continue;
    const held = lanesOf.get(context(d.origin)) ?? new Map<string, Set<string>>();
    const relay = modelRelayOf(d);
    const secrets = [...new Set(podObjectRefs(podSpec(d.obj)).filter((r) => r.kind === "Secret").map((r) => r.name))];
    for (const s of secrets) {
      for (const lane of held.get(s) ?? []) {
        if (!relay) out.push({ rule: "model-relay-secret", where: id(d), message: `레인 ${lane} 모델 자격 Secret ${s}이 중계 밖 워크로드에 붙는다` });
        else if (relay.lane !== lane) out.push({ rule: "model-relay-secret", where: id(d), message: `중계 ${relay.name}가 다른 레인(${lane})의 모델 자격 Secret ${s}을 붙인다` });
      }
    }
  }
  return out;
}

// 규칙 3. 중계 Deployment마다 고정본, 같은 맥락의 그 레인 작업자와 이미지·모델 대조.
function checkShape(docs: Doc[]): Violation[] {
  const out: Violation[] = [];
  const workers = new Map<string, Doc>();
  for (const d of docs) {
    const lane = modelRelayWorkerLane(d);
    if (lane) workers.set(`${context(d.origin)} ${lane.lane}`, d);
  }
  for (const d of docs) {
    const lane = modelRelayOf(d);
    if (!lane) continue;
    const bad = (message: string) => out.push({ rule: "model-relay-shape", where: id(d), message: `중계 고정본: ${message}` });
    const spec = podSpec(d.obj) ?? {};
    const labels = { app: lane.name };
    if (JSON.stringify(d.obj.spec?.selector?.matchLabels) !== JSON.stringify(labels) || JSON.stringify(d.obj.spec?.template?.metadata?.labels) !== JSON.stringify(labels)) {
      bad(`파드 라벨·selector가 정확히 app: ${lane.name}가 아니다`);
    }
    const containers: any[] = spec.containers ?? [];
    if ((spec.initContainers ?? []).length || (spec.ephemeralContainers ?? []).length || containers.length !== 1 || containers[0]?.name !== RELAY_CONTAINER) {
      bad(`컨테이너는 ${RELAY_CONTAINER} 하나다(init·사이드카 없음)`);
      continue;
    }
    const c = containers[0];
    const same = (a: unknown, b: unknown[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
    if (!same(c.command, RELAY_COMMAND) || c.args !== undefined || c.workingDir !== undefined) bad(`command가 ${RELAY_COMMAND.join(" ")}가 아니거나 args·workingDir가 있다`);
    const env: any[] = Array.isArray(c.env) ? c.env : [];
    const names = env.map((e) => e?.name);
    const plain = env.every((e) => typeof e?.value === "string" && e.valueFrom === undefined);
    if (c.envFrom !== undefined || !plain || [...names].sort().join(",") !== RELAY_ENV.join(",")) bad(`env는 ${RELAY_ENV.join("·")} 셋의 글자 값뿐이다(지금 ${names.join(", ")}${c.envFrom !== undefined ? ", envFrom" : ""})`);
    const envOf = (n: string) => env.find((e) => e?.name === n)?.value;
    if (envOf("MODEL_RELAY_LANE") !== lane.lane) bad(`MODEL_RELAY_LANE이 ${lane.lane}가 아니다(${envOf("MODEL_RELAY_LANE")})`);
    if (envOf("MODEL_RELAY_CREDENTIAL_DIR") !== RELAY_DIR) bad(`MODEL_RELAY_CREDENTIAL_DIR가 ${RELAY_DIR}가 아니다`);
    const mount = (c.volumeMounts ?? []).find((m: any) => m?.mountPath === RELAY_DIR);
    const vol = (spec.volumes ?? []).find((v: any) => v?.name === mount?.name);
    if (!mount || mount.readOnly !== true || mount.subPath !== undefined || vol?.secret?.secretName !== lane.secret) bad(`${RELAY_DIR}는 Secret ${lane.secret}의 읽기 전용 볼륨이어야 한다`);
    const w = workers.get(`${context(d.origin)} ${lane.lane}`);
    const wc = (podSpec(w?.obj ?? {})?.containers ?? []).find((x: any) => x?.name === "worker");
    if (!wc) {
      bad(`같은 렌더 맥락에 레인 작업자 ${lane.worker}가 없다(이미지·모델을 대조할 원천)`);
      continue;
    }
    if (c.image !== wc.image) bad(`이미지 ${c.image}가 레인 작업자 ${lane.worker}의 이미지 ${wc.image}와 다르다`);
    const model = (wc.env ?? []).find((e: any) => e?.name === "WORKER_MODEL")?.value;
    if (envOf("MODEL_RELAY_MODELS") !== model) bad(`MODEL_RELAY_MODELS ${envOf("MODEL_RELAY_MODELS")}가 레인 작업자 WORKER_MODEL ${model}와 다르다`);
  }
  return out;
}

export function checkModelRelay(docs: Doc[], values: any = Bun.YAML.parse(readText(SANDBOX_VALUES))): Violation[] {
  docs = expand(docs);
  const out: Violation[] = [];
  for (const d of docs) {
    if (d.obj.kind === "ConfigMap" && nsOf(d) === "egress" && d.obj.metadata?.name === "egress-proxy") out.push(...checkProxyConfig(d));
  }
  out.push(...checkSecrets(docs, values), ...checkShape(docs));
  return out;
}

// ci 단계 model relay: 저장소 values, 렌더, fixture(tools/ci/fixtures/model-relay/). fixture 머리 주석:
//   # expect: pass 또는 fail, 음성이면 # rule:(규칙 이름)과 # match:(메시지 일부). # input: values면 본문이 sandbox values 모양이다.
// 음성은 기대한 규칙·문구만 나야 한다. 다른 위반이 섞이면 대상 검사가 사라져도 초록으로 남는다. 규칙마다 음성이 하나 이상이다.
export const MODEL_RELAY_RULES = ["model-relay-host", "model-relay-secret", "model-relay-shape"] as const;
const FIXTURE_DIR = "tools/ci/fixtures/model-relay";
const header = (text: string, key: string) => text.match(new RegExp(`^# ${key}: (.+)$`, "m"))?.[1].trim();

export function checkModelRelayFixtures(): Violation[] {
  const out: Violation[] = [];
  const v = (where: string, message: string) => out.push({ rule: "fixture", where, message });
  const covered = new Set<string>();
  let controls = 0;
  for (const f of gitFiles(`${FIXTURE_DIR}/*.yaml`)) {
    const text = readText(f);
    const expect = header(text, "expect");
    const rule = header(text, "rule");
    const match = header(text, "match");
    if ((expect !== "pass" && expect !== "fail") || (expect === "fail" && (!rule || !match || !(MODEL_RELAY_RULES as readonly string[]).includes(rule)))) {
      v(f, `머리 주석 # expect:(pass|fail), 음성이면 # rule:(${MODEL_RELAY_RULES.join("|")})과 # match:(메시지 일부)가 필요하다`);
      continue;
    }
    const got = header(text, "input") === "values"
      ? checkModelHostValues(Bun.YAML.parse(text), f)
      : checkModelRelay(parseAll(text).map((obj) => ({ origin: `fixture:${basename(f)}`, obj })));
    if (expect === "pass") {
      controls++;
      if (got.length) v(f, `대조군이 걸렸다: ${got.map((g) => `[${g.rule}] ${g.message}`).join("; ")}`);
      continue;
    }
    covered.add(rule!);
    if (!got.some((g) => g.rule === rule && g.message.includes(match!))) v(f, `${rule}(${match})가 걸리지 않았다`);
    const other = got.filter((g) => g.rule !== rule || !g.message.includes(match!));
    if (other.length) v(f, `기대하지 않은 위반: ${other.map((g) => `[${g.rule}] ${g.message}`).join("; ")}`);
  }
  if (controls === 0) v(FIXTURE_DIR, "대조군(# expect: pass)이 없다");
  for (const r of MODEL_RELAY_RULES) if (!covered.has(r)) v(FIXTURE_DIR, `규칙 ${r}의 음성 fixture가 없다`);
  console.log(`model relay fixture ${gitFiles(`${FIXTURE_DIR}/*.yaml`).length}개`);
  return out;
}
