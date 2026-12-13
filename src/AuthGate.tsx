import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowRight, LoaderCircle, LockKeyhole } from 'lucide-react';
import { api, ApiError, AUTH_REQUIRED_EVENT, errorText, isAbort, stopPrivateAudio } from './api';
import { ErrorNotice } from './components';

type Phase = 'checking' | 'locked' | 'signing-in' | 'authenticated' | 'signing-out' | 'check-error' | 'logout-error';
export default function AuthGate({ children }: { children: (logout: () => Promise<void>) => ReactNode }) {
  const [phase, setPhase] = useState<Phase>('checking');
  const [message, setMessage] = useState(''); const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setPhase('checking'); setMessage('');
    api<{ authenticated: boolean }>('/auth/session', { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setPhase(result.authenticated ? 'authenticated' : 'locked'); }).catch(error => {
      if (isAbort(error)) return;
      if (error instanceof ApiError && error.status === 401) setPhase('locked');
      else { setPhase('check-error'); setMessage(errorText(error)); }
    });
    return () => controller.abort();
  }, [retry]);
  useEffect(() => {
    const expired = () => { stopPrivateAudio(); setPhase(current => current === 'signing-out' ? current : 'locked'); setMessage('Je sessie is verlopen. Log opnieuw in om verder te gaan.'); };
    window.addEventListener(AUTH_REQUIRED_EVENT, expired); return () => window.removeEventListener(AUTH_REQUIRED_EVENT, expired);
  }, []);
  async function login(token: string) {
    setPhase('signing-in'); setMessage('');
    try { const result = await api<{ authenticated: boolean }>('/auth/login', { method: 'POST', body: JSON.stringify({ token }) }); if (!result.authenticated) throw new Error('Inloggen is niet gelukt.'); setPhase('authenticated'); }
    catch (error) { setPhase('locked'); setMessage(errorText(error)); }
  }
  async function logout() {
    stopPrivateAudio(); setPhase('signing-out'); setMessage('');
    try { await api('/auth/logout', { method: 'POST', body: '{}' }); setPhase('locked'); setMessage('Je bent uitgelogd.'); }
    catch (error) { setPhase('logout-error'); setMessage('Uitloggen is niet bevestigd. ' + errorText(error)); }
  }
  if (phase === 'authenticated') return children(logout);
  return <div className="company-login"><header className="company-login-header"><img src="/company-logo.png" alt="Company" width="142" height="60"/><span>VTO Studio</span></header><main className="company-login-main"><section className="company-login-panel" aria-labelledby="login-title"><span className="login-kicker">COMPANY ADVISORY</span><h1 id="login-title">Vaktechnisch overleg.</h1><p className="login-intro">Toegang tot de VTO-werkruimte.</p>{phase === 'checking' || phase === 'signing-out' ? <div className="login-status" role="status"><LoaderCircle size={20} className="spin"/>{phase === 'checking' ? 'Toegang controleren…' : 'Uitloggen…'}</div> : phase === 'check-error' ? <><ErrorNotice>{message}</ErrorNotice><button className="button button-primary" onClick={() => setRetry(value => value + 1)}>Opnieuw controleren</button></> : phase === 'logout-error' ? <><ErrorNotice>{message}</ErrorNotice><button className="button button-primary" onClick={() => void logout()}>Uitloggen opnieuw proberen</button></> : <LoginForm onLogin={login} busy={phase === 'signing-in'} message={message}/>}<div className="login-disclosure"><LockKeyhole size={14}/><span>Beveiligde toegang met een gedeeld toegangstoken.</span></div></section><p className="login-footnote">AI ondersteunt het gesprek. Jij beoordeelt de inhoud.</p></main></div>;
}
function LoginForm({ onLogin, busy, message }: { onLogin: (token: string) => Promise<void>; busy: boolean; message: string }) {
  const [token, setToken] = useState('');
  return <form className="login-form" onSubmit={event => { event.preventDefault(); if (!token || busy) return; const submitted = token; setToken(''); void onLogin(submitted); }}><label htmlFor="access-token">Toegangstoken</label><input id="access-token" name="token" type="password" autoComplete="current-password" value={token} onChange={event => setToken(event.target.value)} disabled={busy} required maxLength={4096} autoFocus aria-describedby={message ? 'login-message' : undefined}/>{message && <p id="login-message" className="login-message" role="status">{message}</p>}<button className="button button-primary" disabled={!token || busy} type="submit">{busy ? <LoaderCircle size={17} className="spin"/> : <ArrowRight size={17}/>} {busy ? 'Inloggen…' : 'Inloggen'}</button></form>;
}
