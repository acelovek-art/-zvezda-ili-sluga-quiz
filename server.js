const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const fs = require("fs");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
const questions = JSON.parse(fs.readFileSync(path.join(__dirname, "questions.json"), "utf8"));
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/health", (_req, res) => res.json({ ok: true, service: "zvezda-quiz" }));

function makeCode() {
  let code;
  do { code = String(Math.floor(100000 + Math.random() * 900000)); }
  while (rooms.has(code));
  return code;
}
function publicQuestion(q, index) {
  return { index, total: questions.length, q: q.q, a: q.a, level: q.l, multi: !!q.m, round: index < 20 ? "РАУНД 1 · ЗВЕЗДА ИЛИ СЛУГА?" : "РАУНД 2 · ЗНАНИЕ БИБЛЕЙСКИХ СТИХОВ" };
}
function leaderboard(room) {
  return [...room.players.values()]
    .map(p => ({ id: p.id, name: p.name, score: p.score, answered: p.answered }))
    .sort((a,b) => b.score - a.score || a.name.localeCompare(b.name, "ru"));
}
function emitRoom(room) {
  io.to(room.code).emit("room:update", {
    code: room.code, players: leaderboard(room), state: room.state,
    questionIndex: room.questionIndex, answerCount: room.answerCount,
    playerCount: room.players.size
  });
}
function endQuestion(room) {
  if (!room || room.state !== "question") return;
  clearTimeout(room.timer);
  room.state = "reveal";
  const q = questions[room.questionIndex];
  io.to(room.code).emit("question:reveal", {
    correct: q.c, reference: q.r, leaderboard: leaderboard(room)
  });
  emitRoom(room);
}
function startQuestion(room) {
  if (room.questionIndex >= questions.length) {
    room.state = "finished";
    io.to(room.code).emit("game:finished", { leaderboard: leaderboard(room) });
    emitRoom(room);
    return;
  }
  room.state = "question";
  room.answerCount = 0;
  room.players.forEach(p => { p.answered = false; p.selection = []; });
  const q = questions[room.questionIndex];
  room.questionStartedAt = Date.now();
  io.to(room.code).emit("question:new", { ...publicQuestion(q, room.questionIndex), seconds: 25 });
  emitRoom(room);
  room.timer = setTimeout(() => endQuestion(room), 25000);
}

io.on("connection", socket => {
  socket.on("host:create", (_data, cb) => {
    const code = makeCode();
    const room = {
      code, hostId: socket.id, players: new Map(), state: "lobby",
      questionIndex: 0, answerCount: 0, timer: null, questionStartedAt: 0
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.room = code;
    socket.data.role = "host";
    cb?.({ ok: true, code });
    emitRoom(room);
  });

  socket.on("player:join", ({ code, name }, cb) => {
    code = String(code || "").trim();
    name = String(name || "").trim().slice(0, 24);
    const room = rooms.get(code);
    if (!room) return cb?.({ ok: false, error: "Комната не найдена. Проверь PIN-код." });
    if (room.state !== "lobby") return cb?.({ ok: false, error: "Игра уже началась. Подключение закрыто." });
    if (!name) return cb?.({ ok: false, error: "Введи имя или название команды." });
    if (room.players.size >= 50) return cb?.({ ok: false, error: "В комнате уже 50 участников." });
    const duplicate = [...room.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase());
    if (duplicate) name = `${name} ${room.players.size + 1}`;
    room.players.set(socket.id, { id: socket.id, name, score: 0, answered: false, selection: [] });
    socket.join(code);
    socket.data.room = code;
    socket.data.role = "player";
    cb?.({ ok: true, name, code });
    emitRoom(room);
  });

  socket.on("projector:join", ({ code }, cb) => {
    const room = rooms.get(String(code || "").trim());
    if (!room) return cb?.({ ok: false, error: "Комната не найдена." });
    socket.join(room.code);
    socket.data.room = room.code;
    socket.data.role = "projector";
    cb?.({ ok: true, code: room.code, state: room.state, players: leaderboard(room) });
    if (room.state === "question") socket.emit("question:new", { ...publicQuestion(questions[room.questionIndex], room.questionIndex), seconds: 25 });
    if (room.state === "reveal") socket.emit("question:reveal", { correct: questions[room.questionIndex].c, reference: questions[room.questionIndex].r, leaderboard: leaderboard(room) });
  });

  socket.on("host:start", (_data, cb) => {
    const room = rooms.get(socket.data.room);
    if (!room || room.hostId !== socket.id) return cb?.({ ok: false, error: "Нет доступа ведущего." });
    if (room.state !== "lobby") return cb?.({ ok: false, error: "Игра уже запущена." });
    if (room.players.size === 0) return cb?.({ ok: false, error: "Сначала дождись хотя бы одного участника." });
    room.questionIndex = 0;
    cb?.({ ok: true });
    startQuestion(room);
  });

  socket.on("player:answer", ({ answers }, cb) => {
    const room = rooms.get(socket.data.room);
    const player = room?.players.get(socket.id);
    if (!room || !player || room.state !== "question") return cb?.({ ok: false, error: "Сейчас нельзя отправить ответ." });
    if (player.answered) return cb?.({ ok: false, error: "Ответ уже принят." });
    const q = questions[room.questionIndex];
    const selected = [...new Set((Array.isArray(answers) ? answers : []).map(Number))].filter(n => Number.isInteger(n) && n >= 0 && n < q.a.length).sort();
    if (!selected.length) return cb?.({ ok: false, error: "Выбери хотя бы один вариант." });
    player.answered = true;
    player.selection = selected;
    room.answerCount++;
    const correct = selected.length === q.c.length && selected.every((v, i) => v === [...q.c].sort()[i]);
    if (correct) {
      const elapsed = Date.now() - room.questionStartedAt;
      player.score += 700 + Math.max(0, Math.round(300 * (1 - elapsed / 25000)));
    }
    cb?.({ ok: true, correct });
    io.to(room.hostId).emit("host:answer-count", { answerCount: room.answerCount, playerCount: room.players.size });
    emitRoom(room);
    if (room.answerCount >= room.players.size) endQuestion(room);
  });

  socket.on("host:next", (_data, cb) => {
    const room = rooms.get(socket.data.room);
    if (!room || room.hostId !== socket.id) return cb?.({ ok: false, error: "Нет доступа ведущего." });
    if (room.state !== "reveal") return cb?.({ ok: false, error: "Сначала завершите текущий вопрос." });
    room.questionIndex++;
    cb?.({ ok: true });
    startQuestion(room);
  });

  socket.on("host:end", (_data, cb) => {
    const room = rooms.get(socket.data.room);
    if (!room || room.hostId !== socket.id) return cb?.({ ok: false, error: "Нет доступа ведущего." });
    clearTimeout(room.timer);
    room.state = "finished";
    io.to(room.code).emit("game:finished", { leaderboard: leaderboard(room) });
    emitRoom(room);
    cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    const code = socket.data.room;
    const room = rooms.get(code);
    if (!room) return;
    if (room.hostId === socket.id) {
      clearTimeout(room.timer);
      io.to(code).emit("room:closed");
      rooms.delete(code);
      return;
    }
    if (room.players.delete(socket.id)) emitRoom(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Quiz server listening on ${PORT}`));
