"""Persistent local Piper worker; bounded JSON lines in and WAV frames out."""
import base64
import io
import json
import importlib.util
import sys
import wave
from pathlib import Path

MAX_AUDIO = 8 * 1024 * 1024


_segment_spec = importlib.util.spec_from_file_location("vto_speech_segments", Path(__file__).with_name("speech_segments.py"))
_segment_module = importlib.util.module_from_spec(_segment_spec)
_segment_spec.loader.exec_module(_segment_module)
segments = _segment_module.caption_segments
CAPTION_MODE = _segment_module.CAPTION_MODE


def synthesize(voice, text, speaker, synthesis_config):
    pcm = []
    timings = []
    samples = 0
    size = 0
    rate = voice.config.sample_rate
    for first, last in segments(text):
        start_sample = samples
        for chunk in voice.synthesize(text[first:last], syn_config=synthesis_config(speaker_id=speaker, length_scale=1.0, normalize_audio=True)):
            audio = chunk.audio_int16_bytes
            if chunk.sample_rate != rate or chunk.sample_width != 2 or chunk.sample_channels != 1:
                raise ValueError("unsupported audio format")
            size += len(audio)
            if size + 44 > MAX_AUDIO:
                raise ValueError("audio too large")
            pcm.append(audio)
            samples += len(audio) // 2
        if samples <= start_sample:
            raise ValueError("caption segment has no audio")
        if samples > start_sample:
            timings.append([round(start_sample / rate, 6), round(samples / rate, 6),
                            len(text[:first].encode("utf-16-le")) // 2,
                            len(text[:last].encode("utf-16-le")) // 2])
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"".join(pcm))
    return output.getvalue(), timings


def emit(value):
    sys.stdout.write(json.dumps(value, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main():
    import onnxruntime
    from piper import PiperVoice, SynthesisConfig
    from piper.config import PiperConfig

    model = Path(sys.argv[1])
    threads = max(1, min(4, int(sys.argv[2]) if len(sys.argv) > 2 else 2))
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
    with open(str(model) + ".json", encoding="utf-8") as source:
        config = PiperConfig.from_dict(json.load(source))
    voice = PiperVoice(config=config, session=onnxruntime.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"]))
    persistent = len(sys.argv) > 2
    if persistent:
        emit({"ready": True})
    while True:
        line = sys.stdin.buffer.readline(65537)
        if not line:
            return
        if len(line) > 65536 or (persistent and not line.endswith(b"\n")):
            raise ValueError("request too large")
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id") if persistent else 0
            text, speaker = request.get("text"), request.get("speaker", 0)
            if not isinstance(request_id, int) or isinstance(request_id, bool):
                raise ValueError("invalid request")
            if not isinstance(text, str) or not text.strip() or len(text.encode("utf-16-le")) // 2 > 6000:
                raise ValueError("invalid text")
            if not isinstance(speaker, int) or isinstance(speaker, bool) or speaker not in range(4):
                raise ValueError("invalid speaker")
            audio, timings = synthesize(voice, text, speaker, SynthesisConfig)
            if persistent:
                emit({"id": request_id, "audio": base64.b64encode(audio).decode("ascii"), "timings": timings, "captionMode": CAPTION_MODE})
            else:
                sys.stdout.buffer.write(audio)
                sys.stdout.buffer.flush()
                return
        except Exception:
            if not persistent:
                raise
            emit({"id": request_id, "error": True})


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.stderr.write("LOCAL_VOICE_WORKER_FAILED\n")
        sys.exit(1)
