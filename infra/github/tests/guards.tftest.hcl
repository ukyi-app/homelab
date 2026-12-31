# guard 음성 시험(설계 C.3.9 CI 시험). 자격 없이 mock provider로 HCL 식만 검증한다. 실제 API 응답 모양의 변화는 보지 못한다.
#
# 모든 guard 인스턴스에 정상 JSON을 파일 단위 override_data로 넣고, run마다 하나만 망가뜨린다.
#
# command는 guard 종류로 고른다(Terraform 1.16 test 실측. 설계 C.3.9의 apply 하나로는 안 된다).
# - 의존이 있어 미뤄지는 guard 3·4·9의 관리 자원 쪽은 apply다. plan이면 평가되지 않아 expect_failures가 성립하지 않는다.
#   run마다 state_key를 달리해 빈 state에서 자원을 만들게 한다. 앞 run이 만든 state를 이어 쓰면 변경이 없어 guard가
#   plan 때 평가되고, apply run의 plan 단계 기대 실패를 Terraform test는 "Expected failure while planning"으로 실패 처리한다.
#   state_key 없는 plan run(g3_app_extra, g4_checks_bypass, g4_app_main_app_bypass 등)은 첫 run all_guards_pass(apply)가
#   기본 state에 만든 자원을 이어 써 변경이 없으므로 guard가 plan 때 평가된다. 그래서 all_guards_pass는 맨 앞에 둔다.
# - 의존이 없어 plan 때 늘 평가되는 guard(1·2·5·6·7·8, repo·org secret)는 plan이다. 같은 이유로 apply로는 시험할 수 없다.
# 덮어쓰지 않은 계산 문자열은 mock이 임의 8자를 넣어 나머지 guard까지 실패한다.
#
# guard 8의 org public 저장소 응답은 app-repos.json에서 만든다. app new의 목록 PR은 app-repos.json만 고치므로,
# 이름을 손으로 적어 두면 그 PR의 ci가 여기서 깨진다. ci는 mock이라 실제 org를 읽지 않는다.
# file() 경로는 terraform test를 도는 root(infra/github) 기준이다. 시험 파일의 variables는 override_data에서 못 쓴다.

variables {
  homelab_deploy_app_id = 1000001
  homelab_merge_app_id  = 1000002
  homelab_writer_app_id = 1000003
  renovate_app_id       = 1000004
  # 저장소가 적어 둔 값과 상관없이 쓰기 App을 설치하기 전의 모습에서 본다. 연 뒤의 모습은 opened_ run이 목록을 넘겨 보고,
  # 저장소가 실제로 적어 둔 값은 declared_private_writer_installed가 본다.
  private_writer_installed = []
}

mock_provider "github" {}

override_data {
  target = data.github_rest_api.token_admin
  values = { code = 200, body = "{\"permissions\":{\"admin\":true}}" }
}

override_data {
  target = data.github_rest_api.repo_homelab
  values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"allow_auto_merge\":false,\"allow_squash_merge\":true,\"allow_merge_commit\":false,\"allow_rebase_merge\":false,\"delete_branch_on_merge\":true,\"pull_request_creation_policy\":\"collaborators_only\"}" }
}

override_data {
  target = data.github_rest_api.repo_app
  values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"security_and_analysis\":{\"secret_scanning\":{\"status\":\"enabled\"},\"secret_scanning_push_protection\":{\"status\":\"enabled\"}},\"pull_request_creation_policy\":\"collaborators_only\"}" }
}

override_data {
  target = data.github_rest_api.repo_private_writer
  values = { code = 200, body = "{\"visibility\":\"private\",\"default_branch\":\"main\"}" }
}

override_data {
  target = data.github_rest_api.private_vulnerability_reporting
  values = { code = 200, body = "{\"enabled\":true}" }
}

override_data {
  target = data.github_rest_api.interaction_limit_org
  values = { code = 200, body = "{\"limit\":\"collaborators_only\",\"origin\":\"organization\",\"expires_at\":\"2999-01-01T00:00:00Z\"}" }
}

override_data {
  target = data.github_rest_api.rulesets_homelab
  values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
}

override_data {
  target = data.github_rest_api.rulesets_app
  values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"writer-fence\"}]" }
}

# 인스턴스 override가 같은 자원의 전체 override보다 우선한다. writer 설치 저장소만 이름이 둘이다.
override_data {
  target = data.github_rest_api.rulesets_app["homelab-smoke"]
  values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
}

override_data {
  target = data.github_rest_api.rulesets_app["homelab-bot"]
  values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"main-checks\"},{\"name\":\"writer-fence\"}]" }
}

override_data {
  target = data.github_rest_api.rulesets_private
  values = { code = 200, body = "[{\"name\":\"writer-fence\"}]" }
}

override_data {
  target = data.github_rest_api.rulesets_private["olive-knowledge"]
  values = { code = 200, body = "[{\"name\":\"private-main\"},{\"name\":\"writer-fence\"}]" }
}

override_data {
  target = data.github_rest_api.bypass_private_main
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_bot_branches
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
}

# 기본은 관리자뿐이다. 브랜치를 쓰는 App이 있는 저장소만 인스턴스로 덮는다.
override_data {
  target = data.github_rest_api.bypass_writer_fence
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_writer_fence["homelab"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_writer_fence["homelab-app-template"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_writer_fence["homelab-probe"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_writer_fence["homelab-smoke"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_bot_main_checks
  values = { code = 200, body = "{\"bypass_actors\":[]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["main-interim"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["main-checks"]
  values = { code = 200, body = "{\"bypass_actors\":[]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["main-review"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["deploy-branches"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["release-tags-lock"]
  values = { code = 200, body = "{\"bypass_actors\":[]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["release-tags-create"]
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"}]}" }
}

override_data {
  target = data.github_rest_api.bypass_homelab["release-name-branches"]
  values = { code = 200, body = "{\"bypass_actors\":[]}" }
}

override_data {
  target = data.github_rest_api.bypass_app
  values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"}]}" }
}

override_data {
  target = data.github_rest_api.codeowners
  values = { code = 200, body = "{\"errors\":[]}" }
}

override_data {
  target = data.github_rest_api.codeowners_content
  values = { code = 200, body = "{\"content\":\"IyDsvZTrk5wg7IaM7Jyg7J6QCiogQHVra2llZQo=\"}" }
}

override_data {
  target = data.github_rest_api.codeowners_shadow
  values = { code = 404, body = "{\"message\":\"Not Found\"}" }
}

override_data {
  target = data.github_rest_api.branch_protection
  values = { code = 404, body = "{\"message\":\"Branch not protected\"}" }
}

override_data {
  target = data.github_rest_api.fork_approval_org
  values = { code = 200, body = "{\"approval_policy\":\"all_external_contributors\"}" }
}

override_data {
  target = data.github_rest_api.fork_approval
  values = { code = 200, body = "{\"approval_policy\":\"all_external_contributors\"}" }
}

override_data {
  target = data.github_rest_api.public_repos
  values = { code = 200, body = jsonencode(concat([for n in concat(["homelab", "homelab-app-template"], jsondecode(file("app-repos.json"))) : { name = n, archived = false }], [{ name = "old", archived = true }])) }
}

# 보관된 것은 이름 집합에서 빠지고 개수에는 든다.
override_data {
  target = data.github_rest_api.private_repos
  values = { code = 200, body = "[{\"name\":\"homelab-bot-ops\",\"archived\":false},{\"name\":\"olive-knowledge\",\"archived\":false},{\"name\":\"old-private\",\"archived\":true}]" }
}

override_data {
  target = data.github_rest_api.org_private_count
  values = { code = 200, body = "{\"owned_private_repos\":3}" }
}

override_data {
  target = data.github_rest_api.automerge_policies
  values = { code = 200, body = "{\"total_count\":1,\"branch_policies\":[{\"name\":\"main\",\"type\":\"branch\"}]}" }
}

override_data {
  target = data.github_rest_api.automerge_secrets
  values = { code = 200, body = "{\"total_count\":1,\"secrets\":[{\"name\":\"HOMELAB_MERGE_KEY\"}]}" }
}

override_data {
  target = data.github_rest_api.repo_secrets
  values = { code = 200, body = "{\"total_count\":0,\"secrets\":[]}" }
}

override_data {
  target = data.github_rest_api.org_secrets
  values = { code = 200, body = "{\"total_count\":0,\"secrets\":[]}" }
}

run "all_guards_pass" {
  command = apply
}

run "sync_before_key_is_ok" {
  command = apply
  override_data {
    target = data.github_rest_api.automerge_secrets
    values = { code = 200, body = "{\"total_count\":0,\"secrets\":[]}" }
  }
}

run "g1_token_not_admin" {
  # 쓰기 권한 없는 토큰
  command = plan
  override_data {
    target = data.github_rest_api.token_admin
    values = { code = 200, body = "{\"permissions\":{\"admin\":false}}" }
  }
  expect_failures = [data.github_rest_api.token_admin]
}

run "g1_anonymous" {
  # 익명 폴백: permissions가 없다
  command = plan
  override_data {
    target = data.github_rest_api.token_admin
    values = { code = 200, body = "{\"name\":\"homelab\"}" }
  }
  expect_failures = [data.github_rest_api.token_admin]
}

run "g2_auto_merge_on" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_homelab
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"allow_auto_merge\":true,\"allow_squash_merge\":true,\"allow_merge_commit\":false,\"allow_rebase_merge\":false,\"delete_branch_on_merge\":true,\"pull_request_creation_policy\":\"collaborators_only\"}" }
  }
  expect_failures = [data.github_rest_api.repo_homelab]
}

run "g2_merge_commit_on" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_homelab
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"allow_auto_merge\":false,\"allow_squash_merge\":true,\"allow_merge_commit\":true,\"allow_rebase_merge\":false,\"delete_branch_on_merge\":true,\"pull_request_creation_policy\":\"collaborators_only\"}" }
  }
  expect_failures = [data.github_rest_api.repo_homelab]
}

run "g2_default_branch_homelab" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_homelab
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"develop\",\"allow_auto_merge\":false,\"allow_squash_merge\":true,\"allow_merge_commit\":false,\"allow_rebase_merge\":false,\"delete_branch_on_merge\":true,\"pull_request_creation_policy\":\"collaborators_only\"}" }
  }
  expect_failures = [data.github_rest_api.repo_homelab]
}

run "g2_default_branch_app" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_app["files"]
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"master\",\"security_and_analysis\":{\"secret_scanning\":{\"status\":\"enabled\"},\"secret_scanning_push_protection\":{\"status\":\"enabled\"}},\"pull_request_creation_policy\":\"collaborators_only\"}" }
  }
  expect_failures = [data.github_rest_api.repo_app]
}

run "g2_app_push_protection_off" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_app["files"]
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"security_and_analysis\":{\"secret_scanning\":{\"status\":\"enabled\"},\"secret_scanning_push_protection\":{\"status\":\"disabled\"}},\"pull_request_creation_policy\":\"collaborators_only\"}" }
  }
  expect_failures = [data.github_rest_api.repo_app]
}

run "g2_app_private" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_app["homelab-bot"]
    values = { code = 200, body = "{\"visibility\":\"private\",\"default_branch\":\"main\",\"security_and_analysis\":{\"secret_scanning\":{\"status\":\"enabled\"},\"secret_scanning_push_protection\":{\"status\":\"enabled\"}},\"pull_request_creation_policy\":\"collaborators_only\"}" }
  }
  expect_failures = [data.github_rest_api.repo_app]
}

run "g2_listed_not_created" {
  # app-repos.json에 넣고 저장소를 아직 만들지 않은 사이. 저장소 GET이 404라 plan이 멈춘다(apply까지 가지 않는다).
  command = plan
  override_data {
    target = data.github_rest_api.repo_app["homelab-probe"]
    values = { code = 404, body = "{\"message\":\"Not Found\"}" }
  }
  expect_failures = [data.github_rest_api.repo_app]
}

run "g2_private_writer_not_created" {
  # 목록 PR은 병합됐고 저장소는 아직 만들지 않은 사이. plan이 멈춰 apply까지 가지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.repo_private_writer
    values = { code = 404, body = "{\"message\":\"Not Found\"}" }
  }
  expect_failures = [data.github_rest_api.repo_private_writer]
}

run "g2_private_writer_made_public" {
  # 지식 저장소가 공개로 바뀌면 비공개 글이 드러난다.
  command = plan
  override_data {
    target = data.github_rest_api.repo_private_writer
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\"}" }
  }
  expect_failures = [data.github_rest_api.repo_private_writer]
}

run "g2_private_writer_default_branch" {
  # private-main은 main을 지킨다. 기본 브랜치가 다르면 PR이 지켜지지 않는 브랜치로 열린다.
  command = plan
  override_data {
    target = data.github_rest_api.repo_private_writer
    values = { code = 200, body = "{\"visibility\":\"private\",\"default_branch\":\"master\"}" }
  }
  expect_failures = [data.github_rest_api.repo_private_writer]
}

run "g2_pvr_off" {
  command = plan
  override_data {
    target = data.github_rest_api.private_vulnerability_reporting["homelab-app-template"]
    values = { code = 200, body = "{\"enabled\":false}" }
  }
  expect_failures = [data.github_rest_api.private_vulnerability_reporting]
}

run "g2_pr_creation_all_homelab" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_homelab
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"allow_auto_merge\":false,\"allow_squash_merge\":true,\"allow_merge_commit\":false,\"allow_rebase_merge\":false,\"delete_branch_on_merge\":true,\"pull_request_creation_policy\":\"all\"}" }
  }
  expect_failures = [data.github_rest_api.repo_homelab]
}

run "g2_pr_creation_all_app" {
  command = plan
  override_data {
    target = data.github_rest_api.repo_app["homelab-probe"]
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"security_and_analysis\":{\"secret_scanning\":{\"status\":\"enabled\"},\"secret_scanning_push_protection\":{\"status\":\"enabled\"}},\"pull_request_creation_policy\":\"all\"}" }
  }
  expect_failures = [data.github_rest_api.repo_app]
}

run "g2_pr_creation_field_missing" {
  # 문서에 없는 필드라 이름이 바뀌면 응답에서 빠진다. 막는 쪽으로 실패해야 한다.
  command = plan
  override_data {
    target = data.github_rest_api.repo_app["files"]
    values = { code = 200, body = "{\"visibility\":\"public\",\"default_branch\":\"main\",\"security_and_analysis\":{\"secret_scanning\":{\"status\":\"enabled\"},\"secret_scanning_push_protection\":{\"status\":\"enabled\"}}}" }
  }
  expect_failures = [data.github_rest_api.repo_app]
}

run "g2_interaction_limit_none_empty" {
  # limit이 없으면 빈 응답(문서). 빈 본문과 {} 둘 다 본다.
  command = plan
  override_data {
    target = data.github_rest_api.interaction_limit_org
    values = { code = 200, body = "" }
  }
  expect_failures = [data.github_rest_api.interaction_limit_org]
}

run "g2_interaction_limit_none_object" {
  command = plan
  override_data {
    target = data.github_rest_api.interaction_limit_org
    values = { code = 200, body = "{}" }
  }
  expect_failures = [data.github_rest_api.interaction_limit_org]
}

run "g2_interaction_limit_contributors" {
  command = plan
  override_data {
    target = data.github_rest_api.interaction_limit_org
    values = { code = 200, body = "{\"limit\":\"contributors_only\",\"origin\":\"organization\",\"expires_at\":\"2999-01-01T00:00:00Z\"}" }
  }
  expect_failures = [data.github_rest_api.interaction_limit_org]
}

run "g2_interaction_limit_expired" {
  command = plan
  override_data {
    target = data.github_rest_api.interaction_limit_org
    values = { code = 200, body = "{\"limit\":\"collaborators_only\",\"origin\":\"organization\",\"expires_at\":\"2020-01-01T00:00:00Z\"}" }
  }
  expect_failures = [data.github_rest_api.interaction_limit_org]
}

run "g2_interaction_limit_within_45d" {
  # 지금+44일. 아직 유효하지만 45일 안이라 멈춘다. 시험 파일에는 plantimestamp()가 없어 timestamp()로 만든다(경계 양쪽 1일 여유).
  command = plan
  override_data {
    target = data.github_rest_api.interaction_limit_org
    values = { code = 200, body = jsonencode({ limit = "collaborators_only", origin = "organization", expires_at = timeadd(timestamp(), "1056h") }) }
  }
  expect_failures = [data.github_rest_api.interaction_limit_org]
}

run "g2_interaction_limit_after_45d" {
  # 지금+46일은 통과한다(경계 반대쪽).
  command = plan
  override_data {
    target = data.github_rest_api.interaction_limit_org
    values = { code = 200, body = jsonencode({ limit = "collaborators_only", origin = "organization", expires_at = timeadd(timestamp(), "1104h") }) }
  }
}

run "g3_extra_ruleset" {
  # 선언 밖 ruleset(disabled여도)
  command   = apply
  state_key = "g3_extra_ruleset"
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"bot-branches\"},{\"name\":\"probe\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_homelab]
}

run "g3_duplicate_name" {
  # 같은 이름 둘
  command   = apply
  state_key = "g3_duplicate_name"
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_homelab]
}

run "g3_homelab_without_bot_branches" {
  # homelab에 설치했는데 E가 빠졌다. 그대로 두면 아무 신원이나 homelab의 bot/ 브랜치를 덮는다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_homelab]
}

run "g3_homelab_duplicate_bot_branches" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"bot-branches\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_homelab]
}

run "g3_homelab_any_order" {
  # GitHub의 목록 순서에 기대지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"bot-branches\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"deploy-branches\"},{\"name\":\"main-review\"},{\"name\":\"main-checks\"},{\"name\":\"main-interim\"},{\"name\":\"writer-fence\"}]" }
  }
}

run "g3_homelab_waits_for_bot_branches_change" {
  # E만 바뀌어도 homelab의 guard 3은 apply 뒤로 미뤄진다. depends_on에서 E가 빠지면 망가진 응답을 plan 때 읽어 이 run이 실패한다.
  # 첫 apply가 이 경우다. E가 없는 응답을 plan에서 읽어 멈추면 E를 만들 수 없다.
  command = plan
  variables {
    homelab_writer_app_id = 1000009
  }
  override_data {
    target = data.github_rest_api.bypass_bot_branches
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000009,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"writer-fence\"}]" }
  }
}

run "g3_app_extra" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["files"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"other\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_writer_repo_without_bot_branches" {
  # 설치 저장소에서 E가 빠졌다. 그대로 두면 아무 신원이나 bot/ 브랜치를 덮는다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-smoke"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_writer_repo_without_app_main" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-smoke"]
    values = { code = 200, body = "[{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_writer_repo_extra" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-smoke"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"bot-branches\"},{\"name\":\"other\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_writer_repo_duplicate" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-smoke"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"bot-branches\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_writer_repo_any_order" {
  # GitHub의 목록 순서에 기대지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-smoke"]
    values = { code = 200, body = "[{\"name\":\"bot-branches\"},{\"name\":\"app-main\"},{\"name\":\"writer-fence\"}]" }
  }
}

run "g3_other_app_has_bot_branches" {
  # 설치하지 않은 앱 저장소의 bot-branches는 선언 밖 ruleset이다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["files"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_template_has_bot_branches" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-app-template"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_waits_for_bot_branches_change" {
  # E만 바뀌어도 guard 3은 apply 뒤로 미뤄진다. depends_on에서 E가 빠지면 망가진 응답을 plan 때 읽어 이 run이 실패한다.
  # guard 4는 이 변경과 상관없이 통과하도록 바뀐 App ID로 응답을 맞춘다.
  command = plan
  variables {
    homelab_writer_app_id = 1000009
  }
  override_data {
    target = data.github_rest_api.bypass_bot_branches
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000009,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-smoke"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"writer-fence\"}]" }
  }
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"writer-fence\"}]" }
  }
}

run "g3_blocked_repo_without_fence" {
  # 막는 저장소에서 F가 빠졌다. 쓰기 App을 모든 저장소로 설치하면 올리브가 자기 코드의 브랜치를 쓴다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["olive"]
    values = { code = 200, body = "[{\"name\":\"app-main\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_target_repo_without_fence" {
  # 다른 앱 저장소에서 F가 빠졌다. bot-branches도 없어 main 말고는 아무 브랜치나 열린다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["files"]
    values = { code = 200, body = "[{\"name\":\"app-main\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_homelab_without_fence" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"bot-branches\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_homelab]
}

run "g3_bot_without_checks" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_app["homelab-bot"]
    values = { code = 200, body = "[{\"name\":\"app-main\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_app]
}

run "g3_private_without_fence" {
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["homelab-bot-ops"]
    values = { code = 200, body = "[]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_blocked_has_bot_branches" {
  # 막는 비공개 저장소의 bot-branches는 선언 밖 ruleset이다. 쓰기 App에 bot/을 여는 규칙이다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["homelab-bot-ops"]
    values = { code = 200, body = "[{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_blocked_has_main" {
  # 막는 비공개 저장소에는 private-main을 걸지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["homelab-bot-ops"]
    values = { code = 200, body = "[{\"name\":\"private-main\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_writer_no_rulesets" {
  # 저장소는 있는데 규칙이 하나도 없다. 그대로 두면 쓰기 권한이 있는 신원이 main에 바로 쓴다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_writer_without_main" {
  # main 규칙이 빠지면 F를 지나가는 관리자의 push가 PR 없이 main에 들어간다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_writer_has_bot_branches" {
  # 쓰기 App을 설치한 목록에 없으면 bot-branches는 선언 밖 ruleset이다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"private-main\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_writer_without_fence" {
  # F가 빠지면 main 밖의 브랜치를 쓰기 권한이 있는 아무 신원이나 쓴다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"private-main\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_private_plan_rejects_rulesets" {
  # 요금제가 내려가면 비공개 저장소의 ruleset 조회가 403이다.
  command = plan
  override_data {
    target = data.github_rest_api.rulesets_private["homelab-bot-ops"]
    values = { code = 403, body = "{\"message\":\"Upgrade to GitHub Pro or make this repository public to enable this feature.\"}" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "g3_waits_for_writer_fence_change" {
  # F만 바뀌어도 guard 3은 apply 뒤로 미뤄진다. depends_on에서 F가 빠지면 F가 없는 응답을 plan 때 읽어 이 run이 실패한다.
  # 첫 apply가 이 경우다. F가 없는 응답을 plan에서 읽어 멈추면 F를 만들 수 없다.
  # Renovate App ID는 F만 쓴다. guard 4는 이 변경과 상관없이 통과하도록 바뀐 ID로 응답을 맞춘다.
  command = plan
  variables {
    renovate_app_id = 1000009
  }
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000009,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab-app-template"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000009,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab-probe"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000009,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000009,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  override_data {
    target = data.github_rest_api.rulesets_homelab
    values = { code = 200, body = "[{\"name\":\"main-interim\"},{\"name\":\"main-checks\"},{\"name\":\"main-review\"},{\"name\":\"deploy-branches\"},{\"name\":\"release-tags-lock\"},{\"name\":\"release-tags-create\"},{\"name\":\"release-name-branches\"},{\"name\":\"bot-branches\"}]" }
  }
  override_data {
    target = data.github_rest_api.rulesets_app["files"]
    values = { code = 200, body = "[{\"name\":\"app-main\"}]" }
  }
  override_data {
    target = data.github_rest_api.rulesets_private["homelab-bot-ops"]
    values = { code = 200, body = "[]" }
  }
}

run "g4_checks_bypass" {
  # 필수 검사에 bypass
  command = plan
  override_data {
    target = data.github_rest_api.bypass_homelab["main-checks"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_release_name_branches_bypass" {
  # 같은 이름의 브랜치 금지(D3)에 관리자 bypass가 생기면 관리자 쪽 신원이 태그 이름의 브랜치를 만들 수 있다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_homelab["release-name-branches"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_exempt" {
  # exempt는 규칙을 돌리지 않고 기록도 없다
  command   = apply
  state_key = "g4_exempt"
  override_data {
    target = data.github_rest_api.bypass_homelab["main-review"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"exempt\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_codex_in_bypass" {
  # 다른 App(Codex Connector 등)이 bypass에 들어감(D-26 조건 (1))
  command   = apply
  state_key = "g4_codex_in_bypass"
  override_data {
    target = data.github_rest_api.bypass_homelab["main-review"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_no_bypass_field" {
  # 쓰기 권한 없는 토큰에는 bypass_actors가 없다
  command   = apply
  state_key = "g4_no_bypass_field"
  override_data {
    target = data.github_rest_api.bypass_homelab["release-tags-lock"]
    values = { code = 200, body = "{\"name\":\"release-tags-lock\"}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_app_main_app_bypass" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_app["homelab-bot"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_app]
}

run "g4_writer_bypass_copied_to_app_main" {
  # E의 bypass를 앱 main에 복사하면 writer가 앱 main에 직접 쓴다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_app["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_app]
}

run "g4_private_main_writer" {
  # 쓰기 App이 private-main을 지나가면 모델이 쓴 글이 관리자 병합 없이 main에 들어간다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_private_main["olive-knowledge"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_private_main]
}

run "g4_private_main_admin_always" {
  # always 모드면 관리자의 실수한 push가 PR 없이 main에 들어간다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_private_main["olive-knowledge"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_private_main]
}

run "g4_private_main_no_bypass_field" {
  # 쓰기 권한 없는 토큰에는 bypass_actors가 없다
  command = plan
  override_data {
    target = data.github_rest_api.bypass_private_main["olive-knowledge"]
    values = { code = 200, body = "{\"name\":\"private-main\"}" }
  }
  expect_failures = [data.github_rest_api.bypass_private_main]
}

run "g4_private_writer_fence_has_writer" {
  # F를 지나가면 쓰기 App이 설치되는 순간 아무 브랜치나 쓴다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["olive-knowledge"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_bot_branches_extra_actor" {
  # 다른 App이 더 들어옴
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_admin_actor" {
  # 관리자 역할도 E를 우회하지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_other_app" {
  # 다른 App으로 바뀜(Integration 종류와 모드는 같다)
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_pull_request_mode" {
  # 모드가 다르면 게시 서버의 브랜치 push가 막힌다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_exempt" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"exempt\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_no_actor" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_no_bypass_field" {
  # 쓰기 권한 없는 토큰에는 bypass_actors가 없다
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"name\":\"bot-branches\"}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_bot_branches_after_apply" {
  # 빈 state에서는 E 생성이 예정돼 있어 guard 4가 apply 뒤에 평가된다.
  command   = apply
  state_key = "g4_bot_branches_after_apply"
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab-smoke"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_homelab_bot_branches_other_app" {
  # 다른 App으로 바뀜(Integration 종류와 모드는 같다)
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_homelab_bot_branches_admin_actor" {
  # 관리자 역할도 E를 우회하지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_homelab_bot_branches_pull_request_mode" {
  # 모드가 다르면 writer의 브랜치 push가 막힌다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_homelab_bot_branches_exempt" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"exempt\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_homelab_bot_branches_no_actor" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_homelab_bot_branches_after_apply" {
  # 빈 state에서는 E 생성이 예정돼 있어 guard 4가 apply 뒤에 평가된다.
  command   = apply
  state_key = "g4_homelab_bot_branches_after_apply"
  override_data {
    target = data.github_rest_api.bypass_bot_branches["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "g4_writer_bypass_copied_to_main_review" {
  # E의 bypass를 main에 복사하면 writer가 homelab main에 직접 쓰고, Argo CD가 그것을 곧 적용한다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_homelab["main-review"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_writer_bypass_copied_to_main_checks" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_homelab["main-checks"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_writer_bypass_copied_to_deploy_branches" {
  # deploy/를 만들 수 있으면 조건 2의 브랜치 검사가 이 신원을 막지 못한다. 남는 것은 조건 1뿐이다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_homelab["deploy-branches"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_homelab]
}

run "g4_fence_writer_in_blocked_repo" {
  # writer가 F를 지나가면 울타리가 없는 것과 같다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab-bot"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_writer_in_target_repo" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_private_writer" {
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab-bot-ops"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_without_admin" {
  # 관리자가 빠지면 관리자의 브랜치 push와 병합이 막힌다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["olive"]
    values = { code = 200, body = "{\"bypass_actors\":[]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_without_deploy_app" {
  # 배포 App이 빠지면 배포 PR의 브랜치를 만들지 못한다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_merge_app_pull_request_mode" {
  # 모드가 다르면 병합 App의 병합은 되고 병합 뒤 브랜치 삭제가 막힌다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["homelab"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000001,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":1000002,\"actor_type\":\"Integration\",\"bypass_mode\":\"pull_request\"},{\"actor_id\":1000004,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_no_bypass_field" {
  # 쓰기 권한 없는 토큰에는 bypass_actors가 없다
  command = plan
  override_data {
    target = data.github_rest_api.bypass_writer_fence["files"]
    values = { code = 200, body = "{\"name\":\"writer-fence\"}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_fence_after_apply" {
  # 빈 state에서는 F 생성이 예정돼 있어 guard 4가 apply 뒤에 평가된다.
  command   = apply
  state_key = "fence"
  override_data {
    target = data.github_rest_api.bypass_writer_fence["olive"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"always\"},{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_writer_fence]
}

run "g4_bot_checks_admin_bypass" {
  # 관리자 bypass가 생기면 빌드가 실패한 봇 PR을 다시 병합할 수 있다.
  command = plan
  override_data {
    target = data.github_rest_api.bypass_bot_main_checks
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":5,\"actor_type\":\"RepositoryRole\",\"bypass_mode\":\"pull_request\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_main_checks]
}

run "g5_no_codeowners" {
  command = plan
  override_data {
    target = data.github_rest_api.codeowners["homelab-app-template"]
    values = { code = 404, body = "{\"message\":\"Not Found\"}" }
  }
  expect_failures = [data.github_rest_api.codeowners]
}

run "g5_codeowners_errors" {
  command = plan
  override_data {
    target = data.github_rest_api.codeowners["homelab"]
    values = { code = 200, body = "{\"errors\":[{\"line\":1,\"kind\":\"Unknown owner\"}]}" }
  }
  expect_failures = [data.github_rest_api.codeowners]
}

run "g6_branch_protection" {
  command = plan
  override_data {
    target = data.github_rest_api.branch_protection["files"]
    values = { code = 200, body = "{\"url\":\"x\"}" }
  }
  expect_failures = [data.github_rest_api.branch_protection]
}

run "g6_branch_protection_private" {
  # 비공개 저장소가 조회 대상에서 빠지면 이 응답을 읽지 않아 기대한 실패가 나지 않는다.
  command = plan
  override_data {
    target = data.github_rest_api.branch_protection["olive-knowledge"]
    values = { code = 200, body = "{\"url\":\"x\"}" }
  }
  expect_failures = [data.github_rest_api.branch_protection]
}

run "g7_org_first_time" {
  command = plan
  override_data {
    target = data.github_rest_api.fork_approval_org
    values = { code = 200, body = "{\"approval_policy\":\"first_time_contributors\"}" }
  }
  expect_failures = [data.github_rest_api.fork_approval_org]
}

run "g7_repo_first_time" {
  command = plan
  override_data {
    target = data.github_rest_api.fork_approval["homelab"]
    values = { code = 200, body = "{\"approval_policy\":\"first_time_contributors\"}" }
  }
  expect_failures = [data.github_rest_api.fork_approval]
}

run "g8_unlisted_public" {
  # 목록 밖 public 저장소(목록은 전부 있고 하나가 더 있다). 더하는 이름은 목록 이름을 모두 이어 붙여 어느 목록 이름보다
  # 길다. 목록에 이미 있는 이름이면 목록 밖이 아니라 중복을 시험하게 된다.
  command = plan
  override_data {
    target = data.github_rest_api.public_repos
    values = { code = 200, body = jsonencode([for n in concat(["homelab", "homelab-app-template", "unlisted-${join("-", jsondecode(file("app-repos.json")))}"], jsondecode(file("app-repos.json"))) : { name = n, archived = false }]) }
  }
  expect_failures = [data.github_rest_api.public_repos]
}

run "g8_listed_missing" {
  # 목록의 앱 저장소 하나가 public이 아니거나 아직 없다(목록 PR 병합 뒤 저장소 생성 전). 실제 plan·verify는 이때 멈춘다.
  command = plan
  override_data {
    target = data.github_rest_api.public_repos
    values = { code = 200, body = jsonencode([for n in concat(["homelab", "homelab-app-template"], jsondecode(file("app-repos.json"))) : { name = n, archived = false } if n != jsondecode(file("app-repos.json"))[0]]) }
  }
  expect_failures = [data.github_rest_api.public_repos]
}

run "g8_unlisted_private" {
  # 목록에 적지 않은 새 private 저장소. 개수는 맞춰 이름 검사만 걸리게 한다.
  command = plan
  override_data {
    target = data.github_rest_api.private_repos
    values = { code = 200, body = "[{\"name\":\"homelab-bot-ops\",\"archived\":false},{\"name\":\"olive-knowledge\",\"archived\":false},{\"name\":\"unlisted\",\"archived\":false}]" }
  }
  expect_failures = [data.github_rest_api.private_repos]
}

run "g8_private_missing" {
  command = plan
  override_data {
    target = data.github_rest_api.private_repos
    values = { code = 200, body = "[]" }
  }
  override_data {
    target = data.github_rest_api.org_private_count
    values = { code = 200, body = "{\"owned_private_repos\":0}" }
  }
  expect_failures = [data.github_rest_api.private_repos]
}

run "g8_private_writer_not_created" {
  # 목록 PR은 병합됐고 저장소는 아직 만들지 않은 사이. 개수는 맞춰 이름 검사만 걸리게 한다.
  command = plan
  override_data {
    target = data.github_rest_api.private_repos
    values = { code = 200, body = "[{\"name\":\"homelab-bot-ops\",\"archived\":false}]" }
  }
  override_data {
    target = data.github_rest_api.org_private_count
    values = { code = 200, body = "{\"owned_private_repos\":1}" }
  }
  expect_failures = [data.github_rest_api.private_repos]
}

run "g8_private_hidden_from_token" {
  # 토큰이 새 private 저장소를 못 보면 이름 목록은 그대로다. org가 센 개수만 하나 많다.
  command = plan
  override_data {
    target = data.github_rest_api.org_private_count
    values = { code = 200, body = "{\"owned_private_repos\":4}" }
  }
  expect_failures = [data.github_rest_api.org_private_count]
}

run "g8_private_count_missing" {
  # org 소유자가 아닌 토큰에는 개수 칸이 없다.
  command = plan
  override_data {
    target = data.github_rest_api.org_private_count
    values = { code = 200, body = "{\"login\":\"ukyi-app\"}" }
  }
  expect_failures = [data.github_rest_api.org_private_count]
}

run "g9_policy_extra" {
  command   = apply
  state_key = "g9_policy_extra"
  override_data {
    target = data.github_rest_api.automerge_policies
    values = { code = 200, body = "{\"total_count\":2,\"branch_policies\":[{\"name\":\"main\",\"type\":\"branch\"},{\"name\":\"*\",\"type\":\"branch\"}]}" }
  }
  expect_failures = [data.github_rest_api.automerge_policies]
}

run "g9_policy_tag" {
  command   = apply
  state_key = "g9_policy_tag"
  override_data {
    target = data.github_rest_api.automerge_policies
    values = { code = 200, body = "{\"total_count\":1,\"branch_policies\":[{\"name\":\"main\",\"type\":\"tag\"}]}" }
  }
  expect_failures = [data.github_rest_api.automerge_policies]
}

run "g9_env_extra_secret" {
  command   = apply
  state_key = "g9_env_extra_secret"
  override_data {
    target = data.github_rest_api.automerge_secrets
    values = { code = 200, body = "{\"total_count\":2,\"secrets\":[{\"name\":\"HOMELAB_MERGE_KEY\"},{\"name\":\"OTHER\"}]}" }
  }
  expect_failures = [data.github_rest_api.automerge_secrets]
}

run "g9_repo_secret" {
  # Sync 범위를 Repository로 잘못 만듦
  command = plan
  override_data {
    target = data.github_rest_api.repo_secrets
    values = { code = 200, body = "{\"total_count\":1,\"secrets\":[{\"name\":\"HOMELAB_MERGE_KEY\"}]}" }
  }
  expect_failures = [data.github_rest_api.repo_secrets]
}

run "g9_org_secret" {
  # Sync 범위를 Organization으로 잘못 만듦
  command = plan
  override_data {
    target = data.github_rest_api.org_secrets
    values = { code = 200, body = "{\"total_count\":1,\"secrets\":[{\"name\":\"HOMELAB_MERGE_KEY\"}]}" }
  }
  expect_failures = [data.github_rest_api.org_secrets]
}

run "app_id_placeholder" {
  # App ID를 채우지 않으면 plan이 멈춘다.
  command = plan
  variables {
    homelab_deploy_app_id = 0
  }
  expect_failures = [var.homelab_deploy_app_id]
}

run "writer_app_id_placeholder" {
  command = plan
  variables {
    homelab_writer_app_id = 0
  }
  expect_failures = [var.homelab_writer_app_id]
}

run "g5_codeowners_partial" {
  # 오류 없는 파일이지만 /docs/만 소유한다.
  command = plan
  override_data {
    target = data.github_rest_api.codeowners_content["files"]
    values = { code = 200, body = "{\"content\":\"L2RvY3MvIEB1a2tpZWUK\"}" }
  }
  expect_failures = [data.github_rest_api.codeowners_content]
}

run "g5_codeowners_shadowed" {
  # homelab 루트 CODEOWNERS는 그대로인데 앞 순서의 .github/CODEOWNERS가 생겼다. GitHub은 .github/ 쪽을 쓴다.
  command = plan
  override_data {
    target = data.github_rest_api.codeowners_shadow["homelab:.github/CODEOWNERS"]
    values = { code = 200, body = "{\"content\":\"IyDso7zshJ3rp4wK\"}" }
  }
  expect_failures = [data.github_rest_api.codeowners_shadow]
}

run "g5_codeowners_override" {
  # 뒤 줄이 /src/를 다른 소유자로 덮는다.
  command = plan
  override_data {
    target = data.github_rest_api.codeowners_content["homelab"]
    values = { code = 200, body = "{\"content\":\"KiBAdWtraWVlCi9zcmMvIEBzb21lb25lCg==\"}" }
  }
  expect_failures = [data.github_rest_api.codeowners_content]
}

run "main_update_restricted" {
  # main 갱신은 bypass 신원만(Restrict updates, U08 (나)). 승인 요건만으로는 owner PR의 App 승인 병합을 막지 못한다.
  command = plan
  assert {
    condition     = github_repository_ruleset.main_review.rules[0].update == true
    error_message = "main-review에 update 규칙이 없다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.app_main : r.rules[0].update == true])
    error_message = "app-main 중 update 규칙이 없는 저장소가 있다."
  }
  assert {
    condition     = !coalesce(github_repository_ruleset.main_review.rules[0].update_allows_fetch_and_merge, false) && alltrue([for r in github_repository_ruleset.app_main : !coalesce(r.rules[0].update_allows_fetch_and_merge, false)])
    error_message = "update_allows_fetch_and_merge를 켜지 않는다."
  }
}

run "bot_branches_shape" {
  # guard 4는 bypass만 본다. 대상과 규칙은 선언을 직접 확인한다. 끝의 `**`만 두면 bot/x/y가 빠진다(FNM_PATHNAME).
  command = plan
  assert {
    condition     = jsonencode({ for k, r in github_repository_ruleset.bot_branches : k => r.repository }) == jsonencode({ "homelab" = "homelab", "homelab-smoke" = "homelab-smoke" })
    error_message = "bot-branches가 homelab·homelab-smoke에만 있는 것이 아니다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.bot_branches : r.name == "bot-branches" && r.target == "branch" && r.enforcement == "active"])
    error_message = "bot-branches의 이름·대상 종류·enforcement가 다르다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.bot_branches : jsonencode(r.conditions[0].ref_name[0].include) == jsonencode(["refs/heads/bot/**", "refs/heads/bot/**/*"]) && length(r.conditions[0].ref_name[0].exclude) == 0])
    error_message = "bot-branches의 대상 패턴이 bot/**와 bot/**/* 둘이 아니다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.bot_branches : r.rules[0].creation == true && r.rules[0].update == true && r.rules[0].deletion == true])
    error_message = "bot-branches에 생성·갱신·삭제 제한 중 빠진 것이 있다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.bot_branches : jsonencode([for a in r.bypass_actors : "${a.actor_type}:${a.actor_id}:${a.bypass_mode}"]) == jsonencode(["Integration:1000003:always"])])
    error_message = "bot-branches의 선언된 bypass가 ukyi-writer App(always) 하나가 아니다."
  }
}

run "private_main_shape" {
  # guard 4는 bypass만 본다. 대상과 규칙은 선언을 글자로 적은 기대와 맞춘다.
  command = plan
  assert {
    condition     = jsonencode({ for k, r in github_repository_ruleset.private_main : k => r.repository }) == jsonencode({ "olive-knowledge" = "olive-knowledge" })
    error_message = "private-main이 olive-knowledge에만 있는 것이 아니다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : r.name == "private-main" && r.target == "branch" && r.enforcement == "active"])
    error_message = "private-main의 이름·대상 종류·enforcement가 다르다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : jsonencode(r.conditions[0].ref_name[0].include) == jsonencode(["refs/heads/main"]) && length(r.conditions[0].ref_name[0].exclude) == 0])
    error_message = "private-main의 대상이 main이 아니다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : r.rules[0].update == true && r.rules[0].deletion == true && r.rules[0].non_fast_forward == true])
    error_message = "private-main에 갱신 제한·삭제 금지·force push 금지 중 빠진 것이 있다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : length(r.rules[0].pull_request) == 1 && try(r.rules[0].pull_request[0].required_approving_review_count == 1 && r.rules[0].pull_request[0].dismiss_stale_reviews_on_push == true, false)])
    error_message = "private-main이 PR과 승인 하나를 요구하지 않는다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : try(r.rules[0].pull_request[0].require_code_owner_review == true && r.rules[0].pull_request[0].require_last_push_approval == true, false)])
    error_message = "private-main이 code owner 승인이나 마지막 push 뒤의 승인을 요구하지 않는다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : try(jsonencode(r.rules[0].pull_request[0].allowed_merge_methods) == jsonencode(["squash"]), false)])
    error_message = "private-main이 받는 병합 방식이 squash 하나가 아니다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : length(r.rules[0].required_status_checks) == 0])
    error_message = "private-main이 필수 검사를 요구한다. 검사를 내는 워크플로가 없으면 모든 PR이 멈춘다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.private_main : jsonencode([for a in r.bypass_actors : "${a.actor_type}:${a.actor_id}:${a.bypass_mode}"]) == jsonencode(["RepositoryRole:5:pull_request"])])
    error_message = "private-main의 선언된 bypass가 저장소 관리자(pull_request) 하나가 아니다."
  }
}

run "writer_fence_shape" {
  # guard 4는 bypass만 본다. 대상·규칙과 저장소별 통과 목록은 선언을 글자로 적은 기대와 맞춘다.
  command = plan
  assert {
    condition     = length(setsubtract(concat(["homelab", "homelab-app-template", "homelab-bot-ops", "olive-knowledge"], jsondecode(file("app-repos.json"))), keys(github_repository_ruleset.writer_fence))) == 0
    error_message = "writer-fence가 없는 저장소가 있다."
  }
  assert {
    condition     = alltrue([for k, r in github_repository_ruleset.writer_fence : r.repository == k])
    error_message = "writer-fence가 키와 다른 저장소에 걸린다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.writer_fence : r.name == "writer-fence" && r.target == "branch" && r.enforcement == "active"])
    error_message = "writer-fence의 이름·대상 종류·enforcement가 다르다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.writer_fence : r.rules[0].creation == true && r.rules[0].update == true && r.rules[0].deletion == true])
    error_message = "writer-fence에 생성·갱신·삭제 제한 중 빠진 것이 있다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.writer_fence : jsonencode(r.conditions[0].ref_name[0].include) == jsonencode(["~ALL"])])
    error_message = "writer-fence의 대상이 모든 브랜치가 아니다."
  }
  assert {
    # bot-branches가 없는데 비우면 그 저장소의 bot/에 걸린 규칙이 하나도 없다. 새 앱은 이 목록에 들지 않는다.
    condition     = jsonencode(sort([for k, r in github_repository_ruleset.writer_fence : k if length(r.conditions[0].ref_name[0].exclude) > 0])) == jsonencode(["homelab", "homelab-smoke"])
    error_message = "writer-fence가 bot/을 비우는 저장소가 homelab·homelab-smoke 둘이 아니다."
  }
  assert {
    condition     = jsonencode(sort([for k, r in github_repository_ruleset.writer_fence : k if length(r.conditions[0].ref_name[0].exclude) > 0])) == jsonencode(sort(keys(github_repository_ruleset.bot_branches)))
    error_message = "writer-fence가 bot/을 비우는 저장소와 bot-branches가 있는 저장소가 다르다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.writer_fence : contains([jsonencode([]), jsonencode(["refs/heads/bot/**", "refs/heads/bot/**/*"])], jsonencode(r.conditions[0].ref_name[0].exclude))])
    error_message = "writer-fence가 비워 두는 곳이 bot/**와 bot/**/* 둘이 아니다."
  }
  assert {
    condition = jsonencode({
      for k, r in github_repository_ruleset.writer_fence : k => [for a in r.bypass_actors : "${a.actor_type}:${a.actor_id}:${a.bypass_mode}"] if length(r.bypass_actors) > 1
      }) == jsonencode({
      "homelab"              = ["RepositoryRole:5:always", "Integration:1000001:always", "Integration:1000002:always", "Integration:1000004:always"]
      "homelab-app-template" = ["RepositoryRole:5:always", "Integration:1000004:always"]
      "homelab-probe"        = ["RepositoryRole:5:always", "Integration:1000004:always"]
      "homelab-smoke"        = ["RepositoryRole:5:always", "Integration:1000004:always"]
    })
    error_message = "writer-fence를 지나가는 App이 homelab(배포·병합·Renovate)과 Renovate 설치 저장소의 기대와 다르다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.writer_fence : "${r.bypass_actors[0].actor_type}:${r.bypass_actors[0].actor_id}:${r.bypass_actors[0].bypass_mode}" == "RepositoryRole:5:always"])
    error_message = "writer-fence에 관리자 통과가 없는 저장소가 있다."
  }
  assert {
    condition     = !anytrue(flatten([for r in github_repository_ruleset.writer_fence : [for a in r.bypass_actors : a.actor_type == "Integration" && a.actor_id == var.homelab_writer_app_id]]))
    error_message = "writer-fence에 writer App bypass가 있다. 울타리가 풀린다."
  }
}

run "fence_app_is_writer" {
  # Renovate의 ID 자리에 쓰기 App의 ID를 적은 경우. guard 4의 기대도 같은 표에서 나와 이것을 통과시킨다.
  command = plan
  variables {
    renovate_app_id = 1000003
  }
  expect_failures = [github_repository_ruleset.writer_fence]
}

run "bot_main_checks_shape" {
  command = plan
  assert {
    condition     = github_repository_ruleset.bot_main_checks.name == "main-checks" && github_repository_ruleset.bot_main_checks.target == "branch"
    error_message = "봇 저장소의 필수 검사 ruleset의 이름·대상 종류가 다르다."
  }
  assert {
    condition     = length(github_repository_ruleset.bot_main_checks.conditions[0].ref_name[0].exclude) == 0
    error_message = "봇 저장소의 필수 검사에서 빠지는 브랜치가 있다. main이 빠지면 시험이 실패한 PR도 병합된다."
  }
  assert {
    condition     = github_repository_ruleset.bot_main_checks.repository == "homelab-bot" && github_repository_ruleset.bot_main_checks.enforcement == "active" && jsonencode(github_repository_ruleset.bot_main_checks.conditions[0].ref_name[0].include) == jsonencode(["refs/heads/main"])
    error_message = "봇 저장소 main의 필수 검사 ruleset이 homelab-bot main에 active로 걸려 있지 않다."
  }
  assert {
    condition     = jsonencode([for c in github_repository_ruleset.bot_main_checks.rules[0].required_status_checks[0].required_check : "${c.context}:${c.integration_id}"]) == jsonencode(["build / test:15368"])
    error_message = "봇 저장소의 필수 검사가 GitHub Actions의 build / test 하나가 아니다."
  }
  assert {
    condition     = length(github_repository_ruleset.bot_main_checks.bypass_actors) == 0
    error_message = "봇 저장소의 필수 검사에 bypass가 있다."
  }
}

run "writer_bypass_only_in_bot_branches" {
  # guard 4는 실제 응답을 표와 비교하므로 표가 틀리면 복사된 bypass를 통과시킨다. 표와 선언을 직접 확인한다.
  command = plan
  assert {
    condition     = !contains(keys(local.homelab_bypass), "bot-branches")
    error_message = "homelab_bypass에 bot-branches를 넣지 않는다. E의 bypass는 bypass_bot_branches가 본다."
  }
  assert {
    condition     = !anytrue([for k, v in local.homelab_bypass : anytrue([for a in v : strcontains(a, "Integration:${var.homelab_writer_app_id}:")])])
    error_message = "homelab_bypass에 writer App이 있다."
  }
  assert {
    condition = !anytrue([for r in [
      github_repository_ruleset.main_interim,
      github_repository_ruleset.main_checks,
      github_repository_ruleset.main_review,
      github_repository_ruleset.deploy_branches,
      github_repository_ruleset.release_tags_lock,
      github_repository_ruleset.release_tags_create,
    ] : anytrue([for a in r.bypass_actors : a.actor_type == "Integration" && a.actor_id == var.homelab_writer_app_id])])
    error_message = "homelab의 main·deploy·태그 ruleset 선언에 writer App bypass가 있다."
  }
}

run "writer_repos_allowlist" {
  # 시험에서 locals를 바꿀 수 없어, precondition이 쓰는 허용 목록 자체를 본다.
  command = plan
  assert {
    condition     = length(setsubtract(["homelab", "homelab-smoke"], local.writer_allowed_repos)) == 0
    error_message = "homelab·homelab-smoke 중 E 허용 목록에 없는 것이 있다."
  }
  assert {
    condition     = length(setintersection(local.writer_allowed_repos, ["homelab-app-template", "homelab-bot", "homelab-bot-ops", "olive", "olive-knowledge"])) == 0
    error_message = "writer가 쓰면 안 되거나 아직 설치되지 않은 저장소에 E를 둘 수 있다."
  }
  assert {
    condition     = !contains(local.writer_allowed_repos, "homelab-typo")
    error_message = "목록 밖 이름이 허용됐다."
  }
  assert {
    condition     = length(setsubtract(local.writer_repos, local.writer_allowed_repos)) == 0
    error_message = "writer_repos에 허용 목록 밖 저장소가 있다."
  }
  assert {
    condition     = !contains(local.app_repos, "homelab")
    error_message = "homelab을 app-repos.json에 넣어 우회하지 않는다."
  }
}

run "declared_private_writer_installed" {
  # 저장소가 실제로 적어 둔 목록(null이면 default를 쓴다). 여는 PR은 variables.tf의 default와 이 기대를 함께 고친다.
  command = plan
  variables {
    private_writer_installed = null
  }
  assert {
    condition     = jsonencode(sort(var.private_writer_installed)) == jsonencode([])
    error_message = "private_writer_installed의 default가 기대와 다르다. 쓰기 App을 설치한 뒤에만 이름을 더한다(런북 github.md 8절)."
  }
}

run "opened_shape" {
  # 쓰기 App을 설치하고 목록에 더한 PR의 plan. 바뀌는 것은 그 저장소의 E 만들기와 F가 bot/을 비우는 것뿐이다.
  # guard 3의 응답은 아직 E가 없는 그대로다. apply 뒤로 미뤄지지 않으면 이 run이 실패한다.
  command = plan
  variables {
    private_writer_installed = ["olive-knowledge"]
  }
  assert {
    condition     = jsonencode({ for k, r in github_repository_ruleset.bot_branches : k => r.repository }) == jsonencode({ "homelab" = "homelab", "homelab-smoke" = "homelab-smoke", "olive-knowledge" = "olive-knowledge" })
    error_message = "목록에 더한 저장소에 bot-branches가 생기지 않는다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.bot_branches : r.name == "bot-branches" && r.target == "branch" && r.enforcement == "active" && r.rules[0].creation == true && r.rules[0].update == true && r.rules[0].deletion == true])
    error_message = "연 뒤의 bot-branches가 꺼졌거나 이름·대상 종류가 다르거나 생성·갱신·삭제 제한 중 빠진 것이 있다."
  }
  assert {
    condition     = alltrue([for k, r in github_repository_ruleset.writer_fence : r.repository == k && r.name == "writer-fence" && r.target == "branch" && r.enforcement == "active" && r.rules[0].creation == true && r.rules[0].update == true && r.rules[0].deletion == true])
    error_message = "연 뒤의 writer-fence가 꺼졌거나 저장소·이름·대상 종류가 다르거나 생성·갱신·삭제 제한 중 빠진 것이 있다."
  }
  assert {
    condition     = alltrue([for r in github_repository_ruleset.writer_fence : jsonencode(r.conditions[0].ref_name[0].include) == jsonencode(["~ALL"])])
    error_message = "연 뒤의 writer-fence의 대상이 모든 브랜치가 아니다."
  }
  assert {
    condition     = jsonencode(github_repository_ruleset.bot_branches["olive-knowledge"].conditions[0].ref_name[0].include) == jsonencode(["refs/heads/bot/**", "refs/heads/bot/**/*"]) && length(github_repository_ruleset.bot_branches["olive-knowledge"].conditions[0].ref_name[0].exclude) == 0
    error_message = "연 저장소의 bot-branches 대상이 bot/**와 bot/**/* 둘이 아니다."
  }
  assert {
    condition     = jsonencode([for a in github_repository_ruleset.bot_branches["olive-knowledge"].bypass_actors : "${a.actor_type}:${a.actor_id}:${a.bypass_mode}"]) == jsonencode(["Integration:1000003:always"])
    error_message = "연 저장소의 bot-branches를 지나가는 신원이 ukyi-writer App 하나가 아니다."
  }
  assert {
    condition     = jsonencode(github_repository_ruleset.writer_fence["olive-knowledge"].conditions[0].ref_name[0].exclude) == jsonencode(["refs/heads/bot/**", "refs/heads/bot/**/*"])
    error_message = "연 저장소의 writer-fence가 bot/을 비우지 않는다. 쓰기 App이 쓸 브랜치가 없다."
  }
  assert {
    condition     = jsonencode(sort([for k, r in github_repository_ruleset.writer_fence : k if length(r.conditions[0].ref_name[0].exclude) > 0])) == jsonencode(["homelab", "homelab-smoke", "olive-knowledge"])
    error_message = "한 저장소를 열 때 다른 저장소의 writer-fence도 바뀐다."
  }
  assert {
    condition     = jsonencode([for a in github_repository_ruleset.writer_fence["olive-knowledge"].bypass_actors : "${a.actor_type}:${a.actor_id}:${a.bypass_mode}"]) == jsonencode(["RepositoryRole:5:always"])
    error_message = "연 저장소의 writer-fence를 지나가는 신원이 관리자 하나가 아니다."
  }
  assert {
    condition     = jsonencode(keys(github_repository_ruleset.private_main)) == jsonencode(["olive-knowledge"])
    error_message = "연 저장소의 private-main이 사라졌다."
  }
}

run "opened_guards_pass" {
  # 연 뒤의 guard. 아래 opened_ run이 이 state를 이어 써 guard 3·4가 plan 때 평가된다.
  command   = apply
  state_key = "opened"
  variables {
    private_writer_installed = ["olive-knowledge"]
  }
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"private-main\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
}

run "opened_without_bot_branches" {
  # E가 빠지면 F가 비운 bot/에 걸린 규칙이 없어 아무 쓰기 신원이나 그 브랜치를 덮는다.
  command   = plan
  state_key = "opened"
  variables {
    private_writer_installed = ["olive-knowledge"]
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "opened_without_fence" {
  # F가 빠지면 쓰기 App이 bot/ 밖의 브랜치를 쓴다.
  command   = plan
  state_key = "opened"
  variables {
    private_writer_installed = ["olive-knowledge"]
  }
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"private-main\"},{\"name\":\"bot-branches\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "opened_without_main" {
  command   = plan
  state_key = "opened"
  variables {
    private_writer_installed = ["olive-knowledge"]
  }
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  expect_failures = [data.github_rest_api.rulesets_private]
}

run "opened_bot_branches_other_app" {
  # 다른 App도 bot/을 쓴다.
  command   = plan
  state_key = "opened"
  variables {
    private_writer_installed = ["olive-knowledge"]
  }
  override_data {
    target = data.github_rest_api.rulesets_private["olive-knowledge"]
    values = { code = 200, body = "[{\"name\":\"private-main\"},{\"name\":\"bot-branches\"},{\"name\":\"writer-fence\"}]" }
  }
  override_data {
    target = data.github_rest_api.bypass_bot_branches["olive-knowledge"]
    values = { code = 200, body = "{\"bypass_actors\":[{\"actor_id\":1000003,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"},{\"actor_id\":999,\"actor_type\":\"Integration\",\"bypass_mode\":\"always\"}]}" }
  }
  expect_failures = [data.github_rest_api.bypass_bot_branches]
}

run "open_list_typo" {
  # 오타면 진짜 저장소는 닫힌 채이고 없는 저장소에 E를 만들려 한다.
  command = plan
  variables {
    private_writer_installed = ["olive-knowlege"]
  }
  expect_failures = [var.private_writer_installed]
}

run "open_list_public_app" {
  # 공개 앱은 bot-branches를 둘 수 있는 저장소라, 이 목록에서 거르지 않으면 그 앱의 bot/이 쓰기 App에 열린다.
  command = plan
  variables {
    private_writer_installed = ["files"]
  }
  expect_failures = [var.private_writer_installed]
}

run "open_list_blocked_repo" {
  # 쓰면 안 되는 비공개 저장소는 이 목록으로 열리지 않는다.
  command = plan
  variables {
    private_writer_installed = ["homelab-bot-ops"]
  }
  expect_failures = [var.private_writer_installed]
}
