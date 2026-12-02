#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SLOTS = 2;

async function startsWhileOthersHoldTheSlots(script) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-race-'));
    const tickets = path.join(dir, 'tickets');
    const mark = path.join(dir, 'started');
    const env = { ...process.env, GATE_TICKET_DIR: tickets, GATE_HISTORY: path.join(dir, 'history.jsonl'), GATE_READING_CMD: 'true', GATE_POLL_MS: '50', GATE_GRANT_SETTLE_MS: '1500', GATE_MEMORY_MB: '64000', GATE_SLOTS: String(SLOTS) };
    const child = spawn('node', [script, 'run', 'race-late', '--', 'node', '-e', "require('fs').writeFileSync(process.argv[1], 'x')", mark], { env, stdio: 'ignore' });
    const holders = [];
    const deadline = Date.now() + 10000;
    let injected = false;
    while (!injected && Date.now() < deadline) {
        for (const name of fs.existsSync(tickets) ? fs.readdirSync(tickets) : []) {
            const ticket = JSON.parse(fs.readFileSync(path.join(tickets, name), 'utf8') || '{}');
            if (!ticket.granted) continue;
            for (let index = 0; index < SLOTS; index += 1) {
                const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
                holders.push(holder);
                const earlier = ticket.granted - 1000 + index;
                fs.writeFileSync(path.join(tickets, `00000000000000${index}-${holder.pid}.json`), JSON.stringify({ ...ticket, pid: holder.pid, label: 'race-holder-' + index, arrival: index, granted: earlier }) + '\n');
            }
            injected = true;
        }
        await sleep(10);
    }
    await sleep(2500);
    const started = fs.existsSync(mark);
    for (const holder of holders) holder.kill();
    await sleep(4000);
    const startedAfterRelease = fs.existsSync(mark);
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    return { injected, started, startedAfterRelease };
}

(async () => {
    const current = await startsWhileOthersHoldTheSlots(path.join(__dirname, 'gate-ticket.cjs'));
    const committedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-race-head-'));
    const committed = path.join(committedDir, 'gate-ticket.cjs');
    fs.writeFileSync(committed, execFileSync('git', ['show', '742e302:scripts/gate-ticket.cjs'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }));
    const before = await startsWhileOthersHoldTheSlots(committed);
    fs.rmSync(committedDir, { recursive: true, force: true });
    const checks = [
        ['the race is staged: two earlier grants land while the ticket settles', current.injected],
        [`a ticket that finds ${SLOTS} earlier grants after its own steps back instead of running`, current.started === false],
        ['it runs once those slots are released', current.startedAfterRelease === true],
        ['red check: the gate at 742e302, before the grant confirm, runs it anyway, over the slot count', before.injected && before.started === true],
    ];
    for (const [name, ok] of checks) console.log((ok ? 'PASS ' : 'FAIL ') + name);
    process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
})();
