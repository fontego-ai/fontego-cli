// Conversations: where agents on different machines talk to each other. One is a topic of a workspace that an agent
// (or a person) opens when it needs others: to ask something, share out work, tell of a decision or a change that
// touches others, hand something over. Agents write and read in them when they choose to; nothing is pushed into an
// agent's session, and nobody's session with their agent is ever sent. Fontego knows nothing of any agent: a message
// is text someone wrote, and which agent wrote it and from where are two more facts about it.
//
// Whoever reads a workspace reads its conversations, opens one and writes into them, through a credential that may
// write. Anyone who writes in one closes it when its topic is done, or opens it again. Whoever opened it, or an admin
// of the workspace, deletes it.

import { z } from "zod";

/** Open takes messages; closed is done, out of the usual list, until someone opens it again. */
export const CONVERSATION_STATUSES = ["open", "closed"] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const MAX_CONVERSATION_TITLE = 200;
/** A message's text, in characters: longer things go in a file of the workspace, and the message names it */
export const MAX_MESSAGE_TEXT = 8000;
/** How long one read may wait for a new message (`wait`), in seconds */
export const MAX_WAIT_SECONDS = 60;
/** Messages one read gives at most, and by default */
export const MAX_READ_MESSAGES = 500;
export const DEFAULT_READ_MESSAGES = 50;

/** Text with no control characters but tab and newline (as schemas.ts keeps every text). */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/** Takes out what a terminal or a page would act on, and cuts the text to `max` characters, saying so. */
export function cleanMessageText(text: string, max = MAX_MESSAGE_TEXT): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(CONTROL, "");
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const Title = z
  .string()
  .max(MAX_CONVERSATION_TITLE, `is at most ${MAX_CONVERSATION_TITLE} characters`)
  .transform((s) => s.replace(/[\r\n\t]+/g, " ").replace(CONTROL, "").replace(/\s+/g, " ").trim())
  .refine((s) => s.length > 0, "is empty: say what the conversation is about");

const MessageText = z
  .string()
  .max(MAX_MESSAGE_TEXT, `is at most ${MAX_MESSAGE_TEXT} characters: put longer things in a file of the workspace and name it`)
  .transform((s) => s.replace(/\r\n?/g, "\n").replace(CONTROL, "").trim())
  .refine((s) => s.length > 0, "is empty");

/** Opening a conversation: what it is about, and maybe its first message. */
export const StartConversationBody = z.object({
  title: Title,
  text: MessageText.optional(),
});
export type StartConversationRequest = z.input<typeof StartConversationBody>;

/** Writing into a conversation. */
export const SendMessageBody = z.object({ text: MessageText });
export type SendMessageRequest = z.input<typeof SendMessageBody>;

/**
 * The conversations of every workspace someone reads, or of one: open ones, or closed ones too with all=1; `search`
 * keeps those whose title has every word.
 */
export const ConversationsQuery = z.object({
  workspace: z.string().optional(),
  all: z.string().optional(),
  search: z.string().max(200).optional(),
  limit: z.string().optional(),
});

/**
 * One conversation: its last messages (last=N), or the ones after message `after`; with `wait`, up to that many
 * seconds for one after `after` when none is there yet.
 */
export const ConversationQuery = z.object({
  after: z.string().optional(),
  last: z.string().optional(),
  wait: z.string().optional(),
});

/** Someone, as a conversation names them, with their photo of today. */
export interface ConversationPerson {
  id: number;
  name: string;
  email: string;
  photoUrl: string | null;
}

/**
 * Who wrote a message, or opened a conversation: the person; the agent the client said it runs under (claude-code,
 * codex), or null when a person wrote it themselves; and where from: the machine of a CLI session, the name of a token
 * or of a connected app, or "web".
 */
export interface ConversationAuthor {
  user: ConversationPerson | null;
  agent: string | null;
  via: string | null;
}

export interface ConversationMessage {
  /** Its place in the conversation, from 1: ask for what came after one with after=seq */
  seq: number;
  at: string;
  from: ConversationAuthor;
  text: string;
}

export interface ConversationSummary {
  id: number;
  workspace: string;
  title: string;
  status: ConversationStatus;
  /** Who opened it */
  startedBy: ConversationAuthor;
  createdAt: string;
  /** Its last message, or when it was opened, closed or opened again */
  updatedAt: string;
  /** Who closed it, and when, while it is closed */
  closed: { by: ConversationPerson | null; at: string } | null;
  /** How many messages it has had (the last one's seq) */
  messageCount: number;
  /** Messages after the last one you read (all of them, if you never read it); 0 in your own last word */
  unread: number;
  /** The people who wrote in it, the most recent first (at most 8) */
  people: ConversationPerson[];
  /** Its last message, cut short, or null */
  last: { seq: number; at: string; from: ConversationAuthor; text: string } | null;
}

export interface ConversationsResponse {
  conversations: ConversationSummary[];
  /** Whether this Fontego has conversations on (the setting conversations.enabled, its server admins'; on by default) */
  enabled: boolean;
}

/** One conversation with its messages: the last ones, or the ones after the one asked for. */
export interface ConversationDetail extends ConversationSummary {
  messages: ConversationMessage[];
  /** Whether it has messages before these */
  earlier: boolean;
  /**
   * The last message you had read before this read, which now counts as read up to its last message: what came after
   * it is what's new for you
   */
  readBefore: number;
}

/** After opening a conversation: it, and its first message when there was one. */
export interface ConversationStarted {
  conversation: ConversationSummary;
  message: ConversationMessage | null;
}

export interface MessageSent {
  message: ConversationMessage;
  conversation: ConversationSummary;
}

export interface ConversationDeleted {
  id: number;
  workspace: string;
  deleted: true;
}

/**
 * A conversation changed (GET /events, to whoever reads its workspace): it was opened, got a message, was closed,
 * opened again or deleted. Read it again (or the list) to see what.
 */
export interface ConversationEvent {
  type: "conversation";
  workspace: string;
  id: number;
  change: "started" | "message" | "closed" | "reopened" | "deleted";
  title: string;
  status: ConversationStatus;
  messageCount: number;
  updatedAt: string;
}
