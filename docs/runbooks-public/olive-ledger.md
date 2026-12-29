# 올리브 장부 초기화와 R2 사본 복원: 실행기 저장소를 함께 비운다

감독 장부를 새로 시작하거나(초기화) 노드 밖 사본에서 되살릴 때는 **작업자 실행기와 세션 실행기의 저장소도 함께 비우고, 새 저장소 ID로 등록표를 바꾼다.** 실행기 저장소를 그대로 두면 새 장부(또는 옛 시점의 장부)가 모르는 실행을 실행기가 쥔 채 남고, 같은 저장소 ID로 이어진 실행기의 답을 감독이 가려내지 못한다.

- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-170(실행기 저장소는 사본·스냅샷에서 되살리지 않고, 비운 뒤 새 저장소 ID로 시작하며 등록표를 바꾼다), D-197(장부 초기화와 R2 사본 복원에 세션 실행기 저장소 비우기도 넣는다), D-164(지우지 않고 같은 PVC 안 보관 폴더로 옮긴다), D-165(실행기를 먼저 띄워 새 저장소 ID를 얻는다), D-110(초기화 진입점은 장부가 있는 자리에서 거절한다), D-298(작업자 실행기는 대화 접수의 필수 이웃이 아니라, 저장소를 남기면 진단이 겹칠 수 있다).
- **공식 복구 길은 1~3절(새 장부로 시작)이다.** 4절(R2 사본에서 되살리기)은 끝까지 갈 수 없다. 지금 사본은 기록 보관용이다(4절 머리).
- **새 장부는 실행 세대가 1이다. 정지를 푼 적이 있는 클러스터에서는 3절 5번으로 세대를 맞추기 전까지 올리브의 답이 모두 버려진다.** 봇은 말에 👀를 달지만(달지 못하면 `부탁을 받았어요.`라고 답한다) 그 뒤 아무 말도 없고, 경보도 울리지 않는다.
- 옮기기는 파일을 지우지 않지만 장부를 비우는 일이라 파괴 명령으로 다룬다. **[쓰기]** 단계는 관리자가 승인한 뒤 관리자가 친다. 에이전트는 명령을 적어 넘긴다.

## 0. 언제 쓰나

- 장부를 새로 시작하기로 정했을 때: 시험 바퀴를 다시 할 때(D-145·D-163), 정지 준비 복구가 풀리지 않을 때(`supervisor.md` §7.3, D-220), 닫힌 실행의 확정이 끝나지 않을 때(D-173).
- 노드 디스크를 잃어 장부가 없을 때. 사본이 있어도 되살리지 않고 1~3절로 새로 시작한다(4절 머리).

옛 장부의 실행·이력은 새 장부로 이어지지 않는다. 옮긴 보관 폴더에 그대로 남는다.

## 1. 모두 내렸는지 확인

```bash
homelab olive status
homelab olive stop status
for ns in olive-control olive-diagnosis olive-reader olive-session; do kubectl -n "$ns" get deploy,pods,pvc; done
```

감독(`olive-control/supervisor`), 실행기(`olive-diagnosis/executor`, `olive-reader/executor`), 세션 파드(`olive-session/session`)의 replicas가 모두 0이고 파드가 0개여야 한다. 하나라도 떠 있으면 멈춘다. 세션 파드를 한 번도 켠 적 없는 클러스터에는 `olive-session` 네임스페이스가 없어 아무것도 나오지 않는다. 켰다가 끈 클러스터(`cluster.olive.session` false)에는 네임스페이스와 PVC `executor-store`가 남고 Deployment는 없다(2.3). 그때 세션 쪽은 파드 0개만 본다. `homelab olive stop status`는 세션 Deployment를 찾지 못해 1로 끝나므로, 출력의 세션 줄이 그 까닭인지 보고 넘어간다(`platform/olive/targets.yaml` 세션 줄 주석).

정지 자물쇠(ResourceQuota `olive-stop`)가 걸려 있으면 2절의 파드도 뜨지 못한다. 자물쇠는 정지 절차대로 풀고 온다. 이 절차가 풀거나 비켜 가지 않는다.

## 2. 보관 폴더로 옮기기 [쓰기]

`BACKUP`은 이번 초기화의 보관 폴더 이름이고 `reset-<YYYYMMDD>`(같은 날 두 번째면 `reset-<YYYYMMDD>-2`) 꼴만 받는다. 두 스크립트는 다음 경우에 **아무것도 옮기지 않고 3으로 끝난다:** 이름이 그 꼴이 아니다, 같은 이름의 폴더가 이미 있다, 아는 이름(장부 파일, `results`, `store`, 지난 `reset-*` 보관 폴더) 밖의 이름이 하나라도 있다. 3이면 `unknown`·`backup-exists` 줄을 보고 멈춘다.

파드의 보안 값은 감독·실행기 Deployment와 같고(uid·gid 65532, 감독 쪽만 fsGroup 65532) 네임스페이스의 PSA restricted를 지난다. limits는 그 네임스페이스의 ResourceQuota `olive-limits` 안이다(감독 0인 동안만 그렇다). 이미지는 셸이 없는 올리브 이미지라 `bun -e`로 옮긴다. `<DIGEST>`는 지금 감독 Deployment의 이미지 digest다(`kubectl -n olive-control get deploy supervisor -o jsonpath='{..image}'`).

이 꼴은 2026-11-27 시험 클러스터에서 돈 옮기기 파드(D-164)와 같고, 보관 폴더 이름 규칙과 지난 보관 폴더를 남겨 두는 것만 다르다. 바뀐 스크립트는 로컬 폴더에서만 돌려 봤다. **적용 전에 `kubectl apply --dry-run=server -f <파일>`을 먼저 돌린다.**

### 2.1 감독 장부: `olive-control`

장부 파일 넷(`supervisor.db`와 `-wal`·`-shm`·`-journal`)과 결과 폴더 `results/`의 내용을 같은 PVC의 `<BACKUP>/`로 옮긴다. `results` 폴더 자체는 남긴다: 감독 파드가 그 폴더를 subPath로 붙이고, 자리를 비우면 kubelet이 다른 소유로 다시 만들 수 있다. 하나라도 남기면 초기화가 장부를 만들지 않는다(본체가 남으면 초기화 파드가 90으로 끝나고 CLI는 0과 `장부가 이미 있다`를 낸다, `-wal`·`-shm`·`-journal`이 남으면 예약하지 않음).

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: olive-ledger-move
  namespace: olive-control
  labels: {app.kubernetes.io/name: olive, app.kubernetes.io/component: ledger-move, app.kubernetes.io/part-of: olive}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 120
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: move
      image: ghcr.io/ukyi-app/olive@<DIGEST>
      env: [{name: BACKUP, value: reset-YYYYMMDD}]
      command:
        - bun
        - -e
        - |
          const fs = require("node:fs");
          const d = "/var/lib/olive"; const name = process.env.BACKUP ?? ""; const keep = /^reset-[0-9]{8}(-[0-9]+)?$/;
          if (!keep.test(name)) { console.log("bad-backup-name", JSON.stringify(name)); process.exit(3); }
          const ok = new Set(["supervisor.db", "supervisor.db-wal", "supervisor.db-shm", "supervisor.db-journal", "results"]);
          const top = fs.readdirSync(d); const res = fs.existsSync(d + "/results") ? fs.readdirSync(d + "/results") : [];
          console.log("before", JSON.stringify(top), "results", res.length);
          if (top.includes(name)) { console.log("backup-exists", name); process.exit(3); }
          const bad = top.filter((n) => !ok.has(n) && !keep.test(n));
          if (bad.length) { console.log("unknown", JSON.stringify(bad)); process.exit(3); }
          const b = d + "/" + name; fs.mkdirSync(b + "/results", { recursive: true, mode: 0o700 });
          for (const n of top) if (ok.has(n) && n !== "results") fs.renameSync(d + "/" + n, b + "/" + n);
          for (const n of res) fs.renameSync(d + "/results/" + n, b + "/results/" + n);
          console.log("after", JSON.stringify(fs.readdirSync(d)), "results", fs.existsSync(d + "/results") ? fs.readdirSync(d + "/results").length : "none");
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
      resources: {requests: {cpu: 50m, memory: 128Mi}, limits: {cpu: 500m, memory: 768Mi}}
      volumeMounts: [{name: ledger, mountPath: /var/lib/olive}, {name: tmp, mountPath: /tmp}]
  volumes:
    - {name: ledger, persistentVolumeClaim: {claimName: ledger}}
    - {name: tmp, emptyDir: {sizeLimit: 64Mi}}
```

```bash
test "$(kubectl -n olive-control get deploy supervisor -o jsonpath='{.spec.replicas}')" = 0
test -z "$(kubectl -n olive-control get pods -o name)"
kubectl apply -f ledger-move-pod.yaml
kubectl -n olive-control wait --for=jsonpath='{.status.phase}'=Succeeded pod/olive-ledger-move --timeout=120s
kubectl -n olive-control logs pod/olive-ledger-move
kubectl -n olive-control get pod olive-ledger-move -o jsonpath='{.status.containerStatuses[0].state.terminated.exitCode}{"\n"}'
# 3절의 초기화는 장부 PVC를 붙인 다른 파드가 있으면 거절한다. 결과를 본 뒤 지운다(Argo CD가 모르는 파드다).
kubectl -n olive-control delete pod olive-ledger-move
```

성공 모양: 종료 0, `after` 줄에 `results`와 이번·지난 `reset-*`만 있고 `results 0`.

되돌림: 감독 0인 채 반대로 옮기는 같은 꼴 파드(`<BACKUP>/*` → 제자리)를 쓴다. 3절에서 새 장부를 이미 만들었으면 그 장부를 먼저 다른 보관 폴더로 옮긴다.

### 2.2 작업자 실행기 저장소: `olive-diagnosis`, `olive-reader`

**작업자 실행기를 켠 뒤부터는 장부를 초기화하거나 사본에서 되살릴 때마다 이 절도 한다.** 운영은 진단 실행기만 렌더한다(`platform/root/values-prod.yaml`의 `cluster.olive.workerExecutors`). 렌더하지 않는 실행기의 네임스페이스는 건너뛴다.

- **빠뜨리면 진단이 최대 30초 겹쳐 돈다(D-298).** 감독은 작업자 실행기를 기다리지 않고 접수를 연다(olive #182가 든 이미지부터). 그 뒤에 붙은 실행기가 새 장부에 없는 실행을 쥐고 있으면 감독이 그 자리를 막지 못해 다음 진단을 함께 돌린다. 겹침은 옛 실행의 임대(최대 30초)가 끝나면 멎고, 진단은 읽기만 하므로 잃는 것은 토큰이다. 장부에 있는 실행은 지금처럼 자리를 막는다.
- **함정: 본문을 한 번 지운 저장소는 olive `d393155` 빌드로 되돌릴 수 없다.** 결과 본문을 지우는 판(olive #190이 든 이미지)의 작업자 실행기가 받은 결과의 본문을 한 번이라도 지우면, 그 앞 판의 실행기는 그 저장소를 `store_corrupt`로 거절하고 83으로 끝난다. 앞 판으로 되돌리려면 이 절로 저장소를 옮기고 새 저장소 ID를 등록한다. 세션 실행기 저장소는 해당하지 않는다.
- **비웠으면 다시 등록한다.** 새 저장소 ID를 등록표에 넣기 전에는 그 실행기에 일이 배정되지 않는다(D-75·D-170, 3절 2~3번).

실행기마다 PVC `executor-store`의 `store` 폴더를 통째로 `<BACKUP>`로 옮긴다. `storage-id` 파일만 지우면 실행기가 "예전 장부가 남은 폴더"로 보고 접수를 열지 않는다. 폴더가 없으면 실행기가 새로 만들고 새 저장소 ID를 정한다.

그 네임스페이스의 PVC가 없거나 `Pending`이면 그 실행기를 띄운 적이 없어 옮길 것이 없다. 그 실행기는 건너뛴다(파드를 띄우면 빈 볼륨이 묶이기만 한다).

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: olive-store-move
  namespace: olive-diagnosis   # olive-reader도 같은 꼴
  labels: {app.kubernetes.io/name: olive, app.kubernetes.io/component: store-move, app.kubernetes.io/part-of: olive}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 120
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: move
      image: ghcr.io/ukyi-app/olive@<DIGEST>
      env: [{name: BACKUP, value: reset-YYYYMMDD}]
      command:
        - bun
        - -e
        - |
          const fs = require("node:fs");
          const d = "/var/lib/olive-executor"; const name = process.env.BACKUP ?? ""; const keep = /^reset-[0-9]{8}(-[0-9]+)?$/;
          if (!keep.test(name)) { console.log("bad-backup-name", JSON.stringify(name)); process.exit(3); }
          const top = fs.readdirSync(d); console.log("before", JSON.stringify(top));
          if (top.includes(name)) { console.log("backup-exists", name); process.exit(3); }
          const bad = top.filter((n) => n !== "store" && !keep.test(n));
          if (bad.length) { console.log("unknown", JSON.stringify(bad)); process.exit(3); }
          if (top.includes("store")) {
            const id = fs.existsSync(d + "/store/storage-id") ? fs.readFileSync(d + "/store/storage-id", "utf8").trim() : "-";
            console.log("old-storage-id", id); fs.renameSync(d + "/store", d + "/" + name);
          }
          console.log("after", JSON.stringify(fs.readdirSync(d)));
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: ["ALL"]}}
      resources: {requests: {cpu: 10m, memory: 64Mi}, limits: {cpu: 500m, memory: 512Mi}}
      volumeMounts: [{name: store, mountPath: /var/lib/olive-executor}, {name: tmp, mountPath: /tmp}]
  volumes:
    - {name: store, persistentVolumeClaim: {claimName: executor-store}}
    - {name: tmp, emptyDir: {sizeLimit: 64Mi}}
```

```bash
ns=olive-diagnosis   # 다음에 olive-reader
test "$(kubectl -n "$ns" get deploy executor -o jsonpath='{.spec.replicas}')" = 0
test -z "$(kubectl -n "$ns" get pods -o name)"
kubectl apply -f store-move-pod.yaml   # metadata.namespace를 $ns로 맞춘 파일
kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded pod/olive-store-move --timeout=120s
kubectl -n "$ns" logs pod/olive-store-move
kubectl -n "$ns" get pod olive-store-move -o jsonpath='{.status.containerStatuses[0].state.terminated.exitCode}{"\n"}'
kubectl -n "$ns" delete pod olive-store-move
```

성공 모양: 종료 0, `old-storage-id <옛 ID>`, `after`에 `store`가 없다. 옛 ID는 기록해 둔다(되돌릴 때 등록표를 그 판으로 되돌린다).

되돌림: 실행기 0인 채 `<BACKUP>` → `store`로 옮기고(새 `store`가 생겼으면 먼저 다른 보관 폴더로) 등록표를 옛 판으로 되돌린다. 등록표를 되돌린 뒤에도 3절 3번처럼 이번 동기화를 확인한 다음에 감독을 켠다.

### 2.3 세션 실행기 저장소

세션 파드(O10)의 실행기 저장소도 2.2와 같은 까닭으로 옮긴다(D-197). 저장소는 작업자 실행기와 같은 꼴이다: 네임스페이스 `olive-session`의 PVC `executor-store`를 `/var/lib/olive-executor`에 붙이고 그 아래 `store` 폴더를 쓴다(`platform/olive/templates/session-deployment.yaml`, `platform/olive/values.yaml`의 `session.store`). 세션 쪽 기록(`session.json`)도 같은 `store` 폴더에 있어 함께 옮겨진다. 세션 폴더(hc 상태, 본체 폴더)는 emptyDir이라 파드가 0이 될 때 이미 사라졌다.

**옮길지는 세션 스위치가 아니라 PVC로 가른다.** 네임스페이스 `olive-session`과 PVC `executor-store`는 `Prune=false,Delete=false`라(`platform/olive/templates/namespaces.yaml`·`executor-pvc.yaml`) `cluster.olive.session`을 꺼도 남는다. 스위치가 false여도 전에 켠 적이 있으면 옛 저장소가 그대로 있다.

```bash
kubectl -n olive-session get pvc executor-store -o jsonpath='{.status.phase}{"\n"}'
kubectl -n olive-session get deploy,pods
```

- **PVC가 없다**(`NotFound`, 네임스페이스가 없을 때도 같다): 옮길 것이 없다. 건너뛴다.
- **`Pending`:** 세션 파드를 띄운 적이 없어 볼륨이 묶이지 않았다. 건너뛴다(2.2와 같다).
- **`Bound`이고 Deployment `session`이 있다:** 2.2의 파드와 명령을 그대로 쓰고 네임스페이스와 Deployment만 바꾼다. 파일의 `metadata.namespace`를 `olive-session`으로 맞추고, 확인 두 줄은 아래처럼 본다.

  ```bash
  ns=olive-session
  test "$(kubectl -n "$ns" get deploy session -o jsonpath='{.spec.replicas}')" = 0
  test -z "$(kubectl -n "$ns" get pods -o name)"
  # 나머지(apply, wait, logs, 종료 코드, delete)는 2.2와 같다
  ```

- **`Bound`이고 Deployment `session`이 없다**(세션 스위치를 끈 뒤): 같은 파드로 옮긴다. 확인은 파드 0개 한 줄뿐이다(`test -z "$(kubectl -n olive-session get pods -o name)"`). replicas 줄은 볼 Deployment가 없어 뺀다. 2.2와 다른 점:
  - **한 번에 한 파드를 지키는 것이 이 확인 하나뿐이다.** Deployment와 ResourceQuota `olive-limits`가 함께 prune되어 Recreate·replicas·한도가 지키던 보증(`platform/olive/templates/executor-pvc.yaml` 머리 주석)이 없다. 옮기는 동안 세션을 다시 켜는 PR을 병합하지 않는다.
  - **정지 자물쇠가 남아 있을 수 있다.** 정지 중에 스위치를 껐으면 ResourceQuota `olive-stop`이 이 네임스페이스에 남아 옮기기 파드도 뜨지 못한다. 1절처럼 정지 절차대로 풀고 온다. 이 상태에서는 `homelab olive stop status`가 세션 Deployment를 찾지 못해 1로 끝나므로(`platform/olive/targets.yaml` 세션 줄 주석) 자물쇠는 `kubectl -n olive-session get resourcequota`로 본다.
  - **새 저장소 ID는 얻을 수 없고 필요도 없다.** 세션 파드가 없어 3절 2번을 할 수 없다. 이 클러스터는 대상 표에 세션 자리가 없으므로(차트는 세션 파드 없이 `sessionTarget`을 켜지 않는다, `platform/olive/templates/_helpers.tpl` `olive.session.switches`) 등록표에도 세션 줄이 없어야 한다. 비활성 줄도 `unknown_target`으로 거절되어 감독이 93으로 끝난다([olive-session.md](olive-session.md) 1.3).

성공 모양과 되돌림은 2.2와 같다.

**새 저장소 ID와 등록표 세션 줄:** 세션 저장소를 옮겼고 Deployment `session`이 있으면, 3절 2번에서 세션 파드도 감독 없이 띄워(`homelab olive start --only session --apply`) 새 저장소 ID를 읽고 3절 3번에서 등록표 세션 줄의 `storage`를 그 ID로 바꾼다. 세션 파드를 이번에 띄우지 않으면 3절 3번에서 활성 세션 줄을 `"active": false`로 바꾼다(`storage`는 그대로). 활성으로 두면 그 실행기는 감독의 필수 실행기인데(D-197) 옛 저장소 ID로는 아무도 붙지 못해 감독이 접수를 닫은 채 돈다. 새 저장소 ID를 얻은 뒤 같은 줄을 고쳐 되살리는 것은 [olive-session.md](olive-session.md) 4절 3번이다.

## 3. 새 장부와 새 저장소 ID [쓰기]

**정지를 한 번이라도 푼 클러스터에서는 5번에서 실행 세대를 맞추기 전까지 올리브의 답이 모두 사라지고, 경보도 울리지 않는다.** 감독이 뜨고 접수가 열려도 끝난 것이 아니다. 6번에서 답 글 하나를 봐야 끝난다.

1. **새 장부:** `homelab olive ledger-init`로 계획을 보고 `homelab olive ledger-init --apply`로 만든다. **종료 코드는 장부를 만들었을 때와 이미 있을 때 모두 0이다.** 종료 코드로 넘어가지 말고 출력 첫 줄로 가른다.
   - `장부 초기화: 장부를 만들었다`: 2번으로 간다.
   - `장부 초기화: 장부가 이미 있다(바꾸지 않았다)`: 2.1에서 장부 파일이 남은 것이다. 멈추고 2.1의 `after` 줄을 다시 본다. 실행기를 띄우거나 등록표를 바꾸지 않는다. 예외는 하나다: 바로 앞의 `--apply`가 `장부 초기화: 결과 모름. …`이나 `장부는 만들었고 닫기가 실패했다`로 끝나 다시 부른 것이고 2.1의 `after` 줄에 장부 파일이 없었으면, 그 실행이 만든 장부라 2번으로 간다.
   - 0이 아니면(1 실패·결과 모름, 3 대기): 출력의 다음 할 일을 따른다. `장부 열기가 실패했다`나 `종료 94로 끝났다`였으면 남은 장부를 2.1처럼 다른 보관 폴더로 옮긴 뒤 다시 부른다. 첫 줄이 위의 두 경우가 될 때까지 2번으로 넘어가지 않는다.
2. **새 저장소 ID:** 비운 실행기를 감독 없이 하나씩 1로 띄우면 새 저장소 ID를 만든다(D-165). 실행기는 저장소를 연 직후, 감독에 붙기 전에 기동 기록에 저장소 ID를 한 줄 남긴다(올리브 README "저장소 ID 기록 줄", 올리브 #170 뒤의 이미지).

   ```bash
   ns=olive-diagnosis   # 비운 작업자 실행기마다
   kubectl -n "$ns" scale deploy/executor --replicas=1
   kubectl -n "$ns" rollout status deploy/executor --timeout=180s
   kubectl -n "$ns" logs deploy/executor -c executor | grep -m1 'store_opened storage='
   ```

   성공 모양: `olive executor: store_opened storage=<UUID>` 한 줄이고 UUID가 옛 ID와 다르다.

   - **작업자 실행기는 플래그 없는 `homelab olive start`로 띄우지 않는다.** 감독까지 함께 켜져 옛 등록표를 읽는다. 읽기 실행기는 대상 표에서 `start: false`라 `--only reader`도 실행 전에 거절된다(64). 그래서 위의 `kubectl scale`이다. 진단은 `homelab olive start --only diagnosis --apply`로도 띄울 수 있다.
   - **세션 실행기 저장소를 비웠으면** 세션 파드는 `homelab olive start --only session --apply`로 띄우고 `kubectl -n olive-session logs deploy/session -c control | grep -m1 'store_opened storage='`로 읽는다([olive-session.md](olive-session.md) 4절 1~2번).
   - **함정: 로그 회전.** 오래 돈 컨테이너는 kubelet의 로그 회전으로 이 줄이 밀려나 아무것도 나오지 않을 수 있다. 저장소를 열지 못했으면 줄 없이 83으로 끝난다. 열었는데 줄이 없으면 파일을 한 줄 읽는 `kubectl exec`(D-138, 시험 클러스터 한정 예외 D-117)로 읽는다. 성공 모양: UUID 한 줄.

     ```bash
     kubectl -n "$ns" exec deploy/executor -c executor -- bun -e 'console.log(require("node:fs").readFileSync("/var/lib/olive-executor/store/storage-id", "utf8").trim())'
     ```
3. **등록표 새 판:** 그 클러스터의 Infisical 환경 `/olive/supervisor/EXECUTOR_REGISTRY`(키 이름은 `platform/olive/values.yaml`의 `supervisor.registry.key`)에서 `revision`을 1 올리고, 비운 실행기 줄의 `storage`를 2번의 새 ID로 바꾼다. 다른 칸은 그대로 둔다. 그다음 한 시간을 기다리지 않게 동기화하고, **이번 변경이 Secret에 들어갔는지 확인한 뒤에만 4번으로 간다.** 감독은 등록표를 기동 때 한 번만 읽는다(`platform/olive/values.yaml`의 `supervisor.registry` 주석). 옛 판이 든 Secret으로 뜨면 나중에 Secret이 바뀌어도 새 저장소 ID의 실행기를 믿지 않는다. 세션 실행기면 접수가 닫힌 채 남고, 작업자 실행기면 접수는 열리지만 일이 가지 않는다(D-298).

   ```bash
   date -u +%Y-%m-%dT%H:%M:%SZ               # 바꾼 시각(Infisical에 저장한 직후)
   kubectl -n olive-control annotate externalsecret olive-registry force-sync="$(date +%s)" --overwrite
   kubectl -n olive-control get externalsecret olive-registry \
     -o jsonpath='{.status.refreshTime} {.status.conditions[0].reason}{"\n"}'   # 바꾼 시각 뒤, SecretSynced
   ```

   이미 Ready·`SecretSynced`인 상태에서 바꾸므로 상태만 보면 지난 동기화를 이번 것으로 오인한다([rotate.md](rotate.md) 1절 4번과 같은 함정). `refreshTime`이 바꾼 시각 뒤이고 사유가 `SecretSynced`일 때까지 마지막 줄을 다시 본다. `SecretSyncedError`면 Secret은 옛 판 그대로다. Infisical의 경로와 키 이름을 바로잡고 다시 동기화한다.
4. **감독 켜기:** 3번의 동기화 확인이 끝난 뒤, 실행기를 띄운 채 `homelab olive start --only supervisor`로 계획을 보고 `homelab olive start --only supervisor --apply`로 감독만 켠다. 플래그 없는 `homelab olive start --apply`는 설치된 CLI에 든 `targets.yaml`의 `start: true` 대상을 모두 켠다: 2번에서 세션 파드와 진단 실행기를 이미 띄웠으면 그것은 쓰지 않고 감독만 쓰지만, 띄우지 않은 쪽은 함께 떠 비운 자리에 새 저장소를 만든다. 그때 등록표의 세션 줄은 비활성이거나 없어 감독은 그 실행기를 받지 않고 접수도 그 때문에 닫히지 않는다([olive-session.md](olive-session.md) 3절 "함께 켜면"). 실행기의 재접속 간격은 최대 15초(D-197, 올리브 저장소 README "세션 실행기 진입점"의 다시 붙기 정책)라 감독의 첫 25초 기다림 안에 붙는다. 그 사이 감독이 접수를 닫았어도 빠졌던 실행기가 다시 붙으면 감독이 스스로 끝나 다시 뜬다(D-197, 종료 코드 99).
5. **실행 세대 맞추기 [쓰기]:** 봇은 정지를 풀 때마다 1씩 커지는 번호(실행 세대)를 기억하고 낮추지 않는다. 새 장부의 번호는 1이라, 봇이 아는 번호가 더 크면 봇이 감독의 답을 버린다. 정지 → 풀기 → 감독 켜기를 한 바퀴 돌면 감독의 번호만 1 오르므로, 같아질 때까지 돈다. **시험으로만 확인했고 실제 클러스터에서는 아직 해 보지 않았다**(감독과 봇의 실제 코드를 이어 붙인 시험). **6번이 끝날 때까지 봇에게 부탁하지 않는다.** 접수돼도 답은 사라진다.

   **(가) 남은 바퀴 세기(읽기).** `homelab olive status --apply`의 `접수(현관)` 줄이 `열림(…)`인지 보고, 30초 뒤에 센다. 아래 명령은 사건 이름으로만 골라 글 내용이나 주소가 나오지 않는다.

   ```bash
   kubectl config current-context   # 새 장부를 만든 그 클러스터인지 먼저 본다
   kubectl -n app-homelab-bot logs deploy/homelab-bot \
     | grep -E '"event":"olive_link_(handshake|execution_[a-z_]+|request_timeout)"' | tail -8
   ```

   이번에 감독을 켠 시각(`time`은 UTC) 뒤의 **마지막 `olive_link_handshake`** 를 찾고, 그 줄과 그 뒤의 줄만 본다.

   - **끝났다:** `"result":"agreed"`이고 그 뒤에 다른 줄이 없다. 6번으로 간다.
   - **더 돈다:** 그 뒤에 `olive_link_execution_regressed`가 있다. 그 줄의 **`known` − `answered`가 남은 바퀴 수**다. (나)로 간다.
   - **아직 모른다:** 켠 시각 뒤의 `handshake`가 없거나, 그 뒤에 `olive_link_execution_unreadable`·`olive_link_execution_write_failed`·`olive_link_request_timeout`이 있다. 1분 뒤 다시 본다. 5분이 지나도 같으면 멈춘다.
   - **멈춘다:** `"result":"policy_mismatch"`. 이때는 세대를 묻지 않아 `regressed` 줄도 없다. 끝난 것으로 읽지 않는다.

   **(나) 한 바퀴.** 앞 줄의 결과를 본 뒤에만 다음 줄을 친다.

   1. **정지:** 운영은 [olive-prod.md](olive-prod.md) 5절의 블록을 돌려 `운영 정지 끝`을 본다. 시험 클러스터는 `homelab olive stop on --apply`가 0일 때까지 돌린다(3은 파드가 끝나는 중). **함정: 정지 동안 `sandbox` 네임스페이스에도 새 파드가 뜨지 못한다**(같은 절).
   2. **풀기:** `homelab olive stop off --apply`. **3과 첫 줄 `자물쇠를 지웠다. 현관 원장은 풀기 준비이고 …`가 정상이다.** 자물쇠는 이 명령이 지운다. 0이나 1이면 멈춘다(0은 감독이 확인할 풀기가 없다는 뜻이라 세대가 오르지 않는다).
   3. **감독만 켜기:** `homelab olive start --only supervisor --apply`. 0이나 3(파드가 준비 전)이 정상이다. 1과 `켜지 않음: 정지 중이다`면 자물쇠가 남은 것이라 2번으로 돌아간다.
   4. **풀림 보기:** `homelab olive status --apply`의 `접수(현관)` 줄이 `열림(세대 <N> 정지를 풀었다)`가 될 때까지 되풀이해 본다. **감독을 켜서 이 줄까지 봐야 한 바퀴다.** `풀기 준비 중`이면 기다린다. 5분이 지나도 그대로면 멈춘다. 세션 파드를 켜지 않았으므로 감독 줄의 `접수 닫힘`이나 종료 코드 3은 정상이다. 감독은 풀림 뒤 한 번 스스로 다시 뜬다(100).
   5. **다시 세기:** (가)로 돌아간다. 남은 바퀴가 1 줄어 있어야 한다.

   - **함정: 감독이 꺼진 채 정지와 풀기를 몇 번 되풀이해도 한 번만 오른다.** 4번의 `열림`을 보기 전에 다시 정지하지 않는다.
   - **멈추는 때:** 한 바퀴를 돌았는데 남은 바퀴가 줄지 않았거나, 감독 로그에 `frontdoor_release_refused`가 있다(`kubectl -n olive-control logs deploy/supervisor | grep frontdoor_release_refused`). 더 돌리지 말고 그 줄의 `reason`과 (가)의 출력을 남겨 원인을 찾는다.
   - 한 바퀴를 더 돌아도 답은 나간다. 봇이 아는 번호도 함께 오른다.
6. **모두 켜고 끝 확인 [쓰기]:** `homelab olive start --apply`로 세션 파드까지 켠다(0. 3이면 잠시 뒤 다시). 진단 실행기를 렌더하는 클러스터면 진단도 함께 켜진다. 5번에서 정지를 걸었으면 읽기 실행기도 0으로 내려갔으므로, 쓰던 클러스터는 2번의 `kubectl scale`로 다시 올린다. `homelab olive status --apply`에서 접수가 열리고 실행 0이다. 열리지 않으면 감독 기동 로그의 `restore_step`(`closedBecause`)을 본다. 등록표의 `storage`가 실행기와 다르면 그 실행기는 붙지 못한다.

   **끝난 때: 봇에게 말 하나를 걸어 올리브의 답 글 하나가 올라온다.** 👀나 `부탁을 받았어요.`는 접수일 뿐 성공이 아니다. 5분이 지나도 답 글이 없으면 말을 더 걸지 말고 5번 (가)를 다시 본다.

## 4. R2 사본에서 되살리기 (아직 끝까지 할 수 없다)

**지금 사본은 기록 보관용이고, 공식 복구 길은 새 장부로 시작하는 1~3절이다.** 옛 대화와 실행은 이어지지 않는다. 3절 5번으로 실행 세대까지 맞춰야 답이 나간다. **이 절은 끝까지 할 수 없으니 지금 따라 하지 않는다.**

- **사본이 있는 곳:** 정기 작업이 R2로 보낸다(`platform/olive/templates/ledger-copy.yaml`: 네임스페이스 `olive-ledger-copy`의 CronJob, 매일 03:30 Asia/Seoul). `platform/root/values-<클러스터>.yaml`의 `cluster.olive.ledgerCopy`가 `true`인 클러스터에만 있다(D-204).
- **막힌 것 하나, 보류:** 사본에서 뜬 장부는 보류라 새 일을 열지 않는다. 보류를 푸는 관리 명령은 아직 배포되지 않았다.
- **막힌 것 둘, 옛 세션:** 보류가 풀려도 사본을 뜰 때 돌던 세션이 끝나지 않은 채 남아 새 세션이 시작되지 못한다. 세션 자리는 같은 실행기의 다음 세대만 넘겨받는데, 저장소를 비우면 실행기 ID가 바뀐다.

아래 순서는 두 가지가 풀렸을 때의 밑그림이다. 올리브 장부 문서 "원격에서 되가져와 장부 자리에 놓을 때"와 D-170·D-197에서 온다.

1. 1절처럼 모두 내린다. 장부를 쥔 프로세스가 있으면 놓지 않는다.
2. 사본을 내려받고, 사본과 함께 보관한 `sha256`과 대조한다. 사본은 그 클러스터 전용 버킷(`platform/root/values-<클러스터>.yaml`의 `cluster.olive.ledgerCopyBucket`, DB 백업 버킷과 따로, D-267)에 있고, 정기 작업이 14일보다 오래된 사본을 지우되 가장 새 사본 하나는 남긴다(`platform/olive/values.yaml`의 `ledgerCopy`). 사본 하나는 객체 둘이다. `ledger/<UTC 시각>-<snapshotId>.db`는 SQLite 파일 그대로(암호화 없음, D-268)이고, 같은 이름의 짝 기록 `ledger/<UTC 시각>-<snapshotId>.json`은 한 줄 JSON(`protocol`·`snapshotId`·`ledgerId`·`takenAt`·`bytes`·`sha256`)이다. 시각은 감독이 사본을 뜬 때의 UTC `YYYYMMDDTHHMMSS.mmmZ`라 이름 순이 시각 순이다(올리브 저장소 `src/ledger-copy/objects.ts`). **짝 기록이 있는 사본만 온전한 사본이다.** 작업은 사본을 올려 되읽어 대조한 뒤에만 짝 기록을 올리므로, 짝 없는 `.db`는 끊긴 실행이 남긴 것이라 쓰지 않는다. 짝 기록이 있는 가장 새 사본을 골라, 내려받은 `.db`의 크기와 sha256이 짝 기록의 `bytes`·`sha256`과 같은지 본다(예: `sha256sum`과 `jq -r .sha256`).
3. 지금 장부 자리의 본체와 `-wal`·`-shm`·`-journal`을 2.1처럼 함께 보관 폴더로 옮긴다. 본체 하나만 옮기지 않는다.
4. 사본을 장부 이름(`supervisor.db`)의 정규 파일 하나로 놓는다. 링크나 이름이 둘인 파일은 받지 않는다. `homelab olive ledger-init`은 쓰지 않는다(새 장부를 만드는 명령이다).
5. 2.2·2.3처럼 **모든 실행기 저장소와 세션 실행기 저장소를 비우고** 3절 2~3번으로 새 저장소 ID와 등록표 새 판을 넣는다(D-170·D-197). 작업자 실행기 저장소는 작업자를 켠 클러스터에서만 있고, 빠뜨리면 진단이 최대 30초 겹쳐 돈다(2.2). 세션 실행기 줄은 2.3 끝처럼 비활성으로 둔다. 사본 뒤에 시작한 실행은 사본에 없어서, 저장소를 남기면 실행기가 장부가 모르는 실행을 쥔 채 붙는다.
6. 감독을 켠다. 사본에서 뜬 장부는 보류라 새 일을 열지 않는다. 관리자가 계정 잠금, 영수증, 요청 예산의 예약을 대조한 뒤 보류를 푼다(명령은 위 머리의 관리 명령). 보류를 푼 뒤 3절 5번으로 실행 세대를 맞춘다. 보류 중에는 풀기가 거절된다(`frontdoor_release_refused`의 `reason=snapshot_hold`). 종료를 확인하지 못한 작업자 실행이 사본에 남아 있어도 거절된다(`blocking_run`).
7. 첫 열기가 `interrupted_install`로 닫히면 그 본체와 저널을 함께 보관 폴더로 옮겨 두고, 해시가 맞는 사본을 2번부터 다시 놓는다. 저널을 지우고 같은 본체를 다시 열지 않는다.

사본에는 결과 본문이 없다. 결과는 장부 밖 결과 폴더에 있고 장부에는 참조와 digest만 있다(D-78·D-205). 노드 디스크를 잃었다면 결과 본문도 함께 잃은 것이다.
