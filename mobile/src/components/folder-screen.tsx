import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, BackHandler, Easing, Keyboard, KeyboardAvoidingView, Modal, PanResponder, Platform, Pressable, Share, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { Image } from 'expo-image';
import { BlurTargetView, BlurView } from 'expo-blur';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { useAuth } from '@/auth/auth-context';
import { IconifyIcon } from '@/components/iconify-icon';
import { Fonts } from '@/constants/theme';

export type Icon = `${string}:${string}`;
type Status = 'live' | 'draft' | 'stopped' | 'error';
export type Zap = { id: string; name: string; icons: Icon[]; status: Status; meta: string; runs?: string; owner: string };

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
const POOL: Icon[] = ['logos:google-gmail', 'logos:slack-icon', 'logos:notion-icon', 'logos:airtable', 'logos:google-calendar', 'thesvg-color:google-drive-2026', 'logos:openai-icon'];
const NAMES = [
  'Send new leads to Slack', 'Save attachments to Drive', 'Summarize emails with AI', 'Log form replies in Airtable', 'Post release notes',
  'Create tasks from starred mail', 'Daily digest to channel', 'Sync meetings to Notion', 'Welcome new subscribers', 'Archive invoices',
];

const EDITED = ['Edited just now', 'Edited 12 min ago', 'Edited 3 hr ago', 'Edited yesterday', 'Edited 4 days ago'];
const RAN = ['Ran 2 min ago', 'Ran 18 min ago', 'Ran 1 hr ago', 'Ran 3 hr ago', 'Waiting for events'];
const EVERY = ['every 2 min', 'every 5 min', 'every 15 min'];

// UI-only mock zaps, generated from the folder's apps so each folder feels distinct.
function mockZaps(id: string, apps: Icon[], count: number): Zap[] {
  const base = apps.length ? apps : POOL.slice(0, 2);
  let seed = [...id].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  return Array.from({ length: count }, (_, i) => {
    const first = base[i % base.length];
    const others = [...base, ...POOL].filter((a) => a !== first);
    const second = others[Math.floor(rnd() * others.length)];
    const r = rnd();
    const status: Status = r < 0.55 ? 'live' : r < 0.78 ? 'draft' : r < 0.92 ? 'stopped' : 'error';
    const edited = EDITED[Math.floor(rnd() * EDITED.length)];
    const meta = status === 'live' ? RAN[i % RAN.length] : status === 'stopped' ? `Stopped · ${edited}` : status === 'error' ? 'Turned off · needs attention' : edited;
    return { id: `${id}-${i}`, name: NAMES[(i + id.length) % NAMES.length], icons: [first, second], status, meta, runs: status === 'live' ? EVERY[i % EVERY.length] : undefined, owner: 'You' };
  });
}

type Filter = 'all' | Status;
const FILTERS: { key: Filter; label: string; icon: Icon }[] = [
  { key: 'all', label: 'All zaps', icon: 'lucide:layout-list' },
  { key: 'live', label: 'Live', icon: 'lucide:radio' },
  { key: 'draft', label: 'Drafts', icon: 'lucide:pencil-line' },
  { key: 'stopped', label: 'Stopped', icon: 'lucide:circle-pause' },
  { key: 'error', label: 'Needs attention', icon: 'lucide:triangle-alert' },
];


const FOLDER_NAMES = ['Marketing', 'Social Media', 'Sales', 'Operations', 'Engineering', 'AI Content'];
const PEOPLE = [
  { key: 'You', hint: 'you@taskvyn.app', color: '#1D1D1F' },
  { key: 'Sarah Kim', hint: 'sarah@acme.com', color: '#2F54C8' },
  { key: 'Daniel Reyes', hint: 'daniel@acme.com', color: '#B8642A' },
  { key: 'Priya Shah', hint: 'priya@acme.com', color: '#1F8A5B' },
];
const ACCOUNTS = [
  { key: 'Acme Inc.', hint: 'Team workspace · 12 members', icon: 'lucide:building-2' as Icon },
  { key: 'Personal', hint: 'Your personal account', icon: 'lucide:user' as Icon },
  { key: 'Side Projects', hint: 'Workspace · 3 members', icon: 'lucide:rocket' as Icon },
];

export type MenuItem = { label: string; icon: Icon; onPress: () => void; destructive?: boolean; divider?: boolean };
export type Anchor = { top?: number; bottom?: number; right: number };
type Dialog = { kind: 'rename' | 'delete' | 'move' | 'owner' | 'copy'; ids: string[] } | null;

let seq = 0;
const uid = () => `z-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export function FolderScreen() {
  const insets = useSafeAreaInsets();
  const { height: screenH, width: screenW } = useWindowDimensions();
  const { user } = useAuth();
  const [avatarFailed, setAvatarFailed] = useState(false);
  const params = useLocalSearchParams<{ id: string; name?: string; apps?: string; count?: string }>();
  const folderName = params.name || 'Folder';
  const [zaps, setZaps] = useState<Zap[]>(() => mockZaps(params.id ?? 'f', (params.apps ? params.apps.split(',').filter(Boolean) : []) as Icon[], Number(params.count ?? 4)));
  const [filter, setFilter] = useState<Filter>('all');
  const [menu, setMenu] = useState<{ items: MenuItem[]; anchor: Anchor } | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const selecting = selected.size > 0;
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
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 2200);
    return () => clearTimeout(id);
  }, [toast]);
  const blurSearch = () => {
    if (touchInSearch.current) { touchInSearch.current = false; return; }
    if (!focused && !searchRef.current?.isFocused()) return;
    searchRef.current?.blur(); Keyboard.dismiss(); setFocused(false);
  };

  const topPad = Math.max(insets.top, 16);
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
  const bigFade = scrollY.interpolate({ inputRange: [0, 34], outputRange: [1, 0], extrapolate: 'clamp' });
  const barFade = scrollY.interpolate({ inputRange: [22, 52], outputRange: [0, 1], extrapolate: 'clamp' });
  const barTitleY = scrollY.interpolate({ inputRange: [22, 52], outputRange: [6, 0], extrapolate: 'clamp' });

  const initials = user?.name?.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || 'U';
  const q = search.trim().toLowerCase();
  const shown = useMemo(() => zaps
    .filter((z) => filter === 'all' || z.status === filter)
    .filter((z) => !q || z.name.toLowerCase().includes(q) || z.icons.some((a) => (APP_NAMES[a] ?? '').toLowerCase().includes(q))), [zaps, filter, q]);
  const live = zaps.filter((z) => z.status === 'live').length;
  const summary = `${zaps.length} ${zaps.length === 1 ? 'zap' : 'zaps'} · ${live} live`;
  const allSelected = shown.length > 0 && shown.every((z) => selected.has(z.id));
  const title = selecting ? `${selected.size} selected` : folderName;
  const back = () => (router.canGoBack() ? router.back() : router.replace('/workflows'));
  const clear = () => setSelected(new Set());
  const toggle = (id: string) => setSelected((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const plural = (n: number) => `${n} ${n === 1 ? 'zap' : 'zaps'}`;
  const nameOf = (ids: string[]) => (ids.length === 1 ? `“${zaps.find((z) => z.id === ids[0])?.name ?? 'Zap'}”` : plural(ids.length));

  const duplicate = (ids: string[]) => {
    setZaps((prev) => {
      const out: Zap[] = [];
      prev.forEach((z) => { out.push(z); if (ids.includes(z.id)) out.push({ ...z, id: uid(), name: `${z.name} copy`, status: 'draft', meta: 'Edited just now', runs: undefined }); });
      return out;
    });
    setToast(`Duplicated ${plural(ids.length)}`);
  };
  const exportZaps = (ids: string[]) => {
    const list = zaps.filter((z) => ids.includes(z.id)).map(({ name, icons, status }) => ({ name, apps: icons.map((i) => APP_NAMES[i] ?? i), status }));
    void Share.share({ message: JSON.stringify({ folder: folderName, zaps: list }, null, 2) }).catch(() => undefined);
    clear();
  };
  const openRowMenu = (zap: Zap, anchor: Anchor) => setMenu({ anchor, items: [
    { label: 'Rename', icon: 'lucide:pencil', onPress: () => setDialog({ kind: 'rename', ids: [zap.id] }) },
    { label: 'View history', icon: 'lucide:history', onPress: () => router.push('/history') },
    { label: 'Duplicate', icon: 'lucide:copy', onPress: () => duplicate([zap.id]) },
    { label: 'Move to folder', icon: 'lucide:folder-input', onPress: () => setDialog({ kind: 'move', ids: [zap.id] }) },
    { label: 'Change owner', icon: 'lucide:user-round-cog', onPress: () => setDialog({ kind: 'owner', ids: [zap.id] }) },
    { label: 'Copy to another account', icon: 'lucide:copy-plus', onPress: () => setDialog({ kind: 'copy', ids: [zap.id] }) },
    { label: 'Delete', icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setDialog({ kind: 'delete', ids: [zap.id] }) },
  ] });
  const openBulkMenu = () => {
    const ids = [...selected];
    setMenu({ anchor: { top: topPad + 52, right: 16 }, items: [
      { label: 'Move to folder', icon: 'lucide:folder-input', onPress: () => setDialog({ kind: 'move', ids }) },
      { label: 'Copy to another account', icon: 'lucide:copy-plus', onPress: () => setDialog({ kind: 'copy', ids }) },
      { label: 'Export', icon: 'lucide:download', onPress: () => exportZaps(ids) },
      { label: `Delete ${plural(ids.length)}`, icon: 'lucide:trash-2', destructive: true, divider: true, onPress: () => setDialog({ kind: 'delete', ids }) },
    ] });
  };
  const anchorFor = (x: number, y: number, w: number, h: number): Anchor => {
    const right = Math.max(16, screenW - (x + w));
    return y + h + 340 > screenH ? { bottom: screenH - y + 6, right } : { top: y + h + 6, right };
  };
  const finish = (msg: string, ids: string[], update?: (z: Zap) => Zap | null) => {
    if (update) setZaps((prev) => prev.flatMap((z) => (ids.includes(z.id) ? (update(z) ?? []) : [z])));
    setSelected((prev) => { const n = new Set(prev); ids.forEach((id) => n.delete(id)); return n; });
    setToast(msg);
  };

  return (
    <View onTouchStart={blurSearch} style={styles.screen}>
      <BlurTargetView ref={blurTarget} style={styles.screen}>
        <Animated.ScrollView contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 24, paddingTop: topPad }}
          keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" onScroll={onScroll} onScrollBeginDrag={blurSearch} scrollEventThrottle={16}
          showsVerticalScrollIndicator={false}>
          <View style={styles.content}>
            <View style={styles.header}>
              <Animated.View style={[styles.titleRow, { opacity: bigFade }]}>
                {selecting ? null : <Pressable accessibilityLabel="Back to folders" accessibilityRole="button" hitSlop={10} onPress={back} style={({ pressed }) => [styles.back, pressed && styles.pressed]}>
                  <IconifyIcon color={INK} name="lucide:chevron-left" size={26} />
                </Pressable>}
                <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>{title}</Text>
              </Animated.View>
            </View>

            <Pressable onPress={() => searchRef.current?.focus()} onPressIn={() => setFocused(true)}
              onTouchStart={() => { touchInSearch.current = true; setFocused(true); }} style={[styles.search, focused && styles.searchFocused]}>
              <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:search" size={18} />
              <TextInput accessibilityLabel="Search zaps" autoCorrect={false} cursorColor={INK} onBlur={() => setFocused(false)} onChangeText={setSearch}
                onFocus={() => setFocused(true)} placeholder="Search zaps" placeholderTextColor="#9A9A9A" ref={searchRef} returnKeyType="search"
                selectionColor={SELECTION} style={styles.searchInput} value={search} />
              {search ? <Pressable accessibilityLabel="Clear search" hitSlop={10} onPress={() => setSearch('')} style={styles.searchClear}>
                <IconifyIcon color="#FFFFFF" name="lucide:x" size={11} />
              </Pressable> : null}
            </Pressable>

            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>{filter === 'all' ? 'Zaps' : FILTERS.find((f) => f.key === filter)?.label}</Text>
              <Text style={styles.sectionMeta}>{shown.length === zaps.length ? summary : `${shown.length} of ${zaps.length}`}</Text>
            </View>

            {shown.length ? <View style={styles.list}>
              {shown.map((z) => <ZapCard key={z.id} onLongPress={() => { blurSearch(); toggle(z.id); }}
                onMore={(x, y, w, h) => openRowMenu(z, anchorFor(x, y, w, h))} onPress={() => (selecting ? toggle(z.id) : router.push('/canvas'))}
                selected={selected.has(z.id)} selecting={selecting} zap={z} />)}
            </View> : <View style={styles.empty}>
              <View style={styles.emptyIcon}><IconifyIcon color={INK} name={zaps.length ? 'lucide:search-x' : 'lucide:zap'} size={22} /></View>
              <Text style={styles.emptyTitle}>{zaps.length ? 'No zaps match' : 'No zaps yet'}</Text>
              <Text style={styles.emptyText}>{zaps.length ? 'Try another name, app or filter.' : 'Create your first zap to automate work in this folder.'}</Text>
              <Pressable onPress={() => (zaps.length ? (setSearch(''), setFilter('all')) : router.push('/canvas'))} style={({ pressed }) => [styles.emptyBtn, pressed && styles.pressed]}>
                <Text style={styles.emptyBtnText}>{zaps.length ? 'Clear filters' : 'Create zap'}</Text>
              </Pressable>
            </View>}
          </View>
        </Animated.ScrollView>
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
            {selecting ? null : <Pressable accessibilityLabel="Back to folders" hitSlop={8} onPress={back} style={styles.barBack}>
              <IconifyIcon color={INK} name="lucide:chevron-left" size={20} />
            </Pressable>}
            <View pointerEvents="none" style={{ flex: 1 }}>
              <Text numberOfLines={1} style={styles.barTitle}>{title}</Text>
              <Text numberOfLines={1} style={styles.barSub}>{selecting ? `of ${shown.length} zaps` : summary}</Text>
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
            <Pressable accessibilityLabel={filter === 'all' ? 'Filter zaps' : 'Filter zaps, 1 applied'} accessibilityRole="button" onPress={() => setFilterOpen(true)}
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

      {toast ? <View pointerEvents="none" style={[styles.toast, { bottom: Math.max(insets.bottom, 16) + 12 }]}>
        <IconifyIcon color="#FFFFFF" name="lucide:circle-check" size={16} />
        <Text style={styles.toastText}>{toast}</Text>
      </View> : null}

      {filterOpen ? <ContextMenu anchor={{ top: topPad + 52, right: 16 }} onClose={() => setFilterOpen(false)}
        items={FILTERS.map((f) => ({ label: f.label, icon: f.icon, onPress: () => setFilter(f.key) }))} checked={FILTERS.find((f) => f.key === filter)?.label} /> : null}
      {menu ? <ContextMenu anchor={menu.anchor} items={menu.items} onClose={() => setMenu(null)} /> : null}

      {dialog?.kind === 'rename' ? <RenameModal initial={zaps.find((z) => z.id === dialog.ids[0])?.name ?? ''} onClose={() => setDialog(null)}
        onSave={(name) => finish('Zap renamed', dialog.ids, (z) => ({ ...z, name }))} /> : null}
      {dialog?.kind === 'delete' ? <ConfirmDialog action="Delete" onClose={() => setDialog(null)}
        message={`${nameOf(dialog.ids)} and ${dialog.ids.length === 1 ? 'its' : 'their'} run history will be removed. This can’t be undone.`}
        onConfirm={() => finish(`Deleted ${plural(dialog.ids.length)}`, dialog.ids, () => null)} title={dialog.ids.length === 1 ? 'Delete zap?' : `Delete ${plural(dialog.ids.length)}?`} /> : null}
      {dialog?.kind === 'move' ? <PickerDrawer action="Move" onClose={() => setDialog(null)} subtitle={`Move ${nameOf(dialog.ids)} to another folder.`} title="Move to folder"
        options={FOLDER_NAMES.filter((n) => n !== folderName).map((n) => ({ key: n, label: n, icon: 'lucide:folder' as Icon }))}
        onConfirm={(to) => finish(`Moved ${plural(dialog.ids.length)} to ${to}`, dialog.ids, () => null)} /> : null}
      {dialog?.kind === 'owner' ? <PickerDrawer action="Change owner" initial={zaps.find((z) => z.id === dialog.ids[0])?.owner} onClose={() => setDialog(null)}
        subtitle="The new owner can edit, turn off and delete this zap." title="Change owner"
        options={PEOPLE.map((p) => ({ key: p.key, label: p.key, hint: p.hint, avatar: p.color }))}
        onConfirm={(to) => finish(`Owner changed to ${to}`, dialog.ids, (z) => ({ ...z, owner: to }))} /> : null}
      {dialog?.kind === 'copy' ? <PickerDrawer action="Copy" onClose={() => setDialog(null)} subtitle={`A copy of ${nameOf(dialog.ids)} is created as a draft.`} title="Copy to another account"
        options={ACCOUNTS.map((a) => ({ key: a.key, label: a.key, hint: a.hint, icon: a.icon }))}
        onConfirm={(to) => finish(`Copied ${plural(dialog.ids.length)} to ${to}`, dialog.ids)} /> : null}
    </View>
  );
}

/** Two-app stack, same as the home page workflow rows. */
function IconStack({ icons, size = 38 }: { icons: Icon[]; size?: number }) {
  return <View style={styles.iconStack}>
    {icons.slice(0, 2).map((icon, i) => <View key={`${icon}-${i}`} style={[styles.appIcon, { borderRadius: size / 2, height: size, width: size }, i > 0 && { marginLeft: -9 }]}>
      <IconifyIcon name={icon} size={Math.round(size * 0.5)} />
    </View>)}
  </View>;
}

export function ZapCard({ zap, selecting, selected, onPress, onLongPress, onMore }: {
  zap: Zap; selecting: boolean; selected: boolean; onPress: () => void; onLongPress: () => void; onMore: (x: number, y: number, w: number, h: number) => void;
}) {
  const live = zap.status === 'live';
  const more = useRef<View>(null);
  return (
    <Pressable accessibilityHint={selecting ? undefined : 'Opens the zap editor. Long press to select.'} accessibilityLabel={`${zap.name}, ${live ? 'live' : zap.status}`}
      accessibilityRole={selecting ? 'checkbox' : 'button'} accessibilityState={selecting ? { checked: selected } : undefined}
      delayLongPress={320} onLongPress={onLongPress} onPress={onPress}
      style={({ pressed }) => [styles.card, selected && styles.cardOn, pressed && !selected && styles.cardPressed]}>
      <IconStack icons={zap.icons} />
      <View style={styles.cardCopy}>
        <Text numberOfLines={1} style={styles.cardName}>{zap.name}</Text>
        <View style={styles.cardMetaRow}>
          {live ? <>
            <View style={styles.liveDot} />
            <Text style={styles.cardLive}>Live</Text>
            <Text numberOfLines={1} style={styles.cardMeta}> · {zap.meta} · {zap.runs}</Text>
          </> : <>
            {zap.status === 'error' ? <View style={[styles.statusDot, { backgroundColor: '#D93D42' }]} /> : null}
            <Text numberOfLines={1} style={[styles.cardMeta, zap.status === 'error' && { color: '#D93D42' }]}>{zap.meta}</Text>
          </>}
        </View>
      </View>
      {selecting
        ? <View style={[styles.check, selected && styles.checkOn]}>{selected ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={14} /> : null}</View>
        : <Pressable accessibilityLabel={`More actions for ${zap.name}`} hitSlop={8} onPress={() => more.current?.measureInWindow((x, y, w, h) => onMore(x, y, w, h))}
          ref={more} style={({ pressed }) => [styles.more, pressed && styles.morePressed]}>
          <IconifyIcon color="#6E6E73" name="lucide:ellipsis-vertical" size={17} />
        </Pressable>}
    </Pressable>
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
        <Text accessibilityRole="header" style={styles.modalTitle}>Rename zap</Text>
        <View style={[styles.nameField, focused && styles.nameFieldOn]}>
          <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:zap" size={18} />
          <TextInput accessibilityLabel="Zap name" autoFocus cursorColor={INK} maxLength={60} onBlur={() => setFocused(false)} onChangeText={setName} onFocus={() => setFocused(true)}
            onSubmitEditing={submit} placeholder="Zap name" placeholderTextColor="#9A9A9A" returnKeyType="done" selectTextOnFocus selectionColor={SELECTION} style={styles.nameInput} value={name} />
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

type PickOption = { key: string; label: string; hint?: string; icon?: Icon; avatar?: string };

/** Bottom drawer with a drag handle and a single-choice list. */
function PickerDrawer({ title, subtitle, options, action, initial, onConfirm, onClose }: {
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
    Animated.timing(anim, { toValue: 0, duration: 200, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(() => { onClose(); then?.(); });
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
      <View style={styles.options}>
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
      </View>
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
  back: { marginLeft: -6, marginRight: 2 },
  title: { ...t, flexShrink: 1, fontSize: 32, fontWeight: '800', letterSpacing: -1.2 },
  topBar: { left: 0, position: 'absolute', right: 0, top: 0 },
  barTitleWrap: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 4, marginRight: 12 },
  barBack: { marginLeft: -6 },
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

  list: { gap: 8 },
  card: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 20, borderWidth: 1.5, flexDirection: 'row', gap: 12, minHeight: 72, paddingLeft: 12, paddingRight: 8, paddingVertical: 12 },
  cardPressed: { backgroundColor: '#EFEFF1' },
  cardOn: { backgroundColor: '#EEF3FE', borderColor: '#CBDBFB' },
  iconStack: { alignItems: 'center', flexDirection: 'row' },
  appIcon: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: SURFACE, borderWidth: 2, justifyContent: 'center' },
  cardCopy: { flex: 1, minWidth: 0 },
  cardName: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  cardMetaRow: { alignItems: 'center', flexDirection: 'row', marginTop: 5 },
  cardMeta: { ...t, color: MUTED, flexShrink: 1, fontSize: 12 },
  cardLive: { color: '#2F8F57', fontFamily: Fonts.sans, fontSize: 12, fontWeight: '600' },
  liveDot: { backgroundColor: '#38A867', borderColor: '#DDF3E5', borderRadius: 5, borderWidth: 2, height: 10, marginRight: 5, width: 10 },
  statusDot: { borderRadius: 3, height: 6, marginRight: 6, width: 6 },
  more: { alignItems: 'center', borderRadius: 16, height: 32, justifyContent: 'center', width: 32 },
  morePressed: { backgroundColor: 'rgba(17,17,17,0.06)' },
  check: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#C9C9CF', borderRadius: 12, borderWidth: 1.5, height: 24, justifyContent: 'center', marginRight: 6, width: 24 },
  checkOn: { backgroundColor: ACCENT, borderColor: ACCENT },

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
  options: { gap: 4 },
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
