import { useRef } from 'react';
import { Animated, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';

import { IconifyIcon } from '@/components/iconify-icon';
import { toggleSaved, useIsSaved } from '@/components/saved-templates-store';
import { useToast } from '@/components/toast';
import { Fonts } from '@/constants/theme';

type IconName = `${string}:${string}`;

export type Template = {
    id: string;
    title: string;
    description: string;
    icons: IconName[];
    tint: string;
    used: string;
};

const opened = new Map<string, Template>();

/** Remember the tapped card so the details screen can render it instantly, then open it. */
export function openTemplate(card: Template) {
    opened.set(card.id, card);
    router.push({ pathname: '/template/[id]', params: { id: card.id } });
}
export function openedTemplate(id: string) {
    return opened.get(id);
}

/** Suggested-workflow card shared by Home and Explore. Tapping the card or Start opens its details. */
export function TemplateCard({
    card,
    width,
    dark,
    onStart,
}: {
    card: Template;
    width: number;
    dark?: boolean;
    onStart?: (title: string) => void;
}) {
    const isSaved = useIsSaved(card.id);
    const toast = useToast();
    const pop = useRef(new Animated.Value(1)).current;
    const save = () => {
        const on = toggleSaved(card);
        // Quick press-in then a springy settle, so saving feels tactile.
        pop.setValue(0.7);
        Animated.spring(pop, { toValue: 1, friction: 4, tension: 220, useNativeDriver: Platform.OS !== 'web' }).start();
        toast.success(on ? 'Saved to your templates' : 'Removed from saved');
    };
    const open = () => { if (onStart) onStart(card.title); else openTemplate(card); };
    const visible = card.icons.length > 4 ? card.icons.slice(0, 3) : card.icons;
    const extra = card.icons.length - visible.length;
    return (
        <Pressable accessibilityHint="Opens template details" accessibilityLabel={card.title} onPress={() => openTemplate(card)}
            style={({ pressed }) => [styles.templateCard, { backgroundColor: card.tint, width }]}>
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
                <Pressable accessibilityLabel={isSaved ? 'Remove from saved' : 'Save template'} accessibilityRole="button" accessibilityState={{ selected: isSaved }}
                    hitSlop={12} onPress={save} style={styles.saveButton}>
                    {({ pressed }) => <Animated.View style={{ opacity: pressed ? 0.55 : 1, transform: [{ scale: pop }] }}>
                        <IconifyIcon color={isSaved ? '#111111' : 'rgba(17,17,17,0.55)'} name={isSaved ? 'ph:bookmark-simple-fill' : 'ph:bookmark-simple-light'} size={23} />
                    </Animated.View>}
                </Pressable>
                <View style={{ flex: 1 }} />
                <View style={styles.usedBadge}>
                    <Text style={styles.usedLabel}>Used</Text>
                    <Text style={styles.usedValue}>{card.used}</Text>
                </View>
                <Pressable
                    accessibilityLabel={`Start ${card.title}`}
                    accessibilityRole="button"
                    onPress={open}
                    style={({ pressed }) => [styles.startButton, dark && styles.startButtonDark, pressed && styles.pressed]}>
                    <Text style={[styles.startButtonText, dark && styles.startButtonTextDark]}>Start</Text>
                    <IconifyIcon color={dark ? '#FFFFFF' : '#1D1D1F'} name="lucide:play" size={15} />
                </Pressable>
            </View>
        </Pressable>
    );
}

const styles = StyleSheet.create({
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
        alignSelf: 'stretch',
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
    // Sits under the icon column: same 52px width, so it lines up with the app icons above.
    saveButton: {
        alignItems: 'center',
        height: 48,
        justifyContent: 'center',
        width: 52,
    },
    pressed: { opacity: 0.6 },
});
