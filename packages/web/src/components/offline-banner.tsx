import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { WifiOff } from "lucide-react";

// شريط يظهر فقط عند انقطاع الإنترنت — كان المستخدم يرى شاشة فارغة أو رسالة
// خطأ غامضة عند ضعف الشبكة (شائع عند المعابر). الآن يظهر سبب واضح، وعند
// عودة الاتصال تُعاد جلب البيانات تلقائياً بلا أي لمس من المستخدم.
export function OfflineBanner() {
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const qc = useQueryClient();

  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      qc.invalidateQueries();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, [qc]);

  if (online) return null;

  return (
    <div
      role="status"
      className="w-full bg-destructive text-destructive-foreground text-center text-sm font-medium py-2 px-4 flex items-center justify-center gap-2"
    >
      <WifiOff className="w-4 h-4 shrink-0" />
      <span>لا يوجد اتصال بالإنترنت — سيُعاد التحديث تلقائياً عند عودة الشبكة</span>
    </div>
  );
}
