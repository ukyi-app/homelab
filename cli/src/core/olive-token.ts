// homelab olive token add의 몸통: 모델 계정의 1년 토큰을 화면에 내지 않고 한 번만 발급해 Infisical에 넣는다.
// - 자식(claude setup-token)의 글은 Screen에만 들어간다. 밖으로 나가는 것은 아래 say의 문장과 확인한 로그인 주소뿐이고,
//   모두 출력 계층의 토큰 관문(secret.ts armTokenGate)을 지난다. 알아보지 못하면 아무것도 내지 않고 정한 코드로 멈춘다.
// - 발급은 되돌릴 수 없고 관리자의 승인이 든다. 그래서 막힐 것은 발급 앞에서 모두 보고, 발급한 뒤의 실패는 같은 토큰으로 이어 간다.
// - 덮어쓰기, 지우기, 토큰 끊기는 하지 않는다.
import type { OliveTokenRead, OliveTokenTarget, OliveTokenWrite } from "./command";
import { TOKEN_CLAUDE_DIRS, TOKEN_COLS, TOKEN_ROWS, makeTokenClaude, type Exec, type TokenClaude } from "./exec";
import { LOGIN_NEXT, PLACES, infisicalRead, infisicalWrite, projectResolver } from "./infisical";
import { openKeys, type Keys } from "./input";
import { jsonParse } from "./intrinsics";
import { botAccountFolder, kst, kstSeconds } from "./names";
import { writeStderr } from "./output";
import { CliError, StopError } from "./result";
import { Secret, armTokenGate, revealSecret, watchToken } from "./secret";
import { beforeCleanup, removeTempDir, tempDir } from "./temp";
import { Screen } from "./token-screen";

const KEY = "CLAUDE_CODE_OAUTH_TOKEN";
// 발급의 기록. 비밀이 아니고 토큰과 같은 폴더에 둔다. 클러스터로는 가지 않는다: 올리브의 ExternalSecret은 토큰 키 하나만 옮긴다
// (platform/olive/templates/supervisor-externalsecrets.yaml, model-relays.yaml의 remoteRef.key. 시험 olive-token-add가 본다).
const NOTE = "TOKEN_ISSUE";

// 멈춘 까닭마다 다음 행동이 달라 종료 코드를 가른다. 뜻과 할 일은 cli/README.md의 표가 사람용이고, 시험이 두 곳의 숫자를 견준다.
export const TOKEN_EXIT = { prepare: 10, session: 12, exists: 13, abandoned: 20, unread: 35, screen: 36, account: 37, rehearseToken: 38, rehearseLeft: 39, pending: 40, cancelled: 130 } as const;

const REPORT = "담당에게 알린다";
const NONE_MADE = "토큰은 만들지 않았다";

const say = (text: string): void => writeStderr(`${text.replace(/\n/g, "\r\n")}\r\n`);
const utc = (d: Date) => `${d.toISOString().slice(0, 19)}Z`;

type Folder = { exists: boolean; token: Secret | null; note: string | null };
type Read = ReturnType<typeof infisicalRead>;
type ProjectFor = (cluster: OliveTokenTarget["cluster"]) => ReturnType<typeof projectResolver>;

const placeName = (t: OliveTokenTarget) => `${t.cluster === "vm" ? "시험 클러스터" : "운영"} ${botAccountFolder(t.alias)}/${KEY}`;

// 발급 앞의 실패. 아직 토큰이 없어 고친 뒤 같은 명령을 다시 하면 된다.
function preparing<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof StopError) throw e;
    const next = e instanceof CliError ? e.next : "원인을 고친 뒤 같은 명령을 다시 실행한다";
    throw new StopError(`${(e as Error).message}. ${NONE_MADE}`, next, next === LOGIN_NEXT ? TOKEN_EXIT.session : TOKEN_EXIT.prepare);
  }
}

function look(read: Read, folder: string): Folder {
  if (!read.folderExists(folder)) return { exists: false, token: null, note: null };
  const [token, note] = read.getValues(folder, [KEY, NOTE]);
  return { exists: true, token, note: note === null ? null : revealSecret(note) };
}

// 발급해도 되는 자리인지. 값은 견주지 않고 있는지와 길이만 말한다.
function vacant(read: Read, t: OliveTokenTarget): Folder {
  const f = preparing(() => look(read, botAccountFolder(t.alias)));
  if (f.token !== null) throw new StopError(`${placeName(t)} 자리에 값이 이미 있다(길이 ${revealSecret(f.token).length}). 덮어쓰지 않는다. ${NONE_MADE}`, "별칭을 다시 본다. 있는 토큰을 바꾸는 일이면 docs/runbooks-public/olive-prod.md 4절을 따른다", TOKEN_EXIT.exists);
  // 모르는 글도 끝나지 않은 것으로 본다. 두 번 발급하는 쪽보다 멈추는 쪽이 낫다.
  if (f.note !== null && !/^(stored|none) /.test(f.note) && !t.checked)
    throw new StopError("앞 실행이 발급을 시작하고 끝내지 못했다. 토큰이 이미 생겼을 수 있어 새로 만들지 않는다", "그 계정의 claude.ai 표에서 그때 생긴 줄을 확인하고 정리한 뒤에만 --checked 를 붙여 다시 실행한다", TOKEN_EXIT.pending);
  return f;
}

export function oliveTokenRead(exec: Exec, projectFor: ProjectFor): OliveTokenRead {
  const reader = (t: OliveTokenTarget) => infisicalRead(exec, projectFor(t.cluster), PLACES[t.cluster]);
  return {
    vacant: (t) => ({ folder: vacant(reader(t), t).exists }),
    length(t) {
      const token = look(reader(t), botAccountFolder(t.alias)).token;
      return token === null ? null : revealSecret(token).length;
    },
  };
}

type Verdict = "ok" | "auth" | "limit" | "net" | "odd";
function verdictOf(r: { code: number | null; signal?: string; stdout: string }): Verdict {
  let v: { type?: string; is_error?: boolean; result?: string; api_error_status?: number | null; terminal_reason?: string } | null;
  try {
    v = jsonParse(r.stdout) as typeof v;
  } catch {
    return r.signal ? "net" : "odd";
  }
  if (v?.type !== "result") return "odd";
  if (v.is_error === false && r.code === 0 && /\bOK\b/i.test(v.result ?? "")) return "ok";
  if (v.api_error_status === 401 || v.api_error_status === 403) return "auth";
  if (v.api_error_status === 429) return "limit";
  return v.terminal_reason === "api_error" ? "net" : "odd";
}
const NOT_PROBED: Record<"limit" | "net" | "odd", string> = { limit: "계정이 사용 한도에 걸려", net: "Claude 서버에 닿지 못해", odd: "답을 읽지 못해" };

export type TokenOpts = {
  env: Record<string, string | undefined>;
  live: () => boolean;
  alive: () => void;
  // stdin과 stderr가 모두 사람 터미널인지.
  isTTY: boolean;
  // 발급한 뒤 화면이 이만큼 조용하면 자식이 스스로 끝나지 않아도 끝낸다.
  quietMs: number;
  // 로그인 주소를 기다리는 상한.
  urlMs: number;
};
const LOGIN_WAIT_MS = 600_000;
// 주소는 이만큼 조용해진 뒤에 읽는다(그리는 중의 앞 조각을 주소로 보지 않게).
const DRAWN_MS = 200;

// 자식을 띄우고 화면을 메모리에 그린다.
function watch(claude: TokenClaude, onIssued: () => void) {
  const screen = new Screen(TOKEN_COLS, TOKEN_ROWS);
  let last = Date.now();
  let issued: Date | null = null;
  let broken = false;
  const child = claude.login((text) => {
    last = Date.now();
    try {
      screen.feed(text);
    } catch {
      // 읽지 못한 화면은 알아보지 못한 것이다. 원문이 든 오류를 밖으로 던지지 않는다.
      broken = true;
    }
    if (issued === null && screen.issued()) {
      issued = new Date();
      onIssued();
    }
  });
  return { screen, child, quiet: () => Date.now() - last, issuedAt: () => issued, broken: () => broken };
}

export function oliveTokenWrite(exec: Exec, readExec: Exec, projectFor: ProjectFor, o: TokenOpts): OliveTokenWrite {
  // 자식이 쓸 빈 폴더와 자식. 폴더는 0700이고(mkdtemp) 신호로 끝나도 지운다(temp.ts).
  const open = (): { dir: string; claude: TokenClaude } => {
    armTokenGate();
    const dir = tempDir("olive-token", TOKEN_CLAUDE_DIRS);
    const claude = makeTokenClaude({ env: o.env, live: o.live, dir });
    if (claude === null) {
      removeTempDir(dir);
      throw new StopError(`claude(Claude Code CLI)가 이 기기의 PATH에 없다. ${NONE_MADE}`, "Claude Code CLI를 설치한 기기에서 다시 실행한다", TOKEN_EXIT.prepare);
    }
    return { dir, claude };
  };

  return {
    // 연습. 로그인 주소를 알아보는 데까지만 하고 끝낸다. 주소를 내지 않고, 자식에게 아무것도 치지 않고, Infisical을 부르지 않는다.
    async rehearse() {
      o.alive();
      const { dir, claude } = open();
      let url: string | null = null;
      const w = watch(claude, () => {});
      const started = Date.now();
      while (url === null && !w.screen.headShown() && !w.broken() && Date.now() - started < o.urlMs) {
        await Bun.sleep(50);
        if (w.quiet() < DRAWN_MS) continue;
        url = w.screen.loginUrl();
        if (w.child.ended()) break;
      }
      const left = await w.child.end();
      const folderLeft = !removeTempDir(dir);
      const host = url === null ? null : new URL(url).hostname;
      say(`남은 것 확인: 자식 프로세스 ${left > 0 ? `${left}개 남음` : "없음"}, 임시 폴더 ${folderLeft ? "남음" : "없음"}`);
      if (w.screen.headShown()) throw new StopError("연습 중에 토큰 꼴이 화면에 보였다. 값은 내지 않았다", `진짜 발급을 하지 않고 ${REPORT}`, TOKEN_EXIT.rehearseToken);
      if (left > 0 || folderLeft) throw new StopError(`연습이 ${[left > 0 ? "자식 프로세스" : "", folderLeft ? `임시 폴더(${dir})` : ""].filter(Boolean).join("와 ")}를 남겼다`, `남은 것을 치우고 ${REPORT}`, TOKEN_EXIT.rehearseLeft);
      if (host === null) throw new StopError("로그인 주소를 알아보지 못했다. 진짜 발급도 여기서 멈춘다", `진짜 발급을 하지 않고 ${REPORT}`, TOKEN_EXIT.screen);
      say(`주소를 알아봤습니다(호스트 ${host}). 주소는 내지 않습니다. 로그인하지 않아 토큰은 생기지 않았습니다.`);
      return { host };
    },

    async issue(t) {
      o.alive();
      if (!o.isTTY) throw new StopError(`터미널에서 직접 실행해야 한다(stdin과 stderr가 모두 터미널). ${NONE_MADE}`, "터미널에서 같은 명령을 다시 실행한다", TOKEN_EXIT.prepare);
      const place = PLACES[t.cluster];
      const read = infisicalRead(readExec, projectFor(t.cluster), place);
      const write = infisicalWrite(exec, projectFor(t.cluster), place);
      const folder = botAccountFolder(t.alias);
      const note = (text: string): boolean => {
        try {
          write.setIssueNote(folder, NOTE, text);
          return true;
        } catch {
          return false;
        }
      };

      let stage: "before" | "started" | "shown" | "issued" = "before";
      let warned = false;
      let aborted = false;
      let abort!: () => void;
      const aborting = new Promise<null>((ok) => (abort = () => ok(null)));
      const { dir, claude } = open();
      let keys: Keys;
      const forget = beforeCleanup(() => keys?.close());
      const stopped = () =>
        stage === "issued"
          ? new StopError("멈췄다. 만든 토큰은 넣지 않았다", `다시 만들지 말고 ${REPORT}`, TOKEN_EXIT.abandoned)
          : stage === "shown"
            ? new StopError("멈췄다. 주소를 승인했으면 토큰이 생겼을 수 있다", `그 계정의 claude.ai 표에 새 줄이 있는지 보고 ${REPORT}`, TOKEN_EXIT.abandoned)
            : new StopError(`멈췄다. ${NONE_MADE}`, "하려면 같은 명령을 다시 실행한다", TOKEN_EXIT.cancelled);
      const during = async <T>(p: Promise<T>): Promise<T> => {
        const r = await Promise.race([p.then((value) => ({ value })), aborting]);
        if (r === null) throw stopped();
        return r.value;
      };
      const ask = (question: string): Promise<string> => {
        say(question);
        return during(keys.line());
      };

      keys = openKeys(() => {
        // 값이 메모리에만 있는 동안의 Ctrl-C 한 번은 실수로 본다.
        if (stage === "issued" && !warned) {
          warned = true;
          say("토큰이 이미 만들어졌습니다. 정말 버리려면 Ctrl+C를 한 번 더 누르세요.");
          return;
        }
        aborted = true;
        abort();
      });
      try {
        preparing(() => {
          if (!read.folderExists(folder)) write.createFolder(folder);
        });
        await ask(`준비됐습니다. 넣을 자리: ${placeName(t)}\n토큰은 하나만 만듭니다. 시작하려면 Enter를 누르세요.`);
        // 물음에서 오래 기다렸을 수 있어 다시 본다.
        vacant(read, t);
        // 먼저 써서, 쓰기가 막혔으면 발급 앞에서 드러나고 끊긴 뒤의 다음 실행이 새로 만들지 않는다.
        try {
          preparing(() => write.setIssueNote(folder, NOTE, `started ${utc(new Date())}`));
        } catch (e) {
          // 시간 초과면 적혔을 수 있다. 발급한 적이 없으니 다음 실행이 막히지 않게 덮는다.
          note(`none ${utc(new Date())}`);
          throw e;
        }
        stage = "started";

        // ---- 로그인과 발급
        let shownAt: Date | null = null;
        // 끝난 뒤에도 코드를 기다리면 다음 물음의 답을 가로챈다.
        let listening = true;
        const w = watch(claude, () => (stage = "issued"));
        try {
          const started = Date.now();
          for (;;) {
            await Bun.sleep(50);
            if (aborted || w.broken()) break;
            if (shownAt === null && w.issuedAt() === null && w.quiet() >= DRAWN_MS) {
              const url = w.screen.loginUrl();
              if (url !== null) {
                shownAt = new Date();
                stage = "shown";
                say(`\n아래 주소를 토큰을 만들 계정으로 로그인한 브라우저에서 열고 승인하세요. 다른 계정으로 로그인한 브라우저에서 열지 마세요.\n\n${url}\n\n브라우저가 코드를 보여 주면 붙여 넣고 Enter를 누르세요(화면에 보이지 않습니다). 코드가 없으면 그대로 두세요.`);
                void (async () => {
                  while (listening) {
                    const code = await keys.line(true);
                    if (w.child.ended()) return;
                    w.child.type(w.screen.bracketedPaste ? `\x1b[200~${code}\x1b[201~` : code);
                    // 붙여 넣은 글과 Enter가 한 덩어리로 가면 자식이 Enter까지 글로 볼 수 있다.
                    await Bun.sleep(300);
                    w.child.type("\r");
                    say("코드를 보냈습니다. 기다립니다.");
                  }
                })();
              }
            }
            if (w.child.ended() && w.quiet() >= DRAWN_MS) break;
            if (w.issuedAt() !== null && w.quiet() >= o.quietMs) break;
            if (shownAt === null && w.issuedAt() === null && Date.now() - started >= o.urlMs) break;
            if (Date.now() - started >= LOGIN_WAIT_MS) break;
          }
        } finally {
          listening = false;
          keys.drop();
          if ((await w.child.end()) > 0) say("끝나지 않은 자식 프로세스가 있습니다. 담당에게 알려 주세요.");
        }
        w.screen.pieces().forEach(watchToken);
        const issuedAt = w.issuedAt();
        if (issuedAt === null) {
          // 주소가 나오지 않았으면 승인할 수 없었으므로 토큰도 없다. 다음 실행이 막히지 않게 적어 둔다.
          const none = shownAt === null && !w.screen.headShown() && note(`none ${utc(new Date())}`);
          if (aborted) throw stopped();
          if (none) throw new StopError(`로그인 주소를 알아보지 못했다. ${NONE_MADE}`, REPORT, TOKEN_EXIT.screen);
          if (shownAt === null && !w.screen.headShown()) throw new StopError(`로그인 주소를 알아보지 못했다. ${NONE_MADE}. 끝난 것을 적지 못해 다음 실행은 ${TOKEN_EXIT.pending}으로 멈춘다`, `${REPORT}. 다시 할 때는 --checked 를 붙인다`, TOKEN_EXIT.screen);
          throw new StopError("토큰을 받지 못했다. 이미 만들어졌을 수 있다", `그 계정의 claude.ai 표에 ${kst(utc(shownAt ?? new Date()))} 뒤에 생긴 줄이 있는지 보고 ${REPORT}. 다시 만들지 않는다`, TOKEN_EXIT.unread);
        }
        const issued = utc(issuedAt);
        const about = `${kst(issued)} 쯤(앞뒤 1분)`;
        // 쓰지 못해도 앞의 started가 다음 실행을 막는다.
        note(`issued ${issued}`);
        if (aborted) throw stopped();
        say(`토큰을 받았습니다. 화면에는 내지 않습니다. 만든 시각: ${kstSeconds(issued)}`);

        // ---- 써 보기. 잘린 값과 이음이 틀린 값을 여기서 가려낸다.
        const candidates = w.screen.candidates().map((v) => new Secret(v));
        let token: Secret | null = null;
        for (const v of candidates) {
          let verdict: Verdict = "odd";
          for (;;) {
            say("이 토큰으로 답이 오는지 확인합니다. 보통 10초, 길어도 1분입니다.");
            verdict = verdictOf(await during(claude.probe(v)));
            if (verdict === "ok" || verdict === "auth") break;
            const skip = candidates.length === 1;
            const answer = await ask(`${NOT_PROBED[verdict]} 확인하지 못했습니다. 토큰은 이 창에만 있으니 창을 닫지 마세요.\n다시 확인하려면 Enter${skip ? ", 확인하지 않고 넣으려면 put 을 치고 Enter" : ""}를 누르세요.`);
            if (skip && answer === "put") {
              verdict = "ok";
              break;
            }
          }
          if (verdict === "ok") {
            token = v;
            break;
          }
        }
        if (token === null) throw new StopError("받은 값이 통하지 않아 넣지 않았다", `${about}에 생긴 줄이 쓰이지 않는 토큰이다. 다시 만들지 말고 ${REPORT}`, TOKEN_EXIT.unread);

        for (;;) {
          const answer = await ask(`그 계정의 claude.ai 표(설정 → 계정 → 로그인된 위치)를 새로 고치세요. ${about}에 생긴 "Claude Code 토큰" 줄이 있으면 y, 없으면 n 을 치고 Enter를 누르세요.`);
          if (answer === "n") throw new StopError("다른 계정으로 승인했다. 넣지 않았다", `${about}에 그 계정에 생긴 줄이 쓰이지 않는 토큰이다. ${REPORT}`, TOKEN_EXIT.account);
          if (answer === "y") break;
        }

        // ---- 넣기
        for (;;) {
          try {
            const now = read.getValue(folder, KEY);
            if (now !== null && !now.equals(token)) throw new StopError(`발급하는 사이 ${placeName(t)} 자리에 다른 값이 생겼다(길이 ${revealSecret(now).length}). 덮어쓰지 않았고 만든 토큰은 넣지 않았다`, `${about}에 생긴 줄이 쓰이지 않는 토큰이다. ${REPORT}`, TOKEN_EXIT.exists);
            if (now === null) write.setValue(folder, KEY, token);
            if (now !== null || read.getValue(folder, KEY)?.equals(token)) break;
          } catch (e) {
            if (e instanceof StopError) throw e;
          }
          await ask("넣지 못했습니다. 토큰은 이 창에만 있으니 창을 닫지 마세요.\n다른 창에서 infisical login 을 한 뒤 여기서 Enter를 누르면 같은 토큰으로 다시 넣습니다.");
        }
        const stored = utc(new Date());
        const kept = note(`stored issued=${issued} stored=${stored}`);
        const length = revealSecret(token).length;
        say(`\n넣었습니다: ${placeName(t)}, 길이 ${length}\n만든 시각: ${kstSeconds(issued)}\n넣은 시각: ${kstSeconds(stored)}\n${kept ? "" : "시각을 Infisical에 적지 못했습니다. 위 두 시각을 담당에게 알려 주세요.\n"}${about}에 생긴 줄은 끊지 마세요. 이제 가셔도 됩니다.\n`);
        return { length };
      } finally {
        keys.close();
        forget();
        if (!removeTempDir(dir)) say(`임시 폴더를 지우지 못했습니다(${dir}). 담당에게 알려 주세요.`);
      }
    },
  };
}
