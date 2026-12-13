# Agentic VTO — four AI perspectives debate new tax developments

Pick a day or week and a set of new tax developments from a tax news application. Four AI perspectives work through each topic in a fixed sequence — scope, argued position, counter-example, practice test, rebuttal, provisional conclusion — and the result plays back as a "cinema" view with subtitles, source-bound diagrams and synthesized voice.

## Why it's built this way

- **Orchestrated loop, not a free-running debate.** Each topic gets exactly six contributions in a fixed order. That makes runs predictable, comparable and auditable — free agent chatter tends to drift and repeat.
- **Citations are restricted.** Agents may only cite the source IDs passed in. Hypotheses stay marked as unconfirmed until a human expert reviews them.
- **Serverless-friendly execution.** Each request performs exactly *one* LLM step and persists it. The open page drives the next step. Closing the page pauses; reopening resumes from stored progress. No long-running server is needed on Vercel.
- **Safe concurrent writes.** Cosmos DB ETags, transactional batches and leases stop a stale generation from writing back data that was deleted meanwhile.

## Features

- Agenda planner (day/week, topic selection, de-duplication of source records)
- Six-step debate per topic with source-bound citations
- Cinema playback: subtitles, diagrams, insights, prefetching
- Cloud text-to-speech (Python + Piper on a Vercel function, MP3 output with measured timing)
- History manager with protected deletes (running or shared records can't be removed)
- Access-code login with a signed HttpOnly session cookie (8h, Secure, SameSite=Lax)

## Tech stack

React + TypeScript (Vite) · Node.js serverless API on Vercel · Python Piper TTS function · Azure OpenAI · Cosmos DB

## Repository layout

```
src/            React app: Planner, Theatre (cinema view), HistoryManager, AuthGate
server/         debate orchestration, agendas, Cosmos store, auth, voice service
api/            Vercel entrypoints (index.mjs, voice.py)
tests/          node:test + pytest suites
API-CONTRACT.md  API contract the frontend and backend agree on
```

## Run locally

```bash
cp .env.example .env    # fill in Azure OpenAI + Cosmos + VTO_ACCESS_TOKEN / VTO_SESSION_SECRET
npm install
npm run dev
npm test
```

## How I built it

I wrote the API contract first (`API-CONTRACT.md`) so backend, frontend and voice could be built by separate AI coding agents in parallel without drifting. I owned the architecture decisions — the fixed loop, one-step-per-request execution and the ETag/lease concurrency model — and reviewed every change against the contracts and tests.
