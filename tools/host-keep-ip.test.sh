#!/usr/bin/env bash
# 노드 IP 지키기(install.sh --keep-ip, verify.sh check_keep_ip)와 drop-in 목록 읽기(lib.sh loaded_dropins)의 시험. ci가 부른다. root·실제 네트워크 없이 돈다.
# ip·networkctl은 가짜이고 까는 경로와 링크 상태 파일은 임시 파일이다. 가짜 networkctl reload가 깔린 drop-in의 목록을 systemd 259와
# 같은 꼴(경로를 :로 이음)로 상태 파일에 쓰고 그 파일의 [Route]를 경로 표에 넣는다. 주소가 사라지는 경우에는 도는 ip monitor의 출력에 커널의 삭제 알림을 넣는다.
# 끄는 명령은 경로만 임시 폴더로 바꿔 가짜 sudo로 돌린다.
# 링크가 끊기거나 내려갔다 올 때 IP와 경로가 정말 남는지는 여기서 보지 못한다. 시험 VM에서 본다.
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
IP=192.168.117.15
# 클러스터 값(NODE_GATEWAY) 대신 쓰는 시험 값이다. 공유기 주소를 바꿔도 이 시험은 그대로다.
GW=192.168.117.7
DHCP_ROUTE="default via $GW proto dhcp src $IP metric 600 "
SPARE_ROUTE="default via $GW proto static metric 2048 onlink "
# tailscaled가 넣는 것과 같은 꼴. ip는 우선순위 뒤에 탭을 낸다.
RULES="$(printf '%s\t%s\n' 0: 'from all lookup local' 5210: 'from all fwmark 0x80000/0xff0000 lookup main' 5270: 'from all lookup 52' 32766: 'from all lookup main')"

# --------------------------------------------------------------------------- 가짜 명령
# 상태는 STUB_STATE 아래 파일이다.
#   addrs·routes: wlo1에 대한 ip의 답
#   reload: reload가 하는 일(ok, fail, stale: 답만 하고 새 설정을 싣지 않음, noroute: 경로만 빠짐, blip: IP가 사라졌다 돌아옴, gone: 사라져 돌아오지 않음,
#     late: reload가 끝난 뒤 처음 기다리는 동안 IP가 사라졌다 돌아옴, rules-late: 규칙이 지워졌다가 기다리는 동안 돌아옴,
#     rules-gone: IPv6의 표 52 규칙이 지워져 돌아오지 않음, rules-other: 표 52가 아닌 규칙이 지워져 돌아오지 않음)
#   rules4·rules6: 정책 규칙
#   event: 주소 알림 한 줄
#   setup: 링크의 SETUP 상태
STUB="$TMP/stub"
mkdir -p "$STUB"
cat >"$STUB/ip" <<'EOF'
#!/usr/bin/env bash
echo "ip $*" >>"$STUB_LOG"
case "$*" in
  "-o -4 addr show dev wlo1") cat "$STUB_STATE/addrs" ;;
  "-4 route show default dev wlo1") cat "$STUB_STATE/routes" ;;
  # 진짜 ip는 proto로 거르면 그 글자를 빼고 낸다.
  "-4 rule show") cat "$STUB_STATE/rules4" ;;
  "-6 rule show") cat "$STUB_STATE/rules6" ;;
  "-4 route show default dev wlo1 proto dhcp") sed -n 's/ proto dhcp / /p' "$STUB_STATE/routes" ;;
  "-o -4 monitor address dev wlo1")
    echo "$$" >"$STUB_STATE/monitor-pid"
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
  "--no-legend list wlo1") echo "  3 wlo1 wlan routable $(cat "$STUB_STATE/setup")" ;;
  reload)
    how="$(cat "$STUB_STATE/reload")"
    [ "$how" != fail ] || { echo "Failed to reload network settings" >&2; exit 1; }
    # monitor가 출력 파일을 열 때까지 기다린다. 부르는 쪽이 monitor를 띄우지 않았으면 상한 뒤 그대로 간다.
    for _ in $(seq 100); do [ ! -e "$STUB_STATE/monitor" ] || break; "$REAL_SLEEP" 0.05; done
    event="$(cat "$STUB_STATE/event")"
    case "$how" in
      blip | gone) if [ -e "$STUB_STATE/monitor" ]; then echo "Deleted $event" >>"$(cat "$STUB_STATE/monitor")"; fi ;;
    esac
    # 임대를 다시 받기만 해도 삭제 아닌 알림은 온다.
    if [ "$how" != gone ] && [ -e "$STUB_STATE/monitor" ]; then echo "$event" >>"$(cat "$STUB_STATE/monitor")"; fi
    [ "$how" != gone ] || : >"$STUB_STATE/addrs"
    [ "$how" != stale ] || exit 0
    case "$how" in
      rules-late) cp "$STUB_STATE/rules4" "$STUB_STATE/rules4.back"; sed -i '/^52/d' "$STUB_STATE/rules4"; : >"$STUB_STATE/pending" ;;
      rules-gone) sed -i '/lookup 52$/d' "$STUB_STATE/rules6" ;;
      rules-other) sed -i '/^5210:/d' "$STUB_STATE/rules4" ;;
      late) : >"$STUB_STATE/pending" ;;
    esac
    list=""
    sed -i '/ proto static /d' "$STUB_STATE/routes"
    for f in "$STUB_ROOT"/etc/systemd/network/10-netplan-wlo1.network.d/*.conf; do
      list+="${list:+:}${f#"$STUB_ROOT"}"
      gw="$(sed -n 's/^Gateway=//p' "$f")"
      [ -z "$gw" ] || [ "$how" = noroute ] || echo "default via $gw proto static metric $(sed -n 's/^Metric=//p' "$f") onlink " >>"$STUB_STATE/routes"
    done
    sed -i "s|^NETWORK_FILE_DROPINS=.*|NETWORK_FILE_DROPINS=\"$list\"|" "$STUB_LINK_STATE"
    ;;
  *) echo "가짜 networkctl이 모르는 인자: $*" >&2; exit 9 ;;
esac
EOF
# 시간이 흐르는 것은 sleep뿐이다. reload가 끝난 뒤 처음 불릴 때 미뤄 둔 일이 벌어진다.
cat >"$STUB/sleep" <<'EOF'
#!/usr/bin/env bash
[ -e "$STUB_STATE/pending" ] || exit 0
rm "$STUB_STATE/pending"
case "$(cat "$STUB_STATE/reload")" in
  rules-late) cp "$STUB_STATE/rules4.back" "$STUB_STATE/rules4" ;;
  # 끝난 monitor는 알림을 적지 못한다.
  late) if kill -0 "$(cat "$STUB_STATE/monitor-pid")" 2>/dev/null; then sed 's/^/Deleted /; p; s/^Deleted //' "$STUB_STATE/event" >>"$(cat "$STUB_STATE/monitor")"; fi ;;
esac
EOF
# 끄는 명령이 부르는 것만, 임시 폴더 안에서만 한다. state/auth가 있으면 암호를 기다리는 동안 경로가 그렇게 바뀐 것이다.
cat >"$STUB/sudo" <<'EOF'
#!/usr/bin/env bash
echo "sudo $*" >>"$STUB_LOG"
case "$*" in
  -v) if [ -e "$STUB_STATE/auth" ]; then cp "$STUB_STATE/auth" "$STUB_STATE/routes"; fi ;;
  "rm -f $STUB_ROOT/etc/systemd/network/10-netplan-wlo1.network.d/20-homelab-keep-ip.conf" | "networkctl reload") exec "$@" ;;
  *) echo "가짜 sudo가 모르는 인자: $*" >&2; exit 9 ;;
esac
EOF
chmod +x "$STUB"/*
REAL_SLEEP="$(command -v sleep)"
export REAL_SLEEP ROOT STUB GW
: >"$TMP/kubeconfig"
export KUBECONFIG="$TMP/kubeconfig"

# 안쪽 실행. 따로 띄운 bash로 돈다. ( ... ) || 안에서는 set -e가 꺼져 실제 실행과 달라진다.
cat >"$TMP/inner.sh" <<'EOF'
set -euo pipefail
for c in ip networkctl sleep sudo; do
  [ "$(command -v "$c")" = "$STUB/$c" ] || { echo "가짜 $c가 아니다. 멈춘다" >&2; exit 99; }
done
case "$1" in
  install | main | dropins_loaded) . "$ROOT/host/install.sh" ;;
  verify) . "$ROOT/host/verify.sh" ;;
  preflight*) . "$ROOT/host/preflight.sh" ;;
  *) . "$ROOT/host/lib.sh" ;;
esac
load_cluster prod
NODE_GATEWAY="$GW"
link_state_file() { printf '%s' "$STUB_LINK_STATE"; }
KEEP_IP_ROOT="$STUB_ROOT"
KEEP_IP_FILE_OWNER="$(id -u):$(id -g)"
NET_WAIT_MAX=1
case "$1" in
  install) TMPD="$2/tmpd"; mkdir "$TMPD"; keep_ip ;;
  # 인자 처리와 분기는 진짜이고 root 확인과 설치만 바꿔 넣는다.
  main)
    id() { echo 0; }
    assert_host_tree_clean() { :; }
    keep_ip() { echo "keep_ip가 불렸다: ${CLUSTER}"; }
    shift 2
    main "$@"
    ;;
  off)
    cmd="$(keep_ip_off_command)"
    cmd="${cmd//\/run\//$STUB_ROOT/run/}"
    printf '%s\n' "${cmd//\/etc\//$STUB_ROOT/etc/}" >"$2/off.sh"
    bash --noprofile --norc "$2/off.sh"
    ;;
  verify) check_keep_ip; finish ;;
  preflight) check_link_dns; [ "$FAILS" -eq 0 ] ;;
  # 키를 확인한 뒤 목록을 읽기 전에 networkd가 상태 파일을 키 없이 새로 쓴다.
  preflight-lost)
    link_state_file() {
      if [ "${FUNCNAME[1]}" = loaded_dropins ]; then sed -i '/^NETWORK_FILE_DROPINS=/d' "$STUB_LINK_STATE"; fi
      printf '%s' "$STUB_LINK_STATE"
    }
    check_link_dns
    echo "실패 ${FAILS}건"
    ;;
  dropins_loaded) NET_DROPINS="$(network_dropin_targets)"; dropins_loaded ;;
  *) "$1" ;;
esac
EOF

# run <install|main|off|verify|preflight|preflight-lost|dropins_loaded|lib.sh 함수> <폴더> [main의 인자...]
run() {
  local rc=0
  PATH="$STUB:$PATH" STUB_STATE="$2/state" STUB_LOG="$2/log" STUB_LINK_STATE="$2/link" STUB_ROOT="$2/root" \
    bash --noprofile --norc "$TMP/inner.sh" "$@" >"$2/out" 2>&1 || rc=$?
  echo "$rc" >"$2/rc"
}

# 이미 --host-config를 한 호스트: DNS drop-in이 깔려 있고 링크에 실려 있다.
new_case() {
  local d="$TMP/$1"
  mkdir -p "$d/state" "$d/root$DROPIN_DIR"
  : >"$d/log"
  echo "3: wlo1    inet $IP/24 metric 600 brd 192.168.117.255 scope global dynamic wlo1\\       valid_lft 3600sec preferred_lft 3600sec" >"$d/state/addrs"
  cp "$d/state/addrs" "$d/state/event"
  echo "$RULES" >"$d/state/rules4"
  echo "$RULES" >"$d/state/rules6"
  echo "$DHCP_ROUTE" >"$d/state/routes"
  echo ok >"$d/state/reload"
  echo configured >"$d/state/setup"
  printf '[DHCPv4]\nUseDNS=false\n' >"$d/root$DNS_DROPIN"
  printf '[Match]\nName=wlo1\n' >"$d/10-netplan-wlo1.network"
  printf 'NETWORK_FILE=%s\nNETWORK_FILE_DROPINS="%s"\nDNS=\n' "$d/10-netplan-wlo1.network" "$DNS_DROPIN" >"$d/link"
  printf '%s' "$d"
}
installed() {
  local d
  d="$(new_case "$1")"
  run install "$d"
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

# ------------------------------------------------------------------------------ install
OFF="sudo -v && [ -s /run/systemd/network/10-netplan-wlo1.network ] && ip -4 route show default dev wlo1 proto dhcp | grep -q . && sudo rm -f $DROPIN && sudo networkctl reload"
D="$(new_case first)"
run install "$D"
expect "설치: 통과, reload만 한다" "$D" rc:0 "log:networkctl reload" "!log:reconfigure" "!log:renew" "out:노드 IP 지키기 켬" "out:끄기: $OFF" "out:sudo networkctl renew wlo1 뒤" "out:끈 뒤에: 5초 기다렸다가 ip -4 rule show와 ip -6 rule show" "out:tailnet으로 접속해 있으면 잠깐 멈출 수 있다" "out:k3s가 없으면 --k3s"
is "설치: 게이트웨이를 채운 값만 깐다" "$(grep -vE '^(#|$)' "$D/root$DROPIN" | paste -sd '|')" "[Network]|IgnoreCarrierLoss=yes|[Route]|Gateway=$GW|Metric=2048"
is "설치: 깐 파일은 하나이고 DNS drop-in은 그대로다" "$(cd "$D/root" && find . -type f -printf '%P %m\n' | grep -v 10-k3s-node)|$(paste -sd ' ' "$D/root$DNS_DROPIN")" \
  "${DROPIN#/} 644|[DHCPv4] UseDNS=false"
run verify "$D"
expect "verify: 설치 뒤 통과" "$D" rc:0 "out:$DROPIN가 Git과 같다" "out:wlo1에 노드 IP 지키기 설정과 예비 기본 경로가 실려 있다" "!out:FAIL"
# 실제 systemd 259.9가 두 drop-in을 적는 꼴이다.
is "가짜 networkd가 적는 목록은 실제와 같은 꼴이다" "$(grep DROPINS "$D/link")" \
  'NETWORK_FILE_DROPINS="/etc/systemd/network/10-netplan-wlo1.network.d/10-k3s-node.conf:/etc/systemd/network/10-netplan-wlo1.network.d/20-homelab-keep-ip.conf"'
run preflight "$D"
expect "preflight --after: drop-in이 둘이어도 DNS drop-in을 찾는다" "$D" rc:0 "out:drop-in 로드됨: $DNS_DROPIN" "!out:FAIL"
run dropins_loaded "$D"
expect "--host-config: drop-in이 둘이어도 실린 것으로 본다(아니면 링크를 재구성한다)" "$D" rc:0

before="$(tree "$D")"
run install "$D"
expect "설치: 두 번째도 통과한다" "$D" rc:0 "out:그대로 $D/root$DROPIN" "out:노드 IP 지키기 켬" "!log:reconfigure"
is "설치: 두 번째에 inode와 시각이 그대로다(바뀌면 networkd가 링크를 다시 구성한다)" "$(tree "$D")" "$before"

# 대상이 다르면 아무것도 바꾸지 않는다.
refused() {
  local desc="$1" d="$2" text="$3" before
  before="$(tree "$d")"
  run install "$d"
  expect "설치: ${desc} 멈춘다" "$d" rc:1 "out:$text" "!log:networkctl"
  is "설치: ${desc} 바꾼 것이 없다" "$(tree "$d")" "$before"
}
D="$(new_case t-netfile)"
printf '[Match]\nName=wlo1\n' >"$D/20-other.network"
sed -i "s|^NETWORK_FILE=.*|NETWORK_FILE=$D/20-other.network|" "$D/link"
refused "링크의 .network 이름이 다르면" "$D" "($D/20-other.network)와 맞지 않는다"
# networkd가 들고 있는 .network가 디스크에서 사라졌거나 비었으면 reload가 링크를 놓는다.
D="$(new_case t-netfile-gone)"
rm "$D/10-netplan-wlo1.network"
refused ".network가 디스크에 없으면" "$D" "10-netplan-wlo1.network가 디스크에 없거나 비어 있다"
D="$(new_case t-netfile-empty)"
: >"$D/10-netplan-wlo1.network"
refused ".network가 비었으면" "$D" "10-netplan-wlo1.network가 디스크에 없거나 비어 있다"
D="$(new_case t-ip)"
sed -i "s/$IP/192.168.117.99/" "$D/state/addrs"
refused "노드 IP가 이 호스트의 것이 아니면" "$D" "노드 IP ${IP}가 wlo1에 없다"
D="$(new_case t-gateway)"
echo "default via 192.168.117.254 proto dhcp src $IP metric 600 " >"$D/state/routes"
refused "DHCP의 게이트웨이가 NODE_GATEWAY와 다르면" "$D" "게이트웨이(192.168.117.254)가 NODE_GATEWAY(${GW})와 다르다"
D="$(new_case t-nodhcp)"
echo "$SPARE_ROUTE" >"$D/state/routes"
refused "DHCP로 받은 기본 경로가 없으면" "$D" "게이트웨이(없음)가 NODE_GATEWAY(${GW})와 다르다"
D="$(new_case t-metric)"
echo "default via $GW proto dhcp src $IP metric 2048 " >"$D/state/routes"
refused "DHCP 경로의 metric이 예비 경로보다 작지 않으면" "$D" "metric(2048)이 예비 경로의 것(2048)보다 작지 않아"

D="$(new_case i-blip)"
echo blip >"$D/state/reload"
run install "$D"
expect "설치: reload하는 동안 IP가 사라졌다 돌아와도 실패한다" "$D" rc:1 "out:reload하는 동안 ${IP}가 사라졌다가 돌아왔다" "out:끄기: $OFF" "!log:reconfigure" "!out:지키기 켬"

D="$(new_case i-late)"
echo late >"$D/state/reload"
run install "$D"
expect "설치: reload가 끝난 뒤 IP가 사라졌다 돌아와도 실패한다" "$D" rc:1 "out:reload하는 동안 ${IP}가 사라졌다가 돌아왔다" "!out:지키기 켬"

D="$(new_case i-rules-late)"
echo rules-late >"$D/state/reload"
run install "$D"
expect "설치: 지워진 정책 규칙이 기다리는 동안 돌아오면 통과한다" "$D" rc:0 "out:지키기 켬"

D="$(new_case i-rules-gone)"
echo rules-gone >"$D/state/reload"
run install "$D"
expect "설치: Tailscale 표의 규칙이 돌아오지 않으면 실패하고 tailscaled를 다시 시작하라고 알린다" "$D" rc:1 "out:정책 규칙이 사라져 돌아오지 않았다" \
  "out:IPv6 5270: from all lookup 52" "!out:IPv4 5270" "!out:5210:" "out:sudo systemctl restart tailscaled" "out:끄기: $OFF" "!out:지키기 켬"

D="$(new_case i-rules-other)"
echo rules-other >"$D/state/reload"
run install "$D"
expect "설치: 다른 표의 규칙만 돌아오지 않으면 tailscaled 이야기는 하지 않는다" "$D" rc:1 "out:IPv4 5210: from all fwmark 0x80000/0xff0000 lookup main" "!out:52는 Tailscale의 경로 표다"

D="$(new_case i-gone)"
echo gone >"$D/state/reload"
run install "$D"
expect "설치: reload 뒤 IP가 돌아오지 않으면 실패한다" "$D" rc:1 "out:${IP}가 wlo1에서 사라져 돌아오지 않았다" "out:끄기:" "!log:reconfigure"

D="$(new_case i-stale)"
echo stale >"$D/state/reload"
run install "$D"
expect "설치: reload가 성공해도 설정이 실리지 않았으면 실패한다" "$D" rc:1 "out:wlo1에 실린 drop-in이 기대와 다르다: $DNS_DROPIN (기대: $DNS_DROPIN $DROPIN)" "!out:지키기 켬"

D="$(new_case i-noroute)"
echo noroute >"$D/state/reload"
run install "$D"
expect "설치: 예비 기본 경로가 없으면 실패한다" "$D" rc:1 "out:wlo1에 예비 기본 경로(via $GW metric 2048)가 없다" "!out:기대와 다르다: $DNS_DROPIN" "!out:지키기 켬"

D="$(new_case i-reloadfail)"
echo fail >"$D/state/reload"
run install "$D"
expect "설치: reload가 실패하면 실패한다" "$D" rc:1 "out:networkctl reload가 실패했다" "out:끄기:"

D="$(new_case i-setup)"
echo configuring >"$D/state/setup"
run install "$D"
expect "설치: 링크가 configured로 돌아오지 않으면 실패한다" "$D" rc:1 "out:wlo1가 configured로 돌아오지 않았다" "!out:사라졌다"

# 뒤에 읽히는 drop-in은 값을 덮을 수 있다. 내용은 보지 않고 낀 것 자체를 알린다.
D="$(new_case i-dropin)"
printf '[Network]\nLLMNR=no\n' >"$D/root$DROPIN_DIR/90-late.conf"
run install "$D"
expect "설치: 모르는 drop-in이 끼어 있으면 실패한다" "$D" rc:1 "out:기대와 다르다: $DNS_DROPIN $DROPIN $DROPIN_DIR/90-late.conf (기대:" "!out:지키기 켬"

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
D="$(new_case d-lost)"
run preflight-lost "$D"
expect "preflight --after: 도중에 목록을 못 읽게 되면 까닭을 알리고 센다" "$D" rc:0 "out:wlo1의 링크 상태 파일에서 drop-in 목록을 읽지 못했다" "out:실패 1건"

# ------------------------------------------------------------------------------- verify
D="$(new_case v-none)"
run verify "$D"
expect "verify: 설치 전이면 실패하고 명령을 알린다" "$D" rc:1 "out:sudo host/install.sh --cluster prod --keep-ip" "out:wlo1에 실린 drop-in이 기대와 다르다" "out:예비 기본 경로(via $GW metric 2048)가 없다"

D="$(installed v-gateway)"
sed -i "s/^Gateway=.*/Gateway=192.168.117.254/" "$D/root$DROPIN"
run verify "$D"
expect "verify: 깔린 게이트웨이가 클러스터 값과 다르면 실패" "$D" rc:1 "out:$DROPIN가 없거나 Git과 다르다"

# 숫자가 앞부분만 같은 경로를 예비 경로로 읽지 않는다.
D="$(installed v-prefix)"
printf '%s\n%s\n' "default via $GW proto static metric 20480 onlink " "default via ${GW}0 proto static metric 2048 onlink " >"$D/state/routes"
run verify "$D"
expect "verify: 게이트웨이나 metric이 다른 경로는 예비 경로가 아니다" "$D" rc:1 "out:예비 기본 경로(via $GW metric 2048)가 없다" "!out:기대와 다르다"

# DHCP 경로가 게이트웨이와 metric까지 예비 경로와 같아도 예비 경로는 아니다.
D="$(installed v-dhcponly)"
echo "default via $GW proto dhcp src $IP metric 2048 " >"$D/state/routes"
run verify "$D"
expect "verify: DHCP 경로를 예비 경로로 읽지 않는다" "$D" rc:1 "out:예비 기본 경로(via $GW metric 2048)가 없다"

D="$(installed v-newgateway)"
printf '%s\n%s\n' "default via 192.168.117.254 proto dhcp src $IP metric 600 " "$SPARE_ROUTE" >"$D/state/routes"
run verify "$D"
expect "verify: DHCP가 준 게이트웨이가 바뀌었으면 실패한다" "$D" rc:1 "out:DHCP가 준 게이트웨이(192.168.117.254)가 NODE_GATEWAY(${GW})와 다르다" "!out:예비 기본 경로(via"

# 링크가 내려갔다 온 뒤 DHCP 경로가 아직 없어도 설정은 제대로 걸린 것이다.
D="$(installed v-spare)"
echo "$SPARE_ROUTE" >"$D/state/routes"
run verify "$D"
expect "verify: 예비 경로만 있어도 통과" "$D" rc:0

# -------------------------------------------------------------------------------- 끄기
# off_case <이름> <경로 표> : 설치한 뒤 경로 표를 바꾸고 끄는 명령을 돌린다.
off_case() {
  local d
  d="$(installed "$1")"
  mkdir -p "$d/root/run/systemd/network"
  cp "$d/10-netplan-wlo1.network" "$d/root/run/systemd/network/"
  printf '%s\n' "$2" >"$d/state/routes"
  : >"$d/log"
  printf '%s' "$d"
}
left() { if [ -e "$1/root$DROPIN" ]; then echo 있음; else echo 없음; fi; }
D="$(off_case o-both "$DHCP_ROUTE"$'\n'"$SPARE_ROUTE")"
run off "$D"
expect "끄기: DHCP 경로가 있으면 지우고 다시 읽힌다" "$D" rc:0 "log:sudo networkctl reload"
is "끄기: 파일과 예비 경로가 없어지고 DHCP 경로는 남는다" "$(left "$D")|$(cat "$D/state/routes")" "없음|$DHCP_ROUTE"
D="$(off_case o-spare "$SPARE_ROUTE")"
run off "$D"
expect "끄기: 예비 경로만 있으면 아무것도 하지 않는다" "$D" rc:1 quiet "!log:sudo rm" "!log:networkctl"
is "끄기: 예비 경로만 있으면 파일이 남는다" "$(left "$D")" "있음"
D="$(off_case o-empty "$DHCP_ROUTE"$'\n'"$SPARE_ROUTE")"
: >"$D/root/run/systemd/network/10-netplan-wlo1.network"
run off "$D"
expect "끄기: .network 원본이 비었으면 아무것도 하지 않는다" "$D" rc:1 quiet "!log:sudo rm" "!log:networkctl"
D="$(off_case o-auth "$DHCP_ROUTE"$'\n'"$SPARE_ROUTE")"
echo "$SPARE_ROUTE" >"$D/state/auth"
run off "$D"
expect "끄기: 암호를 넣는 사이 DHCP 경로가 사라지면 아무것도 하지 않는다" "$D" rc:1 quiet "!log:sudo rm" "!log:networkctl"

# --------------------------------------------------------------------------- 인자와 분기
D="$(new_case m-args)"
run main "$D" --cluster prod --keep-ip
expect "install.sh --keep-ip: 인자 처리를 지나 keep_ip를 부른다" "$D" rc:0 "out:keep_ip가 불렸다: prod"
run main "$D" --cluster prod --keep-ips
expect "install.sh: 모르는 인자는 사용법으로 거절한다" "$D" rc:1 "out:사용: sudo host/install.sh" "!out:불렸다"

# ------------------------------------------------------------------------- 사본끼리의 짝
run keep_ip_off_command "$D"
is "끄는 명령" "$(cat "$D/out")" "$OFF"
is "런북 bootstrap.md의 끄는 명령이 install.sh의 안내와 같다" \
  "$(grep '^sudo -v && .*20-homelab-keep-ip' "$ROOT/docs/runbooks-public/bootstrap.md" | sed 's/<인터페이스>/wlo1/g')" "$OFF"
if grep -qF -- "  check_keep_ip" <<<"$(sed -n '/^main() {/,/^}/p' "$ROOT/host/verify.sh")"; then
  pass "verify.sh main이 check_keep_ip를 부른다"
else
  fail "verify.sh main에 check_keep_ip가 없다"
fi

printf 'host-keep-ip: '
if [ "$FAILS" -eq 0 ]; then
  echo "${CASES}건 통과"
else
  echo "${FAILS}/${CASES}건 실패" >&2
  exit 1
fi
