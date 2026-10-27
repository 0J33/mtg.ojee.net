import React, { useState, useCallback, useEffect, useRef } from 'react';
import Icon from './Icons';
import socket from '../socket';
import { decks, customCards } from '../api';
import PlayerZone from './PlayerZone';
import CardSearch from './CardSearch';
import CardMaximized from './CardMaximized';
import Card from './Card';
import NoteEditor from './NoteEditor';
import DrawingCanvas from './DrawingCanvas';
import ScryModal from './ScryModal';
import ContextMenu from './ContextMenu';
import LibrarySearch from './LibrarySearch';
import ManaCost from './ManaCost';
import CounterModal from './CounterModal';
import Chat from './Chat';
import Guide from './Guide';
import ActionLog from './ActionLog';
import Cursors from './Cursors';
import DeckImport from './DeckImport';
import DeckBuilder from './DeckBuilder';
import DeckViewer from './DeckViewer';
import DraftSetup from './DraftSetup';
import PilesPanel from './PilesPanel';
import DraftPick from './DraftPick';
import SealedBuilder from './SealedBuilder';
import TournamentBracket from './TournamentBracket';
import { useDialog } from './Dialog';
import { useEscapeKey, useIsTouchDevice, parseGameValue, fmtNum, isInfinite, INFINITE, useOutsideClose } from '../utils';
import { VERSION } from '../version';
import * as sfx from '../sfx';
import Tabletop from '../tabletop/Tabletop';
import { webglAvailable, defaultBoardMode, BOARD_MODE_KEY } from '../tabletop/boardMode';

// Format milliseconds as M:SS or H:MM:SS
function fmtTimer(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
}

export default function GameBoard({ user, gameState, setGameState, roomCode, isSpectator, onLeave, revealedCard, onDismissReveal, revealedHand, onDismissRevealedHand }) {
    const dialog = useDialog();
    const isTouch = useIsTouchDevice();
    // '3d' = the tabletop, '2d' = the classic board. Remembered per device.
    const [boardMode, setBoardMode] = useState(defaultBoardMode);
    const tt3d = boardMode === '3d';
    const toggleBoardMode = useCallback(() => {
        setBoardMode(m => {
            const next = m === '3d' ? '2d' : '3d';
            try { localStorage.setItem(BOARD_MODE_KEY, next); } catch (_) {}
            return next;
        });
    }, []);

    // ─── Optimistic update helpers ──────────────────────────────────
    // Apply a mutation to local gameState immediately so the UI responds
    // without waiting for the server round-trip. The next authoritative
    // gameState broadcast from the server overwrites everything, so
    // optimistic state is never stale for more than ~100ms. No rollback
    // logic needed — the server is always the source of truth.
    const optimisticUpdateCard = useCallback((instanceId, updater) => {
        setGameState(prev => {
            if (!prev) return prev;
            const next = { ...prev, players: prev.players.map(p => ({
                ...p,
                zones: Object.fromEntries(Object.entries(p.zones).map(([z, cards]) => [
                    z,
                    Array.isArray(cards) ? cards.map(c =>
                        c?.instanceId === instanceId ? updater(c) : c
                    ) : cards,
                ])),
            }))};
            return next;
        });
    }, [setGameState]);

    const optimisticUpdatePlayer = useCallback((userId, updater) => {
        setGameState(prev => {
            if (!prev) return prev;
            return { ...prev, players: prev.players.map(p =>
                p.userId === userId ? updater(p) : p
            )};
        });
    }, [setGameState]);
    const [showSearch, setShowSearch] = useState(null); // null, 'token', 'add'
    const [maximizedCard, setMaximizedCard] = useState(null);
    const [drawingEnabled, setDrawingEnabled] = useState(false);
    const [drawingsHidden, setDrawingsHidden] = useState(false);
    const [showScry, setShowScry] = useState(false);
    const [scryCards, setScryCards] = useState([]);
    const [scryCountModal, setScryCountModal] = useState(false);
    const [showDeckPicker, setShowDeckPicker] = useState(false);
    const [myDecks, setMyDecks] = useState([]);
    // In-game deck management modals — same components used by the lobby so
    // players don't need to leave the table to build/import/view a deck.
    const [ingameDeckImportOpen, setIngameDeckImportOpen] = useState(false);
    const [ingameDeckBuilderOpen, setIngameDeckBuilderOpen] = useState(null); // null = closed, false = new, deckId = edit
    const [ingameDeckViewerId, setIngameDeckViewerId] = useState(null);

    const refreshMyDecks = useCallback(async () => {
        const data = await decks.list();
        if (data?.decks) setMyDecks(data.decks);
    }, []);
    const [showPlayerMenu, setShowPlayerMenu] = useState(null);
    // Commander damage picker — opens when the player right-click menu's
    // "Commander damage..." item is clicked, so the user can pick any
    // source (including themselves) from one list instead of scrolling a
    // deep menu. null = closed, otherwise { toPlayerId, toUsername }.
    const [cmdDmgPicker, setCmdDmgPicker] = useState(null);
    // Per-viewer "hide" toggles — client-only, persisted in localStorage
    // so the state survives refresh. Hiding a player collapses their
    // zone to a 1-line header. Hiding a background just suppresses the
    // player-zone-bg image for that one player from your view.
    const [hiddenPlayers, setHiddenPlayers] = useState(() => {
        try {
            const raw = localStorage.getItem('mtg_hidden_players');
            if (raw) return new Set(JSON.parse(raw));
        } catch (_) {}
        return new Set();
    });
    const [hiddenBackgrounds, setHiddenBackgrounds] = useState(() => {
        try {
            const raw = localStorage.getItem('mtg_hidden_backgrounds');
            if (raw) return new Set(JSON.parse(raw));
        } catch (_) {}
        return new Set();
    });
    const togglePlayerHidden = useCallback((playerId) => {
        setHiddenPlayers(prev => {
            const next = new Set(prev);
            if (next.has(playerId)) next.delete(playerId); else next.add(playerId);
            try { localStorage.setItem('mtg_hidden_players', JSON.stringify([...next])); } catch (_) {}
            return next;
        });
    }, []);
    const togglePlayerBgHidden = useCallback((playerId) => {
        setHiddenBackgrounds(prev => {
            const next = new Set(prev);
            if (next.has(playerId)) next.delete(playerId); else next.add(playerId);
            try { localStorage.setItem('mtg_hidden_backgrounds', JSON.stringify([...next])); } catch (_) {}
            return next;
        });
    }, []);
    const [showSettings, setShowSettings] = useState(false);
    const [customCardModal, setCustomCardModal] = useState(false);
    const [bgModal, setBgModal] = useState(false);
    const [librarySearchOpen, setLibrarySearchOpen] = useState(false);
    const [noteEditor, setNoteEditor] = useState(null);
    const [showDicePicker, setShowDicePicker] = useState(false);
    // Mobile touch modes: 'normal' (tap=select), 'select' (tap=multi-select
    // like holding ctrl), 'menu' (tap=open context menu on the card).
    const [touchInteractMode, setTouchInteractMode] = useState('normal');
    const [rollResults, setRollResults] = useState([]);
    const [selectedIds, setSelectedIds] = useState(new Set());
    const [librarySortMode, setLibrarySortMode] = useState('order'); // 'order' | 'alphabetical'
    const [libraryViewMode, setLibraryViewMode] = useState('library'); // 'library' | 'deck'
    const [compactMode, setCompactMode] = useState(false);
    const [notifications, setNotifications] = useState([]);
    const [counterModalCard, setCounterModalCard] = useState(null); // card object whose counters are being edited
    const [roomCodeRevealed, setRoomCodeRevealed] = useState(false); // room code hidden by default; click to show
    const [roomCodeCopied, setRoomCodeCopied] = useState(false);
    const [chatOpen, setChatOpen] = useState(false);
    const [guideOpen, setGuideOpen] = useState(false);
    const [actionLogOpen, setActionLogOpen] = useState(false);
    const [showSpectatorList, setShowSpectatorList] = useState(false);
    const [victoryAnim, setVictoryAnim] = useState(null); // { username, ts }
    // Big-batch modals — all hidden behind hovers/menus, no permanent UI footprint.
    const [settingsModalOpen, setSettingsModalOpen] = useState(false);
    const [draftSetupOpen, setDraftSetupOpen] = useState(false);
    const [bracketOpen, setBracketOpen] = useState(false);
    // Draft/sealed state
    const [draftPack, setDraftPack] = useState(null);
    const [draftRound, setDraftRound] = useState(0);
    const [draftPickNumber, setDraftPickNumber] = useState(0);
    const [draftTotalRounds, setDraftTotalRounds] = useState(3);
    const [draftPicks, setDraftPicks] = useState([]);
    const [sealedPool, setSealedPool] = useState(null);
    const [sealedSubmitted, setSealedSubmitted] = useState(false);
    const [cardFieldEditor, setCardFieldEditor] = useState(null);          // { card, field }
    const [emblemAdderTarget, setEmblemAdderTarget] = useState(null);      // playerId
    const [browseLibraryFor, setBrowseLibraryFor] = useState(null);        // { player, library }
    const [revealPickerOpen, setRevealPickerOpen] = useState(false);
    const [mulliganBottomOpen, setMulliganBottomOpen] = useState(false);
    const [stackPanelOpen, setStackPanelOpen] = useState(true); // auto-collapse?

    // Timers declared below after gameStarted is defined.
    // Two-step "pick target" mode — used by Attach, Attack, Reveal-to, and any
    // future action where clicking an inline submenu with N options would bloat
    // the context menu. State shape: { type, sourceInstanceId, message, extra? }
    // When non-null, card clicks and player-header clicks resolve the pending
    // action instead of their normal behavior.
    const [pendingAction, setPendingAction] = useState(null);
    // Peek & exile (Gonti-style) state: while non-null, shows a modal where
    // the caster picks a card to exile from the target's top-N library.
    // Shape: { targetPlayerId, targetUsername, cards: [...], count: N }
    const [peekSession, setPeekSession] = useState(null);
    // Live cursor sharing. Only meaningful for non-touch + non-compact desktop
    // users because compact mode and mobile have layouts that don't line up
    // with the default desktop grid. Persisted so the user's preference
    // survives reloads.
    const [cursorShareEnabled, setCursorShareEnabled] = useState(() => {
        try {
            const stored = localStorage.getItem('mtg_cursorShare');
            if (stored !== null) return stored !== '0';
        } catch (_) {}
        // Default: on for players, off for spectators
        return !isSpectator;
    });
    const gameBoardRef = useRef(null);
    // Shared ref between GameBoard and DrawingCanvas so the cursor broadcaster
    // can tag its emits with the user's current pen color. DrawingCanvas
    // writes to this ref whenever its color / tool / enabled state changes;
    // GameBoard reads from it inside the throttled mousemove handler without
    // triggering rerenders.
    const penStateRef = useRef({ enabled: false, color: '#ff0000', tool: 'pen' });
    // Keep avatar color in a ref so the cursor emit (inside a long-lived
    // useEffect closure) always reads the latest value without needing to
    // re-register the mousemove handler on every avatarColor change.
    const avatarColorRef = useRef(null);
    // Last cursor position (0..1 normalized). Used to re-emit a cursorMove
    // immediately when the pen color changes, so viewers see the new color
    // without having to wait for the next mouse movement.
    const lastCursorPosRef = useRef(null);
    // Eligibility is derived from runtime state — changes when compactMode
    // toggles or when the input device flips (rare). The isTouch check is
    // from useIsTouchDevice() already declared below.

    // Find the freshest version of the maximized card from current gameState
    // (so notes/counters reflect immediately without needing a useEffect race)
    const liveMaximizedCard = (() => {
        if (!maximizedCard?.instanceId || !gameState) return maximizedCard;
        for (const player of gameState.players) {
            for (const zone of Object.values(player.zones || {})) {
                if (Array.isArray(zone)) {
                    const found = zone.find(c => c?.instanceId === maximizedCard.instanceId);
                    if (found) return found;
                }
            }
        }
        return maximizedCard;
    })();

    // Listen for dice/coin roll broadcasts
    useEffect(() => {
        const handler = (event) => {
            setRollResults(prev => [...prev, event].slice(-5));
            setTimeout(() => {
                setRollResults(prev => prev.filter(r => r.id !== event.id));
            }, 6000);
        };
        socket.on('rollResult', handler);
        return () => socket.off('rollResult', handler);
    }, []);

    // Map server action-log entries to SFX. We listen to the dedicated
    // `actionEntry` socket event (append-only, fired exactly once per new
    // action) so we don't re-sound on reconnects / state replays / undo.
    useEffect(() => {
        const pickSound = (entry) => {
            const t = entry?.type;
            const d = entry?.data || {};
            if (t === 'tapCard')       return 'tap';
            if (t === 'flipCard' || t === 'toggleFaceDown') return 'flip';
            if (t === 'moveCard' || t === 'bulkMove') return 'move';
            if (t === 'drawCards' || t === 'initialDraw') return 'draw';
            if (t === 'shuffleLibrary' || t === 'shufflePile') return 'shuffle';
            if (t === 'mill') return 'draw';
            if (t === 'adjustLife') {
                return (typeof d.amount === 'number' && d.amount < 0) ? 'life_down' : 'life_up';
            }
            if (t === 'setLife') {
                if (typeof d.from === 'number' && typeof d.to === 'number') {
                    return d.to < d.from ? 'life_down' : 'life_up';
                }
                return 'life_up';
            }
            if (t === 'setPlayerCounter' || t === 'setCardCounter') return 'counter';
            if (t === 'nextTurn' || t === 'turnStart') return 'turn';
            if (t === 'createToken') return 'token';
            if (t === 'createPile' || t === 'deletePile' || t === 'renamePile') return 'pile';
            if (t === 'revealCard') return 'reveal';
            if (t === 'concede') return 'error';
            if (t === 'startGame' || t === 'restartGame' || t === 'mulliganPhaseStart') return 'notify';
            if (t === 'mulligan' || t === 'mulliganBottom') return 'draw';
            return null;
        };
        const handler = (entry) => {
            const name = pickSound(entry);
            if (name) sfx.play(name);
        };
        socket.on('actionEntry', handler);
        return () => socket.off('actionEntry', handler);
    }, []);


    // Listen for notification broadcasts (turn changes, mulligans, game start, etc.)
    useEffect(() => {
        const handler = (note) => {
            const id = (Date.now().toString(36) + Math.random().toString(36).slice(2));
            setNotifications(prev => [...prev, { ...note, id }]);
            setTimeout(() => {
                setNotifications(prev => prev.filter(n => n.id !== id));
            }, 3500);
            sfx.play('notify');
        };
        socket.on('notification', handler);
        return () => socket.off('notification', handler);
    }, []);

    // Victory event — show a fullscreen animation overlay for ~6s.
    useEffect(() => {
        const handler = (payload) => {
            setVictoryAnim(payload);
            sfx.play('win');
            setTimeout(() => setVictoryAnim(null), 6500);
        };
        socket.on('victory', handler);
        return () => socket.off('victory', handler);
    }, []);

    // Draft/sealed socket listeners
    const [draftIsNewPack, setDraftIsNewPack] = useState(false);
    const [draftSetCode, setDraftSetCode] = useState(null);
    useEffect(() => {
        const onPack = ({ pack, round, pickNumber, totalRounds, isNewPack, setCode }) => {
            setDraftPack(pack);
            setDraftRound(round);
            setDraftPickNumber(pickNumber);
            setDraftTotalRounds(totalRounds);
            setDraftIsNewPack(!!isNewPack);
            if (setCode) setDraftSetCode(setCode);
        };
        const onPicked = ({ card, picks }) => {
            setDraftPicks(picks);
        };
        const onPool = ({ pool }) => {
            setSealedPool(pool);
            setSealedSubmitted(false);
        };
        socket.on('draft:pack', onPack);
        socket.on('draft:picked', onPicked);
        socket.on('sealed:pool', onPool);
        return () => {
            socket.off('draft:pack', onPack);
            socket.off('draft:picked', onPicked);
            socket.off('sealed:pool', onPool);
        };
    }, []);

    // Non-touch + non-compact desktop users see AND broadcast cursors. Mobile
    // layouts don't line up with desktop, and compact mode rearranges opponent
    // zones into a thin strip — either case would put shared cursors at
    // misleading positions, so they're excluded on both ends.
    const cursorsEligible = !isTouch && !compactMode && cursorShareEnabled;

    // Persist the cursor-share preference so reloads keep it.
    useEffect(() => {
        try { localStorage.setItem('mtg_cursorShare', cursorShareEnabled ? '1' : '0'); } catch (_) {}
    }, [cursorShareEnabled]);

    // Throttled mousemove broadcaster. Emits at most once per MOVE_THROTTLE ms
    // to avoid flooding the socket. Coordinates are 0..1 normalized to the
    // game-board DOM rect and carried alongside the sender's aspect ratio so
    // receivers can letterbox identically to drawings.
    useEffect(() => {
        if (!cursorsEligible) return;
        const el = gameBoardRef.current;
        if (!el) return;
        const MOVE_THROTTLE = 50; // ms → ~20 fps
        let lastSent = 0;
        let pendingTimer = null;
        let lastEvent = null;

        const emit = (e) => {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const x = (e.clientX - rect.left) / rect.width;
            const y = (e.clientY - rect.top) / rect.height;
            if (x < 0 || x > 1 || y < 0 || y > 1) return;
            // When actively drawing with the pen, tag the cursor with the
            // current brush color so other players see who's drawing what.
            // Eraser uses default hash color (no tint needed).
            // When actively drawing with the pen, use the brush color. Otherwise
            // send the user's avatar color via ref (not the closure-captured
            // `me` which goes stale since this useEffect only re-runs on
            // cursorsEligible changes).
            const pen = penStateRef.current;
            const color = pen.enabled && pen.tool === 'pen' ? pen.color : (avatarColorRef.current || undefined);
            lastCursorPosRef.current = { x, y, aspectRatio: rect.width / rect.height };
            socket.emit('cursorMove', { x, y, aspectRatio: rect.width / rect.height, color });
        };

        const onMove = (e) => {
            const now = Date.now();
            const since = now - lastSent;
            if (since >= MOVE_THROTTLE) {
                lastSent = now;
                emit(e);
                return;
            }
            // Schedule a trailing emit so the last position before the cursor
            // stops moving still lands on receivers — otherwise a fast flick
            // followed by stillness leaves the remote cursor mid-flick.
            lastEvent = e;
            if (!pendingTimer) {
                pendingTimer = setTimeout(() => {
                    pendingTimer = null;
                    if (lastEvent) {
                        lastSent = Date.now();
                        emit(lastEvent);
                        lastEvent = null;
                    }
                }, MOVE_THROTTLE - since);
            }
        };

        el.addEventListener('mousemove', onMove);
        return () => {
            el.removeEventListener('mousemove', onMove);
            if (pendingTimer) clearTimeout(pendingTimer);
        };
    }, [cursorsEligible]);

    const toggleSelect = useCallback((id) => {
        setSelectedIds(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }, []);
    const clearSelection = useCallback(() => setSelectedIds(new Set()), []);

    // ESC closes whichever modal is on top, or clears selection
    useEffect(() => {
        const handler = (e) => {
            if (e.key !== 'Escape') return;
            if (revealedCard) { onDismissReveal(); return; }
            if (showSearch) { setShowSearch(null); return; }
            if (maximizedCard) { setMaximizedCard(null); return; }
            if (scryCountModal) { setScryCountModal(false); return; }
            if (showScry) { setShowScry(false); return; }
            if (showDeckPicker) { setShowDeckPicker(false); return; }
            if (showPlayerMenu) { setShowPlayerMenu(null); return; }
            if (customCardModal) { setCustomCardModal(false); return; }
            if (bgModal) { setBgModal(false); return; }
            if (librarySearchOpen) { setLibrarySearchOpen(false); return; }
            if (chatOpen) { setChatOpen(false); return; }
            if (actionLogOpen) { setActionLogOpen(false); return; }
            if (pendingAction) { setPendingAction(null); return; }
            if (selectedIds.size > 0) { clearSelection(); return; }
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [revealedCard, showSearch, maximizedCard, showScry, scryCountModal, showDeckPicker, showPlayerMenu, customCardModal, bgModal, librarySearchOpen, chatOpen, actionLogOpen, pendingAction, selectedIds, onDismissReveal, clearSelection]);

    // Space bar toggles tap on all selected cards. Only active when something
    // is selected so it doesn't swallow spaces in inputs. We sniff the active
    // element so typing in a textarea / input never gets intercepted.
    useEffect(() => {
        if (selectedIds.size === 0) return;
        const handler = (e) => {
            if (e.key !== ' ') return;
            const tag = (document.activeElement?.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable) return;
            e.preventDefault();
            // Flip all: if any selected card is untapped, tap everything;
            // otherwise untap everything. Matches the behavior of the Tap
            // button in the selection bar.
            const ids = Array.from(selectedIds);
            const anyUntapped = ids.some(id => {
                const found = findCardWithZone(id);
                return found && !found.card.tapped;
            });
            // Optimistic: toggle locally before server confirms
            for (const id of ids) {
                optimisticUpdateCard(id, c => ({ ...c, tapped: anyUntapped }));
            }
            socket.emit('bulkTap', { instanceIds: ids, tapped: anyUntapped });
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    // findCardWithZone reads gameState — include it via ref semantics.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedIds, gameState]);

    const bulkTap = (tapped) => {
        const ids = Array.from(selectedIds);
        for (const id of ids) {
            optimisticUpdateCard(id, c => ({ ...c, tapped: tapped !== undefined ? tapped : !c.tapped }));
        }
        socket.emit('bulkTap', { instanceIds: ids, tapped });
    };
    const bulkMove = (toZone, libraryPosition, randomize) => {
        let ids = Array.from(selectedIds);
        if (randomize) {
            for (let i = ids.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [ids[i], ids[j]] = [ids[j], ids[i]];
            }
        }
        socket.emit('bulkMove', { instanceIds: ids, toZone, targetPlayerId: user.id, libraryPosition });
        clearSelection();
    };

    // Find the live card object + zone name for an instanceId. Used for the
    // mobile sticky toolbar and to give CardMaximized the source zone for moves.
    const findCardWithZone = (instanceId) => {
        if (!gameState || !instanceId) return null;
        for (const player of gameState.players) {
            for (const [zoneName, zone] of Object.entries(player.zones || {})) {
                if (Array.isArray(zone)) {
                    const found = zone.find(c => c?.instanceId === instanceId);
                    if (found) return { card: found, zone: zoneName, player };
                }
            }
        }
        // Also search shared piles
        for (const pile of (gameState.piles || [])) {
            const found = (pile.cards || []).find(c => c?.instanceId === instanceId);
            if (found) return { card: found, zone: `pile:${pile.id}`, player: null };
        }
        return null;
    };

    const firstSelectedCard = (() => {
        if (selectedIds.size === 0) return null;
        const firstId = selectedIds.values().next().value;
        return findCardWithZone(firstId)?.card || null;
    })();
    const liveMaximizedInfo = liveMaximizedCard?.instanceId
        ? findCardWithZone(liveMaximizedCard.instanceId)
        : null;

    const me = gameState.players.find(p => p.userId === user.id);
    // For spectators, me is null (not in players array). Fall back to
    // localStorage so their cursor still shows their chosen color.
    if (me?.avatarColor) {
        avatarColorRef.current = me.avatarColor;
    } else if (!avatarColorRef.current) {
        try { avatarColorRef.current = localStorage.getItem(`mtg_avatarColor_${user.id}`) || null; } catch (_) {}
    }
    const isHost = gameState.hostId === user.id;
    const turnPlayer = gameState.players[gameState.turnIndex];

    const handleLoadDeck = async () => {
        const data = await decks.list();
        if (data.decks) setMyDecks(data.decks);
        setShowDeckPicker(true);
    };

    const [loadedDeckId, setLoadedDeckId] = useState(null);
    const handleSelectDeck = async (deckId) => {
        const data = await decks.get(deckId);
        if (data.deck) {
            socket.emit('loadDeck', { deckData: data.deck }, () => {});
            setLoadedDeckId(deckId);
        }
        setShowDeckPicker(false);
    };

    const handleScry = () => {
        setScryCountModal(true);
    };

    const performScry = (count) => {
        setScryCountModal(false);
        if (!count || count < 1) return;
        socket.emit('scry', { count }, (res) => {
            if (res?.cards) {
                setScryCards(res.cards);
                setShowScry(true);
            }
        });
    };

    const handleMulligan = () => {
        socket.emit('mulligan', {}, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Mulligan' });
        });
    };

    const handleStartGame = async () => {
        const ok = await dialog.confirm('Start the game? This will shuffle all decks and have everyone draw 7.', { title: 'Start game', confirmLabel: 'Start' });
        if (!ok) return;
        socket.emit('startGame', (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Start game' });
        });
    };

    // Three distinct views:
    // 1. View Deck (topbar) → ALL zones, alphabetical, read-only overview
    // 2. Click Library label → library only, alphabetical
    // 3. Tutor button → library only, draw order (for positional picks)
    const handleViewDeck = () => {
        setLibraryViewMode('deck');
        setLibrarySortMode('alphabetical');
        setLibrarySearchOpen(true);
    };

    const handleViewLibrary = () => {
        setLibraryViewMode('library');
        setLibrarySortMode('alphabetical');
        setLibrarySearchOpen(true);
    };

    const handleTutor = () => {
        setLibraryViewMode('library');
        setLibrarySortMode('order');
        setLibrarySearchOpen(true);
    };

    const handleNextTurn = () => {
        socket.emit('nextTurn');
    };

    const handleUntapAll = () => {
        socket.emit('untapAll');
    };

    const handleUndo = () => {
        socket.emit('undo');
    };

    // All toggleable designations — adding new ones here is the only place needed
    const TOGGLE_DESIGNATIONS = [
        { key: 'monarch', label: 'Monarch' },
        { key: 'initiative', label: 'Initiative' },
        { key: 'citysBlessing', label: "City's Blessing" },
    ];
    // Cycle-style designations
    const CYCLE_DESIGNATIONS = [
        { key: 'dayNight', label: 'Day/Night', states: [null, 'day', 'night'] },
    ];

    const handlePlayerContextMenu = (e, player) => {
        e.preventDefault();
        const d = player.designations || {};

        const designationItems = TOGGLE_DESIGNATIONS.map(({ key, label }) => ({
            label: d[key] ? `Remove ${label}` : `Give ${label}`,
            onClick: () => handleDesignation(player.userId, key, !d[key]),
        }));

        const cycleItems = CYCLE_DESIGNATIONS.map(({ key, label, states }) => {
            const cur = d[key];
            const idx = states.indexOf(cur);
            const next = states[(idx + 1) % states.length];
            const nextLabel = next === null ? 'Clear' : next.charAt(0).toUpperCase() + next.slice(1);
            return {
                label: `${label}: ${cur || 'none'} → ${nextLabel}`,
                onClick: () => handleDesignation(player.userId, key, next),
            };
        });

        const isSelfMenu = player.userId === user.id;

        // Items only meaningful for your own menu: auto-untap toggle and
        // reveal-hand actions. Others see commander damage / kick / infect etc.
        const selfOnlyItems = isSelfMenu ? [
            { divider: true },
            {
                label: `Auto-untap on turn start: ${player.autoUntap !== false ? 'ON' : 'OFF'}`,
                onClick: () => socket.emit('setAutoUntap', { value: !(player.autoUntap !== false) }),
            },
            {
                label: `Hand-size enforce: ${player.handSizeEnforce ? 'ON' : 'OFF'}`,
                onClick: () => socket.emit('setHandSizeEnforce', { value: !player.handSizeEnforce }),
            },
            { divider: true },
            {
                label: 'Reveal entire hand to all',
                onClick: () => socket.emit('revealHand', { targetPlayerIds: 'all' }, () => {}),
            },
            {
                label: 'Reveal entire hand to...',
                onClick: () => setPendingAction({
                    type: 'revealHandTo',
                    message: 'Click a player to reveal your hand to',
                }),
            },
            {
                label: 'Reveal specific cards from hand...',
                onClick: () => setRevealPickerOpen(true),
            },
            { divider: true },
            { label: 'Proliferate', onClick: handleProliferate },
            { label: 'Queue an extra turn', onClick: handleQueueExtraTurn },
            { label: 'Add emblem...', onClick: () => setEmblemAdderTarget(user.id) },
            { divider: true },
            { label: 'Concede', danger: true, onClick: handleConcede },
            // Dead players can downgrade themselves to spectator so their
            // zone stops taking up table space. Server-side check gates
            // this on actual elimination.
            ...((player.life <= 0 || player.conceded) ? [{
                label: 'Become spectator',
                onClick: async () => {
                    const ok = await dialog.confirm('Switch to spectator mode? You will stop taking turns and your zone will be hidden.', {
                        title: 'Spectate', confirmLabel: 'Spectate',
                    });
                    if (ok) socket.emit('becomeSpectator');
                },
            }] : []),
        ] : [];

        // Items shown only for OPPONENTS: browse-library (Bribery), add-emblem
        // (effects that put emblems on opponents), and the existing peek-and-exile.
        const opponentOnlyItems = !isSelfMenu ? [
            { divider: true },
            { label: 'Browse full library...', onClick: () => handleBrowseLibrary(player) },
            { label: 'Add emblem to them...', onClick: () => setEmblemAdderTarget(player.userId) },
            { label: 'Queue extra turn for them', onClick: () => socket.emit('queueExtraTurn', { targetPlayerId: player.userId }) },
        ] : [];

        const items = [
            { label: 'Add Counter', onClick: () => handleAddCounter(player.userId) },
            { divider: true },
            ...designationItems,
            ...cycleItems,
            { divider: true },
            {
                label: 'Commander damage...',
                onClick: () => setCmdDmgPicker({ toPlayerId: player.userId, toUsername: player.username }),
            },
            { divider: true },
            {
                label: `Infect (${player.infect || 0}/10)`,
                onClick: () => handleInfect(player.userId),
            },
            ...(player.userId !== user.id ? [
                { divider: true },
                {
                    label: 'Peek & exile top cards...',
                    onClick: () => handlePeekAndExile(player),
                },
            ] : []),
            ...opponentOnlyItems,
            { divider: true },
            {
                label: `Commander Died (${player.commanderDeaths || 0})`,
                onClick: () => socket.emit('incrementCommanderDeaths', { targetPlayerId: player.userId }),
            },
            ...(player.commanderDeaths > 0 ? [{
                label: 'Reset Commander Deaths',
                onClick: () => socket.emit('setCommanderDeaths', { targetPlayerId: player.userId, value: 0 }),
            }] : []),
            ...selfOnlyItems,
            // Per-viewer "hide this player / their background" toggles —
            // stored client-side only. Useful when you want to focus on a
            // specific opponent or their background image is noisy.
            ...(player.userId !== user.id ? [
                { divider: true },
                {
                    label: hiddenPlayers.has(player.userId) ? 'Unhide this player' : 'Hide this player',
                    onClick: () => togglePlayerHidden(player.userId),
                },
                {
                    label: hiddenBackgrounds.has(player.userId) ? 'Show their background' : 'Hide their background',
                    onClick: () => togglePlayerBgHidden(player.userId),
                },
            ] : []),
            ...(isHost && player.userId !== user.id ? [
                { divider: true },
                {
                    label: `Kick ${player.username}`,
                    danger: true,
                    onClick: async () => {
                        const ok = await dialog.confirm(`Kick ${player.username} from the room?`, { title: 'Kick player', danger: true, confirmLabel: 'Kick' });
                        if (ok) socket.emit('kickPlayer', { targetPlayerId: player.userId });
                    },
                },
            ] : []),
            // Anyone except the host themselves can start a vote-kick
            // against any other non-host player. Server also enforces the
            // host-exemption + 3-player minimum.
            ...(!isSelfMenu && player.userId !== gameState.hostId && gameState.players.length >= 3 && !gameState.voteKick ? [
                { divider: true },
                {
                    label: `Vote-kick ${player.username}`,
                    danger: true,
                    onClick: async () => {
                        const ok = await dialog.confirm(
                            `Start a vote to kick ${player.username}? Majority of non-target players must vote yes within 60s.`,
                            { title: 'Vote-kick', danger: true, confirmLabel: 'Start vote' },
                        );
                        if (!ok) return;
                        socket.emit('startVoteKick', { targetUserId: player.userId }, (res) => {
                            if (res?.error) dialog.alert(res.error, { title: 'Vote-kick' });
                        });
                    },
                },
            ] : []),
        ];
        setShowPlayerMenu({ x: e.clientX, y: e.clientY, items });
    };

    const handleDesignation = (playerId, designation, value) => {
        socket.emit('setDesignation', { targetPlayerId: playerId, designation, value });
        setShowPlayerMenu(null);
    };

    const handleCommanderDamage = async (fromId, toId) => {
        const target = gameState.players.find(p => p.userId === toId);
        const fromPlayer = gameState.players.find(p => p.userId === fromId);
        const current = target?.commanderDamageFrom?.[fromId] || 0;
        const input = await dialog.prompt(
            `Commander damage from ${fromPlayer?.username || '?'} to ${target?.username || '?'}\nCurrent: ${fmtNum(current)}/21\nEnter amount to add (negative to remove, "∞" for infinite). Affects life total.`,
            '1',
            { title: 'Commander damage' }
        );
        if (input === null) return;
        // Accept "∞"/"inf" or a plain delta.
        const s = String(input).trim().toLowerCase();
        let newDamage;
        if (s === '∞' || s === 'inf' || s === 'infinity') {
            newDamage = INFINITE;
        } else {
            const delta = parseInt(s);
            if (isNaN(delta)) return;
            newDamage = isInfinite(current) ? INFINITE : Math.max(0, current + delta);
        }
        socket.emit('setCommanderDamage', { fromPlayerId: fromId, toPlayerId: toId, damage: newDamage });
    };

    const handleInfect = async (toId) => {
        const target = gameState.players.find(p => p.userId === toId);
        const current = target?.infect || 0;
        const input = await dialog.prompt(
            `Poison counters on ${target?.username || '?'}\nCurrent: ${fmtNum(current)}/10\nEnter amount to add (negative to remove, "∞" for infinite). 10 = death.`,
            '1',
            { title: 'Infect / poison' }
        );
        if (input === null) return;
        const s = String(input).trim().toLowerCase();
        let newAmount;
        if (s === '∞' || s === 'inf' || s === 'infinity') {
            newAmount = INFINITE;
        } else {
            const delta = parseInt(s);
            if (isNaN(delta)) return;
            newAmount = isInfinite(current) ? INFINITE : Math.max(0, current + delta);
        }
        socket.emit('setInfect', { toPlayerId: toId, amount: newAmount });
    };

    // Gonti-style: look at top N of a target player's library, let the
    // caster pick one to exile face-down under their control, and send the
    // rest to the bottom in random order.
    const handlePeekAndExile = async (targetPlayer) => {
        const countStr = await dialog.prompt(
            `Look at the top N cards of ${targetPlayer.username}'s library. You'll pick one to exile face-down — the rest go to the bottom in a random order.`,
            '4',
            { title: 'Peek & exile' },
        );
        if (countStr === null) return;
        const count = parseInt(countStr, 10);
        if (isNaN(count) || count < 1) return;
        socket.emit('peekLibraryTop', { targetPlayerId: targetPlayer.userId, count }, (res) => {
            if (res?.error) { dialog.alert(res.error, { title: 'Peek' }); return; }
            setPeekSession({
                targetPlayerId: targetPlayer.userId,
                targetUsername: targetPlayer.username,
                cards: res.cards || [],
                count: (res.cards || []).length,
            });
        });
    };

    const resolvePeek = (exileInstanceId) => {
        if (!peekSession) return;
        // Randomize the return order for the non-exiled cards; this is
        // Gonti's "then put the rest on the bottom of that library in a
        // random order" behavior.
        const remaining = peekSession.cards
            .filter(c => c.instanceId !== exileInstanceId)
            .map(c => c.instanceId);
        for (let i = remaining.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
        }
        socket.emit('peekResolve', {
            targetPlayerId: peekSession.targetPlayerId,
            peekCount: peekSession.count,
            exileInstanceId,
            returnOrder: remaining,
        }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Peek resolve' });
            setPeekSession(null);
        });
    };

    const handleAddCounter = async (playerId) => {
        const name = await dialog.prompt('Counter name (e.g. poison, energy):', '', { title: 'Add counter' });
        if (!name) return;
        const target = gameState.players.find(p => p.userId === playerId);
        const current = target?.counters?.[name] || 0;
        const valStr = await dialog.prompt(`Value for ${name}?`, fmtNum(current + 1), { title: 'Counter value' });
        if (valStr === null) return;
        const val = parseGameValue(valStr);
        if (!isNaN(val)) socket.emit('setPlayerCounter', { targetPlayerId: playerId, counter: name, value: val });
    };

    const gameStarted = !!gameState.started;
    const inMulliganPhase = !!gameState.mulliganPhase;
    const myMulliganCount = me?.mulliganCount || 0;
    const myRoll = me?.firstPlayerRoll ?? null;
    const hasRolled = myRoll !== null && myRoll !== undefined;
    const rollCount = (gameState.players || []).filter(p => typeof p.firstPlayerRoll === 'number').length;
    const totalPlayers = (gameState.players || []).length;
    // Mulligan sequence: initial draw 7 → mulligan 1 draws 7 → 2 draws 6 →
    // 3 draws 5 → blocked. Allow up to 3 mulligans total.
    const canMulligan = !gameStarted || inMulliganPhase || myMulliganCount < 3;

    // ─── Timers — read server-authoritative timestamps, tick locally ──
    // Server stores gameStartedAt, turnStartedAt, cumulativeTurnTime.
    // Client computes elapsed = now - timestamp every second for display.
    // Falls back to client-local timestamps if server hasn't sent them yet
    // (e.g. server hasn't been restarted with the timer code).
    const serverGameStart = gameState?.gameStartedAt;
    const serverTurnStart = gameState?.turnStartedAt;
    const serverCumulative = gameState?.cumulativeTurnTime || {};
    const [gameStartFallback] = useState(() => Date.now());
    const [turnStartFallback, setTurnStartFallback] = useState(() => Date.now());
    const prevTurnIndexRef = useRef(gameState?.turnIndex);
    const [fallbackCumulative, setFallbackCumulative] = useState({});

    const effectiveGameStart = serverGameStart || gameStartFallback;
    const effectiveTurnStart = serverTurnStart || turnStartFallback;
    const cumulativeTurnTime = Object.keys(serverCumulative).length > 0 ? serverCumulative : fallbackCumulative;

    const [gameElapsed, setGameElapsed] = useState(0);
    const [turnElapsed, setTurnElapsed] = useState(0);

    useEffect(() => {
        if (!gameStarted) return;
        const timer = setInterval(() => {
            setGameElapsed(Date.now() - effectiveGameStart);
            setTurnElapsed(Date.now() - effectiveTurnStart);
        }, 1000);
        return () => clearInterval(timer);
    }, [gameStarted, effectiveGameStart, effectiveTurnStart]);

    // Fallback: track turn changes client-side if server doesn't have timers
    useEffect(() => {
        if (!gameStarted || serverTurnStart) return; // server handles it
        const currentIdx = gameState?.turnIndex;
        if (currentIdx !== prevTurnIndexRef.current) {
            const prevPlayer = gameState?.players?.[prevTurnIndexRef.current];
            if (prevPlayer) {
                const elapsed = Date.now() - turnStartFallback;
                setFallbackCumulative(prev => ({
                    ...prev,
                    [prevPlayer.userId]: (prev[prevPlayer.userId] || 0) + elapsed,
                }));
            }
            setTurnStartFallback(Date.now());
            setTurnElapsed(0);
            prevTurnIndexRef.current = currentIdx;
        }
    }, [gameState?.turnIndex, gameStarted, serverTurnStart, turnStartFallback]);

    const handleRollForFirstPlayer = () => {
        socket.emit('rollForFirstPlayer', {}, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Roll' });
        });
    };

    // ─── Pending-action resolver (two-step "pick target" pattern) ───
    // When pendingAction is set, card clicks and player clicks resolve it
    // instead of their normal behavior.
    const resolvePendingCard = useCallback((targetCard) => {
        if (!pendingAction) return;
        const { type, sourceInstanceId } = pendingAction;
        if (type === 'attach') {
            socket.emit('setCardField', {
                instanceId: sourceInstanceId,
                field: 'attachedTo',
                value: targetCard.instanceId,
            });
        }
        setPendingAction(null);
    }, [pendingAction]);

    const resolvePendingPlayer = useCallback((targetPlayer) => {
        if (!pendingAction) return;
        const { type, sourceInstanceId } = pendingAction;
        if (type === 'attack') {
            socket.emit('setCardField', {
                instanceId: sourceInstanceId,
                field: 'attackingPlayerId',
                value: targetPlayer.userId,
            });
        } else if (type === 'revealTo') {
            socket.emit('revealCard', {
                instanceId: sourceInstanceId,
                targetPlayerIds: [targetPlayer.userId],
            });
        } else if (type === 'revealHandTo') {
            socket.emit('revealHand', { targetPlayerIds: [targetPlayer.userId] });
        }
        setPendingAction(null);
    }, [pendingAction]);

    // ─── Big-batch action handlers (all wired as props into PlayerZone) ───
    const handleCloneCard = (card) => {
        socket.emit('cloneCard', { instanceId: card.instanceId }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Clone' });
        });
    };

    const handleForetell = (card) => {
        socket.emit('foretellCard', { instanceId: card.instanceId }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Foretell' });
        });
    };

    const handleCastForetold = (card) => {
        socket.emit('castForetold', { instanceId: card.instanceId }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Cast foretold' });
        });
    };

    const handleCastFromZone = (card, fromZone, exileAfter) => {
        socket.emit('castFromZone', { instanceId: card.instanceId, fromZone, exileAfter }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Cast' });
        });
    };

    const handleTakeControl = (card, untilEndOfTurn) => {
        socket.emit('takeControl', { instanceId: card.instanceId, untilEndOfTurn }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Take control' });
        });
    };

    const handleShowCardFieldEditor = (card, field) => {
        setCardFieldEditor({ card, field });
    };

    const [proliferateModalOpen, setProliferateModalOpen] = useState(false);
    const handleProliferate = () => {
        setProliferateModalOpen(true);
    };

    const handleConcede = async () => {
        const ok = await dialog.confirm('Concede the game?', { title: 'Concede', danger: true, confirmLabel: 'Concede' });
        if (!ok) return;
        socket.emit('concede', () => {});
    };

    const handleQueueExtraTurn = () => {
        socket.emit('queueExtraTurn', { targetPlayerId: user.id }, (res) => {
            if (res?.error) dialog.alert(res.error, { title: 'Extra turn' });
        });
    };

    const handleBrowseLibrary = (player) => {
        socket.emit('browseLibraryFull', { targetPlayerId: player.userId }, (res) => {
            if (res?.error) { dialog.alert(res.error, { title: 'Browse library' }); return; }
            setBrowseLibraryFor({ player, library: res.library || [] });
        });
    };

    // London-mulligan: when the server flags pending bottoming, prompt the
    // user to pick the cards. Triggered by an effect on `me.mulliganBottomPending`.
    useEffect(() => {
        if (me?.mulliganBottomPending > 0 && !mulliganBottomOpen) {
            setMulliganBottomOpen(true);
        }
        if (!me?.mulliganBottomPending && mulliganBottomOpen) {
            setMulliganBottomOpen(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [me?.mulliganBottomPending]);

    // Avatar color persistence. The server's default avatar color is a
    // deterministic hash of userId, so a new room's playerState always starts
    // with that hash even if you previously picked a different color in another
    // room. Persist the user's choice in localStorage (keyed by userId so
    // accounts don't share) and re-emit it whenever we land in a room with a
    // different value. This makes the picked color sticky across rooms / page
    // reloads / logout-login.
    useEffect(() => {
        if (!me?.userId) return;
        let preferred;
        try { preferred = localStorage.getItem(`mtg_avatarColor_${me.userId}`); } catch (_) { /* private mode */ }
        if (!preferred || !/^#[0-9a-fA-F]{6}$/.test(preferred)) return;
        if (me.avatarColor === preferred) return;
        socket.emit('setAvatarColor', { color: preferred });
    }, [me?.userId, me?.avatarColor]);

    // Everything the 3d table's hud needs from this shell. The modals and
    // socket listeners all stay here; the tabletop only asks for them.
    const tabletopActions = {
        maximize: setMaximizedCard,
        nextTurn: handleNextTurn,
        untapAll: handleUntapAll,
        undo: handleUndo,
        mulligan: handleMulligan,
        rollFirst: handleRollForFirstPlayer,
        startGame: handleStartGame,
        loadDeck: handleLoadDeck,
        viewDeck: handleViewDeck,
        scry: handleScry,
        tutor: handleTutor,
        viewLibrary: handleViewLibrary,
        playerMenu: handlePlayerContextMenu,
        openSearch: setShowSearch,
        openDice: () => setShowDicePicker(true),
        openCustom: () => setCustomCardModal(true),
        openSettings: () => setSettingsModalOpen(true),
        openGuide: () => setGuideOpen(true),
        openDraft: () => setDraftSetupOpen(true),
        openBracket: () => setBracketOpen(true),
        hasBracket: !!gameState?.draftState?.tournament,
        openMulliganBottom: () => setMulliganBottomOpen(true),
        leave: onLeave,
        toggle2d: toggleBoardMode,
        alert: (msg) => dialog.alert(msg),
        promptText: (msg, def) => dialog.prompt(msg, def),
        prompt: async (msg, def) => { const v = await dialog.prompt(msg, def); const n = parseInt(v, 10); return isNaN(n) ? 0 : n; },
        copyInvite: async () => {
            const code = roomCode || gameState.roomCode;
            if (!roomCodeRevealed) { setRoomCodeRevealed(true); return; }
            try {
                await navigator.clipboard?.writeText(`${window.location.origin}/invite/${code}`);
                setRoomCodeCopied(true);
                setTimeout(() => setRoomCodeCopied(false), 1500);
            } catch (_) {}
        },
        roomCodeLabel: roomCodeCopied ? 'Link copied' : roomCodeRevealed ? (roomCode || gameState.roomCode) : '••••••',
        isHost,
        canMulligan,
        hasRolled,
        myRoll,
        rollCount,
        turnElapsed,
        gameElapsed,
        pendingAction,
        startPending: setPendingAction,
        resolvePendingCard,
        resolvePendingPlayer,
        counterModal: setCounterModalCard,
        noteEditor: setNoteEditor,
        cardFieldEditor: handleShowCardFieldEditor,
        cloneCard: handleCloneCard,
        takeControl: handleTakeControl,
        castFromZone: handleCastFromZone,
        foretell: handleForetell,
        castForetold: handleCastForetold,
        optimisticUpdateCard,
        optimisticUpdatePlayer,
    };

    return (
        <div ref={gameBoardRef} className={`game-board ${compactMode && !tt3d ? 'compact-mode' : ''} ${tt3d ? 'tt-mode-on' : ''}`}>
            {tt3d && (
                <Tabletop
                    gameState={gameState}
                    user={user}
                    isSpectator={isSpectator}
                    isTouch={isTouch}
                    selectedIds={selectedIds}
                    onSelectionChange={setSelectedIds}
                    a={tabletopActions}
                />
            )}
            {!tt3d && (<>
            {/* Top bar */}
            <div className="game-topbar">
                <div className="topbar-left">
                    <img src="/mtg-logo.svg?v=2" alt="" className="topbar-logo" />
                    <span className="topbar-version">v{VERSION}</span>
                    <button
                        type="button"
                        className={`room-code ${roomCodeRevealed ? 'revealed' : 'hidden'}`}
                        title={roomCodeRevealed ? 'Click to copy invite link' : 'Click to reveal room code'}
                        onClick={async () => {
                            const code = roomCode || gameState.roomCode;
                            if (!roomCodeRevealed) {
                                setRoomCodeRevealed(true);
                                return;
                            }
                            // Already revealed — a second click copies the invite link.
                            try {
                                const url = `${window.location.origin}/invite/${code}`;
                                await navigator.clipboard?.writeText(url);
                                setRoomCodeCopied(true);
                                setTimeout(() => setRoomCodeCopied(false), 1500);
                            } catch (err) {
                                console.warn('[room-code] copy failed:', err);
                            }
                        }}
                    >
                        Room: {roomCodeRevealed ? (roomCode || gameState.roomCode) : '••••••'}
                        {roomCodeCopied && <span className="room-code-copied"> copied</span>}
                    </button>
                    {inMulliganPhase ? (
                        <>
                            <span className="turn-info mulligan-phase-info">
                                Mulligan phase — <strong>{rollCount}/{totalPlayers}</strong> rolled
                            </span>
                            {!isSpectator && !hasRolled && (
                                <button
                                    onClick={handleRollForFirstPlayer}
                                    className="small-btn primary-btn"
                                    title="Click when your mulligans are done. Rolls a d20 for first-player order."
                                >
                                    Ready & Roll d20
                                </button>
                            )}
                            {!isSpectator && hasRolled && (
                                <span className="mulligan-my-roll" title="Your d20 result">
                                    You rolled <strong>{myRoll}</strong>
                                </span>
                            )}
                        </>
                    ) : (
                        <>
                            <span className="turn-info">
                                Turn: <strong>{turnPlayer?.username || '?'}</strong>
                                {gameStarted && (
                                    <span className="turn-timer" title={`This turn: ${fmtTimer(turnElapsed)}\nTotal for ${turnPlayer?.username || '?'}: ${fmtTimer((cumulativeTurnTime[turnPlayer?.userId] || 0) + (gameState?.turnIndex === prevTurnIndexRef.current ? turnElapsed : 0))}`}>
                                        {' '}{fmtTimer(turnElapsed)}
                                    </span>
                                )}
                                {gameStarted && (gameState.settings?.maxTurnSeconds || 0) > 0 && (() => {
                                    // Countdown until the server auto-ends the
                                    // turn. Render amber when <10s remain, red
                                    // when <3s. The server is authoritative so
                                    // this is a visual nudge only.
                                    const cap = gameState.settings.maxTurnSeconds;
                                    const remainMs = Math.max(0, cap * 1000 - turnElapsed);
                                    const s = Math.ceil(remainMs / 1000);
                                    const cls = remainMs < 3000 ? 'critical' : remainMs < 10000 ? 'warn' : '';
                                    return (
                                        <span className={`turn-timer-cap ${cls}`} title={`Turn auto-ends in ${s}s (max ${cap}s)`}>
                                            · ⏱ {s}s
                                        </span>
                                    );
                                })()}
                            </span>
                            {gameStarted && (
                                <span className="game-timer" title="Total game time">
                                    {fmtTimer(gameElapsed)}
                                </span>
                            )}
                            {gameStarted && !isSpectator && (
                                <button onClick={handleNextTurn} className="small-btn turn-end-btn">End Turn</button>
                            )}
                        </>
                    )}
                    {/* Extra-turn indicator — shows who's queued for an extra turn next */}
                    {Array.isArray(gameState.extraTurns) && gameState.extraTurns.length > 0 && (
                        <span className="extra-turn-indicator" title="Extra turns queued">
                            ↺ {gameState.extraTurns.length}: {gameState.extraTurns.map(t => t.ownerName).join(', ')}
                            {!isSpectator && <button className="small-btn" style={{ marginLeft: 4 }} onClick={() => socket.emit('removeExtraTurn', { index: 0 })}><Icon name="close" size={16} /></button>}
                        </span>
                    )}
                    {/* Stack indicator — auto-shown when non-empty */}
                    {Array.isArray(gameState.stack) && gameState.stack.length > 0 && (
                        <span className="stack-indicator" title="The stack — top spell resolves first">
                            Stack: {gameState.stack.length}
                            <button className="small-btn" style={{ marginLeft: 4 }} onClick={() => setStackPanelOpen(o => !o)}>{stackPanelOpen ? 'Hide' : 'Show'}</button>
                        </span>
                    )}
                    {isSpectator && (
                        <>
                            <span className="spectator-badge">Spectating</span>
                            {/* Perspective mode — only spectators see this. Picking
                                a player switches the spectator's view to that player's
                                perspective (their hand visible, others hidden). Useful
                                for coaching streams. Default: see all hands. */}
                            <select
                                className="spec-perspective-select"
                                value={gameState.viewerPerspectiveOf || ''}
                                onChange={e => socket.emit('setSpectatorPerspective', { targetPlayerId: e.target.value || null })}
                                title="View as a specific player (their hand only)"
                            >
                                <option value="">View: all hands</option>
                                {gameState.players.map(p => (
                                    <option key={p.userId} value={p.userId}>View as: {p.username}</option>
                                ))}
                            </select>
                        </>
                    )}
                    {gameState.spectators && gameState.spectators.length > 0 && (
                        <span className="spectator-count-wrapper">
                            <button
                                className="spectator-count"
                                type="button"
                                onClick={() => setShowSpectatorList(v => !v)}
                                title="Click to see who's watching"
                            >
                                <Icon name="eye" size={13} /> {gameState.spectators.length} watching
                            </button>
                            {showSpectatorList && (
                                <div className="spectator-list-popover" onMouseLeave={() => setShowSpectatorList(false)}>
                                    <div className="spectator-list-head">Spectators</div>
                                    {gameState.spectators.map(s => (
                                        <div key={s.userId} className={`spectator-list-row ${s.connected ? 'online' : 'offline'}`}>
                                            <span className={`dot ${s.connected ? 'online' : 'offline'}`} />
                                            {s.username}
                                            {isHost && (
                                                <button className="spectator-kick-btn" title={`Kick ${s.username}`} onClick={(e) => { e.stopPropagation(); socket.emit('kickSpectator', { targetUserId: s.userId }); }}><Icon name="close" size={16} /></button>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </span>
                    )}
                </div>
                <div className="topbar-right">
                    {/* Spectators don't get any game-action buttons — they can
                        only view, chat, and open the guide. All mutating events
                        are also rejected server-side as a backstop. */}
                    {!isSpectator && !gameStarted && isHost && (
                        <button onClick={handleStartGame} className="primary-btn small-btn">Start Game</button>
                    )}
                    {!isSpectator && !gameStarted && (
                        <>
                            <button onClick={handleLoadDeck} className="small-btn">Load Deck</button>
                            {isHost && <button onClick={() => setDraftSetupOpen(true)} className="small-btn">Draft / Sealed</button>}
                        </>
                    )}
                    {gameState?.draftState?.tournament && (
                        <button onClick={() => setBracketOpen(true)} className="small-btn" title="View tournament bracket">Bracket</button>
                    )}
                    {isHost && !gameState?.draftState?.tournament && gameState?.draftState?.phase === 'complete' && (
                        <button onClick={() => socket.emit('tournament:start')} className="small-btn primary-btn" title="Start tournament bracket">Start Tournament</button>
                    )}
                    {!isSpectator && gameStarted && (
                        <div className="topbar-group">
                            <button onClick={handleUntapAll} className="small-btn" title="Untap all your tapped permanents">Untap All</button>
                            <button onClick={handleUndo} className="small-btn" title="Undo last action">Undo</button>
                            <button onClick={handleMulligan} className="small-btn" disabled={!canMulligan} title={canMulligan ? `Mulligan (draws ${Math.max(5, 8 - (myMulliganCount + 1))} next)` : 'No more mulligans'}>Mulligan</button>
                        </div>
                    )}
                    {!isSpectator && gameStarted && (
                        <div className="topbar-group">
                            <button onClick={handleViewDeck} className="small-btn" title="View your full decklist">Deck</button>
                            <button onClick={() => setShowSearch('token')} className="small-btn" title="Search for tokens">Tokens</button>
                            <button onClick={() => setShowSearch('add')} className="small-btn" title="Search for any card">Search</button>
                            <button onClick={() => setShowDicePicker(true)} className="small-btn" title="Roll dice or flip coins">Roll</button>
                            <button onClick={() => setCustomCardModal(true)} className="small-btn" title="Create or play a custom card">Custom</button>
                        </div>
                    )}
                    <div className="topbar-group topbar-utils">
                        {webglAvailable() && (
                            <button onClick={toggleBoardMode} className="small-btn primary-btn" title="Switch to the 3d table">3D</button>
                        )}
                        <SoundToggleButton />
                        <button onClick={() => setSettingsModalOpen(true)} className="topbar-icon-btn" title="Game settings">
                            <Icon name="settings" size={16} />
                        </button>
                        <button onClick={() => setGuideOpen(true)} className="topbar-icon-btn" title="How to play">
                            <Icon name="help" size={16} />
                        </button>
                        {!isSpectator && (
                            <button onClick={() => setBgModal(true)} className="topbar-icon-btn" title="Set background image">
                                <Icon name="image" size={16} />
                            </button>
                        )}
                    </div>
                    <div className="topbar-group topbar-toggles">
                        {!isTouch && (
                            <label className="compact-toggle small-btn" title="Share cursor with other desktop players">
                                <input type="checkbox" checked={cursorShareEnabled} onChange={e => setCursorShareEnabled(e.target.checked)} />
                                Cursor
                            </label>
                        )}
                        <label className="compact-toggle small-btn" title="Toggle compact layout">
                            <input type="checkbox" checked={compactMode} onChange={e => setCompactMode(e.target.checked)} />
                            Compact
                        </label>
                    </div>
                    <button onClick={onLeave} className="small-btn danger" title="Leave the room">Leave</button>
                </div>
            </div>

            {/* Pending-action banner — shows when the user is in "pick target" mode */}
            {pendingAction && (
                <div className="pending-action-banner">
                    <span>{pendingAction.message || 'Click a target...'}</span>
                    <button className="small-btn" onClick={() => setPendingAction(null)}>Cancel</button>
                </div>
            )}

            {gameState.voteKick && (
                <VoteKickBanner
                    vote={gameState.voteKick}
                    userId={user.id}
                    isHost={isHost}
                />
            )}

            {/* Player zones */}
            <div className={`player-zones players-${gameState.players.length}`}>
                {(() => {
                    const renderPlayer = (player, idx) => {
                        const isSelf = player.userId === user.id;
                        // Hidden players render as a tiny bar with a show button —
                        // still reachable, but they don't eat grid space.
                        if (!isSelf && hiddenPlayers.has(player.userId)) {
                            return (
                                <div key={player.userId} className="player-zone-wrapper is-other player-zone-hidden">
                                    <div className="player-zone-hidden-bar">
                                        <span className="player-zone-hidden-name">{player.username} · hidden</span>
                                        <span className="player-zone-hidden-life">{fmtNum(player.life)} life</span>
                                        <button className="small-btn" onClick={() => togglePlayerHidden(player.userId)}>Show</button>
                                    </div>
                                </div>
                            );
                        }
                        // Per-viewer background suppression — blank out the
                        // player.background so the zone renders with no bg
                        // image for this viewer only.
                        const viewPlayer = (!isSelf && hiddenBackgrounds.has(player.userId))
                            ? { ...player, background: null }
                            : player;
                        return (
                            <div key={player.userId} className={`player-zone-wrapper ${isSelf ? 'is-self' : 'is-other'}`}>
                                <PlayerZone
                                    player={viewPlayer}
                                    isOwner={isSelf}
                                    userId={user.id}
                                    allPlayers={gameState.players}
                                    onMaximizeCard={setMaximizedCard}
                                    onScry={isSelf ? handleScry : undefined}
                                    onTutor={isSelf ? handleTutor : undefined}
                                    onViewLibrary={isSelf ? handleViewLibrary : undefined}
                                    onPlayerContextMenu={(e) => handlePlayerContextMenu(e, player)}
                                    selectedIds={selectedIds}
                                    onToggleSelect={toggleSelect}
                                    onClearSelection={clearSelection}
                                    compact={compactMode && !isSelf}
                                    isCurrentTurn={idx === gameState.turnIndex}
                                    touchMode={isTouch}
                                    spectating={isSpectator}
                                    gameStarted={gameStarted}
                                    onCloneCard={handleCloneCard}
                                    onShowCardFieldEditor={handleShowCardFieldEditor}
                                    onTakeControl={handleTakeControl}
                                    onCastFromZone={handleCastFromZone}
                                    onForetellCard={handleForetell}
                                    onCastForetold={handleCastForetold}
                                    cumulativeTurnTime={cumulativeTurnTime[player.userId] || 0}
                                    currentTurnElapsed={idx === gameState.turnIndex ? turnElapsed : 0}
                                    pendingAction={pendingAction}
                                    onStartPendingAction={setPendingAction}
                                    onResolvePendingCard={resolvePendingCard}
                                    onResolvePendingPlayer={resolvePendingPlayer}
                                    optimisticUpdateCard={optimisticUpdateCard}
                                    optimisticUpdatePlayer={optimisticUpdatePlayer}
                                    touchInteractMode={touchInteractMode}
                                    format={gameState.settings?.format || 'commander'}
                                    piles={gameState.piles || []}
                                />
                            </div>
                        );
                    };

                    if (compactMode) {
                        const self = gameState.players.find(p => p.userId === user.id);
                        const others = gameState.players.filter(p => p.userId !== user.id);
                        // In compact mode with 3+ opponents, reverse the second
                        // half so the strip reads clockwise left-to-right.
                        let orderedOthers = others;
                        if (others.length >= 3) {
                            const half = Math.ceil(others.length / 2);
                            orderedOthers = [...others.slice(0, half), ...others.slice(half).reverse()];
                        }
                        return (
                            <>
                                {self && renderPlayer(self, gameState.players.indexOf(self))}
                                {orderedOthers.length > 0 && (
                                    <div className="others-row">
                                        {orderedOthers.map(p => renderPlayer(p, gameState.players.indexOf(p)))}
                                    </div>
                                )}
                            </>
                        );
                    }
                    // Clockwise visual: for 4+ players in a 2-row grid, the
                    // bottom row reads right-to-left so the turn order flows
                    // clockwise around the table instead of Z-pattern.
                    const total = gameState.players.length;
                    // Team-aware ordering: put all of the viewer's teammates
                    // on the same side as them (bottom row) so a team reads
                    // as a single front. self goes last in the list so after
                    // the clockwise reverse below, self lands at the left of
                    // the bottom row (the "natural" home position).
                    const selfP = gameState.players.find(p => p.userId === user.id);
                    const hasTeams = !!selfP?.teamId && gameState.players.some(p => p.teamId && p.userId !== user.id);
                    const orderedPlayers = (() => {
                        if (!hasTeams) return gameState.players;
                        const myTeam = selfP.teamId;
                        const opponents = gameState.players.filter(p => p.teamId !== myTeam);
                        const teammates = gameState.players.filter(p => p.teamId === myTeam && p.userId !== user.id);
                        // Opponents first → top row. Teammates then self → bottom row.
                        return [...opponents, ...teammates, selfP];
                    })();
                    if (total >= 4) {
                        const cols = total <= 4 ? 2 : total <= 6 ? 3 : 4;
                        const topRow = orderedPlayers.slice(0, cols);
                        const bottomRow = [...orderedPlayers.slice(cols)].reverse();
                        return [...topRow, ...bottomRow].map(p => renderPlayer(p, gameState.players.indexOf(p)));
                    }
                    return orderedPlayers.map(p => renderPlayer(p, gameState.players.indexOf(p)));
                })()}
            </div>
            </>)}

            {/* Selection action bar — hidden for spectators, since all the
                actions it exposes mutate shared state and the server would
                reject them anyway. */}
            {!isSpectator && selectedIds.size > 0 && (
                <div className={`selection-bar ${isTouch ? 'touch-toolbar' : ''}`}>
                    <span className="selection-count">
                        {selectedIds.size === 1 && firstSelectedCard
                            ? firstSelectedCard.name || '1 selected'
                            : `${selectedIds.size} selected`}
                    </span>
                    {/* Single-card-only actions */}
                    {selectedIds.size === 1 && firstSelectedCard && (
                        <>
                            <button onClick={() => setMaximizedCard(firstSelectedCard)}>View</button>
                            <button onClick={() => socket.emit('revealCard', { instanceId: firstSelectedCard.instanceId, targetPlayerIds: 'all' })}>Reveal</button>
                        </>
                    )}
                    {/* Flip works on any number of selected cards. Each card gets the
                        right event based on whether it's a DFC (has backImageUri). */}
                    <button
                        onClick={() => {
                            const ids = Array.from(selectedIds);
                            for (const id of ids) {
                                const c = findCardWithZone(id)?.card;
                                const ev = c?.backImageUri ? 'flipCard' : 'toggleFaceDown';
                                socket.emit(ev, { instanceId: id });
                            }
                        }}
                        title="Flip — swap sides on DFCs, toggle face-down otherwise"
                    >Flip</button>
                    {/* Counter + Note work for any number of selected cards.
                        For multi-select, the counter/note is applied to every
                        selected card. */}
                    <button onClick={() => {
                        if (firstSelectedCard) setCounterModalCard(firstSelectedCard);
                    }}>+Counter</button>
                    <button onClick={() => {
                        if (firstSelectedCard) setNoteEditor({ instanceId: firstSelectedCard.instanceId, bulkIds: selectedIds.size > 1 ? Array.from(selectedIds) : null });
                    }}>Note</button>
                    <button onClick={() => bulkTap()} title="Toggle tap/untap selected cards. Shortcut: spacebar">Tap</button>
                    <button
                        onClick={() => {
                            const ids = Array.from(selectedIds);
                            for (const id of ids) {
                                const c = findCardWithZone(id)?.card;
                                if (c) socket.emit('cloneCard', { instanceId: c.instanceId });
                            }
                        }}
                        title="Clone each selected card (creates token copies on the battlefield)"
                    >Clone</button>
                    <button onClick={() => bulkMove('battlefield')} title="Move to battlefield">→ BF</button>
                    <button onClick={() => bulkMove('hand')} title="Move to hand">→ Hand</button>
                    <button onClick={() => bulkMove('graveyard')} title="Move to graveyard">→ GY</button>
                    <button onClick={() => bulkMove('exile')} title="Move to exile">→ Exile</button>
                    <button onClick={(e) => bulkMove('library', 'top', e.shiftKey)} title="To top of library. Shift+click = random order">→ Top Lib</button>
                    <button onClick={(e) => bulkMove('library', undefined, e.shiftKey)} title="To bottom of library. Shift+click = random order">→ Bot Lib</button>
                    {['commander', 'brawl', 'oathbreaker'].includes(gameState.settings?.format) && <button onClick={() => bulkMove('commandZone')}>→ Cmd</button>}
                    <button onClick={clearSelection}>Clear</button>
                </div>
            )}

            {/* Drawing overlay — spectators see everyone's strokes but can't
                draw. Pass a no-op toggle + forced-off enabled so the canvas is
                purely read-only and the toggle button is hidden by CSS below. */}
            {!tt3d && (
            <DrawingCanvas
                drawings={gameState.drawings}
                enabled={!isSpectator && drawingEnabled}
                onToggle={isSpectator ? () => {} : (() => setDrawingEnabled(!drawingEnabled))}
                hideToggle={isSpectator}
                hidden={drawingsHidden}
                onToggleHidden={() => setDrawingsHidden(h => !h)}
                penStateRef={penStateRef}
                onPenColorChange={(newColor) => {
                    // Push a one-off cursorMove with the new color so other
                    // players see the cursor recolor immediately instead of
                    // waiting for the next mouse movement.
                    if (!cursorsEligible) return;
                    const pen = penStateRef.current;
                    if (!pen.enabled || pen.tool !== 'pen') return;
                    const last = lastCursorPosRef.current;
                    if (!last) return;
                    socket.emit('cursorMove', {
                        x: last.x,
                        y: last.y,
                        aspectRatio: last.aspectRatio,
                        color: newColor,
                    });
                }}
            />
            )}

            {/* Shared piles — floating toggle + slide-in panel. The 3d table
                shows them on the felt instead. */}
            {!tt3d && <PilesPanel
                piles={gameState.piles || []}
                players={gameState.players}
                userId={user.id}
                spectating={isSpectator}
                onMaximizeCard={setMaximizedCard}
            />}

            {/* Chat — always rendered, collapsible */}
            <Chat
                messages={gameState.chat || []}
                currentUserId={user.id}
                open={chatOpen}
                onToggle={() => setChatOpen(o => !o)}
                players={gameState.players}
            />

            {/* Action log — slide-in side panel, visible to players and spectators */}
            <ActionLog
                history={gameState.actionHistory || []}
                players={gameState.players}
                open={actionLogOpen}
                onToggle={() => setActionLogOpen(o => !o)}
            />

            {/* Live cursor overlay — only rendered for eligible (non-touch +
                non-compact) viewers. Incoming events are still received by
                everyone but the component won't mount outside eligibility. */}
            {cursorsEligible && !tt3d && (
                <Cursors containerRef={gameBoardRef} currentUserId={user.id} players={gameState.players} />
            )}

            {/* Guide / How-to-play */}
            {guideOpen && <Guide onClose={() => setGuideOpen(false)} />}

            {/* Draft/Sealed setup modal */}
            {draftSetupOpen && (
                <DraftSetup
                    onClose={() => setDraftSetupOpen(false)}
                    isHost={isHost}
                />
            )}

            {/* Tournament bracket */}
            {bracketOpen && gameState?.draftState?.tournament && (
                <TournamentBracket
                    tournament={gameState.draftState.tournament}
                    isHost={isHost}
                    userId={user.id}
                    onClose={() => setBracketOpen(false)}
                />
            )}

            {/* Draft pick screen — shown during draft picking phase */}
            {gameState?.draftState?.mode === 'draft' && gameState.draftState.phase === 'picking' && draftPack && (
                <div className="modal-overlay">
                    <div className="modal draft-pick-modal">
                        <DraftPick
                            pack={draftPack}
                            round={draftRound}
                            pickNumber={draftPickNumber}
                            totalRounds={draftTotalRounds}
                            picks={draftPicks}
                            isNewPack={draftIsNewPack}
                            setCode={draftSetCode}
                            onMaximize={setMaximizedCard}
                        />
                    </div>
                </div>
            )}

            {/* Sealed/Draft deck builder — shown during building phase */}
            {sealedPool && !sealedSubmitted && (
                <div className="modal-overlay">
                    <div className="modal sealed-builder-modal">
                        <SealedBuilder
                            pool={sealedPool}
                            mode={gameState?.draftState?.mode || 'sealed'}
                            setCode={gameState?.draftState?.setCode || draftSetCode}
                            onSubmit={() => setSealedSubmitted(true)}
                            onMaximize={setMaximizedCard}
                        />
                    </div>
                </div>
            )}

            {/* Revealed hand viewer — fired by handRevealed socket event.
                Cards open CardMaximized on click; that modal is a body-level
                portal so it naturally renders above this one. */}
            {revealedHand && (
                <div className="modal-overlay reveal-top" onClick={(e) => { if (e.target === e.currentTarget) onDismissRevealedHand(); }}>
                    <div className="modal revealed-hand-modal">
                        <div className="modal-header">
                            <h3>{revealedHand.revealedByName || 'Someone'} revealed their hand</h3>
                            <button className="close-btn" onClick={onDismissRevealedHand}><Icon name="close" size={16} /></button>
                        </div>
                        <div className="revealed-hand-grid">
                            {(revealedHand.cards || []).length === 0 && <div className="muted">Empty hand.</div>}
                            {(revealedHand.cards || []).map((c, i) => (
                                <div key={c.instanceId || i} className="revealed-hand-card">
                                    <Card
                                        card={c}
                                        onClick={() => setMaximizedCard(c)}
                                    />
                                    <div className="revealed-hand-name">{c.name}</div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {/* Peek & exile (Gonti) resolver. Shows the top N cards of the
                target's library and asks the caster which to exile. */}
            {peekSession && (
                <div className="modal-overlay" style={{ zIndex: 1100 }}>
                    <div className="modal peek-exile-modal">
                        <div className="modal-header">
                            <h3>Looking at top {peekSession.count} of {peekSession.targetUsername}'s library</h3>
                            <button className="close-btn" onClick={() => setPeekSession(null)}><Icon name="close" size={16} /></button>
                        </div>
                        <p className="muted">Pick one card to exile face-down under your control. The rest go to the bottom in random order.</p>
                        <div className="revealed-hand-grid">
                            {peekSession.cards.map((c) => (
                                <div key={c.instanceId} className="revealed-hand-card">
                                    <Card card={c} onClick={() => setMaximizedCard(c)} />
                                    <div className="revealed-hand-name">{c.name}</div>
                                    <button
                                        className="small-btn primary-btn"
                                        onClick={() => resolvePeek(c.instanceId)}
                                    >Exile this</button>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {/* Victory animation overlay */}
            {victoryAnim && (
                <div className="victory-overlay">
                    <div className="victory-content">
                        <div className="victory-crown"><Icon name="crown" size={56} /></div>
                        <div className="victory-label">Victory</div>
                        <div className="victory-name">{victoryAnim.username}</div>
                        <div className="victory-sub">is the last player standing</div>
                    </div>
                </div>
            )}

            {/* Modals */}
            {showSearch && <CardSearch mode={showSearch} onClose={() => setShowSearch(null)} deckTokens={me?.deckTokens} />}
            {maximizedCard && (() => {
                // Compute attachment info for the maximized card so it can
                // display "Attached to X" or "Equipped by Y" in the detail view.
                const allBf = [];
                for (const p of gameState.players) {
                    for (const c of (p.zones?.battlefield || [])) allBf.push(c);
                }
                const bfMap = {};
                for (const c of allBf) bfMap[c.instanceId] = c;
                const maxAttachedToName = liveMaximizedCard?.attachedTo && bfMap[liveMaximizedCard.attachedTo]
                    ? bfMap[liveMaximizedCard.attachedTo].name : null;
                const maxAttachments = allBf
                    .filter(c => c.attachedTo === liveMaximizedCard?.instanceId)
                    .map(c => ({ name: c.name, imageUri: c.imageUri }));
                return (
                    <CardMaximized
                        card={liveMaximizedCard}
                        onClose={() => setMaximizedCard(null)}
                        onClickCard={(c) => setMaximizedCard(c)}
                        onAddNote={isSpectator ? undefined : (instanceId) => setNoteEditor({ instanceId })}
                        onAddCounter={isSpectator ? undefined : (c) => setCounterModalCard(c)}
                        allPlayers={gameState.players}
                        userId={user.id}
                        currentZone={liveMaximizedInfo?.zone}
                        readOnly={isSpectator}
                        // Owner = card is in the viewer's own zones (not a pile,
                        // not another player's zones). Cosmetics are owner-only.
                        isOwner={!!liveMaximizedInfo?.player && liveMaximizedInfo.player.userId === user.id}
                        attachedToName={maxAttachedToName}
                        attachments={maxAttachments.length > 0 ? maxAttachments : null}
                        loadedDeckId={loadedDeckId}
                    />
                );
            })()}
            {noteEditor && <NoteEditor instanceId={noteEditor.instanceId} onClose={() => setNoteEditor(null)} />}
            {revealedCard && (
                <div className="modal-overlay">
                    <div className="card-revealed">
                        <CardMaximized
                            card={revealedCard}
                            onClose={onDismissReveal}
                            readOnly
                            heading={revealedCard.revealedBy === user.id ? 'You reveal' : `${gameState.players.find(p => p.userId === revealedCard.revealedBy)?.username || 'Someone'} reveals`}
                        />
                    </div>
                </div>
            )}
            {showScry && <ScryModal cards={scryCards} onClose={() => setShowScry(false)} />}
            {scryCountModal && <ScryCountModal onCancel={() => setScryCountModal(false)} onSubmit={performScry} />}
            {showDeckPicker && (
                <div className="modal-overlay">
                    <div className="modal">
                        <div className="modal-header">
                            <h2>Select Deck</h2>
                            <button className="close-btn" onClick={() => setShowDeckPicker(false)}><Icon name="close" size={16} /></button>
                        </div>
                        <div className="deck-picker-actions">
                            <button className="small-btn" onClick={() => setIngameDeckBuilderOpen(false)}>Build New</button>
                            <button className="small-btn" onClick={() => setIngameDeckImportOpen(true)}>Import</button>
                        </div>
                        {myDecks.length === 0 ? (
                            <p className="muted">No decks saved. Build or import one.</p>
                        ) : (
                            <div className="deck-list">
                                {myDecks.map(d => (
                                    <div key={d._id} className="deck-item"
                                        onClick={() => handleSelectDeck(d._id)}>
                                        <div className="deck-info">
                                            <span className="deck-name">{d.name}</span>
                                            <span className="deck-commander">
                                                {d.commanders?.map(c => c.name).join(' & ')}
                                                {d.sharedByUsername && (
                                                    <span className="deck-author-badge"> · shared by {d.sharedByUsername}</span>
                                                )}
                                            </span>
                                        </div>
                                        <button className="small-btn" title="View deck" onClick={(e) => { e.stopPropagation(); setIngameDeckViewerId(d._id); }}>View</button>
                                        <button className="small-btn" title="Edit deck" onClick={(e) => { e.stopPropagation(); setIngameDeckBuilderOpen(d._id); }}>Edit</button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* In-game deck management — these three modals stack on top of
                the deck picker so you can create / edit / inspect decks without
                leaving the table. All of them use the same components the
                lobby uses; they share state via the decks REST API so changes
                are immediately reflected in myDecks on save. */}
            {ingameDeckImportOpen && (
                <DeckImport
                    onImport={async (deckData) => {
                        const data = await decks.create(deckData);
                        if (data?.deck) setMyDecks(prev => [data.deck, ...prev]);
                        setIngameDeckImportOpen(false);
                    }}
                    onDeckCreated={(deck) => {
                        if (deck) setMyDecks(prev => [deck, ...prev]);
                        setIngameDeckImportOpen(false);
                    }}
                    onClose={() => setIngameDeckImportOpen(false)}
                />
            )}
            {ingameDeckBuilderOpen !== null && (
                <DeckBuilder
                    deckId={ingameDeckBuilderOpen || null}
                    onClose={() => setIngameDeckBuilderOpen(null)}
                    onSaved={() => refreshMyDecks()}
                />
            )}
            {ingameDeckViewerId && (
                <DeckViewer
                    deckId={ingameDeckViewerId}
                    onClose={() => setIngameDeckViewerId(null)}
                    onDelete={async (id) => {
                        await decks.delete(id);
                        setMyDecks(prev => prev.filter(d => d._id !== id));
                        setIngameDeckViewerId(null);
                    }}
                    onEdit={(id) => {
                        setIngameDeckViewerId(null);
                        setIngameDeckBuilderOpen(id);
                    }}
                />
            )}

            {/* Player context menu */}
            {showPlayerMenu && (
                <ContextMenu
                    x={showPlayerMenu.x}
                    y={showPlayerMenu.y}
                    items={showPlayerMenu.items}
                    onClose={() => setShowPlayerMenu(null)}
                />
            )}

            {cmdDmgPicker && (
                <CommanderDamagePicker
                    target={gameState.players.find(p => p.userId === cmdDmgPicker.toPlayerId)}
                    players={gameState.players}
                    onClose={() => setCmdDmgPicker(null)}
                    onApply={(fromId, amount) => socket.emit('setCommanderDamage', { fromPlayerId: fromId, toPlayerId: cmdDmgPicker.toPlayerId, damage: amount })}
                    dialog={dialog}
                />
            )}

            {customCardModal && <CustomCardModal onClose={() => setCustomCardModal(false)} />}
            {bgModal && <BackgroundModal onClose={() => setBgModal(false)} />}
            {counterModalCard && (
                <CounterModal
                    card={counterModalCard}
                    multiCount={selectedIds.size > 1 ? selectedIds.size : 1}
                    onApply={(name, val, mode, endOfTurn) => {
                        // Apply to all selected cards if multi-selected,
                        // otherwise just the one card.
                        const targets = selectedIds.size > 1
                            ? Array.from(selectedIds)
                            : [counterModalCard.instanceId];
                        for (const id of targets) {
                            socket.emit('setCardCounter', { instanceId: id, counter: name, value: val, mode, endOfTurn });
                        }
                        setCounterModalCard(null);
                    }}
                    onClose={() => setCounterModalCard(null)}
                />
            )}
            {librarySearchOpen && (
                <LibrarySearch
                    onClose={() => setLibrarySearchOpen(false)}
                    onMaximizeCard={setMaximizedCard}
                    sortMode={librarySortMode}
                    viewMode={libraryViewMode}
                    allZones={libraryViewMode === 'deck' && me ? me.zones : null}
                />
            )}
            {showDicePicker && <DiceModal onClose={() => setShowDicePicker(false)} />}

            {/* Center-screen notifications with fade */}
            {notifications.length > 0 && (
                <div className="center-notifications">
                    {notifications.map(n => (
                        <div key={n.id} className={`center-notification type-${n.type || 'info'}`}>
                            {n.message}
                        </div>
                    ))}
                </div>
            )}

            {/* Touch mode buttons — fixed at bottom-left on touch devices.
                Always rendered (not gated by gameStarted) so they never
                disappear during state transitions. */}
            {isTouch && !isSpectator && !tt3d && (
                <div className="touch-mode-btns">
                    <button
                        className={`touch-mode-btn ${touchInteractMode === 'select' ? 'active' : ''}`}
                        onClick={() => setTouchInteractMode(m => m === 'select' ? 'normal' : 'select')}
                        title="Select mode: tap cards to multi-select"
                    >
                        <Icon name="select" size={20} />
                    </button>
                    <button
                        className={`touch-mode-btn ${touchInteractMode === 'menu' ? 'active' : ''}`}
                        onClick={() => setTouchInteractMode(m => m === 'menu' ? 'normal' : 'menu')}
                        title="Menu mode: tap a card to open its context menu"
                    >
                        <Icon name="grip" size={20} />
                    </button>
                </div>
            )}

            {/* Floating roll results */}
            {rollResults.length > 0 && (
                <div className="roll-results-stack">
                    {rollResults.map(r => (
                        <RollToast key={r.id} result={r} />
                    ))}
                </div>
            )}

            {/* ─── Big-batch modals ─────────────────────────────────────── */}
            {settingsModalOpen && (
                <SettingsModal
                    settings={gameState.settings}
                    isHost={isHost}
                    sharedTeamLife={!!gameState.sharedTeamLife}
                    teams={gameState.teams || []}
                    me={me}
                    gameStarted={!!gameState.started}
                    onClose={() => setSettingsModalOpen(false)}
                />
            )}

            {cardFieldEditor && (
                <CardFieldEditorModal
                    card={cardFieldEditor.card}
                    field={cardFieldEditor.field}
                    onClose={() => setCardFieldEditor(null)}
                    onSubmit={(value) => {
                        socket.emit('setCardField', {
                            instanceId: cardFieldEditor.card.instanceId,
                            field: cardFieldEditor.field,
                            value,
                        });
                        setCardFieldEditor(null);
                    }}
                />
            )}

            {emblemAdderTarget && (
                <EmblemAdderModal
                    targetPlayerId={emblemAdderTarget}
                    onClose={() => setEmblemAdderTarget(null)}
                    onSubmit={({ name, oracleText }) => {
                        socket.emit('addEmblem', { targetPlayerId: emblemAdderTarget, name, oracleText });
                        setEmblemAdderTarget(null);
                    }}
                />
            )}

            {browseLibraryFor && (
                <BrowseLibraryModal
                    player={browseLibraryFor.player}
                    library={browseLibraryFor.library}
                    onClose={() => setBrowseLibraryFor(null)}
                    onMaximizeCard={setMaximizedCard}
                    onSteal={(card) => {
                        // Move the chosen card from the target's library directly
                        // to the requester's exile (Bribery → "put it onto the
                        // battlefield under your control"). The user can then
                        // drag it to battlefield manually if they prefer.
                        socket.emit('moveCard', {
                            instanceId: card.instanceId,
                            fromZone: 'library',
                            toZone: 'battlefield',
                            targetPlayerId: user.id,
                        });
                        setBrowseLibraryFor(null);
                    }}
                />
            )}

            {revealPickerOpen && me && (
                <RevealHandPickerModal
                    hand={me.zones?.hand || []}
                    targets={gameState.players.filter(p => p.userId !== user.id)}
                    onClose={() => setRevealPickerOpen(false)}
                    onSubmit={({ instanceIds, targetPlayerIds }) => {
                        socket.emit('revealSpecificFromHand', { instanceIds, targetPlayerIds });
                        setRevealPickerOpen(false);
                    }}
                />
            )}

            {mulliganBottomOpen && me && me.mulliganBottomPending > 0 && (
                <MulliganBottomModal
                    hand={me.zones?.hand || []}
                    need={me.mulliganBottomPending}
                    onSubmit={(instanceIds) => {
                        socket.emit('mulliganBottom', { instanceIds }, (res) => {
                            if (res?.error) dialog.alert(res.error, { title: 'Mulligan bottom' });
                            else setMulliganBottomOpen(false);
                        });
                    }}
                />
            )}

            {proliferateModalOpen && (
                <ProliferateModal
                    players={gameState.players}
                    onClose={() => setProliferateModalOpen(false)}
                    onSubmit={(targets) => {
                        socket.emit('proliferate', { targets }, (res) => {
                            if (res?.error) dialog.alert(res.error, { title: 'Proliferate' });
                        });
                        setProliferateModalOpen(false);
                    }}
                />
            )}

            {/* Stack panel (room-level). Renders inline when non-empty + open. */}
            {Array.isArray(gameState.stack) && gameState.stack.length > 0 && stackPanelOpen && (
                <StackPanel
                    stack={gameState.stack}
                    isSpectator={isSpectator}
                    onClose={() => setStackPanelOpen(false)}
                    onPop={(idx) => socket.emit('stackPop', { index: idx })}
                    onClear={() => socket.emit('stackClear')}
                />
            )}
        </div>
    );
}

// Animated dice-result toast. On first render it cycles through random
// numbers for ~700ms to fake a rolling die, then locks on the real value.
// For coin flips and multi-die rolls (where cycling doesn't make as much
// sense) it renders the final result immediately in the old flat style.
function RollToast({ result: r }) {
    const [rolling, setRolling] = React.useState(r.type === 'dice' && r.count === 1);
    const [displayed, setDisplayed] = React.useState(() => {
        if (r.type === 'dice' && r.count === 1) {
            return 1 + Math.floor(Math.random() * (r.sides || 20));
        }
        return r.results?.[0] ?? '';
    });
    React.useEffect(() => {
        if (!rolling) return;
        // Cycle random numbers faster than the eye, then settle. The
        // interval time increases so it feels like a die slowing down.
        let ticks = 0;
        const maxTicks = 12; // ~700ms at increasing intervals
        let current = 40;
        let stop = false;
        const tick = () => {
            if (stop) return;
            ticks++;
            if (ticks >= maxTicks) {
                setDisplayed(r.results?.[0] ?? '?');
                setRolling(false);
                return;
            }
            setDisplayed(1 + Math.floor(Math.random() * (r.sides || 20)));
            current = Math.min(120, current + 10);
            setTimeout(tick, current);
        };
        setTimeout(tick, current);
        return () => { stop = true; };
    }, [rolling, r.sides, r.results]);

    if (r.type === 'coin') {
        return (
            <div className="roll-result-toast">
                <strong>{r.playerName}</strong>{' '}
                flipped {r.count > 1 ? `${r.count} coins` : 'a coin'}: {r.results.join(', ')}
            </div>
        );
    }
    if (r.count > 1) {
        return (
            <div className="roll-result-toast">
                <strong>{r.playerName}</strong>{' '}
                rolled {r.count}d{r.sides}: {r.results.join(', ')} = {r.total}
            </div>
        );
    }
    return (
        <div className={`roll-result-toast dice-toast ${rolling ? 'rolling' : 'settled'}`}>
            <strong>{r.playerName}</strong>{' '}
            rolled a d{r.sides}
            {r.label ? <span className="dice-label"> — {r.label}</span> : null}
            <div className="dice-big">{displayed}</div>
        </div>
    );
}

function DiceModal({ onClose }) {
    useEscapeKey(onClose);
    const [count, setCount] = useState(1);
    const [customSides, setCustomSides] = useState('');
    const sides = [2, 3, 4, 6, 8, 10, 12, 20, 100];

    const roll = (s) => {
        socket.emit('rollDice', { sides: s, count }, () => {});
        onClose();
    };
    const flip = () => {
        socket.emit('flipCoin', { count }, () => {});
        onClose();
    };
    const rollCustom = () => {
        const s = parseInt(customSides);
        if (s >= 2) roll(s);
    };

    return (
        <div className="modal-overlay">
            <div className="modal dice-modal">
                <div className="modal-header">
                    <h2>Roll</h2>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <label className="dice-count">
                    How many
                    <input type="number" min={1} max={20} value={count} onChange={e => setCount(Math.max(1, Math.min(20, parseInt(e.target.value) || 1)))} />
                </label>
                <div className="dice-grid">
                    {sides.map(s => (
                        <button key={s} className="dice-btn" onClick={() => roll(s)}>d{s}</button>
                    ))}
                    <button className="dice-btn coin-btn" onClick={flip}>Coin</button>
                </div>
                <div className="dice-custom">
                    <input
                        type="number"
                        min={2}
                        placeholder="Other die: number of sides"
                        aria-label="Sides on a custom die"
                        value={customSides}
                        onChange={e => setCustomSides(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && rollCustom()}
                    />
                    <button className="small-btn" onClick={rollCustom} disabled={!customSides || parseInt(customSides) < 2}>{parseInt(customSides) >= 2 ? `Roll d${parseInt(customSides)}` : 'Roll'}</button>
                </div>
            </div>
        </div>
    );
}

function ScryCountModal({ onSubmit, onCancel }) {
    useEscapeKey(onCancel);
    const [count, setCount] = useState(1);
    return (
        <div className="modal-overlay">
            <div className="modal scry-count-modal">
                <div className="modal-header">
                    <h2>Scry</h2>
                    <button className="close-btn" onClick={onCancel}><Icon name="close" size={16} /></button>
                </div>
                <label className="muted">How many cards to scry?</label>
                <input
                    type="number"
                    min={1}
                    max={50}
                    value={count}
                    onChange={e => setCount(Math.max(1, Math.min(50, parseInt(e.target.value) || 1)))}
                    onKeyDown={e => e.key === 'Enter' && onSubmit(count)}
                    autoFocus
                />
                <div className="quick-counts">
                    {[1, 2, 3, 4, 5].map(n => (
                        <button key={n} onClick={() => onSubmit(n)} className="small-btn">{n}</button>
                    ))}
                </div>
                <div className="modal-actions">
                    <button onClick={onCancel}>Cancel</button>
                    <button onClick={() => onSubmit(count)} className="primary-btn">Scry</button>
                </div>
            </div>
        </div>
    );
}

// Vote-kick banner — renders across the top while a vote is active.
// Shows yes/no tallies + 60s countdown. The target sees it read-only
// with a "you're being voted on" indicator; everyone else gets yes/no
// buttons (or "Change vote" if they already voted). The initiator and
// the host can also cancel the vote.
function VoteKickBanner({ vote, userId, isHost }) {
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 500);
        return () => clearInterval(id);
    }, []);
    const yes = (vote.yesVoters || []).length;
    const no = (vote.noVoters || []).length;
    const required = vote.required || 1;
    const remaining = Math.max(0, Math.ceil(((vote.expiresAt || now) - now) / 1000));
    const isTarget = userId === vote.targetUserId;
    const myVote = (vote.yesVoters || []).includes(userId)
        ? 'yes'
        : (vote.noVoters || []).includes(userId)
            ? 'no'
            : null;
    const canCancel = userId === vote.initiatedBy || isHost;
    return (
        <div className="vote-kick-banner">
            <span className="vote-kick-text">
                <strong>Vote-kick:</strong> {vote.targetUsername}
                {vote.initiatedByName && <span className="muted"> (by {vote.initiatedByName})</span>}
                <span className="vote-kick-tally"> · {yes}/{required} yes · {no} no · {remaining}s</span>
            </span>
            {!isTarget && (
                <div className="vote-kick-actions">
                    <button
                        className={`small-btn ${myVote === 'yes' ? 'primary-btn' : ''}`}
                        onClick={() => socket.emit('castVoteKick', { yes: true })}
                        disabled={myVote === 'yes'}
                    >Yes</button>
                    <button
                        className={`small-btn ${myVote === 'no' ? 'danger' : ''}`}
                        onClick={() => socket.emit('castVoteKick', { yes: false })}
                        disabled={myVote === 'no'}
                    >No</button>
                    {canCancel && (
                        <button className="small-btn" onClick={() => socket.emit('cancelVoteKick')}>Cancel</button>
                    )}
                </div>
            )}
            {isTarget && <span className="muted">You cannot vote on your own vote-kick.</span>}
        </div>
    );
}

// Single modal to pick a commander-damage source + amount. Replaces the
// N separate "Cmdr Dmg from X" entries in the player right-click menu.
// Lists every player (including the target themselves, since you can
// take damage from your own partner / token commander).
function CommanderDamagePicker({ target, players, onClose, onApply, dialog }) {
    useEscapeKey(onClose);
    const overlayProps = useOutsideClose(onClose);
    if (!target) return null;
    const adjust = async (fromId, mode) => {
        const current = target.commanderDamageFrom?.[fromId] || 0;
        const verb = mode === 'set' ? 'Set' : 'Add';
        const input = await dialog.prompt(
            `${verb} commander damage on ${target.username} from ${players.find(p => p.userId === fromId)?.username || '?'}.\nCurrent: ${fmtNum(current)}/21`,
            mode === 'set' ? String(isInfinite(current) ? 0 : current) : '1',
            { title: `${verb} commander damage` },
        );
        if (input === null) return;
        const s = String(input).trim().toLowerCase();
        let next;
        if (s === '∞' || s === 'inf' || s === 'infinity') next = INFINITE;
        else {
            const n = parseInt(s, 10);
            if (isNaN(n)) return;
            if (mode === 'set') next = Math.max(0, n);
            else next = isInfinite(current) ? INFINITE : Math.max(0, current + n);
        }
        onApply(fromId, next);
    };
    return (
        <div className="modal-overlay" {...overlayProps}>
            <div className="modal cmd-dmg-picker-modal">
                <div className="modal-header">
                    <h2>Cmdr damage on {target.username}</h2>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <p className="muted" style={{ margin: '0 0 12px' }}>
                    Pick the source. Commander damage from yourself counts too (partner commanders, token copies).
                </p>
                <div className="cmd-dmg-source-list">
                    {players.map(p => {
                        const dmg = target.commanderDamageFrom?.[p.userId] || 0;
                        const lethal = dmg >= 21;
                        return (
                            <div key={p.userId} className={`cmd-dmg-source-row ${lethal ? 'lethal' : ''}`}>
                                <span className="cmd-dmg-source-name">{p.username}{p.userId === target.userId ? ' (self)' : ''}</span>
                                <span className="cmd-dmg-source-value">{fmtNum(dmg)}/21</span>
                                <div className="cmd-dmg-source-actions">
                                    <button className="small-btn" onClick={() => onApply(p.userId, isInfinite(dmg) ? INFINITE : Math.max(0, dmg - 1))}>−1</button>
                                    <button className="small-btn" onClick={() => onApply(p.userId, isInfinite(dmg) ? INFINITE : dmg + 1)}>+1</button>
                                    <button className="small-btn" onClick={() => adjust(p.userId, 'add')}>Add...</button>
                                    <button className="small-btn" onClick={() => adjust(p.userId, 'set')}>Set...</button>
                                    <button
                                        className="small-btn danger"
                                        onClick={() => onApply(p.userId, 0)}
                                        disabled={dmg === 0}
                                        title={dmg === 0 ? 'Already 0' : 'Set this source\'s damage back to 0'}
                                    >Clear</button>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

function CustomCardModal({ onClose }) {
    useEscapeKey(onClose);
    const dialog = useDialog();
    const [savedCards, setSavedCards] = useState([]);
    const [editing, setEditing] = useState(null); // null = list view, otherwise card object
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);

    const blankCard = () => ({ name: '', imageUrl: '', manaCost: '', typeLine: '', oracleText: '', power: '', toughness: '' });

    const refresh = async () => {
        try {
            const data = await customCards.list();
            if (data.cards) setSavedCards(data.cards);
            setLoadError(!data.cards);
        } catch (_) {
            setLoadError(true);
        }
        setLoading(false);
    };

    React.useEffect(() => { refresh(); }, []);

    const playOnBattlefield = (card) => {
        socket.emit('createCustomCard', {
            name: card.name,
            imageUrl: card.imageUrl,
            typeLine: card.typeLine,
            manaCost: card.manaCost,
            oracleText: card.oracleText,
            power: card.power,
            toughness: card.toughness,
            colors: card.colors,
        }, () => {});
        onClose();
    };

    const handleSave = async () => {
        try {
            const res = editing._id
                ? await customCards.update(editing._id, editing)
                : await customCards.create(editing);
            if (res?.error) { dialog.alert(res.error, { title: 'Save failed' }); return; }
        } catch (_) {
            dialog.alert("Couldn't reach the server. Your card wasn't saved.", { title: 'Save failed' });
            return;
        }
        await refresh();
        setEditing(null);
    };

    const handleDelete = async (id) => {
        const ok = await dialog.confirm('Delete this custom card?', { title: 'Delete custom card', danger: true, confirmLabel: 'Delete' });
        if (!ok) return;
        await customCards.delete(id);
        await refresh();
    };

    if (editing) {
        return (
            <div className="modal-overlay">
                <div className="modal custom-card-modal">
                    <div className="modal-header">
                        <h2>{editing._id ? 'Edit' : 'Create'} Custom Card</h2>
                        <button className="close-btn" onClick={() => setEditing(null)}><Icon name="close" size={16} /></button>
                    </div>
                    <div className="ccm-form">
                        <label>
                            Name
                            <input type="text" placeholder="Custom card name" value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} autoFocus />
                        </label>
                        <label>
                            Image URL
                            <input type="text" placeholder="https://..." value={editing.imageUrl} onChange={e => setEditing({ ...editing, imageUrl: e.target.value })} />
                        </label>
                        {editing.imageUrl && <img src={editing.imageUrl} alt="" className="ccm-preview" />}
                        <label>
                            Mana cost
                            <input type="text" placeholder="{2}{W}{W}" value={editing.manaCost} onChange={e => setEditing({ ...editing, manaCost: e.target.value })} />
                        </label>
                        <label>
                            Type line
                            <input type="text" placeholder="Creature — Elf Warrior" value={editing.typeLine} onChange={e => setEditing({ ...editing, typeLine: e.target.value })} />
                        </label>
                        <label>
                            Oracle text
                            <textarea placeholder="Rules text..." value={editing.oracleText} onChange={e => setEditing({ ...editing, oracleText: e.target.value })} rows={4} />
                        </label>
                        <div className="ccm-form-row">
                            <label>
                                Power
                                <input type="text" value={editing.power} onChange={e => setEditing({ ...editing, power: e.target.value })} />
                            </label>
                            <label>
                                Toughness
                                <input type="text" value={editing.toughness} onChange={e => setEditing({ ...editing, toughness: e.target.value })} />
                            </label>
                        </div>
                        <div className="modal-actions">
                            <button onClick={() => setEditing(null)}>Cancel</button>
                            <button onClick={handleSave} className="primary-btn" disabled={!editing.name?.trim()}>{editing._id ? 'Save' : 'Create'}</button>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="modal-overlay">
            <div className="modal custom-card-modal">
                <div className="modal-header">
                    <h2>Custom Cards</h2>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <div className="ccm-toolbar">
                    <button onClick={() => setEditing(blankCard())} className="primary-btn small-btn">New Custom Card</button>
                </div>
                {loading ? <p className="muted muted-centered">Loading...</p> : loadError ? (
                    <p className="error">Couldn't load your custom cards. Close this and try again.</p>
                ) : savedCards.length === 0 ? (
                    <p className="muted">No custom cards yet. Make one here and Play puts it on the battlefield; it's saved to your account for any deck.</p>
                ) : (
                    <div className="custom-card-list">
                        {savedCards.map(card => (
                            <div key={card._id} className="custom-card-row">
                                {card.imageUrl && <img src={card.imageUrl} alt={card.name} className="custom-card-thumb" />}
                                <div className="custom-card-info">
                                    <strong>{card.name}</strong>
                                    {card.manaCost && <span className="custom-card-mana"><ManaCost cost={card.manaCost} /></span>}
                                    <div className="muted">{card.typeLine}</div>
                                </div>
                                <div className="custom-card-actions">
                                    <button onClick={() => playOnBattlefield(card)} className="small-btn">Play</button>
                                    <button onClick={() => setEditing(card)} className="small-btn">Edit</button>
                                    <button onClick={() => handleDelete(card._id)} className="small-btn danger">Delete</button>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

function BackgroundModal({ onClose }) {
    useEscapeKey(onClose);
    const [url, setUrl] = useState('');
    const [saved, setSaved] = useState(() => {
        try {
            return JSON.parse(localStorage.getItem('mtg_saved_bgs') || '[]');
        } catch (_) { return []; }
    });

    const persist = (list) => {
        setSaved(list);
        try { localStorage.setItem('mtg_saved_bgs', JSON.stringify(list)); } catch (_) {}
    };

    const handleSet = (u) => {
        const link = (u || url).trim();
        if (!link) return;
        socket.emit('setBackground', { imageUrl: link }, () => {});
        // Save to history if not already there
        if (!saved.includes(link)) persist([link, ...saved].slice(0, 20));
        onClose();
    };

    const handleRemoveSaved = (link) => {
        persist(saved.filter(s => s !== link));
    };

    return (
        <div className="modal-overlay">
            <div className="modal bg-modal">
                <div className="modal-header">
                    <h2>Set Background</h2>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <input
                    type="text"
                    placeholder="Image URL"
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && handleSet()}
                    autoFocus
                />
                <div className="modal-actions">
                    <button onClick={() => handleSet()} className="primary-btn" disabled={!url.trim()}>Set</button>
                    <button onClick={() => { socket.emit('setBackground', { imageUrl: null }); onClose(); }}>Clear</button>
                </div>
                {saved.length > 0 && (
                    <div className="bg-saved-list">
                        <div className="bg-saved-label">Saved backgrounds</div>
                        {saved.map((link, i) => (
                            <div key={i} className="bg-saved-item">
                                <img
                                    src={link}
                                    alt=""
                                    className="bg-saved-thumb"
                                    onClick={() => handleSet(link)}
                                    title="Click to apply"
                                />
                                <button
                                    className="bg-saved-remove"
                                    onClick={() => handleRemoveSaved(link)}
                                    title="Remove from saved"
                                ><Icon name="close" size={16} /></button>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

// ─── Big-batch modals (settings, mana picker, card-field editor, emblems,
// browse library, reveal picker, mulligan bottom, stack panel). All use the
// existing modal-overlay/modal class pattern so they pick up the existing
// theme automatically — no new top-level layout. ─────────────────────────

function SettingsModal({ settings, isHost, sharedTeamLife, teams, me, gameStarted, onClose }) {
    const dialog = useDialog();
    useEscapeKey(onClose);
    const [draft, setDraft] = useState({
        startingLife: settings?.startingLife ?? 40,
        commanderDamageLethal: settings?.commanderDamageLethal ?? 21,
        maxPlayers: settings?.maxPlayers ?? 8,
        format: settings?.format ?? 'commander',
        mulliganRules: settings?.mulliganRules ?? 'vancouver',
        handSizeLimit: settings?.handSizeLimit ?? 7,
        // 0 = no cap. When > 0 the server auto-ends the turn at this many
        // seconds so a single player can't grind the game to a halt.
        maxTurnSeconds: settings?.maxTurnSeconds ?? 0,
        private: !!settings?.private,
    });
    const [shared, setShared] = useState(!!sharedTeamLife);
    const [teamId, setTeamId] = useState(me?.teamId || '');
    // Separate draft for the "+ New team..." input so typing the first
    // character doesn't flip teamId out of the '__new__' sentinel and
    // unmount the input (which was what closed the add-team UI after one
    // keypress). The draft only commits to teamId once the user clicks
    // Save or presses Enter.
    const [newTeamDraft, setNewTeamDraft] = useState('');
    // Prefer the persisted choice over whatever the server currently has, so
    // opening Settings shows the user's actual preference immediately.
    const [colorDraft, setColorDraft] = useState(() => {
        try {
            const stored = localStorage.getItem(`mtg_avatarColor_${me?.userId || 'anon'}`);
            if (stored && /^#[0-9a-fA-F]{6}$/.test(stored)) return stored;
        } catch (_) {}
        return me?.avatarColor || '#7986cb';
    });

    // Format presets — applied to draft locally; user clicks Save to commit.
    const applyFormat = (fmt) => {
        const presets = {
            commander: { startingLife: 40, commanderDamageLethal: 21 },
            brawl:     { startingLife: 30, commanderDamageLethal: 21 },
            standard:  { startingLife: 20, commanderDamageLethal: 21 },
            modern:    { startingLife: 20, commanderDamageLethal: 21 },
            legacy:    { startingLife: 20, commanderDamageLethal: 21 },
            vintage:   { startingLife: 20, commanderDamageLethal: 21 },
            pauper:    { startingLife: 20, commanderDamageLethal: 21 },
            oathbreaker: { startingLife: 20, commanderDamageLethal: 21 },
            draft:     { startingLife: 20, commanderDamageLethal: 21 },
            free:      { startingLife: 40, commanderDamageLethal: 21 },
        };
        const preset = presets[fmt] || presets.commander;
        setDraft(d => ({ ...d, format: fmt, ...preset }));
    };

    const save = () => {
        if (isHost) {
            socket.emit('updateRoomSettings', { settings: draft });
            socket.emit('setSharedTeamLife', { value: shared });
        }
        // If the user typed a new team name but hasn't hit Enter yet,
        // commit the draft on Save.
        let effectiveTeamId = teamId;
        if (teamId === '__new__' && newTeamDraft.trim()) {
            effectiveTeamId = newTeamDraft.trim();
        } else if (teamId === '__new__') {
            effectiveTeamId = me?.teamId || '';
        }
        if (effectiveTeamId !== (me?.teamId || '')) {
            socket.emit('setTeam', { playerId: me?.userId, teamId: effectiveTeamId || null, teamName: `Team ${effectiveTeamId}` });
        }
        if (colorDraft && /^#[0-9a-fA-F]{6}$/.test(colorDraft)) {
            if (colorDraft !== me?.avatarColor) {
                socket.emit('setAvatarColor', { color: colorDraft });
            }
            // Persist the choice keyed by userId so it survives leaving the
            // room, joining a new one, or refreshing. The reconciler effect in
            // GameBoard re-applies it after every join.
            try { localStorage.setItem(`mtg_avatarColor_${me?.userId || 'anon'}`, colorDraft); } catch (_) {}
        }
        onClose();
    };

    return (
        <div className="modal-overlay">
            <div className="modal settings-modal">
                <div className="modal-header">
                    <h2>Game Settings</h2>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <p className="muted settings-intro">
                    Nothing here is enforced. The host sets the table rules, even mid-game (life totals already in play stay put); your team, color and sound are yours to change.
                </p>

                <div className="settings-section">
                    <strong>Format</strong>
                    <div className="settings-row">
                        {['commander', 'brawl', 'standard', 'modern', 'legacy', 'vintage', 'pauper', 'oathbreaker', 'draft', 'free'].map(f => (
                            <button
                                key={f}
                                className={`small-btn ${draft.format === f ? 'active' : ''}`}
                                onClick={() => isHost && applyFormat(f)}
                                disabled={!isHost}
                            >{f}</button>
                        ))}
                    </div>
                </div>

                <div className="settings-section">
                    <strong>Table</strong>
                    <label className="settings-checkbox-row">
                        <input type="checkbox" checked={!!draft.private} onChange={e => setDraft({ ...draft, private: e.target.checked })} disabled={!isHost} />
                        <span>Invite only. Hide this table from the home screen; the code and invite link still work. {!isHost && <span className="muted">(host only)</span>}</span>
                    </label>
                </div>

                <div className="settings-section">
                    <strong>Numbers</strong>
                    <label className="settings-number">Starting life
                        <input type="number" value={draft.startingLife} onChange={e => setDraft({ ...draft, startingLife: parseInt(e.target.value) || 0 })} disabled={!isHost} />
                    </label>
                    <label className="settings-number">Lethal commander damage
                        <input type="number" value={draft.commanderDamageLethal} onChange={e => setDraft({ ...draft, commanderDamageLethal: parseInt(e.target.value) || 0 })} disabled={!isHost} />
                    </label>
                    <label className="settings-number">Max players
                        <input type="number" value={draft.maxPlayers} onChange={e => setDraft({ ...draft, maxPlayers: parseInt(e.target.value) || 0 })} disabled={!isHost} />
                    </label>
                    <label className="settings-number">Hand-size limit
                        <input type="number" value={draft.handSizeLimit} onChange={e => setDraft({ ...draft, handSizeLimit: parseInt(e.target.value) || 0 })} disabled={!isHost} />
                    </label>
                    <label className="settings-number" title="The server ends the turn after this many seconds. 0 means no limit.">
                        Turn time limit (seconds, 0 = none)
                        <input
                            type="number"
                            min="0"
                            value={draft.maxTurnSeconds}
                            onChange={e => setDraft({ ...draft, maxTurnSeconds: Math.max(0, parseInt(e.target.value, 10) || 0) })}
                            disabled={!isHost}
                        />
                    </label>
                </div>

                <div className="settings-section">
                    <strong>Mulligan rules</strong>
                    <div className="settings-row">
                        {[
                            ['vancouver', 'Vancouver (7→7→6→5)'],
                            ['london', 'London (always 7, bottom N)'],
                            ['free7', 'Free 7 (7→7→6→5→4)'],
                        ].map(([k, label]) => (
                            <button
                                key={k}
                                className={`small-btn ${draft.mulliganRules === k ? 'active' : ''}`}
                                onClick={() => isHost && setDraft({ ...draft, mulliganRules: k })}
                                disabled={!isHost}
                            >{label}</button>
                        ))}
                    </div>
                </div>

                <div className="settings-section">
                    <strong>Teams</strong>
                    <label className="settings-checkbox-row">
                        <input type="checkbox" checked={shared} onChange={e => setShared(e.target.checked)} disabled={!isHost} />
                        <span>Shared life across teammates {!isHost && <span className="muted">(host only)</span>}</span>
                    </label>
                    <div className="settings-team-picker">
                        <label>My team
                            {teams?.length > 0 ? (
                                <select value={teamId} onChange={e => setTeamId(e.target.value)}>
                                    <option value="">None</option>
                                    {teams.map(t => (
                                        <option key={t.teamId} value={t.teamId}>{t.name}</option>
                                    ))}
                                    <option value="__new__">+ New team...</option>
                                </select>
                            ) : (
                                <input type="text" value={teamId} onChange={e => setTeamId(e.target.value)} placeholder="Team name / ID" />
                            )}
                        </label>
                        {teamId === '__new__' && (
                            <label>New team name
                                <input
                                    type="text"
                                    autoFocus
                                    placeholder="e.g. Red, Alpha, 1"
                                    value={newTeamDraft}
                                    onChange={e => setNewTeamDraft(e.target.value)}
                                    onKeyDown={e => {
                                        if (e.key === 'Enter' && newTeamDraft.trim()) {
                                            setTeamId(newTeamDraft.trim());
                                            setNewTeamDraft('');
                                        }
                                    }}
                                />
                            </label>
                        )}
                    </div>
                    {teams?.length > 0 && (
                        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                            Teams: {teams.map(t => t.name).join(', ')}
                        </div>
                    )}
                </div>

                <div className="settings-section">
                    <strong>My avatar color</strong>
                    <div className="avatar-color-row">
                        <input type="color" className="avatar-color-swatch" value={colorDraft} onChange={e => setColorDraft(e.target.value)} />
                        <span className="avatar-color-preview" style={{ background: colorDraft }} />
                    </div>
                </div>

                <SoundSettingsSection />

                {isHost && gameStarted && (
                    <div className="settings-section">
                        <strong>Danger zone</strong>
                        <p className="muted" style={{ margin: '4px 0 8px' }}>
                            Restart sweeps every card back into libraries, resets life / counters / mana / piles, and drops the room back to pre-game — so you can either click Start Game again or Load Deck to swap decks first.
                        </p>
                        <button
                            className="small-btn danger"
                            data-sfx="error"
                            onClick={async () => {
                                const ok = await dialog.confirm(
                                    'Restart the game? All board state will be wiped and the room will return to pre-game. You can load a different deck before starting again.',
                                    { title: 'Restart game', danger: true, confirmLabel: 'Restart' },
                                );
                                if (!ok) return;
                                socket.emit('restartGame', (resp) => {
                                    if (resp?.error) dialog.alert(resp.error, { title: 'Restart failed' });
                                    else onClose();
                                });
                            }}
                        >Restart game</button>
                    </div>
                )}

                <div className="modal-actions">
                    <button onClick={onClose}>Cancel</button>
                    <button onClick={save} className="primary-btn">Save</button>
                </div>
            </div>
        </div>
    );
}

// Compact sound controls: mute toggle + volume slider. Used inside the
// settings modal; writes straight to the sfx module (localStorage-backed).
function SoundSettingsSection() {
    const [vol, setVol] = useState(sfx.getVolume());
    const [muted, setMutedState] = useState(sfx.isMuted());
    useEffect(() => sfx.subscribe(() => {
        setVol(sfx.getVolume());
        setMutedState(sfx.isMuted());
    }), []);
    return (
        <div className="settings-section">
            <strong>Sound</strong>
            <label className="settings-checkbox-row">
                <input type="checkbox" checked={muted} onChange={e => sfx.setMuted(e.target.checked)} />
                <span>Mute</span>
            </label>
            <label className="sfx-volume-row">
                <span>Volume</span>
                <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={vol}
                    disabled={muted}
                    onChange={e => sfx.setVolume(parseFloat(e.target.value))}
                />
                <span className="sfx-volume-pct">{Math.round(vol * 100)}%</span>
                <button
                    type="button"
                    className="small-btn"
                    data-sfx="none"
                    onClick={() => sfx.play('click')}
                    title="Play a sample click"
                >Test</button>
            </label>
        </div>
    );
}

// Topbar quick mute toggle. Clicking cycles muted on/off. While muted,
// the icon renders with a slash overlay so it reads as "off".
function SoundToggleButton() {
    const [muted, setMutedState] = useState(sfx.isMuted());
    useEffect(() => sfx.subscribe(() => setMutedState(sfx.isMuted())), []);
    return (
        <button
            className={`topbar-icon-btn ${muted ? 'muted' : ''}`}
            data-sfx="none"
            title={muted ? 'Unmute sounds' : 'Mute sounds'}
            onClick={() => sfx.toggleMuted()}
        >
            {muted ? (
                <Icon name="mute" size={16} />
            ) : (
                <Icon name="sound" size={16} />
            )}
        </button>
    );
}

function CardFieldEditorModal({ card, field, onClose, onSubmit }) {
    useEscapeKey(onClose);
    const initial = (card[field] ?? 0) || 0;
    const [val, setVal] = useState(String(initial));
    const labels = { damage: 'Marked damage', suspendCounters: 'Suspend / time counters' };
    return (
        <div className="modal-overlay">
            <div className="modal small-modal">
                <div className="modal-header">
                    <h3>{labels[field] || field}</h3>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <p className="muted">{card.name}</p>
                <input
                    type="number"
                    value={val}
                    onChange={e => setVal(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && onSubmit(parseInt(val) || 0)}
                    autoFocus
                />
                <div className="modal-actions">
                    <button onClick={onClose}>Cancel</button>
                    <button className="primary-btn" onClick={() => onSubmit(parseInt(val) || 0)}>Set</button>
                </div>
            </div>
        </div>
    );
}

function EmblemAdderModal({ targetPlayerId, onClose, onSubmit }) {
    useEscapeKey(onClose);
    const [name, setName] = useState('');
    const [text, setText] = useState('');
    return (
        <div className="modal-overlay">
            <div className="modal">
                <div className="modal-header">
                    <h3>Add emblem</h3>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <input type="text" placeholder="Emblem name (e.g. 'Teferi emblem')" value={name} onChange={e => setName(e.target.value)} autoFocus />
                <textarea placeholder="Effect text" value={text} onChange={e => setText(e.target.value)} rows={4} />
                <div className="modal-actions">
                    <button onClick={onClose}>Cancel</button>
                    <button className="primary-btn" disabled={!name.trim()} onClick={() => onSubmit({ name: name.trim(), oracleText: text.trim() })}>Add</button>
                </div>
            </div>
        </div>
    );
}

function BrowseLibraryModal({ player, library, onClose, onMaximizeCard, onSteal }) {
    useEscapeKey(onClose);
    const [filter, setFilter] = useState('');
    const filtered = filter
        ? library.filter(c => (c.name || '').toLowerCase().includes(filter.toLowerCase()))
        : library;
    return (
        <div className="modal-overlay">
            <div className="modal browse-library-modal">
                <div className="modal-header">
                    <h3>{player.username}'s library ({library.length} cards)</h3>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <input type="text" placeholder="Filter by name" value={filter} onChange={e => setFilter(e.target.value)} autoFocus />
                <p className="muted">Click "Take" to put a card on your battlefield (Bribery / Acquire). Click the card to view it.</p>
                <div className="revealed-hand-grid">
                    {filtered.map(c => (
                        <div key={c.instanceId} className="revealed-hand-card">
                            <Card card={c} onClick={() => onMaximizeCard(c)} />
                            <div className="revealed-hand-name">{c.name}</div>
                            <button className="small-btn primary-btn" onClick={() => onSteal(c)}>Take</button>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

function RevealHandPickerModal({ hand, targets, onClose, onSubmit }) {
    useEscapeKey(onClose);
    const [picked, setPicked] = useState(new Set());
    const [target, setTarget] = useState('all');
    const toggle = (id) => {
        setPicked(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };
    return (
        <div className="modal-overlay">
            <div className="modal">
                <div className="modal-header">
                    <h3>Reveal which cards from your hand?</h3>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <div className="reveal-target-row">
                    <label>To:</label>
                    <select value={target} onChange={e => setTarget(e.target.value)}>
                        <option value="all">All players</option>
                        {targets.map(t => <option key={t.userId} value={t.userId}>{t.username}</option>)}
                    </select>
                </div>
                <div className="revealed-hand-grid">
                    {hand.map(c => (
                        <div key={c.instanceId} className={`revealed-hand-card ${picked.has(c.instanceId) ? 'selected' : ''}`} onClick={() => toggle(c.instanceId)}>
                            <Card card={c} />
                            <div className="revealed-hand-name">{c.name}</div>
                        </div>
                    ))}
                </div>
                <div className="modal-actions">
                    <button onClick={onClose}>Cancel</button>
                    <button className="primary-btn" disabled={picked.size === 0} onClick={() => onSubmit({
                        instanceIds: Array.from(picked),
                        targetPlayerIds: target === 'all' ? 'all' : [target],
                    })}>Reveal {picked.size}</button>
                </div>
            </div>
        </div>
    );
}

function MulliganBottomModal({ hand, need, onSubmit }) {
    const [picked, setPicked] = useState([]);
    const toggle = (id) => {
        setPicked(prev => {
            const idx = prev.indexOf(id);
            if (idx !== -1) return prev.filter(x => x !== id);
            if (prev.length >= need) return prev; // can't exceed
            return [...prev, id];
        });
    };
    return (
        <div className="modal-overlay" style={{ zIndex: 1500 }}>
            <div className="modal">
                <div className="modal-header">
                    <h3>Bottom {need} card(s) — London mulligan</h3>
                </div>
                <p className="muted">Pick {need - picked.length} more — these will go on the bottom of your library in the order you click them.</p>
                <div className="revealed-hand-grid">
                    {hand.map((c, i) => {
                        const order = picked.indexOf(c.instanceId);
                        return (
                            <div key={c.instanceId} className={`revealed-hand-card ${order !== -1 ? 'selected' : ''}`} onClick={() => toggle(c.instanceId)}>
                                <Card card={c} />
                                <div className="revealed-hand-name">{c.name}</div>
                                {order !== -1 && <div className="bottom-order-badge">#{order + 1}</div>}
                            </div>
                        );
                    })}
                </div>
                <div className="modal-actions">
                    <button className="primary-btn" disabled={picked.length !== need} onClick={() => onSubmit(picked)}>
                        Bottom {picked.length}/{need}
                    </button>
                </div>
            </div>
        </div>
    );
}

function ProliferateModal({ players, onClose, onSubmit }) {
    useEscapeKey(onClose);
    // Build a player-grouped list of proliferate targets. Only counters
    // with value > 0 are eligible (MTG rule: proliferate adds one of a
    // counter kind you already have). Each group has the player's own
    // counters first (poison / energy / experience / infect / custom)
    // then their battlefield cards grouped by card, counter-per-row.
    const groups = React.useMemo(() => {
        const out = [];
        for (const p of players) {
            const playerItems = [];
            const poison = (p.counters || {}).poison || 0;
            const energy = (p.counters || {}).energy || 0;
            const experience = (p.counters || {}).experience || 0;
            const infect = p.infect || 0;
            const standard = [
                poison > 0 ? ['poison', poison] : null,
                energy > 0 ? ['energy', energy] : null,
                experience > 0 ? ['experience', experience] : null,
                infect > 0 ? ['infect', infect] : null,
            ].filter(Boolean);
            for (const [name, v] of standard) {
                playerItems.push({ key: `p-${p.userId}-${name}`, counterName: name, value: v, type: 'player', id: p.userId });
            }
            for (const [k, v] of Object.entries(p.counters || {})) {
                if (['poison', 'energy', 'experience'].includes(k)) continue;
                if (v > 0) {
                    playerItems.push({ key: `p-${p.userId}-${k}`, counterName: k, value: v, type: 'player', id: p.userId });
                }
            }
            const cardGroups = [];
            for (const card of (p.zones?.battlefield || [])) {
                const rows = [];
                for (const [name, value] of Object.entries(card.counters || {})) {
                    if (value > 0) {
                        rows.push({ key: `c-${card.instanceId}-${name}`, counterName: name, value, type: 'card', id: card.instanceId });
                    }
                }
                if (rows.length > 0) cardGroups.push({ name: card.name || 'Card', id: card.instanceId, rows });
            }
            if (playerItems.length + cardGroups.length > 0) {
                out.push({ userId: p.userId, username: p.username, playerItems, cardGroups });
            }
        }
        return out;
    }, [players]);

    const allItems = React.useMemo(() => {
        const keys = [];
        for (const g of groups) {
            for (const it of g.playerItems) keys.push(it.key);
            for (const cg of g.cardGroups) for (const it of cg.rows) keys.push(it.key);
        }
        return keys;
    }, [groups]);

    const [selectedKeys, setSelectedKeys] = useState(() => new Set());
    const toggle = (key) => setSelectedKeys(prev => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
    });
    const toggleMany = (keys, on) => setSelectedKeys(prev => {
        const next = new Set(prev);
        for (const k of keys) { if (on) next.add(k); else next.delete(k); }
        return next;
    });

    const keyToItem = React.useMemo(() => {
        const m = new Map();
        for (const g of groups) {
            for (const it of g.playerItems) m.set(it.key, it);
            for (const cg of g.cardGroups) for (const it of cg.rows) m.set(it.key, it);
        }
        return m;
    }, [groups]);

    const submit = () => {
        const targets = [];
        for (const key of selectedKeys) {
            const it = keyToItem.get(key);
            if (it) targets.push({ type: it.type, id: it.id, counter: it.counterName });
        }
        onSubmit(targets);
    };
    const selected = selectedKeys.size;
    const allSelected = allItems.length > 0 && allItems.every(k => selectedKeys.has(k));

    const renderRow = (it) => (
        <label key={it.key} className={`prolif-row ${selectedKeys.has(it.key) ? 'selected' : ''}`}>
            <input type="checkbox" checked={selectedKeys.has(it.key)} onChange={() => toggle(it.key)} />
            <span className="prolif-counter">{it.counterName}</span>
            <span className="prolif-value">{it.value} <span className="prolif-arrow">→</span> <strong>{it.value + 1}</strong></span>
        </label>
    );

    return (
        <div className="modal-overlay">
            <div className="modal prolif-modal">
                <div className="modal-header">
                    <h3>Proliferate</h3>
                    <button className="close-btn" onClick={onClose}><Icon name="close" size={16} /></button>
                </div>
                <p className="muted" style={{ margin: '0 0 10px' }}>
                    Tick each counter you want to add +1 to. Proliferate only affects counter types that already have at least one.
                </p>
                <div className="prolif-toolbar">
                    <button className="small-btn" onClick={() => toggleMany(allItems, !allSelected)}>
                        {allSelected ? 'Deselect all' : 'Select all'}
                    </button>
                    <span className="muted">{selected} selected</span>
                </div>
                {groups.length === 0 && <p className="muted muted-centered">No counters in play.</p>}
                <div className="prolif-groups">
                    {groups.map(g => (
                        <div key={g.userId} className="prolif-group">
                            <div className="prolif-group-head">
                                <strong>{g.username}</strong>
                                <button
                                    type="button"
                                    className="small-btn"
                                    onClick={() => {
                                        const keys = [
                                            ...g.playerItems.map(i => i.key),
                                            ...g.cardGroups.flatMap(cg => cg.rows.map(r => r.key)),
                                        ];
                                        const allOn = keys.every(k => selectedKeys.has(k));
                                        toggleMany(keys, !allOn);
                                    }}
                                >All</button>
                            </div>
                            {g.playerItems.length > 0 && (
                                <div className="prolif-subgroup">
                                    <div className="prolif-subgroup-label">Player</div>
                                    {g.playerItems.map(renderRow)}
                                </div>
                            )}
                            {g.cardGroups.map(cg => (
                                <div key={cg.id} className="prolif-subgroup">
                                    <div className="prolif-subgroup-label">{cg.name}</div>
                                    {cg.rows.map(renderRow)}
                                </div>
                            ))}
                        </div>
                    ))}
                </div>
                <div className="modal-actions">
                    <button onClick={onClose}>Cancel</button>
                    <button className="primary-btn" onClick={submit} disabled={selected === 0}>
                        Proliferate ({selected})
                    </button>
                </div>
            </div>
        </div>
    );
}

function StackPanel({ stack, isSpectator, onClose, onPop, onClear }) {
    return (
        <div className="stack-panel" role="dialog" aria-label="The Stack">
            <div className="stack-panel-head">
                <strong>Stack ({stack.length})</strong>
                {!isSpectator && <button className="small-btn" onClick={onClear}>Clear</button>}
                <button className="small-btn" onClick={onClose}>Hide</button>
            </div>
            <ol className="stack-list">
                {stack.slice().reverse().map((entry, i) => {
                    const realIndex = stack.length - 1 - i;
                    return (
                        <li key={entry.id} className={`stack-entry ${i === 0 ? 'top' : ''}`}>
                            <div className="stack-entry-name">{entry.name}</div>
                            <div className="stack-entry-caster muted">{entry.casterName}</div>
                            {!isSpectator && i === 0 && (
                                <button className="small-btn" onClick={() => onPop(realIndex)}>Resolve</button>
                            )}
                        </li>
                    );
                })}
            </ol>
        </div>
    );
}
