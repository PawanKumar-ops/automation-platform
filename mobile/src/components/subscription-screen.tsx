import { useEffect, useRef, useState } from 'react';
import { Animated, BackHandler, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { router } from 'expo-router';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { historyStyles as hs } from '@/components/history-screen';
import { IconifyIcon } from '@/components/iconify-icon';
import { useToast } from '@/components/toast';
import { Fonts } from '@/constants/theme';

type Cycle = 'monthly' | 'yearly';
type Plan = {
  key: string; name: string; blurb: string; badge?: string;
  price: Record<Cycle, number | null>; was?: Record<Cycle, number | null>;
  note: string; features: string[]; cta: string; featured?: boolean;
};

const CUR = '₹';
const INK = '#111111';
const MUTED = '#6B6F76';
const LINE = '#ECECEF';
const BLUE = '#2563EB';

const PLANS: Plan[] = [
  { key: 'pro', name: 'Pro', blurb: 'For individuals automating everyday work.', badge: 'Popular',
    price: { monthly: 1299, yearly: 1191 }, note: '/month',
    features: ['1,000 tasks / month', 'Unlimited workflows', 'Premium apps', '2-minute polling', 'Branching workflows', '30-day run history'], cta: 'Get Pro', featured: true },
  { key: 'team', name: 'Team', blurb: 'For teams building and sharing automations.',
    price: { monthly: 4999, yearly: 4582 }, note: '/month',
    features: ['5,000 tasks / month', 'Shared workspaces', 'Roles & permissions', 'Team activity log', 'Everything in Pro', '1-minute polling'], cta: 'Get Team' },
  { key: 'enterprise', name: 'Enterprise', blurb: 'For organisations with advanced needs.',
    price: { monthly: 8999, yearly: 8249 }, note: '/month',
    features: ['10,000 tasks / month', 'SSO & audit logs', 'Priority support', '99.9% uptime SLA', 'Unlimited members', 'Dedicated manager'], cta: 'Get Enterprise' },
  { key: 'custom', name: 'Custom', blurb: 'A plan tailored to your volume and workflows.',
    price: { monthly: null, yearly: null }, note: 'Tailored pricing',
    features: ['Custom task limits', 'Dedicated manager', 'Custom integrations', 'Onboarding help', 'Volume pricing', 'Custom SLA'], cta: 'Contact sales' },
];

const DIGIT_H = 38;

/** Odometer-style number: each changed character rolls vertically, staggered left to right. */
function RollingNumber({ value, style }: { value: string; style: object }) {
  const [pair, setPair] = useState({ from: value, to: value });
  const progress = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (value === pair.to) return;
    setPair({ from: pair.to, to: value });
    progress.setValue(0);
    Animated.spring(progress, { toValue: 1, damping: 22, stiffness: 190, mass: 0.9, useNativeDriver: Platform.OS !== 'web' }).start();
  }, [value]);
  const len = Math.max(pair.from.length, pair.to.length);
  const from = pair.from.padStart(len, ' ');
  const to = pair.to.padStart(len, ' ');
  // Roll every digit from the first change onward, so e.g. 1,299 -> 1,191 rolls all of "299".
  let firstDiff = 0;
  while (firstDiff < len && from[firstDiff] === to[firstDiff]) firstDiff++;
  const up = pair.to.replace(/\D/g, '') > pair.from.replace(/\D/g, '') ? 1 : -1;
  return (
    <View accessibilityLabel={pair.to} style={{ flexDirection: 'row' }}>
      {to.split('').map((ch, i) => {
        const old = from[i];
        if (i < firstDiff || ch === ',' && old === ',') return ch === ' ' ? null : <Text key={i} style={style}>{ch}</Text>;
        const start = Math.min(0.35, i * 0.07);
        const p = progress.interpolate({ inputRange: [0, start, 1], outputRange: [0, 0, 1], extrapolate: 'clamp' });
        return (
          <View key={i} style={{ height: DIGIT_H, overflow: 'hidden' }}>
            {old !== ' ' ? <Animated.Text style={[style, { position: 'absolute', opacity: p.interpolate({ inputRange: [0, 0.6], outputRange: [1, 0], extrapolate: 'clamp' }), transform: [{ translateY: p.interpolate({ inputRange: [0, 1], outputRange: [0, -DIGIT_H * up] }) }] }]}>{old}</Animated.Text> : null}
            <Animated.Text style={[style, { opacity: p.interpolate({ inputRange: [0.3, 1], outputRange: [0, 1], extrapolate: 'clamp' }), transform: [{ translateY: p.interpolate({ inputRange: [0, 1], outputRange: [DIGIT_H * up, 0] }) }] }]}>{ch === ' ' ? '' : ch}</Animated.Text>
          </View>
        );
      })}
    </View>
  );
}

export function SubscriptionScreen() {
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const [cycle, setCycle] = useState<Cycle>('yearly');
  const topPad = Math.max(insets.top, 16);
  const blurTarget = useRef<View>(null);
  const NATIVE = Platform.OS !== 'web';
  // Sliding tab pill and a soft fade/lift on prices when the cycle changes.
  const [tabW, setTabW] = useState(0);
  const slide = useRef(new Animated.Value(1)).current;
  const swap = useRef(new Animated.Value(1)).current;
  const pick = (c: Cycle) => {
    if (c === cycle) return;
    Animated.spring(slide, { toValue: c === 'yearly' ? 1 : 0, useNativeDriver: NATIVE, damping: 22, stiffness: 260, mass: 0.8 }).start();
    setCycle(c);
    swap.setValue(0);
    Animated.timing(swap, { toValue: 1, duration: 260, useNativeDriver: NATIVE }).start();
  };
  const swapStyle = { opacity: swap.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }) };
  const pillX = slide.interpolate({ inputRange: [0, 1], outputRange: [0, tabW] });
  const pillStretch = slide.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, 1.12, 1] });
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: Platform.OS !== 'web' });
  const barFade = scrollY.interpolate({ inputRange: [0, 24], outputRange: [0, 1], extrapolate: 'clamp' });
  const close = () => (router.canGoBack() ? router.back() : router.replace('/settings'));
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { close(); return true; });
    return () => sub.remove();
  }, []);

  return (
    <View style={[hs.screen, styles.page]}>
      <StatusBar style="dark" />
      <BlurTargetView ref={blurTarget} style={[hs.screen, styles.page]}>
      <Animated.ScrollView contentContainerStyle={[hs.content, styles.list, { paddingBottom: Math.max(insets.bottom, 12) + 16, paddingTop: topPad + 56 + 12 }]}
        onScroll={onScroll} scrollEventThrottle={16} showsVerticalScrollIndicator={false}>
        <View accessibilityRole="tablist" onLayout={(e) => setTabW((e.nativeEvent.layout.width - 8) / 2)} style={styles.toggle}>
          {tabW > 0 ? <Animated.View pointerEvents="none" style={[styles.pill, { width: tabW, transform: [{ translateX: pillX }, { scaleX: pillStretch }] }]} /> : null}
          {(['monthly', 'yearly'] as Cycle[]).map((c) => (
            <Pressable accessibilityRole="tab" accessibilityState={{ selected: cycle === c }} key={c} onPress={() => pick(c)} style={styles.toggleItem}>
              <Text style={[styles.toggleText, cycle === c && styles.toggleTextOn]}>{c === 'monthly' ? 'Monthly' : 'Yearly'}</Text>
            </Pressable>
          ))}
        </View>

        {PLANS.map((plan) => {
          const price = plan.price[cycle];
          return (
            <View key={plan.key} style={[styles.card, plan.featured && styles.cardFeatured]}>
              <View style={styles.cardHead}>
                <Text style={styles.name}>{plan.name}</Text>
                <Animated.View style={[styles.badges, swapStyle]}>
                  {price != null && cycle === 'yearly' ? <View style={styles.off}><Text style={styles.offText}>1 month free</Text></View> : null}
                  {plan.badge ? <View style={styles.badge}><Text style={styles.badgeText}>{plan.badge}</Text></View> : null}
                </Animated.View>
              </View>
              <Text style={styles.blurb}>{plan.blurb}</Text>

              <Animated.View style={swapStyle}>
              <View style={styles.priceRow}>
                {price != null ? <>
                  <Text style={styles.currency}>{CUR}</Text>
                  <RollingNumber style={styles.price} value={price.toLocaleString('en-IN')} />
                  <Text style={styles.note}>{plan.note}</Text>
                  
                </> : <Text style={styles.priceCustom}>Let's talk</Text>}
              </View>
              </Animated.View>

              <View style={styles.features}>
                {plan.features.map((f) => (
                  <View key={f} style={styles.feature}>
                    <View style={styles.check}><IconifyIcon color={INK} name="lucide:check" size={10} /></View>
                    <Text numberOfLines={1} style={styles.featureText}>{f}</Text>
                  </View>
                ))}
              </View>

              <Pressable accessibilityRole="button" onPress={() => toast.success(`${plan.name} checkout is coming soon`)}
                style={({ pressed }) => [styles.cta, !plan.featured && styles.ctaQuiet, pressed && { opacity: 0.85 }]}>
                <Text style={[styles.ctaText, !plan.featured && styles.ctaTextQuiet]}>{plan.cta}</Text>
              </Pressable>
              <Animated.Text style={[styles.billing, swapStyle]}>
                {price == null ? 'Priced to your team and usage' : cycle === 'yearly' ? `${CUR}${(plan.price.monthly! * 11).toLocaleString('en-IN')} billed yearly · 12 months for 11` : 'Billed monthly · Cancel anytime'}
              </Animated.Text>
            </View>
          );
        })}
        <View style={styles.foot}>
          <IconifyIcon color={MUTED} name="lucide:lock" size={12} />
          <Text style={styles.footText}>Secure checkout · Cancel anytime</Text>
        </View>
      </Animated.ScrollView>
      </BlurTargetView>

      {/* Header: same frosted bar as Settings. */}
      <View pointerEvents="box-none" style={[hs.topBar, { height: topPad + 56 }]}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs><LinearGradient id="subscription-bar-fade" x1="0" x2="0" y1="0" y2="1">
              <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.94} /><Stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.8} /><Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.35} />
            </LinearGradient></Defs>
            <Rect fill="url(#subscription-bar-fade)" height={1} width={1} />
          </Svg>
        </Animated.View>
        <View pointerEvents="box-none" style={[hs.content, hs.header, { marginTop: topPad }]}>
          <Pressable accessibilityLabel="Back" accessibilityRole="button" hitSlop={8} onPress={close} style={({ pressed }) => [hs.circle, pressed && hs.pressed]}>
            <IconifyIcon color={INK} name="lucide:arrow-left" size={18} />
          </Pressable>
          <View pointerEvents="none" style={styles.center}>
            <Text accessibilityRole="header" style={styles.title}>Plans & billing</Text>
            <Text style={styles.sub}>Free plan</Text>
          </View>
          <View style={{ height: 34, width: 34 }} />
        </View>
      </View>
    </View>
  );
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
  page: { backgroundColor: '#FFFFFF' },
  center: { alignItems: 'center', left: 60, position: 'absolute', right: 60 },
  title: { ...t, fontSize: 17, fontWeight: '700', letterSpacing: -0.4 },
  sub: { ...t, color: '#8A8A8A', fontSize: 11.5, fontWeight: '500', marginTop: 1 },
  list: { gap: 12 },
  toggle: { backgroundColor: '#F3F3F5', borderRadius: 999, flexDirection: 'row', marginBottom: 4, padding: 4 },
  toggleItem: { alignItems: 'center', borderRadius: 999, flex: 1, height: 36, justifyContent: 'center' },
  pill: { backgroundColor: '#DCDCE0', borderRadius: 999, bottom: 4, left: 4, position: 'absolute', top: 4 },
  badges: { flexDirection: 'row', gap: 6, minHeight: 22 },
  off: { backgroundColor: '#F3F3F5', borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  offText: { color: INK, fontFamily: Fonts.sans, fontSize: 11.5, fontWeight: '600' },
  billing: { ...t, color: MUTED, fontSize: 12, marginTop: 8, textAlign: 'center' },
  toggleText: { ...t, color: MUTED, fontSize: 14, fontWeight: '600' },
  toggleTextOn: { color: INK },
  card: { backgroundColor: '#FFFFFF', borderColor: LINE, borderCurve: 'continuous', borderRadius: 20, borderWidth: 1, boxShadow: '0 1px 2px rgba(17,17,17,0.04)', padding: 16 } as object,
  cardFeatured: { borderColor: '#D6E2FB' },
  cardHead: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', minHeight: 24 },
  name: { ...t, fontSize: 18, fontWeight: '700', letterSpacing: -0.4 },
  badge: { backgroundColor: '#E8F0FE', borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  badgeText: { color: BLUE, fontFamily: Fonts.sans, fontSize: 11.5, fontWeight: '600' },
  blurb: { ...t, color: MUTED, fontSize: 12.5, marginTop: 4 },
  priceRow: { alignItems: 'flex-end', flexDirection: 'row', gap: 4, height: 38, marginTop: 10 },
  currency: { ...t, fontSize: 20, fontWeight: '700', marginBottom: 5 },
  price: { ...t, fontSize: 34, fontVariant: ['tabular-nums'], fontWeight: '800', height: 38, letterSpacing: -1.2, lineHeight: 38 },
  priceCustom: { ...t, fontSize: 26, fontWeight: '800', letterSpacing: -0.8, lineHeight: 38 },
  note: { ...t, color: MUTED, fontSize: 14, fontWeight: '600', marginBottom: 6 },
  was: { ...t, color: '#A3A3A8', fontSize: 12.5, fontWeight: '600', marginLeft: 4, textDecorationLine: 'line-through' },
  features: { borderTopColor: LINE, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row', flexWrap: 'wrap', marginTop: 12, paddingTop: 12, rowGap: 9 },
  feature: { alignItems: 'flex-start', flexDirection: 'row', gap: 7, paddingRight: 8, width: '50%' },
  check: { marginTop: 1, alignItems: 'center', backgroundColor: '#F1F1F3', borderRadius: 8, height: 16, justifyContent: 'center', width: 16 },
  featureText: { ...t, color: '#2B2D31', flexShrink: 1, fontSize: 12.5 },
  cta: { alignItems: 'center', backgroundColor: BLUE, borderRadius: 999, height: 44, justifyContent: 'center', marginTop: 14 },
  ctaQuiet: { backgroundColor: '#F3F3F5' },
  ctaText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 14.5, fontWeight: '700' },
  ctaTextQuiet: { color: INK },
  foot: { alignItems: 'center', flexDirection: 'row', gap: 6, justifyContent: 'center', marginTop: 4 },
  footText: { ...t, color: MUTED, fontSize: 12 },
});
