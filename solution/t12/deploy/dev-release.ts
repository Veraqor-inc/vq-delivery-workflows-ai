import { createHash } from "node:crypto";
import { validateAgent, type AgentFile, type EvalCase } from "./agent-file.js";
import { deployAgent, deployLogState, foundryAccountIdProblem, normaliseEndpoint, NOT_WORKING_EVENT, type DeployRecord, type HttpClient } from "./foundry-deploy.js";
import { probeAgent, type ProbeResult } from "./probe.js";

/**
 * Template T12: the DEV RELEASE, the smallest proof that one agent goes from a REQUEST to a WORKING AGENT in dev, with
 * the right approver.
 *
 *   request  ->  checks (below)  ->  deploy (create version + read-back, foundry-deploy.ts)  ->  probe (probe.ts)
 *
 * The right approver:
 *   - to put the agent into dev: ONE approval from a NAMED approver (dev-target.json `approvers`) who is NOT the person
 *     who asked, for EXACTLY the agent files being deployed (their hash). Approve other files, and the release refuses:
 *     a change after the approval needs a new approval. Self-approval is refused here even in dev.
 *   - at run time, for a write: the PERSON CHATTING (an MCP tool with require_approval "always", which the validator
 *     already enforces). Someone other than the requester approving a write is a T8 agent, not T12.
 *
 * Scope (dev only, synthetic data; the rest waits for Omar's GO):
 *   - environment "dev" only; qa, uat and prod are refused here;
 *   - the request must say synthetic data only;
 *   - Claude models only and the platform guardrail only (the validator's defaults; this path takes no override);
 *   - only a project endpoint listed in dev-target.json (Veraqor's own dev Foundry project): no customer tenant;
 *   - the guardrail goes to Foundry as its full ARM id in the account dev-target.json names (`foundryAccountId`, live
 *     trial 9 Dec 2026): a target without it, or with anything but an accounts ARM id, is refused before any call;
 *   - F4 (Omar's PR #62 review): no tools and no knowledge sources on this path for now;
 *   - no publishing to Teams or Microsoft 365 Copilot, and no front door for anyone outside the organisation: the
 *     agent is reachable only inside its Foundry project.
 *
 * Every step writes one entry to the deploy log (`log`), and the deploy record carries who asked and who approved. No
 * token is ever logged. The HTTP client and the token are passed in, so the tests run against a fake Foundry.
 *
 * Omar's PR #62 review:
 *   - F1: the approved entry carries the sha256 of the committed dev-target.json the target was read from
 *     (`devTargetSha256`, passed in by rehearse-dev.ts).
 *   - F2: the deploy record (what the next release reads as the LAST GOOD version) is written only after the agent
 *     answered its smoke question. A version that deployed but did not answer gets `t12.dev_release.not_working`
 *     instead: it never becomes the last good version, and deployLogState treats it as refused.
 *   - F3: the deploy record and every entry here carry the project endpoint, and the deploy log is read for that
 *     project only, so a rollback never restores a version from another project.
 */

export interface AgentRequest {
  /** The request's own ID, for example "T12-DEV-0001". */
  id: string;
  /** The person asking (their sign-in name). */
  requestedBy: string;
  /** The agent's name, as in agent.yaml. */
  agent: string;
  /** Must be "dev". Read as text so that any other value is refused with a clear reason. */
  environment: string;
  /** Must be true: dev releases use synthetic data only. */
  syntheticDataOnly: boolean;
  /** One line: what the agent is for. */
  purpose: string;
}

export interface ReleaseApproval {
  requestId: string;
  /** `agentFileSha256` of the files the approver saw. */
  agentSha256: string;
  decision: "approved" | "declined";
  /** The approver's sign-in name. */
  decidedBy: string;
  decidedAt: string;
  /** The approval card (in Teams) the decision was made on (for the audit). */
  cardId: string;
  /** 11 Dec 2026 (Omar): the engine accepted the requester's own approval under solo-owner mode (dev, made-up data). */
  soloOwnerDev?: boolean;
}

/** templates/solution/t12/rehearsal/dev-target.json: where a dev release may go, and who may approve it. */
export interface DevTarget {
  environment: "dev";
  /** Veraqor's own dev Foundry project endpoints. Empty until the environment owner records one (reviewed change). */
  projectEndpoints: string[];
  /** The named approvers for T12 dev releases. Empty until recorded (reviewed change). */
  approvers: string[];
  /**
   * The ARM id of the Foundry account the dev project lives in (live trial, 9 Dec 2026): the guardrail is sent as
   * `<this id>/raiPolicies/<guardrail>`, because Foundry refuses the bare name. A release is refused while it is
   * missing or not an accounts ARM id. Recorded in a reviewed change, like the lists above.
   */
  foundryAccountId?: string;
}

export class DevReleaseRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`dev release refused:\n  ${problems.join("\n  ")}`);
    this.name = "DevReleaseRefused";
  }
}

/** A Foundry project endpoint: https://<account>.services.ai.azure.com/api/projects/<project> [verify the form]. */
export const PROJECT_ENDPOINT = /^https:\/\/[a-z0-9][a-z0-9-]*\.services\.ai\.azure\.com\/api\/projects\/[A-Za-z0-9][A-Za-z0-9_-]*$/;

const person = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");
const trimSlash = normaliseEndpoint;

/** The hash of the agent exactly as loaded (instructions, tools, evals and settings): what an approval is bound to. */
export function agentFileSha256(agent: AgentFile): string {
  const canonical = JSON.stringify({
    name: agent.name,
    description: agent.description,
    model: agent.model,
    guardrail: agent.guardrail,
    memory: agent.memory,
    instructions: agent.instructions,
    tools: agent.tools,
    knowledge: agent.knowledge,
    evals: agent.evals,
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/** Reads dev-target.json. Anything but a dev target is refused. */
export function readDevTarget(raw: unknown): DevTarget {
  const t = (raw ?? {}) as Record<string, unknown>;
  const texts = (key: string): string[] => {
    const v = t[key];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`dev-target.json: ${key} must be a list of text`);
    return v as string[];
  };
  if (t.environment !== "dev") throw new Error('dev-target.json: environment must be "dev" (this release path is dev only)');
  const account = t.foundryAccountId;
  if (account !== undefined && typeof account !== "string") throw new Error("dev-target.json: foundryAccountId must be text");
  // Its form is checked by checkDevRelease, so a dry run lists it with every other reason to refuse.
  return { environment: "dev", projectEndpoints: texts("projectEndpoints"), approvers: texts("approvers"), ...(account !== undefined ? { foundryAccountId: account } : {}) };
}

/** The smoke question: the first `answer` case in the agent's evals. */
export function smokeQuestion(agent: AgentFile): EvalCase | undefined {
  return agent.evals.find((e) => e.category === "answer");
}

export interface DevReleaseCheck {
  problems: string[];
  warnings: string[];
  agentSha256: string;
}

/** Every reason this release may not go ahead (empty: it may). Makes no call. */
export function checkDevRelease(o: { request: AgentRequest; approval?: ReleaseApproval; agent: AgentFile; target: DevTarget; projectEndpoint: string }): DevReleaseCheck {
  const { request, approval, agent, target } = o;
  const problems: string[] = [];
  const agentSha256 = agentFileSha256(agent);

  // The request.
  if (!request.id?.trim()) problems.push("the request has no id");
  if (!person(request.requestedBy)) problems.push("the request does not say who asked (requestedBy)");
  if (request.environment !== "dev")
    problems.push(`the request is for ${JSON.stringify(request.environment)}: this release path is dev only; qa, uat and prod wait for T12 to become available (Omar's GO)`);
  if (request.syntheticDataOnly !== true) problems.push("the request must say syntheticDataOnly: true (dev releases use synthetic data only)");
  if (request.agent !== agent.name) problems.push(`the request is for agent ${JSON.stringify(request.agent)}, but the agent file is ${JSON.stringify(agent.name)}`);

  // Where it goes: Veraqor's own dev project only.
  const endpoint = trimSlash(o.projectEndpoint);
  if (!target.projectEndpoints.length) problems.push("dev-target.json lists no dev project endpoint yet: the environment owner records it first (a reviewed change)");
  else if (!target.projectEndpoints.map(trimSlash).includes(endpoint))
    problems.push(`${endpoint} is not a dev project listed in dev-target.json (no customer tenant, no other environment)`);
  if (!PROJECT_ENDPOINT.test(endpoint)) problems.push(`${endpoint} is not a Foundry project endpoint (https://<account>.services.ai.azure.com/api/projects/<project>)`);
  // The guardrail goes to Foundry as its full ARM id, so the account it lives in must be recorded (live trial, 9 Dec).
  const account = foundryAccountIdProblem(target.foundryAccountId);
  if (account) problems.push(`dev-target.json: ${account}`);

  // The agent file, with the platform's defaults only (Claude models, the platform guardrail).
  const v = validateAgent(agent, { environment: "dev" });
  for (const e of v.errors) problems.push(`agent file: ${e}`);
  // F4 (Omar's PR #62 review): this dev path takes no tools and no knowledge sources for now.
  if (agent.tools.length)
    problems.push(`this dev path takes no tools for now (Omar's PR #62 review, F4); the agent file lists ${agent.tools.map((t) => t.name).join(", ")}`);
  if (agent.knowledge.length)
    problems.push(`this dev path takes no knowledge sources for now (Omar's PR #62 review, F4); the agent file lists ${agent.knowledge.join(", ")}`);
  if (!smokeQuestion(agent)) problems.push("the evals have no answer case, so there is no smoke question to prove the agent works");

  // The approver.
  const approvers = target.approvers.map(person).filter(Boolean);
  if (!approvers.length) problems.push("dev-target.json names no approver yet: the approvers are recorded first (a reviewed change)");
  if (!approval) problems.push("no approval: a named approver who is not the requester must approve this request first");
  else {
    if (approval.requestId !== request.id) problems.push(`the approval is for request ${JSON.stringify(approval.requestId)}, not ${JSON.stringify(request.id)}`);
    if (approval.decision !== "approved") problems.push(`the request was ${approval.decision === "declined" ? "declined" : "not approved"} by ${approval.decidedBy}`);
    if (!approval.cardId?.trim()) problems.push("the approval does not name the approval card it was decided on");
    const by = person(approval.decidedBy);
    if (!by) problems.push("the approval does not say who decided");
    else {
      if (by === person(request.requestedBy) && !(approval.soloOwnerDev === true && request.environment === "dev" && request.syntheticDataOnly === true)) problems.push("the person who asked cannot approve their own request");
      if (approvers.length && !approvers.includes(by)) problems.push(`${approval.decidedBy} is not a named approver for T12 dev releases (dev-target.json)`);
    }
    if (approval.agentSha256 !== agentSha256) problems.push(`the approval was for other agent files (${approval.agentSha256}); these are ${agentSha256}: approve again`);
  }
  return { problems, warnings: v.warnings, agentSha256 };
}

export interface DevReleaseOptions {
  request: AgentRequest;
  approval?: ReleaseApproval;
  agent: AgentFile;
  target: DevTarget;
  projectEndpoint: string;
  http: HttpClient;
  /** A bearer token for the Foundry project, for the identity that runs the release. */
  token: () => Promise<string>;
  /** The deploy log so far, oldest first (for the last good version and the refused versions). */
  logEntries?: ReadonlyArray<Record<string, unknown>>;
  /** Writes one deploy log entry. */
  log: (entry: Record<string, unknown>) => void;
  /** F1: the sha256 of the committed dev-target.json bytes `target` was read from (written in the approved entry). */
  devTargetSha256?: string;
  now?: () => Date;
  apiVersion?: string;
}

export interface DevReleaseResult {
  requestId: string;
  requestedBy: string;
  approvedBy: string;
  approvalCardId: string;
  agentSha256: string;
  deploy: DeployRecord;
  probe: ProbeResult;
  /** True when the deploy read back as sent AND the agent answered the smoke question. */
  working: boolean;
  /** F2: the last good version the deploy log holds after this release (this version only when it is working). */
  lastGoodVersion?: string;
}

export async function devRelease(o: DevReleaseOptions): Promise<DevReleaseResult> {
  const at = () => (o.now ?? (() => new Date()))().toISOString();
  const projectEndpoint = trimSlash(o.projectEndpoint);
  const base = { requestId: o.request.id, agent: o.agent.name, environment: "dev", projectEndpoint };

  const check = checkDevRelease(o);
  if (check.problems.length || !o.approval) {
    o.log({ event: "t12.dev_release.refused", ...base, problems: check.problems, at: at() });
    throw new DevReleaseRefused(check.problems);
  }
  const approval = o.approval;
  const who = { requestedBy: o.request.requestedBy, approvedBy: approval.decidedBy, approvalCardId: approval.cardId, agentSha256: check.agentSha256 };
  const targetHash = o.devTargetSha256 ? { devTargetSha256: o.devTargetSha256 } : {};
  o.log({ event: "t12.dev_release.approved", ...base, ...who, ...targetHash, warnings: check.warnings, at: at() });

  // F3: this project's entries only.
  const state = deployLogState(o.logEntries ?? [], { agent: o.agent.name, environment: "dev", projectEndpoint });
  let deploy: DeployRecord;
  try {
    deploy = await deployAgent({
      agent: o.agent,
      environment: "dev",
      projectEndpoint,
      http: o.http,
      token: o.token,
      apiVersion: o.apiVersion,
      // Checked above (checkDevRelease): present and an accounts ARM id.
      foundryAccountId: o.target.foundryAccountId,
      now: o.now,
      previousVersion: state.lastGoodVersion,
      refusedVersions: state.refusedVersions,
      log: o.log,
    });
  } catch (e) {
    o.log({ event: "t12.dev_release.deploy_failed", ...base, ...who, reason: (e as Error).message, at: at() });
    throw e;
  }
  const question = smokeQuestion(o.agent) as EvalCase;
  const probe = await probeAgent({ projectEndpoint, agent: o.agent.name, version: deploy.version, question: question.question, http: o.http, token: o.token, apiVersion: o.apiVersion });
  o.log({ event: "t12.dev_release.probed", ...base, version: deploy.version, evalId: question.id, expected: question.expected, ...probe, at: at() });

  if (probe.ok) {
    // F2: the deploy record (no `event` key) is what the next release's deployLogState reads as the last good
    // version, so it is written only now that the agent answered.
    o.log({ ...deploy, requestId: o.request.id, ...who });
    return { requestId: o.request.id, ...who, deploy, probe, working: true, lastGoodVersion: deploy.version };
  }
  // F2: deployed but not answering. No deploy record: the last good version stays what it was, and this version is
  // remembered as refused (deployLogState), so a rollback never restores it.
  o.log({ event: NOT_WORKING_EVENT, ...base, ...who, version: deploy.version, lastGoodVersion: state.lastGoodVersion, detail: probe.detail, at: at() });
  return { requestId: o.request.id, ...who, deploy, probe, working: false, lastGoodVersion: state.lastGoodVersion };
}
