#!/usr/bin/env bash
# 노드 IP 지키기(install.sh --keep-ip, verify.sh check_keep_ip, host/keep-ip/renew.sh)와 drop-in 목록 읽기(lib.sh loaded_dropins)의 시험. ci가 부른다. root·실제 네트워크 없이 돈다.
# ip·networkctl·systemctl은 가짜이고 까는 경로와 링크 상태 파일은 임시 파일이다. 가짜 networkctl reload가 깔린 drop-in의 목록을 systemd 259와
# 같은 꼴(경로를 :로 이음)로 상태 파일에 쓰고, 주소가 사라지는 경우에는 도는 ip monitor의 출력에 커널의 삭제 알림을 넣는다.
# 무선이 끊길 때 IP가 정말 남는지, 유닛의 권한으로 경로를 넣을 수 있는지는 여기서 보지 못한다. 시험 VM에서 본다.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }
is() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: $2 (기대 $3)"; fi; }

TMP="$(mktemp -d)"
trap 'python3 -I -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$TMP"' EXIT
DROPIN_DIR=/etc/systemd/network/10-netplan-wlo1.network.d
DNS_DROPIN="$DROPIN_DIR/10-k3s-node.conf"
DROPIN="$DROPIN_DIR/20-homelab-keep-ip.conf"
TIMER=homelab-default-route@wlo1.timer
SERVICE=homelab-default-route@wlo1.service
IP=192.168.117.15
ROUTE="default via 192.168.117.1 proto dhcp src $IP metric 600"

# --------------------------------------------------------------------------- 가짜 명령
# 상태는 STUB_STATE 아래 파일이다.
#   link·addrs·routes: ip의 답. routes는 "인터페이스<TAB>경로" 줄이고 물은 인터페이스의 것만 낸다. fail: 실패할 읽기(link|addr|route)
#   add: route add가 하는 일(ok, fail: 커널이 받지 않음, gone: 받았지만 곧 사라짐). renew: 갱신이 하는 일(ok, fail, lost: 불렀지만 DHCP 답이 오지 않음)
#   sub: 켠 타이머의 하위 상태. service_start: 서비스 실행의 결과(ok, fail)
#   reload: reload가 하는 일(ok, fail, stale: 답만 하고 새 설정을 싣지 않음, blip: IP가 사라졌다 돌아옴, gone: 사라져 돌아오지 않음)
STUB="$TMP/stub"
mkdir -p "$STUB"
cat >"$STUB/ip" <<'EOF'
#!/usr/bin/env bash
echo "ip $*" >>"$STUB_LOG"
broken() { if grep -qx "$1" "$STUB_STATE/fail"; then echo "Cannot send dump request" >&2; exit 2; fi; }
case "$*" in
  "-o link show dev wlo1") broken link; cat "$STUB_STATE/link" ;;
  "-o -4 addr show dev wlo1" | "-o -4 addr show dev wlo1 scope global") broken addr; cat "$STUB_STATE/addrs" ;;
  "-4 route show default dev wlo1") broken route; awk -F '\t' '$1 == "wlo1" { print $2 }' "$STUB_STATE/routes" ;;
  "-4 route add "*" dev wlo1")
    case "$(cat "$STUB_STATE/add")" in
      ok) args="${*#-4 route add }"; printf 'wlo1\t%s \n' "${args% dev wlo1}" >>"$STUB_STATE/routes" ;;
      fail) echo "Error: Nexthop has invalid gateway." >&2; exit 2 ;;
    esac
    ;;
  "-o -4 monitor address dev wlo1")
    readlink "/proc/$$/fd/1" >"$STUB_STATE/monitor.tmp"
    mv "$STUB_STATE/monitor.tmp" "$STUB_STATE/monitor"
    exec "$REAL_SLEEP" 60
    ;;
  *) echo "가짜 ip가 모르는 인자: $*" >&2; exit 9 ;;
esac
EOF
cat >"$STUB/networkctl" <<'EOF'
#!/usr/bin/env bash
echo "networkctl $*" >>"$STUB_LOG"
case "$*" in
  "renew wlo1")
    case "$(cat "$STUB_STATE/renew")" in
      ok) printf 'wlo1\tdefault via 192.168.117.1 proto dhcp src 192.168.117.15 metric 600 \n' >>"$STUB_STATE/routes" ;;
      fail) echo "Failed to renew" >&2; exit 1 ;;
    esac
    ;;
  "--no-legend list wlo1") echo "  3 wlo1 wlan routable $(cat "$STUB_STATE/setup")" ;;
  reload)
    how="$(cat "$STUB_STATE/reload")"
    [ "$how" != fail ] || { echo "Failed to reload network settings" >&2; exit 1; }
    # monitor가 출력 파일을 열 때까지 기다린다. 부르는 쪽이 monitor를 띄우지 않았으면 상한 뒤 그대로 간다.
    for _ in $(seq 100); do [ ! -e "$STUB_STATE/monitor" ] || break; "$REAL_SLEEP" 0.05; done
    event="3: wlo1    inet 192.168.117.15/24 metric 600 brd 192.168.117.255 scope global dynamic wlo1\\       valid_lft 3600sec preferred_lft 3600sec"
    case "$how" in
      blip | gone) if [ -e "$STUB_STATE/monitor" ]; then echo "Deleted $event" >>"$(cat "$STUB_STATE/monitor")"; fi ;;
    esac
    # 임대를 다시 받기만 해도 삭제 아닌 알림은 온다.
    if [ "$how" != gone ] && [ -e "$STUB_STATE/monitor" ]; then echo "$event" >>"$(cat "$STUB_STATE/monitor")"; fi
    [ "$how" != gone ] || : >"$STUB_STATE/addrs"
    if [ "$how" != stale ]; then
      list=""
      for f in "$STUB_ROOT"/etc/systemd/network/10-netplan-wlo1.network.d/*.conf; do list+="${list:+:}${f#"$STUB_ROOT"}"; done
      sed -i "s|^NETWORK_FILE_DROPINS=.*|NETWORK_FILE_DROPINS=\"$list\"|" "$STUB_LINK_STATE"
    fi
    ;;
  *) echo "가짜 networkctl이 모르는 인자: $*" >&2; exit 9 ;;
esac
EOF
cat >"$STUB/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >>"$STUB_LOG"
case "$1 ${!#}" in
  "daemon-reload daemon-reload") ;;
  "enable homelab-default-route@wlo1.timer")
    [ ! -e "$STUB_STATE/enable_fail" ] || exit 1
    echo enabled >"$STUB_STATE/enabled"
    case " $* " in *" --now "*) cp "$STUB_STATE/sub" "$STUB_STATE/sub_now" ;; esac
    ;;
  "start homelab-default-route@wlo1.service") [ "$(cat "$STUB_STATE/service_start")" = ok ] ;;
  "show homelab-default-route@wlo1.timer")
    [ "$*" = "show -p SubState --value homelab-default-route@wlo1.timer" ] || exit 9
    cat "$STUB_STATE/sub_now"
    ;;
  "is-enabled homelab-default-route@wlo1.timer") cat "$STUB_STATE/enabled"; grep -qx enabled "$STUB_STATE/enabled" ;;
  "is-failed homelab-default-route@wlo1.service") cat "$STUB_STATE/service"; grep -qx failed "$STUB_STATE/service" ;;
  *) echo "가짜 systemctl이 모르는 인자: $*" >&2; exit 9 ;;
esac
EOF
printf '#!/usr/bin/env bash\n' >"$STUB/sleep"
chmod +x "$STUB"/*
REAL_SLEEP="$(command -v sleep)"
export REAL_SLEEP ROOT STUB
: >"$TMP/kubeconfig"
export KUBECONFIG="$TMP/kubeconfig"

# 안쪽 실행. 따로 띄운 bash로 돈다. ( ... ) || 안에서는 set -e가 꺼져 실제 실행과 달라진다.
cat >"$TMP/inner.sh" <<'EOF'
set -euo pipefail
for c in ip networkctl systemctl sleep; do
  [ "$(command -v "$c")" = "$STUB/$c" ] || { echo "가짜 $c가 아니다. 멈춘다" >&2; exit 99; }
done
case "$1" in
  renew) exec bash --noprofile --norc "$ROOT/host/keep-ip/renew.sh" "${@:3}" ;;
  install | dropins_loaded) . "$ROOT/host/install.sh" ;;
  verify) . "$ROOT/host/verify.sh" ;;
  preflight) . "$ROOT/host/preflight.sh" ;;
  loaded_dropins) . "$ROOT/host/lib.sh" ;;
esac
load_cluster prod
link_state_file() { printf '%s' "$STUB_LINK_STATE"; }
KEEP_IP_ROOT="$2/root"
KEEP_IP_FILE_OWNER="$(id -u):$(id -g)"
NET_WAIT_MAX=1
case "$1" in
  install) TMPD="$2/tmpd"; mkdir "$TMPD"; keep_ip ;;
  verify) check_keep_ip; finish ;;
  preflight) check_link_dns; [ "$FAILS" -eq 0 ] ;;
  dropins_loaded) NET_DROPINS="$(network_dropin_targets)"; dropins_loaded ;;
  loaded_dropins) loaded_dropins ;;
esac
EOF

# run <install|verify|renew|preflight|dropins_loaded|loaded_dropins> <폴더> [인자...]
run() {
  local rc=0
  PATH="$STUB:$PATH" STUB_STATE="$2/state" STUB_LOG="$2/log" STUB_LINK_STATE="$2/link" STUB_ROOT="$2/root" RUNTIME_DIRECTORY="$2/run" \
    bash --noprofile --norc "$TMP/inner.sh" "$@" >"$2/out" 2>&1 || rc=$?
  echo "$rc" >"$2/rc"
}

# 이미 --host-config를 한 호스트: DNS drop-in이 깔려 있고 링크에 실려 있다.
new_case() {
  local d="$TMP/$1"
  mkdir -p "$d/state" "$d/run" "$d/root$DROPIN_DIR"
  : >"$d/log"
  : >"$d/state/fail"
  echo '3: wlo1: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DORMANT group default qlen 1000\    link/ether 02:00:00:00:00:01 brd ff:ff:ff:ff:ff:ff' >"$d/state/link"
  echo "3: wlo1    inet $IP/24 metric 600 brd 192.168.117.255 scope global dynamic wlo1\\       valid_lft 3600sec preferred_lft 3600sec" >"$d/state/addrs"
  printf 'wlo1\t%s \n' "$ROUTE" >"$d/state/routes"
  echo ok >"$d/state/add"
  echo ok >"$d/state/renew"
  echo ok >"$d/state/reload"
  echo configured >"$d/state/setup"
  echo disabled >"$d/state/enabled"
  echo waiting >"$d/state/sub"
  echo dead >"$d/state/sub_now"
  echo ok >"$d/state/service_start"
  echo inactive >"$d/state/service"
  printf '[DHCPv4]\nUseDNS=false\n' >"$d/root$DNS_DROPIN"
  printf '[Match]\nName=wlo1\n' >"$d/10-netplan-wlo1.network"
  printf 'NETWORK_FILE=%s\nNETWORK_FILE_DROPINS="%s"\nDNS=\n' "$d/10-netplan-wlo1.network" "$DNS_DROPIN" >"$d/link"
  printf '%s' "$d"
}

expect() {
  local desc="$1" d="$2" c bad=""
  shift 2
  for c in "$@"; do
    case "$c" in
      rc:*) [ "$(cat "$d/rc")" = "${c#rc:}" ] || bad+=" 종료 $(cat "$d/rc")(기대 ${c#rc:})" ;;
      out:*) grep -qF -- "${c#out:}" "$d/out" || bad+=" 출력에 없음: ${c#out:}" ;;
      '!out:'*) if grep -qF -- "${c#!out:}" "$d/out"; then bad+=" 출력에 있음: ${c#!out:}"; fi ;;
      quiet) [ ! -s "$d/out" ] || bad+=" 출력이 비어 있지 않음" ;;
      log:*) grep -qF -- "${c#log:}" "$d/log" || bad+=" 호출 없음: ${c#log:}" ;;
      '!log:'*) if grep -qF -- "${c#!log:}" "$d/log"; then bad+=" 호출 있음: ${c#!log:}"; fi ;;
      *) bad+=" 모르는 조건: ${c}" ;;
    esac
  done
  if [ -z "$bad" ]; then pass "$desc"; else fail "${desc}:${bad} / $(cat "$d/out")"; fi
}

# 깔린 파일의 경로·모드·inode·시각. 다시 쓰면 달라진다.
tree() { find "$1/root" -type f -printf '%P %m %i %T@\n' | LC_ALL=C sort; }

# ------------------------------------------------------------------------------ renew.sh
NO_CARRIER='3: wlo1: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DOWN mode DORMANT group default qlen 1000'

D="$(new_case r-ok)"
run renew "$D" wlo1
expect "renew: 기본 경로가 있으면 적어 두기만 한다" "$D" rc:0 quiet "!log:networkctl" "!log:route add"
is "renew: 적어 둔 것은 그 경로 줄이다" "$(cat "$D/run/wlo1")" "$ROUTE "
before="$(stat -c '%i %y' "$D/run/wlo1")"
run renew "$D" wlo1
is "renew: 경로가 그대로면 다시 적지 않는다" "$(stat -c '%i %y' "$D/run/wlo1")" "$before"
printf 'wlo1\tdefault via 192.168.117.254 proto dhcp src %s metric 600 \n' "$IP" >"$D/state/routes"
run renew "$D" wlo1
is "renew: 경로가 바뀌면 새로 적는다" "$(cat "$D/run/wlo1")" "default via 192.168.117.254 proto dhcp src $IP metric 600 "

# 멀쩡할 때 한 번 돈 뒤 기본 경로가 사라진 호스트.
lost_case() {
  local d
  d="$(new_case "$1")"
  printf '%s \n' "$ROUTE" >"$d/run/wlo1"
  : >"$d/state/routes"
  printf '%s' "$d"
}
D="$(lost_case r-restore)"
run renew "$D" wlo1
expect "renew: 기본 경로가 사라지면 적어 둔 그대로 다시 넣는다(DHCP에 묻지 않는다)" "$D" rc:0 "log:ip -4 route add $ROUTE dev wlo1" "!log:networkctl" \
  "out:wlo1: IPv4 기본 경로가 없어 적어 둔 경로를 다시 넣었다"
is "renew: 남기는 줄은 하나다" "$(wc -l <"$D/out")" 1

D="$(lost_case r-other)"
printf 'eth9\tdefault via 198.51.100.1 proto dhcp metric 100 \n' >"$D/state/routes"
run renew "$D" wlo1
expect "renew: 다른 인터페이스에만 기본 경로가 있으면 되살린다" "$D" rc:0 "log:ip -4 route add $ROUTE dev wlo1"

D="$(new_case r-nosaved)"
: >"$D/state/routes"
run renew "$D" wlo1
expect "renew: 적어 둔 것이 없으면 DHCP 갱신을 부른다" "$D" rc:0 "log:networkctl renew wlo1" "!log:route add" "!log:reconfigure" "out:없어 networkctl renew로 다시 받았다"

D="$(lost_case r-othersrc)"
sed -i "s/src $IP /src 192.168.117.1 /" "$D/run/wlo1"
run renew "$D" wlo1
expect "renew: 적어 둔 src가 지금 주소가 아니면 넣지 않고 DHCP 갱신을 부른다" "$D" rc:0 "log:networkctl renew wlo1" "!log:route add"

D="$(lost_case r-refused)"
echo fail >"$D/state/add"
run renew "$D" wlo1
expect "renew: 커널이 경로를 받지 않으면 DHCP 갱신을 부른다" "$D" rc:0 "log:route add" "log:networkctl renew wlo1" "out:없어 networkctl renew로 다시 받았다"

D="$(lost_case r-vanish)"
echo gone >"$D/state/add"
run renew "$D" wlo1
expect "renew: 넣은 경로가 남아 있지 않으면 실패한다" "$D" rc:1 "out:wlo1: IPv4 기본 경로를 되살리지 못했다" "!out:다시 넣었다"

D="$(new_case r-lost)"
: >"$D/state/routes"
echo lost >"$D/state/renew"
run renew "$D" wlo1
expect "renew: 갱신을 불러도 경로가 오지 않으면 실패한다" "$D" rc:1 "log:networkctl renew wlo1" "out:wlo1: IPv4 기본 경로를 되살리지 못했다" "!out:다시 받았다"

D="$(lost_case r-carrier)"
echo "$NO_CARRIER" >"$D/state/link"
run renew "$D" wlo1
expect "renew: carrier가 0이면 아무 일도 하지 않는다" "$D" rc:0 quiet "!log:networkctl" "!log:route add"

D="$(lost_case r-down)"
echo '3: wlo1: <BROADCAST,MULTICAST> mtu 1500 qdisc noqueue state DOWN mode DORMANT group default qlen 1000' >"$D/state/link"
run renew "$D" wlo1
expect "renew: 링크가 내려가 있으면 고장이 아니라 할 일이 없는 것이다" "$D" rc:0 quiet "!log:networkctl" "!log:route add"

D="$(lost_case r-noaddr)"
: >"$D/state/addrs"
run renew "$D" wlo1
expect "renew: 주소가 없으면 아무 일도 하지 않는다(DHCP가 이미 묻고 있다)" "$D" rc:0 quiet "!log:networkctl" "!log:route add"

for what in link addr route; do
  D="$(lost_case "r-fail-$what")"
  echo "$what" >"$D/state/fail"
  run renew "$D" wlo1
  expect "renew: $what 읽기가 실패하면 아무것도 건드리지 않고 실패한다" "$D" rc:2 "out:Cannot send dump request" "!log:networkctl" "!log:route add"
done

D="$(lost_case r-garbled)"
echo 'wlo1 UP' >"$D/state/link"
run renew "$D" wlo1
expect "renew: 링크 상태를 알아볼 수 없으면 실패한다" "$D" rc:1 "out:링크 상태를 읽지 못했다" "!log:networkctl" "!log:route add"

D="$(new_case r-renewfail)"
: >"$D/state/routes"
echo fail >"$D/state/renew"
run renew "$D" wlo1
expect "renew: 갱신을 부르지 못하면 실패한다" "$D" rc:1 "out:Failed to renew" "!out:다시 받았다"

D="$(new_case r-usage)"
run renew "$D"
expect "renew: 인자가 없으면 사용법" "$D" rc:64 "out:사용: renew.sh" "!log:ip"
run renew "$D" --all
expect "renew: 옵션 모양의 인자도 사용법" "$D" rc:64 "out:사용: renew.sh" "!log:ip"

# ------------------------------------------------------------------------------ install
D="$(new_case first)"
run install "$D"
expect "설치: 통과, 타이머를 켜고 reload만 한다" "$D" rc:0 "log:systemctl daemon-reload" "log:systemctl enable --now $TIMER" \
  "log:networkctl reload" "log:systemctl start $SERVICE" "!log:reconfigure" "!log:renew" "out:노드 IP 지키기 켬" "out:끄기: sudo rm -f $DROPIN &&" "out:k3s가 없으면 --k3s"
if cmp -s "$ROOT/host/keep-ip/20-homelab-keep-ip.conf" "$D/root$DROPIN" \
  && cmp -s "$ROOT/host/keep-ip/renew.sh" "$D/root/usr/local/lib/homelab/default-route/renew.sh" \
  && cmp -s "$ROOT/host/keep-ip/homelab-default-route@.service" "$D/root/etc/systemd/system/homelab-default-route@.service" \
  && cmp -s "$ROOT/host/keep-ip/homelab-default-route@.timer" "$D/root/etc/systemd/system/homelab-default-route@.timer"; then
  pass "설치: 파일이 Git과 같다"
else
  fail "설치: 파일이 Git과 다르다"
fi
is "설치: 깐 파일과 모드는 이 넷이고 DNS drop-in은 그대로다" "$(cd "$D/root" && find . -type f ! -path ".$DNS_DROPIN" -printf '%P %m\n' | LC_ALL=C sort | paste -sd '|')|$(paste -sd ' ' "$D/root$DNS_DROPIN")" \
  "${DROPIN#/} 644|etc/systemd/system/homelab-default-route@.service 644|etc/systemd/system/homelab-default-route@.timer 644|usr/local/lib/homelab/default-route/renew.sh 755|[DHCPv4] UseDNS=false"
run verify "$D"
expect "verify: 설치 뒤 통과" "$D" rc:0 "out:wlo1에 IgnoreCarrierLoss=yes가 실려 있다" "out:${TIMER}가 되풀이해 돈다(enabled, waiting)" "!out:FAIL"
# 실제 systemd 259.9가 두 drop-in을 적는 꼴이다.
is "가짜 networkd가 적는 목록은 실제와 같은 꼴이다" "$(grep DROPINS "$D/link")" \
  'NETWORK_FILE_DROPINS="/etc/systemd/network/10-netplan-wlo1.network.d/10-k3s-node.conf:/etc/systemd/network/10-netplan-wlo1.network.d/20-homelab-keep-ip.conf"'
run preflight "$D"
expect "preflight --after: drop-in이 둘이어도 DNS drop-in을 찾는다" "$D" rc:0 "out:drop-in 로드됨: $DNS_DROPIN" "!out:FAIL"
run dropins_loaded "$D"
expect "--host-config: drop-in이 둘이어도 실린 것으로 본다(아니면 링크를 재구성한다)" "$D" rc:0

before="$(tree "$D")"
: >"$D/log"
run install "$D"
expect "설치: 두 번째도 통과하고 파일을 다시 쓰지 않는다" "$D" rc:0 "out:그대로 $D/root$DROPIN" "out:노드 IP 지키기 켬" "!log:reconfigure"
is "설치: 두 번째에 inode와 시각이 그대로다(바뀌면 networkd가 링크를 다시 구성한다)" "$(tree "$D")" "$before"

# 대상이 다르면 아무것도 바꾸지 않는다.
untouched() { is "$1" "$(tree "$2")|$(grep -cE 'systemctl|networkctl' "$2/log" || true)" "$3|0"; }
D="$(new_case t-netfile)"
before="$(tree "$D")"
printf '[Match]\nName=wlo1\n' >"$D/20-other.network"
sed -i 's/^NETWORK_FILE=.*10-netplan-wlo1/NETWORK_FILE='"${D//\//\\/}"'\/20-other/' "$D/link"
run install "$D"
expect "설치: 링크의 .network 이름이 다르면 멈춘다" "$D" rc:1 "out:($D/20-other.network)와 맞지 않는다"
untouched "설치: .network가 다르면 바꾼 것이 없다" "$D" "$before"

# networkd가 들고 있는 .network가 디스크에서 사라졌거나 비었으면 reload가 링크를 놓는다.
for how in gone empty; do
  D="$(new_case "t-netfile-$how")"
  before="$(tree "$D")"
  if [ "$how" = gone ]; then rm "$D/10-netplan-wlo1.network"; else : >"$D/10-netplan-wlo1.network"; fi
  run install "$D"
  expect "설치: .network가 디스크에 없거나 비었으면 멈춘다($how)" "$D" rc:1 "out:10-netplan-wlo1.network가 디스크에 없거나 비어 있다"
  untouched "설치: .network가 없거나 비면 바꾼 것이 없다($how)" "$D" "$before"
done

D="$(new_case t-ip)"
before="$(tree "$D")"
sed -i "s/$IP/192.168.117.99/" "$D/state/addrs"
run install "$D"
expect "설치: 노드 IP가 이 호스트의 것이 아니면 멈춘다" "$D" rc:1 "out:노드 IP ${IP}가 wlo1에 없다"
untouched "설치: 노드 IP가 다르면 바꾼 것이 없다" "$D" "$before"

# 타이머가 되풀이해 도는 것을 보기 전에는 networkd 설정이 디스크에도 없다. 있으면 다음 부팅에 타이머 없이 켜진다.
no_dropin() { if [ -e "$2/root$DROPIN" ]; then fail "$1: ${DROPIN}가 깔렸다"; else pass "$1"; fi; }
D="$(new_case i-enable)"
touch "$D/state/enable_fail"
run install "$D"
expect "설치: 타이머를 못 켜면 reload하지 않고 멈춘다" "$D" rc:1 "out:${TIMER}를 켜지 못했다" "!log:networkctl reload" "out:끄기:"
no_dropin "설치: 타이머를 못 켜면 networkd 설정을 깔지 않는다" "$D"

D="$(new_case i-service)"
echo fail >"$D/state/service_start"
run install "$D"
expect "설치: 스크립트가 실패하면 reload하지 않고 멈춘다" "$D" rc:1 "out:${SERVICE}가 실패했다" "!log:networkctl reload" "out:끄기:"
no_dropin "설치: 스크립트가 실패하면 networkd 설정을 깔지 않는다" "$D"

D="$(new_case i-elapsed)"
echo elapsed >"$D/state/sub"
run install "$D"
expect "설치: 타이머에 다음 예약이 없으면 reload하지 않고 멈춘다" "$D" rc:1 "out:${TIMER}에 다음 실행 예약이 없다(enabled, elapsed)" "!log:networkctl reload" "out:끄기:"
no_dropin "설치: 타이머에 다음 예약이 없으면 networkd 설정을 깔지 않는다" "$D"

D="$(new_case i-blip)"
echo blip >"$D/state/reload"
run install "$D"
expect "설치: reload하는 동안 IP가 사라졌다 돌아와도 실패한다" "$D" rc:1 "out:reload하는 동안 ${IP}가 사라졌다가 돌아왔다" "out:끄기:" "!log:reconfigure" "!out:지키기 켬"

D="$(new_case i-gone)"
echo gone >"$D/state/reload"
run install "$D"
expect "설치: reload 뒤 IP가 돌아오지 않으면 실패한다" "$D" rc:1 "out:${IP}가 wlo1에서 사라져 돌아오지 않았다" "out:끄기:" "!log:reconfigure"

D="$(new_case i-stale)"
echo stale >"$D/state/reload"
run install "$D"
expect "설치: reload가 성공해도 설정이 실리지 않았으면 실패한다" "$D" rc:1 "out:wlo1에 drop-in이 실리지 않았다: $DROPIN" "!out:지키기 켬"

D="$(new_case i-reloadfail)"
echo fail >"$D/state/reload"
run install "$D"
expect "설치: reload가 실패하면 실패한다" "$D" rc:1 "out:networkctl reload가 실패했다" "out:끄기:"

D="$(new_case i-setup)"
echo configuring >"$D/state/setup"
run install "$D"
expect "설치: 링크가 configured로 돌아오지 않으면 실패한다" "$D" rc:1 "out:wlo1가 configured로 돌아오지 않았다" "!out:사라졌다"

# 이름이 뒤인 drop-in이 값을 되돌리면 우리 파일이 멀쩡해도 듣지 않는다. 무관한 drop-in은 괜찮다.
for pair in "IgnoreCarrierLoss=5s:1:IgnoreCarrierLoss가 yes가 아니다(5s)" "LLMNR=no:0:지키기 켬"; do
  IFS=: read -r line rc text <<<"$pair"
  D="$(new_case "i-late-$rc")"
  printf '[Network]\n%s\n' "$line" >"$D/root$DROPIN_DIR/90-late.conf"
  run install "$D"
  expect "설치: 뒤 drop-in이 ${line}이면 종료 ${rc}" "$D" "rc:$rc" "out:$text"
done

# ------------------------------------------------------------------------ drop-in 목록
D="$(new_case d-escaped)"
sed -i 's|^NETWORK_FILE_DROPINS=.*|NETWORK_FILE_DROPINS="/etc/systemd/network/a\\x3ab.conf:/etc/systemd/network/c d.conf"|' "$D/link"
run loaded_dropins "$D"
is "목록: 경로 속의 :와 공백을 가른다" "$(paste -sd '|' "$D/out")" "/etc/systemd/network/a:b.conf|/etc/systemd/network/c d.conf"
D="$(new_case d-empty)"
sed -i 's|^NETWORK_FILE_DROPINS=.*|NETWORK_FILE_DROPINS=""|' "$D/link"
run loaded_dropins "$D"
expect "목록: 실린 것이 없으면 빈 출력이다" "$D" rc:0 quiet
run dropins_loaded "$D"
expect "--host-config: DNS drop-in이 목록에 없으면 실리지 않은 것으로 본다" "$D" rc:1
run preflight "$D"
expect "preflight --after: DNS drop-in이 목록에 없으면 실패" "$D" rc:1 "out:wlo1에 drop-in이 로드되지 않았다: $DNS_DROPIN (로드됨: 없음)"
sed -i '/^NETWORK_FILE_DROPINS=/d' "$D/link"
run loaded_dropins "$D"
expect "목록: 키가 없으면 빈 목록이 아니라 실패다" "$D" rc:1 quiet

# ------------------------------------------------------------------------------- verify
D="$(new_case v-none)"
run verify "$D"
expect "verify: 설치 전이면 실패하고 명령을 알린다" "$D" rc:1 "out:sudo host/install.sh --cluster prod --keep-ip" \
  "out:wlo1에 drop-in이 실리지 않았다: $DROPIN" "out:${TIMER}가 켜져 있지 않거나 다음 실행 예약이 없다(disabled, dead)"

installed() {
  local d
  d="$(new_case "$1")"
  run install "$d"
  printf '%s' "$d"
}
# 파일을 깔고 reload하기 전에 carrier가 바뀌면 networkd가 옛 목록 그대로 상태 파일을 새로 쓴다. 상태 파일이 더 새것이어도 실린 것이 아니다.
D="$(installed v-notloaded)"
sed -i "s|^NETWORK_FILE_DROPINS=.*|NETWORK_FILE_DROPINS=\"$DNS_DROPIN\"|" "$D/link"
run verify "$D"
expect "verify: 상태 파일이 더 새것이어도 drop-in이 목록에 없으면 실패" "$D" rc:1 "out:wlo1에 drop-in이 실리지 않았다: $DROPIN" "!out:실려 있다"

for state in waiting:0 running:0 elapsed:1 dead:1; do
  D="$(installed "v-timer-${state%:*}")"
  echo "${state%:*}" >"$D/state/sub_now"
  run verify "$D"
  if [ "${state#*:}" = 0 ]; then text="되풀이해 돈다(enabled, ${state%:*})"; else text="켜져 있지 않거나 다음 실행 예약이 없다(enabled, ${state%:*})"; fi
  expect "verify: 타이머가 ${state%:*}이면 종료 ${state#*:}" "$D" "rc:${state#*:}" "out:${TIMER}가 $text"
done

D="$(installed v-service)"
echo failed >"$D/state/service"
run verify "$D"
expect "verify: 마지막 실행이 실패했으면 실패" "$D" rc:1 "out:${SERVICE}의 마지막 실행이 실패했다"

# ------------------------------------------------------------------------- 사본끼리의 짝
cat >"$TMP/pairs.sh" <<'EOF'
set -euo pipefail
. "$ROOT/host/$1"
load_cluster prod
"${@:2}"
EOF
ask() { bash --noprofile --norc "$TMP/pairs.sh" "$@"; }
unit="$ROOT/host/keep-ip/homelab-default-route@.service"
is "유닛이 lib.sh가 까는 스크립트를 인터페이스 이름으로 부른다" "$(sed -n 's/^ExecStart=//p' "$unit")" \
  "$(ask lib.sh default_route_files | awk -F '\t' '$2 ~ /\/renew\.sh$/ { print $2 }') %i"
is "유닛의 권한은 경로를 넣는 것 하나다" "$(grep -E '^(CapabilityBoundingSet|AmbientCapabilities|User)=' "$unit" | paste -sd '|')" "CapabilityBoundingSet=CAP_NET_ADMIN"
is "적어 둔 경로가 실행 사이에 남는다" "$(grep '^RuntimeDirectory' "$unit" | paste -sd '|')" "RuntimeDirectory=homelab-default-route|RuntimeDirectoryPreserve=yes"
is "타이머는 부팅 1분 뒤와 그 뒤 1분마다 돈다" "$(grep '^On' "$ROOT/host/keep-ip/homelab-default-route@.timer" | paste -sd '|')" "OnBootSec=1min|OnUnitActiveSec=1min"
is "networkd 설정은 값 하나다" "$(grep -vE '^(#|$)' "$ROOT/host/keep-ip/20-homelab-keep-ip.conf" | paste -sd '|')" "[Network]|IgnoreCarrierLoss=yes"
is "--host-config가 까는 파일에는 IgnoreCarrierLoss가 없다(타이머 없이 켜진다)" "$(grep -rl '^IgnoreCarrierLoss' "$ROOT/host/etc" || true)" ""
off="$(ask lib.sh keep_ip_off_command)"
is "끄는 명령" "$off" "sudo rm -f $DROPIN && sudo networkctl reload && sudo systemctl disable --now $TIMER"
is "런북 bootstrap.md의 끄는 명령이 install.sh의 안내와 같다" \
  "$(grep '^sudo rm -f .*20-homelab-keep-ip' "$ROOT/docs/runbooks-public/bootstrap.md" | sed 's/<인터페이스>/wlo1/g')" "$off"
for pair in "install.sh:--keep-ip) keep_ip" "verify.sh:check_keep_ip;"; do
  if grep -qF -- "${pair#*:}" <<<"$(ask "${pair%%:*}" declare -f main | tr -s ' \n' ' ')"; then
    pass "${pair%%:*} main이 부른다: ${pair#*:}"
  else
    fail "${pair%%:*} main에 없다: ${pair#*:}"
  fi
done

printf 'host-keep-ip: '
if [ "$FAILS" -eq 0 ]; then
  echo "${CASES}건 통과"
else
  echo "${FAILS}/${CASES}건 실패" >&2
  exit 1
fi
