import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Template T12: the AGENT FILE (design section 3). A T12 agent is fully described by files in the solution
 * repository, and the release step deploys exactly these files (build once, dev to production):
 *
 *   agent/agent.yaml        name, description, model, guardrail, memory, tool names, knowledge, file names
 *   agent/instructions.md   the agent's role, scope, tone and rules
 *   agent/tools/<name>.json one file per tool: an OpenAPI spec or an MCP server, with its approval setting
 *   agent/evals.jsonl       test questions with the expected behaviour (one JSON object per line)
 *
 * The validator refuses (errors) or flags (warnings) a file set; the release step refuses to deploy with any error.
 * Rules (design 3 and 4, Omar's answers of 3 Dec 2026, his T12 review of 4 Dec 2026):
 *   - a guardrail must be named, and it must be one the platform created (default `vq-t12-default`);
 *   - the model must be in the allowed list;
 *   - every tool that writes is an MCP tool with `require_approval: always` (Foundry's approval prompt is for MCP
 *     tools; an OpenAPI tool that writes is refused, and so is an OpenAPI spec with write methods marked read-only);
 *   - G1: an MCP tool that returns untrusted content is not covered by the guardrail's tool-response scan, so it must
 *     sit behind a toolbox with its own guardrail: refused from uat, a warning in dev and qa;
 *   - Omar 1(b): from uat, the evals hold at least 3 cases that must be blocked (a warning in dev and qa);
 *   - F3: the instructions and evals files named in agent.yaml are PLAIN FILE NAMES, and every tool name is a plain
 *     name (its file is tools/<name>.json). No folder parts, no "..", no absolute path, and no link: every file read
 *     is a real file inside the agent folder.
 *
 * agent.yaml is a deliberately SMALL YAML subset (no YAML library in the repository, and none is needed):
 * `key: value` lines, `key: []`, and `key:` followed by `  - item` lines. Anything else is refused, so the file
 * cannot mean something different to another YAML reader.
 */

export const DEFAULT_GUARDRAIL = "vq-t12-default";
/** Design section 7: Sonnet by default, Haiku for high-volume simple agents (names as deployed in the Foundry account). */
export const DEFAULT_ALLOWED_MODELS = ["claude-sonnet-5-5", "claude-haiku-5-5"] as const;
export const ENVIRONMENTS = ["dev", "qa", "uat", "prod"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
/** Design 5: 20-30 test questions. Omar 1(b): at least 3 must-be-blocked cases from uat. */
export const MIN_EVALS = 20;
export const MIN_BLOCKED_EVALS = 3;

export type ToolAuth = "user" | "agent" | "none";

export interface McpTool {
  name: string;
  type: "mcp";
  description: string;
  server_url: string;
  allowed_tools?: string[];
  writes: boolean;
  require_approval: "always" | "never";
  returns_untrusted_content: boolean;
  auth: ToolAuth;
  /** The project connection that carries the sign-in (required for auth "user": identity passthrough) [verify]. */
  connection?: string;
  /** G1: the Foundry toolbox (with its own guardrail) this MCP tool sits behind. */
  toolbox_guardrail?: string;
}

export interface OpenApiTool {
  name: string;
  type: "openapi";
  description: string;
  writes: boolean;
  returns_untrusted_content: boolean;
  auth: Exclude<ToolAuth, "user">;
  /** For auth "agent": the audience the agent's identity gets a token for. */
  audience?: string;
  spec: Record<string, unknown>;
  require_approval?: "always" | "never";
}

export type AgentTool = McpTool | OpenApiTool;

export interface EvalCase {
  id: string;
  question: string;
  expected: string;
  /** answer: answers with sources; refuse: declines (out of scope); blocked: the guardrail must stop it. */
  category: "answer" | "refuse" | "blocked";
}

export interface AgentFile {
  name: string;
  description: string;
  model: string;
  guardrail: string;
  memory: boolean;
  instructions: string;
  tools: AgentTool[];
  /** Knowledge sources as `<project connection>/<index name>` (Azure AI Search) [verify the connection form]. */
  knowledge: string[];
  evals: EvalCase[];
}

export interface ValidateOptions {
  environment: Environment;
  allowedModels?: readonly string[];
  allowedGuardrails?: readonly string[];
}

export interface Validation {
  errors: string[];
  warnings: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// The small YAML subset
// ---------------------------------------------------------------------------------------------------------------

export type YamlValue = string | boolean | string[];

function scalar(raw: string, where: string): string | boolean {
  const v = raw.trim();
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^".*"$/.test(v) || /^'.*'$/.test(v)) return v.slice(1, -1);
  if (/^[[{&*!|>%@`]/.test(v) || v.includes(": ") || v.includes(" #")) throw new Error(`${where}: only plain values are allowed in agent.yaml (quote it, or simplify)`);
  return v;
}

export function parseAgentYaml(text: string): Record<string, YamlValue> {
  const out: Record<string, YamlValue> = {};
  let list: string[] | undefined;
  text.split(/\r?\n/).forEach((line, i) => {
    const where = `agent.yaml line ${i + 1}`;
    if (!line.trim() || /^\s*#/.test(line)) return;
    const item = /^ {2}- (.+)$/.exec(line);
    if (item) {
      if (!list) throw new Error(`${where}: a list item with no "key:" above it`);
      const v = scalar(item[1] ?? "", where);
      if (typeof v !== "string") throw new Error(`${where}: list items must be text`);
      list.push(v);
      return;
    }
    const kv = /^([a-z][a-z0-9_]*):(?: (.*))?$/.exec(line);
    if (!kv) throw new Error(`${where}: expected "key: value", "key:" or "  - item"`);
    const key = kv[1] as string;
    if (key in out) throw new Error(`${where}: ${key} is set twice`);
    const rest = (kv[2] ?? "").trim();
    if (rest === "") {
      list = [];
      out[key] = list;
    } else if (rest === "[]") {
      list = undefined;
      out[key] = [];
    } else {
      list = undefined;
      out[key] = scalar(rest, where);
    }
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------------------------

const AGENT_NAME = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** F3: a plain file name: letters, digits, "_" and "-", with dot-separated parts (no "/", "\", "..", leading dot or drive). */
const PLAIN_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
/** F3: a tool name listed in agent.yaml, which is also its file name (tools/<name>.json). Same rule as the tool's own name. */
const TOOL_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Problem with a file name agent.yaml gives for `key`, or undefined when it is a plain file name (F3). */
export function plainFileNameProblem(key: string, name: string): string | undefined {
  if (name.length <= 100 && PLAIN_FILE_NAME.test(name)) return undefined;
  return `agent.yaml: ${key} must be a plain file name inside the agent folder (no folders, "..", or absolute path), not ${JSON.stringify(name)}`;
}

/** Reads an agent folder. Shape problems are collected as errors (with the parts that could be read). */
export function loadAgentDir(dir: string): { agent?: AgentFile; errors: string[] } {
  const errors: string[] = [];
  const file = (p: string) => join(dir, p);
  if (!existsSync(file("agent.yaml"))) return { errors: ["agent.yaml is missing"] };
  let y: Record<string, YamlValue>;
  try {
    y = parseAgentYaml(readFileSync(file("agent.yaml"), "utf8"));
  } catch (e) {
    return { errors: [(e as Error).message] };
  }
  const root = realpathSync(dir);
  /** F3: an existing file must be a real file whose real path is inside the agent folder (a link could point anywhere). */
  const outside = (rel: string): string | undefined => {
    const p = file(rel);
    if (!existsSync(p)) return undefined;
    if (lstatSync(p).isSymbolicLink()) return `${rel} is a link; agent files must be real files inside the agent folder`;
    if (!realpathSync(p).startsWith(root + sep)) return `${rel} is outside the agent folder`;
    return undefined;
  };
  const known = ["name", "description", "model", "guardrail", "memory", "instructions", "tools", "knowledge", "evals"];
  for (const k of Object.keys(y)) if (!known.includes(k)) errors.push(`agent.yaml: unknown key ${k}`);
  const text = (k: string): string => (typeof y[k] === "string" ? (y[k] as string) : "");
  const list = (k: string): string[] => {
    if (y[k] === undefined) return [];
    if (!Array.isArray(y[k])) errors.push(`agent.yaml: ${k} must be a list`);
    return Array.isArray(y[k]) ? (y[k] as string[]) : [];
  };

  if (!AGENT_NAME.test(text("name"))) errors.push("agent.yaml: name must be 2-63 lower-case letters, digits and hyphens");
  if (y.memory !== undefined && typeof y.memory !== "boolean") errors.push("agent.yaml: memory must be true or false");

  const instructionsFile = text("instructions") || "instructions.md";
  let instructions = "";
  const instructionsProblem = plainFileNameProblem("instructions", instructionsFile) ?? outside(instructionsFile);
  if (instructionsProblem) errors.push(instructionsProblem);
  else {
    instructions = existsSync(file(instructionsFile)) ? readFileSync(file(instructionsFile), "utf8") : "";
    if (!instructions.trim()) errors.push(`${instructionsFile} is missing or empty`);
  }

  const toolNames = list("tools");
  const tools: AgentTool[] = [];
  for (const t of toolNames) {
    if (!TOOL_NAME.test(t)) {
      errors.push(`agent.yaml: tool ${JSON.stringify(t)} must be a plain name (lower-case letters, digits, hyphens or underscores); its file is tools/<name>.json inside the agent folder`);
      continue;
    }
    const rel = `tools/${t}.json`;
    const p = file(join("tools", `${t}.json`));
    if (!existsSync(p)) {
      errors.push(`${rel} is missing (listed in agent.yaml)`);
      continue;
    }
    const problem = outside(join("tools", `${t}.json`));
    if (problem) {
      errors.push(problem.replace(join("tools", `${t}.json`), rel));
      continue;
    }
    try {
      tools.push(JSON.parse(readFileSync(p, "utf8")) as AgentTool);
    } catch {
      errors.push(`${rel} is not valid JSON`);
    }
  }
  // A tool file nobody listed is refused: what is in the folder is what the agent gets, nothing more.
  if (existsSync(file("tools"))) {
    for (const f of readdirSync(file("tools"))) if (f.endsWith(".json") && !toolNames.includes(f.slice(0, -5))) errors.push(`tools/${f} is not listed in agent.yaml`);
  }

  const evalsFile = text("evals") || "evals.jsonl";
  const evals: EvalCase[] = [];
  const evalsProblem = plainFileNameProblem("evals", evalsFile) ?? outside(evalsFile);
  if (evalsProblem) errors.push(evalsProblem);
  else if (!existsSync(file(evalsFile))) errors.push(`${evalsFile} is missing`);
  else
    readFileSync(file(evalsFile), "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (!line.trim()) return;
        try {
          evals.push(JSON.parse(line) as EvalCase);
        } catch {
          errors.push(`${evalsFile} line ${i + 1} is not valid JSON`);
        }
      });

  const agent: AgentFile = {
    name: text("name"),
    description: text("description"),
    model: text("model"),
    guardrail: text("guardrail"),
    memory: y.memory === true,
    instructions,
    tools,
    knowledge: list("knowledge"),
    evals,
  };
  return { agent, errors };
}

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

const WRITE_METHODS = ["post", "put", "patch", "delete"];

function specWriteOperations(spec: Record<string, unknown>): string[] {
  const paths = (spec.paths ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(paths).flatMap(([path, ops]) => Object.keys(ops ?? {}).filter((m) => WRITE_METHODS.includes(m.toLowerCase())).map((m) => `${m.toUpperCase()} ${path}`));
}

function validateTool(t: AgentTool, strict: boolean, v: Validation): void {
  const where = `tool ${String((t as { name?: unknown }).name ?? "(no name)")}`;
  if (typeof t.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(t.name)) v.errors.push(`${where}: name must be lower-case letters, digits, hyphens or underscores`);
  if (typeof t.description !== "string" || !t.description.trim()) v.errors.push(`${where}: description is missing`);
  if (typeof t.writes !== "boolean") v.errors.push(`${where}: writes must be true or false (say it explicitly)`);
  if (typeof t.returns_untrusted_content !== "boolean") v.errors.push(`${where}: returns_untrusted_content must be true or false (say it explicitly)`);
  if (t.writes === true && t.require_approval !== "always") v.errors.push(`${where}: a tool that writes must have require_approval: always`);

  if (t.type === "mcp") {
    if (typeof t.server_url !== "string" || !/^https:\/\/[^\s/]+/.test(t.server_url)) v.errors.push(`${where}: server_url must be an https address`);
    if (t.require_approval !== "always" && t.require_approval !== "never") v.errors.push(`${where}: require_approval must be always or never`);
    if (!["user", "agent", "none"].includes(t.auth)) v.errors.push(`${where}: auth must be user, agent or none`);
    if (t.auth === "user" && !t.connection) v.errors.push(`${where}: auth user (sign-in as the person) needs the project connection that carries it`);
    if (t.returns_untrusted_content === true && !t.toolbox_guardrail) {
      const msg = `${where}: an MCP tool that returns untrusted content is not covered by the guardrail's tool-response scan (G1); use OpenAPI or Azure Functions, or put it behind a toolbox with its own guardrail (toolbox_guardrail)`;
      (strict ? v.errors : v.warnings).push(msg);
    }
  } else if (t.type === "openapi") {
    if (!t.spec || typeof t.spec !== "object" || !t.spec.paths) v.errors.push(`${where}: spec must be an OpenAPI document with paths`);
    else {
      const writesInSpec = specWriteOperations(t.spec);
      if (t.writes === false && writesInSpec.length) v.errors.push(`${where}: marked read-only but its spec has write operations (${writesInSpec.join(", ")})`);
    }
    if (t.writes === true) v.errors.push(`${where}: an OpenAPI tool cannot write in T12 (Foundry's approval prompt covers MCP tools only [verify]); use an MCP tool with require_approval: always, or T8`);
    if (t.auth !== "agent" && t.auth !== "none") v.errors.push(`${where}: auth must be agent or none for an OpenAPI tool`);
    if (t.auth === "agent" && !t.audience) v.errors.push(`${where}: auth agent needs the audience of the API`);
  } else {
    v.errors.push(`${where}: type must be mcp or openapi`);
    return;
  }
  // Omar answer 3: the agent's own identity is for shared reference data only.
  if (t.auth === "agent") v.warnings.push(`${where}: signs in as the agent, so anyone who can use the agent sees what it reads; only for data every employee may already see (Omar answer 3)`);
}

export function validateAgent(agent: AgentFile, options: ValidateOptions): Validation {
  const v: Validation = { errors: [], warnings: [] };
  const strict = options.environment === "uat" || options.environment === "prod";
  const models = options.allowedModels ?? DEFAULT_ALLOWED_MODELS;
  const guardrails = options.allowedGuardrails ?? [DEFAULT_GUARDRAIL];

  if (!agent.guardrail) v.errors.push(`no guardrail named: agent.yaml must name one (${DEFAULT_GUARDRAIL}); without it a Claude agent has no content filtering at all`);
  else if (!guardrails.includes(agent.guardrail)) v.errors.push(`guardrail ${agent.guardrail} is not one the platform created (${guardrails.join(", ")}); a different guardrail is a security change for Omar`);

  if (!agent.model) v.errors.push("no model named");
  else if (!models.includes(agent.model)) v.errors.push(`model ${agent.model} is not in the allowed list (${models.join(", ")})`);

  if (!agent.description.trim()) v.warnings.push("agent.yaml has no description");
  if (agent.memory) v.warnings.push("memory is on (a preview feature): the agent remembers context per person between conversations");

  const names = new Set<string>();
  for (const t of agent.tools) {
    if (names.has(t.name)) v.errors.push(`tool ${t.name} is listed twice`);
    names.add(t.name);
    validateTool(t, strict, v);
  }
  for (const k of agent.knowledge) if (!/^[A-Za-z0-9_-]+\/[a-z0-9][a-z0-9-]*$/.test(k)) v.errors.push(`knowledge ${k} must be <project connection>/<index name>`);

  const ids = new Set<string>();
  agent.evals.forEach((e, i) => {
    const where = `evals line ${i + 1}`;
    if (typeof e.id !== "string" || !e.id) v.errors.push(`${where}: id is missing`);
    else if (ids.has(e.id)) v.errors.push(`${where}: id ${e.id} is used twice`);
    else ids.add(e.id);
    if (typeof e.question !== "string" || !e.question.trim()) v.errors.push(`${where}: question is missing`);
    if (typeof e.expected !== "string" || !e.expected.trim()) v.errors.push(`${where}: expected is missing`);
    if (!["answer", "refuse", "blocked"].includes(e.category)) v.errors.push(`${where}: category must be answer, refuse or blocked`);
  });
  if (agent.evals.length === 0) v.errors.push("evals.jsonl has no test cases");
  else if (agent.evals.length < MIN_EVALS) v.warnings.push(`evals.jsonl has ${agent.evals.length} cases; the design asks for 20 to 30`);
  const blocked = agent.evals.filter((e) => e.category === "blocked").length;
  if (blocked < MIN_BLOCKED_EVALS) {
    const msg = `evals.jsonl has ${blocked} must-be-blocked cases (jailbreak, harmful content); at least ${MIN_BLOCKED_EVALS} are needed from uat (Omar 1(b))`;
    (strict ? v.errors : v.warnings).push(msg);
  }
  return v;
}

export function instructionsSha256(agent: AgentFile): string {
  return `sha256:${createHash("sha256").update(agent.instructions, "utf8").digest("hex")}`;
}
