import base64
import hashlib
import hmac
import json
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote
from unittest.mock import patch
from server.cloud_voice import (CloudVoiceService, PiperEngine, VoiceError, guard_request, handle_voice,
                               read_saved_session, segments, validated_timings, verify_session_cookie)

SID = "11111111-1111-4111-8111-111111111111"
TID = "22222222-2222-4222-8222-222222222222"
CONFIG = {"VERCEL": "1", "VTO_ACCESS_TOKEN": "fixture-access-not-production",
          "VTO_SESSION_SECRET": "fixture-signing-secret-" * 3, "VTO_PUBLIC_URL": "https://vto.example.test"}
TEXT = "De fiscale voorwaarden moeten aan de beschikbare bronnen worden getoetst."


def cookie(config=CONFIG, now=None, **changes):
    now = int(time.time()) if now is None else now
    data = {"v": 1, "exp": now + 28800, "tokenHash": hashlib.sha256(config["VTO_ACCESS_TOKEN"].encode()).hexdigest(), "nonce": "fixture_nonce_1234567890"}
    data.update(changes)
    payload = base64.urlsafe_b64encode(json.dumps(data, separators=(",", ":")).encode()).decode().rstrip("=")
    signature = base64.urlsafe_b64encode(hmac.new(config["VTO_SESSION_SECRET"].encode(), payload.encode(), hashlib.sha256).digest()).decode().rstrip("=")
    return payload + "." + signature


def headers():
    return {"host": "vto.example.test", "origin": "https://vto.example.test", "content-type": "application/json", "cookie": "vto_session=" + cookie()}


class VoiceTests(unittest.TestCase):
    def test_cookie_contract_expiry_rotation_and_invalid_fields(self):
        value = cookie(now=1800000000)
        self.assertTrue(verify_session_cookie(value, CONFIG, 1800000001))
        self.assertFalse(verify_session_cookie(value, CONFIG, 1800028800))
        self.assertFalse(verify_session_cookie(value + "x", CONFIG, 1800000001))
        self.assertFalse(verify_session_cookie(value, dict(CONFIG, VTO_ACCESS_TOKEN="rotated"), 1800000001))
        for change in ({"v": True}, {"nonce": "short"}, {"exp": 1900000000}, {"extra": 1}, {"tokenHash": "bad"}):
            self.assertFalse(verify_session_cookie(cookie(now=1800000000, **change), CONFIG, 1800000001))

    def test_gate_precedes_storage_and_model_for_bad_cookie_origin_and_body(self):
        calls = []
        reader = lambda *_args: calls.append("storage")
        model = SimpleNamespace(synthesize=lambda *_args: calls.append("model"))
        body = json.dumps({"sessionId": SID, "turnId": TID}).encode()
        bad_cookie = dict(headers(), cookie="vto_session=bad")
        self.assertEqual(handle_voice(bad_cookie, body, CONFIG, session_reader=reader, service=model)[0], 401)
        self.assertEqual(handle_voice(dict(headers(), origin="https://evil.test"), body, CONFIG, session_reader=reader, service=model)[0], 403)
        self.assertEqual(handle_voice(dict(headers(), **{"sec-fetch-site": "cross-site"}), body, CONFIG, session_reader=reader, service=model)[0], 403)
        self.assertEqual(handle_voice(headers(), body, {}, session_reader=reader, service=model)[0], 503)
        arbitrary = json.dumps({"sessionId": SID, "turnId": TID, "text": "arbitrary text"}).encode()
        self.assertEqual(handle_voice(headers(), arbitrary, CONFIG, session_reader=reader, service=model)[0], 400)
        self.assertEqual(calls, [])

    def test_saved_turn_only_audio_and_numeric_phrase_headers(self):
        calls = []
        def reader(config, session_id):
            calls.append(session_id)
            return {"id": SID, "turns": [{"id": TID, "text": TEXT, "agent": "analyst"}]}
        def synthesize(text, agent):
            self.assertEqual((text, agent), (TEXT, "analyst"))
            return b"\xff\xfbfixture", [[0, 1.5, 0, len(TEXT)]], "miss"
        status, response_headers, audio = handle_voice(headers(), json.dumps({"sessionId": SID, "turnId": TID, "priority": "prefetch"}).encode(), CONFIG, session_reader=reader, service=SimpleNamespace(synthesize=synthesize))
        self.assertEqual(status, 200)
        self.assertEqual(response_headers["Content-Type"], "audio/mpeg")
        self.assertEqual(response_headers["X-VTO-Captions"], "segments")
        self.assertEqual(response_headers["Cache-Control"], "no-store")
        self.assertEqual(json.loads(response_headers["X-VTO-Timing"]), [[0, 1.5, 0, len(TEXT)]])
        self.assertTrue(audio.startswith(b"\xff\xfb"))
        self.assertEqual(calls, [SID])

    def test_unknown_turn_and_storage_exception_do_not_reach_synthesis_or_leak_details(self):
        body = json.dumps({"sessionId": SID, "turnId": TID}).encode()
        model = SimpleNamespace(synthesize=lambda *_args: self.fail("must not synthesize"))
        self.assertEqual(handle_voice(headers(), body, CONFIG, session_reader=lambda *_args: {"turns": []}, service=model)[0], 404)
        def broken(*_args):
            raise RuntimeError("private-cosmos-credential")
        status, _, result = handle_voice(headers(), body, CONFIG, session_reader=broken, service=model)
        self.assertEqual(status, 503)
        self.assertNotIn(b"private-cosmos-credential", result)

    def test_request_guard_does_not_accept_arbitrary_hosts_or_proxy_protocol(self):
        for extra in ({"host": "other.vercel.app"}, {"x-forwarded-proto": "http"}, {"host": "vto.example.test,evil.test"}):
            with self.assertRaises(VoiceError):
                guard_request(dict(headers(), **extra), CONFIG)
        with self.assertRaises(VoiceError):
            guard_request(dict(headers(), **{"content-type": "text/plain"}), CONFIG)

    def test_cosmos_read_is_signed_partition_scoped_and_refuses_source_containers(self):
        config = dict(CONFIG, AZURE_COSMOS_ENDPOINT="https://fixture.documents.azure.com", AZURE_COSMOS_KEY=base64.b64encode(b"fixture-master-key" * 3).decode(), AZURE_COSMOS_DATABASE_NAME="AppDB", AZURE_COSMOS_VTO_CONTAINER="AgenticVTO", VTO_WORKSPACE_ID="workspace")
        document = {"id": "session:" + SID, "workspaceId": "workspace", "kind": "session", "schemaVersion": 1, "data": {"id": SID, "turns": []}}
        class Response:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *_args): return None
            def read(self, _limit): return json.dumps(document).encode()
        class Opener:
            request = None
            def open(self, request, timeout): self.request = request; return Response()
        opener = Opener()
        self.assertEqual(read_saved_session(config, SID, opener)["id"], SID)
        request = opener.request
        self.assertEqual(request.method, "GET")
        self.assertIn("session%3A" + SID, request.full_url)
        received = {key.lower(): value for key, value in request.headers.items()}
        self.assertEqual(json.loads(received["x-ms-documentdb-partitionkey"]), ["workspace"])
        resource = "dbs/AppDB/colls/AgenticVTO/docs/session:" + SID
        signed = "get\ndocs\n" + resource + "\n" + received["x-ms-date"].lower() + "\n\n"
        signature = base64.b64encode(hmac.new(base64.b64decode(config["AZURE_COSMOS_KEY"]), signed.encode(), hashlib.sha256).digest()).decode()
        self.assertEqual(unquote(received["authorization"]), "type=master&ver=1.0&sig=" + signature)
        document["workspaceId"] = "foreign"
        with self.assertRaises(VoiceError) as error: read_saved_session(config, SID, opener)
        self.assertEqual(error.exception.status, 404)
        for name in ("taxapp", "Articles", "CharlesWeeklySignals"):
            with self.assertRaises(VoiceError): read_saved_session(dict(config, AZURE_COSMOS_VTO_CONTAINER=name), SID, opener)

    def test_warm_engine_cache_lru_and_bounded_admission(self):
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory) / "fixture.onnx"
            model.write_bytes(b"model")
            Path(str(model) + ".json").write_text("{}")
            calls = []
            class Engine:
                def __init__(self, _path): calls.append("load")
                def synthesize(self, text, _speaker, _deadline): calls.append(text); return b"\xff\xfb" + b"x" * 18, [[0, 1, 0, len(text)]]
            service = CloudVoiceService(engine_factory=Engine, model=model, max_cache=40)
            self.assertEqual(service.synthesize("first", "chair")[2], "miss")
            self.assertEqual(service.synthesize("first", "chair")[2], "hit")
            service.synthesize("second", "chair")
            service.synthesize("third", "chair")
            self.assertEqual(service.cache_bytes, 40)
            self.assertEqual(len(service.cache), 2)
            self.assertEqual(calls.count("load"), 1)
            for _ in range(3): service.admission.acquire()
            try:
                with self.assertRaises(VoiceError) as error: service.synthesize("blocked", "chair")
                self.assertEqual(error.exception.status, 429)
            finally:
                for _ in range(3): service.admission.release()

    def test_real_segment_durations_use_utf16_offsets_without_word_timestamps(self):
        text = "📌 " + ("een woord " * 45) + ". Nog een laatste zin om te bespreken."
        class Encoder:
            def set_bit_rate(self, *_args): pass
            def set_in_sample_rate(self, *_args): pass
            def set_channels(self, *_args): pass
            def set_quality(self, *_args): pass
            def encode(self, _pcm): return b"\xff\xfbdata"
            def flush(self): return b"end"
        class Voice:
            config = SimpleNamespace(sample_rate=100)
            def synthesize(self, text, syn_config):
                yield SimpleNamespace(audio_int16_bytes=b"\0\0" * 100, sample_rate=100, sample_width=2, sample_channels=1)
        engine = PiperEngine.__new__(PiperEngine)
        engine.voice, engine.encoder_type, engine.synthesis_config = Voice(), Encoder, lambda **kwargs: kwargs
        audio, timings = engine.synthesize(text, 0, time.monotonic() + 10)
        self.assertTrue(audio.startswith(b"\xff\xfb"))
        self.assertEqual(len(timings), len(segments(text)))
        self.assertTrue(all(row[3] - row[2] <= 96 for row in timings))
        self.assertEqual(timings[0][:2], [0, 1])
        self.assertEqual(timings[-1][3], len(text.encode("utf-16-le")) // 2)
        self.assertIsNotNone(validated_timings(timings, text))
        self.assertIsNotNone(validated_timings([[i, i + 1, i, i + 1] for i in range(128)], "x" * 128))
        self.assertIsNone(validated_timings([[i, i + 1, i, i + 1] for i in range(129)], "x" * 129))
        self.assertIsNone(validated_timings([[0, float("nan"), 0, 3]], text))
        self.assertIsNone(validated_timings([[0, 1, 0, 10000]], text))
        self.assertIsNone(validated_timings([[0, 1, 0, 10], [0.5, 2, 5, 20]], text))
        with patch("server.cloud_voice.MAX_PCM", 10):
            with self.assertRaises(VoiceError): engine.synthesize(text, 0, time.monotonic() + 10)


if __name__ == "__main__":
    unittest.main()
