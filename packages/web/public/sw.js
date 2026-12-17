// Service Worker بسيط وآمن تماماً — غايته الوحيدة إتاحة تثبيت التطبيق على
// الشاشة الرئيسية. لا يخزّن أي شيء إطلاقاً ولا يتدخل في الطلبات (يمرّرها
// للمتصفح كما هي)، لذلك لا يمكن أن يسبب محتوى قديماً أو أي كسر للتطبيق.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {
  // بلا respondWith → المتصفح يكمل الطلب طبيعياً. وجود هذا المستمع فقط
  // هو ما يجعل المتصفح يعتبر التطبيق "قابلاً للتثبيت".
});
