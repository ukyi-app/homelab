{{/* 시험 ns 이름. tools/olive-o10m/의 스크립트가 같은 이름을 쓴다(바꾸면 함께 바꾼다). */}}
{{- define "o10m.namespace" -}}
olive-o10m-test
{{- end }}

{{- define "o10m.labels" -}}
app.kubernetes.io/part-of: olive-o10m
{{- end }}

{{/*
시험 이미지 netshoot v0.17(O02·O25 시험은 v0.16을 썼다).
bash, python3, curl, util-linux(setsid)가 있다. Alpine(musl)이라 Claude Code는 musl 배포본만 돈다(values.yaml claude).
시험 MCP 서버(files/mcp.py)도 이 이미지의 python3로 돈다.
*/}}
{{- define "o10m.image" -}}
docker.io/nicolaka/netshoot:v0.17@sha256:7c6d613e96cbd29bc74f2d1d35035eeb2ec5e7b1cfbbc3277bd697bc3db7b40a
{{- end }}

{{/* 모든 컨테이너 공통: 권한 상승 금지, 읽기 전용 root, capability drop ALL. uid·gid는 컨테이너마다 적는다. */}}
{{- define "o10m.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end }}