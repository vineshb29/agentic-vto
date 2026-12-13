import type { Topic } from './types';

const trackingKeys = new Set(['fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid']);
export function canonicalSourceUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_') || trackingKeys.has(key.toLowerCase())) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/[/]+$/, '');
    const highlight = url.hash.indexOf(':~:text=');
    if (highlight >= 0) url.hash = url.hash.slice(0, highlight);
    if (url.hash === '#') url.hash = '';
    return url.href;
  } catch { return null; }
}

/** Equal titles alone are not evidence that two documents are the same. */
export function topicKey(topic: Topic): string {
  const source = canonicalSourceUrl(topic.sourceUrl);
  const title = topic.title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('nl');
  return source && title ? JSON.stringify(['source', source, title]) : JSON.stringify(['record', topic.id]);
}
export interface TopicGroup { key: string; topic: Topic; categories: string[]; detail?: string }
function detailScore(topic: Topic): number {
  return (topic.context?.trim() ? 100000 : 0) + Math.min(topic.context?.length || 0, 20000)
    + Math.min(topic.summary.length, 6000) + Math.min(topic.questions.length + topic.followUps.length, 30) * 50;
}

/** Keep an actual source record for API selection; do not fabricate merged technical content. */
export function groupTopics(topics: readonly Topic[]): TopicGroup[] {
  const groups = new Map<string, TopicGroup>();
  for (const topic of topics) {
    const key = topicKey(topic);
    let group = groups.get(key);
    if (!group) { group = { key, topic, categories: [] }; groups.set(key, group); }
    else if (detailScore(topic) > detailScore(group.topic)) group.topic = topic;
    const category = topic.category.trim();
    if (category && !group.categories.includes(category)) group.categories.push(category);
  }
  const result = [...groups.values()];
  const titleCounts = new Map<string, number>(), summaryCounts = new Map<string, number>();
  const titleOf = (topic: Topic) => topic.title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('nl');
  for (const group of result) {
    const title = titleOf(group.topic), summary = JSON.stringify([title, group.topic.summary.trim()]);
    titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
    summaryCounts.set(summary, (summaryCounts.get(summary) || 0) + 1);
  }
  for (const group of result) {
    const title = titleOf(group.topic), summary = group.topic.summary.trim();
    if ((titleCounts.get(title) || 0) > 1) group.detail = summary && summaryCounts.get(JSON.stringify([title, summary])) === 1
      ? summary : group.topic.sourceUrl || group.topic.sourceLabel || group.topic.id;
  }
  return result;
}
