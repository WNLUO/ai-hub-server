'use strict';

const { JsonRpcPeer } = require('./jsonrpc.js');

/**
 * 本地模拟 ACP Agent，给协议层测试用：建会话、流式回一段文本、发一次权限请求、停止。
 * 它不模拟任何厂商行为，也不接真实模型。
 */
const peer = new JsonRpcPeer({
  stdout: process.stdin,
  stderr: { setEncoding() {}, on() {} },
  stdin: process.stdout,
  on: (event, listener) => process.stdin.on(event, listener),
});
process.stdin.setEncoding('utf8');

let counter = 0;
const sessions = new Map();
const cancelled = new Set();

peer.on('notification', (message) => {
  if (message.method === 'session/cancel') cancelled.add(message.params?.sessionId);
});

peer.on('request', async ({ id, method, params, respond }) => {
  if (method === 'initialize') {
    respond({
      protocolVersion: params?.protocolVersion ?? 1,
      agentInfo: { name: 'mock-acp-agent', version: '0.1.0' },
      agentCapabilities: { session: { list: true, load: true } },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = `mock-${++counter}`;
    sessions.set(sessionId, { cwd: params?.cwd || process.cwd(), title: `模拟会话 ${counter}` });
    respond({ sessionId });
    return;
  }

  if (method === 'session/list') {
    respond({ sessions: [...sessions].map(([sessionId, value]) => ({ sessionId, ...value })) });
    return;
  }

  if (method === 'session/load') {
    const found = sessions.get(params?.sessionId);
    if (!found) respond(undefined, { code: -32002, message: 'session not found' });
    else respond({ sessionId: params.sessionId, cwd: found.cwd });
    return;
  }

  if (method === 'session/set_title') {
    const found = sessions.get(params?.sessionId);
    if (!found) respond(undefined, { code: -32002, message: 'session not found' });
    else {
      found.title = String(params?.title || found.title);
      respond({ title: found.title });
    }
    return;
  }

  if (method === 'session/prompt') {
    const sessionId = params?.sessionId;
    if (!sessions.has(sessionId)) {
      respond(undefined, { code: -32002, message: 'session not found' });
      return;
    }
    const text = String(params?.prompt?.find((block) => block?.type === 'text')?.text ?? '');
    const toolCallId = `call-${++counter}`;
    peer.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `收到：${text}\n` } },
    });

    const granted = await peer.send('session/request_permission', {
      sessionId,
      toolCall: { toolCallId, title: '模拟工具', kind: 'execute' },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: '允许' },
        { optionId: 'deny', kind: 'reject_once', name: '拒绝' },
      ],
    }, { timeoutMs: 10000 }).then((r) => r?.optionId === 'allow').catch(() => false);

    peer.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: cancelled.has(sessionId) ? 'cancelled' : granted ? 'completed' : 'failed',
      },
    });
    peer.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: granted ? '工具已执行。\n' : '工具被拒绝。\n' },
      },
    });
    respond({ stopReason: cancelled.has(sessionId) ? 'cancelled' : 'end_turn' });
    cancelled.delete(sessionId);
    return;
  }

  respond(undefined, { code: -32601, message: `未知方法: ${method}` });
});
