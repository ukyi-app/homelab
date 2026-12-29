// 입력 값 검증. 셸·파일·API로 넘기는 값은 줄바꿈(CR·LF)과 NUL을 먼저 거부하고 값 전체를 형식과 맞춘다.
// 함정: 줄 단위 검사(grep -q, 앵커 없는 정규식)는 여러 줄 중 한 줄만 맞아도 통과한다.
// 그래서 fullMatch는 정규식을 ^(?:...)$로 다시 감싸고 m 플래그를 버린다.
import type { BotMethod, OliveRunState } from "./command";
import { jsonStringify } from "./intrinsics";
import { oliveTargets } from "./olive-targets";

// 명령 파일이 import할 수 있는 core 모듈이 정해져 있어 올리브 대상 목록은 여기로 내보낸다.
export { canBeOff, oliveTargets, type OliveTarget } from "./olive-targets";

const CONTROL = /[\u0000-\u001f\u007f]/;

// 화면에 보이는 명령 줄의 낱말을 사람이 복사해 붙일 수 있는 셸 인용 꼴로 바꾼다. 보이기 전용이고, 실제 실행은 셸 없이 argv 배열로 간다.
export function shellWord(t: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${t.replaceAll("'", `'\\''`)}'`;
}

export function hasControl(value: string): boolean {
  return CONTROL.test(value);
}

export function fullMatch(re: RegExp, value: string): boolean {
  if (hasControl(value)) return false;
  const flags = re.flags.replace(/[gmy]/g, "");
  return new RegExp(`^(?:${re.source})$`, flags).test(value);
}

// 앱 이름: Helm 릴리스 이름 상한 53자(platform/charts/app/templates/_helpers.tpl).
export const APP_NAME = /[a-z0-9]([a-z0-9-]{0,51}[a-z0-9])?/;
// 공개 host(platform/charts/app/values.schema.json).
export const PUBLIC_HOST = /[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.ukyi\.app/;
// 내부 이름(values.schema.json). 클러스터 접두를 붙인 길이와 예약어는 명령이 따로 본다(설계 C.4.4).
export const INTERNAL_NAME = /[a-z]([a-z0-9-]{0,61}[a-z])?/;
export const RESERVED_INTERNAL = ["go", "vm-go", "tailscale-operator", "vm-tailscale-operator"];
// Infisical 키 이름. 앱 차트의 env 이름과 같은 꼴(platform/charts/app/values.schema.json envName).
export const SECRET_KEY = /[A-Z_][A-Z0-9_]*/;
export const GIT_SHA = /[0-9a-f]{40}/;
export const IMAGE_DIGEST = /sha256:[0-9a-f]{64}/;
// Infisical 프로젝트 ID(UUID).
export const PROJECT_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
// 저장소 안 파일 경로: 상대 경로, ..·빈 조각 없음.
export const REPO_PATH = /[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*/;

// 앱 이름 검사. 틀리면 이유를, 맞으면 null. 차트가 렌더에서 막는 것을 PR 전에 먼저 본다.
// 캐시 Valkey: init 컨테이너 <앱>-valkey-init이 63자 안이라 51자, 이름에 valkey 금지(app/_helpers.tpl).
// 영속 Valkey: CronJob <앱>-valkey-backup이 52자 안이라 38자(설계 C.5.6).
export function appNameProblem(name: string, opts: { cache?: boolean; persistent?: boolean } = {}): string | null {
  if (!fullMatch(APP_NAME, name)) return "앱 이름은 소문자·숫자·하이픈, 53자 이하, 하이픈으로 시작·끝나지 않는다";
  if (opts.persistent && name.length > 38) return "영속 Valkey를 쓰는 앱 이름은 38자 이하다";
  if (opts.cache && name.length > 51) return "캐시 Valkey를 쓰는 앱 이름은 51자 이하다";
  if (opts.cache && name.includes("valkey")) return "캐시 Valkey를 쓰는 앱 이름에 valkey를 넣지 않는다";
  return null;
}

export function repoPathProblem(path: string): string | null {
  if (!fullMatch(REPO_PATH, path) || path.split("/").some((p) => p === "." || p === "..")) return `저장소 경로가 아니다: ${jsonStringify(path)}`;
  return null;
}

// 복원 실행 id: UTC YYYYMMDDHHMMSS + 16진 6자 = 20자. 라벨 homelab.ukyi.app/restore의 ^[a-z0-9]{1,22}$에 맞는다.
// 봇 모델 계정(homelab bot account, 봇 COLLEAGUE_SPEC §4.8). 이름은 봇 src/model-accounts.ts ACCOUNT_NAME과 같다.
// 이름은 Infisical 폴더 이름 조각이자 봇 지표 라벨 값(homelab_bot_model_account{account})이 된다.
export const BOT_ACCOUNT_NAME = /[a-z]([a-z0-9-]{0,30}[a-z0-9])?/;
// 계정별 값 폴더. 작업자 store(infisical-sandbox, /apps/homelab-bot/worker)와 앱 store(infisical-apps, /apps)의 기본 경로
// 밖이다. Free 플랜은 경로 RBAC가 없어 secretsPath가 보안 경계는 아니다(platform/external-secrets 머리 주석). 이 폴더를 읽는
// ExternalSecret이 없고, 생기려면 Git PR이 필요하다는 것이 경계다.
export const botAccountFolder = (name: string) => `/bot-accounts/${name}`;
// 작업자가 읽는 폴더와 레인별 키(rotate.md 3e 표). 계정 폴더도 같은 키 이름을 쓴다. 방식마다 키가 다르다
// (key: 구독 장기 토큰, apiKey: API 크레딧 방식의 Console API 키. 봇 DECISIONS "C23 API 크레딧 방식" 표).
// secret: 레인 모델 자격(토큰·API 키·방식 표시)을 든 그 레인 모델 중계의 Secret(platform/sandbox templates/model-relay.yaml).
// markerSecret: 그 레인 작업자 Secret. 방식 표시 하나만 든다(작업자는 표시로 자격 env 이름만 고른다). 이름은 sandbox 차트의 고정 값이다.
export const BOT_WORKER_FOLDER = "/apps/homelab-bot/worker";
export const BOT_LANES = [
  { lane: "chat", label: "대화용", key: "CLAUDE_CODE_OAUTH_TOKEN", apiKey: "ANTHROPIC_API_KEY", secret: "model-relay-chat-credential", markerSecret: "worker-credential-claude-subscription" },
  { lane: "task", label: "작업용", key: "CLAUDE_CODE_OAUTH_TOKEN_TASK", apiKey: "ANTHROPIC_API_KEY_TASK", secret: "model-relay-task-credential", markerSecret: "worker-task-credential-claude-subscription" },
] as const;
export const botLaneKey = (lane: (typeof BOT_LANES)[number], method: BotMethod) => (method === "api" ? lane.apiKey : lane.key);
// 중계·작업자 Secret의 ns. Secret 키 = 중계 볼륨 파일 이름은 두 레인이 같다(작업 레인은 _TASK 원격 키를 이 이름으로 옮긴다).
export const BOT_WORKER_NS = "sandbox";
export const BOT_WORKER_FILE: Record<BotMethod, string> = { subscription: "CLAUDE_CODE_OAUTH_TOKEN", api: "ANTHROPIC_API_KEY" };
// 방식 표시 키(Infisical 키 = Secret 키 = 파일 이름, 두 레인이 같은 원격 키 하나를 읽는다)와 값. 값이 없으면 작업자는 구독으로 본다.
// 안 쓰는 방식의 키는 지우지 않고 BOT_UNSET으로 둔다(ExternalSecret은 키가 Infisical에 있어야 Ready다).
export const BOT_METHOD_KEY = "CLAUDE_AUTH_METHOD";
export const BOT_UNSET = "unset";
// 봇의 자동 진단을 잠시 끄는 기간(homelab bot auto-diagnosis off). 꼴과 상한은 봇 src/alert-diagnosis-pause.ts와 같다.
// 함정: 봇은 틀린 기간과 모르는 명령에 같은 답(usage)을 낸다. 여기서 먼저 걸러야 usage를 "이 명령을 모르는 이미지"로 읽을 수 있다.
export const BOT_PAUSE = /[1-9][0-9]{0,3}[mh]/;
export const BOT_PAUSE_DEFAULT = "4h";
export const BOT_PAUSE_FORMS = "30m·4h처럼 분(m)이나 시간(h), 1분~24시간";
const BOT_PAUSE_MAX_MINUTES = 24 * 60;
// 기간을 분으로. 꼴이 틀리거나 상한을 넘으면 null.
export function botPauseMinutes(value: string): number | null {
  if (!fullMatch(BOT_PAUSE, value)) return null;
  const minutes = Number(value.slice(0, -1)) * (value.endsWith("h") ? 60 : 1);
  return minutes <= BOT_PAUSE_MAX_MINUTES ? minutes : null;
}
// 봇이 내는 초 단위 UTC(…Z)를 한국 시각으로. 한국은 서머타임이 없어 +9시간이 늘 맞다.
const kstText = (iso: string, length: number) => `${new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, length).replace("T", " ")} KST`;
export const kst = (iso: string) => kstText(iso, 16);
export const kstSeconds = (iso: string) => kstText(iso, 19);
// 비밀이 아닌 고정 값의 sha256 앞 12자(Secret·볼륨 지문과 같은 꼴).
export const publicHash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 12);

// 문맥 이름은 kubectl에 넘긴 그대로가 아니라 화면용으로 보인다. 규칙 하나로 서로 다른 이름이 같은 줄로 보이지 않게 한다:
// 따옴표·역슬래시·공백·보이지 않는 글자가 하나라도 있으면 따옴표로 감싸고, 그 안의 따옴표·역슬래시는 역슬래시를 붙이고
// 보이지 않는 글자(글자·숫자·기호·문장 부호가 아닌 것과 U+034F·U+200B 같은 무시 가능 글자)는 \u{…}로 적는다. 감싸지 않은 이름에는
// 따옴표가 없어 감싼 이름과 겹치지 않는다.
const ESCAPED = /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]|\p{Default_Ignorable_Code_Point}/u;
function shownContext(name: string): string {
  const chars = [...name];
  if (chars.every((ch) => ch !== '"' && ch !== "\\" && ch !== " " && !ESCAPED.test(ch))) return name;
  const body = chars.map((ch) => (ch === '"' || ch === "\\" ? `\\${ch}` : ESCAPED.test(ch) ? `\\u{${(ch.codePointAt(0) as number).toString(16)}}` : ch)).join("");
  return `"${body}"`;
}

// 올리브 --apply 결과의 대상 줄(어느 클러스터의 무엇에 썼는지). 값은 계획 때 읽은 것이 아니라 그 실행이 실제로 쓴 문맥과 자리다.
export const contextTarget = (context: string | null, where: string): string => `대상: 문맥 ${context === null ? "모름" : shownContext(context)}, ${where}`;
// 감독 ns는 대상 목록의 감독 줄에서 꺼낸다. 명령 파일은 감독 관리 어댑터를 import하지 못하고, 그 어댑터의 고정 ns와 같은 값임은 olive-admin 시험이 본다.
function supervisorPlace(pod: string): string {
  const ns = oliveTargets().find((t) => t.kind === "supervisor")?.namespace;
  return `감독 파드 ${ns === undefined ? pod : `${ns}/${pod}`}`;
}
export const supervisorTarget = (context: string, pod: string): string => contextTarget(context, supervisorPlace(pod));

// 자리 목록(holds)의 말과 이름. homelab olive release와 homelab olive watch가 함께 쓰는 말이다. watch가 달리 적는 단계는 olive-watch.ts의 phase에 있다.
export const OLIVE_STATE_WORD: Record<OliveRunState, string> = {
  queued: "자리를 받기 전",
  preparing: "준비 중",
  running: "도는 중",
  stopping: "멈추는 중이고 종료를 확인하지 못함",
  checking: "종료는 확인됐고 결과를 기다림",
  ready_result: "결과를 받았고 정리를 기다림",
  finalized: "끝남",
  not_started: "시작하지 않음으로 닫힘",
  failed_stopped: "실패로 끝났고 정리를 기다림",
  unknown_running: "끝났는지 모름",
  cleanup_pending: "정리를 기다림",
};
export const OLIVE_HOLD_WORD: Record<string, string> = { outside_ledger: "장부에 없는 실행을 실행기가 쥐고 있었다", ended_in_ledger: "장부에서 끝난 실행의 시작 영수증이 늦게 왔다" };
// 감독 시계 epoch ms를 사람이 읽는 시각으로. 홈랩의 시간대(KST)로 적는다.
// 함정: 안전 정수라도 Date 범위(±8.64e15) 밖이면 toISOString이 던진다. 그런 값(사람이 넣은 --same-pod, 감독이 실은 시각)은 epoch ms 그대로 보인다.
export const oliveTime = (ms: number) => {
  const d = new Date(ms + 9 * 3_600_000);
  return Number.isNaN(d.getTime()) ? `${ms}(epoch ms, 날짜로 나타낼 수 없음)` : `${d.toISOString().slice(0, 19).replace("T", " ")} KST`;
};
export const oliveShortId = (id: string) => id.slice(0, 8);
// executor/<역할>/<인스턴스>/<저장소 ID>(olive 계약 principal). 대상 목록의 kind executor 줄과 인스턴스·역할이 같아야 한다.
export function oliveWorkerTarget(executorId: string): { id: string; role: string; namespace: string; deployment: string } | null {
  const m = /^executor\/([a-z_]+)\/([a-z0-9][a-z0-9-]{0,62})\/[a-z0-9][a-z0-9-]{0,62}$/.exec(executorId);
  if (m === null || m[1] === "session") return null;
  const t = oliveTargets().find((x) => x.kind === "executor" && x.id === m[2] && x.role === m[1]);
  return t === undefined ? null : { id: t.id, role: m[1] as string, namespace: t.namespace, deployment: t.deployment };
}

// 계정 명령(homelab olive account)의 대상 줄. 문맥 이름은 사람이 정한 글자라 이메일이 들 수 있고, 그러면 이름 전체를 가린다.
// @ 뒤에 점이 있으면 이메일로 본다(kubernetes-admin@kubernetes 같은 흔한 문맥 이름은 가리지 않는다).
// copyable: 문맥을 원래 글자로 보여도 되는가. 거짓이면 그 문맥을 담은 kubectl 줄을 만들지 않는다. 가리거나 바꿔 적은 줄은 복사해도 같은 곳으로 가지 않는다.
const EMAIL = /[^@]@[^@]*\.[^@]/u;
export function accountTarget(context: string, pod: string): { line: string; copyable: boolean } {
  if (EMAIL.test(context.normalize("NFKC"))) return { line: `대상: 문맥 이름은 가림(이메일이 들어 있다), ${supervisorPlace(pod)}`, copyable: false };
  return { line: supervisorTarget(context, pod), copyable: ![...context].some((ch) => ESCAPED.test(ch)) };
}

// 올리브 시험 작업 넣기(homelab olive test-job)의 값 여섯. 차례는 감독 관리 진입점의 argv 차례와 같다(olive src/supervisor/admin/protocol.ts).
export const OLIVE_TEST_JOB_FIELDS = ["owner", "key", "role", "purpose", "sourceRef", "inputDigest"] as const;
// 값의 꼴만 본다: 감독 장부의 REF 글자 집합(영문·숫자와 ._:/@+=-) 1~200자(감독 규칙에서 가장 긴 칸인 key의 상한).
// 이 집합이 감독의 칸 꼴(UUID, REF, 역할 이름, 목적 코드, 원본 참조, SHA-256)을 모두 덮어, 감독이 받을 값을 CLI가 막지 않는다.
// 뜻(UUID, 역할 이름, 해시 꼴)은 감독이 장부 규칙으로 본다. 셸 특수 글자($·;·백틱·따옴표)가 없어 plan의 "실행:" 줄을
// 복사해 붙여도 값이 로컬 셸에서 해석되지 않고, JSON 이스케이프가 없어 요청 한 줄의 길이가 값 길이의 합으로 정해진다.
export const OLIVE_TEST_JOB_VALUE = /[A-Za-z0-9._:\/@+=-]{1,200}/;
// 감독은 요청 한 줄(줄바꿈 포함)을 1,024바이트까지만 받고, 진입점은 넘는 argv를 사용법(64)으로 끝낸다. 그 전에 CLI가 거른다.
const OLIVE_TEST_JOB_REQUEST_MAX = 1_024;
export function oliveTestJobFits(values: readonly string[]): boolean {
  if (values.length !== OLIVE_TEST_JOB_FIELDS.length || !values.every((v) => typeof v === "string" && fullMatch(OLIVE_TEST_JOB_VALUE, v))) return false;
  const body: Record<string, string> = { command: "test-job" };
  OLIVE_TEST_JOB_FIELDS.forEach((f, i) => (body[f] = values[i] as string));
  return jsonStringify(body).length + 1 <= OLIVE_TEST_JOB_REQUEST_MAX;
}

// 올리브 계정의 이름(별칭)과 직접 고르기가 이어지는 시간. 꼴과 상한은 olive src/supervisor/admin/protocol.ts의 ACCOUNT_ALIAS·ACCOUNT_PICK_MINUTES와
// 같다. 별칭에는 @가 들지 않아 이메일을 잘못 넣으면 감독에 보내기 전에 걸린다.
export const OLIVE_ACCOUNT_NAME = /[a-z0-9][a-z0-9-]{0,31}/;
// 새 토큰을 넣을 계정의 별칭(homelab olive token add). 차트가 계정 이름으로 받는 꼴이고 원천은 platform/olive/values.schema.json의
// accountAlias와 maskedAlias다. 받지 않을 이름의 토큰을 발급하면 쓸 곳이 없다. 그 파일과 갈라지면 시험 olive-token-add가 실패한다.
export const OLIVE_TOKEN_ALIAS = /[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?/;
// 비밀로 보이는 꼴과, 감독이 그런 이름 대신 싣는 hidden.
export const OLIVE_MASKED_ALIAS = /^hidden$|(glpat|sk)-[a-z0-9-]{16}|(xox[abeoprs]|xapp|tskey)-[a-z0-9-]{8}/;
export const OLIVE_PICK = /[1-9][0-9]{0,4}[mhd]/;
export const OLIVE_PICK_DEFAULT = "24h";
export const OLIVE_PICK_FORMS = "30m·6h·2d처럼 분(m)·시간(h)·일(d), 1분~7일";
export const OLIVE_PICK_MAX_MINUTES = 7 * 24 * 60;
const PICK_UNIT: Record<string, number> = { m: 1, h: 60, d: 24 * 60 };
// 기간을 분으로. 꼴이 틀리거나 상한을 넘으면 null.
export function olivePickMinutes(value: string): number | null {
  if (!fullMatch(OLIVE_PICK, value)) return null;
  const minutes = Number(value.slice(0, -1)) * (PICK_UNIT[value.slice(-1)] as number);
  return minutes <= OLIVE_PICK_MAX_MINUTES ? minutes : null;
}

export function newRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const rand = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${stamp}${rand}`;
}
