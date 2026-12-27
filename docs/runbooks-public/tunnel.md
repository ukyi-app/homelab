# 공개 경로(Cloudflare Tunnel)가 끊겼을 때

인터넷에서 오는 요청은 Cloudflare 에지, 파드 `cloudflared`, Traefik, 앱 순서로 들어온다. 이 문서는 에지와 `cloudflared` 사이가 끊겼을 때 까닭을 가르는 순서다.
끊기면 `*.ukyi.app` 과 GitHub webhook이 멈춘다. tailnet으로 여는 관리 화면은 이 길을 쓰지 않는다.
**여기 명령은 읽기만 한다. 이 문서를 쓰면서 돌려 보지는 않았다.** 고치는 일은 아래 "고치기"의 절로 간다.

## 언제 쓰나

- **`CloudflaredTunnelDown`(critical):** 최근 2분 동안 에지 연결이 0이거나 그 지표가 없는 상태가 3분 이어졌다.
- 함께 올 수 있는 경보: `KubePodCrashLooping`, `KubePodNotReady`, `OOMKilled`(네임스페이스 `cloudflared`), `ExternalSecretNotReady`(`cloudflared/cloudflared-tunnel`).
- **공개 주소가 안 되면 경보가 없어도 아래 두 지표부터 본다.** 연결이 끊긴 뒤 경보까지 5분쯤 걸린다. 연결이 1 이상이면 터널은 붙어 있으니 Traefik과 앱을 본다. 서명 없는 `POST https://hooks.ukyi.app/github` 의 `404` 는 Traefik까지 닿았고 봇의 Ingress나 Ready 파드가 없다는 뜻이다([bootstrap.md](bootstrap.md) 1.1절의 표). 모르는 주소의 `404` 는 Cloudflare 쪽 마지막 규칙일 수도 있다. `TargetDown`·`TargetMissing`(job `traefik`)이 함께 울리는지도 본다.

## 먼저 볼 것

Grafana의 메트릭 조회에서 둘을 함께 본다.

```promql
max(cloudflared_tunnel_ha_connections)
up{job="cloudflared"}
```

| 연결 수 | `up` | 뜻 |
|---|---|---|
| 4 | 1 | 정상. 이미 돌아왔다 |
| 0 | 1 | 파드는 떴는데 에지에 붙지 못한다. 나가는 길이나 토큰이다 |
| 없음 | 0 | 파드는 있는데 지표를 못 읽는다. 파드 상태를 본다 |
| 없음 | 없음 | 도는 파드가 없거나 수집이 멈췄다. 다른 job의 `up` 도 없으면 수집 쪽이다 |

파드가 되풀이해 다시 뜨면 연결 수가 0인 때와 없는 때가 번갈아 나온다. 같은 장애다.

아래 첫 줄은 운영 클러스터를 고른다. 시험 클러스터에서 난 경보면 [vm.md](vm.md) 3절의 `~/.kube/homelab-vm.yaml` 로 바꾸고, `kubectl config current-context` 가 `homelab-vm` 인지 먼저 본다.

```sh
export KUBECONFIG=~/.kube/homelab.yaml
kubectl -n cloudflared get deploy,pods -o wide
kubectl -n cloudflared describe pods -l app=cloudflared      # 재시작 횟수, 마지막 종료 사유, 이벤트
kubectl -n cloudflared logs deploy/cloudflared --since=30m   # 붙으면 Registered tunnel connection
kubectl -n cloudflared get externalsecret cloudflared-tunnel
journalctl -k -g homelab-egress --since '-30min'             # 호스트에서. 노드 규칙이 막은 연결
```

차단 기록은 분당 줄 수에 상한이 있고 NetworkPolicy가 막은 것은 나오지 않는다. 비어 있어도 막히지 않았다는 뜻은 아니다. 로그에는 계정과 터널을 가리키는 값이 섞일 수 있으니 관리자의 터미널에서만 읽는다. 공개 기록에는 오류의 종류만 옮긴다.

## 흔한 까닭과 가르는 법

- **나가는 길이 막혔다.** 연결이 0이고, 1분쯤 붙지 못한 컨테이너가 되풀이해 다시 뜬다. **443만 열려서는 붙지 못하고 TCP·UDP 7844가 있어야 한다.** 노드 규칙의 차단 기록에 7844가 있거나, `host/egress/` 나 `platform/cloudflared/templates/networkpolicy.yaml` 이 막 바뀌었으면 이쪽이다.
- **집 인터넷이나 Cloudflare의 장애다.** 같은 때에 `WALArchiveFailing`, 여러 `ExternalSecretNotReady` 처럼 밖으로 나가는 다른 일도 실패하면 집 인터넷이 먼저다. 터널만 실패하면 Cloudflare 상태를 본다.
- **토큰이 맞지 않는다.** 토큰을 바꾼 뒤 파드가 다시 떴을 때다. **`SecretSynced` 는 값이 맞다는 뜻이 아니다.** 옛 토큰으로 이미 붙은 연결은 유지되므로, 바꾼 때가 아니라 파드가 다시 뜬 때부터 끊긴다.
- **Secret이 없다.** 파드가 `CreateContainerConfigError` 다. ExternalSecret의 조건을 본다. 여러 네임스페이스가 함께 실패하면 Infisical 쪽이다.
- **메모리가 모자란다.** 마지막 종료 사유가 `OOMKilled` 다. 상한은 `platform/cloudflared/templates/deployment.yaml` 에 있다.

새 판을 올리는 동안에는 새 파드가 붙은 뒤 옛 파드가 내려간다. 그래서 새 판이 붙지 못해도 옛 파드가 살아 있으면 이 경보는 울리지 않는다.

## 고치기

- **토큰:** [rotate.md](rotate.md) 3g절. 이미 Cloudflare에서 회전했으면 3~4단계만 바로잡는다.
- **파드 다시 띄우기:** 같은 절의 4단계.
- **노드 규칙:** [bootstrap.md](bootstrap.md) 1.1절. 공개 주소까지 확인하는 표도 거기 있다.
- **Infisical 인증:** [rotate.md](rotate.md) 1절.
- **메모리, 이미지, NetworkPolicy:** `platform/cloudflared/` 를 고치는 PR.
- **터널, 도메인 규칙, DNS 레코드:** `infra/cloudflare`. 관리자가 [infra/README.md](../../infra/README.md) 3절로 적용한다.

## 하지 말 것

- **되살리려고 토큰을 다시 회전하지 않는다.** 방금 받은 토큰까지 무효가 되고 되돌릴 수 없다.
- **살아 있는 옛 파드를 지우지 않는다.** 새 파드가 붙지 못한 동안 공개 경로를 받치는 것은 그 파드다.
- **같은 토큰으로 다른 곳에 커넥터를 띄우지 않는다.** 공개 요청이 두 곳으로 나뉜다.
- 토큰 값을 화면, 로그, 공개 기록에 내지 않는다.
