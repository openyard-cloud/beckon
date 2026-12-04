// When the Claude account runs out of usage (a subscription's 5-hour or weekly limit), every
// request is refused until the limit resets, and a run stops where it was. Claude Code says so in
// its stream: an assistant message marked api_error "usage_limit_reached" with the limit and when
// it resets (also on a team member's messages), a rate_limit_event with status "rejected", and,
// for a member in the background, the text of its failed task ("You've hit your 5-hour limit ·
// resets 12:50pm (Asia/Saigon)"). beckon reads these to say so in the thread and to continue the
// work once the limit resets (see Beckon.onLimit).

const LIMIT_TEXT = /\bhit your (?:[\w-]+ )*limit\b/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const toMs = (t) => (typeof t === 'number' && t > 0 ? (t < 1e12 ? t * 1000 : t) : null);

const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (typeof c?.text === 'string' ? c.text : typeof c?.content === 'string' ? c.content : '')).join('\n') : '');

// The text of an event that reports an error from the API, and only such events: an agent that
// writes "hit your limit" in its own answer or reads it in a file has not hit one.
function errorText(e) {
  if (e?.type === 'assistant' && (e.error || e.is_api_error_message || e.message?.model === '<synthetic>')) return textOf(e.message?.content);
  if (e?.type === 'result' && e.is_error) return String(e.result ?? '');
  if (e?.type === 'system' && e.subtype === 'task_notification' && e.status === 'failed') return String(e.summary ?? '');
  if (e?.type === 'user') {
    const text = textOf(e.message?.content);
    if (/<task-notification>/.test(text) && /<status>failed<\/status>/.test(text)) return text;
  }
  return '';
}

// "resets 12:50pm", "resets 3am", "resets Dec 7, 4pm", in this machine's time zone (the CLI writes
// them in its own, and it runs here). The next such moment from now, or null.
export function parseResets(text, now = Date.now()) {
  const m = String(text).match(/\bresets\s+(?:(?:on\s+)?([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b/i);
  if (!m) return null;
  const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  const minute = Number(m[4] ?? 0);
  const d = new Date(now);
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (m[1] && month < 0) return null;
  const at = month >= 0 ? new Date(d.getFullYear(), month, Number(m[2]), hour, minute) : new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute);
  // A limit always resets ahead, so a time just past is the reset that came while the message
  // travelled (the limit lifts now); one long past is the next such time.
  if (at.getTime() < now - 60 * 60_000) {
    if (month >= 0) at.setFullYear(at.getFullYear() + 1);
    else at.setDate(at.getDate() + 1);
  }
  return at.getTime();
}

/** The usage limit an event of a run's stream reports: { resetsAt (ms or null), exact, kind }, or null. */
export function limitHit(e, now = Date.now()) {
  if (e?.type === 'rate_limit_event') {
    const info = e.rate_limit_info ?? {};
    if (info.status !== 'rejected' || info.isUsingOverage) return null;
    return { resetsAt: toMs(info.resetsAt), exact: Boolean(toMs(info.resetsAt)), kind: info.rateLimitType ?? null };
  }
  if (e?.api_error === 'usage_limit_reached') {
    const info = e.api_error_params?.rate_limit_info ?? {};
    const exact = toMs(info.resetsAt);
    return { resetsAt: exact ?? parseResets(errorText(e), now), exact: Boolean(exact), kind: info.rateLimitType ?? null };
  }
  const text = errorText(e);
  if (!LIMIT_TEXT.test(text)) return null;
  // Read from the words, to the minute: an exact time from another event wins over it.
  return { resetsAt: parseResets(text, now), exact: false, kind: /5-hour|five.hour/i.test(text) ? 'five_hour' : /weekly|7-day|seven.day/i.test(text) ? 'seven_day' : null };
}

/** "5-hour", "weekly" or "" for a rateLimitType. */
export function limitName(kind) {
  if (kind === 'five_hour') return '5-hour';
  if (String(kind ?? '').startsWith('seven_day')) return 'weekly';
  return '';
}

/** When a limit resets, for people: "12:50" today, "Mon 7 Dec 16:00" on another day. */
export function resetTime(ms, now = Date.now()) {
  const at = new Date(ms);
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  return `${at.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}
