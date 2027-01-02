# 올리브 세션 파드: 시험 클러스터에서 세우기

시험 클러스터(VM)에서 세션 파드(O10)를 세울 때 관리자가 손으로 하는 절차다. 서명 키를 넣고, 세운 뒤 읽기로 확인하고, 저장소 ID를 얻어 등록표에 세션 줄을 넣고, 되돌린다.

- **VM 현관이 꺼져 있으면(`platform/root/values-vm.yaml`의 `cluster.olive.frontDoor`가 false) 4절 6번에서 멈춘다.** 세션 파드 띄우기, 저장소 ID, 등록표 세션 줄, 감독 켜기(1~4절 5번)와 되돌리기(6절)는 할 수 있다. 감독은 현관이 답해야 세션 시작 박자까지 가므로 세션 시작은 현관을 켠 뒤다(7절).
- **운영 클러스터에서는 이 문서가 아니라 [olive-prod.md](olive-prod.md)다**(Infisical prod의 키, 값 PR 셋, 저장소 ID를 `exec`로 읽지 않음).
- 3절의 `homelab olive start --only session`은 관리자 기기의 `homelab` CLI를 그 플래그가 든 판으로 다시 설치한 뒤에만 된다(설치 명령은 `cli/README.md` 머리). 옛 CLI는 `--only`를 모르는 플래그로 거절한다(64).
- 전제: main의 `platform/root/values-vm.yaml` `cluster.olive`에서 `sessionEgress`·`session`·`sessionBody`·`sessionTarget`이 모두 true다. 켜는 차례 검사는 `platform/root/templates/cluster-check.yaml`이 본다.
- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-63(등록표는 관리자가 Infisical에), D-73(실행기 서명 개인 키는 관리자가 만들어 전용 Secret으로), D-197·D-298(감독의 필수 실행기는 활성 세션 줄뿐이고 작업자 실행기 줄은 아니다), D-138(저장소 ID는 exec로 한 줄 읽기, 시험 클러스터 한정 예외 D-117), D-170·D-197(저장소를 비우면 새 저장소 ID로 등록표를 바꾼다). 코드의 원천은 올리브 저장소 README "세션 실행기 진입점"·"감독 진입점"과 `src/supervisor/transport/registry.ts`다.

표시: **[Infisical]** 관리자가 Infisical(dev)에 쓴다. **[쓰기]** 클러스터를 바꾼다(관리자 승인 뒤 관리자가 친다). 표시가 없으면 읽기만 한다. 명령의 `kubectl`은 VM kubeconfig를 가리킨다.

## 1. 클러스터를 세우기 전: Infisical(dev)

### 1.1 세션 실행기 서명 키 [Infisical]

세션 실행기 전용 Ed25519 키쌍을 새로 만든다. 개인 키(PKCS#8 PEM)는 `/olive/executors/session/EFFECT_SIGNING_KEY`에 두고(`platform/olive/templates/executor-externalsecrets.yaml`), 짝 공개 키는 4절의 등록표 줄에 쓴다. 다른 실행기·감독·현관의 키를 다시 쓰지 않는다(등록표가 같은 키를 두 줄에 두면 `key_in_two_roles`·`duplicate_key`로 판 전체를 거절한다).

**없으면 감독도 뜨지 않는다.** ExternalSecret `olive-session/olive-effect-signing-key`(wave 1)가 Ready가 되지 않아 olive Application이 wave 1에서 멈추고, 감독을 포함한 Deployment(wave 2)가 만들어지지 않는다. 그래서 VM을 세우기 전에 넣는다. 폴더가 없으면 그 폴더를 읽는 ClusterSecretStore `infisical-olive-executor-session`도 Ready가 아니다(`platform/olive/templates/clustersecretstore.yaml` 머리 주석).

값이 화면·셸 기록·파일에 남지 않게 개인 키는 블록 안의 셸 변수에만 두고, 셸 내장 `printf`로 파이프에 흘려 Infisical CLI가 표준 입력에서 읽게 한다(`이름=@/dev/stdin`). 명령줄에는 값이 없어 셸 기록과 프로세스 목록에도 남지 않는다. 공개 키는 비밀이 아니어서 출력하되, 개인 키를 넣은 뒤에만 낸다.

먼저 `infisical login`(사람 계정)을 한다. 프로젝트 ID는 bootstrap.md 2.2 vm 1단계와 같은 `HOMELAB_DEV_PROJECT_ID`(homelab-dev 프로젝트 ID)로 받는다. 셸에 그 ID가 다른 이름으로 있으면 같은 셸에서 옮겨 둔다(예: `export HOMELAB_DEV_PROJECT_ID="$HOMELAB_DEV_INFISICAL_PROJECT_ID"`). 비어 있으면 블록이 터미널에서 묻고, UUID 꼴이 아니면 Infisical을 부르기 전에 멈춘다. 빈 ID로 부르면 CLI가 `--projectId`를 다른 곳(`INFISICAL_PROJECT_ID`, `.infisical.yaml`)에서 찾다가 "Please either run infisical init…"으로 실패한다.

```bash
bash -euo pipefail <<'EOF'
# 이 bash의 stdin은 스크립트 자체라 터미널에서 읽는다. ID는 저장소에 두지 않는다
[ -n "${HOMELAB_DEV_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab-dev project ID: ' HOMELAB_DEV_PROJECT_ID </dev/tty
[[ "$HOMELAB_DEV_PROJECT_ID" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
# bootstrap.md 2.2 vm 1단계와 같은 잠금. 로그인 사용자의 CLI 0.45.21은 다룬 값을 ~/.infisical/secrets-backup/에 남긴다
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
# 폴더가 이미 있으면 만들기가 실패한다. 그 실패는 넘기고, 폴더가 정말 없거나 로그인이 안 됐으면 아래 키 넣기가 멈춘다
infisical secrets folders create --env dev --projectId "$HOMELAB_DEV_PROJECT_ID" --path /olive/executors --name session </dev/null \
  || echo "폴더 만들기 실패(이미 있으면 정상). 키 넣기로 간다"
key="$(openssl genpkey -algorithm ed25519)"
# 짝 공개 키: 공개 키 DER의 끝 32바이트(원시 Ed25519 공개 키)를 채움 없는 base64url로. 키를 넣기 전에 셈해 둔다
pub="$(printf '%s\n' "$key" | openssl pkey -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
[ "${#pub}" -eq 43 ] || { echo "공개 키가 43자가 아니다. 키를 넣지 않고 멈춘다"; exit 1; }
printf '%s\n' "$key" | infisical secrets set --env dev --projectId "$HOMELAB_DEV_PROJECT_ID" \
  --path /olive/executors/session --silent 'EFFECT_SIGNING_KEY=@/dev/stdin' >/dev/null
unset key
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
# 여기까지 오면 키 넣기가 성공했다(set -e, pipefail). 실패했으면 이 줄은 찍히지 않는다
echo "공개 키: ${pub}"
EOF
```

- 마지막 줄 `공개 키: …`의 43자를 4절 3번에 쓸 때까지 적어 둔다. 이 줄이 없으면 키 넣기가 실패한 것이다. 등록표는 이 꼴만 받는다: 정규 base64url 43자이고 그 32바이트가 Ed25519 점이어야 한다(아니면 `bad_public_key`, `src/supervisor/transport/registry.ts`).
- **짝을 잃으면 키를 새로 만든다.** 공개 키를 적기 전에 터미널을 닫았거나 블록이 키를 넣은 뒤 멈췄으면 같은 개인 키에서 공개 키를 다시 얻을 길이 이 절차에 없다(개인 키를 읽지 않는다). 위 블록을 다시 돌려 개인 키를 덮어쓴다(`secrets set`은 있는 키를 바꾼다).
- `EFFECT_SIGNING_KEY=@/dev/stdin`으로 표준 입력에서 값을 읽는 꼴은 Infisical CLI 0.45.21에서 이 키로 돌려 확인했다(2026-12-18).

### 1.2 확인 [읽기]

값 없이 이름만 본다. 목록 JSON에는 값도 오지만 `jq`가 이름만 남긴다(bootstrap.md의 같은 꼴). 목록을 읽으면 CLI가 개인 키 값을 백업 폴더에 남기려 하므로 1.1과 같은 잠금 아래에서 읽는다.

```bash
bash -euo pipefail <<'EOF'
[ -n "${HOMELAB_DEV_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab-dev project ID: ' HOMELAB_DEV_PROJECT_ID </dev/tty
[[ "$HOMELAB_DEV_PROJECT_ID" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
# 1.1과 같은 백업 폴더 잠금
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
infisical secrets --env dev --projectId "$HOMELAB_DEV_PROJECT_ID" --path /olive/executors/session --silent -o json \
  --include-imports=false --expand=false </dev/null | jq -r '(. // [])[].secretKey'
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
EOF
```

기대 출력: `EFFECT_SIGNING_KEY` 한 줄.

### 1.3 등록표에는 아직 세션 줄을 넣지 않는다

`/olive/supervisor/EXECUTOR_REGISTRY`의 세션 줄은 4절에서 저장소 ID를 얻은 뒤에 넣는다. 저장소 ID는 세션 파드가 한 번 떠야 생긴다. 먼저 넣으면:

- 대상 표(감독 env `OLIVE_TARGETS`)에 세션 자리가 없을 때(`sessionTarget`이 false인 렌더): 감독이 등록표 적용에서 거절하고(`unknown_target`) **93**으로 끝난다(CrashLoopBackOff). `"active": false`인 줄도 대상 표와 대조하므로 같다.
- 대상 표에 자리가 있어도 세션 파드가 떠 있지 않으면: 활성 세션 줄의 실행기는 감독의 필수 실행기라(D-197) 감독이 복원 2단계에서 접수를 닫은 채 돈다. 나중에 세션 실행기가 붙으면 감독이 **99**로 끝나 다시 뜬다(고장이 아니다).

감독이 쓰는 나머지 Infisical(dev) 값(`/olive/supervisor`의 지시 서명 키와 등록표, `/bot-accounts/<supervisor.account.name>`의 가짜 토큰과 발급 기록 `TOKEN_ISSUE`)은 세션과 상관없이 올리브를 켠 VM에 이미 있어야 한다(`platform/olive/templates/supervisor-externalsecrets.yaml` 머리 주석). 가짜 토큰을 손으로 넣으면 `TOKEN_ISSUE` 는 생기지 않는다. [olive-prod.md](olive-prod.md) 4절 2번의 발급 기록 블록에 `CLUSTER=vm` 을 적어 지어낸 시각을 넣는다.

## 2. 세운 뒤 읽기 전용으로 볼 것

olive Deployment는 Git에서 모두 replicas 0이다(D-38). 장부 초기화(`homelab olive ledger-init --apply`) 뒤에도 **감독은 아직 켜지 않는다.** 세션 파드를 먼저 띄워 저장소 ID를 등록표에 넣은 뒤 4절 5번에서 켠다(감독은 등록표를 기동 때만 읽는다). 플래그 없는 `homelab olive start --apply`는 `start: true` 대상을 모두(감독 → 진단 실행기 → 세션 파드) 켜서 이 차례가 깨지므로 4절 5번 전에는 쓰지 않는다(3절 "함께 켜면").

| 볼 것 | 명령 | 기대 |
|---|---|---|
| 올리브 동기화 | `kubectl -n argocd get application olive` | `Synced`, `Healthy`. `Progressing`에서 멈추면 아래 서명 키 줄 |
| 서명 키 | `kubectl -n olive-session get externalsecret olive-effect-signing-key` · `kubectl get clustersecretstore infisical-olive-executor-session` | `SecretSynced`, Ready `True` 둘 다 |
| 세션 자리 | `kubectl -n olive-session get deploy,pods,pvc` | `session` 0/0, 파드 0개, `executor-store`는 파드가 붙기 전이라 `Pending`. `Bound`면 아래 |
| 출구 프록시 | `kubectl -n olive-egress get deploy,pods` | `egress-proxy` 1/1 Running |
| 감독의 세션 대상 | `kubectl -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_TARGETS")].value}{"\n"}'` | 줄 가운데 `{"namespace":"olive-session","roles":["session"],"target":"session"}` 하나 |
| 감독(4절 5번 전) | `kubectl -n olive-control get deploy,pods` · `homelab olive status` | `supervisor` 0/0, 파드 0개. 떠 있으면 4절 머리의 "감독이 떠 있으면" |

**`executor-store`가 `Bound`이면 옛 세션 저장소가 남아 있다.** 이 PVC는 `Prune=false,Delete=false`라 세션 스위치를 꺼도 지워지지 않는다(6절 3번). 같은 클러스터에서 세션을 다시 켰다면 세션 실행기는 그 저장소와 옛 저장소 ID로 뜬다. 새로 시작하려면 3절 전에 [olive-ledger.md](olive-ledger.md) 2.3절로 보관 폴더에 옮긴다.

감독 로그(`kubectl -n olive-control logs deploy/supervisor`)에는 VM 현관이 꺼져 있으면(`values-vm.yaml`의 `cluster.olive.frontDoor`) 복원 1단계를 되풀이하는 줄이 남고 접수가 열리지 않는다. 고장이 아니다(4절 6번).

## 3. 세션 파드를 처음 띄우기 [쓰기]

`homelab olive start --only session`이 세션 파드 하나만 켠다: 세션 네임스페이스의 "켠 적 있음" 표식을 쓰고 replicas를 0 → 1로 올린다(`cli/src/commands/olive-start.ts`). 감독의 표식·replicas는 읽거나 쓰지 않는다. 감독이 떠 있으면 하지 않는다(4절 머리).

```bash
homelab olive start --only session            # 계획. 첫 줄: 켤 계획: 표식 쓰기 olive-session, replicas 0 → 1 session. 아직 쓰지 않았다
homelab olive start --only session --apply    # 0 켜짐, 3 준비 전(잠시 뒤 같은 명령으로 다시 본다), 1 거절·미완
```

- **정지 중이면 켜지 않는다.** 자물쇠(`olive-stop`)는 고른 대상만이 아니라 모든 정지 대상 네임스페이스에서 보고, 한 곳이라도 걸렸거나 읽지 못하면 아무것도 쓰지 않고 1이다. 정지는 정지 절차로 푼다(`homelab olive stop off --apply`).
- **세션 네임스페이스가 없으면 1이다**(`켤 수 없음: session(네임스페이스 olive-session 없음)`). 세션 값을 켜지 않은 클러스터이거나 kubectl 문맥이 다른 클러스터다. 플래그 없는 `start`처럼 건너뛰고 0을 내지 않는다.
- **감독 없이도 세션 파드는 준비됨이 된다.** 세션 파드에는 readinessProbe가 없고(`platform/olive/templates/session-deployment.yaml`), 세션 실행기는 감독이 없는 동안 끝나지 않고 다시 붙기를 되풀이한다. 그래서 이 차례만으로는 세션 쪽 꺼짐 경보(`OliveDownWhileEnabled`, 표식이 있는데 준비된 파드가 15분 넘게 0)가 울지 않는다. 받기 init 실패 등으로 15분 넘게 준비되지 않으면 운다(5절).
- **감독 쪽 경보:** 감독 네임스페이스에 표식이 없으면(한 번도 켜지 않음) 조용하다. 감독을 켠 적이 있어 표식이 있고 자물쇠 없이 replicas 0이면(정지를 풀고 아직 켜지 않은 때 등) 세션과 상관없이 감독 쪽 꺼짐 경보가 15분 뒤 운다. 4절 5번까지 15분 안에 끝내거나 그 경보를 예상하고 진행한다.

### 함께 켜면: 등록표에 세션 줄이 없는 감독

감독과 세션 파드가 함께 떠서 감독이 세션 줄 없는 등록표를 읽었을 때다. 원천은 올리브 저장소의 각 파일이다.

- **감독은 이 일로 끝나지 않는다(종료 코드 없음).** 대상 표에 세션 자리가 있는데 등록표에 세션 줄이 없는 것은 거절 사유가 아니다. 적용은 줄마다 대조하고 줄이 없는 대상 자리는 보지 않는다(`src/supervisor/transport/registry.ts`).
- **세션 실행기의 연결은 맞춤에서 닫힌다.** 감독이 복원 1단계를 넘기 전에는 정지 세대를 몰라 검증 전에 `unknown_generation`으로 닫고, 넘은 뒤에는 등록표에 그 실행기의 키가 없어 검증이 `unknown_sender`로 거절해 닫는다(`src/supervisor/transport/connections.ts`의 `check`·`envelope`). `"active": false`인 줄도 키를 주지 않아 같다.
- **세션 실행기는 끝나지 않고 다시 붙기를 되풀이한다.** 제어 로그에 `감독 소켓: closed(…)`와 `감독 소켓: retry_scheduled(<ms>)`가 1초에서 두 배씩, 최대 15초 간격으로 남는다(`src/session/runtime.ts`, `src/executor/socket.ts`). 저장소는 감독에 붙기 전에 열리므로 저장소 ID는 이미 생겼다.
- **접수는 실행기와 상관없이 현관이 정한다.** 필수 실행기는 등록표의 활성 세션 줄뿐인데(`src/supervisor/runtime/boot.ts`의 `activeExecutors`) 그 줄이 없으므로, 세션 실행기가 붙지 않은 것으로는 접수를 닫지 않는다. 작업자 실행기의 활성 줄이 있어도 같다(D-298). **함정: 현관이 켜져 있으면 접수는 열리는데 받은 말을 넘길 세션이 없다.** 그때 감독 로그에 `session_policy_missing`이 남는다. VM 현관이 꺼져 있으면(`values-vm.yaml`의 `cluster.olive.frontDoor`) 감독이 복원 1단계를 되풀이해 접수가 열리지 않는다(2절).
- **그 뒤 등록표에 세션 줄을 넣어도 떠 있는 감독은 읽지 않는다.** 감독은 등록표를 기동 때 한 번만 읽고, 감독만 다시 띄우는 CLI 명령이 없다(7절). 그래서 첫 기동은 `--only session`으로 세션 파드만 먼저 띄운다.

### 띄운 뒤 볼 것

이렇게 보여야 한다(읽기만).

| 볼 것 | 명령 | 기대 |
|---|---|---|
| 받기(init `fetch`) | `kubectl -n olive-session logs deploy/session -c fetch` | 끝 줄 `ready: hc <판>, claude <판>`(판은 `platform/olive/values.yaml` `session.fetch`) |
| 첫 기동 | `kubectl -n olive-session get pods` | 새 파드의 첫 기동은 규칙 확인으로 제어가 **94**로 끝나 파드 전체가 한 번 다시 뜬다(`기동 단계 generation에서 멈췄다(rule_probe)`). 그 뒤 2/2 Running |
| 제어 | `kubectl -n olive-session logs deploy/session -c control` | 81~89·70~72 종료가 없다. `store_opened storage=` 줄이 있다(4절 2번). 감독이 없거나 등록표에 줄이 없으면 다시 붙기를 되풀이한다 |

## 4. 저장소 ID와 등록표 세션 줄

감독은 등록표를 기동 때 한 번만 읽는다(`platform/olive/values.yaml`의 `supervisor.registry` 주석). 그래서 이 절은 **감독이 0인 동안** 하고 감독을 마지막에 켠다(작업자 실행기의 D-165 차례와 같다). **감독이 떠 있으면 멈춘다:** 떠 있는 감독을 다시 띄우는 CLI 길이 없다(7절).

1. **세션 파드만 띄운다 [쓰기]:** 3절의 `homelab olive start --only session --apply`. 세션 실행기는 감독 없이도 저장소를 먼저 열어 저장소 ID를 만든다(올리브 README "세션 실행기 진입점" 기동 순서 3).
2. **저장소 ID를 읽는다.** 세션 실행기는 저장소를 연 직후, 감독에 붙기 전에 기동 기록에 저장소 ID를 한 줄 남긴다(올리브 README "저장소 ID 기록 줄", 올리브 #170 뒤의 이미지. `platform/olive/values.yaml`의 `image.digest`가 그 판 이후다).

   ```bash
   kubectl -n olive-session logs deploy/session -c control | grep -m1 'store_opened storage='
   ```

   성공 모양: `olive session-executor: store_opened storage=<UUID>` 한 줄. `storage=` 뒤의 UUID가 저장소 ID다. 이 줄은 기동마다 한 번 나와서, 첫 기동의 94 재시작(3절 표) 뒤에도 지금 컨테이너의 로그에 있다. 비밀이 아니다(실행기가 감독에 보내는 모든 봉투의 `sender`에 실리는 값).

   - **함정: 로그 회전.** 오래 돈 컨테이너는 kubelet의 로그 회전으로 이 줄이 밀려나 아무것도 나오지 않을 수 있다. 저장소 ID를 얻으려고 파드를 다시 띄우지 않는다(같은 저장소라 ID는 같지만 기동이 세대 판단을 다시 돈다).
   - **아무것도 나오지 않으면** 먼저 저장소를 열었는지 본다. 열지 못했으면 줄 없이 83으로 끝난다(5절). 열었는데 줄이 밀려났거나 이미지가 그 판 전이면, 파일을 한 줄 읽는 `kubectl exec`(D-138, 시험 클러스터 한정 예외 D-117)로 읽고 승인 기록에 남긴다. 경로는 `platform/olive/values.yaml` `session.store.mountPath` 아래 `store`다.

     ```bash
     kubectl -n olive-session exec deploy/session -c control -- bun -e 'console.log(require("node:fs").readFileSync("/var/lib/olive-executor/store/storage-id", "utf8").trim())'
     ```

     성공 모양: UUID 한 줄.
3. **등록표 새 판 [Infisical]:** `/olive/supervisor/EXECUTOR_REGISTRY` 문서에서 `revision`을 1 올리고 `executors`에 아래 줄을 더한다. 다른 줄과 `environment`(`vm`, `cluster.olive.registryEnvironment`)는 그대로 둔다.

   ```json
   {"target": "session", "role": "session", "instance": "session", "storage": "<2번의 UUID>", "public_key": "<1.1의 43자>", "active": true}
   ```

   - **비활성 세션 줄이 이미 있으면 줄을 더하지 않는다.** 장부 초기화로 세션 저장소를 옮긴 뒤 등([olive-ledger.md](olive-ledger.md) 2.3절) 그 줄의 `storage`를 2번의 UUID로, `active`를 `true`로 바꾼다. 같은 공개 키의 줄이 둘이면 비활성 줄도 세어 `duplicate_key`로 문서 전체가 거절된다(`src/supervisor/transport/registry.ts`).
   - `target`·`instance`는 대상 id `session`이다(`targets.yaml`, 차트의 `olive.instance`). 감독은 이 칸과 저장소 ID로 실행기 이름 `executor/session/session/<저장소 ID>`를 만들어 인사와 대조한다.
   - **필수 실행기는 활성 세션 줄 하나다.** 작업자 실행기는 접수를 여는 필수 이웃이 아니어서(D-298, olive #182가 든 이미지부터), 그 줄이 `"active": true`인데 실행기가 붙지 않아도 접수는 열린다. 그 실행기에 일이 가지 않을 뿐이고, 감독 로그의 `worker_executors` `missing=`에 이름이 남는다. 이번에 띄우지 않을 줄은 그래도 `false`로 둔다. **함정: olive #182 앞 판으로 되돌리면 활성 작업자 줄도 필수 실행기라, 붙지 않으면 감독이 접수를 닫은 채 돈다.**
   - 한 줄이라도 틀리면 문서 전체가 거절되고 감독은 93으로 끝난다(`bad_field`, `unknown_role`, `role_not_allowed`, `bad_public_key`, `duplicate_key`, `key_in_two_roles` 등, `src/supervisor/transport/registry.ts`).
4. **동기화를 확인한다.** [olive-ledger.md](olive-ledger.md) 3절 3번의 강제 동기화와 `refreshTime` 확인을 그대로 한다. 바꾼 시각 뒤의 `SecretSynced`를 본 뒤에만 5번으로 간다. 옛 판으로 뜬 감독은 새 줄의 실행기를 믿지 않는다.
5. **감독을 켠다 [쓰기]:** `homelab olive start --only supervisor`로 계획을 보고(계획에 감독만 있다) `homelab olive start --only supervisor --apply`. 플래그 없는 `homelab olive start --apply`는 이미 켠 세션 파드는 쓰지 않지만 진단 실행기도 함께 켠다. 세션 실행기는 감독이 없는 동안 1초에서 두 배씩, 최대 15초 간격으로 다시 붙기를 되풀이하므로(D-197) 감독이 뜨면 곧 붙는다.
6. **확인:** `kubectl -n olive-control get pods`에서 감독이 Running이고 재시작이 0이다(등록표 거절이면 93으로 끝난다, 5절). 세션 실행기가 붙었는지를 따로 보이는 상태 칸은 없다. **VM 현관이 꺼져 있으면(`values-vm.yaml`의 `cluster.olive.frontDoor`) 여기까지다.** 감독은 현관이 답해야 복원 1단계를 넘고, 세션 시작 박자는 복원 5단계 뒤의 배정 박자 안에서만 돈다(올리브 README "감독 진입점", `src/supervisor/dispatch/session-loop.md` "켜지는 조건"). 그래서 `session_beat` 줄과 세션 시작은 현관을 켠 뒤에야 나온다(7절). **장부를 새로 만들고 온 길이면 여기서 끝이 아니다.** 현관이 켜져 있으면 [olive-ledger.md](olive-ledger.md) 3절 5~6번으로 실행 세대를 맞추고 답 글 하나를 볼 때까지 한다. 맞추기 전에는 답이 모두 사라지고 경보도 없다.

## 5. 실패 때 종료 코드와 볼 곳

| 어디 | 증상·종료 코드 | 볼 곳 |
|---|---|---|
| olive Application | `Progressing`·`Degraded`에서 멈춤, 감독 Deployment 없음 | `kubectl -n olive-session describe externalsecret olive-effect-signing-key`, `kubectl describe clustersecretstore infisical-olive-executor-session`(1.1의 폴더·키 이름) |
| 감독 | 91 환경, 92 재료(TLS·신뢰 묶음·서명 키), **93 등록표**, 94 장부·결과 폴더(쓰지 못함 `result_dir:unwritable` 포함), 95 서버 시작, 96·97 끝 차례(도는 중 결과 폴더에 쓰지 못한 `result_dir_unwritable`도 96) | `kubectl -n olive-control logs deploy/supervisor --previous`. 93이면 등록표 문서의 거절 이름과 `OLIVE_TARGETS`의 세션 줄(2절) |
| 감독 | 99, 100 | 고장이 아니다. 99는 빠졌던 필수 실행기가 다시 붙음, 100은 현관의 풀기 확정 |
| 감독 | 접수가 닫힌 채 돎 | 감독 로그의 `closedBecause`. 활성 세션 줄의 실행기가 붙어 있는지(4절 3번). 작업자 실행기가 빠진 것으로는 닫히지 않는다 |
| init `fetch` | Init:Error | `kubectl -n olive-session logs deploy/session -c fetch --previous`. curl의 코드(22 HTTP 오류, 28 시간 초과, 63 크기 상한 넘음)나 1(`size mismatch`·`sha256 mismatch`·`hc version mismatch`) |
| 제어(`control`) | 81 환경, 82 재료(서명 키 파일 포함), 83 저장소, 84 실행기 이름, 88 TLS·감독 소켓, 89 붙은 뒤 치명, 70 세대 표식, 71 rule_missing, 72 앞 세대 폴더, 94 파드 전체 재시작(규칙 확인, `session_stop`) | `kubectl -n olive-session logs deploy/session -c control --previous`(`olive session-executor` 줄), `kubectl -n olive-session describe pod`. 94가 첫 기동 한 번이면 정상(3절) |
| 본체(`body`) | 81 | 본체 env `HTTPS_PROXY`의 꼴(`http://<호스트>:<포트>`만, 올리브 README "본체 init(본체 쪽)") |

종료 코드의 원천: 올리브 README "감독 진입점"·"세션 실행기 진입점"의 표, 받기 init은 `platform/olive/templates/session-deployment.yaml`의 `fetch` 스크립트.

## 6. 되돌리기

차례가 중요하다. 거꾸로 하면 감독이 93으로 끝나거나 olive 동기화가 멈춘다.

**메모 보관이나 찾기([olive-prod.md](olive-prod.md) 12절)를 켰으면 1번 앞에서 그 문서의 12.2를 끝까지 한다.** 메모를 지우는 것은 떠 있는 감독이라 정지한 뒤에는 지울 수 없다. **급하거나 이미 정지했으면 지우기를 미루고** 3번의 PR에서 `memoBodyTools: false`, `memoSearch: false`, `memoKeep: "off"` 를 함께 둔다(`memoRecallBodyTools`, `knowledgeSearch`, `knowledgeBodyTools`, `frontRemember`, `rememberBodyTools`, `learn`, `learnBodyTools`, `frontLearn`, `frontLearnPull` 을 켰으면 그것도 `false`). 켠 채면 root 렌더가 멈춘다(`cluster-check.yaml`). **`frontRemember` 나 `frontLearn`, `frontLearnPull` 을 껐으면 정지를 풀기 전에 그 문서의 12.4 "끄기" 2번이나 12.5 "끄기"대로 봇 파드를 다시 띄운다 [쓰기].** 값만 빼면 떠 있는 봇은 켜진 채라, 정지를 푸는 때부터 다시 PR을 올린다. 현관은 끄지 않는다. 남은 메모는 뒤에 감독만 켜서 지운다: `homelab olive stop off --apply`, `homelab olive start --only supervisor --apply` 뒤 12.2의 3~4번이다. `--only` 없이 켜면 세션 Deployment가 없어 아무것도 켜지 않고 1로 끝난다.

**시작 알림의 목적([olive-prod.md](olive-prod.md) 13절)을 켰으면** 3번의 PR에서 `replyStartSend: false`, `replyStartBody: false` 를 함께 둔다. 켠 채면 같은 까닭으로 멈춘다.

**지워 달라는 말의 안내([olive-prod.md](olive-prod.md) 9.1절의 `forgetBodyTools`)를 켰으면** 3번의 PR에서 `false` 로 둔다. `askForgetBodyTools`(그 문서의 9.4절)를 켰으면 그것도 함께 둔다. 켠 채면 같은 까닭으로 멈춘다. 봇의 `frontForget` 과 `frontEraseAsk` 는 켜 두어도 된다.

**본체의 도구([olive-author.md](olive-author.md))를 켰으면** 3번의 PR에서 `authorBodyTools`, `authorChangeNotesBody`, `reviewerBodyTools`, `pullReviewBodyTools`, `readerBodyTools` 가운데 켠 것을 `false` 로 둔다. 켠 채면 같은 까닭으로 멈춘다. 감독 쪽 값(`authorChangeNotes`, `reviewerAssign`)과 `author`, `reviewer` 는 세션이 꺼져도 렌더를 멈추지 않는다.

1. **세션 파드를 내린다 [쓰기]:** 세션 파드만 0으로 내리는 CLI 길은 없다. 비상 정지 `homelab olive stop on --apply`가 `stop: true`인 대상 전부(세션 포함)에 자물쇠와 replicas 0을 건다(`cli/src/commands/olive-stop-write.ts`). 다시 켤 때는 `homelab olive stop off --apply` 뒤 `homelab olive start --apply`다.
2. **등록표의 세션 줄을 뺀다 [Infisical]:** 3번에서 `sessionTarget`을 끌 거면 줄을 **지운다.** `"active": false`로 남긴 줄도 대상 표와 대조되어, 세션 자리가 빠지면 `unknown_target`으로 문서 전체가 거절되고 감독이 93으로 끝난다(1.3). 세션 자리를 남길 거면 `"active": false`로 둔다. `revision`을 1 올리고 4절 4번처럼 동기화를 확인한다. 감독은 다음 기동에 이 판을 읽는다.
3. **스위치를 끄는 PR:** `values-vm.yaml`의 `sessionTarget` 등을 끄는 PR은 2번 뒤에만 병합한다. 등록표에 세션 줄이 남은 채 대상 표에서 세션 자리가 빠지면 감독이 93으로 끝난다. **`session`을 꺼도 네임스페이스 `olive-session`과 PVC `executor-store`는 남는다.** 둘 다 `Prune=false,Delete=false`이고(`platform/olive/templates/namespaces.yaml`·`executor-pvc.yaml`), Deployment `session`과 ResourceQuota `olive-limits` 등 나머지는 prune된다. 남은 네임스페이스에서는 `homelab olive stop status`·`verify`가 세션 Deployment를 찾지 못해 1로 끝난다(`targets.yaml` 세션 줄 주석).
4. **서명 키를 지운다 [Infisical]:** `session`이 꺼진 렌더가 동기화된 뒤에만 지운다. 켜진 채 지우면 ExternalSecret이 `SecretSyncedError`가 된다(Secret은 `deletionPolicy: Retain`이라 남는다).
5. **저장소를 비울 때:** 세션 실행기 저장소는 [olive-ledger.md](olive-ledger.md) 2.3절로 보관 폴더에 옮긴다. 3번 뒤 Deployment가 없어도 PVC가 남아 있으면 그 절의 "Deployment 없이 PVC만 남음"으로 옮긴다. 옮기지 않고 다시 켜면 세션 실행기는 옛 저장소와 옛 저장소 ID로 뜬다. 옮겼으면 새 저장소 ID라 4절을 다시 한다.

## 7. 지금 막힌 자리

| 막힌 것 | 원인 | 푸는 길 |
|---|---|---|
| 감독이 세션을 시작하지 않음 | `values-vm.yaml`의 `cluster.olive.frontDoor`·`test.frontDoor`가 둘 다 false면 감독이 복원 1단계를 넘지 못하고, 세션 박자는 복원 5단계 뒤에만 돈다 | 관리자가 VM 현관 서명 키 둘을 만든 뒤 공개 키 둘과 `frontDoor: true`를 넣는 homelab PR(`values-vm.yaml` 주석의 O08 F4d) |
| 떠 있는 감독이 새 등록표를 읽게 하는 길 | 감독은 등록표를 기동 때만 읽고, 감독만 다시 띄우는 CLI 명령이 없다 | 첫 기동은 4절 차례(감독 0인 동안 `--only session`)로 비켜 간다. 감독이 이미 떠 있는 클러스터에서 등록표를 바꾸는 길은 운영 전에 CLI 명령이 필요한지 정한다 |
