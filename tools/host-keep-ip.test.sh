#!/usr/bin/env bash
# 노드 IP 지키기(install.sh --keep-ip, verify.sh check_keep_ip, host/default-route/renew.sh)의 시험. ci가 부른다. root·실제 네트워크 없이 돈다.
# ip·networkctl·systemctl은 가짜이고 까는 경로와 링크 상태 파일은 임시 파일이다. 가짜 networkctl reload가 상태 파일을 다시 쓰고,
# 주소가 사라지는 경우에는 도는 ip monitor의 출력에 커널의 삭제 알림을 넣는다.
# 무선이 끊길 때 IP가 정말 남는지, 유닛의 권한으로 renew가 되는지는 여기서 보지 못한다. 시험 VM에서 본다.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAILS=0
CASES=0
pass() { CASES=$((CASES + 1)); printf 'ok   %s\n' "$*"; }
fail() { CASES=$((CASES + 1)); FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*" >&2; }
is() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: $2 (기대 $3)"; fi; }

TMP="$(mktemp -d)"
trap 'python3 -I -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$TMP"' EXIT
DROPIN=/etc/systemd/network/10-netplan-wlo1.network.d/10-k3s-node.conf
TIMER=homelab-default-route@wlo1.timer
SERVICE=homelab-default-route@wlo1.service
IP=192.168.117.15

# --------------------------------------------------------------------------- 가짜 명령
# 상태는 STUB_STATE 아래 파일이다.
#   link·addrs·routes: ip의 답. routes는 "인터페이스<TAB>경로" 줄이고 물은 인터페이스의 것만 낸다. fail: 실패할 읽기(link|addr|route)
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
  "renew wlo1") [ ! -e "$STUB_STATE/renew_fail" ] || { echo "Failed to renew" >&2; exit 1; } ;;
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
    [ "$how" = stale ] || touch "$STUB_LINK_STATE"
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
    case " $* " in *" --now "*) echo active >"$STUB_STATE/active" ;; esac
    ;;
  "is-enabled homelab-default-route@wlo1.timer") cat "$STUB_STATE/enabled"; grep -qx enabled "$STUB_STATE/enabled" ;;
  "is-active homelab-default-route@wlo1.timer") cat "$STUB_STATE/active"; grep -qx active "$STUB_STATE/active" ;;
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
  renew) exec bash --noprofile --norc "$ROOT/host/default-route/renew.sh" "${@:3}" ;;
  install) . "$ROOT/host/install.sh" ;;
  verify) . "$ROOT/host/verify.sh" ;;
esac
load_cluster prod
link_state_file() { printf '%s' "$STUB_LINK_STATE"; }
KEEP_IP_ROOT="$2/root"
KEEP_IP_FILE_OWNER="$(id -u):$(id -g)"
NET_WAIT_MAX=1
case "$1" in
  install) TMPD="$2/tmpd"; mkdir "$TMPD"; keep_ip ;;
  verify) check_keep_ip; finish ;;
esac
EOF

# run <install|verify|renew> <폴더> [인자...]
run() {
  local rc=0
  PATH="$STUB:$PATH" STUB_STATE="$2/state" STUB_LOG="$2/log" STUB_LINK_STATE="$2/link" \
    bash --noprofile --norc "$TMP/inner.sh" "$@" >"$2/out" 2>&1 || rc=$?
  echo "$rc" >"$2/rc"
}

# 이미 --host-config를 한 호스트: 같은 이름의 drop-in이 값 없이 깔려 있고, 링크 상태 파일에는 그 이름이 벌써 실려 있다.
new_case() {
  local d="$TMP/$1"
  mkdir -p "$d/state" "$d/root$(dirname "$DROPIN")"
  : >"$d/log"
  : >"$d/state/fail"
  echo '3: wlo1: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DORMANT group default qlen 1000\    link/ether 02:00:00:00:00:01 brd ff:ff:ff:ff:ff:ff' >"$d/state/link"
  echo "3: wlo1    inet $IP/24 metric 600 brd 192.168.117.255 scope global dynamic wlo1\\       valid_lft 3600sec preferred_lft 3600sec" >"$d/state/addrs"
  printf 'wlo1\tdefault via 192.168.117.1 proto dhcp src %s metric 600 \n' "$IP" >"$d/state/routes"
  echo ok >"$d/state/reload"
  echo configured >"$d/state/setup"
  echo disabled >"$d/state/enabled"
  echo inactive >"$d/state/active"
  echo inactive >"$d/state/service"
  printf '[DHCPv4]\nUseDNS=false\n' >"$d/root$DROPIN"
  printf 'NETWORK_FILE=/run/systemd/network/10-netplan-wlo1.network\nNETWORK_FILE_DROPINS="%s"\n' "$DROPIN" >"$d/link"
  touch -d '2 hours ago' "$d/root$DROPIN"
  touch -d '1 hour ago' "$d/link"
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
expect "renew: 기본 경로가 있으면 아무 일도 하지 않는다" "$D" rc:0 quiet "!log:networkctl"

D="$(new_case r-missing)"
: >"$D/state/routes"
run renew "$D" wlo1
expect "renew: 기본 경로가 없으면 갱신하고 한 줄을 남긴다" "$D" rc:0 "log:networkctl renew wlo1" "out:wlo1: IPv4 기본 경로가 없어 networkctl renew를 불렀다" "!log:reconfigure"
is "renew: 남기는 줄은 하나다" "$(wc -l <"$D/out")" 1

D="$(new_case r-other)"
printf 'eth9\tdefault via 198.51.100.1 proto dhcp metric 100 \n' >"$D/state/routes"
run renew "$D" wlo1
expect "renew: 다른 인터페이스에만 기본 경로가 있으면 갱신한다" "$D" rc:0 "log:networkctl renew wlo1"

D="$(new_case r-carrier)"
: >"$D/state/routes"
echo "$NO_CARRIER" >"$D/state/link"
run renew "$D" wlo1
expect "renew: carrier가 0이면 아무 일도 하지 않는다" "$D" rc:0 quiet "!log:networkctl"

D="$(new_case r-down)"
: >"$D/state/routes"
echo '3: wlo1: <BROADCAST,MULTICAST> mtu 1500 qdisc noqueue state DOWN mode DORMANT group default qlen 1000' >"$D/state/link"
run renew "$D" wlo1
expect "renew: 링크가 내려가 있으면 고장이 아니라 할 일이 없는 것이다" "$D" rc:0 quiet "!log:networkctl"

D="$(new_case r-noaddr)"
: >"$D/state/routes"
: >"$D/state/addrs"
run renew "$D" wlo1
expect "renew: 주소가 없으면 아무 일도 하지 않는다(DHCP가 이미 묻고 있다)" "$D" rc:0 quiet "!log:networkctl"

for what in link addr route; do
  D="$(new_case "r-fail-$what")"
  : >"$D/state/routes"
  echo "$what" >"$D/state/fail"
  run renew "$D" wlo1
  expect "renew: $what 읽기가 실패하면 갱신하지 않고 실패한다" "$D" rc:2 "out:Cannot send dump request" "!log:networkctl"
done

D="$(new_case r-garbled)"
: >"$D/state/routes"
echo 'wlo1 UP' >"$D/state/link"
run renew "$D" wlo1
expect "renew: 링크 상태를 알아볼 수 없으면 실패한다" "$D" rc:1 "out:링크 상태를 읽지 못했다" "!log:networkctl"

D="$(new_case r-renewfail)"
: >"$D/state/routes"
touch "$D/state/renew_fail"
run renew "$D" wlo1
expect "renew: 갱신이 실패하면 불렀다고 적지 않고 실패한다" "$D" rc:1 "out:Failed to renew" "!out:불렀다"

D="$(new_case r-usage)"
run renew "$D"
expect "renew: 인자가 없으면 사용법" "$D" rc:64 "out:사용: renew.sh" "!log:ip"
run renew "$D" --all
expect "renew: 옵션 모양의 인자도 사용법" "$D" rc:64 "out:사용: renew.sh" "!log:ip"

# ------------------------------------------------------------------------------ install
D="$(new_case first)"
run install "$D"
expect "설치: 통과, 타이머를 켜고 reload만 한다" "$D" rc:0 "log:systemctl daemon-reload" "log:systemctl enable --now $TIMER" \
  "log:networkctl reload" "!log:reconfigure" "!log:renew" "out:노드 IP 지키기 켬" "out:끄기: sudo sed -i"
is "설치: 타이머를 켠 뒤에 reload한다" "$(grep -xE 'systemctl enable .*|networkctl reload' "$D/log" | paste -sd '|')" "systemctl enable --now $TIMER|networkctl reload"
if cmp -s "$ROOT/host/etc/systemd/network/10-netplan-@NODE_IFACE@.network.d/10-k3s-node.conf" "$D/root$DROPIN" \
  && cmp -s "$ROOT/host/default-route/renew.sh" "$D/root/usr/local/lib/homelab/default-route/renew.sh" \
  && cmp -s "$ROOT/host/default-route/homelab-default-route@.service" "$D/root/etc/systemd/system/homelab-default-route@.service" \
  && cmp -s "$ROOT/host/default-route/homelab-default-route@.timer" "$D/root/etc/systemd/system/homelab-default-route@.timer"; then
  pass "설치: 파일이 Git과 같다"
else
  fail "설치: 파일이 Git과 다르다"
fi
is "설치: 깐 파일과 모드는 이 넷이다" "$(cd "$D/root" && find . -type f -printf '%P %m\n' | LC_ALL=C sort | paste -sd '|')" \
  "${DROPIN#/} 644|etc/systemd/system/homelab-default-route@.service 644|etc/systemd/system/homelab-default-route@.timer 644|usr/local/lib/homelab/default-route/renew.sh 755"
run verify "$D"
expect "verify: 설치 뒤 통과" "$D" rc:0 "out:wlo1에 IgnoreCarrierLoss=yes가 실려 있다" "out:$TIMER enabled, active" "!out:FAIL"

before="$(tree "$D")"
: >"$D/log"
run install "$D"
expect "설치: 두 번째도 통과하고 파일을 다시 쓰지 않는다" "$D" rc:0 "out:그대로 $D/root$DROPIN" "out:노드 IP 지키기 켬" "!log:reconfigure"
is "설치: 두 번째에 inode와 시각이 그대로다(바뀌면 networkd가 링크를 다시 구성한다)" "$(tree "$D")" "$before"

# 대상이 다르면 아무것도 바꾸지 않는다.
untouched() { is "$1" "$(tree "$2")|$(grep -cE 'systemctl|networkctl' "$2/log" || true)" "$3|0"; }
D="$(new_case t-netfile)"
before="$(tree "$D")"
sed -i 's/10-netplan-wlo1/20-other/' "$D/link"
run install "$D"
expect "설치: 링크의 .network 이름이 다르면 멈춘다" "$D" rc:1 "out:(/run/systemd/network/20-other.network)와 맞지 않는다"
untouched "설치: .network가 다르면 바꾼 것이 없다" "$D" "$before"

D="$(new_case t-ip)"
before="$(tree "$D")"
sed -i "s/$IP/192.168.117.99/" "$D/state/addrs"
run install "$D"
expect "설치: 노드 IP가 이 호스트의 것이 아니면 멈춘다" "$D" rc:1 "out:노드 IP ${IP}가 wlo1에 없다"
untouched "설치: 노드 IP가 다르면 바꾼 것이 없다" "$D" "$before"

D="$(new_case i-enable)"
touch "$D/state/enable_fail"
run install "$D"
expect "설치: 타이머를 못 켜면 reload하지 않고 멈춘다" "$D" rc:1 "out:${TIMER}를 켜지 못했다" "!log:networkctl reload" "out:끄기:"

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
expect "설치: reload가 성공해도 새 내용이 실리지 않았으면 실패한다" "$D" rc:1 "out:${DROPIN}가 바뀐 뒤 networkd가 다시 읽지 않았다" "!out:지키기 켬"

D="$(new_case i-reloadfail)"
echo fail >"$D/state/reload"
run install "$D"
expect "설치: reload가 실패하면 실패한다" "$D" rc:1 "out:networkctl reload가 실패했다" "out:끄기:"

D="$(new_case i-setup)"
echo configuring >"$D/state/setup"
run install "$D"
expect "설치: 링크가 configured로 돌아오지 않으면 실패한다" "$D" rc:1 "out:wlo1가 configured로 돌아오지 않았다" "!out:사라졌다"

# 이름이 뒤인 drop-in이 값을 되돌리면 우리 파일이 멀쩡해도 듣지 않는다.
D="$(new_case i-override)"
late="$(dirname "$DROPIN")/90-late.conf"
printf '[Network]\nIgnoreCarrierLoss=5s\n' >"$D/root$late"
sed -i "s|10-k3s-node.conf|10-k3s-node.conf $late|" "$D/link"
run install "$D"
expect "설치: 뒤 drop-in이 값을 덮으면 실패한다" "$D" rc:1 "out:IgnoreCarrierLoss가 yes가 아니다(5s)"

# ------------------------------------------------------------------------------- verify
D="$(new_case v-none)"
run verify "$D"
expect "verify: 설치 전이면 실패하고 명령을 알린다" "$D" rc:1 "out:sudo host/install.sh --cluster prod --keep-ip" \
  "out:IgnoreCarrierLoss가 yes가 아니다(없음)" "out:${TIMER}가 enabled·active가 아니다(disabled, inactive)"

installed() {
  local d
  d="$(new_case "$1")"
  run install "$d"
  printf '%s' "$d"
}
D="$(installed v-notloaded)"
sed -i 's/^NETWORK_FILE_DROPINS=.*/NETWORK_FILE_DROPINS=""/' "$D/link"
run verify "$D"
expect "verify: drop-in이 실리지 않았으면 실패" "$D" rc:1 "out:wlo1에 drop-in이 실리지 않았다: $DROPIN" "!out:실려 있다"

D="$(installed v-stale)"
touch -d '1 hour ago' "$D/link"
run verify "$D"
expect "verify: 파일을 바꾼 뒤 reload하지 않았으면 실패" "$D" rc:1 "out:바뀐 뒤 networkd가 다시 읽지 않았다"

D="$(installed v-timer)"
echo inactive >"$D/state/active"
run verify "$D"
expect "verify: 타이머가 돌지 않으면 실패" "$D" rc:1 "out:${TIMER}가 enabled·active가 아니다(enabled, inactive)"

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
unit="$ROOT/host/default-route/homelab-default-route@.service"
is "유닛이 lib.sh가 까는 스크립트를 인터페이스 이름으로 부른다" "$(sed -n 's/^ExecStart=//p' "$unit")" \
  "$(ask lib.sh keep_ip_files | awk -F '\t' '$2 ~ /\/renew\.sh$/ { print $2 }') %i"
is "유닛에 권한이 없다" "$(grep -E '^(CapabilityBoundingSet|AmbientCapabilities|User)=' "$unit" | paste -sd '|')" "CapabilityBoundingSet="
is "drop-in은 DNS 설정을 그대로 둔 채 값 하나를 더한다" \
  "$(grep -vE '^(#|$)' "$ROOT/host/etc/systemd/network/10-netplan-@NODE_IFACE@.network.d/10-k3s-node.conf" | paste -sd '|')" \
  "[Network]|IgnoreCarrierLoss=yes|[DHCPv4]|UseDNS=false|[DHCPv6]|UseDNS=false|[IPv6AcceptRA]|UseDNS=false"
off="$(ask lib.sh keep_ip_off_command)"
is "런북 bootstrap.md의 끄는 명령이 install.sh의 안내와 같다" \
  "$(grep '^sudo sed -i .*IgnoreCarrierLoss' "$ROOT/docs/runbooks-public/bootstrap.md" | sed 's/<인터페이스>/wlo1/g')" "$off"
# 끄는 명령의 sed를 깔린 파일의 사본에 돌린다.
cp "$ROOT/host/etc/systemd/network/10-netplan-@NODE_IFACE@.network.d/10-k3s-node.conf" "$TMP/off.conf"
expr="${off#sudo sed -i \'}"
sed -i "${expr%%\'*}" "$TMP/off.conf"
is "끄는 명령은 그 값만 뺀다" "$(grep -vE '^(#|$)' "$TMP/off.conf" | paste -sd '|')" \
  "[Network]|[DHCPv4]|UseDNS=false|[DHCPv6]|UseDNS=false|[IPv6AcceptRA]|UseDNS=false"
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
