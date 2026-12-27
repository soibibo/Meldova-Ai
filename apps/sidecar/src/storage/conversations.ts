/**
 * Conversations and messages.
 *
 * A conversation is a chain of messages plus the provider and model it uses.
 * Titles are derived from the first user message so the list is readable
 * without a second model call.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface MessageRecord {
  id: string;
  conversationId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tokenCount: number | null;
  createdAt: string;
}

export interface ConversationRecord {
  id: string;
  title: string;
  model: string | null;
  providerId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  token_count: number | null;
  created_at: string;
}

interface ConversationRow {
  id: string;
  title: string;
  model: string | null;
  provider_id: string | null;
  created_at: string;
  updated_at: string;
}

const toMessage = (row: MessageRow): MessageRecord => ({
  id: row.id,
  conversationId: row.conversation_id,
  role: row.role as MessageRecord['role'],
  content: row.content,
  tokenCount: row.token_count,
  createdAt: row.created_at,
});

const toConversation = (row: ConversationRow): ConversationRecord => ({
  id: row.id,
  title: row.title,
  model: row.model,
  providerId: row.provider_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** First line of the first user message, trimmed to something list-sized. */
export function deriveTitle(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  const cleaned = line.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New chat';
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}

export class ConversationStore {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  list(limit = 50): ConversationRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT id, title, model, provider_id, created_at, updated_at
           FROM conversations
          WHERE archived = 0
          ORDER BY updated_at DESC
          LIMIT ?`,
      )
      .all(limit) as unknown as ConversationRow[];
    return rows.map(toConversation);
  }

  get(id: string): ConversationRecord | null {
    const row = this.#db
      .prepare(
        `SELECT id, title, model, provider_id, created_at, updated_at FROM conversations WHERE id = ?`,
      )
      .get(id) as ConversationRow | undefined;
    return row ? toConversation(row) : null;
  }

  /** Create a conversation, or update its provider/model when it exists. */
  ensure(input: {
    id: string;
    providerId: string;
    model: string;
    titleFrom?: string;
  }): ConversationRecord {
    const existing = this.get(input.id);
    if (existing) {
      this.#db
        .prepare(
          `UPDATE conversations
              SET provider_id = ?, model = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        )
        .run(input.providerId, input.model, input.id);
      return this.get(input.id) ?? existing;
    }
    this.#db
      .prepare(
        `INSERT INTO conversations (id, title, model, provider_id) VALUES (?, ?, ?, ?)`,
      )
      .run(input.id, deriveTitle(input.titleFrom ?? ''), input.model, input.providerId);
    const created = this.get(input.id);
    if (!created) throw new Error('conversation was not created');
    return created;
  }

  messages(conversationId: string): MessageRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT id, conversation_id, role, content, token_count, created_at
           FROM messages
          WHERE conversation_id = ?
          ORDER BY created_at, rowid`,
      )
      .all(conversationId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  append(input: {
    conversationId: string;
    role: MessageRecord['role'];
    content: string;
    tokenCount?: number | null;
  }): MessageRecord {
    const id = randomUUID();
    this.#db
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, token_count)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, input.conversationId, input.role, input.content, input.tokenCount ?? null);
    this.#db
      .prepare(
        `UPDATE conversations SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
      )
      .run(input.conversationId);

    const row = this.#db
      .prepare(
        `SELECT id, conversation_id, role, content, token_count, created_at FROM messages WHERE id = ?`,
      )
      .get(id) as MessageRow | undefined;
    if (!row) throw new Error('message was not written');
    return toMessage(row);
  }

  /** Delete a conversation and, by cascade, its messages. */
  remove(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}
