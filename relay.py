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

CLAIM_TIMEOUT = 180
PLAYER_GRACE = 60
LEVELS = ("Beginner", "Easy", "Medium", "Hard", "Expert")
PHONE_COMMANDS = ("done", "resign", "move", "cancel", "prompt_ok")

log = logging.getLogger("relay")


class Relay:
    def __init__(self, key):
        self.key = key
        self.robot = None
        self.state = None
        self.phones = {}
        self.player = None
        self.claimed_at = 0.0
        self.player_seen = 0.0

    def game_running(self):
        state = self.state or {}
        return bool(state.get("started")) and not state.get("over")

    def active(self):
        return self.player is not None or self.game_running()

    def player_online(self):
        if not self.player:
            return False
        return any(t == self.player for t in self.phones.values())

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

    async def to_robot(self, obj):
        if self.robot is not None:
            await self.send(self.robot, obj)

    def release(self, reason):
        if self.player is not None:
            log.info("player released (%s)", reason)
        self.player = None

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
        log.info("robot connected from %s", ws.remote_address)
        await self.send(ws, {"type": "welcome", "player_online": self.player_online()})
        await self.broadcast()
        try:
            async for raw in ws:
                msg = json.loads(raw)
                if msg.get("type") == "state":
                    self.state = msg.get("state")
                    if self.state and self.state.get("over"):
                        self.release("game over")
                    await self.broadcast()
                elif msg.get("type") == "notice" and self.player:
                    for phone, token in list(self.phones.items()):
                        if token == self.player:
                            await self.send(phone, {"type": "notice", "text": msg.get("text", "")})
        except (ConnectionClosed, ValueError):
            pass
        finally:
            if self.robot is ws:
                self.robot = None
                log.info("robot disconnected")
                await self.broadcast()

    async def phone_loop(self, ws, token):
        token = token if isinstance(token, str) and token else None
        self.phones[ws] = token
        if token and token == self.player:
            self.player_seen = time.time()
        await self.send(ws, self.view_for(token))
        await self.broadcast()
        try:
            async for raw in ws:
                if len(raw) > 4000:
                    continue
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                await self.phone_message(ws, msg)
        except ConnectionClosed:
            pass
        finally:
            token = self.phones.pop(ws, None)
            if token and token == self.player:
                self.player_seen = time.time()
                await self.to_robot({"type": "player", "online": self.player_online()})
            await self.broadcast()

    async def phone_message(self, ws, msg):
        kind, token = msg.get("type"), self.phones.get(ws)
        is_player = token is not None and token == self.player
        if kind == "start":
            if self.robot is None:
                return await self.send(ws, {"type": "notice", "text": "The robot is offline right now."})
            if self.active() and not is_player:
                return await self.send(ws, {"type": "busy"})
            asked = msg.get("settings") or {}
            settings = {"level": asked.get("level") if asked.get("level") in LEVELS else "Medium",
                        "minutes": min(60, max(1, int(asked.get("minutes", 10)))),
                        "increment": min(30, max(0, int(asked.get("increment", 0))))}
            if not is_player:
                token = secrets.token_urlsafe(18)
                self.player = token
                self.phones[ws] = token
                log.info("new player, settings %s", settings)
            self.claimed_at = self.player_seen = time.time()
            await self.send(ws, {"type": "token", "token": token})
            await self.to_robot({"type": "cmd", "cmd": "start", "settings": settings, "force": bool(msg.get("force"))})
            await self.broadcast()
        elif kind in PHONE_COMMANDS:
            if not is_player:
                return await self.send(ws, {"type": "notice", "text": "Only the player can do that."})
            if self.robot is None:
                return await self.send(ws, {"type": "notice", "text": "The robot is offline right now."})
            command = {"type": "cmd", "cmd": kind}
            if kind == "move":
                command["uci"] = str(msg.get("uci", ""))[:5]
            await self.to_robot(command)
            if kind == "cancel" and not self.game_running():
                self.release("cancelled before start")
                await self.broadcast()
        elif kind == "ping":
            await self.send(ws, {"type": "pong"})

    async def janitor(self):
        while True:
            await asyncio.sleep(2)
            if self.player and not self.game_running():
                now = time.time()
                gone = not self.player_online() and now - self.player_seen > PLAYER_GRACE
                if now - self.claimed_at > CLAIM_TIMEOUT or gone:
                    self.release("player left before the start" if gone else "claimed game never started")
                    await self.to_robot({"type": "cmd", "cmd": "cancel"})
                    await self.broadcast()


def static_handler(root):
    root = os.path.abspath(root)

    def process_request(connection, request):
        path = request.path.split("?", 1)[0]
        if path == "/ws":
            return None
        name = "index.html" if path in ("/", "") else path.lstrip("/")
        full = os.path.abspath(os.path.join(root, name))
        if not full.startswith(root) or not os.path.isfile(full):
            return connection.respond(404, "not found\n")
        with open(full, "rb") as fh:
            body = fh.read()
        content_type = mimetypes.guess_type(full)[0] or "application/octet-stream"
        headers = Headers([("Content-Type", content_type), ("Content-Length", str(len(body))),
                           ("Cache-Control", "no-cache")])
        return Response(200, "OK", headers, body)
    return process_request


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--key", default=os.environ.get("ROBOT_KEY", ""))
    parser.add_argument("--static")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if not args.key:
        log.warning("no ROBOT_KEY set: the robot cannot log in")
    relay = Relay(args.key)
    handler = static_handler(args.static) if args.static else None
    async with serve(relay.handler, args.host, args.port, process_request=handler, max_size=2 ** 20,
                     ping_interval=20, ping_timeout=20):
        log.info("relay on %s:%d", args.host, args.port)
        await relay.janitor()


if __name__ == "__main__":
    asyncio.run(main())
