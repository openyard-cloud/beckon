import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitHit, parseResets, limitName, resetTime } from '../src/limit.mjs';

const now = new Date(2026, 11, 4, 12, 46).getTime();

test('the limit refusal on an assistant message, with when it resets', () => {
  const e = { type: 'assistant', error: 'rate_limit', api_error: 'usage_limit_reached', api_error_params: { rate_limit_info: { status: 'rejected', resetsAt: 1796363400, rateLimitType: 'five_hour' } }, message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 12:50pm (Asia/Saigon)" }] } };
  assert.deepEqual(limitHit(e, now), { resetsAt: 1796363400_000, exact: true, kind: 'five_hour' });
});

test('a rate_limit_event counts only once requests are refused', () => {
  const info = (status, extra = {}) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt: 1796634000, rateLimitType: 'seven_day', ...extra } });
  assert.equal(limitHit(info('allowed_warning'), now), null);
  assert.equal(limitHit(info('rejected', { isUsingOverage: true }), now), null);
  assert.deepEqual(limitHit(info('rejected'), now), { resetsAt: 1796634000_000, exact: true, kind: 'seven_day' });
});

test('a member that failed on the limit, from the text of its task', () => {
  const summary = 'Agent "Mini: banner" failed: Agent terminated early due to an API error: You\'ve hit your 5-hour limit · resets 12:50pm (Asia/Saigon) (error type rate_limit, HTTP 429)';
  const hit = limitHit({ type: 'system', subtype: 'task_notification', status: 'failed', summary }, now);
  assert.equal(hit.kind, 'five_hour');
  assert.equal(hit.exact, false);
  assert.equal(hit.resetsAt, new Date(2026, 11, 4, 12, 50).getTime());
  const user = { type: 'user', message: { content: `<task-notification>\n<status>failed</status>\n<summary>${summary}</summary>` } };
  assert.equal(limitHit(user, now).resetsAt, new Date(2026, 11, 4, 12, 50).getTime());
});

test('the words alone in an answer or a file are not a limit', () => {
  const said = "beckon tells people when they hit your 5-hour limit · resets 1pm";
  assert.equal(limitHit({ type: 'assistant', message: { model: 'claude', content: [{ type: 'text', text: said }] } }, now), null);
  assert.equal(limitHit({ type: 'result', is_error: false, result: said }, now), null);
  assert.equal(limitHit({ type: 'user', message: { content: [{ type: 'tool_result', content: said }] } }, now), null);
  assert.equal(limitHit({ type: 'system', subtype: 'task_notification', status: 'completed', summary: said }, now), null);
});

test('reset times in the text', () => {
  assert.equal(parseResets('resets 12:50pm (Asia/Saigon)', now), new Date(2026, 11, 4, 12, 50).getTime());
  assert.equal(parseResets('resets 3am', now), new Date(2026, 11, 5, 3, 0).getTime(), 'an hour already past is tomorrow');
  assert.equal(parseResets('resets 12:10pm', now), new Date(2026, 11, 4, 12, 10).getTime(), 'a time just past is the reset that came meanwhile');
  assert.equal(parseResets('resets Dec 7, 4pm', now), new Date(2026, 11, 7, 16, 0).getTime());
  assert.equal(parseResets('resets Jan 2 at 9am', now), new Date(2027, 0, 2, 9, 0).getTime());
  assert.equal(parseResets('no time here', now), null);
});

test('names and times for people', () => {
  assert.equal(limitName('five_hour'), '5-hour');
  assert.equal(limitName('seven_day_opus'), 'weekly');
  assert.equal(limitName(null), '');
  assert.equal(resetTime(new Date(2026, 11, 4, 12, 50).getTime(), now), '12:50');
  assert.equal(resetTime(new Date(2026, 11, 7, 16, 0).getTime(), now), 'Mon 7 Dec 16:00');
});
