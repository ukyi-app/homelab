#!/usr/bin/env bash
# 호스트 설정 적용과 k3s 설치. 사람이 sudo로 한 단계씩 실행한다(C.3.2 2·3번).
#
# 사용:
#   sudo host/install.sh --cluster <이름> --host-config
#   sudo host/install.sh --cluster <이름> --egress
#   sudo host/install.sh --cluster <이름> --k3s
#   sudo host/install.sh --cluster <이름> --egress-off   (되돌리기: 파드 egress·LAN 입력 규칙을 끄고 지운다)
#   sudo host/install.sh --cluster <이름> --bulk-ssd     (삭제 원장 SSD 마운트와 원장 첫 초기화. 값이 빈 클러스터는 건너뜀)
#   sudo host/install.sh --cluster <이름> --front-raw    (현관 원문 주 폴더·사본 폴더와 표식 첫 초기화. --bulk-ssd 뒤. 값이 빈 클러스터는 건너뜀)
#   sudo host/install.sh --cluster <이름> --sandbox-profiles   (봇 작업 레인 worker와 node-exporter의 Localhost 프로필, containerd 기본 프로필의 덮개)
#   sudo host/install.sh --cluster <이름> --task-state-volume  (봇 작업 레인의 2GiB 고정 크기 볼륨. 있는 이미지는 다시 포맷하지 않음)
#   sudo host/install.sh --cluster <이름> --tls-monitor  (tailnet TLS 인증서 감시 타이머. tailnet에 들지 않는 클러스터는 디렉터리만)
#   sudo host/install.sh --cluster <이름> --disk-monitor (큰 폴더 묶음의 크기를 6시간마다 재는 타이머. 첫 측정이 끝날 때까지 기다린다)
#   sudo host/install.sh --cluster <이름> --watchdog     (하드웨어 감시 장치를 PID1이 열게 한다. 감시 장치가 없는 클러스터는 건너뜀)
#   sudo host/install.sh --cluster <이름> --keep-ip      (연결이 끊겨도 노드 IP를 지우지 않고 예비 기본 경로를 두는 networkd 설정)
#
# 순서가 계약이다: preflight --before -> install --host-config -> preflight --after
#   -> install --egress -> install --sandbox-profiles -> install --task-state-volume -> install --tls-monitor -> install --disk-monitor -> install --watchdog -> install --keep-ip -> install --k3s -> verify. sudo 단계를 한 파이프라인이나 다른 스크립트로 잇지 않는다.
#   --task-state-volume을 --k3s보다 먼저 두는 까닭은 --sandbox-profiles와 같다. 이 볼륨을 쓰는 파드는 없으면 뜨지 않는다. 이미 도는 클러스터에는
#   따로 실행해도 된다(k3s를 다시 시작하지 않는다). k3s-uninstall.sh는 /var/lib/taskstate를 지우지 않아 k3s를 다시 깔아도 볼륨이 남는다.
#   --sandbox-profiles를 --k3s보다 먼저 두는 까닭: 이 프로필을 참조하는 파드는 프로필이 없으면 뜨지 않고, k3s가 서면 곧 Argo CD가
#   main을 적용한다. 이미 도는 클러스터에는 따로 실행해도 된다(k3s를 다시 시작하지 않는다). k3s-uninstall.sh가 /var/lib/kubelet을
#   지우므로 k3s를 다시 깔기 전에 이 단계도 다시 돈다. --host-config에 넣지 않은 까닭: 그 단계는 링크를 재구성한다.
#   sudo는 비밀번호를 묻는 대화형 단계이고, 사람이 단계마다 결과를 보고 넘어간다.
#   --egress를 --k3s보다 먼저 두는 까닭: 첫 파드부터 규칙 아래서 뜬다. 이미 도는 클러스터에는 --egress만
#   따로 실행해도 된다(k3s를 다시 시작하지 않는다). --host-config에 넣지 않은 까닭: 그 단계는 networkd를
#   재구성해 링크가 끊길 수 있고 끄는 짝이 없다. egress는 켜고 끄는 한 쌍이 되돌리기 한 명령이어야 한다.
#   --bulk-ssd는 k3s와 순서가 묶이지 않는다. bootstrap.md는 --k3s 뒤에 둔다: SSD가 없어 여기서 멈춰도 플랫폼은
#   이미 떠 있고 봇만 열리지 않는다. 봇 원장 PV를 쓰기 전에는 한 번 끝나 있어야 한다.
#   --host-config에 넣지 않은 까닭: 그 단계는 resolved·journald를 재시작하고 링크를 재구성한다. 마운트만
#   다시 볼 때 그것까지 치르지 않는다.
#   --front-raw는 --bulk-ssd 뒤에 돈다. 사본 폴더가 SSD 위라 마운트 대조가 먼저 끝나 있어야 하고, 이 단계는 마운트를 바꾸지 않는다.
#   봇 파드에 두 폴더가 붙기(실제 현관을 켜는 PR) 전에 한 번 끝나 있어야 한다. 없으면 봇 파드가 마운트에서 멈춘다.
# 각 모드는 확인을 모두 먼저 하고, 하나라도 실패하면 아무것도 바꾸지 않고 멈춘다.
# 실패를 파이프나 || true로 삼키지 않는다. 삼키면 실패한 helm도 성공으로 찍힌다(L21).
#
# 다시 실행해도 된다. --host-config는 같은 파일을 다시 쓰고, --k3s는 같은 config로 다시 설치한다.
# k3s 업그레이드는 host/versions.env의 INSTALL_K3S_VERSION을 올린 뒤 --k3s를 다시 실행한다[S51].
set -euo pipefail
# shellcheck source=lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

K3S_ETC=/etc/rancher/k3s
K3S_CONFIG="${K3S_ETC}/config.yaml"
K3S_SERVER_DIR=/var/lib/rancher/k3s/server
K3S_MANIFESTS="${K3S_SERVER_DIR}/manifests"
K3S_BIN=/usr/local/bin/k3s
# config를 바꾸기 전 사본을 둔다. 저장소 밖, root만 읽는다(MagicDNS 이름이 들어 있다).
K3S_BACKUP_DIR=/var/lib/homelab/backup
K3S_BACKUP=""
NET_WAIT_MAX=30
RESTART_WAIT_MAX=180
NET_CHECK_MAX=60
SAN_WAIT_MAX=60
PODCIDR_WAIT_MAX=120
# --k3s 실행 전 상태: 이미 설치된 k3s(config와 바이너리)인지, 그 버전이 핀과 다르면 그 버전, tls-san이 바뀌는지.
K3S_INSTALLED=false
K3S_OLD_VERSION=""
TLS_SAN_CHANGED=false
TMPD=""
TARGETS=""
NET_DROPINS=""
ADDR_MONITOR_PID=""
KUBECONFIG_OUT=""

usage() { die "사용: sudo host/install.sh --cluster <이름> --host-config|--egress|--k3s|--egress-off|--bulk-ssd|--front-raw|--sandbox-profiles|--task-state-volume|--tls-monitor|--disk-monitor|--watchdog|--keep-ip"; }
cleanup() {
  [ -z "$ADDR_MONITOR_PID" ] || kill "$ADDR_MONITOR_PID" 2>/dev/null || true
  [ -z "$TMPD" ] || rm -rf "$TMPD"
}
trap cleanup EXIT

# ------------------------------------------------------------------------ --host-config

# resolved drop-in의 DNS= 줄은 정확히 하나이고 NODE_UPSTREAM_DNS와 같아야 한다. 같은 키를 두 번
# 적으면 덮어쓰지 않고 이어 붙어 앞줄이 1순위가 된다(노드 → 공유기 → AdGuard 교착과 같은 종류).
check_dns_dropin() {
  local f="$HOST_DIR/etc/systemd/resolved.conf.d/10-k3s-node.conf" lines
  [ -f "$f" ] || die "resolved drop-in이 없다: ${f}"
  lines="$(grep -E '^[[:space:]]*DNS[[:space:]]*=' "$f" || true)"
  [ "$lines" = "DNS=${NODE_UPSTREAM_DNS}" ] \
    || die "resolved drop-in의 DNS= 줄이 versions.env NODE_UPSTREAM_DNS(${NODE_UPSTREAM_DNS})와 다르거나 하나가 아니다: ${lines:-없음}"
}

# sshd_config.d는 키마다 먼저 읽힌 값이 이긴다. 우리 파일보다 사전순으로 앞선 .conf가 있으면
# 하드닝이 조용히 진다.
check_sshd_order() {
  local ours o c sorted earlier=""
  ours="$(awk -F '\t' '$2 ~ /^\/etc\/ssh\/sshd_config\.d\// { print $2 }' <<<"$TARGETS")"
  [ -n "$ours" ] || return 0
  for c in /etc/ssh/sshd_config.d/*.conf; do
    [ -e "$c" ] || continue
    if grep -qxF -- "$c" <<<"$ours"; then continue; fi
    while IFS= read -r o; do
      # 로케일 정렬은 -와 숫자 순서가 다를 수 있다. 바이트 순서로 비교한다.
      sorted="$(printf '%s\n%s\n' "$(basename "$c")" "$(basename "$o")" | LC_ALL=C sort)"
      if [ "${sorted%%$'\n'*}" = "$(basename "$c")" ]; then earlier+=" ${c}"; fi
    done <<<"$ours"
  done
  [ -z "$earlier" ] || die "sshd drop-in보다 사전순으로 앞선 파일이 있다:${earlier}. 먼저 읽힌 값이 이겨 하드닝이 무력화된다"
}

# networkd drop-in 디렉터리 이름이 링크가 실제로 쓰는 .network 파일 이름과 맞아야 한다.
# 다르면 파일을 깔아도 조용히 무효다(netplan 아닌 호스트, 인터페이스 이름 오타).
check_network_target() {
  local lf netfile want d
  lf="$(link_state_file)"
  [ -r "$lf" ] || die "링크 상태 파일 ${lf}가 없다. networkd가 ${NODE_IFACE}를 관리하지 않는다"
  netfile="$(sed -n 's/^NETWORK_FILE=//p' "$lf")"
  [ -n "$netfile" ] || die "${NODE_IFACE}에 적용된 .network 파일이 없다(${lf})"
  # 디스크에서 사라졌거나 비었으면 reload가 링크를 관리 밖으로 보내고 DHCP로 받은 주소를 지운다.
  { [ -f "$netfile" ] && [ -s "$netfile" ]; } || die "${NODE_IFACE}에 적용된 ${netfile}가 디스크에 없거나 비어 있다"
  want="$(basename "$netfile").d"
  # 목록을 먼저 받아 비었는지 본다. < <(...)로 바로 읽으면 만드는 쪽이 실패해도 반복이 0번 돌고 통과한다.
  NET_DROPINS="$(network_dropin_targets)"
  [ -n "$NET_DROPINS" ] || die "host/etc/에 networkd drop-in이 없다"
  while IFS= read -r d; do
    d="$(basename "$(dirname "$d")")"
    [ "$d" = "$want" ] || die "networkd drop-in 디렉터리(${d})가 ${NODE_IFACE}의 .network(${netfile})와 맞지 않는다"
  done <<<"$NET_DROPINS"
  grep -qxF -- "$NODE_IP" <<<"$(iface_ipv4s)" \
    || die "노드 IP ${NODE_IP}가 ${NODE_IFACE}에 없다. preflight --before부터 다시 본다"
}

# if 조건 안에서 불리므로 set -e가 꺼진다. 실패는 모두 직접 1로 돌려준다(그러면 reconfigure한다).
dropins_loaded() {
  local loaded p
  [ -n "$NET_DROPINS" ] || return 1
  loaded="$(loaded_dropins)" || return 1
  while IFS= read -r p; do
    grep -qxF -- "$p" <<<"$loaded" || return 1
  done <<<"$NET_DROPINS"
}

# reconfigure 뒤 링크가 다시 섰는지 두 가지를 함께 본다. networkd 판정(configured)은 주소 없이도
# 나올 수 있고, 주소는 networkd가 아직 configuring일 때 먼저 붙을 수 있다.
net_settled() {
  local setup
  setup="$(networkctl --no-legend list "$NODE_IFACE" 2>/dev/null | awk '{ print $5 }')" || return 1
  [ "$setup" = "configured" ] || return 1
  grep -qxF -- "$NODE_IP" <<<"$(iface_ipv4s)"
}

# drop-in이 실리고 링크가 다시 설 때까지 NET_WAIT_MAX초 기다린다. 넘으면 1을 돌려준다.
wait_net() {
  local i=0
  until dropins_loaded && net_settled; do
    [ "$i" -lt "$NET_WAIT_MAX" ] || return 1
    sleep 1
    i=$((i + 1))
  done
  echo "    ${1} 뒤 ${NODE_IP} 복귀, drop-in 실림(${i}초)"
}

# fstab을 바꾸기 전 사본을 같은 디렉터리에 두고 경로를 낸다. 시각을 이름에 넣어 앞 사본을 덮지 않는다.
fstab_backup() {
  local bak
  bak="${FSTAB}.pre-host-install.$(date +%Y%m%d%H%M%S)"
  cp -p "$FSTAB" "$bak"
  printf '%s' "$bak"
}

remove_fstab_swap() {
  local bak tmp
  # 주석 줄(#/swap.img ...)은 건드리지 않게 첫 필드의 #을 거르고, 셋째 필드(type)만 본다.
  if ! awk 'NF && $1 !~ /^#/ && $3 == "swap" { f = 1 } END { exit !f }' "$FSTAB"; then
    echo "    fstab에 swap 항목 없음"
    return
  fi
  bak="$(fstab_backup)"
  tmp="$TMPD/fstab"
  awk 'NF && $1 !~ /^#/ && $3 == "swap" { next } { print }' "$FSTAB" >"$tmp"
  install -m 0644 -o root -g root "$tmp" "$FSTAB"
  echo "    fstab에서 swap 항목을 지웠다(백업 ${bak})"
}

# host_config의 [6/7]. tools/host-k3s.test.sh가 가짜 명령으로 부른다.
apply_services() {
  local dest
  # 재부팅을 요구하면 "적용했다"가 거짓이 된다. 지금 상태를 만든다.
  while IFS=$'\t' read -r _ dest; do
    case "$dest" in
      /etc/tmpfiles.d/*) systemd-tmpfiles --create "$dest" ;;
      # 이 파일만 건다. systemd-sysctl.service를 다시 시작하면 배포판 것까지 모든 sysctl.d를 다시 건다.
      # 출력(키 = 값)이 지금 건 값이다.
      /etc/sysctl.d/*) sysctl --load="$dest" | sed 's/^/    /' ;;
    esac
  done <<<"$TARGETS"
  systemctl daemon-reload
  systemctl restart systemd-resolved
  systemctl restart systemd-journald
  # 소켓 활성화(ssh.socket)면 연결마다 설정을 새로 읽으므로 이 줄은 아무 일도 하지 않는다.
  systemctl try-reload-or-restart ssh.service
}

host_config() {
  local src dest net_changed=0 i
  local -a sshd_new=()

  log "확인"
  TARGETS="$(etc_targets)"
  check_dns_dropin
  check_sshd_order
  check_network_target
  if [ "$TAILNET_JOIN" = "true" ]; then
    resolve_magicdns
  else
    assert_not_in_tailnet
  fi
  require_cmds systemctl networkctl timedatectl systemd-tmpfiles sysctl sshd swapoff

  log "[1/7] host/etc 파일 복사(0644 root:root)"
  while IFS=$'\t' read -r src dest; do
    case "$dest" in
      /etc/systemd/network/*) cmp -s "$src" "$dest" || net_changed=1 ;;
      /etc/ssh/sshd_config.d/*)
        # sshd -t가 실패하면 되돌리려고 이전 파일을 남긴다. sshd를 재시작하기 전이라 접속은 그대로다.
        i="${#sshd_new[@]}"
        if [ -e "$dest" ]; then cp -p "$dest" "$TMPD/sshd.$i"; fi
        sshd_new+=("$dest")
        ;;
    esac
    install -D -m 0644 -o root -g root "$src" "$dest"
    echo "    ${dest}"
  done <<<"$TARGETS"

  # 복사 바로 뒤에 본다. 뒤 단계가 set -e로 끝나면 EXIT trap이 백업을 지워, 검증 안 된 sshd
  # drop-in이 되돌릴 길 없이 남고 다음 재부팅 때 LAN sshd가 뜨지 않는다.
  if ! sshd -t; then
    for i in "${!sshd_new[@]}"; do
      if [ -e "$TMPD/sshd.$i" ]; then
        install -m 0644 -o root -g root "$TMPD/sshd.$i" "${sshd_new[$i]}"
      else
        rm -f "${sshd_new[$i]}"
      fi
    done
    die "sshd -t가 실패했다. 이번에 바꾼 sshd drop-in을 이전 상태로 되돌렸다. sshd는 재시작하지 않았다"
  fi

  log "[2/7] 스왑 끄기(H6)"
  swapoff -a
  remove_fstab_swap

  log "[3/7] 타임존 ${TIMEZONE}"
  # 파일로 쓰지 않는다. /etc/timezone은 Ubuntu 26.04에 없고 진실원은 /etc/localtime 심링크다.
  timedatectl set-timezone "$TIMEZONE"

  log "[4/7] Tailscale DNS 받지 않기"
  if [ "$TAILNET_JOIN" = "true" ]; then
    # tailscale의 ~. 라우팅이 노드의 모든 질의를 MagicDNS로 가져가고, 그 뒤는 tailnet 전역
    # nameserver(이 클러스터의 AdGuard)다. 이 기기에만 걸리고 tailnet 설정은 바꾸지 않는다.
    # OS를 다시 설치해 tailnet에 다시 등록했으면 이 값도 다시 걸어야 한다(H5).
    tailscale set --accept-dns=false
  else
    echo "    TAILNET_JOIN=false라 건너뛴다"
  fi

  log "[5/7] /etc/resolv.conf를 resolved의 업스트림 목록으로"
  # 스텁을 끄면 127.0.0.53 파일이 생기지 않는다. 그대로 두면 이름 해석이 통째로 죽는다.
  ln -sfn ../run/systemd/resolve/resolv.conf /etc/resolv.conf

  log "[6/7] 서비스 반영"
  apply_services

  log "[7/7] networkd drop-in 적용(${NODE_IFACE})"
  # systemd 259의 reload는 내용이 바뀐 .network(drop-in 포함)를 쓰는 링크를 스스로 재구성한다.
  # 그 뒤 reconfigure를 또 부르면 운영 Wi-Fi 링크가 두 번 끊긴다. 그래서 reload 뒤 drop-in이 실리고
  # 링크가 다시 설 때까지 기다리고, 상한까지 안 실렸을 때만 reconfigure한다. 재구성 동안 DHCP를
  # 다시 받아 NODE_IP가 약 2초 사라지므로, 다음 단계가 그 틈을 밟지 않게 복귀를 기다린 뒤 끝낸다.
  networkctl reload
  if [ "$net_changed" -eq 0 ] && dropins_loaded && net_settled; then
    echo "    drop-in이 이미 같은 내용으로 실려 있다. 재구성하지 않는다"
  else
    echo "    reload가 ${NODE_IFACE}를 재구성한다: ${NODE_IP}가 잠시 사라졌다 돌아온다"
    # drop-in 파일 이름이 옛 것과 같아 링크 상태 파일만으로는 새 내용이 실렸는지 가를 수 없다.
    # 재구성이 시작되기 전의 "이미 선 상태"를 복귀로 읽지 않게 잠깐 기다린 뒤 본다.
    sleep 3
    wait_net "reload" || {
      echo "    reload 뒤 drop-in이 실리지 않았다. networkctl reconfigure ${NODE_IFACE}"
      networkctl reconfigure "$NODE_IFACE"
      wait_net "reconfigure" \
        || die "${NET_WAIT_MAX}초 안에 drop-in이 실린 채 ${NODE_IP}가 ${NODE_IFACE}로 돌아오지 않았다. networkctl status ${NODE_IFACE}와 공유기 DHCP 예약을 본다"
    }
  fi

  log "호스트 설정 완료. 다음: host/preflight.sh --cluster ${CLUSTER} --after"
}

# ------------------------------------------------------------------------------ --egress

egress_on() {
  local rules js problems

  log "확인"
  require_cmds nft systemctl install sha256sum
  # 노드 IP 허용과 대역 검사가 이 값에서 온다. 다른 호스트의 값 파일로 돌리면 여기서 멈춘다.
  grep -qxF -- "$NODE_IP" <<<"$(iface_ipv4s)" \
    || die "노드 IP ${NODE_IP}가 ${NODE_IFACE}에 없다. --cluster 값이 이 호스트의 것인지 본다"
  rules="$(render_egress)"
  printf '%s\n' "$rules" >"$TMPD/egress.nft"
  # -c는 같은 트랜잭션을 커널에 검사만 시킨다. 문법·커널 지원이 틀리면 아무것도 바꾸기 전에 멈춘다.
  nft -c -f "$TMPD/egress.nft" || die "nft -c가 렌더한 규칙을 거부했다. 아무것도 바꾸지 않았다"
  echo "    렌더한 값: node ${NODE_IP}, pod ${POD_CIDR}, service ${SERVICE_CIDR}, dns ${NODE_UPSTREAM_DNS}, LAN ${NODE_IFACE} tcp ${LAN_OPEN_TCP}"

  log "[1/3] 규칙·유닛 파일 쓰기"
  install -d -m 0755 -o root -g root "$(dirname "$EGRESS_RULES")"
  install -m 0644 -o root -g root "$TMPD/egress.nft" "$EGRESS_RULES"
  install -m 0644 -o root -g root "$HOST_DIR/egress/${EGRESS_UNIT_NAME}" "$EGRESS_UNIT"
  echo "    ${EGRESS_RULES}"
  echo "    ${EGRESS_UNIT}"

  log "[2/3] ${EGRESS_UNIT_NAME} 켜기"
  systemctl daemon-reload
  systemctl enable "$EGRESS_UNIT_NAME"
  # restart를 쓰지 않는다. ExecStop이 표를 지운 뒤 다시 올려서 그 사이 규칙이 빈다.
  # 켜져 있으면 reload가 파일로 표를 통째 바꾼다(빈 순간 없음).
  if systemctl is-active --quiet "$EGRESS_UNIT_NAME"; then
    systemctl reload "$EGRESS_UNIT_NAME"
  else
    systemctl start "$EGRESS_UNIT_NAME"
  fi

  log "[3/3] 커널 규칙 확인"
  # verify.sh와 같은 판정이다: 표 해시 = 렌더, flags 없음(dormant 아님), 체인·규칙·nonpublic이 렌더와 같음.
  js="$(nft -j list table inet "$EGRESS_TABLE")" || die "커널에 table inet ${EGRESS_TABLE}가 없다"
  problems="$(egress_kernel_problems <<<"$js")"
  [ -z "$problems" ] \
    || die "커널의 table inet ${EGRESS_TABLE}가 렌더와 다르다. 끄기: sudo host/install.sh --cluster ${CLUSTER} --egress-off"$'\n'"${problems}"
  nft list table inet "$EGRESS_TABLE"

  log "노드 nft 규칙(파드 egress, LAN 입력) 적용 완료"
  echo "    막힌 연결: journalctl -k -g homelab-egress (분당 10건까지 기록)"
  echo "    되돌리기: sudo host/install.sh --cluster ${CLUSTER} --egress-off"
  echo "    다음: k3s가 없으면 --k3s, 이미 돌면 host/verify.sh --cluster ${CLUSTER} (sudo 없이)"
}

egress_off() {
  local dir

  log "확인"
  require_cmds nft systemctl

  log "[1/2] ${EGRESS_UNIT_NAME} 끄고 지우기"
  if [ -e "$EGRESS_UNIT" ]; then
    # --now가 ExecStop으로 표를 지운다.
    systemctl disable --now "$EGRESS_UNIT_NAME"
  fi
  # 유닛이 없었거나 ExecStop이 실패했어도 표가 남지 않게 한 번 더 본다.
  if nft list table inet "$EGRESS_TABLE" >/dev/null 2>&1; then
    nft delete table inet "$EGRESS_TABLE"
  fi
  rm -f "$EGRESS_UNIT" "$EGRESS_RULES"
  dir="$(dirname "$EGRESS_RULES")"
  if [ -d "$dir" ]; then rmdir --ignore-fail-on-non-empty "$dir"; fi
  systemctl daemon-reload

  log "[2/2] 확인"
  if nft list table inet "$EGRESS_TABLE" >/dev/null 2>&1; then
    die "table inet ${EGRESS_TABLE}가 아직 있다"
  fi
  log "노드 nft 규칙(파드 egress, LAN 입력)을 껐다"
  echo "    지금은 NetworkPolicy만 남았다. 새 파드는 시작 직후 약 1초 동안 egress가 열린다(설계 B.8 E5)."
  echo "    LAN의 기기가 노드의 모든 포트(kube API 6443, kubelet 10250 등)에 다시 닿는다."
  echo "    host/verify.sh는 egress 항목에서 실패한다. 다시 켜기: sudo host/install.sh --cluster ${CLUSTER} --egress"
}

# --------------------------------------------------------------------------------- --k3s

# node-name, node-ip는 설치 때만 정할 수 있다. 이미 깔린 config와 다르면 노드가 새로 등록돼 hostPath PV의
# nodeAffinity가 깨질 수 있다. 그때는 멈추고 사람이 k3s-uninstall.sh부터 다시 한다.
#
# tls-san은 바꿀 수 있다. 바뀌면 config가 달라져 아래에서 k3s를 재시작하고, k3s v1.36.5+k3s1의 dynamiclistener
# (e4a1908ede0d)가 재시작 뒤 리스너의 첫 Accept에서 인증서에 없는 설정 SAN을 기존 SAN에 더해 다시 서명한다
# (k3s pkg/cluster/https.go:52-80, dynamiclistener listener.go:288-298, factory/gen.go:195-241).
# 새 인증서가 실제로 나가기까지는 조금 늦다(wait_serving_sans).
# 기존 SAN은 지우지 않는다(k3s가 FilterExisting을 켜지 않는다, gen.go:65-120). 그래서 config에서 뺀 이름도
# 인증서에 남는다. 지우려면 k3s-serving Secret과 dynamic-cert.json을 함께 지우고 재시작해야 한다.
check_install_time_keys() {
  # grep -E는 \t를 탭으로 읽지 않는다. 진짜 탭 문자를 넣는다.
  local new_cfg="$1" filter=$'^--(node-name|node-ip)\t' old new added removed
  [ -e "$K3S_CONFIG" ] || return 0
  old="$(config_pairs <"$K3S_CONFIG" | grep -E "$filter" || true)"
  new="$(config_pairs <<<"$new_cfg" | grep -E "$filter" || true)"
  [ "$old" = "$new" ] \
    || die "기존 ${K3S_CONFIG}와 node-name/node-ip가 다르다. 설치 뒤에는 바꿀 수 없다(노드 재등록, hostPath PV nodeAffinity). k3s-uninstall.sh와 잔여 경로 삭제 뒤 preflight --before부터 다시 한다"

  old="$(config_pairs <"$K3S_CONFIG" | awk -F '\t' '$1 == "--tls-san" { print $2 }')"
  new="$(config_pairs <<<"$new_cfg" | awk -F '\t' '$1 == "--tls-san" { print $2 }')"
  added="$(comm -13 <(printf '%s\n' "$old" | sed '/^$/d' | LC_ALL=C sort -u) <(printf '%s\n' "$new" | sed '/^$/d' | LC_ALL=C sort -u))"
  removed="$(comm -23 <(printf '%s\n' "$old" | sed '/^$/d' | LC_ALL=C sort -u) <(printf '%s\n' "$new" | sed '/^$/d' | LC_ALL=C sort -u))"
  [ -n "$added" ] || [ -n "$removed" ] || return 0
  TLS_SAN_CHANGED=true
  echo "    tls-san이 바뀐다. config가 달라져 k3s를 재시작하고, 재시작 뒤 더한 이름이 서빙 인증서에 들어간다:"
  # 옛 MagicDNS 전체 이름은 mask가 모른다(지금 이름만 안다). tailnet 이름이 출력에 남지 않게 따로 가린다.
  { sed -e '/^$/d' -e 's/^/      + /' <<<"$added"; sed -e '/^$/d' -e 's/^/      - /' <<<"$removed"; } \
    | sed -E 's/\.[a-z0-9-]+\.ts\.net$/.<tailnet>.ts.net/'
  if [ -n "$removed" ]; then
    echo "    뺀 이름은 인증서에 남는다(k3s는 서빙 인증서의 SAN을 지우지 않는다). 남아도 서버 CA 키 없이는 그 이름으로 흉내 낼 수 없다"
  fi
}

write_user_kubeconfig() {
  local user home group dest tmp before after
  # sudo로 실행했으면 그 사람의 홈에 쓴다. 저장소 안에는 쓰지 않는다(공개 저장소, cluster-admin 자격).
  user="${SUDO_USER:-root}"
  home="$(getent passwd "$user" | cut -d: -f6)" || die "사용자 ${user}를 찾지 못했다"
  group="$(id -gn "$user")" || die "사용자 ${user}의 그룹을 찾지 못했다"
  if [ -z "$home" ] || [ ! -d "$home" ]; then
    die "${user}의 홈 디렉터리를 찾지 못했다"
  fi
  dest="${home}/.kube/${KUBE_CONTEXT}.yaml"
  tmp="$TMPD/kubeconfig"
  install -m 0600 "${K3S_ETC}/k3s.yaml" "$tmp"

  # k3s 기본 kubeconfig는 context, cluster, user 이름이 모두 default다. 두 클러스터(prod, vm)가
  # 공존하면 경로, 포트, 이름이 같아 KUBECONFIG를 잘못 고르면 조용히 반대편을 조작한다(B.8 E2).
  # 6개 이름 칸에 KUBE_CONTEXT를 각인한다. 칸을 줄 앞부터 고정해 namespace: default 같은 자리는 두고,
  # sed는 0건 치환도 성공으로 끝나므로 앞뒤 개수를 센다.
  before="$(grep -cE '^(  name|- name|    cluster|    user|current-context): default$' "$tmp" || true)"
  [ "$before" = "6" ] || die "k3s.yaml 모양이 예상과 다르다(default 이름 칸 ${before}개, 기대 6)"
  sed -i -E \
    -e "s/^(  name|- name|    cluster|    user|current-context): default\$/\\1: ${KUBE_CONTEXT}/" \
    "$tmp"
  after="$(grep -cE "^(  name|- name|    cluster|    user|current-context): ${KUBE_CONTEXT}\$" "$tmp" || true)"
  [ "$after" = "6" ] || die "kubeconfig 이름 각인이 ${after}칸만 됐다(기대 6)"
  # server는 127.0.0.1 그대로 둔다. k3s와 tailscaled 사이에 순서가 없어 부팅 직후 tailscale0이
  # 없는 때가 있다. 운영자 기기 사본만 server를 MagicDNS 이름으로 바꾼다(SAN에 있음).

  if [ ! -d "${home}/.kube" ]; then
    install -d -m 0700 -o "$user" -g "$group" "${home}/.kube"
  fi
  install -m 0600 -o "$user" -g "$group" "$tmp" "$dest"
  KUBECONFIG_OUT="$dest"
}

# 이미 깔린 k3s가 핀 버전이고 새 config가 기존과 tls-san만 다른지. 그때는 공식 설치 스크립트를 다시
# 부르지 않고 config만 바꿔 재시작한다. 설치 스크립트는 강제 재시작 전에
# iptables-save | grep -v KUBE- | grep -iv flannel | iptables-restore로 Service DNAT·kube-router·flannel
# 규칙을 지운다(k3s v1.36.5+k3s1 install.sh:1150-1163). k3s가 다시 만들 때까지 Service·DNS 통신이 끊길 수 있다.
# 같은 버전이면 바이너리·유닛·env가 그대로라 설치 스크립트가 할 일이 재시작뿐이다.
# 인자는 config_pairs exact 출력이다. 빈 값·따옴표가 다른 키를 tls-san만의 변경으로 읽지 않는다.
san_only_change() {
  local new_pairs="$1" old_pairs ver
  [ -e "$K3S_CONFIG" ] && [ -x "$K3S_BIN" ] || return 1
  ver="$("$K3S_BIN" --version 2>/dev/null)" || return 1
  [[ "$ver" == *"$INSTALL_K3S_VERSION"* ]] || return 1
  old_pairs="$(config_pairs exact <"$K3S_CONFIG")" || return 1
  [ "$old_pairs" != "$new_pairs" ] || return 1
  [ "$(grep -v $'^--tls-san\t' <<<"$old_pairs" || true)" = "$(grep -v $'^--tls-san\t' <<<"$new_pairs" || true)" ]
}

rollback_hint() {
  if [ -n "$K3S_BACKUP" ]; then
    printf 'sudo install -m 0600 -o root -g root %s %s && sudo systemctl restart k3s' "$K3S_BACKUP" "$K3S_CONFIG"
  elif [ "$K3S_INSTALLED" = true ]; then
    printf 'config는 그대로라 백업이 없다'
  else
    printf '이전 config 백업 없음(처음 설치)'
  fi
  # 바이너리만 옛 버전으로 다시 까는 것은 되돌리기가 아니다. k3s 공식 절차는 데이터스토어 복원을 함께 한다.
  if [ -n "$K3S_OLD_VERSION" ]; then
    printf '. k3s를 %s에서 %s로 바꿨다. 버전 되돌리기는 바이너리와 데이터스토어를 함께 되돌린다(docs.k3s.io/upgrades/roll-back)' \
      "$K3S_OLD_VERSION" "$INSTALL_K3S_VERSION"
  fi
}

# 지금 config를 바꾸기 전에 저장소 밖에 둔다. 되돌리기는 이 사본을 제자리로 놓고 재시작하는 것이다.
# Git을 되돌려 --k3s를 다시 돌리는 것으로는 돌아가지 않는다. 렌더가 그때의 tailscale status에서 MagicDNS
# 이름을 다시 읽어 새 이름이 그대로 나온다.
backup_k3s_config() {
  install -d -m 0700 -o root -g root "${K3S_BACKUP_DIR%/*}" "$K3S_BACKUP_DIR"
  K3S_BACKUP="${K3S_BACKUP_DIR}/k3s-config.$(date +%Y%m%d%H%M%S).yaml"
  install -m 0600 -o root -g root "$K3S_CONFIG" "$K3S_BACKUP"
  echo "    이전 config 백업: ${K3S_BACKUP} (0600)"
}

# 같은 디렉터리의 임시 파일에 쓴 뒤 mv로 바꾼다. 쓰다 끊겨도 k3s가 반쯤 쓴 config를 읽지 않는다.
write_k3s_config() {
  install -d -m 0755 "${K3S_ETC%/*}" "$K3S_ETC"
  install -m 0600 -o root -g root "$TMPD/config.yaml" "${K3S_CONFIG}.homelab-new"
  mv -f "${K3S_CONFIG}.homelab-new" "$K3S_CONFIG"
}

# shellcheck disable=SC2016  # $1·$2는 안쪽 bash가 펼친다(값을 명령 글자에 넣지 않는다)
tcp_open() { timeout "${3:-3}" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$1" "$2" 2>/dev/null; }

# 지금 시각(밀리초). EPOCHREALTIME의 소수점 글자는 로케일을 따를 수 있어 숫자만 남긴다.
now_ms() {
  local t="${EPOCHREALTIME//[!0-9]/}"
  printf '%d' $((10#$t / 1000))
}

# left_s <기한(밀리초)> [<상한 초>]: 기한까지 남은 시간을 timeout·sleep이 받는 초로 낸다. 지났으면 1로 끝난다.
# 0을 내지 않는다. timeout 0은 "상한 없음"이다.
left_s() {
  local ms=$(($1 - $(now_ms)))
  [ "$ms" -gt 0 ] || return 1
  if [ -n "${2:-}" ] && [ "$ms" -gt $(($2 * 1000)) ]; then ms=$(($2 * 1000)); fi
  printf '%d.%03d' $((ms / 1000)) $((ms % 1000))
}

# 재시작 뒤 데이터 경로를 본다. 노드에서 kube-dns Service로 묻고(Service DNAT -> CoreDNS 파드) 그 답이
# kubernetes Service IP와 같고, 그 IP의 443이 열린다(Service DNAT -> 노드 6443). 규칙이 다시 맞춰지는 동안
# 잠깐 실패할 수 있어 NET_CHECK_MAX초까지 다시 본다. 공개 URL·파드의 새 외부 연결은 런북에서 사람이 본다.
# NET_CHECK_MAX는 Service 조회부터 마지막 재시도까지 전체 기한이다. 호출마다 남은 시간만큼 timeout을 건다.
# sleep만 세면 /readyz 뒤 API가 멈출 때 kubectl get svc가 끝없이 기다려 되돌리기 안내까지 가지 못한다.
check_cluster_net() {
  local dns api got="" start end left
  start="$(now_ms)"
  end=$((start + NET_CHECK_MAX * 1000))
  if ! left="$(left_s "$end")" \
    || ! dns="$(timeout "$left" "$K3S_BIN" kubectl -n kube-system get svc kube-dns -o jsonpath='{.spec.clusterIP}')"; then
    die "kube-dns Service를 ${NET_CHECK_MAX}초 안에 읽지 못했다. 되돌리기: $(rollback_hint)"
  fi
  if ! left="$(left_s "$end")" \
    || ! api="$(timeout "$left" "$K3S_BIN" kubectl -n default get svc kubernetes -o jsonpath='{.spec.clusterIP}')"; then
    die "kubernetes Service를 ${NET_CHECK_MAX}초 안에 읽지 못했다. 되돌리기: $(rollback_hint)"
  fi
  until left="$(left_s "$end" 2)" \
    && got="$(timeout "$left" dig +short +time=2 +tries=1 "@${dns}" kubernetes.default.svc.cluster.local A 2>/dev/null)" \
    && [ "$got" = "$api" ] && left="$(left_s "$end" 3)" && tcp_open "$api" 443 "$left"; do
    left="$(left_s "$end" 2)" \
      || die "재시작 뒤 클러스터 DNS(${dns})나 Service(${api}:443)가 ${NET_CHECK_MAX}초 안에 돌아오지 않았다(DNS 답: ${got:-없음}). 되돌리기: $(rollback_hint)"
    sleep "$left"
  done
  echo "    클러스터 DNS ${dns} -> kubernetes.default = ${api}, ${api}:443 연결($((($(now_ms) - start) / 1000))초)"
}

# k3s.service가 마지막으로 inactive를 벗어난 시각(부팅 뒤 마이크로초, 유닛이 없으면 0). 시작·재시작마다 바뀐다.
# 앞뒤로 읽어 이번 실행에서 k3s가 다시 떴는지 가른다(k3s_install 주석).
k3s_started_at() { systemctl show -P InactiveExitTimestampMonotonic k3s.service; }

# tls-san을 바꾼 재시작 뒤 6443 서빙 인증서에 렌더의 tls-san이 모두 나올 때까지 기다린다(verify.sh check_san과 같은 판정).
# dynamiclistener는 시작할 때 SAN을 더한 새 인증서를 만들지만 저장은 비동기 큐를 거친다. k3s Secret 컨트롤러가
# 뜨기 전에는 새 인증서가 옛 ResourceVersion을 단 채 캐시에 들어가, 먼저 읽힌 옛 인증서가 계속 나간다. Secret을
# 갱신해 버전이 바뀐 뒤의 새 연결부터 새 인증서를 받는다(dynamiclistener e4a1908ede0d listener.go:398-493,
# storage/kubernetes/controller.go:49-85·244-253). /readyz는 그 전에 통과할 수 있다. 운영 적용에서
# install 직후 verify의 SAN 검사가 FAIL, 다시 돌린 verify는 ok였다.
# SAN_WAIT_MAX: /readyz 뒤 남은 일은 Secret 컨트롤러 초기화(1초 간격으로 기다림)와 Secret 갱신 API 호출 몇 번이라
# 몇 초다(소스로 셈, 실측 없음). 60초는 NET_CHECK_MAX와 같은 여유이고, 넘으면 갱신이 막힌 것(k3s 로그
# "Failed to update Secret kube-system/k3s-serving")으로 보고 멈춘다.
wait_serving_sans() {
  local want have="" missing="" start end left
  want="$(tls_sans <<<"$1")"
  start="$(now_ms)"
  end=$((start + SAN_WAIT_MAX * 1000))
  until left="$(left_s "$end" 5)" && have="$(serving_sans "$left")" \
    && missing="$(missing_sans "$want" "$have")" && [ -z "$missing" ]; do
    if [ -z "$have" ]; then missing="(인증서를 읽지 못했다)"; fi
    left="$(left_s "$end" 1)" \
      || die "$(mask "6443 서빙 인증서에 tls-san이 ${SAN_WAIT_MAX}초 안에 모두 나오지 않았다(없는 SAN: ${missing//$'\n'/ }). journalctl -u k3s -g k3s-serving으로 인증서 갱신 로그를 본다. 되돌리기: $(rollback_hint)")"
    sleep "$left"
  done
  echo "    서빙 인증서에 tls-san $(grep -c . <<<"$want")개가 모두 있다($((($(now_ms) - start) / 1000))초)"
}

# 노드에 podCIDR가 배정될 때까지 기다린다. 처음 설치에서 /readyz는 kubelet의 노드 등록과 kube-controller-manager
# node-ipam의 배정(k3s가 allocate-node-cidrs=true로 띄운다, k3s v1.36.5+k3s1 pkg/daemons/control/server.go:116)보다
# 먼저 통과한다. 배정 전에는 k3s의 flannel이 시작하지 않아(pkg/agent/flannel/setup.go:109 waitForPodCIDR) 파드
# 네트워크가 없다. VM 첫 설치에서 install 직후 verify가 "노드 podCIDR 없음"으로 FAIL, 다시 돌린 verify는
# 통과했다. SAN 대기(wait_serving_sans)와 같은 기준이다: 설치가 막 띄운 k3s의 일시 상태는 install이 끝나기 전에
# 기다리고, verify는 한 번만 본다(다시 보면 진짜 누락의 FAIL만 늦어진다). 배정은 노드 spec에 남아 재실행·재시작에서는
# 첫 조회로 끝난다. 값이 POD_CIDR 안인지는 verify check_egress가 본다.
# PODCIDR_WAIT_MAX: 걸리는 시간은 재지 않았다. 위 VM에서는 verify가 앞 검사들(노드 Ready 대기 포함)을 마친 뒤에도
# 비어 있었다. 120초는 verify가 노드 Ready를 기다리는 상한과 같고, 넘으면 배정이 막힌 것으로 보고 멈춘다.
wait_pod_cidr() {
  local got="" start end left
  start="$(now_ms)"
  end=$((start + PODCIDR_WAIT_MAX * 1000))
  # 노드가 아직 등록되지 않았으면 kubectl이 NotFound로 실패한다. 그것도 기다릴 일이라 오류 문구는 버린다.
  until left="$(left_s "$end" 5)" \
    && got="$(timeout "$left" "$K3S_BIN" kubectl get node "$NODE_NAME" -o jsonpath='{.spec.podCIDR}' 2>/dev/null)" \
    && [ -n "$got" ]; do
    left="$(left_s "$end" 2)" \
      || die "노드 ${NODE_NAME}에 podCIDR가 ${PODCIDR_WAIT_MAX}초 안에 배정되지 않았다. journalctl -u k3s -g PodCIDR로 node-ipam 로그를 본다. 되돌리기: $(rollback_hint)"
    sleep "$left"
  done
  echo "    노드 podCIDR ${got}($((($(now_ms) - start) / 1000))초)"
}

k3s_install() {
  local cfg pairs exact url installer f ver i restart=false restarted=false path=installer start_before start_after

  log "확인"
  # 2번이 끝났는지 다시 본다. 실패하면 3번으로 가지 않는다(C.3.2).
  "$HOST_DIR/preflight.sh" --cluster "$CLUSTER" --after
  if [ "$TAILNET_JOIN" = "true" ]; then
    resolve_magicdns
  else
    assert_not_in_tailnet
  fi
  require_cmds curl install sh head mv date timeout systemctl
  cfg="$(render_k3s_config)"
  pairs="$(config_pairs <<<"$cfg")"
  if grep -q '^BAD' <<<"$pairs"; then
    die "host/k3s-config.yaml에 verify.sh가 대조할 수 없는 형식이 있다(평평한 키, 스칼라나 문자열 목록만)"
  fi
  check_install_time_keys "$cfg"
  echo "    렌더한 설정(플래그 형태):"
  mask "      ${pairs//$'\n'/$'\n'      }"
  echo
  printf '%s' "$cfg" >"$TMPD/config.yaml"

  # 이미 설치된 k3s가 이번에 다시 뜨면 재시작 뒤 확인을 한다. 다시 뜰지는 설치 스크립트도 정한다. 강제가 아니어도
  # 바이너리·유닛·env 해시가 바뀌면 재시작해서(k3s v1.36.5+k3s1 install.sh:1097-1099·1150-1153), 버전만 올린
  # 실행은 config 비교로 알 수 없다. 그래서 k3s_started_at을 앞뒤로 읽고, 그 확인에 쓸 명령은 지금 본다.
  if [ -e "$K3S_CONFIG" ] && [ -x "$K3S_BIN" ]; then
    K3S_INSTALLED=true
    require_cmds dig
    ver="$("$K3S_BIN" --version 2>/dev/null)" || ver=""
    if [[ "$ver" != *"$INSTALL_K3S_VERSION"* ]]; then
      K3S_OLD_VERSION="$(awk 'NR == 1 { print $3 }' <<<"$ver")"
      K3S_OLD_VERSION="${K3S_OLD_VERSION:-알 수 없음}"
      echo "    k3s 버전이 바뀐다: ${K3S_OLD_VERSION} -> ${INSTALL_K3S_VERSION}. 설치 스크립트가 바이너리를 바꾸고 재시작한다"
    fi
  fi
  if [ "$TLS_SAN_CHANGED" = true ]; then require_cmds openssl; fi
  start_before="$(k3s_started_at)" || die "systemctl show k3s.service가 실패했다"

  # 재시작은 설정 값이 바뀔 때만 한다. 주석만 바뀐 config는 쓰기만 하고 재시작하지 않는다(k3s는 시작할 때만
  # config를 읽는다). 설치 스크립트는 바이너리·유닛·env 해시가 그대로면 재시작하지 않아, 값이 바뀌면 강제한다.
  # 비교는 config_pairs exact로 한다. 정렬·따옴표 벗김 판은 빈 값·"0600"과 0600 차이를 같다고 읽는다.
  exact="$(config_pairs exact <<<"$cfg")"
  if [ -e "$K3S_CONFIG" ] && [ "$(config_pairs exact <"$K3S_CONFIG")" != "$exact" ]; then
    restart=true
    if san_only_change "$exact"; then path=config-only; fi
  fi
  if [ "$path" = config-only ]; then
    echo "    경로: tls-san만 바뀌었다(k3s ${INSTALL_K3S_VERSION} 그대로). 설치 스크립트 없이 config만 바꾸고 재시작한다"
  else
    # 설치 스크립트도 이 버전 태그의 것을 받는다. get.k3s.io는 늘 최신 스크립트다.
    # curl | sh로 잇지 않는다. 받은 파일을 확인한 뒤 실행한다.
    url="https://raw.githubusercontent.com/k3s-io/k3s/${INSTALL_K3S_VERSION}/install.sh"
    installer="$TMPD/k3s-install.sh"
    log "k3s 설치 스크립트 받기(${INSTALL_K3S_VERSION})"
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$installer" "$url" \
      || die "설치 스크립트를 받지 못했다: ${url}"
    [ "$(head -c 2 "$installer")" = '#!' ] || die "받은 설치 스크립트가 셸 스크립트가 아니다: ${url}"
  fi

  log "${K3S_CONFIG} 쓰기(0600)"
  if [ -e "$K3S_CONFIG" ] && ! cmp -s "$TMPD/config.yaml" "$K3S_CONFIG"; then
    backup_k3s_config
  fi
  write_k3s_config

  log "k3s 자동 배포 매니페스트 쓰기(${K3S_MANIFESTS})"
  # k3s가 시작할 때마다 이 디렉터리를 다시 적용한다. local-retain StorageClass가 Argo CD보다 먼저 선다.
  install -d -m 0755 "${K3S_SERVER_DIR%/*/*}" "${K3S_SERVER_DIR%/*}"
  install -d -m 0700 "$K3S_SERVER_DIR" "$K3S_MANIFESTS"
  for f in "$HOST_DIR"/k3s-manifests/*.yaml; do
    [ -e "$f" ] || die "host/k3s-manifests/에 매니페스트가 없다"
    install -m 0600 -o root -g root "$f" "${K3S_MANIFESTS}/$(basename "$f")"
    echo "    ${K3S_MANIFESTS}/$(basename "$f")"
  done

  if [ "$path" = config-only ]; then
    log "k3s 재시작(설치 스크립트 없이)"
    # 설치 스크립트의 KUBE-·flannel 일괄 제거는 피한다. 유닛이 KillMode=process라 컨테이너는 계속 돈다.
    # 그래도 iptables가 그대로인 것은 아니다. k3s가 시작할 때 flannel v0.28.4가 자기 체인 FLANNEL-POSTRTG(nat)·
    # FLANNEL-FWD(filter)를 비우고(go-iptables ClearChain = -F) 별도 goroutine이 다시 채운다
    # (pkg/trafficmngr/iptables/iptables.go CreateIP4Chain·setupAndEnsureIP4Tables). 그 틈에 시작한 파드의
    # 새 외부 연결은 MASQUERADE를 놓칠 수 있다. 맺힌 연결은 conntrack에 남은 NAT로 이어진다. FORWARD 영향은
    # 나머지 규칙에 달린다. 틈의 길이는 재지 않았다. 그래서 런북이 재시작 뒤 새 파드의 외부 연결을 본다.
    # 유닛이 Type=notify, TimeoutStartSec=0이라 시작 통지가 안 오면 restart가 끝나지 않는다. 상한을 둔다.
    timeout "$RESTART_WAIT_MAX" systemctl restart k3s.service \
      || die "systemctl restart k3s가 ${RESTART_WAIT_MAX}초 안에 끝나지 않았거나 실패했다. journalctl -u k3s를 본다. 되돌리기: $(rollback_hint)"
  else
    log "k3s ${INSTALL_K3S_VERSION} 설치"
    # 빈 환경으로 실행한다. 부르는 셸에 K3S_URL이 남아 있으면 agent로 깔리고, INSTALL_K3S_CHANNEL,
    # INSTALL_K3S_EXEC, K3S_* 값은 설치 스크립트가 k3s.service.env로 옮겨 적는다.
    # 플래그는 모두 config.yaml에 있다. 하위 명령은 기본값 server다.
    # 설치 스크립트가 재시작하면(강제, 또는 버전이 바뀌어 바이너리가 바뀜) 그 전에 KUBE-·flannel iptables 줄을
    # 지운다(san_only_change 주석).
    env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
      INSTALL_K3S_VERSION="$INSTALL_K3S_VERSION" \
      INSTALL_K3S_FORCE_RESTART="$restart" \
      sh "$installer"
  fi

  log "API 준비 대기"
  i=0
  until "$K3S_BIN" kubectl get --raw=/readyz >/dev/null 2>&1; do
    [ "$i" -lt 90 ] || die "k3s API가 180초 안에 준비되지 않았다. journalctl -u k3s를 본다. 되돌리기: $(rollback_hint)"
    sleep 2
    i=$((i + 1))
  done
  # k3s.service는 Restart=always라 크래시루프여도 failed가 되지 않는다. systemd 실패 감시로는
  # 못 보고, 평소 생존은 외부 생존 감시(Watchdog)가 본다.
  ver="$("$K3S_BIN" --version)"
  [[ "$ver" == *"$INSTALL_K3S_VERSION"* ]] || die "설치된 k3s 버전이 핀과 다르다: ${ver%%$'\n'*}"

  # 처음 설치를 포함해 늘 본다(wait_pod_cidr 주석).
  log "노드 podCIDR 대기(${PODCIDR_WAIT_MAX}초 상한)"
  wait_pod_cidr

  # 이미 설치된 k3s가 이번에 다시 떴으면 데이터 경로를 본다. config 값을 바꾼 재시작(두 경로)과 버전만 올려
  # 설치 스크립트가 한 재시작이 모두 여기 걸린다. 처음 설치는 CoreDNS가 아직 없어 건너뛴다. config만 있고
  # 바이너리가 없던 경우(첫 설치가 중간에 실패)도 처음 설치다.
  start_after="$(k3s_started_at)" || die "systemctl show k3s.service가 실패했다"
  if [ "$K3S_INSTALLED" = true ] && [ "$start_after" != "$start_before" ]; then
    restarted=true
    log "재시작 뒤 클러스터 DNS·Service 확인"
    check_cluster_net
    if [ "$TLS_SAN_CHANGED" = true ]; then
      log "재시작 뒤 서빙 인증서 SAN 대기(${SAN_WAIT_MAX}초 상한)"
      wait_serving_sans "$cfg"
    fi
  fi

  log "kubeconfig 쓰기"
  write_user_kubeconfig

  log "k3s 설치 완료"
  echo "    kubeconfig: ${KUBECONFIG_OUT} (context ${KUBE_CONTEXT}, 0600)"
  if [ -n "$K3S_BACKUP" ]; then
    echo "    되돌리기: $(rollback_hint)"
  fi
  if [ "$restarted" = true ]; then
    echo "    재시작했다. 노드 확인은 파드의 새 외부 연결(flannel MASQUERADE)을 보지 않는다: docs/runbooks-public/bootstrap.md 1절 \"재시작 뒤 새 파드의 새 외부 연결\""
  fi
  echo "    다음: KUBECONFIG=${KUBECONFIG_OUT} host/verify.sh --cluster ${CLUSTER} (sudo 없이)"
}

# ---------------------------------------------------------------------------- --bulk-ssd
# 삭제 원장 SSD(D-12 후속, 사용자 결정). 원장 계약 v1: LABEL로 마운트하고, 마운트를 대조한 뒤에만
# 원장 디렉터리를 만들며, 첫 초기화(빈 원장 + 표식)는 이 단계만 한다. 이 단계는 포맷·mkfs·라벨 변경을 하지 않는다.
# 장치 번호(/dev/nvme1n1p1)는 부팅마다 바뀔 수 있어 설정에 쓰지 않는다. UUID·시리얼은 화면에만 내고 파일에 적지 않는다.

# 라벨을 가진 블록 장치를 찾아 BULK_DEV로 둔다. 정확히 하나이고 ext4여야 한다.
resolve_bulk_device() {
  local devs n fstype uuid
  # -c /dev/null: 캐시를 쓰지 않고 장치를 직접 읽는다. 캐시는 떼어 낸 디스크의 라벨을 남긴다.
  # 찾은 것이 없으면 blkid가 2로 끝난다. 0개는 아래 개수 판정이 멈춘다.
  devs="$(blkid -c /dev/null -t "LABEL=${BULK_SSD_LABEL}" -o device 2>/dev/null || true)"
  n="$(grep -c . <<<"$devs" || true)"
  [ "$n" -eq 1 ] || die "라벨 ${BULK_SSD_LABEL}인 블록 장치가 ${n}개다(기대 1): ${devs//$'\n'/ }. 0개면 SSD 연결을, 2개 이상이면 복제·옛 디스크를 사람이 확인한다"
  fstype="$(blkid -c /dev/null -s TYPE -o value "$devs" 2>/dev/null || true)"
  [ "$fstype" = ext4 ] \
    || die "${devs}의 파일시스템이 ext4가 아니다(${fstype:-읽지 못함}). 포맷하지 않는다. 사람이 장치를 확인한다"
  uuid="$(blkid -c /dev/null -s UUID -o value "$devs" 2>/dev/null || true)"
  BULK_DEV="$devs"
  echo "    장치 ${BULK_DEV}, ext4, UUID ${uuid:-읽지 못함} (UUID는 대조용 출력이다. 저장소·공개 기록에 옮기지 않는다)"
}

# new_file_excl <경로> <다른 손 안내> <쓰기 실패 안내>: 표준 입력을 새 파일 <경로>로 쓴다. 못 쓰면 이유에 맞는 안내로 멈춘다.
# 원장·원문 폴더는 봇 uid가 쓸 수 있어, 빈 폴더를 본 뒤 쓰기 전에 그 이름이 장치·FIFO를 가리키는 링크로 생길 수 있다.
# bash noclobber(set -C)는 일반 파일이 아닌 대상을 그냥 열어 root로 링크 대상에 쓴다. dd conv=excl은 O_CREAT|O_EXCL이라
# 이름이 이미 있으면(링크·끊긴 링크·FIFO 포함) 열지 않는다. 모드는 umask 077로 처음부터 0600이고 chmod는 하지 않는다
# (chmod는 링크를 따라간다). 모드가 다르면 부르는 쪽 끝의 stat_problem이 멈춘다. 하드링크 바꿔치기는 막지 못한다.
new_file_excl() {
  local path="$1" other="$2" fail="$3"
  if ! (umask 077 && dd of="$path" conv=excl status=none); then
    # 쓰다가 실패했으면 이 설치기가 만든 일반 파일이 남는다. 그 밖의 것은 다른 손이 만든 것이다.
    if [ -L "$path" ] || { [ -e "$path" ] && ! { [ -f "$path" ] && [ -O "$path" ]; }; }; then
      die "${path} 자리에 이 설치기가 만들지 않은 항목이 있다(링크이거나 다른 종류). 열지 않고 멈춘다. ${other}"
    fi
    die "${path}를 만들지 못했다. ${fail}"
  fi
  # 만든 뒤 chown 전에 이름이 바꿔치기됐는지 본다. chown -h는 링크를 따라가지 않지만, 바뀐 것을 원장으로 받지 않는다.
  { [ -f "$path" ] && [ ! -L "$path" ]; } \
    || die "${path}가 방금 만든 일반 파일이 아니다(링크이거나 다른 종류). 소유를 바꾸지 않고 멈춘다. ${other}"
}

# 원장 디렉터리 초기화. 마운트 대조가 성공한 뒤에만 불린다.
ledger_init() {
  local parent="${BULK_MOUNT}/${LEDGER_PARENT_REL}" dir="${BULK_MOUNT}/${LEDGER_DIR_REL}"
  local f m p gen ts marker other missing="" extra
  # 앞 단계와 사이에 마운트가 빠졌으면 루트 디스크에 만들게 된다. 만들기 직전에 다시 본다.
  p="$(bulk_mount_problem "$BULK_DEV")"
  [ -z "$p" ] || die "${p}. 원장 디렉터리를 만들지 않았다"
  f="${dir}/${LEDGER_FILE}"
  m="${dir}/${LEDGER_MARKER}"

  if [ ! -e "$parent" ] && [ ! -L "$parent" ]; then
    install -d -m 0755 -o "${LEDGER_PARENT_OWNER%:*}" -g "${LEDGER_PARENT_OWNER#*:}" "$parent"
    echo "    만듦 ${parent}"
  fi
  # 소유·모드가 다르면 고치지 않는다. 누가 왜 바꿨는지 모르는 채 chown하면 원장 권한 사고를 덮는다.
  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$parent")" "$LEDGER_PARENT_OWNER" 755 directory "$parent")"
  [ -z "$p" ] || die "${p}. 고치지 않고 멈춘다"
  if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
    install -d -m 0750 -o "${LEDGER_OWNER%:*}" -g "${LEDGER_OWNER#*:}" "$dir"
    echo "    만듦 ${dir}"
  fi
  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$dir")" "$LEDGER_OWNER" 750 directory "$dir")"
  [ -z "$p" ] || die "${p}. 고치지 않고 멈춘다"

  if [ -z "$(find "$dir" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    gen="$(cat "$UUID_SRC")"
    ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    marker="$(printf '{"format":"homelab-bot-deletion-ledger","version":1,"generation":"%s","initializedAt":"%s"}' "$gen" "$ts")"
    ledger_marker_ok "${marker}"$'\n' || die "만든 표식이 원장 계약 v1 형식이 아니다(generation ${gen}). 아무 파일도 만들지 않았다"
    # 원장 파일을 먼저, 표식을 마지막에 만든다. 중간에 끊기면 "표식 없음"이 남아 다음 실행과 봇이 멈춘다.
    other="설치 중 원장 디렉터리에 다른 손(봇 uid)이 항목을 만들었다. 봇 컨테이너 침해를 의심한다. 링크·대상을 지우거나 고치지 말고 봇을 멈춘 뒤 확인한다(docs/runbooks-public/restore.md 4.5)"
    new_file_excl "$f" "$other" "아무 원장 파일도 만들지 않았다" </dev/null
    chown -h "$LEDGER_OWNER" "$f"
    new_file_excl "$m" "$other" "다음 실행은 멈춘다. 디렉터리에 빈 ${LEDGER_FILE}만 있으면 docs/runbooks-public/restore.md 4.4, 아니면 4.5를 따른다" <<<"$marker"
    chown -h "$LEDGER_OWNER" "$m"
    # 파일 내용과 각 디렉터리 항목을 디스크에 내린다(sync에 경로를 주면 그 파일·디렉터리를 fsync한다).
    # 봇은 표식이 있으면 초기화된 원장으로 믿으므로, 전원이 나가도 표식만 남고 원장 파일이 사라지면 안 된다.
    sync -- "$f" "$m" "$dir" "$parent" "$BULK_MOUNT"
    echo "    첫 초기화: ${LEDGER_FILE}(빈 파일), ${LEDGER_MARKER} generation ${gen}, initializedAt ${ts}"
  else
    if [ ! -e "$f" ] && [ ! -L "$f" ]; then missing+=" ${LEDGER_FILE}"; fi
    if [ ! -e "$m" ] && [ ! -L "$m" ]; then missing+=" ${LEDGER_MARKER}"; fi
    if [ -n "$missing" ]; then
      extra="$(find "$dir" -mindepth 1 -maxdepth 1 -printf '%f\0' | quote_names)"
      die "원장 디렉터리 ${dir}가 비어 있지 않은데${missing}이(가) 없다(있는 항목: ${extra}). 만들지 않고 멈춘다. 빈 원장을 새로 만들면 지운 기억이 DB 복원으로 되살아날 수 있다. 복구는 docs/runbooks-public/restore.md의 T20 삭제 원장 절차(H3)를 따른다"
    fi
    echo "    원장이 이미 있다. 내용을 그대로 둔다"
  fi

  # 새로 만들었든 있던 것이든 같은 판정으로 끝낸다.
  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$f")" "$LEDGER_OWNER" 600 "regular file" "$f")"
  p+="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$m")" "$LEDGER_OWNER" 600 "regular file" "$m")"
  [ -z "$p" ] || die "원장 파일의 소유·모드가 계약 v1과 다르다. 고치지 않고 멈춘다:"$'\n'"${p}"
  read_exact marker cat -- "$m" || marker=""
  ledger_marker_ok "$marker" || die "${m}가 원장 계약 v1의 한 줄 형식이 아니다. 고치지 않고 멈춘다"
  extra="$(find "$dir" -mindepth 1 -maxdepth 1 ! -name "$LEDGER_FILE" ! -name "$LEDGER_MARKER" -printf '%f\0' | quote_names)"
  if [ -n "$extra" ]; then echo "    알림: 원장 디렉터리에 계약 밖 항목이 있다(그대로 둔다): ${extra}"; fi
  echo "    ${dir}: ${LEDGER_OWNER} 0750, ${LEDGER_FILE}·${LEDGER_MARKER} 0600, 표식 형식 v1"
}

bulk_ssd() {
  local fstab_want fl lines others p mounted=false bak tmp

  log "확인"
  if [ -z "$BULK_SSD_LABEL" ]; then
    echo "    BULK_SSD_LABEL이 비어 있다(host/clusters/${CLUSTER}.env). 이 클러스터에는 삭제 원장 SSD가 없다. 건너뛴다"
    return 0
  fi
  require_cmds blkid findmnt mount systemctl stat sync readlink find chown install dd
  resolve_bulk_device
  fstab_want="$(bulk_fstab_line)"
  fl="$(fstab_bulk_lines)"
  if [ -n "$fl" ] && [ "$fl" != "$fstab_want" ]; then
    die "${FSTAB}에 ${BULK_MOUNT} 또는 LABEL=${BULK_SSD_LABEL}을 쓰는 다른 줄이 있다. 바꾸지 않고 멈춘다. 사람이 줄을 정리한 뒤 다시 실행한다:"$'\n'"${fl}"$'\n'"기대: ${fstab_want}"
  fi
  # 같은 장치가 다른 곳에 마운트돼 있으면 두 경로로 같은 원장을 쓰게 된다.
  others="$(findmnt -n -r -o TARGET --source "$BULK_DEV" 2>/dev/null || true)"
  others="$(grep -vxF -- "$BULK_MOUNT" <<<"$others" || true)"
  [ -z "$others" ] || die "${BULK_DEV}가 ${BULK_MOUNT} 밖에도 마운트돼 있다: ${others//$'\n'/ }. umount를 사람이 판단한다"
  lines="$(bulk_mount_lines)"
  if [ -n "$lines" ]; then
    p="$(bulk_mount_problem "$BULK_DEV")"
    [ -z "$p" ] || die "${p}. 바꾸지 않고 멈춘다"
    mounted=true
  else
    # 마운트 전의 /mnt/bulk는 루트 디스크다. 여기에 무엇이 있으면 SSD가 빠진 날 그것이 원장 자리로 드러나고
    # local PV는 그 디렉터리를 그대로 붙인다. 마운트가 가리기 전에 멈춘다. 마운트 지점 자체만 만들 수 있다.
    if [ -L "$BULK_MOUNT" ] || { [ -e "$BULK_MOUNT" ] && [ ! -d "$BULK_MOUNT" ]; }; then
      die "${BULK_MOUNT}가 디렉터리가 아니다(심링크 또는 파일). 바꾸지 않고 멈춘다"
    fi
    if [ -d "$BULK_MOUNT" ] && [ -n "$(find "$BULK_MOUNT" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
      die "마운트 안 된 ${BULK_MOUNT}(루트 디스크 쪽)가 비어 있지 않다: $(find "$BULK_MOUNT" -mindepth 1 -maxdepth 1 -printf '%f\0' | quote_names). 마운트로 가리지 않고 멈춘다. 사람이 내용을 확인한다"
    fi
  fi

  log "[1/3] fstab ${BULK_MOUNT}"
  if [ "$fl" = "$fstab_want" ]; then
    echo "    이미 있다: ${fstab_want}"
  else
    bak="$(fstab_backup)"
    tmp="$TMPD/fstab"
    # 마지막 줄에 개행이 없어도 새 줄이 그 줄에 붙지 않게 awk로 한 번 거른다.
    { awk '{ print }' "$FSTAB"; printf '%s\n' "$fstab_want"; } >"$tmp"
    install -m 0644 -o root -g root "$tmp" "$FSTAB"
    echo "    더함: ${fstab_want} (백업 ${bak})"
  fi

  log "[2/3] 마운트"
  # fstab을 바꾼 뒤 reload하지 않으면 systemd가 옛 fstab의 mount unit을 들고 있다.
  systemctl daemon-reload
  if [ "$mounted" = true ]; then
    echo "    이미 마운트돼 있다"
  else
    if [ ! -e "$BULK_MOUNT" ]; then mkdir -m 0755 -- "$BULK_MOUNT"; fi
    mount -- "$BULK_MOUNT" || die "mount ${BULK_MOUNT}가 실패했다. 원장 디렉터리를 만들지 않았다. systemctl status ${BULK_MOUNT}와 journalctl -b -k를 본다"
  fi
  p="$(bulk_mount_problem "$BULK_DEV")"
  [ -z "$p" ] || die "마운트 확인 실패: ${p}. 원장 디렉터리를 만들지 않았다"
  echo "    ${BULK_MOUNT} <- ${BULK_DEV} (ext4, rw, findmnt --mountpoint)"

  log "[3/3] 삭제 원장 디렉터리"
  ledger_init

  log "삭제 원장 SSD 준비 완료"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo 없이. 원장 파일은 sudo -n으로 읽는다)"
}

# ---------------------------------------------------------------------------- --front-raw
# 현관 원문 보관소의 두 폴더와 표식(D-201·D-234, 봇 src/front-raw-store.ts 표식 계약 v1). 주 폴더는 루트 디스크(FRONT_RAW_HOST_DIR),
# 사본은 SSD(BULK_MOUNT 아래 FRONT_RAW_COPY_REL)다. 봇은 폴더·표식을 만들지 않고, 표식이 없거나 소유·권한·역할이 다르면 쓰지 않는다.
# 이 단계는 마운트·fstab·포맷을 바꾸지 않는다. --bulk-ssd가 끝난 마운트를 대조만 하고, 아니면 아무것도 만들지 않고 멈춘다.
# 이미 있는 폴더는 내용(원문 파일·시각 하한 파일)을 그대로 두고 소유·모드·표식만 대조한다. 다르면 고치지 않고 멈춘다.
# 원문 파일의 이름·내용은 출력하지 않는다(개수만).

# front_raw_dir_init <역할> <폴더>: 부모(root 0755)와 폴더(봇 uid 0700)를 없으면 만들고, 비었으면 표식을 처음 쓴다.
front_raw_dir_init() {
  local role="$1" dir="$2" parent m p gen ts marker n
  parent="$(dirname -- "$dir")"
  m="${dir}/${FRONT_RAW_MARKER}"
  if [ ! -e "$parent" ] && [ ! -L "$parent" ]; then
    install -d -m 0755 -o "${FRONT_RAW_PARENT_OWNER%:*}" -g "${FRONT_RAW_PARENT_OWNER#*:}" "$parent"
    echo "    만듦 ${parent}"
  fi
  # 소유·모드가 다르면 고치지 않는다. 누가 왜 바꿨는지 모르는 채 chown하면 권한 사고를 덮는다.
  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$parent")" "$FRONT_RAW_PARENT_OWNER" 755 directory "$parent")"
  [ -z "$p" ] || die "${p}. 고치지 않고 멈춘다"
  if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
    install -d -m 0700 -o "${FRONT_RAW_OWNER%:*}" -g "${FRONT_RAW_OWNER#*:}" "$dir"
    echo "    만듦 ${dir}"
  fi
  # 봇은 폴더가 자기 uid 소유이고 정확히 0700일 때만 쓴다(group·other 비트, setgid도 거절).
  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$dir")" "$FRONT_RAW_OWNER" 700 directory "$dir")"
  [ -z "$p" ] || die "${p}. 고치지 않고 멈춘다"

  if [ -z "$(find "$dir" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    gen="$(cat "$UUID_SRC")"
    ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    marker="$(printf '{"format":"homelab-bot-front-raw","version":1,"role":"%s","generation":"%s","initializedAt":"%s"}' "$role" "$gen" "$ts")"
    front_raw_marker_ok "${marker}"$'\n' "$role" || die "만든 표식이 표식 계약 v1 형식이 아니다(generation ${gen}). 아무 파일도 만들지 않았다"
    new_file_excl "$m" \
      "설치 중 ${role} 폴더에 다른 손(봇 uid)이 항목을 만들었다. 봇 컨테이너 침해를 의심한다. 링크·대상을 지우거나 고치지 말고 봇을 멈춘 뒤 확인한다(docs/runbooks-public/restore.md 4.5)" \
      "디스크·권한 오류를 확인한다. 폴더가 비어 있으면 다시 실행해 첫 초기화를 다시 한다" <<<"$marker"
    chown -h "$FRONT_RAW_OWNER" "$m"
    # 표식과 그 디렉터리 항목을 디스크에 내린다. 봇은 표식의 initializedAt보다 이른 시계를 믿지 않는다.
    sync -- "$m" "$dir" "$parent"
    echo "    첫 초기화(${role}): ${FRONT_RAW_MARKER} generation ${gen}, initializedAt ${ts}"
  elif [ ! -e "$m" ] && [ ! -L "$m" ]; then
    # 봇은 표식 없는 폴더에 쓰지 않는다. 표식 없이 무언가 있으면 다른 손이 넣은 것이라, 표식으로 그것을 보관소로 받아들이지 않는다.
    n="$(find "$dir" -mindepth 1 -maxdepth 1 -printf . | wc -c)"
    die "${dir}가 비어 있지 않은데 ${FRONT_RAW_MARKER}가 없다(항목 ${n}개). 표식을 만들지 않고 멈춘다. 사람이 내용을 확인한다(docs/runbooks-public/vm.md 2절)"
  else
    echo "    ${role} 폴더가 이미 있다. 내용을 그대로 둔다"
  fi

  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$m")" "$FRONT_RAW_OWNER" 600 "regular file" "$m")"
  [ -z "$p" ] || die "표식의 소유·모드가 계약 v1과 다르다. 고치지 않고 멈춘다:"$'\n'"${p}"
  read_exact marker cat -- "$m" || marker=""
  front_raw_marker_ok "$marker" "$role" || die "${m}가 표식 계약 v1의 ${role} 한 줄이 아니다(역할이 다르거나 형식이 틀림). 고치지 않고 멈춘다"
  n="$(find "$dir" -mindepth 1 -maxdepth 1 ! -name "$FRONT_RAW_MARKER" -printf . | wc -c)"
  echo "    ${dir}: ${FRONT_RAW_OWNER} 0700, ${FRONT_RAW_MARKER} 0600 ${role}, 다른 항목 ${n}개"
}

front_raw() {
  local primary copy p a dp dc

  log "확인"
  if [ -z "$FRONT_RAW_HOST_DIR" ]; then
    echo "    FRONT_RAW_HOST_DIR가 비어 있다(host/clusters/${CLUSTER}.env). 이 클러스터에는 현관 원문 폴더가 없다. 건너뛴다"
    return 0
  fi
  require_cmds blkid findmnt stat sync readlink find chown install date wc dd
  primary="$FRONT_RAW_HOST_DIR"
  copy="${BULK_MOUNT}/${FRONT_RAW_COPY_REL}"
  # 사본 자리가 SSD인지. 마운트 안 된 BULK_MOUNT는 루트 디스크의 빈 디렉터리라 거기에 만들면 사본이 주 폴더와 같은 디스크로 샌다.
  resolve_bulk_device
  [ "$(fstab_bulk_lines)" = "$(bulk_fstab_line)" ] \
    || die "fstab의 ${BULK_MOUNT} 줄이 기대와 다르다. 먼저 sudo host/install.sh --cluster ${CLUSTER} --bulk-ssd. 원문 폴더를 만들지 않았다"
  p="$(bulk_mount_problem "$BULK_DEV")"
  [ -z "$p" ] || die "${p}. 먼저 sudo host/install.sh --cluster ${CLUSTER} --bulk-ssd. 원문 폴더를 만들지 않았다"
  # 주 폴더 자리(있는 가장 가까운 조상)가 SSD와 같은 장치면 두 폴더가 한 디스크다(BULK_MOUNT로 가는 심링크·bind mount 등).
  a="$primary"
  while [ ! -e "$a" ] && [ ! -L "$a" ]; do a="$(dirname -- "$a")"; done
  [ "$(path_dev "$a")" != "$(path_dev "$BULK_MOUNT")" ] \
    || die "주 폴더 자리 ${a}가 ${BULK_MOUNT}와 같은 장치다. 주 폴더는 루트 디스크에 둔다. 원문 폴더를 만들지 않았다"

  log "[1/2] 주 폴더(루트 디스크) ${primary}"
  front_raw_dir_init primary "$primary"

  log "[2/2] 사본 폴더(SSD) ${copy}"
  # 앞 단계와 사이에 마운트가 빠졌으면 루트 디스크에 만들게 된다. 만들기 직전에 다시 본다.
  p="$(bulk_mount_problem "$BULK_DEV")"
  [ -z "$p" ] || die "${p}. 사본 폴더를 만들지 않았다"
  front_raw_dir_init copy "$copy"

  dp="$(path_dev "$primary")"
  dc="$(path_dev "$copy")"
  [ "$dp" != "$dc" ] || die "두 폴더가 같은 장치(${dp})다. 봇은 이 쌍을 쓰지 않는다(same_device). 사람이 경로와 마운트를 확인한다"
  log "현관 원문 폴더 준비 완료"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo 없이. 표식은 0700 폴더 안이라 sudo -n으로 읽는다)"
}

# -------------------------------------------------------------------- --sandbox-profiles
# 봇 작업 레인 worker의 Localhost seccomp·AppArmor 프로필, node-exporter의 AppArmor 프로필, containerd 기본 AppArmor 프로필의 덮개.
# 만드는 법은 tools/sandbox-profiles/regen.sh다.
# Git에 있는 모든 버전을 깐다. 깔린 옛 버전은 지우지 않는다. 그 이름을 참조하는 파드가 있을 수 있다.

# 깔린 파일이 Git과 다르면 덮지 않고 멈춘다. 내용을 바꿀 때는 이름의 버전을 올리는 것이 규칙이고, 같은 이름을 덮으면
# apparmor_parser -r이 도는 파드의 규칙을 그 자리에서 바꾼다.
# containerd 기본 프로필의 덮개(apparmor-default)는 이름을 바꿀 수 없어 내용이 달라도 덮는다. 프로필을 지정하지 않은 모든 파드에 닿는다.
sandbox_check_targets() {
  local kind src dest profile
  while IFS=$'\t' read -r kind src dest; do
    case "$kind" in
      seccomp) jq -e . "$src" >/dev/null || die "${src}가 JSON이 아니다. 아무것도 바꾸지 않았다" ;;
      apparmor | apparmor-default)
        # 문법만 본다(-Q 커널에 올리지 않음, -K -T 캐시 안 씀). 여기서 걸리면 아무것도 깔지 않는다.
        apparmor_parser -Q -K -T "$src" || die "apparmor_parser가 ${src}를 거부했다. 아무것도 바꾸지 않았다"
        profile="$(basename "$dest")"
        if [ -e "${APPARMOR_DIR}/disable/${profile}" ]; then
          die "${APPARMOR_DIR}/disable/${profile}가 있다. 재부팅하면 이 프로필이 올라가지 않는다. 왜 있는지 사람이 본다"
        fi
        ;;
    esac
    [ "$kind" != apparmor-default ] || continue
    if { [ -e "$dest" ] || [ -L "$dest" ]; } && ! cmp -s "$src" "$dest"; then
      die "${dest}가 Git과 다르다. 덮지 않고 멈춘다. 내용을 바꿀 때는 tools/sandbox-profiles/generate.ts의 VERSION을 올린다. 파일을 왜 고쳤는지 사람이 본다"
    fi
  done <<<"$1"
}

# 같은 내용이면 파일을 다시 쓰지 않는다. 시각을 그대로 둬 다시 실행해도 아무것도 바뀌지 않게 한다.
sandbox_copy() {
  local src="$1" dest="$2"
  if cmp -s "$src" "$dest"; then
    echo "    그대로 ${dest}"
  else
    install -m 0644 -o "${SANDBOX_OWNER%:*}" -g "${SANDBOX_OWNER#*:}" "$src" "$dest"
    echo "    ${dest}"
  fi
}

sandbox_profiles() {
  local targets kind src dest problems

  log "확인"
  require_cmds apparmor_parser install sha256sum stat systemctl
  targets="$(sandbox_targets)"
  problems="$(sandbox_host_problems)"
  [ -z "$problems" ] || die "호스트 조건이 맞지 않는다. 아무것도 바꾸지 않았다:"$'\n'"${problems}"
  sandbox_check_targets "$targets"

  log "[1/3] seccomp JSON(${SANDBOX_SECCOMP_DIR})"
  # k3s보다 먼저 돌 수 있어 kubelet 디렉터리가 없을 수 있다. 파드 볼륨이 들어가는 곳이라 넓히지 않고 라이브와 같은 0750으로 만든다.
  if [ ! -e "$KUBELET_DIR" ]; then
    install -d -m 0750 -o "${SANDBOX_OWNER%:*}" -g "${SANDBOX_OWNER#*:}" "$KUBELET_DIR"
  fi
  install -d -m 0755 -o "${SANDBOX_OWNER%:*}" -g "${SANDBOX_OWNER#*:}" "${SANDBOX_SECCOMP_DIR%/*}" "$SANDBOX_SECCOMP_DIR"
  while IFS=$'\t' read -r kind src dest; do
    [ "$kind" != seccomp ] || sandbox_copy "$src" "$dest"
  done <<<"$targets"

  log "[2/3] AppArmor(${APPARMOR_DIR}, 부팅 때 apparmor.service가 다시 올린다)"
  while IFS=$'\t' read -r kind src dest; do
    [ "$kind" != seccomp ] || continue
    sandbox_copy "$src" "$dest"
    # 깔린 파일을 올린다. 재부팅 뒤 커널에 올라갈 것과 지금 올라간 것이 같은 파일에서 온다.
    apparmor_parser -r "$dest" || die "apparmor_parser -r ${dest}가 실패했다. journalctl -k -g apparmor를 본다"
    echo "    적재 $(basename "$dest")"
  done <<<"$targets"

  log "[3/3] 확인(소유·모드·해시, enforce 적재)"
  problems="$(sandbox_installed_problems)"
  [ -z "$problems" ] || die "깔린 프로필이 Git과 다르다:"$'\n'"${problems}"

  log "샌드박스 프로필 설치 완료"
  while IFS=$'\t' read -r kind src dest; do
    echo "    ${kind} $(sha256sum -- "$dest" | cut -d ' ' -f 1) ${dest}"
  done <<<"$targets"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo -v 뒤 같은 터미널에서. 깔린 파일과 커널 목록은 root만 읽는다)"
}

# ------------------------------------------------------------------- --task-state-volume
# 봇 작업 레인 저장 공간(사용자 결정 2026-11-05). local-retain은 루트 디스크라 비신뢰 코드가 노드 디스크를 채울 수 있어 고정 크기
# 파일 위 ext4에 가둔다. 포맷은 새 임시 파일에만 한다. 있는 이미지는 크기·fs·UUID 대조만 하고 어긋나면 고치지 않고 멈춘다.

task_state_make_image() {
  local tmp="${TASK_STATE_IMAGE}.new" uuid
  if [ ! -e "$(dirname "$TASK_STATE_IMAGE")" ]; then install -d -m 0755 -o root -g root "$(dirname "$TASK_STATE_IMAGE")"; fi
  (umask 077 && fallocate -l "$TASK_STATE_BYTES" -- "$tmp") || die "fallocate ${tmp}가 실패했다(디스크 공간을 본다). 이미지를 만들지 않았다"
  uuid="$(cat "$UUID_SRC")"
  # 함정: mkfs.ext4는 파일의 빈 구역에 구멍을 뚫는다. nodiscard로 줄어도 inode 표·저널 자리는 그대로 뚫려(실측 134MiB 중 104MiB만 남음)
  # 아래에서 다시 채운다. 채워도 데이터는 그대로다(e2fsck 깨끗함). lazy 초기화를 끈다. 켜면 마운트 뒤 커널이 뒤에서 표를 쓴다.
  mkfs.ext4 -q -F -m 0 -L "$TASK_STATE_LABEL" -U "$uuid" -E nodiscard,lazy_itable_init=0,lazy_journal_init=0 "$tmp" \
    || die "${tmp} 포맷이 실패했다. 이미지를 만들지 않았다. 사람이 ${tmp}를 보고 지운다"
  fallocate -l "$TASK_STATE_BYTES" -- "$tmp" || die "${tmp}를 다시 채우지 못했다. 이미지를 만들지 않았다. 사람이 ${tmp}를 보고 지운다"
  chown "$TASK_STATE_IMAGE_OWNER" "$tmp"
  chmod 0600 "$tmp"
  # UUID 기록을 먼저, 이미지 이름 바꾸기를 마지막에 한다. 중간에 끊기면 "기록만 있음"이 남아 다음 실행이 멈춘다.
  # 빈 이미지가 조용히 생겨 있던 작업 공간을 대신하는 쪽으로 끊기지 않는다.
  (umask 022 && printf '%s\n' "$uuid" >"${TASK_STATE_UUID_FILE}.new") || die "${TASK_STATE_UUID_FILE}.new를 쓰지 못했다"
  mv -- "${TASK_STATE_UUID_FILE}.new" "$TASK_STATE_UUID_FILE"
  mv -- "$tmp" "$TASK_STATE_IMAGE"
  sync -- "$TASK_STATE_IMAGE" "$TASK_STATE_UUID_FILE" "$(dirname "$TASK_STATE_IMAGE")"
  echo "    만듦 ${TASK_STATE_IMAGE}: ${TASK_STATE_BYTES}바이트, ext4, UUID ${uuid} (UUID는 대조용 출력이다. 저장소·공개 기록에 옮기지 않는다)"
}

task_state_volume() {
  local src="$HOST_DIR/task-state/${TASK_STATE_UNIT_NAME}" have_image=false mounted=false p

  log "확인"
  require_cmds fallocate mkfs.ext4 blkid findmnt losetup systemctl stat sync mv chown chmod install find
  # 유닛과 이 값이 어긋나면 다른 파일을 붙이거나 PV가 빈 자리를 본다.
  if ! grep -qxF -- "What=${TASK_STATE_IMAGE}" "$src" || ! grep -qxF -- "Where=${TASK_STATE_MOUNT}" "$src"; then
    die "${src}의 What·Where가 lib.sh 값(${TASK_STATE_IMAGE}, ${TASK_STATE_MOUNT})과 다르다"
  fi
  if [ -e "${TASK_STATE_IMAGE}.new" ] || [ -L "${TASK_STATE_IMAGE}.new" ]; then
    die "${TASK_STATE_IMAGE}.new가 남아 있다. 지난 실행이 끊겼다. 쓰이지 않는 파일인지 사람이 보고 지운다"
  fi
  if [ -e "$TASK_STATE_IMAGE" ] || [ -L "$TASK_STATE_IMAGE" ]; then have_image=true; fi
  if [ "$have_image" = true ]; then
    [ -e "$TASK_STATE_UUID_FILE" ] \
      || die "${TASK_STATE_IMAGE}가 있는데 UUID 기록 ${TASK_STATE_UUID_FILE}이 없다. 포맷하지 않고 멈춘다. 어디서 온 이미지인지 사람이 본다"
    p="$(task_state_file_problems)"
    p+="$(task_state_fs_problems)"
    [ -z "$p" ] || die "있는 이미지가 기대와 다르다. 포맷하지 않고 고치지 않고 멈춘다:"$'\n'"${p}"
  elif [ -e "$TASK_STATE_UUID_FILE" ]; then
    die "UUID 기록 ${TASK_STATE_UUID_FILE}이 있는데 ${TASK_STATE_IMAGE}가 없다. 이미지를 잃었거나 지난 실행이 끊겼다. 빈 이미지로 대신하지 않고 멈춘다"
  fi
  if [ -e "$TASK_STATE_UNIT" ] && ! cmp -s "$src" "$TASK_STATE_UNIT"; then
    die "${TASK_STATE_UNIT}가 Git과 다르다. 도는 마운트를 건드리지 않게 덮지 않고 멈춘다. 왜 다른지 사람이 본다"
  fi
  if [ -n "$(task_state_mount_lines)" ]; then
    [ "$have_image" = true ] || die "${TASK_STATE_MOUNT}에 이미 무언가 마운트돼 있는데 이미지가 없다. 사람이 본다"
    p="$(task_state_mount_problem)"
    [ -z "$p" ] || die "${p}. 바꾸지 않고 멈춘다"
    mounted=true
  else
    # 마운트 전의 자리는 루트 디스크다. 무엇이 있으면 마운트가 가려 안 보이고, 마운트가 빠진 날 그것이 작업 공간으로 드러난다.
    if [ -L "$TASK_STATE_MOUNT" ] || { [ -e "$TASK_STATE_MOUNT" ] && [ ! -d "$TASK_STATE_MOUNT" ]; }; then
      die "${TASK_STATE_MOUNT}가 디렉터리가 아니다(심링크 또는 파일). 바꾸지 않고 멈춘다"
    fi
    if [ -d "$TASK_STATE_MOUNT" ] && [ -n "$(find "$TASK_STATE_MOUNT" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
      die "마운트 안 된 ${TASK_STATE_MOUNT}(루트 디스크 쪽)가 비어 있지 않다. 마운트로 가리지 않고 멈춘다. 사람이 내용을 확인한다"
    fi
  fi

  log "[1/3] 이미지 ${TASK_STATE_IMAGE}"
  if [ "$have_image" = true ]; then
    echo "    이미 있다. 포맷하지 않는다(크기·ext4·UUID 대조 통과)"
  else
    task_state_make_image
    p="$(task_state_file_problems)"
    p+="$(task_state_fs_problems)"
    [ -z "$p" ] || die "만든 이미지가 기대와 다르다:"$'\n'"${p}"
  fi

  log "[2/3] ${TASK_STATE_UNIT_NAME} 켜기"
  if [ -e "$TASK_STATE_UNIT" ]; then
    echo "    그대로 ${TASK_STATE_UNIT}"
  else
    install -m 0644 -o root -g root "$src" "$TASK_STATE_UNIT"
    echo "    ${TASK_STATE_UNIT}"
  fi
  systemctl daemon-reload
  systemctl enable "$TASK_STATE_UNIT_NAME"
  if [ "$mounted" = true ]; then
    echo "    이미 마운트돼 있다"
  else
    if [ ! -e "$TASK_STATE_MOUNT" ]; then mkdir -m 0755 -- "$TASK_STATE_MOUNT"; fi
    systemctl start "$TASK_STATE_UNIT_NAME" \
      || die "${TASK_STATE_UNIT_NAME} 시작이 실패했다. data 디렉터리를 만들지 않았다. systemctl status ${TASK_STATE_UNIT_NAME}와 journalctl -b -k를 본다"
  fi

  log "[3/3] data 디렉터리"
  # 앞 단계와 사이에 마운트가 빠졌으면 루트 디스크에 만들게 된다. 만들기 직전에 다시 본다.
  p="$(task_state_mount_problem)"
  [ -z "$p" ] || die "마운트 확인 실패: ${p}. data 디렉터리를 만들지 않았다"
  # PV는 마운트 지점이 아니라 이 안의 data를 가리킨다. 마운트가 빠지면 경로가 없어 파드가 뜨지 않는다. 루트 디스크로 새지 않는다.
  # 2770: fsGroup 10001과 맞아 kubelet이 볼륨을 다시 훑지 않는다(fsGroupChangePolicy: OnRootMismatch). lost+found는 파드에 보이지 않는다.
  if [ ! -e "$TASK_STATE_DATA" ] && [ ! -L "$TASK_STATE_DATA" ]; then
    install -d -m 2770 -o "${TASK_STATE_DATA_OWNER%:*}" -g "${TASK_STATE_DATA_OWNER#*:}" "$TASK_STATE_DATA"
    echo "    만듦 ${TASK_STATE_DATA}"
  fi
  # 소유·모드가 다르면 고치지 않는다. 비신뢰 코드가 쓰던 공간이라 누가 왜 바꿨는지 사람이 본다.
  p="$(stat_problem "$(stat -c '%u:%g %a %F' -- "$TASK_STATE_DATA")" "$TASK_STATE_DATA_OWNER" 2770 directory "$TASK_STATE_DATA")"
  [ -z "$p" ] || die "${p}. 고치지 않고 멈춘다"

  log "작업 레인 볼륨 준비 완료"
  echo "    ${TASK_STATE_DATA}: ${TASK_STATE_DATA_OWNER} 2770, ${TASK_STATE_BYTES}바이트 이미지 위 ext4"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo -v 뒤 같은 터미널에서. 이미지 UUID는 root만 읽는다)"
}

# ------------------------------------------------------------------------ --tls-monitor
# tailnet TLS 인증서 감시. 타이머가 tag:k8s 기기의 실제 인증서를 확인해 node-exporter textfile로 쓴다.
# 대상은 실행 때 tailscale status에서 찾는다. 저장소에 tailnet 이름도 대상 목록도 두지 않는다.
# --k3s보다 먼저 두는 까닭: node-exporter가 이 디렉터리를 읽는다. 없어도 파드는 뜨지만 수집마다 오류를 남긴다.
# 호스트가 tailnet에 들지 않는 클러스터는 끔 표시만 쓴다(host/lib.sh TLS_MONITOR_DISABLED_LINE). 이미 도는 클러스터에는 따로 실행해도 된다.

tls_monitor() {
  local src dest mode problems

  log "확인"
  require_cmds install systemctl id
  if [ "$TAILNET_JOIN" != "true" ]; then
    install -d -m 0755 -o "${TLS_MONITOR_FILE_OWNER%:*}" -g "${TLS_MONITOR_FILE_OWNER#*:}" "$TLS_MONITOR_DIR"
    printf '%s\n' "$TLS_MONITOR_DISABLED_LINE" >"$TMPD/tailnet_tls.prom"
    install -m 0644 -o "${TLS_MONITOR_FILE_OWNER%:*}" -g "${TLS_MONITOR_FILE_OWNER#*:}" "$TMPD/tailnet_tls.prom" "$TLS_MONITOR_PROM"
    echo "    TAILNET_JOIN=false라 타이머를 깔지 않는다. ${TLS_MONITOR_PROM}에 끔 표시만 쓴다"
    return 0
  fi
  require_cmds tailscale useradd
  [ -x "$TLS_MONITOR_PYTHON" ] || die "${TLS_MONITOR_PYTHON}가 없다. 수집기는 호스트 파이썬으로 돈다"

  log "[1/3] 사용자·디렉터리"
  if ! id -u "$TLS_MONITOR_USER" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin "$TLS_MONITOR_USER"
    echo "    사용자 ${TLS_MONITOR_USER}"
  fi
  # 소유자만 쓰고 node-exporter(uid 65534)는 읽는다.
  install -d -m 0755 -o "${TLS_MONITOR_DIR_OWNER%:*}" -g "${TLS_MONITOR_DIR_OWNER#*:}" "$TLS_MONITOR_DIR"

  log "[2/3] 수집기·유닛 파일"
  install -d -m 0755 -o "${TLS_MONITOR_FILE_OWNER%:*}" -g "${TLS_MONITOR_FILE_OWNER#*:}" "$TLS_MONITOR_LIB"
  while IFS=$'\t' read -r src dest mode; do
    install -m "$mode" -o "${TLS_MONITOR_FILE_OWNER%:*}" -g "${TLS_MONITOR_FILE_OWNER#*:}" "$src" "$dest"
    echo "    ${dest}"
  done < <(tls_monitor_files)

  log "[3/3] 타이머 켜고 한 번 돌리기"
  systemctl daemon-reload
  systemctl enable --now "$TLS_MONITOR_TIMER"
  # oneshot이라 끝날 때까지 기다린다.
  systemctl start "$TLS_MONITOR_SERVICE" || die "${TLS_MONITOR_SERVICE}가 실패했다. journalctl -u ${TLS_MONITOR_SERVICE}"
  problems="$(tls_monitor_output_problems)"
  [ -z "$problems" ] || die "수집 결과에 문제가 있다:"$'\n'"${problems}"

  log "tailnet TLS 감시 설치 완료"
  echo "    끄기: sudo systemctl disable --now ${TLS_MONITOR_TIMER}"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo 없이)"
}

# ----------------------------------------------------------------------- --disk-monitor
# 큰 폴더 묶음의 크기. 타이머가 host/disk-monitor/collect.py의 묶음마다 할당된 바이트를 재서 node-exporter textfile로 쓴다.
# 클러스터별 값이 없다. 폴더가 아직 없는 묶음은 "없음"으로 나가므로 k3s를 깔기 전에 돌려도 된다. 이미 도는 클러스터에는 따로 실행해도 된다.

disk_monitor() {
  local src dest mode problems still_on

  log "확인"
  require_cmds install systemctl id useradd
  [ -x "$DISK_MONITOR_PYTHON" ] || die "${DISK_MONITOR_PYTHON}가 없다. 수집기는 호스트 파이썬으로 돈다"

  log "[1/3] 사용자·디렉터리"
  if ! id -u "$DISK_MONITOR_USER" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin "$DISK_MONITOR_USER"
    echo "    사용자 ${DISK_MONITOR_USER}"
  fi
  # 소유자만 쓰고 node-exporter(uid 65534)는 읽는다.
  install -d -m 0755 -o "${DISK_MONITOR_DIR_OWNER%:*}" -g "${DISK_MONITOR_DIR_OWNER#*:}" "$DISK_MONITOR_DIR"

  log "[2/3] 수집기·유닛 파일"
  install -d -m 0755 -o "${DISK_MONITOR_FILE_OWNER%:*}" -g "${DISK_MONITOR_FILE_OWNER#*:}" "$DISK_MONITOR_LIB"
  while IFS=$'\t' read -r src dest mode; do
    install -m "$mode" -o "${DISK_MONITOR_FILE_OWNER%:*}" -g "${DISK_MONITOR_FILE_OWNER#*:}" "$src" "$dest"
    echo "    ${dest}"
  done < <(disk_monitor_files)

  log "[3/3] 타이머 켜고 한 번 재기"
  systemctl daemon-reload
  systemctl enable --now "$DISK_MONITOR_TIMER"
  echo "    첫 측정을 기다린다. 가장 낮은 우선순위라 오래 걸릴 수 있다. 끊어도 측정은 뒤에서 이어진다"
  # 첫 측정이 실패해도 켜 둔 타이머는 그대로다. 한 번의 실패로 되돌리면 다음 차례에 나을 수 있는 것도 끈다.
  still_on="${DISK_MONITOR_TIMER}는 켜진 채라 다음 차례에 다시 잰다. 끄기: $(disk_monitor_off_command)"
  systemctl start "$DISK_MONITOR_SERVICE" || die "${DISK_MONITOR_SERVICE}가 실패했다. journalctl -u ${DISK_MONITOR_SERVICE}"$'\n'"${still_on}"
  problems="$(disk_monitor_output_problems)"
  [ -z "$problems" ] || die "수집 결과에 문제가 있다:"$'\n'"${problems}"$'\n'"${still_on}"

  log "폴더 묶음 크기 수집 설치 완료"
  echo "    끄기: $(disk_monitor_off_command)"
  echo "          파일을 남기면 node-exporter가 마지막 값을 계속 내보낸다"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo 없이)"
}

# --------------------------------------------------------------------------- --watchdog
# 하드웨어 감시. 호스트가 통째로 멈춰 PID1이 감시 장치를 건드리지 못하면 보드가 재부팅한다. 커널 기록도 남지 않는 멈춤을
# 사람이 돌아올 때까지 두지 않으려는 것이다. 감시 장치가 없는 클러스터(HW_WATCHDOG=false)는 건너뛴다.
# 이미 도는 클러스터에는 따로 실행해도 된다(k3s를 다시 시작하지 않는다).

hw_watchdog() {
  local src dest problems
  local unit_src="${HOST_DIR}/watchdog/${WATCHDOG_SERVICE}" conf_src="${HOST_DIR}/watchdog/${WATCHDOG_CONF_NAME}"

  log "확인"
  if [ "$HW_WATCHDOG" != "true" ]; then
    echo "    HW_WATCHDOG=false라 건너뛴다"
    return 0
  fi
  require_cmds systemctl busctl install grep
  [ -e "$WATCHDOG_ACPI_TABLE" ] \
    || die "ACPI WDAT 표(${WATCHDOG_ACPI_TABLE})가 없다. ${WATCHDOG_MODULE}가 붙을 장치가 없다. 아무것도 바꾸지 않았다"
  # 두 파일에는 모듈 이름과 초가 글자로 있다. lib.sh 값과 어긋나면 다른 모듈을 올리거나 마지막 확인이 다른 초를 기다린다.
  grep -qxF "ExecStart=/usr/sbin/modprobe ${WATCHDOG_MODULE}" "$unit_src" \
    || die "${unit_src}의 ExecStart가 lib.sh WATCHDOG_MODULE(${WATCHDOG_MODULE})과 다르다. 아무것도 바꾸지 않았다"
  grep -qxF "RuntimeWatchdogSec=${WATCHDOG_SEC}s" "$conf_src" \
    || die "${conf_src}에 lib.sh WATCHDOG_SEC과 같은 RuntimeWatchdogSec=${WATCHDOG_SEC}s 줄이 없다. 아무것도 바꾸지 않았다"

  log "[1/3] 유닛·설정 파일"
  while IFS=$'\t' read -r src dest; do
    install -D -m 0644 -o "${WATCHDOG_FILE_OWNER%:*}" -g "${WATCHDOG_FILE_OWNER#*:}" "$src" "$dest"
    echo "    ${dest}"
  done < <(watchdog_files)

  log "[2/3] ${WATCHDOG_MODULE} 올리고 PID1에 ${WATCHDOG_SEC}초 걸기"
  # daemon-reload가 새 유닛과 system.conf.d를 읽는다. 그때 모듈이 없었으면 PID1은 장치를 열지 못한 채 넘어간다.
  systemctl daemon-reload
  systemctl enable --now "$WATCHDOG_SERVICE" || die "${WATCHDOG_SERVICE}를 켜지 못했다. journalctl -u ${WATCHDOG_SERVICE}"
  # 같은 값을 D-Bus로 다시 걸어 장치를 지금 열게 한다. 앞서 손으로 건 값이 있으면 설정 파일이 가려지는데, 이 호출이 그 값도
  # 설정과 같게 만든다. 이 값은 재부팅하면 사라지고, 부팅 때는 설정 파일이 정한다.
  busctl set-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \
    RuntimeWatchdogUSec t "$((WATCHDOG_SEC * 1000000))"

  log "[3/3] 확인"
  problems="$(watchdog_problems)"
  [ -z "$problems" ] || die "감시 장치가 기대와 다르다:"$'\n'"${problems}"

  log "하드웨어 감시 켬"
  echo "    호스트가 멈춰 PID1이 ${WATCHDOG_SEC}초 동안 장치를 건드리지 못하면 보드가 재부팅한다"
  echo "    끄기: sudo busctl set-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager RuntimeWatchdogUSec t 0"
  echo "          그리고 sudo rm ${WATCHDOG_CONF_DIR}/${WATCHDOG_CONF_NAME} && sudo systemctl disable ${WATCHDOG_SERVICE}"
  echo "    다음: host/verify.sh --cluster ${CLUSTER} (sudo 없이)"
}

# ---------------------------------------------------------------------------- --keep-ip
# 정책 규칙(ip rule)을 "IPv4 5270: from all lookup 52" 꼴로 한 줄에 하나씩 낸다. 읽지 못하면 1이다.
policy_rules() {
  local family out
  for family in 4 6; do
    out="$(ip "-${family}" rule show)" || return 1
    [ -z "$out" ] || awk -v family="$family" '{ $1 = $1; print "IPv" family, $0 }' <<<"$out"
  done
}

# $1(policy_rules의 출력)에 있던 규칙 가운데 지금 없는 것을 낸다. 지금 것을 읽지 못하면 1이다.
missing_rules() {
  local now
  now="$(policy_rules)" || return 1
  awk 'NR == FNR { now[$0] = 1; next } !($0 in now)' <(printf '%s\n' "$now") <(printf '%s\n' "$1")
}

# 연결이 끊겨도 노드 IP를 지우지 않고 예비 기본 경로를 두는 networkd 설정(host/keep-ip/의 주석).
# networkctl reconfigure를 부르지 않는다. 노드 IP를 지웠다가 다시 받는다.
keep_ip() {
  local dest dhcp gateway rules gone events problems="" off i=0

  log "확인"
  require_cmds networkctl install ip
  check_network_target
  # metric이 안 적힌 경로는 0이다.
  dhcp="$(ip -4 route show default dev "$NODE_IFACE" proto dhcp | awk '{ m = 0; for (i = 4; i < NF; i++) if ($i == "metric") m = $(i + 1); print $3, m }')" \
    || die "${NODE_IFACE}의 기본 경로를 읽지 못했다. 아무것도 바꾸지 않았다"
  gateway="${dhcp% *}"
  [ "$gateway" = "$NODE_GATEWAY" ] \
    || die "${NODE_IFACE}에 DHCP로 받은 기본 경로의 게이트웨이(${gateway:-없음})가 NODE_GATEWAY(${NODE_GATEWAY})와 다르다. 아무것도 바꾸지 않았다"
  [ "${dhcp##* }" -lt "$(keep_ip_metric)" ] \
    || die "${NODE_IFACE}에 DHCP로 받은 기본 경로의 metric(${dhcp##* })이 예비 경로의 것($(keep_ip_metric))보다 작지 않아 예비 경로가 먼저 쓰인다. 아무것도 바꾸지 않았다"
  rules="$(policy_rules)" || die "정책 규칙(ip rule)을 읽지 못했다. 아무것도 바꾸지 않았다"
  off="끄기 전에: DHCP로 받은 기본 경로가 없으면 아래 명령은 아무것도 하지 않는다. sudo networkctl renew ${NODE_IFACE} 뒤 그 경로가 돌아오면 다시 친다"
  off+=$'\n'"끄기: $(keep_ip_off_command)"
  if [ "$TAILNET_JOIN" = true ]; then
    off+=$'\n'"끈 뒤에: 5초 기다렸다가 ip -4 rule show와 ip -6 rule show에 lookup 52 줄이 하나씩 있는지 본다. 한쪽이라도 없으면 Tailscale의 규칙이 돌아오지 않은 것이다. sudo systemctl restart tailscaled. 그동안 tailnet 접속이 끊기므로 LAN이나 콘솔로 들어와 끈다"
  fi

  log "[1/2] networkd 설정 파일"
  dest="${KEEP_IP_ROOT}$(keep_ip_dropin)"
  keep_ip_render >"$TMPD/keep-ip.conf"
  # 같은 파일은 다시 쓰지 않는다. networkd는 내용이 같아도 inode나 시각이 바뀐 파일을 새 설정으로 보고 링크를 다시 구성한다.
  if cmp -s "$TMPD/keep-ip.conf" "$dest"; then
    echo "    그대로 ${dest}"
  else
    install -D -m 0644 -o "${KEEP_IP_FILE_OWNER%:*}" -g "${KEEP_IP_FILE_OWNER#*:}" "$TMPD/keep-ip.conf" "$dest"
    echo "    ${dest}"
  fi

  log "[2/2] networkctl reload와 확인(${NODE_IFACE})"
  echo "    tailnet으로 접속해 있으면 잠깐 멈출 수 있다. networkd가 Tailscale의 경로 규칙을 지우고 tailscaled가 다시 넣는다"
  # 사라졌다가 1초 안에 돌아온 것은 주소를 거듭 읽어서는 보이지 않는다. 커널의 주소 삭제 알림을 받아 둔다.
  events="$TMPD/addr-events"
  ip -o -4 monitor address dev "$NODE_IFACE" >"$events" &
  ADDR_MONITOR_PID=$!
  sleep 1
  kill -0 "$ADDR_MONITOR_PID" 2>/dev/null || die "ip monitor가 바로 끝나 IP를 지켜볼 수 없다. networkctl reload를 부르지 않았다"$'\n'"${off}"
  networkctl reload || problems+="networkctl reload가 실패했다. journalctl -u systemd-networkd"$'\n'
  # networkd는 링크를 다시 구성할 때 자기가 만들지 않은 정책 규칙을 지운다. 그 규칙을 만든 프로그램이 다시 넣었는지 본다.
  until [ -z "$(keep_ip_problems)" ] && net_settled && gone="$(missing_rules "$rules")" && [ -z "$gone" ]; do
    [ "$i" -lt "$NET_WAIT_MAX" ] || break
    sleep 1
    i=$((i + 1))
  done
  sleep "$KEEP_IP_WATCH"
  kill -0 "$ADDR_MONITOR_PID" 2>/dev/null || problems+="ip monitor가 도중에 끝나 IP가 내내 있었는지 모른다"$'\n'
  kill "$ADDR_MONITOR_PID" 2>/dev/null || true
  wait "$ADDR_MONITOR_PID" 2>/dev/null || true
  ADDR_MONITOR_PID=""

  if ! grep -qxF -- "$NODE_IP" <<<"$(iface_ipv4s)"; then
    problems+="${NODE_IP}가 ${NODE_IFACE}에서 사라져 돌아오지 않았다. networkctl status ${NODE_IFACE}와 공유기 DHCP 예약을 본다"$'\n'
  elif awk -v addr=" inet ${NODE_IP}/" '$1 == "Deleted" && index($0, addr) { f = 1 } END { exit !f }' "$events"; then
    problems+="reload하는 동안 ${NODE_IP}가 사라졌다가 돌아왔다. 파드의 API 연결이 끊겼을 수 있다"$'\n'
  fi
  net_settled || problems+="${NET_WAIT_MAX}초 안에 ${NODE_IFACE}가 configured로 돌아오지 않았다. networkctl status ${NODE_IFACE}"$'\n'
  if ! gone="$(missing_rules "$rules")"; then
    problems+="정책 규칙(ip rule)을 읽지 못해 다른 프로그램의 규칙이 남았는지 모른다"$'\n'
  elif [ -n "$gone" ]; then
    problems+="reload 뒤 정책 규칙이 사라져 돌아오지 않았다. --keep-ip를 다시 돌려도 돌아오지 않고, 그때는 이 대조에 걸리지 않는다:"$'\n'"${gone}"$'\n'
    if grep -qE ' lookup 52( |$)' <<<"$gone"; then
      problems+="52는 Tailscale의 경로 표다. 다시 넣게 한다: sudo systemctl restart tailscaled"$'\n'
    fi
  fi
  problems+="$(keep_ip_problems)"
  [ -z "$problems" ] || die "노드 IP 지키기가 기대와 다르다. 깐 파일은 그대로 있다:"$'\n'"${problems}"$'\n'"${off}"

  log "노드 IP 지키기 켬"
  echo "    ${NODE_IP}가 내내 있었고 ${NODE_IFACE}에 설정과 예비 기본 경로가 실렸다"
  echo "    ${off//$'\n'/$'\n'    }"
  echo "    다음: k3s가 없으면 --k3s, 이미 돌면 host/verify.sh --cluster ${CLUSTER} (sudo 없이)"
}

# ------------------------------------------------------------------------------ main

main() {
  local cluster="" mode=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --cluster) [ "$#" -ge 2 ] || usage; cluster="$2"; shift 2 ;;
      --host-config | --egress | --egress-off | --k3s | --bulk-ssd | --front-raw | --sandbox-profiles | --task-state-volume | --tls-monitor | --disk-monitor | --watchdog | --keep-ip) [ -z "$mode" ] || usage; mode="$1"; shift ;;
      *) usage ;;
    esac
  done
  [ -n "$cluster" ] && [ -n "$mode" ] || usage
  [ "$(id -u)" -eq 0 ] || die "sudo로 실행한다: sudo host/install.sh --cluster ${cluster} ${mode}"
  load_cluster "$cluster"
  require_cmds jq awk sed grep ip cmp git
  # 되돌리기는 host/의 파일을 깔지 않는다. 급할 때 작업 사본이 더러워도 막지 않는다.
  [ "$mode" = "--egress-off" ] || assert_host_tree_clean
  TMPD="$(mktemp -d)"

  log "install ${mode} (cluster=${CLUSTER}, node=${NODE_NAME}, ip=${NODE_IP}, iface=${NODE_IFACE}, tailnet=${TAILNET_JOIN})"
  case "$mode" in
    --host-config) host_config ;;
    --egress) egress_on ;;
    --egress-off) egress_off ;;
    --k3s) k3s_install ;;
    --bulk-ssd) bulk_ssd ;;
    --front-raw) front_raw ;;
    --sandbox-profiles) sandbox_profiles ;;
    --task-state-volume) task_state_volume ;;
    --tls-monitor) tls_monitor ;;
    --disk-monitor) disk_monitor ;;
    --watchdog) hw_watchdog ;;
    --keep-ip) keep_ip ;;
  esac
}

# tools/host-*.test.sh가 check_install_time_keys·k3s_install·apply_services·bulk_ssd·front_raw·sandbox_profiles·task_state_volume·tls_monitor·disk_monitor·hw_watchdog·keep_ip를 쓰려고 source한다. 그때는 main을 돌리지 않는다.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
