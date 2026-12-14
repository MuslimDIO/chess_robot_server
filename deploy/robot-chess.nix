{ pkgs, ... }:

let
  domain = "chess.shawarma.win";
  python = pkgs.python3.withPackages (ps: [ ps.websockets ]);
in
{
  systemd.services.robot-chess-relay = {
    description = "Robot Chess relay";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];
    serviceConfig = {
      ExecStart = "${python}/bin/python3 ${../relay.py} --host 127.0.0.1 --port 8765";
      EnvironmentFile = "/var/lib/robot-chess/relay.env";
      DynamicUser = true;
      Restart = "always";
      RestartSec = 2;
      NoNewPrivileges = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
    };
  };

  services.nginx.virtualHosts.${domain} = {
    root = "${../site}";
    locations."/".extraConfig = ''
      add_header Cache-Control "no-cache";
    '';
    locations."/ws" = {
      proxyPass = "http://127.0.0.1:8765";
      proxyWebsockets = true;
      extraConfig = ''
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
      '';
    };
  };
}
