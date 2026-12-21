# 올리브 재시작 순서 점검(D-50·D-104): k3s·containerd를 올릴 때

k3s·containerd(그 안의 runc 포함)의 판이 바뀌면, 올리브가 기대는 kubelet의 전체 컨테이너 재시작 순서가 그 판에서도 그대로인지 이 절차로 확인한다. **결과 줄이 하나라도 `됨`이 아니면 그 판으로 올리지 않고(올리브가 켜져 있으면) 관리자에게 묻는다.** 묻는 자리는 올리브 명세 §5.3의 "전체 컨테이너 재시작에 묶을 수 없을 때의 대안" 줄이다.

- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-50(세션 파드), D-104(작업자 실행기 파드), D-51(뜰 때마다 규칙 확인). 처음 잰 방법과 결과는 O25(`issues/O25-verify-split-main-container.md` "결과").
- 기대는 기능: `restartPolicyRules`의 `RestartAllContainers`(기능 게이트 `ContainerRestartRules`·`RestartAllContainersOnContainerExits`, Kubernetes 1.36·1.37 모두 BETA·기본 켜짐). 규칙에 맞는 종료 코드로 컨테이너가 끝나면 kubelet이 파드의 모든 컨테이너를 끝내고 지운 뒤 init부터 다시 띄운다. 파드 UID·볼륨은 남는다.
- 판정: `됨`은 안전한 쪽 성질이 성립한다, `판단 필요`는 증거를 얻지 못했다(통과가 아니다), `안 됨`은 깨진 증거가 있다.

표시: **[sudo]** 호스트나 VM의 root가 필요하다. **[쓰기]** 클러스터를 바꾼다(관리자 승인 뒤). 표시가 없으면 읽기만 한다.

## 0. 언제, 어디서, 누가

자리·때·사람·시험 클러스터는 올리브 명세 D-239(관리자 2026-12-16)가 정했다.

- **언제:** `host/versions.env`의 `INSTALL_K3S_VERSION`(또는 그 판이 싣는 containerd·runc)이 바뀌는 PR마다. 올리브가 운영에서 꺼져 있는 동안에는 올리브를 켜기 전에 한 번, 켜기 직전의 판으로 한다. 올리브를 켠 뒤에는 시험 클러스터에서 먼저 하고, 운영을 올린 직후 운영에서 1절을 다시 돈다.
- **어디서:** 시험 클러스터 VM([vm.md](vm.md))을 바꿀 판으로 세워서 한다. U40 VM 실측([restore.md](restore.md) 3.1)과 같은 VM 창에서 한다: VM 만들기 → U40 복구 확인 → 올리브 켜기와 이 점검 → VM 지우기. 운영 노드에서는 올리브 파드가 없으면 순서를 잴 대상이 없고, 5절(게이트 꺼짐)은 API 서버 설정을 바꿔야 해서 VM에서만 한다.
- **누가:** **[sudo]** 단계(VM 만들기·지우기, 5절의 API 서버 설정)는 관리자가 하고, **[쓰기]** 단계는 관리자 승인 뒤에 한다. 표시 없는 읽기, 판정, 6절 기록은 에이전트가 한다.
- **도구:** `tools/olive-d50/restart-watch.py`(sudo 없이 노드의 `/proc`·cgroup을 읽는다). VM에서는 VM 안 셸에서 돌린다. 파드 모양에 묶이지 않아 세션 파드·작업자 실행기 파드·시험 파드에 같은 도구를 쓴다.

## 1. 기능과 적용 확인

API 서버와 kubelet 양쪽에서 세 기능이 켜져 있는지 본다. 셋 다 값이 1이어야 한다.

```bash
node=$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
want='kubernetes_feature_enabled\{name="(ContainerRestartRules|RestartAllContainersOnContainerExits|NodeDeclaredFeatures)"'
kubectl get --raw /metrics | grep -E "$want"
kubectl get --raw "/api/v1/nodes/$node/proxy/metrics" | grep -E "$want"
# 노드가 선언한 기능. RestartAllContainersOnContainerExits가 들어 있어야 한다(NodeDeclaredFeatures는 1.37에서 GA로 잠겼다)
kubectl get node "$node" -o jsonpath='{.status.declaredFeatures}{"\n"}{.status.nodeInfo.kubeletVersion}{" "}{.status.nodeInfo.containerRuntimeVersion}{"\n"}'
```

API에 저장된 객체에 두 칸이 남았는지 본다. 게이트가 꺼진 API 서버는 새로 만드는 객체에서 이 칸을 말없이 지운다. 렌더 검사(ci)로는 이것을 증명하지 못한다.

```bash
# 작업자 실행기(D-104). 이름은 platform/olive의 대상 목록을 따른다
kubectl -n <실행기 ns> get deploy <실행기> -o jsonpath='{.spec.template.spec.containers[?(@.name=="executor")].restartPolicy}{" "}{.spec.template.spec.containers[?(@.name=="executor")].restartPolicyRules}{"\n"}'
```

기대: `Always [{"action":"RestartAllContainers","exitCodes":{"operator":"In","values":[94]}}]`.

## 2. 순서 점검: 작업자 실행기 파드(D-104)

기대: 실행기가 94로 끝나면 executor와 role의 옛 프로세스가 모두 사라진 뒤에 init(`olive-init`)이 시작하고, 새 세대 표식을 본 실행기가 회복 요청의 실행을 닫는다.

1. 파드 상태를 남긴다(노드 셸에서, 기록 폴더는 저장소 밖).

   ```bash
   dir=$(mktemp -d); kubectl -n <ns> get pod <파드> -o json > "$dir/before.json"
   python3 -I -B tools/olive-d50/restart-watch.py watch "$dir/before.json" "$dir/watch.json" 300
   ```

   `armed` 줄에 executor와 role이 함께 나와야 한다. 나오지 않으면 멈춘다.
2. **[쓰기]** 실행기가 94로 끝나게 한다. 올리브 README "회복"에 따르면 대리 `hello` 뒤 원격이 잠기면(실행 중 끊김, 두 번째 연결, 계약 밖의 말) 실행이 0건이어도 94다. 시험 클러스터의 시험 작업(D-109) 도중 링크를 끊는 쪽이 실제 경로에 가깝다. 어떤 방법으로 불렀는지 결과에 적는다.
3. watch가 끝나면(옛 프로세스 소멸 뒤 20초) 판정한다.

   ```bash
   kubectl -n <ns> get pod <파드> -o json > "$dir/after.json"
   python3 -I -B tools/olive-d50/restart-watch.py judge "$dir/watch.json" "$dir/after.json"; echo "exit=$?"
   ```

   `order.all-replaced`·`order.old-gone`·`order.new-after-old-gone` 셋이 `됨`이고 exit 0이어야 한다.
4. 실행기 로그와 감독 장부에서 회복 요청의 실행이 새 표식으로 닫혔는지 본다(`kubectl logs -c executor`). executor의 `restartCount`가 계속 오르며 CrashLoopBackOff면 규칙이 빠져 제어만 다시 뜨는 것이다(올리브 README: 거짓 0은 없고 94를 되풀이한다).

## 3. 순서 점검: 세션 파드(D-50)

운영 세션 파드는 O10이 만든다. 그 전에는 O25와 같은 모양의 시험 파드 `platform/olive-o10m`(셸 변형, `body.variant: shell`)을 시험 클러스터에서 켜고(**[쓰기]** 관리자 승인 뒤 한 PR에서 시험 클러스터 값 `platform/root/values-vm.yaml`의 `cluster.oliveO10m.enabled`를 `true`로, 차트 값 `platform/olive-o10m/values.yaml`의 `body.variant`를 `shell`로 둔다. root는 차트에 변형을 넘기지 않아 스위치만 켜면 차트 기본값 `claude`가 배포되고, 그 변형에서는 `run.sh`가 `step plant`를 exit 5로 거절한다. 같은 PR에서 운영 값 `values-prod.yaml`의 `cluster.oliveO10m.enabled`가 `false`인지 확인한다. 차트 값은 클러스터 공용이라 운영이 켜져 있으면 운영 파드도 셸 변형으로 바뀐다. 끝나면 두 값을 각각 `false`와 `claude`로 되돌리는 PR), `tools/olive-o10m/run.sh`의 `step plant` → `step restart` → `step after-restart`와 `tools/olive-o10m/node-cgroup.sh watch·judge`로 O25의 노드 판정 네 줄(`3.node.준비-대상-고정`, `3.node.옛-본체-소멸-관측`, `3.node.옛-본체-소멸이-새-init-앞`, `4.node.옛-본체-소멸이-새-자격-앞`)을 다시 낸다. 순서와 승인 범위는 O25 "결과"의 절차를 따른다. 같은 회차에 2절의 `restart-watch.py`를 함께 돌리면 두 도구의 판정을 견줄 수 있다.

`platform/olive-o10m`과 `tools/olive-o10m`은 O10 측정이 끝나면 치운다(그 values.yaml 머리 주석). 치운 뒤와 운영 세션 파드가 생긴 뒤에는 2절과 같은 방법(`restart-watch.py`)으로 세션 파드를 본다.

## 4. 메모리 초과 재시작

D-104가 정하지 않은 것: 메모리 초과로 끝난 컨테이너가 재시작 규칙에 어떻게 걸리는지. 기대 동작을 정하기 전이라 이 절은 사실만 남긴다.

1. **[쓰기]** 시험 클러스터 값으로 role 컨테이너의 메모리 상한을 낮추고, 시험 작업 안에서 상한을 넘게 한다.
2. 2절의 watch를 함께 돌리고, `kubectl get pod -o json`의 `containerStatuses[].lastState.terminated.reason`·`exitCode`와 이벤트를 남긴다.
3. 적을 것: role만 다시 떴는지, executor가 94로 끝나 전체 재시작이 일어났는지, 그동안 새 실행이 배정됐는지, 2절 판정 셋.

## 5. 게이트가 꺼진 API 서버(시험 클러스터만)

기대(D-104, `platform/olive/templates/executor-deployments.yaml`의 주석): `ContainerRestartRules`가 꺼지면 새로 만드는 Deployment에서 두 칸이 말없이 지워지고, 그것만 켜지고 `RestartAllContainersOnContainerExits`가 꺼지면 `RestartAllContainers` action을 검증이 거부한다. 게이트를 끄기 전부터 그 칸을 쓰던 객체는 보존되므로 지우고 새로 만든 객체로 본다.

1. **[sudo]** VM의 `/etc/rancher/k3s/config.yaml`에 `kube-apiserver-arg: ["feature-gates=ContainerRestartRules=false"]`를 더하고 `systemctl restart k3s`. 이 파일은 `install.sh`가 렌더한 것이라 끝나면 원래대로 되돌린다(VM은 시험 뒤 지운다).
2. **[쓰기]** 실행기 Deployment를 지우고 다시 만들게 한다(Argo CD 동기화). 1절의 확인으로 두 칸이 비었는지 본다. 그 파드가 94로 끝나면 제어만 다시 뜨고 실행이 닫히지 않는지(2절 4) 본다.
3. **[sudo]** 게이트를 `RestartAllContainersOnContainerExits=false`로 바꿔 같은 것을 한다. 만들기가 거부되는지, Argo CD에 어떤 오류로 보이는지 적는다.
4. **[sudo]** config를 되돌리고 k3s를 다시 시작한 뒤 1절이 모두 1인지 본다.

## 6. 기록

결과 줄과 판 셋(k3s, containerd, runc), VM인지 운영인지, 2절 2의 트리거 방법을 올리브 승인 기록(`docs/plans/2026-10-17-homelab-rebuild/approvals.md`)에 한 줄로 남긴다. 원출력은 저장소 밖에 둔다.
