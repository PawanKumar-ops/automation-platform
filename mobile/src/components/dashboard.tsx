import { ComponentRef, useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { router, useFocusEffect } from 'expo-router';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuth } from '@/auth/auth-context';
import { Workflow, workflowsApi } from '@/auth/auth-api';
import { BOTTOM_NAV_SPACE, BottomNav } from '@/components/bottom-nav';
import { AiPrompt } from '@/components/explore-screen';
import { Anchor, ContextMenu, MenuItem, Zap, ZapCard } from '@/components/folder-screen';
import { IconifyIcon } from '@/components/iconify-icon';
import { FolderArt } from '@/components/workflows-screen';
import { Fonts } from '@/constants/theme';

const INK = '#111111';
const SURFACE = '#F5F5F5';
const MUTED = '#8A8A8A';
const NATIVE = Platform.OS !== 'web';

type IconName = `${string}:${string}`;

export type Template = {
    id: string;
    title: string;
    description: string;
    icons: IconName[];
    tint: string;
    used: string;
};

const TEMPLATES: Template[] = [
    { id: 'social', title: 'Post a message with a new tweet from a watched Twitter account in Discord', description: 'Share every new post from accounts you follow with your community, formatted and on time.', icons: ['simple-icons:x', 'logos:discord-icon'], tint: '#EEF0FB', used: '1066' },
    { id: 'research', title: 'Find YouTube videos by keywords, summarize with ChatGPT, and email the results', description: 'Discover relevant YouTube videos using keyword search, get concise summaries with ChatGPT, and receive them by email.', icons: ['logos:youtube-icon', 'logos:google-ads', 'logos:google-gmail', 'logos:openai-icon', 'thesvg-color:google-sheets-2026'], tint: '#F8E9EC', used: '5092' },
    { id: 'transcribe', title: 'Transcribe audio files from Google Drive using OpenAI Whisper', description: 'Transcribe audio stored on Google Drive, save it to a Google Doc and instantly share it.', icons: ['thesvg-color:google-drive-2026', 'logos:openai-icon', 'logos:google-gmail'], tint: '#E9EEEA', used: '2117' },
    { id: 'support', title: 'Turn new support messages into organized Linear tasks', description: 'Classify incoming Slack requests with AI, create a Linear issue, and log every update to Notion automatically.', icons: ['logos:slack-icon', 'logos:linear-icon', 'logos:notion-icon'], tint: '#F3F0E8', used: '3841' },
];

function editedAgo(iso: string) {
    const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
    if (minutes < 1) return 'Edited just now';
    if (minutes < 60) return `Edited ${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `Edited ${hours} hr ago`;
    const days = Math.round(hours / 24);
    return days === 1 ? 'Edited yesterday' : `Edited ${days} days ago`;
}

/** First two distinct apps along the flow, starting from the trigger. */
export function topApps(workflow: Workflow): IconName[] {
    const nodes = (workflow.canvas?.nodes ?? []) as { key: string; parent: string | null; icon?: IconName }[];
    const ordered: typeof nodes = [];
    const queue = nodes.filter((n) => !n.parent);
    while (queue.length) {
        const node = queue.shift()!;
        ordered.push(node);
        queue.push(...nodes.filter((n) => n.parent === node.key));
    }
    const icons = [...new Set(ordered.map((n) => n.icon).filter((icon): icon is IconName => Boolean(icon)))];
    return icons.length ? icons.slice(0, 2) : ['lucide:workflow'];
}

/** Maps saved workflows onto the folder screen's card model. */
function toZap(workflow: Workflow): Zap {
    const base = { id: workflow.id, name: workflow.name, icons: topApps(workflow), owner: 'You' };
    if (workflow.status === 'active') {
        return { ...base, status: 'live', meta: workflow.lastRunAt ? editedAgo(workflow.lastRunAt).replace('Edited', 'Ran') : 'Waiting for events', runs: `every ${Math.round(workflow.pollIntervalSeconds / 60)} min` };
    }
    if (workflow.status === 'paused') return { ...base, status: 'stopped', meta: `Stopped · ${editedAgo(workflow.updatedAt)}` };
    if (workflow.status === 'error') return { ...base, status: 'error', meta: 'Turned off · needs attention' };
    return { ...base, status: 'draft', meta: editedAgo(workflow.updatedAt) };
}

export function TemplateCard({
    card,
    width,
    dark,
    onStart,
}: {
    card: Template;
    width: number;
    dark?: boolean;
    onStart: (title: string) => void;
}) {
    const visible = card.icons.length > 4 ? card.icons.slice(0, 3) : card.icons;
    const extra = card.icons.length - visible.length;
    return (
        <View style={[styles.templateCard, { backgroundColor: card.tint, width }]}>
            <View style={styles.templateMain}>
                <View style={styles.templateIcons}>
                    {visible.map((icon, index) => (
                        <View key={icon} style={[styles.templateIcon, index > 0 && styles.templateIconOverlap]}>
                            <IconifyIcon color="#111111" name={icon} size={22} />
                        </View>
                    ))}
                    {extra > 0 ? (
                        <View style={[styles.templateIcon, styles.templateIconOverlap]}>
                            <Text style={styles.templateMore}>+{extra}</Text>
                        </View>
                    ) : null}
                </View>
                <View style={styles.templateCopy}>
                    <Text numberOfLines={4} style={styles.templateTitle}>
                        {card.title}
                    </Text>
                    <Text numberOfLines={3} style={styles.templateDescription}>
                        {card.description}
                    </Text>
                </View>
            </View>
            <View style={styles.templateFooter}>
                <View style={styles.usedBadge}>
                    <Text style={styles.usedLabel}>Used</Text>
                    <Text style={styles.usedValue}>{card.used}</Text>
                </View>
                <Pressable
                    accessibilityLabel={`Start ${card.title}`}
                    accessibilityRole="button"
                    onPress={() => onStart(card.title)}
                    style={({ pressed }) => [styles.startButton, dark && styles.startButtonDark, pressed && styles.pressed]}>
                    <Text style={[styles.startButtonText, dark && styles.startButtonTextDark]}>Start</Text>
                    <IconifyIcon color={dark ? '#FFFFFF' : '#1D1D1F'} name="lucide:play" size={15} />
                </Pressable>
            </View>
        </View>
    );
}

export function Dashboard() {
    const { user } = useAuth();
    const [avatarFailed, setAvatarFailed] = useState(false);
    const insets = useSafeAreaInsets();
    const blurTarget = useRef<ComponentRef<typeof View>>(null);
    const window = useWindowDimensions();
    // Static web rendering has no real window size; use a phone width until hydrated.
    const [hydrated, setHydrated] = useState(false);
    useEffect(() => setHydrated(true), []);
    const width = hydrated ? window.width : 390;
    const cardWidth = width < 680 ? Math.min(width - 54, 330) : 346;
    const topPad = Math.max(insets.top, 16);
    const scrollY = useRef(new Animated.Value(0)).current;
    const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
    const barFade = scrollY.interpolate({ inputRange: [8, 36], outputRange: [0, 1], extrapolate: 'clamp' });
    const [notice, setNotice] = useState('');
    const [menu, setMenu] = useState<{ items: MenuItem[]; anchor: Anchor } | null>(null);
    const aiRef = useRef<TextInput>(null);
    const touchInside = useRef(false);
    const initials = user?.name?.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase() || 'U';

    // The user's saved workflows, refreshed whenever Home comes back into view.
    const [drafts, setDrafts] = useState<Zap[]>([]);
    const [live, setLive] = useState<Zap[]>([]);
    useFocusEffect(
        useCallback(() => {
            let alive = true;
            workflowsApi.list().then((list) => {
                if (!alive) return;
                setDrafts(list.filter((w) => w.status !== 'active').map(toZap));
                setLive(list.filter((w) => w.status === 'active').map(toZap));
            }).catch(() => undefined);
            return () => { alive = false; };
        }, [])
    );
    useEffect(() => {
        if (!notice) return;
        const timer = setTimeout(() => setNotice(''), 2400);
        return () => clearTimeout(timer);
    }, [notice]);

    const blurInputs = () => {
        if (touchInside.current) { touchInside.current = false; return; }
        if (!aiRef.current?.isFocused()) return;
        aiRef.current.blur(); Keyboard.dismiss();
    };
    const open = (zap: Zap) => router.push({ pathname: '/canvas', params: { workflowId: zap.id } });
    const openMenu = (zap: Zap, x: number, y: number, w: number, h: number) => setMenu({
        anchor: y + h + 160 > window.height ? { bottom: window.height - y + 6, right: Math.max(16, width - (x + w)) } : { top: y + h + 6, right: Math.max(16, width - (x + w)) },
        items: [
            { label: 'Open', icon: 'lucide:square-pen', onPress: () => open(zap) },
            { label: 'View history', icon: 'lucide:history', onPress: () => router.push('/history') },
        ],
    });
    const list = (items: Zap[], empty: { icon: IconName; title: string; text: string }) => items.length
        ? <View style={styles.list}>{items.slice(0, 4).map((zap) => <ZapCard key={zap.id} onLongPress={() => undefined}
            onMore={(x, y, w, h) => openMenu(zap, x, y, w, h)} onPress={() => open(zap)} selected={false} selecting={false} zap={zap} />)}</View>
        : <View style={styles.empty}>
            <View style={styles.emptyIcon}><IconifyIcon color={INK} name={empty.icon} size={20} /></View>
            <View style={{ flex: 1 }}>
                <Text style={styles.emptyTitle}>{empty.title}</Text>
                <Text style={styles.emptyText}>{empty.text}</Text>
            </View>
        </View>;

    return (
        <View onTouchStart={blurInputs} style={styles.screen}>
            <BlurTargetView ref={blurTarget} style={styles.screen}>
                <Animated.ScrollView contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 10) + BOTTOM_NAV_SPACE - 2, paddingTop: topPad + 56 }}
                    keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" onScroll={onScroll} scrollEventThrottle={16} showsVerticalScrollIndicator={false}>
                    <View style={styles.content}>
                        <AiPrompt inputRef={aiRef} minHeight={92} onSend={() => setNotice('AI workflow builder is on the way')} onTouchInside={() => { touchInside.current = true; }} />

                        {/* Opens the Teams page once it exists; built from the Workflows folder card pieces. */}
                        <Pressable accessibilityHint="Opens Teams" accessibilityLabel="Teams" accessibilityRole="button" onPress={() => undefined}
                            style={({ pressed }) => [styles.teams, pressed && styles.teamsPressed]}>
                            <FolderArt id="home-teams" papers={['white', 'yellow', 'red']} width={62} />
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text style={styles.teamsTitle}>Teams</Text>
                                <Text numberOfLines={1} style={styles.teamsSub}>Shared folders and workflows</Text>
                            </View>
                            <IconifyIcon color="#A0A0A5" name="lucide:chevron-right" size={18} />
                        </Pressable>
                    </View>

                    <View style={[styles.content, styles.sectionHead]}>
                        <Text style={styles.sectionTitle}>Suggested workflows</Text>
                        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => router.replace('/explore')} style={styles.sectionAction}>
                            <Text style={styles.sectionActionText}>Browse all</Text>
                            <IconifyIcon color={MUTED} name="lucide:chevron-right" size={15} />
                        </Pressable>
                    </View>
                    <ScrollView contentContainerStyle={[styles.track, { paddingHorizontal: 16 + Math.max(0, (width - 1244) / 2) }]} decelerationRate="fast" horizontal
                        showsHorizontalScrollIndicator={false} snapToInterval={cardWidth + 14}>
                        {TEMPLATES.map((card) => <TemplateCard card={card} dark={card.id === 'research'} key={card.id} onStart={(title) => setNotice(`Starting “${title.length > 28 ? `${title.slice(0, 28)}…` : title}”`)} width={cardWidth} />)}
                    </ScrollView>

                    <View style={styles.content}>
                        {([
                            { title: 'Drafts', items: drafts, empty: { icon: 'lucide:pencil-line' as IconName, title: 'No drafts yet', text: 'Workflows you save appear here.' } },
                            { title: 'Active workflows', items: live, empty: { icon: 'lucide:radio' as IconName, title: 'Nothing live yet', text: 'Turn on a workflow to run it automatically.' } },
                        ]).map((section) => <View key={section.title}>
                            <View style={styles.sectionHead}>
                                <Text style={styles.sectionTitle}>{section.title}{section.items.length ? <Text style={styles.sectionCount}>  {section.items.length}</Text> : null}</Text>
                                <Pressable accessibilityRole="button" hitSlop={8} onPress={() => router.replace('/workflows')} style={styles.sectionAction}>
                                    <Text style={styles.sectionActionText}>View all</Text>
                                    <IconifyIcon color={MUTED} name="lucide:chevron-right" size={15} />
                                </Pressable>
                            </View>
                            {list(section.items, section.empty)}
                        </View>)}
                    </View>
                </Animated.ScrollView>
            </BlurTargetView>

            {/* Pinned header, matching the other tabs: frosted backdrop fades in on scroll. */}
            <View pointerEvents="box-none" style={[styles.topBar, { height: topPad + 54 }]}>
                <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
                    <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
                        intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
                    <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
                        <Defs>
                            <LinearGradient id="home-topbar-fade" x1="0" x2="0" y1="0" y2="1">
                                <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.94} />
                                <Stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.8} />
                                <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.35} />
                            </LinearGradient>
                        </Defs>
                        <Rect fill="url(#home-topbar-fade)" height={1} width={1} />
                    </Svg>
                </Animated.View>
                <View pointerEvents="box-none" style={[styles.content, styles.header, { marginTop: topPad }]}>
                    <Image accessibilityLabel="Taskvyn" contentFit="contain" source={require('@/assets/taskvyn.icon/black.svg')} style={styles.logo} />
                    <View style={styles.headerActions}>
                        <Pressable accessibilityLabel="Notifications" accessibilityRole="button" onPress={() => setNotice('No new notifications')}
                            style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
                            <IconifyIcon color={INK} name="lucide:bell" size={17} />
                        </Pressable>
                        <Pressable accessibilityLabel="Open settings" accessibilityRole="button" onPress={() => router.push('/settings')} style={({ pressed }) => [styles.avatar, pressed && styles.pressed]}>
                            {user?.avatarUrl && !avatarFailed
                                ? <Image contentFit="cover" onError={() => setAvatarFailed(true)} source={{ uri: user.avatarUrl }} style={styles.avatar} transition={200} />
                                : <View style={styles.avatarFallback}><Text style={styles.avatarText}>{initials}</Text></View>}
                        </Pressable>
                    </View>
                </View>
            </View>

            {menu ? <ContextMenu anchor={menu.anchor} items={menu.items} onClose={() => setMenu(null)} /> : null}
            {notice ? <View pointerEvents="none" style={[styles.toast, { bottom: Math.max(insets.bottom, 10) + BOTTOM_NAV_SPACE + 12 }]}>
                <Text style={styles.toastText}>{notice}</Text>
            </View> : null}
            <BottomNav blurTarget={blurTarget} />
        </View>
    );
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
    screen: { backgroundColor: '#FFFFFF', flex: 1 },
    content: { alignSelf: 'center', maxWidth: 1244, paddingHorizontal: 16, width: '100%' },
    topBar: { left: 0, position: 'absolute', right: 0, top: 0 },
    header: { alignItems: 'center', flexDirection: 'row', height: 56, justifyContent: 'space-between' },
    logo: { height: 32, width: 32 },
    headerActions: { alignItems: 'center', flexDirection: 'row', gap: 10 },
    circle: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#EAEAEA', borderRadius: 17, borderWidth: 1, height: 34, justifyContent: 'center', width: 34 },
    avatar: { borderRadius: 17, height: 34, overflow: 'hidden', width: 34 },
    avatarFallback: { alignItems: 'center', backgroundColor: '#1D1D1F', borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
    avatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 12, fontWeight: '700' },
    pressed: { opacity: 0.6 },


    teams: { alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#ECECEE', borderRadius: 20, borderWidth: 1, flexDirection: 'row', gap: 14, marginTop: 16, paddingLeft: 12, paddingRight: 14, paddingVertical: 10 },
    teamsPressed: { backgroundColor: '#FAFAFA' },
    teamsTitle: { ...t, fontSize: 16, fontWeight: '600', letterSpacing: -0.25 },
    teamsSub: { color: MUTED, fontFamily: Fonts.serif, fontSize: 13, fontStyle: 'italic', letterSpacing: -0.3, marginTop: 3 },

    sectionHead: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 14, marginTop: 34 },
    sectionTitle: { ...t, fontSize: 22, letterSpacing: -0.5 },
    sectionCount: { color: MUTED, fontSize: 15, fontWeight: '600' },
    sectionAction: { alignItems: 'center', flexDirection: 'row', gap: 2 },
    sectionActionText: { ...t, color: MUTED, fontSize: 13, fontWeight: '500' },
    track: { gap: 14, paddingBottom: 4 },
    list: { gap: 8 },
    empty: { alignItems: 'center', borderColor: '#EDEDED', borderRadius: 20, borderStyle: 'dashed', borderWidth: 1.5, flexDirection: 'row', gap: 12, minHeight: 72, padding: 14 },
    emptyIcon: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 19, height: 38, justifyContent: 'center', width: 38 },
    emptyTitle: { ...t, fontSize: 14.5, fontWeight: '600', letterSpacing: -0.2 },
    emptyText: { ...t, color: MUTED, fontSize: 12.5, marginTop: 3 },

    toast: { alignSelf: 'center', backgroundColor: '#2A2B2F', borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, position: 'absolute' },
    toastText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13, fontWeight: '500' },

    templateTrack: {
        gap: 14,
        paddingBottom: 8,
    },
    templateCard: {
        borderRadius: 26,
        height: 280,
        justifyContent: 'space-between',
        padding: 18,
    },
    templateMain: {
        flexDirection: 'row',
        gap: 14,
    },
    templateIcons: {
        alignItems: 'center',
    },
    templateIcon: {
        alignItems: 'center',
        backgroundColor: '#FFFFFF',
        borderColor: 'rgba(0,0,0,0.04)',
        borderRadius: 26,
        borderWidth: 1,
        height: 52,
        justifyContent: 'center',
        width: 52,
    },
    templateIconOverlap: {
        marginTop: -4,
    },
    templateMore: {
        color: '#1D1D1F',
        fontFamily: Fonts.sans,
        fontSize: 16,
        fontWeight: '500',
    },
    templateCopy: {
        flex: 1,
        minWidth: 0,
        paddingTop: 2,
    },
    templateTitle: {
        color: '#111111',
        fontFamily: Fonts.sans,
        fontSize: 17,
        fontWeight: '700',
        letterSpacing: -0.3,
        lineHeight: 21,
    },
    templateDescription: {
        color: '#8A8A88',
        fontFamily: Fonts.sans,
        fontSize: 12,
        lineHeight: 17,
        marginTop: 10,
    },
    templateFooter: {
        alignItems: 'center',
        alignSelf: 'flex-end',
        flexDirection: 'row',
        gap: 12,
    },
    usedBadge: {
        alignItems: 'center',
        borderColor: '#8E8E8C',
        borderRadius: 23,
        borderStyle: 'dashed',
        borderWidth: 1,
        height: 46,
        justifyContent: 'center',
        width: 46,
    },
    usedLabel: {
        color: '#6F6F6D',
        fontFamily: Fonts.sans,
        fontSize: 9,
        lineHeight: 11,
    },
    usedValue: {
        color: '#6F6F6D',
        fontFamily: Fonts.sans,
        fontSize: 9,
        lineHeight: 11,
    },
    startButton: {
        alignItems: 'center',
        backgroundColor: '#FFFFFF',
        borderRadius: 24,
        flexDirection: 'row',
        gap: 10,
        height: 48,
        justifyContent: 'center',
        paddingHorizontal: 24,
    },
    startButtonDark: {
        backgroundColor: '#1D1D1F',
    },
    startButtonText: {
        color: '#1D1D1F',
        fontFamily: Fonts.sans,
        fontSize: 14,
        fontWeight: '500',
    },
    startButtonTextDark: {
        color: '#FFFFFF',
    },
});
