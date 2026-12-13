"""Vercel Python function for authenticated, saved-turn Dutch speech."""
from http.server import BaseHTTPRequestHandler
from urllib.parse import urlsplit
from server.cloud_voice import handle_voice, load_config


class handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        # Request data and authentication material must not enter application logs.
        pass

    def _send(self, status, headers, body):
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if urlsplit(self.path).path != "/api/voice":
            return self._send(404, {"Content-Type": "application/json", "Cache-Control": "no-store"}, b'{"error":"Niet gevonden."}')
        length = self.headers.get("Content-Length", "")
        if not length.isdigit() or int(length) > 4096 or self.headers.get("Transfer-Encoding"):
            return self._send(413, {"Content-Type": "application/json", "Cache-Control": "no-store"}, b'{"error":"Het verzoek is te groot."}')
        headers = {}
        for name in self.headers.keys():
            values = self.headers.get_all(name) or []
            headers[name.lower()] = ("; " if name.lower() == "cookie" else ",").join(values)
        result = handle_voice(headers, self.rfile.read(int(length)), load_config(), self.client_address[0])
        return self._send(*result)

    def do_GET(self):
        self._send(405, {"Content-Type": "application/json", "Cache-Control": "no-store", "Allow": "POST"}, b'{"error":"Gebruik POST."}')
