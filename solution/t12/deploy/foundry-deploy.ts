import { DEFAULT_GUARDRAIL, instructionsSha256, validateAgent, type AgentFile, type AgentTool, type Environment, type ValidateOptions } from "./agent-file.js";

/**
 * Template T12: DEPLOY FROM FILE (design section 3; Omar G2). The release step turns the agent file into a Foundry
 * Agents API "create agent version" request, sends it under the deploy identity (Foundry User on the project only),
 * then READS BACK the live version and compares it with what was sent. The deploy fails unless the live version has
 * the same model, instructions and tools (for MCP tools also the server address and the allowed tool list, F4), and
 * the guardrail the file names (G2: a missing guardrail means no filtering at all for Claude, so the file alone is
 * not enough). The returned record goes into the deploy log.
 *
 * F1 (Omar's T12 review): when the read-back REFUSES the new version (it does not match, or it cannot be read), the
 * deploy rolls back AUTOMATICALLY: it reads the previous version, checks that it carries a platform guardrail, posts
 * its definition again as a new version, reads that back, and logs the rollback (`log`). The deploy still fails, with
 * the rollback in the error. A previous version without a platform guardrail is never restored.
 *
 * Pre-UAT (Omar, Dec 2026): every release RECORDS the last good version (`lastGoodVersion` in the deploy record and in
 * the rollback event), and a rollback restores THAT recorded version (`previousVersion`, read from the deploy log with
 * `deployLogState`). A version the deploy log shows as refused earlier (`refusedVersions`) is never restored. Looking
 * for "the highest earlier version Foundry lists" is a dev-only fallback: in qa, uat and prod a rollback without a
 * recorded version restores nothing and says so (the refused version stays; a person fixes it).
 *
 * F3 (Omar's PR #62 review): the deploy record and the rollback event carry the PROJECT ENDPOINT they were made in, and
 * `deployLogState` given a `projectEndpoint` reads only that project's entries (an entry with no endpoint, or another
 * one, is skipped), so a rollback never restores a version recorded in another Foundry project.
 *
 * API shapes. Seen live in the dev rehearsal (9 Dec 2026), api-version 2025-11-15-preview:
 *   - POST {projectEndpoint}/agents/{name}/versions?api-version={apiVersion} with
 *     { description, metadata, definition: { kind: "prompt", model, instructions, tools, rai_config } }
 *     answering { name, version, definition, ... };
 *   - GET  {projectEndpoint}/agents/{name}/versions/{version}?api-version={apiVersion} (the read-back);
 *   - rai_config: { rai_policy_name } assigns the guardrail at agent level, and it must be the FULLY-QUALIFIED RAI
 *     policy ARM id `{foundryAccountId}/raiPolicies/{guardrail}`: Foundry refuses the bare guardrail name with HTTP 400
 *     ("Provide the fully-qualified RAI policy ARM resource id"), and the read-back returns the full id as sent. So a
 *     live deploy passes `foundryAccountId` (the dev release takes it from the committed dev-target.json).
 * Still [verify] (not covered by that run, whose agent had no tools):
 *   - GET  {projectEndpoint}/agents/{name}/versions?api-version={apiVersion} answering { data: [{ version }] } (the
 *     list, used only in dev to find the previous version for a rollback);
 *   - whether a new version is the one callers get at once, or the agent needs a pointer moved: if a pointer exists,
 *     the rollback should move it back instead of posting a copy;
 *   - tool shapes: mcp { type, server_label, server_url, require_approval, allowed_tools, project_connection_id },
 *     openapi { type, openapi: { name, description, spec, auth } }, azure_ai_search { type, azure_ai_search: {
 *     indexes: [{ project_connection_id, index_name }] } };
 *   - the token audience https://ai.azure.com (scope https://ai.azure.com/.default).
 * No live call is made from tests: the HTTP client is passed in.
 */

export const DEFAULT_API_VERSION = "2025-11-15-preview"; // seen live in the dev rehearsal (9 Dec 2026)
export const TOKEN_SCOPE = "https://ai.azure.com/.default"; // [verify]

/**
 * A Foundry (Cognitive Services) account as its ARM resource id:
 * /subscriptions/<guid>/resourceGroups/<group>/providers/Microsoft.CognitiveServices/accounts/<account>. ARM ids are
 * case-insensitive. Nothing may follow the account name (no trailing slash, no child resource).
 */
export const FOUNDRY_ACCOUNT_ID =
  /^\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.CognitiveServices\/accounts\/[A-Za-z0-9][A-Za-z0-9-]{1,63}$/i;

/** Why `id` cannot be used as the Foundry account id (undefined: it can). */
export function foundryAccountIdProblem(id: unknown): string | undefined {
  if (id === undefined || id === null || id === "")
    return "no Foundry account id (foundryAccountId) is recorded: Foundry takes the guardrail only as its full ARM id, <account id>/raiPolicies/<guardrail>";
  if (typeof id !== "string" || !FOUNDRY_ACCOUNT_ID.test(id))
    return `foundryAccountId ${JSON.stringify(id)} is not a Foundry account ARM id (/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.CognitiveServices/accounts/<account>)`;
  return undefined;
}

/** The fully-qualified RAI policy id Foundry takes in rai_config.rai_policy_name (seen live, 9 Dec 2026). */
export const raiPolicyId = (foundryAccountId: string, guardrail: string): string => `${foundryAccountId}/raiPolicies/${guardrail}`;

/** The live guardrail is the one sent: a full ARM id is compared without letter case (ARM ids are case-insensitive). */
const sameGuardrail = (live: unknown, sent: string): boolean =>
  typeof live === "string" && (sent.startsWith("/") ? live.toLowerCase() === sent.toLowerCase() : live === sent);

/** The only environment where a rollback may look for a previous version in Foundry's list (no recorded version). */
export const LIST_FALLBACK_ENVIRONMENTS: readonly Environment[] = ["dev"];

export interface HttpResponse {
  status: number;
  body: unknown;
}
export interface HttpClient {
  request(method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown): Promise<HttpResponse>;
}

export interface CreateVersionRequest {
  method: "POST";
  url: string;
  body: {
    description: string;
    metadata: Record<string, string>;
    definition: {
      kind: "prompt";
      model: string;
      instructions: string;
      tools: Array<Record<string, unknown>>;
      rai_config: { rai_policy_name: string };
    };
  };
}

function toolDefinition(t: AgentTool): Record<string, unknown> {
  if (t.type === "mcp") {
    return {
      type: "mcp",
      server_label: t.name.replace(/-/g, "_"),
      server_url: t.server_url,
      require_approval: t.require_approval,
      ...(t.allowed_tools ? { allowed_tools: t.allowed_tools } : {}),
      ...(t.connection ? { project_connection_id: t.connection } : {}),
    };
  }
  const auth = t.auth === "agent" ? { type: "managed_identity", security_scheme: { audience: t.audience } } : { type: "anonymous" };
  return { type: "openapi", openapi: { name: t.name.replace(/-/g, "_"), description: t.description, spec: t.spec, auth } };
}

function knowledgeDefinition(knowledge: string[]): Array<Record<string, unknown>> {
  if (!knowledge.length) return [];
  const indexes = knowledge.map((k) => {
    const [connection, index] = k.split("/");
    return { project_connection_id: connection, index_name: index };
  });
  return [{ type: "azure_ai_search", azure_ai_search: { indexes } }];
}

/** A project endpoint as it is recorded and compared: trimmed, with no trailing slash. */
export const normaliseEndpoint = (s: string): string => s.trim().replace(/\/+$/, "");

const versionsUrl = (projectEndpoint: string, agent: string, apiVersion: string, version?: string) =>
  `${projectEndpoint.replace(/\/+$/, "")}/agents/${encodeURIComponent(agent)}/versions${version === undefined ? "" : `/${encodeURIComponent(version)}`}?api-version=${encodeURIComponent(apiVersion)}`;

/**
 * The create-version request. With `foundryAccountId` (every live deploy), the guardrail is sent as its full RAI policy
 * ARM id; without it, as the bare name, which Foundry refuses live (kept only for callers that make no live call).
 */
export function buildCreateVersionRequest(agent: AgentFile, projectEndpoint: string, apiVersion = DEFAULT_API_VERSION, foundryAccountId?: string): CreateVersionRequest {
  if (foundryAccountId !== undefined) {
    const problem = foundryAccountIdProblem(foundryAccountId);
    if (problem) throw new Error(problem);
  }
  return {
    method: "POST",
    url: versionsUrl(projectEndpoint, agent.name, apiVersion),
    body: {
      description: agent.description,
      metadata: { source: "t12-agent-file", instructions_sha256: instructionsSha256(agent) },
      definition: {
        kind: "prompt",
        model: agent.model,
        instructions: agent.instructions,
        tools: [...agent.tools.map(toolDefinition), ...knowledgeDefinition(agent.knowledge)],
        rai_config: { rai_policy_name: foundryAccountId === undefined ? agent.guardrail : raiPolicyId(foundryAccountId, agent.guardrail) },
      },
    },
  };
}

/** What goes into the deploy log. */
export interface DeployRecord {
  agent: string;
  version: string;
  environment: Environment;
  /** F3 (PR #62): the Foundry project this version lives in (normalised); deployLogState filters on it. */
  projectEndpoint: string;
  model: string;
  guardrail: string;
  instructionsSha256: string;
  tools: string[];
  warnings: string[];
  deployedAt: string;
  /** The last good version after this release (this version): the next release's `previousVersion`. */
  lastGoodVersion: string;
  /** The last good version before this release, as the deploy log gave it (absent when none was given). */
  previousVersion?: string;
}

/** F1: what the automatic rollback did after a refused read-back (also written to the deploy log). */
export interface RollbackRecord {
  /** The refused version. */
  refusedVersion: string;
  /** The earlier version whose definition was restored (when one was found). */
  restoredVersion?: string;
  /** The new version that carries the restored definition (when the rollback posted it). */
  asVersion?: string;
  ok: boolean;
  detail: string;
}

export class DeployRefused extends Error {
  constructor(
    message: string,
    /** Set when the read-back refused a version that had already been created (F1). */
    readonly rollback?: RollbackRecord,
  ) {
    super(message);
    this.name = "DeployRefused";
  }
}

const sortedOrNull = (v: unknown) => (Array.isArray(v) ? [...(v as unknown[]).map(String)].sort() : null);

/** Differences between what was sent and what Foundry reports for the live version (empty: they match). */
export function compareLive(sent: CreateVersionRequest["body"]["definition"], live: unknown): string[] {
  const d = ((live as { definition?: unknown } | null)?.definition ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  const liveGuardrail = (d.rai_config as { rai_policy_name?: unknown } | undefined)?.rai_policy_name;
  if (!sameGuardrail(liveGuardrail, sent.rai_config.rai_policy_name))
    problems.push(`the live agent's guardrail is ${liveGuardrail === undefined ? "not set" : String(liveGuardrail)}, not ${sent.rai_config.rai_policy_name} (G2: without it Claude has no content filtering)`);
  if (d.model !== sent.model) problems.push(`the live model is ${String(d.model)}, not ${sent.model}`);
  if (d.instructions !== sent.instructions) problems.push("the live instructions differ from instructions.md");
  // F4: an MCP tool is also compared on its server address and its allowed tool list (absent stays absent) [verify
  // whether Foundry echoes an unset allowed_tools as absent, null or []].
  const key = (t: Record<string, unknown>) =>
    JSON.stringify([t.type, t.server_label ?? (t.openapi as { name?: unknown } | undefined)?.name ?? null, t.require_approval ?? null, t.server_url ?? null, sortedOrNull(t.allowed_tools)]);
  const sentTools = sent.tools.map(key).sort();
  const liveTools = (Array.isArray(d.tools) ? (d.tools as Array<Record<string, unknown>>) : []).map(key).sort();
  if (JSON.stringify(sentTools) !== JSON.stringify(liveTools)) problems.push(`the live tools differ: sent ${sentTools.join(" ")}, live ${liveTools.join(" ")}`);
  return problems;
}

export interface DeployOptions extends Omit<ValidateOptions, "environment"> {
  agent: AgentFile;
  environment: Environment;
  projectEndpoint: string;
  http: HttpClient;
  /** A bearer token for TOKEN_SCOPE, for the deploy identity. */
  token: () => Promise<string>;
  apiVersion?: string;
  /**
   * The ARM id of the Foundry account the project lives in (see FOUNDRY_ACCOUNT_ID). The guardrail is sent, read back
   * and (on a rollback) accepted only as `<this id>/raiPolicies/<guardrail>`. Every live deploy passes it: Foundry
   * refuses a bare guardrail name. An id that is given but not an accounts ARM id is refused before any call.
   */
  foundryAccountId?: string;
  now?: () => Date;
  /**
   * F1: the last good version this environment's deploy log records (`deployLogState(...).lastGoodVersion`). A rollback
   * restores exactly this version. Required for a rollback in qa, uat and prod; only in dev, when it is absent, is
   * Foundry's version list used instead.
   */
  previousVersion?: string;
  /** The versions this environment's deploy log shows as refused (`deployLogState(...).refusedVersions`): never restored. */
  refusedVersions?: readonly string[];
  /** F1: the deploy log; the rollback writes one event here (no token, ever). */
  log?: (event: Record<string, unknown>) => void;
}

/** What the deploy log says for one agent in one environment: the last good version and the versions refused. */
export interface DeployLogState {
  lastGoodVersion?: string;
  refusedVersions: string[];
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined);

/** The dev release's event for a version that deployed but did not answer its smoke question (dev-release.ts, F2). */
export const NOT_WORKING_EVENT = "t12.dev_release.not_working";

/**
 * Reads the deploy log (oldest first): deploy records (as `deployAgent` returns them) and rollback events (as it logs
 * them). A good deploy sets the last good version; a successful rollback sets it to the version that restored it; every
 * refused version is remembered and is never the last good version. A version the dev release logged as not working
 * (it deployed but did not answer) is remembered as refused too, so a rollback never restores it.
 *
 * F3 (PR #62): with `projectEndpoint`, only entries recorded for that project are read; an entry with no endpoint or
 * another endpoint is skipped. Without it (older callers), entries are matched on agent and environment only.
 */
export function deployLogState(entries: ReadonlyArray<Record<string, unknown>>, scope: { agent: string; environment: Environment; projectEndpoint?: string }): DeployLogState {
  let lastGood: string | undefined;
  const refused: string[] = [];
  const project = scope.projectEndpoint === undefined ? undefined : normaliseEndpoint(scope.projectEndpoint);
  for (const e of entries) {
    if (e.agent !== scope.agent || e.environment !== scope.environment) continue;
    if (project !== undefined && (typeof e.projectEndpoint !== "string" || normaliseEndpoint(e.projectEndpoint) !== project)) continue;
    if (e.event === NOT_WORKING_EVENT) {
      const r = text(e.version);
      if (r && !refused.includes(r)) refused.push(r);
      continue;
    }
    if (e.event === "t12.deploy.rolled_back" || e.event === "t12.deploy.rollback_failed") {
      const r = text(e.refusedVersion);
      if (r && !refused.includes(r)) refused.push(r);
      if (e.event === "t12.deploy.rolled_back") lastGood = text(e.asVersion) ?? lastGood;
      continue;
    }
    if (e.event !== undefined) continue;
    const good = text(e.lastGoodVersion) ?? text(e.version);
    if (good) lastGood = good;
  }
  return { lastGoodVersion: lastGood && !refused.includes(lastGood) ? lastGood : undefined, refusedVersions: refused };
}

/**
 * Dev only: the highest numeric version below `refused` in a version list answer ({ data } or { value }) [verify the
 * shape], skipping every version in `skip` and every version a listed rollback names as refused (metadata.refused_version).
 */
function previousFromList(body: unknown, refused: string, skip: ReadonlySet<string>): string | undefined {
  const b = (body ?? {}) as { data?: unknown; value?: unknown };
  const items = (Array.isArray(b.data) ? b.data : Array.isArray(b.value) ? b.value : []) as Array<{ version?: unknown; metadata?: { refused_version?: unknown } } | null>;
  const below = Number(refused);
  if (!Number.isFinite(below)) return undefined;
  const never = new Set(skip);
  for (const x of items) {
    const r = text(x?.metadata?.refused_version);
    if (r) never.add(String(Number(r)));
  }
  const earlier = items
    .map((x) => Number(x?.version))
    .filter((n) => Number.isFinite(n) && n < below && !never.has(String(n)))
    .sort((a, b2) => b2 - a);
  return earlier.length ? String(earlier[0]) : undefined;
}

/** F1: restores the recorded previous version's definition as a new version, and reads it back. Never throws. */
async function rollBack(o: DeployOptions, apiVersion: string, auth: Record<string, string>, refused: string): Promise<RollbackRecord> {
  const allowed = o.allowedGuardrails ?? [DEFAULT_GUARDRAIL];
  const stays = `version ${refused} is still in Foundry: fix the agent file and deploy again, or delete it`;
  const refusedBefore = new Set((o.refusedVersions ?? []).map(String));
  try {
    let previous = o.previousVersion;
    if (previous === undefined) {
      if (!LIST_FALLBACK_ENVIRONMENTS.includes(o.environment))
        return { refusedVersion: refused, ok: false, detail: `no recorded last good version for ${o.environment}, so nothing was restored (Foundry's version list is used in dev only); ${stays}` };
      const list = await o.http.request("GET", versionsUrl(o.projectEndpoint, o.agent.name, apiVersion), auth, undefined);
      previous = list.status === 200 ? previousFromList(list.body, refused, refusedBefore) : undefined;
    }
    if (previous === undefined || previous === refused) return { refusedVersion: refused, ok: false, detail: `no previous version to roll back to; ${stays}` };
    if (refusedBefore.has(previous))
      return { refusedVersion: refused, ok: false, detail: `version ${previous} was refused in an earlier release, so it is never restored; ${stays}` };

    const prev = await o.http.request("GET", versionsUrl(o.projectEndpoint, o.agent.name, apiVersion, previous), auth, undefined);
    const definition = (prev.body as { definition?: unknown } | null)?.definition as CreateVersionRequest["body"]["definition"] | undefined;
    if (prev.status !== 200 || !definition || typeof definition !== "object")
      return { refusedVersion: refused, restoredVersion: previous, ok: false, detail: `could not read version ${previous} (HTTP ${prev.status})` };
    // With an account id, only this account's full RAI policy id of a platform guardrail counts (what Foundry stores).
    const accepted = o.foundryAccountId === undefined ? allowed : allowed.map((g) => raiPolicyId(o.foundryAccountId as string, g));
    const guardrail = (definition.rai_config as { rai_policy_name?: unknown } | undefined)?.rai_policy_name;
    if (typeof guardrail !== "string" || !accepted.some((g) => sameGuardrail(guardrail, g)))
      return { refusedVersion: refused, restoredVersion: previous, ok: false, detail: `version ${previous} has no platform guardrail (G2), so it was not restored` };

    const body = {
      description: `Rollback: restores version ${previous} after version ${refused} was refused at read-back`,
      metadata: { source: "t12-rollback", restores_version: previous, refused_version: refused },
      definition,
    };
    const created = await o.http.request("POST", versionsUrl(o.projectEndpoint, o.agent.name, apiVersion), { ...auth, "content-type": "application/json" }, body);
    const asVersion = (created.body as { version?: unknown } | null)?.version;
    if (created.status < 200 || created.status >= 300 || (typeof asVersion !== "string" && typeof asVersion !== "number"))
      return { refusedVersion: refused, restoredVersion: previous, ok: false, detail: `posting version ${previous} again failed (HTTP ${created.status})` };

    const back = await o.http.request("GET", versionsUrl(o.projectEndpoint, o.agent.name, apiVersion, String(asVersion)), auth, undefined);
    const problems = back.status === 200 ? compareLive(definition, back.body) : [`HTTP ${back.status}`];
    if (problems.length)
      return { refusedVersion: refused, restoredVersion: previous, asVersion: String(asVersion), ok: false, detail: `the restored version ${String(asVersion)} does not read back as version ${previous}: ${problems.join("; ")}` };
    return { refusedVersion: refused, restoredVersion: previous, asVersion: String(asVersion), ok: true, detail: `rolled back: version ${String(asVersion)} restores version ${previous}` };
  } catch (e) {
    return { refusedVersion: refused, ok: false, detail: `the rollback failed: ${(e as Error).message}` };
  }
}

export async function deployAgent(o: DeployOptions): Promise<DeployRecord> {
  const v = validateAgent(o.agent, { environment: o.environment, allowedModels: o.allowedModels, allowedGuardrails: o.allowedGuardrails });
  if (v.errors.length) throw new DeployRefused(`agent file refused:\n  ${v.errors.join("\n  ")}`);
  if (o.foundryAccountId !== undefined) {
    const problem = foundryAccountIdProblem(o.foundryAccountId);
    if (problem) throw new DeployRefused(`deploy refused: ${problem}`);
  }

  const apiVersion = o.apiVersion ?? DEFAULT_API_VERSION;
  const req = buildCreateVersionRequest(o.agent, o.projectEndpoint, apiVersion, o.foundryAccountId);
  const headers = { authorization: `Bearer ${await o.token()}`, "content-type": "application/json" };

  const created = await o.http.request("POST", req.url, headers, req.body);
  if (created.status < 200 || created.status >= 300) throw new DeployRefused(`create agent version failed: HTTP ${created.status}`);
  const version = (created.body as { version?: unknown } | null)?.version;
  if (typeof version !== "string" && typeof version !== "number") throw new DeployRefused("create agent version answered without a version");

  const readUrl = versionsUrl(o.projectEndpoint, o.agent.name, apiVersion, String(version));
  const auth = { authorization: headers.authorization };
  const live = await o.http.request("GET", readUrl, auth, undefined);
  let refusal: string | undefined;
  if (live.status !== 200) refusal = `read-back of version ${String(version)} failed: HTTP ${live.status}`;
  else {
    const problems = compareLive(req.body.definition, live.body);
    if (problems.length) refusal = `read-back of version ${String(version)} does not match the agent file:\n  ${problems.join("\n  ")}`;
  }
  if (refusal) {
    // F1: the refused version may already be what callers get, so put the previous one back straight away.
    const rollback = await rollBack(o, apiVersion, auth, String(version));
    // The last good version after this release: the restored copy when the rollback worked, else the recorded one.
    const lastGoodVersion = rollback.ok ? rollback.asVersion : o.previousVersion;
    o.log?.({
      event: rollback.ok ? "t12.deploy.rolled_back" : "t12.deploy.rollback_failed",
      agent: o.agent.name,
      environment: o.environment,
      projectEndpoint: normaliseEndpoint(o.projectEndpoint),
      refusedVersion: rollback.refusedVersion,
      restoredVersion: rollback.restoredVersion,
      asVersion: rollback.asVersion,
      lastGoodVersion,
      reason: refusal,
      detail: rollback.detail,
      at: (o.now ?? (() => new Date()))().toISOString(),
    });
    throw new DeployRefused(`${refusal}\n  rollback: ${rollback.detail}`, rollback);
  }

  return {
    agent: o.agent.name,
    version: String(version),
    environment: o.environment,
    projectEndpoint: normaliseEndpoint(o.projectEndpoint),
    model: o.agent.model,
    guardrail: o.agent.guardrail,
    instructionsSha256: instructionsSha256(o.agent),
    tools: o.agent.tools.map((t) => t.name),
    warnings: v.warnings,
    deployedAt: (o.now ?? (() => new Date()))().toISOString(),
    lastGoodVersion: String(version),
    ...(o.previousVersion !== undefined ? { previousVersion: o.previousVersion } : {}),
  };
}
