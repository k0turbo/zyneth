export class ExecutionError extends Error {
  constructor(code, message, statusCode = 422) {
    super(message);
    this.name = "ExecutionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function requireExecution(condition, code, message, statusCode) {
  if (!condition) throw new ExecutionError(code, message, statusCode);
}
