locals {
  homelab = "homelab"
  # 앱 저장소 목록(public만, D-29). 봇 저장소 homelab-bot 포함, 템플릿은 따로 둔다.
  # 새 앱은 이 목록 PR을 병합한 뒤 저장소를 만들고 apply한다(설계 C.7). 목록 밖 public 저장소가 있으면 guard 8이 멈춘다.
  app_repos = toset(jsondecode(file("${path.module}/app-repos.json")))
  bot_repo  = "homelab-bot"
  # app-main을 거는 저장소: 템플릿 + 앱 저장소. 템플릿 main은 모든 새 앱의 첫 main 내용이다(설계 C.4.7).
  app_main_repos = setunion(["homelab-app-template"], local.app_repos)
  # guard 8의 기대 집합: org의 보관되지 않은 public 저장소 전부.
  public_repos = setunion([local.homelab], local.app_main_repos)
  # private 저장소는 올리브가 PR을 올리는 곳인지로 둘로 가른다. 새 private 저장소도 둘 중 하나에 적는 PR을 먼저 병합한다.
  # 목록에 없으면 F가 없는 채로 쓰기 App이 닿을 수 있어 guard 8이 멈춘다.
  # - private_writer_repos: 올리브가 PR을 올리는 저장소(지식 저장소, D-19). private-main과 F를 건다. F는 bot/까지 막고, 이름이
  #   private_writer_installed(variables.tf)에도 있을 때만 E를 걸고 bot/을 비운다.
  # - private_blocked_repos: 올리브가 쓰면 안 되는 저장소(비공개 증거, D-43). 모든 브랜치를 막는 F만 건다.
  private_writer_repos  = toset(["olive-knowledge"])
  private_blocked_repos = toset(["homelab-bot-ops"])
  # 아직 쓰기 App을 설치하지 않아 F가 bot/까지 막는 것. E가 없는데 bot/을 비우면 그 이름에 걸린 규칙이 하나도 없다.
  private_writer_closed_repos = setsubtract(local.private_writer_repos, var.private_writer_installed)
  # guard 8의 기대 집합: org의 보관되지 않은 private 저장소 전부.
  private_repos = setunion(local.private_writer_repos, local.private_blocked_repos)
  # ruleset E를 두는 저장소(D-24). E와 guard 3·4의 기대가 모두 여기서 나온다. ukyi-writer가 설치된 저장소가 여기 없으면
  # 그 저장소의 F가 bot/까지 막아야 한다(writer_blocked_repos). private 저장소는 private_writer_installed에 적은 것만 든다.
  # 설치 자체는 GitHub 설정이고 Terraform은 실제 설치 목록을 대조하지 못한다. 설치 밖 저장소의 E는 다른 신원의 bot/ 쓰기만 막는다.
  # homelab을 app-repos.json에 넣어 맞추면 app-main·guard 2·조건 9의 앱 저장소 규칙이 homelab에 걸리니 넣지 않는다.
  # 설치와 기능 개방은 다르다. homelab에서 무엇을 바꾸게 할지는 게시 서버 정책(change.repositories)이 따로 좁힌다.
  # homelab은 지금 설치돼 있지 않다(T19 AC-P8 뒤 뺌, 사용자 결정 2026-11-07). E를 지우는 것은 ruleset 삭제라 남겨 두었다.
  # 다시 설치하면 E·guard가 이미 맞아 있다. 설치는 별도 승인(D-24)이다.
  writer_repos = setunion([local.homelab, "homelab-smoke"], var.private_writer_installed)
  # E를 둘 수 있는 저장소(rulesets.tf E의 precondition). 막는 저장소는 뺀다. 거기서 writer에게 bot/을 열어 주는 E는 F와 반대다.
  writer_allowed_repos = setsubtract(setunion([local.homelab], local.app_repos, local.private_writer_repos), local.writer_blocked_repos)

  # ruleset E의 대상이자 F가 대상 저장소에서 비워 두는 곳. 둘이 갈라지면 writer가 쓸 수 있는 브랜치가 없거나 아무나 쓰는 bot/ 이름이 생긴다.
  # deploy-branches와 같은 함정이다. 끝의 `**`는 FNM_PATHNAME에서 `*`처럼 한 단계만 맞아 `bot/x/y`에 걸리지 않는다.
  # 적용 범위는 GET /repos/ukyi-app/<저장소>/rules/branches/<이름을 URL 인코딩>으로 이름마다 확인한다.
  bot_refs = ["refs/heads/bot/**", "refs/heads/bot/**/*"]

  # ruleset F를 거는 저장소: org의 보관되지 않은 저장소 전부. 목록 파일에서 나오므로 새 앱은 따로 적지 않아도 F가 걸린다.
  writer_fence_repos = setunion(local.public_repos, local.private_repos)
  # F가 bot/까지 막는 저장소. 올리브 자신의 저장소 둘(봇, 감독), 모든 새 앱의 첫 main 내용이 되는 템플릿, private_blocked_repos,
  # private_writer_closed_repos다.
  # 여기서 빠진 저장소는 bot/이 열린다. 그래서 이름이 F의 대상에 없으면(오타) plan이 멈춘다(rulesets.tf F의 precondition).
  writer_blocked_repos = setunion([local.bot_repo, "olive", "homelab-app-template"], local.private_blocked_repos, local.private_writer_closed_repos)

  # Renovate App(Mend)이 설치된 저장소. 설치는 GitHub 설정이고 Terraform은 고른 저장소 목록을 읽지 못한다. 어긋나면 양쪽 다 깨진다:
  # 설치됐는데 여기 없으면 F가 renovate/ 브랜치를 막고, 설치되지 않았는데 여기 있으면 GitHub이 F 만들기를 422로 거절하는 것으로 보인다(올리브 O06 5-2절).
  # 그래서 apply 앞에 설치 화면과 대조한다(런북 github.md 7절).
  renovate_repos = toset([local.homelab, "homelab-app-template", "homelab-probe", "homelab-smoke"])

  # 저장소 관리자 역할(RepositoryRole 5). owner의 일상 병합이 이 bypass다(설계 C.4.7 사람 PR의 병합).
  admin_role = 5
  # 필수 검사 ci의 출처 GitHub Actions App(integration ID 15368, 라이브 ruleset ci에서 확인).
  github_actions_app = 15368

  # 버전 이름(차트·빌드 태그). 태그 ruleset D1·D2의 대상과, 같은 이름의 브랜치를 막는 D3의 대상이 이 목록 하나에서 나온다.
  # GitHub은 ref 패턴을 File.fnmatch(FNM_PATHNAME)로 맞춰 `*`가 `/`를 넘지 않는다. 이름 뒤 `/**/*`가 `app-build-v1/x` 같은
  # 중첩 이름까지 덮는다(deploy-branches와 같은 함정). 배포 키 identity의 job_workflow_ref glob(`app-build-v*`)은 Infisical 쪽
  # 규칙이라, 그 glob이 `/`를 넘더라도 관리자 밖 신원이 그런 태그를 만들 수 없게 여기서 막는다.
  release_names    = ["app-chart-v*", "data-chart-v*", "app-build-v*"]
  release_tags     = flatten([for n in local.release_names : ["refs/tags/${n}", "refs/tags/${n}/**/*"]])
  release_branches = flatten([for n in local.release_names : ["refs/heads/${n}", "refs/heads/${n}/**/*"]])

  # guard 4의 bypass 허용 목록. "<actor_type>:<actor_id>:<bypass_mode>". exempt는 어디에도 두지 않는다.
  # homelab의 E와 F는 여기 없다. E의 bypass는 bypass_bot_branches가, F의 bypass는 bypass_writer_fence가 본다. writer App을 이 표에
  # 넣으면 guard 4가 main·deploy에 복사된 bypass를 통과시킨다.
  homelab_bypass = {
    "main-interim"          = ["RepositoryRole:${local.admin_role}:pull_request"]
    "main-checks"           = []
    "main-review"           = ["Integration:${var.homelab_merge_app_id}:pull_request", "RepositoryRole:${local.admin_role}:pull_request"]
    "deploy-branches"       = ["Integration:${var.homelab_deploy_app_id}:always"]
    "release-tags-lock"     = []
    "release-tags-create"   = ["RepositoryRole:${local.admin_role}:always"]
    "release-name-branches" = []
  }
  app_main_bypass     = ["RepositoryRole:${local.admin_role}:pull_request"]
  private_main_bypass = ["RepositoryRole:${local.admin_role}:pull_request"]
  bot_branches_bypass = ["Integration:${var.homelab_writer_app_id}:always"]

  # F를 지나가는 신원. F는 "모두 막고 지나갈 신원을 적는" 규칙이라 그 저장소에서 브랜치를 쓰는 신원이 여기서 빠지면 바로 막힌다.
  # - 관리자: 브랜치 push와 PR 병합.
  # - 배포 App(homelab): deploy/ 브랜치. 병합 App(homelab): 배포 PR 병합은 main 갱신이라 F에도 걸린다.
  # - Renovate: renovate/ 브랜치.
  # GitHub Actions의 GITHUB_TOKEN은 넣지 않는다. 넣으면 아무 브랜치의 워크플로나 F를 지나간다.
  # writer App을 넣으면 F가 통째로 풀린다(시험 writer_fence_shape).
  # 모드가 always인 이유: pull_request 모드는 PR 병합만 지나가고 브랜치 push와 삭제는 막힌다. main은 main-review·app-main·private-main이 따로
  # 막으므로 여기의 always가 main 직접 push를 열지 않는다(GitHub은 겹친 ruleset을 모두 적용한다).
  writer_fence_actors = {
    for r in local.writer_fence_repos : r => concat(
      [{ type = "RepositoryRole", id = local.admin_role }],
      [for id in [var.homelab_deploy_app_id, var.homelab_merge_app_id] : { type = "Integration", id = id } if r == local.homelab],
      [for id in [var.renovate_app_id] : { type = "Integration", id = id } if contains(local.renovate_repos, r)],
    )
  }
  writer_fence_bypass = { for r, actors in local.writer_fence_actors : r => [for a in actors : "${a.type}:${a.id}:always"] }
}
