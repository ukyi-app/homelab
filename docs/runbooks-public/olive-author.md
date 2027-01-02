# 올리브 작성과 리뷰: 켜고 끄기

작성(`author`, 코드 변경을 만드는 작업자)과 리뷰(`reviewer`, 그 변경이나 공개 PR을 작성과 다른 Claude 모델이 도구 없이 한 번 보는 작업자)를 켜고 끄는 순서다. 앞에서부터 한 단계씩 따라 하고, 한 단계의 "바로 볼 것"이 맞을 때만 다음으로 간다.

- **리뷰(3절)는 3.1의 조건이 채워지기 전에는 켜지 않는다.** `platform/olive/values.yaml` 의 `reviewer.image.digest` 가 비어 있으면 올린 리뷰 이미지가 없는 것이고, 켠 렌더가 멈춘다. 실행기만 작성과 함께 먼저 띄울 수는 있다(3.1의 "함께").
- **리뷰의 통과는 안전하다는 보증이 아니다.** 모델은 다르지만 같은 회사의 것이라 같은 실수를 함께 놓칠 수 있다. 병합 전에 사람이 보는 일을 줄이지 않는다.
- **작성도 1절의 조건이 모두 맞아야 시작한다.** 하나라도 모르면 "아니오"로 친다.
- **진행 중인 대화가 끊긴다.** 켜기 네 단계와 끄기 모두 감독이나 세션 파드가 다시 뜬다. 대화가 없는 때에 한다. **감독이 다시 뜨는 단계는 도는 작업까지 실패로 끝내므로** 그때마다 [직전 확인](#감독을-다시-띄우기-직전에)을 한다.
- **작성만 켜면 결과는 보관한 변경 묶음까지다.** 대상 저장소는 시험용 하나(`ukyi-app/homelab-smoke`)이고 PR은 만들지 않는다. **본체에 자체 리뷰의 도구를 주면 초안 PR을 부탁하는 길도 함께 열린다**(3.1의 6).
- 값 하나하나의 뜻과 함정은 `platform/olive/values.yaml` 의 `author`, `reviewer` 주석에 있다. 올리브 자체를 켜고 끄기, 토큰 바꾸기, 자리 풀기는 [olive-prod.md](olive-prod.md), 시험 클러스터의 세션은 [olive-session.md](olive-session.md)다.

표시: **[PR]** 관리자가 검토하고 병합한다. **[Infisical]** 비밀 저장소에 쓴다. **[쓰기]** 클러스터를 바꾼다. 셋 다 관리자가 하고, 병합과 쓰기는 `approvals.md` 에 줄로 남긴다. 표시가 없으면 읽기다.

클러스터: 운영은 `CLUSTER=prod`, kubectl 문맥 `homelab`. 시험 클러스터는 `CLUSTER=vm`, 문맥 `homelab-vm`. `kubectl` 이나 `homelab` 을 부르기 전에 `kubectl config current-context` 로 확인한다.

**PR을 병합할 때마다 반영부터 본다.** 병합 직후의 `Synced` 와 `successfully rolled out` 은 옛 커밋의 것이다. 아래 출력이 `Synced`, `Succeeded` 이고 두 커밋이 모두 병합 커밋(또는 그 뒤의 main)일 때 "바로 볼 것"으로 간다.

```bash
kubectl -n argocd get application olive -o jsonpath='{.status.sync.status} {.status.sync.revision} {.status.operationState.phase} {.status.operationState.syncResult.revision}{"\n"}'
```

**4.4로 꺼 둔 대상이 있으면 `OutOfSync` 로 남을 수 있다.** 그 대상의 네임스페이스와 저장 공간(PVC)을 일부러 남기기 때문이다. `Succeeded` 와 두 커밋이 맞는데 `OutOfSync` 이면 남은 차이를 본다.

```bash
kubectl -n argocd get application olive -o jsonpath='{range .status.resources[*]}{.status} {.kind} {.namespace}/{.name}{"\n"}{end}' \
  | grep -v '^Synced '
```

- **성공 모양:** 꺼 둔 대상의 `OutOfSync Namespace /olive-<대상>` 과 `OutOfSync PersistentVolumeClaim olive-<대상>/executor-store` 뿐이다. 그러면 `Synced` 로 치고 "바로 볼 것"으로 간다. 이 둘은 지우지 않는다.
- **다른 줄이 하나라도 있으면 멈춘다.** 켜져 있는 대상의 네임스페이스나 PVC도 다른 줄이다. 병합 직후라 지우는 중일 수 있으니 잠시 뒤 다시 보고, 그대로면 다음 단계로 가지 않는다. 아무 줄도 없으면 차이를 읽지 못한 것이니 역시 멈춘다.

**켜는 순서(2절, 3절)는 2026-12-30~31에 운영에서 진짜 자격으로 했다. 공개 PR 리뷰를 켜는 것은 빼고다.** 그 전에 2026-12-29에 시험 클러스터에서 가짜 자격으로 해 봤다(6.3의 넣기 포함). 두 실행기의 재시작 순서([olive-restart-check.md](olive-restart-check.md) 2절, D-283)는 2026-12-30에 같은 클러스터에서 통과했다. 끄는 순서(4절)는 운영에서 해 본 적이 없고 시험 클러스터에서 급한 끄기와 초안 PR 끄기만 봤다. 6절의 나머지 블록(6.3의 빼기 포함)은 가짜 `infisical`, `kubectl` 로만 돌려 봤다. 시험 클러스터에서 먼저 하고, 다르게 된 것이 있으면 이 문서부터 고친다.

## 감독을 다시 띄우기 직전에

**작업자가 도는 동안 감독이 다시 뜨면 그 작업은 실패로 끝난다.** 새로 뜬 감독은 앞에서 돌던 실행의 임대를 이어 주지 않고, 실행기는 임대(최대 30초)가 끝나면 그 실행을 멈춘다. 자리가 하나라 리뷰의 값만 바꿔도 돌고 있던 작성, 진단, 격리 읽기가 끊긴다.

**할 것:** 이 문서가 "직전 확인"이라고 적은 병합과 재시작의 바로 앞에서 한다. 감독을 바꾼 PR을 되돌릴 때도 같다.

1. 새 부탁을 멈추고, 보낸 말마다 최종 답이 온 것을 본다. "시작했다"는 알림은 최종 답이 아니다. 자동 진단을 쓰는 클러스터는 `homelab bot auto-diagnosis off --apply` 로 잠시 끈다(`cli/README.md`).
2. 4.2의 두 명령을 그 차례로 부른다. **감독이 다시 뜨는 클러스터마다 따로 한다.** 두 명령은 지금 kubectl 문맥의 클러스터 하나만 본다. 출력의 `대상` 줄로 어느 클러스터인지 확인한다.
3. 모두 통과하면 **바로** 병합하거나 다시 띄운다. 새 감독이 뜰 때까지 부탁을 보내지 않는다. 껐던 자동 진단은 그 뒤에 켠다.

**함정: 시험 클러스터만 켜는 PR도 운영 감독을 다시 띄울 수 있다.** `platform/olive/values.yaml` 의 `image.digest` 와 `diagnosis.profileRevision` 은 덮어쓰지 않은 클러스터가 함께 쓴다. 작성이나 읽기 이미지를 바꾸며 `diagnosis.profileRevision` 을 올리면 운영에서 돌던 진단까지 끊긴다. 렌더의 감독 Deployment가 바뀌는 클러스터를 모두 센다.

**바로 볼 것:** 첫 명령의 감독 줄에 `대기 0`, 둘째 명령의 머리 줄에 `작업자 자리 사용 가능: 예` 가 있다. 4.2와 달리 역할을 가리지 않는다. 종료 코드로는 알 수 없다. 작업이 돌고 있어도 0이다.

**이상하면 할 것:** 명령이 실패했거나, `목록이 잘렸다` 는 줄이 있거나, `아니오` 나 `모름` 이면 **병합도 재시작도 하지 않는다.** 기다렸다가 둘 다 다시 부른다. 자리가 비었는데 `대기` 가 줄지 않으면 만료된 부탁일 수 있으니 관리자에게 묻는다.

**남는 틈:** 확인한 뒤 감독이 바뀔 때까지(PR은 Argo CD가 반영할 때까지) 시작한 작업은 끊긴다. 교체 뒤에 답이 없는 말은 다시 부탁한다. **이 틈을 막으려고 올리브를 정지하지 않는다.** 정지는 감독과 실행기를 함께 내려 도는 작업을 똑같이 끊고, `sandbox` 까지 잠그고, 감독이 없어 이 확인도 다시 할 수 없게 한다. 다른 까닭으로 이미 정지했거나 감독이 0인 클러스터는 이 확인을 건너뛴다.

## 1. 켜기 전 조건

### 1.1 관리자가 먼저 정할 것

**할 것:** 다섯을 정해 켜는 PR 본문에 적는다.

1. **작성을 켜는 승인.** 올리브를 켠 승인에 들어 있지 않다. 리뷰 실행기를 함께 띄우면(3.1) 그것도 따로 승인받는다.
2. **중계가 쓸 계정 별칭.** 감독과 같은 별칭(`platform/olive/values.yaml` 의 `supervisor.account.name`)이면 새로 발급할 것이 없다. 대신 구독 사용량을 함께 쓴다. 중계만의 별칭이면 6.2로 토큰을 먼저 넣는다.
3. **실행 하나의 토큰 예산**(`author.limits.runTokens`). 장부에 적는 양이고 도는 실행을 멈추지 않는다. 멈추는 값은 따로 있다(3.7).
4. **시험 클러스터에 넣을 진짜 자격.** `accountRevision` 이 `vm-fake-` 로 시작하면 가짜 토큰이라 **대화에도 작성에도 답이 오지 않는다.** 이번에 쓸 자격의 승인, 넣는 길(6.2), 새 판 이름, 거둘 때를 정한다. 앞 회차의 승인은 끝났다. 정하기 전에는 시험 클러스터에서 2.1의 대화 확인을 통과할 수 없다.
5. **한 클러스터에서만 끌 때 우는 경보를 어떻게 할지**(4.4).

하나라도 정하지 못했으면 시작하지 않는다.

### 1.2 이미지와 승인 방식

**할 것:** 아래를 하나씩 확인한다.

1. **올리브 이미지.** 감독, 본체, 작성 이미지가 작성 배정을 담은 **같은 olive 커밋**의 빌드다. 커밋이 달라 검증 명령의 판이 갈리면 작성 결과가 `unverified`(까닭 `commands_changed`)로 끝난다. 그 커밋의 `src/supervisor/roles/policy.ts` 에서 `code_author` 의 대상 이름이 `author` 여야 한다.
2. **현관(봇)의 저장소 기준 조회.** 그 클러스터의 `cluster.olive.frontBaseLookup` 이 `true` 이고, 지금 떠 있는 봇이 이 스위치를 아는 판이며 그 값으로 떴고(값을 바꾼 뒤 다시 띄우는 법은 olive-prod.md 9절 켜기 3번), 봇 정책의 `change` 절이 대상 저장소를 허용한다. 봇의 `CHANGE_PR_ENABLED` 는 이 조회에 필요 없다.
3. **승인 방식.** 봇의 코드가 변경 승인을 관리자의 **이번 메시지 ID나 버튼**에 묶는다. 앞 대화나 인용만으로는 실행되지 않는다는 시험 결과도 있어야 한다. 올리브는 입력의 ID와 출처만 보므로, 본체가 인용 속의 옛 부탁을 이번 부탁으로 잘못 옮기는 것은 막지 못한다.

**바로 볼 것:** 셋에 모두 "예"라고 답하고, 근거로 삼은 커밋과 시험 결과를 켜는 PR 본문에 적었다. 아니면 시작하지 않는다. 기준 조회가 안 되는 채로 켜면 작성 부탁마다 `base_unavailable` 로 끝난다.

### 1.3 앞 대화, 입력 판, 잊기

**할 것:** `platform/root/values-<클러스터>.yaml` 에서 `frontHistory`, `frontInputVersion`, `frontForget` 을 보고, 봇의 기동 로그와 견준다. 값만 바꾸면 떠 있는 봇은 옛 값으로 돈다.

```bash
kubectl config current-context
logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot)" &&
  grep -E '"event":"(olive_link|front_input_version|front_history_mode|front_forget_mode|task_gate)"' <<<"$logs"
```

- **`olive_link` 줄과 그 뒤의 `task_gate` 줄 가운데 하나라도 없으면 확인하지 못한 것이니 멈춘다.** 봇은 뜰 때 이 둘을 늘 한 번씩 내고, 켠 스위치의 줄은 그 사이에 낸다.
- 둘 다 있으면 켠 스위치마다 사이에 한 줄이 있고, 줄이 없는 것은 꺼짐(판 1)이다. "잊어 줘"는 `front_forget_mode` 의 `mode` on이다.
- **로그가 값과 다르면 멈춘다.** 봇이 옛 값으로 떠 있는 것이다.

**바로 볼 것:** 첫째가 "예"면 켜지 않는다. 둘째가 "예"면 관리자에게 묻고 답을 받은 뒤에만 넘어간다.

- **`frontHistory: true` 에 `frontInputVersion: 1` 인가.** 앞 대화와 입력 판에서는 이 조합만 안 된다.
- **"잊어 줘"가 켜져 있는가.** 켜져 있으면 묻기 전에 **아래 두 감독이 모두 olive #313을 담은 판인지** 본다. olive 커밋에서 `git grep -c peekForgottenBesideStrict <커밋> -- src/supervisor/frontdoor/candidates.ts` 가 줄을 내면 담은 것이다.
  - **2.1에서 올릴 이미지:** 그 이미지를 지은 olive 커밋으로 본다.
  - **작성을 켜기 직전의 실제 감독:** 2.2의 병합 직전에 다시 본다. 2.1이 감독을 바꾸므로 앞에서 본 것으로 대신하지 않는다. 떠 있는 `supervisor` 의 digest와 그 커밋을 보는 법은 olive-prod.md 9.1절 "켜기 전 조건" 1번에 있다.
  - **하나라도 담지 않았거나 모르면 작성을 켜지 않는다.** 같은 세션의 다른 말로 만든 변경에 옮겨진 잊은 내용이 PR로 나갈 수 있다.
  - **두 기능을 켠 채 이미지를 되돌릴 때도 같다.** 되돌릴 커밋이 담지 않은 판이면 작성을 먼저 끈다(4절).
  - **둘 다 담았으면 이것을 함께 알린다:** 말 하나를 잊으면 그 세션에서 맡겨 아직 올라가지 않은 변경이 상관없는 것까지 모두 버려져, 다시 부탁해야 한다. 현관이 이미 다 받은 변경은 PR이 될 수 있다.

**이상하면 할 것:** 앞 대화를 끄거나 판을 2로 올린 뒤 다시 온다(olive-prod.md 9절). **렌더와 CI는 금지 조합을 막지 않는다.** 판 1은 앞 대화를 인용 칸에 섞어, 본체가 옛말과 이번 말을 가르지 못한다.

### 1.4 비밀 두 자리 [Infisical]

**할 것:** 2.2 PR을 병합하기 **전에** 둘 다 있어야 한다.

- `/olive/executors/author/EFFECT_SIGNING_KEY`: 작성 실행기만 쓰는 서명 키. 6.1 블록을 `TARGET=author` 로 돌린다. **껐다가 다시 켤 때는 돌리지 않는다.** 있던 키와 보관한 공개 키 파일을 그대로 쓴다.
- `/bot-accounts/<별칭>/CLAUDE_CODE_OAUTH_TOKEN`: 모델 중계가 쥘 계정의 토큰. 1.1의 2에서 정한 대로 6.2를 따른다.

**바로 볼 것:** 6.1의 마지막 줄이 `서명 키 끝:` 이다. 공개 키 파일은 2.3에서 쓰고 다시 켤 때도 쓰므로 지우지 않는다.

**이상하면 할 것:** 블록이 낸 까닭을 고치고 다시 한다. 비밀이 없는 채로 병합하면 olive Application이 멈춰 **감독과 세션의 새 변경까지** 기다린다. 폴더가 없으면 ClusterSecretStore에서, 키만 없으면 ExternalSecret에서 멈춘다. 이미 떠 있는 대화 파드는 내려가지 않는다. 비밀을 넣으면 풀린다. 첫 동기화는 2.2를 병합한 뒤에 확인한다.

## 2. 작성 켜기

네 단계다. 2.1, 2.2, 2.4는 **PR 하나씩**이고 2.3은 클러스터에서 한다. 앞 단계가 클러스터에 반영된 뒤 다음으로 간다.

### 2.1 이미지 올리기 [PR]

**할 것:** `platform/olive/values.yaml` 에서 넷을 함께 바꾼다: `image.digest`, `session.body.image.digest`, `author.image.digest`, `session.profileRevision`.

시험 클러스터만 켤 때는 감독, 본체, 세션 판을 공용 값에 적지 않는다. `platform/root/values-vm.yaml` 의 `cluster.olive.imageDigests` (`olive`, `body`)와 `profileRevisions.session` 에 적는다. 공용 값을 바꾸면 켜지 않은 클러스터도 다시 뜬다. `author.image.digest` 는 켠 클러스터에만 렌더되므로 공용 값에 적는다. 같은 이미지를 운영에도 올릴 때 이 덮어쓰기를 비운다. 이미 적혀 있던 작성 이미지를 바꿀 때는 `diagnosis.profileRevision` 도 올리고, 시험 클러스터의 `roleProfiles.isolated_reader.revision` 을 그 클러스터가 쓰는 진단 판에 맞춘다(3.7의 켜기 2번).

**병합 직전:** 감독이 다시 뜬다. [직전 확인](#감독을-다시-띄우기-직전에)을 한다. "잊어 줘"를 켠 클러스터면 올릴 커밋이 1.3의 조건에 맞는지도 본다.

**바로 볼 것:** 두 명령이 모두 `successfully rolled out` 으로 끝나고, 짧은 대화 한 번에 답이 온다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
kubectl -n olive-session rollout status deploy/session --timeout=10m
```

**이상하면 할 것:** PR을 되돌린다. 2.2로 가지 않는다. 작성을 모르는 감독은 오류 없이 작성만 꺼진 채 뜨므로, 여기서 멀쩡해 보여도 커밋(1.2의 1)을 다시 본다.

### 2.2 감독과 실행기 [PR]

**할 것:** 한 PR에서 함께 바꾼다. **다른 클러스터가 이미 켜져 있으면 1과 4는 끝나 있다.** 2, 3, 5만 본다.

1. `platform/olive/author-target.yaml` 의 줄을 `targets.yaml` 의 **session 줄 바로 뒤**로 옮기고 `start: true` 로 바꾼다. 원래 파일은 지운다.
2. `author.limits.runTokens`, `author.relay.account`, `author.relay.image.digest` 를 채운다. 중계 digest는 `platform/sandbox/values.yaml` 의 `task.image` 에서 `@` 뒤의 `sha256:…` 만 옮긴다.
3. `tools/olive-pki/status.sh` 의 `approved_secrets` 에서 켜는 클러스터에 `olive-author/olive-tls` 를 더한다. 관리자가 승인하는 읽기 목록이다.
4. 경보 규칙(`platform/observability/stack/vmalert/rules/olive.yaml`, 시험 `tests/olive.test.yaml`)과 CLI 시험(`cli/test/commands/olive.test.ts` 의 대상 목록과 정지 대상 수)을 새 줄에 맞춘다.
5. `cluster.olive.author: true`. **`authorBodyTools` 는 `false` 그대로 둔다.**

**병합 직전:** 감독이 다시 뜬다. [직전 확인](#감독을-다시-띄우기-직전에)을 한다. **1.3의 봇 로그를 다시 보고, "잊어 줘"가 켜져 있으면 떠 있는 감독의 판도 본다.**

병합한 뒤 관리자 CLI를 `cli/README.md` 머리의 명령으로 다시 설치한다. 옛 CLI는 새 대상을 켜지도 멈추지도 못한다.

**바로 볼 것:** 감독이 `successfully rolled out` 이고, 다음 줄에 `"target":"author"` 가 있고, 나머지 두 줄의 끝이 `SecretSynced` 다. 실행기가 0개인 것은 정상이다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
kubectl -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_TARGETS")].value}{"\n"}'
kubectl -n olive-author get externalsecret olive-effect-signing-key -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
kubectl -n olive-author-relay get externalsecret author-relay-credential -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
```

**이상하면 할 것:** 1.4의 폴더와 키 이름을 본다. 감독의 대상 표에 `author` 가 없으면 2.3으로 가지 않는다. 줄부터 넣으면 감독이 93으로 끝난다. 이 확인은 **처음 한 번**에만 맞다. 한 번 동기화된 뒤에는 원본이 사라져도 Application이 Healthy일 수 있고 마지막 값이 남는다. 값을 바꾼 때에는 앞의 시각이 바꾼 뒤인지까지 본다.

### 2.3 실행기 띄우고 등록하기 [쓰기] [Infisical]

**할 것:** 차례를 바꾸지 않는다.

1. `homelab olive start --only author` 로 계획을 보고, `--apply` 를 붙여 켠다. 0은 켜짐, 3은 아직 준비 전(같은 명령을 다시 부른다)이다. 1은 출력의 까닭부터 본다. "켠 적이 있다"는 표식만 남았으면 15분 뒤 경보가 운다.
2. 6.3 블록을 `TARGET=author OP=add` 로 돌린다. 감독의 대상 표와 진단 등록을 확인하고, 저장소 ID를 읽어 등록표에 줄을 넣고, 동기화까지 본다.
3. 마지막 줄이 `등록표 끝:` 일 때만, [직전 확인](#감독을-다시-띄우기-직전에)을 하고 감독을 다시 띄운다. 감독은 등록표를 뜰 때 한 번만 읽는다.

```bash
kubectl -n olive-control rollout restart deploy/supervisor
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"
for e in author_tools worker_executors; do grep " $e " <<<"$logs" | tail -1; done
```

**바로 볼 것:** 둘 다 맞아야 한다. `author_tools` 줄이 `linked=true authorExecutors=1` 이고, **마지막** `worker_executors` 줄의 `missing` 과 `policyMismatch` 에 `executor/code_author/` 가 없다. `linked` 는 등록됐다는 뜻일 뿐이라 실행기가 붙었는지는 뒤의 줄로 본다. 그 줄이 아직 없으면 복원이 끝날 때까지 기다린다.

**이상하면 할 것:** 2.4로 가지 않는다. 감독이 뜨지 않으면 5절의 "감독이 93"을 본다. `missing` 에 있으면 작성 실행기 파드와 로그를, `policyMismatch` 에 있으면 실행기와 감독의 이미지와 프로필 판을 본다.

### 2.4 본체에게 도구 주기 [PR]

**할 것:** `cluster.olive.authorBodyTools: true` 로 바꾸고 세션 판을 올린다(공용 `session.profileRevision`, 시험 클러스터만이면 `profileRevisions.session`). **2.2와 한 PR에 넣지 않는다.** 2.3이 끝나기 전에 켜면 본체가 변경을 맡길 수 있다고 말하고 늘 거절당한다.

**바로 볼 것:** 배포가 끝나고, 출력에서 `65532` 바로 뒤의 인자가 `author` 다. 격리 읽기의 도구도 켰으면 그 뒤에 `reading` 이 하나 더 있다. 그다음 시험 저장소에 작은 변경 하나를 부탁해 변경 묶음이 보관됐다는 답을 받는다.

```bash
kubectl -n olive-session rollout status deploy/session --timeout=10m
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**이상하면 할 것:** 본체가 81로 끝나면 다섯째 인자를 모르는 이미지다. 이 PR을 되돌리고 2.1의 본체 digest를 본다. 답이 거절이면 감독 로그의 `author_base` 를 본다. 작성이 도는 동안(길면 45분) 진단은 기다린다. 고장이 아니다.

### 2.5 한 클러스터에서만 켰을 때

**할 것:** 켜지 않은 클러스터의 올리브도 `homelab olive start --apply` 로 한 번에 켠다. 비상 정지를 푼 뒤에도 같다. 그 클러스터에 없는 작성, 리뷰, 읽기, 세션은 건너뛰고 나머지를 켠다. **먼저 이 동작이 든 판으로 CLI를 다시 설치한다**(`cli/README.md` 머리). 옛 CLI는 작성이 없으면 아무것도 켜지 않는다.

**바로 볼 것:** 0으로 끝나고 `건너뜀: author(네임스페이스 olive-author 없음)…` 줄에 **켜지 않은 대상만** 있다. 켰다가 끈 대상은 `(네임스페이스 olive-author만 남음)` 으로 나온다. **켠 대상의 이름이 건너뜀에 있으면** 배포가 아직 네임스페이스를 만들지 못한 것이니 Argo CD Application `olive` 부터 본다. `--apply` 를 빼도 0이 나오지만 아무것도 켜지 않는다.

**이상하면 할 것:** 3이면 같은 명령을 다시 부르고, 1이면 출력의 까닭부터 본다.

- **`켤 수 없음: …(author)` 와 `일부러 끈 것인지 확인하지 못했다` 가 함께 나오면** 네임스페이스만 있고 Deployment가 없는데, Argo CD에서 일부러 끈 것임을 확인하지 못한 것이다. 줄 끝의 까닭을 본다. `아직 비교하지 않았다` 면 잠시 뒤 다시 부른다.
- **급하면** `homelab olive start --only <대상> --apply` 로 감독, 진단, 세션을 하나씩 켠다. 대상마다 0으로 끝난 뒤 다음으로 간다.
- **감독이나 진단이 없으면 건너뛰지 않는다.** 배포가 빠진 것이다.

## 3. 리뷰 켜기

리뷰 실행기 하나가 두 일을 한다. **자체 리뷰**는 작성이 만든 변경을 보고, **공개 PR 리뷰**는 공개 PR의 두 커밋을 받아 본다. 둘은 따로 켜고 끈다. 값은 모두 `platform/root/values-<클러스터>.yaml` 의 `cluster.olive` 아래에 있다.

- **실행기:** `reviewer`. 공개 PR 리뷰까지 받으려면 `pullReview` 도 켠다. `pullReview` 를 바꾸면 실행기 파드가 다시 떠서 도는 리뷰가 끊긴다. 배정을 이미 켠 뒤에 바꿀 때는 4.2로 도는 리뷰가 없는 것부터 본다. **이미 떠 있는 리뷰 실행기의 `pullReview` 를 바꾸는 PR은 진단의 판도 3.7절 켜기의 2번, 3번처럼 올린다.** 공용 판을 따르는 클러스터의 떠 있는 감독과 작업자 실행기가 모두 다시 뜬다. 빠뜨리면 CI는 경고만 한다.
- **감독의 배정:** 자체 리뷰는 `reviewerAssign` 과 `reviewerRunTokens`, 공개 PR 리뷰는 `pullReviewAssign` 과 `pullReviewRunTokens`.
- **본체의 도구:** 자체 리뷰와 초안 PR은 `reviewerBodyTools` (인자 `publish`), 공개 PR 리뷰는 `pullReviewBodyTools` (인자 `pull-review`).

**공개 PR 리뷰만 쓰려 해도 작성이 켜져 있어야 한다.** 작성의 변경은 필요 없지만, 원본과 Claude Code를 작성의 출구 프록시로 받는다. 작성 없이 켜면 렌더가 멈춘다.

### 3.1 시작해도 되는지

**일곱이 모두 채워지기 전에는 배정(3.3)으로 가지 않는다.** 실행기를 띄우고 등록하는 3.2는 관리자가 둘 가운데 하나로 정한다.

- **함께:** 1에서 4까지가 "예"면 작성의 2.2, 2.3에서 두 실행기를 함께 띄운다. 비밀과 등록표를 만지는 자리가 한 번이고 감독도 두 번만 다시 뜬다. **배정과 본체의 도구가 꺼져 있어 리뷰는 돌지 않는다.** 대신 작성이 잘 안 되면 쓰지 않을 파드 둘(실행기, 중계)이 떠 있다.
- **작성 먼저:** 작성이 2.4까지 끝나 잘 돈 뒤 3.2를 따로 한다. 자리가 한 번 더 들고 감독이 두 번 더 다시 뜬다.

**할 것:**

1. **추가 과금이 꺼져 있다.** 관리자가 중계가 쓸 계정의 claude.ai 설정에서 사용량 화면의 Usage credits를 본다. **켜져 있으면 리뷰를 켜지 않는다.** 한도를 넘은 첫 요청의 과금은 코드가 막지 못한다.
2. **올리브 코드.** 올릴 olive 커밋의 `src/supervisor/roles/policy.ts` 에서 `pr_review` 의 대상이 `reviewer`, 자격 방식이 `subscription`, 보내는 값이 `placeholder` 다. 방식이 비어 있으면 리뷰 부탁이 모두 `account_not_allowed` 로 거절된다.
3. **이미지.** 감독, 본체, 리뷰 이미지가 **같은 olive 커밋**의 빌드다. 다르면 통과한 리뷰도 게시로 가지 않는다. 그 커밋의 값 둘이 `platform/olive/values.yaml` 과 같다: `src/claude/version.ts` 의 판과 `author.fetch.claude.version`, `src/reviewer/model.ts` 의 모델과 `reviewer.relay.model`. 뒤의 짝은 이미지나 그 값을 바꾼 PR에서 CI의 `olive models` 도 견준다.
4. **계정.** `reviewer.relay.account` 를 비우면 작성과 같은 계정이다. 새 토큰이 필요 없는 대신 **한도가 차면 그 계정을 쓰는 다른 작업도 함께 멈춘다.** 다른 계정으로 나누려면 그 별칭의 토큰이 먼저 있어야 한다(6.2).
5. **예산.** 관리자가 켤 리뷰마다 `reviewerRunTokens`, `pullReviewRunTokens` 를 정한다. 100,000 이상이고, 작거나 비면 렌더가 멈춘다. **장부에 예약하는 양이라 도는 동안의 사용량은 막지 않는다.** 응답이 끊겨 다시 물으면 136,000까지 쓸 수 있다.
6. **현관과 승인.** 두 본체 도구는 실제 현관(`frontDoor: true`)이 켜져 있어야 렌더된다.
   - **`reviewerBodyTools` 는 초안 PR을 부탁하는 도구도 함께 연다. 리뷰만 여는 값은 없다.** 초안 PR까지 여는 관리자의 승인이 먼저 있어야 하고, 봇이 게시 후보를 받아 초안 PR을 만들 수 있어야 한다(`cluster.olive.frontPublication`, 보호 파일의 확인 카드까지 쓰면 `cluster.olive.frontApproval`. olive `src/supervisor/frontdoor/publication-tool.md` 의 "켜기").
   - **공개 PR 리뷰**는 봇에서 PR 고정 조회(`cluster.olive.frontPullLookup`), 리뷰할 저장소의 정책, PR 리뷰의 게시(`cluster.olive.frontReview`)가 켜져 있어야 한다. 앞의 둘이 꺼져 있으면 부탁이 `not_configured` 나 `repository_not_allowed` 로 끝나고, 게시가 꺼져 있으면 리뷰는 끝나지만 PR에 달리지 않는다.
7. **네트워크 차단.** 우리가 만든 변경의 자체 리뷰만 켜면 더할 것이 없다. 지금의 NetworkPolicy를 그대로 쓴다(올리브 `spec.md` D-375). **공개 PR 리뷰까지 켜면 D-376의 조건 셋이 먼저 차야 한다.**

**바로 볼 것:** "함께"면 1에서 4까지가 "예"다. 3.3으로 가기 전에는 어느 쪽이든 작성이 2.4까지 끝나 잘 돌고 일곱이 모두 "예"다.

**이상하면 할 것:** 켜지 않는다. "함께"의 조건만 모자라면 작성만 켠다.

### 3.2 실행기 띄우고 등록하기 [Infisical] [PR] [쓰기]

**작성과 함께 띄울 때는 2.2와 2.3을 하면서 아래의 다른 것까지 한 번에 한다.** 차례는 이렇다.

1. 1.4에서 서명 키를 `author`, `reviewer` 둘 다 넣는다.
2. 2.2 PR에 이 절의 "실행기 PR" 값을 더한다. 공개 PR 리뷰의 `pullReview` 는 넣지 않는다.
3. 2.3의 1번을 `author`, `reviewer` 로 두 번 부르고, 2번의 6.3 블록도 `author` 를 넣은 뒤 `reviewer` 를 넣는다.
4. 2.3의 3번(감독 다시 띄우기)은 두 줄이 다 들어간 뒤 한 번만 한다. 마지막 `worker_executors` 줄의 `missing`, `policyMismatch` 에 `executor/code_author/` 와 `executor/pr_review/` 가 둘 다 없어야 한다. `review_tools` 줄은 배정(3.3)을 켜야 나온다.

아래는 작성을 먼저 켠 뒤에 따로 할 때의 글이다.

**할 것:** 2.1에서 2.3까지와 같은 차례다. **`author` 와 `authorBodyTools` 는 `true` 그대로 둔다.** 2.2의 "`authorBodyTools` 는 `false`"를 따라 하면 작성이 꺼진다. **3.3과 3.4의 값도 아직 켜지 않는다.** **실행기 PR의 병합과 등록 뒤의 재시작마다 감독이 다시 뜬다.** 그때마다 [직전 확인](#감독을-다시-띄우기-직전에)을 한다. 이미지 PR도 감독 이미지(`image.digest`)를 함께 올리면 같다. 다른 것만 적는다.

- 비밀: `/olive/executors/reviewer/EFFECT_SIGNING_KEY` (6.1, `TARGET=reviewer`) 하나다. 작성과 같은 계정이면 중계는 이미 있는 `/bot-accounts/<별칭>/CLAUDE_CODE_OAUTH_TOKEN` 을 읽으므로 넣을 토큰이 없다.
- 이미지 PR: `reviewer.image.digest` 를 더한다. 다른 올리브 이미지와 같은 커밋이다.
- 실행기 PR: `reviewer-target.yaml` 의 줄을 `targets.yaml` 의 **author 줄 바로 뒤**로 옮겨 `start: true` 로 바꾸고 원래 파일은 지운다. 함께 채울 것은 `reviewer.relay.image.digest` (작성 중계와 같은 값), 승인 목록 `olive-reviewer/olive-tls`, `cluster.olive.reviewer: true`, **공개 PR 리뷰도 쓸 것이면 `cluster.olive.pullReview: true`**. 경보와 CLI 시험도 같이 고치고 CLI를 다시 설치한다. 렌더가 `must be a different model` 로 멈추면 작성과 리뷰의 모델이 같은 것이다. 모델은 `reviewer.relay.model` 한 곳에서 바꾸고 리뷰 이미지도 그 모델로 지은 것이어야 한다.
- 첫 동기화: ns `olive-reviewer` 의 `olive-effect-signing-key`, ns `olive-reviewer-relay` 의 `reviewer-relay-credential`.
- 등록: `homelab olive start --only reviewer --apply`, 6.3을 `TARGET=reviewer OP=add` 로, 직전 확인, 감독 다시 띄우기.

**바로 볼 것:** 6.3이 낸 목록에 `reviewer pr_review active=true` 가 있고, 마지막 `worker_executors` 줄의 `missing`, `policyMismatch` 에 `executor/pr_review/` 가 없다.

**이상하면 할 것:** 3.3으로 가지 않는다. 실행기가 82로 끝나면 프로필의 `inputFile` 을 모르는 앞 판의 이미지다. 이미지부터 올린다.

### 3.3 감독의 배정 [PR]

**할 것:** 켤 리뷰의 값만 바꾼다. 한 PR에서 둘을 함께 켜도 된다.

- 자체 리뷰: `cluster.olive.reviewerAssign: true`, `cluster.olive.reviewerRunTokens`.
- 공개 PR 리뷰: `cluster.olive.pullReviewAssign: true`, `cluster.olive.pullReviewRunTokens`.

**병합 직전:** 감독이 다시 뜬다. [직전 확인](#감독을-다시-띄우기-직전에)을 한다. 하나를 켜 둔 채 다른 하나를 켤 때는 돌고 있던 리뷰도 끊긴다.

**바로 볼 것:** 켠 리뷰의 줄이 `linked=true reviewExecutors=1` 이다. 자체 리뷰는 `review_tools`, 공개 PR 리뷰는 `pull_review_tools` 다. 끈 리뷰의 줄은 없다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"
for e in review_tools pull_review_tools worker_executors; do grep " $e " <<<"$logs" | tail -1; done
```

**이상하면 할 것:** 3.4로 가지 않는다. `linked=false` 면 등록표의 줄(3.2)을 본다. 줄이 아예 없으면 배정 값이 감독에 닿지 않은 것이니 PR의 반영부터 본다. 감독이 91이면 5절. **`linked=true` 는 등록됐다는 뜻일 뿐 리뷰가 된다는 뜻이 아니다.**

### 3.4 본체에게 도구 주기 [PR]

**할 것:** 자체 리뷰는 `cluster.olive.reviewerBodyTools: true`, 공개 PR 리뷰는 `cluster.olive.pullReviewBodyTools: true` 로 바꾸고 세션 판을 올린다(2.4와 같다). `authorBodyTools` 는 `true` 그대로다. **3.3과 한 PR에 넣지 않는다.** `reviewerBodyTools` 를 켜면 이때부터 초안 PR도 부탁할 수 있다.

**경고: 올라간 PR은 닫을 수만 있고, 그 브랜치(`bot/change/…`)는 관리자도 화면에서 지우거나 고치지 못한다.** 대상 저장소의 `bot-branches` 규칙이 쓰기 App 말고는 모두 막고(`infra/github/rulesets.tf`), 봇에는 브랜치를 지우는 기능이 없다. 남겨 두어도 배포되지 않는다. 지울지와 지우는 방법은 켜기 전에 관리자가 정한다. 규칙을 잠깐 끄고 지우지 않는다.

**바로 볼 것:** 2.4의 명령에서 인자를 보고, 실제로 하나씩 부탁해 본다.

- **자체 리뷰:** `65532` 바로 뒤의 인자가 `publish` 다. **시험 저장소의 작은 변경 하나를 PR로 올려 달라고 부탁해 리뷰 결과가 실제로 왔다.** PR을 부탁하지 않은 변경은 본체가 리뷰에 맡기지 않는다. 리뷰가 통과하면 초안 PR이 생길 수 있다.
- **초안 PR은 한 말 안에 고칠 것과 PR 부탁이 함께 있어야 올라간다**(olive ac83005c 판부터, D-380). `README의 오타를 고쳐서 PR로 올려 줘` 처럼 적는다. "응, 그렇게 해 줘"나 PR이라는 말이 없는 "올려 줘"는 거절된다. **올리지 말라는 말이 섞이면 뒤에서 다시 부탁해도 거절된다**("사진은 올리지 말고 PR로 올려 줘", "기존 PR 말고 새 PR로 올려 줘"). 버전, 다른 파일, 병합, main처럼 규칙이 아는 것만 막는 말은 괜찮다. 고친 결과의 답은 그대로 오고, 본체가 처음부터 다시 적어 달라고 안내한다. 이 막음에는 스위치가 없다. 장부가 판 22가 된 클러스터에서는 막음이 없는 앞 이미지로 돌아갈 수 없으니([olive-prod.md](olive-prod.md) 12.5절의 경고), 막음이 잘못 걸리면 olive에서 고쳐 새 이미지를 올린다. 받고 거절하는 말은 olive `test/fixtures/asked-publication.json` 에 있다.
- **공개 PR 리뷰:** 인자에 `pull-review` 가 있다(차례는 `platform/olive/templates/session-deployment.yaml` 의 본체 `command` 주석). 허용된 저장소의 PR 하나를 리뷰해 달라고 부탁해 결과가 왔다.

등록표에서 줄이 빠져도 앞의 로그는 정상으로 보이므로 실제 부탁이 진짜 확인이다.

**이상하면 할 것:** 본체가 81로 끝나면 이 인자를 모르는 이미지다. 이 PR을 되돌린다. 리뷰가 `mismatch_version` 이면 받은 Claude Code의 판이, `request_forbidden` 이면 중계의 모델이 리뷰 이미지와 다르다(3.1의 3). 바로 고칠 수 없으면 4절의 끄기를 `reviewer` 만 한다. 작성은 그대로 둔다.

### 3.5 확인 카드로 물을 보호 파일 켜기 [PR]

**경고: 작성과 리뷰 실행기의 이미지보다 먼저 켜면 보통 부탁까지 모두 실패한다.** 켠 감독은 부탁마다 칸을 하나 더 싣는데, 그 칸을 모르는 작성 실행기는 모든 부탁을 `request_invalid` 로 끝낸다. 리뷰 실행기만 모르면 리뷰가 그렇게 끝나 PR이 나가지 않는다. 렌더와 CI는 이미지의 판을 보지 않는다.

`cluster.olive.authorCardPaths: true` 면 `AGENTS.md` 나 `CLAUDE.md` 를 고친 변경이 버려지지 않고 관리자의 확인 카드로 간다. **켜는 것은 관리자가 따로 정한다.** 이 두 파일은 다음 작성과 리뷰의 규칙이 되고, 자체 리뷰는 변경이 부탁과 다른지 보지 않는다. 막는 것은 카드와 PR에서 사람이 보는 일이다.

**할 것:** 한 번에 하나씩, 반영을 보고 다음으로 간다.

1. **봇:** `frontPublication` 과 `frontApproval` 이 켜져 있고 떠 있는 봇이 그 값으로 떴다(olive-prod.md 9절 켜기 3번). 카드가 꺼져 있으면 렌더가 멈춘다. **게시가 꺼진 것은 렌더가 막지 않는다.** 그때는 카드도 PR도 없다. 봇 정책의 `deniedPaths` 에 이 파일들이 있으면 카드 없이 거절된다.
2. **네 이미지 [PR]:** 작성, 리뷰, 감독, 본체를 olive #314가 든 같은 커밋으로 올린다(2.1, 3.2의 이미지 PR). 세션 판도 2.1처럼 함께 올린다. 스위치는 꺼 둔다. 작성과 리뷰의 파드가 새 digest로 떴는지까지 본다.
3. **스위치는 마지막 [PR]:** `authorCardPaths: true` 만 바꾼다. 감독이 다시 뜬다. 네 이미지가 이미 떠 있고 본체의 도구(3.4)가 아직 꺼져 있으면, 배정(3.3)과 봇의 게시·카드, 이 값을 한 PR로 묶어 감독을 한 번만 띄울 수 있다. 봇은 저절로 뜨지 않으니 반영 뒤 손으로 띄운다. 병합 직전에 [직전 확인](#감독을-다시-띄우기-직전에)을 한다.

```bash
for t in author reviewer; do kubectl -n "olive-$t" get pods -o jsonpath='{range .items[*]}{.metadata.name}{range .spec.containers[*]} {.name}={.image}{end}{"\n"}{end}'; done
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"; grep -w card_paths <<<"$logs" | tail -1
```

**바로 볼 것:** 감독 로그에 `card_paths` 가 `mode=on` 으로 있다. 그다음 시험 저장소에 두 가지를 부탁한다. 보통 파일의 작은 변경은 전처럼 끝나고, `AGENTS.md` 를 고쳐 PR로 올려 달라는 부탁은 확인 카드가 뜬다.

**이상하면 할 것:** 보통 부탁이 `request_invalid` 로 끝나면 바로 4.1.2로 끈다. 이미지가 앞 판이다.

**확인한 것:** 2026-12-31에 운영에서 켰다. `AGENTS.md` 를 고치는 부탁에 카드가 떴고, 취소하자 PR도 브랜치도 생기지 않았다. 보통 파일의 변경은 카드 없이 초안 PR로 올라갔다. **미확인:** "올려"로 승인해 올라가는 것.

### 3.6 고친 파일의 이름과 설명을 답에 넣기: 켜고 끄기 [PR]

**켤 때는 본체가 먼저, 끌 때는 감독이 먼저다.** `authorBodyTools` 가 켜진 채 감독만 켜면 본체가 설명을 받고도 받지 못했다고 답하므로 렌더가 멈춘다. 두 값이 모두 켜지면 통과한 변경의 답에 바뀐 파일의 이름과 작성 모델이 쓴 설명이 들어간다. **켜는 것은 관리자가 따로 정한다.**

**켜기:** 한 번에 하나씩, 반영을 보고 다음으로 간다. **도는 작성이 없고 이 이미지로 이미 떠 있으면 2번과 3번을 한 PR에서 켜도 된다.** 감독과 세션이 한 번만 함께 다시 뜬다. 어긋나는 동안 끝난 변경만 "무엇을 고쳤는지 받지 못했다"고 답할 수 있다. 어느 쪽이 잘못됐는지는 본체의 종료 코드(81)와 감독의 `change_notes` 줄로 가른다.

1. **이미지:** 떠 있는 본체와 감독이 이 기능을 아는 판이다. 그 커밋의 olive `src/body/config.ts` 가 인자 `change-notes` 를, `src/main/supervisor.ts` 가 `OLIVE_CHANGE_NOTES` 를 읽는지 본다. 렌더와 CI는 이것을 보지 않는다.
2. **본체 [PR]:** `cluster.olive.authorChangeNotesBody: true` 와 새 세션 판(2.4와 같다). `authorBodyTools` 가 꺼져 있으면 렌더가 멈춘다. 2.4의 두 명령에서 배포가 끝나고 본체 `command` 의 맨 끝이 `change-notes` 인 것을 본다.
3. **감독 [PR]:** `cluster.olive.authorChangeNotes: true` 만 바꾼다. 감독이 다시 뜨므로 병합 직전에 [직전 확인](#감독을-다시-띄우기-직전에)을 한다. 새 감독의 로그에 `change_notes` 가 `mode=on` 으로 있고, 시험 저장소에 부탁한 작은 변경의 답에 파일 이름이 있다.

**끄기:** 켤 때의 거꾸로다.

1. **감독 [PR]:** `cluster.olive.authorChangeNotes: false`. [직전 확인](#감독을-다시-띄우기-직전에)을 한다.
2. **본체 [PR]:** `cluster.olive.authorChangeNotesBody: false` 와 새 세션 판.

- **이 기능만 급히 끌 때는 두 값을 한 PR에서 끈다.** 세션 판도 올린다. 감독과 세션이 함께 다시 뜬다.
- **`authorBodyTools` 를 끄는 PR에는 `authorChangeNotesBody: false` 만 함께 넣는다(4.1).** 켠 채면 렌더가 멈추고 함께 끌 값을 말한다. **`authorChangeNotes` 는 그대로 둔다.** 함께 바꾸면 감독이 다시 떠 도는 작업이 실패로 끝난다. 나중에 따로 끈다. 그때까지 감독은 끄기 전에 맡긴 변경의 답에 설명을 싣지만, 새 본체에는 그것을 답에 쓰는 지시가 없다.
- 그렇게 끈 뒤 `authorBodyTools` 만 다시 켜면 렌더가 멈춘다. `authorChangeNotesBody` 를 함께 켜거나 `authorChangeNotes` 를 끈다.
- `reviewerBodyTools` 만 끌 때는 두 값을 그대로 둔다.
- **이미지를 이 기능이 없는 앞 판으로 되돌리기 전에 두 값을 모두 끈다.** 앞 본체는 모르는 인자를 받으면 81로 끝나 세션이 서지 않는다. 앞 감독은 모르는 환경 변수를 읽지 않아 그대로 뜨지만 설명을 싣지 않는다. 새 세션의 `command` 에 `change-notes` 가 없는 것을 본 뒤에 되돌린다.

**이상하면 할 것:** 본체가 81로 끝나면 이 인자를 모르는 이미지다. 2번 PR을 되돌린다. 3번 뒤의 답이 이상하면 감독의 값부터 끈다.

**확인한 것:** 시험 클러스터에서 본체와 감독을 차례로 켜면 둘 다 정상으로 뜨고, 4.1의 급한 끄기는 세션만 다시 띄운다. 운영에서는 2026-12-31에 두 값을 한 PR로 켰고, 답에 파일 이름과 설명, 확인하지 않은 설명이라는 말이 나왔다. **미확인:** 운영에서 끄는 것.

### 3.7 작성을 토큰 수에서 멈추기, git 안내 빼기 [PR]

**작성 이미지가 먼저다.** 이 값을 모르는 앞 이미지는 오류 없이 지나가서, 켠 것처럼 보여도 실행이 멈추지 않는다. 렌더와 CI는 이미지를 보지 않는다. **켜는 것과 멈추는 수는 관리자가 따로 정한다.**

- **`cluster.olive.authorStopTokens`:** 작성 실행 하나가 이 토큰 수에 닿으면 멈춘다. 빈 글이면 토큰 수로 멈추지 않는다. 예산(`author.limits.runTokens`)보다 크면 렌더가 멈춘다. 더 큰 수가 필요하면 예산도 같은 PR에서 올린다.
- **`cluster.olive.authorGitNotes`:** `false` 면 Claude Code가 스스로 붙이는 git 안내와 커밋 표시 안내를 뺀다. 위의 값과 따로 켜고 끈다. **`false` 로 바꾸기 전에 그 설정으로 샌드박스 경계를 먼저 다시 잰다.** 재는 법과 고침의 솜씨가 그대로인지 견주는 법은 [ukyi-app/olive](https://github.com/ukyi-app/olive) `src/author/claude.md` 의 "git 안내를 끄기" 절에 있다.

**켜기:**

1. **이미지:** 떠 있는 작성 이미지를 지은 olive 커밋에서 `git grep -hoE 'OLIVE_AUTHOR_(STOP_TOKENS|GIT_NOTES)' <커밋> -- src | sort -u` 를 부른다. **켤 값의 이름이 나와야 한다.** 나오지 않으면 이미지부터 올린다(2.1).
2. **값과 판 [PR]:** 켤 값과 함께 `platform/olive/values.yaml` 의 `diagnosis.profileRevision` 을 쓴 적 없는 새 이름으로 올리고, `platform/root/values-vm.yaml` 의 `roleProfiles.isolated_reader.revision` 을 같은 이름으로 맞춘다. 뒤의 것을 빠뜨리면 렌더가 멈춘다. **시험 클러스터가 진단 판을 따로 쓰는 동안(`profileRevisions.diagnosis` 가 비지 않음)에는 맞출 판이 공용 판이 아니다.** 그 파일의 `roleProfiles` 주석을 따르고, 시험 클러스터의 값도 켜면 따로 쓰는 판도 새 이름으로 올린다. **공용 판을 빠뜨리면 CI는 경고만 하고 막지 않는다.** 그러면 새 값은 듣지만, 앞 값으로 접수된 시작이 다시 오면 새 실행기가 받는다.
3. **병합 직전:** **판은 클러스터들이 함께 쓴다. 한 클러스터만 켜도 공용 판을 따르는 클러스터의 떠 있는 감독과 작업자 실행기가 모두 다시 뜬다.** 세션은 그대로다. 다시 뜨는 클러스터마다 [직전 확인](#감독을-다시-띄우기-직전에)을 한다.

**바로 볼 것:** 배포가 끝나고, 켠 값의 이름과 글이 둘째 명령에 나온다.

```bash
kubectl -n olive-author rollout status deploy/executor --timeout=10m
kubectl -n olive-author get configmap olive-role-profile -o jsonpath='{.data.profile\.json}' | jq '.env, .revision'
```

`authorStopTokens` 를 켰으면 다음 작성의 `role_usage` 줄 끝에 `counted` 가 붙는지, 그 수가 `used` 에서 `output` 을 뺀 값과 같은지도 본다. 도는 동안 센 수와 끝난 뒤의 수를 견주는 것이다. 없거나 다를 때의 뜻은 olive `src/author/author.md` 의 "쓴 토큰의 기록" 절에 있다.

**끄기:** `authorStopTokens: ""`, `authorGitNotes: true` 로 되돌리고 판도 켤 때처럼 새 이름으로 올린다.

- **급하면 값만 되돌린다.** 그 클러스터의 작성 실행기만 다시 뜨고 감독, 세션, 다른 작업자는 그대로다. 도는 작성은 끊긴다.
- **"고쳐 줘"를 끄는 PR(4.1, 4.4)에서는 두 값을 그대로 둔다.** 켠 채여도 렌더가 멈추지 않는다. 4.1에서 함께 바꾸면 작성 실행기가 다시 떠 도는 작성이 끊긴다.

**멈췄을 때:** 그 부탁은 실패로 끝나고 까닭의 이름은 `token_limit` 이다. 로그에서도 이 이름을 찾는다. 사용자는 정해 둔 토큰 수에 닿아 멈췄다는 답을 받는다. **변경은 만들어지지 않고, 그때까지 쓴 토큰은 돌아오지 않는다.** 부탁을 더 작게 나눠 새 말로 다시 한다. 까닭이 `usage_unknown` 이면 상한이 켜져 있는데 쓴 토큰을 셀 수 없어 멈춘 것이다. 거듭 나오면 값을 되돌린다.

**이상하면 할 것:** 켠 뒤 작성이 모두 시작하자마자 설정 오류로 끝나면 값을 되돌린다.

**확인한 것:** 2026-12-31에 운영에서 `authorStopTokens` 를 400000으로 켰다. 다음 작성의 `counted` (66,117)가 `used` (67,912)에서 `output` (1,795)을 뺀 값과 같았다. **미확인:** 그 수에 닿아 멈췄을 때의 답과 로그. `authorGitNotes: false` 는 운영에서 쓰지 않는다.

## 4. 끄기

**리뷰를 켰으면 리뷰를 먼저 끄고, 반영된 것을 본 뒤 작성을 끈다.** 켤 때의 거꾸로다. 4.1에서 4.4까지를 `reviewer` 로 한 번, `author` 로 한 번 한다. 로그와 목록에서 볼 이름은 작성이 `executor/code_author/`, 리뷰가 `executor/pr_review/` 다.

**두 리뷰 가운데 하나만 끌 때는 4.1과 4.1.1만 그 리뷰의 값으로 한다.** 실행기와 등록 줄은 남은 리뷰가 쓴다. `pullReview` 도 끄려면 4.2까지 0인 것을 본 뒤 따로 끈다. 실행기가 다시 떠서 도는 리뷰가 끊기기 때문이다. 그 PR에서 진단의 판도 올린다(3절 "실행기"). 4.2의 목록은 두 리뷰를 가르지 않으므로 남은 리뷰도 없는 때여야 한다.

**두 리뷰의 배정을 한 번도 켜지 않았으면(`reviewerAssign`, `pullReviewAssign` 이 계속 `false`) 둘을 한 번에 끈다.** 등록표를 만지는 자리가 한 번이면 된다.

1. 4.1을 "작성까지 끌 때"의 값으로 한다. 4.1.1은 건너뛴다.
2. 4.2에서 두 역할의 이름이 모두 없는 것을 본다.
3. 4.3의 1번을 `reviewer`, `author` 차례로 두 번 돌리고, 2번과 3번은 그 뒤에 한 번 한다.
4. 4.4를 PR 하나로 한다. 두 대상의 값과 `approved_secrets` 두 줄을 함께 바꾼다.

올리브 전체를 먼저 내리지 않는다. 딸린 리소스가 추적 없이 남을 수 있다.

**켜는 PR을 병합하기 전에 끄는 PR부터 준비한다.** 볼 것과 다시 얹는 법은 [olive-prod.md](olive-prod.md) 5절의 "기능을 켜는 PR과 끄는 PR"에 있다.

**이미지나 `relay.model` 을 되돌리는 PR이 CI의 `olive models` 에서 종료 3으로 떨어졌을 때:** 코드 탓이 아니라 `ghcr.io` 나 GitHub 원본 주소의 장애다. 장애 동안에는 작성이나 리뷰의 이미지나 모델을 바꾸는 PR이 되돌리는 것까지 모두 막힌다. 실패한 job을 다시 돌리고, 또 3인데 급하면 기다리지 않는다. 종료 1이면 다른 까닭이 있으니 오류 글부터 본다.

**작성 모델이나 작성 이미지만 앞으로 되돌리는 길은 장부가 판 22가 되면 없어진다.** 그 앞 이미지의 감독은 장부를 열지 못하고([olive-prod.md](olive-prod.md) 12.5절의 경고), 감독, 작성, 리뷰 이미지는 같은 커밋이어야 해서 작성 이미지만 되돌릴 수도 없다(olive `src/author/author.md`). 아래 1번으로 새 부탁을 먼저 막는다. 앞 모델을 써야 하면 판 22를 여는 olive에서 `src/author/model.ts` 의 `AUTHOR_MODEL` 을 바꿔 이미지를 새로 짓고, `author.relay.model` 과 함께 한 PR로 올린다(2.1).

1. **새 부탁만 막으면 될 때 [PR]:** 4.1만 따로 PR로 낸다. 본체의 도구를 끄는 값과 세션 판만 바꾸므로 이 단계가 아무것도 받지 않고, 등록표 줄과 실행기가 남아 감독도 93으로 끝나지 않는다. 이미 도는 작업은 계속 돈다. `authorChangeNotes` 를 켰어도 그대로 두면 같다(4.1).
2. **도는 작업까지 멈춰야 하거나, 4.1의 `대기 0` 을 기다릴 수 없거나, 1번의 PR도 막혔을 때 [쓰기]:** 5절의 "급히 멈춰야 한다"대로 `homelab olive stop` 으로 올리브 전체를 멈춘다. CI를 거치지 않는다.

**함정: 급하다고 `author` 나 `reviewer` 부터 `false` 로 바꾸지 않는다.** 등록표에 줄이 남은 채 대상이 빠지면 감독이 93으로 끝나 대화까지 멈춘다. 이 둘은 4.3까지 마친 뒤 4.4에서 끈다.

### 4.1 새 부탁 멈추기 [PR]

**할 것:** 먼저 4.2의 첫 명령에서 `대기 0` 을 본다. 대기가 있으면 본체가 그 부탁에 답할 때까지 기다린다. **배정되지 않은 부탁은 본체만 거둘 수 있고 CLI로는 풀 수 없다.** 공개 PR 리뷰를 끌 때는 이미 낸 리뷰의 게시가 끝난 것도 현관에서 본다. 그 전에 배정을 끄면 그 리뷰는 PR에 달리지 않는다. 그 리뷰를 맡긴 말에서 진단도 맡겼으면 진단까지 끝나길 기다린다. 배정을 끄면 그 말의 예산에서 리뷰의 몫이 빠져 진단이 배정되지 않을 수 있다. 그다음 본체의 값을 바꾸고 세션 판을 올린다.

- **리뷰만 끌 때:** `cluster.olive.reviewerBodyTools: false`, `cluster.olive.pullReviewBodyTools: false`. **`authorBodyTools` 는 `true` 그대로 둔다.** 작성은 계속 돌고, 본체는 리뷰와 초안 PR을 더 부탁하지 않는다.
- **작성까지 끌 때:** 위의 둘과 `cluster.olive.authorBodyTools: false` 를 함께 바꾼다. 이 단계는 한 번만 한다. **`authorChangeNotesBody` 를 켰으면(3.6) 같은 PR에서 `false` 로 둔다.** 켠 채면 렌더가 멈춘다. **`authorChangeNotes` 는 이 PR에서 바꾸지 않는다.** 바꾸면 감독도 다시 떠 도는 작업이 실패로 끝난다. 감독이 어차피 다시 뜨는 4.4에서 `false` 로 둔다.

**바로 볼 것:** 2.4의 두 명령에서 배포가 끝나고, `65532` 뒤의 인자가 아래와 같다.

- **리뷰만 껐을 때:** 바로 뒤가 `publish` 가 아니라 `author` 이고 `pull-review` 가 없다. 격리 읽기의 도구를 켰으면 `author` 뒤에 `reading` 이 있다.
- **작성까지 껐을 때:** 비었다. 격리 읽기의 도구를 켰으면 `reading` 만 남는다.

**이상하면 할 것:** 옛 세션 파드가 남아 있으면 새 부탁이 더 들어온다. 배포가 끝날 때까지 다음으로 가지 않는다. 렌더가 `reviewerBodyTools` 나 `authorChangeNotesBody` 를 대며 멈추면 `authorBodyTools` 만 끈 것이다. 오류 글이 말하는 값을 함께 끈다.

### 4.1.1 리뷰의 배정 끄기 [PR]

작성을 끌 때는 건너뛴다. 작성에는 배정만 끄는 값이 없다.

**할 것:** `cluster.olive.reviewerAssign: false`, `cluster.olive.pullReviewAssign: false` 만 바꾼다. `authorCardPaths` 를 켰으면 같은 PR에서 `false` 로 둔다(4.1.2). 켠 채면 렌더가 멈춘다. 감독의 리뷰 환경만 빠지고 감독이 같은 이미지로 다시 뜬다. **`reviewer` 와 `pullReview` 는 지금 값 그대로 둔다.** 실행기와 등록 줄이 남아야 감독이 남은 리뷰의 끝을 확인한다. **자체 리뷰만 썼으면 `pullReview` 는 `false` 그대로다.** 여기서 `true` 로 바꾸면 실행기 파드까지 다시 뜬다.

**병합 직전:** 4.1의 배포가 끝난 뒤 [직전 확인](#감독을-다시-띄우기-직전에)을 한다. **실행기를 남겨 두어도 도는 리뷰는 감독이 다시 뜨면 실패로 끝난다.** 4.1에서 본 `대기 0` 으로 대신하지 않는다. 이미 도는 작업은 `대기` 에 세지 않는다.

**바로 볼 것:** 배포가 끝나고 끈 리뷰의 줄이 `꺼짐` 이다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
names="$(kubectl -n olive-control get deploy supervisor -o jsonpath='{.spec.template.spec.containers[?(@.name=="supervisor")].env[*].name}')"
for p in OLIVE_REVIEW_ OLIVE_PULL_REVIEW_; do
  case " $names " in
    "  ") echo '읽지 못했다. 다시 부른다' ;;
    *" $p"*) echo "$p 켜짐" ;;
    *) echo "$p 꺼짐" ;;
  esac
done
```

이 감독은 시작하지 않은 리뷰를 닫고(로그 `assign_held` 의 `review_off`, `pull_off`), 새 리뷰를 시작하지 않는다.

**이상하면 할 것:** 렌더가 본체 도구의 값을 대며 멈추면 4.1이 끝나지 않은 것이다. 4.1부터 한다.

### 4.1.2 확인 카드로 물을 보호 파일 끄기 [PR]

**할 것:** `cluster.olive.authorCardPaths: false` 로 바꾼다. 감독이 다시 뜨므로 병합 직전에 [직전 확인](#감독을-다시-띄우기-직전에)을 한다. `reviewerAssign`, `author`, `frontApproval`, `frontDoor` 가운데 하나를 끄는 PR이면 거기에 함께 넣는다. 켠 채면 렌더가 멈추고 함께 끌 값을 말한다. 먼저 따로 끌 필요는 없다.

- **이미 떠 있는 카드는 사라지지 않는다.** 감독은 이미 낸 후보를 거두지 않는다. 올리지 않을 카드에는 `취소` 로 답한다.
- 켠 동안 맡긴 변경에 보호 파일이 있으면 끈 뒤에 거절된다. 필요하면 다시 부탁한다.
- **이미지를 olive #314보다 앞 판으로 되돌릴 때는 이 값을 먼저 끄고,** 켠 동안 맡긴 부탁이 모두 끝난 뒤에 되돌린다. 앞 판의 감독은 남은 부탁의 결과를 `request_unreadable` 로 읽는다.

**바로 볼 것:** 새로 뜬 감독의 로그에 `card_paths` 줄이 없다(3.5의 명령).

### 4.2 대기와 점유가 0인지 보기

**할 것:** 이 차례로 부른다. 대기 중인 부탁은 목록을 본 직후에도 시작할 수 있어 **대기를 먼저** 본다.

```bash
homelab olive status --apply
homelab olive release --apply --verbose
```

**바로 볼 것:** 첫 명령의 감독 줄이 `대기 0` 이다. 대기에는 진단 같은 다른 부탁도 함께 들어간다. 둘째 명령이 0으로 끝나고 "목록이 잘렸다"는 줄이 없으며, **실행과 점유 관측 양쪽에** 끄려는 역할의 이름이 없다. 다른 역할의 실행은 있어도 된다. 다만 이어서 감독을 다시 띄울 때는 자리 전체가 비어야 한다([직전 확인](#감독을-다시-띄우기-직전에)).

**이상하면 할 것:** 끝날 때까지 기다렸다가 둘 다 다시 부른다. 실행이나 점유가 스스로 풀리지 않으면 olive-prod.md 7절로 푼다. **`대기` 만 남고 실행과 점유가 0이면 그 절로 풀 수 없다.** 배정되지 않은 부탁이 남은 것이고, 까닭은 감독 로그의 `assign_held` 줄에 있을 수 있다. 등록표와 실행기를 그대로 두고 여기서 멈춘다. 어떻게 할지는 관리자가 정한다. 상관없는 진단의 결과를 버려서 0을 만들지 않는다. 명령이 실패했거나 목록이 잘렸으면 0으로 치지 않는다. **남은 채로 등록표 줄이나 실행기를 없애면 끝을 확인할 길이 사라져 진단까지 막히고, 점유 관측은 CLI로 풀 수 없게 된다.**

### 4.3 등록표에서 줄 빼기 [Infisical] [쓰기]

**할 것:** 차례를 바꾸지 않는다.

1. 6.3 블록을 `OP=remove` 로 돌린다. `active` 를 `false` 로 바꾸는 것으로는 안 된다. 줄을 뺀다.
2. 마지막 줄이 `등록표 끝:` 일 때만, [직전 확인](#감독을-다시-띄우기-직전에)을 하고 2.3의 명령으로 감독을 다시 띄운다. 기다리는 동안 떠 있는 감독은 옛 등록표로 그대로 돈다.
3. 4.2를 **한 번 더** 한다. 두 조회 사이에 시작한 실행을 여기서 잡는다.

**바로 볼 것:** 6.3이 낸 목록에 그 대상이 없고, 다시 뜬 감독이 정상이고, 4.2가 다시 0이다. 작성을 끌 때는 `author_tools` 줄도 `authorExecutors=0` 이다. 이 숫자는 활성 줄만 세므로 줄을 뺐다는 증거는 6.3의 목록이다.

**이상하면 할 것:** 블록이 중간에 멈췄으면 같은 명령을 다시 돌린다. **확인 전에는 감독을 다시 띄우지 않는다.** 옛 등록표를 읽고 뜨면 4.4에서 대상이 빠질 때 감독이 93으로 끝난다. 3번에서 새 점유가 보이면 실행기를 내리지 않는다. `OP=add` 로 줄을 되돌리고 감독을 다시 띄운 뒤 실행이 끝나는 것부터 확인한다. **이때만 자리가 비기를 기다리지 않는다.** 줄이 없는 감독은 그 실행의 끝을 확인하지 못하고, 그 실행의 임대는 2번의 재시작에서 이미 끊겼다. 자리를 쥔 작업자가 끄려는 역할의 것뿐인지만 4.2의 둘째 명령으로 본다.

### 4.4 대상 끄기 [PR]

**할 것:** `cluster.olive.<대상>: false` 로 바꾸고(리뷰면 `pullReview: false` 도 함께 바꾼다), 그 클러스터의 `approved_secrets` 에서 `olive-<대상>/olive-tls` 를 뺀다. 나머지는 다른 클러스터가 아직 쓰는지에 따라 다르다.

- **다른 클러스터가 아직 켜져 있으면** `targets.yaml` 의 줄, 경보 규칙, CLI 시험을 그대로 둔다. CLI도 다시 설치하지 않는다.
- **마지막 클러스터면** 같은 PR에서 `targets.yaml` 의 줄을 원래 파일(`<대상>-target.yaml`, `start: false`)로 되돌리고, 경보 규칙과 CLI 시험도 되돌린다. 원래 파일을 살리지 않으면 다음에 켤 때 렌더가 멈춘다. **배포가 사라진 것을 본 뒤** CLI를 다시 설치한다. 먼저 설치하면 아직 있는 실행기를 멈출 수 없다.

- **작성을 끌 때 `authorChangeNotes` 가 켜져 있으면** 같은 PR에서 `false` 로 둔다. 남기면 작성의 도구를 다시 켜는 PR의 렌더가 멈춘다.

**병합 직전:** 감독이 다시 뜬다. [직전 확인](#감독을-다시-띄우기-직전에)을 한다. 4.3의 3번은 끄려는 역할만 본 것이라 도는 진단을 놓칠 수 있다.

**바로 볼 것:** 첫 명령에 실행기가 없고, 둘째 명령이 모두 NotFound이고, 셋째 명령이 정상으로 끝나고, 짧은 대화에 답이 온다. **이 단계부터 Application이 `OutOfSync` 로 남을 수 있다.** 이 문서 머리의 둘째 명령으로 남은 차이가 일부러 남긴 둘뿐인지 본다.

```bash
kubectl -n olive-author get deploy
kubectl get ns olive-author-relay olive-author-egress
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
```

리뷰를 끌 때는 첫 명령의 ns를 `olive-reviewer` 로, 둘째 명령을 `kubectl get ns olive-reviewer-relay` 로 바꾼다. 리뷰는 작성의 출구 프록시를 함께 쓰므로 `olive-author-egress` 는 남아 있어야 한다.

**이상하면 할 것:** 감독이 93이면 5절. 네임스페이스와 저장 공간(PVC)은 일부러 남긴다. 지우지 않는다. 남은 Secret은 `tools/secret-gone.sh --cluster <클러스터> olive-<대상>/olive-tls olive-<대상>/olive-effect-signing-key olive-<대상>-relay/<대상>-relay-credential` 로 본다(이 대상으로는 해 보지 않았다). 0과 `결과: 모두 없음` 만 없어진 것이고, 3은 남음, 11은 모름이다. 한 클러스터에서만 껐으면 켠 적이 있다는 표식이 남아 **15분 뒤 `OliveDownWhileEnabled` 가 운다.** 되돌림이 반영된 것을 본 뒤 `kubectl config current-context` 로 클러스터를 확인하고 `kubectl annotate ns olive-<대상> homelab.ukyi.app/olive-started-` 로 표식을 지운다 [쓰기]. CLI 명령은 없다. 시험 클러스터에서 우는 것을 보고 지우니 91초 안에 그 대상의 경보만 풀렸다(2026-12-30). 표식은 다시 켤 때 `homelab olive start` 가 붙인다. **켜 둔 대상의 표식은 지우지 않는다.** 지우면 정말 꺼졌을 때 울지 않는다. 올리브를 켤 때는 2.5처럼 한다. 서명 키의 원본(Infisical)과 공개 키 파일은 다시 켤 때 쓰므로 둔다.

## 5. 막혔을 때

**감독이 93으로 끝난다.** 등록표를 거절했다. `kubectl -n olive-control logs deploy/supervisor -c supervisor --previous` 에서 까닭을 본다. `unknown_target` 은 감독이 모르는 대상의 줄이 있다는 뜻이다. 켜는 중이면 2.2가 반영되기 전에 줄을 넣은 것이고, 끄는 중이면 줄이 남았거나 옛 등록표를 읽은 것이다. 어느 쪽이든 6.3을 `OP=remove` 로 돌리고(이미 빠졌으면 동기화만 한다), 끝난 것을 본 뒤 감독을 다시 띄운다. 비활성 줄도 같은 까닭으로 거절된다. **`unknown_target` 이 아닌 까닭이면 줄부터 빼지 않는다.** 뜻은 olive-session.md 4절을 본다.

**감독이 91로 끝난다.** 환경 변수를 거절했다. 로그에 변수 이름이 나온다. 2.2에서 채운 값을, `OLIVE_REVIEW_` 나 `OLIVE_PULL_REVIEW_` 로 시작하면 3.3의 값을 본다.

**olive Application이 멈춰 있다.** 새 비밀이 없는 것이 흔한 까닭이다. 1.4와 2.2의 확인을 다시 한다. 감독과 세션의 새 변경도 함께 기다린다.

**작성이 `base_unavailable` 로 거절된다.** 현관이 저장소 기준을 주지 못했거나, 답한 저장소의 번호가 부탁과 다르다. 앞의 것은 감독 로그 `author_base` 줄의 `why` 에 까닭이 있고, 뒤의 것은 그 줄이 없을 수 있다. 1.2의 2와 대상 저장소를 본다. `kind=unknown why=disconnected` 는 현관과의 연결이 끊긴 것이라 연결부터 본다.

**모델 호출이 모두 403이다.** 중계의 `author.relay.model` 이 올리브의 작성 프로그램이 쓰는 모델(`src/author/model.ts`)과 다르다.

**작성이나 리뷰의 자리 묶임, 끊김, 줄 없음 경보가 왔다.** `olive-worker.yaml` 의 `OliveRoleSlotStuck`, `OliveRoleDetached`, `OliveRoleWatchMissing` 이고, 할 일은 olive-prod.md 7절이다. **역할마다 상태 줄을 내지 않는 감독 이미지에서는 줄 없음만 울고 묶임과 끊김은 조용하다.** 그때는 2.3의 `worker_executors` 줄과 4.2의 두 명령으로 직접 본다.

**작업자 자리가 풀리지 않는다.** olive-prod.md 7절. 실행기를 지우는 것으로 풀지 않는다.

**급히 멈춰야 한다 [쓰기].** 운영은 olive-prod.md 5절 첫머리의 블록을 돌려 `운영 정지 끝` 을 본다. 시험 클러스터는 그 블록이 거절하므로, 문맥을 확인하고 `homelab olive stop on --apply` 와 `homelab olive stop verify` 를 차례로 부른다. **둘 다 0일 때만 멈춘 것이다.** 3은 파드가 아직 끝나는 중이니 다시 부른다. 작성 실행기는 2.2 뒤에 CLI를 다시 설치했을 때만 함께 멈춘다. 모델 중계 파드는 남고, 봇 작업자의 `sandbox` 에도 새 파드가 뜨지 못한다.

## 6. 명령 블록

한 번에 하나씩, 저장소 최상위 폴더에서 돌린다. 첫 줄의 `<…>` 를 채운다. 채우지 않으면 아무것도 하지 않고 멈춘다. 먼저 `infisical login` (사람 계정)을 하고, **같은 기기에서 다른 `infisical` 명령이 돌고 있지 않은지** 본다. 블록이 CLI의 백업 폴더를 잠그기 때문이다. 비밀 값은 화면, 명령줄, 파일에 남지 않는다.

프로젝트 ID는 운영이 `HOMELAB_INFISICAL_PROJECT_ID`, 시험 클러스터가 `HOMELAB_DEV_PROJECT_ID` 다. `OLIVE_PUB_DIR` 은 공개 키를 둘 **저장소 밖**의 폴더다. 미리 만든다. 파일 이름에 클러스터가 들어가므로 두 클러스터가 같은 폴더를 써도 된다.

### 6.1 서명 키 넣기 [Infisical]

있는 키는 덮어쓰지 않는다. **키가 들어갔는지 모르거나 공개 키 파일을 잃었으면 짝을 확인할 길이 없다.** 등록표에 그 대상의 줄이 없을 때만, 관리자가 콘솔에서 그 키를 지우고 파일도 지운 뒤 다시 돌린다.

```bash
CLUSTER='<prod 또는 vm>' TARGET='<author, reviewer, reader 가운데 하나>' bash -euo pipefail <<'EOF'
set +x +a; unset key pub
die() { echo "$1. 멈춘다"; exit 1; }
case "$CLUSTER" in
  prod) env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) die "CLUSTER는 prod나 vm이다" ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || die "${CLUSTER}의 Infisical 프로젝트 ID가 없거나 꼴이 다르다"
case "$TARGET" in author|reviewer|reader) ;; *) die "TARGET은 author, reviewer, reader 가운데 하나다" ;; esac
out="${OLIVE_PUB_DIR:?공개 키를 둘 폴더(저장소 밖)를 정한다}/$CLUSTER-$TARGET.b64u"; p="/olive/executors/$TARGET"
[ -d "$OLIVE_PUB_DIR" ] && [ ! -e "$out" ] || die "폴더가 없거나 $out 파일이 이미 있다. 쓰지 않았다"
b=~/.infisical/secrets-backup; [ ! -L "$b" ] || die "$b 자리가 링크다"
mkdir -p "$b"; chmod 0500 "$b"
[ -z "$(ls -A "$b")" ] || die "$b 폴더에 남은 파일이 있다. 안의 파일을 지우고 다시 한다"
if touch "$b/.probe" 2>/dev/null; then rm -f "$b/.probe"; die "백업 폴더가 쓰기 가능하다"; fi
trap '[ -z "$(ls -A "$b")" ] || echo "Infisical 백업 파일이 생겼다. 지운다: $b"' EXIT
infisical secrets folders create --env "$env" --projectId "$pid" --path /olive/executors --name "$TARGET" </dev/null >/dev/null 2>&1 || echo "폴더를 만들지 못했다(이미 있으면 정상)"
have="$(infisical secrets --env "$env" --projectId "$pid" --path "$p" --silent -o json --include-imports=false --expand=false --secret-overriding=false </dev/null | jq -r '(. // [])[].secretKey')" || die "$p 폴더를 읽지 못했다. 쓰지 않았다"
! grep -qx EFFECT_SIGNING_KEY <<<"$have" || die "$p 자리에 키가 이미 있다. 덮어쓰지 않았다"
key="$(openssl genpkey -algorithm ed25519)"
pub="$(printf '%s\n' "$key" | openssl pkey -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
[[ "$pub" =~ ^[A-Za-z0-9_-]{43}$ ]] || die "공개 키가 43자가 아니다. 쓰지 않았다"
(set -C; printf '%s\n' "$pub" >"$out") || die "공개 키 파일을 만들지 못했다. 키를 넣지 않았다"
printf '%s\n' "$key" | infisical secrets set --env "$env" --projectId "$pid" --path "$p" --type shared --silent 'EFFECT_SIGNING_KEY=@/dev/stdin' >/dev/null || die "키가 들어갔는지 모른다. $out 파일로 등록하지 않는다. 6.1 머리의 정리를 한다"
unset key
echo "서명 키 끝: $CLUSTER $p, 공개 키 파일 $out"
EOF
```

### 6.2 작성 중계의 토큰 [Infisical]

**감독과 같은 별칭이면 할 것이 없다.** 그 자리의 토큰을 중계도 읽는다. 나중에 olive-prod.md 4절로 그 토큰을 바꾸면 **그 계정을 쓰는 중계가 모두 새 값을 받은 뒤에 옛 값을 철회한다.** 중계마다 따로, 한 시간 간격으로 받으므로 하나를 보고 나머지를 짐작하지 않는다. 철회된 값을 쥔 중계도 Ready로 보인다. 켜 둔 것마다 동기화 시각이 토큰을 바꾼 뒤이고 끝이 `SecretSynced` 인지 본다.

```bash
kubectl -n olive-author-relay get externalsecret author-relay-credential -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
# 자체 리뷰를 켰고 reviewer.relay.account가 비었거나 같은 별칭일 때
kubectl -n olive-reviewer-relay get externalsecret reviewer-relay-credential -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
```

격리 읽기도 같은 별칭이면 olive-reader.md 2.2의 `reader-relay-credential` 명령으로 함께 본다. 받은 값이 중계 파드 안의 파일로 번지는 데 시간이 더 걸리므로, 모두 확인한 뒤 몇 분 더 두고 철회한다.

토큰이 샜으면 기다리지 않는다. 그 절의 6번대로 먼저 정지하고 철회한다. 그 절은 운영의 그 별칭에만 쓴다. **그 절에서 있는 토큰을 바꾸는 길은 토큰을 화면에 남긴다.** 넣은 뒤 발급한 터미널의 스크롤을 지우고 닫는다.

**중계만의 별칭이면 `homelab olive token add <별칭> --apply` 로 발급해 넣는다.** 차례와 멈췄을 때 할 일은 [olive-prod.md](olive-prod.md) 11.1의 2번이다. **`claude setup-token` 을 직접 띄우지 않는다.** 발급된 토큰이 터미널 화면과 스크롤에 남는다. `homelab bot account add` 는 봇의 계정 자리와 봇 DB 기록까지 쓰므로 이 용도로 부르지 않는다. 시험 클러스터의 자리에는 `--cluster vm` 을 붙인다. **시험 클러스터에 진짜 토큰을 넣는 것은 관리자가 따로 승인한 뒤에만 한다.**

### 6.3 등록표 줄 넣기와 빼기 [Infisical] [쓰기]

**등록표는 한 번에 한 사람만 고친다.** 다른 기기와 콘솔도 포함한다. 블록이 쓰기 직전에 다시 읽어 견주지만, 그 뒤의 짧은 틈까지 막지는 못한다.

`OP` 는 `add` 나 `remove` 다. **중간에 멈췄거나 결과를 모르면 같은 명령을 다시 돌린다.** 이미 들어갔거나 이미 빠진 줄이면 쓰지 않고 동기화만 확인한다.

```bash
CLUSTER='<prod 또는 vm>' TARGET='<author, reviewer, reader 가운데 하나>' OP='<add 또는 remove>' bash -euo pipefail <<'EOF'
set +x +a; unset cur new now pub
die() { echo "$1. 멈춘다"; exit 1; }
case "$CLUSTER" in
  prod) ctx=homelab; env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) ctx=homelab-vm; env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) die "CLUSTER는 prod나 vm이다" ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || die "${CLUSTER}의 Infisical 프로젝트 ID가 없거나 꼴이 다르다"
case "$TARGET" in author) role=code_author ;; reviewer) role=pr_review ;; reader) role=isolated_reader ;; *) die "TARGET은 author, reviewer, reader 가운데 하나다" ;; esac
case "$OP" in add|remove) ;; *) die "OP는 add나 remove다" ;; esac
[ "$(kubectl config current-context)" = "$ctx" ] || die "kubectl 문맥이 다르다(기대 $ctx)"
k() { kubectl --context "$ctx" "$@" </dev/null; }
b=~/.infisical/secrets-backup; [ ! -L "$b" ] || die "$b 자리가 링크다"
mkdir -p "$b"; chmod 0500 "$b"
[ -z "$(ls -A "$b")" ] || die "$b 폴더에 남은 파일이 있다. 안의 파일을 지우고 다시 한다"
if touch "$b/.probe" 2>/dev/null; then rm -f "$b/.probe"; die "백업 폴더가 쓰기 가능하다"; fi
trap '[ -z "$(ls -A "$b")" ] || echo "Infisical 백업 파일이 생겼다. 지운다: $b"' EXIT
getreg() { infisical secrets --env "$env" --projectId "$pid" --path /olive/supervisor --silent -o json --include-imports=false --expand=false --secret-overriding=false </dev/null \
  | jq -er '[(. // [])[] | select(.secretKey == "EXECUTOR_REGISTRY") | .secretValue] | if length == 1 then .[0] else error("등록표가 하나가 아니다") end'; }
cur="$(getreg)" || die "등록표를 읽지 못했다. 쓰지 않았다"
jq -e --arg e "$CLUSTER" '.environment == $e and (.revision | type == "number" and . >= 1 and . == floor and . < 9007199254740991) and (.executors | type == "array")' <<<"$cur" >/dev/null || die "등록표의 환경이나 꼴이 예상과 다르다. 쓰지 않았다"
mine="$(jq -c --arg t "$TARGET" '[.executors[] | select(.target == $t)]' <<<"$cur")"; new=
if [ "$OP" = add ]; then
  k -n olive-control rollout status deploy/supervisor --timeout=10m >/dev/null || die "감독의 배포가 끝나지 않았다. 쓰지 않았다"
  k -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_TARGETS")].value}' | jq -e --arg t "$TARGET" 'any(.[]; .target == $t)' >/dev/null || die "감독의 대상 표에 $TARGET 줄이 없다. 2.2부터 본다. 쓰지 않았다"
  jq -e 'any(.executors[]; .role == "diagnosis" and .active)' <<<"$cur" >/dev/null || die "활성 진단 줄이 없다. 진단이 없으면 작성이 이어지지 않는다. 쓰지 않았다"
  pub="$(cat "${OLIVE_PUB_DIR:?공개 키를 둔 폴더(6.1)를 정한다}/$CLUSTER-$TARGET.b64u")" || die "공개 키 파일을 읽지 못했다. 쓰지 않았다"
  [[ "$pub" =~ ^[A-Za-z0-9_-]{43}$ ]] && [ "$(basenc --base64url -d <<<"$pub=" | basenc --base64url | tr -d '=')" = "$pub" ] || die "공개 키가 6.1이 낸 꼴이 아니다. 쓰지 않았다"
  logs="$(k -n "olive-$TARGET" logs deploy/executor -c executor)" || die "실행기 로그를 읽지 못했다. 쓰지 않았다"
  line="$(grep -m1 'store_opened storage=' <<<"$logs" || true)"; id="${line##*storage=}"
  [[ "$id" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || die "저장소 ID를 읽지 못했다. 쓰지 않았다"
  row="$(jq -nc --arg t "$TARGET" --arg r "$role" --arg s "$id" --arg k "$pub" '{target: $t, role: $r, instance: $t, storage: $s, public_key: $k, active: true}')"
  if jq -e --argjson r "$row" '. == [$r]' <<<"$mine" >/dev/null; then echo "같은 줄이 이미 있다. 동기화만 확인한다"
  elif [ "$mine" != '[]' ]; then die "$TARGET 줄이 이미 있는데 내용이 다르다. 쓰지 않았다"
  else new="$(jq -c --argjson r "$row" '.revision += 1 | .executors += [$r]' <<<"$cur")"
    jq -e '[.executors[].public_key] | length == (unique | length)' <<<"$new" >/dev/null || die "다른 줄이 같은 공개 키를 쓴다. 쓰지 않았다"
  fi
elif [ "$mine" = '[]' ]; then echo "$TARGET 줄이 이미 빠져 있다. 동기화만 확인한다"
else new="$(jq -c --arg t "$TARGET" '.revision += 1 | .executors |= map(select(.target != $t))' <<<"$cur")"
fi
if [ -n "$new" ]; then
  now="$(getreg)" && [ "$now" = "$cur" ] || die "그사이 등록표가 바뀌었거나 읽지 못했다. 쓰지 않았다. 누가 고쳤는지 보고 처음부터 다시 한다"
  printf '%s' "$new" | infisical secrets set --env "$env" --projectId "$pid" --path /olive/supervisor --type shared --silent 'EXECUTOR_REGISTRY=@/dev/stdin' >/dev/null || die "쓰기가 끝났는지 모른다. 감독을 다시 띄우지 말고 같은 명령을 다시 돌린다"
  now="$(getreg)" && [ "$(jq -cS . <<<"$now")" = "$(jq -cS . <<<"$new")" ] || die "다시 읽은 등록표가 쓴 것과 다르다. 감독을 다시 띄우지 말고 누가 고쳤는지 본다"
fi
jq -r '"판 \(.revision)", (.executors[] | "  - \(.target) \(.role) active=\(.active)")' <<<"${new:-$cur}"
changed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; sleep 2
k -n olive-control annotate externalsecret olive-registry force-sync="$(date +%s)" --overwrite >/dev/null
for _ in $(seq 1 24); do
  st="$(k -n olive-control get externalsecret olive-registry -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}')"
  # 이미 동기화된 상태라 사유만 보면 옛 값을 새 값으로 착각한다. 요청한 뒤의 시각인지도 본다
  [ "${st##* }" = SecretSynced ] && [[ "${st%% *}" > "$changed" ]] && { echo "등록표 끝: $CLUSTER $TARGET $OP"; exit 0; }
  sleep 5
done
die "동기화를 확인하지 못했다. 감독을 다시 띄우지 말고 같은 명령을 다시 돌린다"
EOF
```
