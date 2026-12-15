export interface MenuViewState {
  view: 'MAIN' | 'CATEGORY';
  categoryId?: number;
  page?: number;
}

interface MenuUserSession {
  key: string;
  stack: MenuViewState[];
  current: MenuViewState;
  menuMessageIds: string[];
  updatedAt: number;
}

const SESSION_TTL_MS = 12 * 3_600_000;
const MAX_TRACKED_MESSAGE_IDS = 30;
const menuSessions = new Map<string, MenuUserSession>();

function makeSessionKey(sessionId: string, chatJid: string, senderJid: string): string {
  const cleanSender = senderJid.split(':')[0];
  return `${sessionId}::${chatJid}::${cleanSender}`;
}

function cleanupExpiredSessions(): void {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [k, v] of menuSessions.entries()) {
    if (v.updatedAt < cutoff) {
      menuSessions.delete(k);
    }
  }
}

function getOrCreateSession(sessionId: string, chatJid: string, senderJid: string): MenuUserSession {
  cleanupExpiredSessions();
  const key = makeSessionKey(sessionId, chatJid, senderJid);
  let existing = menuSessions.get(key);
  if (!existing) {
    existing = {
      key,
      stack: [],
      current: { view: 'MAIN' },
      menuMessageIds: [],
      updatedAt: Date.now(),
    };
    menuSessions.set(key, existing);
  }
  existing.updatedAt = Date.now();
  return existing;
}

export function recordSentMenuMessageId(
  sessionId: string,
  chatJid: string,
  senderJid: string,
  messageId?: string | null,
): void {
  if (!messageId) return;
  const sess = getOrCreateSession(sessionId, chatJid, senderJid);
  if (!sess.menuMessageIds.includes(messageId)) {
    sess.menuMessageIds.push(messageId);
    if (sess.menuMessageIds.length > MAX_TRACKED_MESSAGE_IDS) {
      sess.menuMessageIds.shift();
    }
  }
  sess.updatedAt = Date.now();
}

export function isTrackedMenuMessage(params: {
  sessionId: string;
  chatJid: string;
  senderJid: string;
  quotedStanzaId?: string;
  quotedText?: string;
}): boolean {
  const key = makeSessionKey(params.sessionId, params.chatJid, params.senderJid);
  const sess = menuSessions.get(key);
  if (params.quotedStanzaId && sess?.menuMessageIds.includes(params.quotedStanzaId)) {
    return true;
  }

  const qt = (params.quotedText || '').toUpperCase();
  if (!qt) return false;
  return (
    qt.includes('BWD-XMD COMMAND DASHBOARD') ||
    qt.includes('COMMAND CATEGORIES (01–16)') ||
    qt.includes('COMMAND CATEGORIES (01-16)') ||
    qt.includes('BWD-XMD TOOLBAR MENU') ||
    /CATEGORY\s+(?:ID|MODULE):\s*\[\d{2}\/16\]/.test(qt) ||
    qt.includes('REPLY WITH 01–16') ||
    qt.includes('REPLY WITH 01-16')
  );
}

export function extractStatelessContextFromQuotedText(quotedText?: string): MenuViewState | null {
  const qt = quotedText || '';
  const catMatch = /CATEGORY\s+(?:ID|MODULE):\s*\[(\d{2})\/16\]/i.exec(qt);
  if (catMatch) {
    const catId = Number(catMatch[1]);
    const pageMatch = /PAGE\s+(\d+)\s*\/\s*\d+/i.exec(qt);
    const page = pageMatch ? Math.max(1, Number(pageMatch[1])) : 1;
    if (catId >= 1 && catId <= 16) {
      return { view: 'CATEGORY', categoryId: catId, page };
    }
  }
  return null;
}

export function parseMenuReplyCommand(rawText: string): string | null {
  const clean = rawText.trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();

  if (/^(0?[1-9]|1[0-6])$/.test(clean)) {
    return String(Number(clean));
  }
  if (/^(MENU|HOME|MAIN|0|00)$/i.test(upper)) {
    return 'menu';
  }
  if (/^(BACK|B)$/i.test(upper)) {
    return 'back';
  }
  if (/^(NEXT|N|>|\+)$/i.test(upper)) {
    return 'next';
  }
  if (/^(PREV|PREVIOUS|P|<|-)$/i.test(upper)) {
    return 'prev';
  }
  const pageMatch = /^(?:PAGE|PG|P)\s*(\d+)$/i.exec(upper);
  if (pageMatch) {
    return `page ${Math.max(1, Number(pageMatch[1]))}`;
  }
  return null;
}

export function applyMenuNavigationAction(params: {
  sessionId: string;
  chatJid: string;
  senderJid: string;
  actionArg: string;
  quotedText?: string;
  getTotalPagesForCategory: (catId: number) => number;
}): MenuViewState {
  const sess = getOrCreateSession(params.sessionId, params.chatJid, params.senderJid);

  // If session started fresh (e.g. after server restart), recover active category/page from quoted message
  if (sess.current.view === 'MAIN' && params.quotedText) {
    const inferred = extractStatelessContextFromQuotedText(params.quotedText);
    if (inferred) {
      sess.current = inferred;
    }
  }

  const raw = params.actionArg.trim();
  if (!raw || /^(menu|home|main|0|00)$/i.test(raw)) {
    if (sess.current.view !== 'MAIN') {
      sess.stack.push({ ...sess.current });
      if (sess.stack.length > 20) sess.stack.shift();
    } else {
      sess.stack = [];
    }
    sess.current = { view: 'MAIN' };
    return sess.current;
  }

  if (/^(back|b)$/i.test(raw)) {
    const prev = sess.stack.pop();
    sess.current = prev || { view: 'MAIN' };
    return sess.current;
  }

  if (/^(next|n|>|\+)$/i.test(raw) && sess.current.view === 'CATEGORY' && sess.current.categoryId) {
    const totalPages = Math.max(1, params.getTotalPagesForCategory(sess.current.categoryId));
    const curPage = sess.current.page || 1;
    const nextPage = curPage < totalPages ? curPage + 1 : 1;
    sess.stack.push({ ...sess.current });
    if (sess.stack.length > 20) sess.stack.shift();
    sess.current = { view: 'CATEGORY', categoryId: sess.current.categoryId, page: nextPage };
    return sess.current;
  }

  if (/^(prev|previous|p|<|-)$/i.test(raw) && sess.current.view === 'CATEGORY' && sess.current.categoryId) {
    const totalPages = Math.max(1, params.getTotalPagesForCategory(sess.current.categoryId));
    const curPage = sess.current.page || 1;
    const prevPage = curPage > 1 ? curPage - 1 : totalPages;
    sess.stack.push({ ...sess.current });
    if (sess.stack.length > 20) sess.stack.shift();
    sess.current = { view: 'CATEGORY', categoryId: sess.current.categoryId, page: prevPage };
    return sess.current;
  }

  const pageOnly = /^(?:page|pg|p)\s*(\d+)$/i.exec(raw);
  if (pageOnly && sess.current.view === 'CATEGORY' && sess.current.categoryId) {
    const totalPages = Math.max(1, params.getTotalPagesForCategory(sess.current.categoryId));
    const targetPage = Math.min(totalPages, Math.max(1, Number(pageOnly[1])));
    sess.stack.push({ ...sess.current });
    if (sess.stack.length > 20) sess.stack.shift();
    sess.current = { view: 'CATEGORY', categoryId: sess.current.categoryId, page: targetPage };
    return sess.current;
  }

  // Category selector: "2", "02", "2 2" (cat 2 page 2)
  const parts = raw.split(/\s+/);
  const catMatch = parts[0] && /^\d{1,2}$/.test(parts[0]) ? Number(parts[0]) : 0;
  if (catMatch >= 1 && catMatch <= 16) {
    const totalPages = Math.max(1, params.getTotalPagesForCategory(catMatch));
    const reqPage = parts[1] && /^\d+$/.test(parts[1]) ? Math.min(totalPages, Math.max(1, Number(parts[1]))) : 1;
    if (
      sess.current.view !== 'CATEGORY' ||
      sess.current.categoryId !== catMatch ||
      (sess.current.page || 1) !== reqPage
    ) {
      sess.stack.push({ ...sess.current });
      if (sess.stack.length > 20) sess.stack.shift();
    }
    sess.current = { view: 'CATEGORY', categoryId: catMatch, page: reqPage };
    return sess.current;
  }

  return sess.current;
}
