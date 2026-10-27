// Playmat images uploaded by players, for the 3d table. Stored on disk by
// content hash (same image twice = one file), served to anyone at the table.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
const DIR = process.env.MAT_UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'mats');
const MAX_BYTES = 6 * 1024 * 1024;
fs.mkdirSync(DIR, { recursive: true });

// Trust the bytes, not the declared type.
function sniff(buf) {
    if (buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
    if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'gif';
    return null;
}

router.post('/', requireAuth, express.raw({ type: () => true, limit: MAX_BYTES }), (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'No image received' });
    const ext = sniff(buf);
    if (!ext) return res.status(415).json({ error: 'That file isn\'t a JPEG, PNG, WebP or GIF image' });
    const name = `${crypto.createHash('sha1').update(buf).digest('hex')}.${ext}`;
    const file = path.join(DIR, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
    res.json({ url: `/api/mats/${name}` });
});

router.get('/:file', (req, res) => {
    const m = /^([a-f0-9]{40})\.(jpg|png|webp|gif)$/.exec(req.params.file);
    if (!m) return res.status(404).end();
    const file = path.join(DIR, req.params.file);
    if (!fs.existsSync(file)) return res.status(404).end();
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.sendFile(file);
});

// Too big: say so in words the dialog can show.
router.use((err, req, res, next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'That image is over 6 MB' });
    next(err);
});

module.exports = router;
