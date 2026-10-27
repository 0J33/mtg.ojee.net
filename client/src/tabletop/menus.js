import socket from '../socket';

// The card menu, shared by the 2d board (PlayerZone) and the 3d table.
// `zone` is where the card is; `player` is the player whose zone holds it.
export function buildCardMenu({
    card, zone, player, userId, isOwner, hasCommanderZone, piles,
    onMaximizeCard, onCastForetold, onCastFromZone, onForetellCard, onStartPendingAction,
    onShowCardFieldEditor, onCloneCard, onTakeControl, optimisticUpdateCard,
    setCounterModal, setNoteEditor,
}) {
    const zones = ['hand', 'battlefield', 'graveyard', 'exile', 'commandZone'];

    const bfRowItems = (zone === 'battlefield') ? [
        { divider: true },
        { label: `Display in: Creatures${card.bfRow === 'creatures' ? ' (shown)' : ''}`, onClick: () => socket.emit('setBfRow', { instanceId: card.instanceId, bfRow: 'creatures' }) },
        { label: `Display in: Artifacts${card.bfRow === 'artifacts' ? ' (shown)' : ''}`, onClick: () => socket.emit('setBfRow', { instanceId: card.instanceId, bfRow: 'artifacts' }) },
        { label: `Display in: Lands${card.bfRow === 'lands' ? ' (shown)' : ''}`, onClick: () => socket.emit('setBfRow', { instanceId: card.instanceId, bfRow: 'lands' }) },
        ...(card.bfRow ? [{ label: 'Display in: Auto', onClick: () => socket.emit('setBfRow', { instanceId: card.instanceId, bfRow: null }) }] : []),
    ] : [];

    // ─── Big batch additions: zone-aware menu items ────────────────

    // Cast from non-battlefield zones with optional auto-exile.
    const castFromZoneItems = (zone === 'graveyard' || zone === 'exile' || zone === 'foretell') ? [
        { divider: true },
        ...(zone === 'foretell' ? [
            { label: 'Cast (foretold)', onClick: () => onCastForetold?.(card) },
        ] : [
            { label: 'Cast → battlefield', onClick: () => onCastFromZone?.(card, zone, false) },
            { label: 'Cast → exile after (flashback / escape)', onClick: () => onCastFromZone?.(card, zone, true) },
        ]),
    ] : [];

    // Foretell from hand
    const foretellItems = (zone === 'hand') ? [
        { label: 'Foretell', onClick: () => onForetellCard?.(card) },
    ] : [];

    // Stack push — only from hand (cast a spell). Adds the card to the
    // room-level stack so other players see what you're casting before
    // you actually drag it onto the battlefield. Pure tool, no resolution.
    const stackPushItems = (zone === 'hand' && player.userId === userId) ? [
        { label: 'Push to stack', onClick: () => socket.emit('stackPush', {
            name: card.name,
            imageUri: card.imageUri,
            oracleText: card.oracleText,
            manaCost: card.manaCost,
            instanceId: card.instanceId,
        }) },
    ] : [];

    // Adventure cards — front face is the creature, "adventure" face is an
    // instant/sorcery printed below it. Detected by layout === 'adventure'
    // or the legacy " // " name pattern. "Cast adventure" pushes the
    // adventure side to the stack and exiles the card; the player can then
    // cast it from exile as the creature later (which is the MTG rule).
    const isAdventure = card.layout === 'adventure'
        || (typeof card.name === 'string' && card.name.includes(' // ')
            && /Adventure/i.test(card.typeLine || ''));
    const adventureName = isAdventure && card.name?.includes(' // ')
        ? card.name.split(' // ')[1]
        : null;
    const adventureItems = (zone === 'hand' && isAdventure && adventureName && player.userId === userId) ? [
        { label: `Cast adventure: ${adventureName}`, onClick: () => {
            socket.emit('stackPush', {
                name: `${adventureName} (adventure)`,
                imageUri: card.imageUri,
                oracleText: card.oracleText,
                manaCost: '',
                instanceId: card.instanceId,
            });
            // After resolving, the card goes to exile per MTG rules. It
            // can then be cast as the creature side from exile via the
            // existing "Cast → battlefield" menu item on the exile zone.
            socket.emit('moveCard', {
                instanceId: card.instanceId,
                fromZone: 'hand',
                toZone: 'exile',
            });
        }},
    ] : [];

    // Combat declaration — single "Declare attack..." item that enters
    // pick-target mode. The user then clicks an opponent's player header
    // to set the attack target. Avoids bloating the menu with N opponent entries.
    const combatItems = (zone === 'battlefield' && player.userId === userId) ? [
        { divider: true },
        {
            label: 'Declare attack...',
            onClick: () => onStartPendingAction?.({
                type: 'attack',
                sourceInstanceId: card.instanceId,
                message: `Click an opponent to attack with ${card.name || 'this creature'}`,
            }),
        },
        ...(card.attackingPlayerId ? [{
            label: 'Stop attacking',
            onClick: () => socket.emit('setCardField', {
                instanceId: card.instanceId,
                field: 'attackingPlayerId',
                value: null,
            }),
        }] : []),
    ] : [];

    // Equip / Attach — single "Attach to..." item that enters pick-target
    // mode. The user then clicks another battlefield card to set attachedTo.
    const attachItems = (zone === 'battlefield') ? [
        {
            label: 'Attach to...',
            onClick: () => onStartPendingAction?.({
                type: 'attach',
                sourceInstanceId: card.instanceId,
                message: `Click a card to attach ${card.name || 'this card'} to`,
            }),
        },
        ...(card.attachedTo ? [
            { label: 'Detach', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'attachedTo', value: null }) },
        ] : []),
    ] : [];

    // Battlefield-only state actions
    const stateActionItems = (zone === 'battlefield') ? [
        { divider: true },
        { label: card.rotated180 ? 'Unrotate' : 'Rotate 180°', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'rotated180', value: !card.rotated180 }) },
        { label: card.phasedOut ? 'Phase in' : 'Phase out', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'phasedOut', value: !card.phasedOut }) },
        { label: card.goaded ? 'Remove goad' : 'Goad', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'goaded', value: !card.goaded }) },
        { label: `Mark damage... (${card.damage || 0})`, onClick: () => onShowCardFieldEditor?.(card, 'damage') },
        { label: `Suspend counters... (${card.suspendCounters || 0})`, onClick: () => onShowCardFieldEditor?.(card, 'suspendCounters') },
        { label: 'Clone (token)', onClick: () => onCloneCard?.(card) },
        ...attachItems,
        ...(card.controllerOriginal ? [
            { label: 'Return to original owner', onClick: () => socket.emit('moveCard', { instanceId: card.instanceId, fromZone: 'battlefield', toZone: 'battlefield', targetPlayerId: card.controllerOriginal }) },
        ] : []),
        // Take control on opponent's cards only — drawn from this player's
        // userId vs the card-owner's userId via the player param.
        ...(player.userId !== userId ? [
            { label: 'Take control (until end of turn)', onClick: () => onTakeControl?.(card, true) },
            { label: 'Take control (permanent)', onClick: () => onTakeControl?.(card, false) },
        ] : []),
    ] : [];

    const items = [
        { label: `View: ${card.name || 'Face-down'}`, onClick: () => onMaximizeCard(card) },
        {
            label: card.tapped ? 'Untap' : 'Tap',
            onClick: () => {
                optimisticUpdateCard?.(card.instanceId, c => ({ ...c, tapped: !c.tapped }));
                socket.emit('tapCard', { instanceId: card.instanceId });
            },
        },
        ...foretellItems,
        ...stackPushItems,
        ...adventureItems,
        ...bfRowItems,
        // Foil / textless are cosmetic — only the card's owner can change them.
        ...(isOwner ? [
            { label: 'Make foil', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'foil', value: 'foil' }), disabled: card.foil === 'foil' },
            { label: 'Make etched', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'foil', value: 'etched' }), disabled: card.foil === 'etched' },
            ...(card.foil ? [{ label: 'Remove effect', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'foil', value: null }) }] : []),
            { label: card.textless ? 'Hide oracle on hover' : 'Show oracle on hover', onClick: () => socket.emit('setCardField', { instanceId: card.instanceId, field: 'textless', value: !card.textless }) },
        ] : []),
        ...stateActionItems,
        ...combatItems,
        ...castFromZoneItems,
        { divider: true },
        ...zones.filter(z => z !== zone && z !== 'library' && (z !== 'commandZone' || hasCommanderZone)).map(z => ({
            label: `Move to ${z === 'commandZone' ? 'Command Zone' : z}`,
            onClick: () => socket.emit('moveCard', { instanceId: card.instanceId, fromZone: zone, toZone: z }),
        })),
        ...(zone !== 'library' ? [
            { label: 'To top of library', onClick: () => socket.emit('moveCard', { instanceId: card.instanceId, fromZone: zone, toZone: 'library', libraryPosition: 'top' }) },
            { label: 'To bottom of library', onClick: () => socket.emit('moveCard', { instanceId: card.instanceId, fromZone: zone, toZone: 'library' }) },
        ] : []),
        // Move to any shared pile. Each pile is a top-level menu item.
        ...((piles || []).map(p => ({
            label: `Move to pile: ${p.name}`,
            onClick: () => socket.emit('moveCard', { instanceId: card.instanceId, fromZone: zone, toZone: `pile:${p.id}` }),
        }))),
        { divider: true },
        // Single unified "Flip" action. DFC cards swap sides; one-sided
        // cards toggle face-down. One button for everything.
        {
            label: 'Flip',
            onClick: () => socket.emit(
                card.backImageUri ? 'flipCard' : 'toggleFaceDown',
                { instanceId: card.instanceId },
            ),
        },
        { divider: true },
        { label: 'Reveal to all', onClick: () => socket.emit('revealCard', { instanceId: card.instanceId, targetPlayerIds: 'all' }) },
        {
            label: 'Reveal to...',
            onClick: () => onStartPendingAction?.({
                type: 'revealTo',
                sourceInstanceId: card.instanceId,
                message: `Click a player to reveal ${card.name || 'this card'} to`,
            }),
        },
        { divider: true },
        { label: 'Add counter...', onClick: () => setCounterModal({ instanceId: card.instanceId, card }) },
        ...(card.counters && Object.values(card.counters).some(v => v !== 0) ? [{
            label: 'Clear all counters',
            onClick: () => socket.emit('clearCardCounters', { instanceId: card.instanceId }),
        }] : []),
        { divider: true },
        {
            label: 'Add note / effect...',
            onClick: () => setNoteEditor({ instanceId: card.instanceId }),
        },
        ...(Array.isArray(card.notes) && card.notes.length > 0 ? [{
            label: `Clear ${card.notes.length} note(s)`,
            onClick: () => socket.emit('clearCardNotes', { instanceId: card.instanceId }),
        }] : []),
    ];
    return items;
}
