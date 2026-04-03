/**
 * Langfuse-compatible tracing module for Pixel Agents server.
 *
 * Tracks agent activities as traces with spans, computing latency,
 * token usage, and cost metrics that are sent to the webview for
 * display on character sprites.
 *
 * If LANGFUSE_SECRET_KEY and LANGFUSE_PUBLIC_KEY are set, traces
 * are also pushed to Langfuse for full observability.
 */

import Langfuse from 'langfuse';

// ── Types ────────────────────────────────────────────────────────────────────

export interface TraceStats {
  latencyMs: number;
  totalTokens: number;
  costUsd: number;
  activeSpans: number;
  totalSpans: number;
  status: 'running' | 'success' | 'error';
  traceId: string;
}

interface Span {
  id: string;
  name: string;
  startTime: number;
  endTime: number | null;
  tokens: number;
  costUsd: number;
  status: 'running' | 'success' | 'error';
}

interface AgentTrace {
  traceId: string;
  agentId: number;
  agentName: string;
  startTime: number;
  spans: Map<string, Span>;
  totalTokens: number;
  totalCostUsd: number;
}

// ── Cost model (approximate per-token costs) ─────────────────────────────────

const COST_PER_INPUT_TOKEN = 0.000003; // $3 per 1M input tokens
const COST_PER_OUTPUT_TOKEN = 0.000015; // $15 per 1M output tokens

// ── Langfuse client (optional) ───────────────────────────────────────────────

let langfuseClient: Langfuse | null = null;

const hasLangfuse = !!(process.env.LANGFUSE_SECRET_KEY && process.env.LANGFUSE_PUBLIC_KEY);

if (hasLangfuse) {
  langfuseClient = new Langfuse({
    secretKey: process.env.LANGFUSE_SECRET_KEY!,
    publicKey: process.env.LANGFUSE_PUBLIC_KEY!,
    baseUrl: process.env.LANGFUSE_BASE_URL || 'https://us.cloud.langfuse.com',
  });
  console.log('[Tracing] Langfuse client initialized — traces will be exported');
} else {
  console.log('[Tracing] No Langfuse keys — running in local-only mode');
}

// ── Per-agent trace state ────────────────────────────────────────────────────

const activeTraces = new Map<number, AgentTrace>();
let traceCounter = 0;

// ── Public API ───────────────────────────────────────────────────────────────

/** Start a new trace for an agent. Returns the trace ID. */
export function startTrace(agentId: number, agentName: string): string {
  const traceId = `trace-${++traceCounter}-${Date.now().toString(36)}`;

  const trace: AgentTrace = {
    traceId,
    agentId,
    agentName,
    startTime: Date.now(),
    spans: new Map(),
    totalTokens: 0,
    totalCostUsd: 0,
  };

  activeTraces.set(agentId, trace);

  // Push to Langfuse if available
  if (langfuseClient) {
    langfuseClient.trace({
      id: traceId,
      name: `${agentName} task`,
      userId: `agent-${agentId}`,
      metadata: { agentName, agentId },
      tags: ['pixel-agents', agentName.toLowerCase()],
    });
  }

  return traceId;
}

/** Start a span within an agent's active trace. Returns span ID. */
export function startSpan(agentId: number, spanName: string, toolName?: string): string {
  const trace = activeTraces.get(agentId);
  if (!trace) return '';

  const spanId = `span-${trace.spans.size + 1}-${Date.now().toString(36)}`;

  const span: Span = {
    id: spanId,
    name: spanName,
    startTime: Date.now(),
    endTime: null,
    tokens: 0,
    costUsd: 0,
    status: 'running',
  };

  trace.spans.set(spanId, span);

  // Push to Langfuse
  if (langfuseClient) {
    const lfTrace = langfuseClient.trace({ id: trace.traceId });

    if (toolName && isLLMTool(toolName)) {
      lfTrace.generation({
        id: spanId,
        name: spanName,
        model: 'claude-sonnet-4-20250514',
        metadata: { toolName },
      });
    } else {
      lfTrace.span({
        id: spanId,
        name: spanName,
        metadata: { toolName },
      });
    }
  }

  return spanId;
}

/** End a span, recording tokens used and cost. */
export function endSpan(
  agentId: number,
  spanId: string,
  opts?: { inputTokens?: number; outputTokens?: number; status?: 'success' | 'error' },
): void {
  const trace = activeTraces.get(agentId);
  if (!trace) return;

  const span = trace.spans.get(spanId);
  if (!span) return;

  span.endTime = Date.now();
  span.status = opts?.status ?? 'success';

  const inputTokens = opts?.inputTokens ?? 0;
  const outputTokens = opts?.outputTokens ?? 0;
  span.tokens = inputTokens + outputTokens;
  span.costUsd = inputTokens * COST_PER_INPUT_TOKEN + outputTokens * COST_PER_OUTPUT_TOKEN;

  trace.totalTokens += span.tokens;
  trace.totalCostUsd += span.costUsd;

  // Update Langfuse
  if (langfuseClient) {
    const lfTrace = langfuseClient.trace({ id: trace.traceId });
    if (span.tokens > 0) {
      lfTrace.generation({
        id: spanId,
        endTime: new Date(),
        usage: { input: inputTokens, output: outputTokens },
        statusMessage: span.status,
      });
    } else {
      lfTrace.span({
        id: spanId,
        endTime: new Date(),
        statusMessage: span.status,
      });
    }
  }
}

/** End the active trace for an agent. */
export function endTrace(agentId: number, status?: 'success' | 'error'): void {
  const trace = activeTraces.get(agentId);
  if (!trace) return;

  // End any still-running spans
  for (const span of trace.spans.values()) {
    if (!span.endTime) {
      span.endTime = Date.now();
      span.status = status ?? 'success';
    }
  }

  // Update Langfuse
  if (langfuseClient) {
    langfuseClient.trace({
      id: trace.traceId,
      metadata: {
        totalTokens: trace.totalTokens,
        totalCostUsd: trace.totalCostUsd,
        status: status ?? 'success',
      },
    });
  }
}

/** Get current trace stats for an agent (for sending to webview). */
export function getTraceStats(agentId: number): TraceStats | null {
  const trace = activeTraces.get(agentId);
  if (!trace) return null;

  let activeSpans = 0;
  let hasError = false;
  for (const span of trace.spans.values()) {
    if (!span.endTime) activeSpans++;
    if (span.status === 'error') hasError = true;
  }

  const latencyMs = Date.now() - trace.startTime;
  const status: TraceStats['status'] = hasError ? 'error' : activeSpans > 0 ? 'running' : 'success';

  return {
    latencyMs,
    totalTokens: trace.totalTokens,
    costUsd: trace.totalCostUsd,
    activeSpans,
    totalSpans: trace.spans.size,
    status,
    traceId: trace.traceId,
  };
}

/** Flush Langfuse client (call on shutdown). */
export async function flushTracing(): Promise<void> {
  if (langfuseClient) {
    await langfuseClient.shutdownAsync();
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function isLLMTool(toolName: string): boolean {
  return ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob', 'WebFetch', 'WebSearch'].includes(
    toolName,
  );
}
