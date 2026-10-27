# tabletop — the 3d table (branch `tabletop`, unreleased)

the 2d board goes away. every game is played on one shared 3d table: a real
table in a dark room, one playmat per seat, cards you pick up, flip, tap and
throw around, everyone's cursor and everyone's hands-in-motion visible live.
the rules tool underneath (life, turns, mulligans, decks, undo, chat, log,
draft, spectators, ~120 socket events) stays exactly as it is.

started from `main` (= what's live on mtg.ojee.net, v4.0). an earlier attempt
by another agent is kept untouched on branch `tabletop3d-opencode`.

## goals, in priority order

1. **fast games.** the common verbs — play a card, tap, attack, draw, move to
   graveyard, end turn — are one gesture or one key, on whatever is under the
   cursor. no menus for anything you do every turn.
2. **smooth.** 60fps on a laptop iGPU with 8 players and 300+ cards on the
   table; idle table costs ~0 cpu/gpu.
3. **nobody sees what they shouldn't.** hands, libraries, face-down cards and
   private piles are hidden *on the server*, not in the client.
4. **looks like a table, not a web page.** warm light, felt, wood, mats you
   can make your own, cards with weight.
5. **built to be reused for dnd.ojee.net.** the 3d engine (renderer, camera,
   picking, drag, textures, cursors, environment) knows nothing about magic.

## architecture

```
client/src/tabletop/
  engine/            generic — would move to a shared package for dnd
    Engine.js          renderer, scene, render-on-demand loop, resize, dpr cap
    CameraRig.js       orbit / pan / zoom-to-cursor / fly-to, damped
    textures.js        texture cache: tiered scryfall art, LRU, fallbacks,
                       procedural felt / wood / mat / back textures
    Environment.js     room, table (shape follows the seat count), lights
    ShadowLayer.js     one instanced mesh for every card shadow
  layout.js          seats for 2–8 players, mat geometry, zone anchors,
                     mat-local ↔ world transforms (pure math)
  CardObject.js      one card: two-sided shader (front/back), tap, flip,
                     lift, highlight, counter badge — all animated
  PileObject.js      library / graveyard / exile / command / sideboard piles
  TableView.js       state → scene sync, picking, selection, drag & drop,
                     live echo of other players, hit-testing for the hud
  Tabletop.js        react: mounts the view, the hud and the hand dock
  HandDock.js        your hand, screen-space, drag cards out onto the table
  Seats.js           nameplates + life at every seat, projected each frame
  menus.js           card / pile / table menus (moved out of PlayerZone)
  tabletop.css
```

* **plain three.js, no react-three-fiber.** the scene is synced imperatively
  from `gameState` by diffing per-card signatures, so a broadcast touches only
  the cards that changed and react never re-renders 300 cards.
* **render on demand.** frames are drawn only while something moves (camera,
  animation, drag, someone else's cursor). a still table draws nothing.
* **draw calls:** one per visible card (shared geometry, shared shader
  program), one for *all* shadows (instanced), a handful for table/mats/piles.
  no shadow maps, no post-processing. dpr capped at 1.75.
* **art tiers:** scryfall `small` by default, upgraded to `normal` for cards
  that are big on screen (cap ~80 normal textures, LRU), shared card-back
  texture, mipmaps + anisotropy so cards stay sharp at grazing angles.
  images that fail (custom urls without cors) fall back to a generated card
  face (name, cost, type, text) instead of a blank.
* **GameBoard stays the shell** for every modal, socket listener and handler
  it already owns (scry, tutor, draft, sealed, tournament, dice, tokens,
  settings, vote-kick, peek, reveal…). in 3d mode its board area and top bar
  are swapped for the tabletop and a new hud; in 2d mode it renders exactly
  as today.

## 2d / 3d switch

* a toggle in the hud (and in settings) flips between the 3d table and the
  classic 2d board, mid-game, without a reload. remembered per device.
* both read the same game state, so players can mix: one at the 3d table,
  another on the 2d board, same game. positions dragged in 3d (`px/py`) are
  simply ignored by the 2d board, which keeps laying out by row.
* defaults: **3d on desktop and tablets, 2d on phones** (narrow screen +
  touch). the 2d board is already tuned for touch and an 8-player table on a
  6-inch screen is cramped; phone players can still switch to 3d, which gets
  the touch controls below.
* the 2d board stays a supported fallback, not dead code — it is also the
  safety net if a device has no webgl (3d is offered only when webgl works).

## the table

* **seats** follow `players` order (= turn order), clockwise. 2 players sit
  across a long table; 3–8 sit around a round one whose radius grows with the
  count so mats never overlap (inner edges form a regular polygon). the centre
  of the table is shared space: the stack, shared piles, dice.
* **mat** (90×48 cm, player-local frame: +x right, +y toward the centre):
  battlefield fills most of it; library / graveyard / exile column on the
  right, command zone (and companion / sideboard / foretell / emblems when
  non-empty) on the left. your hand floats off the mat's near edge — for
  others as a fan of card backs (they see how many, never which).
* **positions are mat-local** (`px`, `py` in cm + `zIndex` for layering) so a
  card that changes controller lands in the same spot on the new mat, and a
  seat change never scrambles a board.
* **auto-placement** happens in one place on the server: any battlefield card
  without a position (played from a menu, tutored, token, clone, undo…) gets
  a free spot in its row — lands nearest you, creatures toward the centre,
  everything else between. dragging always overrides it.
* **stacks** are spatial, like on a real table: drop a card on another and it
  cascades on top; `G` gathers a selection into a tight pile (count badge),
  `Shift+G` spreads it back out, double-click selects the whole pile under the
  cursor. no new data model, so every existing verb still works on each card.

## controls

| do | how |
|---|---|
| look around | left-drag empty felt or WASD / arrows to move · right-drag or Q / E to turn · wheel zoom (to cursor) |
| your seat / overview / someone's seat | `V` · `O` · `1`–`8` (or click their nameplate) |
| select | click · shift/ctrl-click add · middle-drag (or shift+drag) = box select · `Ctrl+A` |
| move | drag (the whole selection moves together, keeps its shape) |
| play from hand | drag a card from the hand dock onto the table / a pile / a mat |
| tap / untap | double-click · `Space` · `T` |
| flip / transform | `F` (face-down ↔ up; DFCs transform) |
| to graveyard / exile / hand / library top | `Del` · `X` · `H` · `L` |
| counters | `+` / `-` on hovered card (+1/+1, or the counter it already has) |
| draw | `C` (shift: face-down), or drag from your library, or double-click it |
| untap all · end turn | `U` · `Ctrl+Enter` / the end-turn button |
| undo | `Ctrl+Z` |
| everything else | right-click (card, pile, felt, nameplate) |
| help | `?` |

hotkeys act on the hovered card, or on the whole selection when the hovered
card is part of it — the tabletop-simulator convention.

## nothing gets harder than the 2d board

* every verb the old board had stays reachable in at most the same number of
  clicks: the card menu is the same builder (moved out of `PlayerZone` into
  `menus.js`), the top-bar buttons move into the hud, and every modal is the
  same component. hotkeys and drag-and-drop are *extra* routes, never the
  only one.
* parity checklist (verified before calling it done): every card-menu item
  in every zone, life / poison / player counters / commander damage /
  designations / mana pool / emblems, library actions (draw, draw face-down,
  mill, scry, search, shuffle, reveal top, peek), mulligan + london bottom +
  ready & roll, tokens, card search, custom cards, dice/coins, stack panel,
  extra turns, shared piles, chat, log, undo, settings, teams, vote-kick,
  concede, spectate / view-as, draft / sealed / tournament, reveal hand,
  deck load / view / edit in game.
* things that were a hunt get shorter: someone's board is one key or one tap
  on their nameplate; their graveyard is one click on the pile.

## phones and tablets

touch is its own control scheme, not mouse emulation:

| do | touch |
|---|---|
| move the camera | one finger on empty felt = pan · pinch = zoom · two-finger twist = rotate · two-finger drag up/down = tilt |
| select a card | tap (tap more cards to add; tap empty felt to clear) |
| act on it | the action bar that appears at the bottom: Tap, Flip, Graveyard, Exile, Hand, Counter +/-, More (= full menu) |
| tap / untap | double-tap the card |
| move it | press and drag the card |
| full menu | long-press (card, pile, nameplate, felt) |
| box select | "select" toggle in the action bar, then drag |
| play from hand | drag up out of the hand strip, or tap a hand card → "Play" |
| look at someone | tap their chip in the seat strip |

* layout: the hud collapses to a thin top strip (turn, timer, end turn) and a
  bottom hand strip that scrolls sideways; panels (chat, log, menus) open as
  bottom sheets. portrait pulls the camera back so your whole mat fits.
* the hover preview becomes a long-press-and-hold preview (lift finger to
  dismiss), and tapping a selected card opens the large view.
* performance: dpr capped lower on phones, `small` art unless zoomed in,
  fewer high-res upgrades; the render-on-demand loop matters most here for
  battery.
* verified on a phone-sized viewport with touch emulation, plus a real
  phone through the demo link.

## visibility (server-authoritative)

| thing | owner | others | spectator |
|---|---|---|---|
| hand | full | `{hidden}` × count | full (or per "view as") |
| library | never sent (count only) | count | count |
| face-down on battlefield / exile | full | **identity stripped** (position, tap, counters kept) | full |
| foretell / sideboard / companions | full | count | per perspective |
| private shared pile | full | not sent | per perspective |
| live drag of a hand card | — | a card back moving | a card back moving |

face-down battlefield cards currently ship their name and art to everyone —
that leak is fixed here. hover previews and the action log follow the same
rules (a face-down card is "a face-down card").

## live presence

one throttled packet per user (`tableLive`, ≤20 Hz): cursor point on the
table, plus the cards they are carrying and where. other clients interpolate
it, so you see their cursor glide and their cards float across the table
before they land. nothing in it is persisted; the drop itself is a normal
undoable event.

## mats & environment

* mat presets (felt colours and patterns, engraved with the player's name),
  or any image url; card-sleeve colour for your card backs. stored on the
  player (`setMat`), visible to everyone, survives restarts of the game.
* room: dark, warm key light over the table, wood rim, soft vignette; the
  table glows faintly at the active player's seat.

## new / changed server surface

* card: `px`, `py` (mat-local cm, `null` = not placed).
* player: `mat { preset, image, sleeve }`.
* events: `placeCards` (batched drop, undoable), `tableLive` (relay only),
  `setMat`; `moveCard` / `drawCards` accept `px`/`py`.
* `ensurePlacements(room)` before every broadcast.
* face-down redaction in `getRoomStateForPlayer`.

## what improves along the way

* face-down identity leak (above).
* the hand is always readable at full size, regardless of camera.
* looking at someone's board is one key, and reads the right way up.
* hover preview everywhere, honouring visibility.

## phases

1. engine + layout + static table with cards from state
2. interaction: select, drag, drop targets, hand dock, hotkeys, menus
3. server: placement, auto-place, redaction, live presence, mats
4. hud: top bar, seats/life, selection bar, zone browser, help, mulligan flow
5. look & feel: environment, animations, sounds, mats ui
6. demo: one-origin build, local server, quick tunnel, multi-browser test
7. (after you've played it) release prep: changelog, version, deploy

## demo (local, shareable)

```bash
demo/build.sh          # same-origin build, swapped in only if it succeeds
demo/run.sh &          # own mongod :27018, server :5003 serving the build, quick tunnel
cat ~/.cache/mtg-tabletop/url.txt                                   # the share link
node demo/setup.mjs http://localhost:5003                           # once: alice…hank / password123, 2 decks each
node demo/bots.mjs "$(cat ~/.cache/mtg-tabletop/url.txt)" ROOMCODE bob carol --play   # optional opponents
demo/stop.sh
```

`run.sh` also keeps a **demo table** open: a public table hosted by the bot
alice, with bob and carol seated (code in `~/.cache/mtg-tabletop/demo-room.txt`,
recreated whenever the server restarts). Sit down from the home screen, load
a deck, and the host starts the game; the bots mulligan and take simple turns.
In chat, `!start` starts right away and `!restart` begins a fresh game.

the link changes if the tunnel has to be recreated — always use the file.
the demo has its own database (`~/.cache/mtg-tabletop/mongodata`), so real
mtg.ojee.net accounts don't exist there: register fresh ones or use the
fixture users.

## status (2026-10-28)

done and tested in a real browser (headless; software gl, plus the laptop's
rtx 5060 for timing): table for 1–8 seats, mats, piles, hand dock, drag from
hand / library / piles, group drag, box select, tap / flip / counters / zone
hotkeys, cascades and auto-placement, hover preview beside the card (art +
text panel always on screen), card / pile / felt / nameplate menus (same
items as 2d), zone browser, seat views, overview, live cursors and carried
cards, face-down and hand redaction (checked from a second player's
browser), 2d ↔ 3d switch, phone layout, mat & sleeve picker, table drawings
(`P`), shared piles in the middle of the table, image relay for art and mats
on hosts without cors (`/api/img`, public addresses only), reveal top of
library (to everyone, you included), cards handed to another player land in
that player's rows, touch: pinch / twist / pan / drag / double-tap / tap a
selected card to view.

performance: 240 cards on 8 seats ≈ 356 draw calls, ~1.1 ms/frame in
software gl; on the rtx 5060 at 1920×1080, 180 cards ≈ 0.3 ms/frame
(p95 0.5 ms).

mats: a preset, an image link (any host — `/api/img` relays ones without
cors), a pasted image, or an uploaded file (`POST /api/mats`, ≤ 6 MB,
stored by hash in `server/uploads/mats/`, gitignored). the dialog
test-loads a link before using it and says why when it can't.

not yet: a phone in the hand (touch was emulated), long-press-and-hold
preview (tap a selected card instead).
