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

mongoose.connect(MONGO_URI, {
    serverSelectionTimeoutMS: 30000,
    connectTimeoutMS: 30000
})
.then(() => console.log("✅ Connecté à MongoDB"))
.catch(err => console.error("❌ Erreur MongoDB:", err));

// --- SCHÉMAS ---
const SongSchema = new mongoose.Schema({
    title: String, artist: String, decade: String, youtubeId: String, startAt: { type: Number, default: 15 }
});
const Song = mongoose.model('Song', SongSchema);

const AdminSchema = new mongoose.Schema({
    username: { type: String, unique: true }, password: String, role: { type: String, default: 'admin' }
});
const Admin = mongoose.model('Admin', AdminSchema);

const SessionSchema = new mongoose.Schema({
    token: String, username: String, role: String,
    createdAt: { type: Date, default: Date.now, expires: 86400 }
});
const Session = mongoose.model('Session', SessionSchema);

// 👇 NOUVEAU : Schéma pour les logs de connexion
const LogSchema = new mongoose.Schema({
    username: String,
    ip: String,
    country: String,
    date: { type: Date, default: Date.now }
});
const Log = mongoose.model('Log', LogSchema);

async function initDB() {
    const adminCount = await Admin.countDocuments();
    if (adminCount === 0) {
        const hashedPassword = bcrypt.hashSync("root123", 10);
        await Admin.create({ username: "root", password: hashedPassword, role: "root" });
    }
    const songCount = await Song.countDocuments();
    if (songCount === 0) {
        await Song.insertMany([
            { title: 'Take On Me', artist: 'a-ha', decade: '80', youtubeId: 'djV11Xbc914', startAt: 15 },
            { title: '...Baby One More Time', artist: 'Britney Spears', decade: '90', youtubeId: 'C-u5WLJ9Yk4', startAt: 10 },
            { title: 'Seven Nation Army', artist: 'The White Stripes', decade: '2000', youtubeId: '0J2QdDbelmY', startAt: 10 },
            { title: 'Uptown Funk', artist: 'Mark Ronson ft. Bruno Mars', decade: '2010', youtubeId: 'OPf0YbXqDm0', startAt: 25 }
        ]);
    }
}
mongoose.connection.once('open', () => { initDB(); });

const rooms = new Map();

// --- MIDDLEWARES ---
async function authenticate(req, res, next) {
    const token = req.headers['authorization'];
    if (!token) return res.status(401).json({ error: 'Non autorisé.' });
    const session = await Session.findOne({ token });
    if (!session) return res.status(401).json({ error: 'Session expirée.' });
    req.user = session;
    next();
}

function isRoot(req, res, next) {
    if (req.user.role !== 'root') return res.status(403).json({ error: 'Accès réservé au Root.' });
    next();
}

// --- ROUTES ADMIN ---
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    const user = await Admin.findOne({ username });
    if (!user || !bcrypt.compareSync(password, user.password)) {
        return res.status(401).json({ error: 'Identifiants incorrects.' });
    }
    
    // Récupération de l'IP (Render utilise x-forwarded-for)
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (ip && ip.includes(',')) ip = ip.split(',')[0].trim();
    if (ip === '::1' || ip === '127.0.0.1') ip = 'Localhost';

    // Récupération du pays (API gratuite)
    let country = 'Inconnu';
    try {
        if (ip !== 'Localhost') {
            const geoRes = await fetch(`https://ipapi.co/${ip}/json/`);
            const geoData = await geoRes.json();
            country = geoData.country_name || 'Inconnu';
        } else {
            country = 'Local (Test)';
        }
    } catch (e) { console.log("Erreur géolocalisation IP"); }

    // On sauvegarde le log dans MongoDB
    await Log.create({ username: user.username, ip, country });

    // On crée la session
    const token = crypto.randomBytes(16).toString('hex');
    await Session.create({ token, username: user.username, role: user.role });
    
    res.json({ token, role: user.role, username: user.username });
});

app.post('/api/admin/stats', authenticate, (req, res) => {
    res.json({ rooms: rooms.size });
});

app.post('/api/admin/add-song', authenticate, async (req, res) => {
    const { title, artist, decade, youtubeUrl } = req.body;
    let videoId = null;
    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/;
    const match = youtubeUrl.match(regExp);
    
    if (match && match[2].length === 11) videoId = match[2];
    else return res.status(400).json({ error: 'Lien YouTube invalide' });

    try {
        await Song.create({ title, artist, decade, youtubeId: videoId, startAt: 15 });
        res.json({ success: true, message: 'Chanson ajoutée !' });
    } catch (e) { res.status(500).json({ error: 'Erreur de sauvegarde' }); }
});

app.post('/api/admin/list-songs', authenticate, async (req, res) => {
    const songs = await Song.find();
    res.json(songs);
});

app.post('/api/admin/delete-song', authenticate, async (req, res) => {
    const { songId } = req.body;
    try {
        await Song.findByIdAndDelete(songId);
        res.json({ success: true, message: 'Musique supprimée.' });
    } catch (e) { res.status(500).json({ error: 'Erreur.' }); }
});

app.post('/api/admin/create-user', authenticate, isRoot, async (req, res) => {
    const { newUsername, newPassword } = req.body;
    if (await Admin.findOne({ username: newUsername })) return res.status(400).json({ error: 'Existe déjà.' });

    const hashedPassword = bcrypt.hashSync(newPassword, 10);
    await Admin.create({ username: newUsername, password: hashedPassword, role: "admin" });
    res.json({ success: true, message: `Admin ${newUsername} créé !` });
});

// 👇 NOUVELLE ROUTE : Récupérer les logs (Root uniquement)
app.post('/api/admin/logs', authenticate, isRoot, async (req, res) => {
    const logs = await Log.find().sort({ date: -1 }).limit(50); // Les 50 dernières
    res.json(logs);
});

// --- LOGIQUE DU JEU (SOCKET.IO) ---
// (Inchangé)
io.on('connection', (socket) => {
  socket.on('createRoom', ({ playerName, decade }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    rooms.set(roomId, { players: new Map(), currentSong: null, buzzedPlayerId: null, usedSongIds: new Set(), decade });
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId), decade: room.decade });
  });

  socket.on('joinRoom', ({ roomId, playerName }) => {
    if (!rooms.has(roomId)) return socket.emit('errorMsg', 'Salle introuvable.');
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId), decade: room.decade });
  });

  socket.on('startNewSong', async (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const allSongs = await Song.find({ decade: room.decade });
    const availableSongs = allSongs.filter(s => !room.usedSongIds.has(s._id.toString()));
    if (availableSongs.length === 0) return io.to(roomId).emit('gameOver', `Plus de chansons pour les années ${room.decade} !`);
    const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
    room.usedSongIds.add(song._id.toString());
    room.currentSong = song;
    room.buzzedPlayerId = null;
    io.to(roomId).emit('newSong', { youtubeId: song.youtubeId, startAt: song.startAt, duration: 20 });
  });

  socket.on('buzz', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.buzzedPlayerId) return;
    room.buzzedPlayerId = socket.id;
    io.to(roomId).emit('playerBuzzed', room.players.get(socket.id).name);
  });

  socket.on('submitAnswer', ({ roomId, answer }) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    const guess = answer.trim().toLowerCase();
    const title = room.currentSong.title.toLowerCase();
    const artist = room.currentSong.artist.toLowerCase().split(' ft.')[0].split(' feat.')[0].trim();
    const isCorrect = (guess === title || guess === artist || title.includes(guess) || artist.includes(guess));
    const buzzedPlayer = room.players.get(room.buzzedPlayerId);
    if (isCorrect && buzzedPlayer) {
      buzzedPlayer.score += 1;
      io.to(roomId).emit('songRevealed', { correct: true, song: room.currentSong, playerName: buzzedPlayer.name, players: getPlayersList(roomId) });
    } else {
      io.to(roomId).emit('songRevealed', { correct: false, song: room.currentSong, playerName: buzzedPlayer ? buzzedPlayer.name : 'Personne', players: getPlayersList(roomId) });
    }
    room.currentSong = null;
    room.buzzedPlayerId = null;
  });

  socket.on('revealAnswer', (roomId) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    io.to(roomId).emit('songRevealed', { correct: null, song: room.currentSong, playerName: null, players: getPlayersList(roomId) });
    room.currentSong = null;
    room.buzzedPlayerId = null;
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
  return Array.from(room.players.values()).map(p => ({ name: p.name, score: p.score }));
}

const PORT = process.env.PORT || 3000;
mongoose.connection.on('connected', () => {
    server.listen(PORT, '0.0.0.0', () => console.log(`Serveur en écoute sur le port ${PORT}`));
});
