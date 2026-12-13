import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export const APP_ENV_KEYS = [
  'PORT','HOST','VTO_ACCESS_TOKEN','VTO_SESSION_SECRET','VTO_AUTH_REQUIRED','VTO_STORE','VTO_WORKSPACE_ID','VTO_PUBLIC_URL','VTO_CLOUD_VOICE','VTO_LOCAL_VOICE','VTO_VOICE_THREADS',
  'AZURE_COSMOS_ENDPOINT','AZURE_COSMOS_KEY','AZURE_COSMOS_DATABASE_NAME','AZURE_COSMOS_VTO_CONTAINER','AZURE_COSMOS_CONTAINER_QUEUE_ITEMS','AZURE_COSMOS_REGULATION_CONTAINER','AZURE_COSMOS_CHARLES_WEEKLY_SIGNAL_CONTAINER',
  'AZURE_OPENAI_ENDPOINT','AZURE_OPENAI_API_KEY','AZURE_OPENAI_API_VERSION','AZURE_OPENAI_TTS_DEPLOYMENT','AZURE_OPENAI_EMBED_DEPLOYMENT','AZURE_OPENAI_IMAGE_DEPLOYMENT','BASE_MODEL','FAST_MODEL','ROUTER_DEPLOYMENT',
  'AZ_SEARCH_ENDPOINT','AZ_SEARCH_API_KEY','AZ_SEARCH_INDEX','AZ_SEARCH_SEMANTIC_CONFIG','AZURE_SAS_TOKEN','FIRECRAWL_API_KEY','SERPAPI_API_KEY','SERPAPI_API_KEY_FALLBACK','BACKEND_ALLOWED_ORIGINS',
  'AUTO_CAPTURE_DAILY_TIME_LOCAL','AUTO_CAPTURE_ENABLED','AUTO_CAPTURE_INTERVAL_MINUTES','AUTO_CAPTURE_RUN_ON_STARTUP','AUTO_CAPTURE_TIMEZONE','AUTO_OPPORTUNITY_ASSESSMENT_ENABLED','AUTO_OPPORTUNITY_ASSESSMENT_LIMIT',
];
export function loadAppConfig({ filePath = new URL('../.env', import.meta.url), env = process.env } = {}) {
  let local;
  try { local = parseEnv(readFileSync(filePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('De lokale configuratie kon niet worden gelezen.'); }
  const source = local || (env.VERCEL === '1' ? env : {});
  const config = Object.fromEntries(APP_ENV_KEYS.filter(key => typeof source[key] === 'string').map(key => [key, source[key]]));
  config.VERCEL = env.VERCEL === '1' ? '1' : '0';
  if (config.VERCEL === '1') {
    for (const key of ['VERCEL_URL','VERCEL_PROJECT_PRODUCTION_URL','VERCEL_ENV']) if (env[key]) config[key] = env[key];
  }
  return config;
}
