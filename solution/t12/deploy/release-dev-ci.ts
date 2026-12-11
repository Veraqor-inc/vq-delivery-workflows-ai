import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkAgentFolder, checkCases, checkJunit, ciRequestAndApproval, parseCiArgs, parseDeployLog, readEngineRelease, type CiArgs } from "./ci-release.js";
import { devRelease, DevReleaseRefused } from "./dev-release.js";
import { TOKEN_SCOPE, type HttpClient } from "./foundry-deploy.js";
import { readCommittedDevTarget } from "./rehearse-options.js";

/**
 * Template T12: the command the platform's workflows run (from the platform checkout at the pinned commit, never from
 * the solution repository). Dev only. The runner (tsx) is installed first with
 * `npm ci --ignore-scripts --prefix solution/t12`, from the committed solution/t12/package-lock.json.
 *
 *   solution/t12/node_modules/.bin/tsx solution/t12/deploy/release-dev-ci.ts check --agent <folder> [--report <file>]
 *       release/check.yml (published as t12-check.yml), on every pull request: the agent folder passes the dev
 *       checks. No call, no identity.
 *   solution/t12/node_modules/.bin/tsx solution/t12/deploy/release-dev-ci.ts release --agent <folder> --release <file> --endpoint <url>
 *       release/deploy.yml (published as t12-deploy.yml), after a merge to main: the same devRelease as the manual rehearsal, with the agent files
 *       from the attested release, the request and approval from the engine's merge-card record for this commit
 *       (GITHUB_SHA), and the platform's committed dev-target.json (F1). Options --log and --out as the rehearsal.
 *       The Foundry account whose guardrail is sent (`foundryAccountId`, as a full RAI policy ARM id) comes from that
 *       same committed file, exactly as in the rehearsal: there is no option and no engine value for it.
 *
 * The token comes from the job's Azure CLI sign-in (OIDC, done by deploy.yml); it is held in memory and never written
 * or printed. Exit codes: 0 working agent (or check passed), 1 refused or failed, 2 deployed but the agent did not
 * answer (no deploy record is written then, F2).
 */

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

let args: CiArgs;
try {
  args = parseCiArgs(process.argv.slice(2));
} catch (e) {
  fail((e as Error).message);
}

const folder = checkAgentFolder(args.agent);
if (args.report) {
  mkdirSync(dirname(args.report), { recursive: true });
  writeFileSync(args.report, checkJunit(checkCases(folder)));
}
for (const w of folder.warnings) console.log(`warning: ${w}`);
if (!folder.agent || folder.problems.length) fail(`agent folder refused:\n  ${folder.problems.join("\n  ")}`);
const agent = folder.agent;
console.log(`agent ${agent.name}, files ${folder.agentSha256}`);

if (args.command === "check") {
  console.log("check passed: the agent folder is ready for a dev deploy");
  process.exit(0);
}

const commit = process.env.GITHUB_SHA ?? "";
const engine = readEngineRelease(JSON.parse(readFileSync(args.release as string, "utf8")), commit);
if (!engine.release) fail(`the engine's release record is refused:\n  ${engine.problems.join("\n  ")}`);
const { request, approval } = ciRequestAndApproval(engine.release, agent);
const committed = readCommittedDevTarget();
console.log(`dev target ${committed.file}, ${committed.sha256}`);

let cachedToken: string | undefined;
async function token(): Promise<string> {
  if (!cachedToken) {
    const out = execFileSync("az", ["account", "get-access-token", "--scope", TOKEN_SCOPE, "--query", "accessToken", "-o", "tsv"], { encoding: "utf8" });
    cachedToken = out.trim();
    if (!cachedToken) throw new Error("az returned no token: the job is not signed in");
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

let logEntries: Record<string, unknown>[];
try {
  logEntries = existsSync(args.log) ? parseDeployLog(readFileSync(args.log, "utf8")) : [];
} catch (e) {
  fail(`the deploy log is refused: ${(e as Error).message}`);
}
const log = (entry: Record<string, unknown>) => appendFileSync(args.log, `${JSON.stringify(entry)}\n`);

try {
  const result = await devRelease({ request, approval, agent, target: committed.target, projectEndpoint: args.endpoint as string, http, token, logEntries, log, devTargetSha256: committed.sha256 });
  writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`deployed ${result.deploy.agent} version ${result.deploy.version} to dev (${result.deploy.projectEndpoint}); asked by ${result.requestedBy}, approved by ${result.approvedBy} (card ${result.approvalCardId})`);
  console.log(`smoke question: ${result.probe.question}`);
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
