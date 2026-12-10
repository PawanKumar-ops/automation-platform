import { useEffect, useState } from 'react';

import { ConnectedAccount, connectionsApi, IntegrationApp, integrationsApi } from '@/auth/auth-api';
import { cached } from '@/auth/request-cache';
import type { StepDraft } from '@/components/automation/step-config-drawer';

/** `error` blocks the step from running (account); `warning` means setup is unfinished. */
export type StepIssue = { level: 'error' | 'warning'; title: string; detail: string };

type StepRef = { key: string; appId: string; role: 'trigger' | 'action' };

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

export function stepIssue(app: IntegrationApp, role: StepRef['role'], draft: StepDraft | undefined, accounts: ConnectedAccount[] | undefined): StepIssue | null {
  if (app.auth.type === 'oauth2') {
    if (!draft?.connectionId) return { level: 'error', title: 'No account chosen', detail: `Choose the ${app.name} account this step should use.` };
    const account = accounts?.find((a) => a.id === draft.connectionId);
    if (accounts && !account) return { level: 'error', title: 'Account not found', detail: `The selected ${app.name} account was removed. Choose another one.` };
    if (account && (account.status === 'REVOKED' || account.status === 'ERROR' || account.status === 'EXPIRED'))
      return { level: 'error', title: 'Account access lost', detail: `Reconnect ${account.accountEmail} to keep this step running.` };
    if (account && !account.authorizedApps.includes(app.key))
      return { level: 'error', title: 'Permission needed', detail: `${account.accountEmail} hasn’t allowed everything ${app.name} needs. Reconnect and allow all permissions.` };
  }
  const operation = (role === 'trigger' ? app.triggers : app.actions).find((o) => o.key === draft?.operation);
  if (!operation) return { level: 'warning', title: 'Setup incomplete', detail: `Choose ${role === 'trigger' ? 'a trigger event' : 'an action'} for this step.` };
  const missing = operation.inputFields.filter((f) => f.required && isBlank(draft?.input[f.key]));
  if (missing.length)
    return { level: 'warning', title: 'Setup incomplete', detail: `Fill in ${missing.map((f) => f.label).join(', ')}.` };
  return null;
}

/** Issues per step key, refreshed when the steps or their drafts change. */
export function useStepIssues(steps: StepRef[], drafts: Record<string, StepDraft>): Record<string, StepIssue> {
  const [catalog, setCatalog] = useState<IntegrationApp[] | null>(null);
  const [accounts, setAccounts] = useState<Record<string, ConnectedAccount[]>>({});
  useEffect(() => {
    integrationsApi.catalog().then(setCatalog).catch(() => undefined);
  }, []);

  const oauthKeys = catalog
    ? [...new Set(steps.map((s) => s.appId))].filter((k) => catalog.find((a) => a.key === k)?.auth.type === 'oauth2').sort().join(',')
    : '';
  // Re-read accounts whenever drafts change (e.g. after connecting one in the drawer).
  const draftsSig = JSON.stringify(Object.values(drafts).map((d) => d.connectionId ?? ''));
  useEffect(() => {
    if (!oauthKeys) return;
    let alive = true;
    for (const key of oauthKeys.split(',')) {
      cached(`accounts:${key}`, () => connectionsApi.list({ app: key }))
        .then((list) => { if (alive) setAccounts((prev) => ({ ...prev, [key]: list })); })
        .catch(() => undefined);
    }
    return () => { alive = false; };
  }, [oauthKeys, draftsSig]);

  const issues: Record<string, StepIssue> = {};
  if (!catalog) return issues;
  for (const step of steps) {
    const app = catalog.find((a) => a.key === step.appId);
    if (!app) continue;
    const issue = stepIssue(app, step.role, drafts[step.key], accounts[app.key]);
    if (issue) issues[step.key] = issue;
  }
  return issues;
}
