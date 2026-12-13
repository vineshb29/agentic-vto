export interface Topic { id: string; title: string; summary: string; category: string; date: string | null; sourceUrl: string | null; sourceLabel: string; questions: string[]; followUps: string[]; tags: string[]; context?: string }
export interface Citation { id: string; title: string; url: string | null; excerpt?: string }
export type Agent = 'chair' | 'analyst' | 'challenger' | 'practitioner';
export interface DiscussionDiagram { title: string; nodes: { id: string; label: string }[]; edges: { from: string; to: string; label?: string }[] }
export interface VisualCue { start: number; end: number; title: string; nodeIds: string[]; edgeIndexes: number[]; kind: 'claim' | 'challenge' | 'example' | 'action' | 'hypothesis' }
export interface Turn { visualCues?: VisualCue[]; note?: { kind: 'insight' | 'question' | 'hypothesis'; text: string }; diagram?: DiscussionDiagram; id: string; agent: Agent; name: string; role: string; text: string; citations: Citation[]; createdAt: string }
export interface Action { id: string; text: string; owner: string; dueDate: string; status: 'open' | 'done' }
export interface Synthesis { hypotheses?: string[]; summary: string; agreements: string[]; disagreements: string[]; openQuestions: string[] }
export interface Session { discussionQuestions?: { text: string; createdAt: string }[]; id: string; title: string; topic: Topic; createdAt: string; updatedAt: string; status: 'draft' | 'reviewed'; runStatus: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'; error: string | null; notes: string; turns: Turn[]; synthesis: Synthesis | null; actions: Action[] }
export interface Health { execution?: 'request-driven'; status: 'ok'; data: { configured: boolean; connected: boolean; message?: string }; ai: { configured: boolean; deployment: string }; voice: { provider: 'azure' | 'local' | 'cloud' | 'browser'; configured: boolean; message?: string } }
export interface Agenda { id: string; title: string; focus: string; createdAt: string; updatedAt: string; runStatus: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'; currentIndex: number; sessionIds: string[]; sessions: Session[]; error: string | null }
export type AgendaSummary = Pick<Agenda, 'id' | 'title' | 'focus' | 'createdAt' | 'updatedAt' | 'runStatus' | 'currentIndex' | 'sessionIds' | 'error'>;
export type SessionSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt' | 'runStatus' | 'status'>;
export interface TopicPage { topics: Topic[]; categories: string[]; nextCursor: string | null; total?: number; warning?: string }
