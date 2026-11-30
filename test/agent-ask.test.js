// P27-S03 (CONTRACTS §Agent ask): the log lookup, the digest and the one-shot ask. The SDK is never
// called — askAgent's query is injected. The fixture tree lives in a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findAgentLog, agentDigest, askAgent, answerAsk, projectFolder, hash36, NOT_FOUND } = require('../src/agent-ask');

const CWD = 'C:\\Users\\me\\My Project';
const j = (o) => JSON.stringify(o);

// Two sessions (old + new), flat subagents/ (A-P27-01), one bad meta file. Both sessions hold a
// meta for toolUseId 'dup' so "newest session wins" is observable.
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ask-'));
  const proj = path.join(root, projectFolder(CWD));
  const mk = (session, files, mtime) => {
    const sub = path.join(proj, session, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(sub, n), body);
    fs.utimesSync(path.join(proj, session), mtime, mtime);
  };
  mk('old', {
    'agent-a.meta.json': j({ toolUseId: 'toolu_A', description: 'old A' }),
    'agent-a.jsonl': '',
    'agent-d1.meta.json': j({ toolUseId: 'dup', description: 'old dup' }),
  }, new Date(2020, 0, 1));
  mk('new', {
    'agent-bad.meta.json': '{not json',
    'agent-d2.meta.json': j({ toolUseId: 'dup', description: 'new dup', finished: true }),
    'agent-nest.meta.json': j({ toolUseId: 'toolu_N', description: 'nested', spawnDepth: 2 }),
    'agent-nest.jsonl': [
      j({ type: 'user', message: { content: 'Count the files' } }),
      j({ type: 'assistant', message: { content: [{ type: 'text', text: 'Counting now.' }] } }),
    ].join('\n'),
  }, new Date(2024, 0, 1));
  return root;
}

test('projectFolder: non-alphanumerics → "-"; over 200 chars → 200 + "-" + hash36(raw cwd)', () => {
  assert.strictEqual(projectFolder(CWD), 'C--Users-me-My-Project');
  assert.strictEqual(hash36('hello'), (99162322).toString(36)); // Java "hello".hashCode()
  const long = `C:\\tmp\\${'abcdefghij'.repeat(25)}`;
  const f = projectFolder(long);
  assert.strictEqual(f, `${long.replace(/[^A-Za-z0-9]/g, '-').slice(0, 200)}-${hash36(long)}`);
});

test('findAgentLog: by toolUseId, newest session wins, nested sits flat, no match → null', () => {
  const root = fixture();
  const a = findAgentLog(CWD, 'toolu_A', { root });
  assert.strictEqual(a.meta.description, 'old A');
  assert.strictEqual(a.logPath, path.join(root, projectFolder(CWD), 'old', 'subagents', 'agent-a.jsonl'));
  assert.strictEqual(findAgentLog(CWD, 'dup', { root }).meta.description, 'new dup');
  assert.strictEqual(findAgentLog(CWD, 'toolu_N', { root }).meta.spawnDepth, 2);
  assert.strictEqual(findAgentLog(CWD, 'nope', { root }), null);
  assert.strictEqual(findAgentLog('C:\\elsewhere', 'toolu_A', { root }), null); // no project folder
  assert.strictEqual(findAgentLog(CWD, '', { root }), null);
});

test('findAgentLog: CLAUDE_CONFIG_DIR is honoured when no root is given', (t) => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ask-cfg-'));
  fs.cpSync(fixture(), path.join(cfg, 'projects'), { recursive: true });
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
  assert.strictEqual(findAgentLog(CWD, 'toolu_A').meta.description, 'old A');
});

test('findAgentLog: a bad meta file is skipped, never thrown', () => {
  const root = fixture();
  assert.doesNotThrow(() => findAgentLog(CWD, 'anything', { root }));
  assert.strictEqual(findAgentLog(CWD, 'toolu_N', { root }).meta.description, 'nested');
});

const LOG = [
  j({ type: 'user', message: { content: 'Find every TODO in src/' } }),
  j({ type: 'attachment', attachment: { x: 1 } }),
  j({ type: 'api-request-blob', body: 'huge' }),
  '{garbage',
  j({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: 'secret' },
    { type: 'text', text: `Searching\nnow ${'x'.repeat(400)}` },
    { type: 'tool_use', id: 't1', name: 'Grep', input: { n: 3, pattern: `TODO${'y'.repeat(100)}` } },
  ] } }),
  j({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '\n\nsrc/a.js:1 TODO\nmore' }] } }),
  j({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: `${'z'.repeat(300)}` }] }] } }),
].join('\n');

test('agentDigest: task line, the three entry shapes, garbage + non-message lines skipped', () => {
  const d = agentDigest(LOG).split('\n');
  assert.strictEqual(d[0], 'Task: Find every TODO in src/');
  assert.strictEqual(d[1], `Searching now ${'x'.repeat(400)}`.slice(0, 300));
  assert.strictEqual(d[2], `tool: Grep TODO${'y'.repeat(76)}`);
  assert.strictEqual(d[3], 'result: src/a.js:1 TODO');
  assert.strictEqual(d[4], `result: ${'z'.repeat(200)}`);
  assert.strictEqual(d.length, 5);
  assert.ok(!/secret|huge|garbage/.test(d.join('\n')));
  // A block-array first user message is also accepted; the task is cut to 2,000 chars.
  const arr = agentDigest(j({ type: 'user', message: { content: [{ type: 'text', text: 'q'.repeat(3000) }] } }));
  assert.strictEqual(arr, `Task: ${'q'.repeat(2000)}`);
});

test('agentDigest: keeps the newest lines, adds the cut marker, respects maxChars', () => {
  const many = [j({ type: 'user', message: { content: 'T' } })];
  for (let i = 0; i < 50; i++) many.push(j({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${i} ${'w'.repeat(40)}` }] } }));
  const d = agentDigest(many.join('\n'), 500);
  assert.ok(d.length <= 500, `length ${d.length}`);
  const lines = d.split('\n');
  assert.strictEqual(lines[0], 'Task: T');
  const m = /^… \((\d+) earlier entries cut\)$/.exec(lines[1]);
  assert.ok(m, lines[1]);
  assert.strictEqual(Number(m[1]) + lines.length - 2, 50); // every entry is either cut or kept
  assert.ok(lines[lines.length - 1].startsWith('step 49 '));
  assert.ok(!agentDigest(many.join('\n')).includes('earlier entries cut')); // fits → no marker
});

function fakeQuery(messages, seen) {
  return (args) => { seen.push(args); return (async function* () { yield* messages; })(); };
}

test('askAgent: prompt carries description, finished, digest and question; options are S02\'s', async () => {
  const root = fixture();
  const seen = [];
  const r = await askAgent({ cwd: CWD, toolUseId: 'toolu_N', question: 'How far along?' },
    { root, findClaude: () => 'C:\\claude.exe', query: fakeQuery([{ type: 'result', subtype: 'success', result: 'Counting.' }], seen) });
  assert.deepStrictEqual(r, { text: 'Counting.' });
  const { prompt, options } = seen[0];
  assert.match(prompt, /^You are reading another agent's work log\./);
  assert.match(prompt, /Agent: nested/);
  assert.match(prompt, /Finished: no — still running/);
  assert.match(prompt, /Task: Count the files\nCounting now\./);
  assert.match(prompt, /Question: How far along\?$/);
  assert.deepStrictEqual(options, { cwd: CWD, model: 'haiku', tools: [], maxTurns: 1, persistSession: false,
    mcpServers: {}, strictMcpConfig: true, settingSources: [], pathToClaudeCodeExecutable: 'C:\\claude.exe' });
});

test('askAgent: not found, a thrown query and a failed result all return {error}', async () => {
  const root = fixture();
  const seen = [];
  const base = { cwd: CWD, toolUseId: 'toolu_N', question: 'q' };
  assert.deepStrictEqual(await askAgent({ ...base, toolUseId: 'nope' }, { root, query: fakeQuery([], seen) }), { error: NOT_FOUND });
  assert.strictEqual(seen.length, 0, 'no query when the log is not found');
  // Meta found but its .jsonl is missing → not found too.
  assert.deepStrictEqual(await askAgent({ ...base, toolUseId: 'dup' }, { root, query: fakeQuery([], seen) }), { error: NOT_FOUND });
  const boom = () => { throw new Error('spawn failed'); };
  assert.deepStrictEqual(await askAgent(base, { root, findClaude: () => null, query: boom }), { error: 'Ask failed: spawn failed' });
  const bad = await askAgent(base, { root, findClaude: () => null, query: fakeQuery([{ type: 'result', subtype: 'error_max_turns' }], seen) });
  assert.deepStrictEqual(bad, { error: 'Ask failed: error_max_turns' });
  assert.deepStrictEqual(await askAgent(base, { root, findClaude: () => null, query: fakeQuery([], seen) }), { error: 'Ask failed: no answer' });
});

test('the module writes no file', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent-ask.js'), 'utf8');
  assert.ok(!/\b(writeFile|appendFile|mkdir|rename|unlink|rmSync|rm\(|copyFile|cpSync|createWriteStream)/.test(src));
});

test('answerAsk (P27-S04 host handler) posts agentAnswer for success, not-found and a thrown query', async () => {
  const root = fixture();
  const posted = [];
  const post = (m) => posted.push(m);
  const ok = fakeQuery([{ type: 'result', subtype: 'success', result: 'Counting.' }], []);
  await answerAsk({ toolUseId: 'toolu_N', question: 'q' }, CWD, post, { root, findClaude: () => null, query: ok });
  await answerAsk({ toolUseId: 'nope', question: 'q' }, CWD, post, { root, query: ok });
  const boom = () => { throw new Error('spawn failed'); };
  await answerAsk({ toolUseId: 'toolu_N', question: 'q' }, CWD, post, { root, findClaude: () => null, query: boom });
  await answerAsk({ toolUseId: 'toolu_N', question: 'q' }, null, post, { root, query: ok });   // no workspace
  assert.deepStrictEqual(posted, [
    { kind: 'agentAnswer', toolUseId: 'toolu_N', text: 'Counting.' },
    { kind: 'agentAnswer', toolUseId: 'nope', error: NOT_FOUND },
    { kind: 'agentAnswer', toolUseId: 'toolu_N', error: 'Ask failed: spawn failed' },
    { kind: 'agentAnswer', toolUseId: 'toolu_N', error: NOT_FOUND },
  ]);
});
