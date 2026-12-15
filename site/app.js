// Robot Chess web page: talks to the relay at /ws (same host). ?ws=ws://host:port/ws overrides it for testing.
"use strict";

const $ = (id) => document.getElementById(id);
const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
const VS = "︎";                        // text presentation: stops phones drawing ♟ as an emoji
const FILES = "abcdefgh";
const START_COUNT = { P: 8, N: 2, B: 2, R: 2, Q: 1, K: 1, p: 8, n: 2, b: 2, r: 2, q: 1, k: 1 };
const VALUE = { q: 9, r: 5, b: 3, n: 3, p: 1, k: 0 };

let leaveTimer = null;
let ws = null, connected = false, view = null, recvAt = 0;
let token = load("rc_token");
let spectating = new URLSearchParams(location.search).has("watch");   // chose "Spectate" (or ?watch: screen/TV)
let inGame = false;                         // currently on the game screen (stay there to show the result)
let wasPlayer = false;                      // this phone played the game now on screen
let sel = null;                             // selected square (simulation: tap to move)
let retry = 1000;
let modePending = null, modeAt = 0;        // move mode we asked the robot to switch to (until its state confirms)

function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function save(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { } }

// ---------------------------------------------------------------- connection
function wsUrl() {
  const o = new URLSearchParams(location.search).get("ws");
  if (o) return o;
  return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + location.pathname.replace(/[^/]*$/, "") + "ws";
}

function connect() {
  setConn("connecting…", "");
  ws = new WebSocket(wsUrl());
  ws.binaryType = "blob";
  ws.onopen = () => { connected = true; retry = 1000; camSent = null; send({ type: "hello", token }); };
  ws.onmessage = (e) => {
    try {
      if (typeof e.data !== "string") return showFrame(e.data);       // a camera picture
      handle(JSON.parse(e.data));
    } catch (err) { console.error(err); }
  };
  ws.onclose = () => {
    connected = false;
    setConn("reconnecting…", "bad");
    render();
    setTimeout(connect, retry);
    retry = Math.min(15000, retry * 1.6);
  };
}

function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function setConn(text, cls) { $("connText").textContent = text; $("conn").className = "conn " + cls; }

function handle(m) {
  if (m.type === "update") {
    view = m; recvAt = performance.now();
    setConn(m.robot_online ? "robot online" : "robot offline", m.robot_online ? "ok" : "bad");
    render();
  } else if (m.type === "token") {
    token = m.token; save("rc_token", token);
  } else if (m.type === "busy") {
    toast("Someone just started a game.");
  } else if (m.type === "notice") {
    toast(m.text);
  }
}

// ---------------------------------------------------------------- views
function show(id) {
  for (const v of document.querySelectorAll(".view")) v.classList.toggle("show", v.id === id);
}

function render() {
  if (!connected || !view) {
    $("waitTitle").textContent = "Connecting…";
    $("waitText").textContent = "Reaching the robot.";
    return show("vWait");
  }
  const s = view.state;
  if (view.you) { inGame = wasPlayer = true; return renderGame(true); }
  if (view.active) {
    if (spectating || inGame) { inGame = true; return renderGame(wasPlayer && !!(s && s.started)); }
    return show("vBusy");
  }
  if (inGame && s && s.over) {
    if (!wasPlayer && !leaveTimer) {
      leaveTimer = setTimeout(() => { leaveTimer = null; inGame = spectating = false; render(); }, 8000);
    }
    return renderGame(wasPlayer);
  }
  inGame = false;
  if (!view.robot_online) {
    $("waitTitle").textContent = "The robot is offline";
    $("waitText").textContent = "It isn't connected right now. Keep this page open; it updates by itself.";
    return show("vWait");
  }
  const sim = s && s.mode === "sim";
  $("chipMover").parentElement.style.display = sim ? "none" : "";
  $("lobbyIntro").textContent = sim || choice.mover !== "me"
    ? "You play White, the robot plays Black. Tap your move on this phone and the robot moves your piece on the real board for you."
    : "You play White, standing at the board. Make your move on the real board, take your hand away, then press DONE on this phone.";
  $("lobbyNote").textContent = sim
    ? "The robot is in simulation mode: you'll tap your moves on this phone."
    : "Set up the pieces in the start position first: the camera checks the board when you press START.";
  camWatch(false);
  show("vLobby");
}

function renderGame(isPlayer) {
  show("vGame");
  const g = $("vGame"), s = view.state || {};
  g.classList.toggle("spectator", !isPlayer);
  $("specCount").textContent = Math.max(0, view.spectators - 1);
  const over = s.over;
  const started = !!s.started;
  const sim = s.mode === "sim";
  const myTurn = started && !over && s.turn === "w" && !s.busy && !s.reading;
  const tapMode = sim || !!s.phone_move;               // you tap your moves here (and, with the real robot, it moves them)

  // cards
  $("robotSub").textContent = (s.engine || "Stockfish") + (s.settings ? " · " + s.settings.level : "");
  $("youName").textContent = isPlayer ? "You" : "Player";
  // the hint comes from the laptop; in tap mode the page words it itself so it can never say "move your hand"
  const tapHint = !sim && s.phone_move && started && !over
    ? (myTurn ? "Tap your piece, then its square. The robot moves it for you; keep your hands off the board."
              : (s.turn === "w" ? "The robot is moving your piece… keep your hands off the board."
                                : "Robot's turn. Keep your hands off the board."))
    : null;
  $("hint").textContent = isPlayer ? (tapHint || s.hint || "") : (s.settings ? `${s.settings.minutes} min + ${s.settings.increment} s` : "");
  // asked for tap mode but the laptop didn't switch it on: the laptop program is an old version
  if (isPlayer && started && !over && !sim && choice.mover !== "me" && !s.phone_move && modePending === null && !("phone_move" in s))
    $("hint").textContent = "The laptop program is out of date (no tap mode). Restart it from run_robot_chess_WEB.bat.";
  const running = s.clock ? s.clock.running : null;
  $("cardYou").classList.toggle("running", running === "white");
  $("cardRobot").classList.toggle("running", running === "black");
  $("status").textContent = !view.robot_online ? "Robot connection lost, waiting for it to come back…"
    : (s.reading ? "Reading the board with the camera…" : (s.status || ""));
  const pr = s.progress || [0, 1];
  $("progress").style.width = (s.busy && started ? Math.min(100, 100 * pr[0] / Math.max(1, pr[1])) : 0) + "%";

  // panels
  panel("pIssue", isPlayer && !tapMode && s.read_issue && myTurn ? "Couldn't read your move: " + s.read_issue +
    ". Fix the board and press DONE again." : "");
  panel("pPrompt", s.prompt ? "x" : "");
  if (s.prompt) { $("promptText").textContent = s.prompt.text; $("btnPromptOk").style.display = isPlayer ? "" : "none"; }
  panel("pError", s.error || "");
  panel("pStartIssue", isPlayer && s.start_issue && !started ? "x" : "");
  if (s.start_issue) $("startIssueText").textContent = s.start_issue;

  // buttons
  const main = $("btnMain"), res = $("btnResign");
  $("actions").style.display = over ? "none" : "";
  if (!started) {
    main.textContent = s.reading ? "Checking the board…" : "START";
    main.disabled = !!(s.reading || s.busy || s.start_issue);
    res.textContent = "Cancel"; res.disabled = !!s.reading;
  } else if (tapMode) {
    main.textContent = myTurn ? "Tap your move on the board" : (s.turn === "w" ? "Moving your piece…" : "Robot's turn");
    main.disabled = true;
    res.textContent = "Resign"; res.disabled = !!s.busy;
  } else {
    main.textContent = s.reading ? "Reading…" : (myTurn ? "DONE" : "Robot's turn");
    main.disabled = !myTurn;
    res.textContent = "Resign"; res.disabled = !!s.busy;
  }
  $("pOver").classList.toggle("show", !!over);
  if (over) $("overText").textContent = over.text;

  // move-mode toggle (player only, real robot only, while a game runs)
  if (modePending !== null && (!!s.phone_move === modePending || performance.now() - modeAt > 5000)) modePending = null;
  $("modeBar").style.display = isPlayer && !sim && started && !over ? "" : "none";
  $("modeText").textContent = s.phone_move ? "Your moves: tap on the phone, the robot moves them"
                                           : "Your moves: on the real board, then DONE";
  const mb = $("btnMode");
  mb.textContent = modePending !== null ? "Switching…" : (s.phone_move ? "Move by hand instead" : "Tap on phone instead");
  mb.disabled = !myTurn || modePending !== null || !view.robot_online;

  renderBoard(s, isPlayer && tapMode && myTurn);
  camWatch(true);
  renderCaptured(s);
  renderEval(s.eval);
  renderMoves(s.moves || []);
  $("log").replaceChildren(...(s.log || []).slice().reverse().map((t) => li(t)));
  tickClocks();
}

function panel(id, text) {
  const p = $(id);
  p.classList.toggle("show", !!text);
  if (text && !p.children.length) p.textContent = text;
}

function li(t) { const e = document.createElement("li"); e.textContent = t; return e; }

// ---------------------------------------------------------------- board
const squares = {};
(function buildBoard() {
  const b = $("board");
  for (let r = 8; r >= 1; r--) for (let f = 0; f < 8; f++) {
    const name = FILES[f] + r, d = document.createElement("div");
    d.className = "sq " + ((f + r) % 2 === 0 ? "d" : "l");
    d.dataset.sq = name;
    if (r === 1) d.insertAdjacentHTML("beforeend", `<span class="c f">${FILES[f]}</span>`);
    if (f === 0) d.insertAdjacentHTML("beforeend", `<span class="c r">${r}</span>`);
    const pc = document.createElement("span"); pc.className = "pc"; d.appendChild(pc);
    d.addEventListener("click", () => tap(name));
    b.appendChild(d); squares[name] = { el: d, pc, base: d.className };
  }
})();

function renderBoard(s, canMove) {
  const pieces = s.pieces || {}, last = s.last || [], legal = canMove ? (s.legal || []) : [];
  if (!canMove) sel = null;
  const targets = sel ? legal.filter((u) => u.startsWith(sel)).map((u) => u.slice(2, 4)) : [];
  for (const [name, q] of Object.entries(squares)) {
    let cls = q.base;
    if (last[0] === name) cls += " from";
    if (last[1] === name) cls += " to";
    if (s.check === name) cls += " check";
    if (sel === name) cls += " sel";
    if (targets.includes(name)) cls += pieces[name] ? " ring" : " dot";
    q.el.className = cls;
    const p = pieces[name];
    q.pc.textContent = p ? GLYPH[p.toLowerCase()] + VS : "";
    q.pc.className = "pc " + (p ? (p === p.toUpperCase() ? "w" : "b") : "");
  }
}

function tap(name) {
  const s = view && view.state;
  if (!s || !view.you || !(s.mode === "sim" || s.phone_move)) return;
  const legal = s.legal || [];
  if (!legal.length) return;
  if (sel && sel !== name) {
    const mv = legal.find((u) => u.startsWith(sel + name));
    if (mv) {
      send({ type: "move", uci: mv.length === 5 ? sel + name + "q" : mv });
      sel = null; return renderGame(true);
    }
  }
  sel = legal.some((u) => u.startsWith(name)) && sel !== name ? name : null;
  renderGame(true);
}

function renderCaptured(s) {
  const have = {};
  for (const p of Object.values(s.pieces || {})) have[p] = (have[p] || 0) + 1;
  if (s.carry) have[s.carry] = (have[s.carry] || 0) + 1;
  const missing = (side) => Object.keys(START_COUNT).filter((p) => side(p))
    .flatMap((p) => Array(Math.max(0, START_COUNT[p] - (have[p] || 0))).fill(p))
    .sort((a, b) => VALUE[b.toLowerCase()] - VALUE[a.toLowerCase()]);
  const draw = (el, list) => el.replaceChildren(...list.map((p) => {
    const e = document.createElement("span");
    e.className = "pc " + (p === p.toUpperCase() ? "w" : "b"); e.style.fontSize = "20px";
    e.textContent = GLYPH[p.toLowerCase()] + VS; return e;
  }));
  draw($("capRobot"), missing((p) => p === p.toUpperCase()));   // your pieces the robot took
  draw($("capYou"), missing((p) => p === p.toLowerCase()));     // robot pieces you took
}

function renderEval(ev) {
  let share = 0.5;
  if (ev && ev.mate != null) share = ev.mate > 0 ? 1 : 0;
  else if (ev && ev.cp != null) share = 1 / (1 + Math.exp(-ev.cp / 400));
  $("evalFill").style.width = (share * 100).toFixed(1) + "%";
}

function renderMoves(sans) {
  const out = [];
  for (let i = 0; i < sans.length; i += 2) {
    const e = document.createElement("li");
    e.innerHTML = "<span></span><span></span>";
    e.children[0].textContent = sans[i]; e.children[1].textContent = sans[i + 1] || "";
    out.push(e);
  }
  $("moves").replaceChildren(...out);
}

// ---------------------------------------------------------------- clocks (smooth between updates)
function fmt(sec) {
  sec = Math.max(0, sec);
  if (sec < 10) return sec.toFixed(1);
  const t = Math.ceil(sec - 1e-9), m = Math.floor(t / 60), s = t % 60;
  return m + ":" + String(s).padStart(2, "0");
}

function tickClocks() {
  const s = view && view.state;
  if (!s || !s.clock) return;
  const c = s.clock, el = (performance.now() - recvAt) / 1000;
  const white = c.white - (c.running === "white" ? el : 0);
  const robot = c.robot + (c.running === "black" ? el : 0);
  $("clockYou").textContent = fmt(white);
  $("clockYou").classList.toggle("low", white < 60 && c.running === "white");
  if (c.black_left != null) {
    const left = c.black_left - (c.running === "black" ? el : 0);
    $("clockRobot").textContent = fmt(left);
    $("clockRobot").classList.toggle("low", left < 60 && c.running === "black");
    return;
  }
  const m = Math.floor(robot / 60), sec = Math.floor(robot % 60);
  $("clockRobot").textContent = m + ":" + String(sec).padStart(2, "0");
}
setInterval(tickClocks, 100);

// ---------------------------------------------------------------- lobby + buttons
const choice = { level: load("rc_level") || "Medium", minutes: +(load("rc_min") || 10), increment: +(load("rc_inc") || 0),
  mover: load("rc_mover") || "robot" };
function chips(id, key, num, store) {
  const box = $(id);
  for (const b of box.querySelectorAll("button")) {
    b.classList.toggle("on", String(choice[key]) === b.dataset.v);
    b.addEventListener("click", () => {
      choice[key] = num ? +b.dataset.v : b.dataset.v; save(store, b.dataset.v);
      for (const x of box.querySelectorAll("button")) x.classList.toggle("on", x === b);
    });
  }
}
chips("chipLevel", "level", false, "rc_level");
chips("chipMin", "minutes", true, "rc_min");
chips("chipInc", "increment", true, "rc_inc");
chips("chipMover", "mover", false, "rc_mover");
$("chipMover").addEventListener("click", () => render());

function start(force) {
  send({ type: "start", settings: { level: choice.level, minutes: choice.minutes, increment: choice.increment,
                                    phone_move: choice.mover !== "me" }, force: !!force });
}

// ---------------------------------------------------------------- camera picture (the laptop sends ~1 JPEG a second)
let camSent = null, camUrl = null, camAt = 0;
function camWatch(on) {
  on = on && $("camBox").open;
  if (on === camSent || !connected) return;
  camSent = on; send({ type: "cam", on });
  if (!on) { $("camImg").hidden = true; }
}
function showFrame(blob) {
  const url = URL.createObjectURL(blob), img = $("camImg");
  img.onload = () => { if (camUrl) URL.revokeObjectURL(camUrl); camUrl = url; };
  img.src = url; img.hidden = false; camAt = performance.now();
  $("camNote").textContent = "Live top-down view of the board.";
}
$("camBox").addEventListener("toggle", () => camWatch(view && !$("vGame").hidden && $("vGame").classList.contains("show")));
setInterval(() => {
  if (camSent && performance.now() - camAt > 4000) {
    $("camNote").textContent = "No camera picture right now (the robot may be in simulation or the camera is busy).";
    $("camImg").hidden = true;
  }
}, 2000);

$("btnStart").onclick = () => { inGame = true; start(false); };
$("btnSpectate").onclick = () => { spectating = true; render(); };
$("btnMain").onclick = () => {
  const s = view && view.state;
  if (!s) return;
  if (!s.started) start(false);
  else if (s.mode !== "sim" && !s.phone_move) send({ type: "done" });   // DONE only in move-by-hand mode
};
$("btnResign").onclick = () => {
  const s = view && view.state;
  if (s && !s.started) { send({ type: "cancel" }); inGame = false; return; }
  if (confirm("Resign this game?")) send({ type: "resign" });
};
$("btnMode").onclick = () => {
  const s = view && view.state;
  if (!s || !view.you || s.mode === "sim" || modePending !== null) return;
  modePending = !s.phone_move; modeAt = performance.now(); sel = null;
  send({ type: "mode", phone_move: modePending });
  renderGame(true);
  setTimeout(() => { if (modePending !== null) render(); }, 5200);   // un-stick the button if no reply came
};
$("btnPromptOk").onclick = () => send({ type: "prompt_ok" });
$("btnRecheck").onclick = () => start(false);
$("btnForce").onclick = () => start(true);
$("btnCancel").onclick = () => { send({ type: "cancel" }); inGame = false; };
$("btnAgain").onclick = () => { inGame = wasPlayer = false; spectating = false; render(); };

let toastTimer = 0;
function toast(text) {
  const t = $("toast"); t.textContent = text; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 3500);
}

connect();
