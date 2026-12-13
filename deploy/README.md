# Apache Socket.IO upgrade

The live browser check on 2026-12-13 connected to muddygame.net using Socket.IO polling, but WebSocket upgrades and a standalone WebSocket handshake returned HTTP 400. The HTTP response identifies Apache 2.4.52. The live virtual-host configuration is not in this repository, so the proposed change has not been applied or tested against that configuration.

`apache-socketio.conf` supplies the Socket.IO route with explicit WebSocket upgrade support. Apache supports this `ProxyPass` option from 2.4.47 onward. [Apache documentation](https://httpd.apache.org/docs/2.4/mod/mod_proxy.html#basicexamples).

Apply on the server:

1. Locate muddygame.net's active HTTPS virtual host with `sudo apache2ctl -S`.
2. Confirm that `127.0.0.1:3000` is the upstream used by its working `/status` proxy. Adjust the snippet if the deployed Node server uses another address or port.
3. Replace any existing `/socket.io/` proxy rule with the snippet, before broader `ProxyPass` rules. Keep the site's existing TLS, static-file, and other API settings.
4. Enable the required modules with `sudo a2enmod proxy proxy_http`.
5. Run `sudo apache2ctl configtest`. Only after it reports `Syntax OK`, run `sudo systemctl reload apache2`.
6. Reload the game and connect. The `/socket.io/?EIO=4&transport=websocket…` request should return **101 Switching Protocols**, and `socket.io.engine.transport.name` in the browser console should become `websocket`.

The route timeout is 60 seconds, exceeding this server's 10-second heartbeat interval plus 30-second timeout. Polling remains available if a user's network cannot use WebSockets. [Socket.IO proxy guidance](https://socket.io/docs/v4/reverse-proxy/).
