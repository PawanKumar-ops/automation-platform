import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { clearCache } from './request-cache';

const configuredApiUrl = process.env.EXPO_PUBLIC_API_URL ?? Constants.expoConfig?.extra?.apiUrl;
const expoHost = Constants.expoConfig?.hostUri?.split(':')[0];
const configuredUrl = typeof configuredApiUrl === 'string' ? configuredApiUrl.trim() : '';
// 10.0.2.2 is only valid inside an Android emulator. Prefer the host that
// Expo is already using so a physical device reaches the same dev machine.
const isEmulatorHost = /^https?:\/\/10\.0\.2\.2(?::3000)?\/?$/i.test(configuredUrl);
const API_URL = (configuredUrl && !(isEmulatorHost && expoHost)
  ? configuredUrl
  // On web, reach the backend on the same host that served the page so a phone
  // browser on the LAN does not try to call its own localhost.
  : Platform.OS === 'web' ? `http://${typeof window !== 'undefined' && window.location?.hostname ? window.location.hostname : 'localhost'}:3000`
  : `http://${expoHost || (Platform.OS === 'android' ? '10.0.2.2' : 'localhost')}:3000`).replace(/\/$/, '');
const ACCESS_KEY = 'taskvyn.access-token';
const REFRESH_KEY = 'taskvyn.refresh-token';
const REQUEST_TIMEOUT_MS = 15_000;

// A fetch to an unreachable host can hang indefinitely on mobile networks,
// which left the sign-in button permanently busy. Always bound requests.
async function fetchWithTimeout(url: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try { return await fetch(url, { ...init, signal: controller.signal }); } finally { clearTimeout(timer); }
}

type Tokens = { accessToken: string; refreshToken: string; tokenType: string; expiresIn: number };
let accessToken: string | null = null;
let refreshToken: string | null = null;
let refreshInFlight: Promise<boolean> | null = null;

export function apiBaseUrl() { return API_URL; }

async function get(key: string): Promise<string | null> {
  if (Platform.OS === 'web') { try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); } catch { return null; } }
  try { return await SecureStore.getItemAsync(key); } catch { return null; }
}
async function set(key: string, value: string): Promise<void> {
  if (Platform.OS === 'web') { try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value); return; } catch { throw new Error('Browser storage is unavailable.'); } }
  await SecureStore.setItemAsync(key, value);
}
async function remove(key: string): Promise<void> {
  if (Platform.OS === 'web') { try { if (typeof localStorage !== 'undefined') localStorage.removeItem(key); return; } catch { return; } }
  await SecureStore.deleteItemAsync(key);
}

export async function saveTokens(tokens: Tokens) {
  accessToken = tokens.accessToken;
  refreshToken = tokens.refreshToken;
  await Promise.all([set(ACCESS_KEY, tokens.accessToken), set(REFRESH_KEY, tokens.refreshToken)]);
}

export async function clearTokens() {
  accessToken = refreshToken = null;
  clearCache();
  await Promise.all([remove(ACCESS_KEY), remove(REFRESH_KEY)]);
}

async function loadTokens() {
  if (!accessToken) accessToken = await get(ACCESS_KEY);
  if (!refreshToken) refreshToken = await get(REFRESH_KEY);
}

async function rotateTokens(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      await loadTokens();
      if (!refreshToken) return false;
      try {
        const response = await fetchWithTimeout(`${API_URL}/auth/refresh`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken }),
        });
        // Only a rejected refresh token ends the session; transient errors keep it.
        if (response.status === 401) { await clearTokens(); return false; }
        if (!response.ok) return false;
        await saveTokens(await response.json() as Tokens);
        return true;
      } catch { return false; }
    })().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); this.name = 'ApiError'; }
}

export async function api<T>(path: string, options: RequestInit = {}, authenticated = false): Promise<T> {
  const send = async () => {
    await loadTokens();
    const headers = new Headers(options.headers);
    headers.set('Content-Type', 'application/json');
    if (authenticated && accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
    return fetchWithTimeout(`${API_URL}${path}`, { ...options, headers });
  };
  let response: Response;
  try {
    response = await send();
  } catch {
    throw new ApiError(`Cannot reach Taskvyn API at ${API_URL}. Set EXPO_PUBLIC_API_URL to the backend address reachable from this device.`, 0);
  }
  if (authenticated && response.status === 401 && await rotateTokens()) response = await send();
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof body.message === 'string' ? body.message : Array.isArray(body.message) ? body.message.join('\n') : 'Request failed. Please try again.';
    const code = typeof body.code === 'string' ? body.code : undefined;
    throw new ApiError(message, response.status, code);
  }
  return body as T;
}

export const authApi = {
  signup: (input: { name: string; email: string; password: string }) => api<{ message: string; email: string }>('/auth/signup', { method: 'POST', body: JSON.stringify(input) }),
  verifyEmail: (input: { email: string; code: string }) => api<Tokens>('/auth/verify-email', { method: 'POST', body: JSON.stringify(input) }),
  resendOtp: (input: { email: string; purpose: 'verification' | 'password-reset' }) => api<{ message: string }>('/auth/resend-otp', { method: 'POST', body: JSON.stringify(input) }),
  signin: (input: { email: string; password: string }) => api<Tokens>('/auth/signin', { method: 'POST', body: JSON.stringify(input) }),
  google: (input: { idToken: string }) => api<Tokens>('/auth/google', { method: 'POST', body: JSON.stringify(input) }),
  forgotPassword: (email: string) => api<{ message: string }>('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (input: { email: string; code: string; password: string }) => api<{ message: string }>('/auth/reset-password', { method: 'POST', body: JSON.stringify(input) }),
  me: () => api<{ id: string; name: string; email: string; avatarUrl?: string | null; isEmailVerified: boolean }>('/auth/me', {}, true),
  logout: async () => {
    await loadTokens();
    const token = refreshToken;
    if (token) await fetchWithTimeout(`${API_URL}/auth/logout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: token }) }).catch(() => undefined);
    await clearTokens();
  },
};

export async function hasStoredSession() {
  await loadTokens();
  return Boolean(accessToken || refreshToken);
}

export type ConnectionStatus = 'CONNECTING' | 'CONNECTED' | 'EXPIRED' | 'REVOKED' | 'ERROR';
export type ConnectedAccount = {
  id: string;
  provider: string;
  accountEmail: string;
  avatarUrl?: string;
  displayName?: string;
  grantedScopes: string[];
  /** Apps this account has granted every permission for. */
  authorizedApps: string[];
  status: ConnectionStatus;
  accessTokenExpiresAt: string;
  lastValidatedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export const connectionsApi = {
  /** Starts OAuth for a provider, requesting permissions for the given apps. */
  beginConnect: (provider: string, apps: string[], connectionId?: string) => api<{ authorizationUrl: string; callbackUrl: string; expiresAt: string }>(
    `/connections/${encodeURIComponent(provider)}/connect`, { method: 'POST', body: JSON.stringify({ apps, ...(connectionId ? { connectionId } : {}) }) }, true,
  ),
  beginGmailConnect: () => connectionsApi.beginConnect('google', ['gmail']),
  list: (filter: { provider?: string; app?: string } = {}) => {
    const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => Boolean(value)) as [string, string][]).toString();
    return api<ConnectedAccount[]>(`/connections${query ? `?${query}` : ''}`, {}, true);
  },
  get: (id: string) => api<ConnectedAccount>(`/connections/${encodeURIComponent(id)}`, {}, true),
  refresh: (id: string) => api<ConnectedAccount>(`/connections/${encodeURIComponent(id)}/refresh`, { method: 'POST' }, true),
  disconnect: (id: string) => api<{ id: string; disconnected: true; providerRevoked: boolean }>(
    `/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }, true,
  ),
};

export type FieldType = 'string' | 'text' | 'email' | 'number' | 'boolean' | 'datetime' | 'select' | 'string[]' | 'json';
export type FieldDefinition = {
  key: string; label: string; type: FieldType; required?: boolean; hidden?: boolean; helpText?: string; placeholder?: string;
  default?: unknown; options?: { label: string; value: string; hint?: string; meta?: Record<string, unknown> }[]; dynamicOptions?: string;
};
export type OperationDefinition = {
  key: string; name: string; description: string; inputFields: FieldDefinition[]; sample: Record<string, unknown>; type?: 'polling' | 'webhook';
};
export type IntegrationApp = {
  key: string; name: string; description: string; icon: string; category: string;
  auth: { type: 'oauth2'; provider: string; scopes: string[] } | { type: 'none' };
  triggers: OperationDefinition[]; actions: OperationDefinition[];
};

export type SheetDrive = { id: string; name: string };
export type SheetSpreadsheet = { id: string; name: string };
export type SheetWorksheet = { name: string; sheetId: number };
export type SheetColumn = { key: string; name: string; index: number; columnLetter: string; emptyHeader: boolean };

let catalogCache: Promise<IntegrationApp[]> | null = null;

export const integrationsApi = {
  /** Installed apps and what they can do (cached for the session). */
  catalog: () => {
    if (!catalogCache) catalogCache = api<IntegrationApp[]>('/integrations', {}, true).catch((error: unknown) => { catalogCache = null; throw error; });
    return catalogCache;
  },
  options: (app: string, loader: string, connectionId: string | undefined, input: Record<string, unknown>) =>
    api<{ label: string; value: string; hint?: string; meta?: Record<string, unknown> }[]>(`/integrations/${app}/options/${loader}`, { method: 'POST', body: JSON.stringify({ connectionId, input }) }, true),
  googleSheetsDrives: (connectionId: string | undefined) =>
    api<{ drives: SheetDrive[] }>('/integrations/google_sheets/drives', { method: 'POST', body: JSON.stringify({ connectionId, input: {} }) }, true),
  googleSheetsSpreadsheets: (connectionId: string | undefined, input: { driveId?: string; pageToken?: string; search?: string; pageSize?: number }) =>
    api<{ spreadsheets: SheetSpreadsheet[]; nextPageToken?: string }>(
      '/integrations/google_sheets/spreadsheets', { method: 'POST', body: JSON.stringify({ connectionId, input }) }, true,
    ),
  googleSheetsWorksheets: (connectionId: string | undefined, spreadsheetId: string) =>
    api<{ spreadsheetId: string; spreadsheetName: string; timeZone: string; worksheets: SheetWorksheet[] }>(
      '/integrations/google_sheets/worksheets', { method: 'POST', body: JSON.stringify({ connectionId, input: { spreadsheetId } }) }, true,
    ),
  googleSheetsHeaders: (connectionId: string | undefined, spreadsheetId: string, sheetName: string) =>
    api<{ headers: string[]; columns: SheetColumn[]; isEmpty: boolean }>(
      '/integrations/google_sheets/headers', { method: 'POST', body: JSON.stringify({ connectionId, input: { spreadsheetId, sheetName } }) }, true,
    ),
  testTrigger: (app: string, trigger: string, connectionId: string | undefined, input: Record<string, unknown>) =>
    api<{ items: { id: string; data: Record<string, unknown> }[]; usedSample: boolean; sample: Record<string, unknown> }>(
      `/integrations/${app}/triggers/${trigger}/test`, { method: 'POST', body: JSON.stringify({ connectionId, input }) }, true),
};

export type WorkflowStepConfig = { id: string; app: string; operation: string; connectionId?: string | null; input: Record<string, unknown> };
export type Workflow = {
  id: string; name: string; folderId: string | null; status: 'draft' | 'active' | 'paused' | 'error'; statusReason: string | null;
  trigger: WorkflowStepConfig | null; steps: WorkflowStepConfig[]; pollIntervalSeconds: number; lastRunAt: string | null;
  /** Saved editor layout; `nodes` are canvas cards, `steps` per-card settings. */
  canvas: { nodes?: unknown[]; steps?: Record<string, unknown> } | null;
  createdAt: string; updatedAt: string;
  triggerState: { initialized: boolean; lastPolledAt: string | null; lastError: string | null; consecutiveFailures: number };
};
export type WorkflowListItem = Pick<Workflow, 'id' | 'name' | 'folderId' | 'status' | 'statusReason' | 'lastRunAt' | 'pollIntervalSeconds' | 'canvas' | 'createdAt' | 'updatedAt'> & {
  trigger: Pick<WorkflowStepConfig, 'app'> | null;
  steps: Pick<WorkflowStepConfig, 'app'>[];
};
export type RunStepRecord = {
  stepId: string; app: string; operation: string; status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'blocked'; attempts?: number;
  input?: Record<string, unknown>; output?: Record<string, unknown>; error?: string; startedAt?: string; finishedAt?: string;
};
export type WorkflowRun = {
  id: string; workflowId?: string; status: 'queued' | 'running' | 'succeeded' | 'failed' | 'blocked'; manual: boolean; error: string | null; createdAt: string;
  startedAt?: string | null; finishedAt?: string | null; triggerItemId?: string; triggerData?: Record<string, unknown>;
  steps: RunStepRecord[];
};
export type HistoryRun = WorkflowRun & { workflowId: string; workflowName: string };
export type HistoryStatus = 'succeeded' | 'failed' | 'running' | 'blocked';
export type HistoryQuery = { status?: HistoryStatus; workflowId?: string; workflowIds?: string; from?: string; to?: string; before?: string; search?: string; limit?: number };
export type HistoryPage = { runs: HistoryRun[]; nextCursor: string | null };
type WorkflowBody = {
  name: string; folderId?: string | null; trigger: WorkflowStepConfig | null; steps: WorkflowStepConfig[]; pollIntervalSeconds?: number;
  canvas?: { nodes: unknown[]; steps: Record<string, unknown> };
};

export type FolderRecord = { id: string; name: string; teamId: string | null; workflowCount: number; coverVariant?: 'white' | 'yellow'; previewIcons?: `${string}:${string}`[] };
export type FolderWorkflowPage = { workflows: WorkflowListItem[]; nextCursor: string | null };
export const foldersApi = {
  list: () => api<FolderRecord[]>('/folders', {}, true),
  create: (name: string, coverVariant: 'white' | 'yellow') => api<FolderRecord>('/folders', { method: 'POST', body: JSON.stringify({ name, coverVariant }) }, true),
  rename: (id: string, name: string) => api<FolderRecord>(`/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) }, true),
  remove: (id: string) => api<{ id: string; deleted: true; workflowsDeleted: number }>(`/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }, true),
  move: (workflowIds: string[], folderId: string | null) => api<{ moved: number; folderId: string | null }>('/folders/move', { method: 'POST', body: JSON.stringify({ workflowIds, folderId }) }, true),
  workflows: (folderId: string, before?: string, limit = 30) => api<FolderWorkflowPage>(`/workflows/folder/${encodeURIComponent(folderId)}?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`, {}, true),
};

const clean = (step: WorkflowStepConfig): WorkflowStepConfig => ({
  id: step.id, app: step.app, operation: step.operation, input: step.input, ...(step.connectionId ? { connectionId: step.connectionId } : {}),
});

export type ActivityData = {
  hours: [number, number][];
  apps: { key: string; name: string; icon: string | null; tasks: number }[];
  workflows: { active: number; total: number };
};
export const activityApi = {
  get: (from: Date, to: Date) => api<ActivityData>(`/activity?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`, {}, true),
};

export const workflowsApi = {
  list: (folderId?: string) => api<Workflow[]>(`/workflows${folderId ? `?folderId=${encodeURIComponent(folderId)}` : ''}`, {}, true),
  get: (id: string) => api<Workflow>(`/workflows/${encodeURIComponent(id)}`, {}, true),
  create: (body: WorkflowBody) => api<Workflow>('/workflows', { method: 'POST', body: JSON.stringify({ ...body, trigger: body.trigger ? clean(body.trigger) : null, steps: body.steps.map(clean) }) }, true),
  duplicate: (id: string) => api<Workflow>(`/workflows/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }, true),
  update: (id: string, body: Partial<WorkflowBody>) => api<Workflow>(`/workflows/${id}`, {
    method: 'PATCH', body: JSON.stringify({ ...body, ...(body.trigger ? { trigger: clean(body.trigger) } : {}), ...(body.steps ? { steps: body.steps.map(clean) } : {}) }),
  }, true),
  remove: (id: string) => api<{ id: string; deleted: true }>(`/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' }, true),
  activate: (id: string) => api<Workflow>(`/workflows/${id}/activate`, { method: 'POST' }, true),
  pause: (id: string) => api<Workflow>(`/workflows/${id}/pause`, { method: 'POST' }, true),
  runNow: (id: string) => api<WorkflowRun>(`/workflows/${id}/run`, { method: 'POST' }, true),
  runs: (id: string) => api<WorkflowRun[]>(`/workflows/${id}/runs?limit=10`, {}, true),
  /** Run history across all workflows, newest first. */
  history: (query: HistoryQuery = {}) => {
    const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)])).toString();
    return api<HistoryPage>(`/workflows/history${params ? `?${params}` : ''}`, {}, true);
  },
  run: (id: string, runId: string) => api<WorkflowRun>(`/workflows/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, {}, true),
  replay: (id: string, runId: string) => api<WorkflowRun>(
    `/workflows/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/replay`, { method: 'POST' }, true,
  ),
  reconcileRun: (id: string, runId: string, action: 'mark_failed' | 'retry_step') => api<WorkflowRun>(
    `/workflows/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/reconcile`,
    { method: 'POST', body: JSON.stringify({ action }) },
    true,
  ),
  deleteRun: (id: string, runId: string) => api<{ id: string; deleted: boolean }>(
    `/workflows/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' }, true,
  ),
  runStatus: (id: string, runId: string) => api<WorkflowRun>(
    `/workflows/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/status`, {}, true,
  ),
};
