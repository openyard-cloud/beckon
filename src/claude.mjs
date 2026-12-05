import { spawn } from 'node:child_process';

// Settings passed with --settings: the hooks that route tool use through beckon, plus a Stop
// hook that keeps the run going until it has closed the browser tabs it opened. They add
// to the user's and the repository's own settings rather than replacing them. With a
// contextWindow, the session is compacted near that many tokens instead of the model's own limit.
export function hookSettings({ nodePath, hookScript, timeoutSeconds, contextWindow = 0 }) {
  const q = (s) => `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
  const command = (kind) => `${q(nodePath)} ${q(hookScript)} ${kind}`;
  return {
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: command('pre'), timeout: timeoutSeconds }] }],
      PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: command('permission'), timeout: timeoutSeconds }] }],
      Stop: [{ hooks: [{ type: 'command', command: command('stop'), timeout: 30 }] }],
      // A connector that asks the person to confirm in the middle of a tool call (every server).
      Elicitation: [{ matcher: '*', hooks: [{ type: 'command', command: command('elicit'), timeout: timeoutSeconds }] }],
    },
    ...(contextWindow > 0 ? { autoCompactWindow: contextWindow } : {}),
  };
}

export function claudeArgs({ sessionId, resume, fork = false, model, permissionMode, settings, appendPrompt, systemPrompt = null, tools = null, strictMcp = false, noChrome = false, name, mcpConfig, agent, agents = null, pluginDirs = [], addDirs = [] }) {
  // Input as stream-json too: messages written to stdin while the run works reach it mid-turn.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];
  if (resume) {
    args.push('--resume', sessionId);
    // A look back over the conversation (see learn.mjs): a copy of it, so the thread's own
    // conversation does not change, kept nowhere once it ends.
    if (fork) args.push('--fork-session', '--no-session-persistence');
  } else {
    args.push('--session-id', sessionId);
    if (name) args.push('--name', name);
  }
  // A project agent: Claude Code runs the session as that agent (its prompt, tools and model),
  // with the agent's own skills loaded as plugins for this run only.
  // Agents beckon defines itself (name -> { description, prompt, model }), on top of the files.
  if (agents && Object.keys(agents).length) args.push('--agents', JSON.stringify(agents));
  if (agent) args.push('--agent', agent);
  for (const dir of pluginDirs) args.push('--plugin-dir', dir);
  // Folders outside the worktree the run reads without a permission prompt (the project's wiki).
  for (const dir of addDirs) args.push('--add-dir', dir);
  if (model) args.push('--model', model);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  args.push('--disallowedTools', 'AskUserQuestion');
  if (settings) args.push('--settings', JSON.stringify(settings));
  // Extra MCP servers for this project's runs only, such as screen control, on top of the user's own.
  if (mcpConfig) args.push('--mcp-config', mcpConfig);
  // A run boxed in (the Zalo desk): only these built-in tools, no MCP server it was not given,
  // no browser, and a system prompt of its own instead of Claude Code's.
  if (tools !== null) args.push('--tools', tools);
  if (strictMcp) args.push('--strict-mcp-config');
  if (noChrome) args.push('--no-chrome');
  if (systemPrompt) args.push('--system-prompt', systemPrompt);
  if (appendPrompt) args.push('--append-system-prompt', appendPrompt);
  return args;
}

export function childEnv(base, extra, { allowApiKey = false } = {}) {
  const env = { ...base, ...extra };
  if (!allowApiKey) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

// One stream-json input line: a user message, with the images people attached to it
// ({ mediaType, data } in base64) ahead of the words.
export const userMessage = (text, images = []) => JSON.stringify({
  type: 'user',
  message: {
    role: 'user',
    content: [
      ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
      { type: 'text', text },
    ],
  },
}) + '\n';

// One stream-json input line: "no" to a connector's question (an MCP elicitation) that reached
// beckon as a control request, which happens when no hook answered it.
export const declineElicitation = (requestId) => JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { action: 'decline' } } }) + '\n';

// Run one turn of claude and resolve with its final result. Events are passed to onEvent as
// they arrive. Aborting the signal stops the process (SIGTERM, then SIGKILL after 5 seconds).
// onInput gets send(text): it hands a message to the running turn (Claude Code reads it at its
// next step) and returns false once the run takes no more input. Input closes at a result
// with no background task left, so the run then ends as with a plain -p prompt.
export function runClaude({ bin = 'claude', args, cwd, env, prompt, images = [], onEvent = () => {}, onInput = () => {}, signal, spawnImpl = spawn, idleCloseMs = 60_000 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    // Own process group: a service manager stopping beckon signals beckon's group, and the
    // run (and the builds it started) must not die with it before beckon decides to stop it.
    const child = spawnImpl(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        try { child.kill(sig); } catch { /* already gone */ }
      }
    };
    let buffer = '';
    let stderr = '';
    let result = null;
    let sessionId = null;
    let apiKeySource = null;
    let killTimer = null;
    let settled = false;
    let open = true;
    let background = 0;
    let sawResult = false;
    let idleTimer = null;

    const closeInput = () => {
      clearTimeout(idleTimer);
      if (!open) return;
      open = false;
      try { child.stdin.end(); } catch { /* already gone */ }
    };

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      open = false;
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        text: result?.result ?? '',
        isError: result ? Boolean(result.is_error) || result.subtype !== 'success' : true,
        subtype: result?.subtype ?? null,
        sessionId: result?.session_id ?? sessionId,
        numTurns: result?.num_turns ?? null,
        durationMs: Date.now() - started,
        apiKeySource,
        stderr: stderr.slice(-4000),
        aborted: Boolean(signal?.aborted),
        ...extra,
      });
    };

    const onAbort = () => {
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 5000);
      killTimer.unref?.();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleLine = (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === 'system' && event.subtype === 'init') {
        sessionId = event.session_id ?? sessionId;
        apiKeySource = event.apiKeySource ?? null;
      }
      // With subagents in the background a run ends with several results, the last ones often
      // empty: keep the last one that says something.
      if (event.type === 'result' && (event.result || !result?.result)) result = event;
      // Claude Code waits for an answer to this for as long as the run lives, with the tool call
      // open. The Elicitation hook answers first; this is for when the hook could not.
      if (event.type === 'control_request' && event.request?.subtype === 'elicitation' && event.request_id) {
        try { child.stdin.write(declineElicitation(event.request_id)); } catch { /* already gone */ }
      }
      if (event.type === 'assistant') clearTimeout(idleTimer);
      if (event.type === 'result') {
        sawResult = true;
        // Done unless subagents still work in the background: their reports start turns of their own.
        if (!background) closeInput();
      }
      if (event.type === 'system' && event.subtype === 'background_tasks_changed') {
        background = event.tasks?.length ?? 0;
        // The last background task ended after a result: its report normally starts a turn,
        // which ends with a result that closes the input, but never wait for input forever.
        if (!background && sawResult && open) {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(closeInput, idleCloseMs);
          idleTimer.unref?.();
        }
      }
      try {
        onEvent(event);
      } catch {
        /* a display problem must not stop the run */
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-16000);
    });
    child.on('error', (e) => finish({ exitCode: null, spawnError: e.message }));
    child.on('close', (code) => {
      if (buffer) handleLine(buffer);
      finish({ exitCode: code });
    });
    child.stdin.on('error', () => { open = false; });
    child.stdin.write(userMessage(prompt, images));
    onInput((text, more = []) => {
      if (!open || settled) return false;
      try {
        child.stdin.write(userMessage(text, more));
        return true;
      } catch {
        return false;
      }
    });
  });
}
