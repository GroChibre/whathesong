const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json()); // Pour lire les données du formulaire admin
app.use(express.static(path.join(__dirname, 'Public')));

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";
const SONGS_FILE = path.join(__dirname, 'songs.json');

// 🎵 LA PLAYLIST
const SONGS = [
  // --- ANNÉES 80 ---
  { id: '80_1', title: 'Take On Me', artist: 'a-ha', decade: '80', youtubeId: 'djV11Xbc914', startAt: 15 },
  { id: '80_2', title: 'Billie Jean', artist: 'Michael Jackson', decade: '80', youtubeId: 'Zi_XLOBDo_Y', startAt: 20 },
  { id: '80_3', title: 'Sweet Dreams', artist: 'Eurythmics', decade: '80', youtubeId: 'qeMFqkcPYcg', startAt: 10 },
  
  // --- ANNÉES 90 ---
  { id: '90_1', title: '...Baby One More Time', artist: 'Britney Spears', decade: '90', youtubeId: 'C-u5WLJ9Yk4', startAt: 10 },
  { id: '90_2', title: 'Wonderwall', artist: 'Oasis', decade: '90', youtubeId: 'bx1Bh8ZvH84', startAt: 30 },
  { id: '90_3', title: 'Wannabe', artist: 'Spice Girls', decade: '90', youtubeId: 'gJLIiF15wjQ', startAt: 15 },
  
  // --- ANNÉES 2000 ---
  { id: '00_1', title: 'Seven Nation Army', artist: 'The White Stripes', decade: '2000', youtubeId: '0J2QdDbelmY', startAt: 10 },
  { id: '00_2', title: 'Crazy in Love', artist: 'Beyoncé', decade: '2000', youtubeId: 'ViwtNLUqkMY', startAt: 5 },
  { id: '00_3', title: 'Toxic', artist: 'Britney Spears', decade: '2000', youtubeId: 'LOZuxwVk7TU', startAt: 15 },
  
  // --- ANNÉES 2010 ---
  { id: '10_1', title: 'Uptown Funk', artist: 'Mark Ronson ft. Bruno Mars', decade: '2010', youtubeId: 'OPf0YbXqDm0', startAt: 25 },
  { id: '10_2', title: 'Get Lucky', artist: 'Daft Punk', decade: '2010', youtubeId: '5NV6Rdv1a3I', startAt: 20 },
  { id: '10_3', title: 'Shape of You', artist: 'Ed Sheeran', decade: '2010', youtubeId: 'JGwWNGJdvx8', startAt: 25 },
];
// Charger les chansons ajoutées via l'admin (si le fichier existe)
if (fs.existsSync(SONGS_FILE)) {
    try {
        const customSongs = JSON.parse(fs.readFileSync(SONGS_FILE, 'utf8'));
        SONGS = SONGS.concat(customSongs);
    } catch (e) {
        console.error("Erreur de lecture du fichier songs.json", e);
    }
}

const rooms = new Map();

// --- ROUTES ADMIN ---
// Route pour récupérer les stats (salles actives)
app.post('/api/admin/stats', (req, res) => {
    if (req.body.password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Mot de passe incorrect' });
    res.json({ rooms: rooms.size });
});

// Route pour ajouter une chanson
app.post('/api/admin/add-song', (req, res) => {
    if (req.body.password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Mot de passe incorrect' });

    const { title, artist, decade, youtubeUrl } = req.body;

    // Extraire l'ID YouTube depuis l'URL
    let videoId = null;
    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/;
    const match = youtubeUrl.match(regExp);
    if (match && match[2].length === 11) {
        videoId = match[2];
    } else {
        return res.status(400).json({ error: 'Lien YouTube invalide' });
    }

    const newSong = {
        id: 'custom_' + Date.now(),
        title,
        artist,
        decade,
        youtubeId: videoId,
        startAt: 15 // On met un startAt par défaut à 15s
    };

    SONGS.push(newSong);

    // Sauvegarder dans le fichier songs.json
    try {
        const customSongs = SONGS.filter(s => s.id.startsWith('custom_'));
        fs.writeFileSync(SONGS_FILE, JSON.stringify(customSongs, null, 2));
        res.json({ success: true, message: 'Chanson ajoutée avec succès !' });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: 'Erreur lors de la sauvegarde' });
    }
});


// --- LOGIQUE DU JEU (SOCKET.IO) ---
io.on('connection', (socket) => {
  // ... (Le code des sockets reste exactement le même qu'avant)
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
