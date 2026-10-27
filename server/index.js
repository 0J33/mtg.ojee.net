require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { authMiddleware } = require('./middleware/auth');
const registerSocketHandlers = require('./socket/handlers');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 5002;
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:3000';
// CLIENT_URL may list several origins, comma-separated (local dev + a demo link).
const ORIGINS = CLIENT_URL.split(',').map(s => s.trim()).filter(Boolean);
const corsOrigin = ORIGINS.length > 1 ? ORIGINS : ORIGINS[0];

const io = new Server(server, {
    cors: { origin: corsOrigin, credentials: true },
});

// Trust proxy (Cloudflare/nginx) for secure cookies
app.set('trust proxy', 1);

// Middleware
app.use(cors({ origin: corsOrigin, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
app.use(authMiddleware);

// MongoDB connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/mtg')
    .then(async () => {
        console.log('Connected to MongoDB');
        // Run one-shot migrations. They're idempotent (skip already-migrated
        // rows) so it's safe to call on every startup.
        try {
            const runCustomCardOriginMigration = require('./migrations/customCardOrigin');
            await runCustomCardOriginMigration();
        } catch (err) {
            console.error('[migration] custom-card origin failed:', err);
        }
    })
    .catch(err => console.error('MongoDB connection error:', err));

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/decks', require('./routes/decks'));
app.use('/api/scryfall', require('./routes/scryfall'));
app.use('/api/import', require('./routes/import'));
app.use('/api/custom-cards', require('./routes/customCards'));
app.use('/api/draft', require('./routes/draft'));
app.use('/api/img', require('./routes/img'));
app.use('/api/mats', require('./routes/mats'));

// Health check
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

// How many public tables are open - all a signed-out visitor gets to know.
app.get('/api/rooms/open', (req, res) => res.json(require('./socket/lobby').openCounts()));

// SERVE_CLIENT=1 serves client/build from this process too, so the whole app
// (pages, API, socket) lives on one origin — what a demo tunnel needs. Prod
// keeps nginx serving the client.
if (process.env.SERVE_CLIENT) {
    const path = require('path');
    const build = path.join(__dirname, '..', 'client', 'build');
    app.use(express.static(build, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/|socket\.io\/).*/, (req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.sendFile(path.join(build, 'index.html'));
    });
}

// Socket.io
registerSocketHandlers(io);

server.listen(PORT, () => {
    console.log(`MTG server running on port ${PORT}`);
});
