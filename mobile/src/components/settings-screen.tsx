import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Animated, BackHandler, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { router, type Href } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { useAuth } from '@/auth/auth-context';
import { historyStyles as hs } from '@/components/history-screen';
import { IconifyIcon } from '@/components/iconify-icon';
import { useToast } from '@/components/toast';
import { Fonts } from '@/constants/theme';

type IconName = `${string}:${string}`;
type Row = { key: string; icon: IconName; label: string; value?: string; href?: Href };
type Section = { title: string; rows: Row[] };

const INK = '#111111';
const MUTED = '#8A8A8A';
const SOFT = '#A3A3A8';
const DANGER = '#D93D42';
const PAGE = '#FFFFFF';
const BLUE = '#2F6BEA';
const NATIVE = Platform.OS !== 'web';

const SECTIONS: Section[] = [
  { title: 'Account', rows: [
    { key: 'personal', icon: 'lucide:user-round', label: 'Personal information' },
    { key: 'security', icon: 'lucide:shield-check', label: 'Security & login' },
    { key: 'notifications', icon: 'lucide:bell', label: 'Notifications', href: '/notifications' },
  ] },
  { title: 'Subscription', rows: [
    { key: 'billing', icon: 'lucide:credit-card', label: 'Plans & billing', value: 'Free', href: '/subscription' },
  ] },
  { title: 'Support', rows: [
    { key: 'help', icon: 'lucide:life-buoy', label: 'Help center' },
    { key: 'contact', icon: 'lucide:message-circle', label: 'Contact support' },
  ] },
  { title: 'Legal & about', rows: [
    { key: 'legal', icon: 'lucide:file-text', label: 'Terms & privacy' },
    { key: 'about', icon: 'lucide:info', label: 'About Taskvyn' },
  ] },
];

// Google avatar URLs default to a tiny 96px crop; request a sharp version.
function largeAvatar(url?: string | null) {
  if (!url) return null;
  return /googleusercontent\.com/.test(url) ? url.replace(/=s\d+(-c)?$/, '=s256-c') : url;
}

export function SettingsScreen() {
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { user, signOut } = useAuth();
  const [signingOut, setSigningOut] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const avatar = imageFailed ? null : largeAvatar(user?.avatarUrl);
  const blurTarget = useRef<View>(null);
  const topPad = Math.max(insets.top, 16);
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
  const barFade = scrollY.interpolate({ inputRange: [0, 24], outputRange: [0, 1], extrapolate: 'clamp' });

  const close = () => (router.canGoBack() ? router.back() : router.replace('/dashboard'));
  // Handle system back here so the mounted screen underneath does not redirect elsewhere.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { close(); return true; });
    return () => sub.remove();
  }, []);
  const initials = user?.name?.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase() || 'U';

  const soon = (label: string) => toast.success(`${label} is coming soon`);
  const open = (row: Row) => (row.href ? router.push(row.href) : soon(row.label));

  const doSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try { await signOut(); router.replace('/sign-in'); } finally { setSigningOut(false); }
  };
  const confirmSignOut = () => {
    if (Platform.OS === 'web') {
      if (typeof window === 'undefined' || window.confirm('Log out of your account?')) void doSignOut();
      return;
    }
    Alert.alert('Log out', 'Log out of your account?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log out', style: 'destructive', onPress: () => void doSignOut() },
    ]);
  };
  return (
    <View style={[hs.screen, styles.page]}>
      <StatusBar style="dark" />
      <BlurTargetView ref={blurTarget} style={[hs.screen, styles.page]}>
        <Animated.ScrollView contentContainerStyle={[hs.content, { paddingBottom: Math.max(insets.bottom, 12) + 12, paddingTop: topPad + 56 }]}
          onScroll={onScroll} scrollEventThrottle={16} showsVerticalScrollIndicator={false}>

          {/* Profile */}
          <View style={styles.profile}>
            {avatar
              ? <Image contentFit="cover" onError={() => setImageFailed(true)} source={{ uri: avatar }} style={styles.avatar} transition={200} />
              : <View style={[styles.avatar, styles.avatarFallback]}><Text style={styles.avatarText}>{initials}</Text></View>}
            <Text numberOfLines={1} style={styles.name}>{user?.name || 'Your account'}</Text>
            {user?.email ? <Text numberOfLines={1} style={styles.email}>{user.email}</Text> : null}
          </View>

          {/* Upgrade: one compact row, one clear action. Plans are chosen on the billing screen. */}
          <View style={styles.plan}>
            <View style={styles.planCopy}>
              <Text numberOfLines={1} style={styles.planTitle}>Do more with Taskvyn</Text>
              <Text numberOfLines={1} style={styles.planSub}>More tasks, premium apps and much more</Text>
            </View>
            <Pressable accessibilityLabel="Upgrade your plan" accessibilityRole="button" hitSlop={6} onPress={() => router.push('/subscription')}
              style={({ pressed }) => [styles.planCta, pressed && styles.planCtaPressed]}>
              <Text style={styles.planCtaText}>Upgrade</Text>
            </Pressable>
          </View>

          {/* Lists */}
          {SECTIONS.map((section) => (
            <View key={section.title}>
              <Text accessibilityRole="header" style={styles.section}>{section.title}</Text>
              {section.rows.map((row, i) => (
                <Pressable accessibilityHint={row.value ? `Current: ${row.value}` : undefined} accessibilityRole="button" key={row.key} onPress={() => open(row)}
                  style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}>
                  {i > 0 ? <View style={styles.rowLine} /> : null}
                  <View style={styles.rowIcon}><IconifyIcon color={INK} name={row.icon} size={18} /></View>
                  <Text numberOfLines={1} style={styles.rowLabel}>{row.label}</Text>
                  {row.value ? <Text style={styles.rowValue}>{row.value}</Text> : null}
                  <IconifyIcon color={SOFT} name="lucide:chevron-right" size={17} />
                </Pressable>
              ))}
            </View>
          ))}

          {/* Bottom */}
          <View style={styles.logoutGap} />
          <Pressable accessibilityLabel="Log out" accessibilityRole="button" disabled={signingOut} onPress={confirmSignOut}
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}>
            <View style={[styles.rowIcon, styles.rowIconDanger]}>{signingOut ? <ActivityIndicator color={DANGER} size="small" /> : <IconifyIcon color={DANGER} name="lucide:log-out" size={18} />}</View>
            <Text style={[styles.rowLabel, { color: DANGER }]}>Log out</Text>
          </Pressable>
        </Animated.ScrollView>
      </BlurTargetView>

      {/* Header: same frosted bar as Notifications. */}
      <View pointerEvents="box-none" style={[hs.topBar, { height: topPad + 56 }]}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs><LinearGradient id="settings-bar-fade" x1="0" x2="0" y1="0" y2="1">
              <Stop offset="0" stopColor={PAGE} stopOpacity={0.94} /><Stop offset="0.75" stopColor={PAGE} stopOpacity={0.8} /><Stop offset="1" stopColor={PAGE} stopOpacity={0.35} />
            </LinearGradient></Defs>
            <Rect fill="url(#settings-bar-fade)" height={1} width={1} />
          </Svg>
        </Animated.View>
        <View pointerEvents="box-none" style={[hs.content, hs.header, { marginTop: topPad }]}>
          <Pressable accessibilityLabel="Back" accessibilityRole="button" hitSlop={8} onPress={close} style={({ pressed }) => [hs.circle, pressed && hs.pressed]}>
            <IconifyIcon color={INK} name="lucide:arrow-left" size={18} />
          </Pressable>
          <View pointerEvents="none" style={styles.center}>
            <Text accessibilityRole="header" style={styles.title}>Settings</Text>
            <Text style={styles.sub}>Free plan</Text>
          </View>
          <View style={styles.headerSpacer} />
        </View>
      </View>
    </View>
  );
}

const AVATAR = 76;
const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
  page: { backgroundColor: PAGE },
  center: { alignItems: 'center', left: 60, position: 'absolute', right: 60 },
  title: { ...t, fontSize: 17, fontWeight: '700', letterSpacing: -0.4 },
  sub: { ...t, color: MUTED, fontSize: 11.5, fontWeight: '500', marginTop: 1 },
  headerSpacer: { height: 34, width: 34 },

  // Profile: compact photo with a white ring, like the reference.
  profile: { alignItems: 'center', paddingBottom: 4, paddingTop: 10 },
  avatar: { backgroundColor: '#EDEDEF', borderRadius: AVATAR / 2, height: AVATAR, width: AVATAR },
  avatarFallback: { alignItems: 'center', backgroundColor: '#1D1D1F', justifyContent: 'center' },
  avatarText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 25, fontWeight: '700', letterSpacing: -0.5 },
  name: { ...t, fontSize: 18, fontWeight: '700', letterSpacing: -0.4, marginTop: 12, maxWidth: '90%' },
  email: { ...t, color: MUTED, fontSize: 13.5, marginTop: 2, maxWidth: '90%' },

  plan: { alignItems: 'center', backgroundColor: '#F5F8FF', borderColor: '#E4ECFD', borderCurve: 'continuous', borderRadius: 16, borderWidth: 1, flexDirection: 'row', gap: 12, marginTop: 20, paddingLeft: 16, paddingRight: 12, paddingVertical: 12 } as object,
  planCopy: { flex: 1, minWidth: 0 },
  planTitle: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  planSub: { ...t, color: '#5E6473', fontSize: 12.5, marginTop: 2 },
  planCta: { alignItems: 'center', backgroundColor: BLUE, borderRadius: 16, height: 32, justifyContent: 'center', paddingHorizontal: 14 },
  planCtaPressed: { opacity: 0.85 },
  planCtaText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13, fontWeight: '600' },

  // Lists: small caps label on the grey page, then full-width white rows split by a hairline of page colour.
  section: { ...t, color: MUTED, fontSize: 12, fontWeight: '500', letterSpacing: 0.4, marginBottom: 2, marginTop: 26, textTransform: 'uppercase' },
  row: { alignItems: 'center', flexDirection: 'row', gap: 14, marginHorizontal: -16, minHeight: 60, paddingHorizontal: 16 },
  rowPressed: { backgroundColor: '#F7F7F8' },
  // Hairline between rows, starting under the label (after the icon).
  rowLine: { backgroundColor: '#EEEEF0', height: StyleSheet.hairlineWidth, left: 66, position: 'absolute', right: 0, top: 0 },
  // Soft tile behind each icon, like the reference.
  rowIcon: { alignItems: 'center', backgroundColor: '#F4F4F6', borderCurve: 'continuous', borderRadius: 10, height: 36, justifyContent: 'center', width: 36 } as object,
  rowIconDanger: { backgroundColor: 'rgba(217,61,66,0.08)' },
  rowLabel: { ...t, flex: 1, fontSize: 15, fontWeight: '500', letterSpacing: -0.15 },
  rowValue: { ...t, color: MUTED, fontSize: 13.5, marginRight: -6 },
  logoutGap: { backgroundColor: '#EEEEF0', height: StyleSheet.hairlineWidth, marginBottom: 4, marginTop: 20 },
});
