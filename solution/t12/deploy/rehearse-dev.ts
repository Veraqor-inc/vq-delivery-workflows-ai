import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadAgentDir } from "./agent-file.js";
import { checkDevRelease, devRelease, DevReleaseRefused, type AgentRequest, type ReleaseApproval } from "./dev-release.js";
import { foundryAccountIdProblem, raiPolicyId, TOKEN_SCOPE, type HttpClient } from "./foundry-deploy.js";
import { parseRehearsalArgs, readCommittedDevTarget, type RehearsalArgs } from "./rehearse-options.js";

/**
 * Template T12: the LIVE DEV REHEARSAL, run by hand by the person the environment owner names (steps in
 * templates/solution/t12/rehearsal/README.md). Dev only, synthetic data only.
 *
 *   npx tsx@4.19.2 templates/solution/t12/deploy/rehearse-dev.ts --request <file> --endpoint <url> --dry-run
 *   npx tsx@4.19.2 templates/solution/t12/deploy/rehearse-dev.ts --request <file> --approval <file> --endpoint <url>
 *
 * Options: --agent <folder> (default: rehearsal/agent), --log <file> (default: t12-dev-deploy-log.jsonl),
 * --out <file> (default: t12-dev-rehearsal-result.json). The dev target is always the committed
 * rehearsal/dev-target.json (Omar's PR #62 review, F1): there is no option to use another file, and the sha256 of the
 * file read is written in the approved log entry and printed. The guardrail is sent as its full ARM id in the Foundry
 * account that file names (`foundryAccountId`, live trial 9 Dec 2026); while it is missing or not an accounts ARM id,
 * the dry run lists it and the release refuses before any call (checkDevRelease).
 *
 * The token comes from the Azure CLI sign-in of whoever runs it (`az account get-access-token`); it is held in memory
 * for this run only and never written or printed. Exit codes: 0 working agent, 1 refused or failed, 2 deployed but the
 * agent did not answer (no deploy record is written then: the last good version stays as it was).
 */

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseOrFail(argv: string[]): RehearsalArgs {
  try {
    return parseRehearsalArgs(argv);
  } catch (e) {
    fail((e as Error).message);
  }
}

const args = parseOrFail(process.argv.slice(2));

if (!args.request) fail("--request <file> is required (copy rehearsal/request.sample.json)");
if (!args.endpoint) fail("--endpoint <url> is required (the dev project endpoint listed in dev-target.json)");
const endpoint = args.endpoint;

const request = readJson(args.request) as AgentRequest;
const approval = args.approval ? (readJson(args.approval) as ReleaseApproval) : undefined;
const committed = readCommittedDevTarget();
const target = committed.target;
const loaded = loadAgentDir(args.agent);
if (!loaded.agent || loaded.errors.length) fail(`agent folder refused:\n  ${loaded.errors.join("\n  ")}`);
const agent = loaded.agent;
console.log(`dev target ${committed.file}, ${committed.sha256}`);
const accountProblem = foundryAccountIdProblem(target.foundryAccountId);
console.log(accountProblem ? `guardrail: refused, ${accountProblem}` : `guardrail ${raiPolicyId(target.foundryAccountId as string, agent.guardrail)}`);

if (args.dryRun) {
  // No call at all: shows the hash the approver approves, and every reason the release would be refused today.
  const check = checkDevRelease({ request, approval, agent, target, projectEndpoint: endpoint });
  console.log(`agent ${agent.name}, files ${check.agentSha256}`);
  for (const w of check.warnings) console.log(`warning: ${w}`);
  for (const p of check.problems) console.log(`would refuse: ${p}`);
  process.exit(check.problems.length ? 1 : 0);
}

let cachedToken: string | undefined;
async function token(): Promise<string> {
  if (!cachedToken) {
    // Fixed arguments only; the shell is needed on Windows, where az is a .cmd file.
    const out = execFileSync("az", ["account", "get-access-token", "--scope", TOKEN_SCOPE, "--query", "accessToken", "-o", "tsv"], {
      encoding: "utf8",
      shell: process.platform === "win32",
    });
    cachedToken = out.trim();
    if (!cachedToken) throw new Error("az returned no token: sign in with az login first");
  }
  return cachedToken;
}

const http: HttpClient = {
  async request(method, url, headers, body) {
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // Not JSON: keep the text as it is.
    }
    return { status: res.status, body: parsed };
  },
};

const logFile = args.log;
const logEntries = existsSync(logFile)
  ? readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  : [];
const log = (entry: Record<string, unknown>) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);

try {
  const result = await devRelease({ request, approval, agent, target, projectEndpoint: endpoint, http, token, logEntries, log, devTargetSha256: committed.sha256 });
  writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`deployed ${result.deploy.agent} version ${result.deploy.version} to dev (${result.deploy.projectEndpoint}); asked by ${result.requestedBy}, approved by ${result.approvedBy} (card ${result.approvalCardId})`);
  console.log(`smoke question: ${result.probe.question}`);
  console.log(`answer (HTTP ${result.probe.status}): ${result.probe.answer || "(none)"}`);
  console.log(
    result.working
      ? `WORKING: the agent answered; last good version is now ${result.deploy.version}`
      : `NOT WORKING: ${result.probe.detail}; last good version stays ${result.lastGoodVersion ?? "(none)"}`,
  );
  process.exit(result.working ? 0 : 2);
} catch (e) {
  if (e instanceof DevReleaseRefused) fail(e.message);
  fail(`dev release failed: ${(e as Error).message}`);
}
