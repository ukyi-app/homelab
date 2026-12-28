// 명령 정의와 명령이 받는 문맥의 모양. 명령 파일 하나가 defineCommand 하나를 default로 내보내고 registry.ts가 정적 import한다.
// (bun build --compile 실행 파일은 실행 때 파일을 찾지 못하므로 정적 import만 쓴다.)
//
// 구조(사용자 결정): 명령은 외부 명령을 직접 실행할 수 없다. 받는 것은 타입 있는 어댑터뿐이고
// 어댑터마다 argv 모양이 고정이다. 읽기 문맥(ReadCtx)에는 쓰기 함수가 아예 없고, 쓰기 문맥(WriteCtx)은 엔진이
// Step.apply() 한 번마다 새로 만들어 넘긴 뒤 끝나면 폐기한다. 명령이 import할 수 있는 core 모듈은
// command·names·result·pr뿐이다(정적 시험).
import type { ArgSpec, FlagSpec, Input } from "./args";
import type { Mode, Result, State, Action, Status } from "./result";
import type { Secret } from "./secret";

export type { Secret };

// 범용 kubectl 조회가 받는 리소스. Secret은 없다(값은 secretHash·secretExists로만).
export type KubeKind =
  | "deployment"
  | "pod"
  | "statefulset"
  | "job"
  | "cronjob"
  | "service"
  | "ingress"
  | "pvc"
  | "pv"
  | "namespace"
  | "networkpolicy"
  | "externalsecret"
  | "application"
  | "applicationset"
  | "cluster"
  | "backup"
  | "scheduledbackup"
  | "database"
  | "databaserole"
  | "event"
  | "clustersecretstore"
  | "node"
  | "objectstore";

// 로그 대상. 앱 Deployment 또는 Job(마이그레이션·복원·백업).
export type LogTarget = { deployment: string } | { job: string };

// 복원 실행 기록 ConfigMap 이름(restore.md의 $W를 클러스터에 둔 것). 범용 ConfigMap 조회는 없다.
// data-purge-<app>는 database ns에만 둔다(앱 ns가 없는 PostgreSQL 전용 데이터도 있다).
export type RestoreRecordName = "restore-pg" | "restore-vk" | "restore-check" | `data-purge-${string}`;
// created: API 서버가 정한 metadata.creationTimestamp(클러스터 시계). 만들기 전 검사에서는 "".
export type RestoreRecord = { run: string; data: Record<string, string>; resourceVersion: string; uid: string; created: string };

// db restore-check 결과. 대상(database/pg)·annotation 키·값 모양·cluster uid는 core가 정한다.
// pass면 restore-check-last·restore-check-pass 둘, fail이면 last만 쓴다(실패가 마지막 통과를 지우지 않게).
// at·target은 초 단위 RFC3339 UTC(…Z). reason은 fail에만 둔다.
// cluster: 시험을 시작할 때 읽은 Cluster pg의 uid(실행 기록 pguid). 결과는 그 Cluster에만 귀속한다.
export type RestoreCheckMark = { run: string; result: "pass" | "fail"; at: string; target: string; server: string; dbs: number; cluster: string; reason?: "missing_db" | "no_db" | "aborted" };

// 봇 삭제 원장 지표에서 꺼낸 두 값(restore.md 2.1). 지표 본문은 core 밖으로 나오지 않는다.
export type LedgerMetrics = { state: string; pending: number };

// 파드 템플릿이 참조하는 Secret들의 resourceVersion이 템플릿 주석과 같은지(값은 읽지 않는다).
export type PodSecrets = { current: boolean; rolledOut: boolean; secrets: string[] };

export type KubeRead = {
  // 없으면 null. 그 밖의 실패(인증·연결)는 던진다.
  get(kind: KubeKind, ns: string | null, name: string): any | null;
  list(kind: KubeKind, ns: string | null, selector?: string): any[];
  // Secret 키 값의 sha256 앞 12자. 그 키 값만 Secret으로 만든다. 없으면 null.
  secretHash(ns: string, name: string, key: string): string | null;
  // Secret이 있는지, 키 이름, resourceVersion(값 아님).
  secretExists(ns: string, name: string): { exists: boolean; keys: string[]; resourceVersion: string | null };
  // 그 키 값이 needle 원문이나 URL 인코딩 꼴을 품는지(DATABASE_URL 등). Secret·키가 없으면 null.
  secretEmbeds(ns: string, name: string, key: string, needle: Secret): boolean | null;
  // 2초마다 다시 보며 기다린다. 맞으면 true, 시간 초과면 false. timeoutSec ≤ 300.
  waitSecret(ns: string, name: string, key: string, want: { hash: string } | { embeds: Secret }, timeoutSec: number): boolean;
  // kubectl wait --for=jsonpath. jsonpath는 {.status.x.y} 꼴만. 시간 초과면 false, 대상이 없으면 던진다. timeoutSec ≤ 600.
  waitFor(kind: KubeKind, ns: string, name: string, jsonpath: string, value: string, timeoutSec: number): boolean;
  // kubectl wait --for=condition. jobPods는 그 Job의 파드들. timeoutSec ≤ 1800.
  waitCondition(kind: KubeKind, ns: string, target: { name: string } | { jobPods: string }, cond: "Ready" | "ready" | "complete", timeoutSec: number): boolean;
  podSecretsCurrent(ns: string, deployment: string): PodSecrets;
  restoreRecord(ns: string, name: RestoreRecordName): RestoreRecord | null;
  logs(ns: string, target: LogTarget, opts?: { since?: string; tail?: number; previous?: boolean; container?: string }): string;
  canI(verb: "get" | "list" | "create" | "delete" | "patch", kind: KubeKind, ns: string): boolean;
  // 끝나면 true, timeoutSec 안에 끝나지 않으면 false. Deployment 없음·API 오류·진행 기한 초과는 던진다.
  rolloutStatus(ns: string, deployment: string, timeoutSec?: number): boolean;
  currentContext(): string | null;
};

export type KubeWrite = {
  // ExternalSecret 즉시 동기화(force-sync annotation, rotate.md 0절). waitSec이 있으면 refreshTime·Ready까지 기다리고,
  // 넘으면 ExecTimeout(엔진이 재조회). waitSec ≤ 120.
  forceSync(ns: string, externalSecret: string, opts?: { waitSec?: number }): void;
  rolloutRestart(ns: string, deployment: string): void;
  // 참조 Secret의 resourceVersion 해시를 템플릿 주석 homelab.ukyi.app/secrets-rv에 쓴다(바뀌었을 때만 재시작이 일어난다).
  restartForSecrets(ns: string, deployment: string): void;
  restoreRecordCreate(ns: string, name: RestoreRecordName, run: string, data: Record<string, string>): "created" | "exists";
  // 첫 op가 test /data/run = run이라 남의 실행 기록이면 API 서버가 거부한다. 값 null은 그 키를 지운다.
  restoreRecordUpdate(ns: string, name: RestoreRecordName, run: string, set: Record<string, string | null>): void;
  restoreRecordDelete(ns: string, name: RestoreRecordName, run: string): void;
  // 라벨이 이 실행인 객체 하나만 지우고 사라질 때까지 기다린다.
  deleteRestoreObject(ns: string, kind: "job" | "cluster", name: string, runId: string): void;
  createJobFromCronJob(ns: string, cronjob: string, jobName: string, runId: string): void;
  // data purge 전용. PVC가 묶인 PV(storageClass local-retain, claimRef 확인)의 reclaim을 Delete로.
  setPvReclaimDelete(ns: string, pvc: string): void;
  // GitOps 밖 일회성 복원 객체(C.5.7). 라벨 homelab.ukyi.app/restore 필수, 어디에도 Secret이 있으면 거부.
  // 같은 이름이 이미 있으면 "exists"(만들지 않았다). 그 밖의 실패는 던진다.
  createRestoreObject(ns: string, manifest: Record<string, unknown>): "created" | "exists";
  deleteRestoreObjects(ns: string, runId: string): void;
  // restore-check 결과를 Cluster database/pg의 전용 annotation 두 키에만 쓰고 되읽어 확인한다(범용 patch가 아니다).
  restoreCheckMark(m: RestoreCheckMark): void;
  // 봇 삭제 원장 상태와 삭제 대기 수(restore.md 2.1 재개 확인과 같은 exec). 바꾸는 것은 없지만 kubectl exec라
  // 쓰기 문맥에만 둔다(plan은 파드에 들어가지 않는다, AC-P13). 읽지 못했거나 지표 꼴이 다르면 던진다.
  ledgerMetrics(ns: string, deployment: string): LedgerMetrics;
};

export type InfisicalRead = {
  // 폴더가 있는지(부모 폴더 목록에서 이름으로).
  folderExists(path: string): boolean;
  has(path: string, key: string): boolean;
  listKeys(path: string): string[];
  // 불투명한 값. 명령은 열어 볼 수 없고 setValue로 넘기기만 한다.
  getValue(path: string, key: string): Secret | null;
  valueHash(path: string, key: string): string | null;
  // doctor용: HOMELAB_INFISICAL_PROJECT_ID가 있는지·형식이 맞는지(묻지 않는다).
  projectStatus(): "ok" | "missing" | "invalid";
};

export type InfisicalWrite = {
  // 16자 이상, .env 한 줄로 왕복하는 값만(infisical.ts 실측 주석).
  setValue(path: string, key: string, value: Secret): void;
  // 봇 작업자의 방식 표시·자리 표시값처럼 비밀이 아닌 고정 값만(BotMarker). setValue의 16자 하한을 받지 않는 대신 값은 이 셋뿐이다.
  setMarker(path: string, key: string, value: BotMarker): void;
  removeKey(path: string, key: string): void;
  // 없는 조각만 바깥부터 만든다(/apps/x/postgres면 /apps → /apps/x → /apps/x/postgres).
  createFolder(path: string): void;
};

export type WebRead = {
  // 공개 host의 응답 코드(status 공개 줄). host는 <이름>.ukyi.app만.
  publicStatus(host: string, path: string): number;
};

// 파드 안 작업(쓰기 문맥만). 셸·SQL 텍스트는 core 상수이고 명령은 이름과 Secret만 넘긴다.
export type PgWrite = {
  // 앱 역할로 primary에 로그인해 본다(rotate.md 3c 5). 비밀번호는 stdin.
  passwordCheck(app: string, password: Secret): "accepted" | "rejected";
};

export type ValkeyCommand = "PING" | "DBSIZE" | "CONFIG GET appendonly" | "CONFIG SET appendonly yes" | "INFO persistence";

export type ValkeyWrite = {
  // deploy/<deployment>(이름은 -valkey로 끝난다)에 <deployment>-auth Secret의 password로 인증해 명령 하나(restore.md 0.3).
  cli(ns: string, deployment: string, cmd: ValkeyCommand): string;
  // AOF가 켜지고 다시 쓰기가 끝날 때까지. 맞으면 true, 시간 초과 false. timeoutSec ≤ 300.
  waitAof(ns: string, deployment: string, timeoutSec: number): boolean;
  // 주어진 비밀번호로 PING(rotate.md 3d). WRONGPASS·NOAUTH면 rejected.
  authCheck(ns: string, deployment: string, password: Secret): "accepted" | "rejected";
  // 복원 표식 키 homelab:restore:<run>. 값은 실행 id(비밀 아님), 만료 없음. set·del은 성공이면 true, exists는 있으면 true.
  // 키 수만으로는 "복원 키가 다 사라지고 앱이 새 키를 썼다"를 못 가린다. 복원 직후 넣은 이 키가 재시작 뒤에도 있어야 한다.
  // run은 CLI 실행 id 또는 손 런북의 RUN(YYYYMMDD-HHMMSS-hex) 꼴이다.
  marker(ns: string, deployment: string, run: string, op: "set" | "exists" | "del"): boolean;
  // 있는 표식 키 전부의 id(homelab:restore:* 고정 패턴, valkey-cli --scan). 복원 중 정기 백업이 표식을 R2로 가져가
  // 다른 실행의 복원에서 돌아올 수 있다. 꼴이 다른 키가 있으면 실패다(셀 수 없다).
  markers(ns: string, deployment: string): string[];
};

// 공유 PostgreSQL 앱 DB 복원(restore.md 2절). 흐름·SQL·매니페스트는 core가 갖는다. 명령은 순서(단계)와 표식만 정한다.
// run은 복원 실행 id, 잠금·기록은 앱 ns의 ConfigMap restore-pg(이 실행의 것이어야 한다). 파괴 단계는 core가 잠금·앱 멈춤·입력 고정을 다시 본다.
export type RestoreInputs = { ext: { name: string; schema: string; version: string; owner: string }[]; mainEntries: number; aclEntries: number; aclSuEntries: number };
export type PgRestoreWrite = {
  // 1단계 도우미 Job(database ns, rclone). 같은 이름이 있으면 파드까지 지운 뒤 새로. Ready는 waitCondition으로 본다.
  createR2Helper(run: string): void;
  // 4-1 복원 Job(앱 ns, 앱 역할). img는 cluster pg의 spec.imageName(태그@digest).
  createDbJob(app: string, run: string, img: string): void;
  // 2단계 임시 클러스터. 같은 실행의 것이 이미 있으면 던진다. Ready는 waitCondition(cluster, 1800)으로 본다.
  createTmpCluster(run: string, v: { t1: string; srv: string; img: string; size: string }): void;
  tmpPrimary(run: string): string;
  // 임시 클러스터에 그 앱 DB가 있는지(0·1, restore-check와 2단계 확인. 런북의 "표식 테이블 count"를 대신한다).
  tmpDbCount(run: string, app: string): 0 | 1;
  // 2단계 끝: 지금 임시 주 파드를 기록 tmp에 고정한다(이미 있으면 같은지 확인, 다르면 던진다). 뒤 단계의 덤프·확인은 이 값만 쓴다.
  pinTmpPrimary(app: string, run: string): string;
  // 임시 클러스터가 지금도 이 실행의 복원 원본인지(Ready, 주 파드 = 기록 tmp, 복구 원본·지점).
  srcOk(app: string, run: string, v: { t1: string; srv: string }): boolean;
  r2DumpExists(app: string, run: string): boolean;
  // 되돌림 사본 올리기(primary pg_dump | rclone rcat). 이미 있거나 dropped 뒤면 던진다(덮어쓰지 않는다).
  dumpToR2(app: string, run: string): Promise<void>;
  // 올린 사본을 끝까지 읽는다(rclone cat | pg_restore -f /dev/null). 실패면 던진다.
  r2DumpReadable(app: string, run: string): Promise<void>;
  dbCount(app: string): 0 | 1;
  // rolsuper|rolcreaterole|rolcreatedb|rolreplication|rolbypassrls(4-6: "f|f|f|f|f"여야 한다).
  roleFlags(app: string): string;
  // 복원 Job이 Ready이고 앱 역할로 그 DB(app 또는 postgres)에 접속하는지. 아니면 던진다.
  jobAuth(app: string, run: string, db: "app" | "postgres"): void;
  // 4-2: 목록·확장·ACL을 만들고 검증해 기록 in.*에 고정한다(DB는 그대로).
  prepareInputs(app: string, run: string): Promise<RestoreInputs>;
  // 기록 in.*가 4-2 그대로이고 형식이 맞는지. 기록을 읽지 못하거나 이 실행의 기록이 아니면 던진다.
  inputsOk(app: string, run: string): boolean;
  // 4-3: 잠금·앱 멈춤·입력·원본·덤프 읽기를 다시 보고, dropped 표시 뒤 DB를 지우고 다시 만든다.
  recreateDatabase(app: string, run: string, v: { t1: string; srv: string }): Promise<"recreated" | "created">;
  // 4-3 끝: 확장을 원본 스키마·버전·소유자로(postgres 소유는 postgres, 앱 소유는 복원 Job이).
  createExtensions(app: string, run: string): void;
  // 4-4 본 복원(앱 역할, --no-owner --no-privileges).
  restoreMain(app: string, run: string): Promise<void>;
  // 4-5 ACL 복원(앱 역할 ACL, 그리고 core가 검증한 postgres용 SQL).
  restoreAcl(app: string, run: string): Promise<void>;
  // 4-5 대조: 임시 클러스터와 복원본의 ACL. diff 줄은 제어 문자를 보이는 꼴로 바꾼 50줄까지.
  aclCompare(app: string, run: string): { same: boolean; diff: string[] };
};

// 봇 관리 기능(homelab bot). 봇 저장소 admin-main의 명령과 같다(봇 COLLEAGUE_SPEC §4.8). ID 형식은 core가 다시 본다.
export type BotAdminCommand =
  | { name: "emergency-stop" }
  | { name: "status" }
  | { name: "resume"; target: "emergency-stop" }
  | { name: "resume"; target: "job"; job: string }
  | { name: "block"; user: string }
  | { name: "release"; job: string }
  | { name: "account"; action: "record" | "use"; account: string; method: BotMethod }
  | { name: "account"; action: "list" }
  | { name: "olive-stop"; action: "status" | "on" | "off" }
  | BotDiagnosisCommand;
// 심각 경보 자동 진단의 보기·다시 켜기·잠시 끄기. duration은 30m·4h 꼴이다(names.ts botPauseMinutes).
export type BotDiagnosisCommand = { name: "auto-diagnosis"; action: "status" | "on" } | { name: "auto-diagnosis"; action: "off"; duration: string };
// 봇 모델 계정의 인증 방식(구독 장기 토큰, API 크레딧). 봇 DB model_accounts.method와 같은 글자다.
export type BotMethod = "subscription" | "api";
// 작업자 키에 쓰는 비밀 아닌 고정 값: 방식 표시(subscription·api)와 안 쓰는 방식 자격의 자리 표시값(unset).
export type BotMarker = BotMethod | "unset";
export type BotAdminState = { emergency: boolean; paused: boolean; executionPending: boolean; taskLaneClosed: string | null };
// 봇 계정 기록(봇 src/model-accounts.ts AccountView). 값은 없다. 시각은 초 단위 RFC3339 UTC(…Z) 또는 null.
export type BotAccountLimit = { status: string | null; rateLimitType: string | null; utilization: number | null; resetsAt: string | null; observedAt: string | null };
export type BotAccount = { name: string; method: "subscription" | "api"; current: boolean; issuedAt: string | null; expiresAt: string | null; limit: BotAccountLimit | null };
export type BotPaused = { rate_limit: number; auth_expired: number; billing: number };
// 계정 전환 뒤 해제의 결과(다시 큐에 넣은 수, 아직 기다리는 수, 해제를 못 한 이유).
export type BotAccountSwitch = { resumed: number; waiting: number; held: "emergency_stopped" | "queue_full" | null };
// 봇이 낸 결과 이름과 상태 값만. exit는 admin-main의 종료 코드(0 완료, 1 실패, 3 거부, 4 미지원, 64 사용법).
// accounts·paused는 account list, switch는 account use의 결과에만 있다.
export type BotAdminReport = { exit: number; result: string; state: BotAdminState | null; accounts?: BotAccount[]; paused?: BotPaused; switch?: BotAccountSwitch; stop?: BotStopView };
// 자동 진단의 지금 상태(봇 admin.ts DiagnosisView, auto-diagnosis 결과에만 있다). mode는 배포 스위치의 값이고 diagnose가 아니면
// 꺼 두지 않아도 진단하지 않는다. until은 저절로 다시 켜지는 시각(초 단위 UTC)이고 꺼 두지 않았으면 null이다.
export type BotDiagnosisView = { mode: "off" | "post" | "diagnose"; paused: boolean; until: string | null };
export type BotDiagnosisResult = "diagnosis_status" | "diagnosis_paused" | "diagnosis_resumed" | "diagnosis_not_paused";
// auto-diagnosis 한 번의 결과. unreached의 why: 봇 파드 없음, 파드 여럿, 파드 목록을 읽지 못함, 고른 파드가 실행 전에 바뀜(보내지 않음),
// 봇이 명령을 모름(64, 옛 이미지), 봇이 끈 값을 읽지 못함(보기만), 봇이 실패로 답함, 시간 초과, 답을 받지 못했거나 이 요청의 답이 아님,
// 끝나는 시각이 이미 지남, 끝나는 시각이 요청한 기간과 맞지 않음. 끄기·켜기에서 시간 초과부터는 결과 미상이다.
// reason은 자세히 보기에만 보일 원인이다. 단계, 종류, 종료 코드와 검사한 값만 있고 외부 오류의 원문은 없다.
export type BotDiagnosisWhy = "no-pod" | "many-pods" | "no-cluster" | "pod-changed" | "old-image" | "unreadable" | "failed" | "timeout" | "no-answer" | "expired" | "wrong-until";
export type BotDiagnosisUnreached = { state: "unreached"; why: BotDiagnosisWhy; reason: string };
// ending은 보기에서만 나온다: 봇은 꺼져 있다고 답했지만 끝나는 시각이 두 시계의 허용 차이 안이라 이미 다시 켜졌을 수 있다.
export type BotDiagnosisOutcome =
  | { state: "answered"; result: BotDiagnosisResult; diagnosis: BotDiagnosisView }
  | { state: "ending"; mode: BotDiagnosisView["mode"]; until: string }
  | BotDiagnosisUnreached;
// 현관 정지 원장의 지금 상태(봇 admin.ts StopView, olive-stop 결과에만 있다). stopped는 released가 아닌 모든 단계다(풀기 준비 중은 아직 정지).
export type BotStopPhase = "stop_prepared" | "stopped" | "release_prepared" | "released";
export type BotStopView = { state: "absent" } | { state: "recorded"; generation: number; phase: BotStopPhase; stopped: boolean };
// 현관 원장 보기의 결과. unreached의 why: 봇 파드를 하나로 정하지 못함(없음·여럿·목록 실패), 봇이 명령을 받지 않음(64, 옛 이미지),
// 봇이 원장을 읽지 못함, 시간 초과, 그 밖의 실패(kubectl 실패, 꼴이 다른 응답).
// pod: exec한 봇 파드(네임스페이스/이름). 파드를 하나로 정하지 못해 exec하지 않았으면 null이다.
export type BotFrontStop = ({ state: "read"; stop: BotStopView } | { state: "unreached"; why: "no-pod" | "old-image" | "unreadable" | "timeout" | "failed" }) & { pod: string | null };
// 현관 정지 원장 걸기·풀기(olive-stop on|off) 한 번의 결과. answered는 봇이 정해진 꼴로 답한 것이고 result·exit는 봇의 값 그대로다
// (봇 admin.ts runOliveStop·runLinkedOliveStop). stop은 봇이 원장 상태를 실었을 때만 있다(unreadable·failed에는 없다).
// unreached의 why는 frontStop과 같고, timeout은 결과 미상이다(봇이 원장에 적었을 수 있다).
export type BotFrontStopSet = ({ state: "answered"; exit: number; result: string; stop: BotStopView | null } | { state: "unreached"; why: "no-pod" | "old-image" | "timeout" | "failed" }) & { pod: string | null };
// 작업자 두 레인. chat은 대화+리뷰(Deployment worker), task는 작업(Deployment worker-task)이다(rotate.md 3e 표).
export type WorkerLane = "chat" | "task";

export type BotRead = {
  // 봇 게시 서버 파드 이름. ns app-homelab-bot, 라벨 homelab.ukyi.app/app=homelab-bot의 Deployment 파드(ReplicaSet 소유,
  // 마이그레이션 Job 제외)로 Running·Ready이고 지우는 중이 아닌 것이 정확히 하나여야 한다. 아니면 던진다.
  pod(): string;
  // pod()와 같은 조건으로 고르되 던지지 않고, 없음·여럿·목록을 읽지 못함을 가른다.
  onlyPod(): { state: "one"; pod: string } | BotDiagnosisUnreached;
  // 그 파드에서 실행할 kubectl argv(plan이 그대로 보인다).
  argv(pod: string, cmd: BotAdminCommand): string[];
};

// 쓰기 문맥만: kubectl exec는 바꾸는 것이 없어도 쓰기로 판정한다(설계 C.7). 상태 보기도 --apply에서만 돈다.
export type BotWrite = BotRead & {
  // 대상 파드를 다시 찾아 관리 진입점을 한 번 실행한다. 봇 출력이 정해진 꼴이 아니면 던진다(원문은 옮기지 않는다).
  admin(cmd: BotAdminCommand): BotAdminReport;
  // 현관 정지 원장을 읽는다(olive-stop status 한 번). 던지지 않고 읽지 못한 이유를 돌려준다.
  frontStop(): BotFrontStop;
  // 현관 정지 원장에 걸기(on)·풀기(off)를 한 번 낸다. 던지지 않는다. 다시 부르지 않는다(봇의 재실행 안전에 맡기고 호출자가 판정한다).
  frontStopSet(action: "on" | "off"): BotFrontStopSet;
  // 자동 진단 보기·끄기·켜기를 한 번 낸다. 던지지 않고 다시 부르지 않는다. pod는 호출자가 onlyPod로 고른 파드이고,
  // 지금 떠 있는 파드와 다르면 실행하지 않는다.
  autoDiagnosis(cmd: BotDiagnosisCommand, pod: string): BotDiagnosisOutcome;
  // 작업자 두 파드에서 그 방식의 자격 파일 sha256 앞 12자가 want와 같고 방식 표시 파일이 그 방식일 때까지 기다린다
  // (rotate.md 3e 4단계의 지문 확인). 구독은 방식 표시 파일이 없어도 된다(작업자는 없으면 구독으로 본다, sandbox 배포 전 Secret).
  // 레인마다 맞았는지를 낸다. 시간 초과면 그때까지 맞지 않은 레인이 false다. timeoutSec ≤ 300.
  waitWorkerCredentials(want: Record<WorkerLane, string>, timeoutSec: number, method: BotMethod): Record<WorkerLane, boolean>;
};

// 올리브 비상 정지(supervisor.md §7). 대상 ns·Deployment·Application 이름과 기다림 상한은 명령이 넘긴다.
// 자물쇠의 이름·모양(파드 0개 ResourceQuota, Git 밖)과 replicas 값(0·1)은 core가 고정한다.
// 읽지 못한 것은 던지거나 "unconfirmed"·"unreadable"로 내고, 없음·성공으로 바꾸지 않는다.
// deleting: 같은 이름의 quota에 삭제 시각이 붙었다(모양과 상관없이). 곧 사라지므로 걸린 자물쇠가 아니고, 지우거나 덮을 수도 없다.
export type StopLockState = "absent" | "same" | "different" | "deleting";
// 네임스페이스의 "켠 적 있음" 표식(D-62). set은 값이 정확히 "true"일 때만이다. terminating은 네임스페이스에 삭제 시각이 붙었다.
export type StartMark = "set" | "unset" | "no-namespace" | "terminating";
// Argo CD Application의 동기화 진행. inProgress는 요청된 operation이 있거나 단계가 Running·Terminating일 때다.
export type AppOperation = { inProgress: boolean; phase: "Running" | "Terminating" | "Succeeded" | "Failed" | "Error" | null };
// 실행 파드 한 개. forceDeleting은 지우는 중인데 유예가 0초인 것(강제 삭제)이다. 강제 삭제된 파드는 API에서 곧 사라져
// 이 값으로는 지나간 강제 삭제를 알 수 없다(그 판정은 지우기 전에 적어 둔 UID와 노드 cgroup으로 한다).
export type RunPod = {
  name: string;
  uid: string;
  phase: string | null;
  nodeName: string | null;
  deletionTimestamp: string | null;
  deletionGracePeriodSeconds: number | null;
  terminationGracePeriodSeconds: number | null;
  forceDeleting: boolean;
};
export type StopTarget = { ns: string; deployment: string };
// last: 마지막으로 읽은 spec.replicas, Deployment가 없으면 absent, 읽지 못했으면 unread. rezeroed: 0으로 다시 쓴 횟수.
export type HoldZeroTarget = StopTarget & { last: number | "absent" | "unread"; rezeroed: number; writeFailed: number };
// zero: 상한 안에 끝난 한 회차에서 넘겨받은 Application을 모두 읽었고 어느 것도 진행 중이 아니며, 그 뒤 읽은 모든 대상이 0이었다.
// 그 밖은 unconfirmed(차단됨, replicas 미확정). missingApps는 그 회차에 없던(NotFound) Application으로, 동기화 끝의 증거가 아니다.
export type HoldZero = { result: "zero" | "unconfirmed"; targets: HoldZeroTarget[]; syncing: string[]; unreadApps: string[]; missingApps: string[] };

export type OliveRead = {
  // 그 ns의 "켠 적 있음" 표식. 읽지 못하면 던진다.
  startMark(ns: string): StartMark;
  // 그 ns의 자물쇠. 같은 이름이 다른 모양이면 different.
  stopLock(ns: string): StopLockState;
  // ns argocd의 Application. 없으면 null.
  appOperation(app: string): AppOperation | null;
  // selector는 key=value를 쉼표로 이은 꼴만.
  runPods(ns: string, selector: string): RunPod[];
};

export type OliveWrite = {
  // 값은 0·1만. 강제 삭제 옵션이 들어갈 자리가 없다.
  setReplicas(ns: string, deployment: string, replicas: 0 | 1): void;
  // 그 ns에 "켠 적 있음" 표식을 쓴다(homelab olive start). 키·값은 core 상수이고 지우는 길은 없다.
  markStarted(ns: string): void;
  // 다시 걸어도 같다(same). 다른 모양이면 덮어쓰지 않고 different, 지우는 중인 quota가 있으면 만들 수 없어 deleting.
  stopLockSet(ns: string): "created" | "same" | "different" | "deleting";
  // 같은 모양만 읽은 uid·resourceVersion으로 지운다(충돌하면 다시 읽어 판정, 거듭되면 던진다). 다른 모양이면 지우지 않고 different.
  // deleting은 삭제가 이미 접수됐지만 finalizer로 아직 남은 것이다(없어졌다고 보지 않는다).
  stopLockClear(ns: string): "deleted" | "absent" | "different" | "deleting";
  // 상한까지 지켜보며 0이 아닌 대상은 바로 0을 다시 쓴다(supervisor.md §7.3 6단계). timeoutSec은 1~3600.
  // 각 kubectl 호출의 시간 제한도 남은 시간이고, 상한 뒤에는 새 호출을 시작하지 않으며 상한을 넘긴 회차로는 zero를 내지 않는다.
  holdZero(o: { targets: StopTarget[]; apps: string[]; timeoutSec: number }): HoldZero;
};

// 올리브 감독 파드의 고정 관리 진입점(D-60). 동작 이름만 넘기고 ns·파드 라벨·컨테이너·진입점은 core 상수다.
// holds는 자리 풀기(D-149 ④)의 읽기, runs는 실행 목록의 읽기다. 자리 풀기 쓰기 다섯은 동작 이름이 아니라 OliveReleaseCall로만 간다(값의 꼴을 어댑터가 본다).
export type OliveAdminAction = "status" | "test-job" | "holds" | "runs";
// 시험 작업 넣기의 값 여섯(OLIVE_TEST_JOB_FIELDS). 꼴은 OLIVE_TEST_JOB_VALUE이고 뜻은 감독이 본다.
export type OliveTestJob = { owner: string; key: string; role: string; purpose: string; sourceRef: string; inputDigest: string };
// ready만 실행 대상이다. absent는 파드가 없는 것(꺼 둔 정상 상태일 수 있다)이고, 목록이나 소유 객체를 읽지 못한 것은 이 값이 아니라 던진다.
// not-owned는 셀렉터에 걸린 파드가 감독 Deployment의 것으로 확인되지 않은 것이다. 감독이 없다는 뜻이 아니다.
// pods: absent·not-owned·not-ready는 목록의 파드 수, terminating·multiple은 끝나지 않은 파드 수다.
export type OliveSupervisorMissing = { state: "absent" | "not-owned" | "not-ready" | "terminating" | "multiple"; pods: number };
// argv는 찾은 파드에서 실행할 kubectl argv다(plan이 그대로 보인다). 표시용이고, 실행은 run이 파드를 다시 찾아 만든다.
export type OliveSupervisorTarget = { state: "ready"; pod: string; argv: string[] } | OliveSupervisorMissing;
// 감독이 낸 상태. 수·불리언·좁은 enum만 있고 자유 문자열 칸은 없다.
export type OliveSupervisorStatus = {
  alive: boolean;
  queued: number;
  running: number;
  diagnosis: "active" | "paused";
  stop: "none" | "stopping" | "stopped";
  stopGeneration: number;
  intakeOpen: boolean;
};
// 진입점이 stderr 한 줄에 적은 사유 낱말. refused는 감독이 거절, unreached는 감독에 닿지 못함, no-reply는 붙었지만 답을 받지 못함,
// unknown은 감독이 답했지만 결과를 알려진 값으로 내지 못함이다. word는 그 갈래의 닫힌 목록 안의 값뿐이다.
// detail은 자리 풀기와 계정 쓰기에만 있다: ledger_refused의 장부 거절 이름, write_unknown의 까닭(둘 다 닫힌 목록).
export type OliveAdminReason = { kind: "refused" | "unreached" | "no-reply" | "unknown"; word: string; detail?: string };
// 진입점이 0이 아닌 코드로 끝났다. kubectl의 끝 줄이 원격 종료 코드를 확인한 때만 이 값이다(kubectl 자신의 실패는 아니다).
// reason은 stderr가 정해진 꼴이고 낱말이 코드와 맞을 때만 있고, 아니면 null이다.
export type OliveAdminExit = { state: "exit"; pod: string; code: number; reason: OliveAdminReason | null };
// exec한 뒤의 실패. kubectl: 원격 종료 코드를 확인하지 못한 kubectl 실패, reply: 출력이 정해진 꼴이 아님. 원문은 싣지 않는다.
// exec 전의 실패(파드를 읽지 못함)는 던지므로, 이 값이면 pod에 exec를 보냈다.
export type OliveAdminFailed = { state: "failed"; pod: string; kind: "kubectl" | "reply" };
// unknown: 시간 초과로 결과를 알 수 없다. 꺼짐이나 없음으로 읽지 않는다.
export type OliveAdminOutcome = { state: "reported"; pod: string; status: OliveSupervisorStatus } | { state: "no-target"; target: OliveSupervisorMissing } | { state: "unknown"; pod: string | null } | OliveAdminExit | OliveAdminFailed;
// 시험 작업의 결과. unknown은 실행한 뒤 결과를 확인하지 못한 것이다(시간 초과, 원격 코드가 확인되지 않은 kubectl 실패, 꼴이 다른 출력).
// 장부에 적혔을 수 있다. 실행 전의 실패(파드를 읽지 못함·시간 초과)는 던진다.
export type OliveTestJobOutcome =
  | { state: "accepted"; pod: string; outcome: "created" | "existing"; ref: string }
  | { state: "no-target"; target: OliveSupervisorMissing }
  | { state: "unknown"; pod: string }
  | OliveAdminExit;

// 자리 풀기(D-149 ④). 감독 관리 통로의 olive-holds/v2(옛 판 v1)·olive-release/v1 꼴(olive src/supervisor/admin/protocol.ts)과 같은 칸이다.
export type OliveRunState = "queued" | "preparing" | "running" | "stopping" | "checking" | "ready_result" | "finalized" | "not_started" | "failed_stopped" | "unknown_running" | "cleanup_pending";
// 감독이 앞 상태로 정한 다음 행동. 뜻은 olive README "감독 관리 통로"의 holds 표다.
export type OliveHoldAction = "close_unconfirmed" | "abandon_result" | "wait_cleanup" | "close_store_reset" | "release_hold" | "none";
// closableAt: 관리자 닫기가 닫을 수 있게 되는 시각(감독 시계 epoch ms). null이면 기다려도 닫히지 않는다.
// checkingSince: checking 줄에만, 결과를 기다리기 시작한 장부 시각(감독 시계 epoch ms). 옛 판 v1 감독은 싣지 않아 늘 null이다.
// stopReceiptId: checking 줄에만 있다(결과 포기에 그대로 넘긴다).
export type OliveHoldRun = {
  runId: string;
  kind: "worker" | "session";
  state: OliveRunState;
  executorId: string;
  runGeneration: number;
  accepted: boolean;
  finalizeSent: boolean;
  closableAt: number | null;
  checkingSince: number | null;
  stopReceiptId: string | null;
  next: OliveHoldAction;
};
// heldAt: 관측을 적은 감독 시각(epoch ms). 바꾼 파드는 그 뒤에 떠야 한다.
export type OliveHoldObservation = { observation: number; executorId: string; runId: string; kind: "worker" | "session"; runGeneration: number; why: string; heldAt: number };
// slotFree: 새 작업자 실행이 자리를 받을 수 있는가(감독 장부만 본다. 실행기 저장소 쪽은 모른다). truncated: 뒤의 줄이 빠졌다.
export type OliveHolds = { slotFree: boolean; runs: OliveHoldRun[]; slotHolds: OliveHoldObservation[]; truncated: boolean };
export type OliveAbandonReason = "no_answer" | "not_known" | "unstorable";
// 자리 풀기 쓰기 하나. 칸 이름은 감독 통로(RELEASE_FIELDS)와 같다. 확인 방법과 시각은 감독이 정하므로 칸이 아니다.
// podStartedAt은 쿠버네티스에서 읽은 새 파드의 creationTimestamp(초 단위 내림, epoch ms)다. 지어낸 값을 넣지 않는다(D-97).
export type OliveReleaseCall =
  | { command: "close-unconfirmed" | "close-store-reset"; runId: string; fromState: OliveRunState; podName: string; podStartedAt: number }
  | { command: "abandon-result"; runId: string; reason: OliveAbandonReason; stopReceiptId: string }
  | { command: "release-hold"; executorId: string; runId: string; runGeneration: number; observation: number; podName: string; podStartedAt: number }
  // 닫힌 실행의 확정 멈춤(장부 판 10). checkedBy는 장부의 목록이 늘 수 있어 칸이다. 대상 실행은 holds에 없으므로 앞 상태를 싣지 않는다.
  | { command: "waive-finalize"; executorId: string; runId: string; checkedBy: "store_reset"; podName: string; podStartedAt: number };
// released: 이 쓰기의 대상이 작업자 자리를 놓았다(확정 멈춤은 늘 false). slotFree: 쓰기 뒤에 따로 읽은 "작업자 자리를 쓸 수 있다"(null은 모름).
export type OliveReleaseAnswer = { outcome: "closed" | "abandoned" | "hold_released" | "waived"; runId: string; released: boolean; slotFree: boolean | null };
// unknown: holds는 결과를 읽지 못함, 쓰기는 적혔는지 모름이다. 실행 전 실패(파드를 읽지 못함)는 던진다.
// holds의 failed는 원격 코드가 확인되지 않은 kubectl 실패뿐이다(꼴이 다른 출력은 unknown).
export type OliveHoldsOutcome = { state: "reported"; pod: string; holds: OliveHolds } | { state: "no-target"; target: OliveSupervisorMissing } | { state: "unknown"; pod: string | null } | OliveAdminExit | OliveAdminFailed;
// 실행 목록(olive-runs/v1)의 한 줄. 끝난 까닭은 끝난 상태(finalized, not_started)의 줄에만, 그 줄에는 늘 있다. unknown은 감독의 장부로도 정하지 못한 것이다.
// 함정: not_started이면서 failed인 줄은 관리자가 닫은 실행이라 돌았을 수 있다(olive README "실행 목록").
export type OliveRunRole = "session" | "diagnosis" | "isolated_reader" | "code_author" | "pr_review" | "memory_curator";
export type OliveRunEnd = "completed" | "cancelled" | "deadline" | "failed" | "unknown";
// changedAt: 그 상태가 된 장부 시각(감독 시계 epoch ms).
export type OliveRunLine = { runId: string; role: OliveRunRole; executorId: string; state: OliveRunState; changedAt: number; reason: OliveRunEnd | null };
// 차례는 자리를 쥔 것, 대기, 끝난 것이고 각각 새 것부터다. 배정 전 부탁은 실행 줄이 없어 나오지 않는다. truncated: 뒤의 줄이 빠졌다.
export type OliveRuns = { runs: OliveRunLine[]; truncated: boolean };
// 뜻은 OliveHoldsOutcome과 같다. runs를 모르는 옛 감독이면 진입점의 종료 코드 64다.
export type OliveRunsOutcome = { state: "reported"; pod: string; runs: OliveRuns } | Exclude<OliveHoldsOutcome, { state: "reported" }>;
export type OliveReleaseOutcome = { state: "released"; pod: string; answer: OliveReleaseAnswer } | { state: "no-target"; target: OliveSupervisorMissing } | { state: "unknown"; pod: string | null } | OliveAdminExit;
// 작업자 실행기 Deployment가 소유 사슬(파드 → ReplicaSet → Deployment, UID 대조)로 가진 파드 하나. createdAt은 metadata.creationTimestamp를
// 초 단위로 내린 epoch ms다(실행기가 뜬 시각보다 늦지 않은 값이고 내림은 장부의 거절 쪽이다).
export type OliveWorkerPod = { state: "ready"; name: string; uid: string; createdAt: number } | { state: "absent" | "not-owned" | "not-ready" | "terminating" | "multiple"; pods: number };

// 올리브 계정(본체와 작업자가 쓰는 모델 구독·API 키)의 관리. 감독 관리 통로의 olive-accounts/v2(옛 판 v1도)·olive-account-action/v1 꼴
// (olive src/supervisor/admin/protocol.ts)과 같은 칸이다. 계정은 별칭으로만 온다. 때는 모두 감독 시계의 epoch ms다.
export type OliveAccountMethod = "subscription" | "api_key";
export type OliveAccountSeat = "orchestrator" | "diagnosis" | "isolated_reader" | "code_author" | "pr_review" | "memory_curator";
export type OliveAccountRef = { account: string; method: OliveAccountMethod };
// tokenExpiry는 구독 토큰의 만료다. null은 셀 대상이 아님(등록 밖, 꺼 둠, 구독이 아닌 방식), unknown은 감독이 발급 기록을 읽지 못했거나 아직 읽지 않음이다.
// 칸이 없으면 만료일을 알려 주지 않는 감독의 답이다. null로 바꾸면 "대상 아님"과 섞인다.
export type OliveTokenExpiry = { kind: "unknown" } | { kind: "known"; at: number };
// registered가 거짓이면 등록에서 빠졌는데 장부에 남은 줄이다. waits는 그 계정에서 거절당해 관리자를 기다리는 역할이고 state가 none이어도 있을 수 있다.
export type OliveAccountRow = OliveAccountRef & {
  registered: boolean;
  enabled: boolean;
  state: "none" | "locked" | "limited" | "spend_limited" | "exhausted" | "held";
  cause: "rate_limit" | "usage_limit_reached" | "subscription_auth_failed" | "api_auth_failed" | "workspace_spend_limit" | "api_billing_unclear" | null;
  seenAt: number | null;
  recheckAt: number | null;
  lastSuccessAt: number | null;
  waits: { seat: OliveAccountSeat; cause: "access_policy" | "subscription_billing"; since: number }[];
  tokenExpiry?: OliveTokenExpiry | null;
};
// next는 지금 고르면 나올 후보다. 없으면 idle이 그 까닭이다. pick은 끝이 지나도 남아 있어 살아 있는지는 manual로 본다.
// switching이 거짓이면 감독은 그 역할에 고른 계정을 적기만 하고 실행에는 쓰지 않는다.
export type OliveAccountSeatRow = {
  seat: OliveAccountSeat;
  next: OliveAccountRef | null;
  idle: "no_candidate" | "all_blocked" | "account_waiting" | null;
  manual: "none" | "used" | "blocked" | "expired" | "refused";
  pick: (OliveAccountRef & { pickedAt: number; until: number }) | null;
  switching: boolean;
};
// switching은 v1 답의 맨 위에 있던 값 그대로이고 v2면 null이다. 역할이 바뀌는지는 seats의 switching으로 본다. omitted는 답 한 줄의 상한 때문에 빠진 계정 줄의 수다.
export type OliveAccounts = { at: number; source: "fixed" | "file"; switching: boolean | null; creditsEnabled: boolean; accounts: OliveAccountRow[]; seats: OliveAccountSeatRow[]; omitted: number };
export type OliveAccountWriteCall =
  | { command: "account-use"; account: string; method: OliveAccountMethod; seat: OliveAccountSeat; minutes: number }
  | { command: "account-auto"; seat: OliveAccountSeat }
  | { command: "account-unlock"; account: string; method: "subscription" }
  | { command: "account-resume"; account: string; seat: OliveAccountSeat };
export type OliveAccountCall = { command: "accounts" } | { command: "account-status"; account: string } | OliveAccountWriteCall;
// until과 effect는 picked에만 있다. effect가 blocked면 적었지만 그 계정이 지금 막혀 있다. nothing_to_*은 장부가 그대로라는 뜻이다.
export type OliveAccountAnswer = {
  outcome: "picked" | "pick_cleared" | "nothing_to_clear" | "unlocked" | "nothing_to_unlock" | "resumed" | "nothing_to_resume";
  account: string | null;
  method: OliveAccountMethod | null;
  seat: OliveAccountSeat | null;
  until: number | null;
  effect: "used" | "blocked" | null;
  switching: boolean;
};
// unknown은 실행한 뒤 결과를 확인하지 못한 것이다. 쓰기면 장부에 적혔을 수 있다. 실행 전의 실패(파드를 읽지 못함, 값의 꼴)는 던진다.
export type OliveAccountOutcome =
  | { state: "listed"; pod: string; accounts: OliveAccounts }
  | { state: "written"; pod: string; answer: OliveAccountAnswer }
  | { state: "no-target"; target: OliveSupervisorMissing }
  | { state: "unknown"; pod: string }
  | OliveAdminExit;

export type OlivePinnedRead = { k8s: KubeRead; olive: OliveRead; node: NodeRead };

export type OliveAdminRead = {
  // 대상 파드와 그 파드의 표시용 argv. exec하지 않는다. 읽지 못하면 던지고, 시간 초과는 ExecTimeout이다.
  target(action: "status"): OliveSupervisorTarget;
  target(action: "test-job", job: OliveTestJob): OliveSupervisorTarget;
  target(action: "holds"): OliveSupervisorTarget;
  // 계정 명령의 대상 파드와 표시용 argv. exec하지 않는다.
  accountTarget(call: OliveAccountCall): OliveSupervisorTarget;
  // 대상 목록(targets.yaml)의 kind executor 줄 id로 그 실행기의 파드를 읽는다. get만 하고 exec하지 않는다. 읽지 못하면 던진다.
  workerPod(targetId: string): OliveWorkerPod;
  // kubectl 문맥을 한 번 읽어 모든 kubectl 호출에 그 문맥을 붙인 같은 어댑터. 문맥을 정하지 못하면 null이고 다른 것은 부르지 않았다.
  // kubectl이 없으면 던진다.
  // read는 같은 문맥을 붙인 클러스터·노드 읽기다(stop verify가 파드 소멸과 노드 대조를 한 클러스터로 묶는다).
  pin(): { context: string; admin: OliveAdminRead; read: OlivePinnedRead } | null;
};

// 쓰기 문맥만: kubectl exec는 바꾸는 것이 없어도 쓰기로 판정한다(설계 C.7).
export type OliveAdminWrite = Omit<OliveAdminRead, "pin"> & {
  // read: 같은 문맥을 붙인 클러스터 읽기(대상별 replicas·자물쇠·파드). 감독 호출과 대상별 읽기를 한 클러스터로 묶을 때 쓴다.
  // write.olive는 homelab olive start의 표식·replicas 쓰기가 같은 문맥으로 가는 길이다.
  // bot은 같은 문맥의 현관(봇) 원장 보기다(status --apply의 접수 줄).
  pin(): { context: string; admin: OliveAdminWrite; read: OlivePinnedRead; write: { olive: OliveWrite }; bot: Pick<BotWrite, "frontStop" | "frontStopSet"> } | null;
  // 파드를 다시 찾아 고정 argv를 한 번 실행한다. 재시도하지 않는다. exec 뒤의 실패(꼴이 다른 출력 포함)는 원문 없이 failed로 돌려준다.
  run(action: "status"): OliveAdminOutcome;
  // 시험 작업 한 줄을 넣는다. 같은 규칙으로 파드를 다시 찾아 한 번 실행하고 재시도하지 않는다.
  testJob(job: OliveTestJob): OliveTestJobOutcome;
  // 자리 목록(holds)을 읽는다. 감독 쪽은 읽기지만 exec라 쓰기 문맥에만 있다.
  holds(): OliveHoldsOutcome;
  // 실행 목록(runs)을 읽는다. 규칙은 holds와 같다.
  runs(): OliveRunsOutcome;
  // 자리 풀기 쓰기 하나. 같은 규칙으로 파드를 다시 찾아 한 번 실행하고 재시도하지 않는다.
  release(call: OliveReleaseCall): OliveReleaseOutcome;
  // 계정 명령 하나. 보기도 exec라 쓰기 문맥에만 있다. 같은 규칙으로 파드를 다시 찾아 한 번 실행하고 재시도하지 않는다.
  account(call: OliveAccountCall): OliveAccountOutcome;
};

// 올리브 장부 초기화(D-110·D-176). 감독이 꺼진 것을 확인한 뒤 Argo CD 밖의 일회성 Job으로 초기화 진입점을 한 번 돌린다.
// Job 모양은 core 고정이고 이미지·장부 경로·PVC·보안 칸·자원은 라이브 감독 Deployment에서 읽는다. 명령이 넘기는 값은 없다.
// 확인 하나의 결과. detail은 어긋남의 짧은 낱말·수다(명령이 쉬운 말로 옮긴다). 앞 확인이 어긋나 볼 수 없는 확인은 목록에 없다.
export type OliveLedgerCheckId = "deployment" | "replicas" | "rollout" | "supervisor-pods" | "shape" | "ledger-users" | "pvc" | "stop-lock" | "leftover" | "quota";
export type OliveLedgerCheck = { id: OliveLedgerCheckId; ok: true } | { id: OliveLedgerCheckId; ok: false; detail: string };
export type OliveLedgerJob = { namespace: string; name: string; image: string; ledgerDir: string; pvc: string; limits: { cpu: string; memory: string }; deadlineSec: number; ttlSec: number };
// job은 감독 Deployment의 꼴을 읽어 Job을 만들 수 있을 때만 있다. context가 null이면 kubectl 문맥을 정하지 못해 아무것도 읽지 않았다
// (checks가 비어 있다). 문맥이 있으면 그 실행의 모든 kubectl 호출이 그 문맥으로 갔다.
export type OliveLedgerInspection = { context: string | null; namespace: string; deployment: string; checks: OliveLedgerCheck[]; job: OliveLedgerJob | null };
// 확인을 통과해 쓰기에 들어간 실행의 대상. run()이 그 실행에서 다시 읽은 문맥이고, 만들기·기다림·지우기가 모두 이 문맥으로 갔다.
export type OliveLedgerTarget = { context: string; namespace: string; deployment: string };
// deleted: 판정 뒤 지웠다. kept: 끝나지 않았거나 만들었는지 몰라 지우지 않았다. failed: 지우기를 확인하지 못했다.
export type OliveLedgerCleanup = { state: "deleted" } | { state: "kept" | "failed"; why: string };
// blocked: 확인이 어긋나 Job을 만들지 않았다. not-created: 만들기를 API가 거절했거나 kubectl을 띄우지 못했다(파드 없음).
// created(종료 0)·exists(90)는 성공, failed는 그 밖의 종료 코드, unknown은 종료 코드를 확인하지 못했다(장부가 만들어졌을 수 있다).
export type OliveLedgerOutcome =
  | { state: "blocked"; inspection: OliveLedgerInspection }
  | { state: "not-created"; target: OliveLedgerTarget; job: OliveLedgerJob; why: string }
  | { state: "created"; target: OliveLedgerTarget; job: OliveLedgerJob; cleanup: OliveLedgerCleanup }
  | { state: "exists"; target: OliveLedgerTarget; job: OliveLedgerJob; cleanup: OliveLedgerCleanup }
  | { state: "failed"; target: OliveLedgerTarget; job: OliveLedgerJob; code: number; reason: string | null; kubelet: string | null; cleanup: OliveLedgerCleanup }
  | { state: "unknown"; target: OliveLedgerTarget; job: OliveLedgerJob; why: string; waiting: string | null; cleanup: OliveLedgerCleanup };
export type OliveLedgerRead = {
  // 읽기만 한다. 읽지 못하면 던지고, 시간 초과는 ExecTimeout이다.
  inspect(): OliveLedgerInspection;
};
// 쓰기 문맥만: 확인을 다시 읽어 모두 맞을 때만 Job을 만들고, 끝날 때까지 기다려 판정한 뒤 지운다. 재시도하지 않는다.
export type OliveLedgerWrite = OliveLedgerRead & { run(): OliveLedgerOutcome };

// 이 프로세스가 클러스터 노드 위인지. /etc/machine-id와 Node의 status.nodeInfo.machineID가 하나만 맞아야 node다.
// nodes는 그 클러스터의 Node 수다. 둘 이상이면 이 기계만 보고 클러스터 전체를 말할 수 없다.
export type NodeHost = { state: "node"; node: string; nodes: number } | { state: "not-node" } | { state: "unknown"; reason: string };
// 파드 UID의 cgroup(kubepods.slice 아래 고정 꼴)의 cgroup.events. absent는 그 경로가 없음, empty는 populated 0.
export type PodCgroup = "absent" | "empty" | "populated" | "unreadable";

// 컨테이너 런타임 목록(stop verify --deep)은 없다. 이유는 core/node.ts 머리 주석.
export type NodeRead = {
  host(): NodeHost;
  // 이 노드에 cgroup 폴더가 있는 모든 파드의 UID(올리브가 아닌 파드도). 못 읽거나 모르는 꼴이 섞였으면 unreadable이다.
  podUids(): string[] | "unreadable";
  // uid는 소문자 UUID만(아니면 던진다). sudo 없이 읽는다.
  podCgroup(uid: string): PodCgroup;
};

// homelab olive token add의 자리. checked: 앞 실행이 끊긴 뒤 claude.ai 표를 확인하고 정리했다(자리가 비어 있을 때만 듣는다).
export type OliveTokenTarget = { alias: string; cluster: "prod" | "vm"; checked: boolean };
// 실패는 모두 StopError(종료 코드는 core/olive-token.ts TOKEN_EXIT)다.
export type OliveTokenRead = {
  // 발급해도 되는 자리인지. 값이 있거나 앞 실행이 끝나지 않았으면 던진다. folder: Infisical 폴더가 이미 있는지.
  vacant(t: OliveTokenTarget): { folder: boolean };
  // 그 자리에 든 값의 길이. 없으면 null.
  length(t: OliveTokenTarget): number | null;
};
export type OliveTokenWrite = {
  // 로그인 주소를 알아보는 데까지만 하는 연습. Infisical을 부르지 않고 주소를 내지 않는다. 알아보지 못했으면 던진다.
  rehearse(): Promise<void>;
  // 사람과 물음을 주고받으며 발급하고, 한 번 써 본 뒤 빈 자리에 넣는다.
  issue(t: OliveTokenTarget): Promise<{ length: number }>;
};

export type HttpWrite = {
  // port-forward로 앱 파드에 붙어 헬스 경로의 응답 코드. 경로는 셋만.
  appStatus(ns: string, deployment: string, port: number, path: "/healthz" | "/healthz/db" | "/healthz/cache"): Promise<number>;
};

// app new의 GitHub 쓰기. 본문·경로는 core 고정.
export type AppRepoWrite = {
  createFromTemplate(app: string): void;
  setRepoSettings(app: string): void;
  enableVulnReporting(app: string): void;
  setForkPrApproval(app: string): void;
};

// 래퍼 plan JSON(tools/tf-github.sh plan --plan-json)의 변경 목록. 0·2가 아니면 changes null.
export type PlanChanges = {
  exitCode: number;
  sha: string | null;
  changes: { address: string; mode: "managed" | "data"; actions: string[]; importing: boolean; moved: boolean }[] | null;
};

export type GhResponse = { status: number; json: any };

// mismatch: 검증까지 가서 맞지 않음(policy: 서명자·ref·커밋·runner, signature: 서명, none: attestation 없음).
// unreadable: gh 실행·인증·네트워크 실패로 검증을 끝내지 못함. 둘 다 등록을 멈추지만 다음 행동이 다르다.
export type AttestationCheck = { kind: "verified" } | { kind: "mismatch"; reason: "policy" | "signature" | "none" } | { kind: "unreadable"; why: string };

export type GhRead = {
  // GitHub REST GET. 경로는 repos/ukyi-app/…, orgs/ukyi-app/…, user만.
  get(path: string): GhResponse;
  login(): string;
  // ghcr.io/ukyi-app/<app>@<digest>의 build provenance 서명 검증(gh attestation verify). 서명자·source ref·source digest·
  // self-hosted 거부 조건은 core가 고정한다(github.ts argvFor.attest). 명령은 앱·digest·커밋만 넘긴다.
  verifyAttestation(app: string, digest: string, revision: string): AttestationCheck;
};

export type RepoRead = {
  mainSha(): string;
  // 저장소 파일 원문. 없으면 null.
  readFile(path: string, ref?: string): string | null;
};

export type GhcrRead = {
  // 익명 pull 토큰 응답 코드(C.7 app add: 200이어야 public 이미지).
  anonymousPullStatus(app: string): number;
};

export type ToolName = "kubectl" | "infisical" | "terraform" | "gh" | "git" | "curl" | "jq";

export type ToolsRead = {
  // 버전 출력(stdout). 도구가 없으면 found false.
  version(tool: ToolName): { found: boolean; ok: boolean; output: string };
  ghAuthOk(): boolean;
  infisicalLogin(): "ok" | "missing" | "no";
  // PATH에서 먼저 잡히는 homelab(없으면 null)과 지금 실행 중인 파일, 둘이 같은 파일인지(링크를 따라간 뒤).
  selfOnPath(): { first: string | null; running: string; same: boolean };
};

// github 하위 명령(kind delegate)만 받는다. main을 core 임시 폴더로 fresh clone하고 그 안의 tools/tf-github.sh를 부른다.
export type GithubDelegate = {
  run(sub: "plan" | "verify" | "apply", opts?: { allowDestroy?: boolean }): number;
  planChanges(): PlanChanges;
};

export type Observation = {
  state: State;
  action: Action;
  // 사람용 설명("없음 → 생성"). 값은 넣지 않는다(출력 계층이 다시 막는다).
  detail: string;
  // same이어도 바깥을 기다리면(예 "PR #12 병합 대기") apply 결과가 waiting(3)이 된다.
  wait?: string;
  // 이 단계가 막혔을 때 사람이 할 일.
  next?: string;
  // same이지만 알려 둘 것. 실패로 세지 않고 "주의:" 줄로 보인다(전체 읽기 한 번만).
  warn?: string;
  // same이고 바깥을 기다리는데, 기다리는 동안 뒤 단계를 돌리면 안 될 때(예 "PR #12(앱 멈춤) 병합 대기").
  // apply는 이 단계에서 멈추고 waiting(3), 뒤 단계는 not-run이다. plan은 뒤 단계도 읽어 보인다. same이 아니면 엔진이 거부한다.
  hold?: string;
};

export type ReadCtx = {
  mode: Mode;
  json: boolean;
  // 터미널 요약으로 보일지(terminalSummary 명령이고 터미널, --json·--verbose 아님). 엔진만 본다.
  summary?: boolean;
  // 사람이 친 명령줄(--json 뺌). 다음 행동 문구에 쓴다.
  line: string;
  k8s: KubeRead;
  infisical: InfisicalRead;
  gh: GhRead;
  repo: RepoRead;
  ghcr: GhcrRead;
  tools: ToolsRead;
  web: WebRead;
  bot: BotRead;
  olive: OliveRead;
  oliveAdmin: OliveAdminRead;
  oliveLedger: OliveLedgerRead;
  oliveToken: OliveTokenRead;
  node: NodeRead;
  // kind delegate 명령과 wrapper 표시 명령(app new)에만 있다.
  github?: GithubDelegate;
  engine(plan: Plan): Promise<Result>;
  // 진행 줄. stderr로 간다(stdout은 결과 하나만).
  progress(line: string): void;
};

// Step.apply() 안에서만 존재한다. apply가 끝나면 폐기되어 붙잡아 둔 뒤 쓰면 모든 호출이 막힌다.
export type WriteCtx = {
  k8s: KubeRead & KubeWrite;
  infisical: InfisicalRead & InfisicalWrite;
  gh: GhRead;
  repo: RepoRead;
  ghcr: GhcrRead;
  // 영숫자 40자.
  generatePassword(): Secret;
  // stdin(파이프) 또는 tty(에코 없음)에서 시크릿 한 개. 16자 이상만.
  readSecretInput(prompt: string): Secret;
  // Claude 구독 장기 토큰을 자리(lanes: 대화용, 작업용) 수만큼(homelab bot account add). 기본은 토큰 하나를 모든 자리에 함께 쓴다.
  // separate면 자리마다 따로 받고 같은 값이면 거부한다. tty면 받을 값마다 `claude setup-token`을 가짜 터미널로 띄워 화면에서
  // 토큰 줄을 받는다(화면에는 가려 보인다. 꼴이 다르면 가려진 입력). 파이프면 stdin의 줄 하나가 값 하나다.
  // 값마다 readSecretInput과 같은 검사를 거친다.
  readSetupTokens(lanes: string[], separate: boolean): Promise<Secret[]>;
  // Claude Console API 키(homelab bot account add --by api). 기본·separate·검사는 readSetupTokens와 같고, tty면 가려진 입력이다.
  readApiKeys(lanes: string[], separate: boolean): Promise<Secret[]>;
  // tty에서 한 줄(보임)을 받아 expected와 같으면 true. tty가 아니면 false(파이프로 대신 답할 수 없다).
  confirm(question: string, expected: string): boolean;
  web: WebRead;
  pg: PgWrite;
  valkey: ValkeyWrite;
  http: HttpWrite;
  pgRestore: PgRestoreWrite;
  bot: BotWrite;
  olive: OliveRead & OliveWrite;
  oliveAdmin: OliveAdminWrite;
  oliveLedger: OliveLedgerWrite;
  oliveToken: OliveTokenWrite;
  node: NodeRead;
  // 되풀이해 읽는 명령(olive watch)의 쉼. 앞 읽기가 끝난 뒤에 부르므로 읽기가 겹치지 않는다. 비동기라 쉬는 동안 신호를 받는다.
  pause(ms: number): Promise<void>;
  // wrapper 표시 명령(app new)에만 있다.
  github?: { apply(): number };
  appRepo?: AppRepoWrite;
  progress(line: string): void;
};

// 명령의 run()이 받는 문맥.
export type Ctx = ReadCtx;

export type Step = {
  id: string;
  target: string;
  read(ctx: ReadCtx): Promise<Observation>;
  // 없으면 확인 단계: same이 아니면 명령이 실패한다(apply에서는 아무것도 쓰기 전에).
  apply?(w: WriteCtx, seen: Observation): Promise<void>;
};

export type Plan = {
  command: string;
  app?: string;
  steps: Step[];
  notes?: string[];
  title?: string;
  // 단계 줄 뒤에 그대로 보일 여러 줄 원문(logs). 제어 문자는 출력 계층이 바꾼다.
  body?: string;
  // 없으면 엔진의 기본 다음 행동(pending이면 같은 명령에 --apply).
  next?: (status: Status) => string | null;
  // 터미널 요약(CommandSpec.terminalSummary 명령). 터미널이고 --json·--verbose가 아닐 때만 엔진이 쓴다. 단계 표·notes 대신 보인다.
  summary?: PlanSummary;
};

export type PlanSummary = {
  // 단계 id → 쉬운 말 이름. 진행 줄·plan의 할 일·실패한 단계에 쓴다.
  names: Record<string, string>;
  // 오래 기다리는 단계의 진행 줄(무엇을 얼마나 기다리는지).
  waits?: Record<string, string>;
  // 끝났을 때(done·same) 머리 한 줄, 몇 줄(무엇이 바뀌었나, 지금 상태), 다음에 할 일.
  done(r: Result): { head: string; lines: string[]; next: string | null };
};

// change: 기본 plan, --apply로 실행. read: 상태를 안 바꾼다(--apply는 64). delegate: github 래퍼, 종료 코드 위임.
export type Kind = "change" | "read" | "delegate";

// 명령별 도움말(homelab <명령> -h) 자료. 플래그·인자 설명은 여기 두지 않고 FlagSpec·ArgSpec의 help를 쓴다(파서와 한 곳).
// 글 규칙(cli/README.md "명령 더하기"): 설명 문장은 합니다체, 목록 한 줄(summary·플래그·인자·동작)은 명사형.
// 내부 번호(C.x, Tnn)·스크립트 이름은 쓰지 않고 자세한 절차는 doc의 문서 경로로 돌린다.
export type CommandHelp = {
  // 무엇을 하는지 한두 문장.
  about: string;
  // 한두 개. "homelab <명령> …" 꼴의 argv만(셸 문법 없이, 합성 값). 시험이 실제 파서로 돌려 본다.
  examples: string[];
  // 함께 쓰는 명령 경로("app remove").
  related?: string[];
  // 자세한 절차가 있는 문서(저장소 안 경로와 절).
  doc?: string;
  // 첫 인자가 동작 이름인 명령(bot)의 동작 목록. target은 둘째 인자 자리 표시.
  actions?: { name: string; target?: string; about: string }[];
  // 되돌릴 수 없는 일을 하면 무엇이 사라지는지 한 문장. 있으면 examples에 --apply·--allow-destroy를 싣지 않는다(시험이 잡는다).
  destructive?: string;
};

export type CommandSpec = {
  path: string[];
  // 목록(homelab -h, 묶음 도움말)에 보이는 한 줄. 플래그는 싣지 않는다.
  summary: string;
  help: CommandHelp;
  kind: Kind;
  // delegate만: 래퍼가 상태를 바꾸는지(github apply).
  delegateMode?: "read" | "apply";
  // change 명령이 래퍼 plan JSON과 apply, 앱 저장소 쓰기를 쓴다(app new). ctx.github·w.github·w.appRepo가 생긴다.
  wrapper?: "plan-json";
  // 터미널 요약을 쓰는 명령(account add|use|list). 터미널에서 --json·--verbose가 아니면 Plan.summary로 몇 줄만 보인다.
  terminalSummary?: boolean;
  args: ArgSpec[];
  flags: FlagSpec[];
  run(ctx: ReadCtx, input: Input): Promise<Result>;
};

export function defineCommand(spec: CommandSpec): CommandSpec {
  return spec;
}
