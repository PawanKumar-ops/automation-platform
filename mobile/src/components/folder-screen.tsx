import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, BackHandler, Easing, Keyboard, KeyboardAvoidingView, Modal, NativeScrollEvent, NativeSyntheticEvent, PanResponder, Platform, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { Image } from 'expo-image';
import { BlurTargetView, BlurView } from 'expo-blur';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { useAuth } from '@/auth/auth-context';
import { useToast } from '@/components/toast';
import { InfiniteData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { foldersApi, workflowsApi, type FolderRecord, type FolderWorkflowPage, type Workflow } from '@/auth/auth-api';
import { queryKeys } from '@/auth/query-client';
import { IconifyIcon } from '@/components/iconify-icon';
import { workflowListItem, WorkflowListRow, type WorkflowRowData } from '@/components/workflow-list-row';
import { Fonts } from '@/constants/theme';

export type Icon = `${string}:${string}`;

const INK = '#111111';
const SURFACE = '#F5F5F5';
const MUTED = '#8A8A8A';
const ACCENT = '#2F6BEA';
const NATIVE = Platform.OS !== 'web';
const SELECTION = Platform.OS === 'android' ? 'rgba(47,107,234,0.26)' : INK;

const APP_NAMES: Record<string, string> = {
  'logos:google-gmail': 'Gmail', 'logos:slack-icon': 'Slack', 'logos:discord-icon': 'Discord', 'logos:notion-icon': 'Notion', 'logos:airtable': 'Airtable',
  'logos:google-calendar': 'Calendar', 'thesvg-color:google-drive-2026': 'Drive', 'logos:github-icon': 'GitHub', 'logos:webhooks': 'Webhooks', 'logos:openai-icon': 'ChatGPT',
};
type Filter = 'all' | WorkflowRowData['status'];
const FILTERS: { key: Filter; label: string; icon: Icon }[] = [
  { key: 'all', label: 'All workflows', icon: 'lucide:layout-list' },
  { key: 'live', label: 'Live', icon: 'lucide:radio' },
  { key: 'draft', label: 'Drafts', icon: 'lucide:pencil-line' },
  { key: 'stopped', label: 'Stopped', icon: 'lucide:circle-pause' },
  { key: 'error', label: 'Needs attention', icon: 'lucide:triangle-alert' },
];



export type MenuItem = { label: string; icon: Icon; onPress: () => void; destructive?: boolean; divider?: boolean };
export type Anchor = { top?: number; bottom?: number; right: number };
type Dialog = { kind: 'rename' | 'delete' | 'move'; ids: string[] } | null;

export function FolderScreen() {
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const { height: screenH, width: screenW } = useWindowDimensions();
  const { user } = useAuth();
  const [avatarFailed, setAvatarFailed] = useState(false);
  const params = useLocalSearchParams<{ id: string; name?: string; apps?: string; count?: string }>();
  const folderName = params.name || 'Folder';
  const queryClient = useQueryClient();
  const workflowsQueryKey = queryKeys.folderWorkflows(user?.id, params.id);
  const foldersQueryKey = useMemo(() => queryKeys.folders(user?.id), [user?.id]);
  type FolderPages = InfiniteData<FolderWorkflowPage, string | undefined>;
  const folderWorkflows = useInfiniteQuery({
    queryKey: workflowsQueryKey,
    queryFn: ({ pageParam }) => foldersApi.workflows(params.id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(user?.id && params.id),
  });
  const folderQuery = useQuery({ queryKey: foldersQueryKey, queryFn: foldersApi.list, enabled: Boolean(user?.id) });
  useEffect(() => {
    if (folderWorkflows.error) toast.error('Could not load workflows');
    if (folderQuery.error) toast.error('Could not load folders');
  }, [folderWorkflows.error, folderQuery.error, toast]);
  useFocusEffect(useCallback(() => {
    void queryClient.refetchQueries({ queryKey: foldersQueryKey, stale: true }, { cancelRefetch: false });
  }, [queryClient, foldersQueryKey]));
  const workflows = useMemo(() => (folderWorkflows.data?.pages.flatMap((page) => page.workflows) ?? []).map((workflow) => workflowListItem(workflow)), [folderWorkflows.data]);
  const folders: FolderRecord[] = folderQuery.data ?? [];
  const loading = folderWorkflows.isLoading;
  const [filter, setFilter] = useState<Filter>('all');
  const [menu, setMenu] = useState<{ items: MenuItem[]; anchor: Anchor } | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selecting = selected.size > 0;
  const renameWorkflow = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => workflowsApi.update(id, { name }),
    onMutate: async ({ id, name }) => {
      await queryClient.cancelQueries({ queryKey: workflowsQueryKey });
      const previous = queryClient.getQueryData<FolderPages>(workflowsQueryKey);
      queryClient.setQueryData<FolderPages>(workflowsQueryKey, (data) => data && ({ ...data, pages: data.pages.map((page) => ({ ...page, workflows: page.workflows.map((workflow) => workflow.id === id ? { ...workflow, name } : workflow) })) }));
      return { previous };
    },
    onError: (_error, _variables, context) => { queryClient.setQueryData<FolderPages>(workflowsQueryKey, context?.previous); toast.error('Could not rename workflow'); },
    onSuccess: () => toast.success('Workflow renamed'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: workflowsQueryKey }),
  });
  const deleteWorkflows = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => workflowsApi.remove(id))),
    onMutate: async (ids) => {
      await Promise.all([queryClient.cancelQueries({ queryKey: workflowsQueryKey }), queryClient.cancelQueries({ queryKey: foldersQueryKey })]);
      const previousWorkflows = queryClient.getQueryData<FolderPages>(workflowsQueryKey);
      const previousFolders = queryClient.getQueryData<FolderRecord[]>(foldersQueryKey);
      queryClient.setQueryData<FolderPages>(workflowsQueryKey, (data) => data && ({ ...data, pages: data.pages.map((page) => ({ ...page, workflows: page.workflows.filter((workflow) => !ids.includes(workflow.id)) })) }));
      queryClient.setQueryData<FolderRecord[]>(foldersQueryKey, (current) => current?.map((folder) => folder.id === params.id ? { ...folder, workflowCount: Math.max(0, folder.workflowCount - ids.length) } : folder));
      return { previousWorkflows, previousFolders };
    },
    onError: (_error, _ids, context) => { queryClient.setQueryData<FolderPages>(workflowsQueryKey, context?.previousWorkflows); queryClient.setQueryData(foldersQueryKey, context?.previousFolders); toast.error('Could not delete workflow'); },
    onSuccess: (_data, ids) => toast.success(`Deleted ${ids.length} ${ids.length === 1 ? 'workflow' : 'workflows'}`),
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: workflowsQueryKey }); void queryClient.invalidateQueries({ queryKey: foldersQueryKey }); },
  });
  const moveWorkflows = useMutation({
    mutationFn: ({ ids, folderId }: { ids: string[]; folderId: string | null }) => foldersApi.move(ids, folderId),
    onMutate: async ({ ids, folderId }) => {
      await Promise.all([queryClient.cancelQueries({ queryKey: workflowsQueryKey }), queryClient.cancelQueries({ queryKey: foldersQueryKey })]);
      const previousWorkflows = queryClient.getQueryData<FolderPages>(workflowsQueryKey);
      const previousFolders = queryClient.getQueryData<FolderRecord[]>(foldersQueryKey);
      queryClient.setQueryData<FolderPages>(workflowsQueryKey, (data) => data && ({ ...data, pages: data.pages.map((page) => ({ ...page, workflows: page.workflows.filter((workflow) => !ids.includes(workflow.id)) })) }));
      queryClient.setQueryData<FolderRecord[]>(foldersQueryKey, (current) => current?.map((folder) => folder.id === params.id ? { ...folder, workflowCount: Math.max(0, folder.workflowCount - ids.length) } : folderId && folder.id === folderId ? { ...folder, workflowCount: folder.workflowCount + ids.length } : folder));
      return { previousWorkflows, previousFolders, folderId };
    },
    onError: (_error, _variables, context) => { queryClient.setQueryData<FolderPages>(workflowsQueryKey, context?.previousWorkflows); queryClient.setQueryData(foldersQueryKey, context?.previousFolders); toast.error('Could not move workflows'); },
    onSuccess: (_data, variables) => toast.success(`Moved ${variables.ids.length} ${variables.ids.length === 1 ? 'workflow' : 'workflows'}`),
    onSettled: (_data, _error, variables) => {
      void queryClient.invalidateQueries({ queryKey: workflowsQueryKey });
      if (variables?.folderId) void queryClient.invalidateQueries({ queryKey: queryKeys.folderWorkflows(user?.id, variables.folderId) });
      void queryClient.invalidateQueries({ queryKey: foldersQueryKey });
    },
  });
  const duplicateWorkflows = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => workflowsApi.duplicate(id))),
    onMutate: async (ids) => {
      await Promise.all([queryClient.cancelQueries({ queryKey: workflowsQueryKey }), queryClient.cancelQueries({ queryKey: foldersQueryKey })]);
      const previousWorkflows = queryClient.getQueryData<FolderPages>(workflowsQueryKey);
      const previousFolders = queryClient.getQueryData<FolderRecord[]>(foldersQueryKey);
      const current = queryClient.getQueryData<FolderPages>(workflowsQueryKey);
      const source = current?.pages.flatMap((page) => page.workflows).filter((workflow) => ids.includes(workflow.id)) ?? [];
      const now = new Date().toISOString();
      const optimistic = source.map((workflow) => ({ ...workflow, id: `temp-${workflow.id}`, name: `${workflow.name} copy`, status: 'draft' as const, statusReason: null, lastRunAt: null, createdAt: now, updatedAt: now }));
      if (current && optimistic.length) queryClient.setQueryData<FolderPages>(workflowsQueryKey, { ...current, pages: [{ ...current.pages[0], workflows: [...optimistic, ...current.pages[0].workflows] }, ...current.pages.slice(1)] });
      queryClient.setQueryData<FolderRecord[]>(foldersQueryKey, (items) => items?.map((folder) => folder.id === params.id ? { ...folder, workflowCount: folder.workflowCount + optimistic.length } : folder));
      return { previousWorkflows, previousFolders, ids };
    },
    onSuccess: (copies, _ids, context) => {
      const replacements = new Map(copies.map((copy, index) => [`temp-${context?.ids[index]}`, copy]));
      queryClient.setQueryData<FolderPages>(workflowsQueryKey, (data) => data && ({ ...data, pages: data.pages.map((page) => ({ ...page, workflows: page.workflows.map((workflow) => replacements.get(workflow.id) ?? workflow) })) }));
      toast.success(`Duplicated ${copies.length} ${copies.length === 1 ? 'workflow' : 'workflows'} as drafts`);
    },
    onError: (_error, _ids, context) => { queryClient.setQueryData<FolderPages>(workflowsQueryKey, context?.previousWorkflows); queryClient.setQueryData(foldersQueryKey, context?.previousFolders); toast.error('Could not duplicate workflows'); },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: workflowsQueryKey }); void queryClient.invalidateQueries({ queryKey: foldersQueryKey }); },
  });
  const [search, setSearch] = useState('');
  const [focused, setFocused] = useState(false);
  const searchRef = useRef<TextInput>(null);
  const touchInSearch = useRef(false);
  const blurTarget = useRef<View>(null);
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidHide', () => { searchRef.current?.blur(); setFocused(false); });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (!selecting) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { setSelected(new Set()); return true; });
    return () => sub.remove();
  }, [selecting]);
  // Registered after the mounted Workflows tab's handler, so it runs first and returns there.
  useEffect(() => {
    if (selecting) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { router.dismissTo('/workflows'); return true; });
    return () => sub.remove();
  }, [selecting]);
  const blurSearch = () => {
    if (touchInSearch.current) { touchInSearch.current = false; return; }
    if (!focused && !searchRef.current?.isFocused()) return;
    searchRef.current?.blur(); Keyboard.dismiss(); setFocused(false);
  };

  const topPad = Math.max(insets.top, 16);
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], {
    useNativeDriver: NATIVE,
    listener: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      if (contentOffset.y + layoutMeasurement.height >= contentSize.height - 400 && folderWorkflows.hasNextPage && !folderWorkflows.isFetchingNextPage) void folderWorkflows.fetchNextPage();
    },
  });
  const bigFade = scrollY.interpolate({ inputRange: [0, 34], outputRange: [1, 0], extrapolate: 'clamp' });
  const barFade = scrollY.interpolate({ inputRange: [22, 52], outputRange: [0, 1], extrapolate: 'clamp' });
  const barTitleY = scrollY.interpolate({ inputRange: [22, 52], outputRange: [6, 0], extrapolate: 'clamp' });

  const initials = user?.name?.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || 'U';
  const q = search.trim().toLowerCase();
  const shown = useMemo(() => workflows
    .filter((workflow) => filter === 'all' || workflow.status === filter)
    .filter((workflow) => !q || workflow.name.toLowerCase().includes(q) || workflow.icons.some((appIcon) => (APP_NAMES[appIcon] ?? '').toLowerCase().includes(q))), [workflows, filter, q]);
  const live = useMemo(() => workflows.filter((workflow) => workflow.status === 'live').length, [workflows]);
  const summary = `${workflows.length} ${workflows.length === 1 ? 'workflow' : 'workflows'} · ${live} live`;
  const allSelected = shown.length > 0 && shown.every((z) => selected.has(z.id));
  const title = selecting ? `${selected.size} selected` : folderName;
  const clear = () => setSelected(new Set());
  const toggle = (id: string) => setSelected((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const plural = (n: number) => `${n} ${n === 1 ? 'workflow' : 'workflows'}`;
  const nameOf = (ids: string[]) => (ids.length === 1 ? `“${workflows.find((workflow) => workflow.id === ids[0])?.name ?? 'Workflow'}”` : plural(ids.length));

  const duplicate = (ids: string[]) => duplicateWorkflows.mutate(ids);
  const exportWorkflows = (ids: string[]) => {
    const list = workflows.filter((workflow) => ids.includes(workflow.id)).map(({ name, icons, status }) => ({ name, apps: icons.map((i) => APP_NAMES[i] ?? i), status }));
    void Share.share({ message: JSON.stringify({ folder: folderName, workflows: list }, null, 2) }).catch(() => undefined);
    clear();
  };
  const openRowMenu = (workflow: WorkflowRowData, anchor: Anchor) => setMenu({ anchor, items: [
    { label: 'Rename', icon: 'lucide:pencil', onPress: () => setDialog({ kind: 'rename', ids: [workflow.id] }) },
    { label: 'View history', icon: 'lucide:history', onPress: () => router.push({ pathname: '/history', params: { workflowId: workflow.id } }) },
    { label: 'Duplicate', icon: 'lucide:copy', onPress: () => duplicate([workflow.id]) },
    { label: 'Move to folder', icon: 'lucide:folder-input', onPress: () => setDialog({ kind: 'move', ids: [workflow.id] }) },
    { label: 'Delete', icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setDialog({ kind: 'delete', ids: [workflow.id] }) },
  ] });
  const openBulkMenu = () => {
    const ids = [...selected];
    setMenu({ anchor: { top: topPad + 52, right: 16 }, items: [
      { label: 'Move to folder', icon: 'lucide:folder-input', onPress: () => setDialog({ kind: 'move', ids }) },
      { label: 'Export', icon: 'lucide:download', onPress: () => exportWorkflows(ids) },
      { label: `Delete ${plural(ids.length)}`, icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setDialog({ kind: 'delete', ids }) },
    ] });
  };
  const anchorFor = (x: number, y: number, w: number, h: number): Anchor => {
    const right = Math.max(16, screenW - (x + w));
    return y + h + 340 > screenH ? { bottom: screenH - y + 6, right } : { top: y + h + 6, right };
  };
  return (
    <View onTouchStart={blurSearch} style={styles.screen}>
      <BlurTargetView ref={blurTarget} style={styles.screen}>
        <Animated.FlatList
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 24, paddingTop: topPad }}
          initialNumToRender={8} maxToRenderPerBatch={5} windowSize={7}
          data={shown}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" onScroll={onScroll} onScrollBeginDrag={blurSearch} scrollEventThrottle={16}
          keyExtractor={(workflow) => workflow.id}
          ListEmptyComponent={<View style={styles.content}>{loading ? <View style={styles.empty}><ActivityIndicator color={INK} /></View> : <View style={styles.empty}>
            <View style={styles.emptyIcon}><IconifyIcon color={INK} name={workflows.length ? 'lucide:search-x' : 'lucide:workflow'} size={22} /></View>
            <Text style={styles.emptyTitle}>{workflows.length ? 'No workflows match' : 'No workflows yet'}</Text>
            <Text style={styles.emptyText}>{workflows.length ? 'Try another name, app or filter.' : 'Create your first workflow to automate work in this folder.'}</Text>
            <Pressable onPress={() => (workflows.length ? (setSearch(''), setFilter('all')) : router.push('/canvas'))} style={({ pressed }) => [styles.emptyBtn, pressed && styles.pressed]}>
              <Text style={styles.emptyBtnText}>{workflows.length ? 'Clear filters' : 'Create workflow'}</Text>
            </Pressable>
          </View>}</View>}
          ListFooterComponent={() => folderWorkflows.isFetchingNextPage ? <View style={[styles.content, { paddingVertical: 18 }]}><ActivityIndicator color={INK} /></View> : null}
          ListHeaderComponent={<View style={styles.content}>
            <View style={styles.header}>
              <Animated.View style={[styles.titleRow, { marginRight: selecting ? 132 : 88 }, { opacity: bigFade }]}>
                <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>{title}</Text>
              </Animated.View>
            </View>

            <Pressable onPress={() => searchRef.current?.focus()} onPressIn={() => setFocused(true)}
              onTouchStart={() => { touchInSearch.current = true; setFocused(true); }} style={[styles.search, focused && styles.searchFocused]}>
              <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:search" size={18} />
              <TextInput accessibilityLabel="Search workflows" autoCorrect={false} cursorColor={INK} onBlur={() => setFocused(false)} onChangeText={setSearch}
                onFocus={() => setFocused(true)} placeholder="Search workflows" placeholderTextColor="#9A9A9A" ref={searchRef} returnKeyType="search"
                selectionColor={SELECTION} style={styles.searchInput} value={search} />
              {search ? <Pressable accessibilityLabel="Clear search" hitSlop={10} onPress={() => setSearch('')} style={styles.searchClear}>
                <IconifyIcon color="#FFFFFF" name="lucide:x" size={11} />
              </Pressable> : null}
            </Pressable>

            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>{filter === 'all' ? 'Workflows' : FILTERS.find((f) => f.key === filter)?.label}</Text>
              <Text style={styles.sectionMeta}>{shown.length === workflows.length ? summary : `${shown.length} of ${workflows.length}`}</Text>
            </View>
          </View>}
          renderItem={({ item: workflow }) => <View style={styles.content}><WorkflowListRow onLongPress={() => { blurSearch(); toggle(workflow.id); }}
            onMore={(x, y, w, h) => openRowMenu(workflow, anchorFor(x, y, w, h))} onPress={() => (selecting ? toggle(workflow.id) : router.push({ pathname: '/canvas', params: { workflowId: workflow.id } }))}
            selected={selected.has(workflow.id)} selecting={selecting} workflow={workflow} /></View>}
          showsVerticalScrollIndicator={false}
        />
      </BlurTargetView>

      {/* Pinned bar like the Workflows page: actions stay put; frosted backdrop and compact title fade in on scroll. */}
      <View pointerEvents="box-none" style={[styles.topBar, { height: topPad + 54 }]}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs>
              <LinearGradient id="folder-bar-fade" x1="0" x2="0" y1="0" y2="1">
                <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.94} />
                <Stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.8} />
                <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.35} />
              </LinearGradient>
            </Defs>
            <Rect fill="url(#folder-bar-fade)" height={1} width={1} />
          </Svg>
        </Animated.View>
        <View pointerEvents="box-none" style={[styles.content, styles.header, { marginTop: topPad }]}>
          <Animated.View pointerEvents="box-none" style={[styles.barTitleWrap, { opacity: barFade, transform: [{ translateY: barTitleY }] }]}>
            <View pointerEvents="none" style={{ flex: 1 }}>
              <Text numberOfLines={1} style={styles.barTitle}>{title}</Text>
              <Text numberOfLines={1} style={styles.barSub}>{selecting ? `of ${shown.length} workflows` : summary}</Text>
            </View>
          </Animated.View>
          {selecting ? <View style={styles.headerActions}>
            <Pressable accessibilityLabel={`Delete ${selected.size} selected`} accessibilityRole="button" onPress={() => setDialog({ kind: 'delete', ids: [...selected] })}
              style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
              <IconifyIcon color="#D93D42" name="lucide:trash-2" size={17} />
            </Pressable>
            <Pressable accessibilityLabel={allSelected ? 'Deselect all' : 'Select all'} accessibilityRole="button"
              onPress={() => (allSelected ? clear() : setSelected(new Set(shown.map((z) => z.id))))}
              style={({ pressed }) => [styles.circle, allSelected && styles.circleOn, pressed && styles.pressed]}>
              <IconifyIcon color={INK} name="lucide:check-check" size={18} />
            </Pressable>
            <Pressable accessibilityLabel="More actions" accessibilityRole="button" onPress={openBulkMenu} style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
              <IconifyIcon color={INK} name="lucide:ellipsis" size={18} />
            </Pressable>
          </View> : <View style={styles.headerActions}>
            <Pressable accessibilityLabel={filter === 'all' ? 'Filter workflows' : 'Filter workflows, 1 applied'} accessibilityRole="button" onPress={() => setFilterOpen(true)}
              style={({ pressed }) => [styles.circle, filter !== 'all' && styles.circleOn, pressed && styles.pressed]}>
              <IconifyIcon color={INK} name="lucide:list-filter" size={18} />
              {filter !== 'all' ? <View pointerEvents="none" style={styles.filterDot} /> : null}
            </Pressable>
            <Pressable accessibilityLabel="Open settings" accessibilityRole="button" onPress={() => router.push('/settings')} style={({ pressed }) => [styles.avatar, pressed && styles.pressed]}>
              {user?.avatarUrl && !avatarFailed
                ? <Image contentFit="cover" onError={() => setAvatarFailed(true)} source={{ uri: user.avatarUrl }} style={styles.avatar} />
                : <View style={styles.avatarFallback}><Text style={styles.avatarText}>{initials}</Text></View>}
            </Pressable>
          </View>}
        </View>
      </View>

      {filterOpen ? <ContextMenu anchor={{ top: topPad + 52, right: 16 }} onClose={() => setFilterOpen(false)}
        items={FILTERS.map((f) => ({ label: f.label, icon: f.icon, onPress: () => setFilter(f.key) }))} checked={FILTERS.find((f) => f.key === filter)?.label} /> : null}
      {menu ? <ContextMenu anchor={menu.anchor} items={menu.items} onClose={() => setMenu(null)} /> : null}

      {dialog?.kind === 'rename' ? <RenameModal initial={workflows.find((workflow) => workflow.id === dialog.ids[0])?.name ?? ''} onClose={() => setDialog(null)}
        onSave={(name) => { renameWorkflow.mutate({ id: dialog.ids[0], name }); setDialog(null); }} /> : null}
      {dialog?.kind === 'delete' ? <ConfirmDialog action="Delete" onClose={() => setDialog(null)}
        message={`${nameOf(dialog.ids)} and ${dialog.ids.length === 1 ? 'its' : 'their'} run history will be removed. This can’t be undone.`}
        onConfirm={() => { deleteWorkflows.mutate([...dialog.ids]); clear(); }} title={dialog.ids.length === 1 ? 'Delete workflow?' : `Delete ${plural(dialog.ids.length)}?`} /> : null}
      {dialog?.kind === 'move' ? <PickerDrawer action="Move" onClose={() => setDialog(null)} subtitle={`Move ${nameOf(dialog.ids)} to another folder.`} title="Move to folder"
        options={folders.filter((f) => f.id !== params.id).map((f) => ({ key: f.id, label: f.name, icon: 'lucide:folder' as Icon }))}
        onConfirm={(to) => { moveWorkflows.mutate({ ids: [...dialog.ids], folderId: to }); clear(); }} /> : null}
    </View>
  );
}

/** Frosted dropdown matching the Workflows and Activity menus; closes on any outside tap. */
export function ContextMenu({ items, anchor, onClose, checked }: { items: MenuItem[]; anchor: Anchor; onClose: () => void; checked?: string }) {
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(anim, { damping: 20, mass: 0.7, stiffness: 320, toValue: 1, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = (then?: () => void) =>
    Animated.timing(anim, { duration: 120, easing: Easing.in(Easing.quad), toValue: 0, useNativeDriver: NATIVE }).start(() => { onClose(); then?.(); });
  const up = anchor.bottom !== undefined;
  return <Modal animationType="none" onRequestClose={() => close()} statusBarTranslucent transparent visible>
    <Pressable accessibilityLabel="Close menu" onPress={() => close()} style={StyleSheet.absoluteFill} />
    <Animated.View style={[styles.menu, anchor, { transformOrigin: up ? 'bottom right' : 'top right', opacity: anim, transform: [
      { translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [up ? 10 : -10, 0] }) },
      { scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) },
    ] } as object]}>
      {Platform.OS === 'ios' ? <BlurView intensity={40} style={StyleSheet.absoluteFill} tint="light" /> : null}
      {items.map((o) => <View key={o.label}>
        {o.divider ? <View style={styles.menuDivider} /> : null}
        <Pressable accessibilityRole="menuitem" accessibilityState={checked ? { selected: checked === o.label } : undefined} onPress={() => close(o.onPress)}
          style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}>
          <IconifyIcon color={o.destructive ? '#D93D42' : '#141518'} name={o.icon} size={19} />
          <Text style={[styles.menuText, o.destructive && { color: '#D93D42' }]}>{o.label}</Text>
          {checked === o.label ? <IconifyIcon color="#141518" name="lucide:check" size={16} /> : null}
        </Pressable>
      </View>)}
    </Animated.View>
  </Modal>;
}

/** Same small centred dialog as the workflow canvas. */
export function ConfirmDialog({ title, message, action, onConfirm, onClose }: { title: string; message: string; action: string; onConfirm: () => void; onClose: () => void }) {
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(anim, { toValue: 1, duration: 200, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start();
  }, [anim]);
  const leaveThen = (fn: () => void) => Animated.timing(anim, { toValue: 0, duration: 150, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(() => fn());
  return <Modal animationType="none" onRequestClose={() => leaveThen(onClose)} statusBarTranslucent transparent visible>
    <View style={styles.dialogLayer}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.dialogScrim, { opacity: anim }]}>
        <Pressable accessibilityLabel="Dismiss" onPress={() => leaveThen(onClose)} style={{ flex: 1 }} />
      </Animated.View>
      <Animated.View accessibilityRole="alert" style={[styles.dialog, { opacity: anim, transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }] }]}>
        <View style={styles.dialogBody}>
          <Text style={styles.dialogTitle}>{title}</Text>
          <Text style={styles.dialogMessage}>{message}</Text>
        </View>
        <View style={styles.dialogActions}>
          <Pressable onPress={() => leaveThen(onClose)} style={({ pressed }) => [styles.dialogBtn, pressed && styles.dialogBtnPressed]}>
            <Text style={styles.dialogBtnText}>Cancel</Text>
          </Pressable>
          <Pressable onPress={() => leaveThen(() => { onConfirm(); onClose(); })} style={({ pressed }) => [styles.dialogBtn, styles.dialogBtnDivider, pressed && styles.dialogBtnPressed]}>
            <Text style={[styles.dialogBtnText, styles.dialogBtnDanger]}>{action}</Text>
          </Pressable>
        </View>
      </Animated.View>
    </View>
  </Modal>;
}

/** Compact name modal, same as "New folder" on the Workflows page. */
function RenameModal({ initial, onSave, onClose }: { initial: string; onSave: (name: string) => void; onClose: () => void }) {
  const anim = useRef(new Animated.Value(0)).current;
  const [name, setName] = useState(initial);
  const [focused, setFocused] = useState(true);
  const closing = useRef(false);
  useEffect(() => {
    Animated.spring(anim, { toValue: 1, damping: 22, stiffness: 300, mass: 0.8, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    Keyboard.dismiss();
    Animated.timing(anim, { toValue: 0, duration: 150, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(onClose);
  };
  const trimmed = name.trim().replace(/\s+/g, ' ');
  const valid = trimmed.length > 0 && trimmed !== initial;
  const submit = () => { if (!valid || closing.current) return; onSave(trimmed); close(); };
  return <Modal animationType="none" onRequestClose={close} statusBarTranslucent transparent visible>
    <Animated.View style={[styles.scrim, { opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.38] }) }]} />
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.modalWrap}>
      <Pressable accessibilityLabel="Close" onPress={close} style={StyleSheet.absoluteFill} />
      <Animated.View accessibilityViewIsModal style={[styles.modal, { opacity: anim, transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }] }]}>
        <Text accessibilityRole="header" style={styles.modalTitle}>Rename workflow</Text>
        <View style={[styles.nameField, focused && styles.nameFieldOn]}>
          <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:zap" size={18} />
          <TextInput accessibilityLabel="Workflow name" autoFocus cursorColor={INK} maxLength={120} onBlur={() => setFocused(false)} onChangeText={setName} onFocus={() => setFocused(true)}
            onSubmitEditing={submit} placeholder="Workflow name" placeholderTextColor="#9A9A9A" returnKeyType="done" selectTextOnFocus selectionColor={SELECTION} style={styles.nameInput} value={name} />
        </View>
        <View style={styles.modalActions}>
          <Pressable accessibilityRole="button" onPress={close} style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityState={{ disabled: !valid }} disabled={!valid} onPress={submit}
            style={({ pressed }) => [styles.primaryBtn, !valid && styles.primaryOff, pressed && styles.pressed]}>
            <Text style={[styles.primaryText, !valid && { color: '#9A9A9F' }]}>Save</Text>
          </Pressable>
        </View>
      </Animated.View>
    </KeyboardAvoidingView>
  </Modal>;
}

export type PickOption = { key: string; label: string; hint?: string; icon?: Icon; avatar?: string };

/** Bottom drawer with a drag handle and a single-choice list. */
export function PickerDrawer({ title, subtitle, options, action, initial, onConfirm, onClose }: {
  title: string; subtitle: string; options: PickOption[]; action: string; initial?: string; onConfirm: (key: string) => void; onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const anim = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  const [pick, setPick] = useState<string | undefined>(initial);
  useEffect(() => {
    Animated.spring(anim, { toValue: 1, damping: 22, stiffness: 220, mass: 0.9, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = (then?: () => void) =>
    Animated.timing(anim, { toValue: 0, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(() => { then?.(); onClose(); });
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, g) => g.dy > 4,
    onPanResponderMove: (_, g) => drag.setValue(Math.max(0, g.dy)),
    onPanResponderRelease: (_, g) => {
      if (g.dy > 110 || g.vy > 0.8) Animated.timing(drag, { toValue: 900, duration: 200, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start(onClose);
      else Animated.spring(drag, { toValue: 0, damping: 20, stiffness: 300, useNativeDriver: NATIVE }).start();
    },
  })).current;
  const ready = pick !== undefined && pick !== initial;
  return <Modal animationType="none" onRequestClose={() => close()} statusBarTranslucent transparent visible>
    <Animated.View style={[styles.scrim, { opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.42] }) }]}>
      <Pressable accessibilityLabel="Close" onPress={() => close()} style={{ flex: 1 }} />
    </Animated.View>
    <Animated.View style={[styles.drawer, { bottom: Math.max(insets.bottom, 8), transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [700, 0] }) }, { translateY: drag }] }]}>
      <View {...pan.panHandlers} accessibilityHint="Drag down to close" style={styles.grabberZone}><View style={styles.grabber} /></View>
      <View style={styles.drawerHead}>
        <Text accessibilityRole="header" style={styles.drawerTitle}>{title}</Text>
        <Pressable accessibilityLabel="Close" hitSlop={8} onPress={() => close()} style={({ pressed }) => [styles.drawerClose, pressed && styles.pressed]}>
          <IconifyIcon color={INK} name="lucide:x" size={18} />
        </Pressable>
      </View>
      <Text style={styles.drawerSub}>{subtitle}</Text>
      <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} style={styles.options}>
        {options.map((o) => {
          const on = pick === o.key;
          return <Pressable accessibilityRole="radio" accessibilityState={{ checked: on }} key={o.key} onPress={() => setPick(o.key)}
            style={({ pressed }) => [styles.option, on && styles.optionOn, pressed && !on && styles.optionPressed]}>
            {o.avatar ? <View style={[styles.optionAvatar, { backgroundColor: o.avatar }]}><Text style={styles.optionAvatarText}>{o.label.split(' ').map((w) => w[0]).join('').slice(0, 2)}</Text></View>
              : <View style={[styles.optionIcon, on && { backgroundColor: '#FFFFFF' }]}><IconifyIcon color={INK} name={o.icon ?? 'lucide:circle'} size={17} /></View>}
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={styles.optionTitle}>{o.label}{o.key === initial ? <Text style={styles.optionCurrent}>  Current</Text> : null}</Text>
              {o.hint ? <Text numberOfLines={1} style={styles.optionHint}>{o.hint}</Text> : null}
            </View>
            <View style={[styles.radio, on && styles.radioOn]}>{on ? <View style={styles.radioDot} /> : null}</View>
          </Pressable>;
        })}
      </ScrollView>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: !ready }} disabled={!ready} onPress={() => close(() => onConfirm(pick!))}
        style={({ pressed }) => [styles.drawerBtn, !ready && styles.primaryOff, pressed && styles.pressed]}>
        <Text style={[styles.primaryText, !ready && { color: '#9A9A9F' }]}>{action}</Text>
      </Pressable>
    </Animated.View>
  </Modal>;
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
  screen: { backgroundColor: '#FFFFFF', flex: 1 },
  content: { alignSelf: 'center', maxWidth: 1244, paddingHorizontal: 16, width: '100%' },
  header: { alignItems: 'center', flexDirection: 'row', height: 56, justifyContent: 'space-between' },
  titleRow: { alignItems: 'center', flex: 1, flexDirection: 'row', marginRight: 130 },
  title: { ...t, flexShrink: 1, fontSize: 32, fontWeight: '800', letterSpacing: -1.2 },
  topBar: { left: 0, position: 'absolute', right: 0, top: 0 },
  barTitleWrap: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 4, marginRight: 12 },
  barTitle: { ...t, fontSize: 16, fontWeight: '700', letterSpacing: -0.3 },
  barSub: { ...t, color: MUTED, fontSize: 12, marginTop: 1 },
  headerActions: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  circle: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#EAEAEA', borderRadius: 17, borderWidth: 1, height: 34, justifyContent: 'center', width: 34 },
  circleOn: { backgroundColor: SURFACE, borderColor: SURFACE },
  filterDot: { backgroundColor: ACCENT, borderColor: '#FFFFFF', borderRadius: 5, borderWidth: 2, height: 10, position: 'absolute', right: -1, top: -1, width: 10 },
  avatar: { borderRadius: 17, height: 34, overflow: 'hidden', width: 34 },
  avatarFallback: { alignItems: 'center', backgroundColor: '#1D1D1F', borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
  avatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 12, fontWeight: '700' },
  pressed: { opacity: 0.6 },

  search: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 24, borderWidth: 1.5, flexDirection: 'row', gap: 10, height: 48, marginTop: 12, paddingLeft: 16, paddingRight: 12 },
  searchFocused: { backgroundColor: '#FFFFFF', borderColor: '#E2E2E6' },
  searchInput: { ...t, flex: 1, fontSize: 15.5, height: '100%', letterSpacing: -0.1, outlineStyle: 'none' } as object,
  searchClear: { alignItems: 'center', backgroundColor: '#B8B8B8', borderRadius: 9, height: 18, justifyContent: 'center', width: 18 },

  sectionHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10, marginTop: 22, paddingHorizontal: 2 },
  sectionTitle: { ...t, fontSize: 17, fontWeight: '650' as '600', letterSpacing: -0.3 },
  sectionMeta: { ...t, color: MUTED, fontSize: 13 },

  toast: {
    alignItems: 'center', alignSelf: 'center', backgroundColor: '#1D1D1F', borderRadius: 20, flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingVertical: 11, position: 'absolute',
    boxShadow: '0 8px 24px rgba(16,17,20,0.18)',
  } as object,
  toastText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13.5, fontWeight: '500' },

  menu: {
    backgroundColor: 'rgba(255,255,255,0.96)', borderRadius: 16, minWidth: 220, overflow: 'hidden', paddingVertical: 6, position: 'absolute',
    boxShadow: '0 4px 18px rgba(20,22,26,0.10), 0 1px 4px rgba(20,22,26,0.05)',
    ...Platform.select({ web: { backdropFilter: 'blur(12px)' }, default: {} }),
  } as object,
  menuItem: { alignItems: 'center', borderRadius: 10, flexDirection: 'row', gap: 12, height: 44, marginHorizontal: 6, paddingLeft: 12, paddingRight: 14 },
  menuItemPressed: { backgroundColor: 'rgba(20,21,24,0.04)' },
  menuText: { color: '#141518', flex: 1, fontFamily: Fonts.sans, fontSize: 15, letterSpacing: -0.1 },
  menuDivider: { backgroundColor: 'rgba(20,21,24,0.07)', height: StyleSheet.hairlineWidth, marginHorizontal: 14, marginVertical: 4 },

  scrim: { ...StyleSheet.absoluteFill, backgroundColor: '#0E0F11' } as object,
  dialogLayer: { alignItems: 'center', flex: 1, justifyContent: 'center', paddingHorizontal: 28 },
  dialogScrim: { backgroundColor: 'rgba(14,15,17,0.28)' },
  dialog: {
    backgroundColor: '#FFFFFF', borderRadius: 14, overflow: 'hidden', width: 270,
    ...Platform.select({ android: { elevation: 14 }, web: { boxShadow: '0 16px 40px rgba(20,22,26,0.14)' }, default: { shadowColor: '#14161A', shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.14, shadowRadius: 24 } }),
  } as object,
  dialogBody: { alignItems: 'center', paddingBottom: 16, paddingHorizontal: 18, paddingTop: 18 },
  dialogTitle: { color: '#141518', fontFamily: Fonts.sans, fontSize: 15, fontWeight: '600', letterSpacing: -0.4, textAlign: 'center' },
  dialogMessage: { color: '#7A7C78', fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 17, marginTop: 4, textAlign: 'center' },
  dialogActions: { borderTopColor: '#F0F0EE', borderTopWidth: 1, flexDirection: 'row' },
  dialogBtn: { alignItems: 'center', flex: 1, height: 44, justifyContent: 'center' },
  dialogBtnDivider: { borderLeftColor: '#F0F0EE', borderLeftWidth: 1 },
  dialogBtnPressed: { backgroundColor: '#F6F6F4' },
  dialogBtnText: { color: '#6B6D68', fontFamily: Fonts.sans, fontSize: 14, fontWeight: '500', letterSpacing: -0.2 },
  dialogBtnDanger: { color: '#D93D42', fontWeight: '600' },

  modalWrap: { alignItems: 'center', flex: 1, justifyContent: 'center', padding: 20 },
  modal: { backgroundColor: '#FFFFFF', borderCurve: 'continuous', borderRadius: 20, maxWidth: 340, padding: 18, paddingTop: 20, width: '100%', boxShadow: '0 12px 40px rgba(16,17,20,0.16)' } as object,
  modalTitle: { ...t, fontSize: 19, fontWeight: '700', letterSpacing: -0.4, marginBottom: 14, paddingHorizontal: 2 },
  modalActions: { flexDirection: 'row', gap: 8, marginTop: 14 },
  nameField: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 12, borderWidth: 1, flexDirection: 'row', gap: 10, height: 46, paddingHorizontal: 14 },
  nameFieldOn: { backgroundColor: '#FFFFFF', borderColor: '#E2E2E6' },
  nameInput: { ...t, flex: 1, fontSize: 15.5, height: '100%', letterSpacing: -0.1, outlineStyle: 'none' } as object,
  secondaryBtn: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 12, flex: 1, height: 44, justifyContent: 'center' },
  secondaryText: { ...t, fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
  primaryBtn: { alignItems: 'center', backgroundColor: '#25262B', borderRadius: 12, flex: 1, height: 44, justifyContent: 'center' },
  primaryOff: { backgroundColor: '#E4E4E7' },
  primaryText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },

  drawer: { backgroundColor: '#FFFFFF', borderCurve: 'continuous', borderRadius: 40, left: 8, paddingBottom: 18, paddingHorizontal: 20, position: 'absolute', right: 8, boxShadow: '0 12px 40px rgba(16,17,20,0.16)' } as object,
  grabberZone: { alignItems: 'center', height: 26, justifyContent: 'center', marginBottom: 2, marginHorizontal: -20 },
  grabber: { backgroundColor: '#E4E4E4', borderRadius: 3, height: 5, width: 38 },
  drawerHead: { alignItems: 'center', flexDirection: 'row', gap: 8, height: 40 },
  drawerTitle: { ...t, flex: 1, fontSize: 22, fontWeight: '700', letterSpacing: -0.6 },
  drawerClose: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
  drawerSub: { ...t, color: MUTED, fontSize: 14, lineHeight: 20, marginBottom: 12, marginTop: 2 },
  drawerBtn: { alignItems: 'center', backgroundColor: '#25262B', borderRadius: 28, height: 54, justifyContent: 'center', marginTop: 14 },
  options: { gap: 4, maxHeight: 360 },
  option: { alignItems: 'center', borderRadius: 18, flexDirection: 'row', gap: 12, paddingHorizontal: 10, paddingVertical: 10 },
  optionOn: { backgroundColor: SURFACE },
  optionPressed: { backgroundColor: '#FAFAFA' },
  optionIcon: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 19, height: 38, justifyContent: 'center', width: 38 },
  optionAvatar: { alignItems: 'center', borderRadius: 19, height: 38, justifyContent: 'center', width: 38 },
  optionAvatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13, fontWeight: '700' },
  optionTitle: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  optionCurrent: { color: MUTED, fontSize: 12.5, fontWeight: '500' },
  optionHint: { ...t, color: MUTED, fontSize: 12.5, marginTop: 2 },
  radio: { alignItems: 'center', borderColor: '#CFCFD4', borderRadius: 11, borderWidth: 1.5, height: 22, justifyContent: 'center', width: 22 },
  radioOn: { borderColor: INK },
  radioDot: { backgroundColor: INK, borderRadius: 6, height: 12, width: 12 },

  empty: { alignItems: 'center', paddingHorizontal: 24, paddingVertical: 56 },
  emptyIcon: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 28, height: 56, justifyContent: 'center', marginBottom: 14, width: 56 },
  emptyTitle: { ...t, fontSize: 17, fontWeight: '600' },
  emptyText: { ...t, color: MUTED, fontSize: 14, lineHeight: 20, marginTop: 4, textAlign: 'center' },
  emptyBtn: { backgroundColor: SURFACE, borderRadius: 20, marginTop: 16, paddingHorizontal: 18, paddingVertical: 10 },
  emptyBtnText: { ...t, fontSize: 14, fontWeight: '600' },
});
