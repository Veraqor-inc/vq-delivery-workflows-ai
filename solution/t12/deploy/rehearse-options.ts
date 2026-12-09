import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readDevTarget, type DevTarget } from "./dev-release.js";

/**
 * Template T12: the options of the live dev rehearsal command (rehearse-dev.ts), kept here so they can be tested
 * without running the command.
 *
 * F1 (Omar's PR #62 review): there is NO option to point the rehearsal at another dev target file. It always reads the
 * committed rehearsal/dev-target.json, which changes only in a reviewed pull request, and the sha256 of exactly the
 * bytes it read goes into the approved log entry.
 *
 * F5: the default deploy log and result file names below are in the repository's .gitignore.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const REHEARSAL_DIR = resolve(here, "..", "rehearsal");
/** The only dev target a rehearsal uses: the committed file. */
export const DEV_TARGET_FILE = join(REHEARSAL_DIR, "dev-target.json");
export const DEFAULT_AGENT_DIR = join(REHEARSAL_DIR, "agent");
export const DEFAULT_LOG_FILE = "t12-dev-deploy-log.jsonl";
export const DEFAULT_RESULT_FILE = "t12-dev-rehearsal-result.json";

export interface RehearsalArgs {
  request?: string;
  approval?: string;
  endpoint?: string;
  agent: string;
  log: string;
  out: string;
  dryRun: boolean;
}

/** Reads the command line. Unknown options are refused; the removed target option is refused with its reason. */
export function parseRehearsalArgs(argv: readonly string[]): RehearsalArgs {
  if (argv.some((a) => a === "--target" || a.startsWith("--target=")))
    throw new Error("--target is not accepted: the rehearsal always uses the committed rehearsal/dev-target.json (change it in a reviewed pull request)");
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      request: { type: "string" },
      approval: { type: "string" },
      endpoint: { type: "string" },
      agent: { type: "string" },
      log: { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  return {
    request: values.request,
    approval: values.approval,
    endpoint: values.endpoint,
    agent: values.agent ?? DEFAULT_AGENT_DIR,
    log: values.log ?? DEFAULT_LOG_FILE,
    out: values.out ?? DEFAULT_RESULT_FILE,
    dryRun: values["dry-run"] === true,
  };
}

export interface CommittedDevTarget {
  file: string;
  /** `sha256:<hex>` of the file's bytes exactly as read. */
  sha256: string;
  target: DevTarget;
}

/** Reads the committed dev-target.json once, and returns the target with the sha256 of those same bytes. */
export function readCommittedDevTarget(): CommittedDevTarget {
  const bytes = readFileSync(DEV_TARGET_FILE);
  const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const target = readDevTarget(JSON.parse(bytes.toString("utf8")));
  return { file: DEV_TARGET_FILE, sha256, target };
}
