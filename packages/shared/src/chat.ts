/**
 * Conversations and models, as the UI sees them.
 *
 * These mirror the sidecar's records one-for-one. Nothing here holds a key:
 * a conversation stores which provider and model it used, not how to
 * authenticate to it.
 */
import { z } from 'zod';

export const MessageRole = z.enum(['system', 'user', 'assistant', 'tool']);
export type MessageRole = z.infer<typeof MessageRole>;

export const MessageRecord = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: MessageRole,
  content: z.string(),
  tokenCount: z.number().int().nonnegative().nullable(),
  createdAt: z.string(),
});
export type MessageRecord = z.infer<typeof MessageRecord>;

export const ConversationRecord = z.object({
  id: z.string(),
  title: z.string(),
  model: z.string().nullable(),
  providerId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ConversationRecord = z.infer<typeof ConversationRecord>;

export const ConversationDetail = z.object({
  conversation: ConversationRecord,
  messages: z.array(MessageRecord),
});
export type ConversationDetail = z.infer<typeof ConversationDetail>;

export const ModelCapabilities = z.object({
  tools: z.boolean(),
  vision: z.boolean(),
  contextLength: z.number().int().positive().nullable(),
  streaming: z.boolean(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilities>;

export const ModelSummary = z.object({
  id: z.string(),
  label: z.string().nullable(),
  capabilities: ModelCapabilities,
});
export type ModelSummary = z.infer<typeof ModelSummary>;

/** Title for a new conversation: first line of the first user message. */
export function deriveConversationTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/)[0] ?? '';
  const cleaned = firstLine.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New chat';
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}
