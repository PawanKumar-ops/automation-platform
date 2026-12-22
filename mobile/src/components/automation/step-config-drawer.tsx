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
import type { StepIssue } from '@/components/automation/step-status';
import { cached, invalidateCached, peekCached } from '@/auth/request-cache';
import { useAuth } from '@/auth/auth-context';
import * as SecureStore from 'expo-secure-store';
import Svg, { Path } from 'react-native-svg';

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

const PAGES = ['Event', 'Configure', 'Test'] as const;

export function StepConfigDrawer({ app, role, stepNumber, value, issue, sources, anim, onChange, onClose, onChangeApp }: Props) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [page, setPage] = useState(0);
  const [catalog, setCatalog] = useState<IntegrationApp | null | undefined>(undefined);
  const [catalogError, setCatalogError] = useState('');
  const slide = useRef(new Animated.Value(1)).current;
  // Pull the top of the sheet down to dismiss, like the other drawers.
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
  const [menu, setMenu] = useState<'event' | 'account' | null>(null);
  const [fieldMenu, setFieldMenu] = useState<string | null>(null);
  const [picker, setPickerState] = useState<PickerEntry | null>(null);
  const pickerSlide = useRef(new Animated.Value(0)).current;
  const setPicker = useCallback((entry: PickerEntry | null, id: string) => {
    setPickerState((current) => (entry ? entry : current?.id === id ? null : current));
  }, []);
  const pickerOpen = Boolean(picker);
  useEffect(() => {
    pickerSlide.setValue(0);
    Animated.timing(pickerSlide, { toValue: 1, duration: 240, easing: Easing.bezier(0.22, 1, 0.36, 1), useNativeDriver: Platform.OS !== 'web' }).start();
  }, [pickerOpen, pickerSlide]);
  // Separates the fixed top from content once a page scrolls under it.
  const [scrolled, setScrolled] = useState(false);
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const next = event.nativeEvent.contentOffset.y > 4;
    if (next !== scrolled) setScrolled(next);
  };
  const toggleMenu = (next: 'event' | 'account') => setMenu((current) => (current === next ? null : next));

  // Phone back: close an open dropdown first, otherwise close the drawer.
  const backRef = useRef(() => true);
  backRef.current = () => {
    if (picker) picker.onClose();
    else if (menu) setMenu(null);
    else if (fieldMenu) setFieldMenu(null);
    else if (page > 0) goTo(page - 1);
    else onClose();
    return true;
  };
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => backRef.current());
    return () => sub.remove();
  }, []);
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
  const missingRequired = operation?.inputFields.some((field) => field.required && isBlank(value.input[field.key])) ?? true;
  const needsAccount = catalog?.auth.type === 'oauth2';
  const eventReady = Boolean(operation) && (!needsAccount || Boolean(value.connectionId));
  const ready = eventReady && !missingRequired;
  const canContinue = page === 0 ? eventReady : page === 1 ? ready : true;

  const update = (patch: Partial<StepDraft>) => onChange({ ...value, ...patch }, (patch.operation ? operations.find((item) => item.key === patch.operation) : operation)?.name);

  const goTo = (next: number) => {
    direction.current = next > page ? 1 : -1;
    setScrolled(false);
    setMenu(null);
    setFieldMenu(null);
    slide.setValue(0);
    setPage(next);
    Animated.spring(slide, { toValue: 1, damping: 24, stiffness: 260, mass: 0.8, useNativeDriver: Platform.OS !== 'web' }).start();
  };
  const primary = () => (page < PAGES.length - 1 ? goTo(page + 1) : onClose());

  const translateY = anim.interpolate({ inputRange: [0, 1], outputRange: [height, 0] });
  // Same scrim and fade as the app picker drawer.
  const scrimOpacity = anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.42] });
  const sheetOpacity = anim.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0.96, 1, 1] });
  const pageStyle = {
    opacity: slide,
    transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [28 * direction.current, 0] }) }],
  };

  const roleWord = role === 'trigger' ? 'Trigger' : 'Action';

  return <PickerContext.Provider value={setPicker}><View style={styles.layer}>
    <Animated.View style={[styles.scrim, { opacity: scrimOpacity }]}><Pressable accessibilityLabel="Close configuration" onPress={onClose} style={{ flex: 1 }} /></Animated.View>
    {/* Outer frame moves the sheet; the inner card clips content, so the badge can overhang the top edge. */}
    <Animated.View style={[styles.drawerFrame, { bottom: Math.max(insets.bottom, 8), opacity: sheetOpacity, transform: [{ translateY }, { translateY: drag }] }]}>
    <View style={styles.drawer}>
      {picker ? <Animated.View style={{ flex: 1, opacity: pickerSlide, transform: [{ translateX: pickerSlide.interpolate({ inputRange: [0, 1], outputRange: [24, 0] }) }] }}>
        <View {...dragPan.panHandlers} style={styles.grabberArea} />
        <PickerPage entry={picker} key={picker.id} />
      </Animated.View> : null}
      {/* Kept mounted (only hidden) while picking so field state survives. */}
      <Animated.View style={[{ flex: 1 }, picker ? { display: 'none' } : { opacity: pickerSlide, transform: [{ translateX: pickerSlide.interpolate({ inputRange: [0, 1], outputRange: [-24, 0] }) }] }]}>
      <View {...dragPan.panHandlers} style={[styles.head, scrolled && styles.headScrolled]}>
      <View style={styles.topBar}>
        {page > 0 ? <Pressable accessibilityLabel="Back" hitSlop={8} onPress={() => goTo(page - 1)} style={({ pressed }) => [styles.roundBtn, pressed && styles.pressed]}>
          <IconifyIcon color="#141518" name="lucide:chevron-left" size={20} />
        </Pressable> : <View style={styles.roundSpacer} />}
        <View accessibilityLabel={`Workflow step ${stepNumber}, page ${page + 1} of 3`} style={styles.progress}>
          {PAGES.map((label, index) => <View key={label} style={[styles.progressBar, index <= page && styles.progressBarOn, index === page && styles.progressBarCurrent]} />)}
        </View>
        <View style={styles.roundSpacer} />
      </View>
      {catalog === null ? <Text style={[styles.title, { textAlign: 'center', marginTop: 8 }]}>{app.label} isn’t supported yet</Text> : null}
      </View>

      {catalog === undefined && !catalogError ? <View style={styles.center}><ActivityIndicator color="#141518" /></View> : null}
      {catalogError ? <View style={styles.center}><Text style={[styles.error, { textAlign: 'center' }]}>{catalogError}</Text></View> : null}
      {catalog === null ? <View style={styles.center}>
        <Text style={[styles.hint, { textAlign: 'center' }]}>Gmail, Google Sheets, Google Calendar, Google Drive and Google Forms are available today.</Text>
        <Pressable accessibilityRole="button" onPress={onChangeApp} style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}>
          <Text style={styles.secondaryText}>Choose another app</Text>
        </Pressable>
      </View> : null}

      {catalog ? <Animated.View style={[{ flex: 1 }, pageStyle]}>
        {page === 0 ? <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" onScroll={onScroll} scrollEventThrottle={32} showsVerticalScrollIndicator={false}>
          <SectionLabel text={role === 'trigger' ? 'Trigger event' : 'Action event'} />
          <Dropdown
            onToggle={() => toggleMenu('event')}
            open={menu === 'event'}
            placeholder={role === 'trigger' ? 'Choose a trigger event' : 'Choose an action'}
            sheetTitle={role === 'trigger' ? 'Trigger event' : 'Action'}
            title={operation?.name}>
            {operations.map((item) => <MenuRow key={item.key} hint={item.description} label={item.name} selected={item.key === value.operation}
              onPress={() => {
                if (item.key !== value.operation) update({ operation: item.key, input: defaults(item.inputFields), sample: item.sample });
                // Guide straight to the next choice.
                setMenu(null);
              }} />)}
          </Dropdown>
          {needsAccount && catalog.auth.type === 'oauth2' ? <>
            <SectionLabel text={`${catalog.name} account`} />
            <AccountPicker appKey={catalog.key} appName={catalog.name} open={menu === 'account'} provider={catalog.auth.provider}
              value={value.connectionId} onToggle={() => toggleMenu('account')}
              onChange={(connectionId) => {
                if (catalog.key === 'google_sheets' && value.connectionId && connectionId && value.connectionId !== connectionId) {
                  update({
                    connectionId,
                    input: {
                      driveId: 'my_drive',
                      useSpreadsheetTimezone: true,
                      values: {},
                    },
                  });
                } else {
                  update({ connectionId });
                }
                setMenu(null);
              }} />
          </> : null}
        </ScrollView> : null}

        {page === 1 && operation ? <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" onScroll={onScroll} scrollEventThrottle={32} showsVerticalScrollIndicator={false}>
          {catalog.key === 'google_sheets' && operation.key === 'append_row' ? (
            <GoogleSheetsAppendRowConfig
              connectionId={value.connectionId}
              input={value.input}
              onPatchInput={(patch) => update({ input: { ...value.input, ...patch } })}
              onToggleMenu={(key) => setFieldMenu(key)}
              openMenu={fieldMenu}
              sources={sources}
            />
          ) : operation.inputFields.filter((field) => !field.hidden).length === 0 ? <View style={styles.empty}>
            <View style={styles.emptyIcon}><IconifyIcon color="#21825B" name="lucide:check" size={20} /></View>
            <Text style={styles.emptyTitle}>Nothing to configure</Text>
            <Text style={styles.emptyText}>This {roleWord.toLowerCase()} works as is. Continue to test it.</Text>
          </View> : operation.inputFields.filter((field) => !field.hidden).map((field) => <FieldInput key={field.key} appKey={catalog.key} field={field} connectionId={value.connectionId} input={value.input}
            sources={role === 'action' ? sources : []} value={value.input[field.key]} onChange={(next) => update({ input: { ...value.input, [field.key]: next } })}
            open={fieldMenu === field.key} onToggle={() => setFieldMenu((current) => (current === field.key ? null : field.key))} />)}
        </ScrollView> : null}

        {page === 2 ? <TestPanel app={catalog} onScroll={onScroll} role={role} draft={value} ready={ready} onSample={(sample) => update({ sample })} /> : null}
      </Animated.View> : null}

      {catalog ? <View style={styles.footer}>
        {issue && page < 2 ? <View accessibilityLabel={`${issue.title}. ${issue.detail}`} accessibilityRole="alert" style={styles.issue}>
          <View style={{ marginTop: 1.5 }}><IconifyIcon color={issue.level === 'error' ? '#E5484D' : '#E29A06'} name="lucide:circle-alert" size={14} /></View>
          <Text style={[styles.issueText, issue.level === 'warning' && styles.issueTextWarn]}>{issue.detail}</Text>
        </View> : null}
        <Pressable accessibilityRole="button" disabled={!canContinue} onPress={primary}
          style={({ pressed }) => [styles.primaryBtn, !canContinue && styles.primaryDisabled, pressed && canContinue && styles.pressed]}>
          <Text style={[styles.primaryText, !canContinue && styles.primaryTextDisabled]}>
            {page === 2 ? 'Done' : canContinue ? 'Continue' : page === 0 ? (operation ? 'Choose an account' : 'Choose an event') : 'Fill in the required fields'}
          </Text>
          {canContinue ? <IconifyIcon color="#FFFFFF" name={page === 2 ? 'lucide:check' : 'lucide:arrow-right'} size={17} /> : null}
        </Pressable>
      </View> : null}
      </Animated.View>
    </View>
    <View {...dragPan.panHandlers} accessibilityLabel={app.label} style={styles.appBadge}>
      {/* Smooth hill with concave shoulders so it flows out of the card's top edge. */}
      <Svg height={BADGE_H + 1} style={StyleSheet.absoluteFill} viewBox={`0 0 ${BADGE_W} ${BADGE_H + 1}`} width={BADGE_W}>
        <Path d={`M0 ${BADGE_H + 1} L0 ${BADGE_H} C40 ${BADGE_H} 44 0 ${BADGE_W / 2} 0 C${BADGE_W - 44} 0 ${BADGE_W - 40} ${BADGE_H} ${BADGE_W} ${BADGE_H} L${BADGE_W} ${BADGE_H + 1} Z`} fill="#FFFFFF" />
      </Svg>
      <IconifyIcon name={app.icon} size={30} />
    </View>
    </Animated.View>
  </View></PickerContext.Provider>;
}

function SectionLabel({ text }: { text: string }) {
  return <Text style={styles.label}>{text}</Text>;
}

const BADGE_W = 156;
const BADGE_H = 30;

const SEARCH_THRESHOLD = 8;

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
  title, subtitle, placeholder, leading, open, onToggle, disabled, children, sheetTitle,
  badge, searchable, searchQuery, onSearchChange, searchPlaceholder, loading, error, onRetry, emptyText, footer, stateKey,
}: {
  title?: string; subtitle?: string; placeholder: string; leading?: ReactNode; open: boolean;
  onToggle: () => void; disabled?: boolean; children: ReactNode; sheetTitle?: string;
  badge?: string; searchable?: boolean; searchQuery?: string; onSearchChange?: (text: string) => void;
  searchPlaceholder?: string; loading?: boolean; error?: string; onRetry?: () => void;
  emptyText?: string; footer?: ReactNode; stateKey?: string;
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

function Avatar({ text, uri }: { text: string; uri?: string }) {
  const [failed, setFailed] = useState(false);
  if (uri && !failed) return <Image accessibilityIgnoresInvertColors contentFit="cover" onError={() => setFailed(true)} source={{ uri }} style={styles.avatar} transition={120} />;
  return <View style={styles.avatar}><Text style={styles.avatarText}>{text.slice(0, 1).toUpperCase()}</Text></View>;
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
    <Dropdown
      disabled={loading}
      leading={selected ? <Avatar text={selected.displayName || selected.accountEmail} uri={selected.avatarUrl} /> : <View style={styles.addIcon}>
        {loading ? <ActivityIndicator color="#141518" size="small" /> : <IconifyIcon color="#6B6D68" name="lucide:user-round" size={16} />}
      </View>}
      onToggle={onToggle}
      open={open}
      placeholder={loading ? 'Loading accounts…' : accounts.length ? 'Choose an account' : `Connect a ${appName} account`}
      sheetTitle={`${appName} account`}
      subtitle={selected?.displayName ? selected.accountEmail : undefined}
      title={selected ? selected.displayName || selected.accountEmail : undefined}>
      {accounts.map((account) => {
        const authorized = account.authorizedApps.includes(appKey);
        const revoked = account.status === 'REVOKED' || account.status === 'ERROR';
        const needsReconnect = !authorized || revoked;
        return <MenuRow key={account.id} disabled={busy} hint={account.displayName ? account.accountEmail : undefined}
          label={account.displayName || account.accountEmail} leading={<Avatar text={account.displayName || account.accountEmail} uri={account.avatarUrl} />}
          onPress={() => {
            if (needsReconnect) void connect(account.id);
            else choose(account.id);
          }}
          selected={value === account.id}
          warning={!authorized ? `Needs ${appName} permissions — tap to grant access` : revoked ? 'Access revoked — tap to reconnect' : undefined} />;
      })}
      <GoogleConnectButton busy={busy} label={busy ? 'Waiting for Google…' : accounts.length ? 'Connect another account' : `Connect ${appName}`}
        onPress={() => void connect()} />
    </Dropdown>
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
  return <View>
    <Text style={styles.mapHint}>Insert data from earlier steps</Text>
    <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
      {chips.map((chip) => <Pressable key={chip.token} onPress={() => onInsert(chip.token)} style={styles.chip}>
        <Text numberOfLines={1} style={styles.chipLabel}>{chip.label}</Text>
        {chip.sample ? <Text numberOfLines={1} style={styles.chipSample}>{chip.sample}</Text> : null}
      </Pressable>)}
    </ScrollView>
  </View>;
}

function GoogleSheetsAppendRowConfig({ connectionId, input, sources, onPatchInput, openMenu, onToggleMenu }: {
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
  const done = { driveId: Boolean(connectionId), spreadsheetId: Boolean(spreadsheetId), sheetName: Boolean(sheetName) };
  const filledCount = columns.filter((col) => {
    const raw = valuesObj[col.key] ?? (col.emptyHeader ? undefined : valuesObj[col.name]);
    return raw !== undefined && raw !== null && String(raw).trim() !== '';
  }).length;

  const updateColumnValue = (colKey: string, val: string) => {
    const next = { ...valuesObj, [colKey]: val };
    onPatchInput({ values: next });
  };

  return <View style={styles.shRoot}>
    <Text style={styles.shSectionTitle}>Destination</Text>
    <View style={styles.shCard}>
    <View style={[styles.shField, openMenu === 'driveId' && styles.fieldOpen]}>
      <View style={styles.shFieldHead}>
        <View style={[styles.shStep, done.driveId && styles.shStepDone]}>
          {done.driveId ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={12} /> : <Text style={styles.shStepText}>1</Text>}
        </View>
        <Text style={styles.shFieldLabel}>Drive</Text>
      </View>
      <Text style={styles.shFieldHint}>Where your spreadsheet is stored.</Text>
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
    </View>
    <View style={[styles.shField, openMenu === 'spreadsheetId' && styles.fieldOpen]}>
      <View style={styles.shFieldHead}>
        <View style={[styles.shStep, done.spreadsheetId && styles.shStepDone]}>
          {done.spreadsheetId ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={12} /> : <Text style={styles.shStepText}>2</Text>}
        </View>
        <Text style={styles.shFieldLabel}>Spreadsheet<Text style={styles.required}> *</Text></Text>
      </View>
      <Text style={styles.shFieldHint}>The file new rows are added to.</Text>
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
        stateKey={`sheets:${spreadsheets.length}:${nextPageToken ?? ''}:${loadingMoreSheets}:${spreadsheetId ?? ''}`}
        subtitle={spreadsheetId ? `ID: ${spreadsheetId}` : undefined}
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
    </View>
    <View style={[styles.shField, styles.shFieldLast, openMenu === 'sheetName' && styles.fieldOpen]}>
      <View style={styles.shFieldHead}>
        <View style={[styles.shStep, done.sheetName && styles.shStepDone]}>
          {done.sheetName ? <IconifyIcon color="#FFFFFF" name="lucide:check" size={12} /> : <Text style={styles.shStepText}>3</Text>}
        </View>
        <Text style={styles.shFieldLabel}>Worksheet<Text style={styles.required}> *</Text></Text>
      </View>
      <Text style={styles.shFieldHint}>The tab inside the spreadsheet.</Text>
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
    </View>

    <View style={styles.shSectionHead}>
      <View style={{ flex: 1 }}>
        <Text style={styles.shSectionTitle}>Row data</Text>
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
      <View style={styles.shEmptyIcon}><IconifyIcon color="#0F9D58" name="lucide:table-2" size={20} /></View>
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
      {columns.length ? <View style={styles.shRows}>
        {columns.map((col, i) => {
          const rawVal = valuesObj[col.key] ?? (col.emptyHeader ? undefined : valuesObj[col.name]);
          const colText = rawVal === undefined || rawVal === null ? '' : typeof rawVal === 'string' ? rawVal : String(rawVal);
          const isFocused = activeCol === col.key;
          const showChips = isFocused || pickerCol === col.key;
          const filled = colText.trim() !== '';
          const mapped = colText.includes('{{');
          return <View key={`${col.index}:${col.key}`} style={[styles.shRow, i === columns.length - 1 && styles.shRowLast]}>
            <View style={styles.shRowHead}>
              <View style={[styles.shCol, filled && styles.shColOn]}><Text style={[styles.shColText, filled && styles.shColTextOn]}>{col.columnLetter}</Text></View>
              <Text numberOfLines={1} style={[styles.shRowName, col.emptyHeader && styles.shRowNameMuted]}>{col.emptyHeader ? 'Untitled column' : col.name}</Text>
              {mapped ? <View style={styles.shTag}><IconifyIcon color="#2F6BEA" name="lucide:braces" size={11} /><Text style={styles.shTagText}>Mapped</Text></View> : null}
            </View>
            <View style={[styles.shInputWrap, isFocused && styles.shInputWrapFocused]}>
              <TextInput
                accessibilityLabel={`Value for column ${col.columnLetter}, ${col.name}`}
                autoCapitalize="none"
                autoCorrect={false}
                multiline
                onBlur={() => setTimeout(() => setActiveCol((cur) => (cur === col.key ? null : cur)), 150)}
                onChangeText={(next) => updateColumnValue(col.key, next)}
                onFocus={() => setActiveCol(col.key)}
                placeholder="Type a value or insert data"
                placeholderTextColor="#A0A0A6"
                style={styles.shInput}
                value={colText}
              />
              <Pressable
                accessibilityLabel={`Insert data into ${col.name}`}
                accessibilityRole="button"
                hitSlop={6}
                onPress={() => setPickerCol((cur) => (cur === col.key ? null : col.key))}
                style={({ pressed }) => [styles.shInsert, pickerCol === col.key && styles.shInsertOn, pressed && styles.pressed]}>
                <IconifyIcon color={pickerCol === col.key ? '#FFFFFF' : '#2F6BEA'} name="lucide:plus" size={16} />
              </Pressable>
            </View>
            {showChips ? <VariableChips chips={chips} onInsert={(token) => updateColumnValue(col.key, `${colText}${token}`)} /> : null}
          </View>;
        })}
      </View> : null}
    </>}
  </View>;
}

function FieldInput({ appKey, field, value, input, connectionId, sources, onChange, open = false, onToggle }: {
  appKey: string; field: FieldDefinition; value: unknown; input: Record<string, unknown>; connectionId?: string;
  sources: MappingSource[]; onChange: (value: unknown) => void; open?: boolean; onToggle?: () => void;
}) {
  const [focused, setFocused] = useState(false);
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

  return <View style={[styles.field, open && styles.fieldOpen]}>
    <Text style={styles.fieldLabel}>{field.label}{field.required ? <Text style={styles.required}> *</Text> : null}</Text>
    {field.helpText ? <Text style={styles.hint}>{field.helpText}</Text> : null}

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
      {field.type === 'select' ? null : <TextInput
        accessibilityLabel={field.label}
        autoCapitalize="none"
        autoCorrect={false}
        multiline={field.type === 'text' || field.type === 'json'}
        onBlur={() => setTimeout(() => setFocused(false), 150)}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        placeholder={field.placeholder ?? ''}
        placeholderTextColor="#A4A6A0"
        keyboardType={field.type === 'number' ? 'numeric' : field.type === 'email' ? 'email-address' : 'default'}
        style={[styles.input, (field.type === 'text' || field.type === 'json') && styles.inputMultiline, focused && styles.inputFocused]}
        value={text}
      />}
    </>}

    {focused && chips.length ? <VariableChips chips={chips} onInsert={(token) => onChange(`${text}${token}`)} /> : null}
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
  shRoot: { paddingTop: 6 },
  shSectionHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 26, marginBottom: 12 },
  shSectionTitle: { fontSize: 17, fontWeight: '700', color: '#111111', letterSpacing: -0.4, marginBottom: 2 },
  shSectionSub: { fontSize: 13, color: '#8A8A8A', marginTop: 2 },
  shCard: { marginTop: 10, borderRadius: 22, borderWidth: 1, borderColor: '#E8E8EC', backgroundColor: '#FFFFFF', paddingHorizontal: 14 },
  shField: { paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E4E4E7' },
  shFieldLast: { borderBottomWidth: 0 },
  shFieldHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  shStep: { width: 22, height: 22, borderRadius: 11, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#DCDCE0', alignItems: 'center', justifyContent: 'center' },
  shStepDone: { backgroundColor: '#0F9D58', borderColor: '#0F9D58' },
  shStepText: { fontSize: 11.5, fontWeight: '700', color: '#6E6E73' },
  shFieldLabel: { fontSize: 15, fontWeight: '600', color: '#111111', letterSpacing: -0.2 },
  shFieldHint: { fontSize: 12.5, color: '#8A8A8A', marginTop: 3, marginBottom: 10, marginLeft: 32 },
  shRefresh: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 36, paddingHorizontal: 12, borderRadius: 18, backgroundColor: '#F4F4F6' },
  shRefreshText: { fontSize: 13, fontWeight: '600', color: '#111111' },
  shEmpty: { alignItems: 'center', gap: 6, paddingVertical: 26, paddingHorizontal: 20, borderRadius: 22, borderWidth: 1.5, borderStyle: 'dashed', borderColor: '#E1E1E5' },
  shEmptyIcon: { width: 44, height: 44, borderRadius: 14, backgroundColor: '#F4F4F6', alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  shEmptyTitle: { fontSize: 15, fontWeight: '600', color: '#111111' },
  shEmptyText: { fontSize: 13, lineHeight: 18, color: '#8A8A8A', textAlign: 'center' },
  shRows: { borderRadius: 22, borderWidth: 1, borderColor: '#E8E8EC', backgroundColor: '#FFFFFF', paddingHorizontal: 14 },
  shRow: { paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#ECECEF' },
  shRowLast: { borderBottomWidth: 0 },
  shRowHead: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 },
  shCol: { minWidth: 26, height: 26, paddingHorizontal: 6, borderRadius: 8, backgroundColor: '#F1F1F3', alignItems: 'center', justifyContent: 'center' },
  shColOn: { backgroundColor: '#E6F4EA' },
  shColText: { fontSize: 12, fontWeight: '700', color: '#6E6E73', fontVariant: ['tabular-nums'] },
  shColTextOn: { color: '#0F7A45' },
  shRowName: { flex: 1, fontSize: 15, fontWeight: '600', color: '#111111', letterSpacing: -0.2 },
  shRowNameMuted: { color: '#8A8A8A', fontStyle: 'italic' },
  shTag: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, height: 22, borderRadius: 11, backgroundColor: '#EEF3FE' },
  shTagText: { fontSize: 11.5, fontWeight: '600', color: '#2F6BEA' },
  shInputWrap: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, minHeight: 48, padding: 4, paddingLeft: 12, borderRadius: 14, backgroundColor: '#F7F7F8', borderWidth: 1.5, borderColor: 'transparent' },
  shInputWrapFocused: { backgroundColor: '#FFFFFF', borderColor: '#2F6BEA' },
  shInput: { flex: 1, minWidth: 0, minHeight: 38, maxHeight: 120, paddingTop: 10, paddingBottom: 8, fontSize: 15, color: '#111111', outlineStyle: 'none' } as object,
  shInsert: { width: 38, height: 38, borderRadius: 11, backgroundColor: '#EEF3FE', alignItems: 'center', justifyContent: 'center' },
  shInsertOn: { backgroundColor: '#2F6BEA' },
  layer: { ...StyleSheet.absoluteFill, zIndex: 100, elevation: 100 } as object,
  scrim: { ...StyleSheet.absoluteFill, backgroundColor: '#0E0F11' } as object,
  drawerFrame: { position: 'absolute', left: 8, right: 8, bottom: 8, height: '72%' },
  drawer: {
    // Floating card inset from the screen edges, rounded on every corner.
    flex: 1, paddingBottom: 18,
    borderRadius: 40, borderCurve: 'continuous', backgroundColor: '#FFFFFF',
    paddingHorizontal: 20, overflow: 'hidden',
    boxShadow: '0 12px 40px rgba(16,17,20,0.16)',
  } as object,
  grabberArea: { marginHorizontal: -20, height: 44 },
  appBadge: {
    position: 'absolute', top: -BADGE_H, alignSelf: 'center', width: BADGE_W, height: BADGE_H + 1,
    alignItems: 'center', paddingTop: 10,
  },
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
  hint: { color: '#8A8A8A', fontSize: 13.5, lineHeight: 19, marginBottom: 10 },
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
    height: 50, flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 14, paddingRight: 12,
    borderRadius: 14, backgroundColor: '#F4F4F6', borderWidth: 1.5, borderColor: 'transparent',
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
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 2, paddingVertical: 8, minHeight: 52, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#F0F0F0' },
  menuRowOn: {},
  menuRowPressed: { opacity: 0.55 },
  menuLabel: { fontSize: 15, fontWeight: '400', color: '#111111', letterSpacing: -0.1 },
  menuLabelOn: { fontWeight: '600' },
  menuHint: { fontSize: 12, color: '#8A8A8A', marginTop: 1, lineHeight: 16 },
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
    height: 52, marginTop: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    borderRadius: 26, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#DADCE0',
  },
  googleBtnText: { fontSize: 15, fontWeight: '600', color: '#25262B', letterSpacing: -0.2 },
  addText: { fontSize: 13.5, fontWeight: '600', color: '#141518' },
  connectDisabled: { opacity: 0.5 },
  reauthBanner: { backgroundColor: '#F5F5F3', borderRadius: 16, gap: 8, marginTop: 10, padding: 12 },
  reauthText: { color: '#555753', fontSize: 14, lineHeight: 20 },
  reauthBtn: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 44, paddingHorizontal: 14, backgroundColor: '#25262B', borderRadius: 22 },
  reauthBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
  message: { color: '#21825B', fontSize: 12, lineHeight: 17, marginTop: 10, marginLeft: 4 },
  error: { color: '#B42318', fontSize: 12.5, lineHeight: 18 },
  field: { paddingTop: 18, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#EEEEEE' },
  fieldOpen: { zIndex: 30 },
  errorRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8, marginHorizontal: 4 },
  retry: { fontSize: 13, fontWeight: '600', color: '#141518' },
  fieldLabel: { fontSize: 16.5, fontWeight: '600', color: '#111111', marginBottom: 12, letterSpacing: -0.3 },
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
    minHeight: 50, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 13, fontSize: 15, color: '#111111',
    backgroundColor: '#F4F4F6', borderWidth: 1.5, borderColor: 'transparent', outlineStyle: 'none',
  } as object,
  inputFocused: { backgroundColor: '#FFFFFF', borderColor: '#2F6BEA' },
  inputMultiline: { minHeight: 100, borderRadius: 14, textAlignVertical: 'top' },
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
  chip: { maxWidth: 230, height: 36, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 999, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E6E6E8' },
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
