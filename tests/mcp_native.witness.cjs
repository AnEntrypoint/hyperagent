#!/usr/bin/env node
const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const repo = path.resolve(__dirname, '..');
const build = path.resolve(process.env.HYPERAGENT_BUILD || path.join(repo, 'build'));
const binary = path.join(build, 'hyperagent' + (process.platform === 'win32' ? '.exe' : ''));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-native-'));
const root = path.join(scratch, 'root');
const parent = path.join(scratch, 'parent');
const gateScratch = path.join(scratch, 'gate');
const tickets = path.join(gateScratch, 'tickets');
const waitMs = 10000;

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const skillFile = path.join(repo, '.claude', 'skills', 'orchestrate', 'SKILL.md');
write(path.join(root, 'CMakeLists.txt'), '');
write(path.join(root, 'AGENTS.md'), '');
write(path.join(root, '.claude', 'skills', 'orchestrate', 'SKILL.md'), fs.readFileSync(skillFile, 'utf8'));
write(path.join(root, 'scripts', 'cycle.cjs'), "console.log('alpha running queue=1');\n");
fs.copyFileSync(path.join(repo, 'scripts', 'gate-ticket.cjs'), path.join(root, 'scripts', 'gate-ticket.cjs'));
write(path.join(root, 'scripts', 'peers.local.json'), JSON.stringify([
  { name: 'alpha', session: '11111111-1111-1111-1111-111111111111', checkout: 'alpha' },
  { name: 'beta', session: '22222222-2222-2222-2222-222222222222', checkout: 'beta' },
]));
write(path.join(root, 'specs', 'decisions.md'), '# decisions\n');
write(path.join(root, 'specs', 'plan.md'), '# plan\n');
write(path.join(root, 'specs', 'queue', 'alpha.md'), '1. first item\n');
write(path.join(root, 'specs', 'queue', 'beta.md'), '1. other item\n');
write(path.join(parent, 'gamma', 'AGENTS.md'), '');
fs.mkdirSync(tickets, { recursive: true });

const bridgePort = Number(process.env.MCP_NATIVE_BRIDGE_PORT || 18961);
assert.ok(![8787, 8795].includes(bridgePort), 'port ' + bridgePort + ' belongs to a live orchestrator');
const orchHome = path.join(scratch, 'orch');
const environment = {
  ...process.env,
  HYPERAGENT_ROOT: root,
  HYPERAGENT_PEERS: '',
  ORCH_PARENT: parent,
  ORCH_HOME: orchHome,
  ORCH_JOURNAL: path.join(scratch, 'journal'),
  HYPERAGENT_JOURNAL: path.join(scratch, 'journal'),
  HOME: path.join(scratch, 'home'),
  GATE_SCRATCH: gateScratch,
  GATE_TICKET_DIR: tickets,
  ORCH_PORT: String(bridgePort),
  ORCH_HOST: '127.0.0.1',
  CCBRIDGE_BIN: path.join(build, 'ccbridge'),
  CCBRIDGE_TEMPLATES: path.join(repo, 'airc', 'templates'),
  ORCH_CLAUDE_MODEL: 'haiku',
  FAKE_CLAUDE_TURN_MS: '3000',
  PATH: path.join(build, 'fake_claude', 'bin') + path.delimiter + process.env.PATH,
};
fs.mkdirSync(environment.HOME, { recursive: true });

const servers = [];
const connect = (label, answerRequest) => {
  const server = cp.spawn(binary, ['mcp'], { env: environment, stdio: ['pipe', 'pipe', 'inherit'] });
  servers.push(server);
  const pending = new Map();
  const notifications = [];
  const notificationWaiters = [];
  const incoming = [];
  readline.createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method && message.id !== undefined) {
      incoming.push(message);
      console.log(label + ' <- request ' + JSON.stringify(message).slice(0, 600));
      const reply = answerRequest(message);
      console.log(label + ' -> reply ' + JSON.stringify(reply));
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n');
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    notifications.push(message);
    for (const waiter of [...notificationWaiters]) waiter();
  });
  let nextId = 1;
  const request = (method, params = {}, limit = waitMs) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error('no response to ' + method)), limit);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params = {}) => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const result = async (method, params, limit) => {
    const message = await request(method, params, limit);
    assert.ok(!message.error, method + ' failed: ' + JSON.stringify(message.error));
    console.log(label + ' <- ' + method + ' ' + JSON.stringify(message.result).slice(0, 600));
    return message.result;
  };
  const waitFor = (describe, matches, after, limit = waitMs) => new Promise((resolve, reject) => {
    const check = () => {
      const found = notifications.slice(after).find(matches);
      if (!found) return false;
      notificationWaiters.splice(notificationWaiters.indexOf(check), 1);
      clearTimeout(timer);
      console.log(label + ' <- ' + JSON.stringify(found).slice(0, 600));
      resolve(found);
      return true;
    };
    const timer = setTimeout(() => reject(new Error('no ' + describe)), limit);
    notificationWaiters.push(check);
    check();
  });
  const updateFor = (uri, after) => waitFor('resources/updated for ' + uri,
    (message) => message.method === 'notifications/resources/updated' && message.params.uri === uri, after);
  const toolText = async (name, args, limit) => {
    const called = await result('tools/call', { name, arguments: args }, limit);
    assert.ok(!called.isError, name + ' failed: ' + called.content[0].text);
    return called.content[0].text;
  };
  return { server, request, notify, result, notifications, incoming, waitFor, updateFor, toolText };
};

const refuseRequest = (message) => ({ error: { code: -32601, message: 'unexpected ' + message.method } });
const client = connect('plain', refuseRequest);
const { request, notify, result, notifications, updateFor } = client;
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const turnMs = 90000;

const bodyAfterFrontMatter = (text) => {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  return match ? text.slice(match[0].length) : text;
};

const stopScratchBridge = () => {
  const pidFile = path.join(orchHome, 'server.pid');
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (!pid) return;
  let command = '';
  try {
    command = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ');
  } catch {
    return;
  }
  if (command.includes('--port ' + bridgePort)) {
    try { process.kill(pid); } catch {}
  }
};

const finish = (code) => {
  for (const server of servers) {
    server.stdin.end();
    if (code !== 0) server.kill();
  }
  stopScratchBridge();
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(code);
};

const taskStatus = (taskId, status, after) => client.waitFor('tasks/status ' + status + ' for ' + taskId,
  (message) => message.method === 'notifications/tasks/status' && message.params.taskId === taskId
    && message.params.status === status, after, turnMs);

async function tasksStage() {
  const listedTools = (await result('tools/list')).tools;
  for (const name of ['instruct', 'resume_project']) {
    assert.strictEqual(listedTools.find((tool) => tool.name === name).execution.taskSupport, 'optional', name + ' task support');
  }
  const forbidden = await request('tools/call', { name: 'peer_status', arguments: {}, task: {} });
  assert.strictEqual(forbidden.error && forbidden.error.code, -32601, 'a tool without task support must refuse a task');

  let mark = notifications.length;
  const created = await result('tools/call', { name: 'instruct', arguments: { name: 'gamma', prompt: 'task one', trust: false }, task: { ttl: 600000 } }, turnMs);
  const taskId = created.task.taskId;
  assert.strictEqual(created.task.status, 'working');
  assert.strictEqual(created.task.ttl, 600000);
  assert.strictEqual((await result('tasks/get', { taskId })).status, 'working', 'a new task reads working');
  assert.ok((await result('tasks/list')).tasks.some((task) => task.taskId === taskId), 'tasks/list names the task');
  const finished = await result('tasks/result', { taskId }, turnMs);
  assert.strictEqual(finished.isError, false);
  assert.strictEqual(finished._meta['io.modelcontextprotocol/related-task'].taskId, taskId);
  await taskStatus(taskId, 'completed', mark);
  assert.strictEqual((await result('tasks/get', { taskId })).status, 'completed');
  const alias = JSON.parse(await client.toolText('turn_result', { turn_id: taskId, wait_s: 1 }));
  assert.strictEqual(alias.state, 'done');
  assert.strictEqual(alias.result.status, 'turn_end');
  assert.match(alias.result.text, /fake reply to: task one/);
  assert.ok(finished.content[0].text.includes(alias.result.text), 'task result differs from the turn final block');

  mark = notifications.length;
  const second = (await result('tools/call', { name: 'instruct', arguments: { name: 'gamma', prompt: 'task two', trust: false }, task: {} }, turnMs)).task.taskId;
  await settle();
  assert.strictEqual((await result('tasks/get', { taskId: second })).status, 'working');
  const cancelled = await result('tasks/cancel', { taskId: second });
  assert.strictEqual(cancelled.status, 'cancelled');
  await taskStatus(second, 'cancelled', mark);
  const cancelledResult = await result('tasks/result', { taskId: second });
  assert.strictEqual(cancelledResult.isError, true);
  const again = await request('tasks/cancel', { taskId: second });
  assert.strictEqual(again.error && again.error.code, -32602, 'cancelling a terminal task must fail');
  console.log('plain <- tasks/cancel again ' + JSON.stringify(again.error));
  const unknown = await request('tasks/get', { taskId: 'missing' });
  assert.strictEqual(unknown.error && unknown.error.code, -32602);
  const stopped = JSON.parse(await client.toolText('turn_result', { turn_id: second, wait_s: 15 }, turnMs));
  assert.strictEqual(stopped.state, 'done');
  assert.strictEqual(stopped.result.status, 'cancelled', 'cancel stops the turn');
  await new Promise((resolve) => setTimeout(resolve, Number(environment.FAKE_CLAUDE_TURN_MS) + 1000));

  mark = notifications.length;
  const resumed = (await result('tools/call', { name: 'resume_project', arguments: { project: 'gamma', prompt: 'task three', trust: false }, task: {} }, turnMs)).task.taskId;
  const resumedResult = await result('tasks/result', { taskId: resumed }, turnMs);
  const prompted = JSON.parse(resumedResult.content[0].text);
  assert.strictEqual(prompted.state, 'prompted');
  assert.match(prompted.result.text, /fake reply to: task three/);
  await taskStatus(resumed, 'completed', mark);

  const background = JSON.parse(await client.toolText('instruct', { name: 'gamma', prompt: 'task four', trust: false }, turnMs));
  assert.strictEqual(background.state, 'running');
  const backgroundResult = await result('tasks/result', { taskId: background.turn_id }, turnMs);
  assert.match(backgroundResult.content[0].text, /fake reply to: task four/);
}

async function elicitationStage() {
  const ledger = path.join(root, 'specs', 'decisions.md');
  const asked = JSON.parse(await client.toolText('ask_owner', { question: 'Ship the beta build?', options: ['yes', 'no'], recommended: 'yes', blocks: 'beta release' }));
  assert.strictEqual(asked.asked, 'ledger');
  assert.match(asked.ledger_line, /^- D1 \d{4}-\d{2}-\d{2} Ship the beta build\? \| options: yes, no \| recommended: yes \| blocks: beta release$/);
  assert.strictEqual(fs.readFileSync(ledger, 'utf8'), '# decisions\n' + asked.ledger_line + '\n');
  assert.ok(client.incoming.length === 0, 'a client without elicitation is never asked');

  const eliciting = connect('eliciting', (message) => {
    assert.strictEqual(message.method, 'elicitation/create');
    return { result: { action: 'accept', content: { decision: message.params.requestedSchema.properties.decision.default } } };
  });
  const initialized = await eliciting.result('initialize', { protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'mcp-native-eliciting', version: '1' } });
  assert.ok(initialized.capabilities.tasks);
  eliciting.notify('notifications/initialized');
  const answered = JSON.parse(await eliciting.toolText('ask_owner', { question: 'Rotate the deploy key?', options: ['now', 'later'], recommended: 'later', blocks: 'deploy' }));
  assert.strictEqual(eliciting.incoming.length, 1, 'the eliciting client gets the question');
  assert.strictEqual(eliciting.incoming[0].params.message, 'Rotate the deploy key? Recommended: later. Blocks: deploy.');
  assert.deepStrictEqual(eliciting.incoming[0].params.requestedSchema.properties.decision.enum, ['now', 'later']);
  assert.strictEqual(answered.asked, 'elicitation');
  assert.strictEqual(answered.decision, 'later');
  assert.strictEqual(fs.readFileSync(ledger, 'utf8'), '# decisions\n' + asked.ledger_line + '\n', 'an answered decision never enters the ledger');
}

async function main() {
  const initialized = await result('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-native-witness', version: '1' } });
  notify('notifications/initialized');
  assert.ok(initialized.capabilities.prompts, 'prompts capability missing');
  assert.ok(initialized.capabilities.completions, 'completions capability missing');
  assert.deepStrictEqual(initialized.capabilities.tasks, { list: {}, cancel: {}, requests: { tools: { call: {} } } });

  const prompts = await result('prompts/list');
  assert.deepStrictEqual(prompts.prompts.map((prompt) => prompt.name), ['orchestrate']);
  const prompt = await result('prompts/get', { name: 'orchestrate' });
  assert.strictEqual(prompt.messages[0].content.text, bodyAfterFrontMatter(fs.readFileSync(skillFile, 'utf8')), 'prompt text differs from the file');
  assert.ok((await request('prompts/get', { name: 'missing' })).error, 'unknown prompt must fail');
  for (const banned of ['CronCreate', 'ScheduleWakeup', 'Monitor', 'run_in_background', 'Bash']) {
    assert.ok(!prompt.messages[0].content.text.includes(banned), 'served prompt names ' + banned);
  }
  for (const standard of ['resources/read', 'resources/subscribe', 'tools/call', 'tasks/result']) {
    assert.ok(prompt.messages[0].content.text.includes(standard), 'served prompt lacks ' + standard);
  }

  const listed = (await result('resources/list')).resources.map((resource) => resource.uri);
  for (const uri of ['hyperagent://events', 'hyperagent://cycle', 'hyperagent://decisions', 'hyperagent://gate', 'hyperagent://queue/alpha', 'hyperagent://spec/plan']) {
    assert.ok(listed.includes(uri), uri + ' not listed');
  }
  const templates = (await result('resources/templates/list')).resourceTemplates.map((item) => item.uriTemplate);
  assert.ok(templates.includes('hyperagent://queue/{peer}') && templates.includes('hyperagent://spec/{name}'), 'templates missing');
  const read = async (uri) => (await result('resources/read', { uri })).contents[0].text;
  assert.strictEqual(await read('hyperagent://queue/alpha'), '1. first item\n');
  assert.strictEqual(await read('hyperagent://decisions'), '# decisions\n');
  assert.strictEqual(await read('hyperagent://spec/plan'), '# plan\n');
  assert.strictEqual(await read('hyperagent://cycle'), 'alpha running queue=1\n');
  assert.match(await read('hyperagent://gate'), /^# tickets\n[\s\S]*# history\n/);

  await result('resources/subscribe', { uri: 'hyperagent://queue/alpha' });
  await result('resources/subscribe', { uri: 'hyperagent://gate' });
  await settle();
  let mark = notifications.length;
  fs.appendFileSync(path.join(root, 'specs', 'queue', 'alpha.md'), '2. second item\n');
  await updateFor('hyperagent://queue/alpha', mark);
  const ticket = path.join(tickets, '000000000000001-1.json');
  mark = notifications.length;
  fs.writeFileSync(ticket, '{}');
  await updateFor('hyperagent://gate', mark);
  await settle();
  mark = notifications.length;
  fs.rmSync(ticket);
  await updateFor('hyperagent://gate', mark);

  const complete = async (ref, argument, context) => (await result('completion/complete', { ref, argument, ...(context ? { context } : {}) })).completion.values;
  assert.deepStrictEqual(await complete({ type: 'ref/resource', uri: 'hyperagent://queue/{peer}' }, { name: 'peer', value: '' }), ['alpha', 'beta']);
  assert.deepStrictEqual(await complete({ type: 'ref/resource', uri: 'hyperagent://spec/{name}' }, { name: 'name', value: 'p' }), ['plan']);
  assert.deepStrictEqual(await complete({ type: 'ref/prompt', name: 'instruct' }, { name: 'name', value: '' }), ['alpha', 'beta', 'gamma']);
  assert.deepStrictEqual(await complete({ type: 'ref/prompt', name: 'resume_project' }, { name: 'session_id', value: '' }, { arguments: { project: 'beta' } }), ['22222222-2222-2222-2222-222222222222']);
  await elicitationStage();
  await tasksStage();
  console.log('PASS mcp_native');
}

main().then(() => finish(0), (error) => {
  console.error('FAIL: ' + error.message);
  finish(1);
});
