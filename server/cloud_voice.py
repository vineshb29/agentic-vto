"""Authenticated, saved-turn-only cloud speech; no provider calls precede the access gate."""
import base64
import hashlib
import hmac
import json
import math
import os
import re
import threading
import time
from collections import OrderedDict
from email.utils import formatdate
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from server.speech_segments import caption_segments as segments, is_caption_timing, CAPTION_MODE, MAX_SEGMENTS, SEGMENT_VERSION

LIFETIME = 8 * 60 * 60
MAX_PCM = 8 * 1024 * 1024
MAX_MP3 = 3 * 1024 * 1024
MAX_CACHE = 32 * 1024 * 1024
MAX_DOCUMENT = 2 * 1024 * 1024
ROOT = Path(__file__).resolve().parent.parent
SPEAKERS = {"chair": 0, "analyst": 1, "challenger": 2, "practitioner": 3}
UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
CONFIG_KEYS = ("VERCEL", "PORT", "VTO_ACCESS_TOKEN", "VTO_SESSION_SECRET", "VTO_PUBLIC_URL", "VERCEL_URL",
               "VERCEL_PROJECT_PRODUCTION_URL", "AZURE_COSMOS_ENDPOINT", "AZURE_COSMOS_KEY",
               "AZURE_COSMOS_DATABASE_NAME", "AZURE_COSMOS_VTO_CONTAINER", "VTO_WORKSPACE_ID")


class VoiceError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def load_config():
    # Local application speech uses Node's project-file configuration, not this Vercel entrypoint.
    return {key: os.environ[key] for key in CONFIG_KEYS if key in os.environ} if os.environ.get("VERCEL") == "1" else {}


def auth_configured(config):
    token, secret = config.get("VTO_ACCESS_TOKEN"), config.get("VTO_SESSION_SECRET")
    return isinstance(token, str) and 0 < len(token) <= 4096 and isinstance(secret, str) and len(secret) >= 32


def _decode(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise ValueError()
    raw = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
    if base64.urlsafe_b64encode(raw).decode().rstrip("=") != value:
        raise ValueError()
    return raw


def verify_session_cookie(cookie, config, now=None):
    if not auth_configured(config) or not isinstance(cookie, str) or len(cookie) > 4096:
        return False
    now = int(time.time()) if now is None else now
    try:
        payload, signature = cookie.split(".")
        expected = hmac.new(config["VTO_SESSION_SECRET"].encode("utf-8"), payload.encode("ascii"), hashlib.sha256).digest()
        if not hmac.compare_digest(_decode(signature), expected):
            return False
        value = json.loads(_decode(payload).decode("utf-8"))
        if not isinstance(value, dict) or set(value) != {"v", "exp", "tokenHash", "nonce"}:
            return False
        if type(value["v"]) is not int or value["v"] != 1 or type(value["exp"]) is not int or not now < value["exp"] <= now + LIFETIME + 60:
            return False
        if not isinstance(value["nonce"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", value["nonce"]):
            return False
        if not isinstance(value["tokenHash"], str) or not re.fullmatch(r"[a-f0-9]{64}", value["tokenHash"]):
            return False
        return hmac.compare_digest(value["tokenHash"], hashlib.sha256(config["VTO_ACCESS_TOKEN"].encode("utf-8")).hexdigest())
    except (ValueError, TypeError, UnicodeError, KeyError):
        return False


def read_cookie(header):
    if not isinstance(header, str) or len(header) > 8192:
        return None
    matches = [part.strip()[12:] for part in header.split(";") if part.strip().startswith("vto_session=")]
    return matches[0] if len(matches) == 1 else None


def _origin(value, bare=False):
    if not isinstance(value, str) or re.search(r"[\s\\]", value):
        return None
    try:
        url = urlsplit("https://" + value if bare else value)
        if url.scheme != "https" or not url.hostname or url.username or url.password or url.path not in ("", "/") or url.query or url.fragment:
            return None
        host = url.hostname.lower()
        return "https://" + host + (":" + str(url.port) if url.port and url.port != 443 else "")
    except ValueError:
        return None


def guard_request(headers, config, peer_address=""):
    cloud = config.get("VERCEL") == "1"
    host = headers.get("x-forwarded-host", headers.get("host", "")) if cloud else headers.get("host", "")
    if not isinstance(host, str) or re.search(r"[\s/@\\?#,]", host):
        raise VoiceError(403, "Dit aanvraagadres is niet toegestaan.")
    if cloud:
        if headers.get("x-forwarded-proto", "https") != "https":
            raise VoiceError(403, "Gebruik een beveiligde verbinding.")
        target = _origin(host, True)
        allowed = {_origin(config.get("VTO_PUBLIC_URL")), _origin(config.get("VERCEL_URL"), True), _origin(config.get("VERCEL_PROJECT_PRODUCTION_URL"), True)} - {None}
        if not target or target not in allowed:
            raise VoiceError(403, "Dit aanvraagadres is niet toegestaan.")
    else:
        port = str(config.get("PORT", "4310"))
        if peer_address not in ("127.0.0.1", "::1", "::ffff:127.0.0.1") or host.lower() not in ("127.0.0.1:" + port, "localhost:" + port, "[::1]:" + port):
            raise VoiceError(403, "Dit lokale aanvraagadres is niet toegestaan.")
        target = "http://" + host.lower()
    if headers.get("origin") and headers["origin"] != target:
        raise VoiceError(403, "Een verzoek vanaf een andere website is niet toegestaan.")
    if headers.get("sec-fetch-site") and headers["sec-fetch-site"] not in ("same-origin", "none"):
        raise VoiceError(403, "Een verzoek vanaf een andere website is niet toegestaan.")
    if not re.match(r"^application/json(?:\s*;|$)", headers.get("content-type", ""), re.I):
        raise VoiceError(415, "Gebruik een JSON-verzoek.")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def read_saved_session(config, session_id, opener=None):
    database = config.get("AZURE_COSMOS_DATABASE_NAME", "")
    container = config.get("AZURE_COSMOS_VTO_CONTAINER", "")
    workspace = config.get("VTO_WORKSPACE_ID", "")
    endpoint = config.get("AZURE_COSMOS_ENDPOINT", "")
    try:
        parsed = urlsplit(endpoint)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/"):
            raise ValueError()
        if not all(isinstance(v, str) and 0 < len(v) <= 120 and not re.search(r"[/\\?#%\x00-\x1f]", v) for v in (database, container, workspace)):
            raise ValueError()
        if container.lower() in ("taxapp", "articles", "charlesweeklysignals"):
            raise ValueError()
        key = base64.b64decode(config["AZURE_COSMOS_KEY"], validate=True)
        if not UUID.fullmatch(session_id):
            raise ValueError()
    except (ValueError, TypeError, KeyError):
        raise VoiceError(503, "De cloudopslag is niet veilig geconfigureerd.") from None
    document_id = "session:" + session_id
    resource = "dbs/" + database + "/colls/" + container + "/docs/" + document_id
    date = formatdate(usegmt=True)
    message = "get\ndocs\n" + resource + "\n" + date.lower() + "\n\n"
    signature = base64.b64encode(hmac.new(key, message.encode(), hashlib.sha256).digest()).decode()
    authorization = quote("type=master&ver=1.0&sig=" + signature, safe="")
    request = Request(endpoint.rstrip("/") + "/" + quote(resource, safe="/"), headers={
        "authorization": authorization, "x-ms-date": date, "x-ms-version": "2018-12-31",
        "x-ms-documentdb-partitionkey": json.dumps([workspace], separators=(",", ":")),
    }, method="GET")
    try:
        with (opener or build_opener(NoRedirect())).open(request, timeout=15) as response:
            if response.status != 200:
                raise VoiceError(503, "Het opgeslagen gesprek kon niet worden geladen.")
            raw = response.read(MAX_DOCUMENT + 1)
        if len(raw) > MAX_DOCUMENT:
            raise ValueError()
        doc = json.loads(raw)
        data = doc.get("data")
        if doc.get("id") != document_id or doc.get("workspaceId") != workspace or doc.get("kind") != "session" or doc.get("schemaVersion") != 1 or not isinstance(data, dict) or data.get("id") != session_id:
            raise VoiceError(404, "Dit gesprek is niet gevonden.")
        return data
    except HTTPError as error:
        raise VoiceError(404 if error.code == 404 else 503, "Het opgeslagen gesprek kon niet worden geladen.") from None
    except VoiceError:
        raise
    except Exception:
        raise VoiceError(503, "Het opgeslagen gesprek kon niet worden geladen.") from None





class PiperEngine:
    def __init__(self, model):
        import onnxruntime
        import lameenc
        from piper import PiperVoice, SynthesisConfig
        from piper.config import PiperConfig
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
        with open(str(model) + ".json", encoding="utf-8") as source:
            config = PiperConfig.from_dict(json.load(source))
        self.voice = PiperVoice(config=config, session=onnxruntime.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"]))
        self.synthesis_config, self.encoder_type = SynthesisConfig, lameenc.Encoder

    def synthesize(self, text, speaker, deadline):
        rate, samples, pcm_size = self.voice.config.sample_rate, 0, 0
        encoder = self.encoder_type()
        encoder.set_bit_rate(64)
        encoder.set_in_sample_rate(rate)
        encoder.set_channels(1)
        encoder.set_quality(2)
        encoded, timings = bytearray(), []
        for first, last in segments(text):
            before = samples
            if time.monotonic() > deadline:
                raise VoiceError(503, "De spraakaanvraag duurde te lang.")
            for chunk in self.voice.synthesize(text[first:last], syn_config=self.synthesis_config(speaker_id=speaker, length_scale=1.0, normalize_audio=True)):
                if time.monotonic() > deadline:
                    raise VoiceError(503, "De spraakaanvraag duurde te lang.")
                if chunk.sample_rate != rate or chunk.sample_width != 2 or chunk.sample_channels != 1:
                    raise VoiceError(503, "De spraakdienst gaf geen bruikbare audio.")
                pcm = chunk.audio_int16_bytes
                pcm_size += len(pcm)
                if pcm_size > MAX_PCM:
                    raise VoiceError(413, "Deze gesproken bijdrage is te lang.")
                samples += len(pcm) // 2
                encoded.extend(encoder.encode(pcm))
                if len(encoded) > MAX_MP3:
                    raise VoiceError(413, "Deze gesproken bijdrage is te lang.")
            if samples <= before:
                raise VoiceError(503, "De spraakdienst gaf een lege ondertitelsectie.")
            if samples > before:
                timings.append([round(before / rate, 6), round(samples / rate, 6),
                                len(text[:first].encode("utf-16-le")) // 2, len(text[:last].encode("utf-16-le")) // 2])
        encoded.extend(encoder.flush())
        if not encoded or len(encoded) > MAX_MP3 or len(timings) > MAX_SEGMENTS:
            raise VoiceError(503, "De spraakdienst gaf geen bruikbare audio.")
        return bytes(encoded), timings


class CloudVoiceService:
    def __init__(self, engine_factory=PiperEngine, model=None, max_cache=MAX_CACHE):
        self.model = Path(model) if model else ROOT / "voice-model" / "nl_NL-mls-medium.onnx"
        self.engine_factory, self.engine, self.fingerprint = engine_factory, None, None
        self.cache, self.cache_bytes, self.max_cache = OrderedDict(), 0, max(0, min(MAX_CACHE, max_cache))
        self.lock, self.admission = threading.Lock(), threading.BoundedSemaphore(3)

    def synthesize(self, text, agent):
        deadline = time.monotonic() + 95
        if not self.admission.acquire(blocking=False):
            raise VoiceError(429, "De spraakdienst is bezig. Probeer het opnieuw.")
        acquired = False
        try:
            acquired = self.lock.acquire(timeout=20)
            if not acquired:
                raise VoiceError(429, "De spraakdienst is bezig. Probeer het opnieuw.")
            model_stat, config_stat = self.model.stat(), Path(str(self.model) + ".json").stat()
            segment_stat = Path(__file__).with_name("speech_segments.py").stat()
            fingerprint = (SEGMENT_VERSION, model_stat.st_size, model_stat.st_mtime_ns, config_stat.st_size, config_stat.st_mtime_ns, segment_stat.st_size, segment_stat.st_mtime_ns)
            if self.engine is None or self.fingerprint != fingerprint:
                self.engine = self.engine_factory(self.model)
                self.fingerprint = fingerprint
                self.cache.clear()
                self.cache_bytes = 0
            key = hashlib.sha256((str(fingerprint) + ":" + agent + ":" + text).encode("utf-8")).hexdigest()
            if key in self.cache:
                value = self.cache.pop(key)
                self.cache[key] = value
                return value[0], value[1], "hit"
            if time.monotonic() > deadline:
                raise VoiceError(503, "De spraakaanvraag duurde te lang.")
            audio, timings = self.engine.synthesize(text, SPEAKERS[agent], deadline)
            if not isinstance(audio, bytes) or len(audio) < 4 or len(audio) > MAX_MP3 or not (audio.startswith(b"ID3") or (audio[0] == 255 and audio[1] & 224 == 224)):
                raise VoiceError(503, "De spraakdienst gaf geen bruikbare audio.")
            if len(audio) <= self.max_cache:
                while self.cache and (self.cache_bytes + len(audio) > self.max_cache or len(self.cache) >= 128):
                    _, previous = self.cache.popitem(last=False)
                    self.cache_bytes -= len(previous[0])
                self.cache[key] = (audio, timings)
                self.cache_bytes += len(audio)
            return audio, timings, "miss"
        except VoiceError:
            raise
        except Exception:
            self.engine = None
            raise VoiceError(503, "Nederlandse cloudspraak is tijdelijk niet beschikbaar.") from None
        finally:
            if acquired:
                self.lock.release()
            self.admission.release()


SERVICE = CloudVoiceService()


def validated_timings(timings, text):
    if not isinstance(timings, list) or not timings or len(timings) > MAX_SEGMENTS:
        return None
    previous_time, previous_char = 0, 0
    length = len(text.encode("utf-16-le")) // 2
    for row in timings:
        if not isinstance(row, list) or len(row) != 4 or any(type(value) not in (int, float) or not math.isfinite(value) for value in row):
            return None
        first, last, char_first, char_last = row
        if first < previous_time or last <= first or last > 600 or type(char_first) is not int or type(char_last) is not int or char_first < previous_char or char_last <= char_first or char_last > length:
            return None
        previous_time, previous_char = last, char_last
    encoded = json.dumps(timings, separators=(",", ":"), allow_nan=False)
    return encoded if len(encoded.encode()) <= 6144 else None


def handle_voice(headers, body, config, peer_address="", session_reader=read_saved_session, service=SERVICE):
    response_headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
                        "Cross-Origin-Resource-Policy": "same-origin", "X-Frame-Options": "DENY"}
    try:
        headers = {str(key).lower(): value for key, value in headers.items()}
        if not auth_configured(config):
            raise VoiceError(503, "Toegang is nog niet veilig geconfigureerd.")
        guard_request(headers, config, peer_address)
        if not verify_session_cookie(read_cookie(headers.get("cookie")), config):
            raise VoiceError(401, "Log opnieuw in om verder te gaan.")
        if not isinstance(body, bytes) or len(body) > 4096:
            raise VoiceError(413, "Het verzoek is te groot.")
        try:
            request = json.loads(body.decode("utf-8"))
        except (ValueError, UnicodeError):
            raise VoiceError(400, "Het verzoek bevat ongeldige gegevens.") from None
        if not isinstance(request, dict) or not {"sessionId", "turnId"} <= set(request) <= {"sessionId", "turnId", "priority"}:
            raise VoiceError(400, "Kies een opgeslagen gespreksbijdrage.")
        if not all(isinstance(request.get(key), str) and UUID.fullmatch(request[key]) for key in ("sessionId", "turnId")) or request.get("priority", "playback") not in ("playback", "prefetch"):
            raise VoiceError(400, "Kies een opgeslagen gespreksbijdrage.")
        session = session_reader(config, request["sessionId"])
        turns = session.get("turns", [])
        turn = next((turn for turn in turns if isinstance(turn, dict) and turn.get("id") == request["turnId"]), None) if isinstance(turns, list) else None
        if not turn:
            raise VoiceError(404, "Deze gespreksbijdrage is niet gevonden.")
        text, agent = turn.get("text"), turn.get("agent")
        if not isinstance(text, str) or not text.strip() or len(text.encode("utf-16-le")) // 2 > 6000 or not isinstance(agent, str) or agent not in SPEAKERS:
            raise VoiceError(400, "Deze gespreksbijdrage kan niet worden uitgesproken.")
        audio, timings, cache = service.synthesize(text, agent)
        response_headers.update({"Content-Type": "audio/mpeg", "X-VTO-Cache": cache})
        encoded = validated_timings(timings, text)
        if encoded is not None:
            response_headers["X-VTO-Timing"] = encoded
            if is_caption_timing(timings, text):
                response_headers["X-VTO-Captions"] = CAPTION_MODE
        return 200, response_headers, audio
    except VoiceError as error:
        if error.status == 429:
            response_headers["Retry-After"] = "5"
        status, message = error.status, str(error)
    except Exception:
        status, message = 503, "Nederlandse cloudspraak is tijdelijk niet beschikbaar."
    response_headers["Content-Type"] = "application/json; charset=utf-8"
    return status, response_headers, json.dumps({"error": message}, ensure_ascii=False).encode("utf-8")
