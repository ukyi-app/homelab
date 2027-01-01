#!/usr/bin/env bash
# 인터페이스의 사라진 IPv4 기본 경로를 DHCP 갱신으로 되살린다. homelab-default-route@<인터페이스>.timer가 돌린다.
# 사용: renew.sh <인터페이스>
#
# IgnoreCarrierLoss=yes면 링크가 내려갔다 와도 DHCP 클라이언트가 다시 묻지 않는다. 커널이 지운 기본 경로는 다음 갱신까지 비어
# 있고 그동안 바깥으로 나가지 못한다.
# renew만 부른다. reconfigure는 노드 IP를 지웠다가 다시 받는다.
# 읽기가 실패하면 멈춘다. 경로를 못 읽은 것을 "없음"으로 보면 멀쩡한 링크에 1분마다 DHCP 갱신을 보낸다.
set -euo pipefail

[ "$#" -eq 1 ] && [[ "$1" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$ ]] || { echo "사용: renew.sh <인터페이스>" >&2; exit 64; }
iface="$1"

# LOWER_UP이 carrier 1이다. /sys의 carrier 파일은 링크가 내려가 있으면 읽기가 실패해 고장과 가를 수 없다.
link="$(ip -o link show dev "$iface")"
read -r _ _ flags _ <<<"$link"
case "$flags" in
  '<LOWER_UP>' | '<LOWER_UP,'*'>' | '<'*',LOWER_UP>' | '<'*',LOWER_UP,'*'>') ;;
  '<'*'>') exit 0 ;;
  *) echo "${iface}: ip link 출력에서 링크 상태를 읽지 못했다" >&2; exit 1 ;;
esac

addrs="$(ip -o -4 addr show dev "$iface" scope global)"
[ -n "$addrs" ] || exit 0

routes="$(ip -4 route show default dev "$iface")"
[ -z "$routes" ] || exit 0

networkctl renew "$iface"
echo "${iface}: IPv4 기본 경로가 없어 networkctl renew를 불렀다"
