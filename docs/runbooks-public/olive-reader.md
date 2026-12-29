# 올리브 격리 읽기: 켜고 끄기

격리 읽기(`reader`)는 남의 공개 PR 하나를 도구 없는 작업자가 읽고 정해진 꼴의 결과만 돌려주는 역할이다. 앞에서부터 한 단계씩 하고, "바로 볼 것"이 맞을 때만 다음으로 간다.

- **감독이나 세션 파드가 다시 뜨면 답을 쓰던 말은 답 없이 끝난다.** 켜기와 끄기 모두, 새 부탁을 멈추고 보낸 말마다 최종 답("시작했다"는 알림이 아니라)이 나온 뒤에 병합한다. 마지막 교체까지 멈춘 채로 둔다. 그사이 답이 없는 말과 경보는 교체 뒤에 다시 부탁한다.
- **감독이 다시 뜨면 돌고 있던 작업자(읽기, 진단, 작성, 리뷰)도 실패로 끝난다.** 감독을 바꾸는 병합과 재시작마다 [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 한다. 3.3은 읽기만 보므로 이것을 대신하지 못한다.
- **읽는 저장소는 감독 이미지가 정한다**(ukyi-app/olive `src/reader/targets.ts` 의 `READ_TARGETS`). 차트에는 고르는 칸이 없다.
- 표시([PR], [Infisical], [쓰기]), 클러스터와 문맥, 병합 뒤 반영을 보는 명령, 명령 블록은 [olive-author.md](olive-author.md)의 것을 쓴다. 값의 뜻과 함정은 `platform/olive/values.yaml` 의 `reader` 주석에 있다.
- **클러스터에서 해 보지 않은 절차다.** 시험 클러스터에서 먼저 하고, 다르게 된 것이 있으면 이 문서부터 고친다.

## 1. 켜기 전 조건

**할 것:** 아래를 모두 채워 켜는 PR 본문에 적는다. 하나라도 모르면 시작하지 않는다.

1. **관리자가 정할 것:** 켜는 승인, 읽을 저장소, 중계가 쓸 구독 계정 별칭, 실행 하나의 토큰 예산(200000 이상. 작으면 렌더가 멈춘다).
2. **이미지:** 감독, 본체, 읽기 이미지가 읽기 배정과 본체의 읽기 도구를 담은 **같은 olive 커밋**의 빌드이고, 읽기 이미지가 레지스트리에 올라가 있다.
3. **비밀 [Infisical]:** `/olive/executors/reader/EFFECT_SIGNING_KEY` (olive-author.md 6.1, `TARGET=reader`)와 `/bot-accounts/<별칭>/CLAUDE_CODE_OAUTH_TOKEN` (olive-author.md 6.2). 등록표에 이미 `reader` 줄이 있는 클러스터는 서명 키를 새로 넣지 않는다. 그 줄의 공개 키 파일이 남아 있는지 먼저 본다(2.3).
4. **계정 등록 설정:** 감독에 계정을 더 붙였으면(`cluster.olive.extraAccounts`) `accountOrders` 의 `isolated_reader` 에는 중계가 쥔 계정(`reader.relay.account`) 하나만 적거나 비워 둔다. 계정 바꾸기(`accountSwitching`)를 켠 클러스터에서는 비워 둘 수 없다(렌더가 멈춘다). 다른 계정을 적거나 읽기를 끈 채 남기면 olive 렌더가 멈춘다. 더하는 차례는 olive-prod.md 11절이다.
5. **재시작 점검:** 운영의 `workerExecutors` 에 `reader` 를 더하기 전에, 시험 클러스터에서 [olive-restart-check.md](olive-restart-check.md)의 2절(재시작 순서)과 4절(메모리 초과 재시작)을 끝내고 결과를 남긴다. 떠 있는 `olive-reader/executor` 에 종료 코드 94의 규칙이 들어 있는지도 그 문서 1절의 조회로 본다. 까닭은 olive-prod.md 1.8이다.
6. **네트워크:** 올리브 `spec.md` D-376의 조건 셋(경보가 운영에 있음, 켜는 날 읽기 실행기 안에서 막힘을 한 번 잼, 경보가 울면 정지하는 절차)이 찼다.

**이상하면 할 것:** 비밀이 없는 채로 2.2를 병합하면 olive Application이 멈춰 감독과 세션의 새 변경까지 기다린다. 비밀을 넣으면 풀린다.

## 2. 켜기

### 2.1 이미지 올리기 [PR]

**할 것:** olive-author.md 2.1과 같다. `author.image.digest` 자리에 `reader.image.digest` 를 적는다. **이미 적혀 있던 읽기 이미지를 바꿀 때는 `diagnosis.profileRevision` 도 올린다.** 읽기의 판은 진단과 같아야 한다. 병합 직전에 [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 한다.

**바로 볼 것:** 감독과 세션의 배포가 끝나고 짧은 대화 한 번에 답이 온다.

### 2.2 감독과 실행기 [PR]

**할 것:** 한 PR에서 함께 바꾼다.

1. `cluster.olive.workerExecutors` 에 `reader` 를 넣는다(이미 `true` 면 그대로 둔다). 처음 넣는 클러스터는 `tools/olive-pki/status.sh` 의 `approved_secrets` 에 `olive-reader/olive-tls` 를 더한다.
2. `reader.relay.account`, `reader.relay.image.digest` 를 채운다. 중계 digest는 `platform/sandbox/values.yaml` 의 `task.image` 에서 `@` 뒤만 옮긴다.
3. `cluster.olive.reader: true` (실행기, 프록시, 중계), `cluster.olive.readerAssign: true` (감독의 배정), `cluster.olive.readerRunTokens`. **`readerBodyTools` 는 `false` 그대로 둔다.** 배정만 켜거나 배정 없이 본체 도구를 켜면 렌더가 멈춘다.
4. `platform/olive/targets.yaml` 의 `reader` 줄을 `start: true` 로 바꾸고, 경보 규칙(`platform/observability/stack/vmalert/rules/olive.yaml` 과 그 시험)과 CLI 시험을 맞춘다. 병합한 뒤 CLI를 다시 설치한다.

**병합 직전:** 감독이 다시 뜬다. [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 한다.

**함정:** `start: true` 는 두 클러스터에 함께 걸린다. 읽기를 켜지 않은 클러스터에서는 `homelab olive start` 가 읽기를 건너뛰고 나머지를 켠다. 출력에서 볼 것은 olive-author.md 2.5에 있다.

**바로 볼 것:** 감독이 `successfully rolled out` 이고, 다음 줄에 `"target":"reader"` 가 있고, 나머지 두 줄의 끝이 `SecretSynced` 다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
kubectl -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_TARGETS")].value}{"\n"}'
kubectl -n olive-reader get externalsecret olive-effect-signing-key -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
kubectl -n olive-reader-relay get externalsecret reader-relay-credential -o jsonpath='{.status.refreshTime} {.status.conditions[?(@.type=="Ready")].reason}{"\n"}'
```

**이상하면 할 것:** 대상 표에 `reader` 가 없으면 2.3으로 가지 않는다. 줄부터 넣으면 감독이 93으로 끝난다.

### 2.3 실행기 띄우고 등록하기 [쓰기] [Infisical]

**할 것:** olive-author.md 2.3과 같은 차례다. `homelab olive start --only reader --apply`, 6.3 블록을 `TARGET=reader OP=add` 로, 마지막 줄이 `등록표 끝:` 일 때만 [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 하고 감독을 다시 띄운다. 로그에서 볼 이름은 `reader_tools` 와 `worker_executors` 다.

**6.3을 돌리기 전에** 둘을 본다. 다시 켤 때와 줄을 되돌릴 때도 같다.

- **공개 키 파일:** `$OLIVE_PUB_DIR/<클러스터>-reader.b64u` 가 있다. `OP=add` 는 같은 줄이 이미 있어도 이 파일부터 읽고, 없으면 쓰지 않고 멈춘다. olive-prod.md 1.8로 만든 파일은 이름이 `reader.b64u` 라 이 이름으로 복사한다.
- **기존 줄:** 등록표(`/olive/supervisor` 의 `EXECUTOR_REGISTRY`)에 `reader` 줄이 있으면 그 공개 키가 파일의 값과 같고, 저장소 ID가 지금 실행기 로그의 `store_opened storage=` 와 같다. 다르면 블록이 쓰지 않고 멈춘다. 줄을 바꾸기 전에 3.3으로 0을 본다.

**바로 볼 것:** `reader_tools` 줄이 `linked=true readerExecutors=1` 이고, 마지막 `worker_executors` 줄의 `missing` 과 `policyMismatch` 에 `executor/isolated_reader/` 가 없다.

### 2.4 본체에게 도구 주기 [PR]

**할 것:** `cluster.olive.readerBodyTools: true` 로 바꾸고 세션 판을 올린다. **2.2와 한 PR에 넣지 않는다.**

**바로 볼 것:** 본체 command에 `reading` 이 있다(olive-author.md 2.4의 명령). 뒤에 다른 인자가 더 있을 수 있다(차례는 `platform/olive/templates/session-deployment.yaml` 의 본체 `command` 주석). 그다음 허용된 저장소의 PR 하나를 읽어 달라고 부탁해 답을 받는다.

**이상하면 할 것:** 본체가 81로 끝나면 이 인자를 모르는 이미지다. 이 PR을 되돌린다.

## 3. 끄기

**이 차례대로만 한다.** 배정을 먼저 끄고, 실행기와 등록 줄은 도는 읽기가 끝난 뒤에 없앤다. 감독은 등록 줄의 키로만 읽기의 끝을 확인하므로, 줄이 먼저 빠지면 작업자 자리가 묶일 수 있다. 시작하지 않은 읽기를 남긴 채 감독 이미지를 되돌려도 같다.

### 3.1 본체 도구 끄기 [PR]

**할 것:** `cluster.olive.readerBodyTools: false` 로 바꾸고 세션 판을 올린다.

**바로 볼 것:** 본체 command에 `reading` 이 없다(olive-author.md 2.4의 명령). 그다음, 읽기를 맡긴 말에서 진단도 맡겼으면 그 진단까지 끝나길 기다린다. 배정을 끄면 남은 진단이 `budget_exhausted` 로 배정되지 않을 수 있다.

### 3.2 배정 끄기 [PR]

**할 것:** `cluster.olive.readerAssign: false` 하나만 바꾼다. 감독의 읽기 환경 둘만 빠지고 감독이 같은 이미지로 다시 뜬다. **`reader` 는 `true` 그대로 둔다.** 실행기와 등록 줄이 남아야 감독이 남은 읽기의 끝을 확인한다.

**병합 직전:** [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 한다. **실행기를 남겨 두어도 도는 읽기는 감독이 다시 뜨면 실패로 끝난다.**

**바로 볼 것:** 배포가 끝나고 마지막 줄이 `읽기 배정 꺼짐` 이다.

```bash
kubectl -n olive-control rollout status deploy/supervisor --timeout=10m
names="$(kubectl -n olive-control get deploy supervisor -o jsonpath='{.spec.template.spec.containers[?(@.name=="supervisor")].env[*].name}')"
case " $names " in
  "  ") echo '읽지 못했다. 다시 부른다' ;;
  *' OLIVE_READER_'*) echo '읽기 배정이 아직 켜져 있다' ;;
  *) echo '읽기 배정 꺼짐' ;;
esac
```

이 감독은 시작하지 않은 읽기를 기한이 지난 것까지 닫고(로그 `assign_held` 의 `reader_off`), 새 읽기를 시작하지 않는다.

### 3.3 대기 0과 점유 0 보기

**할 것:** 이 차례로 부른다.

```bash
homelab olive watch --apply --json
homelab olive release --apply --verbose
```

**바로 볼 것:** 첫 명령에 끝나지 않은 `isolated_reader` 줄(`대기 중` 포함)이 없고, 둘째 명령의 실행과 점유 관측 **양쪽에** `executor/isolated_reader/` 가 없다. 명령이 실패했거나, 목록이 길어 잘렸거나, `실행 목록이 길어 빠진 실행이 있음` 이 나오면 없는 것으로 치지 않는다.

**읽기가 없는지는 `status` 의 `대기` 수로 보지 않는다.** 배정 전 부탁도 세는데 만료돼도 남아 0이 되지 않을 수 있다. 그 부탁은 자리를 쥐지 않는다. 다만 만료 전에 배정을 다시 켜면 배정될 수 있다.

**이상하면 할 것:** 등록 줄과 실행기를 그대로 두고 기다린다. 대기 중인 읽기는 감독이 곧 다시 닫고, 도는 읽기는 실행기가 끝을 알리면 풀린다. 스스로 풀리지 않으면 [olive-prod.md](olive-prod.md) 7절이다. 실행기를 지우는 것으로 풀지 않는다.

### 3.4 등록 줄 빼기 [Infisical] [쓰기]

**할 것:** olive-author.md 6.3을 `TARGET=reader OP=remove` 로 돌리고, `등록표 끝:` 을 본 뒤에만 [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 하고 감독을 **같은 이미지로** 다시 띄운다. 그다음 3.3을 **한 번 더** 한다.

**바로 볼 것:** 6.3이 낸 목록에 `reader` 가 없고, 감독이 정상이고, 3.3이 다시 0이다.

**이상하면 할 것: 줄을 이미 뺐는데 읽기의 실행이나 점유가 보이면 줄부터 되돌린다.** `readerAssign` 은 `false` 그대로 둔다.

1. 읽기 실행기가 떠 있는지 본다. 6.3은 실행기 로그에서 저장소 ID를 읽는다. 3.5에서 이미 내렸으면 `homelab olive start --only reader --apply` 로 다시 띄운다. 3.6까지 병합했으면 그 PR부터 되돌린다.
2. 2.3의 "6.3을 돌리기 전에"를 보고 6.3을 `TARGET=reader OP=add` 로 돌린다. **뺀 줄과 같은 공개 키와 저장소 ID여야 한다.** 새 서명 키를 만들거나 저장소를 비우지 않는다.
3. `등록표 끝:` 을 본 뒤 감독을 다시 띄우고(이때만 자리가 비기를 기다리지 않는다. 까닭과 볼 것은 olive-author.md 4.3의 "이상하면 할 것"이다), 마지막 `worker_executors` 줄의 `missing` 에 `executor/isolated_reader/` 가 없는지 본다.
4. 3.3이 0이 되면 3.4를 처음부터 다시 한다. 풀리지 않으면 olive-prod.md 7절이다.

### 3.5 실행기를 0으로 내리기 [쓰기]

**할 것:** `kubectl config current-context` 로 클러스터를 확인하고 돌린다. **시험 클러스터에서는 빠뜨리지 않는다.** 고정 셸 프로그램(`roleProfiles.isolated_reader`)이 있는 클러스터는 3.6 뒤에도 Deployment가 남고, Argo CD는 replicas를 건드리지 않아 고정 셸 실행기가 하나 떠 있게 된다.

```bash
# 표식부터 지운다. 남은 채 0이면 15분 뒤 꺼짐 경보가 운다
kubectl annotate namespace olive-reader homelab.ukyi.app/olive-started-
kubectl -n olive-reader scale deploy/executor --replicas=0
kubectl -n olive-reader wait --for=delete pod -l app.kubernetes.io/component=executor --timeout=5m
kubectl -n olive-reader get deploy executor -o jsonpath='replicas={.spec.replicas}{"\n"}'
kubectl -n olive-reader get pods
```

**바로 볼 것:** `replicas=0` 이고 마지막 명령이 `No resources found` 다.

**이상하면 할 것:** 파드가 남아 있으면 3.6으로 가지 않는다. 강제로 지우지 않고 끝나길 기다린다.

### 3.6 실행기 끄기 [PR]

**할 것:** `cluster.olive.reader: false`. 나머지는 클러스터에 따라 다르다.

- **고정 셸 프로그램이 없는 클러스터**(`roleProfiles` 에 `isolated_reader` 가 없음)는 `workerExecutors` 의 `reader` 와 `approved_secrets` 의 줄도 같은 PR에서 뺀다.
- **마지막 클러스터면** `targets.yaml` 의 `start` 와 경보, CLI 시험도 되돌리고, **병합한 뒤 관리자 CLI를 `cli/README.md` 머리의 명령으로 다시 설치한다.** CLI는 대상 표를 빌드할 때 넣는다. 옛 CLI로 `homelab olive start --apply` 를 부르면 고정 셸 실행기가 다시 켜진다.
- **다른 클러스터가 아직 켜져 있으면** 표가 `start: true` 로 남아 새 CLI도 이 실행기를 켠다. 끈 클러스터에서는 olive-author.md 2.5처럼 대상을 하나씩 켠다.

**병합 직전:** `workerExecutors` 에서 `reader` 를 빼면 감독이 다시 뜬다. [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 한다.

**바로 볼 것:** `kubectl get ns olive-reader-egress olive-reader-relay` 가 둘 다 NotFound이고, 감독이 정상이고, 짧은 대화에 답이 온다. 시험 클러스터는 3.5의 뒤 두 명령이 그대로 0이다. CLI를 다시 설치했으면 `homelab olive start --only reader` 가 `켤 수 있는 대상이 아니다` 로 끝난다(64).

**이상하면 할 것:** 감독이 93이면 등록 줄이 남은 것이다(olive-author.md 5절).

### 3.7 감독 이미지 되돌리기 [PR]

**할 것:** 필요할 때만, 맨 나중에 한다. 병합 직전에 [직전 확인](olive-author.md#감독을-다시-띄우기-직전에)을 한다. 1절의 4에서 고친 등록 설정(`orders` 와 `accounts`)도 함께 되돌린다. 앞 이미지는 이 역할의 `subscriptions` 를 받지 않아 91로 끝난다.

## 4. 막혔을 때

**모든 읽기가 `login_failed` 로 끝난다.** 중계가 가짜 자격을 진짜 토큰으로 바꾸지 못했다. `reader-relay-credential` 의 동기화와 중계 로그를 본다.

**감독이 91로 끝난다.** 로그에 나온 이름을 본다. 진단이 꺼졌거나, 배정 기한이 420000보다 짧거나, 토큰 예산이 역할 프로그램의 고정 상한(200000)보다 작거나, 1절의 4를 빠뜨린 것이다.

**모델 호출이 모두 403이다.** `reader.relay.model` 이 역할 프로그램의 모델과 다르다.

## 5. 막지 못하는 것

- **읽은 글의 요약은 같은 세션의 다음 말에도 문맥으로 남는다.** 같은 입력에서 읽기와 작성을 함께 맡기는 것만 감독이 막는다.
- **그럴듯한 거짓 요약은 가려내지 못한다.** 결과는 지시도 승인도 아니다.
- **`api.github.com` 은 공개 GitHub 전체다.** 프록시는 저장소를 가리지 않는다. 읽을 저장소를 좁히는 것은 감독과 역할 프로그램이다.
- **NetworkPolicy는 노드에서 파드로 들어오는 연결과 파드가 뜬 직후의 짧은 틈을 막지 못한다.** 규칙을 거는 쪽(k3s 안의 kube-router)이 뜨지 않으면 아예 걸리지 않는다.
