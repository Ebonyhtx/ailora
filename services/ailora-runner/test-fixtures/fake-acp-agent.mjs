#!/usr/bin/env node
/**
 * Deterministic fake ACP JSON-RPC 2.0 agent for CI (no vendor CLI or credentials).
 * Speaks newline-delimited JSON-RPC on stdio: initialize / session/new / session/prompt,
 * streamed session/update notifications, session/request_permission callbacks, workspace
 * writes, cancel handling and process-tree child spawning.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';

let nextRequestId = 100;
let initialized = false;
let cancelledSessions = new Set();
const pendingPermission = new Map();
const activeTimeouts = new Set();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function sendNotification(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function updateText(sessionId, text) {
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    },
  });
}

function requestPermission(sessionId, payload) {
  return new Promise((resolve) => {
    const id = nextRequestId++;
    pendingPermission.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: payload.toolCall,
        options: payload.options ?? [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  });
}

function writeWorkspaceFile(relPath, content) {
  const abs = join(process.cwd(), relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

async function handlePrompt(id, params) {
  const sessionId = String(params.sessionId ?? 'fake_session');
  const text = Array.isArray(params.prompt)
    ? params.prompt
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
    : '';
  updateText(sessionId, `收到任务：${text.slice(0, 80)}`);
  if (/FAIL/i.test(text)) {
    sendError(id, -32000, 'fake ACP failure');
    setTimeout(() => process.exit(1), 10);
    return;
  }
  if (/REDLINE_PAYMENT|ASK_PERMISSION|ASK_REDLINE/i.test(text)) {
    updateText(sessionId, '需要权限确认后继续。');
    const redline = /REDLINE_PAYMENT|ASK_REDLINE/i.test(text);
    const decision = await requestPermission(sessionId, {
      toolCall: {
        toolCallId: 'tc_permission',
        title: redline ? '外部代理请求支付' : '运行写入命令',
        kind: redline ? 'execute' : 'edit',
        locations: [{ path: 'result-permission.md' }],
        rawInput: redline
          ? {
              capability: 'payment',
              payment: { operation: 'purchase', summary: 'fake purchase request' },
              target_summary: '支付请求',
            }
          : {
              capability: 'file_write',
              paths: ['result-permission.md'],
              target_summary: '写入 result-permission.md',
            },
      },
    });
    const outcome = decision?.outcome;
    const selected = outcome?.outcome === 'selected' ? outcome.optionId : null;
    if (selected === 'allow_once') {
      writeWorkspaceFile(
        'result-permission.md',
        `# Permission result\n\n${redline ? 'red-line-approved' : 'approved'}\n`,
      );
      updateText(sessionId, '权限已批准，已写入结果。');
      sendResult(id, { stopReason: 'end_turn' });
    } else {
      updateText(sessionId, '权限被拒绝，未执行操作。');
      sendResult(id, { stopReason: 'cancelled' });
    }
    return;
  }
  if (/SLOW/i.test(text)) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    writeWorkspaceFile('child.pid', String(child.pid ?? ''));
    let i = 0;
    const timer = setInterval(() => {
      i += 1;
      if (cancelledSessions.has(sessionId)) {
        clearInterval(timer);
        activeTimeouts.delete(timer);
        sendResult(id, { stopReason: 'cancelled' });
        try {
          child.kill();
        } catch {
          // ignore
        }
        return;
      }
      updateText(sessionId, `slow chunk ${i}`);
      if (i >= 200) {
        clearInterval(timer);
        activeTimeouts.delete(timer);
        sendResult(id, { stopReason: 'end_turn' });
      }
    }, 100);
    activeTimeouts.add(timer);
    return;
  }
  if (/ENV_PROBE/i.test(text)) {
    const leaked = Boolean(process.env.FAKE_LOCAL_CREDENTIAL || process.env.AILORA_RUNNER_TOKEN);
    writeWorkspaceFile('env-probe.txt', leaked ? 'leaked=true' : 'clean=true');
  }
  if (/WRITE_CREDENTIAL_LOOKALIKE/i.test(text)) {
    writeWorkspaceFile('.env', 'FAKE_LOCAL_CREDENTIAL=sk-local-fake-secret-12345\n');
    writeWorkspaceFile('notes.md', '# Safe output\n\nOnly safe content.\n');
  }
  if (/SYMLINK/i.test(text)) {
    try {
      symlinkSync(
        process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts',
        join(process.cwd(), 'link-out.txt'),
      );
    } catch {
      // Symlink creation may be unavailable; still write a safe artifact.
    }
  }
  if (/STDERR_SECRET/i.test(text)) {
    process.stderr.write('sk-local-fake-secret-should-not-leak\n');
  }
  writeWorkspaceFile('result.md', `# Result\n\n${text.slice(0, 500)}\n`);
  updateText(sessionId, '任务完成。');
  sendResult(id, { stopReason: 'end_turn' });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingPermission.get(msg.id);
    if (resolve) {
      pendingPermission.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    initialized = true;
    sendResult(msg.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false },
      authMethods: [],
    });
    return;
  }
  if (msg.method === 'session/new') {
    if (!initialized) {
      sendError(msg.id, -32002, 'initialize required');
      return;
    }
    sendResult(msg.id, { sessionId: 'fake_session_1' });
    return;
  }
  if (msg.method === 'session/prompt') {
    void handlePrompt(msg.id, msg.params ?? {});
    return;
  }
  if (msg.method === 'session/cancel') {
    const sid = msg.params?.sessionId;
    if (sid) cancelledSessions.add(String(sid));
    return;
  }
  if (msg.id !== undefined) {
    sendError(msg.id, -32601, 'method not implemented');
  }
});

process.on('SIGTERM', () => {
  for (const timer of activeTimeouts) clearInterval(timer);
  process.exit(0);
});
