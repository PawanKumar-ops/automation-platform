import { ComponentRef, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, BackHandler, Easing, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuth } from '@/auth/auth-context';
import { BOTTOM_NAV_SPACE, BottomNav } from '@/components/bottom-nav';
import { IconifyIcon } from '@/components/iconify-icon';
import { Fonts } from '@/constants/theme';

type Range = 'week' | 'month' | 'year';
type Icon = `${string}:${string}`;

const INK = '#111111';
const ACCENT = '#FF5A1F';
const BAR = '#DEDEDE';
const SURFACE = '#F5F5F5';
const HEADER_HEIGHT = 56; // same as the home header
const CHART_HEIGHT = 120;
const TASK_LIMIT = 1000;

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const APPS: { name: string; icon: Icon; tasks: number }[] = [
    { name: 'Gmail', icon: 'logos:google-gmail', tasks: 182 },
    { name: 'Slack', icon: 'logos:slack-icon', tasks: 141 },
    { name: 'Notion', icon: 'logos:notion-icon', tasks: 96 },
    { name: 'Google Calendar', icon: 'logos:google-calendar', tasks: 74 },
    { name: 'Google Drive', icon: 'logos:google-drive-2020', tasks: 58 },
    { name: 'GitHub', icon: 'logos:github-icon', tasks: 43 },
    { name: 'Figma', icon: 'logos:figma', tasks: 27 },
    { name: 'Discord', icon: 'logos:discord-icon', tasks: 21 },
];

// Stable placeholder usage so values don't jump between renders.
const seeded = (i: number, base: number, spread: number) => Math.round(base + spread * Math.abs(Math.sin(i * 12.9898 + 4.1)));

type Period = { key: string; top: string; bottom: string };

function buildPeriods(range: Range, today: Date): { items: Period[]; current: number } {
    if (range === 'week') {
        const monday = new Date(today);
        monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
        const items = WEEKDAYS.map((day, i) => {
            const d = new Date(monday);
            d.setDate(monday.getDate() + i);
            return { key: day, top: String(d.getDate()).padStart(2, '0'), bottom: day };
        });
        return { items, current: (today.getDay() + 6) % 7 };
    }
    if (range === 'month') {
        const items = MONTHS.map((m) => ({ key: m, top: m, bottom: String(today.getFullYear()) }));
        return { items, current: today.getMonth() };
    }
    const items = Array.from({ length: 5 }, (_, i) => {
        const y = today.getFullYear() - 4 + i;
        return { key: String(y), top: String(y), bottom: i === 4 ? 'Now' : 'Year' };
    });
    return { items, current: 4 };
}

function buildBars(range: Range, period: number) {
    if (range === 'week') return WEEKDAYS.map((label, i) => ({ label, value: seeded(i + period * 7, 20, 120) }));
    if (range === 'month') return ['W1', 'W2', 'W3', 'W4', 'W5'].map((label, i) => ({ label, value: seeded(i + period * 5, 120, 600) }));
    return MONTHS.map((label, i) => ({ label, value: seeded(i + period * 12, 400, 2600) }));
}

export function ActivityScreen() {
    const { user } = useAuth();
    const insets = useSafeAreaInsets();
    const blurTarget = useRef<ComponentRef<typeof View>>(null);
    const today = useMemo(() => new Date(), []);
    const [avatarFailed, setAvatarFailed] = useState(false);
    const [range, setRange] = useState<Range>('week');
    const [filterOpen, setFilterOpen] = useState(false);
    // Phone back returns to Home (Activity replaces Home in the stack, so there's nothing to pop).
    useEffect(() => {
        const sub = BackHandler.addEventListener('hardwareBackPress', () => {
            router.replace('/dashboard');
            return true;
        });
        return () => sub.remove();
    }, []);

    const { items: periods, current } = useMemo(() => buildPeriods(range, today), [range, today]);
    const [period, setPeriod] = useState(current);
    useEffect(() => setPeriod(current), [current, range]);

    const bars = useMemo(() => buildBars(range, period), [range, period]);
    const dismissTip = useRef<(() => void) | null>(null);

    // Months scroll: centre the current month with a gentle animated settle so the row reads as scrollable.
    const calRef = useRef<ComponentRef<typeof ScrollView>>(null);
    const calItems = useRef<{ x: number; width: number }[]>([]);
    const [calViewW, setCalViewW] = useState(0);
    const revealCurrent = () => {
        const item = calItems.current[current];
        if (range !== 'month' || !item || !calViewW) return;
        const x = Math.max(item.x + item.width / 2 - calViewW / 2, 0);
        calRef.current?.scrollTo({ animated: false, x: Math.max(x - 40, 0) });
        setTimeout(() => calRef.current?.scrollTo({ animated: true, x }), 60);
    };
    useEffect(() => {
        if (range === 'month') revealCurrent();
        else calRef.current?.scrollTo({ animated: false, x: 0 });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [range, calViewW]);
    const total = bars.reduce((s, b) => s + b.value, 0);
    const limit = range === 'week' ? TASK_LIMIT : range === 'month' ? TASK_LIMIT * 4 : TASK_LIMIT * 52;
    const performed = Math.min(total, limit);
    const appTotal = APPS.reduce((s, a) => s + a.tasks, 0);
    const initials = user?.name?.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || 'U';
    const rangeWord = range === 'week' ? 'week' : range === 'month' ? 'month' : 'year';

    return (
        <View onTouchStart={() => dismissTip.current?.()} style={styles.screen}>
            <BlurTargetView ref={blurTarget} style={styles.screen}>
            <ScrollView
                contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 10) + BOTTOM_NAV_SPACE - 2, paddingTop: Math.max(insets.top, 16) }}
                showsVerticalScrollIndicator={false}>
                <View style={styles.content}>
                    <View style={styles.header}>
                        <Text accessibilityRole="header" style={styles.title}>Activity</Text>
                        <View style={styles.headerActions}>
                            <Pressable
                                accessibilityLabel="Filter range"
                                accessibilityRole="button"
                                onPress={() => setFilterOpen(true)}
                                style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
                                <IconifyIcon color={INK} name="lucide:list-filter" size={18} />
                            </Pressable>
                            <Pressable
                                accessibilityLabel="Open settings"
                                accessibilityRole="button"
                                onPress={() => router.push('/settings')}
                                style={({ pressed }) => [styles.avatarButton, pressed && styles.pressed]}>
                                {user?.avatarUrl && !avatarFailed ? (
                                    <Image contentFit="cover" onError={() => setAvatarFailed(true)} source={{ uri: user.avatarUrl }} style={styles.avatarImage} />
                                ) : (
                                    <View style={styles.avatarFallback}><Text style={styles.avatarText}>{initials}</Text></View>
                                )}
                            </Pressable>
                        </View>
                    </View>
                </View>

                <ScrollView
                    contentContainerStyle={styles.calendar}
                    horizontal
                    onLayout={(e) => setCalViewW(e.nativeEvent.layout.width)}
                    ref={calRef}
                    scrollEnabled={range === 'month'}
                    showsHorizontalScrollIndicator={false}>
                    {periods.map((p, i) => {
                        const selected = i === period;
                        return (
                            <Pressable
                                accessibilityRole="tab"
                                accessibilityState={{ selected }}
                                key={p.key}
                                onLayout={(e) => { calItems.current[i] = e.nativeEvent.layout; if (i === current) revealCurrent(); }}
                                onPress={() => setPeriod(i)}
                                style={[styles.calItem, range !== 'month' && styles.calItemWeek]}>
                                <Text style={[styles.calTop, selected && styles.calActive]}>{p.top}</Text>
                                <Text style={[styles.calBottom, selected && styles.calActiveSub]}>{p.bottom}</Text>
                                <View style={[styles.calDot, i === current && { backgroundColor: selected ? ACCENT : '#D0D0D0' }]} />
                            </Pressable>
                        );
                    })}
                </ScrollView>

                <BarChart bars={bars} dismissRef={dismissTip} key={`${range}-${period}`} />

                <View style={styles.content}>
                    <View style={styles.cards}>
                        <View style={styles.card}>
                            <Text style={styles.cardLabel}>Tasks Performed</Text>
                            <Text style={styles.cardValue}>
                                {performed.toLocaleString()}
                                <Text style={styles.cardSub}>/{limit.toLocaleString()}</Text>
                            </Text>
                        </View>
                        <View style={styles.card}>
                            <Text style={styles.cardLabel}>Time Saved</Text>
                            <Text style={styles.cardValue}>{((performed * 1.6) / 60).toFixed(1)} hrs</Text>
                        </View>
                    </View>
                    <View style={styles.note}>
                        <View style={styles.noteDot} />
                        <Text style={styles.noteText}>You automated 12% more than last {rangeWord}</Text>
                    </View>

                    <Text style={styles.sectionTitle}>App usage</Text>
                    <View style={styles.list}>
                        {APPS.map((app) => {
                            const tasks = Math.round((app.tasks / appTotal) * total);
                            return (
                                <View key={app.name} style={styles.row}>
                                    <View style={styles.appIcon}><IconifyIcon name={app.icon} size={22} /></View>
                                    <View style={{ flex: 1 }}>
                                        <Text numberOfLines={1} style={styles.appName}>{app.name}</Text>
                                        <Text style={styles.appMeta}>{Math.round((app.tasks / appTotal) * 100)}% of activity</Text>
                                    </View>
                                    <Text style={styles.appValue}>{tasks.toLocaleString()}<Text style={styles.appUnit}> tasks</Text></Text>
                                </View>
                            );
                        })}
                    </View>
                </View>
            </ScrollView>
            </BlurTargetView>

            {filterOpen ? <FilterMenu onClose={() => setFilterOpen(false)} onSelect={setRange} range={range} /> : null}
            <BottomNav blurTarget={blurTarget} initial="activity" />
        </View>
    );
}

const NATIVE = Platform.OS !== 'web';
const TIP_SPACE = 52; // room above the tallest bar for the tooltip

function ChartBar({ height, active, delay, onPress, onLayout, label, width }: { height: number; active: boolean; delay: number; onPress: () => void; onLayout: (x: number, w: number) => void; label: string; width?: number }) {
    const grow = useRef(new Animated.Value(0)).current;
    const glow = useRef(new Animated.Value(active ? 1 : 0)).current;
    useEffect(() => {
        Animated.spring(grow, { delay, damping: 18, mass: 0.9, stiffness: 140, toValue: 1, useNativeDriver: NATIVE }).start();
    }, [delay, grow]);
    useEffect(() => {
        Animated.timing(glow, { duration: 320, easing: Easing.out(Easing.cubic), toValue: active ? 1 : 0, useNativeDriver: NATIVE }).start();
    }, [active, glow]);
    // scaleY from the bottom keeps the animation on the native thread.
    const grown = { transform: [{ translateY: grow.interpolate({ inputRange: [0, 1], outputRange: [height / 2, 0] }) }, { scaleY: grow }] };
    return (
        <Pressable hitSlop={6} onLayout={(e) => onLayout(e.nativeEvent.layout.x, e.nativeEvent.layout.width)} onPress={onPress} style={[styles.slot, width ? { width } : { flex: 1 }]}>
            <View style={styles.barArea}>
                <Animated.View style={[styles.bar, { height }, grown]}>
                    <Animated.View style={[StyleSheet.absoluteFill, styles.barActive, { opacity: glow }]} />
                </Animated.View>
            </View>
            <Text style={styles.barLabel}>{label}</Text>
        </Pressable>
    );
}

function BarChart({ bars, dismissRef }: { bars: { label: string; value: number }[]; dismissRef: { current: (() => void) | null } }) {
    const max = Math.max(...bars.map((b) => b.value));
    const [selected, setSelected] = useState(() => bars.findIndex((b) => b.value === max));
    const [tip, setTip] = useState<number | null>(null);
    const [contentW, setContentW] = useState(0);
    const [slots, setSlots] = useState<Record<number, { x: number; w: number }>>({});
    const token = useRef(0);
    const tipFade = useRef(new Animated.Value(0)).current;
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const slot = bars.length > 7 ? 46 : undefined; // scroll when there are more bars than fit
    useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

    const hide = () => {
        if (timer.current) clearTimeout(timer.current);
        const mine = token.current;
        Animated.timing(tipFade, { duration: 200, toValue: 0, useNativeDriver: NATIVE }).start(() => {
            if (token.current === mine) setTip(null); // a newer tap wins
        });
    };
    useEffect(() => {
        dismissRef.current = hide;
        return () => { dismissRef.current = null; };
    });

    const press = (i: number) => {
        token.current += 1;
        setSelected(i);
        setTip(i);
        if (timer.current) clearTimeout(timer.current);
        tipFade.stopAnimation();
        tipFade.setValue(0);
        Animated.timing(tipFade, { duration: 200, easing: Easing.out(Easing.cubic), toValue: 1, useNativeDriver: NATIVE }).start();
        timer.current = setTimeout(hide, 2200);
    };

    // Bubble sits a fixed gap from the bar's measured edge, level with its top.
    const GAP = 8;
    const HALF_BAR = 4;
    let tipPos: { left?: number; right?: number; top: number } = { top: 0 };
    let tipOnRight = true;
    const slotBox = tip !== null ? slots[tip] : undefined;
    if (tip !== null && slotBox && contentW) {
        const center = slotBox.x + slotBox.w / 2;
        const h = Math.max((bars[tip].value / max) * CHART_HEIGHT, 24);
        const top = TIP_SPACE + CHART_HEIGHT - h;
        tipOnRight = tip < bars.length / 2;
        tipPos = tipOnRight ? { left: center + HALF_BAR + GAP, top } : { right: contentW - center + HALF_BAR + GAP, top };
    }

    return (
        <ScrollView
            contentContainerStyle={[styles.chart, !slot && { flexGrow: 1 }]}
            decelerationRate="fast"
            horizontal
            showsHorizontalScrollIndicator={false}
            snapToInterval={slot}>
            <View onLayout={(e) => setContentW(e.nativeEvent.layout.width)} style={[styles.chartInner, !slot && { flex: 1 }]}>
                {bars.map((bar, i) => (
                    <ChartBar
                        active={i === selected}
                        delay={i * 35}
                        height={Math.max((bar.value / max) * CHART_HEIGHT, 24)}
                        key={bar.label}
                        label={bar.label}
                        onLayout={(x, w) => setSlots((prev) => (prev[i]?.x === x && prev[i]?.w === w ? prev : { ...prev, [i]: { x, w } }))}
                        onPress={() => press(i)}
                        width={slot}
                    />
                ))}
                {tip !== null && slotBox ? (
                    <Animated.View
                        pointerEvents="none"
                        style={[styles.tooltip, tipPos, { transformOrigin: tipOnRight ? 'left top' : 'right top', opacity: tipFade, transform: [{ translateX: tipFade.interpolate({ inputRange: [0, 1], outputRange: [tipOnRight ? -4 : 4, 0] }) }, { scale: tipFade.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }] }]}>
                        <Text style={styles.tooltipLabel}>Tasks</Text>
                        <Text style={styles.tooltipValue}>{bars[tip].value.toLocaleString()}</Text>
                    </Animated.View>
                ) : null}
            </View>
        </ScrollView>
    );
}

const OPTIONS: { key: Range; label: string; icon: Icon }[] = [
    { key: 'week', label: 'Weeks', icon: 'lucide:calendar-days' },
    { key: 'month', label: 'Months', icon: 'lucide:calendar-range' },
    { key: 'year', label: 'Years', icon: 'lucide:calendar' },
];

/** Frosted dropdown matching the canvas context menu; closes on any outside tap. */
function FilterMenu({ range, onClose, onSelect }: { range: Range; onClose: () => void; onSelect: (r: Range) => void }) {
    const insets = useSafeAreaInsets();
    const anim = useRef(new Animated.Value(0)).current;
    useEffect(() => {
        Animated.spring(anim, { damping: 20, mass: 0.7, stiffness: 320, toValue: 1, useNativeDriver: NATIVE }).start();
    }, [anim]);
    const close = (then?: () => void) =>
        Animated.timing(anim, { duration: 120, easing: Easing.in(Easing.quad), toValue: 0, useNativeDriver: NATIVE }).start(() => { onClose(); then?.(); });
    return (
        <Modal animationType="none" onRequestClose={() => close()} transparent visible>
            <Pressable accessibilityLabel="Close menu" onPress={() => close()} style={StyleSheet.absoluteFill} />
            <Animated.View
                style={[styles.menu, { top: Math.max(insets.top, 16) + HEADER_HEIGHT - 4, opacity: anim, transform: [
                    { translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-10, 0] }) },
                    { scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) },
                ] }]}>
                {Platform.OS === 'ios' ? <BlurView intensity={40} style={StyleSheet.absoluteFill} tint="light" /> : null}
                {OPTIONS.map((o) => {
                    const active = o.key === range;
                    return (
                        <Pressable
                            accessibilityRole="menuitem"
                            accessibilityState={{ selected: active }}
                            key={o.key}
                            onPress={() => close(() => onSelect(o.key))}
                            style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]}>
                            <IconifyIcon color="#141518" name={o.icon} size={19} />
                            <Text style={styles.menuText}>{o.label}</Text>
                            {active ? <IconifyIcon color="#141518" name="lucide:check" size={16} /> : null}
                        </Pressable>
                    );
                })}
            </Animated.View>
        </Modal>
    );
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
    screen: { backgroundColor: '#FFFFFF', flex: 1 },
    content: { alignSelf: 'center', maxWidth: 1244, paddingHorizontal: 16, width: '100%' },
    header: { alignItems: 'center', flexDirection: 'row', height: HEADER_HEIGHT, justifyContent: 'space-between' },
    title: { ...t, fontSize: 32, fontWeight: '800', letterSpacing: -1.2 },
    headerActions: { alignItems: 'center', flexDirection: 'row', gap: 10 },
    circle: {
        alignItems: 'center', backgroundColor: '#FFFFFF', borderColor: '#EAEAEA', borderRadius: 17, borderWidth: 1,
        height: 34, justifyContent: 'center', overflow: 'hidden', width: 34,
    },
    avatarButton: { borderRadius: 17, height: 34, overflow: 'hidden', width: 34 },
    avatarImage: { borderRadius: 17, height: 34, width: 34 },
    avatarFallback: { alignItems: 'center', backgroundColor: '#1D1D1F', borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
    avatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 12, fontWeight: '700' },
    pressed: { opacity: 0.6 },

    calendar: { flexGrow: 1, paddingHorizontal: 10, paddingTop: 8 },
    calItem: { alignItems: 'center', paddingHorizontal: 10, paddingVertical: 4 },
    calItemWeek: { flex: 1, paddingHorizontal: 0 },
    calTop: { ...t, color: '#C4C4C4', fontSize: 20, fontWeight: '700', letterSpacing: -0.4 },
    calBottom: { ...t, color: '#C4C4C4', fontSize: 11, marginTop: 1 },
    calActive: { color: INK },
    calActiveSub: { color: '#555555' },
    calDot: { backgroundColor: 'transparent', borderRadius: 2, height: 4, marginTop: 5, width: 4 },

    chart: { paddingTop: 0 },
    chartInner: { flexDirection: 'row', paddingHorizontal: 16 },
    slot: { alignItems: 'center' },
    barArea: { height: CHART_HEIGHT + TIP_SPACE, justifyContent: 'flex-end' },
    bar: { backgroundColor: BAR, borderRadius: 999, overflow: 'hidden', width: 8 },
    barActive: { backgroundColor: ACCENT },
    tooltip: {
        backgroundColor: '#505050', borderRadius: 9, paddingHorizontal: 9, paddingVertical: 6, position: 'absolute',
        ...Platform.select({ web: { boxShadow: '0 8px 24px rgba(0,0,0,0.16)' }, default: { elevation: 6, shadowColor: '#000', shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.16, shadowRadius: 14 } }),
    },
    tooltipLabel: { color: 'rgba(255,255,255,0.75)', fontFamily: Fonts.sans, fontSize: 11 },
    tooltipValue: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13, fontWeight: '500', marginTop: 1 },
    barLabel: { ...t, color: '#333333', fontSize: 12, marginTop: 12 },

    cards: { flexDirection: 'row', gap: 8, marginTop: 24 },
    card: { backgroundColor: SURFACE, borderRadius: 16, flex: 1, gap: 12, paddingHorizontal: 12, paddingVertical: 14 },
    cardLabel: { ...t, color: '#333333', fontSize: 12 },
    cardValue: { ...t, fontSize: 19, letterSpacing: -0.4 },
    cardSub: { color: '#A0A0A0', fontSize: 13 },
    note: { alignItems: 'center', flexDirection: 'row', gap: 8, marginTop: 16, paddingLeft: 2 },
    noteDot: { backgroundColor: ACCENT, borderRadius: 6, height: 11, width: 11 },
    noteText: { ...t, color: '#444444', fontSize: 12 },

    sectionTitle: { ...t, fontSize: 22, letterSpacing: -0.5, marginBottom: 14, marginTop: 34 },
    list: { gap: 8 },
    row: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 18, flexDirection: 'row', gap: 12, padding: 10, paddingRight: 16 },
    appIcon: { alignItems: 'center', backgroundColor: '#FFFFFF', borderRadius: 24, height: 48, justifyContent: 'center', width: 48 },
    appName: { ...t, fontSize: 15, fontWeight: '500' },
    appMeta: { ...t, color: '#8A8A8A', fontSize: 12, marginTop: 2 },
    appValue: { ...t, fontSize: 18, letterSpacing: -0.3 },
    appUnit: { color: '#8A8A8A', fontSize: 12 },

    menu: {
        backgroundColor: 'rgba(255,255,255,0.93)', borderRadius: 16, minWidth: 176, overflow: 'hidden', paddingVertical: 6, position: 'absolute', right: 16,
        boxShadow: '0 4px 18px rgba(20,22,26,0.10), 0 1px 4px rgba(20,22,26,0.05)',
        transformOrigin: 'top right',
        ...Platform.select({ web: { backdropFilter: 'blur(12px)' }, default: {} }),
    } as object,
    menuItem: { alignItems: 'center', borderRadius: 10, flexDirection: 'row', gap: 12, height: 44, marginHorizontal: 6, paddingLeft: 12, paddingRight: 14 },
    menuItemPressed: { backgroundColor: 'rgba(20,21,24,0.04)' },
    menuText: { color: '#141518', flex: 1, fontFamily: Fonts.sans, fontSize: 15, letterSpacing: -0.1 },
});
