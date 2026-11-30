#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const SCRATCH = process.env.GATE_SCRATCH || path.join(process.env.HYPERAGENT_SCRATCH || path.resolve(__dirname, '..', '..', 'tmp'), 'gate');
const TICKETS = path.join(SCRATCH, 'tickets');

const present = () => new Set(fs.readdirSync(TICKETS).filter((name) => name.endsWith('.json')));
const labelOf = (name) => {
    try {
        return JSON.parse(fs.readFileSync(path.join(TICKETS, name), 'utf8')).label;
    } catch {
        return '';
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
    for (const name of left) console.log('ticket left the gate: ' + (labels.get(name) || name));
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
