# homelab과 앱·비공개 저장소의 ruleset(설계 C.4.7 서버 쪽 장치). 지우지 않고 enforcement를 disabled로만 끈다. 정답은 이 HCL이다.
# 콘솔·gh api로 바꾸면 다음 verify가 차이(exit 2)나 guard 오류(exit 1)로 보인다.

# 임시 ruleset(E1, gh api로 만듦). E5 1단계에서 active 그대로 import하고, ruleset B가 main에 걸린 것을 확인한 뒤
# 2단계에서 disabled로 바꾼다. 한 apply로 하면 병렬 적용이나 부분 실패(#3519) 때 main에 필수 검사만 남는다.
# 다른 ruleset을 끄거나 고칠 때 먼저 active로 바꿔 main이 열리지 않게 하는 데 쓴다(런북 github.md).
# 2단계 뒤에도 선언해 둔다. 빼면 guard 3(이름 집합)이 늘 실패하고, 이름으로 예외를 두면 몰래 바꾼 ruleset을 놓친다.
resource "github_repository_ruleset" "main_interim" {
  repository  = local.homelab
  name        = "main-interim"
  target      = "branch"
  enforcement = "disabled"

  conditions {
    ref_name {
      include = ["refs/heads/main"]
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = local.admin_role
    actor_type  = "RepositoryRole"
    bypass_mode = "pull_request"
  }

  rules {
    deletion         = true
    non_fast_forward = true
    pull_request {
      required_approving_review_count   = 1
      require_code_owner_review         = true
      dismiss_stale_reviews_on_push     = true
      require_last_push_approval        = false
      required_review_thread_resolution = false
      allowed_merge_methods             = ["merge", "squash", "rebase"]
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# A. 필수 검사 ci. bypass 없음. provider에서 name은 ForceNew가 아니라 이름을 바꿔도 제자리에서 갱신된다.
# 검사 이름은 ci.yaml의 job id ci다. job id를 바꾸면 모든 PR이 오지 않는 검사를 기다린다(설계 B.8 E5).
# strict(최신 main 요구)를 끈다. 배포 PR이 서로 다른 파일만 바꿔 BEHIND 정지와 스위퍼가 필요 없다(R17).
resource "github_repository_ruleset" "main_checks" {
  repository  = local.homelab
  name        = "main-checks"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = ["refs/heads/main"]
      exclude = []
    }
  }

  rules {
    required_status_checks {
      strict_required_status_checks_policy = false
      do_not_enforce_on_create             = false
      required_check {
        context        = "ci"
        integration_id = local.github_actions_app
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# B. 사람 검토. owner가 만든 PR은 자기 승인이 안 돼 관리자 bypass(pull_request 모드)로 병합한다.
# 그 bypass는 B에만 있어 A의 ci는 그대로 적용된다(U08). ukyi-merge App은 자동 병합 조건을 통과한 PR만 병합한다.
# update(Restrict updates): main 갱신(PR 병합 포함)을 bypass 신원만 하게 한다. 승인 요건만으로는 막지 못한다.
# owner가 연 PR(Codex PR도 작성자가 owner)은 작성자가 유일한 code owner라 쓰기 권한 App의 승인 하나로 리뷰 요건이 차고,
# bypass 없는 배포 App이 승인·병합해 main에 들어갈 수 있다(U08 (나)). pull_requests·contents write를 함께 가진
# 신원(배포 App, Codex Connector, Renovate)이 모두 같은 길을 쓸 수 있다. 그래서 사람 병합도 늘 관리자 bypass다.
# update_allows_fetch_and_merge는 두지 않는다(fork 동기화 예외가 필요 없다).
resource "github_repository_ruleset" "main_review" {
  repository  = local.homelab
  name        = "main-review"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = ["refs/heads/main"]
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = local.admin_role
    actor_type  = "RepositoryRole"
    bypass_mode = "pull_request"
  }

  bypass_actors {
    actor_id    = var.homelab_merge_app_id
    actor_type  = "Integration"
    bypass_mode = "pull_request"
  }

  rules {
    deletion         = true
    non_fast_forward = true
    update           = true
    pull_request {
      required_approving_review_count   = 1
      require_code_owner_review         = true
      dismiss_stale_reviews_on_push     = true
      require_last_push_approval        = true
      required_review_thread_resolution = false
      allowed_merge_methods             = ["squash"]
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# C. deploy/ 아래 모든 브랜치는 ukyi-deploy App만 만들고 바꾼다(키는 앱 main push의 태그 고정 app-build만 받는다).
# 삭제는 막지 않는다. 병합 뒤 브랜치 삭제 설정이 deploy 브랜치를 지운다.
resource "github_repository_ruleset" "deploy_branches" {
  repository  = local.homelab
  name        = "deploy-branches"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      # GitHub은 File.fnmatch를 FNM_PATHNAME으로 쓴다. 끝의 `**`는 `*`처럼 한 단계만 맞아 `deploy/x/y` 같은 중첩
      # 브랜치에는 걸리지 않는다. `**/*`가 그 아래 깊이를 덮고, 한 단계 `deploy/<앱>`은 두 패턴 모두로 확실히 덮는다.
      # 적용 범위는 GET /repos/ukyi-app/homelab/rules/branches/<이름을 URL 인코딩>으로 이름마다 확인한다.
      include = ["refs/heads/deploy/**", "refs/heads/deploy/**/*"]
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = var.homelab_deploy_app_id
    actor_type  = "Integration"
    bypass_mode = "always"
  }

  rules {
    creation = true
    update   = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# D1. 버전 태그의 갱신·삭제 금지. bypass 없음(관리자 포함). bypass 목록은 ruleset 전체에 걸리므로 생성 제한(D2)과
# 나눈다. 같은 ruleset이면 관리자 bypass가 갱신·삭제까지 우회한다. 잘못 만든 태그는 D1을 잠시 disabled로 바꿔 지운다.
resource "github_repository_ruleset" "release_tags_lock" {
  repository  = local.homelab
  name        = "release-tags-lock"
  target      = "tag"
  enforcement = "active"

  conditions {
    ref_name {
      include = local.release_tags
      exclude = []
    }
  }

  rules {
    update   = true
    deletion = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# D2. 버전 태그는 관리자만 만든다. 태그 ruleset의 bypass는 always 모드만 된다.
# 배포 키 identity가 app-build-v* 태그 ref에 묶이므로 키를 받는 워크플로 코드도 관리자가 만든 움직이지 않는 태그다.
resource "github_repository_ruleset" "release_tags_create" {
  repository  = local.homelab
  name        = "release-tags-create"
  target      = "tag"
  enforcement = "active"

  conditions {
    ref_name {
      include = local.release_tags
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = local.admin_role
    actor_type  = "RepositoryRole"
    bypass_mode = "always"
  }

  rules {
    creation = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# D3. 버전 태그와 같은 이름의 브랜치는 아무도 만들거나 갱신하지 못한다. bypass 없음(관리자 포함). 삭제는 막지 않는다.
# Argo CD는 짧은 targetRevision(app-chart-v1.5.0)을 같은 이름의 브랜치로도 풀 수 있다. 그러면 ci가 refs/tags/로 렌더해
# 검사한 차트 대신 PR·리뷰를 거치지 않은 브랜치의 차트가 배포된다. ApplicationSet은 전체 ref를 쓰고 ci가 그것만 받지만,
# 짧은 이름이 다시 들어오는 경우에도 서버 쪽에서 막는다. D1·D2는 target이 tag라 브랜치를 보지 않는다.
resource "github_repository_ruleset" "release_name_branches" {
  repository  = local.homelab
  name        = "release-name-branches"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = local.release_branches
      exclude = []
    }
  }

  rules {
    creation = true
    update   = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# 앱 저장소와 템플릿의 main(설계 C.4.7 app-main). App bypass 없음. 자동 배포는 앱 main을 믿으므로 앱 main을 바꿀 수
# 있는 신원이 곧 배포 주체다. 결정 5 하드닝이 건 것과 같은 모양이고 E5 1단계에서 import한다.
# Free에서는 public 저장소에만 걸린다. private이 되면 자동 병합 조건 9가 멈춘다.
# prevent_destroy를 두지 않는다. app-repos.json에서 빼는 앱 삭제는 delete plan이라 래퍼가 --allow-destroy 없이 멈춘다.
# update(Restrict updates)는 main-review와 같은 이유다. 앱 저장소에도 Codex Connector·Renovate가 쓰기 권한으로 있고,
# owner PR을 App 승인으로 병합하면 app-build → 배포 PR 자동 병합까지 이어진다. 앱 main 갱신은 관리자 bypass 병합뿐이다.
# deploy-merge 조건 9가 이 규칙이 main에 걸려 있는지 본다.
resource "github_repository_ruleset" "app_main" {
  for_each = local.app_main_repos

  repository  = each.key
  name        = "app-main"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = ["~DEFAULT_BRANCH"]
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = local.admin_role
    actor_type  = "RepositoryRole"
    bypass_mode = "pull_request"
  }

  rules {
    deletion         = true
    non_fast_forward = true
    update           = true
    pull_request {
      required_approving_review_count   = 1
      require_code_owner_review         = true
      dismiss_stale_reviews_on_push     = true
      require_last_push_approval        = false
      required_review_thread_resolution = false
      allowed_merge_methods             = ["merge", "squash", "rebase"]
    }
  }
}

# 올리브가 PR을 올리는 비공개 저장소의 main. main에 병합된 글만 올리브의 지식이 되므로(D-19, D-27) main을 바꿀 수 있는
# 신원이 곧 올리브가 무엇을 사실로 믿을지 정한다. App bypass 없음. update(Restrict updates)가 병합까지 관리자 bypass로만
# 되게 한다(main-review와 같은 이유).
# code owner 리뷰는 저장소에 CODEOWNERS가 있어야 효력이 있다. 파일이 없는 동안에도 관리자만 병합하게 하는 것은 update다.
# 필수 검사는 넣지 않는다. 검사를 내는 워크플로가 없는 저장소에 요구하면 모든 PR이 오지 않는 검사를 기다린다. 넣을 때는 bot_main_checks처럼
# bypass 없는 ruleset으로 나누고 guard 3의 이름 기대도 함께 고친다.
# private 저장소의 ruleset은 org가 GitHub Team이어야 걸린다. prevent_destroy를 두지 않는 이유는 app-main과 같다.
resource "github_repository_ruleset" "private_main" {
  for_each = local.private_writer_repos

  repository  = each.key
  name        = "private-main"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = ["refs/heads/main"]
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = local.admin_role
    actor_type  = "RepositoryRole"
    bypass_mode = "pull_request"
  }

  rules {
    deletion         = true
    non_fast_forward = true
    update           = true
    pull_request {
      required_approving_review_count   = 1
      require_code_owner_review         = true
      dismiss_stale_reviews_on_push     = true
      require_last_push_approval        = true
      required_review_thread_resolution = false
      allowed_merge_methods             = ["squash"]
    }
  }
}

# E. 설치 저장소의 bot/ 아래 브랜치는 ukyi-writer App만 만들고 바꾸고 지운다(D-24). 다른 신원이 열린 봇 PR의 브랜치를
# 덮거나 지우지 못하게 삭제까지 막는다. 함정: repository rule은 병합 뒤 브랜치 자동 삭제도 막을 수 있어(GitHub 문서),
# 병합된 bot/ 브랜치가 남으면 지우는 것도 writer 몫이다.
# E는 writer를 bot/ 안에 가두지 않는다. 그것은 F가 한다. 이 bypass를 다른 ruleset에 복사하지 않는다(guard 4).
# prevent_destroy를 두지 않는다. 목록에서 빼면 인스턴스를 지워야 하고, 그 delete plan은 래퍼가 --allow-destroy 없이 멈춘다.
resource "github_repository_ruleset" "bot_branches" {
  for_each = local.writer_repos

  repository  = each.key
  name        = "bot-branches"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = local.bot_refs
      exclude = []
    }
  }

  bypass_actors {
    actor_id    = var.homelab_writer_app_id
    actor_type  = "Integration"
    bypass_mode = "always"
  }

  rules {
    creation = true
    update   = true
    deletion = true
  }

  lifecycle {
    # 허용 목록 밖이면 guard 3의 이름 기대에 들지 않아 apply 뒤 guard가 실패한 채로 ruleset이 남는다. 오타에는 guard 3이
    # 아예 돌지 않는다. 그래서 만들기 전에 plan에서 멈춘다.
    precondition {
      condition     = contains(local.writer_allowed_repos, each.key)
      error_message = "writer_repos의 저장소가 homelab도 app-repos.json의 앱 저장소도 private_writer_installed도 아니거나 writer_blocked_repos에 있다. 오타이거나 writer가 쓰면 안 되는 저장소다. 설치 범위를 넓히려면 별도 승인(D-24)을 받는다."
    }
  }
}

# F. ukyi-writer App의 울타리. E가 있는 저장소에서는 bot/ 밖의, 나머지 저장소에서는 모든 브랜치의 생성·갱신·삭제를
# 막는다. ruleset에는 "이 App만 막기"가 없어 모두 막고 지나갈 신원을 적는다(locals.tf writer_fence_actors).
# 설치 범위와 상관없이 org의 저장소 전부에 먼저 건다. 설치를 넓히는 순간 울타리 없는 저장소가 없게 하려는 것이다.
# F가 막는 것은 브랜치 쓰기뿐이다. 이미 있는 두 브랜치 사이의 PR 만들기와 읽기는 막지 못해 현관 writer의 코드가 거절한다.
# 함정: writer의 생성이 막히면 응답이 규칙을 말하지 않는 일반 문구(422 Reference update failed)다. 갱신·삭제는 규칙 위반이라고 온다.
# 함정: 병합 뒤 브랜치 자동 삭제가 deletion 규칙에 막힐 수 있다(GitHub 문서). 막히면 병합된 브랜치가 남고, 지나가는 신원이 지운다.
# prevent_destroy를 두지 않는 이유는 app-main과 같다. 앱을 목록에서 빼면 인스턴스를 지워야 한다.
resource "github_repository_ruleset" "writer_fence" {
  for_each = local.writer_fence_repos

  repository  = each.key
  name        = "writer-fence"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = ["~ALL"]
      # E가 실제로 있는 저장소에서만 bot/을 비운다. 자원을 직접 참조해 E가 만들어진 뒤에야 F가 바뀐다. E가 422로 거절되면 F는 닫힌 채다.
      # 같은 이름이 든 local.writer_repos로 바꾸면 값은 같지만 이 순서가 사라진다. 그 차이는 terraform test가 아니라 ci의 terraform 단계가
      # 의존 관계를 보고 잡는다(tools/ci/terraform-order.ts).
      # 함정: private_writer_installed에서 이름을 빼는 apply는 E를 먼저 지우고 F를 닫아 그사이 bot/이 열린다. 되돌릴 때는 목록이 아니라
      # App 설치에서 뺀다(런북 github.md 8절).
      exclude = contains(keys(github_repository_ruleset.bot_branches), each.key) ? local.bot_refs : []
    }
  }

  dynamic "bypass_actors" {
    for_each = local.writer_fence_actors[each.key]
    content {
      actor_id    = bypass_actors.value.id
      actor_type  = bypass_actors.value.type
      bypass_mode = "always"
    }
  }

  rules {
    creation = true
    update   = true
    deletion = true
  }

  lifecycle {
    precondition {
      condition     = !contains([for a in local.writer_fence_actors[each.key] : a.id if a.type == "Integration"], var.homelab_writer_app_id)
      error_message = "writer-fence를 지나가는 App의 ID가 homelab_writer_app_id와 같다. 배포·병합·Renovate App의 ID 자리에 쓰기 App의 ID를 적은 것이다. 그대로 걸면 쓰기 App이 울타리를 지나간다."
    }
    precondition {
      condition     = length(setsubtract(local.writer_blocked_repos, local.writer_fence_repos)) == 0
      error_message = "writer_blocked_repos에 app-repos.json에도 private_repos에도 없는 이름이 있다. 오타면 진짜 저장소에 bot-branches를 둘 수 있게 된다."
    }
    precondition {
      condition     = length(setsubtract(local.renovate_repos, local.writer_fence_repos)) == 0
      error_message = "renovate_repos에 app-repos.json에도 private_repos에도 없는 이름이 있다. 오타면 진짜 저장소에서 Renovate의 브랜치 쓰기가 막힌다."
    }
  }
}

# 봇 저장소 main의 필수 검사. homelab의 main-checks와 같은 이유로 bypass가 없고 app-main과 나눈다. app-main에 넣으면 관리자 bypass가
# 검사까지 건너뛴다. 검사 이름은 봇 저장소 build.yaml의 job build와 공용 app-build의 job test를 이은 것이다. 둘 중 하나의 이름이
# 바뀌면 봇 저장소의 모든 PR이 오지 않는 검사를 기다린다. build / push와 build / deploy-pr은 PR에서 건너뛰므로 요구하지 않는다.
resource "github_repository_ruleset" "bot_main_checks" {
  repository  = local.bot_repo
  name        = "main-checks"
  target      = "branch"
  enforcement = "active"

  conditions {
    ref_name {
      include = ["refs/heads/main"]
      exclude = []
    }
  }

  rules {
    required_status_checks {
      strict_required_status_checks_policy = false
      do_not_enforce_on_create             = false
      required_check {
        context        = "build / test"
        integration_id = local.github_actions_app
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}
