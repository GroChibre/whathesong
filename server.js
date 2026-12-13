const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// Base de données de chansons (tu peux en ajouter autant que tu veux)
const SONGS = [
  { id: '1', title: 'Never Gonna Give You Up', artist: 'Rick Astley', youtubeId: 'dQw4w9WgXcQ', startAt: 20 },
  { id: '2', title: 'Despacito', artist: 'Luis Fonsi', youtubeId: 'kJQP7kiw5Fk', startAt: 30 },
  { id: '3', title: 'Bohemian Rhapsody', artist: 'Queen', youtubeId: 'fJ9rUzIMcZQ', startAt: 45 },
  // ... Ajoute les tiennes
];

// Stockage en mémoire des salles de jeu
// Structure : { roomId: { players: Map(socketId -> {name, score}), currentSong, buzzedPlayerId, usedSongIds: Set } }
const rooms = new Map();

io.on('connection', (socket) => {
  console.log('Nouveau joueur connecté:', socket.id);

  // --- Créer une salle ---
  socket.on('createRoom', ({ playerName }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    rooms.set(roomId, {
      players: new Map(),
      currentSong: null,
      buzzedPlayerId: null,
      usedSongIds: new Set(),
    });
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    socket.emit('roomCreated', { roomId, players: getPlayersList(roomId) });
    console.log(`Salle ${roomId} créée par ${playerName}`);
  });

  // --- Rejoindre une salle ---
  socket.on('joinRoom', ({ roomId, playerName }) => {
    if (!rooms.has(roomId)) {
      return socket.emit('errorMsg', 'Cette salle n\'existe pas.');
    }
    const room = rooms.get(roomId);
    room.players.set(socket.id, { name: playerName, score: 0 });
    socket.join(roomId);
    // Prévenir tout le monde
    io.to(roomId).emit('playerListUpdated', getPlayersList(roomId));
    socket.emit('roomJoined', { roomId, players: getPlayersList(roomId) });
    console.log(`${playerName} a rejoint la salle ${roomId}`);
  });

  // --- Lancer une nouvelle chanson (action de l'hôte ou de n'importe qui) ---
  socket.on('startNewSong', (roomId) => {
    const room = rooms.get(roomId);
    if (!room) return;

    // Choisir une chanson non utilisée
    const availableSongs = SONGS.filter(s => !room.usedSongIds.has(s.id));
    if (availableSongs.length === 0) {
      return io.to(roomId).emit('gameOver', 'Toutes les chansons ont été jouées !');
    }
    const song = availableSongs[Math.floor(Math.random() * availableSongs.length)];
    room.usedSongIds.add(song.id);
    room.currentSong = song;
    room.buzzedPlayerId = null; // Réinitialiser le buzz

    // Envoyer la chanson à tous les joueurs de la salle
    io.to(roomId).emit('newSong', {
      youtubeId: song.youtubeId,
      startAt: song.startAt,
      duration: 20, // Durée de l'extrait
    });
  });

  // --- Un joueur buzz ---
  socket.on('buzz', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.buzzedPlayerId) return; // Si déjà quelqu'un a buzzé
    room.buzzedPlayerId = socket.id;
    const player = room.players.get(socket.id);
    // Informer tout le monde que ce joueur a le buzz
    io.to(roomId).emit('playerBuzzed', player.name);
  });

  // --- Un joueur valide sa réponse (ou l'hôte) ---
  socket.on('submitAnswer', ({ roomId, answer }) => {
    const room = rooms.get(roomId);
    if (!room || !room.currentSong) return;

    const isCorrect = answer.trim().toLowerCase() === room.currentSong.title.toLowerCase();
    const buzzedPlayer = room.players.get(room.buzzedPlayerId);

    if (isCorrect && buzzedPlayer) {
      // Incrémenter le score
      buzzedPlayer.score += 1;
      // Révéler la réponse à tout le monde
      io.to(roomId).emit('songRevealed', {
        correct: true,
        song: room.currentSong,
        playerName: buzzedPlayer.name,
        players: getPlayersList(roomId), // Mettre à jour les scores
      });
    } else {
      // Mauvaise réponse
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

  // --- Révéler la réponse sans buzz (bouton "Passer") ---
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

  // --- Déconnexion ---
  socket.on('disconnect', () => {
    for (const [roomId, room] of rooms.entries()) {
      if (room.players.has(socket.id)) {
        room.players.delete(socket.id);
        if (room.players.size === 0) {
          rooms.delete(roomId);
          console.log(`Salle ${roomId} supprimée (vide).`);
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
  console.log(`Serveur de blind test en écoute sur http://localhost:${PORT}`);
});