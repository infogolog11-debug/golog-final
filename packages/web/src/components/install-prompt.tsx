import { useEffect, useState } from "react";
import { Download, X, Share, MoreVertical } from "lucide-react";

// دعوة لتثبيت التطبيق على الشاشة الرئيسية (PWA).
// - على كروم/أندرويد: نلتقط حدث beforeinstallprompt ونعرض زر تثبيت حقيقي.
// - على iPhone (Safari) وفايرفوكس: لا يرسل المتصفح هذا الحدث أبداً، لذلك
//   نعرض إرشادات يدوية واضحة بدلاً من ألا يرى المستخدم شيئاً على الإطلاق.
// قابل للإغلاق نهائياً بزر X (يُحفظ في localStorage).
const DISMISS_KEY = "golog_install_dismissed";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

/** هل التطبيق يعمل حالياً كمثبَّت (وضع standalone)؟ */
function isStandalone(): boolean {
  try {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as any).standalone === true
    );
  } catch {
    return false;
  }
}

function isIOS(): boolean {
  const ua = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && (navigator as any).maxTouchPoints > 1)
  );
}

function isMobile(): boolean {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
}

export function InstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (isStandalone()) {
      setInstalled(true);
      return;
    }
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
      setShowManual(false);
    };
    const onInstalled = () => {
      setInstalled(true);
      setDeferred(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    // بعد 3 ثوانٍ: إن لم يصل الحدث الأصلي وكان المستخدم على جوال،
    // نعرض الإرشادات اليدوية حتى لا تبقى الميزة مخفية تماماً.
    const timer = window.setTimeout(() => {
      if (isMobile()) setShowManual(true);
    }, 3000);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
      window.clearTimeout(timer);
    };
  }, []);

  if (installed || hidden) return null;

  const hasNative = !!deferred;
  if (!hasNative && !showManual) return null;

  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* ignore */
    }
  };

  const install = async () => {
    if (!deferred) return;
    try {
      await deferred.prompt();
      await deferred.userChoice;
    } catch {
      /* ignore */
    } finally {
      setDeferred(null);
    }
  };

  return (
    <div className="rounded-xl border border-primary/30 bg-primary/5 p-3 flex items-start gap-3">
      <Download className="w-5 h-5 text-primary shrink-0 mt-0.5" />
      <div className="flex-1 text-sm">
        <p className="font-semibold">ثبّت Golog على شاشة هاتفك</p>
        {hasNative ? (
          <p className="text-xs text-muted-foreground">
            يفتح كتطبيق بأيقونة خاصة — أسرع من فتح المتصفح كل مرة
          </p>
        ) : isIOS() ? (
          <p className="text-xs text-muted-foreground leading-relaxed">
            اضغط زر المشاركة <Share className="inline w-3.5 h-3.5 -mt-0.5" /> في أسفل المتصفح،
            ثم اختر «إضافة إلى الشاشة الرئيسية».
          </p>
        ) : (
          <p className="text-xs text-muted-foreground leading-relaxed">
            افتح قائمة المتصفح <MoreVertical className="inline w-3.5 h-3.5 -mt-0.5" /> بالأعلى،
            ثم اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».
          </p>
        )}
      </div>
      {hasNative && (
        <button
          onClick={install}
          className="shrink-0 rounded-lg bg-primary text-primary-foreground text-xs font-semibold px-3 py-1.5"
        >
          تثبيت
        </button>
      )}
      <button onClick={dismiss} aria-label="إغلاق" className="shrink-0 text-muted-foreground p-1">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
