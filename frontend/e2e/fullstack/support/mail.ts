import { MAILPIT_URL } from './env';

interface MessageSummary {
  ID: string;
  Subject: string;
  Created: string;
}

interface Message {
  Text: string;
}

/** Reads real messages from the Mailpit HTTP API. Each message is handed out once. */
export class Mailbox {
  private readonly consumed = new Set<string>();

  /** Waits for the newest unread message to `to` whose subject contains `subject`; returns its text. */
  async waitFor(to: string, subject: string, timeoutMs = 20_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const search = await fetch(
        `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`,
      );
      const { messages } = (await search.json()) as { messages: MessageSummary[] };
      const match = messages.find(
        (message) =>
          message.Subject.toLowerCase().includes(subject.toLowerCase()) &&
          !this.consumed.has(message.ID),
      );
      if (match) {
        this.consumed.add(match.ID);
        const detail = await fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`);
        return ((await detail.json()) as Message).Text;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`No message "${subject}" for ${to} within ${String(timeoutMs)} ms`);
  }

  /** Returns the link of a message: the URL carrying a `#token=` fragment. */
  static link(text: string, pathPrefix: string): string {
    const found = new RegExp(String.raw`https://\S*${pathPrefix}\S*#token=\S+`, 'u').exec(text);
    if (!found) {
      throw new Error(`No ${pathPrefix} link in message: ${text}`);
    }
    return found[0];
  }
}
