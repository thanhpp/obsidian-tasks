export type Stage = "list-load" | "task-load" | "task-update" | "task-create" | "sign-in-listener" | "sign-in-browser" | "sign-in-timeout" | "sign-in-callback" | "token-exchange" | "token-response" | "permission" | "token-refresh";
export type Category = "network" | "http" | "invalid-response" | "denied" | "unavailable" | "timeout" | "unknown";

export class DiagnosticError extends Error {
  constructor(public readonly stage: Stage, public readonly category: Category, public readonly status?: number, public readonly context?: "list-load" | "task-load" | "task-update" | "task-create") { super("Operation failed"); }
}

export function diagnostic(error: unknown, stage: Stage, category: Category = "unknown"): DiagnosticError {
  return error instanceof DiagnosticError ? error : new DiagnosticError(stage, category);
}

export function reportFailure(operation: "load" | "reload" | "update" | "create" | "sign-in", error: DiagnosticError): void {
  if (error instanceof SshPermissionError) { reportSshFailure("permission", null, "settings-write", "write-failed"); return; }
  if (error.status !== undefined) console.error("[Personal Google Tasks]", operation, error.stage, error.category, error.status);
  else console.error("[Personal Google Tasks]", operation, error.stage, error.category);
}

export function failureMessage(error: DiagnosticError): string {
  switch (error.stage) {
    case "list-load": return "Could not load task lists. Check your connection and refresh, or sign in again.";
    case "task-load": return "Could not load tasks from a list. Check your connection and refresh, or sign in again.";
    case "task-update": return "Could not update task. Please retry or reconnect.";
    case "task-create": return "Could not create task. Please retry or reconnect.";
    case "sign-in-listener": return "Could not start the local sign-in listener. Please try again.";
    case "sign-in-browser": return "Could not open the browser for sign-in. Check your browser settings and try again.";
    case "sign-in-timeout": return "Sign-in timed out. Please try again.";
    case "sign-in-callback": return "Sign-in was cancelled or denied. Please try again and grant access.";
    case "token-exchange": return "Could not exchange the sign-in response. Please sign in again.";
    case "token-response": return "The sign-in response was invalid. Please sign in again.";
    case "permission": return "Full Tasks permission was not granted. Reconnect and grant access.";
    case "token-refresh": return "Could not refresh the access token. Please sign in again.";
  }
}

export type SshOperation = "restore" | "save" | "refresh" | "permission" | "settings" | "recovery";
export type SshStage = "identity" | "key-derivation" | "key-validation" | "encrypt" | "decrypt" | "metadata" | "record" | "settings-write";
export type SshReason = "unsupported" | "invalid-path" | "invalid-key" | "unsafe-directory" | "identity-changed" | "unavailable" | "timeout" | "spawn" | "nonzero" | "size" | "io" | "invalid" | "write-failed";

export class SshDiagnosticError extends Error {
  constructor(public readonly stage: SshStage, public readonly reason: SshReason) { super("SSH credential storage unavailable"); }
}

export function reportSshFailure(operation: SshOperation, error: unknown, stage: SshStage, reason: SshReason): void {
  const operations: readonly unknown[] = ["restore", "save", "refresh", "permission", "settings", "recovery"];
  const stages: readonly unknown[] = ["identity", "key-derivation", "key-validation", "encrypt", "decrypt", "metadata", "record", "settings-write"];
  const reasons: readonly unknown[] = ["unsupported", "invalid-path", "invalid-key", "unsafe-directory", "identity-changed", "unavailable", "timeout", "spawn", "nonzero", "size", "io", "invalid", "write-failed"];
  const failure = error instanceof SshDiagnosticError ? error : { stage, reason };
  console.error("[Personal Google Tasks]", operations.includes(operation) ? operation : "unknown", stages.includes(failure.stage) ? failure.stage : "unknown", reasons.includes(failure.reason) ? failure.reason : "unknown");
}

export class SshPermissionError extends DiagnosticError {
  constructor() { super("token-refresh", "unknown"); }
}
