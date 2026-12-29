// 클러스터 유실 + Infisical 장애(설계 C.6.4, restore.md 3.1 U40)에서 손으로 만드는 Secret의 지도와 조립.
// 지도는 복구 스위치를 켠 Git 렌더의 ExternalSecret에서 만들고(값 없음), 조립은 그 지도와 암호화 내보내기의 값으로
// ESO가 만들었을 것과 같은 Secret을 낸다. ESO 동작의 근거는 v2.15.0 pkg/controllers/externalsecret/
// externalsecret_controller_template.go ApplyTemplate(61~142행)과 runtime/template/v2/template.go execute(229~251행)다.
// 여기서 재현하지 못하는 모양은 지도 단계에서 멈춘다. ci 단계 "hand secrets"가 렌더의 모든 클러스터로 지도를 만들어 보고,
// tools/ci/fixtures/hand-secrets/의 대조군·음성 사례로 조립을 본다.
//
// 진입점(런북 블록이 부른다. 저장소 뿌리에서):
//   bun tools/ci/hand-secrets.ts map <클러스터>                         지도 JSON을 stdout으로
//   bun tools/ci/hand-secrets.ts secrets <지도> <project> <env> [canary]  stdin의 내보내기 JSON → Secret List JSON
// secrets는 값을 다룬다. 오류 문구에는 경로·이름만 넣고, 그 밖의 예외(JSON 해석 등)는 값 조각을 담을 수 있어 문구를 버린다.
import { type Doc, type Violation, gitFiles, readText } from "./lib";
import { renderAll } from "./render";
import { offTargets } from "./switch";

export type Part = { text: string } | { path: string; encode: "none" | "urlquery" };
export type HandEntry = {
  ns: string;
  target: string;
  es: string;
  creationPolicy: "Owner" | "Merge";
  // Owner만 있다. Merge 대상(이미 있는 Secret)은 type·라벨·주석을 건드리지 않는다.
  type?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  // Secret 키 → 값 조각. 조각을 이어 붙인 것이 그 키의 값이다.
  data: Record<string, Part[]>;
};
export type MapProblem = { rule: string; where: string; message: string };

export class HandError extends Error {}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const URLQUERY_SUFFIX = ' | urlquery | replace "+" "%20"';

function isObj(x: unknown): x is Record<string, any> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function stringMap(x: unknown): Record<string, string> | undefined {
  if (x === undefined) return undefined;
  if (!isObj(x) || Object.values(x).some((v) => typeof v !== "string")) return undefined;
  return x as Record<string, string>;
}

// template.data 값 하나를 조각으로 나눈다. Go text/template 전체를 해석하지 않고, 공유 차트가 쓰는 두 꼴만 받는다:
// "{{ .<키> }}"와 "{{ .<키> | urlquery | replace \"+\" \"%20\" }}"(platform/charts/app·app-data). 그 밖의 액션은 거절한다.
// 차트가 다른 꼴을 쓰면 ci 단계 hand secrets가 실제 렌더로 지도를 만들다 실패한다.
// 액션 밖 글자는 Go 템플릿이 그대로 낸다.
export function templateParts(value: string, refs: Map<string, string>): Part[] | string {
  const parts: Part[] = [];
  let rest = value;
  while (rest.length > 0) {
    const open = rest.indexOf("{{");
    const close = rest.indexOf("}}");
    if (open < 0) {
      if (close >= 0) return "액션 밖에 '}}'가 있다";
      parts.push({ text: rest });
      break;
    }
    if (close >= 0 && close < open) return "액션 밖에 '}}'가 있다";
    if (open > 0) parts.push({ text: rest.slice(0, open) });
    const end = rest.indexOf("}}", open + 2);
    if (end < 0) return "닫히지 않은 액션이 있다";
    const inner = rest.slice(open + 2, end);
    if (!inner.startsWith(" ") || !inner.endsWith(" ") || inner.startsWith(" -") || inner.endsWith("- ")) return `받지 않는 액션: {{${inner}}}`;
    const expr = inner.slice(1, -1);
    const encode = expr.endsWith(URLQUERY_SUFFIX) ? "urlquery" : "none";
    const field = encode === "urlquery" ? expr.slice(0, -URLQUERY_SUFFIX.length) : expr;
    const key = field.startsWith(".") ? field.slice(1) : "";
    if (!IDENT.test(key)) return `받지 않는 액션: {{${inner}}}`;
    const path = refs.get(key);
    // ESO는 missingkey=error로 실행한다(v2 template.go 236행). 없는 키는 ESO에서도 동기화 실패다.
    if (path === undefined) return `템플릿이 spec.data에 없는 키 ${key}를 읽는다`;
    parts.push({ path, encode });
    rest = rest.slice(end + 2);
  }
  return parts;
}

// 렌더 문서에서 한 클러스터의 지도를 만든다. 렌더 출처가 "[<클러스터>]"를 담은 문서만 본다(render.ts의 출처 이름).
export function handSecretMap(docs: Doc[], cluster: string): { entries: HandEntry[]; problems: MapProblem[] } {
  const mine = docs.filter((d) => d.origin.includes(`[${cluster}]`));
  const problems: MapProblem[] = [];
  const bad = (rule: string, where: string, message: string) => problems.push({ rule, where, message });
  const storePath = new Map<string, string>();
  for (const d of mine.filter((d) => d.obj?.kind === "ClusterSecretStore")) {
    const p = d.obj.spec?.provider?.infisical?.secretsScope?.secretsPath;
    if (typeof p === "string") storePath.set(d.obj.metadata?.name, p);
  }
  const entries: HandEntry[] = [];
  for (const d of mine.filter((d) => d.obj?.kind === "ExternalSecret")) {
    const s = d.obj.spec ?? {};
    const ns = d.obj.metadata?.namespace ?? d.ns;
    const es = d.obj.metadata?.name;
    const where = `${ns}/${es}`;
    const target = s.target?.name ?? es;
    const t = s.target?.template;
    const policy = s.target?.creationPolicy ?? "Owner";
    if (typeof ns !== "string" || typeof es !== "string") {
      bad("shape", where, "이름이나 ns를 모른다");
      continue;
    }
    if (s.secretStoreRef?.kind !== "ClusterSecretStore") {
      bad("store", where, `ClusterSecretStore가 아닌 store다: ${s.secretStoreRef?.kind}`);
      continue;
    }
    const base = storePath.get(s.secretStoreRef?.name);
    if (base === undefined) {
      bad("store", where, `store 경로 모름: ${s.secretStoreRef?.name}`);
      continue;
    }
    if (s.dataFrom?.length || t?.templateFrom?.length) {
      bad("source", where, "dataFrom·templateFrom은 손으로 같은 키를 정할 수 없다");
      continue;
    }
    if (policy !== "Owner" && policy !== "Merge") {
      bad("policy", where, `creationPolicy ${policy}는 다루지 않는다`);
      continue;
    }
    // immutable이면 ESO가 기존 Secret을 넘겨받지 못한다(restore.md 3.1 6) 근거).
    if (s.target?.immutable) {
      bad("policy", where, "target.immutable이면 손 Secret을 넘겨받지 못한다");
      continue;
    }
    const refs = new Map<string, string>();
    let refBad = "";
    for (const x of Array.isArray(s.data) ? s.data : []) {
      const r = x?.remoteRef;
      const extra = isObj(r) ? Object.keys(r).filter((k) => k !== "key") : ["remoteRef"];
      if (typeof x?.secretKey !== "string" || typeof r?.key !== "string" || extra.length || x.sourceRef) {
        refBad = `data 항목 ${x?.secretKey}: remoteRef.key 하나만 받는다(${extra.join(", ") || "sourceRef"})`;
        break;
      }
      // ESO는 /로 시작하는 키에 secretsPath를 붙이지 않는다(v2.15.0 providers/v1/infisical/client.go).
      refs.set(x.secretKey, r.key.startsWith("/") ? r.key : `${base}/${r.key}`);
    }
    if (refBad) {
      bad("remote-ref", where, refBad);
      continue;
    }
    if (refs.size === 0) {
      bad("shape", where, "spec.data가 비었다");
      continue;
    }
    if (t !== undefined && t.engineVersion !== "v2") {
      bad("template", where, `template.engineVersion ${t?.engineVersion}는 다루지 않는다(v2만)`);
      continue;
    }
    const tData = t?.data === undefined ? undefined : stringMap(t.data);
    const labels = stringMap(t?.metadata?.labels);
    const annotations = stringMap(t?.metadata?.annotations);
    const metaExtra = isObj(t?.metadata) ? Object.keys(t.metadata).filter((k) => k !== "labels" && k !== "annotations") : [];
    if ((t?.data !== undefined && !tData) || (t?.metadata?.labels !== undefined && !labels) || (t?.metadata?.annotations !== undefined && !annotations) || metaExtra.length) {
      bad("template", where, `template.data·metadata는 문자열 맵(labels·annotations)만 받는다${metaExtra.length ? `: ${metaExtra.join(", ")}` : ""}`);
      continue;
    }
    const raw: Record<string, Part[]> = Object.fromEntries([...refs].map(([k, path]) => [k, [{ path, encode: "none" as const }]]));
    let data: Record<string, Part[]> = raw;
    const hasTemplateData = !!tData && Object.keys(tData).length > 0;
    if (hasTemplateData) {
      const built: Record<string, Part[]> = {};
      let tplBad = "";
      for (const [k, v] of Object.entries(tData!)) {
        const p = templateParts(v, refs);
        if (typeof p === "string") {
          tplBad = `template.data.${k}: ${p}`;
          break;
        }
        built[k] = p;
      }
      if (tplBad) {
        bad("template-expr", where, tplBad);
        continue;
      }
      // ApplyTemplate 96~100행: mergePolicy Merge면 원래 키도 남고 template 키가 이긴다. Replace면 template 키만이다.
      data = t.mergePolicy === "Merge" ? { ...raw, ...built } : built;
    }
    if (policy === "Merge" && (hasTemplateData || t?.type || labels || annotations)) {
      // Merge 대상은 이미 있는 Secret(argocd-secret)이라 그 type·라벨을 바꾸는 손 절차를 두지 않는다.
      bad("merge-template", where, "Merge 대상의 template.data·type·metadata는 다루지 않는다");
      continue;
    }
    const e: HandEntry = { ns, target, es, creationPolicy: policy, data };
    if (policy === "Owner") {
      // ApplyTemplate 91~94행: template.type이 없으면 새 Secret은 기본 type(Opaque)이다. type은 바꿀 수 없는 필드라
      // 손 Secret의 type이 다르면 ESO가 넘겨받을 때 갱신이 거절된다.
      e.type = typeof t?.type === "string" && t.type ? t.type : "Opaque";
      if (labels && Object.keys(labels).length) e.labels = labels;
      if (annotations && Object.keys(annotations).length) e.annotations = annotations;
    }
    entries.push(e);
  }
  entries.sort((a, b) => `${a.ns}/${a.target}`.localeCompare(`${b.ns}/${b.target}`));
  const seen = new Set<string>();
  for (const e of entries) {
    const id = `${e.ns}/${e.target}`;
    if (seen.has(id)) bad("shape", id, "같은 대상 Secret을 ExternalSecret 둘이 만든다");
    seen.add(id);
  }
  return { entries, problems };
}

// Go text/template의 urlquery(url.QueryEscape) 뒤 replace "+" "%20"과 같은 결과. 바이트마다 영숫자와 -_.~만 그대로 두고
// 나머지는 %XX(대문자)다. QueryEscape는 공백을 +로 내는데 바로 %20으로 바꾸고, 원래 +는 %2B라 바뀌지 않는다.
export function urlqueryPct20(s: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    const unreserved = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x2d || b === 0x5f || b === 0x2e || b === 0x7e;
    out += unreserved ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export type ExportFile = { project: string; env: string; secrets: Record<string, string> };

// 지도와 내보내기로 kubectl apply에 넣을 Secret List를 만든다. canary가 있으면 ns sandbox 항목 중 CLAUDE_CODE_OAUTH_TOKEN을
// 든 것(레인 모델 중계 자격)의 그 키만 그 값으로 바꾼다(VM 시험, restore.md 3.1 4)). 방식 표시만 든 작업자 항목은 그대로 둔다.
// 키를 더하지 않는다(스냅숏이 keys!=map이 된다). 바꿀 항목이 하나도 없으면 canary를 넣을 자리가 없어 멈춘다.
export function buildHandSecrets(map: HandEntry[], exp: ExportFile, want: { project: string; env: string; canary?: string }): object {
  if (exp?.project !== want.project || exp?.env !== want.env) throw new HandError("wrong export: 내보내기의 project·env가 이 클러스터 것이 아니다");
  if (!isObj(exp.secrets)) throw new HandError("내보내기에 secrets가 없다");
  const value = (path: string): string => {
    const v = exp.secrets[path];
    if (typeof v !== "string") throw new HandError(`missing: ${path}`);
    return v;
  };
  let canaries = 0;
  const items = map.map((e) => {
    const stringData: Record<string, string> = {};
    for (const [k, parts] of Object.entries(e.data)) {
      stringData[k] = parts.map((p) => ("text" in p ? p.text : p.encode === "urlquery" ? urlqueryPct20(value(p.path)) : value(p.path))).join("");
    }
    if (want.canary && e.ns === "sandbox" && "CLAUDE_CODE_OAUTH_TOKEN" in stringData) {
      stringData.CLAUDE_CODE_OAUTH_TOKEN = want.canary;
      canaries++;
    }
    const metadata: Record<string, unknown> = { name: e.target, namespace: e.ns };
    if (e.labels) metadata.labels = e.labels;
    if (e.annotations) metadata.annotations = e.annotations;
    return { apiVersion: "v1", kind: "Secret", metadata, ...(e.type ? { type: e.type } : {}), stringData };
  });
  if (want.canary && canaries === 0) throw new HandError("canary 자리 없음: sandbox에 CLAUDE_CODE_OAUTH_TOKEN을 든 항목이 없다");
  return { apiVersion: "v1", kind: "List", items };
}

// ci 단계 hand secrets. (1) 렌더의 클러스터마다 지도를 만들 수 있는지, (2) 지도 대상이 끌 때 빠지는 것(tools/ci/switch.ts
// offTargets)에서 Store를 뺀 목록과 같은지, (3) fixture(tools/ci/fixtures/hand-secrets/)의 대조군 조립 결과가 글자로 적은
// 기대값과 같고, 음성 사례마다 기대한 규칙 하나만 걸리는지 본다.
export const HAND_RULES = ["store", "source", "policy", "remote-ref", "template", "template-expr", "merge-template", "shape"] as const;
const FIXTURE_DIR = "tools/ci/fixtures/hand-secrets";

function fixtureDocs(file: string, fx: any): Doc[] {
  return (Array.isArray(fx?.docs) ? fx.docs : []).map((obj: any) => ({ origin: `fixture[fx]:${file}`, obj }));
}

export function checkHandSecretFixtures(): Violation[] {
  const out: Violation[] = [];
  const v = (where: string, message: string) => out.push({ rule: "fixture", where, message });
  const files = gitFiles(`${FIXTURE_DIR}/*.yaml`);
  const covered = new Set<string>();
  let controls = 0;
  for (const f of files) {
    const fx = Bun.YAML.parse(readText(f)) as any;
    const { entries, problems } = handSecretMap(fixtureDocs(f, fx), "fx");
    if (fx?.expect?.rule) {
      // 규칙·대상과 그 거부만 내는 문구(match)까지 본다. 같은 규칙의 다른 거부가 대신 걸려도 통과하지 않게.
      const got = problems.map((p) => `${p.rule} ${p.where}`);
      const want = `${fx.expect.rule} ${fx.expect.where}`;
      if (typeof fx.expect.match !== "string" || !fx.expect.match) v(f, "expect.match(기대 거부 문구 일부)가 필요하다");
      else if (got.length !== 1 || got[0] !== want || !problems[0].message.includes(fx.expect.match))
        v(f, `기대한 위반 하나(${want}: ${fx.expect.match})가 아니다: ${problems.map((p) => `${p.rule} ${p.where}: ${p.message}`).join("; ") || "없음"}`);
      else covered.add(fx.expect.rule);
      continue;
    }
    if (!fx?.expect?.secrets) {
      v(f, "expect.rule(음성 사례) 또는 expect.secrets(대조군)가 필요하다");
      continue;
    }
    controls++;
    if (problems.length) {
      v(f, `대조군에서 위반이 났다: ${problems.map((p) => `${p.rule} ${p.where}: ${p.message}`).join("; ")}`);
      continue;
    }
    const got = buildHandSecrets(entries, fx.export, { project: fx.export?.project, env: fx.export?.env, canary: fx.canary });
    if (JSON.stringify(got) !== JSON.stringify(fx.expect.secrets)) v(f, `조립 결과가 기대와 다르다:\n받음 ${JSON.stringify(got)}\n기대 ${JSON.stringify(fx.expect.secrets)}`);
    // 조립 거절: 내보내기에 경로가 없으면, 다른 프로젝트 내보내기면 멈추고 문구에는 경로만 있다.
    const drop = Object.keys(fx.export.secrets)[0];
    const missing = { ...fx.export, secrets: Object.fromEntries(Object.entries(fx.export.secrets).filter(([k]) => k !== drop)) };
    for (const [name, exp, want] of [
      ["경로 없음", missing, `missing: ${drop}`],
      ["다른 내보내기", { ...fx.export, project: "other" }, "wrong export: 내보내기의 project·env가 이 클러스터 것이 아니다"],
    ] as const) {
      try {
        buildHandSecrets(entries, exp, { project: fx.export.project, env: fx.export.env });
        v(f, `${name}인데 조립이 멈추지 않았다`);
      } catch (e) {
        if (!(e instanceof HandError) || e.message !== want) v(f, `${name}: 기대한 거절(${want})이 아니다: ${(e as Error).message}`);
      }
    }
  }
  if (controls !== 1) v(FIXTURE_DIR, `대조군이 하나가 아니다: ${controls}개`);
  for (const r of HAND_RULES) if (!covered.has(r)) v(FIXTURE_DIR, `규칙 ${r}의 음성 fixture가 없다`);
  console.log(`hand secrets fixture ${files.length}개(대조군 ${controls})`);
  return out;
}

export function checkHandSecrets(): Violation[] {
  const out: Violation[] = [];
  const on = renderAll({ rootOverlay: { cluster: { restore: { externalSecrets: true } } } });
  for (const x of on.violations) out.push({ rule: "hand-secrets", where: `켬:${x.where}`, message: x.message });
  for (const c of clusters()) {
    const { entries, problems } = handSecretMap(on.docs, c);
    for (const p of problems)
      out.push({ rule: "hand-secrets", where: `${p.where}[${c}]`, message: `restore.md 3.1 손 Secret으로 같은 결과를 만들 수 없다(${p.rule}): ${p.message}. 차트를 바꾸거나 tools/ci/hand-secrets.ts에 그 ESO 동작을 더한다` });
    const mapped = entries.map((e) => `${e.ns}/${e.target}`).sort();
    const off = offTargets(on.docs, c).filter((t) => !t.startsWith("Store "));
    if (JSON.stringify(mapped) !== JSON.stringify(off)) out.push({ rule: "hand-secrets", where: `[${c}]`, message: `손 Secret 지도와 끌 때 빠지는 것이 다르다: 지도에만 ${mapped.filter((t) => !off.includes(t)).join(", ") || "없음"}, 끌 때만 ${off.filter((t) => !mapped.includes(t)).join(", ") || "없음"}` });
    if (entries.length === 0) out.push({ rule: "hand-secrets", where: `[${c}]`, message: "지도가 비었다(검사가 아무것도 보지 않는다)" });
    const paths = new Set(entries.flatMap((e) => Object.values(e.data).flat().flatMap((p) => ("path" in p ? [p.path] : []))));
    console.log(`손 Secret[${c}] ${entries.length}개(Owner ${entries.filter((e) => e.creationPolicy === "Owner").length}, Merge ${entries.filter((e) => e.creationPolicy === "Merge").length}), 키 ${entries.reduce((n, e) => n + Object.keys(e.data).length, 0)}개, 내보내기 경로 ${paths.size}개: ${mapped.join(", ")}`);
  }
  return [...out, ...checkHandSecretFixtures()];
}

const USAGE = "사용법: bun tools/ci/hand-secrets.ts map <클러스터> | secrets <지도 파일> <project> <env> [canary]";
const NAME = /^[a-z0-9][a-z0-9-]*$/;

function clusters(): string[] {
  return gitFiles("platform/root/values-*.yaml").map((f) => f.replace(/^platform\/root\/values-/, "").replace(/\.yaml$/, ""));
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (cmd === "map" && args.length === 1 && clusters().includes(args[0])) {
    const r = renderAll({ rootOverlay: { cluster: { restore: { externalSecrets: true } } } });
    if (r.violations.length) {
      console.error(`렌더 위반 ${r.violations.length}개(bun run ci --only render로 본다)`);
      return 1;
    }
    const { entries, problems } = handSecretMap(r.docs, args[0]);
    for (const p of problems) console.error(`손으로 같은 결과를 만들 수 없는 모양: ${p.where}: ${p.message}`);
    if (problems.length) return 1;
    if (entries.length === 0) {
      console.error("지도가 비었다(렌더에 이 클러스터의 ExternalSecret이 없다)");
      return 1;
    }
    console.log(JSON.stringify(entries, null, 2));
    return 0;
  }
  // canary는 작업자가 받는 토큰 모양(공백 없는 인쇄 가능한 ASCII 16~8192자)만 받는다. 틀리면 VM 작업자가 credential_invalid로 멈춘다.
  if (cmd === "secrets" && (args.length === 3 || args.length === 4) && NAME.test(args[1]) && NAME.test(args[2]) && (args[3] === undefined || /^[\x21-\x7e]{16,8192}$/.test(args[3]))) {
    let map: HandEntry[];
    let exp: ExportFile;
    try {
      map = JSON.parse(await Bun.file(args[0]).text());
    } catch {
      console.error("지도를 읽지 못했다");
      return 1;
    }
    try {
      exp = JSON.parse(await new Response(Bun.stdin.stream()).text());
    } catch {
      console.error("내보내기를 JSON으로 읽지 못했다(문구는 값을 담을 수 있어 버렸다)");
      return 1;
    }
    try {
      process.stdout.write(`${JSON.stringify(buildHandSecrets(map, exp, { project: args[1], env: args[2], canary: args[3] }))}\n`);
      return 0;
    } catch (err) {
      console.error(err instanceof HandError ? err.message : "Secret을 만들지 못했다(문구는 값을 담을 수 있어 버렸다)");
      return 1;
    }
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
