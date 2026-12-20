import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedThread, submitReview, watchInstant } from './skills/reviewable-sites/assets/review_core.js';

test('each message uses its own tab URL and checkbox without changing the review link', async t => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  const base = 'https://guide.example.org/?review=r&mode=detail';
  const tabs = [a, b, a, null].map(id => base + (id ? '&codex_thread=' + id : '') + '#selection');
  const thread = { id: 'r', messages: [{ id: 'm', source: a }] };
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    assert.equal(url, '/api/reviews');
    assert.equal(method, 'POST');
    sent.push([body.get('source'), body.get('instant')]);
    return Response.json({ ok: true });
  });
  t.after(() => { delete globalThis.location; });
  for (const [i, href] of tabs.entries()) {
    globalThis.location = { href };
    assert.equal(linkedThread([thread]), thread);
    const draft = { thread, text: '请解释', anchor: { block: 'example' } };
    if (i !== 2) draft.instant = true;
    await submitReview(i === 0 ? 'new' : 'reply', draft);
    assert.equal(location.href, href);
  }
  assert.deepEqual(sent, [[a, '1'], [b, '1'], [a, null], [null, '1']]);
});

test('watch after reload returns fresh threads once and stops on completion or error', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout', () => 1);
  const updates = [];
  const done = [{ id: 'r', status: 'open', messages: [{ role: 'codex' }] }];
  const error = [{ id: 'r', instant: { state: 'error', error: '未能创建侧聊' } }];
  const responses = [[{ id: 'r', instant: { state: 'running' } }], done, error];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ threads: responses.shift() }));
  const tick = () => schedule.mock.calls.at(-1).arguments[0]();
  watchInstant('r', threads => updates.push(threads));
  await tick();
  assert.deepEqual(updates, []);
  await tick();
  assert.equal(schedule.mock.callCount(), 2);
  watchInstant('r', threads => updates.push(threads));
  await tick();
  assert.deepEqual(updates, [done, error]);
  assert.equal(schedule.mock.callCount(), 3);
});

test('stopping a watcher ignores an in-flight refresh and schedules no more work', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout', () => 1);
  t.mock.method(globalThis, 'clearTimeout', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({ threads: [] }));
  const stop = watchInstant('r', () => assert.fail('late callback'));
  const refresh = schedule.mock.calls[0].arguments[0]();
  stop();
  await refresh;
  assert.equal(clearTimeout.mock.callCount(), 1);
  assert.equal(schedule.mock.callCount(), 1);
});
