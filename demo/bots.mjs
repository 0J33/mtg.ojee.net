// Seats demo bots at a table so you can try the 3d table alone.
//   node demo/bots.mjs <server> <ROOMCODE> bob carol dave [--play] [--fill=N]
//   node demo/bots.mjs <server> new alice bob carol --play --host [--code-file=PATH]
// Each bot logs in (demo/setup.mjs users), sits down, loads a deck and
// mulligans to ready. With --play they take simple turns: draw, play a land
// and a spell, wander their cursor, pass the turn. --fill=N: once the game
// starts each bot puts N library cards onto the battlefield (a busy board).
//
// "new" makes the first bot create a public table and host it (--host):
// it starts the game once everyone seated has a deck and a person has sat
// down, and answers "!start" / "!restart" in chat. The process exits if the
// table closes or the server goes away, so a supervisor can bring it back.
import { createRequire } from 'module';
import { writeFileSync } from 'fs';
const require = createRequire(new URL('../client/package.json', import.meta.url));
const { io } = require('socket.io-client');

const [server = 'http://localhost:5003', codeArg, ...rest] = process.argv.slice(2);
const play = rest.includes('--play');
const hosting = rest.includes('--host');
const fillArg = rest.find(a => a.startsWith('--fill='));
const fill = fillArg ? parseInt(fillArg.slice(7), 10) : 0;
const codeFile = rest.find(a => a.startsWith('--code-file='))?.slice(12);
const names = rest.filter(a => !a.startsWith('--'));
if (!codeArg || !names.length) { console.error('usage: node demo/bots.mjs <server> <ROOM|new> bob carol [--play] [--host]'); process.exit(1); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const BOT_NAMES = new Set(names);

// Mirrors client/src/tabletop/layout.js (seat ring, mat-local → world).
const MAT_W = 90, MAT_D = 48, GAP = 6, CENTER_MIN = 28;
function seatFrame(idx, n) {
    const apothem = n <= 2 ? CENTER_MIN : Math.max(CENTER_MIN, (MAT_W + GAP) / (2 * Math.tan(Math.PI / n)));
    const md = apothem + MAT_D / 2;
    const th = n === 1 ? 0 : -idx * (2 * Math.PI / n);
    return { th, toWorld: (x, y) => ({ x: Math.sin(th) * md + Math.cos(th) * x - Math.sin(th) * y, z: Math.cos(th) * md - Math.sin(th) * x - Math.cos(th) * y }) };
}

async function login(name) {
    const r = await fetch(`${server}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: name, password: 'password123' }) });
    const me = await r.json();
    if (!me.user) throw new Error(`${name}: ${me.error || 'login failed'}`);
    return { userId: me.user.id, cookie: r.headers.get('set-cookie') };
}

async function bot(name, i, code, { create = false } = {}) {
    const { userId, cookie } = await login(name);
    const { decks } = await (await fetch(`${server}/api/decks`, { headers: { Cookie: cookie } })).json();
    const { deck } = await (await fetch(`${server}/api/decks/${decks[i % decks.length]._id}`, { headers: { Cookie: cookie } })).json();
    const s = io(server, { extraHeaders: { Cookie: cookie }, transports: ['websocket'], reconnection: false });
    let state = null;
    let busy = false;
    let filled = false;
    const isHost = () => state && state.hostId === userId;
    s.on('gameState', (st) => { state = st; tick(); hostTick(); });
    s.on('roomClosed', () => { console.log(name, 'table closed'); process.exit(2); });
    s.on('disconnect', () => { console.log(name, 'disconnected'); process.exit(3); });
    s.on('chatMessage', (m) => { if (hosting && isHost()) onChat(m); });
    await new Promise(res => s.on('connect', res));
    if (create) {
        code = await new Promise(res => s.emit('createRoom', { userId, username: name, settings: { format: 'commander' } }, (ack) => res(ack?.roomCode)));
        if (!code) throw new Error('could not create a table');
        console.log(`table ${code}`);
        if (codeFile) writeFileSync(codeFile, code + '\n');
    } else {
        await new Promise(res => s.emit('joinRoom', { roomCode: code, userId, username: name }, (ack) => { if (ack?.error) console.error(name, ack.error); res(); }));
    }
    s.emit('loadDeck', { deckData: deck }, (ack) => console.log(name, 'deck', ack?.error || 'loaded'));
    console.log(name, 'seated');

    // Cursor wander over the bot's own side of the table.
    let t = Math.random() * 10;
    setInterval(() => {
        if (!state) return;
        t += 0.05;
        const idx = state.players.findIndex(p => p.userId === userId);
        const { toWorld } = seatFrame(idx, state.players.length);
        const w = toWorld(Math.sin(t) * 22, Math.sin(t * 0.7) * 10);
        s.emit('tableLive', w);
    }, 90);

    // ─── hosting ──────────────────────────────────────────────────────
    let greeted = new Set();
    let startTimer = null;
    const say = (text) => s.emit('sendChatMessage', { text });
    function hostTick() {
        if (!hosting || !isHost()) return;
        const people = state.players.filter(p => !BOT_NAMES.has(p.username));
        for (const p of people) {
            if (greeted.has(p.userId)) continue;
            greeted.add(p.userId);
            setTimeout(() => say(`Welcome ${p.username}! Load a deck and I'll start the game. Chat "!start" to start now, "!restart" for a fresh game.`), 1200);
        }
        if (state.started || !people.length) return;
        const ready = state.players.every(p => (p.zones?.libraryCount || 0) > 0 || (p.zones?.commandZone || []).length > 0);
        if (ready && !startTimer) {
            startTimer = setTimeout(() => {
                startTimer = null;
                if (!state.started && state.players.every(p => (p.zones?.libraryCount || 0) > 0)) {
                    say('Everyone has a deck — starting!');
                    s.emit('startGame', () => {});
                }
            }, 4000);
        }
    }
    function onChat(m) {
        const text = String(m?.text || '').trim().toLowerCase();
        if (BOT_NAMES.has(m?.username)) return;
        if (text === '!start' && !state.started) s.emit('startGame', (r) => r?.error && say(r.error));
        if (text === '!restart') s.emit(state.started ? 'restartGame' : 'startGame', (r) => r?.error && say(r.error));
    }

    // ─── playing ──────────────────────────────────────────────────────
    async function tick() {
        if (busy || !state) return;
        const meP = state.players.find(p => p.userId === userId);
        if (!meP) return;
        if (state.mulliganPhase && meP.firstPlayerRoll == null) {
            busy = true; await sleep(800 + Math.random() * 1200);
            s.emit('rollForFirstPlayer', {}); busy = false; return;
        }
        if (fill && !filled && state.started && !state.mulliganPhase) {
            filled = true; busy = true;
            for (let k = 0; k < fill; k++) {
                s.emit('moveCard', { instanceId: '__top', fromZone: 'library', toZone: 'battlefield', targetPlayerId: userId });
                await sleep(40);
            }
            busy = false;
        }
        if (!play || !state.started || state.mulliganPhase) return;
        if (state.players[state.turnIndex]?.userId !== userId) return;
        busy = true;
        await sleep(1500);
        s.emit('untapAll');
        s.emit('drawCards', { count: 1 });
        await sleep(1200);
        const hand = () => state.players.find(p => p.userId === userId).zones.hand;
        const land = hand().find(c => /land/i.test(c.typeLine || ''));
        if (land) { await carry(land, -8 + Math.random() * 16, -15); }
        await sleep(900);
        const spell = hand().find(c => !/land/i.test(c.typeLine || ''));
        if (spell) { await carry(spell, -20 + Math.random() * 40, 5 + Math.random() * 9); }
        await sleep(1500);
        s.emit('nextTurn');
        busy = false;
    }

    // Move a hand card onto the table the way a person would: a visible drag.
    async function carry(card, px, py) {
        const idx = state.players.findIndex(p => p.userId === userId);
        const { th, toWorld } = seatFrame(idx, state.players.length);
        const a = toWorld(0, -MAT_D / 2 - 9), b = toWorld(px, py);
        for (let k = 0; k <= 12; k++) {
            const f = k / 12;
            const x = a.x + (b.x - a.x) * f, z = a.z + (b.z - a.z) * f;
            s.emit('tableLive', { x, z, drag: [{ id: null, back: true, x, z, r: th }] });
            await sleep(60);
        }
        s.emit('tableLive', { x: b.x, z: b.z, end: true });
        s.emit('moveCard', { instanceId: card.instanceId, fromZone: 'hand', toZone: 'battlefield', targetPlayerId: userId, px, py });
    }
    return code;
}

(async () => {
    try {
        if (codeArg === 'new') {
            const code = await bot(names[0], 0, null, { create: true });
            await sleep(500);
            names.slice(1).forEach((n, i) => bot(n, i + 1, code).catch(e => { console.error(n, e.message); process.exit(1); }));
        } else {
            names.forEach((n, i) => bot(n, i, codeArg).catch(e => { console.error(n, e.message); process.exit(1); }));
        }
    } catch (e) { console.error(e.message); process.exit(1); }
})();
