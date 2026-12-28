// 가짜 infisical. 넣은 값은 store 파일에만 두고 기록(log)에는 이름과 자리만 적는다. 네트워크를 쓰지 않는다. 첫 인자는 설정 파일이다.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const [cfgPath, ...argv] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath!, "utf8")) as { log: string; store: string; session?: string; putFails?: number; noteFails?: boolean; race?: string; noteLost?: boolean; foreignNote?: string; together?: boolean };
type Store = { folders: string[]; values: Record<string, string>; notes: string[]; puts: number };
const store = (existsSync(cfg.store) ? JSON.parse(readFileSync(cfg.store, "utf8")) : { folders: [], values: {}, notes: [], puts: 0 }) as Store;
const save = () => writeFileSync(cfg.store, JSON.stringify(store));
appendFileSync(cfg.log, `infisical ${JSON.stringify(argv)}\n`);
const flag = (name: string) => argv[argv.indexOf(name) + 1] ?? "";
const at = `${flag("--projectId")} ${flag("--env")} ${flag("--path")}`;
const cmd = argv.join(" ");
if (cmd === "profile list") {
  console.log("CURRENT  NAME  EMAIL  ORGANIZATION  SESSION  DOMAIN  DIRECTORY SCOPES");
  console.log(`*        me    a@b    org           ${cfg.session ?? "active"}   x       -`);
} else if (cmd.startsWith("secrets folders get ")) {
  console.log(JSON.stringify([...(flag("--path") === "/" ? ["bot-accounts"] : []), ...store.folders].map((folderName) => ({ folderName }))));
} else if (cmd.startsWith("secrets folders create ")) {
  store.folders.push(flag("--name"));
  save();
} else if (cmd.startsWith("secrets set --file /dev/stdin ")) {
  const text = await Bun.stdin.text();
  const [, key, value] = /^([A-Z_]+)=([^\n]*)\n$/.exec(text)!;
  if (key === "TOKEN_ISSUE") {
    if (cfg.noteFails) process.exit(1);
    // 두 실행의 시작 기록이 둘 다 마지막 조회 뒤에 오게 한다. 혼자면 잠깐 기다리고 지나간다.
    if (cfg.together && value!.startsWith("started ")) for (let i = 0; i < 100 && readFileSync(cfg.log, "utf8").split('"--file"').length < 3; i++) await Bun.sleep(30);
    store.notes.push(value!);
    if (cfg.noteLost || (cfg.foreignNote && value!.startsWith("started "))) {
      store.values[`${at}/${key}`] = cfg.foreignNote ?? value!;
      save();
      process.exit(cfg.noteLost ? 1 : 0);
    }
    if (cfg.race && value!.startsWith("issued ")) store.values[`${at}/CLAUDE_CODE_OAUTH_TOKEN`] = cfg.race;
  } else if (++store.puts <= (cfg.putFails ?? 0)) {
    save();
    process.exit(1);
  }
  store.values[`${at}/${key}`] = value!;
  save();
} else if (cmd.startsWith("secrets --path ")) {
  const list = Object.entries(store.values).filter(([k]) => k.startsWith(`${at}/`)).map(([k, secretValue]) => ({ secretKey: k.slice(at.length + 1), secretValue }));
  console.log(JSON.stringify(list.length ? list : null));
} else process.exit(64);
