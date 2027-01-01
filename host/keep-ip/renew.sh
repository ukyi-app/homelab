#!/usr/bin/env bash
# 인터페이스의 사라진 IPv4 기본 경로를 되살린다. homelab-default-route@<인터페이스>.timer가 돌린다.
# 사용: renew.sh <인터페이스>
#
# IgnoreCarrierLoss=yes면 링크가 내려갔다 와도 DHCP 클라이언트가 다시 묻지 않는다. 커널이 지운 기본 경로는 다음 갱신까지 비어
# 있고 그동안 바깥으로 나가지 못한다.
# 멀쩡할 때 적어 둔 경로를 그대로 다시 넣는다. networkctl renew에만 기대면 답 하나를 놓쳤을 때 DHCP가 다시 묻는 것이 임대 시간에
# 따라 몇 시간 뒤이고, 그 사이 renew를 또 불러도 새로 묻지 않는다.
# reconfigure는 부르지 않는다. 노드 IP를 지웠다가 다시 받는다.
# 읽기가 실패하면 멈춘다. 경로를 못 읽은 것을 "없음"으로 보면 멀쩡한 링크의 경로를 1분마다 건드린다.
set -euo pipefail

[ "$#" -eq 1 ] && [[ "$1" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$ ]] || { echo "사용: renew.sh <인터페이스>" >&2; exit 64; }
iface="$1"
# 유닛의 RuntimeDirectory=가 만든다.
saved="${RUNTIME_DIRECTORY:?}/${iface}"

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
if [ -n "$routes" ]; then
  if ! cmp -s - "$saved" <<<"$routes"; then
    printf '%s\n' "$routes" >"${saved}.tmp"
    mv "${saved}.tmp" "$saved"
  fi
  exit 0
fi

# 적어 둔 경로를 넣는다. 적어 둔 것이 없거나, src가 지금 주소가 아니거나(다른 망에서 적은 것), 커널이 받지 않으면 1이다.
# if 조건에서 불려 set -e가 꺼진다. 실패는 직접 돌려준다.
restore() {
  local line
  local -a route
  [ -s "$saved" ] || return 1
  while IFS= read -r line; do
    [[ "$line" =~ \ src\ ([0-9.]+) ]] || return 1
    grep -qF -- " inet ${BASH_REMATCH[1]}/" <<<"$addrs" || return 1
    read -ra route <<<"$line"
    ip -4 route add "${route[@]}" dev "$iface" || return 1
  done <"$saved"
}

if restore; then
  how="적어 둔 경로를 다시 넣었다"
else
  networkctl renew "$iface"
  how="networkctl renew로 다시 받았다"
fi
for _ in 1 2 3 4 5; do
  routes="$(ip -4 route show default dev "$iface")"
  if [ -n "$routes" ]; then
    echo "${iface}: IPv4 기본 경로가 없어 ${how}"
    exit 0
  fi
  sleep 1
done
echo "${iface}: IPv4 기본 경로를 되살리지 못했다" >&2
exit 1
