import array
import io
import json
import re
import sys
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace

from server.speech_segments import caption_segments, caption_ranges, is_caption_timing, utf16_offsets, MAX_SEGMENTS
from server.tts_worker import synthesize as synthesize_wav, segments as local_segments
from server.cloud_voice import PiperEngine, segments as cloud_segments

SAMPLE = ("Tijdens het overleg toetsen we de fiscale voorwaarden aan de beschikbare bronnen. "
          "We onderscheiden feiten, interpretaties en onbevestigde hypotheses. "
          "Daarna bespreken we welke bewijsstukken nodig zijn voor een verantwoorde conclusie. "
          "De voorgestelde vervolgactie is een gerichte broncontrole, gevolgd door bespreking met de verantwoordelijke adviseur.")


class CaptionSegmentTests(unittest.TestCase):
    def assert_complete(self, text):
        spans = caption_segments(text)
        self.assertLessEqual(len(spans), 128)
        self.assertEqual(re.sub(r"\s+", "", "".join(text[a:b] for a, b in spans)), re.sub(r"\s+", "", text))
        for a, b in spans:
            self.assertLessEqual(len(text[a:b].encode("utf-16-le")) // 2, 96)
            self.assertEqual(text[a:b], text[a:b].strip())
        return spans

    def test_caption_bounds_preserve_words_and_original_positions(self):
        spans = self.assert_complete(SAMPLE)
        self.assertGreater(len(spans), 3)
        self.assertEqual(" ".join(SAMPLE[a:b] for a, b in spans).split(), SAMPLE.split())
        self.assertEqual(local_segments(SAMPLE), spans)
        self.assertEqual(cloud_segments(SAMPLE), spans)

    def test_punctuation_is_preferred_only_after_seventy_units(self):
        text = "a" * 72 + ". " + "b" * 20 + " " + "c" * 50
        self.assertEqual(caption_segments(text)[0][1], 73)
        text = "Kort. " + "woord " * 40
        self.assertGreater(caption_segments(text)[0][1], 70)

    def test_utf16_emoji_whitespace_and_oversized_token_boundaries(self):
        self.assert_complete("  😀 " + ("cliënt \n" * 40) + " einde  ")
        spans = self.assert_complete("😀" * 300)
        self.assertEqual(spans[0], (0, 48))
        self.assertEqual(caption_ranges("😀" * 300)[0], [0, 96])
        self.assert_complete("x" * 6000)
        with self.assertRaises(ValueError): utf16_offsets("\ud800")

    def test_six_thousand_character_worst_word_pattern_fits_128_rows(self):
        text = (("x" * 48 + " ") * 123)[:6000]
        self.assertEqual(len(text), 6000)
        spans = self.assert_complete(text)
        self.assertGreater(len(spans), 96)
        self.assertLessEqual(len(spans), 123)
        self.assertEqual(MAX_SEGMENTS, 128)
        self.assert_complete("woord " * 1000)
        self.assertEqual(caption_segments(" \n "), [])
        with self.assertRaises(ValueError): caption_segments("x" * 6001)

    def test_mode_requires_exact_complete_caption_ranges(self):
        ranges = caption_ranges(SAMPLE)
        rows = [[i, i + 1, *span] for i, span in enumerate(ranges)]
        self.assertTrue(is_caption_timing(rows, SAMPLE))
        self.assertFalse(is_caption_timing(rows[:-1], SAMPLE))
        rows[0][3] -= 1
        self.assertFalse(is_caption_timing(rows, SAMPLE))

    def test_wav_intervals_measure_each_actual_caption_not_text_interpolation(self):
        emitted = []
        class Voice:
            config = SimpleNamespace(sample_rate=100)
            def synthesize(self, text, syn_config):
                emitted.append(text)
                count = [40, 170, 65, 230, 90, 110][(len(emitted) - 1) % 6]
                yield SimpleNamespace(audio_int16_bytes=b"\x01\x00" * count, sample_rate=100, sample_width=2, sample_channels=1)
        wav, timings = synthesize_wav(Voice(), SAMPLE, 0, lambda **kwargs: kwargs)
        self.assertEqual(emitted, [SAMPLE[a:b] for a, b in caption_segments(SAMPLE)])
        self.assertEqual(timings[0][:2], [0, 0.4])
        self.assertEqual(timings[1][:2], [0.4, 2.1])
        self.assertTrue(is_caption_timing(timings, SAMPLE))
        with wave.open(io.BytesIO(wav), "rb") as audio:
            self.assertAlmostEqual(audio.getnframes() / audio.getframerate(), timings[-1][1], places=6)

    def test_empty_synthesis_segment_never_returns_partial_success(self):
        class Voice:
            config = SimpleNamespace(sample_rate=100)
            def synthesize(self, text, syn_config):
                return iter(())
        with self.assertRaises(ValueError): synthesize_wav(Voice(), SAMPLE, 0, lambda **kwargs: kwargs)


def mp3_duration(data):
    offset, seconds, frames = 0, 0.0, 0
    while offset + 4 <= len(data):
        header = int.from_bytes(data[offset:offset + 4], "big")
        if header & 0xFFE00000 != 0xFFE00000:
            offset += 1
            continue
        version, layer = (header >> 19) & 3, (header >> 17) & 3
        bit_index, rate_index = (header >> 12) & 15, (header >> 10) & 3
        if version == 1 or layer != 1 or bit_index in (0, 15) or rate_index == 3:
            offset += 1
            continue
        rate = [44100, 48000, 32000][rate_index] // (1 if version == 3 else 2 if version == 2 else 4)
        bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] if version == 3 else [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
        size = (144000 if version == 3 else 72000) * bitrates[bit_index] // rate + ((header >> 9) & 1)
        if offset + size > len(data): break
        seconds += (1152 if version == 3 else 576) / rate
        frames += 1
        offset += size
    return seconds, frames


def native_probe():
    model = Path(".local/voices/nl_NL-mls-medium.onnx")
    engine = PiperEngine(model)
    start = time.monotonic()
    mp3, timings = engine.synthesize(SAMPLE, 0, time.monotonic() + 95)
    wav, wav_timings = synthesize_wav(engine.voice, SAMPLE, 0, engine.synthesis_config)
    with wave.open(io.BytesIO(wav), "rb") as audio:
        pcm = array.array("h", audio.readframes(audio.getnframes()))
        duration = audio.getnframes() / audio.getframerate()
    encoded_duration, frames = mp3_duration(mp3)
    assert frames > 0 and max(abs(value) for value in pcm) > 100
    assert is_caption_timing(timings, SAMPLE) and is_caption_timing(wav_timings, SAMPLE)
    assert max(row[3] - row[2] for row in timings) <= 96
    assert abs(duration - wav_timings[-1][1]) < 0.00001
    assert 0 <= encoded_duration - timings[-1][1] < 0.12
    print(json.dumps({"nativeCodecVerified": True, "captionSegments": len(timings), "maxCaptionUtf16": max(row[3] - row[2] for row in timings),
                      "mp3Bytes": len(mp3), "wavBytes": len(wav), "mp3FrameCount": frames,
                      "encodedPaddingSeconds": round(encoded_duration - timings[-1][1], 6),
                      "exactWavIntervals": True, "nonSilent": True, "secondsForBoth": round(time.monotonic() - start, 3)}))


if __name__ == "__main__":
    if "--native" in sys.argv:
        native_probe()
    else:
        unittest.main()
