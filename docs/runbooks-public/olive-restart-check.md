# 올리브 재시작 순서 점검(D-50·D-104): k3s·containerd를 올릴 때

k3s·containerd(그 안의 runc 포함)의 판이 바뀌면, 올리브가 기대는 kubelet의 전체 컨테이너 재시작 순서가 그 판에서도 그대로인지 이 절차로 확인한다. **결과 줄이 하나라도 `됨`이 아니면 그 판으로 올리지 않고(올리브가 켜져 있으면) 관리자에게 묻는다.** 묻는 자리는 올리브 명세 §5.3의 "전체 컨테이너 재시작에 묶을 수 없을 때의 대안" 줄이다.

- 근거: 올리브 명세(`docs/plans/2026-11-13-olive/spec.md`) D-50(세션 파드), D-104(작업자 실행기 파드), D-51(뜰 때마다 규칙 확인). 처음 잰 방법과 결과는 O25(`issues/O25-verify-split-main-container.md` "결과").
- 기대는 기능: `restartPolicyRules`의 `RestartAllContainers`(기능 게이트 `ContainerRestartRules`·`RestartAllContainersOnContainerExits`, Kubernetes 1.36·1.37 모두 BETA·기본 켜짐). 규칙에 맞는 종료 코드로 컨테이너가 끝나면 kubelet이 파드의 모든 컨테이너를 끝내고 지운 뒤 init부터 다시 띄운다. 파드 UID·볼륨은 남는다. `RestartAllContainersOnContainerExits`는 `ContainerRestartRules`·`NodeDeclaredFeatures`에 기대므로, 앞의 것만 끄면 API 서버가 뜨지 않는다(Kubernetes v1.36.7 `pkg/features/kube_features.go`의 `defaultKubernetesFeatureGateDependencies`).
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
# 세션(olive-session/session)·시험 파드(olive-o10m-test/o10m-session)는 컨테이너 이름이 control이다. 먼저 control이 있는지 본다
kubectl -n <ns> get deploy <이름> -o jsonpath='{.spec.template.spec.containers[*].name}{"\n"}'
kubectl -n <ns> get deploy <이름> -o jsonpath='{.spec.template.spec.containers[?(@.name=="control")].restartPolicy}{" "}{.spec.template.spec.containers[?(@.name=="control")].restartPolicyRules}{"\n"}'
```

기대: `Always [{"action":"RestartAllContainers","exitCodes":{"operator":"In","values":[94]}}]`(실행기와 세션은 94, 시험 파드는 86).

## 2. 순서 점검: 작업자 실행기 파드(D-104)

D-283으로 보류한 2·4절은 작업자 실행기를 운영에서 켜는 PR 전에 시험 클러스터에서 한다. 진단은 2026-12-25, 작성과 리뷰는 2026-12-30에 했고 읽기는 아직이다(결과는 `approvals.md`). 그 밖에 이 절이나 다른 절에서 증거를 얻지 못하면(파드가 뜨지 않은 경우 포함) "판단 필요"로 적는다.

기대: 실행기가 94로 끝나면 executor와 role의 옛 프로세스가 모두 사라진 뒤에 init(`olive-init`)이 시작하고, 새 세대 표식을 본 실행기가 회복 요청의 실행을 닫는다.

1. 파드 상태를 남긴다(노드 셸에서, 기록 폴더는 저장소 밖).

   ```bash
   dir=$(mktemp -d); kubectl -n <ns> get pod <파드> -o json > "$dir/before.json"
   python3 -I -B tools/olive-d50/restart-watch.py watch "$dir/before.json" "$dir/watch.json" 300
   ```

   `armed` 줄에 executor와 role이 함께 나와야 한다. 나오지 않으면 멈춘다.
2. **[쓰기]** 실행기가 94로 끝나게 한다. 올리브 README "회복"에 따르면 대리 `hello` 뒤 원격이 잠기면(실행 중 끊김, 두 번째 연결, 계약 밖의 말) 실행이 0건이어도 94다. 시험 클러스터의 시험 작업(D-109) 도중 링크를 끊는 쪽이 실제 경로에 가깝다. 시험 작업이 없으면 대리의 소켓에 두 번째로 붙는다. 실행이 0건이어도 94로 끝나고, 명령은 파드와 함께 끝나 137을 낸다. 어떤 방법으로 불렀는지 결과에 적는다.

   ```bash
   kubectl -n <ns> exec <파드> -c executor -- bun -e 'require("node:net").connect("/run/olive/agent/agent.sock").on("error",()=>{}); setTimeout(()=>{},2000)'
   ```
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

**2026-12-30에 본 것(작성, 쉬는 동안, 상한을 낮추지 않고 2Gi를 채움):** 한 프로세스가 넘겨도 role 컨테이너가 통째로 `OOMKilled`(137)로 끝나 role만 다시 떴다. executor는 끝나지 않았고 감독과의 연결도 이어졌다. 다시 뜬 대리는 executor에 다시 붙었다. 쉬는 동안의 링크 끊김은 잠그지 않는다는 olive `src/executor/remote-agent.md` 와 같다. **작업이 도는 중의 초과는 아직 보지 못했다.** 코드로는 링크가 끊긴 실행이라 94로 끝나고 그 실행은 실패로 닫힌다.

## 5. 게이트가 꺼진 API 서버(시험 클러스터만)

기대(D-104, `platform/olive/templates/executor-deployments.yaml`의 주석): 두 게이트가 모두 꺼지면 새로 만드는 Deployment에서 두 칸(컨테이너의 `restartPolicy`·`restartPolicyRules`)이 말없이 지워지고, `ContainerRestartRules`는 켜지고 `RestartAllContainersOnContainerExits`만 꺼지면 `RestartAllContainers` action을 검증이 거부한다. `ContainerRestartRules`만 끈 API 서버는 만들 수 없다(머리의 의존 관계). 게이트를 끄기 전부터 그 칸을 쓰던 객체는 보존되므로 지우고 새로 만든 객체로 본다.

**대상:** 작업자 실행기 파드를 띄우지 않는 시험(D-283으로 2·4절을 보류한 동안)에서는 3절의 시험 파드(`olive-o10m` 셸 변형)를 이 절 끝까지 켜 둔다. 작업자 실행기 Deployment는 렌더돼 있어도 replicas가 0이라 파드 동작을 볼 수 없다(`platform/olive/templates/executor-deployments.yaml`). 칸은 세션 `olive-session/session`(replicas 0인지 먼저 본다, 규칙 94)과 시험 파드 `olive-o10m-test/o10m-session`(규칙 86)의 `control` 컨테이너에서 보고, 파드 동작은 시험 파드에서만 본다. 두 대상 모두 `control` 컨테이너가 있는지 먼저 본 뒤 두 칸을 읽는다(없는데 읽으면 빈 값이 "지워짐"처럼 보인다).

**함정: k3s에서는 API 서버 게이트만 끌 수 없다.** `kube-apiserver-arg`로 준 게이트가 kubelet metrics에도 0으로 나온다(k3s는 API 서버와 kubelet이 한 프로세스다). 그래서 이 절은 "API 서버만 꺼지고 kubelet은 그대로"인 클러스터를 재지 못하고, 두 쪽이 함께 꺼진 상태를 잰다.

**kubectl은 시험 클러스터 하나로 고정한다.** kubectl을 쓰는 셸은 모두 [vm.md](vm.md) 3절처럼 `KUBECONFIG`를 VM 파일 하나로 두고, **[쓰기]** 전에 `host/verify.sh --cluster vm --identity`가 0인지 본다. 0이 아니면 지우지 않는다.

1~4번의 sudo 단계는 VM 안 셸에서 아래 두 스크립트를 파일로 저장해 돌린다(`exit`가 셸을 닫지 않게). 1·3번은 같은 스크립트를 인자만 바꿔 부르고, 4번은 되돌리기 스크립트를 부른다. 아래 두 스크립트는 모의 환경에서 검증했다. VM에서 통과한 것은 게이트 설정과 복원을 단계별로 실행한 별도 스크립트다.

- **한 번에 하나만 돈다.** 두 스크립트는 같은 잠금 파일(`~/.restartcheck.lock`)을 잡고, 잡지 못하면 바꾸지 않고 멈춘다. 잠금 파일은 HOME마다 따로 생겨 다른 HOME끼리는 서로 막지 못하므로, 두 스크립트는 VM 안의 같은 계정과 같은 HOME에서 실행한다. 다시 돌리기 전에 앞 탭과 암호를 기다리는 대기 작업이 끝났는지 본다. 남은 대기 작업이 같은 단계를 한 번 더 돌릴 수 있다.
- **백업은 게이트 없는 원본으로 한 번만 만든다.** 1번 첫 실행만 백업을 만들고(설정이 아래 검사를 통과할 때만), 같은 디렉터리의 임시 파일에 복사해 원본과 `cmp`로 같은 것을 본 뒤에만 `ln -T`로 백업 이름을 붙인다. 복사가 실패하면 임시 파일만 지우고 원본을 건드리지 않은 채 멈춘다(쓰다 만 파일이 백업 이름으로 남으면 다음 실행이 그것으로 원본을 덮는다). 그다음부터는 백업을 덮어쓰지 않고 백업에서 다시 시작한다. 그래서 1번을 두 번 돌리거나 3번으로 넘어가도 게이트가 겹치지 않는다. 백업이 없으면 3번·4번은 바꾸지 않고 멈춘다.
- **조회 실패를 "없음"으로 읽지 않는다.** 인증이 시간 초과로 실패해도 `sudo grep`은 "찾지 못함"과 같은 종료 코드 1을 낸다. 그래서 백업과 설정은 두 스크립트가 같은 글자로 가진 함수 `st` 하나로 본다. `st`는 sudo 안에서 끝까지 돈 때만 `none`(없음)·`clean`·`dirty` 중 하나를 찍고, 실패하면 아무것도 찍지 않아 멈춘다. `clean`은 링크가 아닌 비지 않은 일반 파일이고 `grep -c`가 **출력 0과 종료 1을 함께** 낸 때(`kube-apiserver-arg`·`feature-gates` 어느 쪽도 없음)만이다. `sudo -v`는 암호를 먼저 받으려고 둔다.
- **설정 파일 끝 줄바꿈을 확인한다.** `install.sh`가 렌더한 이 파일은 끝에 줄바꿈이 없다(`host/install.sh`의 `printf '%s' "$cfg"`). 그냥 덧붙이면 새 키가 마지막 줄 값에 붙어 k3s가 뜨지 않는다.
- **쓴 뒤 파서로 기대 값을 비교한다.** `kube-apiserver-arg`가 그 단계의 게이트 문자열 하나를 담은 목록이어야 한다. 읽기·쓰기·검사·재시작·준비 확인 중 하나라도 실패하면 백업으로 되돌린다. 재시작은 180초 안에 끝나지 않으면 실패로 본다(k3s 유닛이 시작 통지를 기다리는 상한이 없어서, `host/install.sh`의 `RESTART_WAIT_MAX`와 같은 값). 시간 초과로 끝내는 것은 기다리던 `systemctl`뿐이고 k3s의 시작 작업은 남으므로, 복원의 재시작이 그 작업을 바꿔 다시 시작한다. 검사는 VM의 `python3`와 PyYAML에 기댄다(없으면 "설정 검사 실패"로 되돌린다).
- **1·3번의 "되돌렸다"는 자동 복원이 끝까지 된 때만 나온다.** 1·3번이 실패해 하는 복원은 백업 복사 → 내용 일치(`cmp`) → k3s 재시작 → `/readyz` 준비(2초 간격 최대 90회)가 모두 돼야 "되돌렸다"와 종료 코드 1을 낸다. 하나라도 실패하면 "복원 실패"와 실패한 단계를 찍고 백업을 남긴 채 종료 코드 2로 멈춘다. 그때는 k3s 로그(`sudo journalctl -u k3s -n 50`)를 보고 4번을 돌린다.
- **백업은 4번에서 k3s 준비를 확인한 뒤에만 지운다.** 1·3번은 성공해도 백업을 남긴다. 4번의 종료 코드: 0 되돌렸다, 1 바꾼 것 없음(백업 없음·백업 검사 실패·인자·잠금·인증), 2 복원 실패(백업 남음), 3 설정 복원·k3s 준비는 됐고 백업 삭제만 실패.
- 이 설정 파일은 `install.sh`가 렌더한 것이라 4번에서 백업으로 되돌린다(VM은 시험 뒤 지운다).

1·3번 스크립트(`restartcheck-gates.sh`):

```bash
#!/usr/bin/env bash
# 5절 1·3번. 사용: bash restartcheck-gates.sh both(1번) | bash restartcheck-gates.sh restart-all(3번)
set -euo pipefail
case "$#:${1:-}" in
  1:both) gates='ContainerRestartRules=false,RestartAllContainersOnContainerExits=false' ;;
  1:restart-all) gates='RestartAllContainersOnContainerExits=false' ;;
  *) echo "사용: $0 both|restart-all"; exit 1 ;;
esac
f=/etc/rancher/k3s/config.yaml
b=$f.restartcheck-bak
export KUBECONFIG="$HOME/.kube/homelab-vm.yaml"
exec 9>"$HOME/.restartcheck.lock"
flock -n 9 || { echo "다른 5절 실행이 돌고 있다. 바꾼 것 없음"; exit 1; }
ready() { for _ in $(seq 1 90); do kubectl get --raw /readyz >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
# 유닛이 Type=notify, TimeoutStartSec=0이라 시작 통지가 없으면 restart가 끝나지 않는다. 180초는 host/install.sh의 RESTART_WAIT_MAX와 같은 값이다. timeout을 sudo 안에 둬야 root인 timeout이 systemctl을 직접 끝낸다.
restart_k3s() { sudo timeout 180 systemctl restart k3s; }
# none: 없음, clean: 게이트 키가 없는 비지 않은 일반 파일, dirty: 그 밖. sudo·grep이 실패하면 아무것도 찍지 않으므로 빈 값을 "없음"으로 읽지 않는다.
st() { sudo sh -c 'if [ -L "$1" ]; then echo dirty; elif [ ! -e "$1" ]; then echo none; elif [ ! -f "$1" ] || [ ! -s "$1" ]; then echo dirty; else n=$(grep -cE "kube-apiserver-arg|feature-gates" "$1"); case $?$n in 10) echo clean ;; 0*) echo dirty ;; esac; fi' st "$1" || :; }
restore() {
  echo "복원 시작($1)"
  sudo cp -a "$b" "$f" || { echo "복원 실패(복사). 백업은 남긴다"; exit 2; }
  sudo cmp -s "$b" "$f" || { echo "복원 실패(백업과 다름). 백업은 남긴다"; exit 2; }
  if ! { restart_k3s && ready; }; then
    echo "복원 실패(k3s 재시작 실패·시간 초과 또는 준비 안 됨, sudo journalctl -u k3s -n 50). 백업은 남긴다"; exit 2
  fi
  echo "되돌렸다(게이트 없음, k3s 준비됨): $1"; exit 1
}
sudo -v || { echo "sudo 인증 실패. 바꾼 것 없음"; exit 1; }
s=$(st "$b")
if [ "$s" = none ]; then
  [ "$1" = both ] || { echo "백업이 없다. 1번부터 한다. 바꾼 것 없음"; exit 1; }
  [ "$(st "$f")" = clean ] || { echo "설정에 게이트 키가 있거나 읽지 못했다. 바꾼 것 없음"; exit 1; }
  # 임시 파일에 다 쓰고 원본과 같을 때만 백업 이름을 붙인다(ln -T는 있는 이름을 덮지 않는다). 쓰다 만 백업이 남으면 다음 실행이 그것으로 원본을 덮는다.
  t=$(sudo mktemp "$b.XXXXXXXX") || { echo "백업 실패. 바꾼 것 없음"; exit 1; }
  { sudo cp -a "$f" "$t" && sudo cmp -s "$f" "$t" && sudo ln -T "$t" "$b"; } || { sudo rm -f -- "$t"; echo "백업 실패. 바꾼 것 없음"; exit 1; }
  sudo rm -f -- "$t"; s=$(st "$b")
fi
[ "$s" = clean ] || { echo "백업이 온전하지 않거나 읽지 못했다(${s:-조회 실패}). 바꾼 것 없음"; exit 1; }
sudo cp -a "$b" "$f" || restore "백업에서 시작 실패"
last=$(sudo tail -c 1 "$f") || restore "끝 바이트 읽기 실패"
if [ -n "$last" ]; then echo | sudo tee -a "$f" >/dev/null || restore "줄바꿈 쓰기 실패"; fi
printf 'kube-apiserver-arg:\n  - "feature-gates=%s"\n' "$gates" | sudo tee -a "$f" >/dev/null || restore "쓰기 실패"
sudo python3 -I -c 'import sys, yaml; d = yaml.safe_load(open(sys.argv[1])); sys.exit(0 if isinstance(d, dict) and d.get("kube-apiserver-arg") == ["feature-gates=" + sys.argv[2]] else 1)' "$f" "$gates" || restore "설정 검사 실패"
restart_k3s || restore "k3s 재시작 실패·시간 초과"
ready || restore "k3s 준비 안 됨"
echo "됨: $gates, k3s 준비됨. 백업은 4번까지 남긴다"
```

4번 스크립트(`restartcheck-restore.sh`):

```bash
#!/usr/bin/env bash
# 5절 4번. 사용: bash restartcheck-restore.sh
set -euo pipefail
[ "$#" -eq 0 ] || { echo "사용: $0"; exit 1; }
f=/etc/rancher/k3s/config.yaml
b=$f.restartcheck-bak
export KUBECONFIG="$HOME/.kube/homelab-vm.yaml"
exec 9>"$HOME/.restartcheck.lock"
flock -n 9 || { echo "다른 5절 실행이 돌고 있다. 바꾼 것 없음"; exit 1; }
ready() { for _ in $(seq 1 90); do kubectl get --raw /readyz >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
# 유닛이 Type=notify, TimeoutStartSec=0이라 시작 통지가 없으면 restart가 끝나지 않는다. 180초는 host/install.sh의 RESTART_WAIT_MAX와 같은 값이다. timeout을 sudo 안에 둬야 root인 timeout이 systemctl을 직접 끝낸다.
restart_k3s() { sudo timeout 180 systemctl restart k3s; }
# none: 없음, clean: 게이트 키가 없는 비지 않은 일반 파일, dirty: 그 밖. sudo·grep이 실패하면 아무것도 찍지 않으므로 빈 값을 "없음"으로 읽지 않는다.
st() { sudo sh -c 'if [ -L "$1" ]; then echo dirty; elif [ ! -e "$1" ]; then echo none; elif [ ! -f "$1" ] || [ ! -s "$1" ]; then echo dirty; else n=$(grep -cE "kube-apiserver-arg|feature-gates" "$1"); case $?$n in 10) echo clean ;; 0*) echo dirty ;; esac; fi' st "$1" || :; }
sudo -v || { echo "sudo 인증 실패. 바꾼 것 없음"; exit 1; }
s=$(st "$b"); [ "$s" != none ] || { echo "백업이 없다. 이미 되돌렸을 수 있으니 다시 돌리지 말고 설정과 직전 결과를 본다. 바꾼 것 없음"; exit 1; }
[ "$s" = clean ] || { echo "백업이 온전하지 않거나 읽지 못했다(${s:-조회 실패}). 바꾼 것 없음"; exit 1; }
sudo cp -a "$b" "$f" || { echo "복원 실패(복사). 백업은 남긴다"; exit 2; }
sudo cmp -s "$b" "$f" || { echo "복원 실패(백업과 다름). 백업은 남긴다"; exit 2; }
if ! { restart_k3s && ready; }; then
  echo "복원 실패(k3s 재시작 실패·시간 초과 또는 준비 안 됨, sudo journalctl -u k3s -n 50). 백업은 남긴다"; exit 2
fi
# 준비를 확인한 뒤에만 지운다. 그 전에 지우면 실패했을 때 돌아갈 원본이 없다.
sudo rm -- "$b" || { echo "설정 복원·k3s 준비 완료, 백업 삭제 실패. 백업 정리만 다시 한다: sudo rm -- $b"; exit 3; }
echo "되돌렸다(게이트 없음, k3s 준비됨, 백업 지움)"
```

1. **[sudo]** `bash restartcheck-gates.sh both`로 두 게이트를 함께 끄고 k3s를 다시 시작한다. 마지막 줄이 "됨"이 아니면 멈춘다. 확인: 1절의 metrics에서 두 게이트가 API 서버와 kubelet 모두 0이어야 한다.
2. **[쓰기]** 세션의 replicas가 0인지 보고, `olive-session/session`과 `olive-o10m-test/o10m-session` Deployment를 각각 지워 Argo CD가 다시 만들게 한다. 다시 만들어진 두 Deployment의 `control` 컨테이너에서 두 칸이 비었는지 본다(1절의 조회에서 컨테이너 이름만 `control`로 바꾼다). 시험 파드가 86으로 끝나면 제어만 다시 뜨는지(`control`의 `restartCount`가 오르며 CrashLoopBackOff, `body`는 다시 뜨지 않음) 본다. Application의 동기화 상태·건강·마지막 동작을 적는다.
3. **[sudo]** `bash restartcheck-gates.sh restart-all`로 게이트를 `RestartAllContainersOnContainerExits=false` 하나로 바꾼다(백업에서 다시 시작하므로 1번의 게이트가 남지 않는다). 그다음 **[쓰기]** API 서버 metrics가 `ContainerRestartRules` 1, `RestartAllContainersOnContainerExits` 0인지 먼저 보고, **시험 파드 `olive-o10m-test/o10m-session` Deployment만** 지운다. 세션은 지우지 않는다(다시 만들어지지 않아 되돌릴 때까지 비게 된다). VM 확인이나 metrics 대조가 실패하면 지우지 않고 4번으로 간다.
   - 기대: 지운 Deployment는 다시 생기지 않고, 시험 파드를 켠 동기화 커밋의 렌더를 서버 dry-run으로 보내면 거부돼야 한다. 2번 뒤의 라이브 객체에는 규칙이 없으니 그것을 다시 보내는 것은 검증이 아니다.

     ```bash
     helm template olive-o10m platform/olive-o10m --show-only templates/session.yaml \
       | kubectl -n olive-o10m-test apply --dry-run=server -f -
     ```

     거부 문구: `spec.template.spec.containers[0].restartPolicyRules[0].action: Unsupported value: "RestartAllContainers": supported values: "Restart"`.
   - **Argo CD 상태만으로는 거부 여부를 알 수 없다.** Application이 OutOfSync·Healthy이고 마지막 동작이 재시작 전의 Succeeded여도 거부됐는지는 모른다. 동기화 상태·건강·마지막 동작·재시도·오류를 그대로 적고, 거부는 Deployment가 `NotFound`로 남는지와 위 서버 dry-run 응답으로 판정한다.
   - 이 단계에서 지운 Deployment는 4번에서 되돌린 뒤에야 다시 만들어질 수 있다. 그동안 그 파드가 없다.
4. **[sudo]** `bash restartcheck-restore.sh`로 백업을 되돌리고(`cp -a`라 mtime까지 원래 값) k3s 준비를 확인한 뒤 백업을 지운다. 마지막 줄이 "되돌렸다"가 아니면 종료 코드로 가른다. 복원 실패(2)면 실패 단계와 k3s 로그를 보고 백업이 남았는지 확인한 뒤 4번을 다시 한다. 바꾼 것 없음(1)이면 찍힌 까닭을 보고, "백업이 없다"면 재실행을 멈추고 현재 설정과 직전 결과를 확인한다. 백업 삭제만 실패(3)면 k3s는 다시 시작하지 않고 찍힌 `sudo rm`으로 백업 정리만 다시 한다. 그다음 `sudo -v && host/verify.sh --cluster vm`이 0인지, 1절이 API 서버와 kubelet 모두 1인지 본다. 2번과 같은 두 Deployment의 `control`에 두 칸(세션 94, 시험 파드 86)이 돌아왔는지, Application의 동기화 상태·건강과 자동 복구 여부를 적는다.

## 6. 기록

결과 줄과 판 셋(k3s, containerd, runc), VM인지 운영인지, 2절 2의 트리거 방법(2절을 하지 않은 회차는 3절의 트리거)을 올리브 승인 기록(`docs/plans/2026-10-17-homelab-rebuild/approvals.md`)에 한 줄로 남긴다. 5절은 대상 Deployment와 거부 문구를 적는다. D-283으로 보류한 2·4절은 "해당 없음"과 다시 할 조건(작업자 실행기를 운영에서 켜는 PR 전, 시험 클러스터)을 적는다. 그 밖에 증거를 얻지 못한 절은 "판단 필요"로 적는다. 원출력은 저장소 밖에 둔다.
