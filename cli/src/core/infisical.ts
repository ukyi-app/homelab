// Infisical 어댑터. 사람의 infisical login을 쓴다. 프로젝트 homelab, 환경 prod(설계 C.6). 다른 자리(PLACES)는 homelab olive token add만 고른다.
// 값은 메모리에서 Secret으로만 다룬다. 출력·argv·파일에 두지 않는다. argv는 여기서만 만든다.
//
// 실측(infisical 0.45.21, 로컬 가짜 API 서버):
// - `secrets get <없는 키>`는 exit 0에 값 "*not found*"를 낸다(표·JSON. --plain은 빈 출력). 그래서 존재는 폴더 목록(`secrets --path`)으로 본다.
// - 목록 JSON은 secretKey·secretValue뿐이다. 마지막 변경 시각(updatedAt)은 CLI로 읽을 수 없다(존재만, lead 결정).
// - `secrets set --file /dev/stdin`은 stdin의 .env 줄을 읽어 값을 요청 본문으로만 보낸다(argv에 값 없음).
//   .env 파싱은 앞뒤 공백을 자르고 양끝 따옴표를 벗긴다. 값 안의 #·$·${}·따옴표는 그대로 간다.
//   줄바꿈이 있으면 다음 줄이 다른 키가 된다. 그래서 setValue가 값 전체 형식을 먼저 본다.
import { jsonParse } from "./intrinsics";
import type { BotMarker, InfisicalRead, InfisicalWrite } from "./command";
import { ExecTimeout, why, type Exec, type ExecResult } from "./exec";
import { PROJECT_ID, SECRET_KEY, fullMatch, hasControl } from "./names";
import { CliError } from "./result";
import { MIN_SECRET, Secret, revealSecret } from "./secret";

export const INFISICAL_ENV = "prod";
export const PROJECT_ENV = "HOMELAB_INFISICAL_PROJECT_ID";
// 클러스터마다의 자리. 시험 클러스터는 프로젝트와 환경이 모두 다르다(docs/runbooks-public/olive-author.md 6절의 CLUSTER와 같은 짝).
export type InfisicalPlace = { env: string; projectEnv: string; project: string };
export const PLACES: Record<"prod" | "vm", InfisicalPlace> = {
  prod: { env: INFISICAL_ENV, projectEnv: PROJECT_ENV, project: "homelab" },
  vm: { env: "dev", projectEnv: "HOMELAB_DEV_PROJECT_ID", project: "homelab-dev" },
};
// /apps/<앱>, /apps/<앱>/postgres 같은 폴더 경로.
const FOLDER = /\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\/[a-z0-9]([a-z0-9-]*[a-z0-9])?)*/;

// 로그인 만료·인증 거부. 값이 실릴 수 있는 호출은 오류 원문을 버리므로, 고정 정규식에 맞았는지(이름)만 받는다
// (exec signals). 원문은 계속 버린다. 0.45.21 바이너리 문구(strings 실측): "Your login session has expired.
// Please run [infisical login]", "You must be logged in ... run [infisical login]", "we couldn't find your logged in details,
// try running [infisical login]". API가 토큰을 거부하면 오류 줄에 [status-code=401]이나 Unauthorized가 실린다.
// 함정: signals는 stdout도 본다. 성공한 목록의 stdout은 값이라 맞을 수 있으니 실패(exit ≠ 0)일 때만 판정한다.
const LOGIN_SIGNALS = { login: /\[infisical login\]|status-code=401\b|\bUnauthorized\b/ };
export const LOGIN_NEXT = "infisical login 뒤 같은 명령을 다시 실행한다";

function loginExpired(r: ExecResult, what: string): void {
  if (r.code !== 0 && r.signals?.includes("login")) throw new CliError(`${what}: Infisical 로그인이 만료됐거나 거부됐다`, LOGIN_NEXT);
}

// 세션 확인. 함정(0.45.21 실측, 가짜 HOME + 로컬 수신기): 세션이 없거나 만료면 secrets 목록·set·delete·folders와
// user get token이 스스로 `infisical login`을 띄우고 부모 stdio를 넘긴다(packages/util/auth.go EstablishUserLoginSession).
// stdin이 터미널이 아니면 로그인은 브라우저 콜백을 최대 10분 기다린다(packages/cmd/login.go browserCliLogin). 그래서 이 CLI는
// 시간 제한(읽기 30초·쓰기 120초)까지 멈춘 뒤 "시간 초과"를 내고, 죽인 자식이 띄운 login은 로컬 포트를 연 채 남는다.
// `profile list`는 로그인을 띄우지 않고 같은 판정(IsJWTExpired, 30초 여유)을 SESSION 칸에 낸다. 그래서 Infisical을
// 부르기 직전마다 이 칸을 보고, active가 아니면 부르지 않는다.
export type Session = "active" | "inactive" | "missing";

// 0.45.21 출력 모양: 머리 줄 "CURRENT  NAME  EMAIL  ORGANIZATION  SESSION  DOMAIN  DIRECTORY SCOPES"(tabwriter 정렬),
// 지금 프로필 줄은 "*"로 시작하고 SESSION 칸은 active·active (+N org)·expired·none이다. 프로필이 없으면 stdout이 비고
// exit 0이다(안내는 stderr). 표가 있어도 * 줄이 없으면 고른 프로필이 없어 데이터 호출이 로그인을 띄운다.
// 그 밖의 모양이나 실패는 "읽지 못함"으로 던진다(세션 없음으로 바꿔 읽지 않는다).
export function sessionOf(r: ExecResult): Session {
  if (r.errKind === "not-found") return "missing";
  if (r.errKind === "timeout") throw new ExecTimeout("Infisical 로그인 확인: 시간 초과");
  if (r.code !== 0) throw new Error(`Infisical 로그인 확인: ${why(r)}`);
  if (r.stdout.trim() === "") return "inactive";
  const lines = r.stdout.split("\n");
  const col = lines[0].startsWith("CURRENT") ? lines[0].indexOf("  SESSION  ") : -1;
  if (col < 0) throw new Error("Infisical 로그인 확인: profile list 모양이 다르다");
  const current = lines.filter((l) => l.startsWith("*"));
  if (current.length === 0) return "inactive";
  if (current.length > 1) throw new Error("Infisical 로그인 확인: 지금 프로필이 둘 이상이다");
  // tabwriter는 칸 너비를 코드 포인트 수로 센다. JS 문자열 색인은 UTF-16 단위라 BMP 밖 문자(이모지 등)가 앞 칸에 있으면
  // 어긋나므로 줄을 코드 포인트 배열로 바꿔 자른다(머리 줄은 ASCII라 indexOf 값이 그대로 코드 포인트 위치다).
  const state = Array.from(current[0]).slice(col + 2).join("").split(" ")[0];
  if (state === "active") return "active";
  if (state === "expired" || state === "none") return "inactive";
  throw new Error("Infisical 로그인 확인: SESSION 칸을 읽지 못했다");
}

// 어댑터의 모든 Infisical 호출이 이 exec를 거친다. 확인과 호출 사이 틈은 IsJWTExpired의 30초 여유보다 짧다.
function sessionChecked(exec: Exec): Exec {
  return (argv, opts) => {
    const s = sessionOf(exec(argvFor.session()));
    if (s === "missing") throw new Error("Infisical 로그인 확인: 명령이 없다");
    if (s === "inactive") throw new CliError("Infisical 로그인이 없거나 만료됐다(로그인 화면을 띄우지 않고 멈췄다)", LOGIN_NEXT);
    return exec(argv, opts);
  };
}

// 프로젝트 ID 정하기. lead 결정: 환경변수, 없고 tty면 한 번 묻기, 아니면 실패 + 다음 행동. 값은 저장소에 두지 않는다.
export type ProjectSource = { env: Record<string, string | undefined>; isTTY: boolean; ask: (q: string) => string | null };

export function projectResolver(src: ProjectSource, place: InfisicalPlace = PLACES.prod): { id: () => string; status: () => "ok" | "missing" | "invalid" } {
  const name = place.projectEnv;
  let cached: string | undefined;
  // 한 실행에 한 번만 묻는다. 답이 틀려도 다시 묻지 않고 같은 실패를 낸다(단계마다 다시 물으면 사람이 같은 값을 거듭 친다).
  let answer: string | undefined;
  let asked = false;
  return {
    status() {
      const v = src.env[name];
      if (v === undefined || v === "") return "missing";
      return fullMatch(PROJECT_ID, v) ? "ok" : "invalid";
    },
    id() {
      if (cached) return cached;
      let v = src.env[name];
      if ((v === undefined || v === "") && src.isTTY) {
        if (!asked) {
          asked = true;
          // 값은 CLI가 저장하지 않는다(설계 C.7 자체 상태 저장소 없음). 매번 묻지 않게 하는 길은 사람의 셸 설정이다.
          answer = src.ask(`매번 묻지 않게 하려면 셸 설정에 export ${name}=<ID>를 둔다\nInfisical ${place.project} project ID: `) ?? undefined;
        }
        v = answer;
      }
      if (v === undefined || v === "") throw new CliError(`${name}가 없다`, `export ${name}=<${place.project} project ID> 뒤 다시 실행한다`);
      if (!fullMatch(PROJECT_ID, v)) throw new CliError(`${name} 형식이 아니다(UUID)`, `${name}를 Infisical 프로젝트 설정의 ID로 고친다`);
      cached = v;
      return v;
    },
  };
}

function checkFolder(path: string): void {
  if (!fullMatch(FOLDER, path)) throw new Error("Infisical 폴더 경로 형식이 아니다");
}

function checkKey(key: string): void {
  if (!fullMatch(SECRET_KEY, key)) throw new Error("Infisical 키 이름 형식이 아니다");
}

function base(project: string, path: string, env: string): string[] {
  return ["--path", path, "--env", env, "--projectId", project, "--silent"];
}

// argv 꼴. 시험 장치(cli/test/harness.ts)도 이 함수로 스텁 규칙을 만들어 어댑터와 어긋나지 않게 한다.
export const argvFor = {
  session: () => ["infisical", "profile", "list"],
  list: (project: string, path: string, env = INFISICAL_ENV) => ["infisical", "secrets", ...base(project, path, env), "-o", "json", "--include-imports=false", "--expand=false", "--secret-overriding=false"],
  set: (project: string, path: string, env = INFISICAL_ENV) => ["infisical", "secrets", "set", "--file", "/dev/stdin", ...base(project, path, env), "--type", "shared"],
  remove: (project: string, path: string, key: string, env = INFISICAL_ENV) => ["infisical", "secrets", "delete", key, ...base(project, path, env), "--type", "shared"],
  folders: (project: string, parent: string, env = INFISICAL_ENV) => ["infisical", "secrets", "folders", "get", "--path", parent, "--env", env, "--projectId", project, "-o", "json", "--silent"],
  createFolder: (project: string, parent: string, name: string, env = INFISICAL_ENV) => ["infisical", "secrets", "folders", "create", "--name", name, "--path", parent, "--env", env, "--projectId", project, "--silent"],
};

// /apps/x/postgres → [["/", "apps"], ["/apps", "x"], ["/apps/x", "postgres"]]. 바깥부터 만든다.
function folderPieces(path: string): [string, string][] {
  const parts = path.split("/").filter(Boolean);
  return parts.map((name, i) => [i === 0 ? "/" : `/${parts.slice(0, i).join("/")}`, name]);
}

// 폴더 목록 JSON에서 이름만. 실측(0.45.21 바이너리 + 가짜 API, packages/cmd/folder.go): 항목은
// {folderId, folderName, folderPath}이고 빈 목록은 null이다. 그 밖의 모양이면 던진다.
function folderNames(exec: Exec, project: string, parent: string, env: string): string[] {
  const r = exec(argvFor.folders(project, parent, env), { signals: LOGIN_SIGNALS });
  if (r.errKind === "timeout") throw new ExecTimeout(`Infisical ${parent} 폴더 목록: 시간 초과`);
  loginExpired(r, `Infisical ${parent} 폴더 목록`);
  if (r.code !== 0) throw new Error(`Infisical ${parent} 폴더 목록: ${why(r)}`);
  let parsed: unknown;
  try {
    parsed = jsonParse(r.stdout.trim());
  } catch {
    throw new Error(`Infisical ${parent} 폴더 목록: JSON이 아니다`);
  }
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) throw new Error(`Infisical ${parent} 폴더 목록: 배열이 아니다`);
  return parsed.map((f) => {
    if (typeof (f as { folderName?: unknown })?.folderName !== "string") throw new Error(`Infisical ${parent} 폴더 목록: 모양이 다르다`);
    return (f as { folderName: string }).folderName;
  });
}

// .env 한 줄로 왕복하고 16자 이상인 값만 받는다(위 실측, 사용자 결정). 틀리면 이유, 맞으면 null.
export function valueProblem(value: Secret): string | null {
  const v = revealSecret(value);
  if (v.length < MIN_SECRET) return `값이 ${MIN_SECRET}자보다 짧다`;
  if (hasControl(v)) return "값에 줄바꿈·탭·제어 문자가 있다";
  // U+FFFD는 잘못 디코딩된 입력의 흔적이다(바이트 단위 디코딩 함정). 받으면 입력과 다른 값이 저장된다.
  if (v.includes("\uFFFD")) return "값에 깨진 문자(U+FFFD)가 있다";
  if (/^\s|\s$/.test(v)) return "값이 공백으로 시작하거나 끝난다(Infisical CLI가 자른다)";
  if (/^["'`]|["'`]$/.test(v)) return "값이 따옴표로 시작하거나 끝난다(Infisical CLI가 벗긴다)";
  return null;
}

export function infisicalRead(raw: Exec, project: ReturnType<typeof projectResolver>, place: InfisicalPlace = PLACES.prod): InfisicalRead & { getValues(path: string, keys: string[]): (Secret | null)[] } {
  const exec = sessionChecked(raw);
  // 폴더 목록을 읽어 키 이름과, 원하는 키의 값을 낸다. 가져온(import) 키와 개인 덮어쓰기는 빼고 이 폴더의 shared 키만 본다.
  // 다른 키의 값은 Secret으로도 남기지 않고 버린다(필요 없는 값을 들고 다니지 않는다).
  const readFolder = (path: string, want: string[] = []): { keys: string[]; values: (Secret | null)[] } => {
    checkFolder(path);
    const r = exec(argvFor.list(project.id(), path, place.env), { secretStdout: true, signals: LOGIN_SIGNALS });
    if (r.errKind === "timeout") throw new ExecTimeout(`Infisical ${path} 목록: 시간 초과`);
    loginExpired(r, `Infisical ${path} 목록`);
    if (r.code !== 0 || !r.stdoutSecret) throw new Error(`Infisical ${path} 목록: ${why(r)}`);
    let parsed: unknown;
    try {
      parsed = jsonParse(revealSecret(r.stdoutSecret));
    } catch {
      throw new Error(`Infisical ${path} 목록: JSON이 아니다`);
    }
    // 빈 폴더는 null이다(0.45.21 실측: packages/cmd/secrets.go가 빈 slice를 그대로 직렬화). 폴더 목록과 같다.
    if (parsed === null) parsed = [];
    if (!Array.isArray(parsed)) throw new Error(`Infisical ${path} 목록: 배열이 아니다`);
    const keys: string[] = [];
    const values: (Secret | null)[] = want.map(() => null);
    for (const item of parsed) {
      if (typeof item?.secretKey !== "string" || typeof item?.secretValue !== "string") throw new Error(`Infisical ${path} 목록: 모양이 다르다`);
      keys.push(item.secretKey);
      const at = want.indexOf(item.secretKey);
      if (at >= 0) values[at] = new Secret(item.secretValue);
    }
    return { keys: keys.sort(), values };
  };
  return {
    folderExists(path) {
      checkFolder(path);
      const [parent, name] = folderPieces(path).at(-1)!;
      return folderNames(exec, project.id(), parent, place.env).includes(name);
    },
    has(path, key) {
      checkKey(key);
      return readFolder(path).keys.includes(key);
    },
    listKeys(path) {
      return readFolder(path).keys;
    },
    getValue(path, key) {
      checkKey(key);
      return readFolder(path, [key]).values[0];
    },
    getValues(path, keys) {
      keys.forEach(checkKey);
      return readFolder(path, keys).values;
    },
    valueHash(path, key) {
      checkKey(key);
      return readFolder(path, [key]).values[0]?.sha256Prefix(12) ?? null;
    },
    projectStatus: () => project.status(),
  };
}

const MARKERS: readonly BotMarker[] = ["subscription", "api", "unset"];

// 토큰 발급 기록(olive-token.ts의 TOKEN_ISSUE 칸). 비밀이 아닌 글이고, 이 꼴이 아니면 쓰지 않아 다른 값이 섞이지 않는다.
const ISO = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z`;
const ISSUE_NOTE = new RegExp(`(started|issued|none) ${ISO}|stored issued=${ISO} stored=${ISO}`);
export type IssueNote = "started" | "issued" | "none" | "stored";
// 읽은 기록의 종류. 쓸 때와 같은 꼴만 알아보고, 아니면 null이다.
export const issueNoteOf = (note: string): IssueNote | null => (fullMatch(ISSUE_NOTE, note) ? (note.split(" ")[0] as IssueNote) : null);

export function infisicalWrite(raw: Exec, project: ReturnType<typeof projectResolver>, place: InfisicalPlace = PLACES.prod): InfisicalWrite & { setIssueNote(path: string, key: string, note: string): void } {
  const exec = sessionChecked(raw);
  // 비밀이 아닌 값이라 문자열 그대로 넘긴다(Secret으로 감싸면 출력 추적 목록에 들어간다). 경로는 setValue와 같다.
  const setPlain = (path: string, key: string, value: string) => {
    const r = exec(argvFor.set(project.id(), path, place.env), { input: `${key}=${value}\n`, signals: LOGIN_SIGNALS });
    if (r.errKind === "timeout") throw new ExecTimeout(`Infisical ${path}/${key} 쓰기: 시간 초과(결과 미상)`);
    loginExpired(r, `Infisical ${path}/${key} 쓰기`);
    if (r.code !== 0) throw new Error(`Infisical ${path}/${key} 쓰기: ${why(r)}`);
  };
  return {
    setValue(path, key, value) {
      checkFolder(path);
      checkKey(key);
      const problem = valueProblem(value);
      if (problem) throw new Error(`Infisical ${path}/${key}: ${problem}`);
      const line = new Secret(`${key}=${revealSecret(value)}\n`);
      const r = exec(argvFor.set(project.id(), path, place.env), { input: line, signals: LOGIN_SIGNALS });
      if (r.errKind === "timeout") throw new ExecTimeout(`Infisical ${path}/${key} 쓰기: 시간 초과(결과 미상)`);
      loginExpired(r, `Infisical ${path}/${key} 쓰기`);
      // 성공 표에는 값이 가려져(******) 나오지만 쓰지 않는다.
      if (r.code !== 0) throw new Error(`Infisical ${path}/${key} 쓰기: ${why(r)}`);
    },
    setMarker(path, key, value) {
      checkFolder(path);
      checkKey(key);
      if (!MARKERS.includes(value)) throw new Error(`Infisical ${path}/${key}: 고정 값(${MARKERS.join("·")})만 쓴다`);
      setPlain(path, key, value);
    },
    setIssueNote(path, key, note) {
      checkFolder(path);
      checkKey(key);
      if (issueNoteOf(note) === null) throw new Error(`Infisical ${path}/${key}: 발급 기록의 꼴이 아니다`);
      setPlain(path, key, note);
    },
    createFolder(path) {
      checkFolder(path);
      for (const [parent, name] of folderPieces(path)) {
        if (folderNames(exec, project.id(), parent, place.env).includes(name)) continue;
        const r = exec(argvFor.createFolder(project.id(), parent, name, place.env), { signals: LOGIN_SIGNALS });
        if (r.errKind === "timeout") throw new ExecTimeout(`Infisical ${parent}/${name} 폴더 만들기: 시간 초과(결과 미상)`);
        loginExpired(r, `Infisical ${parent}/${name} 폴더 만들기`);
        if (r.code !== 0) throw new Error(`Infisical ${parent}/${name} 폴더 만들기: ${why(r)}`);
      }
    },
    removeKey(path, key) {
      checkFolder(path);
      checkKey(key);
      const r = exec(argvFor.remove(project.id(), path, key, place.env), { signals: LOGIN_SIGNALS });
      if (r.errKind === "timeout") throw new ExecTimeout(`Infisical ${path}/${key} 삭제: 시간 초과(결과 미상)`);
      loginExpired(r, `Infisical ${path}/${key} 삭제`);
      if (r.code !== 0) throw new Error(`Infisical ${path}/${key} 삭제: ${why(r)}`);
    },
  };
}
