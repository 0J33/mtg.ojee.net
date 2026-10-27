import React, { useRef, useState, forwardRef, useImperativeHandle } from 'react';

// Your hand, always readable at the bottom of the screen. Cards fan and lift
// on hover; drag one up onto the table and the 3d view takes it from there.
// Double-click plays it to the battlefield in a free spot.

const BACK = 'https://backs.scryfall.io/normal/0/a/0aeebaf5-8c7d-4636-9e82-8c27447861f7.jpg';

function handImage(card) {
    if (card.faceDown) return BACK;
    const url = (card.flipped && card.backImageUri) ? (card.backSkinUrl || card.backImageUri) : (card.skinUrl || card.imageUri || card.customImageUrl);
    return url ? url.replace('/small/', '/normal/') : null;
}

const HandDock = forwardRef(function HandDock({ cards, compact, onDragOut, onMenu, onPlay, onHover, onOpen, dropActive, needsLand }, ref) {
    const el = useRef(null);
    const press = useRef(null);
    const [lifted, setLifted] = useState(null);
    const [dragId, setDragId] = useState(null);

    useImperativeHandle(ref, () => ({
        contains(x, y) {
            const r = el.current?.getBoundingClientRect();
            return !!r && x >= r.left && x <= r.right && y >= r.top - 8 && y <= r.bottom;
        },
        endDrag() { setDragId(null); },
    }));

    const n = cards.length;
    const cardW = compact ? 66 : 112;
    // Overlap more as the hand grows so it never outgrows the screen.
    const maxW = Math.min(window.innerWidth * (compact ? 0.98 : 0.62), 1100);
    const step = n > 1 ? Math.min(cardW * 0.78, (maxW - cardW) / (n - 1)) : 0;
    const width = n ? cardW + step * (n - 1) : 0;

    const down = (e, card) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        press.current = { id: card.instanceId, card, x: e.clientX, y: e.clientY, t: performance.now(), type: e.pointerType };
        const move = (ev) => {
            const p = press.current;
            if (!p) return;
            const dy = p.y - ev.clientY, dx = ev.clientX - p.x;
            // Up and away = take it to the table. Touch needs a clearer pull
            // so a sideways scroll of the hand doesn't grab a card.
            const need = p.type === 'touch' ? 22 : 6;
            if (Math.hypot(dx, dy) > need && (p.type !== 'touch' || dy > Math.abs(dx) * 0.7)) {
                cleanup();
                setDragId(p.id);
                onDragOut(p.card, ev);
            }
        };
        const up = (ev) => {
            const p = press.current;
            cleanup();
            if (!p) return;
            if (p.type === 'touch' && performance.now() - p.t < 450) onMenu(p.card, ev.clientX, ev.clientY);
        };
        const cleanup = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            press.current = null;
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    };

    if (!n) {
        return (
            <div ref={el} className={`tt-hand empty ${dropActive ? 'drop' : ''} ${compact ? 'compact' : ''}`}>
                <span>{dropActive ? 'Drop to put in hand' : 'Your hand is empty'}</span>
            </div>
        );
    }

    return (
        <div ref={el} className={`tt-hand ${dropActive ? 'drop' : ''} ${compact ? 'compact' : ''}`} style={{ width: width + 24 }}
            onMouseLeave={() => { setLifted(null); onHover(null); }}>
            <div className="tt-hand-count">{n}</div>
            {cards.map((card, i) => {
                const mid = (n - 1) / 2;
                const k = i - mid;
                const rot = compact ? 0 : Math.max(-14, Math.min(14, k * (24 / Math.max(n, 6))));
                const drop = compact ? 0 : Math.abs(k) * Math.abs(k) * (14 / Math.max(n * n / 4, 9));
                const isLift = lifted === card.instanceId;
                const src = handImage(card);
                const isLand = /land/i.test(card.typeLine || '');
                return (
                    <div
                        key={card.instanceId}
                        className={`tt-hand-card ${isLift ? 'lift' : ''} ${dragId === card.instanceId ? 'away' : ''} ${needsLand && isLand ? 'nudge' : ''}`}
                        style={{
                            left: 12 + i * step,
                            width: cardW,
                            zIndex: isLift ? 200 : i,
                            transform: `translateY(${drop}px) rotate(${rot}deg)`,
                        }}
                        onPointerDown={(e) => down(e, card)}
                        onMouseEnter={(e) => { setLifted(card.instanceId); onHover(card, e.currentTarget.getBoundingClientRect()); }}
                        onDoubleClick={() => onPlay(card)}
                        onContextMenu={(e) => { e.preventDefault(); onMenu(card, e.clientX, e.clientY); }}
                        onClick={(e) => { if (e.detail === 1 && e.altKey) onOpen(card); }}
                        title=""
                    >
                        {src ? <img src={src} alt={card.name || 'card'} draggable={false} /> : <div className="tt-hand-gen"><b>{card.name}</b><span>{card.typeLine}</span></div>}
                        {card.faceDown && <span className="tt-hand-fd">face-down</span>}
                    </div>
                );
            })}
        </div>
    );
});

export default HandDock;
