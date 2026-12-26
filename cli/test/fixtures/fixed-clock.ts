// 자식으로 띄운 CLI의 시계를 고정한다. bun:test의 setSystemTime은 시험 프로세스의 시계만 바꾼다.
// 자식은 BUN_OPTIONS의 --preload로 이 파일을 먼저 읽는다. 값이 틀리면 고정하지 않은 채 도는 대신 멈춘다.
const FIXED_NOW = Date.parse(process.env.HOMELAB_TEST_NOW ?? "");
if (Number.isNaN(FIXED_NOW)) throw new Error("HOMELAB_TEST_NOW가 시각이 아니다");
Date.now = () => FIXED_NOW;
export {};
