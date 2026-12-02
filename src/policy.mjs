import { join, relative, resolve } from 'node:path';

// Actions that always wait for a button press in Slack, even when the permission mode or the
// repository's allow rules would let them run. Each rule matches the tool name and, for Bash,
// the command text. A command chained with && or ; is checked as a whole, so a risky part
// anywhere in it is enough.

const ARGS = String.raw`[^;&|\n]*`;

// A program in command position: at the start, after ; && || | ( or $(, with optional VAR=value
// assignments and runners such as npx or bundle exec in front. Mentions inside paths, grep
// patterns or commit messages do not count, and neither does "npx wrangler" in a sentence.
const RUNNER = String.raw`(?:npx|bunx|pnpm\s+(?:dlx|exec)|yarn|bundle\s+exec|sudo|time|env)\s+(?:-\S+\s+)*`;
const AT = String.raw`(?:^|[;&|(\n]\s*|\$\(\s*)(?:\w+=\S*\s+)*(?:${RUNNER})*(?:\w+=\S*\s+)*`;
const cmd = (name) => `${AT}(?:${name})(?:@\\S+)?\\b`;

export const DEFAULT_RULES = [
  {
    id: 'push-main',
    label: 'push to a main branch, force push or branch delete',
    tool: '^Bash$',
    match: String.raw`${cmd('git')}(?:\s+-[Cc]\s+\S+)*\s+push\b${ARGS}(\s(main|master|production|prod|release)\b|:(main|master|production|prod)\b|\s--force\b|\s--force-with-lease\b|\s-f\b|\s--delete\b|\s-d\b|\s--mirror\b|\s\+\S)`,
  },
  {
    id: 'merge',
    label: 'merge a pull request',
    tool: '^Bash$',
    match: String.raw`${cmd('gh')}\s+pr\s+merge\b`,
  },
  {
    id: 'github',
    label: 'release or change repository settings on GitHub',
    tool: '^Bash$',
    match: String.raw`${cmd('gh')}\s+(release\s+(create|delete|upload|edit)|repo\s+(delete|archive|rename|edit)|secret\s+(set|delete)|variable\s+(set|delete)|workflow\s+(run|enable|disable)|api\b${ARGS}(-X|--method)\s*(POST|PUT|PATCH|DELETE))`,
  },
  {
    id: 'deploy',
    label: 'deploy or change production',
    tool: '^Bash$',
    match: [
      String.raw`${cmd('vercel')}${ARGS}(--prod\b|\bpromote\b|\brollback\b|\bdomains?\s+(add|rm|remove)\b|\benv\s+(add|rm|remove)\b|\bremove\b)`,
      String.raw`${cmd('wrangler')}${ARGS}\b(deploy|publish|rollback|delete|secret\s+(put|delete|bulk)|versions\s+deploy|d1\s+execute\b${ARGS}--remote|d1\s+migrations\s+apply\b${ARGS}--remote|kv\s+\S+\s+(put|delete)|r2\s+object\s+(put|delete))\b`,
      String.raw`${cmd('koyeb')}${ARGS}\b(services?|apps?|deployments?|secrets?|domains?)\s+(update|redeploy|create|delete|pause|resume|cancel)\b`,
      String.raw`${cmd('supabase')}${ARGS}\b(db\s+(push|reset)|migration\s+(up|repair|squash)|functions\s+(deploy|delete)|secrets\s+(set|unset)|projects\s+delete|branches\s+delete)\b`,
      String.raw`${cmd('fly|flyctl')}\s+(deploy|secrets|scale|destroy|apps\s+destroy|machine\s+(destroy|stop))\b`,
      String.raw`${cmd('railway')}\s+(up|redeploy|down|delete)\b`,
      String.raw`${cmd('netlify')}${ARGS}\bdeploy\b${ARGS}--prod\b`,
      String.raw`${cmd('firebase')}${ARGS}\bdeploy\b`,
      String.raw`${cmd('eas')}\s+(submit|update)\b`,
      String.raw`${cmd('heroku')}${ARGS}\b(releases:rollback|ps:scale|apps:destroy|config:(set|unset))\b`,
      String.raw`${cmd('git')}\s+push\s+heroku\b`,
    ].join('|'),
  },
  {
    id: 'release',
    label: 'release an app or push a patch to users',
    tool: '^Bash$',
    match: [
      String.raw`${cmd('shorebird')}(?:\s+-\S+)*\s+(release|patch|patches\s+(promote|set-track))\b`,
      String.raw`${cmd('fastlane')}(?!\s+(--version|-v|lanes|list|env|actions?|search_plugins)\b)\s+\S`,
      String.raw`${cmd('xcrun')}\s+altool\b${ARGS}--upload`,
      String.raw`${cmd('firebase')}${ARGS}\bappdistribution:distribute\b`,
      String.raw`${cmd('eas')}\s+build\b${ARGS}--auto-submit\b`,
    ].join('|'),
  },
  {
    id: 'publish',
    label: 'publish a package or image',
    tool: '^Bash$',
    match: String.raw`${cmd('npm|pnpm|yarn|bun')}\s+(publish|unpublish|deprecate|dist-tag\s+(add|rm))\b|${cmd('cargo')}\s+publish\b|${cmd('twine')}\s+upload\b|${cmd('docker|podman')}\s+push\b|${cmd('gem')}\s+push\b`,
  },
  {
    id: 'infra',
    each: true,
    label: 'change cloud infrastructure',
    tool: '^Bash$',
    match: String.raw`${cmd('terraform|tofu')}\s+(apply|destroy|import|state\s+(rm|mv))\b|${cmd('kubectl')}${ARGS}\b(apply|delete|replace|scale|rollout|patch|edit|drain|cordon|create)\b|${cmd('helm')}\s+(install|upgrade|uninstall|rollback)\b|${cmd('aws')}\s+\S+\s+(delete|terminate|put|update|create|rm|sync)\S*|${cmd('gcloud')}${ARGS}\b(deploy|delete|update|create)\b|${cmd('az')}${ARGS}\b(delete|create|update|deploy)\b`,
  },
  {
    id: 'database',
    each: true,
    label: 'connect to a database directly',
    tool: '^Bash$',
    match: String.raw`(^|[\s;&|(])(psql|mysql|mariadb|mongosh?|redis-cli|sqlcmd|clickhouse-client)\b`,
  },
  {
    id: 'root-delete',
    each: true,
    label: 'run as root or delete outside the worktree',
    tool: '^Bash$',
    // Temporary folders (/tmp, /private/tmp, /var/folders) do not count: agents clean up there.
    match: String.raw`(?:^|[;&|(\n]\s*)sudo\b|${cmd('rm')}${ARGS}(\s-[a-zA-Z]*[rR][a-zA-Z]*|\s--recursive)\b${ARGS}\s("|')?(?!(?:\/tmp|\/private\/tmp|\/var\/folders)\/(?![^\s"']*\.\.)[^\s"'/])(\/|~|\$HOME|\.\.)`,
  },
  {
    id: 'connector',
    label: 'a connector action that changes something',
    // Reads never get here (see connectorReads): get_deployment is not a deploy, list_shared_drives
    // is not a share, and a SELECT through execute_sql changes nothing.
    tool: String.raw`^mcp__.*(apply_migration|execute_sql|deploy|delete|drop|remove|merge|publish|create_project|pause|restore|reset|rollback|promote|update_project|create_branch|send_message|post_message|send_email|reply|forward|trash|share|invite|schedule_message|transfer|purchase|buy|pay)`,
    match: null,
  },
  {
    // Screen control through Peekaboo (openyard-cloud/Peekaboo): its guard refuses clicks on
    // consequential buttons (Submit, Upload, Distribute, Release, Delete, ...) until they are
    // repeated with confirm set to the button's label. That repeat is what asks here.
    id: 'screen-click',
    label: 'click a consequential button on screen',
    tool: String.raw`^mcp__.*peekaboo.*__(click|action)$`,
    match: String.raw`"confirm"\s*:`,
  },
  {
    // Peekaboo's own agent clicks step by step inside one call, out of beckon's sight.
    id: 'screen-agent',
    label: "Peekaboo's own agent (it acts without per-step approval)",
    tool: String.raw`^mcp__.*peekaboo.*__agent$`,
    match: null,
  },
  {
    // Browser actions that can submit or confirm something. The guard does not see inside web
    // pages, so these ask every time; reading, navigating and filling fields do not.
    id: 'browser-submit',
    label: 'a browser action that can submit',
    tool: String.raw`^mcp__.*peekaboo.*__browser$`,
    match: String.raw`"action"\s*:\s*"(click|dom_click|press_key|upload_file|handle_dialog|call)"`,
  },
];

// A connector tool that only reads, by the verb its name starts with. Names that also create or
// run something (get_or_create_drive) do not count.
export function readTool(tool) {
  const action = String(tool).split('__').pop().toLowerCase();
  return /^(get|list|search|read|query|fetch|find|view|describe|count|aggregate)(_|$)/.test(action)
    && !/(^|_)(or|and|create|set|run|execute|write|upload|put|post|send|apply|update|delete|remove)(_|$)/.test(action);
}

// Inside a statement that starts with SELECT or WITH, these are what can still write or lock:
// data-changing CTEs, SELECT … INTO (a new table), EXPLAIN ANALYZE (it runs the query) and
// row locks. Every other writing statement is caught by what it starts with.
const SQL_WRITE = /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|into|analy[sz]e)\b|\bfor\s+(no\s+key\s+update|key\s+share|update|share)\b/i;
// Words that may stand before "(" without being a function call.
const SQL_PAREN_WORDS = new Set('as in exists any all some over filter within values using on and or not when then else select from join where with by case is row array between like ilike lateral distinct cast extract group materialized numeric decimal varchar char character timestamp timestamptz time interval bit varbit float'.split(' '));
// Functions that only compute or read: any other call asks, since a user-defined function can write.
const SQL_READ_FUNCS = new Set(`count sum avg min max coalesce nullif greatest least lower upper initcap length char_length
  octet_length trim btrim ltrim rtrim substring substr left right replace split_part position strpos concat concat_ws format
  regexp_replace regexp_match regexp_matches regexp_split_to_array string_to_array array_to_string array_position array_remove
  array_append array_length array_agg string_agg unnest generate_series cardinality md5 encode decode to_char to_date
  to_timestamp to_number date_trunc date_part date_bin age now make_interval timezone round floor ceil ceiling abs mod power
  sqrt cbrt exp ln log log10 pi sin cos tan cot asin acos atan atan2 radians degrees trunc sign json_agg jsonb_agg json_object_agg jsonb_object_agg json_build_object jsonb_build_object json_build_array
  jsonb_build_array to_json to_jsonb row_to_json json_array_length jsonb_array_length json_array_elements jsonb_array_elements
  jsonb_array_elements_text json_each jsonb_each jsonb_each_text jsonb_object_keys jsonb_typeof jsonb_pretty jsonb_path_query
  row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value percentile_cont
  percentile_disc mode bool_and bool_or every stddev stddev_pop stddev_samp variance corr pg_size_pretty pg_total_relation_size
  pg_relation_size pg_table_size pg_indexes_size pg_database_size pg_typeof format_type obj_description col_description
  current_setting has_table_privilege has_schema_privilege pg_get_functiondef pg_get_viewdef pg_get_indexdef
  pg_get_constraintdef pg_get_triggerdef pg_get_function_arguments pg_get_function_result
  pg_get_function_identity_arguments pg_get_expr pg_get_ruledef pg_get_userbyid has_column_privilege has_any_column_privilege
  has_function_privilege has_database_privilege has_sequence_privilege rollup cube grouping sets width_bucket convert_to
  convert_from ascii chr random`.split(/\s+/));

/** True only for SQL that can do nothing but read: SELECT/WITH/SHOW/EXPLAIN/VALUES/TABLE statements,
 *  no data-changing clause, and no call to a function outside a known read-only list.
 *  `readFunctions`: a project's own functions it vouches for ("public.is_test_account"). */
export function readOnlySql(sql, readFunctions = []) {
  // A function vouched for in the public schema may also be called without it.
  const vouched = new Set(readFunctions.flatMap((f) => { const n = String(f).toLowerCase(); return n.startsWith('public.') ? [n, n.slice(7)] : [n]; }));
  if (typeof sql !== 'string' || !sql.trim()) return false;
  const s = sql
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''") // dollar-quoted text
    .replace(/'(?:[^']|'')*'/g, "''") // string literals
    .replace(/"(?:[^"]|"")*"/g, 'q') // quoted identifiers
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/['"$]|\/\*/.test(s.replace(/''/g, ''))) return false; // unbalanced quoting: do not guess
  if (SQL_WRITE.test(s)) return false;
  const stmts = s.split(';').map((x) => x.trim()).filter(Boolean);
  if (!stmts.length || !stmts.every((x) => /^\(*\s*(select|with|show|explain|values|table)\b/i.test(x))) return false;
  // Names given columns in parentheses are not calls: a CTE (`with ids(id) as (…)`) and an alias
  // (`from (values …) as t(a, b)`).
  // Only that place is skipped: a later call by the same name is still checked.
  for (const m of s.matchAll(/([\w.]+)\s*\(/g)) {
    const n = m[1].toLowerCase(), before = s.slice(Math.max(0, m.index - 20), m.index), after = s.slice(m.index);
    if (vouched.has(n)) continue;
    if (/(?:\bwith\s+(?:recursive\s+)?|,\s*)$/i.test(before) && /^\w+\s*\([\w\s,]*\)\s*as\s*(?:not\s+)?(?:materialized\s*)?\(/i.test(after)) continue;
    if (/\bas\s+$/i.test(before) && /^\w+\s*\([\w\s,]*\)/.test(after)) continue;
    if (n.includes('.') || !(SQL_PAREN_WORDS.has(n) || SQL_READ_FUNCS.has(n))) return false;
  }
  return true;
}

/** A connector call that only reads: a get_/list_/search_… tool, or execute_sql with SQL that only reads. */
export function connectorReads(toolName, input, readFunctions = []) {
  return /^mcp__/i.test(toolName) && (readTool(toolName) || (/execute_sql$/i.test(toolName) && readOnlySql(input?.query, readFunctions)));
}

/** The ids of the rules above, for a project's autoAllow. */
export const RULE_IDS = DEFAULT_RULES.map((r) => r.id);

function compile(rules) {
  return rules.map((r) => ({
    id: r.id ?? null,
    reads: !!r.reads,
    each: !!r.each,
    label: r.label,
    tool: new RegExp(r.tool, 'i'),
    match: r.match ? new RegExp(r.match, 'i') : null,
    all: r.match ? new RegExp(r.match, 'gi') : null,
  }));
}

const COMPILED_DEFAULTS = compile(DEFAULT_RULES);

export function inputText(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  if (toolName === 'Bash' || typeof input.command === 'string') return String(input.command ?? '');
  return JSON.stringify(input);
}

// Programs that run the text they are given: a heredoc fed to one of them is code, not data.
const INTERPRETER = /(^|[\s;&|(])(python[\d.]*|node|bun|deno|ruby|perl|php|osascript|sh|bash|zsh|fish|dash|psql|mysql|sqlite3|swift|lua|expect|awk|gawk|ssh)\b/;
// Commands that run a quoted string as commands: sh -c '...', eval, ssh host '...', node -e '...'.
const RUNS_QUOTED = /(^|[\s;&|(])(sh|bash|zsh|fish|dash|eval|ssh|su|xargs|watch|parallel|source)\s|(^|[\s;&|(])(python[\d.]*|node|bun|deno|ruby|perl|php|osascript)\b[^;&|\n]*\s-[a-zA-Z]*[ce]\b/;

const SHELL = /(^|[\s;&|(])(sh|bash|zsh|fish|dash|ssh|osascript|expect)\b/;

// String literals in a script (Python, JavaScript, Ruby...): '...', "...", """...""", `...`,
// with ; & | ( ) and line breaks inside them turned into spaces.
function calmStrings(code) {
  let out = '';
  for (let i = 0; i < code.length;) {
    const q = code.startsWith('"""', i) ? '"""' : code.startsWith("'''", i) ? "'''" : /['"`]/.test(code[i]) ? code[i] : null;
    if (!q) { out += code[i++]; continue; }
    let j = i + q.length;
    while (j < code.length && !code.startsWith(q, j)) j += code[j] === '\\' ? 2 : 1;
    out += code.slice(i, j + q.length).replace(/[;&|()\n`]/g, ' ');
    i = j + q.length;
  }
  return out;
}

/** A Bash command with the text it only carries as data made harmless for matching: heredoc bodies
 *  written to a file or sent to a program that does not run them (cat > x <<'EOF', gh pr create
 *  --body-file -), and comments, are dropped; inside quotes, ; & | ( ) and line breaks become
 *  spaces, so a deploy command quoted in a sed script or a PR body no longer looks like a command.
 *  The words stay, so a quoted argument (rm -rf "/Users/x") still counts. Quotes are left alone when
 *  the command runs quoted text (sh -c, eval, ssh, node -e), and so are double-quoted strings with
 *  $(...) or backticks in them. */
export function commandOnly(command) {
  const lines = String(command).split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    kept.push(line);
    for (const m of line.matchAll(/<<(-?)\s*(['"]?)([\w.-]+)\2/g)) {
      const feeds = line.slice(0, m.index).split(/&&|\|\||[;|]/).pop();
      const code = INTERPRETER.test(feeds);
      const body = [];
      while (++i < lines.length && (m[1] ? lines[i].trim() : lines[i]) !== m[3]) body.push(lines[i]);
      // A shell runs every line; a script in another language (python3 - <<EOF) runs its code,
      // and the strings in it are text, even with backticks in them.
      if (code) kept.push(SHELL.test(feeds) ? body.join('\n') : calmStrings(body.join('\n')));
      if (i < lines.length) kept.push(lines[i]);
    }
  }
  const text = kept.join('\n');
  const runsQuoted = RUNS_QUOTED.test(text);
  const calm = (s) => s.replace(/[;&|()\n`]/g, ' ');
  const code = [];
  let out = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { out += text.slice(i, i + 2); i += 2; continue; }
    if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1;
      const quoted = text.slice(i, j + 1);
      const live = runsQuoted || (c === '"' && /\$\(|`/.test(quoted));
      out += live ? quoted : calm(quoted);
      // Text a shell will run (ssh box 'fly deploy') is also checked as commands of its own.
      if (runsQuoted) code.push(quoted.slice(1, -1));
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return [out, ...code].join('\n');
}

// Commands that only search: what they are given is a pattern and file names, and they run none
// of it. `grep -n "test:api" package.json` names a script; it does not run it.
const SEARCH = /^\s*(?:\w+=\S*\s+)*(?:grep|egrep|fgrep|rg)\b/;
const SEARCH_RUNS = /\$\(|`|<\(|\s--pre\b/;
// A command that only prints its usage: `shorebird patch ios --help`, `shorebird help patch`.
// Not -h, which is a host for psql and mysql.
const HELP = /(?:^|\s)--help(?=\s|$)|^\s*(?:\w+=\S*\s+)*[\w./-]+\s+help(?=\s|$)/;

/** A command (after commandOnly) without the parts that only search or print usage, so a rule
 *  does not ask because its words are being looked for or read about. Nothing is dropped when the
 *  command runs text as commands (sh -c, eval, xargs), and a part with $(...) or backticks stays. */
export function withoutSearches(text) {
  if (RUNS_QUOTED.test(text)) return text;
  return text.split(/(&&|\|\||[;&|\n])/).map((part) => ((SEARCH.test(part) || HELP.test(part)) && !SEARCH_RUNS.test(part) ? '' : part)).join('');
}

// What a rule matched, as the person would call it: "shorebird patch", "playwright test".
const LEAD_IN = new RegExp(String.raw`^(?:[;&|(\n\s]|\$\()*(?:\w+=\S*\s+)*(?:${RUNNER})*(?:\w+=\S*\s+)*`);
const phraseOf = (matched) => matched.replace(LEAD_IN, '').replace(/\s+/g, ' ').trim();

/** The first rule that asks for this tool call, if any. `autoAllow`: ids of rules above that a
 *  project lets run without asking (such as "merge"). `readFunctions`: SQL functions the project
 *  vouches only read, so a SELECT that calls them is a read. `allowedKinds`: kinds of command the
 *  person allowed for the rest of the thread; a call that only matches those comes back as
 *  { covered: true } and is not asked about again. The result's `kind` (with `phrase` to show) is
 *  what one more Allow could cover, or null when every use has to be asked. */
export function matchRule(toolName, input, extraRules = [], autoAllow = [], readFunctions = [], allowedKinds = []) {
  const bash = toolName === 'Bash';
  const text = bash ? withoutSearches(commandOnly(inputText(toolName, input))) : inputText(toolName, input);
  let covered = null;
  // Reading through a connector never asks, also under a project rule such as "every Supabase
  // tool", unless that rule sets "reads": true (for data that must not even be read unasked).
  const reads = connectorReads(toolName, input, readFunctions);
  for (const rule of [...COMPILED_DEFAULTS, ...compile(extraRules)]) {
    if (rule.id && autoAllow.includes(rule.id)) continue;
    if (!rule.tool.test(toolName)) continue;
    if (rule.match && !rule.match.test(text)) continue;
    if (reads && !rule.reads) continue;
    // A kind of command: the rule and what it matched ("release" + "shorebird patch"). Only for
    // commands, and not for rules where one use says nothing about the next (rm -rf, psql).
    const kinds = bash && rule.all && !rule.each
      ? [...new Set([...text.matchAll(rule.all)].map((m) => phraseOf(m[0])).filter(Boolean))].map((phrase) => ({ phrase, key: `${rule.id ?? rule.match.source}::${phrase}` }))
      : [];
    const open = kinds.filter((k) => !allowedKinds.includes(k.key));
    if (kinds.length && !open.length) {
      covered ??= { label: rule.label, covered: true };
      continue;
    }
    // Two new kinds in one command (a patch and a release) are approved for this command only.
    const kind = open.length === 1 ? open[0] : null;
    return { label: rule.label, kind: kind?.key ?? null, phrase: kind?.phrase ?? null };
  }
  return covered;
}

// ---- project scope ----

const FILE_FIELDS = ['file_path', 'path', 'notebook_path'];
// An absolute or home path written out in a command: not part of a URL, a relative path or a word.
const PATH_IN_TEXT = /(?<![\w:/.~$}-])(?:~|\$\{?HOME\}?)?\/[^\s'"`;|&<>(){}]*/g;

const inside = (p, root) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);

/** Absolute paths a tool call names: the path fields of file tools, and paths written out in a
 *  Bash command (~ and $HOME expanded, globs cut off). A relative path that climbs out (cd ../..)
 *  is not seen, so this is a guard against wandering off, not a sandbox. */
export function namedPaths(toolName, input, home) {
  if (!input || typeof input !== 'object') return [];
  const expand = (p) => resolve(p.replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, home).split(/[*?[]/)[0] || '/');
  if (toolName === 'Bash') {
    return [...String(input.command ?? '').matchAll(PATH_IN_TEXT)].map(([m]) => expand(m));
  }
  return FILE_FIELDS.map((f) => input[f])
    .filter((v) => typeof v === 'string' && /^(?:~|\$\{?HOME\}?)?\//.test(v))
    .map(expand);
}

/** The first folder outside the project that a tool call reaches into: a path inside one of the
 *  guarded folders (the folder that holds the project and its neighbours, beckon's own data) but
 *  in none of the allowed ones (the project, the thread's worktree, folders already allowed). It
 *  returns the folder one level under the guarded one, so one answer covers that whole neighbour. */
export function outsideArea(toolName, input, { home, guarded, allowed }) {
  for (const p of namedPaths(toolName, input, home)) {
    if (allowed.some((a) => inside(p, a))) continue;
    const root = guarded.find((g) => inside(p, g));
    if (!root) continue;
    return p === root ? root : join(root, relative(root, p).split('/')[0]);
  }
  return null;
}
