import React, { useEffect, useState } from 'react';
import Icon from '../components/Icons';
import socket from '../socket';
import { useVerticalDragPos, use2DDragPos } from '../utils';

// The drawing controls of the 2d board (DrawingCanvas), for the 3d table:
// the same pen tab on the left edge, the same toolbar, colours, brush size
// and saved settings — the strokes just land on the felt instead of a
// screen overlay. Reports the active pen to the table view.

const COLORS = [
    '#ff0000', '#ff4488', '#ff8800', '#ffcc00', '#ffff00',
    '#88ff00', '#00ff00', '#00ffaa', '#00ffff', '#0088ff',
    '#0044ff', '#8800ff', '#ff00ff', '#ffffff', '#888888', '#000000',
];
// Brush slider 1–12 (the 2d board's pixel radius) → stroke width on the felt, cm.
const brushCm = (size) => 0.15 + size * 0.22;

export default function DrawTools({ enabled, onToggle, hidden, onToggleHidden, onPen }) {
    const toggleDrag = useVerticalDragPos('mtg_drawing_toggle_top');
    const toolbarDrag = use2DDragPos('mtg_drawing_toolbar_pos');
    const [color, setColor] = useState(() => {
        try { return localStorage.getItem('mtg_penColor') || '#ff0000'; } catch (_) { return '#ff0000'; }
    });
    const [brushSize, setBrushSize] = useState(() => {
        try {
            const v = parseInt(localStorage.getItem('mtg_penBrushSize'), 10);
            return Number.isFinite(v) && v >= 1 && v <= 12 ? v : 3;
        } catch (_) { return 3; }
    });
    const [tool, setTool] = useState('pen');

    useEffect(() => { try { localStorage.setItem('mtg_penColor', color); } catch (_) {} }, [color]);
    useEffect(() => { try { localStorage.setItem('mtg_penBrushSize', String(brushSize)); } catch (_) {} }, [brushSize]);
    useEffect(() => {
        onPen(enabled ? { mode: tool === 'eraser' ? 'erase' : 'pen', color, size: brushCm(brushSize) } : null);
    }, [enabled, tool, color, brushSize, onPen]);

    return (
        <>
            {enabled && (
                <div className="drawing-toolbar tt-drawing-toolbar" data-drag-root style={toolbarDrag.style}>
                    <span className="drawing-toolbar-grip" title="Drag to move" {...toolbarDrag.handlers}>
                        <Icon name="grip" size={10} />
                    </span>
                    <div className="tool-picker">
                        <button className={`tool-btn ${tool === 'pen' ? 'active' : ''}`} onClick={() => setTool('pen')} title="Pen" type="button">
                            <Icon name="pen" size={16} />
                        </button>
                        <button className={`tool-btn ${tool === 'eraser' ? 'active' : ''}`} onClick={() => setTool('eraser')} title="Eraser" type="button">
                            <Icon name="eraser" size={16} />
                        </button>
                    </div>
                    <div className="color-picker">
                        {COLORS.map(c => (
                            <button key={c} className={`color-swatch ${color === c ? 'active' : ''}`} style={{ background: c }}
                                onClick={() => { setColor(c); setTool('pen'); }} disabled={tool === 'eraser'} />
                        ))}
                    </div>
                    <div className="brush-size">
                        <input type="range" min={1} max={12} value={brushSize} onChange={e => setBrushSize(parseInt(e.target.value, 10))} />
                    </div>
                    <button onClick={() => socket.emit('clearDrawings', { mine: true }, () => {})} className="small-btn">Clear Mine</button>
                    <button onClick={() => socket.emit('clearDrawings', { mine: false }, () => {})} className="small-btn">Clear All</button>
                    <button onClick={onToggleHidden} className="small-btn" title={hidden ? 'Show all drawings' : 'Hide all drawings (without erasing)'}>
                        {hidden ? 'Show' : 'Hide'}
                    </button>
                </div>
            )}
            <button
                className={`drawing-toggle ${enabled ? 'active' : ''}`}
                onClick={onToggle}
                title="Draw on the table — P (drag vertically to move)"
                style={toggleDrag.topStyle}
                {...toggleDrag.dragHandlers}
            >
                <Icon name="pen" size={20} />
            </button>
        </>
    );
}
