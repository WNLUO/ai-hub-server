'use strict';

/**
 * 全流程测试用的脚本 ACP Agent：按场景文件回放确定的文本、工具调用与权限审批，
 * 不连任何模型供应商、不产生 token。由桌面 core 通过 /api/agent 直接拉起。
 *
 * 场景文件格式见同目录 scenario.json：turns 按顺序消费 session/prompt，
 * 每条可声明 tool / permission / text / stopReason / delayMs。
 */
const fs = require('node:fs');
const { JsonRpcPeer } = require('../../core/src/jsonrpc.js');

const scenarioPath = process.argv[2] || process.env.DSH_TEST_SCENARIO || '';
const scenario = scenarioPath ? JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) : {
  protocolVersion: 1,
  turns: [{ text: '收到', tool: { title: '模拟工具', kind: 'execute' }, permission: true }],
};

const peer = new JsonRpcPeer({
  stdout: process.stdin,
  stderr: { setEncoding() {}, on() {} },
  stdin: process.stdout,
  on: (event, listener) => process.stdin.on(event, listener),
});
process.stdin.setEncoding('utf8');

let seq = 0;
const sessions = new Map();
const cancelled = new Set();

peer.on('notification', (message) => {
  if (message.method === 'session/cancel' && message.params?.sessionId) {
    cancelled.add(message.params.sessionId);
  }
});

function update(sessionId, value) {
  peer.send('session/update', { sessionId, update: value }, { notification: true });
}

function delay(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

peer.on('request', async ({ id, method, params, respond }) => {
  if (method === 'initialize') {
    respond({
      protocolVersion: Number(scenario.protocolVersion || 1),
      agentInfo: { name: 'full-flow-script-agent', version: '1.0.0' },
      agentCapabilities: { session: { list: true, load: true } },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = `flow-${++seq}`;
    sessions.set(sessionId, { cwd: params?.cwd || process.cwd(), title: `测试会话 ${seq}` });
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
    const text = (Array.isArray(params?.content) ? params.content : [])
      .filter((block) => block && block.type === 'text')
      .map((block) => block.text)
      .join('');
    const turns = Array.isArray(scenario.turns) && scenario.turns.length ? scenario.turns : [{}];
    const turnIndex = Math.min(seq - 1, turns.length - 1);
    const turn = turns[Math.max(0, turnIndex)];
    await delay(Number(turn.delayMs || 0));

    let allowed = true;
    if (turn.tool) {
      const toolCallId = `call-${sessionId}-${turnIndex + 1}`;
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, ...turn.tool });
      if (turn.permission) {
        const answer = await peer.send('session/request_permission', {
          sessionId,
          toolCall: { toolCallId, ...turn.tool },
          options: [
            { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
            { optionId: 'reject_once', name: '拒绝一次', kind: 'reject_once' },
          ],
        });
        allowed = String(answer?.optionId || '') === 'allow_once';
      }
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: allowed ? 'completed' : 'failed',
        content: { type: 'content', content: { type: 'text', text: allowed ? '工具已完成' : '工具被拒绝' } },
      });
    }

    const reply = allowed ? (turn.text ?? `收到：${text}`) : (turn.deniedText ?? '工具被拒绝。');
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
    respond({ stopReason: cancelled.has(sessionId) ? 'cancelled' : (turn.stopReason || 'end_turn') });
    cancelled.delete(sessionId);
    return;
  }

  respond(undefined, { code: -32601, message: `未知方法: ${method}` });
});
