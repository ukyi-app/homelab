// homelab olive token add <별칭>: 모델 계정의 1년 토큰을 화면에 내지 않고 발급해 Infisical의 그 계정 자리에 넣는다.
// 발급과 넣기의 몸통은 core/olive-token.ts다. 이 파일은 자리와 플래그만 정한다.
// 덮어쓰거나 지우거나 끊는 플래그는 두지 않는다: 있는 토큰을 바꾸는 일은 감독의 판을 함께 올려야 해서 런북의 일이다.
import { defineCommand, type OliveTokenTarget, type Step } from "../core/command";
import { OLIVE_MASKED_ALIAS, OLIVE_TOKEN_ALIAS, botAccountFolder } from "../core/names";
import { UsageError } from "../core/result";

export default defineCommand({
  path: ["olive", "token", "add"],
  summary: "올리브 새 계정의 토큰 발급해 넣기",
  help: {
    about:
      "Claude 구독 계정의 1년 토큰을 발급해 Infisical의 빈 자리에 넣습니다. 토큰은 화면에 나오지 않습니다: claude setup-token의 화면을 보여 주지 않고 로그인 주소만 냅니다. 브라우저에서 승인하면 토큰을 한 번 써 본 뒤 넣습니다. 자리에 값이 이미 있으면 발급하기 전에 멈춥니다. --rehearse 는 로그인 주소를 알아보는 데까지만 하는 연습이고 토큰이 생기지 않습니다. 멈춘 까닭은 종료 코드로 갈립니다.",
    examples: ["homelab olive token add claude-second", "homelab olive token add claude-second --rehearse"],
    related: ["olive account"],
    doc: "docs/runbooks-public/olive-prod.md 11.1절",
  },
  kind: "change",
  args: [{ name: "별칭", required: true, help: "계정 별칭(소문자·숫자·하이픈, 32자 이하)", pattern: OLIVE_TOKEN_ALIAS }],
  flags: [
    { name: "cluster", kind: "value", valueName: "클러스터", help: "prod(기본, 운영) 또는 vm(시험 클러스터)", values: ["prod", "vm"] },
    { name: "rehearse", kind: "bool", help: "로그인 주소를 알아보는 데까지만 연습(Infisical을 쓰지 않음)" },
    { name: "checked", kind: "bool", help: "앞 실행이 끊긴 뒤 claude.ai 표를 확인하고 정리했음" },
  ],
  async run(ctx, input) {
    const alias = input.args["별칭"] as string;
    // 친 값은 되찍지 않는다(토큰을 별칭 자리에 잘못 넣은 경우).
    if (OLIVE_MASKED_ALIAS.test(alias)) throw new UsageError("<별칭>: hidden과 비밀로 보이는 꼴은 계정 별칭으로 쓸 수 없다");
    const rehearse = input.flags.rehearse === true;
    if (rehearse && (input.flags.checked === true || input.flags.cluster !== undefined)) throw new UsageError("--rehearse는 자리를 보지 않아 --checked, --cluster와 함께 쓰지 않는다");
    const target: OliveTokenTarget = { alias, cluster: input.flags.cluster === "vm" ? "vm" : "prod", checked: input.flags.checked === true };

    let rehearsed = false;
    const rehearsal: Step = {
      id: "olive-token-rehearse",
      target: "발급 연습",
      read: async () =>
        rehearsed
          ? { state: "same", action: "none", detail: "로그인 주소를 알아봤다" }
          : { state: "missing", action: "create", detail: "빈 임시 폴더에서 claude setup-token을 띄워 로그인 주소를 알아본 뒤 끝낸다(토큰 없음)" },
      async apply(w) {
        await w.oliveToken.rehearse();
        rehearsed = true;
      },
    };

    let stored: number | null = null;
    const issue: Step = {
      id: "olive-token",
      target: `Infisical ${target.cluster === "vm" ? "homelab-dev/dev" : "homelab/prod"} ${botAccountFolder(alias)}`,
      async read(c) {
        if (stored !== null) {
          const length = c.oliveToken.length(target);
          return length === stored ? { state: "same", action: "none", detail: "넣었다" } : { state: "differs", action: "update", detail: "넣은 뒤 다시 읽은 길이가 다르다" };
        }
        const { folder } = c.oliveToken.vacant(target);
        return { state: "missing", action: "create", detail: `비어 있음 → 브라우저 승인 한 번으로 발급하고, 써 본 뒤 저장${folder ? "" : "(폴더 포함)"}` };
      },
      async apply(w) {
        stored = (await w.oliveToken.issue(target)).length;
      },
    };

    return ctx.engine({
      command: "olive token add",
      steps: [rehearse ? rehearsal : issue],
      notes: rehearse ? [] : ["넣는 것만으로는 쓰이지 않는다. 넣은 뒤 docs/runbooks-public/olive-prod.md 11.1절의 값 PR을 한다"],
    });
  },
});
