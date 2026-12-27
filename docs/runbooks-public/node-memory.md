# 노드 메모리가 바닥날 때

노드의 메모리가 다 차면 커널이 프로세스를 골라 죽인다. 운영 파드가 먼저 죽을 수 있다. 이 문서는 무엇이 메모리를 쥐고 있는지 찾고, 운영이 아닌 것부터 멈춰 여유를 되찾는 순서다.
`[확인]`은 2026-12-27에 돌려 본 읽기 명령이다. 나머지 명령은 돌려 보지 않았다. 멈추는 일은 관리자가 한다.

## 언제 쓰나

- **`NodeMemoryAlmostExhausted`(critical):** 최근 2분에 잡힌 남은 메모리가 모두 2GiB 아래다. **바로 본다.**
- **`NodeMemoryHigh`(warning):** 사용률이 15분 넘게 90%를 넘는다. 천천히 차는 중이다. 고갈이 길어지면 위 경보에 이어 이것도 온다.
- 함께 올 수 있는 경보: `OOMKilled`, `KubePodNotReady`, `TargetDown`.

**함정: "해소됨"이 와도 메모리부터 확인한다.** 수집이 15분 넘게 끊기거나 경보를 보내는 파드가 죽어 있으면, 메모리가 그대로여도 풀린다.

## 먼저 볼 것

호스트에서 본다. 메모리가 바닥나면 Grafana와 `kubectl`은 답하지 않을 수 있다.

```sh
free -h                                                    # [확인] available이 남은 메모리다
ps -eo pid,user,rss,etime,comm --sort=-rss | head -20      # [확인] 많이 쥔 프로세스(rss는 KiB)
systemd-cgtop -b -n 1 -m --depth=3 | head -30              # [확인] 묶음별 합
df -h -t tmpfs                                             # [확인] tmpfs에 쓴 파일도 메모리다
journalctl -k --since '-1h' -g 'oom-kill:' --no-pager      # [확인] 커널이 죽인 기록
```

| `systemd-cgtop`의 묶음 | 뜻 |
|---|---|
| `user.slice` | 로그인한 사람이 띄운 시험, 빌드, 도구 |
| `machine.slice` | 시험용 VM |
| `kubepods.slice` | 운영 파드 |
| `system.slice` | k3s와 호스트 서비스 |

커널 기록의 `constraint=`로 까닭을 가른다.

- **`CONSTRAINT_NONE`:** 노드 전체가 모자랐다. 이 문서의 일이다.
- **`CONSTRAINT_MEMCG`:** 파드나 시험 하나가 제 상한에 걸렸다. 노드는 괜찮을 수 있으니 `free -h`로 확인한다.

Grafana가 답하면 언제부터 줄었는지와 어느 파드가 큰지 본다.

```promql
node_memory_MemAvailable_bytes / 1024^3
topk(10, sum by (namespace, pod) (container_memory_working_set_bytes))
```

## 줄이기

운영이 아닌 것부터 하나씩 멈추고, 그때마다 `free -h`를 본다. available이 10GiB를 넘으면 멈추는 일을 그만둔다.

1. **시험과 빌드:** 띄운 터미널에서 `Ctrl+C`로 끝낸다. 터미널이 답하지 않으면 `ps`에서 내가 띄운 것인지 확인하고 `kill <PID>`를 보낸다.
2. **시험용 VM:** `sudo virsh list`로 보고 `sudo virsh shutdown <이름>`으로 끈다. 다시 켜는 순서는 [vm.md](vm.md)에 있다.
3. **tmpfs의 파일:** 내가 만든 시험 산출물만 지운다. 쓰는 프로세스가 남아 있으면 지워도 메모리가 돌아오지 않는다.
4. **운영 파드가 원인일 때:** 어느 파드인지 적어 두고 그 앱의 메모리 상한을 고치는 PR을 낸다.

여유가 돌아오면 `kubectl get pods -A`로 다시 뜨지 못한 파드가 있는지 본다.

## 하지 말 것

- **운영 파드를 지워 메모리를 벌지 않는다.** 곧 다시 떠서 메모리를 또 쓰고, 그동안 그 앱이 멈춘다.
- **k3s나 호스트를 먼저 다시 띄우지 않는다.** 운영이 모두 멈추고, 원인이 k3s 밖에 있으면 다시 찬다.
- **내가 띄우지 않은 프로세스를 `kill -9`로 죽이지 않는다.** 주인을 먼저 확인한다.
- **페이지 캐시를 비우지 않는다**(`drop_caches`). available은 되찾을 수 있는 캐시를 이미 여유로 센 값이다.
- 프로세스의 전체 명령줄(`args`)을 공개 기록에 옮기지 않는다. 자격이 섞일 수 있다.
