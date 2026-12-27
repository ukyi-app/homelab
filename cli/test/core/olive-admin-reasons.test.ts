// 감독 관리 진입점의 실패 한 줄을 사유로 읽는 규칙(core/olive-admin.ts). 명령마다 받는 주어와 거절 낱말이 다르다.
// 함정: 사유를 읽으면 자리 풀기는 "적힌 것 없음"으로, 읽지 못하면 "적혔을 수 있다"로 말한다. 한 명령의 낱말을 다른 명령까지 받게 하면
// 쓰기의 판정이 바뀐다. 기대값은 구현의 목록을 가져오지 않고 여기 따로 적는다.
import { describe, expect, test } from "bun:test";
import type { OliveAccountCall, OliveReleaseCall } from "../../src/core/command";
import type { Exec, ExecResult } from "../../src/core/exec";
import { kubeRead } from "../../src/core/kubectl";
import { oliveAdminWrite } from "../../src/core/olive-admin";
import { botWrite } from "../../src/core/podops";

const POD = "supervisor-7c9d8f6b5-x2k4q";
const RS = "supervisor-7c9d8f6b5";
const NS = "olive-control";
const DEPLOY_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RS_UID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUN = "3f2a9c41-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const owner = (kind: string, name: string, uid: string) => [{ apiVersion: "apps/v1", kind, name, uid, controller: true }];
const DOCS: Record<string, unknown> = {
  pods: { kind: "List", metadata: {}, items: [{ apiVersion: "v1", kind: "Pod", metadata: { name: POD, namespace: NS, uid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", labels: { "app.kubernetes.io/name": "olive", "app.kubernetes.io/component": "supervisor", "homelab.ukyi.app/olive-target": "supervisor" }, ownerReferences: owner("ReplicaSet", RS, RS_UID) }, spec: { containers: [{ name: "supervisor" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } }] },
  "deployments.apps": { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "supervisor", namespace: NS, uid: DEPLOY_UID } },
  "replicasets.apps": { apiVersion: "apps/v1", kind: "ReplicaSet", metadata: { name: RS, namespace: NS, uid: RS_UID, ownerReferences: owner("Deployment", "supervisor", DEPLOY_UID) } },
};
const ran = (o: Partial<ExecResult>): ExecResult => ({ code: 0, stdout: "", stderr: "", notFound: false, ...o });

// 조회에는 감독 파드와 소유 객체를, exec에는 진입점의 한 줄과 kubectl의 끝 줄을 답한다.
function admin(line: string, code: number) {
  const exec: Exec = (argv) => (argv.includes("exec") ? ran({ code, stderr: `olive admin: ${line}\ncommand terminated with exit code ${code}` }) : ran({ stdout: JSON.stringify(DOCS[argv[argv.indexOf("get") + 1] as string]) }));
  return oliveAdminWrite(exec, exec, () => {});
}

const REFUSED = ["malformed", "unknown_command", "busy", "disabled", "not_alive", "stopped", "intake_closed", "owner_inactive", "limit", "late", "conflict", "invariant_violation", "ledger_refused", "pod_started_later", "state_changed"];
const ACCOUNT_REFUSED = ["account_unknown", "account_not_registered", "account_disabled", "method_not_allowed", "credits_disabled", "not_in_order", "method_locked", "account_waiting", "clock_behind", "duration_out_of_range", "unlock_subscription_only"];
const HEADS: ["unreached" | "no-reply" | "unknown", string, string[]][] = [
  ["unreached", "감독에 닿지 못했다", ["no_socket", "not_listening", "connect_failed"]],
  ["no-reply", "감독의 답을 받지 못했다", ["timeout", "closed", "too_long", "malformed", "write_failed", "clock"]],
  ["unknown", "감독이 상태를 읽지 못했다", ["restore_not_done", "ledger_unreadable", "stop_unrecorded", "clock_unavailable", "out_of_range", "read_threw", "random_unavailable", "write_unknown"]],
];
const SUBJECTS = ["상태", "시험 작업", "자리 목록", "실행 목록", "자리 풀기", "계정"];

// 진입점이 낼 수 있는 줄 전부. subject가 null이면 주어 없는 거절이다.
type Line = { text: string; code: number; subject: string | null; kind: string; word: string };
const LINES: Line[] = [
  ...[...REFUSED, ...ACCOUNT_REFUSED].map((word) => ({ text: `감독이 요청을 거절했다(${word})`, code: 1, subject: null, kind: "refused", word })),
  ...SUBJECTS.flatMap((subject) => HEADS.flatMap(([kind, head, words]) => words.map((word) => ({ text: `${subject} 모름: ${head}(${word})`, code: word === "restore_not_done" ? 3 : 1, subject, kind, word })))),
];
const RELEASE: OliveReleaseCall = { command: "close-unconfirmed", runId: RUN, fromState: "unknown_running", podName: "executor-5d8f7c9b4-q7w2e", podStartedAt: 1_798_300_000_000 };
const JOB = { owner: "o", key: "k", role: "diagnosis", purpose: "p", sourceRef: "s", inputDigest: "d" };

describe("다른 명령은 계정의 낱말과 주어를 사유로 읽지 않는다", () => {
  const commands: [string, (a: ReturnType<typeof admin>) => unknown][] = [
    ["status", (a) => a.run("status")],
    ["holds", (a) => a.holds()],
    ["runs", (a) => a.runs()],
    ["release", (a) => a.release(RELEASE)],
    ["test-job", (a) => a.testJob(JOB)],
  ];
  for (const [name, call] of commands) {
    test(name, () => {
      expect(LINES).toHaveLength(128);
      for (const { text, code, subject, kind, word } of LINES) {
        const foreign = subject === "계정" || (kind === "refused" && ACCOUNT_REFUSED.includes(word));
        expect([text, call(admin(text, code))]).toEqual([text, { state: "exit", pod: POD, code, reason: foreign ? null : { kind, word } }]);
      }
    });
  }

  // 정지는 봇의 진입점(podops.ts)으로 가고 감독의 사유를 읽지 않는다.
  test("stop의 현관 원장 읽기와 쓰기는 어느 줄이든 같은 실패다", () => {
    const pods = { items: [{ metadata: { name: "homelab-bot-1", namespace: "app-homelab-bot", labels: { "homelab.ukyi.app/app": "homelab-bot" }, ownerReferences: [{ kind: "ReplicaSet", name: "homelab-bot" }] }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] } }] };
    for (const { text, code } of LINES) {
      const exec: Exec = (argv) => (argv.includes("exec") ? ran({ code, stderr: `olive admin: ${text}\ncommand terminated with exit code ${code}` }) : ran({ stdout: JSON.stringify(pods) }));
      const bot = botWrite(exec, kubeRead(exec));
      const failed = { state: "unreached", why: "failed", pod: "app-homelab-bot/homelab-bot-1" };
      expect([text, bot.frontStop(), bot.frontStopSet("on"), bot.frontStopSet("off")] as unknown[]).toEqual([text, failed, failed, failed]);
    }
  });
});

describe("계정 명령의 사유", () => {
  test("공통 거절과 계정 거절, 주어가 계정인 줄만 읽는다", () => {
    const calls: OliveAccountCall[] = [{ command: "accounts" }, { command: "account-use", account: "claude-sub", method: "subscription", seat: "orchestrator", minutes: 1440 }];
    for (const call of calls) {
      for (const { text, code, subject, kind, word } of LINES) {
        const own = subject === null || subject === "계정";
        expect([text, admin(text, code).account(call)] as unknown[]).toEqual([text, { state: "exit", pod: POD, code, reason: own ? { kind, word } : null }]);
      }
    }
  });
});
