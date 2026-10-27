// Seats demo bots at a table so you can try the 3d table alone.
//   node demo/bots.mjs <server> <ROOMCODE> bob carol dave [--play]
// Each bot logs in (demo/setup.mjs users), sits down, loads a deck and
// mulligans to ready. With --play they take simple turns: draw, play a
// land and a spell, attack sometimes, wander their cursor, pass the turn.
import { createRequire } from 'module';
const require = createRequire(new URL('../client/package.json', import.meta.url));
const { io } = require('socket.io-client');

const [server = 'http://localhost:5003', code, ...rest] = process.argv.slice(2);
const play = rest.includes('--play');
const fillArg = rest.find(a => a.startsWith('--fill='));
const fill = fillArg ? parseInt(fillArg.slice(7), 10) : 0;
const names = rest.filter(a => !a.startsWith('--'));
// --fill=N: once the game starts, each bot puts N cards from its library
// onto the battlefield (a busy late-game board, for testing).
if (!code || !names.length) { console.error('usage: node demo/bots.mjs <server> <ROOM> bob carol [--play]'); process.exit(1); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function bot(name, i) {
    const r = await fetch(`${server}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: name, password: 'password123' }) });
    const me = await r.json();
    const cookie = r.headers.get('set-cookie');
    const userId = me.user?.id || me.id || me._id;
    const { decks } = await (await fetch(`${server}/api/decks`, { headers: { Cookie: cookie } })).json();
    const { deck } = await (await fetch(`${server}/api/decks/${decks[i % decks.length]._id}`, { headers: { Cookie: cookie } })).json();
    const s = io(server, { extraHeaders: { Cookie: cookie }, transports: ['websocket'] });
    let state = null;
    let busy = false;
    let filled = false;
    s.on('gameState', (st) => { state = st; tick(); });
    await new Promise(res => s.on('connect', res));
    await new Promise(res => s.emit('joinRoom', { roomCode: code, userId, username: name }, (ack) => { if (ack?.error) console.error(name, ack.error); res(); }));
    s.emit('loadDeck', { deckData: deck }, (ack) => console.log(name, 'deck', ack?.error || 'loaded'));
    console.log(name, 'seated');

    // Cursor wander over the bot's half of the table.
    let t = Math.random() * 10;
    setInterval(() => {
        if (!state) return;
        t += 0.05;
        const idx = state.players.findIndex(p => p.userId === userId);
        const n = state.players.length;
        const th = -idx * (2 * Math.PI / n);
        const rad = 60 + Math.sin(t * 0.7) * 25;
        const ang = th + Math.sin(t) * 0.4;
        s.emit('tableLive', { x: Math.sin(ang) * rad, z: Math.cos(ang) * rad });
    }, 80);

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
        s.emit('drawCards', { count: 1 });
        await sleep(1200);
        const hand = () => state.players.find(p => p.userId === userId).zones.hand;
        const land = hand().find(c => /land/i.test(c.typeLine || ''));
        if (land) { await carry(land, -8 + Math.random() * 16, -14); }
        await sleep(900);
        const spell = hand().find(c => !/land/i.test(c.typeLine || ''));
        if (spell) { await carry(spell, -20 + Math.random() * 40, 6 + Math.random() * 8); }
        await sleep(1500);
        s.emit('nextTurn');
        busy = false;
    }

    // Move a hand card onto the table the way a person would: a visible drag.
    async function carry(card, px, py) {
        const idx = state.players.findIndex(p => p.userId === userId);
        const n = state.players.length;
        const th = -idx * (2 * Math.PI / n);
        const apo = n <= 2 ? 28 : Math.max(28, 90 / (2 * Math.tan(Math.PI / n)));
        const md = apo + 23;
        const toWorld = (x, y) => ({ x: Math.sin(th) * md + Math.cos(th) * x + Math.sin(th) * -y, z: Math.cos(th) * md - Math.sin(th) * x + Math.cos(th) * -y });
        const a = toWorld(0, -32), b = toWorld(px, py);
        for (let k = 0; k <= 12; k++) {
            const f = k / 12;
            s.emit('tableLive', { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, drag: [{ id: null, back: true, x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, r: th }] });
            await sleep(60);
        }
        s.emit('tableLive', { x: b.x, z: b.z, end: true });
        s.emit('moveCard', { instanceId: card.instanceId, fromZone: 'hand', toZone: 'battlefield', targetPlayerId: userId, px, py });
    }
}

names.forEach((n, i) => bot(n, i).catch(e => console.error(n, e)));
