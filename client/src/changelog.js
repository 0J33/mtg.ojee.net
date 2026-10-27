// Changelog — chronological list of versions and what changed.
// Keep this updated whenever you ship a new version.
// Newest version goes at the TOP.

export const CHANGELOG = [
    {
        version: '5.0',
        date: '2026-10-28',
        changes: [
            'A 3D table: everyone sits around one table with their own playmat, from 2 to 8 players. Pick cards up, drag them around, drop them on piles or other players\' mats, tap, flip and stack them, and see everyone\'s cursor and the cards they\'re carrying as they move. It\'s the default on computers and tablets; the 2D board is one click away (the 2D / 3D button) and both can be used at the same table',
            'Your hand sits at the bottom of the screen: drag a card onto the table or a pile, or double-click it to play it. Hovering a card shows it large beside it',
            'Moving around: left-drag the felt or WASD to move, right-drag or Q/E to turn, the wheel to zoom, 1–8 to look at someone\'s side (or click their name), V to come back, O for the whole table. Middle-drag draws a selection box',
            'Quick keys on the card under the cursor (or the whole selection): T or Space tap, F flip, Del graveyard, X exile, H hand, L library, + and - counters, G piles them up, C draws a card, U untaps all, Ctrl+Z undoes. ? lists them all. Everything is also in the right-click menus',
            'Face-down cards no longer tell other players what they are: only their owner sees the name and art',
            'Playmats: pick a colour, paste an image link (from any site) or upload your own picture, and choose a sleeve colour for your card backs. It follows you to every table',
            'Shared piles sit on the table: make one where you right-click, drag cards on and off, Shift+drag to move it. Drawing on the table works like the 2D pen, and everyone sees it',
            'Reveal the top card of your library shows it to you too now, and says who revealed it',
            'Game time, turn time and each player\'s total now add up to the second: the clock starts with the first turn, not the mulligans',
        ],
    },
    {
        version: '4.1',
        date: '2026-10-27',
        changes: [
            'Deck covers on the home screen show the commander the way you play it: a skinned commander shows its skin, not the printing it was imported as',
            'Custom-card commanders get a cover (the art from their card image) instead of a blank tile with a letter. The same goes for their seat on a table on the board',
            'A cover whose image fails to load falls back to the deck\'s first letter instead of an empty dark tile',
        ],
    },
    {
        version: '4.0',
        date: '2026-09-22',
        changes: [
            'One account for mtg.ojee.net and dnd.ojee.net: make it on either site and it works on both, and signing in or out of one does the same on the other',
            'New home screen: every open table is pinned to the board, with who is seated, the commanders they brought, and what the table is doing (waiting, mulligans, playing, drafting). Sit down, watch or rejoin in one click, or type a table code at the top',
            'Start a table picks the format and copies the invite link for you. Tick "Invite only" to keep a table off the board; it still opens by code or link',
            'A table with nobody at it for an hour now closes by itself, and anyone still in it is sent home with a note. The board shows the countdown',
            'New sign-in screen showing tonight\'s open tables behind it, and a clearer invite page (sit down, just watch, or not now)',
            'Draft and Sealed work again: the set list was failing to load',
            'Menus tidied throughout: dark themed checkboxes and number fields, readable text and timestamps, clearer empty, loading and error messages in card search, the deck builder, deck viewer, custom cards, settings, dice, library search, scry, chat, the action log, the guide and draft setup',
            'Deck viewer counts cards, not card names, and says "1 card"; the action log no longer says "(? goes first)" or "1 players"; the guide now describes the d20 roll for who goes first',
        ],
    },
    {
        version: '3.20',
        date: '2026-07-20',
        changes: [
            'Fix the two oldest changelog version labels rendering as "VBIG BATCH (PRE-1.0)" and "VV0.1 – V0.8 (FOUNDATION)". The list now only prepends "v" to numeric versions, so prose/pre-prefixed labels render as authored ("Big batch (pre-1.0)", "v0.1 – v0.8 (foundation)")',
        ],
    },
    {
        version: '3.19',
        date: '2026-04-19',
        changes: [
            'Extracted the full card hover preview (zoom + keywords / oracle / multi-face breakdown / counters / notes / attachments) into a shared component used everywhere: board cards, pile cards, draft / sealed pickers, card search, deck viewer. All hover zooms now show the same side panel with keyword reminders',
            'Scryfall search results get their keyword list + face data normalized into the hover shape on the fly, so hovering a draft pick shows the same Prepared / Flying / Ward reminders as a card already in your library',
        ],
    },
    {
        version: '3.18',
        date: '2026-04-19',
        changes: [
            'Pile cards now hover-zoom. Hovering a thumbnail in an expanded pile shows the full-size card preview next to the pointer — same 320×460 zoom you get over battlefield cards, face-down cards are excluded',
        ],
    },
    {
        version: '3.17',
        date: '2026-04-19',
        changes: [
            'Commander damage picker rows stay on one line even with long usernames. Name ellipsizes, action buttons (−1 / +1 / Add... / Set... / Clear) no longer wrap to a second row',
        ],
    },
    {
        version: '3.16',
        date: '2026-04-19',
        changes: [
            'Commander damage picker: Clear button now renders in every row with disabled state when damage is 0, instead of appearing/disappearing. Keeps the action layout stable as you click +1 / −1',
        ],
    },
    {
        version: '3.15',
        date: '2026-04-19',
        changes: [
            'Command zone height now exactly matches the hand zone in both open and closed states. Dropped the hardcoded height on .command-zone.cmd-beside-hand; the hand-row now has align-items: stretch + an explicit min-height of card-h + 10 so the row itself dictates the height and both children follow',
        ],
    },
    {
        version: '3.14',
        date: '2026-04-19',
        changes: [
            'Etched foil dialed down further — radial sheen opacity halved (0.12–0.16), glint halved (0.10), inset frame hairlined (0.18–0.2), and the sheen is now confined to the outermost ~20% of the card so the art reads clean',
        ],
    },
    {
        version: '3.13',
        date: '2026-04-19',
        changes: [
            'Dialed down etched foil — v3.11 overshot (screen + plus-lighter at 0.6–0.75 opacity was bathing the whole card in gold). Now it\'s a thin gold inner frame + a subtle border-only ring gradient + a narrow passing glint, all on screen blend at ~0.25–0.35 opacity. Reads as "polished metallic frame" instead of "foil bath"',
        ],
    },
    {
        version: '3.12',
        date: '2026-04-19',
        changes: [
            'Outside-click closes the chat panel, action log panel, and any expanded player zone (graveyard / exile / foretell / sideboard / companions / emblems). Matches the modal close-on-backdrop behavior. Drag-safe: dragging starts inside the panel and releases outside still don\'t count as an outside click',
        ],
    },
    {
        version: '3.11',
        date: '2026-04-19',
        changes: [
            'Etched foil visibility: switched the border shimmer from overlay (invisible on mid-tone art) to screen blend, bumped opacity, added a diagonal plus-lighter glint, and a soft gold inset shadow so the "polished metal frame" reads on any card art',
            'Fix collapsed command zone stretching the hand-row taller than the hand. The vertical writing-mode label was growing to fit "Command (N)" top-to-bottom, which pulled the whole row taller and ate battlefield space. Cmd-zone now has an explicit card-height + label ceiling regardless of collapse state',
        ],
    },
    {
        version: '3.10',
        date: '2026-04-19',
        changes: [
            'Fix piles toggle stretching vertically when dragged on mobile. Mobile CSS sets `top: auto; bottom: 200px` for the piles button; applying our drag-position `top: Npx` inline left `bottom: 200px` untouched so the button was pinned to both edges and stretched. The drag hook now also sets `bottom: auto` so only our top wins. Other draggable toggles were unaffected because their mobile CSS doesn\'t pin the bottom edge',
        ],
    },
    {
        version: '3.9',
        date: '2026-04-19',
        changes: [
            'Prepared added to the static keyword dictionary with the universal reminder "While it\'s prepared, you may cast a copy of its spell. Doing so unprepares it." — now shows consistently on every Prepared card (Emeritus of Ideation, Skycoach Conductor, etc.), not just cards that have the parenthetical inline',
            'Keyword reminder priority: inline parenthetical → static dictionary → paragraph-context fallback. The dictionary now beats the paragraph fallback so known mechanics get their universal reminder instead of a per-card excerpt describing only that card\'s trigger',
        ],
    },
    {
        version: '3.8',
        date: '2026-04-19',
        changes: [
            'Keyword reminder (no-parenthetical case) now grabs the entire ability PARAGRAPH that mentions the keyword instead of only the sentences containing the word itself. For Emeritus of Ideation, "Prepared" now shows the full "This creature enters prepared. Whenever this creature attacks, you may exile eight cards from your graveyard. If you do, this creature becomes prepared." — the crucial middle sentence that defines the trigger is no longer dropped',
        ],
    },
    {
        version: '3.7',
        date: '2026-04-19',
        changes: [
            'Hover preview: when the card is in the lower half of the screen, the preview now anchors from the bottom and grows upward — so a tall hover panel (e.g. adventure cards with both-halves breakdown + keywords) extends above the card instead of clipping off the viewport bottom',
            'Keyword reminder text: the parenthetical scan now finds the reminder anywhere in the oracle text (not just immediately after the keyword word). For Skycoach Conductor, "Prepared" now shows the actual inline reminder — "While it\'s prepared, you may cast a copy of its spell. Doing so unprepares it." — instead of collapsing fragments from outside the parens',
        ],
    },
    {
        version: '3.6',
        date: '2026-04-19',
        changes: [
            'Hover preview panel no longer shows a useless scrollbar — the panel has pointer-events: none, so the mouse can\'t reach it to scroll. Sized to content instead; if a card has enough info to exceed the viewport, click to maximize (that view scrolls)',
        ],
    },
    {
        version: '3.5',
        date: '2026-04-19',
        changes: [
            'Keyword reminder text now surfaces card-specific "defined terms" like "Prepared" (Emeritus of Ideation) that don\'t appear in Scryfall\'s keywords list. The scanner looks for words used after state-cue verbs (enters / becomes / is / gains / has) that are mentioned 2+ times in the oracle text and aren\'t common English or MTG vocabulary — it grabs every sentence mentioning that word as the reminder',
        ],
    },
    {
        version: '3.4',
        date: '2026-04-19',
        changes: [
            'Keyword reminder text now works for any keyword the card actually has — uses Scryfall\'s authoritative keywords list (passed through on import / token fetch / pack gen / deck save). Card-specific named abilities (Prepared, Vanish, anything custom) get their definition pulled from the card\'s own oracle text when the static dictionary doesn\'t know the keyword',
            'Infect badge hidden again when the player has 0 poison counters (use the right-click menu to start a poison count)',
        ],
    },
    {
        version: '3.3',
        date: '2026-04-19',
        changes: [
            'Players no longer start with empty poison / energy / experience badges in their header — these counters only appear once they\'re actually incremented. Previously the v3.2 "counters can be 0" change made the default seeds visible as zeroed badges',
        ],
    },
    {
        version: '3.2',
        date: '2026-04-19',
        changes: [
            'Max time per turn (host setting) — server auto-ends the turn after N seconds (0 = off). Live countdown badge next to the turn timer turns amber then red with a pulse as time runs out',
            'Vote-kick — any player can right-click another non-host player (3+ players needed) to start a vote. Banner across the top shows tally and 60s countdown; majority of non-target players must vote yes',
            'Counters can now be 0 and are kept explicitly. Use the × button on a counter row (or middle-click a player-counter badge) to actually remove the counter',
            '"Until end of turn" counter toggle + hover pill redesigned — now a pill with an ⏱ glyph that lights up amber when active',
            'Proliferate modal rebuilt — grouped by player (with their cards below), only shows counters with ≥1, select-all per player / overall, clearer value→value+1 display',
            'Drawing toolbar can now be dragged by the grip on the left (same pattern as the piles panel)',
            'Infect badge no longer gets swallowed by text-highlight on rapid clicking',
            'Click SFX softened — quieter, warmer sine wave instead of the earlier sharp square',
            'Hardened fallback for legacy imports of adventure/split cards that got a stale back-image: the "Other side" button now only appears when the card really has a separate back',
        ],
    },
    {
        version: '3.1',
        date: '2026-04-19',
        changes: [
            'Team play — whole team shares one turn (next-turn skips teammates), and teammates are placed on the same side of the table (bottom row = your team, top = opponents)',
            'Commander zone now sits to the LEFT of the hand; collapsing it rotates the label vertical and shrinks its width to ~22px so the hand takes the full remaining space',
            'Lands moved out of the grid into their own horizontal-scrolling row below the main battlefield, same shape as the hand',
            'Compact mode for opponents: every zone on a single horizontal strip; zones size to content (no wasted whitespace); horizontal scroll when it overflows',
            'Commander damage right-click collapsed from N entries (one per player) to a single "Commander damage..." picker with −1 / +1 / Add / Set / Clear per source — includes self',
            'Commander deaths and commander tax now render on a separate line from the zone title so they don\'t push the commander label off-screen',
            'Infect badge — L-click +1, R-click −1, middle-click clear, Shift-click to set exact; now visible to its owner even at 0 so you can click to add',
            'Add Clone to the multi-select bulk-action bar (clones every selected card)',
            'Pile cards — left-click maximizes, right-click opens a context menu with Move-to-X, Flip, → other pile',
            'Modals now close when you click the backdrop, but ignore drags that start inside the modal (range sliders, selecting text, etc.)',
            'Chat / Action log / Drawing / Piles side toggles are now draggable vertically — grab and slide; position persists per browser',
            'Hide opponents from your view (right-click header → Hide this player); hide their background image separately; both are per-viewer client-side',
            'Eliminated / conceded players can switch to spectator from their own right-click menu so their dead zone stops taking up the table',
            'Tie-breaker fix — only the actually-tied players re-roll. Previously non-tied players\' stale rolls could re-enter the comparison and trigger endless tie-breaks',
            'Team add: typing the first character of a new team name no longer closes the input (draft-state bug)',
            'Disable mulligan once the game has started past the roll phase (prevents accidental mid-game hand-shuffles)',
            'Current-turn player zone now has a stronger ring + slow pulse so it\'s unambiguous whose turn it is',
            'Saved-backgrounds label wraps to its own line instead of sitting inline with the thumbnails',
            'Guide updated with the new layout, team, commander-damage, infect, and sound sections',
        ],
    },
    {
        version: '3.0',
        date: '2026-04-19',
        changes: [
            'Adventure / split / flip / aftermath cards no longer show a bogus "Other side" button — these layouts pack both halves into one image, so there\'s no separate back to flip to. Restricted to real DFC layouts (transform, modal_dfc, battle, meld, reversible_card, double_faced_token)',
            'Each face\'s name / mana cost / type / oracle text / power / toughness is now stored and shown in CardMaximized and the hover side panel — so you can read the adventure / spell half even when the image hides it (also helps with textless or non-English prints)',
            'Click SFX broadened — anything clickable now makes a sound (buttons, links, labels, inputs, role=button, and anything styled with cursor: pointer or grab such as cards)',
            'Fix: tap / flip / draw sounds weren\'t firing for actions taken by other players. AudioContext is now eagerly resumed on the first user gesture of the session so server-driven sounds work for everyone',
        ],
    },
    {
        version: '2.9',
        date: '2026-04-19',
        changes: [
            'DFC back-face art — "Other side" in maximize view now lets you browse alt prints, paste a custom URL, and save the back face\'s art independently (new backSkinUrl field on cards and decks)',
            'Save to deck: new "Save all settings to deck" button that bundles front art, back art, foil, and textless in one click; the server endpoint now accepts any subset so partial saves also work',
            'Player header now has a semi-opaque backdrop + text-shadow, so life / name / counter / commander damage badges stay readable over any custom player background',
            'Battlefield cells — removed the content-proportional flex grow that made one zone hog space. All cells now share the row equally; each still respects its min text width, and if they can\'t all fit the row scrolls horizontally',
            'Cards moved into any non-battlefield zone (including command zone) are now auto-untapped — fixes commanders appearing tapped when they bounce back from the battlefield',
            'Draw face-down — new "Draw ↓" button in library actions (also: shift-click or right-click the regular Draw button). Useful for manifest, foretelling, hidden top-of-library tricks, etc. Flip face up later via context menu or CardMaximized',
        ],
    },
    {
        version: '2.8',
        date: '2026-04-19',
        changes: [
            'Restart game — host-only button in Settings (Danger zone). Sweeps every card back into libraries, resets life/counters/mana/piles, and drops the room back to pre-game so you can Start Game again or Load Deck to swap first',
            'Sound effects — synthesized in-browser for button clicks, tap/untap, flip, move, draw, shuffle, life up/down, turn start, counters, token/pile ops, chat, reveal, notifications, victory',
            'Volume slider + mute toggle in Settings → Sound; quick mute button in the topbar. Preferences persist per browser',
            'Buttons play a subtle UI click by default; action-specific buttons (Flip, Shuffle, etc.) use their own sound via the server action log so every player hears the same events',
        ],
    },
    {
        version: '2.7',
        date: '2026-04-19',
        changes: [
            'Fix Flip button — previously silently failed for cards in piles (server only searched player zones); now works everywhere',
            'Piles: new "Private" option — only the creator sees the cards; others see nothing. Toggle from the create row or the pile header (lock icon)',
            'Private piles are fully hidden from other players; only the owner can add/remove cards, rename, shuffle, or delete',
            'Piles: face-down cards now show the actual card back (was rendering a broken image)',
            'Piles: pile name / rename inputs now use proper dark-on-light styling (were unreadable white-on-white)',
            'Delete pile now uses a styled confirm modal instead of the browser alert, with proper z-index above the panel',
        ],
    },
    {
        version: '2.6',
        date: '2026-04-19',
        changes: [
            'Piles panel is draggable — grab the header (grip icon on the left) to move it anywhere on screen; works on desktop and mobile',
            'Position persists per browser; a reset button appears in the header once moved',
            'On mobile, dragging turns the panel into a floating window instead of full-screen so you can reach zones underneath',
            'Fix broken pile action icons (rename / shuffle / delete were showing literal escape text); replaced with proper SVG icons',
        ],
    },
    {
        version: '2.4 – 2.5',
        date: '2026-04-19',
        changes: [
            'Shared piles — click the piles icon on the left edge to open. Any player can create, name, rename, shuffle, delete piles, and drag cards in/out',
            'Piles are visible to everyone; drag cards into a pile from any zone, drag them back out, or use the context menu "Move to pile: <name>"',
            'Counter modal: new "Until end of turn" checkbox — counter clears automatically at end of turn cleanup',
            'Foil / alternate art / textless flag are now OWNER-ONLY edits (others can see the effect but not change it)',
            'CardMaximized now shows the owner\u2019s chosen alternate art (was only shown on the battlefield thumbnail)',
            'If rotated 180° on the board, CardMaximized also rotates',
            'Fix counter modal: Add/Set buttons work from right-click menu; raised above CardMaximized so "Add counter" from maximize view is visible',
            'Fix player header right-click: counters and cmd damage badges no longer pop the browser\u2019s right-click menu or bubble to the player menu',
        ],
    },
    {
        version: '2.3',
        date: '2026-04-15',
        changes: [
            'Etched foil effect — metallic border shimmer, subtler than regular foil',
            'Context menu: separate Make foil / Make etched / Remove effect options',
            'Deck builder foil button cycles: none → foil → etched → none',
            'Moxfield import detects etched finish separately from foil',
        ],
    },
    {
        version: '2.2',
        date: '2026-04-14',
        changes: [
            'Counter modal: separate Add and Set buttons (Add deltas the current value, Set replaces it)',
            'Multi-select Flip works — flips each selected card (DFC swap or face-down toggle per-card)',
            'Multi-select counter modal shows "· N cards" in header',
        ],
    },
    {
        version: '2.1',
        date: '2026-04-14',
        changes: [
            'Deck builder: foil toggle + alternate art picker per card (saves to deck)',
            'CardMaximized: foil toggle button in quick actions',
            'Context menu: foil works in all zones (not just battlefield)',
            'Moxfield import: detects isFoil / finish=foil and marks cards as foil',
        ],
    },
    {
        version: '2.0',
        date: '2026-04-14',
        changes: [
            'Fix Moxfield token import — tokens now get correct art by batch-fetching from Scryfall\u2019s collection API',
        ],
    },
    {
        version: '1.99',
        date: '2026-04-14',
        changes: [
            'Keyword tooltips — hover/maximize a card to see reminder text for its keywords (Flying, Trample, Deathtouch, etc.)',
            'Foil cards — right-click a card on the battlefield → "Make foil" for a holographic shimmer effect',
            'Fix maximize view overflow — long effect lists now scroll instead of getting clipped',
        ],
    },
    {
        version: '1.98',
        date: '2026-04-14',
        changes: [
            'Changelog — click the version number in the lobby to see what changed',
        ],
    },
    {
        version: '1.97',
        date: '2026-04-14',
        changes: [
            'Battlefield layout: creatures/artifacts row on top, command zone/lands on bottom (matches physical MTG)',
            'Mana pool numbers use pastel colors matching MTG symbol hues (always visible)',
            'Draft setup UI fixes: wider pack count field, styled select dropdown',
        ],
    },
    {
        version: '1.96',
        date: '2026-04-14',
        changes: [
            'Fix tournament bracket crash (argument order + missing actionHistory init)',
            'Basic land art fallback — uses Foundations set if draft set has no basics',
        ],
    },
    {
        version: '1.95',
        date: '2026-04-14',
        changes: [
            'Tournament bracket — single-elimination with random seeding',
            'Match result reporting (host or either player can report winner)',
            'Victory animation for tournament champion',
        ],
    },
    {
        version: '1.94',
        date: '2026-04-14',
        changes: [
            'Basic lands in draft deck builder use set-matching art from Scryfall',
        ],
    },
    {
        version: '1.93',
        date: '2026-04-14',
        changes: [
            'Format-aware zones: commander zone + commander damage hidden for non-commander formats',
            'Commander damage lethality check gated by format',
        ],
    },
    {
        version: '1.92',
        date: '2026-04-14',
        changes: [
            'Hover zoom on draft pack cards and picked cards',
            'Reconnect restores draft state (current pack, picks, pool)',
            'Fix: draftState now included in game state broadcast',
        ],
    },
    {
        version: '1.90 – 1.91',
        date: '2026-04-14',
        changes: [
            'Visual draft flow with pack opening animation (set icon + shimmer)',
            'Card reveal animation (staggered cascade)',
            'Basic lands section in deck builder with +/- buttons',
            'Clearer set selection indicator in draft setup',
        ],
    },
    {
        version: '1.89',
        date: '2026-04-14',
        changes: [
            'Rebrand from "MTG Commander" to "mtg.ojee.net" (format-neutral)',
            'MIT license with third-party content disclaimer',
        ],
    },
    {
        version: '1.88',
        date: '2026-04-13',
        changes: [
            'Sealed mode: generate pools per player, deck builder with main/pool panels',
            'Draft mode: packs open, picks pass left/right alternating per round',
            'Server-side pack generator using Scryfall (1 rare, 3 uncommons, 10 commons, 1 basic)',
        ],
    },
    {
        version: '1.87',
        date: '2026-04-13',
        changes: [
            'Deck builder: edit Moxfield source URL',
            'Deck builder: manage tokens (search & add, remove)',
        ],
    },
    {
        version: '1.86',
        date: '2026-04-13',
        changes: [
            'Add format presets: standard, legacy, vintage, pauper, draft',
        ],
    },
    {
        version: '1.84 – 1.85',
        date: '2026-04-13',
        changes: [
            'Fix drawing toolbar layout on mobile',
            'Fix skin button spacing in card maximize view',
        ],
    },
    {
        version: '1.82 – 1.83',
        date: '2026-04-13',
        changes: [
            'Touch drag-and-drop for Android (long-press 300ms)',
            'Floating ghost follows finger, zones highlight on hover',
            'Suppress Android context menu + iOS synthetic click after drop',
        ],
    },
    {
        version: '1.81',
        date: '2026-04-13',
        changes: [
            'Replace all close/delete buttons with inline SVGs (no more background-image hack)',
            'Updated Guide with touch modes, timers, skins, tokens',
        ],
    },
    {
        version: '1.77 – 1.80',
        date: '2026-04-13',
        changes: [
            'Polish touch mode buttons: match chat/draw toggle size, bigger icons, better visibility',
            'Fix close button hover flicker',
        ],
    },
    {
        version: '1.73 – 1.76',
        date: '2026-04-13',
        changes: [
            'Touch modes on mobile: Normal (view), Select (multi-select), Menu (context menu)',
            'Floating mode toggle buttons bottom-left',
            'Fix touch detection reliability',
            'SVG icons everywhere (close X, guide arrows, collapse chevrons, delete)',
        ],
    },
    {
        version: '1.72',
        date: '2026-04-13',
        changes: [
            'Collapsible command zone',
            'Mobile navbar horizontally scrollable',
            'Zone label truncation (ellipsis) for long names',
        ],
    },
    {
        version: '1.70 – 1.71',
        date: '2026-04-13',
        changes: [
            'Optimistic updates for tap/untap and life changes (no more lag on high ping)',
            'Leave button visible on mobile',
            'Guide + FEATURES docs updated',
        ],
    },
    {
        version: '1.68 – 1.69',
        date: '2026-04-13',
        changes: [
            'Deck viewer shows total + unique card count',
            'Moxfield source link displayed in deck viewer',
            'Tokens visible in deck viewer',
            'Several mobile UI fixes',
        ],
    },
    {
        version: '1.63 – 1.67',
        date: '2026-04-13',
        changes: [
            'Clockwise seating — you always at bottom, opponents above in turn order',
            'Bottom row reversed for 4+ players',
            'Compact mode respects clockwise ordering',
        ],
    },
    {
        version: '1.59 – 1.62',
        date: '2026-04-13',
        changes: [
            'Game timer, turn timer, cumulative per-player turn time',
            'Server-authoritative timers with client fallback',
            'Staleness watchdog — client requests full state if no update in 10s',
            'Disclaimers for WotC trademark, Scryfall, Moxfield',
        ],
    },
    {
        version: '1.50 – 1.58',
        date: '2026-04-12',
        changes: [
            'Deck tokens — import from Moxfield, quick-spawn from token menu',
            'Alternate art picker from Scryfall',
            'Save custom skins to deck',
            'Custom dice (d2, d3, any N)',
            'Chat/log persistence fix',
            'Card border-radius + centering improvements',
            'Scrollable context menus with smart positioning',
        ],
    },
    {
        version: '1.40 – 1.49',
        date: '2026-04-12',
        changes: [
            'Share copies URL (auto-opens import modal)',
            'Broadcast optimization: debounce, trimmed payloads, append-only action log',
            'Shift+click library buttons for random order',
            'Hover zoom on skin thumbnails',
            'Bulk move to top/bottom of library',
        ],
    },
    {
        version: '1.32 – 1.39',
        date: '2026-04-12',
        changes: [
            'Version display in lobby + topbar',
            'Fixed-height guide modal (arrows don\u2019t shift)',
            'Saved backgrounds gallery',
            'mtg.png logo in lobby + topbar',
            'Escape closes chat/log',
            'Hide drawings toggle',
            'Open Graph meta tags for Discord/Slack embeds',
        ],
    },
    {
        version: '1.0 – 1.31',
        date: '2026-04-11',
        changes: [
            'Server-side custom skins (visible to all players, save to deck)',
            'Cursor color syncing, white text on dark cursors',
            'Middle-click tap/untap',
            'View other side of DFC/MDFC cards',
            'Ctrl+drag multi-select',
            'Interactive proliferate (per-counter picker)',
            'Rotate 180° cards',
            'Search hover zoom z-index fix',
        ],
    },
    {
        version: 'Big batch (pre-1.0)',
        date: '2026-04-10',
        changes: [
            'Mana pool with tap-for-mana and mana picker modal',
            'Stack, extra-turn queue, emblems, proliferate',
            'Clone, foretell, cast-from-grave, take control',
            'Damage / phasing / suspend / goad markers',
            'Concede, hand-size enforcement',
            'Format presets: commander, brawl, modern, oathbreaker, free',
            'London / Vancouver / Free7 mulligan rules',
            'Team support with shared life + team victory',
            'Moxfield URL import (rate-limited API)',
            'Deck share codes (copy vs link mode)',
            'Two-step pick-target for attach/attack/reveal',
            'Equip/attach with visual link + hover panel',
        ],
    },
    {
        version: 'v0.1 – 0.8 (foundation)',
        date: '2026-04-09',
        changes: [
            'Initial commit — MTG Commander online tabletop',
            'Real-time multiplayer (Socket.io), MongoDB state',
            'Card zones, drag-and-drop, life totals, counters',
            'Chat, spectators, action log, drawing with eraser',
            'Invite links with player/spectator role picker',
            'Custom cards with origin system + deck share import',
            'Live cursor sharing with aspect-ratio-aware letterboxing',
            'Mobile responsive layout with sticky touch toolbar',
        ],
    },
];
