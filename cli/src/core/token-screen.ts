// homelab olive token add가 띄운 claude setup-token의 화면을 메모리에서만 그려 보고, 로그인 주소와 토큰 후보를 꺼낸다.
// 여기서는 아무것도 출력하지 않는다. 화면에 낼 글은 olive-token.ts가 정한다.
// 글자 흐름이 아니라 격자로 그리는 이유: 색, 커서 이동, 다시 그리기, 지우기를 지난 뒤 사람이 볼 글자를 그대로 읽는다.
// input.ts의 tokenScreenFilter와 다른 까닭: 그쪽은 자식의 화면을 보여 주며 가리고, 이쪽은 보여 주지 않고 읽는다.
import { TOKEN_FORM } from "./input";
import { TOKEN_HEAD } from "./secret";

const TOKEN = /sk-ant-oat\d{2}-[A-Za-z0-9_-]*/g;
// 관측한 토큰의 길이. 후보의 순서를 정하는 데만 쓰고, 다르다고 버리지 않는다.
const SEEN_LENGTH = 108;
const MAX_CANDIDATES = 6;
const BORDER = /[│┃|║]/g;
// 발급이 끝났을 때만 나오는 안내(claude 2.1.358의 글). 낱말 사이가 빈칸 대신 커서 이동일 수 있고 줄이 접힐 수 있어 빈칸을 없애고 본다.
const ANNOUNCED = /authenticationtokencreated|youroauthtoken|storethistoken/i;

export class Screen {
  private rows: string[][] = [[]];
  private r = 0;
  private c = 0;
  private saved: [number, number] = [0, 0];
  private tail = "";
  // 화면에 한 번이라도 보인 토큰 후보와 마지막으로 보인 차례. 그린 직후 지우는 화면에서도 놓치지 않는다.
  private seen = new Map<string, number>();
  private tick = 0;
  private drawn = false;
  private headTail = "";
  private headSeen = false;
  private announced = false;
  bracketedPaste = false;

  constructor(readonly cols: number, readonly height: number) {}

  feed(text: string): void {
    // 화면에 그려지지 않는 바이트(클립보드 명령, 링크 주소)에 든 머리도 센다.
    const near = this.headTail + text;
    if (near.includes(TOKEN_HEAD)) this.headSeen = true;
    this.headTail = near.slice(-(TOKEN_HEAD.length - 1));
    const s = this.tail + text;
    this.tail = "";
    let i = 0;
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === "\x1b") {
        const end = this.escape(s, i);
        if (end < 0) {
          this.tail = s.slice(i);
          break;
        }
        i = end;
        continue;
      }
      if (ch === "\n") { this.collect(); this.down(); }
      else if (ch === "\r") { this.collect(); this.c = 0; }
      else if (ch === "\b") this.c = Math.max(0, this.c - 1);
      else if (ch === "\t") this.c = Math.min(this.cols - 1, (Math.floor(this.c / 8) + 1) * 8);
      else if (ch >= " " && ch !== "\x7f") this.put(ch);
      i++;
    }
    this.collect();
  }

  lines(): string[] {
    return this.rows.map((row) => Array.from(row, (x) => x ?? " ").join("").trimEnd());
  }

  candidates(): string[] {
    const rank = (v: string) => [v.length === SEEN_LENGTH ? 0 : 1, -(this.seen.get(v) ?? 0), -v.length] as const;
    return [...this.seen.keys()]
      .filter((v) => TOKEN_FORM.test(v))
      .sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; })
      .slice(0, MAX_CANDIDATES);
  }

  // 발급된 토큰의 머리가 그려졌는지. 꼴이 덜 찼어도 발급은 된 것이다.
  issued(): boolean {
    return this.seen.size > 0;
  }

  // 토큰의 것일 수 있는 머리가 어디에든 있었는지. issued보다 넓다(다른 종류의 키, 화면 밖 바이트).
  headShown(): boolean {
    return this.headSeen || this.seen.size > 0;
  }

  // 토큰이 생겼을 수 있는지. 값이 보이지 않아도 발급이 끝났다는 안내가 한 번이라도 나왔으면 그렇다. 화면이 지워져도 그대로다.
  mayExist(): boolean {
    return this.headShown() || this.announced;
  }

  // 그려진 토큰 조각 전부. 출력 관문에 넘긴다.
  pieces(): string[] {
    return [...this.seen.keys()];
  }

  loginUrl(): string | null {
    const lines = this.lines();
    for (let i = 0; i < lines.length; i++) {
      const at = lines[i]!.indexOf("https://");
      if (at < 0) continue;
      let raw = lines[i]!.slice(at).split(/[\s│┃║]/)[0]!;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!.replace(BORDER, " ").trim();
        if (!/^[A-Za-z0-9%&=._~:/?#+-]+$/.test(next) || next.startsWith("https://")) break;
        // 낱말 하나뿐인 줄은 주소의 끝 조각인지 다른 글인지 모른다. 틀린 주소를 주느니 알아보지 못한 것으로 한다. 아직 로그인 앞이라 잃는 것이 없다.
        if (!/[&=%]/.test(next)) return null;
        raw += next;
      }
      const url = safeLoginUrl(raw);
      if (url) return url;
    }
    return null;
  }

  private put(ch: string): void {
    if (this.c >= this.cols) { this.c = 0; this.down(); }
    (this.rows[this.r] ??= [])[this.c++] = ch;
    this.drawn = true;
  }

  private down(): void {
    this.r++;
    this.rows[this.r] ??= [];
  }

  private top(): number {
    return Math.max(0, this.rows.length - this.height);
  }

  private collect(): void {
    if (!this.drawn) return;
    this.drawn = false;
    this.tick++;
    const lines = this.rows.map((row) => (row.length ? Array.from(row, (x) => x ?? " ").join("").replace(BORDER, " ").trimEnd() : ""));
    this.announced ||= ANNOUNCED.test(lines.join("").replace(/\s/g, ""));
    lines.forEach((line, i) => {
      if (!line.includes(TOKEN_HEAD)) return;
      for (const m of line.matchAll(TOKEN)) {
        let v = m[0];
        this.seen.set(v, this.tick);
        if (m.index + v.length !== line.length) continue;
        // 나뉜 줄의 이음은 확신할 수 없어, 이은 만큼을 모두 후보로 둔다. 무엇이 맞는지는 실제로 답을 받아 가린다.
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j]!.trim();
          if (!/^[A-Za-z0-9_-]+$/.test(next)) break;
          v += next;
          this.seen.set(v, this.tick);
        }
      }
    });
  }

  // 다음 자리. 덜 온 escape면 -1.
  private escape(s: string, i: number): number {
    const n = s[i + 1];
    if (n === undefined) return -1;
    if (n === "[") {
      const m = /^\x1b\[([0-?]*)[ -/]*([@-~])/.exec(s.slice(i, i + 64));
      if (!m) return s.length - i < 64 ? -1 : i + 2;
      this.csi(m[1]!, m[2]!);
      return i + m[0].length;
    }
    if (n === "]" || "PX^_".includes(n)) {
      const m = (n === "]" ? /\x07|\x1b\\/g : /\x1b\\/g);
      m.lastIndex = i + 2;
      const e = m.exec(s);
      return e ? e.index + e[0].length : -1;
    }
    if (n >= " " && n <= "/") return s[i + 2] === undefined ? -1 : i + 3;
    this.collect();
    if (n === "7") this.saved = [this.r, this.c];
    if (n === "8") [this.r, this.c] = this.saved;
    if (n === "M") this.r = Math.max(this.top(), this.r - 1);
    if (n === "D" || n === "E") this.down();
    if (n === "E") this.c = 0;
    if (n === "c") this.clear();
    return i + 2;
  }

  private clear(): void {
    this.rows = [[]];
    this.r = this.c = 0;
  }

  private csi(params: string, op: string): void {
    if (op === "m") return;
    this.collect();
    if (params.startsWith("?")) {
      if (params.slice(1).split(";").includes("2004")) this.bracketedPaste = op === "h";
      if (/^\?(1049|1047|47)$/.test(params) && (op === "h" || op === "l")) this.clear();
      return;
    }
    const p = params.split(";").map((x) => Number.parseInt(x, 10));
    // 자식이 준 수로 끝없이 돌거나 큰 배열을 만들지 않는다.
    const a = Math.min(p[0] || 1, this.cols + this.height);
    const at = (r: number) => { this.r = Math.min(Math.max(r, 0), this.top() + this.height); while (this.rows.length <= this.r) this.rows.push([]); };
    const row = () => (this.rows[this.r] ??= []);
    if (op === "A") at(Math.max(this.top(), this.r - a));
    else if (op === "B" || op === "e") at(this.r + a);
    else if (op === "C" || op === "a") this.c = Math.min(this.cols - 1, this.c + a);
    else if (op === "D") this.c = Math.max(0, this.c - a);
    else if (op === "E") { at(this.r + a); this.c = 0; }
    else if (op === "F") { at(Math.max(this.top(), this.r - a)); this.c = 0; }
    else if (op === "G" || op === "`") this.c = Math.min(this.cols - 1, a - 1);
    else if (op === "d") at(this.top() + a - 1);
    else if (op === "H" || op === "f") { at(this.top() + a - 1); this.c = Math.min(this.cols - 1, (p[1] || 1) - 1); }
    else if (op === "s") this.saved = [this.r, this.c];
    else if (op === "u") [this.r, this.c] = this.saved;
    else if (op === "K") {
      const k = p[0] || 0;
      if (k === 0) row().length = Math.min(row().length, this.c);
      else if (k === 1) for (let x = 0; x <= this.c && x < this.cols; x++) row()[x] = " ";
      else this.rows[this.r] = [];
    } else if (op === "J") {
      const k = p[0] || 0;
      if (k === 0) { row().length = Math.min(row().length, this.c); this.rows.length = this.r + 1; }
      else if (k === 1) for (let x = this.top(); x < this.r; x++) this.rows[x] = [];
      else { const [r, c] = [this.r, this.c]; this.rows = Array.from({ length: r + 1 }, () => []); this.r = r; this.c = c; }
    } else if (op === "P") row().splice(this.c, a);
    else if (op === "X") for (let x = 0; x < a; x++) row()[this.c + x] = " ";
    else if (op === "@") row().splice(this.c, 0, ...Array(a).fill(" "));
    else if (op === "L") this.rows.splice(this.r, 0, ...Array.from({ length: a }, () => []));
    else if (op === "M") { this.rows.splice(this.r, a); while (this.rows.length <= this.r) this.rows.push([]); }
  }
}

const LOGIN_PLACE = "https://claude.ai/oauth/authorize";
const LONG_PLACES = [LOGIN_PLACE, "https://claude.com/cai/oauth/authorize"];

// 사람에게 보여 줄 수 있는 유일한 자식 글이다. 물음표 뒤의 값도 비밀이라 발급 때 한 번 보여 주는 것 말고는 어디에도 내지 않는다.
export function safeLoginUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  // claude 2.1.358이 내는 꼴: 물음표 뒤가 이름 없는 44자 하나이고 마지막 글자는 =일 수 있다. 길이가 다르면 덜 그려졌거나 모르는 주소다.
  if (/^\?[A-Za-z0-9_-]{43}[A-Za-z0-9_=-]$/.test(u.search) && raw === `${LOGIN_PLACE}${u.search}`) return raw.includes(TOKEN_HEAD) ? null : raw;
  if (!LONG_PLACES.includes(`${u.origin}${u.pathname}`) || u.username || u.password) return null;
  // state가 마지막에 올 때 덜 그려진 주소를 내지 않게 둘 다 있어야 한다.
  if (!u.searchParams.get("client_id") || !u.searchParams.get("state")) return null;
  try {
    return u.href.includes(TOKEN_HEAD) || decodeURIComponent(u.href).includes(TOKEN_HEAD) ? null : u.href;
  } catch {
    return null;
  }
}
