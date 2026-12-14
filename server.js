const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const mongoose = require('mongoose');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'Public')));

// --- FALLBACKS IA ---
const FALLBACK_ROASTS = ["Franchement, il fallait le faire exprès ! 🤦‍♂️","Même mon grand-père aurait trouvé mieux ! 👴","C'était pas ça du tout, mais on apprécie l'effort ! 😂","Tu as confondu avec une autre chanson là, non ? 🤔","Aïe... ça pique un peu les oreilles ! 🙉","Le vrai titre était plus simple que ça... 😅","On dirait que tu as tapé au hasard ! 🎲"];
const FALLBACK_HINTS = ["C'est un tube incontournable ! 🤫","Le nom de l'artiste commence par une lettre ! 🔤","Cette chanson passait en boucle à la radio ! 📻","Le clip est très célèbre sur YouTube ! 📺","C'est un classique de la catégorie ! 🎸"];

async function callGemini(prompt) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }), signal: controller.signal
        });
        clearTimeout(timeoutId);
        const data = await response.json();
        if (data.candidates && data.candidates.length > 0) return data.candidates[0].content.parts[0].text.trim();
        return null;
    } catch (e) { return null; }
}
async function generateRoast(guess, t, a) {
    const p = `L'utilisateur a répondu "${guess}" à la chanson "${t}" de "${a}". Fais un roast drôle, taquin, très court (max 15 mots) en français.`;
    return await callGemini(p) || FALLBACK_ROASTS[Math.floor(Math.random() * FALLBACK_ROASTS.length)];
}
async function generateHint(t, a) {
    const p = `Donne un indice sur "${t}" de "${a}". Court (max 20 mots), amusant, sans donner le titre exact ni l'artiste.`;
    return await callGemini(p) || FALLBACK_HINTS[Math.floor(Math.random() * FALLBACK_HINTS.length)];
}

// --- MONGO ---
mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 30000, connectTimeoutMS: 30000 })
.then(() => console.log("✅ WhatheSong connecté à MongoDB"))
.catch(err => console.error("❌ MongoDB:", err));

// --- SCHÉMAS ---
const SongSchema = new mongoose.Schema({ title: String, artist: String, category: [String], youtubeId: String, startAt: { type: Number, default: 15 } });
const Song = mongoose.model('Song', SongSchema);

const CategorySchema = new mongoose.Schema({ name: String });
const Category = mongoose.model('Category', CategorySchema);

const AdminSchema = new mongoose.Schema({ username: { type: String, unique: true }, password: String, role: { type: String, default: 'admin' } });
const Admin = mongoose.model('Admin', AdminSchema);

const SessionSchema = new mongoose.Schema({ token: String, username: String, role: String, createdAt: { type: Date, default: Date.now, expires: '30d' } });
const Session = mongoose.model('Session', SessionSchema);

const LogSchema = new mongoose.Schema({ username: String, ip: String, country: String, date: { type: Date, default: Date.now } });
const Log = mongoose.model('Log', LogSchema);

const HistorySchema = new mongoose.Schema({ date: { type: Date, default: Date.now }, category: String, winner: String, scores: Array });
const History = mongoose.model('History', HistorySchema);

const AuditLogSchema = new mongoose.Schema({ username: String, action: String, details: String, date: { type: Date, default: Date.now } });
const AuditLog = mongoose.model('AuditLog', AuditLogSchema);

const SongStatSchema = new mongoose.Schema({ songId: { type: String, unique: true }, title: String, artist: String, timesPlayed: { type: Number, default: 0 }, timesSolved: { type: Number, default: 0 } });
const SongStat = mongoose.model('SongStat', SongStatSchema);

const SettingsSchema = new mongoose.Schema({ key: { type: String, unique: true }, value: mongoose.Schema.Types.Mixed });
const Settings = mongoose.model('Settings', SettingsSchema);

async function initDB() {
    if (await Admin.countDocuments() === 0) await Admin.create({ username: "root", password: bcrypt.hashSync("root123", 10), role: "root" });
    if (await Category.countDocuments() === 0) await Category.create({ name: "Général" });
    if (await Song.countDocuments() === 0) await Song.insertMany([{ title: 'Take On Me', artist: 'a-ha', category: ['Général'], youtubeId: 'djV11Xbc914', startAt: 15 }]);
}
mongoose.connection.once('open', initDB);

const rooms = new Map();

async function getMaintenance() {
    const s = await Settings.findOne({ key: 'maintenance' });
    return s ? !!s.value : false;
}
async function setMaintenance(val) {
    await Settings.findOneAndUpdate({ key: 'maintenance' }, { value: val }, { upsert: true });
}

async function audit(username, action, details = '') {
    try { await AuditLog.create({ username, action, details }); } catch (e) {}
}

// --- MIDDLEWARES ---
async function authenticate(req, res, next) {
    const token = req.headers['authorization'];
    if (!token) return res.status(401).json({ error: 'Non autorisé.' });
    const session = await Session.findOne({ token });
    if (!session) return res.status(401).json({ error: 'Session expirée.' });
    req.user = session; next();
}
function isRoot(req, res, next) { if (req.user.role !== 'root') return res.status(403).json({ error: 'Accès réservé au Root.' }); next(); }

// --- ROUTES AUTH ---
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    const user = await Admin.findOne({ username });
    if (!user || !bcrypt.compareSync(password, user.password)) return res.status(401).json({ error: 'Identifiants incorrects.' });
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (ip && ip.includes(',')) ip = ip.split(',')[0].trim();
    let country = 'Inconnu';
    try { if (ip && ip !== '::1' && ip !== '127.0.0.1') { const r = await fetch(`https://ipapi.co/${ip}/json/`); const d = await r.json(); country = d.country_name || 'Inconnu'; } } catch (e) {}
    await Log.create({ username: user.username, ip, country });
    const token = crypto.randomBytes(16).toString('hex');
    await Session.create({ token, username: user.username, role: user.role });
    await audit(user.username, 'LOGIN', `IP: ${ip} (${country})`);
    res.json({ token, role: user.role, username: user.username });
});

app.post('/api/admin/change-my-password', authenticate, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword || newPassword.length < 4) return res.status(400).json({ error: 'Mot de passe actuel requis + nouveau (min 4 caractères).' });
    const user = await Admin.findOne({ username: req.user.username });
    if (!user || !bcrypt.compareSync(currentPassword, user.password)) return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
    user.password = bcrypt.hashSync(newPassword, 10);
    await user.save();
    await audit(req.user.username, 'CHANGE_MY_PASSWORD', '');
    res.json({ success: true, message: 'Mot de passe mis à jour !' });
});

// --- ROUTES STATS / SANTÉ ---
app.post('/api/admin/stats', authenticate, async (req, res) => {
    try {
        const songs = await Song.find({}, 'category title artist youtubeId');
        const categories = await Category.find({}, 'name');
        const adminsCount = await Admin.countDocuments();
        const historyCount = await History.countDocuments();
        const logsCount = await Log.countDocuments();
        const auditCount = await AuditLog.countDocuments();

        const totalSongs = songs.length;
        const songsWithCat = songs.filter(s => Array.isArray(s.category) && s.category.length > 0).length;

        const catCounts = {};
        categories.forEach(c => catCounts[c.name] = 0);
        songs.forEach(s => { if (Array.isArray(s.category)) s.category.forEach(cat => { catCounts[cat] = (catCounts[cat] || 0) + 1; }); });

        const activeCategories = Object.values(catCounts).filter(v => v > 0).length;
        let totalPlayers = 0; rooms.forEach(r => totalPlayers += r.players.size);

        // Alertes santé
        const maintenance = await getMaintenance();
        const alerts = [];
        if (!process.env.GEMINI_API_KEY) alerts.push({ level: 'warn', msg: 'Clé GEMINI_API_KEY absente (IA désactivée)' });
        if (mongoose.connection.readyState !== 1) alerts.push({ level: 'error', msg: 'MongoDB déconnecté' });
        const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
        if (memMB > 400) alerts.push({ level: 'warn', msg: `RAM élevée (${memMB} MB)` });
        if (totalSongs > 0 && songsWithCat < totalSongs) alerts.push({ level: 'warn', msg: `${totalSongs - songsWithCat} musique(s) sans thème` });
        if (maintenance) alerts.push({ level: 'info', msg: 'Mode maintenance ACTIF' });

        res.json({
            rooms: rooms.size, totalPlayers, totalSongs, songsWithCat, songsWithoutCat: totalSongs - songsWithCat,
            totalCategories: categories.length, activeCategories, emptyCategories: categories.length - activeCategories,
            adminsCount, historyCount, logsCount, auditCount, catCounts,
            uptime: Math.floor(process.uptime()), memoryMB: memMB,
            geminiKeyPresent: !!process.env.GEMINI_API_KEY,
            maintenance, alerts
        });
    } catch (e) { res.status(500).json({ error: 'Erreur stats' }); }
});

app.post('/api/admin/live-rooms', authenticate, async (req, res) => {
    const list = [];
    rooms.forEach((room, id) => {
        list.push({
            id, players: room.players.size,
            categories: room.categories.join(' + '), mode: room.mode,
            played: room.playedCount, max: room.maxSongs === 9999 ? '∞' : room.maxSongs,
            hasSong: !!room.currentSong
        });
    });
    res.json(list);
});

app.post('/api/admin/close-room', authenticate, async (req, res) => {
    const { roomId } = req.body;
    if (!rooms.has(roomId)) return res.status(404).json({ error: 'Salle introuvable' });
    io.to(roomId).emit('gameOver', { message: '🛑 Salle fermée par un administrateur.', players: getPlayersList(roomId) });
    rooms.delete(roomId);
    await audit(req.user.username, 'CLOSE_ROOM', roomId);
    res.json({ success: true });
});

// --- ROUTES CATÉGORIES ---
app.get('/api/categories', async (req, res) => res.json(await Category.find()));
app.post('/api/admin/add-category', authenticate, async (req, res) => {
    if (!req.body.name) return res.status(400);
    await Category.create({ name: req.body.name });
    await audit(req.user.username, 'ADD_CATEGORY', req.body.name);
    res.json({ success: true });
});
app.post('/api/admin/rename-category', authenticate, async (req, res) => {
    const { oldName, newName } = req.body;
    await Category.findOneAndUpdate({ name: oldName }, { name: newName });
    await Song.updateMany({ category: oldName }, { $set: { "category.$[elem]": newName } }, { arrayFilters: [{ "elem": oldName }] });
    await audit(req.user.username, 'RENAME_CATEGORY', `${oldName} → ${newName}`);
    res.json({ success: true });
});
app.post('/api/admin/delete-category', authenticate, async (req, res) => {
    const { name } = req.body;
    await Category.findOneAndDelete({ name });
    await Song.updateMany({ category: name }, { $pull: { category: name } });
    await audit(req.user.username, 'DELETE_CATEGORY', name);
    res.json({ success: true });
});

// --- ROUTES MUSIQUES ---
app.post('/api/admin/add-song', authenticate, async (req, res) => {
    const { title, artist, youtubeUrl, category, startAt } = req.body;
    const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match) return res.status(400).json({ error: 'Lien invalide' });
    const existing = await Song.findOne({ title: { $regex: new RegExp(`^${title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${artist.trim()}$`, 'i') } });
    if (existing) return res.status(400).json({ error: 'Cette musique existe déjà !' });
    await Song.create({ title, artist, category, youtubeId: match[2], startAt: parseInt(startAt) || 15 });
    await audit(req.user.username, 'ADD_SONG', `${title} - ${artist}`);
    res.json({ success: true, message: 'Chanson ajoutée !' });
});
app.post('/api/admin/edit-song', authenticate, async (req, res) => {
    const { songId, title, artist, youtubeUrl, category, startAt } = req.body;
    const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match) return res.status(400).json({ error: 'Lien invalide' });
    const existing = await Song.findOne({ _id: { $ne: songId }, title: { $regex: new RegExp(`^${title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${artist.trim()}$`, 'i') } });
    if (existing) return res.status(400).json({ error: 'Une autre musique avec ce titre existe déjà !' });
    await Song.findByIdAndUpdate(songId, { title, artist, category, youtubeId: match[2], startAt: parseInt(startAt) || 15 });
    await audit(req.user.username, 'EDIT_SONG', `${title} - ${artist}`);
    res.json({ success: true, message: 'Chanson modifiée !' });
});
app.post('/api/admin/list-songs', authenticate, async (req, res) => res.json(await Song.find()));
app.post('/api/admin/delete-song', authenticate, async (req, res) => {
    const song = await Song.findById(req.body.songId);
    if (song) await audit(req.user.username, 'DELETE_SONG', `${song.title} - ${song.artist}`);
    await Song.findByIdAndDelete(req.body.songId);
    res.json({ success: true });
});

// Batch delete
app.post('/api/admin/delete-songs-batch', authenticate, async (req, res) => {
    const { songIds } = req.body;
    if (!Array.isArray(songIds) || songIds.length === 0) return res.status(400).json({ error: 'Aucune sélection' });
    await Song.deleteMany({ _id: { $in: songIds } });
    await audit(req.user.username, 'BATCH_DELETE_SONGS', `${songIds.length} musiques`);
    res.json({ success: true, deleted: songIds.length });
});

// Batch add category
app.post('/api/admin/add-category-batch', authenticate, async (req, res) => {
    const { songIds, category } = req.body;
    if (!Array.isArray(songIds) || !category) return res.status(400).json({ error: 'Données manquantes' });
    await Song.updateMany({ _id: { $in: songIds } }, { $addToSet: { category } });
    await audit(req.user.username, 'BATCH_ADD_CATEGORY', `${songIds.length} musiques → ${category}`);
    res.json({ success: true, updated: songIds.length });
});

// --- AUTO-FILL YOUTUBE ---
app.post('/api/admin/youtube-info', authenticate, async (req, res) => {
    const { url } = req.body;
    const match = url.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match || match[2].length !== 11) return res.status(400).json({ error: 'Lien YouTube invalide' });
    const videoId = match[2];
    try {
        const oembedRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
        if (!oembedRes.ok) return res.status(400).json({ error: 'Vidéo YouTube introuvable ou non intégrable' });
        const oembed = await oembedRes.json();
        // Nettoyage via Gemini
        const cleaned = await callGemini(`Extrait le nom exact de la chanson et de l'artiste depuis ce titre YouTube : "${oembed.title}" par "${oembed.author_name}". Réponds STRICTEMENT au format JSON : {"title":"...","artist":"..."}, sans aucun autre texte.`);
        let title = oembed.title, artist = oembed.author_name;
        if (cleaned) {
            try {
                const parsed = JSON.parse(cleaned.replace(/```json|```/g, '').trim());
                if (parsed.title) title = parsed.title;
                if (parsed.artist) artist = parsed.artist;
            } catch (e) {}
        }
        res.json({ title, artist, thumbnail: `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` });
    } catch (e) { res.status(500).json({ error: 'Erreur lors de l\'appel YouTube' }); }
});

// --- VÉRIFICATION DES LIENS ---
app.post('/api/admin/verify-links', authenticate, async (req, res) => {
    const { songIds } = req.body;
    let songs;
    if (Array.isArray(songIds) && songIds.length > 0) {
        songs = await Song.find({ _id: { $in: songIds } });
    } else {
        songs = await Song.find();
    }
    const report = [];
    // 5 en parallèle max
    const chunkSize = 5;
    for (let i = 0; i < songs.length; i += chunkSize) {
        const chunk = songs.slice(i, i + chunkSize);
        const results = await Promise.all(chunk.map(async s => {
            try {
                const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${s.youtubeId}&format=json`);
                return { id: s._id, title: s.title, artist: s.artist, ok: r.ok };
            } catch (e) { return { id: s._id, title: s.title, artist: s.artist, ok: false }; }
        }));
        report.push(...results);
    }
    res.json(report);
});

// --- IMPORT / EXPORT ---
app.post('/api/admin/export-data', authenticate, async (req, res) => {
    const songs = await Song.find({}, 'title artist category youtubeId startAt');
    const categories = await Category.find({}, 'name');
    res.json({
        exportedAt: new Date().toISOString(),
        categories: categories.map(c => c.name),
        songs: songs.map(s => ({ title: s.title, artist: s.artist, category: s.category, youtubeId: s.youtubeId, startAt: s.startAt }))
    });
});

app.post('/api/admin/import-data', authenticate, async (req, res) => {
    const { songs, categories } = req.body;
    if (!Array.isArray(songs)) return res.status(400).json({ error: 'Format invalide (songs requis)' });
    let addedSongs = 0, skippedSongs = 0, addedCats = 0;
    
    if (Array.isArray(categories)) {
        for (const catName of categories) {
            const exists = await Category.findOne({ name: catName });
            if (!exists) { await Category.create({ name: catName }); addedCats++; }
        }
    }
    for (const s of songs) {
        if (!s.title || !s.artist || !s.youtubeId) { skippedSongs++; continue; }
        const existing = await Song.findOne({ title: { $regex: new RegExp(`^${s.title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${s.artist.trim()}$`, 'i') } });
        if (existing) { skippedSongs++; continue; }
        const cats = Array.isArray(s.category) ? s.category : (s.category ? [s.category] : ['Général']);
        // Créer les catégories manquantes
        for (const c of cats) {
            const exists = await Category.findOne({ name: c });
            if (!exists) { await Category.create({ name: c }); addedCats++; }
        }
        await Song.create({ title: s.title, artist: s.artist, category: cats, youtubeId: s.youtubeId, startAt: s.startAt || 15 });
        addedSongs++;
    }
    await audit(req.user.username, 'IMPORT_DATA', `${addedSongs} musiques, ${addedCats} catégories`);
    res.json({ success: true, addedSongs, skippedSongs, addedCats });
});

// --- STATS DE JEU (Top musiques) ---
app.post('/api/admin/song-stats', authenticate, async (req, res) => {
    const stats = await SongStat.find().sort({ timesPlayed: -1 }).limit(50);
    res.json(stats);
});

// --- AUDIT LOG ---
app.post('/api/admin/audit', authenticate, isRoot, async (req, res) => {
    res.json(await AuditLog.find().sort({ date: -1 }).limit(100));
});

// --- PURGE ---
app.post('/api/admin/purge', authenticate, isRoot, async (req, res) => {
    const { target, days } = req.body;
    const d = parseInt(days) || 30;
    const cutoff = new Date(Date.now() - d * 24 * 60 * 60 * 1000);
    let deleted = 0;
    if (target === 'logs') { const r = await Log.deleteMany({ date: { $lt: cutoff } }); deleted = r.deletedCount; }
    else if (target === 'history') { const r = await History.deleteMany({ date: { $lt: cutoff } }); deleted = r.deletedCount; }
    else if (target === 'audit') { const r = await AuditLog.deleteMany({ date: { $lt: cutoff } }); deleted = r.deletedCount; }
    else return res.status(400).json({ error: 'Cible invalide' });
    await audit(req.user.username, 'PURGE', `${target} > ${d}j (${deleted} lignes)`);
    res.json({ success: true, deleted });
});

// --- MAINTENANCE ---
app.post('/api/admin/maintenance', authenticate, isRoot, async (req, res) => {
    const { enabled } = req.body;
    await setMaintenance(!!enabled);
    await audit(req.user.username, 'MAINTENANCE', enabled ? 'ON' : 'OFF');
    res.json({ success: true, maintenance: !!enabled });
});

// --- ADMINS ---
app.post('/api/admin/create-user', authenticate, isRoot, async (req, res) => {
    if (await Admin.findOne({ username: req.body.newUsername })) return res.status(400).json({ error: 'Existe déjà.' });
    await Admin.create({ username: req.body.newUsername, password: bcrypt.hashSync(req.body.newPassword, 10), role: "admin" });
    await audit(req.user.username, 'CREATE_ADMIN', req.body.newUsername);
    res.json({ success: true, message: `Admin créé !` });
});
app.post('/api/admin/list-admins', authenticate, isRoot, async (req, res) => res.json(await Admin.find({}, 'username role')));
app.post('/api/admin/update-password', authenticate, isRoot, async (req, res) => {
    const t = await Admin.findOne({ username: req.body.targetUsername });
    if (!t) return res.status(404).json({ error: 'Introuvable' });
    t.password = bcrypt.hashSync(req.body.newPassword, 10);
    await t.save();
    await audit(req.user.username, 'UPDATE_PASSWORD', req.body.targetUsername);
    res.json({ success: true });
});
app.post('/api/admin/delete-admin', authenticate, isRoot, async (req, res) => {
    if (req.body.targetUsername === 'root') return res.status(400).json({ error: 'Impossible de supprimer Root.' });
    await Admin.findOneAndDelete({ username: req.body.targetUsername });
    await audit(req.user.username, 'DELETE_ADMIN', req.body.targetUsername);
    res.json({ success: true });
});

// --- LOGS / HISTORIQUE ---
app.post('/api/admin/logs', authenticate, isRoot, async (req, res) => res.json(await Log.find().sort({ date: -1 }).limit(50)));
app.post('/api/admin/history', authenticate, isRoot, async (req, res) => res.json(await History.find().sort({ date: -1 }).limit(50)));

// --- JEU ---
io.on('connection', (socket) => {
  socket.on('createRoom', async ({ playerName, avatar, categories, duration, mode, maxSongs }) => {
    if (await getMaintenance()) return socket.emit('errorMsg', '🛠️ Maintenance en cours. Réessaie dans quelques instants.');
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const songLimit = (maxSongs && maxSongs > 0) ? maxSongs : 9999;
    rooms.set(roomId, { players: new Map(), currentSong: null, usedSongIds: new Set(), categories: categories || ['Général'], duration: duration || 20, mode: mode || 'normal', maxSongs: songLimit, playedCount: 0, playerProgress: {}, readyPlayers: new Set(), solvedCounted: false });
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, avatar, score: 0 });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId), categories: room.categories, mode: room.mode, maxSongs: room.maxSongs });
  });

  socket.on('joinRoom', async ({ roomId, playerName, avatar }) => {
    if (await getMaintenance()) return socket.emit('errorMsg', '🛠️ Maintenance en cours.');
    if (!rooms.has(roomId)) return socket.emit('errorMsg', 'Salle introuvable.');
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, avatar, score: 0 });
    socket.join(roomId);
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId), categories: room.categories, mode: room.mode, maxSongs: room.maxSongs });
  });

  socket.on('sendMessage', ({ roomId, message }) => {
    const room = rooms.get(roomId); if (!room) return;
    const player = room.players.get(socket.id);
    io.to(roomId).emit('newMessage', { name: player.name, avatar: player.avatar, message });
  });

  socket.on('startNewSong', async (roomId) => {
    const room = rooms.get(roomId); if (!room) return;
    if (room.playedCount >= room.maxSongs) {
        const finalScores = getPlayersList(roomId);
        await History.create({ category: room.categories.join(' + '), winner: finalScores[0]?.name || 'Personne', scores: finalScores });
        return io.to(roomId).emit('gameOver', { message: `Partie terminée ! Vous avez joué les ${room.maxSongs} musiques.`, players: finalScores });
    }
    const allSongs = await Song.find({ category: { $in: room.categories } });
    const availableSongs = allSongs.filter(s => !room.usedSongIds.has(s._id.toString()));
    if (availableSongs.length === 0) {
        const finalScores = getPlayersList(roomId);
        await History.create({ category: room.categories.join(' + '), winner: finalScores[0]?.name || 'Personne', scores: finalScores });
        return io.to(roomId).emit('gameOver', { message: `Plus de chansons disponibles dans ces thèmes !`, players: finalScores });
    }
    const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
    room.usedSongIds.add(song._id.toString());
    room.currentSong = song;
    room.playerProgress = {};
    room.readyPlayers.clear();
    room.songStartTime = Date.now();
    room.playedCount++;
    room.solvedCounted = false;
    // Enregistrer stat de jeu
    await SongStat.findOneAndUpdate({ songId: song._id.toString() }, { $inc: { timesPlayed: 1 }, $setOnInsert: { title: song.title, artist: song.artist } }, { upsert: true });
    io.to(roomId).emit('newSong', { youtubeId: song.youtubeId, startAt: song.startAt, duration: room.duration, currentCount: room.playedCount, maxSongs: room.maxSongs });
  });

  socket.on('submitAnswer', async ({ roomId, titleGuess, artistGuess, isDouble }) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    const player = room.players.get(socket.id); if (!player) return;
    let progress = room.playerProgress[socket.id] || { title: false, artist: false, total: 0, eliminated: false };
    if (progress.total >= 30 || progress.eliminated) return;
    const actualTitle = room.currentSong.title.toLowerCase().trim();
    const actualArtist = room.currentSong.artist.toLowerCase().split(' ft.')[0].split(' feat.')[0].trim();
    const gTitle = titleGuess ? titleGuess.toLowerCase().trim() : "";
    const gArtist = artistGuess ? artistGuess.toLowerCase().trim() : "";
    const titleIsCorrect = gTitle.length > 1 && (gTitle === actualTitle || actualTitle.includes(gTitle));
    const artistIsCorrect = gArtist.length > 1 && (gArtist === actualArtist || actualArtist.includes(gArtist));
    let pointsGagnes = 0;
    if (room.mode === 'double') {
        if (titleIsCorrect && artistIsCorrect && !progress.title && !progress.artist) { pointsGagnes = 40; progress.title = true; progress.artist = true; }
        else if (gTitle || gArtist) { pointsGagnes = -10; }
    } else {
        if (titleIsCorrect && !progress.title) { progress.title = true; pointsGagnes += 10; }
        if (artistIsCorrect && !progress.artist) { progress.artist = true; pointsGagnes += 10; }
        if (progress.title && progress.artist && progress.total < 30 && pointsGagnes > 0) { pointsGagnes += 10; }
    }
    if (room.mode === 'subite' && pointsGagnes === 0 && (gTitle || gArtist)) { progress.eliminated = true; }
    let speedBonus = 0;
    if (pointsGagnes > 0 && room.songStartTime) {
        const timeElapsed = (Date.now() - room.songStartTime) / 1000;
        if (timeElapsed <= 5) speedBonus = 5;
        else if (timeElapsed <= 10) speedBonus = 3;
        else if (timeElapsed <= 15) speedBonus = 1;
        pointsGagnes += speedBonus;
    }
    if (pointsGagnes !== 0) { player.score += pointsGagnes; progress.total += pointsGagnes; room.playerProgress[socket.id] = progress; io.to(roomId).emit('playerListUpdated', getPlayersList(roomId)); }
    // Stat : au moins un joueur a atteint 30 pts
    if (progress.total >= 30 && !room.solvedCounted && room.currentSong) {
        room.solvedCounted = true;
        await SongStat.findOneAndUpdate({ songId: room.currentSong._id.toString() }, { $inc: { timesSolved: 1 } }, { upsert: true });
    }
    socket.emit('answerResult', { pointsGagnes, titleFound: progress.title, artistFound: progress.artist, total: progress.total, eliminated: progress.eliminated, speedBonus });
    if (pointsGagnes === 0 && (gTitle || gArtist)) {
        const wrongGuess = gTitle || gArtist;
        generateRoast(wrongGuess, room.currentSong.title, room.currentSong.artist).then(roast => { io.to(roomId).emit('aiRoast', { player: player.name, roast }); });
    }
  });

  socket.on('askHint', async (roomId) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return socket.emit('hintReceived', { hint: "Erreur : Aucune musique." });
    const player = room.players.get(socket.id);
    let progress = room.playerProgress[socket.id] || { total: 0 };
    if (progress.usedHint) return socket.emit('hintReceived', { hint: "Tu as déjà utilisé ton indice !" });
    player.score = Math.max(0, player.score - 5); progress.usedHint = true; room.playerProgress[socket.id] = progress;
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('hintLoading');
    const hint = await generateHint(room.currentSong.title, room.currentSong.artist);
    socket.emit('hintReceived', { hint });
  });

  socket.on('playerReady', (roomId) => {
    const room = rooms.get(roomId); if (!room) return;
    room.readyPlayers.add(socket.id);
    io.to(roomId).emit('readyCount', room.readyPlayers.size);
    if (room.readyPlayers.size === room.players.size) { io.to(roomId).emit('allReady'); room.readyPlayers.clear(); }
  });

  socket.on('revealAnswer', (roomId) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    io.to(roomId).emit('songRevealed', { song: room.currentSong, players: getPlayersList(roomId) });
    room.currentSong = null;
  });

  socket.on('disconnect', () => {
    for (const [roomId, room] of rooms.entries()) {
      if (room.players.has(socket.id)) {
        room.players.delete(socket.id);
        if (room.players.size === 0) rooms.delete(roomId);
        else io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
        break;
      }
    }
  });
});

function getPlayersList(roomId) {
  const room = rooms.get(roomId);
  if (!room) return [];
  return Array.from(room.players.values()).map(p => ({ name: p.name, score: p.score, avatar: p.avatar }));
}

const PORT = process.env.PORT || 3000;
mongoose.connection.on('connected', () => {
    server.listen(PORT, '0.0.0.0', () => console.log(`WhatheSong en écoute sur le port ${PORT}`));
});
