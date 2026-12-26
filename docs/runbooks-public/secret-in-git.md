# 비밀 값이 git에 들어갔을 때

커밋이나 PR에 비밀이 들어간 것을 알았을 때 하는 차례다. **먼저 그 값을 못 쓰게 끊는다. 기록에서 지우는 일은 그다음이다.** 기록을 먼저 지우면 그동안 이미 복사된 값이 계속 통한다.

## 0. 갈림길

| 지금 상황 | 할 일 |
|---|---|
| **바꿀 수 있는 값**(비밀번호, 토큰, 키)을 push했다 | **1절에서 바로 끊는다.** 비공개 저장소, 닫은 PR, 지운 브랜치, PR 본문과 댓글, CI 로그도 같다 |
| **바꿀 수 없는 값**(개인 이메일, 내부 주소와 이름)을 push했다 | **멈춘다. 지우는 PR도 올리지 않는다.** 지운 줄이 diff에 그대로 나와 한 번 더 공개된다. 3절에서 관리자가 정한다 |
| 내 기기의 커밋뿐이고 push한 적이 없다 | 그 커밋을 다시 만들어 값을 빼면 끝난다. 확신이 없으면 위 두 줄로 본다 |

- **공개 저장소에 push됐으면 이미 복사됐다고 본다.** 바로 지웠어도, 본 사람이 없어 보여도 같다.
- **값을 다시 적지 않는다.** PR 제목, 커밋 메시지, 채팅, [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에는 자격의 이름, 저장소, 커밋, 파일과 줄만 쓴다. 바꿀 수 없는 값이면 공개된 글에 위치도 적지 않는다.
- **[관리자]** 표시가 있는 걸음은 관리자가 직접 한다. 에이전트는 명령을 적어 넘긴다. 비공개 지식 저장소(`olive-knowledge`, 만들 예정)에도 같은 차례를 쓴다. 다른 점은 그 걸음에 적었다.

## 1. 값을 끊는다 [관리자]

유출된 값은 새 값을 확인할 때까지 남겨 두지 않는다. **[rotate.md](rotate.md) 0절의 `_PREVIOUS`로 남기지 않고, 되돌릴 값으로도 쓰지 않는다.** 옛 값을 발급처에서 철회하는 것까지가 이 절이다. 새 값만 넣고 옛 값이 살아 있으면 끊은 것이 아니다.

**옛 값을 발급처에서 철회하는 일이 맨 앞이다.** 아래 절차가 새 값을 확인한 뒤에 옛 값을 폐기하라고 적었어도, 유출이면 폐기부터 한다. 새 값이 들어갈 때까지 그 자격을 쓰는 일이 멈추는 것은 감수한다.

| 값 | 절차 | 유출일 때 다른 점 |
|---|---|---|
| ESO 부트스트랩 자격 | [rotate.md](rotate.md) 1절 | 그 절의 6단계(옛 client secret 폐기)를 맨 앞에 한다. 새 값이 들어갈 때까지 비밀 동기화가 실패하지만 이미 만든 Secret과 서비스는 그대로다. 이 자격은 운영 프로젝트의 비밀을 읽는다. 모르는 로그인이 있었거나 알 수 없으면 그 안의 값도 샌 것으로 보고 이 표대로 바꾼다 |
| Argo CD 비밀번호, Infisical의 GitHub PAT, 앱 DB와 Valkey 비밀번호 | 차례로 2절, 3b절, 3c절과 3d절 | |
| GitHub App 키(병합, 배포. 다른 App도 첫 걸음은 같다) | 3절, 3a절 | **App의 설치를 먼저 제거하고, 그다음 옛 키를 지운다.** 그 키로 이미 받은 설치 토큰은 키를 지워도 최대 1시간 살아 있을 수 있고, 병합 App의 토큰은 리뷰 없이 main에 병합할 수 있다. 설치를 제거하면 그 토큰이 모두 무효가 된다([GitHub 문서](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/github-credential-types)). 조직 Settings → GitHub Apps → 그 App의 Configure에서 고른 저장소를 적어 둔 뒤 제거한다. 같은 화면의 Suspend로 대신하지 않는다. 문서가 발급된 토큰까지 막힌다고 적지 않았다. 새 키를 넣은 뒤 적어 둔 저장소로만 다시 설치하고 그 절의 확인을 한다. 그때까지 자동 병합이나 배포 PR이 멈춘다. 값이 들어간 때부터 그 App이 한 병합과 push를 저장소 기록에서 본다 |
| 봇 작업자의 모델 자격 | 3e절 | 새 일을 먼저 멈춘다(그 절의 유출 줄) |
| Cloudflare Tunnel 토큰 | 3g절 | 바로 바꾸고, 이미 붙은 연결도 끊는다 |
| R2 백업 키 | 3h절 | 옛 토큰을 먼저 철회한다. 새 키가 들어갈 때까지 백업과 WAL 보관이 멈춘다 |
| 올리브 내부 인증서와 서명 키 | 3i절 "그때까지 키가 새면" | 정지부터 한다. 정지는 묻지 않고 한다 |
| 올리브 모델 토큰 | [olive-prod.md](olive-prod.md) 4절 6번 | 정지한 뒤 철회한다 |

- **표에 없거나 [rotate.md](rotate.md) 4절에 있는 값은 적어 둔 절차가 없다.** 발급처에서 옛 값을 철회하고, 새 값은 rotate.md 0절의 순서로 넣는다. 한 일을 rotate.md의 새 절로 남긴다.
- **함정: 복구 자산에 든 값이면 사본도 함께 바꾼다**([recovery-assets.md](recovery-assets.md)). 빠뜨리면 복구할 때 철회된 값을 쓴다.
- 발급처에 사용 기록이 있으면 들어간 때부터 끊은 때까지 모르는 사용이 있었는지 본다. 기록이 없으면 "없었다"가 아니라 "모른다"로 적는다.

## 2. 끊은 값을 지금 파일에서 뺀다

1. 그 브랜치의 PR은 병합하지 않는다(바꿀 수 없는 값도 같다). 지식 저장소면 올리브가 후보를 올리는 일도 멈춘다.
2. 값이 main에 있으면 1절을 끝낸 뒤에 빼는 PR을 올린다. 값 자리에는 Infisical 키 이름만 남긴다.
3. 같은 값이 다른 파일에도 있는지 본다. **함정: CI와 pre-commit의 gitleaks는 히스토리를 보지 않는다.** 기록까지 보려면 새로 받은 복제본에서 `git fetch origin '+refs/pull/*/head:refs/pull/*/head'`로 닫은 PR까지 받고, `gitleaks git --redact --verbose --ignore-gitleaks-allow --config .gitleaks.toml --log-opts=--all .`를 돌린다. 값은 가려져 나온다.

## 3. 기록에서 지울지 정한다 [관리자]

**끊은 값이면 공개 저장소의 기록은 그대로 두는 것이 기본이다.** GitHub도 철회한 자격에는 히스토리를 다시 쓸 필요가 대개 없다고 안내한다([민감 정보 제거](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)). 다시 쓰면 그 뒤의 커밋 해시가 모두 바뀌어 열린 PR, 버전 태그, 문서에 적힌 해시가 어긋난다. 그래도 복사된 것은 거두지 못한다.

- **바꿀 수 없는 값:** 그대로 두거나, 예외로 4절을 승인한다. 그대로 두면 그 줄을 고치는 PR도 올리지 않는다. approvals.md에는 결정만 남긴다. **그 PR도 올리기 전에 전체 diff를 본다:** 고치지 않은 앞뒤 세 줄이 함께 나오므로, 거기에 원문이 보이면 올리지 않고 관리자에게 비공개로 남긴다.
- **지식 저장소:** 모델이 읽는 저장소라 끊은 값도 4절로 지운다. 커밋 해시로 고정해 읽는 곳이 있으면 새 해시로 함께 바꾼다.
- **PR 본문, 댓글, CI 로그:** 글은 고친 뒤 "edited" 메뉴에서 수정 기록도 지운다. 고치기만 하면 옛 글이 거기 남는다. CI는 그 실행의 로그를 지운다.

## 4. 히스토리를 다시 쓴다 [관리자, 예외 승인을 받은 때만]

**되돌릴 수 없다.** 열린 PR을 먼저 병합하거나 닫고 봇과 다른 세션의 쓰기를 멈춘다. `git-filter-repo` 2.47 이상이 든다(이 저장소의 도구 목록에는 없다). 빈 폴더에서 bash를 열어 5절까지 그 셸을 쓴다. 먼저 `pattern.txt`에 `regex:<값의 꼴>==>REMOVED` 한 줄을 적는다. **값을 그대로 적지 않는다.** 꼴에는 영문자, 숫자, `_`, `-`, `\.`와 `[0-9]{4}`처럼 글자 묶음에 정확한 수를 붙인 것만 쓴다. `^`, `$`, `|`, `.`, `[^…]`를 쓰면 줄이나 파일의 끝에서 세는 명령과 지우는 도구의 결과가 갈릴 수 있다.

```bash
url=https://github.com/ukyi-app/<저장소>.git
export P="$(sed -n 's/^regex:\(.*\)==>REMOVED$/\1/p' pattern.txt)"
ok='^([A-Za-z0-9_-]|\\\.|\[[A-Za-z0-9_-]+\]\{[0-9]+\})+$'; [[ $P =~ $ok ]] && echo "꼴 맞음" || echo "꼴이 규칙 밖: 멈춘다"
scan() { git -C "$1" cat-file --batch-all-objects --batch | python3 -c 'import os, re, sys; d = sys.stdin.buffer.read(); m = [x.group() for x in re.finditer(os.environb[b"P"], d)]; print(f"값 {len(m)}곳, 서로 다른 값 {len(set(m))}가지, 읽은 {len(d)}바이트")'; }
paths() { git -C scrub log "$@" -m --text --no-renames --format= --name-only -G"$P" | sort -u; }
refs() { git -C scrub for-each-ref --format='%(objectname)%09%(refname)' refs/heads refs/tags | sort; }
live() { git ls-remote --heads --tags --refs "$url" | sort; }
git clone --mirror "$url" scrub && refs > before.txt   # --mirror가 없으면 닿은 PR을 세지 못한다
scan scrub; echo "-- 값이 든 메시지"; git -C scrub log --all --format=%B%n%an%n%ae | grep -acE "$P"; echo "-- 모든 기록"; paths --all; echo "-- 브랜치와 태그"; paths --branches --tags
echo "-- 막힌 브랜치"; grep -E 'refs/heads/(deploy/|bot/|(app-chart|data-chart|app-build)-v)' before.txt; echo "-- 바뀐 ref"; diff before.txt <(live)
```

**하나라도 걸리면 시작하지 않고 관리자와 방법을 정한다.** 아래 명령은 걸리지 않는 경우만 다룬다.

| 멈추는 조건 | 보는 법 |
|---|---|
| 여러 줄에 걸친 값이거나(PEM 키 따위) 꼴이 값을 찾지 못한다 | 여러 줄인지는 직접 본다. `paths`는 한 줄씩 찾아 나머지를 놓친다. 못 찾으면 `scan`의 앞 수가 0이다 |
| 값이 든 파일이 여럿이거나 이름이 바뀌었다 | "모든 기록"이 두 줄 이상이다. 옛 이름도 한 줄로 나온다. 비어 있으면 메시지, 파일 이름, 작성자에만 있는 것이다 |
| 꼴이 다른 글자도 잡는다 | "꼴이 규칙 밖"이 나오거나 `scan`의 "서로 다른 값"이 1가지가 아니다. `scan`은 지우는 도구와 같은 규칙(Python 정규식, 줄이 아니라 전체)으로 센다. 그대로 돌리면 멀쩡한 기록까지 `REMOVED`로 바뀌고 되돌릴 근거도 사라진다. 꼴을 좁혀 다시 센다 |
| 커밋 메시지나 작성자에 값이 있다 | "값이 든 메시지"가 0이 아니다. 아래 명령은 파일만 고친다. 메시지까지 고치면 정상 글이 바뀌어도 트리 대조가 잡지 못한다 |
| PR에만 있다 | "모든 기록"에는 있고 "브랜치와 태그"에는 없다. 다시 써도 지워지지 않으니 5절 1번을 한다 |
| 관리자도 못 바꾸는 브랜치가 있다 | "막힌 브랜치"에 나온다. 규칙은 `infra/github/rulesets.tf`에 있다 |
| 복제한 뒤 ref가 바뀌었다 | "바뀐 ref"에 나온다. 올리기 직전에 다시 본다 |

**다시 쓴 끝이 기대한 트리와 같은지 견준다.** `git clone --no-local scrub want`로 받은 `want`에서 값 글자만 `REMOVED`로 고친다. main에 값이 없으면 고치지 않는다. push하면 Argo CD가 이 트리를 그대로 적용하므로, 그 값을 쓰는 설정이면 빼도 되는지 먼저 정한다.

```bash
git -C want add -u && git -C want diff --cached --stat && tree=$(git -C want write-tree)
(cd scrub && git-filter-repo --sensitive-data-removal --replace-text ../pattern.txt)
[ "$(git -C scrub rev-parse 'HEAD^{tree}')" = "$tree" ] && echo "트리 같음" || echo "트리 다름: 멈춘다"
scan scrub; echo "-- 닿은 PR 수"; grep -c '^refs/pull/.*/head$' scrub/filter-repo/changed-refs
```

**트리가 다르거나 `scan`의 앞 수가 0이 아니면 push하지 않고 관리자와 정한다.** `scan`은 파일, 메시지, 파일 이름, 작성자를 전체 기록에서 보고 값은 출력하지 않는다(압축 파일 안은 못 본다). 이진 파일, 메시지, 파일 이름, 작성자에 든 값은 이 명령이 바꾸지 못한다. 출력의 "First Changed Commit"과 PR 수는 5절에서 쓴다.

올리는 동안만 막는 규칙을 끈다. **끄기 전에 임시 규칙 둘을 먼저 켠다.** 그냥 끄면 쓰기 권한이 있는 App이 그 사이에 main이나 태그를 옮길 수 있고, Argo CD는 main을 그대로 적용한다. 임시 규칙은 모든 브랜치와 태그를 저장소 관리자만 바꾸게 한다.

```bash
rules() { gh api repos/ukyi-app/<저장소>/rulesets --jq '.[] | "\(.name) \(.id) \(.enforcement)"' | sort; }; rules | tee rules.before
for target in branch tag; do
  jq -n --arg t "$target" '{name: "scrub-\($t)", target: $t, enforcement: "active",
      bypass_actors: [{actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always"}], conditions: {ref_name: {include: ["~ALL"], exclude: []}},
      rules: [{type: "creation"}, {type: "update"}, {type: "deletion"}, {type: "non_fast_forward"}]}' | gh api -X POST repos/ukyi-app/<저장소>/rulesets --input - > /dev/null
done
rules; diff before.txt <(live)
```

1. `rules.before`에 원래 규칙이 있고, 임시 규칙 둘이 모두 `active`이고, 마지막 `diff`가 비었는지 본다. 하나라도 아니면 임시 규칙을 지우고 멈춘다. 이 명령은 아직 실제로 해 보지 않았다.
2. 막는 규칙을 끈다. `homelab`이면 `main-checks`, `main-review`, `release-tags-lock`이고, 끄는 명령은 [github.md](github.md) 5절이다. 그 절은 `main-interim`을 먼저 켜라고 하지만 **여기서는 켜지 않는다.** 그 규칙은 관리자의 강제 push도 막는다.
3. `git -C scrub push --force --mirror origin`으로 올린다. `refs/pull/` 아래의 거절은 정상이다. `diff <(refs) <(live)`가 비어야 다 올라간 것이다.
4. **push가 실패했어도 바로 2의 규칙을 `active`로 되돌린다.** `diff rules.before <(rules)`에 임시 규칙 둘만 나오면 그때 그 둘을 지운다(`gh api -X DELETE repos/ukyi-app/<저장소>/rulesets/<id>`). 차례를 바꾸면 그 사이가 열린다.
5. `homelab`이면 homelab 작업 사본의 루트로 옮겨 `tools/tf-github.sh verify`가 0인지 본다(`scrub` 안에서는 돌지 않는다). Argo CD가 새 main을 읽고 Synced인지도 본다.

## 5. 남은 사본을 지우고 확인한다

1. **GitHub에 남은 것 [관리자]:** 옛 커밋은 해시를 아는 사람에게 계속 보이고, 닫은 PR의 `refs/pull/<번호>/head`에도 남는다. GitHub Support에 저장소, PR 수, First Changed Commit을 적어 요청한다. 값은 적지 않는다. **Support는 자격을 바꿔 위험을 없앨 수 있는 경우에는 지워 주지 않는다.** 포크는 Support가 아니라 그 주인에게 부탁해야 한다.
2. **복제본:** 이 저장소를 받아 둔 곳(다른 기기, worktree, 에이전트의 작업 폴더, 4절의 `want`)은 지우고 새로 받는다. `git pull`로 맞추지 않는다. 옛 기록이 다시 올라간다.
3. **지식 저장소:** 값이 대화에서 왔으면 git 밖에도 있다. Discord의 글은 관리자가 지운다. 올리브의 원문과 메모는 지운 것을 확인하기 전까지 보관 기한만큼 남아 있다고 본다.
4. **확인:** 4절을 했으면 `git clone "$url" check && scan check`의 앞 수가 0인지 본다. Support가 끝냈다고 하면 `git clone --mirror "$url" check-all && scan check-all`로 닫은 PR까지 본다. "읽은" 수가 0이면 명령이 실패한 것이다.
5. **기록:** 들어간 때와 끊은 때, 지웠는지, 남은 사본을 approvals.md에 적는다. 막지 못한 까닭이 gitleaks 규칙이면 `.gitleaks.toml`에 규칙을 더하는 PR을 낸다.
