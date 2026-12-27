// 로그인 주소를 보여 준 뒤의 되살릴 수 없는 실패. CLI보다 먼저 읽혀 그 뒤의 Bun.sleep 한 번을 던지게 한다.
const write = process.stderr.write.bind(process.stderr);
const sleep = Bun.sleep;
let armed = false;
process.stderr.write = ((text: string) => {
  if (String(text).includes("코드가 없으면 그대로 두세요")) armed = true;
  return write(text);
}) as typeof process.stderr.write;
Bun.sleep = ((ms: number) => {
  if (!armed) return sleep(ms);
  armed = false;
  throw new Error("fake failure");
}) as typeof Bun.sleep;
