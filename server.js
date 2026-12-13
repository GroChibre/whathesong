const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'Public')));

// 🎵 LA PLAYLIST (J'ai mis des exemples pour chaque décennie)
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
  
  // 👇 AJOUTE TES CHANSONS ICI EN RESPECTANT LE FORMAT 👇
];

const rooms = new Map();

io.on('connection', (socket) => {
  console.log('Nouveau joueur connecté:', socket.id);

  socket.on('createRoom', ({ playerName }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    rooms.set(roomId, {
      players: new Map(),
      currentSong: null,
      buzzedPlayerId: null,
      usedSongIds: new Set(), // On garde une trace globale des chansons jouées
      currentDecade: null // On mémorise la décennie en cours
    });
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId) });
  });

  socket.on('joinRoom', ({ roomId, playerName }) => {
    if (!rooms.has(roomId)) {
      return socket.emit('errorMsg', 'Cette salle n\'existe pas.');
    }
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId) });
  });

  // --- Lancer une chanson selon la décennie ---
  socket.on('startNewSong', ({ roomId, decade }) => {
    const room = rooms.get(roomId);
    if (!room) return;

    // Si on change de décennie, on "nettoie" les chansons déjà jouées pour cette nouvelle décennie
    if (room.currentDecade !== decade) {
      room.currentDecade = decade;
      // On retire de la liste "usedSongIds" toutes les chansons de l'ancienne décennie
      // pour qu'elles soient à nouveau disponibles si on y retourne plus tard.
      const songsOfNewDecade = SONGS.filter(s => s.decade === decade).map(s => s.id);
      room.usedSongIds = new Set([...room.usedSongIds].filter(id => !songsOfNewDecade.includes(id)));
    }

    // Filtrer par décennie ET non jouées
    const availableSongs = SONGS.filter(s => 
      s.decade === decade && !room.usedSongIds.has(s.id)
    );

    if (availableSongs.length === 0) {
      return io.to(roomId).emit('gameOver', `Toutes les chansons des années ${decade} ont été jouées ! Change de décennie.`);
    }
    
    const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
    room.usedSongIds.add(song.id);
    room.currentSong = song;
    room.buzzedPlayerId = null;

    io.to(roomId).emit('newSong', {
      youtubeId: song.youtubeId,
      startAt: song.startAt,
      duration: 20,
    });
  });

  socket.on('buzz', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.buzzedPlayerId) return;
    room.buzzedPlayerId = socket.id;
    const player = room.players.get(socket.id);
    io.to(roomId).emit('playerBuzzed', player.name);
  });

  socket.on('submitAnswer', ({ roomId, answer }) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;

    const isCorrect = answer.trim().toLowerCase() === room.currentSong.title.toLowerCase();
    const buzzedPlayer = room.players.get(room.buzzedPlayerId);

    if (isCorrect && buzzedPlayer) {
      buzzedPlayer.score += 1;
      io.to(roomId).emit('songRevealed', {
        correct: true,
        song: room.currentSong,
        playerName: buzzedPlayer.name,
        players: getPlayersList(roomId),
      });
    } else {
      io.to(roomId).emit('songRevealed', {
        correct: false,
        song: room.currentSong,
        playerName: buzzedPlayer ? buzzedPlayer.name : 'Personne',
        players: getPlayersList(roomId),
      });
    }
    room.currentSong = null;
    room.buzzedPlayerId = null;
  });

  socket.on('revealAnswer', (roomId) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;
    io.to(roomId).emit('songRevealed', {
      correct: null,
      song: room.currentSong,
      playerName: null,
      players: getPlayersList(roomId),
    });
    room.currentSong = null;
    room.buzzedPlayerId = null;
  });

  socket.on('disconnect', () => {
    for (const [roomId, room] of rooms.entries()) {
      if (room.players.has(socket.id)) {
        room.players.delete(socket.id);
        if (room.players.size === 0) {
          rooms.delete(roomId);
        } else {
          io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
        }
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
server.listen(PORT, () => {
  console.log(`Serveur en écoute sur http://localhost:${PORT}`);
});
