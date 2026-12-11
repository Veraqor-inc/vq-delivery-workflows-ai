import { loadAgentDir, validateAgent, type AgentFile } from "./agent-file.js";
import { agentFileSha256, smokeQuestion, PROJECT_ENDPOINT, type AgentRequest, type ReleaseApproval } from "./dev-release.js";
import { parseArgs } from "node:util";

/**
 * Template T12: the pieces of the DEV DEPLOY WORKFLOW (release/deploy.yml) that are code, kept here so they can be
 * tested without running the workflow. The workflow runs release-dev-ci.ts, which uses these functions and then the
 * same devRelease as the manual rehearsal (dev-release.ts): every check of PR #62 (F1-F5) applies unchanged.
 *
 * Where each value comes from in the workflow, and why it can be trusted:
 *   - the AGENT FILES: agent.tar from the attested release (digest and attestation verified by deploy.yml before this
 *     code runs), built from the merge commit;
 *   - WHO ASKED and WHO APPROVED: the engine's record of the merge card for exactly that merge commit, asked with the
 *     job's own OIDC token ("Deploy values from the engine"). The merge card approves an exact commit, so an approval
 *     for that commit is an approval for the agent files built from it: the approval's agentSha256 is the hash of the
 *     files as loaded here (`ciRequestAndApproval`). An answer for another commit is refused (`readEngineRelease`);
 *   - WHERE IT GOES and WHO MAY APPROVE: the platform's committed rehearsal/dev-target.json at the pinned platform
 *     commit (F1). The engine's answer can never widen either list: devRelease refuses an endpoint or an approver the
 *     committed file does not list, and refuses self-approval, except (11 Dec 2026, Omar) when the engine's record says
 *     soloOwnerApproval: true (its own solo-owner audit row for that card; internal, made-up data, dev);
 *   - WHICH GUARDRAIL: the same committed dev-target.json names the Foundry account (`foundryAccountId`), and the
 *     guardrail is sent as `<foundryAccountId>/raiPolicies/<guardrail>` (live trial, 9 Dec 2026). The engine does not
 *     serve it, so its answer cannot change which guardrail a dev deploy uses; devRelease refuses a target without it.
 *
 * Dev only and synthetic data only: the request is always "dev", and the engine must say syntheticDataOnly: true.
 */

/** What the engine answers about the merge card of this commit (the "release" part of the deploy values). */
export interface EngineRelease {
  requestId: string;
  requestedBy: string;
  approvedBy: string;
  decidedAt: string;
  approvalCardId: string;
  commit: string;
  syntheticDataOnly: boolean;
  /** The engine accepted the requester's own approval under solo-owner mode (dev, made-up data). */
  soloOwnerApproval?: boolean;
}

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PERSON = /^[^\s@<>"']{1,128}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,24}$/;
/**
 * The engine records people by their Entra object ID (lower case), never by name, so its merge-card record names the
 * requester and the approver that way; rehearsal/dev-target.json then lists the approvers' object IDs.
 */
const ENTRA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isPerson = (s: string): boolean => PERSON.test(s) || ENTRA_ID.test(s);
const CARD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Reads and checks the engine's release record. `commit` is the merge commit this workflow run deploys. */
export function readEngineRelease(raw: unknown, commit: string): { release?: EngineRelease; problems: string[] } {
  const problems: string[] = [];
  const r = (raw ?? {}) as Record<string, unknown>;
  const text = (key: string): string => (typeof r[key] === "string" ? (r[key] as string) : "");
  if (!COMMIT.test(commit)) problems.push("this run has no merge commit to match the approval against");
  if (!REQUEST_ID.test(text("requestId"))) problems.push("the engine's release record has no valid requestId");
  if (!isPerson(text("requestedBy"))) problems.push("the engine's release record does not say who asked (requestedBy, a sign-in name or Entra object ID)");
  if (!isPerson(text("approvedBy"))) problems.push("the engine's release record does not say who approved (approvedBy, a sign-in name or Entra object ID)");
  if (!ISO_TIME.test(text("decidedAt"))) problems.push("the engine's release record has no decision time (decidedAt, UTC)");
  if (!CARD_ID.test(text("approvalCardId"))) problems.push("the engine's release record does not name the approval card");
  if (text("commit") !== commit) problems.push(`the engine's approval is for commit ${JSON.stringify(text("commit"))}, not this merge commit ${commit}`);
  if (r.soloOwnerApproval !== undefined && r.soloOwnerApproval !== true) problems.push("the engine's release record has a malformed soloOwnerApproval");
  if (r.syntheticDataOnly !== true) problems.push("the engine's release record must say syntheticDataOnly: true (dev releases use synthetic data only)");
  if (problems.length) return { problems };
  return {
    problems,
    release: {
      requestId: text("requestId"),
      requestedBy: text("requestedBy"),
      approvedBy: text("approvedBy"),
      decidedAt: text("decidedAt"),
      approvalCardId: text("approvalCardId"),
      commit,
      syntheticDataOnly: true,
      ...(r.soloOwnerApproval === true ? { soloOwnerApproval: true } : {}),
    },
  };
}

/**
 * The dev release request and approval for devRelease. The approval is bound to the files as loaded: see the comment
 * at the top. Everything else (approver listed, not the requester, dev only, no tools or knowledge) is devRelease's.
 */
export function ciRequestAndApproval(release: EngineRelease, agent: AgentFile): { request: AgentRequest; approval: ReleaseApproval } {
  return {
    request: {
      id: release.requestId,
      requestedBy: release.requestedBy,
      agent: agent.name,
      environment: "dev",
      syntheticDataOnly: release.syntheticDataOnly,
      purpose: `Dev deploy of merge commit ${release.commit}`,
    },
    approval: {
      requestId: release.requestId,
      agentSha256: agentFileSha256(agent),
      decision: "approved",
      decidedBy: release.approvedBy,
      decidedAt: release.decidedAt,
      cardId: release.approvalCardId,
      ...(release.soloOwnerApproval ? { soloOwnerDev: true } : {}),
    },
  };
}

export interface AgentFolderCheck {
  agent?: AgentFile;
  problems: string[];
  warnings: string[];
  agentSha256?: string;
}

/**
 * The pull-request check (release/check.yml) and the first step of a dev deploy: the agent folder loads, passes the
 * validator for dev with the platform's defaults, has a smoke question, and (F4) lists no tools and no knowledge.
 */
export function checkAgentFolder(dir: string): AgentFolderCheck {
  const loaded = loadAgentDir(dir);
  if (!loaded.agent || loaded.errors.length) return { problems: loaded.errors.length ? loaded.errors : ["the agent folder could not be read"], warnings: [] };
  const agent = loaded.agent;
  const v = validateAgent(agent, { environment: "dev" });
  const problems = [...v.errors];
  if (agent.tools.length) problems.push(`the dev path takes no tools for now (F4); agent.yaml lists ${agent.tools.map((t) => t.name).join(", ")}`);
  if (agent.knowledge.length) problems.push(`the dev path takes no knowledge sources for now (F4); agent.yaml lists ${agent.knowledge.join(", ")}`);
  if (!smokeQuestion(agent)) problems.push("evals.jsonl has no answer case, so the deploy has no smoke question");
  return { agent, problems, warnings: v.warnings, agentSha256: agentFileSha256(agent) };
}

/** Reads a deploy log (JSON lines). A line that is not a JSON object stops the release: the log decides rollbacks. */
export function parseDeployLog(text: string): Record<string, unknown>[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l, i) => {
      let v: unknown;
      try {
        v = JSON.parse(l);
      } catch {
        throw new Error(`deploy log line ${i + 1} is not JSON`);
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`deploy log line ${i + 1} is not a JSON object`);
      return v as Record<string, unknown>;
    });
}

export interface CiArgs {
  command: "check" | "release";
  agent: string;
  release?: string;
  endpoint?: string;
  log: string;
  out: string;
  /** check only: a JUnit report of the checks (one case per check and per eval case), for the engine's tested count. */
  report?: string;
}

export const CI_LOG_FILE = "t12-dev-deploy-log.jsonl";
export const CI_RESULT_FILE = "t12-dev-rehearsal-result.json";

/** The command line of release-dev-ci.ts. As for the rehearsal (F1), there is no option for another dev target. */
export function parseCiArgs(argv: readonly string[]): CiArgs {
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "release") throw new Error("usage: release-dev-ci.ts check --agent <folder> | release --agent <folder> --release <file> --endpoint <url>");
  if (rest.some((a) => a === "--target" || a.startsWith("--target=")))
    throw new Error("--target is not accepted: the dev deploy always uses the platform's committed rehearsal/dev-target.json");
  const { values } = parseArgs({
    args: [...rest],
    strict: true,
    allowPositionals: false,
    options: {
      agent: { type: "string" },
      release: { type: "string" },
      endpoint: { type: "string" },
      log: { type: "string" },
      out: { type: "string" },
      report: { type: "string" },
    },
  });
  if (!values.agent) throw new Error("--agent <folder> is required");
  if (command === "release") {
    if (!values.release) throw new Error("--release <file> (the engine's release record) is required");
    if (!values.endpoint) throw new Error("--endpoint <url> (the dev project from the engine's deploy values) is required");
    if (!PROJECT_ENDPOINT.test(values.endpoint.replace(/\/+$/, ""))) throw new Error("--endpoint is not a Foundry project endpoint");
  } else if (values.release || values.endpoint) {
    throw new Error("check takes only --agent and --report: it makes no call and deploys nothing");
  }
  if (values.report !== undefined && (command !== "check" || !/^[A-Za-z0-9._/-]{1,150}$/.test(values.report) || values.report.includes(".."))) throw new Error("--report is for check only, as a plain relative path");
  return { command, agent: values.agent, release: values.release, endpoint: values.endpoint, log: values.log ?? CI_LOG_FILE, out: values.out ?? CI_RESULT_FILE, ...(values.report ? { report: values.report } : {}) };
}

/** One JUnit case of the pull-request check: passed when problem is undefined. */
export interface CheckCase {
  name: string;
  problem?: string;
}

/**
 * 11 Dec 2026 (Omar, T12 option (a)): the check's results as JUnit XML, so the engine counts real checks as tests
 * instead of "no test report". One case per check and one per eval case; a failed check is a failed case.
 */
export function checkCases(folder: AgentFolderCheck): CheckCase[] {
  if (!folder.agent) return (folder.problems.length ? folder.problems : ["the agent folder could not be read"]).map((p) => ({ name: "agent folder loads", problem: p }));
  const agent = folder.agent;
  const v = validateAgent(agent, { environment: "dev" });
  const cases: CheckCase[] = [{ name: "agent folder loads" }];
  cases.push(v.errors.length ? { name: "agent.yaml passes the dev rules (form, model, guardrail)", problem: v.errors.join("; ") } : { name: "agent.yaml passes the dev rules (form, model, guardrail)" });
  cases.push(agent.tools.length ? { name: "no tools on the dev path (F4)", problem: `agent.yaml lists ${agent.tools.map((t) => t.name).join(", ")}` } : { name: "no tools on the dev path (F4)" });
  cases.push(agent.knowledge.length ? { name: "no knowledge sources on the dev path (F4)", problem: `agent.yaml lists ${agent.knowledge.join(", ")}` } : { name: "no knowledge sources on the dev path (F4)" });
  cases.push(smokeQuestion(agent) ? { name: "evals hold a smoke question" } : { name: "evals hold a smoke question", problem: "evals.jsonl has no answer case" });
  for (const e of agent.evals) cases.push({ name: `eval ${e.id} (${e.category}) is well-formed`, ...(e.question.trim() && e.expected.trim() ? {} : { problem: "the question or the expected behaviour is empty" }) });
  return cases;
}

const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function checkJunit(cases: readonly CheckCase[]): string {
  const failed = cases.filter((k) => k.problem !== undefined).length;
  const body = cases
    .map((k) => `    <testcase classname="t12-check" name="${xmlText(k.name)}"${k.problem === undefined ? " />" : `><failure message="${xmlText(k.problem)}" /></testcase>`}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${cases.length}" failures="${failed}">\n  <testsuite name="t12-check" tests="${cases.length}" failures="${failed}">\n${body}\n  </testsuite>\n</testsuites>\n`;
}
