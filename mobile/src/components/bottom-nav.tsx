import { ComponentRef, RefObject, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { IconifyIcon } from '@/components/iconify-icon';
import { Fonts } from '@/constants/theme';

type TabKey = 'home' | 'workflows' | 'create' | 'explore' | 'activity';

const TABS: { key: TabKey; label: string; icon?: `${string}:${string}` }[] = [
    { key: 'home', label: 'Home' },
    { key: 'workflows', label: 'Workflows', icon: 'ph:tree-structure' },
    { key: 'create', label: 'Create' },
    { key: 'explore', label: 'Explore', icon: 'ph:compass' },
    { key: 'activity', label: 'Activity', icon: 'ph:chart-bar' },
];

const INK = '#111111';
const MUTED = '#6E6E6E';
const TAB_W = 64;
const ICON = 22;
const BAR_PADDING = 4;
export const BOTTOM_NAV_SPACE = 80;

function TabIcon({ tabKey, icon, active }: { tabKey: TabKey; icon?: `${string}:${string}`; active: boolean }) {
    if (tabKey === 'home') {
        return active ? (
            <Image contentFit="contain" source={require('@/assets/taskvyn.icon/black.svg')} style={styles.homeGlyph} />
        ) : (
            <Image contentFit="contain" source={require('@/assets/images/nav-home.png')} style={styles.homeGlyph} tintColor={MUTED} />
        );
    }
    if (tabKey === 'create') {
        return (
            <View style={styles.createIcon}>
                <IconifyIcon color="#FFFFFF" name="ph:plus-bold" size={14} />
            </View>
        );
    }
    return <IconifyIcon color={active ? INK : MUTED} name={active ? `${icon!}-fill` : icon!} size={ICON} />;
}

/** Floating frosted pill navigation, modeled on the reference design. */
export function BottomNav({ initial = 'home', blurTarget }: { initial?: Exclude<TabKey, 'create'>; blurTarget?: RefObject<ComponentRef<typeof View> | null> }) {
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const [active, setActive] = useState<TabKey>(initial);
    const activeIndex = TABS.findIndex((tab) => tab.key === active);

    return (
        <View pointerEvents="box-none" style={[styles.wrap, { bottom: Math.max(insets.bottom, 10) + 8 }]}>
            <View accessibilityRole="tablist" style={styles.bar}>
                {/* Android blurs only content wrapped in the screen's BlurTargetView. */}
                <BlurView
                    blurMethod={Platform.OS === 'android' && blurTarget ? 'dimezisBlurView' : undefined}
                    blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
                    intensity={Platform.OS === 'ios' ? 40 : 30}
                    style={StyleSheet.absoluteFill}
                    tint="light"
                />
                <View pointerEvents="none" style={styles.glassTint} />
                {/* Fixed-width tabs keep the pill's inset identical on both ends. */}
                <View pointerEvents="none" style={[styles.indicator, { transform: [{ translateX: activeIndex * TAB_W }] }]} />
                {TABS.map((tab) => {
                    const selected = tab.key === active;
                    return (
                        <Pressable
                            accessibilityLabel={tab.label}
                            accessibilityRole={tab.key === 'create' ? 'button' : 'tab'}
                            accessibilityState={{ selected }}
                            key={tab.key}
                            onPress={() => {
                                if (tab.key === 'create') return router.push('/canvas');
                                setActive(tab.key);
                                if (tab.key === initial) return;
                                if (tab.key === 'activity') router.replace('/activity');
                                else if (tab.key === 'workflows') router.replace('/workflows');
                                else if (tab.key === 'explore') router.replace('/explore');
                                else if (tab.key === 'home') router.replace('/dashboard');
                            }}
                            style={({ pressed }) => [styles.tab, pressed && styles.pressed]}>
                            <View style={styles.iconBox}>
                                <TabIcon active={selected} icon={tab.icon} tabKey={tab.key} />
                            </View>
                            <Text
                                adjustsFontSizeToFit
                                minimumFontScale={0.85}
                                numberOfLines={1}
                                style={[styles.label, selected && styles.labelActive]}>
                                {tab.label}
                            </Text>
                        </Pressable>
                    );
                })}
                {/* Border drawn as an overlay so it doesn't shift the tabs. */}
                <View pointerEvents="none" style={styles.glassEdge} />
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    wrap: {
        alignItems: 'center',
        left: 0,
        position: 'absolute',
        right: 0,
    },
    bar: {
        alignItems: 'center',
        backgroundColor: 'transparent',
        borderRadius: 32,
        flexDirection: 'row',
        height: 60,
        overflow: 'hidden',
        padding: BAR_PADDING,
        ...Platform.select({
            web: { backdropFilter: 'blur(20px) saturate(180%)', boxShadow: '0 6px 20px rgba(0,0,0,0.06)' } as object,
            default: { shadowColor: '#000', shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.06, shadowRadius: 16 },
        }),
    },
    tab: {
        alignItems: 'center',
        alignSelf: 'stretch',
        borderRadius: 26,
        gap: 3,
        justifyContent: 'center',
        width: TAB_W,
    },
    glassTint: {
        ...StyleSheet.absoluteFillObject,
        backgroundColor: Platform.select({ ios: 'rgba(255,255,255,0.72)', android: 'rgba(255,255,255,0.72)', default: 'rgba(255,255,255,0.78)' }),
    },
    glassEdge: {
        ...StyleSheet.absoluteFillObject,
        borderColor: 'rgba(0,0,0,0.06)',
        borderRadius: 32,
        borderWidth: 1,
    },
    indicator: {
        backgroundColor: 'rgba(0,0,0,0.075)',
        borderRadius: 26,
        bottom: BAR_PADDING,
        left: BAR_PADDING,
        position: 'absolute',
        top: BAR_PADDING,
        width: TAB_W,
    },
    iconBox: {
        alignItems: 'center',
        height: ICON,
        justifyContent: 'center',
        width: ICON,
    },
    homeGlyph: {
        height: ICON,
        width: ICON,
    },
    createIcon: {
        alignItems: 'center',
        backgroundColor: '#111111',
        borderRadius: 7,
        height: ICON,
        justifyContent: 'center',
        width: ICON,
    },
    label: {
        color: MUTED,
        fontFamily: Fonts.sans,
        fontSize: 11,
        fontWeight: '500',
        letterSpacing: -0.1,
    },
    labelActive: {
        color: INK,
        fontWeight: '600',
    },
    pressed: {
        opacity: 0.6,
    },
});
