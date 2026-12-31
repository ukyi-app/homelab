// 시크릿 값은 이 객체로만 다닌다. 출력·argv·파일에 값을 두지 않는다(설계 C.7 "어떤 출력에도 시크릿 값이 없다").
// 문자열로 바뀌는 모든 길(toString, 템플릿 문자열, JSON.stringify, console의 inspect)은 값 대신 [secret]을 낸다.
// 명령은 이 모듈을 import할 수 없다(정적 시험). Secret은 core 어댑터가 만들고 명령은 불투명하게 넘기기만 한다.
//
// 원문 추적(출력·argv의 마지막 방어선)은 16자 이상만 한다. 사용자 결정: 짧은 값을 추적하면
// 고정 옵션(--expand=false)·JSON 키("mode")와 겹쳐 정상 출력이 깨지고, 경계 조건으로 줄이면 붙은 원문이 샌다.
// 대신 시크릿 입력은 16자 이상만 받고(MIN_SECRET), 기존의 짧은 값은 Secret 객체로만 들고 출력에 오지 않는 구조로 막는다.
import { freeze, jsonStringify, strIncludes } from "./intrinsics";

export const MIN_SECRET = 16;

const tracked = new Set<string>();

// 원문을 꺼내는 길은 아래 revealSecret 하나다. 클래스에는 원문을 돌려주는 메서드가 없다(공개 reveal()을
// 명령이 부르면 16자 미만 기존 값이 추적 없이 출력·PR 파일로 샌다). 원문은 JS private 필드라 객체 밖에서 읽을 수 없고,
// revealSecret은 이 모듈에만 있어 명령은 import할 수 없다(정적 시험). 해시·같음 비교만 공개한다.
let rawOf: (s: Secret) => string;

export class Secret {
  readonly #raw: string;

  static {
    rawOf = (s) => s.#raw;
  }

  constructor(raw: string) {
    this.#raw = raw;
    freeze(this);
    if (raw.length < MIN_SECRET) return;
    // JSON 출력에서는 "·\ 등이 이스케이프된 꼴로, kubectl 출력에서는 Secret data의 base64 꼴로 나타난다.
    for (const f of [raw, jsonStringify(raw).slice(1, -1), Buffer.from(raw).toString("base64")]) tracked.add(f);
  }

  // 같은지 볼 때 쓰는 해시 앞부분. rotate.md의 `sha256sum | cut -c1-12`와 같은 길이.
  sha256Prefix(n = 12): string {
    return new Bun.CryptoHasher("sha256").update(rawOf(this)).digest("hex").slice(0, Math.min(Math.max(n, 1), 12));
  }

  equals(other: Secret): boolean {
    return other instanceof Secret && rawOf(this) === rawOf(other);
  }

  toString(): string {
    return "[secret]";
  }

  toJSON(): string {
    return "[secret]";
  }

  [Symbol.toPrimitive](): string {
    return "[secret]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[secret]";
  }
}

// core 안에서만 쓴다(stdin 넘김, JSON 해석, 형식 검사). 명령은 이 모듈을 import할 수 없다.
export function revealSecret(s: Secret): string {
  if (!(s instanceof Secret)) throw new Error("Secret이 아니다");
  return rawOf(s);
}

export function isSecret(x: unknown): x is Secret {
  return x instanceof Secret;
}

// 시험 전용: 시험마다 추적 목록을 비운다(cli/test/setup.ts의 beforeEach). 함정: 추적 목록은
// 프로세스 전역이라 bun test가 파일을 한 프로세스에서 돌리면 앞 시험의 가짜 시크릿("a" 16자)이 뒤 시험의 가짜 SHA("a" 40자)를
// 시크릿으로 오인하게 한다. 실행 순서에 따라서만 드러난다. 명령은 이 모듈을 import할 수 없다(정적 시험).
export function resetTrackedForTests(): void {
  tracked.clear();
  gate = null;
}

// 추적 중인 원문이 text에 들어 있는지. 출력과 argv 검사에 쓴다.
export function containsTracked(text: string): boolean {
  for (const raw of tracked) if (strIncludes(text, raw)) return true;
  return false;
}

// 토큰 관문(homelab olive token add). 위 추적은 원문 전체만 보므로, 접히거나 잘린 토큰 조각은 지나간다. 켜면 이 실행이 끝날 때까지
// 출력 계층(output.ts)이 토큰의 머리나 8자 조각이 든 글을 통째로 버린다. 끄는 길은 없다. 다른 명령은 켜지 않아 출력이 그대로다.
export const TOKEN_HEAD = "sk-ant-";
const GATE_WINDOW = 8;
let gate: Set<string> | null = null;

export function armTokenGate(): void {
  gate ??= new Set();
}

// 화면에서 본 토큰 후보. 꼴이 덜 찬 조각도 받는다.
export function watchToken(raw: string): void {
  armTokenGate();
  for (let k = 0; k + GATE_WINDOW <= raw.length; k++) gate!.add(raw.slice(k, k + GATE_WINDOW));
}

export function tokenGateTrips(text: string): boolean {
  if (gate === null) return false;
  // 색 글자나 줄바꿈이 조각 사이에 끼어도 잡는다.
  const flat = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s/g, "");
  if (flat.includes(TOKEN_HEAD)) return true;
  for (let k = 0; k + GATE_WINDOW <= flat.length; k++) if (gate.has(flat.slice(k, k + GATE_WINDOW))) return true;
  return false;
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// 영숫자만 쓴다(rotate.md 3c "32자 이상, 영숫자"). DATABASE_URL·.env 줄에 넣어도 이스케이프가 필요 없다.
// 부르는 곳은 runtime.ts의 쓰기 문맥 하나다(정적 시험). 명령은 apply 안에서 w.generatePassword()로만 얻는다.
export function newPassword(length = 40): Secret {
  // 62의 배수 아래 값만 써 치우침을 없앤다.
  const limit = 256 - (256 % ALNUM.length);
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out += ALNUM[b % ALNUM.length];
    }
  }
  return new Secret(out);
}
