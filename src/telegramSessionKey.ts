/**
 * Which Claude session a Telegram message belongs to.
 *
 * `undefined` is the bot's main (global) session: one conversation, one serial lane.
 * Any other key is a thread session with its own memory and its own lane, so threads
 * run in parallel with the main chat and with each other.
 *
 * Private chats: one conversation by default. A bot with topics enabled in private chats
 * (Bot API 9.3, `has_topics_enabled`) delivers `is_topic_message` + `message_thread_id` on
 * a message written inside a topic; each topic is then its own conversation, the same way
 * a forum topic in a group already is. A private message outside any topic stays in the
 * main session, so a bot without topics behaves exactly as before. `is_topic_message` is
 * the gate, not the bare thread id, so a thread id that arrives for any other reason can
 * never split a chat that has no topics.
 */
export function getTelegramSessionKey(
  chatId: number,
  threadId: number | undefined,
  userId: number | undefined,
  isPrivate: boolean,
  dmIsolation: "shared" | "perUser",
  isTopicMessage = false,
): string | undefined {
  if (isPrivate) {
    const topic = isTopicMessage && threadId !== undefined ? `:${threadId}` : "";
    if (dmIsolation === "perUser" && userId !== undefined) return `tg:dm:${userId}${topic}`;
    return topic ? `tg:${chatId}${topic}` : undefined;
  }
  if (threadId !== undefined) return `tg:${chatId}:${threadId}`;
  return `tg:${chatId}`;
}
