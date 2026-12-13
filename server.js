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

const MONGO_URI = process.env.MONGODB_URI;

mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 30000, connectTimeoutMS: 30000 })
.then(() => console.log("✅ WhatheSong connecté à MongoDB"))
.catch(err => console.error("❌ Erreur MongoDB:", err));

// --- SCHÉMAS ---
// 👇 MODIFICATION ICI : category devient un tableau de String [String]
const SongSchema = new mongoose.Schema({ 
    title: String, 
    artist: String, 
    category: [String], 
    youtubeId: String, 
    startAt: { type: Number, default: 15 } 
});
const Song = mongoose.model('Song', SongSchema);

const CategorySchema = new mongoose.Schema({ name: String });
const Category = mongoose.model('Category', CategorySchema);

const AdminSchema = new mongoose.Schema({ username: { type: String, unique: true }, password: String, role: { type: String, default: 'admin' } });
const Admin = mongoose.model('Admin', AdminSchema);

const SessionSchema = new mongoose.Schema({ token: String, username: String, role: String, createdAt: { type: Date, default: Date.now, expires: 86400 } });
const Session = mongoose.model('Session', SessionSchema);

const LogSchema = new mongoose.Schema({ username: String, ip: String, country: String, date: { type: Date, default: Date.now } });
const Log = mongoose.model('Log', LogSchema);

const HistorySchema = new mongoose.Schema({ date: { type: Date, default: Date.now }, category: String, winner: String, scores: Array });
const History = mongoose.model('History', HistorySchema);

async function initDB() {
    if (await Admin.countDocuments() === 0) await Admin.create({ username: "root", password: bcrypt.hashSync("root123", 10), role: "root" });
    if (await Category.countDocuments() === 0) await Category.create({ name: "Général" });
    if (await Song.countDocuments() === 0) {
        await Song.insertMany([
            { title: 'Take On Me', artist: 'a-ha', category: ['Général', '80s'], youtubeId: 'djV11Xbc914', startAt: 15 },
            { title: '...Baby One More Time', artist: 'Britney Spears', category: ['Général', '90s'], youtubeId: 'C-u5WLJ9Yk4', startAt: 10 },
            { title: 'Seven Nation Army', artist: 'The White Stripes', category: ['Général', '2000s'], youtubeId: '0J2QdDbelmY', startAt: 10 },
            { title: 'Uptown Funk', artist: 'Mark Ronson ft. Bruno Mars', category: ['Général', '2010s'], youtubeId: 'OPf0YbXqDm0', startAt: 25 }
        ]);
    }
}
mongoose.connection.once('open', initDB);

const rooms = new Map();

// --- MIDDLEWARES ---
async function authenticate(req, res, next) {
    const token = req.headers['authorization'];
    if (!token) return res.status(401).json({ error: 'Non autorisé.' });
    const session = await Session.findOne({ token });
    if (!session) return res.status(401).json({ error: 'Session expirée.' });
    req.user = session; next();
}
function isRoot(req, res, next) { if (req.user.role !== 'root') return res.status(403).json({ error: 'Accès réservé au Root.' }); next(); }

// --- ROUTES API ADMIN & JEU ---
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    const user = await Admin.findOne({ username });
    if (!user || !bcrypt.compareSync(password, user.password)) return res.status(401).json({ error: 'Identifiants incorrects.' });
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (ip && ip.includes(',')) ip = ip.split(',')[0].trim();
    if (ip === '::1' || ip === '127.0.0.1') ip = 'Localhost';
    let country = 'Inconnu';
    try { if (ip !== 'Localhost') { const r = await fetch(`https://ipapi.co/${ip}/json/`); const d = await r.json(); country = d.country_name || 'Inconnu'; } } catch (e) {}
    await Log.create({ username: user.username, ip, country });
    const token = crypto.randomBytes(16).toString('hex');
    await Session.create({ token, username: user.username, role: user.role });
    res.json({ token, role: user.role, username: user.username });
});

app.post('/api/admin/stats', authenticate, (req, res) => res.json({ rooms: rooms.size }));
app.get('/api/categories', async (req, res) => res.json(await Category.find()));
app.post('/api/admin/add-category', authenticate, async (req, res) => {
    if (!req.body.name) return res.status(400).json({ error: 'Nom requis' });
    await Category.create({ name: req.body.name });
    res.json({ success: true });
});

app.post('/api/admin/add-song', authenticate, async (req, res) => {
    const { title, artist, category, youtubeUrl, startAt } = req.body; // category est un tableau
    const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match || match[2].length !== 11) return res.status(400).json({ error: 'Lien invalide' });
    try {
        await Song.create({ title, artist, category, youtubeId: match[2], startAt: parseInt(startAt) || 15 });
        res.json({ success: true, message: 'Chanson ajoutée !' });
    } catch (e) { res.status(500).json({ error: 'Erreur' }); }
});

app.post('/api/admin/edit-song', authenticate, async (req, res) => {
    const { songId, title, artist, category, youtubeUrl, startAt } = req.body;
    const match = youtubeUrl.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/);
    if (!match || match[2].length !== 11) return res.status(400).json({ error: 'Lien invalide' });
    try {
        await Song.findByIdAndUpdate(songId, { title, artist, category, youtubeId: match[2], startAt: parseInt(startAt) || 15 });
        res.json({ success: true, message: 'Chanson modifiée !' });
    } catch (e) { res.status(500).json({ error: 'Erreur' }); }
});

app.post('/api/admin/list-songs', authenticate, async (req, res) => res.json(await Song.find()));
app.post('/api/admin/delete-song', authenticate, async (req, res) => {
    try { await Song.findByIdAndDelete(req.body.songId); res.json({ success: true }); } catch (e) { res.status(500).json({ error: 'Erreur' }); }
});

app.post('/api/admin/create-user', authenticate, isRoot, async (req, res) => {
    if (await Admin.findOne({ username: req.body.newUsername })) return res.status(400).json({ error: 'Existe déjà.' });
    await Admin.create({ username: req.body.newUsername, password: bcrypt.hashSync(req.body.newPassword, 10), role: "admin" });
    res.json({ success: true, message: `Admin créé !` });
});
app.post('/api/admin/list-admins', authenticate, isRoot, async (req, res) => res.json(await Admin.find({}, 'username role')));
app.post('/api/admin/update-password', authenticate, isRoot, async (req, res) => {
    const target = await Admin.findOne({ username: req.body.targetUsername });
    if (!target) return res.status(404).json({ error: 'Introuvable.' });
    target.password = bcrypt.hashSync(req.body.newPassword, 10);
    await target.save(); res.json({ success: true, message: 'MDP modifié' });
});
app.post('/api/admin/delete-admin', authenticate, isRoot, async (req, res) => {
    if (req.body.targetUsername === 'root') return res.status(400).json({ error: 'Impossible de supprimer Root.' });
    await Admin.findOneAndDelete({ username: req.body.targetUsername }); res.json({ success: true });
});

app.post('/api/admin/logs', authenticate, isRoot, async (req, res) => res.json(await Log.find().sort({ date: -1 }).limit(50)));
app.post('/api/admin/history', authenticate, isRoot, async (req, res) => res.json(await History.find().sort({ date: -1 }).limit(50)));


// --- LOGIQUE DU JEU ---
io.on('connection', (socket) => {
  socket.on('createRoom', ({ playerName, avatar, category, duration, mode }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    rooms.set(roomId, { players: new Map(), currentSong: null, usedSongIds: new Set(), category: category || 'Général', duration: duration || 20, mode: mode || 'normal', playerProgress: {}, readyPlayers: new Set() });
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, avatar, score: 0 });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId), category: room.category, mode: room.mode });
  });

  socket.on('joinRoom', ({ roomId, playerName, avatar }) => {
    if (!rooms.has(roomId)) return socket.emit('errorMsg', 'Salle introuvable.');
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, avatar, score: 0 });
    socket.join(roomId);
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId), category: room.category, mode: room.mode });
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
    
    // 👇 MODIFICATION ICI : On cherche si la catégorie de la room est incluse dans le tableau de catégories
    const allSongs = await Song.find({ category: room.category });
    const availableSongs = allSongs.filter(s => !room.usedSongIds.has(s._id.toString()));
    
    if (availableSongs.length === 0) {
        const finalScores = getPlayersList(roomId);
        await History.create({ category: room.category, winner: finalScores[0]?.name || 'Personne', scores: finalScores });
        return io.to(roomId).emit('gameOver', { message: `Plus de chansons !`, players: finalScores });
    }
    
    const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
    room.usedSongIds.add(song._id.toString());
    room.currentSong = song;
    room.playerProgress = {};
    room.readyPlayers.clear(); 
    room.songStartTime = Date.now();

    io.to(roomId).emit('newSong', { youtubeId: song.youtubeId, startAt: song.startAt, duration: room.duration });
  });

  socket.on('submitAnswer', ({ roomId, titleGuess, artistGuess, isDouble }) => {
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
        if (titleIsCorrect && artistIsCorrect && !progress.title && !progress.artist) {
            pointsGagnes = 40; progress.title = true; progress.artist = true;
        } else if (gTitle || gArtist) { 
            pointsGagnes = -10;
        }
    } else {
        if (titleIsCorrect && !progress.title) { progress.title = true; pointsGagnes += 10; }
        if (artistIsCorrect && !progress.artist) { progress.artist = true; pointsGagnes += 10; }
        if (progress.title && progress.artist && progress.total < 30 && pointsGagnes > 0) { pointsGagnes += 10; }
    }

    if (room.mode === 'subite' && pointsGagnes === 0 && (gTitle || gArtist)) {
        progress.eliminated = true;
    }

    let speedBonus = 0;
    if (pointsGagnes > 0 && room.songStartTime) {
        const timeElapsed = (Date.now() - room.songStartTime) / 1000;
        if (timeElapsed <= 5) speedBonus = 5;
        else if (timeElapsed <= 10) speedBonus = 3;
        else if (timeElapsed <= 15) speedBonus = 1;
        pointsGagnes += speedBonus;
    }

    if (pointsGagnes !== 0) {
        player.score += pointsGagnes;
        progress.total += pointsGagnes;
        room.playerProgress[socket.id] = progress;
        io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    }

    socket.emit('answerResult', { pointsGagnes, titleFound: progress.title, artistFound: progress.artist, total: progress.total, eliminated: progress.eliminated, speedBonus });
  });

  socket.on('playerReady', (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;
    room.readyPlayers.add(socket.id);
    io.to(roomId).emit('readyCount', room.readyPlayers.size);

    if (room.readyPlayers.size === room.players.size) {
        io.to(roomId).emit('allReady');
        room.readyPlayers.clear();
    }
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
