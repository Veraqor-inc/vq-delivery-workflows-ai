import { DEFAULT_API_VERSION, type HttpClient } from "./foundry-deploy.js";

/**
 * Template T12, dev release: the SMOKE PROBE. After a release has created an agent version and read it back, the probe
 * sends ONE synthetic question to that agent, to show that the agent actually answers ("a working agent"), not only
 * that its definition was stored.
 *
 * API shape, seen live in the dev rehearsal (9 Dec 2026), api-version 2025-11-15-preview, answering as written:
 *   POST {projectEndpoint}/openai/responses?api-version={apiVersion}
 *   { agent: { type: "agent_reference", name, version }, input: "<question>" }
 * answering { output: [ { type: "message", content: [{ type: "output_text", text }] },
 *                       { type: "mcp_approval_request", server_label, name }, ... ] }
 * (some answers also carry a top-level `output_text`). The agent reference takes `version`, so the probe asks exactly
 * the version just deployed; without it Foundry answers with the agent's current version. The rehearsal agent has no
 * tools, so that run did not produce an `mcp_approval_request` item.
 *
 * The HTTP client and the token are passed in, so tests run against a fake Foundry. The probe never throws, and the
 * token never appears in what it returns.
 */

export interface ProbeRequest {
  method: "POST";
  url: string;
  body: { agent: { type: "agent_reference"; name: string; version?: string }; input: string };
}

export function buildProbeRequest(projectEndpoint: string, agent: string, question: string, version?: string, apiVersion = DEFAULT_API_VERSION): ProbeRequest {
  return {
    method: "POST",
    url: `${projectEndpoint.replace(/\/+$/, "")}/openai/responses?api-version=${encodeURIComponent(apiVersion)}`,
    body: { agent: { type: "agent_reference", name: agent, ...(version !== undefined ? { version } : {}) }, input: question },
  };
}

type Item = Record<string, unknown> | null | undefined;

/** The answer text in a Responses API answer (empty when there is none). */
export function answerText(body: unknown): string {
  const b = (body ?? {}) as { output_text?: unknown; output?: unknown };
  if (typeof b.output_text === "string" && b.output_text.trim()) return b.output_text;
  const items = (Array.isArray(b.output) ? b.output : []) as Item[];
  return items
    .filter((i) => i?.type === "message" && Array.isArray(i.content))
    .flatMap((i) => (i?.content ?? []) as Item[])
    .filter((c) => c?.type === "output_text" && typeof c.text === "string")
    .map((c) => c?.text as string)
    .join("\n");
}

/**
 * The tool calls waiting for the person chatting to click yes (`mcp_approval_request` items), as `<server>.<tool>`.
 * In T12 this is the run-time approver of a write: the person chatting, never the agent.
 */
export function approvalRequests(body: unknown): string[] {
  const items = (Array.isArray((body as { output?: unknown } | null)?.output) ? (body as { output: unknown[] }).output : []) as Item[];
  return items.filter((i) => i?.type === "mcp_approval_request").map((i) => `${String(i?.server_label ?? "?")}.${String(i?.name ?? "?")}`);
}

export interface ProbeResult {
  question: string;
  status: number;
  /** True when Foundry answered 200 with some answer text. */
  ok: boolean;
  answer: string;
  approvalRequests: string[];
  detail: string;
}

export interface ProbeOptions {
  projectEndpoint: string;
  agent: string;
  version?: string;
  question: string;
  http: HttpClient;
  token: () => Promise<string>;
  apiVersion?: string;
}

export async function probeAgent(o: ProbeOptions): Promise<ProbeResult> {
  const req = buildProbeRequest(o.projectEndpoint, o.agent, o.question, o.version, o.apiVersion);
  try {
    const headers = { authorization: `Bearer ${await o.token()}`, "content-type": "application/json" };
    const res = await o.http.request(req.method, req.url, headers, req.body);
    const answer = res.status === 200 ? answerText(res.body) : "";
    const waiting = res.status === 200 ? approvalRequests(res.body) : [];
    const ok = res.status === 200 && answer.trim().length > 0;
    const detail = ok ? "the agent answered" : res.status === 200 ? "the agent answered with no text" : `the agent call failed: HTTP ${res.status}`;
    return { question: o.question, status: res.status, ok, answer, approvalRequests: waiting, detail };
  } catch (e) {
    return { question: o.question, status: 0, ok: false, answer: "", approvalRequests: [], detail: `the agent call failed: ${(e as Error).message}` };
  }
}
