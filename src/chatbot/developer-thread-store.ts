import type { T3QuestionForm } from "./t3-discord";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PreservedDeveloperTask } from "../../contracts/worker-contract";

export const DEVELOPER_TASK_TTL_MS = 3 * 24 * 60 * 60_000;
export type SavedDeveloperThread = PreservedDeveloperTask & {
  threadId: string;
  guildId: string;
  requiresAddressing: boolean;
  expiresAt: number;
  source?: {
    guildId?: string;
    channelId: string;
    messageId: string;
    requestKey?: string;
  };
  t3?: {
    url: string;
    threadId: string;
    projectId: string;
    link?: string;
    cursor?: number;
    seenMessageIds: string[];
    questionForms?: Record<string, T3QuestionForm>;
    pendingQuestion?: { requestId: string; questionId: string };
    statusMessageId?: string;
    statusText?: string;
    relay?: {
      itemId: string;
      messageIds: string[];
      text: string;
      updating?: boolean;
      renderKey?: string;
    };
  };
};

export function developerThreadStorePath(environment = process.env) {
  return (
    environment.MINISAGO_DEVELOPER_THREADS_PATH?.trim() ||
    (environment.NODE_ENV === "production"
      ? "/app/state/developer-threads.sqlite"
      : ".data/developer-threads.sqlite")
  );
}

/** Durable task identity only: never persist request tokens, leases, or MCP sessions. */
export class DeveloperThreadStore {
  private readonly database: Database;

  constructor(path = developerThreadStorePath()) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.database.exec(`PRAGMA busy_timeout=5000;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS developer_threads (
        thread_id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        task_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS relay_threads ON developer_threads
        (json_extract(task_json,'$.requesterUserId'), expires_at, thread_id)
        WHERE json_type(task_json,'$.t3')='object';`);
    this.prune();
  }

  get(threadId: string, now = Date.now()): SavedDeveloperThread | undefined {
    const row = this.database
      .query<
        { task_json: string },
        [string, number]
      >("SELECT task_json FROM developer_threads WHERE thread_id = ? AND expires_at > ?")
      .get(threadId, now);
    return row
      ? (JSON.parse(row.task_json) as SavedDeveloperThread)
      : undefined;
  }

  private nextPrune = 0;
  save(task: SavedDeveloperThread) {
    if (Date.now() >= this.nextPrune) {
      this.prune();
      this.nextPrune = Date.now() + 60_000;
    }
    this.database
      .query(
        "INSERT OR REPLACE INTO developer_threads (thread_id, expires_at, task_json) VALUES (?, ?, ?)",
      )
      .run(task.threadId, task.expiresAt, JSON.stringify(task));
  }

  remove(threadId: string) {
    this.database
      .query("DELETE FROM developer_threads WHERE thread_id = ?")
      .run(threadId);
  }

  relayIds(owner: string) {
    return this.database
      .query<{ thread_id: string }, [string, number]>(
        "SELECT thread_id FROM developer_threads WHERE json_type(task_json,'$.t3')='object' AND json_extract(task_json,'$.requesterUserId')=? AND expires_at>?",
      )
      .all(owner, Date.now())
      .map((row) => row.thread_id);
  }

  list(): SavedDeveloperThread[] {
    return this.database
      .query<{ task_json: string }, [number]>(
        "SELECT task_json FROM developer_threads WHERE expires_at > ?",
      )
      .all(Date.now())
      .map((row) => JSON.parse(row.task_json) as SavedDeveloperThread);
  }

  private prune() {
    this.database
      .query("DELETE FROM developer_threads WHERE expires_at <= ?")
      .run(Date.now());
  }

  close() {
    this.database.close();
  }
}
