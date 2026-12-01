locals {
  # adopt(현재 값 import, 무변경 확인) 다음 단계가 target이다. 환경변수로 건너뛰지 않는다.
  # target도 split DNS·검색 도메인은 첫 사본에서 읽으므로 TF_VAR_dns_adoption_snapshot은 계속 필요하다.
  dns_phase = "target"
}

# 호스트는 이름이 아니라 태그로 찾는다. 콘솔의 기기 이름과 OS 호스트 이름은 바뀔 수 있고, 태그는 ACL(infra/tailscale)이 정한다.
data "tailscale_devices" "all" {}

locals {
  # tag:nuc는 호스트 태그를 tag:host로 옮기는 동안만 받는다(infra/tailscale/policy.hujson의 tagOwners 주석).
  host_tags = ["tag:host", "tag:nuc"]
  host_devices = [
    for device in data.tailscale_devices.all.devices : device
    if length(setintersection(toset(device.tags == null ? [] : device.tags), toset(local.host_tags))) > 0
  ]
  # 인덱스 오류가 precondition의 원인 설명을 가리지 않도록 기본값으로 평가를 계속한다.
  host = try(local.host_devices[0], null)
  host_ipv4 = try([
    for address in local.host.addresses : address
    if startswith(address, "100.") && can(cidrnetmask("${address}/32"))
  ], [])
  desired_dns = {
    override_local_dns = true
    magic_dns          = true
    nameservers = [
      # 호스트 주소는 apply 때 읽는다. 콘솔에서 호스트 IPv4를 바꾸거나 재등록하면 이 root를 다시 apply해야 한다.
      # 옛 주소가 남아도 공용 서버가 답해 증상이 없고, tailnet 기기의 AdGuard Home 경로만 조용히 끊긴다.
      { address = try(local.host_ipv4[0], ""), use_with_exit_node = false },
      { address = "94.140.14.14", use_with_exit_node = false },
      { address = "94.140.15.15", use_with_exit_node = false }
    ]
    # D-08이 바꾸지 않는 사용자 split DNS와 검색 도메인은 첫 사본에서 보존한다.
    split_dns    = var.dns_adoption_snapshot.split_dns
    search_paths = var.dns_adoption_snapshot.search_paths
  }
  dns = local.dns_phase == "adopt" ? var.dns_adoption_snapshot : local.desired_dns
}

# DNS 전체를 소유하므로 처음부터 import한다. ID는 provider에서 의미 없는 임의 문자열이다.
import {
  to = tailscale_dns_configuration.homelab
  id = "dns_configuration"
}

resource "tailscale_dns_configuration" "homelab" {
  override_local_dns = local.dns.override_local_dns
  magic_dns          = local.dns.magic_dns
  search_paths       = local.dns.search_paths

  dynamic "nameservers" {
    for_each = local.dns.nameservers
    content {
      address            = nameservers.value.address
      use_with_exit_node = nameservers.value.use_with_exit_node
    }
  }

  dynamic "split_dns" {
    for_each = local.dns.split_dns
    content {
      domain = split_dns.value.domain
      dynamic "nameservers" {
        for_each = split_dns.value.nameservers
        content {
          address            = nameservers.value.address
          use_with_exit_node = nameservers.value.use_with_exit_node
        }
      }
    }
  }

  lifecycle {
    # count로 호스트 부재를 표현하면 DNS 설정 전체를 지우는 계획이 나온다. 복구 중에는 이 root를 apply하지 않는다.
    prevent_destroy = true

    precondition {
      condition     = contains(["adopt", "target"], local.dns_phase)
      error_message = "dns_phase는 adopt 또는 target만 허용한다."
    }
    precondition {
      condition     = length(local.host_devices) == 1
      error_message = "호스트 태그(tag:host)를 단 기기는 정확히 1대여야 한다. DNS 적용을 중단한다."
    }
    precondition {
      # D-11 (c): 태그 기기는 사용자 소유가 아니라 소유자로 가리지 않는다. 태그가 호스트 태그 하나인지로 본다.
      condition     = try(length(local.host.tags) == 1 && contains(local.host_tags, tolist(local.host.tags)[0]), false)
      error_message = "호스트는 태그가 tag:host 하나인 기기여야 한다(D-11 (c))."
    }
    precondition {
      # 태그 기기는 키 만료가 기본으로 꺼진다. 켜져 있으면 만료 때 tailnet 전역 DNS가 죽은 주소를 가리킨다.
      condition     = try(local.host.key_expiry_disabled == true, false)
      error_message = "호스트 키 만료가 꺼져 있어야 한다."
    }
    precondition {
      condition     = length(local.host_ipv4) == 1
      error_message = "호스트에는 100.으로 시작하는 IPv4가 정확히 1개 필요하다."
    }
  }
}
