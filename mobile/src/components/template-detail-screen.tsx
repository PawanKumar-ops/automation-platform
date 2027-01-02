import { useMemo, useRef } from 'react';
import { Animated, Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { BlurTargetView, BlurView } from 'expo-blur';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { TEMPLATES } from '@/components/dashboard';
import { ALL } from '@/components/explore-screen';
import type { Icon } from '@/components/folder-screen';
import { historyStyles as hs } from '@/components/history-screen';
import { IconifyIcon } from '@/components/iconify-icon';
import { toggleSaved, useIsSaved } from '@/components/saved-templates-store';
import { openedTemplate, type Template } from '@/components/template-card';
import { useToast } from '@/components/toast';
import { Fonts } from '@/constants/theme';

const INK = '#111111';
const SURFACE = '#F5F5F5';
const MUTED = '#8A8A8A';
const BLUE = '#2F6BEA';
const NATIVE = Platform.OS !== 'web';

type AppInfo = { name: string; trigger: string; action: string; access: string; instant?: boolean };

// What each app does when it starts a template (trigger) or appears later (action).
const APPS: Record<string, AppInfo> = {
  'logos:google-gmail': { name: 'Gmail', trigger: 'A new email arrives', action: 'Send an email', access: 'Read and send email' },
  'thesvg-color:google-sheets-2026': { name: 'Google Sheets', trigger: 'A new row is added', action: 'Add a row to a sheet', access: 'Edit spreadsheets' },
  'thesvg-color:google-drive-2026': { name: 'Google Drive', trigger: 'A new file is uploaded', action: 'Save a file to a folder', access: 'Manage files' },
  'thesvg-color:google-forms-2026': { name: 'Google Forms', trigger: 'A form gets a new response', action: 'Create a form', access: 'Read responses' },
  'logos:google-calendar': { name: 'Google Calendar', trigger: 'A meeting starts or ends', action: 'Create an event', access: 'Manage events' },
  'logos:slack-icon': { name: 'Slack', trigger: 'A new message is posted', action: 'Post a message to a channel', access: 'Read and post messages', instant: true },
  'logos:notion-icon': { name: 'Notion', trigger: 'A page is added to a database', action: 'Create a page', access: 'Edit pages' },
  'logos:openai-icon': { name: 'ChatGPT', trigger: 'A prompt is received', action: 'Summarize or classify with AI', access: 'Use your API key' },
  'logos:youtube-icon': { name: 'YouTube', trigger: 'New videos match your keywords', action: 'Search videos', access: 'Read public videos' },
  'logos:google-ads': { name: 'Google Ads', trigger: 'A campaign changes', action: 'Look up keyword data', access: 'Read campaigns' },
  'logos:discord-icon': { name: 'Discord', trigger: 'A new message is posted', action: 'Post to a channel', access: 'Post messages', instant: true },
  'simple-icons:x': { name: 'X', trigger: 'A watched account posts', action: 'Publish a post', access: 'Read and post' },
  'logos:linear-icon': { name: 'Linear', trigger: 'An issue is created', action: 'Create an issue', access: 'Create issues', instant: true },
  'logos:whatsapp-icon': { name: 'WhatsApp', trigger: 'A new message arrives', action: 'Send a message', access: 'Send and receive messages', instant: true },
  'logos:shopify': { name: 'Shopify', trigger: 'An order is placed or ships', action: 'Update an order', access: 'Read orders and stock', instant: true },
  'logos:hubspot': { name: 'HubSpot', trigger: 'A new contact is added', action: 'Update a contact', access: 'Read and edit contacts', instant: true },
  'logos:salesforce': { name: 'Salesforce', trigger: 'A new lead is created', action: 'Update a lead', access: 'Edit leads' },
  'logos:stripe': { name: 'Stripe', trigger: 'A payment fails', action: 'Look up a customer', access: 'Read payments', instant: true },
  'logos:wordpress-icon': { name: 'WordPress', trigger: 'A post is published', action: 'Create a post', access: 'Read posts' },
  'logos:linkedin-icon': { name: 'LinkedIn', trigger: 'A post is shared', action: 'Share a post', access: 'Post on your behalf' },
  'logos:mailchimp-freddie': { name: 'Mailchimp', trigger: 'Someone subscribes', action: 'Add a subscriber', access: 'Manage audiences' },
  'logos:instagram-icon': { name: 'Instagram', trigger: 'Your account is mentioned', action: 'Reply to a mention', access: 'Read mentions' },
  'logos:trello': { name: 'Trello', trigger: 'A card is created', action: 'Create a card', access: 'Edit boards' },
};
const appFor = (icon: Icon): AppInfo => APPS[icon] ?? { name: icon.split(':')[1].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), trigger: 'Something new happens', action: 'Do an action', access: 'Basic access' };
const CONNECTED = new Set(['logos:google-gmail', 'logos:slack-icon']); // UI-only until linked apps load here.

// A flow is a tree of app steps. Every step receives data from the app above it; when a step has several
// next steps, the flow branches there: by rule (condition) or all at once (parallel). Paths keep chaining apps.
type Mode = 'parallel' | 'condition';
type FlowNode = { icon: Icon; text?: string; rule?: string; mode?: Mode; next: FlowNode[] };
/** Step that continues to one app, or branches into several. */
const step = (icon: Icon, text?: string, next: FlowNode[] = [], mode: Mode = 'parallel'): FlowNode => ({ icon, text, next, mode });
const rule = (label: string, node: FlowNode): FlowNode => ({ ...node, rule: label });
const chain = (icons: Icon[]): FlowNode => icons.reduceRight<FlowNode | null>((next, icon) => step(icon, undefined, next ? [next] : []), null)!;

const G: Record<string, Icon> = { gmail: 'logos:google-gmail', sheets: 'thesvg-color:google-sheets-2026', drive: 'thesvg-color:google-drive-2026', slack: 'logos:slack-icon', notion: 'logos:notion-icon', ai: 'logos:openai-icon', linear: 'logos:linear-icon' };
const FLOWS: Record<string, FlowNode> = {
  // Showcase: ChatGPT's label picks a path; the urgent path chains to Linear, which then notifies two apps at once.
  support: step(G.slack, 'New message in #support', [
    step(G.ai, 'Label the topic and urgency', [
      rule('If urgent', step(G.linear, 'Create a high-priority issue', [
        step(G.slack, 'Post the issue link in #on-call'),
        step(G.gmail, 'Email the on-call engineer'),
      ], 'parallel')),
      rule('If feature request', step(G.notion, 'Add it to the product roadmap', [step(G.slack, 'Reply in the thread: added to roadmap')])),
      rule('Otherwise', step(G.sheets, 'Log it in the support tracker', [step(G.slack, 'Reply in the thread: we’re on it')])),
    ], 'condition'),
  ]),
  research: step('logos:youtube-icon', undefined, [step('logos:google-ads', undefined, [step(G.ai, undefined, [step(G.gmail), step(G.sheets)])])]),
  f1: step(G.gmail, undefined, [step(G.drive), step(G.sheets)]),
  s1: step('logos:hubspot', undefined, [step(G.sheets), step(G.slack)]),
  m1: step('logos:wordpress-icon', undefined, [step('logos:linkedin-icon'), step('simple-icons:x')]),
  a3: step(G.gmail, undefined, [step(G.ai, 'Label the email topic', [
    rule('If billing', step(G.slack, 'Post it in #billing')), rule('If bug', step(G.linear, 'Create a bug issue')), rule('Otherwise', step(G.notion, 'Add it to the inbox page')),
  ], 'condition')]),
};
// Every app step uses 1 task per run. Rule branches run only one path, so the total can be a range.
function tasks(node: FlowNode): [number, number] {
  if (!node.next.length) return [1, 1];
  const kids = node.next.map(tasks);
  const [lo, hi] = node.mode === 'condition' && node.next.length > 1
    ? [Math.min(...kids.map((k) => k[0])), Math.max(...kids.map((k) => k[1]))]
    : [kids.reduce((n, k) => n + k[0], 0), kids.reduce((n, k) => n + k[1], 0)];
  return [lo + 1, hi + 1];
}
const iconsIn = (node: FlowNode): Icon[] => [node.icon, ...node.next.flatMap(iconsIn)];

function find(id: string): Template | undefined {
  return openedTemplate(id) ?? TEMPLATES.find((t) => t.id === id) ?? ALL.flatMap((s) => s.templates).find((t) => t.id === id);
}
const compact = (n: string) => { const v = Number(n); return v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k` : n; };

export function TemplateDetailScreen() {
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { id } = useLocalSearchParams<{ id: string }>();
  const template = useMemo(() => find(id ?? ''), [id]);
  const saved = useIsSaved(id ?? '');
  const blurTarget = useRef<View>(null);
  const topPad = Math.max(insets.top, 16);
  const scrollY = useRef(new Animated.Value(0)).current;
  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: NATIVE });
  const barFade = scrollY.interpolate({ inputRange: [60, 120], outputRange: [0, 1], extrapolate: 'clamp' });
  const barTitleY = scrollY.interpolate({ inputRange: [60, 120], outputRange: [6, 0], extrapolate: 'clamp' });
  const back = () => (router.canGoBack() ? router.back() : router.replace('/explore'));

  if (!template) {
    return <View style={[hs.screen, styles.missing]}>
      <Text style={styles.sectionTitle}>Template not found</Text>
      <Pressable accessibilityRole="button" onPress={back} style={({ pressed }) => [styles.cta, { alignSelf: 'center', marginTop: 16, paddingHorizontal: 28 }, pressed && hs.pressed]}>
        <Text style={styles.ctaText}>Go back</Text>
      </Pressable>
    </View>;
  }

  const apps = [...new Set(template.icons)].map((icon) => ({ icon, ...appFor(icon) }));
  const [first, ...rest] = apps;
  const flow = FLOWS[template.id] ?? chain([first.icon, ...rest.map((a) => a.icon)]);
  // Apps that only appear inside the flow still need connecting.
  [...new Set(iconsIn(flow))].forEach((icon) => { if (!apps.some((x) => x.icon === icon)) apps.push({ icon, ...appFor(icon) }); });
  const [taskLo, taskHi] = tasks(flow);
  const taskLabel = `${taskLo === taskHi ? taskLo : `${taskLo}–${taskHi}`} ${taskHi === 1 ? 'task' : 'tasks'} per run`;
  const toConnect = apps.filter((a) => !CONNECTED.has(a.icon)).length;
  const setup = Math.max(2, apps.length + toConnect);
  const use = () => { toast.success('Template added. Finish setup in the editor'); router.push('/canvas'); };

  return (
    <View style={hs.screen}>
      <BlurTargetView ref={blurTarget} style={hs.screen}>
        <Animated.ScrollView contentContainerStyle={[hs.content, { paddingBottom: Math.max(insets.bottom, 12) + 96, paddingTop: topPad + 56 }]}
          onScroll={onScroll} scrollEventThrottle={16} showsVerticalScrollIndicator={false}>

          {/* Hero: the card the user tapped, enlarged. */}
          <View style={[styles.hero, { backgroundColor: template.tint }]}>
            <View style={styles.heroIcons}>
              {apps.slice(0, 4).map((a, i) => <View key={a.icon} style={[styles.heroIcon, i > 0 && styles.heroOverlap]}><IconifyIcon color={INK} name={a.icon} size={24} /></View>)}
              {apps.length > 4 ? <View style={[styles.heroIcon, styles.heroOverlap]}><Text style={styles.heroMore}>+{apps.length - 4}</Text></View> : null}
            </View>
            <Text accessibilityRole="header" style={styles.title}>{template.title}</Text>
            <Text style={styles.description}>{template.description}</Text>
          </View>

          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>How it works</Text>
            <View accessibilityLabel={`Uses ${taskLabel}. Each app step uses 1 task.`} style={styles.taskPill}>
              <IconifyIcon color="#5E5E63" name="lucide:zap" size={12} />
              <Text style={styles.taskText}>{taskLabel}</Text>
            </View>
          </View>
          <View style={styles.flow}><FlowStep node={flow} root /></View>

          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>Apps you’ll connect</Text>
            <Text style={styles.sectionMeta}>{toConnect ? `${toConnect} to connect` : 'All ready'}</Text>
          </View>
          <View style={styles.card}>
            {apps.map((a, i) => {
              const ready = CONNECTED.has(a.icon);
              return <View key={a.icon} style={styles.appRow}>
                {i > 0 ? <View style={styles.appLine} /> : null}
                <View style={styles.appIcon}><IconifyIcon color={INK} name={a.icon} size={20} /></View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={styles.appName}>{a.name}</Text>
                  <Text numberOfLines={1} style={styles.appAccess}>{a.access}</Text>
                </View>
                {ready ? <View style={styles.ready}><IconifyIcon color="#1F8A5B" name="lucide:check" size={13} /><Text style={styles.readyText}>Linked</Text></View>
                  : <Text style={styles.needText}>Connect</Text>}
              </View>;
            })}
          </View>

          <Text style={styles.sectionTitle}>Good to know</Text>
          <View style={styles.chips}>
            <Chip icon="lucide:square-pen" text="Edit every step" />
            <Chip icon="lucide:code-xml" text="No code" />
            <Chip icon="lucide:shield-check" text="Passwords never shared" />
            <Chip icon="lucide:history" text="Every run logged" />
            <Chip icon="lucide:pause" text="Pause anytime" />
          </View>
        </Animated.ScrollView>
      </BlurTargetView>

      <View pointerEvents="box-none" style={[hs.topBar, { height: topPad + 56 }]}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: barFade }]}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs><LinearGradient id="template-bar-fade" x1="0" x2="0" y1="0" y2="1">
              <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.94} /><Stop offset="0.75" stopColor="#FFFFFF" stopOpacity={0.8} /><Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.35} />
            </LinearGradient></Defs>
            <Rect fill="url(#template-bar-fade)" height={1} width={1} />
          </Svg>
        </Animated.View>
        <View pointerEvents="box-none" style={[hs.content, hs.header, { marginTop: topPad }]}>
          <Pressable accessibilityLabel="Back" accessibilityRole="button" hitSlop={8} onPress={back} style={({ pressed }) => [hs.circle, pressed && hs.pressed]}>
            <IconifyIcon color={INK} name="lucide:arrow-left" size={18} />
          </Pressable>
          <Animated.Text numberOfLines={1} pointerEvents="none" style={[hs.barTitle, styles.barTitle, { opacity: barFade, transform: [{ translateY: barTitleY }] }]}>{template.title}</Animated.Text>
          <View style={hs.headerActions}>
            <Pressable accessibilityLabel="Share template" accessibilityRole="button" onPress={() => { void Share.share({ message: `${template.title} — a Taskvyn template` }).catch(() => undefined); }}
              style={({ pressed }) => [hs.circle, pressed && hs.pressed]}>
              <IconifyIcon color={INK} name="lucide:share" size={16} />
            </Pressable>
            <Pressable accessibilityLabel={saved ? 'Remove from saved' : 'Save template'} accessibilityRole="button" accessibilityState={{ selected: saved }}
              onPress={() => toast.success(toggleSaved(template) ? 'Saved to your templates' : 'Removed from saved')} style={({ pressed }) => [hs.circle, pressed && hs.pressed]}>
              <IconifyIcon color={INK} name={saved ? 'ph:bookmark-simple-fill' : 'ph:bookmark-simple'} size={18} />
            </Pressable>
          </View>
        </View>
      </View>

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 12) }]}>
        {/* Same frosted white as the pinned header, fading upward. */}
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <BlurView blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined} blurTarget={Platform.OS === 'android' ? blurTarget : undefined}
            intensity={Platform.OS === 'ios' ? 30 : 24} style={StyleSheet.absoluteFill} tint="light" />
          <Svg height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill} viewBox="0 0 1 1" width="100%">
            <Defs><LinearGradient id="template-foot-fade" x1="0" x2="0" y1="0" y2="1">
              <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.35} /><Stop offset="0.25" stopColor="#FFFFFF" stopOpacity={0.8} /><Stop offset="1" stopColor="#FFFFFF" stopOpacity={0.94} />
            </LinearGradient></Defs>
            <Rect fill="url(#template-foot-fade)" height={1} width={1} />
          </Svg>
        </View>
        <View style={[hs.content, styles.footerRow]}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.footerTitle}>{toConnect ? `Connect ${toConnect} ${toConnect === 1 ? 'app' : 'apps'}` : 'Ready to go'}</Text>
            <Text style={styles.footerSub}>About {setup} min to set up</Text>
          </View>
          <Pressable accessibilityRole="button" onPress={use} style={({ pressed }) => [styles.cta, pressed && hs.pressed]}>
            <Text style={styles.ctaText}>Use template</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const ICON = 40;
const LINE = '#DCDCE0';

/**
 * One app step, then whatever it connects to. A single next step hangs straight below on the same line;
 * several next steps branch off this app with elbow connectors, each path continuing the same way.
 */
function FlowStep({ node, root = false }: { node: FlowNode; root?: boolean }) {
  const info = appFor(node.icon);
  const branches = node.next.length > 1;
  return <View>
    <View style={styles.node}>
      <View style={[styles.nodeIcon, root && styles.nodeIconRoot]}><IconifyIcon color={INK} name={node.icon} size={19} /></View>
      <View style={styles.nodeCopy}>
        <View style={styles.stepHead}>
          {root ? <View style={[styles.kind, styles.kindFirst]}><Text style={[styles.kindText, { color: BLUE }]}>When</Text></View> : null}
          <Text numberOfLines={1} style={styles.stepApp}>{info.name}</Text>
        </View>
        <Text style={styles.nodeText}>{node.text ?? (root ? info.trigger : info.action)}</Text>
        {branches ? <View style={styles.splitNote}>
          <IconifyIcon color={MUTED} name={node.mode === 'condition' ? 'lucide:split' : 'lucide:git-fork'} size={13} />
          <Text style={styles.splitText}>{node.mode === 'condition' ? `Picks 1 of ${node.next.length} paths` : `Sends to ${node.next.length} apps at once`}</Text>
        </View> : null}
      </View>
    </View>

    {node.next.length === 1 ? <>
      <View style={styles.link} />
      <FlowStep node={node.next[0]} />
    </> : null}

    {branches ? <View style={styles.branches}>
      {node.next.map((child, i) => {
        const last = i === node.next.length - 1;
        const label = child.rule ?? (node.mode === 'parallel' ? null : `Path ${i + 1}`);
        const elbow = 14 + (label ? 30 : 0) + ICON / 2;
        return <View key={i} style={styles.branch}>
          <View style={[styles.branchRail, last ? { height: elbow } : { bottom: 0 }]} />
          <View style={[styles.elbow, { top: elbow - 1 }]} />
          <View style={styles.branchBody}>
            {label ? <View style={[styles.rule, node.mode === 'condition' && styles.ruleOn]}>
              <Text numberOfLines={1} style={[styles.ruleText, node.mode === 'condition' && { color: BLUE }]}>{label}</Text>
            </View> : null}
            <FlowStep node={child} />
          </View>
        </View>;
      })}
    </View> : null}
  </View>;
}

function Chip({ icon, text }: { icon: Icon; text: string }) {
  return <View style={styles.chip}><IconifyIcon color="#5E5E63" name={icon} size={14} /><Text style={styles.chipText}>{text}</Text></View>;
}

const t = { color: INK, fontFamily: Fonts.sans } as const;
const styles = StyleSheet.create({
  missing: { justifyContent: 'center', padding: 24 },
  barTitle: { flex: 1, marginHorizontal: 12, textAlign: 'center' },
  hero: { borderColor: 'rgba(17,17,17,0.05)', borderCurve: 'continuous', borderRadius: 28, borderWidth: StyleSheet.hairlineWidth, marginTop: 4, padding: 22 } as object,
  heroIcons: { alignItems: 'center', flexDirection: 'row', marginBottom: 20 },
  heroIcon: { alignItems: 'center', backgroundColor: '#FFFFFF', borderRadius: 24, height: 48, justifyContent: 'center', width: 48, boxShadow: '0 0 0 2px rgba(255,255,255,0.9), 0 1px 3px rgba(17,17,17,0.08)' } as object,
  heroOverlap: { marginLeft: -10 },
  heroMore: { ...t, color: '#3A3A3F', fontSize: 13, fontWeight: '700' },
  title: { ...t, fontSize: 24, fontWeight: '700', letterSpacing: -0.6, lineHeight: 30 },
  description: { ...t, color: '#5E5E63', fontSize: 14.5, lineHeight: 21, marginTop: 6 },


  sectionHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  sectionTitle: { ...t, fontSize: 17, fontWeight: '600', letterSpacing: -0.3, marginBottom: 12, marginTop: 28 },
  taskPill: { alignItems: 'center', alignSelf: 'center', backgroundColor: SURFACE, borderRadius: 12, flexDirection: 'row', gap: 4, height: 24, marginTop: 16, paddingHorizontal: 9 },
  taskText: { ...t, color: '#3A3A3F', fontSize: 12, fontWeight: '600' },
  sectionMeta: { ...t, color: MUTED, fontSize: 13 },

  flow: { paddingLeft: 2 },
  stepHead: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  kind: { backgroundColor: SURFACE, borderRadius: 7, paddingHorizontal: 7, paddingVertical: 2 },
  kindFirst: { backgroundColor: '#EEF3FE' },
  kindText: { ...t, color: '#5E5E63', fontSize: 11, fontWeight: '700', letterSpacing: 0.2, textTransform: 'uppercase' },
  stepApp: { ...t, color: MUTED, flexShrink: 1, fontSize: 13, fontWeight: '500' },

  node: { flexDirection: 'row', gap: 12 },
  nodeIcon: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: ICON / 2, height: ICON, justifyContent: 'center', width: ICON },
  nodeIconRoot: { backgroundColor: '#EEF3FE' },
  nodeCopy: { flex: 1, minHeight: ICON, minWidth: 0, paddingTop: 1 },
  nodeText: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.25, lineHeight: 20, marginTop: 3 },
  splitNote: { alignItems: 'center', flexDirection: 'row', gap: 5, marginTop: 6 },
  splitText: { ...t, color: MUTED, fontSize: 12.5, fontWeight: '500' },
  link: { backgroundColor: LINE, height: 18, marginLeft: ICON / 2 - 1, marginVertical: 4, width: 2 },
  branches: { marginLeft: ICON / 2 - 1 },
  branch: { paddingLeft: 20, paddingTop: 14 },
  branchRail: { backgroundColor: LINE, left: 0, position: 'absolute', top: 0, width: 2 },
  elbow: { backgroundColor: LINE, height: 2, left: 0, position: 'absolute', width: 18 },
  branchBody: { minWidth: 0 },
  rule: { alignSelf: 'flex-start', backgroundColor: SURFACE, borderRadius: 8, height: 22, justifyContent: 'center', marginBottom: 8, maxWidth: '100%', paddingHorizontal: 8 },
  ruleOn: { backgroundColor: '#EEF3FE' },
  ruleText: { ...t, color: '#5E5E63', fontSize: 12, fontWeight: '600' },
  card: { backgroundColor: SURFACE, borderCurve: 'continuous', borderRadius: 22, overflow: 'hidden' } as object,
  appRow: { alignItems: 'center', flexDirection: 'row', gap: 12, minHeight: 64, paddingHorizontal: 14, paddingVertical: 10 },
  appLine: { backgroundColor: '#E6E6E9', height: StyleSheet.hairlineWidth, left: 66, position: 'absolute', right: 0, top: 0 },
  appIcon: { alignItems: 'center', backgroundColor: '#FFFFFF', borderRadius: 20, height: 40, justifyContent: 'center', width: 40 },
  appName: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  appAccess: { ...t, color: MUTED, fontSize: 12.5, marginTop: 2 },
  ready: { alignItems: 'center', backgroundColor: 'rgba(31,138,91,0.1)', borderRadius: 12, flexDirection: 'row', gap: 4, height: 26, paddingHorizontal: 9 },
  readyText: { color: '#1F8A5B', fontFamily: Fonts.sans, fontSize: 12.5, fontWeight: '600' },
  needText: { color: BLUE, fontFamily: Fonts.sans, fontSize: 13, fontWeight: '600', paddingHorizontal: 4 },

  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { alignItems: 'center', backgroundColor: SURFACE, borderRadius: 16, flexDirection: 'row', gap: 6, height: 32, paddingHorizontal: 12 },
  chipText: { ...t, color: '#3A3A3F', fontSize: 13, fontWeight: '500' },

  footer: { bottom: 0, left: 0, paddingTop: 12, position: 'absolute', right: 0 },
  footerRow: { alignItems: 'center', flexDirection: 'row', gap: 14 },
  footerTitle: { ...t, fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  footerSub: { ...t, color: MUTED, fontSize: 12.5, marginTop: 2 },
  cta: { alignItems: 'center', backgroundColor: BLUE, borderRadius: 26, height: 52, justifyContent: 'center', paddingHorizontal: 26 },
  ctaText: { color: '#FFFFFF', fontFamily: Fonts.sans, fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
});
