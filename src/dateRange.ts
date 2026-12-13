export function amsterdamToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  return ['year', 'month', 'day'].map(type => parts.find(p => p.type === type)?.value).join('-');
}
export function shiftDate(value: string, days: number): string {
  const date = new Date(value + 'T12:00:00Z'); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10);
}
export function topicDateRange(date: string, mode: 'day' | 'week'): { from: string; to: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date + 'T12:00:00Z').toISOString().slice(0, 10) !== date) return null;
  if (mode === 'day') return { from: date, to: date };
  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  const from = shiftDate(date, -(weekday === 0 ? 6 : weekday - 1));
  return { from, to: shiftDate(from, 6) };
}
