import { focusManager, QueryClient } from '@tanstack/react-query';
import { AppState, Platform } from 'react-native';

if (Platform.OS !== 'web') {
  focusManager.setEventListener((setFocused) => {
    const subscription = AppState.addEventListener('change', (state) => setFocused(state === 'active'));
    return () => subscription.remove();
  });
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 60_000, gcTime: 5 * 60_000, retry: 1, refetchOnWindowFocus: true },
    mutations: { retry: 0 },
  },
});

export const queryKeys = {
  folders: (userId?: string) => ['folders', userId] as const,
  workflows: (userId?: string) => ['workflows', userId] as const,
  activity: (userId: string | undefined, from: number, to: number) => ['activity', userId, from, to] as const,
  folderWorkflows: (userId: string | undefined, folderId: string) => ['folder-workflows', userId, folderId] as const,
  workflow: (userId: string | undefined, workflowId: string) => ['workflow', userId, workflowId] as const,
  workflowRun: (userId: string | undefined, workflowId: string, runId: string) => ['workflow-run', userId, workflowId, runId] as const,
  integrationsCatalog: () => ['integrations', 'catalog'] as const,
  historyPrefix: (userId: string | undefined) => ['history', userId] as const,
  history: (userId: string | undefined, filters: object) => ['history', userId, filters] as const,
};
