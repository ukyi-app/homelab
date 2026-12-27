// 이 실행이 만든 임시 폴더. 끝날 때 모두 지운다(정상, 실패 exit, 잡히지 않은 예외, SIGINT·SIGTERM·SIGHUP).
// tools/ci/lib.ts의 tempDir과 같은 방식이다. 함정: terraform 사본은 개당 수백 MB라 남기면 tmpfs 할당량을 넘긴다(실측).
import { closeSync, constants, existsSync, fchmodSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temps = new Set<string>();
let installed = false;

// 폴더를 지우기 전에 할 일(그 폴더에 쓰고 있는 자식 끝내기, 터미널 되돌리기). 신호로 끝날 때도 먼저 돈다.
const before = new Set<() => void>();
export function beforeCleanup(fn: () => void): () => void {
  before.add(fn);
  return () => before.delete(fn);
}

// 신호로 끝나기 직전, 정리보다 먼저 할 일(사람에게 경고). 수를 내면 그 신호의 기본 종료 코드 대신 쓴다.
export type StopSignal = "SIGINT" | "SIGTERM" | "SIGHUP";
const onStop = new Set<(sig: StopSignal) => number | undefined>();
export function beforeSignalExit(fn: (sig: StopSignal) => number | undefined): () => void {
  onStop.add(fn);
  return () => onStop.delete(fn);
}

// 하나를 지금 지우고, 정말 없어졌는지 낸다.
export function removeTempDir(dir: string): boolean {
  if (!temps.has(dir)) throw new Error("이 실행이 만든 임시 폴더가 아니다");
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 남았는지는 아래에서 본다.
  }
  return !existsSync(dir);
}

export function removeTempDirs(): void {
  for (const fn of before) {
    try {
      fn();
    } catch {
      // 하나가 실패해도 나머지 정리를 이어 간다.
    }
  }
  before.clear();
  for (const d of temps) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // 정리 실패가 결과를 바꾸지 않게 한다. 남은 폴더는 이름(homelab-cli-*)으로 찾을 수 있다.
    }
  }
  temps.clear();
}

function install(): void {
  if (installed) return;
  installed = true;
  process.on("exit", removeTempDirs);
  // 신호 처리기를 달면 기본 종료가 사라지므로 직접 128+신호 번호로 끝낸다.
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.on(sig, () => {
      let exit: number = code;
      for (const fn of onStop) {
        try {
          exit = fn(sig) ?? exit;
        } catch {
          // 경고를 내지 못해도(끊긴 터미널) 정리하고 끝낸다.
        }
      }
      removeTempDirs();
      process.exit(exit);
    });
  }
}

// 같은 기기의 두 실행이 함께 하면 안 되는 일의 잠금 파일. 빈 파일이고 잠금은 연 파일에 건다(exec.ts tryLock).
// 함정: 끝나도 지우지 않는다. 지우면 옛 파일을 연 실행과 새로 만든 실행이 서로 다른 파일을 잠근다.
// 자리는 기기에 하나인 폴더로 고정한다: HOME이나 환경변수로 정하면 창마다 달라져 같은 일이 다른 파일로 갈라진다.
let lockDir = "/run/lock";
export function setLockDirForTests(dir: string): void {
  lockDir = dir;
}
// 다른 사용자가 만든 파일도 열어 잠근다(flock은 읽기로 연 파일에도 걸린다). 링크는 따라가지 않는다.
export function openLockFile(name: string): { fd: number; close: () => void } {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("잠금 파일 이름 형식이 아니다");
  const path = join(lockDir, `${name}.lock`);
  // NONBLOCK: 그 이름이 FIFO여도 열기에서 멈추지 않는다.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(path, flags | constants.O_CREAT | constants.O_EXCL, 0o644);
    // umask가 다른 사용자의 읽기를 막을 수 있다.
    fchmodSync(fd, 0o644);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // 함정: 있는 파일을 O_CREAT로 열면 모두가 쓰는 폴더에서는 커널(fs.protected_regular)이 남의 파일을 막는다.
    fd = openSync(path, flags);
  }
  return { fd, close: () => closeSync(fd) };
}

// cli/src에서 파일을 만드는 곳은 이 파일 하나다(정적 시험). subdirs는 그 안에 빈 폴더로 만든다.
export function tempDir(prefix: string, subdirs: string[] = []): string {
  install();
  const d = mkdtempSync(join(tmpdir(), `homelab-cli-${prefix}-`));
  temps.add(d);
  for (const s of subdirs) {
    if (!/^[a-z0-9-]+$/.test(s)) throw new Error("임시 하위 폴더 이름 형식이 아니다");
    mkdirSync(join(d, s));
  }
  return d;
}

// 이 실행이 tempDir로 만든 폴더인지. exec가 git clone 목적지를 이것으로만 허용한다.
export function ownedTemp(dir: string): boolean {
  return temps.has(dir);
}
