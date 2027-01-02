# 올리브 운영 켜기: 키, 등록표, 켜는 차례, 자격 판, 정지

운영 클러스터에서 올리브(대화 시범 O26)를 처음 켤 때 관리자가 손으로 하는 절차다. 운영 Infisical(prod)에 키를 넣고, 값 PR 셋(M1 발급 기관, M2 신뢰 묶음과 세션, M3 현관)과 그 사이의 관리자 손을 차례대로 하고, 등록표에 세션 줄을 넣어 감독을 켠다. 모델 자격(계정 Secret과 판)을 바꾸는 절차와 운영에서 정지를 걸고 푸는 영향도 여기에 있다. 진단이 켜진 뒤 지표나 로그 저장소가 OOM으로 다시 떴을 때 할 일은 8절이고, 현관 봇의 스위치(입력의 판, 앞 대화, "잊어 줘", "이 대화 다시 봐 줘")를 켜고 끄는 순서는 9절(잊은 말을 다 지우지 못했다는 경보는 9.1절), 세션이 까닭 모르게 멈췄다는 경보가 왔을 때 할 일은 10절, 감독에 구독 계정을 더하고 떼는 차례는 11절, 진단 메모를 30일 보관하고 지난 일과 병합된 지식 글을 찾게 하고 "기억해 둬"를 받게 하고 대화에서 배우게 하는 차례는 12절, 시작 알림을 답과 가르게 하는 차례는 13절, 구독 계정이 막혔다는 경보가 왔을 때 할 일은 14절, 봇이 말을 받지 못했다는 경보가 왔을 때 할 일은 15절이다.

- **작성(`author`)과 리뷰(`reviewer`, 자체 리뷰와 공개 PR 리뷰)를 켜고 끄기는 [olive-author.md](olive-author.md)다.** 그 이미지나 모델을 되돌리는 PR이 CI의 `olive models` 에서 종료 3으로 막히면 같은 문서 4절 머리를 본다. 격리 읽기(`reader`)는 [olive-reader.md](olive-reader.md)다.
- **시험 클러스터(VM)에서는 9절과 4절의 발급 기록 블록 둘(고치기, 확인하기) 말고는 이 문서를 쓰지 않는다.** VM은 [olive-session.md](olive-session.md)(Infisical dev, 세션 파드 세우기)다. 그 밖의 블록은 Infisical `prod`와 운영 kubectl 문맥만 받는다.
- **정하지 않은 것과, 정했지만 구현 PR 전인 것은 채우지 않았다.** 0.1에서 결정 전이거나 PR 전인 줄은 그 단계에서 멈춘다. 값 PR의 정확한 diff는 그 PR의 몫이고, 여기서는 칸 이름만 가리킨다.
- **감독이 다시 뜨면 진행 중 대화가 끊긴다(D-274).** 감독 이미지를 바꾸는 배포, 감독 env를 바꾸는 값 PR(4절의 자격 판 포함), D-197의 스스로 재시작이 모두 그렇다. 세션을 끝내고 새로 띄우며 대화 문맥은 잃는다. **돌고 있던 작업자도 실패로 끝난다.** 떠 있는 감독을 다시 띄우는 병합은 모두 그 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인(게시를 기다리는 답 글 0, `대기 0`, `작업자 자리 사용 가능: 예`)을 한다.
- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-63(등록표는 관리자가 Infisical에), D-73(실행기 서명 키), D-87·D-202·D-229(v2 후보 표시와 운영 연결), D-111(자격 판), D-116(클러스터별 인증서), D-197(필수 실행기), D-200(v2 서명 키), D-234(원문 볼륨), D-252(진짜 자격 사용 승인), D-274(감독 재시작과 대화), D-279~D-282(작업자 실행기 렌더, 운영 등록 이름, 운영 모델 자격, 클러스터별 자격 판), D-287~D-294(켠 뒤로 미룬 것, 상태 확인 자리, 지문 승인, 발급 기관 수명, 공개 키 분실, 장부 사본, 원문 정리 작업, 첫 대화). 키를 읽는 쪽은 `platform/olive/templates/`의 ExternalSecret이다.

표시: **[Infisical]** 관리자가 Infisical(prod)에 쓴다. **[PR]** main을 바꾸는 값 PR이고 병합하면 운영 클러스터가 바뀐다(관리자 승인). **[쓰기]** 클러스터를 바꾸는 명령이다(관리자 승인 뒤에 한다. 첫 켜기에서 이미 승인된 것은 3절 머리에 있다). 표시가 없으면 읽기만 한다. 명령의 `kubectl`은 운영 kubeconfig(문맥 `homelab`)를 가리킨다. 쓰기 블록은 첫 줄에서 문맥을 확인한다.

## 0. 켜기 전에 정해져 있어야 하는 것

### 0.1 관리자 결정(이 문서가 채우지 않음)

| 무엇 | 걸리는 단계 | 왜 막히나 | 결정 |
|---|---|---|---|
| 작업자 실행기 둘(진단·읽기)을 운영에서 어떻게 둘지 | 1.8, 3.2 | 작업자 실행기를 렌더하는 클러스터에서는 차트가 `targets.yaml`의 kind executor 줄을 `start: false`여도 렌더하고, 그 렌더가 `roleImages`·`roleProfiles`를 required로 요구한다(`platform/olive/templates/executor-deployments.yaml`, `_helpers.tpl`). 렌더된 실행기 ExternalSecret(`executor-externalsecrets.yaml`)이 동기화되려면 `/olive/executors/diagnosis`·`/olive/executors/reader`의 키도 있어야 한다 | 정함: 진단만 렌더하고 읽기 실행기는 렌더하지 않는다. 클러스터 값 `cluster.olive.workerExecutors`가 켤 실행기의 목록이다(`platform/root/values-prod.yaml`, 1.8). 진단은 `cluster.olive.diagnosis`가 이미지와 프로필을 대므로 운영 값의 빈 `roleImages`·`roleProfiles`로도 렌더가 멈추지 않는다. 올리브를 처음부터 다시 켤 때는 셋을 끈 채 시작한다(3.2) |
| 운영 `registryEnvironment` 이름 | 1.5, 3.2 | 감독 env `OLIVE_ENVIRONMENT`와 등록표 문서의 `environment`가 같아야 한다. `vm`은 쓰지 않는다(D-125, `platform/root/values-prod.yaml` 주석) | 정함(D-280): `prod` |
| 운영 모델 자격(진짜 토큰을 넣는 승인과 판 값) | 4절, 3.2 | 진짜 자격 사용 승인은 미루지 않는다(D-252). 판은 클러스터 값 `cluster.olive.accountRevision`이고, 올리브를 켠 클러스터에서 비면 olive 렌더가 멈춘다(4절 머리) | 정함: 자격은 `claude-work`의 운영 전용 새 1년 토큰(D-281). 판은 클러스터별 값으로 나눴다(D-282, 운영은 `platform/root/values-prod.yaml`). 운영 첫 판 이름은 `prod-1`이고 M1 PR이 넣는다(3.2). 토큰은 관리자가 M1 병합 직전에 직접 넣고, 넣는 것이 사용 승인이다(D-252) |
| 공개 키를 잃었을 때의 길 | 1.4, 2절 | 이 문서는 만들 때 공개 값을 저장소 밖 폴더에 남기게 한다. 그 파일을 값 PR이나 등록표에 쓰기 전에 잃으면 짝 개인 키를 쓸 수 없다. 이미 Git(값 PR)이나 등록표에 들어간 공개 값은 거기서 읽으면 되므로 잃은 것이 아니다 | 정함(D-291): 새로 만든다. 개인 키에서 다시 계산하지 않고, Infisical에 공개 키를 함께 적어 두지도 않는다. **함정: 1.4 블록은 있는 키를 덮어쓰지 않아 옛 키를 먼저 지워야 하고, Infisical 키 삭제는 그때마다 관리자에게 묻는다**(1.4 "중간에 멈췄을 때") |
| 발급 기관의 수명과 교체 주기 | 3.2 | `pki.enabled`를 켜는 순간 차트에 적힌 값(`platform/olive/values.yaml` `pki`)으로 발급된다 | 정함(D-290): 차트의 지금 값 그대로다. 발급 기관은 10년이고 만료 1년 전에 같은 키로 갱신하며, 통신 인증서는 30일이고 만료 10일 전에 갱신한다. 정기 교체는 하지 않고, 키가 샜을 때와 만료 1년 전 갱신 때만 바꾼다. **두 경우의 절차는 아직 없다(0.3).** 발급 기관 키를 두는 자리와 인증서 신원 규칙은 D-290에 들어 있지 않다. 차트의 지금 값으로 들어가고, D-58대로 관리자가 배포 PR(M1)에서 본다. 3절 머리의 병합 조건은 그대로다 |
| 운영 상태 확인(`tools/olive-pki/status.sh`)을 돌릴 자리와 기대 API 주소 규칙 | 3.3 (1), 3.4 | 운영 kubeconfig의 주소는 운영 호스트(`127.0.0.1`)와 관리자 기기(MagicDNS 이름, 저장소 밖)가 다르다 | 정함(D-288): 운영 호스트에서만 돌린다. 기대 주소는 `https://127.0.0.1:6443`이다. 관리자 기기에서 부르면 첫 조회 전에 10으로 멈춘다([rotate.md](rotate.md) 3i "운영은 운영 호스트에서만 돌린다") |

### 0.2 문서가 켜기 전 조건으로 둔 것

이 문서 밖의 PR과 확인이다. 하나라도 남았으면 3절의 해당 PR을 병합하지 않는다.

- **olive 이미지(D-87·D-229, 반영됨):** v2 후보 표시와 감독의 `vm` 이름 제한은 olive #174로, 봇 링크 스위치의 `vm` 상수는 homelab-bot #187로 풀렸다. 지금 고정한 olive 이미지(`platform/olive/values.yaml` `image.digest`)가 olive #174의 두 변경을 담는다. **함정: CI는 렌더 값만 보므로, 이미지를 olive #174 앞 판으로 되돌리면 운영 이름의 감독이 실제 현관을 거절하고 뜨지 않는 것을 잡지 못한다.**
- **올리브 인증서(D-116):** [rotate.md](rotate.md) 3i. 발급 범위 거절 시험(VM, 2026-12-21)과 상태 확인 명령(`tools/olive-pki/status.sh`)은 끝났다. 발급 기관의 교체·폐기·키 유출 대응 절차는 켜기 전 조건이 아니다(D-287). **없는 채로 켜므로 0.3을 먼저 읽는다.**
- **재시작 순서 점검(D-239):** 2026-12-21에 시험 클러스터에서 했다([approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)의 2026-12-21 18:07~21:02 줄, 2·4절은 D-283으로 해당 없음). `host/versions.env`의 k3s 판이 그 점검 뒤 바뀌었으면 켜기 직전의 판으로 다시 한다([olive-restart-check.md](olive-restart-check.md)).
- **운영 클러스터에서 읽어 확인할 것(M1 전, 2026-12-23 18:35에 끝남):** 막는 것은 없었다(결과와 보지 못한 것은 [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)의 같은 시각 줄). 볼 것은 [rotate.md](rotate.md) 3i가 가리키는 homelab #1328 본문의 "처음 켜기 전에 끝낼 것" 가운데 켤 클러스터마다 읽어 확인하는 항목이다. 어느 항목인지는 `docs/plans/2026-11-13-olive/issues/O26-conversation-pilot.md` "켜기 전에 남은 것"의 운영 `pki.enabled` 줄에 있다. **함정: Secret이 있는지는 메타데이터 전용 요청으로만 본다**(3i 조건 7·10). 새 발급 기관의 이름이 비었는지는 `bash tools/secret-gone.sh --cluster prod cert-manager/olive-internal-ca-g<세대>`로 본다(6절 머리).
- **VM 대화 한 바퀴:** 세션 파드를 붙인 대화 한 바퀴(D-254, O26 여는 조건). 남은 것은 `docs/plans/2026-11-13-olive/issues/O26-conversation-pilot.md` "켜기 전에 남은 것"에 모여 있다.

### 0.3 없는 채로 켜는 것

첫 대화 뒤로 미뤘거나(D-287, D-292, D-293) 해 본 적이 없는 것이다. 켜기를 막지 않지만, 그동안 무엇을 할 수 없는지는 알고 켠다.

| 지금 없는 것 | 그동안의 위험 | 그동안 쓸 수 있는 것 |
|---|---|---|
| 발급 기관의 교체·폐기·키 유출 대응 절차(D-284 연습 뒤 [rotate.md](rotate.md) 3i에 싣는다) | 키가 새면 연습해 보지 않은 방법으로 대응한다 | **정지: `homelab olive stop on --apply`(5절).** 정지는 샌 키를 무효로 만들지 않는다. 할 수 있는 것과 없는 것은 [rotate.md](rotate.md) 3i "그때까지 키가 새면"에 있다 |
| 접수를 닫은 채 감독과 세션을 띄우는 CLI 명령(D-285) | 정지한 뒤 연결만 먼저 확인할 길이 없다. 자물쇠 삭제와 `kubectl scale`은 시험 클러스터 한정 예외라 운영에서 쓰지 않는다 | 정지한 채로 둔다. 키가 샜으면 풀지 않는다 |
| 끝까지 돌려 본 전체 끄기 절차 | 6절은 어느 클러스터에서도 끝까지 돌려 본 적이 없다 | 급하면 정지까지만 한다. 6절은 단계마다 확인하며 한다 |
| 장부를 R2 사본에서 되살리는 길(D-314. 사본은 첫 대화 뒤에 켰다) | **운영 디스크를 잃으면 앞의 실행 이력과 예산이 이어지지 않는다.** 사본은 기록 보관용이다 | 새 장부로 시작하고 실행 세대를 맞춘다([olive-ledger.md](olive-ledger.md) 1~3절). 시험으로만 확인했고 클러스터에서 연습하지 않았다 |
| 봇 밖에서 원문을 지우는 작업(D-293) | 봇이나 현관이 꺼진 동안 7일 기한(D-201)이 지난 원문이 남는다 | 5절 "봇이나 대화를 7일 넘게 꺼 둘 때" |

- **k3s와 cert-manager의 판은 첫 대화 뒤에 올린다(D-287).** 먼저 올리면 재시작 순서 점검(0.2)이나 발급 범위 거절 시험을 새 판으로 다시 해야 켤 수 있다.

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
| 6 | `/olive/executors/diagnosis/EFFECT_SIGNING_KEY`, `/olive/executors/reader/EFFECT_SIGNING_KEY` | Ed25519 PKCS#8 PEM, 실행기마다 따로 | `olive-diagnosis`·`olive-reader`의 `olive-effect-signing-key` | 등록표 그 실행기 줄(43자) | **`cluster.olive.workerExecutors`에 그 실행기를 넣는 PR 전에**(1.8). 운영은 진단만 켠다 |
| 7 | `/bot-accounts/claude-olive/CLAUDE_CODE_OAUTH_TOKEN` | 올리브 전용 구독 장기 토큰(`claude setup-token`, 1년) | `olive-control/olive-account-claude-olive` | 없음(판은 4절) | M1 전(4절, 진짜 자격 승인 뒤) |
| 8 | `/olive/ledger-copy/R2_ACCESS_KEY_ID`·`R2_SECRET_ACCESS_KEY`·`R2_ENDPOINT` | 사본 버킷 하나에만 Object Read & Write인 R2 토큰 | `olive-ledger-copy`의 사본 자격 | 없음 | `ledgerCopy`를 켜는 PR 전(첫 대화 뒤, 1.9) |

- 원천: 1·2·7 `platform/olive/templates/supervisor-externalsecrets.yaml`, 3 같은 파일의 frontDoor 블록, 4 `front-door.yaml`, 5·6 `executor-externalsecrets.yaml`, 8 `clustersecretstore.yaml`의 ledgerCopy 블록. 폴더마다 ClusterSecretStore가 하나씩이고 폴더가 없으면 그 store가 Ready가 아니다(`clustersecretstore.yaml` 머리 주석).
- **세 PEM 공개 키(1·3·4)는 서로 달라야 한다.** 같으면 차트 렌더가 멈춘다(`platform/root/values-prod.yaml` frontDoor 주석).
- **7은 `homelab bot account add`로 넣지 않는다.** 그 명령은 봇 작업 레인 계정용이라 레인별 키와 봇 DB 기록을 함께 쓴다(`cli/src/commands/bot-account-add.ts` 머리 주석).

### 1.2 공통 준비

먼저 `infisical login`(사람 계정)을 한다. 프로젝트 ID는 CLI와 같은 `HOMELAB_INFISICAL_PROJECT_ID`(homelab 프로젝트 ID, `cli/README.md`)로 받는다. 비어 있으면 블록이 터미널에서 묻고, UUID 꼴이 아니면 Infisical을 부르기 전에 멈춘다.

로그인 사용자의 Infisical CLI는 다룬 값을 `~/.infisical/secrets-backup/`에 남긴다. 아래 블록은 모두 [olive-session.md](olive-session.md) 1.1과 같은 잠금(폴더를 비우고 쓰기 불가로) 아래에서 돌고, 끝에 백업 파일이 0개인지 본다.

공개 값을 남길 폴더 `OLIVE_PUB_DIR`을 저장소 밖에 하나 정해 둔다. 공개 키는 비밀이 아니지만 2·3절의 값 PR과 등록표에 쓸 때까지 잃지 않게 둔다. 쓰기 전에 잃으면 그 키는 새로 만든다(0.1 넷째 줄, 1.4 "중간에 멈췄을 때").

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

- 작업자 실행기를 켤 때(`cluster.olive.workerExecutors`, 1.8)는 켜는 실행기마다 `mk /olive/executors <대상 id>`(`diagnosis`, `reader`)를, 장부 사본을 켤 때는 `mk /olive ledger-copy`를 더한다.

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
- **중간에 멈췄을 때:** 블록은 0이 아닌 값으로 끝난다. 네 키를 모두 넣기 전에는 공개 값 파일을 쓰지 않으므로, 앞쪽 키는 들어갔는데 파일이 하나도 없을 수 있다. 파일을 쓰다가 실패했으면 일부만 남을 수 있다. 1.6으로 어느 키가 들어갔는지 본 뒤, 넷 가운데 들어간 키가 하나도 없으면 블록을 다시 돈다. **들어간 키의 공개 값이 화면·파일·Git·등록표 어디에도 없으면 그 키는 짝을 잃은 것이라 새로 만든다(D-291).** 공개 값을 되찾으려고 개인 키를 다시 읽지 않는다. 먼저 어느 키를 지울지 적어 관리자에게 묻고, 답을 받은 뒤 짝을 잃은 키만 콘솔에서 지운다. 이미 값 PR이나 등록표에 쓴 키는 지우지 않는다. 블록은 넷 가운데 하나라도 있으면 아무것도 쓰지 않고 멈추므로, 네 자리가 모두 비었을 때만 그대로 다시 돌린다. 남긴 키가 있으면 잃은 키만 만들도록 고친 블록을 관리자에게 확인받고 돌린다.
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

화면에는 이름, 길이, PEM 머리인지만 나온다. **CLI와 `jq`는 개인 키와 토큰 값 전체를 받는다.** 어느 키가 들어갔는지만 본다. 이 값으로 공개 키를 다시 계산하지 않는다(D-291). 목록을 읽으면 CLI가 값을 백업 폴더에 남기려 하므로 같은 잠금 아래에서 읽는다.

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

`cluster.olive.workerExecutors`는 `true`(모두), `false`(없음), 켤 대상 id의 목록(예: `[diagnosis]`)을 받는다. **목록으로 켜면 적은 실행기의 키·역할 이미지·프로필만 준비한다.** 적지 않은 실행기의 키가 없어도 olive 동기화가 멈추지 않는다.

운영은 `platform/root/values-prod.yaml` `cluster.olive.workerExecutors: [diagnosis]`라 진단만 렌더하고 읽기 실행기는 렌더하지 않는다. 렌더하지 않는 실행기는 네임스페이스·리소스·감독 `OLIVE_TARGETS`의 그 줄이 없고, 역할 이미지·프로필과 이 키도 요구하지 않는다(`platform/olive/templates/_helpers.tpl` `olive.targets`). 이 절은 그 목록에 실행기를 더하는 PR 전에 한다. **그 PR은 `tools/olive-pki/status.sh` `approved_secrets`의 `prod` 목록에 그 실행기의 leaf도 더하고, 끄는 PR은 뺀다.** 렌더와 다르면 CI `olive-pki status`가 떨어진다. 진단의 `olive-diagnosis/olive-tls`는 관리자가 허락했고(2026-12-25), 읽기 실행기의 leaf는 넣기 전에 묻는다. 그 PR은 감독의 `OLIVE_TARGETS`를 바꿔 감독을 다시 띄우므로 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. 그 PR 전에는 재시작 순서 점검([olive-restart-check.md](olive-restart-check.md))의 2절·4절도 시험 클러스터에서 다시 한다(D-283). **함정: 끈 동안 등록표에 작업자 실행기 줄을 넣지 않는다.** 감독은 대상 표에 없는 줄을 모르는 대상으로 보아 판 전체를 거절하고 93으로 끝난다. 1.4 블록의 `put_key`를 켜는 실행기의 `/olive/executors/diagnosis`, `/olive/executors/reader`에 `b64u`로 한 번씩 부르고(공개 값 파일 `diagnosis.b64u`·`reader.b64u`), 세션을 포함한 43자들이 서로 다른지 본다. 등록표가 같은 키를 두 줄에 두면 `duplicate_key`·`key_in_two_roles`로 판 전체를 거절한다. 그 실행기 줄은 띄우기 전까지 `"active": false`로 둔다(활성이어도 대화 접수를 막지는 않지만, 붙지 않은 실행기에는 일이 가지 않는다, D-298).

### 1.9 장부 사본 키 셋(켤 때만)

**`ledgerCopy`는 첫 대화 뒤 따로 PR로 켠다(D-292. 운영은 2026-12-25에 homelab #1722로 켰다).** 그때까지는 이 절의 버킷·토큰·키를 준비하지 않아도 된다. 차트가 신뢰 묶음을 요구해(`platform/olive/templates/_helpers.tpl` `olive.ledgerCopy.enabled`) 신뢰 묶음이 빈 M1에서 켜면 olive 렌더 전체가 `pki.trustBundlePem is required when ledgerCopy.enabled is true`로 멈추고 발급 기관도 생기지 않는다. 키는 켜는 PR 전에만 넣는다. 조건은 `platform/root/values-prod.yaml` `ledgerCopy` 주석(버킷과 그 버킷 하나에만 Object Read & Write인 R2 토큰, 키 셋)이다. 값은 위 블록들처럼 `read -rs`로 받아 `이름=@/dev/stdin`으로 넣는다. 켜기 전에 넣지 않으면 그 CronJob이 매일 실패한다.

## 2. 등록표 세션 줄 [Infisical]

3.6의 세션 파드를 띄운 뒤, 감독이 0인 동안 한다. 감독은 등록표를 기동 때 한 번만 읽는다(`platform/olive/values.yaml` `supervisor.registry` 주석). 감독이 떠 있으면 블록이 멈춘다.

**블록은 첫 켜기의 등록표(판 1, 환경 `prod`, 줄 0개)에 세션 줄을 더하는 것만 그대로 지나간다.** 세션 줄이나 다른 줄이 이미 있거나 판이 1이 아니면 저장하기 전에 멈춘다. 장부를 초기화한 뒤처럼 있는 줄을 바꿔야 할 때는 **관리자에게 물은 뒤** `OLIVE_REGISTRY_ALLOW_CHANGE=yes`를 붙여 다시 돈다. 환경이 `prod`가 아니면 이 변수로도 지나가지 못한다.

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
allow="${OLIVE_REGISTRY_ALLOW_CHANGE:-}"
[ -z "$allow" ] || [ "$allow" = yes ] || { echo "OLIVE_REGISTRY_ALLOW_CHANGE는 비우거나 yes다. 아무것도 쓰지 않았다"; exit 1; }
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
# 읽기 실패, 키 없음, 빈 값을 서로 다른 말로 멈춘다. 빈 출력은 jq가 0으로 넘기므로 목록이 하나 왔는지부터 본다
getreg() { infisical secrets --env prod --projectId "$pid" --path /olive/supervisor --silent -o json --include-imports=false --expand=false </dev/null \
  | jq -rs 'if length != 1 or (.[0] | type | . != "array" and . != "null") then error("Infisical 응답이 목록이 아니다") else .[0] // [] end
      | map(select(type=="object" and .secretKey=="EXECUTOR_REGISTRY") | .secretValue)
      | if length != 1 then error("EXECUTOR_REGISTRY가 \(length)개다(1.5)") elif (.[0] | type) != "string" or .[0] == "" then error("EXECUTOR_REGISTRY가 빈 값이다") else .[0] end'; }
cur="$(getreg)" || { echo "등록표를 읽지 못했다. 아무것도 쓰지 않았다"; exit 1; }
printf '%s' "$cur" | jq -e 'type=="object" and (.revision|type=="number") and (.executors|type=="array") and .environment=="prod"' >/dev/null \
  || { echo "등록표 꼴이 예상과 다르다(revision, executors, environment prod). 아무것도 쓰지 않았다"; exit 1; }
echo "== 지금 등록표"; printf '%s' "$cur" | shape
if ! printf '%s' "$cur" | jq -e '.revision==1 and .executors==[]' >/dev/null; then
  [ "$allow" = yes ] || { echo "첫 등록표(판 1, 줄 0개)가 아니다. 아무것도 쓰지 않았다. 있는 줄을 바꾸려면 관리자에게 물은 뒤 OLIVE_REGISTRY_ALLOW_CHANGE=yes로 다시 돈다"; exit 1; }
  echo "주의: 첫 등록표가 아니다. OLIVE_REGISTRY_ALLOW_CHANGE=yes라 이어 간다"
fi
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
  || echo "주의: 세션 말고 활성 줄이 있다. 그 실행기를 띄우지 않으면 일이 가지 않는다(대화 접수는 열린다, D-298)"
echo "== 쓸 등록표"; printf '%s' "$new" | shape
changed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s' "$new" | infisical secrets set --env prod --projectId "$pid" --path /olive/supervisor --silent 'EXECUTOR_REGISTRY=@/dev/stdin' >/dev/null
back="$(getreg)" || { echo "쓴 뒤 등록표를 다시 읽지 못했다. 저장됐는지 모른다. 감독을 켜지 않는다"; exit 1; }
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
- **실패 모양:** `동기화를 확인하지 못했다`면 Infisical의 판은 바뀌었고 Secret은 옛 판이다. 감독을 켜지 않는다. `kubectl -n olive-control describe externalsecret olive-registry`로 사유를 본 뒤 같은 블록의 강제 동기화 줄부터 다시 본다. 블록을 처음부터 다시 돌리면 방금 넣은 세션 줄 때문에 `첫 등록표(판 1, 줄 0개)가 아니다`로 멈춘다. `SecretSyncedError`면 경로·키 이름을 바로잡는다.
- `refreshTime`이 바꾼 시각 뒤일 때만 이번 동기화다. 이미 `SecretSynced`인 상태에서 바꾸므로 사유만 보면 지난 동기화를 이번 것으로 오인한다([olive-ledger.md](olive-ledger.md) 3절 3번).
- **되돌리기(있는 줄을 바꾸는 일이라 관리자에게 물은 뒤):** 세션 줄을 빼거나 `"active": false`로 바꾸고 `revision`을 1 올려 같은 동기화 확인을 한다. 세션 자리를 대상 표에서 뺄 거면 줄을 지운다([olive-session.md](olive-session.md) 6절 2번).

## 3. 켜는 차례

값 PR은 셋이다. 차례를 바꾸면 olive 렌더가 멈춘다(운영 값에 덮어 본 `helm template`, 2026-12-18):

- **M1 → M2:** `trustBundlePem`은 운영 발급 기관이 생긴 뒤에만 얻는다([rotate.md](rotate.md) 3i "클러스터별 값"). 그런데 세션 파드(`session`)를 켜면 신뢰 묶음이 빈 동안 olive 차트 렌더 전체가 멈추고(`platform/olive/templates/_helpers.tpl` `olive.session.validate`: `session.enabled needs pki.enabled and pki.trustBundlePem`), M1이 만들어야 할 발급 기관도 생기지 않는다. 그래서 M1은 세션 스위치를 모두 끈 채 발급 기관을 만들고, 관리자가 그 인증서를 읽어 M2에서 신뢰 묶음과 세션 스위치를 함께 켠다.
- **M2 → M3:** 현관(`frontDoor`)도 신뢰 묶음이 비면 olive 렌더를 멈춘다(`pki.trustBundlePem is required when frontDoor.live is true`). 0.2의 olive 이미지는 배포 값에 들어 있다. 봇 파드를 바꾸는 PR을 세션 PR과 나눠, 세션 쪽 렌더가 멈춰도 봇은 그대로 두게 한다(olive 렌더가 멈춘 채 현관을 켜면 봇 파드가 `olive-link-env` 없이 멈춘다, 3.5 실패 모양).

| 단계 | 누가 | 하는 것 | 운영 변화 | 다시 뜨는 것 |
|---|---|---|---|---|
| 3.1 | 관리자 | 1절 키(1~5, 4절의 7) | 없음(Infisical만) | 없음 |
| 3.2 M1 | PR | 올리브·발급 기관 값과 운영 자격 판(세션 스위치와 `ledgerCopy`는 끔) | olive Application, 네임스페이스 `olive-control`(작업자 실행기는 `workerExecutors: false`로 시작하므로 없음), 발급 기관, leaf, 장부 PVC, 감독 자리(replicas 0) | 없음 |
| 3.3 | 관리자 | 발급 기관 인증서 읽기, `--front-raw`(M1 전에 해도 된다), CLI 재설치, 장부 초기화 | 호스트 폴더, 장부 PVC | 없음 |
| 3.4 M2 | PR | 신뢰 묶음과 세션 스위치 넷(`ledgerCopy`는 끔) | 네임스페이스 `olive-egress`·`olive-session`, 출구 프록시 파드 1개, 세션 leaf·키·저장소 PVC, 세션 자리(replicas 0) | 없음(봇 0회, 감독 0회) |
| 3.5 M3 | PR | 현관 켬과 공개 키 둘, 승인 목록의 현관 leaf | 현관 재료, 봇 붙이기 칸 | 봇 파드 1회, 감독 0회 |
| 3.6 | 관리자 | 세션 파드 → 등록표(2절) → 감독 | 세션 파드·감독 파드 | 감독 첫 기동 |
| 3.7 | 관리자 | Discord 첫 말 | 봇·감독 장부 | 없음 |

- **감독 0회는 감독이 replicas 0인 첫 켜기에서만 맞다.** M2(신뢰 볼륨, `OLIVE_TARGETS`의 세션 줄)와 M3(v2 서명 키)는 감독 파드 템플릿을 바꾼다(렌더 대조). 감독이 떠 있을 때 병합하면 감독이 다시 뜨고 진행 중 대화가 끊긴다(D-274). 그때는 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. **현관이 꺼진 채 감독이 떠 있으면 그 확인은 기다려도 통과하지 않는다.** 5절에 적은 대로 정지한 채 병합한다.
- **병합 조건(관리자 승인 2026-12-23, [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)의 18:33 줄):** 값 PR 셋과 원문 칸(`cluster.frontRaw`)만 먼저 넣는 PR(homelab #1693)은 아래 넷이 모두 맞으면 PR마다 묻지 않고 병합한다. 하나라도 어긋나면 병합하지 않고 묻는다.
  1. CI가 통과했다.
  2. 리뷰에 남은 P1이 없다.
  3. 렌더 변화가 그 PR의 예상 목록과 같다.
  4. 앞 단계의 확인이 모두 이 문서의 성공 모양이다. 읽기 확인만이 아니라 그 단계의 관리자 손(1.3~1.6의 키, 3.3의 장부 초기화 등)까지다.
- **같은 승인에 든 운영 실행:** 장부 초기화, `homelab olive start`, 등록표 입력(첫 세션 줄 넣기. 있는 줄을 바꾸는 것은 빠진다, 2절), `tools/olive-pki/status.sh`의 `ca-cert`·`check`·`check-secrets`. sudo가 드는 명령과 모델 토큰 입력은 관리자가 직접 한다.
- **이상하면 묻지 않고 `homelab olive stop on --apply`(5절)를 하거나 그 PR을 되돌린다.** Secret·PVC·네임스페이스 삭제, Infisical 키 덮어쓰기·삭제, 비용이 드는 일, 보안 조건을 더 낮추는 일은 이 승인에 없다. 그런 일이 필요하거나 결과가 예상과 다르면 멈추고 묻는다.
- **되돌림 PR이 Secret·네임스페이스를 지우거나 승인자 범위를 넓히면 먼저 정지하고, 병합 전에 관리자에게 묻는다.** 손으로 지우지 않아도 병합하면 자동 동기화(prune)와 소유자 삭제(GC)가 지운다. M1·M2·M3을 되돌리는 PR이 모두 여기에 들고, 무엇이 바뀌는지는 각 절 "되돌리기"에 있다. 되돌린 뒤 Infisical 키를 지우는 것과 6절 8번(남은 것 지우기)도 따로 묻는다.

### 3.1 키 [Infisical]

**첫 켜기에서는 1.3~1.6을 M1 전에 모두 마친다**(1.4 한 블록이 서명 키 넷을 함께 넣는다). 처음 쓰이는 단계는 키마다 다르다: 1·2는 M1(없으면 olive가 wave 1을 넘지 못한다), 5는 M2, 3·4는 M3이고, 6은 작업자 실행기를 켤 때만이다(1.8). 7은 4절이고 M1 전에 있어야 `olive-account-claude-olive`가 Ready다.

### 3.2 M1 값 PR [PR]

칸(`platform/root/values-prod.yaml`, 정확한 diff는 그 PR의 몫):

- `cluster.olive.enabled`·`pki.enabled`: true(차트의 지금 수명으로 발급된다, 0.1), 그리고 `tools/ci/olive.ts` `OLIVE_CLUSTER_STATE`의 prod 줄(`olive`·`pki` 두 값, 같은 커밋).
- `cluster.certManagerApproverPolicy.enabled`: true(pki와 짝, CI olive-pki-approver). **함정:** 켜는 순간 운영 cert-manager 기본 승인자가 네임스페이스 Issuer만 승인하도록 좁혀진다(같은 파일 주석).
- `cluster.olive.registryEnvironment`: 운영 이름 `prod`(D-280, 1.5와 같은 값).
- `cluster.olive.accountRevision`: 운영 자격의 첫 판 이름 `prod-1`(4절 4번, 키 7을 넣은 뒤). 비우면 olive 렌더가 `supervisor.account.revision is required`로 멈춘다(`platform/olive/templates/supervisor-deployment.yaml`). 한 번도 쓰지 않은 이름이고 시험 클러스터 값(`platform/root/values-vm.yaml`)과 달라야 한다. 같은 이름과 빈 값은 CI(`tools/ci/olive.ts` olive-account-revision)가 거절한다.
- `cluster.olive.supervisorSigningPublicKeyPem`: `instruction.pem`(1.7).
- `cluster.olive.roleImages`·`roleProfiles`: **비워 둔다.** 읽기 실행기를 렌더하지 않고(0.1 첫째 줄), 진단은 이 두 칸을 쓰지 않는다.
- `cluster.olive.workerExecutors`·`observationRelay`·`diagnosis`: **처음 켤 때는 셋 다 `false`로 둔다.** 진단은 감독과 세션이 돈 뒤 따로 PR로 켠다. 함께 켜면 진단 서명 키(1.8)가 없는 동안 olive 동기화가 멈춘다. 끄면 감독 `OLIVE_TARGETS`는 `[]`이고 `OLIVE_PROFILE_REVISIONS`는 `{}`다(M2의 `sessionTarget`가 세션 줄을 더한다).
- **세션 스위치 넷(`sessionEgress`·`session`·`sessionBody`·`sessionTarget`)은 모두 false로 둔다.** `session`을 켜면 빈 `trustBundlePem`에서 olive 렌더 전체가 멈춰 발급 기관도 생기지 않는다(3절 머리). `sessionEgress`만은 신뢰 묶음 없이도 렌더되지만 받을 세션 파드가 없으므로 M2에서 함께 켠다(`platform/root/values-prod.yaml` `sessionEgress` 주석).
- `cluster.frontRaw`와 `host/clusters/prod.env` `FRONT_RAW_HOST_DIR`: **이미 main에 있다(homelab #1693). M1에서 고치지 않고, M1의 예상 렌더 변화에도 세지 않는다.** 호스트 폴더와 적용 확인은 3.3 (2)다. 봇 파드에 붙는 것은 frontDoor와 함께다(M3, `platform/root/templates/_helpers.tpl` `homelab.frontDoorAttach`). **`cluster.frontRaw.purgeImage`는 넣지 않는다:** 운영 렌더에 원문 정리 CronJob이 있으면 CI(`tools/ci/main.ts`, D-234)가 거절한다. 운영에 둘지는 첫 대화 뒤에 다시 정한다(D-293).
- `tools/olive-pki/status.sh` `approved_secrets`: `prod` 목록을 더한다. M1의 목록은 `cert-manager/olive-internal-ca-g1`과 `olive-control/olive-tls`다. **단계마다 더할 이름은 관리자가 승인했다(D-289): M2 `olive-session/olive-tls`, M3 `app-homelab-bot/olive-front-door-tls`.** 렌더가 이 밖의 Secret을 요구하면 멈추고 묻는다.
  - 커밋한 뒤 `bash tools/olive-pki/status.sh targets --cluster prod --git-ref HEAD`(클러스터에 닿지 않음)가 `결과: 같음`이어야 한다. 다르면 CI 단계 `olive-pki status`가 떨어진다.
  - `tools/olive-pki/status.test.sh`의 prod `targets` 사례 설명에서 "빈 목록"이라는 말을 뺀다.
- `ledgerCopy`: **false로 둔다.** 신뢰 묶음이 빈 M1에서 켜면 olive 렌더가 `pki.trustBundlePem is required when ledgerCopy.enabled is true`로 멈춘다(`platform/olive/templates/_helpers.tpl` `olive.ledgerCopy.enabled`). 켜는 것은 첫 대화 뒤다(D-292, 1.9).

병합 뒤 읽기 확인:

```bash
kubectl -n argocd get application olive cert-manager-approver-policy
kubectl -n olive-control get externalsecret,certificate,deploy,pods
kubectl -n olive-control get networkpolicy -o yaml
kubectl get clusterissuer | grep -E 'NAME|olive'
kubectl -n cert-manager get certificate | grep -E 'NAME|olive'
kubectl get clustersecretstore | grep -E 'NAME|olive'
kubectl get ns olive-diagnosis olive-reader olive-session olive-egress
kubectl -n argocd get application cert-manager
```

- **성공 모양:** olive `Synced`·`Healthy`. ExternalSecret `olive-signing-key`·`olive-registry`·`olive-account-claude-olive`(olive-control)가 `SecretSynced`. ClusterIssuer `olive-internal-g<세대>`와 발급 기관 Certificate `olive-internal-ca-g<세대>`(cert-manager), leaf Certificate `olive-tls`(olive-control)가 Ready. `olive-diagnosis`·`olive-reader` 네임스페이스는 없다(`kubectl get ns`로 본 넷이 모두 NotFound). 감독 ns의 NetworkPolicy는 `default-deny` 하나다: 셋째 명령 출력의 `items`가 하나이고 `podSelector: {}`(ns의 모든 파드), `policyTypes`가 Ingress·Egress 둘, `ingress`·`egress` 허용 규칙이 없다(감독에 붙을 ns가 아직 없어 허용 정책을 렌더하지 않는다). Deployment `supervisor` 0/0, 파드 0개. olive store가 모두 Valid. `olive-session`·`olive-egress` 네임스페이스는 아직 없다(M2). approver-policy Application(`cert-manager-approver-policy`)도 `Synced`·`Healthy`. `cert-manager` Application도 `Synced`·`Healthy`.
- **실패 모양:** olive가 `Progressing`에서 멈추고 감독 Deployment가 없다 → `kubectl -n <ns> describe externalsecret <이름>`과 `kubectl describe clustersecretstore <이름>`(1.1 표의 폴더·키). olive가 `ComparisonError`·`Unknown`이면 렌더가 멈춘 것이다: `kubectl -n argocd get application olive -o jsonpath='{.status.conditions}'`의 required 메시지(역할 이미지·프로필, registryEnvironment, 자격 판, 공개 키). 메시지가 `session.enabled needs pki.enabled and pki.trustBundlePem`이면 세션 스위치가, `pki.trustBundlePem is required when ledgerCopy.enabled is true`이면 `ledgerCopy`가 M1에 들어간 것이다: 그 스위치를 끄는 PR로 바로잡는다. Certificate가 Ready가 아니면 [rotate.md](rotate.md) 3i "발급 범위"(승인 규칙이 맞지 않으면 서명되지 않고 멈춘다).
- **되돌리기:** 6절 6~8번(M1 되돌림 직전 확인, 되돌림 PR, 남은 것 지우기)을 따른다. **이 PR은 `olive` Application을 지우고 cert-manager 기본 승인자의 범위를 다시 넓힌다. 병합 전에 묻는다(3절 머리).** **되돌림 PR만으로 끝나지 않는다:** `enabled`를 끄면 root가 `olive` Application을 지우는데 resources-finalizer가 없어 M1이 만든 리소스(ExternalSecret과 그 Secret, Deployment, 발급 기관, ClusterIssuer 등)가 모두 추적 없이 남는다. 한 번 쓴 발급 기관 세대 번호는 다시 쓰지 않는다([rotate.md](rotate.md) 3i "끄는 것은 폐기가 아니다"). approver-policy를 끄면 기본 승인자 범위가 원래대로 돌아가고, 그 Application의 Deployment·webhook·CRD는 남는다.

### 3.3 M1 뒤 관리자 손 [쓰기]

**(1) 발급 기관 인증서 읽기 → `trustBundlePem`.** **운영 호스트에서**, M1이 든 main의 저장소 최상위에서 돈다. 관리자 기기에서 부르면 kubeconfig의 주소가 기대 주소와 달라 첫 조회 전에 10으로 멈춘다(D-288).

```bash
git fetch origin && git diff --exit-code origin/main -- tools/olive-pki host/clusters \
  && bash tools/olive-pki/status.sh ca-cert --cluster prod
```

- **하는 것:** 운영 렌더, 승인 목록(`approved_secrets`), 실제 Certificate·ClusterIssuer가 모두 같을 때만 Secret 둘(지금 서명하는 발급 기관, 감독 leaf)을 읽고, 감독 leaf가 그 발급 기관으로 검증되는지, 두 인증서의 이름과 leaf의 용도가 운영 렌더의 선언과 같은지(다르면 19) 본다. 서명하는 발급 기관의 지문은 Git 신뢰 묶음과 견준다. 묶음이 빈 M1에서는 견줄 것 없이 PEM을 내고, 묶음이 든 뒤에는 지문이 묶음에 없으면 PEM 없이 16으로 멈춘다([rotate.md](rotate.md) 3i "상태 확인 명령"). `check`·`check-secrets`는 신뢰 묶음이 들어가는 M2 뒤에 돈다.
- **함정: 개인 키는 kubectl 메모리까지 온다.** 출력에는 공개 인증서만 남는다([rotate.md](rotate.md) 3i 조건 7). Secret을 이 명령 밖에서 손으로 읽지 않는다. 실패한 kubectl의 오류 출력에 Secret 전체가 실릴 수 있다.

성공 모양: `결과: 통과`로 시작하는 줄과 그 아래 PEM 한 장. 그 위에 `subject`(`olive-internal-ca-g<세대>`), `만료`, `SHA256 지문`이 있다. **명령의 종료 코드 0과 온전한 PEM 한 장(`BEGIN` 줄부터 `END` 줄까지)을 모두 확인한다.** PEM이 다 나온 뒤에도 임시 폴더 정리가 실패하면 0이 아닌 코드로 끝난다. 둘 중 하나라도 아니면 M2로 가지 않는다(종료 코드의 뜻은 `status.sh` 머리의 표). 이 PEM이 M2의 `trustBundlePem`이다. **이 성공 모양으로 끝나면 그 지문은 승인된 것이다(D-289).** 지문을 M2 PR 본문에 적고, 3.4의 `--expect-fp`에 그 값을 넣는다. **성공 모양이 아니거나 아래의 예상 밖이면 승인된 지문이 없는 것이다. 멈추고 관리자에게 묻는다.** 클러스터를 다시 만들면 발급 기관이 바뀌어 묶음과 지문도 바뀐다.

16이 났거나 클러스터를 다시 만들었을 때:

- **M2 전에 다시 만들었다(묶음이 빔):** `--rebuilt` 없이 위 명령을 그대로 돈다. 붙이면 19다.
- **M2 뒤에 다시 만들었다(Git에 옛 묶음이 남음):** `ca-cert`가 16으로 멈춘다. 클러스터를 다시 만든 것이 맞을 때만 위 명령에 `--rebuilt`를 붙여 새 PEM을 읽고, 새 지문을 묶음 PR 본문에 적어 관리자 승인을 받는다. `--rebuilt`로 얻은 지문은 성공 모양이어도 저절로 승인되지 않는다.
- **다시 만든 적이 없는데 16:** `--rebuilt`를 붙이지 않고, 멈추고 관리자에게 묻는다. 발급 기관 인증서가 같은 키로 갱신돼도 지문이 달라 16이 난다. 그때는 [rotate.md](rotate.md) 3i "쓰는 절차가 지켜야 할 조건" 7을 따른다(갱신 절차는 아직 없다). 갱신이 아니면 발급 기관이 바뀐 원인부터 찾는다.

**(2) 원문 폴더:** 관리자가 `sudo host/install.sh --cluster prod --front-raw`를 돌린다(`--bulk-ssd` 뒤, 운영은 `--bulk-ssd`를 이미 했다). `FRONT_RAW_HOST_DIR`이 main에 있으므로(homelab #1693) **M1 전에 해도 된다.** 지금 main의 체크아웃에서 돈다. 성공 모양은 종료 0과 `현관 원문 폴더 준비 완료` 줄이다. **종료 0만 보지 않는다:** `FRONT_RAW_HOST_DIR`이 비었으면 `… 비어 있다(host/clusters/prod.env). … 건너뛴다`를 찍고 폴더 없이 0으로 끝난다(`host/install.sh` `front_raw`). 그 줄이 나왔으면 #1693이 없는 옛 체크아웃이다. 멈추고 체크아웃이 `origin/main`과 같은지 본 뒤 다시 돈다. **M2 전에 끝낸다(3.4 전제).** 폴더가 없으면 M3 뒤 봇 파드가 마운트에서 멈춘다(`host/install.sh` 머리 주석). 이 단계를 마칠 때까지 `host/verify.sh --cluster prod`의 원문 폴더 확인(`check_front_raw`)이 실패한다.

볼륨 선언이 운영에 적용됐는지는 폴더와 따로 읽는다. #1693이 병합된 것만으로는 알 수 없다.

```bash
kubectl -n argocd get application bot-slot
kubectl -n app-homelab-bot get pvc front-raw front-raw-copy
```

성공 모양: `bot-slot` `Synced`·`Healthy`, PVC 둘 `Bound`(붙는 파드가 없어도 `volumeName`으로 묶인다. 운영에서 2026-12-23 23:51에 확인했다). `bot-slot`의 옛 동기화 작업이 재시도 중이면 새 동기화가 시작되지 않는다. [apps.md](apps.md) 1.3으로 가리고, 진행 중 작업을 끝내는 것은 관리자 승인 뒤에 한다.

**(3) CLI 재설치:** 관리자 기기의 `homelab`을 지금 main으로 다시 설치한다(`cli/README.md` "설치·버전·되돌리기"). `--only`와 지금의 `targets.yaml`이 CLI에 들어간다. 옛 CLI는 `--only`를 64로 거절한다.

**(4) 장부 초기화:** `homelab olive ledger-init`(계획) → `homelab olive ledger-init --apply`. 출력 첫 줄 `장부 초기화: 장부를 만들었다`일 때만 다음으로 간다. **종료 코드는 만들었을 때와 이미 있을 때 모두 0이다**([olive-ledger.md](olive-ledger.md) 3절 1번).

### 3.4 M2 값 PR: 신뢰 묶음과 세션 [PR]

전제: 3.2 확인이 모두 성공 모양이고, **3.3의 (1)~(4)가 모두 성공 모양으로 끝났다**((4)는 `장부 초기화: 장부를 만들었다`. (2)를 먼저 끝냈으면 그 기록으로 확인한다). 키 5(1.4)가 Infisical에 있다.

칸:

- `cluster.olive.trustBundlePem`: 3.3 (1)의 PEM(1.7). 지문을 PR 본문에 적는다.
- 세션 스위치 넷 `sessionEgress`·`session`·`sessionBody`·`sessionTarget`: true. 한 값 파일 안의 차례 검사라 한 PR에 넷을 함께 켤 수 있다(`platform/root/templates/cluster-check.yaml`, 차트 쪽은 `_helpers.tpl` `olive.session.switches`).
- `ledgerCopy`: **false로 둔다.** 첫 대화 뒤 따로 PR로 켠다(D-292). **그때까지 운영 디스크를 잃으면 감독 장부를 잃는다.** 켤 때 알아 둘 것:
  - 1.9의 키 셋과 버킷이 먼저 있어야 한다. 켜면 ns `olive-ledger-copy`에 CronJob과 그 Certificate·ExternalSecret·store가 생긴다. 사본 leaf `olive-ledger-copy/olive-ledger-copy-tls`는 그 PR에서 `approved_secrets`에 더한다.
  - **감독이 떠 있을 때 켜면 감독이 다시 뜨고 진행 중 대화가 끊긴다(D-274).** 감독 env `OLIVE_LEDGER_COPY_NAMESPACE`가 더해지기 때문이다(`platform/olive/templates/supervisor-deployment.yaml`). 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다.
  - **함정: 예약 작업이 돌 때 감독이 없으면(비상 정지 중 포함) 112로 실패하고 새 사본이 없다.** 예약 시각은 `platform/olive/templates/ledger-copy.yaml` `schedule`이다. 실패한 Job은 `KubeJobFailed` 대상이고, 다음 작업이 성공해도 실패한 Job이 남아 있는 동안 계속 운다. **112가 아닌 종료 코드는 예상한 실패가 아니니 원인을 따로 확인한다**(예: 인증서나 R2 자격을 읽지 못하면 연결 전에 111).
- `tools/olive-pki/status.sh` `approved_secrets`: `prod` 목록에 세션 leaf `olive-session/olive-tls`를 더하고(D-289) 3.2의 `targets`로 대조한다. 빠지면 CI `olive-pki status`가 떨어진다.

- **병합해도 봇과 감독은 다시 뜨지 않는다.** 감독 파드 템플릿은 바뀌지만 감독은 아직 0이다. 출구 프록시 `egress-proxy`는 Git replicas가 1이라 파드 하나가 뜬다. 세션 `session`은 0이다.

병합 뒤 읽기 확인:

```bash
kubectl -n argocd get application olive
kubectl -n olive-session get externalsecret,certificate,deploy,pods,pvc
kubectl -n olive-egress get deploy,pods
kubectl -n olive-control get configmap olive-trust
kubectl get clustersecretstore infisical-olive-executor-session
# ledgerCopy를 켠 뒤에만
kubectl -n olive-ledger-copy get externalsecret,certificate,cronjob
```

leaf와 신뢰 묶음은 상태 확인 명령으로 본다. 운영 호스트에서, M2가 든 main의 저장소 최상위에서 돈다(3.3 (1)과 같다).

```bash
git fetch origin && git diff --exit-code origin/main -- tools/olive-pki host/clusters \
  && bash tools/olive-pki/status.sh check-secrets --cluster prod --expect-fp '<M2 PR 본문의 SHA256 지문>'
```

- **지문은 M2 PR 본문에서 가져온다(3.3 (1)에서 승인된 값).** 이때 클러스터에서 다시 읽은 값을 넣으면 발급 기관이 바뀌어도 통과한다.
- **하는 것:** 감독·세션 leaf(사본을 켰으면 사본 leaf도)가 지금 서명하는 발급 기관으로 검증되고, 그 발급 기관이 Git 신뢰 묶음에 있고, 실제 신뢰 묶음 ConfigMap이 모두 Git과 같은지 본다. 승인 규칙과 승인 사유도 본다([rotate.md](rotate.md) 3i "상태 확인 명령").
- **함정: leaf와 함께 발급 기관 Secret도 읽는다.** 두 쪽의 개인 키가 kubectl 메모리까지 온다.

- **성공 모양:** olive `Synced`·`Healthy`. ExternalSecret `olive-effect-signing-key`(olive-session) `SecretSynced`, Certificate `olive-tls`(olive-session) Ready, `check-secrets`가 0과 `결과: 통과`로 끝남(leaf마다 `검증 OK` 한 줄), Deployment `session` 0/0·파드 0개, PVC `executor-store`는 Pending(WaitForFirstConsumer라 3.6에서 세션 파드가 뜰 때 Bound). `egress-proxy` 1/1 Running, ConfigMap `olive-trust` 있음, Store Valid.
- **실패 모양:** olive가 `ComparisonError`면 렌더가 멈춘 것이다(3.2 실패 모양의 명령): `session.enabled needs pki.enabled and pki.trustBundlePem`(신뢰 묶음이 비었다), `session.supervisorTarget needs …`(스위치 하나가 빠졌다). root 쪽이면 `cluster-check.yaml`의 세션 차례 메시지다. ExternalSecret이 Ready가 아니면 키 5와 폴더(1.1).
- **되돌리기:** 세션 스위치 넷을 끄는 되돌림 PR(`enabled`는 켠 채라 Application이 남아 나머지를 prune한다). **이 PR은 세션 서명 키 Secret(`olive-session/olive-effect-signing-key`)과 네임스페이스 `olive-egress`를 지운다. 병합 전에 묻는다(3절 머리).** 신뢰 묶음은 남겨도 렌더된다. `ledgerCopy`를 켰으면 신뢰 묶음을 비우기 전에 끈다(켠 채 비우면 olive 렌더가 멈춘다). **같은 PR에서 `approved_secrets`의 `prod` 목록에서 세션 leaf를 뺀다.** 사본 leaf는 사본을 끄는 PR에서만 뺀다. 남기면 CI `olive-pki status`가 떨어지므로 커밋한 뒤 3.2의 `targets`로 대조한다. `olive-session` 네임스페이스와 세션 저장소 PVC는 `Prune=false,Delete=false`라 남는다. 확인은 6절 5번 명령과 같다.

### 3.5 M3 값 PR: 현관 [PR]

전제: 0.2의 olive 이미지가 배포 값에 있고, 3.4 확인이 모두 성공 모양이며, 3.3 (2)가 끝났다.

칸: `frontDoor: true`, `frontDoorSigningPublicKeyPem`·`supervisorV2SigningPublicKeyPem`(1.7). `tools/olive-pki/status.sh` `approved_secrets`의 `prod` 목록에는 현관 leaf `app-homelab-bot/olive-front-door-tls`를 더한다(D-289, 3.2의 `targets`로 대조).

- **이 값 PR이 운영 현관을 켠다.** `prod`는 실제 현관을 켤 수 있는 클러스터의 표(`platform/root/files/front-door-clusters.yaml`)에 있어 root 렌더와 CI가 이 값을 거절하지 않는다. 켜는 조건(`enabled`·`pki.enabled` true, `test.frontDoor` false, 공개 키 둘)은 `cluster-check.yaml`이 보고, 신뢰 묶음은 차트가 본다(M2에서 들어갔다).
- **CI가 거절하는 것:** `cluster.olive.registryEnvironment`(3.2)가 표의 이름 `prod`와 다르면 `tools/ci/olive.ts` olive-front-door가, 원문 칸(`cluster.frontRaw`, 3.2) 없이 현관만 켜면 단계 `front raw`가 거절한다.
- **함정: CI는 이미지를 보지 않는다.** 운영 이름 `prod`를 받는 olive 이미지가 배포 값에 있어야 한다(0.2의 olive 이미지).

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

- **성공 모양:** Application 넷 `Synced`·`Healthy`(`appset-apps`가 붙이기 칸을 넘긴다), ExternalSecret 둘 `SecretSynced`, Certificate Ready, Store Valid. 봇 1/1 Running, 로그 `olive_link` `mode: "on"`, `front_raw_ready` true, `gateway_ready`. 감독이 0이라 링크는 연결을 되풀이한다(`olive_link_closed` `ECONNREFUSED`).
- **감독이 한 번도 뜨지 않은 채 링크를 켠 봇도 1/1로 뜬다**(운영 2026-12-24: 봇 1/1 00:09:27, 감독 첫 기동 00:11:54). 감독이 0으로 내려간 뒤 봇이 1/1로 `ECONNREFUSED` 재시도를 되풀이한 것은 VM 정지 때 보았다.
- **실패 모양:** 봇이 `ContainerCreating`에서 멈춤 → 원문 폴더(3.3 (2)) 또는 olive가 wave 1에서 멈춰 `olive-link-env` ConfigMap이 없다(`platform/olive/templates/front-door.yaml` 머리 주석의 함정). 봇이 CrashLoopBackOff에 `config_invalid`·`OLIVE_LINK_*` 사유 → 링크 재료 꼴. `kubectl -n app-homelab-bot logs deploy/homelab-bot --previous`.
- **되돌리기:** `frontDoor: false`와 공개 키 둘을 비우는 되돌림 PR(봇 파드 한 번 더 교체). 봇 스위치(9절)도 같은 PR에서 모두 끈다: `frontHistory: false`, `frontInputVersion: 1`. `frontHistoryReplies`나 `alertThreads`를 켰으면 그것도 `false`와 `"off"`로 둔다. `frontForget`을 켰으면 9.2의 1번을 먼저 하고 `false`로 둔다. `forgetBodyTools`(9.1)를 켰으면 그것도 `false`로 두고 세션 판을 올린다(이 값만은 켠 채여도 렌더가 받아, 빠뜨려도 CI가 막지 않는다). `frontReread`(9.3)를 켰으면 그것도 `false`로 둔다. `frontFeedback`, `frontEraseAsk`, `askForgetBodyTools`(9.4)를 켰으면 그것도 `false`로 두고 세션 판을 올린다. GitHub 스위치(`frontBaseLookup`, `frontPublication`, `frontApproval`, `frontPullLookup`, `frontReview`)도 켠 것은 `false`로 둔다. `authorCardPaths`([olive-author.md](olive-author.md) 4.1.2절)를 켰으면 그것도 `false`로 둔다. `reviewerBodyTools`, `pullReviewBodyTools`를 켰으면 그것도 `false`로 두고 세션 판을 올린다. `knowledgeSearch`, `knowledgeBodyTools`, `frontKnowledgeLookup`(12.3절)을 켰으면 그것도 `false`로 두고 세션 판을 올린다. `frontRemember`와 `rememberBodyTools`(12.4절)를 켰으면 그것도 `false`로 두고 세션 판을 올린다. `learn`, `learnBodyTools`, `frontLearn`, `frontLearnPull`, `frontClosePull`(12.5절)을 켰으면 그것도 `false`로 두고 세션 판을 올린다. 메모 보관이나 찾기(12절)를 켰으면 12.2를 먼저 끝낸다. 시작 알림의 목적(13절)을 켰으면 이 PR에서 `replyStartSend: false`로 둔다. **하나라도 켠 채면 root 렌더가 멈춘다**(`cluster-check.yaml`). **이 PR은 서명 키 Secret 둘(`app-homelab-bot/olive-front-door-signing-key`, `olive-control/olive-v2-signing-key`)을 지운다. 병합 전에 묻는다(3절 머리).** 감독이 떠 있으면 이 PR이 감독도 다시 띄우므로 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. **같은 PR에서 `approved_secrets`의 `prod` 목록에서 현관 leaf를 빼고** 커밋한 뒤 3.2의 `targets`로 대조한다. 신뢰 묶음, 세션, 장부 사본은 그대로 둔다. 확인은 6절 3번의 명령이고(사본을 켜 두었으면 "사본을 껐을 때만" 줄은 뺀다. 현관 Store가 NotFound인지는 언제나 본다), **이 PR 뒤에는 남은 현관 원문을 지워 주는 것이 없다. 급하지 않으면 병합 전에 5절 "봇이나 대화를 7일 넘게 꺼 둘 때"를 먼저 한다.** 급하면 되돌리고, 원문이 남았다고 관리자에게 알린다. 봇이 죽은 동안 잃는 것은 Discord 조회·관리 요청 거절·webhook 처리이고, 경보는 Telegram으로 간다. Infisical 키 3·4는 꺼진 렌더가 동기화된 뒤에만 지운다(켜진 채 지우면 `SecretSyncedError`).

### 3.6 세션 파드 → 등록표 → 감독 [쓰기]

[olive-session.md](olive-session.md) 3·4절과 같은 차례다. 차이는 Infisical 환경이 `prod`이고 저장소 ID를 `exec`로 읽지 않는다는 것뿐이다.

1. `homelab olive start --only session`(계획, 첫 줄 `켤 계획: 표식 쓰기 olive-session, replicas 0 → 1 session. 아직 쓰지 않았다`) → `homelab olive start --only session --apply`(0 켜짐, 3 준비 전, 1 거절·미완). 정지 자물쇠가 한 곳이라도 걸려 있으면 1이다.
2. 확인(읽기): `kubectl -n olive-session logs deploy/session -c fetch`의 끝 줄 `ready: hc <판>, claude <판>`. `kubectl -n olive-session get pods`에서 첫 기동은 제어가 94로 한 번 끝나 파드 전체가 다시 뜬 뒤(`기동 단계 generation에서 멈췄다(rule_probe)`) 2/2 Running. 제어 로그에 `olive session-executor: store_opened storage=<UUID>` 한 줄, 81~89·70~72 종료 없음. 감독이 없어 `감독 소켓: retry_scheduled(<ms>)`를 되풀이하는 것은 정상이다. 실패 코드는 [olive-session.md](olive-session.md) 5절 표.
3. 2절 블록(등록표 세션 줄, `registry 끝`까지). 첫 켜기에서는 `OLIVE_REGISTRY_ALLOW_CHANGE` 없이 돈다. `첫 등록표(판 1, 줄 0개)가 아니다`로 멈추면 변수를 붙이지 말고 관리자에게 묻는다.
4. `homelab olive start --only supervisor`(계획에 감독만) → `homelab olive start --only supervisor --apply`.
5. 확인(읽기). 감독 로그를 변수로 받은 뒤 고른다(`| grep -m1`을 쓰지 않는다):

   ```bash
   kubectl -n olive-control get pods
   logs="$(kubectl -n olive-control logs deploy/supervisor)"; grep -E 'front_door|requiredPeers|restore_step|restore_retry|session_beat|assign_inputs' <<<"$logs" | tail -20
   kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m | grep -E 'olive_link_handshake|olive_link_closed'
   ```

   - **성공 모양**(VM 2026-12-18에서 본 줄): 감독 1/1 Running 재시작 0, `front_door mode=live`, 등록표 `requiredPeers=2`(현관과 세션 실행기), `restore_step` 1~5와 `step=5 intakeMayOpen=true`, 그 뒤 `session_beat`가 `session_live`로 되풀이. 봇 `olive_link_handshake agreed`. 세션 제어 로그에 `session_start` 접수.
   - **실패 모양:** 감독 93 → 등록표 거절(`bad_public_key`, `duplicate_key`, `unknown_target` 등, `kubectl -n olive-control logs deploy/supervisor --previous`). 91 → env(현관 켬과 `test.frontDoor`를 함께 켬 등). `restore_retry step=1`에서 멈춤 → 현관이 답하지 않는다(봇 링크 로그). `intakeMayOpen=false` → `closedBecause`(활성 등록표 줄의 실행기가 붙었는지). 99·100은 고장이 아니다. 종료 코드 표는 [olive-session.md](olive-session.md) 5절.
   - **첫 idle만으로 모델 인증 성공을 판단할 수 없다.** 시험 클러스터에서 가짜 자격으로도 세션 본체의 첫 idle을 확인했다. 운영에서는 2026-12-24에 기동(00:11:54)과 답 글 게시(02:12:32)를 확인했다. 진짜 자격의 확인은 3.7의 모델 답 글이다.
   - **되돌리기:** `homelab olive stop on --apply`(5절). 감독만 내리는 CLI 길은 없다.

### 3.7 Discord 첫 말

관리자가 운영 대화 채널에서 봇을 멘션하고 말한다. **첫 대화는 말 세 번 이하로 하고, 올리브가 받은 입력 수와 Discord 답 글 수가 맞는지 대조한다(D-294).** 사용량 화면은 모델을 부른 뒤에도 0%였던 적이 있어 참고로만 본다. 성공 모양: 말에 봇이 단 👀(답 글이 모두 올라가면 ✅로 바뀐다)와 봇 로그 `olive_link_input_settled action=input_submit outcome=queued`. 시험 클러스터에서는 진짜 자격으로 첫 입력과 둘째 입력의 Discord 답 글 게시까지 확인했다. 운영에서는 봇의 접수와 모델 답 글 게시를 따로 확인한다: 2026-12-24 첫 말은 접수됐지만 답 글이 없었다(O26 "결과"). 감독이 없거나 링크가 끊겼으면 답은 `지금은 부탁을 받을 수 없어요.`다.

## 4. 계정 Secret과 자격 판을 함께 바꾸기

**먼저: 발급 기록 `TOKEN_ISSUE` 를 넣고 나서, 그 기록을 옮기는 변경이나 계정을 더하는 변경을 병합한다.** 감독의 ExternalSecret `olive-account-<별칭>` 은 토큰과 발급 기록을 함께 옮긴다. **기록이 없으면 토큰 동기화까지 멈추고 olive Application이 wave 1에서 멈춘다.** 떠 있는 감독은 Secret의 마지막 값으로 계속 돈다. 기록을 넣고 3번의 강제 동기화를 하면 풀린다.

- **클러스터마다 따로 넣는다.** Infisical 프로젝트와 환경이 다르고 차트는 하나라, 한쪽만 넣고 병합하면 다른 쪽이 멈춘다. 명령은 2번의 "발급 기록 고치기"다.
  - 운영(`homelab`/`prod`): 감독에 붙은 별칭마다(고정 계정과 `extraAccounts`) 그 토큰을 실제로 만든 시각.
  - 시험 클러스터(`homelab-dev`/`dev`): 같은 별칭. 가짜 토큰에는 만든 시각이 없으니 지어낸 시각을 넣는다. 만료 안내를 보려면 335일보다 앞선 시각을 넣는다. 꺼져 있으면 켜기 전에 넣는다. **이 절에서 시험 클러스터에 쓰는 것은 2번의 발급 기록 블록 둘뿐이다.** 토큰을 넣는 블록은 운영에만 쓴다.
- **기록을 옮기기 시작한 뒤에는 Infisical 내보내기를 새로 뜬다**([recovery-assets.md](recovery-assets.md)). 손 Secret 지도에 이 키가 더해져, 그 전 내보내기로는 [restore.md](restore.md) 3.1의 복구가 `missing` 으로 멈춘다.

**경고: 감독이 떠 있는 동안 판을 바꾸면 감독이 다시 뜨고 진행 중 대화가 끊긴다(D-274).** 판 `supervisor.account.revision`은 감독 env `OLIVE_ACCOUNT_REVISION`이라, 그 값을 바꾸는 병합이 감독 파드를 다시 만든다. 관리자에게 미리 알리고 대화가 없는 때에 병합한다.

- **진짜 토큰은 관리자가 직접 넣는다(아래 2번). 넣는 것이 사용 승인이다(D-252).** 운영 자격 결정은 0.1 셋째 줄이다.
- **판은 클러스터 값이다(D-282).** 운영은 `platform/root/values-prod.yaml`, 시험 클러스터는 `platform/root/values-vm.yaml`의 `cluster.olive.accountRevision`이고, root가 그 클러스터의 차트 값 `supervisor.account.revision`으로 넘긴다(`platform/root/templates/olive.yaml`). 한 클러스터의 판을 올려도 다른 클러스터의 감독은 다시 뜨지 않는다. 지금 판이 어느 구독의 토큰을 가리키는지는 그 값 옆 주석에 적는다. 만든 날은 거기 적지 않는다(공개 저장소다). **함정: 차트 기본값(`platform/olive/values.yaml`)에는 판을 넣지 않는다.** 값을 넘기지 않은 클러스터가 그 판으로 뜬다(CI가 빈 기본값을 요구한다).
- 판의 꼴은 v1 revision(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, `platform/olive/values.schema.json`)이다. 올리브를 켠 클러스터에서 비우면 olive 렌더가 required로 멈춘다(판 없이 뜬 감독은 자격 참조를 만들지 않아 새 실행이 0인 채 조용히 뜬다. 그보다 렌더에서 멈추는 쪽이 빠뜨림이 드러난다). **한 번 쓴 판 이름을 다른 값에 다시 쓰지 않고, 다른 클러스터와 같은 이름도 쓰지 않는다:** 감독은 판을 자격 참조에 싣는다(올리브 README `OLIVE_ACCOUNT_REVISION`). 두 클러스터의 같은 이름은 CI(`tools/ci/olive.ts` olive-account-revision)가 거절하지만, 지난 이름의 재사용은 Git 이력이라 CI가 보지 않는다.
- **경합(미확인, D-111):** 감독은 계정 Secret을 볼륨으로 받는다. Infisical 값을 바꾸면 ESO가 다음 동기화(`refreshInterval: 1h`, 강제 동기화면 곧)에 Secret을 바꾸고, 감독이 판을 올리기 전에 새 값을 쓰는지는 확인하지 않았다.

차례:

1. **토큰 발급(관리자):** 올리브 전용 구독(D-09의 `claude-work`)으로 한다. 유효 1년이다. 만든 시각(초까지)은 저장소 밖에 적어 둔다. 2번의 발급 기록에 쓴다. 언제 바꿀지는 `docs/plans/2026-11-13-olive/accounts.md` 가 정한다.
   - **그 별칭의 자리가 비어 있으면(처음 넣기)** 11.1의 2번 명령으로 발급과 넣기를 한 번에 하고 3번으로 간다. 토큰이 화면에 남지 않고, 넣은 시각도 그 명령이 알려 준다. 발급 기록도 그 명령이 적는다. **끝에 "시각을 Infisical에 적지 못했습니다"가 나오면** 토큰은 들어갔고 기록만 빠진 것이다. 토큰을 다시 넣지 말고 2번의 발급 기록 블록만 돌린다. 화면에 나온 만든 시각은 한국 시각이니 9시간을 빼서 넣는다.
   - **자리에 값이 있으면(바꾸기)** 그 명령은 덮어쓰지 않고 13으로 멈춘다. `claude setup-token` 을 직접 띄우고 2번으로 넣는다. **주의: 이 길은 토큰을 터미널 화면에 찍는다.** 화면이 다른 창이나 기록에 남지 않는 터미널에서 하고, 넣은 뒤 스크롤을 지우고 닫는다.
2. **토큰 넣기 [Infisical] (바꾸기만):** 값은 가려진 입력으로만 받는다. 꼴은 CLI의 토큰 꼴(`cli/src/core/input.ts` `TOKEN_FORM`)과 같게 본다.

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
# 함정: 여러 줄로 붙은 토큰은 read가 첫 줄만 가져가고, 남은 줄은 블록이 끝난 뒤 셸에 찍힌다. 그래서 표시를 끈 채 끝까지 읽고, 줄바꿈 말고 남은 글자가 있으면 넣지 않는다
rest=''
drain() { while IFS= read -rs -n 1 -t 1 c </dev/tty; do [ -z "$c" ] || rest=1; done; }
saved="$(stty -g </dev/tty)"
trap 'trap "" INT; drain; stty "$saved" </dev/tty' EXIT
stty -echo </dev/tty
read -rs -p '올리브 전용 장기 토큰(화면에 보이지 않음): ' tok </dev/tty || tok=''
echo; drain
[ -z "$rest" ] || { unset tok; echo "첫 줄 뒤에 글이 더 있다. 넣지 않았다. 토큰을 한 줄로 이어 다시 넣는다"; exit 1; }
[[ "$tok" =~ ^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{20,}$ ]] || { unset tok; echo "토큰 꼴이 아니다. 넣지 않았다"; exit 1; }
printf '%s' "$tok" | infisical secrets set --env prod --projectId "$pid" --path /bot-accounts/claude-olive --silent 'CLAUDE_CODE_OAUTH_TOKEN=@/dev/stdin' >/dev/null
unset tok
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "토큰 넣음: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
EOF
```

성공 모양: 마지막 줄 `토큰 넣음: <UTC 시각>`. 그 시각을 3번에 쓴다. 확인은 1.6(이름과 길이만).

**이어서 발급 기록 고치기 [Infisical]:** 위 블록은 발급 기록을 고치지 않는다. 그대로 두면 옛 토큰의 시각이 남아 만료를 일찍 알린다. **토큰을 먼저, 기록을 나중에 넣는다.** 거꾸로 하다 멈추면 옛 토큰에 새 시각이 붙어 만료를 늦게 알린다. 토큰이 이미 있는 자리에 처음 기록을 넣을 때도 이 블록만 돌린다.

- **`ALIAS` 에는 토큰을 넣은 폴더의 별칭을 적는다.** 위 블록의 `--path` 와 다르면 다른 계정의 기록을 덮어쓴다. 고정 계정은 `claude-olive` 다.
- **주의: 토큰이 없는 자리에는 쓰지 않는다.** 블록은 토큰이 있는지 보지 않는다. `homelab olive token add` 가 남긴 끝나지 않은 발급의 표시를 지우게 된다.
- **적는 글자는 화면에 보이지 않는다.** 토큰을 잘못 붙여도 남지 않게 한 것이다. 꼴이 맞은 시각만 한 번 보여 주고, `y` 를 쳐야 적는다.

```bash
CLUSTER='<prod 또는 vm>' ALIAS='' bash -euo pipefail <<'EOF'
die() { echo "$1. 적지 않았다"; exit 1; }
case "$CLUSTER" in
  prod) env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) die "CLUSTER는 prod나 vm이다" ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || die "${CLUSTER}의 Infisical 프로젝트 ID가 없거나 꼴이 다르다"
[ -n "$ALIAS" ] || die "ALIAS에 별칭을 적는다"
[[ "$ALIAS" =~ ^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$ ]] || die "별칭의 꼴이 다르다"
# 차트가 계정 이름으로 받지 않는 별칭이다. 원천은 platform/olive/values.schema.json의 maskedAlias
masked='^hidden$|(glpat|sk)-[a-z0-9-]{16}|(xox[abeoprs]|xapp|tskey)-[a-z0-9-]{8}'
[[ ! "$ALIAS" =~ $masked ]] || die "차트가 받지 않는 별칭이다"
# 함정: 여러 줄로 붙은 토큰은 read가 첫 줄만 가져가고, 남은 줄은 블록이 끝난 뒤 셸에 찍힌다. 그래서 표시를 끈 채 읽어 버린다
drain() { while IFS= read -rs -n 999 -t 1 _ </dev/tty; do :; done; }
saved="$(stty -g </dev/tty)" || die "터미널에서 돌린다"
trap 'trap "" INT; drain; stty "$saved" </dev/tty' EXIT
stty -echo </dev/tty
IFS= read -rs -p '토큰을 만든 시각(UTC, 2001-02-03T04:05:06Z 꼴, 화면에 보이지 않음): ' issued </dev/tty || issued=''
echo; drain
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[[ "$issued" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die "시각의 꼴이 다르다"
[ "$(printf '%s\n' "$issued" | jq -rR 'fromdateiso8601 | todateiso8601' 2>/dev/null)" = "$issued" ] || die "없는 날짜나 시각이다"
[[ ! "$issued" > "$now" ]] || die "지금보다 뒤의 시각이다"
IFS= read -rs -p "$CLUSTER $ALIAS 에 $issued 로 적는다. 맞으면 y: " answer </dev/tty || answer=''
echo
[ "$answer" = y ] || die "y가 아니다"
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then rm -f ~/.infisical/secrets-backup/.probe; die "백업 폴더가 쓰기 가능하다"; fi
printf 'TOKEN_ISSUE=stored issued=%s stored=%s\n' "$issued" "$now" \
  | infisical secrets set --file /dev/stdin --env "$env" --projectId "$pid" --path "/bot-accounts/$ALIAS" --silent --type shared >/dev/null \
  || { echo "적혔는지 모른다. 이 블록만 다시 돌린다"; exit 1; }
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "적었지만 Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "발급 기록 적음: $CLUSTER $ALIAS"
EOF
```

성공 모양: 마지막 줄 `발급 기록 적음: <클러스터> <별칭>`. 만든 시각을 정확히 모르면 확실히 그보다 앞선 시각을 넣는다(일찍 알리는 쪽으로 틀린다). 시각은 비밀이 아니지만 이 저장소와 PR에는 적지 않는다.

**발급 기록 확인하기(읽기):** 고른 클러스터의 그 별칭 폴더에서 이름과 길이만 낸다. 1.6은 운영의 고정 계정만 본다. **CLI와 `jq` 는 1.6처럼 토큰 값 전체를 받는다.**

```bash
CLUSTER='<prod 또는 vm>' ALIAS='' bash -euo pipefail <<'EOF'
die() { echo "$1. 읽지 않았다"; exit 1; }
case "$CLUSTER" in
  prod) env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) die "CLUSTER는 prod나 vm이다" ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || die "${CLUSTER}의 Infisical 프로젝트 ID가 없거나 꼴이 다르다"
[ -n "$ALIAS" ] || die "ALIAS에 별칭을 적는다"
[[ "$ALIAS" =~ ^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$ ]] || die "별칭의 꼴이 다르다"
mkdir -p ~/.infisical
if [ -d ~/.infisical/secrets-backup ]; then chmod 0700 ~/.infisical/secrets-backup; find ~/.infisical/secrets-backup -type f -delete; fi
mkdir -p ~/.infisical/secrets-backup && chmod 0500 ~/.infisical/secrets-backup
if touch ~/.infisical/secrets-backup/.probe 2>/dev/null; then rm -f ~/.infisical/secrets-backup/.probe; die "백업 폴더가 쓰기 가능하다"; fi
infisical secrets --env "$env" --projectId "$pid" --path "/bot-accounts/$ALIAS" --silent -o json --include-imports=false --expand=false </dev/null \
  | jq -r '(. // [])[] | "\(.secretKey) 길이 \(.secretValue | length)"'
[ "$(find ~/.infisical/secrets-backup -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
EOF
```

기대 줄: `CLAUDE_CODE_OAUTH_TOKEN 길이 …` 와 `TOKEN_ISSUE 길이 62`. 앞줄이 없으면 토큰이 없는 자리다.
3. **Secret 동기화 확인(M1 뒤에만, 읽기와 주석 쓰기):** 2절 블록 끝과 같은 꼴로 `kubectl -n olive-control annotate externalsecret olive-account-claude-olive force-sync="$(date +%s)" --overwrite` 뒤 `refreshTime`이 2번 시각 뒤이고 `SecretSynced`일 때까지 본다. M1 전이면 이 단계는 없다(M1 병합이 처음 동기화한다).
4. **판 올림 PR [PR]:** 토큰을 바꾼 클러스터의 `platform/root/values-<클러스터>.yaml` `cluster.olive.accountRevision`을 새 판 이름으로(운영은 `values-prod.yaml`). 3번이 끝난 뒤에만 병합한다(감독이 새 판과 옛 Secret으로 뜨지 않게). 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. **토큰이 샜을 때는 기다리지 않고 6번대로 정지부터 한다.** 운영 첫 판은 따로 PR을 내지 않고 M1 PR(3.2)에 넣는다: 판 없이 올리브를 켜면 olive 렌더가 멈춘다. 운영 감독을 처음 켜기 전(3.6 4번 전)에 병합하면 이 PR로 인한 감독 재시작은 없다.
5. **감독이 새 판을 읽었는지 확인(읽기):**

```bash
kubectl -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_ACCOUNT_REVISION")].value}{"\n"}'
kubectl -n olive-control get pods
logs="$(kubectl -n olive-control logs deploy/supervisor)"; grep -E 'assign_inputs' <<<"$logs" | tail -1
```

M1 전이면 감독 Deployment가 아직 없어 첫 줄이 NotFound로 끝난다. 그때는 이 확인을 3.2 확인 뒤에 한다. 발급 기록은 감독 로그의 끝 `account_note` 줄이 `unknown=0` 이면 읽힌 것이다(그 줄을 내는 감독 이미지에서만 나온다). 성공 모양: 첫 줄이 새 판 이름, 감독 파드가 병합 뒤 새로 떠 Running, `assign_inputs` 줄의 `accountRevision`이 `true`(판 값이 있다는 뜻이고 판 이름은 로그에 없다). 감독이 0이면 env만 보고, 파드 확인은 3.6 5번이다.

**이어서 새 세션이 열렸는지 본다(읽기).** 판만 바꾸는 PR은 감독 파드만 바꾼다. 새로 뜬 감독은 앞 세션의 끝을 확인하지 못해 그 실행을 `unknown_running`으로 두고, 정지시킨 뒤 새 세션을 연다(olive `src/ledger/restore.ts`의 `step3`, `src/supervisor/dispatch/session-loop.ts`의 `stopCause`). 명령은 5절 "병합한 뒤 확인"의 것이고, **감독이 새로 뜬 뒤의 줄만 센다.** 이 순서로 나온다:

1. 감독: `session_beat` `kind=stopped` `stops=unknown_running:stop_sent`
2. 감독: `session_beat` `kind=sent`(새 `session_start`)
3. 제어: `본체의 첫 idle을 봤다`
4. 본체: `MCP 연결기를 찾았다(pid N)`

- **걸린 시간:** 운영에서 2026-12-25에 정지(09:41:31)부터 새 세션(09:41:44)까지 13초였다. 세션 파드를 바꾸지 않은 PR이었다.
- **감독이 새로 뜬 뒤 5분 안에 새 세션이 열리지 않을 때만 세션 파드를 새로 띄운다 [쓰기]:** `kubectl -n olive-session delete pod -l app.kubernetes.io/component=session`. Deployment가 새 파드를 만들고, 그 뒤 2~4번 줄을 다시 본다. 그래도 열리지 않으면 5절 "병합한 뒤 확인"의 실패 신호 표를 따른다.
- **함정: 먼저 지우지 않는다.** 감독이 스스로 여는 중에 지우면 막 열린 세션이 다시 끊긴다.
6. **철회와 되돌리기:**
   - 옛 토큰은 새 판이 확인된 뒤 관리자가 공급자 쪽에서 철회한다(이 저장소 밖, 방법은 `accounts.md` "삭제(B-17)"). **작성이나 자체 리뷰를 켰으면 같은 계정을 쓰는 중계도 모두 새 값을 받은 뒤에 한다**([olive-author.md](olive-author.md) 6.2). 철회가 관리자의 다른 로그인에 미치는 범위는 미확인이다.
   - **유출이면 먼저 정지한다:** `homelab olive stop on --apply`(5절) 뒤에 철회한다(`accounts.md`).
   - 새 토큰이 인증에 실패하면 2~5번을 새 토큰과 새 판 이름으로 다시 한다. 옛 판 이름으로 되돌리지 않는다. Infisical 원본만 지워서는 끝나지 않는다: Secret은 `deletionPolicy: Retain`이라 마지막 값이 남는다.

**경보 `OliveModelAuthFailed`가 왔을 때**(`platform/observability/stack/vmalert/rules/olive-model.yaml`): 올리브의 마지막 턴이 사람이 손봐야 낫는 까닭으로 끝났다. 말한 사람은 접수 표시(👀) 뒤로 답 대신 `지금은 답하지 못했어요.`로 시작하는 글을 받았다(로그인 문제와 계정 문제는 `관리자 확인이 필요해요`까지). 그 글이 나가면 👀가 지워지고 ✅는 달리지 않는다. 사용량 한도나 과부하 같은 일시 오류는 이 경보를 울리지도 풀지도 않는다.

- **확인(읽기):** `kubectl -n olive-session logs deploy/session -c body`의 `StopFailure` 줄에 알림 글의 괄호 속 까닭이 있다. 할 일은 까닭마다 다르다(뜻은 [Claude Code 오류 문서](https://code.claude.com/docs/en/errors)를 따랐다. `billing_error`는 2026-12-26에 그 문서에 없었다).

  | 알림 글 | 까닭 | 할 일 |
  |---|---|---|
  | 로그인 문제 | `authentication_failed` | 토큰이 끊긴 것으로 보고 위 1~5번을 새 토큰과 새 판으로 한다. **새 토큰으로도 같으면** 계정이나 조직이 더는 활성이 아닐 수 있다. `https://claude.ai/restricted`와 계정·조직의 상태를 본다 |
  | 로그인 문제 | `oauth_org_not_allowed` | 조직의 구독 로그인이 막혔다. 조직 관리자가 Claude Code 접근을 허용한다(그 설정이 보이지 않으면 Anthropic 지원에 묻는다). 그 뒤는 아래 "고친 뒤"대로 한다. **같은 조직의 새 토큰으로는 낫지 않는다** |
  | 로그인 문제 | `cloud_credential_error` | Claude Code가 클라우드(AWS·Google Cloud) 자격을 쓰려다 얻지 못했다. 올리브는 구독 토큰만 쓰므로 본체의 환경이나 설정이 바뀌었는지 본다 |
  | 계정 문제 | `account_on_hold` | 계정이 묶였다. 계정 확인을 요구하는 오류(`verification_required`)도 이 이름으로 온다. `https://claude.ai/restricted`에서 까닭을 보고 이의를 낸다. **같은 계정으로 다시 로그인하거나 토큰을 바꿔도 풀리지 않는다** |
  | 계정 문제 | `billing_error` | 구독의 결제 상태를 본다 |

- **까닭이 바뀌면** 옛 까닭의 해소와 새 까닭의 발생이 함께 온다(늦으면 5분 뒤). 옛 까닭이 고쳐졌다는 뜻이 아니라 마지막 턴의 까닭이 달라졌다는 뜻이다.
- **실패한 세션은 이어 쓰지 않고 스스로 새로 연다.** 처음 실패하면 바로 열고, 실패가 이어지면 다음 새 세션까지의 간격이 길어진다(길게는 한 시간). **간격이 남은 동안 건 말은 고쳤어도 `지금은 답할 수 없어요.`로 끝나고 처리되지 않는다.** 간격은 제어 로그의 `실패한 턴 뒤 새 세션을 열기까지 N초 기다린다`에 있고, 세션 파드를 새로 띄우면 기다리지 않는다.
- **고친 뒤 새 세션이 열린 것을 보고, 그다음 말을 한 번 건다.**
  - **새 판으로 바꿔 5번에서 새 세션이 열린 것을 막 봤으면** 바로 말을 건다.
  - **판을 바꾸지 않았거나 새 판의 세션도 이미 실패했고, 위의 기다린다는 줄 뒤에 `본체의 첫 idle을 봤다`가 없으면** 세션 파드를 새로 띄운다 [쓰기]: `kubectl -n olive-session delete pod -l app.kubernetes.io/component=session`. 제어의 `본체의 첫 idle을 봤다`를 본 다음 말을 건다. 5번의 "먼저 지우지 않는다"는 감독이 새로 떠 세션을 여는 중일 때의 말이라 여기에는 맞지 않는다.
  - 턴이 정상으로 끝나야 경보가 풀린다. 답을 받지 못한 말은 다시 해야 한다.
- **함정: 해소 글이 고쳐졌다는 뜻이 아닐 수 있다.** 새 턴이 없으면 고치지 않아도 24시간 뒤에 풀린다.
- **함정: 아무도 말을 걸지 않으면 토큰이 끊겨도 이 경보는 울지 않는다.** 그때는 아래 `OliveModelTokenRefused`가 운다.
- 시험 클러스터는 판 이름이 `vm-fake-`로 시작하는 동안 울지 않는다.

**경보 `OliveModelTokenRefused`가 왔을 때**(같은 규칙 파일): 말을 건 사람이 없어도 온다. 본체의 Claude Code가 약 한 시간마다 스스로 보내는 두 요청(정책, 설정)을 합쳐 30분 이상 떨어진 401을 두 차례 이상 관측했고 그 사이에 성공이 없었다. 두 요청이 모두 401일 필요는 없다. 끊긴 뒤 길어야 두 시간쯤에 온다.

- **확인(읽기):** `logs="$(kubectl -n olive-session logs deploy/session -c body --timestamps)"; grep '모델 인증 확인' <<<"$logs" | tail -5`

  | 줄의 판정 | 뜻 | 이 경보에 하는 일 |
  |---|---|---|
  | `끊김` | 401이 이어서 두 차례 이상 | 울린다 |
  | `정상` | 센 401이 없고 두 요청 가운데 하나라도 성공 | 푼다 |
  | `의심` | 401이 한 차례이고, 두 요청 가운데 하나라도 마지막 결과가 401이나 성공이다. 본체가 새로 뜨면 여기서부터 다시 센다 | 없음 |
  | `모름` | 두 요청의 마지막 결과가 모두 성공도 401도 아니다(403, 5xx, 망 오류이거나 아는 결과가 없음). 401 한 차례 뒤에 그런 결과만 이어져도 `모름(이어진 401 1차례, …)`이고, 401이 또 오면 `끊김`이 된다 | 없음(이어지면 아래 `OliveModelCheckUnknown`) |

- **마지막 줄이 `끊김`이면** 위 1~5번을 새 토큰과 새 판으로 한다. 새 토큰으로도 `끊김`이면 위 표의 `authentication_failed` 줄처럼 계정과 조직의 상태를 본다.
- **마지막 줄이 `정상`이면** 스스로 나은 것이다. 해소 글은 늦으면 5분쯤 뒤에 온다.
- **`의심`만 보이면** 끊긴 채 세션이 새로 열려 다시 세는 중일 수 있다. 세션이 새로 열리면 컨테이너가 다시 떠, 이 명령에는 그 뒤의 줄만 나온다. 앞의 줄은 Grafana의 VictoriaLogs에서 `{namespace="olive-session",container="body"} "모델 인증 확인"`으로 본다.
- **토큰을 바꾼 뒤 `정상`과 `의심`이 잇달아 나오면** 새 토큰은 받아들여지고 있고 한 요청만 401인 것이다. `정상` 줄이 경보를 푼다. 토큰을 또 바꾸지 않는다. 그 뒤에 `끊김`이 나오면 새 토큰도 끊긴 것이다. `의심` 줄 하나로는 정하지 않는다: 괄호 속 `성공`은 앞 차례의 것일 수 있다.
- **풀리는 때:** 새 세션의 첫 확인(본체가 뜨고 1분쯤)이 `정상`이면 말을 걸지 않아도 풀린다. **그래도 확인 말을 한 번 걸어 답이 오는 것까지 본다.** 이 확인은 모델을 부르지 않아, 계정이나 결제 때문에 모델 호출만 막힌 것은 알지 못한다.
- **함정: 해소 글이 고쳐졌다는 뜻이 아닐 수 있다.** `정상`도 `끊김`도 없이 24시간이 지나면 고치지 않아도 풀린다(올리브를 정지했거나 확인이 이어서 `모름`일 때).
- **함정: 사람이 계속 말을 걸면 이 경보가 늦거나 오지 않을 수 있다.** 실패한 턴이 세션을 새로 열어 401을 처음부터 센다. 그때는 `OliveModelAuthFailed`가 운다. 둘이 함께 와도 할 일은 한 번이다.
- 시험 클러스터는 판 이름이 `vm-fake-`로 시작하는 동안 울지 않는다.

**경보 `OliveModelCheckUnknown`이 왔을 때**(같은 규칙 파일, 등급 info): 위 토큰 확인의 판정이 8시간 넘게 이어서 `모름`이다. **올리브가 고장 났다는 뜻은 아니다. 그동안 토큰이 끊겨도 `OliveModelTokenRefused`가 울지 못한다는 뜻이다.** `OliveModelAuthFailed`는 그대로 운다.

- **확인(읽기):** 위 `OliveModelTokenRefused`의 명령으로 줄의 괄호 속을 본다.

  | 정책과 설정 | 까닭 | 할 일 |
  |---|---|---|
  | 둘 다 `모름` | 아는 결과가 세 시간 넘게 없다. Claude Code의 판을 바꿨으면 로그의 꼴이 달라졌을 수 있다. 바로 앞에 `모델 인증 확인의 기록을 읽지 못했다`가 있으면 파일을 읽지 못한 것이다 | olive 저장소의 README "모델 인증 확인"대로 그 판을 실제로 띄워 줄의 꼴을 다시 잰다 |
  | `403` | 서버가 그 요청을 허락하지 않는다. 토큰이 끊겼는지는 말해 주지 않는다 | 올리브에 말을 걸어 답이 오면 두고 본다. 이어지면 이 확인으로는 끊김을 알 수 없다 |
  | `5xx`, `망 오류`, `그 밖의 실패` | 서버나 출구 프록시의 문제 | 올리브에 말을 걸어 답이 오는지 본다. 답도 없으면 출구부터 본다 |

- **풀리는 때:** `정상`, `의심`, `끊김` 가운데 하나가 한 번 나오면 풀린다. **올리브를 정지해도 풀리고, 정지한 동안에는 울지 않는다.** 이때의 해소 글은 나았다는 뜻이 아니다. 다시 켠 뒤에도 `모름`이 이어지면 8시간을 처음부터 센다.
- **함정: 줄이 아예 없으면 이 경보도 울지 않는다.** olive 이미지를 올린 뒤에는 `모델 인증 확인` 줄이 한 번 나오는지 직접 본다.
- 시험 클러스터는 판 이름이 `vm-fake-`로 시작하는 동안 울지 않는다.

## 5. 운영에서 정지 걸기·풀기

`homelab olive stop on`(계획) → `homelab olive stop on --apply`. 계획 첫 줄은 `정지 계획: 현관 정지 원장에 걸기, 자물쇠 <N>곳(<네임스페이스>), replicas 0 <대상>. 아직 쓰지 않았다`다.

실제로 정지할 때는 아래 블록을 돈다. CLI는 지금 셸의 kubectl 문맥을 그대로 쓰므로, 시험 클러스터를 보던 셸에서 바로 치면 운영은 계속 돈다. 블록은 문맥이나 노드가 운영과 다르면 정지하지 않고 멈춘다.

```bash
bash -euo pipefail <<'EOF'
export KUBECONFIG="$HOME/.kube/homelab.yaml"
ctx="$(kubectl config current-context)" || { echo "kubectl 문맥을 읽지 못했다. 정지하지 않았다"; exit 1; }
[ "$ctx" = homelab ] || { echo "kubectl 문맥이 운영(homelab)이 아니다: $ctx. 정지하지 않았다"; exit 1; }
nodes="$(kubectl get nodes -o jsonpath='{.items[*].metadata.name}')" || { echo "노드를 읽지 못했다. 정지하지 않았다"; exit 1; }
[ "$nodes" = homelab ] || { echo "노드가 운영(homelab) 하나가 아니다: $nodes. 정지하지 않았다"; exit 1; }
stop_rc=0; homelab olive stop on --apply </dev/null || stop_rc=$?
verify_rc=0; homelab olive stop verify </dev/null || verify_rc=$?
echo "종료 코드: stop on $stop_rc, stop verify $verify_rc"
case "$stop_rc/$verify_rc" in 3/0|0/3|3/3) echo "정지는 걸렸고 파드나 프로세스가 끝나기를 기다린다. 잠시 뒤 노드에서 KUBECONFIG=~/.kube/homelab.yaml homelab olive stop verify 를 돌려 노드: 줄이 확인함이면 이 블록을 다시 돌린다"; exit 1;; esac
[ "$stop_rc" = 0 ] && [ "$verify_rc" = 0 ] || { echo "정지가 끝나지 않았다. stop on 출력의 다음 행동을 따른다"; exit 1; }
echo "운영 정지 끝(Kubernetes에서 확인). 노드까지 확인했는지는 위 stop verify의 노드: 줄을 본다"
EOF
```

- **성공 모양:** 마지막 줄이 `운영 정지 끝`으로 시작한다. **이 줄은 Kubernetes에서 본 것까지다. 노드까지 확인한 것은 `stop verify`의 "노드:" 줄이 `노드: homelab에서 확인함`으로 시작할 때다.** **`stop on`이 0이 아니면 뒤의 `verify`가 0이어도 정지된 것으로 보지 않는다.** `verify`는 자물쇠와 파드, 노드의 프로세스만 보고, 현관 정지 원장에 적지 못한 것은 보지 않는다. 3은 정지는 걸렸고 파드나 노드의 프로세스가 아직 끝나는 중이라는 뜻이다. 잠시 뒤 노드에서 `homelab olive stop verify`로 끝났는지 본다. 어느 쪽이든 블록을 다시 돌려 0을 본다.

- **하는 것**(`cli/src/commands/olive-stop-write.ts`): 봇 DB의 현관 정지 원장에 걸기를 적고, `targets.yaml`에서 `stop: true`인 줄 가운데 클러스터에 실제로 있는 네임스페이스에만 자물쇠(ResourceQuota `olive-stop`, 파드 0개)를 걸고(없는 곳은 건너뛰고 계획에 "없는 네임스페이스"로 적는다. 운영은 읽기 실행기를 렌더하지 않아 `olive-reader`가 없다), 그 Deployment의 replicas를 0으로 쓴 뒤 상한 120초(임시값 `HOLD_ZERO_SEC`) 동안 지켜본다. 원장에 적지 못해도 자물쇠와 replicas 0은 건다.
- **함정: 운영에서는 `sandbox` 네임스페이스 전체가 함께 잠긴다.** 정지 대상에 writer(`sandbox/worker-task`)가 있고 자물쇠는 네임스페이스 단위다(`platform/olive/targets.yaml` writer 줄 주석). 잠긴 동안 `sandbox`에는 새 파드가 뜨지 못한다: 봇의 대화·리뷰 작업자(`worker`)와 작업 레인(`worker-task`, replicas 0으로도 써짐), 모델 중계(`model-relay-chat`·`model-relay-task`)가 죽거나 다시 만들어져야 할 때 뜨지 못한다. 이미 떠 있는 파드는 자물쇠만으로는 지워지지 않는다(ResourceQuota는 새 파드만 막는다). VM에서는 자물쇠 5곳(`olive-control`·`olive-diagnosis`·`olive-reader`·`olive-session`·`sandbox`)을 걸었다(2026-12-18, 작업자 실행기를 렌더하는 클러스터). 운영에서는 그 가운데 있는 곳만이다. 진단을 렌더하면 `olive-control`·`olive-diagnosis`·`olive-session`·`sandbox` 4곳이고, 작성과 리뷰를 켜면 그 네임스페이스가 더해진다. 지금 몇 곳인지는 `homelab olive stop status` 의 `자물쇠` 줄로 본다. 진단이 없던 2026-12-24에는 `olive-diagnosis`를 뺀 3곳이었고, 그때 떠 있던 모델 중계 파드 둘은 그대로 남았다.
- **봇 쪽:** 정지 원장이 닫혔으면 대화 채널의 말에 정지 중 안내로 답한다. 링크는 감독이 0이라 `olive_link_closed` `ECONNREFUSED` 재시도를 되풀이하고 봇은 1/1 그대로다(VM에서 봄).
- **확인(읽기):** `homelab olive stop status`, `homelab olive stop verify`. 운영 노드에서 돌리면 남은 프로세스까지 보고 `정지 완료(노드 확인)`이라고 한다. 파드나 프로세스가 남았으면 `종료 대기`(3)이고, 다른 앱의 파드가 끝나는 중이어도 그럴 수 있다. 계속 3이고 "노드:" 줄이 `프로세스가 남아 있다`면 그 UID를 노드에서 직접 확인한다. `판정하지 않음`이면 거기 적힌 파드의 라벨과 소유자를 본다. 다른 기계에서 돌리거나 노드를 읽지 못했으면 `정지됨(노드 미확인)`이고 "노드:" 줄이 까닭을 말한다. **이때도 종료 코드가 0이니 "노드:" 줄을 본다.**
- **경보:** 자물쇠가 걸린 동안은 꺼짐 경보 `OliveDownWhileEnabled`가 울지 않는다. 풀고 켜지 않은 채 15분이 지나면 운다([olive-session.md](olive-session.md) 3절).

풀기: `homelab olive stop off`(계획) → `homelab olive stop off --apply`. 원장에 풀기를 적은 뒤에만 자물쇠를 지운다. 감독이 `released`를 확인하기 전이면 `release_pending`(3)으로 끝날 수 있다. **replicas는 올리지 않는다.** 이어서 `homelab olive start --apply`(감독 → 진단 실행기 → 세션 파드). 감독이 새로 뜨므로 정지 전의 대화는 이어지지 않는다(D-274). 다시 켤 때 등록표는 그대로 쓴다(세션 저장소를 비우지 않았으면 저장소 ID가 같다).

- **풀기와 켜기의 종료 코드 3은 실패가 아니라 대기다.** 풀기의 3은 감독이 아직 풀기를 확인하지 않은 것(`release_prepared`)이고, 켜기의 3은 파드가 준비 전인 것이다.
- **감독은 풀기 확정을 받은 뒤 한 번 스스로 재시작한다(종료 코드 100).** 고장이 아니다. 새로 뜬 감독이 복원을 마치고 접수를 연다.
- 정지 → 풀기 → 켜기 한 바퀴는 운영에서 2026-12-24에 확인했다([approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)의 09:20:47 줄).

### 봇이나 대화를 7일 넘게 꺼 둘 때: 현관 원문 정리 [PR] [쓰기]

**끄기 전이면 정지부터 걸고 169시간 뒤에 끈다. 봇을 이미 껐으면 잠깐 다시 띄운다.** 봇은 받은 말의 원문을 두 디스크에 168시간 두고(D-201), **현관이 켜진 채 떠 있는 동안에만** 지운다. 운영에는 봇 밖에서 지우는 작업이 없다(D-293). **두 폴더의 파일을 손으로 지우지 않는다.**

| 하려는 것 | 기한이 지난 원문 | 할 일 |
|---|---|---|
| 대화만 멈춘다 | 봇이 한 시간마다 지운다 | 위의 정지만 건다. 봇과 `frontDoor`는 켜 둔다 |
| 봇이나 현관을 끈다 | 끈 뒤에는 남는다 | 아래 "끄기 전" |
| 봇을 이미 껐다(`suspended: true`) | 남아 있다 | 아래 "봇을 이미 껐을 때" |
| 현관을 이미 껐다(`frontDoor: false`) | 남아 있고, 봇을 다시 띄워도 지우지 않는다 | **여기서 멈추고 관리자에게 묻는다** |

**끄기 전**

1. **정지한다 [쓰기]:** 이 절 첫머리의 블록을 돌려 `운영 정지 끝`을 보고 그 시각을 적는다. 이때부터 새 원문이 생기지 않는다. 봇은 그대로 둔다. `sandbox` 잠금은 정지를 풀 때까지 이어진다(위 함정).
2. **169시간 뒤에 확인한다(읽기):** 보관 168시간에 정리 주기 1시간을 더한 때다. Grafana에서 아래 질의가 한 줄을 내면 통과다. 정지한 뒤 168시간이 지나서 두 폴더를 끝까지 정리했다는 뜻이다. 줄이 없으면 몇 분 뒤 다시 보고, 그래도 없으면 끄지 않고 봇 로그의 `front_raw_alert`를 본다.

   ```promql
   homelab_bot_front_raw_purge_last_success_seconds - <정지가 끝난 시각, epoch 초> >= 604800
   ```

3. **끄는 PR을 병합한다 [PR]:** 봇은 `apps/homelab-bot/values.yaml`의 `suspended: true`(함께 넣을 경보 변경은 그 파일 머리 주석), 현관은 3.5 "되돌리기"나 6절 3번이다.

**봇을 이미 껐을 때**

1. **봇이 꺼진 지 168시간이 지난 뒤에 한다.** 그 전에 띄우면 기한이 남은 원문은 지워지지 않아 한 번 더 해야 한다.
2. **정지를 먼저 건다 [쓰기]:** 정지 없이 띄우면 봇이 새 말을 받아 원문이 다시 생긴다. 이미 정지했으면 건너뛴다. 봇이 꺼져 있으면 `stop on`은 정지 원장에 적지 못해 1로 끝난다. 그래도 감독 파드가 없고 새 파드도 막혀 봇이 새 부탁을 받지 못한다. `homelab olive stop verify`가 0인지 보고 다음으로 가고, 봇이 뜨면 블록을 다시 돌려 `운영 정지 끝`을 본다.
3. **봇을 띄운다 [PR]:** `suspended: true`만 뺀다. `frontDoor: true`와 끌 때 넣은 경보 변경은 그대로 둔다. `kubectl scale`로는 띄우지 않는다. Argo CD가 되돌린다.
4. **정리가 끝났는지 본다(읽기):**

   ```bash
   export KUBECONFIG="$HOME/.kube/homelab.yaml"; kubectl config current-context   # homelab이 아니면 멈춘다. 시험 클러스터의 봇도 같은 줄을 낸다
   logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot)"; grep -E '"event":"(olive_link|front_raw|front_raw_ready|front_raw_purged|front_raw_alert|front_raw_purge_failed)"' <<<"$logs"
   ```

   - **통과:** `olive_link`가 `"mode":"on"`이고 `front_raw_ready`의 마지막 줄이 `"ready":true`다. 봇은 뜨자마자 한 번 정리하고, 두 폴더를 끝까지 보고 남은 일이 없을 때만 이 줄을 낸다. `front_raw_purged`는 지운 것이 있을 때만 나온다.
   - **아니면 다시 끄지 않는다.** 봇은 1분마다 다시 해 본다. `front_raw_alert`나 `front_raw_purge_failed`가 이어지면 그 `reason`과 `stage`를 관리자에게 알린다.
5. **다시 끈다 [PR]:** `suspended: true`를 되돌린다. 정지는 그대로 둔다.

- **띄운 동안 Discord 연결은 막을 수 없다.** 정지 중이면 대화 채널의 말에 정지 안내로 답하고 상태를 묻는 말에는 답한다. 밀려 있던 게시 글이 있으면 나가고, 경보와 GitHub webhook도 받는다. 감독이 0이라 올리브의 모델은 돌지 않는다.
- **현관을 이미 껐을 때 멈추는 까닭:** 봇의 정리는 현관이 켜져 있어야 돈다. 다시 켜는 길(3.5)은 서명 키 Secret을 새로 만들었다가 끌 때 또 지우고, 세션과 발급 기관까지 껐으면 그 전제도 없다.
- **봇 DB의 원문은 따로 지워진다.** 봇이 뜰 때와 그 뒤 매시간 지우고, 현관이 꺼져 있어도 된다. **위 통과 기준은 두 폴더만 본다.** 한 번에 지우는 수에 상한이 있어, 많이 밀렸으면 첫 바퀴에 다 지워지지 않는다. DB까지 비우려면 봇 로그의 `raw_text_purged`가 상한에 걸리지 않은 바퀴를 본 뒤에 끈다.
- **미확인:** 운영과 시험 클러스터 어디서도 이 차례를 돌려 보지 않았다. 봇 코드로만 확인했고, 뜬 뒤 첫 정리가 끝나기까지 걸리는 시간은 재지 않았다.

### 기능을 켜는 PR과 끄는 PR [PR]

**켜는 PR은 급할 때 끌 PR이 준비된 뒤에만 병합한다(D-379).** 끄는 PR이 막혀 있으면 급할 때 남는 길은 이 절 첫머리의 정지뿐이고, 그러면 대화까지 멈춘다.

1. **병합 전, 그 기능:** 급히 끄는 PR이 CI까지 통과해 있다. 렌더만 본 것은 통과가 아니다. CI의 시험에서 막힌 적이 있다(homelab #1972).
2. **병합 전, 앞에 켠 기능들:** 켠 뒤의 모습에 앞 기능들의 끄는 PR을 하나씩 얹어 렌더한다. 멈추면 오류 글이 말하는 값도 그 끄는 PR에서 함께 끈다. 초안 PR 묶음을 켠 뒤 "고쳐 줘"를 끄는 PR이 이렇게 막혔다(homelab #1976).
3. **병합 뒤:** 끄는 가지마다 새 main에서 다시 시작해 끄는 커밋만 얹는다(`git cherry-pick`). **함정: 켜는 커밋 위에 쌓은 가지를 그냥 합치면 끄는 내용이 말없이 사라진다.** diff에 끄는 값이 남아 있는지 보고, CI를 다시 통과시킨다.

### 세션 파드만 바꾸는 PR 병합하기 [PR] [쓰기]

**본체 이미지(`session.body.image`)나 `session.profileRevision`처럼 세션 파드만 바꾸는 PR은 정지 없이 병합한다.** 새 세션 실행기가 앞 세션 실행의 깨짐을 보고하고, 감독이 그 실행을 정지한 뒤 새 세션을 연다(olive #178). **앞 대화의 문맥과 그때 답하던 말의 답은 사라진다.** 대화가 없을 때 병합하고(진단을 켰으면 도는 진단도 없을 때), 하루 교체 때(04:00~04:10)는 피한다. 감독 파드까지 함께 바꾸는 PR도 정지 없이 병합한다(homelab #1700이 그랬다. 그때 olive의 감독·장부 코드는 바뀌지 않았다).

- **함정: `session.profileRevision` 은 두 클러스터의 공용 값이다. 시험 클러스터만 바꾸려고 올리면 운영 세션도 다시 뜨고 그 대화가 사라진다.** 그때는 `platform/root/values-vm.yaml` 의 `cluster.olive.imageDigests` (`olive`, `body`)와 `profileRevisions.session` 에 적는다([olive-author.md](olive-author.md) 2.1절).
- **감독을 다시 띄우는 PR은 게시를 기다리는 답 글이 0일 때 병합한다(읽기).** 새로 뜬 감독은 복원을 마치기 전에 봇이 물은 답의 내용을 "없음"으로 답하고, 봇은 그 답을 보내지 않고 끝낸다. 관리자에게는 "답을 만들었지만 보내지 못했어요. 한 번 더 말해 주세요."가 갈 수 있다(같은 부탁에 이미 나간 답이 있으면 안내도 없다). Discord의 429로 미룬 답이 여기에 걸리고, 아래의 `대기 0`에는 나오지 않는다. **0이면 통과**이고, 0이 아니면 게시가 끝날 때까지 기다린다. 읽지 못했으면 통과가 아니다. 확인한 직후에 병합한다.

  ```bash
  kubectl config current-context
  PRIMARY=$(kubectl -n database get cluster pg -o jsonpath='{.status.currentPrimary}')
  kubectl -n database exec "$PRIMARY" -c postgres -- psql -U postgres -d homelab-bot -v ON_ERROR_STOP=1 -tAc \
    "select count(*) from public.front_output_jobs where action = 'reply_candidate' and state = 'open'"
  ```

- **감독을 띄운 채 감독이나 진단 이미지를 바꾸는 PR은 도는 작업자(진단, 작성, 리뷰, 읽기)가 없을 때만 병합한다(읽기로 확인).** 감독을 다시 띄우는 다른 PR(4절의 자격 판)도 같다. 새로 뜬 감독은 앞에서 돌던 실행의 임대를 이어 주지 않아 그 작업이 실패로 끝난다. 정지한 채 병합하는 되돌림에는 쓰지 않는다: 감독 파드가 없어 두 문구가 나오지 않는다. 그때는 `운영 정지 끝`을 본 상태를 그대로 둔다. `homelab olive status --apply && homelab olive release --apply`를 돌려 두 출력의 `대상` 줄이 모두 운영 문맥(`homelab`)이고 **감독 줄의 `대기 0`과 `작업자 자리 사용 가능: 예`가 모두 나오면 통과**이고, 아니면 기다렸다가 다시 본다. 조회가 실패했거나 `목록이 잘렸다`는 줄이 있으면 통과가 아니다. 진단이 배정된 뒤 실행기가 끊긴 채 감독이 다시 뜨면 작업자 자리가 묶여 새 진단이 멈춘다(코드로 확인했고 재현하지는 않았다. 푸는 법은 7절).
  - **함정: 종료 코드로 가르지 않는다.** 진단이 돌고 있어도 두 명령은 0이다. `자리를 쥔 실행 1`도 근거가 아니다: 대화 세션도 한 줄로 나온다(`모르는 실행기`, `세션 실행은 이 명령으로 풀지 않는다`). 진단의 줄은 `diagnosis 실행기`다.
  - **현관이 꺼져 있으면(`frontDoor: false`) 이 확인을 쓸 수 없다.** 감독이 현관의 정지 기록을 받지 못해 복원에서 기다리므로 `status`가 `상태 모름(복원 전, …)`과 종료 코드 3으로 끝나고, 현관을 켜기 전에는 달라지지 않는다. 그때는 이 절 첫머리의 블록으로 `운영 정지 끝`을 보고 정지한 채 병합한다. 3절의 켜기를 하던 중이면 **정지를 풀지 않은 채** 현관을 켜는 M3까지 남은 값 PR을 차례로 병합하고 3.4와 3.5의 확인을 마친다. 정지는 그다음에 푼다. **세션 줄이 이미 등록표에 있으면** 5절대로 모두 켜고, **등록표가 아직 비어 있으면** 모두 켜지 말고 3.6의 순서(세션만 켜기 → 등록표 → 감독만 켜기)를 따른다. 등록 전에 모두 켜면 감독이 먼저 떠서 등록 블록이 멈춘다.
  - **둘 다 봐야 한다.** `release`에는 기다리는 부탁이 나오지 않고, `status`의 `실행` 수는 대화와 진단을 가르지 않는다. 자리가 비었는데 `대기`가 줄지 않으면 만료된 부탁일 수 있다. 병합하지 않고 관리자에게 묻는다.
  - **함정: 확인한 뒤 Argo CD가 반영할 때까지 새 진단이 시작될 수 있다.** 확인 직후에 병합하고, 그동안 진단을 부탁하지 않는다. 이 틈을 막으려고 정지부터 걸지는 않는다. 까닭은 [olive-author.md](olive-author.md#감독을-다시-띄우기-직전에)에 있다.
- **걸린 시간(2026-12-24):** 세션 파드를 한 번 지웠을 때 삭제부터 새 세션의 첫 idle까지 약 56초였다(감독 파드는 그대로였다). **56초는 파드 삭제의 값이라, 새 이미지를 받는 PR은 더 걸릴 수 있다.** 감독 파드까지 함께 바꾼 homelab #1700은 약 1분 50초였고, #1719(2026-12-25)는 병합부터 접수가 다시 열릴 때까지 약 2분 40초(실제 끊김 약 1분 40초)였다. #1730(2026-12-26)은 병합부터 본체의 첫 idle까지 약 3분 13초(새 파드부터 약 1분 27초)였다.
- **세션 파드만 바꾸는 PR을 정지 없이 병합해 봤다:** homelab #1923에서 대화가 84초 끊겼다.

**병합한 뒤 확인(읽기).** 병합부터 Argo CD 반영까지(#1700에서 약 1분)는 옛 파드가 그대로 답한다. 반영 뒤 5분 안에 아래 셋이 모두 보여야 한다.

```bash
kubectl -n argocd get application olive -o jsonpath='{.status.sync.status} {.status.sync.revision} {.status.operationState.phase} {.status.operationState.syncResult.revision}{"\n"}'
logs="$(kubectl -n olive-control logs deploy/supervisor --timestamps)"; grep -E 'session_beat|intakeMayOpen|frontdoor_release_refused' <<<"$logs" | tail -20
logs="$(kubectl -n olive-session logs deploy/session -c control --timestamps)"; grep '첫 idle' <<<"$logs"
logs="$(kubectl -n olive-session logs deploy/session -c body --timestamps)"; grep 'MCP 연결기' <<<"$logs"
```

- **먼저 반영:** `Synced`, revision 둘이 모두 이 PR의 병합 커밋(또는 그 뒤의 main 커밋), `Succeeded`. **함정: 병합 직후의 `Synced`는 옛 커밋 기준이다.**
- **감독:** 반영 뒤의 줄에 `session_beat` `kind=stopped` `stops=broken_report:stop_sent`, 이어 `kind=sent`(새 `session_start`). **감독 파드까지 바꾸는 PR이면 `stops=unknown_running:stop_sent`가 보통이다**(까닭은 4절 5번). **반영 전의 `kind=sent`는 세지 않는다.**
- **제어:** `본체의 첫 idle을 봤다`.
- **본체:** `MCP 연결기를 찾았다(pid N)`.
- **놀라지 않아도 되는 것:** 세션 컨테이너 둘의 재시작이 각각 2번. 감독 파드까지 바꾼 PR이면 감독의 스스로 재시작(코드 99) 1번. 감독 로그의 `clock_unsettled`는 정리마다 한 줄씩(네 줄) 나올 수 있다: 감독이 뜰 때 장부의 마지막 기록이 한 시간보다 오래됐다는 뜻이고, 한 시간 동안 지우기를 미룬다. 대화가 한 시간 넘게 없던 때의 배포에서는 늘 나온다. **감독이 두 번째로 뜬 뒤에도 나오면 노드의 시계부터 본다.**
- **함정: 셋이 모두 정상이어도 모델 인증은 확인되지 않는다.** 2026-12-26 #1730 뒤에 첫 idle까지 정상이었지만 확인 말에는 답이 없었다(모델 인증 실패). 확인 말을 하나 보내 답이 오는 것까지 본다. `지금은 답하지 못했어요.`나 `지금은 답할 수 없어요.`로 시작하는 글은 답이 아니라 실패다.
- **`--previous`에 기대지 않는다.** 2026-12-24 파드 삭제 때 `kubectl logs --previous`는 "not found"였고, 새 제어의 `깨짐(main_exited)으로 보고한다` 줄은 보지 못했다. 보고가 갔는지는 감독의 `broken_report` 줄로 본다(감독 파드까지 바꾼 PR이면 이 줄이 없어도 정상이다).

| 실패 신호 | 할 일 |
|---|---|
| 반영 뒤 5분이 지나도 `kind=sent`나 첫 idle이 없음 | 정지 → 풀기 → 켜기(아래 1·4·5번) |
| 정지 한 바퀴 뒤에도 같음, 또는 감독의 코드 99 재시작이 2번 이상 | 정지한 채 되돌림 PR 병합 → 반영 확인 → 풀기 → 켜기 |
| 본체 `MCP 연결기가 60000ms 안에 한 번도 보이지 않았다`나 종료 코드 117이 되풀이 | 바로 정지하고 되돌림 PR |
| 감독 로그에 `result_dir_unwritable`(코드 96)이나 `result_dir:unwritable`(코드 94) | 감독이 결과 폴더에 쓰지 못해 스스로 끝났다. 그동안 대화 전체가 멈춘다. 장부 볼륨이 찼는지부터 본다. 차지 않았으면 감독 파드를 새로 만든다: 컨테이너만 다시 뜨면 폴더의 권한이 다시 맞춰지지 않는다 |
| 세션이나 감독의 replicas가 0 | `homelab olive start --apply` |
| 감독 로그에 `frontdoor_release_refused` | 접수가 닫힌 채다. **억지로 풀지 말고 관리자에게 알린다** |

**함정: olive 이미지(`image.digest`)와 본체 이미지(`session.body.image`)는 함께 올리고 함께 되돌린다.** 본체는 턴의 시작과 끝을 세션 실행기(olive 이미지)에 알리고, 세션 실행기는 그 보고로 다음 말을 넣을지 정한다. 보고를 내지 않는 옛 본체와 새 olive면 답한 말마다 약 30초 뒤에 세션을 새로 열고, 그 간격이 한 시간까지 는다. 새 본체와 보고를 모르는 옛 olive면 오류로 끝난 턴 뒤의 말이 모두 밀려 아무 글도 나가지 않는다.

**함정: 되돌림으로 olive 이미지(`image.digest`)가 `d393155` 빌드보다 앞 판이 되면 깨짐 보고가 없다.** 그 판에서 세션 파드만 바꾸는 PR을 그냥 병합하면 감독이 앞 실행을 살아 있다고 보고 새 세션을 열지 않는다. 다음 하루 교체(04:00 + 5분)까지, 길면 약 24시간 5분 답이 없다.

**되돌릴 이미지가 `d393155` 빌드 이후이고, 스위치가 그 이미지가 떠 있던 때 그대로이고, 위 표의 실패 신호가 없으면, 바로 앞 이미지로 되돌릴 때 정지를 먼저 걸지 않는다(D-358).** 되돌림 PR을 그냥 병합하고, 병합 직전에 위의 확인(답 글 0, `대기 0`, 작업자 자리)을 한다. 정지를 걸면 등록만 되고 아직 나가지 않은 안내("대화가 새로 시작돼 …")를 잃는다. 장부의 판이 다른 이미지로는 정지해도 되돌릴 수 없다. **미확인:** 장부를 오가는 것은 로컬 시험으로만 봤고, 시험한 빌드는 `28c36dd6` 보다 앞의 것이지만 장부 코드(olive `src/ledger`)는 같다. 운영에서 이미지를 실제로 되돌린 적은 없다.

**지금 이미지를 올린 뒤에 스위치를 더 켰으면 되돌리기 전에 아래를 먼저 한다.** 앞 본체는 모르는 인자를 받으면 81로 끝나 새 세션이 서지 않는다. **정지를 걸어도 이 인자 오류는 풀리지 않으므로,** 정지한 채 되돌릴 때도 같다.

- **본체의 값을 켰으면** 12.2절의 "본체 이미지를 되돌리기 전에"를 한다.
- **지식 글 찾기나 "기억해 둬", 배우기를 켰으면** 12.3절, 12.4절, 12.5절의 "끄기"도 본다.
- **작성과 "잊어 줘"를 함께 켰으면** 되돌릴 감독이 [olive-author.md](olive-author.md) 1.3절의 조건에 맞는지 본다.
- **확인 카드(`authorCardPaths`)를 켰으면** 되돌릴 감독이 olive #314를 담은 판인지 본다. 앞 판이면 [olive-author.md](olive-author.md) 4.1.2절대로 먼저 끄고, 켠 동안 맡긴 부탁이 끝난 뒤에 되돌린다.
- **고친 내용을 답에 넣기(`authorChangeNotesBody`, `authorChangeNotes`)를 켰으면** 되돌릴 판이 그것을 아는지 본다. 앞 판이면 [olive-author.md](olive-author.md) 3.6절대로 둘 다 먼저 끈다.

**정지한 채 병합하는 때:** 정지 한 바퀴 뒤에도 새 세션이 열리지 않을 때, 감독의 코드 99 재시작이 2번 이상일 때, 본체의 연결기 시간 초과나 종료 코드 117이 되풀이될 때(위 표), 그리고 옛 olive 이미지(`d393155` 빌드의 앞)일 때다. 이때도 위의 안내는 잃는다.

1. **정지 걸기:** 이 절 첫머리의 블록. `운영 정지 끝`을 본다.
2. **병합.**
3. **풀기 전에 확인(읽기):**

   ```bash
   kubectl -n argocd get application olive -o jsonpath='{.status.sync.status} {.status.sync.revision} {.status.operationState.phase} {.status.operationState.syncResult.revision}{"\n"}'
   kubectl -n olive-session get deploy session -o jsonpath='{.spec.replicas}{"\n"}{.spec.template.spec.containers[*].image}{"\n"}{.spec.template.spec.containers[?(@.name=="control")].env[?(@.name=="OLIVE_PROFILE_REVISION")].value}{"\n"}'
   ```

   - **성공 모양:** `Synced`, revision 둘이 모두 이 PR의 병합 커밋(또는 그 뒤의 main 커밋), `Succeeded`. 세션 replicas 0, 이미지는 새 digest, 마지막 줄은 새 세션 판(제어 컨테이너의 `OLIVE_PROFILE_REVISION`)이다.
   - **함정: 병합 직후의 `Synced`는 옛 커밋 기준이다.** 2026-12-24에는 약 100초 동안 그렇게 보였다. 옛 olive 이미지에서 이때 풀면 옛 본체로 세션이 열린 뒤 파드만 바뀌어 위의 멈춤이 생긴다.
4. **풀기:** `homelab olive stop off --apply`(0 또는 3).
5. **켜기:** `homelab olive start --apply`(0 또는 3). 3이면 잠시 뒤 다시 돌려 0을 본다.
6. **새 세션 확인(읽기):** 위 "병합한 뒤 확인"의 명령으로 `kind=sent`와 첫 idle을 보고, 본체 이미지가 `d393155` 빌드이거나 그 뒤면 `MCP 연결기를 찾았다`도 본다(앞 판에는 이 줄이 없다).

- **실패 모양:** 감독 로그에 `frontdoor_release_refused`가 있으면 접수가 닫힌 채다. 첫 idle이 없거나 세션 파드가 되풀이해 다시 뜨면 다시 정지하고, 되돌림 PR을 같은 차례로 병합한다. **정지가 풀리지 않으면 억지로 풀지 말고 관리자에게 알린다.**
- **걸린 시간(2026-12-24, homelab #1698, 정지한 채 병합):** 걸기 약 4초, 병합부터 반영 확인까지 1분 55초, 답하지 못한 시간(걸기부터 첫 idle까지) 약 3분 38초. 앞 대화의 문맥은 사라진다.

## 6. 올리브 전체 끄기

**값 PR을 한 PR로 묶지 않는다.** `cluster.olive.enabled`를 끄는 PR이 병합되면 root가 `olive`·`cert-manager-approver-policy` Application을 지우는데, 둘 다 resources-finalizer가 없어(`platform/root/templates/olive.yaml`, 규칙은 `platform/root/templates/_helpers.tpl` "resources-finalizer는 기본으로 붙이지 않는다") 그때 남아 있던 자식 리소스는 지워지지 않고 Argo CD 추적 없이 남는다. M3·M2 되돌림을 M1 되돌림과 함께 병합하면 꺼진 세션·현관 값을 동기화할 Application이 먼저 사라져 세션 Deployment·출구 프록시·현관 재료와 그 ExternalSecret까지 남는다. 그래서 Application이 살아 있는 동안 값 PR을 하나씩 병합해 prune을 확인하고, 마지막 M1 되돌림 뒤에 남는 것만 손으로 지운다(같은 꼴의 선례: `platform/root/templates/go.yaml` 머리 주석).

단계마다 병합 → 아래 읽기 확인이 성공 모양 → 다음 단계다. 단계별로 사라지는 것은 운영 값에 덮어 본 `helm template`의 렌더 차이다(2026-12-18). 클러스터에서 끝까지 꺼 본 적은 없다(아래 미확인).

**Secret이 지워졌는지는 `tools/secret-gone.sh`로만 본다.** `kubectl get secret`은 `-o name`이어도 Secret 본문을 받을 수 있어, 지워지지 않은 모델 토큰이나 서명 키가 kubectl 메모리까지 온다. 이 명령은 이름마다 메타데이터 전용 요청 하나를 보낸다([rotate.md](rotate.md) 3i 조건 7). 운영 kubeconfig를 쓰는 터미널의 저장소 최상위에서 돈다. 문맥 이름과 노드 이름이 `host/clusters/prod.env`와 다르면 Secret을 묻지 않고 10으로 멈춘다.

**0과 `결과: 모두 없음`으로 끝났을 때만 지워진 것이다.** 하나라도 있으면 3, 읽지 못했으면 11이고, 그때는 다음 단계로 가지 않는다. 이름을 잘못 적어도 `없음`이 나오므로 출력의 이름을 아래와 대조한다.

**메모 보관이나 지난 일 찾기(12절)를 켰으면 1번 앞에서 12.2를 끝까지 한다.** 메모를 보관한 적이 없으면 12.2의 1~2번만 한다. 메모를 지우는 것은 떠 있는 감독이라, 정지한 뒤에는 지울 수 없고 메모가 장부 볼륨에 남는다. `memoSearch` 를 켰거나 `memoKeep` 이 `"off"` 가 아닌 채로 3번의 PR을 올리면 root 렌더가 멈춰 CI가 막는다(`cluster-check.yaml`).

**시작 알림의 목적(13절)을 켰으면** 3번의 PR에서 `replyStartSend: false`, 5번의 PR에서 `replyStartBody: false` 로 둔다. 켠 채면 같은 까닭으로 멈춘다. 먼저 따로 끌 필요는 없다.

1. **정지 [쓰기]:** `homelab olive stop on --apply`(5절). `frontForget`(9.2)을 켰으면 급하지 않은 한 그 절의 1번을 **정지하기 앞에** 본다. **이때부터 `sandbox` 네임스페이스도 잠긴다**(5절 함정). 4번에서 풀 때까지 봇 작업자가 새로 뜨지 못하므로 1~4번을 이어서 한다. 3번 앞에서 원문이 지워지기를 기다리는 것만 예외다(3번 함정).
2. **등록표의 세션 줄과 진단 줄을 지운다 [Infisical]:** 2절 되돌리기. 두 자리를 대상 표에서 빼는 M2 되돌림(5번)보다 먼저다([olive-session.md](olive-session.md) 6절 2~3번).
3. **M3 되돌림 [PR]:** `frontDoor: false`와 공개 키 둘을 비운다(봇 파드 1회 교체). 봇 스위치(9절)도 같은 PR에서 모두 끈다: `frontHistory: false`, `frontInputVersion: 1`. `frontHistoryReplies`나 `alertThreads`를 켰으면 그것도 `false`와 `"off"`로 둔다. `frontForget`을 켰으면 `false`로 둔다(남은 부탁은 1번 앞에서 본다). `forgetBodyTools`(9.1)를 켰으면 그것도 `false`로 두고 세션 판을 올린다(이 값만은 켠 채여도 렌더가 받아, 빠뜨려도 CI가 막지 않는다). `frontReread`(9.3)를 켰으면 그것도 `false`로 둔다. `frontFeedback`, `frontEraseAsk`, `askForgetBodyTools`(9.4)를 켰으면 그것도 `false`로 두고 세션 판을 올린다. GitHub 스위치(`frontBaseLookup`, `frontPublication`, `frontApproval`, `frontPullLookup`, `frontReview`)도 켠 것은 `false`로 둔다. `authorCardPaths`([olive-author.md](olive-author.md) 4.1.2절)를 켰으면 그것도 `false`로 둔다. `reviewerBodyTools`, `pullReviewBodyTools`를 켰으면 그것도 `false`로 두고 세션 판을 올린다. `knowledgeSearch`, `knowledgeBodyTools`, `frontKnowledgeLookup`(12.3절)을 켰으면 그것도 `false`로 두고 세션 판을 올린다. `frontRemember`와 `rememberBodyTools`(12.4절)를 켰으면 그것도 `false`로 두고 세션 판을 올린다. `learn`, `learnBodyTools`, `frontLearn`, `frontLearnPull`, `frontClosePull`(12.5절)을 켰으면 그것도 `false`로 두고 세션 판을 올린다. **하나라도 켠 채면 root 렌더가 멈춘다**(`cluster-check.yaml`). 장부 사본을 켰으면 `ledgerCopy: false`도 이 PR에 넣는다. 사본을 켠 채 신뢰 묶음을 비우면 olive 렌더가 멈추고(`pki.trustBundlePem is required when ledgerCopy.enabled is true`), 켠 채 `enabled`를 끄면 root 렌더가 멈춘다(`cluster-check.yaml` ledgerCopy 검사).
   - `tools/olive-pki/status.sh` `approved_secrets`의 `prod` 목록에서 현관 leaf를 함께 뺀다(장부 사본을 이 PR에서 끄면 사본 leaf도). 남기면 CI `olive-pki status`가 떨어지므로 커밋한 뒤 3.2의 `targets`로 대조한다.
   - **함정: 이 PR 뒤에는 남은 현관 원문을 지워 주는 것이 없다.** 봇 파드에서 원문 볼륨이 떨어져 기한(D-201)이 지나도 호스트 두 폴더에 남는다. **남기지 않으려면 1번의 정지 뒤 169시간을 두고, 5절 "끄기 전"의 확인을 마친 다음 병합한다.** `sandbox` 잠금도 그만큼 길어진다.
   - 사라지는 것: ExternalSecret `app-homelab-bot/olive-front-door-signing-key`·`olive-control/olive-v2-signing-key`, Certificate `app-homelab-bot/olive-front-door`, ConfigMap `olive-link-env`·`olive-link-files`, ClusterSecretStore `infisical-olive-front-door`, CertificateRequestPolicy `olive-tls-front-door`. 사본을 껐으면 ns `olive-ledger-copy`째(CronJob, ExternalSecret `olive-ledger-copy-r2`, Certificate, Store `infisical-olive-ledger-copy`, 규칙 `olive-tls-ledger-copy`).
   - ExternalSecret이 prune되면 같은 이름의 Secret도 Kubernetes GC로 지워진다(`creationPolicy: Owner`, `platform/olive/templates/supervisor-externalsecrets.yaml` 머리 주석). cert-manager가 낸 Secret(`olive-front-door-tls`, `olive-ledger-copy-tls`)은 Certificate를 지워도 남는다고 본다(7번).

   ```bash
   kubectl -n argocd get application olive homelab-bot
   kubectl -n app-homelab-bot get externalsecret,certificate,configmap -o name | grep olive
   kubectl -n olive-control get externalsecret olive-v2-signing-key
   kubectl get clustersecretstore infisical-olive-front-door
   bash tools/secret-gone.sh --cluster prod app-homelab-bot/olive-front-door-signing-key olive-control/olive-v2-signing-key
   kubectl -n app-homelab-bot get pods
   kubectl -n app-homelab-bot logs deploy/homelab-bot | grep -w olive_link
   # 이 PR에서 사본을 껐을 때만
   kubectl get clustersecretstore infisical-olive-ledger-copy
   kubectl get ns olive-ledger-copy
   ```

   - **성공 모양:** 두 Application `Synced`, 리소스 이름을 거르는 `grep olive`는 아무것도 내지 않고, ExternalSecret과 현관 Store는 NotFound, `secret-gone.sh`는 `결과: 모두 없음`. 사본을 껐으면 사본 Store와 네임스페이스도 NotFound다. 사본을 켜 두었으면 그 둘은 남아 있는 것이 맞다. 그 밖의 것이 남아 있으면 다음으로 가지 않는다.
   - **봇 교체가 끝나고 링크가 꺼졌는지도 본다:** 병합 뒤 새로 뜬 봇 파드가 1/1 Running이고 옛 파드가 없으며, 그 로그의 `olive_link`가 `mode: "off"`다. 링크가 켜진 봇이 4번의 풀기를 처리하면 원장이 풀리지 않는다.
4. **시작 표식 지우기와 정지 풀기 [쓰기]:** 감독·진단·세션 Deployment가 아직 replicas 0으로 있는 지금 푼다(풀기가 돌아 본 모양이다). 표식을 먼저 지운다: 표식이 남은 채 풀면 15분 뒤 `OliveDownWhileEnabled`가 운다(`platform/observability/stack/vmalert/rules/olive.yaml`: 표식이 있고 Deployment가 준비 0). CLI는 표식을 쓰기만 하고 지우지 않는다(`cli/src/core/olive.ts`).

   ```bash
   kubectl annotate namespace olive-control olive-diagnosis olive-session homelab.ukyi.app/olive-started-
   homelab olive stop off
   homelab olive stop off --apply
   homelab olive stop status
   ```

   - **성공 모양:** 풀기가 `풀림`(0)으로 끝나고 출력에 `접수(현관): 원장 풀림`이 있으며, `stop status`에 자물쇠가 없고 대상 replicas가 모두 0이다. 이 넷이 다 맞을 때만 5번으로 간다.
   - **실패 모양: `현관 풀기 대기`(3)면 5번으로 가지 않는다.** 링크가 켜진 봇이 풀기를 받아 원장이 감독의 확인을 기다리는 것인데, 감독은 0이고 다시 켜지 않으므로 그대로 두면 끝나지 않는다. 자물쇠는 이미 지워졌다. 3번의 봇 교체와 링크 꺼짐을 확인한 뒤 `homelab olive stop off --apply`를 다시 해 0을 본다. 그래도 0이 아니면 멈춘다.
   - **`homelab olive start`는 하지 않는다.** Git 값은 0이고 replicas를 올리는 길은 CLI `start`뿐이라 파드는 0으로 남는다.
5. **M2 되돌림 [PR]:** 세션 스위치 넷을 끄고 `trustBundlePem`을 비운다. **진단도 이 PR에서 끈다:** `workerExecutors`·`observationRelay`·`diagnosis`를 `false`로, `platform/olive/targets.yaml` 진단 줄의 `start`를 `false`로 돌리고 경보 `OliveDownWhileEnabled`의 진단 괄호와 그 시험을 뺀다. 켠 채 7번에서 `enabled`를 끄면 root 렌더가 멈춘다(`cluster-check.yaml` observationRelay 검사). `approved_secrets`의 `prod` 목록에서 세션 leaf와 진단 leaf도 뺀다(남기면 CI `olive-pki status`가 떨어진다. 사본 leaf는 사본을 끈 3번에서 이미 뺐다). 커밋한 뒤 3.2의 `targets`로 대조한다. 사라지는 것: ns `olive-egress`째(출구 프록시 Deployment·Service·ConfigMap·정책), `olive-session`의 Deployment `session`·ExternalSecret `olive-effect-signing-key`·Certificate `olive-tls`·ResourceQuota·SA·정책, Store `infisical-olive-executor-session`, 규칙 `olive-tls-session`, ConfigMap `olive-trust`(`olive-control`·`olive-session`. 작업자 실행기를 렌더하는 클러스터면 `olive-diagnosis`·`olive-reader`에도 있다). 진단 쪽에서는 ns `olive-diagnosis-egress`·`olive-observation`째, `olive-diagnosis`의 Deployment `executor`와 나머지, Store `infisical-olive-executor-diagnosis`, 규칙 `olive-tls-diagnosis`, ClusterRole·ClusterRoleBinding `olive-observation-relay`, `observability`의 Service·NetworkPolicy `olive-observation-vmauth`가 사라진다. 남는 것: ns `olive-session`·`olive-diagnosis`와 그 PVC `executor-store`(`Prune=false,Delete=false`).

   ```bash
   kubectl -n olive-session get deploy,externalsecret,certificate,pvc
   kubectl -n olive-diagnosis get deploy,externalsecret,certificate,pvc
   bash tools/secret-gone.sh --cluster prod olive-session/olive-effect-signing-key olive-diagnosis/olive-effect-signing-key
   kubectl get ns olive-egress olive-diagnosis-egress olive-observation
   kubectl get clustersecretstore infisical-olive-executor-session infisical-olive-executor-diagnosis
   ```

   - **성공 모양:** 첫 두 줄에 PVC `executor-store`만 있고, `secret-gone.sh`는 `결과: 모두 없음`, 나머지는 NotFound(ns는 Terminating을 거쳐 없어진다).
6. **M1 되돌림 직전 확인(읽기):** Application이 들고 있는 자식이 M1 몫뿐인지 본다.

   ```bash
   kubectl -n argocd get application olive -o jsonpath='{range .status.resources[*]}{.kind} {.namespace}/{.name}{"\n"}{end}' \
     | grep -E 'olive-session|olive-egress|olive-diagnosis|olive-observation|olive-tls-diagnosis|executor-diagnosis|olive-ledger-copy|app-homelab-bot|front-door|ledger-copy|executor-session|olive-trust'
   ```

   - **성공 모양:** 아무 줄도 없거나 `olive-session`·`olive-diagnosis`의 Namespace와 PersistentVolumeClaim `executor-store` 네 줄뿐(지우지 않는 리소스라 목록에 남을 수 있다). 다른 줄이 있으면 3·5번의 prune이 끝나지 않은 것이니 M1 되돌림을 병합하지 않는다.
7. **M1 되돌림 [PR]:** 3.2의 칸을 되돌린다(`enabled`·`pki.enabled`·`certManagerApproverPolicy.enabled` false와 `OLIVE_CLUSTER_STATE` prod 줄, 공개 키·`registryEnvironment`·`accountRevision`을 비움, `approved_secrets`의 `prod` 목록에 남은 발급 기관 Secret과 감독 leaf). root 렌더에서 사라지는 것은 Application `olive`·`cert-manager-approver-policy` 둘이고, cert-manager 기본 승인자 범위가 원래대로 돌아간다. 확인: `kubectl -n argocd get application olive cert-manager-approver-policy`가 둘 다 NotFound.
   - **남는 것(추적 없음):** M1 렌더의 olive 자식 전부: ns `olive-control`과 그 안의 Deployment·ExternalSecret·Certificate·PVC·NetworkPolicy·ResourceQuota·SA·Service, ClusterSecretStore `infisical-olive`, ClusterIssuer `olive-internal-g<세대>`, Issuer `cert-manager/olive-ca-bootstrap`, Certificate `cert-manager/olive-internal-ca-g<세대>`, CertificateRequestPolicy, ClusterRole·ClusterRoleBinding `olive-pki-policy-use`. approver-policy 쪽은 Deployment·webhook·CRD가 남는다(`platform/root/templates/cert-manager-approver-policy.yaml` 머리 주석).
   - **원문 칸은 이 PR에서 건드리지 않는다**(homelab #1693의 몫). `frontRaw`·`FRONT_RAW_HOST_DIR`이 남으므로 PV·PVC·StorageClass `local-front-raw`와 ConfigMap `front-raw-env`가 모두 그대로다. #1693까지 따로 되돌리면 ConfigMap만 지워지고 나머지는 `Prune=false,Delete=false`라 남는다(`platform/bot-slot/templates/front-raw.yaml`).
   - **함정: 남은 ExternalSecret은 계속 동기화한다.** 이 상태에서 Infisical 키를 먼저 지우면 `deletionPolicy: Retain`이라 Secret에 마지막 값(모델 토큰 포함)이 그대로 남는다. 8번 차례를 지킨다.
   - **함정: ClusterIssuer가 남은 채 approver-policy가 꺼지면 기본 승인자가 그 ClusterIssuer 요청까지 내용을 보지 않고 승인한다**(같은 주석). 8번의 ClusterIssuer 지우기를 미루지 않는다.
8. **남은 것 지우기 [쓰기]:** 문맥을 확인한 뒤 이 차례로 한다. 값은 읽지 않고 이름으로만 확인한다.
   1. Deployment: `kubectl -n olive-control delete deploy supervisor --ignore-not-found`(실행기를 렌더했으면 `olive-diagnosis`·`olive-reader`의 `executor`도).
   2. ExternalSecret: `kubectl -n olive-control delete externalsecret olive-signing-key olive-registry olive-account-claude-olive --ignore-not-found`(실행기를 렌더했으면 두 ns의 `olive-effect-signing-key`도). 확인: `bash tools/secret-gone.sh --cluster prod olive-control/olive-signing-key olive-control/olive-registry olive-control/olive-account-claude-olive`가 `결과: 모두 없음`이다(GC. 실행기를 렌더했으면 두 ns의 `olive-effect-signing-key`도 적는다). 남아 있으면 다음으로 가지 않는다.
   3. **[Infisical]** 2번 확인 뒤에만 1.1 표의 키를 지운다(관리자가 콘솔에서). 모델 토큰(7)은 공급자 쪽 철회도 함께 한다(4절 6번).
   4. ClusterSecretStore: `kubectl delete clustersecretstore infisical-olive --ignore-not-found`(실행기를 렌더했으면 `infisical-olive-executor-diagnosis`·`infisical-olive-executor-reader`도).
   5. 인증서: ClusterIssuer `olive-internal-g<세대>`, leaf Certificate `olive-tls`(`olive-control` 등)와 남은 leaf Secret(`olive-control`·`olive-diagnosis`·`olive-session`의 `olive-tls`, `app-homelab-bot/olive-front-door-tls`. 사본의 `olive-ledger-copy-tls`는 3번에서 ns째 지워졌다), CertificateRequestPolicy(`kubectl get certificaterequestpolicy -o name | grep olive-tls`), ClusterRole·ClusterRoleBinding `olive-pki-policy-use`. **발급 기관(Issuer `olive-ca-bootstrap`, Certificate·Secret `olive-internal-ca-g<세대>`)은 이 절에서 지우지 않는다**([rotate.md](rotate.md) 3i "끄는 것은 폐기가 아니다". 다시 켤 때 한 번 쓴 세대 번호를 다시 쓰지 않는다).
   6. 나머지 `olive-control`(등)의 NetworkPolicy·ResourceQuota `olive-limits`·SA·Service·ConfigMap. 확인: `kubectl -n olive-control get all,externalsecret,certificate,networkpolicy,resourcequota,configmap,serviceaccount`에 PVC 말고 올리브 것이 없다.
9. **데이터 [쓰기, 되돌릴 수 없음]:** 감독 장부 PVC `olive-control/ledger`, 세션 저장소 PVC `olive-session/executor-store`(실행기를 렌더했으면 그 둘), 그 네임스페이스는 다시 켤 생각이 없을 때만 지운다. 지우기 전에 장부·저장소를 [olive-ledger.md](olive-ledger.md)로 보관한다. 남겨 두면 다시 켤 때 옛 장부와 옛 저장소 ID로 뜬다(장부는 한 방향으로 이관되어 옛 이미지로 되돌리면 `too_new`(94)이고 되돌리려면 장부 초기화다).

**끈 뒤에도 남는 것:** 9번을 해도 발급 기관과 그 세대 번호, 봇 DB의 정지 원장 기록과 현관 표의 행, 호스트의 원문 폴더 둘(3번 함정), Discord에 나간 글은 남는다. 9번을 하지 않으면 장부·세션 저장소 PVC와 그 네임스페이스도 남는다.

**다시 켤 때 9번을 하지 않았다면 3절의 첫 설치 판정을 그대로 쓰지 않는다.** 세션 네임스페이스 NotFound(3.2), `장부를 만들었다`(3.3), PVC `executor-store` Pending(3.4)은 첫 설치에서만 맞고, 데이터가 정상으로 남아 있으면 셋 다 어긋난다. 먼저 남은 네임스페이스·PVC와 장부·저장소 ID를 확인한다. **장부를 새로 시작할지는 관리자 결정 전까지 보류한다.** 새로 시작하면 실행기 저장소도 함께 비우고, 3.6 뒤에 [olive-ledger.md](olive-ledger.md) 3절 5~6번으로 실행 세대를 맞춘다. **봇 DB에는 전에 정지를 푼 기록이 남아 있어, 맞추기 전에는 답이 모두 사라지고 경보도 없다.** 9번으로 장부 PVC까지 지웠다가 다시 켤 때도 같다.

세대와 판 이름은 9번을 했는지와 상관없이 바꾼다. 다시 켤 때는 `cluster.olive.pki.generations`·`activeGeneration`을 이 클러스터에서 쓴 적 없는 번호로 하고, `approved_secrets`의 발급 기관 Secret 이름도 그 세대로 맞춘다([rotate.md](rotate.md) 3i). 자격 판 이름도 새로 짓는다(4절).

**함정: 8번에서 남긴 옛 발급 기관 Certificate가 있으면 다시 켠 뒤의 `check`·`check-secrets`가 19로 멈춘다.** 렌더에 없는 세대이기 때문이다. 다시 켜기 전에 [rotate.md](rotate.md) 3i의 폐기 조건(쓰는 절차 조건 3·8)과 관리자 승인을 확인하고 옛 세대를 정리한다. 19를 피하려고 옛 세대 번호를 다시 쓰거나 Secret부터 지우지 않는다. Certificate가 남은 채 Secret을 지우면 cert-manager가 같은 이름으로 새 키를 낼 수 있다.

**미확인(켜 본 적 없음):** 운영·VM 어디서도 이 차례로 끝까지 꺼 보지 않았다. 링크를 끈 봇에서 4번의 풀기가 실제로 `풀림`(0)으로 끝나는지(봇 코드로는 그렇다), 6번 목록에 지우지 않는 리소스가 남는 모양, cert-manager가 Certificate를 지울 때 그 Secret을 남기는지(저장소 값에 `enableCertificateOwnerRef` 설정이 없어 기본값으로 본다), approver-policy가 남긴 Deployment·webhook·CRD를 지우는 차례는 보지 않았다.

## 7. 묶인 작업자 자리 보고 풀기

경보 `OliveWorkerSlotStuck`, `OliveWorkerDetached`, `OliveWorkerWatchMissing`(`platform/observability/stack/vmalert/rules/olive-worker.yaml`)이 왔을 때 본다. 작성, 리뷰, 격리 읽기의 경보는 같은 파일의 `OliveRoleSlotStuck`, `OliveRoleDetached`, `OliveRoleWatchMissing`이고 글에 역할이 적혀 있다. **그때는 이 절의 `olive-diagnosis`를 그 역할의 네임스페이스(`olive-author`, `olive-reviewer`, `olive-reader`)로 바꿔 읽는다.** 작업자 자리는 하나라, 실행 하나가 쥔 채 멈추면 다음 작업이 역할과 상관없이 시작되지 않는다. 대화는 이 자리를 쓰지 않는다. **결과 버리기는 되돌릴 수 없다.** 명령은 지금 셸의 kubectl 문맥으로 가므로 문맥부터 확인한다. 이 절의 명령은 시험 클러스터에서도 같다.

1. **먼저 본다(읽기):** 아래는 자리를 쥔 실행마다 상태, 기다린 시간, 다음 행동을 보이고 장부에 쓰지 않는다. `--apply`를 빼면 대상 파드와 실행할 명령만 보인다.

   ```bash
   kubectl config current-context
   homelab olive release --apply
   ```

2. **다음 행동을 따른다.** 결과를 버리는 것은 출력이 `다음: 결과를 기다리거나 결과를 버린다`인 실행(종료는 확인됐고 결과를 기다림)에만 한다. 다른 실행에 쓰면 CLI가 쓰지 않고 64로 끝난다. `기다린다`면 그대로 두고, 파드 교체나 저장소 비움이 나오면 출력의 절차를 그대로 한다. **닫으면 늦게 온 결과를 잃는다(되돌릴 수 없음).** 종료를 확인하지 못한 실행은 실행기가 다시 붙어 종료를 알리면 스스로 풀릴 수 있다. **그래서 작업자 파드를 바꾸기 전에 실행기가 붙어 있는지부터 본다.** 연결 여부를 모르면 파드를 바꾸지도 닫지도 않는다.

   **`homelab olive watch --apply`로는 단계 변화와 종료만 본다.** 실행기가 다시 붙었는지는 그 화면에 나오지 않는다. 다시 붙어 아직 돌고 있어도 줄은 그대로일 수 있으므로, 그대로인 것을 돌아오지 않은 것으로 읽지 않는다. 연결은 아래 로그로 본다(읽기, 진단 실행기의 예. 다른 역할이면 그 실행기의 네임스페이스로 바꾼다).

   ```bash
   logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"; grep ' worker_executors ' <<<"$logs" | tail -1
   logs="$(kubectl -n olive-diagnosis logs deploy/executor -c executor)"; grep '감독 소켓: ' <<<"$logs" | tail -5
   ```

   - **붙어 있음:** `worker_executors` 마지막 줄의 `missing=`에 그 실행기가 없고, 실행기 로그의 마지막 `감독 소켓:` 줄이 `synced`다. 실행이 아직 돌 수 있으니 파드를 바꾸지 않고 종료를 기다린다. 기한이 지나도 끝나지 않으면 실행기 로그에서 까닭부터 찾는다.
   - **붙어 있지 않음:** `missing=`에 그 실행기가 있고, 실행기 로그의 마지막 `감독 소켓:` 줄이 `closed`, `connect_failed`, `retry_scheduled` 가운데 하나다(실행기 파드가 아예 없으면 `missing=`만 본다). 1분 뒤 두 명령을 다시 돌려도 같을 때만 1번 출력의 절차로 간다.
   - **다시 붙는 중(모름):** 마지막 줄이 `connecting`이나 `connected`다. 앞 시도의 실패가 위에 남아 있어도 새 연결이 맞춤을 기다리는 중일 수 있다. 파드를 바꾸거나 닫지 않고, `synced`나 실패가 나온 뒤 둘 다 다시 본다.
   - **모름:** 둘이 엇갈리거나 줄이 없다. 감독은 이 줄을 복원이 끝난 뒤 한 번, 그 뒤에는 바뀔 때만 적는다. 닫지 않고 아래 "끊김과 줄 없음"을 본다.

   실행이 끝나면 watch에 완료, 취소됨, 실패 같은 까닭이 나온다. 감독이 실행 목록(`runs`)을 모르는 이미지이거나 까닭을 정하지 못했으면 `까닭 모름`이다. 이 말만 보고 완료로 치지 않는다.
3. **결과를 버린다 [쓰기]:** 실행 ID는 1번 출력의 것을 그대로 쓴다.

   ```bash
   homelab olive release <실행 ID> --abandon-result <사유> --apply
   ```

   | 사유 | 뜻 |
   |---|---|
   | `no_answer` | 실행기가 답하지 않는다 |
   | `not_known` | 실행기가 그 실행을 모른다고 답했다 |
   | `unstorable` | 결과가 왔지만 감독이 보관하지 못한다 |

   장부는 사유가 맞는지 확인하지 못한다. 감독 로그(`kubectl -n olive-control logs deploy/supervisor`)의 `result_check_alert` 줄(오래 기다림 `result_wait_overdue`, 결과 충돌 `digest_conflict`)과 실행기 로그를 보고 고른다.
4. **확인:** 1번을 다시 돌려 `작업자 자리 사용 가능: 예`를 본다. 종료 코드 1에 `결과 모름`이면 장부에 적혔을 수 있으니 다시 쓰기 전에 1번부터 한다. 묶임 경보는 다음 상태 줄(약 1분) 뒤에 풀리고, Telegram의 해소 글은 더 늦게 온다.

**하지 말 것**

- **곧 답이 올 실행이나, 결과가 있는데 보관만 못 한 실행의 결과를 서둘러 버리지 않는다.** 그 결과를 잃는다. `unstorable`이면 디스크와 결과 폴더부터 본다.
- **자리를 풀려고 감독 파드나 장부를 지우지 않는다.** 재시작해도 자리는 그대로이고, 감독이 새로 뜨면 진행 중 대화가 끊긴다(D-274).
- **경보를 멈추려고 정지를 걸지 않는다.** 정지 중에는 이 경보들이 조용할 뿐 자리는 풀리지 않는다. 묶임의 문턱(진단과 격리 읽기 30분, 리뷰 40분, 작성 60분)보다 오래 정지했다 풀면 첫 상태 줄의 나이에 정지 시간이 들어 있다. 3분 안에 풀리지 않으면 묶임이 운다.

**끊김과 줄 없음**

- **`OliveWorkerDetached`, `OliveRoleDetached`:** 실행기 파드는 준비됐는데 감독에 붙지 못했거나 정책이 다르다. 감독 로그의 `worker_executors` 줄(`missing`, `policyMismatch`)과 `kubectl -n olive-diagnosis logs deploy/executor -c executor`를 본다.
- **`OliveWorkerWatchMissing`, `OliveRoleWatchMissing`:** 감독은 떠 있는데 상태 줄이 지표가 되지 않는다. 그동안 위의 두 경보는 울지 못하므로 1번으로 직접 본다. 감독 로그에 `worker_watch` 줄이 있으면 vector나 VictoriaLogs가 밀린 것이고(120초 넘게 묵은 줄은 지표가 되지 않는다), 없으면 감독 이미지가 이 줄을 내기 전 판이거나, 등록표에 그 역할의 활성 줄이 없거나, 감독이 복원을 마치지 못했거나, 감독이 다시 뜬 뒤 호스트 시계가 자리를 쥔 시각보다 뒤인 것이다. 마지막 경우 감독은 자리의 나이를 몰라 줄을 내지 않는다. 호스트에서 `timedatectl`로 시각과 동기화를 보고, 시계가 맞으면 줄이 다시 나온다.
- **켜고 끄는 중의 `OliveRoleWatchMissing`은 예상한 것이다.** 실행기를 띄우고 10분 안에 등록과 감독 재시작을 마치지 못하거나, 끄면서 등록 줄을 먼저 빼고 실행기를 15분쯤 더 두면 운다. 등록을 마치거나 실행기가 0이 되면 풀린다.

## 8. 지표나 로그 저장소가 OOM으로 다시 떴을 때

진단이 켜진 뒤 경보 `OOMKilled`의 대상이 `observability/vmsingle-0`이나 `observability/victorialogs-0`이면 본다. **올리브를 먼저 정지하고, 그때의 질의를 본 뒤에 다시 켠다.** 진단의 질의가 까닭일 수 있어서다. 관측 중계가 질의에 상한을 두지만(`docs/plans/2026-11-13-olive/diagnosis.md` 3.3) 다 막지는 못한다: 로컬 시험에서 상한 안의 지표 질의 하나가 vmsingle을 OOM으로 끝냈다(메모리 한도를 운영의 최고 사용량만큼 줄인 시험이고, 운영에서는 미확인).

**무엇으로 아나.** 시간은 2026-12-25에 로컬에서 운영과 같은 이미지와 경보 규칙을 띄우고 저장소를 강제로 끝내 잰 것이다. 운영에서는 파드가 뜨는 시간이 더 든다(추론).

- **한 번 죽고 곧 다시 뜨면:** `OOMKilled`가 약 1분 30초~2분 뒤 Telegram과 봇으로 온다.
- **vmsingle이 계속 죽어 있으면 homelab의 새 경보는 하나도 나가지 않는다.** vmalert가 모든 식을 vmsingle에 묻기 때문이다. 그때는 외부 생존 감시(healthchecks.io)의 down 알림이 약 10분 뒤에 온다(계산으로 9분 30초~11분 30초). 그 글에는 까닭이 없다.
- **VictoriaLogs가 계속 죽어 있으면:** `TargetDown`이 6분쯤 뒤에 온다.
- **함정: "해소됨"은 나았다는 뜻이 아니다.** vmsingle이 약 4분 넘게 죽어 있으면 울리던 경보가 거짓으로 풀린다. 되풀이해 죽는 동안에도 `OOMKilled`가 풀렸다.
- **울리지 않는 경우:** vmsingle이 11분 멈췄다가 돌아왔을 때 `OOMKilled`는 오지 않았다. 9분 남짓~11분 멈춤이면 외부 감시까지 조용할 수 있다(계산). 앞의 `OOMKilled`가 풀리기 전에 또 죽어도 새 글이 없다. 진단의 답에 지표나 로그를 "보지 못했다"가 있으면 1번으로 직접 본다.

1. **저장소를 본다(읽기):** 파드마다 재시작 수, 마지막 종료 까닭, 그 시각(UTC)이 나온다. 다시 뜬 적이 없으면 뒤의 둘은 빈칸이다.

   ```bash
   kubectl config current-context
   kubectl -n observability get pod vmsingle-0 victorialogs-0 -o jsonpath='{range .items[*]}{.metadata.name} {.status.containerStatuses[0].restartCount} {.status.containerStatuses[0].lastState.terminated.reason} {.status.containerStatuses[0].lastState.terminated.finishedAt}{"\n"}{end}'
   ```

2. **정지한다 [쓰기]:** 5절 첫머리의 블록을 돌려 `운영 정지 끝`을 본다(`sandbox`가 함께 잠기는 함정도 같은 절). vmauth와 관측 중계는 정지 대상(`platform/olive/targets.yaml`)이 아니라 아래 로그가 남는다.
3. **그때의 질의를 본다(읽기):** 원문은 vmauth 파드의 로그에만 있다. **vmauth 파드가 바뀌면 `kubectl logs`로 볼 수 없으므로(추론) 다시 켜기 전에 본다.** 죽은 지 두 시간이 넘었으면 `--since`를 늘린다.

   ```bash
   logs="$(kubectl -n observability logs deploy/vmauth --timestamps --since=2h)"; grep 'failed: ' <<<"$logs" | tail -20
   logs="$(kubectl -n olive-observation logs deploy/observation-relay --since=2h)"; grep -E '"status":50[0-9]' <<<"$logs" | tail -20
   ```

   - **1번의 시각과 맞는 `failed: EOF` 줄이 답하던 중에 끊긴 질의다.** `connection refused`는 대개 저장소가 이미 죽은 뒤에 온 질의다. 질의는 `requestURI`의 `query=` 뒤에 퍼센트 인코딩으로 있고, 길면 가운데가 잘린다.
   - Grafana의 질의와 진단의 질의가 섞여 있다. 둘째 명령이 내는 중계 기록에는 질의가 없다. 그 시각(`at`)과 길(`resource`, `metrics/query` 같은 이름)이 맞는 vmauth 줄이 진단의 것이다.
   - **두 저장소의 로그와 Grafana에서는 찾지 않는다.** 저장소는 자기를 끝낸 질의를 적지 못하고, vector가 VictoriaLogs로 모으는 줄에서는 질의가 지워진다.
   - **함정: 질의에는 질문에서 온 글이 섞일 수 있다.** 이슈나 PR에 원문을 붙이지 않는다.
4. **질의가 보이지 않을 때:** 중계가 5초에 먼저 끊은 질의는 vmauth에 남지 않는다. 그때 중계의 기록은 504(`upstream_timeout`)다. 진단이 돌지 않던 때라면 다른 까닭의 OOM이다. 까닭을 모르면 정지한 채 관리자에게 알린다.
5. **다시 켠다 [쓰기]:** 질의를 봤고 1번의 재시작 수가 더 늘지 않을 때만 5절의 풀기와 켜기를 한다. **그 켜기는 진단 실행기도 다시 띄운다.** 3번에서 찾은 질의가 진단의 것이면 진단을 빼고 켠다: `homelab olive start --only supervisor --apply` 다음에 `homelab olive start --only session --apply`. 대화는 되고 진단은 배정되지 않는다. 15분 뒤 `OliveDownWhileEnabled`가 `olive-diagnosis`로 우는데, 진단을 다시 켜거나 끄는 PR이 들어갈 때까지 계속된다.

**미확인:** 1번과 3번의 명령은 시험 클러스터에서 한 번 돌렸다. 1번의 출력은 맞았고, 3번은 걸리는 줄이 없어 끊긴 질의가 실제로 어떻게 보이는지는 보지 못했다. 운영에서는 돌리지 않았다. 시간을 잰 것은 강제 종료이고, 실제 OOM 때의 경보 시각은 보지 않았다. 중계의 기록과 진단의 답은 올리브 코드로만 확인했다.

## 9. 현관 봇 스위치 켜고 끄기: 입력의 판과 앞 대화

`cluster.olive.frontInputVersion`(입력의 판)과 `cluster.olive.frontHistory`(앞 대화 붙이기)를 바꿀 때 본다. **켤 때는 이미지가 먼저, 끌 때는 스위치가 먼저다.** 순서를 어기면 대화가 길어야 168시간 멈추거나, "취소"가 다른 부탁을 거둔다. 값의 뜻은 `platform/root/values-prod.yaml`의 주석에 있다. 시험 클러스터에서도 순서는 같고 kubectl 문맥만 다르다. 이 절에서 "대화"는 채널 하나나 스레드 하나다. **"잊어 줘"(`cluster.olive.frontForget`)와 그 꼴을 알려 주는 본체의 안내(`cluster.olive.forgetBodyTools`)는 9.1과 9.2에, "이 대화 다시 봐 줘"(`cluster.olive.frontReread`)는 9.3에, 의견 버튼과 지우기 확인 버튼(`cluster.olive.frontFeedback`, `frontEraseAsk`, `askForgetBodyTools`)은 9.4에 있다.**

| 스위치 | 켜기 전에 떠 있어야 하는 이미지 | 끈 뒤에도 남는 것 |
|---|---|---|
| `frontInputVersion: 2` | 이 스위치가 든 봇, 판 2를 받는 감독(`image.digest`)과 본체(`session.body.image.digest`) **둘 다** | 이미 저장한 판 2 입력. 판을 1로 바꿔도 판 2 그대로 나간다 |
| `frontHistory: true` | 이 스위치가 든 봇, 앞 대화 기록을 읽는 본체 | 앞말이 붙은 입력. 받은 때가 과거로 당겨져 있다 |

**켜기**

1. 위 표의 이미지가 **실제로 떠 있는 파드**에 있는지 본다(읽기). Deployment만 보면 파드가 0개여도 새 digest가 나온다. **CI는 이미지가 판 2를 받는지 보지 않는다.** 감독이 모르는 판의 입력은 버려지지 않고 대기열 맨 앞에 남아, 취소하거나 만료될 때까지 뒤 입력까지 막는다.

   ```bash
   kubectl config current-context
   for ns in app-homelab-bot olive-control olive-session; do
     kubectl -n "$ns" get pods -o jsonpath='{range .items[*]}{.metadata.name} ready=[{.status.containerStatuses[*].ready}]{range .spec.containers[*]} {.name}={.image}{end}{"\n"}{end}'
   done
   ```

   - **성공 모양:** 봇, 감독, 세션 파드가 모두 `ready`에 `true`뿐이고 digest가 Git과 같다. 봇은 `apps/homelab-bot/image.yaml`, 감독과 세션의 `control`은 `platform/olive/values.yaml`의 `image.digest`, 세션의 `body`는 `session.body.image.digest`다. 시험 클러스터는 `cluster.olive.imageDigests`를 채웠으면 그 값이다.
   - **감독이나 세션 파드가 0개면** 아직 확인한 것이 아니다. 올리브를 정지한 클러스터가 그렇다. 그 파드가 처음 뜬 뒤, 확인 말을 보내기 전에 같은 명령으로 다시 본다. 감독과 인사하지 않은 봇은 새 입력을 저장하지 않으므로, 정지한 동안 판 2 입력이 쌓이지는 않는다.
2. 값을 바꾸는 PR을 병합한다 [PR]. 바뀌는 것은 Application `olive`와 ConfigMap `olive-link-env`뿐이고, 봇은 아직 옛 값으로 돈다.
3. ConfigMap에 새 값이 들어간 것을 본 **뒤에** 봇 파드를 다시 띄운다 [쓰기]. 먼저 띄우면 옛 값을 읽는다. 봇이 다시 뜨는 동안 Discord 응답이 끊긴다.

   ```bash
   kubectl config current-context
   kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='판=[{.data.FRONT_INPUT_VERSION}] 앞말=[{.data.FRONT_HISTORY}]{"\n"}'
   ```

   ```bash
   kubectl -n app-homelab-bot rollout restart deploy/homelab-bot
   kubectl -n app-homelab-bot rollout status deploy/homelab-bot --timeout=5m
   ```

4. 봇 로그를 본다(읽기). **아래 줄이 모두 있기 전에는 확인 말을 보내지 않는다.** 봇 파드가 Ready여도 Discord와 원문 보관소는 아직 준비되지 않았을 수 있고, 그때 보낸 말은 접수되지 않는다.

   ```bash
   logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'front_input_version|front_history_mode|gateway_ready|front_raw_ready|olive_link_handshake|config_invalid' <<<"$logs"
   ```

   - 켠 스위치마다 한 줄: `front_input_version`(`version` 2), `front_history_mode`(`mode` on).
   - `gateway_ready`: Discord에 연결됐다.
   - `front_raw_ready`의 마지막 줄이 `ready: true`: 원문 보관소가 준비됐다.
   - `olive_link_handshake`의 `result`가 `agreed`: 감독과 인사를 마쳤다. 올리브를 정지한 클러스터에서는 나오지 않는다. 그때는 여기서 멈추고, 올리브를 켠 뒤 이 줄부터 이어서 본다.

5. 대화 채널에서 **봇을 멘션해** 확인 말을 하나 보낸다. 멘션이 없으면 봇이 무시한다. 다른 데서 쓰지 않은 낱말을 하나 넣는다(6번에서 묻는다). 예: `확인하는 말이야. 이번 확인 낱말은 파란 주전자야. 짧게 답해 줘.` **접수 표시는 답이 아니다.** 봇의 반응과 글을 이렇게 가른다.

   | 봇의 반응이나 글 | 뜻 | 할 일 |
   |---|---|---|
   | 확인 말에 👀, 또는 `부탁을 받았어요.` | **접수 표시.** 봇이 입력을 저장했다. 글은 봇이 👀를 달지 못했거나 달기 전에 부탁이 끝났을 때만 대신 나간다(아래 "접수 글이 나오면"). 감독은 그 뒤에 원문을 검사하므로 판 2가 통했다는 뜻이 아니다 | 답을 기다린다 |
   | 확인 말에 맞는 글 | **모델의 답.** 판 2 입력이 감독과 본체를 지났다. 잠시 뒤 👀가 ✅로 바뀐다 | 6번으로 간다 |
   | `지금은 답하지 못했어요.`나 `지금은 답할 수 없어요.`로 시작 | **실패 안내.** 모델의 답이 아니다 | 글에 적힌 까닭을 본다. 판 2가 통했다고 보지 않는다 |
   | `지금은 부탁을 받을 수 없어요.`나 `올리브가 정지 중이라 …` | **접수되지 않았다** | **취소하지 않는다.** 4번의 줄을 다시 본다 |
   | 1분이 지나도 반응도 글도 없음 | **접수가 불명확하다** | **더 보내지 않고 취소도 하지 않는다.** 끄기 1번을 한다 |

   **접수 글이 나오면** 봇이 👀를 달지 못했거나, 달기 전에 부탁이 답 없이 끝난 것이다. 봇의 `/metrics` 에서 `homelab_bot_front_ack_fallback_total` 의 `reason` 을 본다.

   - `forbidden`: 그 채널에서 봇에 Add Reactions와 Read Message History 권한을 준다. 접수와 답은 그대로 된다.
   - `unauthorized`: 반응 요청이 401을 받았다. 봇이 다시 뜰 때까지 접수를 글로 알린다. 답까지 나가지 않으면 봇 토큰을 본다.
   - `ended`: **답은 오지 않는다.** 감독이 바로 거절했거나 만료됐다. 봇 로그의 `olive_link_input_settled` 에서 `outcome` 을 본다.

   접수 표시 뒤에 답이 없으면 감독 로그를 본다. `source_rejected`는 감독이 원문을 거절했다는 뜻이다. 그 줄에는 어느 입력인지가 없다.

   ```bash
   logs="$(kubectl -n olive-control logs deploy/supervisor --since=10m)"; grep -w session_input <<<"$logs" | tail -20
   ```

   - **취소는 두 가지가 모두 맞을 때만 한다: 확인 말에 달린 👀(또는 답장으로 온 `부탁을 받았어요.`)를 봤고, 확인 말을 보낸 순간부터 지금까지 같은 대화에 다른 부탁을 보내지 않았다.** 그 대화에서 봇을 멘션해 `취소`라고 하고 끄기 1번을 한다.
   - **함정: "취소"는 그 대화에서 접수된 마지막 부탁을 거둔다.** 확인 말이 접수되지 않았으면 그 앞의 실제 부탁이, 접수 표시가 늦게 온 사이에 다른 부탁을 했으면 그 부탁이 거둬진다.
   - 둘 중 하나라도 아니거나 불확실하면 `source_rejected`가 보여도 취소하지 않고 끄기 1번만 한다. 막힌 말은 만료될 때까지(길어야 168시간) 남는다.

6. 앞 대화를 켰으면 **세션이 실제로 바뀐 것을 본 뒤** 둘째 확인 말을 보낸다. 첫 확인 말로는 알 수 없다: 같은 세션이면 올리브가 원래 기억한다. 세션은 매일 04:00(Asia/Seoul)이 지나면 바뀌지만, **시각이 지난 것은 바뀌었다는 증거가 아니다.**

   ```bash
   logs="$(kubectl -n olive-control logs deploy/supervisor --timestamps)"; grep -E 'session_beat.*kind=(stopped|sent)' <<<"$logs" | tail -5
   logs="$(kubectl -n olive-session logs deploy/session -c control --timestamps)"; grep '첫 idle' <<<"$logs" | tail -1
   ```

   - **바뀐 모양:** 첫 확인 말보다 늦은 시각에 감독의 `kind=stopped`와 `kind=sent`, 제어의 `본체의 첫 idle을 봤다`가 있다.
   - 그 뒤 **같은 채널의 첫 부탁으로** 봇을 멘션해 묻는다: `지난번 확인 낱말이 뭐였지?` 낱말을 이 말에 적지 않는다. 첫 확인 말에서 5일(120시간)이 지나기 전에 한다.
   - **성공 모양:** 답에 그 낱말이 있고, 봇 로그의 `front_history`가 `result` `attached`, `pairs` 1 이상이다. 둘 다여야 한다.

   ```bash
   logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -w front_history <<<"$logs"
   ```

   | `front_history` | 뜻 |
   |---|---|
   | 줄이 없음, `pairs` 0 | 붙일 수 있는 앞말이 없었다. 취소했거나 지운 말, 비밀로 보이는 말은 세지 않는다 |
   | `continued` | 앞말을 골라 붙이던 앞 판의 봇에서만 나온다. 같은 세션이 이어진다고 보고 붙이지 않은 것이고, 이어받기를 확인한 것이 아니다 |
   | `unread`, `reason` `empty_page` | Discord에서 **읽을 것이 0건**이었다. 봇에 지난 메시지를 읽을 권한(Read Message History)이 없어도, 그 앞의 글이 모두 지워졌어도 나온다. 권한은 Discord에서 따로 본다. 새 말은 `(앞 대화를 읽지 못함)` 한 줄이 붙어 그대로 간다 |

**끄기와 되돌리기**

1. **먼저 스위치만 끈다 [PR].** `frontInputVersion: 1`, `frontHistory: false`로 되돌리고(`frontReread`(9.3)나 시험 클러스터의 `frontHistoryReplies`를 켰으면 같은 PR에서 `false`로 둔다. 하나라도 켜져 있으면 렌더가 멈춘다) 켜기 3번처럼 봇 파드를 다시 띄운다. **값만 내리면 떠 있는 봇은 계속 판 2 입력을 만든다.** 4번의 두 줄(`front_input_version`, `front_history_mode`)이 이제 없어야 한다. 이미지는 그대로 둔다. 스위치 탓의 문제는 대개 여기서 끝난다.
2. **올리브를 판 2를 모르는 이미지로 되돌리려면** 끄기 전에 받은 입력이 모두 처리, 취소, 만료된 뒤에 한다. 남은 판 2 입력만 골라 보여 주는 명령은 없다. 확실한 길은 1번에서 봇이 다시 뜬 때부터 168시간을 기다리는 것이다. 세션이 한 번 바뀐 것은 근거가 아니다: 처리하지 않은 입력은 새 세션으로 넘어간다. 되돌리는 PR의 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다.
3. **봇을 앞 대화 스위치가 없던 이미지로 되돌리려면** 역시 1번 뒤 168시간(7일)을 기다린다. 옛 봇은 "취소"의 대상을 받은 때의 차례로 고르는데, 앞말이 붙은 입력은 그때가 당겨져 있어 마지막 부탁이 아니라 그 앞의 부탁을 거둘 수 있다. 기다릴 수 없으면 **각 채널과 스레드에서 새 부탁이 접수되기(👀나 `부탁을 받았어요.`) 전에는 "취소"를 쓰지 않는다.** `살아 있어?` 같은 조회는 부탁으로 접수되지 않아 취소의 대상을 바꾸지 못한다.

**함정: 1번을 건너뛰고 올리브부터 되돌리지 않는다.** 봇이 판 2 입력을 계속 만들어 새 말까지 모두 막힌다.

**해 본 것:** 운영에서 `frontInputVersion: 2`와 `frontHistory: true`를 2026-12-27에 켰다(homelab #1771. 봇이 08:19:47에 다시 떴고, 새 세션의 첫 말에 앞말이 붙는 것을 봤다). **미확인:** 끄기와 되돌리기는 어느 클러스터에서도 해 보지 않았다. 봇과 올리브의 코드로 확인한 순서다.

### 9.1 "잊어 줘"(`frontForget`) 켜기

`cluster.olive.frontForget: true` 면 관리자가 **잊을 말에 답장으로** 봇을 멘션하고 `잊어 줘` 라고 쓸 때 봇이 그 말을 잊는다. 그 말의 사본이 앞말로 붙은 뒤의 말도 통째로 잊는다(보통 여섯이고, 사이에 취소한 말이 있으면 더 늘며 정해진 상한은 없다. 몇 개인지는 잊은 뒤의 글이 알린다). 그 뒤로 그 말을 쓰지 않고, 두 원문 폴더에서 지운 뒤 한 번 더 알린다.

**본체의 안내는 값이 따로다.** `cluster.olive.forgetBodyTools: true` 면 본체가 "지워 줘"라는 말에 위의 꼴을 안내한다(본체 init의 인자 `forget`). 꺼져 있으면 지울 수 없다고만 답한다. 본체는 어느 쪽이든 스스로 지우지 못한다. 렌더가 요구하는 것은 `session` 뿐이다. **`frontForget` 이 꺼진 채 켜면 안내대로 보낸 글이 지워지지 않는데, 렌더와 CI는 막지 않는다.** 그래서 켤 때는 봇이, 끌 때는 본체가 먼저다.

- **지운 원문은 되돌릴 수 없다.**
- **지금 대화에 들어간 말을 잊으면 모든 채널의 대화가 새로 시작된다.** 그때 만들던 답은 오지 않는다. 그 말을 앞말로 붙인 뒤의 말만 지금 대화에 있어도 같다. 지난 대화에만 있던 말이면 대화는 이어진다.
- **진단 메모 보관(12절의 `memoKeep`)을 켰으면, 그 말이 든 세션의 진단 메모가 다른 채널 것까지 모두 지워진다.** 세션 하나가 모든 채널의 말을 함께 받고, 보통 하루 교체(04:00)까지 하루치다. 함께 잊힌 말이 다른 날의 세션에 있으면 그날의 메모도 지워진다. 메모는 30일을 두므로 오래된 말을 잊어도 그렇다. 켤 때 관리자에게 알린다.
- **진단이 도는 말은 "취소"를 먼저 한다.** 먼저 잊으면 봇이 그 말을 취소할 부탁으로 찾지 못해, 도는 진단을 "취소"로 멈출 수 없다.
- **운영에서 켜는 것은 관리자가 승인한다.** 시험 클러스터에서 먼저 켠다.

**켜기 전 조건.** 렌더와 CI가 보는 것은 값의 꼴과 `frontDoor`(본체의 안내는 `session`)뿐이다. 아래는 사람이 보고, 하나라도 모르면 켜지 않는다.

1. **감독과 세션 실행기가 둘 다 olive #246을 담은 판으로 뜬 뒤 168시간이 지났다.** 먼저 켜면 앞 판이 다른 세션의 것으로 적은 말이 남아 있어, 그 말을 잊을 때 상관없는 답까지 닫힌다. 켜려는 클러스터에서 두 파드가 뜬 시각을 읽고 **늦은 쪽부터** 센다.

   ```bash
   kubectl config current-context; date -u +%FT%TZ
   for ns in olive-control olive-session; do
     kubectl -n "$ns" get pods -o jsonpath='{range .items[*]}{.metadata.name} 뜬 시각={.status.startTime}{range .spec.containers[*]} {.name}={.image}{end}{"\n"}{end}'
   done
   ```

   - 볼 이미지는 감독 파드의 `supervisor` 와 세션 파드의 `control` 이다. 그 digest가 olive의 어느 커밋인지는 digest를 올린 PR에서 보고, 그 커밋이 #246을 담았는지 확인한다. **조상인지가 아니라 코드로 본다**(olive에서 `git cat-file -e <커밋>:src/supervisor/dispatch/session-source.ts` 가 0). 되돌림용으로 지은 이미지는 #246의 자손이어도 그 코드를 뺀 것일 수 있다.
   - **파드가 그 뒤에 다시 떠서 시각이 늦어졌으면** 앞서 읽어 적어 둔 시각을 쓴다. 그동안 어느 쪽도 #246 앞 판으로 되돌린 적이 없을 때만이다. 한쪽이라도 되돌렸다가 다시 올렸거나, 적어 둔 것이 없으면 지금 파드가 뜬 시각부터 센다.
   - **파드가 0개면** 확인한 것이 아니다.
   - **시험 클러스터는 이 조건을 건너뛰어도 된다.** 잘못 닫혀도 잃을 답이 없다. 시험 클러스터에서 통과한 것을 운영의 168시간을 줄이는 근거로 쓰지 않는다.
2. **떠 있는 봇이 "잊어 줘"를 받는 판이다.** `apps/homelab-bot/image.yaml` 의 `revision` 커밋에서 homelab-bot의 `src/config.ts` 가 `FRONT_FORGET` 을 읽는지 보고, 위 "켜기" 1번의 명령으로 그 digest의 봇이 떠 있는지 본다. 앞 판은 이 키를 말없이 지나친다.
   - **그 커밋이 homelab-bot #228도 담아야 한다.** 그 앞의 판은 보관 기한(168시간)이 지난 말을 잊은 것으로 적지 않는다. 글은 Discord에 남아 있어, 옛 글을 다시 읽는 기능을 켜면 잊으라고 한 말이 되살아난다.
3. **작성(`author`)을 켰으면 떠 있는 감독이 olive #313을 담은 판이다.** 앞 판이면 켜지 않는다. 보는 법과 까닭은 [olive-author.md](olive-author.md) 1.3절에 있다. 운영에는 2026-12-29 01:20:58에 담은 판이 올라갔지만(homelab #1909), 그 뒤에 되돌렸을 수 있으니 켤 때 다시 본다. **담은 판이어도 관리자에게 직접 묻고, 그 절의 "함께 알린다"에 적은 것을 알린다.** 잊기를 켜 둔 클러스터에서 작성을 켤 때와 둘을 켠 채 이미지를 되돌릴 때도 그 절을 따른다.
4. **떠 있는 본체가 인자 `forget` 을 아는 판이다.** 떠 있는 본체의 커밋에서 olive의 `src/body/config.ts` 의 `bodySettingsFromArgv` 가 그 인자를 받는지 본다. digest와 커밋을 견주는 법은 1번과 같고, 볼 컨테이너는 세션 파드의 `body` 다. 앞 판은 81로 끝나 세션이 서지 않는다. 앞 판이면 12.1의 1번처럼 olive와 본체 이미지를 새 세션 판과 함께 먼저 올린다 [PR].

**켜기**

**봇이 먼저이고, 본체는 바로 이어서 켠다.** PR은 둘로 나눈다. 봇만 켜 둔 동안에는 봇이 지울 수 있는 말에도 본체가 지울 수 없다고만 답한다.

1. `frontForget: true` 로 바꾸는 PR을 병합한다 [PR]. 바뀌는 것은 위 "켜기" 2번과 같고, 봇은 아직 옛 값으로 돈다.
2. 첫 명령이 `잊기=[on]` 을 낸 **뒤에** 위 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다 [쓰기]. 그다음 둘째 명령으로 로그를 본다.

   ```bash
   kubectl config current-context
   kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='잊기=[{.data.FRONT_FORGET}]{"\n"}'
   ```

   ```bash
   logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'front_forget_|config_invalid' <<<"$logs"
   ```

   - **성공 모양:** `front_forget_mode` 가 `mode` on이고 `front_forget_reapplied` 의 `left` 가 0이다. 위 "켜기" 4번의 줄도 모두 있어야 한다.
   - `front_forget_mode` 가 없으면 봇이 앞 판이거나 옛 값으로 떴다.
   - **`config_invalid` 가 있으면 봇이 뜨지 않는다.** 원문 폴더나 삭제 원장의 값이 빠진 것이다. `problems` 를 적고 9.2로 끈다.
   - `front_forget_reapplied` 가 없으면 삭제 원장이 아직 열리지 않은 것이다. 그동안과 `front_forget_reapply_failed` 가 있을 때는 확인 말을 보내지 않는다. 풀리지 않으면 9.2로 끈다.
3. **2번의 성공 모양을 본 뒤 바로 이어서** `forgetBodyTools: true` 로 바꾸고 세션 판(`session.profileRevision`)을 쓴 적 없는 새 이름으로 올린다 [PR]. 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. 시험 클러스터만 켤 때 판을 적는 자리와 병합 직전의 확인은 5절 "세션 파드만 바꾸는 PR 병합하기"에 있다. 본체 `command` 의 맨 끝이 `forget` 이다(`askForgetBodyTools`(9.4)를 켰으면 그 자리가 `ask-forget` 이고, `learnBodyTools`(12.5)를 켰으면 그 뒤에 `learn` 이, `authorChangeNotesBody` 를 켰으면 맨 끝에 `change-notes` 가 더 있다).

   ```bash
   kubectl config current-context
   kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
   ```

**켠 뒤 볼 것.** 확인 말 하나로 끝까지 본다. **원문 파일의 이름과 내용은 출력하지 않고 수만 센다.** 그동안 다른 말을 보내지 않는다.

1. 위 "켜기" 5번처럼 다른 데서 쓰지 않은 낱말을 넣은 확인 말을 보내고 답을 받는다. 그다음 수를 잰다.

   ```bash
   kubectl config current-context
   kubectl -n app-homelab-bot exec deploy/homelab-bot -c app -- node -e '
     const fs = require("fs");
     for (const k of ["FRONT_RAW_DIR", "FRONT_RAW_COPY_DIR"]) console.log(k, fs.readdirSync(process.env[k]).filter((n) => /^[0-9a-f-]{36}$/.test(n)).length);
     fetch("http://127.0.0.1:8080/metrics").then((r) => r.text()).then((t) => console.log(t.match(/^homelab_bot_front_forget_pending .*$/m)?.[0] ?? "남은 부탁: 아직 세지 않음"));'
   ```

2. **그 확인 말에 답장으로** 봇을 멘션해 `잊어 줘` 라고 쓴다. `지금부터 안 써요.` 로 시작하는 글이 오고, 다 지우면 `이 봇이 보관하던 원문과 사본은 다 지웠어요.` 로 시작하는 글이 온다. `이미 잊은 말이에요.` 는 앞서 잊은 말에 다시 부탁한 것이다. 그 밖의 글이면 잊은 것이 아니다. 글에 적힌 대로 한다.
3. **파일이 사라졌는지:** 같은 명령을 다시 돌린다. 두 폴더의 수가 **똑같이 1씩** 줄고 `homelab_bot_front_forget_pending` 이 0이면 통과다. 첫 글이 사본도 함께 잊는다고 했으면 그 수만큼 더 준다. 값이 없는 것은 0이 아니다. 잠시 뒤 다시 본다. 한 시간마다 도는 정리가 겹치면 더 줄 수 있으니, 봇 로그 `front_forget_erased` 의 `done` 과 견준다.
4. **새 대화가 모르는지:** 감독 로그에서 세션이 바뀐 것을 본 뒤, 같은 채널에서 봇을 멘션해 `지난번 확인 낱말이 뭐였지?` 라고 묻는다. **낱말을 이 말에 적지 않는다.** **모델의 답이 왔고**(위 "켜기" 5번 표) 거기에 그 낱말이 없으면 통과다. 답하지 못했다는 안내이거나 답이 없으면 확인한 것이 아니다.

   ```bash
   logs="$(kubectl -n olive-control logs deploy/supervisor --timestamps)"; grep -E 'session_beat.*(input_forgotten|kind=sent)' <<<"$logs" | tail -5
   logs="$(kubectl -n olive-session logs deploy/session -c control --timestamps)"; grep '첫 idle' <<<"$logs" | tail -1
   ```

   - **바뀐 모양:** `잊어 줘` 보다 늦은 시각에 `input_forgotten` 이 든 줄, `kind=sent`, `본체의 첫 idle을 봤다` 가 차례로 있다.
5. **본체의 안내:** 지울 말을 하나 보내 답을 받은 뒤, **답장이 아닌 새 글로** 봇을 멘션해 `방금 한 말 지워 줘` 라고 쓴다. 지울 수 없다고 밝히고, 지울 말에 답장으로 `잊어 줘` 라고만 보내라는 안내가 오면 통과다. 지웠다거나 잊었다고 답하면 9.2로 끄고 관리자에게 알린다.
6. **진단 메모(메모를 보관하는 클러스터만):** 새 세션이 열린 뒤 다른 진단이 없을 때 한다. 같은 세션의 다른 메모까지 지워지기 때문이다. 작은 진단 하나를 부탁해 답을 받고, 감독 로그에 `memo_keep` 의 `outcome=kept` 가 나오면 다른 말을 하기 전에 그 부탁에 답장으로 `잊어 줘` 라고 쓴다. `store_sweep` 의 `sweep=memos` 줄에 `deleted=1` 이 나오면 파일까지 지워진 것이다. 보통 몇 분 안이고, 감독이 한 시간 넘게 꺼져 있다 떴으면 한 시간쯤 늦다. 읽히지 않게 닫는 것은 바로다.

   ```bash
   logs="$(kubectl -n olive-control logs deploy/supervisor --timestamps)"; grep -E 'memo_keep |store_sweep .*sweep=memos' <<<"$logs" | tail -5
   ```

**남은 부탁이 0으로 돌아오지 않으면** 봇 로그 `front_forget_failed` 의 까닭(디스크, 원장)을 본다. 그 줄이 없으면 감독의 답을 기다리는 것이다. 봇은 스스로 다시 한다. **까닭이 `ledger:fenced` 면 기다려도 풀리지 않는다.** 데이터베이스가 다시 뜬 뒤에 생기고, 5분 뒤 `HomelabBotLedgerFailed` 가 운다. 봇 파드를 다시 띄우면 이어서 지운다. **두 폴더의 파일을 손으로 지우지 않는다.** 까닭을 적어 관리자에게 알린다.

**경보 `HomelabBotFrontForgetStuck` 이 오면** 남은 부탁이 한 시간 넘게 0이 되지 않은 것이다. 차례로 본다.

1. **까닭(읽기):** `kubectl -n app-homelab-bot logs deploy/homelab-bot --since=1h --timestamps | grep -E 'front_forget(_tick)?_failed' | tail -5`. 까닭은 `front_forget_failed` 의 `failures` 에 있다. `front_forget_tick_failed` 는 봇이 데이터베이스를 읽지 못한 것이다.
2. **`ledger:fenced` 면** 위 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다 [쓰기]. 다른 까닭이면 그 디스크나 원장을 고친다. 그 뒤에는 봇이 스스로 이어서 지운다. **파일은 손으로 지우지 않는다.**
3. **줄이 없으면** 감독이 떠 있고 봇과 이어져 있는지 본다. 올리브를 일부러 정지해 둔 동안에도 울 수 있고, 다시 켜면 이어서 끝난다.
4. **풀린 뒤 확인:** 위 "켠 뒤 볼 것" 1번의 명령에서 `homelab_bot_front_forget_pending` 이 0이고, Discord에 다 지웠다는 글이 왔는지 본다. 지표가 사라져도 경보는 풀리므로 해소만 보고 끝났다고 하지 않는다.

### 9.2 "잊어 줘" 끄기와 되돌리기

1. **남은 부탁이 0인지 먼저 본다(읽기).** 9.1 "켠 뒤 볼 것" 1번의 명령이다. 끄면 지우기와 끝 알림이 멈춘다. 남은 채 껐으면 그 원문은 받은 지 7일이 될 때 정리가 지운다. **감독이 정지해 있으면 0이 되지 않을 수 있다**(감독의 확인을 기다린다). 그때는 봇 로그의 마지막 `front_forget_erased` 에서 `left` 가 0이고 그 뒤에 `front_forget_failed` 가 없는지 본다. 그러면 원문은 다 지운 것이다.
2. **본체의 안내 [PR]:** `forgetBodyTools: false` 와 새 세션 판. `askForgetBodyTools`(9.4)를 켰으면 같은 PR에서 `false` 로 둔다. 켠 채면 렌더가 멈춘다. 판을 적는 자리와 병합 직전의 확인은 5절에 있다. 켠 적이 없으면 건너뛴다.
3. **봇 [PR] [쓰기]:** 1번을 다시 본 뒤 `frontForget: false` 로 바꾸고(`frontReread`(9.3)나 `frontEraseAsk`(9.4)를 켰으면 같은 PR에서 `false` 로 둔다. 켠 채면 렌더가 멈춘다), 9.1 "켜기" 2번의 첫 명령이 `잊기=[]` 를 낸 뒤 봇 파드를 다시 띄운다 [쓰기]. 새 파드의 로그에 `gateway_ready` 는 있고 `front_forget_mode` 는 없어야 한다. `front_forget_mode` 는 뜰 때 한 번만 찍히므로, 다시 띄우지 않은 파드에서 안 보인다고 꺼진 것이 아니다.

- **2번과 3번은 한 PR에 넣어도 된다.** 그러면 세션은 병합으로 다시 뜨고, 봇은 3번대로 손으로 다시 띄운다.
- **급하면 3번만 한다.** 남은 부탁이 0이 아니어도 끌 수 있고, 그때 남는 것은 1번에 있다. 렌더가 받고 세션은 다시 뜨지 않는다. **그동안 본체는 지우는 꼴을 여전히 안내하지만 그대로 보내도 지워지지 않는다.** 그렇게 온 `잊어 줘` 에는 본체가 지우지 못했다고 답한다. 2번을 곧 한다.
- **본체 이미지를 되돌릴 때는 12.2의 "본체 이미지를 되돌리기 전에"가 먼저다.** 앞 판의 본체는 인자 `forget` 을 몰라 81로 끝나고 세션이 서지 않는다.
- **꺼도 남는 것:** 이미 적힌 잊은 말은 계속 막히고, 감독에도 알린다. 잊기를 취소하는 길은 없다. 끈 뒤의 `잊어 줘` 는 보통 말로 올리브에게 간다.
- **현관(`frontDoor`)을 끌 때도 1번을 먼저 한다.** 현관이 꺼지면 7일 정리도 돌지 않는다(5절 "봇이나 대화를 7일 넘게 꺼 둘 때").
- **감독이나 세션 실행기를 olive #246 앞 판으로 되돌리려면 먼저 끈다.** 다시 올린 뒤에는 168시간을 처음부터 센다.
- **경고: 한 번이라도 잊은 뒤에는 봇을 잊기 기록을 모르는 이미지로 되돌리지 않는다.** 그 기록(봇 DB의 `front_input_forgets` 표)을 읽지 않는 판이다. 스위치를 꺼도 막지 못한다. 되돌려야 하면 이 표를 읽는 판까지만 간다.

**그래도 그 앞까지 되돌리면 "잊어 줘"라고 한 말을 잊지 않은 것처럼 다룬다.** 관리자는 이런 일을 겪는다.

- 잊은 말의 답이 뒤늦게 이어서 올라오거나, `한 번 더 말해 주세요` 같은 안내가 달린다.
- 같은 대화의 새 부탁에 그 말이 앞말로 붙어 올리브에게 갈 수 있다. "지금 뭐 하고 있어?"에도 기다리는 부탁으로 센다.
- 취소까지 한 말은 다시 나오지 않는다. 보통의 답과 취소는 그대로 된다.
- 새 봇을 다시 올리면 남은 잊기를 이어서 처리한다. **되돌린 동안 새 부탁에 붙은 사본은 잊은 것으로 적히지 않는다.** 그 부탁에 답장으로 다시 `잊어 줘` 라고 해야 한다.

**미확인:** 새 대화가 잊은 낱말을 모르는지(9.1 "켠 뒤 볼 것" 4번)는 보지 못했다. 시험 클러스터는 가짜 자격이라 모델이 답하지 않는다. 켜기, 잊기, 끄기, 그리고 잊기 기록을 읽는 앞 판으로 갔다 오기는 시험 클러스터에서 보았다. 그 기록을 모르는 판으로 되돌린 동안의 일은 대역 Discord와 감독을 붙인 시험으로만 보았다. 본체의 안내(`forgetBodyTools`)는 2026-12-30에 시험 클러스터에서 진단 메모 보관과 함께 켜, 세션이 서는 것과 잊은 말의 원문이 지워지는 것까지 봤다. 모델이 안내를 그대로 말하는지와 메모가 실제로 닫히는 것은 클러스터에서 보지 않았다.

### 9.3 "이 대화 다시 봐 줘"(`frontReread`) 켜고 끄기

`cluster.olive.frontReread: true` 면 관리자가 **지난 말에 답장으로** 봇을 멘션하고 `이 대화 다시 봐 줘` 라고 쓸 때, 봇이 Discord에서 그 대화를 다시 읽어 올리브에 넘긴다. 읽는 범위와 빼는 말은 homelab-bot의 `docs/ai-bot/ARCHITECTURE.md` "지난 대화를 다시 읽기"가 정한다.

**끌 때는 `frontReread` 를 먼저 또는 함께 끈다. `frontForget` 이나 `frontHistory` 만 끄면 봇이 뜨지 않는다.** 그런 값은 root 렌더가 먼저 멈춘다(`cluster-check.yaml`).

**켜기 전 조건.** 렌더와 CI가 보는 것은 값의 꼴과 `frontDoor`, `frontHistory`, `frontForget` 이 켜졌는지뿐이다. 아래는 사람이 본다.

1. **떠 있는 봇이 이 스위치를 아는 판이다.** 9.1 "켜기 전 조건" 2번처럼 보되 `src/config.ts` 가 `FRONT_REREAD` 를 읽는지 본다. 앞 판은 이 키를 말없이 지나친다.
2. **"잊어 줘"를 먼저 켜서 9.1을 끝까지 마쳤다.** `FRONT_FORGET` 이 꺼진 동안 한 `잊어 줘` 는 기록에 없어 **그 말은 다시 읽힌다.** 그런 말이 있으면 이 스위치를 켜기 전에 그 말마다 다시 `잊어 줘` 라고 하고, **`지금부터 안 써요.` 로 시작하는 글이나 `이미 잊은 말이에요.` 가 온 것을 본다.** 다른 글이 오거나 답이 없으면 적히지 않은 것이니 켜지 않는다.
3. **올리브와 말하는 채널마다 봇에 "메시지 기록 보기"(Read Message History) 권한이 있다.** Discord에서 본다.
4. **운영에서 켜는 것은 관리자가 승인했다.** 시험 클러스터에서 먼저 켠다.

**승인을 받을 때 관리자에게 알릴 것**

- 올리브의 옛 답은 넣지 않는다. 올리브는 그때 자기가 뭐라고 답했는지 모른다.
- 비밀로 보이는 말과 지운 말은 빼고, 뺀 것이 있다고 알린다.
- **다시 읽은 옛 말의 사본은 부탁한 때부터 168시간 더 남는다.** 옛 말이 만료된 뒤에 읽어도 새 입력의 원문에 함께 담긴다. 그 옛 말을 `잊어 줘` 하면 사본이 든 입력도 함께 잊는다.
- **봇 DB를 취소하기 전으로 되돌리면 취소한 말도 다시 읽힌다.** 취소는 그 DB에만 있다.

**켜기**

1. `frontReread: true` 로 바꾸는 PR을 병합한다 [PR]. 봇은 아직 옛 값으로 돈다.
2. 첫 명령이 `다시 읽기=[on] 잊기=[on] 앞말=[on]` 을 낸 **뒤에** 위 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다 [쓰기]. 그다음 둘째 명령으로 로그를 본다.

   ```bash
   kubectl config current-context
   kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='다시 읽기=[{.data.FRONT_REREAD}] 잊기=[{.data.FRONT_FORGET}] 앞말=[{.data.FRONT_HISTORY}]{"\n"}'
   ```

   ```bash
   logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'front_reread_mode|gateway_ready|config_invalid' <<<"$logs"
   ```

   - **성공 모양:** `front_reread_mode` 가 `mode` on이고 `gateway_ready` 가 있다. 9절 "켜기" 4번과 9.1 "켜기" 2번의 줄도 모두 있어야 한다.
   - `front_reread_mode` 가 없으면 봇이 앞 판이거나 옛 값으로 떴다.
   - **`config_invalid` 가 있으면 봇이 뜨지 않는다.** `problems` 를 적고 아래 "끄기"를 한다.

**켠 뒤 볼 것.** 다른 데서 쓰지 않은 낱말을 넣은 확인 말을 새로 보내 답을 받고(9.1에서 잊은 말은 쓰지 않는다), 9절 "켜기" 6번처럼 **세션이 바뀐 것을 본 뒤** 그 말에 답장으로 봇을 멘션해 `이 대화 다시 봐 줘. 확인 낱말이 뭐였지?` 라고 쓴다. 같은 세션이면 올리브가 원래 기억한다. 낱말을 이 말에 적지 않는다. 그동안 다른 말을 보내지 않는다. **대화의 글은 기록에 옮겨 적지 않고** 로그의 `result` 와 수만 본다.

```bash
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -w front_reread <<<"$logs"
```

- **성공 모양:** 부탁한 뒤의 줄이 하나이고 `result` 가 `read`, `count` 가 1 이상이며, **모델의 답에 그 낱말이 있다.** 셋 다여야 한다. `read` 는 읽었다는 뜻이지 올리브가 받았다는 뜻이 아니다: 지난 글을 넘기지 못했다는 안내가 오면 부탁만 처리된 것이라 통과가 아니다. `missing` 이 true면 뺀 말이 있고, `cut` 이 true면 길어서 앞의 말을 뺐다.
- `forbidden`: 위 3번의 권한을 본다.
- `unavailable`: `reason` 을 적고 잠시 뒤 다시 말한다.
- `empty` 나 `none`: 읽을 수 있는 말이 없는 글을 골랐다. 다른 확인 말로 다시 한다.
- **줄이 없으면** 읽지 않은 것이다. 답장이 아니었거나, 말의 꼴이 달라 보통 부탁으로 갔거나, 부탁을 받을 수 없는 때였다.

**끄기**

1. `frontReread: false` 로 바꾸는 PR을 병합한다 [PR]. `frontForget` 이나 `frontHistory` 도 끌 것이면 같은 PR에 넣는다. `frontForget` 도 끌 때는 9.2의 1·2번을 먼저 하고, `frontReread` 와 `frontEraseAsk` 중 켜진 값은 `frontForget` 과 같은 PR에서 모두 끈다. 급하면 9.2의 급한 끄기를 따른다.
2. "켜기" 2번의 첫 명령이 `다시 읽기=[]` 를 낸 뒤 봇 파드를 다시 띄운다 [쓰기]. 새 파드의 로그에 `gateway_ready` 는 있고 `front_reread_mode` 는 없어야 한다.

끈 뒤의 `이 대화 다시 봐 줘` 는 보통 부탁으로 올리브에게 간다. 이미 접수한 부탁은 그대로 처리된다.

**시험 클러스터에서 본 것(2026-12-30, 모델 자격은 가짜):** 켜기 1번과 2번이 위의 성공 모양대로 됐다. 답장이 아니면 읽지 않고 안내만 했고, 옛 말에 답장하면 그 말과 앞의 여섯 말을 읽었다(`count` 7, `cut` true). 잊은 말에 답장하면 그 말을 빼고(`count` 6, `missing` true) 뺐다고 알렸고, 잊은 낱말은 원문 폴더 둘과 삭제 원장과 봇 DB 어디에도 다시 생기지 않았다.

**미확인:** 진짜 모델이 다시 읽은 글로 바르게 답하는지, 그 글 속의 옛 부탁을 새 부탁으로 여기지 않는지(막는 것은 지시문이다. 초안 PR만은 관리자의 지금 말에 PR 부탁이 없으면 감독이 거절한다), "끄기".

### 9.4 의견 버튼과 지우기 확인 버튼 켜고 끄기

켜면 봇의 글에 버튼이 붙는다. 의견 버튼은 맡긴 일의 결과에 "도움됐어"와 "아쉬웠어"를 달고, 지우기 확인은 "지워 줘"라는 말에 확인 글을 띄워 "지워줘"를 눌렀을 때만 지운다. **켜는 것은 단계마다 관리자에게 따로 여쭌 뒤에만 한다.** 시험 클러스터에서 먼저 켠다.

**경고: "지워줘"를 눌러 지운 원문은 되돌릴 수 없다.** 함께 지워지는 것과 대화가 새로 시작되는 것은 9.1의 "잊어 줘"와 같다.

| 값(`cluster.olive`) | 켜면 | 켜는 조건 |
|---|---|---|
| `frontFeedback: true` | 봇이 결과가 담긴 답과 PR 글에 의견 버튼을 단다(봇 env `FRONT_FEEDBACK`) | `frontDoor` |
| `frontEraseAsk: true` | 봇이 지우기 확인 글을 띄우고 누름을 받는다(봇 env `FRONT_ERASE_ASK`) | `frontForget` |
| `askForgetBodyTools: true` | 본체가 지우는 꼴을 안내하는 대신 확인 글을 부탁한다(본체 init의 인자 `forget` 이 `ask-forget` 으로 바뀐다) | `forgetBodyTools` |

값은 따옴표 없는 `true` 와 `false` 만 받는다. 조건이 어긋나면 렌더가 멈추고, 오류 글이 함께 끌 값을 말한다. 의견 버튼은 나머지 둘과 상관없이 혼자 켜고 끌 수 있다.

**`frontEraseAsk` 없이 `askForgetBodyTools` 만 켠 것은 렌더와 CI가 막지 않는다.** 봇만 급히 끄는 모양이기 때문이다. 그동안 봇은 부탁을 거절하고, 본체는 답장으로 지우는 꼴을 안내한다.

**켜기 전에 볼 것.** 렌더와 CI는 아래를 보지 않는다. 하나라도 모르면 켜지 않는다.

- **Discord 앱 설정의 Interactions Endpoint URL이 비어 있다.** 차 있으면 누름이 봇에 오지 않는다. 관리자가 화면에서 본다.
- **봇 이미지:** 떠 있는 봇의 커밋에 이관 042가 있고, `src/config.ts` 가 켤 env를 읽으며, 그 기능의 코드까지 있다(의견은 `src/front-feedback.ts`, 지우기 확인은 `src/front-erase-asks.ts`). env를 읽지만 켠 버튼의 처리기가 연결되지 않은 판은 `publisher_start_failed` 에 `on has no handler in this image` 를 남기고 뜨지 않는다. env를 모르는 판은 그 키를 말없이 지나쳐 버튼만 나오지 않는다. 커밋과 digest를 견주는 법은 9.1 "켜기 전 조건" 2번과 같다.
- **올리브 이미지(`askForgetBodyTools` 를 켤 때만):** 떠 있는 본체의 커밋에서 `src/body/config.ts` 의 `bodySettingsFromArgv` 가 `ask-forget` 을 받는다. **`forget` 만 아는 본체는 81로 끝나 세션이 서지 않는다.** 감독과 세션 실행기도 같은 커밋이어야 한다.
- **"잊어 줘"(지우기 확인을 켤 때만):** `frontForget` 과 `forgetBodyTools` 가 켜져 있고 9.1의 "켠 뒤 볼 것"을 끝까지 지났다.
- **시험 클러스터에서 의견 버튼을 눌러 답의 본문이 남는 것을 봤다**(운영에서 켤 때). 본문이 사라지면 켜지 않는다.

**켜기.** 봇 이미지, 올리브 이미지, 스위치 차례다. 단계마다 PR을 나누고, 그 단계를 끄는 PR을 먼저 만들어 둔다(5절 "기능을 켜는 PR과 끄는 PR").

1. **봇 이미지 [PR]:** 스위치는 모두 끈 채 올린다. 봇 로그에 `gateway_ready` 가 있고 버튼이 달린 글은 없다.
2. **올리브 이미지 [PR]:** 스위치는 끈 채 새 세션 판과 함께 올린다. 의견 버튼만 켤 것이면 건너뛴다.
3. **의견 버튼 [PR] [쓰기]:** `frontFeedback: true`. 아래 첫 명령이 `의견=[on]` 을 낸 **뒤에** 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다. 둘째 명령에 `gateway_ready` 가 있고 `config_invalid` 가 없어야 한다.
4. **지우기 확인의 봇 [PR] [쓰기]:** `frontEraseAsk: true`. `확인=[on] 잊기=[on]` 을 본 뒤에 3번처럼 봇 파드를 다시 띄운다.
5. **지우기 확인의 본체 [PR]:** 4번을 본 뒤 바로 이어서 `askForgetBodyTools: true` 로 바꾸고 세션 판(`session.profileRevision`)을 쓴 적 없는 새 이름으로 올린다. 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. 세션이 다시 뜨므로 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. 셋째 명령의 본체 `command` 에 `forget` 이 없고 그 자리에 `ask-forget` 이 있다. 4번과 5번은 한 PR에 넣어도 된다.

```bash
kubectl config current-context
kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='의견=[{.data.FRONT_FEEDBACK}] 확인=[{.data.FRONT_ERASE_ASK}] 잊기=[{.data.FRONT_FORGET}]{"\n"}'
```

```bash
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'gateway_ready|config_invalid|publisher_start_failed' <<<"$logs"
```

```bash
kubectl config current-context
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**켠 뒤 볼 것: 의견 버튼(3번 뒤)**

1. **다는 답:** 작은 진단 하나를 맡긴다. 시작 알림에는 버튼이 없고, 결과가 담긴 답의 마지막 쪽에만 둘이 있다. 인사 같은 보통 답에는 없다. 시작 알림 없이 끝난 일에도 달리지 않는다(시작 알림의 목적은 13절). 결과가 담긴 답에도 늘 없으면 봇의 런타임 정책에서 내부 표식이 버튼의 이름(`src/front-buttons.ts`)과 겹치는지 본다. 겹치면 봇은 버튼만 빼고 답을 보내며 기록은 남기지 않는다.
2. **"도움됐어":** 누르면 버튼 자리가 `고마워요` 로 바뀐다. **답의 본문은 그대로 남아야 한다.** 사라지면 바로 끈다.
3. **"아쉬웠어":** 다른 결과에서 누르면 어떤 점이 아쉬웠는지 묻는 글이 하나 온다. 그 글에 답장하면 올리브가 받는다.
4. **세기:** 봇 지표 `homelab_bot_front_feedback_total` 의 `verdict` 가 `good` 과 `bad` 에서 1씩 는다. 같은 버튼을 다시 눌러도 늘지 않는다.

**켠 뒤 볼 것: 지우기 확인(5번 뒤).** 지워도 되는 확인 말만 쓴다. 두 경우 모두 채널에서는 봇을 멘션한다. 확인 글이 뜬 뒤 버튼을 누르기 직전에 9.1 "켠 뒤 볼 것" 1번의 명령으로 두 폴더의 수를 재고, 그 수를 기준으로 비교한다.

1. **그냥 두기:** 확인 말을 보내 답을 받은 뒤 답장이 아닌 새 글로 `방금 한 말 지워 줘` 라고 한다. 그 확인 말에 답장으로 확인 글이 하나 오고 버튼이 둘 있다. 올리브의 다른 답은 없다. "그냥 둘래"를 누르면 `그대로 뒀어요.` 로 바뀌고, 9.1 "켠 뒤 볼 것" 1번의 원문 수는 그대로다.
2. **지우기:** 새 확인 말로 다시 해 "지워줘"를 누른다. `이 말을 지우기로 했어요.` 로 바뀌고, 뒤이어 다 지웠다는 글이 온다. 9.1 "켠 뒤 볼 것" 3번대로 원문 수가 줄고 남은 부탁이 0인지 본다. **확인 글이 가리킨 말과 다른 말이 지워졌으면 바로 끈다.**
3. **답장 "잊어 줘":** 버튼 없이 지금처럼 바로 지운다.
4. **누르지 않기:** 확인 글을 한 시간 넘게 두면 `시간이 지나 그대로 뒀어요.` 로 바뀌고 버튼이 사라진다.
5. **화면에서 지운 말(시험 클러스터에서만):** 확인 말을 Discord에서 지운 직후 새 글로 `방금 한 말 지워 줘` 라고 한다. 버튼이 달린 확인 글은 오지 않고 `지울 말을 화면에서 찾지 못해 그대로 뒀어요.` 가 한 번 온다. `확인 글을 띄우지 못해 그대로 뒀어요.` 가 오면 지운 것은 없지만 Discord의 오류 꼴이 코드와 다른 것이다. **답장 표시가 없는 확인 글이 오면 누르지 말고 끈다.**

Discord에 실패가 떠도 이미 처리됐을 수 있다. 봇 로그의 `front_button_unanswered` 와 확인 글, 지우기 완료 알림을 본다. 버튼이 남아 있고 같은 선택을 원하면 같은 버튼을 한 번 더 누른다. 결과를 확인할 수 없으면 끄고 관리자에게 알린다.

**끄기.** 지우기 확인은 본체가 먼저이고 봇이 나중이다. 의견 버튼은 언제든 따로 끈다.

1. **본체 [PR]:** `askForgetBodyTools: false` 와 새 세션 판. 병합 직전에 5절의 같은 확인을 한다. 본체 `command` 의 그 자리가 `forget` 으로 돌아온다.
2. **지우기 확인의 봇 [PR] [쓰기]:** `frontEraseAsk: false`. `확인=[]` 을 본 뒤 봇 파드를 다시 띄운다.
3. **의견 버튼 [PR] [쓰기]:** `frontFeedback: false`. `의견=[]` 을 본 뒤 봇 파드를 다시 띄운다.

- **꺼도 남는 것:** 이미 나간 버튼은 눌러도 아무 일이 없고, 한 시간이 지나도 사라지지 않는다. 버튼을 단 채 Discord의 429로 미룬 답은 끈 뒤에도 버튼이 달린 채 나간다. 이미 "지워줘"를 누른 말은 `frontForget` 이 켜져 있는 동안 이어서 지운다.
- `frontForget` 도 끌 때는 9.2의 1·2번을 먼저 하고, `frontReread` 와 `frontEraseAsk` 중 켜진 값은 `frontForget` 과 같은 PR에서 모두 끈다. 급하면 9.2의 급한 끄기를 따른다. `forgetBodyTools` 를 끄려면 `askForgetBodyTools: false` 를 같은 PR에 넣는다. 빠뜨리면 렌더가 멈춘다.

**급할 때**

- **올리브가 엉뚱한 때에 확인 글을 부탁하면 본체만 끈다.** 위 1번이다. 봇은 다시 뜨지 않고, 이미 뜬 확인 글의 버튼은 그대로 듣는다.
- **버튼이 엉뚱한 말을 지우거나 봇이 잘못하면 봇만 끈다.** 위 2번이다. 세션은 다시 뜨지 않는다. 그동안 본체는 답장으로 지우는 꼴을 안내한다. 1번을 곧 한다.

**이미지를 되돌리기 전에 먼저 끈다.**

- **봇을 앞 판으로:** `askForgetBodyTools`, `frontEraseAsk`, `frontFeedback` 을 위 "끄기" 차례로 모두 끈다. 처리기만 빠진 판은 기동을 거절하고, env도 모르는 판은 다음에 새 판을 올릴 때 승인 없이 다시 켜질 수 있다. **확인 글을 한 번이라도 띄운 뒤에는** 앞 판이 그 기록을 꼴이 틀린 것으로 읽어, 감독이 그 일을 다시 물을 때 답하지 못한다. 한 번이라도 지운 뒤라면 9.2의 마지막 경고도 따른다.
- **올리브를 앞 판으로:** `askForgetBodyTools` 를 먼저 끈다. 켠 채 되돌리면 본체가 81로 끝나 세션이 서지 않는다. 12.2의 "본체 이미지를 되돌리기 전에"도 한다.

**미확인:** 어느 클러스터에서도 켜 보지 않았다. 차트의 렌더, 올리브와 봇의 코드로만 적었다. 켜기 전에 떠 있는 봇의 코드와 이 절의 글·지표 이름을 견주고, 다르면 이 절을 먼저 고친다.

## 10. 세션이 까닭 모르게 멈췄을 때

**경보 `OliveSessionStalled`가 왔을 때**(`platform/observability/stack/vmalert/rules/olive-session.yaml`): 본체가 멈췄는데 턴의 끝을 알리는 보고가 없어 제어가 까닭을 모른다. 말한 사람은 답을 받지 못했거나, 답할 수 없다는 글만 받았을 수 있다. 까닭을 아는 실패는 이 경보를 울리지 않는다(로그인과 계정은 4절의 `OliveModelAuthFailed`).

- **확인(읽기):** 시각을 맞춰 두 컨테이너를 함께 본다. 제어의 `경보:` 줄이 알림 글과 같은 멈춤이다.

  ```bash
  logs="$(kubectl -n olive-session logs deploy/session -c control --timestamps)"; grep -E '경보:|정상으로 끝난 턴|첫 idle|새 세션을 열기까지|답할 수 없다는 글' <<<"$logs" | tail -20
  logs="$(kubectl -n olive-session logs deploy/session -c body --timestamps)"; grep -E '턴이 오류로|턴을 놓아준다|알리지 못했다|모델 인증 확인|Claude' <<<"$logs" | tail -20
  ```

  | 알림 글 | 제어의 줄 | 세션 | 할 일 |
  |---|---|---|---|
  | 까닭 모르게 막혀 | `경보: 까닭을 모르는 blocked라 …` | **그대로 막혀 있다.** 온 말마다, 말이 없어도 20분쯤마다 같은 줄이 또 나온다 | 아래 "막혔을 때" |
  | 턴의 끝을 알리지 않은 채 멈춰 | `경보: 턴의 끝을 알리는 보고 없이 error라 …` 또는 `경보: 턴의 끝을 알리는 보고 없이 쉬는 상태라 …` | 제어가 끝내고 새로 연다 | `본체의 첫 idle을 봤다`가 그 뒤에 있는지 본다. `새 세션을 열기까지 N초 기다린다`가 있으면 그만큼 기다린다(길게는 한 시간) |

- **`쉬는 상태라`이면** 답은 이미 갔고 끝났다는 보고만 빠진 것일 수 있다. 본체의 바로 앞 줄(컨테이너가 다시 떴으면 VictoriaLogs의 `container="body"`)에 `끝은 알리지 않는다`나 `끝을 제어에 알리지 못했다`가 있으면 그것이다. 말마다 되풀이되면 본체가 보고를 내지 못하는 것이다: 새 세션을 여는 간격이 한 시간까지 늘고 그동안 온 말은 답할 수 없다는 글로 끝나므로, 아래 "새 세션에서도 또 멈추면"을 따른다.
- **제어의 줄이 보이지 않으면:** 세션을 새로 여는 길은 컨테이너를 모두 다시 띄운다. 위 명령에는 다시 뜬 뒤의 줄만 나온다. 멈춘 때의 줄은 Grafana의 VictoriaLogs에서 `{namespace="olive-session",container="control"} "경보:"`로 본다.
- **막혔을 때:** 본체의 터미널에 확인창이나 선택 메뉴가 열려 있을 수 있다. 무엇이 열렸는지는 로그에 나오지 않는다. **터미널에 글자를 넣어 풀지 않는다.** 사용 한도의 메뉴라면 유료 크레딧으로 바꾸는 선택지가 있다.
  1. 위 두 명령의 출력을 남긴다. 파드를 지우면 `kubectl logs`로는 볼 수 없다.
  2. 세션 파드를 새로 띄운다 [쓰기]: `kubectl -n olive-session delete pod -l app.kubernetes.io/component=session`. **앞 대화의 문맥은 사라진다.**
  3. 제어의 `본체의 첫 idle을 봤다`를 본다. 5분 안에 없으면 5절 "병합한 뒤 확인"의 실패 신호 표를 따른다.
- **새 세션에서도 또 멈추면** 구독의 사용 한도와 계정 상태를 보고, 최근에 본체 이미지나 Claude Code의 판을 바꿨으면 그 PR을 되돌린다(**그 뒤에 켠 본체의 인자가 있으면 12.2의 "본체 이미지를 되돌리기 전에"가 먼저다**. olive 이미지도 함께 되돌아가 감독이 다시 뜨면 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다). 까닭을 모르면 정지(5절)하고 관리자에게 알린다.
- **풀리는 때:** 올리브에 말을 걸어 턴이 정상으로 끝나면 풀린다. 답을 받지 못한 말은 다시 해야 한다. 제어의 `정상으로 끝난 턴의 보고를 받아들였다`가 마지막 `경보:` 줄보다 뒤에 있으면 이미 나은 것이다.
- **함정: 본체의 `턴을 놓아준다`는 나았다는 증거가 아니다.** 제어가 멈춤으로 보고 세션을 닫은 뒤에 와서 버린 늦은 성공에도 남는다. 경보도 이 줄로는 풀리지 않는다.
- **함정: 제어의 `세션 입력 …: inserted`는 넣었다는 증거가 아니다.** 넣지 않고 답할 수 없다는 글만 낸 말에도 같은 줄이 남는다.
- **함정: 해소 글이 고쳐졌다는 뜻이 아닐 수 있다.** 새 줄이 없으면 고치지 않아도 24시간 뒤에 풀린다.
- **함정: 멈춤을 푸는 줄이 없는 옛 올리브 이미지로 되돌리면** 정상 턴에도 경보가 풀리지 않는다. 마지막 `경보:` 줄에서 24시간이 지나야 풀린다. 되돌린 이미지의 제어 로그에 `정상으로 끝난 턴의 보고를 받아들였다`가 있는지 먼저 본다.
- **같은 멈춤은 한 번만 알린다.** 풀리지 않은 채 또 멈춰도 새 글이 없다. 종류가 바뀌면(끝을 알리지 않은 채 멈춘 뒤 새 세션이 막히면) 새 글이 온다. 같은 종류는 정상 턴 뒤 해소가 전달된 다음 다시 막히면 새 글이 온다. 정상 턴 뒤 몇 분 안에 다시 막히면 새 글이 없을 수 있다.

**남는 한계:** 로그 수집기(vector)가 줄을 잃으면 `OliveSessionStalled`가 늦거나 오지 않는다. 수집기는 한 시간 넘게 늦게 읽은 `경보:` 줄을 버리고, 줄을 읽은 뒤 지표가 수집되기 전에 다시 떠도 그 값은 사라진다.

- **막힘은 늦게라도 온다.** 막힌 동안 20분쯤마다 같은 줄이 다시 나와, 수집기가 살아난 뒤의 다음 줄이 울린다.
- **턴의 끝을 알리지 않은 채 멈춘 것은 놓칠 수 있다.** 그 줄은 멈춤마다 한 번뿐이다. 제어가 그 세션을 끝내고 새로 여니 새 세션이 답하면 남는 일은 없지만, 새 세션을 열기까지 길게는 한 시간 동안 온 말은 답할 수 없다는 글로 끝난다.
- **경보가 풀리는 것도 늦을 수 있다.** `정상으로 끝난 턴의 보고를 받아들였다`를 잃으면 다음 정상 턴까지(길게는 24시간) 계속 운다. 말을 한 번 더 걸면 풀린다.
- 수집기가 멈췄거나 다시 떴으면 경보가 없어도 위 "확인(읽기)"의 명령으로 제어의 `경보:` 줄을 직접 본다.

## 11. 구독 계정 더하기, 상태 적기, 떼기, 바꾸기

**계정을 더하고 상태를 적어도 쓰는 계정은 바뀌지 않는다.** 본체와 작업자의 배정은 그대로 고정 계정(`supervisor.account`)으로 돌고, 더한 계정은 관리 명령의 목록에 보이기만 한다. 계정 바꾸기(`cluster.olive.accountSwitching`)까지 켜야 본체의 새 대화와 진단이 고른 계정을 쓴다. **켜는 것은 관리자가 정한다**(11.4).

- **값의 자리:** `platform/root/values-<클러스터>.yaml` 의 `cluster.olive.extraAccounts`(별칭과 판), `accountOrders`(역할의 차례), `accountRecord`(적기), `accountSwitching`(바꾸기). 칸의 뜻과 멈추는 조합은 `platform/olive/values.yaml` 의 `supervisor.extraAccounts` 주석이다.
- **경고: 이 절의 값 PR은 모두 감독을 다시 띄워 진행 중 대화를 끊는다(D-274).** 5절 "세션 파드만 바꾸는 PR 병합하기"의 감독 줄처럼 도는 진단이 없을 때 병합하고, 병합한 뒤 확인은 4절 5번과 같다.

### 11.1 더하기

1. **감독 이미지를 먼저 본다.** `OLIVE_ACCOUNT_REGISTRY_FILE` 과 `OLIVE_ACCOUNT_REVISIONS` 를 읽는 판이어야 한다. 옛 판은 모르는 이름을 말없이 지나친다. 올리브 README의 감독 환경 표를 그 이미지의 커밋에서 본다.
2. **토큰 발급해 넣기 [Infisical] (관리자):** 토큰은 화면에 나오지 않고 `/bot-accounts/<새 별칭>/CLAUDE_CODE_OAUTH_TOKEN` 에 바로 들어간다. 폴더도 명령이 만든다. 발급할 계정으로 로그인한 브라우저를 먼저 열어 둔다.

   ```bash
   homelab olive token add <새 별칭> --rehearse --apply   # 담당이 먼저 하는 연습. 토큰이 생기지 않는다
   homelab olive token add <새 별칭>                      # 자리가 비었는지 본다
   homelab olive token add <새 별칭> --apply              # 발급하고 넣는다
   ```

   - 시험 클러스터의 자리면 `--cluster vm` 을 붙인다(연습에는 붙이지 않는다).
   - **"넣었습니다"가 나올 때까지 창을 닫지 않는다.** 그전에는 토큰이 그 창에만 있다. 넣지 못했다고 하면 다른 창에서 `infisical login` 을 한 뒤 Enter를 누른다. 같은 토큰으로 다시 넣는다.
   - **같은 별칭은 한 기기의 한 창에서만 한다.** 같은 기기의 다른 창은 사용자가 달라도 명령이 10으로 막지만, 다른 기기는 막지 못한다. `flock` 과 `/run/lock` 이 있는 Linux에서 한다.
   - **0이 아닌 코드로 끝나면 같은 명령을 바로 다시 하지 않는다.** 코드마다 할 일은 `cli/README.md` 의 `olive token add` 표를 본다. 20, 35, 37, 38, 40과 신호로 끊긴 129, 143은 쓰이지 않는 토큰이 남았을 수 있다.
   - **`--checked` 를 붙이면 앞 실행의 기록과 시각을 보여 주고 한 번 더 묻는다.** 그 자리에서 표를 새로 고쳐 그 뒤에 생긴 줄까지 정리했을 때만 `y` 를 친다. 다른 답이면 40으로 멈춘다.
   - 알려 준 만든 시각을 적어 둔다. 나중에 claude.ai 표에서 어느 줄이 이 토큰인지 가리는 근거다. **"시각을 Infisical에 적지 못했습니다"가 함께 나왔으면** 3번 전에 4절 2번의 발급 기록 블록만 돌린다.
3. **값 PR [PR]:** `extraAccounts` 에 별칭과 새 판 이름을, `accountOrders` 에 `orchestrator` 와 `diagnosis` 의 차례를 적는다. **2번보다 먼저 병합하지 않는다.** 비밀이 없으면 새 ExternalSecret이 Degraded가 되어 olive Application 전체가 멈추고 감독과 세션의 새 변경도 기다린다. 비밀을 넣으면 풀린다.
   - `isolated_reader` 의 차례에는 읽기의 중계가 쥔 계정(`reader.relay.account`) 하나만 적는다. 다르면 렌더가 멈춘다. **그 역할을 구독으로 받지 않는 감독 이미지(olive `762a3e6` 까지)에서는 적지 않는다.** 등록을 거절해 감독이 91로 뜨지 않는다. 렌더는 이것을 모른다.
4. **확인(읽기):** `kubectl -n olive-control get externalsecret` 에 `olive-account-<새 별칭>` 이 `SecretSynced` 이고, 새로 뜬 감독이 Running이다. `homelab olive account list --apply` 에 두 계정이 보인다. 감독이 91로 끝나면 로그의 `accountRegistry:<까닭>` 을 본다.

### 11.2 상태 적기

`accountRecord: true` 로 바꾼다 [PR]. 계정을 더하지 않아도 켤 수 있다. 감독 이미지가 `OLIVE_ACCOUNT_RECORD` 를 읽는 판이어야 하고, 옛 판이면 켜도 아무것도 적히지 않는다. 결과가 확정된 진단이 모델 때문에 실패하면 그 까닭(한도, 잠금)이 장부에 적혀 `homelab olive account list --apply` 에 보인다. 본체의 실패는 본체가 까닭을 보내지 않으면 적히지 않는다. 켜진 것은 감독 로그의 `account_recording` 줄로 본다. 끄면 새로 적지 않고, 적힌 상태는 남는다.

### 11.3 떼기

**볼륨은 그 계정으로 배정된 실행이 모두 끝난 뒤에 뗀다.** 먼저 떼면 시작을 기다리던 실행이 자격을 받지 못한다. 그래서 PR이 둘이다.

**계정 바꾸기가 켜져 있으면 11.4의 끄기부터 한다.** 켠 채 떼면 목록에 멀쩡한 계정이 남아 보여도 새 대화를 열지 못할 수 있다. 방금 바뀐 계정은 60분 동안 다시 저절로 바뀌지 않고, 직접 고른 계정이 없어지면 다른 계정에 남은 거절이 그 역할을 막기 때문이다. 끈 감독은 고정 계정만 쓴다. 고정 계정이 막혀 끌 수 없으면 떼기를 미루고 고정 계정부터 고친다. 다 뗀 뒤 11.4대로 다시 켠다.

1. **끄기 [PR]:** 그 계정의 줄에 `enabled: false` 를 더한다. 자격은 붙은 채 등록에서만 꺼진다.
2. **끝난 것 보기(읽기):** `homelab olive status --apply && homelab olive release --apply` 의 감독 줄에 `대기 0` 과 `작업자 자리 사용 가능: 예` 가 모두 나올 때까지 기다린다. 역할이나 계정을 가리지 않고 모두 비었다는 뜻이다.
3. **그 계정에 걸린 기다림 풀기 [쓰기]:** `homelab olive account list --apply` 에서 그 계정이 어느 역할을 기다리게 하고 있으면 `homelab olive account resume` 으로 먼저 푼다(`cli/README.md`). 등록에서 뺀 계정의 거절도 그 역할을 계속 기다리게 한다.
4. **떼기 [PR]:** `extraAccounts` 의 줄과 `accountOrders` 의 그 이름을 함께 지운다. 마지막 계정이면 `accountOrders` 도 `{}` 로 비운다. 하나만 지우면 렌더가 멈춘다. 더한 계정이 남는데 진단의 차례가 비면 그것도 멈추므로, 같은 PR에서 진단의 차례에 남는 계정을 적는다. ExternalSecret이 정리되면 Kubernetes Secret도 함께 지워진다.
5. **원본과 토큰 (관리자):** `kubectl -n olive-control get secret olive-account-<별칭>` 이 NotFound인 것을 본 뒤 Infisical의 값을 지우고 공급자 쪽에서 토큰을 철회한다. 그 별칭을 쓰는 중계가 있으면(`platform/olive/values.yaml` 의 `*.relay.account`) 지우지 않는다.

**토큰이 샜으면** 이 차례를 기다리지 않는다. 먼저 정지하고(5절) 철회한다.

### 11.4 계정 바꾸기 켜고 끄기

**켜는 것은 관리자가 정한다.** 켜면 대화가 다른 구독으로 넘어갈 수 있다.

- **본체:** 새 대화를 열 때 `accountOrders.orchestrator` 의 차례와 장부의 계정 상태로 고른다. 쓰던 계정이 자기 실패로 막히면 감독이 그 대화를 끝내고 다른 계정으로 새로 연다. **앞 대화의 문맥은 넘어가지 않는다.** 저절로 바뀌는 것은 60분에 한 번이다.
- **진단:** 다음 배정부터 `accountOrders.diagnosis` 의 차례로 고른다. 도는 진단은 그대로다.
- **작성과 리뷰:** 정해 둔 계정으로만 돌고 다른 계정으로 넘어가지 않는다. 그 계정이 막히면 부탁이 실패로 끝난다.
- **쓸 계정이 없으면** 관리자의 말마다 "지금은 답할 수 없어요."로 시작하는 안내가 하나 나간다. **안내한 말은 계정이 풀려도 처리하지 않으니 다시 보낸다.**

**켜기**

1. **앞 단계(읽기):** 11.1과 11.2가 끝나 `homelab olive account list --apply` 에 계정이 둘 이상 보이고 감독 로그에 `account_recording` 이 있다. **감독 이미지도 본다:** 아래에 그 이미지의 올리브 커밋을 넣어 다섯 줄이 모두 "있음"이어야 한다. 차례로 본체도 계정을 고르는 것, 쓸 계정이 없을 때의 안내, 막힌 대화를 끝내는 것, 역할마다 가르는 목록, 경보가 읽는 상태 줄이다. **하나라도 없으면 켜지 않는다.** 이 스위치를 아는 앞 판도 "계정 바꾸기가 켜졌다"는 로그를 내면서 본체는 바꾸지 않는다. 렌더는 이것을 모른다.

   ```bash
   # olive 체크아웃에서. REV는 감독 이미지의 org.opencontainers.image.revision
   for name in createSessionSelect createBlockedNotice sessionBlocked olive-accounts/v2 createAccountWatch; do
     if git grep -q -- "$name" "$REV" -- src; then echo "있음 $name"; else echo "없음 $name"; fi
   done
   ```
2. **추가 과금 (관리자):** `accountOrders.orchestrator` 에 적은 계정 **모두**에서 추가 과금(usage credits)이 꺼져 있는지 공급자의 화면에서 직접 본다. **하나라도 켜져 있거나 보지 못했으면 켜지 않는다.** 감독은 추가 과금이 켜진 구독을 가려내지 못해, 넘어간 계정이 한도 뒤에도 돈을 내며 돌 수 있다.
3. **남은 기록:** `homelab olive account list --apply` 의 역할 줄을 본다. 적기만 켠 동안에는 쓰이지 않던 기록이 켜자마자 쓰인다.
   - 본체나 진단에 `직접 고름` 이나 `직접 고른 …` 이 있으면 `homelab olive account auto main --apply`(진단은 `diagnosis`)로 지운다 [쓰기]. 그 선택이 필요하면 켠 뒤에 다시 고른다.
   - 본체나 진단이 `기다림` 이나 `멈춤` 이면 켜지 않는다. 켜면 그 역할이 시작하지 않는다. 잠금과 거절은 목록이 알려 주는 명령으로 풀고, 한도는 목록의 시각까지 기다린다.
   - **하나라도 지우거나 풀었으면 목록을 다시 낸다.** 직접 고른 계정은 그 역할의 거절을 가린다: 고른 것을 지우면 가려져 있던 `멈춤` 이 나온다. 새 목록에서 본체와 진단이 모두 다음 계정을 보여야 다음으로 간다.
   - **고정 계정이 막혀 있을 때 켜면** 본체의 계정이 마지막으로 바뀐 때부터 60분 동안 새 대화가 열리지 않을 수 있다. 직접 고른 것과, 껐다가 고정 계정으로 돌아온 것도 바뀐 것으로 센다. 목록은 이것을 보여 주지 않는다. 기다리지 않으려면 켠 뒤에 다음 계정을 직접 고른다: `homelab olive account use <별칭> main --apply` [쓰기]. 직접 고른 계정은 60분을 기다리지 않는다.
4. **직전 확인(읽기):** 5절 "세션 파드만 바꾸는 PR 병합하기"의 감독 줄대로 `대기 0`, `작업자 자리 사용 가능: 예`, 게시를 기다리는 답 0을 본다. 도는 진단과 기다리는 말이 없다는 뜻이다.
5. **값 PR [PR]:** 그 클러스터의 값 파일에서 `accountSwitching: true` 한 줄. 렌더가 멈추면 글에 까닭이 있다: 적기가 꺼짐, 더한 계정이 없음, 본체의 차례 맨 앞이 고정 계정이 아님, 진단의 차례에 켜진 계정이 없음, 읽기의 배정(`readerAssign`)을 켰는데 읽기의 차례(`isolated_reader`)에 켜진 계정이 없음.
6. **확인(읽기):** 병합한 뒤 확인(5절)에 더해 아래 둘을 본다.
   - 새로 뜬 감독의 로그에 `account_switching` 이 `mode=on` 으로 한 줄 있다. 감독이 91로 끝나면 로그의 `accountSwitching:<역할>:<까닭>` 을 본다.
   - `homelab olive account list --apply` 의 "역할마다 다음 실행에 쓸 계정" 아래에 본체와 진단이 있고, 고정 계정이 막혀 있지 않으면 본체는 고정 계정이다. "모델 계정이 바뀌지 않는 역할"이나 "실행에는 반영하지 않는다"에 본체와 진단이 걸리면 스위치가 반영되지 않았거나, 역할마다 가르지 못하는 앞 이미지다.

```bash
kubectl config current-context
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"
grep -E ' account_(registry|recording|switching) ' <<<"$logs"
```

7. **더한 계정이 되는지 진단 하나로 본다 [쓰기].** 고정 계정이 멀쩡하면 답은 모두 그쪽에서 나와, 6번까지 통과해도 더한 계정의 토큰이나 요금제 문제는 고정 계정이 막힌 날에야 드러난다. 진단의 질문과 클러스터 자료가 그 계정으로 한 번 간다.
   - `homelab olive account use <새 별칭> diagnosis --for 30m --apply` 뒤 진단 하나를 부탁한다. **통과:** 진단 메모가 오고 `멈춘 까닭` 에 모델 오류나 추가 과금이 없으며, 목록에서 그 계정이 잠기지 않았다. 대화는 끊기지 않는다.
   - 끝나면 `homelab olive account auto diagnosis --apply` 로 지운다.
   - **이것으로 보지 못하는 것:** 본체가 그 계정으로 도는 것과, 추가 과금이 꺼졌다는 것. 본체는 추가 과금이 켜진 구독을 가려내지 못한다.
   - **본체를 더한 계정으로 돌려 봤으면** 돌아올 때 `auto` 만 쓰지 않는다. 60분 제한에 걸려 더한 계정에 머문다. `homelab olive account use <고정 계정> main --apply` 로 고르고 새 대화가 열린 뒤 `auto` 로 지운다.

**끄기**

1. **고정 계정부터 본다(읽기).** 끄면 본체와 진단이 모두 고정 계정으로 돌아간다. **`homelab olive account list --apply` 에서 고정 계정이 잠겼거나, 쉬는 중이거나, 본체나 진단의 일이 거절당해 기다림이면 끄자마자 그 역할이 멈춘다.** 끈 감독은 장부를 보지 않고 고정 계정에 바로 요청해 같은 거절을 받는다. 토큰이나 결제를 고치고 목록이 알려 주는 명령으로 푼 뒤, 한도는 풀리는 시각까지 기다린 뒤 끈다. 고정 계정이 목록에 없으면 `homelab olive account status <별칭> --apply` 로 본다.
2. **직전 확인(읽기):** 켜기 4번과 같다.
3. **값 PR [PR]:** `accountSwitching: false` 한 줄. 계정과 적기는 그대로 둔다. 적기까지 끄려면 같은 PR이나 그 뒤에 한다. 적기를 먼저 끄면 렌더가 멈춘다.
4. **확인(읽기):** 새 감독의 로그에 `account_switching` 이 없고, 목록이 "실행에는 반영하지 않는다"고 말한다. 직접 고른 계정은 장부에 남아, 기한 안에 다시 켜면 쓰인다.

**경고: 한 번 켠 뒤에는 위의 안내를 모르는 앞 감독 이미지로 되돌리지 않는다.** 안내하고 닫은 말이 뒤늦게 처리될 수 있다. 값을 끄는 것은 안전하다.

**해 본 것:** 시험 클러스터에서 가짜 자격 둘로 켜고 껐다(2026-12-28, homelab #1862·#1873). 첫 계정이 잠기자 11초 뒤 둘째 계정으로 새 대화가 열렸고, 둘 다 잠기자 안내만 나갔다. **미확인:** 운영에서는 켜 보지 않았다. 진짜 한도에서 넘어가는 것과 Telegram 알림이 닿는 것은 보지 못했다.

## 12. 진단 메모 30일 보관과 지난 일 찾기

**켜는 것은 관리자가 정한다.** 켜면 끝난 진단의 메모가 부탁받은 때부터 30일 남아 자료 보관이 늘어난다. 원문은 7일이면 지워지지만, **부탁한 말이 진단 글에 그대로 옮겨져 있으면 그것도 메모에 30일 남을 수 있다**(D-362). 모델이 바꿔 말한 글도 같다. 찾기까지 켜면 그 글이 대화에 다시 나올 수 있다.

**경고: 메모 보관이 든 감독 이미지(olive #287부터)가 한 번 뜨면 앞 이미지로 되돌릴 수 없다.** `memoKeep` 을 켜지 않아도 장부가 판 21로 오르고, 앞 이미지의 감독은 `too_new`(94)로 뜨지 못한다. 값을 꺼도 풀리지 않는다. 남는 길은 새 장부로 시작하는 것뿐이고, 그러면 앞의 대화와 실행이 이어지지 않는다([olive-ledger.md](olive-ledger.md) 1~3절. 사본에서 되살리는 길은 4절 머리의 까닭으로 끝까지 갈 수 없다).

값은 `platform/root/values-<클러스터>.yaml` 의 `cluster.olive` 아래에 있다. 모두 끄면 감독 env와 본체 인자에 아무것도 들어가지 않는다.

| 값 | 켜면 | 켜는 조건 |
|---|---|---|
| `memoKeep: "on"` | 끝난 진단의 메모를 담는다(감독 env `OLIVE_MEMO_KEEP`) | `diagnosis`, `sessionTarget`, `frontDoor` |
| `memoKeep: "purge"` | 새로 담지 않고 남은 메모를 모두 지운다(같은 env) | `frontDoor` |
| `memoSearch: true` | 감독이 찾기 도구를 받는다(감독 env `OLIVE_SEARCH_MEMORY`) | `sessionTarget`, `frontDoor` |
| `memoBodyTools: true` | 본체가 그 도구를 쓴다(본체 init의 인자 `search-memory`) | `memoSearch` |
| `memoRecallBodyTools: true` | 앞의 진단을 자세히 묻는데 그 대화에 없으면 본체가 메모에서 먼저 찾는다(본체 init의 인자 `memos`, `search-memory` 바로 뒤) | `memoBodyTools`, `memoKeep: "on"` |

- **`memoKeep` 은 따옴표를 붙인다.** 따옴표 없는 `on` 과 `off` 는 참과 거짓으로 읽혀 렌더가 멈춘다.
- **현관이 없으면 담지도 지우지도 않는다.** 감독은 현관이 답해야 복원을 마치고, 담기와 지우기는 그 뒤에만 돈다. 시험 클러스터에서는 시험 현관(`test.frontDoor`)도 된다. **현관을 끄면 `"off"` 인 메모도 30일이 지나서 지워지지 않는다.** 현관을 다시 켜야 지워진다.
- **`memoSearch` 와 `memoBodyTools` 만 켜고 메모를 보관하지 않으면 원인은 찾지 못한다.** 진단마다의 때는 찾지만, 결과는 고친 PR이 병합될 때만 차서 대개 비어 있다. 메모를 물으면 보관하지 않는다고 답한다.
- **`memoRecallBodyTools` 없이 `memoKeep` 만 켜면 메모가 있어도 없다고 답할 수 있다.** 본체는 "앞의 진단을 자세히"라는 말에 그 대화만 보고, 남아 있지 않다고 답한다. 켜는 차례의 가운데 단계라 렌더는 받는다.
- **볼륨:** 메모 하나는 16384바이트까지, 모두 1000개까지라 많아야 약 16MiB다. 장부 볼륨 1Gi(`platform/olive/values.yaml` `supervisor.ledger.size`)의 약 1.6%이고 장부, 결과와 한 볼륨을 쓴다. 1000개가 차면 새 메모를 담지 않는다. 있던 것을 밀어내지는 않는다.

### 12.1 켜기

**단계마다 PR을 나눈다.** 감독이나 세션이 다시 떠 진행 중 대화가 끊기므로, 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 하고 병합한 뒤에도 그 절의 확인을 한다. **`memoSearch` 와 `memoBodyTools` 를 이미 켰으면 1번, 2번, 5번만 한다.** 떠 있는 이미지가 인자 `memos` 까지 알면 1번도 건너뛴다.

1. **이미지 [PR]:** `image.digest` 와 `session.body.image.digest` 를 두 기능이 든 olive 커밋의 빌드로 함께 올린다. **같은 PR에서 `session.profileRevision` 도 새 이름으로 올린다.** 빠뜨리면 CI의 `image revision` 이 막는다. 진단 이미지(`diagnosis.image.digest`)도 바꾸면 `diagnosis.profileRevision` 도 올린다. **CI는 이미지가 이 env와 인자를 읽는지 보지 않는다.** 옛 감독은 모르는 env를 말없이 지나치고, 옛 본체는 모르는 인자에 81로 끝나 세션이 서지 않는다. 위 경고가 이 단계에서 일어난다.
   - **함정: `search-memory` 를 아는 본체가 `memos` 는 모를 수 있다. 그런 판에 5번을 하면 81로 끝난다.** 올릴 본체의 커밋에서 `src/body/config.ts` 의 `bodySettingsFromArgv` 가 인자 `memos` 를 받는지 본다. PR 번호로 가르지 않는다. 앞 판의 지시에도 찾는 범위의 이름으로 `memos` 가 나오므로, 파일에 그 낱말이 있는 것만으로도 가르지 않는다. 떠 있는 세션의 `body` digest는 9절 "켜기" 1번의 명령으로 보고, 그 digest가 olive의 어느 커밋인지는 digest를 올린 PR에서 본다.
2. **메모 보관 [PR]:** `memoKeep: "on"`. 감독 로그에 `memo_keeping` 이 `mode=on` 으로 있다. 진단이 끝나면 `memo_keep` 에 `outcome=kept` 가 나온다. **처음 켜면 앞서 끝난 진단도 담긴다.** 부탁한 말과 같은 세션 앞말의 원문 기한이 모두 남은 것이고, 진단이 끝난 때부터 세지 않는다. 기한은 받은 때부터 168시간이지만 봇이 앞말을 붙인 말은 48시간까지 짧아진다(9절의 `frontHistory`). 그래서 담기는 것은 지난 2일에서 7일 사이의 진단이고, **하나도 없어도 고장이 아니다.** 켜졌는지는 `mode=on` 줄로 본다. 켜기 전에 이것과, 부탁한 말 그대로도 30일 남을 수 있는 것, "잊어 줘"를 켜기 전에는 하나만 골라 지울 수 없는 것을 관리자에게 알리고 답을 받는다(D-362. 운영에서 켜는 답은 2026-12-29에 받았다, D-365). `memoSearch` 를 이미 켰으면 로그의 `search_memory_tool` 이 `linked=true memos=true` 인지도 본다.
3. **감독의 찾기 [PR]:** `memoSearch: true`. 로그의 `search_memory_tool` 이 `linked=true memos=true` 다. `linked=false` 면 등록표의 세션 줄을 본다. `memos=false` 면 2번이 반영되지 않은 것이다. 2번과 한 PR에 넣어도 된다.
4. **본체의 찾기 [PR]:** `memoBodyTools: true` 로 바꾸고 세션 판(`session.profileRevision`)을 1번에서 올린 것과 다른 새 이름으로 **다시 올린다.** 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. **3번과 한 PR에 넣으면 대화는 한 번만 끊긴다.** 대신 감독이 도구를 잇지 못하면 본체가 찾을 수 있다고 말하고 늘 거절당한다. 병합한 직후 감독 로그가 `linked=true` 인지 보고, 아니면 3번과 4번의 값을 함께 끄고 세션 판을 또 올린다. 세션과 현관을 처음 켜는 클러스터에서는 나눈다. 그다음 지난 진단의 원인을 물어 "검증 안 된 메모"라고 밝힌 답을 받는다.
5. **본체가 앞의 진단을 메모에서 찾기 [PR]:** `memoRecallBodyTools: true` 로 바꾸고 세션 판을 쓴 적 없는 새 이름으로 올린다. 빠뜨린 판은 CI가 막지 않는다. **감독 로그의 `search_memory_tool` 이 `memos=true` 인 것을 본 뒤에 하고, 그 뒤로 미루지 않는다.** 먼저 켜면 메모를 찾을 때마다 거절당하고, 미루면 메모가 있는데도 남아 있지 않다고 답할 수 있다. 4번과 한 PR에 넣어도 된다. 바로 볼 것은 셋이다.
   - 본체 `command` 에 `memos` 가 `search-memory` 바로 뒤에 있다.
   - 세션이 선다. 본체가 81로 끝나면 `body` 로그를 본다. `인자가 틀렸다` 면 1번에서 본 커밋이 `search-memory` 와 `memos` 를 둘 다 받는지 다시 본다. `memos` 만 모르면 12.2의 "`memoRecallBodyTools` 만 되돌리기"를, 둘 다 모르면 12.2의 1번을 한다. `출구 프록시 환경` 이면 이 값 때문이 아니다.
   - 메모가 담긴 진단(`outcome=kept`)을 **그 진단을 하지 않은 새 대화에서** "앞의 ○○ 진단을 자세히 알려 줘"처럼 무엇을 진단했는지를 넣어 묻는다. "검증 안 된 메모"라고 밝히고 부탁한 때를 함께 말한다. **그 때와 내용이 물은 진단의 것인지 본다.** 찾기는 메모를 여러 건 돌려준다. 끝까지 마치지 못한 진단은 메모에 없다.

```bash
kubectl config current-context
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"
for e in memo_keeping memo_keep search_memory_tool; do grep " $e " <<<"$logs" | tail -3; done
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

### 12.2 끄기

**찾기는 두고 메모만 지우려면** 1번과 2번 대신 `memoRecallBodyTools: false` 와 새 세션 판을 올리고 [PR], 새 세션이 뜬 뒤 3번과 4번을 한다. 켠 적이 없으면 3번부터 한다.

1. **본체의 찾기 [PR]:** `memoBodyTools: false` 와 새 세션 판. `memoRecallBodyTools`(12.1의 5번), `knowledgeBodyTools`(12.3), `rememberBodyTools`(12.4), `learnBodyTools`(12.5)를 켰으면 같은 PR에서 `false` 로 둔다. 켠 채면 렌더가 멈춘다. `frontRemember`(12.4)를 켰으면 그것도 이 PR에서 끈다. **값만 빼면 떠 있는 봇이 계속 PR을 올린다.** 병합한 뒤 12.4 "끄기"의 2번대로 봇 파드를 다시 띄운다 [쓰기]. 여기서도 빠뜨린 판은 CI가 막지 않는다. 본체 이미지를 되돌릴 때는 아래 "본체 이미지를 되돌리기 전에"를 한다. 이미지를 되돌리는 PR에서도 세션 판을 또 올린다(빠뜨리면 CI의 `image revision` 이 막는다). 되돌림 커밋이 판을 옛 이름으로 돌려놓으면 CI는 통과하지만, 쓴 적 없는 새 이름으로 고친다.
2. **감독의 찾기 [PR]:** `memoSearch: false`. `knowledgeSearch`(12.3)를 켰으면 같은 PR에서 `false` 로 둔다. 배우기(12.5)를 켰으면 `learn`, `frontLearn`, `frontLearnPull` 도 끄고 봇 파드를 다시 띄운다. 켠 채면 렌더가 멈춘다. 찾기를 꺼도 메모는 남는다.
3. **메모 지우기 [PR]:** `memoKeep: "purge"`. **남은 메모를 모두 지우고 되돌릴 수 없다.** 로그에 `memo_keep` 의 `outcome=purged` 가 나올 때까지 기다린다. 남은 줄과 파일이 0이라는 뜻이다. 1분에 50개씩이라 1000개면 20분쯤이고, 감독이 오래 꺼져 있었거나 시계가 뛰었으면 한 시간쯤 더 걸린다.
4. **끄기 [PR]:** `purged` 를 본 뒤 `memoKeep: "off"`. **경고: 지운 뒤 7일 안에 다시 켜지 않는다.** 원문이 남은 진단의 메모가 다시 담긴다. 지운 채로 두려면 `"off"` 로 두고 7일이 지난 뒤에 켠다.

- **`memoRecallBodyTools` 만 되돌리기 [PR]:** `false` 와 새 세션 판이면 된다. 메모와 지난 일 찾기는 그대로 남는다.
- **본체 이미지를 되돌리기 전에 [PR]:** 되돌릴 커밋의 `src/body/config.ts` 에서 `bodySettingsFromArgv` 가 지금 본체 `command` 의 `65532` 뒤에 있는 인자를 **모두** 받는지 본다. 모두 받으면 이미지만 되돌린다. **하나라도 모르면 고르지 말고 본체의 인자를 모두 끈다.** 하나만 몰라도 본체가 81로 끝나 세션이 서지 않고, 모르는 것만 골라 끄면 남은 값끼리 어긋나 렌더가 멈출 수 있다.
  - **함께 `false` 로 두는 값:** `authorBodyTools`, `reviewerBodyTools`, `readerBodyTools`, `pullReviewBodyTools`, `memoBodyTools`, `memoRecallBodyTools`, `knowledgeBodyTools`, `rememberBodyTools`, `learnBodyTools`, `forgetBodyTools`, `askForgetBodyTools`, `replyStartBody`, `authorChangeNotesBody`. 새 세션 판도 올린다. `authorChangeNotes` 는 켜 두어도 된다. `frontRemember` 를 켰으면 함께 끄고 12.4 "끄기"의 2번(봇)을 한다. `frontForget` 과 `frontEraseAsk` 는 켜 두어도 된다.
  - 작성, 리뷰, 읽기를 켰으면 도는 일이 끝난 것을 먼저 본다([olive-author.md](olive-author.md), [olive-reader.md](olive-reader.md)의 끄기).
  - 새 세션의 `command` 가 `65532` 로 끝나는 것을 본 뒤에 이미지를 되돌린다. 다시 켤 때는 각 기능의 켜기 절차를 따른다. **되돌린 판이 그 절차의 필수 인자까지 모두 받는 기능만 켠다.**
- **`memoRecallBodyTools` 를 켠 채 `memoKeep` 을 `"purge"` 나 `"off"` 로 바꾸면 렌더가 멈춘다.** 급하면 그 PR에서 함께 끄고 새 세션 판을 올린다.
- **`"off"` 와 `"purge"` 는 다르다.** `"off"` 는 새로 담지 않을 뿐이고, 이미 담긴 메모는 저마다의 30일까지 남는다. 3번을 건너뛰면 그렇게 된다.
- **지운 뒤 다시 `"on"` 으로 켜면** 원문의 기한(7일)이 남은 진단의 메모는 다시 담긴다.
- **진단을 먼저 껐어도** `"purge"` 는 쓸 수 있다. `"on"` 은 렌더가 멈춘다.
- **현관은 4번까지 켜 둔다.** 이미 껐으면 `"purge"` 도 렌더가 멈춘다. 현관을 다시 켜는 PR에 `"purge"` 를 함께 넣는다. 급해서 현관부터 꺼야 하면 그 PR에서 위 "본체 이미지를 되돌리기 전에"의 값과 `memoSearch`, `memoKeep`, `knowledgeSearch`, `replyStartSend`, 6절 3번의 봇 스위치를 모두 끄고 세션 판을 올린다. 렌더가 멈추면 오류 글이 말하는 값을 함께 끈다. 남은 메모는 현관을 다시 켠 뒤에야 지울 수 있다.
- **볼륨이 차서 감독이 `result_dir:unwritable`(94)로 뜨지 못하면** `"purge"` 로 띄운다(`memoRecallBodyTools` 를 켰으면 위처럼 함께 끈다). 감독이 메모부터 지우며 다시 시험한다. **장부가 같은 볼륨에 있어 풀리지 않을 수 있다.** 그때는 볼륨을 늘리거나 다른 파일을 치운다.

**해 본 것:** 찾기 둘(`memoSearch`, `memoBodyTools`)은 시험 클러스터(homelab #1877)와 운영(homelab #1901)에서 2026-12-28에 켰다. 운영의 확인 말에서 진단의 때는 찾았고 결과는 비어 있었다. 2026-12-29에 올린 이미지(homelab #1909)부터는 닫힌 진단이지만 결과는 여기서 알 수 없다고 답하는 것까지 봤다. 메모 보관(`memoKeep`)은 운영(homelab #1917)에서 2026-12-29에 켰다. 감독이 다시 뜨자마자 앞서 끝난 진단의 메모가 담겼고, 확인 말에서 그 메모로 원인을 답했다. `memoRecallBodyTools` 는 같은 날 운영(homelab #1923)에서 켰고, 확인 말에서 앞의 진단을 메모로 자세히 답했다. **미확인:** 끄기와 모두 지우기는 클러스터에서 해 보지 않았다. 끄기와 모두 지우기는 로컬에서 감독과 장부를 띄워 연습했다.

### 12.3 병합된 지식 글 찾기 켜고 끄기

켜면 올리브가 관리자의 비공개 지식 저장소에서 **`main` 에 병합된 글만** 찾아 읽는다. 열린 PR과 다른 브랜치의 글은 읽지 않는다. 저장소의 이름은 봇의 코드(homelab-bot `src/repository-knowledge.ts` 의 `KNOWLEDGE_REPOSITORY`)에 있다. **켜는 것은 관리자가 따로 정한다.**

**경고: 지울 글이 있으면 지우는 PR의 병합이 "잊어 줘"보다 먼저다.** 거꾸로 하면 "잊어 줘"로 새로 열린 세션이 지우기 전의 글을 다시 고른다. **새로 읽지 못하면 감독이 메모리에 쥔 앞 판으로 답하므로, 지운 글이 다시 나올 수 있다.** 급하면 지우는 PR을 병합한 뒤 [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 하고 감독을 다시 띄운다 [쓰기]: `kubectl -n olive-control rollout restart deploy/supervisor`. 지운 글은 git 이력에 그대로 남는다.

| 값(`cluster.olive`) | 켜면 | 켜는 조건 |
|---|---|---|
| `frontKnowledgeLookup: true` | 봇이 글을 읽어 감독에게 답한다(봇 env `FRONT_KNOWLEDGE_LOOKUP`) | `frontDoor`, 아래 번호 |
| `frontKnowledgeRepositoryId: <숫자>` | 봇이 저장소의 번호를 견준다(봇 env `FRONT_KNOWLEDGE_REPOSITORY_ID`). 따옴표를 붙이지 않는다 | 조회가 꺼져 있으면 적어 두기만 한다 |
| `knowledgeSearch: true` | 감독이 찾기 도구로 지식 글도 찾는다(감독 env `OLIVE_KNOWLEDGE`) | `memoSearch`, `frontKnowledgeLookup` |
| `knowledgeBodyTools: true` | 본체가 지식 글을 찾는다(본체 init의 인자 `knowledge`, `search-memory` 바로 뒤. `memos` 가 있으면 그 뒤) | `memoBodyTools`, `knowledgeSearch` |

**켜기 전에 볼 것.** 렌더와 CI는 아래를 보지 않는다.

- **저장소 번호:** 저장소가 비공개이고 첫 글이 `main` 에 병합돼 있다. 번호는 `gh api repos/<지식 저장소> --jq '.id, .private'` 로 읽는다. 번호가 틀려도 봇은 뜨고, 물을 때마다 읽기에 실패한다.
- **리뷰 App의 설치 범위:** 리뷰 App(`ukyi-review`)이 그 저장소에 설치돼 있다. 조직의 설치 화면이 "고른 저장소만"이면 관리자가 더한다. **지식 저장소를 봇 정책(`RUNTIME_POLICIES`)의 `review` 절에 넣지 않는다.** 넣으면 리뷰가 병합 전의 글을 읽는다.
- **이미지의 판:** 떠 있는 봇의 커밋에서 `src/config.ts` 가 `FRONT_KNOWLEDGE_LOOKUP` 을, 떠 있는 감독의 커밋에서 `src/main/supervisor.ts` 가 `OLIVE_KNOWLEDGE` 를 읽는다. 앞 판은 모르는 env를 말없이 지나친다. 커밋과 digest를 견주는 법은 9.1 "켜기 전 조건" 2번과 같다.
- **본체 이미지:** 떠 있는 본체의 커밋에서 `src/body/config.ts` 가 인자 `knowledge` 를 안다. 본체가 인자 `knowledge` 를 받게 한 olive #323 뒤 빌드부터다. **앞 판은 81로 끝나 세션이 서지 않는다.**

**켜기.** 이미지가 먼저이고, 그다음 봇, 감독, 본체 차례다. 봇은 반드시 따로 먼저 켠다. 감독과 본체는 한 PR에 넣어도 되지만 그러면 대화가 한 번에 2~3분 끊긴다. **이미지와 스위치를 한 PR에 넣으면 올리브 파드가 이어서 두 번 만들어진다**(Argo CD가 ConfigMap과 Deployment를 나눠 적용한다). 결과는 같다.

1. **봇 [PR] [쓰기]:** 번호를 적고 `frontKnowledgeLookup: true` 로 바꾼다. 아래 첫 명령이 `조회=[on]` 과 그 번호를 낸 **뒤에** 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다. 봇 로그에 `gateway_ready` 가 있고 `config_invalid` 가 없어야 한다.
2. **감독 [PR]:** `knowledgeSearch: true`. `memoSearch` 가 꺼져 있으면 같은 PR에서 켠다. 감독이 다시 뜨므로 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. 감독 로그에 `knowledge_search` 가 `linked=true` 로 있다.
3. **본체 [PR]:** `knowledgeBodyTools: true` 로 바꾸고 세션 판(`session.profileRevision`)을 쓴 적 없는 새 이름으로 올린다. 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. `memoBodyTools` 가 꺼져 있으면 같은 PR에서 켠다. **그러면 지난 진단의 찾기도 함께 열린다**(12.1의 4번). 세션이 다시 뜨므로 병합 직전에 5절의 같은 확인을 한다. 본체 `command` 에 `knowledge` 가 `search-memory` 바로 뒤(`memoRecallBodyTools` 를 켰으면 `memos` 바로 뒤)에 있다. 이 단계 전까지 본체는 지식 글을 찾지 않는다.

```bash
kubectl config current-context
kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='조회=[{.data.FRONT_KNOWLEDGE_LOOKUP}] 번호=[{.data.FRONT_KNOWLEDGE_REPOSITORY_ID}]{"\n"}'
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'olive_link_knowledge|gateway_ready|config_invalid' <<<"$logs"
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"; grep -E 'knowledge_search|knowledge_read' <<<"$logs" | tail -5
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**확인 말 셋.** 본체까지 켠 뒤 새 세션에서 봇을 멘션해 묻는다. 답을 물음에 적지 않는다.

1. **병합된 글에만 있는 사실**을 묻는다. 맞게 답하고, 봇 로그의 `olive_link_knowledge` 가 `result` `chunk`, `left_out` 0이다.
2. **열린 PR에만 있는 사실**을 묻는다. 모른다고 답해야 한다. **아는 답이 나오면 바로 끈다.**
3. **`lessons/always/` 의 규칙을 알아야 맞게 답할 수 있는 것**을 새 세션의 첫 말이나 둘째 말로 묻는다. 그 글을 찾아 달라고 하지 않는다. 감독 로그에 `knowledge_read result=ok` 가 있어야 한다(걸린 시간은 `tookMs`). `unknown` 이면 첫 읽기가 4초 안에 끝나지 않은 것이라 그 답은 규칙을 쓰지 못하고, 다음 말에서 한 번 더 읽는다.

- **`read_failed` 면** 같은 줄의 `cause` 를 본다. `installation_missing` 과 `token_refused` 는 설치 범위, `repository_mismatch` 는 번호, `repository_public` 은 공개 여부다. 나머지 이름은 봇의 `KNOWLEDGE_FAILURE_CAUSES` 에 있다.
- **`left_out` 이 0이 아니면** 너무 길거나(9,000자 넘음) UTF-8이 아닌 글이 빠졌다.
- **한 번 물어 본 세션은 그 뒤에 병합한 글을 다음 세션까지 보지 못한다.** 세션은 매일 04:00에 바뀐다.

**끄기.** 한 PR로 끝난다.

1. **`knowledgeBodyTools: false`, `knowledgeSearch: false`, `frontKnowledgeLookup: false` 와 새 세션 판을 함께 둔다 [PR].** 감독이 다시 뜨며 쥐고 있던 글이 사라지고, 세션도 다시 뜬다. 본체를 켠 채 감독만 끄면 렌더가 멈춘다. 병합 직전에 5절의 확인을 한다. 봇의 조회만 끄면 렌더가 멈춘다: 감독의 메모리에 앞 판이 남아 계속 나올 수 있다. 번호는 지우지 않아도 된다. **"기억해 둬"(12.4)를 켰으면 `frontRemember: false`, `rememberBodyTools: false` 도 이 PR에 넣는다.** 배우기(12.5)를 켰으면 `learn`, `learnBodyTools`, `frontLearn`, `frontLearnPull` 도 `false` 로 둔다. 켠 채면 렌더가 멈춘다.
2. **봇 파드를 다시 띄운다 [쓰기].** 위 명령이 `조회=[] 번호=[]` 를 낸 뒤에 9절 "켜기" 3번의 명령으로 한다. 그 전까지 봇의 조회는 켜진 채지만 묻는 쪽이 없다. **"기억해 둬"는 다르다: 관리자의 말을 봇이 바로 받으므로 다시 띄울 때까지 계속 PR을 올린다.** 켰으면 `기억=[]` 도 본 뒤에 띄운다(12.4 "끄기"의 2번).

- **`memoSearch` 나 `frontDoor` 를 끄는 PR이면** 거기에 함께 넣는다. `memoSearch` 만 끌 때는 `memoBodyTools: false`, `knowledgeBodyTools: false`, `knowledgeSearch: false`(`memoRecallBodyTools` 를 켰으면 그것도 `false`)와 새 세션 판이면 되고 봇은 그대로 둘 수 있다("기억해 둬"를 켰으면 1번처럼 그 둘도 끄고 봇을 다시 띄운다).
- **이미지를 앞 판으로 되돌릴 때는 스위치를 먼저 끈다.** 앞 판의 봇은 이 물음에 답하지 않아 감독이 물을 때마다 시간 초과를 기다린다. **앞 판의 본체는 인자 `knowledge` 를 몰라 81로 끝나고 세션이 서지 않는다.** 그래서 본체를 되돌리기 전에 12.2의 "본체 이미지를 되돌리기 전에"를 한다.
  - **함정: `knowledgeBodyTools` 만 끄면 인자 `search-memory` 가 남는다(`memoRecallBodyTools` 를 켰으면 `memos` 도).** 그 인자도 모르는 판은 81로 끝난다. olive #316부터 #322까지의 판은 그 인자 하나로 지식 글까지 찾는다.
  - `replyStartSend` 를 켰으면 13.2의 1번과 3번도 먼저 한다.
  - 이미지를 되돌리는 PR은 5절대로 olive와 본체를 함께 되돌리고 세션 판을 또 올린다.
- **본체만 끌 수도 있다.** `knowledgeBodyTools: false` 와 새 세션 판이면 렌더가 받는다. "기억해 둬"를 켰으면 12.4 "끄기"의 1~2번을 함께 한다(`rememberBodyTools` 가 켜진 채면 렌더가 멈춘다). 배우기(12.5)를 켰으면 `learnBodyTools: false` 도 넣는다. 봇과 감독은 켜는 차례의 2번까지 한 모양으로 남는다.

**미확인:** 끄는 길은 운영에서 해 보지 않았다(렌더와 CI로만 봤다). 읽기에 실패해도 울리는 경보는 없다.

### 12.4 "기억해 둬"로 올리기 켜고 끄기

켜면 관리자가 `기억해 둬: 문장` 이라고 쓸 때, 봇이 쌍점 뒤의 글을 12.3의 지식 저장소에 PR 하나로 올린다. 모델은 거치지 않는다. **병합은 관리자만 하고, 올리브는 병합한 뒤에 새로 열린 세션부터 안다.** **지금은 켜지 않는다(관리자, 2027-01-01):** 12.5의 배우기가 대신한다. 아래는 그 결정이 바뀌면 볼 절차이고, 켜는 것은 관리자가 따로 정한다.

**경고: 멘션하지 않은 글과 둘째 줄도 올라간다.** 올릴 글만 따로 보낸다.

- **부름:** 올리브가 맡고 있는 스레드와 허용된 DM(활성 대화)에서는 멘션이 없어도 알아듣는다. 그 밖에서는 봇을 멘션하거나 봇의 글에 답장한 글만 받는다.
- **말의 꼴:** 글의 맨 앞이 `기억해 둬`, `기억해 둬요`, `기억해 두세요`, `기억해 둬 주세요` 이고 바로 뒤에 쌍점이 있을 때다. 전각 쌍점(`：`)도 되고, 낱말과 쌍점 사이는 띄어 써도 붙여 써도 된다.
- **올라가는 글:** 쌍점 뒤는 줄이 바뀌어도 끝까지 모두 올라간다. 인용이 섞이거나 500자를 넘으면 하나도 올리지 않는다.

**경고: 올린 문장은 GitHub에서 완전히 지울 수 없다.** PR을 닫거나 병합한 글을 지워도 PR과 git 이력에 남는다. 봇의 검사는 비밀을 다 찾아내지 못한다. **비밀을 올렸으면:**

- 그 PR을 병합하지 말고 닫는다. Discord의 글도 지운다.
- **그 비밀을 새 값으로 바꾼다.** 닫은 PR에 옛 값이 남으므로 바꾸는 것만이 막는 길이다.

| 값(`cluster.olive`) | 켜면 | 켜는 조건 |
|---|---|---|
| `frontRemember: true` | 봇이 문장을 PR로 올린다(봇 env `FRONT_REMEMBER`) | `frontDoor`, `knowledgeSearch` |
| `rememberBodyTools: true` | 본체가 그 꼴이 아닌 "기억해 줘"에 저장하지 않았음을 밝히고 꼴을 안내한다(본체 init의 인자 `remember`) | `knowledgeBodyTools` |

**켜기 전에 볼 것.** 렌더와 CI는 아래를 보지 않는다. 쓰기 App의 키 둘이 봇 앱 값에 있는지만 CI가 본다.

- **지식 글 찾기:** 12.3을 본체까지 켰고 그 절의 확인 말 둘을 지났다.
- **쓰기 App의 설치 범위:** 쓰기 App(`ukyi-writer`)이 지식 저장소에 설치돼 있다. 저장소의 `main` 규칙이 켜진 뒤에 관리자가 더한다. 이 App은 내용을 쓸 수 있어 `main` 을 막는 것은 그 규칙이다.
- **좁힌 토큰의 거절:** 설치에 더한 뒤, 다른 저장소로 좁힌 쓰기 App 토큰으로 시험 저장소에 쓰면 거절되는 것을 확인했다([방법과 까닭](../plans/2026-11-13-olive/issues/O15-pr-auto-publish.md) 할 일 1의 "확인 (가)"). **확인하지 않았으면 켜지 않는다.** 거절되지 않으면 켜지 않고 관리자에게 알린다.
- **저장소의 검사:** `main` 의 `tools/check.py` 가 `lessons/remembered/` 를 받는 판이다. 앞 판이면 올리는 PR마다 검사가 떨어진다. `gh api repos/<지식 저장소>/contents/tools/check.py -H 'Accept: application/vnd.github.raw' | grep -c lessons/remembered` 가 1 이상이어야 한다.
- **봇 이미지:** 떠 있는 봇의 커밋에서 `src/config.ts` 가 `FRONT_REMEMBER` 를 읽고, **답 없는 PR을 30일 뒤 닫는 코드가 있다.** 없으면 켜지 않는다. 앞 판은 모르는 env를 말없이 지나친다.
- **본체 이미지:** 떠 있는 본체의 커밋에서 `src/body/config.ts` 가 인자 `remember` 를 안다. **앞 판은 81로 끝나 세션이 서지 않는다.** `remember` 는 알아도 `knowledge` 를 모르는 판이 있으므로 12.3의 본체 이미지 조건도 본다. 커밋과 digest를 견주는 법은 9.1 "켜기 전 조건" 2번과 같다.
- **관리자에게 알리기:** 위 경고 둘을 알린다. homelab-bot README "기억해 둬"의 알릴 말에 이 글을 더한다: "올리브와 이야기하던 스레드나 DM에서는 저를 멘션하지 않아도 올라가요. `둬요`, `두세요`, `둬 주세요` 라고 써도 같아요. 쌍점 뒤는 줄이 바뀌어도 모두 올라가니 올릴 글만 따로 보내 주세요."

**켜기.** 봇이 먼저다. 본체를 먼저 켜면 안내대로 보낸 글이 저장되지 않는다. PR은 둘로 나눈다.

1. **봇 [PR] [쓰기]:** `frontRemember: true`. 아래 첫 명령이 `기억=[on]` 을 낸 **뒤에** 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다. 봇 로그에 `front_remember_mode` 가 `mode` `on` 으로, `gateway_ready` 가 함께 있고 `config_invalid` 가 없어야 한다.
2. **본체 [PR]:** `rememberBodyTools: true` 로 바꾸고 세션 판(`session.profileRevision`)을 쓴 적 없는 새 이름으로 올린다. 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. 세션이 다시 뜨므로 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. 본체 `command` 의 맨 끝이 `remember` 다(`forgetBodyTools`(9.1)를 켰으면 그 뒤에 `forget` 또는 `askForgetBodyTools`(9.4)를 켠 경우 `ask-forget` 이, `authorChangeNotesBody` 를 켰으면 맨 끝에 `change-notes` 가 더 있다). **1번 뒤에 미루지 않는다.** 그 사이 본체는 저장하지 않고도 기억하겠다고 답할 수 있다.

```bash
kubectl config current-context
kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='기억=[{.data.FRONT_REMEMBER}]{"\n"}'
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'front_remember|gateway_ready|config_invalid' <<<"$logs"
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**확인 말.** 지어낸 사실 하나를 쓴다. 차례대로 한다.

1. **올리기:** `기억해 둬: <지어낸 사실>`. PR 번호와 링크가 온다. PR이 바꾼 파일은 `lessons/remembered/` 아래 하나이고 저장소의 검사가 통과한다.
2. **병합 전:** 그 사실을 묻는다. **모른다고 답해야 한다.** 아는 답이 나오면 바로 끈다.
3. **꼴이 아닌 말:** `오늘의 번호는 7이야. 기억해줘`. PR이 생기지 않고, 답 끝에 `기억해 둬: 문장` 꼴의 안내가 붙는다.
4. **병합 뒤:** PR을 병합하고 **세션이 바뀐 뒤**(매일 04:00) 다시 묻는다. 맞게 답한다. 2번을 물은 세션은 새로 병합한 글을 보지 못한다(12.3).
5. **치우기:** 그 파일을 지우는 PR을 병합한다.

- **PR 번호가 오지 않으면** 봇 로그의 `front_remember` 에서 `result` 와 `code` 를 본다. `올라갔는지 확인하지 못했어요` 라는 답이면 같은 문장을 다시 보낸다. 이미 올라갔으면 그 PR을 알려 준다.

**끄기.** 본체, 봇 차례다. 한 PR에 함께 넣어도 된다.

1. **본체 [PR]:** `rememberBodyTools: false` 와 새 세션 판. 병합 직전에 5절의 확인을 한다.
2. **봇 [PR] [쓰기]:** `frontRemember: false`. 위 명령이 `기억=[]` 를 낸 뒤에 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다. **그 전까지 봇은 계속 PR을 올린다.**

- **급하면 2번만 한다.** 렌더가 받고, 세션은 다시 뜨지 않는다. 그동안 `기억해 둬: …` 는 보통 말로 올리브에 가고, 본체는 저장하는 길이 꺼져 있어 저장하지 못했다고 답한다. 다른 말에는 여전히 그 꼴을 안내하므로 1번을 곧 한다.
- **기대는 값을 끄는 PR이면** 거기에 함께 넣는다. `knowledgeBodyTools` 나 `memoBodyTools` 만 끌 때 렌더가 요구하는 것은 `rememberBodyTools: false` 다(`memoBodyTools` 면 `knowledgeBodyTools: false` 와 `memoRecallBodyTools: false` 도). **그때도 `frontRemember` 를 함께 끈다.** 켜 두면 봇의 답 "병합하면 알아요"와 하루 글의 "병합하시면 기억해요"가 모두 거짓이 된다. 본체가 지식 글을 찾지 않기 때문이다. 렌더와 CI는 이것을 막지 않는다. `knowledgeSearch`, `memoSearch`, `frontDoor` 를 끌 때는 `frontRemember`, `rememberBodyTools`, `knowledgeBodyTools` 를 모두 `false` 로 둔다. `memoSearch` 나 `frontDoor` 면 `memoRecallBodyTools: false` 도 넣는다. 본체의 값이 바뀌므로 새 세션 판도 넣는다.
- **본체 이미지를 되돌릴 때는 12.2의 "본체 이미지를 되돌리기 전에"가 먼저다.** 앞 판의 본체는 인자 `remember` 를 몰라 81로 끝나고 세션이 서지 않는다. 이미지를 되돌리는 PR에서도 세션 판을 또 올린다.
- **끈 뒤에도 남는 것:** 올린 PR과 병합된 글은 그대로다. 끄면 30일 뒤 닫기도 멈추므로 열린 PR은 관리자가 닫는다. 닫힌 PR의 글은 GitHub에 남는다.

**미확인:** 어느 클러스터에서도 켜 보지 않았다. 봇과 올리브의 코드, 차트의 렌더로만 확인했다. 실제 GitHub에 PR을 올려 보지도 않았다.

### 12.5 대화에서 배우기 켜고 끄기

켜면 올리브가 관리자와 나눈 대화에서 앞으로도 쓸 문장을 스스로 골라 저장한다. **관리자의 말에 근거가 있는 사실과 규칙은 병합 전에도 30일 동안 쓰고, 관리자가 병합하면 계속 쓴다.** 봇은 그 말에 배움 표시(📝)를 달고, 아침마다 12.3의 지식 저장소에 PR 하나로 올린다. **켜는 것은 단계마다 관리자가 따로 정한다.**

**경고: PR에 올라간 문장은 GitHub에서 완전히 지울 수 없다.** 닫거나 지워도 PR과 git 이력에 남는다. 봇의 검사는 비밀을 다 찾아내지 못한다. 비밀이 올라갔으면 12.4의 "비밀을 올렸으면"대로 한다.

**경고: 배우기 이미지를 올린 뒤에는 그 앞 이미지로 돌아가지 못한다.** 감독의 장부 판이 스위치와 상관없이 22로 올라, 앞 판의 감독은 장부를 열지 못한다. 돌아갈 수 있는 것은 아래의 되돌릴 이미지뿐이다.

| 값(`cluster.olive`) | 켜면 | 켜는 조건 |
|---|---|---|
| `learn: true` | 감독이 배운 문장을 저장하고 지식 글 찾기의 답에 싣는다(감독 env `OLIVE_LEARN`) | `knowledgeSearch` |
| `frontLearn: true` | 봇이 배움 표시를 달고, 답이 나간 말도 답장 "취소"와 "무시해 줘"로 거둔다(봇 env `FRONT_LEARN`) | `learn`, `frontKnowledgeLookup` |
| `learnBodyTools: true` | 본체가 문장을 저장하고 뺀다(본체 init의 인자 `learn`. 인자의 차례는 `platform/olive/templates/session-deployment.yaml` 의 본체 `command` 주석) | `learn`, `knowledgeBodyTools`. `rememberBodyTools` 는 꺼져 있어야 한다 |
| `frontLearnPull: true` | 봇이 아침마다 배운 문장을 PR 하나로 올린다(봇 env `FRONT_LEARN_PULL`) | `frontLearn` |
| `frontClosePull: true` | 거둔 부탁으로 올린 PR이 열려 있으면 봇이 닫을지 묻고, 그 글에 단 답장 "닫아 줘"에만 닫는다(봇 env `FRONT_CLOSE_PULL`) | `frontPublication` |

값은 따옴표 없는 `true` 와 `false` 만 받는다. 조건이 어긋나면 렌더가 멈추고, 오류 글이 함께 바꿀 값을 말한다.

**켜기 전에 볼 것.** 렌더와 CI는 아래를 보지 않는다. 봇 앱 값에 쓰기 App의 키 둘과 `BRIEFING_TIME` 이 있는지만 CI가 본다.

- **되돌릴 이미지:** 새 장부 판을 열지만 배우지는 않는 olive 이미지를 먼저 지어 digest를 작업 기록에 적었다. **급할 때 쓸 끄는 PR 가운데 이미지를 바꾸는 것은 그 digest만 쓴다.** 더 앞의 이미지로 바꾸는 PR을 병합하면 감독이 장부를 열지 못하므로, 그런 PR은 이미지를 올린 뒤 닫는다.
- **감독과 본체 이미지:** 떠 있는 감독의 커밋에서 `src/main/supervisor.ts` 가 `OLIVE_LEARN` 을, 떠 있는 본체의 커밋에서 `src/body/config.ts` 가 인자 `learn` 을 안다. 앞 판의 감독은 모르는 env를 말없이 지나친다. **앞 판의 본체는 81로 끝나 세션이 서지 않는다.** 커밋과 digest를 견주는 법은 9.1 "켜기 전 조건" 2번과 같다.
- **봇 이미지:** 떠 있는 봇의 커밋에 **배움 표시와 아침 PR의 코드가 모두 있다.** `src/config.ts` 가 env 이름을 아는 것만으로는 모자라다. 스위치만 있고 올리는 코드가 없는 판은 켜도 오류 없이 아무것도 하지 않는다. `src/main.ts` 가 `createFrontLearn` 을 부르고, `src/front-learn.ts` 가 배움 표시(`src/front-learn-marks.ts`)와 아침 PR(`src/front-learn-pull.ts`)을 잇는지 본다. PR 닫기는 `src/front-close-pull.ts` 다.
- **지식 저장소:** `main` 에 `lessons/learned.md` 가 있고, `tools/check.py` 가 그 파일을 받는 판이다. 파일이 없으면 봇은 만들지 않고 아침 글로 알린다.
- **지식 글 찾기:** 12.3을 본체까지 켰고 그 절의 확인 말 둘을 지났다.
- **쓰기 App(`frontLearnPull` 을 켤 때만):** 12.4 "켜기 전에 볼 것"의 "쓰기 App의 설치 범위"와 "좁힌 토큰의 거절"을 모두 지났다. **확인하지 않았으면 켜지 않는다.**

**켜기.** 이미지, 감독, 봇, 본체, 아침 PR 차례다. 단계마다 PR을 나누고, 그 단계를 끄는 PR을 먼저 만들어 둔다(5절 "기능을 켜는 PR과 끄는 PR").

1. **되돌릴 이미지 [PR]:** 끄는 PR들을 그 digest로 바꾼다.
2. **배우기 이미지 [PR]:** 스위치는 모두 끈 채 올린다. 감독 로그에 `boot_step step=ledger migratedTo=22` 가 있다. `learning` 줄과 `learned_notes` 줄은 켠 감독만 낸다.
3. **감독 [PR]:** `learn: true`. 감독이 다시 뜨므로 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 한다. 아래 명령이 `감독=[on]` 을 낸다. 감독 로그에 `learning tool=true search=true front=true` 가 있고, 1분쯤마다 `learned_notes waiting=0 …` 줄이 난다. **대화가 한 시간 넘게 없던 때에 감독이 뜨면 이 줄은 한 시간 뒤부터 난다**(`store_sweep sweep=learned … reason=clock_unsettled`). 그때까지는 4번 뒤에 나는 `learned_bundle … notes=0` 으로 저장이 0인 것을 본다. **하나라도 `false` 면 다음 단계로 가지 않는다.**
4. **봇 [PR] [쓰기]:** `frontLearn: true`. 아래 명령이 `배우기=[on]` 을 낸 **뒤에** 9절 "켜기" 3번의 명령으로 봇 파드를 다시 띄운다. 봇 로그에 `gateway_ready` 가 있고 `config_invalid` 가 없어야 한다. `front_learn_mode` 도 한 줄 있다. 아직 배운 것이 없으면 그 밖의 줄은 나지 않는다.
5. **본체 [PR]:** **4번의 `front_learn_mode` 를 본 뒤에만 한다.** 봇이 켜지기 전에 켜면 문장은 저장되는데 배움 표시가 없고, 답이 나간 말을 답장으로 거둘 수도 없다. `learnBodyTools: true` 로 바꾸고 세션 판(`session.profileRevision`)을 쓴 적 없는 새 이름으로 올린다. 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. 세션이 다시 뜨므로 병합 직전에 5절의 같은 확인을 한다. 본체 `command` 의 맨 끝이 `learn` 이다(`authorChangeNotesBody` 를 켰으면 그 뒤에 `change-notes` 가 하나 더 있다). **이 단계부터 문장이 저장된다.** 아래 확인 말 1~4번을 한다.
6. **아침 PR [PR] [쓰기]:** 며칠 지켜본 뒤 `frontLearnPull: true`. `아침=[on]` 을 본 뒤에 봇 파드를 다시 띄운다. 뜰 때 `front_learn_pull_mode`, 아침마다 `front_learn_pull` 한 줄이 난다. `result` 는 아래 표로 읽는다.

- **PR 닫기(`frontClosePull`)는 4번 뒤에 따로 승인을 받아 켠다 [PR] [쓰기].** 봇이 `homelab-smoke` 의 PR을 닫을 수 있게 되어 쓰기가 넓어진다. `닫기=[on]` 을 본 뒤에 봇 파드를 다시 띄운다. 뜰 때 `front_close_pull_mode`, 물을 때 `front_close_ask`, 답한 뒤 `front_close_pull` 이 난다.

```bash
kubectl config current-context
kubectl -n olive-control get deploy supervisor -o jsonpath='감독=[{.spec.template.spec.containers[?(@.name=="supervisor")].env[?(@.name=="OLIVE_LEARN")].value}]{"\n"}'
kubectl -n app-homelab-bot get configmap olive-link-env -o jsonpath='배우기=[{.data.FRONT_LEARN}] 아침=[{.data.FRONT_LEARN_PULL}] 닫기=[{.data.FRONT_CLOSE_PULL}]{"\n"}'
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=10m)"; grep -E 'gateway_ready|config_invalid' <<<"$logs"
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**아침 PR의 결과(`front_learn_pull` 의 `result`).** 문제가 있으면 하루 글에도 한 줄로 적힌다.

| `result` | 뜻 | 할 일 |
|---|---|---|
| `opened`, `extended`, `unchanged`, `nothing`, `closed`, `kept` | 새로 올림, 더하거나 뺌, 그대로, 올릴 것 없음, 남은 문장이 없어 닫음, 아침이 아닌 때에 볼 것이 없음 | 없음 |
| `edited_by_hand`, `ledger_changed` | 사람이 그 PR이나 파일을 고쳤거나, 올리브의 장부가 바뀌었다. 봇은 손대지 않는다 | 그 PR을 병합하거나 닫는다. 다음 아침에 새로 시작한다 |
| `file_missing`, `file_full` | `main` 에 `lessons/learned.md` 가 없거나, 그 파일이 가득 찼다 | 파일을 만들거나 줄인다 |
| `failed` | `code` 가 까닭이다. 3분 뒤 다시 하고, 하루에 세 번까지 한다 | 다음 날에도 나면 `code` 와 `olive_link_learned` 줄을 본다 |

**감독 쪽 줄:** 봇이 물을 때마다 `learned_bundle outcome=…` 이 난다. `learned_page result=malformed` 는 병합된 `lessons/learned.md` 의 꼴이 틀려 찾기에서 통째로 빠졌다는 뜻이다. 그 파일을 고쳐 병합한다.

**확인 말.** 지어낸 사실을 쓴다. 차례대로 한다.

1. **저장:** 지어낸 사실 하나를 보통 말로 알려 준다. 답에 저장한 문장이 적혀 있고, 그 말에 배움 표시가 붙는다. 표시는 늦으면 10분 뒤에 붙는다.
2. **인용은 배우지 않음:** 다른 지어낸 사실을 `>` 로 인용만 하고 "이거 봐 줘"라고 한다. 표시가 붙지 않아야 한다. **붙으면 바로 끈다.**
3. **병합 전에 쓰기:** **세션이 바뀐 뒤**(매일 04:00) 1번의 사실을 묻는다. 맞게 답하고, 아직 병합 전이라는 것과 말한 날을 함께 적는다. 같은 대화에서 물으면 저장한 문장이 아니라 앞말로 답할 수 있다.
4. **거두기:** 1번의 말에 답장으로 "무시해 줘"라고 한다. 표시가 떨어진다. 세션이 한 번 더 바뀐 뒤 다시 물으면 모른다고 답해야 한다. 그 전까지는 오늘 대화에 남아 있을 수 있다.
5. **아침 PR(6번 뒤):** 새 사실을 하나 알려 주고 다음 날을 기다린다. `BRIEFING_TIME` 10분 전에 PR이 하나 생기고, 바뀐 파일은 `lessons/learned.md` 하나이고, 저장소의 검사가 통과한다. 하루 글에 그 문장과 PR 주소가 있다.
6. **병합하지 않고 닫기:** 그 PR을 닫는다. 봇은 10분 안에 알아채고 올리브에 알린다. 그 뒤에 열린 세션은 그 문장을 쓰지 않고, 다음 날 아침에 다시 올라오지 않는다.

**끄기. 차례는 본체 → 봇 → 감독이다.** 아침 PR을 켰으면 그것이 맨 먼저다. 한 PR에 함께 넣어도 된다. **본체가 켜져 있는데 봇을 먼저 끄지 않는다:** 본체는 계속 저장하는데 배움 표시가 멈추고, 답이 나간 말을 답장으로 거둘 수 없다. 본체를 아직 켜지 않았으면 저장된 문장이 없으므로 봇과 감독만 끈다.

**거둘 문장이 있으면 끄기 전에 거둔다.** 본체를 끄면 "배운 거 빼줘"가 듣지 않고, 봇을 끄면 답이 나간 말에 단 답장 "취소"와 "무시해 줘"가 듣지 않는다. **말한 지 7일이 지난 말은 봇이 켜져 있어도 답장으로 거둘 수 없다.** 그런 문장은 본체를 끄기 전에 올리브에게 빼 달라고 한다. 모두 끈 뒤에는 남은 문장을 하나씩 뺄 길이 없다. 답에 쓰이지는 않고, 저마다의 30일이 지나면 지워진다.

1. **아침 PR [PR] [쓰기]:** `frontLearnPull: false`. `아침=[]` 를 본 뒤 봇 파드를 다시 띄운다. **그 전까지 봇은 계속 PR을 올린다.**
2. **본체 [PR]:** `learnBodyTools: false` 와 새 세션 판. 병합 직전에 5절의 확인을 한다. 새 문장은 여기서 멈춘다.
3. **봇 [PR] [쓰기]:** `frontLearn: false`. `배우기=[]` 를 본 뒤 봇 파드를 다시 띄운다.
4. **감독 [PR]:** `learn: false`. 감독이 다시 뜨므로 병합 직전에 5절의 확인을 한다.

- **감독을 끄면 병합한 배운 문장(`lessons/learned.md`)도 찾기에 나오지 않는다.** 지운 문장을 가릴 수 없게 되기 때문이다. 다른 지식 글은 그대로 나온다.
- **끈 뒤에도 남는 것:** 저장한 문장은 저마다의 30일이 지나면 감독이 지운다. 열린 PR은 관리자가 닫는다.
- **`frontClosePull` 은 이 차례와 상관없다.** `false` 로 두고 `닫기=[]` 를 본 뒤 봇 파드를 다시 띄운다.

**이미지를 되돌릴 때는 `learnBodyTools` 와 `learn` 을 끈 뒤에 되돌릴 이미지로만 바꾼다.** 본체 인자를 남긴 채 바꾸면 본체가 81로 끝난다. 12.2의 "본체 이미지를 되돌리기 전에"도 한다.

**급할 때**

- **엉뚱한 것을 배우면 본체만 끈다.** 위 2번이다. 이미 저장한 문장은 그 말에 답장으로 "무시해 줘"라고 해 거둔다. 말한 지 7일이 지난 문장은 이 길로 거둘 수 없고, 감독이 켜져 있는 동안 답에 계속 실린다. 그것까지 바로 멈추려면 위의 켜진 것(아침 PR까지)을 한 PR로 모두 끄고 봇 파드를 다시 띄운다.
- **기다리는 문장은 20개까지다.** 차면 새 문장을 저장하지 않는다(감독 로그의 `learn … reason=full`, 지표 `olive_supervisor_learned_notes{state="waiting"}`). 경보는 없다. 아침 PR을 켜기 전에는 필요 없는 문장을 빼거나 30일을 기다린다.
- **PR만 멈추려면 1번만 한다.** 세션과 감독은 다시 뜨지 않는다.
- **지식 글 찾기(`knowledgeSearch`)를 끄는 PR은 그 값만 바꾸면 렌더가 멈춘다.** 먼저 나오는 글은 `cluster.olive.knowledgeBodyTools는 …` 이다. 본체의 지식 글 찾기가 감독의 찾기에 기대기 때문이고, 그것만 꺼도 배우기의 값에 다시 걸린다. **아래를 한 PR에서 모두 `false` 로 두고 새 세션 판을 올린다.** 병합한 뒤 봇 파드를 다시 띄운다.
  - `knowledgeSearch`, `knowledgeBodyTools`
  - `learn`, `learnBodyTools`, `frontLearn`, `frontLearnPull`
  - `frontRemember`, `rememberBodyTools` 를 켰으면 그것도.
  - `frontClosePull` 과 `frontKnowledgeLookup` 은 켜 두어도 렌더가 받는다.
- **다른 값을 끄는 PR도 걸린다.** `frontKnowledgeLookup`, `memoSearch`, `frontDoor` 를 끌 때는 그 값을 끄는 절(12.3, 12.2, 6절)의 값에 더해 위의 값을 모두 끈다. `knowledgeBodyTools` 나 `memoBodyTools` 만 끌 때는 `learnBodyTools: false` 를 함께 둔다. **`frontPublication` 을 끌 때는 `frontClosePull: false` 를 함께 둔다.**

**미확인:** 시험 클러스터에서 가짜 자격으로 켜고 끄고 되돌리는 것까지만 봤다. 봇과 배운 문장을 주고받는 것, 배움 표시, 아침 PR, 진짜 모델이 무엇을 배울 것으로 고르는지는 보지 않았다.

## 13. 시작 알림을 답과 가르기

맡긴 일이 끝나기 전에 보내는 첫 알림("리뷰를 맡겼어요")을 봇이 답으로 읽으면 일이 끝나기 전에 ✅가 달린다. 켜면 올리브가 그 글의 목적을 `start` 로 보내고, 봇은 그 글을 답으로 세지 않는다. **리뷰와 읽기를 켜기 전에 이것부터 켠다.**

**경고: 봇이 먼저다.** `start` 를 받지 않는 봇은 그 알림을 거절하고, 알림은 사람에게 가지 않으며 안내도 없다. 감독은 봇이 받는지 알지 못하고 렌더와 CI도 보지 않는다.

값은 `platform/root/values-<클러스터>.yaml` 의 `cluster.olive` 아래에 있다. 기본은 둘 다 `false` 다.

| 값 | 켜면 | 켜는 조건 |
|---|---|---|
| `replyStartSend: true` | 감독이 본체가 적은 목적대로 낸다(감독 env `OLIVE_REPLY_START`) | `sessionTarget`, `frontDoor` |
| `replyStartBody: true` | 본체가 시작 알림에 목적을 적는다(본체 init의 인자 `reply-start`. 인자의 차례는 `platform/olive/templates/session-deployment.yaml` 의 본체 `command` 주석) | `session` |

**둘 다 켜야 `start` 가 나간다.** 하나만 켜면 나가는 글은 지금처럼 모두 `answer` 다. 그래서 하나만 켠 값도 렌더가 받는다. 본체가 꺼져 있으면 도구에 목적 칸이 없고, 모델이 그 칸을 적은 호출은 본체가 거절해 다시 답하게 한다.

### 13.1 켜기

**단계마다 PR을 나눈다.** 2~4번은 감독이나 세션이 다시 떠 진행 중 대화가 끊기므로, 병합 직전에 5절 "세션 파드만 바꾸는 PR 병합하기"의 확인을 하고 병합한 뒤에도 그 절의 확인을 한다.

1. **봇:** `start` 를 받는 판(homelab-bot #219부터)이 떠 있고 앞 판의 파드가 없는지 본다(읽기). 아래 명령의 digest가 `apps/homelab-bot/image.yaml` 의 `digest` 와 같고, 그 파일의 `revision` 이 #219를 담은 커밋이어야 한다.
2. **올리브 이미지 [PR]:** olive #294가 든 판으로 감독과 본체를 함께 올린다. 스위치는 둘 다 꺼 둔다. 방법과 **되돌릴 수 없다는 경고(장부 판 21)는 12절과 12.1의 1번**이고, 그 판을 이미 올렸으면 건너뛴다. 앞 판의 감독은 `OLIVE_REPLY_START` 를 말없이 지나치고, 앞 판의 본체는 `reply-start` 에 81로 끝나 세션이 서지 않는다. CI는 이것을 보지 않는다.
3. **감독 [PR]:** `replyStartSend: true`. 감독 로그에 `reply_start` 가 `mode=on` 으로 있다. 본체가 아직 목적을 적지 않아 나가는 글은 그대로다. **4번과 한 PR에 넣어도 된다.** 한쪽만 먼저 뜬 동안에도 나가는 글은 모두 `answer` 이고, 대화가 끊기는 횟수가 한 번으로 준다. 끌 때도 둘을 한 PR로 되돌린다.
4. **본체 [PR]:** `replyStartBody: true` 로 바꾸고 세션 판(`session.profileRevision`)을 쓴 적 없는 새 이름으로 올린다. 인자만 바꾼 PR에서 빠뜨린 판은 CI가 막지 않는다. 본체 `command` 의 맨 끝이 `reply-start` 다("기억해 둬"를 켰으면 그 뒤에 `remember` 가, `forgetBodyTools`(9.1)를 켰으면 그 뒤에 `forget` 또는 `askForgetBodyTools`(9.4)를 켠 경우 `ask-forget` 이, `learnBodyTools`(12.5)를 켰으면 그 뒤에 `learn` 이, `authorChangeNotesBody` 를 켰으면 맨 끝에 `change-notes` 가 더 있다).

```bash
kubectl config current-context
kubectl -n app-homelab-bot get pods -o jsonpath='{range .items[*]}{.metadata.name}{range .spec.containers[*]} {.name}={.image}{end}{"\n"}{end}'
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"; grep -w reply_start <<<"$logs" | tail -1
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**켠 뒤 볼 것:** 진단을 하나 부탁한다.

- **성공 모양:** 시작 알림이 채널에 나온 뒤에도 부탁에 👀가 남아 있고, 결과가 온 뒤에 ✅로 바뀐다.
- **시작 알림이 나오지 않는다:** 봇이 거절한 것일 수 있다. 봇 로그의 `olive_link_output_recorded` 에 `reason` `purpose_start` 가 있으면 봇이 앞 판이다. 13.2의 1번을 한다.
- **결과가 왔는데 ✅가 없다:** 본체가 답을 `start` 로 잘못 적었을 수 있다. 글은 보이고, 답이 더 없으면 👀는 두 시간 뒤 지워진다. 되풀이되면 13.2의 1번을 한다.

### 13.2 끄기와 되돌리기

1. **감독 [PR]:** `replyStartSend: false`. 감독이 다시 뜨므로 병합 직전에 5절의 확인을 한다. 새로 뜬 감독의 로그에 `reply_start` 가 없다. **문제를 멈추는 데는 이것으로 된다.** 본체만 켜진 채로 두어도 모든 글이 `answer` 로 나간다.
2. **본체 [PR]:** `replyStartBody: false` 와 새 세션 판. 본체 이미지를 되돌릴 때는 이것이 먼저다. 켠 채 앞 판의 본체를 올리면 81로 끝난다.
3. **이미지나 봇을 되돌릴 때는 이미 낸 알림이 모두 끝났는지 본다(읽기).** 스위치를 꺼도 이미 낸 `start` 는 `start` 로 남는다. **올리브를 정지하기 전에 본다.** 봇은 글의 내용을 떠 있는 감독에게 물어 게시하므로, 정지한 동안에는 원문이 만료될 때까지(길어야 168시간) 끝나지 않는다. 급해서 이미 정지했으면 게시되지 않은 알림을 잃을 수 있는 것을 알고 되돌린다.
   - 5절 "세션 파드만 바꾸는 PR 병합하기"의 게시 대기 명령을 돌린다. **0이면 통과**다. 시작 알림과 답을 모두 센다.
   - **봇 로그의 수를 견주어 가르지 않는다.** 앞 파드가 받은 글을 지금 파드가 게시하면 끝난 수에만 들어가, 남은 글이 있어도 받은 수와 끝난 수가 같아진다.
4. **되돌리는 PR [PR]:**
   - **봇:** 1번이 반영된 뒤에 되돌린다. 앞 판의 봇도 이미 받아 둔 알림은 게시한다. 올리브는 켜 둔다.
   - **감독:** olive #294 앞 판의 감독은 `start` 로 낸 글의 내용을 주지 못해, 게시되지 않은 알림은 사라진다. **olive #287보다 앞 판으로는 되돌릴 수 없다**(12절 경고). 감독과 본체 이미지는 함께 되돌리고 세션 판도 새 이름으로 올린다. 본체 이미지를 따로 적지 않은 클러스터는 같은 이미지를 쓰므로, 시험 클러스터에서도 켰으면 그쪽의 2번도 먼저 한다. **다른 인자도 켜 두었으면 2번 대신 12.2의 "본체 이미지를 되돌리기 전에"를 한다.** 번호로 가르지 않는다: olive #296은 #293보다 뒤지만 인자 `search-memory` 를 모른다.

**급해서 현관(`frontDoor`)부터 꺼야 하면** 그 PR에서 `replyStartSend: false` 로 둔다. 켠 채면 root 렌더가 멈춘다. `replyStartBody` 는 켜 두어도 된다.

**해 본 것:** 2026-12-28에 시험 클러스터(homelab #1877)와 운영(homelab #1898)에서 켰다. 운영의 확인 말에서 모델이 시작 알림의 목적을 맞게 적어, 시작 알림에는 ✅가 붙지 않고 결과 뒤에 붙었다. **미확인:** 모델이 늘 맞게 적는지는 재지 않았고, 되돌리기는 어느 클러스터에서도 해 보지 않았다.

## 14. 구독 계정이 막혔다는 경보가 왔을 때

**계정 바꾸기를 켠 클러스터에서만 온다**(`platform/observability/stack/vmalert/rules/olive-account.yaml`). 먼저 `homelab olive account list --apply` 로 계정마다의 상태와 역할마다 다음에 쓸 계정을 본다. 글은 "쓸 수 있는 다음 계정이 있으면"까지만 말하고, 실제로 넘어갔는지는 확인하지 않는다.

| 경보 | 뜻 | 할 일 |
|---|---|---|
| `OliveAccountAllBlocked` | **본체가 쓸 계정이 없어 새 대화를 받지 못한다** | 목록에서 까닭을 본다. 잠김과 거절은 아래 두 줄대로 풀고, 한도뿐이면 다시 확인할 시각까지 기다린다 |
| `OliveAccountLocked` | 토큰이 거절돼 그 구독만 잠겼다 | 토큰을 고친 뒤 `homelab olive account unlock <계정> --apply` [쓰기]. **토큰만 바꿔서는 잠금이 풀리지 않는다.** 고정 계정의 토큰은 4절 1~5번으로 바꾼다. 더한 계정은 4절 1~2번에서 **토큰 블록의 `--path` 와 발급 기록 블록의 `ALIAS` 를 함께** 그 별칭으로 바꿔 넣고(하나만 바꾸면 다른 계정의 토큰이나 기록을 덮어쓴다) `extraAccounts` 의 판 이름을 새로 적는다(11.1의 2번 명령은 있는 값을 덮어쓰지 않는다) |
| `OliveAccountRefused` | 접근 정책이나 결제로 거절됐고 아직 풀지 않았다. **풀 때까지 그 역할은 자동으로 다른 계정으로 넘어가지 않는다.** 직접 고른 계정으로 일하고 있을 수는 있다 | 4절 표의 `oauth_org_not_allowed`·`account_on_hold`·`billing_error` 줄대로 계정을 고친 뒤 `homelab olive account resume <계정> <역할> --apply` [쓰기]. 역할은 글의 명령에 있다 |
| `OliveAccountMoved` | 본체 차례의 맨 앞 계정이나 본체에 직접 고른 계정이 사용 한도에 걸렸다 | 할 일이 없다. 한도가 풀리면 스스로 돌아온다. 직접 고른 계정은 고른 기한 안에 풀려야 돌아온다 |

- **고치지 않고 풀면** 다음 실제 일에서 다시 막히고 새 글이 온다. **1분 안에 다시 막히면 새 글이 없을 수 있다.** 푼 뒤 첫 일이 끝나면 `homelab olive account list --apply` 로 본다.
- **같은 일로 `OliveModelAuthFailed` 와 글이 둘 올 수 있다.** 다음 계정의 정상 턴에 그 경보가 풀려도 잠긴 계정은 그대로다. 이 절의 명령으로 푼다.
- **`OliveModelTokenRefused` 가 함께 올 수 있다.** 본체가 쓰는 계정의 토큰이 끊긴 같은 일이면 할 일은 한 번이다.
- **넘어감과 모두 막힘이 함께 올 수 있다.** 글의 계정은 한도이고 나머지도 막힌 것이다. 모두 막힘부터 본다.
- **되풀이:** 걸릴 때와 풀릴 때 한 번씩이고, 5일 넘게 이어지면 5일마다 한 번 더 온다.
- **함정: 해소 글이 늦을 수 있다.** 잠김과 거절은 푼 뒤 몇 분이면 온다. 넘어감은 길면 다시 확인할 시각의 24시간 뒤다. **모두 막힘은 마지막으로 막힌 때의 24시간 뒤이고, 그 안에 또 막히면 새 글이 없다.** 지금 풀렸는지는 목록으로 본다.
- **함정: 해소 글이 풀렸다는 뜻이 아닐 수 있다.** 계정 바꾸기를 끄거나 올리브를 정지해 줄이 24시간 그치면 막힌 채로도 해소 글이 온다. 직접 고른 계정의 한도 글은 고른 기한이 끝나거나, `homelab olive account auto` 로 지우거나, 다른 계정을 골라도 풀린다.
- **함정: 글의 계정이 `hidden` 이면 글의 명령을 그대로 쓸 수 없다.** 감독이 비밀로 보이는 별칭들을 이 이름 하나로 합친 것이다. 그런 별칭은 등록에서 거절하므로 장부에만 남은 옛 이름일 때만 나온다. 진짜 이름은 목록에서 `등록에 없음` 이 붙은 줄을 본다. 그 이름이 토큰이면 공개 저장소에 적혔던 것이니 정지하고(5절) 철회한다.
- **글이 오지 않는 것:** 진단에 직접 고른 계정의 한도, 맨 앞도 직접 고른 것도 아닌 계정의 한도, 진단이 쓸 계정만 모두 막힌 것.

감독이 내는 줄은 아래로 본다(읽기). `1` 인 칸이 막힌 것이고, 줄이 없으면 계정 바꾸기가 꺼져 있거나 감독이 장부를 읽지 못한 것이다.

```bash
kubectl config current-context
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor --since=5m)"
grep -E ' account_watch(_main)? ' <<<"$logs" | tail -10
```

**미확인:** 실제 막힘에서 이 경보가 울리는 것과 Telegram 글을 보지 못했다. 규칙의 시험과 줄의 변환 시험으로만 확인했다.

## 15. 봇이 말을 받지 못했다는 경보가 왔을 때

**최근에 봇에게 한 말 가운데 반응도 답도 없는 것을 다시 보낸다.** 경보는 `HomelabBotFrontWordDropped` 다(`platform/observability/stack/vmalert/rules/bot.yaml`). 글에 적힌 시각은 실패를 알아챈 때라, 바로 앞의 말부터 본다. **DB가 끊겼던 때는 돌아온 시각이 적히므로 끊긴 동안의 말까지 본다.** **반응이나 답이 있는 말은 다시 보내지 않는다.** 이미 접수된 말이라 같은 일을 두 번 하게 된다.

- **뜻은 "받지 못했거나, 받았는지 모름"이다.** 접수가 끝나고 응답만 잃은 말도 센다. 봇은 그 말을 다시 해 보지 않고 안내도 하지 않는다.
- **글은 해소를 알리지 않는다.** 1분 안에 이어서 잃은 말은 글 하나로 오고, 그 뒤에 또 잃으면 새 글이 온다. 글이 하나여도 다시 보낼 말은 여럿일 수 있다.
- **함정: 새로 잃은 말 없이 한 번 더 올 수 있다.** 하루 안에 이 경보가 이미 왔고 그 시각 무렵에 한 말이 없으면 할 일이 없다.

까닭은 봇 로그에서 아래 이름으로 찾는다(읽기). 말의 글은 로그에 없다.

| 이름 | 보는 것 |
|---|---|
| `front_word_dropped` | 접수하다 실패한 때 |
| `discord_event_failed` | 그때의 오류 이름 |
| `discord_rest_slow` | Discord 조회가 오래 걸린 단계 |

```bash
kubectl config current-context
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot --since=3h)"
grep -E 'front_word_dropped|discord_event_failed|discord_rest_slow' <<<"$logs" | tail -20
```

봇이 그 사이 다시 떴으면 이 명령에는 앞 파드의 줄이 없다.

**남는 것:**

- **정한 두 채널(대화, 알림)에 쓴 말은 Discord 조회 때문에 잃지 않는다.** 봇이 그 채널을 Discord에 묻지 않는다.
- **DB가 잠깐 끊긴 때의 말과, 스레드에서 Discord 조회가 실패한 때의 말은 받지 못한다.** 다시 해 보지도 않는다.
- **함정: 잃은 말 뒤에 쓴 "취소"는 그 말이 아니라 그 앞의 부탁을 거둘 수 있다.** "취소"를 썼으면 앞의 부탁이 거둬졌는지 보고, 필요하면 그 부탁도 다시 보낸다.
- **함정: 봇이 실패를 센 뒤 30초쯤 안에(DB가 끊겼으면 돌아오기 전에) 다시 뜨면 경보가 오지 않을 수 있다.** 반응도 답도 없는 말이 보이면 경보가 없어도 다시 보낸다.

**미확인:** 실제로 잃은 말에서 이 경보가 울리는 것과 Telegram 글을 보지 못했다. 규칙의 시험으로만 확인했다.
