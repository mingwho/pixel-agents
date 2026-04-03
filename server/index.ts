/**
 * Standalone local server for Pixel Agents.
 *
 * Replaces the VS Code extension host with a plain Node.js server:
 *  - HTTP: serves the built webview UI as static files
 *  - WebSocket: pushes real-time agent state from Claude Code JSONL transcripts
 *
 * Usage:
 *   npx tsx server/index.ts [--port 3000] [--project-dir /path/to/project]
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { WebSocketServer, WebSocket } from 'ws';

import { buildAssetIndex, buildFurnitureCatalog } from '../shared/assets/build.js';
import {
  decodeAllCharacters,
  decodeAllFloors,
  decodeAllFurniture,
  decodeAllWalls,
} from '../shared/assets/loader.js';
import {
  startTrace,
  startSpan,
  endSpan,
  endTrace,
  getTraceStats,
  flushTracing,
} from './tracing.js';

// ── CLI args ─────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
function getArg(name: string, fallback: string): string {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const PORT = parseInt(getArg('--port', '3000'), 10);
const PROJECT_DIR = getArg('--project-dir', process.cwd());

// ── Constants (mirrored from src/constants.ts, no VS Code dep) ───────────────

const FILE_WATCHER_POLL_INTERVAL_MS = 500;
const EXTERNAL_SCAN_INTERVAL_MS = 3000;
const EXTERNAL_ACTIVE_THRESHOLD_MS = 120_000;
const TEXT_IDLE_DELAY_MS = 5000;
const TOOL_DONE_DELAY_MS = 300;
const PERMISSION_TIMER_DELAY_MS = 7000;
const BASH_COMMAND_DISPLAY_MAX_LENGTH = 30;
const TASK_DESCRIPTION_DISPLAY_MAX_LENGTH = 40;
const LAYOUT_FILE_DIR = '.pixel-agents';
const LAYOUT_FILE_NAME = 'layout.json';

const PERMISSION_EXEMPT_TOOLS = new Set(['Task', 'Agent', 'AskUserQuestion']);

// ── Agent state (VS Code-free) ───────────────────────────────────────────────

interface AgentState {
  id: number;
  isExternal: boolean;
  projectDir: string;
  jsonlFile: string;
  fileOffset: number;
  lineBuffer: string;
  activeToolIds: Set<string>;
  activeToolStatuses: Map<string, string>;
  activeToolNames: Map<string, string>;
  activeSubagentToolIds: Map<string, Set<string>>;
  activeSubagentToolNames: Map<string, Map<string, string>>;
  backgroundAgentToolIds: Set<string>;
  isWaiting: boolean;
  permissionSent: boolean;
  hadToolsInTurn: boolean;
  folderName?: string;
  lastDataAt: number;
  linesProcessed: number;
  seenUnknownRecordTypes: Set<string>;
}

// ── Global state ─────────────────────────────────────────────────────────────

const agents = new Map<number, AgentState>();
let nextAgentId = 1;
const knownJsonlFiles = new Set<string>();
const pollingTimers = new Map<number, ReturnType<typeof setInterval>>();
const waitingTimers = new Map<number, ReturnType<typeof setTimeout>>();
const permissionTimers = new Map<number, ReturnType<typeof setTimeout>>();
const clients = new Set<WebSocket>();

// ── Broadcast helper ─────────────────────────────────────────────────────────

function broadcast(msg: Record<string, unknown>): void {
  const json = JSON.stringify(msg);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(json);
    }
  }
}

// ── Timer helpers (ported from timerManager.ts) ──────────────────────────────

function cancelWaitingTimer(agentId: number): void {
  const t = waitingTimers.get(agentId);
  if (t) {
    clearTimeout(t);
    waitingTimers.delete(agentId);
  }
}

function startWaitingTimer(agentId: number, delayMs: number): void {
  cancelWaitingTimer(agentId);
  const t = setTimeout(() => {
    waitingTimers.delete(agentId);
    const agent = agents.get(agentId);
    if (agent) agent.isWaiting = true;
    broadcast({ type: 'agentStatus', id: agentId, status: 'waiting' });
  }, delayMs);
  waitingTimers.set(agentId, t);
}

function cancelPermissionTimer(agentId: number): void {
  const t = permissionTimers.get(agentId);
  if (t) {
    clearTimeout(t);
    permissionTimers.delete(agentId);
  }
}

function startPermissionTimer(agentId: number): void {
  cancelPermissionTimer(agentId);
  const t = setTimeout(() => {
    permissionTimers.delete(agentId);
    const agent = agents.get(agentId);
    if (!agent) return;
    let hasNonExempt = false;
    for (const toolId of agent.activeToolIds) {
      const tn = agent.activeToolNames.get(toolId);
      if (!PERMISSION_EXEMPT_TOOLS.has(tn || '')) {
        hasNonExempt = true;
        break;
      }
    }
    const stuckParents: string[] = [];
    for (const [parentToolId, subNames] of agent.activeSubagentToolNames) {
      for (const [, tn] of subNames) {
        if (!PERMISSION_EXEMPT_TOOLS.has(tn)) {
          stuckParents.push(parentToolId);
          hasNonExempt = true;
          break;
        }
      }
    }
    if (hasNonExempt) {
      agent.permissionSent = true;
      broadcast({ type: 'agentToolPermission', id: agentId });
      for (const pid of stuckParents) {
        broadcast({ type: 'subagentToolPermission', id: agentId, parentToolId: pid });
      }
    }
  }, PERMISSION_TIMER_DELAY_MS);
  permissionTimers.set(agentId, t);
}

function clearAgentActivity(agent: AgentState, agentId: number): void {
  if (agent.backgroundAgentToolIds.size > 0) {
    for (const toolId of agent.activeToolIds) {
      if (agent.backgroundAgentToolIds.has(toolId)) continue;
      agent.activeToolIds.delete(toolId);
      agent.activeToolStatuses.delete(toolId);
      const tn = agent.activeToolNames.get(toolId);
      agent.activeToolNames.delete(toolId);
      if (tn === 'Task' || tn === 'Agent') {
        agent.activeSubagentToolIds.delete(toolId);
        agent.activeSubagentToolNames.delete(toolId);
      }
    }
  } else {
    agent.activeToolIds.clear();
    agent.activeToolStatuses.clear();
    agent.activeToolNames.clear();
    agent.activeSubagentToolIds.clear();
    agent.activeSubagentToolNames.clear();
  }
  agent.isWaiting = false;
  agent.permissionSent = false;
  cancelPermissionTimer(agentId);
  broadcast({ type: 'agentToolsClear', id: agentId });
  for (const toolId of agent.backgroundAgentToolIds) {
    const status = agent.activeToolStatuses.get(toolId);
    if (status) broadcast({ type: 'agentToolStart', id: agentId, toolId, status });
  }
  broadcast({ type: 'agentStatus', id: agentId, status: 'active' });
}

// ── Transcript parser (ported from transcriptParser.ts) ──────────────────────

function formatToolStatus(toolName: string, input: Record<string, unknown>): string {
  const base = (p: unknown) => (typeof p === 'string' ? path.basename(p) : '');
  switch (toolName) {
    case 'Read':
      return `Reading ${base(input.file_path)}`;
    case 'Edit':
      return `Editing ${base(input.file_path)}`;
    case 'Write':
      return `Writing ${base(input.file_path)}`;
    case 'Bash': {
      const cmd = (input.command as string) || '';
      return `Running: ${cmd.length > BASH_COMMAND_DISPLAY_MAX_LENGTH ? cmd.slice(0, BASH_COMMAND_DISPLAY_MAX_LENGTH) + '\u2026' : cmd}`;
    }
    case 'Glob':
      return 'Searching files';
    case 'Grep':
      return 'Searching code';
    case 'WebFetch':
      return 'Fetching web content';
    case 'WebSearch':
      return 'Searching the web';
    case 'Task':
    case 'Agent': {
      const desc = typeof input.description === 'string' ? input.description : '';
      return desc
        ? `Subtask: ${desc.length > TASK_DESCRIPTION_DISPLAY_MAX_LENGTH ? desc.slice(0, TASK_DESCRIPTION_DISPLAY_MAX_LENGTH) + '\u2026' : desc}`
        : 'Running subtask';
    }
    case 'AskUserQuestion':
      return 'Waiting for your answer';
    case 'EnterPlanMode':
      return 'Planning';
    case 'NotebookEdit':
      return 'Editing notebook';
    default:
      return `Using ${toolName}`;
  }
}

function isAsyncAgentResult(block: Record<string, unknown>): boolean {
  const content = block.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).text === 'string' &&
        ((item as Record<string, unknown>).text as string).startsWith(
          'Async agent launched successfully.',
        )
      ) {
        return true;
      }
    }
  } else if (typeof content === 'string') {
    return content.startsWith('Async agent launched successfully.');
  }
  return false;
}

function processTranscriptLine(agentId: number, line: string): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  agent.lastDataAt = Date.now();
  agent.linesProcessed++;
  try {
    const record = JSON.parse(line);
    const assistantContent = record.message?.content ?? record.content;

    if (record.type === 'assistant' && Array.isArray(assistantContent)) {
      const blocks = assistantContent as Array<{
        type: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      const hasToolUse = blocks.some((b) => b.type === 'tool_use');
      if (hasToolUse) {
        cancelWaitingTimer(agentId);
        agent.isWaiting = false;
        agent.hadToolsInTurn = true;
        broadcast({ type: 'agentStatus', id: agentId, status: 'active' });
        let hasNonExempt = false;
        for (const block of blocks) {
          if (block.type === 'tool_use' && block.id) {
            const toolName = block.name || '';
            const status = formatToolStatus(toolName, block.input || {});
            agent.activeToolIds.add(block.id);
            agent.activeToolStatuses.set(block.id, status);
            agent.activeToolNames.set(block.id, toolName);
            if (!PERMISSION_EXEMPT_TOOLS.has(toolName)) hasNonExempt = true;
            broadcast({ type: 'agentToolStart', id: agentId, toolId: block.id, status, toolName });
          }
        }
        if (hasNonExempt) startPermissionTimer(agentId);
      } else if (blocks.some((b) => b.type === 'text') && !agent.hadToolsInTurn) {
        startWaitingTimer(agentId, TEXT_IDLE_DELAY_MS);
      }
    } else if (record.type === 'assistant' && typeof assistantContent === 'string') {
      if (!agent.hadToolsInTurn) startWaitingTimer(agentId, TEXT_IDLE_DELAY_MS);
    } else if (record.type === 'progress') {
      processProgressRecord(agentId, record);
    } else if (record.type === 'user') {
      const content = record.message?.content ?? record.content;
      if (Array.isArray(content)) {
        const blocks = content as Array<{ type: string; tool_use_id?: string }>;
        const hasToolResult = blocks.some((b) => b.type === 'tool_result');
        if (hasToolResult) {
          for (const block of blocks) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              const completedToolId = block.tool_use_id;
              const completedToolName = agent.activeToolNames.get(completedToolId);
              if (
                (completedToolName === 'Task' || completedToolName === 'Agent') &&
                isAsyncAgentResult(block as Record<string, unknown>)
              ) {
                agent.backgroundAgentToolIds.add(completedToolId);
                continue;
              }
              if (completedToolName === 'Task' || completedToolName === 'Agent') {
                agent.activeSubagentToolIds.delete(completedToolId);
                agent.activeSubagentToolNames.delete(completedToolId);
                broadcast({ type: 'subagentClear', id: agentId, parentToolId: completedToolId });
              }
              agent.activeToolIds.delete(completedToolId);
              agent.activeToolStatuses.delete(completedToolId);
              agent.activeToolNames.delete(completedToolId);
              const toolId = completedToolId;
              setTimeout(
                () => broadcast({ type: 'agentToolDone', id: agentId, toolId }),
                TOOL_DONE_DELAY_MS,
              );
            }
          }
          if (agent.activeToolIds.size === 0) agent.hadToolsInTurn = false;
        } else {
          cancelWaitingTimer(agentId);
          clearAgentActivity(agent, agentId);
          agent.hadToolsInTurn = false;
        }
      } else if (typeof content === 'string' && content.trim()) {
        cancelWaitingTimer(agentId);
        clearAgentActivity(agent, agentId);
        agent.hadToolsInTurn = false;
      }
    } else if (record.type === 'queue-operation' && record.operation === 'enqueue') {
      const content = record.content as string | undefined;
      if (content) {
        const toolIdMatch = content.match(/<tool-use-id>(.*?)<\/tool-use-id>/);
        if (toolIdMatch) {
          const completedToolId = toolIdMatch[1];
          if (agent.backgroundAgentToolIds.has(completedToolId)) {
            agent.backgroundAgentToolIds.delete(completedToolId);
            agent.activeSubagentToolIds.delete(completedToolId);
            agent.activeSubagentToolNames.delete(completedToolId);
            broadcast({ type: 'subagentClear', id: agentId, parentToolId: completedToolId });
            agent.activeToolIds.delete(completedToolId);
            agent.activeToolStatuses.delete(completedToolId);
            agent.activeToolNames.delete(completedToolId);
            const toolId = completedToolId;
            setTimeout(
              () => broadcast({ type: 'agentToolDone', id: agentId, toolId }),
              TOOL_DONE_DELAY_MS,
            );
          }
        }
      }
    } else if (record.type === 'system' && record.subtype === 'turn_duration') {
      cancelWaitingTimer(agentId);
      cancelPermissionTimer(agentId);
      const hasForeground = agent.activeToolIds.size > agent.backgroundAgentToolIds.size;
      if (hasForeground) {
        for (const toolId of agent.activeToolIds) {
          if (agent.backgroundAgentToolIds.has(toolId)) continue;
          agent.activeToolIds.delete(toolId);
          agent.activeToolStatuses.delete(toolId);
          const tn = agent.activeToolNames.get(toolId);
          agent.activeToolNames.delete(toolId);
          if (tn === 'Task' || tn === 'Agent') {
            agent.activeSubagentToolIds.delete(toolId);
            agent.activeSubagentToolNames.delete(toolId);
          }
        }
        broadcast({ type: 'agentToolsClear', id: agentId });
        for (const toolId of agent.backgroundAgentToolIds) {
          const status = agent.activeToolStatuses.get(toolId);
          if (status) broadcast({ type: 'agentToolStart', id: agentId, toolId, status });
        }
      } else if (agent.activeToolIds.size > 0 && agent.backgroundAgentToolIds.size === 0) {
        agent.activeToolIds.clear();
        agent.activeToolStatuses.clear();
        agent.activeToolNames.clear();
        agent.activeSubagentToolIds.clear();
        agent.activeSubagentToolNames.clear();
        broadcast({ type: 'agentToolsClear', id: agentId });
      }
      agent.isWaiting = true;
      agent.permissionSent = false;
      agent.hadToolsInTurn = false;
      broadcast({ type: 'agentStatus', id: agentId, status: 'waiting' });
    }
  } catch {
    /* ignore malformed lines */
  }
}

function processProgressRecord(agentId: number, record: Record<string, unknown>): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  const parentToolId = record.parentToolUseID as string | undefined;
  if (!parentToolId) return;
  const data = record.data as Record<string, unknown> | undefined;
  if (!data) return;
  const dataType = data.type as string | undefined;
  if (dataType === 'bash_progress' || dataType === 'mcp_progress') {
    if (agent.activeToolIds.has(parentToolId)) startPermissionTimer(agentId);
    return;
  }
  const parentToolName = agent.activeToolNames.get(parentToolId);
  if (parentToolName !== 'Task' && parentToolName !== 'Agent') return;
  const msg = data.message as Record<string, unknown> | undefined;
  if (!msg) return;
  const msgType = msg.type as string;
  const innerMsg = msg.message as Record<string, unknown> | undefined;
  const content = innerMsg?.content;
  if (!Array.isArray(content)) return;

  if (msgType === 'assistant') {
    let hasNonExempt = false;
    for (const block of content) {
      if (block.type === 'tool_use' && block.id) {
        const toolName = block.name || '';
        const status = formatToolStatus(toolName, block.input || {});
        let subTools = agent.activeSubagentToolIds.get(parentToolId);
        if (!subTools) {
          subTools = new Set();
          agent.activeSubagentToolIds.set(parentToolId, subTools);
        }
        subTools.add(block.id);
        let subNames = agent.activeSubagentToolNames.get(parentToolId);
        if (!subNames) {
          subNames = new Map();
          agent.activeSubagentToolNames.set(parentToolId, subNames);
        }
        subNames.set(block.id, toolName);
        if (!PERMISSION_EXEMPT_TOOLS.has(toolName)) hasNonExempt = true;
        broadcast({
          type: 'subagentToolStart',
          id: agentId,
          parentToolId,
          toolId: block.id,
          status,
        });
      }
    }
    if (hasNonExempt) startPermissionTimer(agentId);
  } else if (msgType === 'user') {
    for (const block of content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        const subTools = agent.activeSubagentToolIds.get(parentToolId);
        if (subTools) subTools.delete(block.tool_use_id);
        const subNames = agent.activeSubagentToolNames.get(parentToolId);
        if (subNames) subNames.delete(block.tool_use_id);
        const toolId = block.tool_use_id;
        setTimeout(
          () => broadcast({ type: 'subagentToolDone', id: agentId, parentToolId, toolId }),
          TOOL_DONE_DELAY_MS,
        );
      }
    }
    let stillHasNonExempt = false;
    for (const [, subNames] of agent.activeSubagentToolNames) {
      for (const [, tn] of subNames) {
        if (!PERMISSION_EXEMPT_TOOLS.has(tn)) {
          stillHasNonExempt = true;
          break;
        }
      }
      if (stillHasNonExempt) break;
    }
    if (stillHasNonExempt) startPermissionTimer(agentId);
  }
}

// ── File watching (ported from fileWatcher.ts) ───────────────────────────────

function readNewLines(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  try {
    const stat = fs.statSync(agent.jsonlFile);
    if (stat.size <= agent.fileOffset) return;
    const MAX_READ_BYTES = 65536;
    const bytesToRead = Math.min(stat.size - agent.fileOffset, MAX_READ_BYTES);
    const buf = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(agent.jsonlFile, 'r');
    fs.readSync(fd, buf, 0, buf.length, agent.fileOffset);
    fs.closeSync(fd);
    agent.fileOffset += bytesToRead;
    const text = agent.lineBuffer + buf.toString('utf-8');
    const lines = text.split('\n');
    agent.lineBuffer = lines.pop() || '';
    const hasLines = lines.some((l) => l.trim());
    if (hasLines) {
      cancelWaitingTimer(agentId);
      cancelPermissionTimer(agentId);
      if (agent.permissionSent) {
        agent.permissionSent = false;
        broadcast({ type: 'agentToolPermissionClear', id: agentId });
      }
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      processTranscriptLine(agentId, line);
    }
  } catch {
    /* ignore read errors */
  }
}

function startFileWatching(agentId: number): void {
  const interval = setInterval(() => {
    if (!agents.has(agentId)) {
      clearInterval(interval);
      return;
    }
    readNewLines(agentId);
  }, FILE_WATCHER_POLL_INTERVAL_MS);
  pollingTimers.set(agentId, interval);
}

function makeAgent(
  jsonlFile: string,
  projectDir: string,
  skipToEnd: boolean,
  folderName?: string,
): AgentState {
  let fileOffset = 0;
  if (skipToEnd) {
    try {
      fileOffset = fs.statSync(jsonlFile).size;
    } catch {
      /* start from 0 */
    }
  }
  return {
    id: nextAgentId++,
    isExternal: true,
    projectDir,
    jsonlFile,
    fileOffset,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundAgentToolIds: new Set(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: Date.now(),
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    folderName,
  };
}

function adoptSession(jsonlFile: string, projectDir: string, folderName?: string): void {
  const agent = makeAgent(jsonlFile, projectDir, true, folderName);
  agents.set(agent.id, agent);
  knownJsonlFiles.add(jsonlFile);
  console.log(
    `[Server] Agent ${agent.id}: detected session ${path.basename(jsonlFile)}${folderName ? ` (${folderName})` : ''}`,
  );
  broadcast({ type: 'agentCreated', id: agent.id, isExternal: true, folderName });
  startFileWatching(agent.id);
  readNewLines(agent.id);
}

function removeAgent(agentId: number): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  const pt = pollingTimers.get(agentId);
  if (pt) clearInterval(pt);
  pollingTimers.delete(agentId);
  cancelWaitingTimer(agentId);
  cancelPermissionTimer(agentId);
  knownJsonlFiles.delete(agent.jsonlFile);
  agents.delete(agentId);
  broadcast({ type: 'agentClosed', id: agentId });
}

// ── Project dir resolution ───────────────────────────────────────────────────

function getProjectDirPath(cwd: string): string {
  const dirName = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
  const projectDir = path.join(os.homedir(), '.claude', 'projects', dirName);
  // Fuzzy match
  if (!fs.existsSync(projectDir)) {
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    try {
      if (fs.existsSync(projectsRoot)) {
        const lowerDirName = dirName.toLowerCase();
        const match = fs.readdirSync(projectsRoot).find((c) => c.toLowerCase() === lowerDirName);
        if (match) return path.join(projectsRoot, match);
      }
    } catch {
      /* ignore */
    }
  }
  return projectDir;
}

// ── Scanner: discover active sessions ────────────────────────────────────────

function scanProjectDir(projectDir: string): void {
  let files: string[];
  try {
    files = fs
      .readdirSync(projectDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(projectDir, f));
  } catch {
    return;
  }

  const now = Date.now();
  for (const file of files) {
    if (knownJsonlFiles.has(file)) continue;
    // Check not already tracked
    let tracked = false;
    for (const a of agents.values()) {
      if (a.jsonlFile === file) {
        tracked = true;
        break;
      }
    }
    if (tracked) continue;
    // Only adopt recently-active files
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > EXTERNAL_ACTIVE_THRESHOLD_MS) continue;
    } catch {
      continue;
    }
    adoptSession(file, projectDir);
  }
}

function scanAllProjectDirs(): void {
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return;
  }
  for (const dir of dirs) {
    scanProjectDir(path.join(projectsRoot, dir.name));
  }
}

/** IDs of mock (named) agents — exempt from stale checks */
const mockAgentIds = new Set<number>();

function checkStaleAgents(): void {
  const toRemove: number[] = [];
  for (const [id, agent] of agents) {
    if (mockAgentIds.has(id)) continue; // skip mock agents
    try {
      fs.statSync(agent.jsonlFile);
    } catch {
      toRemove.push(id);
    }
  }
  for (const id of toRemove) {
    console.log(`[Server] Removing stale agent ${id}`);
    removeAgent(id);
  }
}

// ── Named mock agents ────────────────────────────────────────────────────────

const MOCK_AGENT_NAMES = ['DevOps'];

const MOCK_ACTIVITIES: Array<{ toolName: string; status: string; durationMs: [number, number] }> = [
  { toolName: 'Read', status: 'Reading config.ts', durationMs: [2000, 5000] },
  { toolName: 'Grep', status: 'Searching code', durationMs: [1500, 4000] },
  { toolName: 'Edit', status: 'Editing schema.ts', durationMs: [3000, 7000] },
  { toolName: 'Bash', status: 'Running: npm test', durationMs: [4000, 10000] },
  { toolName: 'Write', status: 'Writing deploy.yml', durationMs: [2000, 6000] },
  { toolName: 'Glob', status: 'Searching files', durationMs: [1000, 3000] },
  { toolName: 'WebFetch', status: 'Fetching web content', durationMs: [2000, 5000] },
  { toolName: 'Read', status: 'Reading env.json', durationMs: [1500, 3000] },
  { toolName: 'Edit', status: 'Editing routes.ts', durationMs: [3000, 8000] },
  { toolName: 'Bash', status: 'Running: git push', durationMs: [2000, 5000] },
];

function randomBetween(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/** Per-agent progress state */
const agentProgress = new Map<number, number>();

function simulateAgentActivity(agentId: number): void {
  if (!agents.has(agentId)) return;

  const agent = agents.get(agentId)!;
  const activity = MOCK_ACTIVITIES[Math.floor(Math.random() * MOCK_ACTIVITIES.length)];
  const toolId = `mock-${agentId}-${Date.now()}`;
  const duration = randomBetween(activity.durationMs[0], activity.durationMs[1]);

  // Ensure a trace is running for this agent
  const existingStats = getTraceStats(agentId);
  if (!existingStats || existingStats.status !== 'running') {
    startTrace(agentId, agent.folderName ?? `Agent ${agentId}`);
  }

  // Start a span for this tool activity
  const spanId = startSpan(agentId, activity.status, activity.toolName);

  // Start tool
  broadcast({ type: 'agentStatus', id: agentId, status: 'active' });
  broadcast({
    type: 'agentToolStart',
    id: agentId,
    toolId,
    status: activity.status,
    toolName: activity.toolName,
  });

  // Animate progress bar + update trace stats during tool execution
  const currentProgress = agentProgress.get(agentId) ?? 0;
  const progressIncrement = randomBetween(8, 25);
  const targetProgress = Math.min(100, currentProgress + progressIncrement);
  const progressSteps = 6;
  const stepInterval = duration / progressSteps;
  const stepSize = (targetProgress - currentProgress) / progressSteps;

  for (let i = 1; i <= progressSteps; i++) {
    setTimeout(() => {
      if (!agents.has(agentId)) return;
      const p = Math.min(100, Math.round(currentProgress + stepSize * i));
      agentProgress.set(agentId, p);
      broadcast({ type: 'agentProgress', id: agentId, value: p });

      // Send updated trace stats
      const stats = getTraceStats(agentId);
      if (stats) broadcast({ type: 'agentTraceStats', id: agentId, stats });
    }, stepInterval * i);
  }

  // End tool after duration
  setTimeout(() => {
    if (!agents.has(agentId)) return;

    // End the span with simulated token usage
    const inputTokens = randomBetween(50, 800);
    const outputTokens = randomBetween(20, 400);
    endSpan(agentId, spanId, { inputTokens, outputTokens, status: 'success' });

    broadcast({ type: 'agentToolDone', id: agentId, toolId });

    // Send updated trace stats
    const stats = getTraceStats(agentId);
    if (stats) broadcast({ type: 'agentTraceStats', id: agentId, stats });

    // If progress hit 100, end trace and reset
    const p = agentProgress.get(agentId) ?? 0;
    if (p >= 100) {
      endTrace(agentId, 'success');
      agentProgress.set(agentId, 0);
      broadcast({ type: 'agentProgress', id: agentId, value: null });
      // Clear trace stats briefly before new trace starts
      broadcast({ type: 'agentTraceStats', id: agentId, stats: null });
    }

    // After tool done, go to waiting state briefly, then schedule next activity
    setTimeout(() => {
      if (!agents.has(agentId)) return;
      broadcast({ type: 'agentToolsClear', id: agentId });
      broadcast({ type: 'agentStatus', id: agentId, status: 'waiting' });

      // If progress was reset, start a new task cycle with new trace
      if ((agentProgress.get(agentId) ?? 0) === 0) {
        const startProgress = randomBetween(0, 10);
        agentProgress.set(agentId, startProgress);
        broadcast({ type: 'agentProgress', id: agentId, value: startProgress });
      }

      // Schedule next activity after idle period
      const idleTime = randomBetween(3000, 8000);
      setTimeout(() => simulateAgentActivity(agentId), idleTime);
    }, 300);
  }, duration);
}

// ── Pokemon sub-agents ───────────────────────────────────────────────────────

const POKEMON_POOL = [
  'pikachu',
  'jigglypuff',
  'togepi',
  'clefairy',
  'azurill',
  'phanpy',
  'skitty',
  'emolga',
  'minccino',
  'mareep',
  'cubchoo',
  'litwick',
  'porygon',
  'magnemite',
  'voltorb',
  'cleffa',
  'nosepass',
  'mudkip',
  'eevee',
];

/** DevOps sub-agent definitions: service name -> pokemon + activities */
const DEVOPS_SUBAGENTS: Array<{ label: string; pokemon: string; activities: string[] }> = [
  {
    label: 'Vercel',
    pokemon: 'porygon',
    activities: ['Deploying...', 'Building edge fn', 'Invalidating CDN', 'Promoting to prod'],
  },
  {
    label: 'Github',
    pokemon: 'magnemite',
    activities: ['Pushing to main', 'Running CI', 'Merging PR #42', 'Syncing repos'],
  },
  {
    label: 'Doppler',
    pokemon: 'voltorb',
    activities: ['Rotating secrets', 'Syncing env vars', 'Auditing access', 'Encrypting keys'],
  },
  {
    label: 'Clerk',
    pokemon: 'cleffa',
    activities: ['Validating JWT', 'Syncing users', 'Refreshing session', 'Checking auth'],
  },
  {
    label: 'Vault',
    pokemon: 'nosepass',
    activities: ['Sealing secrets', 'Rotating tokens', 'Auditing policies', 'Encrypting data'],
  },
  {
    label: 'Supabase',
    pokemon: 'mudkip',
    activities: ['Running migration', 'Syncing realtime', 'Indexing tables', 'Backing up DB'],
  },
  {
    label: 'Honcho',
    pokemon: 'eevee',
    activities: ['Managing sessions', 'Updating context', 'Processing facts', 'Scoring agents'],
  },
];

const POKEMON_ACTIVITIES = [
  'Fetching data',
  'Syncing...',
  'Indexing',
  'Caching',
  'Validating',
  'Monitoring',
  'Polling API',
  'Compiling',
  'Deploying',
  'Scanning',
  'Encrypting',
  'Parsing logs',
  'Running tests',
  'Optimizing',
];

interface PokemonSubAgent {
  id: string;
  parentAgentId: number;
  pokemon: string;
  label: string;
  spriteUrl: string;
  side: -1 | 1;
  activity?: string;
}

const pokemonSubAgents: PokemonSubAgent[] = [];

/** Per sub-agent activity definitions (for targeted simulation) */
const subAgentActivities = new Map<string, string[]>();

function assignPokemonToAgents(): void {
  for (const agentId of mockAgentIds) {
    const agent = agents.get(agentId);
    if (!agent) continue;

    if (agent.folderName === 'DevOps') {
      // Assign all 7 DevOps sub-agents
      DEVOPS_SUBAGENTS.forEach((def, i) => {
        const sub: PokemonSubAgent = {
          id: `poke-${agentId}-${i}`,
          parentAgentId: agentId,
          pokemon: def.pokemon,
          label: def.label,
          spriteUrl: `/pokemon/${def.pokemon}.png`,
          side: i % 2 === 0 ? -1 : 1,
        };
        pokemonSubAgents.push(sub);
        subAgentActivities.set(sub.id, def.activities);
      });
    } else {
      // Other agents get 2 random Pokemon
      const shuffled = [...POKEMON_POOL].sort(() => Math.random() - 0.5);
      for (let i = 0; i < 2; i++) {
        const pokemon = shuffled[i % shuffled.length];
        const sub: PokemonSubAgent = {
          id: `poke-${agentId}-${i}`,
          parentAgentId: agentId,
          pokemon,
          label: pokemon.charAt(0).toUpperCase() + pokemon.slice(1),
          spriteUrl: `/pokemon/${pokemon}.png`,
          side: i === 0 ? -1 : 1,
        };
        pokemonSubAgents.push(sub);
      }
    }
  }

  console.log(`[Server] Assigned ${pokemonSubAgents.length} Pokemon sub-agents`);
}

function simulatePokemonActivity(): void {
  for (const sub of pokemonSubAgents) {
    if (Math.random() < 0.35) {
      if (sub.activity && Math.random() < 0.3) {
        sub.activity = undefined;
        broadcast({ type: 'pokemonActivity', subAgentId: sub.id, activity: undefined });
      } else {
        // Use service-specific activities if available, otherwise generic
        const pool = subAgentActivities.get(sub.id) ?? POKEMON_ACTIVITIES;
        sub.activity = pool[Math.floor(Math.random() * pool.length)];
        broadcast({ type: 'pokemonActivity', subAgentId: sub.id, activity: sub.activity });
      }
    }
  }
}

function createMockAgents(): void {
  for (const name of MOCK_AGENT_NAMES) {
    const agent: AgentState = {
      id: nextAgentId++,
      isExternal: true,
      projectDir: '',
      jsonlFile: `mock-${name.toLowerCase()}`,
      fileOffset: 0,
      lineBuffer: '',
      activeToolIds: new Set(),
      activeToolStatuses: new Map(),
      activeToolNames: new Map(),
      activeSubagentToolIds: new Map(),
      activeSubagentToolNames: new Map(),
      backgroundAgentToolIds: new Set(),
      isWaiting: true,
      permissionSent: false,
      hadToolsInTurn: false,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      folderName: name,
    };
    agents.set(agent.id, agent);
    mockAgentIds.add(agent.id);
    console.log(`[Server] Mock agent ${agent.id}: ${name}`);

    // Start simulated activity with staggered delay
    const delay = randomBetween(1000, 5000);
    setTimeout(() => simulateAgentActivity(agent.id), delay);
  }
}

// ── Layout persistence ───────────────────────────────────────────────────────

function getLayoutFilePath(): string {
  return path.join(os.homedir(), LAYOUT_FILE_DIR, LAYOUT_FILE_NAME);
}

function readLayout(): Record<string, unknown> | null {
  try {
    const fp = getLayoutFilePath();
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  } catch {
    return null;
  }
}

function writeLayout(layout: Record<string, unknown>): void {
  const fp = getLayoutFilePath();
  const dir = path.dirname(fp);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = fp + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(layout, null, 2), 'utf-8');
    fs.renameSync(tmp, fp);
  } catch (err) {
    console.error('[Server] Failed to write layout:', err);
  }
}

// ── Asset loading ────────────────────────────────────────────────────────────

const assetsDir = path.resolve(__dirname, '..', 'webview-ui', 'public', 'assets');

function loadAssets() {
  console.log('[Server] Loading assets from', assetsDir);
  const catalog = buildFurnitureCatalog(assetsDir);
  const assetIndex = buildAssetIndex(assetsDir);
  const characters = decodeAllCharacters(assetsDir);
  const floors = decodeAllFloors(assetsDir);
  const walls = decodeAllWalls(assetsDir);
  const furniture = decodeAllFurniture(assetsDir, catalog);

  let defaultLayout: Record<string, unknown> | null = null;
  if (assetIndex.defaultLayout) {
    try {
      defaultLayout = JSON.parse(
        fs.readFileSync(path.join(assetsDir, assetIndex.defaultLayout), 'utf-8'),
      );
    } catch {
      /* ignore */
    }
  }

  console.log(
    `[Server] Assets loaded: ${characters.length} chars, ${floors.length} floors, ${walls.length} wall sets, ${catalog.length} furniture`,
  );
  return { catalog, characters, floors, walls, furniture, defaultLayout };
}

let cachedAssets: ReturnType<typeof loadAssets> | null = null;
function getAssets() {
  if (!cachedAssets) cachedAssets = loadAssets();
  return cachedAssets;
}

// ── Send initial state to a newly connected client ──────────────────────────

function sendInitialState(ws: WebSocket): void {
  const assets = getAssets();
  const send = (msg: Record<string, unknown>) => ws.send(JSON.stringify(msg));

  // Assets (must match load order)
  send({ type: 'characterSpritesLoaded', characters: assets.characters });
  send({ type: 'floorTilesLoaded', sprites: assets.floors });
  send({ type: 'wallTilesLoaded', sets: assets.walls });
  send({
    type: 'furnitureAssetsLoaded',
    catalog: assets.catalog.map((c) => ({
      id: c.id,
      name: c.name,
      label: c.label,
      category: c.category,
      file: c.file,
      width: c.width,
      height: c.height,
      footprintW: c.footprintW,
      footprintH: c.footprintH,
      isDesk: c.isDesk,
      canPlaceOnWalls: c.canPlaceOnWalls,
      canPlaceOnSurfaces: c.canPlaceOnSurfaces,
      backgroundTiles: c.backgroundTiles,
      groupId: c.groupId,
      orientation: c.orientation,
      state: c.state,
      mirrorSide: (c as Record<string, unknown>).mirrorSide,
      rotationScheme: (c as Record<string, unknown>).rotationScheme,
      animationGroup: (c as Record<string, unknown>).animationGroup,
      frame: (c as Record<string, unknown>).frame,
    })),
    sprites: assets.furniture,
  });

  // Layout
  const savedLayout = readLayout();
  const layout = savedLayout ?? assets.defaultLayout;
  if (layout && !savedLayout && assets.defaultLayout) {
    writeLayout(assets.defaultLayout);
  }
  send({ type: 'layoutLoaded', layout });

  // Settings
  send({
    type: 'settingsLoaded',
    soundEnabled: true,
    extensionVersion: '1.2.0-server',
    lastSeenVersion: '1.2',
    watchAllSessions: true,
    alwaysShowLabels: false,
    externalAssetDirectories: [],
  });

  // Existing agents
  const agentIds = [...agents.keys()].sort((a, b) => a - b);
  if (agentIds.length > 0) {
    const folderNames: Record<number, string> = {};
    for (const [id, agent] of agents) {
      if (agent.folderName) folderNames[id] = agent.folderName;
    }
    send({
      type: 'existingAgents',
      agents: agentIds,
      agentMeta: {},
      folderNames,
      externalAgents: {},
    });
  }

  // Pokemon sub-agents
  if (pokemonSubAgents.length > 0) {
    send({ type: 'pokemonSubAgents', subAgents: pokemonSubAgents });
  }

  // Current agent statuses and progress
  for (const [agentId, agent] of agents) {
    for (const [toolId, status] of agent.activeToolStatuses) {
      const toolName = agent.activeToolNames.get(toolId) ?? '';
      send({ type: 'agentToolStart', id: agentId, toolId, status, toolName });
    }
    if (agent.isWaiting) {
      send({ type: 'agentStatus', id: agentId, status: 'waiting' });
    }
    const progress = agentProgress.get(agentId);
    if (progress !== undefined && progress > 0) {
      send({ type: 'agentProgress', id: agentId, value: progress });
    }
  }
}

// ── HTTP server ──────────────────────────────────────────────────────────────

// Determine webview dist path: try built dist first, fall back to dev
const distWebview = path.resolve(__dirname, '..', 'dist', 'webview');
const devWebview = path.resolve(__dirname, '..', 'webview-ui');
const webviewRoot = fs.existsSync(distWebview) ? distWebview : devWebview;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

// Pokemon sprites directory
const pokemonSpritesDir = path.resolve(
  __dirname,
  '..',
  'webview-ui',
  'public',
  'assets',
  'pokemon',
);

const httpServer = http.createServer((req, res) => {
  let urlPath = req.url?.split('?')[0] || '/';
  if (urlPath === '/') urlPath = '/index.html';

  // Serve Pokemon sprites from /pokemon/
  if (urlPath.startsWith('/pokemon/')) {
    const spritePath = path.join(pokemonSpritesDir, urlPath.slice('/pokemon/'.length));
    if (!spritePath.startsWith(pokemonSpritesDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      if (fs.existsSync(spritePath)) {
        const ext = path.extname(spritePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(fs.readFileSync(spritePath));
        return;
      }
    } catch {
      /* fall through */
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const filePath = path.join(webviewRoot, urlPath);
  // Prevent directory traversal
  if (!filePath.startsWith(webviewRoot)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // SPA fallback
      const index = path.join(webviewRoot, 'index.html');
      if (fs.existsSync(index)) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(fs.readFileSync(index));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(fs.readFileSync(filePath));
  } catch {
    res.writeHead(500);
    res.end('Server error');
  }
});

// ── WebSocket server ─────────────────────────────────────────────────────────

const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  console.log('[Server] WebSocket client connected');
  clients.add(ws);

  // Send initial state
  sendInitialState(ws);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      handleClientMessage(ws, msg);
    } catch {
      /* ignore bad messages */
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    console.log('[Server] WebSocket client disconnected');
  });
});

const AGENT_NAME_POOL = [
  'Alpha',
  'Bravo',
  'Charlie',
  'Delta',
  'Echo',
  'Foxtrot',
  'Golf',
  'Hotel',
  'India',
  'Juliet',
  'Kilo',
  'Lima',
  'Mike',
  'Nova',
  'Oscar',
  'Papa',
];
let agentNameIdx = 0;

function handleClientMessage(_ws: WebSocket, msg: Record<string, unknown>): void {
  if (msg.type === 'webviewReady') {
    // Already sent initial state on connection
  } else if (msg.type === 'saveLayout') {
    writeLayout(msg.layout as Record<string, unknown>);
  } else if (msg.type === 'closeAgent') {
    const id = msg.id as number;
    // Also remove associated Pokemon sub-agents
    const toRemove = pokemonSubAgents.filter((p) => p.parentAgentId === id);
    for (const sub of toRemove) {
      const idx = pokemonSubAgents.indexOf(sub);
      if (idx !== -1) pokemonSubAgents.splice(idx, 1);
    }
    mockAgentIds.delete(id);
    removeAgent(id);
    // Broadcast updated Pokemon list
    broadcast({ type: 'pokemonSubAgents', subAgents: pokemonSubAgents });
  } else if (msg.type === 'focusAgent') {
    broadcast({ type: 'agentSelected', id: msg.id as number });
  } else if (msg.type === 'saveAgentSeats') {
    // No-op in standalone mode
  } else if (
    msg.type === 'setSoundEnabled' ||
    msg.type === 'setLastSeenVersion' ||
    msg.type === 'setAlwaysShowLabels' ||
    msg.type === 'setWatchAllSessions'
  ) {
    // Settings — no-op
  } else if (msg.type === 'openClaude' || msg.type === 'addAgent') {
    // Create a new named agent
    const name = AGENT_NAME_POOL[agentNameIdx % AGENT_NAME_POOL.length];
    agentNameIdx++;
    const agent: AgentState = {
      id: nextAgentId++,
      isExternal: true,
      projectDir: '',
      jsonlFile: `mock-${name.toLowerCase()}-${Date.now()}`,
      fileOffset: 0,
      lineBuffer: '',
      activeToolIds: new Set(),
      activeToolStatuses: new Map(),
      activeToolNames: new Map(),
      activeSubagentToolIds: new Map(),
      activeSubagentToolNames: new Map(),
      backgroundAgentToolIds: new Set(),
      isWaiting: true,
      permissionSent: false,
      hadToolsInTurn: false,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      folderName: name,
    };
    agents.set(agent.id, agent);
    mockAgentIds.add(agent.id);
    console.log(`[Server] Created new agent ${agent.id}: ${name}`);
    broadcast({ type: 'agentCreated', id: agent.id, isExternal: true, folderName: name });
    // Start simulated activity
    const delay = randomBetween(1000, 3000);
    setTimeout(() => simulateAgentActivity(agent.id), delay);
  } else if (msg.type === 'addSubAgent') {
    const pokemon = msg.pokemon as string;
    if (!pokemon) return;
    // Find the most recently created mock agent to attach to, or pick a random one
    const mockIds = [...mockAgentIds];
    if (mockIds.length === 0) return;
    const parentAgentId = mockIds[mockIds.length - 1];
    // Count existing subs for this parent to determine side
    const existingSubs = pokemonSubAgents.filter((p) => p.parentAgentId === parentAgentId);
    const side: -1 | 1 = existingSubs.length % 2 === 0 ? -1 : 1;
    const sub: PokemonSubAgent = {
      id: `poke-${parentAgentId}-${existingSubs.length}`,
      parentAgentId,
      pokemon,
      label: pokemon.charAt(0).toUpperCase() + pokemon.slice(1),
      spriteUrl: `/pokemon/${pokemon}.png`,
      side,
    };
    pokemonSubAgents.push(sub);
    console.log(`[Server] Added Pokemon sub-agent ${sub.label} to agent ${parentAgentId}`);
    broadcast({ type: 'pokemonSubAgents', subAgents: pokemonSubAgents });
  }
}

// ── Start ────────────────────────────────────────────────────────────────────

// Pre-load assets
getAssets();

// Create named mock agents + assign Pokemon sub-agents
createMockAgents();
assignPokemonToAgents();

// Simulate Pokemon sub-agent activity
setInterval(simulatePokemonActivity, 4000);

// Initial scan
const projectDir = getProjectDirPath(PROJECT_DIR);
console.log(`[Server] Project dir: ${PROJECT_DIR} -> ${projectDir}`);
scanProjectDir(projectDir);
// Also scan globally
scanAllProjectDirs();

// Periodic scanning
setInterval(() => {
  scanProjectDir(projectDir);
  scanAllProjectDirs();
}, EXTERNAL_SCAN_INTERVAL_MS);

setInterval(checkStaleAgents, 30_000);

httpServer.listen(PORT, () => {
  console.log(`\n  Pixel Agents server running at http://localhost:${PORT}\n`);
  console.log(`  Watching project: ${PROJECT_DIR}`);
  console.log(`  Claude projects dir: ${projectDir}`);
  console.log(`  Active agents: ${agents.size}\n`);
});

// Graceful shutdown — flush Langfuse traces
process.on('SIGINT', async () => {
  console.log('\n[Server] Shutting down...');
  await flushTracing();
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await flushTracing();
  process.exit(0);
});
