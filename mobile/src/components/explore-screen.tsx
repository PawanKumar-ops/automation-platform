import { ComponentRef, RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, BackHandler, Easing, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuth } from '@/auth/auth-context';
import { AiMark } from '@/components/ai-mark';

import { BOTTOM_NAV_SPACE, BottomNav } from '@/components/bottom-nav';
import { Template, TemplateCard } from '@/components/template-card';
import { IconifyIcon } from '@/components/iconify-icon';
import { Fonts } from '@/constants/theme';

const INK = '#111111';
const SURFACE = '#F5F5F5';
const MUTED = '#8A8A8A';
const NATIVE = Platform.OS !== 'web';
const SELECTION = Platform.OS === 'android' ? 'rgba(47,107,234,0.26)' : INK;
const TINTS = ['#EEF0FB', '#F8E9EC', '#E9EEEA', '#F3F0E8', '#EAF1F6', '#F4ECF6'];

type Section = { key: string; title: string; templates: Omit<Template, 'tint'>[] };

const SECTIONS: Section[] = [
  { key: 'featured', title: 'Featured Templates', templates: [
    { id: 'f4', title: 'Post new Slack messages to Notion as tasks', description: 'Capture requests from any channel and keep a clean task list in Notion without copy and paste.', icons: ['logos:slack-icon', 'logos:notion-icon'], used: '2864' },
    { id: 'f1', title: 'Save new Gmail attachments to Google Drive and log them in Sheets', description: 'Every attachment lands in the right Drive folder, with a searchable log row added to your spreadsheet.', icons: ['logos:google-gmail', 'thesvg-color:google-drive-2026', 'thesvg-color:google-sheets-2026'], used: '8412' },
    { id: 'f2', title: 'Summarize new Google Form responses with AI and email your team', description: 'Turn raw form answers into a short summary and send it to the people who need it, instantly.', icons: ['thesvg-color:google-forms-2026', 'logos:openai-icon', 'logos:google-gmail'], used: '5203' },
    { id: 'f3', title: 'Create calendar events from new rows in Google Sheets', description: 'Plan in a spreadsheet and let every new row become a scheduled event with the right details.', icons: ['thesvg-color:google-sheets-2026', 'logos:google-calendar'], used: '3977' },
  ] },
  { key: 'whatsapp', title: 'WhatsApp Automations', templates: [
    { id: 'w1', title: 'Reply to WhatsApp messages with an AI assistant', description: 'Answer common customer questions around the clock with replies drafted from your own knowledge base.', icons: ['logos:whatsapp-icon', 'logos:openai-icon'], used: '6120' },
    { id: 'w2', title: 'Send WhatsApp order updates when a Shopify order ships', description: 'Keep customers in the loop with a friendly message as soon as their order is on the way.', icons: ['logos:shopify', 'logos:whatsapp-icon'], used: '4388' },
    { id: 'w3', title: 'Save WhatsApp leads to Google Sheets', description: 'Log every new conversation as a lead row so your team can follow up without missing anyone.', icons: ['logos:whatsapp-icon', 'thesvg-color:google-sheets-2026'], used: '2741' },
  ] },
  { key: 'sales', title: 'Sales & Lead Management', templates: [
    { id: 's1', title: 'Add new HubSpot contacts to a Google Sheet and notify Slack', description: 'Track fresh leads in one place and alert your sales channel the moment they arrive.', icons: ['logos:hubspot', 'thesvg-color:google-sheets-2026', 'logos:slack-icon'], used: '3590' },
    { id: 's2', title: 'Score incoming leads with AI and update Salesforce', description: 'Rate every new lead by fit and intent, then write the score straight back to the record.', icons: ['logos:salesforce', 'logos:openai-icon'], used: '2215' },
    { id: 's3', title: 'Send a follow-up email after a meeting ends', description: 'When a Calendar meeting finishes, send a personal recap and next steps from Gmail automatically.', icons: ['logos:google-calendar', 'logos:google-gmail'], used: '4802' },
  ] },
  { key: 'ecommerce', title: 'E-commerce Automations', templates: [
    { id: 'e1', title: 'Log new Shopify orders in Google Sheets', description: 'Build a live order sheet for reporting, fulfilment and accounting with no manual exports.', icons: ['logos:shopify', 'thesvg-color:google-sheets-2026'], used: '7034' },
    { id: 'e2', title: 'Email customers when a Stripe payment fails', description: 'Recover revenue with a clear, timely email that helps customers update their payment details.', icons: ['logos:stripe', 'logos:google-gmail'], used: '3126' },
    { id: 'e3', title: 'Alert Slack when inventory runs low', description: 'Get a heads-up in your team channel before a best-selling product goes out of stock.', icons: ['logos:shopify', 'logos:slack-icon'], used: '1987' },
  ] },
  { key: 'marketing', title: 'Marketing & Social Media', templates: [
    { id: 'm1', title: 'Share new blog posts on LinkedIn and X', description: 'Publish once and let every new post go out to your social channels with a tailored caption.', icons: ['logos:wordpress-icon', 'logos:linkedin-icon', 'simple-icons:x'], used: '4471' },
    { id: 'm2', title: 'Add new subscribers to Mailchimp from Google Forms', description: 'Grow your list from any form and welcome new subscribers with your onboarding sequence.', icons: ['thesvg-color:google-forms-2026', 'logos:mailchimp-freddie'], used: '2650' },
    { id: 'm3', title: 'Save Instagram mentions to a Google Sheet', description: 'Keep track of every mention for campaign reports, outreach and user-generated content.', icons: ['logos:instagram-icon', 'thesvg-color:google-sheets-2026'], used: '1834' },
  ] },
  { key: 'ai', title: 'AI-Powered Workflows', templates: [
    { id: 'a1', title: 'Find YouTube videos by keyword, summarize with ChatGPT, and email the results', description: 'Discover relevant videos, get concise summaries, and receive a tidy digest in your inbox.', icons: ['logos:youtube-icon', 'logos:openai-icon', 'logos:google-gmail'], used: '5092' },
    { id: 'a2', title: 'Transcribe audio files from Google Drive with Whisper', description: 'Turn recordings into searchable text, saved to a document and shared with your team.', icons: ['thesvg-color:google-drive-2026', 'logos:openai-icon', 'logos:notion-icon'], used: '2117' },
    { id: 'a3', title: 'Classify support emails with AI and route them', description: 'Label every incoming email by topic and urgency, then forward it to the right person.', icons: ['logos:google-gmail', 'logos:openai-icon', 'logos:slack-icon'], used: '3368' },
  ] },
  { key: 'productivity', title: 'Productivity & Management', templates: [
    { id: 'p1', title: 'Get a daily agenda from Google Calendar in Slack', description: 'Start each morning with a short list of your meetings and focus time in one message.', icons: ['logos:google-calendar', 'logos:slack-icon'], used: '3945' },
    { id: 'p2', title: 'Turn starred emails into Trello cards', description: 'Star an email to make it a task, with the subject, sender and link kept on the card.', icons: ['logos:google-gmail', 'logos:trello'], used: '2508' },
    { id: 'p3', title: 'Back up new Drive files to a weekly folder', description: 'Keep your workspace tidy with automatic weekly folders for every new file you add.', icons: ['thesvg-color:google-drive-2026', 'thesvg-color:google-sheets-2026'], used: '1422' },
  ] },
];

// Same position-based palette as before, keyed to each card's original slot (the number in its id), so reordering keeps its colour.
const tintFor = (sectionKey: string, id: string | undefined, index: number) => {
  const slot = Number(String(id ?? '').replace(/\D/g, '')) || index + 1;
  return TINTS[(slot - 1 + sectionKey.length) % TINTS.length];
};

const ALL = SECTIONS.map((section) => ({ ...section, templates: section.templates.map((card, i) => ({ ...card, tint: tintFor(section.key, card.id, i) })) }));

export function ExploreScreen() {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { user } = useAuth();
  const [avatarFailed, setAvatarFailed] = useState(false);
  const blurTarget = useRef<ComponentRef<typeof View>>(null);
  const topPad = Math.max(insets.top, 16);
  const barH = topPad + 54;
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
  const bigFade = scrollY.interpolate({ inputRange: [0, 34], outputRange: [1, 0], extrapolate: 'clamp' });
  const barFade = scrollY.interpolate({ inputRange: [22, 52], outputRange: [0, 1], extrapolate: 'clamp' });
  const barTitleY = scrollY.interpolate({ inputRange: [22, 52], outputRange: [6, 0], extrapolate: 'clamp' });
  const [search, setSearch] = useState('');
  const [focused, setFocused] = useState(false);
  const [notice, setNotice] = useState('');
  const searchRef = useRef<TextInput>(null);
  const aiRef = useRef<TextInput>(null);
  const touchInside = useRef(false);
  // A touch anywhere outside the search or AI field drops focus.
  const blurInputs = () => {
    if (touchInside.current) { touchInside.current = false; return; }
    if (!searchRef.current?.isFocused() && !aiRef.current?.isFocused()) return;
    searchRef.current?.blur(); aiRef.current?.blur(); Keyboard.dismiss(); setFocused(false);
  };

  const compact = width < 680;
  const gutter = 16;
  const cardWidth = compact ? Math.min(width - 54, 330) : 346;
  const contentWidth = Math.min(width, 1244) - gutter * 2;

  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidHide', () => { searchRef.current?.blur(); setFocused(false); });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (search) { setSearch(''); return true; }
      router.replace('/dashboard'); return true;
    });
    return () => sub.remove();
  }, [search]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2400);
    return () => clearTimeout(timer);
  }, [notice]);

  const needle = search.trim().toLowerCase();
  const results = useMemo(() => {
    if (!needle) return [];
    const seen = new Set<string>();
    return ALL.flatMap((s) => s.templates.map((card) => ({ card, section: s.title })))
      .filter(({ card, section }) => `${card.title} ${card.description} ${section}`.toLowerCase().includes(needle) && !seen.has(card.id) && seen.add(card.id));
  }, [needle]);
  const initials = user?.name?.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || 'U';
  const start = (title: string) => setNotice(`Starting “${title}”`);

  return (
    <View onTouchStart={blurInputs} style={styles.screen}>
      <BlurTargetView ref={blurTarget} style={styles.screen}>
        <Animated.ScrollView contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 10) + BOTTOM_NAV_SPACE - 2, paddingTop: topPad }}
          keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" onScroll={onScroll} scrollEventThrottle={16} showsVerticalScrollIndicator={false}>
          <View style={styles.content}>
            <View style={styles.header}>
              <Animated.Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { opacity: bigFade }]}>Explore</Animated.Text>
            </View>

            <Pressable onPress={() => searchRef.current?.focus()} onPressIn={() => setFocused(true)} onTouchStart={() => { touchInside.current = true; }} style={[styles.search, focused && styles.searchFocused]}>
              <IconifyIcon color={focused ? INK : '#9A9A9A'} name="lucide:search" size={18} />
              <TextInput ref={searchRef} accessibilityLabel="Search templates" autoCorrect={false} cursorColor={INK} onBlur={() => setFocused(false)} onChangeText={setSearch}
                onFocus={() => setFocused(true)} placeholder="Search templates" placeholderTextColor="#9A9A9A" returnKeyType="search" selectionColor={SELECTION}
                style={styles.searchInput} value={search} />
              {search ? <Pressable accessibilityLabel="Clear search" hitSlop={10} onPress={() => setSearch('')} style={styles.searchClear}>
                <IconifyIcon color="#FFFFFF" name="lucide:x" size={11} />
              </Pressable> : null}
            </Pressable>
          </View>

          {needle ? <View style={styles.content}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>{results.length ? `${results.length} results` : 'Results'}</Text>
            </View>
            {results.length ? <View style={styles.results}>
              {results.map(({ card }) => <TemplateCard card={card} key={card.id} onStart={start} width={Math.min(contentWidth, 520)} />)}
            </View> : <View style={styles.empty}>
              <View style={styles.emptyIcon}><IconifyIcon color={INK} name="lucide:search-x" size={22} /></View>
              <Text style={styles.emptyTitle}>No templates found</Text>
              <Text style={styles.emptyText}>Try another app or task, or describe it to AI below the search.</Text>
              <Pressable accessibilityRole="button" onPress={() => setSearch('')} style={({ pressed }) => [styles.emptyBtn, pressed && styles.pressed]}>
                <Text style={styles.emptyBtnText}>Clear search</Text>
              </Pressable>
            </View>}
          </View> : <>
            <View style={styles.content}>
              <AiPrompt inputRef={aiRef} onSend={() => setNotice('AI workflow builder is on the way')} onTouchInside={() => { touchInside.current = true; }} />
            </View>

            {ALL.map((section) => <View key={section.key} style={styles.section}>
              <View style={[styles.content, styles.sectionHead]}>
                <Text style={styles.sectionTitle}>{section.title}</Text>
              </View>
              <ScrollView contentContainerStyle={[styles.track, { paddingHorizontal: gutter + Math.max(0, (width - 1244) / 2) }]} decelerationRate="fast" horizontal
                showsHorizontalScrollIndicator={false} snapToInterval={cardWidth + 14}>
                {section.templates.map((card) => <TemplateCard card={card} dark={section.key === 'featured' && card.id === 'f1'} key={card.id} onStart={start} width={cardWidth} />)}
              </ScrollView>
            </View>)}
          </>}
        </Animated.ScrollView>
      </BlurTargetView>

      {/* Pinned top bar, identical to History / Workflows / Activity. */}
      <View pointerEvents="box-none" style={[styles.topBar, { height: barH }]}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs>
              <LinearGradient id="explore-topbar-fade" x1="0" x2="0" y1="0" y2="1">
                <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.94} />
                <Stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.8} />
                <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.35} />
              </LinearGradient>
            </Defs>
            <Rect fill="url(#explore-topbar-fade)" height={1} width={1} />
          </Svg>
        </Animated.View>
        <View pointerEvents="box-none" style={[styles.content, styles.header, { marginTop: topPad }]}>
          <Animated.View pointerEvents="none" style={{ opacity: barFade, transform: [{ translateY: barTitleY }] }}>
            <Text numberOfLines={1} style={styles.barTitle}>Explore</Text>
            <Text numberOfLines={1} style={styles.barSub}>{needle ? `${results.length} results` : 'Templates and ideas'}</Text>
          </Animated.View>
          <View style={styles.headerActions}>
            <Pressable accessibilityLabel="Search templates" accessibilityRole="button" onPress={() => searchRef.current?.focus()} style={({ pressed }) => [styles.circle, pressed && styles.pressed]}>
              <IconifyIcon color={INK} name="lucide:search" size={17} />
            </Pressable>
            <Pressable accessibilityLabel="Open settings" accessibilityRole="button" onPress={() => router.push('/settings')} style={({ pressed }) => [styles.avatar, pressed && styles.pressed]}>
              {user?.avatarUrl && !avatarFailed
                ? <Image contentFit="cover" onError={() => setAvatarFailed(true)} source={{ uri: user.avatarUrl }} style={styles.avatar} />
                : <View style={styles.avatarFallback}><Text style={styles.avatarText}>{initials}</Text></View>}
            </Pressable>
          </View>
        </View>
      </View>

      {notice ? <View pointerEvents="none" style={[styles.toast, { bottom: Math.max(insets.bottom, 10) + BOTTOM_NAV_SPACE + 12 }]}>
        <Text style={styles.toastText}>{notice}</Text>
      </View> : null}
      <BottomNav blurTarget={blurTarget} initial="explore" />
    </View>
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

  search: { alignItems: 'center', backgroundColor: SURFACE, borderColor: 'transparent', borderRadius: 24, borderWidth: 1.5, flexDirection: 'row', gap: 10, height: 48, marginTop: 12, paddingLeft: 16, paddingRight: 12 },
  searchFocused: { backgroundColor: '#FFFFFF', borderColor: '#E2E2E6' },
  searchInput: { ...t, flex: 1, fontSize: 15.5, height: '100%', letterSpacing: -0.1, outlineStyle: 'none' } as object,
  searchClear: { alignItems: 'center', backgroundColor: '#B8B8B8', borderRadius: 9, height: 18, justifyContent: 'center', width: 18 },

  aiBox: { backgroundColor: '#FAFAFC', borderRadius: 22, marginTop: 14, paddingBottom: 10, paddingLeft: 15, paddingRight: 10, paddingTop: 9, boxShadow: '0 0 16px rgba(156,196,255,0.18)' } as object,
  aiBoxOn: { backgroundColor: '#FFFFFF', boxShadow: '0 0 20px rgba(156,196,255,0.3)' } as object,
  aiField: { justifyContent: 'flex-start', minHeight: 44 },
  // Hint overlay sits exactly where the input's text starts.
  aiInput: { ...t, fontSize: 15.5, letterSpacing: -0.1, lineHeight: 21, maxHeight: 120, minHeight: 44, outlineStyle: 'none', paddingHorizontal: 0, paddingBottom: 0, paddingTop: 10, textAlignVertical: 'top' } as object,
  aiHintRow: { alignItems: 'center', flexDirection: 'row', left: 0, position: 'absolute', right: 0, top: 10 },
  aiHint: { ...t, color: '#A0A0A5', flexShrink: 1, fontSize: 15.5, letterSpacing: -0.1, lineHeight: 21 },
  aiCaret: { backgroundColor: '#9CC4FF', borderRadius: 1, height: 17, marginLeft: 1, width: 1.5 },
  aiFoot: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginTop: 6, paddingLeft: 2 },
  aiSend: { alignItems: 'center', backgroundColor: '#EDEDEF', borderRadius: 17, height: 34, justifyContent: 'center', width: 34 },
  aiSendOn: { backgroundColor: '#25262B' },

  section: {},
  sectionHead: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  sectionTitle: { ...t, fontSize: 22, letterSpacing: -0.5, marginBottom: 14, marginTop: 34 },
  count: { ...t, backgroundColor: '#EDEDEF', borderRadius: 6, color: '#3A3A3C', fontSize: 11.5, fontWeight: '600', minWidth: 22, overflow: 'hidden', paddingHorizontal: 6, paddingVertical: 2, textAlign: 'center' },
  track: { gap: 14, paddingBottom: 4 },
  results: { alignItems: 'center', gap: 14 },

  empty: { alignItems: 'center', paddingHorizontal: 24, paddingVertical: 48 },
  emptyIcon: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 26, height: 52, justifyContent: 'center', width: 52 },
  emptyTitle: { ...t, fontSize: 17, fontWeight: '700', letterSpacing: -0.3, marginTop: 14 },
  emptyText: { ...t, color: MUTED, fontSize: 13, lineHeight: 19, marginTop: 6, textAlign: 'center' },
  emptyBtn: { backgroundColor: SURFACE, borderRadius: 20, marginTop: 16, paddingHorizontal: 18, paddingVertical: 10 },
  emptyBtnText: { ...t, fontSize: 14, fontWeight: '600' },

  toast: { alignSelf: 'center', backgroundColor: '#2A2B2F', borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, position: 'absolute' },
  toastText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 13, fontWeight: '500' },
});

const HINTS = ['Turn an idea into a workflow', 'Tell me what to automate', 'Describe it, I will build it', 'What should run on its own?'];

/** AI prompt: clean field with one continuous gradient outline (canvas AI drawer palette) whose colours slowly rotate. */
export function AiPrompt({ onSend, inputRef, onTouchInside, minHeight }: { onSend: () => void; inputRef: RefObject<TextInput | null>; onTouchInside: () => void; minHeight?: number }) {
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);
  const [hint, setHint] = useState(0);
  const [typed, setTyped] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [angle, setAngle] = useState(0);
  const caret = useRef(new Animated.Value(1)).current;

  // Rotate the gradient direction; the outline itself never moves, so it stays even and unbroken.
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setAngle(((Date.now() - started) / 6000) * Math.PI * 2), 40);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(caret, { toValue: 0.15, duration: 520, easing: Easing.inOut(Easing.quad), useNativeDriver: NATIVE }),
      Animated.timing(caret, { toValue: 1, duration: 520, easing: Easing.inOut(Easing.quad), useNativeDriver: NATIVE }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [caret]);
  useEffect(() => {
    if (value || focused) return;
    const full = HINTS[hint];
    let timer: ReturnType<typeof setTimeout>;
    if (!deleting && typed.length < full.length) timer = setTimeout(() => setTyped(full.slice(0, typed.length + 1)), 60 + Math.random() * 40);
    else if (!deleting) timer = setTimeout(() => setDeleting(true), 1800);
    else if (typed.length > 0) timer = setTimeout(() => setTyped(full.slice(0, typed.length - 1)), 28);
    else timer = setTimeout(() => { setDeleting(false); setHint((h) => (h + 1) % HINTS.length); }, 420);
    return () => clearTimeout(timer);
  }, [typed, deleting, hint, value, focused]);

  const { w, h } = size;
  const cx = w / 2, cy = h / 2, rad = Math.hypot(w, h) / 2;
  const dx = Math.cos(angle) * rad, dy = Math.sin(angle) * rad;
  const ready = value.trim().length > 0;
  return <View onLayout={(e) => setSize({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })} onTouchStart={onTouchInside}
    style={[styles.aiBox, focused && styles.aiBoxOn]}>
    {w > 0 ? <Svg height={h} pointerEvents="none" style={StyleSheet.absoluteFill} width={w}>
      <Defs>
        <LinearGradient gradientUnits="userSpaceOnUse" id="ai-outline" x1={cx - dx} x2={cx + dx} y1={cy - dy} y2={cy + dy}>
          <Stop offset="0" stopColor="#8FE3BF" />
          <Stop offset="0.35" stopColor="#9CC4FF" />
          <Stop offset="0.65" stopColor="#C2B2FF" />
          <Stop offset="1" stopColor="#8FE3BF" />
        </LinearGradient>
      </Defs>
      <Rect fill="none" height={h - 1.5} rx={21.25} stroke="url(#ai-outline)" strokeWidth={1.5} width={w - 1.5} x={0.75} y={0.75} />
    </Svg> : null}
    <View style={[styles.aiField, minHeight ? { minHeight } : null]}>
      {!value && !focused ? <View pointerEvents="none" style={styles.aiHintRow}>
        <Text numberOfLines={1} style={styles.aiHint}>{typed}</Text>
        <Animated.View style={[styles.aiCaret, { opacity: caret }]} />
      </View> : null}
      <TextInput ref={inputRef} accessibilityLabel="Describe a workflow to build" cursorColor={INK} multiline onBlur={() => setFocused(false)} onChangeText={setValue}
        onFocus={() => setFocused(true)} placeholder={focused ? 'Describe your workflow' : ''} placeholderTextColor="#A0A0A5"
        selectionColor={SELECTION} style={[styles.aiInput, minHeight ? { minHeight } : null]} value={value} />
    </View>
    <View style={styles.aiFoot}>
      <AiMark animated={false} size={18} />
      <Pressable accessibilityLabel="Generate workflow" accessibilityRole="button" disabled={!ready} onPress={onSend}
        style={({ pressed }) => [styles.aiSend, ready && styles.aiSendOn, pressed && styles.pressed]}>
        <IconifyIcon color={ready ? '#FFFFFF' : '#A0A0A5'} name="lucide:arrow-up" size={18} />
      </Pressable>
    </View>
  </View>;
}
