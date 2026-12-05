import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, watch, existsSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { SecretBroker, runJson, peekabooTypist } from './secrets.mjs';
import { RelayClient } from './relay.mjs';
import { PasskeyStore } from './passkeys.mjs';
import { join } from 'node:path';
import { beckonHome, homePaths, loadEnvFile, loadConfig, validateConfig } from './config.mjs';
import { SlackApi, SocketClient } from './slack.mjs';
import { TelegramChat } from './telegram.mjs';
import { ChatRouter } from './chat.mjs';
import { StateStore } from './state.mjs';
import { startHookServer } from './hookserver.mjs';
import { Beckon } from './daemon.mjs';
import { ZaloOA } from './zalo.mjs';

export function log(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

export async function start(env = process.env) {
  const paths = homePaths(beckonHome(env));
  loadEnvFile(paths.env, env);
  const config = loadConfig(paths.config);
  // beckon talks through Slack, Telegram, or both. Slack needs its two tokens together.
  const botToken = env.SLACK_BOT_TOKEN || '';
  const appToken = env.SLACK_APP_TOKEN || '';
  const telegramToken = env.TELEGRAM_BOT_TOKEN || '';
  const withSlack = !!(botToken || appToken);
  if (!withSlack && !telegramToken) throw new Error(`No Slack or Telegram token yet. Run "beckon init", or put the tokens in ${paths.env}.`);
  if (withSlack && !botToken.startsWith('xoxb-')) throw new Error(`SLACK_BOT_TOKEN (xoxb-...) is missing. Put it in ${paths.env}.`);
  if (withSlack && !appToken.startsWith('xapp-')) throw new Error(`SLACK_APP_TOKEN (xapp-...) is missing. Put it in ${paths.env}.`);
  mkdirSync(paths.worktrees, { recursive: true });
  if (env.BECKON_CAFFEINATE === '1' && process.platform === 'darwin') {
    spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore', detached: true }).unref();
  }

  const relay = startRelay(config.secretRelay, env);
  const secretSetup = relay ? startSecrets(config.secretRelay, relay, paths.home) : null;
  // Customer care on a Zalo OA: its events come through the relay.
  let zaloOA = null;
  if (config.zalo) {
    zaloOA = new ZaloOA({ file: join(paths.home, 'zalo.json'), log });
    const missing = zaloOA.missing();
    if (!relay) log('Zalo desk is off: it needs the relay (secretRelay and BECKON_RELAY_TOKEN)');
    else if (missing.length) log(`Zalo desk is waiting for its keys: ${missing.join(', ')} (beckon zalo set <name>)`);
  }

  const telegram = telegramToken ? new TelegramChat(telegramToken, { log, stateFile: join(paths.home, 'telegram.json') }) : null;
  const slack = new ChatRouter({ slack: withSlack ? new SlackApi(botToken) : null, telegram });
  const state = new StateStore(paths.state);
  const beckon = new Beckon({
    config,
    slack,
    state,
    worktreesDir: paths.worktrees,
    hookScript: fileURLToPath(new URL('../bin/beckon-hook.mjs', import.meta.url)),
    env,
    log,
    configFile: paths.config,
    zaloOA,
    secrets: secretSetup?.broker ?? null,
    secretScript: fileURLToPath(new URL('../bin/beckon-secret.mjs', import.meta.url)),
    attachScript: fileURLToPath(new URL('../bin/beckon-attach.mjs', import.meta.url)),
  });
  beckon.configText = readFileSync(paths.config, 'utf8');
  const hook = await startHookServer((body) => beckon.onHook(body), { log });
  await beckon.start({ hook });
  if (relay && beckon.desk) {
    relay.handlers.zalo = (event) => beckon.desk.onWebhook(event);
    // The refresh token lasts 3 months from its last use: refreshing twice a day keeps the OA
    // connected through quiet months, and says early when it no longer works. (With token-url,
    // this asks that URL, which keeps its own chain alive the same way.)
    const keepToken = () => zaloOA.missing().length || zaloOA.token().catch((e) => log(`Zalo: ${e.message}`));
    keepToken();
    setInterval(keepToken, 12 * 60 * 60_000).unref();
  }
  relay?.start();

  const socket = withSlack ? new SocketClient(appToken, { log }) : null;
  const safely = (label, fn) => (arg) => {
    Promise.resolve()
      .then(() => fn(arg))
      .catch((e) => log(`${label} failed: ${e.stack ?? e.message}`));
  };
  for (const [source, name] of [[socket, 'Slack'], [telegram, 'Telegram']]) {
    if (!source) continue;
    source.on('event', safely('Event', (ev) => beckon.handleEvent(ev)));
    source.on('interactive', safely('Button', (p) => beckon.handleInteractive(p)));
    source.on('ready', () => log(`Listening for ${name} messages`));
    await source.start();
  }
  watchConfig(paths.config, beckon);

  let stopping = false;
  const shutdown = async (signal, graceMs = beckon.config.shutdownGraceMinutes * 60_000) => {
    if (stopping) {
      log(`Got ${signal} again, stopping now`);
      await beckon.stopAll();
      process.exit(0);
    }
    stopping = true;
    log(`Got ${signal}, finishing running tasks before stopping`);
    await beckon.shutdownGracefully(graceMs);
    secretSetup?.broker.cancelAll('beckon is shutting down');
    relay?.stop();
    socket?.stop();
    await telegram?.stop();
    await hook.close();
    process.exit(0);
  };
  // launchd kills a LaunchAgent 60 seconds after SIGTERM, whatever ExitTimeOut says. Stop in time
  // to deny open approvals cleanly instead of leaving buttons that nothing answers.
  const termGrace = () => Math.min(beckon.config.shutdownGraceMinutes * 60_000, process.platform === 'darwin' ? 45_000 : Infinity);
  process.on('SIGTERM', () => shutdown('SIGTERM', termGrace()));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // `beckon service restart` on macOS: drain for the full grace period, then exit; launchd's
  // KeepAlive starts beckon again.
  process.on('SIGUSR2', () => shutdown('SIGUSR2 (restart)'));
}

// Edits to config.json take effect without a restart. A file that does not parse or validate is
// ignored (beckon keeps the config it has) and the problems go to the log.
export function watchConfig(file, beckon, { debounceMs = 500 } = {}) {
  let timer = null;
  const reload = () => {
    timer = null;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return;
    }
    if (text === beckon.configText) return;
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      log(`${file} changed but is not valid JSON, keeping the old config: ${e.message}`);
      beckon.configText = text;
      return;
    }
    const { config: next, errors } = validateConfig(raw);
    beckon.configText = text;
    if (errors.length) {
      log(`${file} changed but has problems, keeping the old config:\n  - ${errors.join('\n  - ')}`);
      return;
    }
    beckon.applyConfig(next, text).catch((e) => log(`Could not apply the new config: ${e.message}`));
  };
  // The folder is watched rather than the file, because editors often replace the file.
  const watcher = watch(dirname(file), (_, name) => {
    if (name && name !== basename(file)) return;
    clearTimeout(timer);
    timer = setTimeout(reload, debounceMs);
  });
  watcher.unref?.();
  return watcher;
}

// The relay (relay/, deployed to Cloudflare): an outbound WebSocket that brings secrets typed on a
// phone and Zalo webhook events to this machine.
function startRelay(settings, env) {
  if (!settings) return null;
  const token = env.BECKON_RELAY_TOKEN;
  if (!token || token.length < 32) {
    log('The relay is off: BECKON_RELAY_TOKEN is missing from ~/.beckon/env');
    return null;
  }
  const relay = new RelayClient({ url: settings.url, token, log });
  relay.once('ready', () => log(`Connected to the relay ${settings.url}`));
  return relay;
}

// The secret handoff. Needs the relay, the beckon-ax helper (compiled from
// helpers/ax-focus.swift on first use) and the openyard Peekaboo build with `type --secret-stdin`.
function startSecrets(settings, relay, home) {
  if (!existsSync(settings.axHelperPath)) {
    const source = fileURLToPath(new URL('../helpers/ax-focus.swift', import.meta.url));
    mkdirSync(dirname(settings.axHelperPath), { recursive: true });
    const built = spawnSync('swiftc', ['-O', '-o', settings.axHelperPath, source], { encoding: 'utf8' });
    if (built.status !== 0) {
      log(`Secret handoff is off: could not build ${settings.axHelperPath} (${(built.stderr || built.error?.message || '').trim().split('\n').pop()})`);
      return null;
    }
  }
  if (!existsSync(settings.peekabooPath)) {
    log(`Secret handoff is off: ${settings.peekabooPath} is missing (build openyard-cloud/Peekaboo)`);
    return null;
  }
  const broker = new SecretBroker({
    relayUrl: settings.url,
    relay,
    passkeys: new PasskeyStore(join(home, 'passkeys.json')),
    ttlMs: settings.ttlMinutes * 60_000,
    readFocus: (app) => runJson(settings.axHelperPath, [app]),
    typeSecret: peekabooTypist(settings.peekabooPath),
    log,
  });
  return { broker, relay };
}
