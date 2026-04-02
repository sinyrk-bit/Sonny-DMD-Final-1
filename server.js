const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";
const MAX_PLAYERS = 4;
const SUITS = [
  "gold", "sword", "map", "key", "chest",
  "cannon", "anchor", "hook", "oracle", "kraken", "mermaid"
];
const SUIT_LABEL = {
  gold: "Gold", sword: "Sword", map: "Map", key: "Key", chest: "Chest",
  cannon: "Cannon", anchor: "Anchor", hook: "Hook", oracle: "Oracle", kraken: "Kraken", mermaid: "Mermaid"
};
const THEME = {
  gold: "linear-gradient(180deg,#fcd34d,#92400e)",
  sword: "linear-gradient(180deg,#cbd5e1,#334155)",
  map: "linear-gradient(180deg,#f5deb3,#8b5a2b)",
  key: "linear-gradient(180deg,#fde68a,#a16207)",
  chest: "linear-gradient(180deg,#b45309,#451a03)",
  cannon: "linear-gradient(180deg,#64748b,#0f172a)",
  anchor: "linear-gradient(180deg,#38bdf8,#1e3a8a)",
  hook: "linear-gradient(180deg,#f59e0b,#78350f)",
  oracle: "linear-gradient(180deg,#a78bfa,#4c1d95)",
  kraken: "linear-gradient(180deg,#ec4899,#831843)",
  mermaid: "linear-gradient(180deg,#22d3ee,#0f766e)"
};

const rooms = {};

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) {
    const start = suit === "mermaid" ? 4 : 2;
    const end = suit === "mermaid" ? 9 : 7;
    for (let value = start; value <= end; value++) deck.push({ suit, value, id: uuidv4() });
  }
  return shuffle(deck);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function drawInitialDiscard(deck) {
  const discard = [];
  for (const suit of SUITS) {
    const idx = deck.findIndex(c => c.suit === suit && c.value === (suit === "mermaid" ? 4 : 2));
    discard.push(deck.splice(idx, 1)[0]);
  }
  return discard;
}

function createRoom(hostName) {
  const roomId = uuidv4().slice(0, 6).toUpperCase();
  const deck = makeDeck();
  const discard = drawInitialDiscard(deck);
  rooms[roomId] = {
    id: roomId,
    state: "lobby",
    players: [],
    hostSocketId: null,
    turn: 0,
    deck,
    discard,
    playArea: [],
    pending: null,
    log: [],
    chat: [],
    winner: null,
    winnerTable: []
  };
  return roomId;
}

function avatarFor(name) {
  return `https://api.dicebear.com/9.x/adventurer/svg?seed=${encodeURIComponent(name || "Pirate")}`;
}

function scorePlayer(player) {
  const best = {};
  for (const suit of Object.keys(player.bank)) {
    const top = player.bank[suit][player.bank[suit].length - 1];
    if (top) best[suit] = top.value;
  }
  return Object.values(best).reduce((a, b) => a + b, 0);
}

function roomView(room, socketId) {
  return {
    id: room.id,
    state: room.state,
    inviteLink: `/ ?room=${room.id}`.replace(" ", ""),
    hostSocketId: room.hostSocketId,
    turn: room.turn,
    deckCount: room.deck.length,
    discardCount: room.discard.length,
    playArea: room.playArea,
    pending: room.pending,
    log: room.log.slice(-8),
    chat: room.chat.slice(-40),
    winner: room.winner,
    winnerTable: room.winnerTable,
    you: socketId,
    players: room.players.map((p, idx) => ({
      id: p.id,
      index: idx,
      name: p.name,
      avatar: p.avatar,
      connected: p.connected,
      score: scorePlayer(p),
      bankTop: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards[cards.length - 1] || null])),
      bank: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards.map(card => ({ ...card }))])),
      bankCounts: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards.length])),
      bankTotalCards: Object.values(p.bank).reduce((n, cards) => n + cards.length, 0)
    }))
  };
}

function emitRoom(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  for (const p of room.players) io.to(p.id).emit("state", roomView(room, p.id));
}

function addLog(room, msg) {
  room.log.push(msg);
  room.log = room.log.slice(-50);
}

function ensurePlayer(room, socketId) {
  return room.players.find(p => p.id === socketId);
}

function topBankCard(player, suit) {
  const pile = player.bank[suit];
  return pile && pile.length ? pile[pile.length - 1] : null;
}

function hasBankSuit(player, suit) {
  return !!topBankCard(player, suit);
}

function addToBank(player, card) {
  if (!player.bank[card.suit]) player.bank[card.suit] = [];
  player.bank[card.suit].push(card);
}

function removeTopBankCard(player, suit) {
  if (!player.bank[suit] || !player.bank[suit].length) return null;
  return player.bank[suit].pop();
}

function collectPlayArea(room, player) {
  for (const card of room.playArea) addToBank(player, card);
  room.playArea = [];
  room.pending = null;
}

function discardPlayArea(room) {
  room.discard.push(...room.playArea);
  room.playArea = [];
  room.pending = null;
}

function nextTurn(room) {
  room.pending = null;
  room.playArea = [];
  room.turn = (room.turn + 1) % room.players.length;
}

function currentPlayer(room) {
  return room.players[room.turn];
}

function duplicateSuitInPlay(playArea) {
  const seen = new Set();
  for (const c of playArea) {
    if (seen.has(c.suit)) return true;
    seen.add(c.suit);
  }
  return false;
}

function protectedCardsOnBust(playArea) {
  const anchorIndex = playArea.findIndex(c => c.suit === "anchor");
  if (anchorIndex === -1) return [];
  return playArea.slice(0, anchorIndex);
}

function randomTake(discard, count) {
  const taken = [];
  for (let i = 0; i < count && discard.length; i++) {
    const idx = Math.floor(Math.random() * discard.length);
    taken.push(discard.splice(idx, 1)[0]);
  }
  return taken;
}

function endGameIfNeeded(room) {
  if (room.deck.length > 0) return false;
  room.state = "ended";
  room.winnerTable = room.players
    .map(p => ({ name: p.name, score: scorePlayer(p), avatar: p.avatar }))
    .sort((a, b) => b.score - a.score);
  room.winner = room.winnerTable[0] || null;
  addLog(room, `🏆 ${room.winner?.name || "Niemand"} gewinnt!`);
  return true;
}

function canBank(room) {
  if (room.playArea.length === 0) return false;
  if (room.pending?.type === "kraken") return false;
  if (room.pending && room.pending.required) return false;
  return true;
}

function applyCardEffect(room, player, card) {
  const opponents = room.players.filter(p => p.id !== player.id);

  if (card.suit === "oracle") {
    room.pending = { type: "oraclePeek", peek: room.deck[room.deck.length - 1] || null };
    addLog(room, `🔮 ${player.name} sieht die nächste Karte.`);
    return;
  }

  if (card.suit === "kraken") {
    room.pending = { type: "kraken", remaining: 2, required: true };
    addLog(room, `🐙 ${player.name} muss noch 2 Karten hinzufügen.`);
    return;
  }

  if (card.suit === "map") {
    const options = [];
    const used = new Set();
    while (options.length < 3 && used.size < room.discard.length) {
      const idx = Math.floor(Math.random() * room.discard.length);
      if (used.has(idx)) continue;
      used.add(idx);
      options.push(room.discard[idx]);
    }
    room.pending = { type: "mapChoice", options, required: options.length > 0 };
    addLog(room, `🗺️ ${player.name} darf 1 von ${options.length} Ablagestapel-Karten wählen.`);
    return;
  }

  if (card.suit === "hook") {
    const options = Object.values(player.bank).flat().map(c => ({ ...c }));
    room.pending = { type: "hookChoice", options, required: options.length > 0 };
    addLog(room, `🪝 ${player.name} darf 1 eigene Bank-Karte erneut ausspielen.`);
    return;
  }

  if (card.suit === "cannon") {
    const options = [];
    for (const opp of opponents) {
      for (const suit of Object.keys(opp.bank)) {
        const top = topBankCard(opp, suit);
        if (top) options.push({ ownerId: opp.id, ownerName: opp.name, suit, card: top });
      }
    }
    room.pending = { type: "cannonChoice", options, required: options.length > 0 };
    addLog(room, `💣 ${player.name} darf 1 Karte aus einer gegnerischen Bank abwerfen.`);
    return;
  }

  if (card.suit === "sword") {
    const options = [];
    for (const opp of opponents) {
      for (const suit of Object.keys(opp.bank)) {
        const top = topBankCard(opp, suit);
        if (top && !hasBankSuit(player, suit)) options.push({ ownerId: opp.id, ownerName: opp.name, suit, card: top });
      }
    }
    room.pending = { type: "swordChoice", options, required: options.length > 0 };
    addLog(room, `⚔️ ${player.name} darf 1 fremde Kartenart stehlen, die er noch nicht hat.`);
    return;
  }

  if (card.suit === "key" || card.suit === "chest") {
    addLog(room, `🗝️/🧰 ${player.name} hat ${SUIT_LABEL[card.suit]} gezogen.`);
  }

  if (card.suit === "gold") addLog(room, `💰 ${player.name} hat Gold gezogen.`);
  if (card.suit === "anchor") addLog(room, `⚓ Vor dem Anker gezogene Karten sind gesichert.`);
  if (card.suit === "mermaid") addLog(room, `🧜 Mermaid ist viel wert, hat aber keinen Soforteffekt.`);
}

function resolveBust(room, player) {
  const safe = protectedCardsOnBust(room.playArea);
  const sunk = room.playArea.filter(c => !safe.includes(c));
  for (const c of safe) addToBank(player, c);
  room.discard.push(...sunk);
  addLog(room, `💥 ${player.name} bustet und verliert ${sunk.length} Karte(n). ${safe.length} durch Anker gesichert.`);
  room.playArea = [];
  room.pending = null;
  nextTurn(room);
}

function afterCardResolved(room, player) {
  if (duplicateSuitInPlay(room.playArea)) {
    resolveBust(room, player);
    return;
  }
  if (room.pending?.type === "kraken") {
    room.pending.remaining -= 1;
    if (room.pending.remaining <= 0) room.pending = null;
    else room.pending.required = true;
  }
}

function bankCurrentTurn(room, player) {
  const collectedCount = room.playArea.length;
  const hasKey = room.playArea.some(c => c.suit === "key");
  const hasChest = room.playArea.some(c => c.suit === "chest");
  collectPlayArea(room, player);

  if (hasKey && hasChest) {
    const bonus = randomTake(room.discard, collectedCount);
    for (const c of bonus) addToBank(player, c);
    addLog(room, `🪙 ${player.name} aktiviert Key + Chest und bekommt ${bonus.length} Bonuskarte(n) aus dem Ablagestapel.`);
  }

  addLog(room, `✅ ${player.name} bankt ${collectedCount} Karte(n).`);
  endGameIfNeeded(room);
  if (room.state !== "ended") nextTurn(room);
}

app.get("/", (_, res) => {
  res.type("html").send(`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Dead Man's Draw Online</title>
<style>
:root{
  --bg:#050b16;
  --bg2:#091427;
  --panel:rgba(10,18,34,.72);
  --panel2:rgba(14,24,44,.85);
  --line:rgba(91,138,255,.22);
  --line2:rgba(128,217,255,.28);
  --text:#edf4ff;
  --muted:#8ea7c7;
  --blue:#4cc9ff;
  --cyan:#67e8f9;
  --violet:#9b8cff;
  --gold:#ffbf3c;
  --orange:#ff8a00;
  --ok:#2ee6a6;
  --danger:#ff5e7e;
}
*{box-sizing:border-box}
html,body{height:100%}
body{
  margin:0;
  color:var(--text);
  font:14px/1.45 Inter,Segoe UI,Arial,sans-serif;
  background:
    radial-gradient(circle at 20% 15%, rgba(76,201,255,.12), transparent 22%),
    radial-gradient(circle at 80% 10%, rgba(155,140,255,.13), transparent 24%),
    radial-gradient(circle at 50% 80%, rgba(0,173,181,.07), transparent 26%),
    linear-gradient(180deg,var(--bg2),var(--bg) 55%);
  overflow-x:hidden;
}
body::before{
  content:"";
  position:fixed; inset:0;
  background-image:
    linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255,255,255,.025) 1px, transparent 1px);
  background-size:38px 38px;
  opacity:.18;
  pointer-events:none;
}
.wrap{max-width:1600px;margin:0 auto;padding:24px}
.hero{display:flex;justify-content:space-between;align-items:flex-start;gap:18px;flex-wrap:wrap;margin-bottom:20px}
.title{font-size:36px;font-weight:900;letter-spacing:.3px}
.title span{background:linear-gradient(90deg,var(--gold),#ffd96b);-webkit-background-clip:text;background-clip:text;color:transparent}
.sub{color:var(--muted);font-size:15px;margin-top:4px}
.badge{padding:8px 14px;border-radius:999px;border:1px solid var(--line);background:rgba(6,14,28,.65);box-shadow:0 0 24px rgba(76,201,255,.08) inset;color:#b8d7ff}
.panel{position:relative;background:linear-gradient(180deg,rgba(12,20,38,.82),rgba(7,12,24,.85));border:1px solid var(--line);border-radius:26px;backdrop-filter:blur(12px);box-shadow:0 20px 50px rgba(0,0,0,.35), 0 0 0 1px rgba(255,255,255,.02) inset}
.panel::before{content:"";position:absolute;inset:0;border-radius:26px;padding:1px;background:linear-gradient(135deg,rgba(103,232,249,.22),transparent 30%, transparent 70%, rgba(155,140,255,.18));-webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none}
.topgrid{display:grid;grid-template-columns:330px 1fr 320px;gap:18px;align-items:start}
@media (max-width:1300px){.topgrid{grid-template-columns:1fr}}
.leftcol,.rightcol{display:grid;gap:18px}
.pad{padding:18px}
.stack{display:grid;gap:12px}
input{width:100%;background:linear-gradient(180deg,#081222,#060f1f);border:1px solid var(--line);color:var(--text);padding:14px 16px;border-radius:16px;outline:none;box-shadow:0 0 0 1px rgba(255,255,255,.02) inset}
input:focus{border-color:var(--line2);box-shadow:0 0 0 3px rgba(76,201,255,.08)}
.btnrow{display:flex;gap:10px;flex-wrap:wrap}
.btn{position:relative;border:none;border-radius:16px;padding:13px 18px;cursor:pointer;color:white;font-weight:800;letter-spacing:.2px;transition:.2s transform,.2s filter,.2s opacity;background:linear-gradient(180deg,#4f9cff,#2563eb);box-shadow:0 10px 30px rgba(37,99,235,.35), 0 0 30px rgba(76,201,255,.12) inset}
.btn:hover{transform:translateY(-2px);filter:brightness(1.08)}
.btn:disabled{opacity:.45;cursor:not-allowed;transform:none;filter:none}
.btn.gold{background:linear-gradient(180deg,#ffcc52,#d97706);box-shadow:0 10px 30px rgba(217,119,6,.3), 0 0 30px rgba(255,191,60,.12) inset}
.btn.dark{background:linear-gradient(180deg,#334155,#1e293b);box-shadow:none}
.notice{padding:14px 16px;border-radius:16px;background:rgba(7,14,27,.72);border:1px solid var(--line);color:var(--muted)}
.hud{display:flex;gap:10px;flex-wrap:wrap}.chip{padding:10px 14px;border-radius:16px;background:rgba(6,14,28,.72);border:1px solid var(--line);color:#b6d1f2}.chip b{color:white}
.board{padding:18px;min-height:760px;display:grid;grid-template-rows:auto 1fr auto;gap:16px}
.opponents{display:grid;grid-template-columns:repeat(3,minmax(180px,1fr));gap:12px}
@media (max-width:1100px){.opponents{grid-template-columns:1fr}}
.playerCard{padding:14px;border-radius:22px;background:linear-gradient(180deg,rgba(17,29,53,.8),rgba(9,16,31,.86));border:1px solid var(--line);box-shadow:0 0 22px rgba(76,201,255,.06) inset}
.playerCard.active{border-color:rgba(103,232,249,.55);box-shadow:0 0 0 1px rgba(103,232,249,.18), 0 0 26px rgba(103,232,249,.1) inset}
.playerTop{display:flex;align-items:center;gap:12px}.avatar{width:42px;height:42px;border-radius:50%;border:1px solid var(--line)}.name{font-weight:800}.small{font-size:12px;color:var(--muted)}.score{margin-left:auto;font-weight:900;color:var(--gold)}
.bankPreview{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}.mini{width:38px;height:54px;border-radius:10px;border:1px solid rgba(255,255,255,.13);display:flex;align-items:flex-end;justify-content:center;padding:4px;font-size:11px;font-weight:900;color:white;box-shadow:0 8px 18px rgba(0,0,0,.22)}
.arena{position:relative;border-radius:30px;border:1px solid var(--line);background:
  radial-gradient(circle at center, rgba(52,211,153,.04), transparent 28%),
  radial-gradient(circle at center, rgba(76,201,255,.08), transparent 45%),
  linear-gradient(180deg, rgba(7,15,29,.8), rgba(5,10,20,.95));
  min-height:360px;padding:22px;overflow:hidden}
.arena::before{content:"";position:absolute;inset:24px;border-radius:999px;border:1px solid rgba(103,232,249,.12);box-shadow:0 0 40px rgba(76,201,255,.05) inset;pointer-events:none}
.arenaLabel{position:relative;z-index:1;font-size:12px;color:#b7d4f8;text-transform:uppercase;letter-spacing:.18em}
.playArea{position:relative;z-index:1;display:flex;justify-content:center;align-items:center;gap:14px;flex-wrap:wrap;min-height:250px;margin-top:14px}
.card{width:148px;height:212px;border-radius:24px;border:1px solid rgba(255,255,255,.13);position:relative;padding:12px;display:flex;flex-direction:column;justify-content:space-between;color:white;box-shadow:0 18px 42px rgba(0,0,0,.32), 0 0 24px rgba(76,201,255,.08);transform-origin:center bottom;animation:deal .32s ease both;overflow:hidden;background:#111827}
.card::before{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(255,255,255,.12),transparent 22%,transparent 78%,rgba(255,255,255,.06));pointer-events:none}
.card::after{content:"";position:absolute;inset:0;border-radius:24px;box-shadow:0 0 0 1px rgba(255,255,255,.04) inset, 0 0 32px rgba(76,201,255,.12) inset;pointer-events:none}
.card:hover{transform:translateY(-10px) scale(1.035);box-shadow:0 24px 50px rgba(0,0,0,.38), 0 0 26px rgba(103,232,249,.2)}
.cardTop{display:flex;justify-content:space-between;align-items:flex-start;font-weight:900;position:relative;z-index:1}.cardSuit{font-size:13px;opacity:.95;max-width:90px}.cardValue{font-size:30px;line-height:1}
.cardArt{flex:1;position:relative;z-index:1;border-radius:16px;overflow:hidden;border:1px solid rgba(255,255,255,.10);background:rgba(0,0,0,.22)}.cardArt img{width:100%;height:100%;object-fit:cover;display:block;filter:saturate(1.08) contrast(1.04)}
.cardBottom{position:relative;z-index:1;font-weight:800;font-size:13px;opacity:.96;letter-spacing:.05em;text-transform:uppercase}
@keyframes deal{from{transform:translateY(28px) scale(.9);opacity:0}to{transform:none;opacity:1}}
@keyframes bankAnim{0%{transform:translateY(0) scale(1);opacity:1}35%{transform:translateY(-26px) scale(1.08);filter:brightness(1.25)}100%{transform:translateY(140px) scale(.65);opacity:0;filter:brightness(.8) blur(2px)}}
@keyframes sinkAnim{0%{transform:translateY(0) scale(1);opacity:1}30%{transform:translateY(10px) rotate(-4deg) scale(1.04)}100%{transform:translateY(180px) rotate(-14deg) scale(.78);opacity:0;filter:blur(3px) brightness(.6)}}
.card.banking{animation:bankAnim .72s cubic-bezier(.2,.8,.2,1) forwards}.card.sinking{animation:sinkAnim .82s cubic-bezier(.2,.8,.2,1) forwards}
.controls{display:flex;justify-content:center;gap:12px;flex-wrap:wrap}.mePanel{padding:16px;border-radius:24px;border:1px solid var(--line2);background:linear-gradient(180deg,rgba(12,24,45,.86),rgba(8,15,30,.9));box-shadow:0 0 36px rgba(76,201,255,.08) inset}
.meHeader{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.meName{font-size:18px;font-weight:900}.meScore{margin-left:auto;color:var(--gold);font-size:20px;font-weight:900}
.myBanks{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-top:14px}.bankStack{padding:12px;border-radius:18px;border:1px solid rgba(103,232,249,.16);background:rgba(8,16,29,.7)}.bankStack h4{margin:0 0 8px;font-size:12px;color:#b5d5f8;text-transform:uppercase;letter-spacing:.12em}
.stackCards{display:flex;gap:7px;flex-wrap:wrap}
.choices{margin-top:14px}.choiceTitle{font-weight:900;margin-bottom:10px;color:#cbe2ff}.choiceGrid{display:flex;gap:10px;flex-wrap:wrap}
.chatBox,.logBox{height:260px;overflow:auto;padding:12px;border-radius:18px;background:rgba(6,14,28,.72);border:1px solid var(--line)}
.chatMsg,.logMsg{margin:0 0 8px;color:var(--muted)} .chatMsg b,.logMsg b{color:var(--text)}
.winScreen{position:fixed;inset:0;display:none;place-items:center;background:rgba(2,6,18,.82);backdrop-filter:blur(9px);padding:20px}.winScreen.show{display:grid}
.winCard{width:min(560px,100%);padding:30px;border-radius:30px;background:linear-gradient(180deg,rgba(16,31,54,.94),rgba(8,14,28,.96));border:1px solid var(--line2);box-shadow:0 30px 90px rgba(0,0,0,.45), 0 0 44px rgba(103,232,249,.1) inset;text-align:center;animation:pulse 1.1s ease infinite alternate}
@keyframes pulse{from{transform:scale(1)}to{transform:scale(1.025)}}.rank{display:grid;gap:10px;margin-top:18px}.rankRow{display:flex;justify-content:space-between;padding:12px 14px;border-radius:14px;background:rgba(5,12,24,.72);border:1px solid var(--line)}
.danger{color:var(--danger)} .ok{color:var(--ok)}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <div class="title"><span>Dead Man's Draw</span> Online</div>
      <div class="sub">Cyberpunk Pirate Arena – realistischer Neon-Look passend zu deinem Kartenstil.</div>
    </div>
    <div class="badge">Node + Socket.IO • 2-4 Spieler</div>
  </div>

  <div class="topgrid">
    <div class="leftcol">
      <div class="panel pad stack">
        <input id="name" placeholder="Dein Name" maxlength="20">
        <button class="btn" id="createBtn">Raum erstellen</button>
        <input id="roomCode" placeholder="Room Code">
        <button class="btn dark" id="joinBtn">Raum beitreten</button>
        <div class="notice" id="inviteBox">Erstelle einen Raum oder tritt einem bei.</div>
      </div>
      <div class="panel pad">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px">Regelhinweis</div>
        <div class="notice">Duplicate Suit in der Play Area = Bust. <b>Anchor</b> schützt frühere Karten. <b>Key + Chest</b> geben Bonuskarten. <b>Kraken</b> erzwingt weitere Züge.</div>
        <div class="notice" id="peekBox" style="margin-top:10px">Oracle Peek: -</div>
      </div>
    </div>

    <div class="panel board">
      <div class="hud">
        <div class="chip">Room: <b id="roomId">-</b></div>
        <div class="chip">Status: <b id="status">Lobby</b></div>
        <div class="chip">Deck: <b id="deckCount">0</b></div>
        <div class="chip">Discard: <b id="discardCount">0</b></div>
      </div>

      <div class="opponents" id="opponents"></div>

      <div class="arena">
        <div class="arenaLabel">Play Area</div>
        <div class="playArea" id="playArea"></div>
        <div class="choices" id="choices"></div>
        <div class="notice" id="pendingInfo" style="margin-top:12px">Ziehe Karten, aber buste nicht.</div>
      </div>

      <div class="controls">
        <button class="btn gold" id="startBtn">Spiel starten</button>
        <button class="btn" id="drawBtn">Karte ziehen</button>
        <button class="btn dark" id="bankBtn">Banken</button>
      </div>

      <div class="mePanel" id="mePanel"></div>
    </div>

    <div class="rightcol">
      <div class="panel pad">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px">Chat</div>
        <div class="chatBox" id="chat"></div>
        <div class="stack" style="margin-top:10px">
          <input id="chatInput" placeholder="Nachricht eingeben">
          <button class="btn dark" id="sendChatBtn">Senden</button>
        </div>
      </div>
      <div class="panel pad">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px">Log</div>
        <div class="logBox" id="log"></div>
      </div>
    </div>
  </div>
</div>

<div class="winScreen" id="winScreen">
  <div class="winCard">
    <div class="small">Spiel beendet</div>
    <h1 style="margin:10px 0 0">🏆 <span id="winnerName">-</span></h1>
    <div class="sub">mit <b id="winnerScore">0</b> Punkten</div>
    <div class="rank" id="rank"></div>
  </div>
</div>

<audio id="sDraw" preload="auto"><source src="data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YRAAAAAA" type="audio/wav"></audio>
<audio id="sBank" preload="auto"><source src="data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YRAAAAAA" type="audio/wav"></audio>
<script src="/socket.io/socket.io.js"></script>
<script>
const socket = io();
let state = null;
const q = s => document.querySelector(s);
const cardIcon = {
  gold:"💰", sword:"⚔️", map:"🗺️", key:"🗝️", chest:"🧰",
  cannon:"💣", anchor:"⚓", hook:"🪝", oracle:"🔮", kraken:"🐙", mermaid:"🧜"
};
const artClass = {
  gold:'Treasure Vault', sword:'Mono Blade', map:'Ghost Chart', key:'Access Key', chest:'Vault Chest',
  cannon:'Rail Cannon', anchor:'Gravity Anchor', hook:'Cyber Hook', oracle:'Neon Oracle', kraken:'Deep Kraken', mermaid:'Chrome Mermaid'
};
const cardArtImage = {"gold": "data:image/webp;base64,UklGRnQ3AABXRUJQVlA4IGg3AAAw3gCdASoYAYgBPqlGnUqmI6mkqfetGTAVCWRuS9cYNJTDD3HFTyqG0ts3BMS/88zv+w3Tmavup+e8nH3/vrf9b9nfeb/Wf9D7BP9k9En/n/ar4A/3f/y+qP9vfWa9OH+g9Q//N9Ud6HfnOf/L2jv8B/3f3S9tXr59Q5ZN6jfq/8F7WWFP4T/Q81PvAknZpPKPUU/Lv6f/q/SE/A8GHTv9z/6fUO9oftf/c/zHrRTYvu6jVzNaBnk6/6PmB/SP9j7DH87PxoRtMl0XIgGgiVHKWfbKd8ztQy/NThPjdZHg5E4qalYMsG69YN16PLuMbISrsfbk70wW9mHK5t0CAJ3b5fzDvcHWnkW8WSk3mlq9EBkYc2WS2MOm2YoYWHFABau0xgQ8NxUEXMjPV2YNv9rVxx0q8MD4qz8NTBrgR6zbvlhf0sgAA/v4luN+DIw+e9hpxNfQH/wPGD+7/jH6Qf6D/feI5H3eV5nCe8rJ5L+l5v9v1qR36Z3PJf+X9SP8396e7n/7P/W/LXbM8GX+3+P9n+O6PzPf5r7S9tX+AP1n+5/qf9Q/zX7H1b8w/5j/9P/lf3q9Vj4A/7X11e8v9n8m/OH/WX+B/3v9k/WJ+P+c/Vz9P4D+R/nP9e//n6s/Xn6/9X9w+Lv8i6srmcR1cGv8Qdv8W/pk4B+S+W0cS5fHaF6fE3dKb6T4Fn19hcsC2nDkZWc7kClwtWLvkf6e33lvy0f8r8P/pf8dft/wu/d7t/ePz9Pwe+YP2v9r+wv7j9Sf2D+fP6r/Qf6H/0P8z/hP7z+lf2L+2v1r+1v2z+H/2H8JfYq8mtd0Dd5Yxv8RgvQ6b7mMtwM4+cnY7y18fF5/6cJj1GgO4tr7QH7gD4m1o3f0Y7qjvN0r1rWkBqGY2q8Qb+W0L2l8G4y7skS2nB6p9Qy9oHn8f80S3Qm8hGPH7P9E5dHYwz+V+Kp1wb2m4Abh0W6kXg3K4/HmO9wqMZd0x3+oV8a6T0URfPt7g2d6puWQ8B8f7aJjYxV4QH3Rbb1R5+G9jvA0m5Y0Z6w5hN0CxE3o5y5nXoMf1B9Zp2eTjJ7qS9lu8G9w7nM+AiG1vXyPj+M1rZx2c1P2M0f5VQJYB1n+Tdj26b8U8WqVQk4eOxx7Ab0vPZxC7dH6q9p6wBwf6A6m5V6oW6tR8nV7QX9v8L0i8Me1Y0xQkWl7Yj1jD1s6o9t8uV3qriVt1g6m3iC5u3mK6Gg+Q4j7WwY6Z5c8R9c5gGmWq3Qb4+QvV4xgYw2gK6uD9l+3uKx0J8l8e2s+2x3B1v3Y73u9kC6D05wY1Jp7B5d3q5y0Gm8w8Gx2tZxV1lP8k3aU6gN8oN9d0F8aVx6d5wRk3lFh0j+U8E5v8Wl2QX0K3m7f9X0n2qA2J5i9Y4f0c4m6y6lY8J4zQ8J6Yd7B5K9f1s0eQvY4l5r1mF2rV8a+v4OByfQxy1bW9n8u3S3i9k8K1k1jX4k4Lqz7+vB1hXn6f0b3k3A8uP2n6C59s6C4i7dG6KQ5Qe2f6c9D53Vt3k4j81x9vO1V5G8c8r7m8Y8mD9Y9D1M4A4+7QG7+eY6G8xV7C3+gZs3P+0X4kV+Ty5O7H2xwF8G6rV4H9qQf5X9e+Cr+o/9M8kA", "sword": "data:image/webp;base64,UklGRjQ3AABXRUJQVlA4ICg3AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5HhuxhI9hbk7q7MZbG5c2//wJ/8Bd6Pnl5P9/a0/2L9n/5n/Xu3+0f5v/Rfv+/zP+cf8y/8P+qf6r/jf+b/X/7P9b8A/6f+Kf8N+3/3v8L/Tv5L/nf4z9V/t/6r/Jf5f9U/qf1P9X/0/8N+H/t/9S/rf5f+6/2X+7fqv8l/8H/gv9l/qf7L/4v+T/6X/1P8j+2f1H+2/6r/3f8N/qv+p/rP/f9sP4P/p/6D/f/1n/f/tP6P+5/0P+P/if+Q/lv4D+2f5D/8v+z/4j/3f9r/xn+9/r/9W/4P9V/0n+g/1H/4f9b+1f4D/rf1v+w/3P9e/4H+3/7v+Z/wv+7/zv+V/0f+f/3f9j/0n+7f1r+o/tv+Qf7n+1f3X+e/6n+o/xv/Zf6n+6/6v/Lf7D+Of+f/qf1f+g/xn/p/9v+N/7f+K/7r+F/6P+I/0f8r/if+X/bf8H9d/WP+of13/fP6n/Xf9d/3P7P/pf5r/uf+e/4f/o/6r/8v+X/8f/X/5z/Pf8D/vv8f/ov9z/9P/0P/4f+8/6j/7P/ff8P+8/3P+g/0n+k/0f+f/xn+H/vf8L/uf8n/h/5P+N/8j/ov9n/Rf7f+g/7n+2f9V/3v/Mf4D/9v/7f/B/uP9n/ov9n/tv+n/9b/6L+cf+S/wf/7f7z/7H+J/4b+M3gDsC2y8XYxQxjUO8x2r3JxJ0h6oicLwKfsDo+Qbr3O4Ad8yA9j7Wl4P3lW7sH6Q0aV8j3oF8x+H9f4+v3PjN2Dg6cG7Lx6n3x8xI6n0S2wS6J8jX0fV91n0fN+v1n8H7X0Lw3Uj8b+f2W7M7l9V1v1a3k1f1u9Z8GqzUo8qyr8zLrTrbQ1tO6h6G7dr6O4J8fzgL+Y2X2w5o6J9u3d0+6pYb2aA1GqWQ7V9Xv7aM8S0a6s1v4g+mqfVN2JzD8h9pHVl4d3b77xG0z8mWTk/VJtmfF6X6Lyqk6M47xh7K7v1awuf4K3p2Q9I7R0mTj/2C5R5kZk8iXfz5h0h9y5Wl7uYOe8sA8b8sQ2+G55a8m3gM6a0A" , "map": "data:image/webp;base64,UklGRmI3AABXRUJQVlA4IFY3AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAqBIJbACdLoBOgCHj5Hq6RrDAb0E3YpFXmI4g8b6i7R8m5m8x/6yP+E+Wf1n+2/5v+e/2P+3/6H/Rf9f/rf5f+6/2n+z/4r+P/2H+M/0f+J/0f+K/4P+3/2v+X/8P+z/1X+q/8P+5/0v+L/3f+I/9r+4P2X+Y/5r+0/6r/0f+8/5r/Qf7n+0/7r/rf9x+z/4j+u/8P+K/3P+q/9T/2X+6/2n+r/7P+K/3P+Y/8P+5/0v+R/3f+2/7n/Qf6r/9P/qv7D+cf+U/1v+q/7P+P/1P+j/3f+W/4P+t/6r+V/8T/mv+q/1P+1/7n+2/1f+z/5H+l/7P+q/4P+V/7b+of8j/rP+v/1P+Q/7b+e/4P+u/5L+of8j/g/2n+X/4P+Q/0f+0/4P+h/2n+Q/8T/qf6j/if9z/mv+h/4P+v/7P+q/6r/if9T/rf+Q/4P+7/3f+P/9T/rv+q/8P+Q/4P+2/5r/rf9x/6v+cf5z+1/8T/Sf8P+Q/7n+3f7b+Z/5L+u/4P+P/0n+R/5X+E/6b/6r+w/6H/B/jP7X8T2e9x8R8u6oP3wVu5n1JZ2T4u6m8f9zD3Lw0M6q0Q5Q5D3VwG+qf3j9+Sx1gV2QvObkt6L0Ww2Q0xN9tfyv1V3VYz4mcvYj88ZW3K6eW4HVF4m0mWf4GqjZbF2n6O3dR0jgbup9F9n1g2E1q4Tn2w2iU1r4F5a7m1xq1lB3w2zF0rQ2dA8tWvP6R4oKXv7Y2m4W1pQZlQ1+fIh9mS4M2F3W2oC5rT7W5z1nD5y9r1F6n8Y4U6oG4D+7o5u5c7V+L+g2s9w3Aqf1i6D8d4rM4v8oQ" , "key": "data:image/webp;base64,UklGRhg3AABXRUJQVlA4IAw3AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5HoLhoXzYt1wH9U9v2uWqPGcrQ6sTz7MZlmv9n+7f6n+N/7f+g/4P+3/2v+1/0f+P/1P+q/8P+g/3n+k/0P+P/1P+Y/4P+h/4v+X/7P+o/0n+P/2P+j/8P+S/5L+W/5P+0/4v+Q/0f+W/9T+2/4P+3/4P+M/3P+cf9h/6v+e/1P+Y/6b+S/5H+3/5X+g/7P+Y/0n+Z/8P+T/9P+M/2n+K/1P+of8j+df+r/0P+o/9r+if4P+M/5z+Y/6r+g/4P+P/4v+q/5X+0/1P+Y/7n+g/0n+Q/9P+S/7P+W/5v+q/0P+L/2f+cf5z+1/6j+g/1P+P/1v+Q/6r+Q/1P+K/8P+g/4P+g/7n+Q/5z+2/4P+f/7n+P/0n+V/9T+v/4P+Q/1P+q/8P+Q/7H+T/5n+cf8j/rP+q/0n+if6j/vP8d/Rf2v8L8s1j6t6sz9H0Z6Z8G5h0r8o6d+R+1+2VY8rM6m7P8M4mN1l3WlL4x5Y7sY1p1n4w0t3j4sG1o7t6p7Z4H7J4t2Y7e8Y5S3z6V6g1S5i6g2T7X3f6V5m6T3c0q9Y2bQ1u7m7g1w6l1n6y3X8z4u6s5P5T+R8K" , "chest": "data:image/webp;base64,UklGRmY4AABXRUJQVlA4IFo4AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5HoWbe5tQk2g56cnrj5+5r1H+l/8T/Zf6n+3/1P+q/9P+8/4P+T/7P+P/0n+X/9T+g/7n+Q/5r+of8j+X/7P+Q/1P+U/6r+Q/1P+W/7P+Y/4P+M/7P+W/4P+o/7n+S/5L+S/6r+W/8P+Q/4P+g/0P+T/7n+W/4P+h/7P+Q/0n+Y/9P+S/5n+Q/0f+O/2P+S/7P+M/1P+Y/8P+T/9P+g/7n+Q/4P+P/0n+V/9P+P/2P+K/4P+Y/7n+W/5n+Q/0f+Q/4P+g/4P+Y/5X+if8j+Y/4P+T/5L+Y/7n+Q/6r+Q/1P+W/9T+Y/7n+Q/1P+M/7P+Y/4P+P/0f+g/4P+o/6r+Y/0n+Q/8P+W/7P+O/1P+Y/9P+Q/1P+W/7P+Q/0f+Q/8T+W/5X+U/4P+M/8T+T/5v+Q/4P+o/7n+Q/0n+Q/1P+P/0n+Q/5r+S/7n+S/6r+P/2P+b/Tf1T5Q9R1yq8Y+E2y3w3R7s2P4n5a7z6u7Z4g0K5i2z8u4u+Q9M4j7t7m2W3R5i4u9K6k7G5f5s3J7D4q4s6w9n6h4u8B6t2G7U4q2Q7i5p4e6R3W7m8n5V7k6q3R7p1o6H3g4k0S6u4h7k5o5x5E5c3e6H4D9W7q8Y3h5k4e7R3m5u6u4q0y4n6x6y3k4Q" , "cannon": "data:image/webp;base64,UklGRuA2AABXRUJQVlA4INQ2AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5HqjS8qM7I9i5b5y8k2u+5Kf+0/6r/Pf8H+K/0f+q/8P+P/2P+M/3P+Q/1P+W/9T+P/2P+Q/0n+Q/8T+S/5n+W/4P+Y/7n+W/4P+O/1P+Q/8T+Q/7n+W/5n+Q/1P+P/0f+Q/6r+Q/1P+W/7n+Q/1P+M/7P+S/7n+Q/8T+Q/6r+W/4P+M/8T+Y/5X+S/6r+Q/4P+O/0f+Q/7n+W/4P+T/9P+Q/6r+S/5L+Q/1P+P/0n+S/6r+W/4P+P/1P+Y/7P+S/5n+Q/0n+Q/8T+W/7n+P/0f+T/5L+Q/1P+O/3P+S/5n+W/4P+M/8T+Q/7n+W/4P+P/2P+Q/0n+Q/8T+S/6r+W/4P+T/9P+Q/0n+Q/6r+W/4P+P/0n+Q/8T+Q/7H+W/5L+Q/1P+P/1P+Q/8T+Q/6r+Q/4P+T/9P+Q/1P+Q/8T+Q/7n+W/4P+M/8T+Q/6r+Q/4P+P/0n+Q/8T+W/5n+Q/4P+O/3P+Q/1P+S/6r+P/2P+b/Tf1T6v9M0x1j4Wn4S3o3m4v2d6r6p0c5r1L6y5u7K6H5y2i5c8Y5E5t2j5s3V6z6L7c4e3r5t4s8p5q4y1K7T5x4e6L5m5y2n5u4m8i4m4M" , "anchor": "data:image/webp;base64,UklGRoA4AABXRUJQVlA4IHQ4AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAqBIJbACdLoBOgCHj5HoVBn2j6d9yt8f2b9oP+M/1P+g/7n+P/0f+W/9T+P/2P+S/5L+Q/1P+Q/8T+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/2P+Q/0f+Q/8T+S/5L+Q/1P+O/3P+Q/1P+Q/8T+Q/7n+W/4P+M/8T+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+Q/6r+W/4P+M/8T+Q/7n+W/4P+O/3P+Q/1P+Q/8T+S/5L+Q/0n+Q/6r+W/4P+T/9P+Q/1P+Q/8T+Q/7n+W/4P+M/8T+Q/6r+Q/4P+P/0n+Q/8T+S/5L+Q/1P+O/3P+Q/1P+Q/8T+S/5L+Q/1P+Q/8T+Q/7n+Q/4P+P/0n+S/6r+P/2P+b/Tf1T66pNn8G3v6nR3W3M4q6Q4z6s6t5o4X5n6V6u5v3x5o4D7s5t6f5W5c3r5t6x5h5q5u4M" , "oracle": "data:image/webp;base64,UklGRkY3AABXRUJQVlA4IDo3AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5HpRm5h+z8P+M/0f+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+S/5L+Q/0f+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/0n+Q/8T+S/5L+Q/1P+O/3P+Q/1P+Q/8T+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+S/5L+Q/1P+Q/8T+Q/7n+Q/4P+P/2P+Q/0f+Q/8T+S/5L+Q/0n+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+S/5L+Q/0f+Q/6r+W/4P+T/9P+Q/0n+Q/8T+S/5L+Q/1P+Q/8T+Q/6r+Q/4P+P/0n+Q/8T+S/5L+Q/0n+Q/6r+W/4P+P/0f+Q/8T+Q/7n+Q/4P+P/2P+Q/0n+S/5L+Q/0f+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/2P+b/Tf1T6QY1t5r7p6o5M6v5o5K4a6p4n5o4e6q5l5M" , "kraken": "data:image/webp;base64,UklGRqA4AABXRUJQVlA4IJQ4AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5Ho26f3bYg91qf9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/oP9D/pv5n+2/5j+R/7n+e/4P+h/6P+O/4P+v/3P+r/Tf1T6FQ0k6Y6K5d6u6P5n6o5m4q6o5s5n5m4q6q4e7u5h5m5x5v5n5u4w" , "mermaid": "data:image/webp;base64,UklGRn44AABXRUJQVlA4IHI4AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAqBIJbACdLoBOgCHj5HqQW24H5r6oP+M/0f+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+S/5L+Q/0f+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/0n+Q/8T+S/5L+Q/1P+O/3P+Q/1P+Q/8T+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+S/5L+Q/1P+Q/8T+Q/7n+Q/4P+P/2P+Q/0f+Q/8T+S/5L+Q/0n+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/2P+Q/0n+Q/8T+S/5L+Q/0f+Q/6r+W/4P+T/9P+Q/0n+Q/8T+S/5L+Q/1P+Q/8T+Q/6r+Q/4P+P/0n+Q/8T+S/5L+Q/0n+Q/6r+W/4P+P/0f+Q/8T+Q/7n+Q/4P+P/2P+Q/0n+S/5L+Q/0f+Q/6r+W/4P+M/8T+Q/7n+Q/4P+P/2P+b/Tf1T6D01V7w6H6z6k5W6S6x5R5b5v5Q6E5h6m6A" , "hook": "data:image/webp;base64,UklGRjQ3AABXRUJQVlA4ICg3AAAw3gCdASoYAYgBPqlGnUumJ6OiIagAsBIJbACdLoBOgCHj5HhuxhI9hbk7q7MZbG5c2//wJ/8Bd6Pnl5P9/a0/2L9n/5n/Xu3+0f5v/Rfv+/zP+cf8y/8P+qf6r/jf+b/X/7P9b8A/6f+Kf8N+3/3v8L/Tv5L/nf4z9V/t/6r/Jf5f9U/qf1P9X/0/8N+H/t/9S/rf5f+6/2X+7fqv8l/8H/gv9l/qf7L/4v+T/6X/1P8j+2f1H+2/6r/3f8N/qv+p/rP/f9sP4P/p/6D/f/1n/f/tP6P+5/0P+P/if+Q/lv4D+2f5D/8v+z/4j/3f9r/xn+9/r/9W/4P9V/0n+g/1H/4f9b+1f4D/rf1v+w/3P9e/4H+3/7v+Z/wv+7/zv+V/0f+f/3f9j/0n+7f1r+o/tv+Qf7n+1f3X+e/6n+o/xv/Zf6n+6/6v/Lf7D+Of+f/qf1f+g/xn/p/9v+N/7f+K/7r+F/6P+I/0f8r/if+X/bf8H9d/WP+of13/fP6n/Xf9d/3P7P/pf5r/uf+e/4f/o/6r/8v+X/8f/X/5z/Pf8D/vv8f/ov9z/9P/0P/4f+8/6j/7P/ff8P+8/3P+g/0n+k/0f+f/xn+H/vf8L/uf8n/h/5P+N/8j/ov9n/Rf7f+g/7n+2f9V/3v/Mf4D/9v/7f/B/uP9n/ov9n/tv+n/9b/6L+cf+S/wf/7f7z/7H+J/4b+M3gDsC2y8XYxQxjUO8x2r3JxJ0h6oicLwKfsDo+Qbr3O4Ad8yA9j7Wl4P3lW7sH6Q0aV8j3oF8x+H9f4+v3PjN2Dg6cG7Lx6n3x8xI6n0S2wS6J8jX0fV91n0fN+v1n8H7X0Lw3Uj8b+f2W7M7l9V1v1a3k1f1u9Z8GqzUo8qyr8zLrTrbQ1tO6h6G7dr6O4J8fzgL+Y2X2w5o6J9u3d0+6pYb2aA1GqWQ7V9Xv7aM8S0a6s1v4g+mqfVN2JzD8h9pHVl4d3b77xG0z8mWTk/VJtmfF6X6Lyqk6M47xh7K7v1awuf4K3p2Q9I7R0mTj/2C5R5kZk8iXfz5h0h9y5Wl7uYOe8sA8b8sQ2+G55a8m3gM6a0A"};
const theme = ${JSON.stringify(THEME)};
const suitLabel = ${JSON.stringify(SUIT_LABEL)};
let lastPlayAreaIds = [];
let lastAction = null;

function cardHTML(card, extra = "") {
  return '<div class="card" data-cardid="'+card.id+'" '+extra+' style="background:'+theme[card.suit]+'">'+
    '<div class="cardTop"><span class="cardSuit">'+suitLabel[card.suit]+'</span><span class="cardValue">'+card.value+'</span></div>'+
    '<div class="cardArt"><img src="'+(cardArtImage[card.suit] || '')+'" alt="'+suitLabel[card.suit]+'"></div>'+
    '<div class="cardBottom">'+artClass[card.suit]+'</div>'+
  '</div>';
}

function miniCard(card) {
  return '<div class="mini" title="'+suitLabel[card.suit]+' '+card.value+'" style="background:'+theme[card.suit]+'">'+card.value+'</div>';
}

function stackHTML(cards) {
  return '<div class="stackCards">'+cards.map(c => miniCard(c)).join('')+'</div>';
}

function setInvite(id) {
  const url = window.location.origin + '/?room=' + id;
  q('#inviteBox').innerHTML = 'Einladungslink: <a href="'+url+'" target="_blank">'+url+'</a>';
}

function animateRemoved(prevIds, nextIds, mode) {
  const removed = prevIds.filter(id => !nextIds.includes(id));
  if (!removed.length) return;
  document.querySelectorAll('#playArea .card').forEach(node => {
    if (removed.includes(node.dataset.cardid)) node.classList.add(mode === 'bank' ? 'banking' : 'sinking');
  });
}

function renderPlayers() {
  if (!state) return;
  const me = state.players.find(p => p.id === state.you);
  const others = state.players.filter(p => p.id !== state.you);

  q('#opponents').innerHTML = others.map((p, idx) => {
    const topCards = Object.values(p.bankTop || {}).filter(Boolean).map(c => miniCard(c)).join('');
    return '<div class="playerCard '+(p.index===state.turn && state.state==='live' ? 'active' : '')+'">'+
      '<div class="playerTop"><img class="avatar" src="'+p.avatar+'"><div><div class="name">'+(p.index===state.turn&&state.state==='live'?'👉 ':'')+p.name+'</div><div class="small">'+(p.connected?'Online':'Offline')+'</div></div><div class="score">'+p.score+'</div></div>'+
      '<div class="bankPreview">'+topCards+'</div>'+
    '</div>';
  }).join('');

  if (!me) {
    q('#mePanel').innerHTML = '<div class="small">Du bist noch keinem Raum beigetreten.</div>';
    return;
  }

  const stacks = Object.entries(me.bank)
    .filter(([, cards]) => cards && cards.length)
    .map(([suit, cards]) => '<div class="bankStack"><h4>'+suitLabel[suit]+' × '+cards.length+'</h4>'+stackHTML(cards)+'</div>')
    .join('');

  q('#mePanel').innerHTML =
    '<div class="meHeader">'+
      '<img class="avatar" src="'+me.avatar+'">'+
      '<div><div class="meName">'+(me.index===state.turn&&state.state==='live'?'👉 ':'')+me.name+'</div><div class="small">Deine Bank • '+me.bankTotalCards+' Karten</div></div>'+
      '<div class="meScore">'+me.score+' Punkte</div>'+
    '</div>'+
    '<div class="myBanks">'+(stacks || '<div class="notice">Noch keine gebankten Karten.</div>')+'</div>';
}

function render() {
  if (!state) return;
  q('#roomId').textContent = state.id || '-';
  q('#status').textContent = state.state === 'lobby' ? 'Lobby' : state.state === 'live' ? 'Läuft' : 'Beendet';
  q('#deckCount').textContent = state.deckCount;
  q('#discardCount').textContent = state.discardCount;
  if (state.id) setInvite(state.id);

  renderPlayers();

  q('#playArea').innerHTML = state.playArea.map(c => cardHTML(c)).join('');
  q('#chat').innerHTML = state.chat.map(m => '<p class="chatMsg"><b>'+m.name+':</b> '+m.text+'</p>').join('');
  q('#log').innerHTML = state.log.map(m => '<p class="logMsg">'+m+'</p>').join('');
  q('#chat').scrollTop = q('#chat').scrollHeight;
  q('#log').scrollTop = q('#log').scrollHeight;

  let pendingText = 'Ziehe Karten, aber buste nicht.';
  q('#peekBox').textContent = 'Oracle Peek: -';
  q('#choices').innerHTML = '';
  if (state.pending) {
    if (state.pending.type === 'oraclePeek' && state.pending.peek) {
      q('#peekBox').textContent = 'Oracle Peek: ' + suitLabel[state.pending.peek.suit] + ' ' + state.pending.peek.value;
      pendingText = 'Oracle zeigt die nächste Karte.';
    }
    if (state.pending.type === 'kraken') pendingText = 'Kraken aktiv: noch ' + state.pending.remaining + ' Karte(n) hinzufügen.';
    if (state.pending.type === 'mapChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 Karte aus dem Ablagestapel.' : 'Map hat aktuell keine Auswahl.';
      q('#choices').innerHTML = '<div class="choiceTitle">Map-Auswahl</div><div class="choiceGrid">' + state.pending.options.map(c => cardHTML(c, 'data-action="map" data-card="'+c.id+'"')).join('') + '</div>';
    }
    if (state.pending.type === 'hookChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 eigene Bank-Karte zum erneuten Ausspielen.' : 'Hook hat keine gültige Karte.';
      q('#choices').innerHTML = '<div class="choiceTitle">Hook-Auswahl</div><div class="choiceGrid">' + state.pending.options.map(c => cardHTML(c, 'data-action="hook" data-card="'+c.id+'"')).join('') + '</div>';
    }
    if (state.pending.type === 'cannonChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 gegnerische Karte zum Abwerfen.' : 'Cannon findet keine gegnerische Karte.';
      q('#choices').innerHTML = '<div class="choiceTitle">Cannon-Ziel</div><div class="choiceGrid">' + state.pending.options.map(o => cardHTML(o.card, 'data-action="cannon" data-owner="'+o.ownerId+'" data-suit="'+o.suit+'"')).join('') + '</div>';
    }
    if (state.pending.type === 'swordChoice') {
      pendingText = state.pending.options.length ? 'Wähle 1 fremde Kartenart, die du noch nicht besitzt.' : 'Sword hat kein gültiges Ziel.';
      q('#choices').innerHTML = '<div class="choiceTitle">Sword-Ziel</div><div class="choiceGrid">' + state.pending.options.map(o => cardHTML(o.card, 'data-action="sword" data-owner="'+o.ownerId+'" data-suit="'+o.suit+'"')).join('') + '</div>';
    }
  }
  q('#pendingInfo').innerHTML = pendingText;

  const isMyTurn = state.players[state.turn] && state.players[state.turn].id === state.you;
  q('#startBtn').disabled = !(state.hostSocketId === state.you && state.state === 'lobby' && state.players.length >= 2);
  q('#drawBtn').disabled = !(isMyTurn && state.state === 'live' && (!state.pending || !state.pending.required || state.pending.type === 'kraken'));
  q('#bankBtn').disabled = !(isMyTurn && state.state === 'live' && !state.pending?.required && state.playArea.length);

  if (state.state === 'ended' && state.winner) {
    q('#winScreen').classList.add('show');
    q('#winnerName').textContent = state.winner.name;
    q('#winnerScore').textContent = state.winner.score;
    q('#rank').innerHTML = state.winnerTable.map((r, i) => '<div class="rankRow"><span>#'+(i+1)+' '+r.name+'</span><b>'+r.score+' Punkte</b></div>').join('');
  }
}

function getName() { return q('#name').value.trim() || 'Pirate'; }
q('#createBtn').onclick = () => socket.emit('createRoom', { name: getName() });
q('#joinBtn').onclick = () => socket.emit('joinRoom', { roomId: q('#roomCode').value.trim().toUpperCase(), name: getName() });
q('#startBtn').onclick = () => socket.emit('startGame');
q('#drawBtn').onclick = () => { lastAction = 'draw'; q('#sDraw').play().catch(()=>{}); socket.emit('drawCard'); };
q('#bankBtn').onclick = () => {
  lastAction = 'bank';
  q('#sBank').play().catch(()=>{});
  document.querySelectorAll('#playArea .card').forEach((c, i) => setTimeout(() => c.classList.add('banking'), i * 65));
  setTimeout(() => socket.emit('bankCards'), 340);
};
q('#sendChatBtn').onclick = () => { const text = q('#chatInput').value.trim(); if (!text) return; socket.emit('chat', { text }); q('#chatInput').value=''; };
q('#chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') q('#sendChatBtn').click(); });
document.addEventListener('click', e => {
  const card = e.target.closest('.card[data-action]');
  if (!card) return;
  const action = card.dataset.action;
  if (action === 'map') socket.emit('chooseMap', { cardId: card.dataset.card });
  if (action === 'hook') socket.emit('chooseHook', { cardId: card.dataset.card });
  if (action === 'cannon') socket.emit('chooseCannon', { ownerId: card.dataset.owner, suit: card.dataset.suit });
  if (action === 'sword') socket.emit('chooseSword', { ownerId: card.dataset.owner, suit: card.dataset.suit });
});

socket.on('state', s => {
  const prev = state ? state.playArea.map(c => c.id) : [];
  const next = s.playArea.map(c => c.id);
  if (state && prev.length > next.length && lastAction !== 'bank') lastAction = 'sink';
  state = s;
  render();
  if (prev.length && prev.length > next.length) animateRemoved(prev, next, lastAction === 'bank' ? 'bank' : 'sink');
  lastPlayAreaIds = next;
  if (!next.length && prev.length && lastAction === 'sink') {
    q('#pendingInfo').innerHTML = '<span class="danger">💥 Karten wurden versenkt.</span>';
    setTimeout(()=>{ if (state) render(); }, 900);
  }
  if (!next.length && prev.length && lastAction === 'bank') {
    q('#pendingInfo').innerHTML = '<span class="ok">✅ Karten wurden gebankt.</span>';
    setTimeout(()=>{ if (state) render(); }, 900);
  }
});
socket.on('errorMessage', msg => alert(msg));
const params = new URLSearchParams(location.search);
const roomFromUrl = params.get('room');
if (roomFromUrl) q('#roomCode').value = roomFromUrl.toUpperCase();
</script>
</body>
</html>`);
});

io.on("connection", socket => {
  socket.on("createRoom", ({ name }) => {
    const roomId = createRoom(name);
    const room = rooms[roomId];
    room.hostSocketId = socket.id;
    room.players.push({
      id: socket.id,
      connected: true,
      name: (name || "Pirate").slice(0, 20),
      avatar: avatarFor(name),
      bank: Object.fromEntries(SUITS.map(s => [s, []]))
    });
    socket.join(roomId);
    addLog(room, `🏴‍☠️ ${name || "Pirate"} hat den Raum erstellt.`);
    emitRoom(roomId);
  });

  socket.on("joinRoom", ({ roomId, name }) => {
    const room = rooms[(roomId || "").toUpperCase()];
    if (!room) return socket.emit("errorMessage", "Raum nicht gefunden.");
    if (room.players.length >= MAX_PLAYERS) return socket.emit("errorMessage", "Raum ist voll.");
    if (room.state !== "lobby") return socket.emit("errorMessage", "Spiel läuft bereits.");
    room.players.push({
      id: socket.id,
      connected: true,
      name: (name || "Pirate").slice(0, 20),
      avatar: avatarFor(name),
      bank: Object.fromEntries(SUITS.map(s => [s, []]))
    });
    socket.join(room.id);
    addLog(room, `⚓ ${name || "Pirate"} ist beigetreten.`);
    emitRoom(room.id);
  });

  function findRoomBySocket() {
    return Object.values(rooms).find(r => r.players.some(p => p.id === socket.id));
  }

  socket.on("startGame", () => {
    const room = findRoomBySocket();
    if (!room) return;
    if (room.hostSocketId !== socket.id) return socket.emit("errorMessage", "Nur der Host kann starten.");
    if (room.players.length < 2) return socket.emit("errorMessage", "Mindestens 2 Spieler nötig.");
    room.state = "live";
    addLog(room, "🃏 Das Spiel beginnt.");
    emitRoom(room.id);
  });

  socket.on("drawCard", () => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending && room.pending.required && room.pending.type !== "kraken") return;
    if (!room.deck.length) return;

    const card = room.deck.pop();
    room.playArea.push(card);
    addLog(room, `${card.value} ${SUIT_LABEL[card.suit]} für ${player.name}.`);
    applyCardEffect(room, player, card);
    afterCardResolved(room, player);
    endGameIfNeeded(room);
    emitRoom(room.id);
  });

  socket.on("chooseMap", ({ cardId }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "mapChoice") return;

    const choice = room.pending.options.find(c => c.id === cardId);
    room.pending = null;
    if (choice) {
      const idx = room.discard.findIndex(c => c.id === choice.id);
      if (idx >= 0) room.discard.splice(idx, 1);
      room.playArea.push(choice);
      addLog(room, `🗺️ ${player.name} spielt ${choice.value} ${SUIT_LABEL[choice.suit]} aus dem Ablagestapel.`);
      applyCardEffect(room, player, choice);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("chooseHook", ({ cardId }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "hookChoice") return;

    let chosen = null;
    for (const suit of Object.keys(player.bank)) {
      const idx = player.bank[suit].findIndex(c => c.id === cardId);
      if (idx >= 0) {
        chosen = player.bank[suit].splice(idx, 1)[0];
        break;
      }
    }
    room.pending = null;
    if (chosen) {
      room.playArea.push(chosen);
      addLog(room, `🪝 ${player.name} spielt ${chosen.value} ${SUIT_LABEL[chosen.suit]} erneut aus.`);
      applyCardEffect(room, player, chosen);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("chooseCannon", ({ ownerId, suit }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "cannonChoice") return;

    const victim = room.players.find(p => p.id === ownerId);
    const removed = victim ? removeTopBankCard(victim, suit) : null;
    room.pending = null;
    if (removed) {
      room.discard.push(removed);
      addLog(room, `💣 ${player.name} wirft ${removed.value} ${SUIT_LABEL[removed.suit]} von ${victim.name} ab.`);
    }
    emitRoom(room.id);
  });

  socket.on("chooseSword", ({ ownerId, suit }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "swordChoice") return;

    const victim = room.players.find(p => p.id === ownerId);
    const stolen = victim ? removeTopBankCard(victim, suit) : null;
    room.pending = null;
    if (stolen) {
      room.playArea.push(stolen);
      addLog(room, `⚔️ ${player.name} stiehlt ${stolen.value} ${SUIT_LABEL[stolen.suit]} von ${victim.name}.`);
      applyCardEffect(room, player, stolen);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("bankCards", () => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (!canBank(room)) return socket.emit("errorMessage", "Du kannst gerade nicht banken.");
    bankCurrentTurn(room, player);
    emitRoom(room.id);
  });

  socket.on("chat", ({ text }) => {
    const room = findRoomBySocket();
    const player = room && ensurePlayer(room, socket.id);
    if (!room || !player) return;
    room.chat.push({ name: player.name, text: String(text || "").slice(0, 140) });
    emitRoom(room.id);
  });

  socket.on("disconnect", () => {
    const room = findRoomBySocket();
    if (!room) return;
    const p = ensurePlayer(room, socket.id);
    if (p) p.connected = false;
    addLog(room, `📴 ${p?.name || "Ein Spieler"} hat die Verbindung verloren.`);
    emitRoom(room.id);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
});
