# 올리브 작성과 자체 리뷰: 켜고 끄기

작성(`author`, 코드 변경을 만드는 작업자)과 자체 리뷰(`reviewer`, 그 변경을 다른 회사 모델이 한 번 보는 작업자)를 켜고 끄는 순서다. 앞에서부터 한 단계씩 따라 하고, 한 단계의 "바로 볼 것"이 맞을 때만 다음으로 간다.

- **자체 리뷰(3절)는 지금 켤 수 없다.** 올리브 코드에 리뷰를 배정하는 길과 리뷰용 자격이 아직 없다. 3절 첫머리의 조건이 채워지기 전에는 그 절을 시작하지 않는다.
- **작성도 1절의 조건이 모두 맞아야 시작한다.** 하나라도 모르면 "아니오"로 친다.
- **진행 중인 대화가 끊긴다.** 켜기 네 단계와 끄기 모두 감독이나 세션 파드가 다시 뜬다. 대화가 없는 때에 한다.
- **작성의 결과는 보관한 변경 묶음까지다.** 대상 저장소는 시험용 하나(`ukyi-app/homelab-smoke`)이고 PR은 만들지 않는다.
- 값 하나하나의 뜻과 함정은 `platform/olive/values.yaml` 의 `author`, `reviewer` 주석에 있다. 올리브 자체를 켜고 끄기, 토큰 바꾸기, 자리 풀기는 [olive-prod.md](olive-prod.md), 시험 클러스터의 세션은 [olive-session.md](olive-session.md)다.

표시: **[PR]** 관리자가 검토하고 병합한다. **[Infisical]** 비밀 저장소에 쓴다. **[쓰기]** 클러스터를 바꾼다. 셋 다 관리자가 하고, 병합과 쓰기는 `approvals.md` 에 줄로 남긴다. 표시가 없으면 읽기다.

클러스터: 운영은 `CLUSTER=prod`, kubectl 문맥 `homelab`. 시험 클러스터는 `CLUSTER=vm`, 문맥 `homelab-vm`. `kubectl` 이나 `homelab` 을 부르기 전에 `kubectl config current-context` 로 확인한다.

**아직 실제로 해 보지 않았다.** 6절의 블록은 가짜 `infisical`, `kubectl` 로만 돌려 봤다. 작성을 켜고 끄는 전체 순서도 클러스터에서 해 본 적이 없다. 시험 클러스터에서 먼저 하고, 다르게 된 것이 있으면 이 문서부터 고친다.

## 1. 켜기 전 조건

### 1.1 승인과 이미지

**할 것:** 아래를 하나씩 확인한다.

1. **관리자 승인.** 작성을 켜는 승인을 따로 받는다. 올리브를 켠 승인에 들어 있지 않다.
2. **올리브 이미지.** 감독, 본체, 작성 이미지가 작성 배정을 담은 **같은 olive 커밋**의 빌드다. 커밋이 다르면 작성 결과가 `unverified` 나 `commands_changed` 로 끝난다. 그 커밋의 `src/supervisor/roles/policy.ts` 에서 `code_author` 의 대상 이름이 `author` 여야 한다.
3. **현관(봇) 이미지.** 감독이 묻는 저장소 기준(`base_lookup`)에 답하는 판이고, 봇의 변경 기능이 켜져 있으며 정책이 대상 저장소를 허용한다.
4. **승인 방식.** 변경 승인은 관리자의 **이번 메시지나 버튼**으로만 된다. 앞 대화나 인용 속의 글로 승인되는 판이면 켜지 않는다.

**바로 볼 것:** 네 가지에 모두 "예"라고 답하고, 근거로 삼은 커밋과 승인 줄을 켜는 PR 본문에 적었다.

**이상하면 할 것:** 시작하지 않는다. 기준 조회가 안 되는 채로 켜면 작성 부탁마다 `base_unavailable` 로 끝난다(감독 로그 `author_base`).

### 1.2 앞 대화와 입력 판

**할 것:** `platform/root/values-<클러스터>.yaml` 에서 두 값을 본다.

| `frontHistory` | `frontInputVersion` | 작성을 켜도 되나 |
|---|---|---|
| `false` | 1 또는 2 | 된다 |
| `true` | 2 | 된다 |
| `true` | 1 | **안 된다** |

**바로 볼 것:** 켤 클러스터의 조합이 "된다"다.

**이상하면 할 것:** 앞 대화를 끄거나 판을 2로 올린 뒤 다시 온다(olive-prod.md 9절). **렌더와 CI는 금지 조합을 막지 않는다.** 판 1은 앞 대화를 인용 칸에 섞어, 본체가 옛말과 이번 말을 가르지 못한다.

### 1.3 비밀 두 자리 [Infisical]

**할 것:** 2단계 PR을 병합하기 **전에** 넣는다.

- `/olive/executors/author/EFFECT_SIGNING_KEY`: 작성 실행기만 쓰는 새 서명 키. 6.1 블록을 `TARGET=author` 로 돌린다.
- `/bot-accounts/<별칭>/CLAUDE_CODE_OAUTH_TOKEN`: 모델 중계가 쥘 계정의 토큰. 그 별칭에 이미 있으면 그대로 쓴다. 없으면 6.2 블록.

**바로 볼 것:** 마지막 줄이 각각 `서명 키 끝:`, `토큰 끝:` 이다. 공개 키 파일은 2.3에서 쓰므로 지우지 않는다.

**이상하면 할 것:** 블록이 낸 까닭을 고치고 다시 한다. 비밀이 없는 채로 병합하면 olive Application이 멈춰 **감독과 세션의 새 변경까지** 기다린다. 폴더가 없으면 ClusterSecretStore에서, 키만 없으면 ExternalSecret에서 멈춘다. 이미 떠 있는 대화 파드는 내려가지 않는다. 비밀을 넣으면 풀린다.

첫 동기화는 2단계를 병합한 뒤에 확인한다(2.2).

## 2. 작성 켜기

네 단계다. 2.1, 2.2, 2.4는 **PR 하나씩**이고 2.3은 클러스터에서 한다. 앞 단계가 클러스터에 반영된 뒤 다음으로 간다.

### 2.1 이미지 올리기 [PR]

**할 것:** `platform/olive/values.yaml` 에서 넷을 함께 바꾼다: `image.digest`, `session.body.image.digest`, `author.image.digest`, `session.profileRevision`.

시험 클러스터만 켤 때는 감독, 본체, 세션 판을 공용 값에 적지 않는다. `platform/root/values-vm.yaml` 의 `cluster.olive.imageDigests` (`olive`, `body`)와 `profileRevisions.session` 에 적는다. 공용 값을 바꾸면 켜지 않은 클러스터도 다시 뜬다. `author.image.digest` 는 켠 클러스터에만 렌더되므로 공용 값에 적는다.

**바로 볼 것:** 두 명령이 모두 `successfully rolled out` 으로 끝나고, 짧은 대화 한 번에 답이 온다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
kubectl -n olive-session rollout status deploy/session --timeout=10m
```

**이상하면 할 것:** PR을 되돌린다. 2.2로 가지 않는다. 작성을 모르는 감독은 오류 없이 작성만 꺼진 채 뜨므로, 여기서 멀쩡해 보여도 커밋(1.1의 2)을 다시 본다.

### 2.2 감독과 실행기 [PR]

**할 것:** 한 PR에서 함께 바꾼다.

1. `platform/olive/author-target.yaml` 의 줄을 `targets.yaml` 의 **session 줄 바로 뒤**로 옮기고 `start: true` 로 바꾼다. 원래 파일은 지운다.
2. `author.limits.runTokens`, `author.relay.account`, `author.relay.image.digest` 를 채운다. 중계 digest는 `platform/sandbox/values.yaml` 의 `task.image` 와 같은 값이다.
3. `tools/olive-pki/status.sh` 의 `approved_secrets` 에서 켜는 클러스터에 `olive-author/olive-tls` 를 더한다. 관리자가 승인하는 읽기 목록이다.
4. 경보 규칙(`platform/observability/stack/vmalert/rules/olive.yaml`, 시험 `tests/olive.test.yaml`)과 CLI 시험(`cli/test/commands/olive.test.ts` 의 대상 목록과 정지 대상 수)을 새 줄에 맞춘다.
5. `cluster.olive.author: true`. **`authorBodyTools` 는 `false` 그대로 둔다.**

병합한 뒤 관리자 CLI를 `cli/README.md` 머리의 명령으로 다시 설치한다. 옛 CLI는 새 대상을 켜지도 멈추지도 못한다.

**바로 볼 것:** 두 줄 모두 끝이 `SecretSynced` 다. 실행기가 0개인 것은 정상이다.

```bash
kubectl -n olive-author get externalsecret olive-effect-signing-key -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
kubectl -n olive-author-relay get externalsecret author-relay-credential -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
```

**이상하면 할 것:** 1.3의 폴더와 키 이름을 본다. 이 확인은 **처음 한 번**에만 맞다. 한 번 동기화된 뒤에는 원본이 사라져도 Application이 Healthy일 수 있고 마지막 값이 남는다. 값을 바꾼 때에는 앞의 시각이 바꾼 뒤인지까지 본다.

### 2.3 실행기 띄우고 등록하기 [쓰기] [Infisical]

**할 것:** 차례를 바꾸지 않는다.

1. `homelab olive start --only author` 로 계획을 보고, `--apply` 를 붙여 켠다. 0은 켜짐, 3은 아직 준비 전(다시 부른다), 1은 거절이다.
2. 6.3 블록을 `TARGET=author OP=add` 로 돌린다. 저장소 ID를 읽어 등록표에 줄을 넣고 동기화까지 확인한다.
3. 마지막 줄이 `등록표 끝:` 일 때만 감독을 다시 띄운다. 감독은 등록표를 뜰 때 한 번만 읽는다.

```bash
kubectl -n olive-control rollout restart deploy/supervisor
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
logs="$(kubectl -n olive-control logs deploy/supervisor -c supervisor)"
grep -E ' (author_tools|worker_executors) ' <<<"$logs" | tail -5
```

**바로 볼 것:** 둘 다 맞아야 한다. `author_tools` 줄이 `linked=true authorExecutors=1` 이고, **마지막** `worker_executors` 줄의 `missing` 과 `policyMismatch` 에 `executor/code_author/` 가 없다. `linked` 는 등록됐다는 뜻일 뿐이라 실행기가 붙었는지는 뒤의 줄로 본다. 그 줄이 아직 없으면 복원이 끝날 때까지 기다린다.

**이상하면 할 것:** 2.4로 가지 않는다. 감독이 뜨지 않으면 5절의 "감독이 93"을 본다. `missing` 에 있으면 작성 실행기 파드와 로그를, `policyMismatch` 에 있으면 실행기와 감독의 이미지와 프로필 판을 본다.

### 2.4 본체에게 도구 주기 [PR]

**할 것:** `cluster.olive.authorBodyTools: true` 로 바꾸고 세션 판을 올린다(공용 `session.profileRevision`, 시험 클러스터만이면 `profileRevisions.session`). **2.2와 한 PR에 넣지 않는다.** 2.3이 끝나기 전에 켜면 본체가 변경을 맡길 수 있다고 말하고 늘 거절당한다.

**바로 볼 것:** 배포가 끝나고, 출력의 마지막 인자가 `author` 다. 그다음 시험 저장소에 작은 변경 하나를 부탁해 변경 묶음이 보관됐다는 답을 받는다.

```bash
kubectl -n olive-session rollout status deploy/session --timeout=10m
kubectl -n olive-session get deploy session -o jsonpath='{.spec.template.spec.containers[?(@.name=="body")].command}{"\n"}'
```

**이상하면 할 것:** 본체가 81로 끝나면 다섯째 인자를 모르는 이미지다. 이 PR을 되돌리고 2.1의 본체 digest를 본다. 답이 거절이면 감독 로그의 `author_base` 를 본다. 작성이 도는 동안(길면 45분) 진단은 기다린다. 고장이 아니다.

### 2.5 한 클러스터에서만 켰을 때

**할 것:** 켜지 않은 클러스터에서는 `homelab olive start --only <대상>` 으로 하나씩 켠다.

**바로 볼 것:** 대상마다 0으로 끝난다.

**이상하면 할 것:** `--only` 없이 부르면 "켤 수 없음: 네임스페이스나 Deployment가 없거나…(author)"로 아무것도 켜지 않는다. 고장이 아니라 CLI의 대상 표를 두 클러스터가 함께 쓰기 때문이다.

## 3. 자체 리뷰 켜기

### 3.1 시작해도 되는지

**셋이 모두 채워지기 전에는 3.2로 가지 않는다.** 지금은 1번이 채워지지 않았다.

**할 것:**

1. **올리브 코드.** 올릴 olive 커밋의 `src/supervisor/roles/policy.ts` 에서 `pr_review` 의 대상이 `reviewer` 이고 자격 방식이 비어 있지 않다. 감독이 리뷰 프로그램이 받는 대체 자격을 보낸다. 지금의 공통 대체 자격은 리뷰 프로그램이 `auth_not_subscription` 으로 거절한다.
2. **봇 이미지.** 중계가 `POST /backend-api/codex/responses` 를 여는 판이다. 모르는 판이면 중계가 뜨지 않는다.
3. **토큰을 새로 넣는 길.** `CODEX_ACCESS_TOKEN` 은 수명이 짧다. 다 되기 전에 새 값을 넣는 방법과 맡을 사람을 정했다.

**바로 볼 것:** 작성이 2.4까지 끝나 잘 돌고, 위 셋이 모두 "예"다.

**이상하면 할 것:** 켜지 않는다. 배정하는 길 없이 켜면 리뷰는 모두 `no_fixed_target` 으로 보류된다. **로그의 `linked=true` 는 리뷰가 된다는 뜻이 아니다.**

### 3.2 켜기 [Infisical] [PR] [쓰기]

**할 것:** 2.1에서 2.3까지와 같은 차례다. **`author` 와 `authorBodyTools` 는 `true` 그대로 둔다.** 2.2의 "`authorBodyTools` 는 `false`"를 따라 하면 작성이 꺼진다. 다른 것만 적는다.

- 비밀: `/olive/executors/reviewer/EFFECT_SIGNING_KEY` (6.1, `TARGET=reviewer`)와 `/bot-accounts/<별칭>/CODEX_ACCESS_TOKEN`. 뒤의 것을 넣는 블록은 이 문서에 없다. 3.1의 3에서 정한 길로 넣는다. Claude 토큰을 넣지 않는다.
- 이미지 PR: `reviewer.image.digest` 를 더한다. 다른 올리브 이미지와 같은 커밋이다.
- 실행기 PR: `reviewer-target.yaml` 의 줄을 `targets.yaml` 의 **author 줄 바로 뒤**로 옮겨 `start: true` 로 바꾸고 원래 파일은 지운다. 함께 채울 것은 `reviewer.relay.account`, `reviewer.relay.image.digest` (작성 중계와 같은 값), 승인 목록 `olive-reviewer/olive-tls`, `cluster.olive.reviewer: true`. 경보와 CLI 시험도 같이 고치고 CLI를 다시 설치한다.
- 첫 동기화: ns `olive-reviewer` 의 `olive-effect-signing-key`, ns `olive-reviewer-relay` 의 `reviewer-relay-credential`.
- 등록: `homelab olive start --only reviewer --apply`, 6.3을 `TARGET=reviewer OP=add` 로, 감독 다시 띄우기.

**바로 볼 것:** 따로 셋을 본다. 6.3이 낸 목록에 `reviewer pr_review active=true` 가 있다. 마지막 `worker_executors` 줄의 `missing`, `policyMismatch` 에 `executor/pr_review/` 가 없다. **작은 변경 하나를 부탁해 리뷰 결과가 실제로 왔다.** 등록표에서 줄이 빠져도 앞의 로그는 정상으로 보이므로 셋째가 진짜 확인이다.

**이상하면 할 것:** 4절의 끄기를 `reviewer` 만 한다. 작성은 그대로 둔다.

## 4. 끄기

**자체 리뷰를 켰으면 리뷰를 먼저 끄고, 반영된 것을 본 뒤 작성을 끈다.** 4.1에서 4.4까지를 `reviewer` 로 한 번, `author` 로 한 번 한다. 로그와 목록에서 볼 이름은 작성이 `executor/code_author/`, 리뷰가 `executor/pr_review/` 다.

올리브 전체를 먼저 내리지 않는다. 딸린 리소스가 추적 없이 남을 수 있다.

### 4.1 새 부탁 멈추기 [PR]

**할 것:** `cluster.olive.authorBodyTools: false` 로 바꾸고 세션 판을 올린다. 리뷰만 끌 때도 먼저 한다. 새 작성이 새 리뷰를 부르기 때문이다. 리뷰를 다 끈 뒤 2.4로 다시 켠다. 둘 다 끌 때는 이 단계를 한 번만 한다.

**바로 볼 것:** 2.4의 두 명령에서 배포가 끝나고, 마지막 인자가 `author` 가 아니라 `65532` 다.

**이상하면 할 것:** 옛 세션 파드가 남아 있으면 새 부탁이 더 들어온다. 배포가 끝날 때까지 4.2로 가지 않는다.

### 4.2 대기와 점유가 0인지 보기

**할 것:** 이 차례로 부른다. 대기 중인 부탁은 목록을 본 직후에도 시작할 수 있어 **대기를 먼저** 본다.

```bash
homelab olive status --apply
homelab olive release --apply --verbose
```

**바로 볼 것:** 첫 명령의 감독 줄이 `대기 0` 이다. 대기에는 진단 같은 다른 부탁도 함께 들어간다. 둘째 명령이 0으로 끝나고 "목록이 잘렸다"는 줄이 없으며, **실행과 점유 관측 양쪽에** 끄려는 역할의 이름이 없다. 다른 역할의 실행은 있어도 된다.

**이상하면 할 것:** 끝날 때까지 기다렸다가 둘 다 다시 부른다. 스스로 풀리지 않으면 olive-prod.md 7절로 푼다. 명령이 실패했거나 목록이 잘렸으면 0으로 치지 않는다. **남은 채로 등록표 줄이나 실행기를 없애면 끝을 확인할 길이 사라져 진단까지 막히고, 점유 관측은 CLI로 풀 수 없게 된다.**

### 4.3 등록표에서 줄 빼기 [Infisical] [쓰기]

**할 것:** 차례를 바꾸지 않는다.

1. 6.3 블록을 `OP=remove` 로 돌린다. `active` 를 `false` 로 바꾸는 것으로는 안 된다. 줄을 뺀다.
2. 마지막 줄이 `등록표 끝:` 일 때만 2.3의 명령으로 감독을 다시 띄운다.
3. 4.2를 **한 번 더** 한다. 두 조회 사이에 시작한 실행을 여기서 잡는다.

**바로 볼 것:** 6.3이 낸 목록에 그 대상이 없고, 다시 뜬 감독이 정상이고, 4.2가 다시 0이다. 작성을 끌 때는 `author_tools` 줄도 `authorExecutors=0` 이다. 이 숫자는 활성 줄만 세므로 줄을 뺐다는 증거는 6.3의 목록이다.

**이상하면 할 것:** 동기화를 확인하지 못했으면 `OP=sync` 로 확인만 다시 한다. **확인 전에는 감독을 다시 띄우지 않는다.** 옛 등록표를 읽고 뜨면 4.4에서 대상이 빠질 때 감독이 93으로 끝난다. 3번에서 새 점유가 보이면 실행기를 내리지 않는다. `OP=add` 로 줄을 되돌리고 동기화, 감독 다시 띄우기를 한 뒤 실행이 끝나는 것부터 확인한다.

### 4.4 대상 끄기 [PR]

**할 것:** `cluster.olive.<대상>: false` 로 바꾸고, 그 클러스터의 `approved_secrets` 에서 `olive-<대상>/olive-tls` 를 뺀다. 나머지는 다른 클러스터가 아직 쓰는지에 따라 다르다.

- **다른 클러스터가 아직 켜져 있으면** `targets.yaml` 의 줄, 경보 규칙, CLI 시험을 그대로 둔다. CLI도 다시 설치하지 않는다.
- **마지막 클러스터면** 같은 PR에서 `targets.yaml` 의 줄을 원래 파일(`<대상>-target.yaml`, `start: false`)로 되돌리고, 경보 규칙과 CLI 시험도 되돌린다. 원래 파일을 살리지 않으면 다음에 켤 때 렌더가 멈춘다. **배포가 사라진 것을 본 뒤** CLI를 다시 설치한다. 먼저 설치하면 아직 있는 실행기를 멈출 수 없다.

**바로 볼 것:** 첫 명령에 실행기가 없고, 둘째 명령이 정상으로 끝나고, 짧은 대화에 답이 온다.

```bash
kubectl -n olive-author get deploy
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
```

리뷰를 끌 때는 첫 명령의 ns를 `olive-reviewer` 로 바꾼다.

**이상하면 할 것:** 감독이 93이면 5절. 네임스페이스와 저장 공간(PVC)은 일부러 남긴다. 지우지 않는다. 인증서 Secret이 남았는지는 `tools/secret-gone.sh --cluster <클러스터> olive-<대상>/olive-tls` 로 본다(이 대상으로는 해 보지 않았다). 한 클러스터에서만 껐으면 켠 적이 있다는 표식이 남아 **15분 뒤 `OliveDownWhileEnabled` 가 운다.** 표식을 지우는 CLI 명령은 없다. 그 경보를 어떻게 할지 끄기 전에 정한다. 켤 때는 2.5처럼 `--only` 로 켠다.

## 5. 막혔을 때

**감독이 93으로 끝난다.** 등록표를 거절했다. `kubectl -n olive-control logs deploy/supervisor -c supervisor --previous` 에서 까닭을 본다. `unknown_target` 은 감독이 모르는 대상의 줄이 있다는 뜻이다. 켜는 중이면 2.2가 반영되기 전에 줄을 넣은 것이고, 끄는 중이면 줄이 남은 것이다. 6.3을 `OP=remove` 로 돌리고, 끝난 것을 본 뒤 감독을 다시 띄운다. 비활성 줄도 같은 까닭으로 거절된다.

**감독이 91로 끝난다.** 환경 변수를 거절했다. 로그에 변수 이름이 나온다. 2.2에서 채운 값을 본다.

**olive Application이 멈춰 있다.** 새 비밀이 없는 것이 흔한 까닭이다. 1.3과 2.2의 확인을 다시 한다. 감독과 세션의 새 변경도 함께 기다린다.

**작성이 `base_unavailable` 로 거절된다.** 현관이 저장소 기준을 읽지 못한 것이다. 감독 로그 `author_base` 줄의 `why` 가 까닭이다. 1.1의 3을 본다.

**모델 호출이 모두 403이다.** 중계의 `author.relay.model` 이 올리브의 작성 프로그램이 쓰는 모델(`src/author/claude.ts`)과 다르다.

**작성이 끊겼는데 경보가 없다.** `olive-worker.yaml` 의 경보는 진단만 본다. 작성은 2.3의 `worker_executors` 줄과 4.2의 두 명령으로 직접 본다.

**작업자 자리가 풀리지 않는다.** olive-prod.md 7절. 실행기를 지우는 것으로 풀지 않는다.

**급히 멈춰야 한다.** `homelab olive stop on --apply` 는 올리브 전체를 멈춘다. 2.2 뒤에 CLI를 다시 설치했을 때만 작성 실행기까지 멈춘다.

## 6. 명령 블록

한 번에 하나씩, 저장소 최상위 폴더에서 돌린다. 먼저 `infisical login` (사람 계정)을 하고, **같은 기기에서 다른 `infisical` 명령이 돌고 있지 않은지** 본다. 블록이 CLI의 백업 폴더를 비우고 잠그기 때문이다. 첫 줄의 `CLUSTER` 와 `TARGET` 을 맞춰 넣는다. 비밀 값은 화면, 명령줄, 파일에 남지 않는다.

프로젝트 ID는 운영이 `HOMELAB_INFISICAL_PROJECT_ID`, 시험 클러스터가 `HOMELAB_DEV_PROJECT_ID` 다. `OLIVE_PUB_DIR` 은 공개 키를 둘 **저장소 밖**의 폴더다. 미리 만든다.

### 6.1 서명 키 넣기 [Infisical]

있는 키는 덮어쓰지 않는다. 키를 넣은 뒤 공개 키 파일을 잃었으면 짝을 되찾을 길이 없다. 그 자리의 키를 관리자가 지우고 다시 만든다.

```bash
CLUSTER=prod TARGET=author bash -euo pipefail <<'EOF'
case "$CLUSTER" in
  prod) ctx=homelab; env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) ctx=homelab-vm; env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) echo "CLUSTER는 prod나 vm이다. 멈춘다"; exit 1 ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "Infisical 프로젝트 ID가 없다(prod는 HOMELAB_INFISICAL_PROJECT_ID, vm은 HOMELAB_DEV_PROJECT_ID). 멈춘다"; exit 1; }
case "$TARGET" in author|reviewer) ;; *) echo "TARGET은 author나 reviewer다. 멈춘다"; exit 1 ;; esac
out="${OLIVE_PUB_DIR:?공개 값을 남길 폴더(저장소 밖)를 OLIVE_PUB_DIR로 정한다}/$TARGET.b64u"
[ -d "$OLIVE_PUB_DIR" ] && [ ! -e "$out" ] || { echo "폴더가 없거나 $out 파일이 이미 있다. 쓰지 않았다"; exit 1; }
b=~/.infisical/secrets-backup; mkdir -p "$b"; chmod 0700 "$b"; find "$b" -type f -delete; chmod 0500 "$b"
if touch "$b/.probe" 2>/dev/null; then rm -f "$b/.probe"; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1; fi
names_in() { infisical secrets --env "$env" --projectId "$pid" --path "$1" --silent -o json --include-imports=false --expand=false </dev/null | jq -r '(. // [])[].secretKey'; }
p="/olive/executors/$TARGET"
infisical secrets folders create --env "$env" --projectId "$pid" --path /olive/executors --name "$TARGET" </dev/null >/dev/null 2>&1 || echo "폴더를 만들지 못했다(이미 있으면 정상)"
have="$(names_in "$p")" || { echo "$p 폴더를 읽지 못했다. 쓰지 않았다"; exit 1; }
! grep -qx EFFECT_SIGNING_KEY <<<"$have" || { echo "$p 자리에 키가 이미 있다. 덮어쓰지 않았다"; exit 1; }
key="$(openssl genpkey -algorithm ed25519)"
pub="$(printf '%s\n' "$key" | openssl pkey -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
[[ "$pub" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo "공개 키가 43자가 아니다. 쓰지 않았다"; exit 1; }
printf '%s\n' "$key" | infisical secrets set --env "$env" --projectId "$pid" --path "$p" --silent 'EFFECT_SIGNING_KEY=@/dev/stdin' >/dev/null
unset key
printf '%s\n' "$pub" > "$out"
[ "$(find "$b" -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "서명 키 끝: $CLUSTER $p, 공개 키 파일 $out"
EOF
```

### 6.2 작성 중계의 토큰 넣기 [Infisical]

토큰은 관리자가 `claude setup-token` 으로 받아 가려진 칸에 붙여 넣는다. 있는 토큰은 덮어쓰지 않는다. 바꾸기는 olive-prod.md 4절이다.

```bash
CLUSTER=prod ACCOUNT='<별칭>' bash -euo pipefail <<'EOF'
case "$CLUSTER" in
  prod) ctx=homelab; env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) ctx=homelab-vm; env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) echo "CLUSTER는 prod나 vm이다. 멈춘다"; exit 1 ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "Infisical 프로젝트 ID가 없다(prod는 HOMELAB_INFISICAL_PROJECT_ID, vm은 HOMELAB_DEV_PROJECT_ID). 멈춘다"; exit 1; }
[[ "$ACCOUNT" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]] || { echo "ACCOUNT가 계정 별칭 꼴이 아니다. 멈춘다"; exit 1; }
b=~/.infisical/secrets-backup; mkdir -p "$b"; chmod 0700 "$b"; find "$b" -type f -delete; chmod 0500 "$b"
if touch "$b/.probe" 2>/dev/null; then rm -f "$b/.probe"; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1; fi
names_in() { infisical secrets --env "$env" --projectId "$pid" --path "$1" --silent -o json --include-imports=false --expand=false </dev/null | jq -r '(. // [])[].secretKey'; }
p="/bot-accounts/$ACCOUNT"
infisical secrets folders create --env "$env" --projectId "$pid" --path /bot-accounts --name "$ACCOUNT" </dev/null >/dev/null 2>&1 || echo "폴더를 만들지 못했다(이미 있으면 정상)"
have="$(names_in "$p")" || { echo "$p 폴더를 읽지 못했다. 쓰지 않았다"; exit 1; }
! grep -qx CLAUDE_CODE_OAUTH_TOKEN <<<"$have" || { echo "$p 자리에 토큰이 이미 있다. 덮어쓰지 않았다"; exit 1; }
read -rs -p '중계가 쓸 장기 토큰(화면에 보이지 않음): ' tok </dev/tty; echo
[[ "$tok" =~ ^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{20,}$ ]] || { unset tok; echo "토큰 꼴이 아니다. 쓰지 않았다"; exit 1; }
printf '%s' "$tok" | infisical secrets set --env "$env" --projectId "$pid" --path "$p" --silent 'CLAUDE_CODE_OAUTH_TOKEN=@/dev/stdin' >/dev/null
unset tok
[ "$(find "$b" -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
echo "토큰 끝: $CLUSTER $p"
EOF
```

### 6.3 등록표 줄 넣기, 빼기, 동기화 확인 [Infisical] [쓰기]

`OP` 는 `add`, `remove`, `sync` 가운데 하나다. `sync` 는 등록표를 바꾸지 않고 동기화만 다시 확인한다. 동기화 확인은 "요청한 뒤의 시각"과 `SecretSynced` 를 함께 본다. 이미 동기화된 상태라 사유만 보면 옛 값을 새 값으로 착각한다.

```bash
CLUSTER=prod TARGET=author OP=add bash -euo pipefail <<'EOF'
case "$CLUSTER" in
  prod) ctx=homelab; env=prod; pid="${HOMELAB_INFISICAL_PROJECT_ID:-}" ;;
  vm) ctx=homelab-vm; env=dev; pid="${HOMELAB_DEV_PROJECT_ID:-}" ;;
  *) echo "CLUSTER는 prod나 vm이다. 멈춘다"; exit 1 ;;
esac
[[ "$pid" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "Infisical 프로젝트 ID가 없다(prod는 HOMELAB_INFISICAL_PROJECT_ID, vm은 HOMELAB_DEV_PROJECT_ID). 멈춘다"; exit 1; }
case "$TARGET" in author) role=code_author ;; reviewer) role=pr_review ;; *) echo "TARGET은 author나 reviewer다. 멈춘다"; exit 1 ;; esac
case "$OP" in add|remove|sync) ;; *) echo "OP는 add, remove, sync 가운데 하나다. 멈춘다"; exit 1 ;; esac
[ "$(kubectl config current-context)" = "$ctx" ] || { echo "kubectl 문맥이 $ctx가 아니다. 멈춘다"; exit 1; }
if [ "$OP" != sync ]; then
  b=~/.infisical/secrets-backup; mkdir -p "$b"; chmod 0700 "$b"; find "$b" -type f -delete; chmod 0500 "$b"
  if touch "$b/.probe" 2>/dev/null; then rm -f "$b/.probe"; echo "백업 폴더가 쓰기 가능하다. 멈춘다"; exit 1; fi
  getreg() { infisical secrets --env "$env" --projectId "$pid" --path /olive/supervisor --silent -o json --include-imports=false --expand=false </dev/null \
    | jq -er '[(. // [])[] | select(.secretKey == "EXECUTOR_REGISTRY") | .secretValue] | if length == 1 then .[0] else error("등록표가 하나가 아니다") end'; }
  cur="$(getreg)" || { echo "등록표를 읽지 못했다. 쓰지 않았다"; exit 1; }
  jq -e --arg e "$CLUSTER" '.environment == $e and (.revision | type == "number") and (.executors | type == "array")' <<<"$cur" >/dev/null || { echo "등록표 꼴이 예상과 다르다. 쓰지 않았다"; exit 1; }
  has="$(jq --arg t "$TARGET" '[.executors[] | select(.target == $t)] | length' <<<"$cur")"
  if [ "$OP" = add ]; then
    [ "$has" = 0 ] || { echo "$TARGET 줄이 이미 있다. 쓰지 않았다"; exit 1; }
    pub="$(cat "${OLIVE_PUB_DIR:?공개 값을 둔 폴더(6.1)}/$TARGET.b64u")" || { echo "공개 값 파일을 읽지 못했다. 쓰지 않았다"; exit 1; }
    [[ "$pub" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo "공개 키가 43자가 아니다. 쓰지 않았다"; exit 1; }
    logs="$(kubectl -n "olive-$TARGET" logs deploy/executor -c executor)" || { echo "실행기 로그를 읽지 못했다. 쓰지 않았다"; exit 1; }
    line="$(grep -m1 'store_opened storage=' <<<"$logs" || true)"; id="${line##*storage=}"
    [[ "$id" =~ ^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$ ]] || { echo "저장소 ID를 읽지 못했다. 쓰지 않았다"; exit 1; }
    new="$(jq -c --arg t "$TARGET" --arg r "$role" --arg s "$id" --arg k "$pub" '.revision += 1 | .executors += [{target: $t, role: $r, instance: $t, storage: $s, public_key: $k, active: true}]' <<<"$cur")"
    jq -e '[.executors[].public_key] | length == (unique | length)' <<<"$new" >/dev/null || { echo "다른 줄이 같은 공개 키를 쓴다. 쓰지 않았다"; exit 1; }
  else
    [ "$has" != 0 ] || { echo "$TARGET 줄이 없다. 쓰지 않았다"; exit 1; }
    new="$(jq -c --arg t "$TARGET" '.revision += 1 | .executors |= map(select(.target != $t))' <<<"$cur")"
  fi
  printf '%s' "$new" | infisical secrets set --env "$env" --projectId "$pid" --path /olive/supervisor --silent 'EXECUTOR_REGISTRY=@/dev/stdin' >/dev/null || { echo "쓰기가 실패했다. 저장됐는지 모른다. 감독을 다시 띄우지 않는다"; exit 1; }
  back="$(getreg)" || { echo "쓴 뒤 다시 읽지 못했다. 감독을 다시 띄우지 않는다"; exit 1; }
  [ "$(jq -cS . <<<"$back")" = "$(jq -cS . <<<"$new")" ] || { echo "다시 읽은 등록표가 쓴 것과 다르다. 감독을 다시 띄우지 않는다"; exit 1; }
  [ "$(find "$b" -type f | wc -l)" -eq 0 ] || { echo "Infisical 백업 파일이 생겼다. 멈춘다"; exit 1; }
  jq -r '"판 \(.revision)", (.executors[] | "  - \(.target) \(.role) active=\(.active)")' <<<"$new"
fi
changed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; sleep 2
kubectl -n olive-control annotate externalsecret olive-registry force-sync="$(date +%s)" --overwrite >/dev/null
for _ in $(seq 1 24); do
  st="$(kubectl -n olive-control get externalsecret olive-registry -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}')"
  [ "${st##* }" = SecretSynced ] && [[ "${st%% *}" > "$changed" ]] && { echo "등록표 끝: $CLUSTER $TARGET $OP"; exit 0; }
  sleep 5
done
echo "동기화를 확인하지 못했다. 감독을 다시 띄우지 않는다"; exit 1
EOF
```
