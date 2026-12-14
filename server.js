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

const FALLBACK_ROASTS = [
    "Franchement, il fallait le faire exprès pour sortir ça ! 🤦‍♂️",
    "Même mon grand-père aurait trouvé mieux ! 👴",
    "C'était pas ça du tout, mais on apprécie l'effort ! 😂",
    "Tu as confondu avec une autre chanson là, non ? 🤔",
    "Aïe... ça pique un peu les oreilles cette réponse ! 🙉",
    "Le vrai titre était beaucoup plus simple que ça... 😅",
    "On dirait que tu as tapé au hasard ! 🎲"
];
const FALLBACK_HINTS = [
    "C'est un tube incontournable... à toi de deviner ! 🤫",
    "Le nom de l'artiste commence par une lettre de l'alphabet ! 🔤",
    "Cette chanson passait en boucle à la radio ! 📻",
    "Le clip de cette chanson est très célèbre sur YouTube ! 📺",
    "C'est un classique de la catégorie ! 🎸"
];

async function callGemini(prompt) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }), signal: controller.signal
        });
        clearTimeout(timeoutId);
        const data = await response.json();
        if (data.candidates && data.candidates.length > 0) return data.candidates[0].content.parts[0].text.trim();
        return null;
    } catch (e) { return null; }
}
async function generateRoast(guess, realTitle, realArtist) {
    const prompt = `L'utilisateur a répondu "${guess}" à la chanson "${realTitle}" de "${realArtist}". Fais un roast (vanne) drôle, taquin et très court (max 15 mots) en français.`;
    return await callGemini(prompt) || FALLBACK_ROASTS[Math.floor(Math.random() * FALLBACK_ROASTS.length)];
}
async function generateHint(realTitle, realArtist) {
    const prompt = `Donne un indice sur la chanson "${realTitle}" de "${realArtist}". L'indice doit être court (max 20 mots) et ne doit ABSOLUMENT PAS contenir le titre exact ou le nom de l'artiste.`;
    return await callGemini(prompt) || FALLBACK_HINTS[Math.floor(Math.random() * FALLBACK_HINTS.length)];
}

const MONGO_URI = process.env.MONGODB_URI;
mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 30000, connectTimeoutMS: 30000 })
.then(() => console.log("✅ WhatheSong connecté à MongoDB"))
.catch(err => console.error("❌ Erreur MongoDB:", err));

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

async function initDB() {
    if (await Admin.countDocuments() === 0) await Admin.create({ username: "root", password: bcrypt.hashSync("root123", 10), role: "root" });
    if (await Category.countDocuments() === 0) await Category.create({ name: "Général" });
    if (await Song.countDocuments() === 0) await Song.insertMany([{ title: 'Take On Me', artist: 'a-ha', category: ['Général'], youtubeId: 'djV11Xbc914', startAt: 15 }]);
}
mongoose.connection.once('open', initDB);

const rooms = new Map();

async function authenticate(req, res, next) {
    const token = req.headers['authorization'];
    if (!token) return res.status(401).json({ error: 'Non autorisé.' });
    const session = await Session.findOne({ token });
    if (!session) return res.status(401).json({ error: 'Session expirée. Reconnecte-toi.' });
    req.user = session; next();
}
function isRoot(req, res, next) { if (req.user.role !== 'root') return res.status(403).json({ error: 'Accès réservé au Root.' }); next(); }

// --- ROUTES API ADMIN ---
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    const user = await Admin.findOne({ username });
    if (!user || !bcrypt.compareSync(password, user.password)) return res.status(401).json({ error: 'Identifiants incorrects.' });
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (ip && ip.includes(',')) ip = ip.split(',')[0].trim();
    let country = 'Inconnu';
    try { if (ip !== '::1' && ip !== '127.0.0.1') { const r = await fetch(`https://ipapi.co/${ip}/json/`); const d = await r.json(); country = d.country_name || 'Inconnu'; } } catch (e) {}
    await Log.create({ username: user.username, ip, country });
    const token = crypto.randomBytes(16).toString('hex');
    await Session.create({ token, username: user.username, role: user.role });
    res.json({ token, role: user.role, username: user.username });
});

// 👇 STATS ENRICHIES POUR LE DASHBOARD DE SUPERVISION
app.post('/api/admin/stats', authenticate, async (req, res) => {
    try {
        const songs = await Song.find({}, 'category');
        const categories = await Category.find({}, 'name');
        const adminsCount = await Admin.countDocuments();
        const historyCount = await History.countDocuments();
        const logsCount = await Log.countDocuments();

        const totalSongs = songs.length;
        const songsWithCat = songs.filter(s => Array.isArray(s.category) && s.category.length > 0).length;

        const catCounts = {};
        categories.forEach(c => catCounts[c.name] = 0);
        songs.forEach(s => {
            if (Array.isArray(s.category)) s.category.forEach(cat => { catCounts[cat] = (catCounts[cat] || 0) + 1; });
        });

        const activeCategories = Object.values(catCounts).filter(v => v > 0).length;
        let totalPlayers = 0;
        rooms.forEach(r => totalPlayers += r.players.size);

        res.json({
            rooms: rooms.size,
            totalPlayers,
            totalSongs,
            songsWithCat,
            songsWithoutCat: totalSongs - songsWithCat,
            totalCategories: categories.length,
            activeCategories,
            emptyCategories: categories.length - activeCategories,
            adminsCount,
            historyCount,
            logsCount,
            catCounts,
            uptime: Math.floor(process.uptime()),
            memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024)
        });
    } catch (e) { res.status(500).json({ error: 'Erreur stats' }); }
});

app.get('/api/categories', async (req, res) => res.json(await Category.find()));
app.post('/api/admin/add-category', authenticate, async (req, res) => { if (!req.body.name) return res.status(400); await Category.create({ name: req.body.name }); res.json({ success: true }); });
app.post('/api/admin/rename-category', authenticate, async (req, res) => {
    const { oldName, newName } = req.body;
    if (!oldName || !newName) return res.status(400).json({ error: 'Noms manquants' });
    await Category.findOneAndUpdate({ name: oldName }, { name: newName });
    await Song.updateMany({ category: oldName }, { $set: { "category.$[elem]": newName } }, { arrayFilters: [{ "elem": oldName }] });
    res.json({ success: true, message: 'Catégorie renommée !' });
});
app.post('/api/admin/delete-category', authenticate, async (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: 'Nom manquant' });
    await Category.findOneAndDelete({ name });
    await Song.updateMany({ category: name }, { $pull: { category: name } });
    res.json({ success: true, message: 'Catégorie supprimée.' });
});

app.post('/api/admin/add-song', authenticate, async (req, res) => {
    const { title, artist, youtubeUrl } = req.body;
    const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match) return res.status(400).json({ error: 'Lien invalide' });
    const existingSong = await Song.findOne({ title: { $regex: new RegExp(`^${title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${artist.trim()}$`, 'i') } });
    if (existingSong) return res.status(400).json({ error: 'Cette musique existe déjà !' });
    await Song.create({ ...req.body, youtubeId: match[2] });
    res.json({ success: true, message: 'Chanson ajoutée !' });
});
app.post('/api/admin/edit-song', authenticate, async (req, res) => {
    const { songId, title, artist, youtubeUrl } = req.body;
    const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match) return res.status(400).json({ error: 'Lien invalide' });
    const existingSong = await Song.findOne({ _id: { $ne: songId }, title: { $regex: new RegExp(`^${title.trim()}$`, 'i') }, artist: { $regex: new RegExp(`^${artist.trim()}$`, 'i') } });
    if (existingSong) return res.status(400).json({ error: 'Une autre musique avec ce titre existe déjà !' });
    await Song.findByIdAndUpdate(songId, { ...req.body, youtubeId: match[2] });
    res.json({ success: true, message: 'Chanson modifiée !' });
});
app.post('/api/admin/list-songs', authenticate, async (req, res) => res.json(await Song.find()));
app.post('/api/admin/delete-song', authenticate, async (req, res) => { await Song.findByIdAndDelete(req.body.songId); res.json({ success: true }); });
app.post('/api/admin/create-user', authenticate, isRoot, async (req, res) => { if (await Admin.findOne({ username: req.body.newUsername })) return res.status(400); await Admin.create({ username: req.body.newUsername, password: bcrypt.hashSync(req.body.newPassword, 10), role: "admin" }); res.json({ success: true }); });
app.post('/api/admin/list-admins', authenticate, isRoot, async (req, res) => res.json(await Admin.find({}, 'username role')));
app.post('/api/admin/update-password', authenticate, isRoot, async (req, res) => { const t = await Admin.findOne({ username: req.body.targetUsername }); if(t) { t.password = bcrypt.hashSync(req.body.newPassword, 10); await t.save(); } res.json({ success: true }); });
app.post('/api/admin/delete-admin', authenticate, isRoot, async (req, res) => { if(req.body.targetUsername === 'root') return res.status(400); await Admin.findOneAndDelete({ username: req.body.targetUsername }); res.json({ success: true }); });
app.post('/api/admin/logs', authenticate, isRoot, async (req, res) => res.json(await Log.find().sort({ date: -1 }).limit(50)));
app.post('/api/admin/history', authenticate, isRoot, async (req, res) => res.json(await History.find().sort({ date: -1 }).limit(50)));

// --- LOGIQUE DU JEU ---
io.on('connection', (socket) => {
  socket.on('createRoom', ({ playerName, avatar, categories, duration, mode, maxSongs }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const songLimit = (maxSongs && maxSongs > 0) ? maxSongs : 9999;
    rooms.set(roomId, { players: new Map(), currentSong: null, usedSongIds: new Set(), categories: categories || ['Général'], duration: duration || 20, mode: mode || 'normal', maxSongs: songLimit, playedCount: 0, playerProgress: {}, readyPlayers: new Set() });
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, avatar, score: 0 });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId), categories: room.categories, mode: room.mode, maxSongs: room.maxSongs });
  });

  socket.on('joinRoom', ({ roomId, playerName, avatar }) => {
    if (!rooms.has(roomId)) return socket.emit('errorMsg', 'Salle introuvable.');
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, avatar, score: 0 });
    socket.join(roomId);
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId), categories: room.categories, mode: room.mode, maxSongs: room.maxSongs });
  });

  socket.on('sendMessage', ({ roomId, message }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const player = room.players.get(socket.id);
    io.to(roomId).emit('newMessage', { name: player.name, avatar: player.avatar, message });
  });

  socket.on('startNewSong', async (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;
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
    io.to(roomId).emit('newSong', { youtubeId: song.youtubeId, startAt: song.startAt, duration: room.duration, currentCount: room.playedCount, maxSongs: room.maxSongs });
  });

  socket.on('submitAnswer', async ({ roomId, titleGuess, artistGuess, isDouble }) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    const player = room.players.get(socket.id);
    if (!player) return;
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
    const room = rooms.get(roomId);
    if (!room) return;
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
