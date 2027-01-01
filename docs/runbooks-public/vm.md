# 호스트 임시 VM: 시나리오 13 검증 클러스터 만들기와 지우기

시나리오 13(빈 환경 재구축 + DB 복구)의 `vm` 클러스터를 운영 호스트 안의 임시 KVM VM으로 세우고, 시험 뒤 흔적 없이 지운다. 결정은 사용자(2026-10-26, 호스트 임시 VM, tailnet 밖, 시험 뒤 삭제)와 lead(2026-10-26, libvirt NAT, 호스트 본체 브리지 변경 없음, 운영자 확인은 호스트에서)다. 근거는 설계 E8 "VM 격리"와 F D-12다.

모든 단계는 사람이 한다. 호스트에서 sudo가 필요한 단계(1·6절)와 VM 안에서 sudo가 필요한 단계(2절)가 있다. 블록은 bootstrap.md 0.0처럼 `bash -euo pipefail`로 돌리고, 실패하면 다음 블록으로 가지 않는다. 명령은 호스트의 작업 사본(저장소 루트)에서 한다.

## 0. 값과 근거

| 무엇 | 값 | 어디서 쓰나 |
|---|---|---|
| libvirt 도메인(VM) | `homelab-vm` | 1·6절 |
| libvirt 네트워크 | `homelab-vm`, 브리지 `virbr-hlvm`, 192.168.122.0/24(호스트 쪽 주소 `192.168.122.1` = `vm.env`의 `NODE_GATEWAY`), NAT 출구 = `prod.env`의 `NODE_IFACE` | 1·6절 |
| 격리 nft 표(호스트) | `inet homelab_vm`(VM 동안만, 호스트 재부팅하면 사라진다) | 1.2, 6절 |
| 파드 egress nft 표(VM 안) | `inet homelab_egress`(vm.env 값, `homelab-egress.service`). 호스트의 운영 표와 이름만 같다 | 2절 |
| VM MAC → 주소 | `52:54:00:13:00:10` → `192.168.122.10`(DHCP 예약) | `vm.env`의 `NODE_IP` |
| VM 노드 이름·인터페이스 | `vm-node`, `enp1s0` | `vm.env`의 `NODE_NAME`·`NODE_IFACE` |
| 크기 | vCPU 4, 메모리 16 GiB, 디스크 80 GiB와 원장 디스크 20 GiB(둘 다 qcow2, 쓴 만큼만 찬다) | 1.3·1.4 |
| 디스크·seed | `/var/lib/libvirt/images/homelab-vm.qcow2`, `homelab-vm-bulk.qcow2`(원장 디스크, 시리얼 `homelab-vm-bulk`), `homelab-vm-seed.iso` | 1.3·1.4, 6절 |
| 원장 디스크(VM 안) | ext4 라벨 `vm-bulk` → `/mnt/bulk`, 원장 `/mnt/bulk/homelab-bot/deletion-ledger`, PV 노드 `vm-node` | `vm.env`의 `BULK_SSD_LABEL`·`BULK_MOUNT`, `values-vm.yaml`의 `deletionLedger`, 2·5절 |
| 이미지 | Ubuntu 26.04 클라우드 이미지 `release-20261016`, sha256 `5645d031…7eb5`(1.3에 전체) | 1.3 |
| 호스트 쪽 상태 | `~/.local/state/homelab-vm/`(새로 깐 패키지 목록, VM SSH known_hosts). 저장소 밖 | 1·6절 |
| VM kubeconfig(호스트) | `~/.kube/homelab-vm.yaml`, context `homelab-vm` | 3·4절 |

**크기 근거(2026-10-26 호스트 실측).** 호스트는 14코어(하이퍼스레딩 없음), 메모리 60 GiB에 MemAvailable 46 GiB, 부하 평균 1.4~2.7이다. 운영 노드 요청은 CPU 1065m(7%), 메모리 3302Mi이고 메모리 limit 합은 8554Mi다.

- **vCPU 4:** VM이 다 써도 운영에 10코어가 남는다. 단일 노드 k3s와 복구 Job에는 충분하다.
- **메모리 16 GiB:** VM 안 워크로드가 운영과 같으므로 운영 limit 합 8.5 GiB에 kubelet 예약 1 GiB(`system-reserved`), 축출 여유 0.5 GiB, OS를 더하고 남게 잡았다. 만들 때 MemAvailable이 32 GiB 이상인지 본다. 그러면 VM을 띄운 뒤에도 운영에 16 GiB 이상 남는다.
- **디스크 80 GiB:** 운영 PV 요청 합이 58 GiB다. local-path는 크기를 강제하지 않아 실제 사용은 더 작고, qcow2는 쓴 블록만 호스트 디스크(여유 512 GiB)를 쓴다.
- **원장 디스크 20 GiB(올리브 D-235):** 운영의 둘째 SSD를 대신하는 VM 전용 디스크다. 운영 SSD를 VM에 넘기지 않는다. 운영과 같은 `install.sh --bulk-ssd`로 마운트를 대조하고 원장을 초기화하려면 루트와 다른 블록 장치가 있어야 한다(루트 디스크 폴더로는 "디스크가 빠지면 멈춤·경보"를 시험할 수 없다). 형식·버스는 첫 디스크와 같은 qcow2·virtio다. qcow2라 쓴 블록만 호스트 디스크를 쓰고, virtio라 시리얼을 붙여 VM 안에서 장치 이름 순서(`vda`·`vdb`)가 아니라 `/dev/disk/by-id/virtio-homelab-vm-bulk`로 고른다. 크기는 원장(PV 표시 1Gi)과 뒤 조각 X2h가 같은 디스크에 따로 둘 원문 사본 폴더에 넉넉하게 잡았다.
- **한계:** 원장 디스크도 같은 호스트 디스크 위 파일이다. 호스트와 원장 디스크를 함께 잃는 경우([restore.md](restore.md) 4.2)는 VM에서 시험하지 못한다.

**네트워크 근거.**

- **NAT라 호스트 본체 설정을 바꾸지 않는다.** 라우팅 NAT라 Wi-Fi(`wlo1`)에서도 되고 브리지를 만들지 않는다. libvirt NAT는 밖에서 VM으로 새 연결을 넘기지 않아 VM은 호스트에서만 닿는다. 그래서 운영자 기기의 LAN 접근 대신 호스트에서 SSH·kubeconfig·port-forward로 확인한다(설계 E8 VM 위치).
- **VM에서 나가는 길은 공개 인터넷 하나다.** VM에는 운영 DB 사본과 시험 자격이 올라간다. 그 VM이 운영 호스트(SSH 22, k3s API 6443 등), LAN, tailnet에 닿으면 E8 VM 격리 4번이 막으려는 길이 호스트 안에서 다시 열린다. 막는 장치는 둘이다.
  - **NAT 출구를 호스트의 LAN 인터페이스로 묶는다(`<forward mode='nat' dev=…>`).** 묶지 않으면 VM이 100.64.0.0/10으로 보낸 패킷이 호스트의 tailscale0로 라우팅되고(호스트의 `lookup 52`는 forward 패킷에도 걸린다), libvirt masquerade가 출발지를 호스트의 tailnet 주소로 바꾼다. 그러면 VM이 tailnet에서 호스트(`tag:host`)로 보이고, ACL의 `tag:host → tag:k8s:443`으로 운영 내부 UI에 닿는다.
  - **격리 nft 표 `inet homelab_vm`(1.2).** `dev`는 다른 인터페이스로 넘기는 forward만 묶는다. VM에서 호스트 자신(브리지 주소, LAN 주소, tailnet 주소)으로 가는 연결은 호스트 INPUT이라 그대로 닿는다(libvirt NAT는 호스트와 게스트 사이를 막지 않는다). 공유기와 LAN 기기는 그 LAN 인터페이스로 나가므로 NAT로 허용된다. 그래서 `virbr-hlvm`에서 들어온 것은 INPUT에서 DHCP(udp 68→67)와 호스트가 시작한 연결의 응답만 받고, forward에서는 사설 대역·100.64.0.0/10·169.254.0.0/16과 IPv6를 버린다. 남는 것은 공개 인터넷(apt, GitHub, ghcr, R2, Infisical, Tailscale 제어·DERP, Cloudflare)이다. 호스트에서 VM으로 여는 관리 연결(SSH, kubectl, port-forward)은 호스트의 OUTPUT과 그 응답이라 막히지 않는다.
  - 표는 `host/`가 아니라 이 런북이 VM을 만들 때 올리고 지울 때 내린다. 운영 영구 설정이 아니라서 호스트가 재부팅되면 사라진다. 그때는 VM을 켜기 전에 다시 올린다(1.5).
- **운영 nftables(P4)와 겹치지 않는다.** 호스트의 운영 표(`inet homelab_egress`, prod 값)는 forward·input에서 출발지 10.42.0.0/16과, input에서 LAN 인터페이스 `wlo1`로 들어온 새 연결만 거른다. VM이 호스트로 여는 연결은 `virbr-hlvm`으로, VM NAT 트래픽은 forward로 지나가므로 LAN 입력 규칙에 걸리지 않는다. VM 트래픽은 VM 안 flannel이 파드 주소를 VM 노드 주소로 바꾼 뒤 나오므로 호스트에서 출발지가 192.168.122.10이라 그 규칙에 걸리지 않는다. `homelab_vm`과 libvirt 규칙은 `virbr-hlvm`에서 들어온 패킷만 보므로 운영 파드 트래픽(cni0 → wlo1)에 닿지 않는다. VM 파드는 VM 커널에 따로 올린 같은 이름의 표(2절, vm 값)가 먼저 거른다.
- **192.168.122.0/24를 공개 저장소에 적어도 된다.** libvirt가 모든 호스트에 같은 값으로 까는 기본 NAT 대역이고 호스트 안에서만 쓰인다. LAN·tailnet 주소가 아니라 위치나 신원을 드러내지 않는다(D-23). MAC 접두 52:54:00은 QEMU 기본이다.
- 같은 대역을 쓰는 libvirt `default` 네트워크는 1.2에서 내리고 지운다. 둘이 함께 뜨지 못한다.
- **VM은 첫 부팅부터 공용 DNS(`host/versions.env`의 `NODE_UPSTREAM_DNS`)를 쓴다(1.3).** DHCP가 주는 192.168.122.1은 쓰지 않는다. 호스트의 servicelb(AdGuard LoadBalancer)가 노드의 :53을 목적지 가림 없이 AdGuard 파드로 DNAT하므로, 그 주소로 보낸 질의는 dnsmasq가 아니라 `virbr-hlvm → cni0` forward가 되고 libvirt 출구 제한과 격리 표가 버린다. 그러면 host-config 전의 apt·git이 이름 해석에서 멈춘다.

## 1. 만들기 (호스트, sudo)

### 1.1 확인과 패키지

시험 전에 호스트에 가상화 패키지가 없어야 한다. 6절은 이 블록이 새로 깐 패키지만 정확히 지워 호스트를 시험 전 상태로 돌린다(D-12: 호스트에 가상화 구성 요소를 남기지 않는다).

```bash
bash -euo pipefail <<'EOF'
state="$HOME/.local/state/homelab-vm"
for p in libvirt-daemon-system qemu-system-x86 virt-install; do
  if [ "$(dpkg-query -W -f='${db:Status-Abbrev}' "$p" 2>/dev/null | cut -c2)" = i ]; then
    echo "${p}가 이미 깔려 있다. 6절이 시험 전부터 있던 것까지 지우게 된다. 멈춘다"; exit 1
  fi
done
test -c /dev/kvm || { echo "/dev/kvm이 없다(BIOS의 VT-x를 본다)"; exit 1; }
# VM에 16 GiB를 주고도 운영에 16 GiB 이상 남아야 한다(0절 크기 근거)
awk '/^MemAvailable:/ { exit !($2 >= 32 * 1024 * 1024) }' /proc/meminfo || { echo "MemAvailable이 32 GiB보다 작다"; exit 1; }
# 패키지를 깔면 libvirt가 default 네트워크의 dnsmasq를 root로 띄운다. 호스트의 inotify 인스턴스 한도가 host-config 값보다
# 낮으면 dnsmasq가 "failed to create inotify"로 뜨지 못하고 libvirtd가 virsh에 답하지 않는다(2026-10-27)
want="$(sed -n 's/^fs\.inotify\.max_user_instances = //p' host/etc/sysctl.d/60-inotify.conf)"
test "$(cat /proc/sys/fs/inotify/max_user_instances)" -ge "$want" \
  || { echo "inotify 인스턴스 한도가 ${want}보다 낮다. sudo host/install.sh --cluster prod --host-config를 먼저 한다"; exit 1; }
install -d -m 0700 "$state"
sudo apt-get update
# 버전은 2026-12-18 resolute 저장소의 후보로 고정한다. 저장소가 넘어가 이 버전이 없으면 설치가 실패한다.
# 그때는 apt-cache policy로 새 후보를 보고 이 목록을 PR로 고친다.
# systemd-container는 지금 깔린 systemd와 같은 버전으로 묶는다. 후보를 그대로 받으면 systemd·udev·resolved까지
# 새 버전으로 올라가 운영 노드의 systemd가 재실행되고 resolved가 다시 시작된다(2026-10-26 apt-get -s로 확인).
sysd="$(dpkg-query -W -f='${Version}' systemd)"
pkgs=(qemu-system-x86=1:10.2.1+ds-1ubuntu3.4 qemu-utils=1:10.2.1+ds-1ubuntu3.4
  libvirt-daemon-system=12.0.0-1ubuntu5.7 libvirt-clients=12.0.0-1ubuntu5.7
  virt-install=1:5.1.0-1ubuntu0.1 cloud-image-utils=0.33-1build1 "systemd-container=${sysd}")
# 먼저 흉내만 낸다. 이미 깔린 패키지를 하나라도 올리거나 지우면 운영 노드가 바뀌므로 멈춘다
sim="$(LC_ALL=C apt-get -s install --no-install-recommends "${pkgs[@]}")"
if ! grep -Eq '^0 upgraded, [0-9]+ newly installed, 0 to remove' <<<"$sim"; then
  grep -E '^Remv |^Inst [^ ]+ \[' <<<"$sim" || true
  echo "기존 패키지가 바뀐다. 멈춘다"; exit 1
fi
dpkg-query -W -f='${Package}\n' | LC_ALL=C sort >"$state/packages-before"
# needrestart를 목록만 내는 모드로 둔다. 기본 모드는 옛 라이브러리를 쥔 서비스(k3s 포함)를 이 설치 김에 다시 시작한다.
# noninteractive: debconf가 묻지 않게 한다. 이 bash의 stdin은 스크립트라 물으면 다음 줄을 답으로 먹는다
sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y --no-install-recommends "${pkgs[@]}"
dpkg-query -W -f='${Package}\n' | LC_ALL=C sort >"$state/packages-after"
LC_ALL=C comm -13 "$state/packages-before" "$state/packages-after" >"$state/packages-new"
grep -qx libvirt-daemon-system "$state/packages-new"
echo "새로 깐 패키지 $(wc -l <"$state/packages-new")개. 6절이 이 목록만 지운다: $state/packages-new"
EOF
```

2026-12-18 흉내 결과는 새 패키지 78개, 올림 0, 지움 0이었다.

### 1.2 libvirt 네트워크

`virsh`는 모두 sudo로 부른다. 사람을 `libvirt` 그룹에 넣지 않는다(그 그룹은 root와 같고, 시험 뒤 되돌릴 것이 하나 는다).

```bash
bash -euo pipefail <<'EOF'
iface="$(. host/clusters/prod.env && echo "$NODE_IFACE")"
# NAT 출구가 실제 기본 경로와 같아야 VM이 밖으로 나간다
test "$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") print $(i + 1) }' | sort -u)" = "$iface" \
  || { echo "기본 경로가 ${iface}가 아니다. prod.env NODE_IFACE와 ip route를 본다"; exit 1; }
# 패키지가 같은 대역(192.168.122.0/24)의 default 네트워크를 만들고 켠다. 이 시험은 쓰지 않으므로 내리고 지운다
if info="$(sudo virsh net-info default 2>/dev/null)"; then
  if grep -Eq '^Active:[[:space:]]+yes' <<<"$info"; then sudo virsh net-destroy default; fi
  sudo virsh net-undefine default
fi
xml="$(mktemp)"; trap 'rm -f "$xml"' EXIT
# dev: NAT 출구를 호스트의 LAN 인터페이스로만 묶는다. 없으면 VM이 tailscale0로 나가 호스트의 tailnet 신원을 쓴다(0절)
# autostart는 켜지 않는다. 임시 VM이라 호스트가 재부팅되면 사람이 다시 켠다(1.5)
cat >"$xml" <<XML
<network>
  <name>homelab-vm</name>
  <forward mode='nat' dev='${iface}'/>
  <bridge name='virbr-hlvm' stp='on' delay='0'/>
  <ip address='192.168.122.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='192.168.122.100' end='192.168.122.254'/>
      <host mac='52:54:00:13:00:10' name='vm-node' ip='192.168.122.10'/>
    </dhcp>
  </ip>
</network>
XML
sudo virsh net-define "$xml"
sudo virsh net-start homelab-vm
grep -Eq "<forward [^>]*dev='${iface}'" <<<"$(sudo virsh net-dumpxml homelab-vm)"
EOF
```

`<host>`가 DHCP 예약이다. k3s의 node-ip는 설치 때만 정해지므로 VM 주소가 바뀌면 k3s가 뜨지 못한다. 예약 주소는 범위(`.100`~`.254`) 밖에 두어 다른 임대와 겹치지 않는다.

다음은 격리 표다(근거는 0절). 다시 실행해도 같은 표 하나로 바뀐다. 호스트가 재부팅된 뒤 VM을 켜기 전에도 이 블록을 다시 돌린다.

```bash
bash -euo pipefail <<'EOF'
f="$(mktemp)"; trap 'rm -f "$f"' EXIT
cat >"$f" <<'NFT'
# 앞 두 줄: 있으면 지우고 새로 만든다(한 트랜잭션이라 다시 올려도 표는 하나)
table inet homelab_vm
delete table inet homelab_vm
table inet homelab_vm {
	# VM이 닿으면 안 되는 목적지: 사설 LAN, tailnet(CGNAT), link-local
	set blocked4 {
		type ipv4_addr
		flags interval
		elements = { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 }
	}
	# VM → 호스트 자신. DHCP와 호스트가 연 관리 연결의 응답만 받는다. 브리지·LAN·tailnet 주소 모두 여기로 온다
	chain input {
		type filter hook input priority filter - 10; policy accept;
		iifname != "virbr-hlvm" return
		ct state established,related accept
		udp sport 68 udp dport 67 accept
		counter drop
	}
	# VM → 다른 곳. 사설·tailnet·link-local과 IPv6를 버린다. servicelb DNAT로 파드 주소가 된 것도 여기서 버려진다
	chain forward {
		type filter hook forward priority filter - 10; policy accept;
		iifname != "virbr-hlvm" return
		ct state established,related accept
		meta nfproto ipv6 counter drop
		ip daddr @blocked4 counter drop
	}
}
NFT
sudo nft -c -f "$f"
sudo nft -f "$f"
sudo nft list table inet homelab_vm >/dev/null
echo "격리 표 올림"
EOF
```

### 1.3 이미지·디스크·seed

이미지는 버전 디렉터리와 sha256으로 고정한다. 이 sha256은 2026-10-26에 `SHA256SUMS`를 Ubuntu 클라우드 이미지 서명 키(`D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81`, 패키지 `ubuntu-keyring`의 `ubuntu-cloudimage-keyring.gpg`)로 검증해 옮겼다. 그 디렉터리가 미러에서 빠지면 새 `release-*`의 `SHA256SUMS`를 같은 키로 검증하고 이 두 값을 PR로 고친다.

cloud-init 값(사용자, SSH 공개 키, 콘솔 비밀번호 해시)은 실행 때 만들어 seed에만 넣는다. 저장소와 셸 기록에 남기지 않는다. 비밀번호는 콘솔 로그인과 VM 안 sudo에 쓴다(SSH는 키만). host-config가 VM 네트워크를 다시 구성하다 SSH가 끊기면 콘솔이 유일한 길이다.

```bash
bash -euo pipefail <<'EOF'
url=https://cloud-images.ubuntu.com/releases/resolute/release-20261016/ubuntu-26.04-server-cloudimg-amd64.img
sha=5645d0318ad21f643ebb1ac4567514620e9893380b07b0201fda163baa5b7eb5
pub="${SSH_PUBKEY_FILE:-$HOME/.ssh/id_ed25519.pub}"
test -f "$pub" || { echo "SSH 공개 키 ${pub}가 없다. SSH_PUBKEY_FILE로 고른다"; exit 1; }
w="$(mktemp -d)"; trap 'rm -rf "$w"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$w/base.img" "$url"
echo "${sha}  $w/base.img" | sha256sum -c --quiet -
# 비밀번호는 화면·argv·파일에 두지 않는다. 해시(SHA-512 crypt)만 seed로 간다
# 이 bash의 stdin은 스크립트 자체라 터미널에서 읽는다
# 함정: Enter에서 끝나는 입력은 여러 줄로 붙은 값을 나눠 읽고 남은 줄이 셸에 찍힌다. Ctrl+D까지 한 번에 읽고 줄바꿈이 남으면 거절한다
read -rs -d $'\004' -p 'VM 콘솔·sudo 비밀번호(넣고 Enter, Ctrl+D): ' pw1 </dev/tty || true; echo
case "$pw1" in ''|*[[:cntrl:]]*) echo "비었거나, 여러 줄이거나, 지우기 같은 제어 글자가 섞였다"; exit 1;; esac
read -rs -d $'\004' -p '한 번 더(넣고 Enter, Ctrl+D): ' pw2 </dev/tty || true; echo
[ "$pw1" = "$pw2" ] || { echo "둘이 다르다"; exit 1; }
PW_HASH="$(printf '%s' "$pw1" | openssl passwd -6 -stdin)"; unset pw1 pw2
SSH_PUB="$(head -n 1 "$pub")"
# 첫 부팅의 노드 DNS. 운영과 같은 공용 DNS다(0절: DHCP가 주는 192.168.122.1은 servicelb DNAT로 막힌다)
UPSTREAM_DNS="$(. host/versions.env && echo "$NODE_UPSTREAM_DNS")"
[ -n "$UPSTREAM_DNS" ] || { echo "host/versions.env의 NODE_UPSTREAM_DNS가 비었다"; exit 1; }
export PW_HASH SSH_PUB UPSTREAM_DNS
# 사용자 ubuntu는 sudo 그룹(비밀번호 sudo)이다. 클라우드 이미지 기본 사용자의 NOPASSWD sudo는 쓰지 않는다.
# DNS는 전역(resolved.conf.d)에만 둔다. netplan nameservers로 링크에 두면 preflight --after가 "링크가 DNS를
# 받고 있다"로 멈춘다. 파일 이름을 host/etc와 같게 해 host-config가 저장소 파일(스텁 끔 포함)로 덮어쓴다.
# 스텁은 여기서 끄지 않는다. 끄면 host-config가 resolv.conf를 바꾸기 전까지 127.0.0.53이 답하지 않는다.
# JSON은 YAML이라 cloud-config로 읽힌다. 값을 jq가 넣어 따옴표·특수 문자가 깨지지 않는다
{ echo '#cloud-config'
  jq -n '{hostname: "vm-node", ssh_pwauth: false, disable_root: true,
          users: [{name: "ubuntu", groups: ["sudo"], shell: "/bin/bash", lock_passwd: false,
                   hashed_passwd: env.PW_HASH, ssh_authorized_keys: [env.SSH_PUB]}],
          write_files: [{path: "/etc/systemd/resolved.conf.d/10-k3s-node.conf", permissions: "0644",
                         content: "# vm.md 1.3의 첫 부팅 값. host/install.sh --host-config가 저장소 파일로 덮어쓴다\n[Resolve]\nDNS=\(env.UPSTREAM_DNS)\n"}],
          runcmd: [["systemctl", "restart", "systemd-resolved"]]}'
} >"$w/user-data"
printf 'instance-id: homelab-vm-%s\nlocal-hostname: vm-node\n' "$(date +%Y%m%d%H%M%S)" >"$w/meta-data"
# MAC으로 찾아 enp1s0으로 이름을 고정한다. netplan ID가 곧 10-netplan-enp1s0.network 이름이고,
# host/etc의 networkd drop-in 디렉터리가 그 이름에 묶인다(vm.env NODE_IFACE).
# use-dns: false: DHCP가 주는 DNS(192.168.122.1)를 첫 부팅부터 받지 않는다. host/etc의 drop-in과 같은 값이다
cat >"$w/network-config" <<'NET'
version: 2
ethernets:
  enp1s0:
    match:
      macaddress: "52:54:00:13:00:10"
    set-name: enp1s0
    dhcp4: true
    dhcp4-overrides:
      use-dns: false
NET
cloud-localds --network-config="$w/network-config" "$w/seed.iso" "$w/user-data" "$w/meta-data"
# 뒷받침 파일 없는 독립 qcow2로 만든다. 받은 이미지는 블록 끝에서 지운다
sudo qemu-img convert -O qcow2 "$w/base.img" /var/lib/libvirt/images/homelab-vm.qcow2
sudo qemu-img resize /var/lib/libvirt/images/homelab-vm.qcow2 80G
# 원장 디스크(0절). 빈 디스크로 만든다. ext4와 라벨은 VM 안에서 붙인다(2절)
sudo qemu-img create -f qcow2 /var/lib/libvirt/images/homelab-vm-bulk.qcow2 20G
sudo install -m 0600 -o root -g root "$w/seed.iso" /var/lib/libvirt/images/homelab-vm-seed.iso
EOF
```

seed는 VM을 지울 때까지 붙여 둔다. 떼면 다음 부팅에 cloud-init이 새 인스턴스로 보고 SSH 호스트 키 등을 다시 만든다.

### 1.4 VM 시작

```bash
bash -euo pipefail <<'EOF'
# 격리 표 없이 VM을 켜면 VM이 첫 부팅부터 호스트·LAN·tailnet에 닿는다
sudo nft list table inet homelab_vm >/dev/null 2>&1 || { echo "격리 표 inet homelab_vm이 없다. 1.2의 표 블록을 먼저 돌린다"; exit 1; }
# osinfo-db(0.20250606)에 ubuntu26.04가 없어 24.04에서 파생된 일반 항목 linux2024를 쓴다.
# q35 + virtio NIC라 인터페이스가 enp1s0이고, network-config가 MAC으로 같은 이름을 고정한다.
# --autostart를 주지 않는다. 임시 VM이 호스트 재부팅 뒤 저절로 자원을 쓰지 않게 한다
# 원장 디스크는 시리얼로 VM 안에 /dev/disk/by-id/virtio-homelab-vm-bulk를 만든다. 2절이 이 이름으로만 고른다
sudo virt-install --name homelab-vm --osinfo linux2024 --machine q35 --cpu host-passthrough \
  --vcpus 4 --memory 16384 \
  --disk path=/var/lib/libvirt/images/homelab-vm.qcow2,format=qcow2,bus=virtio \
  --disk path=/var/lib/libvirt/images/homelab-vm-bulk.qcow2,format=qcow2,bus=virtio,serial=homelab-vm-bulk \
  --disk path=/var/lib/libvirt/images/homelab-vm-seed.iso,device=cdrom \
  --network network=homelab-vm,mac=52:54:00:13:00:10,model=virtio \
  --graphics none --console pty,target_type=serial \
  --import --noautoconsole
EOF
```

### 1.5 접속과 격리 확인

VM SSH는 호스트 전용 known_hosts를 쓴다. 6절이 상태 디렉터리째 지우므로 `~/.ssh/known_hosts`에 흔적이 남지 않는다. 이 NAT 대역은 호스트 밖에서 닿지 않아 첫 접속의 호스트 키를 그대로 받아도 끼어들 자리가 호스트 root뿐이다. 새 셸마다 이 함수를 먼저 정의한다.

```bash
vmssh() { ssh -o UserKnownHostsFile="$HOME/.local/state/homelab-vm/known_hosts" -o StrictHostKeyChecking=accept-new ubuntu@192.168.122.10 "$@"; }
```

```bash
bash -euo pipefail <<'EOF'
# -n: 이 bash의 stdin은 스크립트라, 없으면 ssh가 남은 줄을 VM으로 보내 버린다.
# ConnectTimeout: 아래 대기의 시도 하나가 VM 네트워크가 뜨기 전 TCP 재전송으로 길어지지 않게
ssh_args=(-n -o ConnectTimeout=5 -o UserKnownHostsFile="$HOME/.local/state/homelab-vm/known_hosts" -o StrictHostKeyChecking=accept-new ubuntu@192.168.122.10)
vmssh() { ssh "${ssh_args[@]}" "$@"; }
# 포트가 아니라 로그인을 기다린다. 22번이 열린 뒤에도 부팅이 끝나기 전에는 pam_nologin이 일반 사용자를
# 거절한다("System is booting up", 2026-10-28 첫 시도가 여기서 실패, 1분 뒤 통과).
# 호스트 키가 다르면 기다려도 바뀌지 않으므로 바로 멈춘다(VM을 다시 만들며 6절의 상태 디렉터리를 지우지 않은 경우)
# 출력은 파이프($(...)) 대신 파일로 받는다. --foreground는 ssh의 자식(ControlPersist 마스터, ProxyCommand)을 끝내지
# 않아, 그 자식이 파이프를 잡고 있으면 ssh를 끝낸 뒤에도 기한을 넘겨 기다린다
out="$(mktemp)"; trap 'rm -f "$out"' EXIT
end=$((SECONDS + 300))
rc=1 err="시도 전"
while left=$((end - SECONDS)); [ "$left" -gt 0 ]; do
  # ssh 한 번 전체를 남은 시간으로 묶는다. ConnectTimeout은 키 교환까지만 막아 인증·세션에서 멈추면 기한을 넘긴다.
  # --foreground: 키 passphrase를 터미널에서 물을 수 있게. 빼면 ssh가 배경 프로세스 그룹이 돼 tty를 읽다 멈춘다.
  # -k 5: TERM을 무시하는 ssh도 5초 뒤 KILL로 끝낸다
  rc=0; timeout --foreground -k 5 "$left" ssh "${ssh_args[@]}" true >"$out" 2>&1 || rc=$?
  err="$(cat "$out")"
  [ "$rc" -ne 0 ] || break
  case "$rc" in 124|137) err="ssh 한 번이 남은 ${left}초 안에 끝나지 않았다${err:+: ${err}}" ;; esac
  case "$err" in *'Host key verification failed'*) echo "VM 호스트 키가 known_hosts와 다르다: ${err}"; exit 1 ;; esac
  left=$((end - SECONDS))
  [ "$left" -le 0 ] || sleep $((left < 5 ? left : 5))
done
# 성공도 기한 안이어야 한다. 기한이 지나 반복이 끝났으면 rc는 마지막 실패 값이다
[ "$rc" -eq 0 ] && [ "$SECONDS" -le "$end" ] || { echo "5분 안에 SSH 로그인이 되지 않았다(마지막: ${err}). sudo virsh console homelab-vm으로 본다"; exit 1; }
# cloud-init이 끝났는지, vm.env 값(이름·인터페이스·주소)이 그대로인지 본다.
# status --wait는 경고만 있어도 2로 끝나므로 종료 코드 대신 출력을 본다
st="$(vmssh 'cloud-init status --wait' || true)"
grep -qx 'status: done' <<<"$st" || { echo "cloud-init: ${st}"; exit 1; }
test "$(vmssh hostname)" = vm-node
# 원장 디스크(1.4의 시리얼)가 VM에 보이는지
vmssh 'test -b /dev/disk/by-id/virtio-homelab-vm-bulk' || { echo "VM에 원장 디스크가 없다. 1.3·1.4를 본다"; exit 1; }
grep -qF ' 192.168.122.10/24 ' <<<"$(vmssh 'ip -4 -o addr show dev enp1s0')"
# DNS: 전역은 NODE_UPSTREAM_DNS, enp1s0 링크는 비어 있어야 한다(DHCP DNS를 받지 않음, 1.3)
want="$(. host/versions.env && echo "$NODE_UPSTREAM_DNS")"
dns="$(vmssh resolvectl dns)"
grep -qxF "Global: ${want}" <<<"$dns" || { echo "VM 전역 DNS가 ${want}가 아니다: ${dns}"; exit 1; }
grep -Eqx 'Link [0-9]+ \(enp1s0\):' <<<"$dns" || { echo "enp1s0 링크가 DNS를 받고 있다: ${dns}"; exit 1; }
vmssh 'getent hosts github.com' >/dev/null
echo "VM 준비 통과"
EOF
```

**격리 확인.** VM에서 호스트 자신(SSH 22, k3s API 6443을 브리지·LAN·tailnet 주소로), LAN(공유기), tailnet(운영 `tag:k8s` 기기, MagicDNS 주소)이 모두 막히고 공개 인터넷만 열려야 한다. 대상마다 먼저 호스트에서 열리는지(기준선) 본다. 호스트에서도 닫혀 있으면 VM에서 닫힌 것이 차단 때문인지 가를 수 없어 멈춘다. tailnet 주소는 화면에 내지 않는다(작업 기록에 남지 않게). VM을 다시 켤 때마다 돌린다.

```bash
bash -euo pipefail <<'EOF'
vmssh() { ssh -n -o UserKnownHostsFile="$HOME/.local/state/homelab-vm/known_hosts" -o StrictHostKeyChecking=accept-new ubuntu@192.168.122.10 "$@"; }
host_ip="$(. host/clusters/prod.env && echo "$NODE_IP")"
gw="$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "via") print $(i + 1) }' | head -n 1)"
ts_self="$(tailscale ip -4 | head -n 1)"
# ACL이 tag:host → tag:k8s:443을 연다. 격리가 없으면 VM이 호스트 신원으로 닿는 바로 그 길이다
ts_k8s="$(tailscale status --json | jq -r '[.Peer[] | select(.Online and ((.Tags // []) | index("tag:k8s"))) | .TailscaleIPs[] | select(startswith("100."))][0] // empty')"
[ -n "$gw" ] && [ -n "$ts_self" ] && [ -n "$ts_k8s" ] || { echo "공유기나 tailnet 시험 대상을 찾지 못했다"; exit 1; }
names=("호스트 브리지 SSH" "호스트 브리지 k3s API" "호스트 LAN SSH" "호스트 LAN k3s API" "호스트 tailnet SSH"
  "LAN 공유기" "tailnet tag:k8s 기기" "MagicDNS 주소")
addrs=("192.168.122.1:22" "192.168.122.1:6443" "${host_ip}:22" "${host_ip}:6443" "${ts_self}:22"
  "${gw}:80" "${ts_k8s}:443" "100.100.100.100:53")
for i in "${!addrs[@]}"; do
  a="${addrs[$i]}"
  timeout 5 bash -c "</dev/tcp/${a%:*}/${a##*:}" 2>/dev/null \
    || { echo "기준선 실패: 호스트에서도 '${names[$i]}'에 닿지 않아 차단을 가를 수 없다"; exit 1; }
done
# VM 쪽은 SSH 한 번으로 모두 본다. 막힌 대상은 버려지므로 각 5초 뒤 closed다. SSH가 실패하면 여기서 멈춘다
out="$(ssh -o UserKnownHostsFile="$HOME/.local/state/homelab-vm/known_hosts" ubuntu@192.168.122.10 bash -s -- "${addrs[@]}" <<'R'
for a in "$@"; do
  if timeout 5 bash -c "</dev/tcp/${a%:*}/${a##*:}" 2>/dev/null; then echo open; else echo closed; fi
done
R
)"
mapfile -t res <<<"$out"
[ "${#res[@]}" -eq "${#addrs[@]}" ] || { echo "VM 쪽 결과 수가 다르다"; exit 1; }
fail=0
for i in "${!addrs[@]}"; do
  if [ "${res[$i]}" = closed ]; then echo "막힘  ${names[$i]}"; else echo "열림  ${names[$i]}"; fail=1; fi
done
# 공개 인터넷은 열려 있어야 한다(이름 해석 포함). && 왼쪽의 실패는 set -e가 보지 않으므로 줄을 나눈다
vmssh 'curl -fsS -o /dev/null --max-time 10 https://github.com'
echo "열림  공개 인터넷(github.com)"
[ "$fail" -eq 0 ] || { echo "VM이 막혀야 할 곳에 닿는다. 1.2의 격리 표와 forward dev를 본다"; exit 1; }
echo "격리 확인 통과"
EOF
```

- **콘솔:** `sudo virsh console homelab-vm`(나가기 `Ctrl+]`), 사용자 `ubuntu`와 1.3의 비밀번호.
- **호스트가 재부팅됐으면:** 격리 표가 사라졌다. 1.2의 격리 표 블록 → `sudo virsh net-start homelab-vm && sudo virsh start homelab-vm` → 위 격리 확인 순서로 한다. 네트워크와 VM은 autostart가 꺼져 있다.

## 2. VM 안 호스트 단계

`vmssh`로 들어가 VM 안에서 [bootstrap.md](bootstrap.md) 0.0(패키지, 작업 사본, main 일치)을 하고 1절을 `<이름>` = `vm`으로 한다. 순서는 1절과 같은 preflight → host-config → after → egress → sandbox-profiles → task-state-volume → tls-monitor → disk-monitor → watchdog → keep-ip → k3s → bulk-ssd → front-raw → verify다. 1절이 기준이고, 1절의 순서가 바뀌면 이 블록도 같은 PR에서 고친다.

**먼저 원장 디스크를 ext4로 만든다(VM 안, VM을 만든 뒤 한 번).** `--bulk-ssd`는 포맷하지 않으므로 사슬 앞에 한다. 대상은 1.3이 만든 빈 가상 디스크 하나다. **루트 디스크를 고르지 않는다.** 장치 이름(`/dev/vdb`)은 순서로 바뀔 수 있어 쓰지 않고 1.4의 시리얼로 찾는다. 블록은 그 장치가 루트 디스크가 아니고 어디에도 마운트돼 있지 않으며, 20 GiB이고 파티션·파일시스템 서명이 없을 때만 포맷한다. 포맷 직전에 `lsblk` 표에서 대상 줄(SERIAL `homelab-vm-bulk`, 20G, FSTYPE 빈 칸, 마운트 없음)을 눈으로 확인하고 Enter를 누른다. 다른 줄이면 Ctrl+C로 멈춘다.

```bash
bash -euo pipefail <<'EOF'
label="$(. host/clusters/vm.env && echo "$BULK_SSD_LABEL")"
[ "$label" = vm-bulk ] || { echo "vm.env의 BULK_SSD_LABEL이 vm-bulk가 아니다: ${label}"; exit 1; }
dev="$(readlink -e /dev/disk/by-id/virtio-homelab-vm-bulk)" || { echo "원장 디스크(시리얼 homelab-vm-bulk)가 없다. 호스트에서 1.3·1.4를 본다"; exit 1; }
# 루트 파일시스템이 놓인 디스크. 원장 디스크가 그것이거나 그 아래 무엇이 마운트돼 있으면 멈춘다
root_src="$(findmnt -n -r -o SOURCE --mountpoint /)"
root_disk="/dev/$(lsblk -r -n -o PKNAME "$root_src" | head -n 1)"
[ "$dev" != "$root_disk" ] && [ "$dev" != "$root_src" ] || { echo "${dev}가 루트 디스크다. 멈춘다"; exit 1; }
[ -z "$(lsblk -r -n -o MOUNTPOINTS "$dev" | tr -d '[:space:]')" ] || { echo "${dev}(또는 그 파티션)가 마운트돼 있다. 멈춘다"; exit 1; }
[ "$(lsblk -r -n -d -o TYPE "$dev")" = disk ]
[ "$(lsblk -b -r -n -d -o SIZE "$dev")" -eq $((20 * 1024 * 1024 * 1024)) ] || { echo "${dev}가 20 GiB가 아니다. 멈춘다"; exit 1; }
# 새 빈 디스크만 포맷한다. 이미 포맷한 디스크(이 블록을 두 번 돌린 경우 포함)는 원장이 들어 있을 수 있다
[ "$(lsblk -r -n -o NAME "$dev" | wc -l)" -eq 1 ] || { echo "${dev}에 파티션이 있다. 멈춘다"; exit 1; }
[ -z "$(sudo wipefs "$dev")" ] || { echo "${dev}에 파일시스템·파티션 서명이 있다. 포맷하지 않는다"; exit 1; }
lsblk -o NAME,SIZE,TYPE,FSTYPE,LABEL,SERIAL,MOUNTPOINTS
read -r -p "${dev}(SERIAL homelab-vm-bulk, 20G, FSTYPE 빈 칸)를 ext4 ${label}로 포맷한다. 위 표에서 그 줄을 확인했으면 Enter, 아니면 Ctrl+C: " _ </dev/tty
# stdin을 닫는다. mkfs가 무언가 물으면 이 스크립트의 다음 줄을 답으로 먹지 않고 멈춘다
sudo mkfs.ext4 -L "$label" "$dev" </dev/null
[ "$(sudo blkid -c /dev/null -s LABEL -o value "$dev")" = "$label" ]
echo "원장 디스크 포맷 끝: ${dev}"
EOF
```

그다음 사슬을 돌린다.

```bash
host/preflight.sh --cluster vm --before \
  && sudo host/install.sh --cluster vm --host-config \
  && host/preflight.sh --cluster vm --after \
  && sudo host/install.sh --cluster vm --egress \
  && sudo host/install.sh --cluster vm --sandbox-profiles \
  && sudo host/install.sh --cluster vm --task-state-volume \
  && sudo host/install.sh --cluster vm --tls-monitor \
  && sudo host/install.sh --cluster vm --disk-monitor \
  && sudo host/install.sh --cluster vm --watchdog \
  && sudo host/install.sh --cluster vm --keep-ip \
  && sudo host/install.sh --cluster vm --k3s \
  && sudo host/install.sh --cluster vm --bulk-ssd \
  && sudo host/install.sh --cluster vm --front-raw \
  && host/verify.sh --cluster vm
```

사슬 뒤 VM 안에서 **원장 디스크 마운트를 실제 장치와 대조한다.** `verify`의 삭제 원장 항목(라벨 장치 하나, fstab 줄, ext4·rw 마운트)에 더해, `/mnt/bulk`의 마운트 원본이 1.4의 시리얼 장치이고 원장 디렉터리가 루트와 다른 장치에 있는지 본다.

```bash
bash -euo pipefail <<'EOF'
mnt="$(. host/clusters/vm.env && echo "$BULK_MOUNT")"
dev="$(readlink -e /dev/disk/by-id/virtio-homelab-vm-bulk)"
# --mountpoint로 마운트 지점 자체를 읽는다. -T는 마운트가 없으면 위의 루트 파일시스템을 답한다
src="$(findmnt -n -r -o SOURCE --mountpoint "$mnt" || true)"
[ "$src" = "$dev" ] || { echo "${mnt}의 마운트 원본이 ${src:-없음}이다(기대 ${dev})"; exit 1; }
root_src="$(findmnt -n -r -o SOURCE --mountpoint /)"
[ "$root_src" != "$dev" ] && [ "/dev/$(lsblk -r -n -o PKNAME "$root_src" | head -n 1)" != "$dev" ] \
  || { echo "루트(${root_src})가 원장 디스크 위에 있다"; exit 1; }
# 파일시스템이 같으면 장치 번호가 같다. 원장 디렉터리가 루트 디스크 쪽에 만들어졌으면 여기서 걸린다
[ "$(stat -c %d "$mnt/homelab-bot/deletion-ledger")" != "$(stat -c %d /)" ] || { echo "원장 디렉터리가 루트와 같은 장치에 있다"; exit 1; }
echo "원장 디스크 대조 통과: ${mnt} <- ${dev}, 루트는 ${root_src}"
EOF
```

이어서 **현관 원문 두 폴더를 실제 장치와 대조한다**(D-234·D-235). `--front-raw`가 주 폴더(`FRONT_RAW_HOST_DIR`, VM 루트 디스크)와 사본 폴더(`/mnt/bulk/homelab-bot/front-raw-copy`, 원장 디스크)를 봇 uid 65532 소유 0700으로 만들고 비었을 때만 역할 표식 `front-raw.json`(0600)을 쓴다. 있으면 내용을 그대로 두고 대조만 한다. 봇은 표식이 없거나 역할·소유·모드가 다르거나 두 폴더가 같은 장치면 보관소를 열지 않는다. 원문 파일 이름·내용은 출력하지 않는다.

```bash
bash -euo pipefail <<'EOF'
primary="$(. host/clusters/vm.env && echo "$FRONT_RAW_HOST_DIR")"
copy="$(. host/clusters/vm.env && echo "$BULK_MOUNT")/homelab-bot/front-raw-copy"
dev="$(readlink -e /dev/disk/by-id/virtio-homelab-vm-bulk)"
# -T: 사본 폴더가 놓인 파일시스템의 원본. 원장 디스크여야 한다(마운트가 빠져 루트 쪽에 만들어졌으면 여기서 걸린다)
[ "$(findmnt -n -r -o SOURCE -T "$copy")" = "$dev" ] || { echo "사본 폴더 ${copy}가 원장 디스크(${dev}) 위가 아니다"; exit 1; }
[ "$(stat -c %d "$primary")" != "$(stat -c %d "$copy")" ] || { echo "주 폴더와 사본 폴더가 같은 장치다. 봇이 보관소를 열지 않는다"; exit 1; }
for d in "$primary" "$copy"; do
  [ "$(stat -c '%u %a' "$d")" = "65532 700" ] || { echo "${d}가 65532 0700이 아니다: $(stat -c '%u %a' "$d")"; exit 1; }
done
echo "원문 폴더 대조 통과: 주 ${primary}(루트 디스크), 사본 ${copy}(${dev})"
EOF
```

- **원문 폴더는 `cluster.olive.frontDoor`가 `true`인 클러스터에서만 봇 파드에 붙는다**(`platform/root/templates/_helpers.tpl` `homelab.frontRawOn`). 꺼져 있으면 root가 PV·PVC·봇 env ConfigMap(`front-raw-env`)만 만든다. 켜는 PR 전에 위 대조가 통과해 있어야 한다. 폴더가 없으면 봇 파드가 마운트(ContainerCreating)에서 멈춘다.
- **만료 원문을 지우는 봇 밖 정리 작업은 bot-slot의 CronJob `front-raw-purge`다**(`platform/bot-slot/templates/front-raw-purge.yaml`). `platform/root/values-vm.yaml`의 `cluster.frontRaw.purgeImage`(정리 진입점이 든 봇 main 빌드 digest, 사람 PR로만)가 있을 때만 생긴다. 매시 17분 봇 이미지의 고정 명령 `node dist/src/front-raw-purge-main.js`가 두 폴더를 열어 만료 원문을 지우고 기록 `front_raw_purge_job` 한 줄을 남긴다. 만료 판정·하한·폴더 잠금은 봇과 같은 보관소 모듈이 한다. 떠 있는 봇이 두 폴더 잠금을 쥐고 있으면 아무것도 열지 않고 `skipped`(종료 0)로 끝나고, 그때는 봇이 1시간마다 정리한다. `purgeImage`가 빈 동안에는 물리 삭제가 보관소를 연 봇의 1시간 정리뿐이라, 봇이 멈춰 있거나 보관소를 열지 못한 동안 만료 파일이 디스크에 남는다(읽기는 만료 정각부터 봇이 막는다). 경보는 `HomelabBotFrontRawPurgeStale`(마지막 성공이 3시간 넘음)과 `HomelabBotFrontRawPurgeFailed`(마지막 실행 실패, 다음 성공에 풀림)다(`platform/observability/stack/vmalert/rules/bot.yaml` front-raw 그룹). VM을 3시간 넘게 꺼 두었다 켜면 놓친 실행은 건너뛰어(`startingDeadlineSeconds` 600초) 고장이 없어도 다음 매시 17분 성공까지 `HomelabBotFrontRawPurgeStale`가 울 수 있고, 그 성공에 풀린다.
- **한계: 정리 작업도 원문을 읽을 수 있다.** 폴더 0700·파일 0600은 다른 uid만 막는다. 정리 작업은 봇과 같은 uid 65532로 돌아야 파일을 지울 수 있고, 같은 uid는 내용도 읽는다. 그래서 집행 자리는 파일 권한이 아니라 정리 컨테이너의 고정 명령(만료 머리 읽기 + unlink + 디렉터리 fsync)이고, 원장 볼륨·봇 자격·DB 접근을 주지 않는 것이다. CI(`tools/ci/volume.ts` checkFrontRaw)는 정리 CronJob 렌더를 허용 목록으로 본다: 컨테이너 하나의 고정 command(args 없음)·봇 이미지 digest, 파드·컨테이너에 둘 수 있는 키(lifecycle·probe·env·workingDir·initContainers처럼 목록 밖 키는 걸린다), 볼륨·마운트는 원문 PVC 둘뿐(configMap 덧씌우기·원장 PVC·Secret 볼륨 없음), envFrom은 `front-raw-env` 하나(prefix 없음), 서비스 계정 토큰·Service env 없음, fsGroup 없음, uid 65532·읽기 전용 루트·권한 상승 없음, 봇 selector 라벨 없음, Job 기한, env와 두 마운트 경로의 짝. 이미지 안의 코드는 CI가 보지 않는다. 그 digest를 바꾸는 사람 PR이 본다. **한계: DB·인터넷으로 가는 네트워크 경로는 막지 못한다.** 공유 차트 정책이 봇 ns의 모든 파드에 DNS·Postgres·인터넷 443 egress를 열고, NetworkPolicy는 허용의 합집합이라 정리 파드만 뺄 수 없다. 정리 파드에 자격이 없고 고정 명령이 연결을 만들지 않는 것으로 묶는다.
- **원문 폴더를 끄거나 VM을 지울 때** PV·PVC는 `Prune=false,Delete=false`라 Argo CD가 지우지 않는다. 안의 원문은 VM 디스크와 함께 사라진다(6절). VM을 남긴 채 끄면 사람이 두 폴더의 원문을 지운다.

- `--host-config`가 `enp1s0`을 다시 구성하는 약 2초 동안 SSH가 멈췄다 돌아온다. DHCP 예약이라 주소는 그대로다. 돌아오지 않으면 콘솔로 본다.
- **`--egress`는 VM 커널에 노드 nft 표 `inet homelab_egress`를 vm.env 값으로 올린다**(노드 `192.168.122.10`, 파드 `10.42.0.0/16`, 서비스 `10.43.0.0/16`, DNS는 `host/versions.env`의 `NODE_UPSTREAM_DNS`, LAN 입력은 `enp1s0`에서 TCP `22 6443`만). 호스트가 SSH와 kubectl로 VM에 붙으므로 `LAN_OPEN_TCP`에서 6443을 빼면 3절의 kubeconfig가 닿지 않는다. 호스트에는 이름이 같은 운영 표(prod 값)와 격리 표 `inet homelab_vm`(1.2)이 따로 있다. 그래서 VM의 egress 확인(`verify`, `sudo nft list table inet homelab_egress`)은 VM 안에서 한다. 호스트에서 같은 이름을 보면 운영 표다.
- **`TAILNET_JOIN=false`는 `--egress`에 영향이 없다.** `--egress`는 이 값으로 갈리지 않고 Tailscale도 부르지 않는다. 규칙은 운영과 같고 값만 다르다. tailnet 대역 `100.64.0.0/10`은 그대로 `nonpublic`이라 VM 파드도 tailnet 주소로 나가지 못하고, VM의 Tailscale 프록시(`vm-*`)는 운영처럼 DERP 443으로만 붙는다. VM이 tailnet에 들어가 있으면 멈추는 확인은 앞뒤의 `--host-config`·`--k3s`가 한다.
- **끝의 `verify`는 0이어야 한다.** 커널 표를 `sudo -n nft`로 읽으므로 `--k3s`의 sudo 자격이 남은 같은 터미널에서 돈다. 2(미검증)로 끝나면 `sudo -v && host/verify.sh --cluster vm`을 다시 돌린다(bootstrap.md 1절).
- **호스트에서 `--cluster vm --egress-off`를 돌리지 않는다.** `--egress-off`는 어느 호스트인지 보지 않아(`--egress`는 노드 IP가 `enp1s0`에 없어 멈춘다) 호스트의 운영 표와 유닛(이름이 같다)을 지운다. VM의 표는 6절에서 VM과 함께 사라지므로 따로 끌 일이 없다.
- bootstrap.md 1.1의 "시작 즉시 연결하는 시험 파드" 블록은 VM에서 대조 첫 대상 `LAN_GW`(= `192.168.122.1`, 호스트 브리지)에서 "대조 실패"로 멈춘다. 호스트 격리 표가 VM → 호스트를 막아서이고 VM egress 고장이 아니다. VM의 egress는 위 `verify`의 커널 표 판정으로 본다.
- `install.sh`가 VM 안 `~/.kube/homelab-vm.yaml`(context `homelab-vm`, server 127.0.0.1)을 쓴다.

## 3. kubeconfig를 호스트로

운영자 확인과 4절은 호스트에서 한다. VM kubeconfig는 운영 파일과 **다른 파일**(`~/.kube/homelab-vm.yaml`)로 둔다. 운영 파일과 콜론으로 합치지 않는다. 합치면 current-context가 앞 파일의 것이 되어 `--context` 없이 부른 명령이 다른 클러스터로 간다(B.8 E2). VM 블록은 모두 첫 두 줄에서 `KUBECONFIG`를 이 파일로 고정하고 정체성(context `homelab-vm`, 노드 `vm-node` 하나)을 본다.

```bash
bash -euo pipefail <<'EOF'
vmssh() { ssh -n -o UserKnownHostsFile="$HOME/.local/state/homelab-vm/known_hosts" -o StrictHostKeyChecking=accept-new ubuntu@192.168.122.10 "$@"; }
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
vmssh 'cat .kube/homelab-vm.yaml' >"$tmp"
# install.sh가 각인한 파일인지 본다. 다른 클러스터의 파일이면 여기서 멈춘다
test "$(KUBECONFIG="$tmp" kubectl config current-context)" = homelab-vm
# VM 안 server는 127.0.0.1이다. 호스트에서는 VM의 NAT 주소로 간다(vm.env NODE_IP, k3s TLS SAN에 있다)
KUBECONFIG="$tmp" kubectl config set-cluster homelab-vm --server=https://192.168.122.10:6443 >/dev/null
install -m 0600 "$tmp" "$HOME/.kube/homelab-vm.yaml"
export KUBECONFIG="$HOME/.kube/homelab-vm.yaml"
host/verify.sh --cluster vm --identity
EOF
```

## 4. Argo CD와 root (호스트)

**봇 토큰을 먼저 본다.** 2절의 원장 디스크가 있으면 VM에서도 봇 파드가 뜬다. root를 적용하기 전에 `homelab-dev`/`dev`의 봇 Discord 토큰이 시험용 앱의 것인지(운영 앱의 토큰이 아닌지) 관리자가 확인한다. 운영 토큰이면 같은 앱의 Gateway 연결이 둘이 되어 시험 클러스터 봇이 운영 채널에 답한다(올리브 D-228). 확인은 이름·앱 ID로 하고 토큰 값은 출력하지 않는다. 시험용 토큰이 아직 없으면 봇 키를 비워 두고, 봇 파드가 비밀을 못 받아 멈춘 상태를 받아들인다.

호스트 작업 사본이 main과 같은지 bootstrap.md 0.0의 두 번째 블록으로 본 뒤, 같은 셸에서 대상을 VM으로 고정한다.

```bash
export KUBECONFIG=~/.kube/homelab-vm.yaml && host/verify.sh --cluster vm --identity
```

그 셸에서 [bootstrap.md](bootstrap.md) 2.1 → 2.2(vm 분기 1~4단계)를 한다. vm 분기의 블록은 스스로 대상을 다시 고정한다. DB 복구를 시험할 때는 2.2 vm 분기 3단계 전에 [restore.md](restore.md) 3절의 VM 복구 PR이 main에 병합돼 있어야 한다. 복구 없이 `initdb`로 먼저 뜬 `pg`는 나중에 복구로 바뀌지 않기 때문이다. DB 복구가 없는 시험(예: 올리브 T1, D-133)은 그 PR 없이 3단계를 건너뛰고 4단계로 root를 적용한다.

## 5. 확인

- VM 안(`vmssh`)에서 bootstrap.md 3절 블록을 `<이름>` = `vm`, `<KUBE_CONTEXT>` = `homelab-vm`으로 돌린다. `host/preflight.sh`가 VM 호스트를 보므로 호스트에서 돌리지 않는다.
- 공개 경로·시험 터널(설계 E8 VM 격리 5번)과 DB 복구를 시험할 때의 복구 확인(restore.md 3절)은 호스트에서 `KUBECONFIG=~/.kube/homelab-vm.yaml`로 한다. port-forward도 호스트의 127.0.0.1에 열린다.
- **원장 PV 바인딩은 호스트에서 본다.** root가 `bot-slot`과 `homelab-bot-data`를 동기화한 뒤, VM 원장 PV가 vm.env 값(노드 `NODE_NAME`, 경로 `BULK_MOUNT` 아래 원장)으로 원장 PVC에 묶였는지 본다. PVC는 `volumeName`으로 미리 묶이므로 봇 파드가 뜨기 전에도 Bound다. 그래서 이 확인은 값의 짝까지만 보고, 실제 디스크는 2절의 마운트 대조가 본다.

```bash
bash -euo pipefail <<'EOF'
export KUBECONFIG="$HOME/.kube/homelab-vm.yaml"
host/verify.sh --cluster vm --identity
node="$(. host/clusters/vm.env && echo "$NODE_NAME")"
path="$(. host/clusters/vm.env && echo "$BULK_MOUNT")/homelab-bot/deletion-ledger"
pv="$(kubectl get pv homelab-bot-deletion-ledger -o jsonpath='{.status.phase} {.spec.claimRef.namespace}/{.spec.claimRef.name} {.spec.local.path} {.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}')"
[ "$pv" = "Bound app-homelab-bot/deletion-ledger ${path} ${node}" ] || { echo "원장 PV가 기대와 다르다: ${pv}"; exit 1; }
pvc="$(kubectl -n app-homelab-bot get pvc deletion-ledger -o jsonpath='{.status.phase} {.spec.volumeName}')"
[ "$pvc" = "Bound homelab-bot-deletion-ledger" ] || { echo "원장 PVC가 기대와 다르다: ${pvc}"; exit 1; }
echo "원장 PV·PVC 바인딩 통과"
EOF
```

- **원문 PV 둘도 같은 방식으로 본다.** bot-slot이 만든 PVC `front-raw`·`front-raw-copy`가 각자의 PV(`homelab-bot-front-raw` → 주 폴더, `homelab-bot-front-raw-copy` → 사본 폴더)에 묶였는지다. 실제 폴더는 2절 대조가 본다.

```bash
bash -euo pipefail <<'EOF'
export KUBECONFIG="$HOME/.kube/homelab-vm.yaml"
host/verify.sh --cluster vm --identity
node="$(. host/clusters/vm.env && echo "$NODE_NAME")"
primary="$(. host/clusters/vm.env && echo "$FRONT_RAW_HOST_DIR")"
copy="$(. host/clusters/vm.env && echo "$BULK_MOUNT")/homelab-bot/front-raw-copy"
for pair in "front-raw ${primary}" "front-raw-copy ${copy}"; do
  set -- $pair
  pv="$(kubectl get pv "homelab-bot-$1" -o jsonpath='{.status.phase} {.spec.claimRef.namespace}/{.spec.claimRef.name} {.spec.local.path} {.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}')"
  [ "$pv" = "Bound app-homelab-bot/$1 $2 ${node}" ] || { echo "원문 PV homelab-bot-$1이 기대와 다르다: ${pv}"; exit 1; }
  pvc="$(kubectl -n app-homelab-bot get pvc "$1" -o jsonpath='{.status.phase} {.spec.volumeName}')"
  [ "$pvc" = "Bound homelab-bot-$1" ] || { echo "원문 PVC $1이 기대와 다르다: ${pvc}"; exit 1; }
done
echo "원문 PV·PVC 바인딩 통과"
EOF
```

- **원문 정리 확인(`purgeImage`를 넣은 뒤).** 만료 표본을 두 폴더에 두고 지워지는 것을 본다. "지운 0건·남은 0건"만으로는 고장 난 정리기도 통과하므로 근거로 쓰지 않는다. 표본은 봇 보관소의 머리 꼴(`{"v":1,"id":…,"receivedAt":…,"expiresAt":receivedAt+168시간,"sha256":…,"size":…}` 한 줄 + 원문 바이트, 이름은 UUIDv4, 봇 uid 0600)을 바이트까지 따른다. 머리가 틀리면 정리는 깨진 파일로 보고 유예 없이 지워 만료 판정을 시험하지 못한다.

  1. **봇이 보관소를 열지 않는 상태에서 지운다.** 실제 현관이 꺼진 VM은 봇 파드에 원문 볼륨이 붙지 않아 이 상태다. 현관을 켠 뒤라면 봇을 멈춘 동안(`values-vm.yaml` `cluster.restore.suspendedApps`에 `homelab-bot`, restore.md 3절) 한다. VM 안(`vmssh`, 작업 사본)에서 표본을 만들고 출력된 ID를 적어 둔다.

```bash
sudo bash -euo pipefail <<'EOF'
. host/clusters/vm.env
primary="$FRONT_RAW_HOST_DIR"
copy="$BULK_MOUNT/homelab-bot/front-raw-copy"
# 커널이 주는 UUID는 판 4다. 받은 때를 169시간 전으로 두어 이미 만료된 원문을 흉내 낸다(보존 168시간).
id="$(cat /proc/sys/kernel/random/uuid)"
received=$(( ($(date +%s) - 169 * 3600) * 1000 ))
body="front-raw purge sample"
sha="$(printf '%s' "$body" | sha256sum | cut -d' ' -f1)"
head="$(printf '{"v":1,"id":"%s","receivedAt":%d,"expiresAt":%d,"sha256":"%s","size":%d}' "$id" "$received" "$((received + 604800000))" "$sha" "${#body}")"
for dir in "$primary" "$copy"; do
  # 봇 uid로 써야 소유자가 맞는다. umask 077이라 0600이다
  setpriv --reuid=65532 --regid=65532 --clear-groups sh -c 'umask 077; printf "%s\n%s" "$1" "$2" > "$3/$4"' sh "$head" "$body" "$dir" "$id"
done
echo "표본 ${id}"
EOF
```

  2. 호스트에서 정리를 손으로 한 번 돌리고 기록을 본다. 기대는 `"outcome":"completed"`, `"complete":true`, `purged`가 두 폴더의 표본 수(2)다. 매시 17분 정기 실행과 겹치면 한쪽이 `skipped`로 끝나니 매시 10~25분은 피한다.

```bash
bash -euo pipefail <<'EOF'
export KUBECONFIG="$HOME/.kube/homelab-vm.yaml"
host/verify.sh --cluster vm --identity
job="front-raw-purge-check-$(date +%s)"
kubectl -n app-homelab-bot create job "$job" --from=cronjob/front-raw-purge
# 실패한 Job은 Complete가 되지 않아 wait가 시간 초과로 끝난다. 그때도 상태와 기록 줄을 찍고 멈춘다
kubectl -n app-homelab-bot wait --for=condition=complete --timeout=300s "job/$job" || true
conditions="$(kubectl -n app-homelab-bot get job "$job" -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type}{" "}{end}')"
echo "Job 상태: ${conditions:-없음}"
kubectl -n app-homelab-bot logs "job/$job" | grep -F front_raw_purge_job || echo "기록 줄이 없다"
case " $conditions " in *" Complete "*) ;; *) echo "정리 Job이 Complete가 아니다"; exit 1 ;; esac
EOF
```

  3. VM 안에서 두 폴더 모두에서 표본이 사라졌는지 본다(첫 인자는 1단계 출력의 ID). 하나라도 남으면 정리가 완료를 알린 채 지우지 못한 것이라 `purgeImage`를 비우고 원인을 본다.

```bash
sudo bash -euo pipefail -s -- "1단계-ID" <<'EOF'
. host/clusters/vm.env
for dir in "$FRONT_RAW_HOST_DIR" "$BULK_MOUNT/homelab-bot/front-raw-copy"; do
  [ ! -e "$dir/$1" ] || { echo "표본이 남았다: $dir"; exit 1; }
done
echo "표본이 두 폴더에서 지워졌다"
EOF
```

  4. **두 파드 사이 폴더 잠금 실측**(실제 현관을 켠 뒤). 봇 파드가 원문 볼륨을 붙이고 Ready가 된 뒤 2분 넘게 기다려(봇 접수대가 보관소를 연다) 2단계를 다시 돌린다. 기대는 `"outcome":"skipped"`, `"reason":"in_use"`다. 봇 파드와 정리 파드는 마운트 네임스페이스가 달라도 같은 노드·같은 디렉터리라 flock이 서로를 막아야 한다. 여기서 `completed`가 나오면 잠금이 파드 사이에 통하지 않는 것이다. 바로 `purgeImage`를 비운다(두 프로세스가 같은 폴더를 함께 열면 보관소가 하한과 쓰는 중인 임시 파일을 지켜 주지 못한다).
  5. **지표 이름 실측.** 경보 식의 kube-state-metrics CronJob 지표는 운영에 CronJob이 없어 상류 문서(v2.21.0)로만 맞췄다. 호스트에서 `kubectl -n observability port-forward svc/vmsingle 8428:8428`을 띄운 채 `curl -fsS 'http://127.0.0.1:8428/api/v1/query' --data-urlencode 'query=kube_cronjob_status_last_successful_time{cronjob="front-raw-purge"}'`와 `query=kube_job_owner{owner_name="front-raw-purge"}`가 `namespace`·`cronjob`(Job은 `job_name`·`owner_kind`) 라벨로 나오는지 본다. 없으면 두 경보가 조용하다.
  6. **되돌릴 때 순서.** 봇을 두 폴더 잠금 이전 digest로 되돌릴 때는 `purgeImage` 줄을 먼저 비우는 PR을 내고, CronJob이 prune된 것(`kubectl -n app-homelab-bot get cronjob front-raw-purge`가 NotFound)을 본 뒤 봇을 되돌린다. 정리 작업만 끌 때도 같은 줄을 비운다. PV·PVC·원문은 남는다(`Prune=false,Delete=false`).

### 5.1 주 폴더를 잃은 날 한 바퀴 (현관 원문, sudo)

**[restore.md](restore.md) 5.1 A의 차례가 실제로 되는지 시험 클러스터에서 한 번 본다. 아직 해 본 적이 없다.** 주 폴더는 지우지 않고 옆으로 옮긴다. [사람 sudo]는 VM 안(`vmssh`, 작업 사본의 저장소 루트)에서 관리자가 친다. 정리 작업이 도는 매시 17분 앞뒤 5분은 피한다.

1. **말 하나를 보낸다 [쓰기].** 시험 대화 채널에 보내고 올리브의 답을 받는다. 6번까지 그 채널에 다른 말을 보내지 않는다.
2. **봇을 멈춘다 [쓰기].** restore.md 5.1 A의 1~2번을 한다. PR은 `values-vm.yaml`의 `cluster.restore.suspendedApps: [homelab-bot]` 하나다.
3. **주 폴더를 옆으로 옮긴다 [사람 sudo] [쓰기].**

   ```bash
   sudo bash -euo pipefail <<'EOF'
   . host/clusters/vm.env
   [ ! -e "$FRONT_RAW_HOST_DIR.moved" ] || { echo "멈춤: 앞서 옮긴 폴더가 남아 있다" >&2; exit 1; }
   mv -T -- "$FRONT_RAW_HOST_DIR" "$FRONT_RAW_HOST_DIR.moved"
   echo "옮김: $FRONT_RAW_HOST_DIR.moved"
   EOF
   ```

4. **되살린다.** restore.md 5.1 A의 3~6번을 `vm`으로 한다. 볼 것은 복사 블록의 "대조 어긋남 0개"와 `front_raw_ready`의 `"ready":true`다.
5. **같은 채널에 새 말 하나를 보낸다 [쓰기].** 1번에서 120시간 안이어야 한다(`frontHistory`가 앞말을 붙이는 범위).
6. **앞말이 붙었는지 본다 [읽기].** 마지막 줄이 `"result":"attached"`이고 `"pairs"`가 1 이상이면 통과다. 새 말보다 앞선 원문은 모두 복사로 돌아온 것이다. 0이거나 줄이 없으면 실패로 적고 7번을 하지 않는다.

   ```bash
   ( set -euo pipefail
     export KUBECONFIG=~/.kube/homelab-vm.yaml
     host/verify.sh --cluster vm --identity
     logs="$(kubectl -n app-homelab-bot logs deploy/homelab-bot)"
     grep -F '"event":"front_history"' <<<"$logs" | tail -n 3 )
   ```

7. **옮긴 폴더를 지운다(파괴 명령, 사람) [사람 sudo].** 원문이 들어 있고 봇은 이 폴더를 정리하지 않는다. 남겨 두면 168시간이 지나도 원문이 남는다.

   ```bash
   sudo rm -rf -- /var/lib/homelab-bot/front-raw.moved
   ```

- **그만두고 되돌릴 때:** 봇이 멈춰 있는 동안(4번의 재개 PR 전)만 한다. 새로 생긴 주 폴더가 있으면 `front-raw.new`로 옮기고, `front-raw.moved`를 `front-raw`로 되돌린 뒤 `suspendedApps`를 비우는 PR을 병합한다. `front-raw.new`도 7번처럼 사람이 지운다. 봇을 다시 켠 뒤에는 되돌리지 않는다. 그 뒤에 받은 말이 옛 폴더에는 없다. 봇을 멈추고 restore.md 5.1 A의 4번을 다시 돌린다.
- **새 주 폴더를 만든 뒤(restore.md 5.1 A의 3번)에는 멈춘 채 두어도 된다.** 그 전에는 정리 작업도 폴더를 붙이지 못해 사본의 만료된 원문이 지워지지 않는다. 멈춘 동안 봇만 답하지 않고, 만료된 원문은 정리 작업(`front-raw-purge`)이 `front-raw`와 사본에서 지운다. 옮긴 폴더는 지우지 않는다.
- **한계:** 두 디스크가 같은 호스트 디스크의 파일이라 진짜 디스크 고장은 아니다. 앞말은 파일이 있는지만 보므로 내용이 같은지는 복사 블록의 대조가 받친다. DB까지 되돌리는 B는 이 바퀴로 보지 않는다.

## 6. 지우기 (호스트, sudo)

VM 밖 자원은 설계 E8 "되돌리는 방법"을 따른다. 이 절은 호스트에 남는 것을 0으로 만든다. VM 밖 정리는 이 순서로 한다(2026-10-29 U40):

1. Tailscale: VM operator OAuth client는 콘솔에 삭제가 없고 **Revoke**만 있다. Revoke해도 기기는 남으므로 `vm-*` 기기(VM operator·프록시)를 따로 **Remove**한다. VM을 먼저 지우면 VM operator가 기기를 정리하지 못하므로 콘솔에서 지운다.
2. R2: VM 전용 버킷을 비우고 지운 뒤, 그 버킷 토큰을 폐기한다. DB 복구를 시험했으면 운영 버킷 읽기 전용 토큰도 폐기한다.
3. Cloudflare: 시험 터널을 지운다.
4. Infisical: `eso-homelab-dev` client secret을 폐기하고, `homelab-dev`/`dev`의 외부 자격 키(VM 버킷·터널·operator OAuth·알림 수신자)를 지운다. 생성 시험 값(bcrypt 해시, 시험 키 등)은 남겨도 된다.
5. U40 시험이면 암호화 내보내기 파일과 암호문구를 지운다([restore.md](restore.md) 3.1).
6. DB 복구를 시험했으면 values-vm 복구 원본은 정리 PR로 지운다(restore.md 3절 7단계). DB 복구가 없는 시험(예: 올리브 T1, D-133)에는 지울 복구 원본이 없다.

지운 뒤 각 콘솔(Tailscale OAuth client·기기, R2 버킷·토큰, Cloudflare 터널, Infisical client secret·키)의 목록을 다시 읽어 시험 자격이 남지 않았는지 본다. 2026-10-30 U40 정리 기록에 폐기로 적힌 R2 토큰 둘이 2026-11-29까지 Active로 남아 있었다.

VM 준비 자산 중 Infisical 밖 값(ESO client secret, 운영 버킷 읽기 전용 토큰, VM 콘솔 비밀번호, 내보내기 암호문구)은 비밀번호 관리자에 둔다. 암호화된 메모도 되고, 시험 뒤 지운다.

DB 복구를 시험한 VM은 운영 DB 사본을 담고 있다. 지운 뒤에는 되돌릴 수 없다. 남길 증거(결과표, 로그)를 먼저 옮긴다.

VM 안의 파드 egress 표(2절)는 VM과 함께 사라진다. 호스트에서 `--egress-off`를 돌리지 않는다(운영 표가 지워진다, 2절).

원장 디스크 파일 `homelab-vm-bulk.qcow2`도 아래 6.1에서 VM 디스크와 함께 지운다. 시험 원장이 그 안에 있고, 지우면 되돌릴 수 없다. 다음 VM은 1.3에서 빈 디스크로 새로 시작한다. 운영 SSD와 운영 원장은 이 절차가 건드리지 않는다.

### 6.1 VM·디스크·네트워크

```bash
bash -euo pipefail <<'EOF'
if sudo virsh dominfo homelab-vm >/dev/null 2>&1; then
  if [ "$(sudo virsh domstate homelab-vm)" != "shut off" ]; then sudo virsh destroy homelab-vm; fi
  sudo virsh undefine homelab-vm
fi
sudo rm -f /var/lib/libvirt/images/homelab-vm.qcow2 /var/lib/libvirt/images/homelab-vm-bulk.qcow2 /var/lib/libvirt/images/homelab-vm-seed.iso
if info="$(sudo virsh net-info homelab-vm 2>/dev/null)"; then
  if grep -Eq '^Active:[[:space:]]+yes' <<<"$info"; then sudo virsh net-destroy homelab-vm; fi
  sudo virsh net-undefine homelab-vm
fi
# 격리 표는 VM이 없어진 뒤에 내린다(먼저 내리면 그사이 VM이 호스트·LAN·tailnet에 닿는다)
if sudo nft list table inet homelab_vm >/dev/null 2>&1; then sudo nft delete table inet homelab_vm; fi
rm -f "$HOME/.kube/homelab-vm.yaml"
EOF
```

### 6.2 패키지와 libvirt 잔여

1.1이 기록한 목록만 지운다. 그사이 다른 패키지가 이 목록에 기대게 됐으면 그것까지 지워지므로 먼저 흉내로 보고 멈춘다. libvirt 경로는 1.1이 "시험 전에 libvirt가 없었다"를 확인했으므로 이 시험이 만든 것뿐이다. `/etc/apparmor.d/libvirt`도 같다: libvirt의 `virt-aa-helper`가 VM마다 만든 AppArmor 프로필(`libvirt-<uuid>`)은 패키지 파일이 아니라 purge가 남긴다(2026-10-29 U40 정리 때 2026-10-28 T13 VM의 것까지 남아 있었다).

```bash
bash -euo pipefail <<'EOF'
state="$HOME/.local/state/homelab-vm"
grep -qx libvirt-daemon-system "$state/packages-new"
mapfile -t new <"$state/packages-new"
sim="$(LC_ALL=C apt-get -s purge "${new[@]}" | awk '$1 == "Purg" { print $2 }' | LC_ALL=C sort)"
if [ "$sim" != "$(LC_ALL=C sort "$state/packages-new")" ]; then
  diff <(LC_ALL=C sort "$state/packages-new") <(printf '%s\n' "$sim") || true
  echo "목록과 다른 패키지가 지워진다. 멈춘다"; exit 1
fi
sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get purge -y "${new[@]}"
sudo rm -rf /etc/libvirt /var/lib/libvirt /var/log/libvirt /var/cache/libvirt
# VM별 AppArmor 프로필: 커널에 올라간 것을 먼저 내리고 폴더를 지운다(purge가 남긴다).
# 목록을 따로 읽어 읽기 실패는 set -e로 멈춘다. 이름 고르기는 awk라 "없음"도 0이다.
# grep에 || true를 붙이면 일치 없음(1)과 함께 읽기 오류(2)까지 삼켜 확인 없이 폴더를 지운다
sudo bash -euo pipefail <<'B'
profiles="$(cat /sys/kernel/security/apparmor/profiles)"
awk '$1 ~ /^libvirt-[0-9a-f-]+$/ { print $1 }' <<<"$profiles" | sort -u | while read -r p; do
  printf '%s' "$p" > /sys/kernel/security/apparmor/.remove
done
rm -rf /etc/apparmor.d/libvirt
B
# libvirt nft 테이블은 실행 중 상태라 패키지를 지워도 재부팅 전까지 남을 수 있다. libvirt 것만 지운다
sudo nft list tables | awk '$3 ~ /^libvirt/ { print $2, $3 }' | while read -r fam name; do
  sudo nft delete table "$fam" "$name"
done
EOF
```

### 6.3 남은 것 0 확인

```bash
bash -euo pipefail <<'EOF'
state="$HOME/.local/state/homelab-vm"
left=0
while IFS= read -r p; do
  s="$(dpkg-query -W -f='${db:Status-Abbrev}' "$p" 2>/dev/null || true)"
  if [ -n "$s" ] && [ "${s:1:1}" != n ]; then echo "패키지가 남았다: ${p} (${s})"; left=1; fi
done <"$state/packages-new"
for d in /etc/libvirt /var/lib/libvirt /var/log/libvirt /var/cache/libvirt /etc/apparmor.d/libvirt; do
  if sudo test -e "$d"; then echo "경로가 남았다: ${d}"; left=1; fi
done
# 커널에 올라간 libvirt VM별 AppArmor 프로필. 목록은 root만 읽을 수 있어 sudo로 읽는다.
# 읽기를 if 밖에서 해야 읽기 실패가 "없음"으로 바뀌지 않고 set -e로 멈춘다(상태 폴더도 남는다)
aa="$(sudo cat /sys/kernel/security/apparmor/profiles)"
if grep -q '^libvirt-' <<<"$aa"; then echo "libvirt AppArmor 프로필이 커널에 남았다"; left=1; fi
for b in virbr-hlvm virbr0; do
  if ip link show "$b" >/dev/null 2>&1; then echo "브리지가 남았다: ${b}"; left=1; fi
done
# 출력을 먼저 받는다. grep -q가 일찍 끝나면 쓰는 쪽이 SIGPIPE로 죽고 pipefail이 "없음"으로 읽는다
tables="$(sudo nft list tables)"
if grep -q libvirt <<<"$tables"; then echo "libvirt nft 테이블이 남았다"; left=1; fi
if grep -qx 'table inet homelab_vm' <<<"$tables"; then echo "격리 표 inet homelab_vm이 남았다"; left=1; fi
if grep -q LIBVIRT <<<"$(sudo iptables-save)"; then echo "libvirt iptables 체인이 남았다(재부팅하면 사라진다)"; left=1; fi
if [ -e "$HOME/.kube/homelab-vm.yaml" ]; then echo "VM kubeconfig가 남았다"; left=1; fi
test "$left" -eq 0
rm -rf "$state"
echo "남은 것 0"
EOF
```

패키지가 만든 시스템 계정(`libvirt-qemu`, `libvirt-dnsmasq` 등)은 Debian 정책상 purge해도 남는다. 로그인 셸이 없고 파일을 갖지 않아 그대로 둔다.
