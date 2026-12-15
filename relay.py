"""Robot Chess relay (runs on the server next to nginx).

    python3 relay.py --port 8765                          (key from the ROBOT_KEY environment variable)
    python3 relay.py --port 8765 --key test --static ../site   local test: also serves the web page folder

Phones and the robot laptop both connect here over a WebSocket at /ws. nginx serves the page folder and forwards /ws.

    phone  --->  /ws  <---  laptop (game/robot_chess.py --web)     the laptop connects OUT, needs no open port

The relay keeps:
  * the robot connection (authenticated with ROBOT_KEY) and the latest game state it sent;
  * ONE player: whoever pressed START gets a secret token (kept in the phone's localStorage). Only that phone can
    press DONE / Resign / make moves / switch the move mode. Everyone else gets "game in progress - spectate?" and a read-only view.
  * the player slot is freed when the game ends, or when a claimed game never started (timeout / player gone).

Needs: Python 3.10+, websockets >= 13 (new asyncio API).
"""
import argparse
import asyncio
import hmac
import json
import logging
import mimetypes
import os
import secrets
import time

from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Response

CLAIM_TIMEOUT = 180       # s: a claimed game that never starts is released
PLAYER_GRACE = 60         # s: claimed-but-not-started and the player's phone is gone -> released
LEVELS = ("Beginner", "Easy", "Medium", "Hard", "Expert")
PHONE_CMDS = ("done", "resign", "move", "cancel", "prompt_ok", "mode")
FRAME_MAX_AGE = 10        # s: a camera picture older than this is not sent to a phone that just joined

log = logging.getLogger("relay")


class Relay:
    def __init__(self, key):
        self.key = key
        self.robot = None             # websocket of the laptop
        self.state = None             # last state dict from the laptop
        self.phones = {}              # websocket -> token it presented (or None)
        self.player = None            # token of the current player
        self.claimed_at = 0.0
        self.player_seen = 0.0        # last time the player's phone was connected
        self.cam_subs = set()         # phones that watch the camera picture
        self.frame = None             # last camera JPEG from the laptop
        self.frame_at = 0.0
        self.cam_want_sent = None     # what the laptop was last told

    # ---------- helpers
    def game_running(self):
        s = self.state or {}
        return bool(s.get("started")) and not s.get("over")

    def active(self):
        """a game is in progress or being set up: new visitors are offered spectating"""
        return self.player is not None or self.game_running()

    def player_online(self):
        return any(t == self.player for t in self.phones.values()) if self.player else False

    def view_for(self, token):
        return {"type": "update", "robot_online": self.robot is not None, "active": self.active(),
                "you": self.player is not None and token == self.player,
                "spectators": len(self.phones), "state": self.state}

    async def send(self, ws, obj):
        try:
            await ws.send(json.dumps(obj))
        except ConnectionClosed:
            pass

    async def broadcast(self):
        await asyncio.gather(*(self.send(ws, self.view_for(t)) for ws, t in list(self.phones.items())))

    async def update_cam_want(self):
        """tell the laptop whether anybody watches the camera (it sends pictures only then)"""
        want = bool(self.cam_subs) and self.robot is not None
        if self.robot is not None and want != self.cam_want_sent:
            self.cam_want_sent = want
            await self.send(self.robot, {"type": "cam", "want": want})

    async def to_robot(self, obj):
        if self.robot is not None:
            await self.send(self.robot, obj)

    def release(self, why):
        if self.player is not None:
            log.info("player released (%s)", why)
        self.player = None

    # ---------- connections
    async def handler(self, ws):
        try:
            first = json.loads(await asyncio.wait_for(ws.recv(), 15))
        except Exception:
            return
        if first.get("type") == "robot_hello":
            if not self.key or not hmac.compare_digest(str(first.get("key", "")), self.key):
                await self.send(ws, {"type": "error", "text": "bad robot key"})
                log.warning("robot login with a wrong key from %s", ws.remote_address)
                return
            await self.robot_loop(ws)
        elif first.get("type") == "hello":
            await self.phone_loop(ws, first.get("token"))

    async def robot_loop(self, ws):
        if self.robot is not None:
            await self.robot.close(1000, "replaced by a new robot connection")
        self.robot = ws
        self.cam_want_sent = None
        log.info("robot connected from %s", ws.remote_address)
        await self.send(ws, {"type": "welcome", "player_online": self.player_online()})
        await self.broadcast()
        await self.update_cam_want()
        try:
            async for raw in ws:
                if isinstance(raw, (bytes, bytearray)):               # a camera picture (JPEG)
                    self.frame, self.frame_at = bytes(raw), time.time()
                    await asyncio.gather(*(self.send_bytes(p, self.frame) for p in list(self.cam_subs)))
                    continue
                msg = json.loads(raw)
                if msg.get("type") == "state":
                    self.state = msg.get("state")
                    if self.state and self.state.get("over"):
                        self.release("game over")
                    await self.broadcast()
                elif msg.get("type") == "notice" and self.player:     # message for the player's phone only
                    for p, t in list(self.phones.items()):
                        if t == self.player:
                            await self.send(p, {"type": "notice", "text": msg.get("text", "")})
        except (ConnectionClosed, ValueError):
            pass
        finally:
            if self.robot is ws:
                self.robot = None
                log.info("robot disconnected")
                await self.broadcast()

    async def send_bytes(self, ws, data):
        try:
            await ws.send(data)
        except ConnectionClosed:
            pass

    async def phone_loop(self, ws, token):
        token = token if isinstance(token, str) and token else None
        self.phones[ws] = token
        if token and token == self.player:
            self.player_seen = time.time()
        await self.send(ws, self.view_for(token))
        await self.broadcast()                   # spectator count
        try:
            async for raw in ws:
                if len(raw) > 4000:
                    continue
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                await self.phone_msg(ws, msg)
        except ConnectionClosed:
            pass
        finally:
            t = self.phones.pop(ws, None)
            self.cam_subs.discard(ws)
            await self.update_cam_want()
            if t and t == self.player:
                self.player_seen = time.time()
                await self.to_robot({"type": "player", "online": self.player_online()})
            await self.broadcast()

    async def phone_msg(self, ws, msg):
        kind, token = msg.get("type"), self.phones.get(ws)
        is_player = token is not None and token == self.player
        if kind == "start":
            if self.robot is None:
                return await self.send(ws, {"type": "notice", "text": "The robot is offline right now."})
            if self.active() and not is_player:
                return await self.send(ws, {"type": "busy"})
            st = msg.get("settings") or {}
            settings = {"level": st.get("level") if st.get("level") in LEVELS else "Medium",
                        "minutes": min(60, max(1, int(st.get("minutes", 10)))),
                        "increment": min(30, max(0, int(st.get("increment", 0)))),
                        "phone_move": bool(st.get("phone_move", False))}
            if not is_player:
                token = secrets.token_urlsafe(18)
                self.player = token
                self.phones[ws] = token
                log.info("new player, settings %s", settings)
            self.claimed_at = self.player_seen = time.time()
            await self.send(ws, {"type": "token", "token": token})
            await self.to_robot({"type": "cmd", "cmd": "start", "settings": settings, "force": bool(msg.get("force"))})
            await self.broadcast()
        elif kind in PHONE_CMDS:
            if not is_player:
                return await self.send(ws, {"type": "notice", "text": "Only the player can do that."})
            if self.robot is None:
                return await self.send(ws, {"type": "notice", "text": "The robot is offline right now."})
            cmd = {"type": "cmd", "cmd": kind}
            if kind == "move":
                cmd["uci"] = str(msg.get("uci", ""))[:5]
            elif kind == "mode":                                 # switch tap-on-phone <-> move-by-hand mid-game
                cmd["phone_move"] = bool(msg.get("phone_move"))
            await self.to_robot(cmd)
            if kind == "cancel" and not self.game_running():
                self.release("cancelled before start")
                await self.broadcast()
        elif kind == "cam":                                      # anybody may watch the camera
            if msg.get("on"):
                self.cam_subs.add(ws)
                if self.frame is not None and time.time() - self.frame_at < FRAME_MAX_AGE:
                    await self.send_bytes(ws, self.frame)
            else:
                self.cam_subs.discard(ws)
            await self.update_cam_want()
        elif kind == "ping":
            await self.send(ws, {"type": "pong"})

    # ---------- housekeeping
    async def janitor(self):
        while True:
            await asyncio.sleep(2)
            if self.player and not self.game_running():
                now = time.time()
                gone = not self.player_online() and now - self.player_seen > PLAYER_GRACE
                if now - self.claimed_at > CLAIM_TIMEOUT or gone:
                    self.release("claimed game never started" if not gone else "player left before the start")
                    await self.to_robot({"type": "cmd", "cmd": "cancel"})
                    await self.broadcast()


def static_handler(root):
    root = os.path.abspath(root)

    def process_request(connection, request):
        path = request.path.split("?", 1)[0]
        if path == "/ws":
            return None                                        # WebSocket handshake
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        full = os.path.abspath(os.path.join(root, rel))
        if not full.startswith(root) or not os.path.isfile(full):
            return connection.respond(404, "not found\n")
        with open(full, "rb") as fh:
            body = fh.read()
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        return Response(200, "OK", Headers([("Content-Type", ctype), ("Content-Length", str(len(body))),
                                            ("Cache-Control", "no-cache")]), body)
    return process_request


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--key", default=os.environ.get("ROBOT_KEY", ""), help="robot key (default: $ROBOT_KEY)")
    ap.add_argument("--static", help="also serve this folder over HTTP (local testing without nginx)")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if not a.key:
        log.warning("no ROBOT_KEY set: the robot cannot log in")
    relay = Relay(a.key)
    pr = static_handler(a.static) if a.static else None
    async with serve(relay.handler, a.host, a.port, process_request=pr, max_size=2 ** 20,
                     ping_interval=20, ping_timeout=20):
        log.info("relay on %s:%d%s", a.host, a.port, f" (serving {a.static})" if a.static else "")
        await relay.janitor()


if __name__ == "__main__":
    asyncio.run(main())
