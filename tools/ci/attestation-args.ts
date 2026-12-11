// 앱 등록(homelab app add)과 자동 병합(deploy-merge)이 부르는 build provenance 서명 검증 argv의 대조.
// 두 곳의 서명자·source ref·source digest·self-hosted 거부가 갈라지면 사람이 검토하는 등록 PR과 자동 병합이 다른 출처의 이미지를 받는다.
// 값을 한 곳에서 읽지 못하는 이유: deploy-merge의 SIGNER는 내보내지 않는 상수이고, CLI는 core exec 경계 밖에서 프로세스를 띄울 수 없어
// deploy-merge의 verifyAttestation을 그대로 부를 수 없다. 그래서 두 함수가 실제로 만드는 argv 전체를 비교한다.
//
// 이 파일은 인자 child로 자식으로도 돈다. 자식이 두 모듈을 import하고 deploy-merge 쪽은 PATH 앞의 가짜 gh로 실행한다.
// ci 프로세스가 CLI core(시작할 때 내장 함수를 잡는다)를 직접 import하지 않게 하려는 것이다.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Violation, run, tempDir } from "./lib";

const APP = "probe";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const REVISION = "1".repeat(40);
const RESULT_MARK = "attestation-args:";

// 같으면 null, 다르면 첫 차이.
export function argvDiff(cli: string[], deployMerge: string[]): string | null {
  const i = cli.findIndex((a, n) => a !== deployMerge[n]);
  if (i !== -1) return `${i}번째 인자가 다르다: CLI ${JSON.stringify(cli[i])}, deploy-merge ${JSON.stringify(deployMerge[i] ?? null)}`;
  return cli.length === deployMerge.length ? null : `인자 수가 다르다(CLI ${cli.length}, deploy-merge ${deployMerge.length})`;
}

export function checkAttestationArgs(): Violation[] {
  const out: Violation[] = [];
  const v = (message: string) => out.push({ rule: "attestation-args", where: "cli/src/core/github.ts argvFor.attest ↔ tools/deploy-merge/main.ts verifyAttestation", message });
  const dir = tempDir("attestation-args");
  const recorded = join(dir, "argv.txt");
  // 가짜 gh: 받은 인자를 한 줄에 하나씩 적고 0으로 끝난다(이 검사의 인자에는 줄바꿈이 없다).
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "$ATTEST_ARGV_OUT"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const r = run(["bun", "tools/ci/attestation-args.ts", "child"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, ATTEST_ARGV_OUT: recorded } });
  const line = r.stdout.split("\n").find((l) => l.startsWith(RESULT_MARK));
  if (r.code !== 0 || !line) {
    v(`자식 실행이 exit ${r.code}로 끝났거나 결과 줄이 없다: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
    return out;
  }
  const child = JSON.parse(line.slice(RESULT_MARK.length)) as { ok: boolean; cli: string[] };
  // 가짜 gh가 불리지 않았으면(PATH에서 진짜 gh가 잡힘) 비교할 argv가 없다.
  if (!existsSync(recorded) || child.ok !== true) {
    v("deploy-merge verifyAttestation이 가짜 gh로 돌지 않았다");
    return out;
  }
  const deployMerge = ["gh", ...readFileSync(recorded, "utf8").split("\n").slice(0, -1)];
  const diff = argvDiff(child.cli, deployMerge);
  if (diff) v(`${diff}. 서명 검증 조건을 두 곳에서 함께 바꾼다`);
  // 대조군: 비교가 실제 차이(서명자 한 글자, 빠진 인자)를 잡는지.
  const signerAt = child.cli.indexOf("--cert-identity-regex") + 1;
  const altered = child.cli.map((a, i) => (i === signerAt ? `${a}x` : a));
  if (signerAt === 0 || argvDiff(child.cli, altered) === null || argvDiff(child.cli, child.cli.slice(0, -1)) === null) v("대조가 argv 차이를 잡지 못한다");
  console.log(`provenance 검증 argv ${child.cli.length}개 인자 대조`);
  return out;
}

if (import.meta.main && process.argv[2] === "child") {
  const { verifyAttestation } = await import("../deploy-merge/main");
  const { argvFor } = await import("../../cli/src/core/github");
  const ok = verifyAttestation(APP, DIGEST, REVISION);
  console.log(`${RESULT_MARK}${JSON.stringify({ ok, cli: argvFor.attest(APP, DIGEST, REVISION) })}`);
}
