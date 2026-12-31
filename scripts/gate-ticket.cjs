#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SCRATCH = process.env.GATE_SCRATCH || path.join(process.env.HYPERAGENT_SCRATCH || path.resolve(__dirname, '..', '..', 'tmp'), 'gate');
const TICKET_DIR = process.env.GATE_TICKET_DIR || path.join(SCRATCH, 'tickets-' + os.hostname());
const LEGACY_TICKET_DIR = path.join(os.tmpdir(), 'gate-tickets');
const SHARED_TICKET_DIR = process.env.GATE_TICKET_DIR ? '' : path.join(SCRATCH, 'tickets');
const HISTORY = process.env.GATE_HISTORY || path.join(SCRATCH, 'history.jsonl');
const LAST_TURNS = path.join(TICKET_DIR, 'turns.json');
const GATE_READING = process.env.GATE_READING_CMD || '';
const POLL_MS = Number(process.env.GATE_POLL_MS || 10000);
const GRANT_SETTLE_MS = Number(process.env.GATE_GRANT_SETTLE_MS || 1500);
const PEAK_SAMPLE_MS = Number(process.env.GATE_PEAK_SAMPLE_MS || 5000);
const LEARN_MARGIN = 1.15;
const LEARN_MIN_SECOND_MB = Number(process.env.GATE_LEARN_MIN_SECOND_MB || 1000);
const SHORT_RUN_S = Number(process.env.GATE_SHORT_RUN_S || 300);
const SETTLED_MS = Number(process.env.GATE_SETTLED_S || 180) * 1000;
const SETTLED_GROWTH = 1.5;
const HEAD_STARVE_MS = Number(process.env.GATE_HEAD_STARVE_S || 1800) * 1000;
const EXCLUSIVE_STARVE_MS = Math.min(HEAD_STARVE_MS, Number(process.env.GATE_EXCLUSIVE_STARVE_S || 480) * 1000);
const isStarving = (ticket) => Date.now() - ticket.arrival > (ticket.exclusive ? EXCLUSIVE_STARVE_MS : HEAD_STARVE_MS);
const SLOTS = Number(process.env.GATE_SLOTS || 3);
const FIRST_SLOT_MB = Number(process.env.GATE_FIRST_SLOT_MB || 2500);
const SECOND_SLOT_MB = Number(process.env.GATE_SECOND_SLOT_MB || 6000);
const QUICK_SLOT_MB = Number(process.env.GATE_QUICK_SLOT_MB || 4000);
const SWAP_OUT_LIMIT_KBS = 1000;
const GPU_FREE_MB = Number(process.env.GATE_GPU_FREE_MB || 3000);
const GPU_SETTLE_MS = Number(process.env.GATE_GPU_SETTLE_S || 90) * 1000;
const LONE_WINDOW_FLOOR_MB = Number(process.env.GATE_LONE_WINDOW_FLOOR_MB || 512);
const SWAP_SAMPLES = 5;
const QUICK_SLOTS = Number(process.env.GATE_QUICK_SLOTS || 1);
const TICKET = /^(\d{15,})-(\d+)\.json$/;
const TAKES_TURNS = 2;
const FOREIGN_SILENT_MS = Number(process.env.GATE_FOREIGN_SILENT_S || 600) * 1000;
const KEEP_TICKET_MS = Number(process.env.GATE_KEEP_TICKET_MS || Math.min(POLL_MS, PEAK_SAMPLE_MS));
const OWN_PID_NAMESPACE = (() => {
    try {
        return fs.readlinkSync('/proc/self/ns/pid');
    } catch {
        return '';
    }
})();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ownerOf = (label) => String(label || '').split('-')[0];
const readJson = (file, fallback) => {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
};

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

function liveTickets() {
    fs.mkdirSync(TICKET_DIR, { recursive: true });
    const live = [];
    const dirs = [TICKET_DIR, ...(fs.existsSync(LEGACY_TICKET_DIR) && LEGACY_TICKET_DIR !== TICKET_DIR ? [LEGACY_TICKET_DIR] : [])];
    for (const dir of dirs) {
        for (const name of fs.readdirSync(dir).sort()) {
            const match = TICKET.exec(name);
            if (!match) continue;
            const file = path.join(dir, name);
            const ticket = readJson(file, {});
            if (ticketIsDead(file, ticket, Number(match[2]))) {
                fs.rmSync(file, { force: true });
                continue;
            }
            live.push({ name, ...ticket });
        }
    }
    if (SHARED_TICKET_DIR && fs.existsSync(SHARED_TICKET_DIR) && SHARED_TICKET_DIR !== TICKET_DIR) {
        for (const name of fs.readdirSync(SHARED_TICKET_DIR).sort()) {
            const match = TICKET.exec(name);
            if (!match) continue;
            const ticket = readJson(path.join(SHARED_TICKET_DIR, name), {});
            const ownNamespace = !ticket.pidNamespace || ticket.pidNamespace === OWN_PID_NAMESPACE;
            if (ownNamespace && alive(Number(match[2]))) live.push({ name, ...ticket });
        }
    }
    return live;
}

function ticketIsDead(file, ticket, pid) {
    const fromThisPidNamespace = !ticket.pidNamespace || ticket.pidNamespace === OWN_PID_NAMESPACE;
    if (fromThisPidNamespace) return !alive(pid);
    try {
        return Date.now() - fs.statSync(file).mtimeMs > FOREIGN_SILENT_MS;
    } catch {
        return false;
    }
}

function keepTicket(file, contents) {
    const restore = () => {
        try {
            if (fs.existsSync(file)) {
                const now = new Date();
                fs.utimesSync(file, now, now);
                return;
            }
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify(contents()) + '\n');
            console.error('gate: ticket ' + path.basename(file) + ' was deleted by another process while its owner lives; re-created it');
        } catch {}
    };
    return setInterval(restore, KEEP_TICKET_MS);
}

function historyRows() {
    if (!fs.existsSync(HISTORY)) return [];
    return fs.readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const stepOf = (label) => String(label).replace(/-[0-9a-f]{7,40}(-[0-9a-z]+)?$/, '');

function lastRanSeconds(label) {
    const rows = historyRows().filter((row) => stepOf(row.label) === stepOf(label) && row.code === 0);
    if (rows.length) return rows[rows.length - 1].ran;
    const recent = historyRows().filter((row) => projectOf(row.label) === projectOf(label) && row.code === 0).slice(-3).map((row) => row.ran).sort((a, b) => a - b);
    return recent.length ? recent[Math.floor(recent.length / 2)] : 0;
}

const projectOf = (label) => String(label).split('-')[0];

function peakOf(rows) {
    const peaks = rows.map((row) => row.peakMb);
    return peaks.length ? Math.ceil(Math.max(...peaks) * LEARN_MARGIN) : 0;
}

function learnedMb(label) {
    return peakOf(historyRows().filter((row) => stepOf(row.label) === stepOf(label) && row.peakMb > 0).slice(-3));
}

function expectedPeakMb(ticket) {
    return ticket.learnedMb || peakOf(historyRows().filter((row) => row.peakMb > 0 && projectOf(row.label) === projectOf(ticket.label)).slice(-3));
}

function headroomMb(running) {
    return running.reduce((sum, ticket) => {
        const rssMb = treeRssKb(ticket.pid) / 1024;
        const settled = !ticket.learnedMb && ticket.granted && Date.now() - ticket.granted > SETTLED_MS;
        const expected = settled ? rssMb * SETTLED_GROWTH : expectedPeakMb(ticket);
        return sum + Math.max(0, expected - rssMb);
    }, 0);
}

function treePids(root) {
    const kids = new Map();
    for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const stat = fs.readFileSync('/proc/' + entry + '/stat', 'utf8');
            const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
            if (!kids.has(ppid)) kids.set(ppid, []);
            kids.get(ppid).push(Number(entry));
        } catch {}
    }
    const pids = [];
    const stack = [root];
    while (stack.length) {
        const pid = stack.pop();
        pids.push(pid);
        for (const kid of kids.get(pid) || []) stack.push(kid);
    }
    return pids;
}

function treeRssKb(root) {
    let total = 0;
    for (const pid of treePids(root)) {
        try {
            const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
            const rss = /VmRSS:\s+(\d+)/.exec(status);
            if (rss) total += Number(rss[1]);
        } catch {}
    }
    return total;
}

function inTurn(tickets) {
    if (!tickets.every((ticket) => ticket.v === TAKES_TURNS)) return tickets;
    const last = readJson(LAST_TURNS, {});
    const queuedOwners = new Set();
    for (const ticket of tickets) {
        const owner = ownerOf(ticket.label);
        const starving = !ticket.granted && isStarving(ticket);
        ticket.rank = ticket.granted ? 0 : starving ? 0.5 : queuedOwners.has(owner) ? 2 : 1;
        ticket.ownerLastTurn = ticket.rank === 1 ? last[owner] || 0 : ticket.rank === 0.5 ? ticket.arrival : 0;
        if (!ticket.granted) queuedOwners.add(owner);
    }
    return tickets.sort((a, b) => a.rank - b.rank || a.ownerLastTurn - b.ownerLastTurn || Number(a.name.split('-')[0]) - Number(b.name.split('-')[0]));
}

const SECRET_NAME = '[A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|apikey|api[_-]key|credential|invite|_key|authorization)[A-Za-z0-9_.-]*';

function masked(text) {
    let out = text;
    for (const [name, value] of Object.entries(process.env)) {
        if (value && value.length >= 8 && !value.startsWith('/') && new RegExp('^' + SECRET_NAME + '$', 'i').test(name)) out = out.split(value).join('***');
    }
    return out
        .replace(/(Bearer\s+)(?![$*])[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
        .replace(new RegExp('(' + SECRET_NAME + '["\']?\\s*[=:]\\s*["\']?)(?![$/*])[^\\s"\';&|]+', 'gi'), '$1***')
        .replace(/(--(?:token|secret|password|invite|api-key|auth)\s+["']?)(?![$/*-])[^\s"';&|]+/gi, '$1***')
        .replace(/\b(?:sak_|sbk_|sk-|ghp_|gho_|github_pat_|KGAT_)[A-Za-z0-9_-]{8,}/g, '***');
}

function takeTicket(ownerPid, label) {
    const latest = liveTickets().reduce((max, ticket) => Math.max(max, Number(ticket.name.split('-')[0])), 0);
    const arrival = Math.max(Date.now(), latest + 1);
    const name = String(arrival).padStart(15, '0') + '-' + ownerPid + '.json';
    const ticket = { pid: ownerPid, arrival, label, v: TAKES_TURNS, exclusive: process.env.GATE_EXCLUSIVE === '1', quick: process.env.GATE_QUICK === '1', minMb: Number(process.env.GATE_MIN_MB || 0), learnedMb: learnedMb(label) || Number(process.env.GATE_EXPECT_MB || 0), lastRan: lastRanSeconds(label), tree: process.env.GATE_TREE || '', pidNamespace: OWN_PID_NAMESPACE };
    fs.writeFileSync(path.join(TICKET_DIR, name), JSON.stringify(ticket) + '\n');
    return { name, ticket };
}

function availableMb() {
    if (process.env.GATE_MEMORY_MB) return Number(process.env.GATE_MEMORY_MB);
    if (GATE_READING && !process.env.GATE_MEMORY_MB) return Infinity;
    const line = fs.readFileSync('/proc/meminfo', 'utf8').split('\n').find((row) => row.startsWith('MemAvailable:'));
    return Math.floor(Number(line.split(/\s+/)[1]) / 1024);
}

function hostHasRoom(floorMb) {
    if (GATE_READING) return spawnSync('bash', ['-c', GATE_READING], { stdio: 'ignore' }).status === 0 && availableMb() >= floorMb;
    const samples = spawnSync('vmstat', ['1', String(SWAP_SAMPLES + 1)], { encoding: 'utf8' }).stdout.trim().split('\n').slice(-SWAP_SAMPLES);
    const swapOut = samples.map((row) => Number(row.trim().split(/\s+/)[7])).sort((a, b) => a - b)[Math.floor(SWAP_SAMPLES / 2)];
    return swapOut < SWAP_OUT_LIMIT_KBS && availableMb() >= floorMb;
}

function freeGpuMb() {
    if (process.env.GATE_GPU_MEMORY_MB) return Number(process.env.GATE_GPU_MEMORY_MB);
    if (GATE_READING) return Infinity;
    const query = spawnSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 10000 });
    const free = Number.parseInt(query.stdout || '', 10);
    return Number.isFinite(free) ? free : Infinity;
}

const DISCRETE_ICD = '/usr/share/vulkan/icd.d/nvidia_icd.json';

const AMD_ICD = '/usr/share/vulkan/icd.d/radeon_icd.json';
const AMD_GTT_LIMIT_MB = Number(process.env.GATE_GTT_LIMIT_MB || 3500);
const AMD_FLOOR_MB = Number(process.env.GATE_AMD_FLOOR_MB || 1500);
const AMD_SAMPLE_MS = 250;

function amdGttUsedMb() {
    for (const card of fs.readdirSync('/sys/class/drm')) {
        const device = '/sys/class/drm/' + card + '/device/';
        try {
            if (fs.readFileSync(device + 'vendor', 'utf8').trim() !== '0x1002') continue;
            return Math.round(Number(fs.readFileSync(device + 'mem_info_gtt_used', 'utf8')) / 1048576);
        } catch {}
    }
    return null;
}

function freeHostMb() {
    const line = fs.readFileSync('/proc/meminfo', 'utf8').split('\n').find((row) => row.startsWith('MemAvailable:'));
    return Math.floor(Number(line.split(/\s+/)[1]) / 1024);
}

function guardAmd(rootPid, label) {
    return setInterval(() => {
        const gtt = amdGttUsedMb();
        const free = freeHostMb();
        if (gtt !== null && gtt <= AMD_GTT_LIMIT_MB && free >= AMD_FLOOR_MB) return;
        console.error('gate: ' + label + ' stopped by the AMD memory guard: GTT ' + gtt + ' MB (limit ' + AMD_GTT_LIMIT_MB + '), host available ' + free + ' MB (floor ' + AMD_FLOOR_MB + ')');
        for (const pid of treePids(rootPid)) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {}
        }
    }, AMD_SAMPLE_MS);
}

function discreteGpuEnv(env) {
  if (env.GATE_GPU === 'amd') return { ...env, GPU_CHROME_ICD: AMD_ICD, VK_ICD_FILENAMES: AMD_ICD };
  if (!fs.existsSync(DISCRETE_ICD)) return env;
  return { GPU_CHROME_ICD: DISCRETE_ICD, VK_ICD_FILENAMES: DISCRETE_ICD, ...env };
}

function gpuHasRoom(running) {
    if (running.length === 0) return true;
    const free = freeGpuMb();
    if (free === Infinity) return true;
    return running.every((ticket) => Date.now() - ticket.granted >= GPU_SETTLE_MS) && free >= GPU_FREE_MB;
}

function keepsSlot(name) {
    const holders = liveTickets()
        .filter((ticket) => ticket.granted && !ticket.quick)
        .sort((a, b) => a.granted - b.granted || Number(a.name.split('-')[0]) - Number(b.name.split('-')[0]));
    const rank = holders.findIndex((ticket) => ticket.name === name);
    if (rank < 0) return false;
    const ahead = holders.slice(0, rank);
    if (holders[rank].exclusive) return ahead.length === 0;
    return rank < SLOTS && !ahead.some((ticket) => ticket.exclusive);
}

function endsBeforeRunning(mine, running) {
    return running.some((ticket) => ticket.lastRan - (Date.now() - ticket.granted) / 1000 >= mine.lastRan);
}

function myTurn(name) {
    const tickets = inTurn(liveTickets());
    const mine = tickets.find((ticket) => ticket.name === name);
    if (mine?.quick && !gpuHasRoom(tickets.filter((ticket) => ticket.granted))) return false;
    if (mine?.quick) return tickets.filter((ticket) => ticket.quick && ticket.granted).length < QUICK_SLOTS && hostHasRoom(QUICK_SLOT_MB);
    if (!tickets.every((ticket) => ticket.v === TAKES_TURNS)) return tickets[0]?.name === name && hostHasRoom(Math.max(FIRST_SLOT_MB, mine?.minMb || 0));
    const running = tickets.filter((ticket) => ticket.granted && !ticket.quick);
    const next = tickets.find((ticket) => !ticket.granted && !ticket.quick);
    if (running.length >= SLOTS || !gpuHasRoom(running)) return false;
    if (next?.name !== name) {
        if (next && mine && running.length === 0 && !hostHasRoom(firstSlotNeedMb(next))) return hostHasRoom(firstSlotNeedMb(mine));
        if (!next || running.length === 0 || running.some((ticket) => ticket.exclusive) || !mine || mine.exclusive) return false;
        if (next.exclusive) return mine.lastRan > 0 && mine.lastRan <= SHORT_RUN_S && (!isStarving(next) || endsBeforeRunning(mine, running)) && hostHasRoom(secondSlotNeedMb(mine) + headroomMb(running));
        const headStarving = isStarving(next);
        const runningMb = running.reduce((sum, ticket) => sum + treeRssKb(ticket.pid) / 1024, 0);
        const headNeedsDrain = secondSlotNeedMb(next) + headroomMb(running) > availableMb() + runningMb;
        if (headStarving || headNeedsDrain || hostHasRoom(secondSlotNeedMb(next) + headroomMb(running))) return false;
        return hostHasRoom(secondSlotNeedMb(mine) + headroomMb(running));
    }
    if (running.length === 0) return hostHasRoom(Math.max(next.minMb || 0, Math.min(firstSlotNeedMb(next), LONE_WINDOW_FLOOR_MB)));
    return !next.exclusive && !running.some((ticket) => ticket.exclusive) && hostHasRoom(secondSlotNeedMb(next) + headroomMb(running));
}

function firstSlotNeedMb(ticket) {
    const projectPeak = expectedPeakMb(ticket);
    const first = ticket.learnedMb ? Math.max(LEARN_MIN_SECOND_MB, ticket.learnedMb) : projectPeak ? Math.min(FIRST_SLOT_MB, Math.max(LEARN_MIN_SECOND_MB, projectPeak)) : FIRST_SLOT_MB;
    return Math.max(first, ticket.minMb || 0);
}

function secondSlotNeedMb(ticket) {
    const projectPeak = expectedPeakMb(ticket);
    const second = projectPeak ? Math.max(LEARN_MIN_SECOND_MB, projectPeak) : SECOND_SLOT_MB;
    return Math.max(second, ticket.minMb || 0);
}

async function run(args) {
    const separator = args.indexOf('--');
    if (separator < 1 || separator === args.length - 1) throw new Error('usage: gate-ticket.cjs run <label> -- <command> [args]');
    const label = args[0];
    const command = args.slice(separator + 1);
    const tree = process.env.GATE_TREE || '';
    if (tree && !process.env.GATE_FORCE && historyRows().some((row) => row.label === label && row.tree === tree && row.code === 0)) {
        console.log('CACHED ' + label + ' on ' + tree + ' already passed; GATE_FORCE=1 reruns it');
        process.exit(0);
    }
    const twin = liveTickets().find((other) => other.label === label);
    if (twin && !process.env.GATE_FORCE) {
        console.log('ALREADY QUEUED ' + label + ' as pid ' + twin.pid + '; its result lands where that ticket writes; GATE_FORCE=1 queues another');
        process.exit(0);
    }
    const { name, ticket } = takeTicket(process.pid, label);
    const file = path.join(TICKET_DIR, name);
    process.on('exit', () => fs.rmSync(file, { force: true }));
    const step = masked(command.join(' ')).slice(0, 200);
    let running = null;
    const onSignal = (signal) => {
        console.error('gate: ' + label + ' stopped by ' + signal + ' while its step ran: ' + step);
        if (running) running.kill(signal);
        process.exit(signal === 'SIGINT' ? 130 : 143);
    };
    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('SIGHUP', () => {});
    const held = { ticket };
    keepTicket(file, () => held.ticket);
    let granted = 0;
    while (!granted) {
        while (!myTurn(name)) await sleep(POLL_MS);
        granted = Date.now();
        held.ticket = { ...ticket, ...readJson(file, {}), granted };
        fs.writeFileSync(file, JSON.stringify(held.ticket) + '\n');
        await sleep(GRANT_SETTLE_MS);
        if (!held.ticket.quick && !keepsSlot(name)) {
            const { granted: _, ...waiting } = held.ticket;
            held.ticket = waiting;
            fs.writeFileSync(file, JSON.stringify(held.ticket) + '\n');
            granted = 0;
        }
    }
    fs.writeFileSync(LAST_TURNS, JSON.stringify({ ...readJson(LAST_TURNS, {}), [ownerOf(label)]: granted }) + '\n');
    console.log('GRANTED ' + label + ' ' + name.slice(0, 15));
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: discreteGpuEnv(process.env) });
    running = child;
    const guard = process.env.GATE_GPU === 'amd' ? guardAmd(child.pid, label) : null;
    const peak = { kb: 0 };
    const sampler = setInterval(() => { peak.kb = Math.max(peak.kb, treeRssKb(child.pid)); }, PEAK_SAMPLE_MS);
    const outcome = await new Promise((resolve) => {
        child.on('error', (error) => resolve({ status: 127, signal: null, detail: error.message }));
        child.on('exit', (status, signal) => resolve({ status, signal, detail: null }));
    });
    const code = outcome.status ?? (outcome.signal ? 128 : 1);
    if (outcome.detail) console.error('gate: ' + label + ' failed to start its step (' + outcome.detail + '): ' + step);
    else if (outcome.signal) console.error('gate: ' + label + ' failed: its step was killed by ' + outcome.signal + ': ' + step);
    else if (code !== 0) console.error('gate: ' + label + ' failed with exit ' + code + ': ' + step);
    clearInterval(sampler);
    clearInterval(guard);
    const seconds = (from, to) => Math.round((to - from) / 1000);
    fs.mkdirSync(path.dirname(HISTORY), { recursive: true });
    fs.appendFileSync(HISTORY, JSON.stringify({ label, command: masked(command.join(" ")).slice(0, 300), tree: ticket.tree, waited: seconds(ticket.arrival, granted), ran: seconds(granted, Date.now()), peakMb: Math.round(peak.kb / 1024), code, ended: new Date().toISOString() }) + '\n');
    process.exit(code);
}

function history() {
    if (!fs.existsSync(HISTORY)) return [];
    const perOwner = new Map();
    for (const line of fs.readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean)) {
        const row = JSON.parse(line);
        const total = perOwner.get(ownerOf(row.label)) || { windows: 0, waited: 0, ran: 0, longest: 0, longestLabel: '' };
        total.windows += 1;
        total.waited += row.waited;
        total.ran += row.ran;
        if (row.ran > total.longest) Object.assign(total, { longest: row.ran, longestLabel: row.label });
        perOwner.set(ownerOf(row.label), total);
    }
    return [...perOwner].map(([owner, total]) => owner + ' windows=' + total.windows + ' waited=' + total.waited + 's ran=' + total.ran + 's longest=' + total.longest + 's ' + total.longestLabel);
}

async function main() {
    const [verb, ...rest] = process.argv.slice(2);
    if (verb === 'run') return run(rest);
    if (verb === 'list') return console.log(inTurn(liveTickets()).map((ticket) => ticket.name).join('\n'));
    if (verb === 'history') return console.log(history().join('\n'));
    if (verb === 'where') return console.log(JSON.stringify({ tickets: TICKET_DIR, history: HISTORY }));
    throw new Error('usage: gate-ticket.cjs run <label> -- <command> [args] | list | history | where');
}

main().catch((error) => {
    console.error(error.message);
    process.exit(2);
});
