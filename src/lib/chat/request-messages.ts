/**
 * What the chat screen sends with a message: the newest thing the person
 * wrote and nothing before it.
 *
 * The server keeps the conversation (the stored chat and the agent's own
 * session) and reads only the last message a person wrote out of a request.
 * The rest of the history it never looked at still travelled with every
 * message, and in a long working chat that was most of a megabyte.
 */
type Message = { role: string };

export function lastUserMessage<T extends Message>(messages: readonly T[]): T[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return [messages[index]];
  }
  // Nothing a person wrote: let the server answer that, as it always has.
  return messages.length ? [messages[messages.length - 1]] : [];
}
