import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useEffect } from "react";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useGetMe } from "@/lib/queries";
import { Header } from "@/components/header";
import { BottomNav } from "@/components/bottom-nav";
import { ActiveTripBanner } from "@/components/active-trip-banner";
import { OfflineBanner } from "@/components/offline-banner";
import { InstallPrompt } from "@/components/install-prompt";
import { Spinner } from "@/components/ui/spinner";

// ============================================================
// تحميل كسول (Lazy) للصفحات → تقسيم الحزمة (Code Splitting)
// ------------------------------------------------------------
// كان كل التطبيق يُحمَّل في ملف JS واحد (~635 كيلوبايت)، فينتظر
// المستخدم تنزيل كل الصفحات قبل رؤية أي شيء. الآن يُحمَّل عند الحاجة
// فقط، ما يقلّل الحزمة الأولية بشكل كبير ويسرّع أول رسم للصفحة.
// ============================================================
const LandingPage = lazy(() => import("@/pages/landing"));
const PrivacyPage = lazy(() => import("@/pages/privacy"));
const TermsPage = lazy(() => import("@/pages/terms"));
const AuthPage = lazy(() => import("@/pages/auth"));
const DriverPage = lazy(() => import("@/pages/driver"));
const PassengerPage = lazy(() => import("@/pages/passenger"));
const BookingsPage = lazy(() => import("@/pages/bookings"));
const MessagesPage = lazy(() => import("@/pages/messages"));
const ChatPage = lazy(() => import("@/pages/chat"));
const CompleteProfilePage = lazy(() => import("@/pages/complete-profile"));
const ProfilePage = lazy(() => import("@/pages/profile"));
const AdminPage = lazy(() => import("@/pages/admin"));
const NotificationsPage = lazy(() => import("@/pages/notifications"));
const EarningsPage = lazy(() => import("@/pages/earnings"));
const PointsPage = lazy(() => import("@/pages/points"));
const NotFound = lazy(() => import("@/pages/not-found"));

const queryClient = new QueryClient();

const PROTECTED_ROUTES = [
  "/passenger",
  "/driver",
  "/bookings",
  "/messages",
  "/profile",
  "/admin",
  "/notifications",
  "/earnings",
  "/points",
  "/complete-profile",
];

function startsWithAny(path: string, prefixes: string[]) {
  return prefixes.some((p) => path === p || path.startsWith(p + "/"));
}

/** شاشة تحميل موحّدة تظهر أثناء جلب بيانات المستخدم أو تحميل صفحة كسولاً */
function PageFallback() {
  return (
    <div className="min-h-[100dvh] w-full flex items-center justify-center bg-background">
      <Spinner className="w-8 h-8 text-primary" />
    </div>
  );
}

function AppContent() {
  // إعادة المحاولة عند فشل /auth/me تتم الآن داخل useGetMe نفسها
  // (فقط على المسارات المحمية) — انظر packages/web/src/lib/queries.ts
  const { data: rawUser, isLoading } = useGetMe();
  const [location, setLocation] = useLocation();

  const user =
    rawUser && typeof (rawUser as any).id === "number" ? rawUser : null;
  const isAuthenticated = Boolean(user);

  useEffect(() => {
    if (isLoading) return;

    if (isAuthenticated) {
      if (location === "/" || location === "/auth") {
        const target =
          user && (user as any).currentRole === "driver"
            ? "/driver"
            : "/passenger";
        setLocation(target);
        // ================ الإصلاح الحاسم =================
        // Wouter أحياناً لا يطبق setLocation إذا تم استدعاؤه قبل
        // أن يكتمل الـ Router initialization خلال أول render بعد
        // redirect من Google. لحظة Hard Fallback نضطره نحن
        // باستخدام window.location.href بعد 150ms إذا ظل في نفس
        // المكان. هذا ضمان 100% بأن المستخدم لن يبقى في الهبوط.
        const fromLoc = location;
        setTimeout(() => {
          if (window.location.pathname === fromLoc || window.location.pathname === "/" || window.location.pathname === "/auth") {
            window.location.href = target;
          }
        }, 150);
      }
    } else {
      const isProtected =
        startsWithAny(location, PROTECTED_ROUTES) ||
        startsWithAny(location, ["/messages/"]);
      if (isProtected && location !== "/auth") {
        setLocation("/auth");
        setTimeout(() => {
          if (window.location.pathname !== "/auth" && window.location.pathname.startsWith("/m")) {
            window.location.href = "/auth";
          }
        }, 200);
      }
    }
  }, [isAuthenticated, isLoading, location, setLocation, user]);

  if (location === "/privacy") {
    return (
      <Suspense fallback={<PageFallback />}>
        <PrivacyPage />
      </Suspense>
    );
  }
  if (location === "/terms") {
    return (
      <Suspense fallback={<PageFallback />}>
        <TermsPage />
      </Suspense>
    );
  }

  if (isLoading) {
    return <PageFallback />;
  }

  if (!isAuthenticated) {
    if (location === "/auth" || location.startsWith("/auth")) {
      return (
        <Suspense fallback={<PageFallback />}>
          <AuthPage />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={<PageFallback />}>
        <LandingPage />
      </Suspense>
    );
  }

  if (location === "/complete-profile") {
    return (
      <Suspense fallback={<PageFallback />}>
        <CompleteProfilePage />
      </Suspense>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-background flex flex-col">
      <Header user={user!} />
      <ActiveTripBanner />
      <main className="flex-1 max-w-4xl w-full mx-auto p-4 md:p-6 lg:p-8 pb-24">
        <div className="mb-4">
          <InstallPrompt />
        </div>
        <Suspense fallback={<PageFallback />}>
          <Switch>
            <Route path="/driver" component={DriverPage} />
            <Route path="/passenger" component={PassengerPage} />
            <Route path="/bookings" component={BookingsPage} />
            <Route path="/messages" component={MessagesPage} />
            <Route path="/messages/:conversationType/:refId" component={ChatPage} />
            <Route path="/profile" component={ProfilePage} />
            <Route path="/admin" component={AdminPage} />
            <Route path="/notifications" component={NotificationsPage} />
            <Route path="/earnings" component={EarningsPage} />
            <Route path="/points" component={PointsPage} />
            <Route component={NotFound} />
          </Switch>
        </Suspense>
      </main>
      <BottomNav user={user!} />
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <div className="min-h-[100dvh] flex flex-col">
          <OfflineBanner />
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
            <AppContent />
          </WouterRouter>
        </div>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
