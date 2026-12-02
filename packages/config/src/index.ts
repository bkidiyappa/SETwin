import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { config as loadDotenv } from "dotenv";
import pino, { type Logger } from "pino";
import { z } from "zod";

export const VERSION = "0.1.0";

const settingsSchema = z.object({
  env: z.string().default("development"),
  logLevel: z.string().default("INFO"),
  databaseUrl: z.string().default("postgresql://setwin:setwin@127.0.0.1:5432/setwin"),
  /** Superuser URL used by init to CREATE USER / DATABASE when the app URL cannot connect. Empty skips bootstrap. */
  databaseAdminUrl: z.string().default(""),
  apiHost: z.string().default("127.0.0.1"),
  apiPort: z.coerce.number().default(8000),
  dataDir: z.string().default("data"),
  workspaceDir: z.string().default("workspace"),
  /** When true, append LLM request/response to the LLM log file. */
  llmLogRequests: z.boolean().default(false),
  /** Truncate logged prompt/response bodies to this many characters (0 = no truncate). */
  llmLogMaxChars: z.coerce.number().int().min(0).default(16_000),
  /** Relative or absolute path for the readable LLM log. Empty uses logs/llm.log. */
  llmLogFile: z.string().default(""),
  /** Browser origins allowed to call the API with credentials. Comma-separated. */
  webOrigins: z.array(z.string()).default(["http://127.0.0.1:5173", "http://localhost:5173"]),
  cookieSecure: z.boolean().default(false),
});

export type Settings = z.infer<typeof settingsSchema> & {
  databaseUrlRedacted: string;
  databaseAdminUrlRedacted: string;
};

const correlationStore = new AsyncLocalStorage<string>();
let cachedSettings: Settings | undefined;
let logger: Logger | undefined;

export function findProjectRoot(start = process.cwd()): string {
  let dir = start;
  while (true) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml")) || existsSync(path.join(dir, "pyproject.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return start;
    }
    dir = parent;
  }
}

export function loadEnvFile(): void {
  const envPath = path.join(findProjectRoot(), ".env");
  if (existsSync(envPath)) {
    loadDotenv({ path: envPath, override: false });
  }
}

export function readEnvFileValue(key: string): string | undefined {
  const envPath = path.join(findProjectRoot(), ".env");
  if (!existsSync(envPath)) {
    return undefined;
  }
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq === -1 || trimmed.slice(0, eq).trim() !== key) {
      continue;
    }
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

export function explainDatabaseUrlOverride(effectiveUrl: string, fileUrl: string | undefined): string | undefined {
  if (!fileUrl || normalizeDatabaseUrl(fileUrl) === effectiveUrl) {
    return undefined;
  }
  return [
    "The shell variable SETWIN_DATABASE_URL overrides .env, so editing .env did not change what init opens.",
    `Shell: ${redactDatabaseUrl(effectiveUrl)}`,
    `.env:  ${redactDatabaseUrl(fileUrl)}`,
    "Run: unset SETWIN_DATABASE_URL",
    "Then run init again. psql used the URL you typed. init uses the shell value when it is already set.",
  ].join("\n");
}

export function normalizeDatabaseUrl(url: string): string {
  return url.replace(/^postgresql\+[^:]+:\/\//, "postgresql://");
}

export function redactDatabaseUrl(url: string): string {
  const normalized = normalizeDatabaseUrl(url);
  const at = normalized.lastIndexOf("@");
  if (at === -1) {
    return normalized;
  }
  const userinfo = normalized.slice(0, at);
  const hostinfo = normalized.slice(at + 1);
  const schemeIdx = userinfo.indexOf("://");
  const scheme = schemeIdx >= 0 ? userinfo.slice(0, schemeIdx + 3) : "";
  const creds = schemeIdx >= 0 ? userinfo.slice(schemeIdx + 3) : userinfo;
  if (!creds.includes(":")) {
    return normalized;
  }
  const username = creds.slice(0, creds.indexOf(":"));
  return `${scheme}${username}:***@${hostinfo}`;
}

export function parseEnvFlag(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }
  return /^(1|true|yes|on)$/i.test(value.trim());
}

export function createSettings(overrides: Partial<{
  env: string;
  logLevel: string;
  databaseUrl: string;
  databaseAdminUrl: string;
  apiHost: string;
  apiPort: number;
  dataDir: string;
  workspaceDir: string;
  llmLogRequests: boolean;
  llmLogMaxChars: number;
  llmLogFile: string;
  webOrigins: string[];
  cookieSecure: boolean;
}> = {}): Settings {
  const parsed = settingsSchema.parse({
    env: overrides.env ?? process.env.SETWIN_ENV ?? "development",
    logLevel: (overrides.logLevel ?? process.env.SETWIN_LOG_LEVEL ?? "INFO").toUpperCase(),
    databaseUrl:
      overrides.databaseUrl ??
      process.env.SETWIN_DATABASE_URL ??
      "postgresql://setwin:setwin@127.0.0.1:5432/setwin",
    databaseAdminUrl:
      overrides.databaseAdminUrl ?? process.env.SETWIN_DATABASE_ADMIN_URL ?? "",
    apiHost: overrides.apiHost ?? process.env.SETWIN_API_HOST ?? "127.0.0.1",
    apiPort: overrides.apiPort ?? process.env.SETWIN_API_PORT ?? 8000,
    dataDir: overrides.dataDir ?? process.env.SETWIN_DATA_DIR ?? "data",
    workspaceDir: overrides.workspaceDir ?? process.env.SETWIN_WORKSPACE_DIR ?? "workspace",
    llmLogRequests:
      overrides.llmLogRequests ?? parseEnvFlag(process.env.SETWIN_LLM_LOG_REQUESTS, false),
    llmLogMaxChars:
      overrides.llmLogMaxChars ??
      (process.env.SETWIN_LLM_LOG_MAX_CHARS !== undefined && process.env.SETWIN_LLM_LOG_MAX_CHARS !== ""
        ? Number(process.env.SETWIN_LLM_LOG_MAX_CHARS)
        : 16_000),
    llmLogFile: overrides.llmLogFile ?? process.env.SETWIN_LLM_LOG_FILE ?? "",
    webOrigins:
      overrides.webOrigins ??
      (process.env.SETWIN_WEB_ORIGIN ?? "http://127.0.0.1:5173,http://localhost:5173")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    cookieSecure:
      overrides.cookieSecure ??
      (process.env.SETWIN_COOKIE_SECURE !== undefined && process.env.SETWIN_COOKIE_SECURE !== ""
        ? parseEnvFlag(process.env.SETWIN_COOKIE_SECURE, false)
        : (overrides.env ?? process.env.SETWIN_ENV ?? "development") === "production"),
  });
  const databaseUrl = normalizeDatabaseUrl(parsed.databaseUrl);
  const databaseAdminUrl = parsed.databaseAdminUrl
    ? normalizeDatabaseUrl(parsed.databaseAdminUrl)
    : "";
  return {
    ...parsed,
    logLevel: parsed.logLevel.toUpperCase(),
    databaseUrl,
    databaseAdminUrl,
    databaseUrlRedacted: redactDatabaseUrl(databaseUrl),
    databaseAdminUrlRedacted: databaseAdminUrl ? redactDatabaseUrl(databaseAdminUrl) : "",
  };
}

export function getSettings(): Settings {
  if (!cachedSettings) {
    loadEnvFile();
    cachedSettings = createSettings();
  }
  return cachedSettings;
}

export function clearSettingsCache(): void {
  cachedSettings = undefined;
}

export function setCorrelationId(correlationId: string): void {
  correlationStore.enterWith(correlationId);
}

export function getCorrelationId(): string {
  return correlationStore.getStore() ?? "-";
}

export function runWithCorrelationId<T>(correlationId: string, fn: () => T): T {
  return correlationStore.run(correlationId, fn);
}

export function appLogPath(): string {
  return path.join(findProjectRoot(), "logs", "app.log");
}

export function setupLogging(level = "INFO"): Logger {
  const file = appLogPath();
  mkdirSync(path.dirname(file), { recursive: true });
  logger = pino(
    {
      name: "setwin",
      level: level.toLowerCase(),
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin() {
        return { correlation_id: getCorrelationId() };
      },
      formatters: {
        level(label) {
          return { level: label.toUpperCase() };
        },
      },
    },
    pino.multistream([
      { stream: pino.destination({ dest: 2, sync: true }) },
      { stream: pino.destination({ dest: file, sync: true, mkdir: true }) },
    ]),
  );
  return logger;
}

export function getLogger(): Logger {
  return logger ?? setupLogging(getSettings().logLevel);
}
