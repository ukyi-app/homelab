# 회전: 자격과 비밀번호 바꾸기 (초안)

자격·비밀번호를 바꾸는 순서다. 근거는 설계 [C.6.5](../plans/2026-10-17-homelab-rebuild/platform/design.md)(값 변경과 비밀번호 회전)다. T09가 초안을 만들었고, 각 자격을 만드는 티켓이 자기 절을 채운다(4절).

- 값은 출력하지 않는다. 확인은 응답 코드, 키 이름, 해시 앞부분으로만 한다.
- 외부 변경(발급, 폐기, Infisical 값 교체)은 [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 줄로 남긴다.
- 발급 화면의 경로나 범위 같은 세부는 저장소 밖 작업 기록에 둔다(D-23).
- 실행하다 이 문서와 다르게 한 것이 있으면 이 문서를 먼저 고친다.
- 값이 커밋이나 PR에 들어가서 바꾸는 것이면 [secret-in-git.md](secret-in-git.md)의 차례를 따른다. 그때는 옛 값을 `_PREVIOUS`로 남기지 않는다.

## 0. 공통 규칙

- 네 단계는 원자적이지 않다: Infisical 원본 변경 → Kubernetes Secret 갱신 → 실제 자격 적용 → 쓰는 쪽이 새 자격 사용. 환경변수는 파드를 다시 만들어야 바뀐다.
- Infisical Free에는 버전 이력이 없다. 덮어쓸 값은 `<KEY>_PREVIOUS`로 남겼다가 새 값을 확인한 뒤 지운다.
  예외: Secret Sync가 내보내는 프로젝트(`homelab-ci-merge`)에는 `_PREVIOUS`를 만들지 않는다. Sync가 프로젝트의 키를 그대로 GitHub environment에 복제해, 옛 키가 두 번째 environment secret이 되고 T10 guard(secret 이름 집합 `[]` 또는 `[HOMELAB_MERGE_KEY]`)가 실패한다. 옛 App 키는 GitHub App 쪽에 남아 있어 Infisical 사본이 필요 없다.
- 즉시 동기화는 annotation으로 한다. `refreshInterval`(1h)을 기다리지 않는다.

  ```bash
  kubectl -n <ns> annotate externalsecret <이름> force-sync="$(date +%s)" --overwrite
  ```

- 자동 재시작 컨트롤러는 두지 않는다. 재시작은 순서의 한 단계로 명시한다.
- 필수 키가 빠지면 ExternalSecret이 `SecretSyncedError`로 멈추고 Secret은 바뀌지 않는다. 잘못된 값이 적용되지 않는다(시나리오 6). 키는 있는데 값이 틀린 경우는 다르다. ESO는 그 값을 그대로 옮기고 `SecretSynced`가 된다. 그래서 절마다 새 값을 실제로 쓰는지를 따로 확인한다.

## 1. ESO 부트스트랩 자격 (연 1회)

`eso-homelab`(VM은 `eso-homelab-dev`)의 Universal Auth client secret이다. T09 시나리오 7(2026-10-20)의 장애 주입과 복구가 이 순서였다.

1. Infisical에서 identity의 Universal Auth에 새 client secret을 만든다. TTL 0, 사용 횟수 0(무제한). ESO는 동기화마다 새로 로그인하므로 사용 횟수를 1로 두면 두 번째 동기화부터 실패한다. 옛 secret과 복구 자산의 옛 사본은 5단계까지 그대로 둔다. 새 값을 잘못 옮겨 적었을 때 돌아갈 값이 남아야 한다.
2. 새 값으로 직접 로그인해 본다. 응답 코드만 보고 토큰은 버린다. 값은 `export`한 환경변수로만 넘긴다(bootstrap.md 2.2와 같은 변수).

   ```bash
   bash -euo pipefail <<'EOF'
   : "${ESO_CLIENT_ID:?}" "${ESO_CLIENT_SECRET:?}"
   jq -n '{clientId: env.ESO_CLIENT_ID, clientSecret: env.ESO_CLIENT_SECRET}' \
     | curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://app.infisical.com/api/v1/auth/universal-auth/login \
         -H 'Content-Type: application/json' --data @-     # 200이어야 한다
   EOF
   ```

3. [bootstrap.md](bootstrap.md) 2.2의 명령으로 부트스트랩 Secret `external-secrets/infisical-universal-auth`를 바꾼다. 같은 명령이고 값만 새것이다.
4. 새 값으로 동기화되는지 확인한다. 이미 Ready·`SecretSynced`인 상태에서 교체하므로 상태만 보면 옛 결과를 새 값의 성공으로 오인한다. ExternalSecret 하나를 즉시 동기화하고 `refreshTime`이 교체 시각 뒤인지 본다. ESO는 동기화마다 부트스트랩 Secret으로 새로 로그인하므로(시나리오 7에서 폐기 직후 즉시 동기화가 바로 실패했다), 이 동기화가 성공이면 새 값이 맞다. ESO를 재시작하지 않아도 된다.

   ```bash
   date -u +%Y-%m-%dT%H:%M:%SZ               # 교체 시각(3단계 직후)
   kubectl -n argocd annotate externalsecret argocd-owner force-sync="$(date +%s)" --overwrite
   kubectl -n argocd get externalsecret argocd-owner \
     -o jsonpath='{.status.refreshTime} {.status.conditions[0].reason}{"\n"}'   # 교체 시각 뒤, SecretSynced
   kubectl get clustersecretstore            # 모두 READY True. Store는 5분마다 다시 검증한다
   ```

   새 값이 틀렸으면 이 동기화가 `SecretSyncedError`가 된다. 기존 Secret은 그대로이니 3단계를 맞는 값(또는 옛 값)으로 다시 한다.
5. 4단계가 새 값으로 성공한 뒤에 복구 자산 두 곳의 사본을 새 값으로 바꾼다.
6. 그다음에만 Infisical에서 옛 client secret을 폐기한다. 순서를 바꾸면 그 사이 동기화가 실패한다(기존 Secret과 서비스는 유지된다, 시나리오 7).

## 2. Argo CD `owner` 비밀번호

ExternalSecret `argocd/argocd-owner`가 Infisical `/platform/argocd`의 두 키를 `argocd-secret`에 합친다(`platform/external-secrets/templates/argocd-owner.yaml`). Argo CD는 bcrypt 해시만 받는다.

1. 새 비밀번호를 정하고 bcrypt 해시를 만든다. 비밀번호는 아래 블록의 가려진 입력으로만 받아 화면·인자에 남기지 않는다(Enter만으로 끝나지 않고 Ctrl+D로 끝낸다). 8자 이상, 72바이트 이하다(bcrypt는 72바이트 뒤를 버린다). 해시는 비밀번호를 오프라인으로 추측할 수 있는 자료라 값처럼 다룬다: 에이전트가 읽는 터미널이나 기록이 남는 세션에서 돌리지 않고, Infisical에 붙여 넣은 뒤 화면과 스크롤백을 지운다. 파일로 저장하지 않는다.

   ```bash
   bash -euo pipefail <<'EOF'
   # 함정: Enter에서 끝나는 입력은 여러 줄로 붙은 값의 첫 줄만 가져간다. Ctrl+D까지 한 번에 읽고 줄바꿈이 남으면 거절한다
   IFS=$'\n' read -rs -d $'\004' -p '새 비밀번호(보이지 않음. 넣고 Enter, Ctrl+D): ' pw </dev/tty || true; echo
   case "$pw" in ''|*[[:cntrl:]]*) echo "비었거나, 여러 줄이거나, 지우기 같은 제어 글자가 섞였다. 해시를 만들지 않았다"; exit 1;; esac
   # uv는 .tool-versions에 고정돼 있다(mise install). bcrypt는 실행 때 정확한 버전으로 받는다
   printf '%s' "$pw" | uv run --no-project --with 'bcrypt==5.0.0' python -I -c \
     'import bcrypt, sys; print(bcrypt.hashpw(sys.stdin.buffer.read(), bcrypt.gensalt(12)).decode())'
   unset pw; date -u +%Y-%m-%dT%H:%M:%SZ     # 새 OWNER_PASSWORD_MTIME
   read -r -p "Infisical에 넣었으면 Enter" _ </dev/tty || true; clear; printf '\033[3J'
   EOF
   ```

2. Infisical `/platform/argocd`의 `OWNER_PASSWORD_BCRYPT`와 `OWNER_PASSWORD_MTIME`을 함께 바꾼다. MTIME을 바꾸면 그 전에 발급된 세션 토큰이 무효가 된다. 원문은 비밀번호 관리자에 둔다.
3. 즉시 동기화한다. Argo CD는 `argocd-secret`을 지켜보므로 재시작하지 않는다.

   ```bash
   kubectl -n argocd annotate externalsecret argocd-owner force-sync="$(date +%s)" --overwrite
   kubectl -n argocd get externalsecret argocd-owner   # SecretSynced
   ```

4. 새 비밀번호로 로그인해 본다. UI 경로가 생기기 전(T08a)에는 `argocd-server` Service로 port-forward해 `POST /api/v1/session`이 200인지 본다. 응답 본문(토큰)은 버린다.

## 3. GitHub App 병합 키 (T10 뒤)

병합 키 원본은 `homelab-ci-merge`이고, GitHub environment `automerge`의 secret `HOMELAB_MERGE_KEY`는 Infisical Secret Sync의 사본이다.
아래 `infisical run`은 [infra/README.md](../../infra/README.md) 2절의 백업 폴더 준비(쓰기 불가 확인)를 한 셸에서 한다.

1. `tools/tf-github.sh verify`(T12 뒤 `homelab github verify`)가 exit 0인지 본다. environment가 지워졌다 정책 없이 다시 생겼으면 여기서 guard 9가 멈춘다. 그 상태로 Sync가 돌면 키가 보호 없는 environment에 들어간다.
2. GitHub에서 병합 App의 새 개인 키를 발급한다. 내려받은 파일은 Infisical에 넣은 뒤 바로 지운다.
3. `homelab-ci-merge`의 `HOMELAB_MERGE_KEY` 값을 새 키로 바꾼다. 교체 시각을 적어 둔다.
4. environment secret이 교체 뒤에 갱신됐는지 본다. 시각이 교체보다 이전이거나 Infisical의 sync 실패 메일이 왔으면 Sync를 다시 실행한다.

   ```bash
   gh api repos/ukyi-app/homelab/environments/automerge/secrets/HOMELAB_MERGE_KEY --jq .updated_at
   ```

5. 새 키 자체로 인증되는지 본다. `updated_at`은 다시 쓰였다는 사실만 보여 주고, 그 키가 병합 App의 키인지는 보여 주지 않는다. 새 키로 App JWT를 만들어 `GET /app`의 `id`가 병합 App ID인지 본다. 키는 환경변수로만 받고 파일로 쓰지 않는다(서명은 프로세스 치환 파이프, 토큰은 curl 설정을 표준 입력으로).

   ```bash
   read -r -p 'homelab-ci-merge project ID: ' MERGE_PROJECT_ID
   read -r -p 'ukyi-merge App client ID: ' APP_CLIENT_ID
   export APP_CLIENT_ID
   infisical run --silent --log-level=error --projectId="$MERGE_PROJECT_ID" --env=prod --path=/ -- bash -c '
     set -euo pipefail
     b64() { openssl base64 -A | tr "+/" "-_" | tr -d "="; }
     now=$(date +%s)
     h=$(printf "{\"alg\":\"RS256\",\"typ\":\"JWT\"}" | b64)
     p=$(printf "{\"iat\":%d,\"exp\":%d,\"iss\":\"%s\"}" $((now - 60)) $((now + 540)) "$APP_CLIENT_ID" | b64)
     s=$(printf "%s.%s" "$h" "$p" | openssl dgst -sha256 -sign <(printf "%s\n" "$HOMELAB_MERGE_KEY") | b64)
     printf "header = \"Authorization: Bearer %s.%s.%s\"\n" "$h" "$p" "$s" |
       curl -sS -K - -H "Accept: application/vnd.github+json" https://api.github.com/app | jq -r .id'
   ```

   출력이 `infra/github/variables.tf`의 `homelab_merge_app_id`와 같아야 한다.
6. 그다음에만 옛 키를 지운다. App 키는 만료가 없고 25개까지 동시에 유효해, `deploy-merge`가 성공해도 옛 키로 성공했을 수 있다. 옛 키를 지운 뒤에야 401이 나고, 그때 배포 PR은 열린 채 남는다(안전한 쪽 실패).

## 3a. GitHub App 배포 키 (T10 뒤)

배포 키 원본은 `homelab-ci-deploy`의 `HOMELAB_DEPLOY_KEY`이고 GitHub에 사본이 없다. 앱 main push의 `app-build` deploy-pr job이 OIDC identity `gha-homelab-deploy`로 실행 중에만 받는다.

1. GitHub에서 배포 App의 새 개인 키를 발급한다.
2. `homelab-ci-deploy`의 `HOMELAB_DEPLOY_KEY` 값을 새 키로 바꾼다. `_PREVIOUS`를 만들지 않는다. 옛 키는 App 쪽에 남아 있다.
3. 3절 5번과 같은 방법으로 새 키의 `GET /app` `id`가 `homelab_deploy_app_id`인지 본다(프로젝트 ID, client ID, 키 이름만 바꾼다).
4. 앱 저장소 하나의 main 빌드가 배포 PR을 만들거나 갱신하는지 본다(`app-build` 요약).
5. 옛 키를 지운다.

## 3b. Infisical GitHub 연결 PAT (병합 키 Sync용, T10 뒤)

App Connection은 owner 계정의 fine-grained PAT다(리소스 소유자 `ukyi-app`, 저장소 `homelab`만, Metadata read, Environments RW, Secrets RW, 만료 없음. 사용자 결정 2026-10-21). 새었다고 의심되거나 범위를 바꿀 때 바꾼다. 만료가 없어 새면 회수할 때까지 유효하다.
회수되면 Sync가 실패하고 프로젝트 Admin에게 메일이 온다.

1. `tools/tf-github.sh verify` exit 0을 먼저 본다(3절 1번과 같은 이유).
2. 같은 범위로 새 PAT를 발급한다. 다른 저장소나 권한을 더하지 않는다. 더하면 그 PAT가 새는 순간 다른 저장소의 secret도 바뀐다.
3. Infisical App Connection의 토큰을 새 PAT로 바꾸고 Sync를 한 번 다시 실행한다.
4. 3절 4번의 `updated_at`이 Sync 재실행 뒤인지 본다.
5. 옛 PAT를 폐기한다. 폐기 뒤에도 4번이 그대로면 끝이다.

## 3c. 앱 DB 비밀번호 (T11, 시나리오 8)

원본은 Infisical `homelab`/`prod`의 `/apps/<앱>/postgres/PASSWORD` 하나다. 사본은 `database` ns의 역할 Secret `pg-role-<앱>`(데이터 차트, `cnpg.io/reload` 라벨)과 앱 ns의 연결 Secret `<앱>-db`(앱 차트 `DATABASE_URL`) 둘이다. 3~6단계 사이에 옛 값으로 새 연결을 여는 파드는 실패한다. 이미 열린 연결이 유지되는지는 U17로 이 순서에서 잰다.

```bash
export KUBECONFIG=~/.kube/homelab.yaml
APP=<앱 이름>
h() { kubectl -n "$1" get secret "$2" -o jsonpath="{.data.$3}" | base64 -d | sha256sum | cut -c1-12; }   # 값 대신 해시 앞부분
h database pg-role-$APP password; h app-$APP $APP-db DATABASE_URL                                      # 전
```

1. 새 값을 비밀번호 관리자에서 만들고(32자 이상, 영숫자) Infisical UI에서 바꾼다. 옛 값은 같은 폴더에 `PASSWORD_PREVIOUS`로 먼저 옮겨 둔다. CLI의 `secrets set KEY=VALUE`는 값이 명령행 인자라 쓰지 않는다.
2. `database` ns를 먼저 동기화한다. CNPG가 Secret 변경을 보고 바로 `ALTER ROLE` 한다[S31].

   ```bash
   kubectl -n database annotate externalsecret pg-role-$APP force-sync="$(date +%s)" --overwrite
   kubectl -n database get externalsecret pg-role-$APP          # SecretSynced
   h database pg-role-$APP password                              # 전과 다름
   kubectl -n database get secret pg-role-$APP -o jsonpath='{.metadata.resourceVersion}{"\n"}'
   kubectl -n database get databaserole $APP -o jsonpath='{.status.applied} {.status.secretResourceVersion} {.status.message}{"\n"}'
   # applied=true, secretResourceVersion이 바로 위 Secret의 resourceVersion과 같으면 적용됐다
   ```

3. U17: 이 시점에 앱이 계속 `/healthz/db` 200인지 본다(열린 연결 유지). 연결 풀이 새 연결을 열면 실패할 수 있다.
4. 앱 ns를 동기화하고 앱을 다시 띄운다. env는 파드를 다시 만들어야 바뀐다. Argo CD는 `rollout restart`가 더하는 주석을 되돌리지 않는다(Git에 없는 필드라 비교하지 않는다).

   ```bash
   kubectl -n app-$APP annotate externalsecret $APP-db force-sync="$(date +%s)" --overwrite
   h app-$APP $APP-db DATABASE_URL                               # 전과 다름
   kubectl -n app-$APP rollout restart deploy/$APP
   kubectl -n app-$APP rollout status deploy/$APP
   kubectl -n app-$APP port-forward deploy/$APP 18080:8080 &
   curl -sf -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/healthz/db    # 200
   kill %1
   ```

5. 옛 값으로 새 접속이 실패하는지 본다(시나리오 8). 옛 값은 Infisical UI에서 비밀번호 관리자로만 옮기고, 화면에 띄우지 않고 표준 입력으로 넘긴다. **잘리거나 다른 값도 똑같이 `password authentication failed`가 난다.** 그래서 블록이 내는 해시가 이 절 맨 위에서 본 `pg-role-<앱>`의 "전" 해시와 같을 때만 막혔다고 읽는다.

   ```bash
   APP="$APP" bash -euo pipefail <<'EOF'
   # 함정: Enter에서 끝나는 입력은 여러 줄로 붙은 값의 첫 줄만 가져간다. Ctrl+D까지 한 번에 읽고 줄바꿈이 남으면 거절한다
   read -rs -d $'\004' -p '옛 비밀번호(보이지 않음. 붙이고 Enter, Ctrl+D): ' OLD </dev/tty || true; echo
   case "$OLD" in ''|*[[:cntrl:]]*) echo "비었거나 여러 줄이다. 확인하지 않았다"; exit 1;; esac
   PRIMARY=$(kubectl -n database get cluster pg -o jsonpath='{.status.currentPrimary}')
   login() { kubectl -n database exec -i "$PRIMARY" -c postgres -- sh -c \
     'IFS= read -r PGPASSWORD || true; export PGPASSWORD; psql "host=127.0.0.1 user='"$APP"' dbname='"$APP"' sslmode=require" -tAc "select 1"'; }
   # 대조: 지금 비밀번호가 같은 길로 붙지 않으면 옛 값의 실패도 비밀번호 때문이라고 읽을 수 없다
   [ "$(kubectl -n database get secret "pg-role-$APP" -o jsonpath='{.data.password}' | base64 -d | login)" = 1 ] || { echo "지금 비밀번호도 붙지 않는다. 옛 값을 확인하지 않고 멈춘다"; exit 1; }
   printf '%s' "$OLD" | sha256sum | cut -c1-12    # "전" 해시와 같아야 한다. 다르면 옛 비밀번호가 아니다
   printf '%s' "$OLD" | login || true             # password authentication failed. 1이면 옛 비밀번호가 살아 있다
   EOF
   # 127.0.0.1: database ns의 5432 기본 거부(앱 ns만 허용)를 거치지 않는 TCP 비밀번호 접속이다. 로컬 소켓은 peer라 비밀번호를 안 본다.
   ```

6. `PASSWORD_PREVIOUS`를 지운다.

중단 없이 바꿔야 하면 역할 두 개를 번갈아 쓰는 방식이 있다(설계 C.6.5, 선택). 지금은 두지 않았다.

## 3d. Valkey 비밀번호 (T11)

원본은 `/apps/<앱>/valkey/PASSWORD` 하나다. 사본은 같은 앱 ns의 두 Secret이다: 서버용 `<앱>-valkey-auth`(캐시는 앱 차트, 영속은 데이터 차트)와 앱 연결용 `<앱>-valkey-url`(`VALKEY_URL`). 서버는 시작 때 ACL 파일을 만들므로 다시 띄워야 새 값이 적용된다. 그동안(수 초) 앱은 Valkey 오류를 낸다. 영속 Valkey는 AOF everysec라 재시작 손실이 약 1초다.

1. 3c 1단계처럼 Infisical 값을 바꾼다(옛 값은 `PASSWORD_PREVIOUS`).
2. 두 ExternalSecret을 동기화한다.

   ```bash
   kubectl -n app-$APP annotate externalsecret $APP-valkey-auth $APP-valkey-url force-sync="$(date +%s)" --overwrite
   h app-$APP $APP-valkey-auth password; h app-$APP $APP-valkey-url VALKEY_URL     # 둘 다 전과 다름
   ```

3. 서버, 그다음 앱을 다시 띄운다.

   ```bash
   kubectl -n app-$APP rollout restart deploy/$APP-valkey && kubectl -n app-$APP rollout status deploy/$APP-valkey
   kubectl -n app-$APP rollout restart deploy/$APP && kubectl -n app-$APP rollout status deploy/$APP
   ```

4. 앱 `/healthz/cache`가 200인지 본다(3c 4단계의 port-forward). 영속 Valkey면 다음 백업 Job도 새 값으로 도는지 수동 Job 하나로 본다([restore.md](restore.md) 1절 0단계).
5. `PASSWORD_PREVIOUS`를 지운다.

## 3e. 봇 작업자 모델 자격 (대화용·작업용, 구독·API 크레딧, T18 · CLI C22·C23·C35)

방식이 둘이다. 구독은 Claude 구독 장기 토큰(`claude setup-token`, 발급 뒤 1년 만료), API 크레딧은 Claude Console API 키다(아래 "API 크레딧 방식"). 자리도 둘이다: 대화용(대화와 PR 리뷰)과 작업용(코드 변경 작성). 기본은 값 하나를 두 자리에 함께 쓴다(로그인 한 번). `--separate-tokens`로 자리마다 따로 받을 수 있다. 함께 쓰면 한쪽만 교체·철회할 수 없고, 샌 값만으로 어느 자리인지 가를 수 없다. 개인 `~/.claude*`를 복사하지 않는다. 봇은 스스로 다른 계정·방식으로 바꾸지 않고, 바꾸는 것은 owner가 `homelab bot account`로만 한다(봇 DECISIONS D-14 조건 5). 구독 토큰은 만료 30일 전부터 봇 브리핑이 계정 이름과 남은 날수를 알린다.

자격 값은 계정마다 Infisical `/bot-accounts/<이름>`에 두고(작업자가 읽지 않는 폴더), `homelab bot account use`가 지금 쓸 계정·방식의 값을 작업자 키로 옮긴다. 같은 계정의 값 교체도 같은 절차다(`add --replace` → `use`).

| 자리 | 방식 | 계정 폴더 `/bot-accounts/<이름>` | 작업자 키 `/apps/homelab-bot/worker` | Secret 키(파일 이름) | Secret · 파드 |
|---|---|---|---|---|---|
| 대화용 | 구독 | `CLAUDE_CODE_OAUTH_TOKEN` | `CLAUDE_CODE_OAUTH_TOKEN` | `CLAUDE_CODE_OAUTH_TOKEN` | `sandbox/model-relay-chat-credential` · `model-relay-chat` |
| 대화용 | API 크레딧 | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY` | 같음 |
| 작업용 | 구독 | `CLAUDE_CODE_OAUTH_TOKEN_TASK` | `CLAUDE_CODE_OAUTH_TOKEN_TASK` | `CLAUDE_CODE_OAUTH_TOKEN` | `sandbox/model-relay-task-credential` · `model-relay-task` |
| 작업용 | API 크레딧 | `ANTHROPIC_API_KEY_TASK` | `ANTHROPIC_API_KEY_TASK` | `ANTHROPIC_API_KEY` | 같음 |
| 둘 다 | 방식 표시 | 없음 | `CLAUDE_AUTH_METHOD`(`subscription` 또는 `api`) | `CLAUDE_AUTH_METHOD` | 위 두 중계 Secret과 작업자 Secret 둘(`sandbox/worker-credential-claude-subscription` · `worker`, `sandbox/worker-task-credential-claude-subscription` · `worker-task`) |

**자격은 레인 모델 중계에만 있다(올리브 O27).** 작업자는 모델을 그 레인 중계(`model-relay-chat`·`model-relay-task`)로 부르고, 중계가 받은 자격 헤더를 버리고 그 레인 자격을 넣어 `api.anthropic.com`에 보낸다. 작업자 Secret에는 방식 표시 하나만 있다. 작업자는 표시로 자격 env 이름(구독 `CLAUDE_CODE_OAUTH_TOKEN`, API `ANTHROPIC_API_KEY`)만 고르고 비밀 아닌 고정 값을 넣는다. 중계는 요청마다 방식 표시와 그 방식의 자격 파일을 다시 읽고, 받은 자격 헤더의 종류가 방식과 다르면 거절한다. 그래서 작업자 Secret과 중계 Secret의 표시가 갈리는 동안(따로 동기화된다) 실행이 거절된다. `homelab bot account use`가 네 Secret을 함께 동기화한다. 표시가 없으면 구독이다. 안 쓰는 방식의 작업자 키는 지우지 않고 값 `unset`으로 둔다. ExternalSecret은 키가 Infisical에 있어야 Ready라서다. `homelab bot account use`가 이 값을 쓴다. 손으로 고치지 않는다.

VM `homelab-dev`에는 실제 토큰을 넣지 않는다([bootstrap.md](bootstrap.md) 2.2 vm 1단계). 셋 다 `--apply` 없이 먼저 돌려 계획을 본다.

1. drain한다(유출이 의심되거나 실행 중인 일을 옛 토큰으로 끝내면 안 될 때). `homelab bot emergency-stop --apply`로 새 모델 실행을 막고 `homelab bot status --apply`로 `executionPending=false`인지 본다. `unknown`이 있으면 `homelab bot release <작업 ID> --apply`로 정리부터 한다. 만료 전 교체만이면 drain하지 않아도 된다(이미 돌던 실행은 옛 자격으로 끝난다).
2. 새 토큰을 등록한다. 이 기기에 Claude Code CLI(`claude`)가 있어야 한다.

   ```bash
   homelab bot account add <이름> --apply            # 새 계정
   homelab bot account add <이름> --replace --apply  # 같은 계정의 토큰 교체(만료 전·유출)
   # 대화용·작업용에 따로 받으려면 --separate-tokens(로그인 두 번)
   ```

   `claude setup-token`이 한 번 뜬다. 봇 계정으로 브라우저 로그인을 하면 CLI가 화면에서 토큰을 받아 대화용·작업용 두 자리에 쓴다. 화면에는 토큰 대신 `[토큰을 받아 화면에서 가렸다]`가 보인다. 토큰을 받은 뒤에는 "토큰 저장 중(Infisical)", "봇 DB에 계정 기록 중"이 한 줄씩 보인다. claude 화면 꼴이 바뀌어 값을 확신하지 못하면 토큰을 가린 채 받지 않고 가려진 입력을 띄운다. 그때는 다른 터미널에서 `claude setup-token`을 실행해 나온 토큰을 붙여 넣고 그 터미널 스크롤을 지운다. 가린 토큰은 저장되지 않았으니 Claude 설정에서 철회한다. 화면에 토큰 꼴(`sk-ant-`)이 아예 없으면 가리지 않으므로, 보이는 토큰을 붙여 넣고 스크롤을 지운다. `--separate-tokens`면 자리마다(대화용 다음 작업용) 로그인하고, 두 토큰이 같으면 거부한다. 값은 Infisical 요청 본문으로만 가고 CLI 출력·argv·파일에 남지 않는다. 끝나면 봇 DB에 이름·방식·발급일이 적히고, 화면에는 요약 몇 줄과 다음 명령이 보인다(전체 단계 표는 `--verbose`).
3. 바꾸고 반영을 확인한다.

   ```bash
   homelab bot account use <이름> --apply
   homelab bot account list --apply                  # 지금 계정, 토큰 만료일, 멈춘 작업 수
   ```

   CLI가 먼저 두 중계 ExternalSecret이 구독 토큰을 옮기는지 보고(아니면 아무것도 쓰지 않는다) → 두 값을 작업자 키로 옮기고(둘 다 쓴 뒤에만 다음) → 방식 표시를 `subscription`으로 쓰고 → 중계·작업자 ExternalSecret 넷을 즉시 동기화하고 → 중계 Secret 해시가 계정 값과 같고 네 Secret의 방식 표시가 맞는지 보고 → 중계 두 파드의 자격 파일 지문(`sha256sum` 앞 12자)이 같아질 때까지 기다린 뒤(kubelet 볼륨 갱신, 보통 1분 안팎) → API 키 두 자리를 `unset`으로 쓰고(그 키를 옮기는 Secret이면 다시 동기화해 비워졌는지 본다) → 봇의 지금 계정을 바꾸고 모델 멈춤 작업(결제 멈춤 포함)을 해제한다. 앞 단계가 실패하면 해제하지 않는다. 같은 명령을 다시 치면 된 단계는 건너뛰고 이어 간다. 중계는 작업자 replicas와 상관없이 늘 떠 있어 꺼진 작업자를 기다리지 않는다. 켜진 작업자 파드의 방식 표시 볼륨은 Secret 뒤 같은 주기로 따라오고, 그동안 그 레인 실행은 중계가 방식 불일치로 거절한다. 대화용·작업용이 같은 토큰이어도 확인은 같다. 터미널에서는 기다리는 동안 무엇을 기다리는지 한 줄씩 보이고, 끝나면 지금 계정·반영 확인·해제 건수 몇 줄이 보인다(전체 단계 표는 `--verbose`). 그다음 승인된 최소 호출 하나로 새 토큰을 확인한다. 파드 Ready는 토큰 모양만 보므로 Ready만으로는 새 토큰이 유효한지 모른다.
4. 1단계에서 drain했으면 푼다: `homelab bot resume emergency-stop --apply` 뒤 `homelab bot account use <이름> --apply`를 한 번 더 친다. 비상 정지 중에는 3단계가 지금 계정만 바꾸고 멈춘 일 해제를 미뤘기 때문이다(결과의 `비상 정지 중이라 … 해제하지 않았다`).
5. 옛 토큰을 철회한다(Claude Settings → Claude Code의 토큰 삭제). 토큰 하나만 철회할 수 있는지는 [미확인]이다. 사람이 확인해 이 줄을 고친다. 기본(토큰 하나를 함께 씀)이면 철회 한 번이 대화용·작업용을 함께 끊는다. `--replace`가 계정 폴더의 옛 값을 덮었으므로 `_PREVIOUS` 키는 두지 않는다. 샌 것이 의심되면 2단계 전에 철회부터 한다.
6. 복구 자산의 내보내기를 새로 뜬다([recovery-assets.md](recovery-assets.md)). 옛 내보내기는 철회된 토큰을 담는다. 계정 폴더 `/bot-accounts`는 손 Secret 지도에 없다. 재해 복구 뒤 다른 계정으로 바꾸려면 그 계정을 2단계부터 다시 등록한다.

새 토큰이 틀리면 작업은 `auth_expired` 대기로 남는다. 맞는 값으로 2단계부터 다시 하면 3단계의 해제가 이어 준다. CLI 없이 손으로 할 때의 확인 명령(해시만 본다):

```bash
SECRET=model-relay-task-credential   # 대화+리뷰면 model-relay-chat-credential
DEPLOY=model-relay-task              # 대화+리뷰면 model-relay-chat
MARKER_SECRET=worker-task-credential-claude-subscription   # 대화+리뷰면 worker-credential-claude-subscription
kubectl -n sandbox annotate externalsecret "$SECRET" force-sync="$(date +%s)" --overwrite
kubectl -n sandbox annotate externalsecret "$MARKER_SECRET" force-sync="$(date +%s)" --overwrite
kubectl -n sandbox get secret "$SECRET" -o jsonpath='{.data.CLAUDE_CODE_OAUTH_TOKEN}' | base64 -d | sha256sum | cut -c1-12
kubectl -n sandbox exec "deploy/$DEPLOY" -c relay -- sha256sum /run/model-relay-credential/CLAUDE_CODE_OAUTH_TOKEN | cut -c1-12
# 방식 표시는 비밀이 아니다. 중계와 작업자 Secret이 같아야 한다. 파일·키가 없으면 구독이다.
kubectl -n sandbox exec "deploy/$DEPLOY" -c relay -- cat /run/model-relay-credential/CLAUDE_AUTH_METHOD
kubectl -n sandbox get secret "$MARKER_SECRET" -o jsonpath='{.data.CLAUDE_AUTH_METHOD}' | base64 -d; echo
```

### API 크레딧 방식 (C23)

구독 한도에 걸렸을 때 같은 모델(Opus 5.5)을 Claude Console의 API 크레딧으로 이어 쓰는 방식이다. 봇 DECISIONS "동료 봇 전환" 8과 "C23 API 크레딧 방식"이 근거다. 크레딧 잔액은 봇·CLI가 보이지 않는다(Console에서 본다).

**전제(한 번).** 중계 Secret이 API 키와 방식 표시를, 작업자 Secret이 방식 표시를 옮겨야 한다(sandbox ExternalSecret에 키 이름을 더한 배포 PR, C23 할 일 6, 올리브 O27). 그 PR을 병합하기 전에 Infisical `/apps/homelab-bot/worker`에 `CLAUDE_AUTH_METHOD`·`ANTHROPIC_API_KEY`·`ANTHROPIC_API_KEY_TASK` 키가 있어야 한다. 없으면 ExternalSecret이 Degraded라 root가 sandbox wave에서 멈춘다. 지금 계정으로 `homelab bot account use <지금 계정> --apply`를 한 번 치면 세 키가 생긴다(방식 표시 `subscription`, API 키 두 자리 `unset`). 배포 PR 전에는 `use --by api`가 plan에서부터 "ExternalSecret이 API 키·방식 표시를 옮기지 않는다"로 실패하고 아무것도 쓰지 않는다(쓰면 다음 동기화가 구독 토큰 자리의 `unset`만 Secret에 들여 지금 작업자의 인증이 깨진다).

**권장 Console 설정(사람).** 봇 전용 workspace를 만들고 그 안에서만 키를 만든다. 자동 충전(auto-reload)은 끈다. 그러면 키가 새도 피해가 그 workspace에 남은 그달 크레딧까지다. 기본은 키 하나를 대화용·작업용에 함께 쓴다. 작업 파드에서 샌 키로 대화용까지 잃지 않게 하려면 키를 자리마다 따로 만들고 `--separate-tokens`로 등록한다. 따로 만들면 키 이름에 자리(대화용·작업용)를 적어 철회할 때 고르기 쉽게 한다. workspace·키 이름은 저장소에 적지 않는다(D-23).

1. 등록한다. `claude`는 필요 없다.

   ```bash
   homelab bot account add <이름> --by api --apply            # 새 계정의 API 키
   homelab bot account add <이름> --by api --replace --apply  # 같은 계정의 키 교체(유출·정기 교체)
   # 대화용·작업용에 다른 키를 넣으려면 --separate-tokens
   ```

   Console API 키를 가려진 입력에 한 번 붙여 넣는다(대화용·작업용에 함께 쓴다). 파이프면 stdin 한 줄이다. `--separate-tokens`면 자리마다(대화용 다음 작업용) 붙여 넣고(파이프면 두 줄), 두 값이 같으면 거부한다. 값은 `/bot-accounts/<이름>`의 `ANTHROPIC_API_KEY`·`ANTHROPIC_API_KEY_TASK`에만 가고 출력·argv·파일에 남지 않는다. 봇 DB에는 이름과 방식(api)만 적힌다(발급일·만료일 없음).
2. 바꾼다.

   ```bash
   homelab bot account use <이름> --by api --apply
   ```

   CLI는 먼저 중계 ExternalSecret 둘이 API 키와 방식 표시를, 작업자 ExternalSecret 둘이 방식 표시를 옮기는지 본다(전제의 배포 PR). 그다음 순서: API 키 둘 → 방식 표시 `api` → ExternalSecret 넷 즉시 동기화 → 중계 Secret의 `ANTHROPIC_API_KEY` 해시와 Secret 넷의 방식 표시 확인 → 중계 두 파드(`model-relay-chat`·`model-relay-task`)의 `ANTHROPIC_API_KEY` 지문과 방식 표시 확인 → 그 뒤에만 구독 토큰 두 자리 `unset`과 다시 동기화 → 봇의 지금 계정·방식을 바꾸고 모델 멈춤 작업(결제 멈춤 포함)을 해제. 확인과 비우기 사이에는 중계 Secret에 두 방식 자격이 함께 보이지만 중계는 방식 표시의 자격만 쓴다. 옛 자격을 먼저 비우지 않으므로 어느 단계에서 멈춰도 중계에 쓸 자격이 남는다. 다 끝나면 중계 키에 자격이 하나뿐이다. 구독 계정의 토큰은 계정 폴더 `/bot-accounts/<이름>`에 그대로 남는다.
3. 구독으로 돌아간다: `homelab bot account use <이름> --apply`(방식 생략 = 구독). 순서는 같은 꼴이다: 구독 토큰 둘 → 방식 표시 `subscription` → 동기화·Secret·파드 반영 확인 → 그 뒤에만 API 키 두 자리 `unset`.
4. 크레딧이 떨어지면 작업자가 결제 멈춤으로 닫고 저절로 재개하지 않는다. 운영 알림(`HomelabBotModelPausedBilling`)이 온다. Console에서 크레딧을 채운 뒤 `homelab bot account use <이름> --by api --apply`로 같은 계정을 다시 고르면 해제만 다시 한다. 또는 3단계로 구독으로 돌아간다. API 방식에서는 분당 한도(429)도 결제 멈춤으로 닫는다(지출 상한과 구별하지 못해서다).
5. 키를 철회한다. Console에서 그 workspace의 키를 끈다(Disable·Delete). 샌 것이 의심되면 먼저 철회하고, 그 키를 쓰던 중이면 1·2단계로 새 키를 넣거나 3단계로 구독으로 돌아간다. 철회한 키가 지금 키면 그동안 실행은 인증 실패로 멈춘다(`auth_expired`, 30분마다 다시 본다). `--replace`가 계정 폴더의 옛 값을 덮으므로 `_PREVIOUS` 키는 두지 않는다.
6. 바꾼 뒤 복구 자산 내보내기를 새로 뜬다(3e 6단계와 같다). [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 줄을 남긴다(키 값·workspace 이름 없이).

## 3f. R08 연결 폐기와 기기 분실 (T18)

연결 폐기와 tailnet 기기 철회는 서로를 대신하지 않는다. 연결을 폐기해도 그 기기는 tailnet에 남고, 기기를 철회해도 연결의 개인키는 서버에서 유효하다. 기기를 잃으면 둘 다 한다. 경로와 켜는 순서는 설계 C.8 "R08 수신 경로"다.

1. 봇 연결을 닫는다. **한 기기의 연결만 닫는 길은 없고, 새로 연결하는 길도 없다**(봇이 '/' 명령을 받지 않는다). 4번의 PR로 스위치를 `"false"`로 하면 봇이 그 값으로 뜰 때 **모든 연결을 닫고** 아직 게시하지 않은 알림을 막는다. 봇 로그의 `external_task_closed`에서 `revoked`가 닫은 연결 수다. 다시 `"true"`로 켜도 닫힌 연결은 되살아나지 않으니 다른 기기의 알림도 함께 끝난다. PR을 기다리는 동안에도 2번은 바로 한다.
2. 기기를 잃었으면 Tailscale 관리 콘솔에서 그 기기를 제거한다. 그 기기에 있던 SSH 키는 별도로 회수한다(설계 C.3.5 "남는 위험").
3. 남은 owner 기기에서 수신 경로가 그대로인지 본다. 서명 없는 요청이 거절 응답이면 경로는 살아 있다. 응답을 받지 못하면 ACL과 Ingress를 본다. 주소는 실행 때 넣고 저장소에 적지 않는다.

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST "https://task-events.<tailnet>.ts.net/external-task-events"
   ```

4. 경로 전체를 닫아야 하면 `platform/root/values-prod.yaml`의 `cluster.r08.enabled`를 `false`로 하고 `apps/homelab-bot/values.yaml`의 `EXTERNAL_TASK_EVENTS_ENABLED`를 `"false"`로, `EXTERNAL_TASK_ENVIRONMENT`를 지우는 PR을 낸다. 스위치 줄은 지우지 않는다. `env`에 `EXTERNAL_TASK_*` 줄이 하나도 없으면 `homelab db restore`가 복원 세대를 올리지 않아, 다시 켤 때 폐기한 연결이 되살아난다. ACL은 프록시 기기가 사라진 뒤에 고친다.
5. [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 줄을 남긴다. 기기 이름·tailnet 이름은 저장소에 적지 않는다.

봇 DB를 복원하면 복원 시점 뒤의 해제가 되돌아간다. 봇은 복원을 감지하면 활성 연결을 모두 닫는데, 한 앱 복원(pg_dump)은 `EXTERNAL_TASK_RESTORE_EPOCH`가 바뀌어야 감지한다. `homelab db restore`의 재개 PR이 이 값을 함께 올리고, CLI 없이 복원하면 직접 올린다([restore.md](restore.md) 2.1 "R08 복원 세대"). 그 복원 뒤에는 활성 연결이 모두 닫혀 있고, 다시 연결하는 길은 없다.

## 3g. Cloudflare Tunnel 토큰

**이 절은 아직 운영에서 돌려 보지 않았다.** 2026-11-14에 공식 문서와 저장소 선언을 읽고 쓴 순서다. 처음 회전할 때 다르게 한 것이 있으면 이 절을 먼저 고친다. 두 절(3g, 3h)을 처음 해 본다면 되돌릴 수 있는 3h를 먼저 한다.

**순서 요약**

1. 지금 상태를 적어 둔다(파드, 연결 수, Secret 해시).
2. Cloudflare에서 토큰을 회전한다. **이 순간 옛 토큰으로는 새 연결을 만들 수 없다. 되돌릴 수 없다.**
3. Infisical의 `TUNNEL_TOKEN`을 새 값으로 바꾸고 동기화한 뒤 해시를 견준다.
4. cloudflared를 다시 띄우고 새 파드의 에지 연결을 확인한다.
5. 공개 경로를 확인하고 `_PREVIOUS`를 지운다.

**자격이 가는 길.** 원본은 Infisical `homelab`/`prod`의 `/platform/cloudflared/TUNNEL_TOKEN`이다. ExternalSecret `cloudflared/cloudflared-tunnel`이 Secret `cloudflared-tunnel`의 `token`으로 옮기고, Deployment `cloudflared`가 환경변수 `TUNNEL_TOKEN`으로 받는다(`platform/cloudflared/templates/`). 환경변수라 파드를 다시 띄워야 바뀐다. Terraform(`infra/cloudflare`)은 터널을 만들고 토큰을 읽기만 한다. 이 회전은 터널을 다시 만드는 일도, Terraform의 Cloudflare API 토큰을 바꾸는 일도 아니다.

**알아 둘 것**

- Cloudflare에서 회전하면 옛 토큰은 새 연결에 쓸 수 없고, 이미 붙은 커넥터는 유지된다([Tunnel tokens](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/)). 그래서 다른 절과 달리 "새 값을 확인한 뒤 옛 값을 철회"하는 순서가 아니다. `_PREVIOUS`에 둔 옛 값은 되돌릴 수단이 못 된다.
- Deployment는 파드 하나에 `maxSurge: 1`, `maxUnavailable: 0`이고 준비 확인이 에지 연결을 본다. 새 파드가 붙은 뒤에 옛 파드가 내려간다. 새 토큰이 틀리면 새 파드가 준비되지 못해 옛 파드가 남는다. 2단계와 4단계 사이에 옛 파드가 재시작하면 새 토큰이 들어갈 때까지 공개 경로가 끊긴다. 그 사이를 짧게 한다.
- 3단계의 `infisical run`은 [infra/README.md](../../infra/README.md) 2절의 백업 폴더 준비(쓰기 불가 확인)를 한 셸에서 한다. 로그인 사용자로 돌리면 CLI가 가져온 값을 `~/.infisical/secrets-backup/`에 파일로 남기기 때문이다. 끝난 뒤 그 절의 `backup_files`가 0인지 본다.
- cloudflared를 다시 띄우면 다시 붙는 몇 초 동안 공개 URL이 끊긴다([bootstrap.md](bootstrap.md)의 "적용 뒤 확인"). 공식 절차는 커넥터를 둘 이상 두고 하나씩 바꾸며 10분을 기다리는데, 이 배포는 파드가 하나라 그 조건이 없다.

```bash
export KUBECONFIG=~/.kube/homelab.yaml
h() { kubectl -n "$1" get secret "$2" -o jsonpath="{.data.$3}" | base64 -d | sha256sum | cut -c1-12; }   # 값 대신 해시 앞부분
kubectl -n cloudflared get pods -l app=cloudflared -o wide    # 전: 파드 이름과 시작 시각
h cloudflared cloudflared-tunnel token                         # 전
```

1. **준비.** kubeconfig, Cloudflare의 터널, Infisical 프로젝트가 같은 클러스터(운영)를 가리키는지 본다. 운영 토큰을 VM에 넣지 않는다. Infisical에서 지금 값을 `TUNNEL_TOKEN_PREVIOUS`로 옮겨 둔다(유출 조사용 기록이다. 회전 뒤에는 쓸 수 없다).
2. **회전.** Cloudflare 대시보드의 터널 화면에서 토큰을 회전하고 새 토큰을 받는다. 공식 문서가 메뉴 이름을 두 가지로 적는다(Networking → Tunnels → 터널 → **Rotate token**, 또는 터널 Overview의 **Refresh token**). **[미확인] 지금 화면의 이름은 관리자가 본다.** 화면이 보여 주는 설치 명령은 실행하지 않고 토큰만 가져온다. 클립보드와 마스킹 입력은 [infra/README.md](../../infra/README.md) 5절을 따른다. 회전 직후의 `tf cloudflare output -raw tunnel_token`은 state에 남은 옛 값일 수 있으니 새 토큰의 출처로 쓰지 않는다(state의 출력은 다음 apply나 refresh 때 바뀐다. Terraform의 일반 동작이고 여기서 돌려 보지는 않았다).
3. **Infisical과 동기화.** Infisical UI에서 `/platform/cloudflared/TUNNEL_TOKEN`을 새 값으로 바꾼다. CLI의 `secrets set KEY=VALUE`는 값이 명령행 인자라 쓰지 않는다.

   ```bash
   kubectl -n cloudflared annotate externalsecret cloudflared-tunnel force-sync="$(date +%s)" --overwrite
   kubectl -n cloudflared get externalsecret cloudflared-tunnel      # SecretSynced
   h cloudflared cloudflared-tunnel token                             # 전과 다름
   # 원본의 해시 앞부분. 위와 같아야 한다. HOMELAB_PROJECT_ID는 homelab 프로젝트의 ID다(저장소 밖). 돌려 보지 않은 명령이다
   # 먼저 infra/README.md 2절의 백업 폴더 준비를 이 셸에서 한다(위 "알아 둘 것")
   infisical run --silent --log-level=error --projectId="$HOMELAB_PROJECT_ID" --env=prod --path=/platform/cloudflared -- \
     bash -c 'printf %s "$TUNNEL_TOKEN" | sha256sum | cut -c1-12'
   ```

   동기화가 실패하면 여기서 멈춘다. 옛 파드를 건드리지 않고 Infisical 값과 ESO 경로를 고친다. 해시가 같아도 토큰 자체가 맞는지는 다음 단계의 연결이 말해 준다.
4. **다시 띄우기.**

   ```bash
   kubectl -n cloudflared rollout restart deployment/cloudflared
   kubectl -n cloudflared rollout status deployment/cloudflared --timeout=180s
   kubectl -n cloudflared get pods -l app=cloudflared -o wide     # 새 파드 하나만, Ready
   ```

   새 파드의 로그에 `Registered tunnel connection`이 있는지, 지표 `cloudflared_tunnel_ha_connections`가 1 이상이고 `up{job="cloudflared"}`가 1인지 본다. 시간 초과는 성공이 아니다. 새 파드가 준비되지 못하면 옛 파드가 남아 서비스는 이어진다. 그 상태에서 3단계의 값을 다시 본다. `rollout undo`는 Secret을 되돌리지 않고 옛 토큰을 되살리지도 않는다.
5. **확인과 정리.** 공개 경로 하나의 응답이 회전 전과 같은지 본다([bootstrap.md](bootstrap.md)의 공개 URL 줄. 봇이 꺼져 있는 동안에는 그 줄의 기대 응답이 나오지 않으니, 회전 전에 같은 요청의 응답을 적어 두고 견준다). `CloudflaredTunnelDown`이 울리지 않는지 본다. Cloudflare의 터널 화면에 옛 커넥터가 남지 않았는지 본다. `TUNNEL_TOKEN_PREVIOUS`를 지우고, 복구 자산 내보내기를 갱신하고([recovery-assets.md](recovery-assets.md)), [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 줄을 남긴다.

**도중에 실패하면.** 2단계 전에는 그냥 멈추면 된다. 2단계 뒤에는 옛 토큰을 되살릴 수 없다. 살아 있는 옛 파드를 그대로 두고 3~4단계를 바로잡는다. 토큰을 다시 회전하면 방금 받은 새 토큰도 무효가 되므로, 다시 회전하는 것으로 복구하려 하지 않는다. 옛 연결까지 끊겼다면 새 토큰이 붙을 때까지 터널을 거치는 공개 서비스가 멈춘다. 터널을 거치지 않는 tailnet 경로는 이 토큰을 쓰지 않는다.

**유출이 의심되면.** 순서가 다르다. 바로 회전하고, 이미 붙은 연결을 모두 끊는다(공식 문서의 터널 연결 삭제 API. 관리자가 실행하는 파괴 작업이다). 새 토큰이 붙을 때까지 끊긴다. 연결을 끊지 않으면 훔친 토큰으로 붙어 있는 커넥터가 남는다([유출 대응](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/#rotate-a-token)).

## 3h. R2 백업 키

**이 절은 아직 운영에서 돌려 보지 않았다.** 2026-11-14에 공식 문서, 저장소 선언, Barman Cloud Plugin v0.15.1의 소스를 읽고 쓴 순서다. 처음 회전할 때 다르게 한 것이 있으면 이 절을 먼저 고친다.

**순서 요약**

1. 이 키를 쓰는 곳을 모두 찾고, 진행 중인 백업이 없는 때를 고른다.
2. Cloudflare에서 새 R2 토큰을 만든다. 옛 토큰은 그대로 둔다.
3. Infisical의 키 쌍을 새 값으로 바꾸고 동기화한 뒤 해시를 견준다.
4. 새 키로 백업 하나와 WAL 아카이브가 성공하는지 본다.
5. 옛 토큰을 철회하고, 그 뒤에도 백업과 WAL이 성공하는지와 옛 키가 거절되는지 본다.

5단계 전까지는 옛 키 쌍으로 되돌릴 수 있다.

**자격이 가는 길.** 원본은 Infisical `homelab`/`prod`의 `/platform/backup`에 있는 `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`다. ExternalSecret `database/r2-backup`이 Secret `r2-backup`의 `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `ENDPOINT_URL`로 옮긴다(`platform/cnpg/cluster/templates/externalsecret.yaml`). 영속 Valkey를 쓰는 앱이 있으면 `<앱>-valkey-backup-r2`도 같은 원본을 읽는다(`platform/charts/app-data/templates/valkey.yaml`). Terraform은 버킷만 선언하고 이 토큰은 만들지 않는다. Terraform state 버킷의 키(`/terraform/state`)와 Cloudflare API 토큰(`/terraform/cloudflare`)은 다른 자격이다. 이 절에서 건드리지 않는다.

**알아 둘 것**

- 키 쌍만 바꾸면 PostgreSQL을 다시 띄우지 않아도 된다는 것이 소스를 읽은 판단이다. Plugin v0.15.1은 WAL 작업과 base backup마다 Secret에서 자격을 읽고 약 10초 기억한다. 초 단위로 견줘서 11초까지 옛 값이 남을 수 있다([wal.go](https://github.com/cloudnative-pg/plugin-barman-cloud/blob/v0.15.1/internal/cnpgi/common/wal.go#L126), [client.go](https://github.com/cloudnative-pg/plugin-barman-cloud/blob/v0.15.1/internal/cnpgi/instance/internal/client/client.go#L36)). v0.16.0은 2026-12-14에 두 파일을 v0.15.1과 대조했다. client.go는 같고 wal.go는 WAL 복원 부분만 바뀌어 이 판단이 그대로다([wal.go](https://github.com/cloudnative-pg/plugin-barman-cloud/blob/v0.16.0/internal/cnpgi/common/wal.go#L126), [client.go](https://github.com/cloudnative-pg/plugin-barman-cloud/blob/v0.16.0/internal/cnpgi/instance/internal/client/client.go#L36)). 공식 문서에는 회전 때 재시작이 필요한지가 적혀 있지 않다. 다른 plugin 버전에는 이 판단을 옮기지 않는다.
- `R2_ENDPOINT`는 바꾸지 않는다. endpoint는 환경변수로 들어가서 바꾸면 파드를 다시 만들어야 하고, Cluster `pg`는 인스턴스가 하나라 DB가 끊긴다. endpoint나 버킷을 바꾸는 일은 따로 한다.
- 두 키의 저장과 ESO 동기화는 한 번에 일어나지 않는다. 한 키만 바뀐 채 동기화되면 백업과 WAL이 잠깐 실패한다. 두 키를 연달아 저장하고 곧바로 동기화한다.
- 이미 시작한 백업과 Job은 시작할 때 읽은 키로 끝까지 간다. 그래서 확인하는 때와 철회하는 때를 나눈다.
- 3단계의 `infisical run`은 [infra/README.md](../../infra/README.md) 2절의 백업 폴더 준비(쓰기 불가 확인)를 한 셸에서 한다. 로그인 사용자로 돌리면 CLI가 가져온 값을 `~/.infisical/secrets-backup/`에 파일로 남기기 때문이다. 끝난 뒤 그 절의 `backup_files`가 0인지 본다.

```bash
export KUBECONFIG=~/.kube/homelab.yaml
h() { kubectl -n "$1" get secret "$2" -o jsonpath="{.data.$3}" | base64 -d | sha256sum | cut -c1-12; }   # 값 대신 해시 앞부분
# 이 키를 읽는 ExternalSecret 전부. database/r2-backup 말고 더 있으면 4단계와 5단계에서 함께 본다
kubectl get externalsecret -A -o json \
  | jq -r '.items[] | select([.spec.data[]?.remoteRef.key] | any(test("R2_ACCESS_KEY_ID"))) | "\(.metadata.namespace)/\(.metadata.name)"'
kubectl -n database get backups     # 진행 중인 백업이 없어야 한다. 정기 base backup은 매일 03:00 KST다
h database r2-backup ACCESS_KEY_ID; h database r2-backup SECRET_ACCESS_KEY     # 전
```

1. **쓰는 곳과 때.** 위 조회로 쓰는 곳을 적는다. 진행 중인 base backup, Valkey 백업 Job, 복원 작업이 있으면 끝난 뒤에 한다. 클러스터 밖에서 같은 키를 쓰는 곳(복원 시험 등)이 있는지는 관리자가 안다.
2. **새 토큰.** Cloudflare 대시보드의 R2 → API Tokens에서 새 토큰을 만든다. 권한은 **Object Read & Write**, 대상은 백업 버킷 하나다. 계정 전체 권한으로 넓히지 않는다. Access Key ID와 Secret Access Key를 한 쌍으로 받는다. Secret Access Key는 다시 볼 수 없다([R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/)). 옛 토큰은 아직 철회하지 않는다.
3. **Infisical과 동기화.** 같은 폴더에 `R2_ACCESS_KEY_ID_PREVIOUS`, `R2_SECRET_ACCESS_KEY_PREVIOUS`로 옛 쌍을 옮겨 두고, 두 키를 연달아 새 값으로 바꾼다. `R2_ENDPOINT`는 그대로 둔다. 그리고 바로 동기화한다.

   ```bash
   kubectl -n database annotate externalsecret r2-backup force-sync="$(date +%s)" --overwrite
   kubectl -n database get externalsecret r2-backup                              # SecretSynced
   h database r2-backup ACCESS_KEY_ID; h database r2-backup SECRET_ACCESS_KEY     # 둘 다 전과 다름
   # 원본의 해시 앞부분. 위 두 값과 차례로 같아야 한다. 돌려 보지 않은 명령이다
   # 먼저 infra/README.md 2절의 백업 폴더 준비를 이 셸에서 한다(위 "알아 둘 것")
   infisical run --silent --log-level=error --projectId="$HOMELAB_PROJECT_ID" --env=prod --path=/platform/backup -- \
     bash -c 'printf %s "$R2_ACCESS_KEY_ID" | sha256sum | cut -c1-12; printf %s "$R2_SECRET_ACCESS_KEY" | sha256sum | cut -c1-12'
   ```

   1단계에서 찾은 다른 ExternalSecret도 같은 방법으로 동기화하고 견준다. 해시가 같아도 키 쌍이 맞는지는 다음 단계가 말해 준다.
4. **새 키로 백업과 WAL.** 3단계에서 두 해시가 원본과 같아진 것을 본 뒤 15초 넘게 기다렸다가 새 백업을 만든다. 그보다 일찍 시작한 백업은 옛 키를 읽었을 수 있다([restore.md](restore.md) 2절의 온디맨드 Backup과 같은 모양이다).

   ```bash
   B=rotate-$(date -u +%Y%m%d%H%M%S)
   kubectl -n database create -f - <<EOF
   apiVersion: postgresql.cnpg.io/v1
   kind: Backup
   metadata: { name: $B, namespace: database }
   spec: { cluster: { name: pg }, method: plugin, pluginConfiguration: { name: barman-cloud.cloudnative-pg.io } }
   EOF
   kubectl -n database get backup "$B" -o custom-columns='PHASE:.status.phase,STARTED:.status.startedAt,STOPPED:.status.stoppedAt'   # completed
   ```

   그렇게 기다린 뒤 시작한 이 백업이 `completed`면 base backup과 그 끝의 WAL이 새 키로 올라간 것이다(백업은 시작할 때 읽은 자격을 끝까지 쓰고, `pg_backup_stop`은 끝 WAL이 아카이브될 때까지 기다린다. restore.md 2절). 지표로도 본다: `barman_cloud_cloudnative_pg_io_last_available_backup_timestamp`가 앞으로 가고, `cnpg_pg_stat_archiver_last_archived_time`이 `cnpg_pg_stat_archiver_last_failed_time`보다 뒤다. 3단계 전에 시작한 백업이 끝난 것은 새 키의 확인이 아니다. Valkey 쪽이 있으면 새로 시작한 백업 Job의 성공을 본다.

   실패하면 5단계로 가지 않는다. 옛 쌍(`_PREVIOUS`)을 두 키에 함께 되돌리고 동기화한 뒤 백업 하나로 복구를 확인한다. 한 키만 되돌리지 않는다.
5. **옛 토큰 철회.** 4단계가 끝나고, 옛 키로 시작한 작업이 남지 않았을 때 Cloudflare에서 옛 토큰을 지운다. **[미확인] 지금 화면에서 토큰을 지우는 자리는 관리자가 본다.** 버킷이나 객체를 지우는 일이 아니다. 지운 뒤 두 가지를 본다. 첫째, 4단계의 백업을 한 번 더 만들어 `completed`를 보고 `PGBackupStale`과 `WALArchiveFailing`이 울리지 않는지 본다. 둘째, 옛 키가 정말 거절되는지 본다. 새 키가 되는 것은 옛 키가 죽었다는 증거가 아니다. 옛 키 쌍(`_PREVIOUS`)으로 백업 버킷에 읽기 요청 하나를 보내 인증 거부(HTTP 401이나 403, `InvalidAccessKeyId`·`AccessDenied` 같은 응답)가 오는지 본다. 객체 없음(404)이나 연결 실패는 거부가 아니다. **[미확인] 값을 화면에 내지 않고 이 요청을 보낼 도구는 관리자가 정한다**(이 저장소가 고정한 S3 도구는 없다). 거부를 확인하지 못했으면 `_PREVIOUS`를 지우지 않고 "철회 확인 미완료"로 적는다. 거부를 확인한 뒤에 `_PREVIOUS` 두 키를 지우고, 복구 자산 내보내기를 갱신하고, [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 줄을 남긴다.

**도중에 실패하면.** 철회 전이면 옛 쌍을 되돌린다(4단계 끝의 방법). 철회한 뒤에는 옛 키를 되살릴 수 없으니 새 토큰을 다시 만들어 3단계부터 한다. 키가 틀린 채로 두면 WAL이 아카이브되지 못하고 쌓여 루트 디스크를 채운다. 백업을 거듭 만들어 밀어붙이지 말고 맞는 키부터 되돌린다.

**유출이 의심되면.** 옛 토큰을 먼저 철회하고 새 키를 넣는다. 새 키가 들어갈 때까지 백업과 WAL 아카이브가 멈춘다. 유출된 키는 되돌릴 값으로 쓰지 않는다.

## 3i. 올리브 내부 인증서

**발급 기관의 교체·폐기·키 유출 대응 절차는 아직 이 절에 없고, 운영은 그 절차 없이 켰다(D-287).** 시험 클러스터의 연습(D-284)은 2026-12-25에 끝났고, 연습한 절차를 이 절에 싣는 일이 남았다. 싣기 전에 키가 새면 적어 둔 절차 없이 대응하게 된다. 바로 쓸 수 있는 것은 정지다(아래 "그때까지 키가 새면"). 상태 확인은 `tools/olive-pki/status.sh`가 한다(아래 "상태 확인 명령"). 발급 범위 거절 시험과 상태 확인은 VM에서 실제 응답으로 돌렸다(아래 "VM 실측"). 인증서 선언은 클러스터마다 켜고, 최초 발급은 VM에서 먼저 한다. VM은 운영과 같은 main을 읽지만 켜짐·세대 값이 클러스터마다 따로 넘어가 VM만 켤 수 있다(아래 "알아 둘 것"). 어느 클러스터가 켰는지는 그 클러스터의 `platform/root/values-<클러스터>.yaml` `cluster.olive.pki.enabled`가 정하고, CI가 그 값을 `tools/ci/olive.ts`의 `OLIVE_CLUSTER_STATE` 표와 대조한다. VM은 발급 범위를 좁히기 전부터 켰다(D-132). 범위는 승인 규칙 플러그인이 좁히고(D-207, 아래 "발급 범위"), 그 동작은 VM 거절 시험으로 확인했다(아래 "VM 실측"). 이 절에는 선언의 관계, 상태 확인이 봐야 할 것, 쓰는 절차가 지켜야 할 조건만 있다.

**그때까지 키가 새면**

발급 기관 키나 감독의 지시 서명 키가 샜다고 의심되면 원인을 찾기 전에 먼저 정지한다. 정지는 관리자에게 묻지 않고 한다.

1. **정지:** [olive-prod.md](olive-prod.md) 5절의 정지 블록을 돈다. 운영 문맥과 노드를 먼저 대조한 뒤 `homelab olive stop on --apply`와 `homelab olive stop verify`를 부른다. 감독과 세션이 내려가고 자물쇠가 새 파드를 막는다. **정지 명령이 0이 아니면 뒤의 `verify`가 0이어도 정지된 것으로 보지 않는다**(결과를 읽는 법과 `sandbox`가 함께 잠기는 함정도 같은 절).
2. **풀지 않는다.** 풀면 샌 키를 믿는 채로 다시 뜬다. 접수를 닫은 채 연결만 확인하는 CLI 명령도 아직 없다(D-285).
3. **관리자에게 알리고, 키를 바꾸거나 지우는 일은 답을 받은 뒤에 한다.** 순서는 아래 "쓰는 절차가 지켜야 할 조건" 4~11을 지켜 그때 정한다.

- **정지가 하지 못하는 것:** 샌 키를 무효로 만들지 않는다. 발급 기관(Certificate, Secret, ClusterIssuer)은 그대로 남고, Git 신뢰 묶음도 그 발급 기관을 계속 믿는다. 봇은 내려가지 않고 같은 묶음으로 감독에 연결을 되풀이한다.
- **봇의 연결까지 끊으려면** 현관을 끄는 되돌림 PR을 병합한다([olive-prod.md](olive-prod.md) 3.5 "되돌리기"). 이 PR은 서명 키 Secret 둘을 지우므로 정지한 뒤, 병합 전에 관리자에게 묻는다(같은 문서 3절 머리).
- **함정: 발급 기관 Secret부터 지우지 않는다.** Certificate가 남아 있으면 cert-manager가 같은 이름으로 새 키를 낸다(아래 "끄는 것은 폐기가 아니다").
- 모델 토큰이 샌 것이면 이 절이 아니라 [olive-prod.md](olive-prod.md) 4절 6번이다. 정지한 뒤 토큰을 철회한다.

**관리자가 정한 것.** mTLS와 효과별 Ed25519 서명, 인증서를 클러스터 cert-manager의 올리브 전용 발급 기관에서 낸다는 것(D-58), 발급 범위를 승인 규칙으로 좁히는 것(D-207), 수명과 교체 주기(D-290)다. 수명은 `platform/olive/values.yaml` `pki`의 값 그대로이고, 정기 교체 없이 키가 샜을 때와 발급 기관 만료 1년 전 갱신 때만 바꾼다. **발급 기관 키를 두는 자리(`cert-manager` 네임스페이스의 Secret)와 인증서 신원 규칙은 여기에 들지 않는다.** 차트의 지금 값이고, D-58대로 관리자가 배포 PR에서 본다. 대상 클러스터에서 처음 켜기 전에 끝낼 것과 발급 뒤에 활성화 PR이 순서대로 확인할 것의 목록은 [PR #1328](https://github.com/ukyi-app/homelab/pull/1328) 본문에 있다.

**인증서가 가는 길.** 발급 기관 `olive-internal-ca-g<세대>`는 `cert-manager` 네임스페이스의 Certificate이고 키는 같은 이름의 Secret에만 있다. 세대마다 ClusterIssuer `olive-internal-g<세대>`가 있고, leaf는 `pki.ca.activeGeneration` 세대의 ClusterIssuer를 가리킨다. leaf는 `platform/olive/templates/pki-leaf.yaml`이 낸다. 감독·실행기·세션의 네임스페이스마다 Certificate `olive-tls`가 Secret `olive-tls`를 만들고, 현관을 켜면 봇 네임스페이스에 `olive-front-door`(Secret `olive-front-door-tls`), 장부 사본을 켜면 `olive-ledger-copy`가 더해진다. 그래서 어느 leaf가 있는지는 그 클러스터 값으로 렌더한 결과가 정한다. 파드에는 `tls.crt`와 `tls.key`만 붙는다. 상대를 확인하는 기준은 `platform/root/values-<클러스터>.yaml`의 `cluster.olive.trustBundlePem`에서 만든 ConfigMap이다. 대상 네임스페이스마다 `olive-trust`(`templates/pki-trust.yaml`), 봇 네임스페이스에는 `olive-link-files`(`templates/front-door.yaml`)다. 장부 사본을 켜면 사본 네임스페이스의 `olive-ledger-copy-trust`(`platform/olive/templates/ledger-copy.yaml`)도 같은 묶음을 쓴다.

**알아 둘 것**

- **발급 범위(D-207).** 올리브 발급 기관(ClusterIssuer)의 요청은 승인 규칙 플러그인(approver-policy)만 승인한다. 규칙은 leaf 대상마다 하나이고 네임스페이스, URI·DNS SAN, 용도, CA 아님, 수명 상한, 지금 세대의 발급 기관을 leaf와 같은 값으로 대조한다(`platform/olive/templates/pki-policy.yaml`). 플러그인을 켠 클러스터의 기본 승인자는 네임스페이스 Issuer(Barman TLS, 올리브 CA bootstrap)만 승인한다(`platform/root/templates/cert-manager.yaml`). 맞는 규칙이 없거나 플러그인이 멈추면 올리브 요청은 서명되지 않고 멈춘다(닫히는 쪽). 규칙 뒤에 남는 길은 `platform/olive/templates/pki-ca.yaml` 머리 주석에 있다. VM에서 규칙이 맞지 않는 요청의 거절과 적용할 규칙이 없는 요청의 미처리를 확인했다(아래 "VM 실측"). 플러그인 중단은 시험하지 않았다. CertificateRequest를 직접 낼 때는 요청자가 해당 규칙을 사용(use)할 수 있어야 하고 요청 내용도 규칙에 맞아야 한다. 진단 네임스페이스에서 생성 권한만 받은 SA의 요청은 미처리였고(T10), 클러스터 관리자(`system:admin`)의 요청은 승인·발급됐다(T11). **함정: 클러스터 관리자는 규칙 사용 권한 검사를 통과해, 직접 낸 요청이 규칙에 맞으면 그 네임스페이스의 올리브 신원을 받는다(T11).** RBAC를 거치지 않는 `system:masters`이기 때문으로 본다(관측한 것은 승인·발급이다).
- **켜짐과 세대 값은 클러스터마다 따로다(D-116).** 운영과 VM의 root는 같은 main을 읽지만, 올리브의 켜짐(`cluster.olive.enabled`, 공용 `components.olive.enabled`와 함께 true일 때만)과 인증서의 켜짐·세대(`cluster.olive.pki.enabled`, `generations`, `activeGeneration`)는 `platform/root/values-<클러스터>.yaml`에서 클러스터마다 넘어간다. `platform/olive/values.yaml`의 같은 값은 차트만 렌더할 때의 기본값이다. 켜지 않은 클러스터의 렌더가 그대로인지는 CI(`tools/ci/olive.ts`의 `olive-cluster-enable`과 클러스터 배선 시험)가 두 root 렌더로 본다. 최초 발급은 VM에서 먼저 하고, 운영은 그 뒤의 운영 켜기 PR이 맡는다. 세대 번호도 클러스터마다 따로 세며, 한 번 쓴 번호를 그 클러스터에서 다시 쓰지 않는다.
- **끄는 것은 폐기가 아니다.** root에서 올리브를 꺼도 자식 Application에 finalizer가 없어 자체 서명 Issuer와 발급 기관 Certificate가 클러스터에 남는다. 그 상태에서 발급 기관 Secret을 지우면 cert-manager가 같은 세대 이름으로 새 키를 낼 수 있다.
- **클러스터별 값.** 운영과 VM은 발급 기관과 지시 서명 키가 서로 달라 공개 값도 다르다. `platform/olive/values.yaml`에 넣지 않고 `platform/root/values-<클러스터>.yaml`의 `cluster.olive`에 넣는다. PR로만 바뀐다. 발급 기관이 생겨야 얻는 값은 `trustBundlePem`이고, `supervisorSigningPublicKeyPem`은 Infisical에 둔 Ed25519 개인 키의 짝이라 발급과 무관하다. 운영 첫 켜기에서는 지시 서명 공개 키를 M1에 넣고, 발급을 확인한 뒤 신뢰 묶음을 M2에 넣는다([olive-prod.md](olive-prod.md) 1.7). 클러스터를 새로 만들면 새 발급 기관이 생겨, 그 클러스터의 묶음 PR이 들어갈 때까지 연결이 거절되고 올리브가 멈춘다(닫히는 쪽이다). 그 PR에 넣을 인증서는 아래 "상태 확인 명령"의 `ca-cert`로 읽는다. Git에 옛 묶음이 남아 있으면 `--rebuilt`를 붙이고, 묶음이 빈 채였으면 붙이지 않는다.
- **만료 감시.** 경보 `CertificateExpiringSoon`·`CertificateExpiringCritical`·`CertificateNotReady`는 Certificate 리소스만 본다. **Git에 고정한 신뢰 묶음의 만료는 어떤 경보도 보지 않는다.** 선언의 규칙(leaf 수명 < `ca.renewBeforeHours`)은 발급 기관이 제때 갱신될 때의 여유일 뿐이고, 갱신이 오래 실패하면 cert-manager는 발급 기관보다 오래 사는 leaf도 낸다. 실제 서명 발급 기관의 남은 기간과 묶음의 만료는 아래 상태 확인의 조건 4·5가 다룬다.

**상태 확인이 봐야 할 것**

`tools/olive-pki/status.sh`가 지키는 조건이다. 명령을 고칠 때도 아래를 모두 지킨다.

1. **지금 서명하는 발급 기관.** leaf의 `issuerRef`가 가리키는 실제 ClusterIssuer를 읽고, 그 `spec.ca.secretName`이 가리키는 Secret을 따라간다. 세대 번호로 Secret 이름을 지어내지 않는다.
2. **발급 기관 하나로 검증.** 모든 leaf가 그 발급 기관 인증서 한 장만 믿었을 때 검증되어야 한다. 호스트의 기본 신뢰 저장소를 쓰지 않고, 입력이 정확히 인증서 한 장인지 인증서로 읽어서 판정한다.
3. **leaf Secret의 위치.** leaf Secret은 Certificate의 `spec.secretName`에서 읽는다.
4. **발급 기관의 남은 기간.** 지금 서명하는 발급 기관의 남은 기간을 모든 leaf Certificate에 선언된 수명의 최댓값과 비교한다.
5. **Git에 고정한 묶음.** `cluster.olive.trustBundlePem`의 인증서 수와 각 인증서의 만료를 보고, 모든 지문이 승인한 세대의 발급 기관과 같은지 대조한다. 모양만 맞는 PEM도 렌더를 통과한다.
6. **읽기 실패.** 어느 읽기든 실패하면 확인 전체가 실패로 끝난다. 일부를 출력한 뒤 실패한 읽기, 깨진 PEM, 빈 입력도 성공으로 끝나지 않는다.
7. **필요한 권한.** 발급 기관 Secret의 `tls.crt`를 읽으려면 그 Secret의 `get` 권한이 든다. 이 권한은 같은 Secret의 `tls.key`도 읽을 수 있어, 출력에 공개 인증서만 남겨도 이 확인을 맡는 주체는 발급 기관 키를 읽을 수 있는 주체다. **함정: kubectl의 `-o jsonpath`·`-o custom-columns`는 Secret 전체를 받은 뒤 칸을 고른다.** `tls.crt` 칸만 골라도 응답에는 `tls.key`가 실린다. 그래서 읽는 Secret은 대상 목록의 단건 조회로만 하고, 그 밖의 Secret은 이름만 필요하면 메타데이터 전용 요청(Accept `application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1`, 단건은 `as=PartialObjectMetadata`)으로 보며 Secret 목록을 본문째 받지 않는다.
8. **실제 신뢰 묶음.** 신뢰 묶음을 담은 실제 ConfigMap 모두(위 "인증서가 가는 길")에 든 묶음이 Git에 고정한 묶음과 같고, 지금 서명하는 발급 기관을 포함한다. 하나라도 다르거나 빠지면 실패다.

**상태 확인 명령**

관리자의 kubeconfig(`host/install.sh`가 쓴 `~/.kube/<KUBE_CONTEXT>.yaml`)로 돈다. 운영은 운영 호스트에서만 돈다(아래). 기대 대상은 `origin/main`을 그 클러스터 값(`platform/root/values-<클러스터>.yaml`)으로 렌더한 결과라, 먼저 `git fetch origin`을 한다. 승인 목록(`status.sh`의 `approved_secrets`)과 대상 신원(`host/clusters/<클러스터>.env`)은 렌더와 달리 실행하는 작업 트리에서 읽으므로, 그 작업 트리가 `origin/main`과 같은지 `git diff --exit-code origin/main -- tools/olive-pki host/clusters`(종료 0)로 먼저 본다. **함정: 렌더만 새 `origin/main`이고 스크립트가 옛 판이면 승인 목록이 렌더와 달라 23으로 멈춘다.** `--expect-fp`는 관리자가 승인한 발급 기관 지문이고 클러스터에서 읽은 값을 넣지 않는다. 꼴은 `openssl x509 -noout -fingerprint -sha256`이 내는 SHA256 지문(`AB:CD:…`, 콜론으로 나눈 32바이트)이고, 세대 전환 중처럼 승인한 세대가 여럿이면 `--expect-fp`를 세대마다 반복한다. `check`·`check-secrets`의 묶음은 언제나 Git(`cluster.olive.trustBundlePem`)이고 파일 묶음(`--bundle-file`)은 `bundle` 단계만 받는다.

```bash
# 1) 클러스터 없이: 승인한 Secret 목록과 렌더의 읽을 대상 대조
bash tools/olive-pki/status.sh targets --cluster vm
# 2) Secret 없이: 조건 1·3·4·5·6·8, 쓰는 절차 조건 8(남은 발급 기관 Certificate)·11(승인 규칙과 승인 사유)
bash tools/olive-pki/status.sh check --cluster vm --expect-fp <승인한 발급 기관 SHA256 지문>
# 3) Secret 단건 읽기(관리자 승인 뒤): 조건 2·7, 쓰는 절차 조건 3·10(세대별 UID·생성 시각·지문·공개 키)을 더한다
bash tools/olive-pki/status.sh check-secrets --cluster vm --expect-fp <승인한 발급 기관 SHA256 지문>
```

신뢰 묶음에 넣을 인증서를 읽는 명령이 하나 더 있다(Secret 둘, 관리자 승인 뒤). 지금 서명하는 발급 기관의 subject·만료·지문과 PEM 한 장을 낸다.

```bash
# 처음 발급(묶음이 빔). 묶음이 빈 채로 클러스터를 다시 만들었을 때와, 묶음에 있는 발급 기관의 인증서를 다시 읽을 때도 같다
bash tools/olive-pki/status.sh ca-cert --cluster <클러스터>
# 클러스터를 다시 만들어 Git에 옛 묶음이 남았을 때만
bash tools/olive-pki/status.sh ca-cert --cluster <클러스터> --rebuilt
```

- **기대 결과:** 종료 코드 0. `targets`는 `결과: 같음`, `check`는 `결과: 통과(읽은 Secret 0개)`, `check-secrets`는 `읽은 Secret <세대 수 + leaf 수>개`(VM: `generations`의 세대마다 발급 기관 Secret 하나와 leaf 다섯. 세대가 하나면 6개, 교체 중 둘이면 7개)와 `결과: 통과`로 끝난다. **예외: 유출 대응에서 서명 세대만 새 세대로 옮기고 신뢰 묶음은 아직 옛 세대인 동안에는 `check`가 0이어도 `check-secrets`는 16(`Git 묶음에 서명하는 발급 기관(…)이 없다`)으로 끝나는 것이 정상이다.** 이때 읽은 것은 발급 기관 Secret뿐이고 leaf는 검증하지 않았다. 같은 16이라도 `--expect-fp 목록 밖`은 정상이 아니다. 0이 아니면 코드가 원인이다(스크립트 머리의 종료 코드 표). 읽기 실패는 11, 렌더와 다른 발급 기관·Certificate는 19, 렌더와 다른 신뢰 묶음 ConfigMap(빠짐·더함·내용)은 17이다. 23은 두 자리에서 난다. 첫 Secret 요청 전 대조(승인 목록 = 렌더 = 실제)에서 나면 Secret을 하나도 읽지 않은 것이고, 다 읽은 뒤 대조(읽은 목록 = 승인 목록)에서 나면 메시지가 "다 읽은 뒤 대조"로 시작하고 이미 읽은 목록을 낸다.
- **세대·승인 규칙 확인(쓰는 절차 조건 3·8·10·11):** `check`는 올리브 ClusterIssuer와 `cert-manager` 네임스페이스의 올리브 발급 기관 Certificate 목록이 렌더와 같은지(남은 옛 세대는 19. 라벨이 지워져도 라벨 쌍, 세대 이름 꼴, CA Secret 이름 중 하나가 맞으면 올리브 것으로 보고, 그래서 ClusterIssuer는 라벨로 거르지 않은 클러스터 전체 목록을 읽는다), 올리브 ClusterIssuer를 고르는 승인 규칙(라벨 없는 규칙과 와일드카드 포함)의 이름과 `spec.selector.issuerRef`가 렌더와 같은지(26), leaf마다 최신 CertificateRequest의 Approved 사유가 `policy.cert-manager.io`인지 본다. 최신은 그 Certificate UID를 소유자로 가리키는 요청 가운데 주석 `cert-manager.io/certificate-revision`이 가장 큰 것이고, 그 요청이 지금 세대 ClusterIssuer(이름·kind, `issuerRef.group`은 생략·빈 값이면 `cert-manager.io`)의 요청이어야 하고, 그 리비전이 Certificate의 `status.revision`(발급을 마친 리비전)보다 작지 않아야 한다. 다른 승인자의 승인은 27, 거절은 28, Approved·Denied 조건이 없음은 29다(맞는 규칙이 없을 때도, 아직 처리 전이거나 플러그인이 멈췄을 때도 같은 모양이라 원인은 이벤트로 가린다). 최신을 정할 수 없음(요청 없음, 최대 리비전의 요청이 여러 개), 최신이 지금 세대의 요청이 아님, 최신이 발급 리비전보다 오래됨(발급 리비전 없음 포함)은 30이다. `check-secrets`는 렌더의 모든 세대 발급 기관 Secret을 단건 GET으로 한 번씩 읽어, 같은 응답에서 세대마다 UID·생성 시각·인증서 지문·공개 키(SPKI) SHA-256을 내고, 세대끼리 공개 키가 같으면 24, 렌더의 세대 Secret이 없으면(NotFound) 25, 그 밖의 읽기 실패는 11로 멈춘다. 공개 키가 다르다는 것만으로 새로 만든 키라는 증거는 아니므로(조건 10), 낸 UID·생성 시각을 교체 시작 기록과 대조한다. **세대를 더하거나 빼는 PR은 `status.sh`의 `approved_secrets`도 같은 PR에서 바꾼다.** 렌더의 세대 Secret이 승인 목록과 다르면 ci 단계 `olive-pki status`(23)가 실패한다.
- **대상 고정:** 대상 신원은 `--git-ref`가 아니라 스크립트가 든 작업 트리의 `host/clusters/<클러스터>.env`에서 읽는다. 그 파일은 셸로 실행하지 않고 `KEY="리터럴"` 줄만 읽는다(치환식·중복이면 20). 첫 원격 호출 전에 kubeconfig의 API 주소가 저장소 값으로 만든 기대 주소(VM은 `https://<vm.env NODE_IP>:6443`, [vm.md](vm.md) 3절. 운영은 `https://127.0.0.1:6443`)와 같은지, 다른 클러스터 kubeconfig의 주소와 다른지 보고, 모든 호출에 기대 주소와 context(`KUBE_CONTEXT`)를 넘긴다. 노드가 그 파일의 `NODE_NAME` 하나가 아니면 10으로 멈춘다.
- **운영은 운영 호스트에서만 돌린다(D-288).** 기대 주소가 `https://127.0.0.1:6443`이고, `host/install.sh`가 쓴 운영 호스트의 kubeconfig만 이 주소를 쓴다. 관리자 기기의 kubeconfig는 주소가 MagicDNS 이름이라 `check`·`check-secrets`·`ca-cert --cluster prod`가 첫 원격 호출 전에 10으로 멈춘다. 이 10은 렌더 같은 앞선 검사를 통과한 뒤의 판정이다. 인증서 선언이 꺼져 있으면 셋 다, 신뢰 묶음이 빈 M1에서는 `check`·`check-secrets`가 주소를 보기 전에 19로 멈춘다. 그래서 M1 뒤에는 `ca-cert`만, M2 뒤에는 셋 다 쓴다. **함정: `127.0.0.1`은 어느 기기에서나 자기 자신이다.** 다른 클러스터의 API가 그 주소로 닿으면 노드 이름이 `host/clusters/prod.env`의 `NODE_NAME`과 달라 첫 조회 뒤에 10으로 멈춘다.
- **`ca-cert`는 서명하는 발급 기관의 지문을 Git 신뢰 묶음과 견준다.** `--git-ref` 렌더의 `trustBundlePem`을 `check`와 같은 함수로 읽는다. 묶음이 비었거나 지문이 묶음에 있으면 PEM을 내고 결과 줄에 어느 쪽인지 밝힌다. **묶음이 있는데 지문이 없으면 PEM을 내지 않고 16으로 멈춘다.** 클러스터를 다시 만들었거나, 발급 기관 인증서가 같은 키로 갱신됐거나, 발급 기관이 뜻밖에 바뀐 것이다. 지문은 인증서마다 달라 같은 키로 갱신해도 16이 난다. 그때는 `--rebuilt`를 쓰지 않고 아래 "쓰는 절차가 지켜야 할 조건" 7을 따른다. **갱신 절차는 아직 없고**, 조건 7이 요구하는 새 인증서의 PEM을 `ca-cert`는 `--rebuilt` 없이 내지 않는다. `--rebuilt`는 클러스터를 다시 만든 것을 알 때만 붙이고, 그때는 Git 묶음에 없는 발급 기관의 PEM을 낸다. 묶음이 비었거나(클러스터에 닿기 전) 지문이 묶음에 있는데 붙이면 19로 거절한다. **함정: 스크립트는 클러스터를 정말 다시 만들었는지 확인하지 못한다. 다시 만든 적이 없는데 16이 나면 `--rebuilt`를 붙이지 말고, 같은 키 갱신인지 발급 기관이 바뀌었는지부터 가린다.** **함정: 견주는 대상은 고른 Git 렌더의 묶음이고 클러스터의 ConfigMap이 아니다.** 있는 묶음은 승인 지문을 넣은 `check-secrets`로 확인한다. 대상 고정, 발급 기관 Certificate 대조, 승인 목록·렌더·실제 대조, Secret 읽기는 `check-secrets`와 같고, 읽는 Secret은 지금 서명하는 발급 기관과 감독 leaf 둘이다. 감독 leaf가 그 발급 기관으로 검증되고 아래 선언 대조를 통과한 뒤에만 PEM을 낸다. **승인 지문과는 대조하지 않는다.** 낸 지문이 승인된 뒤 묶음에 넣고 `check-secrets`로 확인한다. 운영을 처음 켤 때는 `--rebuilt` 없이 성공 모양으로 끝난 `ca-cert`의 지문을 승인된 것으로 본다(D-289, [olive-prod.md](olive-prod.md) 3.3 (1)). 그 밖의 지문은 관리자가 승인한다.
- **읽은 인증서를 렌더의 선언과 대조한다(19).** `check-secrets`와 `ca-cert`는 서명 검증만으로 통과시키지 않는다. leaf는 subject, SAN 전부, keyUsage, extendedKeyUsage가 렌더의 그 Certificate 선언과 정확히 같아야 한다(더 있어도 다름). 읽는 모든 세대의 발급 기관 Secret은 CA 인증서이고(아니면 13) CN이 그 세대 Certificate의 `commonName`이어야 한다. 교체 중의 다음 세대는 신뢰 묶음에 들기 전에도 통과한다.
- **`check`는 Secret을 요청하지 않는다.** 발급 기관의 남은 기간은 발급 기관 Certificate의 `status.notAfter`로 본다.
- **`check-secrets`와 `ca-cert`는 관리자 승인을 받고 돌린다. 운영에서 돌리는 것도 매번 관리자 승인이 든다.** 운영을 처음 켜는 동안의 실행은 이미 승인됐다(D-289). 읽는 Secret은 `status.sh`의 `approved_secrets` 목록의 단건 GET뿐이고, 그 목록·렌더의 대상·실제 대상이 셋 다 같을 때만 읽는다. Secret 목록은 어떤 꼴로도 요청하지 않는다. **함정: `-o jsonpath`로 `tls.crt`만 골라도 kubectl은 Secret 전체(`tls.key` 포함)를 받는다(조건 7).** 스크립트는 키를 출력·저장하지 않지만 키는 kubectl 메모리까지 온다. 인증서 선언이 꺼진 클러스터는 19로, 승인 목록이 빈 클러스터는 23으로 멈추고, 둘 다 Secret을 읽지 않는다. **함정: kuberc가 `allow-missing-template-keys`를 끄면 `tls.crt`가 없는 Secret에서 kubectl이 오류 진단에 객체 전체를 낸다.** 스크립트는 누락 허용을 명시하고 Secret 요청의 kubectl 오류 출력을 버려 자체 메시지만 낸다. 차트·클러스터 값이 바뀌어 승인 목록과 렌더가 갈라지면 ci 단계 `olive-pki status`가 실패한다.

**VM 실측(2026-12-21)**

VM의 발급 기관 세대 1에서 올리브를 정지한 채 돌렸다(cert-manager `v1.21.3`, 승인 규칙 플러그인 `v0.29.0`). 실행 기록은 [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)의 2026-12-21 15:58:59~16:06 줄이다. 확인에 쓴 스크립트는 이 저장소에 없다.

거절 시험은 사례마다 Certificate·Ingress·CertificateRequest를 만들고 요청마다 125초 넘게 지켜본 뒤 지웠다. "미처리"는 Approved·Denied 조건이 없고 같은 요청에 `Unprocessed` 이벤트가 있는 것이다. "컨트롤러"는 cert-manager 컨트롤러 SA로, Certificate에서 만들어진 요청의 요청자다. 대상 발급 기관은 T9·T13 말고는 지금 세대의 ClusterIssuer다.

| 사례 | 바꾼 것 | 결과 | 요청자 |
|---|---|---|---|
| T1 | 시험 네임스페이스에서 감독 신원의 Certificate | 미처리 | 컨트롤러 |
| T2 | 시험 네임스페이스의 Ingress에 `cert-manager.io/cluster-issuer` 애너테이션 | ingress-shim이 Certificate를 만들었고 그 요청은 미처리 | 컨트롤러 |
| T3 | 진단 네임스페이스에서 다른 신원(감독 URI) | Denied(`policy.cert-manager.io`) | 컨트롤러 |
| T4 | 진단, CA 요청(`isCA: true`) | Denied(`policy.cert-manager.io`) | 컨트롤러 |
| T5 | 진단, 다른 용도(server auth) | Denied(`policy.cert-manager.io`) | 컨트롤러 |
| T6 | 진단, 긴 수명(8760h) | Denied(`policy.cert-manager.io`) | 컨트롤러 |
| T7 | 진단, 남는 칸(commonName) | Denied(`policy.cert-manager.io`) | 컨트롤러 |
| T8 | 진단, 다른 키(RSA 2048) | Denied(`policy.cert-manager.io`) | 컨트롤러 |
| T9 | 진단, 없는 세대의 ClusterIssuer(`olive-internal-g2`) | 미처리 | 컨트롤러 |
| T10 | 진단에 CertificateRequest 직접 생성, 만들기 권한만 받은 SA | 미처리 | 그 SA |
| T11 | 진단에 CertificateRequest 직접 생성, 클러스터 관리자(`system:admin`) | **Approved(`policy.cert-manager.io`)·발급** | `system:admin` |
| T12 | 정상 대조: 진단 leaf와 같은 내용의 Certificate | Approved(`policy.cert-manager.io`)·발급 | 컨트롤러 |
| T13 | 시험 네임스페이스의 자체 서명 Issuer로 무관한 인증서, 발급 뒤 DNS 이름을 바꿔 재발급 | 두 번 모두 Approved(`cert-manager.io`, 기본 승인자)·발급 | 컨트롤러 |

**cert-manager `v1.22.0` 에서 다시 봄(2026-12-30, VM, 발급 기관 세대 3, 승인 규칙 플러그인 `v0.29.0`):** T1과 T3~T9의 결과가 위와 같았다(Denied 여섯, 미처리 둘, 발급 0). T1은 새 네임스페이스 대신 `cnpg-system` 에서 했다. 정상 쪽은 `olive-reader` 의 leaf와 Barman 클라이언트 인증서를 다시 발급해 각각 `policy.cert-manager.io` 와 `cert-manager.io` 로 승인된 것을 봤다. T2, T10, T11은 다시 하지 않았다.

- **T11:** 위 "발급 범위"의 함정이다.
- **T12:** 올리브 네임스페이스에 Certificate를 만들 수 있는 주체는 그 신원을 받는다(`pki-ca.yaml` 머리 "직접 배포"의 실측).
- **T2:** ingress-shim이 만든 Certificate와 그 Certificate에서 파생된 요청·임시 키 Secret은 시험이 만든 객체 목록 밖이라, 목록을 대조한 뒤 시험 네임스페이스째 지워 정리했다.
- **재지 않은 것:** 플러그인이 멈췄을 때 요청이 서명되지 않고 멈춘다는 것(Argo CD selfHeal이 플러그인을 곧 되돌려 그대로는 잴 수 없다).

상태 확인은 두 단계로 돌렸다. 첫 단계는 노드 하나를 확인한 뒤 Secret을 읽지 않고 Certificate와 그 상태, ClusterIssuer, ConfigMap을 봤다. 둘째 단계는 대상 목록의 Secret만 단건으로 읽는다. 대상 목록(leaf, 발급 기관, 신뢰 묶음 ConfigMap, 읽을 Secret)은 origin/main `232a4c80`을 그 클러스터 값으로 렌더한 결과에서 얻어 실제 클러스터와 대조했다. 결과는 모두 통과다.

- **조건 1·3:** leaf 5개의 issuerRef는 모두 ClusterIssuer `olive-internal-g1`이다. 이 발급 기관의 `spec.ca.secretName`은 `olive-internal-ca-g1`이고 Secret은 `cert-manager` 네임스페이스에 있다. 각 leaf의 Secret 이름은 해당 Certificate의 `spec.secretName`에서 읽어 렌더 결과와 대조했다.
- **조건 2:** 발급 기관 인증서 한 장만 믿고 leaf 5개가 모두 검증됐다.
- **조건 4:** 발급 기관 남은 기간 3647일, leaf 선언 수명의 최댓값 720h.
- **조건 5:** Git 묶음은 인증서 1장, 만료 2036-12-15, 지문 `A1:0E:8F:70…52:F8`로 승인한 세대 1의 발급 기관과 같다.
- **조건 6:** 실패 쪽은 가짜 API 응답과 음성 입력으로 확인했다(빈 묶음, 깨진 PEM, 인증서 두 장, 다른 지문, 만료, 일부 출력 뒤 읽기 실패, ConfigMap 불일치·빠짐, 권한 없음 등).
- **조건 7:** 읽은 Secret은 발급 기관 하나와 leaf 다섯이다. kubectl jsonpath로 읽어 응답에는 `tls.key`가 실렸고, 값을 고르거나 저장·출력하지 않았다. 돌린 주체(클러스터 관리자)는 발급 기관 키를 읽을 수 있다.
- **조건 8:** 신뢰 묶음 ConfigMap 5개(`olive-trust` 넷과 봇 네임스페이스의 `olive-link-files`)가 모두 Git 묶음과 바이트까지 같다.

**쓰는 절차가 지켜야 할 조건**

교체, 폐기, 유출 대응 절차를 더할 때 아래를 모두 지킨다. 절차가 아니라 조건이다.

1. **대상 확인.** 쓰기와 삭제마다 바로 앞에서 기대한 context와 노드를 확인하고, 실패하면 그 블록 전체가 멈춘다. 확인과 쓰기를 서로 묶이지 않은 줄로 두지 않는다.
2. **세대 검증.** 모든 leaf가 목표 세대 하나만 믿었을 때 검증된 뒤에 다음 단계로 간다. 되돌린 뒤에 다시 시작할 때도 같다.
3. **삭제 대상.** 지우기 전에 지울 것이 이번 교체의 옛 세대인지 확인한다. 교체를 시작할 때 대상 클러스터, 세대 번호, Secret의 UID, 공개 키 지문을 기록하고, 삭제 직전에 그 기록과 같은지, 그 Secret을 가리키는 Issuer·ClusterIssuer가 남지 않았는지 본다. 확인 뒤 Secret이 다시 만들어졌으면 멈춘다.
4. **유출 대응의 시작.** [supervisor.md](../plans/2026-11-13-olive/supervisor.md) 7.3절과 7.4절의 비상 정지 증거(자물쇠, 실행 파드 소멸)가 확인된 지점에서만 시작한다. 검증에 실패하면 다시 잠그고 실패한 위치를 관리자에게 보고한다.
5. **유출 대응의 재개.** 정지 중에는 "모든 프로세스가 새 묶음을 읽었다"를 요구할 수 없다. 같은 문서 7.6절처럼 접수를 닫은 제한 기동에서 새 연결을 검증하고, 성공한 뒤에 옛 키를 지우고 접수를 연다.
6. **개인 키.** 서명 개인 키를 디스크에 남기지 않는다. `infisical run`으로 읽는 절차는 [infra/README.md](../../infra/README.md) 2절의 백업 폴더 준비(쓰기 불가 확인)를 한 셸에서 하고, 끝난 뒤 그 절의 `backup_files`가 0인지 본다.
7. **같은 키로 갱신한 뒤의 묶음.** 발급 기관 인증서가 같은 키로 갱신되면 옛 인증서와 새 인증서를 함께 묶음에 두되, 옛 인증서의 승인 지문과 만료 전 제거 마감을 함께 적는다. 새 묶음이 모든 프로세스에 전파된 것을 확인한 뒤 옛 인증서를 뺀다. **[미확인]** 같은 키와 subject로 갱신한 인증서가 옛 leaf와 옛 묶음에 양방향으로 맞는지는 재지 않았다.
8. **폐기.** 발급 기관 키를 지우기 전에 그 세대의 발급 기관 Certificate와 ClusterIssuer가 클러스터에서 사라진 것을 확인한다. 모든 세대를 없앨 때는 자체 서명 Issuer까지 확인한다. 발급하는 리소스가 남아 있으면 cert-manager가 같은 세대 이름으로 새 키를 낼 수 있다.
9. **유출된 세대.** 키가 샜으면 옛 세대를 이중 묶음이나 되돌림 대상으로 다시 믿지 않는다. 감독의 지시 서명 키도 함께 샜으면 그 키와 클러스터별 공개 키를 함께 바꾸고 옛 서명이 거절되는 것을 확인한다.
10. **새 세대의 키.** 새 발급 기관 세대를 만들기 전에 예정된 이름의 Secret이 이미 있는지 보고, 발급 뒤에 공개 키 지문을 옛 세대와 비교해 정말 새 키인지 확인한다. 예정된 이름의 Secret이 이미 있으면 그 소유·사용 이력과 승인된 복원인지를 확인하기 전에는 새 키로 받아들이지 않는다. `rotationPolicy: Never`는 있던 키를 다시 쓰므로, 옛 세대와 지문이 다르다는 것만으로는 새로 만든 키라는 증거가 아니다.
11. **승인 규칙.** 세대를 옮긴 뒤 모든 승인 규칙의 `spec.selector.issuerRef.name`이 목표 세대의 ClusterIssuer이고, 모든 leaf의 새 CertificateRequest가 승인 규칙 플러그인으로 승인됐는지(Approved 조건의 사유가 `policy.cert-manager.io`) 본다. 승인도 거절도 없이 멈춘 요청은 고르는 규칙이 없을 때 생기지만, 처리 전이거나 플러그인이 멈췄을 때도 같은 모양이다. 옛 세대의 ClusterIssuer는 남아 있어도 고르는 규칙이 없어 새 요청에 서명하지 않는다.

## 4. 아직 채우지 않은 절

설계 C.6.5 표의 순서를 따른다. 자격을 만드는 티켓이 이 문서에 절을 더한다.

| 자격 | 채우는 티켓 |
|---|---|
| 플랫폼 토큰(Tailscale operator OAuth, Telegram 봇, healthchecks ping URL), Grafana·AdGuard 관리자 | T08a, T08b |
| Terraform 자격(`homelab-admin`의 R2 state 키, Cloudflare 토큰, Tailscale OAuth) | T08a |
