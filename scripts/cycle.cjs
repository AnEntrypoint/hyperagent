#!/usr/bin/env node
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const peersFile = [process.env.HYPERAGENT_PEERS, path.join(__dirname, 'peers.local.json'), path.join(__dirname, 'peers.json')].find((file) => file && fs.existsSync(file));
const peers = peersFile ? JSON.parse(fs.readFileSync(peersFile, 'utf8')) : [];
const cacheDir = process.env.CYCLE_CACHE_DIR || path.join(os.tmpdir(), 'hyperagent-cycle-cache');
const FETCH_TTL = 15 * 60 * 1000;
const CI_TTL = 5 * 60 * 1000;
const WORKFLOW_TTL = 24 * 60 * 60 * 1000;
const GH_HELPER = '-c credential.helper= -c credential.helper="!gh auth git-credential"';
const CI_QUERY = '.[] | select(.headBranch == "main") | select((now - (.createdAt | fromdateiso8601)) < 1209600) | [.workflowName, .status, (.conclusion // ""), .headSha[0:8], (.databaseId|tostring)] | join("\t")';
const WORKFLOW_QUERY = '.workflows[] | select(.state == "active") | .name';
const BLANK_PAGES = new Set(['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']);
const queueItem = /^(?:\d+\.|-) /;
const queueDone = /^(?:\d+\.|-) DONE\b/;
const ownerDecision = /owner decision|held for the owner|owner agrees/i;
const decidedItem = /^(?:\d+\.|-) Decided by the owner\b/;
const systemProcesses = /s6|dbus|gvfs|xfce|Xvfb|ssh-agent|gpg-agent|at-spi|dconf|udisks|crashpad|tumbler|gate-ticket\.cjs|gate-wake\.cjs|hyperagent watch|ccbridge serve|hyperagent orch p/;

const serverJournal = () => {
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return ''; }
  for (const pid of entries.filter((entry) => /^\d+$/.test(entry))) {
    let environ;
    try {
      if (!fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').includes('mcp')) continue;
      environ = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0');
    } catch { continue; }
    const value = (name) => (environ.find((pair) => pair.startsWith(name + '=')) || '').slice(name.length + 1);
    if (value('CLAUDE_PROJECT_DIR') === root && value('ORCH_JOURNAL')) return value('ORCH_JOURNAL');
  }
  return '';
};
const journalRoot = process.env.HYPERAGENT_JOURNAL || process.env.ORCH_JOURNAL || serverJournal() || path.join(root, '.orch/projects');

const run = (command, cwd, timeout) => new Promise((resolve) => {
  const child = cp.exec(command, { cwd, encoding: 'utf8', timeout: timeout || 60000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || '').trim() }));
  child.stdin.end();
});
const sh = async (command, cwd, timeout) => (await run(command, cwd, timeout)).stdout;
const getJson = (url) => new Promise((resolve) => {
  const request = http.get(url, { timeout: 2000 }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => {
      try { resolve(JSON.parse(body)); } catch { resolve(null); }
    });
  });
  request.on('timeout', () => request.destroy());
  request.on('error', () => resolve(null));
});
const readCache = (name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(cacheDir, name), 'utf8'));
  } catch {
    return {};
  }
};
const writeCache = (name, value) => {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const file = path.join(cacheDir, name);
    const temp = file + '.' + process.pid;
    fs.writeFileSync(temp, JSON.stringify(value));
    fs.renameSync(temp, file);
  } catch {}
};
const oneLine = (text, limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const recordedPort = () => {
  try {
    return fs.readFileSync(path.join(process.env.ORCH_HOME || path.join(root, '.orch'), 'server.port'), 'utf8').trim();
  } catch {
    return '';
  }
};
const bridgePort = () => (/^\d{1,5}$/.test(recordedPort()) ? recordedPort() : process.env.ORCH_PORT || '8787');
const liveSessions = () => getJson('http://' + (process.env.ORCH_HOST || '127.0.0.1') + ':' + bridgePort() + '/sessions').then((value) => value || {});

const peerRoots = () => {
  const candidates = [];
  if (process.env.HYPERAGENT_PEERS_ROOTS) candidates.push(...process.env.HYPERAGENT_PEERS_ROOTS.split(path.delimiter).filter(Boolean));
  candidates.push(path.dirname(root));
  if (process.env.HYPERAGENT_SCRATCH) candidates.push(path.dirname(process.env.HYPERAGENT_SCRATCH));
  return candidates.filter(Boolean);
};
const checkoutOf = (peer) => {
  if (path.isAbsolute(peer.checkout)) return peer.checkout;
  const roots = peerRoots();
  for (const base of roots) {
    const candidate = path.resolve(base, peer.checkout);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.resolve(roots[0], peer.checkout);
};
const realDirectory = (cwd) => {
  try {
    return fs.realpathSync(path.resolve(cwd));
  } catch {
    return path.resolve(cwd);
  }
};
const slugOf = (cwd) => Array.from(realDirectory(cwd)).map((symbol) => /[0-9A-Za-z]/.test(symbol) ? symbol : '-').join('');
const cwdOf = (peer) => peer.cwd ? checkoutOf({ checkout: peer.cwd }) : checkoutOf(peer);
const journalOf = (peer) => path.join(journalRoot, slugOf(cwdOf(peer)), peer.session + '.jsonl');
const unboundJournalOf = (peer) => path.join(journalRoot, slugOf(cwdOf(peer)), 'peer-' + peer.name + '.jsonl');
const parse = (lines) => lines.flatMap((line) => {
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
});
const tailRecords = (file, bytes) => {
  if (!fs.existsSync(file)) return [];
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const buffer = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, buffer, 0, buffer.length, start);
  fs.closeSync(fd);
  return parse(buffer.toString('utf8').split('\n').slice(start ? 1 : 0));
};
const allRecords = (file) => (fs.existsSync(file) ? parse(fs.readFileSync(file, 'utf8').split('\n')) : []);
const ageOf = (record) => (record?.ts ? Math.round((Date.now() - Date.parse(record.ts)) / 1000) + 's' : '?');
const timeOf = (record) => {
  const parsed = Date.parse(record?.ts || '');
  if (Number.isFinite(parsed)) return parsed;
  const epoch = Number(record?.epoch || 0);
  return epoch > 1e12 ? epoch : epoch * 1000;
};
const recordsFor = (peer) => [journalOf(peer), unboundJournalOf(peer)].flatMap(allRecords).sort((left, right) => timeOf(left) - timeOf(right));
const newestRecords = (peer) => {
  const bound = tailRecords(journalOf(peer), 400000);
  const unbound = tailRecords(unboundJournalOf(peer), 400000);
  return timeOf(unbound.at(-1)) > timeOf(bound.at(-1)) ? unbound : bound;
};

const processTable = (text) => new Map(text.split('\n').map(parseProcess).filter(Boolean).map((proc) => [proc.pid, proc]));
const parseProcess = (line) => {
  const [pid, ppid, age, rss, ...args] = line.trim().split(/\s+/);
  return /^\d+$/.test(pid || '') ? { pid, ppid, age, rss: Number(rss) || 0, args: args.join(' ') } : null;
};

const ticketDir = process.env.GATE_TICKET_DIR || path.join(process.env.GATE_SCRATCH || path.join(process.env.HYPERAGENT_SCRATCH || path.resolve(__dirname, '..', '..', 'tmp'), 'gate'), 'tickets-' + os.hostname());
const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const ownerOf = (label) => [...peers].sort((left, right) => right.name.length - left.name.length).find((peer) => label === peer.name || label.startsWith(peer.name + '-'))?.name || '';
const ticketRowsOf = (listing, procs) => listing.split('\n').filter(Boolean).map((file) => {
  const pid = file.replace(/.*-(\d+)\.json$/, '$1');
  const proc = procs.get(pid) || { age: '', args: '' };
  const label = (/ run ([^\s]+)/.exec(proc.args) || [])[1] || '';
  const granted = Boolean(readJsonFile(path.join(ticketDir, file)).granted);
  const child = granted ? ([...procs.values()].find((candidate) => candidate.ppid === pid)?.pid || 'starting') : '';
  return { pid, age: proc.age, args: proc.args, child, owner: ownerOf(label) };
});
const ticketLine = (row) => 'ticket ' + row.pid + ' ' + (row.child ? 'RUNNING child=' + row.child : 'queued') + ' ' + oneLine(row.age + ' ' + row.args, 110);

const fetchDue = (peer, live, tickets, fetchState, now) => {
  const entry = fetchState[peer.name] || {};
  return Boolean(live[peer.name]) || tickets.some((row) => row.owner === peer.name) || !(now - (entry.at || 0) < FETCH_TTL);
};
const fetchPeers = async (live, tickets, fetchState) => {
  const now = Date.now();
  const due = peers.filter((peer) => fs.existsSync(checkoutOf(peer)) && fetchDue(peer, live, tickets, fetchState, now));
  await Promise.all(due.map(async (peer) => {
    const cwd = checkoutOf(peer);
    if (peer.remote === 'ls-remote') {
      const result = await run('GIT_TERMINAL_PROMPT=0 timeout -k 2 20 git ls-remote origin main', cwd, 25000);
      if (result.ok && result.stdout) fetchState[peer.name] = { at: Date.now(), head: result.stdout.slice(0, 7) };
      return;
    }
    const helper = peer.remote === 'gh' ? GH_HELPER + ' ' : '';
    const result = await run('GIT_TERMINAL_PROMPT=0 timeout -k 2 20 git ' + helper + 'fetch origin --quiet', cwd, 25000);
    if (result.ok) fetchState[peer.name] = { ...(fetchState[peer.name] || {}), at: Date.now() };
  }));
};

const queueFile = (name) => path.join(root, 'specs/queue', name + '.md');
const queueLines = (name) => (fs.existsSync(queueFile(name)) ? fs.readFileSync(queueFile(name), 'utf8').split('\n') : []);
const queueOf = (name) => queueLines(name).filter((line) => queueItem.test(line) && !queueDone.test(line) && !/held for the owner/i.test(line));

const peerRow = async (peer, live, tickets, fetchState) => {
  const cwd = checkoutOf(peer);
  const exists = fs.existsSync(cwd);
  const records = newestRecords(peer);
  const last = records.at(-1);
  const lastText = records.findLast((record) => record.kind === 'text' && record.text);
  const ended = last?.kind === 'result';
  const queued = queueOf(peer.name).length;
  const ticketCount = tickets.filter((row) => row.owner === peer.name).length;
  const session = live[peer.name];
  const due = ticketCount === 0 && queued > 0;
  const endState = ended ? (due ? 'ENDED DUE' : 'ENDED') : null;
  const state = !exists ? 'MISSING' : !session ? (endState || 'STOPPED') : session.busy ? 'running' : (endState || 'IDLE');
  const remoteOrigin = () => (peer.remote === 'ls-remote' ? (fetchState[peer.name]?.head || '') : sh('git rev-parse --short origin/main', cwd));
  const [head, origin, ahead, dirty] = await Promise.all([
    exists ? sh('git rev-parse --short HEAD', cwd) : '',
    exists ? remoteOrigin() : '',
    exists && peer.remote !== 'ls-remote' ? sh('git rev-list --count origin/main..HEAD', cwd) : '',
    exists ? sh('git status --short | wc -l', cwd) : '',
  ]);
  const aheadText = !exists ? '' : peer.remote === 'ls-remote' ? (head === origin ? '0' : '?') : ahead;
  const text = oneLine(lastText?.text, 120);
  const line = [peer.name, state, 'last=' + ageOf(last), 'HEAD=' + head, 'origin=' + origin, 'ahead=' + aheadText, 'dirty=' + dirty, 'queue=' + queued, 'tickets=' + ticketCount].join(' ') + (text ? ' | ' + text : '');
  return { name: peer.name, state, line, queued, tickets: ticketCount, parked: Boolean(session) && !session.busy && ended && (queued === 0 || ticketCount > 0) };
};

const repoOf = async (cwd) => (/github\.com[/:]([^/]+\/[^/.\s]+)/.exec(await sh('git remote get-url origin', cwd)) || [])[1];
const activeWorkflows = async (repo, cache) => {
  const entry = cache[repo];
  if (entry && Date.now() - entry.at < WORKFLOW_TTL) return new Set(entry.names);
  const result = await run('timeout 25 gh api repos/' + repo + '/actions/workflows -q ' + JSON.stringify(WORKFLOW_QUERY));
  if (!result.ok) return new Set();
  const names = result.stdout.split('\n').filter(Boolean);
  cache[repo] = { at: Date.now(), names };
  return new Set(names);
};
const runRows = async (repo, cache) => {
  const entry = cache[repo];
  const inFlight = Boolean(entry) && entry.rows.some((row) => row[1] !== 'completed');
  if (entry && Date.now() - entry.at < CI_TTL && !inFlight) return entry.rows;
  const result = await run('timeout 25 gh run list -R ' + repo + ' -L 12 --json workflowName,status,conclusion,headSha,headBranch,databaseId,createdAt -q ' + JSON.stringify(CI_QUERY));
  if (!result.ok) return [];
  const rows = result.stdout.split('\n').filter(Boolean).map((line) => line.split('\t'));
  cache[repo] = { at: Date.now(), rows };
  return rows;
};
const ciLines = async () => {
  const targets = [...peers.map((peer) => [peer.name, checkoutOf(peer)]), ['hyperagent', root]].filter(([, cwd]) => fs.existsSync(cwd));
  const repos = await Promise.all(targets.map(async ([name, cwd]) => [name, await repoOf(cwd)]));
  const byRepo = new Map();
  for (const [name, repo] of repos) if (repo && !byRepo.has(repo)) byRepo.set(repo, name);
  const ciCache = readCache('ci.json');
  const workflowCache = readCache('workflows.json');
  const groups = await Promise.all([...byRepo].map(async ([repo, name]) => {
    const [active, rows] = await Promise.all([activeWorkflows(repo, workflowCache), runRows(repo, ciCache)]);
    const latest = new Map();
    for (const [workflow, status, conclusion, sha, id] of rows) if (active.has(workflow) && !latest.has(workflow)) latest.set(workflow, { workflow, status, conclusion: conclusion || '', sha, id });
    return [...latest.values()]
      .filter((run) => run.status !== 'completed' || !['success', 'skipped'].includes(run.conclusion))
      .map((run) => 'ci ' + name + ' ' + run.workflow + ' ' + (run.status === 'completed' ? run.conclusion.toUpperCase() : run.status) + ' ' + run.sha + ' run=' + run.id);
  }));
  writeCache('ci.json', ciCache);
  writeCache('workflows.json', workflowCache);
  return groups.flat();
};

const specLine = () => {
  const dir = path.join(root, 'specs');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.md')).sort() : [];
  return names.length ? 'spec ' + names.join(' ') : '';
};

const ledgerFile = path.join(root, 'specs/decisions.md');
const ledgerLines = () => (fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8').split('\n').filter((line) => line.startsWith('- D')) : []);
const decisionNumber = (line) => /^- D(\d+)\b/.exec(line)?.[1];
const decisionLines = () => ledgerLines().map((line) => 'decision ' + line.trimEnd());
const decisionOrphans = () => {
  const known = new Set(ledgerLines().map(decisionNumber).filter(Boolean));
  const dir = path.join(root, 'specs/queue');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).sort().flatMap((file) => {
    const peer = file.slice(0, -3);
    return queueLines(peer)
      .filter((line) => queueItem.test(line) && !queueDone.test(line) && !decidedItem.test(line) && ownerDecision.test(line))
      .filter((line) => ![...line.matchAll(/\bD(\d+)\b/g)].some((match) => known.has(match[1])))
      .map((line) => 'decision-orphan ' + peer + ': ' + oneLine(line, 120));
  });
};

const projectOf = (dir) => {
  const parts = dir.split('/').filter(Boolean);
  if (parts[0] === 'workspace') return (parts[1] === 'tmp' ? parts[2] : parts[1]) || '?';
  return parts.at(-1) || '?';
};
const browserLines = async (procs) => {
  const browsers = new Map();
  for (const proc of procs.values()) {
    const executable = path.basename(proc.args.split(' ')[0] || '');
    if (!/^(chrom|headless_shell)/.test(executable) || /--type=/.test(proc.args)) continue;
    const port = /--remote-debugging-port=([1-9]\d*)/.exec(proc.args);
    if (port && !browsers.has(port[1])) browsers.set(port[1], projectOf((/--user-data-dir=(\S+)/.exec(proc.args) || [])[1] || ''));
  }
  return Promise.all([...browsers].map(async ([port, project]) => {
    const targets = await getJson('http://127.0.0.1:' + port + '/json/list');
    if (!Array.isArray(targets)) return 'browser ' + port + ' ' + project + ' pages=? blank=?';
    const pages = targets.filter((target) => target.type === 'page');
    const blank = pages.filter((target) => BLANK_PAGES.has(target.url)).length;
    return 'browser ' + port + ' ' + project + ' pages=' + pages.length + ' blank=' + blank + (blank > 1 ? ' DEFECT' : '');
  }));
};

const hostLines = async (procs) => {
  const [vmstat, available, rootDisk, workDisk, network] = await Promise.all([
    sh('vmstat 1 2'),
    sh("free -m | awk 'NR==2{print $7}'"),
    sh('df --output=avail -BG ' + path.parse(root).root + ' | tail -1'),
    sh('df --output=avail -BG ' + path.dirname(root) + ' | tail -1'),
    sh('curl -s -o /dev/null -m 12 --retry 1 -w "%{http_code}/%{exitcode}" https://api.anthropic.com/'),
  ]);
  const columns = (vmstat.split('\n').at(-1) || '').trim().split(/\s+/);
  const swap = Number(columns[2] || 0);
  const swapText = Number.isFinite(swap) ? Math.round(swap / 1024) + 'MB' : '?';
  const line = 'host ' + new Date().toISOString().slice(11, 19) + ' si=' + (columns[6] || '?') + ' so=' + (columns[7] || '?') + ' KB/s idle=' + (columns[14] || '?') + '% available=' + (available || '?') + 'MB swap=' + swapText + ' root=' + (rootDisk || '?') + ' workspace=' + (workDisk || '?') + ' api=' + (network || 'unreachable');
  const orphans = [...procs.values()]
    .filter((proc) => proc.ppid === '1' && !systemProcesses.test(proc.args))
    .map((proc) => 'orphan ' + proc.pid + ' ' + proc.age + 's ' + Math.round(proc.rss / 1024) + 'MB ' + proc.args.slice(0, 90));
  return { line, orphans };
};

const sent = (name, phrase) => {
  const peer = peers.find((candidate) => candidate.name === name);
  if (!peer) throw new Error('unknown peer ' + name);
  const records = recordsFor(peer);
  const wanted = oneLine(phrase, phrase.length);
  const index = records.findLastIndex((record) => oneLine(record.text, 1e9).includes(wanted));
  if (index < 0) return ['NOT IN JOURNAL ' + name + ': the journal records the peer\'s output only, never the prompt; read peer_status busy and the turn id from resume_project instead'];
  const after = records.slice(index + 1).filter((record) => record.kind === 'text' || record.kind === 'tool' || record.kind === 'result');
  const following = records.slice(index + 1);
  const turnEnd = following.findIndex((record) => record.kind === 'result' || record.kind === 'instruct');
  const turn = turnEnd < 0 ? following : following.slice(0, turnEnd + 1);
  const started = turn.some((record) => record.kind === 'you' || record.kind === 'text' || record.kind === 'tool' || (record.kind === 'result' && record.acked));
  const ended = turn.find((record) => record.kind === 'result');
  const verdict = started ? 'DELIVERED ' : ended ? 'NOT STARTED (' + ended.status + ', acked=false) ' : 'IN JOURNAL, NO RECORD AFTER IT YET ';
  return [
    verdict + name + ' at ' + records[index].ts + ', ' + after.length + ' records after',
    ...after.slice(-4).map((record) => record.ts + ' ' + record.kind + ' ' + oneLine(record.text, 200)),
  ];
};

const report = async () => {
  const fetchState = readCache('fetch.json');
  const [live, listing, psText] = await Promise.all([
    liveSessions(),
    sh('node ' + path.join(__dirname, 'gate-ticket.cjs') + ' list'),
    sh('ps -eo pid,ppid,etimes,rss,args'),
  ]);
  const procs = processTable(psText);
  const tickets = ticketRowsOf(listing, procs);
  const [, ci, browsers, host] = await Promise.all([
    fetchPeers(live, tickets, fetchState),
    ciLines(),
    browserLines(procs),
    hostLines(procs),
  ]);
  const rows = await Promise.all(peers.map((peer) => peerRow(peer, live, tickets, fetchState)));
  writeCache('fetch.json', fetchState);
  const collapsed = rows.filter((row) => (row.state === 'MISSING' || row.state === 'STOPPED') && row.queued === 0);
  const shown = rows.filter((row) => !collapsed.includes(row));
  const spec = specLine();
  return [
    ...shown.map((row) => row.line),
    ...(collapsed.length ? ['MISSING/STOPPED queue-empty: ' + collapsed.map((row) => row.name + (row.tickets ? ':tickets=' + row.tickets : '')).join(' ')] : []),
    ...rows.filter((row) => row.parked).map((row) => 'park ' + row.name),
    ...tickets.map(ticketLine),
    ...ci,
    ...(spec ? [spec] : []),
    host.line,
    ...host.orphans,
    ...browsers,
    ...decisionLines(),
    ...decisionOrphans(),
  ];
};

const main = async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'sent') return sent(rest[0], rest.slice(1).join(' '));
  if (command === 'queue') return queueOf(rest[0]);
  return report();
};
main().then((lines) => process.stdout.write(lines.join('\n') + '\n'));
