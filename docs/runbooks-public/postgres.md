# Postgres(CNPG)가 멈췄을 때

앱들이 함께 쓰는 Postgres는 네임스페이스 `database` 의 Cluster `pg` 하나이고 인스턴스도 하나다. 멈추면 DB를 쓰는 앱이 모두 멈춘다.
이 문서는 DB가 멈춘 것인지, 백업만 막힌 것인지, 디스크인지를 가르는 순서다.
**여기 명령은 읽기만 한다. 이 문서를 쓰면서 돌려 보지는 않았다.** 고치는 일은 아래 "고치기"의 절로 간다.

## 언제 쓰나

- **`CNPGClusterNotHealthy`(critical):** Postgres에 붙은 인스턴스가 없는 상태가 5분 이어졌다. `cluster` 가 `pg-restore-` 로 시작하면 복원이나 복원 시험이 잠깐 띄운 클러스터라 앱이 쓰는 DB가 아니다([restore.md](restore.md) 2절, 2.2절).
- **`TargetMissing`(job `cnpg`, warning):** 인스턴스 파드가 통째로 사라지면 위 경보는 지표가 없어 울리지 않는다. 이것은 `cnpg` 의 수집 대상이 하나도 없는 채 10분이 지나야 온다. **warning이어도 DB가 멈춘 것으로 보고 시작한다.** 복원용 임시 클러스터가 떠 있는 동안에는 운영 `pg` 가 사라져도 둘 다 울리지 않는다. 복원 중이면 경보가 없어도 아래에서 `pg` 를 직접 본다.
- **`WALArchiveFailing`, `PGBackupStale`(critical), `PGBackupMetricsMissing`(warning):** 백업이 막혔거나 볼 수 없다. **이 경보만으로는 DB가 살아 있는지 알 수 없다.** 차례로 WAL 보관의 실패가 마지막 성공보다 뒤인 채 10분, 마지막 전체 백업에서 26시간, 접속은 되는데 지표가 없는 채 30분이다. WAL이 풀려도 전체 백업의 경보는 새 백업이 끝나야 꺼진다.

## 먼저 볼 것

로그에는 SQL과 데이터, R2 주소가 섞일 수 있다. 관리자의 터미널에서만 읽고, 공개 기록에는 오류의 종류와 응답 코드만 옮긴다.

아래 첫 줄은 운영 클러스터를 고른다. 시험 클러스터에서 난 경보면 [vm.md](vm.md) 3절의 `~/.kube/homelab-vm.yaml` 로 바꾸고, `kubectl config current-context` 가 `homelab-vm` 인지 먼저 본다.

```sh
export KUBECONFIG=~/.kube/homelab.yaml
kubectl -n database get cluster pg                              # 정상이면 Cluster in healthy state
kubectl -n database get pods -l cnpg.io/cluster=pg -o wide
kubectl -n database describe pods -l cnpg.io/cluster=pg         # 재시작, 마지막 종료 사유, 이벤트
kubectl -n database logs -l cnpg.io/cluster=pg -c postgres --since=30m --tail=200
kubectl -n database get pvc
kubectl -n cnpg-system get pods                                 # operator와 백업 플러그인
df -h /                                                         # 호스트에서
```

백업 쪽 경보면 이어서 본다.

```sh
kubectl -n database get cluster pg -o jsonpath='{.status.conditions[?(@.type=="ContinuousArchiving")]}'
kubectl -n database get backups,scheduledbackups
kubectl -n database logs -l cnpg.io/cluster=pg -c plugin-barman-cloud --since=1h --tail=200
kubectl -n database get externalsecret r2-backup
```


## 흔한 까닭과 가르는 법

- **갱신이나 재부팅으로 다시 뜨는 중이다.** Postgres 이미지, 백업 사이드카 이미지, operator를 올리면 파드가 다시 만들어지고, 인스턴스가 하나라 그동안 끊긴다. Argo CD의 적용 시각과 견준다.
- **메모리를 넘었다.** 마지막 종료 사유가 `OOMKilled` 다. `postgres` 인지 `plugin-barman-cloud` 인지 본다. 뒤의 것이면 매일 03:00 백업 때일 수 있다.
- **디스크가 찼다.** 데이터와 WAL의 PVC는 나뉘어 있어도 같은 루트 디스크를 쓰고, **PVC에 적힌 크기는 상한이 아니다.** WAL만 크게 늘었으면 아카이브가 막혔는지 본다.
- **AppArmor가 시그널을 막았다.** 앱이 `too many clients` 를 받고 연결이 모두 `authentication` 에서 멈춘다. 커널이 바뀐 재부팅 뒤에 의심한다. [kernel-pin.md](kernel-pin.md) "확인"의 건수가 0이 아니면 이것이고, 파드를 다시 띄우는 것만으로는 풀리지 않는다.
- **R2 자격이나 바깥 네트워크다.** 전체 백업과 WAL이 같은 때부터 실패한다. ExternalSecret이 `SecretSynced` 여도 값이 맞다는 뜻은 아니다. WAL의 마지막 성공이 마지막 실패보다 뒤면 WAL은 풀린 것이다. 전체 백업은 따로 본다.
- **`Setting up primary` 에 머물고 `Expected empty archive` 가 보인다.** 클러스터를 다시 만들면서 이미 쓴 `serverName` 을 준 것이다.

## 고치기

- **AppArmor:** [kernel-pin.md](kernel-pin.md) "복구".
- **디스크:** [disk.md](disk.md) 3절. WAL이 늘었으면 아카이브부터 푼다.
- **R2 키:** [rotate.md](rotate.md) 3h절.
- **백업 하나 더 만들기, 한 앱의 DB 되돌리기:** [restore.md](restore.md) 2절. 삭제 원장이 있는 앱은 2.1절을 함께 따른다.
- **호스트째 잃어 빈 호스트에서 다시 세울 때, `serverName`:** [restore.md](restore.md) 3절.
- **k3s는 살아 있는데 DB 볼륨만 잃었을 때:** 정해 둔 절차가 없다. **멈추고 관리자에게 묻는다.** 3절의 복구 PR을 병합해도 이미 초기화한 Cluster는 다시 복구되지 않고, 함께 넣는 정지 때문에 다른 앱이 멈춘다.
- **메모리, 파라미터:** `platform/cnpg/cluster/` 를 고치는 PR. 파드가 다시 뜰 수 있으니 DB가 끊기는 것을 PR에 적는다.

## 하지 말 것

- **WAL과 데이터 파일을 손으로 지우지 않는다.** 공간이 없어도 그렇다. 막힌 까닭을 풀면 WAL은 줄어든다.
- **Cluster, PVC, PV를 지우지 않는다.** 다시 만든 클러스터는 빈 DB로 뜬다.
- **경보가 울렸다는 이유로 복원하지 않는다.** 복원은 그 시각 뒤의 데이터를 버린다. DB가 살아 있으면 까닭부터 푼다.
- **빈 아카이브 검사를 끄지 않는다**(`cnpg.io/skipEmptyWalArchiveCheck`). 두 세대의 백업이 섞이면 되돌릴 수 없다.
