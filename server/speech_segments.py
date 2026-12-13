"""Shared caption-sized synthesis boundaries; offsets refer to the unchanged input text."""
from bisect import bisect_right
import re

CAPTION_UNITS = 96
MAX_SEGMENTS = 128
SEGMENT_VERSION = "piper-caption-v3"
CAPTION_MODE = "segments"


def utf16_offsets(text):
    offsets = [0]
    for character in text:
        if 0xD800 <= ord(character) <= 0xDFFF:
            raise ValueError("unpaired surrogate")
        offsets.append(offsets[-1] + (2 if ord(character) > 0xFFFF else 1))
    return offsets


def caption_segments(text):
    """Prefer punctuation after 70 units, otherwise the final whole-word boundary under 96."""
    if not isinstance(text, str):
        raise ValueError("invalid speech text")
    offsets = utf16_offsets(text)
    if offsets[-1] > 6000:
        raise ValueError("speech text too long")
    spans, first = [], 0
    while first < len(text):
        while first < len(text) and text[first].isspace():
            first += 1
        if first == len(text):
            break
        limit = bisect_right(offsets, offsets[first] + CAPTION_UNITS) - 1
        last = limit
        if limit < len(text):
            boundaries = [first + match.start() for match in re.finditer(r"\s+", text[first:limit + 1]) if match.start() > 0]
            punctuation = [index for index in boundaries if offsets[index] - offsets[first] >= 70 and text[index - 1] in ".!?;:,"]
            if punctuation:
                last = punctuation[-1]
            elif boundaries:
                last = boundaries[-1]
            # A single oversized token is split only at a Unicode codepoint boundary.
        while last > first and text[last - 1].isspace():
            last -= 1
        if last <= first or len(spans) >= MAX_SEGMENTS:
            raise ValueError("too many caption segments")
        spans.append((first, last))
        first = last
    return spans


def caption_ranges(text):
    offsets = utf16_offsets(text)
    return [[offsets[first], offsets[last]] for first, last in caption_segments(text)]


def is_caption_timing(timings, text):
    """A segment marker is truthful only for the complete set of actual synthesis spans."""
    try:
        return [[row[2], row[3]] for row in timings] == caption_ranges(text)
    except (ValueError, TypeError, IndexError):
        return False
