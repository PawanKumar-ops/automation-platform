import type { Workflow, WorkflowListItem } from './auth-api';

export type WorkflowIcon = `${string}:${string}`;
export type WorkflowSummary = { status: 'live' | 'draft' | 'stopped' | 'error'; meta: string; runs?: string };

function editedAgo(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return 'Edited just now';
  if (minutes < 60) return `Edited ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Edited ${hours} hr ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'Edited yesterday' : `Edited ${days} days ago`;
}

export function workflowSummary(workflow: Pick<Workflow, 'status' | 'lastRunAt' | 'pollIntervalSeconds' | 'updatedAt'>): WorkflowSummary {
  if (workflow.status === 'active') return { status: 'live', meta: workflow.lastRunAt ? editedAgo(workflow.lastRunAt).replace('Edited', 'Ran') : 'Waiting for events', runs: `every ${Math.round(workflow.pollIntervalSeconds / 60)} min` };
  if (workflow.status === 'paused') return { status: 'stopped', meta: `Stopped · ${editedAgo(workflow.updatedAt)}` };
  if (workflow.status === 'error') return { status: 'error', meta: 'Turned off · needs attention' };
  return { status: 'draft', meta: editedAgo(workflow.updatedAt) };
}

const APP_ICONS: Record<string, WorkflowIcon> = {
  webhooks: 'logos:webhooks', slack: 'logos:slack-icon', openai: 'logos:openai-icon', google_drive: 'thesvg-color:google-drive-2026',
  discord: 'logos:discord-icon', notion: 'logos:notion-icon', airtable: 'logos:airtable', github: 'logos:github-icon',
  gmail: 'logos:google-gmail', google_sheets: 'thesvg-color:google-sheets-2026', google_forms: 'thesvg-color:google-forms-2026',
  google_calendar: 'logos:google-calendar', teams: 'logos:microsoft-teams', asana: 'logos:asana-icon', trello: 'logos:trello',
  hubspot: 'logos:hubspot', salesforce: 'logos:salesforce', stripe: 'logos:stripe', shopify: 'logos:shopify',
  dropbox: 'logos:dropbox', jira: 'logos:jira', zoom: 'logos:zoom-icon', whatsapp: 'logos:whatsapp-icon', linear: 'logos:linear-icon',
};

const previews = new WeakMap<object, WorkflowIcon[]>();

/** Matches dashboard icon order: first two distinct apps along the saved flow. */
export function workflowAppIcons(workflow: Pick<Workflow, 'canvas' | 'trigger' | 'steps'> | Pick<WorkflowListItem, 'canvas' | 'trigger' | 'steps'>): WorkflowIcon[] {
  const cached = previews.get(workflow);
  if (cached) return cached;
  const nodes = (workflow.canvas?.nodes ?? []) as { key?: string; parent?: string | null; icon?: WorkflowIcon }[];
  const children = new Map<string, typeof nodes>();
  const queue: typeof nodes = [];
  for (const node of nodes) {
    if (!node.parent) queue.push(node);
    else {
      const siblings = children.get(node.parent);
      if (siblings) siblings.push(node);
      else children.set(node.parent, [node]);
    }
  }
  const icons = new Set<WorkflowIcon>();
  for (let i = 0; i < queue.length && icons.size < 2; i++) {
    const node = queue[i];
    if (node.icon) icons.add(node.icon);
    if (node.key) {
      for (const child of children.get(node.key) ?? []) queue.push(child);
      children.delete(node.key);
    }
  }
  if (!icons.size) {
    const trigger = workflow.trigger && APP_ICONS[workflow.trigger.app];
    if (trigger) icons.add(trigger);
    for (const step of workflow.steps) {
      if (APP_ICONS[step.app]) icons.add(APP_ICONS[step.app]);
      if (icons.size === 2) break;
    }
  }
  const result = [...icons];
  previews.set(workflow, result);
  return result;
}
