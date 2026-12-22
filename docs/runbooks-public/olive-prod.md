# 올리브 운영 켜기: 키, 등록표, 켜는 차례, 자격 판, 정지

운영 클러스터에서 올리브(대화 시범 O26)를 처음 켤 때 관리자가 손으로 하는 절차다. 운영 Infisical(prod)에 키를 넣고, 값 PR 셋(M1 발급 기관, M2 신뢰 묶음과 세션, M3 현관)과 그 사이의 관리자 손을 차례대로 하고, 등록표에 세션 줄을 넣어 감독을 켠다. 모델 자격(계정 Secret과 판)을 바꾸는 절차와 운영에서 정지를 걸고 푸는 영향도 여기에 있다.

- **시험 클러스터(VM)에서는 이 문서를 쓰지 않는다.** VM은 [olive-session.md](olive-session.md)(Infisical dev, 세션 파드 세우기)다. 이 문서의 블록은 Infisical `prod`와 운영 kubectl 문맥만 받는다.
- **정하지 않은 것과, 정했지만 구현 PR 전인 것은 채우지 않았다.** 0.1에서 결정 전이거나 PR 전인 줄은 그 단계에서 멈춘다. 값 PR의 정확한 diff는 그 PR의 몫이고, 여기서는 칸 이름만 가리킨다.
- **감독이 다시 뜨면 진행 중 대화가 끊긴다(D-274).** 감독 이미지를 바꾸는 배포, 감독 env를 바꾸는 값 PR(4절의 자격 판 포함), D-197의 스스로 재시작이 모두 그렇다. 세션을 끝내고 새로 띄우며 대화 문맥은 잃는다.
- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-63(등록표는 관리자가 Infisical에), D-73(실행기 서명 키), D-87·D-202·D-229(v2 후보 표시와 운영 연결), D-111(자격 판), D-116(클러스터별 인증서), D-197(필수 실행기), D-200(v2 서명 키), D-234(원문 볼륨), D-252(진짜 자격 사용 승인), D-274(감독 재시작과 대화), D-279~D-282(작업자 실행기 렌더, 운영 등록 이름, 운영 모델 자격, 클러스터별 자격 판). 키를 읽는 쪽은 `platform/olive/templates/`의 ExternalSecret이다.

표시: **[Infisical]** 관리자가 Infisical(prod)에 쓴다. **[PR]** main을 바꾸는 값 PR이고 병합하면 운영 클러스터가 바뀐다(관리자 승인). **[쓰기]** 클러스터를 바꾸는 명령이다(관리자 승인 뒤 관리자가 친다). 표시가 없으면 읽기만 한다. 명령의 `kubectl`은 운영 kubeconfig(문맥 `homelab`)를 가리킨다. 쓰기 블록은 첫 줄에서 문맥을 확인한다.

## 0. 켜기 전에 정해져 있어야 하는 것

### 0.1 관리자 결정(이 문서가 채우지 않음)

| 무엇 | 걸리는 단계 | 왜 막히나 | 결정 |
|---|---|---|---|
| 작업자 실행기 둘(진단·읽기)을 운영에서 어떻게 둘지 | 1.8, 3.2 | 작업자 실행기를 렌더하는 클러스터에서는 차트가 `targets.yaml`의 kind executor 줄을 `start: false`여도 렌더하고, 그 렌더가 `roleImages`·`roleProfiles`를 required로 요구한다(`platform/olive/templates/executor-deployments.yaml`, `_helpers.tpl`). 렌더된 실행기 ExternalSecret(`executor-externalsecrets.yaml`)이 동기화되려면 `/olive/executors/diagnosis`·`/olive/executors/reader`의 키도 있어야 한다 | 정함(D-279): 운영에서는 렌더하지 않는다. 클러스터 값 스위치 `cluster.olive.workerExecutors`가 있고 운영은 `false`다(`platform/root/values-prod.yaml`, 1.8). 그래서 운영 값의 빈 `roleImages`·`roleProfiles`로도 렌더가 멈추지 않는다 |
| 운영 `registryEnvironment` 이름 | 1.5, 3.2 | 감독 env `OLIVE_ENVIRONMENT`와 등록표 문서의 `environment`가 같아야 한다. `vm`은 쓰지 않는다(D-125, `platform/root/values-prod.yaml` 주석) | 정함(D-280): `prod` |
| 운영 모델 자격(진짜 토큰을 넣는 승인과 판 값) | 4절, 3.2 | 진짜 자격 사용 승인은 미루지 않는다(D-252). 판은 클러스터 값 `cluster.olive.accountRevision`이고, 올리브를 켠 클러스터에서 비면 olive 렌더가 멈춘다(4절 머리) | 정함: 자격은 `claude-work`의 운영 전용 새 1년 토큰(D-281, 넣기 직전 승인은 따로). 판은 클러스터별 값으로 나눴다(D-282, `platform/root/values-prod.yaml`은 빈 값). 운영 첫 판 이름은 M1 PR이 넣는다(3.2) |
| 공개 키를 잃었을 때의 길 | 1.4, 2절 | 이 문서는 만들 때 공개 값을 저장소 밖 폴더에 남기게 한다. 그 파일을 잃었을 때 키를 지우고 새로 만들지, 개인 키에서 파이프로 다시 계산할지, Infisical에 공개 키를 함께 적어 둘지는 정하지 않았다. **잃었으면 1.6으로 어느 키까지 들어갔는지 확인하고 멈춘다.** 잃지 않은 정상적인 첫 생성(1.4)은 막지 않는다 | 결정 전 |
| 발급 기관 키의 보관 자리, 수명, 교체 방식, 인증서 신원 규칙 | 3.2 | 차트에 적힌 값(`platform/olive/values.yaml` `pki`)은 승인되지 않은 안이다(D-58, [rotate.md](rotate.md) 3i 머리). `pki.enabled`를 켜는 순간 그 값으로 발급된다 | 결정 전. **M1 전에 관리자 결정이 필요하다** |
| 운영 상태 확인(`tools/olive-pki/status.sh`)을 돌릴 자리와 기대 API 주소 규칙 | 3.2 | 규칙이 없는 동안 `check`·`check-secrets`는 운영을 10으로 거절한다([rotate.md](rotate.md) 3i "운영은 거절한다"). 승인 목록만 더하면 `targets`는 통과해도 이 둘은 그대로 10이다 | 결정 전. **M1 전에 관리자 결정이 필요하다** |

### 0.2 문서가 켜기 전 조건으로 둔 것

이 문서 밖의 PR과 확인이다. 하나라도 남았으면 3절의 해당 PR을 병합하지 않는다.

- **새 olive 이미지(D-87·D-229, M3 전):** v2 후보 표시와 감독의 `vm` 이름 제한은 olive #174로, 봇 링크 스위치의 `vm` 상수는 homelab-bot #187로 풀렸다. 남은 것은 그 변경이 든 olive 이미지 digest를 `platform/olive/values.yaml` `image.digest`에 넣는 PR이다. **함정: 그 전의 감독은 운영 이름에서 실제 현관을 거절하고 뜨지 않는다. CI는 렌더 값만 보므로 이것을 잡지 못한다.**
- **운영 연결 금지 규칙 풀기(3.5의 M3와 함께):** 자리는 `platform/root/templates/cluster-check.yaml`의 frontDoor 클러스터 제한, 그 거절을 단언하는 `tools/ci/fixtures/root/prod-front-door.yaml`, `tools/ci/olive.ts`의 현관 규칙(`checkFrontDoor`·`checkFrontDoorLink`, 실제 현관을 켠 렌더의 환경 이름 대조 포함)과 그 시험(`frontDoorTests`·`frontDoorLinkTests`)이다. **규칙이 운영 현관을 거절하는 동안에는 시험의 운영 사례도 그 거절을 기대하므로, 규칙과 시험을 같은 PR에서 바꾼다.** 바꾼 시험은 운영에서 현관을 켠 정상 짝과 끈 정상 짝이 통과하고, 환경 이름이나 연결이 어긋난 짝이 실패하는 것을 각각 본다. 원문 볼륨 칸과 `tools/ci/volume.ts` `FRONT_RAW_CLUSTERS`는 M1이 바꾼다(3.2).
  - **함정: `tools/ci/olive.ts` `OLIVE_TEST_CLUSTERS`에 `prod`를 넣어 풀지 않는다.** 시험용 스위치를 켤 수 있는 클러스터 목록이고, CI가 `prod`를 거절한다.
  - **함정: 거절만 풀지 않는다.** `checkFrontDoorLink`가 운영의 봇과 감독 짝도 보는지 확인하고, 보지 않으면 보게 바꾼다. 보지 않으면 운영의 짝이 어긋나도 CI가 모른다.
- **올리브 인증서(D-116):** [rotate.md](rotate.md) 3i. 발급 범위 거절 시험(VM, 2026-12-21)과 상태 확인 명령(`tools/olive-pki/status.sh`)은 끝났다. **시험 클러스터에서 확인할 것 가운데 남은 것은 발급 기관의 교체·폐기·키 유출 대응 절차다.** 시험 클러스터에서 연습한 뒤(D-284) 3i에 더하며, 그 전에는 운영에서 `pki.enabled`를 켜지 않는다. **함정: 상태 확인 명령의 `check`·`check-secrets`는 기대 주소 규칙이 없는 운영을 10으로 거절한다**(3i "상태 확인 명령"). 그 규칙과 발급 기관 수명은 0.1의 결정 전 줄이다.
- **재시작 순서 점검(D-239):** 2026-12-21에 시험 클러스터에서 했다([approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)의 2026-12-21 18:07~21:02 줄, 2·4절은 D-283으로 해당 없음). `host/versions.env`의 k3s 판이 그 점검 뒤 바뀌었으면 켜기 직전의 판으로 다시 한다([olive-restart-check.md](olive-restart-check.md)).
- **운영용 제한 기동 명령(D-285):** 접수를 닫은 채 감독과 세션을 띄우는 CLI 명령을 운영 켜기 전에 따로 만든다. 연습에서 쓰는 자물쇠 삭제와 `kubectl scale`은 시험 클러스터 한정 예외다.
- **운영 클러스터에서 읽어 확인할 것(M1 전):** [rotate.md](rotate.md) 3i가 가리키는 homelab #1328 본문의 "처음 켜기 전에 끝낼 것" 가운데 켤 클러스터마다 읽어 확인하는 항목이다. 어느 항목인지는 `docs/plans/2026-11-13-olive/issues/O26-conversation-pilot.md` "켜기 전에 남은 것"의 운영 `pki.enabled` 줄에 있다. **함정: Secret이 있는지는 메타데이터 전용 요청으로만 본다**(3i 조건 7·10, 명령은 6절 머리의 `secret_gone`).
- **VM 대화 한 바퀴:** 세션 파드를 붙인 대화 한 바퀴(D-254, O26 여는 조건). 남은 것은 `docs/plans/2026-11-13-olive/issues/O26-conversation-pilot.md` "켜기 전에 남은 것"에 모여 있다.

## 1. 운영 Infisical(prod)의 키 [Infisical]

### 1.1 키 표

모두 프로젝트 homelab, 환경 `prod`다(`platform/root/values-prod.yaml` `cluster.infisical`). 키가 하나라도 없으면 그 ExternalSecret이 Ready가 아니라 olive Application이 wave 1에서 멈추고, 감독·세션 Deployment(wave 2)가 만들어지지 않는다.

| # | 경로 | 꼴 | 읽는 ExternalSecret(ns/이름) | 짝 공개 값이 가는 곳 | 넣는 때 |
|---|---|---|---|---|---|
| 1 | `/olive/supervisor/INSTRUCTION_SIGNING_KEY` | Ed25519 개인 키 PKCS#8 PEM | `olive-control/olive-signing-key` | `cluster.olive.supervisorSigningPublicKeyPem`(SPKI PEM) | M1 전 |
| 2 | `/olive/supervisor/EXECUTOR_REGISTRY` | 등록표 JSON(비밀 아님, D-63) | `olive-control/olive-registry` | 없음 | M1 전(첫 판), 2절(세션 줄) |
| 3 | `/olive/supervisor/V2_SIGNING_KEY` | Ed25519 PKCS#8 PEM, 1과 다른 키 | `olive-control/olive-v2-signing-key`(frontDoor일 때만) | `cluster.olive.supervisorV2SigningPublicKeyPem`(SPKI PEM) | M3 전 |
| 4 | `/olive/front-door/EFFECT_SIGNING_KEY` | Ed25519 PKCS#8 PEM, 1·3과 다른 키 | `app-homelab-bot/olive-front-door-signing-key`(frontDoor일 때만) | `cluster.olive.frontDoorSigningPublicKeyPem`(SPKI PEM) | M3 전 |
| 5 | `/olive/executors/session/EFFECT_SIGNING_KEY` | Ed25519 PKCS#8 PEM | `olive-session/olive-effect-signing-key` | 등록표 세션 줄 `public_key`(base64url 43자) | M2 전(세션을 켜는 PR) |
| 6 | `/olive/executors/diagnosis/EFFECT_SIGNING_KEY`, `/olive/executors/reader/EFFECT_SIGNING_KEY` | Ed25519 PKCS#8 PEM, 실행기마다 따로 | `olive-diagnosis`·`olive-reader`의 `olive-effect-signing-key` | 등록표 그 실행기 줄(43자) | **`cluster.olive.workerExecutors`를 켜는 PR 전에만**(1.8). 운영은 끔(`false`)이라 지금은 넣지 않는다 |
| 7 | `/bot-accounts/claude-olive/CLAUDE_CODE_OAUTH_TOKEN` | 올리브 전용 구독 장기 토큰(`claude setup-token`, 1년) | `olive-control/olive-account-claude-olive` | 없음(판은 4절) | M1 전(4절, 진짜 자격 승인 뒤) |
| 8 | `/olive/ledger-copy/R2_ACCESS_KEY_ID`·`R2_SECRET_ACCESS_KEY`·`R2_ENDPOINT` | 사본 버킷 하나에만 Object Read & Write인 R2 토큰 | `olive-ledger-copy`의 사본 자격 | 없음 | `ledgerCopy`를 켜는 PR 전(가장 이르면 M2, 1.9) |

- 원천: 1·2·7 `platform/olive/templates/supervisor-externalsecrets.yaml`, 3 같은 파일의 frontDoor 블록, 4 `front-door.yaml`, 5·6 `executor-externalsecrets.yaml`, 8 `clustersecretstore.yaml`의 ledgerCopy 블록. 폴더마다 ClusterSecretStore가 하나씩이고 폴더가 없으면 그 store가 Ready가 아니다(`clustersecretstore.yaml` 머리 주석).
- **세 PEM 공개 키(1·3·4)는 서로 달라야 한다.** 같으면 차트 렌더가 멈춘다(`platform/root/values-prod.yaml` frontDoor 주석).
- **7은 `homelab bot account add`로 넣지 않는다.** 그 명령은 봇 작업 레인 계정용이라 레인별 키와 봇 DB 기록을 함께 쓴다(`cli/src/commands/bot-account-add.ts` 머리 주석).

### 1.2 공통 준비

먼저 `infisical login`(사람 계정)을 한다. 프로젝트 ID는 CLI와 같은 `HOMELAB_INFISICAL_PROJECT_ID`(homelab 프로젝트 ID, `cli/README.md`)로 받는다. 비어 있으면 블록이 터미널에서 묻고, UUID 꼴이 아니면 Infisical을 부르기 전에 멈춘다.

로그인 사용자의 Infisical CLI는 다룬 값을 `~/.infisical/secrets-backup/`에 남긴다. 아래 블록은 모두 [olive-session.md](olive-session.md) 1.1과 같은 잠금(폴더를 비우고 쓰기 불가로) 아래에서 돌고, 끝에 백업 파일이 0개인지 본다.

공개 값을 남길 폴더 `OLIVE_PUB_DIR`을 저장소 밖에 하나 정해 둔다. 공개 키는 비밀이 아니지만 2·3절의 값 PR과 등록표에 쓸 때까지 잃지 않게 둔다. 잃었을 때의 길은 관리자 결정 전이다(0.1 넷째 줄): 1.6으로 어느 키까지 들어갔는지 확인하고 멈춘다.

### 1.3 폴더 만들기

```bash
bash -euo pipefail <<'EOF'
[ -n "${HOMELAB_INFISICAL_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab project ID: ' HOMELAB_INFISICAL_PROJECT_ID </dev/tty
pid="$HOMELAB_INFISICAL_PROJECT_ID"
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
# 이미 있는 폴더는 만들기가 실패한다. 그 실패는 넘기고, 정말 없는 폴더는 1.4의 이름 읽기가 멈춘다
mk() { infisical secrets folders create --env prod --projectId "$pid" --path "$1" --name "$2" </dev/null >/dev/null 2>&1 \
  && echo "만듦: $1/$2" || echo "만들지 못함(이미 있으면 정상): $1/$2"; }
mk / olive
mk /olive supervisor
mk /olive executors
mk /olive/executors session
mk /olive front-door
mk / bot-accounts
mk /bot-accounts claude-olive
EOF
```

- 작업자 실행기를 켤 때(`cluster.olive.workerExecutors: true`, 1.8)는 `mk /olive/executors diagnosis`, `mk /olive/executors reader`를, 장부 사본을 켤 때는 `mk /olive ledger-copy`를 더한다.

### 1.4 서명 키 넷: 개인 키는 파이프로만, 공개 값만 낸다

키 1·3·4·5를 한 블록에서 만든다. 개인 키는 블록 안의 셸 변수에만 두고 셸 내장 `printf`로 파이프에 흘려 Infisical CLI가 표준 입력에서 읽는다(`이름=@/dev/stdin`, [olive-session.md](olive-session.md) 1.1과 같은 꼴). 명령줄·화면·파일·셸 기록에 개인 키가 남지 않는다.

**이미 있는 키는 덮어쓰지 않는다.** 블록은 네 자리 가운데 하나라도 키가 있거나 `OLIVE_PUB_DIR`에 같은 이름의 파일이 있으면 아무것도 쓰지 않고 멈춘다. 운영 키를 바꾸는 일은 이 절차가 아니다(바꾸면 짝 공개 값의 PR과 등록표도 함께 바뀌어야 한다).

```bash
bash -euo pipefail <<'EOF'
[ -n "${HOMELAB_INFISICAL_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab project ID: ' HOMELAB_INFISICAL_PROJECT_ID </dev/tty
pid="$HOMELAB_INFISICAL_PROJECT_ID"
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
[ -n "${OLIVE_PUB_DIR:-}" ] || read -r -p '공개 값을 남길 폴더(저장소 밖): ' OLIVE_PUB_DIR </dev/tty
[ -d "$OLIVE_PUB_DIR" ] && [ -w "$OLIVE_PUB_DIR" ] || { echo "공개 값 폴더가 없거나 쓸 수 없다"; exit 1; }
for f in instruction.pem supervisor-v2.pem front-door.pem session.b64u; do
  [ ! -e "$OLIVE_PUB_DIR/$f" ] || { echo "$OLIVE_PUB_DIR/$f가 이미 있다. 아무것도 쓰지 않았다"; exit 1; }
done
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
# 키 이름만 남긴다. 읽기가 실패하면(폴더 없음, 로그인 안 됨) set -e로 멈춘다. 없음과 읽기 실패를 섞지 않는다
names_in() { infisical secrets --env prod --projectId "$pid" --path "$1" --silent -o json --include-imports=false --expand=false </dev/null | jq -r '(. // [])[].secretKey'; }
sup="$(names_in /olive/supervisor)"; fd="$(names_in /olive/front-door)"; ses="$(names_in /olive/executors/session)"
! grep -qx -e INSTRUCTION_SIGNING_KEY -e V2_SIGNING_KEY <<<"$sup" || { echo "/olive/supervisor에 서명 키가 이미 있다. 아무것도 쓰지 않았다"; exit 1; }
! grep -qx EFFECT_SIGNING_KEY <<<"$fd" || { echo "/olive/front-door에 키가 이미 있다. 아무것도 쓰지 않았다"; exit 1; }
! grep -qx EFFECT_SIGNING_KEY <<<"$ses" || { echo "/olive/executors/session에 키가 이미 있다. 아무것도 쓰지 않았다"; exit 1; }
# 이 함수는 $(...) 안에서 돌아 stdout이 변수로 간다. 멈춤 사유는 stderr로 낸다
# 함정: bash는 $(...) 안에서 set -e를 끈다. 그래서 이 함수의 실패는 줄마다 공개 값을 내기 전에 exit 1로 직접 끝낸다
# (서브셸이 0으로 끝나면 넣지 못한 키의 공개 값이 파일과 성공 안내로 남는다). inherit_errexit는 bash 4.4부터라 쓰지 않는다
put_key() {  # $1 폴더, $2 키 이름, $3 pem|b64u
  local key pub
  key="$(openssl genpkey -algorithm ed25519)" || { echo "개인 키를 만들지 못했다. 넣지 않고 멈춘다" >&2; exit 1; }
  if [ "$3" = pem ]; then
    pub="$(printf '%s\n' "$key" | openssl pkey -pubout)"
    [[ "$pub" == "-----BEGIN PUBLIC KEY-----"* ]] || { echo "공개 키 PEM이 아니다. 넣지 않고 멈춘다" >&2; exit 1; }
  else
    # 공개 키 DER의 끝 32바이트(원시 Ed25519 공개 키)를 채움 없는 base64url로
    pub="$(printf '%s\n' "$key" | openssl pkey -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
    [[ "$pub" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo "공개 키가 43자 base64url이 아니다. 넣지 않고 멈춘다" >&2; exit 1; }
  fi
  if ! printf '%s\n' "$key" | infisical secrets set --env prod --projectId "$pid" --path "$1" --silent "$2=@/dev/stdin" >/dev/null; then
    unset key; echo "$1/$2를 넣지 못했다. 공개 값을 남기지 않고 멈춘다. 블록 아래 '중간에 멈췄을 때'를 따른다" >&2; exit 1
  fi
  unset key
  printf '%s\n' "$pub"
}
ins_pub="$(put_key /olive/supervisor INSTRUCTION_SIGNING_KEY pem)"
v2_pub="$(put_key /olive/supervisor V2_SIGNING_KEY pem)"
fd_pub="$(put_key /olive/front-door EFFECT_SIGNING_KEY pem)"
ses_pub="$(put_key /olive/executors/session EFFECT_SIGNING_KEY b64u)"
[ "$ins_pub" != "$v2_pub" ] && [ "$ins_pub" != "$fd_pub" ] && [ "$v2_pub" != "$fd_pub" ] \
  || { echo "PEM 공개 키 둘이 같다. 블록 아래 '중간에 멈췄을 때'를 따른다"; exit 1; }
printf '%s\n' "$ins_pub" > "$OLIVE_PUB_DIR/instruction.pem"
printf '%s\n' "$v2_pub" > "$OLIVE_PUB_DIR/supervisor-v2.pem"
printf '%s\n' "$fd_pub" > "$OLIVE_PUB_DIR/front-door.pem"
printf '%s\n' "$ses_pub" > "$OLIVE_PUB_DIR/session.b64u"
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
# 여기까지 오면 네 키를 모두 넣었다(set -e, pipefail)
echo "== supervisorSigningPublicKeyPem";    printf '%s\n' "$ins_pub"
echo "== supervisorV2SigningPublicKeyPem";  printf '%s\n' "$v2_pub"
echo "== frontDoorSigningPublicKeyPem";     printf '%s\n' "$fd_pub"
echo "== 등록표 세션 줄 public_key(43자): $ses_pub"
echo "공개 값 파일: $OLIVE_PUB_DIR/{instruction.pem,supervisor-v2.pem,front-door.pem,session.b64u}"
EOF
```

- **성공 모양:** 마지막 줄 `공개 값 파일: …`과 그 위의 PEM 셋·43자 하나. 이 줄이 없으면 어딘가에서 멈춘 것이다.
- **중간에 멈췄을 때:** 블록은 0이 아닌 값으로 끝나고 공개 값 파일을 하나도 쓰지 않는다(쓰기는 네 키가 모두 들어간 뒤에만 한다). 앞쪽 키는 들어갔는데 공개 값을 파일에 쓰기 전일 수 있다. 1.6으로 어느 키가 들어갔는지 본 뒤, 넷 가운데 들어간 키가 하나도 없으면 블록을 다시 돈다. **들어간 키의 공개 값이 화면·파일에 없으면 그 키는 짝을 잃은 것이니 멈춘다.** 키를 지우고 다시 만들거나 개인 키를 다시 읽는 것은 M1 앞뒤 모두 관리자 결정(0.1 넷째 줄) 뒤에만 한다. 블록은 있는 키를 덮어쓰지 않아, 그대로 다시 돌려도 아무것도 쓰지 않고 멈춘다.
- `EFFECT_SIGNING_KEY=@/dev/stdin` 꼴과 PEM 공개 키 셋이 서로 다른지 보는 확인은 VM에서 dev로 돌려 통과한 블록과 같은 꼴이다(2026-12-18).

### 1.5 등록표 첫 판

등록표 첫 판은 빈 목록이다. 세션 줄은 2절에서 저장소 ID를 얻은 뒤에 넣는다(먼저 넣으면 [olive-session.md](olive-session.md) 1.3의 93·접수 닫힘). **`environment`는 0.1의 운영 이름이 정해진 뒤에만 넣는다.** 블록은 `OLIVE_REGISTRY_ENV`가 비었거나 `vm`이면 멈춘다. 그 값은 같은 시점의 M1 PR `cluster.olive.registryEnvironment`와 글자까지 같아야 한다.

```bash
bash -euo pipefail <<'EOF'
[ -n "${HOMELAB_INFISICAL_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab project ID: ' HOMELAB_INFISICAL_PROJECT_ID </dev/tty
pid="$HOMELAB_INFISICAL_PROJECT_ID"
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
[ -n "${OLIVE_REGISTRY_ENV:-}" ] || { echo "OLIVE_REGISTRY_ENV(운영 registryEnvironment)가 비었다. 관리자 결정 전이면 멈춘다"; exit 1; }
[ "$OLIVE_REGISTRY_ENV" != vm ] || { echo "운영 이름으로 vm을 쓰지 않는다(D-125)"; exit 1; }
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
getreg() { infisical secrets --env prod --projectId "$pid" --path /olive/supervisor --silent -o json --include-imports=false --expand=false </dev/null \
  | jq -r '(. // [])[] | select(.secretKey=="EXECUTOR_REGISTRY") | .secretValue'; }
cur="$(getreg)"
[ -z "$cur" ] || { echo "EXECUTOR_REGISTRY가 이미 있다. 첫 판을 덮어쓰지 않는다(새 판은 2절)"; exit 1; }
doc="$(jq -n -c --arg e "$OLIVE_REGISTRY_ENV" '{revision: 1, environment: $e, executors: []}')"
printf '%s' "$doc" | infisical secrets set --env prod --projectId "$pid" --path /olive/supervisor --silent 'EXECUTOR_REGISTRY=@/dev/stdin' >/dev/null
back="$(getreg)"
[ "$(printf '%s' "$back" | jq -cS .)" = "$(printf '%s' "$doc" | jq -cS .)" ] || { echo "다시 읽은 등록표가 쓴 것과 다르다. 멈춘다"; exit 1; }
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "등록표 첫 판: $(printf '%s' "$back" | jq -c '{revision, environment, executors: (.executors | length)}')"
EOF
```

성공 모양: `등록표 첫 판: {"revision":1,"environment":"<운영 이름>","executors":0}`.

### 1.6 넣은 뒤 확인: 이름과 모양만

값은 찍지 않는다. 개인 키는 이름, 길이, PEM 머리인지만 낸다(`jq`가 값에서 그것만 남긴다). 목록을 읽으면 CLI가 값을 백업 폴더에 남기려 하므로 같은 잠금 아래에서 읽는다.

```bash
bash -euo pipefail <<'EOF'
[ -n "${HOMELAB_INFISICAL_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab project ID: ' HOMELAB_INFISICAL_PROJECT_ID </dev/tty
pid="$HOMELAB_INFISICAL_PROJECT_ID"
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
for p in /olive/supervisor /olive/front-door /olive/executors/session /bot-accounts/claude-olive; do
  infisical secrets --env prod --projectId "$pid" --path "$p" --silent -o json --include-imports=false --expand=false </dev/null \
    | jq -r --arg p "$p" '(. // [])[] | if .secretKey == "EXECUTOR_REGISTRY"
        then "\($p)/\(.secretKey) " + (.secretValue | fromjson | "revision=\(.revision) environment=\(.environment) 줄 \(.executors | length)개")
        else "\($p)/\(.secretKey) 길이 \(.secretValue | length) PEM개인키=\(.secretValue | startswith("-----BEGIN PRIVATE KEY-----"))" end'
done
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
EOF
```

기대 줄(1.4·1.5 뒤): `/olive/supervisor/INSTRUCTION_SIGNING_KEY … PEM개인키=true`, `/olive/supervisor/V2_SIGNING_KEY … PEM개인키=true`, `/olive/supervisor/EXECUTOR_REGISTRY revision=1 environment=<운영 이름> 줄 0개`, `/olive/front-door/EFFECT_SIGNING_KEY … PEM개인키=true`, `/olive/executors/session/EFFECT_SIGNING_KEY … PEM개인키=true`. 4절 뒤에는 `/bot-accounts/claude-olive/CLAUDE_CODE_OAUTH_TOKEN 길이 … PEM개인키=false`가 더해진다. 폴더가 없으면 그 `infisical` 줄에서 멈춘다(1.3).

### 1.7 공개 키를 값 PR에 넣는 꼴

| 칸(`platform/root/values-prod.yaml` `cluster.olive`) | 꼴 | 원천(1.4 파일) | 들어가는 PR |
|---|---|---|---|
| `supervisorSigningPublicKeyPem` | SPKI PEM 세 줄(`-----BEGIN PUBLIC KEY-----` … `-----END PUBLIC KEY-----`), YAML 블록 스칼라 | `instruction.pem` | M1 |
| `supervisorV2SigningPublicKeyPem` | SPKI PEM, 블록 스칼라 | `supervisor-v2.pem` | M3 |
| `frontDoorSigningPublicKeyPem` | SPKI PEM, 블록 스칼라 | `front-door.pem` | M3 |
| `trustBundlePem` | 운영 발급 기관 인증서 PEM(`-----BEGIN CERTIFICATE-----`), 블록 스칼라 | 3.3 (1) | M2 |
| (Git 아님) 등록표 세션 줄 `public_key` | 채움 없는 base64url 43자 | `session.b64u` | 2절 |

- 블록 스칼라의 꼴은 `platform/root/values-vm.yaml` `cluster.olive`의 같은 칸이 본보기다. VM 값을 운영 칸에 옮겨 적지 않는다(클러스터마다 다른 키다).
- 등록표는 43자만 받는다: 정규 base64url 43자이고 그 32바이트가 Ed25519 점이어야 한다(아니면 `bad_public_key`로 문서 전체 거절, 감독 93).

### 1.8 작업자 실행기 키 둘(workerExecutors를 켤 때만)

운영은 `platform/root/values-prod.yaml` `cluster.olive.workerExecutors: false`라 작업자 실행기 둘(진단·읽기)을 렌더하지 않는다(D-279). 그래서 운영에서는 지금 이 절을 하지 않는다. 네임스페이스·리소스·감독 `OLIVE_TARGETS`의 그 줄이 없고, 역할 이미지·프로필과 이 키도 요구하지 않는다(`platform/olive/templates/_helpers.tpl` `olive.targets`). 그 값을 켜는 PR(O11·O12 뒤, 역할 이미지·프로필과 함께) 전에만 한다. 그 PR 전에는 재시작 순서 점검([olive-restart-check.md](olive-restart-check.md))의 2절·4절도 시험 클러스터에서 다시 한다(D-283). **함정: 끈 동안 등록표에 작업자 실행기 줄을 넣지 않는다.** 감독은 대상 표에 없는 줄을 모르는 대상으로 보아 판 전체를 거절하고 93으로 끝난다. 1.4 블록의 `put_key`를 `/olive/executors/diagnosis`와 `/olive/executors/reader`에 `b64u`로 한 번씩 부르고(공개 값 파일 `diagnosis.b64u`·`reader.b64u`), 세 43자(세션 포함)가 서로 다른지 본다. 등록표가 같은 키를 두 줄에 두면 `duplicate_key`·`key_in_two_roles`로 판 전체를 거절한다. 그 실행기 줄은 띄우기 전까지 `"active": false`로 둔다(활성 줄은 필수 실행기, D-197).

### 1.9 장부 사본 키 셋(켤 때만)

**`ledgerCopy`는 M1에서 켜지 않는다.** 차트가 신뢰 묶음을 요구해(`platform/olive/templates/_helpers.tpl` `olive.ledgerCopy.enabled`) 신뢰 묶음이 빈 M1에서 켜면 olive 렌더 전체가 `pki.trustBundlePem is required when ledgerCopy.enabled is true`로 멈추고 발급 기관도 생기지 않는다. 가장 이른 단계는 신뢰 묶음이 들어가는 M2(3.4)이고, 그 뒤 따로 PR로 켜도 된다. 키는 켜는 PR 전에만 넣는다. 조건은 `platform/root/values-prod.yaml` `ledgerCopy` 주석(버킷과 그 버킷 하나에만 Object Read & Write인 R2 토큰, 키 셋)이다. 값은 위 블록들처럼 `read -rs`로 받아 `이름=@/dev/stdin`으로 넣는다. 켜기 전에 넣지 않으면 그 CronJob이 매일 실패한다.

## 2. 등록표 세션 줄 [Infisical]

3.6의 세션 파드를 띄운 뒤, 감독이 0인 동안 한다. 감독은 등록표를 기동 때 한 번만 읽는다(`platform/olive/values.yaml` `supervisor.registry` 주석). 감독이 떠 있으면 블록이 멈춘다.

- 저장소 ID는 세션 실행기 기동 기록의 `store_opened storage=<UUID>` 줄에서 읽는다(비밀 아님). 운영에서는 `kubectl exec`로 파일을 읽지 않는다(그 예외는 시험 클러스터 한정, D-117·D-138). 줄이 로그 회전으로 밀려났으면 멈추고 관리자 결정을 받는다.
- **함정: `kubectl logs … | grep -m1`을 쓰지 않는다.** `grep`이 첫 줄에서 끝나면 `kubectl`이 SIGPIPE로 141을 내고, `pipefail` 아래에서 블록이 쓰기 전에 조용히 끝난다. 아래 블록은 로그를 변수로 다 받은 뒤 고른다.
- 공개 키는 1.4가 남긴 `session.b64u`를 쓴다. 개인 키를 읽지 않는다.

```bash
bash -euo pipefail <<'EOF'
[ "$(kubectl config current-context)" = homelab ] || { echo "kubectl 문맥이 운영(homelab)이 아니다"; exit 1; }
[ -n "${HOMELAB_INFISICAL_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab project ID: ' HOMELAB_INFISICAL_PROJECT_ID </dev/tty
pid="$HOMELAB_INFISICAL_PROJECT_ID"
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
[ -n "${OLIVE_PUB_DIR:-}" ] || read -r -p '1.4의 공개 값 폴더: ' OLIVE_PUB_DIR </dev/tty
pub="$(cat "$OLIVE_PUB_DIR/session.b64u")" || { echo "$OLIVE_PUB_DIR/session.b64u를 읽지 못했다(1.4). 아무것도 쓰지 않았다"; exit 1; }
[[ "$pub" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo "session.b64u가 43자 base64url이 아니다. 아무것도 쓰지 않았다"; exit 1; }
# 감독이 0인 동안만 한다(감독은 등록표를 기동 때 한 번만 읽는다)
# 읽기 실패를 빈 값으로 넘기지 않는다(빈 파드 목록을 "감독 없음"으로 오인한다)
rep="$(kubectl -n olive-control get deploy supervisor -o jsonpath='{.spec.replicas}')" \
  || { echo "감독 Deployment를 읽지 못했다(3.2 확인 전이다). 아무것도 쓰지 않았다"; exit 1; }
[ "$rep" = 0 ] || { echo "감독 replicas가 0이 아니다. 멈춘다"; exit 1; }
sup_pods="$(kubectl -n olive-control get pods -o name)" || { echo "olive-control 파드 목록을 읽지 못했다. 아무것도 쓰지 않았다"; exit 1; }
[ -z "$sup_pods" ] || { echo "감독 파드가 있다. 멈춘다"; exit 1; }
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
shape() { jq -r '"  revision=\(.revision) environment=\(.environment) 줄 \(.executors|length)개", (.executors[] | "  - \(.target) role=\(.role) instance=\(.instance) active=\(.active) storage=\(.storage[0:8])… key=\(.public_key[0:6])…(\(.public_key|length)자)")'; }
getreg() { infisical secrets --env prod --projectId "$pid" --path /olive/supervisor --silent -o json --include-imports=false --expand=false </dev/null \
  | jq -r '(. // [])[] | select(.secretKey=="EXECUTOR_REGISTRY") | .secretValue'; }
cur="$(getreg)"
[ -n "$cur" ] || { echo "EXECUTOR_REGISTRY가 없다(1.5). 멈춘다"; exit 1; }
printf '%s' "$cur" | jq -e 'type=="object" and (.revision|type=="number") and (.executors|type=="array") and (.environment|type=="string") and .environment!="vm"' >/dev/null \
  || { echo "등록표 꼴이 예상과 다르다(revision, executors, vm 아닌 environment). 멈춘다"; exit 1; }
echo "== 지금 등록표"; printf '%s' "$cur" | shape
# 로그를 다 받은 뒤 고른다(kubectl logs | grep -m1은 SIGPIPE 141로 쓰기 전에 끝난다)
logs="$(kubectl -n olive-session logs deploy/session -c control)" \
  || { echo "세션 실행기 로그를 읽지 못했다(3.6 1번의 세션 파드가 없다). 아무것도 쓰지 않았다"; exit 1; }
line="$(grep -m1 'store_opened storage=' <<<"$logs" || true)"
unset logs
uuid="${line##*storage=}"
[[ "$uuid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "저장소 ID를 읽지 못했다(로그 회전이면 2절 머리). 아무것도 쓰지 않았다"; exit 1; }
echo "== 세션 저장소 ID: $uuid"
if printf '%s' "$cur" | jq -e --arg k "$pub" '[.executors[] | select(.target!="session" and .public_key==$k)] | length > 0' >/dev/null; then
  echo "다른 줄이 같은 공개 키를 쓴다. 아무것도 쓰지 않았다"; exit 1
fi
# 세션 줄이 있으면 고치고(장부 초기화 뒤 등) 없으면 더한다. 다른 줄은 바꾸지 않는다
new="$(printf '%s' "$cur" | jq -c --arg u "$uuid" --arg k "$pub" '
  .revision += 1
  | .executors |= (if any(.[]; .target=="session")
      then map(if .target=="session" then .storage=$u | .public_key=$k | .active=true | .role="session" | .instance="session" else . end)
      else . + [{target:"session", role:"session", instance:"session", storage:$u, public_key:$k, active:true}] end)')"
[ "$(printf '%s' "$new" | jq '[.executors[] | select(.target=="session")] | length')" = 1 ] || { echo "세션 줄이 하나가 아니다. 아무것도 쓰지 않았다"; exit 1; }
[ "$(printf '%s' "$new" | jq '[.executors[] | select(.target!="session" and .active)] | length')" = 0 ] \
  || echo "주의: 세션 말고 활성 줄이 있다. 그 실행기가 붙지 않으면 감독이 접수를 닫은 채 돈다(D-197)"
echo "== 쓸 등록표"; printf '%s' "$new" | shape
changed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s' "$new" | infisical secrets set --env prod --projectId "$pid" --path /olive/supervisor --silent 'EXECUTOR_REGISTRY=@/dev/stdin' >/dev/null
back="$(getreg)"
[ "$(printf '%s' "$back" | jq -cS .)" = "$(printf '%s' "$new" | jq -cS .)" ] || { echo "다시 읽은 등록표가 쓴 것과 다르다. 멈춘다"; exit 1; }
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "등록표 저장 끝(바꾼 시각 $changed)"
sleep 2
kubectl -n olive-control annotate externalsecret olive-registry force-sync="$(date +%s)" --overwrite \
  || { echo "ExternalSecret olive-registry에 강제 동기화를 걸지 못했다. 감독을 켜지 않는다(실패 모양)"; exit 1; }
ok=0
for _ in $(seq 1 24); do
  st="$(kubectl -n olive-control get externalsecret olive-registry -o jsonpath='{.status.refreshTime} {.status.conditions[0].reason}')" \
    || { echo "ExternalSecret olive-registry를 읽지 못했다. 감독을 켜지 않는다(실패 모양)"; exit 1; }
  echo "  $st"
  rt="${st%% *}"; rs="${st##* }"
  if [ "$rs" = SecretSynced ] && [[ "$rt" > "$changed" ]]; then ok=1; break; fi
  sleep 5
done
[ "$ok" = 1 ] || { echo "동기화를 확인하지 못했다. 감독을 켜지 않는다"; exit 1; }
echo "registry 끝"
EOF
```

- **성공 모양:** 마지막 줄 `registry 끝`. 그 위 `쓸 등록표`에 `- session role=session instance=session active=true storage=<8자>… key=<6자>…(43자)` 한 줄.
- **실패 모양:** `동기화를 확인하지 못했다`면 Infisical의 판은 바뀌었고 Secret은 옛 판이다. 감독을 켜지 않는다. `kubectl -n olive-control describe externalsecret olive-registry`로 사유를 본 뒤 같은 블록의 강제 동기화 줄부터 다시 본다. `SecretSyncedError`면 경로·키 이름을 바로잡는다.
- `refreshTime`이 바꾼 시각 뒤일 때만 이번 동기화다. 이미 `SecretSynced`인 상태에서 바꾸므로 사유만 보면 지난 동기화를 이번 것으로 오인한다([olive-ledger.md](olive-ledger.md) 3절 3번).
- **되돌리기:** 세션 줄을 빼거나 `"active": false`로 바꾸고 `revision`을 1 올려 같은 동기화 확인을 한다. 세션 자리를 대상 표에서 뺄 거면 줄을 지운다([olive-session.md](olive-session.md) 6절 2번).

## 3. 켜는 차례

값 PR은 셋이다. 차례를 바꾸면 olive 렌더가 멈춘다(운영 값에 덮어 본 `helm template`, 2026-12-18):

- **M1 → M2:** `trustBundlePem`은 운영 발급 기관이 생긴 뒤에만 얻는다([rotate.md](rotate.md) 3i "클러스터별 값"). 그런데 세션 파드(`session`)를 켜면 신뢰 묶음이 빈 동안 olive 차트 렌더 전체가 멈추고(`platform/olive/templates/_helpers.tpl` `olive.session.validate`: `session.enabled needs pki.enabled and pki.trustBundlePem`), M1이 만들어야 할 발급 기관도 생기지 않는다. 그래서 M1은 세션 스위치를 모두 끈 채 발급 기관을 만들고, 관리자가 그 인증서를 읽어 M2에서 신뢰 묶음과 세션 스위치를 함께 켠다.
- **M2 → M3:** 현관(`frontDoor`)도 신뢰 묶음이 비면 olive 렌더를 멈추고(`pki.trustBundlePem is required when frontDoor.live is true`), 0.2의 새 olive 이미지와 운영 연결 금지 규칙 풀기를 기다린다. 봇 파드를 바꾸는 PR을 세션 PR과 나눠, 세션 쪽 렌더가 멈춰도 봇은 그대로 두게 한다(olive 렌더가 멈춘 채 현관을 켜면 봇 파드가 `olive-link-env` 없이 멈춘다, 3.5 실패 모양).

| 단계 | 누가 | 하는 것 | 운영 변화 | 다시 뜨는 것 |
|---|---|---|---|---|
| 3.1 | 관리자 | 1절 키(1~5, 4절의 7) | 없음(Infisical만) | 없음 |
| 3.2 M1 | PR | 올리브·발급 기관 값과 운영 자격 판(세션 스위치와 `ledgerCopy`는 끔) | olive Application, 네임스페이스 `olive-control`(작업자 실행기 둘은 `workerExecutors: false`라 없음), 발급 기관, leaf, 장부 PVC, 감독 자리(replicas 0) | 없음 |
| 3.3 | 관리자 | 발급 기관 인증서 읽기, `--front-raw`, CLI 재설치, 장부 초기화 | 호스트 폴더, 장부 PVC | 없음 |
| 3.4 M2 | PR | 신뢰 묶음과 세션 스위치 넷(장부 사본을 준비했으면 `ledgerCopy`도) | 네임스페이스 `olive-egress`·`olive-session`, 출구 프록시 파드 1개, 세션 leaf·키·저장소 PVC, 세션 자리(replicas 0) | 없음(봇 0회, 감독 0회) |
| 3.5 M3 | PR | 현관 켬과 공개 키 둘, 운영 연결 금지 규칙 풀기 | 현관 재료, 봇 붙이기 칸 | 봇 파드 1회, 감독 0회 |
| 3.6 | 관리자 | 세션 파드 → 등록표(2절) → 감독 | 세션 파드·감독 파드 | 감독 첫 기동 |
| 3.7 | 관리자 | Discord 첫 말 | 봇·감독 장부 | 없음 |

- **감독 0회는 감독이 replicas 0인 첫 켜기에서만 맞다.** M2(신뢰 볼륨, `OLIVE_TARGETS`의 세션 줄)와 M3(v2 서명 키)는 감독 파드 템플릿을 바꾼다(렌더 대조). 감독이 떠 있을 때 병합하면 감독이 다시 뜨고 진행 중 대화가 끊긴다(D-274).

### 3.1 키 [Infisical]

1.3~1.6. M1 전에 1·2가 있어야(6은 작업자 실행기를 켤 때만, 1.8) olive가 wave 1을 넘는다. 5는 M2 전, 3·4는 M3 전에 있으면 된다(1.4 한 블록이라 넷을 함께 넣는다). 7은 4절이고 M1 전에 있어야 `olive-account-claude-olive`가 Ready다.

### 3.2 M1 값 PR [PR]

칸(`platform/root/values-prod.yaml`, 정확한 diff는 그 PR의 몫):

- `cluster.olive.enabled`·`pki.enabled`: true(발급 기관 수명 등 0.1의 결정 뒤에만), 그리고 `tools/ci/olive.ts` `OLIVE_CLUSTER_STATE`의 prod 줄(`olive`·`pki` 두 값, 같은 커밋).
- `cluster.certManagerApproverPolicy.enabled`: true(pki와 짝, CI olive-pki-approver). **함정:** 켜는 순간 운영 cert-manager 기본 승인자가 네임스페이스 Issuer만 승인하도록 좁혀진다(같은 파일 주석).
- `cluster.olive.registryEnvironment`: 운영 이름 `prod`(D-280, 1.5와 같은 값).
- `cluster.olive.accountRevision`: 운영 자격의 첫 판 이름(4절 4번, 키 7을 넣은 뒤). 비우면 olive 렌더가 `supervisor.account.revision is required`로 멈춘다(`platform/olive/templates/supervisor-deployment.yaml`). 한 번도 쓰지 않은 이름이고 시험 클러스터 값(`platform/root/values-vm.yaml`)과 달라야 한다. 같은 이름과 빈 값은 CI(`tools/ci/olive.ts` olive-account-revision)가 거절한다.
- `cluster.olive.supervisorSigningPublicKeyPem`: `instruction.pem`(1.7).
- `cluster.olive.roleImages`·`roleProfiles`: **비워 둔다.** D-279로 운영에서는 작업자 실행기를 렌더하지 않는다(0.1 첫째 줄). `cluster.olive.workerExecutors: false`(이미 값 파일에 있음)라 작업자 실행기를 렌더하지 않고, 빈 값으로도 olive 렌더가 멈추지 않는다(운영 켬 가상 값 렌더, CI `workerExecutorTests`). 감독 `OLIVE_TARGETS`는 `[]`이고 `OLIVE_PROFILE_REVISIONS`는 `{}`다(M2의 `sessionTarget`가 세션 줄을 더한다).
- **세션 스위치 넷(`sessionEgress`·`session`·`sessionBody`·`sessionTarget`)은 모두 false로 둔다.** `session`을 켜면 빈 `trustBundlePem`에서 olive 렌더 전체가 멈춰 발급 기관도 생기지 않는다(3절 머리). `sessionEgress`만은 신뢰 묶음 없이도 렌더되지만 받을 세션 파드가 없으므로 M2에서 함께 켠다(`platform/root/values-prod.yaml` `sessionEgress` 주석).
- `cluster.frontRaw`와 `host/clusters/prod.env` `FRONT_RAW_HOST_DIR`(그리고 `tools/ci/volume.ts` `FRONT_RAW_CLUSTERS`): M1에 넣는다. 3.3 (2)가 이 값으로 호스트 폴더를 만들고, 그 폴더는 M3 전에 있어야 한다. **`cluster.frontRaw`에는 `nodeName`·`primaryPath`·`copyPath`를 모두 넣는다:** `nodeName`만 넣으면 root 렌더가 `required`로 멈춘다(`platform/root/templates/bot-slot.yaml`). 세 값은 `values-prod.yaml` `frontRaw` 주석의 원천대로 호스트 설정과 맞춘다(CI가 대조). 이때 PV·PVC·env ConfigMap이 생기지만 봇 파드에 붙는 것은 frontDoor와 함께다(M3, `platform/root/templates/_helpers.tpl` `homelab.frontDoorAttach`). `tools/host-bulk.test.sh`의 "저장소 값: 운영 FRONT_RAW_HOST_DIR" 사례의 기대값과 문구도 함께 바꾼다. 빠지면 CI 단계 `host bulk ssd`가 떨어진다. **`cluster.frontRaw.purgeImage`는 넣지 않는다:** 운영 렌더에 원문 정리 CronJob이 있으면 CI(`tools/ci/main.ts`, D-234)가 거절한다.
- `tools/olive-pki/status.sh` `approved_secrets`: `prod` 목록을 더한다. 목록은 이 단계 렌더의 발급 기관 Secret과 leaf Secret이다. **관리자가 승인한 Secret 목록이므로 관리자 승인을 받고 고친다.**
  - 커밋한 뒤 `bash tools/olive-pki/status.sh targets --cluster prod --git-ref HEAD`(클러스터에 닿지 않음)가 `결과: 같음`이어야 한다. 다르면 CI 단계 `olive-pki status`가 떨어진다.
  - `tools/olive-pki/status.test.sh`의 prod `targets` 사례 설명에서 "빈 목록"이라는 말을 뺀다.
- `tools/olive-pki/status.sh` `expected_server`: 운영의 기대 API 주소 규칙을 승인 목록과 함께 더하고 관리자 승인을 받는다([rotate.md](rotate.md) 3i "운영은 거절한다"). **규칙은 관리자 결정 전이다(0.1).** 규칙을 더하는 PR은 운영 거절을 기대하는 `tools/olive-pki/status.test.sh`의 F14 사례도 함께 바꾼다.
- `ledgerCopy`: **false로 둔다.** 신뢰 묶음이 빈 M1에서 켜면 olive 렌더가 `pki.trustBundlePem is required when ledgerCopy.enabled is true`로 멈춘다(`platform/olive/templates/_helpers.tpl` `olive.ledgerCopy.enabled`). 켜는 것은 M2나 그 뒤다(1.9, 3.4).

병합 뒤 읽기 확인:

```bash
kubectl -n argocd get application olive cert-manager-approver-policy
kubectl -n olive-control get externalsecret,certificate,deploy,pods
kubectl -n olive-control get networkpolicy -o yaml
kubectl get clusterissuer | grep -E 'NAME|olive'
kubectl -n cert-manager get certificate | grep -E 'NAME|olive'
kubectl get clustersecretstore | grep -E 'NAME|olive'
kubectl get ns olive-diagnosis olive-reader olive-session olive-egress
kubectl -n argocd get application bot-slot cert-manager
kubectl -n app-homelab-bot get pvc front-raw front-raw-copy
```

- **성공 모양:** olive `Synced`·`Healthy`. ExternalSecret `olive-signing-key`·`olive-registry`·`olive-account-claude-olive`(olive-control)가 `SecretSynced`. ClusterIssuer `olive-internal-g<세대>`와 발급 기관 Certificate `olive-internal-ca-g<세대>`(cert-manager), leaf Certificate `olive-tls`(olive-control)가 Ready. `olive-diagnosis`·`olive-reader` 네임스페이스는 없다(`kubectl get ns`로 본 넷이 모두 NotFound). 감독 ns의 NetworkPolicy는 `default-deny` 하나다: 셋째 명령 출력의 `items`가 하나이고 `podSelector: {}`(ns의 모든 파드), `policyTypes`가 Ingress·Egress 둘, `ingress`·`egress` 허용 규칙이 없다(감독에 붙을 ns가 아직 없어 허용 정책을 렌더하지 않는다). Deployment `supervisor` 0/0, 파드 0개. olive store가 모두 Valid. `olive-session`·`olive-egress` 네임스페이스는 아직 없다(M2). approver-policy Application(`cert-manager-approver-policy`)도 `Synced`·`Healthy`. `bot-slot`·`cert-manager` Application `Synced`·`Healthy`, PVC `front-raw`·`front-raw-copy` `Bound`(붙는 파드가 없어도 `volumeName`으로 묶인다. 운영에서 본 적은 없다).
- **실패 모양:** olive가 `Progressing`에서 멈추고 감독 Deployment가 없다 → `kubectl -n <ns> describe externalsecret <이름>`과 `kubectl describe clustersecretstore <이름>`(1.1 표의 폴더·키). olive가 `ComparisonError`·`Unknown`이면 렌더가 멈춘 것이다: `kubectl -n argocd get application olive -o jsonpath='{.status.conditions}'`의 required 메시지(역할 이미지·프로필, registryEnvironment, 자격 판, 공개 키). 메시지가 `session.enabled needs pki.enabled and pki.trustBundlePem`이면 세션 스위치가, `pki.trustBundlePem is required when ledgerCopy.enabled is true`이면 `ledgerCopy`가 M1에 들어간 것이다: 그 스위치를 끄는 PR로 바로잡는다. Certificate가 Ready가 아니면 [rotate.md](rotate.md) 3i "발급 범위"(승인 규칙이 맞지 않으면 서명되지 않고 멈춘다).
- **되돌리기:** 6절 6~8번(M1 되돌림 직전 확인, 되돌림 PR, 남은 것 지우기)을 따른다. **되돌림 PR만으로 끝나지 않는다:** `enabled`를 끄면 root가 `olive` Application을 지우는데 resources-finalizer가 없어 M1이 만든 리소스(ExternalSecret과 그 Secret, Deployment, 발급 기관, ClusterIssuer 등)가 모두 추적 없이 남는다. 한 번 쓴 발급 기관 세대 번호는 다시 쓰지 않는다([rotate.md](rotate.md) 3i "끄는 것은 폐기가 아니다"). approver-policy를 끄면 기본 승인자 범위가 원래대로 돌아가고, 그 Application의 Deployment·webhook·CRD는 남는다.

### 3.3 M1 뒤 관리자 손 [쓰기]

**(1) 발급 기관 인증서 읽기 → `trustBundlePem`.** 세대 번호로 Secret 이름을 지어내지 않고, leaf의 `issuerRef` → ClusterIssuer의 `spec.ca.secretName`을 따라간다([rotate.md](rotate.md) 3i 상태 확인 조건 1). 출력에는 인증서(`tls.crt`)만 남긴다. M1이 든 main의 저장소 최상위에서, 3i의 상태 확인 명령이 도는 관리자 터미널로만 돈다.

- **승인한 대상과 실제 대상이 다르면 Secret을 요청하지 않고 멈춘다.** 승인한 대상은 `tools/olive-pki/status.sh` `approved_secrets`의 `prod` 목록이고, 블록이 먼저 그 목록과 main 렌더가 같은지 본다(`targets`).
- **함정: 개인 키는 kubectl 메모리까지 온다.** `-o jsonpath`로 `tls.crt`만 골라도 kubectl은 발급 기관과 감독 leaf의 Secret 전체를 받는다(같은 절 조건 7).
- **함정: 실패한 kubectl의 오류 출력에 Secret 전체가 실릴 수 있다**(kuberc가 `allow-missing-template-keys`를 끄고 `tls.crt`가 없을 때). 블록의 `crt`는 누락 허용을 명시하고 오류 출력을 버린 뒤 자체 메시지로 멈춘다. Secret을 블록 밖에서 손으로 읽지 않는다.

```bash
bash -euo pipefail <<'EOF'
[ "$(kubectl config current-context)" = homelab ] || { echo "kubectl 문맥이 운영(homelab)이 아니다"; exit 1; }
# 승인 목록의 원천은 main의 status.sh다. targets는 클러스터에 닿지 않고, 목록이 main 렌더와 다르면 실패한다
git fetch -q origin </dev/null && git diff --quiet origin/main -- tools/olive-pki || { echo "origin/main과 같은 저장소 최상위가 아니다. Secret을 요청하지 않았다"; exit 1; }
approved="$(bash tools/olive-pki/status.sh targets --cluster prod </dev/null | sed -n 's/^승인 목록: //p' | jq -r '.[]')" \
  || { echo "승인 목록을 확인하지 못했다. Secret을 요청하지 않았다"; exit 1; }
# 승인한 Secret의 인증서 한 장만 낸다. 함정: kubectl 오류 출력에는 개인 키가 실릴 수 있어 버린다
crt() { # $1 네임스페이스/이름
  local b pem
  grep -qxF -e "$1" <<<"$approved" || { echo "승인 목록에 없어 요청하지 않았다: Secret $1" >&2; exit 1; }
  b="$(kubectl -n "${1%%/*}" get secret "${1#*/}" -o jsonpath='{.data.tls\.crt}' --allow-missing-template-keys=true 2>/dev/null)" \
    || { echo "읽지 못했다(kubectl 오류는 키를 담을 수 있어 내지 않는다). Certificate가 Ready인지 본다: Secret $1" >&2; exit 1; }
  pem="$(printf '%s' "$b" | base64 -d 2>/dev/null)" && [ "$(grep -e '-----BEGIN ' <<<"$pem")" = '-----BEGIN CERTIFICATE-----' ] \
    && openssl x509 <<<"$pem" 2>/dev/null || { echo "tls.crt가 비었거나 온전한 인증서 한 장이 아니다: Secret $1" >&2; exit 1; }
}
# M1 뒤에는 감독 leaf(olive-control)만 있다. 세션 leaf는 세션을 켜는 M2 뒤에 생기므로 3.4 확인 블록이 본다
iss="$(kubectl -n olive-control get certificate olive-tls -o jsonpath='{.spec.issuerRef.name}')" \
  || { echo "olive-control의 Certificate olive-tls를 읽지 못했다. 3.2 확인이 성공 모양인지 먼저 본다"; exit 1; }
sec="$(kubectl get clusterissuer "$iss" -o jsonpath='{.spec.ca.secretName}')" \
  || { echo "ClusterIssuer $iss를 읽지 못했다. 3.2 확인이 성공 모양인지 먼저 본다"; exit 1; }
[ -n "$iss" ] && [ -n "$sec" ] || { echo "발급 기관을 따라가지 못했다"; exit 1; }
ca="$(crt "cert-manager/$sec")"
bc="$(openssl x509 -noout -ext basicConstraints <<<"$ca")"
grep -q 'CA:TRUE' <<<"$bc" || { echo "CA 인증서가 아니다"; exit 1; }
leaf="$(crt olive-control/olive-tls)"
openssl verify -CAfile <(printf '%s\n' "$ca") <(printf '%s\n' "$leaf") >/dev/null || { echo "olive-control leaf가 이 발급 기관으로 검증되지 않는다"; exit 1; }
echo "== 발급 기관 $iss / $sec"
openssl x509 -noout -subject -enddate -fingerprint -sha256 <<<"$ca"
echo "== trustBundlePem"
printf '%s\n' "$ca"
EOF
```

성공 모양: `subject`(`olive-internal-ca-g<세대>`), `notAfter`, SHA256 지문, 그리고 PEM 한 장. `== trustBundlePem`이 나오지 않았으면 블록이 0이 아닌 값으로 멈춘 것이니 M2로 가지 않는다. 이 PEM이 M2의 `trustBundlePem`이다. 지문은 M2 PR 본문에 적는다(클러스터를 다시 만들면 발급 기관이 바뀌어 묶음도 바뀐다).

**(2) 원문 폴더:** `sudo host/install.sh --cluster prod --front-raw`(`--bulk-ssd` 뒤, 운영은 `--bulk-ssd`를 이미 했다). M1에 `FRONT_RAW_HOST_DIR`이 들어간 main 체크아웃에서 돈다. 성공 모양은 종료 0과 `현관 원문 폴더 준비 완료` 줄이다. **종료 0만 보지 않는다:** `FRONT_RAW_HOST_DIR`이 비었으면 `… 비어 있다(host/clusters/prod.env). … 건너뛴다`를 찍고 폴더 없이 0으로 끝난다(`host/install.sh` `front_raw`). 그 줄이 나왔으면 원문 칸(3.2)을 넣는 PR을 M3 전에 병합하고 다시 돈다. **M3 전에 끝나 있어야 한다:** 없으면 M3 뒤 봇 파드가 마운트에서 멈춘다(`host/install.sh` 머리 주석). M1을 병합한 main에서는 이 단계를 마칠 때까지 `host/verify.sh --cluster prod`의 원문 폴더 확인(`check_front_raw`)이 실패한다.

**(3) CLI 재설치:** 관리자 기기의 `homelab`을 지금 main으로 다시 설치한다(`cli/README.md` "설치·버전·되돌리기"). `--only`와 지금의 `targets.yaml`이 CLI에 들어간다. 옛 CLI는 `--only`를 64로 거절한다.

**(4) 장부 초기화:** `homelab olive ledger-init`(계획) → `homelab olive ledger-init --apply`. 출력 첫 줄 `장부 초기화: 장부를 만들었다`일 때만 다음으로 간다. **종료 코드는 만들었을 때와 이미 있을 때 모두 0이다**([olive-ledger.md](olive-ledger.md) 3절 1번).

### 3.4 M2 값 PR: 신뢰 묶음과 세션 [PR]

전제: 3.2 확인이 모두 성공 모양이고 3.3 (1)로 인증서를 읽었다. 키 5(1.4)가 Infisical에 있다.

칸:

- `cluster.olive.trustBundlePem`: 3.3 (1)의 PEM(1.7). 지문을 PR 본문에 적는다.
- 세션 스위치 넷 `sessionEgress`·`session`·`sessionBody`·`sessionTarget`: true. 한 값 파일 안의 차례 검사라 한 PR에 넷을 함께 켤 수 있다(`platform/root/templates/cluster-check.yaml`, 차트 쪽은 `_helpers.tpl` `olive.session.switches`).
- `ledgerCopy`(선택): 1.9의 키 셋과 버킷이 있으면 이 PR에 함께 켤 수 있다(신뢰 묶음이 같은 PR에 들어가 렌더된다). 없으면 false로 두고 나중에 따로 PR로 켠다. 켜면 ns `olive-ledger-copy`에 CronJob과 그 Certificate·ExternalSecret·store가 생긴다. **함정: 감독이 뜨기 전(3.6 4번 전)에 예약 작업이 감독에 연결을 시도하면 112로 실패하고 새 사본이 없다.** 예약 시각은 `platform/olive/templates/ledger-copy.yaml` `schedule`이다. 실패한 Job은 `KubeJobFailed` 대상이고, 다음 작업이 성공해도 실패한 Job이 남아 있는 동안 계속 운다. 그 시각 전에 3.6까지 마치거나 그 경보를 예상한다. **112가 아닌 종료 코드는 예상한 실패가 아니니 원인을 따로 확인한다**(예: 인증서나 R2 자격을 읽지 못하면 연결 전에 111). **감독이 떠 있을 때 따로 켜는 PR은 감독을 다시 띄운다:** 감독 env `OLIVE_LEDGER_COPY_NAMESPACE`가 더해진다(`platform/olive/templates/supervisor-deployment.yaml`, D-274).
- `tools/olive-pki/status.sh` `approved_secrets`: `prod` 목록에 세션 leaf를 더한다. `ledgerCopy`도 켜면 사본 leaf도 더한다. 3.2처럼 관리자 승인을 받고 고치고 `targets`로 대조한다. 빠지면 CI `olive-pki status`가 떨어진다.

- **병합해도 봇과 감독은 다시 뜨지 않는다.** 감독 파드 템플릿은 바뀌지만 감독은 아직 0이다. 출구 프록시 `egress-proxy`는 Git replicas가 1이라 파드 하나가 뜬다. 세션 `session`은 0이다.

병합 뒤 읽기 확인:

```bash
kubectl -n argocd get application olive
kubectl -n olive-session get externalsecret,certificate,deploy,pods,pvc
kubectl -n olive-egress get deploy,pods
kubectl -n olive-control get configmap olive-trust
kubectl get clustersecretstore infisical-olive-executor-session
# ledgerCopy를 함께 켰을 때만
kubectl -n olive-ledger-copy get externalsecret,certificate,cronjob
```

세션 leaf가 신뢰 묶음으로 검증되는지 본다. 세션 leaf는 M2 뒤에 생기므로 3.3 (1)이 아니라 여기서 본다. 신뢰 묶음은 M2가 Git 값에서 낸 ConfigMap `olive-trust`이고, 발급 기관 Secret은 읽지 않는다. 도는 자리, 승인 목록 대조, 함정은 3.3 (1)과 같다: **승인한 대상과 다르면 요청하지 않고, leaf 개인 키는 kubectl 메모리까지 온다.** M2가 든 main에서 돈다.

```bash
bash -euo pipefail <<'EOF'
[ "$(kubectl config current-context)" = homelab ] || { echo "kubectl 문맥이 운영(homelab)이 아니다"; exit 1; }
# 승인 목록의 원천은 main의 status.sh다. targets는 클러스터에 닿지 않고, 목록이 main 렌더와 다르면 실패한다
git fetch -q origin </dev/null && git diff --quiet origin/main -- tools/olive-pki || { echo "origin/main과 같은 저장소 최상위가 아니다. Secret을 요청하지 않았다"; exit 1; }
approved="$(bash tools/olive-pki/status.sh targets --cluster prod </dev/null | sed -n 's/^승인 목록: //p' | jq -r '.[]')" \
  || { echo "승인 목록을 확인하지 못했다. Secret을 요청하지 않았다"; exit 1; }
# 승인한 Secret의 인증서 한 장만 낸다. 함정: kubectl 오류 출력에는 개인 키가 실릴 수 있어 버린다
crt() { # $1 네임스페이스/이름
  local b pem
  grep -qxF -e "$1" <<<"$approved" || { echo "승인 목록에 없어 요청하지 않았다: Secret $1" >&2; exit 1; }
  b="$(kubectl -n "${1%%/*}" get secret "${1#*/}" -o jsonpath='{.data.tls\.crt}' --allow-missing-template-keys=true 2>/dev/null)" \
    || { echo "읽지 못했다(kubectl 오류는 키를 담을 수 있어 내지 않는다). Certificate가 Ready인지 본다: Secret $1" >&2; exit 1; }
  pem="$(printf '%s' "$b" | base64 -d 2>/dev/null)" && [ "$(grep -e '-----BEGIN ' <<<"$pem")" = '-----BEGIN CERTIFICATE-----' ] \
    && openssl x509 <<<"$pem" 2>/dev/null || { echo "tls.crt가 비었거나 온전한 인증서 한 장이 아니다: Secret $1" >&2; exit 1; }
}
# 두 ns의 leaf가 Git 신뢰 묶음으로 검증되면 M2에 넣은 PEM이 실제 발급 기관과 같다
for ns in olive-control olive-session; do
  ca="$(kubectl -n "$ns" get configmap olive-trust -o jsonpath='{.data.ca-bundle\.pem}')" \
    || { echo "$ns의 ConfigMap olive-trust를 읽지 못했다(M2가 아직 동기화되지 않았다)"; exit 1; }
  [ -n "$ca" ] || { echo "$ns의 olive-trust에 신뢰 묶음이 비었다"; exit 1; }
  leaf="$(crt "$ns/olive-tls")"
  openssl verify -CAfile <(printf '%s\n' "$ca") <(printf '%s\n' "$leaf") >/dev/null \
    || { echo "$ns leaf가 신뢰 묶음으로 검증되지 않는다. M2의 trustBundlePem이 지금 발급 기관과 다르다"; exit 1; }
  echo "$ns leaf: 신뢰 묶음으로 검증됨"
done
EOF
```

- **성공 모양:** olive `Synced`·`Healthy`. ExternalSecret `olive-effect-signing-key`(olive-session) `SecretSynced`, Certificate `olive-tls`(olive-session) Ready와 위 블록의 `검증됨` 두 줄, Deployment `session` 0/0·파드 0개, PVC `executor-store`는 Pending(WaitForFirstConsumer라 3.6에서 세션 파드가 뜰 때 Bound). `egress-proxy` 1/1 Running, ConfigMap `olive-trust` 있음, Store Valid.
- **실패 모양:** olive가 `ComparisonError`면 렌더가 멈춘 것이다(3.2 실패 모양의 명령): `session.enabled needs pki.enabled and pki.trustBundlePem`(신뢰 묶음이 비었다), `session.supervisorTarget needs …`(스위치 하나가 빠졌다). root 쪽이면 `cluster-check.yaml`의 세션 차례 메시지다. ExternalSecret이 Ready가 아니면 키 5와 폴더(1.1).
- **되돌리기:** 세션 스위치 넷을 끄는 되돌림 PR(`enabled`는 켠 채라 Application이 남아 나머지를 prune한다). 신뢰 묶음은 남겨도 렌더된다. `ledgerCopy`를 켰으면 신뢰 묶음을 비우기 전에 끈다(켠 채 비우면 olive 렌더가 멈춘다). **같은 PR에서 `approved_secrets`의 `prod` 목록에서 세션 leaf를 뺀다.** 사본 leaf는 사본을 끄는 PR에서만 뺀다. 남기면 CI `olive-pki status`가 떨어지므로 커밋한 뒤 3.2의 `targets`로 대조한다. `olive-session` 네임스페이스와 세션 저장소 PVC는 `Prune=false,Delete=false`라 남는다. 확인은 6절 5번 명령과 같다.

### 3.5 M3 값 PR: 현관 [PR]

전제: 0.2의 새 olive 이미지가 배포 값에 들어갔고, 3.4 확인이 모두 성공 모양이며, 3.3 (2)가 끝났다.

칸: `frontDoor: true`, `frontDoorSigningPublicKeyPem`·`supervisorV2SigningPublicKeyPem`(1.7), 그리고 0.2의 운영 연결 금지 규칙 풀기. 현관을 켜는 조건(`enabled`·`pki.enabled` true, `test.frontDoor` false, 공개 키 둘)은 `cluster-check.yaml`이 보고, 신뢰 묶음은 차트가 본다(M2에서 들어갔다). `tools/olive-pki/status.sh` `approved_secrets`의 `prod` 목록에 현관 leaf를 더한다(3.2처럼 관리자 승인을 받고 `targets`로 대조).

- **병합하면 운영 봇 파드가 한 번 교체된다**(붙이기 칸 `olive-link-env`·파일 셋·원문 PVC 둘이 파드 템플릿을 바꾼다, Recreate). 감독 파드 템플릿(v2 서명 키)도 바뀌지만 감독은 아직 0이라 다시 뜨지 않는다.

병합 뒤 읽기 확인:

```bash
kubectl -n argocd get application olive appset-apps homelab-bot bot-slot
kubectl -n olive-control get externalsecret olive-v2-signing-key
kubectl -n app-homelab-bot get externalsecret olive-front-door-signing-key
kubectl -n app-homelab-bot get certificate olive-front-door
kubectl get clustersecretstore infisical-olive-front-door
kubectl -n app-homelab-bot get pods
kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m | grep -E 'olive_link|front_raw_ready|gateway_ready|config_invalid'
```

- **성공 모양:** Application 넷 `Synced`·`Healthy`(`appset-apps`가 붙이기 칸을 넘긴다. 봇은 아래 미확인 참고), ExternalSecret 둘 `SecretSynced`, Certificate Ready, Store Valid. 봇 1/1 Running, 로그 `olive_link` `mode: "on"`, `front_raw_ready` true, `gateway_ready`. 감독이 0이라 링크는 연결을 되풀이한다(`olive_link_closed` `ECONNREFUSED`).
- **미확인:** 감독이 한 번도 뜨지 않은 채 링크를 켠 봇이 1/1로 버티는지는 시험 클러스터에서 보지 못했다(VM은 감독이 먼저 떠 있었다). 감독이 0으로 내려간 뒤 봇이 1/1로 `ECONNREFUSED` 재시도를 되풀이한 것은 VM 정지 때 보았다.
- **실패 모양:** 봇이 `ContainerCreating`에서 멈춤 → 원문 폴더(3.3 (2)) 또는 olive가 wave 1에서 멈춰 `olive-link-env` ConfigMap이 없다(`platform/olive/templates/front-door.yaml` 머리 주석의 함정). 봇이 CrashLoopBackOff에 `config_invalid`·`OLIVE_LINK_*` 사유 → 링크 재료 꼴. `kubectl -n app-homelab-bot logs deploy/homelab-bot --previous`.
- **되돌리기:** `frontDoor: false`와 공개 키 둘을 비우는 되돌림 PR(봇 파드 한 번 더 교체). **같은 PR에서 `approved_secrets`의 `prod` 목록에서 현관 leaf를 빼고** 커밋한 뒤 3.2의 `targets`로 대조한다. 신뢰 묶음, 세션, 장부 사본은 그대로 둔다. 확인은 6절 3번의 명령이고(끄지 않은 사본의 줄은 빼고), **남은 현관 원문은 지워 주는 것이 없다**(6절 3번 함정). 봇이 죽은 동안 잃는 것은 Discord 조회·관리 요청 거절·webhook 처리이고, 경보는 Telegram으로 간다. Infisical 키 3·4는 꺼진 렌더가 동기화된 뒤에만 지운다(켜진 채 지우면 `SecretSyncedError`).

### 3.6 세션 파드 → 등록표 → 감독 [쓰기]

[olive-session.md](olive-session.md) 3·4절과 같은 차례다. 차이는 Infisical 환경이 `prod`이고 저장소 ID를 `exec`로 읽지 않는다는 것뿐이다.

1. `homelab olive start --only session`(계획, 첫 줄 `켤 계획: 표식 쓰기 olive-session, replicas 0 → 1 session. 아직 쓰지 않았다`) → `homelab olive start --only session --apply`(0 켜짐, 3 준비 전, 1 거절·미완). 정지 자물쇠가 한 곳이라도 걸려 있으면 1이다.
2. 확인(읽기): `kubectl -n olive-session logs deploy/session -c fetch`의 끝 줄 `ready: hc <판>, claude <판>`. `kubectl -n olive-session get pods`에서 첫 기동은 제어가 94로 한 번 끝나 파드 전체가 다시 뜬 뒤(`기동 단계 generation에서 멈췄다(rule_probe)`) 2/2 Running. 제어 로그에 `olive session-executor: store_opened storage=<UUID>` 한 줄, 81~89·70~72 종료 없음. 감독이 없어 `감독 소켓: retry_scheduled(<ms>)`를 되풀이하는 것은 정상이다. 실패 코드는 [olive-session.md](olive-session.md) 5절 표.
3. 2절 블록(등록표 세션 줄, `registry 끝`까지).
4. `homelab olive start --only supervisor`(계획에 감독만) → `homelab olive start --only supervisor --apply`.
5. 확인(읽기). 감독 로그를 변수로 받은 뒤 고른다(`| grep -m1`을 쓰지 않는다):

   ```bash
   kubectl -n olive-control get pods
   logs="$(kubectl -n olive-control logs deploy/supervisor)"; grep -E 'front_door|requiredPeers|restore_step|restore_retry|session_beat|assign_inputs' <<<"$logs" | tail -20
   kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m | grep -E 'olive_link_handshake|olive_link_closed'
   ```

   - **성공 모양**(VM 2026-12-18에서 본 줄): 감독 1/1 Running 재시작 0, `front_door mode=live`, 등록표 `requiredPeers=2`(현관과 세션 실행기), `restore_step` 1~5와 `step=5 intakeMayOpen=true`, 그 뒤 `session_beat`가 `session_live`로 되풀이. 봇 `olive_link_handshake agreed`. 세션 제어 로그에 `session_start` 접수.
   - **실패 모양:** 감독 93 → 등록표 거절(`bad_public_key`, `duplicate_key`, `unknown_target` 등, `kubectl -n olive-control logs deploy/supervisor --previous`). 91 → env(현관 켬과 `test.frontDoor`를 함께 켬 등). `restore_retry step=1`에서 멈춤 → 현관이 답하지 않는다(봇 링크 로그). `intakeMayOpen=false` → `closedBecause`(활성 등록표 줄의 실행기가 붙었는지). 99·100은 고장이 아니다. 종료 코드 표는 [olive-session.md](olive-session.md) 5절.
   - **첫 idle만으로 모델 인증 성공을 판단할 수 없다.** 시험 클러스터에서 가짜 자격으로도 세션 본체의 첫 idle을 확인했다. 운영에서의 기동과 답 글 게시는 미확인이다. 진짜 자격의 확인은 3.7의 모델 답 글이다.
   - **되돌리기:** `homelab olive stop on --apply`(5절). 감독만 내리는 CLI 길은 없다.

### 3.7 Discord 첫 말

관리자가 운영 대화 채널에서 봇을 멘션하고 말한다. 성공 모양: 봇 답 `부탁을 받았어요.`와 봇 로그 `olive_link_input_settled action=input_submit outcome=queued`. 시험 클러스터에서는 진짜 자격으로 첫 입력과 둘째 입력의 Discord 답 글 게시까지 확인했다. 운영에서는 봇의 접수와 모델 답 글 게시를 따로 확인한다. 감독이 없거나 링크가 끊겼으면 답은 `지금은 부탁을 받을 수 없어요.`다.

## 4. 계정 Secret과 자격 판을 함께 바꾸기

**경고: 감독이 떠 있는 동안 판을 바꾸면 감독이 다시 뜨고 진행 중 대화가 끊긴다(D-274).** 판 `supervisor.account.revision`은 감독 env `OLIVE_ACCOUNT_REVISION`이라, 그 값을 바꾸는 병합이 감독 파드를 다시 만든다. 관리자에게 미리 알리고 대화가 없는 때에 병합한다.

- **진짜 토큰을 넣기 직전 승인은 따로 받는다(D-252).** 운영 자격 결정은 0.1 셋째 줄이다.
- **판은 클러스터 값이다(D-282).** 운영은 `platform/root/values-prod.yaml`, 시험 클러스터는 `platform/root/values-vm.yaml`의 `cluster.olive.accountRevision`이고, root가 그 클러스터의 차트 값 `supervisor.account.revision`으로 넘긴다(`platform/root/templates/olive.yaml`). 한 클러스터의 판을 올려도 다른 클러스터의 감독은 다시 뜨지 않는다. 지금 판이 어느 토큰을 가리키는지는 그 값 옆 주석에 적는다. **함정: 차트 기본값(`platform/olive/values.yaml`)에는 판을 넣지 않는다.** 값을 넘기지 않은 클러스터가 그 판으로 뜬다(CI가 빈 기본값을 요구한다).
- 판의 꼴은 v1 revision(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, `platform/olive/values.schema.json`)이다. 올리브를 켠 클러스터에서 비우면 olive 렌더가 required로 멈춘다(판 없이 뜬 감독은 자격 참조를 만들지 않아 새 실행이 0인 채 조용히 뜬다. 그보다 렌더에서 멈추는 쪽이 빠뜨림이 드러난다). **한 번 쓴 판 이름을 다른 값에 다시 쓰지 않고, 다른 클러스터와 같은 이름도 쓰지 않는다:** 감독은 판을 자격 참조에 싣는다(올리브 README `OLIVE_ACCOUNT_REVISION`). 두 클러스터의 같은 이름은 CI(`tools/ci/olive.ts` olive-account-revision)가 거절하지만, 지난 이름의 재사용은 Git 이력이라 CI가 보지 않는다.
- **경합(미확인, D-111):** 감독은 계정 Secret을 볼륨으로 받는다. Infisical 값을 바꾸면 ESO가 다음 동기화(`refreshInterval: 1h`, 강제 동기화면 곧)에 Secret을 바꾸고, 감독이 판을 올리기 전에 새 값을 쓰는지는 확인하지 않았다.

차례:

1. **토큰 발급(관리자):** 올리브 전용 구독(D-09의 `claude-work`)으로 `claude setup-token`. 유효 1년이고 발급일을 적어 둔다(`docs/plans/2026-11-13-olive/accounts.md`).
2. **토큰 넣기 [Infisical]:** 값은 가려진 입력으로만 받는다. 꼴은 CLI의 토큰 꼴(`cli/src/core/input.ts` `TOKEN_FORM`)과 같게 본다.

```bash
bash -euo pipefail <<'EOF'
[ -n "${HOMELAB_INFISICAL_PROJECT_ID:-}" ] || read -r -p 'Infisical homelab project ID: ' HOMELAB_INFISICAL_PROJECT_ID </dev/tty
pid="$HOMELAB_INFISICAL_PROJECT_ID"
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "project ID가 UUID 형식이 아니다"; exit 1; }
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then
  rm -f ~/.infisical/secrets-backup/.probe; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1
fi
read -rs -p '올리브 전용 장기 토큰(화면에 보이지 않음): ' tok </dev/tty; echo
[[ "$tok" =~ ^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{20,}$ ]] || { unset tok; echo "토큰 꼴이 아니다. 넣지 않았다"; exit 1; }
printf '%s' "$tok" | infisical secrets set --env prod --projectId "$pid" --path /bot-accounts/claude-olive --silent 'CLAUDE_CODE_OAUTH_TOKEN=@/dev/stdin' >/dev/null
unset tok
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "토큰 넣음: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
EOF
```

성공 모양: 마지막 줄 `토큰 넣음: <UTC 시각>`. 그 시각을 3번에 쓴다. 확인은 1.6(이름과 길이만).
3. **Secret 동기화 확인(M1 뒤에만, 읽기와 주석 쓰기):** 2절 블록 끝과 같은 꼴로 `kubectl -n olive-control annotate externalsecret olive-account-claude-olive force-sync="$(date +%s)" --overwrite` 뒤 `refreshTime`이 2번 시각 뒤이고 `SecretSynced`일 때까지 본다. M1 전이면 이 단계는 없다(M1 병합이 처음 동기화한다).
4. **판 올림 PR [PR]:** 토큰을 바꾼 클러스터의 `platform/root/values-<클러스터>.yaml` `cluster.olive.accountRevision`을 새 판 이름으로(운영은 `values-prod.yaml`). 3번이 끝난 뒤에만 병합한다(감독이 새 판과 옛 Secret으로 뜨지 않게). 운영 첫 판은 따로 PR을 내지 않고 M1 PR(3.2)에 넣는다: 판 없이 올리브를 켜면 olive 렌더가 멈춘다. 운영 감독을 처음 켜기 전(3.6 4번 전)에 병합하면 이 PR로 인한 감독 재시작은 없다.
5. **감독이 새 판을 읽었는지 확인(읽기):**

```bash
kubectl -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_ACCOUNT_REVISION")].value}{"\n"}'
kubectl -n olive-control get pods
logs="$(kubectl -n olive-control logs deploy/supervisor)"; grep -E 'assign_inputs' <<<"$logs" | tail -1
```

M1 전이면 감독 Deployment가 아직 없어 첫 줄이 NotFound로 끝난다. 그때는 이 확인을 3.2 확인 뒤에 한다. 성공 모양: 첫 줄이 새 판 이름, 감독 파드가 병합 뒤 새로 떠 Running, `assign_inputs` 줄의 `accountRevision`이 `true`(판 값이 있다는 뜻이고 판 이름은 로그에 없다). 감독이 0이면 env만 보고, 파드 확인은 3.6 5번이다.
6. **철회와 되돌리기:**
   - 옛 토큰은 새 판이 확인된 뒤 관리자가 공급자 쪽에서 철회한다(이 저장소 밖, 방법은 `accounts.md` "삭제(B-17)"). 철회가 관리자의 다른 로그인에 미치는 범위는 미확인이다.
   - **유출이면 먼저 정지한다:** `homelab olive stop on --apply`(5절) 뒤에 철회한다(`accounts.md`).
   - 새 토큰이 인증에 실패하면 2~5번을 새 토큰과 새 판 이름으로 다시 한다. 옛 판 이름으로 되돌리지 않는다. Infisical 원본만 지워서는 끝나지 않는다: Secret은 `deletionPolicy: Retain`이라 마지막 값이 남는다.

## 5. 운영에서 정지 걸기·풀기

`homelab olive stop on`(계획) → `homelab olive stop on --apply`. 계획 첫 줄은 `정지 계획: 현관 정지 원장에 걸기, 자물쇠 <N>곳(<네임스페이스>), replicas 0 <대상>. 아직 쓰지 않았다`다.

- **하는 것**(`cli/src/commands/olive-stop-write.ts`): 봇 DB의 현관 정지 원장에 걸기를 적고, `targets.yaml`에서 `stop: true`인 줄 가운데 클러스터에 실제로 있는 네임스페이스에만 자물쇠(ResourceQuota `olive-stop`, 파드 0개)를 걸고(없는 곳은 건너뛰고 계획에 "없는 네임스페이스"로 적는다. 운영은 작업자 실행기 둘을 렌더하지 않아 `olive-diagnosis`·`olive-reader`가 없다), 그 Deployment의 replicas를 0으로 쓴 뒤 상한 120초(임시값 `HOLD_ZERO_SEC`) 동안 지켜본다. 원장에 적지 못해도 자물쇠와 replicas 0은 건다.
- **함정: 운영에서는 `sandbox` 네임스페이스 전체가 함께 잠긴다.** 정지 대상에 writer(`sandbox/worker-task`)가 있고 자물쇠는 네임스페이스 단위다(`platform/olive/targets.yaml` writer 줄 주석). 잠긴 동안 `sandbox`에는 새 파드가 뜨지 못한다: 봇의 대화·리뷰 작업자(`worker`)와 작업 레인(`worker-task`, replicas 0으로도 써짐), 모델 중계(`model-relay-chat`·`model-relay-task`)가 죽거나 다시 만들어져야 할 때 뜨지 못한다. 이미 떠 있는 파드는 자물쇠만으로는 지워지지 않는다(ResourceQuota는 새 파드만 막는다). VM에서는 자물쇠 5곳(`olive-control`·`olive-diagnosis`·`olive-reader`·`olive-session`·`sandbox`)을 걸었다(2026-12-18, 작업자 실행기를 렌더하는 클러스터). 운영에서는 그 가운데 있는 곳만이다(M2 뒤면 `olive-control`·`olive-session`·`sandbox`).
- **봇 쪽:** 정지 원장이 닫혔으면 대화 채널의 말에 정지 중 안내로 답한다. 링크는 감독이 0이라 `olive_link_closed` `ECONNREFUSED` 재시도를 되풀이하고 봇은 1/1 그대로다(VM에서 봄).
- **확인(읽기):** `homelab olive stop status`, `homelab olive stop verify`(Kubernetes에서 실행 파드 소멸, 노드 확인 없음).
- **경보:** 자물쇠가 걸린 동안은 꺼짐 경보 `OliveDownWhileEnabled`가 울지 않는다. 풀고 켜지 않은 채 15분이 지나면 운다([olive-session.md](olive-session.md) 3절).

풀기: `homelab olive stop off`(계획) → `homelab olive stop off --apply`. 원장에 풀기를 적은 뒤에만 자물쇠를 지운다. 감독이 `released`를 확인하기 전이면 `release_pending`(3)으로 끝날 수 있다. **replicas는 올리지 않는다.** 이어서 `homelab olive start --apply`(감독 → 세션 파드). 감독이 새로 뜨므로 정지 전의 대화는 이어지지 않는다(D-274). 다시 켤 때 등록표는 그대로 쓴다(세션 저장소를 비우지 않았으면 저장소 ID가 같다).

## 6. 올리브 전체 끄기

**값 PR을 한 PR로 묶지 않는다.** `cluster.olive.enabled`를 끄는 PR이 병합되면 root가 `olive`·`cert-manager-approver-policy` Application을 지우는데, 둘 다 resources-finalizer가 없어(`platform/root/templates/olive.yaml`, 규칙은 `platform/root/templates/_helpers.tpl` "resources-finalizer는 기본으로 붙이지 않는다") 그때 남아 있던 자식 리소스는 지워지지 않고 Argo CD 추적 없이 남는다. M3·M2 되돌림을 M1 되돌림과 함께 병합하면 꺼진 세션·현관 값을 동기화할 Application이 먼저 사라져 세션 Deployment·출구 프록시·현관 재료와 그 ExternalSecret까지 남는다. 그래서 Application이 살아 있는 동안 값 PR을 하나씩 병합해 prune을 확인하고, 마지막 M1 되돌림 뒤에 남는 것만 손으로 지운다(같은 꼴의 선례: `platform/root/templates/go.yaml` 머리 주석).

단계마다 병합 → 아래 읽기 확인이 성공 모양 → 다음 단계다. 단계별로 사라지는 것은 운영 값에 덮어 본 `helm template`의 렌더 차이다(2026-12-18). 클러스터에서 끝까지 꺼 본 적은 없다(아래 미확인).

**Secret이 지워졌는지는 `secret_gone`으로만 본다.** `kubectl get secret`은 `-o name`이어도 Secret 본문을 받을 수 있어, 지워지지 않은 모델 토큰이나 서명 키가 kubectl 메모리까지 온다. 아래 함수는 이름마다 메타데이터 전용 요청 하나를 보낸다([rotate.md](rotate.md) 3i 조건 7). 3·5·8번을 하는 터미널에 한 번 붙여 넣는다:

```bash
secret_gone() { # 네임스페이스/이름...
  bash -euo pipefail -s -- "$@" <<'EOF'
[ "$(kubectl config current-context)" = homelab ] || { echo "kubectl 문맥이 운영(homelab)이 아니다"; exit 1; }
[ $# -gt 0 ] || { echo "볼 Secret(네임스페이스/이름)을 적는다"; exit 1; }
# kubectl get은 Accept를 고르지 못한다. 프록시 너머로 curl이 메타데이터만 요청하고 본문은 버린다
dir="$(mktemp -d)"
kubectl proxy --unix-socket="$dir/s" </dev/null >/dev/null 2>&1 & pid=$!
trap 'kill "$pid" 2>/dev/null || :; rm -f "$dir/s"; rmdir "$dir"' EXIT
for _ in $(seq 50); do [ -S "$dir/s" ] && break; sleep 0.1; done
for n in "$@"; do
  code="$(curl -sS -m 30 -o /dev/null -w '%{http_code}' --unix-socket "$dir/s" -H 'Accept: application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1' \
    "http://localhost/api/v1/namespaces/${n%%/*}/secrets/${n#*/}")" || { echo "$n: 읽지 못했다. 멈춘다"; exit 1; }
  case $code in
    404) echo "$n: 없음" ;;
    200) echo "$n: 아직 있다. 멈춘다"; exit 1 ;;
    *) echo "$n: 읽지 못했다(HTTP $code). 멈춘다"; exit 1 ;;
  esac
done
EOF
}
```

**적은 이름이 모두 `없음`이고 0으로 끝났을 때만 지워진 것이다.** 있거나 읽지 못했으면 다음 단계로 가지 않는다.

1. **정지 [쓰기]:** `homelab olive stop on --apply`(5절). **이때부터 `sandbox` 네임스페이스도 잠긴다**(5절 함정). 4번에서 풀 때까지 봇 작업자가 새로 뜨지 못하므로 1~4번을 이어서 한다.
2. **등록표 세션 줄을 지운다 [Infisical]:** 2절 되돌리기. 세션 자리를 대상 표에서 빼는 M2 되돌림(5번)보다 먼저다([olive-session.md](olive-session.md) 6절 2~3번).
3. **M3 되돌림 [PR]:** `frontDoor: false`와 공개 키 둘을 비운다(봇 파드 1회 교체). 장부 사본을 켰으면 `ledgerCopy: false`도 이 PR에 넣는다. 사본을 켠 채 신뢰 묶음을 비우면 olive 렌더가 멈추고(`pki.trustBundlePem is required when ledgerCopy.enabled is true`), 켠 채 `enabled`를 끄면 root 렌더가 멈춘다(`cluster-check.yaml` ledgerCopy 검사).
   - `tools/olive-pki/status.sh` `approved_secrets`의 `prod` 목록에서 현관 leaf를 함께 뺀다(장부 사본을 이 PR에서 끄면 사본 leaf도). 남기면 CI `olive-pki status`가 떨어지므로 커밋한 뒤 3.2의 `targets`로 대조한다.
   - **함정: 이 PR 뒤에는 남은 현관 원문을 지워 주는 것이 없다.** 운영에는 만료 원문을 지우는 봇 밖 CronJob이 렌더되지 않고(`cluster.frontRaw.purgeImage` 없음), 봇 파드에서는 원문 볼륨이 떨어진다. 기한(D-201)이 지나도 호스트 두 폴더에 남는다.
   - 사라지는 것: ExternalSecret `app-homelab-bot/olive-front-door-signing-key`·`olive-control/olive-v2-signing-key`, Certificate `app-homelab-bot/olive-front-door`, ConfigMap `olive-link-env`·`olive-link-files`, ClusterSecretStore `infisical-olive-front-door`, CertificateRequestPolicy `olive-tls-front-door`. 사본을 껐으면 ns `olive-ledger-copy`째(CronJob, ExternalSecret `olive-ledger-copy-r2`, Certificate, Store `infisical-olive-ledger-copy`, 규칙 `olive-tls-ledger-copy`).
   - ExternalSecret이 prune되면 같은 이름의 Secret도 Kubernetes GC로 지워진다(`creationPolicy: Owner`, `platform/olive/templates/supervisor-externalsecrets.yaml` 머리 주석). cert-manager가 낸 Secret(`olive-front-door-tls`, `olive-ledger-copy-tls`)은 Certificate를 지워도 남는다고 본다(7번).

   ```bash
   kubectl -n argocd get application olive homelab-bot
   kubectl -n app-homelab-bot get externalsecret,certificate,configmap -o name | grep olive
   kubectl -n olive-control get externalsecret olive-v2-signing-key
   kubectl get clustersecretstore -o name | grep -E 'front-door|ledger-copy'
   kubectl get ns olive-ledger-copy
   secret_gone app-homelab-bot/olive-front-door-signing-key olive-control/olive-v2-signing-key
   kubectl -n app-homelab-bot get pods
   kubectl -n app-homelab-bot logs deploy/homelab-bot | grep -w olive_link
   ```

   - **성공 모양:** 두 Application `Synced`, 리소스 이름을 거르는 `grep` 두 줄은 아무것도 내지 않고, ExternalSecret과 네임스페이스는 NotFound, `secret_gone`은 둘 다 `없음`. 남아 있으면 다음으로 가지 않는다.
   - **봇 교체가 끝나고 링크가 꺼졌는지도 본다:** 병합 뒤 새로 뜬 봇 파드가 1/1 Running이고 옛 파드가 없으며, 그 로그의 `olive_link`가 `mode: "off"`다. 링크가 켜진 봇이 4번의 풀기를 처리하면 원장이 풀리지 않는다.
4. **시작 표식 지우기와 정지 풀기 [쓰기]:** 감독·세션 Deployment가 아직 replicas 0으로 있는 지금 푼다(풀기가 돌아 본 모양이다). 표식을 먼저 지운다: 표식이 남은 채 풀면 15분 뒤 `OliveDownWhileEnabled`가 운다(`platform/observability/stack/vmalert/rules/olive.yaml`: 표식이 있고 Deployment가 준비 0). CLI는 표식을 쓰기만 하고 지우지 않는다(`cli/src/core/olive.ts`).

   ```bash
   kubectl annotate namespace olive-control olive-session homelab.ukyi.app/olive-started-
   homelab olive stop off
   homelab olive stop off --apply
   homelab olive stop status
   ```

   - **성공 모양:** 풀기가 `풀림`(0)으로 끝나고 출력에 `접수(현관): 원장 풀림`이 있으며, `stop status`에 자물쇠가 없고 대상 replicas가 모두 0이다. 이 넷이 다 맞을 때만 5번으로 간다.
   - **실패 모양: `현관 풀기 대기`(3)면 5번으로 가지 않는다.** 링크가 켜진 봇이 풀기를 받아 원장이 감독의 확인을 기다리는 것인데, 감독은 0이고 다시 켜지 않으므로 그대로 두면 끝나지 않는다. 자물쇠는 이미 지워졌다. 3번의 봇 교체와 링크 꺼짐을 확인한 뒤 `homelab olive stop off --apply`를 다시 해 0을 본다. 그래도 0이 아니면 멈춘다.
   - **`homelab olive start`는 하지 않는다.** Git 값은 0이고 replicas를 올리는 길은 CLI `start`뿐이라 파드는 0으로 남는다.
5. **M2 되돌림 [PR]:** 세션 스위치 넷을 끄고 `trustBundlePem`을 비운다. `approved_secrets`의 `prod` 목록에서 세션 leaf도 뺀다(남기면 CI `olive-pki status`가 떨어진다. 사본 leaf는 사본을 끈 3번에서 이미 뺐다). 커밋한 뒤 3.2의 `targets`로 대조한다. 사라지는 것: ns `olive-egress`째(출구 프록시 Deployment·Service·ConfigMap·정책), `olive-session`의 Deployment `session`·ExternalSecret `olive-effect-signing-key`·Certificate `olive-tls`·ResourceQuota·SA·정책, Store `infisical-olive-executor-session`, 규칙 `olive-tls-session`, ConfigMap `olive-trust`(`olive-control`·`olive-session`. 작업자 실행기를 렌더하는 클러스터면 `olive-diagnosis`·`olive-reader`에도 있다). 남는 것: ns `olive-session`과 PVC `executor-store`(`Prune=false,Delete=false`).

   ```bash
   kubectl -n olive-session get deploy,externalsecret,certificate,pvc
   secret_gone olive-session/olive-effect-signing-key
   kubectl get ns olive-egress
   kubectl get clustersecretstore infisical-olive-executor-session
   ```

   - **성공 모양:** 첫 줄에 PVC `executor-store`만 있고, `secret_gone`은 `없음`, 나머지는 NotFound(ns는 Terminating을 거쳐 없어진다).
6. **M1 되돌림 직전 확인(읽기):** Application이 들고 있는 자식이 M1 몫뿐인지 본다.

   ```bash
   kubectl -n argocd get application olive -o jsonpath='{range .status.resources[*]}{.kind} {.namespace}/{.name}{"\n"}{end}' \
     | grep -E 'olive-session|olive-egress|olive-ledger-copy|app-homelab-bot|front-door|ledger-copy|executor-session|olive-trust'
   ```

   - **성공 모양:** 아무 줄도 없거나 `Namespace /olive-session`·`PersistentVolumeClaim olive-session/executor-store` 두 줄뿐(지우지 않는 리소스라 목록에 남을 수 있다). 다른 줄이 있으면 3·5번의 prune이 끝나지 않은 것이니 M1 되돌림을 병합하지 않는다.
7. **M1 되돌림 [PR]:** 3.2의 칸을 되돌린다(`enabled`·`pki.enabled`·`certManagerApproverPolicy.enabled` false와 `OLIVE_CLUSTER_STATE` prod 줄, 공개 키·`registryEnvironment`·`accountRevision`을 비움, `frontRaw`·`FRONT_RAW_HOST_DIR`·`FRONT_RAW_CLUSTERS`와 `host-bulk` 시험, `approved_secrets`의 `prod` 목록에 남은 발급 기관 Secret과 감독 leaf). root 렌더에서 사라지는 것은 Application `olive`·`cert-manager-approver-policy` 둘이고, cert-manager 기본 승인자 범위가 원래대로 돌아간다. 확인: `kubectl -n argocd get application olive cert-manager-approver-policy`가 둘 다 NotFound.
   - **남는 것(추적 없음):** M1 렌더의 olive 자식 전부: ns `olive-control`과 그 안의 Deployment·ExternalSecret·Certificate·PVC·NetworkPolicy·ResourceQuota·SA·Service, ClusterSecretStore `infisical-olive`, ClusterIssuer `olive-internal-g<세대>`, Issuer `cert-manager/olive-ca-bootstrap`, Certificate `cert-manager/olive-internal-ca-g<세대>`, CertificateRequestPolicy, ClusterRole·ClusterRoleBinding `olive-pki-policy-use`. approver-policy 쪽은 Deployment·webhook·CRD가 남는다(`platform/root/templates/cert-manager-approver-policy.yaml` 머리 주석).
   - 원문 볼륨의 PV·PVC·StorageClass `local-front-raw`도 남는다(`Prune=false,Delete=false`). ConfigMap `front-raw-env`만 지워진다(`platform/bot-slot/templates/front-raw.yaml`).
   - **함정: 남은 ExternalSecret은 계속 동기화한다.** 이 상태에서 Infisical 키를 먼저 지우면 `deletionPolicy: Retain`이라 Secret에 마지막 값(모델 토큰 포함)이 그대로 남는다. 8번 차례를 지킨다.
   - **함정: ClusterIssuer가 남은 채 approver-policy가 꺼지면 기본 승인자가 그 ClusterIssuer 요청까지 내용을 보지 않고 승인한다**(같은 주석). 8번의 ClusterIssuer 지우기를 미루지 않는다.
8. **남은 것 지우기 [쓰기]:** 문맥을 확인한 뒤 이 차례로 한다. 값은 읽지 않고 이름으로만 확인한다.
   1. Deployment: `kubectl -n olive-control delete deploy supervisor --ignore-not-found`(실행기를 렌더했으면 `olive-diagnosis`·`olive-reader`의 `executor`도).
   2. ExternalSecret: `kubectl -n olive-control delete externalsecret olive-signing-key olive-registry olive-account-claude-olive --ignore-not-found`(실행기를 렌더했으면 두 ns의 `olive-effect-signing-key`도). 확인: `secret_gone olive-control/olive-signing-key olive-control/olive-registry olive-control/olive-account-claude-olive`가 셋 다 `없음`이다(GC. 실행기를 렌더했으면 두 ns의 `olive-effect-signing-key`도 적는다). 남아 있으면 다음으로 가지 않는다.
   3. **[Infisical]** 2번 확인 뒤에만 1.1 표의 키를 지운다(관리자가 콘솔에서). 모델 토큰(7)은 공급자 쪽 철회도 함께 한다(4절 6번).
   4. ClusterSecretStore: `kubectl delete clustersecretstore infisical-olive --ignore-not-found`(실행기를 렌더했으면 `infisical-olive-executor-diagnosis`·`infisical-olive-executor-reader`도).
   5. 인증서: ClusterIssuer `olive-internal-g<세대>`, leaf Certificate `olive-tls`(`olive-control` 등)와 남은 leaf Secret(`olive-control`·`olive-session`의 `olive-tls`, `app-homelab-bot/olive-front-door-tls`. 사본의 `olive-ledger-copy-tls`는 3번에서 ns째 지워졌다), CertificateRequestPolicy(`kubectl get certificaterequestpolicy -o name | grep olive-tls`), ClusterRole·ClusterRoleBinding `olive-pki-policy-use`. **발급 기관(Issuer `olive-ca-bootstrap`, Certificate·Secret `olive-internal-ca-g<세대>`)은 이 절에서 지우지 않는다**([rotate.md](rotate.md) 3i "끄는 것은 폐기가 아니다". 다시 켤 때 한 번 쓴 세대 번호를 다시 쓰지 않는다).
   6. 나머지 `olive-control`(등)의 NetworkPolicy·ResourceQuota `olive-limits`·SA·Service·ConfigMap. 확인: `kubectl -n olive-control get all,externalsecret,certificate,networkpolicy,resourcequota,configmap,serviceaccount`에 PVC 말고 올리브 것이 없다.
9. **데이터 [쓰기, 되돌릴 수 없음]:** 감독 장부 PVC `olive-control/ledger`, 세션 저장소 PVC `olive-session/executor-store`(실행기를 렌더했으면 그 둘), 그 네임스페이스는 다시 켤 생각이 없을 때만 지운다. 지우기 전에 장부·저장소를 [olive-ledger.md](olive-ledger.md)로 보관한다. 남겨 두면 다시 켤 때 옛 장부와 옛 저장소 ID로 뜬다(장부는 한 방향으로 이관되어 옛 이미지로 되돌리면 `too_new`(94)이고 되돌리려면 장부 초기화다).

**끈 뒤에도 남는 것:** 9번을 해도 발급 기관과 그 세대 번호, 봇 DB의 정지 원장 기록과 현관 표의 행, 호스트의 원문 폴더 둘(3번 함정), Discord에 나간 글은 남는다. 9번을 하지 않으면 장부·세션 저장소 PVC와 그 네임스페이스도 남는다.

**다시 켤 때 9번을 하지 않았다면 3절의 첫 설치 판정을 그대로 쓰지 않는다.** 세션 네임스페이스 NotFound(3.2), `장부를 만들었다`(3.3), PVC `executor-store` Pending(3.4)은 첫 설치에서만 맞고, 데이터가 정상으로 남아 있으면 셋 다 어긋난다. 먼저 남은 네임스페이스·PVC와 장부·저장소 ID를 확인한다. **장부를 새로 시작할지는 관리자 결정 전까지 보류한다.** 새로 시작하면 실행기 저장소도 함께 비운다([olive-ledger.md](olive-ledger.md)).

세대와 판 이름은 9번을 했는지와 상관없이 바꾼다. 다시 켤 때는 `cluster.olive.pki.generations`·`activeGeneration`을 이 클러스터에서 쓴 적 없는 번호로 하고, `approved_secrets`의 발급 기관 Secret 이름도 그 세대로 맞춘다([rotate.md](rotate.md) 3i). 자격 판 이름도 새로 짓는다(4절).

**미확인(켜 본 적 없음):** 운영·VM 어디서도 이 차례로 끝까지 꺼 보지 않았다. 링크를 끈 봇에서 4번의 풀기가 실제로 `풀림`(0)으로 끝나는지(봇 코드로는 그렇다), 6번 목록에 지우지 않는 리소스가 남는 모양, cert-manager가 Certificate를 지울 때 그 Secret을 남기는지(저장소 값에 `enableCertificateOwnerRef` 설정이 없어 기본값으로 본다), approver-policy가 남긴 Deployment·webhook·CRD를 지우는 차례는 보지 않았다.
