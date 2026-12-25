'use strict';

// 2026-12-16：交互中间层的挂起、推卡、答案校验、幂等、超时与取消用例。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createInteractionBroker } = require('../src/interaction-broker.js');

const QUESTIONS = [
  {
    id: 'q1',
    question: '选一个',
    options: [{ label: '甲' }, { label: '乙', description: '第二个' }],
  },
  {
    id: 'q2',
    question: '补充说明',
  },
];

function mount() {
  const broker = createInteractionBroker();
  const frames = [];
  broker.setPublisher((sessionId, frame) => frames.push({ sessionId, frame }));
  return { broker, frames };
}

test('ask 推一张提问卡，answer 校验后结算并回答案', async () => {
  const { broker, frames } = mount();
  const pending = broker.ask({ sessionId: 's1', questions: QUESTIONS });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].frame.type, 'question/requested');
  assert.equal(frames[0].frame.sessionId, 's1');
  assert.equal(frames[0].frame.questions[0].options[0].label, '甲');

  const result = broker.answer({
    rpcId: pending.rpcId,
    sessionId: 's1',
    answers: [
      { id: 'q1', selected: ['乙'] },
      { id: 'q2', selected: [], custom: '补充' },
    ],
  });
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(await pending, {
    outcome: 'answered',
    answers: [
      { id: 'q1', selected: ['乙'] },
      { id: 'q2', selected: [], custom: '补充' },
    ],
  });
  assert.equal(frames.at(-1).frame.type, 'question/resolved');
  assert.equal(frames.at(-1).frame.questionRpcId, pending.rpcId);
});

test('答案形状不合法不结算，会话不匹配也拒绝', async () => {
  const { broker } = mount();
  const pending = broker.ask({ sessionId: 's1', questions: QUESTIONS });
  assert.deepEqual(broker.answer({
    rpcId: pending.rpcId,
    sessionId: 's2',
    answers: [{ id: 'q1', selected: ['甲'] }, { id: 'q2', selected: [], custom: 'x' }],
  }), { accepted: false, reason: 'session-mismatch' });
  assert.deepEqual(broker.answer({
    rpcId: pending.rpcId,
    sessionId: 's1',
    answers: [{ id: 'q1', selected: ['不存在'] }, { id: 'q2', selected: [], custom: 'x' }],
  }), { accepted: false, reason: 'bad-answer' });
  assert.equal(broker.size, 1);
  broker.cancel(pending.rpcId);
  assert.equal((await pending).outcome, 'cancelled');
});

test('同一答案重发幂等，不同答案不再接受', async () => {
  const { broker } = mount();
  const pending = broker.ask({ sessionId: 's1', questions: QUESTIONS });
  const answers = [{ id: 'q1', selected: ['甲'] }, { id: 'q2', selected: [], custom: '好' }];
  assert.equal(broker.answer({ rpcId: pending.rpcId, sessionId: 's1', answers }).accepted, true);
  assert.deepEqual(broker.answer({ rpcId: pending.rpcId, sessionId: 's1', answers }), { accepted: true, replayed: true });
  assert.equal(broker.answer({
    rpcId: pending.rpcId,
    sessionId: 's1',
    answers: [{ id: 'q1', selected: ['乙'] }, { id: 'q2', selected: [], custom: '好' }],
  }).accepted, false);
});

test('超时与主动取消都会收卡并给出结局', async () => {
  const { broker, frames } = mount();
  const timed = broker.ask({ sessionId: 's1', questions: QUESTIONS, timeoutMs: 20 });
  assert.equal((await timed).outcome, 'timed_out');
  assert.equal(frames.at(-1).frame.type, 'question/resolved');

  const cancelled = broker.ask({ sessionId: 's2', questions: QUESTIONS });
  broker.cancelSession('s2');
  assert.equal((await cancelled).outcome, 'cancelled');
});

test('同一会话只挂一张待答卡，并发第二张明确拒绝而不是永远等', async () => {
  const { broker } = mount();
  const pending = broker.ask({ sessionId: 's1', questions: QUESTIONS });
  const extra = await broker.ask({ sessionId: 's1', questions: QUESTIONS });
  assert.deepEqual(extra, { outcome: 'declined', reason: 'queue-full' });
  broker.cancel(pending.rpcId);
});

test('代码/差异详情保留原始空白，只把 http(s) 链接带出去', async () => {
  const { broker, frames } = mount();
  const pending = broker.ask({
    sessionId: 's1',
    questions: [{
      id: 'q1',
      question: '看这段',
      detail: '  const a = 1;\n    return a;',
      detailFormat: 'code',
      links: [
        { label: '文档', url: 'https://example.com/doc' },
        { label: '坏链接', url: 'javascript:alert(1)' },
      ],
    }],
  });
  const question = frames[0].frame.questions[0];
  assert.equal(question.detail, '  const a = 1;\n    return a;');
  assert.equal(question.detailFormat, 'code');
  assert.deepEqual(question.links, [{ label: '文档', url: 'https://example.com/doc' }]);
  broker.cancel(pending.rpcId);
});
