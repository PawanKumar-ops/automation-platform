import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { AuthProvider, useAuth } from '@/auth/auth-context';
import { ToastProvider } from '@/components/toast';

export default function RootLayout() {
  return (
    <AuthProvider><ToastProvider><StatusBar style="dark" /><Routes /></ToastProvider></AuthProvider>
  );
}

function Routes() {
  const { user, loading } = useAuth();
  // The navigator must stay mounted at all times. Swapping it for a spinner or a
  // bare <Redirect> while the session restores breaks navigation after a reload
  // (e.g. the post-login redirect silently does nothing). Guards decide access.
  const signedIn = Boolean(user);
  return (
    <View style={styles.root}>
      <Stack screenOptions={{ animation: 'fade', contentStyle: { backgroundColor: '#FFFFFF' }, headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="gmail" />
        <Stack.Protected guard={!signedIn}>
          <Stack.Screen name="sign-in" /><Stack.Screen name="sign-up" />
          <Stack.Screen name="forgot-password" /><Stack.Screen name="reset-password" /><Stack.Screen name="verify-email" />
        </Stack.Protected>
        {/* While restoring, keep private routes reachable so a reload on /dashboard is not bounced away. */}
        <Stack.Protected guard={signedIn || loading}>
          <Stack.Screen name="dashboard" options={{ animation: 'none' }} /><Stack.Screen name="canvas" /><Stack.Screen name="activity" options={{ animation: 'none', contentStyle: { backgroundColor: '#FBFBF9' } }} /><Stack.Screen name="workflows" options={{ animation: 'none', contentStyle: { backgroundColor: '#FFFFFF' } }} /><Stack.Screen name="explore" options={{ animation: 'none', contentStyle: { backgroundColor: '#FFFFFF' } }} />
          <Stack.Screen name="settings" options={{ animation: 'slide_from_right', contentStyle: { backgroundColor: '#F3F3F3' } }} />
          <Stack.Screen name="history" options={{ animation: 'slide_from_right', contentStyle: { backgroundColor: '#FFFFFF' } }} />
          <Stack.Screen name="folder/[id]" options={{ animation: 'slide_from_right', contentStyle: { backgroundColor: '#FFFFFF' } }} />
        </Stack.Protected>
      </Stack>
      {loading && !user ? <View style={styles.splash}><ActivityIndicator color="#111111" /></View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { backgroundColor: '#FFFFFF', flex: 1 },
  splash: { ...StyleSheet.absoluteFill, alignItems: 'center', backgroundColor: '#FFFFFF', justifyContent: 'center' },
});
