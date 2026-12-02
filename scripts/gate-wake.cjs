#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRATCH = process.env.GATE_SCRATCH || path.join(process.env.HYPERAGENT_SCRATCH || path.resolve(__dirname, '..', '..', 'tmp'), 'gate');
const TICKETS = process.env.GATE_TICKET_DIR || path.join(SCRATCH, 'tickets-' + require('node:os').hostname());

const present = () => new Set(fs.readdirSync(TICKETS).filter((name) => name.endsWith('.json')));
const labelOf = (name) => {
    try {
        return JSON.parse(fs.readFileSync(path.join(TICKETS, name), 'utf8')).label;
    } catch {
        return '';
    }
};

const ownerIsWorking = (label) => {
    const owner = label.split('-')[0];
    try {
        const state = execFileSync(process.execPath, [path.join(__dirname, 'cycle.cjs')], { encoding: 'utf8', timeout: 60000 });
        return state.split('\n').some((line) => line.startsWith(owner + ' running') || line.startsWith(owner + ' IDLE'));
    } catch {
        return false;
    }
};

const labels = new Map([...present()].map((name) => [name, labelOf(name)]));
let watcher = null;
let poll = null;
const check = () => {
    const now = present();
    for (const name of now) if (!labels.has(name)) labels.set(name, labelOf(name));
    const left = [...labels.keys()].filter((name) => !now.has(name));
    if (left.length === 0) return;
    const waiting = left.map((name) => labels.get(name) || name).filter((label) => !ownerIsWorking(label));
    for (const name of left) labels.delete(name);
    if (waiting.length === 0) return;
    for (const label of waiting) console.log('ticket left the gate: ' + label);
    if (watcher) watcher.close();
    if (poll) clearInterval(poll);
    process.exit(0);
};
try {
    watcher = fs.watch(TICKETS, check);
    watcher.on('error', () => { watcher = null; poll = poll || setInterval(check, 2000); });
} catch {
    poll = setInterval(check, 2000);
}
