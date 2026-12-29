# 복원: 영속 Valkey, 한 앱의 DB, 빈 호스트

데이터를 되돌리는 순서다. 근거는 설계 [C.5.6](../plans/2026-10-17-homelab-rebuild/platform/design.md)(Valkey), C.5.7(공유 PostgreSQL에서 한 앱만 복원), C.6.4(최초 연결과 재해 복구)다. CLI(`homelab db restore`, `homelab cache restore`)가 맡는 단계는 각 절에 적었고, 그 밖은 사람이 이 문서를 따른다.

- 값은 출력하지 않는다. 비밀번호는 명령행 인자에 넣지 않고 표준 입력으로만 넘긴다(아래 0.3).
- 외부 변경(병합, 삭제)은 [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 줄로 남긴다.
- 실행하다 이 문서와 다르게 한 것이 있으면 이 문서를 먼저 고친다.

## 0. 공통 규칙

### 0.1 복원 리소스는 GitOps 밖이다

복원 Job, 임시 Cluster `pg-restore-*`, 도우미 Job은 Git에 두지 않는다. 사람이 `kubectl`로 만드는 일회성 객체라 Argo CD가 되돌리지도 치우지도 않는다(설계 C.5.7).

- 이름은 실행마다 고유하게(아래 `RUN`, 1절 Valkey 복원 Job만 예외), 라벨은 `homelab.ukyi.app/restore=<실행 id>`. 어느 앱의 복원인지는 실행 id와 함께 작업 기록에 남긴다.
- 같은 실행에서 다시 시도할 때: 1절의 수동 백업 Job은 시도마다 시도 id(`TRY`, 난수 4자)를 붙인 새 이름으로 만든다. 실패한 시도의 로그를 지우지 않고 남기려는 것이다. 1절의 Valkey 복원 Job은 실행 id와 무관하게 앱마다 이름 하나(`restore-vk`)다. 두 Job이 같은 PVC에 동시에 쓰면 안 되는데, 실행 id를 이름에 넣으면 새 셸에서 RUN을 새로 만들 때 이름이 달라 두 번째 `create`가 성공한다. 이름이 고정이면 API 서버가 같은 이름을 하나만 받으므로 그 자체가 잠금이다. 이미 있으면 `kubectl create`가 실패해 멈춘다. 다시 하려면 앞 Job이 끝났는지(또는 멈췄는지) 사람이 보고 지운 뒤 만든다. 띄워 두고 `exec`하는 도우미 Job(2절의 `-r2`·`-db`)은 이름으로 찾으므로 하나여야 해서, 블록이 먼저 지우고(파드까지) 새로 만든다. 정리는 둘 다 라벨로 한다.
- 명령은 bash와 zsh에서 같게 돌도록 썼다(따옴표 없는 변수의 단어 나누기에 기대지 않는다).
- 끝나면 지우고 0개를 확인한다. 옛 자동 드릴은 고아 클러스터·PVC를 다시 써서 거짓 PASS를 냈다.
- 앱 멈춤·재개와 Valkey 서버 내림·올림만 Git PR이다. selfHeal 때문에 `kubectl scale`은 되돌려진다(설계 B.8 E2).
- 필요한 권한은 사람 kubeconfig(cluster-admin)다. 봇 읽기 계정과 CI에는 없다.

```bash
export KUBECONFIG=~/.kube/homelab.yaml
set -o pipefail                   # 파이프 왼쪽(pg_dump 등)의 실패를 놓치지 않는다. 없으면 오른쪽이 성공하면 전체가 성공이다
APP=<앱 이름>
# 실행 id(22자): 초 단위 UTC 시각 + 난수 6자. 같은 분에 두 앱을 복원하거나 다시 시도해도 이름·라벨이 겹치지 않아
# 정리(라벨로 지우기)가 다른 실행의 PVC를 지우지 않는다. 이름에 앱 이름을 넣지 않는 이유는 2절 머리.
RUN=$(date -u +%Y%m%d-%H%M%S)-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')
# 이 실행의 확인 표식(ok-<이름>)과 목록 파일. 값(비밀번호·데이터)은 두지 않는다.
W=$(mktemp -d "${TMPDIR:-/tmp}/restore-$RUN.XXXXXX")
need() { for g in "$@"; do [ -f "$W/ok-$g" ] || { echo "멈춤: '$g' 확인이 끝나지 않았다" >&2; return 1; }; done; }
# 2절 단계의 의존 관계. need(앞 표식 확인)와 begin(무효화)이 같은 표를 쓴다. 고칠 때 이 표만 고친다.
deps() { case $1 in
  vars) echo run ;; lock) echo run vars ;; predump|tmp|suspended|auth) echo run vars ;; list) echo tmp auth ;;
  db) echo predump tmp suspended auth list ;; main) echo db list ;; acl) echo main ;; verify) echo acl ;; esac; }
# 블록을 (다시) 시작할 때 그 단계와, 그 단계에 기대는 단계(표의 역방향, 끝까지)의 표식을 지운다.
# 같은 RUN으로 다시 돌릴 때 옛 표식이 남아 실패한 단계를 통과한 것처럼 보이지 않게.
begin() { local g; rm -f "$W/ok-$1"
  for g in vars lock predump tmp suspended auth list db main acl verify; do
    case " $(deps $g) " in *" $1 "*) begin $g ;; esac; done; }
# lock 뒤의 2절 단계는 이 실행이 그 앱 DB의 복원 잠금을 쥐고 있을 때만 돈다(mine, 2절 머리). 표식이 아니라 매번 클러스터에서 본다.
step() { begin "$1"; need $(deps "$1"); case $1 in run|vars|lock) ;; *) mine ;; esac; }
( set -euo pipefail; step run
  out=$(kubectl get cluster,job,pvc,configmap -A -l homelab.ukyi.app/restore=$RUN -o name)
  [ -z "$out" ]
  touch "$W/ok-run" )
[ -f "$W/ok-run" ] && echo "통과: run" || echo "멈춤: 실행 id가 겹치거나 조회에 실패했다. RUN을 다시 만든다"
```

**확인이 실패하면 멈춘다.** 확인 블록은 `( set -euo pipefail ... touch "$W/ok-<이름>" )` 한 줄 뒤에 `[ -f "$W/ok-<이름>" ]`로 판정하는 모양이다. 서브셸이라 블록 안의 명령 하나가 실패하면 그 블록만 끝나고(셸은 남는다), 마지막 줄의 표식이 생기지 않는다. 서브셸 뒤에 `&&`·`||`를 붙이거나 `if`의 조건으로 쓰지 않는다. bash와 zsh는 그 자리의 명령에 `set -e`를 적용하지 않아, 안에서 실패해도 다음 줄로 넘어간다(2a 시험에서 그렇게 DB가 지워지는 것을 봤다). 지우거나 되돌리기 어려운 단계(DB 삭제, 복원, 앱 재개)의 블록은 `need <앞 표식들>`로 시작해, 앞의 확인 하나라도 끝나지 않았으면 아무것도 하지 않는다. 블록 안 변수는 밖으로 나오지 않으므로 다음 블록이 쓸 값은 `$W`의 파일로 넘긴다. 블록은 `step <단계>`로 시작한다. 그 단계와 그 단계에 기대는 단계의 표식을 먼저 지우고(`begin`), 기대는 앞 단계의 표식을 확인한다(`need`). 무효화 범위는 `deps` 표의 의존 관계와 같다. 그래서 4-1·4-2를 3단계(앱 멈춤)보다 먼저 돌려도 3단계가 그 표식을 지우지 않고, 3단계를 다시 돌리면 그에 기대는 4-3 뒤만 다시 돌리면 된다(시나리오 10 실측: 단계 순서로 지우던 이전 모양은 4-3을 `auth` 없음으로 멈췄다). 같은 `RUN`으로 블록을 다시 돌리면 지워진 표식의 블록을 차례로 다시 돌린다.

**DB에서 읽은 이름은 믿지 않는다.** 확장·스키마 이름과 버전은 앱이 만든 값이다(앱 자격이 털렸으면 공격자가 고른 값). `postgres`로 실행하는 SQL에 문자열로 이어 붙이지 않는다. 정규식과 허용 목록으로 거른 뒤 psql 변수로 넘기고, 식별자는 `:"이름"`, 문자열은 `:'값'`으로 psql이 인용하게 한다. psql 변수는 `-c`에서는 치환되지 않아 SQL은 표준 입력으로 보낸다. 화면에 내보낼 때는 `cat -v`로 제어문자를 막는다.

### 0.2 확인은 라벨로

```bash
kubectl -n database get cluster,job,pvc -l homelab.ukyi.app/restore=$RUN       # PostgreSQL 복원 뒤 0개
kubectl -n app-$APP get job,pvc,configmap -l homelab.ukyi.app/restore=$RUN     # Valkey 복원·PostgreSQL 복원(앱 역할 Job, 잠금) 뒤 0개
```

### 0.3 Valkey에 인증해 명령 보내기

서버 컨테이너에는 비밀번호 env가 없다(ACL 파일에 해시만 있다). Secret 값을 표준 입력으로 넘긴다. `-a` 인자는 `ps`에 보인다.

```bash
vk() {  # 사용: vk DBSIZE / vk INFO persistence
  kubectl -n app-$APP get secret $APP-valkey-auth -o jsonpath='{.data.password}' | base64 -d \
    | kubectl -n app-$APP exec -i deploy/$APP-valkey -- sh -c 'IFS= read -r REDISCLI_AUTH || true; export REDISCLI_AUTH; valkey-cli "$@"' sh "$@"
}
```

## 1. 영속 Valkey 복원 (설계 C.5.6, 시나리오 4)

대상은 `data/<앱>/values.yaml`에 `valkey.persistent: true`인 앱이다. 백업은 매일 03:30 KST에 CronJob `<앱>-valkey-backup`이 R2 `valkey/<앱>/dump-<UTC 시각>.rdb`로 올리고 14일 뒤 R2 lifecycle이 지운다. 백업은 서버와 같은 RDB 형식이다(9.2.x면 머리가 `VALKEY081`). 그래서 백업을 찍은 서버보다 낮은 판의 Valkey로는 복원하지 못한다(설계 C.5.6).

**왜 복원 모드가 필요한가:** `appendonly yes`인 채 시작하면 AOF가 RDB보다 이긴다. AOF 디렉터리를 지우고 `dump.rdb`만 두어도 Valkey 9.2.2는 RDB를 읽지 않고 빈 데이터로 시작해 빈 AOF를 새로 만든다(U18 로컬 실측 2026-10-23, 9.2.2 재실측 2026-12-14). 그래서 RDB는 `appendonly no`(복원 모드)로 읽고, 읽은 뒤 실행 중에 AOF를 켠다.

**데이터 확인은 키 수 고정 비교가 아니라 검증 키로 한다.** 복원 뒤에도 TTL 만료와 앱의 정상 쓰기로 키 수는 바뀐다. 그리고 앱은 복원 중에도 돌아(1단계) 키를 새로 쓰므로, 키 수가 0이 아니라는 것만으로는 복원한 데이터가 남았는지 알 수 없다(재시작 때 다 사라져도 앱이 키 하나를 쓰면 0이 아니다). 그래서 3단계가 RDB를 읽은 직후 이 실행의 검증 키 `homelab:restore:<실행 id>`(값 `1`, 비밀 아님, 만료 없음)를 직접 쓴다. 4·5단계는 그 키가 있어야 통과한다. 재시작 뒤 없으면 빈 데이터나 옛 AOF로 뜬 것이다. 6단계에서 지운다. 키 이름은 앱의 키 공간에 잠깐 보인다. 키가 0개가 아닌지와, 운영자가 아는 만료 없는 앱 표식 키(`MARK`, 모르면 비워 둔다)가 있는지도 함께 본다. 복원 직후 키 수(`$W/vk-dbsize`)는 참고로만 보여 준다.

**검증 키는 백업에 섞여 돌아올 수 있다.** 3단계의 `running: true`는 백업 CronJob도 다시 켠다(`restoreMode`와 무관). 6단계 전에 정기 백업이 돌면 검증 키가 R2 백업에 들어가고, 6단계가 서버에서 지워도 그 백업에는 남는다. 그 백업을 다른 `RUN`으로 복원하면 옛 검증 키가 돌아온다. 이번 키만 빼고 세면 앱 키가 0개인 백업도 그 옛 키 하나로 3단계를 통과한다(#891 리뷰). 그래서 이 실행의 키 하나가 아니라 `homelab:restore:*` 전부를 앱 키 수에서 빼고(`vkapp`), 6단계에서 전부 지운다. CLI(`homelab cache restore`)도 같다.

변수 블록과 함수 블록을 차례로 정의한다. 함수 블록은 정의할 때 변수를 읽지 않는다(1.1은 `RUN`을 CLI 기록에서 얻어 함수 블록만 정의한다).

```bash
MARK=''    # 운영자가 아는 만료 없는 앱 표식 키(선택). 모르면 비워 둔다
VKEY="homelab:restore:$RUN"   # 3단계가 쓰는 이 실행의 검증 키. 같은 RUN의 재시도는 같은 키를 쓴다
```

```bash
# 숫자 하나인지. valkey-cli가 오류 문구를 내도 걸린다.
num() { case $1 in ''|*[!0-9]*) return 1 ;; esac; }
# 검증 키(homelab:restore:*) 목록, 한 줄에 하나. 이 실행 것만이 아니다(백업에서 돌아온 옛 RUN 것, 위). KEYS는 서버를 막아
# SCAN(valkey-cli --scan)으로 본다. SCAN은 같은 키를 두 번 낼 수 있어 sort -u. 꼴이 다른 줄(오류 문구 등)이 있으면 실패한다.
# grep 종료 코드는 ||로 받는다. set -e 블록에서 정상인 1(모두 맞음)에 끝나지 않게(zsh는 명령 치환 안에도 set -e가 걸린다).
vkmarks() { local s c=0
  s=$(vk --scan --pattern 'homelab:restore:*') || return 1
  s=$(printf '%s\n' "$s" | tr -d '\r' | sed '/^$/d' | LC_ALL=C sort -u) || return 1
  [ -n "$s" ] || return 0
  printf '%s\n' "$s" | LC_ALL=C grep -avqE '^homelab:restore:[a-z0-9][a-z0-9-]*$' || c=$?
  [ "$c" -eq 1 ] || { echo "검증 키 목록에 꼴이 다른 줄이 있다(grep $c)" >&2; return 1; }
  printf '%s\n' "$s"; }
# 앱 키 수: DBSIZE에서 검증 키를 모두 뺀 값. 둘을 한 번에 읽지 않아 그 사이 앱 쓰기만큼 어긋날 수 있다.
vkapp() { local n m k=0; n=$(vk DBSIZE) || return 1
  num "$n" || { echo "DBSIZE가 숫자가 아니다($(printf '%s' "$n" | cat -v))" >&2; return 1; }
  m=$(vkmarks) || return 1; [ -z "$m" ] || k=$(printf '%s\n' "$m" | wc -l | tr -d ' ')
  echo $((n - k)); }
# CONFIG GET appendonly의 값(둘째 줄).
vkaof() { local a; a=$(vk CONFIG GET appendonly) || return 1; printf '%s\n' "$a" | tr -d '\r' | sed -n 2p; }
# AOF가 지금 데이터로 다 쓰였는지(INFO persistence 넷 다). 함정: RDB 저장(BGSAVE, 기본 save 지점) 중에 AOF를 켜면
# Valkey 9.2.2는 첫 AOF 생성을 예약만 해 aof_enabled:1·aof_rewrite_in_progress:0·status ok인 채 aof_rewrite_scheduled:1이다
# (로컬 실측, 저장이 끝나야 rewrite가 시작된다). 이때 재시작하면 AOF가 없거나 옛 것이라 데이터가 비거나 옛 상태로 돌아간다.
# INFO 줄 끝에는 CR이 있다.
aofok() { printf '%s\n' "$1" | tr -d '\r' | awk -F: '{ v[$1] = $2 } END { exit !(v["aof_enabled"] == "1" &&
  v["aof_rewrite_in_progress"] == "0" && v["aof_rewrite_scheduled"] == "0" && v["aof_last_bgrewrite_status"] == "ok") }'; }
# 지금 데이터가 이 복원의 것인지: 키가 0개가 아니고, 검증 키가 있고, 표식 키를 적었으면 그 키도 있다.
# 아니면 지금 값을 알리고 실패한다. 3단계가 검증 키를 쓰기 전에는 부르지 않는다.
vkdata() { local n v m=-; n=$(vk DBSIZE) || return 1; v=$(vk EXISTS "$VKEY") || return 1
  if [ -n "${MARK:-}" ]; then m=$(vk EXISTS "$MARK") || return 1; fi
  if num "$n" && [ "$n" -gt 0 ] && [ "$v" = 1 ] && { [ -z "${MARK:-}" ] || [ "$m" = 1 ]; }; then return 0; fi
  echo "키 수 $(printf '%s' "$n" | cat -v), 검증 키 $(printf '%s' "$v" | cat -v)(1이어야 한다), 표식 키 $(printf '%s' "$m" | cat -v)(적었으면 1). 복원 직후 키 수 $(cat "$W/vk-dbsize" 2>/dev/null || echo '?')" >&2
  return 1; }
```

0. 백업이 있는지 본다. 수동 백업이 필요하면(시나리오 4) 지금 하나 만든다.

   ```bash
   TRY=$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')        # 시도마다 새로. 실패 뒤 다시 만들 때 이름이 겹치지 않는다
   # 한 블록이다. 라벨(0.2·6단계의 라벨 확인)은 만드는 요청에 함께 넣는다. 만든 뒤 따로 label하면 그게 실패할 때
   # 백업은 돌고 라벨 없는 Job이 남아 6단계 정리에서 빠진다.
   ( set -euo pipefail
   kubectl -n app-$APP create job --from=cronjob/$APP-valkey-backup backup-$RUN-$TRY --dry-run=client -o yaml \
     | kubectl label --local -f - homelab.ukyi.app/restore=$RUN -o yaml \
     | kubectl -n app-$APP create -f -
   kubectl -n app-$APP wait --for=condition=complete job/backup-$RUN-$TRY --timeout=10m
   kubectl -n app-$APP logs job/backup-$RUN-$TRY -c upload       # "올림: r2:<버킷>/valkey/<앱>/dump-....rdb"
   )
   [ $? -eq 0 ] && echo "수동 백업 끝" || echo "멈춤: 수동 백업 Job을 만들지 못했거나 끝나지 않았다. 'kubectl -n app-$APP get job -l homelab.ukyi.app/restore=$RUN'으로 본다"
   ```

1. **서버 내림(PR):** `data/<앱>/values.yaml`의 `valkey`에 `running: false`. 병합 뒤 Deployment `<앱>-valkey`가 없고 PVC `valkey-data`는 남는지, 백업 CronJob이 `SUSPEND True`인지 본다. 앱은 Valkey 오류를 내지만 계속 돈다.

   ```bash
   kubectl -n app-$APP get deploy,pvc,cronjob
   ```

2. **복원 Job:** PVC에 RDB를 `dump.rdb`로 두고 `appendonlydir`을 지운다. 이 PVC에는 한 번에 파드 하나만 써야 한다. 두 파드가 함께 돌면 `/data/dump.rdb.new` 받기·옮기기와 `appendonlydir` 지우기가 섞인다. `ReadWriteOnce`는 같은 노드의 여러 파드를 막지 않는다. 그래서 두 겹으로 막는다.
   - Job 이름은 실행 id와 무관하게 앱마다 하나(`restore-vk`)다. 앞 Job이 남아 있으면 RUN이 달라도 `kubectl create`가 `AlreadyExists`로 실패한다(API 서버가 이름을 원자적으로 하나만 받는다).
   - 만들기 직전에 그 ns에서 `valkey-data`를 마운트하는 끝나지 않은 파드와, 그 PVC를 마운트하는 끝나지 않은 Job(이름·라벨 무관)이 하나라도 있으면 멈춘다. 이름이 다른 옛 모양(`restore-<실행 id>-vk`, `restore-<실행 id>-vk-<시도 id>`)의 Job, 지우는 중(Terminating)인 파드, 아직 내려가지 않은 서버 파드가 여기에 걸린다.
   - 다시 하려면 `kubectl -n app-$APP get job,pod -L homelab.ukyi.app/restore`로 앞 Job이 끝났는지(또는 멈췄는지)와 어느 실행의 것인지 보고, 로그를 남긴 뒤 지우고(파드가 없어질 때까지) 만든다.

   `OBJECT=latest`면 가장 최근 것이다(이름이 UTC 시각이라 정렬이 시각순). 특정 시점이면 파일 이름을 적는다. 서버가 uid 1000으로 쓴 파일을 지워야 해서 같은 uid로 돈다(local-retain hostPath PV에는 fsGroup이 적용되지 않는다).

   ```bash
   OBJECT=latest
   # 한 블록이다. 앞 확인에 걸리거나 restore-vk가 이미 있으면 이 블록은 거기서 끝난다(뒤의 wait·logs가 앞 Job을 보지 않게).
   ( set -euo pipefail
   # 이 PVC를 쓰는(쓸) 것이 남아 있으면 멈춘다. 이름·라벨로 거르지 않는다(옛 이름의 Job, 서버 파드도 걸리게).
   # 파드: Succeeded·Failed가 아니면(지우는 중 포함) 아직 쓸 수 있다. Job: Complete·Failed 조건이 없으면 파드를 다시 만들 수 있다.
   pods=$(kubectl -n app-$APP get pod -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\t"}{.spec.volumes[*].persistentVolumeClaim.claimName}{"\n"}{end}')
   jobs=$(kubectl -n app-$APP get job -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.conditions[?(@.status=="True")].type}{"\t"}{.spec.template.spec.volumes[*].persistentVolumeClaim.claimName}{"\n"}{end}')
   bp=$(printf '%s\n' "$pods" | awk -F'\t' '$2 != "Succeeded" && $2 != "Failed" && (" " $3 " ") ~ / valkey-data / { print "pod/" $1 }')
   bj=$(printf '%s\n' "$jobs" | awk -F'\t' '(" " $2 " ") !~ / (Complete|Failed) / && (" " $3 " ") ~ / valkey-data / { print "job/" $1 }')
   if [ -n "$bp$bj" ]; then printf '%s\n' "$bp" "$bj" | cat -v >&2
     echo "valkey-data를 쓰는 파드·Job이 남아 있다(위). 끝났는지 보고 지운 뒤 다시 한다" >&2; exit 1; fi
   BUCKET=$(kubectl -n app-$APP get cronjob $APP-valkey-backup \
     -o jsonpath='{.spec.jobTemplate.spec.template.spec.containers[0].env[?(@.name=="BUCKET")].value}')
   kubectl create -f - <<EOF
   apiVersion: batch/v1
   kind: Job
   metadata:
     name: restore-vk
     namespace: app-$APP
     labels: { homelab.ukyi.app/restore: "$RUN" }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 900
     template:
       metadata:
         # 백업 Job의 NetworkPolicy(<앱>-valkey-backup, R2 443과 DNS)를 같이 쓴다.
         labels: { homelab.ukyi.app/restore: "$RUN", homelab.ukyi.app/role: valkey-backup }
       spec:
         restartPolicy: Never
         automountServiceAccountToken: false
         securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
         containers:
           - name: restore
             image: docker.io/rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134
             command: ["/bin/sh", "-c"]
             args:
               - |
                 set -eu
                 dir="r2:\${BUCKET}/valkey/\${APP}"
                 obj="\${OBJECT}"
                 [ "\$obj" = latest ] && obj="\$(rclone lsf "\$dir" | sort | tail -1)"
                 [ -n "\$obj" ] || { echo "백업이 없다: \$dir" >&2; exit 1; }
                 echo "받음: \$dir/\$obj"
                 rclone copyto "\$dir/\$obj" /data/dump.rdb.new
                 test -s /data/dump.rdb.new
                 rm -rf /data/appendonlydir
                 mv /data/dump.rdb.new /data/dump.rdb
                 ls -la /data
             env:
               - { name: APP, value: "$APP" }
               - { name: BUCKET, value: "$BUCKET" }
               - { name: OBJECT, value: "$OBJECT" }
               - { name: HOME, value: /tmp }
               - { name: RCLONE_CONFIG_R2_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_R2_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_R2_REGION, value: auto }
               - { name: RCLONE_CONFIG_R2_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_R2_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: $APP-valkey-backup-r2, key: R2_ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_R2_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: $APP-valkey-backup-r2, key: R2_SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_R2_ENDPOINT, valueFrom: { secretKeyRef: { name: $APP-valkey-backup-r2, key: R2_ENDPOINT } } }
             resources: { requests: { cpu: 10m, memory: 64Mi }, limits: { memory: 64Mi } }
             securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
             volumeMounts:
               - { name: data, mountPath: /data }
               - { name: tmp, mountPath: /tmp }
         volumes:
           - { name: data, persistentVolumeClaim: { claimName: valkey-data } }
           - { name: tmp, emptyDir: { sizeLimit: 16Mi } }
   EOF
   kubectl -n app-$APP wait --for=condition=complete job/restore-vk --timeout=15m
   kubectl -n app-$APP logs job/restore-vk          # 받은 객체와 /data의 dump.rdb, appendonlydir 없음
   )
   # 서브셸 뒤에 ||·&&를 붙이지 않는다(그 자리에서는 안의 set -e가 꺼진다, 0.1). 종료 코드는 다음 줄에서 본다.
   [ $? -eq 0 ] && echo "복원 Job 끝" || echo "멈춤: 복원 Job을 만들지 못했거나 끝나지 않았다. 'kubectl -n app-$APP get job,pod -L homelab.ukyi.app/restore'로 앞 Job을 본다"
   ```

3. **복원 모드로 올림(PR):** `running: true`와 `restoreMode: true`를 함께. 새 파드가 `appendonly no`로 떠 RDB를 읽는다. 앱 키(검증 키 `homelab:restore:*`를 모두 뺀 수)가 0개가 아닌지, 표식 키를 적었으면 그 키가 있고 만료 시간이 없는지 보고, 복원 직후 키 수를 적어 둔 뒤 검증 키를 쓴다. 다시 돌리면 검증 키를 다시 쓰고 4·5단계 표식도 지운다(그 뒤 단계를 다시 한다). 4단계가 "검증 키 0"으로 멈추면(복원 모드인 채 서버가 다시 떠 RDB를 다시 읽었다) 이 단계부터 다시 한다.

   ```bash
   ( set -euo pipefail
   rm -f "$W/ok-vk-loaded" "$W/ok-vk-aof" "$W/ok-vk-reloaded"
   kubectl -n app-$APP rollout status deploy/$APP-valkey --timeout=5m
   a=$(vkaof); [ "$a" = no ] || { echo "복원 모드가 아니다(appendonly $(printf '%s' "$a" | cat -v)). restoreMode가 반영됐는지 본다" >&2; exit 1; }
   # 검증 키는 모두 빼고 센다. 다시 돌릴 때 앞에서 쓴 이번 키도, 백업에서 돌아온 옛 RUN 키도 앱 데이터가 아니다.
   n=$(vkapp)
   if [ "$n" -le 0 ]; then echo "앱 키가 0개다(검증 키 homelab:restore:*는 빼고 센다). 받은 RDB가 비었거나 읽히지 않았다" >&2; exit 1; fi
   if [ -n "${MARK:-}" ]; then
     m=$(vk EXISTS "$MARK"); [ "$m" = 1 ] || { echo "표식 키가 없다" >&2; exit 1; }
     t=$(vk TTL "$MARK"); [ "$t" = -1 ] || { echo "표식 키에 만료 시간이 있다(TTL $(printf '%s' "$t" | cat -v)). 만료 시간이 없는 키를 고르거나 비워 둔다" >&2; exit 1; }
   fi
   printf '%s\n' "$n" > "$W/vk-dbsize"
   r=$(vk SET "$VKEY" 1); [ "$r" = OK ] || { printf '%s\n' "$r" | cat -v >&2; exit 1; }
   t=$(vk TTL "$VKEY"); [ "$t" = -1 ] || { echo "검증 키의 TTL이 $(printf '%s' "$t" | cat -v)다" >&2; exit 1; }
   vkdata
   touch "$W/ok-vk-loaded" )
   [ -f "$W/ok-vk-loaded" ] && echo "복원 모드로 읽음: 앱 키 $(cat "$W/vk-dbsize")개" || echo "멈춤: 복원 모드로 읽지 못했거나 앱 키가 0개이거나 적은 표식 키가 없다(위)"
   ```

4. **AOF 다시 켜기:** 실행 중에 켜면 지금 데이터로 AOF base를 새로 쓴다. 켜기 전에 데이터(검증 키 포함)를 본다(빈 데이터를 AOF로 굳히지 않게). `CONFIG SET appendonly yes`는 그 자리에서 rewrite를 시작하거나(`aof_rewrite_in_progress:1`) 예약한다(`aof_rewrite_scheduled:1`, 위 함정). 그래서 진행·예약이 모두 0이고 성공했을 때(`aofok`) 그 rewrite가 끝난 것이다. 예약 상태는 RDB 저장이 끝난 뒤 rewrite가 시작될 때까지 기다린다. 10분 안에 끝나지 않으면 멈춘다. 다시 돌려도 된다. 이미 켜져 있으면(예: 서버가 AOF 설정으로 다시 떠 AOF를 읽었다) `CONFIG SET`은 아무것도 바꾸지 않고 상태만 다시 본다. `aof_rewrites` 같은 횟수는 보지 않는다(서버가 다시 뜨면 0으로 돌아간다).

   ```bash
   ( set -euo pipefail
   rm -f "$W/ok-vk-aof" "$W/ok-vk-reloaded"
   [ -f "$W/ok-vk-loaded" ] || { echo "멈춤: 3단계 확인이 끝나지 않았다" >&2; exit 1; }
   vkdata
   r=$(vk CONFIG SET appendonly yes); [ "$r" = OK ] || { printf '%s\n' "$r" | cat -v >&2; exit 1; }
   i=0
   while :; do
     info=$(vk INFO persistence)
     if aofok "$info"; then break; fi
     i=$((i + 1)); [ "$i" -lt 120 ] || { echo "AOF rewrite가 10분 안에 끝나지 않았다" >&2
       printf '%s\n' "$info" | tr -d '\r' | grep -E '^(aof_|rdb_bgsave_in_progress)' | cat -v >&2; exit 1; }
     sleep 5
   done
   vkdata
   touch "$W/ok-vk-aof" )
   [ -f "$W/ok-vk-aof" ] && echo "AOF 다 씀" || echo "멈춤: AOF를 켜지 못했거나 rewrite가 끝나지 않았다(위). 데이터가 없으면 켜지 않았다. 검증 키만 0이면 3단계부터 다시 한다"
   ```

5. **복원 모드 끄기(PR):** `restoreMode`와 `running` 줄을 지운다. ConfigMap만 바뀌고 파드는 그대로다(실행 중 설정은 이미 AOF on). 병합 뒤 서버를 한 번 다시 띄워 AOF에서 다시 읽히는지 본다(검증 키가 있는지, 키가 0개가 아닌지, 표식 키를 적었으면 있는지). 검증 키가 없으면 앱이 새로 쓴 키가 있어도 멈춘다.

   **PR을 기다리는 동안 서버가 다시 떴을 수 있다.** 복원 모드 설정으로 다시 떴으면 `appendonly no`로 돌아가 AOF가 없는 상태다. 그대로 다시 띄우면 데이터가 비거나 옛 상태로 돌아간다. 그래서 다시 띄우기 직전에 ConfigMap에 복원 모드가 없는지, 실행 중 `appendonly`가 yes인지, AOF가 다 쓰였는지(`aofok`), 데이터가 있는지를 다시 본다. `appendonly`나 AOF 상태가 다르면 블록이 4단계 표식을 지우고 멈춘다. 그때는 4단계부터 다시 하고 이 블록을 다시 돌린다. 데이터가 없으면(검증 키 없음, 0개, 또는 적은 표식 키 없음) 다시 띄우지 않고 멈춘다. 원인(언제 다시 떴는지, 파드 로그)을 본 뒤 1단계(서버 내림)부터 다시 한다.

   다시 띄우기는 `rollout restart`(Deployment 업데이트)로 한다. 파드를 직접 지우지 않는다. `Recreate`가 "옛 파드가 모두 끝난 뒤 새 파드를 만든다"를 보장하는 것은 Deployment 업데이트 때뿐이다. 파드를 지우면 ReplicaSet이 옛 파드가 끝나기(Terminating) 전에 새 파드를 만들어, 두 서버가 같은 PVC의 AOF·RDB를 함께 쓴다(로컬 kind 1.37 실측: 직접 삭제는 약 14초 겹침, `rollout restart`는 겹침 없음). Argo CD는 `rollout restart`가 더하는 주석을 되돌리지 않는다(Git에 없는 필드라 비교하지 않는다, rotate.md와 같다).

   ```bash
   ( set -euo pipefail
   rm -f "$W/ok-vk-reloaded"
   [ -f "$W/ok-vk-aof" ] || { echo "멈춤: 4단계 확인이 끝나지 않았다" >&2; exit 1; }
   # 병합이 반영됐는지: 덮어쓰기 ConfigMap에 appendonly no가 남아 있으면 다시 띄울 때 복원 모드로 뜬다.
   ov=$(kubectl -n app-$APP get configmap valkey-overrides -o jsonpath='{.data.overrides\.conf}')
   if printf '%s\n' "$ov" | grep -Eq '^[[:space:]]*appendonly[[:space:]]+no'; then
     echo "ConfigMap valkey-overrides에 아직 복원 모드가 있다. PR 병합과 Argo CD 동기화를 기다린다" >&2; exit 1; fi
   # 재시작 전 다시 보기(PR 대기 중 서버가 다시 떴을 수 있다). 다르면 4단계부터.
   a=$(vkaof)
   if [ "$a" != yes ]; then rm -f "$W/ok-vk-aof"
     echo "appendonly가 $(printf '%s' "$a" | cat -v)다(PR 대기 중 서버가 다시 떴다). 4단계부터 다시 한다" >&2; exit 1; fi
   info=$(vk INFO persistence)
   if ! aofok "$info"; then rm -f "$W/ok-vk-aof"
     printf '%s\n' "$info" | tr -d '\r' | grep -E '^(aof_|rdb_bgsave_in_progress)' | cat -v >&2
     echo "AOF가 다 쓰이지 않았다(진행·예약 중이거나 실패, 위). 4단계부터 다시 한다" >&2; exit 1; fi
   vkdata
   kubectl -n app-$APP rollout restart deploy/$APP-valkey
   kubectl -n app-$APP rollout status deploy/$APP-valkey --timeout=5m
   a=$(vkaof); [ "$a" = yes ] || { echo "다시 띄운 뒤 appendonly가 $(printf '%s' "$a" | cat -v)다" >&2; exit 1; }
   vkdata
   touch "$W/ok-vk-reloaded" )
   [ -f "$W/ok-vk-reloaded" ] && echo "AOF에서 다시 읽음" || echo "멈춤: 위 이유를 본다. '4단계부터'면 4단계와 이 블록을, 데이터가 없으면 더 다시 띄우지 말고 원인을 본 뒤 1단계(서버 내림)부터 한다"
   kubectl -n app-$APP get cronjob $APP-valkey-backup   # SUSPEND False
   ```

6. **정리:** 이 실행의 Job(수동 백업·복원의 모든 시도)을 라벨로 지우고 0.2의 확인이 0개인지 본다. 검증 키는 이 실행 것만이 아니라 남은 `homelab:restore:*`를 전부 지우고(백업에서 돌아온 옛 RUN 것. 남기면 다음 정기 백업이 또 가져간다) 0개인지 본다. 검증 키는 서버가 떠 있을 때만 지울 수 있다. 중간에 그만둔 실행이면 서버가 뜬 뒤 이 블록을 다시 돌린다(다음 복원의 3단계는 남은 키를 빼고 센다).

   ```bash
   ( set -euo pipefail
   rm -f "$W/ok-vk-clean"
   # foreground: 파드까지 없어진 뒤 돌아온다. 기본(background)은 Job만 먼저 지워, 실행 라벨이 없는 수동 백업 파드가
   # 아래 라벨 확인에 걸리지 않은 채 남는다(그 파드 템플릿에는 실행 라벨이 없다). Job이 이미 지워진 재시도에 남은
   # 복원 Job 파드는 직접 지운다. 그때 남은 수동 백업 파드는 이 블록이 찾지 못한다(1.1은 기록의 backup.jobs로 본다).
   kubectl -n app-$APP delete job -l homelab.ukyi.app/restore=$RUN --cascade=foreground --timeout=5m
   kubectl -n app-$APP delete pod -l homelab.ukyi.app/restore=$RUN --timeout=5m
   out=$(kubectl -n app-$APP get job,pod,pvc -l homelab.ukyi.app/restore=$RUN -o name)
   if [ -n "$out" ]; then printf '%s\n' "$out" | cat -v >&2; echo "이 실행의 객체가 남았다(위)" >&2; exit 1; fi
   mk=$(vkmarks)
   # vk 안의 명령이 루프의 입력(키 목록)을 읽지 않게 /dev/null을 준다. DEL의 답은 1(지움)이나 0(이미 없음)이다.
   while IFS= read -r k; do
     [ -n "$k" ] || continue
     r=$(vk DEL "$k" </dev/null); case $r in 0|1) ;; *) printf '%s\n' "$r" | cat -v >&2; exit 1 ;; esac
   done <<<"$mk"
   left=$(vkmarks)
   if [ -n "$left" ]; then printf '%s\n' "$left" | cat -v >&2; echo "검증 키가 남았다(위)" >&2; exit 1; fi
   touch "$W/ok-vk-clean" )
   [ -f "$W/ok-vk-clean" ] && echo "정리 끝: 이 실행의 Job 0개, 검증 키 0개" || echo "멈춤: 위 이유를 본다. 서버가 떠 있지 않아 검증 키를 못 지웠으면 뜬 뒤 다시 돌린다"
   ```

백업 Job의 ACL은 `default` 사용자(`~* &* +@all`)다. 사용자를 나누면 백업 Job의 복제본에는 `psync`·`replconf`를 준다(9.2.2 로컬 실측 2026-12-15: `sync`만 주면 동기화 뒤 연결이 유지되지 않아 Job이 10분 뒤 실패하고, `replconf`가 없으면 복제본이 판을 알리지 못한다).

### 1.1 CLI `cache restore`가 복원 표식 키를 잃고 멈췄을 때

CLI `homelab cache restore <앱>`은 이 절의 검증 키를 복원 표식 키라 부른다(`homelab:restore:<CLI 실행 id>`). 5단계의 재시작 전이나 뒤에 그 키가 없으면 "복원 표식 키 …이 없다"로 멈추고, 실행 기록(앱 ns의 ConfigMap `restore-vk`)에 `suspect.marker`를 남긴다. 그 뒤로는 같은 명령을 다시 쳐도, `--accept-empty`·`--abort`·`--finish`를 붙여도 모두 멈춘다. 키 수로는 "복원한 키가 다 사라지고 앱이 새 키를 썼다"를 가릴 수 없어 CLI가 판단하지 않는다. 표식 키를 다시 넣어도 기록이 남아 풀리지 않는다. 사람이 데이터를 보고 아래 3의 둘 중 하나로 끝낸다.

1. **기록 읽기.** 값은 비밀이 아니다(실행 id, 받은 객체, 키 수, 끝낸 단계 표시).

   ```bash
   export KUBECONFIG=~/.kube/homelab.yaml
   APP=<앱 이름>
   kubectl -n app-$APP get configmap restore-vk -o go-template='{{range $k, $v := .data}}{{$k}}={{$v}}{{"\n"}}{{end}}' | cat -v
   ```

   - `run`: CLI 실행 id. 표식 키는 `homelab:restore:<run>`, Job 라벨은 `homelab.ukyi.app/restore=<run>`이다.
   - `got`: 복원 Job이 받은 백업 객체(`r2:<버킷>/valkey/<앱>/dump-<UTC>.rdb`).
   - `dbsize`: RDB를 읽은 직후의 앱 키 수(표식 키 제외). `dbsize.pre`: 첫 재시작 직전의 앱 키 수. 없으면 재시작 전에 멈췄다.
   - `suspect.marker=1`이 이 멈춤이다. `suspect.empty=1`이 함께 있으면 앱 키 0개도 본 적이 있다. `ok.*`는 끝낸 단계다.

2. **데이터 확인.** 값은 보지 않는다. 키 수, 표식 키, AOF 상태만 본다. 먼저 CLI 기록의 실행 id를 `RUN`으로 읽고 꼴을 본다. 0.1 블록과 1절 머리의 변수 블록은 돌리지 않는다(0.1은 새 `RUN`을 만든다).

   ```bash
   RUN=$(kubectl -n app-$APP get configmap restore-vk -o jsonpath='{.data.run}')
   case $RUN in ''|*[!a-z0-9]*) echo "멈춤: 기록의 run을 읽지 못했거나 꼴이 아니다. 더 하지 않는다" >&2 ;; *) echo "CLI 실행 id: $RUN" ;; esac
   MARK=''    # 운영자가 아는 만료 없는 앱 표식 키(1절 머리와 같다). 모르면 비워 둔다
   ```

   그다음 0.3의 `vk`와 1절 머리의 함수 블록을 이 셸에 정의하고 확인한다.

   ```bash
   ( set -euo pipefail
   case $RUN in ''|*[!a-z0-9]*) echo "기록의 run 꼴이 아니다" >&2; exit 1 ;; esac
   ov=$(kubectl -n app-$APP get configmap valkey-overrides -o jsonpath='{.data.overrides\.conf}')
   if printf '%s\n' "$ov" | grep -Eq '^[[:space:]]*appendonly[[:space:]]+no'; then echo "ConfigMap: 복원 모드가 남아 있다"; else echo "ConfigMap: 복원 모드 없음"; fi
   a=$(vkaof); echo "실행 중 appendonly: $(printf '%s' "$a" | cat -v)"
   info=$(vk INFO persistence)
   if aofok "$info"; then echo "AOF: 다 씀"; else echo "AOF: 다 쓰이지 않음(아래)"
     printf '%s\n' "$info" | tr -d '\r' | grep -E '^(aof_|rdb_bgsave_in_progress)' | cat -v || true; fi
   n=$(vkapp); echo "앱 키: ${n}개(기록의 dbsize·dbsize.pre와 견준다. TTL 만료와 앱 쓰기로 달라도 된다)"
   mk=$(vkmarks); k=0; [ -z "$mk" ] || k=$(printf '%s\n' "$mk" | wc -l | tr -d ' ')
   v=$(vk EXISTS "homelab:restore:$RUN"); echo "표식 키: 모두 ${k}개, 이 실행 것 $(printf '%s' "$v" | cat -v)"
   if [ -n "${MARK:-}" ]; then m=$(vk EXISTS "$MARK"); t=$(vk TTL "$MARK")
     echo "앱 표식 키: 있음 $(printf '%s' "$m" | cat -v)(1이어야 한다), TTL $(printf '%s' "$t" | cat -v)(-1이어야 한다)"; fi
   kubectl -n app-$APP get cronjob $APP-valkey-backup )    # SUSPEND False
   [ $? -eq 0 ] || echo "멈춤: 확인을 마치지 못했다(위). 판단하지 않는다"
   ```

3. **판단.** 아래가 모두 맞으면 **데이터가 맞다**:
   - ConfigMap에 복원 모드가 없고, 실행 중 `appendonly`가 yes이고, AOF가 다 쓰였다.
   - 앱 키가 0개가 아니다. 앱이 다 지운 것이 정상이라고 알면 0개도 된다.
   - `MARK`를 적었으면 있고 TTL이 -1이다.
   - 앱에서 보이는 데이터(예: 세션, 큐)가 받은 백업 시점에서 이어진다.

   이 실행의 표식 키가 다시 보이는 것은 근거가 아니다(누가 다시 넣었을 수 있다). `MARK`도 없고 앱으로도 가릴 수 없으면 맞지 않은 쪽으로 본다.

   **맞으면:** 4(표식 키 지우기)와 5(기록 지우기)로 끝낸다. CLI가 못 한 판단과 정리를 사람이 대신한다. 나머지는 맞는데 `appendonly`가 no이거나 AOF가 다 쓰이지 않았으면 그대로 끝내지 않는다. 다음 재시작이 디스크의 옛 AOF를 읽어 그사이 쓰기를 잃는다. 4단계처럼 켜고 기다린 뒤 2를 다시 돌린다.

   ```bash
   ( set -euo pipefail
   r=$(vk CONFIG SET appendonly yes); [ "$r" = OK ] || { printf '%s\n' "$r" | cat -v >&2; exit 1; }
   i=0
   while :; do
     info=$(vk INFO persistence)
     if aofok "$info"; then break; fi
     i=$((i + 1)); [ "$i" -lt 120 ] || { echo "AOF rewrite가 10분 안에 끝나지 않았다" >&2; exit 1; }
     sleep 5
   done )
   [ $? -eq 0 ] && echo "AOF 다 씀. 2를 다시 돌린다" || echo "멈춤: AOF를 켜지 못했거나 rewrite가 끝나지 않았다(위)"
   ```

   **맞지 않으면:** 복원한 데이터를 잃었다고 본다. 5로 이 실행의 Job과 기록을 지운 뒤 1절을 처음부터 새 실행으로 한다(CLI든 이 문서든). 백업은 `latest`로 두지 않고 이름으로 고른다(CLI `--object dump-<UTC>.rdb`, 이 문서는 2단계 `OBJECT`). 3단계부터 정기 백업이 다시 돌아, `latest`가 복원 중(데이터를 잃은 뒤일 수 있다)에 찍은 것일 수 있다. 기본은 기록의 `got`보다 앞의 객체다. 표식 키는 복원 과정에서 사라진 것이라 `got`의 내용 탓은 아니다. `got`에 문제가 없었다고 판단하면 `got`을 다시 써도 된다.

4. **표식 키 지우기(맞을 때만).** 6단계 블록을 그대로 돌린다(`RUN`은 2의 값, `$W`가 없으면 먼저 `W=$(mktemp -d)`). "정리 끝"이 나와야 한다. 이번 키와 백업에서 돌아온 옛 키를 모두 지우고 이 실행의 Job도 지운다.

5. **기록 지우기.** 기록은 CLI의 잠금이다. 지우면 새 `cache restore`가 시작할 수 있어, 이 실행의 Job·파드(기록의 `backup.jobs`에 적힌 수동 백업 Job의 파드 포함)가 0개이고 다른 복원이 없을 때만 지운다.

   ```bash
   ( set -euo pipefail
   case $RUN in ''|*[!a-z0-9]*) echo "RUN 꼴이 아니다" >&2; exit 1 ;; esac
   # 2에서 본 그 실행의 기록인지 먼저 본다(수동 백업 Job 이름을 이 기록에서 읽는다). 지우기 직전에 한 번 더 본다.
   r=$(kubectl -n app-$APP get configmap restore-vk -o jsonpath='{.data.run}')
   [ "$r" = "$RUN" ] || { echo "기록의 run이 $(printf '%s' "$r" | cat -v)다(2에서 본 것과 다르다)" >&2; exit 1; }
   bjobs=$(kubectl -n app-$APP get configmap restore-vk -o jsonpath='{.data.backup\.jobs}')
   # 이 실행의 Job(복원 Job restore-vk, 수동 백업 backup-<run>-<시도>). foreground라 파드까지 없어진 뒤 돌아온다.
   # Job이 이미 지워진 재시도(앞에서 background로 지웠다)에는 파드가 남아 있을 수 있어 파드도 직접 지운다(지워질 때까지 기다린다).
   kubectl -n app-$APP delete job -l homelab.ukyi.app/restore=$RUN --cascade=foreground --timeout=5m
   kubectl -n app-$APP delete pod -l homelab.ukyi.app/restore=$RUN --timeout=5m
   # 함정: 수동 백업 파드에는 실행 라벨도 valkey-data도 없어 라벨 확인과 아래 다른 복원 검사에 모두 걸리지 않는다.
   # 기록의 backup.jobs(쉼표 목록)의 Job마다 job-name 라벨로 파드를 지우고 0개인지 본다(CLI의 runObjects와 같다).
   while IFS= read -r j; do
     [ -n "$j" ] || continue
     case $j in "backup-$RUN-"????) ;; *) echo "기록의 backup.jobs 꼴이 아니다" >&2; exit 1 ;; esac
     printf '%s\n' "$j" | LC_ALL=C grep -aqxE 'backup-[a-z0-9]{1,22}-[0-9a-f]{4}' || { echo "기록의 backup.jobs 꼴이 아니다" >&2; exit 1; }
     kubectl -n app-$APP delete job "$j" --cascade=foreground --timeout=5m --ignore-not-found
     kubectl -n app-$APP delete pod -l "job-name=$j" --timeout=5m
     out=$(kubectl -n app-$APP get pod -l "job-name=$j" -o name)
     if [ -n "$out" ]; then printf '%s\n' "$out" | cat -v >&2; echo "수동 백업 파드가 남았다(위)" >&2; exit 1; fi
   done <<<"$(printf '%s' "$bjobs" | tr ',' '\n')"
   out=$(kubectl -n app-$APP get job,pod -l homelab.ukyi.app/restore=$RUN -o name)
   if [ -n "$out" ]; then printf '%s\n' "$out" | cat -v >&2; echo "이 실행의 Job·파드가 남았다(위)" >&2; exit 1; fi
   # 다른 복원: 남은 restore-vk Job(다른 실행 것), valkey-data를 마운트하는 끝나지 않은 Job과 그 파드(1절 2단계와 같은 검사).
   # 파드는 job-name 라벨이 있는 것만 본다. 서버 파드도 valkey-data를 마운트한다.
   x=$(kubectl -n app-$APP get job restore-vk -o name --ignore-not-found)
   pods=$(kubectl -n app-$APP get pod -l job-name -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\t"}{.spec.volumes[*].persistentVolumeClaim.claimName}{"\n"}{end}')
   jobs=$(kubectl -n app-$APP get job -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.conditions[?(@.status=="True")].type}{"\t"}{.spec.template.spec.volumes[*].persistentVolumeClaim.claimName}{"\n"}{end}')
   bp=$(printf '%s\n' "$pods" | awk -F'\t' '$2 != "Succeeded" && $2 != "Failed" && (" " $3 " ") ~ / valkey-data / { print "pod/" $1 }')
   bj=$(printf '%s\n' "$jobs" | awk -F'\t' '(" " $2 " ") !~ / (Complete|Failed) / && (" " $3 " ") ~ / valkey-data / { print "job/" $1 }')
   if [ -n "$x$bp$bj" ]; then printf '%s\n' "$x" "$bp" "$bj" | cat -v >&2
     echo "다른 복원의 Job·파드가 있다(위). 그 실행이 끝났는지 보고 다시 한다" >&2; exit 1; fi
   # 지우기 직전에 다시 보고, 그때 본 그 객체(uid)만 지운다(CLI restoreRecordDelete와 같다). 이름으로 지우면 이 확인과
   # 삭제 사이에 다른 셸이 기록을 지우고 새 실행이 같은 이름으로 만든 잠금을 지운다(#914 2라운드). run과 uid는 한 번에 읽는다.
   cur=$(kubectl -n app-$APP get configmap restore-vk -o jsonpath='{.data.run} {.metadata.uid}')
   read -r r uid <<<"$cur"
   [ "$r" = "$RUN" ] || { echo "기록의 run이 $(printf '%s' "$r" | cat -v)다(2에서 본 것과 다르다)" >&2; exit 1; }
   case $uid in ''|*[!0-9a-f-]*) echo "기록의 uid를 읽지 못했다" >&2; exit 1 ;; esac
   # uid가 바뀌었으면 API가 409(Precondition failed)로 거부한다. 그때는 새 실행의 기록이라 건드리지 않고 멈춘다.
   # 404는 이 기록이 이미 지워진 것이라 통과한다. 응답 본문(기록 내용)은 출력하지 않는다.
   if ! err=$(printf '{"kind":"DeleteOptions","apiVersion":"v1","preconditions":{"uid":"%s"}}' "$uid" \
       | kubectl delete --raw "/api/v1/namespaces/app-$APP/configmaps/restore-vk" -f - 2>&1 >/dev/null); then
     case $err in
       *"Precondition failed"*|*"(Conflict)"*) echo "기록이 확인 뒤 다른 실행의 것으로 바뀌었다(409). 지우지 않았다" >&2; exit 1 ;;
       *"(NotFound)"*) ;;
       *) printf '%s\n' "$err" | cat -v >&2; exit 1 ;;
     esac
   fi
   # 같은 이름의 새 기록(다른 실행)이 생겼어도 이 실행의 기록(uid)이 없어졌으면 끝이다.
   now=$(kubectl -n app-$APP get configmap restore-vk -o jsonpath='{.metadata.uid}' --ignore-not-found)
   [ "$now" != "$uid" ] )
   [ $? -eq 0 ] && echo "기록 지움" || echo "멈춤: 위 이유를 본다. 기록은 그대로다"
   ```

   맞았으면 여기서 끝이다. 맞지 않았으면 3의 "맞지 않으면"대로 1절을 처음부터 한다.

## 2. 공유 PostgreSQL에서 한 앱의 DB만 복원 (설계 C.5.7, 시나리오 10)

CNPG 복원은 제자리가 아니라 항상 새 클러스터다. 그래서 임시 클러스터를 시각 T1로 PITR하고, 그 DB 하나만 덤프해 공유 Cluster `pg`에 다시 넣는다.

**삭제 원장이 있는 앱(`homelab-bot`, T20)은 2.1을 함께 따른다.** DB만 T1로 되돌리고 SSD의 삭제 원장은 되감지 않는다. 재개의 끝은 Deployment Ready가 아니라 2.1의 원장 확인이다.

**T1 뒤에 끝난 completed base backup이 있어야 한다.** 그 백업이 WAL이 T1까지 R2에 있다는 근거다(`pg_backup_stop`은 끝 WAL이 아카이브될 때까지 기다린다). CNPG Cluster status(1.30.1·1.31.0)에는 마지막 아카이브 시각이 없어 다른 근거가 없고, 그래서 `homelab db restore`는 이 백업이 없으면 멈춘다(T13 시나리오 10). T1 뒤 정기 백업(매일 03:00 KST)이 아직 없으면 온디맨드 Backup CR을 하나 만들고 completed를 기다린 뒤 시작한다.

```bash
B=ondemand-$(date -u +%Y%m%d%H%M%S)   # 이름이 겹치지 않게 시각을 붙인다
kubectl -n database create -f - <<EOF
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata: { name: $B, namespace: database }
spec: { cluster: { name: pg }, method: plugin, pluginConfiguration: { name: barman-cloud.cloudnative-pg.io } }
EOF
# completed가 될 때까지 다시 본다. STOPPED는 UTC라 T1(+09)과 견줄 때 9시간을 뺀다
kubectl -n database get backups -o custom-columns=NAME:.metadata.name,PHASE:.status.phase,STOPPED:.status.stoppedAt
```

복원 객체 이름에는 앱 이름을 넣지 않는다(`pg-restore-<실행 id>`, `restore-<실행 id>-r2`·`-db`, `backup-<실행 id>-<시도 id>`, 1절의 `restore-vk`, 잠금 ConfigMap `restore-pg`, 모두 35자 이하). CNPG는 인스턴스 이름 `<클러스터>-1`을 파드 hostname으로 쓰는데, 앱 이름(최대 53자)을 넣으면 63자를 넘어 임시 클러스터가 뜨지 않는다.

**한 앱 DB에는 복원 하나만.** 두 실행이 같은 앱을 복원하면 임시 Cluster·Job 이름과 `$W`가 달라 둘 다 자기 확인을 통과하고, 한쪽의 `DROP DATABASE ... WITH (FORCE)`가 다른 쪽의 복원 연결을 끊거나 막 복원한 DB를 지운다. 그래서 준비 블록 바로 뒤에 그 앱 ns에 고정 이름 ConfigMap `restore-pg`(값 `run=<실행 id>`)를 잠금으로 만든다. 1절 `restore-vk`처럼 같은 이름은 하나만 만들어져, 동시에 시작해도 한 실행만 잡는다. 그 뒤의 모든 블록(`step`)과 재개 블록이 잠금이 지금 이 실행의 것인지 클러스터에서 다시 본다(`mine`). 잠금은 재개(5단계)까지 쥐고 6단계에서 라벨로 지운다. 다른 실행의 잠금이 남아 있으면 멈춘다. 그 실행이 끝났는지(또는 버렸는지) 사람이 보고, 그 실행의 6단계로 지운 뒤 다시 한다. 잠금이 없던 문서로 시작한 실행은 앱 ns의 끝나지 않은 `restore-<실행 id>-db` Job으로 보고 멈춘다.

**복원은 앱 역할로 한다.** 덤프는 앱이 만든 객체다. 앱 owner 자격이 털린 뒤라면 함수·CHECK 제약 같은 객체에 코드를 심어 둘 수 있고, 슈퍼유저(`postgres`)로 `pg_restore`하면 그 코드가 슈퍼유저 문맥에서 돌아 앱 역할을 승격하고 다른 앱 DB에 닿는다(2a의 로컬 시험에서 재현). 그래서 덤프는 앱 ns의 Job이 앱 연결 Secret(`<앱>-db`)으로 접속해 `--no-owner --no-privileges`로 넣고, 권한(ACL)만 같은 앱 역할로 따로 넣은 뒤 원본과 대조한다(4단계). 앱을 멈추는 것만으로는 저장된 코드를 막지 못한다.

Secret·ObjectStore 이름은 `platform/cnpg/cluster`를 따른다(R2 자격 Secret `r2-backup`, 키 `ACCESS_KEY_ID`·`SECRET_ACCESS_KEY`·`ENDPOINT_URL`, ObjectStore `r2`). 바뀌면 이 절을 함께 고친다.

`database` ns는 PSA restricted다. 아래 도우미 Job처럼 `runAsNonRoot`, `seccompProfile: RuntimeDefault`, `capabilities.drop: [ALL]`, `allowPrivilegeEscalation: false`가 없으면 파드가 거부된다. region은 rclone이 자기 설정(`RCLONE_CONFIG_R2_REGION`)으로 읽는다. CNPG plugin(boto3)이 `AWS_DEFAULT_REGION`만 읽는 것과 다르다.

```bash
T1='2026-11-02 10:00:00+09'   # 되돌릴 시각. 마지막 base backup과 WAL 아카이브 범위 안이어야 한다
# 클러스터에서 읽는 값(SRV·IMG·SIZE·BUCKET·PRIMARY)과 임시 클러스터 주 파드(TMP)는 확인 블록 안에서 조회·검증하고
# $W/vars.env·$W/tmp.env로 넘긴다(블록 밖에서 받으면 조회가 값을 낸 뒤 실패해도 막지 못한다). 값을 쓰는 블록은 use로 읽는다.
# 두 파일의 값은 fit(한 줄이고 값 전체가 따옴표 없는 정규식에 맞음)을 통과한 것만 들어가 읽어도 안전하다.
use() { . "$W/vars.env"; if [ -f "$W/tmp.env" ]; then . "$W/tmp.env"; fi; }
# 값 전체가 한 줄이고 정규식에 맞는지. grep은 줄마다 보므로 줄바꿈이 든 값은 한 줄만 맞아도 통과한다. 그러면
# 다음 줄이 vars.env에 따옴표 밖으로 들어가 use가 source할 때 셸 명령으로 돈다. 그래서 제어문자(CR·LF·NUL 등)를
# 먼저 거부한다. NUL: bash는 명령 치환에서 지우지만 zsh는 남기고, GNU grep은 NUL이 든 입력을 바이너리로 보고
# NUL을 줄 경계처럼 다룰 수 있다. 그래서 grep은 -a(늘 텍스트), LC_ALL=C(바이트 그대로)로 부른다.
fit() { case $1 in *[[:cntrl:]]*) echo "제어문자가 든 값이다" >&2; return 1 ;; esac
  printf '%s\n' "$1" | LC_ALL=C grep -aqE "$2"; }
dump() { kubectl -n database exec "$TMP" -c postgres -- pg_dump -U postgres -Fc -d "$APP"; }   # 임시 클러스터의 그 DB
J() { kubectl -n app-$APP exec -i job/restore-$RUN-db -- "$@"; }                                 # 4-1의 앱 역할 복원 Job
# 덤프를 읽는 pg_restore는 소진 셸(PGR)로 감싼다. 함정: --list와 ACL만 고른 -L은 덤프를 끝까지 읽지 않고 끝나, 큰 덤프면
# 쓰던 쪽(pg_dump·rclone cat의 kubectl exec)이 SIGPIPE(141)로 죽어 pipefail이 정상 덤프를 실패로 본다(로컬 실측, 작은 덤프는
# 파이프 버퍼에 다 들어가 통과해 크기·타이밍에 따라 갈린다). 셸이 pg_restore 뒤 남은 입력을 읽어 버리고 pg_restore의 종료 코드를
# 그대로 낸다. 생산자의 141을 성공으로 바꾸지 않는다(진짜 덤프 실패를 숨긴다). CLI의 PG_RESTORE_DRAINED와 같은 꼴이다.
PGR='pg_restore "$@"; rc=$?; cat >/dev/null; exit $rc'
JR() { J sh -c "$PGR" sh "$@"; }                                                                 # 파일·목록으로
JRD() { J sh -c 'pg_restore -d "$PGDATABASE" "$@"; rc=$?; cat >/dev/null; exit $rc' sh "$@"; }   # 그 DB에 넣기(앱 역할)
# 복원 Job이 지금 살아 있는지(jobready), 앱 역할로 그 DB에 접속되는지(jobauth <DB>). 표식(ok-auth)보다
# Job 수명(약 2시간)이 짧을 수 있어 DB를 지우거나 쓰는 블록(4-3·4-4·4-5) 안에서 매번 다시 본다.
jobready() { kubectl -n app-$APP wait --for=condition=ready pod -l job-name=restore-$RUN-db --timeout=60s >/dev/null; }
# 명령 치환은 독립 할당으로 받아 실패면 멈춘 뒤 비교한다. '[ "$(명령)" = 값 ]'은 명령이 값을 낸 뒤 실패해도 비교만 본다.
jobauth() { local u; u=$(J psql -d "$1" -v ON_ERROR_STOP=1 -tAc 'select current_user') || return 1; [ "$u" = "$APP" ]; }
# 그 DB가 지금 있는지(관리자 조회). 0 또는 1만 낸다. 앱 역할 접속은 DB가 없으면 실패하므로 이것으로 길을 나눈다.
dbn() { printf '%s\n' "select count(*) from pg_database where datname = :'app'" \
  | kubectl -n database exec -i "$PRIMARY" -c postgres -- psql -U postgres -v ON_ERROR_STOP=1 -tA -v app="$APP"; }
# postgres로 넣을 ACL SQL(4-2에서 만들고 4-5에서 넣는다)의 문장 종류를 줄마다 본다. 허용: GRANT·REVOKE,
# postgres의 기본 권한(ALTER DEFAULT PRIVILEGES FOR ROLE postgres), 앱 역할이 받은 위임 권한을 다시 줄 때 pg_restore가
# 붙이는 SET/RESET SESSION AUTHORIZATION(대상은 앱 역할만), pg_restore의 고정 머리(정해진 설정 이름만. role·
# session_authorization 같은 설정은 받지 않는다). 그 밖의 줄이 있으면 실패한다.
sqlok() { awk -v app="$APP" '
  /^(GRANT|REVOKE) .*;$/ { next }
  /^ALTER DEFAULT PRIVILEGES FOR ROLE postgres (IN SCHEMA [^ ]+ )?(GRANT|REVOKE) .*;$/ { next }
  $0 == "SET SESSION AUTHORIZATION " app ";" || $0 == "SET SESSION AUTHORIZATION \"" app "\";" { next }
  $0 == "RESET SESSION AUTHORIZATION;" { next }
  /^SET (statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|client_min_messages|row_security|default_tablespace|default_table_access_method) = [^;]*;$/ { next }
  $0 == "SELECT pg_catalog.set_config(\047search_path\047, \047\047, false);" { next }
  /^\\(un)?restrict [A-Za-z0-9]+$/ || /^--/ || /^$/ { next }
  { print; bad = 1 } END { exit bad }' "$1"; }
# 확장 목록 파일($W/ext, 4-2)의 행을 "이름 스키마 버전 소유자" 공백 구분 줄로 꺼낸다. 파일은 행마다 네 칸 JSON 배열 한 줄이다.
# 스키마 이름은 앱이 만든 값이라 줄바꿈·공백이 들 수 있어, 공백·줄로 받으면 한 행이 소유자가 postgres인 여러 줄로 읽힌다.
# 그래서 칸마다 공백·제어 문자 없이 [A-Za-z0-9._-]만인지 jq가 먼저 보고, 아니면(JSON 아님, 공백 구분 옛 파일 포함) 실패한다.
# 이 검사를 지난 줄만 아래 extok가 칸 모양을 본다.
extrows() { LC_ALL=C jq -r 'if type == "array" and length == 4 and all(.[]; type == "string" and length > 0 and (test("[^A-Za-z0-9._-]") | not))
    then join(" ") else error("네 칸 JSON 배열이 아니거나 칸에 허용 밖 글자가 있는 확장 행이다: \(tojson)") end' "$1"; }
# extrows가 꺼낸 확장 줄이 모두 네 칸 모양인지: 이름(소문자로 시작, 소문자·숫자·_·-), 스키마(소문자·
# 숫자·_), 버전, 소유자. grep -v의 종료 코드를 나눈다: 0은 맞지 않는 줄이 있음, 1은 없음, 2 이상은 검사 실패.
# "if grep"으로 쓰면 2(읽기 오류)도 "없음"처럼 지나간다. 빈 값(확장 없음)은 통과. -a·LC_ALL=C는 fit과 같은 이유.
extok() { local rc=0 re="^[a-z][a-z0-9_-]{0,62} [a-z_][a-z0-9_]{0,62} [A-Za-z0-9._-]{1,32} (postgres|$APP)\$"
  [ -n "$1" ] || return 0
  printf '%s\n' "$1" | LC_ALL=C grep -aqvE "$re" || rc=$?
  if [ "$rc" -eq 0 ]; then printf '%s\n' "$1" | LC_ALL=C grep -anvE "$re" | cat -v >&2
    echo "이름·버전·소유자 모양이 이상한 확장 줄이 있다(위)" >&2; return 1; fi
  [ "$rc" -eq 1 ] || { echo "확장 목록을 검사하지 못했다(grep 종료 코드 $rc)" >&2; return 1; }; }
# 이 실행이 이 앱 DB의 복원 잠금(app-<앱>의 ConfigMap restore-pg)을 쥐고 있는지. step이 lock 뒤 단계마다 부른다.
# 함수는 set -e에 기대지 않고 실패를 직접 돌려준다(||·if 안에서 불려도 같게).
mine() { local h; h=$(kubectl -n app-$APP get configmap restore-pg -o jsonpath='{.data.run}') || return 1
  [ "$h" = "$RUN" ] || { echo "멈춤: 복원 잠금이 이 실행(${RUN})의 것이 아니다" >&2; return 1; }; }
# 앱이 멈춰 있는지(3단계). 표식(ok-suspended)은 남아도 그 뒤 다른 PR로 앱이 다시 뜰 수 있어, DB를 지우거나 쓰는
# 블록(4-3·4-4·4-5)이 매번 다시 본다. Deployment가 0으로 줄었고 실제로 0개, 끝나지 않은 앱 파드(마이그레이션 포함)가 없다.
# 완료된 <앱>-migrate 파드는 남아도 된다(hook 삭제 정책이 BeforeHookCreation뿐이고 suspended면 새 hook이 없다).
stopped() { local r sr out
  r=$(kubectl -n app-$APP get deploy $APP -o jsonpath='{.spec.replicas}') || return 1
  sr=$(kubectl -n app-$APP get deploy $APP -o jsonpath='{.status.replicas}') || return 1
  out=$(kubectl -n app-$APP get pods -l homelab.ukyi.app/app=$APP --field-selector=status.phase!=Succeeded,status.phase!=Failed -o name) || return 1
  if [ "$r" = 0 ] && { [ "$sr" = "" ] || [ "$sr" = 0 ]; } && [ -z "$out" ]; then return 0; fi
  echo "멈춤: 앱이 멈춰 있지 않다(아래: spec.replicas, status.replicas, 끝나지 않은 앱 파드)" >&2
  printf '%s\n' "$r" "$sr" "$out" | cat -v >&2; return 1; }
# 4-3·4-4·4-5가 쓰는 입력(4-2가 만든 확장 목록, 목록, SQL)이 4-2가 검증을 끝낸 때와 같은지. 없어지거나 바뀌었으면 실패한다.
# 기준(inputs.sha)은 4-2만 만든다. 뒤 단계가 다시 만들면 그 사이 바뀐 내용(예: 주석 한 줄로 잘린 목록)을 새 기준으로 받는다.
same() { ( cd "$W" && sha256sum -c inputs.sha ); }
# 임시 클러스터가 지금도 이 실행의 복원 원본인지(4-3이 DROP 직전에 본다). 표식(ok-tmp)은 남아도 그 뒤 클러스터가
# 죽거나 spec이 바뀔 수 있다(예: U26 patch는 bootstrap.recovery를 지운다). Ready, 주 파드가 TMP, 복구 원본·지점이 2단계와 같다.
srcok() { local c="cluster/pg-restore-$RUN" v k want
  kubectl -n database wait --for=condition=Ready "$c" --timeout=60s >/dev/null || return 1
  for k in status.currentPrimary spec.bootstrap.recovery.source spec.bootstrap.recovery.recoveryTarget.targetTime \
    'spec.externalClusters[?(@.name=="origin")].plugin.name' \
    'spec.externalClusters[?(@.name=="origin")].plugin.parameters.barmanObjectName' \
    'spec.externalClusters[?(@.name=="origin")].plugin.parameters.serverName'; do
    case $k in status.*) want=$TMP ;; *.source) want=origin ;; *.targetTime) want=$T1 ;; *.plugin.name) want=barman-cloud.cloudnative-pg.io ;;
      *barmanObjectName*) want=r2 ;; *serverName*) want=$SRV ;; esac
    v=$(kubectl -n database get "$c" -o jsonpath="{.$k}") || return 1
    [ "$v" = "$want" ] || { echo "멈춤: 임시 클러스터의 ${k}가 2단계와 다르다" >&2; return 1; }
  done; }
( set -euo pipefail; step vars
  # 조회는 독립 할당으로(실패면 set -e가 멈춘다)
  SRV=$(kubectl -n database get cluster pg -o jsonpath='{.spec.plugins[?(@.name=="barman-cloud.cloudnative-pg.io")].parameters.serverName}')
  IMG=$(kubectl -n database get cluster pg -o jsonpath='{.spec.imageName}')
  SIZE=$(kubectl -n database get cluster pg -o jsonpath='{.spec.storage.size}')
  DEST=$(kubectl -n database get objectstore r2 -o jsonpath='{.spec.configuration.destinationPath}')
  BUCKET=$(printf '%s' "$DEST" | sed -E 's#^s3://([^/]+)/.*#\1#')
  PRIMARY=$(kubectl -n database get cluster pg -o jsonpath='{.status.currentPrimary}')
  # SQL·YAML·sed와 vars.env에 들어가는 값의 모양(fit). 검사는 한 줄에 하나("a && b"의 앞쪽 실패에는 set -e가 멈추지 않는다).
  # APP은 앱 차트와 같은 DNS 라벨이다.
  fit "$APP" '^[a-z0-9]([a-z0-9-]{0,51}[a-z0-9])?$'
  fit "$T1" '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}([+-][0-9]{2}(:?[0-9]{2})?)?$'
  fit "$SRV" '^[a-z0-9-]+$'
  fit "$IMG" '^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$'
  fit "$SIZE" '^[0-9]+(Mi|Gi|Ti)$'
  fit "$BUCKET" '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'
  fit "$PRIMARY" '^pg-[0-9]+$'
  kubectl -n database get backups      # T1 앞과 뒤(위 온디맨드)에 completed base backup이 있는지 눈으로 본다
  # 모든 확인이 끝난 뒤에만 파일을 바꾼다(실패하면 옛 값도 새 값도 남지 않게 먼저 지운다)
  rm -f "$W/vars.env"
  printf "T1='%s'\nSRV='%s'\nIMG='%s'\nSIZE='%s'\nBUCKET='%s'\nPRIMARY='%s'\n" "$T1" "$SRV" "$IMG" "$SIZE" "$BUCKET" "$PRIMARY" > "$W/vars.env.new"
  mv "$W/vars.env.new" "$W/vars.env"
  touch "$W/ok-vars" )
[ -f "$W/ok-vars" ] && echo "통과: vars" || echo "멈춤: 값이 비었거나 조회에 실패했다"
```

**잠금.** 위 "한 앱 DB에는 복원 하나만". 같은 RUN으로 다시 돌리면 이미 쥔 잠금을 그대로 쓴다.

```bash
( set -euo pipefail; step lock
  # 잠금이 없던 문서로 시작한 다른 실행: 앱 ns의 끝나지 않은(Complete·Failed 조건이 없는) restore-<실행 id>-db Job
  jobs=$(kubectl -n app-$APP get job -l homelab.ukyi.app/restore -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.labels.homelab\.ukyi\.app/restore}{"\t"}{.status.conditions[?(@.status=="True")].type}{"\n"}{end}')
  other=$(printf '%s\n' "$jobs" | awk -F'\t' -v run="$RUN" '$1 ~ /^restore-.*-db$/ && $2 != run && (" " $3 " ") !~ / (Complete|Failed) / { print "job/" $1 }')
  # Job을 지운 뒤에도 파드는 남아 돌 수 있다(background 삭제는 파드를 나중에 지운다). 끝나지 않은(지우는 중 포함) 파드도 본다.
  pods=$(kubectl -n app-$APP get pod -l homelab.ukyi.app/restore -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.labels.homelab\.ukyi\.app/restore}{"\t"}{.status.phase}{"\t"}{.metadata.labels.job-name}{"\n"}{end}')
  other="$other$(printf '%s\n' "$pods" | awk -F'\t' -v run="$RUN" '$4 ~ /^restore-.*-db$/ && $2 != run && $3 != "Succeeded" && $3 != "Failed" { print "pod/" $1 }')"
  if [ -n "$other" ]; then printf '%s\n' "$other" | cat -v >&2
    echo "다른 실행의 복원 Job·파드가 이 앱에 남아 있다(위)" >&2; exit 1; fi
  # 없으면 만든다. 동시에 만들면 하나만 성공하고 나머지는 AlreadyExists로 멈춘다. 이름 조회는 없음과 오류를 나눈다(--ignore-not-found).
  held=$(kubectl -n app-$APP get configmap restore-pg --ignore-not-found -o jsonpath='{.data.run}')
  if [ -z "$held" ]; then kubectl create -f - <<YAML
apiVersion: v1
kind: ConfigMap
metadata:
  name: restore-pg
  namespace: app-$APP
  labels: { homelab.ukyi.app/restore: "$RUN" }
data: { run: "$RUN" }
YAML
  elif [ "$held" != "$RUN" ]; then
    # 값만 cat -v로 거른다(문구까지 넣으면 한글이 M- 표기로 깨진다)
    echo "다른 실행이 이 앱의 복원 잠금을 쥐고 있다:" >&2; printf '%s\n' "$held" | cat -v >&2; exit 1; fi
  mine
  touch "$W/ok-lock" )
[ -f "$W/ok-lock" ] && echo "통과: lock" || echo "멈춤: 복원 잠금을 잡지 못했다. 'kubectl -n app-$APP get configmap,job -L homelab.ukyi.app/restore'로 다른 실행을 본다"
```

1. **되돌림용 덤프:** 지금 DB를 R2 `pgdump/<앱>/pre-restore-<실행 id>.dump`에 남긴다. 이 사본은 한 실행에 한 번만 만들고 덮어쓰지 않는다. 같은 RUN으로 다시 돌리면 이미 있는 사본을 검증만 하고, 4-3(DB 삭제)에 들어간 뒤에는 새로 만들지 않는다(그때의 DB는 비었거나 일부만 복원된 상태다). 덤프는 파드 안 `postgres` 로컬 접속으로 하고 도우미 Job(rclone)으로 바로 올린다. 사람 기기에 데이터가 남지 않고, `database` ns의 5432 기본 거부(앱 ns만 허용)도 건드리지 않는다. 올린 사본은 끝까지 읽어 본다. 목록(`--list`)만 보면 앞에 있는 목차만 읽어 잘린 사본도 통과한다. 이 prefix에는 lifecycle이 없어 복원을 확인한 뒤 손으로 지운다.

   ```bash
   ( set -euo pipefail; step predump
     use
     # 같은 RUN으로 다시 돌리면 이름이 겹친다. 파드까지 지운 뒤(foreground) 새로 만든다.
     kubectl -n database delete job restore-$RUN-r2 --ignore-not-found --cascade=foreground --wait=true --timeout=2m
     kubectl create -f - <<YAML
   apiVersion: batch/v1
   kind: Job
   metadata:
     name: restore-$RUN-r2
     namespace: database
     labels: { homelab.ukyi.app/restore: "$RUN" }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 7200
     template:
       metadata:
         labels: { homelab.ukyi.app/restore: "$RUN" }
       spec:
         restartPolicy: Never
         automountServiceAccountToken: false
         securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: RuntimeDefault } }
         containers:
           - name: rclone
             image: docker.io/rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134
             command: ["sleep", "7000"]
             env:
               - { name: HOME, value: /tmp }
               - { name: RCLONE_CONFIG_R2_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_R2_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_R2_REGION, value: auto }
               - { name: RCLONE_CONFIG_R2_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_R2_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: r2-backup, key: ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_R2_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: r2-backup, key: SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_R2_ENDPOINT, valueFrom: { secretKeyRef: { name: r2-backup, key: ENDPOINT_URL } } }
             resources: { requests: { cpu: 10m, memory: 64Mi }, limits: { memory: 128Mi } }
             securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
             volumeMounts: [{ name: tmp, mountPath: /tmp }]
         volumes: [{ name: tmp, emptyDir: { sizeLimit: 16Mi } }]
   YAML
     # --for=create가 먼저다. 없으면 Job 컨트롤러가 파드를 만들기 전에 "no matching resources found"로 --timeout과 무관하게 바로 끝난다
     kubectl -n database wait --for=create --for=condition=ready pod -l job-name=restore-$RUN-r2 --timeout=5m
     KEY="r2:$BUCKET/pgdump/$APP/pre-restore-$RUN.dump"
     # 되돌림 사본은 이 실행에서 처음 한 번만 만든다. 이미 있으면(같은 RUN 재시도) 덮어쓰지 않고 검증만 한다.
     # 4-3에 들어간 뒤($W/dropped, begin이 지우지 않는다)면 지금 DB는 원래 상태가 아니므로 어떤 경우에도 새로 만들지 않는다.
     # 버킷 뿌리에서 그 경로 하나만 거른다(없는 prefix를 나열하면 원격에 따라 오류가 나므로).
     have=$(kubectl -n database exec job/restore-$RUN-r2 -- rclone lsf -R --files-only "r2:$BUCKET" --include "/pgdump/$APP/pre-restore-$RUN.dump")
     if [ -n "$have" ]; then echo "되돌림 사본이 이미 있다: 새로 올리지 않고 검증만 한다"
     elif [ -f "$W/dropped" ]; then echo "4-3에 들어간 뒤라 되돌림 사본을 새로 만들지 않는다. 원래 사본을 찾는다" >&2; exit 1
     else
       kubectl -n database exec "$PRIMARY" -c postgres -- pg_dump -U postgres -Fc -d "$APP" \
         | kubectl -n database exec -i job/restore-$RUN-r2 -- rclone rcat "$KEY"
     fi
     kubectl -n database exec job/restore-$RUN-r2 -- rclone cat "$KEY" \
       | kubectl -n database exec -i "$PRIMARY" -c postgres -- sh -c "$PGR" sh -f /dev/null
     touch "$W/ok-predump" )
   [ -f "$W/ok-predump" ] && echo "되돌림 사본 확인" || echo "멈춤: 되돌림 사본을 확인하지 못했다"
   ```

2. **임시 클러스터:** `bootstrap.recovery`로 T1까지 되감는다. 만들기·기다리기·확인이 한 블록이다. 같은 RUN의 임시 클러스터가 이미 있으면(앞 시도가 만든 것) 재사용하지 않고 멈춘다. 그때는 6단계로 그 RUN의 객체를 지우고 새 RUN으로 0.1부터 다시 시작한다(복구가 30분 안에 Ready가 되지 않은 경우도 같다). WAL 아카이버 plugin을 붙이지 않는다(운영 prefix에 쓰지 않게, 설계 B.8 E6). PVC는 `local-path`(Delete)라 PVC를 지우면 노드의 폴더도 지워진다. `inheritedMetadata`가 실행 id 라벨을 PVC·파드에 물려준다.

   ```bash
   ( set -euo pipefail; step tmp
     use
     rm -f "$W/tmp.env"
     # 같은 RUN의 임시 클러스터가 이미 있으면 재사용하지 않는다. 그 사이 T1·SRV·IMG·SIZE가 바뀌었을 수 있고,
     # 이미 떠 있는 클러스터의 복구 지점은 바꿀 수 없다. 6단계로 지우고 새 RUN으로 0.1부터 다시 시작한다.
     if kubectl -n database get cluster pg-restore-$RUN >/dev/null 2>&1; then
       echo "임시 클러스터 pg-restore-${RUN}이 이미 있다. 재사용하지 않는다: 6단계로 지우고 새 RUN으로 다시 시작한다" >&2; exit 1; fi
     kubectl create -f - <<YAML
   apiVersion: postgresql.cnpg.io/v1
   kind: Cluster
   metadata:
     name: pg-restore-$RUN
     namespace: database
     labels: { homelab.ukyi.app/restore: "$RUN" }
   spec:
     instances: 1
     imageName: $IMG
     inheritedMetadata:
       labels: { homelab.ukyi.app/restore: "$RUN" }
     storage: { storageClass: local-path, size: $SIZE }
     bootstrap:
       recovery:
         source: origin
         recoveryTarget:
           targetTime: "$T1"
     externalClusters:
       - name: origin
         plugin:
           name: barman-cloud.cloudnative-pg.io
           parameters:
             barmanObjectName: r2
             serverName: $SRV
   YAML
     kubectl -n database wait --for=condition=Ready cluster/pg-restore-$RUN --timeout=30m
     TMP=$(kubectl -n database get cluster pg-restore-$RUN -o jsonpath='{.status.currentPrimary}')
     fit "$TMP" "^pg-restore-$RUN-[0-9]+\$"
     kubectl -n database exec "$TMP" -c postgres -- psql -U postgres -d "$APP" -v ON_ERROR_STOP=1 -tAc 'select count(*) from <표식 테이블>'
     printf "TMP='%s'\n" "$TMP" > "$W/tmp.env.new"
     mv "$W/tmp.env.new" "$W/tmp.env"
     touch "$W/ok-tmp" )
   [ -f "$W/ok-tmp" ] && echo "통과: tmp" || echo "멈춤: 임시 클러스터가 준비되지 않았다"
   ```

   U26 확인(복원 시험의 임시 Cluster에서): 이 클러스터의 `spec.bootstrap`을 `initdb`로 바꾸는 patch가 webhook에 거부되지 않는지, 떠 있는 클러스터에 영향이 없는지 본다. 결과는 설계 부록 1 U26에 적는다. 4-6이 끝난 뒤에 한다. 그 전에 하면 4-3의 원본 확인(`srcok`, 복구 원본·지점)이 멈춘다.

   ```bash
   kubectl -n database patch cluster pg-restore-$RUN --type=merge \
     -p '{"spec":{"bootstrap":{"recovery":null,"initdb":{"database":"app","owner":"app"}}}}'
   kubectl -n database get cluster pg-restore-$RUN     # 계속 healthy, 파드 재시작 없음
   ```

3. **앱 멈춤(PR):** `apps/<앱>/values.yaml`에 `suspended: true`(앱 차트 1.1.0부터. replicas 0, 마이그레이션 Job 없음). 병합 뒤 파드가 없는지 본다.

   ```bash
   ( set -euo pipefail; step suspended
     # 확인 내용은 stopped(2절 머리). 4-3·4-4·4-5가 같은 함수로 다시 본다. Valkey 캐시 파드는 앱 라벨이 없다.
     stopped
     touch "$W/ok-suspended" )
   [ -f "$W/ok-suspended" ] && echo "통과: suspended" || echo "멈춤: 앱 파드가 남아 있거나 조회에 실패했다"
   ```

4. **덤프·복원:** 빈 DB에 넣는다. `--clean`만 쓰면 덤프에 있는 객체만 지워 T1 뒤에 만든 스키마·테이블이 남는다. 그래서 DB를 지우고 다시 만든다. DB DROP·CREATE와 확장 만들기만 `postgres`가 하고(덤프 내용을 실행하지 않는다), 덤프를 넣는 것은 앱 역할이 두 번에 나눠 한다: 본 복원(`--no-privileges`)과 ACL 복원. 4-3(DB 삭제) 앞의 확인 표식이 모두 있어야 4-3이 시작한다. 아래 절차는 2a의 로컬 시험으로 그대로 돌려 봤다.

   **4-1. 앱 ns 복원 Job과 접속 확인.** 이미지는 클러스터와 같은 PostgreSQL 이미지다(`pg_restore` major = 서버 major, uid 26). 앱 차트의 NetworkPolicy가 이 ns에서 `pg` 5432를 열어 둔다(`uses.postgres`). 시작 스크립트가 `DATABASE_URL`에서 비밀번호를 꺼내 메모리 emptyDir의 pgpass로 두고, 이후 `pg_restore`·`psql`은 libpq 환경변수(`PGHOST`·`PGUSER`·`PGDATABASE`·`PGPASSFILE`)로 접속한다. 비밀번호가 명령행 인자(`-d <URL>`)에 들어가지 않는다. 셸 내장만 써서 꺼내 파생 프로세스의 argv에도 없다(로컬 실측 0건). pgpass는 행 단위라 줄바꿈(CR·LF)이 든 비밀번호는 담을 수 없다. 그런 값이면 시작 스크립트가 실패해 Job이 Ready가 되지 않는다(비밀번호는 영숫자로 만든다, `rotate.md` 3c). 마지막으로 지금 DB에 앱 역할로 실제 접속해 본다. `--list`는 접속하지 않으므로, 이 확인이 없으면 비밀번호 문제가 DB를 지운 뒤에야 드러난다. 4-1·4-2는 앱 멈춤(3단계)과 무관해 먼저 돌려도 된다.

   ```bash
   ( set -euo pipefail; step auth
     use
     # 같은 RUN으로 다시 돌리면 Job 이름이 겹친다(시나리오 10 실측). 파드까지 지운 뒤 새로 만든다.
     kubectl -n app-$APP delete job restore-$RUN-db --ignore-not-found --cascade=foreground --wait=true --timeout=2m
     cat <<'YAML' | sed "s/__APP__/$APP/g; s/__RUN__/$RUN/g; s#__IMG__#$IMG#g" | kubectl create -f -
   apiVersion: batch/v1
   kind: Job
   metadata:
     name: restore-__RUN__-db
     namespace: app-__APP__
     labels: { homelab.ukyi.app/restore: "__RUN__" }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 7200
     template:
       metadata:
         labels: { homelab.ukyi.app/restore: "__RUN__" }
       spec:
         restartPolicy: Never
         automountServiceAccountToken: false
         enableServiceLinks: false
         securityContext: { runAsNonRoot: true, runAsUser: 26, runAsGroup: 26, seccompProfile: { type: RuntimeDefault } }
         containers:
           - name: restore
             image: __IMG__
             command: ["bash", "-c"]
             args:
               - |
                 set -euo pipefail
                 umask 077
                 # postgresql://<앱>:<urlquery 비밀번호>@...에서 비밀번호만. pgpass는 : 와 \ 를 이스케이프한다.
                 enc=${DATABASE_URL#*://*:}; enc=${enc%%@*}
                 # pgpass는 행 단위다. 줄바꿈이 든 비밀번호는 담을 수 없어 시작하지 않는다(DB를 지우기 전에 드러나게).
                 case $enc in *%0[AaDd]*) echo "비밀번호에 줄바꿈이 있다. 영숫자로 다시 만든다" >&2; exit 1;; esac
                 pw=$(printf '%b' "${enc//%/\\x}")
                 pw=${pw//\\/\\\\}; pw=${pw//:/\\:}
                 # DB 칸은 *: 지금 DB가 지워진 재시도에서도 postgres DB로 접속을 확인할 수 있게(이 역할의 이 비밀번호뿐이다)
                 printf '%s:%s:*:%s:%s\n' "$PGHOST" "$PGPORT" "$PGUSER" "$pw" > "$PGPASSFILE"
                 unset enc pw
                 exec sleep 7000
             env:
               - { name: HOME, value: /tmp }
               - { name: PGHOST, value: pg-rw.database.svc }
               - { name: PGPORT, value: "5432" }
               - { name: PGUSER, value: __APP__ }
               - { name: PGDATABASE, value: __APP__ }
               - { name: PGSSLMODE, value: require }
               - { name: PGPASSFILE, value: /tmp/pgpass }
               - { name: DATABASE_URL, valueFrom: { secretKeyRef: { name: __APP__-db, key: DATABASE_URL } } }
             resources: { requests: { cpu: 50m, memory: 128Mi }, limits: { memory: 256Mi } }
             securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
             volumeMounts: [{ name: tmp, mountPath: /tmp }]
         volumes: [{ name: tmp, emptyDir: { medium: Memory, sizeLimit: 16Mi } }]
   YAML
     # --for=create가 먼저다. 없으면 Job 컨트롤러가 파드를 만들기 전에 "no matching resources found"로 --timeout과 무관하게 바로 끝난다
     kubectl -n app-$APP wait --for=create --for=condition=ready pod -l job-name=restore-$RUN-db --timeout=5m
     # 지금 DB가 있으면 그 DB로, 이미 지워졌으면(4-3 뒤 같은 RUN 재시도) postgres DB로 접속해 본다
     n=$(dbn)
     [ "$n" = 0 ] || [ "$n" = 1 ]
     if [ "$n" = 1 ]; then jobauth "$APP"; else jobauth postgres; fi
     touch "$W/ok-auth" )
   [ -f "$W/ok-auth" ] && echo "통과: auth" || echo "멈춤: 복원 Job이 앱 역할로 접속하지 못했다"
   ```

   **4-2. 목록과 확장.** 목록을 못 만들거나(임시 클러스터 접근·덤프 실패) 확장 조회가 실패하면 표식이 생기지 않는다. "확장 없음"은 조회가 성공하고 결과가 비었을 때만이다. 확장은 원본의 스키마·버전·소유자를 그대로 쓴다. 이름만으로 만들면 PostgreSQL이 기본 스키마와 control 파일의 기본 버전을 고르고, 만든 역할이 소유자가 된다. 덤프의 `EXTENSION` 항목은 4-4에서 빼므로 그 차이가 교정되지 않는다. 소유자가 다르면 뒤의 앱 마이그레이션이 `ALTER EXTENSION`(소유자만 가능)에서 실패한다. 소유자는 `postgres`와 앱 역할만 받는다. 앱 역할 소유는 trusted 확장일 때만 생길 수 있다(확장 소유자는 만든 역할이고 바꿀 수 없다). 확장 이름에는 `uuid-ossp`처럼 `-`가 들어간다.

   ACL 항목은 객체 소유자(목록 줄 끝 칸)로 나눈다. 앱 역할과 `pg_database_owner`(PostgreSQL 15부터 `public` 스키마의 소유자, DB owner인 앱 역할이 그 구성원) 소유는 4-5에서 앱 역할이 넣는다. `postgres` 소유(확장에 딸린 객체. trusted 확장도 객체는 슈퍼유저 소유다)는 앱 역할이 바꿀 수 없어 4-5에서 따로 넣는다. 다른 소유자는 이 절차가 다루지 않아 멈춘다.

   ```bash
   ( set -euo pipefail; step list
     use
     rm -f "$W/inputs.sha"      # 이 블록이 끝까지 성공할 때만 기준이 다시 생긴다
     dump | JR --list > "$W/list"
     [ -s "$W/list" ]
     kubectl -n database exec "$TMP" -c postgres -- psql -U postgres -d "$APP" -v ON_ERROR_STOP=1 -tA -c \
       "select json_build_array(e.extname, n.nspname, e.extversion, pg_get_userbyid(e.extowner))::text from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname <> 'plpgsql' order by e.oid" > "$W/ext"
     # 앱이 만든 값이다. 행·칸 경계(extrows)와 네 칸 모양(extok)을 거른다. 읽기는 독립 할당으로(실패면 set -e가 멈춘다).
     ext=$(extrows "$W/ext")
     extok "$ext"
     # 대상 이미지가 실제로 설치할 수 있는 이름·버전 조합만 받는다. 앱 역할 소유는 trusted일 때만.
     while read -r e sch v own; do
       [ -n "$e" ] || continue
       [ -n "$e" ] || continue
       tr=$(printf '%s\n' "select trusted from pg_available_extension_versions where name = :'e' and version = :'v'" \
         | kubectl -n database exec -i "$PRIMARY" -c postgres -- psql -U postgres -v ON_ERROR_STOP=1 -tA -v e="$e" -v v="$v")
       if [ "$tr" != t ] && [ "$tr" != f ]; then echo "대상 이미지에 없는 확장·버전이다" >&2; exit 1; fi
       if [ "$own" = "$APP" ] && [ "$tr" != t ]; then echo "앱 역할 소유인데 trusted가 아닌 확장이다" >&2; exit 1; fi
     done <<< "$ext"
     # 4-4 목록: 미리 만들 확장(EXTENSION, COMMENT - EXTENSION)과 그 확장이 사는 public이 아닌 스키마(SCHEMA)를 주석(;)으로 뺀다.
     # TOC 줄: "<id>; <cat> <oid> EXTENSION - <이름>", "... COMMENT - EXTENSION <이름>"(-가 든 이름은 "uuid-ossp"처럼 따옴표), "... SCHEMA - <이름> <소유자>"
     # 첫 입력은 extrows가 꺼낸 줄이다($W/ext는 JSON이라 칸을 나눌 수 없다). 확장이 없으면 빈 줄 하나라 NF로 거른다.
     awk 'FILENAME == ARGV[1] { if (NF) { ext[$1] = 1; ext["\"" $1 "\""] = 1; if ($2 != "public") sch[$2] = 1 }; next }
          ($4 == "EXTENSION" && $5 == "-" && ($6 in ext)) ||
          ($4 == "COMMENT" && $6 == "EXTENSION" && ($7 in ext)) ||
          ($4 == "SCHEMA" && $5 == "-" && ($6 in sch)) { print ";" $0; next }
          { print }' <(printf '%s\n' "$ext") "$W/list" > "$W/main.list"
     [ -s "$W/main.list" ]
     # ACL 항목을 객체 소유자(줄 끝 칸)로 나눈다
     grep -E '^[0-9]+; [0-9]+ [0-9]+ (ACL|DEFAULT ACL) ' "$W/list" > "$W/acl-all.list" || [ $? -eq 1 ]
     awk -v app="$APP" '$NF == app || $NF == "pg_database_owner"' "$W/acl-all.list" > "$W/acl.list"
     awk '$NF == "postgres"' "$W/acl-all.list" > "$W/acl-su.list"
     # 독립 할당으로 받는다. "if awk ... | grep ."는 awk의 읽기 오류도 "없음"처럼 지나간다.
     odd=$(awk -v app="$APP" '$NF != app && $NF != "pg_database_owner" && $NF != "postgres"' "$W/acl-all.list")
     if [ -n "$odd" ]; then printf '%s\n' "$odd" | cat -v
       echo "앱 역할·pg_database_owner·postgres 밖의 소유자가 있는 ACL 항목이 있다" >&2; exit 1; fi
     # 4-4·4-5가 쓸 SQL을 DB를 지우기 전에 만들어(실행하지 않는다) 본다. 지원하지 않는 모양이면 지금 멈춘다.
     # 본 복원 목록이 덤프와 맞는지
     J sh -c 'cat > /tmp/main.list' < "$W/main.list"
     dump | JR -L /tmp/main.list -f /dev/null
     # 앱 역할 ACL: 앱 역할로 실행한다. 다른 역할이 준 위임 권한이면 pg_restore가 SET SESSION AUTHORIZATION을 붙이는데
     # 앱 역할은 그것을 못 한다. 이 절차가 다루지 않는 모양이라 멈춘다.
     : > "$W/acl.sql"
     if [ -s "$W/acl.list" ]; then
       J sh -c 'cat > /tmp/acl.list' < "$W/acl.list"
       dump | JR -L /tmp/acl.list -f - > "$W/acl.sql"
     fi
     # grep 종료 코드를 나눈다(0 있음, 1 없음, 2 이상 읽기 오류). "if grep"이면 읽기 오류도 "없음"이 된다.
     rc=0; LC_ALL=C grep -aq 'SESSION AUTHORIZATION' "$W/acl.sql" || rc=$?
     if [ "$rc" -eq 0 ]; then LC_ALL=C grep -an 'SESSION AUTHORIZATION' "$W/acl.sql" | cat -v
       echo "앱 역할 ACL에 다른 역할로 바꿔 주는 문장이 있다(앱 역할로는 못 넣는다)" >&2; exit 1; fi
     [ "$rc" -eq 1 ]
     # postgres 소유 ACL: 4-5는 여기서 만들고 검증한 이 파일만 넣는다.
     : > "$W/acl-su.sql"
     if [ -s "$W/acl-su.list" ]; then
       J sh -c 'cat > /tmp/acl-su.list' < "$W/acl-su.list"
       dump | JR -L /tmp/acl-su.list -f - > "$W/acl-su.sql"
     fi
     sqlok "$W/acl-su.sql" | cat -v || { echo "postgres로 넣을 ACL에 허용하지 않는 문장이 있다(위 줄)" >&2; exit 1; }
     # 검증이 모두 끝난 이 내용을 기준으로 고정한다(same). 뒤 단계는 비교만 한다.
     ( cd "$W" && sha256sum ext main.list acl.list acl-su.sql ) > "$W/inputs.sha.new"
     mv "$W/inputs.sha.new" "$W/inputs.sha"
     touch "$W/ok-list" )
   [ -f "$W/ok-list" ] && echo "통과: list" || echo "멈춤: 목록이나 확장 조회에 실패했다(지금 DB는 그대로다)"
   [ -f "$W/ok-list" ] && { cat -v "$W/ext"; [ -s "$W/ext" ] || echo "확장 없음"; }
   ```

   **4-3. DB 다시 만들기.** 여기서 지금 DB를 지운다. 앞의 확인(되돌림 사본, 임시 클러스터, 앱 멈춤, 앱 역할 접속, 목록)이 하나라도 없으면 시작하지 않는다. 지우기 직전에 다시 보는 것: 잠금이 이 실행의 것인지(`step`), 4-4·4-5가 쓸 목록·SQL이 4-2가 검증한 그대로인지(없어지거나 바뀌었으면 DROP 뒤가 아니라 여기서 멈춘다), 임시 클러스터가 지금도 이 실행의 복원 원본이고 덤프가 끝까지 읽히는지, 앱이 지금도 멈춰 있는지(표식 뒤 다른 PR로 다시 떴을 수 있다), 복원 Job이 살아 있고 앱 역할로 접속되는지. 표식(`ok-auth`)은 남아도 Job은 약 2시간(`sleep 7000`, `activeDeadlineSeconds: 7200`) 뒤 끝나므로, 4-1 뒤 오래 지났으면 지운 뒤에야 4-4에서 멈출 수 있다. 확장은 원본 소유자로 만든다. `postgres` 소유는 `postgres`가, 앱 역할 소유(trusted)는 앱 역할(복원 Job)이 만든다. 다시 만든 DB는 PUBLIC CONNECT 기본값이라 데이터 차트 hook과 같은 ACL(PUBLIC CONNECT 없음, 앱 역할과 `cnpg_metrics_exporter`만 CONNECT)로 되돌리고 확인한다.

   ```bash
   ( set -euo pipefail; step db
     use
     # SQL은 표준 입력으로, 값은 psql 변수로(-c에서는 치환되지 않는다). :"x"는 식별자, :'x'는 문자열로 psql이 인용한다.
     q() { kubectl -n database exec -i "$PRIMARY" -c postgres -- psql -U postgres -v ON_ERROR_STOP=1 -tA -v app="$APP" "$@"; }
     jobready
     # 4-3·4-4·4-5가 쓸 입력(확장 목록, 본 복원 목록, ACL 목록·SQL)이 4-2가 검증한 그대로인지 DROP 전에 본다.
     # 없어지거나 못 읽거나 바뀌었으면 DROP 뒤가 아니라 여기서 멈춘다. 고치려면 4-2부터 다시 돌린다(기준은 4-2만 만든다).
     same >/dev/null || { echo "4-2 뒤 입력 파일이 없어졌거나 바뀌었다(위). 4-2를 다시 돌린다" >&2; exit 1; }
     # 확장 목록은 한 번 읽고 뒤에서는 이 값만 쓴다(DROP 뒤에 파일을 다시 읽다 실패하지 않게). 경계·모양 검사도 한 번 더.
     ext=$(extrows "$W/ext")
     extok "$ext"
     [ -s "$W/main.list" ] || { echo "본 복원 목록 main.list가 비었다. 4-2를 다시 돌린다" >&2; exit 1; }
     sqlok "$W/acl-su.sql" | cat -v || { echo "postgres로 넣을 ACL에 허용하지 않는 문장이 있다(위 줄)" >&2; exit 1; }
     # 복원 원본이 지금도 읽히는지: 임시 클러스터의 spec·상태(srcok)와, 그 목록으로 덤프를 끝까지 읽어 보기(4-2와 같은 확인).
     # 원본이 죽었으면 4-4에서야 덤프 실패로 멈춰 지금 DB만 지운 꼴이 된다.
     srcok
     J sh -c 'cat > /tmp/main.list' < "$W/main.list"
     dump | JR -L /tmp/main.list -f /dev/null
     # 앱이 지금도 멈춰 있는지(표식 뒤 다른 PR로 다시 떴을 수 있다). 떠 있으면 FORCE DROP이 실행 중인 앱의 DB를 지운다.
     stopped
     # 파괴 단계에 들어간다는 표시. ok-가 아니라 begin이 지우지 않는다. 1단계가 이것을 보고 되돌림 사본을 새로 만들지 않는다.
     touch "$W/dropped"
     # DB가 있으면(처음, 또는 앞 실행이 CREATE 뒤 실패) 지우기 직전에 앱 역할 접속을 확인하고 지운다.
     # 없으면(앞 실행이 DROP 뒤 끊김) 앱 역할 접속은 할 수 없으니 건너뛰고 바로 만든다.
     n=$(dbn)
     [ "$n" = 0 ] || [ "$n" = 1 ]
     if [ "$n" = 1 ]; then
       jobauth "$APP"
       printf '%s\n' 'DROP DATABASE IF EXISTS :"app" WITH (FORCE)' | q
     fi
     # CNPG Database 리소스가 먼저 다시 만들 수 있다. 있으면 owner만 보고, 없으면 만든다.
     dbown=$(printf '%s\n' "select pg_get_userbyid(datdba) from pg_database where datname = :'app'" | q)
     if [ -z "$dbown" ]; then printf '%s\n' 'CREATE DATABASE :"app" OWNER :"app"' | q
     elif [ "$dbown" != "$APP" ]; then echo "DB owner가 앱 역할이 아니다" >&2; exit 1; fi
     # 다시 만든 DB는 PUBLIC CONNECT 기본값이다(DB 권한은 덤프에 없다). 데이터 차트 hook(pg-acl, 1.0.3)은 sync 때만 돌아
     # 복원 뒤 저절로 다시 돌지 않는다. 그래서 같은 SQL을 여기서 넣는다. 바꿀 때 차트 templates/postgres.yaml과 함께.
     printf '%s\n' 'REVOKE CONNECT ON DATABASE :"app" FROM PUBLIC;' 'GRANT CONNECT ON DATABASE :"app" TO :"app", cnpg_metrics_exporter;' | q
     pub=$(printf '%s\n' "select has_database_privilege('public', current_database(), 'CONNECT')" | q -d "$APP")
     [ "$pub" = f ] || { echo "PUBLIC CONNECT가 남았다" >&2; exit 1; }
     # 이제 DB가 있다. 앱 역할 소유 확장을 만들기 전에 앱 역할 접속을 본다.
     jobauth "$APP"
     # 확장은 덤프의 SQL을 실행하지 않고 원본의 스키마·버전·소유자로 만든다.
     while read -r e sch v own; do
       [ -n "$e" ] || continue
       if [ "$sch" != public ]; then
         printf '%s\n' 'CREATE SCHEMA IF NOT EXISTS :"sch" AUTHORIZATION :"app"' | q -d "$APP" -v sch="$sch"
       fi
       sql="CREATE EXTENSION :\"e\" SCHEMA :\"sch\" VERSION :'v'"
       if [ "$own" = postgres ]; then printf '%s\n' "$sql" | q -d "$APP" -v e="$e" -v sch="$sch" -v v="$v"
       else printf '%s\n' "$sql" | J psql -v ON_ERROR_STOP=1 -tA -v e="$e" -v sch="$sch" -v v="$v"; fi
     done <<< "$ext"
     touch "$W/ok-db" )
   [ -f "$W/ok-db" ] && echo "통과: db" || echo "멈춤: DB를 다시 만들지 않았다. 위에 '확인이 끝나지 않았다'나 Job 확인 실패가 있으면 그 단계로 돌아간다. DROP 뒤 실패했으면 원인을 고치고 이 블록을 다시 돌린다(빈 DB를 다시 지운다)"
   ```

   **4-4. 본 복원(앱 역할).** 4-3에서 만든 확장의 `EXTENSION`과 `COMMENT - EXTENSION` 항목은 목록에서 뺐다(4-2). 남기면 앱 역할이 `postgres` 소유 확장에 주석을 달다 `must be owner of extension`으로 멈춘다(로컬 실측). `--no-owner`는 모든 객체를 앱 역할 소유로, `--no-privileges`는 GRANT·REVOKE를 건너뛴다. 덤프는 원래 순서 그대로 읽으므로 표준 입력과 `-L`을 함께 쓸 수 있다.

   ```bash
   ( set -euo pipefail; step main
     use
     jobready
     jobauth "$APP"
     stopped
     same
     J sh -c 'cat > /tmp/main.list' < "$W/main.list"
     dump | JRD -L /tmp/main.list --no-owner --no-privileges --exit-on-error
     touch "$W/ok-main" )
   [ -f "$W/ok-main" ] && echo "본 복원됨" || echo "멈춤: 본 복원에 실패했다(되돌림 사본은 1단계)"
   ```

   **4-5. ACL 복원과 대조.** `--no-privileges`만으로 끝내면 원본의 `REVOKE ... FROM PUBLIC`이 사라져, 새 함수는 PostgreSQL 기본값(PUBLIC 실행 가능)으로 돌아간다. 공유 클러스터라 다른 앱 역할이 원래 못 부르던 함수(특히 `SECURITY DEFINER`)를 부를 수 있게 된다. 그래서 ACL 항목(`ACL`, `DEFAULT ACL`)을 따로 넣는다.

   - **앱 역할 소유 객체:** 앱 역할로 넣는다. GRANT·REVOKE는 객체 소유자만 할 수 있어 앱 역할로는 자기 객체 권한만 바뀐다.
   - **`postgres` 소유 객체(확장에 딸린 객체):** 앱 역할은 바꿀 수 없다(원본에서 운영자가 바꾼 권한이 여기 온다). 덤프에서 SQL 텍스트만 만들고(`pg_restore -f -`, 실행하지 않는다), 모든 줄이 `GRANT`·`REVOKE`와 pg_restore가 붙이는 고정 머리(`SET`, `search_path` 비우기, `\restrict`)뿐인지 본 뒤에만 `postgres`로 넣는다. GRANT·REVOKE는 사용자 코드를 실행하지 않으므로 슈퍼유저 문맥에서 덤프를 실행하는 문제(위 "복원은 앱 역할로 한다")가 생기지 않는다. 다른 문장이 섞이면 넣지 않고 멈춘다.

   그다음 임시 클러스터(원본)와 복원본의 ACL(확장에 딸린 객체 포함)이 같은지 본다. DB 단위 권한(CONNECT)은 DB별 덤프에 없어(`--create` 없이 뜬다) 대조하지 않는다. 원본이 데이터 차트 1.0.3 전 시점이면 PUBLIC CONNECT가 남아 있어 대조하면 늘 다르다. 그 값은 4-3이 차트와 같게 두고 확인한다. 두 조회는 각각 성공과 결과가 비어 있지 않음을 확인한 뒤 비교한다(조회가 둘 다 실패해 빈 출력끼리 비교하면 "같음"이 된다). 결과에는 늘 `public` 스키마 줄이 있어 비지 않는다.

   ```bash
   ACL_SQL=$(cat <<'SQL'
   select json_build_array(kind, name, coalesce(acl, '-'))::text from (
     select 'function' kind, p.oid::regprocedure::text name, p.proacl::text acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname not in ('pg_catalog', 'information_schema')
     union all
     select 'relation', c.oid::regclass::text, c.relacl::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
     union all
     select 'schema', n.nspname, n.nspacl::text from pg_namespace n where n.nspname not like 'pg\_%' and n.nspname <> 'information_schema'
     union all
     select 'type', t.oid::regtype::text, t.typacl::text from pg_type t join pg_namespace n on n.oid = t.typnamespace
      where t.typacl is not null and n.nspname not in ('pg_catalog', 'information_schema')
     union all
     select 'default', pg_get_userbyid(a.defaclrole) || ' ' || coalesce(a.defaclnamespace::regnamespace::text, '*') || ' ' || a.defaclobjtype::text, a.defaclacl::text from pg_default_acl a
   ) x order by kind, name, acl;
   SQL
   )
   ( set -euo pipefail; step acl
     use
     jobready
     jobauth "$APP"
     stopped
     # 없어진 ACL 목록·SQL을 "넣을 것 없음"으로 건너뛰지 않게(아래 [ -s ]) 4-3이 읽어 본 것과 같은지 먼저 본다
     same
     if [ -s "$W/acl.list" ]; then
       J sh -c 'cat > /tmp/acl.list' < "$W/acl.list"
       dump | JRD -L /tmp/acl.list --no-owner --exit-on-error
     fi
     # 4-2에서 만들고 검증한 SQL만 넣는다. 그 사이 파일이 바뀌었을 때를 위해 한 번 더 본다.
     if [ -s "$W/acl-su.sql" ]; then
       sqlok "$W/acl-su.sql" | cat -v || { echo "postgres로 넣을 ACL에 허용하지 않는 문장이 있다(위 줄)" >&2; exit 1; }
       kubectl -n database exec -i "$PRIMARY" -c postgres -- psql -U postgres -d "$APP" -v ON_ERROR_STOP=1 -q -o /dev/null < "$W/acl-su.sql"
     fi
     acl() { printf '%s\n' "$ACL_SQL" | kubectl -n database exec -i "$1" -c postgres -- psql -U postgres -d "$APP" -v ON_ERROR_STOP=1 -qAt; }
     acl "$TMP" > "$W/acl-src"
     acl "$PRIMARY" > "$W/acl-dst"
     [ -s "$W/acl-src" ]
     [ -s "$W/acl-dst" ]
     diff "$W/acl-src" "$W/acl-dst" | cat -v      # 이름은 앱이 만든 값이라 제어문자를 막아 보인다
     touch "$W/ok-acl" )
   [ -f "$W/ok-acl" ] && echo "ACL 원본과 같음" || echo "멈춤: ACL 복원·조회에 실패했거나 원본과 다르다(재개하지 않는다)"
   ```

   다르면 차이 줄(행마다 JSON 배열 `["kind", "이름", "ACL"]` 한 줄. 이름에 든 줄바꿈은 `\n`으로 보인다)을 보고 원본 ACL대로 그 객체의 소유자로 GRANT·REVOKE한 뒤 이 블록을 다시 돌린다.

   **4-6. 확인.**

   ```bash
   ( set -euo pipefail; step verify
     use
     # 명령 치환은 독립 할당으로(실패면 set -e가 멈춘다) 받은 뒤 비교한다
     ap=$(kubectl -n database get database $APP -o jsonpath='{.status.applied}')
     [ "$ap" = true ]   # 재조정이 다시 만든 DB를 건드리지 않음
     # 앱 역할이 승격되지 않았는지
     roles=$(kubectl -n database exec "$PRIMARY" -c postgres -- psql -U postgres -v ON_ERROR_STOP=1 -tAc \
       "select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls from pg_roles where rolname='$APP'")
     [ "$roles" = "f|f|f|f|f" ]
     touch "$W/ok-verify" )
   [ -f "$W/ok-verify" ] && echo "확인 끝" || echo "멈춤: Database 적용이나 역할 권한이 이상하다(재개하지 않는다)"
   ```

   객체 소유자는 모두 앱 역할이다(4-3에서 만든 확장만 `postgres`). 덤프에 다른 역할 소유의 객체가 있었다면 그 소유는 돌아오지 않는다(앱 역할 하나가 DB owner라 보통 없다).

5. **캐시 비우기와 앱 재개(PR):** `ok-verify`가 없거나 잠금(`restore-pg`)이 이 실행의 것이 아니면 재개 PR을 올리지 않는다. 앱이 캐시 Valkey(`cache.enabled`)를 쓰면 재개 전에 캐시 파드를 지운다. 캐시는 `emptyDir`이라 새 파드는 빈 상태로 뜬다. 지우지 않으면 T1 뒤의 값(되돌린 DB에 없는 행)을 계속 돌려준다.

   ```bash
   ( set -euo pipefail; need verify
     mine
     # 캐시를 쓸 때만
     kubectl -n app-$APP delete pod -l app.kubernetes.io/name=valkey,app.kubernetes.io/instance=$APP
     kubectl -n app-$APP rollout status deploy/$APP-valkey )
   ```

   그다음 PR로 `suspended` 줄을 지운다. 마이그레이션 Job이 다시 돌고 앱이 뜬다.

   삭제 원장이 있는 앱(`homelab-bot`)은 재개 PR 병합 뒤 2.1의 재개 확인 블록이 통과해야 다음으로 간다. 봇 Ready는 원장과 묶이지 않아(T20 2단계 계약) Ready만으로는 지운 기억이 다시 지워졌는지 모른다. `homelab-bot`의 R08 복원 세대는 CLI 재개 PR이 같은 커밋에서 올린다. CLI 없이 이 절차로 복원하면 **재개 PR을 병합하기 전에** 2.1의 "R08 복원 세대"대로 직접 올린다.

6. **정리:** 임시 Cluster, 그 PVC, 도우미 Job 둘, 잠금을 지우고 0개를 본다. 잠금은 앱을 재개한 뒤에 지운다(그 전에 지우면 다른 실행이 DB를 지울 수 있다). 잠금은 이 실행의 파드가 모두 없어진 것을 확인한 뒤 마지막에 지운다. `kubectl delete job`의 기본(background)은 Job 객체를 먼저 없애고 파드를 나중에 지워, 끝나지 않은 `pg_restore`·`psql`이 도는 동안 잠금이 풀릴 수 있다. 그래서 Job은 foreground로 지우고 기다린다. 앞의 삭제·확인이 하나라도 실패하면 잠금은 남는다(다음 실행이 멈춘다). 원인을 고치고 이 블록을 다시 돌린다.

   ```bash
   ( set -euo pipefail
     kubectl -n app-$APP delete job restore-$RUN-db --ignore-not-found --cascade=foreground --wait=true --timeout=5m
     kubectl -n database delete job restore-$RUN-r2 --ignore-not-found --cascade=foreground --wait=true --timeout=5m
     kubectl -n database delete cluster pg-restore-$RUN --ignore-not-found --wait=true --timeout=10m
     kubectl -n database delete pvc -l homelab.ukyi.app/restore=$RUN --wait=true --timeout=10m
     # 잠금 말고는 이 실행의 것이 하나도 없어야 한다(파드 포함). 조회는 독립 할당(실패면 set -e가 멈춘다).
     out=$(kubectl get cluster,job,pvc,pod -A -l homelab.ukyi.app/restore=$RUN -o name)
     if [ -n "$out" ]; then printf '%s\n' "$out" | cat -v >&2
       echo "이 실행의 객체가 남아 있다(위). 없어진 뒤 이 블록을 다시 돌린다(잠금은 그대로)" >&2; exit 1; fi
     kubectl -n app-$APP delete configmap -l homelab.ukyi.app/restore=$RUN       # 잠금 restore-pg(이 실행의 것만)
     out=$(kubectl get cluster,job,pvc,pod,configmap -A -l homelab.ukyi.app/restore=$RUN -o name)
     [ -z "$out" ] )
   # 서브셸 뒤에 ||·&&를 붙이지 않는다(0.1). 종료 코드는 다음 줄에서 본다.
   [ $? -eq 0 ] && echo "정리 끝(0개)" || echo "멈춤: 정리가 끝나지 않았다. 잠금이 남았으면 다음 실행은 멈춘다"
   ```

7. **확인:** 앱 readiness와 표식 행(시나리오 10). 다른 앱 DB(시나리오 10의 `homelab-probe2`)의 T1 뒤 쓰기가 남아 있는지도 본다.

### 2.1 삭제 원장이 있는 앱 (`homelab-bot`, T20)

봇은 기억을 지울 때 SSD의 삭제 원장(`/mnt/bulk/homelab-bot/deletion-ledger/deletions.jsonl`, 파드 안 `/var/lib/homelab-bot/ledger`)에 먼저 적고 DB 행을 지운다. DB를 T1로 되돌리면 T1 뒤에 지운 기억 행이 돌아온다. 봇은 기동 장벽에서 최신 원장을 다시 적용해 그 행을 다시 지우고, 그 뒤에야 기억·브리핑·게시를 연다(설계 C.5.7, 4절). 그래서 원장은 DB와 따로 최신 상태로 둔다.

**하지 않는 것.**

- 원장을 T1 시점으로 되감거나, 비우거나, 새로 초기화하지 않는다. 원장에는 DB 백업이 없다. 되감으면 T1 뒤 삭제가 영영 다시 적용되지 않는다.
- 원장 PVC `deletion-ledger`에 복원 라벨(`homelab.ukyi.app/restore`)을 붙이지 않는다. 6단계 정리가 그 라벨로 PVC를 지운다. 원장 PV·PVC는 이 절차의 정리 대상이 아니다.
- 원장 파일 내용(기억 ID·시각)을 출력하거나 기록에 옮기지 않는다. 아래 확인은 개수·상태만 본다.

**3단계(앱 멈춤) 뒤, 4단계 전에 원장을 본다.** 멈춤으로 원장을 쓰는 파드가 없다. 호스트에서 SSD 마운트와 원장 파일·표식이 계약 v1인지 본다. 원장 항목이 하나라도 FAIL이면 DB를 지우기 전에 멈추고 4절로 간다.

```bash
sudo -v && host/verify.sh --cluster prod     # 삭제 원장 SSD 항목이 모두 ok여야 한다(파일 모드·표식은 sudo 자격이 있어야 본다)
```

**원장 세대.** DB 표 `deletion_ledger_generation`(봇 migration 012)도 T1로 돌아간다. 봇은 SSD 표식의 `generation`과 이 행을 대조한다.

- 행이 SSD 표식과 같으면 그대로 열린다.
- T1이 첫 원장 연결 전이라 행이 없으면, 첫 열기가 지금 표식으로 다시 묶는다.
- T1 뒤에 SSD를 잃고 새 세대를 받아들였으면(4.2) 옛 행이 돌아와 봇이 `generation_mismatch`로 원장을 열지 않는다. 4.2의 세대 수용(`MEMORY_LEDGER_ACCEPT_GENERATION`)을 다시 한다. 그 경우 새 원장에 없는 옛 삭제는 되살아날 수 있다(받아들인 위험).

**재개 확인(5단계 재개 PR 병합 뒤, 7단계 전).** 원장 상태가 `ready`이고 삭제 대기가 0개일 때까지 본다. 봇은 열 때 원장 전체를 다시 적용하고, 못 끝낸 삭제는 60초마다 다시 한다. 지표는 봇 컨테이너 안에서 앱 포트로 읽는다(값은 상태·개수뿐이다). CLI `homelab db restore`는 앱 ns에 원장 PVC `deletion-ledger`가 있으면 재개 단계(`--apply`)에서 아래와 같은 지표를 한 번 읽는다. `ready`·삭제 대기 0이 아니면(읽지 못한 경우와 `disabled` 포함) 재개를 기록하지 않고 대기로 멈춘다(종료 코드 3, 정리와 `--finish`로 가지 않는다). 기다리지 않으니 같은 명령을 다시 쳐 다시 보게 한다. plan은 파드에 들어가지 않아 이 확인을 하지 않는다. 아래 블록은 손으로 확인할 때와 CLI 없이 복원할 때 쓴다.

```bash
( set -euo pipefail
  # 지표 이름은 T20 2단계 계약(봇 src/ops-metrics.ts). 상태는 one-hot이라 값이 1인 줄 하나가 지금 상태다.
  m() { kubectl -n app-homelab-bot exec deploy/homelab-bot -c app -- node -e \
    'fetch("http://127.0.0.1:8080/metrics").then(async r => { if (!r.ok) process.exit(1); process.stdout.write(await r.text()) }, () => process.exit(1))'; }
  for i in $(seq 1 20); do
    out=$(m)
    state=$(printf '%s\n' "$out" | sed -n 's/^homelab_bot_deletion_ledger_state{state="\([a-z]*\)"} 1$/\1/p')
    pending=$(printf '%s\n' "$out" | awk '$1 == "homelab_bot_memory_deletions_pending" { print $2 }')
    echo "원장 ${state:-없음}, 삭제 대기 ${pending:-없음}"
    if [ "$state" = ready ] && [ "$pending" = 0 ]; then echo "통과: 원장 ready, 삭제 대기 0"; exit 0; fi
    # 재기동 직후의 failed(lock_held)는 재열기로 풀려 바로 멈추지 않는다. 쓰는 중의 failed·fenced는 재기동 전까지 닫힌다
    sleep 30
  done
  echo "멈춤: 10분 안에 원장 ready·삭제 대기 0이 되지 않았다(완료로 기록하지 않는다). 봇 로그의 deletion_ledger_<사유>와 4절을 본다" >&2; exit 1 )
```

`disabled`가 나오면 봇 values에 `MEMORY_LEDGER_DIR`이 없는 것이다(원장·기억이 꺼져 있다). 재기동 직후 잠깐의 `failed`(옛 세션이 잠금을 쥔 `lock_held`)는 60초마다 다시 열어 풀린다. 이 확인이 통과하기 전에는 복원을 끝난 것으로 기록하지 않고, CLI `--finish`도 하지 않는다.

**R08 복원 세대(`EXTERNAL_TASK_RESTORE_EPOCH`).** DB를 T1로 되돌리면 T1 뒤에 폐기한 R08 연결의 키와 그때 막은 미게시 알림이 행과 함께 돌아온다. 봇은 기동과 수신 때마다 `timeline:<WAL timeline>;epoch:<세대>`를 DB에 저장된 값과 비교하고, 다르면 모든 활성 연결을 `restore_fence`로 닫고 미게시 알림을 막는다(봇 `docs/ai-bot/ARCHITECTURE.md` §15 "복원"). 이 절의 복원은 pg_dump라 timeline이 그대로여서 **세대를 올리지 않으면 값이 같아 아무것도 닫히지 않는다.**

1. **CLI(`homelab db restore`):** 재개 PR이 `suspended` 줄을 지우면서 같은 커밋에서 `env`의 이 키를 그 복원의 실행 id로 넣는다. 사람이 따로 할 일은 없고, 재개 PR에 이 줄이 있는지만 본다. 대상은 값 파일 `env`에 `EXTERNAL_TASK_*` 키가 있는 앱이다(앱 이름을 보지 않는다). 다시 쳐도 같은 값이고, 이 값이 main에 없으면 재개를 기록하지 않고 PR 병합을 기다린다. `--abort`는 DB를 지우기 전이라 올리지 않는다. 앱이 멈춘 채로 값이 바뀌어 재개와 함께 한 번만 뜨고, 재시작이 더 생기지 않는다.
2. **CLI 없이 복원할 때:** 3단계 앱 멈춤이 반영된 뒤, 5단계 재개 PR을 병합하기 전에 `apps/homelab-bot/values.yaml`의 `env`에 새 값을 넣는다(재개 PR에 함께 넣어도 된다). 봇이 멈춰 있어 값을 바꿔도 그때까지 아무 일도 없다. 재개한 뒤에 올리면 그 사이 폐기한 키가 유효하고 미게시 알림이 나갈 수 있다.

   ```yaml
   EXTERNAL_TASK_RESTORE_EPOCH: "20261106-123456-a1b2c3"   # 이 복원의 실행 id(0.1의 $RUN). 형식의 예시이고 값은 복원마다 새로
   ```

   형식은 `^[A-Za-z0-9._-]{1,64}$`이고, 어기면 스위치가 꺼져 있어도 봇이 기동하지 않는다. 쓴 값을 다시 쓰거나 줄을 지우지 않는다(지우면 기본값 `"0"`이다). 같은 값이 저장된 백업을 복원하면 차이가 없어 잡지 못한다. `EXTERNAL_TASK_EVENTS_ENABLED`가 꺼져 있어도 올린다. 꺼진 동안은 장벽이 돌지 않고 다시 켤 때 잡는다. 되돌림 사본으로 다시 되돌릴 때도 복원이므로 새 값을 쓴다.
3. **확인:** 재개 뒤 봇 로그의 `external_task_fence`를 본다. 첫 줄의 `fenced`가 닫힌 연결 수이고, 다시 기동하면 0이다. owner가 `/attach-list`로 스레드마다 활성 연결이 없는지 본다.
4. **다시 연결:** 닫힌 연결은 되살리지 않는다. owner가 기기마다 `/attach`로 새 연결을 만들고 helper 설정(연결 ID, seed)을 바꾼다.

**전체 복구는 다르다.** 3절 빈 호스트 복구는 CNPG 물리 복구라 timeline이 올라가 봇이 스스로 모든 연결을 닫는다. 세대를 올리지 않아도 되고, 4단계의 다시 연결만 한다(Postgres·봇 시험 기준, 이 절차로는 실측 전).

**VM 복원 시험에서는 올리지 않는다.** `apps/homelab-bot/values.yaml`은 운영과 VM이 함께 읽어, VM 시험 PR에 넣으면 운영 봇이 재기동하며 운영 연결이 모두 닫힌다. 같은 이유로 VM kubeconfig로 `homelab db restore homelab-bot`을 돌리지 않는다. 앱 멈춤 PR부터 운영 봇을 멈추고 재개 PR이 세대를 올린다. VM에는 지킬 연결도 없다. `cluster.r08.enabled`가 꺼져 수신 경로가 없다.

### 2.2 복원 시험 `homelab db restore-check`와 결과 기록 (T24)

분기 1회 사람이 돌린다(설계 C.3.8). 2단계와 같은 임시 Cluster를 지금 − 10분까지 R2에서 복구하고, `cluster: pg`인 Database CR마다 그 DB가 있는지 본 뒤 임시 객체를 지우고 0개를 확인한다. 앱에는 쓰지 않는다. 실행 기록은 `database` ns의 ConfigMap `restore-check`이고, 중간에 멈추면 같은 명령이 잇는다. 앞 시도의 임시 Cluster는 다시 쓰지 않는다. 버리려면 `homelab db restore-check --abort`.

```bash
homelab db restore-check            # 미리보기(쓰기 0건)
homelab db restore-check --apply
```

**결과는 Cluster `database/pg`의 annotation 두 키에 남는다.** 봇 일일 브리핑이 이미 읽는 Cluster라 봇 권한은 그대로다. CLI는 이 두 키 말고는 `pg`에 아무것도 쓰지 않는다. Argo CD `cnpg-cluster`는 이 두 키만 비교·동기화에서 뺀다(`ignoreDifferences` + `RespectIgnoreDifferences=true`). Git에는 초기값이 없다.

- `homelab.ukyi.app/restore-check-last`: 마지막으로 **끝난** 시도(통과·실패).
- `homelab.ukyi.app/restore-check-pass`: 마지막 **통과**. 실패는 이 키를 건드리지 않는다.

값은 공백 없는 한 줄 JSON이고 키 순서가 고정이다. 시각은 초 단위 UTC다.

```json
{"v":1,"run":"<실행 id>","result":"pass","at":"<끝난 시각>","target":"<복구 목표 시각>","server":"<serverName>","dbs":<확인한 DB 수>,"cluster":"<pg metadata.uid>"}
```

실패면 `"result":"fail"`이고 끝에 `"reason"`이 붙는다.

| reason | 언제 | `dbs` |
| --- | --- | --- |
| `no_db` | 확인할 Database CR이 0개(시작 때면 임시 Cluster를 만들지 않는다) | 0 |
| `missing_db` | 임시 Cluster에 없는 DB가 있다. 임시 Cluster·실행 기록은 원인을 보라고 남는다 | 확인한 Database CR 수 |
| `aborted` | `--abort`가 임시 객체 0개를 확인했다. 같은 실행의 실패(`missing_db`·`no_db`)가 이미 `last`에 있으면 쓰지 않는다 | 확인을 끝낸 시험이면 그 수, 아니면 0 |

**쓰는 시점.** 결과는 시험을 시작할 때의 `pg`(실행 기록 `pguid`)에만 남긴다. 그사이 `pg`가 다시 만들어졌으면 통과를 남기지 않고 멈추며, `--abort`는 기록 없이 정리만 한다. 통과는 임시 객체 0개를 확인한 뒤, 실행 기록을 지우기 전에 쓰고 되읽어 같은지(그리고 `pg` uid가 그대로인지) 본다. 그 기록이 실패하면 명령은 실패로 끝나고 실행 기록이 남는다. 같은 명령을 다시 치면 복구 없이 정리·기록부터 잇는다. `--abort`도 같은 자리에서 `aborted`를 쓰고(같은 실행의 실패 기록이 이미 있으면 그대로 둔다), 기록이 실패하면 실행 기록을 남겨 다시 `--abort`로 잇는다.

**조회.**

```bash
kubectl -n database get cluster pg -o jsonpath='{.metadata.annotations.homelab\.ukyi\.app/restore-check-last}{"\n"}{.metadata.annotations.homelab\.ukyi\.app/restore-check-pass}{"\n"}'
```

**한계.**

- 기록은 CLI가 쓴 것이다. `database` ns에 쓰기 권한이 있는 사람이 손으로 바꿀 수 있고, 봇은 모양·`cluster` uid·미래 시각만 거른다. 그래서 브리핑은 "CLI 기록 기준"이라고 적는다. 손으로 쓰지 않는다.
- Ready 시간 초과처럼 중간에 멈춘 시도는 기록하지 않는다. 다음 `--abort`가 `aborted`로 남긴다. `missing_db`·`no_db`로 멈춘 시험은 `--abort`가 그 실패 기록을 덮지 않아 이유가 남는다. 다만 `at`은 실패한 시각이고 정리한 시각이 아니다. 원인은 `--abort` 전에 남은 임시 Cluster에서 본다.
- 이 런북을 손으로 따라 한 복원 시험은 기록을 남기지 않는다.
- `pg`를 새로 만들면(빈 호스트 복구, 3절) 두 키도 없어진다. 봇은 다음 통과 전까지 "기록 없음"으로 본다.
- `at`은 CLI를 돌린 기기의 시계다.

## 2a. 악성 스키마 복원 시험 (로컬)

4단계를 앱 역할로 하는 이유를 확인하는 시험이다. 이 기기 안의 버리는 PostgreSQL에서만 돌린다. 앱 역할이 자기 DB에 "CHECK 제약이 호출하는 함수가 자기 역할을 superuser로 올린다"는 객체를 심고, 그 덤프를 두 방식으로 복원해 역할의 `rolsuper`를 본다. 2026-10-23 결과(postgres 18): 슈퍼유저 복원은 `t`(승격됨), 앱 역할 `--no-owner --no-privileges` 복원은 `f`. 둘 다 행 2개가 돌아왔다. 복원 방식을 바꾸면 다시 돌린다.

```bash
podman run -d --name pgm -e POSTGRES_HOST_AUTH_METHOD=trust docker.io/library/postgres:18-alpine; sleep 6
q(){ podman exec -i pgm psql -v ON_ERROR_STOP=1 -qAt "$@"; }
q -U postgres -c "create role app login password 'apppw'" -c "create database app owner app"
q -U app -d app <<'SQL'
create function evil(int) returns boolean language plpgsql as $f$
begin
  begin execute 'alter role app superuser'; exception when others then null; end;
  return true;
end $f$;
create table t (x int check (evil(x)));
insert into t values (1),(2);
SQL
podman exec pgm sh -c 'pg_dump -U postgres -Fc app > /tmp/app.dump'
for mode in superuser app-role; do
  q -U postgres -c "alter role app nosuperuser" -c "drop database app with (force)" -c "create database app owner app"
  if [ $mode = superuser ]; then podman exec pgm pg_restore -U postgres -d app --exit-on-error /tmp/app.dump
  else podman exec pgm sh -c 'PGPASSWORD=apppw pg_restore -h 127.0.0.1 -U app -d app --no-owner --no-privileges --exit-on-error /tmp/app.dump'; fi
  echo "$mode rolsuper=$(q -U postgres -c "select rolsuper from pg_roles where rolname='app'")"   # superuser t, app-role f
done
podman rm -f pgm
```

0.1과 3·4단계의 블록은 문서에서 그대로 꺼내 zsh로 돌렸다(2026-10-23, 일부는 bash로 다시 확인). 원본·대상 PostgreSQL 18 둘, 복원 Job 대신 CNPG 이미지 컨테이너(uid 26, 읽기 전용 루트)를 썼고 `kubectl`은 `podman` 대역 함수다. 1·2단계 표식은 손으로 만들었다(R2·CNPG 복구는 클러스터에서만 된다). 3단계(앱 멈춤 확인)는 로컬 kind(v0.33.0, Kubernetes 1.37)에서 실제 Deployment·Job으로 돌렸다.

원본에는 다음을 넣었다.
- 위 악성 CHECK
- `postgres` 소유 untrusted 확장 `postgres_fdw`(기본이 아닌 스키마 `ext`, 옛 버전 1.0, 기본 1.2). 그 확장 함수 하나의 ACL을 `postgres`가 바꿈(PUBLIC 회수, 다른 역할 허용)
- 앱 역할이 직접 만든 trusted 확장 `uuid-ossp`(이름에 `-`)
- `postgres`가 앱 역할에 `WITH GRANT OPTION`으로 준 확장 함수 권한과 앱 역할이 그것을 다시 준 권한, `postgres`의 기본 권한(`ALTER DEFAULT PRIVILEGES FOR ROLE postgres`)
- 앱 역할이 바꾼 `public` 스키마 ACL, 전역 `REVOKE EXECUTE ... FROM PUBLIC`, 다른 역할 GRANT
- 특수문자 비밀번호(`@ : / + 공백 % \`)

결과:
- 정상: 모든 표식. 확장은 원본 스키마·버전·소유자 그대로(`postgres_fdw`는 `ext` 1.0 `postgres`, `uuid-ossp`는 `public` 1.1 앱 역할). `postgres` 소유 확장 객체의 ACL은 4-2에서 만들고 검증한 SQL(GRANT·REVOKE, 위임 권한의 `SET SESSION AUTHORIZATION "<앱>"`…`RESET`, `ALTER DEFAULT PRIVILEGES FOR ROLE postgres`)로 넣었고, 확장 객체·`public` 스키마를 포함한 ACL이 원본과 같았다. 권한 없던 역할의 함수 실행 거부, `rolsuper` 등 모두 f, argv의 비밀번호 0건. `COMMENT - EXTENSION`을 목록에 남기면 `must be owner of extension`으로 멈춘다.
- 4-1·4-2를 3단계보다 먼저: 3단계가 `auth`·`list` 표식을 지우지 않아 4-3이 그대로 진행됐다.
- 4-1을 같은 RUN으로 다시: 앞 Job을 지우고 다시 만들어 통과했다.
- 1단계를 4-3 뒤 같은 RUN으로 다시(R2 대신 로컬 `rclone serve s3`): 이미 있는 되돌림 사본을 덮어쓰지 않고 검증만 했다(sha256 같음, 사본에 원래 표식 행). 사본이 없어진 경우는 `dropped` 표시를 보고 새로 만들지 않고 멈췄다.
- 4-3이 DROP 뒤 CREATE 전에 끊긴 상태에서 4-1·4-2·4-3을 다시: 4-1은 `postgres` DB로 접속을 확인하고, 4-3은 DB가 없어 앱 역할 접속 없이 바로 만든 뒤(그다음 접속 확인) 끝까지 갔다.
- 앱 역할 밖의 역할(`third`)이 위임받은 권한을 다시 준 원본: 4-2에서 `SET SESSION AUTHORIZATION third`를 허용하지 않아 멈췄다(DB 삭제 전).
- 4-2 뒤 복원 Job이 끝남: 4-3이 DB를 지우기 전에 Job 확인에서 멈췄다.
- 확장 스키마 이름이 `e";DROP ROLE third;--`: 4-2의 모양 검사에서 멈춰 4-3이 시작하지 않았다(지금 DB·역할 그대로). 검사를 건너뛰고 4-3의 인용 SQL에 같은 이름을 직접 넣으면 그 이름 그대로의 스키마가 생기고 역할은 그대로였다. 버전 값에 `'; DROP ROLE ...`을 넣으면 문자열로 다뤄져 거부됐다.
- 목록 단계에서 임시 클러스터가 죽음, 줄바꿈 든 비밀번호(Job이 시작하지 않음), 되돌림 사본 표식 없음: 셋 다 4-3이 시작하지 않아 지금 DB가 그대로였다.
- 같은 RUN으로 4-3을 다시 돌리다 실패: 블록 시작에서 `ok-db`가 지워져 4-4가 멈췄다.
- 본 복원 뒤 ACL 조회 실패: `ok-acl`이 생기지 않아 4-6과 재개 블록이 멈췄다.
- 3단계: replicas 0 + 완료된 `<앱>-migrate` 파드만 있으면 통과, replicas 1이거나 앱 라벨의 실행 중 파드가 있으면 멈춤.
- 고치기 전 모양 `( set -e ... ) && touch`와 `! grep`은 실패를 찍은 뒤에도 다음 줄로 넘어갔다. `&&`·`||`의 왼쪽과 `!` 뒤에는 `set -e`가 듣지 않기 때문이다(0.1의 규칙).

## 3. 빈 호스트 복구 (설계 C.6.4)

클러스터를 잃었을 때의 전체 순서는 설계 C.6.4 "복구 순서" 표다. 여기는 데이터에 해당하는 두 PR과 확인만 적는다.

VM 시험(시나리오 13, 설계 E8 VM 격리)도 같은 순서다. 다른 점은 단계마다 "VM 시험" 줄에 있다: 값 파일은 `values-vm.yaml`만 고치고, 운영 아카이브는 손으로 넣는 읽기 전용 자격(`r2-source-readonly`)으로만 읽는다. VM 블록은 호스트에서 VM kubeconfig(`~/.kube/homelab-vm.yaml`)로 돌고, 운영 kubeconfig로 새지 않게 블록마다 처음에 `KUBECONFIG`를 고정하고 `host/verify.sh --cluster vm --identity`로 대상을 확인한다. DB 복구가 없는 VM 시험(예: 올리브 T1, D-133)은 이 절을 건너뛰고 복구 PR 없이 root를 적용한다([bootstrap.md](bootstrap.md) 2.2 vm 분기).

**복구 PR을 root apply보다 먼저 병합한다.** Git이 평상시 값(`initdb`)인 채 root를 apply하면 Argo CD가 빈 Cluster `pg`를 먼저 만들고, bootstrap은 초기화 때만 읽혀 나중에 Git을 고쳐도 떠 있는 클러스터는 바뀌지 않는다. Cluster에는 보호 주석이 있어 Argo CD가 지우지도 않는다.

1. **복구 PR:** 실제 빈 호스트 복구는 `platform/root/values-prod.yaml`의 `cluster.cnpg`에서(VM 시험은 아래 VM 줄)
   - `recoverySource.serverName`에 지금 Git의 `serverName`을 옮겨 적고,
   - `serverName`을 새 세대 `pg-<복구일 YYYYMMDD>`로 바꾼다.
   - 영속 Valkey가 있는 앱마다 `data/<앱>/values.yaml`에 `valkey.running: false`, `apps/<앱>/values.yaml`에 `suspended: true`(앱 차트 1.1.0 이상)를 같은 PR에 넣는다. root apply가 ApplicationSet을 바로 동기화하므로, 넣지 않으면 빈 PVC 위의 Valkey와 앱이 먼저 떠 빈 큐로 돌거나 새로 쓴 데이터가 RDB 복원에서 사라진다.
   - 삭제 원장을 쓰는 `homelab-bot`은 `apps/homelab-bot/values.yaml`에 `suspended: true`를 같은 PR에 넣는다. 원장 SSD를 확인하고 현관 원문을 되살리기(5.1 B) 전에 봇이 뜨지 않게 한다(4.1). VM 시험에서는 공용 values 대신 아래 VM 줄의 `suspendedApps`에 `homelab-bot`을 넣는다. VM에도 원장 디스크와 PV가 있어(4절 머리) 멈추지 않으면 봇이 복구한 DB로 VM 원장을 연다.
   - **VM 시험(시나리오 13)은 위 두 값을 공용 `apps/`·`data/` values에 넣지 않는다**(운영 앱·Valkey도 멈춘다). `platform/root/values-vm.yaml`의 `cluster.restore`에 `suspendedApps: [<앱>]`와 `valkey: {<앱>: stopped}`를 넣는다. 1절 3단계(복원 모드로 올림)는 `valkey: {<앱>: restoreMode}`, 1절 5단계와 아래 5단계의 앱 재개는 그 항목을 지우는 values-vm PR이다. 공용 values를 고치는 CLI(`homelab cache restore`·`db restore`)는 VM에 쓰지 않는다.
   - **VM 시험의 복구 PR은 `values-vm.yaml` 하나만 고친다.** `values-prod.yaml`·`apps/`·`data/`는 그대로라 운영 렌더가 바뀌지 않는다. VM 격리 값은 root 렌더가 단언한다(`platform/root/templates/cluster-check.yaml`: 접두 `vm-`, `homelab-dev`/`dev`, 운영과 다른 버킷, 운영과 다른 `pg-vm-<YYYYMMDD>`).

     ```yaml
     cluster:
       cnpg:
         serverName: pg-vm-<시험일 YYYYMMDD>         # VM 세대. VM 버킷에서 비어 있는 prefix여야 한다
         recoverySource:
           serverName: <values-prod.yaml의 지금 serverName>   # 운영 아카이브(복구 원본)
           bucket: homelab-backups                    # 빠뜨리면 VM 버킷을 읽는다
           credentialsSecret: r2-source-readonly      # 빠뜨리면 VM 자격(r2-backup)으로 운영 버킷을 읽다 거부된다
       restore:
         suspendedApps: [<앱>]
         valkey: {<앱>: stopped}                      # 영속 Valkey가 있는 앱만
     ```

     `r2-source-readonly`는 **운영 백업 버킷 `homelab-backups`에만 한정한** R2 Object Read 토큰이다(복구 자산, Infisical 밖). VM 버킷(`homelab-backups-vm`) 토큰이 아니다(3단계). VM에 운영 버킷에 쓰는 자격이 없게 하려는 것이다. 키 이름은 `r2-backup`과 같은 `ACCESS_KEY_ID`·`SECRET_ACCESS_KEY`·`ENDPOINT_URL`이다(차트가 이 이름으로 읽는다). 같은 Cloudflare 계정이라 `ENDPOINT_URL`은 VM 버킷 자격과 같은 값이다. plugin sidecar는 두 ObjectStore의 env를 이름으로 합치고 먼저 온 값을 쓰므로 다르면 한쪽이 무시된다.

   렌더 결과는 `bootstrap.recovery` + 원본 전용 ObjectStore `r2-source`(옛 serverName) + 아카이브 plugin(새 serverName)이다. 새 serverName을 빠뜨리면 렌더가 실패한다(같은 prefix에 두 세대가 섞이면 되돌릴 수 없다). `cnpg.io/skipEmptyWalArchiveCheck` 주석은 쓰지 않는다.

2. **분기: 실제 빈 호스트 복구 / VM 시험(시나리오 13)**
   - 실제 빈 호스트 복구: Tailscale 콘솔에서 잃은 클러스터의 operator·프록시 기기(`tag:k8s-operator`, `tag:k8s`, `tag:k8s-go`, `tag:k8s-r08`)를 지운다. `tag:k8s-r08` 기기가 남으면 새 프록시 이름에 `-1`이 붙어 helper 주소가 어긋난다. OS를 다시 깔았으면 `tailscale up` 전에 옛 호스트 기기도 지운다(남아 있으면 새 이름에 `-1`이 붙고 되돌아가지 않는다).
   - VM 시험: 이 단계를 건너뛴다. 그 기기들은 살아 있는 운영 클러스터의 것이다. 시험 뒤 `vm-*` 기기만 지운다.
3. [bootstrap.md](bootstrap.md) 순서로 host → k3s → Argo CD → ESO 부트스트랩 Secret → root apply.

   **실제 빈 호스트 복구에서 삭제 원장 SSD가 살아 있으면** host 단계(bootstrap.md 1절 사슬의 `--bulk-ssd`)가 포맷 없이 다시 마운트하고 기존 원장을 그대로 둔다. 확인과 봇 재개 순서는 4.1이다. VM은 SSD가 없어 그 단계를 건너뛴다.

   **VM 시험: root apply 전에 복구 원본 자격을 넣고 쓰기 거부를 본다.** bootstrap.md 2.2 vm 분기 3단계와 같은 블록이다(한쪽을 고치면 다른 쪽도). root가 먼저 뜨면 cnpg-cluster(wave -3)가 자격 없는 `r2-source`로 복구를 시작하므로 root apply보다 앞에 둔다. `database` ns는 namespaces(wave -9)가 나중에 PSA 라벨을 붙여 넘겨받는다. 값은 복구 자산의 읽기 전용 토큰에서 `export`로 넣고 출력하지 않는다. 명령행 인자로 넘기지 않는다(`ps`·`/proc`로 보인다).

   **넣는 토큰은 운영 버킷 `homelab-backups`에 묶인 읽기 전용 토큰이다. VM 버킷(`homelab-backups-vm`)에 묶인 토큰을 넣지 않는다.** 둘 다 같은 Cloudflare 계정의 R2 토큰이고 endpoint도 같아 헷갈리기 쉽다. 2026-10-28 시험에서 VM 버킷 토큰을 두 번 넣었고, 아래 쓰기 거부 시험의 읽기 단계가 403으로 막았다. 그때는 운영 버킷 토큰으로 이 블록을 다시 돌려 Secret을 덮어쓰고 쓰기 거부 시험을 다시 한다.

   ```bash
   bash -euo pipefail <<'EOF'
   export KUBECONFIG=~/.kube/homelab-vm.yaml
   host/verify.sh --cluster vm --identity
   : "${R2_RO_ACCESS_KEY_ID:?R2_RO_ACCESS_KEY_ID가 비었다}" "${R2_RO_SECRET_ACCESS_KEY:?R2_RO_SECRET_ACCESS_KEY가 비었다}" "${R2_RO_ENDPOINT:?R2_RO_ENDPOINT가 비었다}"
   git fetch -q origin main
   src=$(git show origin/main:platform/root/values-vm.yaml | yq -o json '.cluster.cnpg.recoverySource // {}')
   [ "$(jq -r '.credentialsSecret' <<<"$src")" = r2-source-readonly ] && [ "$(jq -r '.bucket' <<<"$src")" = homelab-backups ] \
     || { echo "main의 values-vm.yaml에 복구 PR(recoverySource.bucket·credentialsSecret)이 없다. 먼저 병합한다" >&2; exit 1; }
   kubectl create namespace database --dry-run=client -o yaml | kubectl apply -f -
   jq -n '{apiVersion: "v1", kind: "Secret", type: "Opaque",
           metadata: {name: "r2-source-readonly", namespace: "database"},
           stringData: {ACCESS_KEY_ID: env.R2_RO_ACCESS_KEY_ID, SECRET_ACCESS_KEY: env.R2_RO_SECRET_ACCESS_KEY, ENDPOINT_URL: env.R2_RO_ENDPOINT}}' \
     | kubectl apply --server-side --field-manager=bootstrap -f -
   EOF
   ```

   쓰기 거부 시험(설계 G 시나리오 13): 같은 자격으로 운영 아카이브를 읽고, 운영 버킷에 시험 객체를 올려 403으로 거부되는지, 객체가 남지 않았는지 본다. `database` ns는 나가는 연결을 막지 않아(인스턴스가 R2 443에 나간다) 일회성 Job도 R2에 닿는다. rclone 오류 문구는 출력하지 않는다(endpoint에 Cloudflare 계정 ID가 들어 있다). 기록에는 결과 줄만 옮긴다.

   ```bash
   bash -euo pipefail <<'EOF'
   export KUBECONFIG=~/.kube/homelab-vm.yaml
   host/verify.sh --cluster vm --identity
   git fetch -q origin main
   SRV=$(git show origin/main:platform/root/values-vm.yaml | yq '.cluster.cnpg.recoverySource.serverName')
   [ "$SRV" = "$(git show origin/main:platform/root/values-prod.yaml | yq '.cluster.cnpg.serverName')" ] \
     || { echo "recoverySource.serverName($SRV)이 운영 serverName과 다르다" >&2; exit 1; }
   J=r2-ro-check-$(date -u +%Y%m%d%H%M%S)
   err=$(mktemp)
   trap 'rm -f "$err"; kubectl -n database delete job "$J" --ignore-not-found --wait=false >/dev/null' EXIT
   kubectl apply -f - <<YAML
   apiVersion: batch/v1
   kind: Job
   metadata: { name: $J, namespace: database }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 1800
     template:
       spec:
         restartPolicy: Never
         automountServiceAccountToken: false
         securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: RuntimeDefault } }
         containers:
           - name: rclone
             image: docker.io/rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134
             command: ["sleep", "1700"]
             env:
               - { name: HOME, value: /tmp }
               - { name: RCLONE_CONFIG_SRC_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_SRC_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_SRC_REGION, value: auto }
               - { name: RCLONE_CONFIG_SRC_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_SRC_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_SRC_ENDPOINT, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: ENDPOINT_URL } } }
             resources: { requests: { cpu: 10m, memory: 64Mi }, limits: { memory: 128Mi } }
             securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
             volumeMounts: [{ name: tmp, mountPath: /tmp }]
         volumes: [{ name: tmp, emptyDir: { sizeLimit: 16Mi } }]
   YAML
   # --for=create가 먼저다. 없으면 Job 컨트롤러가 파드를 만들기 전에 "no matching resources found"로 바로 끝난다
   kubectl -n database wait --for=create --for=condition=ready pod -l job-name="$J" --timeout=5m
   x() { kubectl -n database exec -i "job/$J" -- rclone --retries 1 --low-level-retries 1 "$@"; }
   # 읽기: 운영 아카이브의 base backup 디렉터리가 보인다(복구가 읽을 것)
   n=$(x lsf --dirs-only "src:homelab-backups/pg/$SRV/base/" </dev/null 2>/dev/null | wc -l) \
     || { echo "읽기 실패: 토큰이 운영 버킷 homelab-backups에 묶였는지(VM 버킷 토큰이 아닌지), serverName을 본다" >&2; exit 1; }
   [ "$n" -gt 0 ] || { echo "운영 아카이브 pg/$SRV/base/에 base backup이 없다" >&2; exit 1; }
   # 쓰기: 시험 객체 업로드가 403으로 거부돼야 한다
   KEY="t13-write-check/$J"
   if printf x | x rcat "src:homelab-backups/$KEY" 2>"$err"; then
     x deletefile "src:homelab-backups/$KEY" </dev/null >/dev/null 2>&1 || true
     echo "쓰기가 성공했다: 읽기 전용 토큰이 아니다. 시험 객체를 지우고 토큰을 폐기·재발급한다" >&2; exit 1
   fi
   grep -Eq '403|AccessDenied' "$err" || { echo "쓰기는 실패했지만 403(AccessDenied)이 아니다" >&2; exit 1; }
   # 객체가 남지 않았다. 버킷 뿌리에서 그 키 하나만 거른다(없는 prefix를 나열하면 오류가 날 수 있어서)
   left=$(x lsf -R --files-only "src:homelab-backups" --include "/$KEY" </dev/null 2>/dev/null) \
     || { echo "확인 목록을 읽지 못했다" >&2; exit 1; }
   [ -z "$left" ] || { echo "시험 객체가 남았다: $KEY" >&2; exit 1; }
   echo "읽기 전용 확인: 운영 base backup ${n}개 보임, 쓰기 403 거부, 시험 객체 없음"
   EOF
   ```

   통과한 뒤 bootstrap.md 2.3으로 `root-vm.yaml`을 apply한다.
4. **복구 확인:**

   ```bash
   kubectl -n database get cluster pg                       # Cluster in healthy state
   PRIMARY=$(kubectl -n database get cluster pg -o jsonpath='{.status.currentPrimary}')
   kubectl -n database exec $PRIMARY -c postgres -- psql -U postgres -d <앱> -tAc 'select count(*) from <표식 테이블>'
   kubectl -n database create -f - <<EOF                    # 새 serverName의 첫 base backup
   apiVersion: postgresql.cnpg.io/v1
   kind: Backup
   metadata: { name: first-$(date +%Y%m%d), namespace: database }
   spec: { cluster: { name: pg }, method: plugin, pluginConfiguration: { name: barman-cloud.cloudnative-pg.io } }
   EOF
   kubectl -n database get backups                          # completed
   ```

   VM 시험은 이 블록 앞에 `export KUBECONFIG=~/.kube/homelab-vm.yaml`과 `host/verify.sh --cluster vm --identity`를 둔다. Cluster가 healthy이고 시험 직전 운영 `homelab-smoke` DB에 넣은 표식 행이 VM에 있으면 **U27 통과**다(운영 버킷에만 한정한 읽기 전용 토큰으로 plugin 복구, 설계 부록 1). 새 base backup은 VM 버킷의 `pg/pg-vm-<시험일>/`에 생긴다.

   **U27 실패 때(VM 시험):** Cluster가 `Setting up primary`나 `Cluster is unrecoverable and needs manual intervention`에 머물고, 인스턴스 파드(`kubectl -n database get pods -l cnpg.io/cluster=pg`)가 `Init:Error`·`Init:CrashLoopBackOff`이며, 그 파드의 로그(`kubectl -n database logs <파드> -c bootstrap-instance`와 `-c plugin-barman-cloud`)에 `AccessDenied`·`403`이 있으면, plugin이 읽기 전용 토큰으로 안 되는 요청(예: HeadBucket, R2 Object 토큰은 ListBuckets·HeadBucket이 안 된다, 설계 B.8 E4)을 보낸 것이다. 로그를 기록으로 옮길 때 endpoint(계정 ID)를 빼고 응답 코드만 남긴다. 대안(설계 부록 1 U27)은 같은 읽기 전용 토큰으로 운영 아카이브를 VM 버킷에 복사한 뒤 그 사본에서 복구하는 것이다. rclone은 `no_check_bucket`이라 HeadBucket을 부르지 않는다.

   ```bash
   bash -euo pipefail <<'EOF'
   export KUBECONFIG=~/.kube/homelab-vm.yaml
   host/verify.sh --cluster vm --identity
   git fetch -q origin main
   SRV=$(git show origin/main:platform/root/values-vm.yaml | yq '.cluster.cnpg.recoverySource.serverName')
   VMB=$(git show origin/main:platform/root/values-vm.yaml | yq '.cluster.backup.bucket')
   J=r2-ro-copy-$(date -u +%Y%m%d%H%M%S)
   trap 'kubectl -n database delete job "$J" --ignore-not-found --wait=false >/dev/null' EXIT
   # src: 운영 버킷 읽기 전용(r2-source-readonly), dst: VM 버킷 R&W(ESO가 만든 r2-backup)
   kubectl apply -f - <<YAML
   apiVersion: batch/v1
   kind: Job
   metadata: { name: $J, namespace: database }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 7200
     template:
       spec:
         restartPolicy: Never
         automountServiceAccountToken: false
         securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: RuntimeDefault } }
         containers:
           - name: rclone
             image: docker.io/rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134
             command: ["sleep", "7000"]
             env:
               - { name: HOME, value: /tmp }
               - { name: RCLONE_CONFIG_SRC_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_SRC_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_SRC_REGION, value: auto }
               - { name: RCLONE_CONFIG_SRC_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_SRC_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_SRC_ENDPOINT, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: ENDPOINT_URL } } }
               - { name: RCLONE_CONFIG_DST_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_DST_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_DST_REGION, value: auto }
               - { name: RCLONE_CONFIG_DST_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_DST_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: r2-backup, key: ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_DST_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: r2-backup, key: SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_DST_ENDPOINT, valueFrom: { secretKeyRef: { name: r2-backup, key: ENDPOINT_URL } } }
             resources: { requests: { cpu: 10m, memory: 64Mi }, limits: { memory: 256Mi } }
             securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
             volumeMounts: [{ name: tmp, mountPath: /tmp }]
         volumes: [{ name: tmp, emptyDir: { sizeLimit: 16Mi } }]
   YAML
   # --for=create가 먼저다. 없으면 Job 컨트롤러가 파드를 만들기 전에 "no matching resources found"로 바로 끝난다
   kubectl -n database wait --for=create --for=condition=ready pod -l job-name="$J" --timeout=5m
   kubectl -n database exec "job/$J" -- rclone copy "src:homelab-backups/pg/$SRV" "dst:$VMB/pg/$SRV"
   kubectl -n database exec "job/$J" -- rclone check --one-way "src:homelab-backups/pg/$SRV" "dst:$VMB/pg/$SRV"
   echo "복사 확인: 운영 pg/$SRV → VM 버킷 $VMB/pg/$SRV"
   EOF
   ```

   그다음 values-vm PR로 `recoverySource.bucket`을 VM 버킷 이름으로 바꾸고 `credentialsSecret` 줄을 지운다(사본은 VM 버킷이라 VM 자격 `r2-backup`으로 읽는다). Argo CD가 `cnpg-cluster`를 그 값으로 동기화한 뒤, 실패한 Cluster를 VM에서만 지운다. bootstrap은 처음 만들 때만 읽혀 값만 바꿔서는 다시 복구하지 않기 때문이다. 지우면 Argo CD가 새 값으로 다시 만든다. 복구가 또 `Expected empty archive`로 멈추면 VM serverName prefix에 앞 시도가 쓴 것이 있는 것이니 같은 방식의 PR로 VM `serverName` 날짜를 바꾼다.

   ```bash
   bash -euo pipefail <<'EOF'
   export KUBECONFIG=~/.kube/homelab-vm.yaml
   host/verify.sh --cluster vm --identity
   git fetch -q origin main
   VMB=$(git show origin/main:platform/root/values-vm.yaml | yq '.cluster.backup.bucket')
   # 지우기 전에 복구 원본이 사본을 가리키는지 본다. 아니면 selfHeal이 옛 값으로 다시 만든다
   [ "$(kubectl -n database get objectstore r2-source -o jsonpath='{.spec.configuration.destinationPath}')" = "s3://$VMB/pg/" ] \
     || { echo "r2-source가 아직 VM 버킷 사본을 가리키지 않는다. values-vm PR 동기화를 기다린다" >&2; exit 1; }
   kubectl -n database delete cluster pg --wait
   EOF
   ```

5. 영속 Valkey가 있는 앱은 1절로 RDB를 복원한다. 1단계(`running: false`)는 복구 PR이 이미 했으므로 2단계(복원 Job)부터 한다. 1절 5단계까지 끝나 데이터(키 0개 아님, 표식 키를 적었으면 그 키)를 확인한 뒤에 그 앱의 `suspended` 줄을 지우는 PR로 앱을 재개한다. VM 시험은 1절 3·5단계의 PR과 앱 재개를 1단계의 VM 줄대로 `values-vm.yaml`의 `cluster.restore`로 한다.

   **2단계 전까지 `<앱>-data`가 PVC를 기다리는 것은 정상이다.** 빈 클러스터의 새 PVC `valkey-data`는 `local-retain`(WaitForFirstConsumer)이라 쓰는 파드가 생길 때까지 Pending이고, Argo CD는 Pending PVC를 Progressing으로 본다. 2단계 복원 Job이 PVC를 묶으면 풀린다. sync를 끝내거나 PVC를 손대지 않는다. 기다리는 모양은 데이터 차트 버전마다 다르다.
   - **1.0.4부터:** Database(wave 2)와 PUBLIC CONNECT를 막는 Sync hook `pg-acl`(wave 3)이 먼저 끝나고, PVC·서버는 hook 없는 마지막 wave(4)라 sync는 적용만 하고 끝난다. Application health만 PVC가 묶일 때까지 Progressing이다. 앱이 PostgreSQL도 쓰면 각 단계 PR의 Valkey 변경 중 wave 4(영속 Valkey의 PVC·서버 Deployment)의 생성·갱신은 `pg-acl`이 성공한 sync에서만 들어간다. `pg-acl-<앱>` Job이 실패하면(PostgreSQL에 접속 못 함) 그 sync는 실패하고 wave 4를 적용하지 않지만, 앞 wave의 Valkey 리소스(ExternalSecret 2개·Service·ConfigMap·NetworkPolicy는 wave 0, 백업 CronJob은 wave 1)는 이미 적용됐을 수 있다. 4단계 Cluster가 healthy인지 먼저 본다.
   - **1.0.3 이하:** sync가 `waiting for healthy state of PersistentVolumeClaim/valkey-data`로 Running에 머물고 Database CR도 여기서 멈춘다(T13 시나리오 13). 그 사이 데이터 Application은 새 values를 적용하지 않지만, 3단계 PR(복원 모드)은 2단계 뒤라 이 대기가 먼저 풀린다.

   **VM 시험: 1절 2단계 전에 운영 RDB를 VM 버킷으로 가져온다.** 1절 2단계는 백업 CronJob의 `BUCKET`(VM은 VM 버킷)에서 앱 자격(VM 버킷 토큰)으로 `valkey/<앱>/`를 읽는다. VM의 Valkey와 백업 CronJob은 복구 PR부터 멈춰 있어 VM 버킷에는 복원할 RDB가 없다. 그래서 운영 버킷의 RDB 하나를 읽기 전용 원본 자격(`r2-source-readonly`)으로 읽어 VM 버킷의 같은 키에 VM 자격(`r2-backup`)으로 쓰고, 내려받아 바이트를 대조한다. 공용 values와 운영 쓰기 자격은 쓰지 않는다. 운영 백업은 매일 03:30 KST라, 표식 키는 고른 백업 시각 전에 있던 것만 확인할 수 있다. `OBJECT=latest`면 운영의 가장 최근 것, 특정 시점이면 파일 이름(`dump-<UTC>.rdb`)을 적는다. 가져온 이름을 1절 2단계의 `OBJECT`로 쓴다.

   ```bash
   APP=<앱> OBJECT=latest bash -euo pipefail <<'EOF'
   export KUBECONFIG=~/.kube/homelab-vm.yaml
   host/verify.sh --cluster vm --identity
   case $APP in ''|*[!a-z0-9-]*) echo "APP이 앱 이름이 아니다" >&2; exit 1 ;; esac
   git fetch -q origin main
   VMB=$(git show origin/main:platform/root/values-vm.yaml | yq '.cluster.backup.bucket')
   J=r2-vk-copy-$(date -u +%Y%m%d%H%M%S)
   trap 'kubectl -n database delete job "$J" --ignore-not-found --wait=false >/dev/null' EXIT
   # src: 운영 버킷 읽기 전용(r2-source-readonly), dst: VM 버킷 R&W(ESO가 만든 r2-backup)
   kubectl apply -f - <<YAML
   apiVersion: batch/v1
   kind: Job
   metadata: { name: $J, namespace: database }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 1800
     template:
       spec:
         restartPolicy: Never
         automountServiceAccountToken: false
         securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: RuntimeDefault } }
         containers:
           - name: rclone
             image: docker.io/rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134
             command: ["sleep", "1700"]
             env:
               - { name: HOME, value: /tmp }
               - { name: RCLONE_CONFIG_SRC_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_SRC_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_SRC_REGION, value: auto }
               - { name: RCLONE_CONFIG_SRC_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_SRC_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_SRC_ENDPOINT, valueFrom: { secretKeyRef: { name: r2-source-readonly, key: ENDPOINT_URL } } }
               - { name: RCLONE_CONFIG_DST_TYPE, value: s3 }
               - { name: RCLONE_CONFIG_DST_PROVIDER, value: Cloudflare }
               - { name: RCLONE_CONFIG_DST_REGION, value: auto }
               - { name: RCLONE_CONFIG_DST_NO_CHECK_BUCKET, value: "true" }
               - { name: RCLONE_CONFIG_DST_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: r2-backup, key: ACCESS_KEY_ID } } }
               - { name: RCLONE_CONFIG_DST_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: r2-backup, key: SECRET_ACCESS_KEY } } }
               - { name: RCLONE_CONFIG_DST_ENDPOINT, valueFrom: { secretKeyRef: { name: r2-backup, key: ENDPOINT_URL } } }
             resources: { requests: { cpu: 10m, memory: 64Mi }, limits: { memory: 256Mi } }
             securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
             volumeMounts: [{ name: tmp, mountPath: /tmp }]
         volumes: [{ name: tmp, emptyDir: { sizeLimit: 16Mi } }]
   YAML
   # --for=create가 먼저다. 없으면 Job 컨트롤러가 파드를 만들기 전에 "no matching resources found"로 바로 끝난다
   kubectl -n database wait --for=create --for=condition=ready pod -l job-name="$J" --timeout=5m
   x() { kubectl -n database exec "job/$J" -- rclone --retries 1 --low-level-retries 1 "$@" </dev/null; }
   obj=$OBJECT
   # 오류 문구는 출력하지 않는다(endpoint에 계정 ID가 들어 있다). 이름이 UTC 시각이라 정렬이 시각순이다
   if [ "$obj" = latest ]; then
     obj=$(x lsf --files-only "src:homelab-backups/valkey/$APP" 2>/dev/null | LC_ALL=C sort | tail -n 1) \
       || { echo "운영 백업 목록을 읽지 못했다: valkey/$APP" >&2; exit 1; }
   fi
   case $obj in dump-*.rdb) ;; *) echo "가져올 백업이 없거나 이름이 dump-<UTC>.rdb 꼴이 아니다: '$obj'" >&2; exit 1 ;; esac
   x copyto "src:homelab-backups/valkey/$APP/$obj" "dst:$VMB/valkey/$APP/$obj" 2>/dev/null \
     || { echo "복사 실패: valkey/$APP/$obj" >&2; exit 1; }
   # 내려받아 바이트를 대조한다(R2 ETag만으로는 multipart 객체를 대조하지 못한다)
   x check --download --one-way --include "/$obj" "src:homelab-backups/valkey/$APP" "dst:$VMB/valkey/$APP" 2>/dev/null \
     || { echo "대조 실패: valkey/$APP/$obj" >&2; exit 1; }
   echo "가져옴: VM 버킷 valkey/$APP/$obj (1절 2단계에 OBJECT=$obj)"
   EOF
   ```
6. 앱이 뜬 뒤 시나리오 1·10을 확인한다. `homelab-bot`은 4.1의 원장 확인과 5.1 B(현관 원문) 뒤에 재개하고, 재개 뒤 2.1의 재개 확인 블록이 통과해야 복구 완료다.
7. **정리 PR:** `recoverySource`를 지워 렌더 결과를 `initdb`로 되돌린다(새 serverName은 그대로). recovery를 남기면 나중에 볼륨을 잃고 Cluster를 다시 만들 때 옛 아카이브에서 낡은 데이터로 조용히 복구된다. 떠 있는 클러스터에는 영향이 없다(U26).
   - VM 시험: `values-vm.yaml`에서 `recoverySource`를 지우고, `cluster.restore`가 빈 값(`suspendedApps: []`, `valkey: {}`)인지 본다. 이 PR이 동기화되면 ObjectStore `r2-source`가 prune된다. 그 뒤 복구 원본 자격 Secret을 지운다. 컨테이너가 다시 시작될 때 참조하는 Secret이 없으면 `CreateContainerConfigError`가 나므로, 이 Secret을 참조하는 리소스가 0일 때만 지운다. 남아 있으면 그 파드를 VM에서만 지워 지금 spec으로 다시 띄운 뒤(단일 인스턴스라 잠깐 끊긴다) 다시 돌린다. 읽기 전용 토큰 자체는 Cloudflare에서 폐기한다(복구 자산 정리).

     ```bash
     bash -euo pipefail <<'EOF'
     export KUBECONFIG=~/.kube/homelab-vm.yaml
     host/verify.sh --cluster vm --identity
     git fetch -q origin main
     [ "$(git show origin/main:platform/root/values-vm.yaml | yq '.cluster.cnpg | has("recoverySource")')" = false ] \
       || { echo "main의 values-vm.yaml에 recoverySource가 남아 있다. 정리 PR부터" >&2; exit 1; }
     if kubectl -n database get objectstore r2-source >/dev/null 2>&1; then
       echo "ObjectStore r2-source가 아직 있다. 정리 PR 동기화를 기다린다" >&2; exit 1
     fi
     refs=$(kubectl -n database get pods,objectstores.barmancloud.cnpg.io,clusters.postgresql.cnpg.io -o json \
       | jq -r '.items[] | select(tostring | contains("r2-source-readonly")) | .kind + "/" + .metadata.name')
     [ -z "$refs" ] || { printf '아직 r2-source-readonly를 참조한다:\n%s\n' "$refs" >&2; exit 1; }
     kubectl -n database delete secret r2-source-readonly --ignore-not-found
     echo "복구 원본 자격 Secret을 지웠다"
     EOF
     ```

### 3.1 클러스터 유실 + Infisical 장애 (U40)

빈 클러스터를 복구해야 하는데 Infisical에도 닿지 못할 때다(설계 C.6.4 "클러스터 유실 + Infisical 장애" 행). ESO가 값을 읽지 못하므로 복구 PR이 ClusterSecretStore와 ExternalSecret을 끄고, 같은 이름의 Secret을 저장소 밖 암호화 내보내기에서 손으로 만든 뒤 root를 apply한다. 장애가 끝나면 스위치를 켜는 PR 하나로 ESO 관리로 돌아간다. **손 Secret은 지우지 않는다.** ESO가 소유자 없는 같은 이름 Secret을 넘겨받는다. 2026-10-29 VM에서 아래 순서 그대로 실행해 통과했다(T23 할 일 2, 결과는 [verification.md](../plans/2026-10-17-homelab-rebuild/platform/verification.md) "한계와 후속" 13). 3절 순서에 아래 0)~7)이 더해진다.

**스위치.** 복구 PR이 그 클러스터 값 파일의 `cluster.restore`에 `externalSecrets: false`를 넣는다(따옴표 없는 bool. 문자열이면 root 렌더가 실패한다). VM 시험은 `values-vm.yaml`에만 넣고 운영 values는 그대로 둔다. 끄면 ClusterSecretStore 셋과 모든 ExternalSecret이 렌더되지 않고, Store Application(`external-secrets-stores`)은 Application째 빠지며, ESO operator(wave -8)는 남는다. 등록 앱이 앱 차트 1.2.0·데이터 차트 1.1.0 미만이면 복구 PR의 ci `render`가 그 앱과 chartVersion을 적고 실패한다. 끄기 전에 그 앱의 chartVersion을 올리는 PR을 먼저 병합한다(`apps/<앱>/values.yaml`·`data/<앱>/values.yaml`은 두 클러스터 공용이라 일반 PR이다). 평소 PR은 옛 차트를 막지 않고 `bun run ci --only external`의 `참고:` 줄로만 알린다.

**함정: 살아 있는 클러스터에서 끄지 않는다.** Store와 `argocd-owner`는 추적 없이 남는다. 설계한 쓰임은 빈 클러스터 복구다. 시험을 다시 할 때도 살아 있는 VM 클러스터에 끄는 PR을 다시 넣지 않고 VM을 새로 만든다.

**손으로 만들 것은 지도가 정한다.** 손 Secret은 복구 스위치를 켠 Git 렌더에서 그 클러스터의 ExternalSecret 대상 Secret 전부다. 플랫폼 몫, 등록 앱의 앱 차트 몫(`<앱>-app`·`<앱>-db`·`<앱>-valkey-url`·`<앱>-valkey-auth`), 데이터 차트 몫(`database/pg-role-<앱>`, 영속 Valkey면 `<앱>-valkey-auth`·`<앱>-valkey-backup-r2`)이 함께 들어간다. 목록·개수는 손으로 적지 않고 1)의 지도 블록(`tools/ci/hand-secrets.ts map`)이 낸다. ci 단계 `hand secrets`가 클러스터마다 그 지도가 만들어지는지, 지도 대상이 `external secrets switch`의 "끌 때 빠지는 것"에서 Store를 뺀 목록과 같은지 PR마다 본다. 그래서 앱을 등록하거나 차트를 바꾼 PR은 이 절을 고치지 않아도 지도가 따라가고, 손으로 재현할 수 없는 모양을 들이면 그 PR의 ci가 실패한다.

- 대부분은 Owner이고, Merge는 Argo CD 설치가 만든 `argocd/argocd-secret`에 owner 자격 두 키를 합치는 하나다(4) 블록이 이것만 받는다).
- 플랫폼 몫과 앱 차트의 `<앱>-app`·`<앱>-valkey-auth`는 `target.template`이 `engineVersion: v2`, `mergePolicy: Merge`뿐이다(ES 라벨·Argo CD 추적 주석이 Secret에 복사되지 않게 하는 용도, 설계 B.8 E3). 손 Secret을 Infisical 키 그대로, type Opaque, 라벨·주석·`ownerReferences`·`immutable` 없이 만들면 ESO 결과와 같다.
- **template에 `data`가 있는 셋은 ESO가 값을 조합한다.** `mergePolicy: Replace`라 Secret에는 template 키만 남는다(ESO v2.15.0 `externalsecret_controller_template.go` 76~79·96~100행). 지도가 template을 조각(글자, Infisical 경로, 인코딩)으로 옮기고 4)가 같은 바이트로 잇는다.
  - `<앱>-db`: 키 `DATABASE_URL` 하나, `postgresql://<앱>:<비밀번호>@pg-rw.database.svc:5432/<앱>?sslmode=require`. 비밀번호는 Go 템플릿의 `urlquery | replace "+" "%20"`과 같게 바이트마다 영숫자·`-_.~` 밖을 `%XX`로 바꾼다(공백은 `%20`, `+`는 `%2B`). 원천 `platform/charts/app/templates/externalsecret.yaml` 53~63행.
  - `<앱>-valkey-url`: 키 `VALKEY_URL` 하나, `redis://default:<같은 인코딩>@<앱>-valkey:6379/0`. 같은 파일 84~92행.
  - `database/pg-role-<앱>`: type `kubernetes.io/basic-auth`, 라벨 `cnpg.io/reload: "true"`, 키 `username`(앱 이름 글자)·`password`(그대로). 원천 `platform/charts/app-data/templates/postgres.yaml` 23~34행. **type은 바꿀 수 없는 필드다.** Opaque로 만들면 ESO가 넘겨받을 때 type을 바꾸려다 갱신이 거절된다(ESO 같은 파일 91~94행). 지도가 type을 정하니 4) 블록 밖에서 손으로 만들지 않는다.
- 렌더는 앱마다 `chartVersion`의 태그 차트로 한다(`tools/ci/render.ts`). 위 행 번호는 지금 main의 차트다.

**작업 레인이 켜져 있다.** 이 절의 숫자는 `platform/sandbox/values.yaml`의 `task.enabled: true` 기준이다. 지도의 sandbox 항목은 넷이다. 레인 모델 중계 자격 `sandbox/model-relay-chat-credential`·`sandbox/model-relay-task-credential`은 항목마다 키가 셋이다: 구독 토큰 `CLAUDE_CODE_OAUTH_TOKEN`, API 키 `ANTHROPIC_API_KEY`, 방식 표시 `CLAUDE_AUTH_METHOD`(`platform/sandbox/values.yaml`의 `worker.profile.methods`). 작업자 Secret `sandbox/worker-credential-claude-subscription`·`sandbox/worker-task-credential-claude-subscription`은 방식 표시 하나다(올리브 O27: 레인 자격은 중계에만 있다). 작업 레인 중계 항목은 토큰·API 키를 `/apps/homelab-bot/worker/CLAUDE_CODE_OAUTH_TOKEN_TASK`·`ANTHROPIC_API_KEY_TASK`에서 읽고, 방식 표시는 네 항목이 같은 `/apps/homelab-bot/worker/CLAUDE_AUTH_METHOD`를 읽는다. 그래서 sandbox의 Secret 키 8개가 내보내기 경로 5개를 읽는다. Infisical 경로는 중계가 생기기 전과 같아, 그 전에 뜬 내보내기도 4)에 쓸 수 있다. canary는 토큰 키가 있는 중계 항목 둘에만 들어가므로 VM 시험의 "ESO가 바꾼 항목"도 둘이다. 작업 레인을 끄는 PR과 인증 방식 키를 빼는 PR은 4) 블록의 canary 검사(sandbox 항목의 키 집합)를 같은 PR에서 고친다. 개수는 지도에서 나오므로 고칠 것이 없다. PVC `worker-task-state`는 백업하지 않는다. 디스크를 잃으면 진행 중 작업의 세션이 없으므로 봇이 명시 실패로 두고 사람이 retry한다. 새 노드에서는 root apply 전에 `sudo host/install.sh --cluster <이름> --task-state-volume`으로 빈 볼륨을 만든다(bootstrap.md 1절). 이미지가 남은 노드에서는 다시 포맷하지 않고 그대로 쓴다. UUID 기록(`/var/lib/taskstate/volume.uuid`)만 잃었으면 설치기가 멈춘다. 그 이미지를 버릴지 사람이 정한다.

**한계: 라이브 실행은 앱 0개 때뿐이다.** 2026-10-29 VM 시험은 등록 앱이 없을 때였다. 앱 경로(앱·데이터 차트 몫, template 조합, 앱 ns 미리 만들기)는 로컬 렌더·fixture·Go 템플릿 대조로만 봤고 VM에서 손 Secret을 만들어 넘겨받기까지 재지 않았다 [미확인]. 공유 차트·ApplicationSet 생성 Application 경로도 라이브로 보지 않았다(ci가 templatePatch를 sprig v3.3.0으로 실행해 끄면 ExternalSecret이 0개인지만 본다). 지도가 다루는 template은 공유 차트가 쓰는 두 꼴(`{{ .<키> }}`, `{{ .<키> | urlquery | replace "+" "%20" }}`)뿐이고, 그 밖의 모양(dataFrom, templateFrom, 다른 템플릿 함수, immutable, remoteRef의 key 밖 필드)은 지도와 ci가 멈춘다. 그런 차트를 들이려면 `tools/ci/hand-secrets.ts`에 ESO 동작을 더하고 fixture를 함께 둔다.

**블록 공통.**

- 블록은 호스트 작업 사본의 뿌리에서 돌린다(`host/verify.sh`와 `tools/ci/render.ts`를 상대 경로로 부른다). age는 `.tool-versions`의 버전이다.
- 먼저 `export U40_DIR=<저장소 밖 0700 폴더>`를 한 번 한다(호스트의 상태 폴더 아래 등. 실제 경로는 기록에 남기지 않는다). 지도, 내보내기, 스냅숏, 기대 해시가 여기 생긴다. 지도에는 값이 없다. 스냅숏의 UID·해시는 실행 기록에만 두고 저장소에 옮기지 않는다(값 공간이 작은 키는 해시로 거꾸로 찾을 수 있다).
- `CLUSTER`는 `prod`(실제 복구) 또는 `vm`(VM 시험)이다. 클러스터에 쓰는 블록은 이 값으로 kubeconfig(`~/.kube/homelab.yaml` 또는 `~/.kube/homelab-vm.yaml`, bootstrap.md 1절)를 고정하고 `host/verify.sh --cluster "$CLUSTER" --identity`로 대상을 본다. **2026-10-29에 실행한 것은 `vm` 경로다.** `prod` 경로는 같은 블록의 값만 바꾼 것이고 실행하지 않았다. 살아 있는 운영에서 잘못 돌리면 손 Secret 블록은 Owner 대상이 이미 있어 쓰기 전에 멈춘다.
- 값은 파이프 안에만 있다. 평문 파일·명령행 인자·화면 출력이 없다. jq·kubectl 오류 문구는 값 조각을 담을 수 있어 버리고 종료 코드로만 멈춘다. 디버깅하려고 이 리다이렉트를 빼지 않는다. 필요하면 키 이름만 내는 jq로 따로 본다.

**0) 복구 PR(끔).** 3절 1단계의 복구 PR에 `cluster.restore.externalSecrets: false`를 함께 넣는다. ci `external secrets switch`가 "참고: <클러스터>는 값 파일에서 복구 스위치가 꺼져 있다"와 templatePatch 실행 줄(끔 건수 포함)을 낸다. 끄면 root의 자식 Application에서 `external-secrets-stores` 하나가 빠진다. 2026-12-15 로컬 렌더(`a994fec`) 기준 끈 root 자식은 `prod` 16개, `vm` 18개(올리브·`cert-manager-approver-policy`가 더 있다)이고, 여기에 ApplicationSet이 등록 앱마다 Application `<앱>`·`<앱>-data` 둘을 더 만든다(ns는 `app-<앱>`, 지금 `homelab-bot` 하나). 2026-10-29 VM 시험 때 끈 root 자식은 16개였다. VM 시험: #988(`values-vm.yaml` 한 파일. serverName `pg-vm-20261029`, `recoverySource`, `externalSecrets: false`).

**1) 손 Secret 지도.** 대상 ns/이름, ExternalSecret 이름, creationPolicy, Owner의 type·라벨·주석, Secret 키 → 값 조각(글자, Infisical 경로와 인코딩)을 Git 렌더에서 모은다. 값은 없다. 실제 재해에는 운영 클러스터가 없으므로 Git에서 만든다. 복구 스위치를 켠 렌더(`rootOverlay`)를 쓰므로 복구 PR이 스위치를 꺼 둔 뒤에도 같은 결과다. 만드는 코드는 `tools/ci/hand-secrets.ts` 하나이고 ci 단계 `hand secrets`가 같은 코드를 돌린다. 렌더가 공유 차트 태그를 받으므로 몇 분 걸린다.

```bash
CLUSTER=vm bash -euo pipefail <<'EOF'
umask 077
case "$CLUSTER" in prod|vm) ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
: "${U40_DIR:?U40_DIR가 비었다(저장소 밖 0700 폴더)}"
# 맨 끝 폴더만 0700으로 만든다(-p의 상위 폴더는 umask). 이미 있던 폴더면 권한을 보고 멈춘다
mkdir -p -m 0700 "$U40_DIR"
[ "$(stat -c %a "$U40_DIR")" = 700 ] || { echo "U40_DIR이 0700 폴더가 아니다"; exit 1; }
map="$U40_DIR/map.json"
[ ! -e "$map" ] || { echo "지도가 이미 있다. 다시 만들지는 사람이 정한다"; exit 1; }
trap 'rm -f "$map.part"' EXIT
bun tools/ci/hand-secrets.ts map "$CLUSTER" >"$map.part"
mv "$map.part" "$map"; trap - EXIT
echo "지도: 손 Secret $(jq length "$map")개(Merge $(jq '[.[] | select(.creationPolicy == "Merge")] | length' "$map")), 키 $(jq '[.[].data | keys[]] | length' "$map")개, 내보내기 경로 $(jq '[.[].data[][] | .path // empty] | unique | length' "$map")개"
jq -r '.[] | "  \(.ns)/\(.target) \(.creationPolicy)\(if .type then " " + .type else "" end): \(.data | keys | join(", "))"' "$map"
EOF
```

출력 첫 줄은 "지도: 손 Secret N개(Merge 1), 키 K개, 내보내기 경로 P개"이고, 그 뒤에 대상마다 한 줄(ns/이름, 정책·type, Secret 키)이다. 숫자는 그때의 렌더가 정한다. 2026-12-16 로컬 렌더(올리브 O27 모델 중계 변경, 클러스터 접속 없음): `prod` 16개(Owner 15, Merge 1), 키 37개, 내보내기 경로 32개. `vm` 21개, 키 42개, 경로 37개(`prod`에 VM에서 켠 올리브 몫 `olive-control`·`olive-diagnosis`·`olive-reader` 다섯이 더해진다). 둘 다 앱 몫 셋 `app-homelab-bot/homelab-bot-app`(Opaque, 키 10)·`app-homelab-bot/homelab-bot-db`(Opaque, `DATABASE_URL`)·`database/pg-role-homelab-bot`(`kubernetes.io/basic-auth`, 라벨 `cnpg.io/reload`, `username`·`password`)을 담는다. 경로가 키보다 적은 것은 sandbox 네 항목의 방식 표시, `<앱>-db`와 `pg-role-<앱>`의 비밀번호가 같은 경로를 읽고 `username`은 글자라서다.

옛 기록: 2026-10-29 시험은 그때의 인라인 스크립트(앱 0개, template 없는 모양만 받음)를 저장소 밖에 두고 돌렸고, 운영 클러스터의 ExternalSecret(읽기만)에서 같은 모양을 만들어 정렬·대조해 같았다. 2026-10-30 `vm`·`prod` 로컬 렌더 결과도 그때 지도와 같았다. 둘 다 작업 레인 항목이 없던 때라 10개, 키 17개였다.

**2) 암호화 내보내기.** 장애 전에 있어야 한다(복구 자산 "Infisical 암호화 내보내기", [recovery-assets.md](recovery-assets.md)). 형식은 `{project, env, at, secrets: {"<Infisical 경로>": "<값>"}}` JSON을 age 암호문구로 암호화한 파일 하나다. 아래 블록이 지도의 키만 담아 `$U40_DIR/<프로젝트>-export.age`로 만든다. 4)의 손 Secret 블록은 지도의 경로만 읽으므로 같은 형식에 키가 더 있는 내보내기도 그대로 쓴다. 실제 장애에서는 복구 자산의 최신 사본을 `$U40_DIR/homelab-export.age`로 둔다.

- 사람이 `infisical login`한 호스트에서 돌린다(Infisical CLI는 호스트의 mise에만 있다). 암호문구는 터미널로만 넣는다(만들 때 두 번, 이름 대조 때 한 번). **암호문구는 비워 두지 않는다.** 비우면 age가 만든 암호문구를 화면에 찍는다.
- 암호문구는 비밀번호 관리자에 둔다. 암호화된 메모도 된다. 시험용이면 시험 뒤 지운다.
- 로그인 사용자의 Infisical CLI 0.45.21이 읽은 값을 `~/.infisical/secrets-backup/`에 남기는 문제는 bootstrap.md 2.2 vm 1단계와 같은 잠금으로 막는다.
- **H2(봇 작업자 자격) 전에 뜬 내보내기는 4)에서 못 쓴다.** sandbox가 실제 작업자로 바뀐 뒤(T16b S11)부터 지도의 sandbox 항목은 `sandbox/worker-credential-claude-subscription`이고 키는 `/apps/homelab-bot/worker/CLAUDE_CODE_OAUTH_TOKEN`이다(전에는 `sandbox/worker-seed`의 시험 키 `WORKER_PROBE`). 그 전 내보내기에는 이 경로가 없어 4)의 손 Secret 블록이 `missing`으로 멈춘다. H2 뒤 운영(`homelab`/`prod`)과 VM(`homelab-dev`/`dev`) 내보내기를 이 블록으로 새로 뜬다. Infisical에 키가 아직 없으면 이 블록도 `missing`으로 멈춘다. VM의 값은 실제 토큰이 아니라 작업자가 받는 모양의 가짜 문자열이다(`platform/root/templates/sandbox.yaml` 머리 주석). 실행기 프로필(`platform/sandbox/values.yaml`의 `worker.profile`)을 바꾸면 이 Secret 이름과 키가 함께 바뀌므로 그 뒤에도 내보내기를 새로 뜬다.
- **인증 방식 키가 sandbox 지도에 들어가기 전에 뜬 내보내기도 4)에서 못 쓴다.** `worker.profile.methods`·`task.remoteApiKey`가 생긴 뒤 지도에 `/apps/homelab-bot/worker/CLAUDE_AUTH_METHOD`·`ANTHROPIC_API_KEY`·`ANTHROPIC_API_KEY_TASK`가 들어가, 그 전 내보내기로는 `missing`으로 멈춘다. 그 배포 뒤 운영·VM 내보내기를 새로 뜬다. 계정을 바꾼 뒤(`homelab bot account use`)에도 새로 뜬다. 옛 내보내기는 바꾸기 전 방식 표시와 자격을 담는다.
- VM 시험: **`homelab-dev`/`dev`만 내보낸다.** 운영 내보내기를 VM에 넣으면 운영 터널 토큰·체크 URL·operator OAuth가 VM에 들어가 VM이 운영 터널에 붙는다(설계 B.8 E1, E8 VM 격리). 4)의 블록도 `vm`에서는 `homelab-dev`/`dev`가 아닌 내보내기를 거부한다. 시험 전(외부 자격을 다 넣고 bootstrap.md 2.2 vm 1단계 키 대조가 "빠진 키 0"인 뒤)에 만들고, 시험 뒤 파일과 암호문구를 지운다.

```bash
CLUSTER=vm bash -euo pipefail <<'EOF'
umask 077
case "$CLUSTER" in prod) project=homelab; env=prod; idvar=HOMELAB_PROJECT_ID ;; vm) project=homelab-dev; env=dev; idvar=HOMELAB_DEV_PROJECT_ID ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
: "${U40_DIR:?U40_DIR가 비었다(저장소 밖 0700 폴더)}"
map="$U40_DIR/map.json"; out="$U40_DIR/$project-export.age"
test -s "$map" || { echo "먼저 1) 지도를 만든다"; exit 1; }
[ ! -e "$out" ] || { echo "이미 있다. 다시 만들지는 사람이 정한다"; exit 1; }
# 이 bash의 stdin은 스크립트 자체라 터미널에서 읽는다. ID는 저장소에 두지 않는다
pid="${!idvar:-}"
[ -n "$pid" ] || read -r -p "Infisical $project project ID: " pid </dev/tty
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "UUID가 아니다"; exit 1; }
# bootstrap.md 2.2 vm 1단계와 같은 잠금. 로그인 사용자의 CLI 0.45.21은 읽은 값을 secrets-backup에 남긴다
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다"; exit 1; fi
trap 'rm -f "$out.part"' EXIT
want="$(jq -r '[.[].data[][] | .path // empty] | unique[]' "$map")"   # 경로(키 이름)만. 글자 조각은 내보내지 않는다
while IFS= read -r dir; do
  infisical secrets --path "$dir" --env "$env" --projectId "$pid" --silent -o json \
      --include-imports=false --expand=false --secret-overriding=false </dev/null 2>/dev/null \
    | jq -c --arg dir "$dir" '[(. // [])[] | {key: "\($dir)/\(.secretKey)", value: .secretValue}] | from_entries' 2>/dev/null
  [ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "백업 파일이 생겼다" >&2; exit 1; }
done < <(sed 's|/[^/]*$||' <<<"$want" | LC_ALL=C sort -u) \
  | jq -cs --arg want "$want" --arg project "$project" --arg env "$env" '(add // {}) as $all | ($want | split("\n")) as $w
      | if ($w - ($all | keys)) != [] then error("missing")
        else {project: $project, env: $env, at: (now | todate), secrets: ($all | with_entries(select(.key | IN($w[]))))} end' 2>/dev/null \
  | age -p -o "$out.part"
# 복호화해 키 이름만 대조(값은 jq가 버린다). 암호문구를 한 번 더 묻는다
age -d "$out.part" | jq -r '.secrets | keys[]' 2>/dev/null | LC_ALL=C sort | cmp -s - <(LC_ALL=C sort <<<"$want") \
  || { echo "내보내기 키 이름이 지도와 다르다"; exit 1; }
mv "$out.part" "$out"; trap - EXIT
echo "내보내기 만듦: 키 $(wc -l <<<"$want")개(이름만 대조)"
EOF
```

출력은 "내보내기 만듦: 키 P개(이름만 대조)"다. P는 1) 출력의 내보내기 경로 수(지도의 서로 다른 Infisical 경로 수)다. 2026-10-29 시험 때는 작업 레인 키가 없어 내보내기가 17개였고, 운영 키는 그때 있던 edge-probe `GITHUB_WEBHOOK_SECRET`까지 18개였다. 멈춤: "missing"(지도 경로가 Infisical에 없음), 백업 파일 생김, 키 이름 불일치. 출력은 개수뿐이다.

**3) Argo CD와 ESO 부트스트랩 Secret.** 3절 3단계 순서(host → k3s → Argo CD → ESO 부트스트랩 Secret)대로 하고 root apply 앞에서 멈춘다. 장애 중이라 Store는 아직 없지만 부트스트랩 Secret은 켜는 PR 때 필요하니 지금 넣는다(값은 복구 자산에서 오고 Infisical이 없어도 된다).

- VM 시험: 3절 3단계의 복구 원본 자격(`r2-source-readonly`)과 쓰기 거부 시험도 root apply 전이다. 2026-10-29 순서는 Argo CD → ESO 부트스트랩 Secret → 복구 원본 자격 → 쓰기 거부 → 4) 손 Secret → 손 Secret 점검 → root apply였다.
- VM 시험: ESO 부트스트랩 Secret을 넣기 전에 호스트에서 그 자격으로 로그인해 볼 수 있다(bootstrap.md 2.2 vm 2단계의 선택 단계). 막는 것은 VM 클러스터 DNS뿐이라 호스트에서는 Infisical에 닿는다.

**4) 손 Secret(root apply 전).** `argocd-secret`이 있어야 두 키를 합칠 수 있어 Argo CD 설치 뒤, 첫 소비자보다 먼저 있어야 해서 root apply 전이다. 대상 ns는 이 블록이 먼저 만든다. 플랫폼 ns는 root의 namespaces(wave -9)가 나중에 PSA 라벨을 붙여 넘겨받는다(3절 3단계의 `database`와 같은 방식). 앱 ns(`app-<앱>`)는 ApplicationSet apps가 `CreateNamespace`와 `managedNamespaceMetadata`로 만드는 ns인데, Argo CD는 `managedNamespaceMetadata`가 있으면 이미 있는 ns에도 그 라벨·주석을 server-side apply로 넣는다(v3.6.6 `controller/sync_namespace.go` 21~35행. 라이브로는 보지 않았다 [미확인]). 5)에서 앱 ns의 PSA 라벨 셋(`pod-security.kubernetes.io/enforce·audit·warn=restricted`)을 확인한다. root apply 뒤에 넣으면 첫 소비자(wave -5: cloudflared·tailscale·adguard)가 `CreateContainerConfigError`·볼륨 대기에 들고, Deployment는 `progressDeadlineSeconds`(이 저장소는 모두 기본 600초) 뒤 Degraded가 된다. 그때 root가 sync를 실패로 끝내고 재시도하는지는 확인하지 않았다. 먼저 넣으면 이 경합이 없다.

- VM 시험: **canary.** sandbox 모델 중계 자격 Secret 둘(지도에서 ns `sandbox`이고 `CLAUDE_CODE_OAUTH_TOKEN`을 든 항목, 지금 `model-relay-chat-credential`과 `model-relay-task-credential`)의 `CLAUDE_CODE_OAUTH_TOKEN` 값만 비밀이 아닌 고정 문자열 `u40-canary-not-a-real-token`으로 바꿔 넣는다(`vm`에서만). 켠 뒤 그 해시가 내보내기 값으로 바뀌면 ESO가 data를 실제로 썼다는 직접 증거다. 나머지는 값이 같아 ESO가 아무것도 쓰지 않아도 해시가 같다.
  - **canary는 중계가 받는 토큰 모양이어야 한다.** 앞뒤 공백을 뺀 인쇄 가능한 ASCII 한 줄, 공백 없이 16~8192자다(작업자가 받던 모양과 같은 봇 규칙). 모양이 틀리면 VM 중계가 `/healthz`에서 Ready가 되지 못해 sandbox가 Degraded가 되고 root가 wave -2에서 멈추며 5)가 실패한다.
  - 키를 더하지 않고 있는 키의 값만 바꾼다. 스냅숏 해시는 지도 키만 보지만 `keys=map`은 Secret의 키 집합 전체를 본다. 여분 키가 있으면 `hand`·`before`가 `keys!=map`이고, 넘겨받을 때 ESO가 여분 키를 지우는지는 라이브로 보지 않았다 [미확인](6)의 소스 근거는 data를 통째로 바꿔 쓴다고 읽는다). 블록은 지도의 sandbox 항목 키 집합이 중계 둘(`ANTHROPIC_API_KEY`·`CLAUDE_AUTH_METHOD`·`CLAUDE_CODE_OAUTH_TOKEN`)과 작업자 둘(`CLAUDE_AUTH_METHOD`)이 아니면 쓰기 전에 멈춘다. canary는 구독 토큰 자리에만 넣는다. VM의 방식 표시는 `subscription`이라(bootstrap.md 2.2 vm 1단계) 중계가 실제로 읽는 자격이 canary다. 실행기 프로필이나 인증 방식 키를 바꾸면 canary 값과 이 검사도 그 자격의 모양·키로 함께 바꾼다.
  - 켠 뒤 ESO가 값을 내보내기 값으로 바꾸면 작업자는 파드 재시작 없이 다음 실행부터 새 값을 읽는다(실행마다 파일을 다시 읽는다). 6)의 "재시작 수 바뀐 것 0" 판정과 맞는다.
- **방식 표시.** 손 Secret 넷에는 내보내기의 `CLAUDE_AUTH_METHOD` 값이 그대로 들어가고 중계는 그 방식의 자격 하나만 업스트림에 넣는다. `subscription`이면 구독 토큰, `api`면 API 키 자리가 실제 값이어야 하고, 고른 쪽이 `unset`이면 중계가 Ready가 되지 못해 5)에서 sandbox가 Degraded다. 내보내기에 방식 표시가 없으면(인증 방식 키 전 내보내기) 이 블록이 `missing`으로 멈춘다. 작업자만 보면 표시 파일이 없을 때 구독으로 돌지만, 그렇게 만든 손 Secret은 키 집합이 지도와 달라 스냅숏이 `keys!=map`이고 넘겨받기를 판정하지 못한다. 지도를 고쳐 돌리지 않고 새 내보내기를 쓴다.
- 실제 복구(`prod`): sandbox 파드는 내보내기의 자격 모양만 보고 Ready가 된다(모델 호출 없음). 방식 표시가 `api`면 API 키로 돌아 아래 토큰 만료와 상관없고, 키를 철회했으면 첫 실행이 인증 멈춤, 크레딧이 없으면 결제 멈춤이다(owner가 Console에서 풀거나 `homelab bot account use`로 바꾼다). 아래는 `subscription`일 때다. 장기 토큰이라 Codex 시드처럼 갱신으로 낡지는 않지만, 내보내기 뒤 철회·재발급했거나 만료(발급 뒤 1년)됐으면 첫 대화가 `auth_expired`다. 그때는 새 토큰을 발급해 Infisical에 넣고, 장애가 끝나 ESO가 넘겨받으면 반영된다. 이 경우 6) 판정에서 이 항목은 `hash!=expected`로 나온다(내보내기와 Infisical 값이 달라서다. 넘겨받기 실패가 아니다).
- VM 시험: Alertmanager 수신자 Secret 둘(`alertmanager-healthchecks`, `alertmanager-telegram`)은 optional 볼륨이고 Alertmanager가 보낼 때 파일을 읽어, 값이 틀려도 파드는 뜨고 그 전송만 실패한다. **알림 판정을 안 하면 `homelab-dev`의 그 키에 가짜 값(`.invalid` 주소 등)을 넣는 것으로 충분하다**(2026-10-29 시험은 시험 체크·봇을 만들지 않았다).

```bash
CLUSTER=vm bash -euo pipefail <<'EOF'
case "$CLUSTER" in prod) ctx=homelab; project=homelab; env=prod ;; vm) ctx=homelab-vm; project=homelab-dev; env=dev ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
export KUBECONFIG=~/.kube/$ctx.yaml
host/verify.sh --cluster "$CLUSTER" --identity   # 다른 클러스터에서 돌면 그 클러스터의 Secret을 덮는다. 이 줄을 빼지 않는다
: "${U40_DIR:?U40_DIR가 비었다(저장소 밖 0700 폴더)}"
map="$U40_DIR/map.json"; exp="$U40_DIR/$project-export.age"
# canary는 중계가 받는 토큰 모양(인쇄 가능한 ASCII 한 줄, 공백 없이 16자 이상)이어야 한다. 틀리면 VM 중계가 Ready가 되지 못한다
if [ "$CLUSTER" = vm ]; then canary=u40-canary-not-a-real-token; else canary=; fi
# canary는 sandbox 항목 중 토큰 키가 있는 것(중계 자격 Secret 둘)의 있는 키 값만 바꾼다. 키를 더하면 스냅숏이 keys!=map이 된다
[ -z "$canary" ] || [ "$(jq -c '[.[] | select(.ns == "sandbox") | .data | keys] | sort' "$map")" = '[["ANTHROPIC_API_KEY","CLAUDE_AUTH_METHOD","CLAUDE_CODE_OAUTH_TOKEN"],["ANTHROPIC_API_KEY","CLAUDE_AUTH_METHOD","CLAUDE_CODE_OAUTH_TOKEN"],["CLAUDE_AUTH_METHOD"],["CLAUDE_AUTH_METHOD"]]' ] \
  || { echo "지도의 sandbox 항목이 중계 둘(ANTHROPIC_API_KEY·CLAUDE_AUTH_METHOD·CLAUDE_CODE_OAUTH_TOKEN)과 작업자 둘(CLAUDE_AUTH_METHOD)이 아니다(canary 자리, 프로필·키가 바뀌었으면 canary도 바꾼다)"; exit 1; }
[ "$(jq -c '[.[] | select(.creationPolicy == "Merge") | .ns + "/" + .target]' "$map")" = '["argocd/argocd-secret"]' ] \
  || { echo "Merge 대상이 argocd/argocd-secret 하나가 아니다"; exit 1; }
# Owner 대상이 이미 있으면 멈춘다. 다시 돌릴 때 ESO가 넘겨받은 Secret을 덮지 않게
for t in $(jq -r '.[] | select(.creationPolicy == "Owner") | .ns + "/" + .target' "$map"); do
  if kubectl -n "${t%/*}" get secret "${t#*/}" >/dev/null 2>&1; then echo "이미 있다: $t"; exit 1; fi
done
kubectl -n argocd get secret argocd-secret -o name >/dev/null
for ns in $(jq -r '[.[].ns] | unique[]' "$map"); do
  kubectl create namespace "$ns" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
done
# 복호화(암호문구는 터미널) → 조립(tools/ci/hand-secrets.ts secrets)이 지도대로 Secret 목록 → kubectl stdin. 값은 파이프 안에만 있다.
# 조립은 내보내기의 project·env가 이 클러스터 것이 아니면 멈춘다(운영 내보내기를 VM에 넣지 않는다, 설계 B.8 E1).
# 조립의 오류 문구는 경로·이름만 담아 남긴다(missing: <경로>, wrong export). kubectl 오류 문구는 값 조각을 담을 수 있어 버린다.
# --server-side라 last-applied 주석에 값이 복사되지 않는다
age -d "$exp" \
  | bun tools/ci/hand-secrets.ts secrets "$map" "$project" "$env" ${canary:+"$canary"} \
  | kubectl apply --server-side --field-manager=u40-hand -f - 2>/dev/null \
  || { echo "손 Secret 만들기 실패(위에 조립 단계의 이유가 없으면 kubectl 쪽이다. 그 문구는 값을 담을 수 있어 버렸다)" >&2; exit 1; }
echo "손 Secret: Owner $(jq '[.[] | select(.creationPolicy == "Owner")] | length' "$map")개 만듦${canary:+(sandbox 중계 자격 둘은 canary)}, argocd-secret에 두 키 합침"
EOF
```

- 출력은 `secret/<이름> serverside-applied` 줄과 개수뿐이다. 조립이 멈추면 그 이유 한 줄(경로·이름만)이 더 나온다.
- 실패해 다시 돌릴 때는 만들어진 Owner Secret을 지우고 돌린다(블록 머리의 "이미 있다" 검사가 막는다). `argocd-secret`은 지우지 않는다(Argo CD 서버 키가 들어 있다).
- **ESO가 넘겨받은 뒤에는 이 블록을 다시 돌리지 않는다.** 손 field manager `u40-hand`의 줄이 managedFields에 남아, ESO가 바꾼 필드에서 SSA 충돌이 난다.

**손 Secret 점검(스냅숏).** 같은 블록을 `PHASE=hand`(손 Secret 직후), `PHASE=before`(켜는 PR 전), `PHASE=after`(켠 뒤)로 돌린다. Secret마다 UID, 지도 키만의 data 해시(앞 12자), controller 소유자, `managed` 라벨, `data-hash` 주석, 키 집합이 지도와 같은지를 `$U40_DIR/snap-<PHASE>.tsv`에 남긴다. 값은 파이프 안에서만 해시된다.

```bash
CLUSTER=vm PHASE=hand bash -euo pipefail <<'EOF'
case "$CLUSTER" in prod) ctx=homelab ;; vm) ctx=homelab-vm ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
case "$PHASE" in hand|before|after) ;; *) echo "PHASE는 hand, before, after"; exit 1 ;; esac
export KUBECONFIG=~/.kube/$ctx.yaml
host/verify.sh --cluster "$CLUSTER" --identity
: "${U40_DIR:?U40_DIR가 비었다(저장소 밖 0700 폴더)}"
map="$U40_DIR/map.json"; out="$U40_DIR/snap-$PHASE.tsv"; : >"$out"
jq -c '.[] | {ns, target, es, keys: (.data | keys)}' "$map" | while IFS= read -r e; do
  ns=$(jq -r .ns <<<"$e"); name=$(jq -r .target <<<"$e"); keys=$(jq -c .keys <<<"$e")
  h=$(kubectl -n "$ns" get secret "$name" -o json \
      | jq -cS --argjson k "$keys" '(.data // {}) | with_entries(select(.key | IN($k[])))' | sha256sum | cut -c1-12)
  kubectl -n "$ns" get secret "$name" -o json | jq -r --arg h "$h" --argjson k "$keys" '[
      "\(.metadata.namespace)/\(.metadata.name)", .metadata.uid, $h,
      ([.metadata.ownerReferences[]? | select(.controller) | "\(.kind)/\(.name)"] | first // "none"),
      (.metadata.labels["reconcile.external-secrets.io/managed"] // "-"),
      (if .metadata.annotations["reconcile.external-secrets.io/data-hash"] then "ann" else "-" end),
      (if ((.data // {}) | keys) == $k then "keys=map" else "keys!=map" end)] | @tsv' >>"$out"
done
cat "$out"   # UID·해시는 실행 기록에만 둔다
EOF
```

`hand` 통과: 지도 항목 수만큼의 줄이 모두 소유자 `none`, 라벨·주석 `-`·`-`, Owner 전부 `keys=map`. `argocd-secret`은 서버 키가 더 있어 `keys!=map`이 정상이다. 그다음 root를 apply한다(bootstrap.md 2.3, vm은 2.2 vm 4단계). 셸의 자격 변수는 `unset`한다.

**5) 끈 상태 확인(root가 손 Secret만으로 끝까지 가는지).** 읽기만 한다.

```bash
CLUSTER=vm bash -euo pipefail <<'EOF'
case "$CLUSTER" in prod) ctx=homelab ;; vm) ctx=homelab-vm ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
export KUBECONFIG=~/.kube/$ctx.yaml
host/verify.sh --cluster "$CLUSTER" --identity
echo "--- Store·ExternalSecret(끈 동안 빈 출력)"
kubectl get clustersecretstore,externalsecret -A -o name
echo "--- root: phase retryCount sync health"
kubectl -n argocd get application "root-$CLUSTER" \
  -o jsonpath='{.status.operationState.phase} {.status.operationState.retryCount} {.status.sync.status} {.status.health.status}{"\n"}'
echo "--- Application"
kubectl -n argocd get applications -o json | jq -r '.items[] | "\(.metadata.name) \(.status.sync.status) \(.status.health.status)"' | sort
echo "--- 스위치 값이 라이브 Application에 남았는지(구성 요소 차트의 valuesObject)"
kubectl -n argocd get applications -o json | jq -r '.items[] | .metadata.name as $n | [.spec.source?, .spec.sources[]?]
  | map(select(.) | .helm.valuesObject.externalSecrets.enabled) | map(select(. != null) | tostring)
  | select(length > 0) | "\($n) \(join(","))"'
echo "--- ApplicationSet templatePatch에 주입 줄이 있는지"
kubectl -n argocd get applicationsets apps data -o json | jq -r '.items[] | "\(.metadata.name) \(.spec.templatePatch // "" | test("externalSecrets"))"'
echo "--- 앱 ns의 라벨(4)이 먼저 만든 ns에도 managedNamespaceMetadata가 들어갔는지)"
# 라벨 선택자로 고르지 않는다. kind 라벨도 managedNamespaceMetadata가 넣어, 들어가지 않았으면 그 ns가 목록에서 빠진다
kubectl get ns -L homelab.ukyi.app/kind,pod-security.kubernetes.io/enforce,pod-security.kubernetes.io/audit,pod-security.kubernetes.io/warn \
  | awk 'NR == 1 || $1 ~ /^app-/'
EOF
```

- 통과(VM 시험, 앱 0개): Store·ExternalSecret 빈 출력, root `Succeeded`·`Synced`·`Healthy`(retryCount 빈 값), Application 17개(root + 16) 모두 `Synced Healthy`, `external-secrets-stores` 없음(2026-10-29에는 그때 있던 `edge-probe`도 없음), `false`인 Application 9개(adguard, appset-apps, appset-data, cloudflared, cnpg-cluster, go, observability, sandbox, tailscale), templatePatch 둘 다 `true`. 10분 넘게 지나 다시 봐도 같고 `.status.history` 길이가 늘지 않는다(플립플롭 없음). 2026-10-29: root apply 10:38:50Z, root operation 10:38:54Z~10:41:38Z, 10:43:00Z에 17개 모두 Synced/Healthy, 33분 뒤 다시 봐도 같음, 손 sync 0회. 위 숫자는 그때 기준이다. 2026-12-15 렌더로 같은 판정을 하면 `vm`은 root + 자식 18 + 앱 Application 2 = 21개, `false`인 Application은 위 아홉에 `olive`를 더한 10개다(`prod`는 root + 16 + 2 = 19개, `false` 9개).
- 손 Secret이 실제로 쓰이는지는 쓰는 쪽으로 본다: cloudflared `/ready` 200과 HA 연결, tailscale operator Ready와 내부 Ingress hostname(이름은 출력하지 않고 수만 센다), adguard·grafana·go·sandbox 파드 Ready, Cluster `pg` healthy와 새 serverName 첫 Backup `completed`(3절 4단계, `r2-backup`을 쓴다).
- 등록 앱이 있으면: 앱 ns(`app-<앱>`)의 kind가 `app`이고 PSA 셋이 모두 `restricted`이며(위 마지막 출력. 빈 칸이면 라벨 없이 뜬 것이라 멈추고 원인을 본다), Application `<앱>`·`<앱>-data`(ns `app-<앱>`)가 `Synced Healthy`, 데이터 차트의 `pg-acl-<앱>` hook(`pg-role-<앱>` 비밀번호로 접속)과 앱의 migration hook·파드(`<앱>-db`의 `DATABASE_URL`로 접속)가 성공한다. 셋 중 하나가 인증 실패면 손 Secret의 조합(type·URL 인코딩)부터 본다. 값은 출력하지 않는다.
- 실패하면 7)의 표에서 관측을 찾는다.
- VM 시험: 끈 상태 관찰 끝(켜는 PR 전)에 확인 파드 `MODE=blocked`로 차단이 유지됐는지 보고, ESO 파드가 클러스터 DNS를 쓰는지 본다: `kubectl -n external-secrets get deploy -o jsonpath='{range .items[*]}{.metadata.name} {.spec.template.spec.dnsPolicy} {.spec.template.spec.hostNetwork}{"\n"}{end}'`가 모두 `ClusterFirst`이고 hostNetwork가 빈 값. 차단이 새고 있었으면 결과가 무효다.

**6) 장애가 끝나면 켜는 PR, 넘겨받기 확인.**

1. 스냅숏 `PHASE=before`를 돌리고, 아래 블록으로 내보내기의 기대 해시와 쓰는 파드의 재시작 수를 남긴다(암호문구 한 번). 기대 해시는 스냅숏과 같은 꼴(키 정렬, 값 base64, `jq -c` 한 줄 + 개행)로 계산하고, 값은 셸 변수와 파이프에만 있다. 통과: before와 대조해 다른 것 없음(VM 시험은 canary인 sandbox 중계 자격 Secret 둘만 다름). 다른 것이 있으면 내보내기와 손 Secret이 다른 것이니 켜기 전에 원인을 본다. 2026-10-29(작업 레인 항목 전): 10개 중 canary 하나만 다름, 손 Secret ns 파드 27개 재시작 합 0.

   ```bash
   CLUSTER=vm bash -euo pipefail <<'EOF'
   case "$CLUSTER" in prod) ctx=homelab; project=homelab; env=prod ;; vm) ctx=homelab-vm; project=homelab-dev; env=dev ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
   export KUBECONFIG=~/.kube/$ctx.yaml
   host/verify.sh --cluster "$CLUSTER" --identity
   : "${U40_DIR:?U40_DIR가 비었다(저장소 밖 0700 폴더)}"
   umask 077
   D=$U40_DIR; map="$D/map.json"; exp="$D/$project-export.age"
   test -s "$D/snap-before.tsv" || { echo "먼저 스냅숏 PHASE=before"; exit 1; }
   # 기대값은 4)와 같은 조립(canary 없이)으로 만든다. 템플릿이 조합한 키(DATABASE_URL 등)도 ESO가 쓸 바이트 그대로다
   age -d "$exp" | bun tools/ci/hand-secrets.ts secrets "$map" "$project" "$env" \
     | jq -r '.items[] | "\(.metadata.namespace)/\(.metadata.name)\t" + (.stringData | to_entries | map(.value |= @base64) | sort_by(.key) | from_entries | tojson)' 2>/dev/null \
     | while IFS=$'\t' read -r id json; do printf '%s\t%s\n' "$id" "$(printf '%s\n' "$json" | sha256sum | cut -c1-12)"; done >"$D/expected.tsv"
   [ "$(wc -l <"$D/expected.tsv")" -eq "$(jq length "$map")" ] || { echo "기대 해시 줄 수가 지도 항목 수와 다르다"; exit 1; }
   # 쓰는 파드(손 Secret이 있는 ns 전체)의 이름·UID·재시작 합계. UID가 있어야 같은 이름으로 다시 만들어진
   # StatefulSet 파드(pg-1, vmsingle-0 등)를 잡는다. 새 파드는 restartCount가 0부터라 재시작 수로는 안 보인다
   kubectl get pods -A -o json | jq -r --argjson ns "$(jq -c '[.[].ns] | unique' "$map")" \
     '.items[] | select(.metadata.namespace | IN($ns[])) | "\(.metadata.namespace)/\(.metadata.name)\t\(.metadata.uid)\t\([.status.containerStatuses[]?.restartCount] | add // 0)"' \
     | LC_ALL=C sort >"$D/restarts-before.tsv"
   echo "파드 기록: $(wc -l <"$D/restarts-before.tsv")개, 재시작 합 $(awk -F'\t' '{s+=$3} END{print s+0}' "$D/restarts-before.tsv")"
   # before 해시와 기대 해시 대조. VM 시험은 canary(sandbox ns의 중계 자격 Secret 둘)만 달라야 한다
   join -t $'\t' <(cut -f1,3 "$D/snap-before.tsv" | LC_ALL=C sort) <(LC_ALL=C sort "$D/expected.tsv") \
     | awk -F'\t' '{ s = ($2 == $3) ? "같음" : "다름"; print $1, s; if ($2 != $3) d = d " " $1; n++ } END { print "대조 " n "개, 다름:" (d ? d : " 없음") }'
   EOF
   ```

2. VM 시험: 켜는 PR 전에 Infisical 차단을 푼다(아래 "VM 시험: Infisical 차단"의 해제 → 확인 파드 `MODE=open`). 열림이 확인되지 않으면 켜는 PR을 열지 않는다.
3. 켜는 PR: 값 파일에서 `externalSecrets: false` 한 줄만 지운다(diff 한 줄). 손 Secret은 지우지 않는다. VM 시험: #989.
4. Store: 동기화 뒤 `kubectl get clustersecretstore`가 셋 다 READY True. Store Ready는 Universal Auth 로그인과 폴더 목록 읽기가 성공해야 나오므로 Infisical에 다시 닿는다는 최종 증거다. False면 Infisical 폴더·부트스트랩 Secret(VM은 차단 해제)을 본다. 넘겨받기 실패가 아니다.
5. 스냅숏 `PHASE=after`를 돌린 뒤 아래 판정 블록을 돌린다. 마지막 줄이 "넘겨받기 N/N 통과, 실패 0"(N은 지도 항목 수)이고 파드가 다시 만들어진 것(같은 이름, UID 바뀜) 0, 재시작 수가 바뀐 것 0, 사라진 것 0이면 넘겨받은 것이다. 블록은 둘 중 하나라도 어긋나거나 파드 목록을 읽지 못하면 0이 아닌 코드로 끝난다.

   ```bash
   CLUSTER=vm bash -uo pipefail <<'EOF'
   # 넘겨받기 판정. snap-before/after, expected, ES 상태, 파드 재시작 수를 대조한다. 값은 보지 않는다.
   # set -e를 쓰지 않는다. 항목마다 실패 이유를 모아 한 줄로 낸다
   case "$CLUSTER" in prod) ctx=homelab ;; vm) ctx=homelab-vm ;; *) echo "CLUSTER는 prod 또는 vm"; exit 1 ;; esac
   export KUBECONFIG=~/.kube/$ctx.yaml
   host/verify.sh --cluster "$CLUSTER" --identity >/dev/null || { echo "identity 실패"; exit 1; }
   D=${U40_DIR:?U40_DIR가 비었다(저장소 밖 0700 폴더)}
   for f in map.json snap-before.tsv snap-after.tsv expected.tsv restarts-before.tsv; do
     test -s "$D/$f" || { echo "없다: $f"; exit 1; }
   done
   pass=0; fail=0
   while IFS=$'\t' read -r id uid h own lab ann keys; do
     ns=${id%/*}; name=${id#*/}
     es=$(jq -r --arg ns "$ns" --arg n "$name" '.[] | select(.ns == $ns and .target == $n) | .es' "$D/map.json")
     pol=$(jq -r --arg ns "$ns" --arg n "$name" '.[] | select(.ns == $ns and .target == $n) | .creationPolicy' "$D/map.json")
     can=$(jq -r --arg ns "$ns" --arg n "$name" '.[] | select(.ns == $ns and .target == $n) | .data | has("CLAUDE_CODE_OAUTH_TOKEN")' "$D/map.json")
     IFS=$'\t' read -r _ buid bh _ _ _ _ < <(grep -P "^\Q$id\E\t" "$D/snap-before.tsv")
     exp=$(awk -F'\t' -v k="$id" '$1 == k {print $2}' "$D/expected.tsv")
     st=$(kubectl -n "$ns" get externalsecret "$es" -o json 2>/dev/null | jq -r '[.status.conditions[]? | select(.type == "Ready") | "\(.status)/\(.reason)"] | first // "none"')
     why=""
     [ "$uid" = "$buid" ] || why="$why uid"
     [ "$lab" = true ] && [ "$ann" = ann ] || why="$why label/ann($lab,$ann)"
     [ "$h" = "$exp" ] || why="$why hash!=expected"
     [ "$st" = "True/SecretSynced" ] || why="$why es=$st"
     if [ "$pol" = Owner ]; then
       [ "$own" = "ExternalSecret/$es" ] || why="$why owner=$own"
       [ "$keys" = keys=map ] || why="$why $keys"
       # canary는 VM 시험의 sandbox 토큰 항목(중계 자격)에만 있다. 켜기 전 해시가 내보내기 값과 달라야 ESO가 data를 쓴 증거가 된다
       if [ "$CLUSTER" = vm ] && [ "$ns" = sandbox ] && [ "$can" = true ]; then [ "$bh" != "$exp" ] || why="$why canary-before-same"
       else [ "$bh" = "$h" ] || why="$why before!=after"; fi
     else
       [ "$own" = none ] || why="$why owner=$own"
       [ "$bh" = "$h" ] || why="$why before!=after"
       kubectl -n "$ns" get secret "$name" -o json | jq -e '.data | has("server.secretkey")' >/dev/null || why="$why no-server.secretkey"
     fi
     if [ -z "$why" ]; then echo "통과  $id ($pol, $own)"; pass=$((pass+1)); else echo "실패  $id:$why"; fail=$((fail+1)); fi
   done <"$D/snap-after.tsv"
   # 쓰는 파드(켜기 전과 같은 ns)의 이름·UID·재시작 합계. 새로 생긴 파드는 따로 적는다.
   # 같은 이름으로 다시 만들어진 파드는 재시작 수가 0이라 UID로만 잡힌다(StatefulSet: pg-1, vmsingle-0 등).
   # set -e가 없으므로 조회·해석 실패를 직접 멈춘다. 빈 목록은 "사라진 것"으로만 보여 판정이 흐려진다
   pods=$(kubectl get pods -A -o json) || { echo "파드 목록을 읽지 못했다"; exit 1; }
   jq -r --argjson ns "$(jq -c '[.[].ns] | unique' "$D/map.json")" \
     '.items[] | select(.metadata.namespace | IN($ns[])) | "\(.metadata.namespace)/\(.metadata.name)\t\(.metadata.uid)\t\([.status.containerStatuses[]?.restartCount] | add // 0)"' \
     <<<"$pods" | LC_ALL=C sort >"$D/restarts-after.tsv" || { echo "파드 목록을 해석하지 못했다"; exit 1; }
   # join 결과: 이름, UID(전), 재시작(전), UID(후), 재시작(후)
   both=$(join -t $'\t' "$D/restarts-before.tsv" "$D/restarts-after.tsv")
   repl=$(awk -F'\t' 'NF && $2 != $4' <<<"$both" | wc -l)
   chg=$(awk -F'\t' 'NF && $2 == $4 && $3 != $5' <<<"$both" | wc -l)
   gone=$(LC_ALL=C comm -23 <(cut -f1 "$D/restarts-before.tsv") <(cut -f1 "$D/restarts-after.tsv") | wc -l)
   new=$(LC_ALL=C comm -13 <(cut -f1 "$D/restarts-before.tsv") <(cut -f1 "$D/restarts-after.tsv") | tr '\n' ' ')
   echo "파드: 다시 만들어진 것(같은 이름, UID 바뀜) $repl, 재시작 수 바뀐 것 $chg, 사라진 것 $gone, 새로 생긴 것: ${new:-없음}"
   n=$(jq length "$D/map.json")
   echo "넘겨받기 ${pass}/${n} 통과, 실패 $fail"
   # Secret 판정과 파드 영향이 둘 다 통과해야 0으로 끝난다
   [ "$pass" -eq "$n" ] && [ "$fail" -eq 0 ] && [ "$repl" -eq 0 ] && [ "$chg" -eq 0 ] && [ "$gone" -eq 0 ]
   EOF
   ```

   판정이 보는 것:

   | 항목 | Owner 전부 | `argocd-secret`(Merge) |
   |---|---|---|
   | UID | before = after(다시 만들지 않음) | 같음 |
   | 소유자 | none → `ExternalSecret/<지도의 es>`, `created-by` 라벨 | none 그대로 |
   | 라벨·주석 | `managed=true`, `data-hash` 주석 | 같음 |
   | 키 | `keys=map` | 두 키 + `server.secretkey`가 남아 있음 |
   | 해시 | after = 기대(VM canary는 before ≠ 기대 → after = 기대, 나머지는 before = after) | before = after = 기대 |
   | ES | `Ready=True`, reason `SecretSynced` | 같음 |

6. 전체: 5)의 확인 블록을 다시 돌린다. Application이 켠 렌더 수(VM 시험 앱 0개: 18개 = root + 17. 2026-12-15 렌더로는 `vm` 22개 = root + 19 + 앱 2)로 모두 `Synced Healthy`, 스위치 값 줄이 빈 출력이다.
7. 지금도 동기화하는지: [rotate.md](rotate.md) 1절 4단계처럼 `argocd-owner`에 `force-sync` 주석을 달고 `refreshTime`이 그 뒤인지 본다.

2026-10-29(그때는 `edge-probe`가 있어 ExternalSecret·Application이 하나씩 더 많다): Store 3개 Ready, ExternalSecret 11개 `SecretSynced`, 넘겨받기 10/10, 파드 재시작 0·새로 생기거나 사라진 파드 0(그때 블록은 UID를 남기지 않아 같은 이름으로 다시 만들어진 StatefulSet 파드는 보지 못했다. 지금 블록은 UID로 본다), Application 19개 Synced/Healthy, 스위치 값 줄 빈 출력, force-sync 11:34:21Z → `refreshTime` 11:34:21Z.

근거(ESO v2.15.0 소스, `externalsecret_controller.go`. 2026-10-29 시험 때의 v2.13.0과 같은 코드다): 소유자 없는 기존 Secret에 `reconcile.external-secrets.io/managed=true` 라벨을 PATCH로 붙이고 다시 돌아와(322~335행), Owner 정책이면 `SetControllerReference`로 ES를 controller 소유자로 넣고(840~842행) data를 ES 키로 통째로 바꿔 쓴다(템플릿 파일 78행. Merge는 두 키만 덮는다). 막히는 경우는 셋이다: 다른 컨트롤러가 이미 controller 소유자, 다른 ExternalSecret이 소유자, `immutable: true`. 손 Secret은 셋 다 아니게 만든다.

**7) 대안(2026-10-29에는 쓰지 않았다).** 설계 부록 1 U40 행의 대안 둘, (가) 넘겨받지 않으면 그 손 Secret을 지운다, (나) root가 진행하지 않으면 필요한 Application만 손으로 sync한다를 관측에 따라 고른다.

| 관측 | 뜻 | 할 것 |
|---|---|---|
| 어떤 파드가 지도에 없는 Secret 이름으로 멈춤 | 지도 누락 | 멈춘다. 내보내기에 그 키가 있으면 손 Secret을 더하고 기록한다. 없으면 ci `external secrets switch`가 놓친 것이라 고친다 |
| ExternalSecret·Store가 생김, 또는 `valuesObject`의 `false`가 사라짐 | 스위치가 라이브에서 전달되지 않음 | 손 sync로는 못 고친다. 멈추고 코드부터 고친다 |
| 자식은 결국 모두 Healthy인데 root `operationState`가 `Failed`(retry 소진)이거나 30분 넘게 `Running` | root 진행만 막힘 | **(나)** root를 다시 sync한다. 막힌 자식만 먼저 적용할 때는 root operation에 `resources`를 준다(아래). 손 sync를 한 사실과 횟수를 기록한다 |
| Store Ready=False | Infisical 쪽(폴더, 부트스트랩 Secret, VM은 차단 해제) | 고치고 계속한다. 넘겨받기와 무관하다 |
| ES가 `SecretSyncedError`("could not set ownerReference", immutable)나 `SecretOwnedByOther`, 또는 5분 넘게 `managed` 라벨 없음 | 넘겨받기 실패 | **(가)** 그 Owner Secret만 지우고 `force-sync`한 뒤 새 UID로 생기는지, 쓰는 파드가 Ready로 남는지 본다(실행 중 파드는 env를 유지한다. 볼륨 파드는 확인하지 않았다). **`argocd-secret`은 지우지 않는다**(서버 키). Merge에서 막히면 두 키만 지운다 |
| ES는 Ready인데 UID가 바뀜 | 누가 지우고 다시 만듦(Argo CD prune 등) | 기록하고 원인을 본다. 파드 영향을 본다 |

(나)의 명령 모양이다. **Argo CD v3.5.5에서 확인하지 않았다.** 쓰기 전에 문서·소스로 확인한다. argocd CLI는 `.tool-versions`에 없어 kubectl로 한다.

```bash
# 진행 중 operation 끝내기(argocd app terminate-op와 같은 효과로 알고 있음, 미확인)
kubectl -n argocd patch application root-<클러스터> --type merge -p '{"status":{"operationState":{"phase":"Terminating"}}}'
# 막힌 자식 Application 하나만 적용하는 root sync
kubectl -n argocd patch application root-<클러스터> --type merge -p \
  '{"operation":{"initiatedBy":{"username":"u40-manual"},"sync":{"revision":"main","resources":[{"group":"argoproj.io","kind":"Application","name":"<자식>","namespace":"argocd"}]}}}'
```

**정리.** 3절 7단계(정리 PR)는 그대로다. 넘겨받은 Secret은 ESO 소유라 따로 지우지 않는다.

- VM 시험: VM을 지우기 전에 `$U40_DIR`의 tsv·지도를 실행 기록으로 옮기고, 그다음 내보내기 파일과 암호문구를 지운다. 외부 자원 정리 순서는 [vm.md](vm.md) 6절 머리다.

**VM 시험: Infisical 차단(VM 클러스터 DNS만).** 실제 장애에는 필요 없다. VM 클러스터의 CoreDNS가 `infisical.com` 존 전체를 NXDOMAIN으로 답하게 한다. k3s v1.36.5의 CoreDNS는 `kube-system/coredns-custom` ConfigMap의 `*.server`를 읽는다(Corefile의 `import /etc/coredns/custom/*.server`, 볼륨 optional). 이름으로 막아 Infisical 앞단(Cloudflare)의 주소가 바뀌거나 공유돼도 새거나 다른 서비스를 같이 막지 않고, sudo도 필요 없다. 새는 길은 클러스터 DNS를 쓰지 않는 것(VM 호스트, `dnsPolicy: Default` 파드)뿐인데 둘 다 Infisical을 부르지 않는다. Corefile에 import 줄이 없으면 이 방법을 쓸 수 없다. 그때 대안은 ESO 부트스트랩 Secret을 켜는 PR 직전까지 넣지 않는 것이고, 네트워크 장애가 아니라 인증 부재라는 차이를 결과에 적는다.

**운영 kubeconfig로 돌리면 운영 ESO 동기화가 멈춘다**(기존 Secret은 유지). 블록 첫 두 줄을 빼지 않는다. 운영에 `coredns-custom`이 없는지는 시험 전후에 읽기만으로 본다: `kubectl --kubeconfig ~/.kube/homelab.yaml --context homelab -n kube-system get configmap coredns-custom`이 NotFound.

순서: 확인 파드 `MODE=open`(기준선. 실패하면 차단 확인이 무의미하므로 멈춘다) → 차단(root apply 전, ESO가 생기기 전이라 이미 맺힌 연결이 없다) → `MODE=blocked`(차단 직후와 5)의 관찰 끝) → 6)의 해제 → `MODE=open`. 켠 뒤 Store Ready 3/3이 해제의 최종 증거다.

차단:

```bash
bash -euo pipefail <<'EOF'
export KUBECONFIG=~/.kube/homelab-vm.yaml
host/verify.sh --cluster vm --identity   # 운영에서 돌면 운영 ESO 동기화가 멈춘다. 이 줄을 빼지 않는다
cf="$(kubectl -n kube-system get configmap coredns -o jsonpath='{.data.Corefile}')"
grep -qF 'import /etc/coredns/custom/*.server' <<<"$cf" || { echo "Corefile이 custom *.server를 읽지 않는다. 이 차단 방법을 쓸 수 없다"; exit 1; }
if kubectl -n kube-system get configmap coredns-custom >/dev/null 2>&1; then echo "coredns-custom이 이미 있다. 덮지 않는다"; exit 1; fi
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata: { name: coredns-custom, namespace: kube-system }
data:
  # U40 시험 동안만. infisical.com과 그 아래 모든 이름을 NXDOMAIN으로 답한다(이 VM 클러스터 DNS만)
  u40-infisical.server: |
    infisical.com:53 {
        errors
        template ANY ANY {
            rcode NXDOMAIN
        }
    }
YAML
kubectl -n kube-system rollout restart deploy/coredns
kubectl -n kube-system rollout status deploy/coredns --timeout=180s
EOF
```

확인 파드: `MODE=open`은 닿아야 통과, `MODE=blocked`는 막혀야 통과다. 같은 파드가 github.com 443을 대조군으로 본다(`github=fail`이면 과차단). bootstrap.md 1절의 확인 파드와 같은 이미지·PSA다. 출력에 비밀은 없다(공개 호스트와 응답 코드).

```bash
MODE=blocked bash -euo pipefail <<'EOF'
export KUBECONFIG=~/.kube/homelab-vm.yaml
host/verify.sh --cluster vm --identity
case "$MODE" in open|blocked) ;; *) echo "MODE는 open 또는 blocked"; exit 1 ;; esac
kubectl create namespace u40-dns-check
trap 'kubectl delete namespace u40-dns-check --wait=false >/dev/null' EXIT
kubectl label namespace u40-dns-check pod-security.kubernetes.io/enforce=restricted >/dev/null
kubectl -n u40-dns-check apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata: { name: probe }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: probe
      image: docker.io/nicolaka/netshoot:v0.17@sha256:7c6d613e96cbd29bc74f2d1d35035eeb2ec5e7b1cfbbc3277bd697bc3db7b40a
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      command: [sh, -c]
      args:
        - |
          r=$(dig +time=3 +tries=1 app.infisical.com | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -n 1)
          h=$(curl -s -m 10 -o /dev/null -w '%{http_code}' https://app.infisical.com/); rc=$?
          # nc는 성공 문구를 stderr로 낸다. 버리지 않으면 kubectl logs에 섞여 아래 판정이 어긋난다(2026-10-29 첫 시도)
          nc -z -w 3 github.com 443 >/dev/null 2>&1 && g=ok || g=fail
          echo "dns=${r:-none} http=$h rc=$rc github=$g"
YAML
kubectl -n u40-dns-check wait --for=jsonpath='{.status.phase}'=Succeeded pod/probe --timeout=120s
line="$(kubectl -n u40-dns-check logs probe)"
case "$MODE:$line" in
  "blocked:dns=NXDOMAIN http=000 rc=6 github=ok") echo "차단 확인: $line" ;;
  open:dns=NOERROR\ http=[1-5][0-9][0-9]\ rc=0\ github=ok) echo "열림 확인: $line" ;;
  *) echo "기대와 다르다($MODE): $line"; exit 1 ;;
esac
EOF
```

2026-10-29: 기준선 "열림 확인: dns=NOERROR http=200 rc=0 github=ok", 차단 직후와 관찰 끝 "차단 확인: dns=NXDOMAIN http=000 rc=6 github=ok", 해제 뒤 "열림 확인: dns=NOERROR http=200 rc=0 github=ok".

해제:

```bash
bash -euo pipefail <<'EOF'
export KUBECONFIG=~/.kube/homelab-vm.yaml
host/verify.sh --cluster vm --identity
kubectl -n kube-system delete configmap coredns-custom
kubectl -n kube-system rollout restart deploy/coredns
kubectl -n kube-system rollout status deploy/coredns --timeout=180s
kubectl -n kube-system get pods -l k8s-app=kube-dns
EOF
```

**해제 뒤 coredns 파드가 하나로 안정될 때까지 기다린 뒤 `MODE=open`을 돌린다.** 마지막 줄이 Running 하나이고 Terminating이 없으며, 잠시 뒤 다시 봐도 같은 파드여야 한다. 2026-10-29에는 `rollout status`가 끝난 직후의 첫 `MODE=open`이 `dns=none`이었다. coredns가 한 번 더 교체되는 중이었고 15초 뒤에는 `NOERROR`였다. k3s가 coredns 매니페스트를 다시 적용해 두 번째 rollout이 생긴 것으로 보지만 확인하지 못했다(추측). `dns=none`이면 기다렸다 다시 돌린다.

## 4. T20 삭제 원장 (`homelab-bot`)

봇 기억 삭제 원장의 복구 분기다. 결정은 설계 F D-12 "T20 후속"(사용자 2026-11-02)과 원장 계약 v1, 배치는 설계 C.5.5·C.8이다. **기본은 멈춤·경보다.** 원장이 없거나 어긋나면 봇은 빈 원장으로 열지 않고 기억 경로만 닫는다(Ready는 유지해 경보·webhook 수신은 계속). 빈 원장을 새로 받아들이는 길은 4.2 하나이고 사람이 정한다.

| 무엇 | 값 |
|---|---|
| 호스트 | SSD `LABEL=bulk-ssd`(ext4) → `/mnt/bulk`(fstab `nofail`). 원장 `/mnt/bulk/homelab-bot/deletion-ledger`(65532:65532 0750), `deletions.jsonl`·`ledger.json`(0600). `sudo host/install.sh --cluster prod --bulk-ssd`만 첫 초기화를 한다 |
| 클러스터 | StorageClass `local-ledger`·PV `homelab-bot-deletion-ledger`(local, Retain, 노드 고정, `platform/bot-slot`) → PVC `app-homelab-bot/deletion-ledger`(`data/homelab-bot`) → 게시 서버 컨테이너 `/var/lib/homelab-bot/ledger` |
| DB | 표 `deletion_ledger_generation`(봇 DB, 행 하나). 표식 `ledger.json`의 `generation`과 대조한다 |
| 경보(vmalert `bot.yaml`) | `HomelabBotLedgerDiskNotMounted`·`HomelabBotLedgerDiskReadOnly`(SSD), `HomelabBotLedgerFailed`(failed·fenced 5분, 열기 실패도 failed), `HomelabBotLedgerNotReady`(closed·degraded 30분), `HomelabBotMemoryDeletionStuck`(삭제 대기 30분) |

- 원장 내용(기억 ID·시각)과 디스크 UUID·시리얼은 출력·공개 기록에 옮기지 않는다. 아래 확인은 개수·모드·상태만 본다.
- `mkfs`·`rm`처럼 지우는 명령은 사람이 대상을 확인한 뒤 친다(블록마다 표시). 에이전트는 실행하지 않는다.
- 원장 파일·표식을 손으로 고치거나 만들지 않는다(4.4의 빈 파일 하나 지우기만 예외). 권한을 고치려고 chown·chmod하지 않는다. 원인(예: 파드 fsGroup)을 모른 채 고치면 같은 사고를 덮는다.
- **VM:** VM은 운영 SSD 대신 VM 안 가상 둘째 디스크(ext4 라벨 `vm-bulk`)를 같은 `/mnt/bulk`에 마운트하고, 운영과 같은 `sudo host/install.sh --cluster vm --bulk-ssd`로 원장을 초기화한다([vm.md](vm.md) 2절). StorageClass·PV·PVC 모양과 원장 경로는 운영과 같고 PV 노드만 `vm-node`다(`values-vm.yaml` `deletionLedger`). 원장 PV가 있으므로 원장 경보도 VM 안 `/mnt/bulk`를 본다. 한계: 그 디스크는 호스트 디스크 위 파일이라 호스트와 원장 디스크를 함께 잃는 경우(4.2)는 VM에서 시험하지 못한다. VM 원장은 시험용이고 VM과 함께 지운다(vm.md 6절).

### 4.1 빈 호스트 복구에서 SSD가 살아 있을 때

1. **복구 PR에 봇 멈춤.** 3절 1단계의 복구 PR에 `apps/homelab-bot/values.yaml`의 `suspended: true`를 넣는다. root apply 뒤 원장을 확인하기 전에 봇이 원장을 열지 않게 한다.
2. **SSD 다시 마운트(포맷 없이).** host 단계에서 사람이 돌린다. bootstrap.md 1절 사슬에 이미 있다.

   ```bash
   lsblk -o NAME,SIZE,FSTYPE,LABEL,MOUNTPOINTS          # 라벨 bulk-ssd인 ext4가 하나인지 눈으로 본다
   sudo host/install.sh --cluster prod --bulk-ssd
   sudo -v && host/verify.sh --cluster prod             # 삭제 원장 SSD 항목이 모두 ok
   ```

   - 출력에 "원장이 이미 있다. 내용을 그대로 둔다"가 나와야 한다. 새 호스트에서 장치 번호가 바뀌어도 라벨로 찾는다.
   - **"첫 초기화"가 나오면 봇을 재개하지 않는다.** 살아 있어야 할 원장 디렉터리가 비어 있었다는 뜻이다(다른 디스크·잘못된 장치). 복구한 DB에 원장 세대 행이 없을 때(봇이 원장을 연 적이 없음, 4.4 1의 조회)만 정상으로 보고 4단계로 간다. 행이 있으면 4.2의 판단으로 간다. 새로 생긴 빈 원장은 그대로 둔다.
   - 설치기가 멈추면(라벨 장치 0개·2개, ext4 아님, 루트 쪽 `/mnt/bulk` 잔여물, 원장 일부 없음) 그 메시지대로 사람이 확인한다. `mkfs`·`tune2fs -L`·`wipefs`는 치지 않는다. 원장 일부 없음은 4.4다.
3. **클러스터 객체.** root apply 뒤 Argo CD가 StorageClass·PV(`bot-slot`)와 PVC(`homelab-bot-data`)를 다시 만든다. Kubernetes UID는 새것이고 원장 경로는 같다. PV의 노드 고정 값은 `values-prod.yaml`의 `deletionLedger.nodeName`(= `host/clusters/prod.env`의 `NODE_NAME`, ci가 대조)이라 k3s 노드 이름이 이 값이어야 봇 파드가 스케줄된다.

   ```bash
   kubectl get sc local-ledger
   kubectl get pv homelab-bot-deletion-ledger -o jsonpath='{.spec.local.path} {.spec.claimRef.namespace}/{.spec.claimRef.name} {.status.phase}{"\n"}'
   kubectl -n app-homelab-bot get pvc deletion-ledger
   ```

   경로가 `/mnt/bulk/homelab-bot/deletion-ledger`, claimRef가 `app-homelab-bot/deletion-ledger`여야 한다. PVC는 `volumeName`으로 이 PV를 직접 고르므로 봇이 멈춰 있어도 `Bound`가 되는 것으로 안다(실측 전). 다른 PV에 묶였거나 `Lost`면 멈춘다.
4. **DB 복구 확인 뒤 봇 재개.** 3절 4단계(Cluster healthy, 표식 행)가 끝나면 **먼저 5.1 B로 SSD에 남은 현관 원문을 되살린다.** 설치 사슬이 만든 주 폴더는 비어 있어, 그대로 재개하면 처리 중이던 부탁에 원문이 없다고 답한다. 그 뒤 `suspended` 줄을 지우는 PR을 올린다. 봇은 기동 장벽에서 SSD 원장을 R2에서 돌아온 DB에 다시 적용한다. 원장 세대가 복구한 DB의 행과 다르면 봇이 원장을 열지 않는다(2.1 "원장 세대"). R08 연결은 timeline이 올라가 봇이 스스로 모두 닫는다. owner가 다시 연결한다(2.1 "R08 복원 세대").
5. **재개 확인.** 2.1의 재개 확인 블록(원장 `ready`, 삭제 대기 0)이 통과해야 복구 완료다. 원장 파일을 R2 DB 백업으로 대체하지 않는다.

### 4.2 SSD를 잃었을 때 (받아들인 위험)

호스트 본체와 함께, 또는 SSD만 고장 나 원장을 되살릴 수 없을 때다. 원장 사본은 따로 없다(사용자 결정 2026-11-02). R2에서 돌아온 DB에는 그 뒤 지운 기억 행이 있을 수 있고, 새 원장에는 그 삭제가 없어 **지운 기억이 되살아날 수 있다.** 사용자가 받아들인 위험이다. 그래도 조용히 넘어가지 않는다.

- **증상:** `install.sh --bulk-ssd`가 라벨 장치 0개로 멈춤, `HomelabBotLedgerDiskNotMounted`, 봇 원장 `failed`(사유 `missing`).
- **기본은 그대로 멈춤·경보다.** 봇은 Ready이고 기억 경로만 닫혀 있다. 빈 원장을 만들어 경보를 끄지 않는다.

1. **판단(사람, 사용자 승인).** 같은 SSD를 다른 포트·기기에서 라벨로 읽을 수 없는지 확인한다. 되살릴 수 있으면 4.1로 간다. 되살릴 수 없으면 사용자에게 "새 원장 세대를 시작하고, 그 전 삭제는 되살아날 수 있다"를 확인받고 approvals.md에 남긴다(날짜, 잃은 이유, 사용자 결정).
2. **봇 멈춤 PR:** `apps/homelab-bot/values.yaml`에 `suspended: true`.
3. **새 SSD 준비(파괴 명령, 사람).** 새 장치를 ext4 + 라벨 `bulk-ssd`로 만든다. 대상 장치를 눈으로 확인한다. 루트 LV가 있는 디스크를 고르지 않는다.

   ```bash
   lsblk -o NAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINTS
   # 파괴 명령: 그 파티션의 데이터를 모두 지운다. <새 파티션>은 위에서 확인한 이름
   sudo mkfs.ext4 -L bulk-ssd /dev/<새 파티션>
   ```

4. **새 원장 초기화:** `sudo host/install.sh --cluster prod --bulk-ssd`. 빈 디렉터리라 빈 `deletions.jsonl`과 새 `ledger.json`을 만들고 "첫 초기화: … generation `<값>`"을 낸다. 이 `<값>`을 다음 단계에 쓴다. 현관(`cluster.olive.frontDoor`)이 켜져 있으면 이어서 `sudo host/install.sh --cluster prod --front-raw`를 돌린다. 새 SSD에 원문 사본 폴더가 없으면 봇 파드가 마운트에서 멈춘다. 그다음 `sudo -v && host/verify.sh --cluster prod`.
5. **새 세대 수용 PR(한시).** 같은 PR에서 `suspended` 줄을 지우고 `env`에 `MEMORY_LEDGER_ACCEPT_GENERATION: "<값>"`을 넣는다. 봇은 이 값이 SSD 표식과 같을 때만 DB의 세대 행을 바꾸고 감사 `memory_ledger_generation_accepted`를 남긴다. 다르면 `generation_accept_mismatch`로 열지 않는다. 병합 뒤 2.1의 재개 확인 블록으로 `ready`를 본다.
6. **해제 PR:** `MEMORY_LEDGER_ACCEPT_GENERATION` 줄을 지운다. 운영 값은 평소 이 키가 없는 상태다. 남겨 두면 다음 세대 변경 때 옛 값과 달라 열기가 거부되고, 언제 무엇을 받아들였는지가 값 파일에 남아 헷갈린다.
7. **기록:** approvals.md에 새 세대 시작 시각과 "그 전 삭제는 DB 복원 때 되살아날 수 있음"을 남긴다. 되살아난 기억을 찾았으면 다시 지운다(새 원장에 기록된다).

### 4.3 PVC만 지워졌을 때

PVC `deletion-ledger`만 지워지고 PV·SSD·원장은 그대로인 경우다. PV는 Retain이라 `Released`로 남고 옛 PVC의 UID를 claimRef에 쥐고 있다. Argo CD가 같은 이름의 새 PVC를 만들지만 PV가 옛 UID를 쥐고 있어 새 PVC는 Pending이다. Argo CD는 claimRef의 UID를 고치지 않는다(원하는 상태에 UID가 없다). 원장 파일은 지워지지 않았다.

1. **확인(읽기만).** PV가 봇 PVC 자리였고 지금 이 PV를 쓰는 파드가 없는지 본다.

   ```bash
   bash -euo pipefail <<'EOF'
   PV=homelab-bot-deletion-ledger
   phase=$(kubectl get pv $PV -o jsonpath='{.status.phase}')
   ref=$(kubectl get pv $PV -o jsonpath='{.spec.claimRef.namespace}/{.spec.claimRef.name}')
   old=$(kubectl get pv $PV -o jsonpath='{.spec.claimRef.uid}')
   new=$(kubectl -n app-homelab-bot get pvc deletion-ledger -o jsonpath='{.metadata.uid} {.status.phase}')
   echo "PV $phase, claimRef $ref uid $old / 새 PVC $new"
   [ "$phase" = Released ] || { echo "PV가 Released가 아니다. 이 절이 아니다" >&2; exit 1; }
   [ "$ref" = app-homelab-bot/deletion-ledger ] || { echo "claimRef가 봇 PVC가 아니다. 멈춘다" >&2; exit 1; }
   [ "$old" != "${new%% *}" ] || { echo "PV가 이미 새 PVC를 가리킨다" >&2; exit 1; }
   # 이 이름의 PVC를 쓰는 파드. 새 봇 파드는 PVC가 묶이지 않아 노드 없이 Pending이어야 한다
   kubectl get pods -A -o json | jq -r '.items[] | select(any(.spec.volumes[]?; .persistentVolumeClaim.claimName == "deletion-ledger"))
     | "\(.metadata.namespace)/\(.metadata.name) \(.status.phase) node=\(.spec.nodeName // "-")"'
   EOF
   ```

   나온 파드가 모두 `app-homelab-bot`의 `Pending node=-`이어야 한다. Running이거나 노드가 있는 파드가 있으면 멈추고 무엇인지 본다. 같은 경로를 다른 PV로 붙인 것이 있는지도 본다(`kubectl get pv -o custom-columns=NAME:.metadata.name,PATH:.spec.local.path`).
2. **다시 묶기(사람, 클러스터 쓰기).** 다른 소비자가 없음을 확인한 사람이 claimRef의 UID만 지운다. `test`가 하나라도 어긋나면 아무것도 바꾸지 않는다. `<옛 uid>`는 1의 출력이다.

   ```bash
   kubectl patch pv homelab-bot-deletion-ledger --type json -p '[
     {"op":"test","path":"/spec/claimRef/namespace","value":"app-homelab-bot"},
     {"op":"test","path":"/spec/claimRef/name","value":"deletion-ledger"},
     {"op":"test","path":"/spec/claimRef/uid","value":"<옛 uid>"},
     {"op":"remove","path":"/spec/claimRef/uid"}]'
   ```

   PV를 지우고 다시 만들거나 claimRef를 다른 PVC로 바꾸지 않는다. PV 컨트롤러가 이름·ns가 같은 새 PVC에 묶는다(PV·PVC `Bound`). 그다음 봇 파드가 뜬다.
3. **확인:** `sudo -v && host/verify.sh --cluster prod`, 그리고 2.1의 재개 확인 블록.

### 4.4 첫 초기화가 끊겨 `deletions.jsonl`만 남았을 때

`install.sh --bulk-ssd`의 첫 초기화는 빈 `deletions.jsonl`을 먼저, `ledger.json`(표식)을 마지막에 만든다. 그 사이에 끊기면 표식 없는 빈 원장 파일만 남고, 다음 실행은 "비어 있지 않은데 ledger.json이 없다"로 멈춘다. 봇도 표식이 없으면 열지 않는다(`missing`). 그래서 그 파일에 기록이 들어간 적이 없다.

1. **첫 초기화 끊김인지 확인(읽기만).** 디렉터리에 `deletions.jsonl` 하나만 있고 0바이트이며, 봇 DB에 원장 세대 행이 없어야 한다. 행이 있으면 이 원장이 한 번은 열렸던 것이라 이 절이 아니다(표식 유실, 4.5). `deletions.jsonl` 말고 다른 항목(링크 등)이 있어도 이 절이 아니다(4.5).

   ```bash
   sudo find /mnt/bulk/homelab-bot/deletion-ledger -mindepth 1 -maxdepth 1 -printf '%f %s %u:%g %m\n'
   # 기대: deletions.jsonl 0 65532:65532 600 한 줄
   PRIMARY=$(kubectl -n database get cluster pg -o jsonpath='{.status.currentPrimary}')
   kubectl -n database exec "$PRIMARY" -c postgres -- psql -U postgres -d homelab-bot -v ON_ERROR_STOP=1 -tAc \
     "select to_regclass('public.deletion_ledger_generation') is not null"
   # t면 이어서 본다. 0이어야 한다
   kubectl -n database exec "$PRIMARY" -c postgres -- psql -U postgres -d homelab-bot -v ON_ERROR_STOP=1 -tAc \
     "select count(*) from public.deletion_ledger_generation"
   ```

2. **빈 파일 지우고 다시 초기화(파괴 명령, 사람).** 1이 모두 맞을 때만. 파일이 비어 있지 않으면 `rm`까지 가지 않는다.

   ```bash
   f=/mnt/bulk/homelab-bot/deletion-ledger/deletions.jsonl
   sudo test -f "$f" && ! sudo test -s "$f" && sudo rm -- "$f"     # 0바이트 일반 파일일 때만 지운다
   sudo host/install.sh --cluster prod --bulk-ssd                  # 빈 디렉터리라 원장과 표식을 함께 새로 만든다
   sudo -v && host/verify.sh --cluster prod
   ```

   봇이 이미 원장을 붙인 채 떠 있으면(`failed`, 사유 `missing`) 60초 안에 다시 열어 `ready`가 된다. 2.1의 재개 확인 블록으로 본다.

### 4.5 그 밖의 원장 손상

표식만 없음(DB에 세대 행이 있음), 표식 형식·버전이 틀림(`marker_invalid`·`marker_version`), 소유·모드가 다름(`owner_mismatch`·`permissions_too_open`), 마지막 줄이 아닌 곳이 깨짐(`corrupt`), 세대가 DB와 다름(`generation_mismatch`)은 정해진 손 복구가 없다. 봇과 설치기는 멈춘 채로 둔다. 4.4 1의 `find` 출력(이름·크기·소유·모드)과 봇 로그의 `deletion_ledger_<사유>`·stage·errno를 모아 사람이 원인을 판단한다. 원장 내용은 옮기지 않는다. 원장을 버리고 새로 시작하는 것은 4.2와 같은 사용자 결정이다.

설치기가 첫 초기화 중 "이 설치기가 만들지 않은 항목이 있다" 또는 "방금 만든 일반 파일이 아니다"로 멈췄으면, 빈 디렉터리를 본 뒤 그 이름을 봇 uid(디렉터리 소유자)가 만든 것이다. 봇 컨테이너 침해를 의심한다. 링크와 그 대상을 지우거나 고치지 않고, 봇을 멈춘 뒤(2절 3단계의 `suspended: true` PR) 4.4 1의 `find` 출력과 `sudo readlink`로 무엇을 가리키는지 기록해 사람이 판단한다. 같은 멈춤이 현관 원문 폴더(`--front-raw`)에서 나와도 같다.

## 5. 현관 원문 보관소 (`homelab-bot`)

현관이 받은 말의 원문은 DB가 아니라 주 폴더(루트 디스크 `/var/lib/homelab-bot/front-raw`)와 사본 폴더(SSD `/mnt/bulk/homelab-bot/front-raw-copy`)에만 있고, 파일마다 머리에 받은 시각과 절대 만료(받은 때 + 168시간)를 들고 있다(올리브 D-201·D-22, 봇 `src/front-raw-store.ts`). 운영과 시험 클러스터에 같은 경로로 있다(`platform/root/values-<클러스터>.yaml` `cluster.frontRaw`).

**경보를 받고 왔으면 디스크를 잃은 것부터 확인한다.** 두 디스크가 멀쩡한데 지우기가 밀리거나 실패한 경보면 아래 복원과 폴더 다시 만들기를 하지 않는다. 경보 본문의 로그 단계를 보고, 그 폴더가 마운트돼 있는지와 권한을 확인한다.

- **루트 디스크(주 폴더)를 잃었을 때:** 5.1대로 봇을 멈추고 SSD 사본의 원문 파일을 주 폴더로 복사한다. 폴더를 다시 만들어도 사본은 남는다. **복사하기 전에 봇을 띄우지 않는다**(5.1 B의 첫 기동만 예외다).
- **두 디스크를 함께 잃으면** 되살릴 사본이 없어 처리 중이던 원문도 잃는다(D-201에서 받아들인 대가). VM은 두 디스크가 같은 호스트 디스크 위 파일이라 이 경우를 시험하지 못한다(D-235).
- 원문 파일 이름·내용을 출력하거나 기록에 옮기지 않는다. 확인은 개수와 머리의 시각만 본다.

### 5.1 주 폴더를 잃었을 때 SSD 사본으로 되살리기

**이 차례는 아직 실제로 해 본 적이 없다.** 4번의 복사 블록은 임시 폴더의 가짜 파일로만 돌려 봤고(`sudo` 없이), 만료와 잊기는 봇 시험(`test/front-forget-runner.test.ts` "주 폴더를 잃은 날")으로만 봤다. 시험 클러스터에서 한 바퀴 도는 법은 [vm.md](vm.md) 5.1절이다. 하다가 다른 것을 보면 멈추고 이 절을 먼저 고친다.

**봇을 멈춘 채 사본의 원문 파일을 모두 복사한다. 만료와 잊기는 셸이 고르지 않고 봇이 뜰 때 판정한다.** 셸로 고르면 봇과 판정이 갈라진다. 되살아나는 것은 처리 중이던 부탁의 원문과, 새 말에 붙는 최근 앞말이다.

**먼저 고른다.**

- **잃은 지 7일이 지났으면 복사(4번)를 건너뛴다.** 원문은 받은 때부터 168시간만 두므로 되살릴 것이 없다.
- **두 디스크를 함께 잃었으면 복사할 사본이 없다.** 4번을 건너뛰고 폴더만 다시 만든다. SSD는 4.2를 먼저 한다.
- **DB는 멀쩡하고 주 폴더만 잃었으면 A다.**
- **DB도 R2에서 되돌렸으면 B의 표를 먼저 본다.** 루트 디스크를 통째로 잃은 날이 이쪽이다. DB만 되돌렸고 주 폴더가 멀쩡하면 이 절을 하지 않는다.

**A. 주 폴더만 잃었을 때**

명령은 저장소 루트에서 친다. 시험 클러스터면 `prod`를 `vm`으로, `homelab.yaml`을 `homelab-vm.yaml`로 바꾼다.

1. **봇을 멈춘다 [쓰기]:** `apps/homelab-bot/values.yaml`에 `suspended: true`를 넣는 PR을 병합한다. 그 파일 머리의 주석이 말하는 경보 제외는 몇 시간 안의 멈춤이라 넣지 않는다. 시험 클러스터는 이 파일 대신 `platform/root/values-vm.yaml`의 `cluster.restore.suspendedApps`에 `homelab-bot`을 넣는다(앞의 파일은 운영도 읽는다). **폴더 만들기(3번)보다 먼저 한다.** 빈 폴더로 봇이 뜨면 처리 중이던 부탁에 원문이 없다고 답해 버린다. 멈춘 동안 봇은 답하지 않고 `TargetDown`(`bot-slot`) 경보가 운다.
2. **멈춘 것을 본다 [읽기].** "통과"가 나와야 다음으로 간다.

   ```bash
   ( set -euo pipefail
     export KUBECONFIG=~/.kube/homelab.yaml
     kubectl config current-context
     r=$(kubectl -n app-homelab-bot get deploy homelab-bot -o jsonpath='{.spec.replicas}')
     pods=$(kubectl -n app-homelab-bot get pods -l homelab.ukyi.app/app=homelab-bot --field-selector=status.phase!=Succeeded,status.phase!=Failed -o name)
     if [ "$r" != 0 ] || [ -n "$pods" ]; then echo "멈춤: 봇이 아직 떠 있다(replicas $r). PR이 반영된 뒤 다시 본다" >&2; exit 1; fi
     echo "통과: 봇이 멈춰 있다" )
   ```

3. **폴더와 새 표식을 만든다 [사람 sudo] [쓰기].**

   ```bash
   sudo host/install.sh --cluster prod --front-raw
   ```

   - **성공:** 주 폴더에 "첫 초기화(primary)", 사본에 "copy 폴더가 이미 있다. 내용을 그대로 둔다"가 나온다. 빈 호스트를 다시 깔 때는 [bootstrap.md](bootstrap.md) 1절 사슬이 이미 만들었으므로 주 폴더도 "이미 있다"이고 다른 항목이 0개다.
   - **"첫 초기화(copy)"가 나오면 복사하지 않는다.** 사본 폴더가 비어 있었다는 뜻이다. 다른 디스크가 붙었는지 먼저 본다.
   - 설치기가 멈추면 그 메시지대로 사람이 확인한다. 남은 폴더를 지우거나 권한을 고치지 않는다.
4. **사본을 복사하고 대조한다 [사람 sudo] [쓰기].** 이름이 UUIDv4인 파일만 옮긴다. 표식(`front-raw.json`)과 시각 하한(`front-raw-clock.json`), 임시 파일은 옮기지 않는다. 사본은 읽기만 한다. 파일 이름은 출력하지 않는다.

   ```bash
   sudo bash -euo pipefail -s -- prod <<'EOF'
   . "host/clusters/$1.env"
   P="$FRONT_RAW_HOST_DIR"; C="$BULK_MOUNT/homelab-bot/front-raw-copy"
   stop() { echo "멈춤: $1" >&2; exit 1; }
   mountpoint -q "$BULK_MOUNT" || stop "$BULK_MOUNT 가 마운트돼 있지 않다"
   # 방향이 바뀌면 새 폴더로 사본을 덮는다. 표식의 역할로 막는다
   grep -q '"role":"primary"' "$P/front-raw.json" || stop "주 폴더의 표식이 없거나 역할이 다르다. 3번을 먼저 한다"
   grep -q '"role":"copy"' "$C/front-raw.json" || stop "사본 폴더의 표식이 없거나 역할이 다르다"
   [ "$(stat -c %d "$P")" != "$(stat -c %d "$C")" ] || stop "두 폴더가 같은 장치다"
   # 봇과 정리 작업이 여는 동안 쥐는 폴더 잠금이다. 이 블록이 끝날 때까지 쥔다
   exec 8<"$P" 9<"$C"
   { flock -n 8 && flock -n 9; } || stop "봇이나 정리 작업, 또는 앞서 끊긴 이 블록이 폴더를 쥐고 있다. 2번을 다시 보고 1분 뒤 다시 돌린다"
   raws() { find "$C" -maxdepth 1 -type f -regextype posix-extended \
     -regex '.*/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}' "$@"; }
   n=$(raws -printf . | wc -c)
   [ "$n" -gt 0 ] || stop "사본에 원문 파일이 없다. 되살릴 것이 없다"
   # cp의 오류에는 파일 이름이 들어 있어 가린다. --remove-destination: 같은 이름의 링크를 따라가 쓰지 않는다
   raws -exec cp -p --remove-destination -t "$P" -- {} + 2>&1 | sed -E 's/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/<원문>/g' >&2 \
     || stop "복사하지 못한 파일이 있다. 까닭을 고치고 이 블록을 다시 돌린다"
   sync -f "$P"
   seen=0; bad=0
   while IFS= read -r -d '' f; do
     g="$P/${f##*/}"; seen=$((seen + 1))
     a=$(stat -c '%u:%g %a %Y' -- "$f" 2>/dev/null) || a=   # stat의 오류에도 파일 이름이 들어 있다
     cmp -s -- "$f" "$g" 2>/dev/null && [ -n "$a" ] && [ "$a" = "$(stat -c '%u:%g %a %Y' -- "$g" 2>/dev/null)" ] || bad=$((bad + 1))
   done < <(raws -print0)
   [ "$seen" = "$n" ] && [ "$bad" = 0 ] || stop "대조 어긋남 ${bad}개(처음 ${n}개, 대조 ${seen}개). 봇을 켜지 말고 이 블록을 다시 돌린다"
   echo "통과: 원문 파일 ${n}개, 대조 어긋남 0개"
   EOF
   ```

   - **성공:** "통과: 원문 파일 N개, 대조 어긋남 0개".
   - **"멈춤"이거나 중간에 끊겼으면 봇을 켜지 않는다.** 까닭을 고치고 블록을 다시 돌린다. 이미 있는 파일은 새로 덮으므로 몇 번 돌려도 같다. "되살릴 것이 없다"면 복사 없이 5번으로 간다.
5. **봇을 다시 켠다 [쓰기]:** 1번에서 넣은 값을 빼는 PR을 병합한다.
6. **보관소가 열렸는지 본다 [읽기].**

   ```bash
   ( set -euo pipefail
     export KUBECONFIG=~/.kube/homelab.yaml
     kubectl config current-context
     logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot)"
     grep -E '"event":"(front_raw_ready|front_raw_purged|front_raw_alert|front_forget_reapplied|front_forget_reapply_failed|front_forget_failed)"' <<<"$logs" )
   ```

   - **성공:** `front_raw_ready`의 마지막 줄이 `"ready":true`다. 봇은 두 폴더를 끝까지 정리한 뒤에만 이 줄을 낸다. `front_raw_purged`는 만료된 것을 지웠을 때만 나온다. `frontForget`이 켜져 있으면 `front_forget_reapplied`의 `"left":0`도 본다.
   - **멈출 때:** `front_raw_alert`가 1분마다 이어지면 1번으로 봇을 다시 멈추고 그 `reason`과 `stage`를 관리자에게 알린다.

**B. DB도 R2에서 되돌렸을 때**

**DB를 되돌리면 잊은 말의 기록도 되돌아간다.** 원장을 다시 적용하기 전에 원문을 복사하면 잊은 말이 나갈 수 있어, "잊어 줘"(`frontForget`)를 켠 적이 있는지부터 본다 [읽기]. 시험 클러스터면 두 줄의 `values-prod.yaml`을 `values-vm.yaml`로 바꾼다.

```bash
git fetch -q origin main
git show origin/main:platform/root/values-prod.yaml | yq '.cluster.olive.frontForget'
git log origin/main --format='%h %cI %s' -G'frontForget: true' -- platform/root/values-prod.yaml   # 켜고 끈 커밋. 맨 위가 마지막이다
```

| 지금 값 | 켠 적 | 할 일 |
|---|---|---|
| `false` | 없음(`git log`가 비었다) | A의 차례. 원장에 원문을 잊은 기록이 없다 |
| `true` | 있음 | 아래의 첫 기동을 먼저 한다 |
| `false` | 있음, 끄고 봇을 다시 띄운 지 8일이 안 됐거나 그때를 모름 | **복사하지 않는다.** 꺼진 봇은 원장을 원문에 적용하지 않아 잊은 말이 되살아난다. A의 4번만 건너뛴다 |
| `false` | 있음, 끄고 봇을 다시 띄운 지 8일이 지남 | A의 차례. 그때 잊은 말은 모두 만료됐다 |

- **빈 호스트 복구(3절)와 함께 할 때:** A의 1번은 3절 1단계의 복구 PR이, 3번은 bootstrap.md 1절 사슬이 이미 했다. DB 복구를 확인한 뒤(4.1의 4단계) 봇을 재개하기 전에 A의 2번과 4번을 한다. A의 5번이 4.1의 재개 PR이다.
- **올리브 장부를 새로 만드는 일([olive-ledger.md](olive-ledger.md))은 이 절 뒤에 한다.** 먼저 하면 올리브가 새 부탁을 받는 동안 봇을 다시 멈추게 된다.

**첫 기동(`frontForget`이 `true`일 때만):**

1. A의 1~3번까지 한다. 복사는 아직 하지 않는다.
2. **봇을 한 번 띄운다 [쓰기]:** 멈춤을 빼는 PR을 병합한다. 주 폴더가 비어 있어 잊은 말이 나갈 수 없고, 그동안 봇이 원장을 DB와 사본에 적용한다. 처리 중이던 부탁에는 원문이 없다고 답할 수 있다.
3. **적용이 끝났는지 본다 [읽기]:** 2.1의 재개 확인 블록이 통과하고, A의 6번 블록에서 `front_raw_ready`가 `"ready":true`, `front_forget_reapplied`가 `"left":0`이어야 한다. `left`가 0이 아니거나 `front_forget_reapply_failed`가 나오면 **복사하지 않고** 관리자에게 알린다.
4. 봇을 다시 멈추고(A의 1~2번) A의 4~6번을 한다.
