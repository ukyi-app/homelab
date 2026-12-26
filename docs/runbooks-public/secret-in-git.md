# 비밀 값이 git에 들어갔을 때

비밀번호, 토큰, 키가 커밋이나 PR에 들어간 것을 알았을 때 하는 차례다. **먼저 그 값을 못 쓰게 끊고, 기록에서 지우는 일은 그다음이다.** 기록을 먼저 지우면 그동안 이미 복사된 값이 계속 통한다.

- **공개 저장소에 push됐으면 이미 복사됐다고 본다.** 바로 지웠어도, 본 사람이 없어 보여도 1절을 한다.
- **값을 다시 적지 않는다.** 알릴 때는 자격의 이름, 저장소, 커밋, 파일과 줄만 쓴다. PR 제목, 커밋 메시지, 채팅, [approvals.md](../plans/2026-10-17-homelab-rebuild/approvals.md)에도 값을 넣지 않는다.
- **[관리자]** 표시가 있는 걸음은 관리자가 직접 한다. 에이전트는 명령을 적어 넘긴다.
- 비공개 지식 저장소(`olive-knowledge`, 만들 예정)에도 같은 차례를 쓴다. 다른 점은 그 걸음에 적었다.

## 0. 어디까지 나갔나

| 들어간 곳 | 할 일 |
|---|---|
| 내 기기의 커밋뿐, push 안 함 | 그 커밋을 다시 만들어 값을 뺀다. push한 적이 없는 것을 확인했으면 여기서 끝난다. 확신이 없으면 아래 줄로 본다 |
| 비공개 저장소에 push함 | 1절부터 한다. 읽을 수 있는 사람과 App, 복제본에는 나간 것이다 |
| 공개 저장소에 push함(닫은 PR, 지운 브랜치도 같다) | 1절부터 바로 한다 |

값이 PR 본문, 댓글, CI 로그에 있어도 같다. 끊은 뒤 3절에서 그 자리를 지운다.

## 1. 값을 끊는다 [관리자]

유출된 값은 새 값을 확인할 때까지 남겨 두지 않는다. **[rotate.md](rotate.md) 0절의 `_PREVIOUS`로 남기지 않고, 되돌릴 값으로도 쓰지 않는다.** 옛 값을 발급처에서 철회하는 것까지가 이 절이다. 새 값만 넣고 옛 값이 살아 있으면 끊은 것이 아니다.

**옛 값을 발급처에서 철회하는 일이 맨 앞이다.** 아래 절차가 새 값을 확인한 뒤에 옛 값을 폐기하라고 적었어도, 유출이면 폐기부터 한다. 새 값이 들어갈 때까지 그 자격을 쓰는 일이 멈추는 것은 감수한다.

| 값 | 절차 | 유출일 때 다른 점 |
|---|---|---|
| ESO 부트스트랩 자격 | [rotate.md](rotate.md) 1절 | 그 절의 6단계(옛 client secret 폐기)를 맨 앞에 한다. 새 값이 들어갈 때까지 비밀 동기화가 실패하지만 이미 만든 Secret과 서비스는 그대로다. 이 자격은 운영 프로젝트의 비밀을 읽는다. 모르는 로그인이 있었거나 알 수 없으면 그 안의 값도 샌 것으로 보고 이 표대로 바꾼다 |
| Argo CD 비밀번호 | 2절 | |
| GitHub App 키(병합, 배포), Infisical의 GitHub PAT | 3절, 3a절, 3b절 | |
| 앱 DB, Valkey 비밀번호 | 3c절, 3d절 | |
| 봇 작업자의 모델 자격 | 3e절 | 새 일을 먼저 멈춘다(그 절의 유출 줄) |
| Cloudflare Tunnel 토큰 | 3g절 | 바로 바꾸고, 이미 붙은 연결도 끊는다 |
| R2 백업 키 | 3h절 | 옛 토큰을 먼저 철회한다. 새 키가 들어갈 때까지 백업과 WAL 보관이 멈춘다 |
| 올리브 내부 인증서와 서명 키 | 3i절 "그때까지 키가 새면" | 정지부터 한다. 정지는 묻지 않고 한다 |
| 올리브 모델 토큰 | [olive-prod.md](olive-prod.md) 4절 6번 | 정지한 뒤 철회한다 |

- **표에 없거나 [rotate.md](rotate.md) 4절에 있는 값은 적어 둔 절차가 없다.** 발급처에서 옛 값을 철회하고, 새 값은 rotate.md 0절의 순서로 넣는다. 한 일을 rotate.md의 새 절로 남긴다.
- **함정: 복구 자산에 든 값이면 사본도 함께 바꾼다**([recovery-assets.md](recovery-assets.md)). 빠뜨리면 복구할 때 철회된 값을 쓴다.
- **바꿀 수 없는 값**(개인 이메일, 내부 주소와 이름)은 끊을 방법이 없다. 2절로 간다.
- 발급처에 사용 기록이 있으면 들어간 때부터 끊은 때까지 모르는 사용이 있었는지 본다. 기록이 없으면 "없었다"가 아니라 "모른다"로 적는다.

## 2. 더 퍼지지 않게 멈추고 지금 파일에서 뺀다

1. 그 브랜치의 PR은 병합하지 않는다. 지식 저장소면 올리브가 후보를 올리는 일도 멈춘다.
2. 값이 main에 있으면 빼는 PR을 올린다. 값 자리에는 Infisical 키 이름만 남긴다. 바꾸기 전 줄이 diff에 다시 보이므로 1절을 끝낸 뒤에 올린다.
3. 같은 값이 다른 파일에도 있는지 본다. **함정: CI와 pre-commit의 gitleaks는 히스토리를 보지 않는다.** 기록까지 보려면 새로 받은 복제본에서 아래를 돈다. 첫 줄이 없으면 닫은 PR을 보지 못한다. 값은 가려져 나온다.

   ```bash
   git fetch origin '+refs/pull/*/head:refs/pull/*/head'
   gitleaks git --redact --verbose --ignore-gitleaks-allow --config .gitleaks.toml --log-opts=--all .
   ```

## 3. 기록에서 지울지 정한다 [관리자]

**끊은 값이면 공개 저장소의 기록은 그대로 두는 것이 기본이다.** GitHub도 철회한 자격에는 히스토리를 다시 쓸 필요가 대개 없다고 안내한다([민감 정보 제거](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)). 다시 쓰면 그 뒤의 커밋 해시가 모두 바뀌고, 열린 PR과 버전 태그와 문서에 적힌 해시가 어긋난다. 그래도 복사된 것은 거두지 못한다.

- **지우는 경우:** 바꿀 수 없는 값일 때, 또는 지식 저장소일 때(모델이 읽는 저장소다. 커밋 해시로 고정해 읽는 곳이 있으면 새 해시로 함께 바꾼다). 관리자가 정하고 approvals.md에 남긴다.
- **PR 본문과 댓글:** 글을 고친 뒤 "edited" 메뉴에서 그 수정 기록도 지운다. 고치기만 하면 옛 글이 수정 기록에 남는다.
- **CI 로그:** 그 실행의 로그를 지운다.

## 4. 히스토리를 다시 쓴다 [관리자]

**되돌릴 수 없다.** 다른 작업이 push하면 옛 기록이 돌아오므로, 열린 PR을 먼저 병합하거나 닫고 봇과 다른 세션의 쓰기를 멈춘다. `git-filter-repo` 2.47 이상이 든다. 이 저장소의 도구 목록에는 없다.

```bash
git clone --mirror https://github.com/ukyi-app/<저장소>.git scrub && cd scrub
git rev-parse 'HEAD^{tree}'                                            # 적어 둔다
git-filter-repo --sensitive-data-removal --invert-paths --path <파일>   # 파일째 지울 때
git-filter-repo --sensitive-data-removal --replace-text <규칙 파일>     # 글자만 지울 때. 위와 둘 중 하나
git rev-parse 'HEAD^{tree}'                                            # 앞과 같아야 한다
{ git log --all --format=%B; git for-each-ref --format='%(contents)' refs/tags; } | grep -cE '<값의 꼴>'   # 메시지에 남은 수. 0이어야 한다
grep '^refs/pull/.*/head$' filter-repo/changed-refs                     # 닿은 PR 목록(없으면 1로 끝난다)
```

- **함정: `--mirror` 없이 복제하면 닿은 PR 목록이 비어 나온다**(2.47.0에서 확인). PR이 없다는 뜻이 아니다.
- **함정: 두 명령 모두 커밋과 태그의 메시지는 고치지 않는다**(2.47.0에서 확인). 나무 비교로도 드러나지 않는다. 위의 수가 0이 아니면 새 복제본에서 같은 명령에 `--replace-message <규칙 파일>`을 더해 다시 한다.
- **나무가 달라졌으면 push하지 않는다.** 지금 파일까지 바뀐 것이다. 2절의 PR이 병합됐는지, 고른 경로가 맞는지 본다.
- **규칙 파일에 값을 그대로 적지 않는다.** `regex:<값의 꼴>==>REMOVED`처럼 꼴로 적는다.
- 출력의 "First Changed Commit"과 PR 수를 적어 둔다. 5절에서 쓴다.

올리는 동안만 막는 규칙을 끈다. **끄기 전에 임시 규칙 둘을 먼저 켠다.** 그냥 끄면 쓰기 권한이 있는 App이 그 사이에 main이나 태그를 옮길 수 있고, Argo CD는 main을 그대로 적용한다. 임시 규칙은 모든 브랜치와 태그를 저장소 관리자만 바꾸게 한다.

```bash
for target in branch tag; do
  jq -n --arg t "$target" '{name: "scrub-\($t)", target: $t, enforcement: "active",
      bypass_actors: [{actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always"}],
      conditions: {ref_name: {include: ["~ALL"], exclude: []}},
      rules: [{type: "creation"}, {type: "update"}, {type: "deletion"}, {type: "non_fast_forward"}]}' \
    | gh api -X POST repos/ukyi-app/<저장소>/rulesets --input - --jq '"\(.name) \(.id) \(.enforcement)"'
done
```

1. 두 줄 모두 `active`인지 본다. 하나라도 아니면 아래로 가지 않는다. 이 명령은 아직 실제로 해 보지 않았다.
2. 막는 규칙을 끈다. `homelab`이면 `main-checks`, `main-review`, `release-tags-lock`이고, 끄는 명령은 [github.md](github.md) 5절이다. 그 절은 `main-interim`을 먼저 켜라고 하지만 **여기서는 켜지 않는다.** 그 규칙은 관리자의 강제 push도 막는다.
3. 올린다.

   ```bash
   git push --force --mirror origin
   ```

4. **바로 2의 규칙을 `active`로 되돌리고, 그다음에 임시 규칙 둘을 지운다**(`gh api -X DELETE repos/ukyi-app/<저장소>/rulesets/<위에서 나온 id>`). 차례를 바꾸면 그 사이가 열린다. `tools/tf-github.sh verify`가 0인지 본다. 임시 규칙이 남아 있으면 0이 아니다.

`refs/pull/` 아래의 거절은 정상이다. 그 밖의 거절은 켜져 있는 규칙 때문이다. 끝나면 Argo CD가 새 main을 읽고 Synced인지 본다.

## 5. 남은 사본을 지우고 확인한다

1. **GitHub에 남은 것 [관리자]:** 옛 커밋은 해시를 아는 사람에게 계속 보이고, 닫은 PR의 `refs/pull/<번호>/head`에도 남는다. GitHub Support에 저장소, PR 수, First Changed Commit을 적어 요청한다. 값은 적지 않는다. **Support는 자격을 바꿔 위험을 없앨 수 있는 경우에는 지워 주지 않는다.** 포크는 Support가 아니라 그 주인에게 부탁해야 한다.
2. **복제본:** 이 저장소를 받아 둔 곳(다른 기기, worktree, 에이전트의 작업 폴더)은 지우고 새로 받는다. `git pull`로 맞추지 않는다. 옛 기록이 다시 올라간다.
3. **지식 저장소:** 값이 대화에서 왔으면 git 밖에도 있다. Discord의 글은 관리자가 지운다. 올리브의 원문과 메모는 지운 것을 확인하기 전까지 보관 기한만큼 남아 있다고 본다.
4. **확인:** 새로 받은 복제본에서 2절의 gitleaks를 다시 돌린다. gitleaks가 모르는 꼴이면 파일은 `git log --all --oneline -- <파일>`이 비었는지로 본다.
5. **기록:** 자격의 이름, 들어간 때와 끊은 때, 지웠는지, 남은 사본을 approvals.md에 적는다. 막지 못한 까닭이 gitleaks 규칙이면 `.gitleaks.toml`에 규칙을 더하는 PR을 낸다.
