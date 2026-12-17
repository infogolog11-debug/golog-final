import { useEffect, useState } from "react";
import { Download, X } from "lucide-react";

// دعوة لطيفة لتثبيت التطبيق على الشاشة الرئيسية — تظهر فقط عندما يعرضها
// المتصفح فعلياً (أندرويد/كروم ولسه غير مثبَّت). قابلة للإغلاق نهائياً بزر X.
const DISMISS_KEY = "golog_install_dismissed";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export function InstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setDeferred(null);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  if (!deferred || hidden) return null;

  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* ignore */
    }
  };

  const install = async () => {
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
    <div className="rounded-xl border border-primary/30 bg-primary/5 p-3 flex items-center gap-3">
      <Download className="w-5 h-5 text-primary shrink-0" />
      <div className="flex-1 text-sm">
        <p className="font-semibold">ثبّت Golog على شاشة هاتفك</p>
        <p className="text-xs text-muted-foreground">يفتح كتطبيق بأيقونة خاصة — أسرع من فتح المتصفح كل مرة</p>
      </div>
      <button
        onClick={install}
        className="shrink-0 rounded-lg bg-primary text-primary-foreground text-xs font-semibold px-3 py-1.5"
      >
        تثبيت
      </button>
      <button onClick={dismiss} aria-label="إغلاق" className="shrink-0 text-muted-foreground p-1">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
