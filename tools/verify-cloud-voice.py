"""Native codec smoke test with public sample text; no credentials or source queries."""
import json
import sys
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from server.cloud_voice import CloudVoiceService, validated_timings
text = "Welkom bij het vaktechnisch overleg. We toetsen onze aannames en maken de vervolgstappen concreet."
service = CloudVoiceService()
started = time.monotonic()
audio, timing, cached = service.synthesize(text, "chair")
assert 1000 < len(audio) < 3 * 1024 * 1024
assert audio.startswith(b"ID3") or audio[0] == 255 and audio[1] & 224 == 224
assert validated_timings(timing, text)
second, _, hit = service.synthesize(text, "chair")
assert hit == "hit" and second == audio
Path(".local/cloud-voice-sample.mp3").write_bytes(audio)
print(json.dumps({"codec": "MP3", "bytes": len(audio), "segments": len(timing), "seconds": round(time.monotonic()-started, 2), "cache": hit}))
