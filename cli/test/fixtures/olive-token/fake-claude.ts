// 가짜 claude. 첫 인자는 설정 파일이고 나머지는 진짜 claude의 인자다. 설정의 모양대로 가짜 토큰을 찍는다. 네트워크를 쓰지 않는다.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [cfgPath, ...argv] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath!, "utf8")) as { token: string; shape: string; code?: string; probe?: string[]; log: string; self: string };
const T = cfg.token;
const HEAD = " ✓ Long-lived authentication token created successfully!\r\n\r\n Your OAuth token (valid for 1 year):\r\n\r\n";
const TAIL = "\r\n\r\n Store this token securely. You won't be able to see it again.\r\n";
const note = (line: string) => appendFileSync(cfg.log, `${line}\n`);
note(`claude ${JSON.stringify(argv)} pid=${process.pid} env=${Object.keys(process.env).sort().join(",")}`);

if (argv[0] === "-p") {
  const n = readFileSync(cfg.log, "utf8").split("\n").filter((l) => l.startsWith('claude ["-p"')).length - 1;
  const say = (r: object, code: number) => {
    console.log(JSON.stringify({ type: "result", ...r }));
    process.exit(code);
  };
  const forced = cfg.probe?.[n];
  if (forced === "slow") await Bun.sleep(4_000);
  if (forced === "net") say({ is_error: true, api_error_status: null, terminal_reason: "api_error" }, 1);
  if (forced === "limit") say({ is_error: true, api_error_status: 429 }, 1);
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN === T) say({ is_error: false, result: "OK" }, 0);
  say({ is_error: true, api_error_status: 401 }, 1);
}
if (argv[0] !== "setup-token" || argv.length !== 1) process.exit(64);
if (!process.stdout.isTTY || !process.stdin.isTTY) process.exit(65);
// 받은 폴더의 모양: 임시 폴더의 권한, 설정 폴더가 비었는지, HOME이 그 안인지.
const config = process.env.CLAUDE_CONFIG_DIR ?? "";
const root = dirname(config);
note(`folder mode=${(statSync(root).mode & 0o777).toString(8)} empty=${readdirSync(config).length === 0} homeInside=${dirname(process.env.HOME ?? "") === root}`);

const w = (s: string) => process.stdout.write(s);
const chunks = async (s: string, size: number, ms: number) => {
  for (let i = 0; i < s.length; i += size) {
    w(s.slice(i, i + size));
    await Bun.sleep(ms);
  }
};
const fold = (n: number) => T.match(new RegExp(`.{1,${n}}`, "g"))!;
const frame = (body: string) => `${HEAD}${body}${TAIL}`;
process.stdin.setRawMode(true);
let got = "";
process.stdin.on("data", (d) => {
  got += d.toString();
  note(`typed ${d.length}`);
});
w("\x1b[?2004h\x1b[?25l Opening browser to sign in…\r\n");
if (cfg.shape === "noUrl") await Bun.sleep(60_000);
if (cfg.shape === "otherHost") {
  w(" https://claude.ai.example.invalid/oauth/authorize?code=true&client_id=fake&state=fakestate\r\n");
  await Bun.sleep(60_000);
}
if (cfg.shape === "tokenEarly") w(frame(` ${T}`));
if (cfg.shape === "oscEarly") w(`\x1b]52;c;${T}\x07`);
if (cfg.shape === "stubborn") for (const s of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(s, () => {});
if (cfg.shape === "runaway") note(`runaway ${Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).pid}`);
// 세션도 폴더도 떠난 자손.
if (cfg.shape === "escaped") note(`escaped ${Bun.spawn(["/bin/sleep", "60"], { detached: true, cwd: "/", stdio: ["ignore", "ignore", "ignore"] }).pid}`);
// 다른 세션에서 부모가 먼저 끝난 자손. 이 폴더에서 돈다.
if (cfg.shape === "orphaned") note(`orphaned ${(await new Response(Bun.spawn(["/bin/sh", "-c", "/bin/sleep 60 >/dev/null 2>&1 & echo $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"] }).stdout).text()).trim()}`);
if (cfg.shape === "grandchild") note(`grandchild ${Bun.spawn(["/bin/sh", "-c", "trap '' HUP TERM; /bin/sleep 60; :"], { stdio: ["ignore", "ignore", "ignore"] }).pid}`);
if (cfg.shape === "locked") {
  mkdirSync(join(config, "locked"));
  writeFileSync(join(config, "locked", "x"), "");
  chmodSync(join(config, "locked"), 0o500);
}
const LOGIN = " Browser didn't open? Use the url below to sign in:\r\n\r\n https://claude.ai/oauth/authorize?code=true&client_id=fake&state=fakestate\r\n\r\n Paste code here if prompted > ";
// 발급이 끝났다는 안내까지만 오고 값은 오지 않는다.
if (cfg.shape === "announced") w(`${LOGIN}\r\n${HEAD}`);
else if (cfg.shape === "announcedErased") w(`${LOGIN}\r\n ✓ Long-lived\x1b[1Cauthentication\x1b[1Ctoken\x1b[1Ccreated\x1b[2J\x1b[H`);
else w(LOGIN);
if (["stubborn", "runaway", "escaped", "orphaned", "grandchild", "locked", "waits", "announced", "announcedErased"].includes(cfg.shape)) for (;;) await Bun.sleep(1_000);
if (cfg.code) {
  while (!got.endsWith("\r")) await Bun.sleep(20);
  if (got !== `\x1b[200~${cfg.code}\x1b[201~\r`) {
    w("Invalid code");
    process.exit(1);
  }
  w(cfg.code);
} else await Bun.sleep(400);

const shapes: Record<string, () => void | Promise<void>> = {
  one: () => void w(frame(` ${T}`)),
  bytes: () => chunks(frame(` ${T}`), 1, 1),
  chunks: () => chunks(frame(` ${T}`), 17, 15),
  lines: () => void w(frame(fold(58).map((x) => ` ${x}`).join("\r\n"))),
  box: () => void w(frame(`╭${"─".repeat(50)}╮\r\n${fold(46).map((x) => `│ ${x.padEnd(48)} │`).join("\r\n")}\r\n╰${"─".repeat(50)}╯`)),
  color: () => chunks(frame(` \x1b[1m\x1b[38;5;214m${fold(9).join("\x1b[39m\x1b[38;5;200m")}\x1b[0m`), 23, 5),
  cursor: () => void w(`${HEAD}\x1b[20;42H${T.slice(40)}\x1b[20;2H${T.slice(0, 40)}\x1b[22;2HStore this token securely.\r\n`),
  redraw: () => {
    for (let i = 0; i < 3; i++) w(`${i ? "\x1b[2K\x1b[1A".repeat(5) + "\x1b[2K\x1b[G" : ""}${frame(` ${T}`)}`);
  },
  erased: () => void w(`\x1b[?1049h${frame(` ${T}`)}\x1b[2J\x1b[H\x1b[?1049l Done.\r\n`),
  follow: () => void w(` Token created\r\n ${T}\r\n Done\r\n`),
  renamed: () => void w(` 1년짜리 열쇠: ${T}\r\n`),
  osc: () => void w(`\x1b]52;c;${btoa(T)}\x07\x1b]8;;https://example.invalid/${T}\x07${frame(` ${T}`)}\x1b]8;;\x07`),
  // 토큰을 써 볼 때 띄울 claude가 없다.
  vanish: () => {
    renameSync(cfg.self, `${cfg.self}.gone`);
    w(frame(` ${T}`));
  },
  hang: async () => {
    w(frame(` ${T}`));
    note("printed");
    await Bun.sleep(60_000);
  },
  newform: () => void w(` Your new credential: tok_${T.slice(13)}\r\n`),
  cut: async () => {
    w(`${HEAD} ${T.slice(0, 60)}`);
    await Bun.sleep(150);
    process.kill(process.pid, "SIGKILL");
    await Bun.sleep(5_000);
  },
};
await (shapes[cfg.shape] ?? shapes.one)!();
await Bun.sleep(30);
process.exit(0);
