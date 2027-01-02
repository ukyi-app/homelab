#!/usr/bin/env bash
# app-build.yaml 시험(bun run ci의 한 단계). 사본을 두지 않고 단계를 워크플로에서 그대로 꺼내 돌려, 워크플로를 고치면 시험도 그 코드를 돈다.
# - deploy-pr의 "배포 PR(deploy/<앱>)" 블록: 가짜 gh·git으로 돌린다.
# - test의 "빌드 입력 확인" 블록: 입력마다 돌려 받을 값과 거절할 값을 본다. 입력 기본값도 본다.
# - push의 "빌드·push" 단계: with의 표현식을 풀어 빌드 액션이 받는 값을 본다.
# 가짜 gh는 진짜 gh처럼 실패 때 응답 본문을 stdout에, "gh: ... (HTTP <코드>)"를 stderr에 내고 exit 1이다(gh 2.102.0 실측).
# 실제 GitHub·토큰은 쓰지 않는다.
set -euo pipefail
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
wf="$here/../.github/workflows/app-build.yaml"
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

# ci와 같은 bun 내장 YAML 파서로 꺼낸다.
bun -e 'const w = Bun.YAML.parse(await Bun.file(process.argv[1]).text());
const s = (w.jobs?.["deploy-pr"]?.steps ?? []).filter((x) => x.name === "배포 PR(deploy/<앱>)");
if (s.length === 1 && typeof s[0].run === "string") process.stdout.write(s[0].run);' "$wf" >"$t/step.sh"
[[ -s $t/step.sh ]] || { echo "app-build.test.sh: 배포 PR 단계를 찾지 못했다" >&2; exit 1; }

old_rev=1111111111111111111111111111111111111111
new_rev=2222222222222222222222222222222222222222
branch_sha=3333333333333333333333333333333333333333
newer_rev=5555555555555555555555555555555555555555
other_sha=6666666666666666666666666666666666666666
digest=sha256:4444444444444444444444444444444444444444444444444444444444444444

mkdir -p "$t/bin"
# 시험 값(쉼표로 이은 순서, 호출마다 하나씩 쓰고 다 쓰면 마지막 값):
#   STUB_REF  배포 브랜치 ref 응답. 404 | 200(branch_sha, 브랜치 image.yaml은 old_rev) | 200b(other_sha, 브랜치에 더 새 newer_rev) | 500
#   STUB_PUSH push 결과. ok | reject(lease가 낡아 거부, 진짜 git처럼 exit 1)
#   STUB_OPEN_PR 열린 deploy/probe PR 번호. 비우면 없음
# 호출은 $t/calls, push 인수는 $t/pushes에 남는다.
cat >"$t/bin/gh" <<EOF
#!/usr/bin/env bash
t=$t old_rev=$old_rev branch_sha=$branch_sha newer_rev=$newer_rev other_sha=$other_sha
EOF
cat >>"$t/bin/gh" <<'EOF'
echo "gh $*" >>"$t/calls"
fail() { printf '{"message":"%s","status":"%s"}' "$2" "$1"; echo "gh: $2 (HTTP $1)" >&2; exit 1; }
image() { printf 'repository: ghcr.io/ukyi-app/probe\ndigest: sha256:%064d\nrevision: %s\nhold: false\n' 0 "$1"; }
pick() {
  local n seq
  n=$(cat "$t/n-$1" 2>/dev/null || echo 0)
  echo $((n + 1)) >"$t/n-$1"
  IFS=, read -ra seq <<<"$2"
  echo "${seq[$n]:-${seq[-1]}}"
}
path=""
for a in "$@"; do [[ $a == repos/* || $a == /users/* ]] && path=$a; done
case $path in
  "repos/ukyi-app/homelab/contents/apps/probe/image.yaml?ref=main") image "$old_rev" ;;
  "repos/ukyi-app/homelab/contents/apps/probe/image.yaml?ref=deploy/probe")
    if [[ $(cat "$t/branch") == 200b ]]; then image "$newer_rev"; else image "$old_rev"; fi ;;
  "repos/ukyi-app/probe/compare/${newer_rev}..."*) echo behind ;;
  repos/ukyi-app/probe/compare/*) echo ahead ;;
  "/users/ukyi-deploy%5Bbot%5D") echo 345583640 ;;
  repos/ukyi-app/homelab/git/ref/heads/deploy/probe)
    r=$(pick ref "$STUB_REF")
    echo "$r" >"$t/branch"
    case $r in
      404) fail 404 "Not Found" ;;
      200) echo "$branch_sha" ;;
      200b) echo "$other_sha" ;;
      500) fail 500 "Server Error" ;;
    esac ;;
  "repos/ukyi-app/homelab/pulls?head=ukyi-app:deploy/probe&state=open") [[ -z $STUB_OPEN_PR ]] || echo "$STUB_OPEN_PR" ;;
  "repos/ukyi-app/homelab/pulls/${STUB_OPEN_PR:-none}") ;;
  repos/ukyi-app/homelab/pulls) echo 7 ;;
  *) echo "gh stub: 모르는 호출 $*" >&2; exit 2 ;;
esac
EOF
# 가짜 git: 네트워크 없이 init·add·commit은 진짜 git으로 하고 fetch·checkout은 건너뛴다. push는 인수를 남기고,
# lease 기대값이 빈 값이나 40자 SHA가 아니면 진짜 git처럼 128로 끝난다("cannot parse expected object name").
real_git=$(command -v git)
cat >"$t/bin/git" <<EOF
#!/usr/bin/env bash
t=$t real=$real_git
EOF
cat >>"$t/bin/git" <<'EOF'
args=("$@")
[[ ${args[0]} == -C ]] && sub=${args[2]} || sub=${args[0]}
case $sub in
  fetch) exit 0 ;;
  checkout) exit 0 ;;
  push)
    echo "git $*" >>"$t/pushes"
    for a in "$@"; do
      if [[ $a == --force-with-lease=* ]]; then
        want=${a#*=}; want=${want#*:}
        [[ -z $want || $want =~ ^[0-9a-f]{40}$ ]] || { echo "error: cannot parse expected object name '$want'" >&2; exit 128; }
      fi
    done
    n=$(cat "$t/n-push" 2>/dev/null || echo 0)
    echo $((n + 1)) >"$t/n-push"
    IFS=, read -ra seq <<<"$STUB_PUSH"
    if [[ ${seq[$n]:-ok} == reject ]]; then echo " ! [rejected] HEAD -> deploy/probe (stale info)" >&2; exit 1; fi
    exit 0 ;;
  *) exec "$real" "$@" ;;
esac
EOF
chmod +x "$t/bin/gh" "$t/bin/git"

pass=0 failn=0
# run_case 이름 STUB_REF STUB_PUSH STUB_OPEN_PR 기대rc 기대lease 기대PR
#   기대lease: push마다의 lease 기대값을 쉼표로 이은 것. none은 push 없음, 빈 lease는 빈 칸
#   기대PR: create(새 PR) | patch(열린 PR 갱신) | none
run_case() {
  local name=$1 ref=$2 push=$3 open=$4 want_rc=$5 want_leases=$6 want_pr=$7
  rm -f "$t"/n-*
  : >"$t/calls"; : >"$t/pushes"; : >"$t/summary"; : >"$t/branch"
  local rc=0
  env -i PATH="$t/bin:$PATH" HOME="$t" STUB_REF="$ref" STUB_PUSH="$push" STUB_OPEN_PR="$open" \
    APP=probe DIGEST="$digest" HOMELAB_TOKEN=stub-homelab APP_REPO_TOKEN=stub-app NEW_REV="$new_rev" \
    APP_SLUG=ukyi-deploy GITHUB_STEP_SUMMARY="$t/summary" GITHUB_REPOSITORY=ukyi-app/probe \
    GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=1 \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    bash -e "$t/step.sh" >"$t/out" 2>&1 || rc=$?
  local leases pr=none
  leases=$(sed -nE 's/.*--force-with-lease=refs\/heads\/deploy\/probe:([^ ]*).*/\1/p' "$t/pushes" | paste -sd, -)
  [[ -s $t/pushes ]] || leases=none
  if grep -q -- "-X PATCH repos/ukyi-app/homelab/pulls/" "$t/calls"; then pr="patch"; fi
  if grep -q "^gh api repos/ukyi-app/homelab/pulls -f " "$t/calls"; then
    if [[ $pr == none ]]; then pr="create"; else pr="both"; fi
  fi
  if [[ $rc == "$want_rc" && $leases == "$want_leases" && $pr == "$want_pr" ]]; then
    pass=$((pass + 1)); echo "ok   $name"
  else
    failn=$((failn + 1)); echo "FAIL $name (rc $rc/$want_rc, lease [$leases]/[$want_leases], PR $pr/$want_pr)"; sed 's/^/     /' "$t/out"
  fi
}

# 1. 앱의 첫 배포 PR: 브랜치가 없다(404). lease는 빈 값("없어야 한다")이고 PR을 만든다. 404 JSON을 lease로 쓰면 git 파싱 오류로 끝난다.
run_case "브랜치 없음(404) → 빈 lease로 push, PR 생성" 404 ok "" 0 "" create
# 2. 열린 배포 PR이 있다(200). 그 SHA가 lease고, 새 PR 대신 열린 PR의 제목·본문을 고친다.
run_case "브랜치·열린 PR 있음(200) → 그 SHA로 push, PR 갱신" 200 ok 9 0 "$branch_sha" patch
# 3. 404가 아닌 실패는 push 없이 멈춘다(실패 본문을 lease로 쓰지 않는다).
run_case "ref 조회 500 → push 없이 실패" 500 ok "" 1 none none
# 4. 경합: 읽은 뒤 다른 빌드가 브랜치를 만들어 첫 push가 거부된다. 다시 읽은 SHA로 두 번째 push, 그 빌드의 열린 PR을 갱신한다.
run_case "경합 404→200 → 새 SHA로 재시도, PR 갱신" 404,200 reject,ok 9 0 ",$branch_sha" patch
# 5. 경합 뒤 브랜치에 더 새 revision이 있으면(늦게 끝난 빌드) 다시 push하지 않고 끝난다.
run_case "경합 뒤 브랜치가 더 새 revision → 멈춤" 404,200b reject "" 0 "" none
# 6. 두 번 모두 거부되면 실패로 끝난다(PR을 만들거나 고치지 않는다).
run_case "두 번 거부 → 경합 실패" 200,200 reject,reject "" 1 "$branch_sha,$branch_sha" none
# 7. 재시도의 ref 조회가 404 아닌 실패면 두 번째 push 없이 멈춘다.
run_case "경합 뒤 ref 조회 500 → 멈춤" 404,500 reject "" 1 "" none

# 입력 기본값은 입력을 주지 않는 기존 앱 저장소의 계약이다: 이미지 ghcr.io/ukyi-app/<앱>, 저장소 뿌리의 Dockerfile,
# test 단계 시험, 배포 PR까지. 기본값이 바뀌면 다음 태그에서 모든 앱의 빌드가 함께 바뀐다.
bun -e 'const w = Bun.YAML.parse(await Bun.file(process.argv[1]).text());
const i = w.on?.workflow_call?.inputs ?? {};
const want = { "image-suffix": "", file: "", context: ".", "test-target": "test", "deploy-pr": true, "source-date-epoch": "" };
const got = Object.fromEntries(Object.keys(want).map((k) => [k, i[k]?.default]));
const extra = Object.keys(i).filter((k) => !(k in want) && i[k]?.required !== false && i[k]?.default === undefined);
if (JSON.stringify(got) !== JSON.stringify(want) || extra.length > 0) {
  console.log(JSON.stringify({ got, want, extraWithoutDefault: extra }));
  process.exit(1);
}' "$wf" >"$t/defaults.out" 2>&1 && rc=0 || rc=$?
if [[ $rc == 0 ]]; then
  pass=$((pass + 1)); echo "ok   입력 기본값 = 기존 호출자 계약"
else
  failn=$((failn + 1)); echo "FAIL 입력 기본값 = 기존 호출자 계약"; sed 's/^/     /' "$t/defaults.out"
fi

bun -e 'const w = Bun.YAML.parse(await Bun.file(process.argv[1]).text());
const s = (w.jobs?.test?.steps ?? []).filter((x) => x.name === "빌드 입력 확인");
// 아래 시험은 FILE_EPOCH를 직접 넣으므로, 그 값이 입력에서 오는 것은 여기서 본다.
if (s.length === 1 && s[0].env?.FILE_EPOCH !== "$" + "{{ inputs.source-date-epoch }}") throw new Error("빌드 입력 확인의 FILE_EPOCH가 입력에서 오지 않는다");
if (s.length === 1 && typeof s[0].run === "string") process.stdout.write(s[0].run);' "$wf" >"$t/inputs.sh"
[[ -s $t/inputs.sh ]] || { echo "app-build.test.sh: 빌드 입력 확인 단계를 찾지 못했다" >&2; exit 1; }

# 빌드 액션이 받는 값. 입력이 비면 기대 표에 없는 값을 하나도 넘기지 않아야 한다(액션은 빈 값을 안 준 것으로 본다).
# 표현식은 GitHub의 && || != '' format()이 문자열에서 JS와 같은 뜻이라 JS로 푼다.
# build_case 이름 source-date-epoch 더 받을 값(JSON)
build_case() {
  local name=$1 rc=0
  bun -e 'const [wf, epoch, more] = process.argv.slice(1);
const w = Bun.YAML.parse(await Bun.file(wf).text());
const steps = (w.jobs?.push?.steps ?? []).filter((x) => x.id === "build");
if (steps.length !== 1) throw new Error("push의 build 단계가 하나가 아니다");
const inputs = { "image-suffix": "-x", file: "", context: ".", "source-date-epoch": epoch };
const github = { repository: "ukyi-app/probe", sha: "abc" };
const format = (s, ...a) => s.replace(/\{(\d+)\}/g, (_, n) => String(a[Number(n)]));
const evaluate = (e) => new Function("inputs", "github", "format", "return (" + e.replace(/\b(inputs|github)\.([a-z-]+)/g, (_, o, k) => o + "[" + JSON.stringify(k) + "]") + ")")(inputs, github, format);
const fill = (v) => (typeof v === "string" ? v.replace(/\$\{\{(.*?)\}\}/g, (_, e) => String(evaluate(e))) : v);
const got = Object.fromEntries(Object.entries(steps[0].with).map(([k, v]) => [k, fill(v)]).filter(([, v]) => v !== ""));
const want = {
  context: ".", platforms: "linux/amd64", push: true, provenance: false, sbom: false, "no-cache": true,
  tags: "ghcr.io/ukyi-app/probe-x:sha-abc",
  labels: "org.opencontainers.image.revision=abc\norg.opencontainers.image.source=https://github.com/ukyi-app/probe\n",
  ...JSON.parse(more),
};
if (!Bun.deepEquals(got, want)) {
  console.log(JSON.stringify({ got, want }, null, 2));
  process.exit(1);
}' "$wf" "$2" "$3" >"$t/out" 2>&1 || rc=$?
  if [[ $rc == 0 ]]; then
    pass=$((pass + 1)); echo "ok   빌드 값 $name"
  else
    failn=$((failn + 1)); echo "FAIL 빌드 값 $name"; sed 's/^/     /' "$t/out"
  fi
}

build_case "source-date-epoch 없음 → 시각을 고치는 값이 없음" "" '{}'
build_case "source-date-epoch 0 → 시각 고정" 0 '{"outputs":"type=image,rewrite-timestamp=true","build-args":"SOURCE_DATE_EPOCH=0"}'

# input_case 이름 기대rc image-suffix file context test-target deploy-pr [source-date-epoch]
#   거절(기대rc 1)은 그 단계의 ::error:: 줄로 끝나야 한다. 다른 까닭의 실패(문법 오류 등)는 통과로 치지 않는다.
input_case() {
  local name=$1 want_rc=$2 rc=0 error='^::error::'
  [[ $# != 8 ]] || error='^::error::source-date-epoch는 '
  env -i PATH="$PATH" IMAGE_SUFFIX="$3" BUILD_FILE="$4" BUILD_CONTEXT="$5" TEST_TARGET="$6" DEPLOY_PR="$7" FILE_EPOCH="${8-}" \
    bash -e "$t/inputs.sh" >"$t/out" 2>&1 || rc=$?
  if [[ $rc == "$want_rc" ]] && { [[ $want_rc == 0 ]] || grep -q "$error" "$t/out"; }; then
    pass=$((pass + 1)); echo "ok   입력 $name"
  else
    failn=$((failn + 1)); echo "FAIL 입력 $name (rc $rc/$want_rc)"; sed 's/^/     /' "$t/out"
  fi
}

input_case "기본값(입력 없음) → 통과" 0 "" "" "." "test" "true"
input_case "둘째 이미지(접미사·Containerfile·시험 없음·배포 PR 없음) → 통과" 0 "-body" "images/body/Containerfile" "." "" "false"
input_case "하위 폴더 문맥과 그 안 Dockerfile → 통과" 0 "-web" "./web/Dockerfile" "web" "test" "false"
input_case "접미사 + 배포 PR → 거절" 1 "-body" "" "." "test" "true"
input_case "접미사에 / → 거절" 1 "/body" "" "." "test" "false"
input_case "접미사 대문자 → 거절" 1 "-Body" "" "." "test" "false"
input_case "접미사가 -로 시작하지 않음 → 거절" 1 "body" "" "." "test" "false"
input_case "file 절대 경로 → 거절" 1 "" "/etc/passwd" "." "test" "true"
input_case "file 중간 .. → 거절" 1 "" "images/../../x" "." "test" "true"
input_case "context .. → 거절" 1 "" "" ".." "test" "true"
input_case "context가 -로 시작(옵션) → 거절" 1 "" "" "--output=x" "test" "true"
input_case "context 빈 값 → 거절" 1 "" "" "" "test" "true"
input_case "file에 공백 → 거절" 1 "" "a b" "." "test" "true"
input_case "test-target이 -로 시작 → 거절" 1 "" "" "." "-x" "true"
input_case "deploy-pr이 true·false 밖 → 거절" 1 "" "" "." "test" "yes"
# source-date-epoch. 빈 값은 위의 "기본값" 줄이 본다.
epoch_case() { input_case "source-date-epoch $1" "$2" "" "" "." "test" "true" "$3"; }
epoch_case "0 → 통과" 0 0
epoch_case "10자리 → 통과" 0 9999999999
epoch_case "11자리 → 거절" 1 10000000000
epoch_case "앞에 0 → 거절" 1 00
epoch_case "음수 → 거절" 1 -1
epoch_case "글자(BuildKit이 따로 푸는 값) → 거절" 1 context
epoch_case "공백 하나 → 거절" 1 " "
epoch_case "숫자 뒤 공백 → 거절" 1 "0 "
epoch_case "따옴표 → 거절" 1 '"0"'
epoch_case "숫자 뒤 줄바꿈 → 거절" 1 $'0\n'
epoch_case "줄바꿈 뒤 다른 build-arg → 거절" 1 $'0\nX=1'

echo "app-build.test.sh: 통과 ${pass}, 실패 ${failn}"
[[ $failn == 0 ]]
