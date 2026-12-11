# O27 모델 API 중계

- 단계: 2 올리브와 작업자
- 상태: 대기 (선행 없음. O13의 켜기보다 먼저 끝낸다, D-238)
- 명세: `spec.md` §5.1 D-238, §13 "읽을 수 있으면 샌다". 재구축 설계 `docs/plans/2026-10-17-homelab-rebuild/platform/design.md` C.8 격리 작업 실행 공간 행의 "남는 위험(쓰기 유출)"
- Blocked by: 없음
- Blocks: O13의 켜기(`platform/olive/targets.yaml` writer의 `start: true`와 sandbox의 replicas 예외를 넣는 PR)
- 연결 AC: 없음(아래 완료 조건이 기준)
- 수행: 에이전트 + 사람(배포 PR 병합)
- 결정(관리자): D-238 "기록 + 티켓"(남는 위험으로 기록하고 중계는 이 티켓으로)
- 저장소·PR: homelab `platform/sandbox` 배포 PR(중계, 프록시 허용 목록, NetworkPolicy, CI 정책). 실행기 설정이 바뀌면 그 실행기 저장소 PR
- 파일 소유: 모델 중계 구성, `worker.profile.egressHosts`의 모델 호스트 줄, 그 CI 정책과 fixture

## 목표

샌드박스 작업자(`worker`, `worker-task`)가 `api.anthropic.com`에 직접 터널을 열지 못하게 한다. 모델 호출은 클러스터 안 중계를 거치고, 중계가 그 레인의 자격으로 필요한 경로만 보낸다. 작업자 안 프로세스가 다른 Anthropic 계정의 키로 같은 호스트에 쓰는 길을 닫는다.

## 배경

보안 점검(2026-12-11) 4·5번이다. 프록시(Envoy)는 CONNECT 이름과 TLS SNI만 허용 목록과 맞추고 터널 안을 보지 못한다(`platform/sandbox/templates/proxy-configmap.yaml`). 그래서 프록시에 닿는 프로세스는 자기 API 키로 저장형 API(파일 업로드 등)에 써서 레인의 모델 자격이나 작업 내용을 내보낼 수 있다. 작업 레인은 남이 쓴 코드를 빌드·시험하므로 모델이 지시문을 따르지 않아도 이 길이 생길 수 있고, `worker-task-state`에 다른 작업의 home·workspace가 남는다.

성립 조건은 실행기가 모델이 조종하는 프로세스나 샌드박스 명령에 프록시 접근을 남기는 것이다(실행기 이미지가 정한다). 두 작업자 모두 Git replicas 0이라 남는 위험으로 기록했다(D-238).

## 할 일

1. 실측: Claude Code가 두 자격 방식(구독 장기 토큰, API 키)에서 `ANTHROPIC_BASE_URL`로 중계를 거쳐 동작하는지, 실제로 쓰는 경로가 무엇인지(`/v1/messages` 밖에 필요한 것) 중계 로그로 잰다. O13이 더할 OpenCode 경로(O13 할 일 2)도 같은 방법으로 잰다. 구독 토큰이 중계와 맞지 않으면 멈추고 관리자에게 대안을 묻는다.
2. 중계: 작업자 → 중계 → `api.anthropic.com`. 중계는 작업자가 보낸 자격 헤더(`Authorization`, `x-api-key`)를 버리고 그 레인의 자격으로 덮어쓴다. 1에서 잰 경로만 통과시키고 나머지는 거부한다. 할 수 있으면 레인 자격은 중계만 쥐고 작업자 파드에서 뺀다.
3. 작업자의 프록시 허용 목록에서 `api.anthropic.com`을 빼고, 작업자가 새로 여는 연결이 프록시와 중계뿐이게 NetworkPolicy와 init 방화벽을 맞춘다. 레인마다 자격이 다르므로 중계는 레인을 출처(라벨·Service)로 가른다.
4. CI: 작업자 egress에 모델 호스트가 다시 들어오거나 중계가 받은 자격 헤더를 그대로 넘기는 설정이면 실패하는 정책. 음성 fixture와 대조군을 함께 둔다(`docs/code-rules.md`).
5. 문서: 설계 C.8의 남는 위험 문장, `platform/sandbox/values.yaml` `egressHosts` 주석, `spec.md` §13을 바뀐 결과로 고친다.

## 완료 조건

- [ ] 작업자 파드에서 프록시로 `https://api.anthropic.com`에 CONNECT → 프록시 거부.
- [ ] 작업자 파드에서 다른 키를 실어 중계로 보낸 파일 업로드 요청 → 중계가 거부(경로 밖). 허용 경로에 다른 키를 실어도 요청은 그 레인의 자격으로 나간다(중계 로그).
- [ ] 두 자격 방식의 정상 모델 호출이 중계로 성공한다.
- [ ] 4의 음성 fixture가 실패하고 대조군이 통과한다.
- [ ] O13의 켜기 PR보다 먼저 병합된다.
