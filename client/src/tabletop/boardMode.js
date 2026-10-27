// Which board a device opens with. The 3d table needs webgl; phones start on
// the classic 2d board (made for small touch screens) and can switch.
export const BOARD_MODE_KEY = 'mtg_board_mode';

let webgl = null;
export function webglAvailable() {
    if (webgl !== null) return webgl;
    try {
        const c = document.createElement('canvas');
        webgl = !!(c.getContext('webgl2') || c.getContext('webgl'));
    } catch (_) {
        webgl = false;
    }
    return webgl;
}

export function defaultBoardMode() {
    if (!webglAvailable()) return '2d';
    try {
        const saved = localStorage.getItem(BOARD_MODE_KEY);
        if (saved === '2d' || saved === '3d') return saved;
    } catch (_) {}
    const coarse = window.matchMedia?.('(pointer: coarse)')?.matches;
    const small = Math.min(window.innerWidth, window.innerHeight) < 700;
    return coarse && small ? '2d' : '3d';
}
