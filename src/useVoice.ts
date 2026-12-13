import { useCallback, useEffect, useRef, useState } from 'react';
import type { Turn } from './types';
import { ApiError, AUTH_REQUIRED_EVENT, STOP_AUDIO_EVENT } from './api.ts';
import { captionAtSegment, VoicePreparation, voicePosition, waitForVoice } from './voiceMedia.ts';

export interface CaptionChunk { text: string; start: number; end: number }
export function buildCaptionChunks(text: string): CaptionChunk[] {
  const words = [...text.matchAll(/\S+/gu)];
  const chunks: CaptionChunk[] = [];
  for (let i = 0; i < words.length; i += 18) {
    const first = words[i]; const last = words[Math.min(i + 17, words.length - 1)];
    const start = first.index!; const end = last.index! + last[0].length;
    chunks.push({ text: text.slice(start, end).replace(/\s+/gu, ' '), start, end });
  }
  return chunks;
}
export function buildSubtitleChunks(text: string, maxCharacters = 96): CaptionChunk[] {
  const words = [...text.matchAll(/\S+/gu)]; const chunks: CaptionChunk[] = [];
  const limit = Math.max(8, Math.floor(Number.isFinite(maxCharacters) ? maxCharacters : 96));
  let first = 0;
  while (first < words.length) {
    const start = words[first].index!;
    if (words[first][0].length > limit) {
      const wordEnd = start + words[first][0].length;
      for (let part = start; part < wordEnd;) { let end = Math.min(part + limit, wordEnd); const code = text.charCodeAt(end - 1); if (end < wordEnd && code >= 0xd800 && code <= 0xdbff) end--; chunks.push({ text: text.slice(part, end), start: part, end }); part = end; }
      first++; continue;
    }
    let last = first;
    while (last + 1 < words.length && last - first < 13 && words[last + 1].index! + words[last + 1][0].length - start <= limit) last++;
    const end = words[last].index! + words[last][0].length;
    chunks.push({ text: text.slice(start, end).replace(/\s+/gu, ' '), start, end }); first = last + 1;
  }
  return chunks;
}
export function captionAtCharacter(chunks: CaptionChunk[], charIndex: number): string {
  const position = Number.isFinite(charIndex) ? Math.max(0, charIndex) : 0;
  return [...chunks].reverse().find(chunk => chunk.start <= position)?.text || chunks[0]?.text || '';
}
export function captionAtTime(chunks: CaptionChunk[], currentTime: number, duration: number): string {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) return chunks[0]?.text || '';
  const progress = Math.max(0, Math.min(1, currentTime / duration));
  return captionAtCharacter(chunks, progress * (chunks.at(-1)?.end || 0));
}
function detachAudio(audio: HTMLAudioElement) {
  audio.onplaying = null; audio.onpause = null; audio.onwaiting = null;
  audio.ontimeupdate = null; audio.ondurationchange = null; audio.onended = null; audio.onerror = null;
}
function detachUtterance(utterance: SpeechSynthesisUtterance) {
  utterance.onstart = null; utterance.onpause = null; utterance.onresume = null;
  utterance.onboundary = null; utterance.onend = null; utterance.onerror = null;
}

export function primeDutchSpeech() {
  if (!('speechSynthesis' in window)) return;
  const voice = window.speechSynthesis.getVoices().find(v => /^nl(?:-|_|$)/i.test(v.lang));
  if (!voice) return;
  window.speechSynthesis.resume();
  const status = new SpeechSynthesisUtterance('Het VTO wordt gestart.');
  status.voice = voice; status.lang = voice.lang; status.rate = 1;
  window.speechSynthesis.speak(status);
}

export function useVoice(sessionId: string, serverVoice: boolean, voiceProvider: 'azure' | 'local' | 'cloud' = 'azure') {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [audibleId, setAudibleId] = useState<string | null>(null);
  const [caption, setCaption] = useState('');
  const [charIndex, setCharIndex] = useState(0);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const [provider, setProvider] = useState('');
  const [paused, setPaused] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const urlRef = useRef<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const resolveRef = useRef<((ok: boolean) => void) | null>(null);
  const generation = useRef(0);
  const preparation = useRef<VoicePreparation | null>(null);
  if (!preparation.current) preparation.current = new VoicePreparation();
  const stopPlayback = useCallback(() => {
    generation.current++;
    requestRef.current?.abort();
    requestRef.current = null;
    if (audioRef.current) { detachAudio(audioRef.current); audioRef.current.pause(); audioRef.current = null; }
    if (utteranceRef.current) { detachUtterance(utteranceRef.current); utteranceRef.current = null; window.speechSynthesis?.cancel(); }
    if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
    resolveRef.current?.(false);
    resolveRef.current = null;
    setPlayingId(null); setAudibleId(null); setPaused(false); setCaption(''); setCharIndex(0); setProgress(0);
    setProvider('');
  }, []);
  const stop = useCallback(() => { stopPlayback(); preparation.current?.clear(); }, [stopPlayback]);
  useEffect(() => { window.addEventListener(AUTH_REQUIRED_EVENT, stop); window.addEventListener(STOP_AUDIO_EVENT, stop); return () => { window.removeEventListener(AUTH_REQUIRED_EVENT, stop); window.removeEventListener(STOP_AUDIO_EVENT, stop); }; }, [stop]);
  const prepare = useCallback(async (turn: Turn, savedSessionId = sessionId) => {
    if (!serverVoice) return;
    try { await preparation.current!.request(turn, savedSessionId, 'prefetch'); } catch { /* Playback reports a failure if this audio is needed. */ }
  }, [serverVoice, sessionId]);
  useEffect(() => {
    if (!('speechSynthesis' in window)) return;
    const update = () => setVoices(window.speechSynthesis.getVoices().filter(v => /^nl(?:-|_)/i.test(v.lang) || v.lang === 'nl'));
    update();
    window.speechSynthesis.addEventListener('voiceschanged', update);
    return () => window.speechSynthesis.removeEventListener('voiceschanged', update);
  }, []);
  useEffect(() => { setMessage(''); return stop; }, [sessionId, serverVoice, voiceProvider, stop]);

  const play = useCallback(async (turn: Turn, savedSessionId = sessionId): Promise<boolean> => {
    stopPlayback();
    const token = generation.current;
    const chunks = buildSubtitleChunks(turn.text);
    setMessage(''); setPlayingId(turn.id); setProvider('Stem laden…');
    const finish = (ok: boolean) => {
      if (token !== generation.current) return;
      setPlayingId(null); setAudibleId(null); setPaused(false); setCaption(''); setProvider('');
      setCharIndex(ok ? turn.text.length : 0); setProgress(ok ? 1 : 0);
      if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
      if (audioRef.current) detachAudio(audioRef.current);
      if (utteranceRef.current) detachUtterance(utteranceRef.current);
      audioRef.current = null; utteranceRef.current = null;
      resolveRef.current?.(ok); resolveRef.current = null;
    };
    if (serverVoice) {
      const controller = new AbortController(); requestRef.current = controller;
      try {
        const payload = await waitForVoice(preparation.current!.request(turn, savedSessionId, 'playback'), controller.signal);
        if (token !== generation.current) return false;
        if (!payload) throw new Error('Audio kon niet worden voorbereid.');
        const url = URL.createObjectURL(payload.blob); urlRef.current = url;
        const audio = new Audio(url); audioRef.current = audio;
        const ended = new Promise<boolean>(resolve => { resolveRef.current = resolve; });
        const updateCaption = () => {
          if (token !== generation.current || audio.paused || audio.ended) return;
          const position = voicePosition(turn.text.length, audio.currentTime, audio.duration, payload.timings);
          setCharIndex(position.charIndex); setProgress(position.progress);
          setCaption(payload.captionMode === 'segments' ? captionAtSegment(turn.text, payload.timings, audio.currentTime) : captionAtCharacter(chunks, position.charIndex));
        };
        audio.ontimeupdate = updateCaption; audio.ondurationchange = updateCaption;
        audio.onplaying = () => { if (token === generation.current) { setAudibleId(turn.id); setPaused(false); updateCaption(); } };
        audio.onwaiting = () => { if (token === generation.current) setAudibleId(null); };
        audio.onpause = () => { if (token === generation.current && !audio.ended) { setAudibleId(null); setPaused(true); } };
        audio.onended = () => finish(true);
        audio.onerror = () => { setMessage('Afspelen is onderbroken. Probeer opnieuw.'); finish(false); };
        setProvider(voiceProvider === 'local' ? 'Lokale Nederlandse stem' : voiceProvider === 'cloud' ? 'Nederlandse cloudstem' : 'Azure AI-stem');
        await audio.play();
        return await ended;
      } catch (error) {
        if (token !== generation.current) return false;
        if (error instanceof ApiError && error.status === 401) { finish(false); return false; }
        if (audioRef.current) { detachAudio(audioRef.current); audioRef.current.pause(); audioRef.current = null; }
        if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
        resolveRef.current?.(false); resolveRef.current = null;
        setCaption(''); setAudibleId(null); setPaused(false);
        setMessage('De ingestelde stem is niet beschikbaar; alleen een lokale Nederlandse browserstem wordt als terugval gebruikt.');
      }
    }
    const fallbackVoices = serverVoice ? voices.filter(voice => voice.localService) : voices;
    if (!('speechSynthesis' in window) || !fallbackVoices.length) {
      setMessage('Geen lokale Nederlandse stem beschikbaar. Probeer opnieuw of installeer een Nederlandse systeemstem. Er is geen cloudfallback gestart.');
      finish(false); return false;
    }
    return new Promise<boolean>(resolve => {
      resolveRef.current = resolve;
      const utterance = new SpeechSynthesisUtterance(turn.text);
      const index = { chair: 0, analyst: 1, challenger: 2, practitioner: 3 }[turn.agent];
      utterance.voice = fallbackVoices[index % fallbackVoices.length]; utterance.lang = utterance.voice.lang; utterance.rate = 0.96;
      utterance.onstart = () => { if (token === generation.current) { setAudibleId(turn.id); setPaused(false); setCaption(chunks[0]?.text || ''); } };
      utterance.onboundary = event => { if (token === generation.current && !window.speechSynthesis.paused) { const index = Math.max(0, Math.min(turn.text.length, event.charIndex)); setCharIndex(index); setProgress(turn.text.length ? index / turn.text.length : 0); setCaption(captionAtCharacter(chunks, index)); } };
      utterance.onpause = () => { if (token === generation.current) { setAudibleId(null); setPaused(true); } };
      utterance.onresume = () => { if (token === generation.current) { setAudibleId(turn.id); setPaused(false); } };
      utterance.onend = () => finish(true);
      utterance.onerror = () => { setMessage('De browser kon de stem niet afspelen. Kies Luister om opnieuw te proberen.'); finish(false); };
      utteranceRef.current = utterance; setProvider('Nederlandse browserstem');
      window.speechSynthesis.speak(utterance);
    });
  }, [serverVoice, voiceProvider, sessionId, stopPlayback, voices]);
  const pause = useCallback(() => {
    if (audioRef.current) audioRef.current.pause();
    if (utteranceRef.current) { window.speechSynthesis.pause(); setAudibleId(null); }
    if (audioRef.current || utteranceRef.current) setPaused(true);
  }, []);
  const resume = useCallback(async () => {
    try {
      if (audioRef.current) await audioRef.current.play();
      if (utteranceRef.current) window.speechSynthesis.resume();
      setPaused(false);
    } catch { setMessage('De browser blokkeert afspelen. Kies opnieuw Luister.'); }
  }, []);
  const availability = serverVoice ? voiceProvider === 'local' ? 'Lokale Nederlandse stemmen' : voiceProvider === 'cloud' ? 'Nederlandse cloudstemmen' : 'Azure AI-stemmen' : voices.length ? 'Nederlandse browserstemmen · beschikbaar op dit apparaat' : 'Geen Nederlandse browserstem gevonden · tekst is altijd beschikbaar';
  return { play, prepare, stop, pause, resume, paused, playingId, audibleId, caption, charIndex, progress, message, provider, availability, available: serverVoice || voices.length > 0 };
}
