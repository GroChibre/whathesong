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

// --- RATE LIMITER ---
const rateBuckets = new Map();
function rateLimit(key, max, windowMs) {
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now - b.start > windowMs) { b = { start: now, count: 0 }; rateBuckets.set(key, b); }
    b.count++;
    return b.count <= max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of rateBuckets.entries()) if (now - b.start > 120000) rateBuckets.delete(k); }, 60000);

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
// 🆕 deezerId ajouté
const SongSchema = new mongoose.Schema({ 
    title: String, 
    artist: String, 
    category: [String], 
    youtubeId: String, 
    deezerId: String,
    startAt: { type: Number, default: 15 }, 
    customCover: String 
});
const Song = mongoose.model('Song', SongSchema);
const CategorySchema = new mongoose.Schema({ name: String });
const Category = mongoose.model('Category', CategorySchema);
const AdminSchema = new mongoose.Schema({ username: { type: String, unique: true }, password: String, role: { type: String, default: 'admin' } });
const Admin = mongoose.model('Admin', AdminSchema);
const SessionSchema = new mongoose.Schema({ token: String, username: String, role: String, createdAt: { type: Date, default: Date.now, expires: '30d' } });
const Session = mongoose.model('Session', SessionSchema);
const LogSchema = new mongoose.Schema({ username: String, ip: String, country: String, city: String, lat: Number, lng: Number, date: { type: Date, default: Date.now } });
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
    try {
        if (await Admin.countDocuments() === 0) await Admin.create({ username: "root", password: bcrypt.hashSync("root123", 10), role: "root" });
        if (await Category.countDocuments() === 0) await Category.create({ name: "Général" });
        if (await Song.countDocuments() === 0) await Song.insertMany([{ title: 'Take On Me', artist: 'a-ha', category: ['Général'], youtubeId: 'djV11Xbc914', startAt: 15 }]);
    } catch (e) { console.error("initDB error:", e); }
}
mongoose.connection.once('open', () => { initDB(); });

const rooms = new Map();

async function getMaintenance() { const s = await Settings.findOne({ key: 'maintenance' }); return s ? !!s.value : false; }
async function setMaintenance(val) { await Settings.findOneAndUpdate({ key: 'maintenance' }, { value: val }, { upsert: true }); }
async function audit(username, action, details = '') { try { await AuditLog.create({ username, action, details }); } catch (e) {} }

async function authenticate(req, res, next) {
    const token = req.headers['authorization'];
    if (!token) return res.status(401).json({ error: 'Non autorisé.' });
    const session = await Session.findOne({ token });
    if (!session) return res.status(401).json({ error: 'Session expirée.' });
    req.user = session; next();
}
function isRoot(req, res, next) { if (req.user.role !== 'root') return res.status(403).json({ error: 'Accès réservé au Root.' }); next(); }

app.use('/api/admin/login', (req, res, next) => {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
    if (!rateLimit('login:' + ip, 10, 60000)) return res.status(429).json({ error: 'Trop de tentatives. Réessaie dans 1 minute.' });
    next();
});

// --- ROUTES AUTH ---
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    const user = await Admin.findOne({ username });
    if (!user || !bcrypt.compareSync(password, user.password)) return res.status(401).json({ error: 'Identifiants incorrects.' });
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (ip && ip.includes(',')) ip = ip.split(',')[0].trim();
    let country = 'Inconnu', city = '', lat = null, lng = null;
    try {
        if (ip && ip !== '::1' && ip !== '127.0.0.1') {
            const r = await fetch(`https://ipapi.co/${ip}/json/`);
            const d = await r.json();
            if (!d.error) { country = d.country_name || 'Inconnu'; city = d.city || ''; lat = typeof d.latitude === 'number' ? d.latitude : null; lng = typeof d.longitude === 'number' ? d.longitude : null; }
            else { const r2 = await fetch(`https://ipwho.is/${ip}`); const d2 = await r2.json(); if (d2.success) { country = d2.country || 'Inconnu'; city = d2.city || ''; lat = d2.latitude; lng = d2.longitude; } }
        }
    } catch (e) {}
    await Log.create({ username: user.username, ip, country, city, lat, lng });
    const token = crypto.randomBytes(16).toString('hex');
    await Session.create({ token, username: user.username, role: user.role });
    await audit(user.username, 'LOGIN', `IP: ${ip} (${country}${city ? ' - ' + city : ''})`);
    res.json({ token, role: user.role, username: user.username });
});

app.post('/api/admin/change-my-password', authenticate, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword || newPassword.length < 4) return res.status(400).json({ error: 'Mot de passe actuel requis + nouveau (min 4 caractères).' });
    const user = await Admin.findOne({ username: req.user.username });
    if (!user || !bcrypt.compareSync(currentPassword, user.password)) return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
    user.password = bcrypt.hashSync(newPassword, 10); await user.save();
    await audit(req.user.username, 'CHANGE_MY_PASSWORD', '');
    res.json({ success: true, message: 'Mot de passe mis à jour !' });
});

// --- STATS / SANTÉ ---
app.post('/api/admin/stats', authenticate, async (req, res) => {
    try {
        const songs = await Song.find({}, 'category title artist youtubeId deezerId');
        const categories = await Category.find({}, 'name');
        const adminsCount = await Admin.countDocuments();
        const historyCount = await History.countDocuments();
        const logsCount = await Log.countDocuments();
        const auditCount = await AuditLog.countDocuments();
        const totalSongs = songs.length;
        const songsWithCat = songs.filter(s => Array.isArray(s.category) && s.category.length > 0).length;
        const catCounts = {}; categories.forEach(c => catCounts[c.name] = 0);
        songs.forEach(s => { if (Array.isArray(s.category)) s.category.forEach(cat => { catCounts[cat] = (catCounts[cat] || 0) + 1; }); });
        const activeCategories = Object.values(catCounts).filter(v => v > 0).length;
        let totalPlayers = 0; rooms.forEach(r => totalPlayers += r.players.size);
        const maintenance = await getMaintenance();
        const alerts = [];
        if (!process.env.GEMINI_API_KEY) alerts.push({ level: 'warn', msg: 'Clé GEMINI_API_KEY absente (IA désactivée)' });
        if (mongoose.connection.readyState !== 1) alerts.push({ level: 'error', msg: 'MongoDB déconnecté' });
        const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
        if (memMB > 400) alerts.push({ level: 'warn', msg: `RAM élevée (${memMB} MB)` });
        if (totalSongs > 0 && songsWithCat < totalSongs) alerts.push({ level: 'warn', msg: `${totalSongs - songsWithCat} musique(s) sans thème` });
        if (maintenance) alerts.push({ level: 'info', msg: 'Mode maintenance ACTIF' });
        res.json({ rooms: rooms.size, totalPlayers, totalSongs, songsWithCat, songsWithoutCat: totalSongs - songsWithCat, totalCategories: categories.length, activeCategories, emptyCategories: categories.length - activeCategories, adminsCount, historyCount, logsCount, auditCount, catCounts, uptime: Math.floor(process.uptime()), memoryMB: memMB, geminiKeyPresent: !!process.env.GEMINI_API_KEY, maintenance, alerts });
    } catch (e) { res.status(500).json({ error: 'Erreur stats' }); }
});

app.post('/api/admin/logs-geo', authenticate, async (req, res) => {
    try {
        const logs = await Log.find({ lat: { $ne: null }, lng: { $ne: null } }).sort({ date: -1 });
        const byIp = {};
        for (const l of logs) {
            if (typeof l.lat !== 'number' || typeof l.lng !== 'number') continue;
            const key = l.ip;
            if (!byIp[key]) { byIp[key] = { ip: l.ip, country: l.country, city: l.city || '', lat: l.lat, lng: l.lng, count: 0, users: new Set(), lastDate: l.date, firstDate: l.date }; }
            byIp[key].count++; byIp[key].users.add(l.username);
            if (l.date > byIp[key].lastDate) byIp[key].lastDate = l.date;
            if (l.date < byIp[key].firstDate) byIp[key].firstDate = l.date;
        }
        const result = Object.values(byIp).map(x => ({ ip: x.ip, country: x.country, city: x.city, lat: x.lat, lng: x.lng, count: x.count, users: Array.from(x.users), lastDate: x.lastDate, firstDate: x.firstDate }));
        res.json(result);
    } catch (e) { res.status(500).json({ error: 'Erreur logs-geo' }); }
});

app.post('/api/admin/live-rooms', authenticate, async (req, res) => {
    const list = [];
    rooms.forEach((room, id) => { list.push({ id, players: room.players.size, categories: room.categories.join(' + '), mode: room.mode, played: room.playedCount, max: room.maxSongs === 9999 ? '∞' : room.maxSongs, hasSong: !!room.currentSong, hostMode: !!room.hostMode, teamMode: !!room.teamMode }); });
    res.json(list);
});

app.post('/api/admin/close-room', authenticate, async (req, res) => {
    const { roomId } = req.body;
    if (!rooms.has(roomId)) return res.status(404).json({ error: 'Salle introuvable' });
    const room = rooms.get(roomId);
    if (room && room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
    io.to(roomId).emit('gameOver', { message: '🛑 Salle fermée par un administrateur.', players: getPlayersList(roomId), teamScores: getTeamScores(roomId), playedSongs: room ? (room.playedSongs || []) : [] });
    rooms.delete(roomId);
    await audit(req.user.username, 'CLOSE_ROOM', roomId);
    res.json({ success: true });
});

// --- CATÉGORIES ---
app.get('/api/categories', async (req, res) => res.json(await Category.find()));
app.post('/api/admin/add-category', authenticate, async (req, res) => { if (!req.body.name) return res.status(400); await Category.create({ name: req.body.name }); await audit(req.user.username, 'ADD_CATEGORY', req.body.name); res.json({ success: true }); });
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

// 🆕 RECHERCHE DEEZER
app.post('/api/admin/deezer-search', authenticate, async (req, res) => {
    const { query } = req.body;
    if (!query || !query.trim()) return res.status(400).json({ error: 'Requête vide' });
    try {
        const r = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query.trim())}&limit=8`);
        const d = await r.json();
        if (d.error) return res.status(500).json({ error: d.error.message || 'Erreur Deezer' });
        const results = (d.data || []).map(t => ({
            deezerId: String(t.id),
            title: t.title_short || t.title,
            artist: t.artist.name,
            cover: t.album.cover_medium,
            duration: t.duration
        }));
        res.json(results);
    } catch (e) { res.status(500).json({ error: 'Erreur lors de l\'appel Deezer' }); }
});

// 🆕 add-song : accepte youtubeUrl OU deezerId
app.post('/api/admin/add-song', authenticate, async (req, res) => {
    const { title, artist, youtubeUrl, category, startAt, customCover, deezerId } = req.body;
    let youtubeVideoId = '';
    if (youtubeUrl && youtubeUrl.trim()) {
        const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
        if (!match) return res.status(400).json({ error: 'Lien YouTube invalide' });
        youtubeVideoId = match[2];
    }
    if (!youtubeVideoId && !deezerId) return res.status(400).json({ error: 'Lien YouTube ou sélection Deezer requis' });
    const existing = await Song.findOne({ title: { $regex: new RegExp(`^${title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${artist.trim()}$`, 'i') } });
    if (existing) return res.status(400).json({ error: 'Cette musique existe déjà !' });
    const data = { title, artist, category, startAt: parseInt(startAt) || 15 };
    if (youtubeVideoId) data.youtubeId = youtubeVideoId;
    if (deezerId) data.deezerId = deezerId;
    if (customCover && customCover.trim()) data.customCover = customCover.trim();
    await Song.create(data);
    await audit(req.user.username, 'ADD_SONG', `${title} - ${artist}${deezerId ? ' (Deezer)' : ''}`);
    res.json({ success: true, message: 'Chanson ajoutée !' });
});

// 🆕 edit-song : accepte youtubeUrl OU deezerId
app.post('/api/admin/edit-song', authenticate, async (req, res) => {
    const { songId, title, artist, youtubeUrl, category, startAt, customCover, deezerId } = req.body;
    let youtubeVideoId = '';
    if (youtubeUrl && youtubeUrl.trim()) {
        const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
        if (!match) return res.status(400).json({ error: 'Lien YouTube invalide' });
        youtubeVideoId = match[2];
    }
    if (!youtubeVideoId && !deezerId) return res.status(400).json({ error: 'Lien YouTube ou sélection Deezer requis' });
    const existing = await Song.findOne({ _id: { $ne: songId }, title: { $regex: new RegExp(`^${title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${artist.trim()}$`, 'i') } });
    if (existing) return res.status(400).json({ error: 'Une autre musique avec ce titre existe déjà !' });
    const update = { title, artist, category, startAt: parseInt(startAt) || 15, youtubeId: youtubeVideoId || '' };
    if (deezerId) update.deezerId = deezerId; else update.deezerId = '';
    if (customCover && customCover.trim()) update.customCover = customCover.trim(); else update.customCover = '';
    await Song.findByIdAndUpdate(songId, update);
    await audit(req.user.username, 'EDIT_SONG', `${title} - ${artist}`);
    res.json({ success: true, message: 'Chanson modifiée !' });
});

app.post('/api/admin/list-songs', authenticate, async (req, res) => res.json(await Song.find()));
app.post('/api/admin/delete-song', authenticate, async (req, res) => { const song = await Song.findById(req.body.songId); if (song) await audit(req.user.username, 'DELETE_SONG', `${song.title} - ${song.artist}`); await Song.findByIdAndDelete(req.body.songId); res.json({ success: true }); });
app.post('/api/admin/delete-songs-batch', authenticate, async (req, res) => { const { songIds } = req.body; if (!Array.isArray(songIds) || songIds.length === 0) return res.status(400).json({ error: 'Aucune sélection' }); await Song.deleteMany({ _id: { $in: songIds } }); await audit(req.user.username, 'BATCH_DELETE_SONGS', `${songIds.length} musiques`); res.json({ success: true, deleted: songIds.length }); });
app.post('/api/admin/add-category-batch', authenticate, async (req, res) => { const { songIds, category } = req.body; if (!Array.isArray(songIds) || !category) return res.status(400).json({ error: 'Données manquantes' }); await Song.updateMany({ _id: { $in: songIds } }, { $addToSet: { category } }); await audit(req.user.username, 'BATCH_ADD_CATEGORY', `${songIds.length} musiques → ${category}`); res.json({ success: true, updated: songIds.length }); });

app.post('/api/admin/youtube-info', authenticate, async (req, res) => {
    const { url } = req.body;
    const match = url.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match || match[2].length !== 11) return res.status(400).json({ error: 'Lien YouTube invalide' });
    const videoId = match[2];
    try {
        const oembedRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
        if (!oembedRes.ok) return res.status(400).json({ error: 'Vidéo YouTube introuvable ou non intégrable' });
        const oembed = await oembedRes.json();
        const cleaned = await callGemini(`Extrait le nom exact de la chanson et de l'artiste depuis ce titre YouTube : "${oembed.title}" par "${oembed.author_name}". Réponds STRICTEMENT au format JSON : {"title":"...","artist":"..."}, sans aucun autre texte.`);
        let title = oembed.title, artist = oembed.author_name;
        if (cleaned) { try { const parsed = JSON.parse(cleaned.replace(/```json|```/g, '').trim()); if (parsed.title) title = parsed.title; if (parsed.artist) artist = parsed.artist; } catch (e) {} }
        res.json({ title, artist, thumbnail: `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` });
    } catch (e) { res.status(500).json({ error: 'Erreur lors de l\'appel YouTube' }); }
});

app.post('/api/admin/verify-links', authenticate, async (req, res) => {
    const { songIds } = req.body;
    let songs = Array.isArray(songIds) && songIds.length > 0 ? await Song.find({ _id: { $in: songIds } }) : await Song.find();
    const report = [];
    const chunkSize = 5;
    for (let i = 0; i < songs.length; i += chunkSize) {
        const chunk = songs.slice(i, i + chunkSize);
        const results = await Promise.all(chunk.map(async s => {
            try {
                if (s.deezerId) {
                    const r = await fetch(`https://api.deezer.com/track/${s.deezerId}`);
                    const d = await r.json();
                    return { id: s._id, title: s.title, artist: s.artist, ok: !d.error && !!d.preview, source: 'deezer' };
                }
                const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${s.youtubeId}&format=json`);
                return { id: s._id, title: s.title, artist: s.artist, ok: r.ok, source: 'youtube' };
            } catch (e) { return { id: s._id, title: s.title, artist: s.artist, ok: false }; }
        }));
        report.push(...results);
    }
    res.json(report);
});

app.post('/api/admin/export-data', authenticate, async (req, res) => {
    const songs = await Song.find({}, 'title artist category youtubeId deezerId startAt customCover');
    const categories = await Category.find({}, 'name');
    res.json({ exportedAt: new Date().toISOString(), categories: categories.map(c => c.name), songs: songs.map(s => ({ title: s.title, artist: s.artist, category: s.category, youtubeId: s.youtubeId || '', deezerId: s.deezerId || '', startAt: s.startAt, customCover: s.customCover || '' })) });
});
app.post('/api/admin/import-data', authenticate, async (req, res) => {
    const { songs, categories } = req.body;
    if (!Array.isArray(songs)) return res.status(400).json({ error: 'Format invalide (songs requis)' });
    let addedSongs = 0, skippedSongs = 0, addedCats = 0;
    if (Array.isArray(categories)) { for (const catName of categories) { const exists = await Category.findOne({ name: catName }); if (!exists) { await Category.create({ name: catName }); addedCats++; } } }
    for (const s of songs) {
        if (!s.title || !s.artist || (!s.youtubeId && !s.deezerId)) { skippedSongs++; continue; }
        const existing = await Song.findOne({ title: { $regex: new RegExp(`^${s.title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${s.artist.trim()}$`, 'i') } });
        if (existing) { skippedSongs++; continue; }
        const cats = Array.isArray(s.category) ? s.category : (s.category ? [s.category] : ['Général']);
        for (const c of cats) { const exists = await Category.findOne({ name: c }); if (!exists) { await Category.create({ name: c }); addedCats++; } }
        const data = { title: s.title, artist: s.artist, category: cats, startAt: s.startAt || 15 };
        if (s.youtubeId) data.youtubeId = s.youtubeId;
        if (s.deezerId) data.deezerId = s.deezerId;
        if (s.customCover && s.customCover.trim()) data.customCover = s.customCover.trim();
        await Song.create(data);
        addedSongs++;
    }
    await audit(req.user.username, 'IMPORT_DATA', `${addedSongs} musiques, ${addedCats} catégories`);
    res.json({ success: true, addedSongs, skippedSongs, addedCats });
});

app.post('/api/admin/song-stats', authenticate, async (req, res) => res.json(await SongStat.find().sort({ timesPlayed: -1 }).limit(50)));
app.post('/api/admin/audit', authenticate, isRoot, async (req, res) => res.json(await AuditLog.find().sort({ date: -1 }).limit(100)));
app.post('/api/admin/purge', authenticate, isRoot, async (req, res) => {
    const { target, days } = req.body; const d = parseInt(days) || 30; const cutoff = new Date(Date.now() - d * 24 * 60 * 60 * 1000);
    let deleted = 0;
    if (target === 'logs') { const r = await Log.deleteMany({ date: { $lt: cutoff } }); deleted = r.deletedCount; }
    else if (target === 'history') { const r = await History.deleteMany({ date: { $lt: cutoff } }); deleted = r.deletedCount; }
    else if (target === 'audit') { const r = await AuditLog.deleteMany({ date: { $lt: cutoff } }); deleted = r.deletedCount; }
    else return res.status(400).json({ error: 'Cible invalide' });
    await audit(req.user.username, 'PURGE', `${target} > ${d}j (${deleted} lignes)`);
    res.json({ success: true, deleted });
});
app.post('/api/admin/maintenance', authenticate, isRoot, async (req, res) => { const { enabled } = req.body; await setMaintenance(!!enabled); await audit(req.user.username, 'MAINTENANCE', enabled ? 'ON' : 'OFF'); res.json({ success: true, maintenance: !!enabled }); });
app.post('/api/admin/create-user', authenticate, isRoot, async (req, res) => { if (await Admin.findOne({ username: req.body.newUsername })) return res.status(400).json({ error: 'Existe déjà.' }); await Admin.create({ username: req.body.newUsername, password: bcrypt.hashSync(req.body.newPassword, 10), role: "admin" }); await audit(req.user.username, 'CREATE_ADMIN', req.body.newUsername); res.json({ success: true, message: `Admin créé !` }); });
app.post('/api/admin/list-admins', authenticate, isRoot, async (req, res) => res.json(await Admin.find({}, 'username role')));
app.post('/api/admin/update-password', authenticate, isRoot, async (req, res) => { const t = await Admin.findOne({ username: req.body.targetUsername }); if (!t) return res.status(404).json({ error: 'Introuvable' }); t.password = bcrypt.hashSync(req.body.newPassword, 10); await t.save(); await audit(req.user.username, 'UPDATE_PASSWORD', req.body.targetUsername); res.json({ success: true }); });
app.post('/api/admin/delete-admin', authenticate, isRoot, async (req, res) => { if (req.body.targetUsername === 'root') return res.status(400).json({ error: 'Impossible de supprimer Root.' }); await Admin.findOneAndDelete({ username: req.body.targetUsername }); await audit(req.user.username, 'DELETE_ADMIN', req.body.targetUsername); res.json({ success: true }); });
app.post('/api/admin/logs', authenticate, isRoot, async (req, res) => res.json(await Log.find().sort({ date: -1 }).limit(50)));
app.post('/api/admin/history', authenticate, isRoot, async (req, res) => res.json(await History.find().sort({ date: -1 }).limit(50)));

// --- HELPERS JEU ---
function getPlayersList(roomId) {
    const room = rooms.get(roomId); if (!room) return [];
    return Array.from(room.players.entries()).map(([sid, p]) => {
        const prog = room.playerProgress[sid];
        return { name: p.name, score: p.score, avatar: p.avatar, team: p.team || null, solved: !!(prog && prog.title && prog.artist) };
    });
}
function getTeamScores(roomId) { const room = rooms.get(roomId); if (!room) return null; let red = 0, blue = 0; room.players.forEach(p => { if (p.team === 'red') red += p.score; else if (p.team === 'blue') blue += p.score; }); return { red, blue }; }
function assignTeam(room) { if (!room.teamMode) return null; let red = 0, blue = 0; room.players.forEach(p => { if (p.team === 'red') red++; else if (p.team === 'blue') blue++; }); return red <= blue ? 'red' : 'blue'; }
function maskTitle(title) { return title.split('').map((c, i) => { if (c === ' ' || c === "'" || c === '-' || c === '’') return c; return i % 2 === 0 ? '_' : c; }).join(''); }
function emitPlayers(roomId) { io.to(roomId).emit('playerListUpdated', { players: getPlayersList(roomId), teamScores: getTeamScores(roomId) }); }
function getPlayedSongs(roomId) { const room = rooms.get(roomId); return room ? (room.playedSongs || []) : []; }

async function endGame(roomId, message) {
    const finalScores = getPlayersList(roomId); const teamScores = getTeamScores(roomId); const room = rooms.get(roomId);
    const playedSongs = getPlayedSongs(roomId);
    if (room && room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
    await History.create({ category: room ? room.categories.join(' + ') : 'Inconnu', winner: finalScores[0]?.name || 'Personne', scores: finalScores });
    io.to(roomId).emit('gameOver', { message, players: finalScores, teamScores, playedSongs });
}

async function launchNextSong(roomId, increment = true) {
    const room = rooms.get(roomId); if (!room) return; if (room.launching) return;
    if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
    room.launching = true; room.skipPending = false;
    try {
        if (room.players.size === 0) { io.to(roomId).emit('errorMsg', 'Aucun joueur connecté.'); return; }
        if (room.playedCount >= room.maxSongs) { await endGame(roomId, `Partie terminée ! Vous avez joué les ${room.maxSongs} musiques.`); return; }
        const allSongs = await Song.find({ category: { $in: room.categories } });
        const availableSongs = allSongs.filter(s => !room.usedSongIds.has(s._id.toString()));
        if (availableSongs.length === 0) { await endGame(roomId, `Plus de chansons disponibles dans ces thèmes !`); return; }
        const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
        room.usedSongIds.add(song._id.toString()); room.currentSong = song; room.playerProgress = {}; room.readyPlayers.clear(); room.songStartTime = Date.now();
        emitPlayers(roomId);
        if (increment) room.playedCount++;
        await SongStat.findOneAndUpdate({ songId: song._id.toString() }, { $inc: { timesPlayed: 1 }, $setOnInsert: { title: song.title, artist: song.artist } }, { upsert: true });

        // 🆕 Résolution de l'URL de preview Deezer (fraîche à chaque lancement)
        let deezerPreview = null;
        if (song.deezerId) {
            try {
                const r = await fetch(`https://api.deezer.com/track/${song.deezerId}`);
                const d = await r.json();
                if (d.preview) deezerPreview = d.preview;
            } catch (e) { console.error('Deezer preview fetch failed:', e); }
        }

        // 🆕 Durée capée à 30s si Deezer (durée max d'un preview)
        const effectiveDuration = deezerPreview ? Math.min(room.duration, 30) : room.duration;

        io.to(roomId).emit('newSong', { 
            youtubeId: song.youtubeId || null,
            deezerPreview: deezerPreview,
            deezerId: song.deezerId || null,
            startAt: song.startAt, 
            duration: effectiveDuration, 
            currentCount: room.playedCount, 
            maxSongs: room.maxSongs, 
            hostMode: !!room.hostMode 
        });
    } finally { room.launching = false; }
}

// --- SOCKET ---
io.on('connection', (socket) => {
  const ip = (socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').toString().split(',')[0].trim();

  socket.on('createRoom', async ({ playerName, avatar, categories, duration, mode, maxSongs, teamMode, resultDuration }) => {
    if (!rateLimit('socket:' + ip, 30, 60000)) return socket.emit('errorMsg', 'Trop de requêtes, patiente un peu.');
    if (await getMaintenance()) return socket.emit('errorMsg', '🛠️ Maintenance en cours. Réessaie dans quelques instants.');
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const songLimit = (maxSongs && maxSongs > 0) ? maxSongs : 9999;
    const rd = (resultDuration && resultDuration > 0) ? resultDuration : 5;
    const room = { players: new Map(), currentSong: null, usedSongIds: new Set(), playedSongs: [], categories: categories || ['Général'], duration: duration || 20, mode: mode || 'normal', maxSongs: songLimit, playedCount: 0, playerProgress: {}, readyPlayers: new Set(), teamMode: !!teamMode, hostMode: false, launching: false, skipPending: false, resultDuration: rd, revealTimer: null };
    rooms.set(roomId, room);
    room.players.set(socket.id, { name: playerName, avatar, score: 0, team: room.teamMode ? 'red' : null });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId), categories: room.categories, mode: room.mode, maxSongs: room.maxSongs, hostMode: false, teamMode: room.teamMode, teamScores: getTeamScores(roomId), resultDuration: room.resultDuration, gameStarted: false });
  });

  socket.on('createHostRoom', async ({ categories, duration, mode, maxSongs, teamMode, resultDuration }) => {
    if (!rateLimit('socket:' + ip, 30, 60000)) return socket.emit('errorMsg', 'Trop de requêtes.');
    if (await getMaintenance()) return socket.emit('errorMsg', '🛠️ Maintenance en cours.');
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const songLimit = (maxSongs && maxSongs > 0) ? maxSongs : 9999;
    const rd = (resultDuration && resultDuration > 0) ? resultDuration : 5;
    const room = { players: new Map(), currentSong: null, usedSongIds: new Set(), playedSongs: [], categories: categories || ['Général'], duration: duration || 20, mode: mode || 'normal', maxSongs: songLimit, playedCount: 0, playerProgress: {}, readyPlayers: new Set(), teamMode: !!teamMode, hostMode: true, hostSocketId: socket.id, launching: false, skipPending: false, resultDuration: rd, revealTimer: null };
    rooms.set(roomId, room);
    socket.join(roomId);
    socket.emit('roomCreatedHost', { roomId, categories: room.categories, mode: room.mode, maxSongs: room.maxSongs, teamMode: room.teamMode, duration: room.duration, resultDuration: room.resultDuration });
  });

  socket.on('joinRoom', async ({ roomId, playerName, avatar }) => {
    if (!rateLimit('socket:' + ip, 60, 60000)) return socket.emit('errorMsg', 'Trop de requêtes.');
    if (await getMaintenance()) return socket.emit('errorMsg', '🛠️ Maintenance en cours.');
    if (!rooms.has(roomId)) return socket.emit('errorMsg', 'Salle introuvable.');
    const room = rooms.get(roomId);
    const team = assignTeam(room);
    room.players.set(socket.id, { name: playerName, avatar, score: 0, team });
    socket.join(roomId);
    emitPlayers(roomId);
    const gameStarted = room.playedCount > 0 || !!room.currentSong || !!room.revealTimer;
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId), categories: room.categories, mode: room.mode, maxSongs: room.maxSongs, hostMode: !!room.hostMode, teamMode: room.teamMode, teamScores: getTeamScores(roomId), resultDuration: room.resultDuration, gameStarted });
  });

  socket.on('sendMessage', ({ roomId, message }) => {
    const room = rooms.get(roomId); if (!room) return;
    const player = room.players.get(socket.id); if (!player) return;
    io.to(roomId).emit('newMessage', { name: player.name, avatar: player.avatar, message });
  });

  socket.on('emoji', ({ roomId, emoji }) => {
    const room = rooms.get(roomId); if (!room) return;
    const player = room.players.get(socket.id); if (!player) return;
    const allowed = ['🔥','😂','💀','👏','❤️','🎉'];
    if (!allowed.includes(emoji)) return;
    io.to(roomId).emit('emoji', { name: player.name, avatar: player.avatar, emoji });
  });

  socket.on('startNewSong', async (roomId) => {
    const room = rooms.get(roomId); if (!room) return;
    if (room.currentSong || room.revealTimer) return;
    await launchNextSong(roomId, true);
  });

  socket.on('submitAnswer', async ({ roomId, titleGuess, artistGuess }) => {
    const room = rooms.get(roomId); if (!room || !room.currentSong) return;
    const player = room.players.get(socket.id); if (!player) return;
    let progress = room.playerProgress[socket.id] || { title: false, artist: false, total: 0, eliminated: false, fiftyUsed: false, hintUsed: false };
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
    if (pointsGagnes > 0 && room.songStartTime) { const timeElapsed = (Date.now() - room.songStartTime) / 1000; if (timeElapsed <= 5) speedBonus = 5; else if (timeElapsed <= 10) speedBonus = 3; else if (timeElapsed <= 15) speedBonus = 1; pointsGagnes += speedBonus; }
    if (pointsGagnes !== 0) { player.score += pointsGagnes; progress.total += pointsGagnes; room.playerProgress[socket.id] = progress; emitPlayers(roomId); }
    if (progress.total >= 30 && room.currentSong) { await SongStat.findOneAndUpdate({ songId: room.currentSong._id.toString() }, { $inc: { timesSolved: 1 } }, { upsert: true }); }
    socket.emit('answerResult', { pointsGagnes, titleFound: progress.title, artistFound: progress.artist, total: progress.total, eliminated: progress.eliminated, speedBonus });
    if (pointsGagnes === 0 && (gTitle || gArtist)) { generateRoast(gTitle || gArtist, room.currentSong.title, room.currentSong.artist).then(roast => { io.to(roomId).emit('aiRoast', { player: player.name, roast }); }); }
  });

  socket.on('useFifty', ({ roomId }) => {
    const room = rooms.get(roomId); if (!room || !room.currentSong) return;
    let progress = room.playerProgress[socket.id] || { title: false, artist: false, total: 0, eliminated: false, fiftyUsed: false, hintUsed: false };
    if (progress.fiftyUsed) return socket.emit('errorMsg', '50/50 déjà utilisé pour cette chanson.');
    progress.fiftyUsed = true; room.playerProgress[socket.id] = progress;
    socket.emit('fiftyResult', { masked: maskTitle(room.currentSong.title) });
  });

  socket.on('askHint', async (roomId) => {
    const room = rooms.get(roomId); if (!room || !room.currentSong) return socket.emit('hintReceived', { hint: "Erreur : Aucune musique." });
    const player = room.players.get(socket.id);
    let progress = room.playerProgress[socket.id] || { title: false, artist: false, total: 0, eliminated: false, fiftyUsed: false, hintUsed: false };
    if (progress.hintUsed) return socket.emit('hintReceived', { hint: "Tu as déjà utilisé ton indice pour cette chanson !" });
    progress.hintUsed = true; room.playerProgress[socket.id] = progress;
    socket.emit('hintLoading');
    const hint = await generateHint(room.currentSong.title, room.currentSong.artist);
    socket.emit('hintReceived', { hint });
  });

  socket.on('playerReady', (roomId) => {
    const room = rooms.get(roomId); if (!room) return;
    room.readyPlayers.add(socket.id);
    io.to(roomId).emit('readyCount', { count: room.readyPlayers.size, total: room.players.size });
    if (room.readyPlayers.size === room.players.size) { io.to(roomId).emit('allReady'); room.readyPlayers.clear(); setTimeout(() => launchNextSong(roomId, true), 800); }
  });

  socket.on('revealAnswer', (roomId) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
    const song = room.currentSong;
    const players = getPlayersList(roomId);
    const teamScores = getTeamScores(roomId);
    const resultDuration = room.resultDuration || 5;
    if (!room.playedSongs) room.playedSongs = [];
    // 🆕 deezerId ajouté
    room.playedSongs.push({ title: song.title, artist: song.artist, youtubeId: song.youtubeId || '', deezerId: song.deezerId || '', customCover: song.customCover || '' });
    io.to(roomId).emit('songRevealed', { song, players, teamScores, resultDuration });
    room.currentSong = null;
    room.revealTimer = setTimeout(() => { room.revealTimer = null; if (rooms.has(roomId)) launchNextSong(roomId, true); }, resultDuration * 1000);
  });

  socket.on('skipBlocked', (roomId) => {
    const room = rooms.get(roomId); if (!room || !room.currentSong || room.skipPending) return;
    room.skipPending = true; const title = room.currentSong.title; room.currentSong = null;
    io.to(roomId).emit('songBlocked', { title });
    setTimeout(() => { launchNextSong(roomId, false); }, 1500);
  });

  socket.on('leaveRoom', (roomId) => {
    const room = rooms.get(roomId); if (!room) return;
    if (room.players.has(socket.id)) {
        room.players.delete(socket.id); socket.leave(roomId);
        if (room.players.size === 0) { if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; } rooms.delete(roomId); }
        else emitPlayers(roomId);
        return;
    }
    if (room.hostMode && room.hostSocketId === socket.id) {
        if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
        io.to(roomId).emit('gameOver', { message: '📺 L\'hôte TV a quitté la partie.', players: getPlayersList(roomId), teamScores: getTeamScores(roomId), playedSongs: room.playedSongs || [] });
        rooms.delete(roomId);
    }
  });

  socket.on('disconnect', () => {
    for (const [roomId, room] of rooms.entries()) {
      if (room.players.has(socket.id)) {
        room.players.delete(socket.id);
        if (room.players.size === 0) { if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; } rooms.delete(roomId); }
        else emitPlayers(roomId);
        break;
      } else if (room.hostMode && room.hostSocketId === socket.id) {
        if (room.revealTimer) { clearTimeout(room.revealTimer); room.revealTimer = null; }
        io.to(roomId).emit('gameOver', { message: '📺 L\'hôte TV s\'est déconnecté.', players: getPlayersList(roomId), teamScores: getTeamScores(roomId), playedSongs: room.playedSongs || [] });
        rooms.delete(roomId);
        break;
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
mongoose.connection.on('connected', () => {
    server.listen(PORT, '0.0.0.0', () => console.log(`WhatheSong en écoute sur le port ${PORT}`));
});
