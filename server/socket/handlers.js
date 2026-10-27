const {
    createRoom, getRoom, deleteRoom, getPlayerInRoom, getSpectatorInRoom,
    createCardInstance, createPlayerState, addAction,
    shuffleArray, getRoomStateForPlayer, activeRooms,
    pushUndo, popUndo, restoreSnapshot, appendChatMessage, INFINITE,
} = require('./gameState');
const lobby = require('./lobby');
const { clampPos, ensurePlacements, sanitizeMat, inBattlefield } = require('./tableLayout');

// Returns true if `p` is eliminated (dead). Mirrors the client's logic:
// zero/negative life, 21+ commander damage from any source, 10+ poison,
// or explicitly conceded.
function isPlayerEliminated(p) {
    if (!p) return false;
    if (p.conceded) return true;
    if (typeof p.life === 'number' && p.life <= 0) return true;
    if ((p.infect || 0) >= 10) return true;
    const dmg = p.commanderDamageFrom || {};
    for (const k of Object.keys(dmg)) {
        if ((dmg[k] || 0) >= 21) return true;
    }
    return false;
}

// End-of-turn cleanup. Wipes damage marked on creatures (for everyone, not
// just the ending player — that's how MTG works), reverts "until end of turn"
// control changes, and clears combat markers. Called from nextTurn.
function endOfTurnCleanup(room, endingPlayer, io) {
    if (!endingPlayer) return;
    // 1) Damage clears at end of turn for ALL creatures, and any counters
    //    marked as "until end of turn" are removed from every permanent.
    for (const p of room.players) {
        for (const card of (p.zones.battlefield || [])) {
            if (typeof card.damage === 'number' && card.damage > 0) card.damage = 0;
            if (card.attackingPlayerId) card.attackingPlayerId = null;
            // Clear any end-of-turn counters. Stored on card.endOfTurnCounters
            // as a Set-like {counterName: true}; when present, the counter
            // value is also removed from card.counters.
            if (card.endOfTurnCounters && Object.keys(card.endOfTurnCounters).length > 0) {
                for (const counterName of Object.keys(card.endOfTurnCounters)) {
                    if (card.counters) delete card.counters[counterName];
                }
                card.endOfTurnCounters = {};
            }
        }
    }
    // 2) Return any cards under temp control to their original owner. We
    //    iterate the snapshot first because we mutate the source array.
    for (const p of room.players) {
        const stays = [];
        const moves = [];
        for (const card of (p.zones.battlefield || [])) {
            if (card.controllerOriginal && card.controllerOriginal !== p.userId) {
                moves.push(card);
            } else {
                stays.push(card);
            }
        }
        p.zones.battlefield = stays;
        for (const card of moves) {
            const original = room.players.find(pp => pp.userId === card.controllerOriginal);
            if (original) {
                card.controllerOriginal = null;
                original.zones.battlefield.push(card);
            } else {
                // Original owner is gone — leave it where it is, drop the flag.
                card.controllerOriginal = null;
                p.zones.battlefield.push(card);
            }
        }
    }
    // 3) Hand-size enforcement nudge for ending player (default-on; an
    //    explicit `false` opts out via the player menu toggle).
    if (endingPlayer.handSizeEnforce !== false && endingPlayer.zones?.hand && room.settings?.handSizeLimit > 0) {
        const over = endingPlayer.zones.hand.length - room.settings.handSizeLimit;
        if (over > 0 && endingPlayer.socketId && io) {
            io.to(endingPlayer.socketId).emit('notification', {
                type: 'hand-size',
                message: `Discard ${over} card(s) — hand-size limit ${room.settings.handSizeLimit}`,
            });
        }
    }
}

// Decrement suspend counters at the start of an incoming player's turn.
// When a card on the battlefield (or exile, where suspended cards live) hits
// 0 suspend counters, we just leave it for the player to handle — the action
// log entry tells them it's ready.
function tickSuspendCounters(room, incomingPlayer) {
    if (!incomingPlayer) return [];
    const ready = [];
    for (const zoneName of ['exile', 'battlefield', 'hand']) {
        for (const card of (incomingPlayer.zones[zoneName] || [])) {
            if (typeof card.suspendCounters === 'number' && card.suspendCounters > 0) {
                card.suspendCounters--;
                if (card.suspendCounters === 0) {
                    ready.push({ name: card.name, instanceId: card.instanceId });
                }
            }
        }
    }
    return ready;
}

// Highest zIndex on any battlefield, so a dropped card lands on top.
function topZIndex(room) {
    let m = 0;
    for (const p of room.players) for (const c of p.zones.battlefield || []) m = Math.max(m, c.zIndex || 0);
    return m;
}

// Turn clock. Turns are credited in whole seconds and the leftover
// fraction carries into the next turn (turnStartedAt moves forward by the
// credit, not to "now"). So the game clock always equals the sum of every
// player's turn time plus the current turn, to the second, on every screen.
function settleTurnClock(room) {
    const now = Date.now();
    const current = room.players[room.turnIndex];
    if (!room.cumulativeTurnTime) room.cumulativeTurnTime = {};
    if (current && room.turnStartedAt && room.gameStartedAt) {
        const credit = Math.max(0, Math.floor((now - room.turnStartedAt) / 1000) * 1000);
        room.cumulativeTurnTime[current.userId] = (room.cumulativeTurnTime[current.userId] || 0) + credit;
        room.turnStartedAt += credit;
    } else {
        room.turnStartedAt = now;
    }
}

// Clamp a user-supplied value to a sane range. Supports the "∞" sentinel so
// combo players can express an effectively-infinite resource without triggering
// JSON serialization issues. Negative values are allowed because life totals
// can go negative before being recognized as dead.
function clampGameValue(v, { allowNegative = true } = {}) {
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === '∞' || s === 'inf' || s === 'infinity' || s === 'infinite') return INFINITE;
        const parsed = parseInt(s, 10);
        if (!isNaN(parsed)) v = parsed;
        else return 0;
    }
    if (typeof v !== 'number' || !isFinite(v)) return 0;
    v = Math.round(v);
    if (v > INFINITE) v = INFINITE;
    if (!allowNegative && v < 0) v = 0;
    if (v < -INFINITE) v = -INFINITE;
    return v;
}
const { v4: uuidv4 } = require('uuid');
const GameRoom = require('../models/GameRoom');

// Events that mutate room state and should be snapshotted for undo
const SNAPSHOT_EVENTS = new Set([
    'moveCard', 'tapCard', 'bulkTap', 'bulkMove', 'flipCard', 'toggleFaceDown',
    'shuffleLibrary', 'mill', 'drawCards', 'reorderTopCards', 'scryToBottom',
    'setLife', 'adjustLife', 'setPlayerCounter', 'removePlayerCounter',
    'setCardCounter', 'removeCardCounter', 'clearCardCounters',
    'setCommanderDamage', 'incrementCommanderDeaths', 'setCommanderDeaths',
    'setInfect', 'setDesignation', 'createToken', 'createCustomCard',
    'setTeam', 'setTeamLife', 'nextTurn', 'setTurnIndex',
    'untapAll', 'tapAll', 'mulligan', 'putBackFromHand',
    'setBackground', 'tutorCard', 'tutorCardWithOptions', 'setBfRow', 'loadDeck', 'startGame', 'restartGame',
    'addCardNote', 'removeCardNote', 'clearCardNotes', 'kickPlayer',
    'batchToLibrary', 'peekResolve',
    // Big-batch additions:
    'addMana', 'clearManaPool', 'tapForMana',
    'setCardField', 'cloneCard', 'foretellCard', 'castFromZone',
    'proliferate', 'queueExtraTurn', 'removeExtraTurn',
    'stackPush', 'stackPop', 'stackClear',
    'addEmblem', 'removeEmblem',
    'updateRoomSettings', 'concede',
    'mulliganBottom', 'takeControl',
    'setHandSizeEnforce', 'setSharedTeamLife',
    'createPile', 'deletePile', 'renamePile', 'shufflePile', 'setPilePrivate',
    'placeCards', 'setMat', 'placePile',
]);

// Auto-save interval
const SAVE_INTERVAL = 30000; // 30 seconds
const saveTimers = new Map();

function startAutoSave(roomCode) {
    if (saveTimers.has(roomCode)) return;
    const timer = setInterval(async () => {
        const room = getRoom(roomCode);
        if (!room) { clearInterval(timer); saveTimers.delete(roomCode); return; }
        try {
            await GameRoom.findOneAndUpdate({ roomCode }, room, { upsert: true });
        } catch (err) {
            console.error(`Auto-save failed for ${roomCode}:`, err.message);
        }
    }, SAVE_INTERVAL);
    saveTimers.set(roomCode, timer);
}

function stopAutoSave(roomCode) {
    const timer = saveTimers.get(roomCode);
    if (timer) { clearInterval(timer); saveTimers.delete(roomCode); }
}

// Check whether the game has a winner. Two cases:
//   1. Solo victory — exactly one non-eliminated player remains.
//   2. Team victory — every non-eliminated player belongs to the same team
//      AND that team has at least one player (and there's at least one
//      eliminated player on a different team, so the game is actually over).
// Tracked via room.winnerUserId so we don't spam the notification on every
// state broadcast after the game ends.
function checkVictory(io, room) {
    if (!room.started) return;
    if (room.winnerUserId) return; // already declared
    const alive = room.players.filter(p => !isPlayerEliminated(p));
    if (alive.length === 0) return;
    if (alive.length === 1 && room.players.length > 1) {
        const winner = alive[0];
        room.winnerUserId = winner.userId;
        addAndBroadcastAction(io, room, winner.userId, 'victory', { player: winner.username });
        broadcastToRoom(io, room, 'victory', {
            userId: winner.userId,
            username: winner.username,
            ts: Date.now(),
        });
        return;
    }
    // Team victory: all alive players share a team AND at least one player
    // total has been eliminated.
    const aliveTeams = new Set(alive.map(p => p.teamId).filter(Boolean));
    const eliminatedCount = room.players.length - alive.length;
    if (aliveTeams.size === 1 && alive.every(p => p.teamId) && eliminatedCount > 0) {
        const teamId = [...aliveTeams][0];
        const teamMeta = (room.teams || []).find(t => t.teamId === teamId);
        const teamName = teamMeta?.name || teamId;
        const teamLabel = `Team ${teamName}`;
        room.winnerUserId = `team:${teamId}`;
        addAndBroadcastAction(io, room, alive[0].userId, 'victory', { player: teamLabel });
        broadcastToRoom(io, room, 'victory', {
            userId: `team:${teamId}`,
            username: teamLabel,
            ts: Date.now(),
        });
    }
}

// ─── DEBOUNCED BROADCAST ────────────────────────────────────────────
// Instead of sending a full gameState on every single mutation, we debounce
// into one broadcast per BROADCAST_DEBOUNCE_MS. Rapid-fire events (e.g. 10
// cards moving in quick succession) collapse into a single large payload
// instead of 10 separate ones. The full-state broadcast also strips
// actionHistory + chat (see below) to reduce payload size — those are sent
// append-only via dedicated events.
const BROADCAST_DEBOUNCE_MS = 80;
const pendingBroadcasts = new Map(); // roomCode → timer

function broadcastRoomState(io, room) {
    const code = room.roomCode;
    // If there's already a pending broadcast for this room, skip — the
    // timer will fire and send the latest state.
    if (pendingBroadcasts.has(code)) return;
    const timer = setTimeout(() => {
        pendingBroadcasts.delete(code);
        broadcastRoomStateImmediate(io, room);
    }, BROADCAST_DEBOUNCE_MS);
    pendingBroadcasts.set(code, timer);
}

// Force an immediate broadcast (used for initial join, reconnect, etc).
function broadcastRoomStateImmediate(io, room) {
    // Cancel any pending debounce for this room so we don't double-send.
    const pending = pendingBroadcasts.get(room.roomCode);
    if (pending) { clearTimeout(pending); pendingBroadcasts.delete(room.roomCode); }
    // Every battlefield card needs a table position before anyone draws it.
    ensurePlacements(room);
    // Any change to a table (seats, decks, turns) refreshes the home screens' list.
    lobby.markPresence(room);
    lobby.lobbyChanged(io);

    for (const player of room.players) {
        if (player.socketId) {
            const state = getRoomStateForPlayer(room, player.userId);
            // Trim: strip actionHistory + chat from regular broadcasts.
            // They're sent append-only (actionEntry / chatMessage events).
            // The FULL history is only sent on initial join.
            state.actionHistory = [];
            state.chat = [];
            io.to(player.socketId).emit('gameState', state);
        }
    }
    for (const spec of (room.spectators || [])) {
        if (spec.socketId) {
            const state = getRoomStateForPlayer(room, spec.userId, {
                isSpectator: true,
                spectatorPerspectiveOf: spec.perspectiveOf || null,
            });
            state.actionHistory = [];
            state.chat = [];
            io.to(spec.socketId).emit('gameState', state);
        }
    }
    checkVictory(io, room);
}

// Send a full state INCLUDING actionHistory + chat. Used only on initial
// join / reconnect so the client gets the complete picture once.
function broadcastFullStateToSocket(io, room, socketId, userId, opts = {}) {
    io.to(socketId).emit('gameState', getRoomStateForPlayer(room, userId, opts));
}

// Wrapper around addAction that also broadcasts the entry to all clients
// as an append-only event so they don't need the full actionHistory array
// in every gameState payload.
function addAndBroadcastAction(io, room, playerId, type, data) {
    const action = addAction(room, playerId, type, data);
    broadcastToRoom(io, room, 'actionEntry', action);
    return action;
}

function broadcastToRoom(io, room, event, data, excludeSocketId = null) {
    for (const player of room.players) {
        if (player.socketId && player.socketId !== excludeSocketId) {
            io.to(player.socketId).emit(event, data);
        }
    }
    for (const spec of (room.spectators || [])) {
        if (spec.socketId && spec.socketId !== excludeSocketId) {
            io.to(spec.socketId).emit(event, data);
        }
    }
}

// Generate a single-elimination bracket from a list of player objects.
// Returns { rounds: [[match, match, ...], ...], currentRound: 0 }
// Each match: { id, player1: {userId,username}, player2: {userId,username}|null (bye), winner: null, status: 'pending'|'active'|'done' }
function generateBracket(players) {
    // Shuffle players for random seeding
    const shuffled = [...players].sort(() => Math.random() - 0.5);
    // Pad to next power of 2 with byes
    let size = 1;
    while (size < shuffled.length) size *= 2;

    const entries = shuffled.map(p => ({ userId: p.userId, username: p.username }));
    while (entries.length < size) entries.push(null); // bye slots

    // Build first round matches
    const firstRound = [];
    for (let i = 0; i < entries.length; i += 2) {
        firstRound.push({
            id: `r0-m${i / 2}`,
            player1: entries[i],
            player2: entries[i + 1],
            winner: null,
            status: 'pending',
        });
    }

    // Auto-advance byes
    for (const m of firstRound) {
        if (!m.player2) {
            m.winner = m.player1.userId;
            m.status = 'done';
        } else if (!m.player1) {
            m.winner = m.player2.userId;
            m.status = 'done';
        }
    }

    // Build empty rounds for the rest of the bracket
    const totalRounds = Math.log2(size);
    const rounds = [firstRound];
    for (let r = 1; r < totalRounds; r++) {
        const prevRound = rounds[r - 1];
        const round = [];
        for (let i = 0; i < prevRound.length; i += 2) {
            round.push({
                id: `r${r}-m${i / 2}`,
                player1: null,
                player2: null,
                winner: null,
                status: 'pending',
            });
        }
        rounds.push(round);
    }

    // Propagate bye winners into round 2
    advanceBracket(rounds);

    return { rounds, currentRound: 0, champion: null };
}

// Advance winners into the next round's slots. Called after a match result.
function advanceBracket(rounds) {
    for (let r = 0; r < rounds.length - 1; r++) {
        for (let m = 0; m < rounds[r].length; m += 2) {
            const m1 = rounds[r][m];
            const m2 = rounds[r][m + 1];
            const nextMatch = rounds[r + 1][Math.floor(m / 2)];
            if (!nextMatch) continue;
            // Slot winner of match m into player1
            if (m1?.winner && !nextMatch.player1) {
                const w = m1.player1?.userId === m1.winner ? m1.player1 : m1.player2;
                nextMatch.player1 = w;
            }
            // Slot winner of match m+1 into player2
            if (m2?.winner && !nextMatch.player2) {
                const w = m2.player1?.userId === m2.winner ? m2.player1 : m2.player2;
                nextMatch.player2 = w;
            }
            // Auto-advance if only one player (bye propagation)
            if (nextMatch.player1 && !nextMatch.player2 && nextMatch.status === 'pending') {
                // Only auto-advance if the feeding match is truly a bye (no opponent)
                if (m2 && !m2.player1 && !m2.player2) {
                    nextMatch.winner = nextMatch.player1.userId;
                    nextMatch.status = 'done';
                }
            }
            if (nextMatch.player2 && !nextMatch.player1 && nextMatch.status === 'pending') {
                if (m1 && !m1.player1 && !m1.player2) {
                    nextMatch.winner = nextMatch.player2.userId;
                    nextMatch.status = 'done';
                }
            }
        }
    }
}

// Find the current active round (first round with pending/active matches)
function findCurrentRound(rounds) {
    for (let r = 0; r < rounds.length; r++) {
        if (rounds[r].some(m => m.status !== 'done')) return r;
    }
    return rounds.length - 1;
}

// Load submitted draft/sealed decks into player zones. Called when all players
// have submitted their decks. Each player's main goes to library, sideboard
// goes to sideboard zone, basic lands are created as card instances.
function loadDraftDecks(room) {
    const ds = room.draftState;
    if (!ds?.decks) return;
    for (const p of room.players) {
        const deck = ds.decks[p.userId];
        if (!deck) continue;
        // Reset zones
        p.zones = {
            hand: [], library: [], battlefield: [], graveyard: [],
            exile: [], commandZone: [],
            sideboard: [], companions: [], foretell: [], emblems: [],
        };
        p.life = room.settings.startingLife;
        p.counters = {};
        p.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
        p.commanderDamageFrom = {};
        // Main → library
        for (const card of (deck.main || [])) {
            p.zones.library.push(createCardInstance(card));
        }
        // Sideboard → sideboard
        for (const card of (deck.sideboard || [])) {
            p.zones.sideboard.push(createCardInstance(card));
        }
        // Shuffle library
        shuffleArray(p.zones.library);
    }
    // Clear draft state (keep phase=complete so client knows draft is over)
    ds.pools = null;
    ds.allPacks = null;
    ds.currentPacks = null;
}

// Events a spectator is allowed to emit. Everything else is dropped server-side
// with an error callback (if the packet carries one) so a client can't escalate
// out of spectator mode by spoofing events.
const SPECTATOR_ALLOWED_EVENTS = new Set([
    'joinRoom', 'joinRoomAsSpectator', 'leaveRoom',
    'sendChatMessage',
    // Cursor sharing is purely visual / ephemeral, so spectators can take part
    // (they point at things while they chat). It's not in the mutation set.
    'cursorMove', 'tableLive',
    // Spectator-specific features that don't mutate game state.
    'setSpectatorPerspective',
    'requestState',
    'lobby:subscribe', 'lobby:unsubscribe',
    'disconnect', 'disconnecting',
]);

// A table nobody has been at for an hour is closed: removed from memory and
// from Mongo, and anyone still attached is sent home. Their clients forget it
// as a rejoin target when the rejoin fails.
const IDLE_SWEEP_MS = Number(process.env.ROOM_IDLE_SWEEP_MS) || 5 * 60 * 1000;

function closeRoom(io, room, reason) {
    const code = room.roomCode;
    io.to(code).emit('roomClosed', { roomCode: code, reason });
    io.in(code).socketsLeave(code);
    stopAutoSave(code);
    if (room._turnTimeoutId) clearTimeout(room._turnTimeoutId);
    if (room.voteKick?.timerId) clearTimeout(room.voteKick.timerId);
    const pending = pendingBroadcasts.get(code);
    if (pending) { clearTimeout(pending); pendingBroadcasts.delete(code); }
    deleteRoom(code);
    GameRoom.deleteOne({ roomCode: code }).catch(() => {});
    console.log(`[lobby] closed ${code}: ${reason}`);
    lobby.lobbyChanged(io);
}

module.exports = function registerSocketHandlers(io) {
    setInterval(() => {
        for (const room of lobby.idleRooms()) closeRoom(io, room, 'Nobody was at this table for an hour.');
    }, IDLE_SWEEP_MS).unref();

    io.on('connection', (socket) => {
        console.log(`[socket] connected: ${socket.id}`);
        let currentRoom = null;
        let currentUserId = null;
        // True when this socket joined as a spectator (not a seated player).
        let isSpectator = false;

        // Socket-level guard + auto-snapshot. Runs before every incoming event.
        socket.use((packet, next) => {
            const eventName = packet[0];
            // Block mutating events from spectators. The check runs before
            // SNAPSHOT_EVENTS so we don't push bogus undo entries.
            if (isSpectator && !SPECTATOR_ALLOWED_EVENTS.has(eventName)) {
                const maybeCallback = packet[packet.length - 1];
                if (typeof maybeCallback === 'function') {
                    maybeCallback({ error: 'Spectators cannot perform game actions' });
                }
                return; // swallow the event
            }
            if (currentRoom && SNAPSHOT_EVENTS.has(eventName)) {
                const room = getRoom(currentRoom);
                if (room) pushUndo(room);
            }
            next();
        });

        // ─── LOBBY LIST ─────────────────────────────────────────────────
        // The home screen subscribes while it's showing and gets 'lobby:rooms'
        // on every change to any table (see lobby.js).
        socket.on('lobby:subscribe', ({ userId } = {}) => lobby.subscribe(socket, userId));
        socket.on('lobby:unsubscribe', () => lobby.unsubscribe(socket));

        // ─── ROOM MANAGEMENT ────────────────────────────────────────────
        socket.on('createRoom', ({ userId, username, settings }, callback) => {
            console.log(`[socket] createRoom from ${socket.id} user=${userId} username=${username}`);
            try {
                currentUserId = userId;
                const room = createRoom(userId, username, settings);
                currentRoom = room.roomCode;
                room.players[0].socketId = socket.id;
                socket.join(room.roomCode);
                startAutoSave(room.roomCode);
                lobby.lobbyChanged(io);
                // Emit gameState so client transitions to GameBoard
                socket.emit('gameState', getRoomStateForPlayer(room, userId));
                const response = { success: true, roomCode: room.roomCode };
                console.log(`[socket] createRoom success: ${room.roomCode}`);
                if (typeof callback === 'function') callback(response);
            } catch (err) {
                console.error(`[socket] createRoom error:`, err);
                if (typeof callback === 'function') callback({ error: err.message });
            }
        });

        socket.on('joinRoom', ({ roomCode, userId, username }, callback) => {
            const room = getRoom(roomCode);
            if (!room) return callback({ error: 'Room not found' });
            // If this user was previously spectating this room, drop the spectator
            // entry before seating them as a player so they don't get duplicate
            // gameState broadcasts.
            const existingSpec = getSpectatorInRoom(room, userId);
            if (existingSpec) {
                room.spectators = room.spectators.filter(s => s.userId !== userId);
            }
            // Block joining as a player if room is full — spectators can still join.
            const existingPlayer = getPlayerInRoom(room, userId);
            if (!existingPlayer && room.players.length >= room.settings.maxPlayers) {
                return callback({ error: 'Room is full' });
            }

            currentUserId = userId;
            currentRoom = roomCode;
            isSpectator = false;

            // Check if reconnecting
            let player = existingPlayer;
            if (player) {
                player.socketId = socket.id;
                player.username = username;
            } else {
                player = createPlayerState(userId, username);
                player.socketId = socket.id;
                player.life = room.settings.startingLife;
                room.players.push(player);
            }

            socket.join(roomCode);
            broadcastRoomState(io, room);
            callback({ success: true, state: getRoomStateForPlayer(room, userId) });

            // Restore draft/sealed state on reconnect
            const ds = room.draftState;
            if (ds) {
                if (ds.mode === 'draft' && ds.phase === 'picking' && ds.currentPacks?.[userId]) {
                    socket.emit('draft:pack', {
                        pack: ds.currentPacks[userId],
                        round: ds.round,
                        pickNumber: ds.pickNumber,
                        totalRounds: ds.totalRounds,
                        isNewPack: false,
                        setCode: ds.setCode,
                    });
                    if (ds.picks?.[userId]?.length > 0) {
                        socket.emit('draft:picked', { card: null, picks: ds.picks[userId] });
                    }
                } else if (ds.phase === 'building') {
                    const pool = ds.mode === 'draft' ? ds.picks?.[userId] : ds.pools?.[userId];
                    if (pool) socket.emit('sealed:pool', { pool });
                }
            }
        });

        socket.on('joinRoomAsSpectator', ({ roomCode, userId, username }, callback) => {
            const room = getRoom(roomCode);
            if (!room) return callback?.({ error: 'Room not found' });

            // If this user is already a seated player, deny — they should just
            // rejoin normally. Spectating a room you're playing in makes no sense.
            if (getPlayerInRoom(room, userId)) {
                return callback?.({ error: 'You are already a player in this room. Rejoin normally.' });
            }

            currentUserId = userId;
            currentRoom = roomCode;
            isSpectator = true;

            // Reconnect path: if they were already spectating, just refresh socketId.
            let spec = getSpectatorInRoom(room, userId);
            if (spec) {
                spec.socketId = socket.id;
                spec.username = username;
            } else {
                spec = { userId, username, socketId: socket.id };
                if (!room.spectators) room.spectators = [];
                room.spectators.push(spec);
            }

            socket.join(roomCode);
            broadcastRoomState(io, room);
            callback?.({ success: true, state: getRoomStateForPlayer(room, userId, { isSpectator: true }) });
        });

        // Live cursor sharing — rebroadcast a normalized (0..1) cursor
        // position to everyone else in the room. Not persisted, not snapshotted,
        // not saved to Mongo. The sender's client throttles emits; we just
        // fan-out. Each packet carries the drawer's aspectRatio so receivers
        // can letterbox it the same way drawings do, plus an optional color
        // when the sender is actively using the pen tool.
        socket.on('cursorMove', ({ x, y, aspectRatio, color }) => {
            const room = getRoom(currentRoom);
            if (!room) return;
            // Cheap sanity clamp — a malicious client can't spam us with NaN.
            if (typeof x !== 'number' || typeof y !== 'number' || !isFinite(x) || !isFinite(y)) return;
            const nx = Math.max(0, Math.min(1, x));
            const ny = Math.max(0, Math.min(1, y));
            let ar = typeof aspectRatio === 'number' && isFinite(aspectRatio) ? aspectRatio : undefined;
            if (ar !== undefined) ar = Math.max(0.1, Math.min(10, ar));
            // Only accept a short hex-ish color string; anything fancier is
            // dropped. Prevents a bad client from sending CSS injection.
            let col;
            if (typeof color === 'string' && /^#?[0-9a-fA-F]{3,8}$/.test(color)) {
                col = color.startsWith('#') ? color : '#' + color;
            }
            // Look up username from player or spectator record — cursors should
            // show whoever it was from, not just a socket id.
            const player = getPlayerInRoom(room, currentUserId);
            const spec = getSpectatorInRoom(room, currentUserId);
            const sender = player || spec;
            const username = sender?.username || 'Someone';
            broadcastToRoom(io, room, 'cursorMove', {
                userId: currentUserId,
                username,
                isSpectator: !player,
                x: nx,
                y: ny,
                aspectRatio: ar,
                color: col,
                ts: Date.now(),
            }, socket.id);
        });

        socket.on('sendChatMessage', ({ text, toUserId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const trimmed = (text || '').toString().trim().slice(0, 500);
            if (!trimmed) return callback?.({ error: 'Empty message' });

            // Look up the sender's username — from player record if seated, else
            // the spectator record. currentUserId is set at join time.
            const player = getPlayerInRoom(room, currentUserId);
            const spec = getSpectatorInRoom(room, currentUserId);
            const sender = player || spec;
            if (!sender) return callback?.({ error: 'Not in room' });

            // DM mode: toUserId set means whisper to a specific player. Stored
            // in room.chat with toUserId so getRoomStateForPlayer can filter.
            // Delivery: send only to sender + recipient (player or spec).
            if (toUserId) {
                const recipientPlayer = getPlayerInRoom(room, toUserId);
                const recipientSpec = getSpectatorInRoom(room, toUserId);
                if (!recipientPlayer && !recipientSpec) return callback?.({ error: 'Recipient not in room' });
                const msg = appendChatMessage(room, {
                    userId: currentUserId,
                    username: sender.username,
                    text: trimmed,
                    isSpectator: !player,
                });
                msg.toUserId = toUserId;
                msg.toUsername = (recipientPlayer || recipientSpec).username;
                // Re-stamp the stored message with the toUserId so reload is consistent
                const stored = room.chat[room.chat.length - 1];
                if (stored) { stored.toUserId = toUserId; stored.toUsername = msg.toUsername; }
                // Send to sender + recipient only
                if (sender.socketId) io.to(sender.socketId).emit('chatMessage', msg);
                if (recipientPlayer?.socketId && recipientPlayer.socketId !== sender.socketId) io.to(recipientPlayer.socketId).emit('chatMessage', msg);
                if (recipientSpec?.socketId && recipientSpec.socketId !== sender.socketId) io.to(recipientSpec.socketId).emit('chatMessage', msg);
                return callback?.({ success: true });
            }

            const msg = appendChatMessage(room, {
                userId: currentUserId,
                username: sender.username,
                text: trimmed,
                isSpectator: !player,
            });
            // Broadcast just the new message so clients can append without
            // re-rendering the whole board. gameState still carries full history
            // for late joiners / reconnects.
            broadcastToRoom(io, room, 'chatMessage', msg);
            callback?.({ success: true });
        });

        socket.on('kickPlayer', ({ targetPlayerId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.hostId !== currentUserId) return callback?.({ error: 'Only the host can kick players' });
            if (targetPlayerId === room.hostId) return callback?.({ error: 'Cannot kick the host' });

            const idx = room.players.findIndex(p => p.userId === targetPlayerId);
            if (idx === -1) return callback?.({ error: 'Player not found' });

            const kicked = room.players[idx];
            if (kicked.socketId) {
                io.to(kicked.socketId).emit('kicked', { roomCode: currentRoom });
                const kickedSocket = io.sockets.sockets.get(kicked.socketId);
                if (kickedSocket) kickedSocket.leave(currentRoom);
            }
            room.players.splice(idx, 1);
            addAndBroadcastAction(io, room, currentUserId, 'kickPlayer', { kicked: kicked.username });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('kickSpectator', ({ targetUserId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.hostId !== currentUserId) return callback?.({ error: 'Only host can kick' });
            const spec = getSpectatorInRoom(room, targetUserId);
            if (!spec) return callback?.({ error: 'Spectator not found' });
            if (spec.socketId) {
                io.to(spec.socketId).emit('kicked', { roomCode: currentRoom });
                const s = io.sockets.sockets.get(spec.socketId);
                if (s) s.leave(currentRoom);
            }
            room.spectators = (room.spectators || []).filter(s => s.userId !== targetUserId);
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('leaveRoom', (callback) => {
            if (!currentRoom) return callback?.({ error: 'Not in a room' });
            const room = getRoom(currentRoom);
            if (room) {
                if (isSpectator) {
                    // Spectators just get removed outright — no persistence required.
                    room.spectators = (room.spectators || []).filter(s => s.userId !== currentUserId);
                } else {
                    const player = getPlayerInRoom(room, currentUserId);
                    if (player) player.socketId = null;
                }
                // the idle-close clock starts from the last person leaving
                room.lastOnlineAt = Date.now();
                broadcastRoomState(io, room);
                if (room.players.every(p => !p.socketId)) {
                    stopAutoSave(currentRoom);
                }
            }
            socket.leave(currentRoom);
            currentRoom = null;
            isSpectator = false;
            callback?.({ success: true });
        });

        // ─── DECK LOADING ───────────────────────────────────────────────
        socket.on('loadDeck', ({ deckData }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            // Clear existing zones (including the new ones)
            player.zones = {
                hand: [], library: [], battlefield: [], graveyard: [],
                exile: [], commandZone: [],
                sideboard: [], companions: [], foretell: [], emblems: [],
            };
            player.commanderDeaths = 0;
            player.commanderTax = 0;
            player.commanderDamageFrom = {};
            player.life = room.settings.startingLife;
            player.counters = {};
            player.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };

            // Load commanders into command zone
            for (const card of (deckData.commanders || [])) {
                for (let i = 0; i < (card.quantity || 1); i++) {
                    player.zones.commandZone.push(createCardInstance(card));
                }
            }

            // Load mainboard into library
            for (const card of (deckData.mainboard || [])) {
                for (let i = 0; i < (card.quantity || 1); i++) {
                    player.zones.library.push(createCardInstance(card));
                }
            }

            // Load sideboard / companions if the deck has them. The client
            // only renders these zones when non-empty (item 5 in the
            // missing-features list), so decks without them stay invisible.
            for (const card of (deckData.sideboard || [])) {
                for (let i = 0; i < (card.quantity || 1); i++) {
                    player.zones.sideboard.push(createCardInstance(card));
                }
            }
            for (const card of (deckData.companions || [])) {
                for (let i = 0; i < (card.quantity || 1); i++) {
                    player.zones.companions.push(createCardInstance(card));
                }
            }

            // Store deck tokens as templates for quick spawning. These aren't
            // card instances — just data objects used by the client's token
            // menu to create tokens with one click.
            player.deckTokens = (deckData.tokens || []).map(t => ({
                scryfallId: t.scryfallId || null,
                name: t.name,
                imageUri: t.imageUri || '',
                manaCost: t.manaCost || '',
                typeLine: t.typeLine || '',
                oracleText: t.oracleText || '',
                power: t.power || '',
                toughness: t.toughness || '',
                colors: t.colors || [],
                layout: t.layout || 'token',
            }));

            // Shuffle library
            shuffleArray(player.zones.library);

            addAndBroadcastAction(io, room, currentUserId, 'loadDeck', { deckName: deckData.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── CARD ACTIONS ───────────────────────────────────────────────
        socket.on('drawCards', ({ count, faceDown }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const drawn = [];
            const num = Math.min(count || 1, player.zones.library.length);
            for (let i = 0; i < num; i++) {
                const card = player.zones.library.shift();
                if (card) {
                    // faceDown lets you draw cards without revealing their
                    // identity to yourself — useful for "manifest", "top of
                    // library clues", "cards in hand the opponent hid", etc.
                    // The card stays in hand and you can flip it up later.
                    if (faceDown) card.faceDown = true;
                    player.zones.hand.push(card);
                    drawn.push(card);
                }
            }
            // Satisfies the "did you draw this turn?" nudge. Any draw counts,
            // including extra draws from effects — we don't distinguish the
            // turn-start draw specifically.
            if (num > 0) player.drewThisTurn = true;

            addAndBroadcastAction(io, room, currentUserId, 'drawCards', { count: num, faceDown: !!faceDown });
            broadcastRoomState(io, room);
            callback?.({ success: true, drawn });
        });

        socket.on('moveCard', ({ instanceId, fromZone, toZone, targetPlayerId, x, y, px, py, faceDown, libraryPosition }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });

            // Helpers: fromZone/toZone can be a regular zone name, or
            // `pile:${pileId}` referencing a shared room pile.
            const isPileZone = (z) => typeof z === 'string' && z.startsWith('pile:');
            const pileIdOf = (z) => z.slice(5);

            // Find source player + card, or source pile + card
            let sourcePlayer = null;
            let sourcePile = null;
            let card = null;
            let cardIndex = -1;

            if (isPileZone(fromZone)) {
                const pile = (room.piles || []).find(p => p.id === pileIdOf(fromZone));
                if (pile) {
                    // Private pile: only the creator can pull cards out.
                    if (pile.private && pile.createdBy !== currentUserId) {
                        return callback?.({ error: 'Only the pile owner can take cards from a private pile' });
                    }
                    const idx = pile.cards.findIndex(c => c.instanceId === instanceId);
                    if (idx !== -1) {
                        sourcePile = pile;
                        card = pile.cards[idx];
                        cardIndex = idx;
                    }
                }
            } else if (fromZone === 'library' && instanceId === '__top') {
                // The 3d table drags "the top card of my library" without the
                // client ever knowing which card that is.
                const me = getPlayerInRoom(room, currentUserId);
                if (me && me.zones.library.length) {
                    sourcePlayer = me;
                    card = me.zones.library[0];
                    cardIndex = 0;
                }
            } else {
                for (const p of room.players) {
                    const zone = p.zones[fromZone];
                    if (!zone) continue;
                    const idx = zone.findIndex(c => c.instanceId === instanceId);
                    if (idx !== -1) {
                        sourcePlayer = p;
                        card = zone[idx];
                        cardIndex = idx;
                        break;
                    }
                }
            }

            if (!card) return callback?.({ error: 'Card not found' });

            // Remove from source
            if (sourcePile) {
                sourcePile.cards.splice(cardIndex, 1);
            } else {
                sourcePlayer.zones[fromZone].splice(cardIndex, 1);
            }

            // Determine target player (unused if toZone is a pile)
            const targetPlayer = targetPlayerId
                ? getPlayerInRoom(room, targetPlayerId)
                : (sourcePlayer || room.players[0]);
            const targetPile = isPileZone(toZone)
                ? (room.piles || []).find(p => p.id === pileIdOf(toZone))
                : null;
            if (!targetPlayer && !targetPile) return callback?.({ error: 'Target not found' });
            if (isPileZone(toZone) && !targetPile) return callback?.({ error: 'Target pile not found' });
            if (targetPile && targetPile.private && targetPile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can drop cards into a private pile' });
            }

            // If a card leaves the battlefield, clean up attachments so
            // equipment/auras don't point at ghosts.
            if (fromZone === 'battlefield' && toZone !== 'battlefield') {
                cleanupAttachments(room, card);
            }

            // Tokens cease to exist when they leave the battlefield (MTG rule
            // 111.8). Don't push them into graveyard/exile/hand/pile — just drop.
            if (card.isToken && fromZone === 'battlefield' && toZone !== 'battlefield') {
                addAndBroadcastAction(io, room, currentUserId, 'moveCard', {
                    cardName: card.name, fromZone, toZone: '(destroyed — token)',
                    fromPlayer: sourcePlayer?.username || (sourcePile ? `pile "${sourcePile.name}"` : ''),
                    toPlayer: targetPile ? `pile "${targetPile.name}"` : ((targetPlayerId ? getPlayerInRoom(room, targetPlayerId)?.username : sourcePlayer?.username) || ''),
                });
                broadcastRoomState(io, room);
                return callback?.({ success: true });
            }

            // Update card properties
            if (x !== undefined) card.x = x;
            if (y !== undefined) card.y = y;
            if (toZone !== 'battlefield') { card.x = 0; card.y = 0; }
            if (toZone === 'battlefield' && px !== undefined) {
                const pos = clampPos(px, py);
                const toOther = targetPlayer && sourcePlayer && targetPlayer !== sourcePlayer;
                const keep = pos && (!toOther || inBattlefield(pos.px, pos.py));
                card.px = keep ? pos.px : null;
                card.py = keep ? pos.py : null;
                card.pxOwner = targetPlayer?.userId || null;
                if (keep) card.zIndex = topZIndex(room) + 1;
            } else if (toZone !== 'battlefield') {
                card.px = null; card.py = null;
            }
            if (faceDown !== undefined) card.faceDown = !!faceDown;
            // Any non-battlefield zone implies the card isn't "in play" so
            // it shouldn't be tapped. The command zone in particular has
            // historically confused players because commanders carry their
            // tapped state when they're sent back (e.g. from a battlefield
            // bounce), and there's no gameplay reason for a command-zone
            // commander to be tapped.
            if (toZone !== 'battlefield') card.tapped = false;
            if (toZone === 'commandZone' && fromZone === 'graveyard' && targetPlayer) {
                // Commander died and returned to command zone
                targetPlayer.commanderDeaths++;
            }

            // Add to target — pile, or a player zone (with top/bottom for library).
            if (targetPile) {
                targetPile.cards.push(card);
            } else if (toZone === 'library' && libraryPosition === 'top') {
                targetPlayer.zones[toZone].unshift(card);
            } else {
                targetPlayer.zones[toZone].push(card);
            }

            // Satisfy "did you play a land?" nudge when a land enters the
            // battlefield from the owner's hand.
            if (toZone === 'battlefield' && fromZone === 'hand' && sourcePlayer && sourcePlayer === targetPlayer) {
                const typeLine = (card.typeLine || '').toLowerCase();
                if (typeLine.includes('land')) {
                    targetPlayer.landsPlayedThisTurn = (targetPlayer.landsPlayedThisTurn || 0) + 1;
                }
            }

            addAndBroadcastAction(io, room, currentUserId, 'moveCard', {
                cardName: (card.faceDown && toZone !== 'graveyard') ? 'a face-down card' : card.name,
                fromZone: sourcePile ? `pile:${sourcePile.name}` : fromZone,
                toZone: targetPile ? `pile:${targetPile.name}` : toZone,
                fromPlayer: sourcePlayer?.username || '',
                toPlayer: targetPile ? '' : targetPlayer.username,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('tapCard', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });

            for (const player of room.players) {
                for (const card of player.zones.battlefield) {
                    if (card.instanceId === instanceId) {
                        card.tapped = !card.tapped;
                        addAndBroadcastAction(io, room, currentUserId, 'tapCard', { cardName: card.name, tapped: card.tapped });
                        broadcastRoomState(io, room);
                        return callback?.({ success: true, tapped: card.tapped });
                    }
                }
            }
            callback?.({ error: 'Card not found on battlefield' });
        });


        socket.on('bulkTap', ({ instanceIds, tapped }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const ids = new Set(instanceIds || []);
            let count = 0;
            for (const player of room.players) {
                for (const card of player.zones.battlefield) {
                    if (ids.has(card.instanceId)) {
                        card.tapped = tapped === undefined ? !card.tapped : tapped;
                        count++;
                    }
                }
            }
            if (count > 0) {
                addAndBroadcastAction(io, room, currentUserId, 'bulkTap', { count, tapped });
                broadcastRoomState(io, room);
            }
            callback?.({ success: true, count });
        });

        socket.on('bulkMove', ({ instanceIds, toZone, targetPlayerId, libraryPosition }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const ids = new Set(instanceIds || []);
            let moved = 0;
            const targetPlayer = targetPlayerId
                ? getPlayerInRoom(room, targetPlayerId)
                : null;
            const isPileTarget = typeof toZone === 'string' && toZone.startsWith('pile:');
            const targetPile = isPileTarget
                ? (room.piles || []).find(p => p.id === toZone.slice(5))
                : null;
            if (isPileTarget && !targetPile) return callback?.({ error: 'Target pile not found' });
            if (targetPile && targetPile.private && targetPile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can drop cards into a private pile' });
            }

            // Helper to add a card to the destination (pile or player zone)
            const pushDest = (card, sourcePlayer) => {
                if (targetPile) {
                    targetPile.cards.push(card);
                    return;
                }
                const dest = targetPlayer || sourcePlayer;
                if (toZone === 'library' && libraryPosition === 'top') {
                    dest.zones[toZone].unshift(card);
                } else {
                    dest.zones[toZone].push(card);
                }
                if (toZone === 'battlefield' && sourcePlayer && dest === sourcePlayer) {
                    const typeLine = (card.typeLine || '').toLowerCase();
                    if (typeLine.includes('land')) {
                        sourcePlayer.landsPlayedThisTurn = (sourcePlayer.landsPlayedThisTurn || 0) + 1;
                    }
                }
            };

            // Remove from player zones
            for (const player of room.players) {
                for (const zoneName of Object.keys(player.zones)) {
                    const zone = player.zones[zoneName];
                    for (let i = zone.length - 1; i >= 0; i--) {
                        if (ids.has(zone[i].instanceId)) {
                            const [card] = zone.splice(i, 1);
                            if (zoneName === 'battlefield' && toZone !== 'battlefield') {
                                cleanupAttachments(room, card);
                            }
                            if (card.isToken && zoneName === 'battlefield' && toZone !== 'battlefield') {
                                moved++;
                                continue;
                            }
                            if (toZone !== 'battlefield') { card.x = 0; card.y = 0; card.tapped = false; }
                            pushDest(card, player);
                            moved++;
                        }
                    }
                }
            }

            // Remove from piles (skip private piles the caller doesn't own)
            for (const pile of (room.piles || [])) {
                if (pile.private && pile.createdBy !== currentUserId) continue;
                for (let i = pile.cards.length - 1; i >= 0; i--) {
                    if (ids.has(pile.cards[i].instanceId)) {
                        const [card] = pile.cards.splice(i, 1);
                        if (toZone !== 'battlefield') { card.x = 0; card.y = 0; card.tapped = false; }
                        pushDest(card, null);
                        moved++;
                    }
                }
            }

            if (moved > 0) {
                addAndBroadcastAction(io, room, currentUserId, 'bulkMove', { count: moved, toZone });
                broadcastRoomState(io, room);
            }
            callback?.({ success: true, count: moved });
        });

        // Helper to find a card across all zones for any player
        const findCardAnywhere = (room, instanceId) => {
            for (const player of room.players) {
                for (const zoneName of Object.keys(player.zones || {})) {
                    const zone = player.zones[zoneName];
                    if (!Array.isArray(zone)) continue;
                    const card = zone.find(c => c.instanceId === instanceId);
                    if (card) return card;
                }
            }
            // Also search shared piles
            for (const pile of (room.piles || [])) {
                const card = (pile.cards || []).find(c => c.instanceId === instanceId);
                if (card) return card;
            }
            return null;
        };

        // When a card leaves the battlefield, clean up any attachment links:
        //   1. If the leaving card had attachedTo set, clear it.
        //   2. If any other battlefield card points to the leaving card's
        //      instanceId via attachedTo, clear that too (equipment falls off).
        const cleanupAttachments = (room, leavingCard) => {
            if (!leavingCard) return;
            if (leavingCard.attachedTo) leavingCard.attachedTo = null;
            for (const p of room.players) {
                for (const c of (p.zones.battlefield || [])) {
                    if (c.attachedTo === leavingCard.instanceId) {
                        c.attachedTo = null;
                    }
                }
            }
        };

        socket.on('addCardNote', ({ instanceId, note }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const noteObj = typeof note === 'string'
                ? { text: note.slice(0, 300), card: null }
                : { text: String(note?.text || '').slice(0, 300), card: note?.card || null };
            if (!noteObj.text) return callback?.({ error: 'Empty note' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            if (!Array.isArray(card.notes)) card.notes = [];
            card.notes.push(noteObj);
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('removeCardNote', ({ instanceId, index }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            if (Array.isArray(card.notes) && index >= 0 && index < card.notes.length) {
                card.notes.splice(index, 1);
            }
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('clearCardNotes', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            card.notes = [];
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setBfRow', ({ instanceId, bfRow }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            for (const player of room.players) {
                for (const card of player.zones.battlefield) {
                    if (card.instanceId === instanceId) {
                        card.bfRow = bfRow || null;
                        broadcastRoomState(io, room);
                        return callback?.({ success: true });
                    }
                }
            }
            callback?.({ error: 'Card not found on battlefield' });
        });

        // Locate a card by instanceId across all player zones AND shared piles.
        // Returns { card, pile } — pile is null if the card is in a player zone.
        // Mutations hit the live state.
        const findCardForFlip = (room, instanceId) => {
            for (const player of room.players) {
                for (const zone of Object.values(player.zones)) {
                    if (!Array.isArray(zone)) continue;
                    const card = zone.find(c => c.instanceId === instanceId);
                    if (card) return { card, pile: null };
                }
            }
            for (const pile of (room.piles || [])) {
                const card = (pile.cards || []).find(c => c.instanceId === instanceId);
                if (card) return { card, pile };
            }
            return { card: null, pile: null };
        };

        socket.on('flipCard', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const { card, pile } = findCardForFlip(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            if (pile && pile.private && pile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can flip cards in a private pile' });
            }
            card.flipped = !card.flipped;
            addAndBroadcastAction(io, room, currentUserId, 'flipCard', { cardName: card.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('toggleFaceDown', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const { card, pile } = findCardForFlip(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            if (pile && pile.private && pile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can flip cards in a private pile' });
            }
            card.faceDown = !card.faceDown;
            addAndBroadcastAction(io, room, currentUserId, 'toggleFaceDown', { cardName: card.faceDown ? '(face-down card)' : card.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── 3D TABLE ───────────────────────────────────────────────────
        // A drop on the table: one or more battlefield cards get new mat
        // positions (and optionally a new controller's mat). One undo step.
        socket.on('placeCards', ({ moves, targetPlayerId } = {}, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!Array.isArray(moves) || moves.length === 0 || moves.length > 200) return callback?.({ error: 'Bad moves' });
            const target = targetPlayerId ? getPlayerInRoom(room, targetPlayerId) : null;
            if (targetPlayerId && !target) return callback?.({ error: 'Target not found' });
            let z = topZIndex(room);
            let changedController = 0;
            for (const m of moves) {
                if (!m || typeof m.instanceId !== 'string') continue;
                const pos = clampPos(m.px, m.py);
                if (!pos) continue;
                for (const p of room.players) {
                    const idx = p.zones.battlefield.findIndex(c => c.instanceId === m.instanceId);
                    if (idx === -1) continue;
                    const card = p.zones.battlefield[idx];
                    const dest = target || p;
                    // Handed to someone but dropped outside their battlefield
                    // (their pile column, the rim): let it find a spot in their rows.
                    const keep = dest === p || inBattlefield(pos.px, pos.py);
                    card.px = keep ? pos.px : null;
                    card.py = keep ? pos.py : null;
                    card.pxOwner = dest.userId;
                    card.zIndex = ++z;
                    if (dest !== p) {
                        p.zones.battlefield.splice(idx, 1);
                        dest.zones.battlefield.push(card);
                        changedController++;
                    }
                    break;
                }
            }
            if (changedController) {
                addAndBroadcastAction(io, room, currentUserId, 'moveCard', {
                    cardName: changedController === 1 ? 'a permanent' : `${changedController} permanents`,
                    fromZone: 'battlefield', toZone: 'battlefield', fromPlayer: '', toPlayer: target.username,
                });
            }
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Live presence: where my cursor is on the table and what I'm
        // carrying. Pure relay, never stored. Cards from a hidden zone go out
        // as backs only (the client sends no identity for them).
        socket.on('tableLive', (msg) => {
            const room = getRoom(currentRoom);
            if (!room || !msg || typeof msg !== 'object') return;
            const num = (v) => (typeof v === 'number' && isFinite(v) ? Math.max(-500, Math.min(500, Math.round(v * 10) / 10)) : null);
            const x = num(msg.x), z = num(msg.z);
            const out = { userId: currentUserId, x, z, ts: Date.now() };
            if (Array.isArray(msg.drag)) {
                out.drag = msg.drag.slice(0, 60).map(d => ({
                    id: typeof d?.id === 'string' ? d.id.slice(0, 64) : null,
                    x: num(d?.x), z: num(d?.z), r: num(d?.r) || 0,
                    back: !!d?.back,
                })).filter(d => d.x !== null && d.z !== null);
            }
            if (msg.end) out.end = true;
            // Drawing: their cursor shows as a dot of their pen.
            if (msg.pen && typeof msg.pen.c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(msg.pen.c)) {
                const sz = num(msg.pen.s);
                if (sz !== null) out.pen = { c: msg.pen.c, s: Math.max(0.1, Math.min(8, sz)) };
            }
            const player = getPlayerInRoom(room, currentUserId);
            const spec = getSpectatorInRoom(room, currentUserId);
            out.username = (player || spec)?.username || 'Someone';
            out.color = player?.avatarColor || '#b0b0b0';
            out.isSpectator = !player;
            broadcastToRoom(io, room, 'tableLive', out, socket.id);
        });

        socket.on('setMat', (input, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            const { mat, error } = sanitizeMat(input || {}, player.mat || {});
            player.mat = mat;
            broadcastRoomState(io, room);
            callback?.(error ? { error, mat } : { success: true, mat });
        });

        // Move a shared pile on the 3d table.
        socket.on('placePile', ({ pileId, x, z } = {}, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const pile = (room.piles || []).find(p => p.id === pileId);
            const px = Number(x), pz = Number(z);
            if (!pile || !isFinite(px) || !isFinite(pz)) return callback?.({ error: 'Bad pile' });
            if (pile.private && pile.createdBy !== currentUserId) return callback?.({ error: 'Only the owner can move a private pile' });
            pile.x = Math.round(Math.max(-400, Math.min(400, px)) * 10) / 10;
            pile.z = Math.round(Math.max(-400, Math.min(400, pz)) * 10) / 10;
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('updateCardPosition', ({ instanceId, x, y, zIndex }) => {
            const room = getRoom(currentRoom);
            if (!room) return;

            for (const player of room.players) {
                const card = player.zones.battlefield.find(c => c.instanceId === instanceId);
                if (card) {
                    card.x = x;
                    card.y = y;
                    if (zIndex !== undefined) card.zIndex = zIndex;
                    // Broadcast position update without full state rebuild
                    broadcastToRoom(io, room, 'cardPositionUpdate', { instanceId, x, y, zIndex }, socket.id);
                    return;
                }
            }
        });

        socket.on('shuffleLibrary', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            shuffleArray(player.zones.library);
            addAndBroadcastAction(io, room, currentUserId, 'shuffleLibrary', {});
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('rollDice', ({ sides, count }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const numDice = Math.min(Math.max(1, count || 1), 20);
            const numSides = Math.max(2, sides || 6);
            const results = [];
            for (let i = 0; i < numDice; i++) {
                results.push(Math.floor(Math.random() * numSides) + 1);
            }
            const total = results.reduce((a, b) => a + b, 0);

            const event = {
                id: uuidv4(),
                type: 'dice',
                sides: numSides,
                count: numDice,
                results,
                total,
                playerId: currentUserId,
                playerName: player.username,
                timestamp: Date.now(),
            };
            broadcastToRoom(io, room, 'rollResult', event);
            addAndBroadcastAction(io, room, currentUserId, 'rollDice', { sides: numSides, count: numDice, results });
            callback?.({ success: true, ...event });
        });

        socket.on('flipCoin', ({ count }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const numCoins = Math.min(Math.max(1, count || 1), 20);
            const results = [];
            for (let i = 0; i < numCoins; i++) {
                results.push(Math.random() < 0.5 ? 'Heads' : 'Tails');
            }

            const event = {
                id: uuidv4(),
                type: 'coin',
                count: numCoins,
                results,
                playerId: currentUserId,
                playerName: player.username,
                timestamp: Date.now(),
            };
            broadcastToRoom(io, room, 'rollResult', event);
            addAndBroadcastAction(io, room, currentUserId, 'flipCoin', { count: numCoins, results });
            callback?.({ success: true, ...event });
        });

        socket.on('viewLibrary', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            // Return only this player's library to themselves
            callback?.({ success: true, library: player.zones.library });
        });

        socket.on('tutorCard', ({ instanceId, toZone, shuffle, libraryPosition }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const idx = player.zones.library.findIndex(c => c.instanceId === instanceId);
            if (idx === -1) return callback?.({ error: 'Card not in your library' });
            const [card] = player.zones.library.splice(idx, 1);
            const dest = toZone || 'hand';
            if (dest !== 'battlefield') { card.tapped = false; card.x = 0; card.y = 0; }

            // If the destination is library, allow putting the card at a
            // specific index (0 = top). Missing/undefined position → top.
            if (dest === 'library') {
                const pos = typeof libraryPosition === 'number'
                    ? Math.max(0, Math.min(libraryPosition, player.zones.library.length))
                    : 0;
                player.zones.library.splice(pos, 0, card);
            } else {
                player.zones[dest].push(card);
            }

            // Shuffle is now opt-in only. Default is OFF because "tutor then
            // shuffle" is the less common case — most search effects want you
            // to put the card in hand without touching library order.
            if (shuffle) shuffleArray(player.zones.library);

            addAndBroadcastAction(io, room, currentUserId, 'tutor', { cardName: card.name, toZone: dest, shuffled: !!shuffle });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Reveal the current user's hand to a list of target players (or 'all').
        socket.on('revealHand', ({ targetPlayerIds }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const cards = player.zones.hand || [];
            // Never send the reveal back to the sender — they already know
            // what's in their own hand, the modal would be noise.
            const targets = (targetPlayerIds === 'all'
                ? room.players.filter(p => p.userId !== currentUserId)
                : room.players.filter(p => (targetPlayerIds || []).includes(p.userId) && p.userId !== currentUserId));

            for (const p of targets) {
                if (p.socketId) {
                    io.to(p.socketId).emit('handRevealed', {
                        revealedBy: currentUserId,
                        revealedByName: player.username,
                        cards,
                    });
                }
            }
            // Spectators always see hands anyway, so no need to send to them.
            addAndBroadcastAction(io, room, currentUserId, 'revealHand', {
                player: player.username,
                handCount: cards.length,
                to: targetPlayerIds === 'all' ? 'all' : `${targets.length} player(s)`,
            });
            callback?.({ success: true });
        });

        socket.on('mill', ({ count }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const num = Math.min(count || 1, player.zones.library.length);
            const milled = [];
            for (let i = 0; i < num; i++) {
                const card = player.zones.library.shift();
                if (card) {
                    card.tapped = false;
                    player.zones.graveyard.push(card);
                    milled.push(card.name);
                }
            }

            addAndBroadcastAction(io, room, currentUserId, 'mill', { count: num, cards: milled });
            broadcastRoomState(io, room);
            callback?.({ success: true, milled });
        });

        // ─── SCRY / REVEAL ──────────────────────────────────────────────
        socket.on('scry', ({ count }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const num = Math.min(count || 1, player.zones.library.length);
            const cards = player.zones.library.slice(0, num);
            addAndBroadcastAction(io, room, currentUserId, 'scry', { count: num });
            // Only send to the requesting player
            callback?.({ success: true, cards });
        });

        socket.on('reorderTopCards', ({ cardOrder }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            // cardOrder is array of instanceIds in desired order (top of library first)
            const topCards = player.zones.library.splice(0, cardOrder.length);
            const reordered = cardOrder.map(id => topCards.find(c => c.instanceId === id)).filter(Boolean);
            player.zones.library.unshift(...reordered);

            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Batch version of tutor-to-library-position: the caller identifies
        // a set of cards already in their library and asks the server to
        // re-place them all on top or at the bottom, in the order provided
        // (the client may have randomized beforehand). This is the engine
        // behind "select many cards, send to top/bottom, optionally randomized"
        // in LibrarySearch.
        socket.on('batchToLibrary', ({ instanceIds, position }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            if (!Array.isArray(instanceIds) || instanceIds.length === 0) {
                return callback?.({ error: 'No cards selected' });
            }
            const pos = position === 'bottom' ? 'bottom' : 'top';

            // Pull matching cards out of the library while preserving the
            // caller's requested order (first id in array → first out).
            const picked = [];
            const remaining = [];
            const pickSet = new Set(instanceIds);
            for (const c of player.zones.library) {
                if (pickSet.has(c.instanceId)) picked.push(c);
                else remaining.push(c);
            }
            // Re-order the picked array to match the client's instanceIds order
            // so random shuffles are honored.
            const byId = new Map(picked.map(c => [c.instanceId, c]));
            const ordered = instanceIds.map(id => byId.get(id)).filter(Boolean);

            if (ordered.length === 0) return callback?.({ error: 'Cards not in your library' });

            if (pos === 'top') {
                player.zones.library = [...ordered, ...remaining];
            } else {
                player.zones.library = [...remaining, ...ordered];
            }

            addAndBroadcastAction(io, room, currentUserId, 'batchToLibrary', {
                count: ordered.length,
                position: pos,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Gonti-style peek & exile: look at the top N cards of any player's
        // library, let the caller choose one to exile, then shuffle the
        // remaining peeked cards back to the bottom of that library (the
        // "random order" part of Gonti's text is handled client-side before
        // the callback emits back — simpler than threading dialogs through
        // two round trips).
        //
        // The chosen exile destination is the caller's exile zone, face-down.
        // This matches "exile under your control" in MTG rules — the card
        // stays face-down and the caller can move it to battlefield later.
        socket.on('peekLibraryTop', ({ targetPlayerId, count }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!target) return callback?.({ error: 'Target not found' });
            const n = Math.max(1, Math.min(count || 1, target.zones.library.length));
            const cards = target.zones.library.slice(0, n);
            // Don't mutate yet — the client will follow up with a peekResolve
            // call naming which card to exile. We return a snapshot of the
            // cards with their instanceIds so the client can display and pick.
            addAndBroadcastAction(io, room, currentUserId, 'peekLibraryTop', {
                target: target.username,
                count: n,
            });
            callback?.({ success: true, cards });
        });

        socket.on('peekResolve', ({ targetPlayerId, peekCount, exileInstanceId, returnOrder }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, targetPlayerId || currentUserId);
            const caster = getPlayerInRoom(room, currentUserId);
            if (!target || !caster) return callback?.({ error: 'Player not found' });
            const n = Math.max(0, Math.min(peekCount || 0, target.zones.library.length));
            if (n === 0) return callback?.({ error: 'Nothing to resolve' });

            const peeked = target.zones.library.splice(0, n);
            const exileIdx = peeked.findIndex(c => c.instanceId === exileInstanceId);
            if (exileIdx === -1) {
                // Roll back the splice if the client named a card we don't have
                target.zones.library.unshift(...peeked);
                return callback?.({ error: 'Exile target not among peeked cards' });
            }
            const [exiled] = peeked.splice(exileIdx, 1);

            // Remaining cards go to the BOTTOM of the target's library in the
            // provided order (random if the client randomized). Defaults to
            // the peek order if returnOrder isn't supplied.
            let bottomOrder = peeked;
            if (Array.isArray(returnOrder) && returnOrder.length === peeked.length) {
                const byId = new Map(peeked.map(c => [c.instanceId, c]));
                const ordered = returnOrder.map(id => byId.get(id)).filter(Boolean);
                if (ordered.length === peeked.length) bottomOrder = ordered;
            }
            target.zones.library.push(...bottomOrder);

            // Exiled card goes to the CASTER's exile zone, face-down. It
            // keeps its original instanceId and all its identity so the
            // caster can read the name / cast it later.
            exiled.faceDown = true;
            exiled.tapped = false;
            exiled.x = 0;
            exiled.y = 0;
            caster.zones.exile.push(exiled);

            addAndBroadcastAction(io, room, currentUserId, 'peekResolve', {
                target: target.username,
                caster: caster.username,
                exiledCardName: exiled.name,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('scryToBottom', ({ instanceIds }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            // Move specific cards from top to bottom of library
            for (const id of (instanceIds || [])) {
                const idx = player.zones.library.findIndex(c => c.instanceId === id);
                if (idx !== -1) {
                    const [card] = player.zones.library.splice(idx, 1);
                    player.zones.library.push(card);
                }
            }

            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('revealCard', ({ instanceId, targetPlayerIds }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });

            // Find the card
            let foundCard = null;
            for (const player of room.players) {
                for (const zone of Object.values(player.zones)) {
                    const card = zone.find(c => c.instanceId === instanceId);
                    if (card) { foundCard = card; break; }
                }
                if (foundCard) break;
            }
            if (!foundCard) return callback?.({ error: 'Card not found' });

            // Send to specific players or all. "All" means all OTHER players —
            // no point spamming the sender with their own reveal.
            const targets = (targetPlayerIds === 'all'
                ? room.players.filter(p => p.userId !== currentUserId)
                : room.players.filter(p => (targetPlayerIds || []).includes(p.userId) && p.userId !== currentUserId));

            for (const player of targets) {
                if (player.socketId) {
                    io.to(player.socketId).emit('cardRevealed', {
                        revealedBy: currentUserId,
                        card: foundCard,
                    });
                }
            }

            addAndBroadcastAction(io, room, currentUserId, 'revealCard', {
                cardName: foundCard.name,
                to: targetPlayerIds === 'all' ? 'all' : `${targets.length} player(s)`,
            });
            callback?.({ success: true });
        });

        // Reveal the top card of your own library to the whole table — you
        // included, since you don't know it either. Spectators see it too.
        socket.on('revealLibraryTop', (_ = {}, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const me = getPlayerInRoom(room, currentUserId);
            if (!me) return callback?.({ error: 'Not in room' });
            const top = me.zones.library[0];
            if (!top) return callback?.({ error: 'Your library is empty' });
            const payload = { revealedBy: currentUserId, card: top };
            for (const p of room.players) if (p.socketId) io.to(p.socketId).emit('cardRevealed', payload);
            for (const sp of room.spectators || []) if (sp.socketId) io.to(sp.socketId).emit('cardRevealed', payload);
            addAndBroadcastAction(io, room, currentUserId, 'revealCard', { cardName: top.name, to: 'all (top of library)' });
            callback?.({ success: true, card: top });
        });

        // Helper for shared team life: when sharedTeamLife is on and the
        // target is in a team, propagate the life change to every teammate
        // so the team is always at one number.
        const propagateSharedTeamLife = (room, target) => {
            if (!room.sharedTeamLife || !target?.teamId) return;
            for (const p of room.players) {
                if (p.teamId === target.teamId && p.userId !== target.userId) {
                    p.life = target.life;
                }
            }
        };

        // ─── COUNTERS & LIFE ────────────────────────────────────────────
        socket.on('setLife', ({ targetPlayerId, life }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });

            const oldLife = player.life;
            player.life = clampGameValue(life);
            propagateSharedTeamLife(room, player);
            addAndBroadcastAction(io, room, currentUserId, 'setLife', { target: player.username, from: oldLife, to: player.life });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('adjustLife', ({ targetPlayerId, amount }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });

            // If life is already at the infinite sentinel, don't move it —
            // infinite +/- anything is still infinite.
            if (player.life >= INFINITE) {
                // Noop — already infinite.
            } else {
                player.life = clampGameValue((player.life || 0) + (typeof amount === 'number' ? amount : 0));
            }
            propagateSharedTeamLife(room, player);
            addAndBroadcastAction(io, room, currentUserId, 'adjustLife', { target: player.username, amount, newLife: player.life });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setPlayerCounter', ({ targetPlayerId, counter, value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });

            if (typeof player.counters !== 'object') player.counters = {};
            player.counters[counter] = clampGameValue(value, { allowNegative: false });
            addAndBroadcastAction(io, room, currentUserId, 'setPlayerCounter', { target: player.username, counter, value: player.counters[counter] });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Delete a player counter entirely (not just zero it out). Used by
        // the "×" button on the player-header counter badge.
        socket.on('removePlayerCounter', ({ targetPlayerId, counter }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });
            if (player.counters && counter in player.counters) {
                delete player.counters[counter];
            }
            addAndBroadcastAction(io, room, currentUserId, 'removePlayerCounter', { target: player.username, counter });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setCardCounter', ({ instanceId, counter, value, mode, endOfTurn }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });

            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            if (typeof card.counters !== 'object') card.counters = {};
            if (typeof card.endOfTurnCounters !== 'object') card.endOfTurnCounters = {};
            // mode: 'set' (default) replaces, 'add' adds delta to current value
            let newValue = value;
            if (mode === 'add') {
                const current = card.counters[counter] || 0;
                newValue = current + value;
            }
            const clamped = clampGameValue(newValue);
            // Zero counters used to auto-delete. Now we keep them around so
            // the user can track an "in-use" counter that happens to be at
            // 0 (e.g. a Solar Flare counter that just got paid off but is
            // still relevant to end-of-turn triggers). Use removeCardCounter
            // or clearCardCounters to actually remove.
            card.counters[counter] = clamped;
            if (endOfTurn) card.endOfTurnCounters[counter] = true;
            else delete card.endOfTurnCounters[counter];
            addAndBroadcastAction(io, room, currentUserId, 'setCardCounter', {
                cardName: card.name, counter, value: clamped,
                endOfTurn: !!endOfTurn,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Completely remove a counter (not just zero it out).
        socket.on('removeCardCounter', ({ instanceId, counter }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            if (card.counters && counter in card.counters) {
                delete card.counters[counter];
            }
            if (card.endOfTurnCounters) delete card.endOfTurnCounters[counter];
            addAndBroadcastAction(io, room, currentUserId, 'removeCardCounter', { cardName: card.name, counter });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('clearCardCounters', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            card.counters = {};
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setInfect', ({ toPlayerId, amount }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, toPlayerId);
            if (!target) return callback?.({ error: 'Target not found' });
            target.infect = clampGameValue(amount, { allowNegative: false });
            addAndBroadcastAction(io, room, currentUserId, 'setInfect', { to: target.username, amount: target.infect });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setCommanderDamage', ({ fromPlayerId, toPlayerId, damage, applyToLife }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, toPlayerId);
            if (!target) return callback?.({ error: 'Target not found' });

            if (typeof target.commanderDamageFrom !== 'object') target.commanderDamageFrom = {};
            const previous = target.commanderDamageFrom[fromPlayerId] || 0;
            const clamped = clampGameValue(damage, { allowNegative: false });
            const delta = clamped - previous;
            target.commanderDamageFrom[fromPlayerId] = clamped;

            // Apply delta to life total (default true). Infinite life can't
            // be reduced, and infinite damage will leave their life at 0.
            if (applyToLife !== false && delta !== 0 && target.life < INFINITE) {
                target.life = clampGameValue((target.life || 0) - delta);
            }

            addAndBroadcastAction(io, room, currentUserId, 'setCommanderDamage', { from: fromPlayerId, to: target.username, damage: clamped, lifeAdjusted: applyToLife !== false ? -delta : 0 });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('incrementCommanderDeaths', ({ targetPlayerId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });

            player.commanderDeaths++;
            player.commanderTax = player.commanderDeaths * 2;
            addAndBroadcastAction(io, room, currentUserId, 'commanderDied', { player: player.username, deaths: player.commanderDeaths });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setCommanderDeaths', ({ targetPlayerId, value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });

            player.commanderDeaths = Math.max(0, value || 0);
            player.commanderTax = player.commanderDeaths * 2;
            addAndBroadcastAction(io, room, currentUserId, 'setCommanderDeaths', { player: player.username, deaths: player.commanderDeaths });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── DESIGNATIONS ───────────────────────────────────────────────
        socket.on('setDesignation', ({ targetPlayerId, designation, value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!target) return callback?.({ error: 'Player not found' });

            // For monarch/initiative, remove from other players first
            if ((designation === 'monarch' || designation === 'initiative') && value) {
                for (const p of room.players) {
                    p.designations[designation] = false;
                }
            }

            target.designations[designation] = value;
            addAndBroadcastAction(io, room, currentUserId, 'setDesignation', { target: target.username, designation, value });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── TOKENS ─────────────────────────────────────────────────────
        socket.on('createToken', ({ cardData, count }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const tokens = [];
            for (let i = 0; i < (count || 1); i++) {
                const token = createCardInstance(cardData, { isToken: true });
                player.zones.battlefield.push(token);
                tokens.push(token);
            }

            addAndBroadcastAction(io, room, currentUserId, 'createToken', { name: cardData.name, count: count || 1 });
            broadcastRoomState(io, room);
            callback?.({ success: true, tokens });
        });

        socket.on('createCustomCard', ({ name, imageUrl, typeLine, manaCost, oracleText, power, toughness, colors }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            const card = createCardInstance({
                name: name || 'Custom Card',
                typeLine: typeLine || '',
                manaCost: manaCost || '',
                oracleText: oracleText || '',
                power: power || '',
                toughness: toughness || '',
                colors: colors || [],
                isCustom: true,
                customImageUrl: imageUrl || '',
                imageUri: imageUrl || '',
            });
            player.zones.battlefield.push(card);

            addAndBroadcastAction(io, room, currentUserId, 'createCustomCard', { name });
            broadcastRoomState(io, room);
            callback?.({ success: true, card });
        });

        // ─── TEAMS ──────────────────────────────────────────────────────
        socket.on('setTeam', ({ playerId, teamId, teamName, sharedLife }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, playerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });

            player.teamId = teamId;

            // Create or update team
            if (teamId) {
                let team = room.teams.find(t => t.teamId === teamId);
                if (!team) {
                    team = { teamId, name: teamName || `Team ${room.teams.length + 1}`, sharedLife: sharedLife || null };
                    room.teams.push(team);
                }
                if (sharedLife !== undefined) team.sharedLife = sharedLife;
            }

            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setTeamLife', ({ teamId, life }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const team = room.teams.find(t => t.teamId === teamId);
            if (!team) return callback?.({ error: 'Team not found' });

            team.sharedLife = life;
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── TURN & PHASE ───────────────────────────────────────────────
        socket.on('nextTurn', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.mulliganPhase) return callback?.({ error: 'Still in mulligan phase — everyone must click Ready' });

            const endingPlayer = room.players[room.turnIndex];
            // Only the current-turn player can end their own turn. The host is
            // also allowed to advance for AFK/disconnected players, otherwise
            // a stuck game can't progress.
            if (endingPlayer && endingPlayer.userId !== currentUserId && room.hostId !== currentUserId) {
                return callback?.({ error: "Only the current turn player (or host) can end the turn" });
            }

            advanceTurn(room, io, currentUserId, { auto: false });
            callback?.({ success: true });
        });

        // Internal helper used by the nextTurn handler and the server-side
        // max-turn-time auto-advance. Runs end-of-turn cleanup, advances the
        // turn index (skipping teammates and eliminated players), resets
        // per-turn state on the incoming player, auto-untaps, and empties
        // the mana pool. Fires turnEnd / turnStart actions + the turn
        // notification, then schedules the next auto-advance timeout if
        // the room has a per-turn time cap configured.
        function advanceTurn(room, io, actorUserId, { auto }) {
            const endingPlayer = room.players[room.turnIndex];

            // Credit the ending player's turn time before advancing.
            settleTurnClock(room);

            // Run end-of-turn cleanup before we advance: damage clears,
            // temporary control changes revert, attacking markers wipe.
            endOfTurnCleanup(room, endingPlayer, io);

            // Log the turn ending explicitly — lets the action log show a
            // clean "X ended their turn" → "Y's turn begins" sequence.
            if (endingPlayer) {
                addAndBroadcastAction(io, room, actorUserId, 'turnEnd', { player: endingPlayer.username, auto: !!auto });
            }

            // Extra-turn queue check. If the head of the queue belongs to a
            // non-eliminated player, that player gets the next turn instead
            // of advancing turnIndex. Eliminated extra-turn entries are
            // dropped silently.
            let nextPlayerIdx = -1;
            while (Array.isArray(room.extraTurns) && room.extraTurns.length > 0) {
                const head = room.extraTurns.shift();
                const idx = room.players.findIndex(p => p.userId === head.ownerId);
                if (idx !== -1 && !isPlayerEliminated(room.players[idx])) {
                    nextPlayerIdx = idx;
                    addAndBroadcastAction(io, room, actorUserId, 'extraTurnPop', { player: room.players[idx].username });
                    break;
                }
            }

            if (nextPlayerIdx === -1) {
                // Advance through eliminated players automatically. Safety cap
                // equal to player count so we can't infinite-loop if everyone is
                // somehow dead. Teammates also get skipped — a whole team
                // takes ONE combined turn, so we land on the next player who
                // is NOT on the current team (or a dead/eliminated player).
                const total = room.players.length;
                const currentTeam = room.players[room.turnIndex]?.teamId || null;
                let advanced = 0;
                do {
                    room.turnIndex = (room.turnIndex + 1) % total;
                    advanced++;
                    const p = room.players[room.turnIndex];
                    if (isPlayerEliminated(p)) continue;
                    // Skip teammates — same team keeps "the turn" until we
                    // reach a player whose team differs (or no team at all).
                    if (currentTeam && p.teamId && p.teamId === currentTeam) continue;
                    break;
                } while (advanced < total);
            } else {
                room.turnIndex = nextPlayerIdx;
            }

            room.currentPhase = 'untap';
            const newPlayer = room.players[room.turnIndex];

            // Reset per-turn nudges for the incoming player. These drive the
            // "you haven't drawn / played a land yet" glow on the client.
            if (newPlayer) {
                newPlayer.drewThisTurn = false;
                newPlayer.landsPlayedThisTurn = 0;
            }

            // Tick suspend counters on incoming player's cards. Any that hit
            // zero get an action-log entry; we don't auto-cast them (player
            // does it manually with the cast-from-exile flow).
            const ready = tickSuspendCounters(room, newPlayer);
            for (const r of ready) {
                addAndBroadcastAction(io, room, newPlayer.userId, 'suspendReady', { cardName: r.name });
            }

            // Auto-untap respects the new player's per-player toggle. Default
            // is on; player can switch it off for upkeep effects like Thousand-
            // Year Elixir or similar "doesn't untap" plays.
            if (newPlayer && newPlayer.zones?.battlefield && newPlayer.autoUntap !== false) {
                let untapped = 0;
                for (const card of newPlayer.zones.battlefield) {
                    if (card.tapped) { card.tapped = false; untapped++; }
                }
                // Only log if anything was actually untapped — "auto-untapped 0
                // cards" is noise in the action log.
                if (untapped > 0) {
                    addAndBroadcastAction(io, room, newPlayer.userId, 'autoUntap', { player: newPlayer.username, count: untapped });
                }
            }

            // Empty the incoming player's mana pool (mana drains between
            // turns by MTG rules — and floating mana between two of YOUR
            // turns mostly never matters).
            if (newPlayer) {
                newPlayer.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
            }

            addAndBroadcastAction(io, room, actorUserId, 'turnStart', { player: newPlayer?.username, auto: !!auto });
            broadcastToRoom(io, room, 'notification', {
                type: 'turn',
                message: auto
                    ? `Time expired — ${newPlayer?.username || '?'}'s turn`
                    : `${newPlayer?.username || '?'}'s turn`,
                playerId: newPlayer?.userId,
            });
            broadcastRoomState(io, room);
            scheduleTurnTimeout(room, io);
        }

        // Arm a setTimeout that will auto-advance the turn when the room's
        // settings.maxTurnSeconds cap is reached. Clears any existing
        // timer first so we never run two in parallel. Guarded against
        // edge cases: mulligan phase, no max set, no active player.
        function scheduleTurnTimeout(room, io) {
            if (room._turnTimeoutId) {
                clearTimeout(room._turnTimeoutId);
                room._turnTimeoutId = null;
            }
            const maxSec = room.settings?.maxTurnSeconds || 0;
            if (!maxSec || maxSec <= 0) return;
            if (room.mulliganPhase) return;
            if (typeof room.turnIndex !== 'number' || room.turnIndex < 0) return;
            const activePlayer = room.players[room.turnIndex];
            if (!activePlayer) return;
            room._turnTimeoutId = setTimeout(() => {
                room._turnTimeoutId = null;
                // Only auto-advance if the same player still has the turn
                // (the manual nextTurn may have fired in the meantime).
                if (room.mulliganPhase) return;
                if (room.players[room.turnIndex]?.userId !== activePlayer.userId) return;
                advanceTurn(room, io, activePlayer.userId, { auto: true });
            }, maxSec * 1000);
        }

        // Mulligan phase: user-initiated d20 roll. Clicking "Ready & Roll"
        // emits this event — the server rolls a d20 for the requesting
        // player, stores the result on their player state, and checks for
        // phase resolution. Once every player has rolled, the highest roll
        // wins and becomes turn 1. Ties clear only the tied players' rolls
        // so they re-roll until a single winner emerges.
        socket.on('rollForFirstPlayer', (payload, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!room.mulliganPhase) return callback?.({ error: 'Not in mulligan phase' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            // Track which players are still competing for first. Initially
            // everyone; after a tie-break this narrows to just the tied
            // players, so non-tied players' stale roll values can't re-enter
            // the winner calculation on the next round.
            if (!Array.isArray(room.rollEligibleIds)) {
                room.rollEligibleIds = room.players.map(p => p.userId);
            }
            if (!room.rollEligibleIds.includes(currentUserId)) {
                return callback?.({ error: 'You are not in this tie-break' });
            }
            // Re-rolls during tiebreaks clear firstPlayerRoll back to null,
            // so a player who already has a roll is locked out until the
            // tiebreak resets them.
            if (player.firstPlayerRoll !== null && player.firstPlayerRoll !== undefined) {
                return callback?.({ error: 'You already rolled for this tiebreak round' });
            }
            const roll = 1 + Math.floor(Math.random() * 20);
            player.firstPlayerRoll = roll;
            player.mulliganReady = true;
            addAndBroadcastAction(io, room, currentUserId, 'rollForFirstPlayer', { player: player.username, roll });

            // Broadcast the individual roll as a dice toast for animation.
            broadcastToRoom(io, room, 'rollResult', {
                id: uuidv4(),
                type: 'dice',
                sides: 20,
                count: 1,
                results: [roll],
                total: roll,
                playerId: currentUserId,
                playerName: player.username,
                timestamp: Date.now(),
                label: 'First player roll',
            });

            // Has everyone still in the running rolled?
            const eligibleIds = room.rollEligibleIds;
            const eligiblePlayers = room.players.filter(p => eligibleIds.includes(p.userId));
            if (eligiblePlayers.length > 0 && eligiblePlayers.every(p => typeof p.firstPlayerRoll === 'number')) {
                // Find the highest roll + anyone tied for it — ONLY among
                // players still in this tie-break. Previous rounds' rolls
                // on eliminated non-tied players are ignored entirely.
                let max = -Infinity;
                for (const p of eligiblePlayers) if (p.firstPlayerRoll > max) max = p.firstPlayerRoll;
                const tied = eligiblePlayers.filter(p => p.firstPlayerRoll === max);

                if (tied.length === 1) {
                    // We have a winner.
                    const winner = tied[0];
                    const winnerIdx = room.players.findIndex(p => p.userId === winner.userId);
                    room.mulliganPhase = false;
                    room.turnIndex = winnerIdx;
                    // The game clock starts with the first turn: mulligans
                    // aren't anyone's turn, so they aren't game time either.
                    room.gameStartedAt = Date.now();
                    room.turnStartedAt = room.gameStartedAt;
                    room.cumulativeTurnTime = {};
                    addAndBroadcastAction(io, room, currentUserId, 'firstPlayerRoll', {
                        rolls: eligiblePlayers.map(p => `${p.username}:${p.firstPlayerRoll}`).join(', '),
                        winner: winner.username,
                        winningRoll: winner.firstPlayerRoll,
                    });
                    addAndBroadcastAction(io, room, currentUserId, 'turnStart', { player: winner.username });
                    broadcastToRoom(io, room, 'notification', {
                        type: 'first-player',
                        message: `${winner.username} rolled ${max} and goes first`,
                        playerId: winner.userId,
                    });
                    // Clear the roll fields so they don't leak into the
                    // next game (winners + losers). Keep mulliganReady so
                    // the UI knows the phase is done.
                    for (const p of room.players) p.firstPlayerRoll = null;
                    room.rollEligibleIds = null;
                    // Kick off the turn-timer for the first player if the
                    // room enforces a per-turn cap.
                    scheduleTurnTimeout(room, io);
                } else {
                    // Multiple players tied at the top. Narrow the eligible
                    // set to ONLY those still tied, and clear just their
                    // rolls so they re-roll. Non-tied players drop out of
                    // the tie-break entirely — they won't contribute to the
                    // next round's max or "everyone rolled" check.
                    const tiedIds = tied.map(p => p.userId);
                    room.rollEligibleIds = tiedIds;
                    const tiedSet = new Set(tiedIds);
                    for (const p of room.players) {
                        if (tiedSet.has(p.userId)) p.firstPlayerRoll = null;
                        else p.firstPlayerRoll = null; // clear stale values on losers so the UI doesn't show them
                    }
                    addAndBroadcastAction(io, room, currentUserId, 'firstPlayerTiebreak', {
                        tied: tied.map(p => p.username).join(', '),
                        roll: max,
                    });
                    broadcastToRoom(io, room, 'notification', {
                        type: 'first-player-tie',
                        message: `Tie at ${max}! ${tied.map(p => p.username).join(', ')} re-roll`,
                    });
                }
            }

            broadcastRoomState(io, room);
            callback?.({ success: true, roll });
        });

        // Toggle the per-player auto-untap setting. A player can only change
        // their own flag (no forcing someone else's battlefield to untap).
        socket.on('setAutoUntap', ({ value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            player.autoUntap = !!value;
            addAndBroadcastAction(io, room, currentUserId, 'setAutoUntap', { value: !!value });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setPhase', ({ phase }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            room.currentPhase = phase;
            broadcastToRoom(io, room, 'phaseChanged', { phase, changedBy: currentUserId });
            callback?.({ success: true });
        });

        socket.on('setTurnIndex', ({ index }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            settleTurnClock(room); // the time so far belongs to whoever had the turn
            room.turnIndex = index;
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── UNTAP ALL ──────────────────────────────────────────────────
        socket.on('untapAll', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            for (const card of player.zones.battlefield) {
                card.tapped = false;
            }
            addAndBroadcastAction(io, room, currentUserId, 'untapAll', {});
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── TAP ALL ────────────────────────────────────────────────────
        socket.on('tapAll', ({ landsOnly }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            let tapped = 0;
            for (const card of player.zones.battlefield) {
                if (card.tapped) continue;
                if (landsOnly && !/Land/i.test(card.typeLine || '')) continue;
                card.tapped = true;
                tapped++;
            }
            addAndBroadcastAction(io, room, currentUserId, 'tapAll', { count: tapped, landsOnly });
            broadcastRoomState(io, room);
            callback?.({ success: true, count: tapped });
        });

        // ─── MULLIGAN ───────────────────────────────────────────────────
        socket.on('mulligan', ({ putBackCount }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            // Mulligans are only allowed during the mulligan phase (before
            // the d20 roll resolves and turnIndex advances past -1). Once the
            // game has moved past the roll phase a "mulligan" would scramble
            // the current turn's hand, which is never intentional.
            if (!room.mulliganPhase || (typeof room.turnIndex === 'number' && room.turnIndex >= 0)) {
                return callback?.({ error: 'Mulliganing is only available during the mulligan phase' });
            }

            const rules = room.settings?.mulliganRules || 'vancouver';

            // Vancouver: initial draw = 7 (mulliganCount 0).
            //   mulligan 1 → draws 7 ("free" first mulligan)
            //   mulligan 2 → draws 6
            //   mulligan 3 → draws 5
            //   mulligan 4+ → blocked
            // London:    always draws 7, but afterwards must put mulliganCount
            //            cards on the bottom of their library.
            // Free7:     first mull is free (7), then 6, 5, 4. Stops at 4.
            const cap = rules === 'free7' ? 4 : 3;
            if ((player.mulliganCount || 0) >= cap) {
                return callback?.({ error: `No more mulligans (cap reached)` });
            }
            player.mulliganCount = (player.mulliganCount || 0) + 1;
            // A player who mulligans is implicitly un-readied — otherwise
            // someone who clicked Ready then changed their mind wouldn't be
            // able to pull themselves out of the resolve check.
            player.mulliganReady = false;

            let drawSize;
            if (rules === 'london') {
                // Always draw 7; bottoming happens later.
                drawSize = 7;
                player.mulliganBottomPending = player.mulliganCount;
            } else if (rules === 'free7') {
                // 7 → 7 → 6 → 5 → 4
                drawSize = player.mulliganCount === 1 ? 7 : 8 - player.mulliganCount;
                player.mulliganBottomPending = 0;
            } else {
                // Vancouver (default)
                drawSize = 8 - player.mulliganCount;
                player.mulliganBottomPending = 0;
            }

            // Return hand to library
            player.zones.library.push(...player.zones.hand);
            player.zones.hand = [];

            // Shuffle
            shuffleArray(player.zones.library);

            // Draw new hand
            const drawCount = Math.min(drawSize, player.zones.library.length);
            for (let i = 0; i < drawCount; i++) {
                player.zones.hand.push(player.zones.library.shift());
            }

            addAndBroadcastAction(io, room, currentUserId, 'mulligan', { handSize: drawCount, mulliganNumber: player.mulliganCount });
            broadcastToRoom(io, room, 'notification', {
                type: 'mulligan',
                message: `${player.username} mulled to ${drawCount}${player.mulliganBottomPending > 0 ? ` (bottom ${player.mulliganBottomPending})` : ''}`,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true, handSize: drawCount, mulliganCount: player.mulliganCount, mulliganBottomPending: player.mulliganBottomPending });
        });

        socket.on('putBackFromHand', ({ instanceIds, toBottom }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            for (const id of (instanceIds || [])) {
                const idx = player.zones.hand.findIndex(c => c.instanceId === id);
                if (idx !== -1) {
                    const [card] = player.zones.hand.splice(idx, 1);
                    if (toBottom) {
                        player.zones.library.push(card);
                    } else {
                        player.zones.library.unshift(card);
                    }
                }
            }

            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── DRAWING ────────────────────────────────────────────────────
        socket.on('drawStroke', ({ strokeId, points, color, size, aspectRatio, space }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return;

            // 3d table strokes: world-space points on the felt, cm.
            if (space === 'table') {
                if (!Array.isArray(points) || points.length < 2 || points.length > 2000) return;
                const pts = [];
                for (const p of points) {
                    const x = Number(p?.x), z = Number(p?.z);
                    if (!isFinite(x) || !isFinite(z)) return;
                    pts.push({ x: Math.round(Math.max(-400, Math.min(400, x)) * 10) / 10, z: Math.round(Math.max(-400, Math.min(400, z)) * 10) / 10 });
                }
                const col = typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : '#d4af6f';
                const sz = Math.max(0.1, Math.min(3, Number(size) || 0.5));
                const stroke = { strokeId: typeof strokeId === 'string' ? strokeId.slice(0, 64) : uuidv4(), playerId: currentUserId, points: pts, color: col, size: sz, space: 'table' };
                room.drawings.push(stroke);
                broadcastToRoom(io, room, 'newStroke', stroke, socket.id);
                if (typeof callback === 'function') callback({ ok: true });
                return;
            }

            // Clamp aspectRatio to a sane range so a bad client can't store
            // garbage that breaks rendering elsewhere. 0.1..10 covers every
            // practical portrait/landscape device shape.
            let ar = typeof aspectRatio === 'number' && isFinite(aspectRatio) ? aspectRatio : undefined;
            if (ar !== undefined) ar = Math.max(0.1, Math.min(10, ar));

            const stroke = { strokeId: strokeId || uuidv4(), playerId: currentUserId, points, color, size, aspectRatio: ar };
            room.drawings.push(stroke);
            broadcastToRoom(io, room, 'newStroke', stroke, socket.id);
        });

        socket.on('clearDrawings', ({ mine }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });

            if (mine) {
                room.drawings = room.drawings.filter(d => d.playerId !== currentUserId);
            } else {
                room.drawings = [];
            }

            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Erase specific strokes by id. The eraser tool runs hit-testing on
        // the client and sends up the ids of strokes it touched. We rebroadcast
        // an 'erasedStrokes' event so other clients can remove them without
        // needing the full gameState round-trip.
        socket.on('eraseStrokes', ({ strokeIds }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!Array.isArray(strokeIds) || strokeIds.length === 0) return callback?.({ error: 'No strokes' });
            const ids = new Set(strokeIds);
            room.drawings = room.drawings.filter(d => !ids.has(d.strokeId));
            broadcastToRoom(io, room, 'erasedStrokes', { strokeIds });
            callback?.({ success: true });
        });

        // ─── UNDO ───────────────────────────────────────────────────────
        socket.on('undo', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });

            const snapshot = popUndo(room);
            if (!snapshot) {
                return callback?.({ error: 'Nothing to undo' });
            }
            restoreSnapshot(room, snapshot);
            addAndBroadcastAction(io, room, currentUserId, 'undo', { undoStackSize: room.undoStack?.length || 0 });
            broadcastRoomState(io, room);
            callback?.({ success: true, undoStackSize: room.undoStack?.length || 0 });
        });

        // ─── CUSTOM BACKGROUND ──────────────────────────────────────────
        socket.on('setBackground', ({ imageUrl }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            player.background = imageUrl;
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── GAME START ─────────────────────────────────────────────────
        socket.on('startGame', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.hostId !== currentUserId) return callback?.({ error: 'Only host can start' });

            // Shuffle each player's library and have them draw 7
            for (const player of room.players) {
                // Return any cards in hand back to library before shuffling
                if (player.zones.hand && player.zones.hand.length > 0) {
                    player.zones.library.push(...player.zones.hand);
                    player.zones.hand = [];
                }
                let drawnCount = 0;
                if (player.zones.library && player.zones.library.length > 0) {
                    shuffleArray(player.zones.library);
                    drawnCount = Math.min(7, player.zones.library.length);
                    for (let i = 0; i < drawnCount; i++) {
                        player.zones.hand.push(player.zones.library.shift());
                    }
                }
                player.life = room.settings.startingLife;
                player.mulliganCount = 0;
                // Fresh turn-state for every player; the turn-1 player's state
                // gets overridden below once we know who goes first.
                player.drewThisTurn = false;
                player.landsPlayedThisTurn = 0;
                // Log the opening draw per player so the action log shows
                // "<player> drew 7" for each seat instead of silently filling
                // hands.
                if (drawnCount > 0) {
                    addAndBroadcastAction(io, room, player.userId, 'initialDraw', { player: player.username, count: drawnCount });
                }
            }

            room.started = true;
            // Clocks start when the first turn does (after mulligans).
            room.gameStartedAt = null;
            room.turnStartedAt = null;
            room.cumulativeTurnTime = {};
            room.winnerUserId = null; // clear any previous victor for rematches
            // Enter the mulligan phase: everyone has their 7, can mulligan
            // freely, and clicks Ready when done. First player isn't decided
            // until every player is ready, at which point the server rolls a
            // d20 for each and the highest roll takes turn 1.
            room.mulliganPhase = true;
            room.turnIndex = -1; // no active turn during mulligan phase
            // Reset the tie-break eligibility so a fresh game starts with
            // every player able to win the first-player roll.
            room.rollEligibleIds = null;
            for (const p of room.players) {
                p.mulliganReady = false;
                p.firstPlayerRoll = null;
                p.drewThisTurn = false;
                p.landsPlayedThisTurn = 0;
            }
            addAndBroadcastAction(io, room, currentUserId, 'startGame', { players: room.players.length });
            addAndBroadcastAction(io, room, currentUserId, 'mulliganPhaseStart', { players: room.players.length });
            // Single notification — the old "Game started — X goes first"
            // banner referenced a `firstPlayer` variable that no longer
            // exists, because the first player is decided later when the
            // mulligan phase resolves via d20.
            broadcastToRoom(io, room, 'notification', {
                type: 'mulligan-phase',
                message: 'Mulligan phase — everyone click Ready when done',
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Restart an in-progress game. Drops the room back to the pre-start
        // state: every card from every main zone goes back into that
        // player's library (sideboard/companions stay where they are, for
        // the same reason startGame leaves them), per-card and per-player
        // runtime state is reset, piles are cleared, started=false. The
        // host then either clicks Start Game with the same decks, or each
        // player can Load Deck first to swap before starting. Host-only.
        socket.on('restartGame', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.hostId !== currentUserId) return callback?.({ error: 'Only host can restart' });
            if (!room.started) return callback?.({ error: 'No game to restart' });

            // Helper: wipe per-card runtime state so returning cards look
            // fresh (no lingering tapped/counters/damage/attach links).
            const resetCard = (card) => {
                card.tapped = false;
                card.flipped = false;
                card.faceDown = false;
                card.x = 0;
                card.y = 0;
                card.counters = {};
                card.endOfTurnCounters = {};
                card.notes = [];
                card.damage = 0;
                card.phasedOut = false;
                card.suspendCounters = 0;
                card.goaded = false;
                card.attackingPlayerId = null;
                card.controllerOriginal = null;
                card.attachedTo = null;
                card.rotated180 = false;
                card.tappedFor = null;
                card.returnZone = null;
                card.bfRow = null;
                return card;
            };

            // Pile cards have no owner metadata. Return them to the pile
            // creator's library if we can find that player; otherwise drop
            // them on player 0 so they aren't lost.
            for (const pile of (room.piles || [])) {
                const creator = getPlayerInRoom(room, pile.createdBy) || room.players[0];
                if (creator && Array.isArray(pile.cards)) {
                    for (const card of pile.cards) {
                        if (card.isToken) continue;
                        creator.zones.library.push(resetCard(card));
                    }
                }
            }
            room.piles = [];

            // Sweep every main zone back into the player's library so the
            // deck is whole and ready either for Start Game (same deck) or
            // Load Deck (replace it). Sideboard/companions stay put.
            const MAIN_ZONES = ['hand', 'battlefield', 'graveyard', 'exile', 'commandZone', 'foretell', 'emblems'];
            for (const player of room.players) {
                if (!player.zones) continue;
                for (const zoneName of MAIN_ZONES) {
                    const zone = player.zones[zoneName] || [];
                    for (const card of zone) {
                        if (card.isToken) continue;
                        player.zones.library.push(resetCard(card));
                    }
                    player.zones[zoneName] = [];
                }

                player.life = room.settings.startingLife;
                player.counters = {};
                player.commanderDeaths = 0;
                player.commanderDamageFrom = {};
                player.infect = 0;
                player.commanderTax = 0;
                player.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
                player.designations = { monarch: false, initiative: false, dayNight: null, citysBlessing: false };
                player.mulliganCount = 0;
                player.mulliganBottomPending = 0;
                player.mulliganReady = false;
                player.firstPlayerRoll = null;
                player.drewThisTurn = false;
                player.landsPlayedThisTurn = 0;
                player.conceded = false;
            }

            // Room-level resets — back to the pre-start "lobby in room"
            // state. started=false re-exposes Load Deck / Start Game in
            // the client UI, so the host can swap decks or just restart.
            room.stack = [];
            room.extraTurns = [];
            room.winnerUserId = null;
            room.turnIndex = -1;
            room.gameStartedAt = null;
            room.turnStartedAt = null;
            room.cumulativeTurnTime = {};
            room.mulliganPhase = false;
            room.started = false;
            // Cancel any pending turn-timer auto-advance.
            if (room._turnTimeoutId) { clearTimeout(room._turnTimeoutId); room._turnTimeoutId = null; }
            // Also clear any active vote-kick — it's stale after a reset.
            room.voteKick = null;
            // Wipe the undo stack — old snapshots reference zone contents
            // that no longer exist after the restart.
            room.undoStack = [];

            addAndBroadcastAction(io, room, currentUserId, 'restartGame', { players: room.players.length });
            broadcastToRoom(io, room, 'notification', {
                type: 'restart',
                message: 'Game restarted — host, click Start Game when everyone is ready (or Load Deck to swap first)',
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── BIG BATCH: NEW HANDLERS (mana pool, stack, settings, etc.) ───
        // Each one is intentionally additive: existing flows work unchanged,
        // and feature-specific UI strips on the client only render when their
        // backing data is non-empty.

        // Mana pool ────────────────────────────────────────────────────
        socket.on('addMana', ({ targetPlayerId, color, amount }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });
            if (!player.manaPool) player.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
            if (!['W', 'U', 'B', 'R', 'G', 'C'].includes(color)) return callback?.({ error: 'Invalid color' });
            const delta = parseInt(amount ?? 1, 10);
            if (isNaN(delta)) return callback?.({ error: 'Invalid amount' });
            player.manaPool[color] = Math.max(0, (player.manaPool[color] || 0) + delta);
            addAndBroadcastAction(io, room, currentUserId, 'addMana', { player: player.username, color, amount: delta });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('clearManaPool', ({ targetPlayerId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });
            player.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
            addAndBroadcastAction(io, room, currentUserId, 'clearManaPool', { player: player.username });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Tap a land for mana. The server uses mana.js's getProducedMana to
        // detect basic-land production automatically; non-basic lands return
        // null and the client must call again with an explicit `colors` array
        // (the picker UI). The card is tapped as a side-effect.
        socket.on('tapForMana', ({ instanceId, colors }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            const card = (player.zones.battlefield || []).find(c => c.instanceId === instanceId);
            if (!card) return callback?.({ error: 'Card not on your battlefield' });
            if (card.tapped) return callback?.({ error: 'Already tapped' });

            const { getProducedMana } = require('./mana');
            const explicit = Array.isArray(colors) && colors.length > 0
                ? colors.filter(c => ['W', 'U', 'B', 'R', 'G', 'C'].includes(c))
                : null;
            const produced = explicit || getProducedMana(card);
            if (!produced || produced.length === 0) {
                return callback?.({ error: 'Unknown mana production', requiresPicker: true });
            }
            if (!player.manaPool) player.manaPool = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
            for (const c of produced) {
                player.manaPool[c] = (player.manaPool[c] || 0) + 1;
            }
            card.tapped = true;
            card.tappedFor = produced.join('');
            addAndBroadcastAction(io, room, currentUserId, 'tapForMana', { cardName: card.name, mana: produced.join('') });
            broadcastRoomState(io, room);
            callback?.({ success: true, produced });
        });

        // Generic per-card field setter (damage, phasedOut, suspendCounters,
        // goaded, attackingPlayerId, controllerOriginal). Whitelisted to keep
        // a malicious client from setting arbitrary fields on cards.
        const ALLOWED_CARD_FIELDS = new Set([
            'damage', 'phasedOut', 'suspendCounters', 'goaded',
            'attackingPlayerId', 'controllerOriginal', 'attachedTo', 'rotated180',
            'foil', 'textless',
        ]);
        socket.on('setCardField', ({ instanceId, field, value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!ALLOWED_CARD_FIELDS.has(field)) return callback?.({ error: 'Invalid field' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });

            // Foil / textless / skin are cosmetic choices that belong to the
            // card's owner. Find who owns the card (by which player's zone
            // it's currently in). Cards in shared piles have no owner, so
            // anyone can edit those.
            if (field === 'foil' || field === 'textless') {
                let owner = null;
                for (const p of room.players) {
                    for (const zoneName of Object.keys(p.zones || {})) {
                        const zone = p.zones[zoneName];
                        if (Array.isArray(zone) && zone.some(c => c.instanceId === instanceId)) {
                            owner = p;
                            break;
                        }
                    }
                    if (owner) break;
                }
                if (owner && owner.userId !== currentUserId) {
                    return callback?.({ error: 'Only the card owner can change foil/textless' });
                }
            }

            if (field === 'damage' || field === 'suspendCounters') {
                card[field] = clampGameValue(value, { allowNegative: false });
            } else if (field === 'phasedOut' || field === 'goaded' || field === 'rotated180' || field === 'textless') {
                card[field] = !!value;
            } else if (field === 'foil') {
                card[field] = value || null; // 'foil' | 'etched' | null
            } else if (field === 'attackingPlayerId' || field === 'controllerOriginal' || field === 'attachedTo') {
                card[field] = value || null;
            }
            // For attachedTo, resolve the target instanceId to a card name so
            // the action log shows something human-readable.
            let logValue = card[field];
            if (field === 'attachedTo' && logValue) {
                const target = findCardAnywhere(room, logValue);
                if (target) logValue = target.name;
            }
            addAndBroadcastAction(io, room, currentUserId, 'setCardField', { cardName: card.name, field, value: logValue });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Clone a battlefield card. Creates a token-marked duplicate so it
        // doesn't accidentally come back to a deck or graveyard on cleanup.
        socket.on('cloneCard', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });

            let original = null;
            for (const p of room.players) {
                const found = (p.zones.battlefield || []).find(c => c.instanceId === instanceId);
                if (found) { original = found; break; }
            }
            if (!original) return callback?.({ error: 'Card not on any battlefield' });

            const clone = createCardInstance(original, {
                isToken: true,
                x: (original.x || 0) + 20,
                y: (original.y || 0) + 20,
                tapped: false,
                damage: 0,
                phasedOut: false,
                counters: {},
                notes: [],
            });
            player.zones.battlefield.push(clone);
            addAndBroadcastAction(io, room, currentUserId, 'cloneCard', { cardName: original.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Foretell — move from hand to caster's foretell pile, face-down.
        socket.on('foretellCard', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            const idx = (player.zones.hand || []).findIndex(c => c.instanceId === instanceId);
            if (idx === -1) return callback?.({ error: 'Card not in hand' });
            const [card] = player.zones.hand.splice(idx, 1);
            card.faceDown = true;
            card.returnZone = 'hand';
            if (!player.zones.foretell) player.zones.foretell = [];
            player.zones.foretell.push(card);
            addAndBroadcastAction(io, room, currentUserId, 'foretell', { cardName: card.name, player: player.username });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Cast from foretell — move from foretell pile to battlefield (face-up).
        socket.on('castForetold', ({ instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            if (!player.zones.foretell) return callback?.({ error: 'No foretell pile' });
            const idx = player.zones.foretell.findIndex(c => c.instanceId === instanceId);
            if (idx === -1) return callback?.({ error: 'Card not in foretell pile' });
            const [card] = player.zones.foretell.splice(idx, 1);
            card.faceDown = false;
            card.returnZone = null;
            player.zones.battlefield.push(card);
            addAndBroadcastAction(io, room, currentUserId, 'castForetold', { cardName: card.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Cast from a zone (graveyard / exile) — moves to battlefield, then
        // optionally exiles afterwards. Used for flashback / escape /
        // jump-start / Dread Return / unearth — anything that says "exile X
        // after it would leave the battlefield". The exile-after flag is the
        // important part; client passes it for those mechanics.
        socket.on('castFromZone', ({ instanceId, fromZone, exileAfter }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            if (!['graveyard', 'exile', 'hand'].includes(fromZone)) return callback?.({ error: 'Invalid source zone' });
            const idx = (player.zones[fromZone] || []).findIndex(c => c.instanceId === instanceId);
            if (idx === -1) return callback?.({ error: 'Card not in source zone' });
            const [card] = player.zones[fromZone].splice(idx, 1);
            // Track where it should go after leaving the battlefield, so the
            // client can show a hint in the action log if the player forgets.
            card.returnZone = exileAfter ? 'exile' : null;
            card.faceDown = false;
            player.zones.battlefield.push(card);
            addAndBroadcastAction(io, room, currentUserId, 'castFromZone', {
                cardName: card.name,
                fromZone,
                exileAfter: !!exileAfter,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Proliferate — accepts a list of specific targets to bump. Each
        // target is { type: 'card'|'player', id, counter }. The client's
        // ProliferateModal lets the user pick which counters to add to.
        socket.on('proliferate', ({ targets }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            let n = 0;
            if (Array.isArray(targets)) {
                for (const t of targets) {
                    if (t.type === 'card' && t.id && t.counter) {
                        const card = findCardAnywhere(room, t.id);
                        if (card) {
                            if (!card.counters) card.counters = {};
                            card.counters[t.counter] = (card.counters[t.counter] || 0) + 1;
                            n++;
                        }
                    } else if (t.type === 'player' && t.id && t.counter) {
                        const player = getPlayerInRoom(room, t.id);
                        if (player) {
                            if (t.counter === 'infect') {
                                player.infect = (player.infect || 0) + 1;
                            } else {
                                if (typeof player.counters !== 'object') player.counters = {};
                                player.counters[t.counter] = (player.counters[t.counter] || 0) + 1;
                            }
                            n++;
                        }
                    }
                }
            }
            addAndBroadcastAction(io, room, currentUserId, 'proliferate', { count: n });
            broadcastRoomState(io, room);
            callback?.({ success: true, count: n });
        });

        // Extra-turn queue ─────────────────────────────────────────────
        socket.on('queueExtraTurn', ({ targetPlayerId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!target) return callback?.({ error: 'Player not found' });
            if (!Array.isArray(room.extraTurns)) room.extraTurns = [];
            room.extraTurns.push({ ownerId: target.userId, ownerName: target.username, source: currentUserId });
            addAndBroadcastAction(io, room, currentUserId, 'queueExtraTurn', { player: target.username });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('removeExtraTurn', ({ index }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!Array.isArray(room.extraTurns) || room.extraTurns.length === 0) {
                return callback?.({ error: 'No extra turns queued' });
            }
            const i = typeof index === 'number' ? index : 0;
            if (i < 0 || i >= room.extraTurns.length) return callback?.({ error: 'Invalid index' });
            room.extraTurns.splice(i, 1);
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // The Stack ────────────────────────────────────────────────────
        socket.on('stackPush', ({ name, imageUri, oracleText, manaCost, instanceId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            if (!Array.isArray(room.stack)) room.stack = [];
            room.stack.push({
                id: uuidv4(),
                casterId: currentUserId,
                casterName: player.username,
                name: name || 'Spell',
                imageUri: imageUri || '',
                oracleText: oracleText || '',
                manaCost: manaCost || '',
                instanceId: instanceId || null,
                ts: Date.now(),
            });
            addAndBroadcastAction(io, room, currentUserId, 'stackPush', { cardName: name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('stackPop', ({ index }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!Array.isArray(room.stack) || room.stack.length === 0) return callback?.({ error: 'Stack empty' });
            const i = typeof index === 'number' ? index : room.stack.length - 1;
            if (i < 0 || i >= room.stack.length) return callback?.({ error: 'Invalid index' });
            const [resolved] = room.stack.splice(i, 1);
            addAndBroadcastAction(io, room, currentUserId, 'stackPop', { cardName: resolved?.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('stackClear', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            room.stack = [];
            addAndBroadcastAction(io, room, currentUserId, 'stackClear', {});
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Emblems ──────────────────────────────────────────────────────
        socket.on('addEmblem', ({ targetPlayerId, name, oracleText }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player) return callback?.({ error: 'Player not found' });
            if (!player.zones.emblems) player.zones.emblems = [];
            player.zones.emblems.push({
                id: uuidv4(),
                name: (name || 'Emblem').slice(0, 80),
                oracleText: (oracleText || '').slice(0, 500),
                ts: Date.now(),
            });
            addAndBroadcastAction(io, room, currentUserId, 'addEmblem', { player: player.username, name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('removeEmblem', ({ targetPlayerId, emblemId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, targetPlayerId || currentUserId);
            if (!player || !Array.isArray(player.zones.emblems)) return callback?.({ error: 'Not found' });
            player.zones.emblems = player.zones.emblems.filter(e => e.id !== emblemId);
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Settings ─────────────────────────────────────────────────────
        socket.on('updateRoomSettings', ({ settings: newSettings }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.hostId !== currentUserId) return callback?.({ error: 'Only host can update settings' });
            if (!newSettings || typeof newSettings !== 'object') return callback?.({ error: 'No settings' });
            const numericKeys = ['startingLife', 'commanderDamageLethal', 'maxPlayers', 'handSizeLimit', 'maxTurnSeconds'];
            const stringKeys = ['format', 'mulliganRules'];
            const boolKeys = ['useCommanderDamage', 'private'];
            for (const k of numericKeys) {
                if (newSettings[k] !== undefined) {
                    const v = clampGameValue(newSettings[k], { allowNegative: false });
                    // maxTurnSeconds accepts 0 to mean "disable the timer".
                    // Every other numeric setting must be positive to apply.
                    if (k === 'maxTurnSeconds') room.settings[k] = v;
                    else if (v > 0) room.settings[k] = v;
                }
            }
            for (const k of stringKeys) {
                if (typeof newSettings[k] === 'string') {
                    room.settings[k] = newSettings[k].slice(0, 30);
                }
            }
            for (const k of boolKeys) {
                if (newSettings[k] !== undefined) room.settings[k] = !!newSettings[k];
            }
            // If startingLife changed AND game hasn't started yet, also update
            // every player's life. Mid-game changes deliberately don't touch
            // existing life totals.
            if (newSettings.startingLife !== undefined && !room.started) {
                for (const p of room.players) p.life = room.settings.startingLife;
            }
            addAndBroadcastAction(io, room, currentUserId, 'updateRoomSettings', {});
            broadcastRoomState(io, room);
            // Re-schedule the turn timer — the max might have changed, or
            // been enabled/disabled.
            scheduleTurnTimeout(room, io);
            callback?.({ success: true });
        });

        socket.on('setHandSizeEnforce', ({ value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            player.handSizeEnforce = !!value;
            addAndBroadcastAction(io, room, currentUserId, 'setHandSizeEnforce', { value: !!value });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setSharedTeamLife', ({ value }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (room.hostId !== currentUserId) return callback?.({ error: 'Only host can change this' });
            room.sharedTeamLife = !!value;
            addAndBroadcastAction(io, room, currentUserId, 'setSharedTeamLife', { value: !!value });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('setAvatarColor', ({ color }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) {
                return callback?.({ error: 'Invalid color' });
            }
            player.avatarColor = color;
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Concede ──────────────────────────────────────────────────────
        // ─── VOTE KICK ────────────────────────────────────────────────
        // Majority-vote boot for misbehaving players. Any player can start
        // a vote against another player (never the host). Vote passes when
        // strictly more than half of the non-target players vote yes. Auto
        // fails after 60 seconds. The target cannot vote.
        const VOTE_KICK_DURATION_MS = 60 * 1000;
        const performKick = (room, targetUserId, reason) => {
            const idx = room.players.findIndex(p => p.userId === targetUserId);
            if (idx === -1) return false;
            const kicked = room.players[idx];
            if (kicked.socketId) {
                io.to(kicked.socketId).emit('kicked', { roomCode: currentRoom, reason });
                const kickedSocket = io.sockets.sockets.get(kicked.socketId);
                if (kickedSocket) kickedSocket.leave(currentRoom);
            }
            room.players.splice(idx, 1);
            return kicked;
        };
        const resolveVoteKick = (room, outcome) => {
            const v = room.voteKick;
            if (!v) return;
            if (v.timerId) { clearTimeout(v.timerId); v.timerId = null; }
            if (outcome === 'pass') {
                const kicked = performKick(room, v.targetUserId, 'vote-kicked');
                if (kicked) {
                    addAndBroadcastAction(io, room, v.initiatedBy, 'voteKickPassed', {
                        target: v.targetUsername,
                        initiator: v.initiatedByName,
                        yes: (v.yesVoters || []).length,
                        required: v.required,
                    });
                    broadcastToRoom(io, room, 'notification', {
                        type: 'vote-kick-passed',
                        message: `${v.targetUsername} was kicked by vote`,
                    });
                }
            } else if (outcome === 'fail') {
                addAndBroadcastAction(io, room, v.initiatedBy, 'voteKickFailed', {
                    target: v.targetUsername,
                    reason: v.expiresAt && Date.now() >= v.expiresAt ? 'timeout' : 'majority-no',
                    yes: (v.yesVoters || []).length,
                    no: (v.noVoters || []).length,
                    required: v.required,
                });
                broadcastToRoom(io, room, 'notification', {
                    type: 'vote-kick-failed',
                    message: `Vote-kick against ${v.targetUsername} failed`,
                });
            }
            room.voteKick = null;
            broadcastRoomState(io, room);
        };
        const checkVoteKickResolution = (room) => {
            const v = room.voteKick;
            if (!v) return;
            const yes = (v.yesVoters || []).length;
            const no = (v.noVoters || []).length;
            // Required yes = strict majority of non-target voters.
            if (yes >= v.required) return resolveVoteKick(room, 'pass');
            // If even counting all remaining eligible votes as yes, the
            // proposal can't reach threshold, fail early.
            const eligible = room.players.filter(p => p.userId !== v.targetUserId).length;
            const undecided = eligible - yes - no;
            if (yes + undecided < v.required) return resolveVoteKick(room, 'fail');
        };

        socket.on('startVoteKick', ({ targetUserId, reason }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const caller = getPlayerInRoom(room, currentUserId);
            if (!caller) return callback?.({ error: 'Not in room' });
            if (room.voteKick) return callback?.({ error: 'A vote-kick is already in progress' });
            if (!targetUserId || targetUserId === currentUserId) {
                return callback?.({ error: 'Pick another player to vote-kick' });
            }
            if (targetUserId === room.hostId) {
                return callback?.({ error: 'Cannot vote-kick the host' });
            }
            const target = getPlayerInRoom(room, targetUserId);
            if (!target) return callback?.({ error: 'Target not found' });
            if (room.players.length < 3) {
                return callback?.({ error: 'Vote-kick needs at least 3 players in the room' });
            }
            const eligible = room.players.filter(p => p.userId !== targetUserId).length;
            const required = Math.floor(eligible / 2) + 1; // strict majority
            const now = Date.now();
            room.voteKick = {
                targetUserId,
                targetUsername: target.username,
                initiatedBy: currentUserId,
                initiatedByName: caller.username,
                startedAt: now,
                expiresAt: now + VOTE_KICK_DURATION_MS,
                yesVoters: [currentUserId], // initiator auto-votes yes
                noVoters: [],
                required,
                reason: typeof reason === 'string' ? reason.slice(0, 120) : '',
                timerId: null,
            };
            room.voteKick.timerId = setTimeout(() => {
                if (room.voteKick && room.voteKick.targetUserId === targetUserId) {
                    resolveVoteKick(room, 'fail');
                }
            }, VOTE_KICK_DURATION_MS);
            addAndBroadcastAction(io, room, currentUserId, 'voteKickStart', {
                target: target.username,
                initiator: caller.username,
                required,
                reason: room.voteKick.reason,
            });
            broadcastToRoom(io, room, 'notification', {
                type: 'vote-kick-start',
                message: `${caller.username} started a vote-kick against ${target.username}`,
            });
            broadcastRoomState(io, room);
            checkVoteKickResolution(room);
            callback?.({ success: true });
        });

        socket.on('castVoteKick', ({ yes }, callback) => {
            const room = getRoom(currentRoom);
            if (!room?.voteKick) return callback?.({ error: 'No vote in progress' });
            const v = room.voteKick;
            if (currentUserId === v.targetUserId) return callback?.({ error: 'You cannot vote on your own vote-kick' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            // Remove previous vote (if any) before casting the new one so
            // a player can change their mind.
            v.yesVoters = (v.yesVoters || []).filter(id => id !== currentUserId);
            v.noVoters = (v.noVoters || []).filter(id => id !== currentUserId);
            if (yes) v.yesVoters.push(currentUserId);
            else v.noVoters.push(currentUserId);
            broadcastRoomState(io, room);
            checkVoteKickResolution(room);
            callback?.({ success: true });
        });

        socket.on('cancelVoteKick', (callback) => {
            const room = getRoom(currentRoom);
            if (!room?.voteKick) return callback?.({ error: 'No vote in progress' });
            const v = room.voteKick;
            // Only the initiator or the host can cancel a running vote.
            if (v.initiatedBy !== currentUserId && room.hostId !== currentUserId) {
                return callback?.({ error: 'Only the initiator or host can cancel the vote' });
            }
            resolveVoteKick(room, 'fail');
            callback?.({ success: true });
        });

        socket.on('concede', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            player.conceded = true;
            // Drop life to 0 visually so the existing death-banner / dead
            // styling kicks in without us needing a separate path.
            player.life = 0;
            addAndBroadcastAction(io, room, currentUserId, 'concede', { player: player.username });
            broadcastToRoom(io, room, 'notification', {
                type: 'concede',
                message: `${player.username} conceded`,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Dead / eliminated players can switch to spectator mode so their
        // zone stops taking up space on the table. Their cards stay on
        // record under their userId (so we can compute victory correctly)
        // but they join room.spectators and the UI treats them as a
        // watching observer from that point on. Rejected if the player is
        // still alive — living players should leave the room instead of
        // downgrading.
        socket.on('becomeSpectator', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            if (!isPlayerEliminated(player)) {
                return callback?.({ error: 'Only eliminated players can become a spectator' });
            }
            // Move them into the spectator list so they receive game
            // broadcasts via the spectator path. Keep the player record
            // in room.players (with conceded=true) so victory logic still
            // sees them as "out"; reconnects go through the spectator
            // branch next time they open the room.
            if (!Array.isArray(room.spectators)) room.spectators = [];
            const already = room.spectators.find(s => s.userId === currentUserId);
            if (!already) {
                room.spectators.push({
                    userId: currentUserId,
                    username: player.username,
                    socketId: socket.id,
                    perspectiveOf: null,
                });
            }
            isSpectator = true;
            addAndBroadcastAction(io, room, currentUserId, 'becomeSpectator', { player: player.username });
            broadcastToRoom(io, room, 'notification', {
                type: 'become-spectator',
                message: `${player.username} is now spectating`,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Browse opponent's full library — Bribery / Acquire / wish-style.
        // Returns the entire library so the caller can pick a card. Mutating
        // moves still go through the regular tutorCard flow with a special
        // sourcePlayerId path (handled in moveCard via targetPlayerId).
        socket.on('browseLibraryFull', ({ targetPlayerId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const target = getPlayerInRoom(room, targetPlayerId);
            if (!target) return callback?.({ error: 'Player not found' });
            addAndBroadcastAction(io, room, currentUserId, 'browseLibraryFull', { target: target.username });
            callback?.({ success: true, library: target.zones.library });
        });

        // Reveal a SPECIFIC subset of own hand to a target list (vs.
        // revealHand which reveals the whole hand).
        socket.on('revealSpecificFromHand', ({ instanceIds, targetPlayerIds }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            const ids = new Set(instanceIds || []);
            const cards = (player.zones.hand || []).filter(c => ids.has(c.instanceId));
            if (cards.length === 0) return callback?.({ error: 'No cards' });

            const targets = (targetPlayerIds === 'all'
                ? room.players.filter(p => p.userId !== currentUserId)
                : room.players.filter(p => (targetPlayerIds || []).includes(p.userId) && p.userId !== currentUserId));

            for (const p of targets) {
                if (p.socketId) {
                    io.to(p.socketId).emit('handRevealed', {
                        revealedBy: currentUserId,
                        revealedByName: player.username,
                        cards,
                        partial: true,
                    });
                }
            }
            addAndBroadcastAction(io, room, currentUserId, 'revealHand', {
                player: player.username,
                handCount: cards.length,
                to: targetPlayerIds === 'all' ? 'all' : `${targets.length} player(s)`,
                partial: true,
            });
            callback?.({ success: true });
        });

        // London-style mulligan bottoming. The player picks N cards from hand,
        // they go on the bottom of the library in the chosen order.
        socket.on('mulliganBottom', ({ instanceIds }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            const need = player.mulliganBottomPending || 0;
            if (need <= 0) return callback?.({ error: 'No bottoming pending' });
            if (!Array.isArray(instanceIds) || instanceIds.length !== need) {
                return callback?.({ error: `Pick exactly ${need} card(s)` });
            }
            for (const id of instanceIds) {
                const idx = player.zones.hand.findIndex(c => c.instanceId === id);
                if (idx !== -1) {
                    const [card] = player.zones.hand.splice(idx, 1);
                    player.zones.library.push(card);
                }
            }
            player.mulliganBottomPending = 0;
            addAndBroadcastAction(io, room, currentUserId, 'mulliganBottom', { player: player.username, count: instanceIds.length });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Spectator perspective — only valid if isSpectator === true. Sets
        // the spectator's perspectiveOf so subsequent state broadcasts hide
        // hands except the chosen player's.
        socket.on('setSpectatorPerspective', ({ targetPlayerId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!isSpectator) return callback?.({ error: 'Players can\'t use perspective mode' });
            const spec = getSpectatorInRoom(room, currentUserId);
            if (!spec) return callback?.({ error: 'Not in room' });
            if (targetPlayerId && !getPlayerInRoom(room, targetPlayerId)) {
                return callback?.({ error: 'Target player not found' });
            }
            spec.perspectiveOf = targetPlayerId || null;
            // Re-send state to ONLY this spectator with the new perspective.
            socket.emit('gameState', getRoomStateForPlayer(room, currentUserId, {
                isSpectator: true,
                spectatorPerspectiveOf: spec.perspectiveOf,
            }));
            callback?.({ success: true });
        });

        // Take control of an opposing card. controllerOriginal stores the
        // original owner so end-of-turn cleanup can revert it (when the
        // untilEndOfTurn flag is set).
        socket.on('takeControl', ({ instanceId, untilEndOfTurn }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const caster = getPlayerInRoom(room, currentUserId);
            if (!caster) return callback?.({ error: 'Not in room' });

            let card = null, owner = null, ownerIdx = -1;
            for (const p of room.players) {
                const i = (p.zones.battlefield || []).findIndex(c => c.instanceId === instanceId);
                if (i !== -1) { card = p.zones.battlefield[i]; owner = p; ownerIdx = i; break; }
            }
            if (!card || !owner) return callback?.({ error: 'Card not on any battlefield' });
            if (owner.userId === caster.userId) return callback?.({ error: 'You already control it' });

            owner.zones.battlefield.splice(ownerIdx, 1);
            card.controllerOriginal = untilEndOfTurn ? owner.userId : null;
            caster.zones.battlefield.push(card);
            addAndBroadcastAction(io, room, currentUserId, 'takeControl', {
                cardName: card.name, from: owner.username, untilEndOfTurn: !!untilEndOfTurn,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Tutor with destination-side options. Same as tutorCard but supports
        // tapped/counters/faceDown when the destination is battlefield.
        socket.on('tutorCardWithOptions', ({ instanceId, toZone, shuffle, libraryPosition, tapped, counters, faceDown }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            const idx = player.zones.library.findIndex(c => c.instanceId === instanceId);
            if (idx === -1) return callback?.({ error: 'Card not in your library' });
            const [card] = player.zones.library.splice(idx, 1);
            const dest = toZone || 'hand';
            if (dest !== 'battlefield') {
                card.tapped = false; card.x = 0; card.y = 0;
            } else {
                if (typeof tapped === 'boolean') card.tapped = tapped;
                if (counters && typeof counters === 'object') {
                    card.counters = { ...(card.counters || {}), ...counters };
                }
                if (typeof faceDown === 'boolean') card.faceDown = faceDown;
            }
            if (dest === 'library') {
                const pos = typeof libraryPosition === 'number'
                    ? Math.max(0, Math.min(libraryPosition, player.zones.library.length))
                    : 0;
                player.zones.library.splice(pos, 0, card);
            } else {
                player.zones[dest].push(card);
            }
            if (shuffle) shuffleArray(player.zones.library);
            addAndBroadcastAction(io, room, currentUserId, 'tutor', {
                cardName: card.name, toZone: dest, shuffled: !!shuffle,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Client-side watchdog: if a client hasn't received a gameState in a
        // while, it pokes this to get a fresh full state. No mutation, no
        // snapshot, no action log — just a one-off full broadcast to this
        // socket.
        socket.on('requestState', (callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (isSpectator) {
                const spec = getSpectatorInRoom(room, currentUserId);
                socket.emit('gameState', getRoomStateForPlayer(room, currentUserId, {
                    isSpectator: true,
                    spectatorPerspectiveOf: spec?.perspectiveOf || null,
                }));
            } else {
                socket.emit('gameState', getRoomStateForPlayer(room, currentUserId));
            }
            callback?.({ success: true });
        });

        // Set a custom skin on a single card instance (visible to everyone).
        // `side` can be 'front' (default) or 'back' — the back side applies
        // only to DFC cards. We don't fail if there is no back; it just
        // stores a value that isn't rendered anywhere.
        socket.on('setCardSkin', ({ instanceId, skinUrl, side }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const card = findCardAnywhere(room, instanceId);
            if (!card) return callback?.({ error: 'Card not found' });
            // Only the card's owner can change its art (cards in shared piles
            // can be edited by anyone).
            let owner = null;
            for (const p of room.players) {
                for (const zoneName of Object.keys(p.zones || {})) {
                    const zone = p.zones[zoneName];
                    if (Array.isArray(zone) && zone.some(c => c.instanceId === instanceId)) {
                        owner = p;
                        break;
                    }
                }
                if (owner) break;
            }
            if (owner && owner.userId !== currentUserId) {
                return callback?.({ error: 'Only the card owner can change art' });
            }
            if (side === 'back') card.backSkinUrl = skinUrl || null;
            else card.skinUrl = skinUrl || null;
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // Set a custom skin on ALL cards with the same scryfallId across all
        // zones of the requesting player. Used for "apply to all copies".
        socket.on('setCardSkinAll', ({ scryfallId, skinUrl, side }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            const player = getPlayerInRoom(room, currentUserId);
            if (!player) return callback?.({ error: 'Not in room' });
            let count = 0;
            for (const zoneName of Object.keys(player.zones || {})) {
                const zone = player.zones[zoneName];
                if (!Array.isArray(zone)) continue;
                for (const card of zone) {
                    if (card.scryfallId === scryfallId) {
                        if (side === 'back') card.backSkinUrl = skinUrl || null;
                        else card.skinUrl = skinUrl || null;
                        count++;
                    }
                }
            }
            broadcastRoomState(io, room);
            callback?.({ success: true, count });
        });

        // Save cosmetic settings (skin, foil, textless) to the deck so
        // they load automatically next time. Updates every card entry
        // with the matching scryfallId across commanders / companions /
        // mainboard / sideboard. Each field is only overwritten when a
        // value for it is present in the payload (undefined = leave as-is),
        // so the in-game "Save skin only" button keeps working while a
        // broader "Save all settings" button can hit everything at once.
        socket.on('saveSkinToDeck', async ({ deckId, scryfallId, skinUrl, backSkinUrl, foil, textless }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            try {
                const Deck = require('../models/Deck');
                const deck = await Deck.findById(deckId);
                if (!deck) return callback?.({ error: 'Deck not found' });
                let updated = 0;
                for (const section of ['commanders', 'companions', 'mainboard', 'sideboard']) {
                    for (const entry of (deck[section] || [])) {
                        if (entry.scryfallId !== scryfallId) continue;
                        if (skinUrl !== undefined) entry.skinUrl = skinUrl || null;
                        if (backSkinUrl !== undefined) entry.backSkinUrl = backSkinUrl || null;
                        if (foil !== undefined) entry.foil = foil || null;
                        if (textless !== undefined) entry.textless = !!textless;
                        updated++;
                    }
                }
                if (updated > 0) {
                    deck.updatedAt = new Date();
                    await deck.save();
                }
                callback?.({ success: true, updated });
            } catch (err) {
                callback?.({ error: err.message });
            }
        });

        // ─── SEALED / DRAFT ──────────────────────────────────────────────
        console.log('[socket] registering draft/sealed handlers for', socket.id);
        const { generatePack, generateSealedPool } = require('../services/packGenerator');

        // Debug: log any draft/sealed events that arrive
        socket.onAny((eventName, ...args) => {
            if (eventName.startsWith('draft:') || eventName.startsWith('sealed:')) {
                console.log('[socket] draft/sealed event received:', eventName, 'from', socket.id);
            }
        });

        // sealed:start — host generates sealed pools for all players
        socket.on('sealed:start', async ({ setCode, packCount }, callback) => {
            console.log('[sealed:start]', { setCode, packCount, currentUserId });
            const room = getRoom(currentRoom);
            if (!room) { console.log('[sealed:start] no room'); return; }
            const host = room.players[0];
            if (!host || host.userId !== currentUserId) {
                return typeof callback === 'function' && callback({ error: 'Only host can start sealed' });
            }
            try {
                const pools = {};
                for (const p of room.players) {
                    const result = await generateSealedPool(setCode, packCount || 6);
                    pools[p.userId] = result.pool;
                }
                room.draftState = {
                    mode: 'sealed',
                    phase: 'building',
                    setCode,
                    pools,
                    decks: {},
                    submitted: {},
                };
                // Send each player their pool privately
                for (const p of room.players) {
                    if (p.socketId) {
                        io.to(p.socketId).emit('sealed:pool', { pool: pools[p.userId] });
                    }
                }
                broadcastRoomState(io, room);
                typeof callback === 'function' && callback({ ok: true });
            } catch (err) {
                console.error('[sealed:start]', err);
                typeof callback === 'function' && callback({ error: err.message });
            }
        });

        // sealed:submitDeck — player finalizes their sealed deck
        socket.on('sealed:submitDeck', ({ main, sideboard }) => {
            const room = getRoom(currentRoom);
            if (!room?.draftState) return;
            room.draftState.decks[currentUserId] = { main, sideboard };
            room.draftState.submitted[currentUserId] = true;
            const allDone = room.players.every(p => room.draftState.submitted[p.userId]);
            if (allDone) {
                room.draftState.phase = 'complete';
                // Load each player's submitted deck into their zones
                loadDraftDecks(room);
            }
            broadcastRoomState(io, room);
        });

        // draft:start — host starts a draft
        socket.on('draft:start', async ({ setCode, packsPerPlayer, pickTimeSec }, callback) => {
            console.log('[draft:start]', { setCode, packsPerPlayer, currentUserId });
            const room = getRoom(currentRoom);
            if (!room) { console.log('[draft:start] no room'); return; }
            const host = room.players[0];
            if (!host || host.userId !== currentUserId) {
                return typeof callback === 'function' && callback({ error: 'Only host can start draft' });
            }
            try {
                const numPacks = packsPerPlayer || 3;
                const seatOrder = room.players.map(p => p.userId);
                console.log('[draft:start] generating', numPacks * seatOrder.length, 'packs for', seatOrder.length, 'players');
                // Generate all packs upfront
                const allPacks = {}; // round → playerId → pack
                for (let round = 0; round < numPacks; round++) {
                    allPacks[round] = {};
                    for (const pid of seatOrder) {
                        allPacks[round][pid] = await generatePack(setCode);
                    }
                    console.log('[draft:start] round', round, 'generated');
                }
                console.log('[draft:start] all packs generated, setting state');
                room.draftState = {
                    mode: 'draft',
                    phase: 'picking',
                    setCode,
                    round: 0,
                    pickNumber: 0,
                    totalRounds: numPacks,
                    seatOrder,
                    // Current pack in front of each player
                    currentPacks: { ...allPacks[0] },
                    // All generated packs by round (for opening next rounds)
                    allPacks,
                    picks: Object.fromEntries(seatOrder.map(id => [id, []])),
                    submitted: {}, // who has picked this round
                    passDirection: 'left', // left for round 0, alternates
                    pickTimeSec: pickTimeSec || 60,
                    decks: {},
                };
                // Send each player their first pack (isNewPack = true for opening animation)
                for (const p of room.players) {
                    if (p.socketId) {
                        io.to(p.socketId).emit('draft:pack', {
                            pack: room.draftState.currentPacks[p.userId],
                            round: 0, pickNumber: 0,
                            totalRounds: numPacks,
                            isNewPack: true,
                            setCode,
                        });
                    }
                }
                broadcastRoomState(io, room);
                typeof callback === 'function' && callback({ ok: true });
            } catch (err) {
                console.error('[draft:start]', err);
                typeof callback === 'function' && callback({ error: err.message });
            }
        });

        // draft:pick — player picks a card from their current pack
        socket.on('draft:pick', ({ cardIndex }) => {
            const room = getRoom(currentRoom);
            if (!room?.draftState || room.draftState.mode !== 'draft' || room.draftState.phase !== 'picking') return;
            const ds = room.draftState;
            const pack = ds.currentPacks[currentUserId];
            if (!pack || ds.submitted[currentUserId]) return; // already picked or no pack

            // Pick the card
            const picked = pack.splice(cardIndex, 1)[0];
            if (!picked) return;
            ds.picks[currentUserId].push(picked);
            ds.submitted[currentUserId] = true;

            // Notify the picker
            const playerSocket = room.players.find(p => p.userId === currentUserId)?.socketId;
            if (playerSocket) {
                io.to(playerSocket).emit('draft:picked', { card: picked, picks: ds.picks[currentUserId] });
            }

            // Check if ALL players have picked
            const allPicked = ds.seatOrder.every(id => ds.submitted[id]);
            if (!allPicked) {
                broadcastRoomState(io, room);
                return;
            }

            // All picked — pass packs
            ds.submitted = {};
            ds.pickNumber++;

            // Check if current round's packs are empty
            let isNewRound = false;
            const anyPacksLeft = ds.seatOrder.some(id => ds.currentPacks[id]?.length > 0);
            if (!anyPacksLeft) {
                // Move to next round
                ds.round++;
                if (ds.round >= ds.totalRounds) {
                    // Draft complete — move to building phase
                    ds.phase = 'building';
                    ds.currentPacks = {};
                    // Send each player their full picks as their pool
                    for (const p of room.players) {
                        if (p.socketId) {
                            io.to(p.socketId).emit('sealed:pool', { pool: ds.picks[p.userId] });
                        }
                    }
                    broadcastRoomState(io, room);
                    return;
                }
                // Open next round's packs, reverse direction
                ds.passDirection = ds.passDirection === 'left' ? 'right' : 'left';
                ds.pickNumber = 0;
                ds.currentPacks = { ...ds.allPacks[ds.round] };
                isNewRound = true;
            } else {
                // Pass remaining packs to the next player
                const order = ds.seatOrder;
                const newPacks = {};
                for (let i = 0; i < order.length; i++) {
                    const fromIdx = i;
                    const toIdx = ds.passDirection === 'left'
                        ? (i + 1) % order.length
                        : (i - 1 + order.length) % order.length;
                    newPacks[order[toIdx]] = ds.currentPacks[order[fromIdx]];
                }
                ds.currentPacks = newPacks;
                isNewRound = false;
            }

            // Send each player their new pack
            for (const p of room.players) {
                if (p.socketId && ds.currentPacks[p.userId]) {
                    io.to(p.socketId).emit('draft:pack', {
                        pack: ds.currentPacks[p.userId],
                        round: ds.round, pickNumber: ds.pickNumber,
                        totalRounds: ds.totalRounds,
                        isNewPack: isNewRound,
                        setCode: ds.setCode,
                    });
                }
            }
            broadcastRoomState(io, room);
        });

        // draft:submitDeck — reuse sealed submit for draft building phase
        socket.on('draft:submitDeck', ({ main, sideboard }) => {
            const room = getRoom(currentRoom);
            if (!room?.draftState) return;
            room.draftState.decks[currentUserId] = { main, sideboard };
            room.draftState.submitted[currentUserId] = true;
            const allDone = room.players.every(p => room.draftState.submitted[p.userId]);
            if (allDone) {
                room.draftState.phase = 'complete';
                loadDraftDecks(room);
            }
            broadcastRoomState(io, room);
        });

        // draft:cancel — host cancels an in-progress draft/sealed
        socket.on('draft:cancel', () => {
            const room = getRoom(currentRoom);
            if (!room) return;
            if (room.players[0]?.userId !== currentUserId) return;
            room.draftState = null;
            broadcastRoomState(io, room);
        });

        // ─── TOURNAMENT BRACKET ─────────────────────────────────────────

        // tournament:start — host starts a tournament bracket after decks are built
        socket.on('tournament:start', () => {
            const room = getRoom(currentRoom);
            if (!room) return;
            if (room.players[0]?.userId !== currentUserId) return;
            const bracket = generateBracket(room.players);
            if (!room.draftState) room.draftState = { mode: 'tournament', phase: 'complete' };
            room.draftState.tournament = bracket;
            // Mark first round matches as active
            for (const m of bracket.rounds[0]) {
                if (m.player1 && m.player2 && m.status === 'pending') m.status = 'active';
            }
            broadcastRoomState(io, room);
            addAndBroadcastAction(io, room, null, 'tournament', {
                message: `Tournament started! ${room.players.length} players, ${bracket.rounds.length} rounds.`,
            });
        });

        // tournament:reportResult — report a match result (host or either player in the match)
        socket.on('tournament:reportResult', ({ matchId, winnerId }) => {
            const room = getRoom(currentRoom);
            if (!room?.draftState?.tournament) return;
            const t = room.draftState.tournament;
            // Find the match
            let match = null;
            let roundIdx = -1;
            for (let r = 0; r < t.rounds.length; r++) {
                const found = t.rounds[r].find(m => m.id === matchId);
                if (found) { match = found; roundIdx = r; break; }
            }
            if (!match || match.status === 'done') return;
            // Validate: only host or a player in the match can report
            const isHost = room.players[0]?.userId === currentUserId;
            const isInMatch = match.player1?.userId === currentUserId || match.player2?.userId === currentUserId;
            if (!isHost && !isInMatch) return;
            // Validate winner is in the match
            if (winnerId !== match.player1?.userId && winnerId !== match.player2?.userId) return;

            match.winner = winnerId;
            match.status = 'done';
            const winnerName = match.player1?.userId === winnerId ? match.player1.username : match.player2.username;
            const loserName = match.player1?.userId === winnerId ? match.player2.username : match.player1.username;

            // Advance bracket
            advanceBracket(t.rounds);
            t.currentRound = findCurrentRound(t.rounds);

            // Activate newly ready matches in the current round
            for (const m of t.rounds[t.currentRound] || []) {
                if (m.player1 && m.player2 && m.status === 'pending') m.status = 'active';
            }

            // Check if tournament is over (finals decided)
            const finalMatch = t.rounds[t.rounds.length - 1]?.[0];
            if (finalMatch?.winner) {
                t.champion = finalMatch.winner;
                const champName = finalMatch.player1?.userId === finalMatch.winner ? finalMatch.player1.username : finalMatch.player2.username;
                addAndBroadcastAction(io, room, null, 'tournament', {
                    message: `${champName} wins the tournament!`,
                });
                // Fire victory animation for the champion
                io.to(currentRoom).emit('victory', { username: champName });
            } else {
                addAndBroadcastAction(io, room, null, 'tournament', {
                    message: `${winnerName} defeats ${loserName} in round ${roundIdx + 1}!`,
                });
            }

            broadcastRoomState(io, room);
        });

        // ─── SHARED PILES ────────────────────────────────────────────────
        // Any player can create a pile, name it, put cards in it, pull cards
        // out. Deleting a pile sends its cards to the creator's hand (or the
        // first player's hand if creator isn't present).

        socket.on('createPile', ({ name, private: isPrivate, x, z }, callback) => {
            const room = getRoom(currentRoom);
            if (!room) return callback?.({ error: 'Not in a room' });
            if (!room.piles) room.piles = [];
            const player = getPlayerInRoom(room, currentUserId);
            const id = `pile_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
            const pileName = (typeof name === 'string' && name.trim()) ? name.trim() : `Pile ${room.piles.length + 1}`;
            const pile = {
                id,
                name: pileName,
                cards: [],
                createdBy: currentUserId,
                createdByName: player?.username || null,
                private: !!isPrivate,
            };
            // Where it sits on the 3d table (world cm); unset = automatic.
            const px = Number(x), pz = Number(z);
            if (isFinite(px) && isFinite(pz)) { pile.x = Math.max(-400, Math.min(400, px)); pile.z = Math.max(-400, Math.min(400, pz)); }
            room.piles.push(pile);
            addAndBroadcastAction(io, room, currentUserId, 'createPile', { name: pileName, private: pile.private });
            broadcastRoomState(io, room);
            callback?.({ success: true, pileId: id });
        });

        // Toggle pile privacy. Only the pile creator can change this.
        socket.on('setPilePrivate', ({ pileId, private: isPrivate }, callback) => {
            const room = getRoom(currentRoom);
            if (!room?.piles) return callback?.({ error: 'Not in a room' });
            const pile = room.piles.find(p => p.id === pileId);
            if (!pile) return callback?.({ error: 'Pile not found' });
            if (pile.createdBy && pile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile creator can change privacy' });
            }
            pile.private = !!isPrivate;
            addAndBroadcastAction(io, room, currentUserId, 'setPilePrivate', { name: pile.name, private: pile.private });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('deletePile', ({ pileId, returnTo }, callback) => {
            const room = getRoom(currentRoom);
            if (!room?.piles) return callback?.({ error: 'Not in a room' });
            const idx = room.piles.findIndex(p => p.id === pileId);
            if (idx === -1) return callback?.({ error: 'Pile not found' });
            const pile = room.piles[idx];
            if (pile.private && pile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can delete a private pile' });
            }
            // Return cards to a player's hand. Default: pile creator, fall back
            // to the caller, fall back to the first player.
            const ownerId = returnTo || pile.createdBy || currentUserId;
            const owner = getPlayerInRoom(room, ownerId) || room.players[0];
            if (owner && pile.cards.length > 0) {
                if (!owner.zones.hand) owner.zones.hand = [];
                owner.zones.hand.push(...pile.cards);
            }
            room.piles.splice(idx, 1);
            addAndBroadcastAction(io, room, currentUserId, 'deletePile', {
                name: pile.name,
                cardCount: pile.cards.length,
                returnedTo: owner?.username || null,
            });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('renamePile', ({ pileId, name }, callback) => {
            const room = getRoom(currentRoom);
            if (!room?.piles) return callback?.({ error: 'Not in a room' });
            const pile = room.piles.find(p => p.id === pileId);
            if (!pile) return callback?.({ error: 'Pile not found' });
            if (pile.private && pile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can rename a private pile' });
            }
            const newName = (typeof name === 'string' && name.trim()) ? name.trim() : pile.name;
            const oldName = pile.name;
            pile.name = newName;
            if (oldName !== newName) {
                addAndBroadcastAction(io, room, currentUserId, 'renamePile', { oldName, newName });
            }
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        socket.on('shufflePile', ({ pileId }, callback) => {
            const room = getRoom(currentRoom);
            if (!room?.piles) return callback?.({ error: 'Not in a room' });
            const pile = room.piles.find(p => p.id === pileId);
            if (!pile) return callback?.({ error: 'Pile not found' });
            if (pile.private && pile.createdBy !== currentUserId) {
                return callback?.({ error: 'Only the pile owner can shuffle a private pile' });
            }
            shuffleArray(pile.cards);
            addAndBroadcastAction(io, room, currentUserId, 'shufflePile', { name: pile.name });
            broadcastRoomState(io, room);
            callback?.({ success: true });
        });

        // ─── DISCONNECT ─────────────────────────────────────────────────
        socket.on('disconnect', () => {
            if (!currentRoom) return;
            const room = getRoom(currentRoom);
            if (!room) return;

            if (isSpectator) {
                // Drop spectator on disconnect — no reconnect state to preserve.
                room.spectators = (room.spectators || []).filter(s => s.userId !== currentUserId);
            } else {
                const player = getPlayerInRoom(room, currentUserId);
                if (player) player.socketId = null;
            }
            room.lastOnlineAt = Date.now();

            broadcastRoomState(io, room);

            // If all players disconnected, keep room alive for reconnect but stop auto-save
            if (room.players.every(p => !p.socketId)) {
                stopAutoSave(currentRoom);
                // Save one final time
                GameRoom.findOneAndUpdate({ roomCode: currentRoom }, room, { upsert: true }).catch(() => {});
            }
        });
    });
};
