# 인증서가 갱신되지 않을 때

인증서는 두 갈래다. 경보 이름의 앞부분으로 먼저 가른다. 갱신하는 주체도 보는 곳도 다르다.
**여기 명령은 읽기만 한다. 이 문서를 쓰면서 돌려 보지는 않았다.** 고치는 일은 아래 "고치기"의 절로 간다.

| 경보 | 갈래 | 갱신하는 것 |
|---|---|---|
| `CertificateNotReady`, `CertificateExpiringSoon`(7일), `CertificateExpiringCritical`(1일) | 클러스터 안 인증서 | cert-manager |
| `TailnetTLSExpiringSoon`(20일), `TailnetTLSExpiringCritical`(7일), `TailnetTLSProbeFailing` | tailnet 관리 화면 | Tailscale 프록시 |
| `TailnetTLSMissing`, `TailnetTLSCollectorFailing` | tailnet 인증서를 재는 타이머 | 호스트의 `homelab-tls-monitor` |

공개 주소(`*.ukyi.app`)의 인증서는 Cloudflare가 낸다. 여기 경보는 그것을 보지 않는다.

## 클러스터 안 인증서

경보의 `namespace` 와 `name` 을 넣는다.

아래 첫 줄은 운영 클러스터를 고른다. 시험 클러스터에서 난 경보면 [vm.md](vm.md) 3절의 `~/.kube/homelab-vm.yaml` 로 바꾸고, `kubectl config current-context` 가 `homelab-vm` 인지 먼저 본다.

```sh
export KUBECONFIG=~/.kube/homelab.yaml
kubectl get certificates -A                                    # 하나만 그런가, 여럿이 그런가
kubectl -n <namespace> describe certificate <name>             # 조건의 글, 만료와 갱신 시각
kubectl -n <namespace> get certificaterequests                 # 승인됐는지, 거절됐는지, Ready인지
kubectl -n <namespace> describe certificaterequest <요청 이름>
kubectl get issuers -A; kubectl get clusterissuers
kubectl -n cert-manager get pods
kubectl -n cert-manager logs deploy/cert-manager --since=1h --tail=200
```

**남은 날의 뜻은 인증서마다 다르다.** 백업 플러그인의 인증서(`cnpg-system`)는 만료 15일 전에, 올리브의 인증서(`olive-tls` 등)는 10일 전에 갱신을 시작한다. 7일 남았으면 앞의 것은 8일째, 뒤의 것은 3일째 실패한 것이다. 올리브의 발급 기관(`olive-internal-ca-g<세대>`)은 1년 전에 시작한다.

- **여럿이 함께 Ready가 아니다.** cert-manager 파드가 멈췄는지 먼저 본다.
- **올리브 인증서만 그렇고 요청에 승인도 거절도 없다.** 요청의 `issuerRef` 를 본다. `ClusterIssuer` 면 승인은 `cert-manager` 네임스페이스의 승인 규칙 플러그인만 한다: 플러그인 파드가 멈췄거나 맞는 규칙이 없다. `Issuer`(발급 기관 자신의 인증서)면 cert-manager의 기본 승인자가 한다. 막 생긴 요청이면 아직 처리 전일 수 있다.
- **요청이 거절됐다(`Denied`).** 규칙은 있는데 내용이 다르다. 올리브의 인증서 선언이나 세대를 막 바꿨는지 본다.
- **Issuer나 ClusterIssuer가 Ready가 아니다.** 인증서가 아니라 발급 기관의 문제다. 올리브의 발급 기관이면 [rotate.md](rotate.md) 3i절로 간다.
- **`cnpg-system` 의 인증서다.** 백업 플러그인이 쓴다. `WALArchiveFailing` 이 함께 오는지 본다([postgres.md](postgres.md)).

올리브가 Git에 고정한 신뢰 묶음의 만료는 어떤 경보도 보지 않는다. 확인은 [rotate.md](rotate.md) 3i절의 "상태 확인 명령"이다.

## tailnet 인증서

경보의 `tls_host` 는 Ingress의 TLS 호스트다. 프록시 파드 이름 `ts-<Ingress 이름>-…` 과 다를 수 있으니 파드의 `tailscale.com/parent-resource` 라벨로 짝을 찾는다. `TailnetTLSCollectorFailing` 에는 `tls_host` 가 없다. 그때는 프록시가 아니라 타이머부터 본다. 뒤의 세 줄은 호스트에서 본다.

```sh
export KUBECONFIG=~/.kube/homelab.yaml; kubectl config current-context   # homelab이 아니면 멈춘다
kubectl -n tailscale get pods -L tailscale.com/parent-resource
kubectl -n tailscale logs <파드> --since=24h | grep -iE 'cert|acme'
systemctl status homelab-tls-monitor.timer homelab-tls-monitor.service --no-pager
journalctl -u homelab-tls-monitor --since '-1h' --no-pager     # 대상마다 실패의 종류
ls -l /var/lib/homelab-tls-monitor/tailnet_tls.prom            # 5분마다 새로 써야 한다
```

**프록시 로그와 `tailscale status` 에는 tailnet 이름과 주소가 있다.** 공개 기록에는 `tls_host` 와 오류의 종류만 옮긴다.

- **`TailnetTLSProbeFailing`:** 만료, 이름 불일치, 연결 실패 가운데 하나다. **이미 만료되면 만료 시각이 사라져 `TailnetTLSExpiring*` 은 조용해지고 이것만 남는다.**
- **`TailnetTLSExpiring*`:** 갱신은 만료 30일쯤 전에 시작한다. 프록시 로그에서 실패 줄을 찾는다. 하나만 그러면 그 프록시를, 모두 그러면 밖으로 나가는 길을 본다.
- **`TailnetTLSMissing`:** 새 Ingress의 기기가 tailnet에 없거나 타이머가 결과를 내지 않는다.
- **`TailnetTLSCollectorFailing`:** 타이머가 멈췄거나 `tailscale status` 를 읽지 못한다. 인증서가 나빠졌다는 뜻은 아니고, 그동안 만료를 볼 수 없다.
- **경보가 없는 인증서:** `homelab-bot-r08` 프록시는 호스트에서 확인할 길이 없어 일부러 뺐다.

## 고치기

- **프록시 다시 띄우기(갱신을 다시 시도한다):** 그 프록시의 로그에서 갱신 실패를 보고, Ingress와 파드의 짝과 kubectl 문맥(`homelab`)을 확인한 뒤에만 한다. [bootstrap.md](bootstrap.md) 1.1절 "적용 뒤 확인"에서 **Tailscale 프록시 한 줄만** 그 파드 이름으로 바꿔 쓴다. 블록을 통째로 돌리면 cloudflared까지 다시 뜬다.
- **타이머 다시 깔기:** [bootstrap.md](bootstrap.md) 1절의 `--tls-monitor`. 관리자가 sudo로 한다.
- **cert-manager, 승인 규칙, 인증서 선언:** `platform/root/templates/` 와 `platform/olive/` 를 고치는 PR.

## 하지 말 것

- **인증서의 Secret을 지워서 다시 발급하지 않는다.** 올리브 발급 기관의 Secret이면 같은 이름으로 새 키가 나오고, 나간 인증서와 신뢰 묶음이 한꺼번에 어긋난다.
- **Secret을 출력하지 않는다.** `tls.crt` 칸만 골라도 응답에는 개인 키가 실린다.
- **승인 규칙 플러그인을 끄거나 기본 승인자의 범위를 넓혀서 풀지 않는다.** 내용을 보지 않고 승인하게 된다.
