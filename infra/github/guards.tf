# guard 아홉(설계 C.3.9). check 블록이 아니라 github_rest_api 데이터 소스의 postcondition이다.
# check는 실패해도 경고만 내고 plan이 초록으로 끝난다. postcondition은 plan을 오류로 멈춘다.
# github_rest_api는 provider 인증을 다시 써서 토큰이 state에 남지 않는다. 404는 오류가 아니라 code 404다.
#
# 관리 자원의 내용을 보는 guard 3·4·9에만 그 자원에 대한 의존을 건다. 변경이 예정되면 읽기가 apply 뒤로 미뤄져
# 고친 뒤 상태를 본다. 나머지(1·2·5·6·7·8)는 의존이 없어 plan 때 늘 평가된다. 그래서 admin이 아닌 토큰은
# ruleset 변경 예정과 상관없이 guard 1에서 멈춘다. 미뤄진 guard 결과는 plan 출력에 없으므로 apply 뒤 verify를 다시 돈다.
#
# 조건은 try(..., false)로 감싼다. 응답 모양이 달라 식이 깨져도 평가 오류가 아니라 guard 실패로 보이게 하려는 것이다.

# 1. 토큰이 homelab admin. 익명 폴백과 권한 부족을 드리프트가 아니라 오류로 바꾼다.
#    쓰기 권한이 없는 토큰에는 bypass 목록과 병합 설정이 안 보여 허위 드리프트가 난다.
data "github_rest_api" "token_admin" {
  endpoint = "repos/ukyi-app/homelab"

  lifecycle {
    postcondition {
      condition     = try(self.code == 200 && jsondecode(self.body).permissions.admin == true, false)
      error_message = "guard 1: GITHUB_TOKEN이 ukyi-app/homelab의 admin이 아니다(익명 폴백·권한 부족). 토큰을 확인한다."
    }
  }
}

# 2. 저장소 설정. 리소스가 아니라 gh api로 맞추고 여기서 확인만 한다(github_repository를 두지 않아 destroy로 지울 길이 없다).
#    기본 브랜치도 main이어야 한다. 바뀌면 PR이 보호 안 된 브랜치로 열리고, Argo CD·ruleset·CODEOWNERS·자동 병합 조건은
#    계속 main을 본다(앱 저장소의 app-main은 ~DEFAULT_BRANCH라 새 기본 브랜치를 보호해 배포 갱신이 어긋난다).
#    PR 생성 collaborators_only(U38 대책)도 여기서 본다. pull_request_creation_policy는 저장소 GET 응답에 있지만 공식
#    REST 문서에는 없는 필드라, 이름이 바뀌거나 빠지면 조건이 false가 되어 guard가 막는 쪽으로 실패한다.
data "github_rest_api" "repo_homelab" {
  endpoint = "repos/ukyi-app/homelab"

  lifecycle {
    postcondition {
      condition = try(
        jsondecode(self.body).visibility == "public" &&
        jsondecode(self.body).default_branch == "main" &&
        jsondecode(self.body).allow_auto_merge == false &&
        jsondecode(self.body).allow_squash_merge == true &&
        jsondecode(self.body).allow_merge_commit == false &&
        jsondecode(self.body).allow_rebase_merge == false &&
        jsondecode(self.body).delete_branch_on_merge == true &&
        jsondecode(self.body).pull_request_creation_policy == "collaborators_only",
        false
      )
      error_message = "guard 2: homelab 설정이 public, 기본 브랜치 main, allow_auto_merge=false, squash만, 병합 뒤 브랜치 삭제, PR 생성 collaborators_only가 아니다. gh api -X PATCH로 맞춘다(PR 생성: gh api -X PATCH repos/ukyi-app/homelab -f pull_request_creation_policy=collaborators_only)."
    }
  }
}

data "github_rest_api" "repo_app" {
  for_each = local.app_main_repos
  endpoint = "repos/ukyi-app/${each.key}"

  lifecycle {
    postcondition {
      condition = try(
        jsondecode(self.body).visibility == "public" &&
        jsondecode(self.body).default_branch == "main" &&
        jsondecode(self.body).security_and_analysis.secret_scanning.status == "enabled" &&
        jsondecode(self.body).security_and_analysis.secret_scanning_push_protection.status == "enabled" &&
        jsondecode(self.body).pull_request_creation_policy == "collaborators_only",
        false
      )
      error_message = "guard 2: 앱 저장소·템플릿이 public이 아니거나 기본 브랜치가 main이 아니거나 secret scanning·push protection이 꺼져 있거나 PR 생성이 collaborators_only가 아니다(D-29, U38). PR 생성: gh api -X PATCH repos/ukyi-app/<저장소> -f pull_request_creation_policy=collaborators_only."
    }
  }
}

# 올리브가 PR을 올리는 비공개 저장소. private-main은 refs/heads/main을 지키므로 기본 브랜치가 바뀌면 PR이 지켜지지 않는 브랜치로 열린다.
# 목록에 넣고 저장소를 만들기 전에는 404라 여기와 guard 8이 모든 plan을 멈춘다. private_blocked_repos는 main 규칙이 없어 보지 않는다.
data "github_rest_api" "repo_private_writer" {
  for_each = local.private_writer_repos
  endpoint = "repos/ukyi-app/${each.key}"

  lifecycle {
    postcondition {
      condition = try(
        jsondecode(self.body).visibility == "private" &&
        jsondecode(self.body).default_branch == "main",
        false
      )
      error_message = "guard 2: private_writer_repos의 저장소가 아직 없거나(404) private이 아니거나 기본 브랜치가 main이 아니다. 만드는 명령은 런북 github.md 8절."
    }
  }
}

data "github_rest_api" "private_vulnerability_reporting" {
  for_each = local.app_main_repos
  endpoint = "repos/ukyi-app/${each.key}/private-vulnerability-reporting"

  lifecycle {
    postcondition {
      condition     = try(self.code == 200 && jsondecode(self.body).enabled == true, false)
      error_message = "guard 2: private vulnerability reporting이 꺼져 있다(D-29). gh api -X PUT repos/ukyi-app/<저장소>/private-vulnerability-reporting."
    }
  }
}

# 2(외부인 입력). org interaction limit이 collaborators_only이고 만료까지 45일 넘게 남았다(U38 대책). 최대 6개월이고
#    영구 옵션이 없는데 GitHub는 만료를 미리 알려 주지 않는다. verify가 월 1회라 30일이면 며칠 밀려도 놓치고, 45일이면
#    만료 전 verify가 적어도 한 번 걸린다. 걸리면 verify뿐 아니라 plan·apply도 다시 걸 때까지 멈춘다.
#    limit이 없으면 응답이 빈 본문이나 {}라 try가 false로 떨어진다. 관리 자원이 아니라 의존 없이 plan 때 늘 읽는다.
data "github_rest_api" "interaction_limit_org" {
  endpoint = "orgs/ukyi-app/interaction-limits"

  lifecycle {
    postcondition {
      condition = try(
        jsondecode(self.body).limit == "collaborators_only" &&
        timecmp(jsondecode(self.body).expires_at, timeadd(plantimestamp(), "1080h")) > 0,
        false
      )
      error_message = "guard 2: org interaction limit이 collaborators_only가 아니거나 만료까지 45일 이하다(U38). 다시 건다: gh api -X PUT orgs/ukyi-app/interaction-limits -f limit=collaborators_only -f expiry=six_months"
    }
  }
}

# 3. 저장소별 ruleset 이름 집합과 개수(같은 이름 중복도 잡는다). 선언 밖 ruleset이 생기면 멈춘다.
data "github_rest_api" "rulesets_homelab" {
  endpoint = "repos/ukyi-app/homelab/rulesets?includes_parents=false&per_page=100"
  depends_on = [
    github_repository_ruleset.main_interim,
    github_repository_ruleset.main_checks,
    github_repository_ruleset.main_review,
    github_repository_ruleset.deploy_branches,
    github_repository_ruleset.release_tags_lock,
    github_repository_ruleset.release_tags_create,
    github_repository_ruleset.release_name_branches,
    github_repository_ruleset.bot_branches,
    github_repository_ruleset.writer_fence,
  ]

  lifecycle {
    postcondition {
      condition     = try(jsonencode(sort([for r in jsondecode(self.body) : r.name])) == jsonencode(local.homelab_ruleset_names), false)
      error_message = "guard 3: homelab의 ruleset 이름 집합·개수가 선언과 다르다(선언 밖 ruleset 또는 중복. writer-fence가 늘 있고, writer_repos에 homelab이 있으면 bot-branches도 있다)."
    }
  }
}

locals {
  homelab_ruleset_names = sort(concat(keys(local.homelab_bypass), ["writer-fence"], contains(local.writer_repos, local.homelab) ? ["bot-branches"] : []))
  app_ruleset_names = {
    for r in local.app_main_repos : r => sort(concat(
      ["app-main", "writer-fence"],
      contains(local.writer_repos, r) ? ["bot-branches"] : [],
      r == local.bot_repo ? ["main-checks"] : [],
    ))
  }
  private_ruleset_names = {
    for r in local.private_repos : r => sort(concat(
      ["writer-fence"],
      contains(local.private_writer_repos, r) ? ["private-main"] : [],
      contains(local.writer_repos, r) ? ["bot-branches"] : [],
    ))
  }
}

data "github_rest_api" "rulesets_app" {
  for_each = local.app_main_repos
  endpoint = "repos/ukyi-app/${each.key}/rulesets?includes_parents=false&per_page=100"
  depends_on = [
    github_repository_ruleset.app_main,
    github_repository_ruleset.bot_branches,
    github_repository_ruleset.writer_fence,
    github_repository_ruleset.bot_main_checks,
  ]

  lifecycle {
    postcondition {
      condition     = try(jsonencode(sort([for r in jsondecode(self.body) : r.name])) == jsonencode(local.app_ruleset_names[each.key]), false)
      error_message = "guard 3: 앱 저장소·템플릿의 ruleset 이름 집합이 선언과 다르다(app-main과 writer-fence, writer_repos 저장소는 bot-branches도, homelab-bot은 main-checks도)."
    }
  }
}

data "github_rest_api" "rulesets_private" {
  for_each = local.private_repos
  endpoint = "repos/ukyi-app/${each.key}/rulesets?includes_parents=false&per_page=100"
  depends_on = [
    github_repository_ruleset.private_main,
    github_repository_ruleset.bot_branches,
    github_repository_ruleset.writer_fence,
  ]

  lifecycle {
    postcondition {
      condition     = try(jsonencode(sort([for r in jsondecode(self.body) : r.name])) == jsonencode(local.private_ruleset_names[each.key]), false)
      error_message = "guard 3: 비공개 저장소의 ruleset 이름 집합이 선언과 다르다(writer-fence, private_writer_repos는 private-main도, 그중 private_writer_installed에 있는 저장소는 bot-branches도). 403이면 조직 요금제가 비공개 저장소의 ruleset을 받지 않는 것이다."
    }
  }
}

# 4. ruleset별 bypass가 허용 목록과 같은지, exempt 금지. 응답에 bypass_actors가 없으면 실패(쓰기 권한 없는 토큰).
#    provider state를 거치지 않는 GET이라 #3519로 state가 낡아도 bypass는 잡는다.
locals {
  homelab_rulesets = {
    "main-interim"          = github_repository_ruleset.main_interim
    "main-checks"           = github_repository_ruleset.main_checks
    "main-review"           = github_repository_ruleset.main_review
    "deploy-branches"       = github_repository_ruleset.deploy_branches
    "release-tags-lock"     = github_repository_ruleset.release_tags_lock
    "release-tags-create"   = github_repository_ruleset.release_tags_create
    "release-name-branches" = github_repository_ruleset.release_name_branches
  }
}

data "github_rest_api" "bypass_homelab" {
  for_each = local.homelab_rulesets
  endpoint = "repos/ukyi-app/homelab/rulesets/${each.value.ruleset_id}"

  lifecycle {
    postcondition {
      condition = try(
        jsonencode(sort([for a in jsondecode(self.body).bypass_actors : "${a.actor_type}:${a.actor_id == null ? "null" : a.actor_id}:${a.bypass_mode}"])) == jsonencode(sort(local.homelab_bypass[each.key])) &&
        alltrue([for a in jsondecode(self.body).bypass_actors : a.bypass_mode != "exempt"]),
        false
      )
      error_message = "guard 4: homelab ruleset의 bypass가 허용 목록과 다르거나 exempt가 있다(또는 bypass_actors가 응답에 없다)."
    }
  }
}

data "github_rest_api" "bypass_app" {
  for_each = local.app_main_repos
  endpoint = "repos/ukyi-app/${each.key}/rulesets/${github_repository_ruleset.app_main[each.key].ruleset_id}"

  lifecycle {
    postcondition {
      condition = try(
        jsonencode(sort([for a in jsondecode(self.body).bypass_actors : "${a.actor_type}:${a.actor_id == null ? "null" : a.actor_id}:${a.bypass_mode}"])) == jsonencode(sort(local.app_main_bypass)),
        false
      )
      error_message = "guard 4: app-main의 bypass가 저장소 관리자(pull_request)만이 아니다. App bypass는 두지 않는다(D-26 조건 (1))."
    }
  }
}

data "github_rest_api" "bypass_private_main" {
  for_each = local.private_writer_repos
  endpoint = "repos/ukyi-app/${each.key}/rulesets/${github_repository_ruleset.private_main[each.key].ruleset_id}"

  lifecycle {
    postcondition {
      condition = try(
        jsonencode(sort([for a in jsondecode(self.body).bypass_actors : "${a.actor_type}:${a.actor_id == null ? "null" : a.actor_id}:${a.bypass_mode}"])) == jsonencode(sort(local.private_main_bypass)),
        false
      )
      error_message = "guard 4: private-main의 bypass가 저장소 관리자(pull_request)만이 아니다(또는 bypass_actors가 응답에 없다). App bypass가 있으면 관리자 없이 main이 바뀐다."
    }
  }
}

# 목록과 정확히 같아야 하므로 exempt도, 관리자 bypass도 여기서 걸린다.
data "github_rest_api" "bypass_bot_branches" {
  for_each = local.writer_repos
  endpoint = "repos/ukyi-app/${each.key}/rulesets/${github_repository_ruleset.bot_branches[each.key].ruleset_id}"

  lifecycle {
    postcondition {
      condition = try(
        jsonencode(sort([for a in jsondecode(self.body).bypass_actors : "${a.actor_type}:${a.actor_id == null ? "null" : a.actor_id}:${a.bypass_mode}"])) == jsonencode(sort(local.bot_branches_bypass)),
        false
      )
      error_message = "guard 4: bot-branches의 bypass가 ukyi-writer App(always) 하나가 아니거나 exempt가 있다(또는 bypass_actors가 응답에 없다)."
    }
  }
}

data "github_rest_api" "bypass_writer_fence" {
  for_each = local.writer_fence_repos
  endpoint = "repos/ukyi-app/${each.key}/rulesets/${github_repository_ruleset.writer_fence[each.key].ruleset_id}"

  lifecycle {
    postcondition {
      condition = try(
        jsonencode(sort([for a in jsondecode(self.body).bypass_actors : "${a.actor_type}:${a.actor_id == null ? "null" : a.actor_id}:${a.bypass_mode}"])) == jsonencode(sort(local.writer_fence_bypass[each.key])),
        false
      )
      error_message = "guard 4: writer-fence의 bypass가 locals.tf writer_fence_actors와 다르다(또는 bypass_actors가 응답에 없다). ukyi-writer가 들어 있으면 울타리가 풀린 것이고, 빠진 신원이 있으면 그 신원의 브랜치 쓰기가 막힌다."
    }
  }
}

data "github_rest_api" "bypass_bot_main_checks" {
  endpoint = "repos/ukyi-app/${local.bot_repo}/rulesets/${github_repository_ruleset.bot_main_checks.ruleset_id}"

  lifecycle {
    postcondition {
      condition     = try(length(jsondecode(self.body).bypass_actors) == 0, false)
      error_message = "guard 4: homelab-bot main-checks에 bypass가 있다(또는 bypass_actors가 응답에 없다). 필수 검사는 관리자도 건너뛰지 않는다."
    }
  }
}

# 5. main에 유효한 CODEOWNERS. 404는 파일 없음이고, 깨진 줄은 건너뛰어 code owner가 지정되지 않는다(조건 9).
data "github_rest_api" "codeowners" {
  for_each = local.public_repos
  endpoint = "repos/ukyi-app/${each.key}/codeowners/errors?ref=main"

  lifecycle {
    postcondition {
      condition     = try(self.code == 200 && length(jsondecode(self.body).errors) == 0, false)
      error_message = "guard 5: main의 CODEOWNERS가 없거나(404) 오류가 있다. code owner 리뷰 요구가 효력을 잃는다."
    }
  }
}

# 5(내용). 오류가 없다는 것은 문법만 보장한다. 주석뿐이거나 일부 경로만 소유하면 소유자 없는 경로는 쓰기 권한이 있는
#    아무 신원(리뷰 App 등)의 승인으로 병합된다. 규칙 줄이 정확히 "* @<owner>" 하나여야 한다(뒤 줄이 앞 줄을 덮는다).
#    파일 위치는 저장소마다 고정한다(homelab은 루트, 나머지는 결정 5 하드닝과 템플릿이 쓰는 .github/).
locals {
  code_owner = "ukkiee"
  codeowners_path = {
    for r in local.public_repos : r => (r == local.homelab ? "CODEOWNERS" : ".github/CODEOWNERS")
  }
}

data "github_rest_api" "codeowners_content" {
  for_each = local.public_repos
  endpoint = "repos/ukyi-app/${each.key}/contents/${local.codeowners_path[each.key]}?ref=main"

  lifecycle {
    postcondition {
      condition = try(
        jsonencode([
          for l in split("\n", base64decode(replace(jsondecode(self.body).content, "\n", ""))) :
          join(" ", compact(split(" ", replace(trimspace(replace(l, "/#.*$/", "")), "\t", " "))))
          if trimspace(replace(l, "/#.*$/", "")) != ""
        ]) == jsonencode(["* @${local.code_owner}"]),
        false
      )
      error_message = "guard 5: main의 CODEOWNERS 규칙이 \"* @ukkiee\" 한 줄이 아니다(주석뿐, 일부 경로만, 다른 소유자)."
    }
  }
}

# 5(가림). GitHub은 .github/, 루트, docs/ 순서로 먼저 있는 CODEOWNERS 하나만 쓴다(deploy-merge 조건 9의 CODEOWNERS_PATHS와
#    같은 순서). 내용 검사가 읽는 파일보다 앞 순서에 파일이 생기면 GitHub은 그 파일을 쓰는데 내용 검사는 계속 통과한다.
#    그래서 앞 자리는 404여야 한다.
locals {
  codeowners_order = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]
  codeowners_shadow = merge([
    for r in local.public_repos : {
      for p in slice(local.codeowners_order, 0, index(local.codeowners_order, local.codeowners_path[r])) : "${r}:${p}" => { repo = r, path = p }
    }
  ]...)
}

data "github_rest_api" "codeowners_shadow" {
  for_each = local.codeowners_shadow
  endpoint = "repos/ukyi-app/${each.value.repo}/contents/${each.value.path}?ref=main"

  lifecycle {
    postcondition {
      condition     = self.code == 404
      error_message = "guard 5: main에 내용 검사가 읽는 CODEOWNERS보다 앞 순서(.github/ → 루트 → docs/)의 파일이 있다. GitHub은 그 파일을 쓴다."
    }
  }
}

# 6. 브랜치 보호가 없다. ruleset과 둘이 겹치면 어느 쪽이 막는지 흐려진다.
data "github_rest_api" "branch_protection" {
  for_each = setunion(local.public_repos, local.private_writer_repos)
  endpoint = "repos/ukyi-app/${each.key}/branches/main/protection"

  lifecycle {
    postcondition {
      condition     = self.code == 404
      error_message = "guard 6: main에 옛 브랜치 보호가 있다. ruleset만 쓴다."
    }
  }
}

# 7. fork PR 승인 정책이 org와 public 저장소마다 all_external_contributors(D-29). provider가 지원하지 않아 gh api PUT.
data "github_rest_api" "fork_approval_org" {
  endpoint = "orgs/ukyi-app/actions/permissions/fork-pr-contributor-approval"

  lifecycle {
    postcondition {
      condition     = try(jsondecode(self.body).approval_policy == "all_external_contributors", false)
      error_message = "guard 7: org의 fork PR 승인 정책이 all_external_contributors가 아니다."
    }
  }
}

data "github_rest_api" "fork_approval" {
  for_each = local.public_repos
  endpoint = "repos/ukyi-app/${each.key}/actions/permissions/fork-pr-contributor-approval"

  lifecycle {
    postcondition {
      condition     = try(jsondecode(self.body).approval_policy == "all_external_contributors", false)
      error_message = "guard 7: 저장소의 fork PR 승인 정책이 all_external_contributors가 아니다."
    }
  }
}

# 8. org의 보관되지 않은 public 저장소 = homelab + 템플릿 + app-repos.json. 목록 밖 public 저장소는 app-main도
#    조건 9도 없는 앱 경로가 된다.
data "github_rest_api" "public_repos" {
  endpoint = "orgs/ukyi-app/repos?type=public&per_page=100"

  lifecycle {
    postcondition {
      condition     = try(jsonencode(sort([for r in jsondecode(self.body) : r.name if !r.archived])) == jsonencode(sort(local.public_repos)), false)
      error_message = "guard 8: org의 public 저장소 집합이 homelab + homelab-app-template + app-repos.json과 다르다."
    }
  }
}

# 8(비공개). 목록 밖 private 저장소는 writer-fence가 없어, 쓰기 App을 "모든 저장소"로 설치하면 아무 브랜치나 열린다.
data "github_rest_api" "private_repos" {
  endpoint = "orgs/ukyi-app/repos?type=private&per_page=100"

  lifecycle {
    postcondition {
      condition     = try(jsonencode(sort([for r in jsondecode(self.body) : r.name if !r.archived])) == jsonencode(sort(local.private_repos)), false)
      error_message = "guard 8: org의 보관되지 않은 private 저장소 집합이 locals.tf private_repos와 다르다. 새 저장소면 private_writer_repos나 private_blocked_repos에 더해 규칙을 건다. 목록에 있는데 없으면 저장소를 아직 만들지 않은 것이다(런북 github.md 8절)."
    }
  }
}

# 8(가려진 저장소). 위 목록은 토큰이 볼 수 있는 것만 온다. 고른 저장소만 보는 fine-grained PAT에는 새 private 저장소가 빠져 위 검사가
#    통과한다. 그래서 org가 센 개수(보관된 것 포함)와 맞춘다. 개수 칸이 응답에 없으면 막는 쪽으로 실패한다.
data "github_rest_api" "org_private_count" {
  endpoint = "orgs/ukyi-app"

  lifecycle {
    postcondition {
      condition     = try(jsondecode(self.body).owned_private_repos == length(jsondecode(data.github_rest_api.private_repos.body)), false)
      error_message = "guard 8: org의 private 저장소 수와 이 토큰이 본 목록의 길이가 다르다. 토큰이 못 보는 private 저장소가 있거나 응답에 owned_private_repos가 없다(org 소유자 토큰이 아님)."
    }
  }
}

# 9. environment automerge의 배포 브랜치 정책 [main], secret 이름 집합 [] 또는 [HOMELAB_MERGE_KEY],
#    repo secret 0개, org secret 0개(D-04). 키가 없는 상태([])는 받아들인다. environment를 다시 만든 직후와
#    1단계 apply 직후는 Sync 전이라 비어 있고, 여기서 막으면 Sync 재실행 앞의 verify가 스스로 막힌다.
#    키가 있는지는 E5 완료 기준과 회전 절차의 updated_at 확인이 따로 본다.
data "github_rest_api" "automerge_policies" {
  endpoint   = "repos/ukyi-app/homelab/environments/automerge/deployment-branch-policies?per_page=100"
  depends_on = [github_repository_environment.automerge, github_repository_environment_deployment_policy.automerge_main]

  lifecycle {
    postcondition {
      condition     = try(jsonencode([for p in jsondecode(self.body).branch_policies : "${try(p.type, "branch")}:${p.name}"]) == jsonencode(["branch:main"]), false)
      error_message = "guard 9: environment automerge의 배포 브랜치 정책이 [main] 하나가 아니다. Sync를 돌리기 전에 apply로 맞춘다."
    }
  }
}

data "github_rest_api" "automerge_secrets" {
  endpoint   = "repos/ukyi-app/homelab/environments/automerge/secrets?per_page=100"
  depends_on = [github_repository_environment.automerge]

  lifecycle {
    postcondition {
      condition     = try(contains(["[]", "[\"HOMELAB_MERGE_KEY\"]"], jsonencode(sort([for s in jsondecode(self.body).secrets : s.name]))), false)
      error_message = "guard 9: environment automerge의 secret이 [] 또는 [HOMELAB_MERGE_KEY]가 아니다."
    }
  }
}

data "github_rest_api" "repo_secrets" {
  endpoint = "repos/ukyi-app/homelab/actions/secrets?per_page=100"

  lifecycle {
    postcondition {
      condition     = try(jsondecode(self.body).total_count == 0, false)
      error_message = "guard 9: homelab에 repo secret이 있다. 병합 키는 environment automerge에만 둔다(Sync 범위 확인)."
    }
  }
}

data "github_rest_api" "org_secrets" {
  endpoint = "orgs/ukyi-app/actions/secrets?per_page=100"

  lifecycle {
    postcondition {
      condition     = try(jsondecode(self.body).total_count == 0, false)
      error_message = "guard 9: org secret이 있다. 어느 브랜치 워크플로든 읽을 수 있다."
    }
  }
}
