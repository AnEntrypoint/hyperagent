#!/usr/bin/env node
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const peersFile = [process.env.HYPERAGENT_PEERS, path.join(__dirname, 'peers.local.json'), path.join(__dirname, 'peers.json')].find((file) => file && fs.existsSync(file));
const peers = peersFile ? JSON.parse(fs.readFileSync(peersFile, 'utf8')) : [];
const serverJournal = () => {
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch { return ''; }
  for (const pid of entries.filter((entry) => /^\d+$/.test(entry))) {
    let environ;
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes('mcp')) continue;
      environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    } catch { continue; }
    const value = (name) => (environ.find((pair) => pair.startsWith(name + '=')) || '').slice(name.length + 1);
    if (value('CLAUDE_PROJECT_DIR') === root && value('ORCH_JOURNAL')) return value('ORCH_JOURNAL');
  }
  return '';
};
const journalRoot = process.env.HYPERAGENT_JOURNAL || process.env.ORCH_JOURNAL || serverJournal() || path.join(root, '.orch/projects');
const ghHelper = '-c credential.helper= -c credential.helper="!gh auth git-credential"';
const systemProcesses = /s6|dbus|gvfs|xfce|Xvfb|ssh-agent|gpg-agent|at-spi|dconf|udisks|crashpad|tumbler|gate-ticket\.cjs|gate-wake\.cjs|hyperagent watch|ccbridge serve|hyperagent orch p/;

const sh = (command, cwd) => {
  try {
    return execSync(command, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 }).trim();
  } catch {
    return '';
  }
};
const oneLine = (text, limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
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
const slugOf = (cwd) => Array.from(path.resolve(cwd)).map((symbol) => /[0-9A-Za-z]/.test(symbol) ? symbol : '-').join('');
const cwdOf = (peer) => peer.cwd ? checkoutOf({ checkout: peer.cwd }) : checkoutOf(peer);
const journalOf = (peer) => path.join(journalRoot, slugOf(cwdOf(peer)), peer.session + '.jsonl');
const unboundJournalOf = (peer) => path.join(journalRoot, slugOf(cwdOf(peer)), `peer-${peer.name}.jsonl`);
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

let liveCache;
const liveSessions = () => liveCache ??= (() => {
  const port = process.env.ORCH_PORT || '8787';
  const host = process.env.ORCH_HOST || '127.0.0.1';
  const body = sh('curl -s -m 2 http://' + host + ':' + port + '/sessions');
  try { return JSON.parse(body); } catch { return {}; }
})();

const fetchAll = () => {
  const jobs = peers.filter((peer) => peer.remote !== 'ls-remote' && fs.existsSync(checkoutOf(peer))).map((peer) => '(cd ' + JSON.stringify(checkoutOf(peer)) + ' && GIT_TERMINAL_PROMPT=0 timeout -k 2 20 git ' + (peer.remote === 'gh' ? ghHelper + ' ' : '') + 'fetch origin --quiet) &');
  if (jobs.length) sh(jobs.join(' ') + ' wait', root);
};

const remoteHead = {
  gh: (cwd) => sh('git rev-parse --short origin/main', cwd),
  fetch: (cwd) => sh('git rev-parse --short origin/main', cwd),
  'ls-remote': (cwd) => sh('GIT_TERMINAL_PROMPT=0 timeout -k 2 20 git ls-remote origin main', cwd).slice(0, 7),
};

const queueOf = (name) => {
  const file = path.join(root, 'specs/queue', name + '.md');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => /^\d+\. /.test(line) && !/held for the owner/i.test(line)) : [];
};

function peerLine(peer) {
  const cwd = checkoutOf(peer);
  const records = newestRecords(peer);
  const last = records.at(-1);
  const lastText = records.findLast((record) => record.kind === 'text' && record.text);
  const ended = last?.kind === 'result';
  const exists = fs.existsSync(cwd);
  const head = exists ? sh('git rev-parse --short HEAD', cwd) : '';
  const origin = exists ? remoteHead[peer.remote](cwd) : '';
  const ahead = !exists ? '' : peer.remote === 'ls-remote' ? (head === origin ? '0' : '?') : sh('git rev-list --count origin/main..HEAD', cwd);
  const dirty = exists ? sh('git status --short | wc -l', cwd) : '';
  const queued = queueOf(peer.name).length;
  const tickets = ticketRows().filter((row) => row.owner === peer.name).length;
  const live = liveSessions()[peer.name];
  const due = tickets === 0 && queued > 0;
  const state = !exists ? 'MISSING' : !live ? (ended ? (due ? 'ENDED DUE' : 'ENDED') : 'STOPPED') : live.busy ? 'running' : ended ? (due ? 'ENDED DUE' : 'ENDED') : 'IDLE';
  return [peer.name, state, 'last=' + ageOf(last), 'HEAD=' + head, 'origin=' + origin, 'ahead=' + ahead, 'dirty=' + dirty, 'queue=' + queued, 'tickets=' + tickets, 'live=' + (live ? '1' : '0'), '| ' + oneLine(lastText?.text, 260)].join(' ');
}

let ticketCache;
const gateTicketDir = process.env.GATE_TICKET_DIR || path.join(process.env.GATE_SCRATCH || path.join(process.env.HYPERAGENT_SCRATCH || path.resolve(__dirname, '..', '..', 'tmp'), 'gate'), 'tickets-' + require('node:os').hostname());
const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const ticketRows = () => ticketCache ??= sh('node ' + path.join(__dirname, 'gate-ticket.cjs') + ' list').split('\n').filter(Boolean).map((file) => {
  const pid = file.replace(/.*-(\d+)\.json$/, '$1');
  const args = oneLine(sh('ps -o etimes=,args= -p ' + pid), 110);
  const label = (/ run ([^\s]+)/.exec(args) || [])[1] || '';
  const owner = [...peers].sort((left, right) => right.name.length - left.name.length).find((peer) => label === peer.name || label.startsWith(peer.name + '-'))?.name || '';
  const granted = Boolean(readJsonFile(path.join(gateTicketDir, file)).granted);
  return { pid, args, child: granted ? sh('pgrep -P ' + pid).split('\n')[0] || 'starting' : '', owner };
});

function ticketLines() {
  return ticketRows().map((row) => 'ticket ' + row.pid + ' ' + (row.child ? 'RUNNING child=' + row.child : 'queued') + ' ' + row.args);
}

function hostLines() {
  const vmColumns = (sh('vmstat 1 2').split('\n').at(-1) || '').trim().split(/\s+/);
  const swap = Number(vmColumns[2] || 0);
  const swapIn = vmColumns[6] || '?';
  const swapOut = vmColumns[7] || '?';
  const idle = vmColumns[14] || '?';
  const available = sh("free -m | awk 'NR==2{print $7}'") || '?';
  const disk = (target) => sh('df --output=avail -BG ' + target + ' | tail -1').trim() || '?';
  const orphans = sh('ps -eo pid,ppid,etimes,rss,args').split('\n').slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([, parent, , , ...args]) => parent === '1' && !systemProcesses.test(args.join(' ')))
    .map(([pid, , age, rss, ...args]) => 'orphan ' + pid + ' ' + age + 's ' + Math.round(rss / 1024) + 'MB ' + args.join(' ').slice(0, 90));
  const network = sh('curl -s -o /dev/null -m 6 -w "%{http_code}" https://api.anthropic.com/');
  const swapText = Number.isFinite(swap) ? Math.round(swap / 1024) + 'MB' : '?';
  return [
    'host ' + new Date().toISOString().slice(11, 19) + ' si=' + swapIn + ' so=' + swapOut + ' KB/s idle=' + idle + '% available=' + available + 'MB swap=' + swapText + ' root=' + disk(path.parse(root).root) + ' workspace=' + disk(path.dirname(root)) + ' api=' + (network || 'unreachable'),
    ...orphans,
  ];
}

function ciLines() {
  const repoOf = (cwd) => (/github\.com[/:]([^/]+\/[^/.\s]+)/.exec(sh('git remote get-url origin', cwd)) || [])[1];
  const targets = [...peers.map((peer) => [peer.name, checkoutOf(peer)]), ['hyperagent', root]].filter(([, cwd]) => fs.existsSync(cwd)).map(([name, cwd]) => [name, repoOf(cwd)]).filter(([, repo]) => repo);
  const query = '.[] | select(.headBranch == "main") | select((now - (.createdAt | fromdateiso8601)) < 1209600) | [.workflowName, .status, (.conclusion // ""), .headSha[0:8], (.databaseId|tostring)] | join("\t")';
  const jobs = targets.map(([name, repo]) => '(timeout 25 gh run list -R ' + repo + ' -L 12 --json workflowName,status,conclusion,headSha,headBranch,databaseId,createdAt -q ' + JSON.stringify(query) + ' 2>/dev/null | sed "s|^|' + name + '\t|") &');
  const activeJobs = targets.map(([name, repo]) => '(timeout 25 gh api repos/' + repo + '/actions/workflows -q ' + JSON.stringify('.workflows[] | select(.state == "active") | .name') + ' 2>/dev/null | sed "s|^|' + name + '\t|") &');
  const active = new Set(activeJobs.length ? sh(activeJobs.join(' ') + ' wait').split('\n').filter(Boolean) : []);
  const rows = jobs.length ? sh(jobs.join(' ') + ' wait').split('\n').filter(Boolean).map((line) => line.split('\t')) : [];
  const latest = new Map();
  for (const [name, workflow, status, conclusion, sha, id] of rows) if (active.has(name + '\t' + workflow) && !latest.has(name + ' ' + workflow)) latest.set(name + ' ' + workflow, { name, workflow, status, conclusion, sha, id });
  return [...latest.values()].filter((run) => run.status !== 'completed' || !['success', 'skipped'].includes(run.conclusion)).map((run) => 'ci ' + run.name + ' ' + run.workflow + ' ' + (run.status === 'completed' ? run.conclusion.toUpperCase() : run.status) + ' ' + run.sha + ' run=' + run.id);
}

function specLines() {
  const dir = path.join(root, 'specs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).map((name) => 'spec ' + name);
}

function sent(name, phrase) {
  const peer = peers.find((candidate) => candidate.name === name);
  if (!peer) throw new Error('unknown peer ' + name);
  const records = recordsFor(peer);
  const wanted = oneLine(phrase, phrase.length);
  const index = records.findLastIndex((record) => oneLine(record.text, 1e9).includes(wanted));
  if (index < 0) return ['NOT IN JOURNAL ' + name + ': the journal records the peer\'s output only, never the prompt; read peer_status busy and the turn id from resume_project instead'];
  const after = records.slice(index + 1).filter((record) => record.kind === 'text' || record.kind === 'tool' || record.kind === 'result');
  return [
    (after.length ? 'DELIVERED ' : 'IN JOURNAL, NO RECORD AFTER IT YET ') + name + ' at ' + records[index].ts + ', ' + after.length + ' records after',
    ...after.slice(-4).map((record) => record.ts + ' ' + record.kind + ' ' + oneLine(record.text, 200)),
  ];
}

const [command, ...rest] = process.argv.slice(2);
if (!command) fetchAll();
const lines = command === 'sent' ? sent(rest[0], rest.slice(1).join(' ')) : command === 'queue' ? queueOf(rest[0]) : [...peers.map(peerLine), ...ticketLines(), ...ciLines(), ...specLines(), ...hostLines()];
process.stdout.write(lines.join('\n') + '\n');
