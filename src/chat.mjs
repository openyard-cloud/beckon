import { isTelegram } from './telegram.mjs';

// beckon talks to "slack": an object with call(method, body), upload() and download(). With Telegram set up
// too, this stands in that place and hands each call to the one the channel or person is in.

// A mention of someone in Telegram means nothing in Slack: drop it from what Slack is sent.
function withoutTelegramMentions(value) {
  if (typeof value === 'string') return value.replace(/<@UTG\d+>(,? ?)/g, '');
  if (Array.isArray(value)) return value.map(withoutTelegramMentions);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutTelegramMentions(v)]));
  return value;
}

export class ChatRouter {
  constructor({ slack = null, telegram = null } = {}) {
    if (!slack && !telegram) throw new Error('beckon needs Slack or Telegram to talk through');
    this.slack = slack;
    this.telegram = telegram;
  }

  where(target) {
    const telegram = isTelegram(target);
    const backend = telegram ? this.telegram : this.slack;
    if (!backend) throw new Error(`${telegram ? 'Telegram' : 'Slack'} is not set up in this beckon (${target})`);
    return backend;
  }

  async call(method, body = {}) {
    // beckon asks once who it is: Slack's answer when there is a Slack, since only Slack messages
    // carry the bot's ID as a mention. Telegram is still asked, so a bad token shows at start.
    if (method === 'auth.test') {
      const telegram = this.telegram ? await this.telegram.call(method, body) : null;
      return this.slack ? this.slack.call(method, body) : telegram;
    }
    if (method === 'conversations.list') return this.slack ? this.slack.call(method, body) : { ok: true, channels: [] };
    const backend = this.where(body.channel ?? body.user);
    return backend.call(method, backend === this.slack ? withoutTelegramMentions(body) : body);
  }

  upload(args) {
    return this.where(args.channel).upload(args);
  }

  // Files people attach come from Slack: Telegram messages carry none that beckon reads.
  download(url, opts) {
    if (!this.slack) throw new Error('Slack is not set up in this beckon');
    return this.slack.download(url, opts);
  }
}
