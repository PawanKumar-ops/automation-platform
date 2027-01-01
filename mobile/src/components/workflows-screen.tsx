import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, BackHandler, Easing, Keyboard, PanResponder, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View, Share } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { router, useFocusEffect } from 'expo-router';
import Svg, { Circle, ClipPath, Defs, FeGaussianBlur, Filter, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuth } from '@/auth/auth-context';
import { foldersApi } from '@/auth/auth-api';
import { useToast } from '@/components/toast';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/auth/query-client';
import { BOTTOM_NAV_SPACE, BottomNav } from '@/components/bottom-nav';
import { IconifyIcon } from '@/components/iconify-icon';
import { Fonts } from '@/constants/theme';

type Icon = `${string}:${string}`;
type Paper = 'white' | 'yellow' | 'red';
type Scope = 'personal' | 'team' | 'shared';
type Folder = { id: string; name: string; count: number; owner: string; ownerColor: string; apps: Icon[]; papers: Paper[]; scope: Scope; pinned?: boolean };

const INK = '#111111';
const SURFACE = '#F5F5F5';
const MUTED = '#8A8A8A';
const NATIVE = Platform.OS !== 'web';
// Android paints the selection with this color as-is, so keep it a soft tint instead of solid ink.
const SELECTION = Platform.OS === 'android' ? 'rgba(47,107,234,0.26)' : INK;
function folderPaperStyle(id: string, count: number, coverVariant?: 'white' | 'yellow'): Paper[] {
  if (count > 2) return ['red', 'yellow', 'white'];
  if (coverVariant) return coverVariant === 'yellow' ? ['white', 'yellow'] : ['white', 'white'];
  // Folder ids are random, so this gives each new folder a stable, random-looking cover.
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) % 2 ? ['white', 'yellow'] : ['white', 'white'];
}
const SCOPES: { key: Scope | 'all'; label: string; hint: string; icon: Icon }[] = [
  { key: 'all', label: 'All folders', hint: 'Everything you can access', icon: 'lucide:layout-grid' },
  { key: 'personal', label: 'Personal', hint: 'Folders you created', icon: 'lucide:user' },
  { key: 'team', label: 'Team', hint: 'Shared across your workspace', icon: 'lucide:users' },
  { key: 'shared', label: 'Shared with me', hint: 'Owned by other people', icon: 'lucide:share-2' },
];


export function WorkflowsScreen() {
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const { width } = useWindowDimensions();
  const blurTarget = useRef<View>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [search, setSearch] = useState('');
  const [focused, setFocused] = useState(false);
  const searchRef = useRef<TextInput>(null);
  const touchInSearch = useRef(false);
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidHide', () => { searchRef.current?.blur(); setFocused(false); });
    return () => sub.remove();
  }, []);
  const blurSearch = () => {
    if (touchInSearch.current) { touchInSearch.current = false; return; }
    if (!focused && !searchRef.current?.isFocused()) return;
    searchRef.current?.blur(); Keyboard.dismiss(); setFocused(false);
  };

  const queryClient = useQueryClient();
  const folderQueryKey = useMemo(() => queryKeys.folders(user?.id), [user?.id]);
  const folderQuery = useQuery({ queryKey: folderQueryKey, queryFn: foldersApi.list, enabled: Boolean(user?.id) });
  const folderRows = folderQuery.data ?? [];
  const loading = folderQuery.isLoading;
  useEffect(() => { if (folderQuery.error) toast.error('Could not load folders'); }, [folderQuery.error, toast]);
  useFocusEffect(useCallback(() => { void queryClient.refetchQueries({ queryKey: folderQueryKey, stale: true }, { cancelRefetch: false }); }, [queryClient, folderQueryKey]));
  const all = useMemo(() => (folderQuery.data ?? []).map((folder) => ({ id: folder.id, name: folder.name, count: folder.workflowCount, owner: folder.teamId ? 'Team' : (user?.name || 'You'), ownerColor: folder.teamId ? '#2F54C8' : '#8A8A8A', apps: folder.previewIcons ?? [], papers: folderPaperStyle(folder.id, folder.workflowCount, folder.coverVariant), scope: folder.teamId ? 'team' : 'personal' } as Folder)), [folderQuery.data, user?.name]);
  const createFolder = useMutation({
    mutationFn: ({ name, coverVariant }: { name: string; coverVariant: 'white' | 'yellow' }) => foldersApi.create(name, coverVariant),
    onMutate: async ({ name, coverVariant }) => {
      await queryClient.cancelQueries({ queryKey: folderQueryKey });
      const previous = queryClient.getQueryData(folderQueryKey);
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      queryClient.setQueryData(folderQueryKey, (current: typeof folderRows | undefined) => [...(current ?? []), { id: tempId, name, teamId: null, workflowCount: 0, coverVariant, previewIcons: [] }]);
      return { previous, tempId };
    },
    onSuccess: (created, _variables, context) => {
      queryClient.setQueryData(folderQueryKey, (current: typeof folderRows | undefined) => current?.map((folder) => folder.id === context?.tempId ? created : folder));
      toast.success('Folder created');
    },
    onError: (_error, _name, context) => { queryClient.setQueryData(folderQueryKey, context?.previous); toast.error('Could not create folder'); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: folderQueryKey }),
  });
  const renameFolder = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => foldersApi.rename(id, name),
    onMutate: async ({ id, name }) => {
      await queryClient.cancelQueries({ queryKey: folderQueryKey });
      const previous = queryClient.getQueryData(folderQueryKey);
      queryClient.setQueryData(folderQueryKey, (current: typeof folderRows | undefined) => current?.map((folder) => folder.id === id ? { ...folder, name } : folder));
      return { previous };
    },
    onError: (_error, _variables, context) => { queryClient.setQueryData(folderQueryKey, context?.previous); toast.error('Could not rename folder'); },
    onSuccess: () => toast.success('Folder renamed'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: folderQueryKey }),
  });
  const deleteFolders = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => foldersApi.remove(id))),
    onMutate: async (ids) => {
      await queryClient.cancelQueries({ queryKey: folderQueryKey });
      const previous = queryClient.getQueryData(folderQueryKey);
      queryClient.setQueryData(folderQueryKey, (current: typeof folderRows | undefined) => current?.filter((folder) => !ids.includes(folder.id)));
      return { previous, ids };
    },
    onError: (_error, _ids, context) => { queryClient.setQueryData(folderQueryKey, context?.previous); toast.error('Could not delete folder'); },
    onSuccess: (_data, ids) => toast.success(`Deleted ${ids.length} ${ids.length === 1 ? 'folder' : 'folders'}`),
    onSettled: (_data, _error, _ids, context) => {
      for (const id of context?.ids ?? []) void queryClient.invalidateQueries({ queryKey: queryKeys.folderWorkflows(user?.id, id) });
      void queryClient.invalidateQueries({ queryKey: folderQueryKey });
    },
  });
  const [scope, setScope] = useState<Scope | 'all'>('all');
  const [sheet, setSheet] = useState<'create' | 'filter' | 'actions' | 'rename' | 'delete' | 'info' | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selecting = selected.size > 0;
  const toggle = (id: string) => setSelected((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const clearSelection = () => setSelected(new Set());
  useEffect(() => {
    if (!selecting) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { setSelected(new Set()); return true; });
    return () => sub.remove();
  }, [selecting]);
  // Back (when nothing is selected) returns to the home page instead of closing the app.
  useFocusEffect(useCallback(() => {
    if (selecting) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { router.dismissTo('/dashboard'); return true; });
    return () => sub.remove();
  }, [selecting]));
  const topPad = Math.max(insets.top, 16);
  const barH = topPad + 54;
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
  const bigFade = scrollY.interpolate({ inputRange: [0, 34], outputRange: [1, 0], extrapolate: 'clamp' });
  const barFade = scrollY.interpolate({ inputRange: [22, 52], outputRange: [0, 1], extrapolate: 'clamp' });
  const barTitleY = scrollY.interpolate({ inputRange: [22, 52], outputRange: [6, 0], extrapolate: 'clamp' });
  const initials = user?.name?.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || 'U';
  const q = search.trim().toLowerCase();
  const scoped = scope === 'all' ? all : all.filter((f) => f.scope === scope);
  const countLabel = `${scoped.length} ${scoped.length === 1 ? 'folder' : 'folders'}`;
  const folders = (q ? scoped.filter((f) => f.name.toLowerCase().includes(q) || f.owner.toLowerCase().includes(q)) : scoped)
    .slice().sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  const picked = all.filter((f) => selected.has(f.id));
  const allSelected = folders.length > 0 && folders.every((f) => selected.has(f.id));
  const title = selecting ? `${selected.size} selected` : 'Workflows';
  const share = (list: Folder[]) => { void Share.share({ message: list.map((f) => `${f.name} (${f.count} workflows)`).join('\n') }).catch(() => undefined); };
  const menuItems: MenuItem[] = picked.length === 1 ? [
    { label: 'View info', icon: 'lucide:info', onPress: () => setSheet('info') },
    { label: 'Rename', icon: 'lucide:pencil', onPress: () => setSheet('rename') },
    { label: 'Share', icon: 'lucide:share', onPress: () => share(picked) },
    { label: 'Delete', icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setSheet('delete') },
  ] : [
    { label: 'Share', icon: 'lucide:share', onPress: () => share(picked) },
    { label: `Delete ${picked.length} folders`, icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setSheet('delete') },
  ];
  const cardW = (Math.min(width, 1244) - 32 - 14) / 2;

  return (
    <View onTouchStart={blurSearch} style={styles.screen}>
      <BlurTargetView ref={blurTarget} style={styles.screen}>
        <Animated.FlatList contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 10) + BOTTOM_NAV_SPACE + 8, paddingTop: Math.max(insets.top, 16) }}
          keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" onScroll={onScroll} onScrollBeginDrag={blurSearch} scrollEventThrottle={16} showsVerticalScrollIndicator={false}
          data={folders} numColumns={2} columnWrapperStyle={[styles.content, styles.grid]}
          initialNumToRender={4} maxToRenderPerBatch={3} windowSize={5}
          keyExtractor={(item) => item.id}
          renderItem={({ item: f }) => <FolderCard folder={f} key={f.id} onLongPress={() => { blurSearch(); toggle(f.id); }}
                onPress={() => {
                  if (selecting) { toggle(f.id); return; }
                  router.push({ pathname: '/folder/[id]', params: { id: f.id, name: f.name, owner: f.owner, apps: f.apps.join(','), count: String(f.count) } });
                }} selected={selected.has(f.id)} selecting={selecting} width={cardW} />}
          ListHeaderComponent={
          <View style={styles.content}>
            <View style={styles.header}>
              <Animated.Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { opacity: bigFade }]}>{title}</Animated.Text>
            </View>

            <Pressable onPress={() => searchRef.current?.focus()} onPressIn={() => setFocused(true)}
              onTouchStart={() => { touchInSearch.current = true; setFocused(true); }} style={[styles.search, focused && styles.searchFocused]}>
              <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:search" size={18} />
              <TextInput accessibilityLabel="Search folders" autoCorrect={false} onBlur={() => setFocused(false)} onChangeText={setSearch} onFocus={() => setFocused(true)}
                placeholder="Search folders" placeholderTextColor="#9A9A9A" ref={searchRef} returnKeyType="search" cursorColor={INK} selectionColor={SELECTION} style={styles.searchInput} value={search} />
              {search ? <Pressable accessibilityLabel="Clear search" hitSlop={10} onPress={() => setSearch('')} style={styles.searchClear}>
                <IconifyIcon color="#FFFFFF" name="lucide:x" size={11} />
              </Pressable> : null}
            </Pressable>

          </View>}
          ListEmptyComponent={<View style={styles.content}>
            {loading ? <View style={styles.empty}><Text style={styles.emptyText}>Loading folders…</Text></View> : <View style={styles.empty}>
              <Text style={styles.emptyTitle}>No folders found</Text>
              <Text style={styles.emptyText}>{q ? 'Try another name or owner.' : 'Nothing here yet for this filter.'}</Text>
              {scope !== 'all' ? <Pressable onPress={() => setScope('all')} style={({ pressed }) => [styles.emptyBtn, pressed && styles.pressed]}>
                <Text style={styles.emptyBtnText}>Show all folders</Text>
              </Pressable> : null}
            </View>}
          </View>}
        />
      </BlurTargetView>

      {/* Pinned top bar: frosted backdrop + compact title fade in once the large title scrolls away. */}
      <View pointerEvents="box-none" style={[styles.topBar, { height: barH }]}>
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
        <View pointerEvents="box-none" style={[styles.content, styles.header, { marginTop: topPad }]}>
          <Animated.View pointerEvents="none" style={{ opacity: barFade, transform: [{ translateY: barTitleY }] }}>
            <Text numberOfLines={1} style={styles.barTitle}>{title}</Text>
            <Text numberOfLines={1} style={styles.barSub}>{selecting ? `of ${folders.length} folders` : countLabel}</Text>
          </Animated.View>
              {selecting ? <View style={styles.headerActions}>
                <Pressable accessibilityLabel={`Delete ${selected.size} selected`} accessibilityRole="button" onPress={() => setSheet('delete')} style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
                  <IconifyIcon color="#D93D42" name="lucide:trash-2" size={17} />
                </Pressable>
                <Pressable accessibilityLabel={allSelected ? 'Deselect all' : 'Select all'} accessibilityRole="button"
                  onPress={() => (allSelected ? clearSelection() : setSelected(new Set(folders.map((f) => f.id))))}
                  style={({ pressed }) => [styles.circle, allSelected && styles.circleOn, pressed && styles.pressed]}>
                  <IconifyIcon color={INK} name="lucide:check-check" size={18} />
                </Pressable>
                <Pressable accessibilityLabel="More actions" accessibilityRole="button" onPress={() => setSheet('actions')} style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
                  <IconifyIcon color={INK} name="lucide:ellipsis" size={18} />
                </Pressable>
              </View> : <View style={styles.headerActions}>
                <Pressable accessibilityLabel="New folder" accessibilityRole="button" onPress={() => setSheet('create')} style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
                  <IconifyIcon color={INK} name="lucide:folder-plus" size={17} />
                </Pressable>
                <Pressable accessibilityLabel={scope === 'all' ? 'Filter folders' : 'Filter folders, 1 applied'} accessibilityRole="button" onPress={() => setSheet('filter')}
                  style={({ pressed }) => [styles.circle, scope !== 'all' && styles.circleOn, pressed && styles.pressed]}>
                  <IconifyIcon color={INK} name="lucide:list-filter" size={18} />
                  {scope !== 'all' ? <View pointerEvents="none" style={styles.filterDot} /> : null}
                </Pressable>
                <Pressable accessibilityLabel="Open settings" accessibilityRole="button" onPress={() => router.push('/settings')} style={({ pressed }) => [styles.avatar, pressed && styles.pressed]}>
                  {user?.avatarUrl && !avatarFailed
                    ? <Image contentFit="cover" onError={() => setAvatarFailed(true)} source={{ uri: user.avatarUrl }} style={styles.avatar} />
                    : <View style={styles.avatarFallback}><Text style={styles.avatarText}>{initials}</Text></View>}
                </Pressable>
              </View>}
        </View>
      </View>
      <BottomNav blurTarget={blurTarget} initial="workflows" />
      {sheet === 'actions' && picked.length ? <ActionMenu items={menuItems} onClose={() => setSheet(null)} /> : null}
      {sheet === 'rename' && picked.length === 1 ? <CreateFolderModal action="Rename" existing={all.filter((f) => f.id !== picked[0].id).map((f) => f.name)} initial={picked[0].name}
        onClose={() => setSheet(null)} onCreate={(name) => { renameFolder.mutate({ id: picked[0].id, name }); clearSelection(); }} title="Rename folder" /> : null}
      {sheet === 'delete' && picked.length ? <ConfirmModal action="Delete" onClose={() => setSheet(null)}
        onConfirm={() => { deleteFolders.mutate(picked.map((folder) => folder.id)); clearSelection(); }}
        message={picked.length === 1 ? `All ${picked[0].count} workflows in “${picked[0].name}” will be deleted. Any running workflows will pause first. This can’t be undone.` : `All workflows in these ${picked.length} folders will be deleted. Any running workflows will pause first. This can’t be undone.`}
        title={picked.length === 1 ? 'Delete folder?' : `Delete ${picked.length} folders?`} /> : null}
      {sheet === 'info' && picked.length === 1 ? <InfoDrawer folder={picked[0]} onClose={() => setSheet(null)} onRename={() => setSheet('rename')} onShare={() => share(picked)} /> : null}
      {sheet === 'create' ? <CreateFolderModal existing={all.map((f) => f.name)} onClose={() => setSheet(null)} onCreate={(name) => {
        createFolder.mutate({ name, coverVariant: Math.random() < 0.5 ? 'white' : 'yellow' });
        if (scope !== 'all' && scope !== 'personal') setScope('all');
        setSearch('');
      }} /> : null}
      {sheet === 'filter' ? <FilterMenu onClose={() => setSheet(null)} onSelect={setScope} value={scope} /> : null}
    </View>
  );
}

function CreateFolderModal({ existing, onCreate, onClose, title = 'New folder', action = 'Create', initial = '' }: {
  existing: string[]; onCreate: (name: string) => void; onClose: () => void; title?: string; action?: string; initial?: string;
}) {
  const anim = useRef(new Animated.Value(0)).current;
  // Snapshot names on open so the folder we just created never counts as a duplicate while closing.
  const [names] = useState(() => existing.map((n) => n.toLowerCase()));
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
  const taken = names.includes(trimmed.toLowerCase());
  const valid = trimmed.length > 0 && !taken && trimmed !== initial;
  const submit = () => { if (!valid || closing.current) return; onCreate(trimmed); close(); };
  return <Modal animationType="none" onRequestClose={close} statusBarTranslucent transparent visible>
    <Animated.View style={[styles.scrim, { opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.38] }) }]} />
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.modalWrap}>
      <Pressable accessibilityLabel="Close" onPress={close} style={StyleSheet.absoluteFill} />
      <Animated.View accessibilityViewIsModal style={[styles.modal, { opacity: anim, transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }] }]}>
        <Text accessibilityRole="header" style={styles.modalTitle}>{title}</Text>
        <View style={[styles.nameField, focused && styles.nameFieldOn, taken && styles.nameFieldError]}>
          <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:folder" size={18} />
          <TextInput accessibilityLabel="Folder name" autoFocus maxLength={40} selectTextOnFocus={!!initial} onBlur={() => setFocused(false)} onChangeText={setName} onFocus={() => setFocused(true)}
            onSubmitEditing={submit} placeholder="Folder name" placeholderTextColor="#9A9A9A" returnKeyType="done" cursorColor={INK} selectionColor={SELECTION} style={styles.nameInput} value={name} />
        </View>
        {taken ? <Text style={styles.fieldError}>A folder with this name already exists.</Text> : null}
        <View style={styles.modalActions}>
          <Pressable accessibilityRole="button" onPress={close} style={({ pressed }) => [styles.textBtn, pressed && styles.pressed]}>
            <Text style={styles.textBtnLabel}>Cancel</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityState={{ disabled: !valid }} disabled={!valid} onPress={submit}
            style={({ pressed }) => [styles.createBtn, !valid && styles.createOff, pressed && styles.pressed]}>
            <Text style={[styles.createLabel, !valid && { color: '#9A9A9F' }]}>{action}</Text>
          </Pressable>
        </View>
      </Animated.View>
    </KeyboardAvoidingView>
  </Modal>;
}

type MenuItem = { label: string; icon: Icon; onPress: () => void; destructive?: boolean; divider?: boolean };

function useModalAnim() {
  const anim = useRef(new Animated.Value(0)).current;
  const closing = useRef(false);
  useEffect(() => {
    Animated.spring(anim, { toValue: 1, damping: 22, stiffness: 300, mass: 0.8, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = (done: () => void) => {
    if (closing.current) return;
    closing.current = true;
    Animated.timing(anim, { toValue: 0, duration: 150, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(done);
  };
  return { anim, close };
}

function CenterModal({ anim, onDismiss, children }: { anim: Animated.Value; onDismiss: () => void; children: React.ReactNode }) {
  return <Modal animationType="none" onRequestClose={onDismiss} statusBarTranslucent transparent visible>
    <Animated.View style={[styles.scrim, { opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.38] }) }]} />
    <View style={styles.modalWrap}>
      <Pressable accessibilityLabel="Close" onPress={onDismiss} style={StyleSheet.absoluteFill} />
      <Animated.View accessibilityViewIsModal style={[styles.modal, { opacity: anim, transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }] }]}>
        {children}
      </Animated.View>
    </View>
  </Modal>;
}

/** Same small centred confirmation dialog as the workflow canvas. */
function ConfirmModal({ title, message, action, onConfirm, onClose }: { title: string; message: string; action: string; onConfirm: () => void; onClose: () => void }) {
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(anim, { toValue: 1, duration: 200, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start();
  }, [anim]);
  const leaveThen = (fn: () => void) =>
    Animated.timing(anim, { toValue: 0, duration: 150, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(() => fn());
  const actions = [
    { label: 'Cancel', onPress: onClose, danger: false },
    { label: action, onPress: () => { onConfirm(); onClose(); }, danger: true },
  ];
  return <Modal animationType="none" onRequestClose={() => leaveThen(onClose)} statusBarTranslucent transparent visible>
    <View style={styles.dialogLayer}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.dialogScrim, { opacity: anim }]}>
        <Pressable accessibilityLabel="Dismiss" onPress={() => leaveThen(onClose)} style={{ flex: 1 }} />
      </Animated.View>
      <Animated.View accessibilityRole="alert"
        style={[styles.dialog, { opacity: anim, transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }] }]}>
        <View style={styles.dialogBody}>
          <Text style={styles.dialogTitle}>{title}</Text>
          <Text style={styles.dialogMessage}>{message}</Text>
        </View>
        <View style={styles.dialogActions}>
          {actions.map((a, i) => <Pressable key={a.label} onPress={() => leaveThen(a.onPress)}
            style={({ pressed }) => [styles.dialogBtn, i > 0 && styles.dialogBtnDivider, pressed && styles.dialogBtnPressed]}>
            <Text numberOfLines={1} style={[styles.dialogBtnText, a.danger && styles.dialogBtnTextStrong, a.danger && styles.dialogBtnTextDanger]}>{a.label}</Text>
          </Pressable>)}
        </View>
      </Animated.View>
    </View>
  </Modal>;
}

const SCOPE_LABEL: Record<Scope, string> = { personal: 'Personal', team: 'Team', shared: 'Shared with you' };

const FOLDER_META: Record<string, { created: string; updated: string; active: number }> = {
  marketing: { created: 'Mar 4, 2026', updated: 'Today, 9:42 AM', active: 3 },
  social: { created: 'Jan 18, 2026', updated: 'Yesterday', active: 9 },
  sales: { created: 'Feb 2, 2026', updated: 'Sep 12, 2026', active: 4 },
  ops: { created: 'Apr 21, 2026', updated: 'Sep 9, 2026', active: 1 },
  dev: { created: 'Nov 30, 2025', updated: 'Sep 14, 2026', active: 5 },
  ai: { created: 'Jun 7, 2026', updated: 'Sep 15, 2026', active: 2 },
};

/** Bottom drawer with a folder's details: artwork, name and a quiet list of facts. */
function InfoDrawer({ folder, onClose, onRename, onShare }: { folder: Folder; onClose: () => void; onRename: () => void; onShare: () => void }) {
  const insets = useSafeAreaInsets();
  const { width: screenW, height: screenH } = useWindowDimensions();
  const anim = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(anim, { toValue: 1, damping: 22, stiffness: 220, mass: 0.9, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = (then?: () => void) =>
    Animated.timing(anim, { toValue: 0, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(() => { onClose(); then?.(); });
  // Same drag-to-dismiss handle as the History drawers.
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, g) => g.dy > 4,
    onPanResponderMove: (_, g) => drag.setValue(Math.max(0, g.dy)),
    onPanResponderRelease: (_, g) => {
      if (g.dy > 110 || g.vy > 0.8) Animated.timing(drag, { toValue: 900, duration: 200, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start(onClose);
      else Animated.spring(drag, { toValue: 0, damping: 20, stiffness: 300, useNativeDriver: NATIVE }).start();
    },
  })).current;
  const meta = FOLDER_META[folder.id] ?? { created: 'Today', updated: 'Just now', active: 0 };
  const rows: { icon: Icon; label: string; value: string; sub?: string; chevron?: boolean }[] = [
    { icon: 'ph:user-circle-fill', label: 'Owner', value: folder.owner, sub: folder.scope === 'personal' ? 'Only you' : folder.scope === 'team' ? 'Acme workspace' : 'Shared with you' },
    { icon: 'ph:lock-simple-fill', label: 'Access', value: SCOPE_LABEL[folder.scope] },
    { icon: 'ph:tree-structure-fill', label: 'Workflows', value: `${folder.count} total`, sub: `${meta.active} active` },
    { icon: 'ph:calendar-blank-fill', label: 'Created', value: meta.created },
    { icon: 'ph:clock-fill', label: 'Last Updated', value: meta.updated },
    { icon: 'ph:push-pin-fill', label: 'Pinned', value: folder.pinned ? 'Pinned to top' : 'Not pinned', chevron: true },
  ];
  const art = Math.min((screenW - 16) * 0.46, 220);
  const sheetH = Math.min(screenH * 0.74, screenH - insets.top - 40);
  return <Modal animationType="none" onRequestClose={() => close()} statusBarTranslucent transparent visible>
    <Animated.View style={[styles.scrim, { opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.42] }) }]}>
      <Pressable accessibilityLabel="Close" onPress={() => close()} style={{ flex: 1 }} />
    </Animated.View>
    <Animated.View style={[styles.drawer, { bottom: Math.max(insets.bottom, 8), height: sheetH, transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [900, 0] }) }, { translateY: drag }] }]}>
      <View {...pan.panHandlers} accessibilityHint="Drag down to close" style={styles.grabberZone}><View style={styles.grabber} /></View>
      <View style={styles.infoTop}>
        <Pressable accessibilityLabel="Share folder" hitSlop={8} onPress={() => close(onShare)} style={({ pressed }) => [styles.infoRound, pressed && styles.pressed]}>
          <IconifyIcon color={INK} name="lucide:share" size={17} />
        </Pressable>
        <View style={{ height: art * 1.11, width: art }}>
          <FolderArt id={`info-${folder.id}`} papers={folder.papers} width={art} />
          <Text numberOfLines={1} style={[styles.owner, { color: folder.ownerColor, maxWidth: art - 70 }]}>{folder.owner}</Text>
          <View style={styles.logos}>
            {folder.apps.slice(0, 2).map((icon, i) => <IconifyIcon key={`${icon}-${i}`} name={icon} size={22} />)}
          </View>
        </View>
        <Pressable accessibilityLabel="Close" hitSlop={8} onPress={() => close()} style={({ pressed }) => [styles.infoRound, pressed && styles.pressed]}>
          <IconifyIcon color={INK} name="lucide:x" size={18} />
        </Pressable>
      </View>

      <Pressable accessibilityHint="Rename folder" accessibilityRole="button" onPress={() => close(onRename)} style={styles.infoNameRow}>
        <Text accessibilityRole="header" numberOfLines={1} style={styles.infoName}>{folder.name}</Text>
        <IconifyIcon color="#A3A3A8" name="lucide:square-pen" size={19} />
      </Pressable>

      <View style={styles.infoRows}>
        {rows.map((r, i) => <View key={r.label} style={[styles.infoRow, { flex: 1 }, i < rows.length - 1 && styles.infoRowBorder]}>
          <View style={styles.infoLeft}>
            <IconifyIcon color="#A9A9AE" name={r.icon} size={17} />
            <Text numberOfLines={1} style={styles.infoLabel}>{r.label}</Text>
          </View>
          <View style={styles.infoRight}>
            <View style={{ alignItems: 'flex-end', flexShrink: 1 }}>
              <Text numberOfLines={1} style={styles.infoValue}>{r.value}</Text>
              {r.sub ? <Text numberOfLines={1} style={styles.infoSubValue}>{r.sub}</Text> : null}
            </View>
            {r.chevron ? <IconifyIcon color="#9A9A9F" name="lucide:chevron-right" size={15} /> : null}
          </View>
        </View>)}
      </View>
    </Animated.View>
  </Modal>;
}

/** Selection actions, in the same frosted dropdown style as the filter menu. */
function ActionMenu({ items, onClose }: { items: MenuItem[]; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(anim, { damping: 20, mass: 0.7, stiffness: 320, toValue: 1, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = (then?: () => void) =>
    Animated.timing(anim, { duration: 120, easing: Easing.in(Easing.quad), toValue: 0, useNativeDriver: NATIVE }).start(() => { onClose(); then?.(); });
  return <Modal animationType="none" onRequestClose={() => close()} transparent visible>
    <Pressable accessibilityLabel="Close menu" onPress={() => close()} style={StyleSheet.absoluteFill} />
    <Animated.View style={[styles.menu, { top: Math.max(insets.top, 16) + 52, opacity: anim, transform: [
      { translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-10, 0] }) },
      { scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) },
    ] }]}>
      {Platform.OS === 'ios' ? <BlurView intensity={40} style={StyleSheet.absoluteFill} tint="light" /> : null}
      {items.map((o) => <View key={o.label}>
        {o.divider ? <View style={styles.menuDivider} /> : null}
        <Pressable accessibilityRole="menuitem" onPress={() => close(o.onPress)} style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}>
          <IconifyIcon color={o.destructive ? '#D93D42' : '#141518'} name={o.icon} size={19} />
          <Text style={[styles.menuText, o.destructive && { color: '#D93D42' }]}>{o.label}</Text>
        </Pressable>
      </View>)}
    </Animated.View>
  </Modal>;
}

/** Frosted dropdown matching the Activity page filter menu; closes on any outside tap. */
function FilterMenu({ value, onSelect, onClose }: { value: Scope | 'all'; onSelect: (s: Scope | 'all') => void; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(anim, { damping: 20, mass: 0.7, stiffness: 320, toValue: 1, useNativeDriver: NATIVE }).start();
  }, [anim]);
  const close = (then?: () => void) =>
    Animated.timing(anim, { duration: 120, easing: Easing.in(Easing.quad), toValue: 0, useNativeDriver: NATIVE }).start(() => { onClose(); then?.(); });
  return <Modal animationType="none" onRequestClose={() => close()} transparent visible>
    <Pressable accessibilityLabel="Close menu" onPress={() => close()} style={StyleSheet.absoluteFill} />
    <Animated.View style={[styles.menu, { top: Math.max(insets.top, 16) + 52, opacity: anim, transform: [
      { translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-10, 0] }) },
      { scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) },
    ] }]}>
      {Platform.OS === 'ios' ? <BlurView intensity={40} style={StyleSheet.absoluteFill} tint="light" /> : null}
      {SCOPES.map((o) => {
        const active = o.key === value;
        return <Pressable accessibilityRole="menuitem" accessibilityState={{ selected: active }} key={o.key} onPress={() => close(() => onSelect(o.key))}
          style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}>
          <IconifyIcon color="#141518" name={o.icon} size={19} />
          <Text style={styles.menuText}>{o.label}</Text>
          {active ? <IconifyIcon color="#141518" name="lucide:check" size={16} /> : null}
        </Pressable>;
      })}
    </Animated.View>
  </Modal>;
}

// Folder artwork in a 200 x 222 viewBox; the front has a soft raised tab on the left.
const FRONT_PATH = 'M0,70 Q0,50 20,50 L68,50 C82,50 84,70 98,70 L176,70 Q200,70 200,94 L200,194 Q200,222 172,222 L28,222 Q0,222 0,194 Z';
const PAPER_PATH = 'M10,0 L71,0 L97,26 L97,100 Q97,110 87,110 L10,110 Q0,110 0,100 L0,10 Q0,0 10,0 Z';
const FOLD_PATH = 'M71,0 L71,16 Q71,26 81,26 L97,26 Z';
const PAPER_COLORS: Record<Paper, { fill: string; fold: string; line: string; edge: string }> = {
  white: { fill: '#FFFFFF', fold: '#ECECEF', line: '#ECECEF', edge: '#DADADF' },
  yellow: { fill: '#FCDB76', fold: '#F2C043', line: '#E8B62E', edge: '#E3B955' },
  red: { fill: '#F8B6B1', fold: '#F0A39C', line: 'rgba(160,40,30,0.14)', edge: '#EFA49D' },
};
type Placed = { kind: Paper; x: number; y: number; rot: number };
function placements(papers: Paper[]): Placed[] {
  // A small sheet always sits on the left (the one carrying the green check).
  const base: Placed = { kind: 'white', x: 14, y: 26, rot: -4 };
  if (papers.length >= 3) return [{ kind: papers[0], x: 10, y: 28, rot: -8 }, { kind: papers[1], x: 52, y: 4, rot: -2 }, { kind: papers[2], x: 94, y: 22, rot: 9 }];
  if (papers.length === 2) return [{ ...base, kind: papers[0] }, { kind: papers[1], x: 60, y: 8, rot: 8 }];
  return [base, papers[0] === 'yellow' ? { kind: 'yellow', x: 58, y: 6, rot: 0 } : { kind: papers[0], x: 68, y: 12, rot: 6 }];
}

function PaperArt({ p, glyph }: { p: Placed; glyph: boolean }) {
  const c = PAPER_COLORS[p.kind];
  return (
    <G transform={`translate(${p.x} ${p.y}) rotate(${p.rot} 44 52)`}>
      <Path d={PAPER_PATH} fill={c.fill} stroke={c.edge} strokeLinejoin="round" strokeWidth={0.9} />
      <Path d={FOLD_PATH} fill={c.fold} stroke={c.edge} strokeLinejoin="round" strokeWidth={0.9} />
      {glyph && p.kind === 'white' ? <Path d="M21,13 L15,19 L21,25" fill="none" stroke="#9E9EA4" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} /> : null}
      {glyph && p.kind === 'yellow' ? <G>
 <Circle cx={18} cy={17} fill="#C1961F" r={8} />
        <Path d="M14.2,17.2 L17,20 L21.8,14.6" fill="none" stroke="#F6D274" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
      </G> : null}
      {glyph && p.kind === 'red' ? <G>
        <Path d="M18,10 L25,23 L11,23 Z" fill="#E5463C" strokeLinejoin="round" />
        <Path d="M18,14.5 L18,18" stroke="#FFFFFF" strokeLinecap="round" strokeWidth={1.6} />
      </G> : null}
      <Path d="M22,49 L77,49 M28,59 L64,59" stroke={c.line} strokeLinecap="round" strokeWidth={4.5} />
    </G>
  );
}

export function FolderArt({ id, papers, width }: { id: string; papers: Paper[]; width: number }) {
  const placed = placements(papers);
  const clip = `front-${id}`;
  const blur = `blur-${id}`;
  const glass = `glass-${id}`;
  return (
    <Svg height={width * 1.11} viewBox="0 0 200 222" width={width}>
      <Defs>
        <ClipPath id={clip}><Path d={FRONT_PATH} /></ClipPath>
        <Filter height="160%" id={blur} width="160%" x="-30%" y="-30%"><FeGaussianBlur stdDeviation={9} /></Filter>
        <LinearGradient id={glass} x1="0" x2="0" y1="0" y2="1">
          <Stop offset="0" stopColor="#F6F6F8" stopOpacity={0.78} />
          <Stop offset="1" stopColor="#EFEFF2" stopOpacity={0.96} />
        </LinearGradient>
      </Defs>
      {placed.map((p, i) => <PaperArt glyph={i > 0 || papers.length >= 3} key={i} p={p} />)}
      {papers.length < 3 ? <><Circle cx={31} cy={44} fill="#2DD55B" r={8} />
      <Path d="M27.3,44.2 L30,47 L34.8,41.4" fill="none" stroke="#FFFFFF" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} /></> : null}
      {/* Frosted glass: a blurred copy of the papers, seen through the front. */}
      <G clipPath={`url(#${clip})`}>
        <Rect fill="#F4F4F6" height={222} width={200} />
        <G filter={`url(#${blur})`}>{placed.map((p, i) => <PaperArt glyph={false} key={i} p={p} />)}</G>
      </G>
      <Path d={FRONT_PATH} fill={`url(#${glass})`} />
    </Svg>
  );
}

function FolderCard({ folder, width, selecting, selected, onPress, onLongPress }: {
  folder: Folder; width: number; selecting: boolean; selected: boolean; onPress: () => void; onLongPress: () => void;
}) {
  return (
    <Pressable accessibilityHint={selecting ? undefined : 'Long press to select'} accessibilityLabel={`${folder.name}, ${folder.count} workflows, owned by ${folder.owner}`}
      accessibilityRole={selecting ? 'checkbox' : 'button'} accessibilityState={selecting ? { checked: selected } : undefined}
      delayLongPress={320} onLongPress={onLongPress} onPress={onPress} style={{ width }}>
      <View style={{ height: width * 1.11, width }}>
        <FolderArt id={folder.id} papers={folder.papers} width={width} />
        <Text ellipsizeMode="tail" numberOfLines={1}
          style={[styles.owner, { color: folder.ownerColor, maxWidth: width - 14 - 15 - 12 - Math.min(folder.apps.length, 2) * 30 }]}>{folder.owner}</Text>
        <View style={styles.logos}>
          {folder.apps.slice(0, 2).map((icon, i) => <IconifyIcon key={`${icon}-${i}`} name={icon} size={22} />)}
        </View>
        {selecting ? <View pointerEvents="none" style={[styles.check, { top: width * 0.35 + 10 }, selected && styles.checkOn]}>
          {selected ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={14} /> : null}
        </View> : null}
      </View>
      <View style={styles.label}>
        {folder.pinned ? <IconifyIcon color={MUTED} name="lucide:pin" size={13} /> : null}
        <Text numberOfLines={1} style={styles.name}>{folder.name}</Text>
        <View style={styles.count}><Text style={styles.countText}>{folder.count}</Text></View>
      </View>
    </Pressable>
  );
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
  screen: { backgroundColor: '#FFFFFF', flex: 1 },
  content: { alignSelf: 'center', maxWidth: 1244, paddingHorizontal: 16, width: '100%' },
  header: { alignItems: 'center', flexDirection: 'row', height: 56, justifyContent: 'space-between' },
  title: { ...t, fontSize: 32, fontWeight: '800', letterSpacing: -1.2 },
  topBar: { left: 0, position: 'absolute', right: 0, top: 0 },
  barTitle: { ...t, fontSize: 16, fontWeight: '700', letterSpacing: -0.3 },
  barSub: { ...t, color: MUTED, fontSize: 12, marginTop: 1 },
  headerActions: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  circle: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#EAEAEA', borderRadius: 17, borderWidth: 1, height: 34, justifyContent: 'center', width: 34 },
  avatar: { borderRadius: 17, height: 34, overflow: 'hidden', width: 34 },
  avatarFallback: { alignItems: 'center', backgroundColor: '#1D1D1F', borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
  avatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 12, fontWeight: '700' },
  pressed: { opacity: 0.6 },
  circleOn: { backgroundColor: SURFACE, borderColor: SURFACE },
  filterDot: { backgroundColor: '#2F6BEA', borderColor: '#FFFFFF', borderRadius: 5, borderWidth: 2, height: 10, position: 'absolute', right: -1, top: -1, width: 10 },

  scrim: { ...StyleSheet.absoluteFill, backgroundColor: '#0E0F11' } as object,
  modalWrap: { alignItems: 'center', flex: 1, justifyContent: 'center', padding: 20 },
  modal: {
    backgroundColor: '#FFFFFF', borderCurve: 'continuous', borderRadius: 20, maxWidth: 340, padding: 18, paddingTop: 20, width: '100%',
    boxShadow: '0 12px 40px rgba(16,17,20,0.16)',
  } as object,
  modalTitle: { ...t, fontSize: 19, fontWeight: '700', letterSpacing: -0.4, marginBottom: 14, paddingHorizontal: 2 },
  modalActions: { flexDirection: 'row', gap: 8, marginTop: 14 },
  nameField: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 12, borderWidth: 1, flexDirection: 'row', gap: 10, height: 46, paddingHorizontal: 14 },
  nameFieldOn: { backgroundColor: '#FFFFFF', borderColor: '#E2E2E6' },
  nameFieldError: { borderColor: '#F2B8BA' },
  nameInput: { ...t, flex: 1, fontSize: 15.5, height: '100%', letterSpacing: -0.1, outlineStyle: 'none' } as object,
  fieldError: { ...t, color: '#D93D42', fontSize: 12.5, marginTop: 6, paddingHorizontal: 2 },
  textBtn: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 12, flex: 1, height: 44, justifyContent: 'center' },
  textBtnLabel: { ...t, fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
  createBtn: { alignItems: 'center', backgroundColor: '#25262B', borderRadius: 12, flex: 1, height: 44, justifyContent: 'center' },
  createOff: { backgroundColor: '#E4E4E7' },
  createLabel: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
  menu: {
    backgroundColor: 'rgba(255,255,255,0.93)', borderRadius: 16, minWidth: 196, overflow: 'hidden', paddingVertical: 6, position: 'absolute', right: 16,
    boxShadow: '0 4px 18px rgba(20,22,26,0.10), 0 1px 4px rgba(20,22,26,0.05)',
    transformOrigin: 'top right',
    ...Platform.select({ web: { backdropFilter: 'blur(12px)' }, default: {} }),
  } as object,
  menuDivider: { backgroundColor: 'rgba(20,21,24,0.07)', height: StyleSheet.hairlineWidth, marginHorizontal: 14, marginVertical: 4 },
  dialogLayer: { alignItems: 'center', flex: 1, justifyContent: 'center', paddingHorizontal: 28 },
  dialogScrim: { backgroundColor: 'rgba(14,15,17,0.28)' },
  dialog: {
    backgroundColor: '#FFFFFF', borderRadius: 14, overflow: 'hidden', width: 270,
    ...Platform.select({
      android: { elevation: 14 },
      web: { boxShadow: '0 16px 40px rgba(20,22,26,0.14)' },
      default: { shadowColor: '#14161A', shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.14, shadowRadius: 24 },
    }),
  } as object,
  dialogBody: { alignItems: 'center', paddingBottom: 16, paddingHorizontal: 18, paddingTop: 18 },
  dialogTitle: { color: '#141518', fontFamily: Fonts.sans, fontSize: 15, fontWeight: '600', letterSpacing: -0.4, textAlign: 'center' },
  dialogMessage: { color: '#7A7C78', fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 17, marginTop: 4, textAlign: 'center' },
  dialogActions: { borderTopColor: '#F0F0EE', borderTopWidth: 1, flexDirection: 'row' },
  dialogBtn: { alignItems: 'center', flex: 1, height: 44, justifyContent: 'center' },
  dialogBtnDivider: { borderLeftColor: '#F0F0EE', borderLeftWidth: 1 },
  dialogBtnPressed: { backgroundColor: '#F6F6F4' },
  dialogBtnText: { color: '#6B6D68', fontFamily: Fonts.sans, fontSize: 14, fontWeight: '500', letterSpacing: -0.2 },
  dialogBtnTextStrong: { color: '#141518', fontWeight: '600' },
  dialogBtnTextDanger: { color: '#D93D42' },

  drawer: {
    backgroundColor: '#FFFFFF', borderCurve: 'continuous', borderRadius: 40, left: 8, paddingBottom: 22, paddingHorizontal: 20, position: 'absolute', right: 8,
    boxShadow: '0 12px 40px rgba(16,17,20,0.16)',
  } as object,
  grabberZone: { alignItems: 'center', height: 22, justifyContent: 'center', marginHorizontal: -20 },
  grabber: { backgroundColor: '#E4E4E4', borderRadius: 3, height: 5, width: 38 },
  infoTop: { alignItems: 'flex-start', flexDirection: 'row', justifyContent: 'space-between' },
  infoRound: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 17, height: 34, justifyContent: 'center', marginTop: 4, width: 34 },
  infoNameRow: { alignItems: 'center', alignSelf: 'center', flexDirection: 'row', gap: 10, marginBottom: 14, marginTop: 14, maxWidth: '90%' },
  infoName: { ...t, flexShrink: 1, fontSize: 28, fontWeight: '700', letterSpacing: -0.8 },
  infoRows: { flex: 1, paddingHorizontal: 4 },
  infoRow: { alignItems: 'center', flexDirection: 'row', gap: 12, justifyContent: 'space-between', maxHeight: 64, minHeight: 50, paddingVertical: 8 },
  infoRowBorder: { borderBottomColor: '#EDEDEF', borderBottomWidth: StyleSheet.hairlineWidth },
  infoLeft: { alignItems: 'center', flexDirection: 'row', gap: 12 },
  infoLabel: { ...t, color: '#9A9A9F', fontSize: 15 },
  infoRight: { alignItems: 'center', flexDirection: 'row', flexShrink: 1, gap: 6, justifyContent: 'flex-end' },
  infoValue: { ...t, color: '#1C1C1E', fontSize: 15, fontWeight: '400', letterSpacing: -0.2 },
  infoSubValue: { ...t, color: '#9A9A9F', fontSize: 13.5, marginTop: 3 },
  check: {
    alignItems: 'center', backgroundColor: 'rgba(255,255,255,0.9)', borderColor: '#C9C9CF', borderRadius: 12, borderWidth: 1.5,
    height: 24, justifyContent: 'center', position: 'absolute', right: 12, width: 24,
  },
  checkOn: { backgroundColor: '#2F6BEA', borderColor: '#2F6BEA' },
  menuItem: { alignItems: 'center', borderRadius: 10, flexDirection: 'row', gap: 12, height: 44, marginHorizontal: 6, paddingLeft: 12, paddingRight: 14 },
  menuItemPressed: { backgroundColor: 'rgba(20,21,24,0.04)' },
  menuText: { color: '#141518', flex: 1, fontFamily: Fonts.sans, fontSize: 15, letterSpacing: -0.1 },
  emptyBtn: { backgroundColor: SURFACE, borderRadius: 20, marginTop: 16, paddingHorizontal: 18, paddingVertical: 10 },
  emptyBtnText: { ...t, fontSize: 14, fontWeight: '600' },

  search: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 24, borderWidth: 1.5, flexDirection: 'row', gap: 10, height: 48, marginTop: 12, paddingLeft: 16, paddingRight: 12 },
  searchFocused: { backgroundColor: '#FFFFFF', borderColor: '#E2E2E6' },
  searchInput: { ...t, flex: 1, fontSize: 15.5, height: '100%', letterSpacing: -0.1, outlineStyle: 'none' } as object,
  searchClear: { alignItems: 'center', backgroundColor: '#B8B8B8', borderRadius: 9, height: 18, justifyContent: 'center', width: 18 },

  grid: { columnGap: 14, marginTop: 24 },
  owner: { bottom: 16, fontFamily: Fonts.serif, fontSize: 10.5, fontStyle: 'italic', left: 14, letterSpacing: -0.3, opacity: 0.8, position: 'absolute' },
  logos: { alignItems: 'center', bottom: 15, flexDirection: 'row', gap: 8, position: 'absolute', right: 15 },

  label: { alignItems: 'center', flexDirection: 'row', gap: 6, justifyContent: 'center', marginTop: 10 },
  name: { ...t, flexShrink: 1, fontSize: 14.5, fontWeight: '600', letterSpacing: -0.25 },
  count: { alignItems: 'center', backgroundColor: '#EDEDEF', borderRadius: 6, minWidth: 22, paddingHorizontal: 6, paddingVertical: 2 },
  countText: { ...t, color: '#3A3A3C', fontSize: 11.5, fontWeight: '600' },

  empty: { alignItems: 'center', paddingVertical: 60 },
  emptyTitle: { ...t, fontSize: 17, fontWeight: '600' },
  emptyText: { ...t, color: '#8A8A8A', fontSize: 14, marginTop: 4 },
});
