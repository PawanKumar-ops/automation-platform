import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useWindowDimensions,
  ActivityIndicator, Animated, BackHandler, Easing, Modal, PanResponder, Platform, Pressable, RefreshControl, ScrollView, SectionList,
  Keyboard, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  ApiError, HistoryPage, HistoryQuery, HistoryRun, HistoryStatus, integrationsApi, RunStepRecord, Workflow, WorkflowRun, workflowsApi,
} from '@/auth/auth-api';
import { useAuth } from '@/auth/auth-context';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { queryKeys } from '@/auth/query-client';
import { IconifyIcon } from '@/components/iconify-icon';
import { topApps } from '@/components/dashboard';
import { ConfirmDialog, ContextMenu, MenuItem } from '@/components/folder-screen';
import { Fonts } from '@/constants/theme';

type Icon = `${string}:${string}`;
type DatePreset = 'any' | 'today' | 'yesterday' | '7d' | '30d' | 'custom';
export type DateFilter = { key: DatePreset; from?: string; to?: string };

const INK = '#111111';
const SURFACE = '#F5F5F5';
const MUTED = '#8A8A8A';
// Selection accent: a calm blue so picks read as "chosen" rather than heavy black.
const ACCENT = '#2F6BEA';
const ACCENT_TINT = '#E6EEFD';
const NATIVE = Platform.OS !== 'web';
// Android paints the selection with this color as-is, so keep it a soft tint (same as Workflows).
const SELECTION = Platform.OS === 'android' ? 'rgba(47,107,234,0.26)' : INK;
const PAGE_SIZE = 25;
const POLL_MS = 5000;

const STATUS: Record<'succeeded' | 'failed' | 'running' | 'blocked', { label: string; color: string; bg: string; icon: Icon }> = {
  succeeded: { label: 'Success', color: '#1F8A5B', bg: '#E8F5EE', icon: 'lucide:check' },
  failed: { label: 'Error', color: '#D93D42', bg: '#FDECEC', icon: 'lucide:x' },
  running: { label: 'Running', color: '#B87700', bg: '#FFF4DE', icon: 'lucide:loader' },
  blocked: { label: 'Needs review', color: '#C2410C', bg: '#FFF1E6', icon: 'lucide:shield-alert' },
};
const STEP_STATUS: Record<RunStepRecord['status'], { label: string; color: string; icon: Icon }> = {
  succeeded: { label: 'Success', color: '#1F8A5B', icon: 'lucide:circle-check' },
  failed: { label: 'Error', color: '#D93D42', icon: 'lucide:circle-x' },
  running: { label: 'Running', color: '#B87700', icon: 'lucide:loader' },
  pending: { label: 'Waiting', color: '#A0A0A0', icon: 'lucide:circle-dashed' },
  skipped: { label: 'Skipped', color: '#A0A0A0', icon: 'lucide:circle-slash' },
  blocked: { label: 'Needs review', color: '#C2410C', icon: 'lucide:shield-alert' },
};
// Runs are kept for 30 days, so presets stop there (like Zapier's history ranges).
const DATE_PRESETS: { key: Exclude<DatePreset, 'custom'>; label: string }[] = [
  { key: 'any', label: 'Any time' },
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
];
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
const shortDate = (d: Date) => d.toLocaleDateString([], { month: 'short', day: 'numeric' });

export function dateBounds(filter: DateFilter): { from?: Date; to?: Date } {
  const now = new Date();
  const days = (n: number) => new Date(startOfDay(now).getTime() - n * 86_400_000);
  switch (filter.key) {
    case 'today': return { from: startOfDay(now) };
    case 'yesterday': return { from: days(1), to: new Date(startOfDay(now).getTime() - 1) };
    case '7d': return { from: days(6) };
    case '30d': return { from: days(29) };
    case 'custom': return { from: filter.from ? startOfDay(new Date(filter.from)) : undefined, to: filter.to ? endOfDay(new Date(filter.to)) : undefined };
    default: return {};
  }
}

export function dateLabel(filter: DateFilter) {
  if (filter.key === 'custom' && filter.from) {
    const from = new Date(filter.from);
    const to = filter.to ? new Date(filter.to) : from;
    return from.toDateString() === to.toDateString() ? shortDate(from) : `${shortDate(from)} – ${shortDate(to)}`;
  }
  return filter.key === 'any' ? 'Date' : DATE_PRESETS.find((p) => p.key === filter.key)!.label;
}

const runState = (run: WorkflowRun): 'succeeded' | 'failed' | 'running' | 'blocked' => (run.status === 'queued' || run.status === 'running' ? 'running' : run.status);
export const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fullDate = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

export function dayLabel(iso: string) {
  const date = new Date(iso);
  const today = new Date();
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((start(today) - start(date)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
}

function duration(run: WorkflowRun) {
  if (!run.startedAt || !run.finishedAt) return null;
  const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  if (ms < 1000) return `${Math.max(ms, 1)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

function prettyOperation(operation: string) {
  return operation.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

/** App key -> icon/name from the integrations catalog (loaded once, cached by the API layer). */
function useAppCatalog() {
  const catalog = useQuery({ queryKey: queryKeys.integrationsCatalog(), queryFn: integrationsApi.catalog });
  return useMemo(() => Object.fromEntries((catalog.data ?? []).map((app) => [app.key, { name: app.name, icon: app.icon as Icon }])), [catalog.data]);
}

type Filters = { status?: HistoryStatus; date: DateFilter; workflowIds: string[] };
const NO_FILTERS: Filters = { date: { key: 'any' }, workflowIds: [] };
const filterCount = (f: Filters) => (f.status ? 1 : 0) + (f.date.key !== 'any' ? 1 : 0) + (f.workflowIds.length ? 1 : 0);

export function HistoryScreen() {
  const insets = useSafeAreaInsets();
  const apps = useAppCatalog();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const routeParams = useLocalSearchParams<{ workflowId?: string | string[] }>();
  const routeWorkflowId = Array.isArray(routeParams.workflowId) ? routeParams.workflowId[0] : routeParams.workflowId;
  const [avatarFailed, setAvatarFailed] = useState(false);
  const blurTarget = useRef<View>(null);
  const topPad = Math.max(insets.top, 16);
  const barH = topPad + 54;
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
  const bigFade = scrollY.interpolate({ inputRange: [0, 34], outputRange: [1, 0], extrapolate: 'clamp' });
  const barFade = scrollY.interpolate({ inputRange: [22, 52], outputRange: [0, 1], extrapolate: 'clamp' });
  const barTitleY = scrollY.interpolate({ inputRange: [22, 52], outputRange: [6, 0], extrapolate: 'clamp' });
  const [filters, setFilters] = useState<Filters>(() => routeWorkflowId ? { ...NO_FILTERS, workflowIds: [routeWorkflowId] } : NO_FILTERS);
  const lastRouteWorkflowId = useRef(routeWorkflowId);
  const [search, setSearch] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const searchRef = useRef<TextInput>(null);
  const touchInSearch = useRef(false);
  // Dismissing the keyboard (back button, swipe, Done) also drops the cursor.
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidHide', () => { searchRef.current?.blur(); setSearchFocused(false); });
    return () => sub.remove();
  }, []);
  // Any touch outside the search field drops focus and resets it to its resting look.
  const blurSearch = () => {
    if (touchInSearch.current) { touchInSearch.current = false; return; }
    if (!searchFocused && !searchRef.current?.isFocused()) return;
    searchRef.current?.blur(); Keyboard.dismiss(); setSearchFocused(false);
  };
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    if (lastRouteWorkflowId.current === routeWorkflowId) return;
    lastRouteWorkflowId.current = routeWorkflowId;
    setFilters({ ...NO_FILTERS, workflowIds: routeWorkflowId ? [routeWorkflowId] : [] });
    setSearch('');
  }, [routeWorkflowId]);
  const workflowQuery = useQuery({ queryKey: queryKeys.workflows(user?.id), queryFn: () => workflowsApi.list(), enabled: Boolean(user?.id) });
  const workflows = workflowQuery.data ?? [];
  useFocusEffect(useCallback(() => { void queryClient.refetchQueries({ queryKey: queryKeys.workflows(user?.id), stale: true }); }, [queryClient, user?.id]));
  const [filterOpen, setFilterOpen] = useState(false);
  const [openRun, setOpenRun] = useState<HistoryRun | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [replaying, setReplaying] = useState(false);
  const [toast, setToast] = useState('');
  const [menu, setMenu] = useState<{ items: MenuItem[]; anchor: { top?: number; bottom?: number; right: number } } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<HistoryRun | null>(null);
  const { height: winH, width: winW } = useWindowDimensions();
  const selecting = selected.size > 0;

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selected.size) { setSelected(new Set()); return true; }
      if (router.canGoBack()) router.back(); else router.replace('/activity');
      return true;
    });
    return () => sub.remove();
  }, [selected.size]);

  const workflowIcons = useMemo(() => Object.fromEntries(workflows.map((w) => [w.id, topApps(w) as Icon[]])), [workflows]);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const query = useMemo<HistoryQuery>(() => {
    const { from, to } = dateBounds(filters.date);
    return {
      status: filters.status, search: debounced || undefined, limit: PAGE_SIZE,
      workflowIds: filters.workflowIds.length ? filters.workflowIds.join(',') : undefined,
      from: from?.toISOString(), to: to?.toISOString(),
    };
  }, [filters, debounced]);
  const historyQueryKey = queryKeys.history(user?.id, query);
  type HistoryPages = InfiniteData<HistoryPage, string | undefined>;
  const historyQuery = useInfiniteQuery({
    queryKey: historyQueryKey,
    queryFn: ({ pageParam }) => workflowsApi.history({ ...query, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(user?.id),
    refetchInterval: (current) => current.state.data?.pages.some((historyPage) => historyPage.runs.some((run) => runState(run) === 'running')) ? POLL_MS : false,
    refetchIntervalInBackground: false,
  });
  const page = useMemo<HistoryPage | null>(() => {
    const pages = historyQuery.data?.pages;
    if (!pages?.length) return null;
    const seen = new Set<string>();
    const runs = pages.flatMap((historyPage) => historyPage.runs).filter((run) => {
      if (seen.has(run.id)) return false;
      seen.add(run.id);
      return true;
    });
    return { runs, nextCursor: pages.at(-1)?.nextCursor ?? null };
  }, [historyQuery.data]);
  const loading = !user?.id || historyQuery.isLoading;
  const [refreshing, setRefreshing] = useState(false);
  const loadingMore = historyQuery.isFetchingNextPage;
  const error = historyQuery.error instanceof Error ? historyQuery.error.message : '';
  const refreshHistory = async () => {
    setRefreshing(true);
    try { await historyQuery.refetch(); } finally { setRefreshing(false); }
  };
  const loadMore = () => {
    if (historyQuery.hasNextPage && !historyQuery.isFetchingNextPage) void historyQuery.fetchNextPage().catch(() => undefined);
  };

  const showToast = (message: string) => {
    setToast(message);
    setTimeout(() => setToast(''), 2600);
  };
  const deleteRunMutation = useMutation({
    mutationFn: (run: HistoryRun) => workflowsApi.deleteRun(run.workflowId, run.id),
    onMutate: async (run) => {
      await queryClient.cancelQueries({ queryKey: historyQueryKey });
      const previous = queryClient.getQueryData<HistoryPages>(historyQueryKey);
      queryClient.setQueryData<HistoryPages>(historyQueryKey, (current) => current && ({
        ...current,
        pages: current.pages.map((historyPage) => ({ ...historyPage, runs: historyPage.runs.filter((item) => item.id !== run.id) })),
      }));
      return previous;
    },
    onError: (error, _run, previous) => {
      queryClient.setQueryData(historyQueryKey, previous);
      showToast(error instanceof Error ? error.message : 'Could not delete this run.');
    },
    onSuccess: () => showToast('Run deleted'),
    onSettled: (_data, _error, run) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.historyPrefix(user?.id) });
      queryClient.removeQueries({ queryKey: queryKeys.workflowRun(user?.id, run.workflowId, run.id), exact: true });
    },
  });

  const replay = async (runs: HistoryRun[]) => {
    setReplaying(true);
    const results = await Promise.allSettled(runs.map((run) => workflowsApi.replay(run.workflowId, run.id)));
    setReplaying(false);
    setSelected(new Set());
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    if (failed.length === runs.length) {
      const reason = failed[0]?.reason;
      showToast(reason instanceof ApiError || reason instanceof Error ? reason.message : 'Replay failed.');
    } else {
      showToast(failed.length ? `Replaying ${runs.length - failed.length} of ${runs.length} runs` : runs.length === 1 ? 'Replay started' : `Replaying ${runs.length} runs`);
    }
    for (const run of runs) queryClient.removeQueries({ queryKey: queryKeys.workflowRun(user?.id, run.workflowId, run.id), exact: true });
    void queryClient.invalidateQueries({ queryKey: queryKeys.historyPrefix(user?.id) });
  };

  const reconcile = async (run: HistoryRun, action: 'mark_failed' | 'retry_step') => {
    setReplaying(true);
    try {
      await workflowsApi.reconcileRun(run.workflowId, run.id, action);
      showToast(action === 'retry_step' ? 'Step queued to retry' : 'Run marked failed');
    } catch (caught) {
      showToast(caught instanceof ApiError || caught instanceof Error ? caught.message : 'Could not update run.');
    } finally {
      setReplaying(false);
    }
    queryClient.removeQueries({ queryKey: queryKeys.workflowRun(user?.id, run.workflowId, run.id), exact: true });
    void queryClient.invalidateQueries({ queryKey: queryKeys.historyPrefix(user?.id) });
  };

  const deleteRun = (run: HistoryRun) => deleteRunMutation.mutate(run);
  const openRunMenu = (run: HistoryRun, x: number, y: number, w: number, h: number) => {
    const state = runState(run);
    const deleted = run.workflowName === 'Deleted workflow';
    const right = Math.max(16, winW - (x + w));
    const items: MenuItem[] = [{ label: 'View details', icon: 'lucide:file-text', onPress: () => setOpenRun(run) }];
    if (!deleted && state !== 'running') items.push({ label: 'Replay', icon: 'lucide:rotate-ccw', onPress: () => void replay([run]) });
    if (!deleted) items.push({ label: 'Open workflow', icon: 'lucide:square-pen', onPress: () => router.push({ pathname: '/canvas', params: { workflowId: run.workflowId } }) });
    if (state !== 'running') items.push({ label: 'Delete', icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setConfirmDelete(run) });
    setMenu({ items, anchor: y + h + 230 > winH ? { bottom: winH - y + 6, right } : { top: y + h + 6, right } });
  };

  const sections = useMemo(() => {
    const groups: { title: string; data: HistoryRun[] }[] = [];
    for (const run of page?.runs ?? []) {
      const title = dayLabel(run.createdAt);
      const last = groups[groups.length - 1];
      if (last?.title === title) last.data.push(run); else groups.push({ title, data: [run] });
    }
    return groups;
  }, [page]);

  const selectedRuns = page?.runs.filter((run) => selected.has(run.id)) ?? [];
  const active = filterCount(filters);
  const toggleSelect = (run: HistoryRun) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(run.id)) next.delete(run.id); else next.add(run.id);
    return next;
  });

  const runs = page?.runs ?? [];
  const initials = user?.name?.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || 'U';
  const allSelected = runs.length > 0 && runs.every((run) => selected.has(run.id));
  const title = selecting ? `${selected.size} selected` : 'History';
  const subtitle = selecting ? `of ${runs.length} runs` : `${runs.length}${page?.nextCursor ? '+' : ''} ${runs.length === 1 ? 'run' : 'runs'}`;

  const header = <View>
    <View style={historyStyles.header}>
      <Animated.Text accessibilityRole="header" numberOfLines={1} style={[historyStyles.title, { opacity: bigFade }]}>{title}</Animated.Text>
    </View>

    {/* Sits where the Activity page shows its date row. */}
    <Pressable onPressIn={() => setSearchFocused(true)} onPress={() => searchRef.current?.focus()}
      onTouchStart={() => { touchInSearch.current = true; setSearchFocused(true); }}
      style={[historyStyles.search, searchFocused && historyStyles.searchFocused]}>
      <IconifyIcon color={searchFocused ? INK : '#9A9A9A'} name="lucide:search" size={18} />
      <TextInput ref={searchRef} accessibilityLabel="Search runs by workflow" autoCorrect={false} onBlur={() => setSearchFocused(false)} onChangeText={setSearch}
        onFocus={() => setSearchFocused(true)} placeholder="Search workflows" placeholderTextColor="#9A9A9A" returnKeyType="search"
        cursorColor={INK} selectionColor={SELECTION} style={historyStyles.searchInput} value={search} />
      {search ? <Pressable accessibilityLabel="Clear search" hitSlop={10} onPress={() => setSearch('')} style={historyStyles.searchClear}>
        <IconifyIcon color="#FFFFFF" name="lucide:x" size={11} />
      </Pressable> : null}
    </Pressable>
  </View>;

  return (
    <View onTouchStart={blurSearch} style={historyStyles.screen}>
      <BlurTargetView ref={blurTarget} style={historyStyles.screen}>
      <Animated.SectionList
        ListEmptyComponent={loading ? <HistorySkeleton rows={6} />
          : error ? <EmptyState action="Try again" icon="lucide:cloud-off" onAction={() => { void historyQuery.refetch(); }} text={error} title="Couldn’t load history" />
          : active || debounced ? <EmptyState action="Clear filters" icon="lucide:search-x" onAction={() => { setFilters(NO_FILTERS); setSearch(''); }} text="No runs match. Try a wider date range or another workflow." title="No matching runs" />
          : <EmptyState icon="lucide:history" text="Each time one of your workflows runs, it shows up here with its data and result." title="No runs yet" />}
        ListFooterComponent={loadingMore ? <View style={{ paddingVertical: 20 }}><ActivityIndicator color={INK} /></View> : null}
        ListHeaderComponent={header}
        contentContainerStyle={[historyStyles.content, { paddingTop: Math.max(insets.top, 16), paddingBottom: Math.max(insets.bottom, 16) + 32 }]}
        keyExtractor={(run) => run.id}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        onScroll={onScroll}
        onScrollBeginDrag={blurSearch}
        scrollEventThrottle={16}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.4}
        refreshControl={<RefreshControl onRefresh={() => { void refreshHistory(); }} refreshing={refreshing} tintColor={INK} />}
        renderItem={({ item }) => <RunRow apps={apps} run={item} workflowIcons={workflowIcons[item.workflowId]} onMore={(x, y, w, h) => openRunMenu(item, x, y, w, h)}
          onLongPress={() => toggleSelect(item)} onPress={() => (selecting ? toggleSelect(item) : setOpenRun(item))}
          selected={selected.has(item.id)} selecting={selecting} />}
        renderSectionHeader={({ section }) => <View style={historyStyles.sectionHead}>
          <Text style={historyStyles.sectionTitle}>{section.title}</Text>
          <Text style={historyStyles.sectionCount}>{section.data.length}</Text>
        </View>}
        sections={sections}
        showsVerticalScrollIndicator={false}
        stickySectionHeadersEnabled={false}
      />
      </BlurTargetView>

      {/* Pinned top bar: frosted backdrop + compact title fade in once the large title scrolls away. */}
      <View pointerEvents="box-none" style={[historyStyles.topBar, { height: barH }]}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs>
              <LinearGradient id="topbar-fade" x1="0" x2="0" y1="0" y2="1">
                <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.94} />
                <Stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.8} />
                <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.35} />
              </LinearGradient>
            </Defs>
            <Rect fill="url(#topbar-fade)" height={1} width={1} />
          </Svg>
        </Animated.View>
        <View pointerEvents="box-none" style={[historyStyles.content, historyStyles.header, { marginTop: topPad }]}>
          <Animated.View pointerEvents="none" style={{ opacity: barFade, transform: [{ translateY: barTitleY }] }}>
            <Text numberOfLines={1} style={historyStyles.barTitle}>{title}</Text>
            <Text numberOfLines={1} style={historyStyles.barSub}>{subtitle}</Text>
          </Animated.View>
          {selecting ? <View style={historyStyles.headerActions}>
            <Pressable accessibilityLabel={`Replay ${selected.size} selected`} accessibilityRole="button" onPress={() => { if (!replaying) void replay(selectedRuns); }} style={({ pressed }) => [historyStyles.circle, pressed && historyStyles.pressed]}>
              {replaying ? <ActivityIndicator color={INK} size="small" /> : <IconifyIcon color={INK} name="lucide:rotate-ccw" size={17} />}
            </Pressable>
            <Pressable accessibilityLabel={allSelected ? 'Deselect all' : 'Select all'} accessibilityRole="button" onPress={() => setSelected(allSelected ? new Set() : new Set(runs.map((run) => run.id)))} style={({ pressed }) => [historyStyles.circle, allSelected && historyStyles.circleOn, pressed && historyStyles.pressed]}>
              <IconifyIcon color={INK} name="lucide:check-check" size={18} />
            </Pressable>
            <Pressable accessibilityLabel="Cancel selection" accessibilityRole="button" onPress={() => setSelected(new Set())} style={({ pressed }) => [historyStyles.circle, pressed && historyStyles.pressed]}>
              <IconifyIcon color={INK} name="lucide:x" size={18} />
            </Pressable>
          </View> : <View style={historyStyles.headerActions}>
            <Pressable accessibilityLabel={active ? `Filters, ${active} applied` : 'Filters'} accessibilityRole="button" onPress={() => setFilterOpen(true)} style={({ pressed }) => [historyStyles.circle, active > 0 && historyStyles.circleOn, pressed && historyStyles.pressed]}>
              <IconifyIcon color={INK} name="lucide:list-filter" size={18} />
              {active ? <View pointerEvents="none" style={historyStyles.filterDot} /> : null}
            </Pressable>
            <Pressable accessibilityLabel="Open settings" accessibilityRole="button" onPress={() => router.push('/settings')} style={({ pressed }) => [historyStyles.avatar, pressed && historyStyles.pressed]}>
              {user?.avatarUrl && !avatarFailed
                ? <Image contentFit="cover" onError={() => setAvatarFailed(true)} source={{ uri: user.avatarUrl }} style={historyStyles.avatar} />
                : <View style={historyStyles.avatarFallback}><Text style={historyStyles.avatarText}>{initials}</Text></View>}
            </Pressable>
          </View>}
        </View>
      </View>

      {toast ? <View pointerEvents="none" style={[historyStyles.toast, { bottom: Math.max(insets.bottom, 12) + 8 }]}>
        <Text style={historyStyles.toastText}>{toast}</Text>
      </View> : null}

      {filterOpen ? <FilterSheet apps={apps} onApply={setFilters} onClose={() => setFilterOpen(false)} value={filters} workflows={workflows} /> : null}
      {menu ? <ContextMenu anchor={menu.anchor} items={menu.items} onClose={() => setMenu(null)} /> : null}
      {confirmDelete ? <ConfirmDialog action="Delete" message={`This run of “${confirmDelete.workflowName}” and its data will be removed from history. This can’t be undone.`}
        onClose={() => setConfirmDelete(null)} onConfirm={() => void deleteRun(confirmDelete)} title="Delete run?" /> : null}
      {openRun ? <RunDetailSheet apps={apps} onClose={() => setOpenRun(null)}
        onReconcile={(run, action) => { setOpenRun(null); void reconcile(run, action); }}
        onReplay={(run) => { setOpenRun(null); void replay([run]); }} run={openRun} /> : null}
    </View>
  );
}

/**
 * Execution history for a single workflow, shown as a floating sheet over the canvas.
 * Reuses the History screen's rows, sections, search, details, menu and states.
 */
export function WorkflowHistoryDrawer({ workflowId, workflowName, onClose }: { workflowId?: string; workflowName?: string; onClose: () => void }) {
  const apps = useAppCatalog();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { height: winH, width: winW } = useWindowDimensions();
  const [openRun, setOpenRun] = useState<HistoryRun | null>(null);
  const [menu, setMenu] = useState<{ items: MenuItem[]; anchor: { top?: number; bottom?: number; right: number } } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<HistoryRun | null>(null);
  const [toast, setToast] = useState('');
  const workflowQuery = useQuery({ queryKey: queryKeys.workflows(user?.id), queryFn: () => workflowsApi.list(), enabled: Boolean(user?.id) });
  const icons = useMemo(() => {
    const w = workflowQuery.data?.find((x) => x.id === workflowId);
    return w ? (topApps(w) as Icon[]) : undefined;
  }, [workflowQuery.data, workflowId]);

  const query = useMemo<HistoryQuery>(() => ({ workflowIds: workflowId, limit: PAGE_SIZE }), [workflowId]);
  const historyQueryKey = queryKeys.history(user?.id, query);
  type HistoryDrawerPages = InfiniteData<HistoryPage, string | undefined>;
  const historyQuery = useInfiniteQuery({
    queryKey: historyQueryKey,
    queryFn: ({ pageParam }) => workflowsApi.history({ ...query, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(user?.id && workflowId),
    refetchInterval: (current) => current.state.data?.pages.some((historyPage) => historyPage.runs.some((run) => runState(run) === 'running')) ? POLL_MS : false,
    refetchIntervalInBackground: false,
  });
  const page = useMemo<HistoryPage | null>(() => {
    const pages = historyQuery.data?.pages;
    if (!pages?.length) return null;
    const seen = new Set<string>();
    const runs = pages.flatMap((historyPage) => historyPage.runs).filter((run) => {
      if (seen.has(run.id)) return false;
      seen.add(run.id);
      return true;
    });
    return { runs, nextCursor: pages.at(-1)?.nextCursor ?? null };
  }, [historyQuery.data]);
  const loading = Boolean(workflowId && (!user?.id || historyQuery.isLoading));
  const [refreshing, setRefreshing] = useState(false);
  const loadingMore = historyQuery.isFetchingNextPage;
  const error = historyQuery.error instanceof Error ? historyQuery.error.message : '';
  const refreshHistory = async () => {
    setRefreshing(true);
    try { await historyQuery.refetch(); } finally { setRefreshing(false); }
  };
  const loadMore = () => {
    if (historyQuery.hasNextPage && !historyQuery.isFetchingNextPage) void historyQuery.fetchNextPage().catch(() => undefined);
  };
  const showToast = (message: string) => { setToast(message); setTimeout(() => setToast(''), 2600); };
  const deleteRunMutation = useMutation({
    mutationFn: (run: HistoryRun) => workflowsApi.deleteRun(run.workflowId, run.id),
    onMutate: async (run) => {
      await queryClient.cancelQueries({ queryKey: historyQueryKey });
      const previous = queryClient.getQueryData<HistoryDrawerPages>(historyQueryKey);
      queryClient.setQueryData<HistoryDrawerPages>(historyQueryKey, (current) => current && ({
        ...current,
        pages: current.pages.map((historyPage) => ({ ...historyPage, runs: historyPage.runs.filter((item) => item.id !== run.id) })),
      }));
      return previous;
    },
    onError: (caught, _run, previous) => {
      queryClient.setQueryData(historyQueryKey, previous);
      showToast(caught instanceof Error ? caught.message : 'Could not delete this run.');
    },
    onSuccess: () => showToast('Run deleted'),
    onSettled: (_data, _error, run) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.historyPrefix(user?.id) });
      queryClient.removeQueries({ queryKey: queryKeys.workflowRun(user?.id, run.workflowId, run.id), exact: true });
    },
  });
  const replay = async (run: HistoryRun) => {
    try { await workflowsApi.replay(run.workflowId, run.id); showToast('Replay started'); } catch (caught) {
      showToast(caught instanceof Error ? caught.message : 'Replay failed.');
    }
    queryClient.removeQueries({ queryKey: queryKeys.workflowRun(user?.id, run.workflowId, run.id), exact: true });
    void queryClient.invalidateQueries({ queryKey: queryKeys.historyPrefix(user?.id) });
  };
  const reconcile = async (run: HistoryRun, action: 'mark_failed' | 'retry_step') => {
    try { await workflowsApi.reconcileRun(run.workflowId, run.id, action); showToast(action === 'retry_step' ? 'Step queued to retry' : 'Run marked failed'); } catch (caught) {
      showToast(caught instanceof Error ? caught.message : 'Could not update run.');
    }
    queryClient.removeQueries({ queryKey: queryKeys.workflowRun(user?.id, run.workflowId, run.id), exact: true });
    void queryClient.invalidateQueries({ queryKey: queryKeys.historyPrefix(user?.id) });
  };
  const deleteRun = (run: HistoryRun) => deleteRunMutation.mutate(run);
  const openRunMenu = (run: HistoryRun, x: number, y: number, w: number, h: number) => {
    const state = runState(run);
    const right = Math.max(16, winW - (x + w));
    const items: MenuItem[] = [{ label: 'View details', icon: 'lucide:file-text', onPress: () => setOpenRun(run) }];
    if (state !== 'running') items.push({ label: 'Replay', icon: 'lucide:rotate-ccw', onPress: () => void replay(run) });
    if (state !== 'running') items.push({ label: 'Delete', icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setConfirmDelete(run) });
    setMenu({ items, anchor: y + h + 200 > winH ? { bottom: winH - y + 6, right } : { top: y + h + 6, right } });
  };

  const sections = useMemo(() => {
    const groups: { title: string; data: HistoryRun[] }[] = [];
    for (const run of page?.runs ?? []) {
      const title = dayLabel(run.createdAt);
      const last = groups[groups.length - 1];
      if (last?.title === title) last.data.push(run); else groups.push({ title, data: [run] });
    }
    return groups;
  }, [page]);

  return <Sheet onClose={onClose} style={drawerStyles.frame}>
    {() => <View style={{ flex: 1 }}>
      <SheetHeader title="History" />
      <SectionList
        ListEmptyComponent={!workflowId ? <EmptyState icon="lucide:history" text="Save this workflow to start recording its runs here." title="No runs yet" />
          : loading ? <HistorySkeleton firstMarginTop={8} />
          : error ? <EmptyState action="Try again" icon="lucide:cloud-off" onAction={() => { void historyQuery.refetch(); }} text={error} title="Couldn’t load history" />
          : <EmptyState icon="lucide:history" text="Each time this workflow runs, it shows up here with its data and result." title="No runs yet" />}
        ListFooterComponent={loadingMore ? <View style={{ paddingVertical: 20 }}><ActivityIndicator color={INK} /></View> : null}
        contentContainerStyle={{ paddingTop: 4, paddingBottom: 12 }}
        keyExtractor={(run) => run.id}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.4}
        refreshControl={workflowId ? <RefreshControl onRefresh={() => { void refreshHistory(); }} refreshing={refreshing} tintColor={INK} /> : undefined}
        renderItem={({ item }) => <RunRow apps={apps} run={item} workflowIcons={icons} onMore={(x, y, w, h) => openRunMenu(item, x, y, w, h)}
          onLongPress={() => setOpenRun(item)} onPress={() => setOpenRun(item)} selected={false} selecting={false} />}
        renderSectionHeader={({ section }) => <View style={[historyStyles.sectionHead, drawerStyles.sectionHead, section === sections[0] && { marginTop: 8 }]}>
          <Text style={historyStyles.sectionTitle}>{section.title}</Text>
          <Text style={historyStyles.sectionCount}>{section.data.length}</Text>
        </View>}
        sections={sections}
        showsVerticalScrollIndicator={false}
        stickySectionHeadersEnabled={false}
        style={drawerStyles.list}
      />
      {toast ? <View pointerEvents="none" style={[historyStyles.toast, { bottom: 8 }]}><Text style={historyStyles.toastText}>{toast}</Text></View> : null}
      {menu ? <ContextMenu anchor={menu.anchor} items={menu.items} onClose={() => setMenu(null)} /> : null}
      {confirmDelete ? <ConfirmDialog action="Delete" message={`This run of “${confirmDelete.workflowName}” and its data will be removed from history. This can’t be undone.`}
        onClose={() => setConfirmDelete(null)} onConfirm={() => void deleteRun(confirmDelete)} title="Delete run?" /> : null}
      {openRun ? <RunDetailSheet apps={apps} onClose={() => setOpenRun(null)}
        onReconcile={(run, action) => { setOpenRun(null); void reconcile(run, action); }}
        onReplay={(run) => { setOpenRun(null); void replay(run); }} run={openRun} /> : null}
    </View>}
  </Sheet>;
}

// Same frame as the step configuration drawer: 8px inset, 32px corners, 16px sides.
const drawerStyles = StyleSheet.create({
  frame: { borderRadius: 32, height: '78%', left: 8, maxHeight: undefined, paddingBottom: 14, paddingHorizontal: 16, right: 8, overflow: 'hidden' },
  sectionHead: { marginTop: 20, marginBottom: 8 },
  list: { flex: 1, marginHorizontal: -16, paddingHorizontal: 16 },
});

function StatusBadge({ run }: { run: WorkflowRun }) {
  const state = STATUS[runState(run)];
  return <View style={[historyStyles.badge, { backgroundColor: state.bg }]}>
    {runState(run) === 'running' ? <ActivityIndicator color={state.color} size={10} /> : <IconifyIcon color={state.color} name={state.icon} size={11} />}
    <Text style={[historyStyles.badgeText, { color: state.color }]}>{state.label}</Text>
  </View>;
}

/** Two-app stack, same as the folder page zap cards. */
function IconStack({ icons, size = 38, status }: { icons: Icon[]; size?: number; status?: 'succeeded' | 'failed' }) {
  const badge = 16;
  return <View style={historyStyles.iconStack}>
    {icons.slice(0, 2).map((icon, i) => <View key={`${icon}-${i}`} style={[historyStyles.appIcon, { borderRadius: size / 2, height: size, width: size }, i > 0 && { marginLeft: -9 }]}>
      <IconifyIcon color={icon === 'lucide:zap' ? MUTED : undefined} name={icon} size={Math.round(size * 0.5)} />
    </View>)}
    {/* One badge for the whole stack, tucked into its bottom-right like Linked apps. */}
    {status ? <View accessibilityLabel={status === 'succeeded' ? 'Succeeded' : 'Failed'} style={[historyStyles.stackBadge, { backgroundColor: status === 'succeeded' ? '#1F8A5B' : '#D93D42', borderRadius: badge / 2, height: badge, width: badge }]}>
      <IconifyIcon color="#FFFFFF" name={status === 'succeeded' ? 'lucide:check' : 'lucide:x'} size={10} />
    </View> : null}
  </View>;
}

/** Placeholder rows shaped like run cards, gently pulsing while history loads. */
export function HistorySkeleton({ rows = 5, firstMarginTop = 24 }: { rows?: number; firstMarginTop?: number }) {
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1, duration: 850, easing: Easing.inOut(Easing.quad), useNativeDriver: NATIVE }),
      Animated.timing(pulse, { toValue: 0, duration: 850, easing: Easing.inOut(Easing.quad), useNativeDriver: NATIVE }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [pulse]);
  const opacity = pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 0.55] });
  return <Animated.View accessibilityLabel="Loading history" accessibilityRole="progressbar" style={{ opacity }}>
    <View style={[historyStyles.sectionHead, { marginTop: firstMarginTop }]}>
      <View style={[historyStyles.skBar, { width: 64, height: 12 }]} />
      <View style={[historyStyles.skBar, { width: 22, height: 16, borderRadius: 6 }]} />
    </View>
    {Array.from({ length: rows }, (_, i) => <View key={i} style={historyStyles.card}>
      <View style={historyStyles.iconStack}>
        <View style={historyStyles.skCircle} /><View style={[historyStyles.skCircle, { marginLeft: -9 }]} />
      </View>
      <View style={[historyStyles.cardCopy, { gap: 8 }]}>
        <View style={[historyStyles.skBar, { width: `${[62, 48, 70, 55, 66][i % 5]}%` as `${number}%`, height: 13 }]} />
        <View style={[historyStyles.skBar, { width: `${[34, 40, 28, 38, 30][i % 5]}%` as `${number}%`, height: 10 }]} />
      </View>
    </View>)}
  </Animated.View>;
}

function RunRow({ run, apps, workflowIcons, onMore, onPress, onLongPress, selected, selecting }: {
  run: HistoryRun; workflowIcons?: Icon[]; onMore: (x: number, y: number, w: number, h: number) => void; apps: Record<string, { icon: Icon; name: string }>; onPress: () => void; onLongPress: () => void; selected: boolean; selecting: boolean;
}) {
  const state = runState(run);
  const tone = STATUS[state];
  // Apps the run touched, in step order (trigger first), without repeats.
  const keys = [...new Set(run.steps.map((step) => step.app).filter(Boolean))];
  const stepIcons = keys.map((key) => apps[key]?.icon).filter(Boolean) as Icon[];
  // Same two icons Home shows for this workflow, so the run is recognisable at a glance.
  const icons = workflowIcons ?? stepIcons;
  const more = useRef<View>(null);
  const names = keys.map((key) => apps[key]?.name ?? prettyOperation(key));
  return <Pressable accessibilityHint={selecting ? undefined : 'Opens run details. Long press to select.'} accessibilityLabel={`${run.workflowName}, ${tone.label}${names.length ? `, ${names.join(', ')}` : ''}`}
    accessibilityRole={selecting ? 'checkbox' : 'button'} accessibilityState={selecting ? { checked: selected } : undefined}
    delayLongPress={320} onLongPress={onLongPress} onPress={onPress}
    style={({ pressed }) => [historyStyles.card, selected && historyStyles.cardOn, pressed && !selected && historyStyles.cardPressed]}>
    <IconStack icons={icons.length ? icons : ['lucide:zap']} status={state === 'succeeded' || state === 'failed' ? state : undefined} />
    <View style={historyStyles.cardCopy}>
      <Text numberOfLines={1} style={historyStyles.cardName}>{run.workflowName}</Text>
      <View style={historyStyles.cardMetaRow}>
        {state === 'running' ? <View style={historyStyles.runDot} /> : <View style={[historyStyles.statusDot, { backgroundColor: tone.color }]} />}
        <Text style={[historyStyles.cardStatus, { color: tone.color }]}>{state === 'running' ? 'Running' : tone.label}</Text>
        <Text numberOfLines={1} style={historyStyles.cardMeta}> · {time(run.createdAt)}</Text>
      </View>
      {run.error ? <Text numberOfLines={1} style={historyStyles.cardError}>{run.error}</Text> : null}
    </View>
    {selecting ? <View style={[historyStyles.check, selected && historyStyles.checkOn]}>{selected ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={14} /> : null}</View>
      : <Pressable accessibilityLabel={`More actions for ${run.workflowName}`} hitSlop={8} onPress={() => more.current?.measureInWindow(onMore)} ref={more}
        style={({ pressed }) => [historyStyles.more, pressed && historyStyles.morePressed]}>
        <IconifyIcon color="#6E6E73" name="lucide:ellipsis-vertical" size={17} />
      </Pressable>}
  </Pressable>;
}

export function EmptyState({ icon, title, text, action, onAction }: { icon: Icon; title: string; text: string; action?: string; onAction?: () => void }) {
  return <View style={historyStyles.state}>
    <View style={historyStyles.stateIcon}><IconifyIcon color={INK} name={icon} size={22} /></View>
    <Text style={historyStyles.stateTitle}>{title}</Text>
    <Text style={historyStyles.stateText}>{text}</Text>
    {action ? <Pressable accessibilityRole="button" onPress={onAction} style={({ pressed }) => [historyStyles.stateBtn, pressed && historyStyles.pressed]}>
      <Text style={historyStyles.stateBtnText}>{action}</Text>
    </Pressable> : null}
  </View>;
}

/** Floating card sheet, same shape as the canvas drawers. */
/** Floating card sheet, same shape as the canvas drawers. Drag the top edge down to dismiss. */
export function Sheet({ onClose, children, tall = false, height, onBack, style }: {
  onClose: () => void; children: (close: () => void) => React.ReactNode; tall?: boolean; height?: number; style?: object;
  /** Return true when the back press was handled inside the sheet (e.g. leaving a sub-page). */
  onBack?: () => boolean;
}) {
  const insets = useSafeAreaInsets();
  const anim = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(anim, { toValue: 1, damping: 22, stiffness: 220, mass: 0.9, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = useCallback(() => {
    Animated.timing(anim, { toValue: 0, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(onClose);
  }, [anim, onClose]);
  const backRef = useRef(onBack);
  backRef.current = onBack;
  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, g) => g.dy > 4,
    onPanResponderMove: (_, g) => drag.setValue(Math.max(0, g.dy)),
    onPanResponderRelease: (_, g) => {
      if (g.dy > 110 || g.vy > 0.8) {
        Animated.timing(drag, { toValue: 800, duration: 200, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start(onClose);
      } else {
        Animated.spring(drag, { toValue: 0, damping: 20, stiffness: 300, useNativeDriver: NATIVE }).start();
      }
    },
  }), [drag, onClose]);
  const dragY = drag.interpolate({ inputRange: [0, 800], outputRange: [0, 800], extrapolateLeft: 'clamp' });
  return <Modal animationType="none" onRequestClose={() => { if (!backRef.current?.()) close(); }} statusBarTranslucent transparent visible>
    <Animated.View style={[historyStyles.scrim, { opacity: Animated.multiply(anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.42] }), drag.interpolate({ inputRange: [0, 400], outputRange: [1, 0.2], extrapolate: 'clamp' })) }]}>
      <Pressable accessibilityLabel="Close" onPress={close} style={{ flex: 1 }} />
    </Animated.View>
    <Animated.View style={[historyStyles.sheet, tall && historyStyles.sheetTall, height ? { height } : null, style, { bottom: Math.max(insets.bottom, 8), transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [700, 0] }) }, { translateY: dragY }] }]}>
      <View {...pan.panHandlers} accessibilityHint="Drag down to close" style={historyStyles.grabberZone}><View style={historyStyles.grabber} /></View>
      {children(close)}
    </Animated.View>
  </Modal>;
}

export function SheetHeader({ title, action, onAction, onBack }: { title: string; action?: string; onAction?: () => void; onBack?: () => void }) {
  return <View style={historyStyles.sheetHead}>
    {onBack ? <Pressable accessibilityLabel="Back" hitSlop={8} onPress={onBack} style={historyStyles.sheetBack}>
      <IconifyIcon color={INK} name="lucide:chevron-left" size={20} />
    </Pressable> : null}
    <Text numberOfLines={1} style={historyStyles.sheetTitle}>{title}</Text>
    {action ? <Pressable accessibilityRole="button" hitSlop={8} onPress={onAction}><Text style={historyStyles.sheetAction}>{action}</Text></Pressable> : null}
  </View>;
}

function Check({ on, round = false }: { on: boolean; round?: boolean }) {
  if (round) return <View style={[historyStyles.radio, on && historyStyles.radioOn]}>{on ? <View style={historyStyles.radioDot} /> : null}</View>;
  return <View style={[historyStyles.checkbox, on && historyStyles.checkboxOn]}>{on ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={13} /> : null}</View>;
}

/** Plain list row: label (and optional hint) left, control right, hairline between rows. */
export function ListRow({ label, hint, dot, icon, selected, onPress, round = false, last = false }: {
  label: string; hint?: string; dot?: string; icon?: Icon; selected: boolean; onPress: () => void; round?: boolean; last?: boolean;
}) {
  return <Pressable accessibilityRole={round ? 'radio' : 'checkbox'} accessibilityState={round ? { selected } : { checked: selected }} onPress={onPress}
    style={({ pressed }) => [historyStyles.listRow, !last && historyStyles.listRowBorder, pressed && { opacity: 0.55 }]}>
    {dot ? <View style={[historyStyles.listDot, { backgroundColor: dot }]} /> : null}
    {icon ? <View style={historyStyles.listIcon}><IconifyIcon name={icon} size={18} /></View> : null}
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={[historyStyles.listText, selected && historyStyles.listTextOn]}>{label}</Text>
      {hint ? <Text numberOfLines={1} style={historyStyles.listHint}>{hint}</Text> : null}
    </View>
    <Check on={selected} round={round} />
  </Pressable>;
}

export function FilterSection({ title, action, onAction, children, last = false }: { title: string; action?: ReactNode; onAction?: () => void; children?: ReactNode; last?: boolean }) {
  const body = <>
    <View style={historyStyles.fSectionHead}>
      <Text accessibilityRole="header" style={historyStyles.fSectionTitle}>{title}</Text>
      {action}
    </View>
    {children}
  </>;
  // Sections that open a page are tappable anywhere, not just on the "View all" link.
  return onAction
    ? <Pressable accessibilityRole="button" onPress={onAction} style={({ pressed }) => [historyStyles.fSection, last && { borderBottomWidth: 0 }, pressed && { opacity: 0.6 }]}>{body}</Pressable>
    : <View style={[historyStyles.fSection, last && { borderBottomWidth: 0 }]}>{body}</View>;
}

const WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const STATUS_OPTIONS: { key?: HistoryStatus; label: string; dot?: string }[] = [
  { label: 'All runs' },
  { key: 'succeeded', label: 'Successful', dot: '#1F8A5B' },
  { key: 'failed', label: 'Failed', dot: '#D93D42' },
  { key: 'blocked', label: 'Needs review', dot: '#C2410C' },
];

type FilterPage = 'main' | 'workflows' | 'calendar' | 'folders';

/** One drawer for every filter. Edits stay in a draft until "Show results". */
function FilterSheet({ value, workflows, apps, onApply, onClose }: { value: Filters; workflows: Workflow[]; apps: Record<string, { icon: Icon }>; onApply: (f: Filters) => void; onClose: () => void }) {
  const [draft, setDraft] = useState<Filters>(value);
  const [pageKey, setPageKey] = useState<FilterPage>('main');
  const slide = useRef(new Animated.Value(1)).current;
  const dir = useRef(1);
  // Sub-page stays mounted (hidden) until the slide back finishes, so unmounting never competes with the animation.
  const [sub, setSub] = useState<FilterPage | null>(null);
  const go = (next: FilterPage) => {
    dir.current = next === 'main' ? -1 : 1;
    slide.stopAnimation();
    slide.setValue(0);
    if (next !== 'main') setSub(next);
    setPageKey(next);
    Animated.timing(slide, { toValue: 1, duration: next === 'main' ? 160 : 200, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE })
      .start(({ finished }) => { if (finished && next === 'main') setTimeout(() => setSub((cur) => (cur && pageRef.current === 'main' ? null : cur)), 60); });
  };
  const pageRef = useRef(pageKey);
  pageRef.current = pageKey;
  const pageStyle = { flex: 1, opacity: slide.interpolate({ inputRange: [0, 1], outputRange: [0.4, 1] }), transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [18 * dir.current, 0] }) }] };
  const count = filterCount(draft);
  const picked = draft.workflowIds.map((id) => workflows.find((w) => w.id === id)).filter(Boolean) as Workflow[];
  const hasDate = draft.date.key !== 'any';

  // The main page stays mounted while a sub-page is open, so coming back is instant (no rebuild).
  const onMain = pageKey === 'main';
  // Compact fixed height: fits the calendar exactly and never jumps between pages.
  const { height: screenH } = useWindowDimensions();
  const sheetHeight = Math.min(590, Math.round(screenH * 0.8));
  return <Sheet height={sheetHeight} onBack={() => { if (onMain) return false; go('main'); return true; }} onClose={onClose}>{(close) => <>
    <Animated.View style={[onMain ? pageStyle : null, { flex: 1 }, !onMain && historyStyles.hidden]}>
      <SheetHeader action={count ? 'Reset' : undefined} onAction={() => setDraft(NO_FILTERS)} title="Filters" />
      <ScrollView contentContainerStyle={{ paddingBottom: 8 }} showsVerticalScrollIndicator={false} style={{ flex: 1 }}>
        <FilterSection title="Date">
          <Pressable accessibilityHint="Opens a calendar to pick a date range" accessibilityRole="button" onPress={() => go('calendar')}
            style={({ pressed }) => [historyStyles.dateField, hasDate && historyStyles.dateFieldOn, pressed && historyStyles.pressed]}>
            <Text numberOfLines={1} style={[historyStyles.dateFieldText, !hasDate && { color: '#9A9A9A' }]}>{hasDate ? dateLabel(draft.date) : 'Any time'}</Text>
            {hasDate ? <Pressable accessibilityLabel="Clear date" hitSlop={10} onPress={() => setDraft({ ...draft, date: { key: 'any' } })} style={historyStyles.searchClear}>
              <IconifyIcon color="#FFFFFF" name="lucide:x" size={11} />
            </Pressable> : null}
            <IconifyIcon color={hasDate ? ACCENT : '#7A7A7A'} name="lucide:calendar" size={18} />
          </Pressable>
        </FilterSection>

        <FilterSection title="Status">
          {STATUS_OPTIONS.map((o, i) => <ListRow dot={o.dot} key={o.label} label={o.label} last={i === STATUS_OPTIONS.length - 1}
            onPress={() => setDraft({ ...draft, status: o.key })} round selected={draft.status === o.key} />)}
        </FilterSection>

        <FilterSection action={<View style={historyStyles.fLink}><Text style={historyStyles.fLinkText}>View all</Text><IconifyIcon color={INK} name="lucide:chevron-right" size={16} /></View>}
          onAction={() => go('workflows')} title="Workflows">
          {picked.length ? <ScrollView contentContainerStyle={historyStyles.tagRow} horizontal showsHorizontalScrollIndicator={false} style={historyStyles.tagScroll}>
            {picked.map((w) => <Pressable accessibilityLabel={`Remove ${w.name}`} key={w.id} onPress={() => setDraft({ ...draft, workflowIds: draft.workflowIds.filter((x) => x !== w.id) })}
              style={({ pressed }) => [historyStyles.tag, pressed && historyStyles.pressed]}>
              <IconifyIcon name={(w.trigger && apps[w.trigger.app]?.icon) || 'lucide:workflow'} size={14} />
              <Text numberOfLines={1} style={historyStyles.tagText}>{w.name}</Text>
              <IconifyIcon color="#8A8A8A" name="lucide:x" size={13} />
            </Pressable>)}
          </ScrollView> : <Text style={historyStyles.fHint}>All workflows</Text>}
        </FilterSection>

        <FilterSection action={<View style={historyStyles.fLink}><View style={historyStyles.soonPill}><Text style={historyStyles.soonText}>Soon</Text></View><IconifyIcon color={MUTED} name="lucide:chevron-right" size={16} /></View>}
          last onAction={() => go('folders')} title="Folders">
          <Text style={historyStyles.fHint}>All folders</Text>
        </FilterSection>
      </ScrollView>
      <SheetFooter onPrimary={() => { onApply(draft); close(); }} primary={count ? `Show results · ${count} ${count === 1 ? 'filter' : 'filters'}` : 'Show results'} />
    </Animated.View>

    {sub ? <Animated.View style={[onMain ? null : pageStyle, { flex: 1 }, onMain && historyStyles.hidden]}>
    {sub === 'calendar' ? <CalendarRange onBack={() => go('main')} onDone={(date) => { setDraft({ ...draft, date }); go('main'); }} value={draft.date} /> : null}
    {sub === 'workflows' ? <WorkflowPicker apps={apps} onBack={() => go('main')} onDone={(ids) => { setDraft({ ...draft, workflowIds: ids }); go('main'); }} value={draft.workflowIds} workflows={workflows} /> : null}
    {sub === 'folders' ? <FoldersPage onBack={() => go('main')} /> : null}
    </Animated.View> : null}
  </>}</Sheet>;
}

export function SheetFooter({ primary, onPrimary, disabled }: { primary: string; onPrimary: () => void; disabled?: boolean }) {
  return <View style={historyStyles.sheetFooter}>
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPrimary} style={({ pressed }) => [historyStyles.primaryBtn, disabled && { opacity: 0.4 }, pressed && historyStyles.pressed]}>
      <Text style={historyStyles.primaryText}>{primary}</Text>
    </Pressable>
  </View>;
}

const sameDay = (a: Date, b: Date) => a.getTime() === b.getTime();

/** Light range calendar: month pill with arrows, round endpoints and a tinted band between them. */
export function CalendarRange({ value, onDone, onBack }: { value: DateFilter; onDone: (value: DateFilter) => void; onBack: () => void }) {
  const initial = dateBounds(value);
  const today = startOfDay(new Date());
  const [from, setFrom] = useState<Date | null>(initial.from ? startOfDay(initial.from) : null);
  const [to, setTo] = useState<Date | null>(initial.to ? startOfDay(initial.to) : initial.from ? today : null);
  const [preset, setPreset] = useState<DatePreset>(value.key);
  const [month, setMonth] = useState(() => { const d = to ?? today; return new Date(d.getFullYear(), d.getMonth(), 1); });

  const pick = (day: Date) => {
    setPreset('custom');
    if (!from || to) { setFrom(day); setTo(null); return; }
    if (day < from) { setTo(from); setFrom(day); } else setTo(day);
  };
  const applyPreset = (key: Exclude<DatePreset, 'custom' | 'any'>) => {
    const { from: f, to: t } = dateBounds({ key });
    setPreset(key);
    setFrom(f ? startOfDay(f) : null);
    setTo(t ? startOfDay(t) : today);
    setMonth(new Date(today.getFullYear(), today.getMonth(), 1));
  };
  const cells = useMemo(() => {
    const lead = (month.getDay() + 6) % 7;
    const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const out: { date: Date; inMonth: boolean }[] = [];
    for (let i = lead; i > 0; i -= 1) out.push({ date: new Date(month.getFullYear(), month.getMonth(), 1 - i), inMonth: false });
    for (let d = 1; d <= days; d += 1) out.push({ date: new Date(month.getFullYear(), month.getMonth(), d), inMonth: true });
    while (out.length % 7) out.push({ date: new Date(month.getFullYear(), month.getMonth() + 1, out.length - lead - days + 1), inMonth: false });
    return out;
  }, [month]);
  const atCurrentMonth = month.getFullYear() === today.getFullYear() && month.getMonth() === today.getMonth();
  const end = to ?? from;
  const done = () => {
    if (!from) return;
    if (preset !== 'custom' && preset !== 'any') onDone({ key: preset });
    else onDone({ key: 'custom', from: from.toISOString(), to: (to ?? from).toISOString() });
  };

  return <>
    <View style={historyStyles.calHeader}>
      <Pressable accessibilityLabel="Back to filters" hitSlop={6} onPress={onBack} style={({ pressed }) => [historyStyles.calRound, pressed && historyStyles.pressed]}>
        <IconifyIcon color={INK} name="lucide:chevron-left" size={18} />
      </Pressable>
      <Text style={historyStyles.calTitle}>Date range</Text>
      {from ? <Pressable accessibilityLabel="Clear dates" hitSlop={6} onPress={() => { setFrom(null); setTo(null); setPreset('any'); }} style={({ pressed }) => [historyStyles.calRound, pressed && historyStyles.pressed]}>
        <IconifyIcon color={INK} name="lucide:x" size={16} />
      </Pressable> : <View style={{ width: 36 }} />}
    </View>

    <ScrollView contentContainerStyle={historyStyles.presetRow} horizontal showsHorizontalScrollIndicator={false} style={historyStyles.presetScroll}>
      {DATE_PRESETS.filter((p) => p.key !== 'any').map((p) => <Pressable accessibilityRole="button" accessibilityState={{ selected: preset === p.key }} key={p.key}
        onPress={() => applyPreset(p.key as Exclude<DatePreset, 'custom' | 'any'>)} style={({ pressed }) => [historyStyles.preset, preset === p.key && historyStyles.presetOn, pressed && historyStyles.pressed]}>
        <Text style={[historyStyles.presetText, preset === p.key && historyStyles.presetTextOn]}>{p.label}</Text>
      </Pressable>)}
    </ScrollView>

    <View style={historyStyles.calMonthBar}>
      <Pressable accessibilityLabel="Previous month" hitSlop={10} onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} style={historyStyles.calNav}>
        <IconifyIcon color={INK} name="lucide:arrow-left" size={18} />
      </Pressable>
      <Text style={historyStyles.calMonth}>{month.toLocaleDateString([], { month: 'long', year: 'numeric' })}</Text>
      <Pressable accessibilityLabel="Next month" disabled={atCurrentMonth} hitSlop={10} onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
        style={[historyStyles.calNav, atCurrentMonth && { opacity: 0.25 }]}>
        <IconifyIcon color={INK} name="lucide:arrow-right" size={18} />
      </Pressable>
    </View>

    <View style={historyStyles.calGrid}>
      {WEEK.map((d) => <Text key={d} style={historyStyles.calWeekday}>{d}</Text>)}
      {cells.map(({ date: day, inMonth }) => {
        if (!inMonth) return <View key={day.toISOString()} style={historyStyles.calCell} />;
        const future = day > today;
        const isStart = !!from && sameDay(day, from);
        const isEnd = !!end && sameDay(day, end);
        const picked = isStart || isEnd;
        const ranged = !!from && !!to && !sameDay(from, to);
        const between = ranged && day > from! && day < to!;
        const isToday = sameDay(day, today);
        return <View key={day.toISOString()} style={historyStyles.calCell}>
          {between ? <View style={historyStyles.calBand} /> : null}
          {ranged && isStart ? <View style={[historyStyles.calBand, historyStyles.calBandStart]} /> : null}
          {ranged && isEnd ? <View style={[historyStyles.calBand, historyStyles.calBandEnd]} /> : null}
          <Pressable accessibilityLabel={day.toDateString()} accessibilityState={{ selected: picked, disabled: future }} disabled={future} onPress={() => pick(day)}
            style={({ pressed }) => [historyStyles.calDay, isToday && !picked && historyStyles.calDayToday, picked && historyStyles.calDayOn, pressed && !picked && { backgroundColor: '#F1F1F3' }]}>
            <Text style={[historyStyles.calDayText, future && { color: '#D0D0D4' }, between && { color: '#1E4FC2' }, picked && historyStyles.calDayTextOn]}>{day.getDate()}</Text>
          </Pressable>
        </View>;
      })}
    </View>
    <Text style={historyStyles.calNote}>{from ? (to && !sameDay(from, to) ? `${shortDate(from)} – ${shortDate(to)}` : `${shortDate(from)} · tap an end day`) : 'Tap a start day, then an end day'}</Text>
    <View style={{ flex: 1 }} />
    <SheetFooter disabled={!from} onPrimary={done} primary="Apply dates" />
  </>;
}

const WORKFLOW_STATE: Record<Workflow['status'], string> = { active: 'On', error: 'Needs attention', paused: 'Paused', draft: 'Draft' };

function WorkflowPicker({ workflows, apps, value, onDone, onBack }: {
  workflows: Workflow[]; apps: Record<string, { icon: Icon }>; value: string[]; onDone: (ids: string[]) => void; onBack: () => void;
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set(value));
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle ? workflows.filter((w) => w.name.toLowerCase().includes(needle)) : workflows;
  const allShown = shown.length > 0 && shown.every((w) => picked.has(w.id));
  const toggle = (id: string) => setPicked((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const toggleAll = () => setPicked((prev) => {
    const next = new Set(prev);
    shown.forEach((w) => (allShown ? next.delete(w.id) : next.add(w.id)));
    return next;
  });

  return <>
    <SheetHeader action={picked.size ? 'Clear' : undefined} onAction={() => setPicked(new Set())} onBack={onBack} title="Workflows" />
    <View style={historyStyles.sheetSearch}>
      <IconifyIcon color="#9A9A9A" name="lucide:search" size={16} />
      <TextInput autoCorrect={false} onChangeText={setQuery} placeholder="Search workflows" placeholderTextColor="#9A9A9A" selectionColor={ACCENT} style={historyStyles.searchInput} value={query} />
    </View>
    {shown.length ? <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: allShown }} onPress={toggleAll} style={historyStyles.selectAllRow}>
      <Text style={historyStyles.selectAllText}>{picked.size ? `${picked.size} selected` : `${shown.length} ${shown.length === 1 ? 'workflow' : 'workflows'}`}</Text>
      <Text style={historyStyles.selectAllLink}>{allShown ? 'Deselect all' : 'Select all'}</Text>
    </Pressable> : null}
    <ScrollView contentContainerStyle={{ paddingBottom: 4 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} style={{ flex: 1 }}>
      {shown.map((w, i) => <ListRow hint={WORKFLOW_STATE[w.status]} icon={(w.trigger && apps[w.trigger.app]?.icon) || 'lucide:workflow'} key={w.id}
        label={w.name} last={i === shown.length - 1} onPress={() => toggle(w.id)} selected={picked.has(w.id)} />)}
      {!shown.length ? <Text style={[historyStyles.stateText, { marginTop: 24 }]}>{workflows.length ? `No workflows match “${query.trim()}”.` : 'You have no workflows yet.'}</Text> : null}
    </ScrollView>
    <SheetFooter onPrimary={() => onDone([...picked])} primary={picked.size ? `Select ${picked.size} ${picked.size === 1 ? 'workflow' : 'workflows'}` : 'All workflows'} />
  </>;
}

/** Folder filter UI; folders are not stored yet, so it explains the feature and stays inert. */
function FoldersPage({ onBack }: { onBack: () => void }) {
  return <>
    <SheetHeader onBack={onBack} title="Folders" />
    <View style={[historyStyles.folderEmpty, { flex: 1, justifyContent: 'center' }]}>
      <View style={historyStyles.folderArt}>
        <View style={[historyStyles.folderTile, { transform: [{ rotate: '-8deg' }, { translateX: -14 }] }]}><IconifyIcon color="#B5B5B5" name="lucide:folder" size={22} /></View>
        <View style={[historyStyles.folderTile, historyStyles.folderTileFront]}><IconifyIcon color={INK} name="lucide:folder-open" size={24} /></View>
        <View style={[historyStyles.folderTile, { transform: [{ rotate: '8deg' }, { translateX: 14 }] }]}><IconifyIcon color="#B5B5B5" name="lucide:folder" size={22} /></View>
      </View>
      <View style={historyStyles.soonPill}><Text style={historyStyles.soonText}>Coming soon</Text></View>
      <Text style={historyStyles.stateTitle}>Organise workflows into folders</Text>
      <Text style={historyStyles.stateText}>Group related workflows, then filter history by folder to see every run for a project or team at once.</Text>
    </View>
    <SheetFooter onPrimary={onBack} primary="Back to filters" />
  </>;
}

function RunDetailSheet({ run: summary, apps, onClose, onReplay, onReconcile }: {
  run: HistoryRun; apps: Record<string, { name: string; icon: Icon }>; onClose: () => void; onReplay: (run: HistoryRun) => void;
  onReconcile: (run: HistoryRun, action: 'mark_failed' | 'retry_step') => void;
}) {
  const { user } = useAuth();
  const [open, setOpen] = useState<string | null>(null);
  const runQuery = useQuery({
    queryKey: queryKeys.workflowRun(user?.id, summary.workflowId, summary.id),
    queryFn: () => workflowsApi.run(summary.workflowId, summary.id),
    enabled: Boolean(user?.id),
    refetchInterval: (current) => current.state.data && runState(current.state.data) === 'running' ? POLL_MS : false,
    refetchIntervalInBackground: false,
  });
  const run = runQuery.data ?? null;
  const error = runQuery.error instanceof Error ? runQuery.error.message : '';

  const shown = run ?? summary;
  const state = runState(shown);
  const took = duration(shown);
  const deleted = summary.workflowName === 'Deleted workflow';

  return <Sheet onClose={onClose} tall>{(close) => <>
    <View style={historyStyles.detailHead}>
      <StatusBadge run={shown} />
      <Text numberOfLines={2} style={historyStyles.detailTitle}>{summary.workflowName}</Text>
      <Text style={historyStyles.detailMeta}>{fullDate(shown.createdAt)}{took ? ` · ${took}` : ''}{shown.manual ? ' · Manual run' : ''}</Text>
    </View>

    <ScrollView contentContainerStyle={{ paddingBottom: 12 }} showsVerticalScrollIndicator={false} style={{ flex: 1 }}>
      {shown.error ? <View style={historyStyles.errorCard}>
        <IconifyIcon color={STATUS.failed.color} name="lucide:circle-alert" size={16} />
        <Text style={historyStyles.errorText}>{shown.error}</Text>
      </View> : null}

      <Text style={historyStyles.detailLabel}>Steps</Text>
      <View style={historyStyles.timeline}>
        <StepCard data={run?.triggerData} dataLabel="Data out" expanded={open === 'trigger'} icon="lucide:zap" loading={!run && !error}
          onToggle={() => setOpen(open === 'trigger' ? null : 'trigger')} status="succeeded" subtitle="Trigger" title="Trigger event" />
        {shown.steps.map((step, index) => {
          const app = apps[step.app];
          return <StepCard appIcon={app?.icon} attempts={step.attempts} data={step.output} dataLabel="Data out" error={step.error} expanded={open === step.stepId}
            input={step.input} key={step.stepId} loading={!run && !error} onToggle={() => setOpen(open === step.stepId ? null : step.stepId)}
            status={step.status} subtitle={`Step ${index + 1} · ${app?.name ?? prettyOperation(step.app)}`} title={prettyOperation(step.operation)} />;
        })}
      </View>
      {error ? <Text style={[historyStyles.stateText, { marginTop: 12 }]}>{error}</Text> : null}
    </ScrollView>

    <View style={historyStyles.detailActions}>
      {state === 'blocked' && !deleted ? <>
        <Pressable accessibilityRole="button" onPress={() => onReconcile(summary, 'mark_failed')}
          style={({ pressed }) => [historyStyles.secondaryBtn, pressed && historyStyles.pressed]}>
          <Text style={historyStyles.secondaryText}>Mark failed</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => onReconcile(summary, 'retry_step')}
          style={({ pressed }) => [historyStyles.primaryBtn, pressed && historyStyles.pressed]}>
          <IconifyIcon color="#FFFFFF" name="lucide:rotate-ccw" size={16} />
          <Text style={historyStyles.primaryText}>Retry step</Text>
        </Pressable>
      </> : <>
        {!deleted ? <Pressable accessibilityRole="button" onPress={() => { close(); router.push({ pathname: '/canvas', params: { workflowId: summary.workflowId } }); }}
          style={({ pressed }) => [historyStyles.secondaryBtn, pressed && historyStyles.pressed]}>
          <Text style={historyStyles.secondaryText}>Open workflow</Text>
        </Pressable> : null}
        {!deleted && state !== 'running' ? <Pressable accessibilityRole="button" onPress={() => onReplay(summary)} style={({ pressed }) => [historyStyles.primaryBtn, pressed && historyStyles.pressed]}>
          <IconifyIcon color="#FFFFFF" name="lucide:rotate-ccw" size={16} />
          <Text style={historyStyles.primaryText}>Replay</Text>
        </Pressable> : null}
      </>}
    </View>
  </>}</Sheet>;
}

function StepCard({ title, subtitle, status, icon, appIcon, data, input, dataLabel, error, attempts, expanded, onToggle, loading }: {
  title: string; subtitle: string; status: RunStepRecord['status']; icon?: Icon; appIcon?: Icon; data?: Record<string, unknown>;
  input?: Record<string, unknown>; dataLabel: string; error?: string; attempts?: number; expanded: boolean; onToggle: () => void; loading: boolean;
}) {
  const s = STEP_STATUS[status];
  return <View style={historyStyles.step}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={onToggle} style={historyStyles.stepHead}>
      <View style={historyStyles.stepIcon}><IconifyIcon color={appIcon ? undefined : INK} name={appIcon ?? icon ?? 'lucide:box'} size={18} /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={historyStyles.stepTitle}>{title}</Text>
        <Text numberOfLines={1} style={historyStyles.stepSub}>{subtitle}{attempts && attempts > 1 ? ` · ${attempts} attempts` : ''}</Text>
      </View>
      <IconifyIcon color={s.color} name={s.icon} size={18} />
      <IconifyIcon color={MUTED} name={expanded ? 'lucide:chevron-up' : 'lucide:chevron-down'} size={16} />
    </Pressable>
    {expanded ? <View style={historyStyles.stepBody}>
      {error ? <Text style={historyStyles.stepError}>{error}</Text> : null}
      {loading ? <ActivityIndicator color={INK} style={{ marginVertical: 10 }} /> : <>
        {input ? <DataTable data={input} label="Data in" /> : null}
        <DataTable data={data} label={dataLabel} />
      </>}
    </View> : null}
  </View>;
}

function DataTable({ label, data }: { label: string; data?: Record<string, unknown> }) {
  const entries = Object.entries(data ?? {});
  return <View style={{ marginTop: 10 }}>
    <Text style={historyStyles.dataLabel}>{label}</Text>
    {entries.length ? <View style={historyStyles.dataTable}>
      {entries.slice(0, 40).map(([key, value], i) => <View key={key} style={[historyStyles.dataRow, i > 0 && historyStyles.dataRowBorder]}>
        <Text style={historyStyles.dataKey}>{key}</Text>
        <Text numberOfLines={6} selectable style={historyStyles.dataValue}>{displayValue(value)}</Text>
      </View>)}
    </View> : <Text style={historyStyles.dataEmpty}>No data</Text>}
  </View>;
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
export const historyStyles = StyleSheet.create({
  screen: { backgroundColor: '#FFFFFF', flex: 1 },
  content: { alignSelf: 'center', maxWidth: 1244, paddingHorizontal: 16, width: '100%' },
  header: { alignItems: 'center', flexDirection: 'row', height: 56, justifyContent: 'space-between' },
  title: { ...t, fontSize: 32, fontWeight: '800', letterSpacing: -1.2 },
  topBar: { left: 0, position: 'absolute', right: 0, top: 0 },
  barTitle: { ...t, fontSize: 16, fontWeight: '700', letterSpacing: -0.3 },
  barSub: { ...t, color: MUTED, fontSize: 12, marginTop: 1 },
  headerActions: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  circle: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#EAEAEA', borderRadius: 17, borderWidth: 1, height: 34, justifyContent: 'center', width: 34 },
  circleOn: { backgroundColor: SURFACE, borderColor: SURFACE },
  filterDot: { backgroundColor: '#2F6BEA', borderColor: '#FFFFFF', borderRadius: 5, borderWidth: 2, height: 10, position: 'absolute', right: -1, top: -1, width: 10 },
  avatar: { borderRadius: 17, height: 34, overflow: 'hidden', width: 34 },
  avatarFallback: { alignItems: 'center', backgroundColor: '#1D1D1F', borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
  avatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 12, fontWeight: '700' },
  pressed: { opacity: 0.6 },
  hidden: { display: 'none' },

  // Same offset as the Activity page's date row (8px under the header, plus its item padding).
  search: {
    alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 24, borderWidth: 1.5,
    flexDirection: 'row', gap: 10, height: 48, marginTop: 12, paddingLeft: 16, paddingRight: 12,
  },
  searchFocused: { backgroundColor: '#FFFFFF', borderColor: '#E2E2E6' },
  searchInput: { ...t, flex: 1, fontSize: 15.5, height: '100%', letterSpacing: -0.1, outlineStyle: 'none' } as object,
  searchClear: { alignItems: 'center', backgroundColor: '#B8B8B8', borderRadius: 9, height: 18, justifyContent: 'center', width: 18 },

  sectionHead: { alignItems: 'center', flexDirection: 'row', gap: 6, marginBottom: 10, marginTop: 24, paddingHorizontal: 2 },
  sectionTitle: { ...t, fontSize: 14.5, fontWeight: '600', letterSpacing: -0.25 },
  sectionCount: { ...t, backgroundColor: '#EDEDEF', borderRadius: 6, color: '#3A3A3C', fontSize: 11.5, fontWeight: '600', minWidth: 22, overflow: 'hidden', paddingHorizontal: 6, paddingVertical: 2, textAlign: 'center' },
  // Run cards mirror the folder page zap cards.
  card: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 20, borderWidth: 1.5, flexDirection: 'row', gap: 12, marginBottom: 8, minHeight: 72, paddingLeft: 12, paddingRight: 8, paddingVertical: 12 },
  more: { alignItems: 'center', borderRadius: 16, height: 32, justifyContent: 'center', width: 32 },
  morePressed: { backgroundColor: 'rgba(17,17,17,0.06)' },
  cardPressed: { backgroundColor: '#EFEFF1' },
  cardOn: { backgroundColor: '#EEF3FE', borderColor: '#CBDBFB' },
  iconStack: { alignItems: 'center', flexDirection: 'row' },
  stackBadge: { alignItems: 'center', borderColor: SURFACE, borderWidth: 2, bottom: -3, justifyContent: 'center', position: 'absolute', right: -3 },
  skBar: { backgroundColor: '#E8E8EA', borderRadius: 5 },
  skCircle: { backgroundColor: '#E8E8EA', borderColor: SURFACE, borderRadius: 19, borderWidth: 2, height: 38, width: 38 },
  appIcon: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: SURFACE, borderWidth: 2, justifyContent: 'center' },
  cardCopy: { flex: 1, minWidth: 0 },
  cardName: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  cardMetaRow: { alignItems: 'center', flexDirection: 'row', marginTop: 5 },
  cardMeta: { ...t, color: MUTED, flexShrink: 1, fontSize: 12 },
  cardStatus: { fontFamily: Fonts.sans, fontSize: 12, fontWeight: '600' },
  cardError: { ...t, color: '#D93D42', fontSize: 12, marginTop: 3 },
  statusDot: { borderRadius: 3, height: 6, marginRight: 6, width: 6 },
  runDot: { backgroundColor: '#E0A100', borderColor: '#FFF1CC', borderRadius: 5, borderWidth: 2, height: 10, marginRight: 5, width: 10 },
  check: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#C9C9CF', borderRadius: 12, borderWidth: 1.5, height: 24, justifyContent: 'center', width: 24 },
  checkOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  checkbox: { alignItems: 'center', borderColor: '#CFCFD4', borderRadius: 7, borderWidth: 1.5, height: 22, justifyContent: 'center', width: 22 },
  checkboxOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  radio: { alignItems: 'center', borderColor: '#CFCFD4', borderRadius: 11, borderWidth: 1.5, height: 22, justifyContent: 'center', width: 22 },
  radioOn: { borderColor: ACCENT, borderWidth: 1.5 },
  radioDot: { backgroundColor: ACCENT, borderRadius: 6, height: 12, width: 12 },
  badge: { alignItems: 'center', borderRadius: 999, flexDirection: 'row', gap: 4, height: 24, paddingHorizontal: 9 },
  badgeText: { fontFamily: Fonts.sans, fontSize: 12, fontWeight: '600' },

  state: { alignItems: 'center', paddingHorizontal: 24, paddingVertical: 56 },
  stateIcon: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 26, height: 52, justifyContent: 'center', width: 52 },
  stateTitle: { ...t, fontSize: 17, fontWeight: '700', letterSpacing: -0.3, marginTop: 14, textAlign: 'center' },
  stateText: { ...t, color: MUTED, fontSize: 13, lineHeight: 19, marginTop: 6, textAlign: 'center' },
  stateBtn: { backgroundColor: INK, borderRadius: 22, height: 44, justifyContent: 'center', marginTop: 16, paddingHorizontal: 22 },
  stateBtnText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 14, fontWeight: '600' },

  toast: { alignSelf: 'center', backgroundColor: '#2A2B2F', borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, position: 'absolute' },
  toastText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13, fontWeight: '500' },

  // Sheets share the canvas drawer card: inset, 40px corners, soft shadow.
  scrim: { ...StyleSheet.absoluteFill, backgroundColor: '#0E0F11' } as object,
  sheet: {
    backgroundColor: '#FFFFFF', borderCurve: 'continuous', borderRadius: 40, left: 8, maxHeight: '88%', paddingBottom: 18, paddingHorizontal: 20, position: 'absolute', right: 8,
    boxShadow: '0 12px 40px rgba(16,17,20,0.16)',
  } as object,
  sheetTall: { height: '82%' },
  grabberZone: { alignItems: 'center', height: 26, justifyContent: 'center', marginHorizontal: -20, marginBottom: 4 },
  grabber: { backgroundColor: '#E4E4E4', borderRadius: 3, height: 5, width: 38 },
  sheetHead: { alignItems: 'center', flexDirection: 'row', gap: 6, height: 44, marginBottom: 6 },
  sheetBack: { alignItems: 'center', height: 34, justifyContent: 'center', marginLeft: -8, width: 34 },
  sheetTitle: { ...t, flex: 1, fontSize: 22, fontWeight: '700', letterSpacing: -0.6 },
  sheetAction: { ...t, fontSize: 14, fontWeight: '600', textDecorationLine: 'underline' },
  sheetFooter: { flexDirection: 'row', gap: 8, paddingTop: 12 },
  sheetSearch: { alignItems: 'center', backgroundColor: '#F4F4F6', borderRadius: 14, flexDirection: 'row', gap: 10, height: 44, marginBottom: 10, paddingHorizontal: 14 },

  // Filter drawer: hairline-separated sections, tappable pills, "Choose >" links.
  fSection: { borderBottomColor: '#EEEEEE', borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 16, paddingTop: 18 },
  fSectionHead: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12, minHeight: 22 },
  fSectionTitle: { ...t, fontSize: 16.5, fontWeight: '650' as '600', letterSpacing: -0.3 },
  fLink: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  fLinkText: { ...t, fontSize: 13.5, fontWeight: '600' },
  fHint: { ...t, color: MUTED, fontSize: 13.5, marginTop: -4 },
  listRow: { alignItems: 'center', flexDirection: 'row', gap: 12, minHeight: 48, paddingVertical: 8 },
  listRowBorder: { borderBottomColor: '#F0F0F0', borderBottomWidth: StyleSheet.hairlineWidth },
  listDot: { borderRadius: 4, height: 8, width: 8 },
  listText: { ...t, fontSize: 15, letterSpacing: -0.1 },
  listTextOn: { fontWeight: '600' },
  listHint: { ...t, color: MUTED, fontSize: 12, marginTop: 1 },
  listIcon: { alignItems: 'center', backgroundColor: '#F4F4F6', borderRadius: 12, height: 40, justifyContent: 'center', width: 40 },
  selectAllRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', paddingBottom: 4, paddingHorizontal: 2 },
  selectAllText: { ...t, color: MUTED, fontSize: 12.5, fontWeight: '500' },
  selectAllLink: { color: ACCENT, fontFamily: Fonts.sans, fontSize: 13, fontWeight: '600' },
  tagScroll: { marginHorizontal: -20 },
  tagRow: { gap: 8, paddingHorizontal: 20 },
  tag: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#E6E6E8', borderRadius: 999, borderWidth: 1, flexDirection: 'row', gap: 7, height: 36, maxWidth: 230, paddingLeft: 11, paddingRight: 10 },
  tagText: { ...t, flexShrink: 1, fontSize: 13.5, fontWeight: '500' },
  dateField: { alignItems: 'center', backgroundColor: '#F4F4F6', borderColor: 'transparent', borderRadius: 14, borderWidth: 1.5, flexDirection: 'row', gap: 10, height: 50, paddingHorizontal: 14 },
  dateFieldOn: { backgroundColor: '#FFFFFF', borderColor: ACCENT },
  dateFieldText: { ...t, flex: 1, fontSize: 15, fontWeight: '500' },

  calHeader: { alignItems: 'center', flexDirection: 'row', height: 40, justifyContent: 'space-between', marginBottom: 10 },
  calRound: { alignItems: 'center', backgroundColor: '#F4F4F6', borderRadius: 18, height: 36, justifyContent: 'center', width: 36 },
  calTitle: { ...t, fontSize: 16, fontWeight: '600', letterSpacing: -0.2 },
  presetScroll: { flexGrow: 0, marginBottom: 12, marginHorizontal: -20 },
  presetRow: { gap: 6, paddingHorizontal: 20 },
  preset: { backgroundColor: '#FFFFFF', borderColor: '#E8E8EB', borderRadius: 999, borderWidth: 1, height: 32, justifyContent: 'center', paddingHorizontal: 13 },
  presetOn: { backgroundColor: ACCENT_TINT, borderColor: ACCENT_TINT },
  presetText: { ...t, color: '#3A3A3C', fontSize: 12.5, fontWeight: '500' },
  presetTextOn: { color: '#1E4FC2', fontWeight: '600' },
  // Month pill and grid follow the reference: compact bar, quiet weekday row, rounded-square days.
  calMonthBar: { alignItems: 'center', backgroundColor: '#F4F4F6', borderRadius: 999, flexDirection: 'row', height: 48, justifyContent: 'space-between', marginBottom: 6, paddingHorizontal: 6 },
  calNav: { alignItems: 'center', borderRadius: 18, height: 36, justifyContent: 'center', width: 36 },
  calMonth: { ...t, fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
  calGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calWeekday: { ...t, color: '#8E8E93', fontSize: 12.5, paddingBottom: 6, paddingTop: 10, textAlign: 'center', width: `${100 / 7}%` } as object,
  calCell: { alignItems: 'center', height: 44, justifyContent: 'center', width: `${100 / 7}%` } as object,
  calBand: { backgroundColor: ACCENT_TINT, height: 40, left: 0, position: 'absolute', right: 0 },
  calBandStart: { left: '50%' },
  calBandEnd: { right: '50%' },
  calDay: { alignItems: 'center', borderColor: 'transparent', borderCurve: 'continuous', borderRadius: 12, borderWidth: 1, height: 40, justifyContent: 'center', width: 40 } as object,
  calDayToday: { borderColor: '#D4D4D8' },
  calDayOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  calDayText: { ...t, fontSize: 15, fontWeight: '400' },
  calDayTextOn: { color: '#FFFFFF', fontWeight: '600' },
  calNote: { ...t, color: MUTED, fontSize: 12.5, marginTop: 8, textAlign: 'center' },

  folderEmpty: { alignItems: 'center', paddingBottom: 18, paddingHorizontal: 8 },
  folderArt: { alignItems: 'center', flexDirection: 'row', height: 70, justifyContent: 'center', marginBottom: 6 },
  folderTile: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 16, height: 52, justifyContent: 'center', marginHorizontal: -10, width: 52 },
  folderTileFront: { backgroundColor: '#FFFFFF', borderColor: '#EAEAEA', borderWidth: 1, height: 60, width: 60, zIndex: 2 },
  soonPill: { backgroundColor: '#FFF1EA', borderRadius: 999, marginTop: 8, paddingHorizontal: 10, paddingVertical: 4 },
  soonText: { color: '#E0531B', fontFamily: Fonts.sans, fontSize: 11.5, fontWeight: '700', letterSpacing: 0.2 },

  detailHead: { alignItems: 'center', gap: 8, paddingBottom: 14 },
  detailTitle: { ...t, fontSize: 20, fontWeight: '700', letterSpacing: -0.4, textAlign: 'center' },
  detailMeta: { ...t, color: MUTED, fontSize: 13, textAlign: 'center' },
  detailLabel: { ...t, color: '#6E7076', fontSize: 13, fontWeight: '600', marginBottom: 8, marginLeft: 4, marginTop: 6 },
  errorCard: { alignItems: 'flex-start', backgroundColor: '#FDECEC', borderRadius: 16, flexDirection: 'row', gap: 10, marginBottom: 8, padding: 14 },
  errorText: { color: '#B42318', flex: 1, fontFamily: Fonts.sans, fontSize: 13, lineHeight: 18 },
  timeline: { gap: 8 },
  step: { backgroundColor: '#F4F4F6', borderRadius: 18, overflow: 'hidden' },
  stepHead: { alignItems: 'center', flexDirection: 'row', gap: 10, padding: 12 },
  stepIcon: { alignItems: 'center', backgroundColor: '#FFFFFF', borderRadius: 18, height: 36, justifyContent: 'center', width: 36 },
  stepTitle: { ...t, fontSize: 14.5, fontWeight: '600', letterSpacing: -0.2 },
  stepSub: { ...t, color: MUTED, fontSize: 12, marginTop: 1 },
  stepBody: { paddingBottom: 12, paddingHorizontal: 12 },
  stepError: { backgroundColor: '#FDECEC', borderRadius: 12, color: '#B42318', fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18, padding: 10 },
  dataLabel: { ...t, color: '#6E7076', fontSize: 12, fontWeight: '600', marginBottom: 6, marginLeft: 2 },
  dataTable: { backgroundColor: '#FFFFFF', borderRadius: 14, paddingHorizontal: 12 },
  dataRow: { paddingVertical: 9 },
  dataRowBorder: { borderTopColor: '#EEEEF0', borderTopWidth: StyleSheet.hairlineWidth },
  dataKey: { ...t, color: MUTED, fontSize: 11.5, fontWeight: '600' },
  dataValue: { ...t, fontSize: 13, marginTop: 2 },
  dataEmpty: { ...t, color: MUTED, fontSize: 12.5, marginLeft: 2 },
  detailActions: { flexDirection: 'row', gap: 8, paddingTop: 12 },
  primaryBtn: { alignItems: 'center', backgroundColor: '#25262B', borderRadius: 28, flex: 1, flexDirection: 'row', gap: 8, height: 56, justifyContent: 'center' },
  primaryText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 16, fontWeight: '600', letterSpacing: -0.2 },
  secondaryBtn: { alignItems: 'center', backgroundColor: '#F1F1F3', borderRadius: 28, flex: 1, height: 56, justifyContent: 'center' },
  secondaryText: { ...t, fontSize: 15, fontWeight: '600' },
});
