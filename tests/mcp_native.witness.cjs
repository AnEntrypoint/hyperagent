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

const environment = {
  ...process.env,
  HYPERAGENT_ROOT: root,
  HYPERAGENT_PEERS: '',
  ORCH_PARENT: parent,
  ORCH_HOME: path.join(scratch, 'orch'),
  ORCH_JOURNAL: path.join(scratch, 'journal'),
  HOME: path.join(scratch, 'home'),
  GATE_SCRATCH: gateScratch,
  GATE_TICKET_DIR: tickets,
};
fs.mkdirSync(environment.HOME, { recursive: true });

const server = cp.spawn(binary, ['mcp'], { env: environment, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
const notifications = [];
const notificationWaiters = [];
readline.createInterface({ input: server.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  notifications.push(message);
  for (const waiter of [...notificationWaiters]) waiter();
});

let nextId = 1;
const request = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error('no response to ' + method)), waitMs);
  pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const notify = (method, params = {}) => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
const result = async (method, params) => {
  const message = await request(method, params);
  assert.ok(!message.error, method + ' failed: ' + JSON.stringify(message.error));
  console.log('<- ' + method + ' ' + JSON.stringify(message.result).slice(0, 400));
  return message.result;
};
const updateFor = (uri, after) => new Promise((resolve, reject) => {
  const check = () => {
    const found = notifications.slice(after).find((message) => message.method === 'notifications/resources/updated' && message.params.uri === uri);
    if (!found) return false;
    notificationWaiters.splice(notificationWaiters.indexOf(check), 1);
    clearTimeout(timer);
    console.log('<- ' + JSON.stringify(found));
    resolve(found);
    return true;
  };
  const timer = setTimeout(() => reject(new Error('no resources/updated for ' + uri)), waitMs);
  notificationWaiters.push(check);
  check();
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

const bodyAfterFrontMatter = (text) => {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  return match ? text.slice(match[0].length) : text;
};

async function main() {
  const initialized = await result('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-native-witness', version: '1' } });
  notify('notifications/initialized');
  assert.ok(initialized.capabilities.prompts, 'prompts capability missing');
  assert.ok(initialized.capabilities.completions, 'completions capability missing');

  const prompts = await result('prompts/list');
  assert.deepStrictEqual(prompts.prompts.map((prompt) => prompt.name), ['orchestrate']);
  const prompt = await result('prompts/get', { name: 'orchestrate' });
  assert.strictEqual(prompt.messages[0].content.text, bodyAfterFrontMatter(fs.readFileSync(skillFile, 'utf8')), 'prompt text differs from the file');
  assert.ok((await request('prompts/get', { name: 'missing' })).error, 'unknown prompt must fail');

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
  console.log('PASS mcp_native');
}

main().then(() => {
  server.stdin.end();
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
}, (error) => {
  console.error('FAIL: ' + error.message);
  server.kill();
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exit(1);
});
