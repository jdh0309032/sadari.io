const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Glitch 등의 환경에서 정적 파일을 제대로 찾도록 설정
app.use(express.static(path.join(__dirname, '')));

// 메인 페이지 라우팅 (혹시 index.html을 못 찾을 경우를 대비)
app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

const rooms = {};
let highScores = []; 

const RUNG_GAP = 80;

function generateRoomCode() {
    return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function updateHighScores(name, score, color) {
    const existing = highScores.find(h => h.name === name);
    if (existing) {
        if (score > existing.score) existing.score = score;
    } else {
        highScores.push({ name, score, color });
    }
    highScores.sort((a, b) => b.score - a.score);
    if (highScores.length > 5) highScores = highScores.slice(0, 5);
    io.emit('updateHighScores', highScores);
}

// 게임 루프
setInterval(() => {
    for (const code in rooms) {
        const room = rooms[code];
        
        if (room.status !== 'playing') continue;

        const allEntities = [...Object.values(room.players), ...room.ai];
        const livePositions = [];

        allEntities.forEach(p => {
            if (!p.dead) livePositions.push(p.row * RUNG_GAP);
        });

        if (livePositions.length === 0) {
            room.status = 'ended';
            io.to(code).emit('gameOver', { winner: 'LAVA' });
            continue;
        }

        // 용암 로직
        livePositions.sort((a, b) => a - b); 
        let targetIndex = livePositions.length >= 2 ? 1 : 0;
        const targetLavaY = livePositions[targetIndex] - 400;
        const dist = targetLavaY - room.lavaY;

        let speed = 0;
        if (dist > 0) {
            speed = 3.0 + (dist * 0.02); 
        } else {
            speed = 2.0;
        }
        if(speed > 12.0) speed = 12.0;
        
        room.lavaY += speed;

        allEntities.forEach((p, idx) => {
            if (!p.dead && (p.row * RUNG_GAP) < room.lavaY) {
                p.dead = true;
                const pId = p.id ? p.id : idx; 
                const isAI = !p.id;
                
                if (!isAI) updateHighScores(p.name, p.row, p.color);

                io.to(code).emit('playerDied', { id: pId, isAI: isAI, x: p.col, y: room.lavaY });
            }
        });

        // 배틀로얄 승리 체크 (1명 남았을 때)
        const survivors = allEntities.filter(p => !p.dead);
        const totalStartCount = room.ai.length + Object.keys(room.players).length;
        if (totalStartCount > 1 && survivors.length === 1) {
            const winner = survivors[0];
            room.status = 'ended';
            if (winner.id) updateHighScores(winner.name, winner.row, winner.color);
            io.to(code).emit('gameOver', { winner: winner.name || "AI", color: winner.color });
            continue;
        }

        updateAI(room);

        io.to(code).emit('update', {
            players: room.players,
            ai: room.ai,
            lavaY: room.lavaY
        });
    }
}, 1000 / 60);

function updateAI(room) {
    const now = Date.now();
    room.ai.forEach(bot => {
        if (bot.dead) return;
        if (now < bot.nextAction) return;
        bot.nextAction = now + (Math.random() * 150 + 100);
        
        const panic = (bot.row * RUNG_GAP) - room.lavaY < 300;
        const nextKey = `${bot.col}-${bot.row + 1}`;
        const blocked = room.brokenRungs.has(nextKey);

        if (blocked) {
            let dir = Math.random() < 0.5 ? -1 : 1;
            if (bot.col + dir >= 0 && bot.col + dir < room.ladderCount) bot.col += dir;
        } else {
            let rand = Math.random();
            if (panic) {
                if (rand < 0.95) bot.row++; 
                else {
                    let dir = Math.random() < 0.5 ? -1 : 1;
                    if (bot.col + dir >= 0 && bot.col + dir < room.ladderCount) bot.col += dir;
                }
            } else {
                if (rand < 0.85) bot.row++;
                else if (rand < 0.95) {
                    let dir = Math.random() < 0.5 ? -1 : 1;
                    if (bot.col + dir >= 0 && bot.col + dir < room.ladderCount) bot.col += dir;
                } else {
                    let targetRow = bot.row + 1;
                    let k = `${bot.col}-${targetRow}`;
                    if (!room.brokenRungs.has(k)) {
                        room.brokenRungs.add(k);
                        io.to(room.code).emit('rungBroken', { col: bot.col, row: targetRow });
                    }
                }
            }
        }
    });
}

io.on('connection', (socket) => {
    socket.emit('updateHighScores', highScores);

    socket.on('createRoom', (data) => {
        const code = generateRoomCode();
        rooms[code] = {
            code: code,
            players: {}, ai: [], brokenRungs: new Set(),
            lavaY: -500, status: 'waiting', host: socket.id, ladderCount: 4
        };
        socket.join(code);
        rooms[code].players[socket.id] = { id: socket.id, name: data.name, color: data.color, col: 0, row: 10, dead: false };
        socket.emit('roomJoined', { code: code, isHost: true });
        io.to(code).emit('updateLobby', Object.values(rooms[code].players));
    });

    socket.on('joinRoom', (data) => {
        const code = data.code.toUpperCase();
        if (!rooms[code] || rooms[code].status !== 'waiting') {
            socket.emit('errorMsg', '입장 불가'); return;
        }
        socket.join(code);
        rooms[code].players[socket.id] = { id: socket.id, name: data.name, color: data.color, col: 0, row: 10, dead: false };
        socket.emit('roomJoined', { code: code, isHost: false });
        io.to(code).emit('updateLobby', Object.values(rooms[code].players));
    });

    socket.on('startGame', (data) => {
        const room = Object.values(rooms).find(r => r.host === socket.id);
        if (!room) return;
        
        room.brokenRungs.clear();
        room.lavaY = -500;
        
        const aiCount = parseInt(data.aiCount);
        const pCount = Object.keys(room.players).length;
        room.ladderCount = Math.max(2, pCount + aiCount);

        let idx = 0;
        for (let id in room.players) {
            room.players[id].col = idx % room.ladderCount;
            room.players[id].row = 10;
            room.players[id].dead = false;
            idx++;
        }
        room.ai = [];
        for (let i = 0; i < aiCount; i++) {
            room.ai.push({ col: idx % room.ladderCount, row: 10, dead: false, color: `hsl(${Math.random()*360},70%,60%)`, nextAction: 0 });
            idx++;
        }

        io.to(room.code).emit('gameInit', { ladderCount: room.ladderCount, players: room.players, ai: room.ai });
        room.status = 'countdown';

        let count = 3;
        const timer = setInterval(() => {
            io.to(room.code).emit('countdown', count);
            count--;
            if (count < 0) {
                clearInterval(timer);
                room.status = 'playing'; 
                io.to(room.code).emit('gameStartReal');
            }
        }, 1000);
    });

    socket.on('action', (data) => {
        let roomCode = null;
        for(let code in rooms) { if(rooms[code].players[socket.id]) { roomCode = code; break; } }
        if (!roomCode) return;
        const room = rooms[roomCode];
        const p = room.players[socket.id];
        
        if (!p || p.dead || room.status !== 'playing') return;

        if (data.type === 'moveUp') {
            const nextKey = `${p.col}-${p.row + 1}`;
            if (room.brokenRungs.has(nextKey)) socket.emit('blocked');
            else p.row++;
        } else if (data.type === 'moveSide') {
            let nextCol = p.col + data.dir;
            if (nextCol >= 0 && nextCol < room.ladderCount) p.col = nextCol;
        } else if (data.type === 'break') {
            const targetRow = p.row + 1;
            const key = `${p.col}-${targetRow}`;
            if (!room.brokenRungs.has(key)) {
                room.brokenRungs.add(key);
                io.to(roomCode).emit('rungBroken', { col: p.col, row: targetRow });
            }
        }
    });

    socket.on('disconnect', () => {
        for (let code in rooms) {
            if (rooms[code].players[socket.id]) {
                const p = rooms[code].players[socket.id];
                if(rooms[code].status === 'playing' && !p.dead) {
                    updateHighScores(p.name, p.row, p.color);
                }
                delete rooms[code].players[socket.id];
                io.to(code).emit('updateLobby', Object.values(rooms[code].players));
                if (Object.keys(rooms[code].players).length === 0) delete rooms[code];
                break;
            }
        }
    });
});

// ★ Glitch에서 제공하는 포트 사용 (가장 중요)
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
});