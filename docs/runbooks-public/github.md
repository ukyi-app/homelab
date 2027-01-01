# GitHub 보호 설정 운영 (`infra/github`)

GitHub 보호 설정(ruleset, environment `automerge`, Actions 권한)은 Terraform root `infra/github`가 선언하고, owner가 로컬에서 래퍼 `tools/tf-github.sh`로만 적용한다(설계 C.3.9, D-28). T12부터 `homelab github plan·apply·verify`가 같은 규칙으로 감싼다. CI는 자격 없이 `terraform test`(mock)와 적용 순서 검사만 하고 plan하지 않는다.

- 외부 변경(apply, `gh api` 쓰기)은 사람 승인 뒤에 하고 [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에 남긴다.
- 래퍼는 작업 사본이 아니라 github.com에서 새로 clone한 main으로 돈다(작업 사본의 git 설정·remote·hook을 쓰지 않는다). 그래서 바꾼 HCL은 PR 병합 뒤에야 plan에 나온다. PR 단계의 미리보기는 CI의 mock 시험뿐이다.
- 값(토큰, R2 키)은 출력하지 않는다. 계정 식별자·endpoint는 저장소 밖 작업 기록에 둔다(D-23).

## 0. 준비

[infra/README.md](../../infra/README.md) 1·2절과 같다(mise, `infisical login`, 백업 폴더). 래퍼가 백업 폴더 검사를 스스로 한 번 더 한다. 다만 래퍼는 `infisical run`이 아니라 `infisical secrets get`으로 `/terraform/state`의 `AWS_ACCESS_KEY_ID`·`AWS_SECRET_ACCESS_KEY` 두 이름만 읽고, terraform은 허용 목록 환경으로만 띄운다. 그 경로의 다른 이름은 래퍼에 닿지 않는다.

```bash
export HOMELAB_ADMIN_PROJECT_ID=<homelab-admin project ID>   # 없으면 래퍼가 묻는다
export R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com  # 없으면 래퍼가 묻는다
# GITHUB_TOKEN이 없으면 gh auth token을 쓴다. classic·OAuth 토큰은 repo·admin:org가 있고 delete_repo가 없어야 한다.
# gh 기본 로그인 범위(repo, read:org, gist)에는 admin:org가 없다: gh auth refresh -h github.com -s admin:org
tools/tf-github.sh verify
```

래퍼는 자격을 읽기 전에 github.com의 main을 새로 clone하고 그 사본의 래퍼로 다시 실행한다. 다만 처음 실행되는 것은 지금 작업 사본의 래퍼다. 작업 사본을 AI·자동화도 편집하므로, 그 부분까지 믿지 않으려면 새 clone에서 시작한다:

```bash
# env -i: 환경 기반 git 설정(GIT_CONFIG_COUNT/KEY/VALUE의 insteadOf 등)까지 끊는다. https만 연다.
# 정리는 하위 셸의 trap이 한다. 끝에 "; rm -rf"를 두면 그 성공이 verify의 1(guard 실패)·2(차이)를 0으로 덮는다.
# 아래 $?가 verify의 종료 코드다(bash·zsh 확인). 병합 키 Sync 전의 "verify exit 0" 확인은 이 값으로 한다.
(
  d=$(mktemp -d) && trap 'rm -rf "$d"' EXIT && mkdir -p "$d/home" &&
    env -i PATH="$PATH" HOME="$d/home" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
      git -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always \
      clone -q --depth 1 --branch main https://github.com/ukyi-app/homelab.git "$d/h" &&
    cd "$d/h" && tools/tf-github.sh verify
)
echo "verify exit $?"
```

종료 코드: 0 선언과 같음, 2 차이, 1 guard 실패나 오류. guard 메시지 앞의 번호가 설계 C.3.9 guard 번호다.

## 1. 첫 apply (E5, 두 단계)

T08a의 R2 잠금 시험(U02) 뒤에 한다. 그 전에 사람이 할 일(T10 티켓 "수행"의 사람 작업): App 둘을 만들어 ID를 `infra/github/variables.tf` default에 숫자로 적는 PR, 템플릿·`files`의 private vulnerability reporting 켜기, 저장소 설정 `gh api` 확인.

**1단계 PR(이 root가 처음 들어가는 PR):** `main-interim`을 active 그대로 import하고 ruleset A~D, environment, Actions 권한을 만든다. `ci` ruleset은 제자리에서 `main-checks`로 이름이 바뀐다. app-main 셋(템플릿, `files`, `homelab-bot`)도 import한다.

```bash
tools/tf-github.sh plan     # import 5건, 생성(main-review, deploy-branches, release-tags-lock·create, environment·policy, Actions 권한 둘)
tools/tf-github.sh apply    # state 백업 → 잠금 plan → yes → apply → verify
```

apply 뒤 확인하고 기록한다:

```bash
gh api repos/ukyi-app/homelab/rulesets --jq '.[] | [.id, .name, .enforcement] | @tsv'
gh api repos/ukyi-app/homelab/rulesets/<main-review id> --jq .enforcement            # active
gh api repos/ukyi-app/homelab/rules/branches/main --jq '[.[] | .type] | sort'        # pull_request 포함
```

그다음 병합 키 Sync를 만든다(environment가 생긴 뒤, 2단계 전). 범위는 Repository Environment `ukyi-app/homelab` / `automerge`다. Repository나 Organization 범위로 만들면 guard 9가 멈춘다.

**2단계 PR:** `infra/github/rulesets.tf`의 `main_interim` enforcement를 `disabled`로 바꾸고, `imports.tf`와 `tests/guards.tftest.hcl`의 import용 `override_resource` 셋을 지운다. 병합 뒤 `tools/tf-github.sh apply`. `main-interim`은 지우지 않고 되돌릴 때 쓴다.

## 2. 평소 운영

- **남이 만든 PR(fork, 외부 기여자, 봇)의 검토:** GitHub의 diff와 CI 결과로만 본다. 그 브랜치를 로컬에 체크아웃해 `mise install`, `pre-commit run`, `bun run ci`, `tools/*.sh`를 돌리지 않는다. `.pre-commit-config.yaml`의 훅(`repo: local`의 `bun tools/ci/main.ts` 포함), `tools/ci/`, `.tool-versions`가 모두 그 PR의 트리에서 와서, 병합 전 코드가 owner의 자격(`gh` 인증, Infisical 로그인, SSH 키)으로 돈다. 훅 쪽에서 막는 장치는 두지 않는다: 그 장치도 같은 PR이 고칠 수 있는 파일에 있어 경계가 되지 못한다. 로컬 실행이 꼭 필요하면 자격이 없는 일회용 컨테이너에서 한다. 직접 만든 브랜치와 병합된 main에서는 평소대로 돌린다.
- **병합은 늘 관리자 bypass다:** homelab·앱 저장소 main은 Restrict updates(`update` 규칙)라 bypass 신원만 갱신한다. 사람이 병합하는 PR은 작성자가 owner든 Renovate·봇이든 검토 뒤 `gh pr merge <n> --squash --admin --match-head-commit <검토한 SHA>`(웹은 bypass 체크)로 병합한다. App 승인은 병합 조건이 아니다. owner PR은 작성자가 유일한 code owner라 쓰기 권한 App의 승인 하나로 리뷰 요건이 찼고, 그 App이 병합까지 했다(2026-10-21, U08).
- **Application이 보는 폴더를 지우거나 옮길 때는 PR 둘로 나눈다:** 먼저 Application의 path만 바꾸고 옛 폴더는 그대로 둔다. 클러스터의 그 Application이 새 path로 Synced인 것을 본 뒤 다음 PR에서 옛 폴더를 지운다. 한 PR로 묶으면 root가 path를 바꾸기 전에 그 Application이 옛 path로 새 커밋을 읽을 수 있다. 그러면 비어 보이는 폴더 때문에 Deployment, Service, ExternalSecret(그것이 만든 Secret까지) 같은 리소스를 지웠다가 다시 만들어, 그동안 앱이 내려간다. PV·PVC는 보호 주석(`Prune=false`)이 있어 남는다(ci의 `tools/ci/volume.ts` 검사가 주석을 본다). ci 단계 `app path`가 이런 PR을 막는다. 앞 PR이 반영되기 전에 다음 PR을 병합하는 것은 ci가 보지 못한다.
- 보호를 바꿀 때: HCL PR(CI의 fmt·validate·mock 시험) → 검토 → 관리자 bypass 병합(`gh pr merge <n> --squash --admin --match-head-commit <검토한 SHA>`) → `tools/tf-github.sh plan`으로 diff 확인 → 예상과 같으면 `apply`, 다르면 고치는 PR.
- 월 1회와 콘솔에서 무언가를 바꾼 뒤 `tools/tf-github.sh verify`.
- 월 1회 bypass 기록을 PR 작성자와 대조한다. 기본값 `day`로 부르면 놓친다. `ref`를 main으로 좁히는 이유: `writer-fence`가 모든 브랜치에 걸려 관리자와 App의 평소 브랜치 push도 bypass로 남는다.

  ```bash
  # --paginate: per_page 상한이 100이라 한 달 기록이 100건을 넘으면 첫 페이지만 나온다.
  gh api --paginate 'repos/ukyi-app/homelab/rulesets/rule-suites?ref=refs/heads/main&time_period=month&per_page=100' \
    --jq '.[] | select(.result == "bypass") | [.pushed_at, .actor_name, .ref, .after_sha[0:12]] | @tsv'
  ```

- 새 앱: `homelab github verify`가 exit 0인지 본다 → `infra/github/app-repos.json` PR 병합 → 저장소 생성(템플릿에서 `gh repo create --public --template`) → ruleset(`app-main`, `writer-fence`)을 뺀 하드닝(PR 생성 `pull_request_creation_policy=collaborators_only` 포함) → (fine-grained PAT를 쓰면) PAT의 Repository access 선택 저장소에 새 저장소를 더하고, org가 fine-grained PAT 승인을 요구하면 org 설정의 Personal access tokens 대기 요청을 승인한다 → `tools/tf-github.sh apply`가 `app-main`과 `writer-fence`를 만든다. PAT에 새 저장소가 없으면 그 저장소의 ruleset 생성과 guard 조회가 403·404로 멈춘다(선택 저장소로 제한된 토큰). 병합 전의 verify는 래퍼가 실제로 쓸 토큰의 범위와 state 키 조회를 확인하는 단계다. `homelab doctor`는 로그인 여부만 보므로 이것을 대신하지 못한다. 목록 밖 public 저장소가 있는 동안 guard 8이 모든 plan을 멈춘다. 반대로 목록 PR 병합 뒤 저장소를 만들고 하드닝(PR 생성 정책 포함)을 마치기 전까지는 plan·verify가 guard 2·8 등으로 exit 1인 것이 정상이고, apply도 plan에서 멈춰 아무것도 바꾸지 않는다. 하드닝을 마쳐 이 두 ruleset 생성만 남으면 plan·verify는 exit 2(변경 있음)이고, apply 뒤에는 exit 0이다(2026-11-17 `olive` 등록에서 확인). 템플릿에서 저장소를 만들면 push 이벤트가 나서 공용 빌드가 바로 돈다. `apps/<앱>/image.yaml`이 없어도 템플릿의 예제 서버 이미지가 `ghcr.io/ukyi-app/<앱>` 공개 패키지로 올라가고, 배포 PR은 생기지 않는다(2026-11-17 `olive`: 생성 10초 뒤 test·push·deploy-pr 모두 success). 이 사이에는 다른 `infra/github` 변경도 apply할 수 없으니 저장소 생성과 하드닝을 바로 잇는다. 이 틈은 owner 로컬의 plan·verify 이야기다. 목록 PR의 필수 `ci`는 자격 없는 mock 시험이라 실제 org를 읽지 않고, guard 8 시험의 정상 응답을 `app-repos.json`에서 만들어 목록만 고친 PR도 통과한다. 그 `ci`가 guard 8로 실패하면 저장소가 아직 없어서가 아니다. `guards.tftest.hcl`의 응답이 목록을 따르는지부터 본다(T13 #923은 손으로 적은 목록이었다. `bun run ci`가 목록에 없는 이름 하나를 더한 사본으로도 시험을 돈다).
- 새 private 저장소: `infra/github/locals.tf`의 두 목록 중 하나에 더하는 PR 병합 → 저장소 생성 → `apply`가 규칙을 만든다. 올리브가 PR을 올리는 저장소면 `private_writer_repos`(`private-main`과 모든 브랜치를 막는 `writer-fence`), 올리브가 쓰면 안 되는 저장소면 `private_blocked_repos`(모든 브랜치를 막는 `writer-fence`만)다. 앞 목록의 저장소에 `bot/`을 여는 것은 쓰기 App을 설치한 뒤 `private_writer_installed`(`infra/github/variables.tf`)에 이름을 더하는 따로의 PR이다(8절 6번). 목록에 없는 private 저장소가 있거나 토큰이 못 보는 private 저장소가 있으면 guard 8이 모든 plan을 멈춘다. 지식 저장소를 만드는 차례는 8절이다.
- Renovate를 새 저장소에 설치할 때: GitHub에서 설치한 뒤 바로 `renovate_repos`에 더하는 PR을 병합하고 apply한다. 그 사이에는 `writer-fence`가 Renovate의 브랜치 만들기를 막아 PR이 오지 않는다. 설치를 뺄 때는 목록에서 먼저 뺀다.
- ruleset은 지우지 말고 `disabled`로만 끈다. 정답은 git의 HCL이다.
- **외부인 입력 제한(U38 대책, 2026-10-22):** org interaction limit `collaborators_only`는 최대 6개월이라 만료(다음 2027-04-22) 전에 다시 건다. org limit이라 org의 모든 public 저장소와 새 저장소에 걸린다. GitHub는 만료를 미리 알려 주지 않아 verify guard 2가 알린다: limit이 `collaborators_only`가 아니거나 만료까지 45일 이하면 `guard 2: org interaction limit ...`으로 verify·plan·apply가 멈춘다(이번 만료 기준 2027-03-08부터). 월 1회 verify가 며칠 밀려도 만료 전에 한 번은 걸리게 45일로 뒀다. 멈추면 사람이 아래 "다시 걸기"를 실행하고 `tools/tf-github.sh verify`가 exit 0인지 본다. 조회 권한은 classic 토큰의 `admin:org`(래퍼가 이미 요구), fine-grained PAT이면 org Administration read다.

  ```bash
  gh api orgs/ukyi-app/interaction-limits --jq '[.limit, .expires_at] | @tsv'   # 확인
  gh api -X PUT orgs/ukyi-app/interaction-limits -f limit=collaborators_only -f expiry=six_months   # 다시 걸기
  gh api -X DELETE orgs/ukyi-app/interaction-limits   # 되돌리기
  ```

  PR 생성 Collaborators only는 저장소마다다(`gh api -X PATCH repos/ukyi-app/<저장소> -f pull_request_creation_policy=collaborators_only`, 되돌리기는 `all`). 이 필드는 저장소 GET 응답에 있고 PATCH가 받지만 공식 REST 문서에는 아직 없다. guard 2가 homelab, `app-repos.json`의 앱 저장소, 템플릿 모두에서 `collaborators_only`인지 확인하고, 필드 이름이 바뀌어 응답에서 빠져도 막는 쪽으로 실패한다. 새 앱 저장소는 만들 때 켠다(위 "새 앱"의 하드닝).

## 3. apply가 실패했을 때

provider 6.13.0은 갱신 apply가 한 번 실패하면 그 ruleset의 드리프트가 영구히 안 보인다(#3519). 래퍼가 그 plan의 ruleset을 `state rm` 뒤 다시 import한다. 그다음 원인을 고치고 `plan`부터 다시 한다. state가 꼬였으면 래퍼가 남긴 백업(`TF_STATE_BACKUP_DIR`)과 비교한다.

**재편입 실패**(같은 장애로 import가 실패): 래퍼는 state를 되돌리지 않고 남은 `terraform import '<주소>' '<저장소>:<id>'` 목록을 출력하고 멈춘다. 되돌릴 state가 바로 #3519로 낡은 계획값을 담은 것이기 때문이다. 이 상태에서 plan하면 기존 ruleset을 새로 만들려 한다(같은 이름 둘은 guard 3이 잡는다). 장애가 끝나면 그 import부터 마치고(래퍼 사본과 같은 준비로) `verify`가 exit 0인지 본 뒤에만 다른 작업을 한다.

## 4. 비상 경로: guard 하나가 모든 apply를 막을 때

예: 관리 ruleset을 콘솔에서 지웠는데, 템플릿 `CODEOWNERS` 오류나 목록에 없는 새 public 저장소가 함께 있어 재생성 apply도 guard에서 멈춘다.

1. 먼저 `main-interim`을 다시 active로 해 main이 열리지 않게 한다(지워진 것이 main 보호면).

   ```bash
   gh api -X PUT repos/ukyi-app/homelab/rulesets/25372131 -f enforcement=active
   ```

2. 그 ruleset만 다시 만든다. `-target`은 의존 그래프 밖 guard를 건너뛴다. 래퍼에는 이 옵션이 없어, 래퍼가 하는 준비(토큰 확인, 임시 사본, 환경 정리)를 같은 셸에서 손으로 하고 `terraform apply -target=github_repository_ruleset.<이름>`을 그 사본에서 돈다. 승인과 명령을 approvals.md에 남긴다.
3. 바로 뒤에 전체 `tools/tf-github.sh verify`로 나머지 guard를 본다. 막던 원인(CODEOWNERS, 목록 밖 저장소)을 고친 뒤 exit 0을 확인한다.
4. 1번에서 켠 `main-interim`을 HCL 선언(2단계 뒤 `disabled`)으로 되돌린다(`apply`).

homelab ruleset이 지워진 동안은 2번까지 보호 공백이 있다. 자동 병합 조건 9는 앱 저장소의 `app-main`만 보므로 이 공백을 막지 못한다.

## 5. 되돌리기

- ruleset(`writer-fence`와 `bot-branches`는 빼고. 이 둘은 7절 3번과 8절 7번을 따른다): HCL에서 enforcement를 `disabled`로 바꿔 apply한다. 급하면 `gh api -X PUT repos/ukyi-app/homelab/rulesets/<id> -f enforcement=disabled` 뒤 HCL을 맞춘다. 그 전에 `main-interim`을 active로 한다.
- App: 설치를 해제한다. 워크플로: revert PR.

## 6. GHCR 패키지 공개(앱마다, U39 결과에 따라)

앱 이미지는 public만이다(D-29). `GITHUB_TOKEN`으로 만든 첫 패키지가 저장소 가시성을 물려받는지는 문서끼리 어긋난다. T10에서 `homelab-probe` 첫 push로 확인한다.

```bash
gh api orgs/ukyi-app/packages/container/<앱> --jq .visibility
curl -s -o /dev/null -w '%{http_code}\n' 'https://ghcr.io/token?scope=repository:ukyi-app/<앱>:pull'   # 200
```

private이면 첫 push 뒤 패키지 설정 화면에서 Public으로 바꾼다. 되돌릴 수 없다(public 패키지는 다시 private이 안 된다). 바꾼 것을 approvals.md에 남긴다. 상속이 확인되면 이 절은 확인 명령만 남긴다.

## 7. 쓰기 App 울타리(`writer-fence`)와 봇 필수 검사 적용

`ukyi-writer` 설치를 넓히기 **전에** 끝낸다. 울타리 없는 저장소에 설치하면 `bot/` 밖 브랜치까지 열린다. `writer-fence`는 모두 막고 적힌 신원만 지나가게 하는 규칙이라, 목록(`infra/github/locals.tf`의 `writer_fence_actors`)에서 빠진 신원은 apply 직후부터 브랜치를 쓰지 못한다.

**1. 병합 전 확인.** 하나라도 다르면 HCL을 고친 뒤 병합한다.

```bash
tools/tf-github.sh verify; echo "verify exit $?"   # 0. 다른 차이와 섞지 않는다
# 보관되지 않은 것이 이 PR의 private_repos에서 병합 뒤에 만들 저장소(8절이면 olive-knowledge)를 뺀 것과 같아야 한다
gh api --paginate 'orgs/ukyi-app/repos?type=private&per_page=100' --jq '.[] | [.name, .archived] | @tsv'
# 위 줄 수(보관 포함)와 같아야 한다. 값이 비면 org 소유자 토큰이 아니다
gh api orgs/ukyi-app --jq .owned_private_repos
# 봇 저장소 main의 검사 이름에 "build / test"가 있고 출처가 15368이어야 한다. 없으면 봇 PR이 모두 멈춘다
gh api repos/ukyi-app/homelab-bot/commits/main/check-runs --jq '.check_runs[] | [.name, .app.id] | @tsv'
# App마다 설치 범위. contents가 write인 App은 모두 selected여야 한다. 아래 표에 없는 write App은 브랜치 쓰기가 막힌다
gh api --paginate orgs/ukyi-app/installations --jq '.installations[] | [.app_slug, .app_id, .repository_selection, .permissions.contents] | @tsv'
```

**코드 쓰기 권한(`write`)이 있는 App이 하나라도 `all`이거나 조회가 실패하면 병합하지 않는다.** `all`인 App은 8절에서 저장소를 만드는 순간 규칙 없는 main에 쓸 수 있다. 여기서 멈추면 저장소도 규칙도 바뀌지 않는다. 좁히는 법: org 설정의 GitHub Apps → 그 App → Configure 화면에서 "Only select repositories"를 고르고 지금 쓰는 저장소를 고른 뒤 다시 조회한다. 좁힌 App은 앞으로 만드는 저장소를 저절로 받지 않으므로, 필요한 새 저장소는 이 화면에서 더한다.

Renovate는 고른 저장소 목록을 API로 읽지 못한다. org 설정의 GitHub Apps → Renovate → Configure 화면에서 고른 저장소가 `renovate_repos`와 같은지 눈으로 대조한다. 설치되지 않은 저장소의 통과 목록에 App을 넣으면 GitHub이 ruleset 만들기를 422로 거절하는 것으로 보인다.

**2. 적용.** 병합만으로는 GitHub이 바뀌지 않는다.

```bash
tools/tf-github.sh plan    # 생성만: writer_fence 저장소마다 하나씩, bot_main_checks 하나, 8절과 한자리면 private_main 하나 더. 변경·삭제가 있으면 멈춘다
tools/tf-github.sh apply   # plan을 다시 보이고 yes를 받는다. 끝에 verify를 돈다
```

도중에 실패하면 만들어진 ruleset은 남는다. 원인을 고친 뒤 `plan`부터 다시 하면 나머지만 만든다.

**3. 막혔을 때 되돌리기.** 먼저 무엇이 열리는지 본다. `writer-fence`는 `bot-branches`가 없는 저장소의 `bot/`과, 모든 저장소의 그 밖 브랜치(`deploy/`처럼 따로 규칙이 있는 것은 빼고)를 지키는 하나뿐인 규칙이다. 끄면 그 저장소에 쓰기 권한이 있는 신원이 모두 거기에 쓴다. 관리자는 `writer-fence`를 언제나 지나가 브랜치 push와 PR 병합이 막히지 않으므로, 급히 끌 일은 드물다.

- **`bot-branches`가 없는 저장소(공개, 비공개 모두)에서는 끄지 않는다.** 끄면 `bot/`에 걸린 규칙이 하나도 없고, `homelab-bot-ops`는 main까지 열린다. 켜 둔 채 통과 목록을 고친 HCL을 병합하고 apply한다.
- **급할 때 끌 수 있는 곳은 `bot-branches`와 main 규칙이 따로 있는 `homelab`, `homelab-smoke`다.** 막힌 저장소의 것만 아래 명령으로 끈다. `bot/`은 `bot-branches`가, main은 `main-review`나 `app-main`이 그대로 지킨다. `olive-knowledge`는 `bot-branches`가 생긴 뒤에도 끄지 않는다(8절 7번).

쓰기 App의 설치를 이미 넓혔으면 끄기 전에 그 저장소를 설치에서 뺀다. **설치가 "모든 저장소"(`all`)면 하나만 뺄 수 없다.** 먼저 "Only select repositories"로 바꾸고 그 저장소만 빼고 고른다. 8절 2번의 명령으로 `selected`인 것을 본 뒤에 끈다. `bot-branches`는 이 명령으로 끄지 않는다(8절 7번).

첫 줄에 막힌 저장소와 규칙을 적는다. 봇 필수 검사면 `repo=homelab-bot name=main-checks`다. `writer-fence`는 그 저장소에 `bot-branches`와 `main-review`나 `app-main`이 `active`일 때만 끄고, 아니면 `끄지 않음`을 내고 아무것도 바꾸지 않는다.

```bash
repo=homelab name=writer-fence
if id=$(name=$name gh api "repos/ukyi-app/$repo/rulesets?includes_parents=false&per_page=100" --jq '
    [.[] | select(.enforcement == "active") | .name] as $on
    | .[] | select(.name == env.name)
    | select(env.name != "writer-fence" or (any($on[]; . == "bot-branches") and any($on[]; . == "main-review" or . == "app-main")))
    | .id') && [ -n "$id" ]
then gh api -X PUT "repos/ukyi-app/$repo/rulesets/$id" -f enforcement=disabled --jq '[.name, .enforcement] | @tsv'
else echo "끄지 않음: 조회 실패, 없는 규칙, 또는 끄면 bot/이나 main이 열리는 저장소"; fi
```

그다음 통과 목록을 고친 HCL을 병합하고 apply한다. apply가 HCL대로 다시 `active`로 만든다. 고치기 전에 apply하면 막힌 규칙이 그대로 다시 켜진다.

**4. 적용 뒤 확인.** 브랜치를 만들고 지우는 확인은 관리자가 한다. 이름은 새로 지은 시험 브랜치만 쓴다.

| 신원 | 확인 | 기대 |
|---|---|---|
| 관리자 | homelab과 `bot-branches`가 없는 저장소 하나에서 시험 브랜치를 push하고 지운다. 다음 PR을 평소처럼 병합한다 | 된다 |
| 배포 App, 병합 App | 다음 앱 이미지 배포에서 `deploy/<앱>` PR이 열리고 `deploy-merge`가 병합한다 | 된다 |
| Renovate | Dependency Dashboard에서 PR 하나를 다시 만들게 한다 | `renovate/` 브랜치가 생긴다 |
| 쓰기 App, `bot-branches`가 있는 저장소(`homelab-smoke`) | `bot/` 브랜치 만들기, `bot/` 밖 브랜치 만들기 | 앞은 되고 뒤는 거절 |
| 쓰기 App, `bot-branches`가 없는 저장소 | 설치를 넓힌 직후 저장소마다 `bot/` 브랜치 만들기 | 거절 |

적용 범위는 만들지 않고도 볼 수 있다. 두 이름 모두 `creation`·`deletion`·`update`가 나와야 하고, 뒤 이름은 언제나 `writer-fence`의 ID다. 앞 이름은 `bot-branches`가 있는 저장소(`homelab`, `homelab-smoke`, 8절 6번 뒤에는 `olive-knowledge`도)에서만 `bot-branches`의 ID이고 나머지에서는 `writer-fence`의 ID다.

```bash
for b in bot%2Fcheck%2Fx check-x; do
  gh api "repos/ukyi-app/<저장소>/rules/branches/$b" --jq '[.[] | [.type, .ruleset_id]]'
done
```

**달라지는 것.** 병합된 PR의 브랜치 자동 삭제가 `deletion` 규칙에 막힐 수 있다. 첫 병합 뒤 브랜치가 남는지 보고, 남으면 관리자가 지운다. main이 아닌 브랜치로 병합하는 쌓은 PR도 `update`에 걸려 `gh pr merge`에 `--admin`이 필요할 수 있다.

## 8. 지식 저장소(`olive-knowledge`) 만들기와 규칙 적용

7절의 울타리 적용과 한자리에서 한다. **차례를 지킨다: 설치 범위 확인 → 목록 병합 → 설치 범위 다시 확인 → 저장소 만들기 → 적용 → 확인.** 저장소를 먼저 만들면 규칙 없는 main이 열린 채로 남고, 코드 쓰기 App이 "모든 저장소"(`all`)에 설치돼 있으면 저장소가 생기는 순간 그 App이 main에 쓸 수 있다.

1~5번이 끝나면 이 저장소의 브랜치는 관리자만 쓴다. `writer-fence`가 `bot/`까지 막는다. 올리브에게 `bot/`을 여는 것은 6번이고 따로 승인받는다.

**1. 병합.** 7절 1번의 대조를 먼저 끝낸다(`verify` exit 0, 코드 쓰기 App이 모두 `selected`, Renovate 화면). 그다음 지식 저장소 규칙 PR 하나를 병합한다. 7절의 울타리도 이 PR에 들어 있다.

- 성공: PR이 병합됐다. 이때부터 저장소를 만들 때까지 `plan`·`verify`가 `guard 2: private_writer_repos …`와 `guard 8: … private 저장소 집합 …`으로 exit 1인 것이 정상이다. `apply`도 plan에서 멈춰 아무것도 바꾸지 않는다.
- 멈춤: 7절 1번에서 하나라도 다르면 병합하지 않는다. 코드 쓰기 App이 하나라도 `all`일 때도 같다. 오늘 저장소를 만들 수 없으면 병합하지 않는다. 그동안 다른 `infra/github` 변경도 적용할 수 없다.

**2. 설치 범위 다시 확인.** 저장소를 만들기 **직전에** 한 번 더 본다. 병합 전에 본 뒤로 App이 새로 설치되거나 범위가 바뀌었을 수 있다. 코드 쓰기 권한이 있는 App만 나온다.

```bash
gh api --paginate orgs/ukyi-app/installations --jq '.installations[] | select(.permissions.contents == "write") | [.app_slug, .repository_selection] | @tsv'
```

- 성공: 나온 App이 모두 `selected`다. 고른 저장소만 닿으므로 새 저장소에는 닿지 않는다. org 설정의 GitHub Apps → ukyi-writer → Configure 화면에서도 `olive-knowledge`가 없는 것을 본다.
- 멈춤: 어느 App이든 하나라도 `all`이거나 조회가 실패하면 만들지 않는다. 7절 1번의 방법으로 좁히고 다시 본다.

**3. 저장소 만들기.** 관리자가 한 줄을 실행한다. `auto_init`이 README 커밋으로 main을 만든다. 빈 저장소에는 PR을 올릴 main이 없다.

```bash
gh api -X POST orgs/ukyi-app/repos -f name=olive-knowledge -F private=true -F auto_init=true -F has_wiki=false -F has_projects=false --jq '[.full_name, .visibility, .default_branch] | @tsv'
```

- 성공: `ukyi-app/olive-knowledge  private  main`
- 멈춤: 이름이 이미 있다는 422면 그 저장소가 무엇인지부터 본다. `private`이나 `main`이 아니면 적용하지 않는다(guard 2도 멈춘다).
- fine-grained PAT를 쓰면 그 토큰의 선택 저장소에 새 저장소를 더한다(2절 "새 앱").

**4. 적용.** 바로 잇는다.

```bash
tools/tf-github.sh plan; echo "plan exit $?"
tools/tf-github.sh apply; echo "apply exit $?"
```

- 성공: plan은 exit 2이고 `12 to add, 0 to change, 0 to destroy`다. 만드는 것은 `writer_fence` 열(보관되지 않은 저장소마다 하나, `olive-knowledge` 포함), `private_main["olive-knowledge"]`, `bot_main_checks`다. `bot_branches`는 없어야 하고, `exclude`에 `bot/` 패턴이 있는 `writer_fence`는 `homelab`과 `homelab-smoke` 둘뿐이다. 7절을 먼저 적용했으면 `olive-knowledge`의 `private_main`·`writer_fence` 둘뿐이다. 그사이 앱 저장소가 늘었으면 `writer_fence`가 그만큼 많다. apply는 yes를 받은 뒤 `apply 뒤 verify: … exit 0`으로 끝난다.
- 멈춤: 변경이나 삭제가 있거나 위에 없는 주소가 있으면 yes를 넣지 않는다. 도중에 실패하면 만들어진 규칙은 남는다. 원인을 고치고 `plan`부터 다시 한다(3절).

**5. 확인.**

```bash
gh api 'repos/ukyi-app/olive-knowledge/rulesets?includes_parents=false' --jq 'sort_by(.name)[] | [.name, .enforcement, .id] | @tsv'
for b in main bot%2Fcheck%2Fx check-x; do
  gh api "repos/ukyi-app/olive-knowledge/rules/branches/$b" --jq '[([.[].type] | unique | join(",")), ([.[].ruleset_id] | unique | map(tostring) | join(","))] | @tsv'
done
r=repos/ukyi-app/olive-knowledge
if sha=$(gh api "$r/commits?sha=main&per_page=100" --jq 'if length == 1 then .[0].sha else error("커밋 \(length)개") end') &&
  files=$(gh api "$r/git/trees/$sha?recursive=1" --jq '[.truncated, (.tree[] | .mode, .path)] | join(" ")') &&
  readme=$(gh api "$r/contents/README.md?ref=$sha" --jq '.content | gsub("\n"; "") | @base64d') &&
  branches=$(gh api "$r/branches?per_page=100" --jq '[.[].name] | join(" ")') &&
  tags=$(gh api "$r/tags?per_page=100" --jq length) &&
  [ "$files" = "false 100644 README.md" ] && [ "$readme" = "# olive-knowledge" ] && [ "$branches" = main ] && [ "$tags" = 0 ]
then echo "저장소는 만든 그대로"; else echo "멈춤: 만든 것과 다르거나 조회 실패"; fi
```

- 성공: `private-main`, `writer-fence` 둘만 나오고 모두 `active`다. 끝 칸이 ruleset ID다. 이어서 세 줄이 나온다. main은 `creation,deletion,non_fast_forward,pull_request,update`와 두 ID, `bot/check/x`와 `check-x`는 둘 다 `creation,deletion,update`와 `writer-fence`의 ID 하나다. 두 줄이 같아야 `bot/`도 닫힌 것이다. 마지막은 `저장소는 만든 그대로`다. main은 커밋 하나, 파일은 `README.md` 하나, 내용은 `# olive-knowledge` 한 줄이고, 다른 브랜치와 태그가 하나도 없다는 뜻이다. 커밋 수만으로는 모자라다. 규칙이 걸리기 전에는 force push로 바꾼 이력도 한 건일 수 있다.
- 멈춤: `멈춤: …`이 나오면 첫 PR을 올리지 않고 6번으로도 가지 않는다. 조회 실패면 다시 돌리고, 아니면 커밋·브랜치·태그를 누가 무엇으로 만들었는지 보기 전에는 이 저장소를 쓰지 않는다. 규칙이 하나라도 없거나 `active`가 아니거나 `bot/check/x` 줄이 비면 6번으로 가지 않는다.
- 첫 PR은 관리자가 올리고 `gh pr merge <n> --squash --admin --match-head-commit <검토한 SHA>`로 병합해 본다. 그 PR에 `.github/CODEOWNERS`를 넣는다. `private-main`의 code owner 리뷰는 이 파일이 있어야 효력이 있다. 없어도 병합은 관리자만 한다.

**6. 쓰기 App에 `bot/` 열기.** 따로 승인받는 일이다. 5번과 7절 4번이 끝난 뒤에만 한다. **차례를 지킨다: App 설치 → 목록에 더하는 PR → 적용 → 확인.** 통과 신원이 이 저장소에 설치되지 않은 App이면 GitHub이 `bot-branches` 만들기를 422로 거절하는 것으로 보인다.

1. **설치.** org 설정의 GitHub Apps → ukyi-writer → Configure 화면에서 고른 저장소에 `olive-knowledge`만 더한다. "All repositories"는 고르지 않는다. 이때는 `writer-fence`가 `bot/`까지 막아 쓰기 App이 아무 브랜치도 쓰지 못한다.
2. **PR.** `infra/github/variables.tf`의 `private_writer_installed` default를 `["olive-knowledge"]`로 바꾼다. 같은 PR에서 시험 `declared_private_writer_installed`의 기대도 바꾼다. 검토하고 병합한다.
3. **적용.** `tools/tf-github.sh plan`이 `1 to add, 1 to change, 0 to destroy`여야 한다. 만드는 것은 `bot_branches["olive-knowledge"]`, 바꾸는 것은 `writer_fence["olive-knowledge"]`(`exclude`에 `bot/` 패턴 둘)다. 다르면 yes를 넣지 않는다. 같으면 `tools/tf-github.sh apply`를 한다.
4. **확인.** 5번의 앞 두 명령(규칙 목록, 브랜치별 규칙)을 다시 돌린다. `bot-branches`, `private-main`, `writer-fence` 셋이 `active`이고, `bot/check/x`는 `bot-branches`의 ID 하나, `check-x`는 `writer-fence`의 ID 하나다. 그다음 쓰기 App으로 `bot/` 브랜치를 만들면 되고, `bot/` 밖 브랜치 만들기와 main 갱신은 거절돼야 한다. 거절되지 않으면 바로 설치에서 뺀다.

- 멈춤: apply가 `bot_branches`에서 실패하면 `writer-fence`는 바뀌지 않아 `bot/`은 닫힌 채다. 1번의 설치 화면을 다시 보고 `plan`부터 다시 한다(3절).
- 멈춤: `bot_branches`는 만들어지고 `writer_fence`에서 실패하면 두 규칙이 겹쳐 `bot/`은 여전히 닫혀 있다. 3절의 재편입이 끝난 뒤 다시 plan하면 `0 to add, 1 to change, 0 to destroy`가 맞다. 5번의 규칙 목록에 `bot-branches`가 `active`이고, 바뀌는 것이 `writer_fence["olive-knowledge"]`의 `exclude`에 `bot/` 패턴 둘이 느는 것뿐일 때만 apply한다.
- **되돌리기: `ukyi-writer` 설치에서 이 저장소를 뺀다.** 그것으로 끝이다. 남은 `bot-branches`는 그 App만 지나가게 하므로 아무도 `bot/`에 쓰지 못한다. 설치가 `all`이면 7절 3번처럼 먼저 좁힌다.
- **목록에서 이름을 빼는 것으로 되돌리지 않는다.** `bot-branches` 삭제라 래퍼가 `--allow-destroy` 없이 멈춘다. 적용하면 `bot-branches`가 먼저 지워지고 `writer-fence`가 나중에 닫혀 그사이 `bot/`에 걸린 규칙이 없다.

**7. 되돌리기.**

- 저장소를 만들기 전: 1번의 PR을 되돌린다. 7절의 울타리 선언도 함께 빠진다. GitHub에는 바뀐 것이 없다.
- 만든 뒤 적용 전: 그대로 두고 원인을 고친다. 쓰기 App은 설치돼 있지 않다.
- 적용 뒤 `private-main`이 일을 막을 때: `writer-fence`가 `active`인 것을 보고 `private-main`만 끈다. 명령은 7절 3번이고 `repo=olive-knowledge name=private-main`을 넣는다. main은 `writer-fence`가 관리자에게만 열어 둔다.
- **`writer-fence`와 `bot-branches`는 끄지 않는다.** 6번 뒤에도 같다. `writer-fence`를 끄면 `main`과 `bot/` 밖의 브랜치(6번 전에는 `bot/`도)가, `bot-branches`를 끄면 `bot/`이 규칙 없이 남아 다른 쓰기 신원이 쓸 수 있다. 켜 둔 채 HCL을 고쳐 apply한다.
- **저장소가 있는 동안에는 목록 PR을 되돌리지 않는다.** guard 8이 모든 plan을 멈춘다. 저장소 삭제는 이 절에서 다루지 않는다.
- 이 저장소에 올라간 커밋과 PR의 글은 브랜치를 지우고 PR을 닫아도 GitHub에 남는다.
