#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const script = process.env.GATE_SCRIPT || path.join(__dirname, 'gate-ticket.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-keep-'));
const ticketDir = path.join(dir, 'tickets');
const env = { ...process.env, GATE_TICKET_DIR: ticketDir, GATE_HISTORY: path.join(dir, 'history.jsonl'), GATE_POLL_MS: '100', GATE_KEEP_TICKET_MS: '100', GATE_SLOTS: '1' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ticketsOf = (pid) => fs.readdirSync(ticketDir).filter((name) => name.endsWith('-' + pid + '.json'));
const unusedPid = 2147483000;

async function until(condition, ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (condition()) return true;
        await sleep(25);
    }
    return condition();
}

function start(label, extraEnv, holdMs) {
    const child = spawn('node', [script, 'run', label, '--', 'node', '-e', 'setTimeout(() => {}, ' + holdMs + ')'], { env: { ...env, ...extraEnv }, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    return { child, exited };
}

async function deletedTicketComesBack(label, extraEnv, isGranted) {
    const window = start(label, extraEnv, 4000);
    await until(() => ticketsOf(window.child.pid).some((name) => isGranted(fs.readFileSync(path.join(ticketDir, name), 'utf8'))), 3000);
    const [name] = ticketsOf(window.child.pid);
    const before = name ? fs.readFileSync(path.join(ticketDir, name), 'utf8') : '';
    if (name) fs.rmSync(path.join(ticketDir, name));
    const back = await until(() => ticketsOf(window.child.pid).includes(name), 2000);
    const after = back ? fs.readFileSync(path.join(ticketDir, name), 'utf8') : '';
    const stillAlive = window.child.exitCode === null;
    window.child.kill('SIGTERM');
    await window.exited;
    return { name, back, sameContents: Boolean(name) && JSON.parse(before).arrival === JSON.parse(after || '{}').arrival && JSON.parse(before).granted === JSON.parse(after || '{}').granted, stillAlive, removedOnExit: ticketsOf(window.child.pid).length === 0 };
}

function list() {
    return spawnSync('node', [script, 'list'], { env, encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
}

async function main() {
    fs.mkdirSync(ticketDir, { recursive: true });
    const waiting = await deletedTicketComesBack('keep-waiting', { GATE_READING_CMD: 'false' }, () => true);
    const running = await deletedTicketComesBack('keep-running', { GATE_READING_CMD: 'true' }, (text) => Boolean(JSON.parse(text).granted));

    const ownNamespace = fs.readlinkSync('/proc/self/ns/pid');
    const foreignFresh = path.join(ticketDir, '000000000000001-' + unusedPid + '.json');
    const foreignSilent = path.join(ticketDir, '000000000000002-' + (unusedPid + 1) + '.json');
    const localDead = path.join(ticketDir, '000000000000003-' + (unusedPid + 2) + '.json');
    fs.writeFileSync(foreignFresh, JSON.stringify({ pid: unusedPid, label: 'foreign-fresh', v: 2, quick: true, pidNamespace: 'pid:[1]' }) + '\n');
    fs.writeFileSync(foreignSilent, JSON.stringify({ pid: unusedPid + 1, label: 'foreign-silent', v: 2, quick: true, pidNamespace: 'pid:[1]' }) + '\n');
    const longAgo = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(foreignSilent, longAgo, longAgo);
    fs.writeFileSync(localDead, JSON.stringify({ pid: unusedPid + 2, label: 'local-dead', v: 2, quick: true, pidNamespace: ownNamespace }) + '\n');
    const listed = list();

    const checks = [
        ['a waiting run re-creates its deleted ticket under the same name', waiting.back],
        ['the re-created waiting ticket keeps its arrival', waiting.sameContents],
        ['the waiting run was alive throughout', waiting.stillAlive],
        ['a running window re-creates its deleted ticket with its grant', running.back && running.sameContents],
        ['tickets are still removed when their run exits', waiting.removedOnExit && running.removedOnExit],
        ['a ticket from another pid namespace is not pruned for a pid this namespace cannot see', listed.includes(path.basename(foreignFresh))],
        ['a ticket from another pid namespace silent for ten minutes is pruned', !fs.existsSync(foreignSilent)],
        ['a ticket of a dead pid in this namespace is pruned', !fs.existsSync(localDead)],
    ];
    let fail = 0;
    for (const [name, ok] of checks) {
        console.log((ok ? 'ok   ' : 'FAIL ') + name);
        if (!ok) fail = 1;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    process.exitCode = fail;
}

main().catch((error) => {
    console.log('FAIL ' + error.message);
    fs.rmSync(dir, { recursive: true, force: true });
    process.exitCode = 1;
});
