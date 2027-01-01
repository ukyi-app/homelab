# shellcheck shell=bash
# install.sh, preflight.sh, verify.sh가 함께 쓰는 함수. 직접 실행하지 않는다.
# 부르는 쪽이 set -euo pipefail을 켠 뒤 source한다.
#
# 클러스터 이름은 host/clusters/<이름>.env를 고르는 데만 쓴다. 이 파일과 스크립트에는
# 클러스터 이름 분기가 없고, 차이는 모두 env 파일의 값에서 나온다(E8 VM 격리 1번).

shopt -s inherit_errexit

HOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# host/etc/ 안에서 경로를 클러스터 값으로 바꾸는 유일한 자리표시(networkd drop-in 디렉터리).
IFACE_TOKEN='@NODE_IFACE@'
CLUSTER_KEYS="NODE_NAME NODE_IP NODE_IFACE LAN_OPEN_TCP TAILNET_JOIN HW_WATCHDOG KUBE_CONTEXT POD_CIDR SERVICE_CIDR"
# 비워 둘 수 있는 클러스터 값. TAILNET_DEVICE_NAME이 비면 NODE_NAME을 쓴다.
# BULK_SSD_LABEL·BULK_MOUNT는 둘 다 비우거나 둘 다 채운다. 비면 SSD 단계(install --bulk-ssd, verify)를 건너뛴다.
# FRONT_RAW_HOST_DIR가 비면 현관 원문 폴더 단계(install --front-raw, verify)를 건너뛴다. 채우면 BULK_*도 채워야 한다(사본이 그 아래다).
OPTIONAL_KEYS="TAILNET_DEVICE_NAME BULK_SSD_LABEL BULK_MOUNT FRONT_RAW_HOST_DIR"
COMMON_KEYS="INSTALL_K3S_VERSION SANDBOX_PROFILE_K3S SANDBOX_PROFILE_CONTAINERD TIMEZONE NODE_UPSTREAM_DNS"
NODE_MAGICDNS=""
# 노드 nft 규칙(install.sh --egress: 파드 egress와 LAN 입력). 표 이름은 k3s·Tailscale의 표와 겹치지 않게 따로 둔다.
# 표 이름과 경로는 host/egress/의 두 파일에도 글자로 있다. 바꾸면 셋을 함께 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
EGRESS_TABLE=homelab_egress
# shellcheck disable=SC2034
EGRESS_RULES=/etc/homelab/egress.nft
EGRESS_UNIT_NAME=homelab-egress.service
# shellcheck disable=SC2034
EGRESS_UNIT="/etc/systemd/system/${EGRESS_UNIT_NAME}"
# 삭제 원장(원장 계약 v1). 경로·소유·파일 이름은 봇(B2)과 PV(platform)가 같은 값을 쓴다. 한쪽만 바꾸지 않는다.
# 봇은 파일을 만들지 않는다. 첫 초기화는 install.sh --bulk-ssd만 한다.
# 소유는 tools/host-bulk.test.sh가 root 없이 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  FSTAB=/etc/fstab
  LEDGER_PARENT_REL=homelab-bot
  LEDGER_DIR_REL=homelab-bot/deletion-ledger
  LEDGER_FILE=deletions.jsonl
  LEDGER_MARKER=ledger.json
  LEDGER_PARENT_OWNER=0:0
  LEDGER_OWNER=65532:65532
  # 첫 초기화의 generation 원천. 시험이 바꾼다.
  UUID_SRC=/proc/sys/kernel/random/uuid
}
# 현관 원문 보관소의 두 폴더(봇 src/front-raw-store.ts의 표식 계약 v1). 주 폴더는 루트 디스크의 FRONT_RAW_HOST_DIR,
# 사본은 BULK_MOUNT 아래 FRONT_RAW_COPY_REL이다. 봇은 두 폴더가 같은 장치(st_dev)면 쓰지 않으므로 사본을 SSD에 둔다.
# 봇은 폴더·표식을 만들지 않고, 폴더가 봇 uid 소유 0700·표식이 0600·역할이 맞을 때만 쓴다. 첫 초기화는 install.sh --front-raw만 한다.
# 경로는 PV(platform/bot-slot frontRaw)와 같은 값이고 ci가 대조한다. 소유는 tools/host-bulk.test.sh가 root 없이 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  FRONT_RAW_COPY_REL=homelab-bot/front-raw-copy
  FRONT_RAW_MARKER=front-raw.json
  FRONT_RAW_PARENT_OWNER=0:0
  FRONT_RAW_OWNER=65532:65532
}
# 샌드박스 프로필(install.sh --sandbox-profiles). 경로·소유는 tools/host-sandbox-profiles.test.sh가 root 없이 돌리려고 바꾼다.
# seccomp는 kubelet이 <root-dir>/seccomp 아래에서 찾는다. 파드의 localhostProfile은 homelab/<파일>이다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  KUBELET_DIR=/var/lib/kubelet
  SANDBOX_SECCOMP_DIR="${KUBELET_DIR}/seccomp/homelab"
  APPARMOR_DIR=/etc/apparmor.d
  APPARMOR_KERNEL_PROFILES=/sys/kernel/security/apparmor/profiles
  SANDBOX_OWNER=0:0
}
# 작업 레인 고정 크기 볼륨(install.sh --task-state-volume). 경로·크기는 platform/sandbox의 PV worker-task-state와 같은 값이고
# tools/ci/policy.ts가 대조한다. /var/lib/homelab 아래에 두지 않는다. --k3s가 그 폴더를 0700으로 만들어 sudo 없는 verify가 못 읽는다.
# 경로에 -를 쓰지 않는다. systemd 유닛 이름에서 \x2d가 된다.
# data 소유는 worker-task의 uid·gid다. hostUsers: false 파드의 볼륨은 idmap으로 붙어 파일의 10001이 파드 안 10001로 보인다.
# 크기·소유는 tools/host-task-state.test.sh가 root 없이 작게 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  TASK_STATE_IMAGE=/var/lib/taskstate/volume.img
  TASK_STATE_UUID_FILE=/var/lib/taskstate/volume.uuid
  TASK_STATE_MOUNT=/var/lib/taskstate/mnt
  TASK_STATE_DATA="${TASK_STATE_MOUNT}/data"
  TASK_STATE_BYTES=2147483648
  TASK_STATE_LABEL=homelab-task
  TASK_STATE_UNIT_NAME=var-lib-taskstate-mnt.mount
  TASK_STATE_UNIT="/etc/systemd/system/${TASK_STATE_UNIT_NAME}"
  TASK_STATE_IMAGE_OWNER=0:0
  TASK_STATE_DATA_OWNER=10001:10001
}
# tailnet TLS 감시(install.sh --tls-monitor). 출력 디렉터리는 node-exporter --collector.textfile.directory의 글롭에 맞아야 읽힌다
# (tools/host-disk-monitor.test.sh가 대조한다).
# 경로와 사용자 이름은 host/tls-monitor/의 유닛에도 글자로 있다. 바꾸면 함께 바꾼다.
# 경로·소유는 tools/host-tls-monitor.test.sh가 root 없이 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  TLS_MONITOR_USER=homelab-tls-monitor
  TLS_MONITOR_DIR=/var/lib/homelab-tls-monitor
  TLS_MONITOR_DIR_OWNER="${TLS_MONITOR_USER}:${TLS_MONITOR_USER}"
  TLS_MONITOR_PROM="${TLS_MONITOR_DIR}/tailnet_tls.prom"
  TLS_MONITOR_LIB=/usr/local/lib/homelab/tls-monitor
  TLS_MONITOR_UNIT_DIR=/etc/systemd/system
  TLS_MONITOR_SERVICE=homelab-tls-monitor.service
  TLS_MONITOR_TIMER=homelab-tls-monitor.timer
  TLS_MONITOR_FILE_OWNER=0:0
  TLS_MONITOR_PYTHON=/usr/bin/python3
  # 타이머 5분의 세 배. 넘으면 타이머가 멈춘 것이다.
  TLS_MONITOR_MAX_AGE=900
  # 호스트가 tailnet에 들지 않는 클러스터의 표시. 그런 클러스터도 operator의 Ingress(vm- 접두)는 있을 수 있는데 호스트에서 확인하지 못한다.
  # TailnetTLSMissing이 이 지표를 보고 조용하다. 클러스터별 값을 Helm에 두지 않으려고 호스트 값(TAILNET_JOIN)에서 내보낸다.
  TLS_MONITOR_DISABLED_LINE="homelab_tailnet_tls_disabled 1"
}
# 폴더 묶음 크기 수집(install.sh --disk-monitor). 출력 디렉터리는 위 TLS 감시와 같은 글롭에 맞아야 한다.
# 경로와 사용자 이름은 host/disk-monitor/의 유닛에도 글자로 있다. 바꾸면 함께 바꾼다.
# 경로·소유는 tools/host-disk-monitor.test.sh가 root 없이 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  DISK_MONITOR_USER=homelab-disk-monitor
  DISK_MONITOR_DIR=/var/lib/homelab-disk-monitor
  DISK_MONITOR_DIR_OWNER="${DISK_MONITOR_USER}:${DISK_MONITOR_USER}"
  DISK_MONITOR_PROM="${DISK_MONITOR_DIR}/disk_usage.prom"
  DISK_MONITOR_LIB=/usr/local/lib/homelab/disk-monitor
  DISK_MONITOR_UNIT_DIR=/etc/systemd/system
  DISK_MONITOR_SERVICE=homelab-disk-monitor.service
  DISK_MONITOR_TIMER=homelab-disk-monitor.timer
  DISK_MONITOR_FILE_OWNER=0:0
  DISK_MONITOR_PYTHON=/usr/bin/python3
  # 타이머 6시간의 두 배와 한 번 재는 시간. 넘으면 타이머가 멈췄거나 두 번 잇달아 결과를 쓰지 못한 것이다.
  DISK_MONITOR_MAX_AGE=46800
}
# 하드웨어 감시(install.sh --watchdog). 모듈 이름과 초는 host/watchdog/의 두 파일에도 글자로 있고 install.sh가 대조한다.
# 경로·소유는 tools/host-watchdog.test.sh가 root와 실제 장치 없이 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  WATCHDOG_MODULE=wdat_wdt
  WATCHDOG_SEC=300
  WATCHDOG_SERVICE=homelab-watchdog.service
  WATCHDOG_UNIT_DIR=/etc/systemd/system
  WATCHDOG_CONF_NAME=10-homelab-watchdog.conf
  WATCHDOG_CONF_DIR=/etc/systemd/system.conf.d
  WATCHDOG_ACPI_TABLE=/sys/firmware/acpi/tables/WDAT
  # PID1은 /dev/watchdog0을 연다(systemd 기본 WatchdogDevice).
  WATCHDOG_SYSFS=/sys/class/watchdog/watchdog0
  WATCHDOG_FILE_OWNER=0:0
}

# 노드 IP 지키기(install.sh --keep-ip): networkd drop-in의 IgnoreCarrierLoss와 기본 경로를 되살리는 타이머.
# DEFAULT_ROUTE_LIB는 host/keep-ip/의 서비스 유닛에도 글자로 있다(tools/host-keep-ip.test.sh가 대조한다).
# KEEP_IP_ROOT(까는 경로 앞에 붙는다)와 소유는 같은 시험이 root 없이 돌리려고 바꾼다.
# shellcheck disable=SC2034  # install.sh·verify.sh가 쓴다
{
  KEEP_IP_ROOT=""
  KEEP_IP_FILE_OWNER=0:0
  DEFAULT_ROUTE_LIB=/usr/local/lib/homelab/default-route
  DEFAULT_ROUTE_UNIT_DIR=/etc/systemd/system
  # reload가 답한 뒤에도 주소가 사라지지 않는지 더 지켜보는 시간(초).
  KEEP_IP_WATCH=5
}

die() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
log() { printf '==> %s\n' "$*"; }

require_cmds() {
  local c
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || die "명령 ${c}가 없다"
  done
}

# host/가 커밋과 같은지 본다. install은 host/etc/를 root로 /etc에 깔고 verify는 같은 트리로 렌더해
# 라이브와 비교하므로, 커밋 안 한 수정·추적 안 한 파일·무시된 편집기 잔여물(*.conf~ 등)이 있으면
# "Git과 같다"가 거짓이 된다. sudo로 불렸으면 원래 사용자로 git을 부른다(root는 safe.directory에 걸린다).
assert_host_tree_clean() {
  local out
  local -a git_cmd=(git -C "$HOST_DIR" status --porcelain --ignored -- .)
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
    git_cmd=(sudo -u "$SUDO_USER" "${git_cmd[@]}")
  fi
  out="$("${git_cmd[@]}" 2>&1)" || die "host/의 git 상태를 읽지 못했다: ${out}"
  [ -z "$out" ] || die "host/에 커밋하지 않은 변경이나 무시된 파일이 있다. 커밋하거나 지운 뒤 다시 실행한다:
${out}"
}

# root만 읽는 것을 읽는다. root면 그대로, 아니면 sudo -n(비밀번호를 묻지 않는다). 자격이 없으면 2로 끝난다.
as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif sudo -n true 2>/dev/null; then
    sudo -n "$@"
  else
    return 2
  fi
}

# MagicDNS 전체 이름은 tailnet 이름을 담는다. 출력이 작업 기록(공개 저장소)에 붙을 수 있어 가린다.
mask() {
  local s="$1"
  if [ -n "$NODE_MAGICDNS" ]; then
    s="${s//"$NODE_MAGICDNS"/"<MagicDNS>"}"
  fi
  printf '%s' "$s"
}

# --cluster 값으로 공통 값과 클러스터 값을 읽고 형식을 확인한다.
load_cluster() {
  local name="$1" file key val
  case "$name" in
    '' | *[!a-z0-9-]*) die "--cluster 값이 잘못됐다: '${name}' (소문자, 숫자, -만)" ;;
  esac
  file="$HOST_DIR/clusters/${name}.env"
  [ -f "$file" ] || die "클러스터 값 파일이 없다: ${file}"
  # 부르는 셸 환경에 같은 이름이 남아 있으면 env 파일에서 빠진 키가 조용히 채워진다. 먼저 지운다.
  # shellcheck disable=SC2086
  unset $COMMON_KEYS $CLUSTER_KEYS $OPTIONAL_KEYS
  # shellcheck source=versions.env
  . "$HOST_DIR/versions.env"
  # shellcheck source=clusters/prod.env
  . "$file"
  CLUSTER="$name"
  for key in $COMMON_KEYS $CLUSTER_KEYS; do
    val="${!key:-}"
    [ -n "$val" ] || die "${key}가 비어 있다(host/versions.env 또는 ${file})"
    case "$val" in
      *CHANGE_ME*) die "${file}의 ${key}가 자리표시(CHANGE_ME)다. 이 클러스터를 준비할 때 채운다" ;;
    esac
  done
  [[ "$INSTALL_K3S_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+\+k3s[0-9]+$ ]] \
    || die "INSTALL_K3S_VERSION 형식이 아니다: ${INSTALL_K3S_VERSION} (예: v1.36.5+k3s1. 채널 이름 금지)"
  [[ "$NODE_NAME" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] \
    || die "NODE_NAME이 DNS 라벨이 아니다: ${NODE_NAME}"
  TAILNET_DEVICE_NAME="${TAILNET_DEVICE_NAME:-$NODE_NAME}"
  [[ "$TAILNET_DEVICE_NAME" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] \
    || die "TAILNET_DEVICE_NAME이 DNS 라벨이 아니다(MagicDNS 전체 이름이 아니라 첫 라벨만 둔다): ${TAILNET_DEVICE_NAME}"
  [[ "$NODE_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "NODE_IP가 IPv4가 아니다: ${NODE_IP}"
  [[ "$NODE_IFACE" =~ ^[A-Za-z0-9_.-]{1,15}$ ]] || die "NODE_IFACE 형식이 아니다: ${NODE_IFACE}"
  [[ "$KUBE_CONTEXT" =~ ^[a-z0-9][-a-z0-9.]*$ ]] || die "KUBE_CONTEXT 형식이 아니다: ${KUBE_CONTEXT}"
  for key in POD_CIDR SERVICE_CIDR; do
    [[ "${!key}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/([0-9]|[12][0-9]|3[0-2])$ ]] \
      || die "${key}가 IPv4 CIDR이 아니다: ${!key}"
  done
  case "$TAILNET_JOIN" in
    true | false) ;;
    *) die "TAILNET_JOIN은 true 또는 false다: ${TAILNET_JOIN}" ;;
  esac
  case "$HW_WATCHDOG" in
    true | false) ;;
    *) die "HW_WATCHDOG은 true 또는 false다: ${HW_WATCHDOG}" ;;
  esac
  BULK_SSD_LABEL="${BULK_SSD_LABEL:-}"
  BULK_MOUNT="${BULK_MOUNT:-}"
  if [ -n "$BULK_SSD_LABEL" ] || [ -n "$BULK_MOUNT" ]; then
    [ -n "$BULK_SSD_LABEL" ] && [ -n "$BULK_MOUNT" ] \
      || die "BULK_SSD_LABEL과 BULK_MOUNT는 둘 다 비우거나 둘 다 채운다(${file})"
    # ext4 라벨은 16바이트까지다. 공백이 있으면 fstab의 LABEL= 필드가 갈라진다.
    [[ "$BULK_SSD_LABEL" =~ ^[A-Za-z0-9_-]{1,16}$ ]] || die "BULK_SSD_LABEL 형식이 아니다: ${BULK_SSD_LABEL}"
    # 루트(/)·상대 경로·..을 받지 않는다. 원장 경로가 이 아래에 붙는다.
    [[ "$BULK_MOUNT" =~ ^(/[A-Za-z0-9_-]+)+$ ]] || die "BULK_MOUNT는 /로 시작하는 절대 경로다(/ 자체, ., 공백 금지): ${BULK_MOUNT}"
  fi
  FRONT_RAW_HOST_DIR="${FRONT_RAW_HOST_DIR:-}"
  if [ -n "$FRONT_RAW_HOST_DIR" ]; then
    [ -n "$BULK_MOUNT" ] || die "FRONT_RAW_HOST_DIR가 있는데 BULK_MOUNT가 비었다(${file}). 원문 사본은 BULK_MOUNT 아래에 둔다"
    # 마지막 단계가 표식을 담는 폴더이고 그 위가 부모다. 부모가 / 자체면 설치기가 / 의 소유·모드를 요구하게 된다.
    [[ "$FRONT_RAW_HOST_DIR" =~ ^(/[A-Za-z0-9_-]+){2,}$ ]] \
      || die "FRONT_RAW_HOST_DIR는 /로 시작하는 두 단계 이상의 절대 경로다(., 공백 금지): ${FRONT_RAW_HOST_DIR}"
    # 주 폴더가 SSD 쪽이면 두 폴더가 같은 장치라 봇이 거절하고, SSD가 빠진 날 루트 디스크 쪽 빈 자리를 주 폴더로 볼 수 있다.
    case "${FRONT_RAW_HOST_DIR}/" in
      "${BULK_MOUNT}/"*) die "FRONT_RAW_HOST_DIR(${FRONT_RAW_HOST_DIR})가 BULK_MOUNT(${BULK_MOUNT}) 아래다. 주 폴더는 루트 디스크에 둔다" ;;
    esac
  fi
}

# ---------------------------------------------------------------- 샌드박스 프로필

# Git의 프로필을 "종류<TAB>원본<TAB>대상" 줄로 낸다. Git에 있는 옛 버전도 함께 깔고 확인한다(파드가 참조할 수 있다).
# 종류마다 0건이면 성공으로 읽지 않고 멈춘다. AppArmor는 커널에 올라가는 이름이 파일 안의 선언에서 오므로 파일 이름과 맞춘다.
# apparmor-default는 containerd 기본 프로필의 덮개다. containerd가 정한 이름이라 버전이 없고, 깔린 내용이 달라도 덮는다.
sandbox_targets() {
  local f b seccomp=0 apparmor=0 apparmor_default=0
  for f in "$HOST_DIR"/sandbox-profiles/seccomp/*; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    [[ "$b" =~ ^sandbox-[a-z0-9-]+-v[0-9]+\.json$ ]] || die "seccomp 프로필 이름 형식이 아니다(sandbox-<이름>-v<버전>.json): ${f}"
    printf 'seccomp\t%s\t%s\n' "$f" "${SANDBOX_SECCOMP_DIR}/${b}"
    seccomp=$((seccomp + 1))
  done
  for f in "$HOST_DIR"/sandbox-profiles/apparmor/*; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    [[ "$b" =~ ^homelab-sandbox-[a-z0-9-]+-v[0-9]+$ ]] || die "AppArmor 프로필 이름 형식이 아니다(homelab-sandbox-<이름>-v<버전>): ${f}"
    grep -qE "^profile ${b} flags=" "$f" || die "${f}의 프로필 선언이 파일 이름과 다르다"
    printf 'apparmor\t%s\t%s\n' "$f" "${APPARMOR_DIR}/${b}"
    apparmor=$((apparmor + 1))
  done
  for f in "$HOST_DIR"/sandbox-profiles/apparmor-default/*; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    [ "$b" = cri-containerd.apparmor.d ] || die "containerd 기본 프로필의 이름이 아니다(cri-containerd.apparmor.d): ${f}"
    grep -qE "^profile ${b//./\\.} flags=" "$f" || die "${f}의 프로필 선언이 파일 이름과 다르다"
    printf 'apparmor-default\t%s\t%s\n' "$f" "${APPARMOR_DIR}/${b}"
    apparmor_default=$((apparmor_default + 1))
  done
  [ "$seccomp" -ge 1 ] && [ "$apparmor" -ge 1 ] && [ "$apparmor_default" -eq 1 ] \
    || die "host/sandbox-profiles/에서 프로필을 찾지 못했다(seccomp ${seccomp}개, AppArmor ${apparmor}개, 기본 프로필 덮개 ${apparmor_default}개)"
}

# 프로필이 기대는 호스트 조건을 본다. 문제를 한 줄씩 내고 빈 출력이 통과다.
# apparmor.service: 부팅 때 /etc/apparmor.d를 커널에 올린다. 꺼져 있으면 재부팅 뒤 Localhost 프로필이 없어 파드가 뜨지 않는다.
# bwrap·unpriv_bwrap: 샌드박스의 userns·mount 허용은 Ubuntu 프로필에서 온다. 커널 적재와 파일(재부팅 뒤)을 함께 본다.
sandbox_host_problems() {
  local en loaded p
  en="$(systemctl is-enabled apparmor.service 2>/dev/null || true)"
  [ "$en" = enabled ] \
    || printf 'apparmor.service가 enabled가 아니다(%s). 재부팅하면 프로필이 커널에 올라가지 않는다\n' "${en:-없음}"
  [ -e "${APPARMOR_DIR}/bwrap-userns-restrict" ] \
    || printf '%s가 없다. bwrap이 /usr/bin/bwrap에서 userns를 얻지 못한다. 다시 잰다\n' "${APPARMOR_DIR}/bwrap-userns-restrict"
  if ! loaded="$(as_root cat "$APPARMOR_KERNEL_PROFILES" 2>/dev/null)"; then
    printf '%s를 읽지 못했다. AppArmor가 꺼져 있는지 본다\n' "$APPARMOR_KERNEL_PROFILES"
    return 0
  fi
  for p in bwrap unpriv_bwrap; do
    grep -qxF -- "${p} (enforce)" <<<"$loaded" || printf '호스트 프로필 %s가 enforce로 올라와 있지 않다. 다시 잰다\n' "$p"
  done
}

# 깔린 프로필을 Git과 대조한다. 문제를 한 줄씩 내고 빈 출력이 통과다.
# 소유·모드·해시, AppArmor는 enforce 적재와 disable 표시까지 본다. /var/lib/kubelet은 0750이고 커널 목록은 root만 읽어 as_root로 읽는다.
sandbox_installed_problems() {
  local targets kind src dest loaded="" profile git_sum live_sum
  targets="$(sandbox_targets)"
  stat_problem "$(as_root stat -c '%u:%g %a %F' -- "$SANDBOX_SECCOMP_DIR" 2>/dev/null)" "$SANDBOX_OWNER" 755 directory "$SANDBOX_SECCOMP_DIR"
  loaded="$(as_root cat "$APPARMOR_KERNEL_PROFILES" 2>/dev/null)" || printf '%s를 읽지 못했다\n' "$APPARMOR_KERNEL_PROFILES"
  while IFS=$'\t' read -r kind src dest; do
    stat_problem "$(as_root stat -c '%u:%g %a %F' -- "$dest" 2>/dev/null)" "$SANDBOX_OWNER" 644 "regular file" "$dest"
    git_sum="$(sha256sum -- "$src")"
    live_sum="$(as_root sha256sum -- "$dest" 2>/dev/null)" || live_sum=""
    [ "${live_sum%% *}" = "${git_sum%% *}" ] || printf '%s: sha256 %s (Git %s)\n' "$dest" "${live_sum%% *}" "${git_sum%% *}"
    [ "$kind" != seccomp ] || continue
    profile="$(basename "$dest")"
    grep -qxF -- "${profile} (enforce)" <<<"$loaded" || printf 'AppArmor %s가 커널에 enforce로 올라와 있지 않다\n' "$profile"
    if [ -e "${APPARMOR_DIR}/disable/${profile}" ]; then
      printf '%s가 있어 재부팅하면 %s가 올라가지 않는다\n' "${APPARMOR_DIR}/disable/${profile}" "$profile"
    fi
  done <<<"$targets"
}

# ------------------------------------------------------- 작업 레인 고정 크기 볼륨

# 이미지 파일을 root 없이 대조한다. 문제를 한 줄씩 내고 빈 출력이 통과다. 할당이 크기보다 작으면 쓰는 도중 노드 디스크가
# 차서 실패할 수 있어 미리 할당(구멍 없음)까지 본다.
task_state_file_problems() {
  local info size blocks unit
  stat_problem "$(stat -c '%u:%g %a %F' -- "$TASK_STATE_IMAGE" 2>/dev/null)" "$TASK_STATE_IMAGE_OWNER" 600 "regular file" "$TASK_STATE_IMAGE"
  info="$(stat -c '%s %b %B' -- "$TASK_STATE_IMAGE" 2>/dev/null)" || return 0
  read -r size blocks unit <<<"$info"
  [ "$size" = "$TASK_STATE_BYTES" ] || printf '%s 크기가 %s바이트다(기대 %s)\n' "$TASK_STATE_IMAGE" "$size" "$TASK_STATE_BYTES"
  [ $((blocks * unit)) -ge "$TASK_STATE_BYTES" ] || printf '%s가 미리 할당되지 않았다(할당 %s바이트, 크기 %s)\n' "$TASK_STATE_IMAGE" "$((blocks * unit))" "$size"
}

# 이미지 안 파일시스템을 대조한다. 이미지가 0600이라 root가 필요하다(부르는 쪽이 as_root true를 먼저 본다).
# UUID는 처음 만들 때 적어 둔 값과 같아야 한다. 다른 이미지로 바뀐 것을 잡는다. 값은 저장소·공개 기록에 옮기지 않는다.
task_state_fs_problems() {
  local fstype uuid recorded
  # -c /dev/null: 캐시를 쓰지 않고 파일을 직접 읽는다.
  fstype="$(as_root blkid -c /dev/null -s TYPE -o value "$TASK_STATE_IMAGE" 2>/dev/null || true)"
  [ "$fstype" = ext4 ] || printf '%s의 파일시스템이 ext4가 아니다(%s)\n' "$TASK_STATE_IMAGE" "${fstype:-읽지 못함}"
  uuid="$(as_root blkid -c /dev/null -s UUID -o value "$TASK_STATE_IMAGE" 2>/dev/null || true)"
  recorded="$(cat -- "$TASK_STATE_UUID_FILE" 2>/dev/null || true)"
  [ -n "$uuid" ] && [ "$uuid" = "$recorded" ] || printf '%s의 UUID가 기록(%s)과 다르다\n' "$TASK_STATE_IMAGE" "$TASK_STATE_UUID_FILE"
}

# 지금 마운트 지점에 걸린 것을 "원본 형식 옵션 크기(바이트)" 줄로 낸다. --mountpoint만 쓴다(bulk_mount_lines 주석).
task_state_mount_lines() {
  findmnt -n -r -b -o SOURCE,FSTYPE,OPTIONS,SIZE --mountpoint "$TASK_STATE_MOUNT" 2>/dev/null || true
}

# 마운트가 이 이미지의 ext4 하나이고 쓰기 가능·nodev·nosuid이며 이미지보다 크지 않으면 빈 출력, 아니면 이유 한 줄.
# 원본은 loop 장치라 그 뒤의 파일까지 본다. 다른 이미지나 다른 디스크를 같은 자리에 붙이면 크기 상한이 사라진다.
task_state_mount_problem() {
  local lines src fstype opts size back
  lines="$(task_state_mount_lines)"
  if [ -z "$lines" ]; then
    printf '%s에 마운트가 없다\n' "$TASK_STATE_MOUNT"
    return
  fi
  if [ "$(grep -c . <<<"$lines")" -ne 1 ]; then
    printf '%s에 마운트가 여러 개 겹쳐 있다: %s\n' "$TASK_STATE_MOUNT" "${lines//$'\n'/; }"
    return
  fi
  read -r src fstype opts size <<<"$lines"
  back="$(losetup -l -n -O BACK-FILE -- "$src" 2>/dev/null || true)"
  if [ "$back" != "$TASK_STATE_IMAGE" ]; then
    printf '%s의 원본 %s 뒤 파일이 %s다(기대 %s)\n' "$TASK_STATE_MOUNT" "$src" "${back:-없음}" "$TASK_STATE_IMAGE"
  elif [ "$fstype" != ext4 ]; then
    printf '%s의 형식이 %s다(기대 ext4)\n' "$TASK_STATE_MOUNT" "$fstype"
  elif [[ ! "$size" =~ ^[0-9]+$ ]] || [ "$size" -gt "$TASK_STATE_BYTES" ]; then
    printf '%s의 크기가 %s바이트다(상한 %s)\n' "$TASK_STATE_MOUNT" "$size" "$TASK_STATE_BYTES"
  else
    case ",${opts}," in
      *,rw,*) ;;
      *) printf '%s가 쓰기 가능(rw)이 아니다: %s. ext4 오류로 읽기 전용이 됐을 수 있다\n' "$TASK_STATE_MOUNT" "$opts"; return ;;
    esac
    if [[ ",${opts}," != *,nosuid,* || ",${opts}," != *,nodev,* ]]; then
      printf '%s에 nodev·nosuid가 없다: %s\n' "$TASK_STATE_MOUNT" "$opts"
    fi
  fi
}

# ------------------------------------------------------- 호스트 수집기(textfile)의 결과

# textfile_age_problem <파일> <시각 지표> <상한 초> <서비스> <타이머>: 결과가 오래됐으면 문제를 한 줄 낸다.
textfile_age_problem() {
  local ts
  ts="$(awk -v name="$2" '$1 == name { print $2 }' "$1")"
  # 이 파일은 수집기 계정이 쓴다. 숫자만 산술식에 넣는다: bash 산술은 a[$(명령)] 꼴의 글자를 명령으로 실행한다.
  case "$ts" in
    *[!0-9]*) printf '결과의 실행 시각이 숫자가 아니다. journalctl -u %s\n' "$4" ;;
    *)
      if [ -z "$ts" ] || [ "${#ts}" -gt 12 ] || [ $(($(date +%s) - 10#$ts)) -gt "$3" ]; then
        printf '결과가 %s초보다 오래됐다. systemctl status %s\n' "$3" "$5"
      fi
      ;;
  esac
}

# ------------------------------------------------------------------- tailnet TLS 감시

# Git의 파일을 "원본<TAB>대상<TAB>모드" 줄로 낸다.
tls_monitor_files() {
  printf '%s\t%s\t0755\n' "${HOST_DIR}/tls-monitor/collect.py" "${TLS_MONITOR_LIB}/collect.py"
  printf '%s\t%s\t0644\n' "${HOST_DIR}/tls-monitor/${TLS_MONITOR_SERVICE}" "${TLS_MONITOR_UNIT_DIR}/${TLS_MONITOR_SERVICE}"
  printf '%s\t%s\t0644\n' "${HOST_DIR}/tls-monitor/${TLS_MONITOR_TIMER}" "${TLS_MONITOR_UNIT_DIR}/${TLS_MONITOR_TIMER}"
}

# 마지막 결과를 본다. 문제를 한 줄씩 내고 빈 출력이 통과다.
tls_monitor_output_problems() {
  local failed
  if [ ! -r "$TLS_MONITOR_PROM" ]; then
    printf '%s가 없다\n' "$TLS_MONITOR_PROM"
    return 0
  fi
  textfile_age_problem "$TLS_MONITOR_PROM" homelab_tailnet_tls_collect_timestamp_seconds "$TLS_MONITOR_MAX_AGE" "$TLS_MONITOR_SERVICE" "$TLS_MONITOR_TIMER"
  grep -qxF 'homelab_tailnet_tls_collect_success 1' "$TLS_MONITOR_PROM" \
    || printf '대상 목록을 못 읽었다. journalctl -u %s\n' "$TLS_MONITOR_SERVICE"
  # 이름도 감시 계정이 쓴 글자라 운영자 터미널에 그대로 내지 않는다. collect.py HOST_LABEL 모양이 아니면 고정 문구로 바꾼다.
  failed="$(sed -n 's/^homelab_tailnet_tls_probe_success{tls_host="\([^"]*\)"} 0$/\1/p' "$TLS_MONITOR_PROM" \
    | LC_ALL=C sed '/^[a-z0-9-]\{1,63\}$/!s/.*/(이름 형식 밖)/')"
  [ -z "$failed" ] || printf '인증서 검증 실패: %s. journalctl -u %s\n' "$(printf '%s' "$failed" | paste -sd ' ')" "$TLS_MONITOR_SERVICE"
}

# ---------------------------------------------------------------- 폴더 묶음 크기

# Git의 파일을 "원본<TAB>대상<TAB>모드" 줄로 낸다.
disk_monitor_files() {
  printf '%s\t%s\t0755\n' "${HOST_DIR}/disk-monitor/collect.py" "${DISK_MONITOR_LIB}/collect.py"
  printf '%s\t%s\t0644\n' "${HOST_DIR}/disk-monitor/${DISK_MONITOR_SERVICE}" "${DISK_MONITOR_UNIT_DIR}/${DISK_MONITOR_SERVICE}"
  printf '%s\t%s\t0644\n' "${HOST_DIR}/disk-monitor/${DISK_MONITOR_TIMER}" "${DISK_MONITOR_UNIT_DIR}/${DISK_MONITOR_TIMER}"
}

# 끄는 명령. 타이머를 꺼도 이미 도는 서비스는 끝까지 가서 결과 파일을 다시 쓴다. 그래서 서비스를 멈춘 뒤에 지운다.
# 파일을 남기면 node-exporter가 마지막 값을 계속 내보낸다. docs/runbooks-public/disk.md에도 같은 명령이 있다(host-disk-monitor.test.sh가 대조).
disk_monitor_off_command() {
  printf 'sudo systemctl disable --now %s && sudo systemctl stop %s && sudo rm -f %s\n' "$DISK_MONITOR_TIMER" "$DISK_MONITOR_SERVICE" "$DISK_MONITOR_PROM"
}

# 마지막 결과를 본다. 문제를 한 줄씩 내고 빈 출력이 통과다. 폴더가 없는 묶음(present 0)은 문제가 아니다.
disk_monitor_output_problems() {
  local failed
  if [ ! -r "$DISK_MONITOR_PROM" ]; then
    printf '%s가 없다\n' "$DISK_MONITOR_PROM"
    return 0
  fi
  textfile_age_problem "$DISK_MONITOR_PROM" homelab_disk_collect_timestamp_seconds "$DISK_MONITOR_MAX_AGE" "$DISK_MONITOR_SERVICE" "$DISK_MONITOR_TIMER"
  grep -q '^homelab_disk_group_bytes{' "$DISK_MONITOR_PROM" || printf '크기를 잰 묶음이 하나도 없다. journalctl -u %s\n' "$DISK_MONITOR_SERVICE"
  # 아래는 0인 줄만 찾는다. 성공 여부를 적은 줄이 아예 없으면 실패도 없는 것으로 보인다.
  grep -q '^homelab_disk_group_success{' "$DISK_MONITOR_PROM" || printf '성공 여부를 적은 줄이 없다. journalctl -u %s\n' "$DISK_MONITOR_SERVICE"
  # 수집기 계정이 쓴 글자를 운영자 터미널에 그대로 내지 않는다.
  failed="$(sed -n 's/^homelab_disk_group_success{name="\([^"]*\)"} 0$/\1/p' "$DISK_MONITOR_PROM" \
    | LC_ALL=C sed '/^[a-z0-9-]\{1,63\}$/!s/.*/(이름 형식 밖)/')"
  [ -z "$failed" ] || printf '끝까지 재지 못한 묶음: %s. journalctl -u %s\n' "$(printf '%s' "$failed" | paste -sd ' ')" "$DISK_MONITOR_SERVICE"
}

# ---------------------------------------------------------------- 하드웨어 감시

# 깔 파일을 "원본<TAB>대상" 줄로 낸다. 모드는 모두 0644다.
watchdog_files() {
  printf '%s\t%s\n' "${HOST_DIR}/watchdog/${WATCHDOG_SERVICE}" "${WATCHDOG_UNIT_DIR}/${WATCHDOG_SERVICE}"
  printf '%s\t%s\n' "${HOST_DIR}/watchdog/${WATCHDOG_CONF_NAME}" "${WATCHDOG_CONF_DIR}/${WATCHDOG_CONF_NAME}"
}

# 감시 장치를 커널 쪽에서 본다(install.sh 마지막 확인, verify.sh). 문제를 한 줄씩 내고 빈 출력이 통과다.
# 다른 드라이버가 먼저 올라와 0번을 차지하면 PID1은 그 장치를 연다. 드라이버 이름까지 본다.
watchdog_problems() {
  local v
  v="$(cat "${WATCHDOG_SYSFS}/identity" 2>/dev/null || true)"
  [ "$v" = "$WATCHDOG_MODULE" ] \
    || printf '감시 장치 드라이버가 다르다: %s(기대 %s, %s/identity)\n' "${v:-없음}" "$WATCHDOG_MODULE" "$WATCHDOG_SYSFS"
  v="$(cat "${WATCHDOG_SYSFS}/state" 2>/dev/null || true)"
  [ "$v" = active ] || printf '감시 장치가 켜져 있지 않다(state: %s). PID1이 장치를 열지 않았다\n' "${v:-없음}"
  v="$(cat "${WATCHDOG_SYSFS}/timeout" 2>/dev/null || true)"
  [ "$v" = "$WATCHDOG_SEC" ] || printf '감시 장치 시간이 다르다: %s(기대 %s초)\n' "${v:-없음}" "$WATCHDOG_SEC"
}

# ---------------------------------------------------------------- 노드 IP 지키기

default_route_timer() { printf 'homelab-default-route@%s.timer' "$NODE_IFACE"; }
default_route_service() { printf 'homelab-default-route@%s.service' "$NODE_IFACE"; }

keep_ip_dropin() { printf '/etc/systemd/network/10-netplan-%s.network.d/20-homelab-keep-ip.conf' "$NODE_IFACE"; }

# 깔 파일을 "원본<TAB>대상<TAB>모드" 줄로 낸다. 타이머 쪽과 networkd 설정을 따로 낸다. install.sh가 타이머를 확인한 뒤에만 설정을 깐다.
default_route_files() {
  local src
  printf '%s\t%s\t0755\n' "${HOST_DIR}/keep-ip/renew.sh" "${KEEP_IP_ROOT}${DEFAULT_ROUTE_LIB}/renew.sh"
  for src in homelab-default-route@.service homelab-default-route@.timer; do
    printf '%s\t%s\t0644\n' "${HOST_DIR}/keep-ip/${src}" "${KEEP_IP_ROOT}${DEFAULT_ROUTE_UNIT_DIR}/${src}"
  done
}
keep_ip_dropin_file() { printf '%s\t%s\t0644\n' "${HOST_DIR}/keep-ip/20-homelab-keep-ip.conf" "${KEEP_IP_ROOT}$(keep_ip_dropin)"; }

# 타이머의 "enable 상태, 하위 상태"를 낸다. is-active로는 모자라다. 다음 예약이 없는 타이머(elapsed)도 active다.
# 다음 예약이 있으면 waiting, 서비스가 도는 동안은 running이다.
default_route_timer_state() {
  local timer en sub
  timer="$(default_route_timer)"
  en="$(systemctl is-enabled "$timer" 2>/dev/null || true)"
  sub="$(systemctl show -p SubState --value "$timer" 2>/dev/null || true)"
  printf '%s, %s' "${en:-없음}" "${sub:-없음}"
}

# 끄는 명령. 설정을 먼저 빼야 도중에 멈춰도 타이머 없이 설정만 남지 않는다.
# docs/runbooks-public/bootstrap.md에도 같은 명령이 있다(tools/host-keep-ip.test.sh가 대조).
keep_ip_off_command() {
  printf 'sudo rm -f %s && sudo networkctl reload && sudo systemctl disable --now %s\n' "$(keep_ip_dropin)" "$(default_route_timer)"
}

# ignore_carrier_loss <파일...>: networkd가 읽는 차례로 준 파일들에서 마지막 [Network] IgnoreCarrierLoss= 값을 낸다. 없으면 빈 출력이다.
ignore_carrier_loss() {
  awk '
    FNR == 1 { section = "" }
    /^[[:space:]]*\[/ { section = $1; next }
    section == "[Network]" && /^[[:space:]]*IgnoreCarrierLoss[[:space:]]*=/ { v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); sub(/[[:space:]]+$/, "", v) }
    END { print v }
  ' "$@"
}

# NODE_IFACE에 IgnoreCarrierLoss=yes가 실려 있는지 본다(install.sh 마지막 확인, verify.sh). 문제를 한 줄씩 내고 빈 출력이 통과다.
# networkd는 이 값을 밖으로 보여 주지 않는다. 링크에 실린 drop-in 목록과 그 파일들의 값을 본다. 우리 파일은 켤 때만 있어서
# reload로 읽히기 전에는 목록에 없다.
keep_ip_problems() {
  local loaded dropin p v
  local -a files=()
  loaded="$(loaded_dropins)" || { printf '%s의 링크 상태 파일에서 drop-in 목록을 읽지 못했다\n' "$NODE_IFACE"; return 0; }
  dropin="$(keep_ip_dropin)"
  if ! grep -qxF -- "$dropin" <<<"$loaded"; then
    printf '%s에 drop-in이 실리지 않았다: %s\n' "$NODE_IFACE" "$dropin"
    return 0
  fi
  while IFS= read -r p; do files+=("${KEEP_IP_ROOT}${p}"); done <<<"$loaded"
  if ! v="$(ignore_carrier_loss "${files[@]}" 2>/dev/null)"; then
    printf '%s에 실린 drop-in을 읽지 못했다: %s\n' "$NODE_IFACE" "${loaded//$'\n'/ }"
  elif [ "$v" != yes ]; then
    printf '%s에 실린 drop-in의 IgnoreCarrierLoss가 yes가 아니다(%s): %s\n' "$NODE_IFACE" "${v:-없음}" "${loaded//$'\n'/ }"
  fi
}

# ------------------------------------------------------------------ 삭제 원장 SSD

# 관리하는 fstab 줄. nofail이라 SSD가 없어도 부팅은 계속된다. 대신 마운트 안 된 /mnt/bulk는 루트 디스크의 빈
# 디렉터리라, 그 아래에 원장을 만들면 봇이 빈 원장을 정상으로 읽는다. 그래서 원장 디렉터리는 마운트 대조 뒤에만
# 만들고, PV(platform)도 원본 디렉터리가 없으면 파드가 뜨지 않는다. noexec·nodev·nosuid: 원장 파일만 둔다.
bulk_fstab_line() {
  printf 'LABEL=%s %s ext4 defaults,nodev,nosuid,noexec,nofail,x-systemd.device-timeout=10s 0 2' "$BULK_SSD_LABEL" "$BULK_MOUNT"
}

# FSTAB에서 이 마운트 지점이나 이 라벨을 쓰는 줄(주석 제외)을 공백을 하나로 맞춰 낸다. 빈 출력이 "없음"이다.
# 한 줄이고 bulk_fstab_line과 같으면 "있음", 그 밖은 충돌이다(같은 지점의 다른 줄, 같은 라벨의 다른 지점, 중복).
fstab_bulk_lines() {
  awk -v mp="$BULK_MOUNT" -v spec="LABEL=${BULK_SSD_LABEL}" \
    'NF && $1 !~ /^#/ && ($2 == mp || $1 == spec) { $1 = $1; print }' "$FSTAB"
}

# 지금 BULK_MOUNT에 걸린 마운트를 "원본 형식 옵션 라벨" 줄로 낸다. --mountpoint만 쓴다. findmnt -T는 마운트가 없으면
# 상위 루트 파일시스템을 답해 "마운트됨"으로 읽힌다(설계 B.4 H8). 여러 줄이면 겹쳐 마운트된 것이다.
# 마운트가 없으면 findmnt가 1로 끝난다. 그 경우는 빈 출력으로 낸다.
bulk_mount_lines() {
  findmnt -n -r -o SOURCE,FSTYPE,OPTIONS,LABEL --mountpoint "$BULK_MOUNT" 2>/dev/null || true
}

# bulk_mount_problem [기대 장치]: BULK_MOUNT가 라벨 장치의 ext4로 쓰기 가능하게 하나만 마운트돼 있으면 빈 출력,
# 아니면 이유 한 줄. 기대 장치를 주면(install, root가 blkid로 찾은 것) 원본이 그 장치인지도 본다.
# 라벨만 맞으면 같은 라벨의 다른 디스크(예: 복제한 디스크)를 받을 수 있어 install은 장치까지 맞춘다.
bulk_mount_problem() {
  local lines src fstype opts label
  lines="$(bulk_mount_lines)"
  if [ -z "$lines" ]; then
    printf '%s에 마운트가 없다\n' "$BULK_MOUNT"
    return
  fi
  if [ "$(grep -c . <<<"$lines")" -ne 1 ]; then
    printf '%s에 마운트가 여러 개 겹쳐 있다: %s\n' "$BULK_MOUNT" "${lines//$'\n'/; }"
    return
  fi
  read -r src fstype opts label <<<"$lines"
  if [ -n "${1:-}" ] && [ "$(readlink -f -- "$src")" != "$(readlink -f -- "$1")" ]; then
    printf '%s의 원본이 %s다(기대 %s)\n' "$BULK_MOUNT" "$src" "$1"
  elif [ -z "$label" ]; then
    printf '%s의 원본 %s 라벨을 읽지 못했다(기대 %s)\n' "$BULK_MOUNT" "$src" "$BULK_SSD_LABEL"
  elif [ "$label" != "$BULK_SSD_LABEL" ]; then
    printf '%s의 원본 %s 라벨이 %s다(기대 %s)\n' "$BULK_MOUNT" "$src" "$label" "$BULK_SSD_LABEL"
  elif [ "$fstype" != ext4 ]; then
    printf '%s의 형식이 %s다(기대 ext4)\n' "$BULK_MOUNT" "$fstype"
  else
    case ",${opts}," in
      *,rw,*) ;;
      *) printf '%s가 쓰기 가능(rw)이 아니다: %s. ext4 오류로 읽기 전용이 됐을 수 있다\n' "$BULK_MOUNT" "$opts" ;;
    esac
  fi
}

# stat_problem <stat -c '%u:%g %a %F' 출력> <기대 소유> <기대 모드> <기대 종류> <이름>: 다르면 한 줄 설명, 같으면 빈 출력.
# 빈 파일은 %F가 "regular empty file"이라 regular file로 맞춘다. 심링크는 따라가지 않는다(stat에 -L 없음).
stat_problem() {
  local got="${1/regular empty file/regular file}" expect="$2 $3 $4"
  [ "$got" = "$expect" ] || printf '%s: %s (기대 %s)\n' "$5" "${got:-없음}" "$expect"
}

# quote_names: find -printf '%f\0'가 낸 NUL 구분 이름을 이름마다 %q로 인용해 한 줄로 낸다. 원장 디렉터리 같은 곳의 이름은
# 봇 uid가 정한다. 그대로 sudo 터미널에 내면 이름 속 ESC 시퀀스가 화면을 지우거나 꾸민다. %q는 제어 문자를 $'\E…' 꼴 글자로 바꾼다.
quote_names() {
  local name
  while IFS= read -r -d '' name; do printf '%q ' "$name"; done
}

# utc_second_ok <시각>: YYYY-MM-DDTHH:MM:SSZ 꼴의 시각이 달력에 있는 UTC 초이면 0. 두 표식 판정이 같이 쓴다.
# 꼴만으로는 02-30·13월·24:00 같은 달력 밖 값이 통과한다. date가 그런 값을 거절하거나 다음 날로 넘기므로,
# 파싱한 뒤 같은 문자열로 돌아오는지(왕복) 본다. 두 표식 모두 봇이 같은 왕복을 거쳐야 받는다.
utc_second_ok() {
  [ "$(date -u -d "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" = "$1" ]
}

# ledger_marker_ok <파일 내용>: 원장 계약 v1의 표식이면 0. 정확히 한 줄 + 개행이다. 봇(B2)이 같은 형식을 검사한다.
ledger_marker_ok() {
  local re
  re='^\{"format":"homelab-bot-deletion-ledger","version":1,"generation":"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}","initializedAt":"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)"\}'$'\n''$'
  [[ "$1" =~ $re ]] || return 1
  utc_second_ok "${BASH_REMATCH[1]}"
}

# front_raw_marker_ok <파일 내용> <역할>: 현관 원문 표식 계약 v1이면 0. 정확히 한 줄 + 개행이고 키 순서까지 봇
# (src/front-raw-store.ts parseFrontRawMarker)이 받는 모양과 같다. 역할은 primary(주 폴더) 또는 copy(사본)이다.
front_raw_marker_ok() {
  local re
  re='^\{"format":"homelab-bot-front-raw","version":1,"role":"'"$2"'","generation":"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}","initializedAt":"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)"\}'$'\n''$'
  case "$2" in primary | copy) ;; *) return 1 ;; esac
  [[ "$1" =~ $re ]] || return 1
  utc_second_ok "${BASH_REMATCH[1]}"
}

# path_dev <경로>: 경로가 놓인 파일시스템의 장치 번호. 원문 두 폴더가 다른 디스크인지 이 값으로 가른다.
# tools/host-bulk.test.sh가 한 파일시스템의 임시 디렉터리로 돌리려고 바꾼다.
path_dev() { stat -c '%d' -- "$1"; }

# read_exact <변수> <명령...>: 명령 출력을 끝 개행까지 그대로 변수에 담는다. $(cat)은 끝 개행을 지워
# "한 줄 + 개행"을 가릴 수 없다. 같은 이유로 이 함수의 결과도 $(...)로 받지 않고 변수로 넘긴다.
read_exact() {
  local __c
  __c="$("${@:2}" && printf .)" || return 1
  printf -v "$1" '%s' "${__c%.}"
}

tailscale_self_json() {
  tailscale status --self --peers=false --json 2>/dev/null
}

# TAILNET_JOIN=true면 NODE_MAGICDNS를 채운다. 전체 이름은 env 파일에 두지 않고(tailnet 이름 비공개)
# 실행 때마다 얻는다. 첫 라벨은 TAILNET_DEVICE_NAME(비면 NODE_NAME)과 같아야 한다. 다르면 TLS SAN,
# tailnet kubectl, 이름으로 하는 ssh 확인이 어긋난다. 콘솔에 옛 기기가 남아 있으면 새 등록 이름에 -1이
# 붙고, 옛 기기를 나중에 지워도 이름이 되돌아가지 않는다(C.3.2 0번). 그 사고를 이 비교가 잡는다.
resolve_magicdns() {
  local js state name
  NODE_MAGICDNS=""
  [ "$TAILNET_JOIN" = "true" ] || return 0
  require_cmds tailscale jq
  js="$(tailscale_self_json)" \
    || die "tailscale status가 실패했다. C.3.2 0번(sudo tailscale up --hostname=${TAILNET_DEVICE_NAME})을 먼저 한다"
  state="$(jq -r '.BackendState // ""' <<<"$js")"
  [ "$state" = "Running" ] || die "Tailscale 상태가 Running이 아니다(${state:-알 수 없음}). C.3.2 0번을 먼저 한다"
  name="$(jq -r '.Self.DNSName // "" | rtrimstr(".")' <<<"$js")"
  case "$name" in
    *.*) ;;
    *) die "MagicDNS 이름을 얻지 못했다. tailnet에서 MagicDNS가 켜져 있는지 본다" ;;
  esac
  [ "${name%%.*}" = "$TAILNET_DEVICE_NAME" ] \
    || die "Tailscale 기기 이름의 첫 라벨(${name%%.*})이 TAILNET_DEVICE_NAME(${TAILNET_DEVICE_NAME})과 다르다. 콘솔에서 옛 기기와 -1 접미를 확인한다(C.3.2 0번). 이름을 일부러 바꿨으면 host/clusters/${CLUSTER}.env의 TAILNET_DEVICE_NAME을 고친다"
  NODE_MAGICDNS="$name"
}

# TAILNET_JOIN=false인 호스트(VM)가 tailnet에 들어가 있으면 멈춘다. 사람 기기로 등록된 VM은
# 운영자 ACL로 운영 호스트의 SSH·kubectl 포트에, self 규칙으로 사람 기기 전체에 닿는다(E8 VM 격리 4번).
assert_not_in_tailnet() {
  local js state
  [ "$TAILNET_JOIN" = "false" ] || return 0
  command -v tailscale >/dev/null 2>&1 || return 0
  js="$(tailscale_self_json)" || return 0
  state="$(jq -r '.BackendState // ""' <<<"$js")"
  [ "$state" != "Running" ] \
    || die "TAILNET_JOIN=false인데 이 호스트가 tailnet에 들어가 있다. tailscale logout 뒤 콘솔에서 기기를 지운다"
}

# host/k3s-config.yaml의 자리표시를 채워 출력한다. TAILNET_JOIN=false면 MagicDNS 줄을 뺀다.
# envsubst를 쓰지 않는다. 모르는 변수를 조용히 빈 값으로 바꾸기 때문이다. 대신 남은 ${가 있으면 멈춘다.
render_k3s_config() {
  local line out=""
  # shellcheck disable=SC2016  # 작은따옴표 안의 ${...}는 자리표시 글자 그대로다
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *'${NODE_MAGICDNS}'*) [ "$TAILNET_JOIN" = "true" ] || continue ;;
    esac
    line="${line//'${NODE_NAME}'/"$NODE_NAME"}"
    line="${line//'${NODE_IP}'/"$NODE_IP"}"
    line="${line//'${NODE_MAGICDNS}'/"$NODE_MAGICDNS"}"
    case "${line#"${line%%[![:space:]]*}"}" in
      '#'*) ;;
      *'${'*) die "k3s-config.yaml에 채우지 못한 자리표시가 있다: ${line}" ;;
    esac
    out+="${line}"$'\n'
  done <"$HOST_DIR/k3s-config.yaml"
  if [ "$TAILNET_JOIN" = "true" ] && [ -z "$NODE_MAGICDNS" ]; then
    die "TAILNET_JOIN=true인데 NODE_MAGICDNS가 비어 있다(resolve_magicdns를 먼저 부른다)"
  fi
  printf '%s' "$out"
}

# k3s config(평평한 키, 스칼라나 문자열 목록만)를 "--키<TAB>값" 줄로 바꿔 정렬한다.
# k3s가 config를 플래그로 바꾸는 방식(목록은 항목마다 플래그 하나)과 같은 모양이라
# 라이브 k3s.io/node-args 어노테이션과 바로 비교할 수 있다. 모르는 형식 줄은 BAD로 낸다.
# yq를 쓰지 않는다. 호스트의 yq는 개인 mise 설치라 root PATH와 새 호스트에 있다고 볼 수 없다.
#
# 값이 빈 키(key: "" 또는 항목 없는 key:)도 "--키<TAB>"로 낸다. k3s는 빈 값도 --키=로 넘겨 키가 없을 때의
# 기본값과 다르다(cluster-domain: ""는 cluster.local이 아니다). 이 줄을 버리면 재시작 판단이 틀린다.
#
# config_pairs exact: install.sh가 재시작할지 고를 때 쓴다. 따옴표를 벗기지 않고 파일 순서를 지킨다.
# "0600"과 0600은 YAML에서 문자열과 8진수 정수라 k3s에 다른 값이 가고, 목록은 뒤 항목이 앞 항목을 덮을 수 있다.
# 주석과 빈 줄만 빼므로, 두 config의 exact 출력이 같으면 k3s가 받는 값도 같다.
config_pairs() {
  if [ "${1:-}" = exact ]; then
    config_pairs_awk 1
  else
    config_pairs_awk 0 | LC_ALL=C sort
  fi
}

config_pairs_awk() {
  awk -v exact="$1" '
    # 한 줄 스칼라. 따옴표 안의 #은 주석이 아니다. 닫히지 않은 따옴표, 닫은 뒤 주석 밖 글자는 bad.
    function scalar(v,   q, i, n, c) {
      bad = 0
      sub(/^[[:space:]]+/, "", v)
      q = substr(v, 1, 1)
      if (q != "\"" && q != "'\''") {
        sub(/[[:space:]]+#.*$/, "", v)
        sub(/[[:space:]]+$/, "", v)
        return v
      }
      n = length(v)
      for (i = 2; i <= n; i++) {
        c = substr(v, i, 1)
        if (q == "\"" && c == "\\") { i++; continue }
        if (c == q) {
          if (q == "'\''" && substr(v, i + 1, 1) == q) { i++; continue }
          break
        }
      }
      if (i > n || substr(v, i + 1) !~ /^([[:space:]]+#.*)?[[:space:]]*$/) { bad = 1; return "" }
      v = substr(v, 1, i)
      if (!exact && q == "\"") v = substr(v, 2, length(v) - 2)
      return v
    }
    # 값 없이 끝난 키: 다음 줄이 목록 항목이 아니면 빈 값이다.
    function flush() { if (pend != "") print "--" pend "\t"; pend = "" }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    /^[a-z0-9-]+:/ {
      flush()
      key = $0; sub(/:.*/, "", key)
      raw = $0; sub(/^[^:]*:/, "", raw)
      list = ""
      if (raw ~ /^[[:space:]]*(#.*)?$/) { pend = key; list = key; next }
      val = scalar(raw)
      if (bad || raw !~ /^[[:space:]]/) { print "BAD\t" $0; next }
      print "--" key "\t" val
      next
    }
    /^[[:space:]]+-[[:space:]]/ {
      pend = ""
      raw = $0; sub(/^[[:space:]]+-/, "", raw)
      val = scalar(raw)
      if (list == "" || bad) { print "BAD\t" $0; next }
      print "--" list "\t" val
      next
    }
    { flush(); list = ""; print "BAD\t" $0 }
    END { flush() }
  '
}

# k3s.io/node-args 어노테이션(JSON 배열)을 config_pairs와 같은 모양으로 바꾼다.
# 맨 앞의 하위 명령 server는 뺀다. 플래그와 값이 짝이 맞지 않으면 실패한다.
node_args_pairs() {
  jq -r '
    (if .[0] == "server" then .[1:] else . end) as $a
    | if ($a | length) % 2 != 0 then error("플래그와 값의 짝이 맞지 않는다")
      else range(0; $a | length; 2) as $i | "\($a[$i])\t\($a[$i + 1])" end
  ' | LC_ALL=C sort
}

# k3s config(stdin)의 tls-san 값을 한 줄에 하나씩 낸다.
tls_sans() { config_pairs | awk -F '\t' '$1 == "--tls-san" { print $2 }'; }

# NODE_IP:6443이 SNI 없이 내주는 서빙 인증서의 SAN(DNS·IP)을 한 줄에 하나씩 낸다. 못 받으면 빈 출력이다.
# 인자는 접속 상한(초). verify.sh check_san과 install.sh --k3s의 재시작 뒤 대기가 같은 판정을 쓴다.
# SNI를 보내지 않는 까닭은 verify.sh check_san 주석.
serving_sans() {
  local pem sans
  pem="$(timeout "$1" openssl s_client -connect "${NODE_IP}:6443" -noservername </dev/null 2>/dev/null)" || pem=""
  sans="$(openssl x509 -noout -ext subjectAltName <<<"$pem" 2>/dev/null)" || sans=""
  tr ',' '\n' <<<"$sans" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | sed -n -e 's/^DNS://p' -e 's/^IP Address://p'
}

# missing_sans <tls_sans 출력> <serving_sans 출력>: 인증서에 없는 tls-san을 한 줄에 하나씩 낸다.
# 줄 전체로 비교한다. 부분 일치는 짧은 이름이 빠져도 FQDN 항목에 걸려 통과한다.
missing_sans() {
  local s
  while IFS= read -r s; do
    [ -z "$s" ] || grep -qxF -- "$s" <<<"$2" || printf '%s\n' "$s"
  done <<<"$1"
}

# host/etc/의 모든 파일을 "원본<TAB>대상" 줄로 낸다. 확장자로 거르지 않는다. 화이트리스트는
# 목록 밖 확장자를 조용히 빠뜨린다. 0건이면 성공으로 읽지 않고 멈춘다.
etc_targets() {
  local src rel dest n=0
  while IFS= read -r -d '' src; do
    rel="${src#"$HOST_DIR/etc/"}"
    dest="/etc/${rel//"$IFACE_TOKEN"/"$NODE_IFACE"}"
    [[ ! "$dest" =~ @[A-Z_]+@ ]] || die "경로에 채우지 못한 자리표시가 있다: ${dest}"
    printf '%s\t%s\n' "$src" "$dest"
    n=$((n + 1))
  done < <(find "$HOST_DIR/etc" -type f -print0 | LC_ALL=C sort -z)
  [ "$n" -ge 1 ] || die "host/etc/에서 파일을 찾지 못했다"
}

# etc_targets 가운데 networkd drop-in 대상 경로만 낸다.
network_dropin_targets() {
  local targets
  targets="$(etc_targets)"
  awk -F '\t' '$2 ~ /^\/etc\/systemd\/network\/[^\/]+\.network\.d\// { print $2 }' <<<"$targets"
}

# NODE_IFACE의 networkd 링크 상태 파일 경로. networkd가 이 링크에 실제로 적용한 값이 있다.
# /run/systemd/netif/leases/의 DNS=는 DHCP가 준 원본이라 UseDNS=false여도 남는다. 혼동하지 않는다.
link_state_file() {
  local idx
  idx="$(cat "/sys/class/net/${NODE_IFACE}/ifindex" 2>/dev/null)" \
    || die "인터페이스 ${NODE_IFACE}가 없다(host/clusters/${CLUSTER}.env의 NODE_IFACE)"
  printf '/run/systemd/netif/links/%s' "$idx"
}

# NODE_IFACE에 실린 networkd drop-in의 경로를 읽힌 차례로 한 줄에 하나씩 낸다. 실린 것이 없으면 빈 출력, 읽지 못했거나 키가 없으면 1이다.
# networkd는 경로를 :로 잇고, 경로 속의 :와 \는 \x3a처럼 적는다.
loaded_dropins() {
  local lf line
  lf="$(link_state_file)" || return 1
  line="$(grep '^NETWORK_FILE_DROPINS=' "$lf" 2>/dev/null)" || return 1
  line="${line#*=}"
  line="${line//\"/}"
  [ -z "$line" ] || printf '%b\n' "${line//:/$'\n'}"
}

# NODE_IFACE에 붙은 IPv4 주소 목록(접두 길이 없이).
iface_ipv4s() {
  ip -o -4 addr show dev "$NODE_IFACE" 2>/dev/null | awk '{ sub(/\/.*/, "", $4); print $4 }'
}

# IPv4 주소를 정수로 낸다. 형식이 아니면 1로 끝난다.
ipv4_int() {
  local a b c d
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[2]}" c="${BASH_REMATCH[3]}" d="${BASH_REMATCH[4]}"
  [ "$a" -le 255 ] && [ "$b" -le 255 ] && [ "$c" -le 255 ] && [ "$d" -le 255 ] || return 1
  printf '%d' $(((a << 24) | (b << 16) | (c << 8) | d))
}

# cidr_within <바깥 CIDR> <주소 또는 CIDR>: 둘째가 첫째 안에 통째로 들어가면 0.
cidr_within() {
  local onet olen inet ilen o i mask
  onet="${1%/*}" olen="${1#*/}"
  inet="${2%/*}" ilen=32
  case "$2" in */*) ilen="${2#*/}" ;; esac
  [[ "$olen" =~ ^[0-9]+$ ]] && [[ "$ilen" =~ ^[0-9]+$ ]] || return 1
  [ "$olen" -le 32 ] && [ "$ilen" -le 32 ] && [ "$ilen" -ge "$olen" ] || return 1
  o="$(ipv4_int "$onet")" || return 1
  i="$(ipv4_int "$inet")" || return 1
  mask=$(((0xffffffff << (32 - olen)) & 0xffffffff))
  [ $((o & mask)) -eq $((i & mask)) ]
}

# 해시 자리표시(@EGRESS_HASH@)를 남긴 렌더. 해시는 이 글자 전체의 sha256이다.
egress_unhashed() {
  local d dns="" p tcp=""
  # LAN이 10.0.0.0/8이면 노드 IP가 파드·서비스 대역 안에 들 수 있다(B.8 E4). 그러면 대역 허용이
  # LAN 호스트까지 열고, k3s 자체도 경로가 꼬인다.
  if cidr_within "$POD_CIDR" "$NODE_IP" || cidr_within "$SERVICE_CIDR" "$NODE_IP"; then
    die "NODE_IP ${NODE_IP}가 POD_CIDR ${POD_CIDR}나 SERVICE_CIDR ${SERVICE_CIDR} 안에 있다"
  fi
  for d in $NODE_UPSTREAM_DNS; do
    ipv4_int "$d" >/dev/null || die "NODE_UPSTREAM_DNS에 IPv4가 아닌 값이 있다: ${d}"
    dns+="${dns:+, }${d}"
  done
  # nft 집합 안의 글자로 그대로 들어간다. 숫자가 아닌 값은 규칙을 바꿀 수 있어 여기서 거절한다.
  # 겹친 값은 커널이 하나로 합쳐 올려 verify의 규칙 대조가 늘 어긋나므로 함께 거절한다.
  for p in $LAN_OPEN_TCP; do
    [[ "$p" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$p" -le 65535 ] || die "LAN_OPEN_TCP에 TCP 포트가 아닌 값이 있다: ${p}"
    [[ ", ${tcp}, " != *", ${p}, "* ]] || die "LAN_OPEN_TCP에 같은 포트가 두 번 있다: ${p}"
    tcp+="${tcp:+, }${p}"
  done
  printf '# host/install.sh --egress가 쓴 파일이다. 고치려면 Git의 원본을 고치고 다시 실행한다.\n'
  printf '# 원본: host/egress/egress.nft, 값: host/clusters/%s.env, host/versions.env\n' "$CLUSTER"
  printf 'define NODE_IP = %s\n' "$NODE_IP"
  printf 'define POD_CIDR = %s\n' "$POD_CIDR"
  printf 'define SERVICE_CIDR = %s\n' "$SERVICE_CIDR"
  printf 'define UPSTREAM_DNS = { %s }\n' "$dns"
  printf 'define LAN_IFACE = "%s"\n' "$NODE_IFACE"
  printf 'define LAN_TCP = { %s }\n\n' "$tcp"
  cat "$HOST_DIR/egress/egress.nft"
}

# 파드 egress 규칙(host/egress/egress.nft) 앞에 클러스터 값을 nft define으로 붙이고 표 comment에
# 렌더 해시를 넣어 낸다. 규칙 본문은 nft 변수만 쓰므로 렌더 결과를 nft -c로 그대로 확인할 수 있다.
# install.sh가 이 출력을 EGRESS_RULES로 쓰고, verify.sh가 같은 출력과 라이브 파일·커널 표를 대조한다.
render_egress() {
  local t h
  # 부르는 쪽이 if 안이면 errexit이 꺼져 있다. 렌더 실패를 직접 끝낸다(die는 서브셸만 끝낸다).
  t="$(egress_unhashed)" || exit 1
  [[ "$t" == *'comment "@EGRESS_HASH@"'* ]] || die "host/egress/egress.nft에 comment \"@EGRESS_HASH@\"가 없다"
  h="sha256:$(printf '%s\n' "$t" | sha256sum | cut -d ' ' -f 1)"
  printf '%s\n' "${t//@EGRESS_HASH@/"$h"}"
}

# 렌더 결과(stdin)의 체인별 규칙 줄 수를 {"체인":수} JSON으로 낸다. 주석·빈 줄·base chain 선언 줄은 세지 않는다.
egress_rule_counts() {
  awk '
    /^[[:space:]]*chain [a-z_]+ \{/ { c = $2; n[c] = 0; order[++k] = c; next }
    c == "" { next }
    /^[[:space:]]*}/ { c = ""; next }
    /^[[:space:]]*(#|$)/ || /^[[:space:]]*type [a-z]+ hook / { next }
    { n[c]++ }
    END { printf "{"; for (i = 1; i <= k; i++) printf "%s\"%s\":%d", (i > 1 ? "," : ""), order[i], n[order[i]]; print "}" }
  '
}

# 렌더 결과(stdin)의 체인별 로그 규칙(limit rate N/단위 burst M packets log prefix "...")을 nft JSON 모양으로 낸다.
# {"체인":[{"limit":{...}},{"log":{...}}]}. 커널 판정이 로그 자리를 이 값과 정확히 대조한다.
egress_log_rules() {
  sed -n -E \
    -e 's/^[[:space:]]*chain ([a-z_]+) \{.*/C \1/p' \
    -e 's/^[[:space:]]*limit rate ([0-9]+)\/([a-z]+) burst ([0-9]+) packets log prefix "([^"]*)"$/L \1 \2 \3 \4/p' \
    | awk '$1 == "C" { c = $2; next } $1 == "L" { p = $0; sub(/^L [^ ]+ [^ ]+ [^ ]+ /, "", p); print c "\t" $2 "\t" $3 "\t" $4 "\t" p }' \
    | jq -R -s -c '
      [split("\n")[] | select(length > 0) | split("\t")
        | {key: .[0], value: [{limit: {rate: (.[1] | tonumber), burst: (.[3] | tonumber), per: .[2]}}, {log: {prefix: .[4]}}]}]
      | from_entries'
}

# 커널의 egress 표를 nft JSON으로 낸다. root면 nft로, 아니면 sudo -n(비밀번호를 묻지 않는다)으로 읽는다.
# 0: 읽음, 1: 읽을 권한은 있는데 표가 없거나 nft가 실패, 2: 권한이 없어 읽지 못함(미검증).
# 커널 nft 표는 root만 읽는다. 일반 사용자에게 nft 권한을 주지 않는다(쓰기와 같은 권한이다).
egress_kernel_json() {
  local -a nft=(nft)
  if [ "$(id -u)" -ne 0 ]; then
    sudo -n true 2>/dev/null || return 2
    nft=(sudo -n nft)
  fi
  "${nft[@]}" -j list table inet "$EGRESS_TABLE" 2>/dev/null || return 1
}

# 커널 표(stdin, egress_kernel_json 출력)를 지금 Git 렌더와 대조해 문제를 한 줄씩 낸다. 빈 출력이 통과다.
# 표 comment의 해시가 렌더 해시와 같아야 한다(파일만 바꾸고 reload를 빠뜨리면 여기서 걸린다). 해시는 올린 뒤
# 규칙을 바꿔도 따라 바뀌지 않는다. 그래서 체인마다 규칙을 자리별로 렌더의 규칙과 정확히 대조한다. 허용 verdict나
# 대역 포함만 보면 끝 drop이 남은 채 그 앞 로그 규칙을 counter accept로 바꾼 것, 클러스터 대역을 10.0.0.0/8로
# 넓힌 것이 통과한다. 주소는 구간으로 바꿔 비교한다. nft는 인접 CIDR을 합쳐 올리므로
# (10.42.0.0/16 + 10.43.0.0/16 -> 10.42.0.0/15) 합친 것은 같게, 넓힌 것은 다르게 읽는다.
# 표 flags도 본다. dormant는 규칙을 그대로 둔 채 base chain을 떼어 표 전체를 끈다.
# 아래 want는 host/egress/egress.nft의 규칙 줄과 하나씩 짝이다. 규칙을 바꾸면 둘을 함께 고친다. 줄 수가
# 어긋나면 여기서 실패하고, 실제 nft 출력과의 대조는 tools/host-egress.test.sh(--netns 포함)가 한다.
egress_kernel_problems() {
  local js rendered hash counts logs nonpublic dns lantcp
  js="$(cat)"
  rendered="$(render_egress)" || exit 1
  hash="$(sed -n 's/^[[:space:]]*comment "\(sha256:[0-9a-f]*\)"$/\1/p' <<<"$rendered")"
  counts="$(egress_rule_counts <<<"$rendered")"
  logs="$(egress_log_rules <<<"$rendered")"
  nonpublic="$(sed -n 's/^[[:space:]]*elements = { \(.*\) }$/\1/p' <<<"$rendered" | tr -d ' ' | tr ',' '\n' | jq -R . | jq -cs .)"
  # shellcheck disable=SC2086  # 공백으로 나눈 목록이다
  dns="$(printf '%s\n' $NODE_UPSTREAM_DNS | jq -R . | jq -cs .)"
  # shellcheck disable=SC2086  # 공백으로 나눈 목록이다. 형식은 render_egress가 이미 거절했다
  lantcp="$(printf '%s\n' $LAN_OPEN_TCP | jq -R 'tonumber' | jq -cs .)"
  jq -r --arg hash "$hash" --arg pod "$POD_CIDR" --arg svc "$SERVICE_CIDR" --arg node "$NODE_IP" \
    --arg iface "$NODE_IFACE" --argjson lantcp "$lantcp" \
    --argjson counts "$counts" --argjson logs "$logs" --argjson nonpublic "$nonpublic" --argjson dns "$dns" '
    def ipint: if type == "string" and test("^[0-9]+([.][0-9]+){3}$")
      then split(".") | map(tonumber) | .[0] * 16777216 + .[1] * 65536 + .[2] * 256 + .[3] else null end;
    # 주소 원소 하나 -> [첫 주소, 끝 주소]. 모르는 꼴은 숫자가 아닌 쌍이라 어떤 기대와도 같지 않다.
    def span:
      if type == "string" then ipint as $a | [$a, $a]
      elif type == "object" and has("prefix") and (.prefix.addr | ipint) != null then
        pow(2; 32 - .prefix.len) as $b | ((((.prefix.addr | ipint) / $b) | floor) * $b) as $f | [$f, $f + $b - 1]
      elif type == "object" and has("range") then [(.range[0] | ipint), (.range[1] | ipint)]
      else [null, tojson] end;
    # 주소 하나나 익명 set -> 겹치거나 맞닿은 구간을 합친 목록
    def spans: [(if type == "object" and has("set") then .set[] else . end) | span] | sort
      | reduce .[] as $x ([]; (length - 1) as $i
          | if $i >= 0 and (.[$i][1] | type) == "number" and ($x[0] | type) == "number" and $x[0] <= .[$i][1] + 1
            then .[$i][1] = ([.[$i][1], $x[1]] | max) else . + [$x] end);
    def addr: . == {payload: {protocol: "ip", field: "daddr"}} or . == {payload: {protocol: "ip", field: "saddr"}};
    # 같은 뜻이면 같은 값: counter는 뺀다(세기만 한다). 주소는 구간 목록, 나머지 set·목록은 정렬.
    def canon: map(select(has("counter") | not))
      | map(if has("match") then .match |= (.left as $l | .right |= (
          if ($l | addr) and ((type == "string" and startswith("@")) | not) then {spans: spans}
          elif type == "object" and has("set") then {set: (.set | sort)}
          elif type == "array" then sort
          else . end)) else . end);
    def ip($f): {payload: {protocol: "ip", field: $f}};
    def eq($l; $r): {match: {op: "==", left: $l, right: $r}};
    def ne($l; $r): {match: {op: "!=", left: $l, right: $r}};
    def pfx($s): ($s | split("/")) as $p | {prefix: {addr: $p[0], len: ($p[1] | tonumber)}};
    def r_accept: {accept: null};
    def w_estab: ["established 반환", [{match: {op: "in", left: {ct: {key: "state"}}, right: ["established", "related"]}}, r_accept]];
    def w_node: ["노드 6443·10250", [eq(ip("daddr"); $node), eq({payload: {protocol: "tcp", field: "dport"}}; {set: [6443, 10250]}), r_accept]];
    def w_log($ch): ["verdict 없는 로그", ($logs[$ch] // [{"렌더에 로그 줄이 없다": null}])];
    def w_drop: ["끝 drop", [{drop: null}]];
    def want: {
      forward: [["파드 대역 출발 -> pod_egress", [eq(ip("saddr"); pfx($pod)), {jump: {target: "pod_egress"}}]]],
      input: [["LAN 인터페이스 -> lan_to_node", [eq({meta: {key: "iifname"}}; $iface), {jump: {target: "lan_to_node"}}]],
        ["lo 밖 파드 대역 출발 -> pod_to_node",
        [ne({meta: {key: "iifname"}}; "lo"), eq(ip("saddr"); pfx($pod)), {jump: {target: "pod_to_node"}}]]],
      # 원소가 하나인 집합은 nft가 값 하나로 올린다(tcp dport { 22 } -> tcp dport 22).
      lan_to_node: [w_estab,
        ["ICMP·ICMPv6", [eq({meta: {key: "l4proto"}}; {set: ["icmp", "ipv6-icmp"]}), r_accept]],
        ["DHCP 68·546", [eq({payload: {protocol: "udp", field: "dport"}}; {set: [68, 546]}), r_accept]],
        ["Tailscale 41641", [eq({payload: {protocol: "udp", field: "dport"}}; 41641), r_accept]],
        ["LAN_OPEN_TCP", [eq({payload: {protocol: "tcp", field: "dport"}};
          (if ($lantcp | length) == 1 then $lantcp[0] else {set: $lantcp} end)), r_accept]],
        ["LAN 방송 drop", [eq({meta: {key: "pkttype"}}; {set: ["broadcast", "multicast"]}), {drop: null}]],
        ["SSDP 답 drop", [eq({payload: {protocol: "udp", field: "sport"}}; 1900), {drop: null}]],
        w_log("lan_to_node"), w_drop],
      pod_egress: [w_estab,
        ["파드·서비스 대역", [eq(ip("daddr"); {set: [pfx($pod), pfx($svc)]}), r_accept]],
        w_node,
        ["업스트림 DNS 53", [eq(ip("daddr"); {set: $dns}), eq({meta: {key: "l4proto"}}; {set: ["tcp", "udp"]}),
          eq({payload: {protocol: "th", field: "dport"}}; 53), r_accept]],
        ["공개 TCP 443", [ne(ip("daddr"); "@nonpublic"), eq({payload: {protocol: "tcp", field: "dport"}}; 443), r_accept]],
        ["공개 7844", [ne(ip("daddr"); "@nonpublic"), eq({meta: {key: "l4proto"}}; {set: ["tcp", "udp"]}),
          eq({payload: {protocol: "th", field: "dport"}}; 7844), r_accept]],
        w_log("pod_egress"), w_drop],
      pod_to_node: [w_estab, w_node, w_log("pod_to_node"), w_drop]
    };
    (.nftables // []) as $n
    | [$n[] | .table? // empty] as $t
    | [$n[] | .chain? // empty] as $c
    | [$n[] | .set? // empty | select(.name == "nonpublic")] as $s
    | def rules($ch): [$n[] | .rule? // empty | select(.chain == $ch) | .expr];
      def body($ch): rules($ch) as $r | want[$ch] as $w
        | (if ($r | length) == ($w | length) then empty else "\($ch): 규칙 수 \($r | length), 렌더 \($w | length)" end),
          (range(0; [($r | length), ($w | length)] | min) as $i
            | if ($r[$i] | canon) == ($w[$i][1] | canon) then empty
              else "\($ch): \($i + 1)번째 규칙이 렌더의 \($w[$i][0]) 규칙과 다르다: \($r[$i] | map(select(has("counter") | not)) | tojson)" end);
    (if (want | map_values(length)) == $counts then empty
      else "판정의 기대 규칙(host/lib.sh egress_kernel_problems)이 렌더(host/egress/egress.nft)와 어긋난다. 둘을 함께 고친다" end),
    (if ($t | length) == 0 then "표 inet homelab_egress가 없다" else empty end),
    (if ($t | length) == 1 and $t[0].comment != $hash
      then "표 해시가 지금 렌더와 다르다(커널 \($t[0].comment // "없음"), 렌더 \($hash)). 파일만 바꾸고 reload를 빠뜨렸거나 다른 규칙이 올라와 있다"
      else empty end),
    (if ($t | length) == 1 and ($t[0].flags // [] | if type == "array" then . else [.] end | length) > 0
      then "표 flags가 \($t[0].flags | tojson)다(렌더에는 없다). dormant면 규칙이 남아 있어도 표 전체가 패킷을 보지 않는다"
      else empty end),
    (if ($t | length) == 0 then empty else (
      ([$c[] | select(.hook != null) | "\(.name)/\(.hook)/\(.type)/\(.prio)/\(.policy)"] | sort) as $b
      | (if $b == ["forward/forward/filter/0/accept", "input/input/filter/0/accept"] then empty
         else "base chain이 forward·input(filter, priority 0, policy accept) 둘이 아니다: \($b | join(", "))" end),
      (if ([$c[] | .name] | sort) == ($counts | keys | sort) then empty else "체인 목록이 렌더와 다르다: \([$c[] | .name] | sort | join(","))" end),
      (want | keys_unsorted[] as $ch | body($ch)),
      (if ($s | length) == 1 and ({set: $s[0].elem} | spans) == ({set: ($nonpublic | map(pfx(.)))} | spans)
        then empty else "set nonpublic 원소가 렌더와 다르다" end)
    ) end)
  ' <<<"$js"
}
