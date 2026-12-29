export type McpLogLevel = 'info' | 'error';
export type McpLogger = (line: string, level: McpLogLevel) => void;

const defaultLogger: McpLogger = (line, level) => {
  if (level === 'error') console.error(line);
  else console.log(line);
};

let current: McpLogger = defaultLogger;

export function setMcpLogger(logger: McpLogger | undefined): void {
  current = logger ?? defaultLogger;
}

export function mcpLog(line: string, level: McpLogLevel = 'info'): void {
  current(line, level);
}

const SAFE_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

export function errorSummary(err: unknown): string {
  if (!err || typeof err !== 'object') return `NonError(${err === null ? 'null' : typeof err})`;
  const { name, code } = err as { name?: unknown; code?: unknown };
  const label = typeof name === 'string' && SAFE_CODE.test(name) ? name : 'Error';
  if (typeof code === 'number' && Number.isFinite(code)) return `${label} code=${code}`;
  if (typeof code === 'string' && SAFE_CODE.test(code)) return `${label} code=${code}`;
  return label;
}
