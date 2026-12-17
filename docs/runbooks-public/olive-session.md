# 올리브 세션 파드: 시험 클러스터에서 세우기

시험 클러스터(VM)에서 세션 파드(O10)를 세울 때 관리자가 손으로 하는 절차다. 서명 키를 넣고, 세운 뒤 읽기로 확인하고, 저장소 ID를 얻어 등록표에 세션 줄을 넣고, 되돌린다.

- **지금 코드로는 3절에서 멈춘다.** 1~2절(클러스터를 세우기 전 Infisical, 세운 뒤 읽기 확인)과 6절(되돌리기)은 지금 할 수 있다. 세션 파드를 띄우는 CLI 길이 없고(3절), VM의 현관이 꺼져 있어 감독이 세션 시작 박자까지 가지 않는다(4절 6번). 막는 것과 풀 PR은 7절에 있다.
- 전제: main의 `platform/root/values-vm.yaml` `cluster.olive`에서 `sessionEgress`·`session`·`sessionBody`·`sessionTarget`이 모두 true다. 켜는 차례 검사는 `platform/root/templates/cluster-check.yaml`이 본다.
- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-63(등록표는 관리자가 Infisical에), D-73(실행기 서명 개인 키는 관리자가 만들어 전용 Secret으로), D-197(활성 등록표 줄은 감독의 필수 실행기), D-138(저장소 ID는 exec로 한 줄 읽기, 시험 클러스터 한정 예외 D-117), D-170·D-197(저장소를 비우면 새 저장소 ID로 등록표를 바꾼다). 코드의 원천은 올리브 저장소 README "세션 실행기 진입점"·"감독 진입점"과 `src/supervisor/transport/registry.ts`다.

표시: **[Infisical]** 관리자가 Infisical(dev)에 쓴다. **[쓰기]** 클러스터를 바꾼다(관리자 승인 뒤 관리자가 친다). 표시가 없으면 읽기만 한다. 명령의 `kubectl`은 VM kubeconfig를 가리킨다.

## 1. 클러스터를 세우기 전: Infisical(dev)

### 1.1 세션 실행기 서명 키 [Infisical]

세션 실행기 전용 Ed25519 키쌍을 새로 만든다. 개인 키(PKCS#8 PEM)는 `/olive/executors/session/EFFECT_SIGNING_KEY`에 두고(`platform/olive/templates/executor-externalsecrets.yaml`), 짝 공개 키는 4절의 등록표 줄에 쓴다. 다른 실행기·감독·현관의 키를 다시 쓰지 않는다(등록표가 같은 키를 두 줄에 두면 `key_in_two_roles`·`duplicate_key`로 판 전체를 거절한다).

**없으면 감독도 뜨지 않는다.** ExternalSecret `olive-session/olive-effect-signing-key`(wave 1)가 Ready가 되지 않아 olive Application이 wave 1에서 멈추고, 감독을 포함한 Deployment(wave 2)가 만들어지지 않는다. 그래서 VM을 세우기 전에 넣는다. 폴더가 없으면 그 폴더를 읽는 ClusterSecretStore `infisical-olive-executor-session`도 Ready가 아니다(`platform/olive/templates/clustersecretstore.yaml` 머리 주석).

값이 화면·셸 기록·파일에 남지 않게 개인 키는 셸 변수에만 두고, 셸 내장 `printf`로 파이프에 흘려 Infisical CLI가 표준 입력에서 읽게 한다(`이름=@경로` 꼴). 명령줄에는 값이 없어 셸 기록과 프로세스 목록에도 남지 않는다. 공개 키는 비밀이 아니어서 출력한다.

```bash
# 대화형 셸에서. HOMELAB_DEV_PROJECT_ID는 homelab-dev 프로젝트 ID(bootstrap.md와 같은 이름)
infisical secrets folders create --env dev --projectId "$HOMELAB_DEV_PROJECT_ID" --path /olive/executors --name session
key=$(openssl genpkey -algorithm ed25519)
printf '%s\n' "$key" | infisical secrets set --env dev --projectId "$HOMELAB_DEV_PROJECT_ID" \
  --path /olive/executors/session --silent 'EFFECT_SIGNING_KEY=@/dev/stdin' >/dev/null
# 짝 공개 키: 공개 키 DER의 끝 32바이트(원시 Ed25519 공개 키)를 채움 없는 base64url로. 43자여야 한다
printf '%s\n' "$key" | openssl pkey -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '='
unset key
```

- 폴더가 이미 있으면 첫 줄이 실패한다. 그대로 다음 줄로 간다.
- 마지막 출력(43자)을 4절 3번에 쓸 때까지 적어 둔다. 등록표는 이 꼴만 받는다: 정규 base64url 43자이고 그 32바이트가 Ed25519 점이어야 한다(아니면 `bad_public_key`, `src/supervisor/transport/registry.ts`).
- **짝을 잃으면 키를 새로 만든다.** 공개 키를 적기 전에 셸을 닫았으면 같은 개인 키에서 공개 키를 다시 얻을 길이 이 절차에 없다(개인 키를 읽지 않는다). 위 블록을 다시 돌려 개인 키를 덮어쓴다(`secrets set`은 있는 키를 바꾼다).
- `EFFECT_SIGNING_KEY=@/dev/stdin`으로 표준 입력을 읽는 동작은 Infisical CLI 0.45.21의 도움말 꼴(`이름=@/path/to/file`)에서 온 것이고, 이 키로 돌려 본 적은 없다. 실패하면 키는 쓰이지 않는다. 그때는 위 블록을 다시 돌리기 전에 1.2로 키가 없는지 본다.

### 1.2 확인 [읽기]

값 없이 이름만 본다. 목록 JSON에는 값도 오지만 `jq`가 이름만 남긴다(bootstrap.md의 같은 꼴).

```bash
infisical secrets --env dev --projectId "$HOMELAB_DEV_PROJECT_ID" --path /olive/executors/session --silent -o json \
  --include-imports=false --expand=false </dev/null | jq -r '(. // [])[].secretKey'
```

기대 출력: `EFFECT_SIGNING_KEY` 한 줄.

### 1.3 등록표에는 아직 세션 줄을 넣지 않는다

`/olive/supervisor/EXECUTOR_REGISTRY`의 세션 줄은 4절에서 저장소 ID를 얻은 뒤에 넣는다. 저장소 ID는 세션 파드가 한 번 떠야 생긴다. 먼저 넣으면:

- 대상 표(감독 env `OLIVE_TARGETS`)에 세션 자리가 없을 때(`sessionTarget`이 false인 렌더): 감독이 등록표 적용에서 거절하고 **93**으로 끝난다(CrashLoopBackOff).
- 대상 표에 자리가 있어도 세션 파드가 떠 있지 않으면: 활성 줄의 실행기는 감독의 필수 실행기라(D-197) 감독이 복원 2단계에서 접수를 닫은 채 돈다. 나중에 세션 실행기가 붙으면 감독이 **99**로 끝나 다시 뜬다(고장이 아니다).

감독이 쓰는 나머지 Infisical(dev) 값(`/olive/supervisor`의 지시 서명 키와 등록표, `/bot-accounts/<supervisor.account.name>`의 가짜 토큰)은 세션과 상관없이 올리브를 켠 VM에 이미 있어야 한다(`platform/olive/templates/supervisor-externalsecrets.yaml` 머리 주석).

## 2. 세운 뒤 읽기 전용으로 볼 것

olive Deployment는 Git에서 모두 replicas 0이다(D-38). 감독은 장부 초기화(`homelab olive ledger-init --apply`) 뒤 `homelab olive start --apply`로 켜고, 세션 파드는 그 명령이 켜지 않는다(3절).

| 볼 것 | 명령 | 기대 |
|---|---|---|
| 올리브 동기화 | `kubectl -n argocd get application olive` | `Synced`, `Healthy`. `Progressing`에서 멈추면 아래 서명 키 줄 |
| 서명 키 | `kubectl -n olive-session get externalsecret olive-effect-signing-key` · `kubectl get clustersecretstore infisical-olive-executor-session` | `SecretSynced`, Ready `True` 둘 다 |
| 세션 자리 | `kubectl -n olive-session get deploy,pods,pvc` | `session` 0/0, 파드 0개, `executor-store`는 파드가 붙기 전이라 `Pending` |
| 출구 프록시 | `kubectl -n olive-egress get deploy,pods` | `egress-proxy` 1/1 Running |
| 감독의 세션 대상 | `kubectl -n olive-control get deploy supervisor -o jsonpath='{..env[?(@.name=="OLIVE_TARGETS")].value}{"\n"}'` | 줄 가운데 `{"namespace":"olive-session","roles":["session"],"target":"session"}` 하나 |
| 감독(켠 뒤) | `kubectl -n olive-control get deploy,pods` · `homelab olive status` | `supervisor` 1/1 Running, 재시작 0. 세션 줄을 넣기 전이라 세션 실행기를 기다리는 일이 없다 |

감독 로그(`kubectl -n olive-control logs deploy/supervisor`)에는 VM 현관이 꺼진 동안 복원 1단계를 되풀이하는 줄이 남고 접수가 열리지 않는다. 고장이 아니다(4절 6번).

## 3. 세션 파드를 처음 띄우기

**지금은 띄울 길이 없다.** `homelab olive start`는 `platform/olive/targets.yaml`에서 `start: true`인 대상만 켜고(`cli/src/commands/olive-start.ts`), 세션 줄은 `start: false`다. 손으로 replicas를 올리는 것은 이 절차로 쓰지 않는다(D-09·D-21 "관리 기능은 CLI 전용". D-117의 예외는 T1의 감독·작업자 실행기 파드에 대한 것이다).

필요한 다음 PR: `targets.yaml`의 세션 줄을 `start: true`로 바꾸고, 같은 PR에서 꺼짐 경보(`OliveDownWhileEnabled`)의 대상을 맞춘다(`tools/ci/alerting.ts`가 `start`와 대조한다). Argo CD replicas 예외는 `session`을 켠 클러스터에 이미 있다(`platform/root/templates/olive.yaml`). 병합 뒤 관리자 기기의 `homelab` CLI를 다시 설치해야 새 대상 표를 읽는다(`targets.yaml` 머리 주석).

길이 생긴 뒤 띄우면 이렇게 보여야 한다(읽기만).

| 볼 것 | 명령 | 기대 |
|---|---|---|
| 받기(init `fetch`) | `kubectl -n olive-session logs deploy/session -c fetch` | 끝 줄 `ready: hc <판>, claude <판>`(판은 `platform/olive/values.yaml` `session.fetch`) |
| 첫 기동 | `kubectl -n olive-session get pods` | 새 파드의 첫 기동은 규칙 확인으로 제어가 **94**로 끝나 파드 전체가 한 번 다시 뜬다(`기동 단계 generation에서 멈췄다(rule_probe)`). 그 뒤 2/2 Running |
| 제어 | `kubectl -n olive-session logs deploy/session -c control` | 81~89·70~72 종료가 없다. 등록표에 줄이 없으면 감독이 이 실행기를 믿지 않아 다시 붙기를 되풀이한다 |

## 4. 저장소 ID와 등록표 세션 줄

감독은 등록표를 기동 때 한 번만 읽는다(`platform/olive/values.yaml`의 `supervisor.registry` 주석). 그래서 이 절은 **감독이 0인 동안** 하고 감독을 마지막에 켠다(작업자 실행기의 D-165 차례와 같다). 감독이 떠 있으면 멈춘다: 떠 있는 감독을 다시 띄우는 CLI 길이 없다(7절).

1. **세션 파드를 띄운다.** 3절의 길이 생긴 뒤에만 된다. 세션 실행기는 감독 없이도 저장소를 먼저 열어 저장소 ID를 만든다(올리브 README "세션 실행기 진입점" 기동 순서 3).
2. **저장소 ID를 읽는다.** 세션 실행기는 저장소 ID를 로그에 찍지 않는다. 지금 길은 [olive-ledger.md](olive-ledger.md) 3절 2번과 같은 `kubectl exec` 한 줄(D-138, 시험 클러스터 한정 예외 D-117)이고, 세션 파드에 쓰는 것도 승인 기록에 남긴다.

   ```bash
   kubectl -n olive-session exec deploy/session -c control -- bun -e 'console.log(require("node:fs").readFileSync("/var/lib/olive-executor/store/storage-id", "utf8").trim())'
   ```

   성공 모양: UUID 한 줄. 경로는 `platform/olive/values.yaml` `session.store.mountPath` 아래 `store`다.
3. **등록표 새 판 [Infisical]:** `/olive/supervisor/EXECUTOR_REGISTRY` 문서에서 `revision`을 1 올리고 `executors`에 아래 줄을 더한다. 다른 줄과 `environment`(`vm`, `cluster.olive.registryEnvironment`)는 그대로 둔다.

   ```json
   {"target": "session", "role": "session", "instance": "session", "storage": "<2번의 UUID>", "public_key": "<1.1의 43자>", "active": true}
   ```

   - `target`·`instance`는 대상 id `session`이다(`targets.yaml`, 차트의 `olive.instance`). 감독은 이 칸과 저장소 ID로 실행기 이름 `executor/session/session/<저장소 ID>`를 만들어 인사와 대조한다.
   - **활성 줄은 모두 필수 실행기다.** 이번에 띄우지 않을 작업자 실행기의 줄이 `"active": true`로 남아 있으면 그 실행기가 붙지 않아 감독이 접수를 닫은 채 돈다. 그 줄은 `false`로 둔다.
   - 한 줄이라도 틀리면 문서 전체가 거절되고 감독은 93으로 끝난다(`bad_field`, `unknown_role`, `role_not_allowed`, `bad_public_key`, `duplicate_key`, `key_in_two_roles` 등, `src/supervisor/transport/registry.ts`).
4. **동기화를 확인한다.** [olive-ledger.md](olive-ledger.md) 3절 3번의 강제 동기화와 `refreshTime` 확인을 그대로 한다. 바꾼 시각 뒤의 `SecretSynced`를 본 뒤에만 5번으로 간다. 옛 판으로 뜬 감독은 새 줄의 실행기를 믿지 않는다.
5. **감독을 켠다 [쓰기]:** `homelab olive start`로 계획을 보고 `homelab olive start --apply`. 세션 실행기는 감독이 없는 동안 1초에서 두 배씩, 최대 15초 간격으로 다시 붙기를 되풀이하므로(D-197) 감독이 뜨면 곧 붙는다.
6. **확인:** `kubectl -n olive-control get pods`에서 감독이 Running이고 재시작이 0이다(등록표 거절이면 93으로 끝난다, 5절). 세션 실행기가 붙었는지를 따로 보이는 상태 칸은 없다. **VM 현관이 꺼진 동안은 여기까지다.** 감독은 현관이 답해야 복원 1단계를 넘고, 세션 시작 박자는 복원 5단계 뒤의 배정 박자 안에서만 돈다(올리브 README "감독 진입점", `src/supervisor/dispatch/session-loop.md` "켜지는 조건"). 그래서 `session_beat` 줄과 세션 시작은 현관을 켠 뒤에야 나온다(7절).

## 5. 실패 때 종료 코드와 볼 곳

| 어디 | 증상·종료 코드 | 볼 곳 |
|---|---|---|
| olive Application | `Progressing`·`Degraded`에서 멈춤, 감독 Deployment 없음 | `kubectl -n olive-session describe externalsecret olive-effect-signing-key`, `kubectl describe clustersecretstore infisical-olive-executor-session`(1.1의 폴더·키 이름) |
| 감독 | 91 환경, 92 재료(TLS·신뢰 묶음·서명 키), **93 등록표**, 94 장부·결과 폴더, 95 서버 시작, 96·97 끝 차례 | `kubectl -n olive-control logs deploy/supervisor --previous`. 93이면 등록표 문서의 거절 이름과 `OLIVE_TARGETS`의 세션 줄(2절) |
| 감독 | 99, 100 | 고장이 아니다. 99는 빠졌던 필수 실행기가 다시 붙음, 100은 현관의 풀기 확정 |
| 감독 | 접수가 닫힌 채 돎 | 감독 로그의 `closedBecause`. 활성 등록표 줄의 실행기가 모두 붙어 있는지(4절 3번) |
| init `fetch` | Init:Error | `kubectl -n olive-session logs deploy/session -c fetch --previous`. curl의 코드(22 HTTP 오류, 28 시간 초과, 63 크기 상한 넘음)나 1(`size mismatch`·`sha256 mismatch`·`hc version mismatch`) |
| 제어(`control`) | 81 환경, 82 재료(서명 키 파일 포함), 83 저장소, 84 실행기 이름, 88 TLS·감독 소켓, 89 붙은 뒤 치명, 70 세대 표식, 71 rule_missing, 72 앞 세대 폴더, 94 파드 전체 재시작(규칙 확인, `session_stop`) | `kubectl -n olive-session logs deploy/session -c control --previous`(`olive session-executor` 줄), `kubectl -n olive-session describe pod`. 94가 첫 기동 한 번이면 정상(3절) |
| 본체(`body`) | 81 | 본체 env `HTTPS_PROXY`의 꼴(`http://<호스트>:<포트>`만, 올리브 README "본체 init(본체 쪽)") |

종료 코드의 원천: 올리브 README "감독 진입점"·"세션 실행기 진입점"의 표, 받기 init은 `platform/olive/templates/session-deployment.yaml`의 `fetch` 스크립트.

## 6. 되돌리기

차례가 중요하다. 거꾸로 하면 감독이 93으로 끝나거나 olive 동기화가 멈춘다.

1. **세션 파드를 내린다 [쓰기]:** 세션 파드만 0으로 내리는 CLI 길은 없다. 비상 정지 `homelab olive stop on --apply`가 `stop: true`인 대상 전부(세션 포함)에 자물쇠와 replicas 0을 건다(`cli/src/commands/olive-stop-write.ts`). 다시 켤 때는 `homelab olive stop off --apply` 뒤 `homelab olive start --apply`다.
2. **등록표의 세션 줄을 뺀다 [Infisical]:** `"active": false`로 바꾸거나 줄을 지우고 `revision`을 1 올린다. 4절 4번처럼 동기화를 확인한다. 감독은 다음 기동에 이 판을 읽는다.
3. **스위치를 끄는 PR:** `values-vm.yaml`의 `sessionTarget` 등을 끄는 PR은 2번 뒤에만 병합한다. 등록표에 세션 줄이 남은 채 대상 표에서 세션 자리가 빠지면 감독이 93으로 끝난다.
4. **서명 키를 지운다 [Infisical]:** `session`이 꺼진 렌더가 동기화된 뒤에만 지운다. 켜진 채 지우면 ExternalSecret이 `SecretSyncedError`가 된다(Secret은 `deletionPolicy: Retain`이라 남는다).
5. **저장소를 비울 때:** 세션 실행기 저장소는 [olive-ledger.md](olive-ledger.md) 2.3절로 보관 폴더에 옮긴다. 다시 세울 때는 새 저장소 ID라 4절을 다시 한다.

## 7. 지금 막힌 자리

| 막힌 것 | 원인 | 푸는 길 |
|---|---|---|
| 세션 파드를 띄우는 CLI 길 | `targets.yaml` 세션 줄 `start: false`, `homelab olive start`는 `start: true`만 켠다 | homelab PR: 세션 줄 `start: true`와 꺼짐 경보 대상을 같은 PR에서. 병합 뒤 CLI 재설치 |
| 감독이 세션을 시작하지 않음 | VM `cluster.olive.frontDoor`·`test.frontDoor`가 false라 감독이 복원 1단계를 넘지 못하고, 세션 박자는 복원 5단계 뒤에만 돈다 | 관리자가 VM 현관 서명 키 둘을 만든 뒤 공개 키 둘과 `frontDoor: true`를 넣는 homelab PR(`values-vm.yaml` 주석의 O08 F4d) |
| 저장소 ID를 `kubectl exec` 없이 얻는 길 | 세션 실행기가 저장소 ID를 로그·상태에 내지 않는다 | olive PR(기동 기록에 저장소 ID 한 줄 등)과 그 판으로 올리는 homelab PR. 그 전에는 D-138 꼴 exec를 관리자 승인으로 |
| 떠 있는 감독이 새 등록표를 읽게 하는 길 | 감독은 등록표를 기동 때만 읽고, 감독만 다시 띄우는 CLI 명령이 없다 | 4절 차례(감독 0인 동안)로 비켜 간다. 운영 전에는 CLI 명령이 필요한지 정한다 |
