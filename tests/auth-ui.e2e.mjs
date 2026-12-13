import { chromium, expect as baseExpect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Every API request is fulfilled locally: this test never modifies live records.
const base = process.env.VTO_TEST_URL || 'http://127.0.0.1:4310';
const expect = baseExpect.configure({ timeout: 15000 });
const accessToken = 'isolated-fixture-' + randomUUID();
const stamp = () => new Date().toISOString();
const topic = { id: 'isolated-topic', title: 'Geïsoleerd testonderwerp', summary: 'Uitsluitend een UI-fixture.', category: 'Test', date: '2026-09-10T00:00:00Z', sourceUrl: 'https://example.org/source', sourceLabel: 'Fixturebron', questions: [], followUps: [], tags: [] };
function session(title, running = false) { return { id: randomUUID(), title, topic: { ...topic, title }, createdAt: stamp(), updatedAt: stamp(), status: 'draft', runStatus: running ? 'running' : 'completed', error: null, notes: '', turns: running ? [] : [{ id: randomUUID(), agent: 'chair', name: 'Noor', role: 'Voorzitter', text: 'Dit is een geïsoleerde testbijdrage, zonder productiegegevens.', citations: [], createdAt: stamp() }], actions: [], synthesis: running ? null : { summary: 'Fixture', agreements: [], disagreements: [], openQuestions: [] } }; }
function agenda(title, running = false) { const child = session(title, running); return { id: randomUUID(), title, focus: '', createdAt: stamp(), updatedAt: stamp(), runStatus: running ? 'running' : 'completed', currentIndex: running ? 0 : 1, sessionIds: [child.id], sessions: [child], error: null }; }
const completed = agenda('Fixture afgerond VTO');
const active = agenda('Fixture voorbereiding', true);
const separate = session('Fixture los overleg');
const agendas = new Map([[completed.id, completed], [active.id, active]]);
const sessions = new Map([[separate.id, separate], ...[completed, active].flatMap(item => item.sessions.map(child => [child.id, child]))]);
let authenticated = false, rateLimitNext = false, authUnavailable = false, rejectDelete = true, expireVoice = false;
let privateBeforeLogin = 0, advanceActive = 0, maxAdvanceActive = 0, advanceCount = 0, logoutCount = 0;
const mutations = [], privateRequests = [], pageErrors = [];
const browser = await chromium.launch({ channel: process.env.VTO_BROWSER_CHANNEL || 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const page = await context.newPage();
page.on('pageerror', error => pageErrors.push(error.message));
try {
  await page.addInitScript(() => { window.__authStopEvents = 0; window.addEventListener('vto:stop-audio', () => window.__authStopEvents++); });
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/auth/session') return authUnavailable ? json({ error: 'Toegang tijdelijk niet beschikbaar.' }, 503) : json({ authenticated });
    if (path === '/api/auth/login') {
      assert.ok((request.headers()['content-type'] || '').includes('application/json'));
      if (rateLimitNext) { rateLimitNext = false; return json({ error: 'Te veel pogingen. Probeer later opnieuw.' }, 429); }
      if (request.postDataJSON().token !== accessToken) return json({ error: 'Ongeldig toegangstoken.' }, 401);
      authenticated = true; return json({ authenticated: true });
    }
    if (path === '/api/auth/logout') { logoutCount++; authenticated = false; return json({ authenticated: false }); }
    if (!authenticated) { privateBeforeLogin++; return json({ error: 'Log opnieuw in.' }, 401); }
    privateRequests.push({ path, method });
    if (path === '/api/health') return json({ status: 'ok', execution: 'request-driven', data: { configured: true, connected: true }, ai: { configured: true, deployment: 'isolated-fixture' }, voice: { provider: 'cloud', configured: true } });
    if (path === '/api/topics') return json({ topics: [], categories: [], nextCursor: null });
    if (path === '/api/agendas' && method === 'GET') return json({ agendas: [...agendas.values()].map(({ sessions, ...item }) => item) });
    if (path === '/api/sessions' && method === 'GET') return json({ sessions: [...sessions.values()].map(({ id, title, createdAt, updatedAt, runStatus, status }) => ({ id, title, createdAt, updatedAt, runStatus, status })) });
    if (path === '/api/voice') { if (expireVoice) { authenticated = false; return json({ error: 'Je sessie is verlopen.' }, 401); } return json({ error: 'Geen echte spraak in deze geïsoleerde test.' }, 503); }
    const parts = path.split('/'); const id = parts[3];
    if (parts[2] === 'agendas' && parts[4] === 'advance' && method === 'POST') {
      advanceActive++; maxAdvanceActive = Math.max(maxAdvanceActive, advanceActive);
      try {
        assert.ok((request.headers()['content-type'] || '').includes('application/json'));
        await new Promise(resolve => setTimeout(resolve, 120));
        advanceCount++;
        const item = agendas.get(id); item.updatedAt = stamp(); item.sessions[0].updatedAt = item.updatedAt;
        if (advanceCount >= 3) { item.runStatus = 'completed'; item.currentIndex = 1; item.sessions[0].runStatus = 'completed'; }
        return await json(item, advanceCount === 1 ? 202 : 200);
      } finally { advanceActive--; }
    }
    if (parts[2] === 'agendas' && method === 'GET') return json(agendas.get(id));
    if (parts[2] === 'sessions' && method === 'GET' && !parts[4]) return json(sessions.get(id));
    if (method === 'DELETE') {
      assert.ok((request.headers()['content-type'] || '').includes('application/json')); mutations.push({ path, method });
      if (rejectDelete) return json({ error: 'Dit VTO is nog actief. Stop het eerst.' }, 409);
      if (parts[2] === 'agendas') { const item = agendas.get(id); assert.ok(item); assert.notEqual(item.runStatus, 'running'); for (const childId of item.sessionIds) sessions.delete(childId); agendas.delete(id); }
      else { assert.ok(sessions.has(id)); sessions.delete(id); }
      return route.fulfill({ status: 204, body: '' });
    }
    return json({ error: 'Onbekende geïsoleerde testroute.' }, 404);
  });
  await page.goto(base);
  const tokenInput = page.getByLabel('Toegangstoken', { exact: true });
  await expect(tokenInput).toBeVisible(); await expect(tokenInput).toHaveAttribute('type', 'password'); await expect(tokenInput).toHaveValue('');
  await expect(page.getByRole('img', { name: 'Company', exact: true })).toHaveAttribute('src', '/company-logo.png');
  assert.equal(privateRequests.length, 0); assert.equal(privateBeforeLogin, 0);
  await tokenInput.fill('wrong-isolated-fixture'); await page.getByRole('button', { name: 'Inloggen', exact: true }).click();
  await expect(page.getByText('Ongeldig toegangstoken.', { exact: true })).toBeVisible(); await expect(tokenInput).toHaveValue(''); assert.equal(privateRequests.length, 0);
  rateLimitNext = true; await tokenInput.fill(accessToken); await page.getByRole('button', { name: 'Inloggen', exact: true }).click();
  await expect(page.getByText('Te veel pogingen. Probeer later opnieuw.', { exact: true })).toBeVisible(); assert.equal(privateRequests.length, 0);
  async function login() { await page.getByLabel('Toegangstoken', { exact: true }).fill(accessToken); await page.getByRole('button', { name: 'Inloggen', exact: true }).click(); await expect(page.getByRole('button', { name: 'Uitloggen', exact: true })).toBeVisible(); }
  await login(); await expect.poll(() => privateRequests.filter(item => item.path === '/api/health').length).toBeGreaterThan(0);
  assert.equal(await page.evaluate(value => Object.values(localStorage).includes(value) || Object.values(sessionStorage).includes(value), accessToken), false);
  await page.getByRole('button', { name: 'VTO’s beheren', exact: true }).click();
  const history = page.getByRole('dialog', { name: 'VTO’s beheren', exact: true }); await expect(history).toBeVisible();
  await expect(history.getByTestId('history-agenda-' + active.id).getByRole('button', { name: 'Verwijder ' + active.title, exact: true })).toBeDisabled();
  await history.getByTestId('history-agenda-' + completed.id).getByRole('button', { name: 'Verwijder ' + completed.title, exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Definitief verwijderen?', exact: true })).toBeVisible(); assert.equal(mutations.length, 0);
  await page.getByRole('button', { name: 'Annuleren', exact: true }).click(); assert.equal(mutations.length, 0);
  await history.getByTestId('history-agenda-' + completed.id).getByRole('button', { name: 'Verwijder ' + completed.title, exact: true }).click();
  await page.getByRole('button', { name: 'Definitief verwijderen', exact: true }).click();
  await expect(page.getByText('Dit VTO is nog actief. Stop het eerst.', { exact: true })).toBeVisible(); assert.ok(agendas.has(completed.id));
  await page.getByRole('button', { name: 'Annuleren', exact: true }).click(); await page.getByRole('button', { name: 'Venster sluiten', exact: true }).click();
  await page.getByLabel('Open opgeslagen VTO').selectOption('vto/' + active.id);
  await expect.poll(() => advanceCount).toBe(3); assert.equal(maxAdvanceActive, 1);
  await expect(page.getByText('Voorbereid', { exact: true })).toBeVisible();
  await page.getByLabel('Open opgeslagen VTO').selectOption('vto/' + completed.id);
  await expect(page.locator('.cinema-theatre')).toBeVisible();
  await page.getByRole('button', { name: 'VTO’s beheren', exact: true }).click();
  await history.getByTestId('history-agenda-' + completed.id).getByRole('button', { name: 'Verwijder ' + completed.title, exact: true }).click(); rejectDelete = false;
  await page.getByRole('button', { name: 'Definitief verwijderen', exact: true }).click();
  await expect(page.locator('.cinema-theatre')).toHaveCount(0); assert.equal(agendas.has(completed.id), false); assert.equal(sessions.has(completed.sessionIds[0]), false);
  await history.getByTestId('history-session-' + separate.id).getByRole('button', { name: 'Verwijder ' + separate.title, exact: true }).click();
  await page.getByRole('button', { name: 'Definitief verwijderen', exact: true }).click(); await expect(history.getByTestId('history-session-' + separate.id)).toHaveCount(0);
  await page.getByRole('button', { name: 'Venster sluiten', exact: true }).click();
  const voiceAgenda = agenda('Fixture verlopen spraaksessie'); agendas.set(voiceAgenda.id, voiceAgenda); for (const item of voiceAgenda.sessions) sessions.set(item.id, item);
  await page.reload(); await expect(page.getByLabel('Open opgeslagen VTO')).toBeVisible();
  await page.getByLabel('Open opgeslagen VTO').selectOption('vto/' + voiceAgenda.id); expireVoice = true;
  await page.getByRole('button', { name: 'Afspelen', exact: true }).click();
  await expect(page.getByLabel('Toegangstoken', { exact: true })).toBeVisible(); await expect(page.getByText('Je sessie is verlopen. Log opnieuw in om verder te gaan.', { exact: true })).toBeVisible();
  await expect(page.locator('.cinema-theatre')).toHaveCount(0); await expect(page.getByLabel('Toegangstoken', { exact: true })).toHaveValue('');
  expireVoice = false; await login();
  const beforeLogout = await page.evaluate(() => window.__authStopEvents);
  await page.getByRole('button', { name: 'Uitloggen', exact: true }).click();
  await expect(page.getByLabel('Toegangstoken', { exact: true })).toBeVisible(); assert.equal(logoutCount, 1);
  assert.ok(await page.evaluate(() => window.__authStopEvents) > beforeLogout);
  await expect(page.getByLabel('Open opgeslagen VTO')).toHaveCount(0);
  authUnavailable = true; const countBeforeFailure = privateRequests.length; await page.reload();
  await expect(page.getByText('Toegang tijdelijk niet beschikbaar.', { exact: true })).toBeVisible(); assert.equal(privateRequests.length, countBeforeFailure);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.equal(privateBeforeLogin, 0); assert.deepEqual(pageErrors, []);
  console.log(JSON.stringify({ authenticatedGate: true, invalidLogin: true, rateLimit: true, tokenNotStored: true, confirmedDeletion: true, activeDeletionBlocked: true, sequentialAdvance: maxAdvanceActive === 1, voice401Locks: true, logoutClears: true, configurationFailsClosed: true, fixtureMutations: mutations.length }));
} finally { await context.close(); await browser.close(); }
