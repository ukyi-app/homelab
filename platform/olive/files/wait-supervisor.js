// 장부 사본 작업의 init(templates/ledger-copy.yaml wait-supervisor). 감독 포트에 TCP로 닿으면 바로 끝나고, 못 닿아도 LIMIT_MS 뒤 0으로 끝난다.
// 못 닿은 것을 여기서 실패로 내지 않는다: 본 작업이 돌아 감독 없음(112)과 그 까닭을 남긴다.
// 이 글이 그대로 파드의 command가 된다. 쿠버네티스가 command 안의 달러+괄호 이름을 env로 바꾸므로 그 꼴을 쓰지 않는다.
import { connect } from "node:net";

const LIMIT_MS = 60_000;
const ATTEMPT_MS = 1_000;
const PAUSE_MS = 500;

const report = (event, rest) => console.log(JSON.stringify({ event, ...rest }));

// TCP로 닿는지만 보고 끊는다. TLS까지 맺으려면 이 단계에 인증서 키를 붙여야 한다.
const attempt = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (result) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // 거절이 아니라 버려지는 접속은 답이 없어 스스로 끝나지 않는다.
    const timer = setTimeout(() => done("timeout"), ATTEMPT_MS);
    socket.once("connect", () => done("reached"));
    socket.on("error", (error) => done(error.code ?? "error"));
  });

try {
  const [host, port] = process.env.OLIVE_SUPERVISOR_ADDR.split(":");
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let attempts = 0;
  let last;
  do {
    if (attempts > 0) await Bun.sleep(PAUSE_MS);
    attempts += 1;
    last = await attempt(host, Number(port));
  } while (last !== "reached" && elapsed() < LIMIT_MS);
  report(last === "reached" ? "supervisor_reached" : "supervisor_unreached", { attempts, ms: elapsed(), ...(last === "reached" ? {} : { last }) });
} catch (error) {
  // 주소가 없거나 꼴이 틀렸다. 본 작업이 110으로 가른다.
  report("wait_skipped", { reason: String(error) });
}
process.exit(0);
