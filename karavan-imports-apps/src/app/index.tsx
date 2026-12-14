import Constants from 'expo-constants';
import { SymbolView } from 'expo-symbols';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import RNWebView from 'react-native-webview';

import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

// react-native-webview 14 types its extra-props parameter as `P = undefined`,
// which collapses every prop to `never` under TypeScript 6 — pin it.
const WebView = RNWebView<object>;
type WebViewHandle = RNWebView<object>;

const PORTAL_URL =
  (Constants.expoConfig?.extra?.portalUrl as string | undefined) ??
  'https://karavanimports.com';

// Where a signed-in user should land on launch (Karavan Portal only). The
// staff variant leaves this unset and always opens its own start page.
const SIGNED_IN_PATH = Constants.expoConfig?.extra?.signedInPath as string | undefined;

function getHostname(url: string): string | null {
  const match = url.match(/^https?:\/\/([^/?#]+)/i);
  return match ? match[1].toLowerCase() : null;
}

function getPath(url: string): string {
  const match = url.match(/^https?:\/\/[^/?#]+([^?#]*)/i);
  const path = (match?.[1] ?? '').replace(/\/+$/, '');
  return path || '/';
}

const START_PATH = getPath(PORTAL_URL);

function isKaravanHost(hostname: string | null) {
  return hostname === 'karavanimports.com' || hostname === 'www.karavanimports.com';
}

// Same rules as busy-boys-apps (both sites run on Base44). Sign in / sign up
// go through the site's own /login + /api/apps/auth/... routes and Base44's
// auth hosts; those must stay in the WebView so the session (stored in the
// WebView's localStorage as base44_access_token) belongs to the app.
// accounts.google.com and appleid.apple.com are deliberately NOT included —
// Google refuses to render inside an embedded WebView (leaving the user stuck
// on an error page) and Apple's Face ID/Passkey prompts need a real browser.
// Those escape to the in-app browser, whose "Done" button returns to the app.
const AUTH_HOSTS = ['app.base44.com', 'base44.app'];

function isSameFrameAuthHost(hostname: string | null) {
  if (!hostname) return false;
  return AUTH_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
}

function staysInWebView(hostname: string | null) {
  return isKaravanHost(hostname) || isSameFrameAuthHost(hostname);
}

// Pages that are a "home base": no return button there.
function isHomePath(path: string) {
  return path === START_PATH || (SIGNED_IN_PATH !== undefined && path === SIGNED_IN_PATH);
}

// On the first page load of each app launch, if the user already has a Base44
// session token, jump straight to the dashboard. The sessionStorage guard
// (reset every launch) makes this fire once, so tapping the site's own Home
// link later still works.
const LAUNCH_REDIRECT_JS = SIGNED_IN_PATH
  ? `(function () {
  try {
    if (window.sessionStorage.getItem('__karavanAppLaunched')) return;
    window.sessionStorage.setItem('__karavanAppLaunched', '1');
    var path = window.location.pathname.replace(/\\/+$/, '') || '/';
    var token = window.localStorage.getItem('base44_access_token') || window.localStorage.getItem('token');
    if (token && path === ${JSON.stringify(START_PATH)}) {
      window.location.replace(${JSON.stringify(SIGNED_IN_PATH)});
    }
  } catch (e) {}
})();
true;`
  : 'true;';

// Make the site feel like an app: no pinch/double-tap zoom and no rubber-band /
// stretch overscroll anywhere — including the site's own inner scroll panels.
// Injected both before and after the page loads; it re-locks the viewport if the
// site rewrites it later. Only affects pages inside this app, not a real browser.
const LOCK_ZOOM_AND_OVERSCROLL = `
(function() {
  var VIEWPORT = 'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
  function lock() {
    try {
      var root = document.head || document.documentElement;
      if (!root) return;
      var metas = document.querySelectorAll('meta[name=viewport]');
      if (!metas.length) {
        var m = document.createElement('meta');
        m.name = 'viewport';
        root.appendChild(m);
        metas = [m];
      }
      for (var i = 0; i < metas.length; i++) {
        if (metas[i].getAttribute('content') !== VIEWPORT) metas[i].setAttribute('content', VIEWPORT);
      }
      if (!document.getElementById('__appLock')) {
        var s = document.createElement('style');
        s.id = '__appLock';
        s.textContent = '*,*::before,*::after{overscroll-behavior:none !important;touch-action:pan-x pan-y !important;}';
        root.appendChild(s);
      }
    } catch (e) {}
  }
  lock();
  if (window.__appLockInstalled) return;
  window.__appLockInstalled = true;
  // iOS pinch: WebKit gesture events, plus any two-finger move.
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function(type) {
    document.addEventListener(type, function(e) { e.preventDefault(); }, { passive: false });
  });
  document.addEventListener('touchmove', function(e) {
    if (e.touches && e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  document.addEventListener('DOMContentLoaded', lock);
  // Re-lock (at most once per frame) if the site swaps or edits the viewport tag.
  var queued = false;
  try {
    new MutationObserver(function() {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function() { queued = false; lock(); });
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['content'] });
  } catch (e) {}
})();
true;
`;

export default function HomeScreen() {
  const webViewRef = useRef<WebViewHandle>(null);
  const [loading, setLoading] = useState(true);
  const [canGoBack, setCanGoBack] = useState(false);
  const [currentUrl, setCurrentUrl] = useState(PORTAL_URL);
  const canGoBackRef = useRef(false);
  const currentUrlRef = useRef(PORTAL_URL);
  const theme = useTheme();

  const onHomePage =
    isKaravanHost(getHostname(currentUrl)) && isHomePath(getPath(currentUrl));
  const showReturn = !onHomePage && !loading;

  const goHome = () => {
    const origin = PORTAL_URL.match(/^https?:\/\/[^/?#]+/i)?.[0] ?? PORTAL_URL;
    const target = SIGNED_IN_PATH ? `${origin}${SIGNED_IN_PATH}` : PORTAL_URL;
    webViewRef.current?.injectJavaScript(`window.location.href = ${JSON.stringify(target)}; true;`);
  };

  // Return button / Android back: go back if there's history, otherwise
  // (e.g. stuck on a login/error page with no history) go back to the portal.
  const goBackOrHome = () => {
    if (canGoBackRef.current) {
      webViewRef.current?.goBack();
    } else {
      goHome();
    }
  };

  const openExternal = (url: string) => {
    if (__DEV__) {
      // If sign-in still pops out to a separate browser, this tells you which
      // host did it — add that host to AUTH_HOSTS.
      console.log('[WebView] opening externally:', url);
    }
    // Reload once the in-app browser is dismissed so the portal isn't left
    // mid-flow (e.g. on a half-finished login page).
    WebBrowser.openBrowserAsync(url)
      .then(() => webViewRef.current?.reload())
      .catch(() => {});
  };

  useEffect(() => {
    if (Platform.OS !== 'android') {
      return;
    }
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (canGoBackRef.current) {
        webViewRef.current?.goBack();
        return true;
      }
      const url = currentUrlRef.current;
      if (!(isKaravanHost(getHostname(url)) && isHomePath(getPath(url)))) {
        goHome();
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, []);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <WebView
        ref={webViewRef}
        source={{ uri: PORTAL_URL }}
        style={styles.webview}
        onLoadEnd={() => setLoading(false)}
        onNavigationStateChange={(navState) => {
          canGoBackRef.current = navState.canGoBack;
          setCanGoBack(navState.canGoBack);
          currentUrlRef.current = navState.url;
          setCurrentUrl(navState.url);
        }}
        allowsBackForwardNavigationGestures
        // No zoom, no overscroll stretch/bounce (Android 12+ stretch, iOS bounce).
        setBuiltInZoomControls={false}
        setDisplayZoomControls={false}
        overScrollMode="never"
        // Fixed layout: ignore the phone's font-size setting so screens never reflow (Android).
        textZoom={100}
        bounces={false}
        // Camera for the site (photo upload / getUserMedia). The OS permission
        // prompt still appears once; the page itself is then allowed.
        mediaCapturePermissionGrantType="grant"
        allowsInlineMediaPlayback
        // Keep the user signed in across app restarts: Base44 keeps its session
        // token in localStorage, plus cookies for the auth hosts.
        domStorageEnabled
        sharedCookiesEnabled
        thirdPartyCookiesEnabled
        injectedJavaScriptBeforeContentLoaded={`${LOCK_ZOOM_AND_OVERSCROLL}\n${LAUNCH_REDIRECT_JS}`}
        // Fallback in case the before-load script ran too early to see storage.
        injectedJavaScript={`${LOCK_ZOOM_AND_OVERSCROLL}\n${LAUNCH_REDIRECT_JS}`}
        onOpenWindow={(event) => {
          // target="_blank" / window.open: keep the portal and auth pages in the
          // WebView (so the session is shared), send everything else out.
          const targetUrl = event.nativeEvent.targetUrl;
          const hostname = getHostname(targetUrl);
          if (!hostname) return;
          if (staysInWebView(hostname)) {
            webViewRef.current?.injectJavaScript(
              `window.location.href = ${JSON.stringify(targetUrl)}; true;`
            );
          } else {
            openExternal(targetUrl);
          }
        }}
        onShouldStartLoadWithRequest={(request) => {
          // iOS also fires this for iframes (reCAPTCHA/Turnstile, analytics,
          // payment frames). Those aren't navigations — let them load.
          if (request.isTopFrame === false) {
            return true;
          }
          const { url } = request;
          const hostname = getHostname(url);
          if (staysInWebView(hostname)) {
            return true;
          }
          if (hostname) {
            // Any other real http(s) host (Google/Apple sign-in, external links)
            openExternal(url);
            return false;
          }
          if (/^(tel|mailto|sms|maps|itms-apps|market|intent):/i.test(url)) {
            Linking.openURL(url).catch(() => {});
            return false;
          }
          // about:blank, data:, blob: etc. — WebView handles these itself
          return true;
        }}
      />
      {showReturn && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={canGoBack ? 'Go back' : 'Return to portal'}
          hitSlop={8}
          style={({ pressed }) => [styles.backButton, pressed && styles.backButtonPressed]}
          onPress={goBackOrHome}>
          <ThemedView type="backgroundElement" style={styles.backButtonCircle}>
            <SymbolView
              name={{ ios: 'chevron.left', android: 'chevron_left', web: 'chevron_left' }}
              size={16}
              weight="bold"
              tintColor={theme.text}
            />
          </ThemedView>
        </Pressable>
      )}
      {loading && (
        <View style={styles.loading}>
          <ActivityIndicator size="large" />
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  webview: {
    flex: 1,
  },
  loading: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backButton: {
    position: 'absolute',
    top: Spacing.three,
    left: Spacing.three,
  },
  backButtonPressed: {
    opacity: 0.7,
  },
  backButtonCircle: {
    width: Spacing.four,
    height: Spacing.four,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
