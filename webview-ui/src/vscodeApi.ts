import { isBrowserRuntime } from './runtime';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

let ws: WebSocket | null = null;
let wsReady = false;
const wsQueue: unknown[] = [];

// Buffer incoming messages until the React message handler registers
const incomingBuffer: unknown[] = [];
let listenerReady = false;

/** Call from useExtensionMessages after registering the window message listener */
export function flushIncomingBuffer(): void {
  listenerReady = true;
  for (const data of incomingBuffer) {
    window.dispatchEvent(new MessageEvent('message', { data }));
  }
  incomingBuffer.length = 0;
}

function getWsUrl(): string {
  const loc = window.location;
  const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${loc.host}`;
}

function connectWebSocket(): void {
  if (!isBrowserRuntime) return;
  ws = new WebSocket(getWsUrl());

  ws.onopen = () => {
    wsReady = true;
    // Flush queued outgoing messages
    for (const msg of wsQueue) {
      ws!.send(JSON.stringify(msg));
    }
    wsQueue.length = 0;
  };

  ws.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data as string);
      if (listenerReady) {
        // Dispatch directly — React handler is ready
        window.dispatchEvent(new MessageEvent('message', { data }));
      } else {
        // Buffer until React mounts and registers the handler
        incomingBuffer.push(data);
      }
    } catch {
      /* ignore */
    }
  };

  ws.onclose = () => {
    wsReady = false;
    ws = null;
    // Reconnect after 2s
    setTimeout(connectWebSocket, 2000);
  };

  ws.onerror = () => {
    ws?.close();
  };
}

// Initialize WebSocket connection in browser mode
if (isBrowserRuntime) {
  connectWebSocket();
}

function browserPostMessage(msg: unknown): void {
  if (wsReady && ws) {
    ws.send(JSON.stringify(msg));
  } else {
    wsQueue.push(msg);
  }
}

export const vscode: { postMessage(msg: unknown): void } = isBrowserRuntime
  ? { postMessage: browserPostMessage }
  : (acquireVsCodeApi() as { postMessage(msg: unknown): void });
