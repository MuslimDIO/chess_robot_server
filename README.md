# Robot Chess Web Page cuz why the fuck not

chess.shawarma.win/ for the fun of it

ana mesh fahem 7aga fuck you maram for not explaining this 
this laptop needs a key to log in 
server should have a config and he will add the robot chess then rebuild?
then the web page should be up but wont connect
need key

yeah makes sense maybe

## How it fits together

    phone (site/)  --->  /ws  <---  laptop (game/robot_chess.py --web)

- `relay.py` is a small WebSocket relay (Python 3.10+, `websockets` >= 13). The laptop connects out to it with the
  robot key, phones connect to it from the page. Only one phone is the player (whoever pressed START); everyone
  else can spectate.
- `site/` is the static phone page (`index.html`, `app.js`, `style.css`), served by nginx. It talks to `/ws` on
  the same host.

## Deploy

1. Import `deploy/robot-chess.nix` in the server's NixOS config. It runs `relay.py` as a systemd service on
   127.0.0.1:8765 and has nginx serve `site/` with `/ws` proxied to the relay.
2. Put the key in `/var/lib/robot-chess/relay.env`: `ROBOT_KEY=<some long secret>`. The laptop uses the same key.
3. `nixos-rebuild switch`. The page is then up; it says "robot offline" until the laptop connects.

Local test without nginx: `python relay.py --key test --port 8798 --static site`, then open
http://127.0.0.1:8798/.

## The two ways to make your moves (picked in the lobby, can be switched during the game)

- **Tap on phone – robot moves it** (default): tap your move on the phone board, the robot arm moves your piece on
  the real board. There is no DONE button in this mode.
- **I move on the board, then DONE**: move the piece yourself, take your hand away, press DONE; the camera reads
  the move. The phone board can't be tapped in this mode.

During a game the player sees a small switch under the DONE/Resign buttons. It only works on your turn while the
robot is idle (it sends `{type: "mode", phone_move: true/false}`, the relay forwards it to the laptop). In
simulation mode you always tap, and the switch is hidden.

## Camera view

The "Camera" box on the game screen shows the robot's top-down camera picture, about once a second. Anyone
(player or spectator) can open it; the laptop only sends pictures while at least one phone has the box open.

