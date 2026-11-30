// 한 명령의 kubectl 호출을 시작에 한 번 읽은 문맥에 묶는다. 호출마다 기본 문맥을 쓰면 그사이 kubeconfig의 current-context가
// 바뀔 때 확인한 클러스터와 쓰는 클러스터가 갈린다(olive-ledger.ts의 장부 초기화, olive-admin.ts의 자리 풀기).
import type { Exec } from "./exec";

// 문맥 이름은 kubeconfig 맵의 키라 한글·공백도 그대로 이름이다. 다듬으면(trim 등) 다른 문맥을 고를 수 있다.
// 제어 문자(줄바꿈 포함)와 U+FFFD(UTF-8로 읽지 못한 바이트)가 있으면 그 이름을 그대로 옮겼다고 볼 수 없어 받지 않는다.
const BAD_CONTEXT = /[\p{Cc}\uFFFD]/u;

// kubectl config current-context는 이름 뒤에 줄바꿈 하나를 붙여 낸다. 그 하나만 떼고, 줄바꿈이 없으면 잘린 출력일 수 있어 받지 않는다.
export function currentContext(exec: Exec): string | null {
  const r = exec(["kubectl", "config", "current-context"]);
  if (r.errKind === "not-found") throw new Error("kubectl이 없다");
  if (r.code !== 0 || !r.stdout.endsWith("\n")) return null;
  const name = r.stdout.slice(0, -1);
  return name !== "" && !BAD_CONTEXT.test(name) ? name : null;
}

// 받은 exec의 kubectl 호출마다 같은 문맥을 붙인다. kubectl 밖의 호출은 문맥을 붙일 자리가 없어 받지 않는다.
export function pinned(exec: Exec, context: string): Exec {
  return (argv, opts) => {
    if (argv[0] !== "kubectl") throw new Error("문맥을 고정한 exec는 kubectl만 부른다");
    return exec(["kubectl", `--context=${context}`, ...argv.slice(1)], opts);
  };
}
