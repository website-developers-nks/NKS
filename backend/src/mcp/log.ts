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
