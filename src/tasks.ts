import { OAuthSession } from "./oauth";
import { DiagnosticError, diagnostic, type Stage } from "./diagnostics";

type List = { id: string; title?: string };
type GoogleTask = { id?: string; title?: string; due?: string; status?: string; deleted?: boolean; hidden?: boolean };
type Page<T> = { items?: T[]; nextPageToken?: string };
export type Task = { id: string; listId: string; status: "completed" | "needsAction"; title: string; list: string; due: string };

export async function fetchTasks(session: OAuthSession, dates: string[]): Promise<Task[]> {
  const validDates = dates.length > 0 && dates.every(date => {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const time = Date.parse(`${date}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
  });
  let bounds: { dueMin: string; dueMax: string } | undefined;
  if (validDates) {
    const sorted = [...dates].sort();
    const dueMin = new Date(Date.parse(`${sorted[0]}T00:00:00Z`) - 1000).toISOString();
    const dueMax = new Date(Date.parse(`${sorted[sorted.length - 1]}T00:00:00Z`) + 86400000).toISOString();
    if (/^\d{4}-/.test(dueMin) && /^\d{4}-/.test(dueMax)) bounds = { dueMin, dueMax };
  }
  async function get<T>(url: URL, stage: Stage): Promise<Page<T>> {
    try {
    let response = await fetch(url, { headers: { Authorization: `Bearer ${await session.token()}` }, signal: session.signal });
    if (response.status === 401) response = await fetch(url, { headers: { Authorization: `Bearer ${await session.token(true)}` }, signal: session.signal });
    if (!response.ok) throw new DiagnosticError(stage, "http", response.status);
    try { return await response.json() as Page<T>; } catch { throw new DiagnosticError(stage, "invalid-response"); }
    } catch (error) {
      const failure = diagnostic(error, stage, "network");
      if (failure.stage === "token-refresh") throw new DiagnosticError(failure.stage, failure.category, failure.status, stage as "list-load" | "task-load");
      throw failure;
    }
  }
  async function pages<T>(url: URL, stage: Stage): Promise<T[]> {
    const items: T[] = [];
    do {
      const page = await get<T>(url, stage);
      try {
        if (Object.prototype.hasOwnProperty.call(page, "items")) {
          if (!Array.isArray(page.items)) throw new DiagnosticError(stage, "invalid-response");
          items.push(...page.items);
        }
        if (page.nextPageToken) url.searchParams.set("pageToken", page.nextPageToken);
        else break;
      } catch { throw new DiagnosticError(stage, "invalid-response"); }
    } while (true);
    return items;
  }
  const listsUrl = new URL("https://tasks.googleapis.com/tasks/v1/users/@me/lists");
  listsUrl.searchParams.set("maxResults", "100");
  const lists = await pages<List>(listsUrl, "list-load");
  const tasks: Task[] = [];
  for (const list of lists) {
    let listId: string;
    let url: URL;
    try {
      if (typeof list.id !== "string") throw new Error();
      listId = list.id;
      url = new URL(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`);
    } catch { throw new DiagnosticError("list-load", "invalid-response"); }
    url.search = new URLSearchParams({ maxResults: "100", showCompleted: "true", showHidden: "true", showDeleted: "false", ...bounds }).toString();
    for (const task of await pages<GoogleTask>(url, "task-load")) {
      try {
        const due = task.due?.slice(0, 10);
        if ((task.status === "needsAction" || task.status === "completed") && task.id && !task.deleted && !task.hidden && due && dates.includes(due)) {
          if (typeof task.id !== "string" || (task.title && typeof task.title !== "string")) throw new DiagnosticError("task-load", "invalid-response");
          if (list.title && typeof list.title !== "string") throw new DiagnosticError("list-load", "invalid-response");
          tasks.push({ id: task.id, listId, status: task.status, title: task.title || "(Untitled task)", list: list.title || "(Untitled list)", due });
        }
      } catch (error) { throw diagnostic(error, "task-load", "invalid-response"); }
    }
  }
  return tasks.sort((a, b) => a.list.localeCompare(b.list) || a.listId.localeCompare(b.listId) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export async function updateTaskStatus(session: OAuthSession, task: Task, status: Task["status"], isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent() || !session.canWrite) throw new Error("Reconnect and grant full Tasks permission to update tasks.");
  const url = `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(task.listId)}/tasks/${encodeURIComponent(task.id)}`;
  const send = async (force = false) => {
    const token = await session.token(force);
    if (!isCurrent() || !session.canWrite || session.signal.aborted) throw new Error("Reconnect and grant full Tasks permission to update tasks.");
    return fetch(url, { method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ status }), signal: session.signal });
  };
  try {
    let response = await send();
    if (response.status === 401) response = await send(true);
    if (!response.ok) throw new DiagnosticError("task-update", "http", response.status);
  } catch (error) {
    const failure = diagnostic(error, "task-update", "network");
    if (failure.stage === "token-refresh") throw new DiagnosticError(failure.stage, failure.category, failure.status, "task-update");
    throw failure;
  }
}
