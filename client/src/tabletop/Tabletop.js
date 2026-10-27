import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import socket from '../socket';
import TableView from './TableView';
import HandDock from './HandDock';
import DrawTools from './DrawTools';
import ContextMenu from '../components/ContextMenu';
import CardHoverPreview from '../components/CardHoverPreview';
import Icon from '../components/Icons';
import { buildCardMenu } from './menus';
import { MAT_PRESETS, proxied } from './engine/textures';
import { mats, matImageUrl } from '../api';
import { ZONE_LABELS } from './layout';
import { fmtNum } from '../utils';
import * as sfx from '../sfx';
import './tabletop.css';

const COMMANDER_FORMATS = new Set(['commander', 'brawl', 'oathbreaker']);
const MAT_KEY = 'mtg_tabletop_mat';

function fmtTimer(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function typing() {
    const a = document.activeElement;
    const tag = (a?.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || a?.isContentEditable;
}

function modalOpen() {
    return !!document.querySelector('.modal-overlay, .modal, .dialog-overlay, .card-maximized-overlay');
}

function readSavedMat() {
    try { return JSON.parse(localStorage.getItem(MAT_KEY) || 'null'); } catch (_) { return null; }
}

export default function Tabletop({ gameState, user, isSpectator, isTouch, selectedIds, onSelectionChange, a }) {
    const host = useRef(null);
    const viewRef = useRef(null);
    const handRef = useRef(null);
    const plateRefs = useRef(new Map());
    const cursorBox = useRef(null);
    const boxEl = useRef(null);
    const [hover, setHover] = useState(null);
    const [menu, setMenu] = useState(null);
    const [zoneOpen, setZoneOpen] = useState(null);
    const [helpOpen, setHelpOpen] = useState(false);
    const [matOpen, setMatOpen] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const [dropTarget, setDropTarget] = useState(null);
    const [dragging, setDragging] = useState(false);
    const [selectMode, setSelectMode] = useState(false);
    const [drawOn, setDrawOn] = useState(false);
    // Hand cards on their way to the table: gone from the hand at once, back
    // only if the server refuses the move.
    const [handOut, setHandOut] = useState(() => new Set());
    const markHandOut = useCallback((id, out) => setHandOut(prev => {
        const next = new Set(prev);
        if (out) next.add(id); else next.delete(id);
        return next;
    }), []);
    const onPen = useCallback((pen) => viewRef.current?.setPen(pen), []);
    const moreRef = useRef(null);
    const moreBtnRef = useRef(null);
    // The More panel closes on any click outside it (and after a tile).
    useEffect(() => {
        if (!moreOpen) return;
        const down = (e) => {
            if (moreRef.current?.contains(e.target) || moreBtnRef.current?.contains(e.target)) return;
            setMoreOpen(false);
        };
        window.addEventListener('pointerdown', down, true);
        return () => window.removeEventListener('pointerdown', down, true);
    }, [moreOpen]);
    const MoreTile = useCallback(({ icon, label, onClick, keep }) => (
        <button className="tt-more-tile" onClick={(e) => { if (!keep) setMoreOpen(false); onClick(e); }}>
            <Icon name={icon} size={18} /><span>{label}</span>
        </button>
    ), []);
    const [fps, setFps] = useState(null);
    const compact = isTouch && Math.min(window.innerWidth, window.innerHeight) < 760;

    const players = gameState.players || [];
    const me = players.find(p => p.userId === user.id) || null;
    const meRef = useRef(me); meRef.current = me;
    const stateRef = useRef(gameState); stateRef.current = gameState;
    const aRef = useRef(a); aRef.current = a;
    const hasCommanderZone = COMMANDER_FORMATS.has(gameState.settings?.format || 'commander');
    const myTurn = players[gameState.turnIndex]?.userId === user.id;
    const turnPlayer = players[gameState.turnIndex];

    // ─── mount the 3d view ─────────────────────────────────────────────
    useEffect(() => {
        const view = new TableView(host.current, {
            socket,
            touch: isTouch,
            callbacks: {
                onHover: (hit, x, y) => setHover(hit ? { hit, x, y } : null),
                onMenu: (hit, x, y) => openMenuFor(hit, x, y),
                onSelection: (ids) => onSelectionChangeRef.current(ids),
                onPileClick: (hit, x, y) => pileClick(hit, x, y),
                onOpenCard: (card) => card && aRef.current.maximize(card),
                onAction: (name, ids) => act(name, ids),
                onBox: (r) => {
                    const el = boxEl.current;
                    if (!el) return;
                    if (!r) { el.style.display = 'none'; return; }
                    const host0 = host.current.getBoundingClientRect();
                    el.style.display = 'block';
                    el.style.left = `${Math.min(r.x0, r.x1) - host0.left}px`;
                    el.style.top = `${Math.min(r.y0, r.y1) - host0.top}px`;
                    el.style.width = `${Math.abs(r.x1 - r.x0)}px`;
                    el.style.height = `${Math.abs(r.y1 - r.y0)}px`;
                },
                onDropTarget: (t) => setDropTarget(t),
                onDragState: (d) => { setDragging(d); if (!d) handRef.current?.endDrag(); },
                isOverHand: (x, y) => !!handRef.current?.contains(x, y),
                interceptClick: (hit) => resolvePending(hit),
                onHandOut: (id, out) => markHandOutRef.current(id, out),
                onInteract: () => setMenu(null),
                onFrame: () => placeOverlays(),
                sfx: (name) => sfx.play(name === 'place' ? 'move' : name),
            },
        });
        viewRef.current = view;
        window.__table = view;
        view.engine.afterRender.add(placeOverlays);
        const fpsTimer = setInterval(() => { if (showFps.current) setFps({ ...view.engine.stats }); }, 500);
        return () => { clearInterval(fpsTimer); view.dispose(); viewRef.current = null; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const markHandOutRef = useRef(markHandOut);
    markHandOutRef.current = markHandOut;
    const onSelectionChangeRef = useRef(onSelectionChange);
    onSelectionChangeRef.current = (ids) => {
        const cur = selectedIdsRef.current;
        if (cur.size === ids.length && ids.every(id => cur.has(id))) return;
        onSelectionChange(new Set(ids));
    };
    const selectedIdsRef = useRef(selectedIds);
    selectedIdsRef.current = selectedIds;
    const showFps = useRef(false);

    // Game state → scene.
    useEffect(() => {
        viewRef.current?.setState(gameState, { meId: user.id, isSpectator });
        placeOverlays();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [gameState, user.id, isSpectator]);

    // Selection changed outside (selection bar, Esc) → scene.
    useEffect(() => {
        const v = viewRef.current;
        if (!v) return;
        const same = v.selection.size === selectedIds.size && [...selectedIds].every(id => v.selection.has(id));
        if (!same) v.setSelection([...selectedIds]);
    }, [selectedIds]);

    useEffect(() => { if (viewRef.current) viewRef.current.selectMode = selectMode; }, [selectMode]);


    // Your saved mat follows you to every table.
    useEffect(() => {
        if (!me || isSpectator) return;
        const saved = readSavedMat();
        const cur = me.mat || {};
        if (saved && (saved.preset !== cur.preset || (saved.image || null) !== (cur.image || null) || (saved.sleeve || null) !== (cur.sleeve || null))) {
            socket.emit('setMat', saved);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [!!me, gameState.roomCode]);

    // ─── overlays that follow the 3d scene (no react renders per frame) ──
    const placeOverlays = useCallback(() => {
        const v = viewRef.current;
        if (!v) return;
        for (const s of v.seatAnchors()) {
            const el = plateRefs.current.get(s.userId);
            if (!el) continue;
            const scale = Math.max(0.6, Math.min(1.15, 160 / Math.max(1, s.dist)));
            el.style.display = s.visible ? '' : 'none';
            el.style.transform = `translate(${s.x}px, ${s.y}px) translate(-50%, -50%) scale(${scale})`;
        }
        const box = cursorBox.current;
        if (box) {
            const list = v.remoteCursors();
            const seen = new Set();
            for (const c of list) {
                seen.add(c.userId);
                let el = box.querySelector(`[data-u="${c.userId}"]`);
                if (!el) {
                    el = document.createElement('div');
                    el.className = 'tt-rcursor';
                    el.dataset.u = c.userId;
                    box.appendChild(el);
                }
                el.textContent = c.username;
                el.style.setProperty('--c', c.color);
                el.style.transform = `translate(${c.x}px, ${c.y}px)`;
            }
            for (const el of [...box.children]) if (!seen.has(el.dataset.u)) el.remove();
        }
    }, []);

    // ─── actions ───────────────────────────────────────────────────────
    const findCard = (id) => {
        for (const p of stateRef.current.players || []) {
            const c = (p.zones?.battlefield || []).find(x => x.instanceId === id);
            if (c) return { card: c, owner: p };
        }
        return null;
    };

    const act = useCallback((name, ids) => {
        const v = viewRef.current;
        ids = (ids || v?.targets() || []).filter(id => findCard(id));
        if (!ids.length && !['draw', 'untapAll', 'undo', 'endTurn'].includes(name)) return;
        const cards = ids.map(id => findCard(id).card);
        switch (name) {
            case 'tap': {
                const anyUntapped = cards.some(c => !c.tapped);
                socket.emit('bulkTap', { instanceIds: ids, tapped: anyUntapped }, v.optimistic(ids, { patch: { tapped: anyUntapped } }));
                sfx.play(anyUntapped ? 'tap' : 'untap');
                break;
            }
            case 'flip':
                for (const c of cards) {
                    const patch = c.backImageUri ? { flipped: !c.flipped } : { faceDown: !c.faceDown };
                    socket.emit(c.backImageUri ? 'flipCard' : 'toggleFaceDown', { instanceId: c.instanceId }, v.optimistic([c.instanceId], { patch }));
                }
                sfx.play('flip');
                break;
            case 'graveyard': case 'exile': case 'hand':
                // Cards go to their owner's zone (the player whose mat they're on).
                groupByOwner(ids).forEach((list, owner) => socket.emit('bulkMove', { instanceIds: list, toZone: name, targetPlayerId: owner }, v.sendTo(list, name)));
                sfx.play('move');
                break;
            case 'libraryTop': case 'libraryBottom':
                groupByOwner(ids).forEach((list, owner) => socket.emit('bulkMove', { instanceIds: list, toZone: 'library', targetPlayerId: owner, ...(name === 'libraryTop' ? { libraryPosition: 'top' } : {}) }, v.sendTo(list, 'library')));
                sfx.play('move');
                break;
            case 'counter+': case 'counter-': {
                for (const c of cards) {
                    const keys = Object.keys(c.counters || {}).filter(k => c.counters[k]);
                    const key = keys.length === 1 ? keys[0] : (keys.includes('+1/+1') || !keys.length ? '+1/+1' : keys[0]);
                    socket.emit('setCardCounter', { instanceId: c.instanceId, counter: key, value: name === 'counter+' ? 1 : -1, mode: 'add' });
                }
                sfx.play('counter');
                break;
            }
            case 'gather': gather(ids, false); break;
            case 'spread': gather(ids, true); break;
            default: break;
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Untap everything of mine, shown at once.
    function untapAll() {
        const v = viewRef.current;
        const mine = (meRef.current?.zones?.battlefield || []).filter(c => c.tapped).map(c => c.instanceId);
        if (v && mine.length) socket.emit('untapAll', v.optimistic(mine, { patch: { tapped: false } }));
        else socket.emit('untapAll');
        sfx.play('untap');
    }

    function groupByOwner(ids) {
        const m = new Map();
        for (const id of ids) {
            const f = findCard(id);
            if (!f) continue;
            if (!m.has(f.owner.userId)) m.set(f.owner.userId, []);
            m.get(f.owner.userId).push(id);
        }
        return m;
    }

    // G: pile the selection up on the first card; Shift+G: lay it out in a row.
    function gather(ids, spread) {
        groupByOwner(ids).forEach((list, owner) => {
            const cards = list.map(id => findCard(id).card).sort((x, y) => (x.zIndex || 0) - (y.zIndex || 0));
            const base = cards[0];
            if (!base || base.px == null) return;
            const moves = cards.map((c, i) => spread
                ? { instanceId: c.instanceId, px: base.px + (i - (cards.length - 1) / 2) * 7.2, py: base.py }
                : { instanceId: c.instanceId, px: base.px, py: base.py - i * 0.9 });
            const v = viewRef.current;
            const acks = moves.map(m => { const w = v.matWorld(owner, m.px, m.py); return w ? v.intent([m.instanceId], { pos: w }) : null; });
            v.resync();
            socket.emit('placeCards', { moves }, (res) => acks.forEach(a => a?.(res)));
        });
        sfx.play('pile');
    }

    // Picking a target for "Attach to…", "Declare attack…", "Reveal to…".
    function resolvePending(hit) {
        const pa = aRef.current.pendingAction;
        if (!pa) return false;
        if (hit.kind === 'card' && hit.card && pa.type === 'attach') { aRef.current.resolvePendingCard(hit.card); return true; }
        const ownerId = hit.ownerId;
        const p = ownerId && (stateRef.current.players || []).find(x => x.userId === ownerId);
        if (p && pa.type !== 'attach') { aRef.current.resolvePendingPlayer(p); return true; }
        return true;
    }

    // ─── menus ─────────────────────────────────────────────────────────
    const cardMenuItems = (card, zone, owner) => {
        const A = aRef.current;
        const items = buildCardMenu({
            card, zone, player: owner, userId: user.id, isOwner: owner.userId === user.id,
            hasCommanderZone, piles: stateRef.current.piles || [],
            onMaximizeCard: A.maximize,
            onCastForetold: A.castForetold, onCastFromZone: A.castFromZone, onForetellCard: A.foretell,
            onStartPendingAction: A.startPending, onShowCardFieldEditor: A.cardFieldEditor,
            onCloneCard: A.cloneCard, onTakeControl: A.takeControl, optimisticUpdateCard: A.optimisticUpdateCard,
            setCounterModal: ({ card: c }) => A.counterModal(c), setNoteEditor: A.noteEditor,
        });
        // Display rows only mean something on the 2d board.
        return items.filter(it => !(it.label || '').startsWith('Display in:'));
    };

    function openMenuFor(hit, x, y) {
        if (isSpectator) { if (hit?.card && !hit.card.hiddenFace) aRef.current.maximize(hit.card); return; }
        const st = stateRef.current;
        const A = aRef.current;
        const owner = hit?.ownerId ? st.players.find(p => p.userId === hit.ownerId) : null;
        let items = [];
        if (hit?.kind === 'card' && hit.zone === 'battlefield' && hit.card && owner) {
            const v = viewRef.current;
            const ids = v.targets();
            if (ids.length > 1) {
                items = [
                    { label: `${ids.length} cards selected`, onClick: () => {}, disabled: true },
                    { label: 'Tap / untap  (T)', onClick: () => act('tap', ids) },
                    { label: 'Flip  (F)', onClick: () => act('flip', ids) },
                    { label: 'Pile up  (G)', onClick: () => act('gather', ids) },
                    { label: 'Spread out  (Shift+G)', onClick: () => act('spread', ids) },
                    { divider: true },
                    { label: 'To graveyard  (Del)', onClick: () => act('graveyard', ids) },
                    { label: 'To exile  (X)', onClick: () => act('exile', ids) },
                    { label: 'To hand  (H)', onClick: () => act('hand', ids) },
                    { label: 'To top of library  (L)', onClick: () => act('libraryTop', ids) },
                    { label: 'To bottom of library', onClick: () => act('libraryBottom', ids) },
                    { divider: true },
                    { label: '+1 counter each  (+)', onClick: () => act('counter+', ids) },
                    { label: 'Clone each', onClick: () => ids.forEach(id => socket.emit('cloneCard', { instanceId: id })) },
                ];
            } else if (hit.card.hiddenFace) {
                items = [
                    { label: 'Tap / untap', onClick: () => act('tap', [hit.id]) },
                    { label: 'Add counter...', onClick: () => A.counterModal(hit.card) },
                    { label: 'Take control (until end of turn)', onClick: () => A.takeControl(hit.card, true) },
                ];
            } else {
                items = cardMenuItems(hit.card, 'battlefield', owner);
            }
        } else if (hit?.kind === 'card' && hit.zone === 'stack') {
            items = [
                { label: `View: ${hit.card?.name || ''}`, onClick: () => A.maximize(hit.card) },
                { label: 'Resolve (pop the stack)', onClick: () => socket.emit('stackPop') },
                { label: 'Clear the stack', onClick: () => socket.emit('stackClear'), danger: true },
            ];
        } else if (hit?.kind === 'pile' && sharedPileOf(hit.zone)) {
            items = sharedPileMenu(sharedPileOf(hit.zone));
        } else if (hit?.kind === 'pile' && owner) {
            items = pileMenu(hit, owner);
        } else if (hit?.kind === 'mat' || hit?.kind === 'handFan') {
            items = [
                ...(owner && owner.userId !== user.id ? [{ label: `Look at ${owner.username}'s side`, onClick: () => viewRef.current.goPlayer(owner.userId) }] : []),
                { label: 'Back to my seat  (V)', onClick: () => viewRef.current.goHome() },
                { label: 'Whole table  (O)', onClick: () => viewRef.current.goOverview() },
                { divider: true },
                ...(owner ? [{ label: `${owner.username}: player menu...`, onClick: () => A.playerMenu({ preventDefault() {}, clientX: x, clientY: y }, owner) }] : []),
                ...(owner?.userId === user.id ? [
                    { label: 'Untap all  (U)', onClick: untapAll },
                    { label: 'Select all mine  (Ctrl+A)', onClick: selectAllMine },
                    { label: 'Customize mat & sleeves...', onClick: () => setMatOpen(true) },
                ] : []),
            ];
        } else {
            items = [
                { label: 'Back to my seat  (V)', onClick: () => viewRef.current.goHome() },
                { label: 'Whole table  (O)', onClick: () => viewRef.current.goOverview() },
                { divider: true },
                { label: 'Create token...', onClick: () => A.openSearch('token') },
                { label: 'Find any card...', onClick: () => A.openSearch('add') },
                { label: 'Roll dice / flip coin...', onClick: A.openDice },
                { label: 'New shared pile here', onClick: () => newPile(false, hit) },
                { label: 'New private pile here', onClick: () => newPile(true, hit) },
                { label: 'Draw on the table  (P)', onClick: () => setDrawOn(true) },
                { label: 'Untap all  (U)', onClick: untapAll },
            ];
        }
        if (items.length) setMenu({ x, y, items });
    }

    // A shared pile where you right-clicked (or in the middle), named.
    async function newPile(isPrivate, at) {
        const name = await aRef.current.promptText?.(isPrivate ? 'Name your private pile' : 'Name the shared pile', isPrivate ? 'Private pile' : 'Shared pile');
        if (name === null || name === undefined) return;
        const pos = at && typeof at.x === 'number' ? { x: at.x, z: at.z } : {};
        socket.emit('createPile', { name: String(name).trim() || undefined, private: isPrivate, ...pos });
        sfx.play('pile');
    }

    const sharedPileOf = (zone) => typeof zone === 'string' && zone.startsWith('pile:')
        ? (stateRef.current.piles || []).find(p => p.id === zone.slice(5)) : null;

    function sharedPileMenu(pile) {
        const items = [
            { label: `Open "${pile.name}" (${pile.count ?? pile.cards?.length ?? 0})`, onClick: () => setZoneOpen({ pileId: pile.id }) },
            { label: 'Draw the top card', onClick: () => { const c = (pile.cards || [])[pile.cards.length - 1]; if (c) socket.emit('moveCard', { instanceId: c.instanceId, fromZone: `pile:${pile.id}`, toZone: 'hand', targetPlayerId: user.id }); } },
            { label: 'Move the pile  (Shift+drag)', onClick: () => aRef.current.alert?.('Hold Shift and drag the pile to move it. A plain drag takes the top card.') },
            { label: 'Shuffle pile', onClick: () => { socket.emit('shufflePile', { pileId: pile.id }); sfx.play('shuffle'); } },
            { label: 'Rename...', onClick: async () => { const n = await aRef.current.promptText?.('Pile name', pile.name); if (n) socket.emit('renamePile', { pileId: pile.id, name: n }); } },
        ];
        if (pile.createdBy === user.id) items.push({ label: pile.private ? 'Make public' : 'Make private', onClick: () => socket.emit('setPilePrivate', { pileId: pile.id, private: !pile.private }) });
        items.push({ divider: true }, { label: 'Delete pile (cards back to owners)', danger: true, onClick: () => socket.emit('deletePile', { pileId: pile.id }) });
        return items;
    }

    function pileMenu(hit, owner) {
        const A = aRef.current;
        const mine = owner.userId === user.id;
        const zone = hit.zone;
        const label = ZONE_LABELS[zone] || zone;
        if (zone === 'library') {
            if (!mine) return [{ label: `${owner.username}'s library: ${hit.count} cards`, onClick: () => {}, disabled: true }];
            return [
                { label: 'Draw  (C)', onClick: () => { socket.emit('drawCards', { count: 1 }); sfx.play('draw'); } },
                { label: 'Draw face-down', onClick: () => socket.emit('drawCards', { count: 1, faceDown: true }) },
                { label: 'Draw X...', onClick: async () => { const n = await A.prompt('Draw how many?', '2'); if (n > 0) socket.emit('drawCards', { count: n }); } },
                { divider: true },
                { label: 'Scry...', onClick: A.scry },
                { label: 'Search (tutor)...', onClick: A.tutor },
                { label: 'View library', onClick: A.viewLibrary },
                { label: 'Shuffle', onClick: () => { socket.emit('shuffleLibrary'); sfx.play('shuffle'); } },
                { divider: true },
                { label: 'Mill 1', onClick: () => socket.emit('mill', { count: 1 }) },
                { label: 'Mill X...', onClick: async () => { const n = await A.prompt('Mill how many?', '3'); if (n > 0) socket.emit('mill', { count: n }); } },
                { label: 'Reveal top card', onClick: () => socket.emit('revealLibraryTop', {}, (res) => {
                    if (res?.error) A.alert?.(res.error);
                    else sfx.play('reveal');
                }) },
                { label: 'Exile top face-down', onClick: () => socket.emit('moveCard', { instanceId: '__top', fromZone: 'library', toZone: 'exile', faceDown: true }) },
            ];
        }
        const cards = owner.zones?.[zone] || [];
        const items = [{ label: `Open ${label} (${hit.count})`, onClick: () => setZoneOpen({ ownerId: owner.userId, zone }) }];
        const top = cards[cards.length - 1];
        if (top && !top.hiddenFace) {
            items.push({ divider: true }, ...cardMenuItems(top, zone, owner).map(it => it.label ? { ...it, label: it.label.startsWith('View:') ? `Top card — ${it.label}` : it.label } : it));
        }
        return items;
    }

    function pileClick(hit, x, y) {
        const shared = sharedPileOf(hit.zone);
        if (shared) { setZoneOpen({ pileId: shared.id }); return; }
        const owner = stateRef.current.players.find(p => p.userId === hit.ownerId);
        if (!owner) return;
        if (hit.zone === 'library') {
            if (owner.userId === user.id && !isSpectator) setMenu({ x, y, items: pileMenu(hit, owner) });
            return;
        }
        if (hit.count) setZoneOpen({ ownerId: owner.userId, zone: hit.zone });
    }

    function selectAllMine() {
        const mine = (meRef.current?.zones?.battlefield || []).map(c => c.instanceId);
        viewRef.current?.setSelection(mine);
    }

    // ─── keyboard ──────────────────────────────────────────────────────
    useEffect(() => {
        const down = (e) => {
            if (typing() || modalOpen()) return;
            const v = viewRef.current;
            if (!v) return;
            const k = e.key.toLowerCase();
            // Camera: WASD / arrows move, Q / E turn. Held keys, read each frame.
            if (k.startsWith('arrow') || (!e.ctrlKey && !e.metaKey && !e.altKey && 'wasdqe'.includes(k) && k.length === 1)) {
                v.keys.add(k); v.engine.invalidate(); e.preventDefault(); return;
            }
            const A = aRef.current;
            if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (!isSpectator) A.undo(); return; }
            if ((e.ctrlKey || e.metaKey) && k === 'a') { e.preventDefault(); selectAllMine(); return; }
            if ((e.ctrlKey || e.metaKey) && k === 'enter') { e.preventDefault(); if (!isSpectator && myTurnRef.current) A.nextTurn(); return; }
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            if (k === '?' || (k === '/' && e.shiftKey)) { setHelpOpen(o => !o); return; }
            if (k === 'v' || k === 'home') { v.goHome(); return; }
            if (k === 'o') { v.goOverview(); return; }
            if (/^[1-8]$/.test(k)) { v.goSeat(Number(k) - 1); return; }
            if (k === '`') { showFps.current = !showFps.current; setFps(showFps.current ? { ...v.engine.stats } : null); return; }
            if (k === 'f') v.keys.add('f');
            if (isSpectator) return;
            if (k === 'p') { setDrawOn(d => !d); return; }
            if (k === 'escape') { setDrawOn(false); return; }
            switch (k) {
                case 't': act('tap'); break;
                case 'f': act('flip'); break;
                case 'delete': case 'backspace': e.preventDefault(); act('graveyard'); break;
                case 'x': act('exile'); break;
                case 'h': act('hand'); break;
                case 'l': act(e.shiftKey ? 'libraryBottom' : 'libraryTop'); break;
                case '+': case '=': act('counter+'); break;
                case '-': case '_': act('counter-'); break;
                case 'g': act(e.shiftKey ? 'spread' : 'gather'); break;
                case 'c': socket.emit('drawCards', { count: 1, ...(e.shiftKey ? { faceDown: true } : {}) }); sfx.play('draw'); break;
                case 'u': untapAll(); break;
                default: break;
            }
        };
        const up = (e) => {
            const v = viewRef.current;
            if (v) v.keys.delete(e.key.toLowerCase());
        };
        const blur = () => viewRef.current?.keys.clear();
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        window.addEventListener('blur', blur);
        return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isSpectator]);
    const myTurnRef = useRef(myTurn); myTurnRef.current = myTurn;

    // ─── hand dock wiring ──────────────────────────────────────────────
    const handCards = useMemo(() => {
        if (isSpectator) return [];
        return (me?.zones?.hand || []).filter(c => !c.hidden && !handOut.has(c.instanceId));
    }, [me, isSpectator, handOut]);
    // Forget cards that have really left the hand.
    useEffect(() => {
        if (!handOut.size) return;
        const inHand = new Set((me?.zones?.hand || []).map(c => c.instanceId));
        if ([...handOut].some(id => !inHand.has(id))) setHandOut(prev => new Set([...prev].filter(id => inHand.has(id))));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [me]);

    const handMenu = (card, x, y) => {
        if (!me) return;
        const items = [
            { label: 'Play  (double-click)', onClick: () => playFromHand(card) },
            { label: 'Play face-down', onClick: () => playFromHand(card, { faceDown: true }) },
            { divider: true },
            ...cardMenuItems(card, 'hand', me),
        ];
        setMenu({ x, y, items });
    };

    const playFromHand = (card, extra = {}) => {
        markHandOut(card.instanceId, true);
        socket.emit('moveCard', { instanceId: card.instanceId, fromZone: 'hand', toZone: 'battlefield', targetPlayerId: user.id, ...extra },
            (res) => { if (res?.error) markHandOut(card.instanceId, false); });
        sfx.play('move');
    };

    // ─── hover preview (visibility-aware) ─────────────────────────────
    const preview = useMemo(() => {
        if (!hover || isTouch || dragging) return null;
        const card = hover.card || hover.hit?.card;
        if (!card || card.hiddenFace || card.hidden) return null;
        if (!card.name && !card.imageUri) return null;
        // Hand cards: above the card. Table cards: beside the card itself.
        let anchor = hover.rect ? { left: hover.rect.left, right: hover.rect.right, top: hover.rect.top, bottom: hover.rect.bottom, above: true } : null;
        if (!anchor) {
            const obj = hover.hit?.obj || hover.hit?.pile?.top;
            anchor = viewRef.current?.screenRect(obj) || { left: hover.x, right: hover.x, top: hover.y, bottom: hover.y };
        }
        // Your own face-down cards: you may look.
        return { card: { ...card, faceDown: false }, anchor };
    }, [hover, isTouch, dragging]);

    // ─── seats strip / nameplates ─────────────────────────────────────
    const plateRef = (uid) => (el) => { if (el) plateRefs.current.set(uid, el); else plateRefs.current.delete(uid); };

    const lifeBtn = (p, n) => (e) => {
        e.stopPropagation();
        if (isSpectator) return;
        a.optimisticUpdatePlayer?.(p.userId, q => ({ ...q, life: q.life + n }));
        socket.emit('adjustLife', { targetPlayerId: p.userId, amount: n });
    };

    const playerMenuAt = (e, p) => {
        e.preventDefault();
        e.stopPropagation();
        if (a.pendingAction) { a.resolvePendingPlayer(p); return; }
        if (isSpectator) return;
        a.playerMenu({ preventDefault() {}, clientX: e.clientX, clientY: e.clientY }, p);
    };

    const counterChips = (p) => {
        const out = [];
        if (p.infect) out.push(['poison', p.infect]);
        for (const [k, v] of Object.entries(p.counters || {})) if (v) out.push([k, v]);
        const cmd = Object.entries(p.commanderDamageFrom || {}).filter(([, v]) => v > 0);
        for (const [from, v] of cmd) out.push([`cmd ${players.find(x => x.userId === from)?.username?.slice(0, 6) || ''}`, v]);
        const d = p.designations || {};
        if (d.monarch) out.push(['monarch']);
        if (d.initiative) out.push(['initiative']);
        if (d.citysBlessing) out.push(["city's blessing"]);
        if (d.dayNight) out.push([d.dayNight]);
        return out;
    };

    // ─── render ────────────────────────────────────────────────────────
    const started = !!gameState.started;
    const inMull = !!gameState.mulliganPhase;
    const dropHand = dragging && dropTarget?.kind === 'hand';
    const needsLand = started && myTurn && me && (me.landsPlayedThisTurn || 0) === 0;
    const pending = a.pendingAction;

    return (
        <div className={`tt-root ${compact ? 'compact' : ''} ${isTouch ? 'touch' : ''} ${pending ? 'picking' : ''}`}>
            <div className="tt-stage" ref={host} />
            <div className="tt-box" ref={boxEl} />
            <div className="tt-cursors" ref={cursorBox} />

            {/* Nameplates riding on each seat */}
            <div className="tt-plates">
                {players.map((p, i) => (
                    <div key={p.userId} ref={plateRef(p.userId)}
                        className={`tt-plate ${i === gameState.turnIndex && started ? 'turn' : ''} ${p.userId === user.id ? 'me' : ''} ${p.connected === false ? 'away' : ''} ${p.conceded ? 'out' : ''}`}
                        style={{ '--c': p.avatarColor || '#d4af6f' }}
                        onClick={() => (pending ? a.resolvePendingPlayer(p) : viewRef.current?.goPlayer(p.userId))}
                        onContextMenu={(e) => playerMenuAt(e, p)}>
                        <span className="tt-plate-dot" />
                        <span className="tt-plate-name">{p.username}</span>
                        <span className="tt-plate-life">{fmtNum(p.life)}</span>
                        {counterChips(p).slice(0, 3).map(([k, v]) => <span key={k} className="tt-plate-chip">{v != null ? `${fmtNum(v)} ` : ''}{k}</span>)}
                    </div>
                ))}
            </div>

            {/* Top bar */}
            <div className="tt-top">
                <div className="tt-top-left tt-glass">
                    <img src="/mtg-logo.svg?v=2" alt="" className="tt-logo" />
                    <button className="tt-code" onClick={a.copyInvite} title="Copy the invite link">{a.roomCodeLabel}</button>
                    {inMull ? (
                        <>
                            <span className="tt-turn">Mulligans · <b>{a.rollCount}/{players.length}</b> ready</span>
                            {!isSpectator && <button className="tt-btn" onClick={a.mulligan} disabled={!a.canMulligan}>Mulligan</button>}
                            {!isSpectator && me?.mulliganBottomPending > 0 && <button className="tt-btn warn" onClick={a.openMulliganBottom}>Bottom {me.mulliganBottomPending}</button>}
                            {!isSpectator && !a.hasRolled && <button className="tt-btn primary" onClick={a.rollFirst}>Keep · Ready &amp; roll</button>}
                            {!isSpectator && a.hasRolled && <span className="tt-turn">You rolled <b>{a.myRoll}</b></span>}
                        </>
                    ) : started ? (
                        <>
                            <span className="tt-turn" title={`This turn ${fmtTimer(a.turnElapsed)} · ${turnPlayer?.username || ''} in total ${fmtTimer(a.playerTime(turnPlayer?.userId))} · game ${fmtTimer(a.gameElapsed)}`}>
                                <span className="tt-turn-dot" style={{ background: turnPlayer?.avatarColor }} />
                                <b>{myTurn ? 'Your turn' : turnPlayer?.username}</b>
                                <span className="tt-timer">{fmtTimer(a.turnElapsed)}</span>
                                <span className="tt-timer dim">{fmtTimer(a.gameElapsed)}</span>
                            </span>
                            {!isSpectator && (
                                <button className={`tt-btn ${myTurn ? 'primary' : ''}`} onClick={a.nextTurn} title="End turn (Ctrl+Enter)">
                                    {myTurn ? 'End turn' : 'Pass turn'}
                                </button>
                            )}
                        </>
                    ) : (
                        <span className="tt-turn">Setting up · {players.length} seated</span>
                    )}
                    {(gameState.stack || []).length > 0 && <span className="tt-badge" title="Spells on the stack (centre of the table)">Stack {gameState.stack.length}</span>}
                    {(gameState.extraTurns || []).length > 0 && <span className="tt-badge">Extra turn: {gameState.extraTurns.map(t => t.ownerName).join(', ')}</span>}
                    {isSpectator && <span className="tt-badge">Watching</span>}
                </div>
                <div className="tt-top-right tt-glass">
                    {!isSpectator && !started && a.isHost && <button className="tt-btn primary" onClick={a.startGame}>Start game</button>}
                    {!isSpectator && !started && <button className="tt-btn" onClick={a.loadDeck}>Load deck</button>}
                    {!isSpectator && !started && a.isHost && <button className="tt-btn" onClick={a.openDraft}>Draft / Sealed</button>}
                    {!isSpectator && started && !compact && (
                        <>
                            <button className="tt-icon" onClick={a.undo} title="Undo (Ctrl+Z)"><Icon name="reset" size={17} /><span>Undo</span></button>
                            <button className="tt-icon" onClick={untapAll} title="Untap all (U)"><Icon name="refresh" size={17} /><span>Untap</span></button>
                            <button className="tt-icon" onClick={() => a.openSearch('token')} title="Create a token"><Icon name="plus" size={17} /><span>Token</span></button>
                            <button className="tt-icon" onClick={() => a.openSearch('add')} title="Find any card"><Icon name="eye" size={17} /><span>Card</span></button>
                            <button className="tt-icon" onClick={a.openDice} title="Dice & coins"><Icon name="star" size={17} /><span>Dice</span></button>
                            <button className="tt-icon" onClick={a.viewDeck} title="Your whole decklist"><Icon name="copy" size={17} /><span>Deck</span></button>
                        </>
                    )}
                    <button className={`tt-icon ${moreOpen ? 'on' : ''}`} ref={moreBtnRef} onClick={() => setMoreOpen(o => !o)} title="More"><Icon name="expand" size={17} /><span>More</span></button>
                    <button className="tt-mode" onClick={a.toggle2d} title="Switch to the 2d board">2D</button>
                </div>
                {moreOpen && (
                    <div className="tt-more tt-glass" ref={moreRef}>
                        {!isSpectator && started && compact && (
                            <MoreGroup title="Quick">
                                <MoreTile icon="reset" label="Undo" onClick={a.undo} keep />
                                <MoreTile icon="refresh" label="Untap all" onClick={untapAll} keep />
                                <MoreTile icon="plus" label="Token" onClick={() => a.openSearch('token')} />
                                <MoreTile icon="eye" label="Find card" onClick={() => a.openSearch('add')} />
                                <MoreTile icon="star" label="Dice" onClick={a.openDice} />
                                <MoreTile icon="copy" label="My deck" onClick={a.viewDeck} />
                            </MoreGroup>
                        )}
                        {!isSpectator && (
                            <MoreGroup title="Table">
                                {started && <MoreTile icon="pencil" label="Custom cards" onClick={a.openCustom} />}
                                <MoreTile icon="palette" label="Mat & sleeves" onClick={() => setMatOpen(true)} />
                                <MoreTile icon="piles" label="Shared pile" onClick={() => newPile(false)} />
                            </MoreGroup>
                        )}
                        <MoreGroup title="Game">
                            <MoreTile icon="settings" label="Settings" onClick={a.openSettings} />
                            {a.hasBracket && <MoreTile icon="trophy" label="Bracket" onClick={a.openBracket} />}
                            <MoreTile icon="cursor" label="Controls" onClick={() => setHelpOpen(true)} />
                            <MoreTile icon="help" label="How to play" onClick={a.openGuide} />
                        </MoreGroup>
                        <button className="tt-more-leave" onClick={() => { setMoreOpen(false); a.leave(); }}>
                            <Icon name="logout" size={15} /> Leave table
                        </button>
                    </div>
                )}
            </div>

            {/* Seat strip: everyone at a glance, one click to look at their side */}
            <div className="tt-seats">
                <button className="tt-seat tt-seat-overview" onClick={() => viewRef.current?.goOverview()} title="See the whole table (O)">
                    <Icon name="eye" size={14} /><span className="tt-seat-name">Whole table</span>
                </button>
                {players.map((p, i) => (
                    <button key={p.userId}
                        className={`tt-seat ${i === gameState.turnIndex && started ? 'turn' : ''} ${p.userId === user.id ? 'me' : ''} ${p.conceded ? 'out' : ''}`}
                        style={{ '--c': p.avatarColor || '#d4af6f' }}
                        onClick={() => (pending ? a.resolvePendingPlayer(p) : p.userId === user.id ? viewRef.current?.goHome() : viewRef.current?.goPlayer(p.userId))}
                        onContextMenu={(e) => playerMenuAt(e, p)}
                        title={`${p.username}${started ? ` — ${fmtTimer(a.playerTime(p.userId))} on turns` : ''}\nClick to look · right-click for the player menu (key ${i + 1})`}>
                        <span className="tt-seat-dot" />
                        <span className="tt-seat-name">{p.username}</span>
                        <span className="tt-seat-life">{fmtNum(p.life)}</span>
                        <span className="tt-seat-hand" title="cards in hand">{p.zones?.handCount ?? 0}</span>
                    </button>
                ))}
            </div>

            {/* Your life, big and quick */}
            {me && !isSpectator && (
                <div className="tt-life tt-glass" onContextMenu={(e) => playerMenuAt(e, me)}>
                    <button onClick={lifeBtn(me, -1)} onContextMenu={(e) => { e.preventDefault(); lifeBtn(me, -5)(e); }} title="-1 (right-click: -5)">−</button>
                    <div className="tt-life-num" title="Your life — right-click for the full player menu">{fmtNum(me.life)}</div>
                    <button onClick={lifeBtn(me, 1)} onContextMenu={(e) => { e.preventDefault(); lifeBtn(me, 5)(e); }} title="+1 (right-click: +5)">+</button>
                    <button className="tt-life-more" onClick={(e) => playerMenuAt(e, me)} title="Counters, poison, commander damage, monarch, concede…">⋯</button>
                    {counterChips(me).length > 0 && (
                        <div className="tt-life-chips">{counterChips(me).map(([k, v]) => <span key={k}>{v != null ? `${fmtNum(v)} ` : ''}{k}</span>)}</div>
                    )}
                </div>
            )}

            {!isSpectator && (
                <div className="tt-hand-wrap">
                    <HandDock
                        ref={handRef}
                        cards={handCards}
                        compact={compact}
                        dropActive={dropHand}
                        needsLand={needsLand}
                        onDragOut={(card, e) => viewRef.current?.beginExternalDrag(card, e)}
                        onMenu={handMenu}
                        onPlay={playFromHand}
                        onOpen={a.maximize}
                        onHover={(card, rect) => setHover(card ? { card, rect } : null)}
                    />
                </div>
            )}

            {isTouch && !isSpectator && (
                <button className={`tt-selectmode ${selectMode ? 'on' : ''}`} onClick={() => setSelectMode(s => !s)}>
                    {selectMode ? 'Box select: on' : 'Box select'}
                </button>
            )}

            {!isSpectator && (
                <DrawTools enabled={drawOn} onToggle={() => setDrawOn(d => !d)} onPen={onPen}
                    onClear={(mine) => viewRef.current?.clearStrokes(mine)} />
            )}

            {pending && (
                <div className="tt-pending">
                    {pending.message || 'Pick a target'} <button className="tt-btn" onClick={() => a.startPending(null)}>Cancel</button>
                </div>
            )}

            {dragging && dropTarget && dropTarget.kind !== 'hand' && (
                <div className="tt-droptip">{dropLabel(dropTarget, players, user.id)}</div>
            )}

            {fps && <div className="tt-fps">{fps.fps} fps · {fps.drawCalls} draws</div>}

            {preview && <PlacedPreview card={preview.card} anchor={preview.anchor} />}
            {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items.filter(i => !i.disabled || i.label)} onClose={() => setMenu(null)} />}

            {zoneOpen && zoneOpen.pileId && (() => {
                const pile = (gameState.piles || []).find(p => p.id === zoneOpen.pileId);
                if (!pile) return null;
                return (
                    <ZoneBrowser
                        title={`Shared pile · ${pile.name}${pile.private ? ' (private)' : ''}`}
                        cards={pile.cards || []}
                        onClose={() => setZoneOpen(null)}
                        onCard={(card, x, y) => {
                            if (isSpectator || !me) { a.maximize(card); return; }
                            setMenu({ x, y, items: cardMenuItems(card, `pile:${pile.id}`, me) });
                        }}
                        onOpen={a.maximize}
                    />
                );
            })()}
            {zoneOpen && !zoneOpen.pileId && (() => {
                const owner = players.find(p => p.userId === zoneOpen.ownerId);
                const cards = owner?.zones?.[zoneOpen.zone] || [];
                return (
                    <ZoneBrowser
                        title={`${owner?.username || ''} · ${ZONE_LABELS[zoneOpen.zone] || zoneOpen.zone}`}
                        cards={cards}
                        onClose={() => setZoneOpen(null)}
                        onCard={(card, x, y) => {
                            if (isSpectator || card.hiddenFace) { if (!card.hiddenFace) a.maximize(card); return; }
                            setMenu({ x, y, items: cardMenuItems(card, zoneOpen.zone, owner) });
                        }}
                        onOpen={a.maximize}
                    />
                );
            })()}

            {helpOpen && <HelpOverlay touch={isTouch} onClose={() => setHelpOpen(false)} />}
            {matOpen && me && <MatModal mat={me.mat || {}} onClose={() => setMatOpen(false)} />}
        </div>
    );
}

// The hover preview, placed against the card it describes: to its right if
// the whole thing (art + text panel) fits, else to its left, else wherever it
// fits best; for hand cards, above. Measured after render because the text
// panel's width depends on the card.
function PlacedPreview({ card, anchor }) {
    const first = { x: anchor.right + 14, y: anchor.top };
    useLayoutEffect(() => {
        const el = [...document.querySelectorAll('.card-zoom-wrapper')].pop();
        if (!el) return;
        const place = () => {
        const r = el.getBoundingClientRect();
        const W = window.innerWidth, H = window.innerHeight, gap = 14, pad = 8;
        let x, y;
        if (anchor.above) {
            x = (anchor.left + anchor.right) / 2 - r.width / 2;
            y = anchor.top - gap - r.height;
            if (y < pad) y = pad;
        } else {
            const cy = (anchor.top + anchor.bottom) / 2;
            y = cy - r.height / 2;
            if (anchor.right + gap + r.width <= W - pad) x = anchor.right + gap;
            else if (anchor.left - gap - r.width >= pad) x = anchor.left - gap - r.width;
            else x = anchor.left + (anchor.right - anchor.left) / 2 > W / 2 ? pad : W - pad - r.width;
        }
        x = Math.max(pad, Math.min(W - pad - r.width, x));
        y = Math.max(pad, Math.min(H - pad - r.height, y));
        el.style.left = `${Math.round(x)}px`;
        el.style.top = `${Math.round(y)}px`;
        el.style.bottom = 'auto';
        };
        place();
        // The art loads after the first layout; re-place when it grows.
        const ro = new ResizeObserver(place);
        ro.observe(el);
        return () => ro.disconnect();
    });
    return <CardHoverPreview card={card} pos={first} />;
}

function MoreGroup({ title, children }) {
    return (
        <div className="tt-more-group">
            <div className="tt-more-title">{title}</div>
            <div className="tt-more-grid">{children}</div>
        </div>
    );
}

function dropLabel(t, players, meId) {
    const name = (id) => (id === meId ? 'your' : `${players.find(p => p.userId === id)?.username || ''}'s`);
    if (t.kind === 'pile') return `→ ${name(t.ownerId)} ${ZONE_LABELS[t.zone] || t.zone}${t.zone === 'library' ? ' (top · hold Shift for bottom)' : ''}`;
    if (t.kind === 'mat') return t.ownerId === meId ? '→ your battlefield' : `→ ${name(t.ownerId)} battlefield (gives control)`;
    if (t.kind === 'felt') return '→ table';
    return '';
}

function ZoneBrowser({ title, cards, onClose, onCard, onOpen }) {
    const [filter, setFilter] = useState('');
    useEffect(() => {
        const k = (e) => { if (e.key === 'Escape') onClose(); };
        document.addEventListener('keydown', k);
        return () => document.removeEventListener('keydown', k);
    }, [onClose]);
    const shown = [...cards].reverse().filter(c => !filter || (c.name || '').toLowerCase().includes(filter.toLowerCase()));
    return (
        <div className="modal-overlay tt-zone-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
            <div className="tt-zone tt-glass">
                <div className="tt-zone-head">
                    <h3>{title} <span>{cards.length}</span></h3>
                    <input placeholder="Filter…" value={filter} onChange={e => setFilter(e.target.value)} />
                    <button className="tt-icon" onClick={onClose}><Icon name="close" size={18} /></button>
                </div>
                <div className="tt-zone-grid">
                    {shown.map(c => {
                        const src = c.hiddenFace ? null : (c.skinUrl || c.imageUri || c.customImageUrl);
                        return (
                            <button key={c.instanceId} className="tt-zone-card" title={c.name || 'Face-down card'}
                                onClick={(e) => onCard(c, e.clientX, e.clientY)}
                                onDoubleClick={() => !c.hiddenFace && onOpen(c)}
                                onContextMenu={(e) => { e.preventDefault(); onCard(c, e.clientX, e.clientY); }}>
                                {src ? <img src={src} alt={c.name} loading="lazy" /> : <div className="tt-zone-back">{c.hiddenFace ? 'face-down' : c.name}</div>}
                            </button>
                        );
                    })}
                    {!shown.length && <div className="tt-zone-empty">Nothing here.</div>}
                </div>
                <div className="tt-zone-foot">Newest first · click a card for its actions · double-click to view</div>
            </div>
        </div>
    );
}

function HelpOverlay({ touch, onClose }) {
    useEffect(() => {
        const k = (e) => { if (e.key === 'Escape' || e.key === '?') onClose(); };
        document.addEventListener('keydown', k);
        return () => document.removeEventListener('keydown', k);
    }, [onClose]);
    const desk = [
        ['Look around', 'Left-drag the felt or WASD / arrows to move · right-drag or Q / E to turn · wheel to zoom'],
        ['Your seat · whole table · a seat', 'V · O · 1–8 (or click a name)'],
        ['Select', 'Click · Shift/Ctrl-click to add · middle-drag (or Shift+drag) to box-select · Ctrl+A'],
        ['Move', 'Drag — the whole selection moves together'],
        ['Play from hand', 'Drag a card onto the table or a pile · double-click to play it'],
        ['Tap / untap', 'Double-click · Space · T'],
        ['Flip / transform', 'F (hold F while dropping to play face-down)'],
        ['Graveyard · exile · hand · library', 'Del · X · H · L (Shift+L = bottom)'],
        ['Counters', '+ / − on the card under the cursor'],
        ['Pile up · spread out', 'G · Shift+G'],
        ['Shared piles', 'Right-click the felt → new pile here · drag cards on/off · Shift+drag moves the pile'],
        ['Draw', 'C (Shift+C face-down) · double-click your library · drag it to your hand'],
        ['Untap all · end turn · undo', 'U · Ctrl+Enter · Ctrl+Z'],
        ['Draw on the table', 'P (Esc to stop) — arrows, circles, notes everyone sees'],
        ['Everything else', 'Right-click a card, pile, name or the felt'],
    ];
    const tch = [
        ['Look around', 'One finger on the felt pans · pinch zooms · twist turns · two fingers up/down tilt'],
        ['Look at someone', 'Tap their name at the top'],
        ['Select', 'Tap cards (tap again to drop one) · tap empty felt to clear'],
        ['Act on the selection', 'The bar at the bottom: Tap, Flip, → GY, → Exile…'],
        ['Tap / untap', 'Double-tap a card'],
        ['Move', 'Press and drag a card'],
        ['Play from hand', 'Pull a card up out of your hand · or tap it for its menu'],
        ['Full menu', 'Long-press a card, pile, name or the felt'],
        ['Box select', 'Turn on "Box select", then drag'],
    ];
    const rows = touch ? tch : desk;
    return (
        <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
            <div className="tt-help tt-glass">
                <h3>Table controls</h3>
                <dl>{rows.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>
                <p className="tt-help-foot">Keys act on the card under the cursor — or on the whole selection if that card is in it.</p>
                <button className="tt-btn primary" onClick={onClose}>Got it</button>
            </div>
        </div>
    );
}

const SLEEVES = ['', '#7a1f24', '#1f3f7a', '#1f5a34', '#5a3a1a', '#4a2a6a', '#222222', '#c0c0c0', '#b8952f'];

// Try an image link the way the table will: direct (needs CORS), then
// through the server's relay. Resolves with the src that worked, or null.
function loadable(url) {
    const tryOne = (src) => new Promise((res) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        const t = setTimeout(() => res(null), 12000);
        img.onload = () => { clearTimeout(t); res(img.naturalWidth > 0 ? src : null); };
        img.onerror = () => { clearTimeout(t); res(null); };
        img.src = src;
    });
    const direct = matImageUrl(url);
    if (url.startsWith('/')) return tryOne(direct);
    return tryOne(direct).then(ok => ok || tryOne(proxied(url)));
}

// A mat is drawn ~1260 px wide, so anything bigger is wasted bytes: scale
// it down to 1600 px and re-encode (WebP keeps transparency; JPEG where the
// browser can't write WebP). Keeps uploads well under proxy body limits.
async function shrinkForMat(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch (_) { return null; }
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 700 * 1024) { bmp.close?.(); return file; }
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    const encode = (type, q) => new Promise(res => c.toBlob(res, type, q));
    let out = await encode('image/webp', 0.86);
    if (!out || out.type !== 'image/webp' || out.size > 900 * 1024) out = await encode('image/jpeg', 0.84);
    return out || file;
}

function MatModal({ mat, onClose }) {
    const [preset, setPreset] = useState(mat.preset || 'midnight');
    const [image, setImage] = useState(mat.image && !mat.image.startsWith('/') ? mat.image : '');
    const [sleeve, setSleeve] = useState(mat.sleeve || '');
    const [status, setStatus] = useState(mat.image ? { kind: 'ok', text: 'Your mat uses an image.', src: matImageUrl(mat.image) } : null);
    const fileRef = useRef(null);
    useEffect(() => {
        const k = (e) => { if (e.key === 'Escape') onClose(); };
        document.addEventListener('keydown', k);
        return () => document.removeEventListener('keydown', k);
    }, [onClose]);

    const save = (m) => new Promise((resolve) => {
        socket.emit('setMat', m, (res) => {
            if (res?.error) { setStatus({ kind: 'error', text: res.error }); resolve(false); return; }
            try { localStorage.setItem(MAT_KEY, JSON.stringify(res?.mat || m)); } catch (_) {}
            resolve(true);
        });
    });
    const apply = (next) => save({ preset, image: mat.image || null, sleeve: sleeve || null, ...next });

    const upload = async (file) => {
        if (!file) return false;
        setStatus({ kind: 'busy', text: 'Uploading…' });
        const blob = await shrinkForMat(file);
        if (!blob) { setStatus({ kind: 'error', text: 'That file couldn\'t be read as an image.' }); return false; }
        if (blob.size > 6 * 1024 * 1024) { setStatus({ kind: 'error', text: 'That image is over 6 MB.' }); return false; }
        const res = await mats.upload(blob);
        if (!res?.url) { setStatus({ kind: 'error', text: res?.error || 'Upload failed.' }); return false; }
        if (await apply({ image: res.url })) {
            setStatus({ kind: 'ok', text: 'Uploaded — your mat uses it now.', src: matImageUrl(res.url) });
            setImage('');
            return true;
        }
        return false;
    };

    // Returns true when the mat now shows what's in the box.
    const applyLink = async () => {
        const u = image.trim();
        if (!u) return true;
        if (u.startsWith('data:image/')) {
            // "Copy image" in some browsers gives the picture itself, not a link.
            const blob = await fetch(u).then(r => r.blob()).catch(() => null);
            return upload(blob);
        }
        if (!/^https?:\/\//i.test(u)) {
            setStatus({ kind: 'error', text: 'That doesn\'t look like a link — it should start with https://' });
            return false;
        }
        setStatus({ kind: 'busy', text: 'Checking the image…' });
        const src = await loadable(u);
        if (!src) {
            setStatus({ kind: 'error', text: 'Couldn\'t load an image from that link. If it opens a web page (an imgur post, Pinterest, a Google Images result), open the picture itself and use “Copy image address” — or upload the file instead.' });
            return false;
        }
        if (await apply({ image: u })) { setStatus({ kind: 'ok', text: 'Your mat uses this image now.', src }); return true; }
        return false;
    };

    const onPaste = (e) => {
        const file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
        if (file) { e.preventDefault(); upload(file); }
    };

    const done = async () => {
        const typed = image.trim();
        if (typed && typed !== (mat.image || '')) { if (!(await applyLink())) return; }
        onClose();
    };

    return (
        <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
            <div className="tt-matmodal tt-glass">
                <h3>Your mat &amp; sleeves</h3>
                <div className="tt-field-label">Mat</div>
                <div className="tt-swatches">
                    {Object.entries(MAT_PRESETS).map(([k, p]) => (
                        <button key={k} className={`tt-swatch ${preset === k && !mat.image ? 'on' : ''}`}
                            style={{ background: `radial-gradient(circle at 50% 40%, ${p.glow}, ${p.base})`, borderColor: p.line }}
                            onClick={() => { setPreset(k); setImage(''); setStatus(null); save({ preset: k, image: null, sleeve: sleeve || null }); }}>
                            <span>{p.name}</span>
                        </button>
                    ))}
                </div>
                <div className="tt-field-label">Or your own image</div>
                <div className="tt-row">
                    <input value={image} placeholder="Paste an image link (or the image itself)"
                        onChange={e => setImage(e.target.value)}
                        onPaste={onPaste}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); applyLink(); } }} />
                    <button className="tt-btn" onClick={applyLink} disabled={status?.kind === 'busy'}>Use link</button>
                </div>
                <div className="tt-row tt-row-gap">
                    <button className="tt-btn" onClick={() => fileRef.current?.click()} disabled={status?.kind === 'busy'}>Upload a file…</button>
                    {mat.image && <button className="tt-btn" onClick={() => { setImage(''); setStatus(null); save({ preset, image: null, sleeve: sleeve || null }); }}>Remove image</button>}
                    <input ref={fileRef} type="file" accept="image/*" hidden onChange={e => { upload(e.target.files?.[0]); e.target.value = ''; }} />
                </div>
                {status && (
                    <div className={`tt-matstatus ${status.kind}`}>
                        {status.src && <img src={status.src} alt="" />}
                        <span>{status.text}</span>
                    </div>
                )}
                <p className="tt-note">JPEG, PNG, WebP or GIF, up to 6 MB. Wide images fit best (the mat is about 2:1). Everyone at the table sees your mat.</p>
                <div className="tt-field-label">Sleeves</div>
                <div className="tt-swatches small">
                    {SLEEVES.map(s => (
                        <button key={s || 'none'} className={`tt-swatch ${sleeve === s ? 'on' : ''}`} style={{ background: s || 'transparent' }}
                            title={s ? s : 'No sleeves'}
                            onClick={() => { setSleeve(s); apply({ sleeve: s || null }); }}>{s ? '' : '∅'}</button>
                    ))}
                </div>
                <p className="tt-note">Saved on this device and brought to every table you join.</p>
                <button className="tt-btn primary" onClick={done} disabled={status?.kind === 'busy'}>Done</button>
            </div>
        </div>
    );
}
