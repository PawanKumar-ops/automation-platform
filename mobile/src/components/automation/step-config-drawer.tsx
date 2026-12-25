import { Children, createContext, isValidElement, ReactElement, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Animated, BackHandler, Easing, PanResponder, NativeScrollEvent, NativeSyntheticEvent, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';

import {
  ConnectedAccount, connectionsApi, FieldDefinition, IntegrationApp, integrationsApi, OperationDefinition,
  SheetColumn, SheetDrive, SheetSpreadsheet, SheetWorksheet,
} from '@/auth/auth-api';
import { Image } from 'expo-image';
import { IconifyIcon } from '@/components/iconify-icon';
import Svg, { Circle } from 'react-native-svg';
import type { StepIssue } from '@/components/automation/step-status';
import { cached, invalidateCached, peekCached } from '@/auth/request-cache';
import { useAuth } from '@/auth/auth-context';
import * as SecureStore from 'expo-secure-store';

/** Remembers the account last chosen per provider, so new steps start with it selected. */
const lastAccountKey = (provider: string) => `taskvyn.last-account.${provider.replace(/[^a-zA-Z0-9._-]/g, '')}`;
async function readLastAccount(provider: string): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return typeof localStorage === 'undefined' ? null : localStorage.getItem(lastAccountKey(provider));
    return await SecureStore.getItemAsync(lastAccountKey(provider));
  } catch { return null; }
}
function rememberLastAccount(provider: string, connectionId: string) {
  try {
    if (Platform.OS === 'web') { if (typeof localStorage !== 'undefined') localStorage.setItem(lastAccountKey(provider), connectionId); return; }
    void SecureStore.setItemAsync(lastAccountKey(provider), connectionId).catch(() => undefined);
  } catch { /* Remembering is best-effort. */ }
}

/** Configuration of one canvas node. Saved into the workflow on publish. */
export type StepDraft = {
  operation?: string;
  connectionId?: string;
  input: Record<string, unknown>;
  /** Example output used to offer field mapping in later steps. */
  sample?: Record<string, unknown>;
};

/** Data offered for mapping into an action field. */
export type MappingSource = { label: string; prefix: string; sample: Record<string, unknown> };

type Props = {
  app: { id: string; label: string; icon: `${string}:${string}`; bg: string };
  role: 'trigger' | 'action';
  stepNumber: number;
  value: StepDraft;
  /** Current problem with this step, shown at the top of the drawer. */
  issue?: StepIssue;
  sources: MappingSource[];
  anim: Animated.Value;
  onChange: (draft: StepDraft, operationName?: string) => void;
  onClose: () => void;
  onChangeApp: () => void;
};

type Screen = 'home' | 'event' | 'account' | 'configure' | 'data' | 'test';
type StepItem = { key: Exclude<Screen, 'home' | 'test'>; label: string; value: string; done: boolean; locked?: string };

const ACCENT = '#111111';
const GREEN = '#22B573';

export function StepConfigDrawer({ app, role, stepNumber, value, issue, sources, anim, onChange, onClose, onChangeApp }: Props) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [screen, setScreen] = useState<Screen>('home');
  const [catalog, setCatalog] = useState<IntegrationApp | null | undefined>(undefined);
  const [catalogError, setCatalogError] = useState('');
  const slide = useRef(new Animated.Value(1)).current;
  const drag = useRef(new Animated.Value(0)).current;
  const dragPan = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx),
    onPanResponderMove: (_, g) => drag.setValue(Math.max(0, g.dy)),
    onPanResponderRelease: (_, g) => {
      if (g.dy > 120 || g.vy > 0.9) {
        Animated.timing(drag, { toValue: height, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== 'web' }).start(() => onClose());
      } else {
        Animated.spring(drag, { toValue: 0, damping: 22, stiffness: 260, useNativeDriver: Platform.OS !== 'web' }).start();
      }
    },
    onPanResponderTerminate: () => Animated.spring(drag, { toValue: 0, damping: 22, stiffness: 260, useNativeDriver: Platform.OS !== 'web' }).start(),
  }), [drag, height, onClose]);
  const [menu, setMenu] = useState<'account' | null>(null);
  const [fieldMenu, setFieldMenu] = useState<string | null>(null);
  const [picker, setPickerState] = useState<PickerEntry | null>(null);
  const pickerSlide = useRef(new Animated.Value(1)).current;
  const setPicker = useCallback((entry: PickerEntry | null, id: string) => {
    setPickerState((current) => (entry ? entry : current?.id === id ? null : current));
  }, []);
  const pickerOpen = Boolean(picker);
  useEffect(() => {
    pickerSlide.setValue(0);
    Animated.timing(pickerSlide, { toValue: 1, duration: 240, easing: Easing.bezier(0.22, 1, 0.36, 1), useNativeDriver: Platform.OS !== 'web' }).start();
  }, [pickerOpen, pickerSlide]);
  const direction = useRef(1);

  useEffect(() => {
    let alive = true;
    integrationsApi.catalog()
      .then((apps) => { if (alive) setCatalog(apps.find((item) => item.key === app.id) ?? null); })
      .catch((error: unknown) => { if (alive) setCatalogError(error instanceof Error ? error.message : 'Could not load apps.'); });
    return () => { alive = false; };
  }, [app.id]);

  const operations: OperationDefinition[] = catalog ? (role === 'trigger' ? catalog.triggers : catalog.actions) : [];
  const operation = operations.find((item) => item.key === value.operation);
  const visibleFields = operation?.inputFields.filter((field) => !field.hidden) ?? [];
  const missingRequired = operation?.inputFields.some((field) => field.required && isBlank(value.input[field.key])) ?? true;
  const needsAccount = catalog?.auth.type === 'oauth2';
  const isSheetsAppend = catalog?.key === 'google_sheets' && operation?.key === 'append_row';
  const accountDone = !needsAccount || Boolean(value.connectionId);
  const ready = Boolean(operation) && accountDone && !missingRequired;

  const update = (patch: Partial<StepDraft>) => onChange({ ...value, ...patch }, (patch.operation ? operations.find((item) => item.key === patch.operation) : operation)?.name);

  // Summaries shown on the overview rows.
  const account = catalog && value.connectionId ? peekCached<ConnectedAccount[]>(`accounts:${catalog.key}`)?.find((a) => a.id === value.connectionId) : undefined;
  const sheetValues = value.input.values && typeof value.input.values === 'object' && !Array.isArray(value.input.values) ? value.input.values as Record<string, unknown> : {};
  const filledColumns = Object.values(sheetValues).filter((v) => !isBlank(v)).length;
  const sheetName = typeof value.input.sheetName === 'string' ? value.input.sheetName : '';
  const spreadsheetName = typeof value.input.spreadsheetName === 'string' ? value.input.spreadsheetName : '';
  const requiredFields = visibleFields.filter((field) => field.required);
  const filledRequired = requiredFields.filter((field) => !isBlank(value.input[field.key])).length;

  const steps: StepItem[] = [
    { key: 'event', label: role === 'trigger' ? 'Trigger' : 'Action', value: operation?.name ?? 'Choose', done: Boolean(operation) },
  ];
  if (needsAccount) steps.push({ key: 'account', label: 'Account', value: account?.accountEmail ?? (value.connectionId ? 'Connected' : 'Connect'), done: accountDone });
  if (isSheetsAppend) {
    steps.push({ key: 'configure', label: 'Spreadsheet', value: spreadsheetName ? (sheetName ? `${spreadsheetName} · ${sheetName}` : spreadsheetName) : 'Choose', done: Boolean(value.input.spreadsheetId && sheetName), locked: !operation ? 'Choose an action first' : !accountDone ? 'Connect an account first' : undefined });
    steps.push({ key: 'data', label: 'Row data', value: filledColumns ? `${filledColumns} column${filledColumns === 1 ? '' : 's'} filled` : 'Add data', done: filledColumns > 0, locked: !sheetName ? 'Choose a worksheet first' : undefined });
  } else {
    steps.push({
      key: 'configure', label: 'Configuration',
      value: !operation ? 'Choose' : !visibleFields.length ? 'Nothing to set' : requiredFields.length ? `${filledRequired} of ${requiredFields.length} required` : 'Optional',
      done: Boolean(operation) && !missingRequired,
      locked: !operation ? `Choose ${role === 'trigger' ? 'a trigger' : 'an action'} first` : !accountDone ? 'Connect an account first' : undefined,
    });
  }
  const doneCount = steps.filter((step) => step.done).length;
  const allDone = doneCount === steps.length;
  const current = steps.find((step) => step.key === screen);
  const nextAfter = (key?: Screen) => {
    const from = key ? steps.findIndex((step) => step.key === key) : -1;
    return steps.slice(from + 1).find((step) => !step.done && !step.locked) ?? steps.find((step) => !step.done && !step.locked);
  };

  const go = (next: Screen) => {
    const order: Screen[] = ['home', 'event', 'account', 'configure', 'data', 'test'];
    direction.current = order.indexOf(next) >= order.indexOf(screen) ? 1 : -1;
    setMenu(null);
    setFieldMenu(null);
    slide.setValue(0);
    setScreen(next);
    Animated.spring(slide, { toValue: 1, damping: 24, stiffness: 260, mass: 0.8, useNativeDriver: Platform.OS !== 'web' }).start();
  };

  // Phone back: close a picker, then return to the overview, then close the drawer.
  const backRef = useRef(() => true);
  backRef.current = () => {
    if (picker) picker.onClose();
    else if (menu) setMenu(null);
    else if (fieldMenu) setFieldMenu(null);
    else if (screen !== 'home') go('home');
    else onClose();
    return true;
  };
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => backRef.current());
    return () => sub.remove();
  }, []);

  const translateY = anim.interpolate({ inputRange: [0, 1], outputRange: [height, 0] });
  const scrimOpacity = anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.42] });
  const pageStyle = {
    flex: 1,
    opacity: slide,
    transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [24 * direction.current, 0] }) }],
  };
  const roleWord = role === 'trigger' ? 'Trigger' : 'Action';
  const screenTitle = screen === 'test' ? 'Test' : current?.label ?? '';

  const statusColor = issue ? (issue.level === 'error' ? '#D93D42' : '#B87700') : allDone ? GREEN : '#8A8A8F';

  const content = !catalog ? null : screen === 'home' ? <ScrollView contentContainerStyle={styles.vContent} showsVerticalScrollIndicator={false}>
    {issue ? <View accessibilityRole="alert" style={styles.vNotice}>
      <IconifyIcon color={statusColor} name="lucide:circle-alert" size={15} />
      <Text style={styles.vNoticeText}>{issue.detail}</Text>
    </View> : null}
    {[{ title: 'Setup', items: steps.filter((step) => step.key === 'event' || step.key === 'account') }, { title: isSheetsAppend ? 'Spreadsheet' : 'Details', items: steps.filter((step) => step.key === 'configure' || step.key === 'data') }].map((group) => <View key={group.title}>
      <Text style={styles.vSection}>{group.title}</Text>
      <View style={styles.vGroup}>
        {group.items.map((step, i) => <Pressable key={step.key} accessibilityHint={step.locked} accessibilityLabel={`${step.label}: ${step.value}${step.done ? ', done' : ''}`} accessibilityRole="button"
          disabled={Boolean(step.locked)} onPress={() => go(step.key)} style={({ pressed }) => [styles.vRow, i > 0 && styles.vRowDivider, step.locked && styles.vLocked, pressed && styles.vPressed]}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.vLabel}>{step.label}</Text>
            <Text numberOfLines={1} style={[styles.vValue, !step.done && styles.vValueMuted]}>{step.locked && !step.done ? step.locked : step.value}</Text>
          </View>
          {step.done ? <IconifyIcon color={GREEN} name="lucide:check" size={16} /> : null}
          <IconifyIcon color="#C4C4C8" name="lucide:chevron-right" size={16} />
        </Pressable>)}
      </View>
    </View>)}
  </ScrollView>
  : screen === 'event' ? <ScrollView contentContainerStyle={styles.vContent} showsVerticalScrollIndicator={false}>
    <Text style={styles.vIntro}>{role === 'trigger' ? 'Choose the event that starts this workflow.' : `Choose what ${app.label} should do.`}</Text>
    <View style={styles.vList}>
      {operations.map((item, i) => {
        const on = item.key === value.operation;
        return <Pressable key={item.key} accessibilityRole="radio" accessibilityState={{ checked: on }}
          onPress={() => { if (!on) update({ operation: item.key, input: defaults(item.inputFields), sample: item.sample }); }}
          style={({ pressed }) => [styles.vListRow, i > 0 && styles.vRowDivider, pressed && styles.vPressed]}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.vListTitle}>{item.name}</Text>
            {item.description ? <Text numberOfLines={2} style={styles.vListHint}>{item.description}</Text> : null}
          </View>
          {on ? <IconifyIcon color={GREEN} name="lucide:check" size={16} /> : null}
        </Pressable>;
      })}
    </View>
  </ScrollView>
  : screen === 'account' && catalog.auth.type === 'oauth2' ? <ScrollView contentContainerStyle={styles.vContent} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
    <Text style={styles.vIntro}>Choose the Google account this step uses.</Text>
    <AccountPicker appKey={catalog.key} appName={catalog.name} open={menu === 'account'} provider={catalog.auth.provider}
      value={value.connectionId} onToggle={() => setMenu((m) => (m ? null : 'account'))}
      onChange={(connectionId) => {
        if (catalog.key === 'google_sheets' && value.connectionId && connectionId && value.connectionId !== connectionId) {
          update({ connectionId, input: { driveId: 'my_drive', useSpreadsheetTimezone: true, values: {} } });
        } else {
          update({ connectionId });
        }
        setMenu(null);
      }} />
  </ScrollView>
  : (screen === 'configure' || screen === 'data') && operation ? <ScrollView contentContainerStyle={styles.vContent} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
    {isSheetsAppend ? <GoogleSheetsAppendRowConfig
      connectionId={value.connectionId}
      input={value.input}
      onPatchInput={(patch) => update({ input: { ...value.input, ...patch } })}
      onToggleMenu={(key) => setFieldMenu(key)}
      openMenu={fieldMenu}
      section={screen === 'data' ? 'data' : 'destination'}
      sources={sources}
    /> : !visibleFields.length ? <View style={styles.empty}>
      <View style={styles.emptyIcon}><IconifyIcon color={GREEN} name="lucide:check" size={20} /></View>
      <Text style={styles.emptyTitle}>Nothing to configure</Text>
      <Text style={styles.emptyText}>This {roleWord.toLowerCase()} works as is.</Text>
    </View> : <View style={styles.fGroup}><View style={styles.fGroup}>{visibleFields.map((field) => <FieldInput key={field.key} appKey={catalog.key} field={field} connectionId={value.connectionId} input={value.input}
      sources={role === 'action' ? sources : []} value={value.input[field.key]} onChange={(next) => update({ input: { ...value.input, [field.key]: next } })}
      open={fieldMenu === field.key} onToggle={() => setFieldMenu((cur) => (cur === field.key ? null : field.key))} />)}</View></View>}
  </ScrollView>
  : screen === 'test' ? <TestPanel app={catalog} onScroll={() => undefined} role={role} draft={value} ready={ready} onSample={(sample) => update({ sample })} />
  : null;

  // Footer: overview offers Test + the next unfinished step; a finished detail screen offers the next step directly.
  const next = screen === 'home' ? nextAfter() : nextAfter(screen);
  const currentDone = current?.done ?? true;
  let secondary: { label: string; onPress: () => void } | null = null;
  let primary: { label: string; onPress: () => void; disabled?: boolean };
  if (screen === 'home') {
    secondary = { label: 'Test', onPress: () => go('test') };
    primary = next ? { label: `Next: ${next.label}`, onPress: () => go(next.key) } : { label: 'Done', onPress: onClose };
  } else if (screen === 'test') {
    secondary = { label: 'Overview', onPress: () => go('home') };
    primary = { label: 'Done', onPress: onClose };
  } else {
    secondary = { label: 'Overview', onPress: () => go('home') };
    primary = !currentDone
      ? { label: current?.key === 'event' ? `Choose ${role === 'trigger' ? 'a trigger' : 'an action'}` : current?.key === 'account' ? 'Choose an account' : current?.key === 'data' ? 'Fill in a column' : 'Fill in the required fields', onPress: () => undefined, disabled: true }
      : next ? { label: `Next: ${next.label}`, onPress: () => go(next.key) }
      : { label: 'Test step', onPress: () => go('test') };
  }

  return <PickerContext.Provider value={setPicker}><View style={styles.layer}>
    <Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}><Pressable accessibilityLabel="Close configuration" onPress={onClose} style={{ flex: 1 }} /></Animated.View>
    <Animated.View style={[styles.drawerFrame, { bottom: Math.max(insets.bottom, 8), transform: [{ translateY }, { translateY: drag }] }]}>
    <View style={styles.drawer}>
      <View {...dragPan.panHandlers} style={styles.vGrabZone}><View style={styles.vGrabber} /></View>
      {picker ? <Animated.View style={{ flex: 1, opacity: pickerSlide }}>
        <PickerPage entry={picker} key={picker.id} />
      </Animated.View> : null}
      <View style={[{ flex: 1 }, picker && { display: 'none' }]}>
        <View {...dragPan.panHandlers} style={styles.vHeader}>
          {screen === 'home' ? <Pressable accessibilityHint="Choose a different app" accessibilityLabel={`${app.label}, change app`} accessibilityRole="button" onPress={onChangeApp}
            style={({ pressed }) => [styles.vAppIcon, { backgroundColor: app.bg }, pressed && styles.vPressed]}>
            <IconifyIcon name={app.icon} size={20} />
          </Pressable> : <Pressable accessibilityLabel="Back" accessibilityRole="button" hitSlop={6} onPress={() => go('home')} style={({ pressed }) => [styles.vCircle, pressed && styles.vPressed]}>
            <IconifyIcon color="#111111" name="lucide:chevron-left" size={18} />
          </Pressable>}
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.vTitle, { flex: 1 }]}>{screen === 'home' ? app.label : screenTitle}</Text>
          <ProgressRing done={doneCount} total={steps.length} />
        </View>

        {catalog === undefined && !catalogError ? <View style={styles.center}><ActivityIndicator color="#141518" /></View> : null}
        {catalogError ? <View style={styles.center}><Text style={[styles.error, { textAlign: 'center' }]}>{catalogError}</Text></View> : null}
        {catalog === null ? <View style={styles.center}>
          <Text style={styles.emptyTitle}>{app.label} isn’t supported yet</Text>
          <Text style={[styles.hint, { textAlign: 'center' }]}>Gmail, Google Sheets, Google Calendar, Google Drive and Google Forms are available today.</Text>
        </View> : null}

        {catalog ? <Animated.View style={pageStyle}>
          {content}
        </Animated.View> : null}

        <View style={styles.vFooter}>
          {catalog === null ? <Pressable accessibilityRole="button" onPress={onChangeApp} style={({ pressed }) => [styles.vBtn, styles.vBtnPrimary, pressed && styles.vPressed]}>
            <Text style={styles.vBtnPrimaryText}>Choose another app</Text>
          </Pressable> : catalog ? <>
            {secondary ? <Pressable accessibilityRole="button" onPress={secondary.onPress} style={({ pressed }) => [styles.vBtn, styles.vBtnSecondary, pressed && styles.vPressed]}>
              <Text style={styles.vBtnSecondaryText}>{secondary.label}</Text>
            </Pressable> : null}
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: primary.disabled }} disabled={primary.disabled} onPress={primary.onPress}
              style={({ pressed }) => [styles.vBtn, styles.vBtnPrimary, primary.disabled && styles.vBtnDisabled, pressed && !primary.disabled && styles.vPressed]}>
              <Text numberOfLines={1} style={[styles.vBtnPrimaryText, primary.disabled && styles.vBtnDisabledText]}>{primary.label}</Text>
            </Pressable>
          </> : null}
        </View>
      </View>
    </View>
    </Animated.View>
  </View></PickerContext.Provider>;
}

const SEARCH_THRESHOLD = 8;

/** Circular step progress, e.g. "3/4", shown in the drawer header. */
function ProgressRing({ done, total }: { done: number; total: number }) {
  const size = 42, stroke = 3.5, r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const ratio = total ? done / total : 0;
  return <View accessibilityLabel={`${done} of ${total} steps done`} style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
    <Svg height={size} style={StyleSheet.absoluteFill} width={size}>
      <Circle cx={size / 2} cy={size / 2} fill="none" r={r} stroke="#ECECEE" strokeWidth={stroke} />
      {ratio > 0 ? <Circle cx={size / 2} cy={size / 2} fill="none" origin={`${size / 2}, ${size / 2}`} r={r} rotation={-90}
        stroke={GREEN} strokeDasharray={`${c * ratio} ${c}`} strokeLinecap="round" strokeWidth={stroke} /> : null}
    </Svg>
    <Text style={styles.vRingText}>{done}/{total}</Text>
  </View>;
}

type PickerEntry = {
  id: string;
  title: string;
  badge?: string;
  rows: ReactElement<{ label?: string; hint?: string }>[];
  onClose: () => void;
  searchable?: boolean;
  searchQuery?: string;
  onSearchChange?: (text: string) => void;
  searchPlaceholder?: string;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  emptyText?: string;
  footer?: ReactNode;
};
/** Lets a select field show its choices as a page of the drawer itself. */
const PickerContext = createContext<(entry: PickerEntry | null, id: string) => void>(() => undefined);
let pickerIds = 0;

/** Select field; its choices open as a full page inside the drawer. */
function Dropdown({
  title, subtitle, placeholder, leading, open, onToggle, disabled, children, sheetTitle, label, last,
  badge, searchable, searchQuery, onSearchChange, searchPlaceholder, loading, error, onRetry, emptyText, footer, stateKey,
}: {
  title?: string; subtitle?: string; placeholder: string; leading?: ReactNode; open: boolean;
  onToggle: () => void; disabled?: boolean; children: ReactNode; sheetTitle?: string;
  badge?: string; searchable?: boolean; searchQuery?: string; onSearchChange?: (text: string) => void;
  searchPlaceholder?: string; loading?: boolean; error?: string; onRetry?: () => void;
  emptyText?: string; footer?: ReactNode; stateKey?: string;
  /** Renders as a list row: label on the left, current value on the right. */
  label?: string; last?: boolean;
}) {
  const setPicker = useContext(PickerContext);
  const id = useRef(`picker-${(pickerIds += 1)}`).current;
  const rows = Children.toArray(children).filter(isValidElement) as PickerEntry['rows'];
  const latest = useRef({
    rows, onToggle, badge, searchable, searchQuery, onSearchChange, searchPlaceholder, loading, error, onRetry, emptyText, footer,
  });
  useEffect(() => {
    latest.current = {
      rows, onToggle, badge, searchable, searchQuery, onSearchChange, searchPlaceholder, loading, error, onRetry, emptyText, footer,
    };
  });
  // Changes only when what the list shows changes, so updates never loop.
  const rowSignature = rows.map((row) => `${String(row.key)}:${row.props.label ?? ''}:${row.props.hint ?? ''}:${String((row.props as { selected?: boolean }).selected)}:${String((row.props as { disabled?: boolean }).disabled)}`).join('|');
  const signature = `${rowSignature}|${String(loading)}|${error ?? ''}|${searchQuery ?? ''}|${stateKey ?? ''}`;

  useEffect(() => {
    if (open) {
      const snap = latest.current;
      setPicker({
        id,
        title: sheetTitle ?? placeholder,
        badge: snap.badge,
        rows: snap.rows,
        onClose: () => latest.current.onToggle(),
        searchable: snap.searchable,
        searchQuery: snap.searchQuery,
        onSearchChange: snap.onSearchChange,
        searchPlaceholder: snap.searchPlaceholder,
        loading: snap.loading,
        error: snap.error,
        onRetry: snap.onRetry,
        emptyText: snap.emptyText,
        footer: snap.footer,
      }, id);
    } else {
      setPicker(null, id);
    }
  }, [open, signature, sheetTitle, placeholder, id, setPicker]);
  useEffect(() => () => setPicker(null, id), [id, setPicker]);

  if (label) return <Pressable accessibilityLabel={`${label}: ${title ?? placeholder}`} accessibilityRole="button" accessibilityState={{ expanded: open, disabled }} disabled={disabled} onPress={onToggle}
    style={({ pressed }) => [styles.vRow, !last && styles.vRowBottom, disabled && styles.vLocked, pressed && styles.vPressed]}>
    {leading}
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={styles.vLabel}>{label}</Text>
      <Text numberOfLines={1} style={[styles.vValue, !title && styles.vValueMuted]}>{title ?? placeholder}</Text>
      {title && subtitle ? <Text numberOfLines={1} style={styles.formSub}>{subtitle}</Text> : null}
    </View>
    {title ? <IconifyIcon color={GREEN} name="lucide:check" size={16} /> : null}
    <IconifyIcon color="#C4C4C8" name="lucide:chevron-right" size={16} />
  </Pressable>;
  return <Pressable accessibilityRole="button" accessibilityState={{ expanded: open, disabled }} disabled={disabled} onPress={onToggle}
    style={({ pressed }) => [styles.select, disabled && styles.selectDisabled, pressed && styles.pressed]}>
    {leading}
    <View style={{ flex: 1 }}>
      <Text numberOfLines={1} style={[styles.selectTitle, !title && styles.selectPlaceholder]}>{title ?? placeholder}</Text>
      {title && subtitle ? <Text numberOfLines={1} style={styles.selectSub}>{subtitle}</Text> : null}
    </View>
    <IconifyIcon color="#8A8B87" name="lucide:chevron-right" size={17} />
  </Pressable>;
}

/** The choices page that replaces the drawer content while a field is being picked. */
function PickerPage({ entry }: { entry: PickerEntry }) {
  const [localQuery, setLocalQuery] = useState('');
  const controlled = entry.onSearchChange !== undefined;
  const query = controlled ? (entry.searchQuery ?? '') : localQuery;
  const setQuery = controlled ? entry.onSearchChange! : setLocalQuery;
  const searchable = entry.searchable ?? entry.rows.length > SEARCH_THRESHOLD;
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? entry.rows.filter((row) => `${row.props.label ?? ''} ${row.props.hint ?? ''}`.toLowerCase().includes(needle))
    : entry.rows;
  return <View style={{ flex: 1 }}>
    <View style={styles.pickerHead}>
      <Pressable accessibilityLabel="Back" hitSlop={8} onPress={entry.onClose} style={({ pressed }) => [styles.roundBtn, pressed && styles.pressed]}>
        <IconifyIcon color="#141518" name="lucide:chevron-left" size={20} />
      </Pressable>
      <View style={styles.pickerTitleWrap}>
        <Text numberOfLines={1} style={styles.pickerTitle}>{entry.title}</Text>
        {entry.badge ? <View style={styles.pickerBadge}><Text style={styles.pickerBadgeText}>{entry.badge}</Text></View> : null}
      </View>
      <View style={styles.roundSpacer} />
    </View>
    {searchable ? <View style={styles.search}>
      <IconifyIcon color="#9A9B97" name="lucide:search" size={16} />
      <TextInput autoCapitalize="none" autoCorrect={false} onChangeText={setQuery} placeholder={entry.searchPlaceholder ?? 'Search'}
        placeholderTextColor="#A3A5A0" style={styles.searchInput} value={query} />
      {query ? <Pressable accessibilityLabel="Clear search" hitSlop={8} onPress={() => setQuery('')}>
        <IconifyIcon color="#9A9B97" name="lucide:circle-x" size={16} />
      </Pressable> : null}
    </View> : null}
    {entry.error ? <View style={styles.pickerErrorBox}>
      <Text style={[styles.error, { flex: 1 }]}>{entry.error}</Text>
      {entry.onRetry ? <Pressable accessibilityRole="button" hitSlop={8} onPress={entry.onRetry}>
        <Text style={styles.retry}>Retry</Text>
      </Pressable> : null}
    </View> : null}
    <ScrollView contentContainerStyle={styles.pickerList} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
      {entry.loading && !entry.rows.length ? <View style={styles.pickerLoading}>
        <ActivityIndicator color="#141518" size="small" />
        <Text style={styles.pickerLoadingText}>Loading…</Text>
      </View> : shown.length ? shown : <Text style={styles.pickerEmpty}>{needle ? `No results for “${query.trim()}”` : (entry.emptyText ?? 'Nothing here yet.')}</Text>}
    </ScrollView>
    {entry.footer ? <View style={styles.pickerFooter}>{entry.footer}</View> : null}
  </View>;
}

/** Sign-in-with-Google style button; account connections always go through Google OAuth. */
function GoogleConnectButton({ label, busy, onPress }: { label: string; busy: boolean; onPress: () => void }) {
  return <Pressable accessibilityLabel={`${label} with Google`} accessibilityRole="button" accessibilityState={{ disabled: busy, busy }} disabled={busy} onPress={onPress}
    style={({ pressed }) => [styles.googleBtn, pressed && styles.pressed, busy && styles.accountDisabled]}>
    {busy ? <ActivityIndicator color="#25262B" size="small" /> : <IconifyIcon name="logos:google-icon" size={18} />}
    <Text style={styles.googleBtnText}>{label}</Text>
  </Pressable>;
}

function MenuRow({ label, hint, selected, onPress, leading, disabled, warning }: {
  label: string; hint?: string; selected?: boolean; onPress: () => void; leading?: ReactNode; disabled?: boolean; warning?: string;
}) {
  return <Pressable accessibilityRole="menuitem" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [styles.menuRow, selected && styles.menuRowOn, pressed && styles.menuRowPressed, disabled && styles.accountDisabled]}>
    {leading}
    <View style={{ flex: 1 }}>
      <Text numberOfLines={1} style={[styles.menuLabel, selected && styles.menuLabelOn]}>{label}</Text>
      {hint ? <Text numberOfLines={1} style={styles.menuHint}>{hint}</Text> : null}
      {warning ? <Text style={styles.warning}>{warning}</Text> : null}
    </View>
    {selected ? <IconifyIcon color="#141518" name="lucide:check" size={17} /> : null}
  </Pressable>;
}

function Avatar({ text, uri, size }: { text: string; uri?: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const sized = size ? { width: size, height: size, borderRadius: size / 2 } : null;
  if (uri && !failed) return <Image accessibilityIgnoresInvertColors contentFit="cover" onError={() => setFailed(true)} source={{ uri }} style={[styles.avatar, sized]} transition={120} />;
  return <View style={[styles.avatar, sized]}><Text style={[styles.avatarText, size ? { fontSize: size * 0.42 } : null]}>{text.slice(0, 1).toUpperCase()}</Text></View>;
}

function Check({ selected }: { selected: boolean }) {
  return <View style={[styles.check, selected && styles.checkOn]}>{selected ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={12} /> : null}</View>;
}


/** Lists every account of the provider; users may connect as many accounts as they like. */
function AccountPicker({ appKey, appName, provider, value, onChange, open, onToggle }: {
  appKey: string; appName: string; provider: string; value?: string; onChange: (id: string | undefined) => void; open: boolean; onToggle: () => void;
}) {
  const { user } = useAuth();
  const cacheKey = `accounts:${appKey}`;
  const initial = peekCached<ConnectedAccount[]>(cacheKey);
  const [accounts, setAccounts] = useState<ConnectedAccount[]>(initial ?? []);
  const [loading, setLoading] = useState(!initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [isError, setIsError] = useState(false);

  const load = useCallback(() => cached(cacheKey, () => connectionsApi.list({ app: appKey }), { force: true }).then((result) => {
    setAccounts(result);
    return result;
  }).catch((error: unknown) => {
    setIsError(true);
    setMessage(error instanceof Error ? error.message : 'Could not load accounts.');
    return null;
  }).finally(() => setLoading(false)), [appKey, cacheKey]);

  useEffect(() => {
    let alive = true;
    // Served from cache when fresh; one shared request otherwise.
    cached(cacheKey, () => connectionsApi.list({ app: appKey }))
      .then((result) => { if (alive) setAccounts(result); })
      .catch((error: unknown) => {
        if (!alive) return;
        setIsError(true);
        setMessage(error instanceof Error ? error.message : 'Could not load accounts.');
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [appKey, cacheKey]);

  const choose = useCallback((id: string) => {
    rememberLastAccount(provider, id);
    onChange(id);
  }, [onChange, provider]);

  // Start with an account already chosen: the last one used, else the signed-in
  // user's own email, else the only/first usable account. "Choose an account" stays
  // as the fallback when nothing usable exists.
  const autoPicked = useRef(false);
  const latestChange = useRef(onChange);
  latestChange.current = onChange;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => {
    if (value || autoPicked.current || loading) return;
    const usable = accounts.filter((a) => a.authorizedApps.includes(appKey) && a.status !== 'REVOKED' && a.status !== 'ERROR');
    if (!usable.length) return;
    autoPicked.current = true;
    const email = user?.email?.toLowerCase();
    void readLastAccount(provider).then((lastId) => {
      if (!mountedRef.current) return;
      const pick = usable.find((a) => a.id === lastId) ?? usable.find((a) => a.accountEmail.toLowerCase() === email) ?? usable[0];
      latestChange.current(pick.id);
    });
  }, [accounts, appKey, loading, provider, user?.email, value]);

  const connect = async (reauthConnectionId?: string) => {
    if (busy) return;
    setBusy(true); setMessage(''); setIsError(false);
    try {
      const flow = await connectionsApi.beginConnect(provider, [appKey], reauthConnectionId);
      const result = await WebBrowser.openAuthSessionAsync(flow.authorizationUrl, flow.callbackUrl);
      if (result.type !== 'success' || !result.url) { setMessage('Authorization was cancelled.'); return; }
      const params = Linking.parse(result.url).queryParams ?? {};
      const status = typeof params.status === 'string' ? params.status : '';
      if (status === 'cancelled') { setMessage('Authorization was cancelled.'); return; }
      if (status === 'missing_permissions') throw new Error(`Please allow every permission ${appName} needs, then try again.`);
      if (status !== 'connected') throw new Error('The account could not be connected. Please try again.');
      // A new or reauthorized account changes every app's list and cached lookups for this provider.
      invalidateCached('accounts:');
      invalidateCached(`options:${appKey}:`);
      invalidateCached('sheets:');
      await load();
      if (typeof params.connectionId === 'string') choose(params.connectionId);
      setMessage('Account connected.');
    } catch (error) {
      setIsError(true);
      setMessage(error instanceof Error ? error.message : 'The account could not be connected.');
    } finally {
      setBusy(false);
    }
  };

  if (Platform.OS === 'web') return <Text style={styles.note}>Connect accounts from the Taskvyn Android or iOS app.</Text>;

  const selected = accounts.find((account) => account.id === value);
  const selectedNeedsReauth = Boolean(
    selected && (!selected.authorizedApps.includes(appKey) || selected.status === 'REVOKED' || selected.status === 'ERROR'),
  );
  return <View>
    {loading && !accounts.length ? <View style={styles.vLoading}><ActivityIndicator color="#111111" size="small" /><Text style={styles.vLoadingText}>Loading accounts…</Text></View>
    : accounts.length ? <View style={styles.vList}>
      {accounts.map((account, i) => {
        const authorized = account.authorizedApps.includes(appKey);
        const revoked = account.status === 'REVOKED' || account.status === 'ERROR';
        const needsReconnect = !authorized || revoked;
        const on = value === account.id;
        return <Pressable key={account.id} accessibilityRole="radio" accessibilityState={{ checked: on, disabled: busy }} disabled={busy}
          onPress={() => { if (needsReconnect) void connect(account.id); else choose(account.id); }}
          style={({ pressed }) => [styles.vListRow, i > 0 && styles.vRowDivider, pressed && styles.vPressed]}>
          <Avatar size={36} text={account.displayName || account.accountEmail} uri={account.avatarUrl} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={styles.vListTitle}>{account.displayName || account.accountEmail}</Text>
            <Text numberOfLines={1} style={[styles.vListHint, needsReconnect && { color: '#B87700' }]}>
              {!authorized ? `Tap to grant ${appName} access` : revoked ? 'Access revoked · tap to reconnect' : account.displayName ? account.accountEmail : 'Connected'}
            </Text>
          </View>
          {on ? <IconifyIcon color={GREEN} name="lucide:check" size={16} /> : null}
        </Pressable>;
      })}
    </View> : <View style={styles.vEmptyAccount}>
      <Text style={styles.vListTitle}>No account connected</Text>
      <Text style={[styles.vListHint, { textAlign: 'center' }]}>Sign in with Google to let this step use your {appName}.</Text>
    </View>}
    <GoogleConnectButton busy={busy} label={busy ? 'Waiting for Google…' : accounts.length ? 'Add another Google account' : 'Continue with Google'}
      onPress={() => void connect()} />
    {selectedNeedsReauth && selected ? <View style={styles.reauthBanner}>
      <Text style={styles.reauthText}>
        {selected.status === 'REVOKED' || selected.status === 'ERROR'
          ? `${selected.accountEmail} was disconnected or revoked.`
          : `${selected.accountEmail} needs updated ${appName} permissions (Drive & Sheets).`}
      </Text>
      <Pressable accessibilityRole="button" disabled={busy} onPress={() => void connect(selected.id)}
        style={({ pressed }) => [styles.reauthBtn, pressed && styles.pressed, busy && styles.connectDisabled]}>
        <Text style={styles.reauthBtnText}>{busy ? 'Authorizing…' : 'Reconnect & grant permissions'}</Text>
      </Pressable>
    </View> : null}
    {message ? <Text accessibilityRole="alert" style={[styles.message, isError && styles.error]}>{message}</Text> : null}
  </View>;
}

type MappingChip = { token: string; label: string; sample: string };

function buildMappingChips(sources: MappingSource[]): MappingChip[] {
  return sources.flatMap((source) => Object.entries(source.sample)
    .filter(([, sample]) => sample === null || ['string', 'number', 'boolean'].includes(typeof sample))
    .slice(0, 30)
    .map(([key, sample]) => ({ token: `{{${source.prefix}.${key}}}`, label: `${source.label}: ${key}`, sample: String(sample ?? '') })));
}

function VariableChips({ chips, onInsert }: { chips: MappingChip[]; onInsert: (token: string) => void }) {
  if (!chips.length) return <Text style={styles.mapEmpty}>Configure or test an earlier step to insert variables here.</Text>;
  return <View style={styles.varList}>
    <Text style={styles.varListTitle}>Insert data from earlier steps</Text>
    <ScrollView keyboardShouldPersistTaps="always" nestedScrollEnabled showsVerticalScrollIndicator style={styles.varScroll}>
      {chips.map((chip, i) => <Pressable key={chip.token} accessibilityRole="button" onPress={() => onInsert(chip.token)}
        style={({ pressed }) => [styles.varRow, i > 0 && styles.varRowDivider, pressed && styles.varRowPressed]}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={styles.varLabel}>{chip.label}</Text>
          {chip.sample ? <Text numberOfLines={1} style={styles.varSample}>{chip.sample}</Text> : null}
        </View>
        <IconifyIcon color="#6B7280" name="lucide:plus" size={15} />
      </Pressable>)}
    </ScrollView>
  </View>;
}

function GoogleSheetsAppendRowConfig({ connectionId, input, sources, onPatchInput, openMenu, onToggleMenu, section }: {
  section: 'destination' | 'data';
  connectionId?: string;
  input: Record<string, unknown>;
  sources: MappingSource[];
  onPatchInput: (patch: Record<string, unknown>) => void;
  openMenu: string | null;
  onToggleMenu: (key: string | null) => void;
}) {
  const driveId = typeof input.driveId === 'string' && input.driveId ? input.driveId : 'my_drive';
  const spreadsheetId = typeof input.spreadsheetId === 'string' && input.spreadsheetId ? input.spreadsheetId : undefined;
  const spreadsheetName = typeof input.spreadsheetName === 'string' && input.spreadsheetName ? input.spreadsheetName : undefined;
  const sheetName = typeof input.sheetName === 'string' && input.sheetName ? input.sheetName : undefined;
  const valuesObj: Record<string, unknown> = input.values && typeof input.values === 'object' && !Array.isArray(input.values)
    ? (input.values as Record<string, unknown>)
    : {};

  // Drives state
  const drivesCacheKey = connectionId ? `sheets:drives:${connectionId}` : null;
  const [drives, setDrives] = useState<SheetDrive[]>(() => (drivesCacheKey ? peekCached<SheetDrive[]>(drivesCacheKey) : undefined) ?? [{ id: 'my_drive', name: 'My Google Drive' }]);
  const [loadingDrives, setLoadingDrives] = useState(false);
  const [drivesError, setDrivesError] = useState('');

  const loadDrives = useCallback(async (force = false) => {
    if (!connectionId || !drivesCacheKey) return;
    setLoadingDrives(true); setDrivesError('');
    try {
      const list = await cached(drivesCacheKey, () => integrationsApi.googleSheetsDrives(connectionId).then((r) => r.drives), { force });
      setDrives(list.length ? list : [{ id: 'my_drive', name: 'My Google Drive' }]);
    } catch (error) {
      setDrivesError(error instanceof Error ? error.message : 'Could not load drives.');
    } finally {
      setLoadingDrives(false);
    }
  }, [connectionId, drivesCacheKey]);

  useEffect(() => {
    if (!connectionId || !drivesCacheKey) return;
    let alive = true;
    const timer = setTimeout(() => {
      if (!alive) return;
      setLoadingDrives(true); setDrivesError('');
      cached(drivesCacheKey, () => integrationsApi.googleSheetsDrives(connectionId).then((r) => r.drives))
        .then((list) => { if (alive) setDrives(list.length ? list : [{ id: 'my_drive', name: 'My Google Drive' }]); })
        .catch((error: unknown) => { if (alive) setDrivesError(error instanceof Error ? error.message : 'Could not load drives.'); })
        .finally(() => { if (alive) setLoadingDrives(false); });
    }, 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [connectionId, drivesCacheKey]);

  // Spreadsheets state (with search + pagination)
  const [sheetSearch, setSheetSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(sheetSearch.trim()), 320);
    return () => clearTimeout(timer);
  }, [sheetSearch]);

  const sheetsCacheKey = connectionId ? `sheets:list:${connectionId}:${driveId}:${debouncedSearch}` : null;
  const cachedPage = sheetsCacheKey ? peekCached<{ spreadsheets: SheetSpreadsheet[]; nextPageToken?: string }>(sheetsCacheKey) : undefined;
  const [spreadsheets, setSpreadsheets] = useState<SheetSpreadsheet[]>(cachedPage?.spreadsheets ?? []);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(cachedPage?.nextPageToken);
  const [loadingSheets, setLoadingSheets] = useState(false);
  const [loadingMoreSheets, setLoadingMoreSheets] = useState(false);
  const [sheetsError, setSheetsError] = useState('');

  const loadSpreadsheets = useCallback(async (force = false) => {
    if (!connectionId || !sheetsCacheKey) return;
    setLoadingSheets(true); setSheetsError('');
    try {
      const result = await cached(
        sheetsCacheKey,
        () => integrationsApi.googleSheetsSpreadsheets(connectionId, { driveId, search: debouncedSearch || undefined, pageSize: 50 }),
        { force },
      );
      setSpreadsheets(result.spreadsheets);
      setNextPageToken(result.nextPageToken);
    } catch (error) {
      setSheetsError(error instanceof Error ? error.message : 'Could not load spreadsheets.');
    } finally {
      setLoadingSheets(false);
    }
  }, [connectionId, driveId, debouncedSearch, sheetsCacheKey]);

  useEffect(() => {
    if (!connectionId || !sheetsCacheKey) return;
    let alive = true;
    const timer = setTimeout(() => {
      if (!alive) return;
      setLoadingSheets(true); setSheetsError('');
      cached(
        sheetsCacheKey,
        () => integrationsApi.googleSheetsSpreadsheets(connectionId, { driveId, search: debouncedSearch || undefined, pageSize: 50 }),
      )
        .then((result) => {
          if (!alive) return;
          setSpreadsheets(result.spreadsheets);
          setNextPageToken(result.nextPageToken);
        })
        .catch((error: unknown) => {
          if (alive) setSheetsError(error instanceof Error ? error.message : 'Could not load spreadsheets.');
        })
        .finally(() => { if (alive) setLoadingSheets(false); });
    }, 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [connectionId, driveId, debouncedSearch, sheetsCacheKey]);

  const loadMoreSpreadsheets = async () => {
    if (!connectionId || !nextPageToken || loadingMoreSheets) return;
    setLoadingMoreSheets(true); setSheetsError('');
    try {
      const result = await integrationsApi.googleSheetsSpreadsheets(connectionId, {
        driveId,
        pageToken: nextPageToken,
        search: debouncedSearch || undefined,
        pageSize: 50,
      });
      setSpreadsheets((prev) => {
        const seen = new Set(prev.map((s) => s.id));
        return [...prev, ...result.spreadsheets.filter((s) => !seen.has(s.id))];
      });
      setNextPageToken(result.nextPageToken);
    } catch (error) {
      setSheetsError(error instanceof Error ? error.message : 'Could not load more spreadsheets.');
    } finally {
      setLoadingMoreSheets(false);
    }
  };

  // Worksheets state
  const worksheetsCacheKey = connectionId && spreadsheetId ? `sheets:worksheets:${connectionId}:${spreadsheetId}` : null;
  const cachedWorksheets = worksheetsCacheKey ? peekCached<SheetWorksheet[]>(worksheetsCacheKey) : undefined;
  const [worksheets, setWorksheets] = useState<SheetWorksheet[]>(cachedWorksheets ?? []);
  const [loadingWorksheets, setLoadingWorksheets] = useState(false);
  const [worksheetsError, setWorksheetsError] = useState('');

  const loadWorksheets = useCallback(async (force = false) => {
    if (!connectionId || !spreadsheetId || !worksheetsCacheKey) {
      setWorksheets([]);
      return;
    }
    setLoadingWorksheets(true); setWorksheetsError('');
    try {
      const list = await cached(
        worksheetsCacheKey,
        async () => (await integrationsApi.googleSheetsWorksheets(connectionId, spreadsheetId)).worksheets,
        { force },
      );
      setWorksheets(list);
    } catch (error) {
      setWorksheetsError(error instanceof Error ? error.message : 'Could not load worksheets.');
    } finally {
      setLoadingWorksheets(false);
    }
  }, [connectionId, spreadsheetId, worksheetsCacheKey]);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      if (!alive) return;
      if (!connectionId || !spreadsheetId || !worksheetsCacheKey) {
        setWorksheets([]); setWorksheetsError('');
        return;
      }
      setLoadingWorksheets(true); setWorksheetsError('');
      cached(
        worksheetsCacheKey,
        async () => (await integrationsApi.googleSheetsWorksheets(connectionId, spreadsheetId)).worksheets,
      )
        .then((list) => { if (alive) setWorksheets(list); })
        .catch((error: unknown) => { if (alive) setWorksheetsError(error instanceof Error ? error.message : 'Could not load worksheets.'); })
        .finally(() => { if (alive) setLoadingWorksheets(false); });
    }, 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [connectionId, spreadsheetId, worksheetsCacheKey]);

  // Dynamic column headers state
  const headersCacheKey = connectionId && spreadsheetId && sheetName ? `sheets:headers:${connectionId}:${spreadsheetId}:${sheetName}` : null;
  const cachedColumns = headersCacheKey ? peekCached<SheetColumn[]>(headersCacheKey) : undefined;
  const [columns, setColumns] = useState<SheetColumn[]>(cachedColumns ?? []);
  const [loadingHeaders, setLoadingHeaders] = useState(false);
  const [headersError, setHeadersError] = useState('');

  const loadHeaders = useCallback(async (force = false) => {
    if (!connectionId || !spreadsheetId || !sheetName || !headersCacheKey) {
      setColumns([]);
      return;
    }
    setLoadingHeaders(true); setHeadersError('');
    try {
      const cols = await cached(
        headersCacheKey,
        async () => (await integrationsApi.googleSheetsHeaders(connectionId, spreadsheetId, sheetName)).columns,
        { force },
      );
      setColumns(cols);
    } catch (error) {
      setHeadersError(error instanceof Error ? error.message : 'Could not load worksheet columns.');
    } finally {
      setLoadingHeaders(false);
    }
  }, [connectionId, spreadsheetId, sheetName, headersCacheKey]);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      if (!alive) return;
      if (!connectionId || !spreadsheetId || !sheetName || !headersCacheKey) {
        setColumns([]); setHeadersError('');
        return;
      }
      setLoadingHeaders(true); setHeadersError('');
      cached(
        headersCacheKey,
        async () => (await integrationsApi.googleSheetsHeaders(connectionId, spreadsheetId, sheetName)).columns,
      )
        .then((cols) => { if (alive) setColumns(cols); })
        .catch((error: unknown) => { if (alive) setHeadersError(error instanceof Error ? error.message : 'Could not load worksheet columns.'); })
        .finally(() => { if (alive) setLoadingHeaders(false); });
    }, 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [connectionId, spreadsheetId, sheetName, headersCacheKey]);

  const [activeCol, setActiveCol] = useState<string | null>(null);
  const [pickerCol, setPickerCol] = useState<string | null>(null);
  const chips = useMemo(() => buildMappingChips(sources), [sources]);

  // Dates are always formatted in the spreadsheet's own timezone; the option is not shown.
  const timezoneFixed = useRef(false);
  useEffect(() => {
    if (timezoneFixed.current || input.useSpreadsheetTimezone === true) return;
    timezoneFixed.current = true;
    onPatchInput({ useSpreadsheetTimezone: true });
  }, [input.useSpreadsheetTimezone, onPatchInput]);

  const selectedDriveLabel = drives.find((d) => d.id === driveId)?.name ?? (driveId === 'my_drive' ? 'My Google Drive' : driveId);
  const selectedSpreadsheetName = spreadsheetName ?? spreadsheets.find((s) => s.id === spreadsheetId)?.name ?? spreadsheetId;
  const filledCount = columns.filter((col) => {
    const raw = valuesObj[col.key] ?? (col.emptyHeader ? undefined : valuesObj[col.name]);
    return raw !== undefined && raw !== null && String(raw).trim() !== '';
  }).length;

  const updateColumnValue = (colKey: string, val: string) => {
    const next = { ...valuesObj, [colKey]: val };
    onPatchInput({ values: next });
  };

  return <View style={styles.shRoot}>
    {section === 'destination' ? <>
    <Text style={styles.vIntro}>Choose where the new row is added.</Text>
    <View style={styles.vGroup}>
      <Dropdown
        disabled={!connectionId}
        leading={loadingDrives ? <ActivityIndicator color="#8A8B87" size="small" /> : undefined}
        loading={loadingDrives}
        error={drivesError}
        onRetry={() => void loadDrives(true)}
        onToggle={() => onToggleMenu(openMenu === 'driveId' ? null : 'driveId')}
        open={openMenu === 'driveId'}
        placeholder={!connectionId ? 'Choose an account first' : 'My Google Drive'}
        sheetTitle="Select Drive"
        label="Drive"
        stateKey={`drives:${drives.length}:${loadingDrives}`}
        title={selectedDriveLabel}>
        {drives.map((drive) => (
          <MenuRow
            key={drive.id}
            label={drive.name}
            onPress={() => {
              if (drive.id !== driveId) {
                setSheetSearch('');
                setWorksheets([]);
                setColumns([]);
                onPatchInput({
                  driveId: drive.id,
                  spreadsheetId: undefined,
                  spreadsheetName: undefined,
                  sheetName: undefined,
                  sheetId: undefined,
                  values: {},
                });
              }
              onToggleMenu(null);
            }}
            selected={drive.id === driveId}
          />
        ))}
        {connectionId ? <MenuRow
          disabled={loadingDrives}
          label={loadingDrives ? 'Refreshing…' : 'Refresh drives'}
          leading={<View style={styles.addIcon}><IconifyIcon color="#141518" name="lucide:refresh-cw" size={14} /></View>}
          onPress={() => void loadDrives(true)}
        /> : null}
      </Dropdown>
      {drivesError ? <View style={styles.errorRow}>
        <Text style={[styles.error, { flex: 1 }]}>{drivesError}</Text>
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void loadDrives(true)}><Text style={styles.retry}>Retry</Text></Pressable>
      </View> : null}
      <Dropdown
        badge="Static"
        disabled={!connectionId}
        emptyText="No spreadsheets found in this drive."
        error={sheetsError}
        footer={<View style={styles.sheetPickerFooter}>
          <Text style={styles.sheetCountText}>
            {loadingSheets && !spreadsheets.length ? 'Loading spreadsheets…' : `Loaded ${spreadsheets.length} result${spreadsheets.length === 1 ? '' : 's'}.`}
          </Text>
          <View style={styles.sheetActionsRow}>
            {nextPageToken ? <Pressable accessibilityRole="button" disabled={loadingMoreSheets} onPress={() => void loadMoreSpreadsheets()}
              style={({ pressed }) => [styles.sheetActionBtn, pressed && styles.pressed, loadingMoreSheets && styles.connectDisabled]}>
              {loadingMoreSheets ? <ActivityIndicator color="#141518" size="small" /> : <IconifyIcon color="#141518" name="lucide:plus" size={13} />}
              <Text style={styles.sheetActionText}>{loadingMoreSheets ? 'Loading…' : 'Load more'}</Text>
            </Pressable> : null}
            <Pressable accessibilityRole="button" disabled={loadingSheets} onPress={() => void loadSpreadsheets(true)}
              style={({ pressed }) => [styles.sheetActionBtn, pressed && styles.pressed, loadingSheets && styles.connectDisabled]}>
              <IconifyIcon color="#141518" name="lucide:refresh-cw" size={13} />
              <Text style={styles.sheetActionText}>Refresh</Text>
            </Pressable>
            {spreadsheetId ? <Pressable accessibilityRole="button" onPress={() => {
              setWorksheets([]);
              setColumns([]);
              onPatchInput({
                spreadsheetId: undefined,
                spreadsheetName: undefined,
                sheetName: undefined,
                sheetId: undefined,
                values: {},
              });
              onToggleMenu(null);
            }} style={({ pressed }) => [styles.sheetActionBtn, pressed && styles.pressed]}>
              <IconifyIcon color="#141518" name="lucide:x-circle" size={13} />
              <Text style={styles.sheetActionText}>Clear selection</Text>
            </Pressable> : null}
          </View>
        </View>}
        leading={loadingSheets ? <ActivityIndicator color="#8A8B87" size="small" /> : undefined}
        loading={loadingSheets}
        onRetry={() => void loadSpreadsheets(true)}
        onSearchChange={setSheetSearch}
        onToggle={() => {
          if (openMenu !== 'spreadsheetId' && connectionId && !spreadsheets.length && !loadingSheets) void loadSpreadsheets();
          onToggleMenu(openMenu === 'spreadsheetId' ? null : 'spreadsheetId');
        }}
        open={openMenu === 'spreadsheetId'}
        placeholder={!connectionId ? 'Choose an account first' : loadingSheets ? 'Loading spreadsheets…' : 'Select a spreadsheet'}
        searchPlaceholder="Search spreadsheets…"
        searchQuery={sheetSearch}
        searchable
        sheetTitle="Select value for Spreadsheet"
        label="Spreadsheet"
        stateKey={`sheets:${spreadsheets.length}:${nextPageToken ?? ''}:${loadingMoreSheets}:${spreadsheetId ?? ''}`}
        title={selectedSpreadsheetName}>
        {spreadsheets.map((sheet) => {
          const isSelected = sheet.id === spreadsheetId;
          return <MenuRow
            key={sheet.id}
            hint={`ID: ${sheet.id}`}
            label={sheet.name}
            leading={<View style={[styles.radioOuter, isSelected && styles.radioOuterOn]}>
              {isSelected ? <View style={styles.radioInner} /> : null}
            </View>}
            onPress={() => {
              if (sheet.id !== spreadsheetId) {
                setWorksheets([]);
                setColumns([]);
                onPatchInput({
                  driveId,
                  spreadsheetId: sheet.id,
                  spreadsheetName: sheet.name,
                  sheetName: undefined,
                  sheetId: undefined,
                  values: {},
                });
              } else if (spreadsheetName !== sheet.name) {
                onPatchInput({ spreadsheetName: sheet.name });
              }
              onToggleMenu(null);
            }}
            selected={isSelected}
          />;
        })}
      </Dropdown>
      {sheetsError ? <View style={styles.errorRow}>
        <Text style={[styles.error, { flex: 1 }]}>{sheetsError}</Text>
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void loadSpreadsheets(true)}><Text style={styles.retry}>Retry</Text></Pressable>
      </View> : null}
      <Dropdown
        disabled={!connectionId || !spreadsheetId}
        emptyText={spreadsheetId ? 'No worksheets found in this spreadsheet.' : 'Select a spreadsheet first.'}
        error={worksheetsError}
        leading={loadingWorksheets ? <ActivityIndicator color="#8A8B87" size="small" /> : undefined}
        loading={loadingWorksheets}
        onRetry={() => void loadWorksheets(true)}
        onToggle={() => {
          if (openMenu !== 'sheetName' && spreadsheetId && !worksheets.length && !loadingWorksheets) void loadWorksheets();
          onToggleMenu(openMenu === 'sheetName' ? null : 'sheetName');
        }}
        open={openMenu === 'sheetName'}
        placeholder={!spreadsheetId ? 'Select a spreadsheet first' : loadingWorksheets ? 'Loading worksheets…' : 'Select a worksheet'}
        sheetTitle="Select Worksheet"
        label="Worksheet" last
        stateKey={`ws:${worksheets.length}:${loadingWorksheets}:${sheetName ?? ''}`}
        title={sheetName}>
        {worksheets.map((ws) => (
          <MenuRow
            key={`${ws.sheetId}:${ws.name}`}
            label={ws.name}
            onPress={() => {
              if (ws.name !== sheetName) {
                setColumns([]);
                onPatchInput({ sheetName: ws.name, sheetId: ws.sheetId, values: {} });
              } else {
                onPatchInput({ sheetId: ws.sheetId });
              }
              onToggleMenu(null);
            }}
            selected={ws.name === sheetName}
          />
        ))}
        {spreadsheetId ? <MenuRow
          disabled={loadingWorksheets}
          label={loadingWorksheets ? 'Refreshing…' : 'Refresh worksheets'}
          leading={<View style={styles.addIcon}><IconifyIcon color="#141518" name="lucide:refresh-cw" size={14} /></View>}
          onPress={() => void loadWorksheets(true)}
        /> : null}
      </Dropdown>
      {worksheetsError ? <View style={styles.errorRow}>
        <Text style={[styles.error, { flex: 1 }]}>{worksheetsError}</Text>
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void loadWorksheets(true)}><Text style={styles.retry}>Retry</Text></Pressable>
      </View> : null}
    </View>

    </> : <>
    <View style={styles.shSectionHead}>
      <View style={{ flex: 1 }}>
        <Text style={styles.shSectionSub}>
          {spreadsheetId && sheetName && columns.length ? `${filledCount} of ${columns.length} columns filled` : 'Values for each column of the new row'}
        </Text>
      </View>
      {spreadsheetId && sheetName ? <Pressable accessibilityLabel="Refresh columns" accessibilityRole="button" disabled={loadingHeaders} onPress={() => void loadHeaders(true)}
        style={({ pressed }) => [styles.shRefresh, pressed && styles.pressed, loadingHeaders && styles.connectDisabled]}>
        {loadingHeaders ? <ActivityIndicator color="#111111" size="small" /> : <IconifyIcon color="#111111" name="lucide:refresh-cw" size={14} />}
        <Text style={styles.shRefreshText}>{loadingHeaders ? 'Refreshing' : 'Refresh'}</Text>
      </Pressable> : null}
    </View>

    {!spreadsheetId || !sheetName ? <View style={styles.shEmpty}>
      <View style={styles.shEmptyIcon}><IconifyIcon color="#8A8A8A" name="lucide:table-2" size={20} /></View>
      <Text style={styles.shEmptyTitle}>Pick a worksheet first</Text>
      <Text style={styles.shEmptyText}>Its column headers will appear here so you can fill in each value.</Text>
    </View> : <>
      {headersError ? <View style={styles.errorRow}>
        <Text style={[styles.error, { flex: 1 }]}>{headersError}</Text>
        <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void loadHeaders(true)}><Text style={styles.retry}>Retry</Text></Pressable>
      </View> : null}
      {loadingHeaders && !columns.length ? <View style={styles.shEmpty}>
        <ActivityIndicator color="#111111" size="small" />
        <Text style={styles.shEmptyText}>Loading columns…</Text>
      </View> : null}
      {!loadingHeaders && !headersError && !columns.length ? <View style={styles.shEmpty}>
        <View style={styles.shEmptyIcon}><IconifyIcon color="#B87700" name="lucide:table-2" size={20} /></View>
        <Text style={styles.shEmptyTitle}>No column headers found</Text>
        <Text style={styles.shEmptyText}>Add headers to row 1 of “{sheetName}”, then tap Refresh.</Text>
      </View> : null}
      {columns.length ? <View style={styles.fGroup}>
        {columns.map((col, i) => {
          const rawVal = valuesObj[col.key] ?? (col.emptyHeader ? undefined : valuesObj[col.name]);
          const colText = rawVal === undefined || rawVal === null ? '' : typeof rawVal === 'string' ? rawVal : String(rawVal);
          const isFocused = activeCol === col.key;
          const showChips = pickerCol === col.key;
          const filled = colText.trim() !== '';
          const mapped = colText.includes('{{');
          return <View key={`${col.index}:${col.key}`} style={styles.fRow}>
            <Text numberOfLines={1} style={styles.fLabel}>{col.emptyHeader ? 'Untitled column' : col.name}</Text>
            <View style={[styles.fBox, isFocused && styles.fBoxFocused]}>
              <TextInput
                accessibilityLabel={`Value for column ${col.columnLetter}, ${col.name}`}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
                onBlur={() => setTimeout(() => setActiveCol((cur) => (cur === col.key ? null : cur)), 150)}
                onChangeText={(next) => updateColumnValue(col.key, next)}
                onFocus={() => setActiveCol(col.key)}
                placeholder="Type a value or insert data"
                placeholderTextColor="#9CA3AF"
                style={styles.fInput}
                value={colText}
              />
              <Pressable
                accessibilityLabel={`Insert data into ${col.name}`}
                accessibilityRole="button"
                hitSlop={6}
                onPress={() => setPickerCol((cur) => (cur === col.key ? null : col.key))}
                style={({ pressed }) => [styles.fPlus, pickerCol === col.key && styles.fPlusOn, pressed && styles.pressed]}>
                <IconifyIcon color={pickerCol === col.key ? '#FFFFFF' : '#2F6BEA'} name="lucide:plus" size={16} />
              </Pressable>
            </View>
            <Text style={styles.fHint}>{`Column ${col.columnLetter}${mapped ? ' · uses mapped data' : filled ? '' : ' · leave empty to skip'}`}</Text>
            {showChips ? <VariableChips chips={chips} onInsert={(token) => updateColumnValue(col.key, `${colText}${token}`)} /> : null}
          </View>;
        })}
      </View> : null}
    </>}
    </>}
  </View>;
}

function FieldInput({ appKey, field, value, input, connectionId, sources, onChange, open = false, onToggle }: {
  appKey: string; field: FieldDefinition; value: unknown; input: Record<string, unknown>; connectionId?: string;
  sources: MappingSource[]; onChange: (value: unknown) => void; open?: boolean; onToggle?: () => void;
}) {
  const [focused, setFocused] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Options depend on the account and the step's other settings, never on this field's own value.
  const dependsOn = useMemo(() => JSON.stringify(Object.entries(input).filter(([key]) => key !== field.key).sort(([a], [b]) => a.localeCompare(b))), [input, field.key]);
  const optionsKey = field.dynamicOptions && connectionId ? `options:${appKey}:${field.dynamicOptions}:${connectionId}:${dependsOn}` : null;
  const [choices, setChoices] = useState<{ label: string; value: string }[] | null>(
    field.options ?? (optionsKey ? peekCached<{ label: string; value: string }[]>(optionsKey) ?? null : null));
  const [loadingChoices, setLoadingChoices] = useState(false);
  const [choiceError, setChoiceError] = useState('');
  const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);

  // Ignore responses for settings the user has already changed.
  const latestKey = useRef(optionsKey);
  latestKey.current = optionsKey;
  const loadChoices = async (force = false) => {
    if (!field.dynamicOptions || !optionsKey) return;
    const requestKey = optionsKey;
    const loader = field.dynamicOptions;
    const fresh = force ? undefined : peekCached<{ label: string; value: string }[]>(optionsKey);
    if (fresh) { setChoices(fresh); return; }
    setLoadingChoices(true); setChoiceError('');
    try {
      const result = await cached(requestKey, () => integrationsApi.options(appKey, loader, connectionId, input), { force });
      if (latestKey.current === requestKey) setChoices(result);
    } catch (error) {
      if (latestKey.current === requestKey) setChoiceError(error instanceof Error ? error.message : 'Could not load choices.');
    } finally {
      if (latestKey.current === requestKey) setLoadingChoices(false);
    }
  };

  // Load account-specific choices (Gmail labels, calendars, folders…) as soon as possible.
  useEffect(() => {
    if (optionsKey) void loadChoices();
    else if (!field.options) setChoices(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey]);

  const chips = useMemo(() => buildMappingChips(sources), [sources]);

  const textual = field.type !== 'select' && field.type !== 'boolean';
  return <View style={[styles.fRow, open && styles.fieldOpen]}>
    <Text style={styles.fLabel}>{field.label}{field.required ? <Text style={styles.required}> *</Text> : null}</Text>

    {field.type === 'boolean' ? <Pressable accessibilityRole="switch" accessibilityState={{ checked: value === true }} onPress={() => onChange(!(value === true))} style={styles.toggleRow}>
      <View style={[styles.toggle, value === true && styles.toggleOn]}><View style={[styles.knob, value === true && styles.knobOn]} /></View>
      <Text style={styles.selectText}>{value === true ? 'Yes' : 'No'}</Text>
    </Pressable> : <>
      {field.type === 'select' ? <>
        <Dropdown
          disabled={!choices && !field.dynamicOptions}
          leading={loadingChoices ? <ActivityIndicator color="#8A8B87" size="small" /> : undefined}
          onToggle={() => {
            if (!choices && field.dynamicOptions && connectionId && !loadingChoices) void loadChoices();
            onToggle?.();
          }}
          open={open}
          placeholder={loadingChoices ? 'Loading…' : !connectionId && field.dynamicOptions ? 'Choose an account first' : `Choose ${field.label.toLowerCase()}`}
          sheetTitle={field.label}
          title={choices?.find((choice) => choice.value === value)?.label ?? (text || undefined)}>
          {choices?.length ? choices.map((choice) => <MenuRow key={choice.value} label={choice.label} selected={value === choice.value}
            onPress={() => { onChange(choice.value); onToggle?.(); }} />)
            : <Text style={[styles.hint, { padding: 10, marginBottom: 0 }]}>{loadingChoices ? 'Loading…' : 'No options found.'}</Text>}
          {field.dynamicOptions && connectionId ? <MenuRow disabled={loadingChoices} label={loadingChoices ? 'Refreshing…' : 'Refresh list'}
            leading={<View style={styles.addIcon}><IconifyIcon color="#141518" name="lucide:refresh-cw" size={14} /></View>}
            onPress={() => void loadChoices(true)} /> : null}
        </Dropdown>
        {choiceError ? <View style={styles.errorRow}>
          <Text style={[styles.error, { flex: 1 }]}>{choiceError}</Text>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void loadChoices(true)}><Text style={styles.retry}>Retry</Text></Pressable>
        </View> : null}
      </> : null}
      {field.type === 'select' ? null : <View style={[styles.fBox, focused && styles.fBoxFocused]}>
        <TextInput
          accessibilityLabel={field.label}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={field.type === 'text' || field.type === 'json'}
          onBlur={() => setTimeout(() => setFocused(false), 150)}
          onChangeText={onChange}
          onFocus={() => setFocused(true)}
          placeholder={field.placeholder ?? ''}
          placeholderTextColor="#9CA3AF"
          keyboardType={field.type === 'number' ? 'numeric' : field.type === 'email' ? 'email-address' : 'default'}
          style={[styles.fInput, (field.type === 'text' || field.type === 'json') && styles.fInputMulti]}
          value={text}
        />
        <Pressable accessibilityLabel={`Insert data into ${field.label}`} accessibilityRole="button" hitSlop={6}
          onPress={() => setPickerOpen((v) => !v)}
          style={({ pressed }) => [styles.fPlus, pickerOpen && styles.fPlusOn, pressed && styles.pressed]}>
          <IconifyIcon color={pickerOpen ? '#FFFFFF' : '#2F6BEA'} name="lucide:plus" size={16} />
        </Pressable>
      </View>}
    </>}

    {field.helpText ? <Text style={styles.fHint}>{field.helpText}</Text> : null}
    {textual && pickerOpen ? <VariableChips chips={chips} onInsert={(token) => onChange(`${text}${token}`)} /> : null}
  </View>;
}

function TestPanel({ app, role, draft, ready, onSample, onScroll }: {
  app: IntegrationApp; role: 'trigger' | 'action'; draft: StepDraft; ready: boolean; onSample: (sample: Record<string, unknown>) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<{ data: Record<string, unknown>; usedSample: boolean } | null>(null);
  const [error, setError] = useState('');

  const test = async () => {
    if (!draft.operation) return;
    setLoading(true); setError('');
    try {
      const response = await integrationsApi.testTrigger(app.key, draft.operation, draft.connectionId, draft.input);
      const data = response.items[0]?.data ?? response.sample;
      setResult({ data, usedSample: response.usedSample });
      onSample(data);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The trigger could not be tested.');
    } finally {
      setLoading(false);
    }
  };

  if (role === 'action') {
    return <View style={[styles.content, { flex: 1 }]}>
      <View style={styles.empty}>
        <View style={styles.emptyIcon}><IconifyIcon color="#141518" name="lucide:shield-check" size={20} /></View>
        <Text style={styles.emptyTitle}>Tested with the whole workflow</Text>
        <Text style={styles.emptyText}>Actions make real changes, so they run only with the workflow. Use Test on the canvas to try every step with your latest trigger data.</Text>
      </View>
    </View>;
  }
  return <ScrollView contentContainerStyle={styles.content} onScroll={onScroll} scrollEventThrottle={32} showsVerticalScrollIndicator={false}>
    <Pressable accessibilityRole="button" disabled={!ready || loading} onPress={() => void test()} style={({ pressed }) => [styles.testCard, (!ready || loading) && styles.connectDisabled, pressed && styles.pressed]}>
      <View style={styles.testIcon}>{loading ? <ActivityIndicator color="#FFFFFF" size="small" /> : <IconifyIcon color="#FFFFFF" name="lucide:play" size={16} />}</View>
      <View style={{ flex: 1 }}>
        <Text style={styles.optionText}>{loading ? 'Looking for data…' : result ? 'Test again' : 'Test trigger'}</Text>
        <Text style={styles.optionHint}>{ready ? `Finds your most recent ${app.name} item.` : 'Finish the earlier steps first.'}</Text>
      </View>
    </Pressable>
    {error ? <Text style={[styles.message, styles.error]}>{error}</Text> : null}
    {result ? <View style={styles.result}>
      <View style={styles.resultHead}>
        <View style={[styles.statusDot, result.usedSample && styles.statusDotWarn]} />
        <Text style={styles.resultTitle}>{result.usedSample ? 'No recent data — showing an example' : 'Found recent data'}</Text>
      </View>
      {Object.entries(result.data).slice(0, 25).map(([key, item]) => <View key={key} style={styles.resultRow}>
        <Text style={styles.resultKey}>{key}</Text>
        <Text numberOfLines={3} selectable style={styles.resultValue}>{typeof item === 'object' ? JSON.stringify(item) : String(item)}</Text>
      </View>)}
    </View> : null}
  </ScrollView>;
}

function defaults(fields: FieldDefinition[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((field) => field.default !== undefined).map((field) => [field.key, field.default]));
}

function isBlank(value: unknown) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

const styles = StyleSheet.create({
  vSection: { fontSize: 12.5, fontWeight: '600', color: '#8A8A8A', marginTop: 18, marginBottom: 8, marginLeft: 4 },
  vRowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#E3E3E6' },
  vRingText: { fontSize: 11.5, fontWeight: '700', color: '#111111', fontVariant: ['tabular-nums'] },
  vNotice: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, padding: 12, borderRadius: 14, backgroundColor: '#FFF6E5' },
  vNoticeText: { flex: 1, fontSize: 13, lineHeight: 18, color: '#5C4A1F' },
  vList: { borderRadius: 16, backgroundColor: '#F5F5F5', paddingHorizontal: 16 },
  vListRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 58, paddingVertical: 10 },
  vListTitle: { fontSize: 15, fontWeight: '500', color: '#111111', letterSpacing: -0.2 },
  vListHint: { fontSize: 12.5, lineHeight: 17, color: '#8A8A8A', marginTop: 2 },
  vLoading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 24 },
  vLoadingText: { fontSize: 13.5, color: '#8A8A8A' },
  vEmptyAccount: { alignItems: 'center', gap: 4, paddingVertical: 22, paddingHorizontal: 20, borderRadius: 18, backgroundColor: '#F5F5F5' },
  vListRowOn: { backgroundColor: '#F5F5F5' },
  vListRowPressed: { backgroundColor: '#F7F7F8' },
  vRowBottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E3E3E6' },
  vCircle: { width: 34, height: 34, borderRadius: 17, borderWidth: 1, borderColor: '#EAEAEA', backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center' },
  vGrabZone: { alignItems: 'center', justifyContent: 'center', height: 26, marginHorizontal: -20 },
  vGrabber: { width: 38, height: 5, borderRadius: 3, backgroundColor: '#E4E4E4' },
  vHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 2, paddingBottom: 12 },
  vAppIcon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  vTitle: { fontSize: 22, fontWeight: '800', color: '#111111', letterSpacing: -0.7 },
  vSub: { fontSize: 13, color: '#8A8A8A', marginTop: 2 },
  vContent: { paddingBottom: 16 },
  vIntro: { fontSize: 12.5, lineHeight: 17, color: '#8A8A8A', marginBottom: 10, marginLeft: 4, marginTop: -4 },
  vGroup: { borderRadius: 16, backgroundColor: '#F5F5F5', paddingHorizontal: 16 },
  vRow: { minHeight: 58, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10 },
  vLocked: { opacity: 0.55 },
  vPressed: { opacity: 0.6 },
  vLabel: { fontSize: 12.5, color: '#8A8A8A' },
  vValue: { fontSize: 15, fontWeight: '500', color: '#111111', letterSpacing: -0.2, marginTop: 2 },
  vValueMuted: { color: '#A0A0A5', fontWeight: '400' },
  vRadio: { width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: '#CFCFD4', alignItems: 'center', justifyContent: 'center' },
  vRadioOn: { borderColor: ACCENT },
  vRadioDot: { width: 12, height: 12, borderRadius: 6, backgroundColor: ACCENT },
  vFooter: { flexDirection: 'row', gap: 10, paddingTop: 12 },
  vBtn: { flex: 1, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  vBtnSecondary: { backgroundColor: '#F5F5F5' },
  vBtnSecondaryText: { fontSize: 14.5, fontWeight: '600', color: '#111111', letterSpacing: -0.2 },
  vBtnPrimary: { backgroundColor: '#25262B' },
  vBtnPrimaryText: { fontSize: 14.5, fontWeight: '600', color: '#FFFFFF', letterSpacing: -0.2 },
  vBtnDisabled: { backgroundColor: '#F5F5F5' },
  vBtnDisabledText: { color: '#A0A0A5' },
  shList: { marginTop: 4 },
  rowSelectPressed: { opacity: 0.6 },
  formField: { marginTop: 18 },
  formFieldLast: {},
  formLabel: { fontSize: 13.5, fontWeight: '600', color: '#111111', letterSpacing: -0.1, marginBottom: 8 },
  formSelect: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, paddingLeft: 14, paddingRight: 12, borderRadius: 14, backgroundColor: '#F5F5F5' },
  formSelectDisabled: { opacity: 0.5 },
  formValue: { fontSize: 15.5, fontWeight: '500', color: '#111111', letterSpacing: -0.2 },
  formPlaceholder: { color: '#9A9A9F', fontWeight: '400' },
  formSub: { fontSize: 12, color: '#8A8A8A', marginTop: 2 },
  shRoot: { paddingTop: 4 },
  shSectionHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 10, marginTop: -4, marginLeft: 4 },
  shSectionTitle: { fontSize: 18, fontWeight: '700', color: '#111111', letterSpacing: -0.4 },
  shSectionSub: { fontSize: 12.5, lineHeight: 17, color: '#8A8A8A' },
  shRefresh: { flexDirection: 'row', alignItems: 'center', gap: 5, height: 28, paddingHorizontal: 10, borderRadius: 14, backgroundColor: '#F5F5F5' },
  shRefreshText: { fontSize: 13, fontWeight: '600', color: '#111111' },
  shEmpty: { alignItems: 'center', gap: 6, paddingVertical: 26, paddingHorizontal: 24, borderRadius: 16, backgroundColor: '#F5F5F5' },
  shEmptyIcon: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  shEmptyTitle: { fontSize: 15, fontWeight: '600', color: '#111111' },
  shEmptyText: { fontSize: 13, lineHeight: 18, color: '#8A8A8A', textAlign: 'center' },
  shRows: {},
  shRow: { paddingVertical: 12 },
  shRowLast: {},
  shRowHead: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
  shCol: { minWidth: 18, height: 18, paddingHorizontal: 4, borderRadius: 5, backgroundColor: '#E6E6E9', alignItems: 'center', justifyContent: 'center' },
  shColOn: { backgroundColor: '#DDF3E7' },
  shColText: { fontSize: 10.5, fontWeight: '700', color: '#6E6E73' },
  shColTextOn: { color: '#178A57' },
  shRowName: { flex: 1, fontSize: 12.5, fontWeight: '400', color: '#8A8A8A' },
  shRowNameMuted: { color: '#8A8A8A', fontWeight: '500' },
  shTag: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  shTagText: { fontSize: 12, fontWeight: '500', color: '#2F6BEA' },
  shInputWrap: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 34 },
  shInputWrapFocused: {},
  shInput: { flex: 1, minWidth: 0, minHeight: 32, maxHeight: 120, paddingVertical: 6, fontSize: 15, fontWeight: '500', color: '#111111', outlineStyle: 'none' } as object,
  shInsert: { width: 30, height: 30, borderRadius: 15, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center' },
  shInsertOn: { backgroundColor: '#111111', borderColor: '#111111' },
  layer: { ...StyleSheet.absoluteFill, zIndex: 100, elevation: 100 } as object,
  scrim: { ...StyleSheet.absoluteFill, backgroundColor: '#0E0F11' } as object,
  drawerFrame: { position: 'absolute', left: 8, right: 8, bottom: 8, height: '72%' },
  drawer: {
    // Floating card inset from the screen edges, rounded on every corner.
    flex: 1, paddingBottom: 16,
    borderRadius: 32, borderCurve: 'continuous', backgroundColor: '#FFFFFF',
    paddingHorizontal: 20, overflow: 'hidden',
    boxShadow: '0 12px 40px rgba(16,17,20,0.16)',
  } as object,
  grabberArea: { marginHorizontal: -20, height: 44 },
  grabber: { alignSelf: 'center', width: 38, height: 5, borderRadius: 3, backgroundColor: '#E4E4E4', marginTop: 10 },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 },
  roundBtn: { width: 34, height: 34, borderRadius: 17, backgroundColor: '#F5F5F3', alignItems: 'center', justifyContent: 'center' },
  roundSpacer: { width: 34, height: 34 },
  pressed: { opacity: 0.7, transform: [{ scale: 0.98 }] },
  progress: { flexDirection: 'row', gap: 6 },
  progressBar: { width: 18, height: 3, borderRadius: 2, backgroundColor: '#E8E8E5' },
  progressBarOn: { backgroundColor: '#141518' },
  progressBarCurrent: { width: 28 },
  hero: { alignItems: 'center', paddingTop: 10, paddingBottom: 2 },
  issue: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center', gap: 6, marginBottom: 8, paddingHorizontal: 8 },
  issueText: { flexShrink: 1, fontSize: 12.5, lineHeight: 17, fontWeight: '500', color: '#D93D42', letterSpacing: -0.1 },
  issueTextWarn: { color: '#B87700' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 },
  metaText: { fontSize: 11.5, fontWeight: '600', color: '#8A8B87', letterSpacing: 0.1 },
  metaDot: { width: 3, height: 3, borderRadius: 2, backgroundColor: '#C4C5C1' },
  title: { marginTop: 4, fontSize: 19, fontWeight: '700', color: '#141518', letterSpacing: -0.4, textAlign: 'center' },
  subtitle: { marginTop: 4, fontSize: 13, lineHeight: 18, color: '#7A7C76', textAlign: 'center', paddingHorizontal: 12 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20, gap: 16 },
  content: { paddingTop: 0, paddingBottom: 16 },
  label: { fontSize: 16.5, fontWeight: '600', color: '#111111', marginBottom: 12, marginTop: 18, letterSpacing: -0.3 },
  required: { color: '#E5484D' },
  hint: { color: '#8A8A8A', fontSize: 12.5, lineHeight: 17, marginBottom: 8 },
  list: { gap: 8 },
  option: {
    minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12,
    borderRadius: 18, backgroundColor: '#F4F4F6', borderWidth: 1.5, borderColor: 'transparent',
  },
  optionSelected: { backgroundColor: '#FFFFFF', borderColor: '#25262B' },
  optionText: { fontSize: 15, color: '#25262B', fontWeight: '600', letterSpacing: -0.2 },
  optionHint: { fontSize: 12, color: '#8A8B87', marginTop: 2, lineHeight: 16 },
  dropdown: { position: 'relative' },
  // Drawn above later fields so the open list floats over them (no elevation: it
  // casts a grey slab on Android; the panel's box-shadow is enough).
  dropdownOpen: { position: 'relative', zIndex: 30 },
  select: {
    minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12,
    borderRadius: 12, backgroundColor: '#FFFFFF',
  },
  selectOpen: { backgroundColor: '#FFFFFF', borderColor: '#25262B' },
  selectDisabled: { opacity: 0.55 },
  selectTitle: { fontSize: 15, fontWeight: '500', color: '#111111', letterSpacing: -0.1 },
  selectPlaceholder: { color: '#9A9A9A', fontWeight: '500' },
  selectSub: { fontSize: 12, color: '#8A8A8A', marginTop: 1 },
  chevron: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  chevronOpen: { transform: [{ rotate: '180deg' }] },
  menuPanel: {
    position: 'absolute', top: 60, left: 0, right: 0, maxHeight: 280, padding: 6, borderRadius: 16,
    backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#EBEBE8',
    transformOrigin: 'top',
  } as object,
  menuBackdrop: { ...StyleSheet.absoluteFill, zIndex: 20 } as object,
  contentWithMenu: { paddingBottom: 300 },
  head: { marginHorizontal: -20, paddingHorizontal: 20, paddingTop: 36, paddingBottom: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'transparent' },
  headScrolled: { borderBottomColor: '#E6E6E3' },
  pickerHeadPad: {},
  pickerScrim: { backgroundColor: 'rgba(14,15,17,0.32)' },
  picker: {
    position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 16,
    borderTopLeftRadius: 26, borderTopRightRadius: 26, backgroundColor: '#FFFFFF',
  },
  pickerHead: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingTop: 6, paddingBottom: 12 },
  pickerTitleWrap: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  pickerTitle: { flexShrink: 1, textAlign: 'center', fontSize: 17, fontWeight: '700', color: '#111111', letterSpacing: -0.4 },
  pickerBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, borderWidth: 1, borderColor: '#D6D7D2', backgroundColor: '#FAFAF9' },
  pickerBadgeText: { fontSize: 11.5, fontWeight: '600', color: '#555753' },
  pickerClose: { width: 30, height: 30, borderRadius: 15, backgroundColor: '#F4F4F2', alignItems: 'center', justifyContent: 'center' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 46, paddingHorizontal: 14, borderRadius: 14, backgroundColor: '#F4F4F6', marginBottom: 6 },
  searchInput: { flex: 1, height: '100%', fontSize: 14.5, color: '#141518', outlineStyle: 'none' } as object,
  pickerList: { paddingVertical: 4 },
  pickerEmpty: { textAlign: 'center', color: '#8A8B87', fontSize: 13.5, paddingVertical: 28 },
  pickerLoading: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8, paddingVertical: 24 },
  pickerLoadingText: { color: '#555753', fontSize: 14 },
  pickerErrorBox: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, marginBottom: 8, borderRadius: 14, backgroundColor: '#F5F5F3' },
  pickerFooter: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#E6E6E3', paddingTop: 12 },
  sheetPickerFooter: { gap: 8 },
  sheetCountText: { fontSize: 12.5, color: '#8A8A8A' },
  sheetActionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  sheetActionBtn: { minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, borderRadius: 999, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E6E6E8' },
  sheetActionText: { fontSize: 13.5, fontWeight: '500', color: '#111111' },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 4, paddingVertical: 12, minHeight: 54, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#EDEDEF' },
  menuRowOn: {},
  menuRowPressed: { opacity: 0.55 },
  menuLabel: { fontSize: 15, fontWeight: '500', color: '#111111', letterSpacing: -0.2 },
  menuLabelOn: { fontWeight: '600' },
  menuHint: { fontSize: 12.5, color: '#8A8A8A', marginTop: 2, lineHeight: 17 },
  check: { width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, borderColor: '#D4D5D1', alignItems: 'center', justifyContent: 'center' },
  checkOn: { backgroundColor: '#25262B', borderColor: '#25262B' },
  changeApp: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, alignSelf: 'center', marginTop: 14, paddingVertical: 10, paddingHorizontal: 16 },
  changeAppText: { fontSize: 14, color: '#25262B', fontWeight: '600' },
  row: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 9 },
  note: { fontSize: 12.5, color: '#8A8B87', paddingHorizontal: 4 },
  account: {
    flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 18,
    backgroundColor: '#F4F4F6', borderWidth: 1.5, borderColor: 'transparent', marginBottom: 8,
  },
  accountSelected: { borderColor: '#25262B', backgroundColor: '#FFFFFF' },
  accountDisabled: { opacity: 0.6 },
  avatar: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#25262B', alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  accountName: { color: '#141518', fontSize: 14, fontWeight: '600' },
  accountEmail: { color: '#7A7C76', fontSize: 12.5, marginTop: 1 },
  warning: { color: '#A86510', fontSize: 11.5, fontWeight: '600', marginTop: 3 },
  addAccount: {
    flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 18,
    borderWidth: 1.5, borderColor: '#E4E4E7', borderStyle: 'dashed',
  },
  addIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#F1F1F3', alignItems: 'center', justifyContent: 'center' },
  googleBtn: {
    height: 48, marginTop: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    borderRadius: 24, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E4E7',
  },
  googleBtnText: { fontSize: 14.5, fontWeight: '600', color: '#111111', letterSpacing: -0.2 },
  addText: { fontSize: 13.5, fontWeight: '600', color: '#141518' },
  connectDisabled: { opacity: 0.5 },
  reauthBanner: { backgroundColor: '#F5F5F3', borderRadius: 16, gap: 8, marginTop: 10, padding: 12 },
  reauthText: { color: '#555753', fontSize: 14, lineHeight: 20 },
  reauthBtn: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 44, paddingHorizontal: 14, backgroundColor: '#25262B', borderRadius: 22 },
  reauthBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
  message: { color: '#21825B', fontSize: 12, lineHeight: 17, marginTop: 10, marginLeft: 4 },
  error: { color: '#B42318', fontSize: 12.5, lineHeight: 18 },
  field: { paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E3E3E6' },
  fieldOpen: { zIndex: 30 },
  errorRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8, marginHorizontal: 4 },
  retry: { fontSize: 13, fontWeight: '600', color: '#141518' },
  fieldLabel: { fontSize: 12.5, fontWeight: '400', color: '#8A8A8A', marginBottom: 4 },
  fieldHeaderRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
  radioBox: {},
  radioOption: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#F0F0F0' },
  radioOptionOn: {},
  radioOuter: { width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: '#CFCFD4', alignItems: 'center', justifyContent: 'center' },
  radioOuterOn: { borderColor: '#2F6BEA' },
  radioInner: { width: 12, height: 12, borderRadius: 6, backgroundColor: '#2F6BEA' },
  radioLabel: { fontSize: 15, fontWeight: '400', color: '#111111' },
  radioLabelOn: { fontWeight: '600' },
  columnsSection: { paddingTop: 18 },
  columnsHeader: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 22 },
  columnsTitle: { color: '#111111', fontSize: 16.5, fontWeight: '600', letterSpacing: -0.3 },
  refreshFieldsBtn: { minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },
  refreshFieldsText: { fontSize: 13.5, fontWeight: '600', color: '#111111' },
  columnsLoading: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  emptyHeadersBox: { gap: 4, borderRadius: 14, backgroundColor: '#F4F4F6', padding: 14, marginTop: 12 },
  emptyHeadersTitle: { color: '#111111', fontSize: 14.5, fontWeight: '600' },
  colSubHint: { color: '#8A8A8A', fontSize: 13.5, fontWeight: '400' },
  colInputWrap: { flexDirection: 'row', alignItems: 'center', minHeight: 50, gap: 4, paddingLeft: 2, paddingRight: 4, borderRadius: 14, borderWidth: 1.5, borderColor: 'transparent', backgroundColor: '#F4F4F6' },
  colInputWrapFocused: { backgroundColor: '#FFFFFF', borderColor: '#2F6BEA' },
  colInput: { flex: 1, minWidth: 0, minHeight: 44, paddingHorizontal: 12, fontSize: 15, color: '#111111', outlineStyle: 'none' } as object,
  insertBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E6E6E8' },
  insertBtnActive: { backgroundColor: '#2F6BEA', borderColor: '#2F6BEA' },
  input: {
    minHeight: 32, paddingVertical: 4, fontSize: 15, fontWeight: '500', color: '#111111',
    backgroundColor: 'transparent', outlineStyle: 'none',
  } as object,
  inputFocused: {},
  inputMultiline: { minHeight: 64, textAlignVertical: 'top' },
  choiceWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  choice: { paddingVertical: 11, paddingHorizontal: 18, borderRadius: 999, backgroundColor: '#F1F1F3' },
  choiceSelected: { backgroundColor: '#25262B' },
  choiceText: { fontSize: 14, color: '#25262B', fontWeight: '600' },
  choiceTextSelected: { color: '#FFFFFF' },
  loadChoices: { flexDirection: 'row', alignItems: 'center', gap: 7, alignSelf: 'flex-start', paddingVertical: 7, paddingHorizontal: 4, marginBottom: 8 },
  loadChoicesText: { fontSize: 13, color: '#141518', fontWeight: '600' },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 4 },
  toggle: { width: 46, height: 28, borderRadius: 14, backgroundColor: '#E3E3E0', padding: 3 },
  toggleOn: { backgroundColor: '#141518' },
  knob: { width: 22, height: 22, borderRadius: 11, backgroundColor: '#FFFFFF' },
  knobOn: { transform: [{ translateX: 18 }] },
  selectText: { fontSize: 14, color: '#141518', fontWeight: '500' },
  mapHint: { fontSize: 12.5, color: '#8A8A8A', fontWeight: '500', marginTop: 12, marginBottom: 8 },
  mapEmpty: { color: '#555753', fontSize: 14, lineHeight: 20, marginTop: 8 },
  fGroup: { gap: 18 },
  fRow: { gap: 6 },
  fLabel: { fontSize: 14, fontWeight: '600', color: '#111827' },
  fBox: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 46, paddingLeft: 14, paddingRight: 8, paddingVertical: 4, borderRadius: 10, borderWidth: 1, borderColor: '#D1D5DB', backgroundColor: '#FFFFFF' },
  fBoxFocused: { borderColor: '#2F6BEA', borderWidth: 1.5 },
  fInput: { flex: 1, minWidth: 0, minHeight: 34, maxHeight: 120, paddingVertical: 6, fontSize: 15, fontWeight: '400', color: '#111827', backgroundColor: 'transparent', outlineStyle: 'none' } as object,
  fInputMulti: { minHeight: 64, textAlignVertical: 'top' },
  fPlus: { width: 30, height: 30, borderRadius: 8, backgroundColor: '#EEF3FE', alignItems: 'center', justifyContent: 'center' },
  fPlusOn: { backgroundColor: '#2F6BEA' },
  fHint: { fontSize: 13, color: '#6B7280', lineHeight: 18 },
  varList: { marginTop: 2, borderRadius: 10, borderWidth: 1, borderColor: '#E5E7EB', backgroundColor: '#F9FAFB', overflow: 'hidden' },
  varListTitle: { fontSize: 12, fontWeight: '600', color: '#6B7280', paddingHorizontal: 14, paddingTop: 10, paddingBottom: 6 },
  varScroll: { maxHeight: 220 },
  varRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 10 },
  varRowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#E5E7EB' },
  varRowPressed: { backgroundColor: '#EEF3FE' },
  varLabel: { fontSize: 14, fontWeight: '500', color: '#111827' },
  varSample: { fontSize: 12, color: '#6B7280', marginTop: 1 },
  chip: { maxWidth: 230, height: 32, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 16, backgroundColor: '#FFFFFF' },
  chipLabel: { fontSize: 13, fontWeight: '500', color: '#111111' },
  chipSample: { fontSize: 11, color: '#8A8A8A' },
  empty: { alignItems: 'center', paddingVertical: 18, paddingHorizontal: 16 },
  emptyIcon: { width: 42, height: 42, borderRadius: 21, backgroundColor: '#F5F5F3', alignItems: 'center', justifyContent: 'center' },
  emptyTitle: { marginTop: 10, fontSize: 15, fontWeight: '700', color: '#141518', letterSpacing: -0.3 },
  emptyText: { marginTop: 6, fontSize: 13, lineHeight: 19, color: '#8A8B87', textAlign: 'center' },
  testCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 18, backgroundColor: '#F4F4F6' },
  testIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#25262B', alignItems: 'center', justifyContent: 'center' },
  result: { marginTop: 14, borderRadius: 18, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#EDEDF0', paddingHorizontal: 18, paddingVertical: 14 },
  resultHead: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  statusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#21A36B' },
  statusDotWarn: { backgroundColor: '#E0A100' },
  resultTitle: { fontSize: 13.5, fontWeight: '700', color: '#141518' },
  resultRow: { paddingVertical: 9, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#E8E8E5' },
  resultKey: { fontSize: 11.5, fontWeight: '600', color: '#8A8B87' },
  resultValue: { fontSize: 13, color: '#141518', marginTop: 2 },
  footer: { paddingTop: 12 },
  // Large dark pill, like the reference's main action.
  primaryBtn: { height: 56, borderRadius: 28, backgroundColor: '#25262B', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  primaryDisabled: { backgroundColor: '#F1F1F3' },
  primaryText: { color: '#FFFFFF', fontSize: 16, fontWeight: '600', letterSpacing: -0.2 },
  primaryTextDisabled: { color: '#9A9BA1' },
  secondaryBtn: { height: 54, paddingHorizontal: 26, borderRadius: 27, backgroundColor: '#F1F1F3', alignItems: 'center', justifyContent: 'center' },
  secondaryText: { color: '#25262B', fontSize: 15, fontWeight: '600' },
});
