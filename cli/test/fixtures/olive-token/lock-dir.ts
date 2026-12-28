// 시험의 CLI가 기기 공통 폴더(/run/lock) 대신 그 시험의 폴더에서 잠그게 한다. 제품에는 자리를 바꾸는 환경변수가 없어 CLI보다 먼저 읽혀 바꾼다.
import { setLockDirForTests } from "../../../src/core/temp";

setLockDirForTests(process.env.KIT_LOCK_DIR!);
// 다른 사용자가 읽지 못하게 만드는 umask에서도 잠금 파일은 함께 쓸 수 있어야 한다.
process.umask(0o077);
