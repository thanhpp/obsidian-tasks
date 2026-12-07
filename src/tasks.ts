import { OAuthSession } from "./oauth";
import { requestCurrent } from "./request";
import { DiagnosticError, diagnostic } from "./diagnostics";
import { formatTaskDueDate, isValidLocalDate } from "./task-dates";

type List = { id?: unknown; title?: unknown };
type GoogleTask = { id?: string; title?: string; due?: string; status?: string; deleted?: boolean; hidden?: boolean };
type Page<T> = { items?: T[]; nextPageToken?: string };
export type TaskList = { id: string; title: string };
export type Task = { id: string; listId: string; status: "completed" | "needsAction"; title: string; list: string; due: string };

async function getPage<T>(session: OAuthSession, url: URL, stage: "list-load" | "task-load"): Promise<Page<T>> {
  try {
    const send = async (force = false) => {
      const token = await session.token(force);
      return requestCurrent({ url: url.toString(), headers: { Authorization: `Bearer ${token}` } }, () => !session.signal.aborted);
    };
    let response = await send();
    if (response.status === 401) response = await send(true);
    if (response.status < 200 || response.status >= 300) throw new DiagnosticError(stage, "http", response.status);
    try { return response.json as Page<T>; } catch { throw new DiagnosticError(stage, "invalid-response"); }
  } catch (error) {
    const failure = diagnostic(error, stage, "network");
    if (failure.stage === "token-refresh") throw new DiagnosticError(failure.stage, failure.category, failure.status, stage);
    throw failure;
  }
}

async function fetchPages<T>(session: OAuthSession, url: URL, stage: "list-load" | "task-load"): Promise<T[]> {
  const items: T[] = [];
  let nextPageToken: string | undefined;
  do {
    const page = await getPage<T>(session, url, stage);
    try {
      if (Object.prototype.hasOwnProperty.call(page, "items")) {
        if (!Array.isArray(page.items)) throw new DiagnosticError(stage, "invalid-response");
        items.push(...page.items);
      }
      nextPageToken = page.nextPageToken;
      if (nextPageToken) url.searchParams.set("pageToken", nextPageToken);
    } catch { throw new DiagnosticError(stage, "invalid-response"); }
  } while (nextPageToken);
  return items;
}

export async function fetchTaskLists(session: OAuthSession): Promise<TaskList[]> {
  const listsUrl = new URL("https://tasks.googleapis.com/tasks/v1/users/@me/lists");
  listsUrl.searchParams.set("maxResults", "100");
  const rawLists = await fetchPages<List>(session, listsUrl, "list-load");
  return rawLists.map(list => {
    if (!list || typeof list.id !== "string" || (list.title != null && typeof list.title !== "string")) {
      throw new DiagnosticError("list-load", "invalid-response");
    }
    return { id: list.id, title: list.title || "(Untitled list)" };
  });
}

export async function fetchTasks(session: OAuthSession, dates: string[]): Promise<Task[]> {
  const validDates = dates.length > 0 && dates.every(isValidLocalDate);
  let bounds: { dueMin: string; dueMax: string } | undefined;
  if (validDates) {
    const sorted = [...dates].sort();
    const dueMin = new Date(Date.parse(`${sorted[0]}T00:00:00Z`) - 1000).toISOString();
    const dueMax = new Date(Date.parse(`${sorted[sorted.length - 1]}T00:00:00Z`) + 86400000).toISOString();
    if (/^\d{4}-/.test(dueMin) && /^\d{4}-/.test(dueMax)) bounds = { dueMin, dueMax };
  }
  const lists = await fetchTaskLists(session);
  const tasks: Task[] = [];
  for (const list of lists) {
    let url: URL;
    try {
      url = new URL(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list.id)}/tasks`);
    } catch { throw new DiagnosticError("list-load", "invalid-response"); }
    url.search = new URLSearchParams({ maxResults: "100", showCompleted: "true", showHidden: "true", showDeleted: "false", ...bounds }).toString();
    for (const task of await fetchPages<GoogleTask>(session, url, "task-load")) {
      try {
        const due = task.due?.slice(0, 10);
        if ((task.status === "needsAction" || task.status === "completed") && task.id && !task.deleted && !task.hidden && due && dates.includes(due)) {
          if (typeof task.id !== "string" || (task.title && typeof task.title !== "string")) throw new DiagnosticError("task-load", "invalid-response");
          tasks.push({ id: task.id, listId: list.id, status: task.status, title: task.title || "(Untitled task)", list: list.title, due });
        }
      } catch (error) { throw diagnostic(error, "task-load", "invalid-response"); }
    }
  }
  return tasks.sort((a, b) => a.list.localeCompare(b.list) || a.listId.localeCompare(b.listId) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export async function createTask(session: OAuthSession, listId: string, title: string, due?: string, isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent() || !session.canWrite || session.signal.aborted) throw new Error("Reconnect and grant full Tasks permission to create tasks.");
  const trimmedTitle = title.trim();
  if (!trimmedTitle) throw new Error("Task title is required.");
  const payload = due ? { title: trimmedTitle, due: formatTaskDueDate(due) } : { title: trimmedTitle };
  const url = `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`;
  const send = async (force = false) => {
    const token = await session.token(force);
    if (!isCurrent() || !session.canWrite || session.signal.aborted) throw new Error("Reconnect and grant full Tasks permission to create tasks.");
    return requestCurrent({ url, method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) }, () => isCurrent() && session.canWrite && !session.signal.aborted);
  };
  try {
    let response = await send();
    if (response.status === 401) response = await send(true);
    if (response.status < 200 || response.status >= 300) throw new DiagnosticError("task-create", "http", response.status);
  } catch (error) {
    const failure = diagnostic(error, "task-create", "network");
    if (failure.stage === "token-refresh") throw new DiagnosticError(failure.stage, failure.category, failure.status, "task-create");
    throw failure;
  }
}

export async function updateTaskStatus(session: OAuthSession, task: Task, status: Task["status"], isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent() || !session.canWrite) throw new Error("Reconnect and grant full Tasks permission to update tasks.");
  const url = `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(task.listId)}/tasks/${encodeURIComponent(task.id)}`;
  const send = async (force = false) => {
    const token = await session.token(force);
    if (!isCurrent() || !session.canWrite || session.signal.aborted) throw new Error("Reconnect and grant full Tasks permission to update tasks.");
    return requestCurrent({ url, method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ status }) }, () => isCurrent() && session.canWrite && !session.signal.aborted);
  };
  try {
    let response = await send();
    if (response.status === 401) response = await send(true);
    if (response.status < 200 || response.status >= 300) throw new DiagnosticError("task-update", "http", response.status);
  } catch (error) {
    const failure = diagnostic(error, "task-update", "network");
    if (failure.stage === "token-refresh") throw new DiagnosticError(failure.stage, failure.category, failure.status, "task-update");
    throw failure;
  }
}
