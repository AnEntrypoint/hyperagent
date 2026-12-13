#!/usr/bin/env node
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-witness-'));
const scripts = path.join(fixture, 'scripts');
const bin = path.join(fixture, 'bin');
const remotes = path.join(fixture, 'remotes');
const journal = path.join(fixture, 'journal');
const tickets = path.join(fixture, 'tickets');
const cache = path.join(fixture, 'cache');
const cache2 = path.join(fixture, 'cache2');
const specs = path.join(fixture, 'specs');
const queue = path.join(specs, 'queue');
const failures = [];
const expect = (label, ok) => {
  process.stdout.write((ok ? 'PASS ' : 'FAIL ') + label + '\n');
  if (!ok) failures.push(label);
};
const sh = (command, cwd) => cp.execSync(command, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ghLog = () => (fs.existsSync(path.join(fixture, 'gh.log')) ? fs.readFileSync(path.join(fixture, 'gh.log'), 'utf8').split('\n').filter(Boolean) : []);
const ghCount = (kind) => ghLog().filter((line) => line.startsWith(kind + ' ')).length;

for (const dir of [scripts, bin, remotes, journal, tickets, cache, cache2, queue]) fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(path.join(__dirname, 'cycle.cjs'), path.join(scripts, 'cycle.cjs'));
fs.writeFileSync(path.join(scripts, 'gate-ticket.cjs'), "if (process.argv[2] === 'list') process.stdout.write((process.env.STUB_TICKETS || '').split(',').filter(Boolean).join('\\n') + '\\n');\n");
fs.writeFileSync(path.join(bin, 'gh'), [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const dir = process.env.GH_STUB_DIR;',
  "fs.appendFileSync(path.join(dir, 'gh.log'), process.argv[2] + ' ' + process.argv.slice(3).join(' ') + '\\n');",
  "if (process.argv[2] === 'run') {",
  "  const [status, conclusion] = fs.readFileSync(path.join(dir, 'gh-state'), 'utf8').trim().split(' ');",
  "  process.stdout.write(['Release', status, conclusion || '', 'abc12345', '111'].join('\\t') + '\\n');",
  '} else {',
  "  process.stdout.write('Release\\n');",
  '}',
  '',
].join('\n'), { mode: 0o755 });
fs.writeFileSync(path.join(fixture, 'gh-state'), 'completed failure');

const checkout = (name, remoteUrl) => {
  const dir = path.join(fixture, name);
  fs.mkdirSync(dir);
  sh('git init -q -b main', dir);
  sh('git -c user.name=witness -c user.email=witness@example.invalid commit -q --allow-empty -m init', dir);
  if (remoteUrl) {
    sh('git remote add origin ' + remoteUrl, dir);
    return dir;
  }
  const bare = path.join(remotes, name + '.git');
  sh('git init -q --bare -b main ' + bare);
  sh('git remote add origin ' + bare, dir);
  sh('git push -q origin main', dir);
  return dir;
};
const checkouts = {
  a: checkout('a'),
  b: checkout('b'),
  d: checkout('d'),
  e: checkout('e'),
  ci: checkout('ci-repo', 'https://github.com/example/demo.git'),
};
const peerDefs = [
  { name: 'peerA', session: 'sess-a', checkout: checkouts.a, remote: 'fetch' },
  { name: 'peerB', session: 'sess-b', checkout: checkouts.b, remote: 'ls-remote' },
  { name: 'peerC', session: 'sess-c', checkout: path.join(fixture, 'missing'), remote: 'fetch' },
  { name: 'peerD', session: 'sess-d', checkout: checkouts.d, remote: 'fetch' },
  { name: 'peerE', session: 'sess-e', checkout: checkouts.e, remote: 'fetch' },
  { name: 'peerCI', session: 'sess-ci', checkout: checkouts.ci, remote: 'fetch' },
];
fs.writeFileSync(path.join(scripts, 'peers.local.json'), JSON.stringify(peerDefs));

const slug = (value) => Array.from(fs.realpathSync(value)).map((symbol) => (/[0-9A-Za-z]/.test(symbol) ? symbol : '-')).join('');
const now = Date.now();
const writeJournal = (peer, records) => {
  const dir = path.join(journal, slug(peer.checkout));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, peer.session + '.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
};
writeJournal(peerDefs[0], [
  { ts: new Date(now - 120000).toISOString(), kind: 'tool', text: 'ran a tool' },
  { ts: new Date(now - 100000).toISOString(), kind: 'text', text: 'word '.repeat(80) },
  { ts: new Date(now - 90000).toISOString(), kind: 'result' },
]);

fs.writeFileSync(path.join(queue, 'peerA.md'), [
  '# queue',
  '1. first item',
  '0. zero item',
  '- dash item',
  '2. DONE finished item',
  '3. held for the owner: waiting',
  '4. owner decision needed for the choice',
  '5. owner agrees, see D2',
  '6. owner decision D9',
  '',
].join('\n'));
fs.writeFileSync(path.join(queue, 'peerB.md'), '1. item for peerB\n');
fs.writeFileSync(path.join(specs, 'decisions.md'), [
  '# Decisions',
  '- D1 2026-12-01 pick the engine | options: a, b | recommended: a | blocks: x',
  '- D2 2026-12-02 pick the layout | options: c | recommended: c | blocks: y',
  'not a decision line',
  '',
].join('\n'));
fs.writeFileSync(path.join(specs, 'bevy.md'), '# bevy\n');
fs.writeFileSync(path.join(specs, 'hyperagent.md'), '# hyperagent\n');

fs.writeFileSync(path.join(cache, 'fetch.json'), JSON.stringify({
  peerA: { at: now - 60000 },
  peerB: { at: now - 60000, head: 'bbbbbbb' },
  peerD: { at: now - 16 * 60000 },
  peerE: { at: now - 60000 },
  peerCI: { at: now - 60000 },
}));
fs.writeFileSync(path.join(cache2, 'fetch.json'), JSON.stringify({ peerCI: { at: now } }));

const serve = (body) => new Promise((resolve) => {
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});
(async () => {
const sessionsServer = await serve({ peerA: { busy: false, alive: true } });
const browserServer = await serve([
  { type: 'page', url: 'about:blank' },
  { type: 'page', url: 'about:blank' },
  { type: 'page', url: 'https://example.invalid/' },
  { type: 'background_page', url: 'about:blank' },
]);
const browserPort = browserServer.address().port;

fs.symlinkSync(process.execPath, path.join(bin, 'chromium-fake'));
const chrome = cp.spawn(path.join(bin, 'chromium-fake'), ['-e', 'setInterval(() => {}, 1000)', '--', '--remote-debugging-port=' + browserPort, '--user-data-dir=' + path.join(fixture, 'proj')], { stdio: 'ignore' });
const ticket = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', 'run', 'peerE-x'], { stdio: 'ignore' });

const baseEnv = {
  ...process.env,
  HYPERAGENT_PEERS: path.join(scripts, 'peers.local.json'),
  HYPERAGENT_JOURNAL: journal,
  CYCLE_CACHE_DIR: cache,
  ORCH_PORT: String(sessionsServer.address().port),
  GATE_TICKET_DIR: tickets,
  STUB_TICKETS: 'ticket-' + ticket.pid + '.json',
  PATH: bin + path.delimiter + process.env.PATH,
  GH_STUB_DIR: fixture,
};
const cycle = (extra = {}) => new Promise((resolve) => {
  const started = Date.now();
  const child = cp.spawn(process.execPath, [path.join(scripts, 'cycle.cjs')], { env: { ...baseEnv, ...extra } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (status) => resolve({ ms: Date.now() - started, status, lines: stdout.split('\n').filter(Boolean), stderr }));
});
const starting = (lines, prefix) => lines.filter((line) => line.startsWith(prefix));
const containing = (lines, text) => lines.filter((line) => line.includes(text));

try {
  const before = readJson(path.join(cache, 'fetch.json'));
  const first = await cycle();
  const afterFirst = readJson(path.join(cache, 'fetch.json'));
  const lines = first.lines;
  expect('run 1 exits 0 with no stderr', first.status === 0 && first.stderr === '');
  expect('fetch gate: live peerA fetched', afterFirst.peerA.at > before.peerA.at);
  expect('fetch gate: stale peerD (16 min) fetched', afterFirst.peerD.at > before.peerD.at);
  expect('fetch gate: ticket owner peerE fetched', afterFirst.peerE.at > before.peerE.at);
  expect('fetch gate: idle fresh peerB ls-remote not queried', afterFirst.peerB.at === before.peerB.at && afterFirst.peerB.head === 'bbbbbbb');
  expect('fetch gate: idle fresh peerCI not fetched', afterFirst.peerCI.at === before.peerCI.at);
  expect('peerA line is one line with queue counting 0./- items and DONE/held excluded', containing(lines, 'peerA ENDED DUE').some((line) => line.includes('queue=6 ')));
  const peerALine = containing(lines, 'peerA ENDED DUE')[0] || '';
  expect('peerA last text trimmed to 120 chars', peerALine.split(' | ')[1]?.length <= 120 && peerALine.split(' | ')[1]?.length > 100);
  expect('peerB ls-remote origin comes from the cached head', containing(lines, 'peerB STOPPED').some((line) => line.includes('origin=bbbbbbb')));
  expect('park line for live idle ended peerA', lines.includes('park peerA'));
  expect('no park for stopped peers', !lines.some((line) => line.startsWith('park ') && line !== 'park peerA'));
  const collapsed = starting(lines, 'MISSING/STOPPED queue-empty:');
  expect('MISSING and STOPPED empty-queue peers collapse into one line', collapsed.length === 1 && collapsed[0].includes('peerC') && collapsed[0].includes('peerD') && collapsed[0].includes('peerCI'));
  expect('no separate line for collapsed peers', !lines.some((line) => /^peer(C|D|CI) /.test(line)));
  expect('ticket line for peerE owner', starting(lines, 'ticket ' + ticket.pid + ' ').length === 1);
  expect('one decision line per ledger D line', lines.filter((line) => line.startsWith('decision ')).length === 2 && lines.includes('decision - D1 2026-12-01 pick the engine | options: a, b | recommended: a | blocks: x') && lines.includes('decision - D2 2026-12-02 pick the layout | options: c | recommended: c | blocks: y'));
  const orphans = starting(lines, 'decision-orphan ');
  expect('orphan only for owner-decision queue lines without a ledger D number', orphans.length === 3 && orphans.includes('decision-orphan peerA: 3. held for the owner: waiting') && orphans.includes('decision-orphan peerA: 4. owner decision needed for the choice') && orphans.includes('decision-orphan peerA: 6. owner decision D9'));
  expect('browser line with pages and blank counts and DEFECT', lines.includes('browser ' + browserPort + ' proj pages=3 blank=2 DEFECT'));
  expect('one spec line', starting(lines, 'spec ').length === 1 && lines.find((line) => line.startsWith('spec ')).includes('bevy.md'));
  expect('ci line for a completed failed run', lines.includes('ci peerCI Release FAILURE abc12345 run=111'));
  expect('first run: one run-list and one workflow call', ghCount('run') === 1 && ghCount('api') === 1);

  const runsAfterFirst = ghCount('run');
  const apiAfterFirst = ghCount('api');
  const fetchAfterFirst = readJson(path.join(cache, 'fetch.json'));
  fs.writeFileSync(path.join(fixture, 'gh-state'), 'in_progress ');
  const second = await cycle();
  const afterSecond = readJson(path.join(cache, 'fetch.json'));
  expect('run 2: finished ci result is not re-read inside 5 minutes', ghCount('run') === runsAfterFirst && ghCount('api') === apiAfterFirst);
  expect('run 2: fresh peerD not fetched again', afterSecond.peerD.at === fetchAfterFirst.peerD.at);
  expect('run 2: live peerA still fetched', afterSecond.peerA.at >= fetchAfterFirst.peerA.at);
  expect('run 2: idle peerB still not queried', afterSecond.peerB.at === before.peerB.at);
  expect('run 2: output still one line for each active peer', containing(second.lines, 'peerA ENDED DUE').length === 1);

  const second2 = await cycle({ CYCLE_CACHE_DIR: cache2, GH_STUB_DIR: fixture });
  const inFlightRun = ghCount('run');
  expect('cache2 run: in-flight ci line printed', second2.lines.includes('ci peerCI Release in_progress abc12345 run=111'));
  expect('cache2 run: first read of the repo', inFlightRun === runsAfterFirst + 1);
  fs.writeFileSync(path.join(fixture, 'gh-state'), 'completed success');
  const third = await cycle({ CYCLE_CACHE_DIR: cache2 });
  expect('in-flight cached run is re-read', ghCount('run') === inFlightRun + 1 && !third.lines.some((line) => line.startsWith('ci peerCI')));
  await cycle({ CYCLE_CACHE_DIR: cache2 });
  expect('finished cached run is not re-read', ghCount('run') === inFlightRun + 1);

  const sentFor = (phrase) => cp.spawnSync(process.execPath, [path.join(scripts, 'cycle.cjs'), 'sent', 'peerB', phrase], { env: baseEnv, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  writeJournal(peerDefs[1], [
    { ts: new Date(now - 60000).toISOString(), kind: 'instruct', text: 'never typed prompt' },
    { ts: new Date(now - 30000).toISOString(), kind: 'result', status: 'blocked', acked: false },
    { ts: new Date(now - 20000).toISOString(), kind: 'instruct', text: 'started prompt' },
    { ts: new Date(now - 19000).toISOString(), kind: 'you', text: 'started prompt' },
    { ts: new Date(now - 18000).toISOString(), kind: 'text', text: 'working' },
    { ts: new Date(now - 17000).toISOString(), kind: 'result', status: 'turn_end', acked: true },
  ]);
  expect('sent: a prompt whose turn ended unacked is NOT STARTED, not DELIVERED', (sentFor('never typed prompt')[0] || '').startsWith('NOT STARTED (blocked, acked=false) peerB'));
  expect('sent: an acked prompt is DELIVERED', (sentFor('started prompt')[0] || '').startsWith('DELIVERED peerB'));
  const aliasRoot = path.join(fixture, 'alias');
  fs.symlinkSync(path.dirname(checkouts.b), aliasRoot);
  fs.writeFileSync(path.join(scripts, 'peers.local.json'), JSON.stringify(peerDefs.map((peer) => (peer.name === 'peerB' ? { ...peer, checkout: path.join(aliasRoot, path.basename(checkouts.b)) } : peer))));
  expect('sent: a peer whose checkout is a symlink alias reads the journal of the real directory', (sentFor('started prompt')[0] || '').startsWith('DELIVERED peerB'));
  fs.writeFileSync(path.join(scripts, 'peers.local.json'), JSON.stringify(peerDefs));
  const orchHome = path.join(fixture, 'orch-home');
  fs.mkdirSync(orchHome, { recursive: true });
  fs.writeFileSync(path.join(orchHome, 'server.port'), String(sessionsServer.address().port) + '\n');
  const recorded = await cycle({ ORCH_HOME: orchHome, ORCH_PORT: '1', CYCLE_CACHE_DIR: cache2 });
  expect('the live sessions come from the port recorded in server.port over ORCH_PORT', containing(recorded.lines, 'peerA ENDED DUE').length === 1);

  const queueOut = cp.spawnSync(process.execPath, [path.join(scripts, 'cycle.cjs'), 'queue', 'peerA'], { env: baseEnv, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  expect('queue command lists 0., - and numbered items, not DONE or held', queueOut.length === 6 && queueOut.includes('0. zero item') && queueOut.includes('- dash item'));
  const cycleSource = fs.readFileSync(path.join(scripts, 'cycle.cjs'), 'utf8');
  expect('no comment lines in cycle.cjs', !cycleSource.split('\n').some((line) => /^\s*(\/\/|\/\*|\*)/.test(line)));
  process.stdout.write('timings ms: first=' + first.ms + ' second=' + second.ms + '\n');
} finally {
  chrome.kill();
  ticket.kill();
  sessionsServer.close();
  browserServer.close();
  fs.rmSync(fixture, { recursive: true, force: true });
}
if (failures.length) {
  process.stdout.write(failures.length + ' failing\n');
  process.exit(1);
}
process.stdout.write('all passed\n');
})().catch((error) => {
  process.stdout.write(String(error.stack) + '\n');
  process.exitCode = 1;
});
