const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs'); // Pour hacher les mots de passe
const crypto = require('crypto');   // Pour générer des tokens

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'Public')));

const SONGS_FILE = path.join(__dirname, 'songs.json');
const ADMINS_FILE = path.join(__dirname, 'admins.json');
let sessions = new Map(); // Stocke les tokens de connexion (Token -> Utilisateur)

// --- INITIALISATION DES ADMINS ---
let admins = [];
if (fs.existsSync(ADMINS_FILE)) {
    admins = JSON.parse(fs.readFileSync(ADMINS_FILE, 'utf8'));
} else {
    // Création du compte Root par défaut si le fichier n'existe pas
    const hashedPassword = bcrypt.hashSync("root123", 10);
    admins = [{ username: "root", password: hashedPassword, role: "root" }];
    fs.writeFileSync(ADMINS_FILE, JSON.stringify(admins, null, 2));
    console.log("⚠️ Compte Root créé : root / root123");
}

// --- INITIALISATION DES CHANSONS ---
let SONGS = [
  { id: '80_1', title: 'Take On Me', artist: 'a-ha', decade: '80', youtubeId: 'djV11Xbc914', startAt: 15 },
  { id: '90_1', title: '...Baby One More Time', artist: 'Britney Spears', decade: '90', youtubeId: 'C-u5WLJ9Yk4', startAt: 10 },
  { id: '00_1', title: 'Seven Nation Army', artist: 'The White Stripes', decade: '2000', youtubeId: '0J2QdDbelmY', startAt: 10 },
  { id: '10_1', title: 'Uptown Funk', artist: 'Mark Ronson ft. Bruno Mars', decade: '2010', youtubeId: 'OPf0YbXqDm0', startAt: 25 },
];
if (fs.existsSync(SONGS_FILE)) {
    SONGS = SONGS.concat(JSON.parse(fs.readFileSync(SONGS_FILE, 'utf8')));
}

const rooms = new Map();

// --- MIDDLEWARES DE SÉCURITÉ ---
function authenticate(req, res, next) {
    const token = req.headers['authorization'];
    if (!token || !sessions.has(token)) return res.status(401).json({ error: 'Non autorisé. Reconnecte-toi.' });
    req.user = sessions.get(token);
    next();
}

function isRoot(req, res, next) {
    if (req.user.role !== 'root') return res.status(403).json({ error: 'Accès réservé au compte Root.' });
    next();
}

// --- ROUTES API ADMIN ---

// 1. Connexion
app.post('/api/admin/login', (req, res) => {
    const { username, password } = req.body;
    const user = admins.find(u => u.username === username);
    
    if (!user || !bcrypt.compareSync(password, user.password)) {
        return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
    }

    // Générer un token de session unique
    const token = crypto.randomBytes(16).toString('hex');
    sessions.set(token, { username: user.username, role: user.role });
    res.json({ token, role: user.role, username: user.username });
});

// 2. Stats
app.post('/api/admin/stats', authenticate, (req, res) => {
    res.json({ rooms: rooms.size });
});

// 3. Ajouter une chanson
app.post('/api/admin/add-song', authenticate, (req, res) => {
    const { title, artist, decade, youtubeUrl } = req.body;
    let videoId = null;
    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/;
    const match = youtubeUrl.match(regExp);
    
    if (match && match[2].length === 11) videoId = match[2];
    else return res.status(400).json({ error: 'Lien YouTube invalide' });

    const newSong = { id: 'custom_' + Date.now(), title, artist, decade, youtubeId: videoId, startAt: 15 };
    SONGS.push(newSong);

    try {
        const customSongs = SONGS.filter(s => s.id.startsWith('custom_'));
        fs.writeFileSync(SONGS_FILE, JSON.stringify(customSongs, null, 2));
        res.json({ success: true, message: 'Chanson ajoutée !' });
    } catch (e) {
        res.status(500).json({ error: 'Erreur de sauvegarde' });
    }
});

// 4. Créer un Admin (Seulement Root)
app.post('/api/admin/create-user', authenticate, isRoot, (req, res) => {
    const { newUsername, newPassword } = req.body;
    
    if (admins.find(u => u.username === newUsername)) {
        return res.status(400).json({ error: 'Cet identifiant existe déjà.' });
    }

    const hashedPassword = bcrypt.hashSync(newPassword, 10);
    admins.push({ username: newUsername, password: hashedPassword, role: "admin" });
    
    try {
        fs.writeFileSync(ADMINS_FILE, JSON.stringify(admins, null, 2));
        res.json({ success: true, message: `Admin ${newUsername} créé !` });
    } catch (e) {
        res.status(500).json({ error: 'Erreur lors de la création.' });
    }
});

// --- LOGIQUE DU JEU (SOCKET.IO) ---
// (Inchangé, je le remets pour que tu puisses copier-coller tout le fichier)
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
    if (!rooms.has(roomId)) return socket.emit('errorMsg', 'Cette salle n\'existe pas.');
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId), decade: room.decade });
  });

  socket.on('startNewSong', (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const availableSongs = SONGS.filter(s => s.decade === room.decade && !room.usedSongIds.has(s.id));
    if (availableSongs.length === 0) return io.to(roomId).emit('gameOver', `Toutes les chansons des années ${room.decade} ont été jouées !`);
    
    const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
    room.usedSongIds.add(song.id);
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
server.listen(PORT, () => console.log(`Serveur sur http://localhost:${PORT}`));
